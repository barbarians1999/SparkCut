import { useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  Bot,
  Copy,
  Film,
  FolderOpen,
  Globe,
  Package,
  PackageOpen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { ASPECT_PRESETS } from '../../core/catalogs';
import type { ProjectSummary } from '../../core/projectStore';
import type { HwPolicy } from '../../platform/types';
import { useT } from '../i18n/locale';
import type { ReleaseUpdateInfo, RuntimeConfig } from '../types';
import { SegmentedTabsContainer, SlideTabPanel } from './ui/SegmentedTabs';
import { ModalShell } from './ui/ModalShell';

interface ProjectDashboardProps {
  projects: ProjectSummary[];
  deletedProjects: ProjectSummary[];
  hwPolicy: HwPolicy | null;
  runtimeConfig: RuntimeConfig | null;
  loading: boolean;
  refreshing?: boolean;
  availableUpdate?: ReleaseUpdateInfo | null;
  onRefreshProjects?: () => Promise<void> | void;
  onOpenProject: (projectId: string) => void;
  onCreateProject: (opts: { name: string; width: number; height: number; fps: number }) => Promise<void>;
  onDuplicateProject: (projectId: string) => Promise<void>;
  onExportProjectPackage?: (projectId: string) => Promise<void>;
  onImportProjectPackage?: () => Promise<void>;
  importingPackage?: boolean;
  importPackageProgress?: number | null;
  exportingPackageId?: string | null;
  onDeleteProject: (projectId: string, permanent: boolean) => Promise<void>;
  onRestoreProject: (projectId: string) => Promise<void>;
  onRenameProject?: (projectId: string, name: string) => Promise<void>;
  onOpenMcpGuide?: () => void;
  onOpenSettings?: () => void;
  onOpenUpdates?: () => void;
  isMaximized?: boolean;
  onWindowControl: (action: 'minimize' | 'maximize' | 'close') => void;
}

export function ProjectDashboard({
  projects,
  deletedProjects,
  hwPolicy,
  runtimeConfig,
  loading,
  refreshing = false,
  availableUpdate = null,
  onRefreshProjects,
  onOpenProject,
  onCreateProject,
  onDuplicateProject,
  onExportProjectPackage,
  onImportProjectPackage,
  importingPackage = false,
  importPackageProgress = null,
  exportingPackageId = null,
  onDeleteProject,
  onRestoreProject,
  onRenameProject,
  onOpenMcpGuide,
  onOpenSettings,
  onOpenUpdates,
  isMaximized = false,
  onWindowControl,
}: ProjectDashboardProps) {
  const { locale, setLocale, tt } = useT();
  const [showCreate, setShowCreate] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [newName, setNewName] = useState('');
  const [aspectLabel, setAspectLabel] = useState('16:9');
  const [fps, setFps] = useState(30);
  const [creating, setCreating] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{
    project: ProjectSummary;
    permanent: boolean;
  } | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const renameComposingRef = useRef(false);

  const commitCardRename = async (proj: ProjectSummary) => {
    const trimmed = renameDraft.trim();
    setRenamingId(null);
    if (!trimmed || trimmed === proj.name || !onRenameProject) return;
    await onRenameProject(proj.id, trimmed);
  };

  const defaultProjectName = tt('未命名视频作品', 'Untitled Video');

  const handleCreate = async () => {
    const preset = ASPECT_PRESETS.find((p) => p.label === aspectLabel) ?? ASPECT_PRESETS[0]!;
    setCreating(true);
    try {
      await onCreateProject({
        name: newName.trim() || defaultProjectName,
        width: preset.width,
        height: preset.height,
        fps,
      });
      setNewName('');
      setShowCreate(false);
    } finally {
      setCreating(false);
    }
  };

  const formatAspectPresetLabel = (label: string, width: number, height: number): string => {
    switch (label) {
      case '16:9':
        return tt(`16:9 横屏 (${width}×${height})`, `16:9 Landscape (${width}×${height})`);
      case '9:16':
        return tt(`9:16 竖屏 (${width}×${height})`, `9:16 Portrait (${width}×${height})`);
      case '1:1':
        return tt(`1:1 方形 (${width}×${height})`, `1:1 Square (${width}×${height})`);
      case '4:3':
        return tt(`4:3 经典 (${width}×${height})`, `4:3 Classic (${width}×${height})`);
      case '3:4':
        return tt(`3:4 竖版 (${width}×${height})`, `3:4 Vertical (${width}×${height})`);
      default:
        return `${label} (${width}×${height})`;
    }
  };

  const hasHwAcceleration = hwPolicy
    ? hwPolicy.hwEncodeH264 !== 'libx264' || hwPolicy.hwDecode.some((m) => m !== 'none')
    : false;

  const displayed = showTrash ? deletedProjects : projects;

  return (
    <div className={`zrjd-dashboard zrjd-platform-${runtimeConfig?.platform ?? 'win32'}`}>
      <header className="zrjd-dash-header">
        <div className="zrjd-dash-brand">
          <div className="zrjd-logo-mark">
            <svg width="34" height="34" viewBox="0 0 512 512" aria-hidden="true">
              <defs>
                <linearGradient id="sparkcut-dash-bg" x1="64" y1="32" x2="448" y2="480" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#222733" />
                  <stop offset="100%" stopColor="#0B0D11" />
                </linearGradient>
                <linearGradient id="sparkcut-dash-blade" x1="250" y1="120" x2="360" y2="390" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#FF5442" />
                  <stop offset="100%" stopColor="#C91D13" />
                </linearGradient>
              </defs>
              <rect x="32" y="32" width="448" height="448" rx="104" fill="url(#sparkcut-dash-bg)" />
              <rect x="34" y="34" width="444" height="444" rx="102" fill="none" stroke="#FFFFFF" strokeOpacity="0.14" strokeWidth="4" />
              <path d="M96 154h184l-26 48H144v108h86l-26 48H96z" fill="#F4F6FA" />
              <path d="M366 154h50v204H264l26-48h78V202h-28z" fill="#F4F6FA" />
              <path d="M294 114l56 14-88 270-56-14z" fill="url(#sparkcut-dash-blade)" />
              <path d="M342 224l46 32-46 32z" fill="#FF5442" />
            </svg>
          </div>
          <div>
            <div className="zrjd-brand-title">{tt('星火剪', 'SparkCut')}</div>
          </div>
        </div>

        <div className="zrjd-dash-meta">
          {hwPolicy && (
            <span
              className="zrjd-pill zrjd-pill-hw"
              title={
                hasHwAcceleration
                  ? tt(
                      '视频播放与成片导出将自动调用显卡加速，剪辑更流畅',
                      'Hardware acceleration is active for smoother playback and faster export',
                    )
                  : tt(
                      '当前使用处理器兼容模式运行，稳定性优先',
                      'Running in compatibility mode for maximum stability',
                    )
              }
            >
              {hasHwAcceleration
                ? tt('硬件加速已就绪', 'Hardware Acceleration Ready')
                : tt('处理器兼容模式', 'Compatibility Mode')}
            </span>
          )}
          {runtimeConfig?.mcpEndpoint && (
            <span
              className="zrjd-pill zrjd-pill-mcp"
              title={tt(
                '外部智能助手可通过本地安全通道协助剪辑',
                'External assistants can collaborate via the local workspace bridge',
              )}
            >
              {tt('智能助手连接已就绪', 'Assistant Bridge Ready')}
            </span>
          )}
          {onOpenMcpGuide && (
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              onClick={onOpenMcpGuide}
              title={tt('配置外部 AI 助手连接 (MCP / CLI)', 'Configure External AI Assistants')}
            >
              <Bot size={13} />
              {tt('智能助手', 'Assistant')}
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
              className="zrjd-btn zrjd-btn-sm"
              onClick={onOpenSettings}
              title={tt('软件偏好与缓存设置', 'Settings & Cache Preferences')}
            >
              <Settings size={13} />
              {tt('设置', 'Settings')}
            </button>
          )}
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            onClick={() => setLocale(locale === 'zh' ? 'en' : 'zh')}
            title={tt('切换界面语言 (中文 / English)', 'Switch Interface Language (中文 / English)')}
          >
            <Globe size={13} />
            {locale === 'zh' ? 'English' : '中文'}
          </button>
          {runtimeConfig?.platform === 'win32' && (
            <div className="zrjd-win-controls">
              <button
                className="zrjd-win-btn"
                onClick={() => onWindowControl('minimize')}
                title={tt('最小化', 'Minimize')}
              >
                ─
              </button>
              <button
                className="zrjd-win-btn"
                onClick={() => onWindowControl('maximize')}
                title={isMaximized ? tt('还原', 'Restore') : tt('最大化', 'Maximize')}
                aria-label={isMaximized ? tt('还原', 'Restore') : tt('最大化', 'Maximize')}
              >
                {isMaximized ? '❐' : '□'}
              </button>
              <button
                className="zrjd-win-btn zrjd-win-close"
                onClick={() => onWindowControl('close')}
                title={tt('关闭', 'Close')}
              >
                ✕
              </button>
            </div>
          )}
        </div>
      </header>

      <main className="zrjd-dash-body">
        <div className="zrjd-dash-toolbar">
          <SegmentedTabsContainer activeKey={showTrash ? 'trash' : 'all'} className="zrjd-dash-tabs">
            <button
              className={`zrjd-tab-btn ${!showTrash ? 'active' : ''}`}
              onClick={() => setShowTrash(false)}
            >
              {tt('全部作品 ({count})', 'All Projects ({count})', { count: projects.length })}
            </button>
            <button
              className={`zrjd-tab-btn ${showTrash ? 'active' : ''}`}
              onClick={() => setShowTrash(true)}
            >
              {tt('回收站 ({count})', 'Trash ({count})', { count: deletedProjects.length })}
            </button>
          </SegmentedTabsContainer>
          <div className="zrjd-dash-actions">
            {onRefreshProjects && (
              <button
                type="button"
                className="zrjd-btn zrjd-btn-capsule"
                data-refresh-projects="true"
                disabled={refreshing}
                onClick={() => void onRefreshProjects()}
                title={tt('刷新工程列表（同步外部 AI 修改）', 'Refresh projects (sync external AI edits)')}
                aria-label={tt('刷新工程列表', 'Refresh Projects')}
              >
                <RefreshCw size={15} className={refreshing ? 'zrjd-icon-spin' : undefined} />
                {tt('刷新', 'Refresh')}
              </button>
            )}
            {onImportProjectPackage && (
              <button
                type="button"
                className="zrjd-btn zrjd-btn-capsule"
                data-import-package="true"
                disabled={importingPackage}
                onClick={() => void onImportProjectPackage()}
                title={tt('导入星火剪完整工程包 (.sparkcut)', 'Import SparkCut project package (.sparkcut)')}
              >
                <PackageOpen size={15} />
                {importingPackage
                  ? importPackageProgress !== null
                    ? tt('导入中 {p}%', 'Importing {p}%', { p: importPackageProgress })
                    : tt('导入中…', 'Importing…')
                  : tt('导入工程包', 'Import Package')}
              </button>
            )}
            <button
              className="zrjd-btn zrjd-btn-primary zrjd-btn-capsule"
              onClick={() => setShowCreate(true)}
            >
              <Plus size={16} />
              {tt('新建作品', 'New Project')}
            </button>
          </div>
        </div>

        <SlideTabPanel tabKey={showTrash ? 'trash' : 'all'} tabOrder={['all', 'trash']}>
        {loading ? (
          <div className="zrjd-dash-empty">
            {tt('正在加载本地作品列表...', 'Loading local projects...')}
          </div>
        ) : displayed.length === 0 ? (
          <div className="zrjd-dash-empty">
            <Sparkles size={28} />
            <div>
              {showTrash
                ? tt('回收站暂无作品', 'Trash is empty')
                : tt(
                    '还没有作品，点击右上角“新建作品”开始创作',
                    'No projects yet. Click "New Project" above to start creating.',
                  )}
            </div>
          </div>
        ) : (
          <div className="zrjd-project-grid">
            {displayed.map((p) => (
              <div key={p.id} className="zrjd-project-card">
                <div className="zrjd-project-card-top" onClick={() => !showTrash && onOpenProject(p.id)}>
                  <div className="zrjd-project-thumb">
                    <Film size={24} />
                    <span className="zrjd-project-res">
                      {tt('第 {rev} 次保存', 'Saved {rev}×', { rev: p.revision })}
                    </span>
                  </div>
                  <div className="zrjd-project-info">
                    {renamingId === p.id ? (
                      <input
                        type="text"
                        className="zrjd-input zrjd-input-sm"
                        style={{ width: '100%', fontWeight: 600 }}
                        value={renameDraft}
                        autoFocus
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onCompositionStart={() => {
                          renameComposingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          renameComposingRef.current = false;
                        }}
                        onBlur={() => void commitCardRename(p)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || renameComposingRef.current || e.keyCode === 229) {
                            return;
                          }
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void commitCardRename(p);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            setRenamingId(null);
                          }
                        }}
                      />
                    ) : (
                      <div className="zrjd-project-name" title={p.name}>
                        {p.name}
                      </div>
                    )}
                    <div className="zrjd-project-meta">
                      <span>
                        {tt('{count} 条时间线', '{count} timelines', { count: p.timelineCount })}
                      </span>
                      <span>
                        {tt('{count} 个素材', '{count} assets', { count: p.mediaCount })}
                      </span>
                    </div>
                    <div className="zrjd-project-time">
                      {tt('更新于 {time}', 'Updated {time}', {
                        time: new Date(p.updatedAt).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN'),
                      })}
                    </div>
                  </div>
                </div>
                <div className="zrjd-project-actions">
                  {!showTrash ? (
                    <>
                      <button
                        className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
                        onClick={() => onOpenProject(p.id)}
                      >
                        <FolderOpen size={13} />
                        {tt('打开', 'Open')}
                      </button>
                      <button
                        className="zrjd-btn zrjd-btn-sm"
                        onClick={() => void onDuplicateProject(p.id)}
                        title={tt('复制作品', 'Duplicate Project')}
                      >
                        <Copy size={13} />
                      </button>
                      {onExportProjectPackage && (
                        <button
                          type="button"
                          className="zrjd-btn zrjd-btn-sm"
                          disabled={exportingPackageId === p.id}
                          onClick={() => void onExportProjectPackage(p.id)}
                          title={tt('导出完整工程包 (.sparkcut)', 'Export Full Project Package (.sparkcut)')}
                          aria-label={tt('导出完整工程包', 'Export Full Project Package')}
                        >
                          <Package size={13} />
                        </button>
                      )}
                      {onRenameProject && (
                        <button
                          type="button"
                          className="zrjd-btn zrjd-btn-sm"
                          onClick={() => {
                            setRenamingId(p.id);
                            setRenameDraft(p.name);
                          }}
                          title={tt('重命名作品', 'Rename Project')}
                          aria-label={tt('重命名作品', 'Rename Project')}
                        >
                          <Pencil size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
                        onClick={() => setPendingDelete({ project: p, permanent: false })}
                        title={tt('移入回收站', 'Move to Trash')}
                        aria-label={tt('移入回收站', 'Move to Trash')}
                      >
                        <Trash2 size={13} />
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
                        onClick={() => void onRestoreProject(p.id)}
                      >
                        <RotateCcw size={13} />
                        {tt('恢复', 'Restore')}
                      </button>
                      <button
                        type="button"
                        className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
                        onClick={() => setPendingDelete({ project: p, permanent: true })}
                      >
                        <Trash2 size={13} />
                        {tt('彻底删除', 'Delete Permanently')}
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        </SlideTabPanel>
      </main>

      {showCreate && (
        <ModalShell
          ariaLabel={tt('新建视频作品', 'New Video Project')}
          onClose={() => setShowCreate(false)}
          closeOnBackdrop={!creating}
          escapeDisabled={creating}
        >
            <div className="zrjd-modal-header">
              <h3>{tt('新建视频作品', 'New Video Project')}</h3>
              <button
                className="zrjd-icon-btn"
                onClick={() => setShowCreate(false)}
                title={tt('关闭', 'Close')}
              >
                ✕
              </button>
            </div>
            <div className="zrjd-modal-body">
              <label className="zrjd-field">
                <span>{tt('作品名称', 'Project Name')}</span>
                <input
                  type="text"
                  className="zrjd-input"
                  style={{ height: 38, padding: '0 14px', fontSize: 13 }}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter' && !creating) {
                      e.preventDefault();
                      void handleCreate();
                    }
                  }}
                  placeholder={defaultProjectName}
                  autoFocus
                />
              </label>

              <div className="zrjd-field">
                <span>{tt('画幅比例', 'Aspect Ratio')}</span>
                <div className="zrjd-chip-group">
                  {ASPECT_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      className={`zrjd-chip ${aspectLabel === preset.label ? 'active' : ''}`}
                      onClick={() => setAspectLabel(preset.label)}
                    >
                      {formatAspectPresetLabel(preset.label, preset.width, preset.height)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="zrjd-field">
                <span>{tt('画面流畅度（每秒帧数）', 'Frame Rate (FPS)')}</span>
                <div className="zrjd-chip-group">
                  {[24, 25, 30, 60].map((val) => (
                    <button
                      key={val}
                      type="button"
                      className={`zrjd-chip ${fps === val ? 'active' : ''}`}
                      onClick={() => setFps(val)}
                    >
                      {val} {tt('帧/秒', 'fps')}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="zrjd-modal-footer">
              <button className="zrjd-btn" onClick={() => setShowCreate(false)}>
                {tt('取消', 'Cancel')}
              </button>
              <button
                className="zrjd-btn zrjd-btn-primary"
                onClick={() => void handleCreate()}
                disabled={creating}
              >
                {creating ? tt('创建中...', 'Creating...') : tt('创建并打开', 'Create & Open')}
              </button>
            </div>
        </ModalShell>
      )}

      {pendingDelete && (
        <ModalShell
          role="alertdialog"
          ariaLabel={
            pendingDelete.permanent
              ? tt('确认彻底删除作品', 'Confirm Permanent Deletion')
              : tt('确认移入回收站', 'Move Project to Trash')
          }
          ariaLabelledBy="zrjd-delete-confirm-title"
          ariaDescribedBy="zrjd-delete-confirm-desc"
          onClose={() => setPendingDelete(null)}
          closeOnBackdrop={!deletingProject}
          escapeDisabled={deletingProject}
          modalClassName="zrjd-delete-confirm-modal"
          modalDataProps={{ 'data-delete-confirm-modal': 'true' }}
        >
            <div className="zrjd-modal-header">
              <div className="zrjd-delete-confirm-title-row">
                <AlertTriangle size={18} className="zrjd-delete-confirm-icon" aria-hidden="true" />
                <h3 id="zrjd-delete-confirm-title">
                  {pendingDelete.permanent
                    ? tt('确认彻底删除作品', 'Confirm Permanent Deletion')
                    : tt('确认移入回收站', 'Move Project to Trash')}
                </h3>
              </div>
              <button
                type="button"
                className="zrjd-icon-btn zrjd-btn-sm"
                disabled={deletingProject}
                onClick={() => setPendingDelete(null)}
                title={tt('关闭', 'Close')}
                aria-label={tt('关闭', 'Close')}
              >
                <X size={15} />
              </button>
            </div>

            <div className="zrjd-modal-body">
              <div className="zrjd-delete-confirm-project-box">
                <span className="zrjd-delete-confirm-project-label">
                  {pendingDelete.permanent
                    ? tt('即将永久删除的作品', 'Project to be deleted permanently')
                    : tt('即将移入回收站的作品', 'Project to move to Trash')}
                </span>
                <strong className="zrjd-delete-confirm-project-name">
                  {pendingDelete.project.name}
                </strong>
              </div>
              <p id="zrjd-delete-confirm-desc" className="zrjd-delete-confirm-warning">
                {pendingDelete.permanent
                  ? tt(
                      '此操作不可撤销：作品工程文件与仅由该作品引用的本地素材将被永久清理，无法从回收站恢复。',
                      'This action cannot be undone. The project file and any unshared local assets will be permanently erased and cannot be recovered from Trash.',
                    )
                  : tt(
                      '移入回收站后，你可以随时在「回收站」标签页中恢复该作品，或选择彻底删除。',
                      'You can restore this project anytime from the Trash tab, or delete it permanently later.',
                    )}
              </p>
            </div>

            <div className="zrjd-modal-footer">
              <button
                type="button"
                className="zrjd-btn"
                autoFocus
                disabled={deletingProject}
                onClick={() => setPendingDelete(null)}
              >
                {tt('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-danger-solid"
                data-confirm-permanent-delete={pendingDelete.permanent ? 'true' : undefined}
                data-confirm-trash-delete={!pendingDelete.permanent ? 'true' : undefined}
                disabled={deletingProject}
                onClick={async () => {
                  setDeletingProject(true);
                  try {
                    await onDeleteProject(pendingDelete.project.id, pendingDelete.permanent);
                    setPendingDelete(null);
                  } finally {
                    setDeletingProject(false);
                  }
                }}
              >
                <Trash2 size={14} />
                {pendingDelete.permanent
                  ? deletingProject
                    ? tt('正在彻底删除...', 'Deleting Permanently...')
                    : tt('确认彻底删除', 'Confirm Permanent Delete')
                  : deletingProject
                    ? tt('正在移入回收站...', 'Moving to Trash...')
                    : tt('确认移入回收站', 'Move to Trash')}
              </button>
            </div>
        </ModalShell>
      )}
    </div>
  );
}
