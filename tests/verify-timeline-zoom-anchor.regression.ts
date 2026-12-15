import {
  TIMELINE_ZOOM_MAX,
  TIMELINE_ZOOM_MIN,
  TIMELINE_ZOOM_SLIDER_MAX,
  clampTimelineZoom,
  computeAnchoredScrollLeft,
  computeCursorZoomAnchor,
  computePlayheadZoomAnchor,
  computeTimelineBlockWidthPx,
  computeTimelineRulerStepSec,
  computeVisibleFrameWindow,
  formatTimelineRulerTime,
  formatTimelineZoomPercent,
  sliderValueToTimelineZoom,
  timelineZoomToSliderValue,
} from '../src/app/components/timeline/timelineUtils';
import { assert } from './test-helpers';

function runZoomAnchorChecks(): void {
  assert(TIMELINE_ZOOM_MIN <= 0.4, 'TIMELINE_ZOOM_MIN allows 30+ min overview within 900px');
  assert(clampTimelineZoom(0.05) === TIMELINE_ZOOM_MIN, 'clampTimelineZoom enforces min');
  assert(clampTimelineZoom(999) === TIMELINE_ZOOM_MAX, 'clampTimelineZoom enforces max');
  assert(clampTimelineZoom(Number.NaN) === 40, 'clampTimelineZoom falls back on NaN');

  // Logarithmic slider mapping round-trip & monotonicity
  const sampleZooms = [TIMELINE_ZOOM_MIN, 0.6, 8, 40, TIMELINE_ZOOM_MAX];
  let prevSlider = -1;
  for (const z of sampleZooms) {
    const sv = timelineZoomToSliderValue(z);
    assert(sv >= 0 && sv <= TIMELINE_ZOOM_SLIDER_MAX, 'slider value stays in bounds');
    assert(sv > prevSlider, 'slider mapping is strictly monotonic');
    prevSlider = sv;
    const roundTrip = sliderValueToTimelineZoom(sv);
    assert(
      Math.abs(roundTrip - z) / z < 0.01,
      `slider round-trip accurate for zoom ${z} (got ${roundTrip})`,
    );
  }

  // Zoom percent formatting
  assert(formatTimelineZoomPercent(0.4) === '1.0%', '0.4 px/s formats as 1.0%');
  assert(formatTimelineZoomPercent(0.6) === '1.5%', '0.6 px/s formats as 1.5%');
  assert(formatTimelineZoomPercent(8) === '20%', '8 px/s formats as 20%');
  assert(formatTimelineZoomPercent(40) === '100%', '40 px/s formats as 100%');
  assert(formatTimelineZoomPercent(180) === '450%', '180 px/s formats as 450%');

  // Ruler step intervals & formatting
  assert(computeTimelineRulerStepSec(0.4) === 300, '0.4 px/s uses 300s (5m) ticks');
  assert(computeTimelineRulerStepSec(0.6) === 300, '0.6 px/s uses 300s (5m) ticks');
  assert(computeTimelineRulerStepSec(1.0) === 120, '1.0 px/s uses 120s (2m) ticks');
  assert(computeTimelineRulerStepSec(2.0) === 60, '2.0 px/s uses 60s (1m) ticks');
  assert(computeTimelineRulerStepSec(5.0) === 30, '5.0 px/s uses 30s ticks');
  assert(computeTimelineRulerStepSec(15) === 15, '15 px/s uses 15s ticks');
  assert(computeTimelineRulerStepSec(40) === 5, '40 px/s uses 5s ticks');
  assert(computeTimelineRulerStepSec(100) === 1, '100 px/s uses 1s ticks');
  for (const z of [0.4, 0.6, 0.9, 1.5, 2.5, 5, 12, 35, 90, 180]) {
    assert(computeTimelineRulerStepSec(z) * z >= 70, `ruler labels spaced >=70px at ${z} px/s`);
  }
  assert(formatTimelineRulerTime(0) === '00:00', '0s formats as 00:00');
  assert(formatTimelineRulerTime(300) === '05:00', '300s formats as 05:00');
  assert(formatTimelineRulerTime(1800) === '30:00', '1800s formats as 30:00');
  assert(formatTimelineRulerTime(3600) === '1:00:00', '3600s formats as 1:00:00');

  // Low-zoom visibility window at 60fps
  const win60 = computeVisibleFrameWindow(0, 1000, 0.4 / 60, 0);
  assert(win60.endFrame >= 108000, '30-min 60fps timeline is not prematurely culled at 0.4 px/s');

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
