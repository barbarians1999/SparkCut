import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { dialog, ipcMain } from 'electron';
import type {
  BundledAudioItem,
  DirectoryWatchRule,
  MulticamSyncRequest,
} from '../../src/app/types';
import { readProject } from '../../src/core/projectStore';
import { extractPcmWindow } from '../../src/media/AudioMixPlanner';
import { SUPPORTED_MEDIA_EXTS } from '../../src/platform/processUtils';
import type { MainIpcContext } from './types';

const AUDIO_FILE_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus']);

async function scanBundledAudioDir(
  dir: string,
  category: 'bgm' | 'sfx',
  urlPrefix: string,
): Promise<BundledAudioItem[]> {
  if (!existsSync(dir)) return [];
  const names = await readdir(dir).catch(() => [] as string[]);
  const items: BundledAudioItem[] = [];
  for (const fileName of names.sort()) {
    const ext = path.extname(fileName).toLowerCase();
    if (!AUDIO_FILE_EXTS.has(ext)) continue;
    const fullPath = path.join(dir, fileName);
    const info = await stat(fullPath).catch(() => null);
    if (!info?.isFile()) continue;
    const baseName = path.basename(fileName, ext);
    items.push({
      id: `library:${category}:${baseName}`,
      name: baseName,
      category,
      path: fullPath,
      url: `${urlPrefix}/${encodeURIComponent(fileName)}`,
    });
  }
  return items;
}

export function registerMediaIpc(ctx: MainIpcContext): void {
  const {
    dirs,
    dataDir,
    tempAudioDir,
    sessionEngine,
    getOwnerWindow,
    getDirectoryWatch,
    getProxyManager,
    getAudioAssetCache,
  } = ctx;

  ipcMain.handle(
    'zrjd:import-files-dialog',
    async (
      _ev,
      projectId: string,
      opts?: { allowMultiple?: boolean; filters?: Array<{ name: string; extensions: string[] }> },
    ) => {
      const ownerWin = getOwnerWindow();
      const dialogOpts: Electron.OpenDialogOptions = {
        title: '导入媒体素材',
        properties: [
          'openFile',
          ...(opts?.allowMultiple !== false ? (['multiSelections'] as const) : []),
        ],
        filters: opts?.filters ?? [
          {
            name: '媒体文件',
            extensions: [
              'mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v',
              'png', 'jpg', 'jpeg', 'jfif', 'webp', 'bmp', 'tiff', 'tif', 'avif', 'heic', 'heif', 'gif', 'svg',
              'mp3', 'wav', 'aac', 'm4a', 'flac', 'ogg', 'opus',
            ],
          },
          { name: '所有文件', extensions: ['*'] },
        ],
      };
      const res = ownerWin
        ? await dialog.showOpenDialog(ownerWin, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts);
      if (res.canceled || res.filePaths.length === 0) {
        return { ok: true, canceled: true, imported: [] };
      }
      try {
        const result = (await sessionEngine.executeTool(
          'import_assets',
          { projectId, paths: res.filePaths, autoCommit: true },
          'ui',
        )) as Record<string, unknown> | null | undefined;
        return {
          ok: result?.ok !== false,
          canceled: false,
          imported: Array.isArray(result?.imported) ? result.imported : [],
          ...(result ?? {}),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(message);
      }
    },
  );

  ipcMain.handle('zrjd:import-folder-dialog', async (_ev, projectId: string) => {
    const ownerWin = getOwnerWindow();
    const dialogOpts: Electron.OpenDialogOptions = {
      title: '选择要导入的媒体文件夹',
      properties: ['openDirectory'],
    };
    const res = ownerWin
      ? await dialog.showOpenDialog(ownerWin, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (res.canceled || res.filePaths.length === 0) {
      return { ok: true, canceled: true, imported: [] };
    }
    const dirPath = res.filePaths[0]!;
    try {
      const result = (await sessionEngine.executeTool(
        'import_folder',
        { projectId, path: dirPath, recursive: true, autoCommit: true },
        'ui',
      )) as Record<string, unknown> | null | undefined;
      return {
        ok: result?.ok !== false,
        canceled: false,
        imported: Array.isArray(result?.imported) ? result.imported : [],
        ...(result ?? {}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(message);
    }
  });

  ipcMain.handle(
    'zrjd:import-asset-paths',
    async (_ev, projectId: string, rawPaths: string[] = []) => {
      const uniquePaths = [
        ...new Set(
          (Array.isArray(rawPaths) ? rawPaths : [])
            .map((p) => (typeof p === 'string' ? p.trim() : ''))
            .filter(Boolean),
        ),
      ];
      if (uniquePaths.length === 0) {
        return { ok: true, imported: [], skippedCount: 0 };
      }
      const targetDirs: string[] = [];
      const mediaFiles: string[] = [];
      let skippedCount = 0;
      for (const targetPath of uniquePaths) {
        try {
          const st = await stat(targetPath);
          if (st.isDirectory()) {
            targetDirs.push(targetPath);
          } else if (st.isFile()) {
            const ext = path.extname(targetPath).toLowerCase();
            if (SUPPORTED_MEDIA_EXTS.has(ext)) {
              mediaFiles.push(targetPath);
            } else {
              skippedCount += 1;
            }
          } else {
            skippedCount += 1;
          }
        } catch {
          skippedCount += 1;
        }
      }

      const allImported: unknown[] = [];
      for (const dirPath of targetDirs) {
        const result = (await sessionEngine.executeTool(
          'import_folder',
          { projectId, path: dirPath, recursive: true, autoCommit: true },
          'ui',
        )) as Record<string, unknown> | null | undefined;
        if (Array.isArray(result?.imported)) {
          allImported.push(...result.imported);
        }
      }
      if (mediaFiles.length > 0) {
        const result = (await sessionEngine.executeTool(
          'import_assets',
          { projectId, paths: mediaFiles, autoCommit: true },
          'ui',
        )) as Record<string, unknown> | null | undefined;
        if (Array.isArray(result?.imported)) {
          allImported.push(...result.imported);
        }
      }
      return {
        ok: true,
        imported: allImported,
        skippedCount,
      };
    },
  );

  ipcMain.handle('zrjd:probe-media', (_ev, source: string, projectId?: string) =>
    sessionEngine.executeTool('probe_media', { source, ...(projectId ? { projectId } : {}) }, 'ui'),
  );

  ipcMain.handle(
    'zrjd:extract-pcm-window',
    async (
      _ev,
      projectId: string,
      timelineId: string,
      windowStartSec: number,
      windowDurationSec: number,
    ) => {
      const doc = await readProject(projectId, dataDir);
      return extractPcmWindow(doc, timelineId, windowStartSec, windowDurationSec, {
        tempDir: tempAudioDir,
      });
    },
  );

  ipcMain.handle('zrjd:list-watch-dirs', (_ev, projectId?: string) => {
    const directoryWatch = getDirectoryWatch();
    return directoryWatch ? directoryWatch.listRules(projectId) : [];
  });

  ipcMain.handle('zrjd:set-watch-dirs', async (_ev, rules: DirectoryWatchRule[] = []) => {
    const directoryWatch = getDirectoryWatch();
    if (!directoryWatch) return [];
    return directoryWatch.setRules(Array.isArray(rules) ? rules : []);
  });

  ipcMain.handle('zrjd:select-watch-dir-dialog', async () => {
    const ownerWin = getOwnerWindow();
    const dialogOpts: Electron.OpenDialogOptions = {
      title: '选择自动入库监听文件夹',
      properties: ['openDirectory'],
    };
    const res = ownerWin
      ? await dialog.showOpenDialog(ownerWin, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true };
    }
    return { canceled: false, dirPath: res.filePaths[0] };
  });

  ipcMain.handle('zrjd:sync-multicam-tracks', async (_ev, req: MulticamSyncRequest) => {
    return sessionEngine.executeTool(
      'sync_multicam',
      { ...(req ?? {}), autoCommit: true },
      'ui',
    );
  });

  ipcMain.handle('zrjd:set-playback-busy', (_ev, busy: boolean) => {
    const isBusy = Boolean(busy);
    getProxyManager()?.setPausedByPlayback(isBusy);
    getAudioAssetCache()?.setPlaybackBusy(isBusy);
    return { ok: true };
  });

  ipcMain.handle(
    'zrjd:request-proxy',
    async (
      _ev,
      assetId: string,
      srcPath: string,
      opts?: boolean | { force?: boolean; priorityFrame?: number },
    ) => {
      const proxyManager = getProxyManager();
      if (!proxyManager) {
        return {
          assetId,
          srcPath,
          proxyPath: null,
          status: 'idle',
          reason: 'proxy-manager-unavailable',
        };
      }
      const parsedOpts = typeof opts === 'boolean' ? { force: opts } : (opts ?? {});
      return proxyManager.enqueueProxy(assetId, srcPath, parsedOpts);
    },
  );

  ipcMain.handle('zrjd:list-bundled-audio', async () => {
    const [bgm, sfx] = await Promise.all([
      scanBundledAudioDir(path.join(dirs.assetsDir, 'audio'), 'bgm', '/assets/audio'),
      scanBundledAudioDir(
        path.join(dirs.assetsDir, 'sound-effects'),
        'sfx',
        '/assets/sound-effects',
      ),
    ]);
    return [...bgm, ...sfx];
  });
}
