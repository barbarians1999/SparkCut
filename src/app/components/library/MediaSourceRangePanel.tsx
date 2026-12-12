import { useEffect, useRef, useState } from 'react';
import { Music, Pause, Play, Plus, RotateCcw, X } from 'lucide-react';
import type { MediaAsset } from '../../../core/types';
import { useT } from '../../i18n/locale';

export interface MediaSourceRange {
  srcInFrame: number;
  durationInFrames: number;
}

export interface MediaSourceRangePanelProps {
  asset: MediaAsset;
  fps: number;
  decodeBaseUrl?: string;
  decodeToken?: string;
  disabled?: boolean;
  onAddRange: (asset: MediaAsset, range: MediaSourceRange) => Promise<void> | void;
  onClose: () => void;
}

function resolveMediaPreviewUrl(
  rawSrc: string,
  baseUrl?: string,
  token?: string,
): string {
  if (!rawSrc) return '';
  if (
    rawSrc.startsWith('http://') ||
    rawSrc.startsWith('https://') ||
    rawSrc.startsWith('blob:') ||
    rawSrc.startsWith('data:') ||
    rawSrc.startsWith('file://') ||
    rawSrc.startsWith('/assets/') ||
    rawSrc.startsWith('/api/')
  ) {
    return rawSrc;
  }
  if (baseUrl) {
    const q = new URLSearchParams({ src: rawSrc });
    if (token) q.set('token', token);
    return `${baseUrl}/api/local-file?${q.toString()}`;
  }
  return rawSrc;
}

function SourceSecondsInput({
  label,
  frame,
  fps,
  maxFrame,
  disabled,
  onChange,
}: {
  label: string;
  frame: number;
  fps: number;
  maxFrame: number;
  disabled?: boolean;
  onChange: (frame: number) => void;
}) {
  const { tt } = useT();
  const [value, setValue] = useState((frame / fps).toFixed(2));

  useEffect(() => {
    setValue((frame / fps).toFixed(2));
  }, [frame, fps]);

  const commit = () => {
    const parsed = Number(value);
    if (value.trim() && Number.isFinite(parsed)) {
      onChange(Math.max(0, Math.min(maxFrame, Math.round(parsed * fps))));
    }
    setValue((frame / fps).toFixed(2));
  };

  return (
    <label
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        fontSize: 11,
        color: 'var(--cc-text-muted, #b8b8be)',
        minWidth: 0,
        flexShrink: 1,
      }}
    >
      {label ? <span>{label}</span> : null}
      <input
        aria-label={label || tt('秒数', 'Seconds')}
        type="number"
        className="zrjd-input zrjd-input-sm"
        style={{
          width: 52,
          minWidth: 0,
          maxWidth: '100%',
          boxSizing: 'border-box',
          height: 24,
          padding: '0 4px',
          fontFamily: 'var(--font-mono)',
          fontSize: 11,
        }}
        min={0}
        max={maxFrame / fps}
        step={1 / fps}
        disabled={disabled}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
      <span>{tt('秒', 's')}</span>
    </label>
  );
}

export function MediaSourceRangePanel({
  asset,
  fps: timelineFps,
  decodeBaseUrl,
  decodeToken,
  disabled = false,
  onAddRange,
  onClose,
}: MediaSourceRangePanelProps) {
  const { tt } = useT();
  const fps = Math.max(1, Math.round(asset.fps || timelineFps || 30));
  const total = Math.max(1, Math.round(asset.durationInFrames || fps * 5));

  const [runtimeAuth, setRuntimeAuth] = useState<{ baseUrl?: string; token?: string }>({
    baseUrl: decodeBaseUrl,
    token: decodeToken,
  });
  const [range, setRange] = useState<MediaSourceRange>({
    srcInFrame: 0,
    durationInFrames: total,
  });
  const [currentFrame, setCurrentFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mediaRef = useRef<HTMLVideoElement>(null);
  const rootRef = useRef<HTMLElement>(null);

  useEffect(() => {
    setRange({ srcInFrame: 0, durationInFrames: total });
    setCurrentFrame(0);
    setPlaying(false);
    setError(null);
  }, [asset.id, total]);

  useEffect(() => {
    if (decodeBaseUrl) {
      setRuntimeAuth({ baseUrl: decodeBaseUrl, token: decodeToken });
      return;
    }
    let alive = true;
    void window.zrjdApi
      ?.getRuntimeConfig?.()
      .then((cfg) => {
        if (alive && cfg) {
          setRuntimeAuth({ baseUrl: cfg.decodeBaseUrl, token: cfg.decodeToken });
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [decodeBaseUrl, decodeToken]);

  const previewUrl = resolveMediaPreviewUrl(
    asset.src,
    runtimeAuth.baseUrl,
    runtimeAuth.token,
  );

  useEffect(() => {
    const media = mediaRef.current;
    if (!media) return;
    if (!previewUrl) {
      media.pause();
      media.removeAttribute('src');
      media.load();
      return;
    }
    if (media.getAttribute('src') !== previewUrl) {
      media.src = previewUrl;
      media.load();
    }
    return () => {
      media.pause();
      media.removeAttribute('src');
      media.load();
    };
  }, [previewUrl]);

  const endFrame = Math.min(total, range.srcInFrame + range.durationInFrames);

  const seek = (frame: number) => {
    const next = Math.max(0, Math.min(total - 1, Math.round(frame)));
    setCurrentFrame(next);
    if (mediaRef.current) {
      mediaRef.current.currentTime = next / fps;
    }
  };

  const setIn = (frame: number) => {
    const start = Math.min(total - 1, Math.max(0, Math.round(frame)));
    const nextEnd = Math.max(start + 1, endFrame);
    setRange({ srcInFrame: start, durationInFrames: nextEnd - start });
  };

  const setOut = (frame: number) => {
    const stop = Math.max(1, Math.min(total, Math.round(frame)));
    const start = Math.min(range.srcInFrame, stop - 1);
    setRange({ srcInFrame: start, durationInFrames: stop - start });
  };

  const togglePlay = () => {
    const media = mediaRef.current;
    if (!media) return;
    if (!media.paused) {
      media.pause();
      return;
    }
    const curMediaFrame = media.currentTime * fps;
    if (curMediaFrame < range.srcInFrame || curMediaFrame >= endFrame - 0.5) {
      seek(range.srcInFrame);
    }
    void media.play().catch(() => {
      setError(
        tt(
          '原片暂时无法播放；可以重试，或直接按所选区间加入轨道。',
          'Preview playback unavailable; you can retry or add the selected range directly.',
        ),
      );
    });
  };

  const handleDragStart = (e: React.DragEvent) => {
    if (disabled) {
      e.preventDefault();
      return;
    }
    mediaRef.current?.pause();
    const payload = JSON.stringify({
      assetId: asset.id,
      kind: asset.kind,
      name: asset.name,
      srcInFrame: range.srcInFrame,
      durationInFrames: range.durationInFrames,
    });
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('application/x-zrjd-asset', payload);
    e.dataTransfer.setData('text/plain', payload);
  };

  return (
    <section
      ref={rootRef}
      tabIndex={0}
      aria-label={tt('素材选段预览', 'Source Range Pre-Trim')}
      data-zrjd-surface="source-range"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 10,
        borderRadius: 8,
        background: 'var(--cc-panel-alt, #24262c)',
        border: '1px solid var(--cc-border-light, #3c3f4a)',
        outline: 'none',
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (
          (e.target as HTMLElement).closest('input, textarea, select') ||
          e.ctrlKey ||
          e.metaKey ||
          e.altKey
        ) {
          return;
        }
        if (e.key.toLowerCase() === 'i') {
          e.preventDefault();
          setIn(currentFrame);
        } else if (e.key.toLowerCase() === 'o') {
          e.preventDefault();
          setOut(currentFrame + 1);
        } else if (e.key === ' ') {
          e.preventDefault();
          togglePlay();
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          mediaRef.current?.pause();
          seek(currentFrame + (e.key === 'ArrowLeft' ? -1 : 1));
        } else if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <strong
          style={{
            fontSize: 12,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={asset.name}
        >
          {tt('预剪选段 · {name}', 'Pre-Trim · {name}', { name: asset.name })}
        </strong>
        <button
          type="button"
          className="zrjd-mini-btn"
          onClick={onClose}
          title={tt('收起选段预览', 'Close pre-trim')}
          aria-label={tt('收起选段预览', 'Close pre-trim')}
        >
          <X size={13} />
        </button>
      </div>

      <div
        style={{
          position: 'relative',
          borderRadius: 6,
          overflow: 'hidden',
          background: '#08090c',
          border: '1px solid var(--cc-border, #2c2e36)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: asset.kind === 'audio' ? 46 : 128,
        }}
      >
        <video
          ref={mediaRef}
          src={previewUrl || undefined}
          preload="metadata"
          playsInline
          aria-label={tt('{name} 原片预览', '{name} source preview', { name: asset.name })}
          style={{
            width: '100%',
            maxHeight: 150,
            display: asset.kind === 'audio' ? 'none' : 'block',
            objectFit: 'contain',
          }}
          onLoadedMetadata={() => {
            setError(null);
            seek(range.srcInFrame);
          }}
          onTimeUpdate={() => {
            const media = mediaRef.current;
            if (!media) return;
            const frame = Math.max(0, Math.min(total - 1, Math.floor(media.currentTime * fps + 0.001)));
            setCurrentFrame(frame);
            if (!media.paused && media.currentTime * fps >= endFrame) {
              media.pause();
              seek(Math.max(range.srcInFrame, endFrame - 1));
            }
          }}
          onPlay={() => {
            setError(null);
            setPlaying(true);
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onError={() =>
            setError(
              tt(
                '原片预览加载失败，请确认源文件仍在原位置。',
                'Could not preview source media; verify the source file exists.',
              ),
            )
          }
        />
        {asset.kind === 'audio' && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              color: 'var(--cc-text-muted, #b8b8be)',
              fontSize: 12,
              padding: '10px 12px',
            }}
          >
            <Music size={15} color="var(--cc-accent, #3b9eff)" />
            <span>{tt('音频选段 · 点击播放试听区间', 'Audio Pre-Trim · Click play to audition')}</span>
          </div>
        )}
      </div>

      {/* Transport + Current time */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm"
          onClick={togglePlay}
        >
          {playing ? <Pause size={12} /> : <Play size={12} />}
          {playing ? tt('暂停', 'Pause') : tt('播放选段', 'Play Range')}
        </button>
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 11,
            color: 'var(--cc-text-muted, #b8b8be)',
          }}
        >
          {(currentFrame / fps).toFixed(2)}s · {currentFrame + 1}/{total}
        </span>
      </div>

      {/* Playhead Scrubber */}
      <input
        type="range"
        aria-label={tt('原片播放位置', 'Source playhead')}
        min={0}
        max={Math.max(0, total - 1)}
        step={1}
        value={currentFrame}
        onChange={(e) => {
          mediaRef.current?.pause();
          seek(Number(e.target.value));
        }}
      />

      {/* Visual Range Sliders */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
          gap: 8,
          width: '100%',
          minWidth: 0,
          boxSizing: 'border-box',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
          <input
            type="range"
            aria-label={tt('入点滑块', 'In-point slider')}
            min={0}
            max={Math.max(0, total - 1)}
            step={1}
            value={range.srcInFrame}
            style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', margin: 0 }}
            onChange={(e) => setIn(Number(e.target.value))}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4, minWidth: 0 }}>
            <button
              type="button"
              className="zrjd-chip"
              style={{ flexShrink: 0, padding: '2px 6px' }}
              onClick={() => setIn(currentFrame)}
              title={tt('快捷键 I', 'Shortcut I')}
            >
              {tt('入点 I', 'In (I)')}
            </button>
            <SourceSecondsInput
              label=""
              frame={range.srcInFrame}
              fps={fps}
              maxFrame={total - 1}
              disabled={disabled}
              onChange={setIn}
            />
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
          <input
            type="range"
            aria-label={tt('出点滑块', 'Out-point slider')}
            min={1}
            max={total}
            step={1}
            value={endFrame}
            style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', margin: 0 }}
            onChange={(e) => setOut(Number(e.target.value))}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4, minWidth: 0 }}>
            <button
              type="button"
              className="zrjd-chip"
              style={{ flexShrink: 0, padding: '2px 6px' }}
              onClick={() => setOut(currentFrame + 1)}
              title={tt('快捷键 O', 'Shortcut O')}
            >
              {tt('出点 O', 'Out (O)')}
            </button>
            <SourceSecondsInput
              label=""
              frame={endFrame}
              fps={fps}
              maxFrame={total}
              disabled={disabled}
              onChange={setOut}
            />
          </div>
        </div>
      </div>

      <div style={{ fontSize: 11, color: 'var(--cc-text-dim, #929299)' }}>
        {tt(
          '已选 {sec} 秒（第 {inF}–{outF} 帧 / 共 {total} 帧）',
          'Selected {sec}s (frames {inF}–{outF} of {total})',
          {
            sec: (range.durationInFrames / fps).toFixed(2),
            inF: range.srcInFrame + 1,
            outF: endFrame,
            total,
          },
        )}
      </div>

      <div style={{ display: 'flex', gap: 6 }}>
        <button
          type="button"
          className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
          style={{ flex: 1 }}
          disabled={disabled}
          draggable={!disabled}
          onDragStart={handleDragStart}
          onClick={() => void onAddRange(asset, range)}
        >
          <Plus size={13} />
          {tt('按选段加入轨道', 'Add Range to Track')}
        </button>
        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm"
          disabled={disabled}
          onClick={() => setRange({ srcInFrame: 0, durationInFrames: total })}
          title={tt('恢复整段素材', 'Reset full range')}
        >
          <RotateCcw size={12} />
          {tt('整段', 'Full')}
        </button>
      </div>

      <div style={{ fontSize: 10.5, color: 'var(--cc-text-dim, #929299)' }}>
        {tt(
          '快捷键：Space 试播 · I 设入点 · O 设出点 · 可直接拖按钮到轨道',
          'Keys: Space play/pause · I in · O out · Drag button onto a track',
        )}
      </div>

      {error && (
        <div role="alert" className="zrjd-error-box" style={{ fontSize: 11 }}>
          {error}
        </div>
      )}
    </section>
  );
}
