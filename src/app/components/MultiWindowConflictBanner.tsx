import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useT } from '../i18n/locale';
import type { ProjectLockStatus } from '../types';
import { ModalShell } from './ui/ModalShell';

export type ConflictBannerMode = 'hidden' | 'modal' | 'readonly-bar';

export function resolveConflictBannerMode(
  lockStatus: ProjectLockStatus,
  readOnlyAcknowledged: boolean,
): ConflictBannerMode {
  const isExternalConflict = Boolean(
    lockStatus.locked && lockStatus.lock && lockStatus.lock.owner !== 'ui',
  );
  if (!isExternalConflict) return 'hidden';
  return readOnlyAcknowledged ? 'readonly-bar' : 'modal';
}

export interface MultiWindowConflictBannerProps {
  lockStatus: ProjectLockStatus;
  readOnlyAcknowledged?: boolean;
  onContinueReadOnly?: () => void;
  onTakeover: () => Promise<void> | void;
  onBackToList: () => void;
}

export function MultiWindowConflictBanner({
  lockStatus,
  readOnlyAcknowledged,
  onContinueReadOnly,
  onTakeover,
  onBackToList,
}: MultiWindowConflictBannerProps) {
  const { tt } = useT();
  const [localDismissed, setLocalDismissed] = useState(false);
  const [busy, setBusy] = useState(false);

  const lock = lockStatus.lock;
  const isDismissed = readOnlyAcknowledged ?? localDismissed;
  const mode = resolveConflictBannerMode(lockStatus, isDismissed);

  if (mode === 'hidden' || !lock) return null;

  const clientName = (lock as unknown as { clientName?: string }).clientName;
  const ownerLabel =
    clientName?.trim() ||
    (lock.owner === 'cli'
      ? tt('命令行助手', 'Command-line assistant')
      : tt('外部助手或其他窗口', 'Another window or assistant'));

  const headline = tt(
    '该工程正在被「{owner}」编辑，当前已切换为只读保护模式',
    'This project is currently being edited by "{owner}" (Read-Only Protection)',
    { owner: ownerLabel },
  );

  const detail = tt(
    '为防止两个窗口同时写入造成工程文件损坏或进度覆盖，当前窗口已暂停编辑写入。您可以继续查看画面、返回作品列表，或在确认对方已停手后点击接管编辑。',
    'To prevent conflicting writes from two windows, editing is paused here. You can view in read-only mode, go back to the project list, or take over editing.',
  );

  const handleTakeover = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onTakeover();
      if (readOnlyAcknowledged === undefined) {
        setLocalDismissed(false);
      }
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'readonly-bar') {
    return (
      <div
        role="status"
        data-multi-window-conflict="readonly-bar"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '6px 14px',
          background: 'color-mix(in srgb, var(--cc-gold, #e6b84c) 14%, var(--bg-panel))',
          borderBottom: '1px solid color-mix(in srgb, var(--cc-gold, #e6b84c) 45%, var(--border-subtle))',
          fontSize: 12,
          color: 'var(--text-primary)',
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <AlertTriangle size={14} color="var(--cc-gold, #e6b84c)" />
          <span>{headline}</span>
        </span>
        <span style={{ display: 'inline-flex', gap: 8, flexShrink: 0 }}>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
            disabled={busy}
            onClick={() => void handleTakeover()}
          >
            {tt('在此窗口接管编辑', 'Take Over Editing')}
          </button>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            onClick={onBackToList}
          >
            {tt('返回作品列表', 'Back to Projects')}
          </button>
        </span>
      </div>
    );
  }

  return (
    <ModalShell
      ariaLabel={tt('多窗口编辑冲突提醒', 'Multi-Window Editing Conflict')}
      closeOnBackdrop={false}
      closeOnEscape={false}
      backdropDataProps={{ 'data-multi-window-conflict': 'modal' }}
      backdropStyle={{ zIndex: 9990 }}
      modalStyle={{ width: 'min(490px, 92vw)' }}
    >
        <div className="zrjd-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertTriangle size={16} color="var(--cc-gold, #e6b84c)" />
            <h3>{tt('检测到其他窗口正在编辑', 'External Editing Active')}</h3>
          </div>
        </div>
        <div className="zrjd-modal-body">
          <strong style={{ fontSize: 13.5, color: 'var(--cc-text-strong, #fff)' }}>
            {headline}
          </strong>
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
            {detail}
          </p>
        </div>
        <div className="zrjd-modal-footer" style={{ flexWrap: 'wrap' }}>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            onClick={onBackToList}
          >
            {tt('返回作品列表', 'Back to Projects')}
          </button>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            onClick={() => {
              if (readOnlyAcknowledged === undefined) {
                setLocalDismissed(true);
              }
              onContinueReadOnly?.();
            }}
          >
            {tt('继续只读查看', 'Continue Read-Only')}
          </button>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
            disabled={busy}
            onClick={() => void handleTakeover()}
          >
            {busy
              ? tt('接管中…', 'Taking over…')
              : tt('在此窗口接管编辑', 'Take Over Editing')}
          </button>
        </div>
    </ModalShell>
  );
}
