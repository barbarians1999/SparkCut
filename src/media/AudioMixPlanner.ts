import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG_PRIVACY_STRIP_ARGS } from '../core/contracts';
import { easeProgress, sampleKeyframes } from '../core/keyframes';
import { timelineTrackIds, trackKindOf } from '../core/schema';
import type {
  Keyframe,
  MediaAsset,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
  TrackId,
  TransitionItem,
} from '../core/types';
import { getPlatformAdapter, probeHwPolicy } from '../platform/index';

export const AUDIO_DEFAULT_SAMPLE_RATE = 48_000;
export const DEFAULT_DUCK_DB = -10;
export const DEFAULT_DUCK_ATTACK_MS = 120;
export const DEFAULT_DUCK_RELEASE_MS = 350;
export const SPEECH_GAP_MERGE_MS = 280;

export interface DuckingParams {
  duckDb: number;
  attackMs: number;
  releaseMs: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

const clamp01 = (value: number): number => clamp(value, 0, 1);

export function clampDuckDb(raw: unknown, fallback = DEFAULT_DUCK_DB): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return clamp(Math.round(n * 100) / 100, -60, 0);
}

export function clampDuckAttackMs(raw: unknown, fallback = DEFAULT_DUCK_ATTACK_MS): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return clamp(Math.round(n), 10, 2000);
}

export function clampDuckReleaseMs(raw: unknown, fallback = DEFAULT_DUCK_RELEASE_MS): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return clamp(Math.round(n), 20, 4000);
}

export function mergeSpeechFrameIntervals(
  raw: ReadonlyArray<readonly [number, number]>,
  mergeGapFrames: number,
): Array<readonly [number, number]> {
  const valid = raw
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .map(([a, b]) => [a, b] as const)
    .sort((l, r) => l[0] - r[0] || l[1] - r[1]);
  if (!valid.length) return [];
  const merged: Array<[number, number]> = [[valid[0]![0], valid[0]![1]]];
  for (let i = 1; i < valid.length; i += 1) {
    const [a, b] = valid[i]!;
    const last = merged[merged.length - 1]!;
    if (a <= last[1] + mergeGapFrames) {
      last[1] = Math.max(last[1], b);
    } else {
      merged.push([a, b]);
    }
  }
  return merged;
}

export function extractSpeechIntervals(
  items: readonly TimelineItem[],
  fps: number,
): Array<readonly [number, number]> {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const mergeGapFrames = (SPEECH_GAP_MERGE_MS / 1000) * safeFps;
  const raw: Array<readonly [number, number]> = [];
  for (const item of items) {
    if (!item.src || item.pictureDisabled === true) continue;
    const clipStart = item.startFrame;
    const clipEnd = item.startFrame + item.durationInFrames;
    if (clipEnd <= clipStart) continue;
    const words =
      item.transcriptStale !== true && Array.isArray(item.transcript) ? item.transcript : null;
    if (words && words.length > 0) {
      const rate =
        Number.isFinite(item.playbackRate) && (item.playbackRate ?? 1) > 0
          ? (item.playbackRate ?? 1)
          : 1;
      const srcIn = item.srcInFrame ?? 0;
      let addedWords = false;
      for (const word of words) {
        if (word.deleted || !Number.isFinite(word.start) || !Number.isFinite(word.end)) continue;
        const wStart = clipStart + ((word.start / 1000) * safeFps - srcIn) / rate;
        const wEnd = clipStart + ((word.end / 1000) * safeFps - srcIn) / rate;
        const clampedStart = Math.max(clipStart, wStart);
        const clampedEnd = Math.min(clipEnd, wEnd);
        if (clampedEnd > clampedStart) {
          raw.push([clampedStart, clampedEnd]);
          addedWords = true;
        }
      }
      if (!addedWords) raw.push([clipStart, clipEnd]);
    } else {
      raw.push([clipStart, clipEnd]);
    }
  }
  return mergeSpeechFrameIntervals(raw, mergeGapFrames);
}

export function sampleSidechainDuckGain(
  intervals: readonly (readonly [number, number])[],
  frame: number,
  fps: number,
  opts: DuckingParams,
): number {
  if (!intervals.length || opts.duckDb >= -1e-4) return 1;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const attackFrames = Math.max(0.5, (opts.attackMs / 1000) * safeFps);
  const releaseFrames = Math.max(0.5, (opts.releaseMs / 1000) * safeFps);
  const halfAttack = attackFrames * 0.5;
  let minDb = 0;

  for (const [start, end] of intervals) {
    const attackStart = start - halfAttack;
    const releaseEnd = end + releaseFrames;
    if (frame < attackStart || frame > releaseEnd) continue;
    let env = 0;
    if (frame < start + halfAttack) {
      const t = clamp01((frame - attackStart) / attackFrames);
      env = 0.5 - 0.5 * Math.cos(Math.PI * t);
    } else if (frame <= end) {
      env = 1;
    } else {
      const t = clamp01((frame - end) / releaseFrames);
      env = 0.5 + 0.5 * Math.cos(Math.PI * t);
    }
    const db = opts.duckDb * env;
    if (db < minDb) minDb = db;
  }

  return minDb >= -1e-6 ? 1 : 10 ** (minDb / 20);
}

export interface AudioCrossfadePlan {
  beforeFrames: number;
  afterFrames: number;
  requestedBeforeFrames: number;
  requestedAfterFrames: number;
  hasFullHandles: boolean;
}

interface CrossfadeCurve {
  direction: 'in' | 'out';
  startFrame: number;
  durationFrames: number;
}

interface ItemCrossfadeRecord {
  beforeFrames: number;
  afterFrames: number;
  curves: CrossfadeCurve[];
}

export function planAudioCrossfade(
  outgoing: TimelineItem,
  incoming: TimelineItem,
  transition: TransitionItem,
  assetsById: Record<string, MediaAsset> = {},
): AudioCrossfadePlan {
  const duration = Math.max(1, Math.round(transition.durationInFrames));
  const requestedBeforeFrames = Math.floor(duration / 2);
  const requestedAfterFrames = duration - requestedBeforeFrames;
  const inRate = incoming.playbackRate && incoming.playbackRate > 0 ? incoming.playbackRate : 1;
  const outRate = outgoing.playbackRate && outgoing.playbackRate > 0 ? outgoing.playbackRate : 1;
  const availBefore = Math.max(0, Math.floor((incoming.srcInFrame ?? 0) / inRate));
  const beforeFrames = Math.min(requestedBeforeFrames, availBefore);

  const outAsset =
    (outgoing.sourceAssetId ? assetsById[outgoing.sourceAssetId] : undefined) ??
    Object.values(assetsById).find((a) => a.src === outgoing.src);
  let afterFrames = requestedAfterFrames;
  if (outAsset && Number.isFinite(outAsset.durationInFrames)) {
    const srcEnd = (outgoing.srcInFrame ?? 0) + outgoing.durationInFrames * outRate;
    const availAfter = Math.max(0, Math.floor((outAsset.durationInFrames - srcEnd) / outRate));
    afterFrames = Math.min(requestedAfterFrames, availAfter);
  }
  return {
    beforeFrames,
    afterFrames,
    requestedBeforeFrames,
    requestedAfterFrames,
    hasFullHandles: beforeFrames === requestedBeforeFrames && afterFrames === requestedAfterFrames,
  };
}

export function buildAudioCrossfadePlanMap(
  itemsById: Record<string, TimelineItem>,
  transitions: readonly TransitionItem[],
  assetsById: Record<string, MediaAsset> = {},
): Map<string, ItemCrossfadeRecord> {
  const map = new Map<string, ItemCrossfadeRecord>();
  const getRec = (id: string): ItemCrossfadeRecord => {
    let rec = map.get(id);
    if (!rec) {
      rec = { beforeFrames: 0, afterFrames: 0, curves: [] };
      map.set(id, rec);
    }
    return rec;
  };

  for (const t of transitions) {
    if (t.enabled === false || t.type !== 'audio-cross-fade') continue;
    const out = itemsById[t.outgoingItemId];
    const inc = itemsById[t.incomingItemId];
    if (!out || !inc || out.pictureDisabled || inc.pictureDisabled) continue;
    const plan = planAudioCrossfade(out, inc, t, assetsById);
    const seam = inc.startFrame;
    const overlap = plan.beforeFrames + plan.afterFrames;
    const outRec = getRec(out.id);
    const incRec = getRec(inc.id);
    if (plan.hasFullHandles) {
      incRec.beforeFrames = Math.max(incRec.beforeFrames, plan.beforeFrames);
      incRec.curves.push({ direction: 'in', startFrame: seam - plan.beforeFrames, durationFrames: overlap });
      outRec.afterFrames = Math.max(outRec.afterFrames, plan.afterFrames);
      outRec.curves.push({ direction: 'out', startFrame: seam - plan.beforeFrames, durationFrames: overlap });
    } else {
      if (plan.requestedAfterFrames > 0) {
        incRec.curves.push({ direction: 'in', startFrame: seam, durationFrames: plan.requestedAfterFrames });
      }
      if (plan.requestedBeforeFrames > 0) {
        outRec.curves.push({
          direction: 'out',
          startFrame: seam - plan.requestedBeforeFrames,
          durationFrames: plan.requestedBeforeFrames,
        });
      }
    }
  }
  return map;
}

export interface PlannedAudioSegment {
  itemId: string;
  src: string;
  clipStartFrame: number;
  clipStartSec: number;
  clipEndSec: number;
  timelineStartFrame: number;
  timelineEndFrame: number;
  timelineStartSec: number;
  timelineEndSec: number;
  windowOffsetSec: number;
  sourceStartSec: number;
  sourceDurationSec: number;
  playbackRate: number;
  gain: number;
  fadeInSec: number;
  fadeOutSec: number;
  volumeKeyframes?: Keyframe[];
  duckIntervalsSec?: Array<readonly [number, number]>;
  duckFactor?: number;
  duckDb?: number;
  duckAttackSec?: number;
  duckReleaseSec?: number;
  crossfades?: Array<{
    direction: 'in' | 'out';
    startSec: number;
    durationSec: number;
  }>;
}

export interface AudioMixPlan {
  timelineId: string;
  fps: number;
  rangeStartFrame: number;
  rangeEndFrame: number;
  durationSec: number;
  sampleRate: number;
  segments: PlannedAudioSegment[];
}

export function hasPotentialClipAudio(item: TimelineItem): boolean {
  if (!item.src || item.pictureDisabled === true) return false;
  if (item.kind !== 'audio' && item.kind !== 'video') return false;
  if (item.kind === 'video' && item.audioDetached) return false;
  const volKfs = item.keyframes?.volume;
  if (volKfs && volKfs.length > 0) {
    return volKfs.some((kf) => kf.value > 0);
  }
  return (item.volume ?? 1) > 0;
}

function resolveTrackIdAlias(timeline: TimelineDoc, ref: string | undefined): TrackId | null {
  if (!ref) return null;
  const ids = timelineTrackIds(timeline);
  if (ids.includes(ref)) return ref;
  const norm = ref.trim().toUpperCase();
  const audioIds = ids.filter((id) => trackKindOf(timeline, id) === 'audio');
  for (let i = 0; i < audioIds.length; i += 1) {
    const tid = audioIds[i]!;
    if (`A${i + 1}` === norm || (timeline.tracks[tid]?.name ?? '').trim().toUpperCase() === norm) {
      return tid;
    }
  }
  return null;
}

function voiceIsolationMix(strength: number | null | undefined): { dry: number; wet: number } {
  const wet = clamp((strength ?? 100) / 100, 0, 1);
  if (wet === 0) return { dry: 1, wet: 0 };
  if (wet === 1) return { dry: 0, wet: 1 };
  return { dry: Math.cos((wet * Math.PI) / 2), wet: Math.sin((wet * Math.PI) / 2) };
}

export function planAudioMix(
  doc: ProjectDoc,
  timelineId = doc.activeTimelineId,
  opts?: {
    rangeStartFrame?: number;
    rangeEndFrame?: number;
    sampleRate?: number;
    forceMuted?: boolean;
  },
): AudioMixPlan {
  const timeline = doc.timelines[timelineId];
  if (!timeline) {
    throw new Error(`时间轴 "${timelineId}" 不存在。`);
  }
  const fps = Math.max(1, timeline.fps);
  const sampleRate = opts?.sampleRate ?? AUDIO_DEFAULT_SAMPLE_RATE;
  const allItems = Object.values(timeline.items);
  const maxItemEnd = allItems.reduce(
    (m, it) => Math.max(m, it.startFrame + it.durationInFrames),
    fps,
  );
  const rangeStartFrame = Math.max(0, opts?.rangeStartFrame ?? 0);
  const rangeEndFrame = Math.max(rangeStartFrame, opts?.rangeEndFrame ?? maxItemEnd);

  const trackIds = timelineTrackIds(timeline);
  const audioTrackIds = trackIds.filter((id) => trackKindOf(timeline, id) === 'audio');
  const anyAudioSolo =
    audioTrackIds.some((id) => timeline.tracks[id]?.soloed) ||
    trackIds.some((id) => timeline.tracks[id]?.soloed && trackKindOf(timeline, id) !== 'caption');

  const isTrackAudible = (trackId: TrackId): boolean => {
    const t = timeline.tracks[trackId];
    if (opts?.forceMuted || t?.hidden || t?.muted) return false;
    if (anyAudioSolo && !t?.soloed) return false;
    return true;
  };

  const trackLinearGain = (trackId: TrackId): number => {
    const db = timeline.tracks[trackId]?.audioRouting?.gainDb ?? 0;
    return 10 ** (clamp(db, -60, 12) / 20);
  };

  const speechCache = new Map<string, Array<readonly [number, number]>>();
  const getSpeechIntervals = (trackId: TrackId): Array<readonly [number, number]> => {
    let cached = speechCache.get(trackId);
    if (!cached) {
      if (!isTrackAudible(trackId)) {
        cached = [];
      } else {
        cached = extractSpeechIntervals(
          allItems.filter((it) => it.track === trackId),
          fps,
        );
      }
      speechCache.set(trackId, cached);
    }
    return cached;
  };

  const anchorSpeech = (): Array<readonly [number, number]> => {
    const raw: Array<readonly [number, number]> = [];
    for (const tid of trackIds) {
      if (timeline.tracks[tid]?.role === 'anchor') {
        raw.push(...getSpeechIntervals(tid));
      }
    }
    return mergeSpeechFrameIntervals(raw, (SPEECH_GAP_MERGE_MS / 1000) * fps);
  };

  const crossfades = buildAudioCrossfadePlanMap(
    timeline.items,
    Object.values(timeline.transitions),
    doc.media,
  );

  const adapter = getPlatformAdapter();
  const segments: PlannedAudioSegment[] = [];

  for (const item of allItems) {
    if (!hasPotentialClipAudio(item) || !isTrackAudible(item.track)) continue;
    const mediaAsset = item.sourceAssetId ? doc.media[item.sourceAssetId] : undefined;
    if (mediaAsset && mediaAsset.hasAudio === false) continue;

    const rate = item.playbackRate && item.playbackRate > 0 ? item.playbackRate : 1;
    const cf = crossfades.get(item.id);
    const extBefore = cf?.beforeFrames ?? 0;
    const extAfter = cf?.afterFrames ?? 0;

    const itemStart = item.startFrame - extBefore;
    const itemEnd = item.startFrame + item.durationInFrames + extAfter;
    const overlapStart = Math.max(rangeStartFrame, itemStart);
    const overlapEnd = Math.min(rangeEndFrame, itemEnd);
    if (overlapEnd <= overlapStart) continue;

    const volKfs = item.keyframes?.volume;
    const baseVolume = volKfs?.length === 1 ? volKfs[0]!.value : clamp(item.volume ?? 1, 0, 2);
    const tGain = trackLinearGain(item.track);

    const srcInFrame = item.srcInFrame ?? 0;
    const sourceStartFrame = Math.max(0, srcInFrame + (overlapStart - item.startFrame) * rate);
    const sourceDurationSec = ((overlapEnd - overlapStart) * rate) / fps;
    const sourceStartSec = sourceStartFrame / fps;

    // Ducking resolution (item-level > track audioRouting > legacy follower role)
    let duckIntervalsSec: Array<readonly [number, number]> | undefined;
    let duckFactor = 1;
    let duckDbValue = 0;
    let duckAttackSec = 0;
    let duckReleaseSec = 0;
    const routingCfg = timeline.tracks[item.track]?.audioRouting;
    const duckTriggerRef =
      item.duckByTrack ??
      routingCfg?.duckByTrack ??
      (timeline.tracks[item.track]?.role === 'follower' ? 'anchor' : undefined);

    if (duckTriggerRef) {
      const triggerTrack =
        duckTriggerRef === 'anchor' ? null : resolveTrackIdAlias(timeline, duckTriggerRef);
      const intervals =
        duckTriggerRef === 'anchor'
          ? anchorSpeech()
          : triggerTrack
            ? getSpeechIntervals(triggerTrack)
            : [];
      const db = clampDuckDb(item.duckDb ?? routingCfg?.duckDepthDb, DEFAULT_DUCK_DB);
      duckDbValue = db;
      duckFactor = 10 ** (db / 20);
      duckAttackSec =
        clampDuckAttackMs(item.duckAttackMs ?? routingCfg?.duckAttackMs, DEFAULT_DUCK_ATTACK_MS) /
        1000;
      duckReleaseSec =
        clampDuckReleaseMs(item.duckReleaseMs ?? routingCfg?.duckReleaseMs, DEFAULT_DUCK_RELEASE_MS) /
        1000;
      if (intervals.length > 0 && duckFactor < 0.9999) {
        const padBefore = duckAttackSec * 0.5 * fps;
        const padAfter = duckReleaseSec * fps;
        const rel: Array<readonly [number, number]> = [];
        for (const [a, b] of intervals) {
          if (b + padAfter <= overlapStart || a - padBefore >= overlapEnd) continue;
          rel.push([(a - overlapStart) / fps, (b - overlapStart) / fps]);
        }
        if (rel.length) duckIntervalsSec = rel;
      }
    }

    const segCrossfades = cf?.curves.length
      ? cf.curves
          .map((c) => ({
            direction: c.direction,
            startSec: (c.startFrame - overlapStart) / fps,
            durationSec: c.durationFrames / fps,
          }))
          .filter(
            (c) =>
              c.durationSec > 0 &&
              c.startSec + c.durationSec > 0 &&
              c.startSec < (overlapEnd - overlapStart) / fps,
          )
      : undefined;

    const sources = item.denoisedSrc
      ? (() => {
          const mix = voiceIsolationMix(item.denoiseStrength);
          const list: Array<{ src: string; mixGain: number }> = [];
          if (mix.dry > 0 && item.src) list.push({ src: item.src, mixGain: mix.dry });
          if (mix.wet > 0) list.push({ src: item.denoisedSrc, mixGain: mix.wet });
          return list;
        })()
      : item.src
        ? [{ src: item.src, mixGain: 1 }]
        : [];

    for (const s of sources) {
      const gain = (volKfs && volKfs.length >= 2 ? 1 : baseVolume) * tGain * s.mixGain;
      if (gain <= 0) continue;
      segments.push({
        itemId: item.id,
        src: adapter.normalizePath(s.src),
        clipStartFrame: item.startFrame,
        clipStartSec: item.startFrame / fps,
        clipEndSec: (item.startFrame + item.durationInFrames) / fps,
        timelineStartFrame: overlapStart,
        timelineEndFrame: overlapEnd,
        timelineStartSec: overlapStart / fps,
        timelineEndSec: overlapEnd / fps,
        windowOffsetSec: (overlapStart - rangeStartFrame) / fps,
        sourceStartSec,
        sourceDurationSec,
        playbackRate: rate,
        gain,
        fadeInSec: Math.max(0, (item.fadeInFrames ?? 0) / fps),
        fadeOutSec: Math.max(0, (item.fadeOutFrames ?? 0) / fps),
        ...(volKfs && volKfs.length >= 2 ? { volumeKeyframes: volKfs } : {}),
        ...(duckIntervalsSec ? { duckIntervalsSec, duckFactor, duckDb: duckDbValue, duckAttackSec, duckReleaseSec } : {}),
        ...(segCrossfades?.length ? { crossfades: segCrossfades } : {}),
      });
    }
  }

  return {
    timelineId,
    fps,
    rangeStartFrame,
    rangeEndFrame,
    durationSec: (rangeEndFrame - rangeStartFrame) / fps,
    sampleRate,
    segments,
  };
}

function buildAtempoFilters(rate: number): string[] {
  if (Math.abs(rate - 1) < 1e-4) return [];
  const filters: string[] = [];
  let r = rate;
  while (r > 2.0) {
    filters.push('atempo=2.0');
    r /= 2.0;
  }
  while (r < 0.5) {
    filters.push('atempo=0.5');
    r /= 0.5;
  }
  filters.push(`atempo=${r.toFixed(6)}`);
  return filters;
}

export const BALANCED_VOLUME_EXPR_KF_THRESHOLD = 64;

function hasNonLinearKeyframeEasing(kfs: readonly Keyframe[] | undefined): boolean {
  if (!kfs || kfs.length < 2) return false;
  for (let i = 0; i < kfs.length - 1; i += 1) {
    const easing = kfs[i]!.easing;
    if (easing && easing !== 'linear') return true;
  }
  return false;
}

/**
 * O(log K) / O(1)-amortized monotonic-cursor equivalent of `sampleKeyframes`.
 * Matches `sampleKeyframes(kfs, frame)` bit-for-bit without O(K) linear scans.
 */
function sampleKeyframesFast(
  kfs: readonly Keyframe[],
  frame: number,
  cursor?: { idx: number },
): number {
  const n = kfs.length;
  if (n === 0) return 0;
  if (frame <= kfs[0]!.frame) return kfs[0]!.value;
  const last = kfs[n - 1]!;
  if (frame >= last.frame) return last.value;

  let i = cursor ? Math.max(0, Math.min(n - 2, cursor.idx)) : 0;
  if (!(frame >= kfs[i]!.frame && frame <= kfs[i + 1]!.frame)) {
    if (i + 1 < n - 1 && frame >= kfs[i + 1]!.frame && frame <= kfs[i + 2]!.frame) {
      i += 1;
    } else {
      let lo = 0;
      let hi = n - 2;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (frame < kfs[mid]!.frame) {
          hi = mid - 1;
        } else if (frame > kfs[mid + 1]!.frame) {
          lo = mid + 1;
        } else {
          i = mid;
          break;
        }
      }
      if (lo > hi) i = Math.max(0, Math.min(n - 2, lo));
    }
  }
  if (cursor) cursor.idx = i;

  const a = kfs[i]!;
  const b = kfs[i + 1]!;
  const span = b.frame - a.frame;
  if (span <= 0) return b.value;
  return a.value + easeProgress((frame - a.frame) / span, a.easing) * (b.value - a.value);
}

/**
 * Compiles volume keyframes into a balanced binary tree FFmpeg `volume` expression
 * of nesting depth <= 12 (safe for FFmpeg's `av_expr_parse` recursion limit).
 * For non-linear easings or > maxSegments intervals, pre-samples exact `sampleKeyframes()`
 * curve into piecewise-linear segments so depth stays strictly <= 12.
 */
export function compileBalancedVolumeExpr(
  keyframes: readonly Keyframe[],
  itemStartSec: number,
  fps: number,
  opts?: {
    maxSegments?: number;
    minGain?: number;
    maxGain?: number;
  },
): string {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const minGain = opts?.minGain ?? 0;
  const maxGain = opts?.maxGain ?? 2;
  const maxSegments = Math.max(2, Math.min(4096, opts?.maxSegments ?? 4096));

  if (!keyframes.length) return '1.000000';
  const sorted = [...keyframes].sort((a, b) => a.frame - b.frame);
  if (sorted.length === 1) {
    return clamp(sorted[0]!.value, minGain, maxGain).toFixed(6);
  }

  const usePreSample =
    hasNonLinearKeyframeEasing(sorted) || sorted.length - 1 > maxSegments;

  const segs: Array<{ t1: number; expr: string }> = [];

  if (!usePreSample) {
    for (let k = 0; k < sorted.length - 1; k += 1) {
      const a = sorted[k]!;
      const b = sorted[k + 1]!;
      const va = clamp(a.value, minGain, maxGain);
      const vb = clamp(b.value, minGain, maxGain);
      const t0 = itemStartSec + a.frame / safeFps;
      let t1 = itemStartSec + b.frame / safeFps;
      if (t1 <= t0) t1 = t0 + 0.0001;
      const span = Math.max(0.0001, t1 - t0);
      const dv = vb - va;
      const expr =
        Math.abs(dv) < 1e-7
          ? va.toFixed(6)
          : `${va.toFixed(6)}+(${dv.toFixed(6)})*clip((t-${t0.toFixed(5)})/${span.toFixed(5)},0,1)`;
      segs.push({ t1, expr });
    }
  } else {
    const firstFrame = sorted[0]!.frame;
    const lastFrame = sorted[sorted.length - 1]!.frame;
    const spanFrames = Math.max(0.001, lastFrame - firstFrame);
    const targetSegs = Math.min(maxSegments, Math.max(64, Math.min(2048, Math.ceil(spanFrames * 2))));
    const cursor = { idx: 0 };
    let prevF = firstFrame;
    let prevV = clamp(sampleKeyframesFast(sorted, prevF, cursor), minGain, maxGain);
    for (let i = 1; i <= targetSegs; i += 1) {
      const f = firstFrame + (spanFrames * i) / targetSegs;
      const v = clamp(sampleKeyframesFast(sorted, f, cursor), minGain, maxGain);
      const t0 = itemStartSec + prevF / safeFps;
      let t1 = itemStartSec + f / safeFps;
      if (t1 <= t0) t1 = t0 + 0.0001;
      const span = Math.max(0.0001, t1 - t0);
      const dv = v - prevV;
      const expr =
        Math.abs(dv) < 1e-7
          ? prevV.toFixed(6)
          : `${prevV.toFixed(6)}+(${dv.toFixed(6)})*clip((t-${t0.toFixed(5)})/${span.toFixed(5)},0,1)`;
      segs.push({ t1, expr });
      prevF = f;
      prevV = v;
    }
  }

  if (segs.length === 0) {
    return clamp(sorted[0]!.value, minGain, maxGain).toFixed(6);
  }

  const buildNode = (lo: number, hi: number): string => {
    if (lo === hi) return segs[lo]!.expr;
    const mid = (lo + hi) >> 1;
    const pivotT = segs[mid]!.t1;
    return `if(lt(t,${pivotT.toFixed(5)}),${buildNode(lo, mid)},${buildNode(mid + 1, hi)})`;
  };
  return buildNode(0, segs.length - 1);
}

function sampleDuckGainAtSec(
  intervals: readonly (readonly [number, number])[],
  sec: number,
  duckDb: number,
  attackSec: number,
  releaseSec: number,
  hint?: { idx: number },
): number {
  if (!intervals.length || duckDb >= -1e-4) return 1;
  const halfAtk = attackSec * 0.5;
  let minDb = 0;

  let startIdx = hint ? Math.max(0, hint.idx) : 0;
  while (startIdx > 0 && intervals[startIdx]![1] + releaseSec > sec) {
    startIdx -= 1;
  }
  while (startIdx < intervals.length && intervals[startIdx]![1] + releaseSec < sec) {
    startIdx += 1;
  }
  if (hint) hint.idx = Math.min(intervals.length - 1, startIdx);

  for (let i = startIdx; i < intervals.length; i += 1) {
    const [s, e] = intervals[i]!;
    const atkStart = s - halfAtk;
    if (sec < atkStart) break;
    const relEnd = e + releaseSec;
    if (sec > relEnd) continue;
    let env = 0;
    if (sec < s + halfAtk) {
      const t = clamp01((sec - atkStart) / attackSec);
      env = 0.5 - 0.5 * Math.cos(Math.PI * t);
    } else if (sec <= e) {
      env = 1;
    } else {
      const t = clamp01((sec - e) / releaseSec);
      env = 0.5 + 0.5 * Math.cos(Math.PI * t);
    }
    const db = duckDb * env;
    if (db < minDb) minDb = db;
  }
  return minDb >= -1e-6 ? 1 : 10 ** (minDb / 20);
}

function buildDuckIntervalsBalancedExpr(seg: PlannedAudioSegment): string | null {
  if (!seg.duckIntervalsSec?.length || seg.duckFactor === undefined || seg.duckFactor >= 0.9999) {
    return null;
  }
  const duckDb =
    seg.duckDb !== undefined ? seg.duckDb : 20 * Math.log10(Math.max(1e-6, seg.duckFactor));
  const atk = Math.max(0.005, seg.duckAttackSec ?? 0.12);
  const rel = Math.max(0.01, seg.duckReleaseSec ?? 0.35);
  const halfAtk = atk * 0.5;
  const ln10Div20Db = (duckDb / 20) * Math.LN10;

  // Check if all intervals are non-overlapping including attack/release tails and <= 64
  const sorted = [...seg.duckIntervalsSec].sort((a, b) => a[0] - b[0]);
  let hasTailOverlap = false;
  for (let i = 0; i < sorted.length - 1; i += 1) {
    if (sorted[i]![1] + rel > sorted[i + 1]![0] - halfAtk) {
      hasTailOverlap = true;
      break;
    }
  }

  if (!hasTailOverlap && sorted.length <= 64) {
    const nodes: Array<{ endT: number; expr: string }> = sorted.map(([s, e]) => {
      const a0 = s - halfAtk;
      const a1 = s + halfAtk;
      const r1 = e + rel;
      const dfStr = seg.duckFactor!.toFixed(6);
      const expr =
        `if(lt(t,${a0.toFixed(4)}),1,` +
        `if(lt(t,${a1.toFixed(4)}),exp(${ln10Div20Db.toFixed(6)}*(0.5-0.5*cos(PI*(t-${a0.toFixed(4)})/${atk.toFixed(4)}))),` +
        `if(lt(t,${e.toFixed(4)}),${dfStr},` +
        `if(lt(t,${r1.toFixed(4)}),exp(${ln10Div20Db.toFixed(6)}*(0.5+0.5*cos(PI*(t-${e.toFixed(4)})/${rel.toFixed(4)}))),1))))`;
      return { endT: r1, expr };
    });

    const buildTree = (lo: number, hi: number): string => {
      if (lo === hi) return nodes[lo]!.expr;
      const mid = (lo + hi) >> 1;
      return `if(lt(t,${nodes[mid]!.endT.toFixed(4)}),${buildTree(lo, mid)},${buildTree(mid + 1, hi)})`;
    };
    return buildTree(0, nodes.length - 1);
  }

  // Fallback for >64 duck intervals or overlapping tails: sample exact dB-linear cosine envelope into <= 2048 balanced segments
  const segDur = Math.max(0.05, seg.timelineEndSec - seg.timelineStartSec);
  const steps = Math.min(2048, Math.max(128, Math.ceil(segDur * 60)));
  const hint = { idx: 0 };
  const duckKfs: Keyframe[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = (segDur * i) / steps;
    const g = sampleDuckGainAtSec(sorted, t, duckDb, atk, rel, hint);
    duckKfs.push({ frame: t * 1000, value: g });
  }
  return compileBalancedVolumeExpr(duckKfs, 0, 1000, { maxSegments: 2048, minGain: 0, maxGain: 1 });
}

function buildDuckVolumeExpr(seg: PlannedAudioSegment): string {
  const terms: string[] = [seg.gain.toFixed(6)];

  const duckExpr = buildDuckIntervalsBalancedExpr(seg);
  if (duckExpr) {
    terms.push(duckExpr);
  }

  if (seg.crossfades?.length) {
    for (const cf of seg.crossfades) {
      const s = cf.startSec;
      const e = s + cf.durationSec;
      const fn =
        cf.direction === 'out'
          ? `cos(0.5*PI*clip((t-${s.toFixed(4)})/${cf.durationSec.toFixed(4)},0,1))`
          : `sin(0.5*PI*clip((t-${s.toFixed(4)})/${cf.durationSec.toFixed(4)},0,1))`;
      terms.push(`if(between(t,${s.toFixed(4)},${e.toFixed(4)}),${fn},1)`);
    }
  }

  // Mid-fade continuation when a preview/export window boundary cuts inside a clip fade.
  const segDurSec = Math.max(0.001, seg.timelineEndSec - seg.timelineStartSec);
  if (seg.fadeInSec > 0) {
    const fadeInStartLocal = seg.clipStartSec - seg.timelineStartSec;
    const fadeInEndLocal = fadeInStartLocal + seg.fadeInSec;
    if (fadeInStartLocal < 0 && fadeInEndLocal > 0) {
      terms.push(
        `clip((t-(${fadeInStartLocal.toFixed(6)}))/${seg.fadeInSec.toFixed(6)},0,1)`,
      );
    } else if (fadeInEndLocal <= 0) {
      // Fade-in already completed before this window; no adjustment needed.
    } else if (fadeInStartLocal >= segDurSec) {
      terms.push('0');
    }
  }
  if (seg.fadeOutSec > 0) {
    const fadeOutEndLocal = seg.clipEndSec - seg.timelineStartSec;
    const fadeOutStartLocal = fadeOutEndLocal - seg.fadeOutSec;
    if (fadeOutStartLocal < 0 && fadeOutEndLocal > 0) {
      terms.push(
        `clip((${fadeOutEndLocal.toFixed(6)}-t)/${seg.fadeOutSec.toFixed(6)},0,1)`,
      );
    } else if (fadeOutEndLocal <= 0) {
      terms.push('0');
    }
  }

  return terms.join('*');
}

export interface FfmpegAudioScriptSpec {
  inputs: string[];
  filterComplexScript: string;
  outputLabel: string;
}

export function buildFfmpegAudioFilterScript(plan: AudioMixPlan): FfmpegAudioScriptSpec {
  const sr = plan.sampleRate;
  const dur = Math.max(0.01, plan.durationSec);

  if (plan.segments.length === 0) {
    return {
      inputs: [],
      filterComplexScript: `anullsrc=r=${sr}:cl=stereo,atrim=0:${dur.toFixed(6)}[aout]`,
      outputLabel: '[aout]',
    };
  }

  const uniqueInputs: string[] = [];
  const inputIndexBySrc = new Map<string, number>();
  const usageCounts = new Map<number, number>();

  for (const seg of plan.segments) {
    let idx = inputIndexBySrc.get(seg.src);
    if (idx === undefined) {
      idx = uniqueInputs.length;
      uniqueInputs.push(seg.src);
      inputIndexBySrc.set(seg.src, idx);
    }
    usageCounts.set(idx, (usageCounts.get(idx) ?? 0) + 1);
  }

  const lines: string[] = [];
  const splitUsed = new Map<number, number>();
  for (const [idx, count] of usageCounts.entries()) {
    if (count > 1) {
      const labels = Array.from({ length: count }, (_, k) => `[in_${idx}_${k}]`).join('');
      lines.push(`[${idx}:a]asplit=${count}${labels}`);
      splitUsed.set(idx, 0);
    }
  }

  const mixInputs: string[] = [];
  for (let i = 0; i < plan.segments.length; i += 1) {
    const seg = plan.segments[i]!;
    const idx = inputIndexBySrc.get(seg.src)!;
    const count = usageCounts.get(idx)!;
    let srcLabel: string;
    if (count > 1) {
      const nextSlot = splitUsed.get(idx)!;
      splitUsed.set(idx, nextSlot + 1);
      srcLabel = `[in_${idx}_${nextSlot}]`;
    } else {
      srcLabel = `[${idx}:a]`;
    }

    const segDurSec = Math.max(0.001, seg.timelineEndSec - seg.timelineStartSec);
    const chain: string[] = [
      `atrim=start=${seg.sourceStartSec.toFixed(6)}:duration=${seg.sourceDurationSec.toFixed(6)}`,
      'asetpts=PTS-STARTPTS',
      ...buildAtempoFilters(seg.playbackRate),
      `aresample=${sr}`,
      'aformat=sample_fmts=fltp:channel_layouts=stereo',
    ];

    const fadeInStartLocal = seg.clipStartSec - seg.timelineStartSec;
    const fadeInEndLocal = fadeInStartLocal + seg.fadeInSec;
    if (
      seg.fadeInSec > 0 &&
      fadeInStartLocal >= 0 &&
      fadeInStartLocal < segDurSec &&
      fadeInEndLocal > 0
    ) {
      chain.push(`afade=t=in:st=${fadeInStartLocal.toFixed(6)}:d=${seg.fadeInSec.toFixed(6)}`);
    }
    const fadeOutEndLocal = seg.clipEndSec - seg.timelineStartSec;
    const fadeOutStartLocal = fadeOutEndLocal - seg.fadeOutSec;
    if (
      seg.fadeOutSec > 0 &&
      fadeOutStartLocal >= 0 &&
      fadeOutStartLocal < segDurSec &&
      fadeOutEndLocal > 0
    ) {
      chain.push(
        `afade=t=out:st=${fadeOutStartLocal.toFixed(6)}:d=${seg.fadeOutSec.toFixed(6)}`,
      );
    }

    // Balanced binary-tree volume keyframes (depth <= 12) + pre-sampled eased envelope
    if (seg.volumeKeyframes && seg.volumeKeyframes.length >= 2) {
      const kfs = seg.volumeKeyframes;
      const denseOrEased =
        kfs.length > BALANCED_VOLUME_EXPR_KF_THRESHOLD || hasNonLinearKeyframeEasing(kfs);
      if (denseOrEased) {
        chain.push('asetnsamples=n=256:p=0');
      }
      const itemStartSec = (seg.clipStartFrame - seg.timelineStartFrame) / plan.fps;
      const expr = compileBalancedVolumeExpr(kfs, itemStartSec, plan.fps, {
        maxSegments: denseOrEased ? 2048 : 4095,
      });
      chain.push(`volume='${expr}':eval=frame`);
    }

    const duckAndGainExpr = buildDuckVolumeExpr(seg);
    if ((seg.duckIntervalsSec?.length ?? 0) > 16) {
      chain.push('asetnsamples=n=256:p=0');
    }
    chain.push(`volume='${duckAndGainExpr}':eval=frame`);

    const delayMs = Math.max(0, Math.round(seg.windowOffsetSec * 1000));
    if (delayMs > 0) {
      chain.push(`adelay=${delayMs}|${delayMs}`);
    }

    const outLabel = `[seg_${i}]`;
    lines.push(`${srcLabel}${chain.join(',')}${outLabel}`);
    mixInputs.push(outLabel);
  }

  // Mix with silent base so exact window duration is always preserved
  lines.push(`anullsrc=r=${sr}:cl=stereo,atrim=0:${dur.toFixed(6)}[abase]`);
  const allMix = ['[abase]', ...mixInputs];
  lines.push(
    `${allMix.join('')}amix=inputs=${allMix.length}:duration=first:dropout_transition=0:normalize=0[aout]`,
  );

  return {
    inputs: uniqueInputs,
    filterComplexScript: lines.join(';\n'),
    outputLabel: '[aout]',
  };
}

/** Sample keyframe volume curve cleanly for unit tests & live gain preview. */
export function evaluateAudioSegmentGainAtFrame(
  seg: PlannedAudioSegment,
  timelineFrame: number,
): number {
  let g = seg.gain;
  if (seg.volumeKeyframes && seg.volumeKeyframes.length >= 2) {
    g *= clamp(sampleKeyframes(seg.volumeKeyframes, timelineFrame - seg.clipStartFrame), 0, 2);
  }
  return g;
}

/**
 * Evaluates full sample-accurate gain envelope (base gain * volumeKeyframes * duckByTrack * fades * crossfades)
 * at `localSec` relative to segment start (`seg.timelineStartSec`).
 */
export function evaluateSegmentFullGainAtSec(
  seg: PlannedAudioSegment,
  localSec: number,
  fps: number,
  hints?: { kf?: { idx: number }; duck?: { idx: number } },
): number {
  let g = seg.gain;
  if (seg.volumeKeyframes && seg.volumeKeyframes.length >= 2) {
    const localFrame = seg.timelineStartFrame - seg.clipStartFrame + localSec * fps;
    g *= clamp(sampleKeyframesFast(seg.volumeKeyframes, localFrame, hints?.kf), 0, 2);
  }
  if (seg.duckIntervalsSec?.length && seg.duckFactor !== undefined && seg.duckFactor < 0.9999) {
    const duckDb =
      seg.duckDb !== undefined ? seg.duckDb : 20 * Math.log10(Math.max(1e-6, seg.duckFactor));
    const atk = Math.max(0.005, seg.duckAttackSec ?? 0.12);
    const rel = Math.max(0.01, seg.duckReleaseSec ?? 0.35);
    g *= sampleDuckGainAtSec(seg.duckIntervalsSec, localSec, duckDb, atk, rel, hints?.duck);
  }
  if (seg.crossfades?.length) {
    for (const cf of seg.crossfades) {
      if (localSec >= cf.startSec && localSec <= cf.startSec + cf.durationSec) {
        const p = clamp01((localSec - cf.startSec) / Math.max(1e-6, cf.durationSec));
        g *= cf.direction === 'out' ? Math.cos(0.5 * Math.PI * p) : Math.sin(0.5 * Math.PI * p);
      }
    }
  }
  if (seg.fadeInSec > 0) {
    const fadeInStartLocal = seg.clipStartSec - seg.timelineStartSec;
    const fadeInEndLocal = fadeInStartLocal + seg.fadeInSec;
    if (localSec < fadeInEndLocal) {
      g *= clamp01((localSec - fadeInStartLocal) / seg.fadeInSec);
    }
  }
  if (seg.fadeOutSec > 0) {
    const fadeOutEndLocal = seg.clipEndSec - seg.timelineStartSec;
    const fadeOutStartLocal = fadeOutEndLocal - seg.fadeOutSec;
    if (localSec > fadeOutStartLocal) {
      g *= clamp01((fadeOutEndLocal - localSec) / seg.fadeOutSec);
    }
  }
  return g;
}

function planRequiresSampledPcmEnvelope(plan: AudioMixPlan): boolean {
  for (const seg of plan.segments) {
    const kfs = seg.volumeKeyframes;
    if (kfs && (kfs.length > BALANCED_VOLUME_EXPR_KF_THRESHOLD || hasNonLinearKeyframeEasing(kfs))) {
      return true;
    }
    if ((seg.duckIntervalsSec?.length ?? 0) > 16) {
      return true;
    }
  }
  return false;
}

async function decodeRawSegmentPcm(
  seg: PlannedAudioSegment,
  sourceStartSec: number,
  sourceDurationSec: number,
  sampleRate: number,
  ffmpegPath: string,
): Promise<Float32Array> {
  const filters: string[] = [
    `atrim=start=${sourceStartSec.toFixed(6)}:duration=${sourceDurationSec.toFixed(6)}`,
    'asetpts=PTS-STARTPTS',
    ...buildAtempoFilters(seg.playbackRate),
    `aresample=${sampleRate}`,
    'aformat=sample_fmts=fltp:channel_layouts=stereo',
  ];
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    seg.src,
    '-vn',
    '-af',
    filters.join(','),
    '-f',
    'f32le',
    '-acodec',
    'pcm_f32le',
    '-ar',
    String(sampleRate),
    '-ac',
    '2',
    'pipe:1',
  ];
  const rawBuf = await new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    const errs: Buffer[] = [];
    proc.stdout.on('data', (c: Buffer) => chunks.push(c));
    proc.stderr.on('data', (c: Buffer) => errs.push(c));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`解码音频片段失败 (${code}): ${Buffer.concat(errs).toString('utf8')}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
  const count = Math.floor(rawBuf.length / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = rawBuf.readFloatLE(i * 4);
  }
  return out;
}

async function renderPlanWindowSampledFloat32(
  plan: AudioMixPlan,
  windowOffsetStartSec: number,
  windowDurSec: number,
  ffmpegPath: string,
): Promise<Float32Array> {
  const sr = plan.sampleRate;
  const totalFrames = Math.max(1, Math.round(windowDurSec * sr));
  const mixed = new Float32Array(totalFrames * 2);
  const windowOffsetEndSec = windowOffsetStartSec + windowDurSec;

  for (const seg of plan.segments) {
    const segDurSec = Math.max(0.001, seg.timelineEndSec - seg.timelineStartSec);
    const segWinStart = seg.windowOffsetSec;
    const segWinEnd = segWinStart + segDurSec;
    const ovStart = Math.max(windowOffsetStartSec, segWinStart);
    const ovEnd = Math.min(windowOffsetEndSec, segWinEnd);
    if (ovEnd <= ovStart) continue;

    const segLocalOffsetSec = ovStart - segWinStart;
    const ovDurSec = ovEnd - ovStart;
    const srcStart = seg.sourceStartSec + segLocalOffsetSec * seg.playbackRate;
    const srcDur = ovDurSec * seg.playbackRate;
    const raw = await decodeRawSegmentPcm(seg, srcStart, srcDur, sr, ffmpegPath);

    const rawFrames = Math.floor(raw.length / 2);
    const dstStartFrame = Math.max(0, Math.round((ovStart - windowOffsetStartSec) * sr));
    const copyFrames = Math.min(rawFrames, totalFrames - dstStartFrame);
    const hints = { kf: { idx: 0 }, duck: { idx: 0 } };
    const sortedKfs = seg.volumeKeyframes?.length
      ? [...seg.volumeKeyframes].sort((a, b) => a.frame - b.frame)
      : undefined;
    const evalSeg: PlannedAudioSegment = sortedKfs
      ? { ...seg, volumeKeyframes: sortedKfs }
      : seg;

    for (let f = 0; f < copyFrames; f += 1) {
      const localSec = segLocalOffsetSec + f / sr;
      const g = evaluateSegmentFullGainAtSec(evalSeg, localSec, plan.fps, hints);
      const rIdx = f * 2;
      const dIdx = (dstStartFrame + f) * 2;
      mixed[dIdx] = mixed[dIdx]! + raw[rIdx]! * g;
      mixed[dIdx + 1] = mixed[dIdx + 1]! + raw[rIdx + 1]! * g;
    }
  }

  return mixed;
}

const filterComplexFileFlagCache = new Map<string, Promise<'-filter_complex_script' | '-/filter_complex'>>();

/** FFmpeg 8+/9+ replaced `-filter_complex_script` with `-/filter_complex <file>`. */
export function resolveFilterComplexFileFlag(
  ffmpegPath: string,
): Promise<'-filter_complex_script' | '-/filter_complex'> {
  let cached = filterComplexFileFlagCache.get(ffmpegPath);
  if (!cached) {
    cached = new Promise((resolve) => {
      execFile(
        ffmpegPath,
        ['-hide_banner', '-h', 'long'],
        { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (_err, stdout) => {
          const text = String(stdout ?? '');
          resolve(text.includes('-filter_complex_script') ? '-filter_complex_script' : '-/filter_complex');
        },
      );
    });
    filterComplexFileFlagCache.set(ffmpegPath, cached);
  }
  return cached;
}

export interface PcmWindowChunk {
  sampleRate: number;
  channels: number;
  windowStartSec: number;
  durationSec: number;
  data: Float32Array;
}

/**
 * Windowed/chunked PCM streaming for live playback (15-second sliding windows).
 * Writes `-filter_complex_script` as a UTF-8 file to avoid Windows 32KB CLI limits.
 */
export async function extractPcmWindow(
  doc: ProjectDoc,
  timelineId = doc.activeTimelineId,
  windowStartSec = 0,
  windowDurationSec = 15,
  opts?: { ffmpegPath?: string; sampleRate?: number; tempDir?: string },
): Promise<PcmWindowChunk> {
  const timeline = doc.timelines[timelineId];
  if (!timeline) throw new Error(`时间轴 "${timelineId}" 不存在。`);
  const fps = Math.max(1, timeline.fps);
  const sampleRate = opts?.sampleRate ?? AUDIO_DEFAULT_SAMPLE_RATE;
  const startFrame = Math.max(0, Math.floor(windowStartSec * fps));
  const endFrame = Math.max(startFrame + 1, Math.ceil((windowStartSec + windowDurationSec) * fps));

  const plan = planAudioMix(doc, timelineId, {
    rangeStartFrame: startFrame,
    rangeEndFrame: endFrame,
    sampleRate,
  });

  if (plan.segments.length === 0) {
    const totalSamples = Math.max(1, Math.round(windowDurationSec * sampleRate)) * 2;
    return {
      sampleRate,
      channels: 2,
      windowStartSec,
      durationSec: windowDurationSec,
      data: new Float32Array(totalSamples),
    };
  }

  const ffmpegPath = opts?.ffmpegPath ?? (await probeHwPolicy()).ffmpegPath;
  if (planRequiresSampledPcmEnvelope(plan)) {
    const data = await renderPlanWindowSampledFloat32(plan, 0, plan.durationSec, ffmpegPath);
    return {
      sampleRate,
      channels: 2,
      windowStartSec,
      durationSec: data.length / 2 / sampleRate,
      data,
    };
  }

  const scriptSpec = buildFfmpegAudioFilterScript(plan);
  const tempDir = opts?.tempDir ?? os.tmpdir();
  await mkdir(tempDir, { recursive: true });
  const scriptPath = path.join(tempDir, `zrjd2-audio-${randomUUID().slice(0, 8)}.txt`);
  await writeFile(scriptPath, scriptSpec.filterComplexScript, 'utf8');

  try {
    const filterFlag = await resolveFilterComplexFileFlag(ffmpegPath);
    const args: string[] = ['-hide_banner', '-loglevel', 'error'];
    for (const inp of scriptSpec.inputs) {
      args.push('-i', inp);
    }
    args.push(
      filterFlag,
      scriptPath,
      '-map',
      scriptSpec.outputLabel,
      '-f',
      'f32le',
      '-acodec',
      'pcm_f32le',
      '-ar',
      String(sampleRate),
      '-ac',
      '2',
      'pipe:1',
    );

    const rawBuf = await new Promise<Buffer>((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      const errs: Buffer[] = [];
      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.stderr.on('data', (c: Buffer) => errs.push(c));
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`音频分块混合失败 (${code}): ${Buffer.concat(errs).toString('utf8')}`));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
    });

    const sampleCount = Math.floor(rawBuf.length / 4);
    const aligned = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      aligned[i] = rawBuf.readFloatLE(i * 4);
    }
    return {
      sampleRate,
      channels: 2,
      windowStartSec,
      durationSec: aligned.length / 2 / sampleRate,
      data: aligned,
    };
  } finally {
    await unlink(scriptPath).catch(() => {});
  }
}

export async function mixAudioToFile(
  doc: ProjectDoc,
  outputPath: string,
  timelineId = doc.activeTimelineId,
  opts?: {
    ffmpegPath?: string;
    audioCodec?: string;
    sampleRate?: number;
    tempDir?: string;
    rangeStartFrame?: number;
    rangeEndFrame?: number;
    stripPrivacyMetadata?: boolean;
  },
): Promise<{ outputPath: string; durationSec: number; segmentCount: number }> {
  const plan = planAudioMix(doc, timelineId, {
    rangeStartFrame: opts?.rangeStartFrame,
    rangeEndFrame: opts?.rangeEndFrame,
    sampleRate: opts?.sampleRate,
  });
  const policy = await probeHwPolicy();
  const ffmpegPath = opts?.ffmpegPath ?? policy.ffmpegPath;
  const outNorm = getPlatformAdapter().normalizePath(outputPath);
  await mkdir(path.dirname(outNorm), { recursive: true });

  const ext = path.extname(outNorm).toLowerCase();
  const codec = opts?.audioCodec ?? (ext === '.wav' ? 'pcm_s16le' : policy.audioEncoder);

  if (plan.segments.length > 0 && planRequiresSampledPcmEnvelope(plan)) {
    const encodeArgs: string[] = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'f32le',
      '-acodec',
      'pcm_f32le',
      '-ar',
      String(plan.sampleRate),
      '-ac',
      '2',
      '-i',
      'pipe:0',
    ];
    if (opts?.stripPrivacyMetadata !== false) {
      encodeArgs.push(...FFMPEG_PRIVACY_STRIP_ARGS);
    }
    encodeArgs.push('-c:a', codec, '-ar', String(plan.sampleRate), '-ac', '2', outNorm);

    const chunkSec = 15;
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ffmpegPath, encodeArgs, {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let stderr = '';
      proc.stderr.on('data', (c: Buffer) => {
        if (stderr.length < 4096) stderr += c.toString('utf8');
      });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0 && existsSync(outNorm)) resolve();
        else reject(new Error(`混音导出失败 (${code}): ${stderr}`));
      });

      void (async () => {
        try {
          for (let t = 0; t < plan.durationSec; t += chunkSec) {
            const dur = Math.min(chunkSec, plan.durationSec - t);
            if (dur <= 1e-6) break;
            const pcm = await renderPlanWindowSampledFloat32(plan, t, dur, ffmpegPath);
            const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
            if (!proc.stdin.write(buf)) {
              await new Promise<void>((res) => proc.stdin.once('drain', res));
            }
          }
          proc.stdin.end();
        } catch (err) {
          proc.kill();
          reject(err);
        }
      })();
    });

    return {
      outputPath: outNorm,
      durationSec: plan.durationSec,
      segmentCount: plan.segments.length,
    };
  }

  const scriptSpec = buildFfmpegAudioFilterScript(plan);
  const tempDir = opts?.tempDir ?? os.tmpdir();
  await mkdir(tempDir, { recursive: true });
  const scriptPath = path.join(tempDir, `zrjd2-mix-${randomUUID().slice(0, 8)}.txt`);

  try {
    await writeFile(scriptPath, scriptSpec.filterComplexScript, 'utf8');
    const filterFlag = await resolveFilterComplexFileFlag(ffmpegPath);
    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (scriptSpec.inputs.length === 0) {
      const lavfiGraph = scriptSpec.filterComplexScript.replace(/\[[^\]]+\]\s*$/, '');
      args.push('-f', 'lavfi', '-i', lavfiGraph);
    } else {
      for (const inp of scriptSpec.inputs) {
        args.push('-i', inp);
      }
      args.push(filterFlag, scriptPath, '-map', scriptSpec.outputLabel);
    }
    if (opts?.stripPrivacyMetadata !== false) {
      args.push(...FFMPEG_PRIVACY_STRIP_ARGS);
    }
    args.push('-c:a', codec, '-ar', String(plan.sampleRate), '-ac', '2', outNorm);

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      proc.stderr.on('data', (c: Buffer) => {
        if (stderr.length < 4096) stderr += c.toString('utf8');
      });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0 && existsSync(outNorm)) resolve();
        else reject(new Error(`混音导出失败 (${code}): ${stderr}`));
      });
    });

    return {
      outputPath: outNorm,
      durationSec: plan.durationSec,
      segmentCount: plan.segments.length,
    };
  } finally {
    await unlink(scriptPath).catch(() => {});
  }
}
