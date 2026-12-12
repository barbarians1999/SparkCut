import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Clock, RefreshCw, Trash2 } from 'lucide-react';
import {
  AUDIO_TRANSITION_ORDER,
  TRANSITION_LABELS,
  TRANSITION_ORDER,
} from '../../../core/catalogs';
import type { TransitionItem, TransitionType } from '../../../core/types';
import { tCatalog } from '../../i18n/dict';
import { useT } from '../../i18n/locale';

export const TRANSITION_DURATION_PRESETS = [0.3, 0.5, 1.0, 1.5, 2.0] as const;

export interface TransitionContextMenuProps {
  transition: TransitionItem;
  fps: number;
  locked: boolean;
  isAudioTrack: boolean;
  x: number;
  y: number;
  onSetDuration: (durationInFrames: number) => void;
  onReplaceType: (type: TransitionType) => void;
  onDelete: () => void;
  onClose: () => void;
}

export function TransitionContextMenu({
  transition,
  fps,
  locked,
  isAudioTrack,
  x,
  y,
  onSetDuration,
  onReplaceType,
  onDelete,
  onClose,
}: TransitionContextMenuProps) {
  const { locale, tt } = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  const [showReplace, setShowReplace] = useState(false);
  const [pos, setPos] = useState({ left: x, top: y });

  const safeFps = Math.max(1, fps);
  const title = tCatalog(TRANSITION_LABELS[transition.type] ?? transition.type, locale);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)),
    });
  }, [x, y, showReplace]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const availableTypes: readonly TransitionType[] = isAudioTrack
    ? AUDIO_TRANSITION_ORDER
    : TRANSITION_ORDER;

  return (
    <div
      ref={ref}
      className="zrjd-context-menu zrjd-tl-menu"
      role="menu"
      aria-label={tt('转场菜单', 'Transition Menu')}
      style={{ position: 'fixed', left: pos.left, top: pos.top, zIndex: 2150 }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="zrjd-tl-menu-title">{title}</div>
      <div className="zrjd-tl-menu-sep" role="separator" />

      {TRANSITION_DURATION_PRESETS.map((sec) => {
        const frames = Math.max(2, Math.round(sec * safeFps));
        const active = Math.abs(transition.durationInFrames - frames) <= 1;
        return (
          <button
            key={sec}
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            disabled={locked}
            onClick={() => {
              onSetDuration(frames);
              onClose();
            }}
          >
            <Clock size={13} />
            <span className="zrjd-tl-menu-label">
              {tt('时长 {sec} 秒', 'Duration {sec}s', { sec: sec.toFixed(1) })}
            </span>
            {active && <Check size={13} className="zrjd-tl-menu-check" />}
          </button>
        );
      })}

      <div className="zrjd-tl-menu-sep" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={locked}
        aria-expanded={showReplace}
        onClick={() => setShowReplace((v) => !v)}
      >
        <RefreshCw size={13} />
        <span className="zrjd-tl-menu-label">{tt('更换转场类型', 'Replace Transition')}</span>
        <ChevronRight
          size={13}
          style={{
            transform: showReplace ? 'rotate(90deg)' : undefined,
            transition: 'transform 0.12s',
          }}
        />
      </button>

      {showReplace && (
        <div className="zrjd-tl-menu-submenu">
          {availableTypes.map((trType) => {
            const name = tCatalog(TRANSITION_LABELS[trType] ?? trType, locale);
            const active = transition.type === trType;
            return (
              <button
                key={trType}
                type="button"
                className={`zrjd-tl-menu-item is-sub${active ? ' is-active' : ''}`}
                onClick={() => {
                  onReplaceType(trType);
                  onClose();
                }}
              >
                <span className="zrjd-tl-menu-label">{name}</span>
                {active && <Check size={12} className="zrjd-tl-menu-check" />}
              </button>
            );
          })}
        </div>
      )}

      <div className="zrjd-tl-menu-sep" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item is-danger"
        disabled={locked}
        onClick={() => {
          onDelete();
          onClose();
        }}
      >
        <Trash2 size={13} />
        <span className="zrjd-tl-menu-label">{tt('删除转场', 'Delete Transition')}</span>
      </button>
    </div>
  );
}
