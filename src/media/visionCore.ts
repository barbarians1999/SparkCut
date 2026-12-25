import { clamp } from '../core/math';

export interface SceneCutItem {
  timeMs: number;
  frame: number;
  score: number;
  kind: 'cut' | 'transition';
}

export interface RawSceneCandidate {
  timeMs: number;
  score: number;
}

export const DEFAULT_SCENE_THRESHOLD_01 = 0.3;
export const DEFAULT_MIN_CLIP_SEC = 0.75;
export const DEFAULT_MAX_CUTS = 200;

export function resolveSceneThresholds(rawThreshold?: number): {
  scdetThreshold: number;
  selectThreshold: number;
} {
  const n = Number(rawThreshold);
  if (!Number.isFinite(n) || n <= 0) {
    return { scdetThreshold: 12, selectThreshold: DEFAULT_SCENE_THRESHOLD_01 };
  }
  if (n <= 1) {
    const clamped01 = clamp(n, 0.05, 0.95);
    return {
      scdetThreshold: Math.round(clamped01 * 40 * 10) / 10,
      selectThreshold: clamped01,
    };
  }
  const clampedScdet = clamp(n, 2, 80);
  return {
    scdetThreshold: clampedScdet,
    selectThreshold: clamp(clampedScdet / 40, 0.05, 0.95),
  };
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
  const maxCuts = clamp(Math.round(opts.maxCuts ?? DEFAULT_MAX_CUTS), 1, 500);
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
