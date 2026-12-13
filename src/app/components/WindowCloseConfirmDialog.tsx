import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useT } from '../i18n/locale';

export interface WindowCloseConfirmDialogProps {
  open?: boolean;
  reason?: 'idle' | 'saving' | 'exporting' | 'both';
  onWaitOrReturn?: () => void;
  onHideToBackground?: () => void;
  onConfirmClose?: () => void;
}

export function WindowCloseConfirmDialog({
  open: controlledOpen,
  reason: controlledReason,
  onWaitOrReturn,
  onHideToBackground,
  onConfirmClose,
}: WindowCloseConfirmDialogProps) {
  const { tt } = useT();
  const [ipcRequest, setIpcRequest] = useState<{
    requestId: string;
    reason?: 'idle' | 'saving' | 'exporting' | 'both';
  } | null>(null);
  const [remember, setRemember] = useState(false);

  useEffect(() => {
    const api = window.zrjdApi as unknown as Record<string, unknown>;
    const subscribe = api?.onClosePrompt as
      | ((
          cb: (req: {
            requestId: string;
            reason?: 'idle' | 'saving' | 'exporting' | 'both';
          }) => void,
        ) => () => void)
      | undefined;
    if (typeof subscribe !== 'function') return;
    return subscribe((req) => {
      setRemember(false);
      setIpcRequest(req);
    });
  }, []);

  const isOpen = controlledOpen ?? ipcRequest !== null;
  const activeReason = controlledReason ?? ipcRequest?.reason ?? 'idle';
  const isIdle = activeReason === 'idle';

  const respond = useCallback(
    (action: 'cancel' | 'hide' | 'quit') => {
      const api = window.zrjdApi as unknown as Record<string, unknown>;
      const sendResponse = api?.respondClosePrompt as
        | ((payload: {
            requestId: string;
            action: 'cancel' | 'hide' | 'quit';
            remember?: boolean;
          }) => Promise<void> | void)
        | undefined;
      if (ipcRequest && typeof sendResponse === 'function') {
        void sendResponse({
          requestId: ipcRequest.requestId,
          action,
          remember: isIdle && action !== 'cancel' ? remember : false,
        });
        setIpcRequest(null);
      }
      if (action === 'quit') {
        onConfirmClose?.();
      } else if (action === 'hide') {
        onHideToBackground?.();
      } else {
        onWaitOrReturn?.();
      }
    },
    [ipcRequest, isIdle, remember, onConfirmClose, onHideToBackground, onWaitOrReturn],
  );

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        respond('cancel');
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, respond]);

  if (!isOpen) return null;

  const reasonCopy =
    activeReason === 'exporting'
      ? tt(
          '当前仍有视频正在后台导出，彻底关闭将中断生成中的成片文件。',
          'A video export is still running. Quitting now will interrupt the output file.',
        )
      : activeReason === 'both'
        ? tt(
            '当前仍有工程正在保存，且有导出任务正在进行中，彻底关闭可能丢失进度。',
            'Saving and video export are still in progress. Quitting now may lose progress.',
          )
        : activeReason === 'saving'
          ? tt(
              '当前工程还有改动正在写入保存，建议稍等或隐藏到后台。',
              'Your latest edits are still being saved. Waiting or hiding to background keeps your work safe.',
            )
          : tt('关闭主窗口时，您希望：', 'When closing the window:');

  return (
    <div
      className="zrjd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isIdle ? tt('关闭星火剪', 'Close SparkCut') : tt('确认关闭窗口', 'Confirm Window Close')}
      style={{ zIndex: 9995 }}
      onClick={() => respond('cancel')}
    >
      <div
        className="zrjd-modal"
        style={{ width: 'min(440px, 92vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zrjd-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {!isIdle && <AlertTriangle size={16} color="var(--cc-gold, #e6b84c)" />}
            <h3>
              {isIdle
                ? tt('关闭星火剪', 'Close SparkCut')
                : tt('仍有任务尚未完成', 'Work Still In Progress')}
            </h3>
          </div>
          <button
            type="button"
            className="zrjd-icon-btn zrjd-btn-sm"
            onClick={() => respond('cancel')}
            aria-label={tt('关闭', 'Close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="zrjd-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--text-primary)' }}>
            {reasonCopy}
          </p>
          {isIdle && (
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                color: 'var(--text-secondary)',
                cursor: 'pointer',
                width: 'fit-content',
              }}
              title={tt('可在偏好设置中随时更改', 'Can be changed later in Settings')}
            >
              <input
                type="checkbox"
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
              />
              <span>{tt('记住我的选择', 'Remember my choice')}</span>
            </label>
          )}
        </div>

        <div className="zrjd-modal-footer">
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            onClick={() => respond('cancel')}
          >
            {isIdle ? tt('取消', 'Cancel') : tt('返回编辑', 'Return')}
          </button>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            style={{ color: 'var(--danger)' }}
            onClick={() => respond('quit')}
          >
            {isIdle ? tt('彻底关闭', 'Quit Completely') : tt('仍要彻底关闭', 'Exit Anyway')}
          </button>
          <button
            type="button"
            autoFocus
            className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
            onClick={() => respond('hide')}
          >
            {isIdle ? tt('隐藏到后台', 'Hide to Background') : tt('隐藏到后台继续', 'Hide to Background')}
          </button>
        </div>
      </div>
    </div>
  );
}
