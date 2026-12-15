import React, { memo, useEffect, useRef, useState } from 'react';
import { Film, Image as ImageIcon, Music, Plus, RefreshCw } from 'lucide-react';
import type { MediaAsset } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { setActiveDraggedAssetKind } from '../timeline/timelineUtils';

interface FilmstripSpriteEntry {
  url: string;
  count: number;
}

const MAX_CACHE = 160;
const spriteCache = new Map<string, FilmstripSpriteEntry>();
const spriteInflight = new Map<string, Promise<FilmstripSpriteEntry | null>>();
const waveCache = new Map<string, number[]>();
const waveInflight = new Map<string, Promise<number[] | null>>();
let runtimeAuthCache: { baseUrl: string; token: string } | null = null;

async function getAuth(baseUrlProp?: string, tokenProp?: string): Promise<{ baseUrl: string; token: string } | null> {
  if (baseUrlProp) return { baseUrl: baseUrlProp, token: tokenProp ?? '' };
  if (runtimeAuthCache) return runtimeAuthCache;
  try {
    const cfg = await window.zrjdApi?.getRuntimeConfig?.();
    if (cfg?.decodeBaseUrl) {
      runtimeAuthCache = { baseUrl: cfg.decodeBaseUrl, token: cfg.decodeToken ?? '' };
      return runtimeAuthCache;
    }
  } catch {
    // ignore
  }
  return null;
}

function setBounded<K, V>(map: Map<K, V>, key: K, val: V): void {
  if (map.size >= MAX_CACHE) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, val);
}

async function fetchFilmstripCover(
  src: string,
  baseUrl?: string,
  token?: string,
  signal?: AbortSignal,
): Promise<FilmstripSpriteEntry | null> {
  const cached = spriteCache.get(src);
  if (cached) return cached;
  const inflight = spriteInflight.get(src);
  if (inflight) return inflight;

  const p = (async () => {
    const auth = await getAuth(baseUrl, token);
    if (!auth || signal?.aborted) return null;
    const qs = new URLSearchParams({
      src,
      startMs: '0',
      count: '8',
      w: '160',
      h: '90',
    });
    if (auth.token) qs.set('token', auth.token);
    const url = `${auth.baseUrl}/api/filmstrip?${qs.toString()}`;
    try {
      const resp = await fetch(url, { signal });
      if (!resp.ok) return null;
      const countRaw = Number(resp.headers.get('X-Filmstrip-Frame-Count') ?? '8');
      const count = Number.isFinite(countRaw) && countRaw >= 1 ? countRaw : 8;
      const blob = await resp.blob();
      if (signal?.aborted) return null;
      const blobUrl = URL.createObjectURL(blob);
      const entry = { url: blobUrl, count };
      setBounded(spriteCache, src, entry);
      return entry;
    } catch {
      return null;
    } finally {
      spriteInflight.delete(src);
    }
  })();

  spriteInflight.set(src, p);
  return p;
}

async function fetchAudioWave(
  src: string,
  baseUrl?: string,
  token?: string,
  signal?: AbortSignal,
): Promise<number[] | null> {
  const cached = waveCache.get(src);
  if (cached) return cached;
  const inflight = waveInflight.get(src);
  if (inflight) return inflight;

  const p = (async () => {
    const auth = await getAuth(baseUrl, token);
    if (!auth || signal?.aborted) return null;
    const qs = new URLSearchParams({ src, samples: '28' });
    if (auth.token) qs.set('token', auth.token);
    try {
      const resp = await fetch(`${auth.baseUrl}/api/waveform?${qs.toString()}`, { signal });
      if (!resp.ok) return null;
      const json = (await resp.json()) as { peaks?: number[] };
      const peaks = Array.isArray(json?.peaks) && json.peaks.length > 0 ? json.peaks.slice(0, 28) : null;
      if (peaks) setBounded(waveCache, src, peaks);
      return peaks;
    } catch {
      return null;
    } finally {
      waveInflight.delete(src);
    }
  })();

  waveInflight.set(src, p);
  return p;
}

function buildLocalImageUrl(src: string, baseUrl?: string, token?: string): string | null {
  const base = baseUrl || runtimeAuthCache?.baseUrl;
  const tok = token ?? runtimeAuthCache?.token ?? '';
  if (!base) return null;
  const qs = new URLSearchParams({ src });
  if (tok) qs.set('token', tok);
  return `${base}/api/local-file?${qs.toString()}`;
}

function formatDurationBadge(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export interface MediaThumbCardProps {
  asset: MediaAsset;
  fps: number;
  isSelected: boolean;
  /** 已插入时间轴 */
  isUsed?: boolean;
  canReplaceSelected: boolean;
  disabled: boolean;
  targetTrackName?: string;
  decodeBaseUrl?: string;
  decodeToken?: string;
  onClick: (asset: MediaAsset) => void;
  onContextMenu: (e: React.MouseEvent, asset: MediaAsset) => void;
  onAddToTimeline: (asset: MediaAsset) => void;
  onReplaceInPlace: (asset: MediaAsset) => void;
}

export const MediaThumbCard: React.FC<MediaThumbCardProps> = memo(function MediaThumbCard({
  asset,
  fps,
  isSelected,
  isUsed = false,
  canReplaceSelected,
  disabled,
  targetTrackName,
  decodeBaseUrl,
  decodeToken,
  onClick,
  onContextMenu,
  onAddToTimeline,
  onReplaceInPlace,
}) {
  const { tt } = useT();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(false);
  const [sprite, setSprite] = useState<FilmstripSpriteEntry | null>(() =>
    asset.kind === 'video' ? spriteCache.get(asset.src) ?? null : null,
  );
  const [peaks, setPeaks] = useState<number[] | null>(() =>
    asset.kind === 'audio' ? waveCache.get(asset.src) ?? null : null,
  );
  const [imgUrl, setImgUrl] = useState<string | null>(() =>
    asset.kind === 'image' || asset.kind === 'svg'
      ? buildLocalImageUrl(asset.src, decodeBaseUrl, decodeToken)
      : null,
  );
  const [scrubIdx, setScrubIdx] = useState<number>(0);
  const [isScrubbing, setIsScrubbing] = useState(false);

  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          io.disconnect();
        }
      },
      { rootMargin: '120px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!inView) return;
    const ctrl = new AbortController();
    if (asset.kind === 'video') {
      const cached = spriteCache.get(asset.src);
      if (cached) {
        setSprite(cached);
      } else {
        void fetchFilmstripCover(asset.src, decodeBaseUrl, decodeToken, ctrl.signal).then((res) => {
          if (res && !ctrl.signal.aborted) setSprite(res);
        });
      }
    } else if (asset.kind === 'audio') {
      const cached = waveCache.get(asset.src);
      if (cached) {
        setPeaks(cached);
      } else {
        void fetchAudioWave(asset.src, decodeBaseUrl, decodeToken, ctrl.signal).then((res) => {
          if (res && !ctrl.signal.aborted) setPeaks(res);
        });
      }
    } else if (asset.kind === 'image' || asset.kind === 'svg') {
      void getAuth(decodeBaseUrl, decodeToken).then((auth) => {
        if (ctrl.signal.aborted || !auth) return;
        setImgUrl(buildLocalImageUrl(asset.src, auth.baseUrl, auth.token));
      });
    }
    return () => ctrl.abort();
  }, [inView, asset.kind, asset.src, decodeBaseUrl, decodeToken]);

  const durationSec = asset.durationInFrames > 0 ? asset.durationInFrames / (asset.fps || fps || 30) : 0;
  const framePct =
    sprite && sprite.count > 1 ? (Math.min(sprite.count - 1, Math.max(0, scrubIdx)) / (sprite.count - 1)) * 100 : 0;
  const scrubProgressPct =
    sprite && sprite.count > 1 ? ((scrubIdx + 0.5) / sprite.count) * 100 : 0;

  return (
    <div
      ref={cardRef}
      className={`zrjd-media-card${isSelected ? ' is-selected' : ''}`}
      draggable={!disabled}
      onClick={() => onClick(asset)}
      onContextMenu={(e) => onContextMenu(e, asset)}
      onDragStart={(e) => {
        if (disabled) {
          e.preventDefault();
          return;
        }
        const payload = JSON.stringify({
          assetId: asset.id,
          kind: asset.kind,
          name: asset.name,
        });
        setActiveDraggedAssetKind(asset.kind);
        e.dataTransfer.effectAllowed = 'copy';
        e.dataTransfer.setData('application/x-zrjd-asset', payload);
        e.dataTransfer.setData(
          asset.kind === 'audio' ? 'application/x-zrjd-kind-audio' : 'application/x-zrjd-kind-visual',
          '1',
        );
        e.dataTransfer.setData('text/plain', payload);
      }}
      onDragEnd={() => {
        setActiveDraggedAssetKind(null);
      }}
      title={`${asset.name}${asset.width && asset.height ? ` (${asset.width}×${asset.height})` : ''}\n${asset.src}`}
    >
      <div
        className={`zrjd-media-thumb is-${asset.kind}`}
        onMouseMove={(e) => {
          if (asset.kind !== 'video' || !sprite || sprite.count <= 1) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.min(0.9999, Math.max(0, (e.clientX - rect.left) / rect.width));
          setScrubIdx(Math.floor(ratio * sprite.count));
          setIsScrubbing(true);
        }}
        onMouseLeave={() => {
          setIsScrubbing(false);
          setScrubIdx(0);
        }}
      >
        {asset.kind === 'video' && sprite ? (
          <div
            className="zrjd-media-sprite"
            style={{
              backgroundImage: `url("${sprite.url}")`,
              backgroundSize: `${sprite.count * 100}% 100%`,
              backgroundPosition: `${framePct}% 0%`,
            }}
          />
        ) : (asset.kind === 'image' || asset.kind === 'svg') && imgUrl ? (
          <img className="zrjd-media-img" src={imgUrl} alt={asset.name} loading="lazy" draggable={false} />
        ) : asset.kind === 'audio' ? (
          <div className="zrjd-media-audio-stage">
            {peaks && peaks.length > 0 ? (
              <div className="zrjd-media-wave-bars" aria-hidden="true">
                {peaks.map((pk, idx) => (
                  <span
                    key={idx}
                    style={{ height: `${Math.max(14, Math.min(92, Math.round(pk * 100)))}%` }}
                  />
                ))}
              </div>
            ) : (
              <Music size={22} className="zrjd-media-placeholder-icon" />
            )}
          </div>
        ) : (
          <div className="zrjd-media-audio-stage">
            {asset.kind === 'image' || asset.kind === 'svg' ? (
              <ImageIcon size={22} className="zrjd-media-placeholder-icon" />
            ) : (
              <Film size={22} className="zrjd-media-placeholder-icon" />
            )}
          </div>
        )}

        {isScrubbing && asset.kind === 'video' && sprite && (
          <div className="zrjd-media-scrub-bar" aria-hidden="true">
            <span style={{ left: `${scrubProgressPct}%` }} />
          </div>
        )}

        {isUsed && (
          <span
            className="zrjd-media-used-dot"
            title={tt('已在时间轨道中', 'Used in timeline')}
            aria-label={tt('已在时间轨道中', 'Used in timeline')}
          />
        )}

        {/* Duration / Kind Badge bottom-right */}
        <span className="zrjd-media-duration-badge">
          {durationSec > 0
            ? formatDurationBadge(durationSec)
            : asset.kind === 'svg'
              ? 'SVG'
              : asset.kind === 'image'
                ? tt('图片', 'IMG')
                : tt('视频', 'VID')}
        </span>

        {/* Hover Actions */}
        <div className="zrjd-media-card-actions">
          {canReplaceSelected && (
            <button
              type="button"
              className="zrjd-icon-btn zrjd-btn-sm zrjd-media-action-btn"
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation();
                onReplaceInPlace(asset);
              }}
              title={tt('原地替换选中片段（保留位置与特效）', 'In-Place Replace Selected Clip')}
              aria-label={tt('原地替换选中片段', 'In-Place Replace Selected Clip')}
            >
              <RefreshCw size={12} />
            </button>
          )}
          <button
            type="button"
            className="zrjd-btn zrjd-btn-primary zrjd-btn-sm zrjd-media-add-pill"
            disabled={disabled}
            onClick={(e) => {
              e.stopPropagation();
              onAddToTimeline(asset);
            }}
            title={
              targetTrackName
                ? tt('添加到轨道 {track}', 'Add to {track}', { track: targetTrackName })
                : tt('添加到时间线', 'Add to Timeline')
            }
          >
            <Plus size={12} />
            {tt('添加', 'Add')}
          </button>
        </div>
      </div>

      <div className="zrjd-media-card-name">{asset.name}</div>
    </div>
  );
});
