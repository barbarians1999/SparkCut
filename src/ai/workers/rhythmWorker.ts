import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { probeMedia } from '../../media/ffprobe';
import { getPlatformAdapter } from '../../platform/index';
import type {
  BeatAnalysisResult,
  CapabilityProbeInfo,
  LocalAiCapability,
  MainToWorkerMessage,
  WorkerToMainMessage,
} from '../workerSupervisor';

const UNAVAILABLE_MODEL_REASON =
  '本地模型未安装，该增强功能不可用，不影响剪辑与导出';

const PCM_SILENCE_SR = 8000;
const PCM_BEAT_SR = 22050;
const BEAT_HOP_SAMPLES = 220; // ~10ms hop at 22050Hz
const DEFAULT_WINDOW_MS = 50;
const DEFAULT_THRESHOLD_DB = -26;
const DEFAULT_ABSOLUTE_FLOOR_DB = -35;
const DEFAULT_MIN_SILENCE_MS = 600;
const DEFAULT_PAD_MS = 150;
const DEFAULT_SPEECH_PERCENTILE = 0.85;
const SIGNAL_REFERENCE_MIN_DB = -60;
const DEFAULT_TARGET_LUFS = -14;
const AUDIO_TIMEOUT_MS = 180_000;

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

function createAbortError(message = '音频分析已取消'): Error {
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
      beat: { available: false, reason: UNAVAILABLE_MODEL_REASON },
      silence: { available: false, reason: UNAVAILABLE_MODEL_REASON },
    };
  }

  const ffmpeg = await resolveFfmpegSafe();
  if (!ffmpeg) {
    return {
      beat: { available: false, reason: UNAVAILABLE_MODEL_REASON },
      silence: { available: false, reason: UNAVAILABLE_MODEL_REASON },
    };
  }

  const beatModelOverride = process.env.ZUOREN_BEAT_MODEL?.trim();
  const beatModelRequired = process.env.ZUOREN_BEAT_REQUIRE_MODEL === '1';
  const beatModelMissing =
    (beatModelOverride && !existsSync(beatModelOverride)) ||
    (beatModelRequired && !beatModelOverride);

  return {
    beat: beatModelMissing
      ? { available: false, reason: UNAVAILABLE_MODEL_REASON }
      : { available: true },
    silence: { available: true },
  };
}

// ── Silence Detection ────────────────────────────────────────────────────────

function toDb(rms: number): number {
  return 20 * Math.log10(Math.max(rms, 1e-8));
}

function percentileValue(values: Float32Array, p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clampedP = Math.max(0, Math.min(1, p));
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(clampedP * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

function detectSilenceFromEnvelope(
  env: Float32Array,
  windowMs: number,
  totalDurationMs: number,
  opts: {
    thresholdDb?: number;
    absoluteFloorDb?: number;
    minSilenceMs?: number;
    padMs?: number;
    speechPercentile?: number;
    offsetMs?: number;
  },
) {
  const offsetMs = Math.max(0, Math.round(opts.offsetMs ?? 0));
  const durationMs = Math.max(0, Math.round(totalDurationMs));
  if (env.length === 0 || windowMs <= 0 || durationMs <= 0) {
    return {
      silenceSegments: [] as Array<{ startMs: number; endMs: number }>,
      speechSegments:
        durationMs > 0 ? [{ startMs: offsetMs, endMs: offsetMs + durationMs }] : [],
      referenceDb: -160,
      gateDb: DEFAULT_ABSOLUTE_FLOOR_DB,
    };
  }

  const thresholdDb = Number.isFinite(opts.thresholdDb)
    ? Number(opts.thresholdDb)
    : DEFAULT_THRESHOLD_DB;
  const absoluteFloorDb = Number.isFinite(opts.absoluteFloorDb)
    ? Number(opts.absoluteFloorDb)
    : DEFAULT_ABSOLUTE_FLOOR_DB;
  const minSilenceMs = Math.max(50, Math.round(opts.minSilenceMs ?? DEFAULT_MIN_SILENCE_MS));
  const padMs = Math.max(0, Math.round(opts.padMs ?? DEFAULT_PAD_MS));
  const percentile = Number.isFinite(opts.speechPercentile)
    ? Math.max(0.5, Math.min(0.99, Number(opts.speechPercentile)))
    : DEFAULT_SPEECH_PERCENTILE;

  const referenceDb = toDb(percentileValue(env, percentile));
  const gateDb = Math.min(referenceDb + thresholdDb, absoluteFloorDb);

  if (referenceDb < SIGNAL_REFERENCE_MIN_DB) {
    return {
      silenceSegments: [] as Array<{ startMs: number; endMs: number }>,
      speechSegments: [{ startMs: offsetMs, endMs: offsetMs + durationMs }],
      referenceDb,
      gateDb,
    };
  }

  const silenceSegments: Array<{ startMs: number; endMs: number }> = [];
  let runStartIdx = -1;
  for (let w = 0; w <= env.length; w += 1) {
    const isSilent = w < env.length && toDb(env[w]!) < gateDb;
    if (isSilent && runStartIdx < 0) {
      runStartIdx = w;
    } else if (!isSilent && runStartIdx >= 0) {
      const rawStartMs = runStartIdx * windowMs;
      const rawEndMs = Math.min(durationMs, w * windowMs);
      if (rawEndMs - rawStartMs >= minSilenceMs) {
        const paddedStart = Math.max(0, rawStartMs + padMs);
        const paddedEnd = Math.min(durationMs, rawEndMs - padMs);
        if (paddedEnd > paddedStart) {
          silenceSegments.push({
            startMs: offsetMs + paddedStart,
            endMs: offsetMs + paddedEnd,
          });
        }
      }
      runStartIdx = -1;
    }
  }

  const speechSegments: Array<{ startMs: number; endMs: number }> = [];
  let cursor = offsetMs;
  const absoluteEnd = offsetMs + durationMs;
  for (const sil of silenceSegments) {
    if (sil.startMs > cursor) {
      speechSegments.push({ startMs: cursor, endMs: sil.startMs });
    }
    cursor = Math.max(cursor, sil.endMs);
  }
  if (cursor < absoluteEnd) {
    speechSegments.push({ startMs: cursor, endMs: absoluteEnd });
  }

  return { silenceSegments, speechSegments, referenceDb, gateDb };
}

function decodeRmsEnvelopeStreaming(
  ffmpegPath: string,
  srcPath: string,
  windowMs: number,
  job: ActiveJob,
  opts: { startSec?: number; endSec?: number },
): Promise<{ env: Float32Array; decodedSamples: number }> {
  return new Promise((resolve, reject) => {
    if (job.abortController.signal.aborted) {
      reject(createAbortError('静音检测已取消'));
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
    args.push('-i', srcPath, '-vn', '-ac', '1', '-ar', String(PCM_SILENCE_SR), '-f', 'f32le', 'pipe:1');

    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    job.proc = proc;

    const winSamples = Math.max(1, Math.round((PCM_SILENCE_SR * windowMs) / 1000));
    const rmsList: number[] = [];
    let sumSq = 0;
    let inWin = 0;
    let decodedSamples = 0;
    let carry: Buffer | null = null;
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const onAbort = () => killProc(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProc(proc);
    }, AUDIO_TIMEOUT_MS);

    proc.stdout?.on('data', (chunk: Buffer) => {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      carry = null;
      const usable = buf.length - (buf.length % 4);
      if (usable < buf.length) carry = buf.subarray(usable);
      for (let off = 0; off < usable; off += 4) {
        const s = buf.readFloatLE(off);
        const v = Number.isFinite(s) ? s : 0;
        sumSq += v * v;
        inWin += 1;
        decodedSamples += 1;
        if (inWin >= winSamples) {
          rmsList.push(Math.sqrt(sumSq / inWin));
          sumSq = 0;
          inWin = 0;
        }
      }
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
        reject(createAbortError('静音检测已取消'));
        return;
      }
      if (timedOut) {
        reject(new Error(`静音分析超时 (${AUDIO_TIMEOUT_MS}ms)`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`静音分析失败 (FFmpeg exit ${code}): ${stderr.slice(-300)}`));
        return;
      }
      if (inWin > 0) {
        rmsList.push(Math.sqrt(sumSq / inWin));
      }
      resolve({
        env: Float32Array.from(rmsList),
        decodedSamples,
      });
    });
  });
}

async function runDetectSilence(requestId: string, options: Record<string, unknown>) {
  const adapter = getPlatformAdapter();
  const srcPath = adapter.normalizePath(String(options.srcPath ?? ''));
  if (!srcPath || !existsSync(srcPath)) {
    throw new Error(`找不到媒体文件：${srcPath}`);
  }
  const windowMs = Math.max(
    10,
    Math.round(typeof options.windowMs === 'number' ? options.windowMs : DEFAULT_WINDOW_MS),
  );
  const ffprobePath = typeof options.ffprobePath === 'string' ? options.ffprobePath : undefined;
  const probed = await probeMedia(srcPath, 30, ffprobePath);

  if (!probed.hasAudio) {
    const dur = Math.max(0, probed.durationSec);
    return {
      silenceSegments: [],
      speechSegments: dur > 0 ? [{ startMs: 0, endMs: Math.round(dur * 1000) }] : [],
      totalSilenceSec: 0,
      durationSec: dur,
      referenceDb: -160,
      gateDb:
        typeof options.absoluteFloorDb === 'number'
          ? options.absoluteFloorDb
          : DEFAULT_ABSOLUTE_FLOOR_DB,
    };
  }

  const ffmpegPath =
    typeof options.ffmpegPath === 'string' && options.ffmpegPath
      ? options.ffmpegPath
      : await adapter.findFfmpeg();
  const startSec =
    typeof options.startSec === 'number' && Number.isFinite(options.startSec) && options.startSec > 0
      ? options.startSec
      : 0;
  const endSec =
    typeof options.endSec === 'number' &&
    Number.isFinite(options.endSec) &&
    options.endSec > startSec
      ? options.endSec
      : undefined;

  const job: ActiveJob = { abortController: new AbortController(), proc: null };
  activeJobs.set(requestId, job);
  try {
    const { env, decodedSamples } = await decodeRmsEnvelopeStreaming(
      ffmpegPath,
      srcPath,
      windowMs,
      job,
      { startSec, endSec },
    );
    const measuredSec = decodedSamples / PCM_SILENCE_SR;
    const durationSec =
      endSec !== undefined
        ? Math.max(0, Math.min(endSec - startSec, measuredSec > 0 ? measuredSec : endSec - startSec))
        : measuredSec > 0
          ? measuredSec
          : Math.max(0, probed.durationSec - startSec);

    const detected = detectSilenceFromEnvelope(env, windowMs, durationSec * 1000, {
      thresholdDb: typeof options.thresholdDb === 'number' ? options.thresholdDb : undefined,
      absoluteFloorDb:
        typeof options.absoluteFloorDb === 'number' ? options.absoluteFloorDb : undefined,
      minSilenceMs: typeof options.minSilenceMs === 'number' ? options.minSilenceMs : undefined,
      padMs: typeof options.padMs === 'number' ? options.padMs : undefined,
      speechPercentile:
        typeof options.speechPercentile === 'number' ? options.speechPercentile : undefined,
      offsetMs: Math.round(startSec * 1000),
    });

    const totalSilenceMs = detected.silenceSegments.reduce(
      (sum, seg) => sum + Math.max(0, seg.endMs - seg.startMs),
      0,
    );

    return {
      silenceSegments: detected.silenceSegments,
      speechSegments: detected.speechSegments,
      totalSilenceSec: Math.round((totalSilenceMs / 1000) * 1000) / 1000,
      durationSec: Math.round(durationSec * 1000) / 1000,
      referenceDb: Math.round(detected.referenceDb * 10) / 10,
      gateDb: Math.round(detected.gateDb * 10) / 10,
    };
  } finally {
    activeJobs.delete(requestId);
  }
}

// ── Loudness Analysis ────────────────────────────────────────────────────────

function clampVolumeMultiplier(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.max(0.1, Math.min(2.0, value)) * 1000) / 1000;
}

function computeLoudnessSuggestion(
  integratedLufs: number,
  truePeakDb: number,
  targetLufs = DEFAULT_TARGET_LUFS,
  lra?: number,
) {
  const safeTarget = Number.isFinite(targetLufs)
    ? Math.max(-36, Math.min(-5, targetLufs))
    : DEFAULT_TARGET_LUFS;
  const isSilent = !Number.isFinite(integratedLufs) || integratedLufs <= -70;
  const safeIntegrated = isSilent ? -70 : Math.round(integratedLufs * 100) / 100;
  const safePeak = Number.isFinite(truePeakDb) ? Math.round(truePeakDb * 100) / 100 : -70;
  if (isSilent) {
    return {
      integratedLufs: safeIntegrated,
      truePeakDb: safePeak,
      targetLufs: safeTarget,
      gainDb: 0,
      suggestedVolumeMultiplier: 1,
      isSilent: true,
      ...(typeof lra === 'number' && Number.isFinite(lra) ? { lra } : {}),
    };
  }
  const gainDb = Math.round((safeTarget - safeIntegrated) * 100) / 100;
  return {
    integratedLufs: safeIntegrated,
    truePeakDb: safePeak,
    targetLufs: safeTarget,
    gainDb,
    suggestedVolumeMultiplier: clampVolumeMultiplier(Math.pow(10, gainDb / 20)),
    isSilent: false,
    ...(typeof lra === 'number' && Number.isFinite(lra) ? { lra } : {}),
  };
}

function parseLoudnormJson(
  stderr: string,
): { integratedLufs: number; truePeakDb: number; lra?: number } | null {
  const match = /\{[^{}]*"input_i"\s*:\s*"[^"]*"[^{}]*\}/s.exec(stderr);
  if (!match) return null;
  try {
    const data = JSON.parse(match[0]) as Record<string, string>;
    const rawI = String(data.input_i ?? '').trim().toLowerCase();
    const rawTp = String(data.input_tp ?? '').trim().toLowerCase();
    const rawLra = String(data.input_lra ?? '').trim().toLowerCase();
    const integratedLufs = rawI === '-inf' || rawI === 'inf' ? -70 : Number(rawI);
    const truePeakDb = rawTp === '-inf' || rawTp === 'inf' ? -70 : Number(rawTp);
    const lra = rawLra && rawLra !== '-inf' ? Number(rawLra) : undefined;
    if (!Number.isFinite(integratedLufs)) return null;
    return {
      integratedLufs,
      truePeakDb: Number.isFinite(truePeakDb) ? truePeakDb : -70,
      ...(typeof lra === 'number' && Number.isFinite(lra) ? { lra } : {}),
    };
  } catch {
    return null;
  }
}

function parseEbur128Summary(
  stderr: string,
): { integratedLufs: number; truePeakDb: number; lra?: number } | null {
  const summaryIdx = stderr.lastIndexOf('Summary:');
  const tail = summaryIdx >= 0 ? stderr.slice(summaryIdx) : stderr.slice(-2048);
  const iMatch = /\bI:\s*([-+\d.]+|-inf)\s*LUFS/i.exec(tail);
  if (!iMatch) return null;
  const integratedLufs = iMatch[1]!.toLowerCase() === '-inf' ? -70 : Number(iMatch[1]);
  const tpMatch = /\bPeak:\s*([-+\d.]+|-inf)\s*dBFS/i.exec(tail);
  const truePeakDb =
    tpMatch && tpMatch[1]!.toLowerCase() !== '-inf' ? Number(tpMatch[1]) : -70;
  const lraMatch = /\bLRA:\s*([-+\d.]+)\s*LU/i.exec(tail);
  const lra = lraMatch ? Number(lraMatch[1]) : undefined;
  if (!Number.isFinite(integratedLufs)) return null;
  return {
    integratedLufs,
    truePeakDb: Number.isFinite(truePeakDb) ? truePeakDb : -70,
    ...(typeof lra === 'number' && Number.isFinite(lra) ? { lra } : {}),
  };
}

function runFfmpegAudioFilter(
  ffmpegPath: string,
  srcPath: string,
  af: string,
  job: ActiveJob,
  opts: { startSec?: number; endSec?: number },
): Promise<{ stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    if (job.abortController.signal.aborted) {
      reject(createAbortError('响度分析已取消'));
      return;
    }
    const args: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'info'];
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
    args.push('-i', srcPath, '-vn', '-af', af, '-f', 'null', '-');

    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    job.proc = proc;

    let stderr = '';
    let settled = false;
    let timedOut = false;

    const onAbort = () => killProc(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProc(proc);
    }, AUDIO_TIMEOUT_MS);

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 512 * 1024) stderr += chunk.toString('utf8');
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
        reject(createAbortError('响度分析已取消'));
        return;
      }
      if (timedOut) {
        reject(new Error(`响度分析超时 (${AUDIO_TIMEOUT_MS}ms)`));
        return;
      }
      resolve({ stderr, exitCode: code ?? 1 });
    });
  });
}

async function runAnalyzeLoudness(requestId: string, options: Record<string, unknown>) {
  const adapter = getPlatformAdapter();
  const srcPath = adapter.normalizePath(String(options.srcPath ?? ''));
  if (!srcPath || !existsSync(srcPath)) {
    throw new Error(`找不到音频文件：${srcPath}`);
  }
  const targetLufs =
    typeof options.targetLufs === 'number' && Number.isFinite(options.targetLufs)
      ? options.targetLufs
      : DEFAULT_TARGET_LUFS;
  const ffmpegPath =
    typeof options.ffmpegPath === 'string' && options.ffmpegPath
      ? options.ffmpegPath
      : await adapter.findFfmpeg();

  const job: ActiveJob = { abortController: new AbortController(), proc: null };
  activeJobs.set(requestId, job);
  try {
    const startSec = typeof options.startSec === 'number' ? options.startSec : undefined;
    const endSec = typeof options.endSec === 'number' ? options.endSec : undefined;

    const loudnormRun = await runFfmpegAudioFilter(
      ffmpegPath,
      srcPath,
      `loudnorm=I=${targetLufs}:TP=-1.5:LRA=11:print_format=json`,
      job,
      { startSec, endSec },
    );
    const parsedJson = parseLoudnormJson(loudnormRun.stderr);
    if (parsedJson) {
      return computeLoudnessSuggestion(
        parsedJson.integratedLufs,
        parsedJson.truePeakDb,
        targetLufs,
        parsedJson.lra,
      );
    }

    const eburRun = await runFfmpegAudioFilter(
      ffmpegPath,
      srcPath,
      'ebur128=peak=true',
      job,
      { startSec, endSec },
    );
    const parsedEbur = parseEbur128Summary(eburRun.stderr);
    if (parsedEbur) {
      return computeLoudnessSuggestion(
        parsedEbur.integratedLufs,
        parsedEbur.truePeakDb,
        targetLufs,
        parsedEbur.lra,
      );
    }

    throw new Error(
      `无法解析音频响度数据: ${(eburRun.stderr || loudnormRun.stderr).slice(-300)}`,
    );
  } finally {
    activeJobs.delete(requestId);
  }
}

// ── Beat / Tempo Onset Analysis ──────────────────────────────────────────────

function decodeMonoBeatFrames(
  ffmpegPath: string,
  srcPath: string,
  job: ActiveJob,
  opts: { startSec?: number; endSec?: number },
): Promise<{ hopEnergy: Float32Array; totalSamples: number }> {
  return new Promise((resolve, reject) => {
    if (job.abortController.signal.aborted) {
      reject(createAbortError('节拍分析已取消'));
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
    args.push('-i', srcPath, '-vn', '-ac', '1', '-ar', String(PCM_BEAT_SR), '-f', 'f32le', 'pipe:1');

    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    job.proc = proc;

    const energies: number[] = [];
    let sumSq = 0;
    let inHop = 0;
    let totalSamples = 0;
    let carry: Buffer | null = null;
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const onAbort = () => killProc(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProc(proc);
    }, AUDIO_TIMEOUT_MS);

    proc.stdout?.on('data', (chunk: Buffer) => {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      carry = null;
      const usable = buf.length - (buf.length % 4);
      if (usable < buf.length) carry = buf.subarray(usable);
      for (let off = 0; off < usable; off += 4) {
        const s = buf.readFloatLE(off);
        const v = Number.isFinite(s) ? s : 0;
        sumSq += v * v;
        inHop += 1;
        totalSamples += 1;
        if (inHop >= BEAT_HOP_SAMPLES) {
          energies.push(Math.sqrt(sumSq / inHop));
          sumSq = 0;
          inHop = 0;
        }
      }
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
        reject(createAbortError('节拍分析已取消'));
        return;
      }
      if (timedOut) {
        reject(new Error(`节拍分析解码超时 (${AUDIO_TIMEOUT_MS}ms)`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`节拍分析解码失败 (FFmpeg exit ${code}): ${stderr.slice(-300)}`));
        return;
      }
      if (inHop > 0) energies.push(Math.sqrt(sumSq / inHop));
      resolve({ hopEnergy: Float32Array.from(energies), totalSamples });
    });
  });
}

async function estimateBeatsFromHopEnergy(
  hopEnergy: Float32Array,
  durationSec: number,
  offsetSec: number,
  minBpm = 60,
  maxBpm = 180,
): Promise<Omit<BeatAnalysisResult, 'ok' | 'available' | 'reason'>> {
  const n = hopEnergy.length;
  if (n < 16 || durationSec <= 0.2) {
    return {
      bpm: 0,
      confidence: 0,
      beatsSec: [],
      downbeatsSec: [],
      onsetsSec: [],
      durationSec: Math.round(durationSec * 1000) / 1000,
    };
  }

  const hopSec = BEAT_HOP_SAMPLES / PCM_BEAT_SR;
  // Positive log-energy flux as onset strength
  const flux = new Float32Array(n);
  let prevLog = Math.log1p(hopEnergy[0]! * 100);
  for (let i = 1; i < n; i += 1) {
    const curLog = Math.log1p(hopEnergy[i]! * 100);
    const diff = curLog - prevLog;
    flux[i] = diff > 0 ? diff : 0;
    prevLog = curLog;
  }

  // Adaptive local mean subtraction + peak picking for onsets
  const winRadius = 15;
  const onsetsSec: number[] = [];
  const normFlux = new Float32Array(n);
  let maxFlux = 0;
  for (let i = 0; i < n; i += 1) {
    const lo = Math.max(0, i - winRadius);
    const hi = Math.min(n - 1, i + winRadius);
    let sum = 0;
    for (let j = lo; j <= hi; j += 1) sum += flux[j]!;
    const mean = sum / (hi - lo + 1);
    const v = Math.max(0, flux[i]! - mean * 1.35);
    normFlux[i] = v;
    if (v > maxFlux) maxFlux = v;
  }

  if (maxFlux <= 1e-5) {
    return {
      bpm: 0,
      confidence: 0,
      beatsSec: [],
      downbeatsSec: [],
      onsetsSec: [],
      durationSec: Math.round(durationSec * 1000) / 1000,
    };
  }

  const peakThresh = maxFlux * 0.22;
  const minOnsetGapHops = Math.max(3, Math.round(0.08 / hopSec));
  let lastOnsetHop = -minOnsetGapHops;
  for (let i = 1; i < n - 1; i += 1) {
    const v = normFlux[i]!;
    if (
      v >= peakThresh &&
      v >= normFlux[i - 1]! &&
      v >= normFlux[i + 1]! &&
      i - lastOnsetHop >= minOnsetGapHops
    ) {
      onsetsSec.push(Math.round((offsetSec + i * hopSec) * 1000) / 1000);
      lastOnsetHop = i;
    }
  }

  // Autocorrelation over onset flux to find dominant period in [minBpm, maxBpm]
  const safeMinBpm = Math.max(40, Math.min(200, minBpm));
  const safeMaxBpm = Math.max(safeMinBpm + 10, Math.min(240, maxBpm));
  const minLag = Math.max(4, Math.floor(60 / safeMaxBpm / hopSec));
  const maxLag = Math.min(Math.floor(n / 2), Math.ceil(60 / safeMinBpm / hopSec));

  let bestLag = minLag;
  let bestScore = -1;
  let totalScore = 0;
  let lagCount = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let corr = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i += 1) {
      corr += normFlux[i]! * normFlux[i + lag]!;
    }
    const normCorr = corr / Math.max(1, limit);
    totalScore += normCorr;
    lagCount += 1;
    if (normCorr > bestScore) {
      bestScore = normCorr;
      bestLag = lag;
    }
    if (lagCount % 32 === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  const periodSec = bestLag * hopSec;
  const bpm = periodSec > 0 ? Math.round((60 / periodSec) * 10) / 10 : 120;
  const avgScore = lagCount > 0 ? totalScore / lagCount : 0;
  const confidence =
    bestScore > 0 && avgScore > 0
      ? Math.round(Math.min(1, Math.max(0, (bestScore - avgScore) / (bestScore + 1e-6))) * 1000) /
        1000
      : 0;

  // Align beat grid phase to maximize onset flux hit score
  const periodHops = Math.max(4, Math.round(periodSec / hopSec));
  let bestPhase = 0;
  let bestPhaseScore = -1;
  for (let phase = 0; phase < periodHops; phase += 1) {
    let score = 0;
    for (let idx = phase; idx < n; idx += periodHops) {
      score +=
        normFlux[idx]! +
        (idx > 0 ? normFlux[idx - 1]! * 0.5 : 0) +
        (idx + 1 < n ? normFlux[idx + 1]! * 0.5 : 0);
    }
    if (score > bestPhaseScore) {
      bestPhaseScore = score;
      bestPhase = phase;
    }
  }

  const beatsSec: number[] = [];
  const downbeatsSec: number[] = [];
  let beatIdx = 0;
  for (let t = bestPhase * hopSec; t <= durationSec + 1e-6; t += periodSec) {
    const absTime = Math.round((offsetSec + t) * 1000) / 1000;
    beatsSec.push(absTime);
    if (beatIdx % 4 === 0) {
      downbeatsSec.push(absTime);
    }
    beatIdx += 1;
  }

  return {
    bpm,
    confidence,
    beatsSec,
    downbeatsSec,
    onsetsSec,
    durationSec: Math.round(durationSec * 1000) / 1000,
  };
}

async function runAnalyzeBeats(
  requestId: string,
  options: Record<string, unknown>,
): Promise<BeatAnalysisResult> {
  const caps = await probeCapabilities();
  if (!caps.beat?.available) {
    return {
      ok: false,
      available: false,
      reason: caps.beat?.reason ?? UNAVAILABLE_MODEL_REASON,
      bpm: 0,
      confidence: 0,
      beatsSec: [],
      downbeatsSec: [],
      onsetsSec: [],
      durationSec: 0,
    };
  }

  const adapter = getPlatformAdapter();
  const srcPath = adapter.normalizePath(String(options.srcPath ?? ''));
  if (!srcPath || !existsSync(srcPath)) {
    throw new Error(`找不到媒体文件：${srcPath}`);
  }

  const ffmpegPath =
    (typeof options.ffmpegPath === 'string' && options.ffmpegPath) ||
    (await resolveFfmpegSafe());
  if (!ffmpegPath) {
    return {
      ok: false,
      available: false,
      reason: UNAVAILABLE_MODEL_REASON,
      bpm: 0,
      confidence: 0,
      beatsSec: [],
      downbeatsSec: [],
      onsetsSec: [],
      durationSec: 0,
    };
  }

  const startSec =
    typeof options.startSec === 'number' && Number.isFinite(options.startSec) && options.startSec > 0
      ? options.startSec
      : 0;
  const endSec =
    typeof options.endSec === 'number' && Number.isFinite(options.endSec) && options.endSec > startSec
      ? options.endSec
      : undefined;

  const job: ActiveJob = { abortController: new AbortController(), proc: null };
  activeJobs.set(requestId, job);
  try {
    const { hopEnergy, totalSamples } = await decodeMonoBeatFrames(ffmpegPath, srcPath, job, {
      startSec,
      endSec,
    });
    const durationSec = totalSamples / PCM_BEAT_SR;
    const est = await estimateBeatsFromHopEnergy(
      hopEnergy,
      durationSec,
      startSec,
      typeof options.minBpm === 'number' ? options.minBpm : 60,
      typeof options.maxBpm === 'number' ? options.maxBpm : 180,
    );
    return {
      ok: true,
      available: true,
      ...est,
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
    case 'detect-silence':
      return runDetectSilence(requestId, opts);
    case 'analyze-loudness':
      return runAnalyzeLoudness(requestId, opts);
    case 'analyze-beats':
      return runAnalyzeBeats(requestId, opts);
    default:
      throw new Error(`rhythmWorker 不支持的操作: ${action}`);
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
