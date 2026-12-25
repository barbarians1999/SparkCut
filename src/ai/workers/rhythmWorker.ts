import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { clamp, clamp01 } from '../../core/math';
import { probeMedia } from '../../media/ffprobe';
import {
  computeLoudnessSuggestion,
  DEFAULT_SILENCE_ABSOLUTE_FLOOR_DB,
  DEFAULT_SILENCE_WINDOW_MS,
  DEFAULT_TARGET_LUFS,
  detectSilenceFromEnvelope,
  parseEbur128Summary,
  parseLoudnormJson,
} from '../../media/rhythmCore';
import { getPlatformAdapter } from '../../platform/index';
import type {
  BeatAnalysisResult,
  CapabilityProbeInfo,
  LocalAiCapability,
  MainToWorkerMessage,
} from '../workerSupervisor';
import {
  createWorkerAbortError,
  isLocalAiDisabled,
  killWorkerProcessTree,
  readWorkerEnv,
  registerWorkerLifecycle,
  resolveFfmpegSafe,
  sendWorkerMsg,
  UNAVAILABLE_MODEL_REASON,
} from './workerRuntime';

const PCM_SILENCE_SR = 8000;
const PCM_BEAT_SR = 22050;
const BEAT_HOP_SAMPLES = 220; // ~10ms hop at 22050Hz
const AUDIO_TIMEOUT_MS = 180_000;

interface ActiveJob {
  abortController: AbortController;
  proc: ChildProcess | null;
}

const activeJobs = new Map<string, ActiveJob>();

async function probeCapabilities(): Promise<
  Partial<Record<LocalAiCapability, CapabilityProbeInfo>>
> {
  if (isLocalAiDisabled()) {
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

  const beatModelOverride = readWorkerEnv('ZRJD2_BEAT_MODEL', 'ZUOREN_BEAT_MODEL');
  const beatModelRequired =
    readWorkerEnv('ZRJD2_BEAT_REQUIRE_MODEL', 'ZUOREN_BEAT_REQUIRE_MODEL') === '1';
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

function decodeRmsEnvelopeStreaming(
  ffmpegPath: string,
  srcPath: string,
  windowMs: number,
  job: ActiveJob,
  opts: { startSec?: number; endSec?: number },
): Promise<{ env: Float32Array; decodedSamples: number }> {
  return new Promise((resolve, reject) => {
    if (job.abortController.signal.aborted) {
      reject(createWorkerAbortError('静音检测已取消'));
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

    const onAbort = () => killWorkerProcessTree(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killWorkerProcessTree(proc);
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
        reject(createWorkerAbortError('静音检测已取消'));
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
    Math.round(typeof options.windowMs === 'number' ? options.windowMs : DEFAULT_SILENCE_WINDOW_MS),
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
          : DEFAULT_SILENCE_ABSOLUTE_FLOOR_DB,
    };
  }

  const ffmpegPath = await resolveFfmpegSafe(
    typeof options.ffmpegPath === 'string' ? options.ffmpegPath : undefined,
  );
  if (!ffmpegPath) {
    throw new Error('找不到 FFmpeg 可执行文件');
  }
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

function runFfmpegAudioFilter(
  ffmpegPath: string,
  srcPath: string,
  af: string,
  job: ActiveJob,
  opts: { startSec?: number; endSec?: number },
): Promise<{ stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    if (job.abortController.signal.aborted) {
      reject(createWorkerAbortError('响度分析已取消'));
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

    const onAbort = () => killWorkerProcessTree(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killWorkerProcessTree(proc);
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
        reject(createWorkerAbortError('响度分析已取消'));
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
  const ffmpegPath = await resolveFfmpegSafe(
    typeof options.ffmpegPath === 'string' ? options.ffmpegPath : undefined,
  );
  if (!ffmpegPath) {
    throw new Error('找不到 FFmpeg 可执行文件');
  }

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
      reject(createWorkerAbortError('节拍分析已取消'));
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

    const onAbort = () => killWorkerProcessTree(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killWorkerProcessTree(proc);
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
        reject(createWorkerAbortError('节拍分析已取消'));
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
  const safeMinBpm = clamp(minBpm, 40, 200);
  const safeMaxBpm = clamp(maxBpm, safeMinBpm + 10, 240);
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
      ? Math.round(clamp01((bestScore - avgScore) / (bestScore + 1e-6)) * 1000) /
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
    job.abortController.abort(createWorkerAbortError('音频分析已取消'));
    killWorkerProcessTree(job.proc);
  }
  activeJobs.clear();
  process.exit(0);
}

process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as MainToWorkerMessage;

  if (msg.kind === 'ping') {
    void probeCapabilities().then((capabilities) => {
      sendWorkerMsg({ kind: 'pong', id: msg.id, capabilities });
    });
    return;
  }

  if (msg.kind === 'cancel') {
    const job = activeJobs.get(msg.requestId);
    if (job) {
      job.abortController.abort(createWorkerAbortError('音频分析已取消'));
      killWorkerProcessTree(job.proc);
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
        sendWorkerMsg({ kind: 'result', requestId: msg.requestId, ok: true, data });
      })
      .catch((err) => {
        sendWorkerMsg({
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

registerWorkerLifecycle(shutdownWorker);

void probeCapabilities().then((capabilities) => {
  sendWorkerMsg({ kind: 'ready', pid: process.pid, capabilities });
});
