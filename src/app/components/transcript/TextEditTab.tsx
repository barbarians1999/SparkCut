import { CheckSquare, Search, Square, Trash2 } from 'lucide-react';
import type { TimelineItem } from '../../../core/types';
import { useT } from '../../i18n/locale';
import {
  formatMsShort,
  sourceMsToTimelineFrame,
  type TranscriptPhrase,
} from './transcriptAlgorithms';

export interface TextEditTabProps {
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  matchingWordIndices: ReadonlySet<number>;
  selectedWordIndices: ReadonlySet<number>;
  onSelectMatches: () => void;
  onClearSelection: () => void;
  phrases: readonly TranscriptPhrase[];
  onTogglePhrase: (phrase: TranscriptPhrase) => void;
  onToggleWordIndex: (index: number) => void;
  targetItem: TimelineItem | null;
  fps: number;
  editBusy: boolean;
  onSeekFrame?: (frame: number) => void;
  onDeleteSelected: () => void;
}

export function TextEditTab({
  searchQuery,
  onSearchQueryChange,
  matchingWordIndices,
  selectedWordIndices,
  onSelectMatches,
  onClearSelection,
  phrases,
  onTogglePhrase,
  onToggleWordIndex,
  targetItem,
  fps,
  editBusy,
  onSeekFrame,
  onDeleteSelected,
}: TextEditTabProps) {
  const { tt } = useT();

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ position: 'relative', flex: 1, minWidth: 180 }}>
          <Search
            size={13}
            style={{
              position: 'absolute',
              left: 10,
              top: '50%',
              transform: 'translateY(-50%)',
              color: 'var(--text-muted)',
            }}
          />
          <input
            type="text"
            className="zrjd-input"
            style={{ width: '100%', paddingLeft: 28, height: 32, fontSize: 12 }}
            placeholder={tt('搜索口播词句（如：嗯、那个、然后…）', 'Search spoken words...')}
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
          />
        </div>

        {searchQuery.trim() && (
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            disabled={matchingWordIndices.size === 0}
            onClick={onSelectMatches}
          >
            {tt('全选匹配 ({n})', 'Select Matches ({n})', { n: matchingWordIndices.size })}
          </button>
        )}

        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm"
          disabled={selectedWordIndices.size === 0}
          onClick={onClearSelection}
        >
          {tt('清空已选', 'Clear')}
        </button>
      </div>

      {phrases.length === 0 ? (
        <div className="zrjd-empty-hint">
          {tt(
            '当前片段还没有文字稿，请先切换到「离线转写与字幕」完成识别。',
            'No transcript yet. Run Offline ASR first.',
          )}
        </div>
      ) : (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            maxHeight: 330,
            overflowY: 'auto',
            padding: 4,
          }}
        >
          {phrases.map((phrase) => {
            const allSelected = phrase.words.every((w) => selectedWordIndices.has(w.index));
            return (
              <div
                key={phrase.id}
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  gap: 8,
                  alignItems: 'flex-start',
                  contentVisibility: 'auto',
                  containIntrinsicSize: 'auto 46px',
                }}
              >
                <button
                  type="button"
                  className="zrjd-icon-btn zrjd-btn-sm"
                  onClick={() => onTogglePhrase(phrase)}
                  title={tt('整句勾选/取消', 'Toggle whole phrase')}
                >
                  {allSelected ? <CheckSquare size={14} color="var(--accent)" /> : <Square size={14} />}
                </button>
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, padding: '2px 6px' }}
                  onClick={() => {
                    if (targetItem && onSeekFrame) {
                      onSeekFrame(
                        Math.max(0, Math.ceil(sourceMsToTimelineFrame(targetItem, phrase.startMs, fps) - 1e-9)),
                      );
                    }
                  }}
                  title={tt('跳到画面位置', 'Jump to time')}
                >
                  {formatMsShort(phrase.startMs)}
                </button>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3, flex: 1, lineHeight: 1.7 }}>
                  {phrase.words.map(({ index, word }) => {
                    const picked = selectedWordIndices.has(index);
                    const matched = matchingWordIndices.has(index);
                    return (
                      <span
                        key={`${index}-${word.start}`}
                        onClick={() => onToggleWordIndex(index)}
                        style={{
                          cursor: 'pointer',
                          padding: '1px 4px',
                          borderRadius: 4,
                          fontSize: 12.5,
                          background: picked
                            ? 'color-mix(in srgb, var(--danger) 28%, transparent)'
                            : matched
                              ? 'color-mix(in srgb, var(--accent) 26%, transparent)'
                              : 'transparent',
                          textDecoration: picked ? 'line-through' : 'none',
                          border: picked
                            ? '1px solid color-mix(in srgb, var(--danger) 60%, transparent)'
                            : '1px solid transparent',
                        }}
                      >
                        {word.text}
                      </span>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
          {tt('已勾选 {n} 个词段（删除后轨道自动向前合缝，可按 Ctrl+Z 撤销）', 'Selected {n} token(s) to cut & ripple', {
            n: selectedWordIndices.size,
          })}
        </span>
        <button
          type="button"
          className="zrjd-btn zrjd-btn-danger zrjd-btn-sm"
          disabled={selectedWordIndices.size === 0 || !targetItem || editBusy}
          onClick={onDeleteSelected}
        >
          <Trash2 size={13} />
          {tt('从时间轴删掉所选句段', 'Delete Selected from Timeline')}
        </button>
      </div>
    </>
  );
}
