import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveRebuildableCacheRoot } from '../core/contracts';
import type { AssistantSessionEngineLike, FetchLike } from './assistantAgent';
import {
  AssistantConfigStore,
  type AssistantConfigStoreOptions,
  type StockProviderId,
} from './assistantConfig';

export type StockMediaKind = 'video' | 'image' | 'audio';

export interface StockMediaItem {
  id: string;
  provider: StockProviderId;
  kind: StockMediaKind;
  title: string;
  previewUrl?: string;
  downloadUrl: string;
  width?: number;
  height?: number;
  durationSec?: number;
  author?: string;
  license?: string;
  fileExt?: string;
}

export interface StockSearchOptions {
  query: string;
  provider?: StockProviderId;
  kind?: StockMediaKind;
  limit?: number;
}

export interface StockSearchResult {
  ok: boolean;
  available: boolean;
  provider: StockProviderId;
  kind: StockMediaKind;
  query: string;
  items: StockMediaItem[];
  reason?: string;
}

export interface StockImportRequest {
  url: string;
  projectId: string;
  provider?: StockProviderId;
  kind?: StockMediaKind;
  title?: string;
  addToTimeline?: boolean;
  track?: string;
  startFrame?: number;
}

export interface StockImportResult {
  ok: boolean;
  available: boolean;
  reason?: string;
  filePath?: string;
  imported?: unknown;
  addedToTimeline?: boolean;
}

export interface StockMediaServiceOptions {
  configStore?: AssistantConfigStore;
  configOptions?: AssistantConfigStoreOptions;
  sessionEngine: AssistantSessionEngineLike;
  cacheDir?: string;
  fetchFn?: FetchLike;
  requestTimeoutMs?: number;
}

function sanitizeDownloadExt(urlStr: string, kind: StockMediaKind, contentType?: string | null): string {
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('video/mp4')) return '.mp4';
  if (ct.includes('video/webm')) return '.webm';
  if (ct.includes('image/png')) return '.png';
  if (ct.includes('image/webp')) return '.webp';
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return '.jpg';
  if (ct.includes('audio/mpeg') || ct.includes('audio/mp3')) return '.mp3';
  if (ct.includes('audio/wav') || ct.includes('audio/x-wav')) return '.wav';
  if (ct.includes('audio/ogg')) return '.ogg';

  try {
    const ext = path.extname(new URL(urlStr).pathname).toLowerCase();
    if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
  } catch {
    // ignore
  }
  if (kind === 'video') return '.mp4';
  if (kind === 'audio') return '.mp3';
  return '.jpg';
}

function sanitizeBaseName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 48)
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

export class StockMediaService {
  private readonly configStore: AssistantConfigStore;
  private readonly sessionEngine: AssistantSessionEngineLike;
  private readonly cacheDir: string;
  private readonly fetchFn: FetchLike;
  private readonly requestTimeoutMs: number;

  constructor(opts: StockMediaServiceOptions) {
    this.configStore = opts.configStore ?? new AssistantConfigStore(opts.configOptions);
    this.sessionEngine = opts.sessionEngine;
    this.cacheDir = opts.cacheDir ?? resolveRebuildableCacheRoot();
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.requestTimeoutMs = Math.max(3000, opts.requestTimeoutMs ?? 30_000);
  }

  async searchStock(
    queryOrOpts: string | StockSearchOptions,
    providerArg?: StockProviderId,
    kindArg?: StockMediaKind,
  ): Promise<StockSearchResult> {
    const opts: StockSearchOptions =
      typeof queryOrOpts === 'string'
        ? { query: queryOrOpts, provider: providerArg, kind: kindArg }
        : queryOrOpts;

    const provider: StockProviderId = opts.provider ?? 'pexels';
    const kind: StockMediaKind = opts.kind ?? (provider === 'freesound' ? 'audio' : 'video');
    const query = (opts.query ?? '').trim();
    const limit = Math.max(1, Math.min(24, Math.round(opts.limit ?? 12)));

    const secrets = await this.configStore.resolveRuntimeSecrets();
    const apiKey = secrets.stockKeys[provider];
    if (!apiKey) {
      return {
        ok: false,
        available: false,
        provider,
        kind,
        query,
        items: [],
        reason: `未配置 ${provider.toUpperCase()} 免版权素材库密钥；请前往“偏好设置 → 内置 AI 助手”填写密钥，不影响本地素材导入。`,
      };
    }

    if (!query) {
      return {
        ok: true,
        available: true,
        provider,
        kind,
        query: '',
        items: [],
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      if (provider === 'pexels') {
        if (kind === 'audio') {
          return {
            ok: false,
            available: false,
            provider,
            kind,
            query,
            items: [],
            reason: 'Pexels 仅支持视频与图片搜索，搜索音效/音乐请切换到 Freesound。',
          };
        }
        const items =
          kind === 'video'
            ? await this.searchPexelsVideos(query, limit, apiKey, controller.signal)
            : await this.searchPexelsPhotos(query, limit, apiKey, controller.signal);
        return { ok: true, available: true, provider, kind, query, items };
      }

      if (provider === 'pixabay') {
        if (kind === 'audio') {
          return {
            ok: false,
            available: false,
            provider,
            kind,
            query,
            items: [],
            reason: 'Pixabay 公共接口仅支持视频与图片搜索，搜索音频请切换到 Freesound。',
          };
        }
        const items =
          kind === 'video'
            ? await this.searchPixabayVideos(query, limit, apiKey, controller.signal)
            : await this.searchPixabayImages(query, limit, apiKey, controller.signal);
        return { ok: true, available: true, provider, kind, query, items };
      }

      // freesound
      if (kind !== 'audio') {
        return {
          ok: false,
          available: false,
          provider,
          kind,
          query,
          items: [],
          reason: 'Freesound 仅支持音频与音效搜索，搜索视频/图片请切换到 Pexels 或 Pixabay。',
        };
      }
      const items = await this.searchFreesoundAudio(query, limit, apiKey, controller.signal);
      return { ok: true, available: true, provider, kind, query, items };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const offline = /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|aborted/i.test(msg);
      return {
        ok: false,
        available: false,
        provider,
        kind,
        query,
        items: [],
        reason: offline
          ? `当前处于离线状态或网络不可达，无法检索免版权素材库（不影响本地素材使用）：${msg}`
          : msg,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async searchPexelsPhotos(
    query: string,
    limit: number,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<StockMediaItem[]> {
    const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=${limit}`;
    const res = await this.fetchFn(url, { headers: { Authorization: apiKey }, signal });
    if (!res.ok) throw new Error(`Pexels 请求失败 (${res.status})`);
    const json = (await res.json()) as { photos?: Array<Record<string, any>> };
    return (json.photos ?? []).map((p) => ({
      id: `pexels-img-${p.id}`,
      provider: 'pexels' as const,
      kind: 'image' as const,
      title: String(p.alt || `Pexels Photo #${p.id}`),
      previewUrl: p.src?.medium ?? p.src?.small,
      downloadUrl: String(p.src?.large2x ?? p.src?.original ?? p.src?.large ?? ''),
      width: Number(p.width) || undefined,
      height: Number(p.height) || undefined,
      author: typeof p.photographer === 'string' ? p.photographer : undefined,
      license: 'Pexels License',
      fileExt: '.jpg',
    })).filter((x) => Boolean(x.downloadUrl));
  }

  private async searchPexelsVideos(
    query: string,
    limit: number,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<StockMediaItem[]> {
    const url = `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=${limit}`;
    const res = await this.fetchFn(url, { headers: { Authorization: apiKey }, signal });
    if (!res.ok) throw new Error(`Pexels 视频请求失败 (${res.status})`);
    const json = (await res.json()) as { videos?: Array<Record<string, any>> };
    const items: StockMediaItem[] = [];
    for (const v of json.videos ?? []) {
      const files = Array.isArray(v.video_files) ? v.video_files : [];
      const hd =
        files.find((f: any) => f.quality === 'hd' && f.file_type === 'video/mp4') ??
        files.find((f: any) => f.file_type === 'video/mp4') ??
        files[0];
      if (!hd?.link) continue;
      items.push({
        id: `pexels-vid-${v.id}`,
        provider: 'pexels',
        kind: 'video',
        title: `Pexels Video #${v.id}`,
        previewUrl: typeof v.image === 'string' ? v.image : undefined,
        downloadUrl: String(hd.link),
        width: Number(hd.width ?? v.width) || undefined,
        height: Number(hd.height ?? v.height) || undefined,
        durationSec: Number(v.duration) || undefined,
        author: typeof v.user?.name === 'string' ? v.user.name : undefined,
        license: 'Pexels License',
        fileExt: '.mp4',
      });
    }
    return items;
  }

  private async searchPixabayImages(
    query: string,
    limit: number,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<StockMediaItem[]> {
    const url = `https://pixabay.com/api/?key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(query)}&per_page=${limit}`;
    const res = await this.fetchFn(url, { signal });
    if (!res.ok) throw new Error(`Pixabay 请求失败 (${res.status})`);
    const json = (await res.json()) as { hits?: Array<Record<string, any>> };
    return (json.hits ?? []).map((h) => ({
      id: `pixabay-img-${h.id}`,
      provider: 'pixabay' as const,
      kind: 'image' as const,
      title: String(h.tags || `Pixabay Image #${h.id}`),
      previewUrl: h.previewURL ?? h.webformatURL,
      downloadUrl: String(h.largeImageURL ?? h.webformatURL ?? ''),
      width: Number(h.imageWidth) || undefined,
      height: Number(h.imageHeight) || undefined,
      author: typeof h.user === 'string' ? h.user : undefined,
      license: 'Pixabay License',
      fileExt: '.jpg',
    })).filter((x) => Boolean(x.downloadUrl));
  }

  private async searchPixabayVideos(
    query: string,
    limit: number,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<StockMediaItem[]> {
    const url = `https://pixabay.com/api/videos/?key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(query)}&per_page=${limit}`;
    const res = await this.fetchFn(url, { signal });
    if (!res.ok) throw new Error(`Pixabay 视频请求失败 (${res.status})`);
    const json = (await res.json()) as { hits?: Array<Record<string, any>> };
    const items: StockMediaItem[] = [];
    for (const h of json.hits ?? []) {
      const vid = h.videos?.medium ?? h.videos?.large ?? h.videos?.small ?? h.videos?.tiny;
      if (!vid?.url) continue;
      items.push({
        id: `pixabay-vid-${h.id}`,
        provider: 'pixabay',
        kind: 'video',
        title: String(h.tags || `Pixabay Video #${h.id}`),
        previewUrl: typeof h.picture_id === 'string' ? `https://i.vimeocdn.com/video/${h.picture_id}_295x166.jpg` : undefined,
        downloadUrl: String(vid.url),
        width: Number(vid.width) || undefined,
        height: Number(vid.height) || undefined,
        durationSec: Number(h.duration) || undefined,
        author: typeof h.user === 'string' ? h.user : undefined,
        license: 'Pixabay License',
        fileExt: '.mp4',
      });
    }
    return items;
  }

  private async searchFreesoundAudio(
    query: string,
    limit: number,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<StockMediaItem[]> {
    const url =
      `https://freesound.org/apiv2/search/text/?query=${encodeURIComponent(query)}` +
      `&page_size=${limit}&fields=id,name,duration,previews,username,license`;
    const res = await this.fetchFn(url, { headers: { Authorization: `Token ${apiKey}` }, signal });
    if (!res.ok) throw new Error(`Freesound 请求失败 (${res.status})`);
    const json = (await res.json()) as { results?: Array<Record<string, any>> };
    const items: StockMediaItem[] = [];
    for (const r of json.results ?? []) {
      const dl = r.previews?.['preview-hq-mp3'] ?? r.previews?.['preview-lq-mp3'];
      if (!dl) continue;
      items.push({
        id: `freesound-aud-${r.id}`,
        provider: 'freesound',
        kind: 'audio',
        title: String(r.name || `Freesound #${r.id}`),
        previewUrl: String(dl),
        downloadUrl: String(dl),
        durationSec: Number(r.duration) || undefined,
        author: typeof r.username === 'string' ? r.username : undefined,
        license: typeof r.license === 'string' ? r.license : 'Creative Commons',
        fileExt: '.mp3',
      });
    }
    return items;
  }

  async importStockToProject(req: StockImportRequest): Promise<StockImportResult> {
    const rawUrl = (req.url ?? '').trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return { ok: false, available: false, reason: '无效的素材下载链接。' };
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return { ok: false, available: false, reason: '仅支持 HTTP/HTTPS 公开免版权素材链接。' };
    }
    if (!req.projectId || !req.projectId.trim()) {
      return { ok: false, available: false, reason: '缺少目标工程 ID，无法导入素材。' };
    }

    const kind: StockMediaKind = req.kind ?? 'video';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const res = await this.fetchFn(rawUrl, { signal: controller.signal });
      if (!res.ok) {
        return {
          ok: false,
          available: false,
          reason: `素材下载失败 (${res.status}): ${res.statusText}`,
        };
      }
      const arrBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      if (buf.length === 0) {
        return { ok: false, available: false, reason: '下载的素材文件为空。' };
      }

      const ext = sanitizeDownloadExt(rawUrl, kind, res.headers?.get?.('content-type'));
      const hash = createHash('sha1').update(rawUrl).digest('hex').slice(0, 10);
      const baseName = sanitizeBaseName(req.title, `stock_${hash}`);
      const downloadDir = path.join(this.cacheDir, 'stock-downloads');
      await mkdir(downloadDir, { recursive: true });
      const filePath = path.join(downloadDir, `${baseName}_${hash}${ext}`);
      await writeFile(filePath, buf);

      const imported = (await this.sessionEngine.executeTool(
        'import_asset',
        {
          projectId: req.projectId,
          path: filePath,
          autoCommit: true,
        },
        'mcp',
      )) as Record<string, any>;

      let addedToTimeline = false;
      if (req.addToTimeline) {
        const assetId =
          imported?.imported?.[0]?.id ??
          imported?.reused?.[0]?.id ??
          imported?.assets?.[0]?.id;
        if (typeof assetId === 'string' && assetId) {
          await this.sessionEngine.executeTool(
            'edit_item',
            {
              projectId: req.projectId,
              autoCommit: true,
              adds: [
                {
                  type: kind === 'audio' ? 'audio' : kind === 'image' ? 'image' : 'video',
                  assetId,
                  ...(req.track ? { track: req.track } : {}),
                  ...(typeof req.startFrame === 'number' ? { startFrame: req.startFrame } : {}),
                },
              ],
            },
            'mcp',
          );
          addedToTimeline = true;
        }
      }

      return {
        ok: true,
        available: true,
        filePath,
        imported,
        addedToTimeline,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        available: false,
        reason: `免版权素材导入失败（不影响本地剪辑）：${msg}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
