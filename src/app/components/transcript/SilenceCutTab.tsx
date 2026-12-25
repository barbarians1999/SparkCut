import { Sparkles, Trash2 } from 'lucide-react';
import type { TimelineItem } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { formatMsShort, type SilenceCandidate } from './transcriptAlgorithms';

export interface SilenceCutTabProps {
  thresholdDb: number;
  onThresholdDbChange: (val: number) => void;
  minSilenceMs: number;
  onMinSilenceMsChange: (val: number) => void;
  padMs: number;
  onPadMsChange: (val: number) => void;
  targetItem: TimelineItem | null;
  silenceScanning: boolean;
  editBusy: boolean;
  silenceList: readonly SilenceCandidate[];
  totalCheckedSilenceSec: number;
  silenceError: string | null;
  onScanSilence: () => void;
  onToggleSilenceCandidate: (id: string) => void;
  onSeekFrame?: (frame: number) => void;
  onApplySilenceAction: (actionMode: 'delete' | 'compress-200ms') => void;
}

export function SilenceCutTab({
  thresholdDb,
  onThresholdDbChange,
  minSilenceMs,
  onMinSilenceMsChange,
  padMs,
  onPadMsChange,
  targetItem,
  silenceScanning,
  editBusy,
  silenceList,
  totalCheckedSilenceSec,
  silenceError,
  onScanSilence,
  onToggleSilenceCandidate,
  onSeekFrame,
  onApplySilenceAction,
}: SilenceCutTabProps) {
  const { tt } = useT();

  return (
    <>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 10,
          padding: '10px 12px',
          borderRadius: 8,
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <label
          style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}
          title={tt('越往右越积极，越往左越保守不误伤轻声', 'Right = more aggressive, Left = safer')}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>{tt('灵敏度（相对人声）', 'Sensitivity')}</span>
            <strong>{thresholdDb} dB</strong>
          </div>
          <input
            type="range"
            min={-40}
            max={-12}
            step={1}
            value={thresholdDb}
            onChange={(e) => onThresholdDbChange(Number(e.target.value))}
          />
        </label>

        <label
          style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}
          title={tt('超过此时长的停顿才会列入清理', 'Only pauses longer than this are listed')}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>{tt('最短静音时长', 'Min Silence')}</span>
            <strong>{(minSilenceMs / 1000).toFixed(2)}s</strong>
          </div>
          <input
            type="range"
            min={300}
            max={2000}
            step={50}
            value={minSilenceMs}
            onChange={(e) => onMinSilenceMsChange(Number(e.target.value))}
          />
        </label>

        <label
          style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}
          title={tt('保护字尾呼吸不生硬切断', 'Keeps natural breath around words')}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>{tt('两侧保留气口', 'Breathing Pad')}</span>
            <strong>{padMs} ms</strong>
          </div>
          <input
            type="range"
            min={50}
            max={400}
            step={25}
            value={padMs}
            onChange={(e) => onPadMsChange(Number(e.target.value))}
          />
        </label>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
          disabled={!targetItem || silenceScanning || editBusy}
          onClick={onScanSilence}
        >
          <Sparkles size={13} />
          {silenceScanning ? tt('正在扫描静音…', 'Scanning…') : tt('扫描气口与静音', 'Scan Silence Gaps')}
        </button>

        {silenceList.length > 0 && (
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            {tt('共 {n} 处静音，已选可精简 {sec} 秒', '{n} gap(s) found · {sec}s selected', {
              n: silenceList.length,
              sec: totalCheckedSilenceSec.toFixed(2),
            })}
          </span>
        )}
      </div>

      {silenceError && <div className="zrjd-error-box">{silenceError}</div>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 240, overflowY: 'auto' }}>
        {silenceList.length === 0 ? (
          <div className="zrjd-empty-hint">{tt('暂无静音片段', 'No silence gaps scanned')}</div>
        ) : (
          silenceList.map((seg, idx) => (
            <label
              key={seg.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '6px 10px',
                borderRadius: 7,
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border-subtle)',
                cursor: 'pointer',
                fontSize: 12,
              }}
            >
              <input
                type="checkbox"
                checked={seg.checked}
                onChange={() => onToggleSilenceCandidate(seg.id)}
              />
              <span style={{ color: 'var(--text-muted)', minWidth: 28 }}>#{idx + 1}</span>
              <span style={{ fontFamily: 'var(--font-mono)', flex: 1 }}>
                {formatMsShort(seg.startMs)} → {formatMsShort(seg.endMs)}
              </span>
              <span className="zrjd-badge">
                {((seg.endMs - seg.startMs) / 1000).toFixed(2)}s
              </span>
              {onSeekFrame && (
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  onClick={(e) => {
                    e.preventDefault();
                    onSeekFrame(seg.timelineStartFrame);
                  }}
                >
                  {tt('定位', 'Seek')}
                </button>
              )}
            </label>
          ))
        )}
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm"
          disabled={silenceList.every((s) => !s.checked) || editBusy}
          onClick={() => onApplySilenceAction('compress-200ms')}
        >
          {tt('压缩气口至 0.2 秒', 'Compress Gaps to 0.2s')}
        </button>
        <button
          type="button"
          className="zrjd-btn zrjd-btn-danger zrjd-btn-sm"
          disabled={silenceList.every((s) => !s.checked) || editBusy}
          onClick={() => onApplySilenceAction('delete')}
        >
          <Trash2 size={13} />
          {tt('直接剪掉全部静音', 'Delete All Silence')}
        </button>
      </div>
    </>
  );
}
