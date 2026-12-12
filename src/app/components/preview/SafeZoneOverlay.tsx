import type { CSSProperties } from 'react';
import { useT } from '../../i18n/locale';

export interface SafeZoneOverlayProps {
  visible: boolean;
}

const boxStyle = (inset: string, borderColor: string): CSSProperties => ({
  position: 'absolute',
  inset,
  boxSizing: 'border-box',
  border: `1px dashed ${borderColor}`,
  borderRadius: 2,
});

/**
 * Editor-only safe-zone guides (95% title safe, 90% action safe, center crosshair,
 * and bottom caption safe zone). Never enters exported frames.
 */
export function SafeZoneOverlay({ visible }: SafeZoneOverlayProps) {
  const { tt } = useT();
  if (!visible) return null;

  return (
    <div
      aria-hidden="true"
      data-preview-safe-zones="true"
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 2,
      }}
    >
      {/* 95% Title Safe Box */}
      <div style={boxStyle('2.5%', 'rgba(255, 255, 255, 0.34)')} />

      {/* 90% Action Safe Box */}
      <div style={boxStyle('5%', 'rgba(255, 255, 255, 0.56)')} />

      {/* Center Crosshair */}
      <div
        style={{
          position: 'absolute',
          left: '50%',
          top: '46%',
          width: 1,
          height: '8%',
          background: 'rgba(255, 255, 255, 0.45)',
          transform: 'translateX(-0.5px)',
        }}
      />
      <div
        style={{
          position: 'absolute',
          top: '50%',
          left: '46%',
          height: 1,
          width: '8%',
          background: 'rgba(255, 255, 255, 0.45)',
          transform: 'translateY(-0.5px)',
        }}
      />

      {/* Bottom Caption Safe Zone */}
      <div
        style={{
          position: 'absolute',
          left: '10%',
          width: '80%',
          bottom: '5%',
          height: '13%',
          boxSizing: 'border-box',
          border: '1px dashed rgba(250, 204, 21, 0.65)',
          background: 'rgba(250, 204, 21, 0.05)',
          borderRadius: 3,
        }}
      >
        <span
          style={{
            position: 'absolute',
            right: 6,
            top: 3,
            fontSize: 10,
            lineHeight: 1.2,
            color: 'rgba(250, 204, 21, 0.85)',
            textShadow: '0 1px 2px rgba(0, 0, 0, 0.75)',
            userSelect: 'none',
          }}
        >
          {tt('字幕安全区', 'Caption Safe')}
        </span>
      </div>
    </div>
  );
}
