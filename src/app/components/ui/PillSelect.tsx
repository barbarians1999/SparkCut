import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface PillSelectOption {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
  textLabel?: string;
}

export interface PillSelectGroup {
  label: string;
  options: PillSelectOption[];
}

export interface PillSelectProps {
  value: string;
  onChange: (value: string) => void;
  options?: PillSelectOption[];
  groups?: PillSelectGroup[];
  placeholder?: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  menuClassName?: string;
  disabled?: boolean;
  title?: string;
  id?: string;
  style?: React.CSSProperties;
  align?: 'left' | 'right';
  'aria-label'?: string;
}

function getOptionText(opt: PillSelectOption): string {
  if (typeof opt.textLabel === 'string') return opt.textLabel;
  if (typeof opt.label === 'string' || typeof opt.label === 'number') return String(opt.label);
  return opt.value;
}

export const PillSelect: React.FC<PillSelectProps> = ({
  value,
  onChange,
  options,
  groups,
  placeholder,
  size = 'md',
  className = '',
  menuClassName = '',
  disabled = false,
  title,
  id,
  style,
  align = 'left',
  'aria-label': ariaLabel,
}) => {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [menuPos, setMenuPos] = useState<{
    top: number;
    left: number;
    minWidth: number;
    maxHeight: number;
    openUp: boolean;
  }>({ top: 0, left: 0, minWidth: 140, maxHeight: 280, openUp: false });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const generatedId = useId();
  const listboxId = `${id || generatedId}-listbox`;

  const flatOptions = useMemo(() => {
    const out: PillSelectOption[] = [];
    if (options) {
      out.push(...options);
    }
    if (groups) {
      for (const g of groups) {
        out.push(...g.options);
      }
    }
    return out;
  }, [options, groups]);

  const selectedOption = useMemo(
    () => flatOptions.find((o) => o.value === value) ?? null,
    [flatOptions, value],
  );

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const spaceBelow = vh - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(320, openUp ? spaceAbove : spaceBelow));
    const minWidth = Math.max(rect.width, 132);
    let left = align === 'right' ? rect.right - minWidth : rect.left;
    if (left + minWidth > vw - 8) left = Math.max(8, vw - minWidth - 8);
    if (left < 8) left = 8;
    const top = openUp ? rect.top - 6 : rect.bottom + 6;
    setMenuPos({ top, left, minWidth, maxHeight, openUp });
  }, [align]);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const selectedIdx = flatOptions.findIndex((o) => o.value === value && !o.disabled);
    const firstEnabled = flatOptions.findIndex((o) => !o.disabled);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : firstEnabled);
  }, [open, flatOptions, value, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleViewportChange = () => {
      updateMenuPosition();
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    window.addEventListener('keydown', handleKey, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
      window.removeEventListener('keydown', handleKey, true);
    };
  }, [open, updateMenuPosition]);

  const commitValue = useCallback(
    (nextVal: string) => {
      setOpen(false);
      if (nextVal !== value) {
        onChange(nextVal);
      }
      triggerRef.current?.focus();
    },
    [onChange, value],
  );

  const moveActive = useCallback(
    (delta: number) => {
      if (flatOptions.length === 0) return;
      let idx = activeIndex;
      for (let i = 0; i < flatOptions.length; i++) {
        idx = (idx + delta + flatOptions.length) % flatOptions.length;
        if (!flatOptions[idx].disabled) {
          setActiveIndex(idx);
          return;
        }
      }
    },
    [activeIndex, flatOptions],
  );

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        moveActive(e.key === 'ArrowDown' ? 1 : -1);
      }
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
      } else if (activeIndex >= 0 && flatOptions[activeIndex] && !flatOptions[activeIndex].disabled) {
        commitValue(flatOptions[activeIndex].value);
      } else {
        setOpen(false);
      }
    }
  };

  const sizeClass =
    size === 'sm' ? 'zrjd-select-sm zrjd-pill-select-sm' : size === 'lg' ? 'zrjd-select-lg zrjd-pill-select-lg' : '';
  const displayLabel = selectedOption ? selectedOption.label : placeholder ?? value ?? '';
  const displayTitle = title ?? (selectedOption ? getOptionText(selectedOption) : placeholder ?? '');

  let runningIndex = -1;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        title={displayTitle}
        style={style}
        className={`zrjd-select zrjd-pill-select ${sizeClass} ${open ? 'is-open' : ''} ${className}`.trim()}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="zrjd-pill-select-label">{displayLabel}</span>
        <ChevronDown size={13} className="zrjd-pill-select-chevron" aria-hidden="true" />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            className={`zrjd-pill-select-menu ${menuPos.openUp ? 'is-up' : ''} ${menuClassName}`.trim()}
            style={{
              top: menuPos.top,
              left: menuPos.left,
              minWidth: menuPos.minWidth,
              maxHeight: menuPos.maxHeight,
              transform: menuPos.openUp ? 'translateY(-100%)' : undefined,
            }}
          >
            {options &&
              options.map((opt) => {
                runningIndex += 1;
                const idx = runningIndex;
                const isSelected = opt.value === value;
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={`${opt.value}-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    className={`zrjd-pill-select-option${isSelected ? ' is-selected' : ''}${
                      isActive ? ' is-active' : ''
                    }`}
                    onMouseEnter={() => {
                      if (!opt.disabled) setActiveIndex(idx);
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!opt.disabled) commitValue(opt.value);
                    }}
                  >
                    <span className="zrjd-pill-select-option-text">{opt.label}</span>
                    {isSelected && <Check size={13} className="zrjd-pill-select-check" aria-hidden="true" />}
                  </button>
                );
              })}

            {groups &&
              groups.map((grp, gIdx) => (
                <div key={`${grp.label}-${gIdx}`} className="zrjd-pill-select-group">
                  <div className="zrjd-pill-select-group-label">{grp.label}</div>
                  {grp.options.map((opt) => {
                    runningIndex += 1;
                    const idx = runningIndex;
                    const isSelected = opt.value === value;
                    const isActive = idx === activeIndex;
                    return (
                      <button
                        key={`${grp.label}-${opt.value}-${idx}`}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        disabled={opt.disabled}
                        className={`zrjd-pill-select-option${isSelected ? ' is-selected' : ''}${
                          isActive ? ' is-active' : ''
                        }`}
                        onMouseEnter={() => {
                          if (!opt.disabled) setActiveIndex(idx);
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!opt.disabled) commitValue(opt.value);
                        }}
                      >
                        <span className="zrjd-pill-select-option-text">{opt.label}</span>
                        {isSelected && <Check size={13} className="zrjd-pill-select-check" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              ))}
          </div>,
          document.body,
        )}
    </>
  );
};
