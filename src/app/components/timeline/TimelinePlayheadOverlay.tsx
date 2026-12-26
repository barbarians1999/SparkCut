import { memo, useEffect, useLayoutEffect, useRef, type MutableRefObject } from 'react';
import { getPlayheadFrame, subscribePlayhead, usePlayheadFrame } from '../../renderer/playheadStore';
import { formatFramesTimecode } from './timelineUtils';

export interface TimelinePlayheadOverlayProps {
  pxPerFrame: number;
  lanesRef: MutableRefObject<HTMLDivElement | null>;
  scrollSyncRef?: MutableRefObject<((scrollLeft?: number) => void) | null>;
  playheadFrameOverride?: number;
}

export const TimelinePlayheadOverlay = memo(function TimelinePlayheadOverlay({
  pxPerFrame,
  lanesRef,
  scrollSyncRef,
  playheadFrameOverride,
}: TimelinePlayheadOverlayProps) {
  const needleRef = useRef<HTMLDivElement | null>(null);
  const pxPerFrameRef = useRef(pxPerFrame);
  pxPerFrameRef.current = pxPerFrame;
  const overrideRef = useRef(playheadFrameOverride);
  overrideRef.current = playheadFrameOverride;
  const cachedScrollLeftRef = useRef(0);
  const lastPaintedLeftRef = useRef<number | null>(null);
  const lastPaintedScrollRef = useRef<number | null>(null);

  const applyTransformAndLeft = useRef<(scrollLeft?: number, forceReadScroll?: boolean) => void>(() => {});
  applyTransformAndLeft.current = (explicitScrollLeft?: number, forceReadScroll = false) => {
    const needle = needleRef.current;
    if (!needle) return;
    if (explicitScrollLeft !== undefined) {
      cachedScrollLeftRef.current = explicitScrollLeft;
    } else if (forceReadScroll && lanesRef.current) {
      cachedScrollLeftRef.current = lanesRef.current.scrollLeft;
    }
    const frame = overrideRef.current !== undefined ? overrideRef.current : getPlayheadFrame();
    const leftPx = frame * pxPerFrameRef.current;
    if (lastPaintedLeftRef.current !== leftPx) {
      lastPaintedLeftRef.current = leftPx;
      needle.style.left = `${leftPx}px`;
    }
    const scrollLeft = cachedScrollLeftRef.current;
    if (lastPaintedScrollRef.current !== scrollLeft) {
      lastPaintedScrollRef.current = scrollLeft;
      needle.style.transform = `translate3d(${-scrollLeft}px, 0, 0)`;
    }
  };

  useLayoutEffect(() => {
    // Only position using cached scrollLeft — never force a synchronous layout read on frame ticks.
    applyTransformAndLeft.current(undefined, false);
  }, [pxPerFrame, playheadFrameOverride]);

  useEffect(() => {
    const onPlayhead = () => applyTransformAndLeft.current(undefined, false);
    const unsub = playheadFrameOverride === undefined ? subscribePlayhead(onPlayhead) : null;
    const sync = (explicitScrollLeft?: number) => {
      applyTransformAndLeft.current(explicitScrollLeft, explicitScrollLeft === undefined);
    };
    if (scrollSyncRef) {
      scrollSyncRef.current = sync;
    }
    const scroller = lanesRef.current;
    const onScroll = () => sync(scroller ? scroller.scrollLeft : 0);
    if (scroller) {
      scroller.addEventListener('scroll', onScroll, { passive: true });
    }
    sync();
    return () => {
      unsub?.();
      if (scroller) {
        scroller.removeEventListener('scroll', onScroll);
      }
      if (scrollSyncRef && scrollSyncRef.current === sync) {
        scrollSyncRef.current = null;
      }
    };
  }, [lanesRef, scrollSyncRef, playheadFrameOverride]);

  const initialFrame = playheadFrameOverride !== undefined ? playheadFrameOverride : getPlayheadFrame();
  return (
    <div
      ref={needleRef}
      className="zrjd-playhead"
      data-overlay-playhead="true"
      style={{ left: `${initialFrame * pxPerFrame}px` }}
    >
      <div className="zrjd-playhead-cap" />
      <div className="zrjd-playhead-line" />
    </div>
  );
});

export interface TimelineTimecodeReadoutProps {
  fps: number;
  totalFrames?: number;
  playheadFrameOverride?: number;
}

export const TimelineTimecodeReadout = memo(function TimelineTimecodeReadout({
  fps,
  totalFrames,
  playheadFrameOverride,
}: TimelineTimecodeReadoutProps) {
  const storePlayheadFrame = usePlayheadFrame();
  const frame = playheadFrameOverride !== undefined ? playheadFrameOverride : storePlayheadFrame;

  return (
    <span
      className="zrjd-tl-timecode zrjd-mono-val"
      data-timeline-timecode="true"
      style={{
        fontSize: 11,
        color: 'var(--text-secondary)',
        paddingRight: 4,
        userSelect: 'none',
      }}
    >
      {formatFramesTimecode(frame, fps)}
      {totalFrames !== undefined ? ` / ${formatFramesTimecode(totalFrames, fps)}` : ''}
    </span>
  );
});
