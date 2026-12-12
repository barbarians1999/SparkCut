import {
  aiWorkerSupervisor,
  DISABLED_CAPABILITY_REASON,
  UNAVAILABLE_MODEL_REASON,
} from '../ai/workerSupervisor';

export interface SilenceSegment {
  startMs: number;
  endMs: number;
}

export interface SpeechSegment {
  startMs: number;
  endMs: number;
}

export interface SilenceDetectorOptions {
  srcPath: string;
  startSec?: number;
  endSec?: number;
  windowMs?: number;
  /** Relative threshold below P85 speech reference level in dB (default -26). */
  thresholdDb?: number;
  /** Absolute silence ceiling in dBFS (default -35). */
  absoluteFloorDb?: number;
  /** Minimum silent run length in ms (default 600). */
  minSilenceMs?: number;
  /** Breathing pad kept on each side of speech in ms (default 150). */
  padMs?: number;
  /** Speech reference quantile 0..1 (default 0.85 for P85). */
  speechPercentile?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
  signal?: AbortSignal;
}

export interface SilenceDetectionResult {
  silenceSegments: SilenceSegment[];
  speechSegments: SpeechSegment[];
  totalSilenceSec: number;
  durationSec: number;
  referenceDb: number;
  gateDb: number;
}

const DEFAULT_WINDOW_MS = 50;
const DEFAULT_THRESHOLD_DB = -26;
const DEFAULT_ABSOLUTE_FLOOR_DB = -35;
const DEFAULT_MIN_SILENCE_MS = 600;
const DEFAULT_PAD_MS = 150;
const DEFAULT_SPEECH_PERCENTILE = 0.85;
const SIGNAL_REFERENCE_MIN_DB = -60;

function toDb(rms: number): number {
  return 20 * Math.log10(Math.max(rms, 1e-8));
}

function createAbortError(): Error {
  const err = new Error('静音检测已取消');
  err.name = 'AbortError';
  return err;
}

export function computeRmsEnvelope(
  samples: Float32Array,
  sampleRate: number,
  windowMs = DEFAULT_WINDOW_MS,
): Float32Array {
  if (samples.length === 0 || sampleRate <= 0 || windowMs <= 0) return new Float32Array(0);
  const winSize = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const count = Math.ceil(samples.length / winSize);
  const env = new Float32Array(count);
  for (let w = 0; w < count; w += 1) {
    const start = w * winSize;
    const end = Math.min(start + winSize, samples.length);
    let sumSq = 0;
    for (let i = start; i < end; i += 1) {
      const s = samples[i]!;
      sumSq += s * s;
    }
    env[w] = Math.sqrt(sumSq / Math.max(1, end - start));
  }
  return env;
}

function percentileValue(values: Float32Array, p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clampedP = Math.max(0, Math.min(1, p));
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(clampedP * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

export function detectSilenceFromEnvelope(
  env: Float32Array,
  windowMs: number,
  totalDurationMs: number,
  opts?: {
    thresholdDb?: number;
    absoluteFloorDb?: number;
    minSilenceMs?: number;
    padMs?: number;
    speechPercentile?: number;
    offsetMs?: number;
  },
): {
  silenceSegments: SilenceSegment[];
  speechSegments: SpeechSegment[];
  referenceDb: number;
  gateDb: number;
} {
  const offsetMs = Math.max(0, Math.round(opts?.offsetMs ?? 0));
  const durationMs = Math.max(0, Math.round(totalDurationMs));
  if (env.length === 0 || windowMs <= 0 || durationMs <= 0) {
    return {
      silenceSegments: [],
      speechSegments: durationMs > 0 ? [{ startMs: offsetMs, endMs: offsetMs + durationMs }] : [],
      referenceDb: -160,
      gateDb: DEFAULT_ABSOLUTE_FLOOR_DB,
    };
  }

  const thresholdDb = Number.isFinite(opts?.thresholdDb)
    ? Number(opts!.thresholdDb)
    : DEFAULT_THRESHOLD_DB;
  const absoluteFloorDb = Number.isFinite(opts?.absoluteFloorDb)
    ? Number(opts!.absoluteFloorDb)
    : DEFAULT_ABSOLUTE_FLOOR_DB;
  const minSilenceMs = Math.max(50, Math.round(opts?.minSilenceMs ?? DEFAULT_MIN_SILENCE_MS));
  const padMs = Math.max(0, Math.round(opts?.padMs ?? DEFAULT_PAD_MS));
  const percentile = Number.isFinite(opts?.speechPercentile)
    ? Math.max(0.5, Math.min(0.99, Number(opts!.speechPercentile)))
    : DEFAULT_SPEECH_PERCENTILE;

  const referenceDb = toDb(percentileValue(env, percentile));
  const gateDb = Math.min(referenceDb + thresholdDb, absoluteFloorDb);

  if (referenceDb < SIGNAL_REFERENCE_MIN_DB) {
    return {
      silenceSegments: [],
      speechSegments: [{ startMs: offsetMs, endMs: offsetMs + durationMs }],
      referenceDb,
      gateDb,
    };
  }

  const silenceSegments: SilenceSegment[] = [];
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

  const speechSegments: SpeechSegment[] = [];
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

export async function detectAudioSilence(
  options: SilenceDetectorOptions,
): Promise<SilenceDetectionResult> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }
  if (!aiWorkerSupervisor.isCapabilityEnabled('silence')) {
    throw new Error(DISABLED_CAPABILITY_REASON);
  }
  if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
    throw new Error(UNAVAILABLE_MODEL_REASON);
  }

  const payload = {
    srcPath: options.srcPath,
    startSec: options.startSec,
    endSec: options.endSec,
    windowMs: options.windowMs,
    thresholdDb: options.thresholdDb,
    absoluteFloorDb: options.absoluteFloorDb,
    minSilenceMs: options.minSilenceMs,
    padMs: options.padMs,
    speechPercentile: options.speechPercentile,
    ffmpegPath: options.ffmpegPath,
    ffprobePath: options.ffprobePath,
  };

  return aiWorkerSupervisor.runTask<SilenceDetectionResult>(
    'rhythmWorker',
    'detect-silence',
    payload,
    {
      timeoutMs: 200_000,
      signal: options.signal,
    },
  );
}
