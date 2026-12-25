import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app, ipcMain } from 'electron';
import type {
  ApplyUpdateResult,
  DownloadUpdateResult,
  McpClientId,
  McpClientInfoEntry,
  McpConfigInfo,
  ReleaseUpdateInfo,
} from '../../src/app/types';
import { resolveGithubReleaseRepo } from '../../src/core/contracts';
import { atomicWriteFile } from '../../src/core/projectStore';
import {
  checkForReleaseUpdate,
  downloadVerifiedUpdate,
  getUpdatesCacheDir,
  stageAndApplyUpdate,
} from '../../src/platform/githubUpdater';
import {
  getDiscoveryPath,
  rotatePersistentMcpToken,
  type DiscoveryInfo,
  type HttpMcpServerHandle,
} from '../../src/server/McpServer';
import type { MainIpcContext } from './types';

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

export async function inspectMcpClientStatus(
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

export async function writeMcpClientConfig(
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

export async function migrateOutdatedMcpClients(httpMcp: HttpMcpServerHandle): Promise<void> {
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

export function registerMcpUpdaterIpc(ctx: MainIpcContext): void {
  const {
    dirs,
    dataDir,
    cacheDir,
    isSmokeMode,
    isAutomatedCdpMode,
    getMainWindow,
    getHttpMcp,
    getAppSettings,
    resolveCliEntryPath,
    installCliToPath,
  } = ctx;

  ipcMain.handle('zrjd:get-mcp-config-info', async (): Promise<McpConfigInfo> => {
    const httpMcp = getHttpMcp();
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
    const httpMcp = getHttpMcp();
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
    const httpMcp = getHttpMcp();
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

  // Self-Updater (Pure Node fetch + SHA-512) & CLI PATH Installer
  let lastUpdateInfo: ReleaseUpdateInfo | null = null;
  let lastDownloadedUpdate: { version: string; filePath: string; sha512: string } | null = null;
  let downloadUpdateInFlight: Promise<DownloadUpdateResult> | null = null;

  ipcMain.handle(
    'zrjd:check-update',
    async (
      _ev,
      opts?: { repoOverride?: string; baseUrl?: string; auto?: boolean },
    ): Promise<ReleaseUpdateInfo> => {
      const repoOverride = opts?.repoOverride ?? getAppSettings().updateRepoOverride;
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
      const effectiveBaseUrl =
        opts?.baseUrl ?? (process.env.ZRJD_UPDATE_BASE_URL?.trim() || undefined);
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
        const repoOverride = opts?.repoOverride ?? getAppSettings().updateRepoOverride;
        const effectiveBaseUrl =
          opts?.baseUrl ?? (process.env.ZRJD_UPDATE_BASE_URL?.trim() || undefined);
        const info =
          lastUpdateInfo &&
          lastUpdateInfo.ok &&
          lastUpdateInfo.hasUpdate &&
          !opts?.baseUrl &&
          !opts?.repoOverride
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
            const mainWindow = getMainWindow();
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
}
