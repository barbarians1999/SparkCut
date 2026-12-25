import { aiWorkerSupervisor } from '../ai/workerSupervisor';
import { createAbortError } from '../platform/processUtils';
import {
  clampVolumeMultiplier,
  computeLoudnessSuggestion,
  parseEbur128Summary,
  parseLoudnormJson,
  type LoudnessSuggestionResult,
} from './rhythmCore';

export {
  clampVolumeMultiplier,
  computeLoudnessSuggestion,
  parseEbur128Summary,
  parseLoudnormJson,
};

export interface LoudnessAnalysisOptions {
  srcPath: string;
  startSec?: number;
  endSec?: number;
  /** Target integrated loudness in LUFS (default -14; spoken-word standard -16 also common). */
  targetLufs?: number;
  ffmpegPath?: string;
  signal?: AbortSignal;
}

export type LoudnessAnalysisResult = LoudnessSuggestionResult;

export async function analyzeAudioLoudness(
  options: LoudnessAnalysisOptions,
): Promise<LoudnessAnalysisResult> {
  if (options.signal?.aborted) {
    throw createAbortError('响度分析已取消');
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
