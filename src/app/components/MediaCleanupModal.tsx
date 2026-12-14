import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckSquare, Film, Image as ImageIcon, Music, Sparkles, Square, Trash2, X } from 'lucide-react';
import { useT } from '../i18n/locale';

export interface UnusedAssetItem {
  id: string;
  name: string;
  kind: string;
  src: string;
  sizeBytes: number;
  durationInFrames?: number;
}

export interface MediaCleanupModalProps {
  open: boolean;
  projectId: string;
  onCleaned: () => Promise<void> | void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function MediaCleanupModal({
  open,
  projectId,
  onCleaned,
  onClose,
  onToast,
}: MediaCleanupModalProps) {
  const { tt } = useT();
  const [assets, setAssets] = useState<UnusedAssetItem[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scan = useCallback(async () => {
    if (!projectId) return;
    setAssets(null);
    setError(null);
    try {
      const res = (await window.zrjdApi.executeTool('manage_media_pool', {
        projectId,
        action: 'scan_unused',
      })) as { assets?: UnusedAssetItem[] };
      const list = Array.isArray(res?.assets) ? res.assets : [];
      setAssets(list);
      setPicked(new Set(list.map((a) => a.id)));
    } catch (err) {
      setAssets([]);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [projectId]);

  useEffect(() => {
    if (!open) return;
    void scan();
  }, [open, scan]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const pickedBytes = useMemo(
    () => (assets ?? []).filter((a) => picked.has(a.id)).reduce((s, a) => s + (a.sizeBytes || 0), 0),
    [assets, picked],
  );

  if (!open) return null;

  const allSelected = Boolean(assets && assets.length > 0 && picked.size === assets.length);

  const toggleAsset = (id: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    if (!assets) return;
    if (allSelected) setPicked(new Set());
    else setPicked(new Set(assets.map((a) => a.id)));
  };

  const handleClean = async () => {
    if (busy || picked.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      const res = (await window.zrjdApi.executeTool('manage_media_pool', {
        projectId,
        action: 'clean_unused',
        assetIds: [...picked],
        autoCommit: true,
      })) as { removedAssetIds?: string[] };
      const count = res?.removedAssetIds?.length ?? picked.size;
      onToast?.(tt('已从素材库清理 {n} 个未用素材', 'Removed {n} unused asset(s)', { n: count }));
      await onCleaned();
      await scan();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const iconForKind = (kind: string) => {
    if (kind === 'audio') return <Music size={14} />;
    if (kind === 'image' || kind === 'svg') return <ImageIcon size={14} />;
    return <Film size={14} />;
  };

  return (
    <div
      className="zrjd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tt('清理未用素材', 'Clean Unused Media')}
      onClick={onClose}
    >
      <div
        className="zrjd-modal"
        style={{ width: 'min(540px, 94vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zrjd-modal-header">
          <div
            style={{ display: 'flex', alignItems: 'center', gap: 8 }}
            title={tt(
              '以下素材未在当前工程任何时间轴中使用，清理仅从工程媒体库移除，不会删除硬盘原文件。',
              'These assets are not used on any timeline. Removing them leaves original files on disk untouched.',
            )}
          >
            <Trash2 size={16} color="var(--cc-accent, #3b9eff)" />
            <h3>{tt('清理未用素材', 'Clean Unused Media')}</h3>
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
          {assets && assets.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                {tt('共 {n} 个未使用素材', '{n} unused asset(s)', { n: assets.length })}
              </span>
              <button type="button" className="zrjd-btn zrjd-btn-sm" onClick={toggleAll}>
                {allSelected ? <CheckSquare size={13} /> : <Square size={13} />}
                {allSelected ? tt('取消全选', 'Deselect All') : tt('全选', 'Select All')}
              </button>
            </div>
          )}

          {error && <div className="zrjd-error-box">{error}</div>}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 320, overflowY: 'auto' }}>
            {assets === null ? (
              <div className="zrjd-empty-hint">{tt('正在扫描未引用素材…', 'Scanning unused assets…')}</div>
            ) : assets.length === 0 ? (
              <div className="zrjd-empty-hint" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Sparkles size={14} color="var(--success)" />
                <span>{tt('素材库很干净，所有素材都正在时间轴上使用！', 'All media assets are currently in use!')}</span>
              </div>
            ) : (
              assets.map((asset) => (
                <label
                  key={asset.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '8px 10px',
                    borderRadius: 7,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={picked.has(asset.id)}
                    onChange={() => toggleAsset(asset.id)}
                  />
                  <span style={{ color: 'var(--accent)', display: 'inline-flex' }}>
                    {iconForKind(asset.kind)}
                  </span>
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontSize: 12.5,
                    }}
                    title={asset.src}
                  >
                    {asset.name}
                  </span>
                  <span className="zrjd-badge">{asset.kind}</span>
                  <span
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: 11,
                      color: 'var(--text-muted)',
                      minWidth: 64,
                      textAlign: 'right',
                    }}
                  >
                    {asset.sizeBytes > 0 ? formatBytes(asset.sizeBytes) : '—'}
                  </span>
                </label>
              ))
            )}
          </div>
        </div>

        <div className="zrjd-modal-footer" style={{ alignItems: 'center' }}>
          <span style={{ marginRight: 'auto', fontSize: 12, color: 'var(--text-secondary)' }}>
            {tt('已选 {n} 项 · 涉及原片 {size}', 'Selected {n} · {size}', {
              n: picked.size,
              size: formatBytes(pickedBytes),
            })}
          </span>
          <button type="button" className="zrjd-btn zrjd-btn-sm" onClick={onClose}>
            {tt('关闭', 'Close')}
          </button>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
            disabled={busy || picked.size === 0}
            onClick={() => void handleClean()}
          >
            <Trash2 size={13} />
            {busy ? tt('清理中…', 'Cleaning…') : tt('移除所选素材', 'Remove Selected')}
          </button>
        </div>
      </div>
    </div>
  );
}
