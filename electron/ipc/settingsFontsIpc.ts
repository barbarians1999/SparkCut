import { existsSync, readFileSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { dialog, ipcMain, shell } from 'electron';
import type { AppSettings, LocalAiCapability } from '../../src/app/types';
import { ALL_LOCAL_AI_CAPABILITIES } from '../../src/ai/workerSupervisor';
import { cleanupOrphanTempFiles } from '../../src/core/projectStore';
import { sharedFontRegistry } from '../../src/layers/FontRegistry';
import { probeHwPolicy } from '../../src/platform/index';
import { isOrphanTempFilename } from '../../src/platform/processUtils';
import type { MainIpcContext } from './types';

export const DEFAULT_APP_SETTINGS: AppSettings = {
  skinFamily: 'prism',
  skinModePref: 'dark',
  locale: 'zh',
  shortcutPreset: 'jianying',
  previewQualityMode: 'smooth',
  proxyResolution: '720p',
  proxyMaxGb: 10,
  proxyTtlDays: 30,
  stripPrivacyMetadata: true,
  autoQaAfterExport: false,
  recentExportHistoryLimit: 100,
  disabledAiCapabilities: [],
  closeBehavior: 'ask',
  autoCheckUpdate: true,
};

const VALID_AI_CAPABILITIES = new Set<LocalAiCapability>(ALL_LOCAL_AI_CAPABILITIES);

export function normalizeAppSettings(raw: unknown): AppSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Partial<AppSettings>) : {};
  const skinFamily =
    obj.skinFamily === 'liquid-glass' ||
    obj.skinFamily === 'constructivism' ||
    obj.skinFamily === 'studio' ||
    obj.skinFamily === 'minimalism' ||
    obj.skinFamily === 'prism'
      ? obj.skinFamily
      : 'prism';
  const skinModePref =
    obj.skinModePref === 'system' || obj.skinModePref === 'light' ? obj.skinModePref : 'dark';
  const locale = obj.locale === 'en' ? 'en' : 'zh';
  const shortcutPreset =
    obj.shortcutPreset === 'premiere' || obj.shortcutPreset === 'custom'
      ? obj.shortcutPreset
      : 'jianying';
  const previewQualityMode = obj.previewQualityMode === 'original' ? 'original' : 'smooth';
  const proxyResolution = obj.proxyResolution === '540p' ? '540p' : '720p';
  const proxyMaxGb =
    typeof obj.proxyMaxGb === 'number' && Number.isFinite(obj.proxyMaxGb) && obj.proxyMaxGb >= 0
      ? obj.proxyMaxGb
      : 10;
  const proxyTtlDays =
    typeof obj.proxyTtlDays === 'number' &&
    Number.isFinite(obj.proxyTtlDays) &&
    obj.proxyTtlDays >= 0
      ? obj.proxyTtlDays
      : 30;
  const stripPrivacyMetadata =
    typeof obj.stripPrivacyMetadata === 'boolean' ? obj.stripPrivacyMetadata : true;
  const autoQaAfterExport =
    typeof obj.autoQaAfterExport === 'boolean' ? obj.autoQaAfterExport : false;
  const recentExportHistoryLimit =
    typeof obj.recentExportHistoryLimit === 'number' &&
    Number.isFinite(obj.recentExportHistoryLimit) &&
    obj.recentExportHistoryLimit >= 1
      ? Math.round(obj.recentExportHistoryLimit)
      : 100;
  const autoAsrOnImport =
    typeof obj.autoAsrOnImport === 'boolean' ? obj.autoAsrOnImport : undefined;
  const disabledAiCapabilities = Array.isArray(obj.disabledAiCapabilities)
    ? obj.disabledAiCapabilities.filter(
        (c): c is LocalAiCapability =>
          typeof c === 'string' && VALID_AI_CAPABILITIES.has(c as LocalAiCapability),
      )
    : [];
  const updateRepoOverride =
    typeof obj.updateRepoOverride === 'string' && obj.updateRepoOverride.trim()
      ? obj.updateRepoOverride.trim()
      : undefined;
  const closeBehavior =
    obj.closeBehavior === 'hide' || obj.closeBehavior === 'quit' ? obj.closeBehavior : 'ask';
  const autoCheckUpdate =
    typeof obj.autoCheckUpdate === 'boolean' ? obj.autoCheckUpdate : true;

  return {
    skinFamily,
    skinModePref,
    locale,
    shortcutPreset,
    ...(obj.customKeymap && typeof obj.customKeymap === 'object'
      ? { customKeymap: obj.customKeymap }
      : {}),
    previewQualityMode,
    proxyResolution,
    proxyMaxGb,
    proxyTtlDays,
    stripPrivacyMetadata,
    autoQaAfterExport,
    recentExportHistoryLimit,
    ...(autoAsrOnImport !== undefined ? { autoAsrOnImport } : {}),
    disabledAiCapabilities,
    ...(updateRepoOverride ? { updateRepoOverride } : {}),
    closeBehavior,
    autoCheckUpdate,
  };
}

export function loadAppSettingsSync(settingsPath: string): AppSettings {
  if (!existsSync(settingsPath)) return { ...DEFAULT_APP_SETTINGS };
  try {
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as unknown;
    return normalizeAppSettings(raw);
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

export async function sweepStartupOrphanTemps(
  dataDir: string,
  cacheDir: string,
  tempAudioDir: string,
): Promise<void> {
  await cleanupOrphanTempFiles({ dataDir, cacheDir, maxAgeMs: 0 }).catch(() => {});

  const sweepMatches = async (dir: string, maxDepth: number, maxAgeMs: number, cleanAllFiles = false) => {
    if (maxDepth < 0 || !existsSync(dir)) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const now = Date.now();
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await sweepMatches(full, maxDepth - 1, maxAgeMs, cleanAllFiles);
      } else if (ent.isFile() && (cleanAllFiles || isOrphanTempFilename(ent.name))) {
        const st = await stat(full).catch(() => null);
        if (st && now - st.mtimeMs >= maxAgeMs) {
          await unlink(full).catch(() => {});
        }
      }
    }
  };

  await Promise.all([
    sweepMatches(path.join(dataDir, 'exports'), 2, 0, false),
    sweepMatches(path.join(cacheDir, 'audio-cache'), 1, 0, false),
    sweepMatches(tempAudioDir, 1, 5 * 60 * 1000, true),
  ]);
}

export async function scanOrphanTmpStats(
  cacheDir: string,
  dataDir: string,
  tempAudioDir: string,
): Promise<{ count: number; bytes: number }> {
  let count = 0;
  let bytes = 0;
  const dirs = [
    path.join(cacheDir, 'proxies'),
    path.join(cacheDir, 'filmstrips'),
    path.join(cacheDir, 'waveforms'),
    path.join(cacheDir, 'audio-cache'),
    path.join(cacheDir, 'image-compat'),
    path.join(dataDir, 'exports'),
    tempAudioDir,
  ];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (dir !== tempAudioDir && !isOrphanTempFilename(name)) continue;
      const st = await stat(path.join(dir, name)).catch(() => null);
      if (!st?.isFile()) continue;
      count += 1;
      bytes += st.size;
    }
  }
  return { count, bytes };
}

export function registerSettingsFontsIpc(ctx: MainIpcContext): void {
  const {
    dirs,
    adapter,
    dataDir,
    cacheDir,
    tempAudioDir,
    managedTestRoot,
    isSmokeMode,
    fontStore,
    getOwnerWindow,
    getAssetServer,
    getHttpMcp,
    getProxyManager,
    getAudioAssetCache,
    getAppSettings,
    updateAppSettings,
    syncImportedFontsToRegistry,
    getActiveProjectMediaPaths,
    evictActiveProjectDecodeCache,
  } = ctx;

  ipcMain.handle('zrjd:get-runtime-config', () => {
    const assetServer = getAssetServer();
    const httpMcp = getHttpMcp();
    return {
      decodeBaseUrl: assetServer?.baseUrl ?? '',
      decodeToken: assetServer?.token ?? '',
      smokeMode: isSmokeMode,
      mcpEndpoint: httpMcp?.endpoint ?? '',
      dataDir,
      cacheDir,
      managedTestRoot,
      appVersion: dirs.appVersion,
      platform: adapter.platform,
    };
  });

  ipcMain.handle('zrjd:get-hw-policy', () => probeHwPolicy());
  ipcMain.handle('zrjd:get-font-dirs', () => adapter.getFontSearchDirs());

  ipcMain.handle('zrjd:get-app-settings', () => getAppSettings());

  ipcMain.handle('zrjd:update-app-settings', (_ev, patch: Partial<AppSettings> = {}) =>
    updateAppSettings(patch),
  );

  ipcMain.handle('zrjd:get-proxy-stats', async () => {
    const audioAssetCache = getAudioAssetCache();
    const proxyManager = getProxyManager();
    const appSettings = getAppSettings();
    const audioStats = audioAssetCache
      ? await audioAssetCache.getStats()
      : {
          count: 0,
          bytes: 0,
          maxBytes: 0,
          activeExtractions: 0,
          queuedCount: 0,
          orphanTmp: { count: 0, bytes: 0 },
        };

    if (!proxyManager) {
      const orphanTmp = await scanOrphanTmpStats(cacheDir, dataDir, tempAudioDir);
      return {
        cacheRoot: cacheDir,
        proxies: {
          count: 0,
          bytes: 0,
          maxBytes: appSettings.proxyMaxGb * 1024 * 1024 * 1024,
          ttlDays: appSettings.proxyTtlDays,
          resolution: appSettings.proxyResolution,
        },
        filmstrips: { count: 0, bytes: 0 },
        waveforms: { count: 0, bytes: 0 },
        audioCache: {
          count: audioStats.count,
          bytes: audioStats.bytes,
          maxBytes: audioStats.maxBytes,
        },
        orphanTmp,
        totalBytes: orphanTmp.bytes + audioStats.bytes,
      };
    }
    const baseStats = await proxyManager.getCacheStats(cacheDir);
    return {
      ...baseStats,
      audioCache: {
        count: audioStats.count,
        bytes: audioStats.bytes,
        maxBytes: audioStats.maxBytes,
      },
      orphanTmp: {
        count: baseStats.orphanTmp.count + audioStats.orphanTmp.count,
        bytes: baseStats.orphanTmp.bytes + audioStats.orphanTmp.bytes,
      },
      totalBytes: baseStats.totalBytes + audioStats.bytes + audioStats.orphanTmp.bytes,
    };
  });

  ipcMain.handle(
    'zrjd:cleanup-caches',
    async (
      _ev,
      scope: 'inactive' | 'all' | 'non-active' | 'all-proxies' | 'thumbnails' | 'audio-cache' = 'inactive',
    ) => {
      const proxyManager = getProxyManager();
      const audioAssetCache = getAudioAssetCache();

      if (scope === 'audio-cache') {
        if (!audioAssetCache) return { removed: 0, freedBytes: 0 };
        return audioAssetCache.cleanup('all', []);
      }

      if (scope === 'thumbnails') {
        let removed = 0;
        let freedBytes = 0;
        for (const sub of ['filmstrips', 'waveforms']) {
          const dir = path.join(cacheDir, sub);
          const files = await readdir(dir).catch(() => [] as string[]);
          for (const name of files) {
            const full = path.join(dir, name);
            const info = await stat(full).catch(() => null);
            if (!info?.isFile()) continue;
            try {
              await unlink(full);
              removed += 1;
              freedBytes += info.size;
            } catch {
              // ignore
            }
          }
        }
        return { removed, freedBytes };
      }

      const activePaths = await getActiveProjectMediaPaths();
      if (scope === 'all') {
        const proxyRes = proxyManager
          ? await proxyManager.cleanupCaches('all', [])
          : { removed: 0, freedBytes: 0 };
        const audioRes = audioAssetCache
          ? await audioAssetCache.cleanup('all', [])
          : { removed: 0, freedBytes: 0 };
        await evictActiveProjectDecodeCache();
        return {
          removed: proxyRes.removed + audioRes.removed,
          freedBytes: proxyRes.freedBytes + audioRes.freedBytes,
        };
      }

      if (scope === 'all-proxies') {
        if (!proxyManager) return { removed: 0, freedBytes: 0 };
        const res = await proxyManager.cleanupCaches('all', []);
        await evictActiveProjectDecodeCache();
        return res;
      }

      const proxyRes = proxyManager
        ? await proxyManager.cleanupCaches('inactive', activePaths)
        : { removed: 0, freedBytes: 0 };
      const audioRes = audioAssetCache
        ? await audioAssetCache.cleanup('inactive', activePaths)
        : { removed: 0, freedBytes: 0 };
      return {
        removed: proxyRes.removed + audioRes.removed,
        freedBytes: proxyRes.freedBytes + audioRes.freedBytes,
      };
    },
  );

  // Cross-project Global Fonts
  ipcMain.handle('zrjd:list-imported-fonts', () => fontStore.listFonts());

  ipcMain.handle('zrjd:import-fonts-dialog', async () => {
    const ownerWin = getOwnerWindow();
    const openOpts: Electron.OpenDialogOptions = {
      title: '导入本地字体（所有工程通用）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '字体文件', extensions: ['ttf', 'otf', 'ttc'] }],
    };
    const res = ownerWin
      ? await dialog.showOpenDialog(ownerWin, openOpts)
      : await dialog.showOpenDialog(openOpts);
    if (res.canceled || res.filePaths.length === 0) {
      return {
        canceled: true,
        imported: [],
        skippedDuplicates: 0,
        errors: [],
        fonts: await fontStore.listFonts(),
      };
    }
    const result = await fontStore.importFontFiles(res.filePaths);
    await syncImportedFontsToRegistry();
    return { canceled: false, ...result };
  });

  ipcMain.handle('zrjd:import-font-files', async (_ev, paths: readonly string[]) => {
    const result = await fontStore.importFontFiles(paths);
    await syncImportedFontsToRegistry();
    return result;
  });

  ipcMain.handle('zrjd:remove-imported-font', async (_ev, id: string) => {
    const result = await fontStore.removeFont(id);
    if (result.ok) {
      sharedFontRegistry.unregisterImportedFont(id);
    }
    return result;
  });

  ipcMain.handle('zrjd:list-system-fonts', (_ev, refresh = false) =>
    fontStore.listSystemFonts(Boolean(refresh)),
  );

  ipcMain.handle('zrjd:reveal-in-explorer', (_ev, targetPath: string) => {
    if (!targetPath) return { ok: false };
    shell.showItemInFolder(path.resolve(targetPath));
    return { ok: true };
  });

  ipcMain.handle('zrjd:open-external-url', async (_ev, url: string) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
      return { ok: false, error: '无效的外部链接地址' };
    }
    try {
      await shell.openExternal(url.trim());
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}
