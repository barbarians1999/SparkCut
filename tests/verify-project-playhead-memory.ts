import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startLocalAssetServer } from '../electron/assetServer';
import {
  applyPlayheadUpdate,
  loadPlayheadStateMapSync,
  removeProjectPlayheadFromMap,
  savePlayheadStateMapAtomic,
} from '../src/core/playheadStateStore';
import {
  PROJECT_PLAYHEAD_STORAGE_PREFIX,
  clampRestoredPlayheadFrame,
  clearProjectPlayheadState,
  loadProjectPlayheadState,
  resolveRestoredProjectPlayhead,
  saveProjectPlayheadState,
  shouldPersistPlayheadForOwner,
  type PlayheadOwner,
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
  console.log('=== [1/4] Project playhead memory pure & subdraft switch tests ===');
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

  // Simulate entering compound subdraft from main@1420, moving inside sub-1@315, returning to main
  const switchStorage = new MemoryStorage();
  let owner: PlayheadOwner = { projectId: 'proj-s', timelineId: 'main' };
  const mainFrame = 1420;
  saveProjectPlayheadState('proj-s', 'main', mainFrame, switchStorage);
  // Ownership transfers to sub-1 BEFORE global playhead resets to 0
  owner = { projectId: 'proj-s', timelineId: 'sub-1' };
  // Stale cleanup for departing 'main' MUST be blocked
  assert(
    !shouldPersistPlayheadForOwner(owner, 'proj-s', 'main'),
    'stale main cleanup must not persist after ownership moves to sub-1',
  );
  if (shouldPersistPlayheadForOwner(owner, 'proj-s', 'main')) {
    saveProjectPlayheadState('proj-s', 'main', 0, switchStorage);
  }
  assert(
    shouldPersistPlayheadForOwner(owner, 'proj-s', 'sub-1'),
    'new sub-1 owner is allowed to persist',
  );
  saveProjectPlayheadState('proj-s', 'sub-1', 315, switchStorage);
  // Return to main: departing sub-1@315 saved, ownership transfers back to main BEFORE frame restores
  owner = { projectId: 'proj-s', timelineId: 'main' };
  assert(
    !shouldPersistPlayheadForOwner(owner, 'proj-s', 'sub-1'),
    'stale sub-1 cleanup must not persist after ownership moves back to main',
  );
  const afterReturn = loadProjectPlayheadState('proj-s', switchStorage);
  assert(
    afterReturn?.frames.main === 1420 && afterReturn?.frames['sub-1'] === 315,
    'returning from compound subdraft preserves both main (1420) and sub-1 (315) frames',
  );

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

async function testDiskPlayheadStateStore(): Promise<void> {
  console.log('=== [2/4] Disk playhead state store tests ===');
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zrjd-playhead-test-'));
  const filePath = path.join(tmpDir, 'project-playheads.json');
  try {
    const empty = loadPlayheadStateMapSync(filePath);
    assert(Object.keys(empty).length === 0, 'missing file returns empty map');

    const u1 = applyPlayheadUpdate(empty, 'proj-1', 'main', 980, 1000);
    const u2 = applyPlayheadUpdate(u1.nextMap, 'proj-1', 'tl-cmp-1', 210, 2000);
    await savePlayheadStateMapAtomic(filePath, u2.nextMap);

    const reloaded = loadPlayheadStateMapSync(filePath);
    assert(
      reloaded['proj-1']?.activeTimelineId === 'tl-cmp-1' &&
        reloaded['proj-1']?.frames.main === 980 &&
        reloaded['proj-1']?.frames['tl-cmp-1'] === 210,
      'disk store preserves multiple timelines across reload',
    );

    const afterRemove = removeProjectPlayheadFromMap(reloaded, 'proj-1');
    await savePlayheadStateMapAtomic(filePath, afterRemove);
    assert(
      Object.keys(loadPlayheadStateMapSync(filePath)).length === 0,
      'removeProjectPlayheadFromMap deletes project from disk map',
    );

    await writeFile(filePath, '{corrupt-json', 'utf8');
    assert(
      Object.keys(loadPlayheadStateMapSync(filePath)).length === 0,
      'corrupt disk file falls back to empty map safely',
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function testAssetServerPreferredPortAndFallback(): Promise<void> {
  console.log('=== [3/4] Asset server preferredPort & EADDRINUSE fallback tests ===');
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zrjd-asset-port-'));
  const blocker = createServer();
  let handle1: Awaited<ReturnType<typeof startLocalAssetServer>> | null = null;
  let handle2: Awaited<ReturnType<typeof startLocalAssetServer>> | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = blocker.address();
    assert(addr && typeof addr === 'object', 'blocker server got ephemeral port');
    const busyPort = addr.port;

    // When preferredPort is occupied, server must fall back cleanly to an ephemeral port
    handle1 = await startLocalAssetServer({
      distDir: tmpDir,
      assetsDir: tmpDir,
      publicDir: tmpDir,
      preferredPort: busyPort,
      getDecodePool: () => null,
    });
    assert(
      handle1.port > 0 && handle1.port !== busyPort,
      `expected fallback port different from occupied ${busyPort}, got ${handle1.port}`,
    );

    // Close blocker and verify preferredPort binds directly when free
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    handle2 = await startLocalAssetServer({
      distDir: tmpDir,
      assetsDir: tmpDir,
      publicDir: tmpDir,
      preferredPort: busyPort,
      getDecodePool: () => null,
    });
    assert(
      handle2.port === busyPort,
      `expected direct bind to free preferredPort ${busyPort}, got ${handle2.port}`,
    );
  } finally {
    await handle1?.close().catch(() => {});
    await handle2?.close().catch(() => {});
    await new Promise<void>((resolve) => {
      if (blocker.listening) blocker.close(() => resolve());
      else resolve();
    });
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function testSourceWiring(): Promise<void> {
  console.log('=== [4/4] Source wiring guards in App.tsx, TimelinePanel.tsx, electron/* ===');
  const rootDir = path.resolve(import.meta.dirname ?? process.cwd(), '..');
  const [appSrc, timelinePanelSrc, mainSrc, assetServerSrc] = await Promise.all([
    readFile(path.join(rootDir, 'src/app/App.tsx'), 'utf8'),
    readFile(path.join(rootDir, 'src/app/components/TimelinePanel.tsx'), 'utf8'),
    readFile(path.join(rootDir, 'electron/main.ts'), 'utf8'),
    readFile(path.join(rootDir, 'electron/assetServer.ts'), 'utf8'),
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
    appSrc.includes('shouldPersistPlayheadForOwner') &&
      appSrc.includes('playheadOwnerRef') &&
      appSrc.includes('mergeProjectPlayheadSnapshot'),
    'App.tsx must guard persistence with playheadOwnerRef/shouldPersistPlayheadForOwner and merge disk snapshot on open',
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
  assert(
    mainSrc.includes('DEFAULT_ASSET_SERVER_PORT') && mainSrc.includes('project-playheads.json'),
    'electron/main.ts must use DEFAULT_ASSET_SERVER_PORT and persist project-playheads.json',
  );
  assert(
    assetServerSrc.includes('preferredPort') && assetServerSrc.includes('DEFAULT_ASSET_SERVER_PORT'),
    'electron/assetServer.ts must export DEFAULT_ASSET_SERVER_PORT and accept preferredPort',
  );
}

async function main(): Promise<void> {
  testPurePlayheadPersistence();
  await testDiskPlayheadStateStore();
  await testAssetServerPreferredPortAndFallback();
  await testSourceWiring();
  console.log('ALL PROJECT PLAYHEAD MEMORY TESTS PASSED');
}

main().catch((err) => {
  console.error('FAIL: verify-project-playhead-memory:', err);
  process.exit(1);
});
