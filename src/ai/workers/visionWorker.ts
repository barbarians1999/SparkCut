import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { probeMedia } from '../../media/ffprobe';
import { getPlatformAdapter } from '../../platform/index';
import type {
  CapabilityProbeInfo,
  LocalAiCapability,
  MainToWorkerMessage,
  ObjectTrackingResult,
  TrackedFrameBox,
  WorkerToMainMessage,
} from '../workerSupervisor';

const UNAVAILABLE_MODEL_REASON =
  '本地模型未安装，该增强功能不可用，不影响剪辑与导出';

const DEFAULT_THRESHOLD_01 = 0.3;
const DEFAULT_MIN_CLIP_SEC = 0.75;
const DEFAULT_MAX_CUTS = 200;
const SCENE_TIMEOUT_MS = 240_000;
const TRACK_GRID_W = 160;
const TRACK_GRID_H = 90;

interface ActiveJob {
  abortController: AbortController;
  proc: ChildProcess | null;
}

const activeJobs = new Map<string, ActiveJob>();

function sendMsg(msg: WorkerToMainMessage): void {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function createAbortError(message = '视觉分析已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function killProc(proc: ChildProcess | null): void {
  if (!proc) return;
  try {
    if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
      proc.kill('SIGKILL');
    }
  } catch {
    // ignore
  }
  if (process.platform === 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref();
    } catch {
      // ignore
    }
  }
}

async function resolveFfmpegSafe(customPath?: string): Promise<string | null> {
  const override = customPath?.trim() || process.env.ZUOREN_FFMPEG_PATH?.trim();
  if (override) {
    return existsSync(override) ? override : null;
  }
  try {
    const found = await getPlatformAdapter().findFfmpeg();
    return found && existsSync(found) ? found : found || null;
  } catch {
    return null;
  }
}

async function probeCapabilities(): Promise<
  Partial<Record<LocalAiCapability, CapabilityProbeInfo>>
> {
  if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
    return {
      scene: { available: false, reason: UNAVAILABLE_MODEL_REASON },
      tracking: { available: false, reason: UNAVAILABLE_MODEL_REASON },
    };
  }

  const ffmpeg = await resolveFfmpegSafe();
  if (!ffmpeg) {
    return {
      scene: { available: false, reason: UNAVAILABLE_MODEL_REASON },
      tracking: { available: false, reason: UNAVAILABLE_MODEL_REASON },
    };
  }

  const trackingModelOverride = process.env.ZUOREN_TRACKING_MODEL?.trim();
  const trackingModelRequired = process.env.ZUOREN_TRACKING_REQUIRE_MODEL === '1';
  const trackingMissing =
    (trackingModelOverride && !existsSync(trackingModelOverride)) ||
    (trackingModelRequired && !trackingModelOverride);

  return {
    scene: { available: true },
    tracking: trackingMissing
      ? { available: false, reason: UNAVAILABLE_MODEL_REASON }
      : { available: true },
  };
}

// ── Scene Detection ──────────────────────────────────────────────────────────

interface RawSceneCandidate {
  timeMs: number;
  score: number;
}

interface SceneCutItem {
  timeMs: number;
  frame: number;
  score: number;
  kind: 'cut' | 'transition';
}

function resolveThresholds(rawThreshold?: number): {
  scdetThreshold: number;
  selectThreshold: number;
} {
  const n = Number(rawThreshold);
  if (!Number.isFinite(n) || n <= 0) {
    return { scdetThreshold: 12, selectThreshold: DEFAULT_THRESHOLD_01 };
  }
  if (n <= 1) {
    const clamped01 = Math.max(0.05, Math.min(0.95, n));
    return {
      scdetThreshold: Math.round(clamped01 * 40 * 10) / 10,
      selectThreshold: clamped01,
    };
  }
  const clampedScdet = Math.max(2, Math.min(80, n));
  return {
    scdetThreshold: clampedScdet,
    selectThreshold: Math.max(0.05, Math.min(0.95, clampedScdet / 40)),
  };
}

function parseScdetOutput(text: string, offsetMs = 0): RawSceneCandidate[] {
  const candidates: RawSceneCandidate[] = [];
  for (const line of text.split(/\r?\n/)) {
    const scoreMatch = /lavfi\.scd\.score:\s*([-+\d.eE]+)/i.exec(line);
    const timeMatch = /lavfi\.scd\.time:\s*([-+\d.eE]+)/i.exec(line);
    if (!timeMatch) continue;
    const sec = Number(timeMatch[1]);
    if (!Number.isFinite(sec) || sec < 0) continue;
    const score = scoreMatch ? Number(scoreMatch[1]) : 15;
    candidates.push({
      timeMs: Math.round(sec * 1000) + offsetMs,
      score: Number.isFinite(score) ? score : 15,
    });
  }
  return candidates;
}

function parseSelectMetadataOutput(text: string, offsetMs = 0): RawSceneCandidate[] {
  const candidates: RawSceneCandidate[] = [];
  let pendingTimeMs: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    const timeMatch = /\bpts_time:([-+\d.eE]+)/.exec(line);
    if (timeMatch) {
      const sec = Number(timeMatch[1]);
      pendingTimeMs = Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) + offsetMs : null;
      continue;
    }
    const scoreMatch = /\blavfi\.scene_score=([-+\d.eE]+)/.exec(line);
    if (scoreMatch && pendingTimeMs !== null) {
      const score = Number(scoreMatch[1]);
      if (Number.isFinite(score)) {
        candidates.push({ timeMs: pendingTimeMs, score });
      }
      pendingTimeMs = null;
    }
  }
  return candidates;
}

function normalizeSceneCuts(
  raw: readonly RawSceneCandidate[],
  opts: {
    startMs: number;
    endMs: number;
    minClipSec: number;
    fps: number;
    maxCuts?: number;
    scoreCutoff?: number;
    hardCutThreshold?: number;
  },
): SceneCutItem[] {
  const minGapMs = Math.max(100, Math.round(opts.minClipSec * 1000));
  const maxCuts = Math.max(1, Math.min(500, Math.round(opts.maxCuts ?? DEFAULT_MAX_CUTS)));
  const scoreCutoff = opts.scoreCutoff ?? 0;
  const hardCutThreshold = opts.hardCutThreshold ?? 15;

  const filtered = raw
    .filter(
      (c) =>
        Number.isFinite(c.timeMs) &&
        Number.isFinite(c.score) &&
        c.score >= scoreCutoff &&
        c.timeMs >= opts.startMs + minGapMs &&
        c.timeMs <= opts.endMs - minGapMs,
    )
    .map((c) => ({ timeMs: Math.round(c.timeMs), score: c.score }))
    .sort((a, b) => a.timeMs - b.timeMs || b.score - a.score);

  const merged: RawSceneCandidate[] = [];
  for (const cand of filtered) {
    const prev = merged[merged.length - 1];
    if (!prev || cand.timeMs - prev.timeMs >= minGapMs) {
      merged.push(cand);
    } else if (cand.score > prev.score) {
      merged[merged.length - 1] = cand;
    }
  }

  return merged.slice(0, maxCuts).map((cand) => ({
    timeMs: cand.timeMs,
    frame: Math.max(0, Math.round((cand.timeMs / 1000) * opts.fps)),
    score: Math.round(cand.score * 1000) / 1000,
    kind: cand.score >= hardCutThreshold ? 'cut' : 'transition',
  }));
}

function runFfmpegSceneFilter(
  ffmpegPath: string,
  srcPath: string,
  vf: string,
  job: ActiveJob,
  opts: {
    startSec: number;
    durationSec: number;
    onProgress?: (progress: number) => void;
  },
): Promise<{ output: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    if (job.abortController.signal.aborted) {
      reject(createAbortError('镜头切点检测已取消'));
      return;
    }
    const args: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'info'];
    if (opts.startSec > 0) args.push('-ss', opts.startSec.toFixed(3));
    if (opts.durationSec > 0 && Number.isFinite(opts.durationSec)) {
      args.push('-t', opts.durationSec.toFixed(3));
    }
    args.push('-i', srcPath, '-an', '-sn', '-dn', '-vf', vf, '-f', 'null', '-');

    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    job.proc = proc;

    let combined = '';
    let settled = false;
    let timedOut = false;

    const onAbort = () => killProc(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProc(proc);
    }, SCENE_TIMEOUT_MS);

    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (combined.length < 4 * 1024 * 1024) {
        combined += text;
      }
      if (opts.onProgress && opts.durationSec > 0) {
        const tm = /time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text);
        if (tm) {
          const sec = Number(tm[1]) * 3600 + Number(tm[2]) * 60 + Number(tm[3]);
          const pct = Math.max(0, Math.min(99, Math.round((sec / opts.durationSec) * 100)));
          opts.onProgress(pct);
        }
      }
    };

    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);

    proc.once('error', (err) => {
      if (settled) return;
      settled = true;
      job.proc = null;
      clearTimeout(timer);
      job.abortController.signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    proc.once('close', (code) => {
      if (settled) return;
      settled = true;
      job.proc = null;
      clearTimeout(timer);
      job.abortController.signal.removeEventListener('abort', onAbort);
      if (job.abortController.signal.aborted) {
        reject(createAbortError('镜头切点检测已取消'));
        return;
      }
      if (timedOut) {
        reject(new Error(`镜头切点扫描超时 (${SCENE_TIMEOUT_MS}ms)`));
        return;
      }
      resolve({ output: combined, exitCode: code ?? 1 });
    });
  });
}

async function runDetectScenes(requestId: string, options: Record<string, unknown>) {
  const adapter = getPlatformAdapter();
  const srcPath = adapter.normalizePath(String(options.srcPath ?? ''));
  if (!srcPath || !existsSync(srcPath)) {
    throw new Error(`找不到视频文件：${srcPath}`);
  }

  const requestedFps = typeof options.fps === 'number' ? options.fps : undefined;
  const ffprobePath = typeof options.ffprobePath === 'string' ? options.ffprobePath : undefined;
  const probed = await probeMedia(srcPath, requestedFps ?? 30, ffprobePath);

  const fps =
    typeof requestedFps === 'number' && Number.isFinite(requestedFps) && requestedFps > 0
      ? requestedFps
      : probed.fps > 0
        ? probed.fps
        : 30;
  const startSec =
    typeof options.startSec === 'number' && Number.isFinite(options.startSec) && options.startSec > 0
      ? options.startSec
      : 0;
  const endSec =
    typeof options.endSec === 'number' && Number.isFinite(options.endSec) && options.endSec > startSec
      ? Math.min(options.endSec, probed.durationSec > 0 ? probed.durationSec : options.endSec)
      : Math.max(startSec, probed.durationSec);
  const rangeDurationSec = Math.max(0, endSec - startSec);
  const minClipSec =
    typeof options.minClipSec === 'number' && Number.isFinite(options.minClipSec)
      ? Math.max(0.1, options.minClipSec)
      : DEFAULT_MIN_CLIP_SEC;

  if (rangeDurationSec <= minClipSec * 2) {
    return {
      cutsMs: [],
      cutsFrames: [],
      cuts: [],
      durationSec: rangeDurationSec,
      fps,
      method: 'scdet',
    };
  }

  const ffmpegPath =
    typeof options.ffmpegPath === 'string' && options.ffmpegPath
      ? options.ffmpegPath
      : await adapter.findFfmpeg();
  const { scdetThreshold, selectThreshold } = resolveThresholds(
    typeof options.threshold === 'number' ? options.threshold : undefined,
  );
  const offsetMs = Math.round(startSec * 1000);

  const job: ActiveJob = { abortController: new AbortController(), proc: null };
  activeJobs.set(requestId, job);

  const onProgress = (pct: number) => {
    sendMsg({ kind: 'progress', requestId, event: pct });
  };

  try {
    let method: 'scdet' | 'select' = 'scdet';
    let rawCandidates: RawSceneCandidate[] = [];

    const scdetRun = await runFfmpegSceneFilter(
      ffmpegPath,
      srcPath,
      `scdet=threshold=${scdetThreshold}`,
      job,
      { startSec, durationSec: rangeDurationSec, onProgress },
    );

    const scdetUnsupported =
      scdetRun.exitCode !== 0 &&
      (/No such filter:\s*'?scdet'?/i.test(scdetRun.output) ||
        /Error initializing filter 'scdet'/i.test(scdetRun.output));

    if (!scdetUnsupported && scdetRun.exitCode === 0) {
      rawCandidates = parseScdetOutput(scdetRun.output, offsetMs);
    }

    if (scdetUnsupported || (scdetRun.exitCode !== 0 && rawCandidates.length === 0)) {
      method = 'select';
      const selectRun = await runFfmpegSceneFilter(
        ffmpegPath,
        srcPath,
        `select='gt(scene,${selectThreshold})',metadata=print`,
        job,
        { startSec, durationSec: rangeDurationSec, onProgress },
      );
      if (selectRun.exitCode !== 0) {
        throw new Error(`镜头切点扫描失败: ${selectRun.output.slice(-300)}`);
      }
      rawCandidates = parseSelectMetadataOutput(selectRun.output, offsetMs);
    }

    onProgress(100);

    const cuts = normalizeSceneCuts(rawCandidates, {
      startMs: offsetMs,
      endMs: Math.round(endSec * 1000),
      minClipSec,
      fps,
      maxCuts: typeof options.maxCuts === 'number' ? options.maxCuts : undefined,
      scoreCutoff: method === 'select' ? selectThreshold : 0,
      hardCutThreshold:
        method === 'select'
          ? Math.max(0.4, selectThreshold * 1.25)
          : scdetThreshold * 1.35,
    });

    return {
      cutsMs: cuts.map((c) => c.timeMs),
      cutsFrames: cuts.map((c) => c.frame),
      cuts,
      durationSec: Math.round(rangeDurationSec * 1000) / 1000,
      fps,
      method,
    };
  } finally {
    activeJobs.delete(requestId);
  }
}

// ── Object / Motion ROI Tracking (NCC template matching over FFmpeg frames) ───

function decodeGrayFrames(
  ffmpegPath: string,
  srcPath: string,
  fps: number,
  maxFrames: number,
  job: ActiveJob,
  opts: { startSec?: number; endSec?: number },
): Promise<Uint8Array[]> {
  return new Promise((resolve, reject) => {
    if (job.abortController.signal.aborted) {
      reject(createAbortError('目标追踪已取消'));
      return;
    }

    const args: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'error'];
    if (typeof opts.startSec === 'number' && Number.isFinite(opts.startSec) && opts.startSec > 0) {
      args.push('-ss', opts.startSec.toFixed(3));
    }
    if (
      typeof opts.endSec === 'number' &&
      Number.isFinite(opts.endSec) &&
      opts.endSec > (opts.startSec ?? 0)
    ) {
      args.push('-t', (opts.endSec - Math.max(0, opts.startSec ?? 0)).toFixed(3));
    }
    args.push(
      '-i',
      srcPath,
      '-an',
      '-sn',
      '-dn',
      '-vf',
      `fps=${fps.toFixed(3)},scale=${TRACK_GRID_W}:${TRACK_GRID_H}:flags=bilinear,format=gray`,
      '-frames:v',
      String(maxFrames),
      '-f',
      'rawvideo',
      '-pix_fmt',
      'gray',
      'pipe:1',
    );

    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    job.proc = proc;

    const frameSize = TRACK_GRID_W * TRACK_GRID_H;
    const chunks: Buffer[] = [];
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const onAbort = () => killProc(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProc(proc);
    }, SCENE_TIMEOUT_MS);

    proc.stdout?.on('data', (c: Buffer) => {
      chunks.push(c);
    });
    proc.stderr?.on('data', (c: Buffer) => {
      if (stderr.length < 4096) stderr += c.toString('utf8');
    });

    proc.once('error', (err) => {
      if (settled) return;
      settled = true;
      job.proc = null;
      clearTimeout(timer);
      job.abortController.signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    proc.once('close', (code) => {
      if (settled) return;
      settled = true;
      job.proc = null;
      clearTimeout(timer);
      job.abortController.signal.removeEventListener('abort', onAbort);
      if (job.abortController.signal.aborted) {
        reject(createAbortError('目标追踪已取消'));
        return;
      }
      if (timedOut) {
        reject(new Error(`目标追踪帧解码超时 (${SCENE_TIMEOUT_MS}ms)`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`目标追踪帧解码失败 (FFmpeg exit ${code}): ${stderr.slice(-300)}`));
        return;
      }
      const full = Buffer.concat(chunks);
      const count = Math.floor(full.length / frameSize);
      const frames: Uint8Array[] = [];
      for (let i = 0; i < count; i += 1) {
        const start = i * frameSize;
        frames.push(new Uint8Array(full.subarray(start, start + frameSize)));
      }
      resolve(frames);
    });
  });
}

function extractPatch(
  frame: Uint8Array,
  px: number,
  py: number,
  pw: number,
  ph: number,
): Float32Array {
  const patch = new Float32Array(pw * ph);
  let sum = 0;
  for (let y = 0; y < ph; y += 1) {
    const rowOff = (py + y) * TRACK_GRID_W + px;
    const dstOff = y * pw;
    for (let x = 0; x < pw; x += 1) {
      const v = frame[rowOff + x] ?? 0;
      patch[dstOff + x] = v;
      sum += v;
    }
  }
  const mean = sum / Math.max(1, patch.length);
  for (let i = 0; i < patch.length; i += 1) {
    patch[i] = patch[i]! - mean;
  }
  return patch;
}

function computePatchNcc(
  frame: Uint8Array,
  candX: number,
  candY: number,
  pw: number,
  ph: number,
  tmplZeroMean: Float32Array,
  tmplNorm: number,
): number {
  let sum = 0;
  const n = pw * ph;
  for (let y = 0; y < ph; y += 1) {
    const rowOff = (candY + y) * TRACK_GRID_W + candX;
    for (let x = 0; x < pw; x += 1) {
      sum += frame[rowOff + x]!;
    }
  }
  const mean = sum / Math.max(1, n);
  let dot = 0;
  let normC = 0;
  let idx = 0;
  for (let y = 0; y < ph; y += 1) {
    const rowOff = (candY + y) * TRACK_GRID_W + candX;
    for (let x = 0; x < pw; x += 1) {
      const diff = frame[rowOff + x]! - mean;
      dot += diff * tmplZeroMean[idx]!;
      normC += diff * diff;
      idx += 1;
    }
  }
  const denom = Math.sqrt(normC) * tmplNorm;
  return denom > 1e-6 ? dot / denom : 0;
}

async function runTrackObject(
  requestId: string,
  options: Record<string, unknown>,
): Promise<ObjectTrackingResult> {
  const caps = await probeCapabilities();
  const requestedFps =
    typeof options.fps === 'number' && Number.isFinite(options.fps) && options.fps > 0
      ? Math.min(30, Math.max(1, options.fps))
      : 15;

  if (!caps.tracking?.available) {
    return {
      ok: false,
      available: false,
      reason: caps.tracking?.reason ?? UNAVAILABLE_MODEL_REASON,
      frames: [],
      fps: requestedFps,
    };
  }

  const adapter = getPlatformAdapter();
  const srcPath = adapter.normalizePath(String(options.srcPath ?? ''));
  if (!srcPath || !existsSync(srcPath)) {
    throw new Error(`找不到视频文件：${srcPath}`);
  }

  const ffmpegPath =
    (typeof options.ffmpegPath === 'string' && options.ffmpegPath) ||
    (await resolveFfmpegSafe());
  if (!ffmpegPath) {
    return {
      ok: false,
      available: false,
      reason: UNAVAILABLE_MODEL_REASON,
      frames: [],
      fps: requestedFps,
    };
  }

  const rawBox = (options.initialBox ?? {}) as Record<string, unknown>;
  const boxX = Math.max(0, Math.min(0.95, Number(rawBox.x ?? 0.25)));
  const boxY = Math.max(0, Math.min(0.95, Number(rawBox.y ?? 0.25)));
  const boxW = Math.max(0.05, Math.min(1 - boxX, Number(rawBox.width ?? 0.25)));
  const boxH = Math.max(0.05, Math.min(1 - boxY, Number(rawBox.height ?? 0.25)));

  const startSec =
    typeof options.startSec === 'number' && Number.isFinite(options.startSec) && options.startSec > 0
      ? options.startSec
      : 0;
  const endSec =
    typeof options.endSec === 'number' && Number.isFinite(options.endSec) && options.endSec > startSec
      ? options.endSec
      : undefined;
  const maxFrames = Math.max(
    1,
    Math.min(600, Math.round(typeof options.maxFrames === 'number' ? options.maxFrames : 300)),
  );

  const job: ActiveJob = { abortController: new AbortController(), proc: null };
  activeJobs.set(requestId, job);

  try {
    const grayFrames = await decodeGrayFrames(
      ffmpegPath,
      srcPath,
      requestedFps,
      maxFrames,
      job,
      { startSec, endSec },
    );

    if (grayFrames.length === 0) {
      return { ok: true, available: true, frames: [], fps: requestedFps };
    }

    const pw = Math.max(6, Math.min(TRACK_GRID_W - 2, Math.round(boxW * TRACK_GRID_W)));
    const ph = Math.max(6, Math.min(TRACK_GRID_H - 2, Math.round(boxH * TRACK_GRID_H)));
    let curX = Math.max(0, Math.min(TRACK_GRID_W - pw, Math.round(boxX * TRACK_GRID_W)));
    let curY = Math.max(0, Math.min(TRACK_GRID_H - ph, Math.round(boxY * TRACK_GRID_H)));

    let tmpl = extractPatch(grayFrames[0]!, curX, curY, pw, ph);
    let tmplNorm = Math.sqrt(tmpl.reduce((s, v) => s + v * v, 0));

    const results: TrackedFrameBox[] = [];
    const searchRadius = 18;
    const offsetMs = Math.round(startSec * 1000);

    for (let f = 0; f < grayFrames.length; f += 1) {
      const frame = grayFrames[f]!;
      let bestX = curX;
      let bestY = curY;
      let bestScore = f === 0 ? 1 : -1;

      if (f > 0) {
        const minX = Math.max(0, curX - searchRadius);
        const maxX = Math.min(TRACK_GRID_W - pw, curX + searchRadius);
        const minY = Math.max(0, curY - searchRadius);
        const maxY = Math.min(TRACK_GRID_H - ph, curY + searchRadius);

        for (let cy = minY; cy <= maxY; cy += 1) {
          for (let cx = minX; cx <= maxX; cx += 1) {
            const score = computePatchNcc(frame, cx, cy, pw, ph, tmpl, tmplNorm);
            if (score > bestScore) {
              bestScore = score;
              bestX = cx;
              bestY = cy;
            }
          }
        }
        curX = bestX;
        curY = bestY;
        // Gently adapt template on high-confidence match
        if (bestScore > 0.75) {
          const fresh = extractPatch(frame, curX, curY, pw, ph);
          for (let i = 0; i < tmpl.length; i += 1) {
            tmpl[i] = tmpl[i]! * 0.85 + fresh[i]! * 0.15;
          }
          tmplNorm = Math.sqrt(tmpl.reduce((s, v) => s + v * v, 0));
        }
      }

      results.push({
        frame: f,
        timeMs: offsetMs + Math.round((f / requestedFps) * 1000),
        x: Math.round((curX / TRACK_GRID_W) * 10000) / 10000,
        y: Math.round((curY / TRACK_GRID_H) * 10000) / 10000,
        width: Math.round((pw / TRACK_GRID_W) * 10000) / 10000,
        height: Math.round((ph / TRACK_GRID_H) * 10000) / 10000,
        confidence: Math.round(Math.max(0, Math.min(1, bestScore)) * 1000) / 1000,
      });
      if ((f + 1) % 8 === 0) {
        await new Promise<void>((r) => setImmediate(r));
        if (job.abortController.signal.aborted) {
          throw createAbortError('目标追踪已取消');
        }
      }
    }

    return {
      ok: true,
      available: true,
      frames: results,
      fps: requestedFps,
    };
  } finally {
    activeJobs.delete(requestId);
  }
}

async function handleRun(
  requestId: string,
  action: string,
  payload: unknown,
): Promise<unknown> {
  const opts = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  switch (action) {
    case 'status':
      return probeCapabilities();
    case 'detect-scenes':
      return runDetectScenes(requestId, opts);
    case 'track-object':
      return runTrackObject(requestId, opts);
    default:
      throw new Error(`visionWorker 不支持的操作: ${action}`);
  }
}

function shutdownWorker(): void {
  for (const job of activeJobs.values()) {
    job.abortController.abort(createAbortError());
    killProc(job.proc);
  }
  activeJobs.clear();
  process.exit(0);
}

process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as MainToWorkerMessage;

  if (msg.kind === 'ping') {
    void probeCapabilities().then((capabilities) => {
      sendMsg({ kind: 'pong', id: msg.id, capabilities });
    });
    return;
  }

  if (msg.kind === 'cancel') {
    const job = activeJobs.get(msg.requestId);
    if (job) {
      job.abortController.abort(createAbortError());
      killProc(job.proc);
    }
    return;
  }

  if (msg.kind === 'shutdown') {
    shutdownWorker();
    return;
  }

  if (msg.kind === 'run') {
    void handleRun(msg.requestId, msg.action, msg.payload)
      .then((data) => {
        sendMsg({ kind: 'result', requestId: msg.requestId, ok: true, data });
      })
      .catch((err) => {
        sendMsg({
          kind: 'result',
          requestId: msg.requestId,
          ok: false,
          error: {
            message: err instanceof Error ? err.message : String(err),
            name: err instanceof Error ? err.name : 'Error',
          },
        });
      });
  }
});

process.on('SIGTERM', shutdownWorker);
process.on('SIGINT', shutdownWorker);

void probeCapabilities().then((capabilities) => {
  sendMsg({ kind: 'ready', pid: process.pid, capabilities });
});
