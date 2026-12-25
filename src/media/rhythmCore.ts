import { clamp, clamp01 } from '../core/math';

export interface SilenceSegment {
  startMs: number;
  endMs: number;
}

export interface SpeechSegment {
  startMs: number;
  endMs: number;
}

export interface LoudnessSuggestionResult {
  integratedLufs: number;
  truePeakDb: number;
  targetLufs: number;
  gainDb: number;
  suggestedVolumeMultiplier: number;
  isSilent: boolean;
  lra?: number;
}

export const DEFAULT_SILENCE_WINDOW_MS = 50;
export const DEFAULT_SILENCE_THRESHOLD_DB = -26;
export const DEFAULT_SILENCE_ABSOLUTE_FLOOR_DB = -35;
export const DEFAULT_SILENCE_MIN_MS = 600;
export const DEFAULT_SILENCE_PAD_MS = 150;
export const DEFAULT_SPEECH_PERCENTILE = 0.85;
export const SIGNAL_REFERENCE_MIN_DB = -60;

export const DEFAULT_TARGET_LUFS = -14;
const MIN_VOLUME_MULTIPLIER = 0.1;
const MAX_VOLUME_MULTIPLIER = 2.0;

export function toDb(rms: number): number {
  return 20 * Math.log10(Math.max(rms, 1e-8));
}

export function percentileValue(values: Float32Array, p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clampedP = clamp01(p);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(clampedP * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

export function computeRmsEnvelope(
  samples: Float32Array,
  sampleRate: number,
  windowMs = DEFAULT_SILENCE_WINDOW_MS,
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
      gateDb: DEFAULT_SILENCE_ABSOLUTE_FLOOR_DB,
    };
  }

  const thresholdDb = Number.isFinite(opts?.thresholdDb)
    ? Number(opts!.thresholdDb)
    : DEFAULT_SILENCE_THRESHOLD_DB;
  const absoluteFloorDb = Number.isFinite(opts?.absoluteFloorDb)
    ? Number(opts!.absoluteFloorDb)
    : DEFAULT_SILENCE_ABSOLUTE_FLOOR_DB;
  const minSilenceMs = Math.max(50, Math.round(opts?.minSilenceMs ?? DEFAULT_SILENCE_MIN_MS));
  const padMs = Math.max(0, Math.round(opts?.padMs ?? DEFAULT_SILENCE_PAD_MS));
  const percentile = Number.isFinite(opts?.speechPercentile)
    ? clamp(Number(opts!.speechPercentile), 0.5, 0.99)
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

export function clampVolumeMultiplier(value: number): number {
  if (!Number.isFinite(value)) return 1;
  const clamped = clamp(value, MIN_VOLUME_MULTIPLIER, MAX_VOLUME_MULTIPLIER);
  return Math.round(clamped * 1000) / 1000;
}

export function computeLoudnessSuggestion(
  integratedLufs: number,
  truePeakDb: number,
  targetLufs = DEFAULT_TARGET_LUFS,
  lra?: number,
): LoudnessSuggestionResult {
  const safeTarget = Number.isFinite(targetLufs)
    ? clamp(targetLufs, -36, -5)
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
  const rawMultiplier = Math.pow(10, gainDb / 20);
  return {
    integratedLufs: safeIntegrated,
    truePeakDb: safePeak,
    targetLufs: safeTarget,
    gainDb,
    suggestedVolumeMultiplier: clampVolumeMultiplier(rawMultiplier),
    isSilent: false,
    ...(typeof lra === 'number' && Number.isFinite(lra) ? { lra } : {}),
  };
}

export function parseLoudnormJson(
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

export function parseEbur128Summary(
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
