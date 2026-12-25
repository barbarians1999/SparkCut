import type {
  TimelineDoc,
  TimelineItem,
  TimelineLinkGroup,
  TrackId,
  TransitionItem,
} from '../../../core/types';
import {
  computeVisibleFrameWindow,
  type TimelineFrameWindow,
} from './timelineUtils';

export const MULTI_ENDPOINT = '__MULTI__' as const;
export type EndpointMarker = string | typeof MULTI_ENDPOINT;

export interface TrackClipEntry {
  id: string;
  start: number;
  end: number;
  dur: number;
  item: TimelineItem;
}

export interface IndexedTrackData {
  sortedEntries: TrackClipEntry[];
  prefixMaxEnd: number[];
  startFrameCounts: Map<number, EndpointMarker>;
  endFrameCounts: Map<number, EndpointMarker>;
  itemById: Map<string, TrackClipEntry>;
}

export interface TimelineIndices {
  groupByItemId: Map<string, TimelineLinkGroup>;
  followersByMainClipId: Map<string, TimelineItem[]>;
  transitionsByTrack: Map<TrackId, TransitionItem[]>;
  transitionByIncomingId: Map<string, TransitionItem>;
  tracks: Map<TrackId, IndexedTrackData>;
  sortedSnapFrames: number[];
  snapFrameCounts: Map<number, number>;
}

/**
 * Computes the viewport-culled frame window with +/- 2*viewportSpan overscan:
 * [visibleStartFrame - 2*viewportSpan, visibleEndFrame + 2*viewportSpan].
 */
export function computeOverscanVisibleWindow(
  scrollLeftPx: number,
  viewportWidthPx: number,
  pxPerFrame: number,
): TimelineFrameWindow {
  const safePxPerFrame = Math.max(1e-4, pxPerFrame);
  const safeWidth = Math.max(320, viewportWidthPx);
  const rawStart = Math.floor(Math.max(0, scrollLeftPx) / safePxPerFrame);
  const rawEnd = Math.ceil((Math.max(0, scrollLeftPx) + safeWidth) / safePxPerFrame);
  const viewportSpan = Math.max(1, rawEnd - rawStart);
  return computeVisibleFrameWindow(scrollLeftPx, viewportWidthPx, pxPerFrame, viewportSpan * 2);
}

export function addEndpoint(map: Map<number, EndpointMarker>, frame: number, id: string): void {
  const existing = map.get(frame);
  if (existing === undefined) {
    map.set(frame, id);
  } else if (existing !== id) {
    map.set(frame, MULTI_ENDPOINT);
  }
}

export function buildTimelineIndices(timeline: TimelineDoc): TimelineIndices {
  const groupByItemId = new Map<string, TimelineLinkGroup>();
  if (Array.isArray(timeline.linkGroups)) {
    for (const grp of timeline.linkGroups) {
      if (grp.mode !== 'group') continue;
      for (const id of grp.itemIds) {
        if (!groupByItemId.has(id)) {
          groupByItemId.set(id, grp);
        }
      }
    }
  }

  const followersByMainClipId = new Map<string, TimelineItem[]>();
  const snapFrameCounts = new Map<number, number>();
  const incSnapFrame = (f: number, delta = 1) => {
    const safe = Math.max(0, Math.round(f));
    snapFrameCounts.set(safe, (snapFrameCounts.get(safe) ?? 0) + delta);
  };
  incSnapFrame(0, 1_000_000); // frame 0 is always a valid snap target

  for (const item of Object.values(timeline.items)) {
    incSnapFrame(item.startFrame);
    incSnapFrame(item.startFrame + item.durationInFrames);
    if (!item.mainClipId) continue;
    let list = followersByMainClipId.get(item.mainClipId);
    if (!list) {
      list = [];
      followersByMainClipId.set(item.mainClipId, list);
    }
    list.push(item);
  }
  for (const m of timeline.markers) {
    incSnapFrame(m.fromFrame, 1_000_000);
    if (m.durationFrames > 0) {
      incSnapFrame(m.fromFrame + m.durationFrames, 1_000_000);
    }
  }
  const sortedSnapFrames = [...snapFrameCounts.keys()].sort((a, b) => a - b);

  const transitionsByTrack = new Map<TrackId, TransitionItem[]>();
  const transitionByIncomingId = new Map<string, TransitionItem>();
  for (const tr of Object.values(timeline.transitions)) {
    transitionByIncomingId.set(tr.incomingItemId, tr);
    let list = transitionsByTrack.get(tr.trackId);
    if (!list) {
      list = [];
      transitionsByTrack.set(tr.trackId, list);
    }
    list.push(tr);
  }

  const tracks = new Map<TrackId, IndexedTrackData>();
  for (const trackId of timeline.trackOrder) {
    const order = timeline.itemOrderByTrack[trackId] ?? [];
    const entries: TrackClipEntry[] = [];
    const startFrameCounts = new Map<number, EndpointMarker>();
    const endFrameCounts = new Map<number, EndpointMarker>();
    const itemById = new Map<string, TrackClipEntry>();

    for (const id of order) {
      const item = timeline.items[id];
      if (!item) continue;
      const start = item.startFrame;
      const dur = Math.max(1, item.durationInFrames);
      const end = start + dur;
      const entry: TrackClipEntry = { id, start, end, dur, item };
      entries.push(entry);
      itemById.set(id, entry);
      addEndpoint(startFrameCounts, start, id);
      addEndpoint(endFrameCounts, end, id);
    }

    entries.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
    const prefixMaxEnd = new Array<number>(entries.length);
    let maxEnd = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const end = entries[i]!.end;
      if (end > maxEnd) maxEnd = end;
      prefixMaxEnd[i] = maxEnd;
    }

    tracks.set(trackId, {
      sortedEntries: entries,
      prefixMaxEnd,
      startFrameCounts,
      endFrameCounts,
      itemById,
    });
  }

  return {
    groupByItemId,
    followersByMainClipId,
    transitionsByTrack,
    transitionByIncomingId,
    tracks,
    sortedSnapFrames,
    snapFrameCounts,
  };
}

function upperBoundByStart(sortedEntries: readonly TrackClipEntry[], maxStart: number): number {
  let lo = 0;
  let hi = sortedEntries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedEntries[mid]!.start <= maxStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export function querySortedTrackWindow(
  trackData: IndexedTrackData | undefined,
  minFrame: number,
  maxFrame: number,
): TrackClipEntry[] {
  if (!trackData || trackData.sortedEntries.length === 0) return [];
  const { sortedEntries, prefixMaxEnd } = trackData;
  const endIdx = upperBoundByStart(sortedEntries, maxFrame);
  const hits: TrackClipEntry[] = [];
  for (let i = endIdx - 1; i >= 0; i -= 1) {
    if (prefixMaxEnd[i]! < minFrame) break;
    const entry = sortedEntries[i]!;
    if (entry.end >= minFrame) {
      hits.push(entry);
    }
  }
  hits.reverse();
  return hits;
}

export function hasSortedTrackCollision(
  trackData: IndexedTrackData | undefined,
  startFrame: number,
  durationInFrames: number,
  excludeIds?: ReadonlySet<string>,
): TrackClipEntry | null {
  if (!trackData || trackData.sortedEntries.length === 0) return null;
  const safeStart = Math.max(0, Math.round(startFrame));
  const safeEnd = safeStart + Math.max(1, Math.round(durationInFrames));
  const { sortedEntries, prefixMaxEnd } = trackData;
  // Find first entry with start >= safeEnd, then walk backwards while prefixMaxEnd > safeStart
  let lo = 0;
  let hi = sortedEntries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedEntries[mid]!.start < safeEnd) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  for (let i = lo - 1; i >= 0; i -= 1) {
    if (prefixMaxEnd[i]! <= safeStart) break;
    const entry = sortedEntries[i]!;
    if (excludeIds?.has(entry.id)) continue;
    if (entry.end > safeStart && entry.start < safeEnd) {
      return entry;
    }
  }
  return null;
}

export function findNearestSnapFast(
  sortedTargets: readonly number[],
  candidateFrames: readonly number[],
  thresholdFrames: number,
  snapFrameCounts?: ReadonlyMap<number, number>,
  excludedFrameCounts?: ReadonlyMap<number, number>,
  extraFrame?: number,
): { delta: number; guideFrame: number | null } {
  const n = sortedTargets.length;
  let bestDist = thresholdFrames + 0.001;
  let bestDelta = 0;
  let bestGuide: number | null = null;

  const isTargetAllowed = (target: number): boolean => {
    if (!excludedFrameCounts || !snapFrameCounts) return true;
    const exc = excludedFrameCounts.get(target);
    if (!exc) return true;
    return (snapFrameCounts.get(target) ?? 0) > exc;
  };

  for (const cand of candidateFrames) {
    if (extraFrame !== undefined) {
      const dist = Math.abs(extraFrame - cand);
      if (dist < bestDist) {
        bestDist = dist;
        bestDelta = extraFrame - cand;
        bestGuide = extraFrame;
      }
    }
    if (n === 0) continue;

    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sortedTargets[mid]! < cand) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    for (let idx = lo; idx < n; idx += 1) {
      const target = sortedTargets[idx]!;
      const dist = Math.abs(target - cand);
      if (dist >= bestDist) break;
      if (!isTargetAllowed(target)) continue;
      bestDist = dist;
      bestDelta = target - cand;
      bestGuide = target;
      break;
    }
    for (let idx = lo - 1; idx >= 0; idx -= 1) {
      const target = sortedTargets[idx]!;
      const dist = Math.abs(target - cand);
      if (dist >= bestDist) break;
      if (!isTargetAllowed(target)) continue;
      bestDist = dist;
      bestDelta = target - cand;
      bestGuide = target;
      break;
    }
  }

  return { delta: bestGuide !== null ? bestDelta : 0, guideFrame: bestGuide };
}

export function expandGroupSelectionFast(
  timeline: TimelineDoc,
  ids: readonly string[],
  groupByItemId: ReadonlyMap<string, TimelineLinkGroup>,
): string[] {
  const result = new Set<string>();
  for (const id of ids) {
    if (!timeline.items[id]) continue;
    result.add(id);
    const grp = groupByItemId.get(id);
    if (grp) {
      for (const memberId of grp.itemIds) {
        if (timeline.items[memberId]) {
          result.add(memberId);
        }
      }
    }
  }
  return [...result];
}
