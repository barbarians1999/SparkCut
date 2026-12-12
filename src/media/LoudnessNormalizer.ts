import { aiWorkerSupervisor } from '../ai/workerSupervisor';

export interface LoudnessAnalysisOptions {
  srcPath: string;
  startSec?: number;
  endSec?: number;
  /** Target integrated loudness in LUFS (default -14; spoken-word standard -16 also common). */
  targetLufs?: number;
  ffmpegPath?: string;
  signal?: AbortSignal;
}

export interface LoudnessAnalysisResult {
  integratedLufs: number;
  truePeakDb: number;
  targetLufs: number;
  gainDb: number;
  suggestedVolumeMultiplier: number;
  isSilent: boolean;
  lra?: number;
}

const DEFAULT_TARGET_LUFS = -14;
const MIN_VOLUME_MULTIPLIER = 0.1;
const MAX_VOLUME_MULTIPLIER = 2.0;

function createAbortError(): Error {
  const err = new Error('响度分析已取消');
  err.name = 'AbortError';
  return err;
}

export function clampVolumeMultiplier(value: number): number {
  if (!Number.isFinite(value)) return 1;
  const clamped = Math.max(MIN_VOLUME_MULTIPLIER, Math.min(MAX_VOLUME_MULTIPLIER, value));
  return Math.round(clamped * 1000) / 1000;
}

export function computeLoudnessSuggestion(
  integratedLufs: number,
  truePeakDb: number,
  targetLufs = DEFAULT_TARGET_LUFS,
  lra?: number,
): LoudnessAnalysisResult {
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

export async function analyzeAudioLoudness(
  options: LoudnessAnalysisOptions,
): Promise<LoudnessAnalysisResult> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const payload = {
    srcPath: options.srcPath,
    startSec: options.startSec,
    endSec: options.endSec,
    targetLufs: options.targetLufs,
    ffmpegPath: options.ffmpegPath,
  };

  return aiWorkerSupervisor.runTask<LoudnessAnalysisResult>(
    'rhythmWorker',
    'analyze-loudness',
    payload,
    {
      timeoutMs: 200_000,
      signal: options.signal,
    },
  );
}
