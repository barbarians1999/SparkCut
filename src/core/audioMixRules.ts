// Pure audio mixing rules shared identically by preview (WebAudio) and export (FFmpeg/PCM).
// Zero Node built-in (`node:*`) and zero DOM dependencies.

import { easeProgress, sampleKeyframes } from './keyframes';
import { timelineTrackIds, trackKindOf } from './schema';
import type {
  Keyframe,
  MediaAsset,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
  TrackId,
  TransitionItem,
} from './types';

export const AUDIO_DEFAULT_SAMPLE_RATE = 48_000;
export const DEFAULT_DUCK_DB = -10;
export const DEFAULT_DUCK_ATTACK_MS = 120;
export const DEFAULT_DUCK_RELEASE_MS = 350;
export const SPEECH_GAP_MERGE_MS = 280;
export const BALANCED_VOLUME_EXPR_KF_THRESHOLD = 64;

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
    if (!item.src || item.disabled === true || item.pictureDisabled === true) continue;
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

export interface CrossfadeCurve {
  direction: 'in' | 'out';
  startFrame: number;
  durationFrames: number;
}

export interface ItemCrossfadeRecord {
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
    if (
      !out ||
      !inc ||
      out.disabled === true ||
      out.pictureDisabled === true ||
      inc.disabled === true ||
      inc.pictureDisabled === true
    ) {
      continue;
    }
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
  if (!item.src || item.disabled === true || item.pictureDisabled === true) return false;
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

export function voiceIsolationMix(strength: number | null | undefined): { dry: number; wet: number } {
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
    normalizePath?: (input: string) => string;
  },
): AudioMixPlan {
  const timeline = doc.timelines[timelineId];
  if (!timeline) {
    throw new Error(`时间轴 "${timelineId}" 不存在。`);
  }
  const normalizePath = opts?.normalizePath ?? ((p: string) => p);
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
        src: normalizePath(s.src),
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
        fadeInSec: Math.max(0, (item.audioFadeInFrames ?? item.fadeInFrames ?? 0) / fps),
        fadeOutSec: Math.max(0, (item.audioFadeOutFrames ?? item.fadeOutFrames ?? 0) / fps),
        ...(volKfs && volKfs.length >= 2 ? { volumeKeyframes: volKfs } : {}),
        ...(duckIntervalsSec
          ? { duckIntervalsSec, duckFactor, duckDb: duckDbValue, duckAttackSec, duckReleaseSec }
          : {}),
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

export function hasNonLinearKeyframeEasing(kfs: readonly Keyframe[] | undefined): boolean {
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
export function sampleKeyframesFast(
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

export function sampleDuckGainAtSec(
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

function fnv1aUpdate(hash: number, str: string): number {
  let h = hash >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= 0xff;
  return Math.imul(h, 0x01000193) >>> 0;
}

/**
 * Computes a deterministic fingerprint over all audio-affecting properties in a timeline
 * (active audio items, track routing/mute/solo/hidden/role, audio crossfade transitions,
 * speech transcripts for ducking, and asset `hasAudio` flags) without using `timelineRevision`.
 * Used for pre-buffer keying and structural-change detection in `AudioPlaybackEngine`.
 */
export function computeAudioTimelineFingerprint(
  doc: ProjectDoc,
  timelineId = doc.activeTimelineId,
  opts?: { includeScalarVolume?: boolean },
): string {
  const timeline = doc.timelines[timelineId];
  if (!timeline) return `missing:${timelineId}`;

  const includeScalar = opts?.includeScalarVolume !== false;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const feed = (s: string) => {
    h1 = fnv1aUpdate(h1, s);
    h2 = fnv1aUpdate(h2 ^ s.length, s);
  };

  feed(`tl:${timelineId}|fps:${timeline.fps}`);

  const trackIds = timelineTrackIds(timeline).slice().sort();
  for (const tid of trackIds) {
    const tr = timeline.tracks[tid];
    if (!tr) continue;
    const r = tr.audioRouting;
    feed(
      `tr:${tid}|k:${tr.kind ?? ''}|h:${tr.hidden ? 1 : 0}|m:${tr.muted ? 1 : 0}|s:${tr.soloed ? 1 : 0}|role:${tr.role ?? ''}|db:${includeScalar ? (r?.gainDb ?? 0) : 'x'}|dbt:${r?.duckByTrack ?? ''}|dd:${r?.duckDepthDb ?? ''}|da:${r?.duckAttackMs ?? ''}|dr:${r?.duckReleaseMs ?? ''}`,
    );
  }

  const items = Object.values(timeline.items).slice().sort((a, b) => a.id.localeCompare(b.id));
  for (const it of items) {
    if (it.kind !== 'audio' && it.kind !== 'video') continue;
    const assetHasAudio = it.sourceAssetId ? doc.media[it.sourceAssetId]?.hasAudio : undefined;
    feed(
      `it:${it.id}|tr:${it.track}|k:${it.kind}|src:${it.src ?? ''}|dsrc:${it.denoisedSrc ?? ''}|ds:${it.denoiseStrength ?? ''}|sf:${it.startFrame}|df:${it.durationInFrames}|si:${it.srcInFrame ?? 0}|pr:${it.playbackRate ?? 1}|dis:${it.disabled ? 1 : 0}|pdis:${it.pictureDisabled ? 1 : 0}|ad:${it.audioDetached ? 1 : 0}|ha:${assetHasAudio === false ? 0 : 1}|fi:${it.audioFadeInFrames ?? it.fadeInFrames ?? 0}|fo:${it.audioFadeOutFrames ?? it.fadeOutFrames ?? 0}|vol:${includeScalar ? (it.volume ?? 1) : 'x'}|dbt:${it.duckByTrack ?? ''}|ddb:${it.duckDb ?? ''}|dat:${it.duckAttackMs ?? ''}|drl:${it.duckReleaseMs ?? ''}|ts:${it.transcriptStale ? 1 : 0}`,
    );
    const kfs = it.keyframes?.volume;
    if (kfs && kfs.length > 0) {
      feed(`kfs:${kfs.length}`);
      for (const kf of kfs) {
        const easing = Array.isArray(kf.easing) ? kf.easing.join(',') : (kf.easing ?? 'linear');
        feed(`kf:${kf.frame}:${kf.value}:${easing}`);
      }
    }
    if (it.transcriptStale !== true && Array.isArray(it.transcript) && it.transcript.length > 0) {
      feed(`trw:${it.transcript.length}`);
      for (const w of it.transcript) {
        if (!w.deleted) {
          feed(`w:${w.start}:${w.end}`);
        }
      }
    }
  }

  const transitions = Object.values(timeline.transitions)
    .filter((t) => t.type === 'audio-cross-fade')
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const t of transitions) {
    feed(
      `xf:${t.id}|en:${t.enabled === false ? 0 : 1}|d:${t.durationInFrames}|o:${t.outgoingItemId}|i:${t.incomingItemId}|tr:${t.trackId}`,
    );
  }

  return `${h1.toString(16).padStart(8, '0')}-${h2.toString(16).padStart(8, '0')}`;
}
