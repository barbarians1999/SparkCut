import {
  aiWorkerSupervisor,
  DISABLED_CAPABILITY_REASON,
  UNAVAILABLE_MODEL_REASON,
} from '../ai/workerSupervisor';
import { createAbortError, readEnvWithLegacy } from '../platform/processUtils';
import {
  computeRmsEnvelope,
  detectSilenceFromEnvelope,
  type SilenceSegment,
  type SpeechSegment,
} from './rhythmCore';

export {
  computeRmsEnvelope,
  detectSilenceFromEnvelope,
  type SilenceSegment,
  type SpeechSegment,
};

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

export async function detectAudioSilence(
  options: SilenceDetectorOptions,
): Promise<SilenceDetectionResult> {
  if (options.signal?.aborted) {
    throw createAbortError('静音检测已取消');
  }
  if (!aiWorkerSupervisor.isCapabilityEnabled('silence')) {
    throw new Error(DISABLED_CAPABILITY_REASON);
  }
  if (readEnvWithLegacy('ZRJD2_DISABLE_LOCAL_AI', 'ZUOREN_DISABLE_LOCAL_AI') === '1') {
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
