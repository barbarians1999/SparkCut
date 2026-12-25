import type { FramePlan, PlannedLayer } from '../../core/contracts';
import type { ProjectDoc, TimelineDoc } from '../../core/types';
import { planFrame } from '../../renderer/planFrame';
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
}

export interface PrefetchTarget {
  assetId: string;
  srcPath: string;
  sourceFrame: number;
  fps: number;
  timelineFrame: number;
  strideHint?: number;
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
): void {
  if ((layer.kind === 'video' || layer.kind === 'gif') && layer.src) {
    const assetId = layer.sourceAssetId ?? layer.itemId;
    const sourceFrame = Math.max(0, Math.floor(layer.sourceFrame ?? 0));
    const key = `${assetId}::${layer.src}::${sourceFrame}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        assetId,
        srcPath: layer.src,
        sourceFrame,
        fps,
        timelineFrame,
      });
    }
  }
  const childPlan = layer.props?.sequenceChildPlan as FramePlan | undefined;
  if (childPlan && Array.isArray(childPlan.layers)) {
    collectTargetsFromPlan(childPlan, timelineFrame, seen, out);
  }
}

function collectTargetsFromPlan(
  plan: FramePlan,
  timelineFrame: number,
  seen: Set<string>,
  out: PrefetchTarget[],
): void {
  const fps = Math.max(1, plan.fps || 30);
  for (const layer of plan.layers) {
    collectLayerRecursive(layer, fps, timelineFrame, seen, out);
  }
  for (const tr of plan.transitions) {
    collectLayerRecursive(tr.outgoingLayer, fps, timelineFrame, seen, out);
    collectLayerRecursive(tr.incomingLayer, fps, timelineFrame, seen, out);
  }
}

interface CachedCutBoundaries {
  transitionsRef: TimelineDoc['transitions'];
  tracksRef: TimelineDoc['tracks'];
  sortedFrames: number[];
}

const cutBoundaryCache = new WeakMap<TimelineDoc['items'], CachedCutBoundaries>();

function getSortedCutBoundaryFrames(timeline: TimelineDoc): number[] {
  const cached = cutBoundaryCache.get(timeline.items);
  if (
    cached &&
    cached.transitionsRef === timeline.transitions &&
    cached.tracksRef === timeline.tracks
  ) {
    return cached.sortedFrames;
  }

  const frames = new Set<number>();

  for (const item of Object.values(timeline.items)) {
    if (!item) continue;
    if (item.disabled === true || item.pictureDisabled === true) continue;
    if (item.kind !== 'video' && item.kind !== 'gif' && item.kind !== 'sequence') continue;
    const track = timeline.tracks[item.track];
    if (track?.hidden || track?.kind === 'audio' || track?.kind === 'caption') continue;
    frames.add(item.startFrame);
  }

  for (const tr of Object.values(timeline.transitions)) {
    if (!tr || tr.enabled === false || tr.type === 'audio-cross-fade') continue;
    const outgoing = timeline.items[tr.outgoingItemId];
    const incoming = timeline.items[tr.incomingItemId];
    if (!outgoing || !incoming) continue;
    if (outgoing.disabled || incoming.disabled || outgoing.pictureDisabled || incoming.pictureDisabled) continue;
    if (timeline.tracks[outgoing.track]?.hidden || timeline.tracks[incoming.track]?.hidden) continue;
    const L = Math.max(1, Math.floor(tr.durationInFrames));
    const half = Math.floor(L / 2);
    const winStart = incoming.startFrame - half;
    frames.add(winStart);
  }

  const sortedFrames = Array.from(frames).sort((a, b) => a - b);
  cutBoundaryCache.set(timeline.items, {
    transitionsRef: timeline.transitions,
    tracksRef: timeline.tracks,
    sortedFrames,
  });
  return sortedFrames;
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
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.pausedSettleDelayMs = Math.max(0, options.pausedSettleDelayMs ?? 60);
    this.playbackLookaheadFrames = Math.max(1, options.playbackLookaheadFrames ?? 3);
    this.cutBoundaryLookaheadSec = Math.max(0, options.cutBoundaryLookaheadSec ?? 0.5);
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
      for (let offset = 0; offset <= 2; offset += 1) {
        const f = safeFrame + offset;
        const plan = planFrame(doc, timelineId, f, { skipOverlays: true });
        collectTargetsFromPlan(plan, f, seen, targets);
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
  ): void {
    this.schedulePlaybackLookahead(doc, timelineId, renderedFrame, playbackSpeed, false);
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
  ): void {
    this.schedulePlaybackLookahead(doc, timelineId, inFlightFrame, playbackSpeed, true);
  }

  private schedulePlaybackLookahead(
    doc: ProjectDoc,
    timelineId: string,
    anchorFrame: number,
    playbackSpeed: number,
    includeAnchor: boolean,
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
      this.playbackLookaheadFrames + 3,
      stride * (this.playbackLookaheadFrames + 3),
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
    const activeStreams = new Set<string>();
    const prevSourceFrameByStream = new Map<string, number>();

    // Track streams active on the current anchor frame so cut-boundary lookahead
    // never hijacks an in-use sequential FFmpeg decoder pipe on the same asset/file.
    const currentTargets: PrefetchTarget[] = [];
    collectTargetsFromPlan(
      planFrame(doc, timelineId, safeFrame, { skipOverlays: true }),
      safeFrame,
      new Set<string>(),
      currentTargets,
    );
    for (const ct of currentTargets) {
      const sKey = this.streamKey(ct);
      activeStreams.add(sKey);
      prevSourceFrameByStream.set(sKey, ct.sourceFrame);
      if (includeAnchor) {
        const key = this.targetKey(ct);
        if (!seen.has(key)) {
          seen.add(key);
          targets.push(ct);
        }
      }
    }

    // 1. Immediate playback lookahead aligned to the shuttle stride grid:
    //    at 1x -> [f+1, f+2, f+3]; at 2x/4x/8x -> [grid+stride, grid+2*stride, ...].
    //    Reverse playback uses slightly deeper lookahead (>=5) so prefetch crosses reverse
    //    batch boundaries early while the current batch is still hitting RAM cache.
    const effectiveLookahead = dir < 0 ? Math.max(this.playbackLookaheadFrames, 5) : this.playbackLookaheadFrames;
    const baseGrid =
      stride <= 1
        ? safeFrame
        : dir > 0
          ? Math.floor(safeFrame / stride) * stride
          : Math.ceil(safeFrame / stride) * stride;
    for (let offset = 1; offset <= effectiveLookahead; offset += 1) {
      const f = baseGrid + dir * offset * stride;
      if (f < 0) break;
      const plan = planFrame(doc, timelineId, f);
      const stepTargets: PrefetchTarget[] = [];
      collectTargetsFromPlan(plan, f, new Set<string>(), stepTargets);
      for (const st of stepTargets) {
        const sKey = this.streamKey(st);
        const prevSrc = prevSourceFrameByStream.get(sKey);
        const inferredStep = prevSrc !== undefined ? Math.abs(st.sourceFrame - prevSrc) : stride;
        const targetStride = inferredStep >= 2 && inferredStep <= 16 ? inferredStep : stride;
        prevSourceFrameByStream.set(sKey, st.sourceFrame);
        activeStreams.add(sKey);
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

    // 2. Upcoming clip entry frames within scaled cutBoundaryLookaheadSec (forward only).
    //    Only prefetch cut-boundary entries for *different* video streams (which open on their
    //    own parallel FFmpeg pipe). Same-stream cuts (e.g. blade-split clips of one file) are
    //    reached naturally by step 1 in strict sequential order without killing the active pipe.
    if (dir > 0) {
      const boundaryFrames = collectUpcomingCutBoundaryFrames(
        tl,
        safeFrame,
        fps,
        this.cutBoundaryLookaheadSec * absSpeed,
      );
      for (const bf of boundaryFrames) {
        const alignedBf = stride > 1 ? Math.ceil(bf / stride) * stride : bf;
        const plan = planFrame(doc, timelineId, alignedBf, { skipOverlays: true });
        const boundaryTargets: PrefetchTarget[] = [];
        collectTargetsFromPlan(plan, alignedBf, new Set<string>(), boundaryTargets);
        for (const bt of boundaryTargets) {
          if (activeStreams.has(this.streamKey(bt))) continue;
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

  private streamKey(t: PrefetchTarget): string {
    return `${t.assetId}::${t.srcPath}`;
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
      const key = this.targetKey(t);
      if (this.hasLiveInFlight(key)) return false;
      if (this.isAlreadyCached(t)) return false;
      return true;
    });
    this.pumpQueue();
  }

  private pumpQueue(): void {
    while (!this.disposed && this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      // At most 1 in-flight prefetch per video stream (assetId::srcPath) so two HTTP requests
      // for the same sequential FFmpeg decoder pipe can never overtake each other and cause a
      // backward-frame pipe respawn; different streams (e.g. PiP / upcoming cut) still run in parallel.
      const nextIdx = this.queue.findIndex((t) => !this.hasLiveStreamInFlight(this.streamKey(t)));
      if (nextIdx < 0) break;
      const task = this.queue.splice(nextIdx, 1)[0]!;
      const key = this.targetKey(task);
      const sKey = this.streamKey(task);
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
