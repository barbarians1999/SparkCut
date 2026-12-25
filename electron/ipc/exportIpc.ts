import os from 'node:os';
import path from 'node:path';
import { dialog, ipcMain } from 'electron';
import type { ExportPreflightParams } from '../../src/app/types';
import { issueExportApprovalToken } from '../../src/server/exportAuth';
import type { MainIpcContext } from './types';

export function registerExportIpc(ctx: MainIpcContext): void {
  const { sessionEngine, getOwnerWindow } = ctx;

  ipcMain.handle('zrjd:save-export-dialog', async (_ev, defaultName: string, ext: string) => {
    const cleanExt = ext.replace(/^\./, '') || 'mp4';
    const ownerWin = getOwnerWindow();
    const saveOpts: Electron.SaveDialogOptions = {
      title: '选择导出保存路径',
      defaultPath: path.join(os.homedir(), 'Videos', `${defaultName}.${cleanExt}`),
      filters: [{ name: cleanExt.toUpperCase(), extensions: [cleanExt] }],
    };
    const res = ownerWin
      ? await dialog.showSaveDialog(ownerWin, saveOpts)
      : await dialog.showSaveDialog(saveOpts);
    return { canceled: res.canceled, filePath: res.filePath };
  });

  ipcMain.handle('zrjd:submit-export', (_ev, params: Record<string, unknown>) =>
    sessionEngine.executeTool('submit_export', params, 'ui'),
  );

  ipcMain.handle('zrjd:submit-render-job', (_ev, params: Record<string, unknown>) =>
    sessionEngine.executeTool('submit_render_job', params, 'ui'),
  );

  ipcMain.handle(
    'zrjd:request-export-approval-token',
    async (_ev, opts?: { projectId?: string; timelineId?: string; reason?: string }) => {
      const detail = opts?.reason?.trim()
        ? `请求内容：${opts.reason.trim()}`
        : '外部 AI 或自动化工具请求执行正式成片导出，是否允许本次单次导出？';
      const ownerWin = getOwnerWindow();
      const dialogOpts: Electron.MessageBoxOptions = {
        type: 'question',
        buttons: ['取消', '确认允许本次导出'],
        defaultId: 0,
        cancelId: 0,
        title: '确认正式导出授权',
        message: '是否授权本次正式成片导出？',
        detail,
        noLink: true,
      };
      const res = ownerWin
        ? await dialog.showMessageBox(ownerWin, dialogOpts)
        : await dialog.showMessageBox(dialogOpts);
      if (res.response !== 1) {
        return { ok: false, approved: false };
      }
      const token = issueExportApprovalToken({
        projectId: opts?.projectId,
        timelineId: opts?.timelineId,
      });
      return { ok: true, approved: true, token };
    },
  );

  ipcMain.handle('zrjd:track-export', (_ev, opts: Record<string, unknown>) =>
    sessionEngine.executeTool('track_export', opts, 'ui'),
  );

  ipcMain.handle('zrjd:verify-export', (_ev, opts: Record<string, unknown>) =>
    sessionEngine.executeTool('verify_export', opts, 'ui'),
  );

  ipcMain.handle(
    'zrjd:read-export-history',
    (_ev, opts?: { limit?: number; projectId?: string }) =>
      sessionEngine.executeTool('read_export_history', opts ?? {}, 'ui'),
  );

  ipcMain.handle('zrjd:export-preview-frames', (_ev, params: Record<string, unknown>) =>
    sessionEngine.executeTool('export_preview_frames', params, 'ui'),
  );

  // Sidecar Exports (Subtitles, FCPXML, Jianying Draft)
  ipcMain.handle('zrjd:export-subtitles', (_ev, params: Record<string, unknown>) =>
    sessionEngine.executeTool('export_subtitles', params, 'ui'),
  );

  ipcMain.handle('zrjd:export-fcpxml', (_ev, params: Record<string, unknown>) =>
    sessionEngine.executeTool('export_fcpxml', params, 'ui'),
  );

  ipcMain.handle('zrjd:export-jianying-draft', (_ev, params: Record<string, unknown>) =>
    sessionEngine.executeTool('export_jianying_draft', params, 'ui'),
  );

  ipcMain.handle('zrjd:detect-jianying-draft-roots', () =>
    sessionEngine.executeTool('detect_jianying_draft_roots', {}, 'ui'),
  );

  ipcMain.handle('zrjd:get-active-export-jobs', (_ev, projectId?: string) =>
    sessionEngine.exportRunner.getActiveExportJobs(projectId),
  );

  ipcMain.handle('zrjd:cancel-export', (_ev, renderId: string) =>
    sessionEngine.exportRunner.cancelRenderJob(renderId),
  );

  ipcMain.handle('zrjd:estimate-export-preflight', (_ev, params: ExportPreflightParams) =>
    sessionEngine.exportRunner.estimateExportPreflight(params),
  );
}
