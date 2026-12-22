import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell, Tray } from 'electron';
import type {
  AppSettings,
  ApplyUpdateResult,
  BeatAnalysisOptions,
  BundledAudioItem,
  CliInstallResult,
  DirectoryWatchRule,
  DownloadUpdateResult,
  ExportPreflightParams,
  LocalAiCapability,
  McpClientId,
  McpClientInfoEntry,
  McpConfigInfo,
  MulticamSyncRequest,
  ObjectTrackingOptions,
  ReleaseUpdateInfo,
  SemanticSearchOptions,
} from '../src/app/types';
import {
  ALL_LOCAL_AI_CAPABILITIES,
  aiWorkerSupervisor,
} from '../src/ai/workerSupervisor';
import {
  issueExportApprovalToken,
  resolveGithubReleaseRepo,
  resolveManagedTestRoot,
  resolveRebuildableCacheRoot,
  resolveUserDataRoot,
} from '../src/core/contracts';
import {
  atomicWriteFile,
  cleanupOrphanTempFiles,
  isPidAlive,
  readProject,
  readProjectLock,
} from '../src/core/projectStore';
import { sharedFontRegistry } from '../src/layers/FontRegistry';
import { buildWindowsCliShims } from '../src/cli/windowsShims';
import { AudioAssetCache } from '../src/media/AudioAssetCache';
import { extractPcmWindow } from '../src/media/AudioMixPlanner';
import type { ProjectDoc } from '../src/core/types';
import {
  cancelAsrJob,
  discoverLocalAsrEnvironment,
  listActiveAsrJobs,
  transcribeLocalAsr,
  type LocalAsrOptions,
} from '../src/media/LocalAsrService';
import { analyzeAudioLoudness, type LoudnessAnalysisOptions } from '../src/media/LoudnessNormalizer';
import { ProxyManager } from '../src/media/ProxyManager';
import { detectVideoScenes, type SceneDetectorOptions } from '../src/media/SceneDetector';
import { detectAudioSilence, type SilenceDetectorOptions } from '../src/media/SilenceDetector';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { getPlatformAdapter, probeHwPolicy } from '../src/platform/index';
import {
  checkForReleaseUpdate,
  downloadVerifiedUpdate,
  getUpdatesCacheDir,
  stageAndApplyUpdate,
} from '../src/platform/githubUpdater';
import { getSharedImportedFontStore, type ImportedFontRecord } from '../src/server/ImportedFontStore';
import {
  DEFAULT_MCP_PORT,
  getDiscoveryPath,
  readOrCreatePersistentMcpToken,
  rotatePersistentMcpToken,
  startHttpMcpServer,
  type DiscoveryInfo,
  type HttpMcpServerHandle,
} from '../src/server/McpServer';
import { SessionEngine } from '../src/server/SessionEngine';
import { startLocalAssetServer, type LocalAssetServerHandle } from './assetServer';
import { DirectoryWatchController } from './directoryWatch';
import { runHeadlessExportMode } from './headlessWorker';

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

function appendMainDiagnosticLog(dataDir: string, event: string, detail?: string): void {
  try {
    const logsDir = path.join(dataDir, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const line = `[${new Date().toISOString()}] pid=${process.pid} ${event}${detail ? ` | ${detail}` : ''}\n`;
    appendFileSync(path.join(logsDir, 'desktop-main.log'), line, 'utf8');
  } catch {
    // best-effort logging only
  }
}

const DEFAULT_APP_SETTINGS: AppSettings = {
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

function normalizeAppSettings(raw: unknown): AppSettings {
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

function loadAppSettingsSync(settingsPath: string): AppSettings {
  if (!existsSync(settingsPath)) return { ...DEFAULT_APP_SETTINGS };
  try {
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as unknown;
    return normalizeAppSettings(raw);
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

function resolvePaths() {
  const electronDir = import.meta.dirname ?? process.cwd();
  const appRoot = path.resolve(electronDir, '..');
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const assetsDir =
    resourcesPath && existsSync(path.join(resourcesPath, 'assets'))
      ? path.join(resourcesPath, 'assets')
      : path.join(appRoot, 'assets');
  const publicDir =
    resourcesPath && existsSync(path.join(resourcesPath, 'public'))
      ? path.join(resourcesPath, 'public')
      : path.join(appRoot, 'public');

  let appVersion = '0.2.6';
  const pkgPath = path.join(appRoot, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (pkg.version) appVersion = pkg.version;
    } catch {
      // ignore
    }
  }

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
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...(resourcesPath ? [path.join(resourcesPath, 'cli', 'scut.mjs')] : []),
    path.join(appRoot, 'dist-cli', 'scut.mjs'),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

async function addWindowsUserPathEntry(binDir: string): Promise<boolean> {
  const psRoot = process.env.SystemRoot?.trim();
  const psExe = psRoot
    ? path.join(psRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const script = [
    "$target = $env:ZRJD_CLI_BIN_DIR",
    "if (-not $target) { exit 1 }",
    "$current = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "$parts = @()",
    "if ($current) { $parts = $current -split ';' | Where-Object { $_ -and $_.Trim() -ne '' } }",
    "$exists = $false",
    "foreach ($p in $parts) { if ($p.TrimEnd('\\') -ieq $target.TrimEnd('\\')) { $exists = $true; break } }",
    "if (-not $exists) {",
    "  $next = if ($parts.Count -gt 0) { ($parts + $target) -join ';' } else { $target }",
    "  [Environment]::SetEnvironmentVariable('Path', $next, 'User')",
    "}",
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

function getMcpClientConfigPath(client: McpClientId): string {
  const home = os.homedir();
  switch (client) {
    case 'claude': {
      const primary = path.join(home, '.claude.json');
      const alt = path.join(home, '.claude', 'settings.json');
      if (!existsSync(primary) && existsSync(alt)) return alt;
      return primary;
    }
    case 'codex':
      return path.join(home, '.codex', 'config.toml');
    case 'cursor':
      return path.join(home, '.cursor', 'mcp.json');
    case 'antigravity':
      return path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
  }
}

async function inspectMcpClientStatus(
  client: McpClientId,
  endpoint: string,
  token: string,
): Promise<McpClientInfoEntry> {
  const configPath = getMcpClientConfigPath(client);
  if (!existsSync(configPath)) {
    return { client, status: 'not-configured', configPath };
  }
  try {
    const raw = await readFile(configPath, 'utf8');
    if (client === 'codex') {
      const sectionMatch = /\[mcp_servers\.zuoren_jiandao_2\]([\s\S]*?)(?=\n\[|$)/.exec(raw);
      if (!sectionMatch) {
        return { client, status: 'not-configured', configPath };
      }
      const section = sectionMatch[1] ?? '';
      const urlMatch = /url\s*=\s*["']([^"']+)["']/.exec(section);
      const tokenMatches =
        !token || section.includes(token) || /bearer_token_env_var/.test(section);
      if (urlMatch?.[1] === endpoint && tokenMatches) {
        return { client, status: 'connected', configPath };
      }
      return { client, status: 'outdated', configPath };
    }

    const parsed = JSON.parse(raw) as {
      mcpServers?: Record<
        string,
        {
          url?: string;
          serverUrl?: string;
          headers?: Record<string, string>;
        }
      >;
    };
    const entry =
      parsed?.mcpServers?.['zuoren-jiandao-2'] ?? parsed?.mcpServers?.['zuoren_jiandao_2'];
    if (!entry) {
      return { client, status: 'not-configured', configPath };
    }
    const configuredUrl = entry.url ?? entry.serverUrl ?? '';
    const authHdr = entry.headers?.Authorization ?? entry.headers?.authorization ?? '';
    const expectedAuth = token ? `Bearer ${token}` : '';
    if (configuredUrl === endpoint && (!expectedAuth || authHdr === expectedAuth)) {
      return { client, status: 'connected', configPath };
    }
    return { client, status: 'outdated', configPath };
  } catch (err) {
    return {
      client,
      status: 'invalid-config',
      configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function writeMcpClientConfig(
  client: McpClientId,
  endpoint: string,
  token: string,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const configPath =
    client === 'claude' ? path.join(os.homedir(), '.claude.json') : getMcpClientConfigPath(client);
  try {
    await mkdir(path.dirname(configPath), { recursive: true });
    if (client === 'codex') {
      const existing = existsSync(configPath) ? await readFile(configPath, 'utf8') : '';
      const block = [
        '[mcp_servers.zuoren_jiandao_2]',
        `url = "${endpoint}"`,
        `http_headers = { Authorization = "Bearer ${token}" }`,
      ].join('\n');
      const sectionRe = /\[mcp_servers\.zuoren_jiandao_2\][\s\S]*?(?=\n\[|$)/;
      const nextContent = sectionRe.test(existing)
        ? existing.replace(sectionRe, block)
        : `${existing.trimEnd()}${existing.trim() ? '\n\n' : ''}${block}\n`;
      await atomicWriteFile(configPath, nextContent);
      return { ok: true, path: configPath };
    }

    let rootObj: Record<string, unknown> = {};
    if (existsSync(configPath)) {
      const raw = await readFile(configPath, 'utf8');
      if (raw.trim()) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rootObj = parsed as Record<string, unknown>;
        }
      }
    }
    const existingServers =
      rootObj.mcpServers && typeof rootObj.mcpServers === 'object' && !Array.isArray(rootObj.mcpServers)
        ? (rootObj.mcpServers as Record<string, unknown>)
        : {};
    const entry =
      client === 'antigravity'
        ? {
            serverUrl: endpoint,
            headers: { Authorization: `Bearer ${token}` },
          }
        : {
            type: 'http',
            url: endpoint,
            headers: { Authorization: `Bearer ${token}` },
          };
    rootObj.mcpServers = {
      ...existingServers,
      'zuoren-jiandao-2': entry,
    };
    await atomicWriteFile(configPath, `${JSON.stringify(rootObj, null, 2)}\n`);
    return { ok: true, path: configPath };
  } catch (err) {
    return {
      ok: false,
      path: configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isOrphanTempFilename(name: string): boolean {
  return (
    name.startsWith('.tmp-') ||
    name.startsWith('edit.lock.tmp.') ||
    /\.tmp(?:-[^.]+)?\.[^.]+$/i.test(name) ||
    /\.tmp$/i.test(name)
  );
}

async function sweepStartupOrphanTemps(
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

async function scanOrphanTmpStats(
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

async function runDesktopApp(): Promise<void> {
  const dirs = resolvePaths();
  const adapter = getPlatformAdapter();
  const dataDir = resolveUserDataRoot();
  const settingsPath = path.join(dataDir, 'app-settings.json');
  const tempAudioDir = path.join(os.tmpdir(), 'zrjd2-audio-chunks');
  const cacheDir = resolveRebuildableCacheRoot();
  const managedTestRoot = resolveManagedTestRoot();

  let appSettings = loadAppSettingsSync(settingsPath);
  aiWorkerSupervisor.setDisabledCapabilities(appSettings.disabledAiCapabilities ?? []);

  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let httpMcp: HttpMcpServerHandle | null = null;
  let assetServer: LocalAssetServerHandle | null = null;
  let decodePool: DualModeVideoDecodePool | null = null;
  let proxyManager: ProxyManager | null = null;
  let audioAssetCache: AudioAssetCache | null = null;
  let directoryWatch: DirectoryWatchController | null = null;
  let cleaningUp = false;
  let cleanupFinished = false;
  let cleanupPromise: Promise<void> | null = null;
  let appQuitting = false;
  let forceAllowClose = false;
  let quitRequestedFromTray = false;
  let rendererHasPendingSave = false;
  let activeClosePromptId: string | null = null;
  let pendingCloseResolve:
    | ((resp: { action: 'cancel' | 'hide' | 'quit'; remember?: boolean }) => void)
    | null = null;
  let activeCloseAckId: string | null = null;
  let pendingCloseAckResolve: (() => void) | null = null;
  const activeMediaAbortControllers = new Set<AbortController>();

  const resolveAppIconPath = (): string => {
    const iconCandidates =
      process.platform === 'win32'
        ? [
            path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.ico'),
            path.join(dirs.publicDir, 'sparkcut-icon.png'),
          ]
        : process.platform === 'darwin'
          ? [
              path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.icns'),
              path.join(dirs.publicDir, 'sparkcut-icon.png'),
            ]
          : [
              path.join(dirs.publicDir, 'sparkcut-icon.png'),
              path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.png'),
              path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.ico'),
            ];
    return iconCandidates.find((p) => existsSync(p)) ?? '';
  };

  const hasActiveExportJob = (): boolean => {
    const jobs = sessionEngine.exportRunner.readExportHistory({ limit: 100 });
    return jobs.some(
      (j) =>
        j.status === 'queued' ||
        j.status === 'rendering' ||
        (j.status as string) === 'running',
    );
  };

  const showMainWindow = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  };

  const requestRealQuitFromTray = (): void => {
    if (rendererHasPendingSave || hasActiveExportJob()) {
      quitRequestedFromTray = true;
      showMainWindow();
      mainWindow?.close();
      return;
    }
    appQuitting = true;
    forceAllowClose = true;
    app.quit();
  };

  const buildTrayMenu = () => {
    const isEn = appSettings.locale === 'en';
    return Menu.buildFromTemplate([
      {
        label: isEn ? 'Show SparkCut' : '显示星火剪',
        click: () => showMainWindow(),
      },
      { type: 'separator' },
      {
        label: isEn ? 'Quit SparkCut' : '彻底退出',
        click: () => requestRealQuitFromTray(),
      },
    ]);
  };

  const ensureTray = (): void => {
    const tooltip = appSettings.locale === 'en' ? 'SparkCut' : '星火剪';
    if (tray && !tray.isDestroyed()) {
      tray.setToolTip(tooltip);
      tray.setContextMenu(buildTrayMenu());
      return;
    }
    const trayCandidates =
      process.platform === 'darwin'
        ? [
            path.join(dirs.publicDir, 'sparkcut-icon.png'),
            path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.png'),
            resolveAppIconPath(),
          ]
        : [resolveAppIconPath()];
    const iconFile = trayCandidates.find((p) => p && existsSync(p)) ?? '';
    let img = iconFile ? nativeImage.createFromPath(iconFile) : nativeImage.createEmpty();
    if (!img.isEmpty() && process.platform !== 'win32') {
      img = img.resize({ width: 18, height: 18 });
    }
    tray = new Tray(img);
    tray.setToolTip(tooltip);
    tray.setContextMenu(buildTrayMenu());
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
  };

  const hideMainWindowToTray = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    ensureTray();
    mainWindow.webContents.send('zrjd:window-hidden');
    mainWindow.hide();
  };

  if (!isHeadlessExport && !isSmokeMode && !isAutomatedCdpMode) {
    const gotLock = app.requestSingleInstanceLock();
    if (!gotLock) {
      app.quit();
      return;
    }
    app.on('second-instance', () => showMainWindow());
    app.on('activate', () => showMainWindow());
  }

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

  let unsubExportProgress: (() => void) | null = null;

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

  const cleanupResources = async () => {
    if (cleanupPromise) return cleanupPromise;
    cleaningUp = true;
    appQuitting = true;
    cleanupPromise = (async () => {
      if (pendingCloseAckResolve) {
        const resolveAck = pendingCloseAckResolve;
        pendingCloseAckResolve = null;
        activeCloseAckId = null;
        resolveAck();
      }
      if (pendingCloseResolve) {
        const resolve = pendingCloseResolve;
        pendingCloseResolve = null;
        activeClosePromptId = null;
        resolve({ action: 'quit' });
      }
      if (tray) {
        try {
          tray.destroy();
        } catch {
          // ignore
        }
        tray = null;
      }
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
      for (const id of listActiveAsrJobs()) {
        cancelAsrJob(id);
      }
      for (const ctrl of activeMediaAbortControllers) {
        try {
          ctrl.abort();
        } catch {
          // ignore
        }
      }
      activeMediaAbortControllers.clear();
      if (unsubExportProgress) {
        unsubExportProgress();
        unsubExportProgress = null;
      }
      await aiWorkerSupervisor.disposeAll().catch(() => {});
      sessionEngine.exportRunner.dispose();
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
    })().finally(() => {
      cleanupFinished = true;
    });
    return cleanupPromise;
  };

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

  assetServer = await startLocalAssetServer({
    distDir: dirs.distDir,
    assetsDir: dirs.assetsDir,
    publicDir: dirs.publicDir,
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
    const clientIds: McpClientId[] = ['claude', 'codex', 'cursor', 'antigravity'];
    const migrated: McpClientId[] = [];
    for (const c of clientIds) {
      const info = await inspectMcpClientStatus(c, httpMcp.endpoint, httpMcp.token);
      if (info.status === 'outdated') {
        const res = await writeMcpClientConfig(c, httpMcp.endpoint, httpMcp.token);
        if (res.ok) migrated.push(c);
      }
    }
    if (migrated.length > 0) {
      console.log(`[mcp] migrated existing client config(s) to persistent endpoint: ${migrated.join(', ')}`);
    }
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

  // Register IPC handlers
  ipcMain.handle('zrjd:get-runtime-config', () => ({
    decodeBaseUrl: assetServer?.baseUrl ?? '',
    decodeToken: assetServer?.token ?? '',
    smokeMode: isSmokeMode,
    mcpEndpoint: httpMcp?.endpoint ?? '',
    dataDir,
    cacheDir,
    managedTestRoot,
    appVersion: dirs.appVersion,
    platform: adapter.platform,
  }));

  ipcMain.handle(
    'zrjd:window-control',
    (_ev, action: 'minimize' | 'maximize' | 'close' | 'isMaximized') => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      if (action === 'minimize') {
        mainWindow.minimize();
        return true;
      }
      if (action === 'maximize') {
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        else mainWindow.maximize();
        return mainWindow.isMaximized();
      }
      if (action === 'isMaximized') {
        return mainWindow.isMaximized();
      }
      if (action === 'close') {
        mainWindow.close();
        return true;
      }
      return false;
    },
  );

  ipcMain.handle('zrjd:get-status', () => sessionEngine.executeTool('zrjd_status', {}, 'ui'));
  ipcMain.handle('zrjd:get-hw-policy', () => probeHwPolicy());
  ipcMain.handle('zrjd:get-font-dirs', () => adapter.getFontSearchDirs());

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

  ipcMain.handle(
    'zrjd:import-files-dialog',
    async (
      _ev,
      projectId: string,
      opts?: { allowMultiple?: boolean; filters?: Array<{ name: string; extensions: string[] }> },
    ) => {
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
      const res =
        mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showOpenDialog(mainWindow, dialogOpts)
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
    const dialogOpts: Electron.OpenDialogOptions = {
      title: '选择要导入的媒体文件夹',
      properties: ['openDirectory'],
    };
    const res =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, dialogOpts)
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

  const DROP_SUPPORTED_MEDIA_EXTS = new Set([
    '.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v',
    '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif', '.gif', '.svg',
    '.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg', '.opus',
  ]);

  ipcMain.handle('zrjd:import-asset-paths', async (_ev, projectId: string, rawPaths: string[] = []) => {
    const uniquePaths = [...new Set(
      (Array.isArray(rawPaths) ? rawPaths : [])
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter(Boolean),
    )];
    if (uniquePaths.length === 0) {
      return { ok: true, imported: [], skippedCount: 0 };
    }
    const dirs: string[] = [];
    const mediaFiles: string[] = [];
    let skippedCount = 0;
    for (const targetPath of uniquePaths) {
      try {
        const st = await stat(targetPath);
        if (st.isDirectory()) {
          dirs.push(targetPath);
        } else if (st.isFile()) {
          const ext = path.extname(targetPath).toLowerCase();
          if (DROP_SUPPORTED_MEDIA_EXTS.has(ext)) {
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
    for (const dirPath of dirs) {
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
  });

  ipcMain.handle('zrjd:save-export-dialog', async (_ev, defaultName: string, ext: string) => {
    const cleanExt = ext.replace(/^\./, '') || 'mp4';
    const ownerWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const res = await dialog.showSaveDialog(ownerWin!, {
      title: '选择导出保存路径',
      defaultPath: path.join(os.homedir(), 'Videos', `${defaultName}.${cleanExt}`),
      filters: [{ name: cleanExt.toUpperCase(), extensions: [cleanExt] }],
    });
    return { canceled: res.canceled, filePath: res.filePath };
  });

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
      const res =
        mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showMessageBox(mainWindow, dialogOpts)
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

  // Phase 4: Sidecar Exports (Subtitles, FCPXML, Jianying Draft)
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

  // Phase 4: Local ASR, Silence Detection, Scene Detection & Loudness Normalization
  ipcMain.handle(
    'zrjd:discover-asr-environment',
    (_ev, opts?: { customModelDir?: string; cliPath?: string }) =>
      discoverLocalAsrEnvironment(opts),
  );

  ipcMain.handle('zrjd:transcribe-local-asr', (_ev, opts: LocalAsrOptions) =>
    transcribeLocalAsr({
      ...opts,
      onProgress: (ev) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('zrjd:asr-progress', ev);
        }
      },
    }),
  );

  ipcMain.handle('zrjd:cancel-asr-job', (_ev, requestId: string) => ({
    ok: true,
    canceled: cancelAsrJob(String(requestId ?? '')),
  }));

  ipcMain.handle('zrjd:select-asr-model-dir', async () => {
    const ownerWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const res = await dialog.showOpenDialog(ownerWin!, {
      title: '选择离线语音模型目录 (ggml-*.bin)',
      properties: ['openDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true };
    }
    return { canceled: false, dirPath: res.filePaths[0] };
  });

  ipcMain.handle('zrjd:detect-audio-silence', async (_ev, opts: SilenceDetectorOptions) => {
    const ctrl = new AbortController();
    activeMediaAbortControllers.add(ctrl);
    try {
      return await detectAudioSilence({ ...opts, signal: ctrl.signal });
    } finally {
      activeMediaAbortControllers.delete(ctrl);
    }
  });

  ipcMain.handle('zrjd:detect-video-scenes', async (_ev, opts: SceneDetectorOptions) => {
    const ctrl = new AbortController();
    activeMediaAbortControllers.add(ctrl);
    try {
      return await detectVideoScenes({ ...opts, signal: ctrl.signal });
    } finally {
      activeMediaAbortControllers.delete(ctrl);
    }
  });

  ipcMain.handle('zrjd:normalize-audio-loudness', async (_ev, opts: LoudnessAnalysisOptions) => {
    const ctrl = new AbortController();
    activeMediaAbortControllers.add(ctrl);
    try {
      return await analyzeAudioLoudness({ ...opts, signal: ctrl.signal });
    } finally {
      activeMediaAbortControllers.delete(ctrl);
    }
  });

  // M3: Isolated Local AI Capabilities
  ipcMain.handle('zrjd:get-ai-capabilities', () =>
    aiWorkerSupervisor.getAllCapabilityStatuses(),
  );
  ipcMain.handle('zrjd:analyze-beats', (_ev, opts: BeatAnalysisOptions) =>
    aiWorkerSupervisor.analyzeBeats(opts),
  );
  ipcMain.handle('zrjd:semantic-search', (_ev, opts: SemanticSearchOptions) =>
    aiWorkerSupervisor.semanticSearch(opts),
  );
  ipcMain.handle('zrjd:track-object', (_ev, opts: ObjectTrackingOptions) =>
    aiWorkerSupervisor.trackObject(opts),
  );

  // M4: Stale Session Recovery, Built-in AI Assistant, Stock Media & Export Progress/Preflight
  ipcMain.handle('zrjd:list-stale-sessions', (_ev, projectId?: string) =>
    sessionEngine.listStaleEditSessions(projectId),
  );

  ipcMain.handle('zrjd:force-release-stale-sessions', async (_ev, projectId?: string) => {
    const res = await sessionEngine.forceReleaseStaleSessions(projectId);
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

  ipcMain.handle('zrjd:get-active-export-jobs', (_ev, projectId?: string) =>
    sessionEngine.exportRunner.getActiveExportJobs(projectId),
  );

  ipcMain.handle('zrjd:cancel-export', (_ev, renderId: string) =>
    sessionEngine.exportRunner.cancelRenderJob(renderId),
  );

  ipcMain.handle('zrjd:estimate-export-preflight', (_ev, params: ExportPreflightParams) =>
    sessionEngine.exportRunner.estimateExportPreflight(params),
  );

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
        const frameTag = typeof payload?.frame === 'number' ? `_f${Math.max(0, Math.round(payload.frame))}` : '';
        const outPath = path.join(snapDir, `frame_${stamp}${frameTag}.png`);
        await writeFile(outPath, Buffer.from(match[1]!, 'base64'));
        return { ok: true, filePath: outPath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // M2: Directory Watch & Multicam Sync
  ipcMain.handle('zrjd:list-watch-dirs', (_ev, projectId?: string) => {
    return directoryWatch ? directoryWatch.listRules(projectId) : [];
  });

  ipcMain.handle('zrjd:set-watch-dirs', async (_ev, rules: DirectoryWatchRule[] = []) => {
    if (!directoryWatch) return [];
    return directoryWatch.setRules(Array.isArray(rules) ? rules : []);
  });

  ipcMain.handle('zrjd:select-watch-dir-dialog', async () => {
    const dialogOpts: Electron.OpenDialogOptions = {
      title: '选择自动入库监听文件夹',
      properties: ['openDirectory'],
    };
    const res =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, dialogOpts)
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

  // Phase 3: App Settings, Proxy & Cache Management
  let settingsWriteQueue: Promise<unknown> = Promise.resolve();

  ipcMain.handle('zrjd:get-app-settings', () => appSettings);

  ipcMain.handle(
    'zrjd:update-app-settings',
    (_ev, patch: Partial<AppSettings> = {}) => {
      const next = settingsWriteQueue.catch(() => {}).then(async () => {
        const prevQuality = appSettings.previewQualityMode;
        const prevResolution = appSettings.proxyResolution;
        const prevMaxGb = appSettings.proxyMaxGb;
        const prevTtl = appSettings.proxyTtlDays;

        appSettings = normalizeAppSettings({ ...appSettings, ...patch });
        aiWorkerSupervisor.setDisabledCapabilities(appSettings.disabledAiCapabilities ?? []);
        await atomicWriteFile(settingsPath, `${JSON.stringify(appSettings, null, 2)}\n`);
        if (tray && !tray.isDestroyed()) {
          tray.setToolTip(appSettings.locale === 'en' ? 'SparkCut' : '星火剪');
          tray.setContextMenu(buildTrayMenu());
        }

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
    },
  );

  ipcMain.handle('zrjd:get-proxy-stats', async () => {
    const audioStats = audioAssetCache
      ? await audioAssetCache.getStats()
      : { count: 0, bytes: 0, maxBytes: 0, activeExtractions: 0, queuedCount: 0, orphanTmp: { count: 0, bytes: 0 } };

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

  ipcMain.handle('zrjd:set-playback-busy', (_ev, busy: boolean) => {
    const isBusy = Boolean(busy);
    proxyManager?.setPausedByPlayback(isBusy);
    audioAssetCache?.setPlaybackBusy(isBusy);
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
      if (!proxyManager) {
        return {
          assetId,
          srcPath,
          proxyPath: null,
          status: 'idle',
          reason: 'proxy-manager-unavailable',
        };
      }
      const parsedOpts =
        typeof opts === 'boolean' ? { force: opts } : (opts ?? {});
      return proxyManager.enqueueProxy(assetId, srcPath, parsedOpts);
    },
  );

  ipcMain.handle(
    'zrjd:cleanup-caches',
    async (
      _ev,
      scope: 'inactive' | 'all' | 'non-active' | 'all-proxies' | 'thumbnails' | 'audio-cache' = 'inactive',
    ) => {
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

  // Phase 3: Cross-project Global Fonts
  ipcMain.handle('zrjd:list-imported-fonts', () => fontStore.listFonts());

  ipcMain.handle('zrjd:import-fonts-dialog', async () => {
    const ownerWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const res = await dialog.showOpenDialog(ownerWin!, {
      title: '导入本地字体（所有工程通用）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '字体文件', extensions: ['ttf', 'otf', 'ttc'] }],
    });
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

  // Phase 3: Bundled Audio, MCP Guide & Explorer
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

  ipcMain.handle('zrjd:get-mcp-config-info', async (): Promise<McpConfigInfo> => {
    const discoveryPath = getDiscoveryPath(dataDir);
    let endpoint = httpMcp?.endpoint ?? '';
    let mcpToken = httpMcp?.token ?? '';
    if (existsSync(discoveryPath)) {
      try {
        const parsed = JSON.parse(await readFile(discoveryPath, 'utf8')) as Partial<DiscoveryInfo>;
        if (typeof parsed.endpoint === 'string' && parsed.endpoint) endpoint = parsed.endpoint;
        if (typeof parsed.token === 'string' && parsed.token) mcpToken = parsed.token;
      } catch {
        // fallback to in-memory server values
      }
    }
    const cliEntry = resolveCliEntryPath(dirs.appRoot);
    const cliAvailable = Boolean(cliEntry);
    const clientIds: McpClientId[] = ['claude', 'codex', 'cursor', 'antigravity'];
    const clients = await Promise.all(
      clientIds.map((c) => inspectMcpClientStatus(c, endpoint, mcpToken)),
    );
    return {
      endpoint,
      token: mcpToken,
      discoveryPath,
      cliCommand: 'scut',
      cliAvailable,
      clients,
      preferredPort: httpMcp?.preferredPort,
      usedFallbackPort: httpMcp?.usedFallbackPort ?? false,
    };
  });

  ipcMain.handle('zrjd:reset-mcp-token', async () => {
    if (!httpMcp) {
      return { ok: false, error: 'MCP server unavailable' };
    }
    try {
      const nextToken = await rotatePersistentMcpToken(dataDir);
      await httpMcp.setToken(nextToken);
      const updatedClients: McpClientId[] = [];
      if (!httpMcp.usedFallbackPort) {
        const clientIds: McpClientId[] = ['claude', 'codex', 'cursor', 'antigravity'];
        for (const c of clientIds) {
          const st = await inspectMcpClientStatus(c, httpMcp.endpoint, nextToken);
          if (st.status === 'outdated') {
            const res = await writeMcpClientConfig(c, httpMcp.endpoint, nextToken);
            if (res.ok) updatedClients.push(c);
          }
        }
      }
      return { ok: true, token: nextToken, updatedClients };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('zrjd:install-mcp-client-config', async (_ev, client: McpClientId) => {
    const discoveryPath = getDiscoveryPath(dataDir);
    let endpoint = httpMcp?.endpoint ?? '';
    let mcpToken = httpMcp?.token ?? '';
    if (existsSync(discoveryPath)) {
      try {
        const parsed = JSON.parse(await readFile(discoveryPath, 'utf8')) as Partial<DiscoveryInfo>;
        if (typeof parsed.endpoint === 'string' && parsed.endpoint) endpoint = parsed.endpoint;
        if (typeof parsed.token === 'string' && parsed.token) mcpToken = parsed.token;
      } catch {
        // fallback
      }
    }
    if (!endpoint) {
      return { ok: false, error: 'MCP server endpoint unavailable' };
    }
    return writeMcpClientConfig(client, endpoint, mcpToken);
  });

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

  // M5: Self-Updater (Pure Node fetch + SHA-512) & CLI PATH Installer
  let lastUpdateInfo: ReleaseUpdateInfo | null = null;
  let lastDownloadedUpdate: { version: string; filePath: string; sha512: string } | null = null;
  let downloadUpdateInFlight: Promise<DownloadUpdateResult> | null = null;

  ipcMain.handle(
    'zrjd:check-update',
    async (
      _ev,
      opts?: { repoOverride?: string; baseUrl?: string; auto?: boolean },
    ): Promise<ReleaseUpdateInfo> => {
      const repoOverride = opts?.repoOverride ?? appSettings.updateRepoOverride;
      if (
        opts?.auto &&
        (isSmokeMode || (isAutomatedCdpMode && process.env.ZRJD_TEST_AUTO_UPDATE !== '1'))
      ) {
        return {
          ok: false,
          currentVersion: dirs.appVersion,
          latestVersion: dirs.appVersion,
          hasUpdate: false,
          repo: resolveGithubReleaseRepo(repoOverride),
          platform: process.platform,
          arch: process.arch,
          error: 'skipped',
        };
      }
      const effectiveBaseUrl = opts?.baseUrl ?? (process.env.ZRJD_UPDATE_BASE_URL?.trim() || undefined);
      try {
        const info = await checkForReleaseUpdate({
          currentVersion: dirs.appVersion,
          repoOverride,
          baseUrl: effectiveBaseUrl,
        });
        lastUpdateInfo = info;
        return info;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          currentVersion: dirs.appVersion,
          latestVersion: dirs.appVersion,
          hasUpdate: false,
          repo: resolveGithubReleaseRepo(repoOverride),
          platform: process.platform,
          arch: process.arch,
          error: message,
        };
      }
    },
  );

  ipcMain.handle(
    'zrjd:download-update',
    async (_ev, opts?: { repoOverride?: string; baseUrl?: string }): Promise<DownloadUpdateResult> => {
      if (downloadUpdateInFlight) {
        return downloadUpdateInFlight;
      }
      const run = (async (): Promise<DownloadUpdateResult> => {
        const repoOverride = opts?.repoOverride ?? appSettings.updateRepoOverride;
        const effectiveBaseUrl = opts?.baseUrl ?? (process.env.ZRJD_UPDATE_BASE_URL?.trim() || undefined);
        const info =
          lastUpdateInfo && lastUpdateInfo.ok && lastUpdateInfo.hasUpdate && !opts?.baseUrl && !opts?.repoOverride
            ? lastUpdateInfo
            : await checkForReleaseUpdate({
                currentVersion: dirs.appVersion,
                repoOverride,
                baseUrl: effectiveBaseUrl,
              });
        lastUpdateInfo = info;
        if (!info.hasUpdate || !info.downloadUrl || !info.sha512) {
          throw new Error('当前已是最新版本，或发布清单缺少可下载安装包');
        }
        const res = await downloadVerifiedUpdate({
          updateInfo: info,
          destDir: getUpdatesCacheDir(cacheDir),
          onProgress: (ev) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('zrjd:update-progress', ev);
            }
          },
        });
        lastDownloadedUpdate = {
          version: res.version,
          filePath: res.filePath,
          sha512: info.sha512,
        };
        return res;
      })();
      downloadUpdateInFlight = run;
      try {
        return await run;
      } finally {
        if (downloadUpdateInFlight === run) {
          downloadUpdateInFlight = null;
        }
      }
    },
  );

  ipcMain.handle('zrjd:apply-update', async (): Promise<ApplyUpdateResult> => {
    if (!lastDownloadedUpdate || !existsSync(lastDownloadedUpdate.filePath)) {
      return {
        ok: false,
        applied: false,
        message: '尚未下载并通过校验的更新安装包，请先下载更新。',
      };
    }
    return stageAndApplyUpdate({
      artifactPath: lastDownloadedUpdate.filePath,
      expectedSha512: lastDownloadedUpdate.sha512,
      detached: true,
      workDir: path.dirname(lastDownloadedUpdate.filePath),
      quitApp: () => app.quit(),
    });
  });

  ipcMain.handle('zrjd:install-cli-path', () => installCliToPath(dirs.appRoot));

  // Phase 3: Window Close Confirm Protection
  ipcMain.handle('zrjd:set-renderer-busy', (_ev, busy: boolean) => {
    rendererHasPendingSave = Boolean(busy);
    return { ok: true };
  });

  ipcMain.on('zrjd:close-prompt-ack', (_ev, requestId: string) => {
    if (typeof requestId === 'string' && requestId === activeCloseAckId && pendingCloseAckResolve) {
      const resolveAck = pendingCloseAckResolve;
      pendingCloseAckResolve = null;
      activeCloseAckId = null;
      resolveAck();
    }
  });

  ipcMain.handle(
    'zrjd:respond-close-prompt',
    (_ev, resp: { requestId: string; action: 'cancel' | 'hide' | 'quit'; remember?: boolean }) => {
      if (resp?.requestId && resp.requestId === activeCloseAckId && pendingCloseAckResolve) {
        const resolveAck = pendingCloseAckResolve;
        pendingCloseAckResolve = null;
        activeCloseAckId = null;
        resolveAck();
      }
      if (resp?.requestId && resp.requestId === activeClosePromptId && pendingCloseResolve) {
        const resolve = pendingCloseResolve;
        pendingCloseResolve = null;
        activeClosePromptId = null;
        const action =
          resp.action === 'quit' ? 'quit' : resp.action === 'hide' ? 'hide' : 'cancel';
        resolve({ action, remember: Boolean(resp.remember) });
      }
      return { ok: true };
    },
  );

  let smokeResolved = false;
  let smokeTimer: ReturnType<typeof setTimeout> | null = null;

  ipcMain.handle('zrjd:smoke-report', async (_ev, telemetry: Record<string, unknown>) => {
    if (!isSmokeMode || smokeResolved) return { ok: true };
    smokeResolved = true;
    if (smokeTimer) clearTimeout(smokeTimer);
    const out = {
      ok: Boolean(telemetry.ok),
      appVersion: dirs.appVersion,
      platform: adapter.platform,
      ...telemetry,
    };
    process.stdout.write(`ZRJD_SMOKE_RESULT: ${JSON.stringify(out)}\n`);
    setTimeout(async () => {
      await cleanupResources();
      app.exit(out.ok ? 0 : 1);
    }, 80);
    return { ok: true };
  });

  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: 'appMenu' },
        {
          label: 'Edit',
          submenu: [
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'selectAll' },
          ],
        },
      ]),
    );
  } else {
    Menu.setApplicationMenu(null);
  }

  const chrome = adapter.getWindowChrome();
  const iconPath = resolveAppIconPath();
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    show: !isSmokeMode || process.env.ZRJD_SMOKE_VISIBLE === '1',
    backgroundColor: chrome.backgroundColor,
    frame: chrome.frame,
    titleBarStyle: chrome.titleBarStyle,
    ...(chrome.trafficLightPosition ? { trafficLightPosition: chrome.trafficLightPosition } : {}),
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: dirs.preloadPath,
      contextIsolation: true,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  mainWindow.on('maximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('zrjd:window-maximized-changed', true);
    }
  });
  mainWindow.on('unmaximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('zrjd:window-maximized-changed', false);
    }
  });

  if (isSmokeMode) {
    smokeTimer = setTimeout(async () => {
      if (smokeResolved) return;
      smokeResolved = true;
      process.stdout.write(
        `ZRJD_SMOKE_RESULT: ${JSON.stringify({ ok: false, error: 'Smoke test timed out after 30s' })}\n`,
      );
      await cleanupResources();
      app.exit(1);
    }, 30_000);
    smokeTimer.unref?.();
  }

  mainWindow.on('close', (event) => {
    if (isSmokeMode || cleaningUp || appQuitting || forceAllowClose) {
      return;
    }
    const hasActiveExport = hasActiveExportJob();
    const busyReason: 'idle' | 'saving' | 'exporting' | 'both' =
      rendererHasPendingSave && hasActiveExport
        ? 'both'
        : hasActiveExport
          ? 'exporting'
          : rendererHasPendingSave
            ? 'saving'
            : 'idle';

    if (isAutomatedCdpMode && process.env.ZRJD_TEST_CLOSE_PROMPT !== '1') {
      if (busyReason === 'idle') {
        return;
      }
    } else {
      const closePref = appSettings.closeBehavior ?? 'ask';
      if (closePref === 'hide' && !quitRequestedFromTray) {
        event.preventDefault();
        hideMainWindowToTray();
        return;
      }
      if (closePref === 'quit' && busyReason === 'idle') {
        if (process.platform === 'darwin') {
          appQuitting = true;
          forceAllowClose = true;
          app.quit();
        }
        return;
      }
    }

    event.preventDefault();
    if (pendingCloseResolve || !mainWindow || mainWindow.isDestroyed()) {
      return;
    }

    const requestId = randomUUID();
    activeClosePromptId = requestId;
    activeCloseAckId = requestId;

    const promptPromise = new Promise<{
      action: 'cancel' | 'hide' | 'quit';
      remember?: boolean;
    }>((resolve) => {
      pendingCloseResolve = resolve;
    });
    const ackPromise = new Promise<'acked'>((resolve) => {
      pendingCloseAckResolve = () => resolve('acked');
    });
    let ackTimer: ReturnType<typeof setTimeout> | null = null;
    const ackTimeoutPromise = new Promise<'ack-timeout'>((resolve) => {
      ackTimer = setTimeout(() => resolve('ack-timeout'), 2000);
      ackTimer.unref?.();
    });

    mainWindow.webContents.send('zrjd:close-prompt', { requestId, reason: busyReason });

    void Promise.race([ackPromise, ackTimeoutPromise]).then(async (ackStatus) => {
      if (ackTimer) {
        clearTimeout(ackTimer);
        ackTimer = null;
      }
      if (activeCloseAckId === requestId) {
        pendingCloseAckResolve = null;
        activeCloseAckId = null;
      }
      if (ackStatus === 'ack-timeout') {
        if (activeClosePromptId === requestId) {
          pendingCloseResolve = null;
          activeClosePromptId = null;
        }
        if (!cleaningUp && mainWindow && !mainWindow.isDestroyed()) {
          forceAllowClose = true;
          mainWindow.close();
        }
        return;
      }

      const resp = await promptPromise;
      if (activeClosePromptId === requestId) {
        pendingCloseResolve = null;
        activeClosePromptId = null;
      }
      if (busyReason === 'idle' && resp.remember && (resp.action === 'hide' || resp.action === 'quit')) {
        const persistedAction = resp.action;
        settingsWriteQueue = settingsWriteQueue
          .catch(() => {})
          .then(async () => {
            appSettings = normalizeAppSettings({ ...appSettings, closeBehavior: persistedAction });
            await atomicWriteFile(settingsPath, `${JSON.stringify(appSettings, null, 2)}\n`);
          });
      }
      if (resp.action === 'hide') {
        quitRequestedFromTray = false;
        forceAllowClose = false;
        hideMainWindowToTray();
        return;
      }
      if (resp.action === 'cancel') {
        quitRequestedFromTray = false;
        forceAllowClose = false;
        return;
      }
      if (resp.action === 'quit' && !cleaningUp && mainWindow && !mainWindow.isDestroyed()) {
        await settingsWriteQueue.catch(() => {});
        quitRequestedFromTray = false;
        forceAllowClose = true;
        appQuitting = true;
        if (process.platform === 'darwin') {
          app.quit();
        } else {
          mainWindow.close();
        }
      }
    });
  });

  mainWindow.webContents.on('render-process-gone', (_ev, details) => {
    appendMainDiagnosticLog(dataDir, 'render-process-gone', `reason=${details.reason} exitCode=${details.exitCode}`);
    if (pendingCloseAckResolve) {
      const resolveAck = pendingCloseAckResolve;
      pendingCloseAckResolve = null;
      activeCloseAckId = null;
      resolveAck();
    }
    if (pendingCloseResolve) {
      const resolve = pendingCloseResolve;
      pendingCloseResolve = null;
      activeClosePromptId = null;
      resolve({ action: 'quit' });
    }
  });

  mainWindow.on('closed', () => {
    forceAllowClose = false;
    if (pendingCloseAckResolve) {
      const resolveAck = pendingCloseAckResolve;
      pendingCloseAckResolve = null;
      activeCloseAckId = null;
      resolveAck();
    }
    if (pendingCloseResolve) {
      const resolve = pendingCloseResolve;
      pendingCloseResolve = null;
      activeClosePromptId = null;
      resolve({ action: 'cancel' });
    }
    mainWindow = null;
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL?.trim();
  const startUrl = devUrl || assetServer.baseUrl;
  await mainWindow.loadURL(startUrl);

  process.on('uncaughtException', (err) => {
    appendMainDiagnosticLog(dataDir, 'uncaughtException', err instanceof Error ? err.stack ?? err.message : String(err));
  });
  process.on('unhandledRejection', (reason) => {
    appendMainDiagnosticLog(
      dataDir,
      'unhandledRejection',
      reason instanceof Error ? reason.stack ?? reason.message : String(reason),
    );
  });
  app.on('child-process-gone', (_ev, details) => {
    appendMainDiagnosticLog(
      dataDir,
      'child-process-gone',
      `type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`,
    );
  });

  app.on('before-quit', () => {
    appendMainDiagnosticLog(dataDir, 'before-quit');
    appQuitting = true;
  });

  app.on('will-quit', (event) => {
    appQuitting = true;
    if (!cleanupFinished) {
      event.preventDefault();
      void cleanupResources().finally(() => {
        app.exit(0);
      });
    }
  });

  app.on('window-all-closed', () => {
    appendMainDiagnosticLog(dataDir, 'window-all-closed');
    if (process.platform === 'darwin' && !isSmokeMode) {
      return;
    }
    void cleanupResources().finally(() => {
      app.quit();
    });
  });

  const onSig = () => {
    void cleanupResources().finally(() => app.exit(0));
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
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
