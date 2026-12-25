import type { TimelineItem } from '../../core/types';

export function sourceMsToTimelineFrame(
  item: TimelineItem,
  sourceMs: number,
  fps: number,
): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const rate =
    Number.isFinite(item.playbackRate) && (item.playbackRate ?? 1) > 0
      ? (item.playbackRate ?? 1)
      : 1;
  const srcIn = item.srcInFrame ?? 0;
  const sourceFrame = (sourceMs / 1000) * safeFps;
  const localFrame = (sourceFrame - srcIn) / rate;
  return item.startFrame + localFrame;
}
