import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  Bookmark,
  Check,
  ChevronRight,
  Clipboard,
  Copy,
  Eye,
  EyeOff,
  FolderArchive,
  FolderOpen,
  Gauge,
  Layers,
  Link2,
  Link2Off,
  RefreshCw,
  Scissors,
  Sparkles,
  Trash2,
  Ungroup,
  Users,
  Volume2,
} from 'lucide-react';
import { getClipDisplayName } from '../../../core/schema';
import type { TimelineDoc, TimelineItem } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { formatShortcutForDisplay } from '../../shortcuts';
import { findOverlappingMainClip, getGroupForItem, getMainTrackId } from './timelineUtils';

const SPEED_PRESETS = [0.25, 0.5, 1, 1.5, 2, 4] as const;

export interface ClipContextMenuProps {
  item: TimelineItem;
  timeline: TimelineDoc;
  selectedIds: readonly string[];
  playheadFrame: number;
  x: number;
  y: number;
  canPaste: boolean;
  canPasteFx: boolean;
  canReplaceClip?: boolean;
  onCut: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onCopyFx: () => void;
  onPasteFx: () => void;
  onReplaceClip?: () => void;
  onSplit: () => void;
  onTrimLeft: () => void;
  onTrimRight: () => void;
  onDuplicate: () => void;
  onDetachAudio: () => void;
  onToggleDisabled: () => void;
  onSetSpeed: (rate: number) => void;
  onGroup: () => void;
  onUngroup: () => void;
  onPackCompound: () => void;
  onUnpackCompound: () => void;
  onEnterSubdraft: (timelineId: string) => void;
  onToggleBindMainTrack: () => void;
  onAddMarker: () => void;
  onRippleDelete: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function ClipContextMenu({
  item,
  timeline,
  selectedIds,
  playheadFrame,
  x,
  y,
  canPaste,
  canPasteFx,
  canReplaceClip = false,
  onCut,
  onCopy,
  onPaste,
  onCopyFx,
  onPasteFx,
  onReplaceClip,
  onSplit,
  onTrimLeft,
  onTrimRight,
  onDuplicate,
  onDetachAudio,
  onToggleDisabled,
  onSetSpeed,
  onGroup,
  onUngroup,
  onPackCompound,
  onUnpackCompound,
  onEnterSubdraft,
  onToggleBindMainTrack,
  onAddMarker,
  onRippleDelete,
  onDelete,
  onClose,
}: ClipContextMenuProps) {
  const { tt } = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  const [showSpeed, setShowSpeed] = useState(false);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)),
    });
  }, [x, y, showSpeed]);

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

  const locked = timeline.tracks[item.track]?.locked === true;
  const batchCount = selectedIds.includes(item.id) && selectedIds.length > 1 ? selectedIds.length : 1;
  const canSplit =
    !locked &&
    playheadFrame > item.startFrame &&
    playheadFrame < item.startFrame + item.durationInFrames;
  const isVisual = item.kind !== 'audio';
  const canDetachAudio = !locked && item.kind === 'video' && !item.audioDetached;
  const hasGroup = Boolean(getGroupForItem(timeline, item.id, 'group'));
  const mainId = getMainTrackId(timeline);
  const isOnMain = item.track === mainId;
  const overlappingMain = !isOnMain
    ? findOverlappingMainClip(timeline, item.startFrame, item.durationInFrames)
    : null;
  const rate = item.playbackRate ?? 1;
  const canSpeed = !locked && ['video', 'audio', 'gif', 'sequence'].includes(item.kind);

  return (
    <div
      ref={ref}
      className="zrjd-context-menu zrjd-tl-menu"
      role="menu"
      aria-label={tt('片段菜单', 'Clip Menu')}
      style={{ position: 'fixed', left: pos.left, top: pos.top, zIndex: 2150 }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="zrjd-tl-menu-title">
        {batchCount > 1
          ? tt('已选 {n} 个片段', '{n} clips selected', { n: batchCount })
          : getClipDisplayName(item)}
      </div>
      <div className="zrjd-tl-menu-sep" role="separator" />

      <button type="button" role="menuitem" className="zrjd-tl-menu-item" disabled={locked} onClick={run(onCut)}>
        <Scissors size={13} />
        <span className="zrjd-tl-menu-label">{tt('剪切', 'Cut')}</span>
        <span className="zrjd-tl-menu-shortcut">{formatShortcutForDisplay('Mod+X')}</span>
      </button>
      <button type="button" role="menuitem" className="zrjd-tl-menu-item" onClick={run(onCopy)}>
        <Copy size={13} />
        <span className="zrjd-tl-menu-label">{tt('复制', 'Copy')}</span>
        <span className="zrjd-tl-menu-shortcut">{formatShortcutForDisplay('Mod+C')}</span>
      </button>
      <button type="button" role="menuitem" className="zrjd-tl-menu-item" disabled={!canPaste} onClick={run(onPaste)}>
        <Clipboard size={13} />
        <span className="zrjd-tl-menu-label">{tt('粘贴到播放头', 'Paste at playhead')}</span>
        <span className="zrjd-tl-menu-shortcut">{formatShortcutForDisplay('Mod+V')}</span>
      </button>
      <button type="button" role="menuitem" className="zrjd-tl-menu-item" disabled={!isVisual} onClick={run(onCopyFx)}>
        <Sparkles size={13} />
        <span className="zrjd-tl-menu-label">{tt('复制效果属性', 'Copy attributes')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={locked || !isVisual || !canPasteFx}
        onClick={run(onPasteFx)}
      >
        <Layers size={13} />
        <span className="zrjd-tl-menu-label">{tt('粘贴效果属性', 'Paste attributes')}</span>
      </button>

      <div className="zrjd-tl-menu-sep" role="separator" />

      <button type="button" role="menuitem" className="zrjd-tl-menu-item" disabled={!canSplit} onClick={run(onSplit)}>
        <Scissors size={13} />
        <span className="zrjd-tl-menu-label">{tt('在播放头切分', 'Split at playhead')}</span>
        <span className="zrjd-tl-menu-shortcut">{formatShortcutForDisplay('Mod+B')}</span>
      </button>
      <button type="button" role="menuitem" className="zrjd-tl-menu-item" disabled={!canSplit} onClick={run(onTrimLeft)}>
        <ArrowLeftToLine size={13} />
        <span className="zrjd-tl-menu-label">{tt('裁剪左侧至播放头', 'Trim left to playhead')}</span>
        <span className="zrjd-tl-menu-shortcut">Q</span>
      </button>
      <button type="button" role="menuitem" className="zrjd-tl-menu-item" disabled={!canSplit} onClick={run(onTrimRight)}>
        <ArrowRightToLine size={13} />
        <span className="zrjd-tl-menu-label">{tt('裁剪右侧至播放头', 'Trim right to playhead')}</span>
        <span className="zrjd-tl-menu-shortcut">W</span>
      </button>
      <button type="button" role="menuitem" className="zrjd-tl-menu-item" disabled={locked} onClick={run(onDuplicate)}>
        <Copy size={13} />
        <span className="zrjd-tl-menu-label">{tt('创建副本', 'Duplicate')}</span>
      </button>
      {['video', 'image', 'gif', 'svg', 'audio'].includes(item.kind) && (
        <button
          type="button"
          role="menuitem"
          className="zrjd-tl-menu-item"
          disabled={locked || !canReplaceClip || !onReplaceClip}
          title={
            !canReplaceClip
              ? tt('请先在素材库选中兼容类型的素材', 'Select a compatible asset in the library first')
              : undefined
          }
          onClick={onReplaceClip ? run(onReplaceClip) : undefined}
        >
          <RefreshCw size={13} />
          <span className="zrjd-tl-menu-label">{tt('替换为素材库选中素材', 'Replace with selected asset')}</span>
        </button>
      )}
      {item.kind === 'video' && (
        <button
          type="button"
          role="menuitem"
          className="zrjd-tl-menu-item"
          disabled={!canDetachAudio}
          onClick={run(onDetachAudio)}
        >
          <Volume2 size={13} />
          <span className="zrjd-tl-menu-label">{tt('分离音频', 'Detach audio')}</span>
        </button>
      )}
      <button type="button" role="menuitem" className="zrjd-tl-menu-item" disabled={locked} onClick={run(onToggleDisabled)}>
        {item.pictureDisabled ? <Eye size={13} /> : <EyeOff size={13} />}
        <span className="zrjd-tl-menu-label">
          {item.pictureDisabled ? tt('启用片段', 'Enable clip') : tt('停用片段', 'Disable clip')}
        </span>
        <span className="zrjd-tl-menu-shortcut">V</span>
      </button>

      {canSpeed && (
        <>
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            aria-expanded={showSpeed}
            onClick={() => setShowSpeed((v) => !v)}
          >
            <Gauge size={13} />
            <span className="zrjd-tl-menu-label">
              {Math.abs(rate - 1) >= 0.02
                ? tt('变速（{r}×）', 'Speed ({r}×)', { r: Number(rate.toFixed(2)) })
                : tt('变速', 'Speed')}
            </span>
            <ChevronRight
              size={13}
              style={{
                transform: showSpeed ? 'rotate(90deg)' : undefined,
                transition: 'transform 0.12s',
              }}
            />
          </button>
          {showSpeed && (
            <div className="zrjd-tl-menu-speed-row">
              {SPEED_PRESETS.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`zrjd-chip${Math.abs(rate - s) < 0.01 ? ' active' : ''}`}
                  onClick={run(() => onSetSpeed(s))}
                >
                  {s}×
                </button>
              ))}
            </div>
          )}
        </>
      )}

      <div className="zrjd-tl-menu-sep" role="separator" />

      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={locked || batchCount < 2}
        onClick={run(onGroup)}
      >
        <Users size={13} />
        <span className="zrjd-tl-menu-label">{tt('成组', 'Group')}</span>
        <span className="zrjd-tl-menu-shortcut">{formatShortcutForDisplay('Mod+G')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item"
        disabled={locked || !hasGroup}
        onClick={run(onUngroup)}
      >
        <Ungroup size={13} />
        <span className="zrjd-tl-menu-label">{tt('解组', 'Ungroup')}</span>
        <span className="zrjd-tl-menu-shortcut">{formatShortcutForDisplay('Mod+Shift+G')}</span>
      </button>

      <button type="button" role="menuitem" className="zrjd-tl-menu-item" disabled={locked} onClick={run(onPackCompound)}>
        <FolderArchive size={13} />
        <span className="zrjd-tl-menu-label">{tt('合并为复合片段', 'Merge to compound')}</span>
        <span className="zrjd-tl-menu-shortcut">{formatShortcutForDisplay('Alt+G')}</span>
      </button>

      {item.kind === 'sequence' && item.timelineId && (
        <>
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            onClick={run(() => onEnterSubdraft(item.timelineId!))}
          >
            <FolderOpen size={13} />
            <span className="zrjd-tl-menu-label">{tt('进入子草稿编辑', 'Enter subdraft')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            disabled={locked}
            onClick={run(onUnpackCompound)}
          >
            <Layers size={13} />
            <span className="zrjd-tl-menu-label">{tt('拆开复合片段', 'Unpack compound')}</span>
          </button>
        </>
      )}

      {!isOnMain && (
        <button
          type="button"
          role="menuitem"
          className="zrjd-tl-menu-item"
          disabled={locked || (!item.mainClipId && !overlappingMain)}
          onClick={run(onToggleBindMainTrack)}
        >
          {item.mainClipId ? <Link2Off size={13} /> : <Link2 size={13} />}
          <span className="zrjd-tl-menu-label">
            {item.mainClipId
              ? tt('解除主轨绑定', 'Unbind from main track')
              : tt('绑定到主轨片段', 'Bind to main track')}
          </span>
          {item.mainClipId && <Check size={13} className="zrjd-tl-menu-check" />}
        </button>
      )}

      <button type="button" role="menuitem" className="zrjd-tl-menu-item" onClick={run(onAddMarker)}>
        <Bookmark size={13} />
        <span className="zrjd-tl-menu-label">{tt('在此添加标记', 'Add marker')}</span>
        <span className="zrjd-tl-menu-shortcut">M</span>
      </button>

      <div className="zrjd-tl-menu-sep" role="separator" />

      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item is-danger"
        disabled={locked}
        onClick={run(onRippleDelete)}
      >
        <Trash2 size={13} />
        <span className="zrjd-tl-menu-label">{tt('波纹删除（合缝）', 'Ripple delete')}</span>
        <span className="zrjd-tl-menu-shortcut">Shift+Del</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="zrjd-tl-menu-item is-danger"
        disabled={locked}
        onClick={run(onDelete)}
      >
        <Trash2 size={13} />
        <span className="zrjd-tl-menu-label">
          {batchCount > 1 ? tt('删除（{n}）', 'Delete ({n})', { n: batchCount }) : tt('删除', 'Delete')}
        </span>
        <span className="zrjd-tl-menu-shortcut">Del</span>
      </button>
    </div>
  );
}
