import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PROJECT_PLAYHEAD_STORAGE_PREFIX,
  clampRestoredPlayheadFrame,
  clearProjectPlayheadState,
  loadProjectPlayheadState,
  resolveRestoredProjectPlayhead,
  saveProjectPlayheadState,
  type StorageLike,
} from '../src/app/utils/projectPlayheadMemory';
import { assert } from './test-helpers';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function testPurePlayheadPersistence(): void {
  console.log('=== [1/2] Project playhead memory pure tests ===');
  const storage = new MemoryStorage();

  assert(loadProjectPlayheadState('proj-a', storage) === null, 'missing project returns null');
  assert(clampRestoredPlayheadFrame(-10, 500) === 0, 'negative frame clamps to 0');
  assert(clampRestoredPlayheadFrame(Number.NaN, 500) === 0, 'NaN frame clamps to 0');
  assert(clampRestoredPlayheadFrame(999, 500) === 500, 'oversized frame clamps to maxFrame');
  assert(clampRestoredPlayheadFrame(123.4, 500) === 123, 'float frame rounds cleanly');

  saveProjectPlayheadState('proj-a', 'main', 1420, storage);
  saveProjectPlayheadState('proj-a', 'sub-1', 315, storage);
  const snap = loadProjectPlayheadState('proj-a', storage);
  assert(snap !== null, 'saved snapshot loads back');
  assert(snap!.activeTimelineId === 'sub-1', 'tracks latest active timeline');
  assert(snap!.frames.main === 1420 && snap!.frames['sub-1'] === 315, 'preserves frames across timelines');

  const restoredSub = resolveRestoredProjectPlayhead(
    snap,
    'main',
    ['main', 'sub-1'],
    (tid) => (tid === 'main' ? 3000 : 200),
  );
  assert(
    restoredSub.timelineId === 'sub-1' && restoredSub.frame === 200,
    'clamps restored frame when timeline became shorter',
  );

  const restoredDeletedTl = resolveRestoredProjectPlayhead(
    snap,
    'main',
    ['main'],
    () => 3000,
  );
  assert(
    restoredDeletedTl.timelineId === 'main' && restoredDeletedTl.frame === 1420,
    'falls back to defaultTimelineId and restores its saved frame when last timeline is missing',
  );

  storage.setItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}corrupt`, '{bad-json');
  assert(loadProjectPlayheadState('corrupt', storage) === null, 'corrupt JSON returns null safely');

  clearProjectPlayheadState('proj-a', storage);
  assert(loadProjectPlayheadState('proj-a', storage) === null, 'clearProjectPlayheadState deletes snapshot');
}

async function testSourceWiring(): Promise<void> {
  console.log('=== [2/2] Source wiring guards in App.tsx & TimelinePanel.tsx ===');
  const rootDir = path.resolve(import.meta.dirname ?? process.cwd(), '..');
  const [appSrc, timelinePanelSrc] = await Promise.all([
    readFile(path.join(rootDir, 'src/app/App.tsx'), 'utf8'),
    readFile(path.join(rootDir, 'src/app/components/TimelinePanel.tsx'), 'utf8'),
  ]);

  assert(
    appSrc.includes('resolveRestoredProjectPlayhead(') &&
      appSrc.includes('playheadFrameRef.current = restored.frame;') &&
      (appSrc.includes('resetPlayheadStore(restored.frame);') ||
        appSrc.includes('setPlayheadFrame(restored.frame);')) &&
      !/const\s+\[\s*playheadFrame\s*,\s*setPlayheadFrame\s*\]\s*=\s*useState/.test(appSrc),
    'App.tsx openProjectById must restore saved playhead frame & timeline into playheadStore without top-level playhead useState',
  );
  assert(
    appSrc.includes("window.addEventListener('beforeunload', flush)") &&
      appSrc.includes("window.addEventListener('pagehide', flush)") &&
      appSrc.includes('persistCurrentPlayhead'),
    'App.tsx must persist playhead on edit/playback and flush on window close/hide',
  );
  assert(
    appSrc.includes('clearProjectPlayheadState(id)'),
    'App.tsx must clear playhead memory on permanent project delete',
  );
  assert(
    timelinePanelSrc.includes('}, [project?.id, timeline.id]);') &&
      timelinePanelSrc.includes('Align horizontal scroll to restored playhead'),
    'TimelinePanel.tsx must align horizontal scroll when opening project or switching timeline',
  );
}

async function main(): Promise<void> {
  testPurePlayheadPersistence();
  await testSourceWiring();
  console.log('ALL PROJECT PLAYHEAD MEMORY TESTS PASSED');
}

main().catch((err) => {
  console.error('FAIL: verify-project-playhead-memory:', err);
  process.exit(1);
});
