import { useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { useT } from '../i18n/locale';

export interface PanelResizerProps {
  direction: 'horizontal' | 'vertical';
  value: number;
  min: number;
  max: number;
  invert?: boolean;
  label: string;
  className?: string;
  style?: React.CSSProperties;
  onChange: (nextValue: number) => void;
  onCommit?: (finalValue: number) => void;
  onReset: () => void;
}

export function PanelResizer({
  direction,
  value,
  min,
  max,
  invert = false,
  label,
  className,
  style,
  onChange,
  onCommit,
  onReset,
}: PanelResizerProps) {
  const { tt } = useT();
  const dragRef = useRef<{
    pointerId: number;
    startCoord: number;
    startValue: number;
    latestValue: number;
  } | null>(null);

  const clampVal = (v: number) => Math.max(min, Math.min(max, Math.round(v)));

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startCoord: direction === 'horizontal' ? e.clientX : e.clientY,
      startValue: value,
      latestValue: value,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const cur = direction === 'horizontal' ? e.clientX : e.clientY;
    const rawDelta = cur - d.startCoord;
    const next = clampVal(d.startValue + (invert ? -rawDelta : rawDelta));
    d.latestValue = next;
    onChange(next);
  };

  const finishDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    onCommit?.(d.latestValue);
  };

  return (
    <div
      role="separator"
      aria-orientation={direction === 'horizontal' ? 'vertical' : 'horizontal'}
      aria-label={label}
      title={tt('{label}（双击恢复默认）', '{label} (Double-click to reset)', { label })}
      className={`zrjd-panel-resizer is-${direction}${className ? ` ${className}` : ''}`}
      style={style}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onReset();
      }}
    />
  );
}
