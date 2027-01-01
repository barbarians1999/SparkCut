import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type MutableRefObject,
} from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  Clock,
  Combine,
  Crosshair,
  Eye,
  EyeOff,
  FileText,
  Lock,
  Mic,
  Plus,
  Scissors,
  Trash2,
  Upload,
} from 'lucide-react';
import { PillSelect } from '../ui/PillSelect';
import { formatShortcutForDisplay } from '../../shortcuts';
import { formatSrt, parseSrt } from '../../../core/srt';
import type { TimelineDoc, TrackId, TranscriptWord } from '../../../core/types';
import { useT } from '../../i18n/locale';
import {
  getPlayheadFrame as getStorePlayheadFrame,
  usePlayheadSelector,
} from '../../renderer/playheadStore';
import {
  DEFAULT_SUBTITLE_WARN_CHARS,
  SUBTITLE_ROW_ESTIMATED_HEIGHT,
  SUBTITLE_VIRTUALIZE_THRESHOLD,
  buildReplaceUpdates,
  buildTimeShiftUpdates,
  computeCenteredScrollTop,
  computeVirtualCenteredScrollTop,
  computeVirtualRowMetrics,
  computeVirtualWindow,
  countCueVisibleChars,
  filterCuesByQuery,
  findActiveCueIndex,
  formatCueMs,
  frameToCueStartMs,
  joinCueTexts,
  parseCueTimeMs,
  planCueSplitAtCaret,
  planCueSplitByTime,
  realCueId,
  resolveCueSeekFrame,
  resolveSubtitleScrollBehavior,
  splitTextByHighlightQuery,
  type VirtualRowMetrics,
} from '../../utils/subtitleListUtils';
import { extractEditableCuesForTrack } from '../timeline/timelineUtils';
import { ScriptCaptionMatchModal } from './ScriptCaptionMatchModal';

export type UpdateCaptionsResult = Record<string, unknown> | boolean | void;

interface CaretRequest {
  cueId: string;
  offset: number;
  seq: number;
}

type DocumentWithCaretLookup = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

function resolveClickCaretOffset(
  el: HTMLElement,
  clientX: number,
  clientY: number,
  fallbackLength: number,
): number {
  if (typeof document === 'undefined') return fallbackLength;
  const doc = document as DocumentWithCaretLookup;
  let targetNode: Node | null = null;
  let targetOffset = 0;

  const caretPos = doc.caretPositionFromPoint?.(clientX, clientY);
  if (caretPos?.offsetNode) {
    targetNode = caretPos.offsetNode;
    targetOffset = caretPos.offset;
  } else {
    const range = doc.caretRangeFromPoint?.(clientX, clientY);
    if (range?.startContainer) {
      targetNode = range.startContainer;
      targetOffset = range.startOffset;
    }
  }

  if (!targetNode || !el.contains(targetNode)) {
    return fallbackLength;
  }

  if (targetNode.nodeType !== Node.TEXT_NODE) {
    return Math.max(0, Math.min(fallbackLength, targetOffset === 0 ? 0 : fallbackLength));
  }

  let total = 0;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let cur = walker.nextNode();
  while (cur) {
    if (cur === targetNode) {
      return Math.max(0, Math.min(fallbackLength, total + targetOffset));
    }
    total += cur.nodeValue?.length ?? 0;
    cur = walker.nextNode();
  }
  return fallbackLength;
}

function findScrollableAncestor(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  const known = el.closest<HTMLElement>('.zrjd-library-scroll, .zrjd-inspector-scroll');
  if (known) return known;
  let cur: HTMLElement | null = el.parentElement;
  while (cur) {
    const style = typeof window !== 'undefined' ? window.getComputedStyle(cur) : null;
    const overflowY = style?.overflowY ?? '';
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function measureListOffsetTop(listEl: HTMLElement | null, container: HTMLElement | null): number {
  if (!listEl || !container) return 0;
  const listRect = listEl.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  return Math.max(0, Math.round(listRect.top - containerRect.top + container.scrollTop));
}

function scrollSubtitleRowToCenter(
  rowEl: HTMLElement | null | undefined,
  preferred: 'auto' | 'smooth' = 'smooth',
  knownContainer?: HTMLElement | null,
): void {
  if (!rowEl) return;
  const container = knownContainer ?? findScrollableAncestor(rowEl);
  if (container && container.clientHeight > 0) {
    const containerRect = container.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = computeCenteredScrollTop(
      container.scrollTop,
      containerRect.top,
      container.clientHeight,
      rowRect.top,
      rowRect.height,
      maxScrollTop,
    );
    const behavior = resolveSubtitleScrollBehavior(
      container.scrollTop,
      targetTop,
      container.clientHeight,
      preferred,
    );
    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top: targetTop, behavior });
    } else {
      container.scrollTop = targetTop;
    }
    return;
  }
  rowEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: preferred });
}

export interface SubtitleListPanelProps {
  projectId?: string;
  timeline: TimelineDoc;
  selectedItemId?: string | null;
  activeTrackId: TrackId;
  captionTracks: readonly TrackId[];
  onChangeTrackId: (trackId: TrackId) => void;
  searchQuery: string;
  hideReplaceAction?: boolean;
  playheadFrame?: number;
  playheadFrameRef?: MutableRefObject<number>;
  isPlaying?: boolean;
  disabled: boolean;
  selectedCueId?: string | null;
  selectedCueSeq?: number;
  onSelectCue?: (cueId: string | null, opts?: { fromPlaybackFollow?: boolean }) => void;
  onSeekFrame?: (frame: number) => void;
  onUpdateCaptions: (args: Record<string, unknown>) => Promise<UpdateCaptionsResult>;
  onSaveItemTranscript?: (itemId: string, words: TranscriptWord[]) => Promise<void>;
  onOpenTranscriptWorkspace?: () => void;
  onToast?: (msg: string) => void;
}

interface SubtitleCueRowProps {
  cueId: string;
  cueIndex: number;
  rowNum: number;
  text: string;
  highlightQuery: string;
  startMs: number;
  endMs: number;
  prevCueId: string | null;
  nextCueId: string | null;
  isSelected: boolean;
  isActive: boolean;
  isEditingText: boolean;
  isAnyEditingText: boolean;
  isEditingTime: boolean;
  readOnly: boolean;
  disabled: boolean;
  canSplit: boolean;
  minHalfMs: number;
  caretRequest: CaretRequest | null;
  registerRowEl: (cueId: string, el: HTMLDivElement | null) => void;
  registerFlushTextEdit: (fn: (() => void) | null, expected?: () => void) => void;
  onSelectAndSeek: (
    cueId: string,
    startMs: number,
    endMs?: number,
    opts?: { preserveFrameIfInsideCue?: boolean },
  ) => void;
  onStartEditText: (cueId: string) => void;
  onSwitchEditText: (cueId: string, startMs: number, endMs: number, caretOffset: number) => void;
  onCommitEditText: (cueId: string, cueIndex: number, nextText: string, prevText: string) => void;
  onCancelEditText: () => void;
  onSplitAtCaret: (
    cueId: string,
    cueIndex: number,
    leftText: string,
    rightText: string,
    splitMs: number,
  ) => Promise<boolean>;
  onMergeWithNeighborFromEdit: (
    cueId: string,
    cueIndex: number,
    neighborCueId: string,
    direction: 'prev' | 'next',
    draftText: string,
  ) => Promise<boolean>;
  onNavigateAdjacentEdit: (targetCueId: string, caretOffset: number) => void;
  onStartEditTime: (cueId: string) => void;
  onCommitEditTime: (
    cueId: string,
    cueIndex: number,
    startStr: string,
    endStr: string,
    origStartMs: number,
    origEndMs: number,
  ) => void;
  onCancelEditTime: () => void;
  onSplit: (cueId: string, cueIndex: number, draftTextOverride?: string) => Promise<boolean>;
  onMergeNext: (cueId: string, cueIndex: number, nextCueId: string) => void;
  onInsertAfter: (endMs: number) => void;
  onDelete: (cueId: string, cueIndex: number) => void;
  onToast?: (msg: string) => void;
}

const SubtitleCueRow = memo(function SubtitleCueRow({
  cueId,
  cueIndex,
  rowNum,
  text,
  highlightQuery,
  startMs,
  endMs,
  prevCueId,
  nextCueId,
  isSelected,
  isActive,
  isEditingText,
  isAnyEditingText,
  isEditingTime,
  readOnly,
  disabled,
  canSplit,
  minHalfMs,
  caretRequest,
  registerRowEl,
  registerFlushTextEdit,
  onSelectAndSeek,
  onStartEditText,
  onSwitchEditText,
  onCommitEditText,
  onCancelEditText,
  onSplitAtCaret,
  onMergeWithNeighborFromEdit,
  onNavigateAdjacentEdit,
  onStartEditTime,
  onCommitEditTime,
  onCancelEditTime,
  onSplit,
  onMergeNext,
  onInsertAfter,
  onDelete,
  onToast,
}: SubtitleCueRowProps) {
  const { tt } = useT();
  const [draftText, setDraftText] = useState(text);
  const [draftStart, setDraftStart] = useState('');
  const [draftEnd, setDraftEnd] = useState('');
  const initialStartRef = useRef('');
  const initialEndRef = useRef('');
  const textCommittedRef = useRef(false);
  const timeCommittedRef = useRef(false);
  const textComposingRef = useRef(false);
  const timeComposingRef = useRef(false);
  const timeWrapRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const appliedCaretSeqRef = useRef<number | null>(null);
  const prevSyncedRef = useRef<{ editing: boolean; text: string; seq: number | null }>({
    editing: false,
    text,
    seq: null,
  });

  useLayoutEffect(() => {
    const seq = caretRequest?.seq ?? null;
    const prev = prevSyncedRef.current;
    if (isEditingText && (!prev.editing || prev.text !== text || prev.seq !== seq)) {
      textCommittedRef.current = false;
      setDraftText(text);
    }
    prevSyncedRef.current = { editing: isEditingText, text, seq };
  }, [isEditingText, text, caretRequest?.seq]);

  useLayoutEffect(() => {
    if (!isEditingText || !textareaRef.current) return;
    const el = textareaRef.current;
    el.style.height = 'auto';
    el.style.height = `${Math.min(120, Math.max(30, el.scrollHeight))}px`;

    if (
      caretRequest &&
      caretRequest.cueId === cueId &&
      appliedCaretSeqRef.current !== caretRequest.seq &&
      draftText === text
    ) {
      el.focus();
      const pos = Math.max(0, Math.min(el.value.length, caretRequest.offset));
      el.setSelectionRange(pos, pos);
      appliedCaretSeqRef.current = caretRequest.seq;
    }
  }, [isEditingText, draftText, text, cueId, caretRequest]);

  useEffect(() => {
    if (isEditingTime) {
      timeCommittedRef.current = false;
      const fmtStart = formatCueMs(startMs);
      const fmtEnd = formatCueMs(endMs);
      initialStartRef.current = fmtStart;
      initialEndRef.current = fmtEnd;
      setDraftStart(fmtStart);
      setDraftEnd(fmtEnd);
    }
  }, [isEditingTime, startMs, endMs]);

  const charCount = countCueVisibleChars(text);
  const isOverLimit = charCount > DEFAULT_SUBTITLE_WARN_CHARS;
  const actionsDisabled = disabled || readOnly;

  const commitTextOnce = useCallback(() => {
    if (textCommittedRef.current) return;
    textCommittedRef.current = true;
    onCommitEditText(cueId, cueIndex, draftText, text);
  }, [cueId, cueIndex, draftText, onCommitEditText, text]);

  const commitTextOnceRef = useRef(commitTextOnce);
  commitTextOnceRef.current = commitTextOnce;

  useEffect(() => {
    if (!isEditingText) return;
    const flush = () => commitTextOnceRef.current();
    registerFlushTextEdit(flush);
    return () => {
      registerFlushTextEdit(null, flush);
    };
  }, [isEditingText, registerFlushTextEdit]);

  const commitTimeOnce = () => {
    if (timeCommittedRef.current) return;
    timeCommittedRef.current = true;
    if (
      draftStart.trim() === initialStartRef.current &&
      draftEnd.trim() === initialEndRef.current
    ) {
      onCancelEditTime();
      return;
    }
    onCommitEditTime(cueId, cueIndex, draftStart, draftEnd, startMs, endMs);
  };

  const handleRowKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isEditingText || isEditingTime || actionsDisabled) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (!isActive) {
        onSelectAndSeek(cueId, startMs, endMs);
      }
      onStartEditText(cueId);
    }
  };

  const rowRefCallback = useCallback(
    (el: HTMLDivElement | null) => {
      registerRowEl(cueId, el);
    },
    [cueId, registerRowEl],
  );

  return (
    <div
      ref={rowRefCallback}
      className={`zrjd-sublist-row${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`}
      tabIndex={0}
      onClick={() =>
        onSelectAndSeek(cueId, startMs, endMs, { preserveFrameIfInsideCue: true })
      }
      onKeyDown={handleRowKeyDown}
    >
      <div className="zrjd-sublist-row-head">
        <span className="zrjd-sublist-index">#{rowNum}</span>

        {isEditingTime ? (
          <div
            ref={timeWrapRef}
            className="zrjd-sublist-time-edit"
            onClick={(e) => e.stopPropagation()}
            onBlur={(e) => {
              const nextFocus = e.relatedTarget as Node | null;
              if (nextFocus && timeWrapRef.current?.contains(nextFocus)) return;
              commitTimeOnce();
            }}
          >
            <input
              type="text"
              className="zrjd-input zrjd-sublist-time-input"
              aria-label={tt('开始时间', 'Start time')}
              value={draftStart}
              autoFocus
              onChange={(e) => setDraftStart(e.target.value)}
              onCompositionStart={() => {
                timeComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                timeComposingRef.current = false;
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.nativeEvent.isComposing || timeComposingRef.current || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitTimeOnce();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  timeCommittedRef.current = true;
                  onCancelEditTime();
                }
              }}
            />
            <span className="zrjd-sublist-time-sep">-</span>
            <input
              type="text"
              className="zrjd-input zrjd-sublist-time-input"
              aria-label={tt('结束时间', 'End time')}
              value={draftEnd}
              onChange={(e) => setDraftEnd(e.target.value)}
              onCompositionStart={() => {
                timeComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                timeComposingRef.current = false;
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.nativeEvent.isComposing || timeComposingRef.current || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitTimeOnce();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  timeCommittedRef.current = true;
                  onCancelEditTime();
                }
              }}
            />
          </div>
        ) : (
          <button
            type="button"
            className="zrjd-sublist-time-btn"
            disabled={actionsDisabled}
            title={
              actionsDisabled
                ? tt('当前状态不可修改时间', 'Time editing unavailable')
                : tt('点击修改起止时间（如 01:23.4 或秒数）', 'Click to edit start/end time')
            }
            onClick={(e) => {
              e.stopPropagation();
              if (actionsDisabled) return;
              if (!isSelected || !isActive) {
                onSelectAndSeek(cueId, startMs, endMs, { preserveFrameIfInsideCue: true });
              }
              onStartEditTime(cueId);
            }}
          >
            {formatCueMs(startMs)} - {formatCueMs(endMs)}
          </button>
        )}

        <span
          className={`zrjd-sublist-char-badge${isOverLimit ? ' is-over-limit' : ''}`}
          title={
            isOverLimit
              ? tt('当前句共 {n} 字，已超过 {limit} 字建议单行长度', '{n} chars (exceeds {limit}-char guideline)', {
                  n: charCount,
                  limit: DEFAULT_SUBTITLE_WARN_CHARS,
                })
              : tt('共 {n} 字', '{n} chars', { n: charCount })
          }
        >
          {charCount}
          {tt('字', 'c')}
        </span>

        {!actionsDisabled && (
          <div className="zrjd-sublist-row-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="zrjd-sublist-icon-btn"
              disabled={!canSplit}
              title={tt('按光标或播放头位置拆分为两句', 'Split cue at text cursor or playhead')}
              onMouseDown={(e) => {
                if (isEditingText) e.preventDefault();
              }}
              onClick={() => {
                if (isEditingText && textareaRef.current) {
                  const selStart = textareaRef.current.selectionStart ?? draftText.length;
                  const selEnd = textareaRef.current.selectionEnd ?? selStart;
                  const plan = planCueSplitAtCaret(
                    draftText,
                    startMs,
                    endMs,
                    selStart,
                    selEnd,
                    minHalfMs,
                  );
                  if (plan.kind === 'split') {
                    textCommittedRef.current = true;
                    void onSplitAtCaret(
                      cueId,
                      cueIndex,
                      plan.leftText,
                      plan.rightText,
                      plan.splitMs,
                    ).then((ok) => {
                      if (!ok) textCommittedRef.current = false;
                    });
                    return;
                  }
                  if (plan.kind === 'too_short') {
                    onToast?.(tt('当前字幕太短，无法继续拆分', 'Caption cue is too short to split'));
                    return;
                  }
                  textCommittedRef.current = true;
                  void onSplit(cueId, cueIndex, draftText).then((ok) => {
                    if (!ok) textCommittedRef.current = false;
                  });
                  return;
                }
                void onSplit(cueId, cueIndex);
              }}
            >
              <Scissors size={12} />
            </button>
            <button
              type="button"
              className="zrjd-sublist-icon-btn"
              disabled={!nextCueId}
              title={tt('与下一句合并', 'Merge with next')}
              onMouseDown={(e) => {
                if (isEditingText) e.preventDefault();
              }}
              onClick={() => {
                if (!nextCueId) return;
                if (isEditingText) {
                  textCommittedRef.current = true;
                  void onMergeWithNeighborFromEdit(cueId, cueIndex, nextCueId, 'next', draftText).then(
                    (ok) => {
                      if (!ok) textCommittedRef.current = false;
                    },
                  );
                  return;
                }
                onMergeNext(cueId, cueIndex, nextCueId);
              }}
            >
              <Combine size={12} />
            </button>
            <button
              type="button"
              className="zrjd-sublist-icon-btn"
              title={tt('在后面插入一句', 'Insert cue after')}
              onClick={() => onInsertAfter(endMs)}
            >
              <Plus size={12} />
            </button>
            <button
              type="button"
              className="zrjd-sublist-icon-btn is-danger"
              title={tt('删除本句', 'Delete cue')}
              onClick={() => onDelete(cueId, cueIndex)}
            >
              <Trash2 size={12} />
            </button>
          </div>
        )}
      </div>

      {isEditingText ? (
        <textarea
          ref={textareaRef}
          className="zrjd-textarea zrjd-sublist-inline-textarea"
          rows={1}
          autoFocus
          value={draftText}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => setDraftText(e.target.value)}
          onCompositionStart={() => {
            textComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            textComposingRef.current = false;
          }}
          onBlur={commitTextOnce}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing || textComposingRef.current || e.keyCode === 229) return;
            const noMods = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
            const selStart = e.currentTarget.selectionStart ?? draftText.length;
            const selEnd = e.currentTarget.selectionEnd ?? draftText.length;

            if (e.key === 'Enter' && noMods) {
              e.preventDefault();
              if (e.repeat) return;
              const plan = planCueSplitAtCaret(draftText, startMs, endMs, selStart, selEnd, minHalfMs);
              if (plan.kind === 'split') {
                textCommittedRef.current = true;
                void onSplitAtCaret(cueId, cueIndex, plan.leftText, plan.rightText, plan.splitMs).then(
                  (ok) => {
                    if (!ok) textCommittedRef.current = false;
                  },
                );
              } else if (plan.kind === 'too_short') {
                onToast?.(tt('当前字幕太短，无法继续拆分', 'Caption cue is too short to split'));
              } else {
                commitTextOnce();
              }
            } else if (e.key === 'Escape') {
              e.preventDefault();
              textCommittedRef.current = true;
              onCancelEditText();
            } else if (e.key === 'Backspace' && noMods && selStart === 0 && selEnd === 0) {
              if (e.repeat) {
                e.preventDefault();
                return;
              }
              if (prevCueId) {
                e.preventDefault();
                textCommittedRef.current = true;
                void onMergeWithNeighborFromEdit(cueId, cueIndex, prevCueId, 'prev', draftText).then(
                  (ok) => {
                    if (!ok) textCommittedRef.current = false;
                  },
                );
              }
            } else if (
              e.key === 'Delete' &&
              noMods &&
              selStart === draftText.length &&
              selEnd === draftText.length
            ) {
              if (e.repeat) {
                e.preventDefault();
                return;
              }
              if (nextCueId) {
                e.preventDefault();
                textCommittedRef.current = true;
                void onMergeWithNeighborFromEdit(cueId, cueIndex, nextCueId, 'next', draftText).then(
                  (ok) => {
                    if (!ok) textCommittedRef.current = false;
                  },
                );
              }
            } else if (
              (e.key === 'ArrowLeft' || e.key === 'ArrowUp') &&
              noMods &&
              selStart === 0 &&
              selEnd === 0 &&
              prevCueId
            ) {
              e.preventDefault();
              commitTextOnce();
              onNavigateAdjacentEdit(prevCueId, Number.MAX_SAFE_INTEGER);
            } else if (
              (e.key === 'ArrowRight' || e.key === 'ArrowDown') &&
              noMods &&
              selStart === draftText.length &&
              selEnd === draftText.length &&
              nextCueId
            ) {
              e.preventDefault();
              commitTextOnce();
              onNavigateAdjacentEdit(nextCueId, 0);
            }
          }}
        />
      ) : (
        <div
          className={`zrjd-sublist-text${actionsDisabled ? ' is-readonly' : ''}`}
          title={
            actionsDisabled
              ? text
              : tt(
                  '单击选中，再次点击或双击编辑（光标处按 Enter 拆句，句首 Backspace / 句尾 Delete 合并，Shift+Enter 换行）',
                  'Click to seek, click again or double-click to edit (Enter splits at cursor, Backspace at start / Delete at end merges, Shift+Enter newline)',
                )
          }
          onMouseDown={(e) => {
            if (e.button !== 0 || actionsDisabled) return;
            if (!isSelected && !isAnyEditingText) return;
            e.preventDefault();
            e.stopPropagation();
            const offset = resolveClickCaretOffset(e.currentTarget, e.clientX, e.clientY, text.length);
            onSwitchEditText(cueId, startMs, endMs, offset);
          }}
          onClick={(e) => {
            e.stopPropagation();
            if (!isSelected && !isAnyEditingText) {
              onSelectAndSeek(cueId, startMs, endMs, { preserveFrameIfInsideCue: true });
            }
          }}
          onDoubleClick={(e) => {
            if (actionsDisabled || isEditingText) return;
            e.stopPropagation();
            const offset = resolveClickCaretOffset(e.currentTarget, e.clientX, e.clientY, text.length);
            onSwitchEditText(cueId, startMs, endMs, offset);
          }}
        >
          {highlightQuery
            ? splitTextByHighlightQuery(text, highlightQuery).map((seg, idx) =>
                seg.match ? (
                  <mark key={idx} className="zrjd-sublist-match">
                    {seg.text}
                  </mark>
                ) : (
                  <span key={idx}>{seg.text}</span>
                ),
              )
            : text}
        </div>
      )}
    </div>
  );
});

export const SubtitleListPanel = memo(function SubtitleListPanel({
  projectId,
  timeline,
  selectedItemId = null,
  activeTrackId,
  captionTracks,
  onChangeTrackId,
  searchQuery,
  hideReplaceAction = false,
  playheadFrame,
  playheadFrameRef,
  isPlaying = false,
  disabled,
  selectedCueId = null,
  selectedCueSeq = 0,
  onSelectCue,
  onSeekFrame,
  onUpdateCaptions,
  onSaveItemTranscript,
  onOpenTranscriptWorkspace,
  onToast,
}: SubtitleListPanelProps) {
  const { tt } = useT();
  const fps = Math.max(1, timeline.fps);
  const frameMs = 1000 / fps;
  const minHalfMs = Math.max(20, Math.round(frameMs));
  const minCueMs = Math.max(40, Math.ceil(2 * frameMs));

  const trackCfg = timeline.tracks[activeTrackId];
  const locked = trackCfg?.locked === true;
  const trackCaps =
    trackCfg?.captions ?? (activeTrackId === captionTracks[0] ? timeline.captions : null);
  const captionsEnabled = Boolean(trackCaps?.enabled);

  const cues = useMemo(
    () => extractEditableCuesForTrack(timeline, activeTrackId),
    [timeline, activeTrackId],
  );
  const isReadOnlyEntrySource =
    cues.length > 0 &&
    cues.every((c) => c.source === 'entry') &&
    !(trackCaps?.words && trackCaps.words.length > 0);
  const readOnly = locked || isReadOnlyEntrySource;

  const filteredCues = useMemo(
    () => filterCuesByQuery(cues, searchQuery),
    [cues, searchQuery],
  );

  const rowNumberById = useMemo(() => {
    const map = new Map<string, number>();
    cues.forEach((c, idx) => map.set(c.id, idx + 1));
    return map;
  }, [cues]);

  const prevCueById = useMemo(() => {
    const map = new Map<string, string | null>();
    cues.forEach((c, idx) => {
      map.set(c.id, idx > 0 ? cues[idx - 1]!.id : null);
    });
    return map;
  }, [cues]);

  const nextCueById = useMemo(() => {
    const map = new Map<string, string | null>();
    cues.forEach((c, idx) => {
      map.set(c.id, idx + 1 < cues.length ? cues[idx + 1]!.id : null);
    });
    return map;
  }, [cues]);

  const visibleCueIdSet = useMemo(() => new Set(filteredCues.map((c) => c.id)), [filteredCues]);

  const overLimitCount = useMemo(
    () => cues.filter((c) => countCueVisibleChars(c.text) > DEFAULT_SUBTITLE_WARN_CHARS).length,
    [cues],
  );

  const livePlayheadFrameRef = useRef(playheadFrame ?? 0);
  if (playheadFrame !== undefined) {
    livePlayheadFrameRef.current = playheadFrame;
  }
  const getLivePlayheadFrame = useCallback(
    () =>
      playheadFrame !== undefined
        ? playheadFrame
        : (playheadFrameRef?.current ?? getStorePlayheadFrame()),
    [playheadFrame, playheadFrameRef],
  );
  const getLivePlayheadMs = useCallback(
    () => (getLivePlayheadFrame() * 1000) / fps,
    [fps, getLivePlayheadFrame],
  );
  const activeCueId = usePlayheadSelector((frame) => {
    const effectiveFrame = playheadFrame !== undefined ? playheadFrame : frame;
    const ms = (effectiveFrame * 1000) / fps;
    const idx = findActiveCueIndex(cues, ms);
    return idx >= 0 ? cues[idx]!.id : null;
  });

  const [followPlayhead, setFollowPlayhead] = useState(true);
  const [scriptMatchOpen, setScriptMatchOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [shiftOpen, setShiftOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [shiftSecInput, setShiftSecInput] = useState('0.5');
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [editingTimeId, setEditingTimeId] = useState<string | null>(null);
  const [caretRequest, setCaretRequest] = useState<CaretRequest | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listItemsRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const rowElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const rowElToCueIdRef = useRef<WeakMap<HTMLElement, string>>(new WeakMap());
  const measuredHeightsRef = useRef<Map<string, number>>(new Map());
  const rowResizeObserverRef = useRef<ResizeObserver | null>(null);
  const heightBatchRafRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const [heightVersion, setHeightVersion] = useState(0);
  const [viewport, setViewport] = useState<{
    scrollTop: number;
    viewportHeight: number;
    listOffsetTop: number;
  }>({
    scrollTop: 0,
    viewportHeight: 600,
    listOffsetTop: 0,
  });
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const prevExternalSelectRef = useRef<{ cueId: string | null; seq: number }>({
    cueId: null,
    seq: -1,
  });
  const prevAutoScrollActiveRef = useRef<string | null>(null);
  const localListSelectRef = useRef<{ cueId: string; at: number } | null>(null);
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const activeCueIdRef = useRef(activeCueId);
  activeCueIdRef.current = activeCueId;
  const onUpdateCaptionsRef = useRef(onUpdateCaptions);
  onUpdateCaptionsRef.current = onUpdateCaptions;
  const selectedCueIdRef = useRef(selectedCueId);
  selectedCueIdRef.current = selectedCueId;
  const onSelectCueRef = useRef(onSelectCue);
  onSelectCueRef.current = onSelectCue;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const cuesRef = useRef(cues);
  cuesRef.current = cues;
  const visibleCueIdSetRef = useRef(visibleCueIdSet);
  visibleCueIdSetRef.current = visibleCueIdSet;
  const searchQueryRef = useRef(searchQuery);
  const prevSearchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const editingTextIdRef = useRef<string | null>(null);
  editingTextIdRef.current = editingTextId;
  const prevPlaybackSyncRef = useRef<{ isPlaying: boolean; activeCueId: string | null }>({
    isPlaying: false,
    activeCueId: null,
  });
  const lastFollowedActiveCueRef = useRef<string | null>(null);
  const caretSeqRef = useRef(0);
  const mutatingRef = useRef(false);
  const flushActiveTextEditRef = useRef<(() => void) | null>(null);

  const filteredIndexById = useMemo(() => {
    const map = new Map<string, number>();
    filteredCues.forEach((c, idx) => map.set(c.id, idx));
    return map;
  }, [filteredCues]);
  const filteredIndexByIdRef = useRef(filteredIndexById);
  filteredIndexByIdRef.current = filteredIndexById;

  const isVirtualized = filteredCues.length > SUBTITLE_VIRTUALIZE_THRESHOLD;
  const isVirtualizedRef = useRef(isVirtualized);
  isVirtualizedRef.current = isVirtualized;

  const cueIds = useMemo(() => filteredCues.map((c) => c.id), [filteredCues]);
  const virtualMetrics = useMemo<VirtualRowMetrics | null>(
    () => (isVirtualized ? computeVirtualRowMetrics(cueIds, measuredHeightsRef.current) : null),
    [isVirtualized, cueIds, heightVersion],
  );
  const virtualMetricsRef = useRef<VirtualRowMetrics | null>(virtualMetrics);
  virtualMetricsRef.current = virtualMetrics;

  const virtualWindow = useMemo(() => {
    if (!isVirtualized || !virtualMetrics) {
      return {
        startIdx: 0,
        endIdx: filteredCues.length - 1,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
      };
    }
    return computeVirtualWindow(
      virtualMetrics.offsets,
      virtualMetrics.heights,
      virtualMetrics.totalHeight,
      viewport.scrollTop - viewport.listOffsetTop,
      viewport.viewportHeight,
    );
  }, [
    isVirtualized,
    virtualMetrics,
    filteredCues.length,
    viewport.scrollTop,
    viewport.listOffsetTop,
    viewport.viewportHeight,
  ]);

  const registerRowEl = useCallback((cueId: string, el: HTMLDivElement | null) => {
    const prevEl = rowElsRef.current.get(cueId);
    if (prevEl && prevEl !== el) {
      rowResizeObserverRef.current?.unobserve(prevEl);
      rowElToCueIdRef.current.delete(prevEl);
    }
    if (el) {
      rowElsRef.current.set(cueId, el);
      rowElToCueIdRef.current.set(el, cueId);
      rowResizeObserverRef.current?.observe(el);
    } else {
      rowElsRef.current.delete(cueId);
    }
  }, []);

  const registerFlushTextEdit = useCallback((fn: (() => void) | null, expected?: () => void) => {
    if (fn) {
      flushActiveTextEditRef.current = fn;
    } else if (!expected || flushActiveTextEditRef.current === expected) {
      flushActiveTextEditRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      let anyChanged = false;
      let scrollDelta = 0;
      const container = scrollContainerRef.current;
      const curMetrics = virtualMetricsRef.current;
      const curIdxMap = filteredIndexByIdRef.current;
      const curViewport = viewportRef.current;
      const scrollTopInList = curViewport.scrollTop - curViewport.listOffsetTop;

      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        const cueId = rowElToCueIdRef.current.get(target);
        if (!cueId) continue;
        const rawH =
          entry.borderBoxSize?.[0]?.blockSize ?? target.getBoundingClientRect().height;
        const h = Math.round(rawH);
        if (!(h > 0)) continue;
        const prev = measuredHeightsRef.current.get(cueId);
        if (prev !== undefined && Math.abs(h - prev) < 1) continue;
        const prevEst = prev ?? SUBTITLE_ROW_ESTIMATED_HEIGHT;
        measuredHeightsRef.current.set(cueId, h);
        anyChanged = true;

        if (!isPlayingRef.current && isVirtualizedRef.current && curMetrics) {
          const idx = curIdxMap.get(cueId);
          if (idx !== undefined && idx < curMetrics.offsets.length) {
            const rowBottom = curMetrics.offsets[idx]! + curMetrics.heights[idx]!;
            if (rowBottom <= scrollTopInList) {
              scrollDelta += h - prevEst;
            }
          }
        }
      }

      if (scrollDelta !== 0 && container) {
        container.scrollTop = Math.max(0, container.scrollTop + scrollDelta);
      }

      if (anyChanged && heightBatchRafRef.current === null) {
        heightBatchRafRef.current = requestAnimationFrame(() => {
          heightBatchRafRef.current = null;
          setHeightVersion((v) => v + 1);
        });
      }
    });

    rowResizeObserverRef.current = ro;
    for (const [cueId, el] of rowElsRef.current.entries()) {
      rowElToCueIdRef.current.set(el, cueId);
      ro.observe(el);
    }

    return () => {
      ro.disconnect();
      rowResizeObserverRef.current = null;
      if (heightBatchRafRef.current !== null) {
        cancelAnimationFrame(heightBatchRafRef.current);
        heightBatchRafRef.current = null;
      }
    };
  }, []);

  const hasVisibleRows = filteredCues.length > 0;
  useEffect(() => {
    if (!hasVisibleRows) {
      scrollContainerRef.current = null;
      return;
    }
    const listEl = listItemsRef.current;
    const container = findScrollableAncestor(listEl);
    scrollContainerRef.current = container;
    if (!container) return;

    const syncViewport = () => {
      const nextScrollTop = container.scrollTop;
      const nextViewportHeight = container.clientHeight || 600;
      const nextListOffsetTop = measureListOffsetTop(listItemsRef.current, container);
      setViewport((prev) => {
        if (
          Math.abs(prev.scrollTop - nextScrollTop) < 1 &&
          prev.viewportHeight === nextViewportHeight &&
          prev.listOffsetTop === nextListOffsetTop
        ) {
          return prev;
        }
        return {
          scrollTop: nextScrollTop,
          viewportHeight: nextViewportHeight,
          listOffsetTop: nextListOffsetTop,
        };
      });
    };

    syncViewport();

    const onScroll = () => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        syncViewport();
      });
    };

    container.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncViewport) : null;
    ro?.observe(container);

    return () => {
      container.removeEventListener('scroll', onScroll);
      ro?.disconnect();
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [hasVisibleRows]);

  useLayoutEffect(() => {
    if (!hasVisibleRows) return;
    const container = scrollContainerRef.current ?? findScrollableAncestor(listItemsRef.current);
    if (!container) return;
    scrollContainerRef.current = container;
    const nextListOffsetTop = measureListOffsetTop(listItemsRef.current, container);
    const nextViewportHeight = container.clientHeight || 600;
    setViewport((prev) =>
      prev.listOffsetTop === nextListOffsetTop && prev.viewportHeight === nextViewportHeight
        ? prev
        : { ...prev, listOffsetTop: nextListOffsetTop, viewportHeight: nextViewportHeight },
    );
  }, [
    hasVisibleRows,
    replaceOpen,
    shiftOpen,
    locked,
    isReadOnlyEntrySource,
    captionTracks.length,
    cues.length,
  ]);

  const scrollToCueId = useCallback(
    (cueId: string | null | undefined, preferred: 'auto' | 'smooth' = 'smooth') => {
      if (!cueId) return;
      const idx = filteredIndexByIdRef.current.get(cueId);
      if (idx === undefined) return;
      const container = scrollContainerRef.current ?? findScrollableAncestor(listItemsRef.current);
      if (container) scrollContainerRef.current = container;

      if (!isVirtualizedRef.current) {
        const el = rowElsRef.current.get(cueId);
        scrollSubtitleRowToCenter(el, preferred, container);
        return;
      }

      const metrics = virtualMetricsRef.current;
      if (!container || !metrics || idx >= metrics.offsets.length) return;
      const useCachedViewport = isPlayingRef.current && viewportRef.current.viewportHeight > 0;
      const listOffsetTop = useCachedViewport
        ? viewportRef.current.listOffsetTop
        : listItemsRef.current
          ? measureListOffsetTop(listItemsRef.current, container)
          : viewportRef.current.listOffsetTop;
      const viewportHeight = useCachedViewport
        ? viewportRef.current.viewportHeight
        : container.clientHeight || viewportRef.current.viewportHeight;
      const rowOffset = metrics.offsets[idx]!;
      const rowHeight = metrics.heights[idx]!;
      const maxScrollTop = Math.max(
        0,
        (useCachedViewport
          ? listOffsetTop + metrics.totalHeight
          : Math.max(container.scrollHeight, listOffsetTop + metrics.totalHeight)) -
          viewportHeight,
      );
      const targetTop = computeVirtualCenteredScrollTop(
        listOffsetTop,
        rowOffset,
        rowHeight,
        viewportHeight,
        maxScrollTop,
      );
      const behavior = resolveSubtitleScrollBehavior(
        container.scrollTop,
        targetTop,
        viewportHeight,
        preferred,
      );
      if (behavior === 'auto') {
        container.scrollTop = targetTop;
        const nextViewportHeight = useCachedViewport
          ? viewportHeight
          : container.clientHeight || viewportRef.current.viewportHeight;
        setViewport((prev) =>
          Math.abs(prev.scrollTop - targetTop) < 1 &&
          prev.listOffsetTop === listOffsetTop &&
          prev.viewportHeight === nextViewportHeight
            ? prev
            : { scrollTop: targetTop, viewportHeight: nextViewportHeight, listOffsetTop },
        );
      } else if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top: targetTop, behavior: 'smooth' });
      } else {
        container.scrollTop = targetTop;
      }
    },
    [],
  );

  // Reset inline editing when switching caption tracks
  useEffect(() => {
    setEditingTextId(null);
    setEditingTimeId(null);
    setCaretRequest(null);
  }, [activeTrackId]);

  // Scroll to cue when selected from the timeline/preview/search
  useEffect(() => {
    if (!selectedCueId) {
      prevExternalSelectRef.current = { cueId: null, seq: selectedCueSeq };
      return;
    }
    const prev = prevExternalSelectRef.current;
    const cueChanged = selectedCueId !== prev.cueId;
    const seqChanged = selectedCueSeq !== prev.seq;
    const wasInitial = prev.cueId === null;
    prevExternalSelectRef.current = { cueId: selectedCueId, seq: selectedCueSeq };
    if (!cueChanged && !seqChanged) return;

    const local = localListSelectRef.current;
    if (local && local.cueId === selectedCueId && performance.now() - local.at < 300) {
      localListSelectRef.current = null;
      return;
    }
    localListSelectRef.current = null;

    if (!seqChanged && isPlayingRef.current && selectedCueId === activeCueIdRef.current) {
      return;
    }
    scrollToCueId(selectedCueId, wasInitial ? 'auto' : 'smooth');
  }, [selectedCueId, selectedCueSeq, activeTrackId, scrollToCueId]);

  // Restore scroll position to selected cue when clearing search filter
  useEffect(() => {
    const prevTrimmed = prevSearchQueryRef.current.trim();
    const curTrimmed = searchQuery.trim();
    prevSearchQueryRef.current = searchQuery;
    if (!prevTrimmed || curTrimmed || !selectedCueId) return;
    const rafId = requestAnimationFrame(() => {
      scrollToCueId(selectedCueId, 'auto');
    });
    return () => cancelAnimationFrame(rafId);
  }, [searchQuery, selectedCueId, scrollToCueId]);

  // Auto-follow active cue during playback when not editing or filtering
  useEffect(() => {
    if (
      !followPlayhead ||
      !isPlaying ||
      !activeCueId ||
      editingTextId ||
      editingTimeId ||
      searchQuery.trim()
    ) {
      if (!isPlaying) prevAutoScrollActiveRef.current = null;
      return;
    }
    if (prevAutoScrollActiveRef.current === activeCueId) return;
    prevAutoScrollActiveRef.current = activeCueId;
    scrollToCueId(activeCueId, 'auto');
  }, [followPlayhead, isPlaying, activeCueId, editingTextId, editingTimeId, searchQuery, scrollToCueId]);

  // Track active cue locally during playback to avoid root App re-renders on every cue change;
  // commit selection back to parent once when playback pauses.
  useEffect(() => {
    const prev = prevPlaybackSyncRef.current;
    prevPlaybackSyncRef.current = { isPlaying, activeCueId };
    if (isPlaying) {
      if (
        followPlayhead &&
        activeCueId &&
        !editingTextId &&
        !editingTimeId &&
        !(searchQuery.trim() && !visibleCueIdSet.has(activeCueId)) &&
        !(captionTracks.length > 1 && selectedCueId && !rowNumberById.has(selectedCueId))
      ) {
        lastFollowedActiveCueRef.current = activeCueId;
      }
      return;
    }
    const lastFollowed = lastFollowedActiveCueRef.current;
    lastFollowedActiveCueRef.current = null;
    if (
      prev.isPlaying &&
      followPlayhead &&
      onSelectCue &&
      selectedCueId &&
      lastFollowed &&
      lastFollowed !== selectedCueId &&
      !editingTextId &&
      !editingTimeId
    ) {
      onSelectCue(lastFollowed, { fromPlaybackFollow: true });
    }
  }, [
    activeCueId,
    captionTracks.length,
    editingTextId,
    editingTimeId,
    followPlayhead,
    isPlaying,
    onSelectCue,
    rowNumberById,
    searchQuery,
    selectedCueId,
    visibleCueIdSet,
  ]);

  const replacePreview = useMemo(
    () => buildReplaceUpdates(cues, findText, replaceText),
    [cues, findText, replaceText],
  );

  const handleSelectAndSeek = useCallback(
    (
      cueId: string,
      startMs: number,
      endMs?: number,
      opts?: { preserveFrameIfInsideCue?: boolean },
    ) => {
      localListSelectRef.current = { cueId, at: performance.now() };
      onSelectCue?.(cueId);
      if (opts?.preserveFrameIfInsideCue && !isPlayingRef.current && typeof endMs === 'number') {
        const curMs = getLivePlayheadMs();
        if (curMs >= startMs && curMs < endMs) {
          return;
        }
      }
      const targetFrame = resolveCueSeekFrame(startMs, endMs, fps);
      onSeekFrame?.(targetFrame);
    },
    [fps, getLivePlayheadMs, onSeekFrame, onSelectCue],
  );

  const requestEditWithCaret = useCallback((cueId: string, offset: number) => {
    caretSeqRef.current += 1;
    setEditingTimeId(null);
    setEditingTextId(cueId);
    setCaretRequest({ cueId, offset, seq: caretSeqRef.current });
  }, []);

  const handleStartEditText = useCallback((cueId: string) => {
    setEditingTimeId(null);
    setCaretRequest(null);
    setEditingTextId(cueId);
  }, []);

  const handleCancelEditText = useCallback(() => {
    setEditingTextId(null);
    setCaretRequest(null);
  }, []);

  const handleCommitEditText = useCallback(
    (cueId: string, cueIndex: number, nextText: string, prevText: string) => {
      setEditingTextId((cur) => (cur === cueId ? null : cur));
      setCaretRequest((cur) => (cur?.cueId === cueId ? null : cur));
      const trimmed = nextText.trim();
      if (!trimmed || trimmed === prevText.trim()) return;
      void onUpdateCaptionsRef.current({
        action: 'cue_update',
        captionTrackId: activeTrackId,
        json: {
          cues: [{ cueId: realCueId(cueId), index: cueIndex, text: trimmed }],
        },
      });
    },
    [activeTrackId],
  );

  const handleSwitchEditText = useCallback(
    (cueId: string, startMs: number, endMs: number, caretOffset: number) => {
      if (editingTextIdRef.current && editingTextIdRef.current !== cueId) {
        flushActiveTextEditRef.current?.();
      }
      handleSelectAndSeek(cueId, startMs, endMs, { preserveFrameIfInsideCue: true });
      requestEditWithCaret(cueId, caretOffset);
    },
    [handleSelectAndSeek, requestEditWithCaret],
  );

  const handleSplitAtCaret = useCallback(
    async (
      cueId: string,
      cueIndex: number,
      leftText: string,
      rightText: string,
      splitMs: number,
    ): Promise<boolean> => {
      if (mutatingRef.current || disabled || readOnly) return false;
      mutatingRef.current = true;
      try {
        const res = await onUpdateCaptionsRef.current({
          action: 'cue_split',
          captionTrackId: activeTrackId,
          json: {
            cueId: realCueId(cueId),
            index: cueIndex,
            leftText,
            rightText,
            splitMs,
          },
        });
        if (!res) return false;
        const rightCue =
          typeof res === 'object'
            ? (res.rightCue as { id?: string; start?: number; end?: number } | undefined)
            : undefined;
        if (rightCue?.id) {
          const nextId = rightCue.id;
          localListSelectRef.current = { cueId: nextId, at: performance.now() };
          onSelectCueRef.current?.(nextId);
          if (typeof rightCue.start === 'number') {
            onSeekFrame?.(resolveCueSeekFrame(rightCue.start, rightCue.end, fps));
          }
          requestEditWithCaret(nextId, 0);
          requestAnimationFrame(() => {
            scrollToCueId(nextId, 'auto');
          });
        } else {
          setEditingTextId(null);
          setCaretRequest(null);
        }
        return true;
      } finally {
        mutatingRef.current = false;
      }
    },
    [activeTrackId, disabled, fps, onSeekFrame, readOnly, requestEditWithCaret, scrollToCueId],
  );

  const handleMergeWithNeighborFromEdit = useCallback(
    async (
      cueId: string,
      cueIndex: number,
      neighborCueId: string,
      direction: 'prev' | 'next',
      draftText: string,
    ): Promise<boolean> => {
      if (mutatingRef.current || disabled || readOnly) return false;
      if (searchQueryRef.current.trim() && !visibleCueIdSetRef.current.has(neighborCueId)) {
        onToastRef.current?.(
          tt(
            '当前处于搜索筛选状态，相邻字幕未显示，请先清空搜索再合并',
            'Adjacent cue is hidden by search filter; clear search to merge',
          ),
        );
        return false;
      }
      const curCues = cuesRef.current;
      const curCue = curCues.find((c) => c.id === cueId) ?? curCues[cueIndex];
      const neighborCue = curCues.find((c) => c.id === neighborCueId);
      if (!curCue || !neighborCue) return false;

      const firstCue = direction === 'prev' ? neighborCue : curCue;
      const secondCue = direction === 'prev' ? curCue : neighborCue;
      const leftRaw = direction === 'prev' ? neighborCue.text : draftText;
      const rightRaw = direction === 'prev' ? draftText : neighborCue.text;
      const joined = joinCueTexts(leftRaw, rightRaw);
      if (!joined.mergedText) return false;

      mutatingRef.current = true;
      try {
        const idA = realCueId(firstCue.id);
        const idB = realCueId(secondCue.id);
        const res = await onUpdateCaptionsRef.current({
          action: 'cue_merge',
          captionTrackId: activeTrackId,
          json: {
            ...(idA && idB ? { cueIds: [idA, idB] } : { index: firstCue.index }),
            mergedText: joined.mergedText,
          },
        });
        if (!res) return false;
        const mergedCue =
          typeof res === 'object'
            ? (res.mergedCue as { id?: string; start?: number; end?: number } | undefined)
            : undefined;
        const targetId = mergedCue?.id ?? firstCue.id;
        const caretOffset =
          direction === 'prev' ? joined.joinCaretForBackward : joined.joinCaretForForward;
        localListSelectRef.current = { cueId: targetId, at: performance.now() };
        onSelectCueRef.current?.(targetId);
        const curPlayheadMs = getLivePlayheadMs();
        if (
          mergedCue &&
          typeof mergedCue.start === 'number' &&
          typeof mergedCue.end === 'number' &&
          (curPlayheadMs < mergedCue.start || curPlayheadMs >= mergedCue.end)
        ) {
          onSeekFrame?.(resolveCueSeekFrame(mergedCue.start, mergedCue.end, fps));
        }
        requestEditWithCaret(targetId, caretOffset);
        requestAnimationFrame(() => {
          scrollToCueId(targetId, 'auto');
        });
        return true;
      } finally {
        mutatingRef.current = false;
      }
    },
    [activeTrackId, disabled, fps, getLivePlayheadMs, onSeekFrame, readOnly, requestEditWithCaret, scrollToCueId, tt],
  );

  const handleNavigateAdjacentEdit = useCallback(
    (targetCueId: string, caretOffset: number) => {
      if (searchQueryRef.current.trim() && !visibleCueIdSetRef.current.has(targetCueId)) return;
      const targetCue = cuesRef.current.find((c) => c.id === targetCueId);
      if (!targetCue) return;
      handleSelectAndSeek(targetCue.id, targetCue.startMs, targetCue.endMs);
      requestEditWithCaret(targetCue.id, caretOffset);
      requestAnimationFrame(() => {
        scrollToCueId(targetCue.id, 'auto');
      });
    },
    [handleSelectAndSeek, requestEditWithCaret, scrollToCueId],
  );

  const handleStartEditTime = useCallback((cueId: string) => {
    setEditingTextId(null);
    setCaretRequest(null);
    setEditingTimeId(cueId);
  }, []);

  const handleCancelEditTime = useCallback(() => {
    setEditingTimeId(null);
  }, []);

  const handleCommitEditTime = useCallback(
    (
      cueId: string,
      cueIndex: number,
      startStr: string,
      endStr: string,
      origStartMs: number,
      origEndMs: number,
    ) => {
      setEditingTimeId((cur) => (cur === cueId ? null : cur));
      const parsedStart = parseCueTimeMs(startStr);
      const parsedEnd = parseCueTimeMs(endStr);
      if (parsedStart === null || parsedEnd === null) {
        onToastRef.current?.(
          tt(
            '时间格式无效，请输入如 01:23.4、00:01:23,400 或纯秒数',
            'Invalid time format. Use 01:23.4, 00:01:23,400, or seconds',
          ),
        );
        return;
      }
      if (parsedEnd <= parsedStart) {
        onToastRef.current?.(tt('结束时间必须晚于开始时间', 'End time must be after start time'));
        return;
      }
      const nextEnd = Math.max(parsedStart + minCueMs, parsedEnd);
      if (parsedStart === origStartMs && nextEnd === origEndMs) return;
      void onUpdateCaptionsRef.current({
        action: 'cue_timing',
        captionTrackId: activeTrackId,
        json: {
          cues: [
            {
              cueId: realCueId(cueId),
              index: cueIndex,
              startMs: parsedStart,
              endMs: nextEnd,
            },
          ],
        },
      });
      const curPlayheadMs = getLivePlayheadMs();
      if (curPlayheadMs < parsedStart || curPlayheadMs >= nextEnd) {
        onSeekFrame?.(resolveCueSeekFrame(parsedStart, nextEnd, fps));
      }
    },
    [activeTrackId, fps, getLivePlayheadMs, minCueMs, onSeekFrame, tt],
  );

  const handleSplitCue = useCallback(
    async (
      cueId: string,
      cueIndex: number,
      draftTextOverride?: string,
    ): Promise<boolean> => {
      const curCues = cuesRef.current;
      const target = curCues.find((c) => c.id === cueId) ?? curCues[cueIndex];
      if (!target || disabled || readOnly) return false;
      const sourceText = (draftTextOverride ?? target.text).trim() || target.text;
      const plan = planCueSplitByTime(
        sourceText,
        target.startMs,
        target.endMs,
        getLivePlayheadMs(),
        minHalfMs,
      );
      if (plan.kind === 'too_short') {
        onToastRef.current?.(tt('当前字幕太短，无法继续拆分', 'Caption cue is too short to split'));
        return false;
      }
      if (draftTextOverride !== undefined) {
        return handleSplitAtCaret(
          cueId,
          cueIndex,
          plan.leftText,
          plan.rightText,
          plan.splitMs,
        );
      }
      if (mutatingRef.current) return false;
      mutatingRef.current = true;
      try {
        const res = await onUpdateCaptionsRef.current({
          action: 'cue_split',
          captionTrackId: activeTrackId,
          json: {
            cueId: realCueId(cueId),
            index: cueIndex,
            leftText: plan.leftText,
            rightText: plan.rightText,
            splitMs: plan.splitMs,
          },
        });
        return Boolean(res);
      } finally {
        mutatingRef.current = false;
      }
    },
    [activeTrackId, disabled, getLivePlayheadMs, handleSplitAtCaret, minHalfMs, readOnly, tt],
  );

  const handleMergeNext = useCallback(
    (cueId: string, cueIndex: number, nextCueId: string) => {
      const idA = realCueId(cueId);
      const idB = realCueId(nextCueId);
      void onUpdateCaptionsRef.current({
        action: 'cue_merge',
        captionTrackId: activeTrackId,
        json: idA && idB ? { cueIds: [idA, idB] } : { index: cueIndex },
      });
    },
    [activeTrackId],
  );

  const handleInsertAfter = useCallback(
    (endMs: number) => {
      const startMs = Math.max(0, Math.round(endMs + 100));
      void onUpdateCaptionsRef.current({
        action: 'cue_add',
        captionTrackId: activeTrackId,
        json: { text: tt('新建字幕', 'New caption'), startMs, endMs: startMs + 2000 },
      });
    },
    [activeTrackId, tt],
  );

  const handleDeleteCue = useCallback(
    (cueId: string, cueIndex: number) => {
      if (selectedCueIdRef.current === cueId) onSelectCueRef.current?.(null);
      void onUpdateCaptionsRef.current({
        action: 'cue_remove',
        captionTrackId: activeTrackId,
        json: { cueId: realCueId(cueId), index: cueIndex },
      });
    },
    [activeTrackId],
  );

  const handleAddAtPlayhead = () => {
    if (disabled || locked) return;
    const startMs = frameToCueStartMs(getLivePlayheadFrame(), fps);
    void onUpdateCaptions({
      action: 'cue_add',
      captionTrackId: activeTrackId,
      json: { text: tt('新建字幕', 'New caption'), startMs, endMs: startMs + 2000 },
    });
  };

  const handleImportSrtFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseSrt(text);
      const ok = await onUpdateCaptions({
        action: 'import_srt',
        captionTrackId: activeTrackId,
        json: { srt: text, mode: 'replace' },
      });
      if (ok === false) return;
      onToast?.(
        tt('已导入 {n} 条字幕', 'Imported {n} subtitle cues', { n: parsed.length }),
      );
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConvertReadOnlyToEditable = async () => {
    if (!cues.length || disabled || locked) return;
    try {
      const srt = formatSrt(
        cues.map((c) => ({ text: c.text, start: c.startMs, end: c.endMs })),
      );
      const ok = await onUpdateCaptions({
        action: 'import_srt',
        captionTrackId: activeTrackId,
        json: { srt, mode: 'replace' },
      });
      if (ok === false) return;
      onToast?.(
        tt('已转为可编辑字幕（共 {n} 条）', 'Converted {n} cues for editing', {
          n: cues.length,
        }),
      );
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBatchReplace = async () => {
    if (disabled || readOnly || replacePreview.updates.length === 0) return;
    const ok = await onUpdateCaptions({
      action: 'cue_update',
      captionTrackId: activeTrackId,
      json: { cues: replacePreview.updates },
    });
    if (ok === false) return;
    const undoKey = formatShortcutForDisplay('Mod+Z');
    onToast?.(
      tt(
        '已替换 {count} 处（涉及 {cues} 句），可按 {key} 撤回',
        'Replaced {count} match(es) across {cues} cue(s). Press {key} to undo',
        { count: replacePreview.replacementCount, cues: replacePreview.matchedCues, key: undoKey },
      ),
    );
  };

  const handleApplyShift = async (deltaSecOverride?: number) => {
    if (disabled || readOnly || cues.length === 0) return;
    const secVal =
      typeof deltaSecOverride === 'number'
        ? deltaSecOverride
        : Number(shiftSecInput.trim());
    if (!Number.isFinite(secVal) || secVal === 0) {
      onToast?.(tt('请输入非零平移秒数（如 0.5 或 -0.5）', 'Enter a non-zero shift in seconds'));
      return;
    }
    const deltaMs = Math.round(secVal * 1000);
    const { updates, shiftedCount } = buildTimeShiftUpdates(cues, deltaMs, minCueMs);
    if (updates.length === 0) {
      onToast?.(tt('所有字幕位置未发生变化', 'No cues needed shifting'));
      return;
    }
    const ok = await onUpdateCaptions({
      action: 'cue_update',
      captionTrackId: activeTrackId,
      json: { cues: updates },
    });
    if (ok === false) return;
    const signLabel = secVal > 0 ? `+${secVal}` : `${secVal}`;
    const undoKey = formatShortcutForDisplay('Mod+Z');
    onToast?.(
      tt(
        '已将 {n} 条字幕整体平移 {sec} 秒，可按 {key} 撤回',
        'Shifted {n} cue(s) by {sec}s. Press {key} to undo',
        { n: shiftedCount, sec: signLabel, key: undoKey },
      ),
    );
  };

  const visibleCues = isVirtualized
    ? filteredCues.slice(virtualWindow.startIdx, virtualWindow.endIdx + 1)
    : filteredCues;

  const activeEditingCueId = editingTextId ?? editingTimeId;
  const pinnedEditingEntry = useMemo(() => {
    if (!isVirtualized || !virtualMetrics || !activeEditingCueId) return null;
    const idx = filteredIndexById.get(activeEditingCueId);
    if (idx === undefined) return null;
    if (idx >= virtualWindow.startIdx && idx <= virtualWindow.endIdx) return null;
    const cue = filteredCues[idx];
    if (!cue) return null;
    return {
      cue,
      topPx: virtualMetrics.offsets[idx] ?? 0,
    };
  }, [
    isVirtualized,
    virtualMetrics,
    activeEditingCueId,
    filteredIndexById,
    virtualWindow.startIdx,
    virtualWindow.endIdx,
    filteredCues,
  ]);

  const trimmedSearchQuery = searchQuery.trim();
  const shouldFollowHighlight =
    isPlaying &&
    followPlayhead &&
    Boolean(activeCueId) &&
    !editingTextId &&
    !editingTimeId &&
    !(trimmedSearchQuery && !visibleCueIdSet.has(activeCueId!)) &&
    !(captionTracks.length > 1 && selectedCueId && !rowNumberById.has(selectedCueId));
  const effectiveSelectedCueId = shouldFollowHighlight ? activeCueId : selectedCueId;
  const renderCueRow = (cue: (typeof filteredCues)[number]) => (
    <SubtitleCueRow
      key={cue.id}
      cueId={cue.id}
      cueIndex={cue.index}
      rowNum={rowNumberById.get(cue.id) ?? cue.index + 1}
      text={cue.text}
      highlightQuery={trimmedSearchQuery}
      startMs={cue.startMs}
      endMs={cue.endMs}
      prevCueId={prevCueById.get(cue.id) ?? null}
      nextCueId={nextCueById.get(cue.id) ?? null}
      isSelected={effectiveSelectedCueId === cue.id}
      isActive={activeCueId === cue.id}
      isEditingText={editingTextId === cue.id}
      isAnyEditingText={editingTextId !== null}
      isEditingTime={editingTimeId === cue.id}
      readOnly={readOnly}
      disabled={disabled}
      canSplit={cue.endMs - cue.startMs >= minHalfMs * 2}
      minHalfMs={minHalfMs}
      caretRequest={caretRequest?.cueId === cue.id ? caretRequest : null}
      registerRowEl={registerRowEl}
      registerFlushTextEdit={registerFlushTextEdit}
      onSelectAndSeek={handleSelectAndSeek}
      onStartEditText={handleStartEditText}
      onSwitchEditText={handleSwitchEditText}
      onCommitEditText={handleCommitEditText}
      onCancelEditText={handleCancelEditText}
      onSplitAtCaret={handleSplitAtCaret}
      onMergeWithNeighborFromEdit={handleMergeWithNeighborFromEdit}
      onNavigateAdjacentEdit={handleNavigateAdjacentEdit}
      onStartEditTime={handleStartEditTime}
      onCommitEditTime={handleCommitEditTime}
      onCancelEditTime={handleCancelEditTime}
      onSplit={handleSplitCue}
      onMergeNext={handleMergeNext}
      onInsertAfter={handleInsertAfter}
      onDelete={handleDeleteCue}
      onToast={onToast}
    />
  );

  return (
    <div className={`zrjd-sublist-root${isPlaying ? ' is-playing' : ''}`}>
      <input
        ref={fileInputRef}
        type="file"
        accept=".srt,.vtt,.txt"
        style={{ display: 'none' }}
        onChange={(e) => void handleImportSrtFile(e)}
      />

      {captionTracks.length > 1 && (
        <div className="zrjd-sublist-track-bar">
          <span>{tt('字幕轨', 'Track')}</span>
          <PillSelect
            size="sm"
            className="zrjd-sublist-track-select"
            value={activeTrackId}
            aria-label={tt('字幕轨', 'Track')}
            onChange={(val) => onChangeTrackId(val)}
            options={captionTracks.map((tid) => {
              const name = timeline.tracks[tid]?.name || tid;
              const isLocked = timeline.tracks[tid]?.locked === true;
              return {
                value: tid,
                label: `${name}${isLocked ? ` (${tt('已锁定', 'Locked')})` : ''}`,
              };
            })}
          />
        </div>
      )}

      <div className="zrjd-sublist-toolbar">
        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm"
          disabled={disabled || locked}
          title={tt('在播放头位置新增一句字幕', 'Add cue at playhead')}
          onClick={handleAddAtPlayhead}
        >
          <Plus size={12} />
          <span>{tt('新增', 'Add')}</span>
        </button>

        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm"
          disabled={disabled || locked}
          title={tt('从本地选择 .srt 字幕文件导入', 'Import local .srt subtitle file')}
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload size={12} />
          <span>{tt('导入SRT', 'SRT')}</span>
        </button>

        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm"
          disabled={disabled || locked}
          title={tt('粘贴纯文本逐字稿并自动匹配生成字幕', 'Paste script text and align to audio')}
          onClick={() => setScriptMatchOpen(true)}
        >
          <FileText size={12} />
          <span>{tt('文稿匹配', 'Script')}</span>
        </button>

        {!hideReplaceAction && (
          <button
            type="button"
            className={`zrjd-btn zrjd-btn-sm${replaceOpen ? ' zrjd-btn-primary' : ''}`}
            disabled={disabled || readOnly || cues.length === 0}
            title={tt('批量查找替换字幕错别字', 'Batch find & replace')}
            onClick={() => {
              setReplaceOpen((v) => !v);
              setShiftOpen(false);
            }}
          >
            <ArrowRightLeft size={12} />
            <span>{tt('替换', 'Replace')}</span>
          </button>
        )}

        <button
          type="button"
          className={`zrjd-btn zrjd-btn-sm${shiftOpen ? ' zrjd-btn-primary' : ''}`}
          disabled={disabled || readOnly || cues.length === 0}
          title={tt('整体提前或延后字幕时间', 'Shift all caption timings')}
          onClick={() => {
            setShiftOpen((v) => !v);
            setReplaceOpen(false);
          }}
        >
          <Clock size={12} />
          <span>{tt('平移', 'Shift')}</span>
        </button>

        <button
          type="button"
          className={`zrjd-btn zrjd-btn-sm${followPlayhead ? ' zrjd-btn-primary' : ''}`}
          title={
            followPlayhead
              ? tt('播放时自动滚动跟随当前字幕', 'Auto-scroll during playback: On')
              : tt('已暂停播放跟随滚动', 'Auto-scroll during playback: Off')
          }
          onClick={() => setFollowPlayhead((v) => !v)}
        >
          <Crosshair size={12} />
          <span>{tt('跟随', 'Follow')}</span>
        </button>

        <button
          type="button"
          className={`zrjd-btn zrjd-btn-sm${captionsEnabled ? ' zrjd-btn-primary' : ''}`}
          disabled={disabled || locked}
          title={
            captionsEnabled
              ? tt('当前已开启字幕显示（点击隐藏）', 'Captions visible (click to hide)')
              : tt('当前已隐藏字幕显示（点击开启）', 'Captions hidden (click to show)')
          }
          onClick={() =>
            void onUpdateCaptions({
              action: captionsEnabled ? 'disable' : 'enable',
              captionTrackId: activeTrackId,
            })
          }
        >
          {captionsEnabled ? <Eye size={12} /> : <EyeOff size={12} />}
        </button>
      </div>

      {locked && (
        <div className="zrjd-sublist-notice">
          <Lock size={13} />
          <span>{tt('当前字幕轨已锁定，仅可浏览定位，解锁后可修改', 'Track locked (read-only)')}</span>
        </div>
      )}

      {!locked && isReadOnlyEntrySource && (
        <div className="zrjd-sublist-notice">
          <span>
            {tt(
              '当前字幕来自关联片段原稿，转为独立字幕后即可在列表中修改。',
              'Linked transcript source. Convert to editable cues to modify here.',
            )}
          </span>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
            disabled={disabled}
            onClick={() => void handleConvertReadOnlyToEditable()}
          >
            {tt('转为可编辑', 'Convert')}
          </button>
        </div>
      )}

      {!hideReplaceAction && replaceOpen && !readOnly && (
        <div className="zrjd-sublist-drawer">
          <div className="zrjd-sublist-drawer-row">
            <input
              type="text"
              className="zrjd-input zrjd-input-sm"
              placeholder={tt('查找内容...', 'Find text...')}
              value={findText}
              onChange={(e) => setFindText(e.target.value)}
            />
            <input
              type="text"
              className="zrjd-input zrjd-input-sm"
              placeholder={tt('替换为...', 'Replace with...')}
              value={replaceText}
              onChange={(e) => setReplaceText(e.target.value)}
            />
          </div>
          <div className="zrjd-sublist-drawer-foot">
            <span className="zrjd-sublist-drawer-hint">
              {findText
                ? tt('命中 {count} 处（{cues} 句）', '{count} hit(s) in {cues} cue(s)', {
                    count: replacePreview.replacementCount,
                    cues: replacePreview.matchedCues,
                  })
                : ''}
            </span>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
              disabled={disabled || replacePreview.updates.length === 0}
              onClick={() => void handleBatchReplace()}
            >
              {tt('全部替换', 'Replace All')}
            </button>
          </div>
        </div>
      )}

      {shiftOpen && !readOnly && (
        <div className="zrjd-sublist-drawer">
          <div className="zrjd-sublist-drawer-row">
            <input
              type="number"
              step="0.1"
              className="zrjd-input zrjd-input-sm"
              style={{ flex: 1 }}
              aria-label={tt('平移秒数', 'Shift seconds')}
              title={tt('正数延后，负数提前', '+ delay, - earlier')}
              value={shiftSecInput}
              onChange={(e) => setShiftSecInput(e.target.value)}
            />
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
              disabled={disabled || cues.length === 0}
              onClick={() => void handleApplyShift()}
            >
              {tt('应用平移 (秒)', 'Apply (s)')}
            </button>
          </div>
          <div className="zrjd-sublist-drawer-foot">
            <div className="zrjd-sublist-quick-shifts">
              {[-0.5, -0.1, 0.1, 0.5].map((sec) => (
                <button
                  key={sec}
                  type="button"
                  className="zrjd-chip"
                  disabled={disabled || cues.length === 0}
                  onClick={() => void handleApplyShift(sec)}
                >
                  {sec > 0 ? `+${sec}s` : `${sec}s`}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {cues.length > 0 && (
        <div className="zrjd-sublist-summary">
          <span>
            {searchQuery.trim()
              ? tt('匹配 {shown} / {total} 句', '{shown} of {total} cues', {
                  shown: filteredCues.length,
                  total: cues.length,
                })
              : tt('共 {total} 句字幕', '{total} caption cues', { total: cues.length })}
          </span>
          {overLimitCount > 0 && (
            <span
              className="zrjd-sublist-warn-chip"
              title={tt(
                '建议每句不超过 {limit} 字以保持单行清晰排版',
                'Keep lines ≤ {limit} chars for clean single-line layout',
                { limit: DEFAULT_SUBTITLE_WARN_CHARS },
              )}
            >
              <AlertTriangle size={11} />
              <span>
                {tt('{n} 句超 {limit} 字', '{n} > {limit}c', {
                  n: overLimitCount,
                  limit: DEFAULT_SUBTITLE_WARN_CHARS,
                })}
              </span>
            </span>
          )}
        </div>
      )}

      {cues.length === 0 ? (
        <div className="zrjd-sublist-empty">
          <p className="zrjd-sublist-empty-title">
            {tt('当前字幕轨还没有内容', 'No subtitles on this track yet')}
          </p>
          <p className="zrjd-sublist-empty-desc">
            {tt(
              '你可以直接导入 .srt 字幕文件、语音自动转写，或在当前时间点手动新增。',
              'Import an .srt file, transcribe speech offline, or add a cue at the playhead.',
            )}
          </p>
          <div className="zrjd-sublist-empty-actions">
            {onOpenTranscriptWorkspace && (
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
                disabled={disabled}
                onClick={onOpenTranscriptWorkspace}
              >
                <Mic size={13} />
                <span>{tt('离线语音转字幕', 'Speech to Subtitles')}</span>
              </button>
            )}
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              disabled={disabled || locked}
              onClick={() => setScriptMatchOpen(true)}
            >
              <FileText size={13} />
              <span>{tt('粘贴文稿匹配', 'Match Script Text')}</span>
            </button>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              disabled={disabled || locked}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={13} />
              <span>{tt('导入 .srt 文件', 'Import .srt File')}</span>
            </button>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              disabled={disabled || locked}
              onClick={handleAddAtPlayhead}
            >
              <Plus size={13} />
              <span>{tt('在播放头新建第一条字幕', 'Add First Cue at Playhead')}</span>
            </button>
          </div>
        </div>
      ) : filteredCues.length === 0 ? (
        <div className="zrjd-sublist-empty">
          <p className="zrjd-sublist-empty-desc">
            {tt('没有找到包含「{q}」的字幕。', 'No subtitles matching "{q}".', {
              q: searchQuery.trim(),
            })}
          </p>
        </div>
      ) : (
        <div
          ref={listItemsRef}
          className="zrjd-sublist-items"
          style={
            isVirtualized
              ? {
                  paddingTop: virtualWindow.topSpacerPx,
                  paddingBottom: virtualWindow.bottomSpacerPx,
                }
              : undefined
          }
        >
          {pinnedEditingEntry && (
            <div style={{ position: 'absolute', left: 0, right: 0, top: pinnedEditingEntry.topPx }}>
              {renderCueRow(pinnedEditingEntry.cue)}
            </div>
          )}
          {visibleCues.map(renderCueRow)}
        </div>
      )}

      {scriptMatchOpen && (
        <ScriptCaptionMatchModal
          open={scriptMatchOpen}
          projectId={projectId}
          timeline={timeline}
          activeTrackId={activeTrackId}
          selectedItemId={selectedItemId}
          disabled={disabled || locked}
          onClose={() => setScriptMatchOpen(false)}
          onUpdateCaptions={onUpdateCaptions}
          onSaveItemTranscript={onSaveItemTranscript}
          onSeekFrame={onSeekFrame}
          onToast={onToast}
        />
      )}
    </div>
  );
});
