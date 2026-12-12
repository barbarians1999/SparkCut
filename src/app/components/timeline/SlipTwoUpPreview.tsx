import { useEffect, useRef, useState } from 'react';
import type { TimelineItem } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { formatTimecode } from '../../utils/format';

export interface SlipTwoUpPreviewProps {
  item: TimelineItem;
  srcInFrame: number;
  sourceOutFrame: number;
  appliedDeltaFrames: number;
  clamped: boolean;
  fps: number;
  decodeBaseUrl?: string;
  decodeToken?: string;
}

function SourceThumb({
  src,
  assetId,
  frame,
  fps,
  label,
  isAudio,
  decodeBaseUrl,
  decodeToken,
}: {
  src: string;
  assetId?: string;
  frame: number;
  fps: number;
  label: string;
  isAudio: boolean;
  decodeBaseUrl?: string;
  decodeToken?: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [useCanvasFallback, setUseCanvasFallback] = useState(false);

  const safeFps = Math.max(1, fps);
  const targetSec = Math.max(0, frame) / safeFps;

  // Build local-file URL when decodeBaseUrl + token are available
  const mediaUrl =
    src && decodeBaseUrl && decodeToken && !src.startsWith('http') && !src.startsWith('blob:')
      ? `${decodeBaseUrl.replace(/\/+$/, '')}/api/local-file?path=${encodeURIComponent(src)}&token=${encodeURIComponent(decodeToken)}`
      : src;

  useEffect(() => {
    if (isAudio || useCanvasFallback) return;
    const vid = videoRef.current;
    if (!vid || vid.readyState === 0) return;
    const dur = Number.isFinite(vid.duration) ? Math.max(0, vid.duration - 1 / safeFps) : targetSec;
    vid.currentTime = Math.min(targetSec, dur);
  }, [isAudio, safeFps, targetSec, useCanvasFallback]);

  useEffect(() => {
    if (isAudio || !useCanvasFallback || !decodeBaseUrl || !decodeToken || !src) return;
    let cancelled = false;
    const run = async () => {
      try {
        const res = await fetch(`${decodeBaseUrl.replace(/\/+$/, '')}/api/decode-frame`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Zrjd-Token': decodeToken,
          },
          body: JSON.stringify({
            assetId: assetId ?? 'slip-preview',
            srcPath: src,
            frameIndex: Math.max(0, Math.round(frame)),
            fps: safeFps,
          }),
        });
        if (!res.ok || cancelled) return;
        const buf = await res.arrayBuffer();
        if (buf.byteLength < 12 || cancelled) return;
        const view = new DataView(buf);
        const w = view.getUint32(0, true);
        const h = view.getUint32(4, true);
        const rgba = new Uint8ClampedArray(buf, 12);
        const canvas = canvasRef.current;
        if (!canvas || w <= 0 || h <= 0) return;
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const img = new ImageData(rgba, w, h);
        ctx.putImageData(img, 0, 0);
      } catch {
        // Fallback silently on fast drag cancellation
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [assetId, decodeBaseUrl, decodeToken, frame, isAudio, safeFps, src, useCanvasFallback]);

  return (
    <figure className="zrjd-slip-two-up-frame">
      <div className="zrjd-slip-two-up-media">
        {isAudio ? (
          <div className="zrjd-slip-two-up-audio" aria-hidden="true">
            ∿∿∿
          </div>
        ) : !useCanvasFallback && mediaUrl ? (
          <video
            ref={videoRef}
            src={mediaUrl}
            muted
            playsInline
            preload="metadata"
            aria-label={label}
            onLoadedMetadata={() => {
              const vid = videoRef.current;
              if (!vid) return;
              const dur = Number.isFinite(vid.duration)
                ? Math.max(0, vid.duration - 1 / safeFps)
                : targetSec;
              vid.currentTime = Math.min(targetSec, dur);
            }}
            onError={() => setUseCanvasFallback(true)}
          />
        ) : (
          <canvas ref={canvasRef} className="zrjd-slip-two-up-canvas" />
        )}
      </div>
      <figcaption className="zrjd-slip-two-up-cap">
        <span>{label}</span>
        <b>{formatTimecode(frame, safeFps)}</b>
        <small>{Math.round(frame)}f</small>
      </figcaption>
    </figure>
  );
}

export function SlipTwoUpPreview({
  item,
  srcInFrame,
  sourceOutFrame,
  appliedDeltaFrames,
  clamped,
  fps,
  decodeBaseUrl,
  decodeToken,
}: SlipTwoUpPreviewProps) {
  const { tt } = useT();
  const isAudio = item.kind === 'audio';
  const sign = appliedDeltaFrames >= 0 ? '+' : '';

  return (
    <aside
      className="zrjd-slip-two-up zrjd-popover"
      role="status"
      aria-live="off"
      aria-label={tt('滑移双画面预览', 'Slip Two-Up Preview')}
    >
      <div className="zrjd-slip-two-up-head">
        <strong>{tt('滑移调整', 'Slip')}</strong>
        <span className="zrjd-slip-two-up-name" title={item.name}>
          {item.name}
        </span>
        <b>
          {sign}
          {Math.round(appliedDeltaFrames)}f
        </b>
      </div>
      <div className="zrjd-slip-two-up-grid">
        <SourceThumb
          src={item.src ?? ''}
          assetId={item.sourceAssetId}
          frame={srcInFrame}
          fps={fps}
          label={tt('源入点', 'Source In')}
          isAudio={isAudio}
          decodeBaseUrl={decodeBaseUrl}
          decodeToken={decodeToken}
        />
        <SourceThumb
          src={item.src ?? ''}
          assetId={item.sourceAssetId}
          frame={sourceOutFrame}
          fps={fps}
          label={tt('源出点', 'Source Out')}
          isAudio={isAudio}
          decodeBaseUrl={decodeBaseUrl}
          decodeToken={decodeToken}
        />
      </div>
      {clamped && (
        <div className="zrjd-slip-two-up-limit">
          {tt('已到达原素材边缘范围', 'Reached source media boundary')}
        </div>
      )}
    </aside>
  );
}
