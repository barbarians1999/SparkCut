import { createHash, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  existsSync,
  writeFileSync,
} from 'node:fs';
import { chmod, cp, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path, { dirname, join, posix as pathPosix, resolve as resolvePath } from 'node:path';
import {
  resolveGithubReleaseRepo,
  type ApplyUpdateResult,
  type DownloadUpdateResult,
  type ReleaseUpdateFile,
  type ReleaseUpdateInfo,
  type UpdateProgressEvent,
} from '../core/contracts';

export type UpdaterFetcher = (input: string, init?: RequestInit) => Promise<Response>;

export interface ParsedLatestYml {
  version: string;
  path: string;
  sha512: string;
  files: ReleaseUpdateFile[];
  releaseDate: string;
}

export interface SelectedReleaseAsset {
  version: string;
  releaseDate: string;
  fileName: string;
  sha512: string;
  size: number;
}

export interface MacInstallTargetCheck {
  ok: boolean;
  appBundlePath?: string;
  reason?: string;
}

export interface DetachedSpawnRequest {
  command: string;
  args: readonly string[];
}

export interface CheckForReleaseUpdateOptions {
  currentVersion: string;
  repo?: string;
  repoOverride?: string;
  baseUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  allowPrerelease?: boolean;
  fetcher?: UpdaterFetcher;
  timeoutMs?: number;
}

export interface DownloadVerifiedUpdateOptions {
  updateInfo?: ReleaseUpdateInfo;
  downloadUrl?: string;
  expectedSha512?: string;
  expectedSize?: number;
  fileName?: string;
  version?: string;
  destDir: string;
  fetcher?: UpdaterFetcher;
  onProgress?: (event: UpdateProgressEvent) => void;
  timeoutMs?: number;
}

export interface StageAndApplyUpdateOptions {
  platform?: NodeJS.Platform;
  artifactPath: string;
  expectedSha512?: string;
  // Windows
  installDir?: string;
  exePath?: string;
  launchInstaller?: (installerPath: string, args: readonly string[]) => Promise<void> | void;
  // macOS
  targetAppPath?: string;
  stagedAppPath?: string;
  extractDir?: string;
  extractMacZip?: (zipPath: string, destDir: string) => Promise<void>;
  stripMacQuarantine?: (appPath: string) => Promise<void>;
  // Linux
  targetAppImagePath?: string;
  // Shared testability / lifecycle hooks
  canWriteDir?: (dirPath: string) => boolean;
  swapTarget?: (stagedPath: string, targetPath: string) => Promise<void>;
  validateInstalled?: (targetPath: string) => Promise<void> | void;
  detached?: boolean;
  pid?: number;
  workDir?: string;
  spawnDetached?: (request: DetachedSpawnRequest) => void;
  quitApp?: () => void;
}

export interface VerifySha512Result {
  ok: true;
  sha512Base64: string;
  sha512Hex: string;
  size: number;
}

interface ParsedSemver {
  core: readonly [number, number, number];
  prerelease: readonly string[];
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/i;
const HEX_SHA512_RE = /^[0-9a-f]{128}$/i;
const DEFAULT_METADATA_TIMEOUT_MS = 15_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '\'' && last === '\'') || (first === '"' && last === '"')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function parseSemver(version: string): ParsedSemver | null {
  const match = version.trim().match(SEMVER_RE);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]?.split('.') ?? [],
  };
}

export function normalizeSemver(version: string): string {
  const trimmed = version.trim().replace(/^v/i, '');
  if (!parseSemver(trimmed)) {
    throw new Error(`版本号格式无效: ${version}`);
  }
  return trimmed;
}

export function isPrereleaseVersion(version: string): boolean {
  const parsed = parseSemver(version);
  return Boolean(parsed && parsed.prerelease.length > 0);
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) {
    return a.length === b.length ? 0 : a.length === 0 ? 1 : -1;
  }
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a[i];
    const bi = b[i];
    if (ai === undefined || bi === undefined) {
      return ai === bi ? 0 : ai === undefined ? -1 : 1;
    }
    if (ai === bi) continue;
    const an = /^\d+$/.test(ai) ? Number(ai) : null;
    const bn = /^\d+$/.test(bi) ? Number(bi) : null;
    if (an !== null || bn !== null) {
      if (an === null) return 1;
      if (bn === null) return -1;
      return an > bn ? 1 : -1;
    }
    return ai > bi ? 1 : -1;
  }
  return 0;
}

export function compareSemver(candidate: string, current: string): number {
  const next = parseSemver(candidate);
  const prev = parseSemver(current);
  if (!next || !prev) {
    throw new Error(`无法比较版本号: ${candidate} vs ${current}`);
  }
  for (let i = 0; i < 3; i += 1) {
    if (next.core[i] !== prev.core[i]) {
      return next.core[i]! > prev.core[i]! ? 1 : -1;
    }
  }
  return comparePrerelease(next.prerelease, prev.prerelease);
}

export function metadataFileForTarget(platform: NodeJS.Platform, arch: string = process.arch): string | null {
  if (platform === 'win32') {
    return 'latest.yml';
  }
  if (platform === 'darwin') {
    return arch === 'arm64' || arch === 'x64' ? 'latest-mac.yml' : null;
  }
  if (platform === 'linux') {
    return arch === 'arm64' ? 'latest-linux-arm64.yml' : 'latest-linux.yml';
  }
  return null;
}

const ENCODED_TRAVERSAL_RE = /(?:%2e|%2f|%5c|%00|%3a)/i;

function assertSafeReleaseFileName(fileName: string): string {
  const trimmed = fileName.trim();
  const hasUnsafeChars = (value: string): boolean =>
    !value ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    value.includes(':') ||
    value.includes('\0') ||
    /[\u0000-\u001f]/.test(value);

  if (hasUnsafeChars(trimmed) || ENCODED_TRAVERSAL_RE.test(trimmed)) {
    throw new Error(`发布清单包含非法文件名: ${fileName}`);
  }

  try {
    const decoded = decodeURIComponent(trimmed);
    if (hasUnsafeChars(decoded)) {
      throw new Error(`发布清单包含非法文件名: ${fileName}`);
    }
  } catch {
    throw new Error(`发布清单包含非法文件名: ${fileName}`);
  }

  return trimmed;
}

export function decodeExpectedSha512(expectedBase64OrHex: string): Buffer {
  const trimmed = expectedBase64OrHex.trim();
  if (!trimmed) {
    throw new Error('缺少有效的 SHA-512 校验指纹');
  }
  if (HEX_SHA512_RE.test(trimmed)) {
    const hexBuf = Buffer.from(trimmed, 'hex');
    if (hexBuf.length === 64) return hexBuf;
  }
  const b64Buf = Buffer.from(trimmed, 'base64');
  if (b64Buf.length === 64) {
    return b64Buf;
  }
  throw new Error('SHA-512 校验指纹格式无效（需为 64 字节 Base64 或 128 位 Hex）');
}

export function parseLatestYml(ymlText: string): ParsedLatestYml {
  const lines = ymlText.replace(/\r\n?/g, '\n').split('\n');
  let version = '';
  let releaseDate = new Date().toISOString();
  let topPath = '';
  let topSha512 = '';
  const files: ReleaseUpdateFile[] = [];
  let inFiles = false;
  let currentFile: { url?: string; sha512?: string; size?: number } | null = null;

  const commitFile = () => {
    if (currentFile?.url && currentFile.sha512) {
      files.push({
        url: assertSafeReleaseFileName(currentFile.url),
        sha512: currentFile.sha512.trim(),
        size: Number.isFinite(currentFile.size) && (currentFile.size ?? 0) >= 0 ? currentFile.size! : 0,
      });
    }
    currentFile = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
      commitFile();
      inFiles = false;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const value = stripQuotes(trimmed.slice(colonIdx + 1));
      if (key === 'version' && value) version = normalizeSemver(value);
      else if (key === 'releaseDate' && value) releaseDate = value;
      else if (key === 'path' && value) topPath = assertSafeReleaseFileName(value);
      else if (key === 'sha512' && value) topSha512 = value.trim();
      else if (key === 'files') inFiles = true;
      continue;
    }

    if (!inFiles) continue;
    if (trimmed.startsWith('- ')) {
      commitFile();
      currentFile = {};
      const rest = trimmed.slice(2).trim();
      const colonIdx = rest.indexOf(':');
      if (colonIdx !== -1) {
        const key = rest.slice(0, colonIdx).trim();
        const value = stripQuotes(rest.slice(colonIdx + 1));
        if (key === 'url') currentFile.url = value;
        else if (key === 'sha512') currentFile.sha512 = value;
        else if (key === 'size') currentFile.size = Number(value);
      }
      continue;
    }

    if (currentFile) {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx !== -1) {
        const key = trimmed.slice(0, colonIdx).trim();
        const value = stripQuotes(trimmed.slice(colonIdx + 1));
        if (key === 'url') currentFile.url = value;
        else if (key === 'sha512') currentFile.sha512 = value;
        else if (key === 'size') currentFile.size = Number(value);
      }
    }
  }
  commitFile();

  if (!version) {
    throw new Error('发布清单缺少有效的 version 字段');
  }

  const resolvedPath = topPath || files[0]?.url || '';
  const resolvedSha512 = topSha512 || files[0]?.sha512 || '';
  if (resolvedSha512) {
    decodeExpectedSha512(resolvedSha512);
  }
  for (const file of files) {
    decodeExpectedSha512(file.sha512);
  }

  return {
    version,
    path: resolvedPath,
    sha512: resolvedSha512,
    files,
    releaseDate,
  };
}

function preferredExtensionsForPlatform(platform: NodeJS.Platform): readonly string[] {
  if (platform === 'win32') return ['.exe'];
  if (platform === 'darwin') return ['.zip', '.dmg', '.app'];
  if (platform === 'linux') return ['.appimage', '.deb'];
  throw new Error(`当前系统 (${platform}) 暂不支持应用内自动更新`);
}

function matchesArchHint(fileName: string, arch?: string): boolean {
  if (!arch) return false;
  if (arch === 'arm64') return /(?:^|[-_.])(arm64|aarch64)(?:[-_.]|$)/i.test(fileName);
  if (arch === 'x64') return /(?:^|[-_.])(x64|x86_64|amd64)(?:[-_.]|$)/i.test(fileName);
  return false;
}

function hasAnyArchHint(fileName: string): boolean {
  return /(?:^|[-_.])(arm64|aarch64|x64|x86_64|amd64|universal)(?:[-_.]|$)/i.test(fileName);
}

function pickArchMatchedAsset(
  candidates: readonly ReleaseUpdateFile[],
  arch?: string,
): ReleaseUpdateFile | undefined {
  if (candidates.length === 0) return undefined;
  if (!arch || candidates.length === 1) return candidates[0];
  return (
    candidates.find((f) => matchesArchHint(f.url, arch)) ??
    candidates.find((f) => /(?:^|[-_.])universal(?:[-_.]|$)/i.test(f.url)) ??
    candidates.find((f) => !hasAnyArchHint(f.url)) ??
    candidates[0]
  );
}

export function selectAssetFromLatestYml(
  parsed: ParsedLatestYml,
  platform: NodeJS.Platform,
  arch?: string,
): SelectedReleaseAsset {
  const preferredExts = preferredExtensionsForPlatform(platform);
  for (const ext of preferredExts) {
    const matchingExt = parsed.files.filter((f) => f.url.toLowerCase().endsWith(ext));
    const matched = pickArchMatchedAsset(matchingExt, arch);
    if (matched) {
      decodeExpectedSha512(matched.sha512);
      return {
        version: parsed.version,
        releaseDate: parsed.releaseDate,
        fileName: matched.url,
        sha512: matched.sha512,
        size: matched.size,
      };
    }
  }

  if (parsed.path && parsed.sha512) {
    const lowerPath = parsed.path.toLowerCase();
    if (preferredExts.some((ext) => lowerPath.endsWith(ext))) {
      decodeExpectedSha512(parsed.sha512);
      return {
        version: parsed.version,
        releaseDate: parsed.releaseDate,
        fileName: parsed.path,
        sha512: parsed.sha512,
        size: parsed.files.find((f) => f.url === parsed.path)?.size ?? 0,
      };
    }
  }

  throw new Error(`发布清单中未找到适用于当前系统 (${platform}) 的安装包 (${preferredExts.join(', ')})`);
}

export async function verifySha512Stream(
  filePath: string,
  expectedBase64OrHex: string,
): Promise<VerifySha512Result> {
  let expectedBuf: Buffer;
  try {
    expectedBuf = decodeExpectedSha512(expectedBase64OrHex);
  } catch (err) {
    await rm(filePath, { force: true }).catch(() => undefined);
    throw err;
  }

  const info = await stat(filePath);
  const hash = createHash('sha512');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', resolve);
  });

  const actualBuf = hash.digest();
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    await rm(filePath, { force: true }).catch(() => undefined);
    throw new Error('安装包 SHA-512 安全校验失败，文件可能已损坏或被篡改，已自动删除');
  }

  return {
    ok: true,
    sha512Base64: actualBuf.toString('base64'),
    sha512Hex: actualBuf.toString('hex'),
    size: info.size,
  };
}

function defaultFetcher(): UpdaterFetcher {
  return (url, init) => globalThis.fetch(url, init);
}

function formatNetworkError(err: unknown, context: string): Error {
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError') {
      return new Error(`${context}超时，请检查网络连接后重试`);
    }
    if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|network/i.test(err.message)) {
      return new Error(`${context}失败（无法连接更新服务器或当前处于离线状态）：${err.message}`);
    }
    return new Error(`${context}失败：${err.message}`);
  }
  return new Error(`${context}失败：${String(err)}`);
}

interface GitHubLatestReleasePayload {
  tag_name?: string;
  html_url?: string;
  body?: string;
  published_at?: string;
  prerelease?: boolean;
  assets?: Array<{
    name?: string;
    browser_download_url?: string;
    size?: number;
  }>;
}

export async function checkForReleaseUpdate(
  opts: CheckForReleaseUpdateOptions,
): Promise<ReleaseUpdateInfo> {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const repo = resolveGithubReleaseRepo(opts.repoOverride ?? opts.repo);
  const metadataFile = metadataFileForTarget(platform, arch);
  if (!metadataFile) {
    throw new Error(`当前系统 (${platform}/${arch}) 暂不支持应用内直连更新`);
  }

  const fetcher = opts.fetcher ?? defaultFetcher();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
  const currentVersion = normalizeSemver(opts.currentVersion);

  // Mode A: Direct / local mock HTTP baseUrl override (serves <baseUrl>/latest*.yml)
  if (opts.baseUrl && opts.baseUrl.trim()) {
    const cleanBase = opts.baseUrl.trim().replace(/\/+$/, '');
    const candidates =
      platform === 'linux' && metadataFile === 'latest-linux-arm64.yml'
        ? [metadataFile, 'latest-linux.yml']
        : platform === 'darwin' && arch === 'arm64'
          ? [metadataFile, 'latest-arm64-mac.yml']
          : [metadataFile];

    let yamlText: string | null = null;
    let lastStatus = 0;
    for (const candidate of candidates) {
      const ymlUrl = `${cleanBase}/${candidate}`;
      let res: Response;
      try {
        res = await fetcher(ymlUrl, {
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw formatNetworkError(err, '检查更新');
      }
      if (res.ok) {
        yamlText = await res.text();
        break;
      }
      lastStatus = res.status;
    }

    if (yamlText === null) {
      throw new Error(`获取更新清单失败 (HTTP ${lastStatus || 404})`);
    }

    const parsed = parseLatestYml(yamlText);
    const asset = selectAssetFromLatestYml(parsed, platform, arch);
    const hasUpdate = compareSemver(asset.version, currentVersion) > 0;
    return {
      ok: true,
      currentVersion,
      latestVersion: asset.version,
      hasUpdate,
      releaseDate: asset.releaseDate,
      fileName: asset.fileName,
      sha512: asset.sha512,
      size: asset.size,
      downloadUrl: `${cleanBase}/${encodeURIComponent(asset.fileName)}`,
      releasePageUrl: cleanBase,
      repo,
      platform,
      arch,
    };
  }

  // Mode B: Official GitHub Releases API
  const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  let releaseRes: Response;
  try {
    releaseRes = await fetcher(apiUrl, {
      redirect: 'follow',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'ZuorenJiandao2-Updater',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw formatNetworkError(err, '连接 GitHub Releases 检查更新');
  }

  if (!releaseRes.ok) {
    if (releaseRes.status === 404) {
      throw new Error('仓库暂无已发布的正式版本，或仓库地址不存在 (HTTP 404)');
    }
    if (releaseRes.status === 403) {
      throw new Error('GitHub 接口请求受限（常见于匿名访问限流），请稍后再试 (HTTP 403)');
    }
    throw new Error(`GitHub Releases 接口返回异常 (HTTP ${releaseRes.status})`);
  }

  const releaseJson = (await releaseRes.json()) as GitHubLatestReleasePayload;
  const tagName = typeof releaseJson.tag_name === 'string' ? releaseJson.tag_name.trim() : '';
  if (!tagName) {
    throw new Error('GitHub Releases 最新版本缺少 tag_name 字段');
  }
  if (!opts.allowPrerelease && (releaseJson.prerelease || isPrereleaseVersion(tagName))) {
    return {
      ok: true,
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      releasePageUrl: releaseJson.html_url,
      repo,
      platform,
      arch,
    };
  }

  const assets = Array.isArray(releaseJson.assets) ? releaseJson.assets : [];
  const ymlCandidates =
    platform === 'linux' && metadataFile === 'latest-linux-arm64.yml'
      ? [metadataFile, 'latest-linux.yml']
      : platform === 'darwin' && arch === 'arm64'
        ? [metadataFile, 'latest-arm64-mac.yml']
        : [metadataFile];

  let ymlUrl = '';
  for (const cand of ymlCandidates) {
    const found = assets.find((a) => a.name === cand && typeof a.browser_download_url === 'string');
    if (found?.browser_download_url) {
      ymlUrl = found.browser_download_url;
      break;
    }
  }
  if (!ymlUrl) {
    ymlUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(metadataFile)}`;
  }

  let ymlRes: Response;
  try {
    ymlRes = await fetcher(ymlUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': 'ZuorenJiandao2-Updater' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw formatNetworkError(err, '下载更新清单');
  }
  if (!ymlRes.ok) {
    if (ymlRes.status === 404 && parseSemver(tagName)) {
      const latestVersion = normalizeSemver(tagName);
      const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
      return {
        ok: true,
        currentVersion,
        latestVersion,
        hasUpdate,
        releaseDate: releaseJson.published_at,
        releasePageUrl:
          releaseJson.html_url ??
          `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`,
        notes: typeof releaseJson.body === 'string' ? releaseJson.body : undefined,
        repo,
        platform,
        arch,
      };
    }
    throw new Error(`下载更新清单失败 (HTTP ${ymlRes.status})`);
  }

  const parsed = parseLatestYml(await ymlRes.text());
  const asset = selectAssetFromLatestYml(parsed, platform, arch);
  const matchedAsset = assets.find((a) => a.name === asset.fileName && a.browser_download_url);
  const downloadUrl =
    matchedAsset?.browser_download_url ??
    `https://github.com/${repo}/releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(asset.fileName)}`;

  const hasUpdate = compareSemver(asset.version, currentVersion) > 0;
  return {
    ok: true,
    currentVersion,
    latestVersion: asset.version,
    hasUpdate,
    releaseDate: asset.releaseDate || releaseJson.published_at,
    fileName: asset.fileName,
    sha512: asset.sha512,
    size: asset.size || matchedAsset?.size || 0,
    downloadUrl,
    releasePageUrl: releaseJson.html_url ?? `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`,
    notes: typeof releaseJson.body === 'string' ? releaseJson.body : undefined,
    repo,
    platform,
    arch,
  };
}

export async function downloadVerifiedUpdate(
  opts: DownloadVerifiedUpdateOptions,
): Promise<DownloadUpdateResult> {
  const downloadUrl = opts.downloadUrl ?? opts.updateInfo?.downloadUrl;
  const expectedSha512 = opts.expectedSha512 ?? opts.updateInfo?.sha512;
  const expectedSize = opts.expectedSize ?? opts.updateInfo?.size ?? 0;
  const rawFileName = opts.fileName ?? opts.updateInfo?.fileName;
  const rawVersion = opts.version ?? opts.updateInfo?.latestVersion ?? '0.0.0';

  if (!downloadUrl) {
    throw new Error('缺少更新包下载地址，请先检查更新');
  }
  if (!expectedSha512) {
    throw new Error('缺少更新包 SHA-512 安全指纹，拒绝下载未校验文件');
  }
  decodeExpectedSha512(expectedSha512);

  const fileName = assertSafeReleaseFileName(
    rawFileName || decodeURIComponent(new URL(downloadUrl).pathname.split('/').pop() || 'update.bin'),
  );
  const version = normalizeSemver(rawVersion);
  const versionDir = join(opts.destDir, version);
  const assetPath = join(versionDir, fileName);
  const partPath = `${assetPath}.part`;

  await mkdir(versionDir, { recursive: true });

  const emit = (ev: UpdateProgressEvent) => {
    opts.onProgress?.(ev);
  };

  // Reuse already verified cached file if intact
  if (existsSync(assetPath)) {
    try {
      const existing = await verifySha512Stream(assetPath, expectedSha512);
      if (expectedSize <= 0 || existing.size === expectedSize) {
        emit({
          stage: 'ready',
          percent: 100,
          transferred: existing.size,
          total: existing.size,
          message: '更新包已就绪并通过 SHA-512 校验',
        });
        return {
          ok: true,
          version,
          filePath: assetPath,
          sha512Verified: true,
          size: existing.size,
        };
      }
      await rm(assetPath, { force: true }).catch(() => undefined);
    } catch {
      // verifySha512Stream already deleted corrupted file
    }
  }

  await rm(partPath, { force: true }).catch(() => undefined);

  const fetcher = opts.fetcher ?? defaultFetcher();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  let response: Response;
  try {
    response = await fetcher(downloadUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': 'ZuorenJiandao2-Updater' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const wrapped = formatNetworkError(err, '下载更新包');
    emit({ stage: 'error', percent: 0, transferred: 0, total: expectedSize || 1, message: wrapped.message });
    throw wrapped;
  }

  if (!response.ok) {
    const err = new Error(`下载更新包失败 (HTTP ${response.status})`);
    emit({ stage: 'error', percent: 0, transferred: 0, total: expectedSize || 1, message: err.message });
    throw err;
  }

  const headerLen = Number(response.headers.get('content-length') ?? 0);
  const totalBytes =
    expectedSize > 0
      ? expectedSize
      : Number.isFinite(headerLen) && headerLen > 0
        ? headerLen
        : 0;

  let transferred = 0;
  let lastEmitAt = 0;
  let lastPercent = -1;
  const reportDownload = (force = false) => {
    const pct = totalBytes > 0 ? Math.min(95, Math.max(0, (transferred / totalBytes) * 95)) : 0;
    const now = Date.now();
    if (force || pct - lastPercent >= 1 || now - lastEmitAt >= 120) {
      lastEmitAt = now;
      lastPercent = pct;
      emit({
        stage: 'downloading',
        percent: pct,
        transferred,
        total: totalBytes || transferred || 1,
      });
    }
  };

  const fileStream = createWriteStream(partPath);
  let streamDrainReject: ((err: Error) => void) | null = null;
  let streamError: Error | null = null;
  fileStream.on('error', (err) => {
    streamError = err instanceof Error ? err : new Error(String(err));
    if (streamDrainReject) {
      const rej = streamDrainReject;
      streamDrainReject = null;
      rej(streamError);
    }
  });
  try {
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (streamError) throw streamError;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        transferred += buf.byteLength;
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const onDrain = () => {
            if (settled) return;
            settled = true;
            streamDrainReject = null;
            resolve();
          };
          streamDrainReject = (err) => {
            if (settled) return;
            settled = true;
            fileStream.removeListener('drain', onDrain);
            reject(err);
          };
          const canContinue = fileStream.write(buf, (err) => {
            if (err && !settled) {
              settled = true;
              streamDrainReject = null;
              fileStream.removeListener('drain', onDrain);
              reject(err);
            }
          });
          if (canContinue && !settled) {
            settled = true;
            streamDrainReject = null;
            resolve();
          } else if (!settled) {
            fileStream.once('drain', onDrain);
          }
        });
        reportDownload();
      }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      transferred = buf.byteLength;
      await new Promise<void>((resolve, reject) => {
        fileStream.write(buf, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }

    await new Promise<void>((resolve, reject) => {
      fileStream.end((err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (expectedSize > 0 && transferred !== expectedSize) {
      throw new Error(`更新包大小校验不一致（预期 ${expectedSize} 字节，实际 ${transferred} 字节）`);
    }

    emit({
      stage: 'verifying',
      percent: 97,
      transferred,
      total: totalBytes || transferred || 1,
      message: '正在验证安装包 SHA-512 安全指纹…',
    });

    await rename(partPath, assetPath);
    const verified = await verifySha512Stream(assetPath, expectedSha512);

    emit({
      stage: 'ready',
      percent: 100,
      transferred: verified.size,
      total: verified.size,
      message: '更新包下载并校验通过',
    });

    return {
      ok: true,
      version,
      filePath: assetPath,
      sha512Verified: true,
      size: verified.size,
    };
  } catch (err) {
    await new Promise<void>((resolve) => {
      if (fileStream.closed || fileStream.destroyed) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 1000);
      timer.unref?.();
      fileStream.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      fileStream.destroy();
    });
    await rm(partPath, { force: true }).catch(() => undefined);
    await rm(assetPath, { force: true }).catch(() => undefined);
    const message = err instanceof Error ? err.message : String(err);
    emit({
      stage: 'error',
      percent: 0,
      transferred,
      total: totalBytes || transferred || 1,
      message,
    });
    throw err instanceof Error ? err : new Error(message);
  }
}

export function resolveMacAppBundlePath(execPath: string): string | null {
  const normalized = execPath.replaceAll('\\', '/').trim();
  const marker = '.app/Contents/';
  const idx = normalized.toLowerCase().indexOf(marker.toLowerCase());
  if (idx === -1) return null;
  const bundlePath = normalized.slice(0, idx + '.app'.length);
  return bundlePath || null;
}

function defaultCanWriteDir(dirPath: string): boolean {
  try {
    accessSync(dirPath, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function validateMacInstallTarget(
  appBundlePath: string | null,
  canWriteDir: (dirPath: string) => boolean = defaultCanWriteDir,
): MacInstallTargetCheck {
  if (!appBundlePath) {
    return {
      ok: false,
      reason: '无法识别当前 macOS 应用目录；请先将星火剪拖入“应用程序”文件夹后重试。',
    };
  }
  if (appBundlePath.startsWith('/Volumes/')) {
    return {
      ok: false,
      reason: '当前正在磁盘镜像（DMG）中直接运行；请先将软件拖入“应用程序”后再使用应用内更新。',
    };
  }
  if (appBundlePath.includes('/AppTranslocation/')) {
    return {
      ok: false,
      reason: 'macOS 正在隔离路径中运行软件；请先打开“应用程序”启动一次星火剪，之后即可应用内更新。',
    };
  }
  const parentDir = appBundlePath.startsWith('/')
    ? pathPosix.dirname(appBundlePath)
    : dirname(appBundlePath);
  if (!canWriteDir(parentDir)) {
    return {
      ok: false,
      reason: '当前“应用程序”目录缺少写入权限，无法原地替换；请手动下载安装包或移至可写目录。',
    };
  }
  if (existsSync(appBundlePath) && !canWriteDir(appBundlePath)) {
    return {
      ok: false,
      reason: '当前应用包缺少写入权限，无法执行原地替换更新。',
    };
  }
  return { ok: true, appBundlePath };
}

async function runExecFile(
  command: string,
  args: readonly string[],
  timeoutMs = 120_000,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref?.();
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 1500) stderr += chunk;
    });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${command} timed out after ${timeoutMs}ms`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${code ?? 'unknown'}: ${stderr.trim()}`));
      }
    });
  });
}

async function findExtractedMacAppBundle(extractDir: string): Promise<string> {
  const entries = await readdir(extractDir, { withFileTypes: true });
  const appDirs = entries
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const preferredName of ['SparkCut.app', 'ZuorenJiandao 2.0.app', 'ZuorenJiandao2.app', 'ZuorenJiandao.app']) {
    const match = appDirs.find((entry) => entry.name === preferredName);
    if (match) {
      const candidate = join(extractDir, match.name);
      if (existsSync(join(candidate, 'Contents'))) return candidate;
    }
  }
  for (const entry of appDirs) {
    const candidate = join(extractDir, entry.name);
    if (existsSync(join(candidate, 'Contents'))) return candidate;
  }
  throw new Error('解压后的 macOS 更新包中未找到有效的应用包 (.app)');
}

async function moveOrCopyPath(src: string, dest: string): Promise<void> {
  try {
    await rename(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EXDEV') {
      await cp(src, dest, { recursive: true });
      await rm(src, { recursive: true, force: true }).catch(() => undefined);
    } else {
      throw err;
    }
  }
}

function defaultSpawnDetached(request: DetachedSpawnRequest): void {
  const child = spawn(request.command, [...request.args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

function windowsPowerShellPath(): string {
  const root = process.env.SystemRoot?.trim();
  if (root) {
    const builtIn = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (existsSync(builtIn)) return builtIn;
  }
  return 'powershell.exe';
}

export function buildWindowsUpdateScript(): string {
  return [
    'param(',
    '  [int]$OldPid,',
    '  [string]$InstallerPath,',
    '  [string]$InstallDir,',
    '  [string]$ExePath,',
    '  [string]$LogPath',
    ')',
    '$ErrorActionPreference = "Continue"',
    'for ($i = 0; $i -lt 150; $i++) {',
    '  if (-not (Get-Process -Id $OldPid -ErrorAction SilentlyContinue)) { break }',
    '  Start-Sleep -Milliseconds 200',
    '}',
    'if (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) {',
    '  "Old process $OldPid did not exit within 30s; aborting silent install" | Out-File -FilePath $LogPath -Encoding utf8',
    '  exit 1',
    '}',
    'Start-Sleep -Milliseconds 300',
    '$psi = New-Object System.Diagnostics.ProcessStartInfo',
    '$psi.FileName = $InstallerPath',
    '$psi.Arguments = "/S /D=$InstallDir"',
    '$psi.UseShellExecute = $true',
    '$proc = [System.Diagnostics.Process]::Start($psi)',
    'if ($null -eq $proc) {',
    '  "Failed to launch silent installer" | Out-File -FilePath $LogPath -Encoding utf8',
    '  Start-Process -FilePath $InstallerPath',
    '  exit 1',
    '}',
    '$proc.WaitForExit()',
    'if ($proc.ExitCode -eq 0 -and (Test-Path -LiteralPath $ExePath)) {',
    '  Start-Process -FilePath $ExePath',
    '  exit 0',
    '}',
    '"Silent upgrade exited with code $($proc.ExitCode)" | Out-File -FilePath $LogPath -Encoding utf8',
    'Start-Process -FilePath $InstallerPath',
    'exit $proc.ExitCode',
    '',
  ].join('\r\n');
}

export function buildMacSwapScript(): string {
  return [
    '#!/bin/sh',
    'set -u',
    'OLD_PID="$1"',
    'TARGET_APP="$2"',
    'STAGED_APP="$3"',
    'BACKUP_APP="$4"',
    'LOG_FILE="$5"',
    'exec >"$LOG_FILE" 2>&1',
    'i=0',
    'while kill -0 "$OLD_PID" 2>/dev/null; do',
    '  i=$((i + 1))',
    '  if [ "$i" -ge 150 ]; then',
    '    echo "Timed out waiting for process $OLD_PID to exit"',
    '    exit 1',
    '  fi',
    '  sleep 0.2',
    'done',
    'if [ ! -d "$STAGED_APP" ]; then',
    '  echo "Missing staged app bundle: $STAGED_APP"',
    '  exit 1',
    'fi',
    'rm -rf "$BACKUP_APP"',
    'if [ -e "$TARGET_APP" ]; then',
    '  if ! mv "$TARGET_APP" "$BACKUP_APP"; then',
    '    echo "Failed to move existing app bundle to backup"',
    '    exit 1',
    '  fi',
    'fi',
    'if ! mv "$STAGED_APP" "$TARGET_APP" 2>/dev/null; then',
    '  rm -rf "$TARGET_APP"',
    '  if ! /usr/bin/ditto "$STAGED_APP" "$TARGET_APP"; then',
    '    rm -rf "$TARGET_APP"',
    '    if [ -e "$BACKUP_APP" ]; then mv "$BACKUP_APP" "$TARGET_APP"; fi',
    '    echo "Failed to swap staged app bundle into target path"',
    '    exit 1',
    '  fi',
    'fi',
    '/usr/bin/xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true',
    '/usr/bin/open -n "$TARGET_APP" || true',
    'rm -rf "$BACKUP_APP" "$STAGED_APP"',
    'exit 0',
    '',
  ].join('\n');
}

export function buildLinuxSwapScript(): string {
  return [
    '#!/bin/sh',
    'set -u',
    'OLD_PID="$1"',
    'TARGET_APP="$2"',
    'STAGED_APP="$3"',
    'BACKUP_APP="$4"',
    'LOG_FILE="$5"',
    'exec >"$LOG_FILE" 2>&1',
    'i=0',
    'while kill -0 "$OLD_PID" 2>/dev/null; do',
    '  i=$((i + 1))',
    '  if [ "$i" -ge 150 ]; then',
    '    echo "Timed out waiting for process $OLD_PID to exit"',
    '    exit 1',
    '  fi',
    '  sleep 0.2',
    'done',
    'if [ ! -f "$STAGED_APP" ]; then',
    '  echo "Missing staged AppImage: $STAGED_APP"',
    '  exit 1',
    'fi',
    'rm -f "$BACKUP_APP"',
    'if [ -e "$TARGET_APP" ]; then',
    '  if ! mv "$TARGET_APP" "$BACKUP_APP"; then',
    '    echo "Failed to move current AppImage to backup"',
    '    exit 1',
    '  fi',
    'fi',
    'if ! (mv "$STAGED_APP" "$TARGET_APP" 2>/dev/null || cp -f "$STAGED_APP" "$TARGET_APP"); then',
    '  rm -f "$TARGET_APP"',
    '  if [ -e "$BACKUP_APP" ]; then mv "$BACKUP_APP" "$TARGET_APP"; fi',
    '  echo "Failed to install new AppImage"',
    '  exit 1',
    'fi',
    'chmod 0755 "$TARGET_APP"',
    'nohup "$TARGET_APP" >/dev/null 2>&1 &',
    'rm -f "$BACKUP_APP" "$STAGED_APP"',
    'exit 0',
    '',
  ].join('\n');
}

export async function stageAndApplyUpdate(
  opts: StageAndApplyUpdateOptions,
): Promise<ApplyUpdateResult> {
  const platform = opts.platform ?? process.platform;
  const canWriteDir = opts.canWriteDir ?? defaultCanWriteDir;
  const spawnDetached = opts.spawnDetached ?? defaultSpawnDetached;
  const workDir = opts.workDir ?? dirname(opts.artifactPath);
  const oldPid = String(opts.pid ?? process.pid);

  if (opts.expectedSha512) {
    const info = await stat(opts.artifactPath).catch(() => null);
    if (!info) {
      throw new Error(`找不到待安装的更新文件: ${opts.artifactPath}`);
    }
    if (info.isFile()) {
      await verifySha512Stream(opts.artifactPath, opts.expectedSha512);
    }
  } else if (!existsSync(opts.artifactPath)) {
    throw new Error(`找不到待安装的更新文件: ${opts.artifactPath}`);
  }

  if (platform === 'win32') {
    const exePath = resolvePath(opts.exePath ?? process.execPath);
    const installDir = opts.installDir ?? dirname(exePath);
    if (opts.launchInstaller) {
      await opts.launchInstaller(opts.artifactPath, ['/S', `/D=${installDir}`]);
      opts.quitApp?.();
      return {
        ok: true,
        applied: true,
        targetPath: exePath,
        message: '已完成安装包 SHA-512 校验并启动安装程序',
      };
    }

    const logFile = join(workDir, 'apply-update.log');
    const scriptPath = join(workDir, 'apply-win-update.ps1');
    await mkdir(workDir, { recursive: true });
    writeFileSync(scriptPath, `\uFEFF${buildWindowsUpdateScript()}`, { encoding: 'utf8' });
    spawnDetached({
      command: windowsPowerShellPath(),
      args: [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        scriptPath,
        '-OldPid',
        oldPid,
        '-InstallerPath',
        opts.artifactPath,
        '-InstallDir',
        installDir,
        '-ExePath',
        exePath,
        '-LogPath',
        logFile,
      ],
    });
    opts.quitApp?.();
    return {
      ok: true,
      applied: true,
      targetPath: exePath,
      message: '已完成安装包 SHA-512 校验，正在退出并启动更新安装程序',
    };
  }

  if (platform === 'darwin') {
    const targetAppPath = opts.targetAppPath ?? resolveMacAppBundlePath(opts.exePath ?? process.execPath);
    const targetCheck = validateMacInstallTarget(targetAppPath, canWriteDir);
    if (!targetCheck.ok || !targetCheck.appBundlePath) {
      throw new Error(targetCheck.reason ?? 'macOS 应用目录写入权限校验失败');
    }
    const resolvedTarget = targetCheck.appBundlePath;

    let stagedAppPath = opts.stagedAppPath;
    if (!stagedAppPath) {
      if (opts.artifactPath.toLowerCase().endsWith('.app')) {
        stagedAppPath = opts.artifactPath;
      } else {
        const extractDir = opts.extractDir ?? join(workDir, 'extracted');
        await rm(extractDir, { recursive: true, force: true });
        await mkdir(extractDir, { recursive: true });
        const extractor =
          opts.extractMacZip ??
          ((zipPath: string, destDir: string) => runExecFile('/usr/bin/ditto', ['-x', '-k', zipPath, destDir]));
        await extractor(opts.artifactPath, extractDir);
        stagedAppPath = await findExtractedMacAppBundle(extractDir);
      }
    }

    if (!existsSync(stagedAppPath)) {
      throw new Error(`找不到解压后的 macOS 应用包: ${stagedAppPath}`);
    }

    const stripQuarantine =
      opts.stripMacQuarantine ??
      (async (targetPath: string) => {
        if (process.platform === 'darwin') {
          await runExecFile('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', targetPath]).catch(() => undefined);
        }
      });

    await stripQuarantine(stagedAppPath);

    const backupPath = `${resolvedTarget}.bak`;
    if (opts.detached && opts.quitApp) {
      const scriptPath = join(workDir, 'apply-mac-update.sh');
      const logFile = join(workDir, 'apply-update.log');
      await mkdir(workDir, { recursive: true });
      writeFileSync(scriptPath, buildMacSwapScript(), { mode: 0o755, encoding: 'utf8' });
      spawnDetached({
        command: '/bin/sh',
        args: [scriptPath, oldPid, resolvedTarget, stagedAppPath, backupPath, logFile],
      });
      opts.quitApp();
      return {
        ok: true,
        applied: true,
        targetPath: resolvedTarget,
        backupPath,
        message: '已清除隔离属性并启动 macOS 原地更新替换，即将重启应用',
      };
    }

    await rm(backupPath, { recursive: true, force: true });
    const hadOriginal = existsSync(resolvedTarget);
    if (hadOriginal) {
      await rename(resolvedTarget, backupPath);
    }

    try {
      if (opts.swapTarget) {
        await opts.swapTarget(stagedAppPath, resolvedTarget);
      } else {
        await moveOrCopyPath(stagedAppPath, resolvedTarget);
      }
      if (opts.validateInstalled) {
        await opts.validateInstalled(resolvedTarget);
      } else if (!existsSync(resolvedTarget)) {
        throw new Error('新版本应用包未能写入目标位置');
      }
      await stripQuarantine(resolvedTarget);
      await rm(backupPath, { recursive: true, force: true }).catch(() => undefined);
      return {
        ok: true,
        applied: true,
        targetPath: resolvedTarget,
        backupPath,
        message: 'macOS 应用已原地更新并解除隔离属性',
      };
    } catch (swapErr) {
      let rolledBack = false;
      try {
        await rm(resolvedTarget, { recursive: true, force: true }).catch(() => undefined);
        if (hadOriginal && existsSync(backupPath)) {
          await rename(backupPath, resolvedTarget);
          rolledBack = true;
        }
      } catch {
        rolledBack = false;
      }
      const errMsg = swapErr instanceof Error ? swapErr.message : String(swapErr);
      const err = new Error(
        rolledBack
          ? `macOS 原地替换失败，已自动回滚原版本 (.app.bak -> .app)：${errMsg}`
          : `macOS 原地替换失败且未能恢复备份：${errMsg}`,
      ) as Error & { rolledBack: boolean; backupPath: string; targetPath: string };
      err.rolledBack = rolledBack;
      err.backupPath = backupPath;
      err.targetPath = resolvedTarget;
      throw err;
    }
  }

  if (platform === 'linux') {
    const targetAppImage = opts.targetAppImagePath ?? process.env.APPIMAGE ?? '';
    if (!targetAppImage) {
      throw new Error('未检测到当前 AppImage 运行路径，请手动下载安装包覆盖更新');
    }
    if (!canWriteDir(dirname(targetAppImage))) {
      throw new Error('当前 AppImage 所在目录缺少写入权限，无法原地替换更新');
    }

    await chmod(opts.artifactPath, 0o755).catch(() => undefined);
    const backupPath = `${targetAppImage}.bak`;

    if (opts.detached && opts.quitApp) {
      const scriptPath = join(workDir, 'apply-linux-update.sh');
      const logFile = join(workDir, 'apply-update.log');
      await mkdir(workDir, { recursive: true });
      writeFileSync(scriptPath, buildLinuxSwapScript(), { mode: 0o755, encoding: 'utf8' });
      spawnDetached({
        command: '/bin/sh',
        args: [scriptPath, oldPid, targetAppImage, opts.artifactPath, backupPath, logFile],
      });
      opts.quitApp();
      return {
        ok: true,
        applied: true,
        targetPath: targetAppImage,
        backupPath,
        message: '已完成校验并启动 Linux AppImage 原地更新替换，即将重启应用',
      };
    }

    await rm(backupPath, { force: true });
    const hadOriginal = existsSync(targetAppImage);
    if (hadOriginal) {
      await rename(targetAppImage, backupPath);
    }

    try {
      if (opts.swapTarget) {
        await opts.swapTarget(opts.artifactPath, targetAppImage);
      } else {
        await moveOrCopyPath(opts.artifactPath, targetAppImage);
      }
      await chmod(targetAppImage, 0o755).catch(() => undefined);
      if (opts.validateInstalled) {
        await opts.validateInstalled(targetAppImage);
      } else if (!existsSync(targetAppImage)) {
        throw new Error('新版本 AppImage 未能写入目标路径');
      }
      await rm(backupPath, { force: true }).catch(() => undefined);
      return {
        ok: true,
        applied: true,
        targetPath: targetAppImage,
        backupPath,
        message: 'Linux AppImage 已原地替换并赋予执行权限',
      };
    } catch (swapErr) {
      let rolledBack = false;
      try {
        await rm(targetAppImage, { force: true }).catch(() => undefined);
        if (hadOriginal && existsSync(backupPath)) {
          await rename(backupPath, targetAppImage);
          rolledBack = true;
        }
      } catch {
        rolledBack = false;
      }
      const errMsg = swapErr instanceof Error ? swapErr.message : String(swapErr);
      const err = new Error(
        rolledBack
          ? `Linux AppImage 替换失败，已自动回滚原版本 (.AppImage.bak -> .AppImage)：${errMsg}`
          : `Linux AppImage 替换失败且未能恢复备份：${errMsg}`,
      ) as Error & { rolledBack: boolean; backupPath: string; targetPath: string };
      err.rolledBack = rolledBack;
      err.backupPath = backupPath;
      err.targetPath = targetAppImage;
      throw err;
    }
  }

  throw new Error(`当前平台 (${platform}) 暂不支持应用内自更新`);
}

export function getUpdatesCacheDir(cacheRoot: string): string {
  return path.join(cacheRoot, 'updates');
}
