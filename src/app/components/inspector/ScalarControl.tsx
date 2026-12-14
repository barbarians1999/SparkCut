import { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useT } from '../../i18n/locale';

export interface ScalarModifiers {
  shiftKey: boolean;
  metaKey: boolean;
  altKey?: boolean;
}

export function scalarModifier({ shiftKey, metaKey, altKey }: ScalarModifiers): number {
  return (shiftKey ? 10 : 1) * (metaKey || altKey ? 0.1 : 1);
}

export function clampScalar(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function scrubScalar(
  start: number,
  deltaX: number,
  step: number,
  min: number,
  max: number,
  modifiers: ScalarModifiers,
): number {
  const next = start + deltaX * step * scalarModifier(modifiers);
  const precision = Math.max(0, `${step}`.split('.')[1]?.length ?? 0) + 2;
  return clampScalar(Number(next.toFixed(precision)), min, max);
}

export function wheelStepScalar(
  current: number,
  deltaY: number,
  step: number,
  min: number,
  max: number,
  modifiers: ScalarModifiers = { shiftKey: false, metaKey: false },
): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return clampScalar(current, min, max);
  const direction = deltaY < 0 ? 1 : -1;
  const next = current + direction * step * scalarModifier(modifiers);
  const precision = Math.max(0, `${step}`.split('.')[1]?.length ?? 0) + 2;
  return clampScalar(Number(next.toFixed(precision)), min, max);
}

const displayNumber = (value: number): string =>
  Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)));

export interface ScalarControlProps {
  ariaLabel: string;
  value: number;
  min: number;
  max: number;
  step: number;
  defaultValue?: number;
  disabled?: boolean;
  mixed?: boolean;
  formatValue?: string | ((v: number) => string);
  inputScale?: number;
  title?: string;
  onChange: (value: number) => void;
  onReset?: () => void;
  onGestureStart?: () => void;
  onGestureEnd?: () => void;
}

interface ScrubState {
  pointerId: number;
  startValue: number;
  startX: number;
  moved: boolean;
}

export function ScalarControl({
  ariaLabel,
  value,
  min,
  max,
  step,
  defaultValue,
  disabled = false,
  mixed = false,
  formatValue,
  inputScale: inputScaleProp = 1,
  title,
  onChange,
  onReset,
  onGestureStart,
  onGestureEnd,
}: ScalarControlProps) {
  const { tt } = useT();
  // 显示成百分比（如 55%）的数值，编辑时也按百分比输入（55），避免点开后变成 0.55
  const isPercent =
    inputScaleProp === 1 &&
    typeof formatValue === 'function' &&
    formatValue(0.5) === '50%' &&
    formatValue(1) === '100%';
  const inputScale = isPercent ? 100 : inputScaleProp;
  const unitSuffix = (() => {
    const sample =
      typeof formatValue === 'function'
        ? formatValue(value)
        : typeof formatValue === 'string'
          ? formatValue
          : '';
    if (!sample) return '';
    const m = /[^\d.\s-]+$/.exec(sample);
    return m ? m[0] : '';
  })();
  const [editing, setEditing] = useState(false);
  const [lockedWidth, setLockedWidth] = useState<number | null>(null);
  const [draft, setDraft] = useState(() => (mixed ? '' : displayNumber(value * inputScale)));
  const inputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const scrubRef = useRef<ScrubState | null>(null);

  const enterEditing = () => {
    const rect = buttonRef.current?.getBoundingClientRect();
    setLockedWidth(rect && rect.width > 0 ? Math.ceil(rect.width) : null);
    setEditing(true);
  };

  const parsedDraft = Number(draft) / inputScale;

  useEffect(() => {
    if (!editing) {
      setDraft(mixed ? '' : displayNumber(value * inputScale));
    }
  }, [editing, inputScale, mixed, value]);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  // Non-passive wheel fine-tuning on the scalar pill only when holding Alt so normal panel scrolling stays smooth
  useEffect(() => {
    const el = buttonRef.current;
    if (!el || disabled || mixed || editing) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      const next = wheelStepScalar(value, e.deltaY, step, min, max, {
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
      });
      if (Math.abs(next - value) >= 1e-9) {
        onChange(next);
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [disabled, editing, max, min, mixed, onChange, step, value]);

  // Non-passive wheel fine-tuning while typing
  useEffect(() => {
    const el = inputRef.current;
    if (!el || disabled || mixed || !editing) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const base = Number.isFinite(parsedDraft) ? parsedDraft : value;
      const next = wheelStepScalar(base, e.deltaY, step, min, max, {
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
      });
      onChange(next);
      setDraft(displayNumber(next * inputScale));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [disabled, editing, inputScale, max, min, mixed, onChange, parsedDraft, step, value]);

  const commit = () => {
    const parsed = Number(draft);
    if (draft.trim() && Number.isFinite(parsed)) {
      const next = clampScalar(parsed / inputScale, min, max);
      if (mixed || Math.abs(next - value) >= 1e-9) {
        onChange(next);
      }
    }
    setLockedWidth(null);
    setEditing(false);
  };

  const formattedText = mixed
    ? tt('混合值', 'Mixed')
    : typeof formatValue === 'function'
      ? formatValue(value)
      : typeof formatValue === 'string'
        ? formatValue
        : Number.isInteger(step)
          ? String(Math.round(value))
          : value.toFixed(2);

  const canReset =
    !disabled &&
    defaultValue !== undefined &&
    (mixed || Math.abs(value - defaultValue) > 1e-6);

  return (
    <span
      className="zrjd-scalar-wrap"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
      }}
    >
      {editing ? (
        <span
          className="zrjd-scalar-edit"
          style={lockedWidth ? { width: lockedWidth } : undefined}
        >
          <input
            ref={inputRef}
            aria-label={ariaLabel}
            autoFocus
            className="zrjd-scalar-input zrjd-no-spin"
            max={max * inputScale}
            min={min * inputScale}
            step={step * inputScale}
            type="number"
            value={draft}
            onBlur={() => {
              commit();
              onGestureEnd?.();
            }}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                onGestureEnd?.();
                setLockedWidth(null);
                setEditing(false);
                return;
              }
              if (e.key === 'Enter') {
                e.currentTarget.blur();
                return;
              }
              if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
              e.preventDefault();
              const direction = e.key === 'ArrowUp' ? 1 : -1;
              const current = Number(draft) / inputScale;
              const next = clampScalar(
                (Number.isFinite(current) ? current : value) +
                  direction * step * scalarModifier(e),
                min,
                max,
              );
              onGestureStart?.();
              onChange(next);
              setDraft(displayNumber(next * inputScale));
            }}
            onKeyUp={(e) => {
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') onGestureEnd?.();
            }}
          />
          {unitSuffix && (
            <span
              className="zrjd-scalar-unit"
              onMouseDown={(e) => {
                e.preventDefault();
                inputRef.current?.focus();
              }}
            >
              {unitSuffix}
            </span>
          )}
        </span>
      ) : (
        <button
          ref={buttonRef}
          type="button"
          aria-label={ariaLabel}
          disabled={disabled}
          title={
            title ??
            tt(
              '点击输入精确数值，按住左右拖动或滚动滚轮微调（Shift×10 / Alt×0.1）',
              'Click to type exact value, drag horizontally or scroll wheel to scrub',
            )
          }
          className={`zrjd-scalar-pill${mixed ? ' is-mixed' : ''}`}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              enterEditing();
            }
          }}
          onPointerCancel={() => {
            if (!scrubRef.current) return;
            scrubRef.current = null;
            onGestureEnd?.();
          }}
          onPointerDown={(e) => {
            if (disabled || e.button !== 0) return;
            e.currentTarget.focus();
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // Ignore synthetic events without active pointer
            }
            scrubRef.current = {
              pointerId: e.pointerId,
              startValue: value,
              startX: e.clientX,
              moved: false,
            };
            onGestureStart?.();
          }}
          onPointerMove={(e) => {
            const active = scrubRef.current;
            if (mixed || !active || active.pointerId !== e.pointerId) return;
            const deltaX = e.clientX - active.startX;
            if (Math.abs(deltaX) < 3 && !active.moved) return;
            active.moved = true;
            onChange(scrubScalar(active.startValue, deltaX, step, min, max, e));
          }}
          onPointerUp={(e) => {
            const active = scrubRef.current;
            if (!active || active.pointerId !== e.pointerId) return;
            scrubRef.current = null;
            onGestureEnd?.();
            if (!active.moved) enterEditing();
          }}
        >
          {formattedText}
        </button>
      )}
      {canReset && (
        <button
          type="button"
          className="zrjd-mini-btn zrjd-scalar-reset"
          title={tt('恢复默认值', 'Reset to default')}
          aria-label={tt('恢复默认值', 'Reset to default')}
          onClick={() => {
            if (onReset) onReset();
            else if (defaultValue !== undefined) onChange(defaultValue);
          }}
        >
          <RotateCcw size={11} />
        </button>
      )}
    </span>
  );
}
