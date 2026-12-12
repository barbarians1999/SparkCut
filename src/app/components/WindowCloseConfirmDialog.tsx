import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useT } from '../i18n/locale';

export interface WindowCloseConfirmDialogProps {
  open?: boolean;
  reason?: 'saving' | 'exporting' | 'both';
  onWaitOrReturn?: () => void;
  onConfirmClose?: () => void;
}

export function WindowCloseConfirmDialog({
  open: controlledOpen,
  reason: controlledReason,
  onWaitOrReturn,
  onConfirmClose,
}: WindowCloseConfirmDialogProps) {
  const { tt } = useT();
  const [ipcRequest, setIpcRequest] = useState<{
    requestId: string;
    reason?: 'saving' | 'exporting' | 'both';
  } | null>(null);

  useEffect(() => {
    const api = window.zrjdApi as unknown as Record<string, unknown>;
    const subscribe = api?.onClosePrompt as
      | ((cb: (req: { requestId: string; reason?: 'saving' | 'exporting' | 'both' }) => void) => () => void)
      | undefined;
    if (typeof subscribe !== 'function') return;
    return subscribe((req) => {
      setIpcRequest(req);
    });
  }, []);

  const isOpen = controlledOpen ?? ipcRequest !== null;
  const activeReason = controlledReason ?? ipcRequest?.reason ?? 'saving';

  const respond = useCallback(
    (confirmQuit: boolean) => {
      const api = window.zrjdApi as unknown as Record<string, unknown>;
      const sendResponse = api?.respondClosePrompt as
        | ((payload: { requestId: string; action: 'cancel' | 'quit' }) => Promise<void> | void)
        | undefined;
      if (ipcRequest && typeof sendResponse === 'function') {
        void sendResponse({
          requestId: ipcRequest.requestId,
          action: confirmQuit ? 'quit' : 'cancel',
        });
        setIpcRequest(null);
      }
      if (confirmQuit) {
        onConfirmClose?.();
      } else {
        onWaitOrReturn?.();
      }
    },
    [ipcRequest, onConfirmClose, onWaitOrReturn],
  );

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        respond(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, respond]);

  if (!isOpen) return null;

  const reasonCopy =
    activeReason === 'exporting'
      ? tt(
          '当前仍有视频正在后台导出，立即退出将中断生成中的成片文件。',
          'A video export is still running. Closing now will interrupt the output file.',
        )
      : activeReason === 'both'
        ? tt(
            '当前仍有工程正在保存，且有导出任务正在进行中，立即退出可能丢失进度。',
            'Saving and video export are still in progress. Closing now may lose progress.',
          )
        : tt(
            '当前工程还有改动正在写入保存，建议稍等片刻完成保存后再关闭窗口。',
            'Your latest edits are still being saved. Waiting a moment keeps your work safe.',
          );

  return (
    <div
      className="zrjd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tt('确认关闭窗口', 'Confirm Window Close')}
      style={{ zIndex: 9995 }}
      onClick={() => respond(false)}
    >
      <div
        className="zrjd-modal"
        style={{ width: 'min(440px, 92vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zrjd-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertTriangle size={16} color="var(--cc-gold, #e6b84c)" />
            <h3>{tt('仍有任务尚未完成', 'Work Still In Progress')}</h3>
          </div>
          <button
            type="button"
            className="zrjd-icon-btn zrjd-btn-sm"
            onClick={() => respond(false)}
            aria-label={tt('关闭', 'Close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="zrjd-modal-body">
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--text-primary)' }}>
            {reasonCopy}
          </p>
        </div>

        <div className="zrjd-modal-footer">
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            style={{ color: 'var(--danger)' }}
            onClick={() => respond(true)}
          >
            {tt('仍要退出', 'Exit Anyway')}
          </button>
          <button
            type="button"
            autoFocus
            className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
            onClick={() => respond(false)}
          >
            {tt('继续等待 / 返回编辑', 'Keep Waiting / Return')}
          </button>
        </div>
      </div>
    </div>
  );
}
