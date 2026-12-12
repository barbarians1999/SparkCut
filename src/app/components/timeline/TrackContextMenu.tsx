import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUp,
  Check,
  CheckSquare,
  Eraser,
  Eye,
  EyeOff,
  Lock,
  Magnet,
  Pencil,
  Plus,
  Star,
  Trash2,
  Unlock,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { TrackKind } from '../../../core/types';
import { useT } from '../../i18n/locale';
import type { TrackDeletePlan } from './timelineUtils';

export interface TrackContextMenuProps {
  trackId: string;
  trackName: string;
  kind: TrackKind;
  x: number;
  y: number;
  hidden: boolean;
  muted: boolean;
  soloed: boolean;
  locked: boolean;
  canTighten: boolean;
  hasContents: boolean;
  hasSelectable: boolean;
  hasSelectableLeft: boolean;
  hasSelectableRight: boolean;
  deleteBlockedReason: TrackDeletePlan['blockedReason'];
  isDefaultImport: boolean;
  canSetDefaultImport: boolean;
  rowHeight: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onInsert?: () => void;
  onTighten: () => void;
  onSelectAll: () => void;
  onSelectLeft: () => void;
  onSelectRight: () => void;
  onClearTrack: () => void;
  onToggleHidden: () => void;
  onToggleMuted: () => void;
  onToggleSolo: () => void;
  onToggleLocked: () => void;
  onRename: () => void;
  onSetDefaultImport: () => void;
  onSetHeight: (heightPx: number | null) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function TrackContextMenu({
  trackName,
  kind,
  x,
  y,
  hidden,
  muted,
  soloed,
  locked,
  canTighten,
  hasContents,
  hasSelectable,
  hasSelectableLeft,
  hasSelectableRight,
  deleteBlockedReason,
  isDefaultImport,
  canSetDefaultImport,
  rowHeight,
  canMoveUp,
  canMoveDown,
  onInsert,
  onTighten,
  onSelectAll,
  onSelectLeft,
  onSelectRight,
  onClearTrack,
  onToggleHidden,
  onToggleMuted,
  onToggleSolo,
  onToggleLocked,
  onRename,
  onSetDefaultImport,
  onSetHeight,
  onMoveUp,
  onMoveDown,
  onDelete,
  onClose,
}: TrackContextMenuProps) {
  const { tt } = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)),
    });
  }, [x, y]);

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

  const run = (fn: () => void) => () => {
    fn();
    onClose();
  };

  const deleteTitle =
    deleteBlockedReason === 'main-track'
      ? tt('主视频轨受保护，无法删除', 'Main video track is protected')
      : deleteBlockedReason === 'last-video'
        ? tt('至少保留一条视频轨道', 'At least one video track must remain')
        : deleteBlockedReason === 'locked'
          ? tt('轨道已锁定，请先解锁再删除', 'Track is locked; unlock first')
          : tt('删除轨道', 'Delete track');

  return (
    <div
      ref={ref}
      className="zrjd-context-menu zrjd-tl-menu"
      role="menu"
      aria-label={tt('轨道菜单：{name}', 'Track Menu: {name}', { name: trackName })}
      style={{ position: 'fixed', left: pos.left, top: pos.top, zIndex: 2150 }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="zrjd-tl-menu-title">{trackName}</div>
      <div className="zrjd-tl-menu-sep" role="separator" />

      {onInsert && (
        <button
          type="button"
          role="menuitem"
          className="zrjd-tl-menu-item"
          disabled={locked}
          onClick={run(onInsert)}
        >
          <Plus size={13} />
          <span className="zrjd-tl-menu-label">
            {kind === 'audio'
              ? tt('在播放头插入音频', 'Insert audio at playhead')
              : kind === 'caption'
                ? tt('在播放头添加字幕', 'Add caption at playhead')
                : tt('在播放头插入文字/底板', 'Insert text/backdrop at playhead')}
          </span>
        </button>
      )}

      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={locked || !canTighten}
        onClick={run(onTighten)}
      >
        <Magnet size={13} />
        <span className="zrjd-tl-menu-label">{tt('闭合本轨空隙', 'Close track gaps')}</span>
      </button>

      <div className="zrjd-tl-menu-sep" role="separator" />

      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={!hasSelectable}
        onClick={run(onSelectAll)}
      >
        <CheckSquare size={13} />
        <span className="zrjd-tl-menu-label">{tt('全选本轨片段', 'Select all on track')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={locked || !hasSelectableLeft}
        onClick={run(onSelectLeft)}
      >
        <ArrowLeftToLine size={13} />
        <span className="zrjd-tl-menu-label">{tt('向左全选', 'Select left')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={locked || !hasSelectableRight}
        onClick={run(onSelectRight)}
      >
        <ArrowRightToLine size={13} />
        <span className="zrjd-tl-menu-label">{tt('向右全选', 'Select right')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item is-danger"
        disabled={locked || !hasContents}
        onClick={run(onClearTrack)}
      >
        <Eraser size={13} />
        <span className="zrjd-tl-menu-label">{tt('清空本轨片段', 'Clear track')}</span>
      </button>

      <div className="zrjd-tl-menu-sep" role="separator" />

      {kind !== 'audio' && (
        <button
          type="button"
          role="menuitem"
          className="zrjd-tl-menu-item"
          onClick={run(onToggleHidden)}
        >
          {hidden ? <EyeOff size={13} /> : <Eye size={13} />}
          <span className="zrjd-tl-menu-label">
            {hidden ? tt('显示轨道画面', 'Show track') : tt('隐藏轨道画面', 'Hide track')}
          </span>
          {hidden && <Check size={13} className="zrjd-tl-menu-check" />}
        </button>
      )}

      {kind !== 'caption' && (
        <>
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            onClick={run(onToggleMuted)}
          >
            {muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
            <span className="zrjd-tl-menu-label">
              {muted ? tt('取消静音', 'Unmute track') : tt('静音轨道', 'Mute track')}
            </span>
            {muted && <Check size={13} className="zrjd-tl-menu-check" />}
          </button>
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            onClick={run(onToggleSolo)}
          >
            <span className="zrjd-tl-menu-s-badge">S</span>
            <span className="zrjd-tl-menu-label">
              {soloed ? tt('取消独奏', 'Unsolo track') : tt('独奏此轨道', 'Solo track')}
            </span>
            {soloed && <Check size={13} className="zrjd-tl-menu-check" />}
          </button>
        </>
      )}

      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        onClick={run(onToggleLocked)}
      >
        {locked ? <Lock size={13} /> : <Unlock size={13} />}
        <span className="zrjd-tl-menu-label">
          {locked ? tt('解锁轨道', 'Unlock track') : tt('锁定轨道', 'Lock track')}
        </span>
        {locked && <Check size={13} className="zrjd-tl-menu-check" />}
      </button>

      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        onClick={run(onRename)}
      >
        <Pencil size={13} />
        <span className="zrjd-tl-menu-label">{tt('重命名轨道', 'Rename track')}</span>
      </button>

      {canSetDefaultImport && (
        <button
          type="button"
          role="menuitem"
          className="zrjd-tl-menu-item"
          disabled={locked}
          onClick={run(onSetDefaultImport)}
        >
          <Star size={13} fill={isDefaultImport ? 'currentColor' : 'none'} />
          <span className="zrjd-tl-menu-label">
            {tt('设为默认导入轨道', 'Set as default import track')}
          </span>
          {isDefaultImport && <Check size={13} className="zrjd-tl-menu-check" />}
        </button>
      )}

      <div className="zrjd-track-height-row" role="group" aria-label={tt('轨道高度', 'Track height')}>
        <span className="zrjd-track-height-label">{tt('高度', 'Height')}</span>
        <button
          type="button"
          className={`zrjd-chip${rowHeight <= 38 ? ' active' : ''}`}
          onClick={run(() => onSetHeight(36))}
        >
          {tt('紧凑', 'Compact')}
        </button>
        <button
          type="button"
          className={`zrjd-chip${rowHeight > 38 && rowHeight < 64 ? ' active' : ''}`}
          onClick={run(() => onSetHeight(null))}
        >
          {tt('默认', 'Default')}
        </button>
        <button
          type="button"
          className={`zrjd-chip${rowHeight >= 64 ? ' active' : ''}`}
          onClick={run(() => onSetHeight(76))}
        >
          {tt('加高', 'Tall')}
        </button>
      </div>

      <div className="zrjd-tl-menu-sep" role="separator" />

      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={!canMoveUp}
        onClick={run(onMoveUp)}
      >
        <ArrowUp size={13} />
        <span className="zrjd-tl-menu-label">{tt('上移轨道层级', 'Move track up')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={!canMoveDown}
        onClick={run(onMoveDown)}
      >
        <ArrowDown size={13} />
        <span className="zrjd-tl-menu-label">{tt('下移轨道层级', 'Move track down')}</span>
      </button>

      <div className="zrjd-tl-menu-sep" role="separator" />

      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item is-danger"
        title={deleteTitle}
        onClick={run(onDelete)}
      >
        <Trash2 size={13} />
        <span className="zrjd-tl-menu-label">{tt('删除轨道', 'Delete track')}</span>
      </button>
    </div>
  );
}
