import {
  aiWorkerSupervisor,
  DISABLED_CAPABILITY_REASON,
  UNAVAILABLE_MODEL_REASON,
} from '../ai/workerSupervisor';

export interface SceneCutItem {
  timeMs: number;
  frame: number;
  score: number;
  kind: 'cut' | 'transition';
}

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

export interface RawSceneCandidate {
  timeMs: number;
  score: number;
}

const DEFAULT_MAX_CUTS = 200;

function createAbortError(): Error {
  const err = new Error('镜头切点检测已取消');
  err.name = 'AbortError';
  return err;
}

export function parseScdetOutput(text: string, offsetMs = 0): RawSceneCandidate[] {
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

export function parseSelectMetadataOutput(text: string, offsetMs = 0): RawSceneCandidate[] {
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

export function normalizeSceneCuts(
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

export async function detectVideoScenes(
  options: SceneDetectorOptions,
): Promise<SceneDetectionResult> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }
  if (!aiWorkerSupervisor.isCapabilityEnabled('scene')) {
    throw new Error(DISABLED_CAPABILITY_REASON);
  }
  if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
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
