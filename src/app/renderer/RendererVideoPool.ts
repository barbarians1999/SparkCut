import type {
  ColorRangeTag,
  ColorSpaceTag,
  DecodedFrameSurface,
  Nv12Surface,
  RgbaSurface,
  VideoDecodePool,
} from '../../core/contracts';

export type PreviewQualityTier = 'smooth' | 'original';

export interface DecodeFrameRequestOptions {
  quality?: PreviewQualityTier;
  acceptNv12?: boolean;
  signal?: AbortSignal;
  strideHint?: number;
}

const STATIC_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.avif', '.tif', '.tiff'];
const MAX_STATIC_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_VIDEO_CACHE_BYTES = 48 * 1024 * 1024;

interface CacheEntry {
  key: string;
  assetId: string;
  surface: DecodedFrameSurface;
  bytes: number;
}

interface InFlightEntry {
  promise: Promise<DecodedFrameSurface>;
  controller: AbortController;
  pinnedUnconditional: boolean;
  signals: Set<AbortSignal>;
}

function makePoolAbortError(msg = 'decode-frame aborted'): Error {
  const err = new Error(msg);
  err.name = 'AbortError';
  return err;
}

function awaitWithCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makePoolAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(makePoolAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function attachSignalToEntry(entry: InFlightEntry, signal?: AbortSignal): () => void {
  if (!signal) {
    entry.pinnedUnconditional = true;
    return () => {};
  }
  entry.signals.add(signal);
  const checkAbort = () => {
    if (entry.pinnedUnconditional || entry.controller.signal.aborted) return;
    for (const s of entry.signals) {
      if (!s.aborted) return;
    }
    entry.controller.abort();
  };
  if (signal.aborted) {
    checkAbort();
    return () => {};
  }
  signal.addEventListener('abort', checkAbort, { once: true });
  return () => {
    signal.removeEventListener('abort', checkAbort);
  };
}

export interface RendererVideoPoolCacheStats {
  mode: 'preview' | 'export';
  qualityMode: PreviewQualityTier;
  staticCachedFrames: number;
  staticCacheBytes: number;
  videoCachedFrames: number;
  videoCacheBytes: number;
  maxVideoCacheBytes: number;
  inFlightCount: number;
}

export class RendererVideoPool implements VideoDecodePool {
  readonly mode: 'preview' | 'export';
  private baseUrl: string;
  private token: string;
  private qualityMode: PreviewQualityTier;
  private readonly maxVideoCacheBytes: number;
  private readonly staticCache = new Map<string, CacheEntry>();
  private staticCacheBytes = 0;
  private readonly videoCache = new Map<string, CacheEntry>();
  private videoCacheBytes = 0;
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly assetGenerations = new Map<string, number>();
  private globalGeneration = 0;
  private playbackStrideHint = 1;
  private disposed = false;

  constructor(
    mode: 'preview' | 'export',
    baseUrl: string,
    token: string,
    qualityMode: PreviewQualityTier = 'smooth',
    maxVideoCacheBytes: number = MAX_VIDEO_CACHE_BYTES,
  ) {
    this.mode = mode;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.qualityMode = mode === 'export' ? 'original' : qualityMode;
    this.maxVideoCacheBytes = Math.max(8 * 1024 * 1024, maxVideoCacheBytes);
  }

  updateEndpoint(baseUrl: string, token: string): void {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  setPlaybackStrideHint(stride: number): void {
    if (this.mode === 'export') {
      this.playbackStrideHint = 1;
      return;
    }
    this.playbackStrideHint =
      Number.isFinite(stride) && stride >= 2 ? Math.max(1, Math.min(16, Math.round(stride))) : 1;
  }

  getQualityMode(): PreviewQualityTier {
    return this.mode === 'export' ? 'original' : this.qualityMode;
  }

  setQualityMode(mode: PreviewQualityTier): void {
    if (this.mode === 'export') return;
    if (this.qualityMode === mode) return;
    this.qualityMode = mode;
    this.globalGeneration += 1;
    this.videoCache.clear();
    this.videoCacheBytes = 0;
  }

  private getAssetGeneration(assetId: string): number {
    return (this.assetGenerations.get(assetId) ?? 0) + this.globalGeneration;
  }

  private isStaticImage(srcPath: string): boolean {
    const lower = srcPath.toLowerCase();
    return STATIC_IMAGE_EXTS.some((ext) => lower.endsWith(ext));
  }

  private getLruCached(
    map: Map<string, CacheEntry>,
    key: string,
  ): DecodedFrameSurface | undefined {
    const entry = map.get(key);
    if (!entry) return undefined;
    map.delete(key);
    map.set(key, entry);
    return entry.surface;
  }

  private putStaticCached(key: string, assetId: string, surface: DecodedFrameSurface): void {
    const bytes = surface.data.byteLength;
    if (bytes > MAX_STATIC_CACHE_BYTES) return;
    const prev = this.staticCache.get(key);
    if (prev) {
      this.staticCache.delete(key);
      this.staticCacheBytes -= prev.bytes;
    }
    while (this.staticCacheBytes + bytes > MAX_STATIC_CACHE_BYTES && this.staticCache.size > 0) {
      const oldestKey = this.staticCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.staticCache.get(oldestKey)!;
      this.staticCache.delete(oldestKey);
      this.staticCacheBytes -= oldest.bytes;
    }
    this.staticCache.set(key, { key, assetId, surface, bytes });
    this.staticCacheBytes += bytes;
  }

  private putVideoCached(key: string, assetId: string, surface: DecodedFrameSurface): void {
    const bytes = surface.data.byteLength;
    if (bytes > this.maxVideoCacheBytes) return;
    const prev = this.videoCache.get(key);
    if (prev) {
      this.videoCache.delete(key);
      this.videoCacheBytes -= prev.bytes;
    }
    while (this.videoCacheBytes + bytes > this.maxVideoCacheBytes && this.videoCache.size > 0) {
      const oldestKey = this.videoCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.videoCache.get(oldestKey)!;
      this.videoCache.delete(oldestKey);
      this.videoCacheBytes -= oldest.bytes;
    }
    this.videoCache.set(key, { key, assetId, surface, bytes });
    this.videoCacheBytes += bytes;
  }

  private getCacheKey(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    effectiveQuality: PreviewQualityTier,
    format: 'rgba' | 'nv12',
    isStatic: boolean,
  ): string {
    return isStatic
      ? `${assetId}::${srcPath}::static`
      : `${assetId}::${effectiveQuality}::${srcPath}::${frameIndex}:${format}`;
  }

  hasCachedFrame(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    preferredFormat: 'rgba' | 'nv12' = 'nv12',
    opts?: DecodeFrameRequestOptions,
  ): boolean {
    if (!srcPath) return false;
    const isStatic = this.isStaticImage(srcPath);
    const effectiveQuality: PreviewQualityTier =
      this.mode === 'export' ? 'original' : (opts?.quality ?? this.qualityMode);
    const reqFormat: 'rgba' | 'nv12' = !isStatic && preferredFormat === 'nv12' ? 'nv12' : 'rgba';
    const cacheKey = this.getCacheKey(
      assetId,
      srcPath,
      frameIndex,
      effectiveQuality,
      reqFormat,
      isStatic,
    );
    return isStatic ? this.staticCache.has(cacheKey) : this.videoCache.has(cacheKey);
  }

  getCacheStats(): RendererVideoPoolCacheStats {
    return {
      mode: this.mode,
      qualityMode: this.getQualityMode(),
      staticCachedFrames: this.staticCache.size,
      staticCacheBytes: this.staticCacheBytes,
      videoCachedFrames: this.videoCache.size,
      videoCacheBytes: this.videoCacheBytes,
      maxVideoCacheBytes: this.maxVideoCacheBytes,
      inFlightCount: this.inFlight.size,
    };
  }

  prefetch(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
    opts?: DecodeFrameRequestOptions,
  ): Promise<void> {
    if (this.disposed || !srcPath || opts?.signal?.aborted) {
      return Promise.resolve();
    }
    const isStatic = this.isStaticImage(srcPath);
    const effectiveQuality: PreviewQualityTier =
      this.mode === 'export' ? 'original' : (opts?.quality ?? this.qualityMode);
    const acceptNv12 = opts?.acceptNv12 ?? (this.mode === 'preview');
    const preferredFormat: 'rgba' | 'nv12' = !isStatic && acceptNv12 ? 'nv12' : 'rgba';
    const cacheKey = this.getCacheKey(
      assetId,
      srcPath,
      frameIndex,
      effectiveQuality,
      preferredFormat,
      isStatic,
    );
    if (isStatic) {
      if (this.staticCache.has(cacheKey)) return Promise.resolve();
    } else if (this.videoCache.has(cacheKey)) {
      return Promise.resolve();
    }
    const existing = this.inFlight.get(cacheKey);
    if (existing && !existing.controller.signal.aborted) {
      return existing.promise.then(
        () => undefined,
        () => undefined,
      );
    }
    return this.fetchSurface(
      assetId,
      srcPath,
      frameIndex,
      fps,
      preferredFormat,
      { ...opts, acceptNv12: preferredFormat === 'nv12' },
      true,
    ).then(
      () => undefined,
      () => undefined,
    );
  }

  async getFrame(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
    opts?: DecodeFrameRequestOptions,
  ): Promise<RgbaSurface> {
    const surface = await this.fetchSurface(assetId, srcPath, frameIndex, fps, 'rgba', {
      ...opts,
      acceptNv12: false,
    });
    if ('format' in surface && surface.format === 'nv12') {
      throw new Error('Unexpected NV12 surface returned for RGBA getFrame request');
    }
    return surface;
  }

  async getFrameSurface(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
    preferredFormat: 'rgba' | 'nv12' = 'rgba',
    opts?: DecodeFrameRequestOptions,
  ): Promise<DecodedFrameSurface> {
    return this.fetchSurface(assetId, srcPath, frameIndex, fps, preferredFormat, opts);
  }

  private async fetchSurface(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
    preferredFormat: 'rgba' | 'nv12',
    opts?: DecodeFrameRequestOptions,
    _isPrefetch = false,
  ): Promise<DecodedFrameSurface> {
    if (this.disposed) {
      throw new Error('RendererVideoPool has been disposed');
    }
    if (opts?.signal?.aborted) {
      throw makePoolAbortError();
    }
    const isStatic = this.isStaticImage(srcPath);
    const effectiveQuality: PreviewQualityTier =
      this.mode === 'export' ? 'original' : (opts?.quality ?? this.qualityMode);
    const reqFormat: 'rgba' | 'nv12' = !isStatic && preferredFormat === 'nv12' ? 'nv12' : 'rgba';
    const cacheKey = this.getCacheKey(
      assetId,
      srcPath,
      frameIndex,
      effectiveQuality,
      reqFormat,
      isStatic,
    );

    if (isStatic) {
      const hit = this.getLruCached(this.staticCache, cacheKey);
      if (hit) return hit;
    } else {
      const hit = this.getLruCached(this.videoCache, cacheKey);
      if (hit) return hit;
    }

    const existing = this.inFlight.get(cacheKey);
    if (existing && !existing.controller.signal.aborted) {
      const detach = attachSignalToEntry(existing, opts?.signal);
      return awaitWithCallerSignal(existing.promise, opts?.signal).finally(detach);
    }

    const genAtStart = this.getAssetGeneration(assetId);
    const controller = new AbortController();
    const entry: InFlightEntry = {
      promise: null as unknown as Promise<DecodedFrameSurface>,
      controller,
      pinnedUnconditional: !opts?.signal,
      signals: new Set<AbortSignal>(),
    };

    const detach = attachSignalToEntry(entry, opts?.signal);

    const promise = (async (): Promise<DecodedFrameSurface> => {
      const effectiveStride =
        this.mode === 'preview'
          ? Math.max(
              1,
              Math.min(
                16,
                Math.round(
                  opts?.strideHint && Number.isFinite(opts.strideHint) && opts.strideHint >= 2
                    ? opts.strideHint
                    : this.playbackStrideHint,
                ),
              ),
            )
          : 1;
      const acceptSuffix = reqFormat === 'nv12' ? '&accept=nv12' : '';
      const url = `${this.baseUrl}/api/decode-frame?quality=${encodeURIComponent(effectiveQuality)}${acceptSuffix}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Zrjd-Token': this.token,
        },
        body: JSON.stringify({
          assetId,
          srcPath,
          frameIndex,
          fps,
          mode: this.mode,
          quality: effectiveQuality,
          ...(effectiveStride > 1 ? { stride: effectiveStride } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`decode-frame failed (${res.status}): ${txt}`);
      }
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 12) {
        throw new Error('Invalid decode-frame binary payload');
      }
      const view = new DataView(buf);
      const width = view.getUint32(0, true);
      const height = view.getUint32(4, true);
      const flags = view.getUint32(8, true);
      let surface: DecodedFrameSurface;
      if ((flags & 0x100) !== 0) {
        const expectedBytes = Math.floor((width * height * 3) / 2);
        if (buf.byteLength !== 12 + expectedBytes) {
          throw new Error(
            `Invalid decode-frame NV12 payload: expected ${12 + expectedBytes} bytes, got ${buf.byteLength}`,
          );
        }
        const csCode = (flags >>> 9) & 0x3;
        const colorSpace: ColorSpaceTag =
          csCode === 0 ? 'bt709' : csCode === 1 ? 'bt601' : 'bt2020';
        const colorRange: ColorRangeTag = (flags & 0x800) !== 0 ? 'pc' : 'tv';
        const data = new Uint8Array(buf, 12);
        const nv12: Nv12Surface = {
          format: 'nv12',
          width,
          height,
          data,
          colorSpace,
          colorRange,
        };
        surface = nv12;
      } else {
        const expectedBytes = width * height * 4;
        if (buf.byteLength !== 12 + expectedBytes) {
          throw new Error(
            `Invalid decode-frame RGBA payload: expected ${12 + expectedBytes} bytes, got ${buf.byteLength}`,
          );
        }
        const premultiplied = (flags & 1) !== 0;
        const data = new Uint8Array(buf, 12);
        surface = { width, height, data, premultiplied };
      }
      if (!this.disposed && this.getAssetGeneration(assetId) === genAtStart) {
        if (isStatic) {
          this.putStaticCached(cacheKey, assetId, surface);
        } else {
          this.putVideoCached(cacheKey, assetId, surface);
        }
      }
      return surface;
    })().finally(() => {
      if (this.inFlight.get(cacheKey) === entry) {
        this.inFlight.delete(cacheKey);
      }
    });

    entry.promise = promise;
    this.inFlight.set(cacheKey, entry);
    return awaitWithCallerSignal(promise, opts?.signal).finally(detach);
  }

  async releaseInactiveCursors(activeAssetIds: ReadonlySet<string>): Promise<void> {
    if (this.disposed || this.mode !== 'export') return;
    try {
      await fetch(`${this.baseUrl}/api/release-inactive-cursors`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Zrjd-Token': this.token,
        },
        body: JSON.stringify({ activeAssetIds: [...activeAssetIds] }),
      });
    } catch {
      // non-fatal cursor cleanup
    }
  }

  evictAsset(assetId: string): void {
    this.assetGenerations.set(assetId, (this.assetGenerations.get(assetId) ?? 0) + 1);
    for (const [k, v] of this.staticCache.entries()) {
      if (v.assetId === assetId) {
        this.staticCache.delete(k);
        this.staticCacheBytes -= v.bytes;
      }
    }
    for (const [k, v] of this.videoCache.entries()) {
      if (v.assetId === assetId) {
        this.videoCache.delete(k);
        this.videoCacheBytes -= v.bytes;
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.inFlight.values()) {
      if (!entry.pinnedUnconditional) {
        entry.controller.abort();
      }
    }
    this.staticCache.clear();
    this.staticCacheBytes = 0;
    this.videoCache.clear();
    this.videoCacheBytes = 0;
    this.inFlight.clear();
    this.assetGenerations.clear();
  }
}
