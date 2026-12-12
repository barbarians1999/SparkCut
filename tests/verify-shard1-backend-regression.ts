import path from 'node:path';
import { readProject } from '../src/core/projectStore';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  assert,
  cleanDir,
  getFfmpegBins,
  runProcess,
  TEST_DATA_ROOT,
} from './test-helpers';

async function assertRejectsLocked(
  fn: () => Promise<unknown>,
  label: string,
): Promise<void> {
  let threw = false;
  try {
    await fn();
  } catch (err) {
    threw = true;
    const msg = err instanceof Error ? err.message : String(err);
    assert(
      msg.includes('锁定') || msg.toLowerCase().includes('locked'),
      `${label}: expected locked-track error, got "${msg}"`,
    );
  }
  assert(threw, `${label}: expected locked-track rejection, but mutation succeeded`);
}

async function testSessionEngineLockedTrackGuards(dataDir: string): Promise<void> {
  const engine = new SessionEngine({ dataDir });
  const created = (await engine.executeTool(
    'create_project',
    { name: 'Shard1LockedTrackRegression' },
    'ui',
  )) as { id: string };
  const projectId = created.id;

  const added = (await engine.executeTool(
    'edit_item',
    {
      projectId,
      autoCommit: true,
      adds: [
        { type: 'solid', track: 'V2', startFrame: 0, durationInFrames: 45, name: 'LockedClip', color: '#334455' },
      ],
    },
    'ui',
  )) as { added: Array<{ item: { id: string } }> };
  const v2ClipId = added.added[0]!.item.id;

  // Create a compound sub-timeline and insert a sequence item onto V2 while unlocked
  const sub = (await engine.executeTool(
    'manage_timelines',
    { projectId, autoCommit: true, action: 'create', name: 'SubDraft', activate: false },
    'ui',
  )) as { created: Array<{ id: string }> };
  const subId = sub.created[0]!.id;
  await engine.executeTool('manage_timelines', { projectId, autoCommit: true, action: 'switch', timelineId: subId }, 'ui');
  await engine.executeTool(
    'edit_item',
    {
      projectId,
      autoCommit: true,
      adds: [{ type: 'solid', track: 'V1', startFrame: 0, durationInFrames: 20, name: 'SubClip', color: '#556677' }],
    },
    'ui',
  );

  const diskBeforeSwitch = await readProject(projectId, dataDir);
  const mainTimelineId = Object.keys(diskBeforeSwitch.timelines).find((id) => id !== subId)!;
  await engine.executeTool('manage_timelines', { projectId, autoCommit: true, action: 'switch', timelineId: mainTimelineId }, 'ui');

  const inserted = (await engine.executeTool(
    'manage_timelines',
    { projectId, autoCommit: true, action: 'insert', timelineId: subId, track: 'V2', startFrame: 60 },
    'ui',
  )) as { item: { id: string } };
  const seqOnV2Id = inserted.item.id;

  // Ensure C1 exists, then lock V2 and C1
  await engine.executeTool('edit_captions', { projectId, autoCommit: true, action: 'disable', captionTrackId: 'C1' }, 'ui');
  await engine.executeTool('edit_track', { projectId, autoCommit: true, action: 'update', trackId: 'V2', locked: true }, 'ui');
  await engine.executeTool('edit_track', { projectId, autoCommit: true, action: 'update', trackId: 'C1', locked: true }, 'ui');

  // All 4 operations below must respect track.locked === true
  const lockChecks: Array<{ label: string; fn: () => Promise<unknown> }> = [
    {
      label: 'manage_timelines(pack_compound) on locked V2',
      fn: () => engine.executeTool('manage_timelines', { projectId, autoCommit: true, action: 'pack_compound', itemIds: [v2ClipId] }, 'ui'),
    },
    {
      label: 'manage_timelines(unpack_compound) on locked V2',
      fn: () => engine.executeTool('manage_timelines', { projectId, autoCommit: true, action: 'unpack_compound', itemId: seqOnV2Id }, 'ui'),
    },
    {
      label: 'manage_timelines(insert) into locked V2',
      fn: () => engine.executeTool('manage_timelines', { projectId, autoCommit: true, action: 'insert', timelineId: subId, track: 'V2', startFrame: 120 }, 'ui'),
    },
    {
      label: 'edit_captions(enable) on locked C1',
      fn: () => engine.executeTool('edit_captions', { projectId, autoCommit: true, action: 'enable', captionTrackId: 'C1' }, 'ui'),
    },
  ];
  const lockErrors: string[] = [];
  for (const chk of lockChecks) {
    try {
      await assertRejectsLocked(chk.fn, chk.label);
    } catch (err) {
      lockErrors.push(err instanceof Error ? err.message : String(err));
    }
  }
  assert(lockErrors.length === 0, lockErrors.join('; '));
}

async function testDecodePoolEvictRace(workDir: string): Promise<void> {
  const { ffmpeg } = await getFfmpegBins();
  const vidPath = path.join(workDir, 'evict_race.mp4');
  await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=640x360:rate=30:duration=2',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    vidPath,
  ]);

  const pool = new DualModeVideoDecodePool({
    mode: 'preview',
    maxDecodeWidth: 640,
    maxDecodeHeight: 360,
  });

  try {
    // Fire getFrame and immediately evict the asset before openVideoPipe settles
    const inflight = pool.getFrame('asset_evict_race', vidPath, 10, 30);
    pool.evictAsset('asset_evict_race');
    await inflight.catch(() => undefined);

    const stats = pool.getStats();
    assert(
      stats.cachedFrames === 0,
      `Expected 0 cached frames after concurrent evictAsset, got ${stats.cachedFrames}`,
    );
    assert(
      stats.openPipeCount === 0,
      `Expected 0 open decoder pipes after concurrent evictAsset, got ${stats.openPipeCount} (leaked FFmpeg pipe)`,
    );
  } finally {
    await pool.dispose();
  }
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'shard1_backend_regression'));
  const failures: string[] = [];

  try {
    await testSessionEngineLockedTrackGuards(path.join(workDir, 'session_data'));
    console.log('[PASS] testSessionEngineLockedTrackGuards');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`testSessionEngineLockedTrackGuards: ${msg}`);
    console.error('[FAIL] testSessionEngineLockedTrackGuards:', msg);
  }

  try {
    await testDecodePoolEvictRace(workDir);
    console.log('[PASS] testDecodePoolEvictRace');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`testDecodePoolEvictRace: ${msg}`);
    console.error('[FAIL] testDecodePoolEvictRace:', msg);
  }

  if (failures.length > 0) {
    console.error(`\nRegression suite reproduced ${failures.length} failure(s):\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  console.log('\nAll Shard 1 backend regression checks passed.');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
