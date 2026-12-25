import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronDown, Copy, Plus, Smartphone, Trash2 } from 'lucide-react';
import type { ProjectDoc, TimelineDoc } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { SegmentedTabsContainer } from '../ui/SegmentedTabs';
import { ModalShell } from '../ui/ModalShell';
import { formatAspectRatioText, sequenceReferencesTo } from './timelineUtils';

export interface TimelineTabsProps {
  project?: ProjectDoc;
  activeTimeline: TimelineDoc;
  timelineNavStack?: string[];
  disabled?: boolean;
  onSwitchTimeline?: (timelineId: string) => void;
  onExitSubdraft?: () => void;
  onRunTool?: (toolName: string, args: Record<string, unknown>) => Promise<void>;
  onToast?: (msg: string) => void;
}

export function TimelineTabs({
  project,
  activeTimeline,
  timelineNavStack = [],
  disabled = false,
  onSwitchTimeline,
  onExitSubdraft,
  onRunTool,
  onToast,
}: TimelineTabsProps) {
  const { tt } = useT();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const renameComposingRef = useRef(false);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!menuWrapRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [menuOpen]);

  const timelines = project
    ? Object.values(project.timelines)
        .filter((t) => !t.hidden)
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    : [activeTimeline];

  const parentId = timelineNavStack.length > 0 ? timelineNavStack[timelineNavStack.length - 1] : null;
  const parentTimeline = parentId && project ? project.timelines[parentId] : undefined;

  // Also detect any sequence referencing activeTimeline if navStack wasn't explicitly passed
  const inferredRefs = sequenceReferencesTo(project, activeTimeline.id);
  const showBreadcrumb = Boolean(parentTimeline || timelineNavStack.length > 0);

  const handleSwitch = async (tid: string) => {
    if (tid === activeTimeline.id) return;
    if (onSwitchTimeline) {
      onSwitchTimeline(tid);
    } else if (onRunTool) {
      await onRunTool('manage_timelines', { action: 'switch', timelineId: tid });
    }
  };

  const commitRename = async () => {
    const id = renamingId;
    const next = renameText.trim();
    setRenamingId(null);
    if (!id || !next || !onRunTool) return;
    await onRunTool('manage_timelines', { action: 'update', timelineId: id, name: next });
  };

  const handleCreateDraft = async () => {
    setMenuOpen(false);
    if (!onRunTool) return;
    await onRunTool('manage_timelines', {
      action: 'create',
      name: tt('草稿 {n}', 'Draft {n}', { n: timelines.length + 1 }),
      width: activeTimeline.width,
      height: activeTimeline.height,
      fps: activeTimeline.fps,
    });
  };

  const handleDuplicateDraft = async () => {
    setMenuOpen(false);
    if (!onRunTool) return;
    await onRunTool('manage_timelines', {
      action: 'duplicate',
      timelineId: activeTimeline.id,
    });
  };

  const handleVerticalCopy = async () => {
    setMenuOpen(false);
    if (!onRunTool) return;
    await onRunTool('manage_timelines', {
      action: 'duplicate',
      timelineId: activeTimeline.id,
      name: `${activeTimeline.name} (9:16)`,
      ratio: '9:16',
      width: 1080,
      height: 1920,
      fit: 'cover',
    });
  };

  const handleDeleteRequest = () => {
    setMenuOpen(false);
    if (timelines.length <= 1) {
      onToast?.(tt('工程中至少需要保留一个草稿', 'At least one draft must remain in the project'));
      return;
    }
    if (inferredRefs.length > 0) {
      onToast?.(
        tt(
          '该子草稿正被其他时间轴引用，请先删除对应复合片段',
          'This subdraft is referenced by another timeline; delete the compound clip first',
        ),
      );
      return;
    }
    setConfirmDeleteOpen(true);
  };

  const confirmDelete = async () => {
    setConfirmDeleteOpen(false);
    if (!onRunTool) return;
    await onRunTool('manage_timelines', { action: 'delete', timelineId: activeTimeline.id });
  };

  return (
    <div className="zrjd-timeline-tabs" role="tablist" aria-label={tt('草稿时间轴标签栏', 'Timeline Tabs')}>
      {showBreadcrumb && (
        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm zrjd-tl-breadcrumb-btn"
          onClick={() => {
            if (onExitSubdraft) {
              onExitSubdraft();
            } else if (parentId) {
              void handleSwitch(parentId);
            }
          }}
          title={tt('返回上层时间轴', 'Return to parent timeline')}
        >
          <ArrowLeft size={13} />
          <span>
            {tt('返回上层：{name}', 'Back to: {name}', {
              name: parentTimeline?.name ?? tt('主时间轴', 'Main'),
            })}
          </span>
        </button>
      )}

      <SegmentedTabsContainer activeKey={activeTimeline.id} className="zrjd-tl-tabs-scroll">
        {timelines.map((tl) => {
          const isActive = tl.id === activeTimeline.id;
          return (
            <div
              key={tl.id}
              role="tab"
              aria-selected={isActive}
              tabIndex={0}
              className={`zrjd-tl-tab${isActive ? ' is-active' : ''}`}
              title={tt('{name} · 单击切换 · 双击重命名', '{name} · Click to switch · Double-click to rename', {
                name: tl.name,
              })}
              onClick={() => void handleSwitch(tl.id)}
              onDoubleClick={() => {
                if (disabled || !onRunTool) return;
                setRenamingId(tl.id);
                setRenameText(tl.name);
              }}
              onKeyDown={(e) => {
                if (renamingId) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  void handleSwitch(tl.id);
                } else if (e.key === 'F2' && onRunTool && !disabled) {
                  e.preventDefault();
                  setRenamingId(tl.id);
                  setRenameText(tl.name);
                }
              }}
            >
              {renamingId === tl.id ? (
                <input
                  autoFocus
                  className="zrjd-input zrjd-input-sm zrjd-tl-tab-rename"
                  value={renameText}
                  onChange={(e) => setRenameText(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  onCompositionStart={() => {
                    renameComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    renameComposingRef.current = false;
                  }}
                  onBlur={() => void commitRename()}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || renameComposingRef.current || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void commitRename();
                    } else if (e.key === 'Escape') {
                      setRenamingId(null);
                    }
                  }}
                />
              ) : (
                <span className="zrjd-tl-tab-name">{tl.name}</span>
              )}
              <span className="zrjd-tl-tab-ratio">
                {formatAspectRatioText(tl.width, tl.height)}
              </span>
            </div>
          );
        })}
      </SegmentedTabsContainer>

      {onRunTool && (
        <div className="zrjd-tl-draft-menu-wrap" ref={menuWrapRef}>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm zrjd-tl-draft-trigger"
            disabled={disabled}
            onClick={() => setMenuOpen((v) => !v)}
            aria-expanded={menuOpen}
            title={tt('管理时间轴草稿', 'Manage drafts')}
          >
            <Plus size={12} />
            <span>{tt('草稿', 'Drafts')}</span>
            <ChevronDown size={11} />
          </button>

          {menuOpen && (
            <div className="zrjd-popover zrjd-tl-menu zrjd-tl-draft-popover" role="menu">
              <button type="button" role="menuitem" className="zrjd-tl-menu-item" onClick={() => void handleCreateDraft()}>
                <Plus size={13} />
                <span className="zrjd-tl-menu-label">{tt('新建空白草稿', 'New blank draft')}</span>
              </button>
              <button type="button" role="menuitem" className="zrjd-tl-menu-item" onClick={() => void handleDuplicateDraft()}>
                <Copy size={13} />
                <span className="zrjd-tl-menu-label">{tt('复制当前草稿', 'Duplicate draft')}</span>
              </button>
              <button type="button" role="menuitem" className="zrjd-tl-menu-item" onClick={() => void handleVerticalCopy()}>
                <Smartphone size={13} />
                <span className="zrjd-tl-menu-label">{tt('生成 9:16 竖屏副本', 'Create 9:16 vertical copy')}</span>
              </button>
              <div className="zrjd-tl-menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="zrjd-tl-menu-item is-danger"
                onClick={handleDeleteRequest}
              >
                <Trash2 size={13} />
                <span className="zrjd-tl-menu-label">{tt('删除当前草稿', 'Delete current draft')}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {confirmDeleteOpen && (
        <ModalShell
          ariaLabel={tt('删除草稿', 'Delete Draft')}
          onClose={() => setConfirmDeleteOpen(false)}
          modalClassName="zrjd-tl-confirm-modal"
        >
            <div className="zrjd-modal-header">
              <h3>{tt('删除草稿', 'Delete Draft')}</h3>
            </div>
            <div className="zrjd-modal-body">
              <p style={{ margin: 0, fontSize: 13 }}>
                {tt(
                  '确定删除草稿「{name}」吗？其中的剪辑编排将被移除，原素材文件保留（可撤销）。',
                  'Delete draft "{name}"? Original media files will not be deleted.',
                  { name: activeTimeline.name },
                )}
              </p>
            </div>
            <div className="zrjd-modal-footer">
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                onClick={() => setConfirmDeleteOpen(false)}
              >
                {tt('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
                onClick={() => void confirmDelete()}
              >
                {tt('确认删除', 'Delete')}
              </button>
            </div>
        </ModalShell>
      )}
    </div>
  );
}
