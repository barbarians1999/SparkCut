import { memo, useEffect, useLayoutEffect, useRef, type MutableRefObject } from 'react';
import { usePlayheadFrame } from '../../renderer/playheadStore';
import { formatFramesTimecode } from './timelineUtils';

export interface TimelinePlayheadOverlayProps {
  pxPerFrame: number;
  lanesRef: MutableRefObject<HTMLDivElement | null>;
  scrollSyncRef?: MutableRefObject<(() => void) | null>;
  playheadFrameOverride?: number;
}

export const TimelinePlayheadOverlay = memo(function TimelinePlayheadOverlay({
  pxPerFrame,
  lanesRef,
  scrollSyncRef,
  playheadFrameOverride,
}: TimelinePlayheadOverlayProps) {
  const storePlayheadFrame = usePlayheadFrame();
  const frame = playheadFrameOverride !== undefined ? playheadFrameOverride : storePlayheadFrame;
  const needleRef = useRef<HTMLDivElement | null>(null);

  const syncScrollOffset = useRef<() => void>(() => {});
  syncScrollOffset.current = () => {
    const needle = needleRef.current;
    const scroller = lanesRef.current;
    if (!needle) return;
    const scrollLeft = scroller ? scroller.scrollLeft : 0;
    needle.style.transform = `translate3d(${-scrollLeft}px, 0, 0)`;
  };

  useLayoutEffect(() => {
    syncScrollOffset.current();
  }, [frame, pxPerFrame]);

  useEffect(() => {
    const sync = () => syncScrollOffset.current();
    if (scrollSyncRef) {
      scrollSyncRef.current = sync;
    }
    const scroller = lanesRef.current;
    if (scroller) {
      scroller.addEventListener('scroll', sync, { passive: true });
    }
    sync();
    return () => {
      if (scroller) {
        scroller.removeEventListener('scroll', sync);
      }
      if (scrollSyncRef && scrollSyncRef.current === sync) {
        scrollSyncRef.current = null;
      }
    };
  }, [lanesRef, scrollSyncRef]);

  return (
    <div
      ref={needleRef}
      className="zrjd-playhead"
      data-overlay-playhead="true"
      style={{ left: `${frame * pxPerFrame}px` }}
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
