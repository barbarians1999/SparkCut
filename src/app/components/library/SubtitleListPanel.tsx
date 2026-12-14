import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  Clock,
  Combine,
  Crosshair,
  Eye,
  EyeOff,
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
import type { TimelineDoc, TrackId } from '../../../core/types';
import { useT } from '../../i18n/locale';
import {
  DEFAULT_SUBTITLE_WARN_CHARS,
  buildReplaceUpdates,
  buildTimeShiftUpdates,
  countCueVisibleChars,
  filterCuesByQuery,
  findActiveCueIndex,
  formatCueMs,
  frameToCueStartMs,
  parseCueTimeMs,
  realCueId,
  resolveCueSeekFrame,
} from '../../utils/subtitleListUtils';
import { extractEditableCuesForTrack } from '../timeline/timelineUtils';

export interface SubtitleListPanelProps {
  timeline: TimelineDoc;
  activeTrackId: TrackId;
  captionTracks: readonly TrackId[];
  onChangeTrackId: (trackId: TrackId) => void;
  searchQuery: string;
  playheadFrame: number;
  isPlaying?: boolean;
  disabled: boolean;
  selectedCueId?: string | null;
  onSelectCue?: (cueId: string | null) => void;
  onSeekFrame?: (frame: number) => void;
  onUpdateCaptions: (args: Record<string, unknown>) => Promise<boolean | void>;
  onOpenTranscriptWorkspace?: () => void;
  onToast?: (msg: string) => void;
}

interface SubtitleCueRowProps {
  cueId: string;
  cueIndex: number;
  rowNum: number;
  text: string;
  startMs: number;
  endMs: number;
  nextCueId: string | null;
  isSelected: boolean;
  isActive: boolean;
  isEditingText: boolean;
  isEditingTime: boolean;
  readOnly: boolean;
  disabled: boolean;
  canSplit: boolean;
  registerRowEl: (cueId: string, el: HTMLDivElement | null) => void;
  onSelectAndSeek: (cueId: string, startMs: number, endMs?: number) => void;
  onStartEditText: (cueId: string) => void;
  onCommitEditText: (cueId: string, cueIndex: number, nextText: string, prevText: string) => void;
  onCancelEditText: () => void;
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
  onSplit: (cueId: string, cueIndex: number) => void;
  onMergeNext: (cueId: string, cueIndex: number, nextCueId: string) => void;
  onInsertAfter: (endMs: number) => void;
  onDelete: (cueId: string, cueIndex: number) => void;
}

const SubtitleCueRow = memo(function SubtitleCueRow({
  cueId,
  cueIndex,
  rowNum,
  text,
  startMs,
  endMs,
  nextCueId,
  isSelected,
  isActive,
  isEditingText,
  isEditingTime,
  readOnly,
  disabled,
  canSplit,
  registerRowEl,
  onSelectAndSeek,
  onStartEditText,
  onCommitEditText,
  onCancelEditText,
  onStartEditTime,
  onCommitEditTime,
  onCancelEditTime,
  onSplit,
  onMergeNext,
  onInsertAfter,
  onDelete,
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

  useEffect(() => {
    if (isEditingText) {
      textCommittedRef.current = false;
      setDraftText(text);
    }
  }, [isEditingText, text]);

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

  const commitTextOnce = () => {
    if (textCommittedRef.current) return;
    textCommittedRef.current = true;
    onCommitEditText(cueId, cueIndex, draftText, text);
  };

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

  return (
    <div
      ref={(el) => registerRowEl(cueId, el)}
      className={`zrjd-sublist-row${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`}
      tabIndex={0}
      onClick={() => onSelectAndSeek(cueId, startMs, endMs)}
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
                onSelectAndSeek(cueId, startMs, endMs);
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
              title={tt('拆分为两句', 'Split cue')}
              onClick={() => onSplit(cueId, cueIndex)}
            >
              <Scissors size={12} />
            </button>
            <button
              type="button"
              className="zrjd-sublist-icon-btn"
              disabled={!nextCueId}
              title={tt('与下一句合并', 'Merge with next')}
              onClick={() => {
                if (nextCueId) onMergeNext(cueId, cueIndex, nextCueId);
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
          className="zrjd-textarea zrjd-sublist-inline-textarea"
          rows={Math.min(4, Math.max(2, draftText.split('\n').length))}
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
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              commitTextOnce();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              textCommittedRef.current = true;
              onCancelEditText();
            }
          }}
        />
      ) : (
        <div
          className={`zrjd-sublist-text${actionsDisabled ? ' is-readonly' : ''}`}
          title={
            actionsDisabled
              ? text
              : tt('单击定位，双击修改文字（Enter 保存 / Shift+Enter 换行）', 'Click to seek, double-click to edit text')
          }
          onClick={(e) => {
            e.stopPropagation();
            if (isSelected && !actionsDisabled) {
              if (!isActive) {
                onSelectAndSeek(cueId, startMs, endMs);
              }
              onStartEditText(cueId);
            } else {
              onSelectAndSeek(cueId, startMs, endMs);
            }
          }}
          onDoubleClick={(e) => {
            if (actionsDisabled) return;
            e.stopPropagation();
            onSelectAndSeek(cueId, startMs, endMs);
            onStartEditText(cueId);
          }}
        >
          {text}
        </div>
      )}
    </div>
  );
});

export function SubtitleListPanel({
  timeline,
  activeTrackId,
  captionTracks,
  onChangeTrackId,
  searchQuery,
  playheadFrame,
  isPlaying = false,
  disabled,
  selectedCueId = null,
  onSelectCue,
  onSeekFrame,
  onUpdateCaptions,
  onOpenTranscriptWorkspace,
  onToast,
}: SubtitleListPanelProps) {
  const { tt } = useT();
  const fps = Math.max(1, timeline.fps);
  const frameMs = 1000 / fps;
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

  const nextCueById = useMemo(() => {
    const map = new Map<string, string | null>();
    cues.forEach((c, idx) => {
      map.set(c.id, idx + 1 < cues.length ? cues[idx + 1]!.id : null);
    });
    return map;
  }, [cues]);

  const overLimitCount = useMemo(
    () => cues.filter((c) => countCueVisibleChars(c.text) > DEFAULT_SUBTITLE_WARN_CHARS).length,
    [cues],
  );

  const playheadMs = (playheadFrame * 1000) / fps;
  const activeCueIdx = useMemo(() => findActiveCueIndex(cues, playheadMs), [cues, playheadMs]);
  const activeCueId = activeCueIdx >= 0 ? cues[activeCueIdx]!.id : null;

  const [followPlayhead, setFollowPlayhead] = useState(true);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [shiftOpen, setShiftOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [shiftSecInput, setShiftSecInput] = useState('0.5');
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [editingTimeId, setEditingTimeId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const rowElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const prevExternalSelectedRef = useRef<string | null>(null);
  const prevAutoScrollActiveRef = useRef<string | null>(null);
  const suppressNextSelectedScrollRef = useRef(false);

  const registerRowEl = useCallback((cueId: string, el: HTMLDivElement | null) => {
    if (el) {
      rowElsRef.current.set(cueId, el);
    } else {
      rowElsRef.current.delete(cueId);
    }
  }, []);

  // Reset inline editing when switching caption tracks
  useEffect(() => {
    setEditingTextId(null);
    setEditingTimeId(null);
  }, [activeTrackId]);

  // Scroll to cue when selected from the timeline
  useEffect(() => {
    if (!selectedCueId || selectedCueId === prevExternalSelectedRef.current) {
      prevExternalSelectedRef.current = selectedCueId ?? null;
      return;
    }
    prevExternalSelectedRef.current = selectedCueId;
    if (suppressNextSelectedScrollRef.current) {
      suppressNextSelectedScrollRef.current = false;
      return;
    }
    const el = rowElsRef.current.get(selectedCueId);
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedCueId]);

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
    const el = rowElsRef.current.get(activeCueId);
    el?.scrollIntoView({ block: 'nearest' });
  }, [followPlayhead, isPlaying, activeCueId, editingTextId, editingTimeId, searchQuery]);

  const replacePreview = useMemo(
    () => buildReplaceUpdates(cues, findText, replaceText),
    [cues, findText, replaceText],
  );

  const handleSelectAndSeek = useCallback(
    (cueId: string, startMs: number, endMs?: number) => {
      suppressNextSelectedScrollRef.current = true;
      onSelectCue?.(cueId);
      const targetFrame = resolveCueSeekFrame(startMs, endMs, fps);
      onSeekFrame?.(targetFrame);
    },
    [fps, onSeekFrame, onSelectCue],
  );

  const handleStartEditText = useCallback((cueId: string) => {
    setEditingTimeId(null);
    setEditingTextId(cueId);
  }, []);

  const handleCancelEditText = useCallback(() => {
    setEditingTextId(null);
  }, []);

  const handleCommitEditText = useCallback(
    (cueId: string, cueIndex: number, nextText: string, prevText: string) => {
      setEditingTextId((cur) => (cur === cueId ? null : cur));
      const trimmed = nextText.trim();
      if (!trimmed || trimmed === prevText.trim()) return;
      void onUpdateCaptions({
        action: 'cue_update',
        captionTrackId: activeTrackId,
        json: {
          cues: [{ cueId: realCueId(cueId), index: cueIndex, text: trimmed }],
        },
      });
    },
    [activeTrackId, onUpdateCaptions],
  );

  const handleStartEditTime = useCallback((cueId: string) => {
    setEditingTextId(null);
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
        onToast?.(
          tt(
            '时间格式无效，请输入如 01:23.4、00:01:23,400 或纯秒数',
            'Invalid time format. Use 01:23.4, 00:01:23,400, or seconds',
          ),
        );
        return;
      }
      if (parsedEnd <= parsedStart) {
        onToast?.(tt('结束时间必须晚于开始时间', 'End time must be after start time'));
        return;
      }
      const nextEnd = Math.max(parsedStart + minCueMs, parsedEnd);
      if (parsedStart === origStartMs && nextEnd === origEndMs) return;
      void onUpdateCaptions({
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
      if (playheadMs < parsedStart || playheadMs >= nextEnd) {
        onSeekFrame?.(resolveCueSeekFrame(parsedStart, nextEnd, fps));
      }
    },
    [activeTrackId, fps, minCueMs, onSeekFrame, onToast, onUpdateCaptions, playheadMs, tt],
  );

  const handleSplitCue = useCallback(
    (cueId: string, cueIndex: number) => {
      const target = cues.find((c) => c.id === cueId);
      if (target && target.endMs - target.startMs < minCueMs) {
        onToast?.(tt('当前字幕太短，无法继续拆分', 'Caption cue is too short to split'));
        return;
      }
      void onUpdateCaptions({
        action: 'cue_split',
        captionTrackId: activeTrackId,
        json: { cueId: realCueId(cueId), index: cueIndex },
      });
    },
    [activeTrackId, cues, minCueMs, onToast, onUpdateCaptions, tt],
  );

  const handleMergeNext = useCallback(
    (cueId: string, cueIndex: number, nextCueId: string) => {
      const idA = realCueId(cueId);
      const idB = realCueId(nextCueId);
      void onUpdateCaptions({
        action: 'cue_merge',
        captionTrackId: activeTrackId,
        json: idA && idB ? { cueIds: [idA, idB] } : { index: cueIndex },
      });
    },
    [activeTrackId, onUpdateCaptions],
  );

  const handleInsertAfter = useCallback(
    (endMs: number) => {
      const startMs = Math.max(0, Math.round(endMs + 100));
      void onUpdateCaptions({
        action: 'cue_add',
        captionTrackId: activeTrackId,
        json: { text: tt('新建字幕', 'New caption'), startMs, endMs: startMs + 2000 },
      });
    },
    [activeTrackId, onUpdateCaptions, tt],
  );

  const handleDeleteCue = useCallback(
    (cueId: string, cueIndex: number) => {
      if (selectedCueId === cueId) onSelectCue?.(null);
      void onUpdateCaptions({
        action: 'cue_remove',
        captionTrackId: activeTrackId,
        json: { cueId: realCueId(cueId), index: cueIndex },
      });
    },
    [activeTrackId, onSelectCue, onUpdateCaptions, selectedCueId],
  );

  const handleAddAtPlayhead = () => {
    if (disabled || locked) return;
    const startMs = frameToCueStartMs(playheadFrame, fps);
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

  return (
    <div className="zrjd-sublist-root">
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

      {replaceOpen && !readOnly && (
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
        <div className="zrjd-sublist-items">
          {filteredCues.map((cue) => (
            <SubtitleCueRow
              key={cue.id}
              cueId={cue.id}
              cueIndex={cue.index}
              rowNum={rowNumberById.get(cue.id) ?? cue.index + 1}
              text={cue.text}
              startMs={cue.startMs}
              endMs={cue.endMs}
              nextCueId={nextCueById.get(cue.id) ?? null}
              isSelected={selectedCueId === cue.id}
              isActive={activeCueId === cue.id}
              isEditingText={editingTextId === cue.id}
              isEditingTime={editingTimeId === cue.id}
              readOnly={readOnly}
              disabled={disabled}
              canSplit={cue.endMs - cue.startMs >= minCueMs}
              registerRowEl={registerRowEl}
              onSelectAndSeek={handleSelectAndSeek}
              onStartEditText={handleStartEditText}
              onCommitEditText={handleCommitEditText}
              onCancelEditText={handleCancelEditText}
              onStartEditTime={handleStartEditTime}
              onCommitEditTime={handleCommitEditTime}
              onCancelEditTime={handleCancelEditTime}
              onSplit={handleSplitCue}
              onMergeNext={handleMergeNext}
              onInsertAfter={handleInsertAfter}
              onDelete={handleDeleteCue}
            />
          ))}
        </div>
      )}
    </div>
  );
}
