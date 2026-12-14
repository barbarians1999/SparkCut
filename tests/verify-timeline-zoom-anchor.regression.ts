import {
  TIMELINE_ZOOM_MAX,
  TIMELINE_ZOOM_MIN,
  clampTimelineZoom,
  computeAnchoredScrollLeft,
  computeCursorZoomAnchor,
  computePlayheadZoomAnchor,
  computeTimelineBlockWidthPx,
} from '../src/app/components/timeline/timelineUtils';
import { assert } from './test-helpers';

function runZoomAnchorChecks(): void {
  assert(clampTimelineZoom(1) === TIMELINE_ZOOM_MIN, 'clampTimelineZoom enforces min');
  assert(clampTimelineZoom(999) === TIMELINE_ZOOM_MAX, 'clampTimelineZoom enforces max');
  assert(clampTimelineZoom(Number.NaN) === 40, 'clampTimelineZoom falls back on NaN');

  const fps = 30;
  const viewportW = 1000;
  const initialZoom = 40;
  const initialPxPerFrame = initialZoom / fps;
  const initialScrollLeft = 800;
  const cursorOffsetX = 350;

  // 1. Ctrl/Cmd + Wheel cursor zoom anchor & multi-step round-trip
  const cursorAnchor = computeCursorZoomAnchor(
    initialScrollLeft,
    viewportW,
    cursorOffsetX,
    initialPxPerFrame,
  );
  const expectedFrame = (initialScrollLeft + cursorOffsetX) / initialPxPerFrame;
  assert(
    Math.abs(cursorAnchor.anchorFrame - expectedFrame) < 1e-6,
    'Cursor zoom anchor captures exact frame under pointer',
  );
  const zoomedInScroll = computeAnchoredScrollLeft(cursorAnchor, 120 / fps, 50000);
  const screenXAfterZoomIn = cursorAnchor.anchorFrame * (120 / fps) - zoomedInScroll;
  assert(
    Math.abs(screenXAfterZoomIn - cursorOffsetX) < 1e-6,
    'Cursor zoom-in keeps anchored frame at exact pointer X',
  );
  const zoomedOutScroll = computeAnchoredScrollLeft(cursorAnchor, initialPxPerFrame, 50000);
  assert(
    Math.abs(zoomedOutScroll - initialScrollLeft) < 1e-6,
    'Cursor zoom round-trip restores original scrollLeft',
  );

  // 2. Visible playhead stays pinned at its current screen X offset
  const visiblePlayheadFrame = 750; // 750 * (40/30) = 1000px -> screen X = 200px
  const visPlayheadAnchor = computePlayheadZoomAnchor(
    visiblePlayheadFrame,
    initialScrollLeft,
    viewportW,
    initialPxPerFrame,
  );
  assert(
    Math.abs(visPlayheadAnchor.viewportOffsetX - 200) < 1e-6,
    'Visible playhead anchor preserves screen X offset',
  );
  const playheadZoomedScroll = computeAnchoredScrollLeft(visPlayheadAnchor, 160 / fps, 50000);
  const playheadScreenAfter = visiblePlayheadFrame * (160 / fps) - playheadZoomedScroll;
  assert(
    Math.abs(playheadScreenAfter - 200) < 1e-6,
    'Visible playhead stays pinned at same screen X after zoom',
  );

  // 3. Off-screen playhead (both left and right) centers at 50% viewport width
  const leftOffPlayhead = computePlayheadZoomAnchor(300, 1200, viewportW, initialPxPerFrame);
  assert(
    Math.abs(leftOffPlayhead.viewportOffsetX - 500) < 1e-6,
    'Left off-screen playhead centers at 50% viewport',
  );
  const rightOffPlayhead = computePlayheadZoomAnchor(3000, 200, viewportW, initialPxPerFrame);
  assert(
    Math.abs(rightOffPlayhead.viewportOffsetX - 500) < 1e-6,
    'Right off-screen playhead centers at 50% viewport',
  );
  const centeredScroll = computeAnchoredScrollLeft(rightOffPlayhead, 80 / fps, 50000);
  assert(
    Math.abs(3000 * (80 / fps) - centeredScroll - 500) < 1e-6,
    'Off-screen playhead lands at viewport center after zoom',
  );

  // 4. Boundary clamping at 0 and maxScrollLeft
  const nearStartAnchor = computePlayheadZoomAnchor(5, 0, viewportW, 120 / fps);
  assert(
    computeAnchoredScrollLeft(nearStartAnchor, 160 / fps, 5000) >= 0,
    'Anchored scrollLeft clamps >= 0 near timeline start',
  );
  assert(
    computeAnchoredScrollLeft(rightOffPlayhead, 160 / fps, 1500) === 1500,
    'Anchored scrollLeft clamps <= maxScrollLeft near timeline end',
  );

  // 5. Timeline block width avoids false visual overlap when zoomed out
  assert(
    Math.abs(computeTimelineBlockWidthPx(100, 1.2, 101.2, 2) - 1.2) < 1e-6,
    'Back-to-back short block must not exceed next neighbor start',
  );
  assert(
    Math.abs(computeTimelineBlockWidthPx(100, 0.8, 101.5, 2) - 1.5) < 1e-6,
    'Short block with small gap caps cleanly at neighbor start',
  );
  assert(
    Math.abs(computeTimelineBlockWidthPx(100, 8, 112, 2) - 8) < 1e-6,
    'Normal width block preserves exact duration width and gap',
  );
  assert(
    Math.abs(computeTimelineBlockWidthPx(100, 0.5, undefined, 2) - 2) < 1e-6,
    'Isolated micro-block expands to minIsolatedWidthPx for visibility',
  );
  assert(
    Math.abs(computeTimelineBlockWidthPx(100, 10, 106, 2) - 10) < 1e-6,
    'Truly time-overlapping blocks preserve their real overlap width',
  );

  console.log('PASS: verify-timeline-zoom-anchor');
}

runZoomAnchorChecks();
