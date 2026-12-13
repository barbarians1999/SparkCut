import React from 'react';

const LUT_SWATCH_MAP: Record<string, [string, string, string]> = {
  'builtin:look-warm': ['#2b1e16', '#9a5b32', '#f2cf8d'],
  'builtin:look-cool': ['#0f1c2b', '#27597d', '#90cbe8'],
  'builtin:look-sunset': ['#2c1824', '#c95e3a', '#ffd07a'],
  'builtin:look-cyber': ['#110f29', '#1ca8c9', '#ea3c96'],
  'builtin:look-bleach': ['#222428', '#686b6e', '#d6d4cc'],
  'builtin:look-fuji-chrome': ['#1d2428', '#526b6e', '#dfd6c7'],
  'builtin:look-fuji-portra': ['#261d1c', '#b57b6a', '#f7decb'],
  'builtin:look-fuji-velvia': ['#10251c', '#207a52', '#4db8ff'],
  'builtin:look-ricoh-gr': ['#111214', '#4b5057', '#d8dbe0'],
  'builtin:look-kodak-2383': ['#1a1d24', '#8f5236', '#f2cb79'],
  'builtin:look-teal-orange': ['#0d2b36', '#1c7785', '#f08b46'],
  'builtin:look-bw-noir': ['#0a0a0c', '#585860', '#efefef'],
};

export const LutMiniPreview: React.FC<{ lutId: string }> = ({ lutId }) => {
  const [c1, c2, c3] = LUT_SWATCH_MAP[lutId] ?? ['#1b2029', '#4a607a', '#d7e0eb'];
  return (
    <div
      className="zrjd-preview-swatch zrjd-lut-swatch"
      aria-hidden="true"
      style={{
        background: `linear-gradient(125deg, ${c1} 0%, ${c2} 54%, ${c3} 100%)`,
      }}
    >
      <span className="zrjd-swatch-dot" style={{ background: c1 }} />
      <span className="zrjd-swatch-dot" style={{ background: c2 }} />
      <span className="zrjd-swatch-dot" style={{ background: c3 }} />
    </div>
  );
};

export const FxMiniPreview: React.FC<{ fxId: string }> = ({ fxId }) => {
  return (
    <div className={`zrjd-preview-swatch zrjd-fx-swatch is-${fxId.replace('builtin:fx-', '')}`} aria-hidden="true">
      {fxId === 'builtin:fx-local-gaussian-blur' && (
        <>
          <div className="zrjd-fx-demo-grid" />
          <div className="zrjd-fx-demo-blur-box" />
        </>
      )}
      {fxId === 'builtin:fx-local-mosaic' && (
        <>
          <div className="zrjd-fx-demo-grid" />
          <div className="zrjd-fx-demo-mosaic-box" />
        </>
      )}
      {fxId === 'builtin:fx-rect-mask' && (
        <div className="zrjd-fx-demo-mask-wrap">
          <div className="zrjd-fx-demo-rect-cut" />
        </div>
      )}
      {fxId === 'builtin:fx-circle-mask' && (
        <div className="zrjd-fx-demo-mask-wrap">
          <div className="zrjd-fx-demo-circle-cut" />
        </div>
      )}
      {fxId === 'builtin:fx-chroma-key' && (
        <div className="zrjd-fx-demo-chroma">
          <span className="zrjd-fx-demo-silhouette" />
        </div>
      )}
      {fxId === 'builtin:fx-luma-key' && (
        <div className="zrjd-fx-demo-luma">
          <span className="zrjd-fx-demo-flare" />
        </div>
      )}
      {fxId === 'builtin:fx-film-grain' && <div className="zrjd-fx-demo-grain" />}
      {fxId === 'builtin:fx-vignette' && <div className="zrjd-fx-demo-vignette" />}
      {fxId === 'builtin:fx-archival-vignette' && <div className="zrjd-fx-demo-archival" />}
      {fxId === 'builtin:fx-halftone-print' && <div className="zrjd-fx-demo-halftone" />}
      {fxId === 'builtin:fx-ink-roughen' && (
        <div className="zrjd-fx-demo-ink">
          <span />
        </div>
      )}
      {fxId === 'builtin:fx-shake' && (
        <div className="zrjd-fx-demo-shake-frame">
          <span />
        </div>
      )}
      {fxId === 'builtin:fx-magnify' && (
        <div className="zrjd-fx-demo-magnify">
          <span className="zrjd-fx-demo-lens" />
        </div>
      )}
    </div>
  );
};

export const TransitionMiniPreview: React.FC<{ transitionType: string }> = ({ transitionType }) => {
  if (transitionType === 'audio-cross-fade') {
    return (
      <div className="zrjd-tr-preview is-audio-fade" aria-hidden="true">
        <svg viewBox="0 0 80 34" className="zrjd-tr-svg">
          <path d="M 4 8 L 46 8 L 58 28" fill="none" stroke="#60a5fa" strokeWidth="2.2" strokeLinecap="round" />
          <path d="M 22 28 L 34 8 L 76 8" fill="none" stroke="#f59e0b" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      </div>
    );
  }
  return (
    <div className={`zrjd-tr-preview is-${transitionType}`} aria-hidden="true">
      <div className="zrjd-tr-scene-a">A</div>
      <div className="zrjd-tr-scene-b">B</div>
      <div className="zrjd-tr-fx-layer" />
    </div>
  );
};

export const ExplainerMiniPreview: React.FC<{ templateId: string }> = ({ templateId }) => {
  return (
    <div className="zrjd-explainer-preview" aria-hidden="true">
      {templateId === 'zuoren-explainer-scan-focus' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="8" y="8" width="144" height="50" rx="4" fill="#181a20" stroke="#2c303a" />
          <g className="zrjd-exp-scan-brackets" stroke="#c83228" strokeWidth="2" fill="none">
            <path d="M 38 24 L 38 18 L 45 18" />
            <path d="M 73 18 L 80 18 L 80 24" />
            <path d="M 38 42 L 38 48 L 45 48" />
            <path d="M 73 48 L 80 48 L 80 42" />
          </g>
          <line x1="38" y1="32" x2="80" y2="32" stroke="#ff6b5b" strokeWidth="1.5" className="zrjd-exp-scan-line" />
          <polyline points="80,28 96,19 112,19" fill="none" stroke="#f4ecda" strokeWidth="1.4" />
          <rect x="112" y="13" width="32" height="12" rx="3" fill="#c83228" />
          <rect x="116" y="17.5" width="24" height="3" rx="1.5" fill="#fff8ee" />
        </svg>
      )}
      {templateId === 'zuoren-explainer-flow-steps' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="10" y="21" width="36" height="24" rx="4" fill="#f4ecda" stroke="#8c7a65" className="zrjd-exp-step-1" />
          <line x1="48" y1="33" x2="58" y2="33" stroke="#a62121" strokeWidth="2" />
          <polygon points="58,29 63,33 58,37" fill="#a62121" />
          <rect x="64" y="21" width="36" height="24" rx="4" fill="#f4ecda" stroke="#8c7a65" className="zrjd-exp-step-2" />
          <line x1="102" y1="33" x2="112" y2="33" stroke="#a62121" strokeWidth="2" />
          <polygon points="112,29 117,33 112,37" fill="#a62121" />
          <rect x="118" y="21" width="32" height="24" rx="4" fill="#a62121" className="zrjd-exp-step-3" />
          <rect x="16" y="31" width="24" height="4" rx="2" fill="#1c1816" />
          <rect x="70" y="31" width="24" height="4" rx="2" fill="#1c1816" />
          <rect x="123" y="31" width="22" height="4" rx="2" fill="#fff8ee" />
        </svg>
      )}
      {templateId === 'zuoren-explainer-data-counter' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="12" y="14" width="60" height="38" rx="5" fill="#23252d" stroke="#3c3f4a" />
          <text x="42" y="35" textAnchor="middle" fill="#9ca3af" fontSize="12" fontWeight="700">15.8</text>
          <rect x="20" y="42" width="16" height="4" rx="2" fill="#64748b" />
          <rect x="86" y="14" width="62" height="38" rx="5" fill="#f4ecda" />
          <text x="117" y="35" textAnchor="middle" fill="#a62121" fontSize="13" fontWeight="800">3,178</text>
          <rect x="94" y="42" width="46" height="4" rx="2" fill="#a62121" className="zrjd-exp-bar-grow" />
        </svg>
      )}
      {templateId === 'zuoren-explainer-bar-chart' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="12" y="10" width="136" height="46" rx="5" fill="#f4ecda" />
          <rect x="24" y="18" width="44" height="7" rx="3" fill="#8f8172" className="zrjd-exp-bar-1" />
          <rect x="24" y="30" width="76" height="7" rx="3" fill="#8f8172" className="zrjd-exp-bar-2" />
          <rect x="24" y="42" width="108" height="7" rx="3" fill="#a62121" className="zrjd-exp-bar-3" />
        </svg>
      )}
      {templateId === 'zuoren-explainer-line-chart' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="12" y="10" width="136" height="46" rx="5" fill="#f4ecda" />
          <line x1="22" y1="48" x2="138" y2="48" stroke="#cbbba4" strokeWidth="1" />
          <polyline
            points="24,46 48,40 72,34 96,28 120,21 136,15"
            fill="none"
            stroke="#a62121"
            strokeWidth="2.5"
            strokeLinecap="round"
            className="zrjd-exp-line-draw"
          />
          <circle cx="24" cy="46" r="2.8" fill="#a62121" />
          <circle cx="136" cy="15" r="3.4" fill="#a62121" />
        </svg>
      )}
      {templateId === 'zuoren-explainer-pie-chart' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="12" y="10" width="136" height="46" rx="5" fill="#f4ecda" />
          <circle cx="52" cy="33" r="15" fill="none" stroke="#cbbba4" strokeWidth="7" />
          <circle cx="52" cy="33" r="15" fill="none" stroke="#a62121" strokeWidth="7" strokeDasharray="72 95" className="zrjd-exp-ring" />
          <path d="M 76 33 L 84 33" stroke="#8c7a65" strokeWidth="1.6" />
          <circle cx="108" cy="33" r="15" fill="none" stroke="#cbbba4" strokeWidth="7" />
          <circle cx="108" cy="33" r="15" fill="none" stroke="#a62121" strokeWidth="7" strokeDasharray="24 95" className="zrjd-exp-ring-b" />
        </svg>
      )}
      {templateId === 'zuoren-explainer-quote-card' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="12" y="10" width="136" height="46" rx="5" fill="#1c1816" stroke="#3b332d" />
          <rect x="22" y="18" width="3" height="30" rx="1.5" fill="#e0b84c" />
          <rect x="32" y="19" width="96" height="5" rx="2" fill="#6b6258" />
          <rect x="32" y="30" width="104" height="6" rx="2" fill="#e0b84c" className="zrjd-exp-quote-hi" />
          <rect x="32" y="42" width="76" height="5" rx="2" fill="#6b6258" />
        </svg>
      )}
      {templateId === 'zuoren-explainer-strike-refute' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="12" y="10" width="136" height="46" rx="5" fill="#f4ecda" />
          <rect x="26" y="21" width="108" height="7" rx="2" fill="#5b5249" opacity="0.55" />
          <line x1="22" y1="24.5" x2="138" y2="24.5" stroke="#c83228" strokeWidth="3.5" strokeLinecap="round" className="zrjd-exp-strike-line" />
          <rect x="34" y="38" width="92" height="7" rx="3" fill="#1c1816" />
        </svg>
      )}
      {templateId === 'zuoren-explainer-table' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="12" y="10" width="136" height="46" rx="5" fill="#f4ecda" />
          <rect x="20" y="15" width="120" height="9" rx="2" fill="#a62121" />
          <rect x="20" y="27" width="58" height="7" rx="1.5" fill="#d9cbb7" />
          <rect x="82" y="27" width="58" height="7" rx="1.5" fill="#e8c2bb" className="zrjd-exp-row-hi" />
          <rect x="20" y="37" width="58" height="7" rx="1.5" fill="#d9cbb7" />
          <rect x="82" y="37" width="58" height="7" rx="1.5" fill="#e8c2bb" />
          <rect x="20" y="47" width="58" height="5" rx="1.5" fill="#d9cbb7" />
          <rect x="82" y="47" width="58" height="5" rx="1.5" fill="#e8c2bb" />
        </svg>
      )}
      {templateId === 'zuoren-explainer-map-route' && (
        <svg viewBox="0 0 160 66" className="zrjd-exp-svg">
          <rect x="12" y="10" width="136" height="46" rx="5" fill="#f4ecda" />
          <circle cx="114" cy="24" r="10" fill="rgba(166,33,33,0.16)" stroke="#a62121" strokeDasharray="3 2" />
          <path d="M 30 46 Q 68 38 114 24" fill="none" stroke="#a62121" strokeWidth="2.4" strokeLinecap="round" className="zrjd-exp-route-draw" />
          <circle cx="30" cy="46" r="3" fill="#3d5a73" />
          <circle cx="74" cy="36" r="2.6" fill="#a62121" />
          <circle cx="114" cy="24" r="3.4" fill="#a62121" />
        </svg>
      )}
    </div>
  );
};

export const PictureAnimMiniBadge: React.FC<{
  animId: string;
  tab: 'entrance' | 'exit' | 'combo';
  isText: boolean;
  selected: boolean;
}> = ({ animId, tab, isText, selected }) => {
  const glyph = animId === 'none' ? '—' : isText ? 'Aa' : '▣';
  return (
    <span
      className={`zrjd-anim-preview-stage${selected ? ' is-selected' : ''}${
        animId === 'none' ? ' is-none' : ''
      } tab-${tab} anim-${animId}`}
      aria-hidden="true"
    >
      <span className="zrjd-anim-preview-actor">{glyph}</span>
      {animId === 'highlighter' && <span className="zrjd-anim-highlighter-bar" />}
    </span>
  );
};
