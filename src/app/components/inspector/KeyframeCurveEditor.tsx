import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  NAMED_BEZIER_EASINGS,
  NAMED_EASING_LABELS,
  NAMED_EASINGS,
} from '../../../core/catalogs';
import { bezierControlPointsOf, easeProgress } from '../../../core/keyframes';
import type { CubicBezierTuple, KeyframeEasing, NamedKeyframeEasing } from '../../../core/types';
import { useT } from '../../i18n/locale';

export interface KeyframeCurveEditorProps {
  easing: KeyframeEasing | undefined;
  onChange: (easing: KeyframeEasing) => void;
  onClose?: () => void;
  disabled?: boolean;
}

const SVG_W = 184;
const SVG_H = 148;
const PAD_X = 24;
const PAD_TOP = 28;
const PAD_BOTTOM = 24;
const PLOT_W = SVG_W - PAD_X * 2;
const PLOT_H = SVG_H - PAD_TOP - PAD_BOTTOM;

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const clampY = (v: number): number => Math.max(-0.4, Math.min(1.5, v));

const toSvgX = (nx: number): number => PAD_X + nx * PLOT_W;
const toSvgY = (ny: number): number => PAD_TOP + (1 - ny) * PLOT_H;

function matchesNamedEasing(
  cp: readonly [number, number, number, number],
  easing: KeyframeEasing | undefined,
): NamedKeyframeEasing | null {
  if (!easing || easing === 'linear') return 'linear';
  if (!Array.isArray(easing)) return easing;
  for (const name of NAMED_EASINGS) {
    if (name === 'linear') {
      if (
        Math.abs(cp[0]) < 1e-3 &&
        Math.abs(cp[1]) < 1e-3 &&
        Math.abs(cp[2] - 1) < 1e-3 &&
        Math.abs(cp[3] - 1) < 1e-3
      ) {
        return 'linear';
      }
      continue;
    }
    const preset = NAMED_BEZIER_EASINGS[name];
    if (
      Math.abs(cp[0] - preset[0]) < 1e-3 &&
      Math.abs(cp[1] - preset[1]) < 1e-3 &&
      Math.abs(cp[2] - preset[2]) < 1e-3 &&
      Math.abs(cp[3] - preset[3]) < 1e-3
    ) {
      return name;
    }
  }
  return null;
}

export function KeyframeCurveEditor({
  easing,
  onChange,
  onClose,
  disabled = false,
}: KeyframeCurveEditorProps) {
  const { locale, tt } = useT();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [draggingHandle, setDraggingHandle] = useState<'p1' | 'p2' | null>(null);
  const [previewProgress, setPreviewProgress] = useState(0);

  const cp = bezierControlPointsOf(easing);
  const activeNamed = matchesNamedEasing(cp, easing);

  // Live motion preview dot (1.25s glide + 0.35s rest at end)
  useEffect(() => {
    let rafId = 0;
    const startMs = performance.now();
    const travelMs = 1250;
    const cycleMs = 1650;
    const tick = (now: number) => {
      const elapsed = (now - startMs) % cycleMs;
      const p = elapsed >= travelMs ? 1 : elapsed / travelMs;
      setPreviewProgress(p);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const easedPreview = easeProgress(previewProgress, easing);
  const p0x = toSvgX(0);
  const p0y = toSvgY(0);
  const p1x = toSvgX(cp[0]);
  const p1y = toSvgY(cp[1]);
  const p2x = toSvgX(cp[2]);
  const p2y = toSvgY(cp[3]);
  const p3x = toSvgX(1);
  const p3y = toSvgY(1);
  const dotX = toSvgX(previewProgress);
  const dotY = toSvgY(easedPreview);

  const updateFromPointer = (clientX: number, clientY: number, handle: 'p1' | 'p2') => {
    const svg = svgRef.current;
    if (!svg || disabled) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const sx = ((clientX - rect.left) / rect.width) * SVG_W;
    const sy = ((clientY - rect.top) / rect.height) * SVG_H;
    const nx = Number(clamp01((sx - PAD_X) / PLOT_W).toFixed(2));
    const ny = Number(clampY(1 - (sy - PAD_TOP) / PLOT_H).toFixed(2));
    const next: CubicBezierTuple =
      handle === 'p1' ? [nx, ny, cp[2], cp[3]] : [cp[0], cp[1], nx, ny];
    onChange(next);
  };

  const [cpDrafts, setCpDrafts] = useState<[string, string, string, string]>(() => [
    String(Number(cp[0].toFixed(2))),
    String(Number(cp[1].toFixed(2))),
    String(Number(cp[2].toFixed(2))),
    String(Number(cp[3].toFixed(2))),
  ]);
  const [focusedCpIdx, setFocusedCpIdx] = useState<number | null>(null);

  useEffect(() => {
    setCpDrafts((prev) => [
      focusedCpIdx === 0 ? prev[0] : String(Number(cp[0].toFixed(2))),
      focusedCpIdx === 1 ? prev[1] : String(Number(cp[1].toFixed(2))),
      focusedCpIdx === 2 ? prev[2] : String(Number(cp[2].toFixed(2))),
      focusedCpIdx === 3 ? prev[3] : String(Number(cp[3].toFixed(2))),
    ]);
  }, [cp[0], cp[1], cp[2], cp[3], focusedCpIdx]);

  const updateNumericPoint = (index: 0 | 1 | 2 | 3, raw: string, commitFormat = false) => {
    if (disabled) return;
    setCpDrafts((prev) => {
      const nextDrafts: [string, string, string, string] = [...prev];
      nextDrafts[index] = raw;
      return nextDrafts;
    });
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '-' || trimmed === '.' || trimmed === '-.') {
      if (commitFormat) {
        setCpDrafts((prev) => {
          const reset: [string, string, string, string] = [...prev];
          reset[index] = String(Number(cp[index].toFixed(2)));
          return reset;
        });
      }
      return;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      if (commitFormat) {
        setCpDrafts((prev) => {
          const reset: [string, string, string, string] = [...prev];
          reset[index] = String(Number(cp[index].toFixed(2)));
          return reset;
        });
      }
      return;
    }
    if (!commitFormat && trimmed.endsWith('.')) return;
    const clamped =
      index === 0 || index === 2 ? Number(clamp01(num).toFixed(2)) : Number(clampY(num).toFixed(2));
    const next: CubicBezierTuple = [cp[0], cp[1], cp[2], cp[3]];
    next[index] = clamped;
    onChange(next);
    if (commitFormat) {
      setCpDrafts((prev) => {
        const synced: [string, string, string, string] = [...prev];
        synced[index] = String(clamped);
        return synced;
      });
    }
  };

  return (
    <div
      className="zrjd-kf-curve-editor"
      role="dialog"
      aria-label={tt('关键帧动画曲线', 'Keyframe Easing Curve')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 10,
        borderRadius: 8,
        border: '1px solid var(--cc-border-light, #3c3f4a)',
        background: 'var(--cc-panel-alt, #24262c)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
        width: '100%',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>
          {tt('运动节奏曲线', 'Motion Curve')}
        </span>
        <span
          style={{
            marginLeft: 'auto',
            fontSize: 11,
            color: 'var(--cc-accent, #3b9eff)',
            fontWeight: 500,
          }}
        >
          {activeNamed
            ? locale === 'en'
              ? NAMED_EASING_LABELS[activeNamed].en
              : NAMED_EASING_LABELS[activeNamed].zh
            : tt('自定义曲线', 'Custom Curve')}
        </span>
        {onClose && (
          <button
            type="button"
            className="zrjd-mini-btn"
            aria-label={tt('关闭曲线面板', 'Close Curve Editor')}
            onClick={onClose}
            style={{ width: 20, height: 20, padding: 0 }}
          >
            <X size={12} />
          </button>
        )}
      </div>

      {/* Interactive SVG 4-point Cubic-Bezier Editor */}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${SVG_W} ${SVG_H}`}
        style={{
          width: '100%',
          height: 148,
          borderRadius: 6,
          background: 'var(--cc-inset, #141519)',
          border: '1px solid var(--cc-border, #2c2e36)',
          touchAction: 'none',
          userSelect: 'none',
          cursor: draggingHandle ? 'grabbing' : 'default',
        }}
        onPointerMove={(e) => {
          if (draggingHandle) updateFromPointer(e.clientX, e.clientY, draggingHandle);
        }}
        onPointerUp={() => setDraggingHandle(null)}
        onPointerCancel={() => setDraggingHandle(null)}
      >
        {/* Plot box & midlines */}
        <rect
          x={PAD_X}
          y={PAD_TOP}
          width={PLOT_W}
          height={PLOT_H}
          fill="none"
          stroke="var(--cc-border, #2c2e36)"
          strokeWidth="1"
        />
        <line
          x1={toSvgX(0.5)}
          y1={PAD_TOP}
          x2={toSvgX(0.5)}
          y2={PAD_TOP + PLOT_H}
          stroke="var(--cc-border, #2c2e36)"
          strokeDasharray="2 3"
          strokeWidth="1"
        />
        <line
          x1={PAD_X}
          y1={toSvgY(0.5)}
          x2={PAD_X + PLOT_W}
          y2={toSvgY(0.5)}
          stroke="var(--cc-border, #2c2e36)"
          strokeDasharray="2 3"
          strokeWidth="1"
        />
        {/* Linear reference diagonal */}
        <line
          x1={p0x}
          y1={p0y}
          x2={p3x}
          y2={p3y}
          stroke="var(--cc-border-light, #3c3f4a)"
          strokeDasharray="3 3"
          strokeWidth="1"
        />

        {/* Control tangent arms */}
        <line x1={p0x} y1={p0y} x2={p1x} y2={p1y} stroke="var(--cc-gold, #e6b84c)" strokeWidth="1.2" opacity="0.85" />
        <line x1={p3x} y1={p3y} x2={p2x} y2={p2y} stroke="var(--cc-gold, #e6b84c)" strokeWidth="1.2" opacity="0.85" />

        {/* Cubic bezier curve */}
        <path
          d={`M ${p0x} ${p0y} C ${p1x} ${p1y}, ${p2x} ${p2y}, ${p3x} ${p3y}`}
          fill="none"
          stroke="var(--cc-accent, #3b9eff)"
          strokeWidth="2.4"
          strokeLinecap="round"
        />

        {/* Live motion preview dot on curve */}
        <circle
          cx={dotX}
          cy={dotY}
          r="3.8"
          fill="var(--cc-success, #30d158)"
          stroke="var(--cc-inset, #141519)"
          strokeWidth="1.5"
        />

        {/* Anchors P0 & P3 */}
        <circle cx={p0x} cy={p0y} r="3.5" fill="var(--text-muted)" />
        <circle cx={p3x} cy={p3y} r="3.5" fill="var(--text-muted)" />

        {/* Draggable control point P1 */}
        <circle
          cx={p1x}
          cy={p1y}
          r="6.5"
          fill={draggingHandle === 'p1' ? 'var(--cc-accent, #3b9eff)' : 'var(--cc-gold, #e6b84c)'}
          stroke="var(--cc-inset, #141519)"
          strokeWidth="2"
          style={{ cursor: disabled ? 'not-allowed' : 'grab' }}
          onPointerDown={(e) => {
            if (disabled) return;
            e.preventDefault();
            e.stopPropagation();
            try {
              (e.currentTarget as SVGCircleElement).setPointerCapture(e.pointerId);
            } catch {
              // ignore synthetic event capture failure
            }
            setDraggingHandle('p1');
          }}
        />

        {/* Draggable control point P2 */}
        <circle
          cx={p2x}
          cy={p2y}
          r="6.5"
          fill={draggingHandle === 'p2' ? 'var(--cc-accent, #3b9eff)' : 'var(--cc-gold, #e6b84c)'}
          stroke="var(--cc-inset, #141519)"
          strokeWidth="2"
          style={{ cursor: disabled ? 'not-allowed' : 'grab' }}
          onPointerDown={(e) => {
            if (disabled) return;
            e.preventDefault();
            e.stopPropagation();
            try {
              (e.currentTarget as SVGCircleElement).setPointerCapture(e.pointerId);
            } catch {
              // ignore synthetic event capture failure
            }
            setDraggingHandle('p2');
          }}
        />
      </svg>

      {/* Live motion rail preview */}
      <div
        aria-hidden="true"
        style={{
          position: 'relative',
          height: 16,
          borderRadius: 999,
          background: 'var(--cc-inset, #141519)',
          border: '1px solid var(--cc-border, #2c2e36)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            position: 'absolute',
            top: '50%',
            left: `calc(${Math.max(6, Math.min(94, 8 + easedPreview * 84))}% - 5px)`,
            width: 10,
            height: 10,
            transform: 'translateY(-50%)',
            borderRadius: '50%',
            background: 'var(--cc-accent, #3b9eff)',
            boxShadow: '0 0 8px var(--cc-accent, #3b9eff)',
          }}
        />
      </div>

      {/* 4 numeric control point inputs */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, 1fr)',
          gap: 4,
        }}
      >
        {([0, 1, 2, 3] as const).map((idx) => {
          const label = idx === 0 ? 'X1' : idx === 1 ? 'Y1' : idx === 2 ? 'X2' : 'Y2';
          return (
            <label
              key={label}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                fontSize: 10,
                color: 'var(--text-muted)',
              }}
            >
              <span>{label}</span>
              <input
                type="text"
                inputMode="decimal"
                className="zrjd-input"
                aria-label={label}
                disabled={disabled}
                value={cpDrafts[idx]}
                onFocus={(e) => {
                  setFocusedCpIdx(idx);
                  e.currentTarget.select();
                }}
                onChange={(e) => updateNumericPoint(idx, e.target.value, false)}
                onBlur={(e) => {
                  setFocusedCpIdx(null);
                  updateNumericPoint(idx, e.target.value, true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  } else if (e.key === 'Escape') {
                    setCpDrafts((prev) => {
                      const reset: [string, string, string, string] = [...prev];
                      reset[idx] = String(Number(cp[idx].toFixed(2)));
                      return reset;
                    });
                    e.currentTarget.blur();
                  }
                }}
                style={{
                  height: 24,
                  padding: '0 4px',
                  fontSize: 11,
                  fontFamily: 'var(--font-mono)',
                  textAlign: 'right',
                }}
              />
            </label>
          );
        })}
      </div>

      {/* 9 Named Easing Presets */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(3, 1fr)',
          gap: 4,
        }}
      >
        {NAMED_EASINGS.map((name) => {
          const active = activeNamed === name;
          const lbl = NAMED_EASING_LABELS[name];
          return (
            <button
              key={name}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onChange(name)}
              style={{
                height: 26,
                padding: '0 6px',
                borderRadius: 5,
                border: `1px solid ${active ? 'var(--cc-accent, #3b9eff)' : 'var(--cc-border, #2c2e36)'}`,
                background: active
                  ? 'var(--cc-accent-soft, rgba(59, 158, 255, 0.14))'
                  : 'var(--cc-inset, #141519)',
                color: active ? 'var(--cc-accent, #3b9eff)' : 'var(--text-secondary)',
                fontSize: 11,
                fontWeight: active ? 600 : 400,
                cursor: disabled ? 'not-allowed' : 'pointer',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={locale === 'en' ? lbl.en : lbl.zh}
            >
              {locale === 'en' ? lbl.en : lbl.zh}
            </button>
          );
        })}
      </div>
    </div>
  );
}
