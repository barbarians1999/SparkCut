import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpCircle,
  Bot,
  Cpu,
  Download,
  History,
  Keyboard,
  Mic,
  Pencil,
  Redo2,
  RefreshCw,
  ScanLine,
  Settings,
  ShieldAlert,
  Undo2,
  Zap,
} from 'lucide-react';
import type { RenderTelemetry } from '../../core/contracts';
import type { ProjectDoc, TimelineDoc } from '../../core/types';
import type { HwPolicy } from '../../platform/types';
import { useT } from '../i18n/locale';
import { formatShortcutForDisplay, useShortcuts, type ShortcutPreset } from '../shortcuts';
import type { ProjectLockStatus, ReleaseUpdateInfo } from '../types';
import { formatAspectLabel } from '../utils/format';
import { SkinPicker } from './SkinPicker';
import { PillSelect } from './ui/PillSelect';

function formatFrameTimeLabel(frameMs?: number | null): string {
  if (typeof frameMs !== 'number' || !Number.isFinite(frameMs) || frameMs < 0) {
    return '--.- ms';
  }
  if (frameMs >= 1000) {
    return `${Math.min(frameMs / 1000, 99.9).toFixed(1)} s`;
  }
  return `${frameMs.toFixed(1)} ms`;
}

interface StaleSessionEntry {
  sessionId: string;
  projectId?: string;
  owner?: string;
  pid?: number;
}

interface TopBarProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  telemetry: RenderTelemetry | null;
  hwPolicy: HwPolicy | null;
  lockStatus: ProjectLockStatus;
  platform: string;
  saveState?: 'saved' | 'saving' | 'error';
  refreshing?: boolean;
  onRetrySave?: () => void;
  onRefreshProject?: () => Promise<void> | void;
  onBackToDashboard: () => void;
  onSwitchTimeline: (timelineId: string) => void;
  onUndo: () => void;
  onRedo: () => void;
  onRecoverLock: () => void;
  onOpenExport: () => void;
  onOpenShortcuts?: () => void;
  onOpenVersionHistory?: () => void;
  onOpenMcpGuide?: () => void;
  onOpenSettings?: () => void;
  onOpenUpdates?: () => void;
  availableUpdate?: ReleaseUpdateInfo | null;
  canUndo?: boolean;
  canRedo?: boolean;
  onRenameProject?: (name: string) => Promise<void> | void;
  onOpenTranscriptWorkspace?: () => void;
  onOpenSceneDetect?: () => void;
  isMaximized?: boolean;
  onWindowControl: (action: 'minimize' | 'maximize' | 'close') => void;
}

export function TopBar({
  project,
  timeline,
  telemetry,
  hwPolicy,
  lockStatus,
  platform,
  saveState = 'saved',
  refreshing = false,
  onRetrySave,
  onRefreshProject,
  onBackToDashboard,
  onSwitchTimeline,
  onUndo,
  onRedo,
  onRecoverLock,
  onOpenExport,
  onOpenShortcuts,
  onOpenVersionHistory,
  onOpenMcpGuide,
  onOpenSettings,
  onOpenUpdates,
  availableUpdate = null,
  canUndo = true,
  canRedo = true,
  onRenameProject,
  onOpenTranscriptWorkspace,
  onOpenSceneDetect,
  isMaximized = false,
  onWindowControl,
}: TopBarProps) {
  const { tt } = useT();
  const { preset, keymap, setPreset } = useShortcuts();
  const isMacPlatform = platform === 'darwin';
  const undoKeyLabel = formatShortcutForDisplay(keymap.undo, isMacPlatform);
  const redoKeyLabel = formatShortcutForDisplay(keymap.redo, isMacPlatform);
  const versionKeyLabel = formatShortcutForDisplay(keymap.saveVersion, isMacPlatform);
  const [staleSessions, setStaleSessions] = useState<StaleSessionEntry[]>([]);
  const [releasingStale, setReleasingStale] = useState(false);
  const [renamingProject, setRenamingProject] = useState(false);
  const [renameDraft, setRenameDraft] = useState(project.name);
  const renameComposingRef = useRef(false);

  useEffect(() => {
    if (!renamingProject) setRenameDraft(project.name);
  }, [project.name, renamingProject]);

  const commitTopBarRename = async () => {
    const trimmed = renameDraft.trim();
    setRenamingProject(false);
    if (!trimmed || trimmed === project.name || !onRenameProject) return;
    await onRenameProject(trimmed);
  };

  const refreshStaleSessions = useCallback(async () => {
    const api = window.zrjdApi as Record<string, any> | undefined;
    if (typeof api?.listStaleEditSessions !== 'function') {
      setStaleSessions([]);
      return;
    }
    try {
      const list = (await api.listStaleEditSessions(project.id)) as unknown;
      if (Array.isArray(list)) {
        setStaleSessions(list as StaleSessionEntry[]);
      } else {
        setStaleSessions([]);
      }
    } catch {
      // ignore polling error
    }
  }, [project.id]);

  useEffect(() => {
    void refreshStaleSessions();
    const timer = window.setInterval(() => {
      void refreshStaleSessions();
    }, 12_000);
    const api = window.zrjdApi as Record<string, any> | undefined;
    const unsub =
      typeof api?.onProjectCommitted === 'function'
        ? api.onProjectCommitted(() => {
            void refreshStaleSessions();
          })
        : undefined;
    return () => {
      window.clearInterval(timer);
      if (typeof unsub === 'function') unsub();
    };
  }, [refreshStaleSessions]);

  const handleForceReleaseStale = useCallback(async () => {
    if (releasingStale) return;
    const api = window.zrjdApi as Record<string, any> | undefined;
    setReleasingStale(true);
    try {
      if (typeof api?.forceReleaseStaleSessions === 'function') {
        await api.forceReleaseStaleSessions(project.id);
      } else {
        onRecoverLock();
      }
      await refreshStaleSessions();
    } finally {
      setReleasingStale(false);
    }
  }, [releasingStale, project.id, onRecoverLock, refreshStaleSessions]);

  const externalLock =
    lockStatus.locked && lockStatus.lock && lockStatus.lock.owner !== 'ui';
  const timelines = Object.values(project.timelines)
    .filter((t) => !t.hidden)
    .sort((a, b) => a.order - b.order);
  const isGpu = telemetry?.backend !== 'cpu-fallback';
  const hasHwEncode = Boolean(hwPolicy && !hwPolicy.hwEncodeH264.startsWith('lib'));

  return (
    <header className="zrjd-topbar zrjd-row-40">
      <div className="zrjd-topbar-left">
        <button
          type="button"
          className="zrjd-icon-btn"
          onClick={onBackToDashboard}
          title={tt('返回工程列表', 'Back to Projects')}
          aria-label={tt('返回工程列表', 'Back to Projects')}
        >
          <ArrowLeft size={16} />
        </button>

        <div className="zrjd-topbar-project">
          {renamingProject ? (
            <input
              type="text"
              className="zrjd-input zrjd-input-sm"
              style={{ width: 170, fontWeight: 600 }}
              value={renameDraft}
              autoFocus
              onChange={(e) => setRenameDraft(e.target.value)}
              onCompositionStart={() => {
                renameComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                renameComposingRef.current = false;
              }}
              onBlur={() => void commitTopBarRename()}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || renameComposingRef.current || e.keyCode === 229) {
                  return;
                }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void commitTopBarRename();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenamingProject(false);
                }
              }}
            />
          ) : (
            <>
              <span
                className="zrjd-topbar-title"
                title={
                  onRenameProject && !externalLock
                    ? `${project.name}（${tt('双击重命名', 'Double-click to rename')}）`
                    : project.name
                }
                onDoubleClick={() => {
                  if (!onRenameProject || externalLock) return;
                  setRenameDraft(project.name);
                  setRenamingProject(true);
                }}
              >
                {project.name}
              </span>
              {onRenameProject && !externalLock && (
                <button
                  type="button"
                  className="zrjd-icon-btn"
                  style={{ width: 24, height: 24, padding: 0 }}
                  onClick={() => {
                    setRenameDraft(project.name);
                    setRenamingProject(true);
                  }}
                  title={tt('重命名作品', 'Rename Project')}
                  aria-label={tt('重命名作品', 'Rename Project')}
                >
                  <Pencil size={12} />
                </button>
              )}
            </>
          )}
          <span className="zrjd-badge zrjd-topbar-meta" style={{ whiteSpace: 'nowrap' }}>
            {formatAspectLabel(timeline.width, timeline.height)} · {timeline.fps}{' '}
            {tt('帧/秒', 'fps')}
          </span>
        </div>

        {timelines.length > 1 && (
          <PillSelect
            size="sm"
            aria-label={tt('切换时间轴草稿', 'Switch Timeline')}
            value={timeline.id}
            onChange={(val) => onSwitchTimeline(val)}
            options={timelines.map((tl) => ({
              value: tl.id,
              label: tl.name,
            }))}
          />
        )}

        <div className="zrjd-topbar-divider" />

        <div
          className="zrjd-btn-group"
          role="group"
          aria-label={tt('撤销与重做', 'Undo and Redo')}
        >
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={onUndo}
            disabled={Boolean(externalLock) || !canUndo}
            title={tt('撤销 ({key})', 'Undo ({key})', { key: undoKeyLabel })}
            aria-label={tt('撤销', 'Undo')}
          >
            <Undo2 size={15} />
          </button>
          <span className="zrjd-btn-group-divider" aria-hidden="true" />
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={onRedo}
            disabled={Boolean(externalLock) || !canRedo}
            title={tt('重做 ({key})', 'Redo ({key})', { key: redoKeyLabel })}
            aria-label={tt('重做', 'Redo')}
          >
            <Redo2 size={15} />
          </button>
        </div>

        {onRefreshProject && (
          <button
            type="button"
            className="zrjd-icon-btn"
            data-refresh-project="true"
            disabled={refreshing}
            onClick={() => {
              void refreshStaleSessions();
              void onRefreshProject();
            }}
            title={tt('刷新当前工程（同步外部 AI 修改）', 'Refresh project (sync external AI edits)')}
            aria-label={tt('刷新工程', 'Refresh Project')}
          >
            <RefreshCw size={15} className={refreshing ? 'zrjd-icon-spin' : undefined} />
          </button>
        )}
      </div>

      <div className="zrjd-topbar-center">
        {staleSessions.length > 0 && (
          <div className="zrjd-agent-banner" data-stale-session-count={staleSessions.length}>
            <ShieldAlert size={13} />
            <span>
              {tt('挂起会话 ({n})', 'Stale Sessions ({n})', { n: staleSessions.length })}
            </span>
            <button
              type="button"
              className="zrjd-banner-btn"
              data-force-release-stale="true"
              disabled={releasingStale}
              onClick={() => void handleForceReleaseStale()}
            >
              {releasingStale
                ? tt('释放中…', 'Releasing…')
                : tt('强制释放挂起会话', 'Force Release Stale Sessions')}
            </button>
          </div>
        )}
        {externalLock ? (
          <div className="zrjd-agent-banner">
            <Bot size={14} />
            <span>
              {tt(
                '外部助手正在编辑此工程（已切换为只读保护）',
                'External assistant is editing (read-only protection)',
              )}
            </span>
            {!lockStatus.alive && (
              <button type="button" className="zrjd-banner-btn" onClick={onRecoverLock}>
                <ShieldAlert size={12} />
                {tt('解除旧锁定', 'Clear Stale Lock')}
              </button>
            )}
          </div>
        ) : saveState === 'saving' ? (
          <span className="zrjd-rev-label" data-save-state="saving" style={{ whiteSpace: 'nowrap' }}>
            ◌ {tt('保存中…', 'Saving…')}
          </span>
        ) : saveState === 'error' ? (
          <button
            type="button"
            className="zrjd-banner-btn"
            data-save-state="error"
            onClick={onRetrySave}
            style={{
              color: 'var(--danger)',
              borderColor: 'color-mix(in srgb, var(--danger) 45%, transparent)',
              whiteSpace: 'nowrap',
            }}
          >
            ● {tt('保存失败，点击重试', 'Save failed — click to retry')}
          </button>
        ) : (
          <span
            className="zrjd-rev-label"
            data-save-state="saved"
            title={tt('已自动保存到本机（第 {rev} 次保存）', 'Auto-saved locally (Save #{rev})', {
              rev: project.revision,
            })}
            style={{ whiteSpace: 'nowrap' }}
          >
            <span style={{ color: 'var(--success)', marginRight: 4 }}>●</span>
            {tt('已保存', 'Saved')}
          </span>
        )}
      </div>

      <div className="zrjd-topbar-right">
        <div
          className={`zrjd-status-pill ${isGpu ? 'gpu' : 'cpu'}`}
          title={
            telemetry?.fallbackReason
              ? tt('当前使用兼容模式：{reason}', 'Compatibility mode: {reason}', {
                  reason: telemetry.fallbackReason,
                })
              : tt(
                  '显卡渲染加速已就绪，预览画面与成片完全一致',
                  'GPU acceleration ready — preview matches export',
                )
          }
        >
          {isGpu ? <Zap size={12} /> : <Cpu size={12} />}
          <span>{isGpu ? tt('显卡加速就绪', 'GPU Ready') : tt('处理器兼容模式', 'Compatibility Mode')}</span>
          <span className="zrjd-status-ms">{formatFrameTimeLabel(telemetry?.frameMs)}</span>
        </div>

        {hwPolicy && (
          <span
            className="zrjd-pill zrjd-pill-hw"
            title={
              hasHwEncode
                ? tt('硬件加速编码器：{codec}', 'Hardware encoder: {codec}', {
                    codec: hwPolicy.hwEncodeH264,
                  })
                : tt('当前使用处理器进行视频编码', 'Software video encoding active')
            }
          >
            {hasHwEncode ? tt('硬件加速已开启', 'Hardware Accel') : tt('标准编码', 'Standard Encoder')}
          </span>
        )}

        <div
          className="zrjd-topbar-pill-group"
          role="group"
          aria-label={tt('快捷键方案', 'Shortcut Preset')}
        >
          <PillSelect
            size="sm"
            aria-label={tt('切换快捷键方案', 'Switch shortcut preset')}
            value={preset}
            onChange={(val) => {
              const next = val as ShortcutPreset;
              setPreset(next);
              void window.zrjdApi?.updateAppSettings?.({ shortcutPreset: next }).catch(() => {});
              if (next === 'custom') {
                onOpenShortcuts?.();
              }
            }}
            style={{
              width: 'auto',
              height: 34,
              border: 'none',
              background: 'transparent',
              padding: '0 8px 0 10px',
              fontSize: 12,
            }}
            options={[
              { value: 'jianying', label: tt('剪映快捷键', 'Jianying Keys') },
              { value: 'premiere', label: tt('PR 快捷键', 'Premiere Keys') },
              { value: 'custom', label: tt('自定义…', 'Custom…') },
            ]}
          />
          {onOpenShortcuts && (
            <>
              <span className="zrjd-btn-group-divider" aria-hidden="true" />
              <button
                type="button"
                className="zrjd-icon-btn"
                onClick={onOpenShortcuts}
                title={tt('设置与自定义快捷键', 'Customize keyboard shortcuts')}
                aria-label={tt('快捷键设置', 'Keyboard Shortcuts')}
              >
                <Keyboard size={15} />
              </button>
            </>
          )}
        </div>

        <SkinPicker size="md" />

        {(onOpenTranscriptWorkspace || onOpenSceneDetect) && (
          <div
            className="zrjd-topbar-pill-group"
            role="group"
            aria-label={tt('智能剪辑工具', 'Smart Edit Tools')}
          >
            {onOpenTranscriptWorkspace && (
              <button
                type="button"
                className="zrjd-icon-btn zrjd-topbar-btn"
                onClick={onOpenTranscriptWorkspace}
                title={tt('本地语音转文字 / 删词剪辑 / 静音清理', 'Voice to Text / Text Cut / Silence Trim')}
                aria-label={tt('文稿工作台', 'Transcript Workspace')}
              >
                <Mic size={15} />
              </button>
            )}
            {onOpenTranscriptWorkspace && onOpenSceneDetect && (
              <span className="zrjd-btn-group-divider" aria-hidden="true" />
            )}
            {onOpenSceneDetect && (
              <button
                type="button"
                className="zrjd-icon-btn zrjd-topbar-btn"
                onClick={onOpenSceneDetect}
                title={tt('镜头切分检测', 'Scene Cut Detection')}
                aria-label={tt('镜头切分检测', 'Scene Cut Detection')}
              >
                <ScanLine size={15} />
              </button>
            )}
          </div>
        )}

        {onOpenVersionHistory && (
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={onOpenVersionHistory}
            title={tt('版本历史快照 ({key})', 'Version History ({key})', { key: versionKeyLabel })}
            aria-label={tt('版本历史', 'Version History')}
          >
            <History size={15} />
          </button>
        )}

        {onOpenMcpGuide && (
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={onOpenMcpGuide}
            title={tt('智能助手连接 (MCP / CLI)', 'Smart Assistant Connection')}
            aria-label={tt('智能助手连接', 'Assistant Connection')}
          >
            <Bot size={15} />
          </button>
        )}

        {availableUpdate?.ok && availableUpdate.hasUpdate && onOpenUpdates && (
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm zrjd-update-pill"
            onClick={onOpenUpdates}
            title={tt('发现新版本 v{ver}，点击查看更新', 'New version v{ver} available', {
              ver: availableUpdate.latestVersion,
            })}
          >
            <ArrowUpCircle size={13} />
            {tt('新版本 v{ver}', 'v{ver}', { ver: availableUpdate.latestVersion })}
          </button>
        )}

        {onOpenSettings && (
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={onOpenSettings}
            title={tt('偏好设置', 'Settings')}
            aria-label={tt('设置', 'Settings')}
          >
            <Settings size={15} />
          </button>
        )}

        <button
          type="button"
          className="zrjd-btn zrjd-btn-primary zrjd-btn-md zrjd-topbar-export"
          onClick={onOpenExport}
        >
          <Download size={14} />
          {tt('导出视频', 'Export')}
        </button>

        {platform === 'win32' && (
          <div className="zrjd-win-controls">
            <button
              type="button"
              className="zrjd-win-btn"
              onClick={() => onWindowControl('minimize')}
              title={tt('最小化', 'Minimize')}
              aria-label={tt('最小化', 'Minimize')}
            >
              ─
            </button>
            <button
              type="button"
              className="zrjd-win-btn"
              onClick={() => onWindowControl('maximize')}
              title={isMaximized ? tt('还原', 'Restore') : tt('最大化', 'Maximize')}
              aria-label={isMaximized ? tt('还原', 'Restore') : tt('最大化', 'Maximize')}
            >
              {isMaximized ? '❐' : '□'}
            </button>
            <button
              type="button"
              className="zrjd-win-btn zrjd-win-close"
              onClick={() => onWindowControl('close')}
              title={tt('关闭', 'Close')}
              aria-label={tt('关闭', 'Close')}
            >
              ✕
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
