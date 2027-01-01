import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app, type BrowserWindow } from 'electron';
import type { AppSettings, CliInstallResult } from '../src/app/types';
import { aiWorkerSupervisor } from '../src/ai/workerSupervisor';
import { buildWindowsCliShims } from '../src/cli/windowsShims';
import {
  resolveManagedTestRoot,
  resolveRebuildableCacheRoot,
  resolveUserDataRoot,
} from '../src/core/paths';
import {
  applyPlayheadUpdate,
  loadPlayheadStateMapSync,
  removeProjectPlayheadFromMap,
  savePlayheadStateMapAtomic,
  type PlayheadStateMap,
  type ProjectPlayheadSnapshot,
} from '../src/core/playheadStateStore';
import { atomicWriteFile, readProject } from '../src/core/projectStore';
import type { ProjectDoc } from '../src/core/types';
import { sharedFontRegistry } from '../src/layers/FontRegistry';
import { AudioAssetCache } from '../src/media/AudioAssetCache';
import { ProxyManager } from '../src/media/ProxyManager';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { getPlatformAdapter } from '../src/platform/index';
import { readPackageVersion } from '../src/platform/processUtils';
import { getSharedImportedFontStore, type ImportedFontRecord } from '../src/server/ImportedFontStore';
import {
  DEFAULT_MCP_PORT,
  readOrCreatePersistentMcpToken,
  startHttpMcpServer,
  type HttpMcpServerHandle,
} from '../src/server/McpServer';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  DEFAULT_ASSET_SERVER_PORT,
  startLocalAssetServer,
  type LocalAssetServerHandle,
} from './assetServer';
import { DirectoryWatchController } from './directoryWatch';
import { runHeadlessExportMode } from './headlessWorker';
import { registerAiIpc } from './ipc/aiIpc';
import { registerExportIpc } from './ipc/exportIpc';
import { migrateOutdatedMcpClients, registerMcpUpdaterIpc } from './ipc/mcpUpdaterIpc';
import { registerMediaIpc } from './ipc/mediaIpc';
import { registerProjectIpc } from './ipc/projectIpc';
import {
  loadAppSettingsSync,
  normalizeAppSettings,
  registerSettingsFontsIpc,
  sweepStartupOrphanTemps,
} from './ipc/settingsFontsIpc';
import type { MainAppDirs, MainIpcContext } from './ipc/types';
import { createWindowLifecycleController } from './ipc/windowLifecycle';

function parseArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

const isHeadlessExport = process.argv.includes('--headless-export');
const headlessJobPath = parseArgValue('--job');
const isSmokeMode = process.env.ZRJD_SMOKE === '1';
const isAutomatedCdpMode = process.argv.some((a) => a.startsWith('--remote-debugging-port'));

if (process.platform === 'win32') {
  app.setAppUserModelId('org.sparkcut.app');
}

if (isHeadlessExport) {
  const hasExplicitUserData =
    Boolean(parseArgValue('--user-data-dir')) ||
    process.argv.some((a) => a.startsWith('--user-data-dir='));
  if (!hasExplicitUserData) {
    const isolatedProfileDir = headlessJobPath
      ? path.join(path.dirname(headlessJobPath), 'electron-profile')
      : path.join(os.tmpdir(), `zrjd2-headless-profile-${process.pid}`);
    app.setPath('userData', isolatedProfileDir);
  }
}

function resolvePaths(): MainAppDirs {
  const electronDir = import.meta.dirname ?? process.cwd();
  const appRoot = path.resolve(electronDir, '..');
  const envAppRoot = process.env.ZRJD_APP_ROOT?.trim();
  const sourceRoot = envAppRoot && existsSync(envAppRoot) ? path.resolve(envAppRoot) : appRoot;
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const assetsDir =
    resourcesPath && existsSync(path.join(resourcesPath, 'assets'))
      ? path.join(resourcesPath, 'assets')
      : existsSync(path.join(appRoot, 'assets'))
        ? path.join(appRoot, 'assets')
        : path.join(sourceRoot, 'assets');
  const publicDir =
    resourcesPath && existsSync(path.join(resourcesPath, 'public'))
      ? path.join(resourcesPath, 'public')
      : existsSync(path.join(appRoot, 'public'))
        ? path.join(appRoot, 'public')
        : path.join(sourceRoot, 'public');

  const appVersion = readPackageVersion(existsSync(path.join(appRoot, 'package.json')) ? appRoot : sourceRoot);

  return {
    appRoot,
    appVersion,
    distDir: path.join(appRoot, 'dist'),
    assetsDir,
    publicDir,
    preloadPath: path.join(electronDir, 'preload.cjs'),
  };
}

function resolveCliEntryPath(appRoot: string): string | null {
  const envAppRoot = process.env.ZRJD_APP_ROOT?.trim();
  const sourceRoot = envAppRoot && existsSync(envAppRoot) ? path.resolve(envAppRoot) : appRoot;
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...(resourcesPath ? [path.join(resourcesPath, 'cli', 'scut.mjs')] : []),
    path.join(appRoot, 'dist-cli', 'scut.mjs'),
    ...(sourceRoot !== appRoot ? [path.join(sourceRoot, 'dist-cli', 'scut.mjs')] : []),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

async function addWindowsUserPathEntry(binDir: string): Promise<boolean> {
  const psRoot = process.env.SystemRoot?.trim();
  const psExe = psRoot
    ? path.join(psRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const script = [
    '$target = $env:ZRJD_CLI_BIN_DIR',
    'if (-not $target) { exit 1 }',
    "$current = [Environment]::GetEnvironmentVariable('Path', 'User')",
    '$parts = @()',
    "if ($current) { $parts = $current -split ';' | Where-Object { $_ -and $_.Trim() -ne '' } }",
    '$exists = $false',
    "foreach ($p in $parts) { if ($p.TrimEnd('\\') -ieq $target.TrimEnd('\\')) { $exists = $true; break } }",
    'if (-not $exists) {',
    "  $next = if ($parts.Count -gt 0) { ($parts + $target) -join ';' } else { $target }",
    "  [Environment]::SetEnvironmentVariable('Path', $next, 'User')",
    '}',
  ].join('; ');
  return new Promise<boolean>((resolve) => {
    const child = spawn(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, ZRJD_CLI_BIN_DIR: binDir },
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

export async function installCliToPath(appRoot: string): Promise<CliInstallResult> {
  const cliEntry = resolveCliEntryPath(appRoot);
  if (!cliEntry) {
    return {
      ok: false,
      binPath: '',
      message: '未找到命令行入口文件 (scut.mjs)，请先执行构建或重新安装软件。',
    };
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    const binDir = path.join(localAppData, 'ZuorenJiandao2', 'bin');
    const binPath = path.join(binDir, 'scut.cmd');
    const ps1Path = path.join(binDir, 'scut.ps1');
    const legacyBinPath = path.join(binDir, 'zrjd.cmd');
    const legacyPs1Path = path.join(binDir, 'zrjd.ps1');
    await mkdir(binDir, { recursive: true });
    await rm(legacyBinPath, { force: true }).catch(() => undefined);
    await rm(legacyPs1Path, { force: true }).catch(() => undefined);
    const { cmdBody, ps1Body } = buildWindowsCliShims(cliEntry, process.execPath);
    await writeFile(binPath, cmdBody, 'utf8');
    await writeFile(ps1Path, ps1Body, 'utf8');
    const pathUpdated = await addWindowsUserPathEntry(binDir);
    if (pathUpdated && !(process.env.PATH ?? '').toLowerCase().includes(binDir.toLowerCase())) {
      process.env.PATH = `${binDir};${process.env.PATH ?? ''}`;
    }
    return {
      ok: true,
      binPath,
      targetPath: cliEntry,
      pathUpdated,
      message: pathUpdated
        ? `已安装 scut 命令到 ${binPath} 并写入用户环境变量 PATH，重开终端即可直接使用 scut。`
        : `已生成 ${binPath}；请将 ${binDir} 加入系统 PATH 环境变量后在终端使用。`,
    };
  }

  const binDir = path.join(os.homedir(), '.local', 'bin');
  const binPath = path.join(binDir, 'scut');
  const legacyBinPath = path.join(binDir, 'zrjd');
  await mkdir(binDir, { recursive: true });
  await rm(binPath, { force: true }).catch(() => undefined);
  await rm(legacyBinPath, { force: true }).catch(() => undefined);
  const escapedCli = cliEntry.replace(/'/g, "'\\''");
  const escapedExec = process.execPath.replace(/'/g, "'\\''");
  const shBody = [
    '#!/usr/bin/env sh',
    'if command -v node >/dev/null 2>&1; then',
    `  exec node '${escapedCli}' "$@"`,
    'else',
    '  export ELECTRON_RUN_AS_NODE=1',
    `  exec '${escapedExec}' '${escapedCli}' "$@"`,
    'fi',
    '',
  ].join('\n');
  await writeFile(binPath, shBody, { encoding: 'utf8', mode: 0o755 });
  await chmod(binPath, 0o755);
  const pathHasLocalBin = (process.env.PATH ?? '').split(':').some((p) => path.resolve(p) === path.resolve(binDir));
  return {
    ok: true,
    binPath,
    targetPath: cliEntry,
    pathUpdated: pathHasLocalBin,
    message: pathHasLocalBin
      ? `已安装 scut 命令到 ${binPath}，终端可直接运行 scut。`
      : `已安装 scut 命令到 ${binPath}；若终端提示未找到命令，请将 ~/.local/bin 加入 PATH。`,
  };
}

async function runDesktopApp(): Promise<void> {
  const dirs = resolvePaths();
  const adapter = getPlatformAdapter();
  const dataDir = resolveUserDataRoot();
  const settingsPath = path.join(dataDir, 'app-settings.json');
  const playheadStatePath = path.join(dataDir, 'project-playheads.json');
  const tempAudioDir = path.join(os.tmpdir(), 'zrjd2-audio-chunks');
  const cacheDir = resolveRebuildableCacheRoot();
  const managedTestRoot = resolveManagedTestRoot();

  let appSettings = loadAppSettingsSync(settingsPath);
  let playheadStates: PlayheadStateMap = loadPlayheadStateMapSync(playheadStatePath);
  aiWorkerSupervisor.setDisabledCapabilities(appSettings.disabledAiCapabilities ?? []);

  let mainWindow: BrowserWindow | null = null;
  let httpMcp: HttpMcpServerHandle | null = null;
  let assetServer: LocalAssetServerHandle | null = null;
  let decodePool: DualModeVideoDecodePool | null = null;
  let proxyManager: ProxyManager | null = null;
  let audioAssetCache: AudioAssetCache | null = null;
  let directoryWatch: DirectoryWatchController | null = null;
  let unsubExportProgress: (() => void) | null = null;
  let settingsWriteQueue: Promise<unknown> = Promise.resolve();
  let playheadWriteQueue: Promise<unknown> = Promise.resolve();
  const activeMediaAbortControllers = new Set<AbortController>();

  const fontStore = getSharedImportedFontStore({ dataDir });

  const enqueueProjectAudioAssets = (doc: ProjectDoc): void => {
    if (!audioAssetCache) return;
    const timelineSources = new Set<string>();
    const timelineAssetIds = new Set<string>();
    const entries: Array<{ srcPath: string; priority: number; hasAudio?: boolean }> = [];

    const activeTl = doc.timelines[doc.activeTimelineId];
    if (activeTl) {
      for (const item of Object.values(activeTl.items)) {
        if (item.kind !== 'audio' && item.kind !== 'video') continue;
        if (item.disabled === true || item.pictureDisabled === true) continue;
        if (item.sourceAssetId) timelineAssetIds.add(item.sourceAssetId);
        if (item.src) {
          timelineSources.add(item.src);
          entries.push({ srcPath: item.src, priority: 0 });
        }
        if (item.denoisedSrc) {
          timelineSources.add(item.denoisedSrc);
          entries.push({ srcPath: item.denoisedSrc, priority: 0 });
        }
      }
    }

    for (const asset of Object.values(doc.media)) {
      if (asset.hasAudio === false) continue;
      if (asset.kind !== 'video' && asset.kind !== 'audio') continue;
      if (!asset.src) continue;
      const isOnTimeline = timelineAssetIds.has(asset.id) || timelineSources.has(asset.src);
      entries.push({
        srcPath: asset.src,
        priority: isOnTimeline ? 0 : 100,
        hasAudio: asset.hasAudio,
      });
    }

    if (entries.length > 0) {
      audioAssetCache.enqueueAssets(entries);
    }
  };

  const sessionEngine = new SessionEngine({
    dataDir,
    cacheDir,
    onProjectCommitted: (event) => {
      if (event.suppressUiReload === true) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('zrjd:project-committed', event);
      }
    },
    onAssetsImported: ({ assets }) => {
      if (!audioAssetCache || assets.length === 0) return;
      const entries = assets
        .filter((a) => a.hasAudio !== false && (a.kind === 'video' || a.kind === 'audio') && a.src)
        .map((a) => ({ srcPath: a.src, priority: 50, hasAudio: a.hasAudio }));
      if (entries.length > 0) {
        audioAssetCache.enqueueAssets(entries);
      }
    },
  });

  const syncImportedFontsToRegistry = async (): Promise<ImportedFontRecord[]> => {
    const records = await fontStore.listFonts();
    sharedFontRegistry.registerImportedFonts(
      records.map((rec) => ({
        ...rec,
        filePath: path.join(fontStore.fontsDir, rec.storedFilename),
      })),
      assetServer?.baseUrl ?? '',
      assetServer?.token ?? '',
    );
    return records;
  };

  const getActiveProjectMediaPaths = async (): Promise<string[]> => {
    const activeId = sessionEngine.getActiveProjectId();
    if (!activeId) return [];
    try {
      const doc = await readProject(activeId, dataDir);
      const paths: string[] = [];
      for (const asset of Object.values(doc.media)) {
        if (asset.src) paths.push(asset.src);
        if (asset.originalFilePath) paths.push(asset.originalFilePath);
      }
      for (const tl of Object.values(doc.timelines)) {
        for (const item of Object.values(tl.items)) {
          if (item.src) paths.push(item.src);
          if (item.denoisedSrc) paths.push(item.denoisedSrc);
        }
      }
      return paths;
    } catch {
      return [];
    }
  };

  const evictActiveProjectDecodeCache = async (): Promise<void> => {
    if (!decodePool) return;
    for (const st of proxyManager?.getAllStatuses() ?? []) {
      decodePool.evictAsset(st.assetId);
    }
    const activeId = sessionEngine.getActiveProjectId();
    if (!activeId) return;
    try {
      const doc = await readProject(activeId, dataDir);
      for (const assetId of Object.keys(doc.media)) {
        decodePool.evictAsset(assetId);
      }
    } catch {
      // ignore
    }
  };

  const disposeRuntimeResources = async (): Promise<void> => {
    if (proxyManager) {
      proxyManager.dispose();
      proxyManager = null;
    }
    if (audioAssetCache) {
      await audioAssetCache.dispose().catch(() => {});
      audioAssetCache = null;
    }
    if (directoryWatch) {
      directoryWatch.dispose();
      directoryWatch = null;
    }
    if (unsubExportProgress) {
      unsubExportProgress();
      unsubExportProgress = null;
    }
    if (decodePool) {
      await decodePool.dispose().catch(() => {});
      decodePool = null;
    }
    if (httpMcp) {
      await httpMcp.close().catch(() => {});
      httpMcp = null;
    }
    if (assetServer) {
      await assetServer.close().catch(() => {});
      assetServer = null;
    }
    await playheadWriteQueue.catch(() => {});
  };

  let lifecycle!: ReturnType<typeof createWindowLifecycleController>;

  const enqueuePlayheadPersist = (): void => {
    const snapshotToWrite = playheadStates;
    playheadWriteQueue = playheadWriteQueue
      .catch(() => {})
      .then(async () => {
        await savePlayheadStateMapAtomic(playheadStatePath, snapshotToWrite);
      })
      .catch(() => {});
  };

  const getPlayheadStates = (): PlayheadStateMap => ({ ...playheadStates });

  const getProjectPlayheadState = (projectId: string): ProjectPlayheadSnapshot | null =>
    playheadStates[projectId] ?? null;

  const saveProjectPlayheadState = async (
    projectId: string,
    timelineId: string,
    frame: number,
  ): Promise<ProjectPlayheadSnapshot | null> => {
    if (!projectId || !timelineId) return null;
    const { nextMap, snapshot } = applyPlayheadUpdate(playheadStates, projectId, timelineId, frame);
    playheadStates = nextMap;
    enqueuePlayheadPersist();
    await playheadWriteQueue.catch(() => {});
    return snapshot;
  };

  const clearProjectPlayheadState = async (projectId: string): Promise<void> => {
    if (!projectId) return;
    const nextMap = removeProjectPlayheadFromMap(playheadStates, projectId);
    if (nextMap === playheadStates) return;
    playheadStates = nextMap;
    enqueuePlayheadPersist();
    await playheadWriteQueue.catch(() => {});
  };

  const updateAppSettings = (patch: Partial<AppSettings> = {}): Promise<AppSettings> => {
    const next = settingsWriteQueue.catch(() => {}).then(async () => {
      const prevQuality = appSettings.previewQualityMode;
      const prevResolution = appSettings.proxyResolution;
      const prevMaxGb = appSettings.proxyMaxGb;
      const prevTtl = appSettings.proxyTtlDays;

      appSettings = normalizeAppSettings({ ...appSettings, ...patch });
      aiWorkerSupervisor.setDisabledCapabilities(appSettings.disabledAiCapabilities ?? []);
      await atomicWriteFile(settingsPath, `${JSON.stringify(appSettings, null, 2)}\n`);
      lifecycle.refreshTrayMenu();

      if (proxyManager) {
        if (appSettings.previewQualityMode !== prevQuality) {
          proxyManager.setPreviewQualityMode(appSettings.previewQualityMode);
          await evictActiveProjectDecodeCache();
        }
        if (appSettings.proxyResolution !== prevResolution) {
          proxyManager.setProxyResolution(appSettings.proxyResolution);
          await evictActiveProjectDecodeCache();
        }
        if (appSettings.proxyMaxGb !== prevMaxGb || appSettings.proxyTtlDays !== prevTtl) {
          proxyManager.setRetentionPolicy({
            proxyMaxGb: appSettings.proxyMaxGb,
            proxyTtlDays: appSettings.proxyTtlDays,
          });
          const activePaths = await getActiveProjectMediaPaths();
          void proxyManager.cleanupCaches('auto', activePaths).catch(() => {});
        }
      }
      return appSettings;
    });
    settingsWriteQueue = next;
    return next;
  };

  const ipcCtx: MainIpcContext = {
    dirs,
    adapter,
    dataDir,
    cacheDir,
    tempAudioDir,
    settingsPath,
    managedTestRoot,
    isSmokeMode,
    isAutomatedCdpMode,
    sessionEngine,
    fontStore,
    getMainWindow: () => mainWindow,
    getOwnerWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined),
    getAssetServer: () => assetServer,
    getHttpMcp: () => httpMcp,
    getDecodePool: () => decodePool,
    getProxyManager: () => proxyManager,
    getAudioAssetCache: () => audioAssetCache,
    getDirectoryWatch: () => directoryWatch,
    getAppSettings: () => appSettings,
    updateAppSettings,
    getPlayheadStates,
    getProjectPlayheadState,
    saveProjectPlayheadState,
    clearProjectPlayheadState,
    enqueueProjectAudioAssets,
    syncImportedFontsToRegistry,
    getActiveProjectMediaPaths,
    evictActiveProjectDecodeCache,
    activeMediaAbortControllers,
    resolveCliEntryPath,
    installCliToPath,
    cleanupResources: () => lifecycle.cleanupResources(),
  };

  lifecycle = createWindowLifecycleController({
    getContext: () => ipcCtx,
    setMainWindow: (win) => {
      mainWindow = win;
    },
    disposeRuntimeResources,
    flushSettingsWrites: async () => {
      await Promise.all([
        settingsWriteQueue.catch(() => {}),
        playheadWriteQueue.catch(() => {}),
      ]);
    },
  });

  if (!isHeadlessExport && !isSmokeMode && !isAutomatedCdpMode) {
    const gotLock = app.requestSingleInstanceLock();
    if (!gotLock) {
      app.quit();
      return;
    }
    app.on('second-instance', () => lifecycle.showMainWindow());
    app.on('activate', () => lifecycle.showMainWindow());
  }

  await app.whenReady();

  await sweepStartupOrphanTemps(dataDir, cacheDir, tempAudioDir).catch(() => {});

  decodePool = new DualModeVideoDecodePool({
    mode: 'preview',
    cacheDir,
  });

  proxyManager = new ProxyManager({
    cacheDir,
    previewQualityMode: appSettings.previewQualityMode,
    proxyResolution: appSettings.proxyResolution,
    proxyMaxGb: appSettings.proxyMaxGb,
    proxyTtlDays: appSettings.proxyTtlDays,
  });

  audioAssetCache = new AudioAssetCache({
    cacheDir,
  });

  proxyManager.on('updated', (ev) => {
    if (ev.status === 'ready') {
      decodePool?.evictAsset(ev.assetId);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('zrjd:proxy-updated', ev);
    }
  });

  const isDefaultDesktopUi = !isSmokeMode && !isHeadlessExport && !isAutomatedCdpMode;

  assetServer = await startLocalAssetServer({
    distDir: dirs.distDir,
    assetsDir: dirs.assetsDir,
    publicDir: dirs.publicDir,
    preferredPort: isDefaultDesktopUi ? DEFAULT_ASSET_SERVER_PORT : 0,
    getDecodePool: () => decodePool,
    proxyManager,
    getQualityMode: () => appSettings.previewQualityMode,
    fontStore,
    getAudioAssetCache: () => audioAssetCache,
    cacheDir,
  });

  const editorBaseUrl = process.env.VITE_DEV_SERVER_URL?.trim() || assetServer.baseUrl;
  sessionEngine.setEditorBaseUrl(editorBaseUrl);

  await syncImportedFontsToRegistry();

  const isDefaultDesktopMcp = !isSmokeMode && !isHeadlessExport && !isAutomatedCdpMode;
  const persistentMcpToken = isDefaultDesktopMcp
    ? await readOrCreatePersistentMcpToken(dataDir)
    : undefined;

  httpMcp = await startHttpMcpServer(sessionEngine, {
    appVersion: dirs.appVersion,
    writeDiscovery: true,
    owner: 'mcp',
    role: 'desktop-primary',
    editorBaseUrl,
    ...(isDefaultDesktopMcp
      ? { preferredPort: DEFAULT_MCP_PORT, token: persistentMcpToken }
      : {}),
  });

  if (isDefaultDesktopMcp && !httpMcp.usedFallbackPort) {
    await migrateOutdatedMcpClients(httpMcp);
  }

  unsubExportProgress = sessionEngine.exportRunner.onProgress((ev) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('zrjd:export-progress', ev);
    }
  });

  directoryWatch = new DirectoryWatchController({
    dataDir,
    sessionEngine,
    onWatchEvent: (ev) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('zrjd:watch-import-event', ev);
      }
    },
  });
  await directoryWatch.init().catch(() => {});

  // Register domain IPC handlers
  registerSettingsFontsIpc(ipcCtx);
  registerProjectIpc(ipcCtx);
  registerMediaIpc(ipcCtx);
  registerExportIpc(ipcCtx);
  registerAiIpc(ipcCtx);
  registerMcpUpdaterIpc(ipcCtx);
  lifecycle.registerWindowIpc();

  const devUrl = process.env.VITE_DEV_SERVER_URL?.trim();
  const startUrl = devUrl || assetServer.baseUrl;
  await lifecycle.createMainWindow(startUrl);
  lifecycle.registerAppLifecycle();
}

if (process.platform === 'win32') {
  app.setAppUserModelId('org.sparkcut.app');
}

if (isHeadlessExport) {
  if (!headlessJobPath) {
    process.stderr.write('Missing --job <jobPath> for --headless-export\n');
    app.exit(2);
  } else {
    void runHeadlessExportMode(headlessJobPath)
      .then((code) => {
        app.exit(code);
      })
      .catch((err) => {
        process.stderr.write(
          `Headless export fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
        );
        app.exit(1);
      });
  }
} else {
  void runDesktopApp().catch((err) => {
    process.stderr.write(
      `Desktop launch failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    app.exit(1);
  });
}
