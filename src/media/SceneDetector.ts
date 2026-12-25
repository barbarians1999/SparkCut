import {
  aiWorkerSupervisor,
  DISABLED_CAPABILITY_REASON,
  UNAVAILABLE_MODEL_REASON,
} from '../ai/workerSupervisor';
import { createAbortError, readEnvWithLegacy } from '../platform/processUtils';
import {
  normalizeSceneCuts,
  parseScdetOutput,
  parseSelectMetadataOutput,
  type RawSceneCandidate,
  type SceneCutItem,
} from './visionCore';

export {
  normalizeSceneCuts,
  parseScdetOutput,
  parseSelectMetadataOutput,
  type RawSceneCandidate,
  type SceneCutItem,
};

export interface SceneDetectorOptions {
  srcPath: string;
  startSec?: number;
  endSec?: number;
  /** Sensitivity threshold: either 0..1 (e.g. 0.30, lower = more cuts) or scdet 1..100 (e.g. 12). */
  threshold?: number;
  /** Minimum shot length in seconds (default 0.75). */
  minClipSec?: number;
  maxCuts?: number;
  fps?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
}

export interface SceneDetectionResult {
  cutsMs: number[];
  cutsFrames: number[];
  cuts: SceneCutItem[];
  durationSec: number;
  fps: number;
  method: 'scdet' | 'select';
}

export async function detectVideoScenes(
  options: SceneDetectorOptions,
): Promise<SceneDetectionResult> {
  if (options.signal?.aborted) {
    throw createAbortError('镜头切点检测已取消');
  }
  if (!aiWorkerSupervisor.isCapabilityEnabled('scene')) {
    throw new Error(DISABLED_CAPABILITY_REASON);
  }
  if (readEnvWithLegacy('ZRJD2_DISABLE_LOCAL_AI', 'ZUOREN_DISABLE_LOCAL_AI') === '1') {
    throw new Error(UNAVAILABLE_MODEL_REASON);
  }

  const payload = {
    srcPath: options.srcPath,
    startSec: options.startSec,
    endSec: options.endSec,
    threshold: options.threshold,
    minClipSec: options.minClipSec,
    maxCuts: options.maxCuts,
    fps: options.fps,
    ffmpegPath: options.ffmpegPath,
    ffprobePath: options.ffprobePath,
  };

  return aiWorkerSupervisor.runTask<SceneDetectionResult>('visionWorker', 'detect-scenes', payload, {
    timeoutMs: 260_000,
    signal: options.signal,
    onProgress: (ev) => {
      if (typeof ev === 'number') {
        options.onProgress?.(ev);
      }
    },
  });
}
