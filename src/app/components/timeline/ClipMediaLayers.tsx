import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { TimelineItem } from '../../../core/types';
import { isPlaybackBusy, usePlaybackBusy } from '../../renderer/playbackActivity';
import type { TimelineFrameWindow } from './timelineUtils';

export interface ClipMediaLayersProps {
  item: TimelineItem;
  fps: number;
  pxPerSec: number;
  scrollLeftPx?: number;
  viewportWidthPx?: number;
  visibleWindow?: TimelineFrameWindow;
  trackHeightPx?: number;
  decodeBaseUrl?: string;
  decodeToken?: string;
  isVisible?: boolean;
}

interface FilmstripMeta {
  frameCount: number;
  cellWidth: number;
  cellHeight: number;
  durationMs: number;
  startMs: number;
  endMs: number;
}

interface FilmstripCacheEntry {
  key: string;
  blobUrl: string;
  image: HTMLImageElement;
  metadata: FilmstripMeta;
  ready: boolean;
  failed: boolean;
}

interface WaveformCacheEntry {
  key: string;
  peaks: number[]; // normalized 0..1
  durationSec: number;
  failed: boolean;
}

interface SegmentReq {
  startMs: number;
  endMs: number;
  count: number;
}

interface QueuedMediaTask {
  clipToken: symbol;
  cacheKey: string;
  isDisposed: () => boolean;
  start: (signal: AbortSignal) => Promise<void>;
}

interface InflightEntry<T> {
  promise: Promise<T | null>;
  subscribers: Set<symbol>;
  abort: (() => void) | null;
  settled: boolean;
  resolveNull: () => void;
}

const MAX_FILMSTRIP_CACHE = 120;
const MAX_WAVEFORM_CACHE = 80;
const MAX_GLOBAL_CONCURRENT = 4;
const MAX_PER_CLIP_CONCURRENT = 2;

const filmstripCache = new Map<string, FilmstripCacheEntry>();
const waveformCache = new Map<string, WaveformCacheEntry>();
const inflightFilmstrips = new Map<string, Promise<FilmstripCacheEntry | null>>();
const inflightWaveforms = new Map<string, Promise<WaveformCacheEntry | null>>();
const inflightFilmstripEntries = new Map<string, InflightEntry<FilmstripCacheEntry>>();
const inflightWaveformEntries = new Map<string, InflightEntry<WaveformCacheEntry>>();
const inflightControllers = new Set<AbortController>();
const pendingFetchQueue: QueuedMediaTask[] = [];
const perClipActiveCount = new Map<symbol, number>();
let activeFetchCount = 0;

let cachedRuntimeAuth: { baseUrl: string; token: string } | null = null;
let runtimeAuthPromise: Promise<{ baseUrl: string; token: string } | null> | null = null;

function resolveRuntimeAuth(): Promise<{ baseUrl: string; token: string } | null> {
  if (cachedRuntimeAuth) return Promise.resolve(cachedRuntimeAuth);
  if (!runtimeAuthPromise) {
    runtimeAuthPromise = window.zrjdApi
      ?.getRuntimeConfig?.()
      .then((cfg) => {
        if (cfg?.decodeBaseUrl) {
          cachedRuntimeAuth = { baseUrl: cfg.decodeBaseUrl, token: cfg.decodeToken ?? '' };
          return cachedRuntimeAuth;
        }
        return null;
      })
      .catch(() => null);
  }
  return runtimeAuthPromise ?? Promise.resolve(null);
}

function pumpQueue(busy: boolean): void {
  if (busy || pendingFetchQueue.length === 0) return;
  const batch = pendingFetchQueue.splice(0, pendingFetchQueue.length);
  const remaining: QueuedMediaTask[] = [];
  for (let i = 0; i < batch.length; i += 1) {
    const task = batch[i]!;
    if (task.isDisposed()) {
      continue;
    }
    if (activeFetchCount >= MAX_GLOBAL_CONCURRENT) {
      for (let j = i; j < batch.length; j += 1) {
        if (!batch[j]!.isDisposed()) {
          remaining.push(batch[j]!);
        }
      }
      break;
    }
    const clipActive = perClipActiveCount.get(task.clipToken) ?? 0;
    if (clipActive >= MAX_PER_CLIP_CONCURRENT) {
      remaining.push(task);
      continue;
    }
    const ctrl = new AbortController();
    inflightControllers.add(ctrl);
    activeFetchCount += 1;
    perClipActiveCount.set(task.clipToken, clipActive + 1);
    let taskPromise: Promise<void>;
    try {
      taskPromise = task.start(ctrl.signal);
    } catch (err) {
      taskPromise = Promise.reject(err);
    }
    void taskPromise
      .finally(() => {
        inflightControllers.delete(ctrl);
        activeFetchCount = Math.max(0, activeFetchCount - 1);
        const nextClipActive = (perClipActiveCount.get(task.clipToken) ?? 1) - 1;
        if (nextClipActive <= 0) {
          perClipActiveCount.delete(task.clipToken);
        } else {
          perClipActiveCount.set(task.clipToken, nextClipActive);
        }
        pumpQueue(isPlaybackBusy());
      })
      .catch(() => {});
  }
  if (remaining.length > 0) {
    pendingFetchQueue.unshift(...remaining);
  }
}

function abortAllInflight(): void {
  pendingFetchQueue.length = 0;
  for (const ctrl of inflightControllers) {
    try {
      ctrl.abort();
    } catch {
      // ignore
    }
  }
  inflightControllers.clear();
  for (const entry of inflightFilmstripEntries.values()) {
    entry.abort = null;
    entry.resolveNull();
  }
  inflightFilmstripEntries.clear();
  inflightFilmstrips.clear();
  for (const entry of inflightWaveformEntries.values()) {
    entry.abort = null;
    entry.resolveNull();
  }
  inflightWaveformEntries.clear();
  inflightWaveforms.clear();
}

function touchFilmstripCache(key: string, entry: FilmstripCacheEntry): void {
  filmstripCache.delete(key);
  filmstripCache.set(key, entry);
  while (filmstripCache.size > MAX_FILMSTRIP_CACHE) {
    const oldestKey = filmstripCache.keys().next().value;
    if (!oldestKey) break;
    const evicted = filmstripCache.get(oldestKey);
    filmstripCache.delete(oldestKey);
    if (evicted?.blobUrl) {
      try {
        URL.revokeObjectURL(evicted.blobUrl);
      } catch {
        // ignore
      }
    }
  }
}

function touchWaveformCache(key: string, entry: WaveformCacheEntry): void {
  waveformCache.delete(key);
  waveformCache.set(key, entry);
  while (waveformCache.size > MAX_WAVEFORM_CACHE) {
    const oldestKey = waveformCache.keys().next().value;
    if (!oldestKey) break;
    waveformCache.delete(oldestKey);
  }
}

function isPreviewableMediaSrc(src: string | undefined): src is string {
  if (!src) return false;
  if (src.startsWith('blob:') || src.startsWith('data:')) return false;
  return true;
}

function planVisibleSegments(opts: {
  durationMs: number;
  overviewFrameCount: number;
  cellWidth: number;
  cellHeight: number;
  fps: number;
  pxPerFrame: number;
  playbackRate: number;
  heightPx: number;
  visSrcStartFrame: number;
  visSrcEndFrame: number;
}): SegmentReq[] {
  const {
    durationMs,
    overviewFrameCount,
    cellWidth,
    cellHeight,
    fps,
    pxPerFrame,
    playbackRate,
    heightPx,
    visSrcStartFrame,
    visSrcEndFrame,
  } = opts;
  if (!(durationMs > 0 && overviewFrameCount > 0 && cellWidth > 0 && cellHeight > 0 && fps > 0 && pxPerFrame > 0)) {
    return [];
  }
  const visStartMs = Math.max(0, Math.min(durationMs, (visSrcStartFrame / fps) * 1000));
  const visEndMs = Math.max(visStartMs, Math.min(durationMs, (visSrcEndFrame / fps) * 1000));
  if (!(visEndMs > visStartMs)) return [];

  const overviewStepMs = durationMs / overviewFrameCount;
  const aspect = cellWidth / cellHeight;
  const tileW = Math.max(8, heightPx * aspect);
  const rate = Math.max(0.05, playbackRate || 1);
  const tileSourceMs = ((tileW / Math.max(1e-4, pxPerFrame)) * rate / fps) * 1000;

  if (overviewStepMs <= 4_000 || overviewStepMs <= tileSourceMs * 1.35) {
    return [];
  }

  const chunkMs = tileSourceMs < 3_000 ? 16_000 : 64_000;
  if (visEndMs - visStartMs > chunkMs * 4) {
    return [];
  }
  const framesPerChunk = 8;
  const firstIdx = Math.max(0, Math.floor(visStartMs / chunkMs));
  const lastIdx = Math.max(firstIdx, Math.floor(Math.max(visStartMs, visEndMs - 1) / chunkMs));
  const out: SegmentReq[] = [];
  for (let i = firstIdx; i <= lastIdx && out.length < 4; i += 1) {
    const startMs = i * chunkMs;
    const endMs = Math.min(durationMs, (i + 1) * chunkMs);
    if (endMs <= startMs) continue;
    const count = Math.max(1, Math.min(framesPerChunk, Math.round(((endMs - startMs) / chunkMs) * framesPerChunk)));
    out.push({ startMs, endMs, count });
  }
  return out;
}

function buildWaveformSvgPath(
  peaks: readonly number[],
  durationSec: number,
  fps: number,
  srcStartFrame: number,
  srcSpanFrames: number,
  viewWidth: number,
  viewHeight: number,
  volume: number,
): string {
  if (!peaks.length || !(durationSec > 0) || !(srcSpanFrames > 0) || !(viewWidth > 0) || !(viewHeight > 0)) {
    return '';
  }
  const bars = Math.max(12, Math.min(260, Math.floor(viewWidth / 2)));
  const startSec = Math.max(0, srcStartFrame / fps);
  const spanSec = Math.max(0.01, srcSpanFrames / fps);
  const totalPeaks = peaks.length;
  const gain = Math.max(0, Math.min(2, volume));
  const midY = viewHeight / 2;
  const maxAmp = Math.max(2, viewHeight * 0.44);

  let topPts = '';
  let botPts = '';
  for (let i = 0; i < bars; i += 1) {
    const t0 = startSec + (i / bars) * spanSec;
    const t1 = startSec + ((i + 1) / bars) * spanSec;
    const idx0 = Math.max(0, Math.min(totalPeaks - 1, Math.floor((t0 / durationSec) * totalPeaks)));
    const idx1 = Math.max(idx0 + 1, Math.min(totalPeaks, Math.ceil((t1 / durationSec) * totalPeaks)));
    let maxPeak = 0;
    for (let j = idx0; j < idx1; j += 1) {
      const p = peaks[j] ?? 0;
      if (p > maxPeak) maxPeak = p;
    }
    const amp = Math.min(maxAmp, maxPeak * gain * maxAmp);
    const x = ((i + 0.5) / bars) * viewWidth;
    const yTop = (midY - amp).toFixed(1);
    const yBot = (midY + amp).toFixed(1);
    const xStr = x.toFixed(1);
    topPts += `${i === 0 ? 'M' : 'L'}${xStr} ${yTop} `;
    botPts = `L${xStr} ${yBot} ${botPts}`;
  }
  return `${topPts}${botPts}Z`;
}

async function fetchFilmstripSprite(
  cacheKey: string,
  url: string,
  params: Record<string, string>,
  signal: AbortSignal,
): Promise<FilmstripCacheEntry | null> {
  const res = await fetch(url, { signal });
  if (signal.aborted) return null;
  if (!res.ok) {
    const failedEntry: FilmstripCacheEntry = {
      key: cacheKey,
      blobUrl: '',
      image: new Image(),
      metadata: {
        frameCount: 1,
        cellWidth: 160,
        cellHeight: 90,
        durationMs: 1000,
        startMs: 0,
        endMs: 1000,
      },
      ready: false,
      failed: true,
    };
    touchFilmstripCache(cacheKey, failedEntry);
    return failedEntry;
  }
  const frameCount = Number(res.headers.get('X-Filmstrip-Frame-Count') ?? params.count ?? 8);
  const cellWidth = Number(res.headers.get('X-Filmstrip-Cell-Width') ?? 160);
  const cellHeight = Number(res.headers.get('X-Filmstrip-Cell-Height') ?? 90);
  const durationMs = Number(res.headers.get('X-Filmstrip-Duration-Ms') ?? 0);
  const startMs = Number(res.headers.get('X-Filmstrip-Start-Ms') ?? params.startMs ?? 0);
  const endMs = Number(res.headers.get('X-Filmstrip-End-Ms') ?? params.endMs ?? durationMs);
  const blob = await res.blob();
  if (signal.aborted) return null;

  const blobUrl = URL.createObjectURL(blob);
  const img = new Image();
  img.decoding = 'async';
  const entry: FilmstripCacheEntry = {
    key: cacheKey,
    blobUrl,
    image: img,
    metadata: {
      frameCount: Number.isFinite(frameCount) && frameCount > 0 ? frameCount : 8,
      cellWidth: Number.isFinite(cellWidth) && cellWidth > 0 ? cellWidth : 160,
      cellHeight: Number.isFinite(cellHeight) && cellHeight > 0 ? cellHeight : 90,
      durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : Math.max(1000, endMs),
      startMs: Number.isFinite(startMs) ? startMs : 0,
      endMs: Number.isFinite(endMs) && endMs > 0 ? endMs : durationMs,
    },
    ready: false,
    failed: false,
  };

  return await new Promise<FilmstripCacheEntry | null>((resolve) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      img.onload = null;
      img.onerror = null;
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
      resolve(null);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    img.onload = () => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      entry.ready = true;
      touchFilmstripCache(cacheKey, entry);
      resolve(entry);
    };
    img.onerror = () => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      entry.failed = true;
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
      resolve(null);
    };
    img.src = blobUrl;
  });
}

async function fetchWaveformData(
  cacheKey: string,
  url: string,
  fallbackDurationSec: number,
  signal: AbortSignal,
): Promise<WaveformCacheEntry | null> {
  const res = await fetch(url, { signal });
  if (signal.aborted) return null;
  if (!res.ok) {
    const failedEntry: WaveformCacheEntry = {
      key: cacheKey,
      peaks: [],
      durationSec: 0,
      failed: true,
    };
    touchWaveformCache(cacheKey, failedEntry);
    return failedEntry;
  }
  const data = (await res.json()) as {
    samples?: number[];
    peaks?: number[];
    durationSec?: number;
    durationMs?: number;
  };
  if (signal.aborted) return null;
  const raw = Array.isArray(data.samples)
    ? data.samples
    : Array.isArray(data.peaks)
      ? data.peaks
      : [];
  const maxRaw = raw.reduce((m, v) => (v > m ? v : m), 0);
  const normalized =
    maxRaw > 1.01
      ? raw.map((v) => Math.max(0, Math.min(1, v / 255)))
      : raw.map((v) => Math.max(0, Math.min(1, v)));
  const durSec =
    typeof data.durationSec === 'number' && data.durationSec > 0
      ? data.durationSec
      : typeof data.durationMs === 'number' && data.durationMs > 0
        ? data.durationMs / 1000
        : fallbackDurationSec;
  const entry: WaveformCacheEntry = {
    key: cacheKey,
    peaks: normalized,
    durationSec: durSec,
    failed: false,
  };
  touchWaveformCache(cacheKey, entry);
  return entry;
}

function subscribeMediaFetch<T extends { failed: boolean }>(opts: {
  clipToken: symbol;
  cacheKey: string;
  promiseMap: Map<string, Promise<T | null>>;
  entryMap: Map<string, InflightEntry<T>>;
  fetcher: (signal: AbortSignal) => Promise<T | null>;
  onReady: () => void;
  isEffectDisposed: () => boolean;
}): () => void {
  const { clipToken, cacheKey, promiseMap, entryMap, fetcher, onReady, isEffectDisposed } = opts;
  const subToken = Symbol('media-sub');

  let entry = entryMap.get(cacheKey);
  if (!entry) {
    let resolvePromise!: (val: T | null) => void;
    const promise = new Promise<T | null>((resolve) => {
      resolvePromise = resolve;
    });
    const newEntry: InflightEntry<T> = {
      promise,
      subscribers: new Set([subToken]),
      abort: null,
      settled: false,
      resolveNull: () => {
        if (!newEntry.settled) {
          newEntry.settled = true;
          resolvePromise(null);
        }
      },
    };
    entry = newEntry;
    promiseMap.set(cacheKey, promise);
    entryMap.set(cacheKey, newEntry);

    const task: QueuedMediaTask = {
      clipToken,
      cacheKey,
      isDisposed: () =>
        newEntry.subscribers.size === 0 || entryMap.get(cacheKey) !== newEntry,
      start: async (queueSignal: AbortSignal) => {
        if (
          queueSignal.aborted ||
          newEntry.subscribers.size === 0 ||
          entryMap.get(cacheKey) !== newEntry
        ) {
          newEntry.resolveNull();
          return;
        }
        const localCtrl = new AbortController();
        const onQueueAbort = () => localCtrl.abort();
        queueSignal.addEventListener('abort', onQueueAbort, { once: true });
        newEntry.abort = () => localCtrl.abort();

        try {
          const result = await fetcher(localCtrl.signal);
          if (!newEntry.settled) {
            newEntry.settled = true;
            resolvePromise(result);
          }
        } catch {
          newEntry.resolveNull();
        } finally {
          queueSignal.removeEventListener('abort', onQueueAbort);
          newEntry.abort = null;
          if (entryMap.get(cacheKey) === newEntry) {
            entryMap.delete(cacheKey);
          }
          if (promiseMap.get(cacheKey) === newEntry.promise) {
            promiseMap.delete(cacheKey);
          }
        }
      },
    };

    pendingFetchQueue.push(task);
    pumpQueue(isPlaybackBusy());
  } else {
    entry.subscribers.add(subToken);
  }

  void entry.promise.then((res) => {
    if (res && !res.failed && !isEffectDisposed()) {
      onReady();
    }
  });

  return () => {
    const current = entryMap.get(cacheKey);
    if (current !== entry) return;
    entry.subscribers.delete(subToken);
    if (entry.subscribers.size === 0) {
      entryMap.delete(cacheKey);
      if (promiseMap.get(cacheKey) === entry.promise) {
        promiseMap.delete(cacheKey);
      }
      entry.abort?.();
      entry.resolveNull();
    }
  };
}

export const ClipMediaLayers = memo(function ClipMediaLayers({
  item,
  fps,
  pxPerSec,
  scrollLeftPx = 0,
  viewportWidthPx = 1200,
  visibleWindow,
  trackHeightPx = 44,
  decodeBaseUrl,
  decodeToken,
  isVisible = true,
}: ClipMediaLayersProps) {
  const busy = usePlaybackBusy();
  const [auth, setAuth] = useState<{ baseUrl: string; token: string } | null>(() =>
    decodeBaseUrl ? { baseUrl: decodeBaseUrl, token: decodeToken ?? '' } : cachedRuntimeAuth,
  );
  const [renderRev, setRenderRev] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const clipTokenRef = useRef<symbol | null>(null);
  if (!clipTokenRef.current) {
    clipTokenRef.current = Symbol(item.id);
  }

  const isVideo = item.kind === 'video';
  const hasWave =
    item.kind === 'audio' || (item.kind === 'video' && item.audioDetached !== true);
  const src = item.src;

  useEffect(() => {
    if (decodeBaseUrl) {
      setAuth({ baseUrl: decodeBaseUrl, token: decodeToken ?? '' });
      return;
    }
    let alive = true;
    void resolveRuntimeAuth().then((resolved) => {
      if (alive && resolved) setAuth(resolved);
    });
    return () => {
      alive = false;
    };
  }, [decodeBaseUrl, decodeToken]);

  // Abort all in-flight media layer requests immediately when playback/scrubbing/zooming starts;
  // resume queued fetches once playbackActivity settles (120ms idle).
  useEffect(() => {
    if (busy) {
      abortAllInflight();
    } else {
      pumpQueue(false);
    }
  }, [busy]);

  const safeFps = Math.max(1, fps || 30);
  const pxPerFrame = Math.max(1e-4, pxPerSec / safeFps);
  const rate = Math.max(0.05, item.playbackRate ?? 1);
  const clipStart = item.startFrame;
  const clipEnd = clipStart + Math.max(1, item.durationInFrames);

  const visWin = useMemo<TimelineFrameWindow>(() => {
    if (visibleWindow) return visibleWindow;
    const startFrame = Math.max(0, Math.floor(scrollLeftPx / pxPerFrame) - 45);
    const endFrame = Math.ceil((scrollLeftPx + Math.max(320, viewportWidthPx)) / pxPerFrame) + 45;
    return { startFrame, endFrame };
  }, [visibleWindow, scrollLeftPx, viewportWidthPx, pxPerFrame]);

  const clipGeom = useMemo(() => {
    if (!isVisible) return null;
    const interStart = Math.max(clipStart, visWin.startFrame);
    const interEnd = Math.min(clipEnd, visWin.endFrame);
    if (interEnd <= interStart) return null;
    const offsetFrames = interStart - clipStart;
    const visFrames = interEnd - interStart;
    const visSrcStart = (item.srcInFrame ?? 0) + offsetFrames * rate;
    const visSrcSpan = visFrames * rate;
    return {
      leftPx: offsetFrames * pxPerFrame,
      widthPx: Math.max(1, visFrames * pxPerFrame),
      visSrcStart,
      visSrcEnd: visSrcStart + visSrcSpan,
      visSrcSpan,
    };
  }, [isVisible, clipStart, clipEnd, visWin.startFrame, visWin.endFrame, item.srcInFrame, rate, pxPerFrame]);

  const overviewKey = isVideo && isPreviewableMediaSrc(src) ? `${src}::overview` : '';
  const overviewEntry = overviewKey ? filmstripCache.get(overviewKey) : undefined;
  const waveKey = hasWave && isPreviewableMediaSrc(src) ? `${src}::wave` : '';
  const waveEntry = waveKey ? waveformCache.get(waveKey) : undefined;

  const filmstripHeightPx = Math.max(
    14,
    Math.round((trackHeightPx - 8) * (hasWave ? 0.62 : 1)),
  );

  const segmentRequests = useMemo<SegmentReq[]>(() => {
    if (!isVideo || !overviewEntry?.ready || !clipGeom) return [];
    return planVisibleSegments({
      durationMs: overviewEntry.metadata.durationMs,
      overviewFrameCount: overviewEntry.metadata.frameCount,
      cellWidth: overviewEntry.metadata.cellWidth,
      cellHeight: overviewEntry.metadata.cellHeight,
      fps: safeFps,
      pxPerFrame,
      playbackRate: rate,
      heightPx: filmstripHeightPx,
      visSrcStartFrame: clipGeom.visSrcStart,
      visSrcEndFrame: clipGeom.visSrcEnd,
    });
  }, [isVideo, overviewEntry, clipGeom, safeFps, pxPerFrame, rate, filmstripHeightPx]);

  const hasClipGeom = Boolean(clipGeom);
  const segmentReqKey = segmentRequests
    .map((s) => `${s.startMs}-${s.endMs}-${s.count}`)
    .join('|');

  // Effect A: Fetch overview filmstrip + waveform peaks when clip is in view and idle
  useEffect(() => {
    if (busy || !auth?.baseUrl || !hasClipGeom || !isPreviewableMediaSrc(src)) return;
    let disposed = false;
    const unsubscribes: Array<() => void> = [];
    const clipToken = clipTokenRef.current!;
    const triggerRender = () => setRenderRev((r) => r + 1);

    if (isVideo && overviewKey && !filmstripCache.get(overviewKey)) {
      const params = { startMs: '0', count: '8', w: '160', h: '90' };
      const qs = new URLSearchParams({ src, ...params });
      if (auth.token) qs.set('token', auth.token);
      const url = `${auth.baseUrl}/api/filmstrip?${qs.toString()}`;
      unsubscribes.push(
        subscribeMediaFetch<FilmstripCacheEntry>({
          clipToken,
          cacheKey: overviewKey,
          promiseMap: inflightFilmstrips,
          entryMap: inflightFilmstripEntries,
          fetcher: (signal) => fetchFilmstripSprite(overviewKey, url, params, signal),
          onReady: triggerRender,
          isEffectDisposed: () => disposed,
        }),
      );
    }

    if (hasWave && waveKey && !waveformCache.get(waveKey)) {
      const qs = new URLSearchParams({ src, samples: '2000' });
      if (auth.token) qs.set('token', auth.token);
      const url = `${auth.baseUrl}/api/waveform?${qs.toString()}`;
      const fallbackDurSec = Math.max(1, item.durationInFrames / safeFps);
      unsubscribes.push(
        subscribeMediaFetch<WaveformCacheEntry>({
          clipToken,
          cacheKey: waveKey,
          promiseMap: inflightWaveforms,
          entryMap: inflightWaveformEntries,
          fetcher: (signal) => fetchWaveformData(waveKey, url, fallbackDurSec, signal),
          onReady: triggerRender,
          isEffectDisposed: () => disposed,
        }),
      );
    }

    return () => {
      disposed = true;
      for (const unsub of unsubscribes) {
        unsub();
      }
    };
  }, [
    busy,
    auth?.baseUrl,
    auth?.token,
    src,
    isVideo,
    hasWave,
    overviewKey,
    waveKey,
    hasClipGeom,
    item.durationInFrames,
    safeFps,
  ]);

  // Effect B: Fetch visible LOD filmstrip segments when overview is ready and segment key changes
  useEffect(() => {
    if (
      busy ||
      !auth?.baseUrl ||
      !hasClipGeom ||
      !isVideo ||
      segmentRequests.length === 0 ||
      !isPreviewableMediaSrc(src)
    ) {
      return;
    }
    let disposed = false;
    const unsubscribes: Array<() => void> = [];
    const clipToken = clipTokenRef.current!;
    const triggerRender = () => setRenderRev((r) => r + 1);

    for (const seg of segmentRequests) {
      const segKey = `${src}::${seg.startMs}-${seg.endMs}-${seg.count}`;
      if (filmstripCache.get(segKey)) continue;
      const params = {
        startMs: String(seg.startMs),
        endMs: String(seg.endMs),
        count: String(seg.count),
        w: '160',
        h: '90',
      };
      const qs = new URLSearchParams({ src, ...params });
      if (auth.token) qs.set('token', auth.token);
      const url = `${auth.baseUrl}/api/filmstrip?${qs.toString()}`;
      unsubscribes.push(
        subscribeMediaFetch<FilmstripCacheEntry>({
          clipToken,
          cacheKey: segKey,
          promiseMap: inflightFilmstrips,
          entryMap: inflightFilmstripEntries,
          fetcher: (signal) => fetchFilmstripSprite(segKey, url, params, signal),
          onReady: triggerRender,
          isEffectDisposed: () => disposed,
        }),
      );
    }

    return () => {
      disposed = true;
      for (const unsub of unsubscribes) {
        unsub();
      }
    };
  }, [
    busy,
    auth?.baseUrl,
    auth?.token,
    src,
    isVideo,
    hasClipGeom,
    segmentReqKey,
  ]);

  // Paint Filmstrip tiles onto canvas whenever strips or geometry update
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !isVideo || !clipGeom || !src) return;

    const strips: FilmstripCacheEntry[] = [];
    for (const seg of segmentRequests) {
      const segKey = `${src}::${seg.startMs}-${seg.endMs}-${seg.count}`;
      const hit = filmstripCache.get(segKey);
      if (hit?.ready) strips.push(hit);
    }
    if (strips.length === 0 && overviewEntry?.ready) {
      strips.push(overviewEntry);
    }
    if (strips.length === 0) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = clipGeom.widthPx;
    const h = filmstripHeightPx;
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const bw = Math.max(1, Math.round(w * dpr));
    const bh = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const firstMeta = strips[0]!.metadata;
    const aspect = firstMeta.cellWidth / Math.max(1, firstMeta.cellHeight);
    const tileW = Math.max(10, h * aspect);
    const tileCount = Math.max(1, Math.ceil(w / tileW));

    for (let i = 0; i < tileCount; i += 1) {
      const x = i * tileW;
      const drawW = Math.min(tileW, w - x);
      const frac = (x + drawW * 0.5) / Math.max(1, w);
      const targetSrcFrame = clipGeom.visSrcStart + frac * clipGeom.visSrcSpan;
      const targetMs = Math.max(0, (targetSrcFrame / safeFps) * 1000);

      let chosen = strips.find(
        (s) => targetMs >= s.metadata.startMs && targetMs <= s.metadata.endMs,
      );
      if (!chosen) chosen = overviewEntry?.ready ? overviewEntry : strips[0]!;

      const spanMs = Math.max(1, chosen.metadata.endMs - chosen.metadata.startMs);
      const localFrac = Math.max(0, Math.min(0.9999, (targetMs - chosen.metadata.startMs) / spanMs));
      const frameIdx = Math.min(
        chosen.metadata.frameCount - 1,
        Math.max(0, Math.floor(localFrac * chosen.metadata.frameCount)),
      );
      const sx = frameIdx * chosen.metadata.cellWidth;
      const sw = chosen.metadata.cellWidth * (drawW / tileW);
      ctx.drawImage(
        chosen.image,
        sx,
        0,
        sw,
        chosen.metadata.cellHeight,
        x,
        0,
        drawW,
        h,
      );
    }
  }, [
    isVideo,
    clipGeom,
    src,
    segmentRequests,
    overviewEntry,
    filmstripHeightPx,
    safeFps,
    renderRev,
  ]);

  const wavePath = useMemo(() => {
    if (!hasWave || !clipGeom || !waveEntry || waveEntry.peaks.length === 0) return '';
    const waveH = isVideo ? Math.max(10, Math.round((trackHeightPx - 8) * 0.38)) : Math.max(16, trackHeightPx - 8);
    return buildWaveformSvgPath(
      waveEntry.peaks,
      waveEntry.durationSec,
      safeFps,
      clipGeom.visSrcStart,
      clipGeom.visSrcSpan,
      clipGeom.widthPx,
      waveH,
      item.volume ?? 1,
    );
  }, [hasWave, clipGeom, waveEntry, isVideo, trackHeightPx, safeFps, item.volume, renderRev]);

  if (!clipGeom) return null;

  return (
    <div
      className="zrjd-clip-media-layers"
      aria-hidden="true"
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        overflow: 'hidden',
        zIndex: 0,
      }}
    >
      {isVideo && (
        <canvas
          ref={canvasRef}
          style={{
            position: 'absolute',
            left: clipGeom.leftPx,
            top: 0,
            width: clipGeom.widthPx,
            height: hasWave ? '62%' : '100%',
            display: 'block',
            opacity: 0.78,
          }}
        />
      )}
      {hasWave && wavePath && (
        <svg
          viewBox={`0 0 ${Math.max(1, clipGeom.widthPx)} ${
            isVideo ? Math.max(10, Math.round((trackHeightPx - 8) * 0.38)) : Math.max(16, trackHeightPx - 8)
          }`}
          preserveAspectRatio="none"
          style={{
            position: 'absolute',
            left: clipGeom.leftPx,
            bottom: 0,
            width: clipGeom.widthPx,
            height: isVideo ? '38%' : '100%',
            display: 'block',
            opacity: 0.75,
          }}
        >
          <path d={wavePath} fill="rgba(255, 255, 255, 0.55)" />
        </svg>
      )}
    </div>
  );
});
