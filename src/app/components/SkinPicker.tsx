import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Languages, Monitor, Moon, Palette, Sun } from 'lucide-react';
import { useT } from '../i18n/locale';
import { SegmentedTabsContainer } from './ui/SegmentedTabs';
import {
  SKIN_FAMILIES,
  type SkinModePref,
  getSkinTokens,
  useSkin,
} from '../theme/skins';

export interface SkinPickerProps {
  size?: 'sm' | 'md' | 'lg';
}

export function SkinPicker({ size = 'md' }: SkinPickerProps) {
  const { locale, setLocale, tt } = useT();
  const { family, modePref, resolvedMode, setFamily, setModePref } = useSkin();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ top: 56, right: 16, maxHeight: 480 });

  const updatePos = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const popH = popoverRef.current?.scrollHeight ?? 480;
    const desiredTop = rect.bottom + 8;
    const clampedTop = Math.max(8, Math.min(desiredTop, Math.max(8, vh - Math.min(popH, vh - 16) - 8)));
    const nextRight = Math.max(8, Math.min(vw - 308, vw - rect.right));
    const nextMaxHeight = Math.max(160, vh - clampedTop - 8);
    setPos((prev) =>
      prev.top === clampedTop && prev.right === nextRight && prev.maxHeight === nextMaxHeight
        ? prev
        : {
            top: clampedTop,
            right: nextRight,
            maxHeight: nextMaxHeight,
          },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePos();
    window.addEventListener('resize', updatePos, { passive: true });
    window.addEventListener('scroll', updatePos, { capture: true, passive: true });
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', updatePos, true);
    };
  }, [open, updatePos]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const sizeClass = size === 'sm' ? 'zrjd-btn-sm' : size === 'lg' ? 'zrjd-btn-lg' : '';

  const modeOptions: Array<{
    value: SkinModePref;
    label: string;
    icon: typeof Monitor;
  }> = [
    { value: 'system', label: tt('跟随系统', 'System'), icon: Monitor },
    { value: 'dark', label: tt('深色', 'Dark'), icon: Moon },
    { value: 'light', label: tt('浅色', 'Light'), icon: Sun },
  ];

  const popover = open ? (
    <>
      <div
        className="zrjd-skin-picker-backdrop"
        onClick={() => setOpen(false)}
      />
      <div
        ref={popoverRef}
        role="menu"
        aria-label={tt('界面外观与语言', 'Appearance & Language')}
        className="zrjd-skin-picker-popover"
        style={{ top: pos.top, right: pos.right, maxHeight: pos.maxHeight, overflowY: 'auto' }}
      >
        <div className="zrjd-skin-picker-section">
          <div className="zrjd-skin-picker-head">
            <span className="zrjd-skin-picker-head-label">
              {tt('外观模式', 'Appearance')}
            </span>
          </div>
          <SegmentedTabsContainer
            activeKey={modePref}
            role="group"
            aria-label={tt('外观模式', 'Appearance')}
            className="zrjd-skin-picker-mode-group"
          >
            {modeOptions.map((opt) => {
              const ModeIcon = opt.icon;
              const active = modePref === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setModePref(opt.value);
                    void window.zrjdApi?.updateAppSettings
                      ?.({ skinModePref: opt.value })
                      .catch(() => {});
                  }}
                  className={`zrjd-skin-picker-mode-btn${active ? ' is-active' : ''}`}
                >
                  <ModeIcon size={12} />
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </SegmentedTabsContainer>
        </div>

        <div className="zrjd-skin-picker-section">
          <div className="zrjd-skin-picker-head">
            <span className="zrjd-skin-picker-head-label">
              {tt('界面风格', 'Theme Style')}
            </span>
          </div>
          <div className="zrjd-skin-picker-options">
            {SKIN_FAMILIES.map((item) => {
              const tokens = getSkinTokens(item.id, resolvedMode);
              const active = family === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  data-skin-choice={item.id}
                  onClick={() => {
                    setFamily(item.id);
                    void window.zrjdApi?.updateAppSettings
                      ?.({ skinFamily: item.id })
                      .catch(() => {});
                  }}
                  className={`zrjd-skin-picker-option${active ? ' is-active' : ''}`}
                >
                  <span className="zrjd-skin-picker-swatches" aria-hidden="true">
                    <span
                      className="zrjd-skin-picker-dot"
                      style={{ background: tokens.bg }}
                    />
                    <span
                      className="zrjd-skin-picker-dot"
                      style={{ background: tokens.panelAlt }}
                    />
                    <span
                      className="zrjd-skin-picker-dot"
                      style={{ background: tokens.accent }}
                    />
                  </span>
                  <span className="zrjd-skin-picker-copy">
                    <span className="zrjd-skin-picker-name">
                      {locale === 'en' ? item.nameEn : item.nameZh}
                    </span>
                    <span className="zrjd-skin-picker-tagline">
                      {locale === 'en' ? item.taglineEn : item.taglineZh}
                    </span>
                  </span>
                  {active && (
                    <span className="zrjd-skin-picker-check">
                      <Check size={14} strokeWidth={2.4} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="zrjd-skin-picker-section">
          <div className="zrjd-skin-picker-head">
            <span className="zrjd-skin-picker-head-label">
              <Languages size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />
              {tt('界面语言', 'Language')}
            </span>
          </div>
          <SegmentedTabsContainer
            activeKey={locale}
            role="group"
            aria-label={tt('界面语言', 'Language')}
            className="zrjd-skin-picker-lang-group"
          >
            <button
              type="button"
              aria-pressed={locale === 'zh'}
              onClick={() => {
                setLocale('zh');
                void window.zrjdApi?.updateAppSettings
                  ?.({ locale: 'zh' })
                  .catch(() => {});
              }}
              className={`zrjd-skin-picker-lang-btn${locale === 'zh' ? ' is-active' : ''}`}
            >
              中文
            </button>
            <button
              type="button"
              aria-pressed={locale === 'en'}
              onClick={() => {
                setLocale('en');
                void window.zrjdApi?.updateAppSettings
                  ?.({ locale: 'en' })
                  .catch(() => {});
              }}
              className={`zrjd-skin-picker-lang-btn${locale === 'en' ? ' is-active' : ''}`}
            >
              English
            </button>
          </SegmentedTabsContainer>
        </div>
      </div>
    </>
  ) : null;

  return (
    <div className="zrjd-skin-picker-wrap">
      <button
        ref={triggerRef}
        type="button"
        aria-label={tt('外观与语言', 'Theme & Language')}
        title={tt('外观与语言', 'Theme & Language')}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`zrjd-skin-picker-trigger ${sizeClass}${open ? ' is-open' : ''}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Palette size={15} />
        <span>{tt('外观', 'Theme')}</span>
      </button>
      {popover && (typeof document !== 'undefined' ? createPortal(popover, document.body) : popover)}
    </div>
  );
}
