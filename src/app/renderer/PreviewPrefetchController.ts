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
}

export interface PreviewPrefetchStats {
  activeCount: number;
  queuedCount: number;
  peakConcurrent: number;
  scheduledCount: number;
  cancelledCount: number;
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

function collectUpcomingCutBoundaryFrames(
  timeline: TimelineDoc,
  currentFrame: number,
  fps: number,
  lookaheadSec: number,
): number[] {
  const horizonFrames = Math.max(1, Math.ceil(lookaheadSec * Math.max(1, fps)));
  const maxFrame = currentFrame + horizonFrames;
  const frames = new Set<number>();

  for (const item of Object.values(timeline.items)) {
    if (!item) continue;
    if (item.disabled === true || item.pictureDisabled === true) continue;
    if (item.kind !== 'video' && item.kind !== 'gif' && item.kind !== 'sequence') continue;
    const track = timeline.tracks[item.track];
    if (track?.hidden || track?.kind === 'audio' || track?.kind === 'caption') continue;
    if (item.startFrame > currentFrame && item.startFrame <= maxFrame) {
      frames.add(item.startFrame);
    }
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
    if (winStart > currentFrame && winStart <= maxFrame) {
      frames.add(winStart);
    }
  }

  return Array.from(frames).sort((a, b) => a - b);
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
  private activeCount = 0;
  private peakConcurrent = 0;
  private scheduledCount = 0;
  private cancelledCount = 0;
  private lastTimelineId: string | null = null;
  private lastPlaybackFrame = -1;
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
        const plan = planFrame(doc, timelineId, f);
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

  onPlaybackFrameRendered(doc: ProjectDoc, timelineId: string, renderedFrame: number): void {
    if (this.disposed) return;
    const safeFrame = Math.max(0, Math.floor(renderedFrame));
    const tl = doc.timelines[timelineId];
    if (!tl) return;

    const jumpedOrSwitched =
      this.lastTimelineId !== timelineId ||
      (this.lastPlaybackFrame >= 0 &&
        (safeFrame < this.lastPlaybackFrame ||
          safeFrame - this.lastPlaybackFrame > this.playbackLookaheadFrames + 3));

    if (jumpedOrSwitched) {
      this.cancelPending();
    } else {
      this.clearSettleTimer();
    }

    this.lastTimelineId = timelineId;
    this.lastPlaybackFrame = safeFrame;

    const targets: PrefetchTarget[] = [];
    const seen = new Set<string>();

    // 1. Immediate playback lookahead: [renderedFrame + 1 .. renderedFrame + K]
    for (let offset = 1; offset <= this.playbackLookaheadFrames; offset += 1) {
      const f = safeFrame + offset;
      const plan = planFrame(doc, timelineId, f);
      collectTargetsFromPlan(plan, f, seen, targets);
    }

    // 2. Upcoming clip entry frames within cutBoundaryLookaheadSec (0.5s)
    const fps = Math.max(1, tl.fps || 30);
    const boundaryFrames = collectUpcomingCutBoundaryFrames(
      tl,
      safeFrame,
      fps,
      this.cutBoundaryLookaheadSec,
    );
    for (const bf of boundaryFrames) {
      const plan = planFrame(doc, timelineId, bf);
      collectTargetsFromPlan(plan, bf, seen, targets);
    }

    this.replaceQueueAndPump(targets);
  }

  private targetKey(t: PrefetchTarget): string {
    return `${t.assetId}::${t.srcPath}::${t.sourceFrame}`;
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
      const task = this.queue.shift()!;
      const key = this.targetKey(task);
      if (this.hasLiveInFlight(key) || this.isAlreadyCached(task)) {
        continue;
      }
      const controller = this.ensureAbortController();
      this.inFlightControllers.set(key, controller);
      this.activeCount += 1;
      this.scheduledCount += 1;
      if (this.activeCount > this.peakConcurrent) {
        this.peakConcurrent = this.activeCount;
      }
      Promise.resolve(
        this.videoPool.prefetch(task.assetId, task.srcPath, task.sourceFrame, task.fps, {
          acceptNv12: true,
          signal: controller.signal,
        }),
      )
        .catch(() => {})
        .finally(() => {
          if (this.inFlightControllers.get(key) === controller) {
            this.inFlightControllers.delete(key);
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
  }
}
