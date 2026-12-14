import { useCallback, useEffect, useState } from 'react';
import { Clock, History, RotateCcw, Save, Trash2, X } from 'lucide-react';
import { useT } from '../i18n/locale';

export interface VersionSnapshotSummary {
  id: string;
  versionId: string;
  name: string;
  label: string;
  createdAt: string;
  revision: number;
}

export interface VersionHistoryModalProps {
  open: boolean;
  projectId: string;
  currentRevision?: number;
  onRestored: () => Promise<void> | void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

function formatRelativeTime(iso: string, tt: (zh: string, en: string, p?: Record<string, string | number>) => string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffMs = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return tt('刚刚', 'Just now');
  if (mins < 60) return tt('{n} 分钟前', '{n}m ago', { n: mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return tt('{n} 小时前', '{n}h ago', { n: hrs });
  const days = Math.floor(hrs / 24);
  return tt('{n} 天前', '{n}d ago', { n: days });
}

export function VersionHistoryModal({
  open,
  projectId,
  currentRevision,
  onRestored,
  onClose,
  onToast,
}: VersionHistoryModalProps) {
  const { tt } = useT();
  const [versions, setVersions] = useState<VersionSnapshotSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState('');
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadVersions = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    setError(null);
    try {
      const res = (await window.zrjdApi.executeTool('manage_versions', {
        projectId,
        action: 'list',
        autoCommit: true,
      })) as { versions?: VersionSnapshotSummary[] };
      setVersions(Array.isArray(res?.versions) ? res.versions : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!open) {
      setConfirmRestoreId(null);
      setConfirmDeleteId(null);
      setError(null);
      return;
    }
    void loadVersions();
  }, [open, loadVersions]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleSave = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const trimmed = newName.trim();
      await window.zrjdApi.executeTool('manage_versions', {
        projectId,
        action: 'save',
        name: trimmed || tt('手动备份快照', 'Manual Snapshot'),
        autoCommit: true,
      });
      setNewName('');
      onToast?.(tt('已保存当前工程版本快照', 'Saved version snapshot'));
      await loadVersions();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async (versionId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await window.zrjdApi.executeTool('manage_versions', {
        projectId,
        action: 'restore',
        versionId,
        confirm: true,
        autoCommit: true,
      });
      setConfirmRestoreId(null);
      onToast?.(tt('已恢复到所选历史版本', 'Restored selected version'));
      await onRestored();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (versionId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await window.zrjdApi.executeTool('manage_versions', {
        projectId,
        action: 'delete',
        versionId,
        autoCommit: true,
      });
      if (confirmRestoreId === versionId) setConfirmRestoreId(null);
      if (confirmDeleteId === versionId) setConfirmDeleteId(null);
      await loadVersions();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="zrjd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tt('历史版本快照', 'Version History')}
      onClick={onClose}
    >
      <div
        className="zrjd-modal"
        style={{ width: 'min(520px, 94vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zrjd-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <History size={16} color="var(--cc-accent, #3b9eff)" />
            <h3>{tt('历史版本快照', 'Version History')}</h3>
            {typeof currentRevision === 'number' && (
              <span className="zrjd-badge">
                {tt('当前第 {n} 次保存', 'Save #{n}', { n: currentRevision })}
              </span>
            )}
          </div>
          <button
            type="button"
            className="zrjd-icon-btn zrjd-btn-sm"
            onClick={onClose}
            aria-label={tt('关闭', 'Close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="zrjd-modal-body">
          <div className="zrjd-row-48" style={{ gap: 8 }}>
            <input
              type="text"
              className="zrjd-input"
              style={{ flex: 1, height: 38 }}
              value={newName}
              disabled={busy}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={tt('输入版本备注名（如：初剪定稿）', 'Snapshot name (e.g. Rough Cut)')}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSave();
                }
              }}
            />
            <button
              type="button"
              className="zrjd-btn zrjd-btn-primary"
              style={{ height: 38 }}
              disabled={busy}
              onClick={() => void handleSave()}
            >
              <Save size={14} />
              {tt('保存当前快照', 'Save Snapshot')}
            </button>
          </div>

          {error && <div className="zrjd-error-box">{error}</div>}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {loading ? (
              <div className="zrjd-empty-hint">{tt('正在读取历史版本…', 'Loading versions…')}</div>
            ) : versions.length === 0 ? (
              <div className="zrjd-empty-hint">
                {tt(
                  '还没有保存过版本快照。重要剪辑节点前建议先存一个快照，方便随时一键退回。',
                  'No snapshots saved yet. Save one before major edits so you can roll back anytime.',
                )}
              </div>
            ) : (
              versions.map((v) => {
                const confirming = confirmRestoreId === v.versionId;
                const confirmingDelete = confirmDeleteId === v.versionId;
                return (
                  <div
                    key={v.versionId}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      padding: '10px 12px',
                      borderRadius: 8,
                      background: 'var(--bg-elevated)',
                      border: confirmingDelete
                        ? '1px solid var(--danger)'
                        : confirming
                          ? '1px solid var(--cc-gold, #e6b84c)'
                          : '1px solid var(--border-subtle)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <Clock size={14} color="var(--text-muted)" />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {v.name || v.label}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {formatRelativeTime(v.createdAt, tt)} ·{' '}
                          {tt('第 {n} 次保存', 'Save #{n}', { n: v.revision })}
                        </div>
                      </div>
                      {!confirming && !confirmingDelete && (
                        <button
                          type="button"
                          className="zrjd-btn zrjd-btn-sm"
                          disabled={busy}
                          onClick={() => {
                            setConfirmDeleteId(null);
                            setConfirmRestoreId(v.versionId);
                          }}
                        >
                          <RotateCcw size={12} />
                          {tt('恢复此版本', 'Restore')}
                        </button>
                      )}
                      {!confirmingDelete && (
                        <button
                          type="button"
                          className="zrjd-mini-btn warn"
                          disabled={busy}
                          onClick={() => {
                            setConfirmRestoreId(null);
                            setConfirmDeleteId(v.versionId);
                          }}
                          title={tt('删除快照', 'Delete snapshot')}
                          aria-label={tt('删除快照', 'Delete snapshot')}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>

                    {confirmingDelete && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          paddingTop: 6,
                          borderTop: '1px solid var(--border-subtle)',
                          fontSize: 12,
                        }}
                      >
                        <span style={{ color: 'var(--danger)' }}>
                          {tt(
                            '确定删除此历史快照吗？删除后无法恢复。',
                            'Delete this snapshot permanently? This cannot be undone.',
                          )}
                        </span>
                        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="zrjd-btn zrjd-btn-sm"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            {tt('取消', 'Cancel')}
                          </button>
                          <button
                            type="button"
                            className="zrjd-btn zrjd-btn-danger zrjd-btn-sm"
                            disabled={busy}
                            onClick={() => void handleDelete(v.versionId)}
                          >
                            {tt('确认删除', 'Delete')}
                          </button>
                        </div>
                      </div>
                    )}

                    {confirming && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          paddingTop: 6,
                          borderTop: '1px solid var(--border-subtle)',
                          fontSize: 12,
                        }}
                      >
                        <span style={{ color: 'var(--warn)' }}>
                          {tt(
                            '确定恢复到此版本？当前未存快照的改动将被替换。',
                            'Restore this snapshot? Unsaved changes will be replaced.',
                          )}
                        </span>
                        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="zrjd-btn zrjd-btn-sm"
                            disabled={busy}
                            onClick={() => setConfirmRestoreId(null)}
                          >
                            {tt('取消', 'Cancel')}
                          </button>
                          <button
                            type="button"
                            className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                            disabled={busy}
                            onClick={() => void handleRestore(v.versionId)}
                          >
                            {tt('确认恢复', 'Confirm Restore')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="zrjd-modal-footer">
          <button type="button" className="zrjd-btn zrjd-btn-sm" onClick={onClose}>
            {tt('关闭', 'Close')}
          </button>
        </div>
      </div>
    </div>
  );
}
