import { FolderOpen, Mic, Subtitles } from 'lucide-react';
import type { TimelineItem, TranscriptWord } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { formatBytes } from '../../utils/format';
import { PillSelect } from '../ui/PillSelect';
import {
  formatMsShort,
  type AsrEnvStatus,
  type TranscriptPhrase,
} from './transcriptAlgorithms';

export interface TranscribeTabProps {
  language: 'zh' | 'en' | 'auto';
  onLanguageChange: (lang: 'zh' | 'en' | 'auto') => void;
  autoAsrOnImport: boolean;
  onToggleAutoAsr: (checked: boolean) => void;
  envStatus: AsrEnvStatus | null;
  customModelDir: string;
  onOpenModelFolder: () => void;
  onPickModelFolder: () => void;
  asrRunning: boolean;
  editBusy: boolean;
  targetItem: TimelineItem | null;
  transcriptWords: readonly TranscriptWord[];
  phrases: readonly TranscriptPhrase[];
  asrProgress: number;
  asrLiveText: string;
  asrError: string | null;
  onStartAsr: () => void;
  onCancelAsr: () => void;
  onGenerateC1Subtitles: () => void;
}

export function TranscribeTab({
  language,
  onLanguageChange,
  autoAsrOnImport,
  onToggleAutoAsr,
  envStatus,
  customModelDir,
  onOpenModelFolder,
  onPickModelFolder,
  asrRunning,
  editBusy,
  targetItem,
  transcriptWords,
  phrases,
  asrProgress,
  asrLiveText,
  asrError,
  onStartAsr,
  onCancelAsr,
  onGenerateC1Subtitles,
}: TranscribeTabProps) {
  const { tt } = useT();

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
          <span style={{ color: 'var(--text-secondary)' }}>{tt('口播语言：', 'Language:')}</span>
          <PillSelect
            size="sm"
            style={{ height: 32, fontSize: 12, width: 'auto' }}
            value={language}
            disabled={asrRunning}
            aria-label={tt('口播语言', 'Language')}
            onChange={(val) => onLanguageChange(val as 'zh' | 'en' | 'auto')}
            options={[
              { value: 'zh', label: tt('中文为主', 'Chinese') },
              { value: 'en', label: tt('英文为主', 'English') },
              { value: 'auto', label: tt('自动判断', 'Auto Detect') },
            ]}
          />
        </label>

        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 12,
            color: 'var(--text-secondary)',
            cursor: 'pointer',
            marginLeft: 'auto',
          }}
        >
          <input
            type="checkbox"
            checked={autoAsrOnImport}
            onChange={(e) => onToggleAutoAsr(e.target.checked)}
          />
          <span>{tt('导入新素材后自动离线识别', 'Auto transcribe on import')}</span>
        </label>
      </div>

      {/* Model readiness / directory guide */}
      <div
        style={{
          padding: '10px 12px',
          borderRadius: 8,
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          fontSize: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <strong style={{ color: envStatus?.ready ? 'var(--success)' : 'var(--text-primary)' }}>
            {envStatus?.ready
              ? tt('本机离线语音包已就绪（全程无需联网）', 'Offline voice pack ready (100% local)')
              : tt('离线语音模型与程序位置指引', 'Offline Voice Pack Setup')}
          </strong>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="zrjd-btn zrjd-btn-sm" onClick={onOpenModelFolder}>
              <FolderOpen size={12} />
              {tt('打开模型目录', 'Open Folder')}
            </button>
            <button type="button" className="zrjd-btn zrjd-btn-sm" onClick={onPickModelFolder}>
              {tt('指定模型文件夹', 'Choose Folder')}
            </button>
          </div>
        </div>
        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
          {envStatus?.message ??
            tt('正在检查本机离线语音包…', 'Checking local offline voice models…')}
        </div>
        {envStatus && envStatus.models.length > 0 && (
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {tt('当前模型：', 'Detected model: ')}
            {envStatus.models[0]!.name} ({formatBytes(envStatus.models[0]!.sizeBytes)})
          </div>
        )}
        <div className="zrjd-exp-path">{customModelDir || envStatus?.modelDir || 'models/asr'}</div>
      </div>

      {/* Recognition action & progress */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        {asrRunning ? (
          <button
            type="button"
            className="zrjd-btn zrjd-btn-danger zrjd-btn-sm"
            onClick={onCancelAsr}
          >
            {tt('取消识别', 'Cancel')}
          </button>
        ) : (
          <button
            type="button"
            className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
            disabled={!targetItem || editBusy}
            onClick={onStartAsr}
          >
            <Mic size={13} />
            {transcriptWords.length > 0
              ? tt('重新离线识别语音', 'Re-run Offline Recognition')
              : tt('开始离线识别语音', 'Start Offline Recognition')}
          </button>
        )}

        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm"
          disabled={!targetItem || transcriptWords.length === 0 || asrRunning || editBusy}
          onClick={onGenerateC1Subtitles}
        >
          <Subtitles size={13} />
          {tt('一键生成 C1 单行字幕（每行 ≤ 22 字）', 'Generate C1 Single-Line Captions (≤22 chars)')}
        </button>
      </div>

      {(asrRunning || asrProgress > 0) && (
        <div className="zrjd-export-progress-card">
          <div className="zrjd-exp-row">
            <span>{asrRunning ? tt('正在本机离线识别口播…', 'Transcribing locally…') : tt('识别完成', 'Completed')}</span>
            <strong>{asrProgress}%</strong>
          </div>
          <div className="zrjd-progress-track">
            <div className="zrjd-progress-fill" style={{ width: `${asrProgress}%` }} />
          </div>
          {asrLiveText && (
            <div
              style={{
                fontSize: 11.5,
                color: 'var(--text-secondary)',
                maxHeight: 80,
                overflowY: 'auto',
                whiteSpace: 'pre-wrap',
              }}
            >
              {asrLiveText}
            </div>
          )}
        </div>
      )}

      {asrError && <div className="zrjd-error-box">{asrError}</div>}

      {transcriptWords.length > 0 && (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 8,
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
            maxHeight: 200,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between' }}>
            <span>{tt('当前片段识别结果预览', 'Transcript Preview')}</span>
            <span>{tt('共 {n} 个词段', '{n} tokens', { n: transcriptWords.length })}</span>
          </div>
          {phrases.map((p) => (
            <div key={p.id} style={{ fontSize: 12.5, lineHeight: 1.55 }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--text-muted)', marginRight: 8 }}>
                {formatMsShort(p.startMs)}
              </span>
              <span>{p.words.map((w) => w.word.text).join('')}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
