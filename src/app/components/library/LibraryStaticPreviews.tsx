import React from 'react';
import { Camera } from 'lucide-react';

/** 图卡页里纸张底板、矢量图形、虚拟镜头、马赛克的静态预览小图（外框样式与其他预览卡一致）。 */

export const PaperSwatch: React.FC<{ colors: readonly string[]; lineColor: string }> = ({ colors, lineColor }) => (
  <div
    className="zrjd-preview-swatch"
    aria-hidden="true"
    style={{ background: `linear-gradient(135deg, ${colors[0]}, ${colors[1]} 55%, ${colors[2]})` }}
  >
    <span style={{ position: 'absolute', left: 14, right: 14, bottom: 12, height: 2, background: lineColor, opacity: 0.85 }} />
  </div>
);

export const SolidSwatch: React.FC<{ color?: string }> = ({ color = '#181a1f' }) => (
  <div className="zrjd-preview-swatch" aria-hidden="true" style={{ background: color }} />
);

export const ShapeSwatch: React.FC<{ kind: string }> = ({ kind }) => {
  const stroke = '#d4af37';
  const common = { fill: 'none', stroke, strokeWidth: 2.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  let body: React.ReactNode;
  switch (kind) {
    case 'line':
      body = <line x1="26" y1="33" x2="134" y2="33" {...common} />;
      break;
    case 'rect':
      body = <rect x="38" y="14" width="84" height="38" rx="3" {...common} />;
      break;
    case 'arrow':
      body = (
        <>
          <line x1="28" y1="33" x2="128" y2="33" {...common} />
          <polyline points="114,21 130,33 114,45" {...common} />
        </>
      );
      break;
    case 'path':
      body = <path d="M 24 46 C 50 8, 80 58, 108 22 S 136 30, 138 18" {...common} />;
      break;
    case 'converge-arrows':
      body = (
        <>
          <line x1="22" y1="14" x2="76" y2="31" {...common} />
          <line x1="22" y1="52" x2="76" y2="35" {...common} />
          <line x1="76" y1="33" x2="136" y2="33" {...common} />
          <polyline points="122,23 138,33 122,43" {...common} />
        </>
      );
      break;
    case 'diverge-arrows':
      body = (
        <>
          <line x1="24" y1="33" x2="84" y2="33" {...common} />
          <line x1="84" y1="31" x2="136" y2="14" {...common} />
          <line x1="84" y1="35" x2="136" y2="52" {...common} />
          <polyline points="124,12 138,13 134,26" {...common} />
          <polyline points="124,54 138,53 134,40" {...common} />
        </>
      );
      break;
    case 'bracket-arrow':
      body = (
        <>
          <path d="M 28 12 Q 52 12 52 22 L 52 44 Q 52 54 28 54" {...common} />
          <line x1="52" y1="33" x2="128" y2="33" {...common} />
          <polyline points="114,23 130,33 114,43" {...common} />
        </>
      );
      break;
    default:
      body = <line x1="26" y1="33" x2="134" y2="33" {...common} />;
  }
  return (
    <div className="zrjd-preview-swatch" aria-hidden="true">
      <svg viewBox="0 0 160 66" style={{ width: '100%', height: '100%', display: 'block' }}>
        {body}
      </svg>
    </div>
  );
};

export const CameraSwatch: React.FC<{ presetId: string }> = ({ presetId }) => {
  const arrow = (() => {
    switch (presetId) {
      case 'slow-push':
        return '⤢';
      case 'slow-pull':
        return '⤡';
      case 'pan-right':
      case 'gallery-pan':
        return '→';
      case 'pan-left':
        return '←';
      default:
        return '';
    }
  })();
  return (
    <div
      className="zrjd-preview-swatch"
      aria-hidden="true"
      style={{ background: 'linear-gradient(135deg, #2b4a6f 0%, #1d2e42 50%, #4b3128 100%)', gap: 8, color: '#f2f2f7' }}
    >
      <Camera size={20} />
      {arrow && <span style={{ fontSize: 20, lineHeight: 1 }}>{arrow}</span>}
    </div>
  );
};

export const MosaicSwatch: React.FC = () => (
  <div className="zrjd-preview-swatch" aria-hidden="true" style={{ background: 'linear-gradient(135deg, #2b4a6f 0%, #1d2e42 50%, #4b3128 100%)' }}>
    <div
      style={{
        width: '46%',
        height: '58%',
        borderRadius: 3,
        backgroundImage:
          'conic-gradient(rgba(255,255,255,0.55) 25%, rgba(255,255,255,0.22) 0 50%, rgba(255,255,255,0.55) 0 75%, rgba(255,255,255,0.22) 0)',
        backgroundSize: '12px 12px',
        border: '1px dashed rgba(255,255,255,0.6)',
      }}
    />
  </div>
);
