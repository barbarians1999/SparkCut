import path from 'node:path';
import { readProject } from '../src/core/projectStore';
import type { ProjectDoc, TimelineDoc, TimelineItem } from '../src/core/types';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  findShortcutConflicts,
  getCustomKeymap,
  getEffectiveKeymap,
  getPresetKeymap,
  getShortcutPreset,
  matchShortcutEvent,
  resetAllCustomBindings,
  resetCustomBinding,
  setShortcutPreset,
  updateCustomBinding,
} from '../src/app/shortcuts/index';
import {
  clampSlipSourceFrame,
  computeTrackDeletePlan,
  computeVisibleFrameWindow,
} from '../src/app/components/timeline/timelineUtils';
import {
  captionRatioToScale,
  captionScaleToRatio,
  textPxToScale,
  textScaleToPx,
} from '../src/app/utils/fontSizeScale';
import {
  computeFillToNextGapPlan,
  planSpeedForTargetSeconds,
} from '../src/app/components/timeline/TimelineSpeedPopover';
import {
  computeItemGeometry,
  hitTestCompositionItems,
  measureItemBaseRect,
} from '../src/app/components/preview/liveTransformPreview';
import { assert, cleanDir, TEST_DATA_ROOT } from './test-helpers';

function makeKeyEvent(
  overrides: Partial<KeyboardEvent> & { key: string; target?: EventTarget | null },
): KeyboardEvent {
  return {
    key: overrides.key,
    code: overrides.code ?? '',
    ctrlKey: overrides.ctrlKey ?? false,
    metaKey: overrides.metaKey ?? false,
    altKey: overrides.altKey ?? false,
    shiftKey: overrides.shiftKey ?? false,
    isComposing: overrides.isComposing ?? false,
    keyCode: overrides.keyCode ?? 0,
    target: overrides.target ?? null,
  } as unknown as KeyboardEvent;
}

function runPureUiProbes(): void {
  // Mock localStorage for shortcut persistence checks
  const lsStore = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return lsStore.size;
    },
    clear() {
      lsStore.clear();
    },
    getItem(k: string) {
      return lsStore.get(k) ?? null;
    },
    key(i: number) {
      return [...lsStore.keys()][i] ?? null;
    },
    removeItem(k: string) {
      lsStore.delete(k);
    },
    setItem(k: string, v: string) {
      lsStore.set(k, String(v));
    },
  };

  // 1. Shortcuts
  const jy = getPresetKeymap('jianying');
  const pr = getPresetKeymap('premiere');
  assert(
    matchShortcutEvent(makeKeyEvent({ key: 'b', code: 'KeyB', ctrlKey: true }), jy, { isMac: false }) === 'split',
    'Jianying Ctrl+B should match split on Windows',
  );
  assert(
    matchShortcutEvent(makeKeyEvent({ key: 'b', code: 'KeyB', metaKey: true }), jy, { isMac: true }) === 'split',
    'Jianying Cmd+B should match split on Mac',
  );
  assert(
    matchShortcutEvent(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }), pr, { isMac: false }) === 'split',
    'Premiere Ctrl+K should match split',
  );
  assert(
    matchShortcutEvent(makeKeyEvent({ key: 'a', code: 'KeyA', isComposing: true }), jy, { isMac: false }) === null,
    'IME composing must suppress shortcuts',
  );
  assert(
    matchShortcutEvent(
      makeKeyEvent({ key: 'a', target: { tagName: 'INPUT' } as unknown as EventTarget }),
      jy,
    ) === null,
    'INPUT target must suppress shortcuts',
  );
  assert(
    matchShortcutEvent(
      makeKeyEvent({ key: ' ', target: { tagName: 'TEXTAREA' } as unknown as EventTarget }),
      jy,
    ) === null,
    'TEXTAREA target must suppress shortcuts',
  );
  assert(
    matchShortcutEvent(
      makeKeyEvent({ key: 'b', target: { tagName: 'DIV', isContentEditable: true } as unknown as EventTarget }),
      jy,
    ) === null,
    'contentEditable target must suppress shortcuts',
  );
  assert(findShortcutConflicts(jy).length === 0, 'Jianying preset must have 0 conflicts');
  assert(findShortcutConflicts(pr).length === 0, 'Premiere preset must have 0 conflicts');
  assert(
    findShortcutConflicts({ ...jy, split: 'A' }).length === 1,
    'Duplicate key binding must trigger conflict detection',
  );

  setShortcutPreset('premiere');
  assert(getShortcutPreset() === 'premiere', 'Preset switch must persist');
  updateCustomBinding('split', 'F5');
  assert(getEffectiveKeymap().split === 'F5', 'Custom binding update must take effect');
  resetCustomBinding('split');
  assert(getCustomKeymap().split === 'Mod+K', 'resetCustomBinding must restore custom base');
  resetAllCustomBindings('jianying');
  assert(getCustomKeymap().split === 'Mod+B', 'resetAllCustomBindings must restore target preset');

  // 2. Font size unitless scale & speed popover helpers
  assert(textPxToScale(66) === 12, 'textPxToScale(66) must equal 12');
  assert(textScaleToPx(12) === 66, 'textScaleToPx(12) must equal 66');
  assert(textPxToScale(0) === 4 && textPxToScale(9999) === 56, 'textPxToScale clamps to [4, 56]');
  assert(captionRatioToScale(captionScaleToRatio(12)) === 12, 'caption scale round-trips at 12');

  const vItem = {
    id: 'v1',
    kind: 'video',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 300,
    playbackRate: 1,
  } as TimelineItem;
  assert(planSpeedForTargetSeconds(vItem, 0.1, 30)?.rate === 8, 'Speed clamps max to 8x');
  assert(planSpeedForTargetSeconds(vItem, 500, 30)?.rate === 0.1, 'Speed clamps min to 0.1x');

  // 3. Timeline pure logic & Preview 2.5D hit-test
  const negWin = computeVisibleFrameWindow(1000, 1200, -5, 90);
  assert(Number.isFinite(negWin.startFrame) && Number.isFinite(negWin.endFrame), 'Negative zoom clamps safely');

  const tl = {
    id: 'tl1',
    name: 'Main',
    fps: 30,
    width: 1920,
    height: 1080,
    fit: 'contain',
    durationInFrames: 900,
    trackOrder: ['V2', 'V1', 'A1'],
    tracks: {
      V2: { kind: 'video', name: 'V2', locked: true },
      V1: { kind: 'video', name: 'V1' },
      A1: { kind: 'audio', name: 'A1' },
    },
    itemOrderByTrack: { V2: [], V1: ['v1'], A1: [] },
    items: { v1: vItem },
    transitions: {},
  } as unknown as TimelineDoc;

  assert(computeTrackDeletePlan(tl, 'V1').blockedReason === 'main-track', 'V1 delete blocked');
  assert(computeTrackDeletePlan(tl, 'V2').blockedReason === 'locked', 'Locked V2 delete blocked');
  assert(computeFillToNextGapPlan(tl, vItem).ok === false, 'No next clip returns ok=false');

  const zeroItem = {
    id: 'z1',
    kind: 'image',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 60,
    width: 0,
    height: 0,
  } as TimelineItem;
  const tiltItem = {
    id: 't25',
    kind: 'image',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 60,
    width: 1000,
    height: 1000,
    transform: { x: 0, y: 0, scaleX: 0.6, scaleY: 0.6, rotation: 0, rotateX: 40, rotateY: 25, perspective: 800 },
  } as TimelineItem;
  const proj = {
    schemaVersion: '2.0.0',
    id: 'p1',
    name: 'Test',
    createdAt: '',
    updatedAt: '',
    activeTimelineId: 'tl1',
    timelines: {
      tl1: { ...tl, itemOrderByTrack: { V2: [], V1: ['z1', 't25'], A1: [] }, items: { z1: zeroItem, t25: tiltItem } },
    },
    media: {},
  } as unknown as ProjectDoc;

  const baseZero = measureItemBaseRect(proj, proj.timelines.tl1!, zeroItem, 0);
  assert(Number.isFinite(baseZero.width) && baseZero.width > 0, '0x0 media rect avoids NaN/0');

  const geomTilt = computeItemGeometry(proj, proj.timelines.tl1!, tiltItem, 10);
  const insidePt = {
    x: geomTilt.center.x + (geomTilt.corners[0].x - geomTilt.center.x) * 0.9,
    y: geomTilt.center.y + (geomTilt.corners[0].y - geomTilt.center.y) * 0.9,
  };
  const outsidePt = {
    x: geomTilt.center.x + (geomTilt.corners[0].x - geomTilt.center.x) * 1.1,
    y: geomTilt.center.y + (geomTilt.corners[0].y - geomTilt.center.y) * 1.1,
  };
  assert(
    hitTestCompositionItems(proj, proj.timelines.tl1!, 10, insidePt).some((h) => h.item.id === 't25'),
    '2.5D tilted corner inward point should hit',
  );
  assert(
    !hitTestCompositionItems(proj, proj.timelines.tl1!, 10, outsidePt).some((h) => h.item.id === 't25'),
    '2.5D tilted corner outward point should miss',
  );
}

async function runSlipPlaybackRateRegression(): Promise<void> {
  const dataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'shard2_slip_regression'));
  const engine = new SessionEngine({ dataDir });

  const created = (await engine.executeTool(
    'create_project',
    { name: 'Slip PlaybackRate Regression', fps: 30, width: 1280, height: 720 },
    'ui',
  )) as { id: string };
  const pid = created.id;

  // Case A: 0.5x slow-motion clip (200 timeline frames = 100 source frames, sourceDuration = 150)
  const slowRes = (await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      adds: [
        {
          type: 'video',
          track: 'V1',
          name: 'slow.mp4',
          src: 'C:/fake/slow.mp4',
          startFrame: 0,
          durationInFrames: 200,
          srcInFrame: 0,
          sourceDurationInFrames: 150,
          playbackRate: 0.5,
        },
      ],
    },
    'ui',
  )) as { added: Array<{ item: TimelineItem }> };
  const slowItem = slowRes.added[0]!.item;
  const uiSlowSlip = clampSlipSourceFrame(slowItem, 80); // 80 * 0.5 = 40 source frames
  assert(
    uiSlowSlip.nextSrcInFrame === 40 && !uiSlowSlip.clamped,
    `UI clampSlipSourceFrame expected 40, got ${uiSlowSlip.nextSrcInFrame}`,
  );

  await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      updates: [{ itemId: slowItem.id, operation: 'slip', deltaInFrames: uiSlowSlip.appliedDelta }],
    },
    'ui',
  );
  const afterSlowProj = await readProject(pid, dataDir);
  const afterSlow = afterSlowProj.timelines[afterSlowProj.activeTimelineId]!.items[slowItem.id]!;
  assert(
    afterSlow.srcInFrame === 40,
    `edit_item(operation='slip') on 0.5x clip must match UI slip (expected srcInFrame=40, got ${afterSlow.srcInFrame})`,
  );

  // Case B: 2.0x fast-motion clip (100 timeline frames = 200 source frames, sourceDuration = 300)
  const fastRes = (await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      adds: [
        {
          type: 'video',
          track: 'V1',
          name: 'fast.mp4',
          src: 'C:/fake/fast.mp4',
          startFrame: 200,
          durationInFrames: 100,
          srcInFrame: 0,
          sourceDurationInFrames: 300,
          playbackRate: 2,
        },
      ],
    },
    'ui',
  )) as { added: Array<{ item: TimelineItem }> };
  const fastItem = fastRes.added[0]!.item;

  await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      updates: [{ itemId: fastItem.id, operation: 'slip', deltaInFrames: 150 }],
    },
    'ui',
  );
  const afterFastProj = await readProject(pid, dataDir);
  const afterFast = afterFastProj.timelines[afterFastProj.activeTimelineId]!.items[fastItem.id]!;
  assert(
    (afterFast.srcInFrame ?? 0) <= 100,
    `edit_item(operation='slip') on 2.0x clip must clamp maxIn to 100 (300 - 100*2), got ${afterFast.srcInFrame}`,
  );
}

async function main(): Promise<void> {
  runPureUiProbes();
  await runSlipPlaybackRateRegression();
  console.log('PASS: tests/verify-shard2-slip.regression.ts');
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
