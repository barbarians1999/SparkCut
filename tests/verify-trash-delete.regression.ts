import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  createProject,
  deleteProject,
  getMetadataIndex,
  getProjectDir,
  getTrashProjectDir,
  listProjects,
} from '../src/core/projectStore';
import { stripIpcErrorPrefix } from '../src/app/utils/formatErrorMessage';
import { SessionEngine } from '../src/server/SessionEngine';
import { TEST_DATA_ROOT, assert, cleanDir } from './test-helpers';

async function expectReject(fn: () => Promise<unknown>, substr: string, label: string): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    assert(msg.includes(substr), `${label}: expected error containing "${substr}", got "${msg}"`);
    return;
  }
  throw new Error(`${label}: expected rejection containing "${substr}", but resolved`);
}

async function testProjectStoreTrashLifecycle(dataDir: string): Promise<void> {
  console.log('=== [1/3] projectStore + MetadataIndex trash delete lifecycle ===');
  const cacheDir = path.join(dataDir, 'cache');

  const p1 = await createProject({ name: 'Trash Direct Project', id: 'proj-trash-1', dataDir });
  assert(existsSync(getProjectDir(p1.id, dataDir)), 'active dir exists after create');

  await deleteProject(p1.id, { hard: false, dataDir });
  assert(!existsSync(getProjectDir(p1.id, dataDir)), 'active dir removed after soft delete');
  assert(existsSync(getTrashProjectDir(p1.id, dataDir)), 'trash dir exists after soft delete');

  const activeAfterSoft = await listProjects({ includeDeleted: false, dataDir });
  assert(!activeAfterSoft.some((p) => p.id === p1.id), 'soft-deleted project hidden from active list');

  const allAfterSoft = await listProjects({ includeDeleted: true, dataDir });
  const trashedEntry = allAfterSoft.find((p) => p.id === p1.id);
  assert(trashedEntry?.deleted === true, 'soft-deleted project appears in includeDeleted list with deleted=true');

  await expectReject(
    () => deleteProject(p1.id, { hard: false, dataDir }),
    '已在回收站中',
    'double soft delete',
  );

  await deleteProject(p1.id, { hard: true, dataDir });
  assert(!existsSync(getTrashProjectDir(p1.id, dataDir)), 'trash dir removed after permanent delete');
  const allAfterHard = await listProjects({ includeDeleted: true, dataDir });
  assert(!allAfterHard.some((p) => p.id === p1.id), 'permanently deleted project absent from listProjects');
  const indexedAfterHard = getMetadataIndex({ cacheDir, dataDir }).listProjects({ includeDeleted: true });
  if (indexedAfterHard) {
    assert(!indexedAfterHard.some((p) => p.id === p1.id), 'permanently deleted project absent from MetadataIndex');
  }

  await expectReject(
    () => deleteProject('proj-nonexistent-xyz', { hard: true, dataDir }),
    '不存在',
    'permanent delete nonexistent id',
  );

  // Permanent delete active project directly
  const p2 = await createProject({ name: 'Active Hard Delete', id: 'proj-hard-active', dataDir });
  await deleteProject(p2.id, { hard: true, dataDir });
  assert(!existsSync(getProjectDir(p2.id, dataDir)), 'active dir removed on direct hard delete');
  const allAfterActiveHard = await listProjects({ includeDeleted: true, dataDir });
  assert(!allAfterActiveHard.some((p) => p.id === p2.id), 'direct hard-deleted project absent from list');

  // Dual-copy safety: fromTrash=true deletes ONLY trash copy and preserves active copy
  const dualOld = await createProject({ name: 'Dual Old Trash', id: 'proj-dual', dataDir });
  await deleteProject(dualOld.id, { hard: false, dataDir });
  await createProject({ name: 'Dual New Active', id: 'proj-dual', dataDir });
  assert(existsSync(getProjectDir('proj-dual', dataDir)), 'new active dual copy exists');
  assert(existsSync(getTrashProjectDir('proj-dual', dataDir)), 'old trash dual copy exists');

  await deleteProject('proj-dual', { hard: true, fromTrash: true, dataDir });
  assert(!existsSync(getTrashProjectDir('proj-dual', dataDir)), 'trash copy deleted when fromTrash=true');
  assert(existsSync(getProjectDir('proj-dual', dataDir)), 'active copy preserved when fromTrash=true');
  const activeAfterDual = await listProjects({ includeDeleted: false, dataDir });
  assert(activeAfterDual.some((p) => p.id === 'proj-dual' && p.name === 'Dual New Active'), 'active dual project intact in list');
}

async function testSessionEngineTrashTools(dataDir: string): Promise<void> {
  console.log('=== [2/3] SessionEngine delete_project & restore_project ===');
  const cacheDir = path.join(dataDir, 'cache');
  const engine = new SessionEngine({ dataDir, cacheDir });
  try {
    const created = (await engine.executeTool(
      'create_project',
      { name: 'Engine Trash Test', id: 'proj-eng-77aabbcc' },
      'ui',
    )) as { id: string; name: string };

    await engine.executeTool('delete_project', { projectId: created.id, permanent: false }, 'ui');
    assert(existsSync(getTrashProjectDir(created.id, dataDir)), 'engine soft-deleted project to trash');

    // Restore using short ID prefix
    await engine.executeTool('restore_project', { projectId: 'proj-eng-77aa' }, 'ui');
    assert(existsSync(getProjectDir(created.id, dataDir)), 'engine restored project by short prefix');

    // Soft-delete again, then test expectedName guard on permanent delete from trash
    await engine.executeTool('delete_project', { projectId: created.id, permanent: false }, 'ui');
    await expectReject(
      () =>
        engine.executeTool(
          'delete_project',
          { projectId: created.id, permanent: true, fromTrash: true, expectedName: 'WRONG_NAME' },
          'ui',
        ),
      '工程名确认不匹配',
      'expectedName mismatch on trashed project',
    );
    assert(existsSync(getTrashProjectDir(created.id, dataDir)), 'trash dir preserved after expectedName mismatch');

    // Permanent delete by short prefix + real expectedName
    await engine.executeTool(
      'delete_project',
      {
        projectId: 'proj-eng-77aa',
        permanent: true,
        fromTrash: true,
        expectedName: 'Engine Trash Test',
      },
      'ui',
    );
    assert(!existsSync(getTrashProjectDir(created.id, dataDir)), 'trash dir purged by short prefix + expectedName');

    // Empty restore_project guard
    await expectReject(
      () => engine.executeTool('restore_project', { projectId: '   ' }, 'ui'),
      '请指定要恢复的工程 ID',
      'empty restore_project guard',
    );
  } finally {
    await engine.dispose();
  }
}

function testStripIpcErrorPrefix(): void {
  console.log('=== [3/3] stripIpcErrorPrefix tests ===');
  const raw = `Error invoking remote method 'zrjd:delete-project': Error: 工程 "proj-3a82f28f" 不存在。`;
  assert(
    stripIpcErrorPrefix(raw) === '工程 "proj-3a82f28f" 不存在。',
    `unexpected stripped output: ${stripIpcErrorPrefix(raw)}`,
  );
  assert(
    stripIpcErrorPrefix('普通中文提示') === '普通中文提示',
    'plain Chinese message unchanged',
  );
  assert(
    stripIpcErrorPrefix('Plain English error') === 'Plain English error',
    'plain English message unchanged',
  );
  const nested = `Error invoking remote method 'a': Error invoking remote method 'b': TypeError: Bad input`;
  assert(
    stripIpcErrorPrefix(nested) === 'Bad input',
    `nested IPC prefix stripped cleanly, got: ${stripIpcErrorPrefix(nested)}`,
  );
}

async function main(): Promise<void> {
  const dataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'trash-delete-regression'));
  await testProjectStoreTrashLifecycle(dataDir);
  await testSessionEngineTrashTools(dataDir);
  testStripIpcErrorPrefix();
  console.log('\nPASS: All trash delete regression checks passed.');
}

main().catch((err) => {
  console.error('FAIL: verify-trash-delete.regression.ts:', err);
  process.exit(1);
});
