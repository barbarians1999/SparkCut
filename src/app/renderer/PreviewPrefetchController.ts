import type { FramePlan, PlannedLayer } from '../../core/contracts';
import type { ProjectDoc, TimelineDoc } from '../../core/types';
import type { DecodeFrameRequestOptions } from './RendererVideoPool';

export interface PrefetchVideoPool {
  prefetch(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
    opts?: DecodeFrameRequestOptions,
  ): Promise<void> | void;
  hasCachedFrame?(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    preferredFormat?: 'rgba' | 'nv12',
    opts?: DecodeFrameRequestOptions,
  ): boolean;
}

export interface PreviewPrefetchControllerOptions {
  videoPool: PrefetchVideoPool;
  maxConcurrent?: number;
  pausedSettleDelayMs?: number;
  playbackLookaheadFrames?: number;
  cutBoundaryLookaheadSec?: number;
  /** Optional zero-copy live video pre-warmer invoked for active, lookahead, and cut-boundary video targets. */
  onPrewarmTarget?: (target: PrefetchTarget) => void;
  /** Return false to skip FFmpeg decode-frame prefetch when zero-copy live video already serves this target. */
  shouldPrefetchDecode?: (target: PrefetchTarget) => boolean;
}

export interface PrefetchTarget {
  itemId?: string;
  assetId: string;
  srcPath: string;
  sourceFrame: number;
  fps: number;
  timelineFrame: number;
  strideHint?: number;
  fromTransition?: boolean;
  playbackRate?: number;
}

export interface PreviewPrefetchStats {
  activeCount: number;
  queuedCount: number;
  peakConcurrent: number;
  scheduledCount: number;
  cancelledCount: number;
}

/**
 * Compute timeline-frame stride for shuttle playback so high-speed playback
 * (2x/4x/8x, forward or reverse) updates on a steady ~30fps display cadence
 * with predictable, prefetch-aligned frame indices.
 */
export function computeShuttleFrameStride(fps: number, speed: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const absSpeed = Number.isFinite(speed) ? Math.abs(speed) : 1;
  if (absSpeed <= 1.05) return 1;
  const targetDisplayFps = Math.min(safeFps, 30);
  return Math.max(1, Math.round((absSpeed * safeFps) / targetDisplayFps));
}

export function quantizeShuttleFrame(
  rawFrame: number,
  speed: number,
  fps: number,
  maxFrame: number,
): number {
  const clampedMax = Math.max(0, Math.floor(maxFrame));
  if (rawFrame <= 0) return 0;
  if (rawFrame >= clampedMax) return clampedMax;
  const stride = computeShuttleFrameStride(fps, speed);
  if (stride <= 1) return Math.round(rawFrame);
  if (speed > 0) {
    return Math.min(clampedMax, Math.floor(rawFrame / stride) * stride);
  }
  return Math.max(0, Math.ceil(rawFrame / stride) * stride);
}

function collectLayerRecursive(
  layer: PlannedLayer,
  fps: number,
  timelineFrame: number,
  seen: Set<string>,
  out: PrefetchTarget[],
  fromTransition = false,
): void {
  if ((layer.kind === 'video' || layer.kind === 'gif') && layer.src) {
    const assetId = layer.sourceAssetId ?? layer.itemId;
    const sourceFrame = Math.max(0, Math.floor(layer.sourceFrame ?? 0));
    const key = `${assetId}::${layer.src}::${sourceFrame}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        itemId: layer.itemId,
        assetId,
        srcPath: layer.src,
        sourceFrame,
        fps,
        timelineFrame,
        ...(fromTransition ? { fromTransition: true } : {}),
      });
    }
  }
  const childPlan = layer.props?.sequenceChildPlan as FramePlan | undefined;
  if (childPlan && Array.isArray(childPlan.layers)) {
    collectTargetsFromPlan(childPlan, timelineFrame, seen, out, fromTransition);
  }
}

function collectTargetsFromPlan(
  plan: FramePlan,
  timelineFrame: number,
  seen: Set<string>,
  out: PrefetchTarget[],
  fromTransition = false,
): void {
  const fps = Math.max(1, plan.fps || 30);
  for (const layer of plan.layers) {
    collectLayerRecursive(layer, fps, timelineFrame, seen, out, fromTransition);
  }
  for (const tr of plan.transitions) {
    collectLayerRecursive(tr.outgoingLayer, fps, timelineFrame, seen, out, true);
    collectLayerRecursive(tr.incomingLayer, fps, timelineFrame, seen, out, true);
  }
}

interface CachedVideoIndex {
  transitionsRef: TimelineDoc['transitions'];
  tracksRef: TimelineDoc['tracks'];
  sortedFrames: number[];
  visualItems: Array<{
    item: TimelineDoc['items'][string];
    endFrame: number;
  }>;
  transitions: Array<{
    outgoing: TimelineDoc['items'][string];
    incoming: TimelineDoc['items'][string];
    winStart: number;
    winEnd: number;
  }>;
}

const videoIndexCache = new WeakMap<TimelineDoc['items'], CachedVideoIndex>();

function getVideoTimelineIndex(timeline: TimelineDoc): CachedVideoIndex {
  const cached = videoIndexCache.get(timeline.items);
  if (
    cached &&
    cached.transitionsRef === timeline.transitions &&
    cached.tracksRef === timeline.tracks
  ) {
    return cached;
  }

  const frames = new Set<number>();
  const visualItems: CachedVideoIndex['visualItems'] = [];
  const transitions: CachedVideoIndex['transitions'] = [];

  for (const item of Object.values(timeline.items)) {
    if (!item) continue;
    if (item.disabled === true || item.pictureDisabled === true) continue;
    if (item.kind !== 'video' && item.kind !== 'gif' && item.kind !== 'sequence') continue;
    const track = timeline.tracks[item.track];
    if (track?.hidden || track?.kind === 'audio' || track?.kind === 'caption') continue;
    frames.add(item.startFrame);
    visualItems.push({ item, endFrame: item.startFrame + item.durationInFrames });
  }
  visualItems.sort((a, b) => a.item.startFrame - b.item.startFrame);

  for (const tr of Object.values(timeline.transitions)) {
    if (!tr || tr.enabled === false || tr.type === 'audio-cross-fade') continue;
    const outgoing = timeline.items[tr.outgoingItemId];
    const incoming = timeline.items[tr.incomingItemId];
    if (!outgoing || !incoming) continue;
    if (outgoing.disabled || incoming.disabled || outgoing.pictureDisabled || incoming.pictureDisabled) continue;
    if (timeline.tracks[outgoing.track]?.hidden || timeline.tracks[incoming.track]?.hidden) continue;
    if (outgoing.track !== incoming.track) continue;
    if (outgoing.kind === 'audio' || incoming.kind === 'audio') continue;
    if (Math.abs(outgoing.startFrame + outgoing.durationInFrames - incoming.startFrame) > 2) continue;
    const L = Math.max(1, Math.floor(tr.durationInFrames));
    const half = Math.floor(L / 2);
    const winStart = incoming.startFrame - half;
    const winEnd = winStart + L;
    transitions.push({ outgoing, incoming, winStart, winEnd });
    frames.add(winStart);
    frames.add(incoming.startFrame);
    if (L > 2) {
      frames.add(winStart + 1);
    }
  }

  const index: CachedVideoIndex = {
    transitionsRef: timeline.transitions,
    tracksRef: timeline.tracks,
    sortedFrames: Array.from(frames).sort((a, b) => a - b),
    visualItems,
    transitions,
  };
  videoIndexCache.set(timeline.items, index);
  return index;
}

function getSortedCutBoundaryFrames(timeline: TimelineDoc): number[] {
  return getVideoTimelineIndex(timeline).sortedFrames;
}

function pushFastVideoItemTarget(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  item: TimelineDoc['items'][string],
  frame: number,
  timelineFrame: number,
  fromTransition: boolean,
  visited: Set<string>,
  seen: Set<string>,
  out: PrefetchTarget[],
  depth = 0,
  parentRate = 1,
): void {
  if (depth > 16) return;
  if (item.kind === 'sequence') {
    if (!item.timelineId || visited.has(item.timelineId)) return;
    const childTl = doc.timelines[item.timelineId];
    if (!childTl) return;
    const rawLocal = frame - item.startFrame + (item.frameOffset ?? 0);
    const clampedLocal = Math.max(0, Math.min(Math.max(0, item.durationInFrames - 1), rawLocal));
    const rate = Math.max(0.01, item.playbackRate ?? 1);
    const ratio = childTl.fps / Math.max(1, timeline.fps);
    const childFrame = Math.max(0, Math.floor(((item.srcInFrame ?? 0) + clampedLocal * rate) * ratio));
    visited.add(item.timelineId);
    try {
      collectVideoTargetsFast(
        doc,
        childTl.id,
        childFrame,
        timelineFrame,
        seen,
        out,
        fromTransition,
        visited,
        depth + 1,
        Math.max(0.05, Math.min(16, parentRate * rate)),
      );
    } finally {
      visited.delete(item.timelineId);
    }
    return;
  }
  if (item.kind !== 'video' && item.kind !== 'gif') return;
  const asset =
    item.sourceAssetId && doc.media[item.sourceAssetId]
      ? doc.media[item.sourceAssetId]
      : undefined;
  const srcPath = item.src ?? asset?.src;
  if (!srcPath) return;
  const assetId = item.sourceAssetId ?? asset?.id ?? item.id;
  const rawLocal = frame - item.startFrame + (item.frameOffset ?? 0);
  const clampedLocal = Math.max(0, Math.min(Math.max(0, item.durationInFrames - 1), rawLocal));
  const rate = Math.max(0.01, item.playbackRate ?? 1);
  const rawSourceFrame = Math.floor((item.srcInFrame ?? 0) + Math.max(0, item.posterizeFps ? clampedLocal : rawLocal) * rate);
  const maxSrcFrames = item.sourceDurationInFrames ?? asset?.durationInFrames;
  const sourceFrame =
    maxSrcFrames && maxSrcFrames > 0
      ? Math.min(maxSrcFrames - 1, Math.max(0, rawSourceFrame))
      : Math.max(0, rawSourceFrame);
  const key = `${assetId}::${srcPath}::${sourceFrame}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({
    itemId: item.id,
    assetId,
    srcPath,
    sourceFrame,
    fps: Math.max(1, timeline.fps || 30),
    timelineFrame,
    playbackRate: Math.max(0.05, Math.min(16, parentRate * rate)),
    ...(fromTransition ? { fromTransition: true } : {}),
  });
}

function collectVideoTargetsFast(
  doc: ProjectDoc,
  timelineId: string,
  frame: number,
  timelineFrame: number,
  seen: Set<string>,
  out: PrefetchTarget[],
  fromTransition = false,
  visited = new Set<string>(),
  depth = 0,
  parentRate = 1,
): void {
  const tl = doc.timelines[timelineId];
  if (!tl) return;
  const idx = getVideoTimelineIndex(tl);
  const consumed = new Set<string>();
  for (const tr of idx.transitions) {
    if (frame >= tr.winStart && frame < tr.winEnd) {
      consumed.add(tr.outgoing.id);
      consumed.add(tr.incoming.id);
      pushFastVideoItemTarget(doc, tl, tr.outgoing, frame, timelineFrame, true, visited, seen, out, depth, parentRate);
      pushFastVideoItemTarget(doc, tl, tr.incoming, frame, timelineFrame, true, visited, seen, out, depth, parentRate);
    }
  }
  for (const entry of idx.visualItems) {
    const it = entry.item;
    if (it.startFrame > frame) break;
    if (frame >= entry.endFrame || consumed.has(it.id)) continue;
    pushFastVideoItemTarget(doc, tl, it, frame, timelineFrame, fromTransition, visited, seen, out, depth, parentRate);
  }
}

function collectUpcomingCutBoundaryFrames(
  timeline: TimelineDoc,
  currentFrame: number,
  fps: number,
  lookaheadSec: number,
): number[] {
  const horizonFrames = Math.max(1, Math.ceil(lookaheadSec * Math.max(1, fps)));
  const maxFrame = currentFrame + horizonFrames;
  const sorted = getSortedCutBoundaryFrames(timeline);
  if (sorted.length === 0) return [];

  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! <= currentFrame) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const out: number[] = [];
  for (let i = lo; i < sorted.length; i += 1) {
    const f = sorted[i]!;
    if (f > maxFrame) break;
    out.push(f);
  }
  return out;
}

export class PreviewPrefetchController {
  private readonly videoPool: PrefetchVideoPool;
  private readonly maxConcurrent: number;
  private readonly pausedSettleDelayMs: number;
  private readonly playbackLookaheadFrames: number;
  private readonly cutBoundaryLookaheadSec: number;
  private readonly onPrewarmTarget?: (target: PrefetchTarget) => void;
  private readonly shouldPrefetchDecode?: (target: PrefetchTarget) => boolean;

  private generation = 0;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
  private queue: PrefetchTarget[] = [];
  private readonly inFlightControllers = new Map<string, AbortController>();
  private readonly inFlightStreamControllers = new Map<string, AbortController>();
  private activeCount = 0;
  private peakConcurrent = 0;
  private scheduledCount = 0;
  private cancelledCount = 0;
  private lastTimelineId: string | null = null;
  private lastPlaybackFrame = -1;
  private lastPlaybackDir: 1 | -1 = 1;
  private disposed = false;

  constructor(options: PreviewPrefetchControllerOptions) {
    this.videoPool = options.videoPool;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 4);
    this.pausedSettleDelayMs = Math.max(0, options.pausedSettleDelayMs ?? 60);
    this.playbackLookaheadFrames = Math.max(1, options.playbackLookaheadFrames ?? 4);
    this.cutBoundaryLookaheadSec = Math.max(0, options.cutBoundaryLookaheadSec ?? 1.5);
    this.onPrewarmTarget = options.onPrewarmTarget;
    this.shouldPrefetchDecode = options.shouldPrefetchDecode;
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private ensureAbortController(): AbortController {
    if (!this.abortController || this.abortController.signal.aborted) {
      this.abortController = new AbortController();
    }
    return this.abortController;
  }

  private hasLiveInFlight(key: string): boolean {
    const ctrl = this.inFlightControllers.get(key);
    return Boolean(ctrl && !ctrl.signal.aborted);
  }

  cancelPending(): void {
    this.generation += 1;
    this.clearSettleTimer();
    const dropped = this.queue.length;
    this.queue = [];
    if (this.abortController && !this.abortController.signal.aborted) {
      this.abortController.abort();
      this.cancelledCount += this.activeCount + dropped;
    } else if (dropped > 0) {
      this.cancelledCount += dropped;
    }
    for (const [key, ctrl] of this.inFlightControllers.entries()) {
      if (ctrl.signal.aborted) {
        this.inFlightControllers.delete(key);
      }
    }
    for (const [sKey, ctrl] of this.inFlightStreamControllers.entries()) {
      if (ctrl.signal.aborted) {
        this.inFlightStreamControllers.delete(sKey);
      }
    }
    this.abortController = null;
    this.lastPlaybackFrame = -1;
  }

  onSeek(): void {
    this.cancelPending();
  }

  onPause(): void {
    this.cancelPending();
  }

  onTimelineChanged(): void {
    this.lastTimelineId = null;
    this.cancelPending();
  }

  onPausedFrame(doc: ProjectDoc, timelineId: string, playheadFrame: number): void {
    if (this.disposed) return;
    this.cancelPending();
    this.lastTimelineId = timelineId;
    const safeFrame = Math.max(0, Math.floor(playheadFrame));
    const gen = this.generation;

    const executeSettle = () => {
      this.settleTimer = null;
      if (this.disposed || this.generation !== gen) return;
      const tl = doc.timelines[timelineId];
      if (!tl) return;
      const targets: PrefetchTarget[] = [];
      const seen = new Set<string>();
      const activeClipStreams = new Set<string>();
      const activeRawStreams = new Set<string>();
      for (let offset = 0; offset <= 2; offset += 1) {
        const f = safeFrame + offset;
        const stepTargets: PrefetchTarget[] = [];
        collectVideoTargetsFast(doc, timelineId, f, f, new Set<string>(), stepTargets);
        for (const st of stepTargets) {
          activeClipStreams.add(this.clipStreamKey(st));
          activeRawStreams.add(this.rawStreamKey(st));
          if (offset === 0 && this.onPrewarmTarget) {
            this.onPrewarmTarget(st);
          }
          const key = this.targetKey(st);
          if (!seen.has(key)) {
            seen.add(key);
            targets.push(st);
          }
        }
      }
      const fps = Math.max(1, tl.fps || 30);
      const boundaryFrames = collectUpcomingCutBoundaryFrames(
        tl,
        safeFrame,
        fps,
        this.cutBoundaryLookaheadSec,
      );
      for (const bf of boundaryFrames) {
        const boundaryTargets: PrefetchTarget[] = [];
        collectVideoTargetsFast(doc, timelineId, bf, bf, new Set<string>(), boundaryTargets);
        for (const bt of boundaryTargets) {
          if (activeClipStreams.has(this.clipStreamKey(bt))) continue;
          if (activeRawStreams.has(this.rawStreamKey(bt)) && !bt.fromTransition) continue;
          if (this.onPrewarmTarget) {
            this.onPrewarmTarget(bt);
          }
          const key = this.targetKey(bt);
          if (!seen.has(key)) {
            seen.add(key);
            targets.push(bt);
          }
        }
      }
      this.replaceQueueAndPump(targets);
    };

    if (this.pausedSettleDelayMs === 0) {
      executeSettle();
      return;
    }
    this.settleTimer = setTimeout(executeSettle, this.pausedSettleDelayMs);
  }

  onPlaybackFrameRendered(
    doc: ProjectDoc,
    timelineId: string,
    renderedFrame: number,
    playbackSpeed = 1,
    currentPlan?: FramePlan,
  ): void {
    this.schedulePlaybackLookahead(doc, timelineId, renderedFrame, playbackSpeed, false, currentPlan);
  }

  /**
   * Re-arm lookahead immediately after a coalesced render dispatches its own video fetch:
   * queues the in-flight frame first so per-stream serialization joins its existing HTTP
   * promise (zero duplicate fetch, zero out-of-order pipe race) and starts the next stride
   * frame the moment the active fetch resolves — preventing prefetch starvation under load.
   */
  onPlaybackFrameInFlight(
    doc: ProjectDoc,
    timelineId: string,
    inFlightFrame: number,
    playbackSpeed = 1,
    currentPlan?: FramePlan,
  ): void {
    this.schedulePlaybackLookahead(doc, timelineId, inFlightFrame, playbackSpeed, true, currentPlan);
  }

  private schedulePlaybackLookahead(
    doc: ProjectDoc,
    timelineId: string,
    anchorFrame: number,
    playbackSpeed: number,
    includeAnchor: boolean,
    currentPlan?: FramePlan,
  ): void {
    if (this.disposed) return;
    const safeFrame = Math.max(0, Math.floor(anchorFrame));
    const tl = doc.timelines[timelineId];
    if (!tl) return;

    const fps = Math.max(1, tl.fps || 30);
    const dir: 1 | -1 = playbackSpeed < 0 ? -1 : 1;
    const absSpeed =
      Number.isFinite(playbackSpeed) && playbackSpeed !== 0 ? Math.max(1, Math.abs(playbackSpeed)) : 1;
    const stride = computeShuttleFrameStride(fps, playbackSpeed);
    const signedDelta = (safeFrame - this.lastPlaybackFrame) * dir;
    const maxContinuousJump = Math.max(
      Math.round(fps),
      this.playbackLookaheadFrames + 3,
      stride * (this.playbackLookaheadFrames + 6),
    );

    const jumpedOrSwitched =
      this.lastTimelineId !== timelineId ||
      (this.lastPlaybackFrame >= 0 &&
        (this.lastPlaybackDir !== dir ||
          signedDelta < 0 ||
          signedDelta > maxContinuousJump));

    if (jumpedOrSwitched) {
      this.cancelPending();
    } else {
      this.clearSettleTimer();
    }

    this.lastTimelineId = timelineId;
    this.lastPlaybackFrame = safeFrame;
    this.lastPlaybackDir = dir;

    const targets: PrefetchTarget[] = [];
    const seen = new Set<string>();
    const anchorClipStreams = new Set<string>();
    const activeClipStreams = new Set<string>();
    const activeRawStreams = new Set<string>();
    const prevSourceFrameByStream = new Map<string, number>();

    // Track streams active on the current anchor frame so cut-boundary lookahead
    // never hijacks an in-use sequential FFmpeg decoder pipe on the same clip/file,
    // and live video prewarm never seeks an actively playing <video> element forward.
    const currentTargets: PrefetchTarget[] = [];
    if (currentPlan) {
      collectTargetsFromPlan(currentPlan, safeFrame, new Set<string>(), currentTargets);
    } else {
      collectVideoTargetsFast(doc, timelineId, safeFrame, safeFrame, new Set<string>(), currentTargets);
    }
    for (const ct of currentTargets) {
      const cKey = this.clipStreamKey(ct);
      anchorClipStreams.add(cKey);
      activeClipStreams.add(cKey);
      activeRawStreams.add(this.rawStreamKey(ct));
      prevSourceFrameByStream.set(cKey, ct.sourceFrame);
      if (includeAnchor) {
        const key = this.targetKey(ct);
        if (!seen.has(key)) {
          seen.add(key);
          targets.push(ct);
        }
      }
    }

    // 1. Immediate playback lookahead aligned to the shuttle stride grid:
    //    at 1x -> [f+1, f+2, f+3, ...]; at 2x/4x/8x -> [grid+stride, grid+2*stride, ...].
    //    Reverse playback uses slightly deeper lookahead (>=5) so prefetch crosses reverse
    //    batch boundaries early while the current batch is still hitting RAM cache.
    const effectiveLookahead = dir < 0 ? Math.max(this.playbackLookaheadFrames, 5) : this.playbackLookaheadFrames;
    const prewarmedClips = new Set<string>(anchorClipStreams);
    const baseGrid =
      stride <= 1
        ? safeFrame
        : dir > 0
          ? Math.floor(safeFrame / stride) * stride
          : Math.ceil(safeFrame / stride) * stride;
    for (let offset = 1; offset <= effectiveLookahead; offset += 1) {
      const f = baseGrid + dir * offset * stride;
      if (f < 0) break;
      const stepTargets: PrefetchTarget[] = [];
      collectVideoTargetsFast(doc, timelineId, f, f, new Set<string>(), stepTargets);
      for (const st of stepTargets) {
        const cKey = this.clipStreamKey(st);
        const prevSrc = prevSourceFrameByStream.get(cKey);
        const inferredStep = prevSrc !== undefined ? Math.abs(st.sourceFrame - prevSrc) : stride;
        const targetStride = inferredStep >= 2 && inferredStep <= 16 ? inferredStep : stride;
        prevSourceFrameByStream.set(cKey, st.sourceFrame);
        activeClipStreams.add(cKey);
        activeRawStreams.add(this.rawStreamKey(st));
        if (dir > 0 && this.onPrewarmTarget && !prewarmedClips.has(cKey)) {
          prewarmedClips.add(cKey);
          this.onPrewarmTarget(st);
        }
        const key = this.targetKey(st);
        if (!seen.has(key)) {
          seen.add(key);
          targets.push(targetStride > 1 ? { ...st, strideHint: targetStride } : st);
        }
      }
    }

    // Backfill strideHint onto anchor targets if includeAnchor was set and a stride > 1 was observed.
    if (includeAnchor && stride > 1) {
      for (const t of targets) {
        if (t.timelineFrame === safeFrame && !t.strideHint) {
          t.strideHint = stride;
        }
      }
    }

    // 2. Upcoming clip/transition entry frames within scaled cutBoundaryLookaheadSec (forward only).
    //    Non-transition hard cuts on the same source file are skipped so they don't hijack the active
    //    sequential pipe during shuttle playback. Visual transitions are allowed because VideoDecodePool
    //    maintains a second cursor slot for overlapping clips.
    if (dir > 0) {
      const boundaryFrames = collectUpcomingCutBoundaryFrames(
        tl,
        safeFrame,
        fps,
        this.cutBoundaryLookaheadSec * absSpeed,
      );
      for (const bf of boundaryFrames) {
        const alignedBf = stride > 1 ? Math.ceil(bf / stride) * stride : bf;
        const boundaryTargets: PrefetchTarget[] = [];
        collectVideoTargetsFast(doc, timelineId, alignedBf, alignedBf, new Set<string>(), boundaryTargets);
        for (const bt of boundaryTargets) {
          const cKey = this.clipStreamKey(bt);
          if (anchorClipStreams.has(cKey)) continue;
          if (this.onPrewarmTarget && !prewarmedClips.has(cKey)) {
            prewarmedClips.add(cKey);
            this.onPrewarmTarget(bt);
          }
          if (activeClipStreams.has(cKey)) continue;
          if (activeRawStreams.has(this.rawStreamKey(bt)) && !bt.fromTransition) continue;
          const key = this.targetKey(bt);
          if (!seen.has(key)) {
            seen.add(key);
            targets.push(stride > 1 ? { ...bt, strideHint: stride } : bt);
          }
        }
      }
    }

    this.replaceQueueAndPump(targets);
  }

  private targetKey(t: PrefetchTarget): string {
    return `${t.assetId}::${t.srcPath}::${t.sourceFrame}`;
  }

  private rawStreamKey(t: PrefetchTarget): string {
    return `${t.assetId}::${t.srcPath}`;
  }

  private clipStreamKey(t: PrefetchTarget): string {
    return `${t.itemId ?? ''}::${t.assetId}::${t.srcPath}`;
  }

  private hasLiveStreamInFlight(sKey: string): boolean {
    const ctrl = this.inFlightStreamControllers.get(sKey);
    return Boolean(ctrl && !ctrl.signal.aborted);
  }

  private isAlreadyCached(t: PrefetchTarget): boolean {
    return Boolean(
      this.videoPool.hasCachedFrame?.(t.assetId, t.srcPath, t.sourceFrame, 'nv12', {
        acceptNv12: true,
      }),
    );
  }

  private replaceQueueAndPump(targets: PrefetchTarget[]): void {
    if (this.disposed) return;
    this.queue = targets.filter((t) => {
      if (this.shouldPrefetchDecode && !this.shouldPrefetchDecode(t)) return false;
      const key = this.targetKey(t);
      if (this.hasLiveInFlight(key)) return false;
      if (this.isAlreadyCached(t)) return false;
      return true;
    });
    this.pumpQueue();
  }

  private pumpQueue(): void {
    while (!this.disposed && this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      // At most 1 in-flight prefetch per clip stream (itemId::assetId::srcPath) so two HTTP requests
      // for the same clip's sequential FFmpeg decoder pipe never overtake each other, while distinct
      // clips (including overlapping clips sharing a source file in a transition) run in parallel.
      const nextIdx = this.queue.findIndex((t) => !this.hasLiveStreamInFlight(this.clipStreamKey(t)));
      if (nextIdx < 0) break;
      const task = this.queue.splice(nextIdx, 1)[0]!;
      const key = this.targetKey(task);
      const sKey = this.clipStreamKey(task);
      if (this.hasLiveInFlight(key) || this.isAlreadyCached(task)) {
        continue;
      }
      const controller = this.ensureAbortController();
      this.inFlightControllers.set(key, controller);
      this.inFlightStreamControllers.set(sKey, controller);
      this.activeCount += 1;
      this.scheduledCount += 1;
      if (this.activeCount > this.peakConcurrent) {
        this.peakConcurrent = this.activeCount;
      }
      Promise.resolve(
        this.videoPool.prefetch(task.assetId, task.srcPath, task.sourceFrame, task.fps, {
          acceptNv12: true,
          signal: controller.signal,
          ...(task.strideHint && task.strideHint > 1 ? { strideHint: task.strideHint } : {}),
        }),
      )
        .catch(() => {})
        .finally(() => {
          if (this.inFlightControllers.get(key) === controller) {
            this.inFlightControllers.delete(key);
          }
          if (this.inFlightStreamControllers.get(sKey) === controller) {
            this.inFlightStreamControllers.delete(sKey);
          }
          this.activeCount = Math.max(0, this.activeCount - 1);
          if (!this.disposed) {
            this.pumpQueue();
          }
        });
    }
  }

  getStats(): PreviewPrefetchStats {
    return {
      activeCount: this.activeCount,
      queuedCount: this.queue.length,
      peakConcurrent: this.peakConcurrent,
      scheduledCount: this.scheduledCount,
      cancelledCount: this.cancelledCount,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.cancelPending();
    this.inFlightControllers.clear();
    this.inFlightStreamControllers.clear();
  }
}
