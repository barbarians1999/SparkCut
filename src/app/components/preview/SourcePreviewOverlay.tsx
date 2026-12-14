import React from 'react';
import { Music, X } from 'lucide-react';
import type { MediaAsset } from '../../../core/types';
import { useT } from '../../i18n/locale';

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

/** 点素材库里的素材时，在预览大框里临时盖住时间线画面，点时间轴或关闭按钮恢复。 */
export const SourcePreviewOverlay: React.FC<{
  asset: MediaAsset;
  decodeBaseUrl?: string;
  decodeToken?: string;
  onClose?: () => void;
}> = ({ asset, decodeBaseUrl, decodeToken, onClose }) => {
  const { tt } = useT();
  const url = resolveMediaPreviewUrl(asset.src, decodeBaseUrl, decodeToken);
  return (
    <div className="zrjd-source-preview" data-source-preview="true">
      <div
        style={{
          position: 'absolute',
          top: 10,
          left: 12,
          right: 12,
          zIndex: 3,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          pointerEvents: 'none',
        }}
      >
        <span
          style={{
            background: 'rgba(18, 20, 26, 0.82)',
            color: '#f2f2f7',
            border: '1px solid rgba(255,255,255,0.16)',
            borderRadius: 999,
            padding: '4px 10px',
            fontSize: 12,
            maxWidth: '72%',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            pointerEvents: 'auto',
          }}
          title={asset.name}
        >
          {tt('原片预览 · {name}', 'Source Preview · {name}', { name: asset.name })}
        </span>
        {onClose && (
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            data-close-source-preview="true"
            style={{
              pointerEvents: 'auto',
              background: 'rgba(18, 20, 26, 0.86)',
              color: '#f2f2f7',
              borderColor: 'rgba(255,255,255,0.2)',
            }}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            title={tt('返回时间轴画面 (Esc)', 'Back to Timeline (Esc)')}
          >
            <X size={13} />
            <span>{tt('返回时间轴', 'Back to Timeline')}</span>
          </button>
        )}
      </div>
      {asset.kind === 'video' && <video key={asset.id} src={url} controls autoPlay playsInline />}
      {asset.kind === 'audio' && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, color: '#f2f2f7' }}>
          <Music size={40} />
          <audio key={asset.id} src={url} controls autoPlay />
        </div>
      )}
      {(asset.kind === 'image' || asset.kind === 'svg' || asset.kind === 'gif') && (
        <img key={asset.id} src={url} alt={asset.name} draggable={false} />
      )}
    </div>
  );
};
