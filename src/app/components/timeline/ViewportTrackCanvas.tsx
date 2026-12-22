import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react';
import { TRANSITION_LABELS } from '../../../core/catalogs';
import { getClipDisplayName } from '../../../core/schema';
import type {
  TimelineDoc,
  TimelineItem,
  TimelineLinkGroup,
  TrackId,
  TrackKind,
  TransitionItem,
} from '../../../core/types';
import { useT } from '../../i18n/locale';
import { tCatalog } from '../../i18n/dict';
import { formatShortTime } from '../../utils/format';
import { CaptionTrackLane } from './CaptionTrackLane';
import { ClipEffectBadges } from './ClipEffectBadges';
import { ClipMediaLayers } from './ClipMediaLayers';
import { parseDraggedAssetPayload, type DroppedAssetPayload } from './NewTrackDropZone';
import {
  ITEM_COLOR_BY_KIND,
  MARKER_HEX,
  computeTimelineBlockWidthPx,
  computeTimelineRulerStepSec,
  computeVisibleFrameWindow,
  formatFramesTimecode,
  formatTimelineRulerTime,
  formatVolumeDbText,
  getActiveDraggedAssetKind,
  getTrackHeightPx,
  isTrackCompatibleWithClipKind,
  rangeIntersectsWindow,
  setActiveDraggedAssetKind,
  trackKindOfTimeline,
  type TimelineFrameWindow,
  type TimelineToolMode,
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

export interface DragOverrideMap {
  [itemId: string]: {
    track?: TrackId;
    startFrame: number;
    durationInFrames: number;
  };
}

export interface DragPreviewState {
  overrides: DragOverrideMap;
  primaryId: string;
  linkedMainId?: string;
  linkedFollowerIds?: string[];
}

export interface ForbiddenDropState {
  trackId: TrackId;
  startFrame: number;
  durationInFrames: number;
  reason: 'locked' | 'collision' | 'incompatible';
}

export interface FadeDragPreviewState {
  itemId: string;
  side: 'in' | 'out';
  frames: number;
  clientX: number;
  clientY: number;
}

export interface VolumeDragPreviewState {
  itemId: string;
  volume: number;
  clientX: number;
  clientY: number;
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

function addEndpoint(map: Map<number, EndpointMarker>, frame: number, id: string): void {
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

export { insertFrameIntoSortedTargets } from './timelineUtils';

interface VirtualizedTrackLaneProps {
  timeline: TimelineDoc;
  trackId: TrackId;
  trackData: IndexedTrackData | undefined;
  trackTransitions: readonly TransitionItem[];
  transitionByIncomingId: ReadonlyMap<string, TransitionItem>;
  groupByItemId: ReadonlyMap<string, TimelineLinkGroup>;
  rowHeight: number;
  fps: number;
  zoomPxPerSec: number;
  pxPerFrame: number;
  visibleWindow: TimelineFrameWindow;
  playheadFrame: number;
  getPlayheadFrame?: () => number;
  disabled: boolean;
  activeTool: TimelineToolMode;
  effectiveSelectedIdSet: ReadonlySet<string>;
  selectedTransitionId: string | null;
  selectedCueId: string | null;
  snapping: boolean;
  snapTargets: readonly number[];
  dragPreview: DragPreviewState | null;
  dragCollisionMode: string;
  isDropHover: boolean;
  forbiddenDropState: ForbiddenDropState | null;
  altDropClipId: string | null;
  fadeDragPreview: FadeDragPreviewState | null;
  volumeDragPreview: VolumeDragPreviewState | null;
  decodeBaseUrl?: string;
  decodeToken?: string;
  kindLabel: (kind: string) => string;
  frameFromClientX: (clientX: number) => number;
  onSetDropHoverTrackId: (trackId: TrackId | null) => void;
  onSetForbiddenDropState: (state: ForbiddenDropState | null) => void;
  onSetAltDropClipId: (clipId: string | null) => void;
  onDropAssetOnTrack: (payload: DroppedAssetPayload, trackId: TrackId, startFrame: number) => Promise<void>;
  onClipMouseDown: (
    e: ReactMouseEvent<HTMLDivElement>,
    item: TimelineItem,
    mode: 'move' | 'trim-left' | 'trim-right',
  ) => void;
  onFadeDotMouseDown: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem, side: 'in' | 'out') => void;
  onVolumeLineMouseDown: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem, rowHeight: number) => void;
  onClipContextMenu: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem) => void;
  onClipDoubleClick: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem) => void;
  onTransitionMouseDown: (e: ReactMouseEvent<HTMLDivElement>, tr: TransitionItem, incomingItemId: string) => void;
  onTransitionContextMenu: (e: ReactMouseEvent<HTMLDivElement>, tr: TransitionItem) => void;
  onSelectCue: (cueId: string | null) => void;
  onApplyEffect?: (assetId: string, targetItemId?: string) => Promise<void>;
  onSnapGuideChange: (frame: number | null) => void;
  onRunTool?: (toolName: string, args: Record<string, unknown>) => Promise<void>;
  onNotify: (msg: string) => void;
  onSetSelectedCueId?: (cueId: string | null) => void;
}

const VirtualizedTrackLane = memo(function VirtualizedTrackLane({
  timeline,
  trackId,
  trackData,
  trackTransitions,
  transitionByIncomingId,
  groupByItemId,
  rowHeight,
  fps,
  zoomPxPerSec,
  pxPerFrame,
  visibleWindow,
  playheadFrame,
  getPlayheadFrame,
  disabled,
  activeTool,
  effectiveSelectedIdSet,
  selectedTransitionId,
  selectedCueId,
  snapping,
  snapTargets,
  dragPreview,
  dragCollisionMode,
  isDropHover,
  forbiddenDropState,
  altDropClipId,
  fadeDragPreview,
  volumeDragPreview,
  decodeBaseUrl,
  decodeToken,
  kindLabel,
  frameFromClientX,
  onSetDropHoverTrackId,
  onSetForbiddenDropState,
  onSetAltDropClipId,
  onDropAssetOnTrack,
  onClipMouseDown,
  onFadeDotMouseDown,
  onVolumeLineMouseDown,
  onClipContextMenu,
  onClipDoubleClick,
  onTransitionMouseDown,
  onTransitionContextMenu,
  onSelectCue,
  onApplyEffect,
  onSnapGuideChange,
  onRunTool,
  onNotify,
}: VirtualizedTrackLaneProps) {
  const { locale, tt } = useT();
  const groupTagLabel = tt('组', 'Grp');
  const lockedReplaceMsg = tt('该轨道已锁定，无法替换片段', 'This track is locked');
  const fadeInPrefix = locale === 'en' ? 'Drag fade-in' : '拖动调整淡入时长';
  const fadeOutPrefix = locale === 'en' ? 'Drag fade-out' : '拖动调整淡出时长';
  const volPrefix = locale === 'en' ? 'Drag volume:' : '拖动调整音量：';
  const cfg = timeline.tracks[trackId];
  const isLocked = cfg?.locked === true;
  const laneTrackKind = trackKindOfTimeline(timeline, trackId);
  const isCaptionTrack = laneTrackKind === 'caption';
  const isForbiddenLane = forbiddenDropState?.trackId === trackId;

  const visibleEntries = useMemo(() => {
    const baseHits = querySortedTrackWindow(
      trackData,
      visibleWindow.startFrame,
      visibleWindow.endFrame,
    );
    if (!dragPreview) return baseHits;

    const overrides = dragPreview.overrides;
    const out: TrackClipEntry[] = [];
    const seen = new Set<string>();
    for (const entry of baseHits) {
      if (overrides[entry.id]) continue;
      out.push(entry);
      seen.add(entry.id);
    }
    for (const [id, ov] of Object.entries(overrides)) {
      const orig = timeline.items[id];
      if (!orig) continue;
      const effTrack = ov.track ?? orig.track;
      if (effTrack !== trackId) continue;
      if (!rangeIntersectsWindow(ov.startFrame, ov.durationInFrames, visibleWindow)) continue;
      if (!seen.has(id)) {
        seen.add(id);
        out.push({
          id,
          start: ov.startFrame,
          end: ov.startFrame + ov.durationInFrames,
          dur: ov.durationInFrames,
          item: orig,
        });
      }
    }
    return out;
  }, [dragPreview, timeline.items, trackData, trackId, visibleWindow]);

  const dragVisibleEndpoints = useMemo(() => {
    if (!dragPreview) return null;
    const starts = new Map<number, EndpointMarker>();
    const ends = new Map<number, EndpointMarker>();
    for (const e of visibleEntries) {
      addEndpoint(starts, e.start, e.id);
      addEndpoint(ends, e.end, e.id);
    }
    return { starts, ends };
  }, [dragPreview, visibleEntries]);

  const hasNeighborAt = (
    map: Map<number, EndpointMarker> | undefined,
    targetFrame: number,
    selfId: string,
  ): boolean => {
    if (!map) return false;
    for (let f = targetFrame - 1; f <= targetFrame + 1; f += 1) {
      const marker = map.get(f);
      if (marker !== undefined && marker !== selfId) {
        return true;
      }
    }
    return false;
  };

  return (
    <div
      className={`zrjd-track-lane${isLocked ? ' is-locked' : ''}${
        isDropHover ? ' is-drop-target' : ''
      }${isForbiddenLane ? ' is-drop-forbidden' : ''}`}
      data-track-id={trackId}
      style={{ height: `${rowHeight}px`, contain: 'layout style' }}
      onDragOver={(e: ReactDragEvent<HTMLDivElement>) => {
        const types = Array.from(e.dataTransfer.types);
        if (
          !types.includes('application/x-zrjd-asset') &&
          !types.includes('application/x-openchatcut-editor-item') &&
          !types.includes('text/plain')
        ) {
          return;
        }
        e.preventDefault();
        const hoverF = frameFromClientX(e.clientX);
        if (isLocked) {
          e.dataTransfer.dropEffect = 'none';
          if (isDropHover) onSetDropHoverTrackId(null);
          onSetForbiddenDropState({
            trackId,
            startFrame: hoverF,
            durationInFrames: Math.round(fps * 2),
            reason: 'locked',
          });
          return;
        }
        const draggedKind =
          getActiveDraggedAssetKind() ??
          (types.includes('application/x-zrjd-kind-audio')
            ? 'audio'
            : types.includes('application/x-zrjd-kind-visual')
              ? 'video'
              : null);
        const trackKind = trackKindOfTimeline(timeline, trackId);
        if (draggedKind && !isTrackCompatibleWithClipKind(trackKind, draggedKind)) {
          e.dataTransfer.dropEffect = 'none';
          if (isDropHover) onSetDropHoverTrackId(null);
          onSetForbiddenDropState({
            trackId,
            startFrame: hoverF,
            durationInFrames: Math.round(fps * 2),
            reason: 'incompatible',
          });
          return;
        }
        if (dragCollisionMode === 'forbid') {
          const hitClip = hasSortedTrackCollision(trackData, hoverF, 1);
          if (hitClip) {
            e.dataTransfer.dropEffect = 'none';
            if (isDropHover) onSetDropHoverTrackId(null);
            onSetForbiddenDropState({
              trackId,
              startFrame: hitClip.start,
              durationInFrames: hitClip.dur,
              reason: 'collision',
            });
            return;
          }
        }
        if (forbiddenDropState?.trackId === trackId) onSetForbiddenDropState(null);
        e.dataTransfer.dropEffect = 'copy';
        if (!isDropHover) {
          onSetDropHoverTrackId(trackId);
        }
      }}
      onDragLeave={() => {
        if (isDropHover) onSetDropHoverTrackId(null);
        if (forbiddenDropState?.trackId === trackId) onSetForbiddenDropState(null);
      }}
      onDrop={(e: ReactDragEvent<HTMLDivElement>) => {
        e.preventDefault();
        e.stopPropagation();
        setActiveDraggedAssetKind(null);
        onSetDropHoverTrackId(null);
        onSetForbiddenDropState(null);
        if (isLocked) {
          onNotify(
            tt('该轨道已锁定，无法放置或修改', 'This track is locked and cannot be modified'),
          );
          return;
        }
        const payload = parseDraggedAssetPayload(e.dataTransfer);
        if (payload) {
          void onDropAssetOnTrack(payload, trackId, frameFromClientX(e.clientX));
        }
      }}
    >
      {isForbiddenLane && forbiddenDropState && (
        <div
          className="zrjd-drop-forbidden-indicator"
          data-forbidden-reason={forbiddenDropState.reason}
          style={{
            left: `${forbiddenDropState.startFrame * pxPerFrame}px`,
            minWidth: `${Math.max(72, forbiddenDropState.durationInFrames * pxPerFrame)}px`,
          }}
        >
          {forbiddenDropState.reason === 'locked'
            ? tt('轨道已锁定，禁止放置', 'Locked track')
            : forbiddenDropState.reason === 'incompatible'
              ? tt('轨道类型不匹配', 'Incompatible track')
              : tt('片段重叠，禁止放置', 'Overlap blocked')}
        </div>
      )}

      {isCaptionTrack && (
        <CaptionTrackLane
          timeline={timeline}
          trackId={trackId}
          playheadFrame={playheadFrame}
          getPlayheadFrame={getPlayheadFrame}
          pxPerFrame={pxPerFrame}
          visibleWindow={visibleWindow}
          locked={isLocked}
          snapping={snapping}
          snapTargets={snapTargets}
          selectedCueId={selectedCueId}
          disabled={disabled}
          onSelectCue={onSelectCue}
          onSnapGuideChange={onSnapGuideChange}
          onRunTool={onRunTool}
          onToast={onNotify}
        />
      )}

      {/* Viewport-Culled Clips */}
      {visibleEntries.map(({ id, start: effStart, end: effEnd, dur: effDur, item }, idx) => {
        const isDragged = Boolean(dragPreview?.overrides[id]);
        const isSelected = effectiveSelectedIdSet.has(id);
        const nextEntry = !dragPreview && idx + 1 < visibleEntries.length ? visibleEntries[idx + 1] : undefined;
        const leftPx = effStart * pxPerFrame;
        const rawWidthPx = Math.max(0, effDur * pxPerFrame);
        const nextLeftPx = nextEntry ? nextEntry.start * pxPerFrame : undefined;
        const widthPx = computeTimelineBlockWidthPx(leftPx, rawWidthPx, nextLeftPx, 2);

        const endLookup = dragVisibleEndpoints ? dragVisibleEndpoints.ends : trackData?.endFrameCounts;
        const startLookup = dragVisibleEndpoints ? dragVisibleEndpoints.starts : trackData?.startFrameCounts;
        const hasLeftNeighbor = hasNeighborAt(endLookup, effStart, id);
        const hasRightNeighbor = hasNeighborAt(startLookup, effEnd, id);

        const isCompactClip = widthPx < 24;
        const isNarrowClip = widthPx < 10;
        const isHairlineClip = widthPx < 4;
        const bg = ITEM_COLOR_BY_KIND[item.kind] ?? '#3b82f6';
        const kindText = kindLabel(item.kind);
        const inTr = transitionByIncomingId.get(id) ?? null;
        const isGrouped = groupByItemId.has(id);
        const isCollisionForbidden = isDragged && forbiddenDropState?.reason === 'collision';
        const isTrackMismatch = !isTrackCompatibleWithClipKind(laneTrackKind, item.kind);
        const trackMismatchLabel = isTrackMismatch
          ? laneTrackKind === 'audio'
            ? tt('无画面·可拖回视频轨', 'No video · drag to video track')
            : tt('轨道不匹配·可拖回', 'Wrong track · drag to fix')
          : undefined;

        const effFadeIn =
          fadeDragPreview?.itemId === id && fadeDragPreview.side === 'in'
            ? fadeDragPreview.frames
            : (item.fadeInFrames ?? 0);
        const effFadeOut =
          fadeDragPreview?.itemId === id && fadeDragPreview.side === 'out'
            ? fadeDragPreview.frames
            : (item.fadeOutFrames ?? 0);
        const fadeInPx = Math.min(widthPx - 14, Math.max(0, effFadeIn * pxPerFrame));
        const fadeOutPx = Math.min(widthPx - 14, Math.max(0, effFadeOut * pxPerFrame));
        const showFadeDots = !isNarrowClip && !isCompactClip && widthPx >= 40;
        const hasAudioLine =
          (item.kind === 'audio' || (item.kind === 'video' && !item.audioDetached)) &&
          !isNarrowClip &&
          widthPx >= 28;
        const effVol =
          volumeDragPreview?.itemId === id
            ? volumeDragPreview.volume
            : Math.max(0, Math.min(2, item.volume ?? 1));
        const volTopPct = effVol <= 1 ? 84 - effVol * 22 : 62 - (effVol - 1) * 42;
        const needsClipMedia = (item.kind === 'video' || item.kind === 'audio') && !isNarrowClip;
        const clipMediaWindow = !needsClipMedia
          ? undefined
          : effStart >= visibleWindow.startFrame && effEnd <= visibleWindow.endFrame
            ? UNCLIPPED_MEDIA_WINDOW
            : visibleWindow;

        return (
          <ClipNode
            key={id}
            id={id}
            item={item}
            leftPx={leftPx}
            widthPx={widthPx}
            bg={bg}
            kindText={kindText}
            rowHeight={rowHeight}
            fps={fps}
            zoomPxPerSec={zoomPxPerSec}
            visibleWindow={clipMediaWindow}
            isSelected={isSelected}
            isCompactClip={isCompactClip}
            isNarrowClip={isNarrowClip}
            isHairlineClip={isHairlineClip}
            hasLeftNeighbor={hasLeftNeighbor}
            hasRightNeighbor={hasRightNeighbor}
            inTr={inTr}
            isGrouped={isGrouped}
            isCollisionForbidden={isCollisionForbidden}
            isAltDropTarget={altDropClipId === id}
            activeTool={activeTool}
            disabled={disabled}
            isLocked={isLocked}
            effFadeIn={effFadeIn}
            effFadeOut={effFadeOut}
            fadeInPx={fadeInPx}
            fadeOutPx={fadeOutPx}
            fadeDragSide={fadeDragPreview?.itemId === id ? fadeDragPreview.side : null}
            showFadeDots={showFadeDots}
            hasAudioLine={hasAudioLine}
            effVol={effVol}
            volTopPct={volTopPct}
            isVolDragging={volumeDragPreview?.itemId === id}
            decodeBaseUrl={decodeBaseUrl}
            decodeToken={decodeToken}
            groupTagLabel={groupTagLabel}
            lockedReplaceMsg={lockedReplaceMsg}
            fadeInPrefix={fadeInPrefix}
            fadeOutPrefix={fadeOutPrefix}
            volPrefix={volPrefix}
            trackMismatchLabel={trackMismatchLabel}
            locale={locale}
            onSetDropHoverTrackId={onSetDropHoverTrackId}
            onSetAltDropClipId={onSetAltDropClipId}
            onClipMouseDown={onClipMouseDown}
            onFadeDotMouseDown={onFadeDotMouseDown}
            onVolumeLineMouseDown={onVolumeLineMouseDown}
            onClipContextMenu={onClipContextMenu}
            onClipDoubleClick={onClipDoubleClick}
            onRunTool={onRunTool}
            onApplyEffect={onApplyEffect}
            onNotify={onNotify}
          />
        );
      })}

      {/* Virtualized Transition Pills */}
      {trackTransitions.map((tr) => {
        const incoming = timeline.items[tr.incomingItemId];
        if (!incoming) return null;
        if (!rangeIntersectsWindow(incoming.startFrame, tr.durationInFrames, visibleWindow)) {
          return null;
        }
        const leftPx = incoming.startFrame * pxPerFrame;
        const trLabel = tCatalog(TRANSITION_LABELS[tr.type] ?? tr.type, locale);
        const durationSec = (tr.durationInFrames / fps).toFixed(1);
        return (
          <div
            key={tr.id}
            className={`zrjd-transition-pill${selectedTransitionId === tr.id ? ' is-selected' : ''}`}
            style={{ left: `${Math.max(0, leftPx - 28)}px` }}
            title={tt('{name}（{sec} 秒 · 右键编辑）', '{name} ({sec}s · right-click)', {
              name: trLabel,
              sec: durationSec,
            })}
            onMouseDown={(e) => onTransitionMouseDown(e, tr, incoming.id)}
            onContextMenu={(e) => onTransitionContextMenu(e, tr)}
          >
            {trLabel}
          </div>
        );
      })}
    </div>
  );
});

export interface ViewportTrackCanvasProps {
  lanesRef: RefObject<HTMLDivElement | null>;
  headersRef: RefObject<HTMLDivElement | null>;
  timeline: TimelineDoc;
  indices: TimelineIndices;
  laneWidthPx: number;
  minTimelineFrames: number;
  totalTrackBottomPx: number;
  fps: number;
  zoomPxPerSec: number;
  pxPerFrame: number;
  playheadFrame: number;
  getPlayheadFrame?: () => number;
  isPlaying: boolean;
  previewAxis: boolean;
  previewAxisHoverFrame: number | null;
  customHeights: Readonly<Record<string, number>>;
  disabled: boolean;
  activeTool: TimelineToolMode;
  effectiveSelectedIdSet: ReadonlySet<string>;
  selectedTransitionId: string | null;
  selectedCueId: string | null;
  snapping: boolean;
  snapTargets: readonly number[];
  dragPreview: DragPreviewState | null;
  dragCollisionMode: string;
  dropHoverTrackId: TrackId | null;
  forbiddenDropState: ForbiddenDropState | null;
  altDropClipId: string | null;
  fadeDragPreview: FadeDragPreviewState | null;
  volumeDragPreview: VolumeDragPreviewState | null;
  snapGuideFrame: number | null;
  marqueeBox: { left: number; top: number; width: number; height: number } | null;
  linkageLines: readonly { id: string; x1: number; y1: number; x2: number; y2: number }[];
  decodeBaseUrl?: string;
  decodeToken?: string;
  kindLabel: (kind: string) => string;
  frameFromClientX: (clientX: number) => number;
  onLanesScroll?: () => void;
  onMouseLeave: () => void;
  onCanvasMouseDown: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onCanvasMouseMove: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onRulerMouseDown: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onSeekFrame: (frame: number) => void;
  onOpenMarkerPopover: (marker: TimelineDoc['markers'][number], x: number, y: number) => void;
  onSetDropHoverTrackId: (trackId: TrackId | null) => void;
  onSetForbiddenDropState: (state: ForbiddenDropState | null) => void;
  onSetAltDropClipId: (clipId: string | null) => void;
  onDropAssetOnTrack: (payload: DroppedAssetPayload, trackId: TrackId, startFrame: number) => Promise<void>;
  onClipMouseDown: (
    e: ReactMouseEvent<HTMLDivElement>,
    item: TimelineItem,
    mode: 'move' | 'trim-left' | 'trim-right',
  ) => void;
  onFadeDotMouseDown: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem, side: 'in' | 'out') => void;
  onVolumeLineMouseDown: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem, rowHeight: number) => void;
  onClipContextMenu: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem) => void;
  onClipDoubleClick: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem) => void;
  onTransitionMouseDown: (e: ReactMouseEvent<HTMLDivElement>, tr: TransitionItem, incomingItemId: string) => void;
  onTransitionContextMenu: (e: ReactMouseEvent<HTMLDivElement>, tr: TransitionItem) => void;
  onSelectCue: (cueId: string | null) => void;
  onApplyEffect?: (assetId: string, targetItemId?: string) => Promise<void>;
  onSnapGuideChange: (frame: number | null) => void;
  onRunTool?: (toolName: string, args: Record<string, unknown>) => Promise<void>;
  onCreateTrack: (kind: TrackKind) => Promise<void>;
  onNotify: (msg: string) => void;
}

const EMPTY_TRANSITIONS: TransitionItem[] = [];
const EMPTY_SNAP_TARGETS: readonly number[] = [];
const UNCLIPPED_MEDIA_WINDOW: TimelineFrameWindow = {
  startFrame: 0,
  endFrame: 1_000_000_000,
};

interface ClipNodeProps {
  id: string;
  item: TimelineItem;
  leftPx: number;
  widthPx: number;
  bg: string;
  kindText: string;
  rowHeight: number;
  fps: number;
  zoomPxPerSec: number;
  visibleWindow?: TimelineFrameWindow;
  isSelected: boolean;
  isCompactClip: boolean;
  isNarrowClip: boolean;
  isHairlineClip: boolean;
  hasLeftNeighbor: boolean;
  hasRightNeighbor: boolean;
  inTr: TransitionItem | null;
  isGrouped: boolean;
  isCollisionForbidden: boolean;
  isAltDropTarget: boolean;
  activeTool: TimelineToolMode;
  disabled: boolean;
  isLocked: boolean;
  effFadeIn: number;
  effFadeOut: number;
  fadeInPx: number;
  fadeOutPx: number;
  fadeDragSide: 'in' | 'out' | null;
  showFadeDots: boolean;
  hasAudioLine: boolean;
  effVol: number;
  volTopPct: number;
  isVolDragging: boolean;
  decodeBaseUrl?: string;
  decodeToken?: string;
  groupTagLabel: string;
  lockedReplaceMsg: string;
  fadeInPrefix: string;
  fadeOutPrefix: string;
  volPrefix: string;
  trackMismatchLabel?: string;
  locale: 'zh' | 'en';
  onSetDropHoverTrackId: (trackId: TrackId | null) => void;
  onSetAltDropClipId: (clipId: string | null) => void;
  onClipMouseDown: (
    e: ReactMouseEvent<HTMLDivElement>,
    item: TimelineItem,
    mode: 'move' | 'trim-left' | 'trim-right',
  ) => void;
  onFadeDotMouseDown: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem, side: 'in' | 'out') => void;
  onVolumeLineMouseDown: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem, rowHeight: number) => void;
  onClipContextMenu: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem) => void;
  onClipDoubleClick: (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem) => void;
  onRunTool?: (toolName: string, args: Record<string, unknown>) => Promise<void>;
  onApplyEffect?: (assetId: string, targetItemId?: string) => Promise<void>;
  onNotify: (msg: string) => void;
}

const ClipNode = memo(function ClipNode({
  id,
  item,
  leftPx,
  widthPx,
  bg,
  kindText,
  rowHeight,
  fps,
  zoomPxPerSec,
  visibleWindow,
  isSelected,
  isCompactClip,
  isNarrowClip,
  isHairlineClip,
  hasLeftNeighbor,
  hasRightNeighbor,
  inTr,
  isGrouped,
  isCollisionForbidden,
  isAltDropTarget,
  activeTool,
  disabled,
  isLocked,
  effFadeIn,
  effFadeOut,
  fadeInPx,
  fadeOutPx,
  fadeDragSide,
  showFadeDots,
  hasAudioLine,
  effVol,
  volTopPct,
  isVolDragging,
  decodeBaseUrl,
  decodeToken,
  groupTagLabel,
  lockedReplaceMsg,
  fadeInPrefix,
  fadeOutPrefix,
  volPrefix,
  trackMismatchLabel,
  locale,
  onSetDropHoverTrackId,
  onSetAltDropClipId,
  onClipMouseDown,
  onFadeDotMouseDown,
  onVolumeLineMouseDown,
  onClipContextMenu,
  onClipDoubleClick,
  onRunTool,
  onApplyEffect,
  onNotify,
}: ClipNodeProps) {
  return (
    <div
      className={`zrjd-clip${isSelected ? ' selected is-selected' : ''}${
        item.pictureDisabled ? ' is-disabled' : ''
      }${activeTool === 'blade' ? ' is-blade-mode' : ''}${
        activeTool === 'slip' ? ' is-slip-mode' : ''
      }${isCollisionForbidden ? ' is-collision-forbidden' : ''}`}
      data-adjacent-left={hasLeftNeighbor ? 'true' : undefined}
      data-adjacent-right={hasRightNeighbor ? 'true' : undefined}
      data-compact-clip={isCompactClip ? 'true' : undefined}
      data-narrow-clip={isNarrowClip ? 'true' : undefined}
      data-hairline-clip={isHairlineClip ? 'true' : undefined}
      style={{
        left: `${leftPx}px`,
        width: `${widthPx}px`,
        backgroundColor: bg,
        contain: 'layout style',
        ...(isAltDropTarget ? { boxShadow: '0 0 0 2px var(--accent)' } : {}),
      }}
      onMouseDown={(e) => onClipMouseDown(e, item, 'move')}
      onDragOver={(e) => {
        if (disabled || isLocked) return;
        const types = Array.from(e.dataTransfer.types);
        const isFxDrop = types.includes('application/x-zrjd-effect');
        if (isFxDrop) {
          if (
            !['video', 'image', 'gif', 'svg', 'solid', 'text', 'shape', 'motion-graphic'].includes(
              item.kind,
            )
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'copy';
          if (!isAltDropTarget) onSetAltDropClipId(id);
          return;
        }
        if (!e.altKey) return;
        if (!['video', 'image', 'gif', 'svg', 'audio'].includes(item.kind)) return;
        if (
          !types.includes('application/x-zrjd-asset') &&
          !types.includes('application/x-openchatcut-editor-item') &&
          !types.includes('text/plain')
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        if (!isAltDropTarget) onSetAltDropClipId(id);
      }}
      onDragLeave={() => {
        if (isAltDropTarget) onSetAltDropClipId(null);
      }}
      onDrop={(e) => {
        const rawFx = e.dataTransfer.getData('application/x-zrjd-effect');
        if (rawFx) {
          e.preventDefault();
          e.stopPropagation();
          onSetAltDropClipId(null);
          onSetDropHoverTrackId(null);
          if (disabled || isLocked) {
            if (isLocked) onNotify(lockedReplaceMsg);
            return;
          }
          if (
            !['video', 'image', 'gif', 'svg', 'solid', 'text', 'shape', 'motion-graphic'].includes(
              item.kind,
            )
          ) {
            return;
          }
          try {
            const fxPayload = JSON.parse(rawFx) as { assetId?: string };
            if (typeof fxPayload?.assetId === 'string' && fxPayload.assetId) {
              if (onApplyEffect) {
                void onApplyEffect(fxPayload.assetId, item.id);
              } else if (onRunTool) {
                void onRunTool('manage_effects', {
                  action: 'add',
                  targetItemId: item.id,
                  assetId: fxPayload.assetId,
                });
              }
            }
          } catch {
            // ignore invalid payload
          }
          return;
        }
        if (!e.altKey) return;
        const payload = parseDraggedAssetPayload(e.dataTransfer);
        if (!payload) return;
        e.preventDefault();
        e.stopPropagation();
        onSetAltDropClipId(null);
        onSetDropHoverTrackId(null);
        if (disabled || isLocked) {
          if (isLocked) onNotify(lockedReplaceMsg);
          return;
        }
        if (!['video', 'image', 'gif', 'svg', 'audio'].includes(item.kind)) return;
        if (onRunTool) {
          void onRunTool('edit_timeline_ops', {
            action: 'replace_clip',
            itemId: item.id,
            assetId: payload.assetId,
          });
        }
      }}
      onDoubleClick={(e) => onClipDoubleClick(e, item)}
      onContextMenu={(e) => onClipContextMenu(e, item)}
      title={
        trackMismatchLabel
          ? `${getClipDisplayName(item)} · ${kindText}（${trackMismatchLabel}）`
          : `${getClipDisplayName(item)} · ${kindText}`
      }
    >
      <div className="zrjd-clip-surface">
        {(item.kind === 'video' || item.kind === 'audio') && !isNarrowClip && visibleWindow && (
          <ClipMediaLayers
            item={item}
            fps={fps}
            pxPerSec={zoomPxPerSec}
            visibleWindow={visibleWindow}
            trackHeightPx={rowHeight}
            decodeBaseUrl={decodeBaseUrl}
            decodeToken={decodeToken}
            isVisible={true}
          />
        )}
        {!isHairlineClip && (
          <div
            className="zrjd-clip-handle left"
            style={{
              position: 'relative',
              zIndex: 1,
              ...(isNarrowClip ? { width: 2 } : {}),
            }}
            onMouseDown={(e) => onClipMouseDown(e, item, 'trim-left')}
          />
        )}
        {!isNarrowClip && (
          <div className="zrjd-clip-body" style={{ position: 'relative', zIndex: 1 }}>
            {!isCompactClip && <span className="zrjd-clip-kind">{kindText}</span>}
            {isGrouped && !isCompactClip && (
              <span className="zrjd-clip-group-tag">{groupTagLabel}</span>
            )}
            {trackMismatchLabel && (
              <span
                style={{
                  marginRight: 5,
                  padding: '1px 5px',
                  borderRadius: 4,
                  fontSize: 10,
                  fontWeight: 700,
                  background: 'rgba(245, 158, 11, 0.94)',
                  color: '#111827',
                  flexShrink: 0,
                  lineHeight: 1.3,
                }}
              >
                {trackMismatchLabel}
              </span>
            )}
            <span className="zrjd-clip-name">{getClipDisplayName(item)}</span>
          </div>
        )}
        <ClipEffectBadges
          item={item}
          inTransition={inTr}
          compact={widthPx < 48 || rowHeight < 38}
        />
        {(fadeInPx > 0 || fadeOutPx > 0) && !isNarrowClip && (
          <svg
            className="zrjd-clip-fade-svg"
            viewBox={`0 0 ${Math.max(2, widthPx)} 100`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {fadeInPx > 0 && (
              <polygon points={`0,0 ${fadeInPx},0 0,100`} fill="rgba(15, 23, 42, 0.42)" />
            )}
            {fadeOutPx > 0 && (
              <polygon
                points={`${widthPx - fadeOutPx},0 ${widthPx},0 ${widthPx},100`}
                fill="rgba(15, 23, 42, 0.42)"
              />
            )}
          </svg>
        )}
        {showFadeDots && !disabled && !isLocked && (
          <>
            <div
              className={`zrjd-clip-fade-dot is-in${fadeDragSide === 'in' ? ' is-dragging' : ''}`}
              style={{ left: `${Math.max(6, fadeInPx + 6)}px` }}
              title={
                locale === 'en'
                  ? `${fadeInPrefix} (${effFadeIn}f)`
                  : `${fadeInPrefix} (${effFadeIn} 帧)`
              }
              onMouseDown={(e) => onFadeDotMouseDown(e, item, 'in')}
            />
            <div
              className={`zrjd-clip-fade-dot is-out${fadeDragSide === 'out' ? ' is-dragging' : ''}`}
              style={{ left: `${Math.max(6, widthPx - fadeOutPx - 6)}px` }}
              title={
                locale === 'en'
                  ? `${fadeOutPrefix} (${effFadeOut}f)`
                  : `${fadeOutPrefix} (${effFadeOut} 帧)`
              }
              onMouseDown={(e) => onFadeDotMouseDown(e, item, 'out')}
            />
          </>
        )}
        {hasAudioLine && (
          <div
            className={`zrjd-clip-volume-line${isVolDragging ? ' is-dragging' : ''}`}
            style={{ top: `${volTopPct}%` }}
            title={`${volPrefix} ${formatVolumeDbText(effVol)}`}
            onMouseDown={(e) => onVolumeLineMouseDown(e, item, rowHeight)}
          />
        )}
        {!isHairlineClip && (
          <div
            className="zrjd-clip-handle right"
            style={{
              position: 'relative',
              zIndex: 1,
              ...(isNarrowClip ? { width: 2 } : {}),
            }}
            onMouseDown={(e) => onClipMouseDown(e, item, 'trim-right')}
          />
        )}
      </div>
    </div>
  );
});

export const ViewportTrackCanvas = memo(function ViewportTrackCanvas({
  lanesRef,
  headersRef,
  timeline,
  indices,
  laneWidthPx,
  minTimelineFrames,
  totalTrackBottomPx,
  fps,
  zoomPxPerSec,
  pxPerFrame,
  playheadFrame,
  getPlayheadFrame,
  isPlaying,
  previewAxis,
  previewAxisHoverFrame,
  customHeights,
  disabled,
  activeTool,
  effectiveSelectedIdSet,
  selectedTransitionId,
  selectedCueId,
  snapping,
  snapTargets,
  dragPreview,
  dragCollisionMode,
  dropHoverTrackId,
  forbiddenDropState,
  altDropClipId,
  fadeDragPreview,
  volumeDragPreview,
  snapGuideFrame,
  marqueeBox,
  linkageLines,
  decodeBaseUrl,
  decodeToken,
  kindLabel,
  frameFromClientX,
  onLanesScroll,
  onMouseLeave,
  onCanvasMouseDown,
  onCanvasMouseMove,
  onRulerMouseDown,
  onSeekFrame,
  onOpenMarkerPopover,
  onSetDropHoverTrackId,
  onSetForbiddenDropState,
  onSetAltDropClipId,
  onDropAssetOnTrack,
  onClipMouseDown,
  onFadeDotMouseDown,
  onVolumeLineMouseDown,
  onClipContextMenu,
  onClipDoubleClick,
  onTransitionMouseDown,
  onTransitionContextMenu,
  onSelectCue,
  onApplyEffect,
  onSnapGuideChange,
  onRunTool,
  onNotify,
}: ViewportTrackCanvasProps) {
  const [viewportMetrics, setViewportMetrics] = useState({ scrollLeft: 0, width: 1200 });
  const scrollRafRef = useRef<number | null>(null);

  const syncViewportMetrics = useCallback(() => {
    const el = lanesRef.current;
    if (!el) return;
    if (headersRef.current) {
      headersRef.current.scrollTop = el.scrollTop;
    }
    onLanesScroll?.();
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const cur = lanesRef.current;
      if (!cur) return;
      const nextWidth = cur.clientWidth || 1200;
      const step = Math.max(32, Math.floor(nextWidth * 0.1));
      const quantizedLeft = Math.floor(cur.scrollLeft / step) * step;
      setViewportMetrics((prev) =>
        prev.scrollLeft === quantizedLeft && prev.width === nextWidth
          ? prev
          : { scrollLeft: quantizedLeft, width: nextWidth },
      );
    });
  }, [headersRef, lanesRef]);

  useEffect(() => {
    const el = lanesRef.current;
    if (!el) return;
    const initW = el.clientWidth || 1200;
    const step = Math.max(32, Math.floor(initW * 0.1));
    setViewportMetrics({ scrollLeft: Math.floor(el.scrollLeft / step) * step, width: initW });
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => syncViewportMetrics());
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, [headersRef, lanesRef, onLanesScroll, syncViewportMetrics]);

  const visibleWindow = useMemo(() => {
    const step = Math.max(32, Math.floor(viewportMetrics.width * 0.1));
    return computeOverscanVisibleWindow(
      viewportMetrics.scrollLeft,
      viewportMetrics.width + step,
      pxPerFrame,
    );
  }, [viewportMetrics.scrollLeft, viewportMetrics.width, pxPerFrame]);

  const draggedTrackSet = useMemo(() => {
    if (!dragPreview) return null;
    const s = new Set<TrackId>();
    for (const [id, ov] of Object.entries(dragPreview.overrides)) {
      const orig = timeline.items[id];
      if (orig) s.add(orig.track);
      if (ov.track) s.add(ov.track);
    }
    return s;
  }, [dragPreview, timeline.items]);

  const effectiveCanvasWidthPx = Math.max(laneWidthPx, viewportMetrics.width);

  const ticks = useMemo(() => {
    const stepSec = computeTimelineRulerStepSec(zoomPxPerSec);
    const visStartSec = Math.max(0, Math.floor(visibleWindow.startFrame / fps / stepSec) * stepSec);
    const maxCanvasSec = Math.max(
      Math.ceil(minTimelineFrames / fps),
      Math.ceil(effectiveCanvasWidthPx / Math.max(1e-4, zoomPxPerSec)),
    );
    const visEndSec = Math.min(
      maxCanvasSec,
      Math.ceil(visibleWindow.endFrame / fps / stepSec) * stepSec,
    );
    const out: number[] = [];
    for (let s = visStartSec; s <= visEndSec; s += stepSec) {
      out.push(s);
    }
    return out;
  }, [
    effectiveCanvasWidthPx,
    fps,
    minTimelineFrames,
    visibleWindow.endFrame,
    visibleWindow.startFrame,
    zoomPxPerSec,
  ]);

  const visibleMarkers = useMemo(
    () =>
      timeline.markers.filter((m) =>
        rangeIntersectsWindow(m.fromFrame, Math.max(1, m.durationFrames), visibleWindow),
      ),
    [timeline.markers, visibleWindow],
  );

  return (
    <div
      className="zrjd-lanes-scroll"
      ref={lanesRef}
      onScroll={syncViewportMetrics}
      onMouseLeave={onMouseLeave}
    >
      <div
        className="zrjd-lanes-canvas"
        style={{ width: `${effectiveCanvasWidthPx}px`, contain: 'layout style' }}
        onMouseDown={onCanvasMouseDown}
        onMouseMove={onCanvasMouseMove}
      >
        {/* Time Ruler */}
        <div className="zrjd-ruler" onMouseDown={onRulerMouseDown}>
          {ticks.map((sec) => (
            <div
              key={sec}
              className="zrjd-ruler-tick"
              style={{ left: `${sec * zoomPxPerSec}px` }}
            >
              <span>{formatTimelineRulerTime(sec)}</span>
            </div>
          ))}
          {visibleMarkers.map((m) => {
            const hex = MARKER_HEX[m.color] ?? '#eab308';
            if (m.durationFrames > 0) {
              return (
                <div
                  key={m.id}
                  className="zrjd-marker-range-bar"
                  style={{
                    left: `${m.fromFrame * pxPerFrame}px`,
                    width: `${Math.max(8, m.durationFrames * pxPerFrame)}px`,
                    backgroundColor: hex,
                  }}
                  title={`${m.note} (${formatShortTime(m.fromFrame / fps)})`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSeekFrame(m.fromFrame);
                    onOpenMarkerPopover(m, e.clientX, e.clientY + 12);
                  }}
                />
              );
            }
            return (
              <div
                key={m.id}
                className="zrjd-marker-pin"
                style={{
                  left: `${m.fromFrame * pxPerFrame}px`,
                  backgroundColor: hex,
                }}
                title={m.note}
                onClick={(e) => {
                  e.stopPropagation();
                  onSeekFrame(m.fromFrame);
                  onOpenMarkerPopover(m, e.clientX, e.clientY + 12);
                }}
              />
            );
          })}
        </div>

        {/* Viewport-Virtualized Track Lanes */}
        {timeline.trackOrder.map((trackId) => {
          const rowHeight = customHeights[trackId] ?? getTrackHeightPx(timeline, trackId);
          const isCaptionTrack = trackKindOfTimeline(timeline, trackId) === 'caption';
          return (
            <VirtualizedTrackLane
              key={trackId}
              timeline={timeline}
              trackId={trackId}
              trackData={indices.tracks.get(trackId)}
              trackTransitions={indices.transitionsByTrack.get(trackId) ?? EMPTY_TRANSITIONS}
              transitionByIncomingId={indices.transitionByIncomingId}
              groupByItemId={indices.groupByItemId}
              rowHeight={rowHeight}
              fps={fps}
              zoomPxPerSec={zoomPxPerSec}
              pxPerFrame={pxPerFrame}
              visibleWindow={visibleWindow}
              playheadFrame={0}
              getPlayheadFrame={isCaptionTrack ? getPlayheadFrame : undefined}
              disabled={disabled}
              activeTool={activeTool}
              effectiveSelectedIdSet={effectiveSelectedIdSet}
              selectedTransitionId={selectedTransitionId}
              selectedCueId={isCaptionTrack ? selectedCueId : null}
              snapping={snapping}
              snapTargets={isCaptionTrack ? snapTargets : EMPTY_SNAP_TARGETS}
              dragPreview={draggedTrackSet?.has(trackId) ? dragPreview : null}
              dragCollisionMode={dragCollisionMode}
              isDropHover={dropHoverTrackId === trackId}
              forbiddenDropState={forbiddenDropState?.trackId === trackId ? forbiddenDropState : null}
              altDropClipId={altDropClipId && timeline.items[altDropClipId]?.track === trackId ? altDropClipId : null}
              fadeDragPreview={fadeDragPreview && timeline.items[fadeDragPreview.itemId]?.track === trackId ? fadeDragPreview : null}
              volumeDragPreview={volumeDragPreview && timeline.items[volumeDragPreview.itemId]?.track === trackId ? volumeDragPreview : null}
              decodeBaseUrl={decodeBaseUrl}
              decodeToken={decodeToken}
              kindLabel={kindLabel}
              frameFromClientX={frameFromClientX}
              onSetDropHoverTrackId={onSetDropHoverTrackId}
              onSetForbiddenDropState={onSetForbiddenDropState}
              onSetAltDropClipId={onSetAltDropClipId}
              onDropAssetOnTrack={onDropAssetOnTrack}
              onClipMouseDown={onClipMouseDown}
              onFadeDotMouseDown={onFadeDotMouseDown}
              onVolumeLineMouseDown={onVolumeLineMouseDown}
              onClipContextMenu={onClipContextMenu}
              onClipDoubleClick={onClipDoubleClick}
              onTransitionMouseDown={onTransitionMouseDown}
              onTransitionContextMenu={onTransitionContextMenu}
              onSelectCue={onSelectCue}
              onApplyEffect={onApplyEffect}
              onSnapGuideChange={onSnapGuideChange}
              onRunTool={onRunTool}
              onNotify={onNotify}
            />
          );
        })}

        {/* Preview Axis Hover Guide */}
        {previewAxis && previewAxisHoverFrame !== null && !isPlaying && (
          <div
            className="zrjd-preview-axis-guide"
            data-preview-axis-guide="true"
            style={{ left: `${previewAxisHoverFrame * pxPerFrame}px` }}
            aria-hidden="true"
          >
            <span className="zrjd-preview-axis-badge">
              {formatFramesTimecode(previewAxisHoverFrame, fps)}
            </span>
          </div>
        )}

        {/* Main-Track Linkage Connector Lines during Drag */}
        {linkageLines.length > 0 && (
          <svg className="zrjd-linkage-svg" width={effectiveCanvasWidthPx} height={totalTrackBottomPx}>
            {linkageLines.map((line) => (
              <line
                key={line.id}
                x1={line.x1}
                y1={line.y1}
                x2={line.x2}
                y2={line.y2}
                stroke="var(--accent, #3b9eff)"
                strokeWidth="1.5"
                strokeDasharray="4 3"
                opacity="0.85"
              />
            ))}
          </svg>
        )}

        {/* Vertical Snap Guideline */}
        {snapGuideFrame !== null && (
          <div
            className="zrjd-snap-guide"
            style={{ left: `${snapGuideFrame * pxPerFrame}px` }}
            aria-hidden="true"
          />
        )}

        {/* Marquee Selection Rectangle */}
        {marqueeBox && (
          <div
            className="zrjd-marquee-box"
            style={{
              left: `${marqueeBox.left}px`,
              top: `${marqueeBox.top}px`,
              width: `${marqueeBox.width}px`,
              height: `${marqueeBox.height}px`,
            }}
            aria-hidden="true"
          />
        )}

        {/* Playhead Needle */}
        <div
          className="zrjd-playhead"
          style={{ left: `${playheadFrame * pxPerFrame}px` }}
        >
          <div className="zrjd-playhead-cap" />
          <div className="zrjd-playhead-line" />
        </div>
      </div>
    </div>
  );
});
