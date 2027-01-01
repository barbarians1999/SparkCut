import {
  collectDirectionalSelectionIds,
  type DirectionalSelectionOptions,
} from '../src/app/components/timeline/timelineUtils';
import { resolveConflictBannerMode } from '../src/app/components/MultiWindowConflictBanner';
import {
  findShortcutConflicts,
  getPresetKeymap,
  matchShortcutEvent,
} from '../src/app/shortcuts/index';
import type { TimelineDoc, TimelineItem } from '../src/core/types';
import type { ProjectLockStatus } from '../src/app/types';
import { assert } from './test-helpers';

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

function makeItem(
  id: string,
  track: string,
  startFrame: number,
  durationInFrames: number,
  kind: TimelineItem['kind'] = 'video',
): TimelineItem {
  return {
    id,
    name: id,
    kind,
    track,
    startFrame,
    durationInFrames,
  } as TimelineItem;
}

function buildMockTimeline(): Pick<
  TimelineDoc,
  'trackOrder' | 'tracks' | 'itemOrderByTrack' | 'items'
> {
  const items: Record<string, TimelineItem> = {
    // V1 (unlocked main video track)
    v1_a: makeItem('v1_a', 'V1', 0, 50),
    v1_b: makeItem('v1_b', 'V1', 50, 50), // [50, 100)
    v1_c: makeItem('v1_c', 'V1', 100, 50), // [100, 150)
    // V2 (unlocked overlay video track)
    v2_a: makeItem('v2_a', 'V2', 20, 20), // [20, 40)
    v2_b: makeItem('v2_b', 'V2', 60, 30), // [60, 90)
    v2_c: makeItem('v2_c', 'V2', 120, 40), // [120, 160)
    // V3 (LOCKED video track)
    v3_locked: makeItem('v3_locked', 'V3', 70, 50),
    // A1 (unlocked audio track with a long spanning BGM)
    a1_bgm: makeItem('a1_bgm', 'A1', 0, 300, 'audio'),
    a1_sfx: makeItem('a1_sfx', 'A1', 80, 15, 'audio'), // [80, 95)
    a1_tail: makeItem('a1_tail', 'A1', 110, 40, 'audio'), // [110, 150)
  };

  return {
    trackOrder: ['V3', 'V2', 'V1', 'A1'],
    tracks: {
      V3: { kind: 'video', name: 'V3', locked: true },
      V2: { kind: 'video', name: 'V2', locked: false },
      V1: { kind: 'video', name: 'V1', locked: false },
      A1: { kind: 'audio', name: 'A1', locked: false },
    },
    itemOrderByTrack: {
      V3: ['v3_locked'],
      V2: ['v2_a', 'v2_b', 'v2_c'],
      V1: ['v1_a', 'v1_b', 'v1_c'],
      A1: ['a1_bgm', 'a1_sfx', 'a1_tail'],
    },
    items,
  };
}

function sorted(ids: readonly string[]): string[] {
  return [...ids].sort();
}

function runDirectionalSelectionTests(): void {
  const tl = buildMockTimeline();
  const select = (opts: DirectionalSelectionOptions) =>
    sorted(collectDirectionalSelectionIds(tl, opts));

  // 1. select-right all unlocked tracks from clicked clip v1_b (startFrame = 50)
  assert(
    JSON.stringify(
      select({ direction: 'right', pivotFrame: 50, clickedItemId: 'v1_b' }),
    ) === JSON.stringify(sorted(['v1_b', 'v1_c', 'v2_b', 'v2_c', 'a1_sfx', 'a1_tail'])),
    'select-right from v1_b must include clips starting >= 50 across unlocked tracks and exclude earlier clips, spanning BGM, and locked tracks',
  );

  // 2. select-left all unlocked tracks from clicked clip v1_b (endFrame = 100)
  assert(
    JSON.stringify(
      select({ direction: 'left', pivotFrame: 100, clickedItemId: 'v1_b' }),
    ) === JSON.stringify(sorted(['v1_a', 'v1_b', 'v2_a', 'v2_b', 'a1_sfx'])),
    'select-left from v1_b must include clips ending <= 100 across unlocked tracks and exclude later clips, spanning BGM, and locked tracks',
  );

  // 3. Shift+click single-track select-right on V1 from v1_b
  assert(
    JSON.stringify(
      select({
        direction: 'right',
        pivotFrame: 50,
        singleTrackId: 'V1',
        clickedItemId: 'v1_b',
      }),
    ) === JSON.stringify(sorted(['v1_b', 'v1_c'])),
    'Shift+click select-right on V1 must select only V1 clips >= 50',
  );

  // 4. Shift+click single-track select-left on V1 from v1_b
  assert(
    JSON.stringify(
      select({
        direction: 'left',
        pivotFrame: 100,
        singleTrackId: 'V1',
        clickedItemId: 'v1_b',
      }),
    ) === JSON.stringify(sorted(['v1_a', 'v1_b'])),
    'Shift+click select-left on V1 must select only V1 clips <= 100',
  );

  // 5. Shift+click on locked track V3 returns []
  assert(
    select({
      direction: 'right',
      pivotFrame: 0,
      singleTrackId: 'V3',
      clickedItemId: 'v3_locked',
    }).length === 0,
    'Shift+click on locked track must return empty selection',
  );

  // 6. Blank-space click select-right at frame 100 across all unlocked tracks
  assert(
    JSON.stringify(select({ direction: 'right', pivotFrame: 100, clickedItemId: null })) ===
      JSON.stringify(sorted(['v1_c', 'v2_c', 'a1_tail'])),
    'Blank-space select-right at frame 100 must select all unlocked clips starting >= 100',
  );

  // 7. Blank-space click select-left at frame 50 on single track V2
  assert(
    JSON.stringify(
      select({
        direction: 'left',
        pivotFrame: 50,
        singleTrackId: 'V2',
        clickedItemId: null,
      }),
    ) === JSON.stringify(sorted(['v2_a'])),
    'Blank-space Shift+click select-left at frame 50 on V2 must select only V2 clips ending <= 50',
  );

  // 8. Clicking spanning BGM itself with select-right includes BGM + everything starting >= 0
  assert(
    select({ direction: 'right', pivotFrame: 0, clickedItemId: 'a1_bgm' }).includes('a1_bgm'),
    'Clicking spanning BGM must include the clicked BGM item itself',
  );
}

function runShortcutTests(): void {
  const jy = getPresetKeymap('jianying');
  assert(
    findShortcutConflicts(jy).length === 0,
    `Jianying keymap must have 0 conflicts, got: ${JSON.stringify(findShortcutConflicts(jy))}`,
  );
  assert(
    matchShortcutEvent(makeKeyEvent({ key: ']', code: 'BracketRight' }), jy, { isMac: false }) ===
      'toolSelectRight',
    'Jianying "]" must match toolSelectRight',
  );
  assert(
    matchShortcutEvent(makeKeyEvent({ key: '】', code: 'BracketRight' }), jy, { isMac: false }) ===
      'toolSelectRight',
    'Jianying Chinese IME "】" must match toolSelectRight',
  );
  assert(
    matchShortcutEvent(makeKeyEvent({ key: '[', code: 'BracketLeft' }), jy, { isMac: false }) ===
      'toolSelectLeft',
    'Jianying "[" must match toolSelectLeft',
  );
  assert(
    matchShortcutEvent(makeKeyEvent({ key: '【', code: 'BracketLeft' }), jy, { isMac: false }) ===
      'toolSelectLeft',
    'Jianying Chinese IME "【" must match toolSelectLeft',
  );

  const pr = getPresetKeymap('premiere');
  assert(
    findShortcutConflicts(pr).length === 0,
    `Premiere keymap must have 0 conflicts, got: ${JSON.stringify(findShortcutConflicts(pr))}`,
  );
  assert(
    matchShortcutEvent(makeKeyEvent({ key: 'a', code: 'KeyA' }), pr, { isMac: false }) ===
      'toolSelectRight',
    'Premiere "A" must match toolSelectRight',
  );
  assert(
    matchShortcutEvent(
      makeKeyEvent({ key: 'A', code: 'KeyA', shiftKey: true }),
      pr,
      { isMac: false },
    ) === 'toolSelectLeft',
    'Premiere "Shift+A" must match toolSelectLeft',
  );
}

function runConflictBannerTests(): void {
  const unlocked: ProjectLockStatus = { locked: false, lock: null, alive: false };
  const uiLock: ProjectLockStatus = {
    locked: true,
    alive: true,
    lock: {
      owner: 'ui',
      sessionId: 'ui-1',
      pid: 1000,
      acquiredAt: '2026-12-29T00:00:00.000Z',
    },
  };
  const extLock1: ProjectLockStatus = {
    locked: true,
    alive: true,
    lock: {
      owner: 'mcp',
      sessionId: 'mcp-1',
      pid: 2000,
      acquiredAt: '2026-12-29T00:01:00.000Z',
    },
  };
  const extLock2: ProjectLockStatus = {
    locked: true,
    alive: true,
    lock: {
      owner: 'cli',
      sessionId: 'cli-2',
      pid: 3000,
      acquiredAt: '2026-12-29T00:01:05.000Z',
    },
  };

  assert(
    resolveConflictBannerMode(unlocked, false) === 'hidden',
    'Unlocked project must hide conflict banner',
  );
  assert(
    resolveConflictBannerMode(uiLock, false) === 'hidden',
    'UI-owned lock must hide conflict banner',
  );
  assert(
    resolveConflictBannerMode(extLock1, false) === 'modal',
    'Initial external lock must show modal',
  );
  assert(
    resolveConflictBannerMode(extLock1, true) === 'readonly-bar',
    'Acknowledged external lock must stay in readonly-bar',
  );
  // Flicker unlocked -> re-locked with new sessionId/pid/acquiredAt
  assert(
    resolveConflictBannerMode(unlocked, true) === 'hidden',
    'Transient unlock between AI edits must hide banner without clearing acknowledgement',
  );
  assert(
    resolveConflictBannerMode(extLock2, true) === 'readonly-bar',
    'New AI edit session after acknowledgement must render readonly-bar, NEVER modal again',
  );
}

runDirectionalSelectionTests();
runShortcutTests();
runConflictBannerTests();
console.log('PASS: track-select & lock-banner regression checks succeeded.');
