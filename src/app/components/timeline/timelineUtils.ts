import { isTrackKindCompatibleWithItemKind } from '../../../core/schema';
import type {
  CaptionsData,
  DragCollisionMode,
  Marker,
  MarkerColor,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
  TimelineLinkGroup,
  TrackId,
  TrackKind,
  TranscriptWord,
} from '../../../core/types';

export type TimelineToolMode =
  | 'select'
  | 'select-right'
  | 'select-left'
  | 'blade'
  | 'ripple'
  | 'slip';

export interface TimelineFrameWindow {
  startFrame: number;
  endFrame: number;
}

export interface TrackDeletePlan {
  blockedReason: 'main-track' | 'last-video' | 'locked' | 'missing' | null;
  hasContents: boolean;
  itemCount: number;
  requiresConfirmation: boolean;
}

export interface SnapResult {
  snappedFrame: number;
  guideFrame: number | null;
}

export interface TimelineClipboardData {
  items: TimelineItem[];
  sourceTimelineId?: string;
}

export interface ClipFxClipboard {
  filters?: TimelineItem['filters'];
  transform?: TimelineItem['transform'];
  zoom?: TimelineItem['zoom'];
  effects?: TimelineItem['effects'];
  fadeInFrames?: number;
  fadeOutFrames?: number;
}

export const TRACK_ROW_DEFAULT_HEIGHT = 44;
export const TRACK_ROW_MIN_HEIGHT = 34;
export const TRACK_ROW_MAX_HEIGHT = 120;

export const ITEM_COLOR_BY_KIND: Record<string, string> = {
  video: '#2563eb',
  image: '#0d9488',
  gif: '#0891b2',
  svg: '#0284c7',
  audio: '#16a34a',
  text: '#d97706',
  solid: '#6d28d9',
  shape: '#db2777',
  'motion-graphic': '#dc2626',
  camera: '#7c3aed',
  mosaic: '#4b5563',
  sequence: '#4f46e5',
  captions: '#ca8a04',
};

export const MARKER_HEX: Record<MarkerColor, string> = {
  blue: '#3b82f6',
  cyan: '#06b6d4',
  fuchsia: '#d946ef',
  green: '#22c55e',
  pink: '#ec4899',
  purple: '#a855f7',
  red: '#ef4444',
  yellow: '#eab308',
};

export const MARKER_COLOR_ORDER: readonly MarkerColor[] = [
  'yellow',
  'red',
  'blue',
  'green',
  'cyan',
  'purple',
  'pink',
  'fuchsia',
];

export function trackKindOfTimeline(
  timeline: Pick<TimelineDoc, 'tracks'>,
  trackId: string,
): TrackKind {
  const explicit = timeline.tracks[trackId]?.kind;
  if (explicit) return explicit;
  const prefix = trackId.trim().toUpperCase()[0];
  if (prefix === 'A') return 'audio';
  if (prefix === 'C') return 'caption';
  return 'video';
}

export function getMainTrackId(timeline: Pick<TimelineDoc, 'trackOrder' | 'tracks' | 'interaction'>): TrackId {
  const configured = timeline.interaction?.mainTrackId;
  if (configured && timeline.tracks[configured]) return configured;
  if (timeline.tracks.V1) return 'V1';
  const firstVideo = timeline.trackOrder.find((id) => trackKindOfTimeline(timeline, id) === 'video');
  return firstVideo ?? 'V1';
}

export function getTrackHeightPx(timeline: TimelineDoc, trackId: TrackId): number {
  const cfg = timeline.tracks[trackId] as (TimelineDoc['tracks'][string] & { heightPx?: number }) | undefined;
  if (typeof cfg?.heightPx === 'number' && Number.isFinite(cfg.heightPx)) {
    return Math.max(TRACK_ROW_MIN_HEIGHT, Math.min(TRACK_ROW_MAX_HEIGHT, Math.round(cfg.heightPx)));
  }
  return TRACK_ROW_DEFAULT_HEIGHT;
}

export function computeVisibleFrameWindow(
  scrollLeftPx: number,
  viewportWidthPx: number,
  pxPerFrame: number,
  bufferFrames = 90,
): TimelineFrameWindow {
  const safePxPerFrame = Math.max(1e-4, pxPerFrame);
  const safeWidth = Math.max(320, viewportWidthPx);
  const rawStart = Math.floor(Math.max(0, scrollLeftPx) / safePxPerFrame);
  const rawEnd = Math.ceil((Math.max(0, scrollLeftPx) + safeWidth) / safePxPerFrame);
  return {
    startFrame: Math.max(0, rawStart - bufferFrames),
    endFrame: rawEnd + bufferFrames,
  };
}

export function rangeIntersectsWindow(
  startFrame: number,
  durationInFrames: number,
  win: TimelineFrameWindow,
): boolean {
  const endFrame = startFrame + Math.max(1, durationInFrames);
  return endFrame >= win.startFrame && startFrame <= win.endFrame;
}

export function computeTrackDeletePlan(
  timeline: TimelineDoc,
  trackId: TrackId,
): TrackDeletePlan {
  if (!timeline.trackOrder.includes(trackId) && !timeline.tracks[trackId]) {
    return { blockedReason: 'missing', hasContents: false, itemCount: 0, requiresConfirmation: false };
  }
  const mainId = getMainTrackId(timeline);
  const kind = trackKindOfTimeline(timeline, trackId);
  const videoTracks = timeline.trackOrder.filter((id) => trackKindOfTimeline(timeline, id) === 'video');

  if (trackId === mainId) {
    return { blockedReason: 'main-track', hasContents: false, itemCount: 0, requiresConfirmation: false };
  }
  if (kind === 'video' && videoTracks.length <= 1) {
    return { blockedReason: 'last-video', hasContents: false, itemCount: 0, requiresConfirmation: false };
  }
  if (timeline.tracks[trackId]?.locked) {
    return { blockedReason: 'locked', hasContents: false, itemCount: 0, requiresConfirmation: false };
  }

  const itemCount = Object.values(timeline.items).filter((it) => it.track === trackId).length;
  const hasTransitions = Object.values(timeline.transitions).some((tr) => tr.trackId === trackId);
  const trackCaps = timeline.tracks[trackId]?.captions;
  const hasCaptions = Boolean(
    trackCaps && ((trackCaps.words?.length ?? 0) > 0 || (trackCaps.sourceEntries?.length ?? 0) > 0),
  );
  const hasContents = itemCount > 0 || hasTransitions || hasCaptions;
  return {
    blockedReason: null,
    hasContents,
    itemCount,
    requiresConfirmation: hasContents,
  };
}

export function canMoveTrackInGroup(
  timeline: TimelineDoc,
  trackId: TrackId,
  direction: 'up' | 'down',
): boolean {
  const kind = trackKindOfTimeline(timeline, trackId);
  const sameKind = timeline.trackOrder.filter((id) => trackKindOfTimeline(timeline, id) === kind);
  const idx = sameKind.indexOf(trackId);
  if (idx < 0) return false;
  return direction === 'up' ? idx > 0 : idx < sameKind.length - 1;
}

export function getGroupForItem(
  timeline: TimelineDoc,
  itemId: string,
  mode: TimelineLinkGroup['mode'] = 'group',
): TimelineLinkGroup | undefined {
  return timeline.linkGroups?.find((g) => g.mode === mode && g.itemIds.includes(itemId));
}

export function expandGroupSelection(
  timeline: TimelineDoc,
  ids: readonly string[],
): string[] {
  const result = new Set<string>();
  for (const id of ids) {
    if (!timeline.items[id]) continue;
    result.add(id);
    const grp = getGroupForItem(timeline, id, 'group');
    if (grp) {
      for (const memberId of grp.itemIds) {
        if (timeline.items[memberId]) result.add(memberId);
      }
    }
  }
  return [...result];
}

export function collectSnapTargets(
  timeline: TimelineDoc,
  excludeItemIds: ReadonlySet<string>,
  playheadFrame: number,
  markers: readonly Marker[],
): number[] {
  const pts = new Set<number>();
  pts.add(0);
  pts.add(Math.max(0, Math.round(playheadFrame)));
  for (const item of Object.values(timeline.items)) {
    if (excludeItemIds.has(item.id)) continue;
    pts.add(item.startFrame);
    pts.add(item.startFrame + item.durationInFrames);
  }
  for (const m of markers) {
    pts.add(m.fromFrame);
    if (m.durationFrames > 0) pts.add(m.fromFrame + m.durationFrames);
  }
  return [...pts].sort((a, b) => a - b);
}

export function findNearestSnap(
  targets: readonly number[],
  candidateFrames: readonly number[],
  thresholdFrames: number,
): { delta: number; guideFrame: number | null } {
  let bestDist = thresholdFrames + 0.001;
  let bestDelta = 0;
  let bestGuide: number | null = null;
  for (const cand of candidateFrames) {
    for (const target of targets) {
      const dist = Math.abs(target - cand);
      if (dist < bestDist) {
        bestDist = dist;
        bestDelta = target - cand;
        bestGuide = target;
      }
    }
  }
  return { delta: bestGuide !== null ? bestDelta : 0, guideFrame: bestGuide };
}

export function findOverlappingMainClip(
  timeline: TimelineDoc,
  startFrame: number,
  durationInFrames: number,
): TimelineItem | null {
  const mainId = getMainTrackId(timeline);
  const endFrame = startFrame + Math.max(1, durationInFrames);
  let best: TimelineItem | null = null;
  let bestOverlap = 0;
  for (const it of Object.values(timeline.items)) {
    if (it.track !== mainId) continue;
    const itEnd = it.startFrame + it.durationInFrames;
    const overlap = Math.min(endFrame, itEnd) - Math.max(startFrame, it.startFrame);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = it;
    }
  }
  return best;
}

export function clampSlipSourceFrame(
  item: TimelineItem,
  deltaTimelineFrames: number,
): { nextSrcInFrame: number; appliedDelta: number; clamped: boolean; sourceOutFrame: number } {
  const rate = item.playbackRate ?? 1;
  const srcSpan = Math.max(1, Math.round(item.durationInFrames * rate));
  const curIn = item.srcInFrame ?? 0;
  const maxDur = item.sourceDurationInFrames ?? Math.max(curIn + srcSpan + 3600, 3600);
  const maxIn = Math.max(0, maxDur - srcSpan);
  const desired = curIn + Math.round(deltaTimelineFrames * rate);
  const clampedIn = Math.max(0, Math.min(maxIn, desired));
  return {
    nextSrcInFrame: clampedIn,
    appliedDelta: clampedIn - curIn,
    clamped: clampedIn !== desired,
    sourceOutFrame: clampedIn + srcSpan,
  };
}

export function sequenceReferencesTo(
  project: ProjectDoc | undefined,
  targetTimelineId: string,
): Array<{ timelineId: string; timelineName: string; itemId: string }> {
  if (!project) return [];
  const refs: Array<{ timelineId: string; timelineName: string; itemId: string }> = [];
  for (const tl of Object.values(project.timelines)) {
    if (tl.id === targetTimelineId) continue;
    for (const item of Object.values(tl.items)) {
      if (item.kind === 'sequence' && item.timelineId === targetTimelineId) {
        refs.push({ timelineId: tl.id, timelineName: tl.name, itemId: item.id });
      }
    }
  }
  return refs;
}

export interface EditableCaptionCue {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  index: number;
  source: 'words' | 'entry';
  laneId?: string;
}

export function extractEditableCuesForTrack(
  timeline: TimelineDoc,
  trackId: TrackId,
): EditableCaptionCue[] {
  const firstCapTrack = timeline.trackOrder.find((id) => trackKindOfTimeline(timeline, id) === 'caption');
  const trackCaps: CaptionsData | null | undefined =
    timeline.tracks[trackId]?.captions ?? (trackId === firstCapTrack ? timeline.captions : null);
  if (!trackCaps) return [];

  if (Array.isArray(trackCaps.words) && trackCaps.words.length > 0) {
    return trackCaps.words
      .map((w, idx) => ({
        id: w.id ?? `cue-idx-${idx}`,
        text: w.text,
        startMs: w.start,
        endMs: w.end,
        index: idx,
        source: 'words' as const,
      }))
      .filter((c) => c.text.trim().length > 0)
      .sort((a, b) => a.startMs - b.startMs);
  }

  if (Array.isArray(trackCaps.sourceEntries) && trackCaps.sourceEntries.length > 0) {
    const out: EditableCaptionCue[] = [];
    for (const entry of trackCaps.sourceEntries) {
      if (entry.visible === false) continue;
      const words: TranscriptWord[] = Array.isArray(entry.words)
        ? entry.words
        : entry.itemId && timeline.items[entry.itemId]?.transcript
          ? (timeline.items[entry.itemId]!.transcript ?? [])
          : [];
      words.forEach((w, idx) => {
        if (w.deleted || !w.text.trim()) return;
        out.push({
          id: w.id ?? `${entry.id}:${idx}`,
          text: w.text,
          startMs: w.start,
          endMs: w.end,
          index: idx,
          source: 'entry',
          laneId: entry.id,
        });
      });
    }
    return out.sort((a, b) => a.startMs - b.startMs);
  }

  return [];
}

export function resolveDefaultTargetTrack(
  timeline: TimelineDoc,
  kind: TrackKind,
  selectedTrackId?: TrackId | null,
): TrackId {
  if (selectedTrackId && timeline.tracks[selectedTrackId]) {
    const selKind = trackKindOfTimeline(timeline, selectedTrackId);
    if (selKind === kind && !timeline.tracks[selectedTrackId]?.locked) {
      return selectedTrackId;
    }
  }
  const configured = timeline.interaction?.defaultImportTracks?.[kind];
  if (configured && timeline.tracks[configured] && !timeline.tracks[configured]?.locked) {
    return configured;
  }
  const matching = timeline.trackOrder.find(
    (id) => trackKindOfTimeline(timeline, id) === kind && !timeline.tracks[id]?.locked,
  );
  if (matching) return matching;
  return kind === 'audio' ? 'A1' : kind === 'caption' ? 'C1' : 'V1';
}

export function resolveUnlockedTargetTrack(
  timeline: TimelineDoc,
  kind: TrackKind,
  selectedTrackId?: TrackId | null,
): TrackId | null {
  if (selectedTrackId && timeline.tracks[selectedTrackId]) {
    const selKind = trackKindOfTimeline(timeline, selectedTrackId);
    if (selKind === kind && !timeline.tracks[selectedTrackId]?.locked) {
      return selectedTrackId;
    }
  }
  const configured = timeline.interaction?.defaultImportTracks?.[kind];
  if (
    configured &&
    timeline.tracks[configured] &&
    trackKindOfTimeline(timeline, configured) === kind &&
    !timeline.tracks[configured]?.locked
  ) {
    return configured;
  }
  const matching = timeline.trackOrder.find(
    (id) => trackKindOfTimeline(timeline, id) === kind && !timeline.tracks[id]?.locked,
  );
  return matching ?? null;
}

export function isTrackCompatibleWithClipKind(
  trackKind: TrackKind,
  itemKind: string,
): boolean {
  return isTrackKindCompatibleWithItemKind(trackKind, itemKind);
}

export function findTrackCollisions(
  timeline: TimelineDoc,
  trackId: TrackId,
  startFrame: number,
  durationInFrames: number,
  excludeIds?: ReadonlySet<string>,
): TimelineItem[] {
  const safeStart = Math.max(0, Math.round(startFrame));
  const safeEnd = safeStart + Math.max(1, Math.round(durationInFrames));
  const out: TimelineItem[] = [];
  for (const id of timeline.itemOrderByTrack[trackId] ?? []) {
    if (excludeIds?.has(id)) continue;
    const it = timeline.items[id];
    if (!it) continue;
    const itEnd = it.startFrame + it.durationInFrames;
    if (it.startFrame < safeEnd && itEnd > safeStart) {
      out.push(it);
    }
  }
  return out.sort((a, b) => a.startFrame - b.startFrame);
}

export interface CollisionEditPlan {
  blocked: boolean;
  collidingIds: string[];
  updates: Array<Record<string, unknown>>;
  adds: Array<Record<string, unknown>>;
  deletes: Array<{ itemId: string; ripple: boolean }>;
}

export function planTrackCollisionResolution(
  timeline: TimelineDoc,
  opts: {
    mode: DragCollisionMode;
    trackId: TrackId;
    startFrame: number;
    durationInFrames: number;
    excludeIds?: ReadonlySet<string>;
  },
): CollisionEditPlan {
  const { mode, trackId, startFrame, durationInFrames, excludeIds } = opts;
  const colliding = findTrackCollisions(timeline, trackId, startFrame, durationInFrames, excludeIds);
  if (colliding.length === 0) {
    return { blocked: false, collidingIds: [], updates: [], adds: [], deletes: [] };
  }
  const collidingIds = colliding.map((c) => c.id);
  if (mode === 'forbid') {
    return { blocked: true, collidingIds, updates: [], adds: [], deletes: [] };
  }

  const incStart = Math.max(0, Math.round(startFrame));
  const incEnd = incStart + Math.max(1, Math.round(durationInFrames));
  const updates: Array<Record<string, unknown>> = [];
  const adds: Array<Record<string, unknown>> = [];
  const deletes: Array<{ itemId: string; ripple: boolean }> = [];

  if (mode === 'overwrite') {
    for (const it of colliding) {
      const a = it.startFrame;
      const b = it.startFrame + it.durationInFrames;
      if (a >= incStart && b <= incEnd) {
        deletes.push({ itemId: it.id, ripple: false });
      } else if (a < incStart && b <= incEnd) {
        updates.push({ itemId: it.id, durationInFrames: Math.max(1, incStart - a) });
      } else if (a >= incStart && b > incEnd) {
        const delta = incEnd - a;
        const rate = it.playbackRate ?? 1;
        updates.push({
          itemId: it.id,
          startFrame: incEnd,
          durationInFrames: Math.max(1, b - incEnd),
          srcInFrame: (it.srcInFrame ?? 0) + Math.round(delta * rate),
        });
      } else {
        // Incoming sits strictly inside existing item [a, b): trim left + add right tail
        updates.push({ itemId: it.id, durationInFrames: Math.max(1, incStart - a) });
        const tailDelta = incEnd - a;
        const rate = it.playbackRate ?? 1;
        adds.push({
          type: it.kind,
          track: trackId,
          startFrame: incEnd,
          durationInFrames: Math.max(1, b - incEnd),
          name: it.name,
          ...(it.sourceAssetId ? { assetId: it.sourceAssetId } : {}),
          ...(it.src ? { src: it.src } : {}),
          sourceStartFrame: (it.srcInFrame ?? 0) + Math.round(tailDelta * rate),
          ...(typeof it.sourceDurationInFrames === 'number'
            ? { sourceDurationInFrames: it.sourceDurationInFrames }
            : {}),
          ...(it.playbackRate ? { playbackRate: it.playbackRate } : {}),
          ...(typeof it.volume === 'number' ? { volume: it.volume } : {}),
          ...(it.props ? { props: structuredClone(it.props) } : {}),
          ...(it.transform ? { transform: structuredClone(it.transform) } : {}),
          ...(it.filters ? { filters: structuredClone(it.filters) } : {}),
          ...(it.mask ? { mask: structuredClone(it.mask) } : {}),
          ...(it.effects ? { effects: structuredClone(it.effects) } : {}),
          ...(it.templateId ? { templateId: it.templateId } : {}),
        });
      }
    }
    return { blocked: false, collidingIds, updates, adds, deletes };
  }

  // mode === 'ripple'
  const firstOverlapStart = colliding[0]!.startFrame;
  const shift = Math.max(1, incEnd - firstOverlapStart);
  for (const id of timeline.itemOrderByTrack[trackId] ?? []) {
    if (excludeIds?.has(id)) continue;
    const it = timeline.items[id];
    if (!it) continue;
    if (it.startFrame >= firstOverlapStart) {
      updates.push({ itemId: it.id, startFrame: it.startFrame + shift });
    }
  }
  return { blocked: false, collidingIds, updates, adds: [], deletes: [] };
}

export function formatFramesTimecode(frame: number, fps: number): string {
  const safeFps = Math.max(1, Math.round(fps));
  const f = Math.max(0, Math.round(frame));
  const ff = f % safeFps;
  const totalSec = Math.floor(f / safeFps);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return hh > 0
    ? `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`
    : `${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`;
}

export function formatVolumeDbText(volume: number): string {
  const clamped = Math.max(0, Math.min(2, volume));
  const pct = Math.round(clamped * 100);
  if (clamped <= 0.001) return `${pct}% (-∞ dB)`;
  const db = 20 * Math.log10(clamped);
  const sign = db >= 0.05 ? '+' : '';
  return `${pct}% (${sign}${db.toFixed(1)} dB)`;
}

export function formatAspectRatioText(width: number, height: number): string {
  if (width === 1920 && height === 1080) return '16:9';
  if (width === 1080 && height === 1920) return '9:16';
  if (width === 1080 && height === 1080) return '1:1';
  if (width === 1440 && height === 1080) return '4:3';
  if (width === 1080 && height === 1440) return '3:4';
  return `${width}×${height}`;
}

let activeDraggedAssetKind: string | null = null;

export function setActiveDraggedAssetKind(kind: string | null): void {
  activeDraggedAssetKind = kind;
}

export function getActiveDraggedAssetKind(): string | null {
  return activeDraggedAssetKind;
}

export const TIMELINE_ZOOM_MIN = 0.4;
export const TIMELINE_ZOOM_MAX = 180;
export const TIMELINE_ZOOM_SLIDER_MAX = 1000;

export function clampTimelineZoom(pxPerSec: number): number {
  if (!Number.isFinite(pxPerSec)) return 40;
  return Math.max(TIMELINE_ZOOM_MIN, Math.min(TIMELINE_ZOOM_MAX, pxPerSec));
}

export function timelineZoomToSliderValue(pxPerSec: number): number {
  const clamped = clampTimelineZoom(pxPerSec);
  const ratio = Math.log(clamped / TIMELINE_ZOOM_MIN) / Math.log(TIMELINE_ZOOM_MAX / TIMELINE_ZOOM_MIN);
  return Math.round(Math.max(0, Math.min(1, ratio)) * TIMELINE_ZOOM_SLIDER_MAX);
}

export function sliderValueToTimelineZoom(sliderValue: number): number {
  if (!Number.isFinite(sliderValue)) return 40;
  const t = Math.max(0, Math.min(1, sliderValue / TIMELINE_ZOOM_SLIDER_MAX));
  return clampTimelineZoom(TIMELINE_ZOOM_MIN * Math.pow(TIMELINE_ZOOM_MAX / TIMELINE_ZOOM_MIN, t));
}

export function formatTimelineZoomPercent(pxPerSec: number): string {
  const pct = (clampTimelineZoom(pxPerSec) / 40) * 100;
  return pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

export function computeTimelineRulerStepSec(zoomPxPerSec: number): number {
  const safeZoom = Number.isFinite(zoomPxPerSec) ? zoomPxPerSec : 40;
  if (safeZoom >= 90) return 1;
  if (safeZoom >= 35) return 5;
  if (safeZoom >= 12) return 15;
  if (safeZoom >= 4) return 30;
  if (safeZoom >= 1.8) return 60;
  if (safeZoom >= 0.9) return 120;
  if (safeZoom >= 0.35) return 300;
  return 600;
}

export function formatTimelineRulerTime(seconds: number): string {
  const totalSec = Math.max(0, Math.round(seconds));
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return hh > 0 ? `${hh}:${pad2(mm)}:${pad2(ss)}` : `${pad2(mm)}:${pad2(ss)}`;
}

export interface TimelineZoomAnchor {
  anchorFrame: number;
  viewportOffsetX: number;
  source: 'cursor' | 'playhead';
}

export function computeCursorZoomAnchor(
  scrollLeftPx: number,
  viewportWidthPx: number,
  cursorOffsetXPx: number,
  pxPerFrame: number,
): TimelineZoomAnchor {
  const safeWidth = Math.max(1, viewportWidthPx);
  const safePxPerFrame = Math.max(1e-6, pxPerFrame);
  const clampedOffsetX = Math.max(0, Math.min(safeWidth, cursorOffsetXPx));
  const anchorFrame = Math.max(0, (Math.max(0, scrollLeftPx) + clampedOffsetX) / safePxPerFrame);
  return {
    anchorFrame,
    viewportOffsetX: clampedOffsetX,
    source: 'cursor',
  };
}

export function computePlayheadZoomAnchor(
  playheadFrame: number,
  scrollLeftPx: number,
  viewportWidthPx: number,
  pxPerFrame: number,
): TimelineZoomAnchor {
  const safeWidth = Math.max(1, viewportWidthPx);
  const safePxPerFrame = Math.max(1e-6, pxPerFrame);
  const safeFrame = Math.max(0, playheadFrame);
  const safeScrollLeft = Math.max(0, scrollLeftPx);
  const currentOffsetX = safeFrame * safePxPerFrame - safeScrollLeft;
  const isVisible = currentOffsetX >= 0 && currentOffsetX <= safeWidth;
  return {
    anchorFrame: safeFrame,
    viewportOffsetX: isVisible ? currentOffsetX : safeWidth * 0.5,
    source: 'playhead',
  };
}

export function computeAnchoredScrollLeft(
  anchor: TimelineZoomAnchor,
  nextPxPerFrame: number,
  maxScrollLeftPx?: number,
): number {
  const safeNextPxPerFrame = Math.max(1e-6, nextPxPerFrame);
  const raw = anchor.anchorFrame * safeNextPxPerFrame - anchor.viewportOffsetX;
  const clampedLow = Math.max(0, raw);
  if (typeof maxScrollLeftPx === 'number' && Number.isFinite(maxScrollLeftPx)) {
    return Math.min(Math.max(0, maxScrollLeftPx), clampedLow);
  }
  return clampedLow;
}

export function computeTimelineBlockWidthPx(
  leftPx: number,
  rawWidthPx: number,
  nextLeftPx?: number,
  minIsolatedWidthPx = 2,
): number {
  const safeRaw = Number.isFinite(rawWidthPx) ? Math.max(0, rawWidthPx) : 0;
  const safeMin = Math.max(0, minIsolatedWidthPx);
  const desired = Math.max(safeMin, safeRaw);
  if (
    typeof nextLeftPx === 'number' &&
    Number.isFinite(nextLeftPx) &&
    nextLeftPx >= leftPx + safeRaw - 1e-6
  ) {
    const maxAvailable = Math.max(0, nextLeftPx - leftPx);
    return Math.max(safeRaw, Math.min(desired, maxAvailable));
  }
  return desired;
}

export function insertFrameIntoSortedTargets(
  sortedTargets: readonly number[],
  frame: number,
): number[] {
  const safeFrame = Math.max(0, Math.round(frame));
  let lo = 0;
  let hi = sortedTargets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedTargets[mid]! < safeFrame) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (sortedTargets[lo] === safeFrame) {
    return sortedTargets as number[];
  }
  const copy = sortedTargets.slice();
  copy.splice(lo, 0, safeFrame);
  return copy;
}

export interface AdjacentSeamPair<T extends { id: string; start: number; end: number; dur: number }> {
  key: string;
  left: T;
  right: T;
  cutFrame: number;
}

export function findAdjacentSeamPairs<T extends { id: string; start: number; end: number; dur: number }>(
  entries: readonly T[],
  maxGapFrames = 1,
): AdjacentSeamPair<T>[] {
  if (entries.length < 2) return [];
  const sorted = [...entries].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const pairs: AdjacentSeamPair<T>[] = [];
  for (let i = 0; i + 1 < sorted.length; i += 1) {
    const left = sorted[i]!;
    const right = sorted[i + 1]!;
    if (left.id === right.id) continue;
    if (Math.abs(right.start - left.end) <= maxGapFrames) {
      pairs.push({
        key: `${left.id}:${right.id}`,
        left,
        right,
        cutFrame: left.end,
      });
    }
  }
  return pairs;
}

export interface SeamRollResult {
  delta: number;
  minDelta: number;
  maxDelta: number;
  clamped: boolean;
  cutFrame: number;
  leftStartFrame: number;
  leftDurationInFrames: number;
  rightStartFrame: number;
  rightDurationInFrames: number;
  rightSrcInFrame?: number;
}

const FINITE_MEDIA_KINDS = new Set<string>(['video', 'audio', 'gif', 'sequence']);

export function computeSeamRollResult(
  leftItem: TimelineItem,
  rightItem: TimelineItem,
  rawDeltaFrames: number,
  opts?: { leftSourceDurationInFrames?: number },
): SeamRollResult {
  const origCutFrame = leftItem.startFrame + leftItem.durationInFrames;
  const origRightEnd = rightItem.startFrame + rightItem.durationInFrames;
  const roundedRaw = Math.round(rawDeltaFrames);

  let minDelta = Math.max(-(leftItem.durationInFrames - 1), -origCutFrame);
  let maxDelta = origRightEnd - origCutFrame - 1;

  const isLeftFinite = FINITE_MEDIA_KINDS.has(leftItem.kind);
  const leftRate = Math.max(0.01, leftItem.playbackRate ?? 1);
  const leftSrcIn = Math.max(0, leftItem.srcInFrame ?? 0);
  const leftRawSrcDur = leftItem.sourceDurationInFrames ?? opts?.leftSourceDurationInFrames;
  if (
    isLeftFinite &&
    typeof leftRawSrcDur === 'number' &&
    Number.isFinite(leftRawSrcDur) &&
    leftRawSrcDur > 0
  ) {
    const maxLeftDur = Math.max(
      leftItem.durationInFrames,
      Math.max(1, Math.floor(Math.max(1, leftRawSrcDur - leftSrcIn) / leftRate)),
    );
    maxDelta = Math.min(maxDelta, maxLeftDur - leftItem.durationInFrames);
  }

  const isRightFinite = FINITE_MEDIA_KINDS.has(rightItem.kind);
  const rightRate = Math.max(0.01, rightItem.playbackRate ?? 1);
  const rightSrcIn = Math.max(0, rightItem.srcInFrame ?? 0);
  if (isRightFinite) {
    const minRightShift = -Math.floor(rightSrcIn / rightRate);
    const minDeltaByRight = rightItem.startFrame + minRightShift - origCutFrame;
    minDelta = Math.max(minDelta, minDeltaByRight);
  }

  const appliedDelta =
    minDelta > maxDelta ? 0 : Math.max(minDelta, Math.min(maxDelta, roundedRaw));
  const cutFrame = origCutFrame + appliedDelta;
  const leftDurationInFrames = Math.max(1, cutFrame - leftItem.startFrame);
  const rightStartFrame = cutFrame;
  const rightDurationInFrames = Math.max(1, origRightEnd - cutFrame);
  const rightLeftDelta = rightStartFrame - rightItem.startFrame;
  const rightSrcInFrame = isRightFinite
    ? Math.max(0, Math.round((rightItem.srcInFrame ?? 0) + rightLeftDelta * rightRate))
    : undefined;

  return {
    delta: appliedDelta,
    minDelta,
    maxDelta,
    clamped: appliedDelta !== roundedRaw,
    cutFrame,
    leftStartFrame: leftItem.startFrame,
    leftDurationInFrames,
    rightStartFrame,
    rightDurationInFrames,
    ...(typeof rightSrcInFrame === 'number' ? { rightSrcInFrame } : {}),
  };
}

export interface CaptionSeamRollResult {
  cutMs: number;
  leftEndMs: number;
  rightStartMs: number;
  clamped: boolean;
}

export function computeCaptionSeamRollResult(
  leftCue: Pick<EditableCaptionCue, 'startMs' | 'endMs'>,
  rightCue: Pick<EditableCaptionCue, 'startMs' | 'endMs'>,
  rawDeltaMs: number,
  minCueMs: number,
): CaptionSeamRollResult {
  const origCutMs = leftCue.endMs;
  const minCut = leftCue.startMs + minCueMs;
  const maxCut = rightCue.endMs - minCueMs;
  const desired = Math.round(origCutMs + rawDeltaMs);
  const cutMs = minCut <= maxCut ? Math.max(minCut, Math.min(maxCut, desired)) : origCutMs;
  return {
    cutMs,
    leftEndMs: cutMs,
    rightStartMs: cutMs,
    clamped: cutMs !== desired,
  };
}

export interface DirectionalSelectionOptions {
  direction: 'left' | 'right';
  pivotFrame: number;
  /** When set (Shift+click), restrict selection to this single track only. */
  singleTrackId?: TrackId | null;
  /** Optional clicked clip ID; always included if its track is eligible & unlocked. */
  clickedItemId?: string | null;
}

export function collectDirectionalSelectionIds(
  timeline: Pick<TimelineDoc, 'trackOrder' | 'tracks' | 'itemOrderByTrack' | 'items'>,
  opts: DirectionalSelectionOptions,
): string[] {
  const { direction, pivotFrame, singleTrackId, clickedItemId } = opts;
  const eligibleTracks: TrackId[] = singleTrackId
    ? timeline.tracks[singleTrackId] && timeline.tracks[singleTrackId]?.locked !== true
      ? [singleTrackId]
      : []
    : timeline.trackOrder.filter((tid) => timeline.tracks[tid]?.locked !== true);

  if (eligibleTracks.length === 0) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  for (const tid of eligibleTracks) {
    const ids = timeline.itemOrderByTrack[tid] ?? [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      const it = timeline.items[id];
      if (!it) continue;
      const start = it.startFrame;
      const end = it.startFrame + Math.max(1, it.durationInFrames);
      const matched =
        (clickedItemId != null && it.id === clickedItemId) ||
        (direction === 'right' ? start >= pivotFrame : end <= pivotFrame);
      if (matched) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}
