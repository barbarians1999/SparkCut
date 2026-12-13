import React from 'react';
import { Music } from 'lucide-react';
import type { MediaAsset } from '../../../core/types';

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

/** 点素材库里的素材时，在预览大框里临时盖住时间线画面，点时间轴后由外层关闭。 */
export const SourcePreviewOverlay: React.FC<{
  asset: MediaAsset;
  decodeBaseUrl?: string;
  decodeToken?: string;
}> = ({ asset, decodeBaseUrl, decodeToken }) => {
  const url = resolveMediaPreviewUrl(asset.src, decodeBaseUrl, decodeToken);
  return (
    <div className="zrjd-source-preview" data-source-preview="true">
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
