import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ipcMain } from 'electron';
import { isPidAlive, readProject, readProjectLock } from '../../src/core/projectStore';
import type { MainIpcContext } from './types';

export function registerProjectIpc(ctx: MainIpcContext): void {
  const { sessionEngine, dataDir, enqueueProjectAudioAssets, getMainWindow } = ctx;

  ipcMain.handle('zrjd:get-status', () => sessionEngine.executeTool('zrjd_status', {}, 'ui'));

  ipcMain.handle('zrjd:list-projects', (_ev, includeDeleted = false) =>
    sessionEngine.executeTool('list_projects', { includeDeleted }, 'ui'),
  );

  ipcMain.handle(
    'zrjd:create-project',
    (_ev, opts: { name: string; fps?: number; width?: number; height?: number }) =>
      sessionEngine.executeTool('create_project', opts, 'ui'),
  );

  ipcMain.handle('zrjd:open-project', async (_ev, projectId: string) => {
    await sessionEngine.executeTool('target_project', { projectId }, 'ui');
    const doc = await readProject(projectId, dataDir);
    enqueueProjectAudioAssets(doc);
    return { ok: true, doc, history: sessionEngine.getUiHistoryStats(projectId) };
  });

  ipcMain.handle(
    'zrjd:delete-project',
    (_ev, projectId: string, opts?: { permanent?: boolean }) =>
      sessionEngine.executeTool(
        'delete_project',
        { projectId, permanent: opts?.permanent === true },
        'ui',
      ),
  );

  ipcMain.handle('zrjd:restore-project', (_ev, projectId: string) =>
    sessionEngine.executeTool('restore_project', { projectId }, 'ui'),
  );

  ipcMain.handle(
    'zrjd:duplicate-project',
    (_ev, projectId: string, opts?: { name?: string }) =>
      sessionEngine.executeTool('duplicate_project', { projectId, ...opts }, 'ui'),
  );

  ipcMain.handle('zrjd:rename-project', (_ev, projectId: string, name: string) =>
    sessionEngine.executeTool('rename_project', { projectId, name }, 'ui'),
  );

  ipcMain.handle('zrjd:get-project-lock', async (_ev, projectId: string) => {
    const lock = await readProjectLock(projectId, dataDir);
    if (!lock) return { locked: false, lock: null, alive: false };
    const alive = isPidAlive(lock.pid);
    return { locked: true, lock, alive };
  });

  ipcMain.handle(
    'zrjd:execute-tool',
    async (_ev, toolName: string, args: Record<string, unknown> = {}) => {
      const payload = { ...args };
      if (payload.autoCommit === undefined && !payload.editSessionId) {
        payload.autoCommit = true;
      }
      return sessionEngine.executeTool(toolName, payload, 'ui');
    },
  );

  ipcMain.handle('zrjd:list-stale-sessions', (_ev, projectId?: string) =>
    sessionEngine.listStaleEditSessions(projectId),
  );

  ipcMain.handle('zrjd:force-release-stale-sessions', async (_ev, projectId?: string) => {
    const res = await sessionEngine.forceReleaseStaleSessions(projectId);
    const mainWindow = getMainWindow();
    for (const affectedPid of res.affectedProjectIds) {
      let revision = 0;
      try {
        const doc = await readProject(affectedPid, dataDir);
        revision = doc.revision;
      } catch {
        // ignore if project cannot be read
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('zrjd:project-committed', {
          projectId: affectedPid,
          revision,
          sessionId: 'force-release-stale',
          summary: '已强制释放挂起会话并解除占用锁',
        });
      }
    }
    return res;
  });

  ipcMain.handle(
    'zrjd:save-canvas-snapshot',
    async (
      _ev,
      payload: { projectId: string; dataUrl: string; frame?: number },
    ): Promise<{ ok: boolean; filePath?: string; error?: string }> => {
      try {
        const dataUrl = String(payload?.dataUrl ?? '');
        const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
        if (!match) return { ok: false, error: '无效的截图数据' };
        const safeProj = String(payload?.projectId ?? 'project').replace(/[^a-zA-Z0-9_-]/g, '_');
        const snapDir = path.join(dataDir, 'projects', safeProj, 'snapshots');
        await mkdir(snapDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const frameTag =
          typeof payload?.frame === 'number' ? `_f${Math.max(0, Math.round(payload.frame))}` : '';
        const outPath = path.join(snapDir, `frame_${stamp}${frameTag}.png`);
        await writeFile(outPath, Buffer.from(match[1]!, 'base64'));
        return { ok: true, filePath: outPath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
