import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, FolderOpen, History, RefreshCw, X, XCircle } from 'lucide-react';
import type { ExportJobRecord } from '../../server/HeadlessExportRunner';
import { useT } from '../i18n/locale';
import { formatExportFallbackReason } from '../utils/fallbackCopy';
import { formatBytes, formatShortTime } from '../utils/format';

export interface ExportHistoryModalProps {
  open: boolean;
  projectId?: string;
  onClose: () => void;
}

function formatDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ExportHistoryModal({ open, projectId, onClose }: ExportHistoryModalProps) {
  const { tt } = useT();
  const [records, setRecords] = useState<ExportJobRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await window.zrjdApi.readExportHistory({
        limit: 100,
        ...(projectId ? { projectId } : {}),
      });
      setRecords(Array.isArray(res?.exports) ? res.exports : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!open) return;
    void loadHistory();
  }, [open, loadHistory]);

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

  if (!open) return null;

  const formatCodecLabel = (rec: ExportJobRecord): string => {
    switch (rec.codec) {
      case 'h264':
        return 'MP4 (H.264)';
      case 'hevc':
        return 'MP4 (H.265)';
      case 'vp8':
        return 'WebM (VP8)';
      case 'prores':
        return 'MOV (ProRes 422 HQ)';
      case 'prores4444':
        return tt('MOV (透明图层 ProRes 4444)', 'MOV (Alpha ProRes 4444)');
      case 'mp3':
        return tt('MP3 纯音轨', 'MP3 Audio');
      case 'wav':
        return tt('WAV 无损音轨', 'WAV Audio');
      case 'srt':
        return tt('字幕稿 (.srt)', 'Subtitles (.srt)');
      case 'txt':
        return tt('字幕稿 (.txt)', 'Subtitles (.txt)');
      case 'fcpxml':
        return tt('剪辑工程 (.fcpxml)', 'NLE Project (.fcpxml)');
      case 'jianying':
        return tt('剪映草稿', 'Jianying / CapCut Draft');
      default:
        return String(rec.codec);
    }
  };

  const formatStatusLabel = (status: ExportJobRecord['status']): string => {
    switch (status) {
      case 'completed':
        return tt('已完成', 'Completed');
      case 'failed':
        return tt('导出失败', 'Failed');
      case 'rendering':
        return tt('正在导出', 'Exporting');
      case 'queued':
        return tt('等待中', 'Queued');
      case 'cancelled':
        return tt('已取消', 'Cancelled');
    }
  };

  const formatRenderMode = (rec: ExportJobRecord): string | null => {
    if (rec.format !== 'video') return null;
    if (rec.hwEncodeUsed || rec.renderBackend === 'webgl2') {
      return tt('显卡加速', 'Graphics Accelerated');
    }
    if (rec.renderBackend === 'cpu-fallback') {
      return tt('处理器兼容', 'Compatibility Mode');
    }
    return null;
  };

  return (
    <div
      className="zrjd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tt('导出历史记录', 'Export History')}
      onClick={onClose}
    >
      <div
        className="zrjd-modal zrjd-modal-lg"
        style={{ width: 'min(640px, 94vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zrjd-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <History size={16} color="var(--accent)" />
            <h3>{tt('导出历史记录', 'Export History')}</h3>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="zrjd-icon-btn zrjd-btn-sm"
              onClick={() => void loadHistory()}
              disabled={loading}
              title={tt('刷新列表', 'Refresh')}
              aria-label={tt('刷新列表', 'Refresh')}
            >
              <RefreshCw size={14} />
            </button>
            <button
              type="button"
              className="zrjd-icon-btn zrjd-btn-sm"
              onClick={onClose}
              title={tt('关闭', 'Close')}
              aria-label={tt('关闭', 'Close')}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="zrjd-modal-body" style={{ minHeight: 260 }}>
          {error && <div className="zrjd-error-box">{error}</div>}

          {loading ? (
            <div className="zrjd-empty-hint">{tt('正在读取导出历史…', 'Loading export history…')}</div>
          ) : records.length === 0 ? (
            <div className="zrjd-empty-hint">
              {tt('还没有导出记录。完成导出后，文件位置、体积和所用模式都会自动记在这里。', 'No exports yet. Completed exports will appear here with size, mode, and folder shortcut.')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {records.map((rec) => {
                const spanFrames = Math.max(0, rec.endFrameExclusive - rec.startFrame);
                const durationSec = spanFrames / Math.max(1, rec.fps || 30);
                const renderMode = formatRenderMode(rec);
                const isOk = rec.status === 'completed';
                const isFail = rec.status === 'failed';

                return (
                  <div
                    key={rec.renderId}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      padding: '10px 12px',
                      borderRadius: 8,
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      {isOk ? (
                        <CheckCircle2 size={15} color="var(--success, #22c55e)" />
                      ) : isFail ? (
                        <XCircle size={15} color="var(--danger, #ef4444)" />
                      ) : (
                        <Clock size={15} color="var(--accent)" />
                      )}
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 12.5 }}>{formatCodecLabel(rec)}</strong>
                          <span className="zrjd-badge">{formatStatusLabel(rec.status)}</span>
                          {renderMode && <span className="zrjd-badge">{renderMode}</span>}
                          {rec.renderBackend === 'cpu-fallback' && (
                            <span
                              className="zrjd-badge"
                              style={{
                                borderColor: 'rgba(245, 158, 11, 0.55)',
                                background: 'rgba(245, 158, 11, 0.14)',
                                color: '#f59e0b',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <AlertTriangle size={11} />
                              {tt('已降级为处理器兼容模式', 'Degraded to compatibility mode')}
                            </span>
                          )}
                          {rec.renderBackend !== 'cpu-fallback' && rec.fallbackReason?.startsWith('cpu-assist') && (
                            <span
                              className="zrjd-badge"
                              style={{
                                borderColor: 'rgba(245, 158, 11, 0.45)',
                                background: 'rgba(245, 158, 11, 0.1)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <AlertTriangle size={11} color="#f59e0b" />
                              {tt('部分画面由处理器补算', 'Partial processor assist')}
                            </span>
                          )}
                        </div>
                        {(rec.renderBackend === 'cpu-fallback' || rec.fallbackReason) && (
                          <div
                            style={{
                              fontSize: 11,
                              color: '#d97706',
                              marginTop: 4,
                            }}
                          >
                            {tt('原因：', 'Reason: ')}
                            {tt(
                              formatExportFallbackReason(rec.fallbackReason, 'zh'),
                              formatExportFallbackReason(rec.fallbackReason, 'en'),
                            )}
                          </div>
                        )}
                        <div
                          style={{
                            fontSize: 11,
                            color: 'var(--text-secondary)',
                            marginTop: 2,
                            display: 'flex',
                            gap: 10,
                            flexWrap: 'wrap',
                          }}
                        >
                          {rec.bytes ? <span>{formatBytes(rec.bytes)}</span> : null}
                          {durationSec > 0 ? (
                            <span>
                              {tt('成片时长: {dur}', 'Duration: {dur}', {
                                dur: formatShortTime(durationSec),
                              })}
                            </span>
                          ) : null}
                          {rec.format === 'video' && rec.width && rec.height ? (
                            <span>
                              {rec.width}×{rec.height} · {rec.fps}fps
                            </span>
                          ) : null}
                          {typeof rec.durationMs === 'number' && rec.durationMs > 0 ? (
                            <span>
                              {tt('耗时 {sec} 秒', 'Took {sec}s', {
                                sec: (rec.durationMs / 1000).toFixed(1),
                              })}
                            </span>
                          ) : null}
                          <span>{formatDateTime(rec.createdAt)}</span>
                        </div>
                      </div>

                      {rec.outputPath && (
                        <button
                          type="button"
                          className="zrjd-btn zrjd-btn-sm"
                          onClick={() => {
                            void window.zrjdApi.revealInExplorer(rec.outputPath).catch(() => {});
                          }}
                          title={tt('打开所在文件夹', 'Open Containing Folder')}
                        >
                          <FolderOpen size={13} />
                          {tt('打开所在文件夹', 'Open Folder')}
                        </button>
                      )}
                    </div>

                    {rec.outputPath && (
                      <div className="zrjd-exp-path" title={rec.outputPath}>
                        {rec.outputPath}
                      </div>
                    )}
                    {rec.error && <div className="zrjd-error-box">{rec.error}</div>}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="zrjd-modal-footer">
          <button type="button" className="zrjd-btn zrjd-btn-primary" onClick={onClose}>
            {tt('关闭', 'Close')}
          </button>
        </div>
      </div>
    </div>
  );
}
