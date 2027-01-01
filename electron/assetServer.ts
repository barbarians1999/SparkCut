import { randomBytes } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNv12Surface } from '../src/core/contracts';
import type { ProjectDoc } from '../src/core/types';
import type { AudioAssetCache } from '../src/media/AudioAssetCache';
import { extractFilmstripSprite } from '../src/media/FilmstripService';
import type { PreviewQualityMode, ProxyManager } from '../src/media/ProxyManager';
import type { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { extractWaveformPeaks } from '../src/media/WaveformService';
import { readJsonBody, sendJson as sendJsonBase } from '../src/platform/httpUtils';
import { getPlatformAdapter } from '../src/platform/index';
import type { HeadlessExportJob } from '../src/server/HeadlessExportRunner';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.cube': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ico': 'image/x-icon',
};

export interface HeadlessJobDescriptor {
  readonly job: HeadlessExportJob;
  readonly projectDoc: ProjectDoc;
}

export interface AssetServerFontStore {
  getFontFilePath(id: string): string | null | Promise<string | null>;
  resolveFontAsset?(id: string): Promise<{ filePath: string; mimeType?: string } | null>;
}

export const DEFAULT_ASSET_SERVER_PORT = 47891;

export interface LocalAssetServerOptions {
  readonly distDir: string;
  readonly assetsDir: string;
  readonly publicDir: string;
  readonly preferredPort?: number;
  readonly getDecodePool: () => DualModeVideoDecodePool | null;
  readonly getHeadlessDescriptor?: () => HeadlessJobDescriptor | null;
  readonly proxyManager?: ProxyManager | null;
  readonly getProxyManager?: () => ProxyManager | null;
  readonly getQualityMode?: () => PreviewQualityMode;
  readonly fontStore?: AssetServerFontStore | null;
  readonly getFontStore?: () => AssetServerFontStore | null;
  readonly audioAssetCache?: AudioAssetCache | null;
  readonly getAudioAssetCache?: () => AudioAssetCache | null;
  readonly cacheDir?: string;
}

export interface LocalAssetServerHandle {
  readonly baseUrl: string;
  readonly port: number;
  readonly token: string;
  closeAllConnections(): void;
  close(): Promise<void>;
}

function resolveInsideRoot(root: string, relPath: string): string | null {
  const clean = relPath.replace(/^\/+/, '');
  const resolved = path.resolve(root, clean);
  const normalizedRoot = path.resolve(root);
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    return null;
  }
  return resolved;
}

function normalizeLocalFileParam(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parsed = await readJsonBody(req, 1024 * 1024, { allowEmpty: true });
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

async function sendStaticFile(
  res: ServerResponse,
  filePath: string,
  cacheControlOverride?: string,
  mimeOverride?: string,
  preStat?: Stats,
): Promise<void> {
  const fileStat = preStat ?? (await stat(filePath));
  if (res.destroyed || res.writableEnded) return;
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': mimeOverride ?? MIME_TYPES[ext] ?? 'application/octet-stream',
    'Content-Length': fileStat.size,
    'Accept-Ranges': 'bytes',
    'Cache-Control':
      cacheControlOverride ?? (ext === '.html' ? 'no-cache' : 'public, max-age=3600'),
    'Access-Control-Allow-Origin': '*',
  });
  const stream = createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500);
      res.end('Read error');
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  res.once('close', () => {
    stream.destroy();
  });
  stream.pipe(res);
}

function parseByteRange(
  rangeHeader: string,
  fileSize: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return null;
  const spec = trimmed.slice(6).split(',')[0]?.trim() ?? '';
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return 'unsatisfiable';
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (rawStart === '' && rawEnd === '') return 'unsatisfiable';
  if (fileSize <= 0) return 'unsatisfiable';

  let start = 0;
  let end = fileSize - 1;
  if (rawStart === '') {
    const suffixLen = Number(rawEnd);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return 'unsatisfiable';
    start = Math.max(0, fileSize - suffixLen);
  } else {
    start = Number(rawStart);
    if (!Number.isFinite(start) || start < 0 || start >= fileSize) return 'unsatisfiable';
    if (rawEnd !== '') {
      const parsedEnd = Number(rawEnd);
      if (!Number.isFinite(parsedEnd) || parsedEnd < start) return 'unsatisfiable';
      end = Math.min(fileSize - 1, parsedEnd);
    }
  }
  return { start, end };
}

async function sendRangeFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  preStat?: Stats,
): Promise<void> {
  const ext = path.extname(filePath).toLowerCase();
  const fileStat = preStat ?? (await stat(filePath));
  if (res.destroyed || res.writableEnded) return;
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const rangeHeader = req.headers.range;

  if (typeof rangeHeader === 'string' && rangeHeader.trim().length > 0) {
    const parsed = parseByteRange(rangeHeader, fileStat.size);
    if (parsed === 'unsatisfiable') {
      res.writeHead(416, {
        'Content-Range': `bytes */${fileStat.size}`,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      });
      res.end();
      return;
    }
    if (parsed) {
      const { start, end } = parsed;
      const chunkLength = end - start + 1;
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${fileStat.size}`,
        'Content-Length': chunkLength,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
      });
      const stream = createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500);
          res.end('Read error');
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
      res.once('close', () => {
        stream.destroy();
      });
      stream.pipe(res);
      return;
    }
  }

  await sendStaticFile(res, filePath, 'no-cache', undefined, fileStat);
}

function attachAbortOnDisconnect(req: IncomingMessage, res: ServerResponse): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const ac = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) {
      ac.abort();
    }
  };
  const onReqAborted = () => {
    ac.abort();
  };
  res.once('close', onResClose);
  req.once('aborted', onReqAborted);
  return {
    signal: ac.signal,
    cleanup: () => {
      res.removeListener('close', onResClose);
      req.removeListener('aborted', onReqAborted);
    },
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  sendJsonBase(res, status, payload, { 'Access-Control-Allow-Origin': '*' });
}

function parseOptionalNumber(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : Number.NaN;
}

export async function startLocalAssetServer(
  options: LocalAssetServerOptions,
): Promise<LocalAssetServerHandle> {
  const token = randomBytes(24).toString('hex');

  const resolveProxyManager = (): ProxyManager | null =>
    options.getProxyManager?.() ?? options.proxyManager ?? null;

  const resolveFontStore = (): AssetServerFontStore | null =>
    options.getFontStore?.() ?? options.fontStore ?? null;

  const resolveAudioAssetCache = (): AudioAssetCache | null =>
    options.getAudioAssetCache?.() ?? options.audioAssetCache ?? null;

  const resolveCacheDir = (): string => {
    if (options.cacheDir) return options.cacheDir;
    const pm = resolveProxyManager();
    if (pm) return pm.getCacheRoot();
    return path.join(getPlatformAdapter().getDataDir(), 'cache');
  };

  const isAuthorized = (req: IncomingMessage, url: URL): boolean => {
    const hdr = req.headers['x-zrjd-token'];
    if (typeof hdr === 'string' && hdr === token) return true;
    const qp = url.searchParams.get('token');
    return qp === token;
  };

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, X-Zrjd-Token, Range',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Expose-Headers':
            'Content-Range, Accept-Ranges, Content-Length, X-Filmstrip-Frame-Count, X-Filmstrip-Cell-Width, X-Filmstrip-Cell-Height, X-Filmstrip-Duration-Ms, X-Filmstrip-Start-Ms, X-Filmstrip-End-Ms',
        });
        res.end();
        return;
      }

      if (pathname === '/api/decode-frame' && req.method === 'POST') {
        if (!isAuthorized(req, url)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const pool = options.getDecodePool();
        if (!pool) {
          sendJson(res, 503, { ok: false, error: 'Decode pool unavailable' });
          return;
        }
        const body = await readJsonObject(req);
        const assetId = String(body.assetId ?? '');
        const rawSrcPath = String(body.srcPath ?? '');
        const frameIndex = Number(body.frameIndex ?? 0);
        const fps = Number(body.fps ?? 30);

        const queryMode = url.searchParams.get('mode');
        const effectiveMode: 'preview' | 'export' =
          pool.mode === 'export' || body.mode === 'export' || queryMode === 'export'
            ? 'export'
            : 'preview';

        const pm = resolveProxyManager();
        const queryQuality = url.searchParams.get('quality');
        const bodyQuality = body.quality;
        const requestedQuality: PreviewQualityMode =
          queryQuality === 'original' || bodyQuality === 'original'
            ? 'original'
            : queryQuality === 'smooth' || bodyQuality === 'smooth'
              ? 'smooth'
              : (options.getQualityMode?.() ?? pm?.getPreviewQualityMode() ?? 'smooth');

        // NEVER use proxy when mode === 'export' or quality === 'original'
        const resolvedSrcPath =
          effectiveMode === 'export' || requestedQuality === 'original' || !pm
            ? rawSrcPath
            : pm.resolvePlaybackPath(assetId, rawSrcPath, 'preview', requestedQuality);

        const acceptQuery = url.searchParams.get('accept');
        const acceptBody = Array.isArray(body.acceptFormats)
          ? body.acceptFormats.map((v: unknown) => String(v))
          : [];
        const acceptNv12 = acceptQuery === 'nv12' || acceptBody.includes('nv12');

        const rawStride =
          effectiveMode === 'preview' && typeof body.stride === 'number' && Number.isFinite(body.stride)
            ? Math.max(1, Math.min(16, Math.round(body.stride)))
            : 1;

        const abortGuard = attachAbortOnDisconnect(req, res);
        try {
          if (abortGuard.signal.aborted || res.destroyed || res.writableEnded) return;
          const decodeOpts: { strideHint?: number; signal?: AbortSignal } = {
            signal: abortGuard.signal,
            ...(rawStride > 1 ? { strideHint: rawStride } : {}),
          };
          const surface =
            typeof pool.getFrameSurface === 'function'
              ? await pool.getFrameSurface(
                  assetId,
                  resolvedSrcPath,
                  frameIndex,
                  fps,
                  acceptNv12 ? 'nv12' : 'rgba',
                  decodeOpts,
                )
              : await pool.getFrame(assetId, resolvedSrcPath, frameIndex, fps);

          if (abortGuard.signal.aborted || res.destroyed || res.writableEnded) return;

          const header = Buffer.allocUnsafe(12);
          header.writeUInt32LE(surface.width, 0);
          header.writeUInt32LE(surface.height, 4);
          if (isNv12Surface(surface)) {
            const colorSpaceCode =
              surface.colorSpace === 'bt709' ? 0 : surface.colorSpace === 'bt601' ? 1 : 2;
            const flags =
              0x100 | (colorSpaceCode << 9) | (surface.colorRange === 'pc' ? 0x800 : 0);
            header.writeUInt32LE(flags >>> 0, 8);
          } else {
            header.writeUInt32LE(surface.premultiplied ? 1 : 0, 8);
          }
          const payload = Buffer.from(
            surface.data.buffer,
            surface.data.byteOffset,
            surface.data.byteLength,
          );
          if (abortGuard.signal.aborted || res.destroyed || res.writableEnded) return;
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': header.length + payload.length,
            'Access-Control-Allow-Origin': '*',
          });
          res.write(header);
          res.end(payload);
        } catch (err) {
          if (
            abortGuard.signal.aborted ||
            (err instanceof Error && err.name === 'AbortError') ||
            res.destroyed ||
            res.writableEnded
          ) {
            return;
          }
          throw err;
        } finally {
          abortGuard.cleanup();
        }
        return;
      }

      if (pathname === '/api/filmstrip' && req.method === 'GET') {
        if (!isAuthorized(req, url)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const rawSrc = url.searchParams.get('src') ?? url.searchParams.get('path') ?? '';
        const srcPath = normalizeLocalFileParam(rawSrc);
        if (!srcPath) {
          sendJson(res, 400, { ok: false, error: 'Missing src query parameter' });
          return;
        }
        const srcStat = await stat(srcPath).catch(() => null);
        if (!srcStat || !srcStat.isFile()) {
          sendJson(res, 404, { ok: false, error: 'Source file not found' });
          return;
        }

        const startMs = parseOptionalNumber(url.searchParams.get('startMs'));
        const endMs = parseOptionalNumber(url.searchParams.get('endMs'));
        const count = parseOptionalNumber(
          url.searchParams.get('count') ?? url.searchParams.get('frames'),
        );
        const width = parseOptionalNumber(
          url.searchParams.get('w') ?? url.searchParams.get('width'),
        );
        const height = parseOptionalNumber(
          url.searchParams.get('h') ?? url.searchParams.get('height'),
        );

        if (
          (startMs !== undefined && (Number.isNaN(startMs) || startMs < 0)) ||
          (endMs !== undefined && (Number.isNaN(endMs) || endMs <= (startMs ?? 0))) ||
          (count !== undefined && (Number.isNaN(count) || count < 1 || count > 64)) ||
          (width !== undefined && (Number.isNaN(width) || width < 16 || width > 640)) ||
          (height !== undefined && (Number.isNaN(height) || height < 16 || height > 360))
        ) {
          sendJson(res, 400, { ok: false, error: 'Invalid filmstrip query parameters' });
          return;
        }

        const abortGuard = attachAbortOnDisconnect(req, res);
        try {
          const sprite = await extractFilmstripSprite({
            srcPath,
            startMs,
            endMs,
            count,
            width,
            height,
            cacheDir: resolveCacheDir(),
            signal: abortGuard.signal,
          });
          if (abortGuard.signal.aborted || res.destroyed || res.writableEnded) return;
          const imgBuf = await readFile(sprite.filePath);
          if (abortGuard.signal.aborted || res.destroyed || res.writableEnded) return;
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': imgBuf.length,
            'X-Filmstrip-Frame-Count': String(sprite.frameCount),
            'X-Filmstrip-Cell-Width': String(sprite.cellWidth),
            'X-Filmstrip-Cell-Height': String(sprite.cellHeight),
            'X-Filmstrip-Duration-Ms': String(sprite.durationMs),
            'X-Filmstrip-Start-Ms': String(sprite.startMs),
            'X-Filmstrip-End-Ms': String(sprite.endMs),
            'Access-Control-Expose-Headers':
              'X-Filmstrip-Frame-Count, X-Filmstrip-Cell-Width, X-Filmstrip-Cell-Height, X-Filmstrip-Duration-Ms, X-Filmstrip-Start-Ms, X-Filmstrip-End-Ms',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(imgBuf);
        } catch (err) {
          if (
            abortGuard.signal.aborted ||
            (err instanceof Error && err.name === 'AbortError') ||
            res.destroyed ||
            res.writableEnded
          ) {
            return;
          }
          throw err;
        } finally {
          abortGuard.cleanup();
        }
        return;
      }

      if (pathname === '/api/waveform' && req.method === 'GET') {
        if (!isAuthorized(req, url)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const rawSrc = url.searchParams.get('src') ?? url.searchParams.get('path') ?? '';
        const srcPath = normalizeLocalFileParam(rawSrc);
        if (!srcPath) {
          sendJson(res, 400, { ok: false, error: 'Missing src query parameter' });
          return;
        }
        const srcStat = await stat(srcPath).catch(() => null);
        if (!srcStat || !srcStat.isFile()) {
          sendJson(res, 404, { ok: false, error: 'Source file not found' });
          return;
        }

        const samples = parseOptionalNumber(url.searchParams.get('samples'));
        if (samples !== undefined && (Number.isNaN(samples) || samples < 16 || samples > 48_000)) {
          sendJson(res, 400, { ok: false, error: 'Invalid waveform samples parameter' });
          return;
        }

        const abortGuard = attachAbortOnDisconnect(req, res);
        try {
          const waveform = await extractWaveformPeaks({
            srcPath,
            samples,
            cacheDir: resolveCacheDir(),
            signal: abortGuard.signal,
          });
          if (abortGuard.signal.aborted || res.destroyed || res.writableEnded) return;
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(JSON.stringify(waveform));
        } catch (err) {
          if (
            abortGuard.signal.aborted ||
            (err instanceof Error && err.name === 'AbortError') ||
            res.destroyed ||
            res.writableEnded
          ) {
            return;
          }
          throw err;
        } finally {
          abortGuard.cleanup();
        }
        return;
      }

      if (pathname === '/api/audio-pcm' && req.method === 'GET') {
        if (!isAuthorized(req, url)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const audioCache = resolveAudioAssetCache();
        if (!audioCache) {
          sendJson(res, 503, { ok: false, error: 'Audio cache unavailable' });
          return;
        }
        const rawSrc = url.searchParams.get('src') ?? url.searchParams.get('path') ?? '';
        const srcPath = normalizeLocalFileParam(rawSrc);
        if (!srcPath) {
          sendJson(res, 400, { ok: false, error: 'Missing src query parameter' });
          return;
        }
        const srcStat = await stat(srcPath).catch(() => null);
        if (!srcStat || !srcStat.isFile()) {
          sendJson(res, 404, { ok: false, error: 'Source file not found' });
          return;
        }

        const startSecParam = parseOptionalNumber(url.searchParams.get('startSec'));
        const durSecParam = parseOptionalNumber(url.searchParams.get('durSec'));
        const sampleRateParam = parseOptionalNumber(url.searchParams.get('sampleRate'));

        const startSec = startSecParam ?? 0;
        const durSec = durSecParam ?? 10;
        const sampleRate = sampleRateParam ?? 48_000;

        if (
          Number.isNaN(startSec) ||
          startSec < 0 ||
          Number.isNaN(durSec) ||
          durSec <= 0 ||
          durSec > 120 ||
          Number.isNaN(sampleRate) ||
          sampleRate < 8000 ||
          sampleRate > 192_000
        ) {
          sendJson(res, 400, { ok: false, error: 'Invalid audio-pcm query parameters' });
          return;
        }

        const abortGuard = attachAbortOnDisconnect(req, res);
        try {
          const pcmRes = await audioCache.readPcmWindow(srcPath, startSec, durSec, {
            sampleRate: Math.round(sampleRate),
            signal: abortGuard.signal,
          });
          if (abortGuard.signal.aborted || res.destroyed || res.writableEnded) return;
          const header = Buffer.allocUnsafe(16);
          header.writeUInt32LE(pcmRes.sampleRate >>> 0, 0);
          header.writeUInt32LE(pcmRes.channels >>> 0, 4);
          header.writeUInt32LE(pcmRes.frameCount >>> 0, 8);
          header.writeUInt32LE(0, 12); // flags=0: interleaved pcm_s16le
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': header.length + pcmRes.pcmS16Le.length,
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
          });
          res.write(header);
          res.end(pcmRes.pcmS16Le);
        } catch (err) {
          if (
            abortGuard.signal.aborted ||
            (err instanceof Error && err.name === 'AbortError') ||
            res.destroyed ||
            res.writableEnded
          ) {
            return;
          }
          throw err;
        } finally {
          abortGuard.cleanup();
        }
        return;
      }

      if (pathname.startsWith('/api/fonts/') && req.method === 'GET') {
        if (!isAuthorized(req, url)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const fontId = pathname.slice('/api/fonts/'.length).trim();
        if (!fontId || fontId.includes('/') || fontId.includes('\\') || fontId.includes('..')) {
          sendJson(res, 400, { ok: false, error: 'Invalid font id' });
          return;
        }
        const store = resolveFontStore();
        if (!store) {
          sendJson(res, 404, { ok: false, error: 'Font store unavailable' });
          return;
        }
        let fontPath: string | null = null;
        let mimeType: string | undefined;
        if (typeof store.resolveFontAsset === 'function') {
          const resolved = await store.resolveFontAsset(fontId);
          if (resolved) {
            fontPath = resolved.filePath;
            mimeType = resolved.mimeType;
          }
        } else {
          fontPath = await store.getFontFilePath(fontId);
        }
        const fontStat = fontPath ? await stat(fontPath).catch(() => null) : null;
        if (!fontPath || !fontStat || !fontStat.isFile()) {
          sendJson(res, 404, { ok: false, error: 'Font not found' });
          return;
        }
        const ext = path.extname(fontPath).toLowerCase();
        const resolvedMime =
          mimeType ??
          MIME_TYPES[ext] ??
          (ext === '.otf' ? 'font/otf' : 'font/ttf');
        await sendStaticFile(
          res,
          fontPath,
          'public, max-age=31536000, immutable',
          resolvedMime,
          fontStat,
        );
        return;
      }

      if (pathname === '/api/release-inactive-cursors' && req.method === 'POST') {
        if (!isAuthorized(req, url)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const pool = options.getDecodePool();
        const body = await readJsonObject(req);
        const ids = Array.isArray(body.activeAssetIds)
          ? body.activeAssetIds.map((v) => String(v))
          : [];
        pool?.releaseInactiveCursors(new Set(ids));
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/headless-job' && req.method === 'GET') {
        if (!isAuthorized(req, url)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const desc = options.getHeadlessDescriptor?.() ?? null;
        if (!desc) {
          sendJson(res, 404, { ok: false, error: 'No active headless job' });
          return;
        }
        sendJson(res, 200, desc);
        return;
      }

      if (pathname === '/api/local-file' && req.method === 'GET') {
        if (!isAuthorized(req, url)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const rawTarget = url.searchParams.get('src') ?? url.searchParams.get('path') ?? '';
        const rawPath = normalizeLocalFileParam(rawTarget);
        const queryQuality = url.searchParams.get('quality');
        const queryAssetId = url.searchParams.get('assetId') ?? '';
        const pm = queryQuality === 'smooth' && queryAssetId ? resolveProxyManager() : null;
        const targetPath =
          rawPath && pm && queryAssetId
            ? pm.resolvePlaybackPath(queryAssetId, rawPath, 'preview', 'smooth')
            : rawPath;
        const targetStat = targetPath ? await stat(targetPath).catch(() => null) : null;
        if (!targetPath || !targetStat || !targetStat.isFile()) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        await sendRangeFile(req, res, targetPath, targetStat);
        return;
      }

      // Bundled /assets/*
      if (pathname.startsWith('/assets/')) {
        const rel = pathname.slice('/assets/'.length);
        const target = resolveInsideRoot(options.assetsDir, rel);
        const targetStat = target ? await stat(target).catch(() => null) : null;
        if (target && targetStat?.isFile()) {
          await sendStaticFile(res, target, undefined, undefined, targetStat);
          return;
        }
        if (rel.startsWith('fonts/')) {
          const base = path.posix.basename(rel);
          if (base && base !== 'fonts') {
            const flatTarget = resolveInsideRoot(options.assetsDir, path.posix.join('fonts', base));
            const flatStat = flatTarget ? await stat(flatTarget).catch(() => null) : null;
            if (flatTarget && flatStat?.isFile()) {
              await sendStaticFile(res, flatTarget, undefined, undefined, flatStat);
              return;
            }
          }
        }
      }

      // Bundled /luts/* -> assets/luts/*
      if (pathname.startsWith('/luts/')) {
        const rel = pathname.slice('/luts/'.length);
        const target = resolveInsideRoot(path.join(options.assetsDir, 'luts'), rel);
        const targetStat = target ? await stat(target).catch(() => null) : null;
        if (target && targetStat?.isFile()) {
          await sendStaticFile(res, target, undefined, undefined, targetStat);
          return;
        }
      }

      // Bundled /fonts/* -> dist/fonts/* or public/fonts/*
      if (pathname.startsWith('/fonts/')) {
        const rel = pathname.slice('/fonts/'.length);
        const fromDist = resolveInsideRoot(path.join(options.distDir, 'fonts'), rel);
        const distStat = fromDist ? await stat(fromDist).catch(() => null) : null;
        if (fromDist && distStat?.isFile()) {
          await sendStaticFile(res, fromDist, undefined, undefined, distStat);
          return;
        }
        const fromPub = resolveInsideRoot(path.join(options.publicDir, 'fonts'), rel);
        const pubStat = fromPub ? await stat(fromPub).catch(() => null) : null;
        if (fromPub && pubStat?.isFile()) {
          await sendStaticFile(res, fromPub, undefined, undefined, pubStat);
          return;
        }
      }

      // Built Vite renderer static files from dist/
      const relDist = pathname === '/' ? 'index.html' : pathname.slice(1);
      const distFile = resolveInsideRoot(options.distDir, relDist);
      const distStat = distFile ? await stat(distFile).catch(() => null) : null;
      if (distFile && distStat?.isFile()) {
        await sendStaticFile(res, distFile, undefined, undefined, distStat);
        return;
      }

      // SPA fallback to dist/index.html
      const indexFile = path.join(options.distDir, 'index.html');
      const indexStat = await stat(indexFile).catch(() => null);
      if (indexStat?.isFile()) {
        const html = await readFile(indexFile);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': html.length,
          'Cache-Control': 'no-cache',
        });
        res.end(html);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;
  server.maxRequestsPerSocket = 0;
  server.on('connection', (sock) => {
    sock.setNoDelay(true);
  });

  const listenOnPort = (portToTry: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(portToTry, '127.0.0.1');
    });

  const preferredPort =
    typeof options.preferredPort === 'number' &&
    Number.isInteger(options.preferredPort) &&
    options.preferredPort > 0
      ? options.preferredPort
      : 0;

  if (preferredPort > 0) {
    try {
      await listenOnPort(preferredPort);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EADDRINUSE' || code === 'EACCES') {
        await listenOnPort(0);
      } else {
        throw err;
      }
    }
  } else {
    await listenOnPort(0);
  }

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    port,
    token,
    closeAllConnections: () => {
      server.closeAllConnections?.();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
