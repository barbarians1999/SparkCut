import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { Combine, Pencil, Plus, Scissors, Trash2 } from 'lucide-react';
import type { TimelineDoc, TrackId } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { frameToCueStartMs } from '../../utils/subtitleListUtils';
import {
  computeCaptionSeamRollResult,
  computeTimelineBlockWidthPx,
  extractEditableCuesForTrack,
  findNearestSnap,
  insertFrameIntoSortedTargets,
  rangeIntersectsWindow,
  type EditableCaptionCue,
  type TimelineFrameWindow,
} from './timelineUtils';

export interface CaptionTrackLaneProps {
  timeline: TimelineDoc;
  trackId: TrackId;
  playheadFrame?: number;
  getPlayheadFrame?: () => number;
  pxPerFrame: number;
  visibleWindow: TimelineFrameWindow;
  locked: boolean;
  snapping: boolean;
  snapTargets: readonly number[];
  selectedCueId: string | null;
  disabled?: boolean;
  onSelectCue: (cueId: string | null) => void;
  onSnapGuideChange?: (frame: number | null) => void;
  onRunTool?: (toolName: string, args: Record<string, unknown>) => Promise<void>;
  onToast?: (msg: string) => void;
}

interface CuePreviewState {
  overrides: Record<string, { startMs: number; endMs: number }>;
  activeSeamKey?: string;
}

export const CaptionTrackLane = memo(function CaptionTrackLane({
  timeline,
  trackId,
  playheadFrame = 0,
  getPlayheadFrame,
  pxPerFrame,
  visibleWindow,
  locked,
  snapping,
  snapTargets,
  selectedCueId,
  disabled = false,
  onSelectCue,
  onSnapGuideChange,
  onRunTool,
  onToast,
}: CaptionTrackLaneProps) {
  const { tt } = useT();
  const fps = Math.max(1, timeline.fps);
  const frameMs = 1000 / fps;
  const minCueMs = Math.max(40, Math.ceil(2 * frameMs));

  const cues = useMemo(() => extractEditableCuesForTrack(timeline, trackId), [timeline, trackId]);
  const [preview, setPreview] = useState<CuePreviewState | null>(null);
  const [editingCueId, setEditingCueId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const editingComposingRef = useRef(false);
  const [cueMenu, setCueMenu] = useState<{
    cue: EditableCaptionCue;
    nextCue?: EditableCaptionCue;
    x: number;
    y: number;
  } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState({ left: 0, top: 0 });
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    if (!cueMenu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    setMenuPos({
      left: Math.max(8, Math.min(cueMenu.x, window.innerWidth - rect.width - 8)),
      top: Math.max(8, Math.min(cueMenu.y, window.innerHeight - rect.height - 8)),
    });
  }, [cueMenu]);

  useEffect(() => {
    if (!cueMenu) return;
    const onDown = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setCueMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCueMenu(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [cueMenu]);

  const realCueId = (id: string): string | undefined =>
    id.startsWith('cue-idx-') ? undefined : id;

  const commitCueUpdates = async (
    updates: Array<{ cueId?: string; index: number; startMs?: number; endMs?: number; text?: string }>,
  ) => {
    if (!onRunTool) return;
    await onRunTool('edit_captions', {
      action: 'cue_update',
      captionTrackId: trackId,
      json: { cues: updates },
    });
  };

  const handleCueDrag = (
    e: ReactMouseEvent<HTMLDivElement>,
    cueIdx: number,
    mode: 'move' | 'trim-left' | 'trim-right',
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const cue = cues[cueIdx];
    if (!cue) return;
    onSelectCue(cue.id);
    if (disabled || locked) {
      if (locked) onToast?.(tt('字幕轨已锁定，无法修改', 'Caption track is locked'));
      return;
    }

    const originX = e.clientX;
    const origStart = cue.startMs;
    const origEnd = cue.endMs;
    const origDur = Math.max(minCueMs, origEnd - origStart);
    const prevCue = cueIdx > 0 ? cues[cueIdx - 1] : undefined;
    const nextCue = cueIdx + 1 < cues.length ? cues[cueIdx + 1] : undefined;
    const thresholdFrames = Math.max(2, Math.round(8 / Math.max(1e-4, pxPerFrame)));
    const dragSnapTargets = snapping
      ? insertFrameIntoSortedTargets(snapTargets, getPlayheadFrame ? getPlayheadFrame() : playheadFrame)
      : snapTargets;

    let latestOverrides: Record<string, { startMs: number; endMs: number }> = {
      [cue.id]: { startMs: origStart, endMs: origEnd },
    };

    const schedulePreview = (ov: Record<string, { startMs: number; endMs: number }>, guide: number | null) => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        setPreview({ overrides: ov });
        onSnapGuideChange?.(guide);
      });
    };

    let dragStarted = false;

    const onMove = (ev: MouseEvent) => {
      if (!dragStarted) {
        if (Math.abs(ev.clientX - originX) < 3) return;
        dragStarted = true;
      }
      const rawDeltaFrames = (ev.clientX - originX) / Math.max(1e-4, pxPerFrame);
      const rawDeltaMs = Math.round(rawDeltaFrames * frameMs);
      let guide: number | null = null;
      const nextOv: Record<string, { startMs: number; endMs: number }> = {};

      if (mode === 'move') {
        let candStart = Math.max(0, origStart + rawDeltaMs);
        if (snapping) {
          const candStartFrame = Math.round(candStart / frameMs);
          const candEndFrame = Math.round((candStart + origDur) / frameMs);
          const snap = findNearestSnap(dragSnapTargets, [candStartFrame, candEndFrame], thresholdFrames);
          if (snap.guideFrame !== null) {
            candStart = Math.max(0, Math.round((candStartFrame + snap.delta) * frameMs));
            guide = snap.guideFrame;
          }
        }
        // Prevent overlapping adjacent cues on drag
        if (prevCue && candStart < prevCue.endMs) candStart = prevCue.endMs;
        if (nextCue && candStart + origDur > nextCue.startMs) {
          candStart = Math.max(prevCue?.endMs ?? 0, nextCue.startMs - origDur);
        }
        nextOv[cue.id] = { startMs: candStart, endMs: candStart + origDur };
      } else if (mode === 'trim-left') {
        const minAllowedStart = prevCue ? prevCue.endMs : 0;
        const maxAllowedStart = origEnd - minCueMs;
        let candStart = Math.max(minAllowedStart, Math.min(maxAllowedStart, origStart + rawDeltaMs));
        if (snapping) {
          const candFrame = Math.round(candStart / frameMs);
          const snap = findNearestSnap(dragSnapTargets, [candFrame], thresholdFrames);
          if (snap.guideFrame !== null) {
            candStart = Math.max(
              minAllowedStart,
              Math.min(maxAllowedStart, Math.round((candFrame + snap.delta) * frameMs)),
            );
            guide = snap.guideFrame;
          }
        }
        nextOv[cue.id] = { startMs: candStart, endMs: origEnd };
      } else {
        const minAllowedEnd = origStart + minCueMs;
        const maxAllowedEnd = nextCue ? nextCue.startMs : Number.POSITIVE_INFINITY;
        let candEnd = Math.max(minAllowedEnd, Math.min(maxAllowedEnd, origEnd + rawDeltaMs));
        if (snapping) {
          const candFrame = Math.round(candEnd / frameMs);
          const snap = findNearestSnap(dragSnapTargets, [candFrame], thresholdFrames);
          if (snap.guideFrame !== null) {
            candEnd = Math.max(
              minAllowedEnd,
              Math.min(maxAllowedEnd, Math.round((candFrame + snap.delta) * frameMs)),
            );
            guide = snap.guideFrame;
          }
        }
        nextOv[cue.id] = { startMs: origStart, endMs: candEnd };
      }

      latestOverrides = nextOv;
      schedulePreview(nextOv, guide);
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      setPreview(null);
      onSnapGuideChange?.(null);

      const updates: Array<{ cueId?: string; index: number; startMs: number; endMs: number }> = [];
      for (const [cid, range] of Object.entries(latestOverrides)) {
        const target = cues.find((c) => c.id === cid);
        if (!target) continue;
        if (
          Math.round(range.startMs) !== Math.round(target.startMs) ||
          Math.round(range.endMs) !== Math.round(target.endMs)
        ) {
          const rid = realCueId(target.id);
          const safeStartMs = Math.max(0, Math.round(range.startMs));
          updates.push({
            ...(rid ? { cueId: rid } : {}),
            index: target.index,
            startMs: safeStartMs,
            endMs: Math.max(safeStartMs + 1, Math.round(range.endMs)),
          });
        }
      }
      if (updates.length > 0) {
        void commitCueUpdates(updates);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleCueSeamDrag = (
    e: ReactMouseEvent<HTMLDivElement>,
    leftIdx: number,
    rightIdx: number,
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const leftCue = cues[leftIdx];
    const rightCue = cues[rightIdx];
    if (!leftCue || !rightCue) return;
    onSelectCue(leftCue.id);
    if (disabled || locked) {
      if (locked) onToast?.(tt('字幕轨已锁定，无法修改', 'Caption track is locked'));
      return;
    }

    const seamKey = `${leftCue.id}:${rightCue.id}`;
    const originX = e.clientX;
    const thresholdFrames = Math.max(2, Math.round(8 / Math.max(1e-4, pxPerFrame)));
    const dragSnapTargets = snapping
      ? insertFrameIntoSortedTargets(snapTargets, getPlayheadFrame ? getPlayheadFrame() : playheadFrame)
      : snapTargets;

    let latestOverrides: Record<string, { startMs: number; endMs: number }> = {
      [leftCue.id]: { startMs: leftCue.startMs, endMs: leftCue.endMs },
      [rightCue.id]: { startMs: rightCue.startMs, endMs: rightCue.endMs },
    };
    let dragStarted = false;

    const onMove = (ev: MouseEvent) => {
      if (!dragStarted) {
        if (Math.abs(ev.clientX - originX) < 3) return;
        dragStarted = true;
      }
      const rawDeltaFrames = (ev.clientX - originX) / Math.max(1e-4, pxPerFrame);
      const rawDeltaMs = Math.round(rawDeltaFrames * frameMs);
      let res = computeCaptionSeamRollResult(leftCue, rightCue, rawDeltaMs, minCueMs);
      let guide: number | null = null;
      if (snapping) {
        const candFrame = Math.round(res.cutMs / frameMs);
        const snap = findNearestSnap(dragSnapTargets, [candFrame], thresholdFrames);
        if (snap.guideFrame !== null) {
          const snappedDeltaMs = Math.round((candFrame + snap.delta) * frameMs) - leftCue.endMs;
          const snappedRes = computeCaptionSeamRollResult(leftCue, rightCue, snappedDeltaMs, minCueMs);
          if (!snappedRes.clamped) {
            res = snappedRes;
            guide = snap.guideFrame;
          }
        }
      }
      const nextOv: Record<string, { startMs: number; endMs: number }> = {
        [leftCue.id]: { startMs: leftCue.startMs, endMs: res.leftEndMs },
        [rightCue.id]: { startMs: res.rightStartMs, endMs: rightCue.endMs },
      };
      latestOverrides = nextOv;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        setPreview({ overrides: nextOv, activeSeamKey: seamKey });
        onSnapGuideChange?.(guide);
      });
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      setPreview(null);
      onSnapGuideChange?.(null);

      if (!dragStarted) return;
      const updates: Array<{ cueId?: string; index: number; startMs: number; endMs: number }> = [];
      for (const target of [leftCue, rightCue]) {
        const range = latestOverrides[target.id];
        if (!range) continue;
        if (
          Math.round(range.startMs) !== Math.round(target.startMs) ||
          Math.round(range.endMs) !== Math.round(target.endMs)
        ) {
          const rid = realCueId(target.id);
          const safeStartMs = Math.max(0, Math.round(range.startMs));
          updates.push({
            ...(rid ? { cueId: rid } : {}),
            index: target.index,
            startMs: safeStartMs,
            endMs: Math.max(safeStartMs + 1, Math.round(range.endMs)),
          });
        }
      }
      if (updates.length > 0) {
        void commitCueUpdates(updates);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const commitInlineText = async (cue: EditableCaptionCue) => {
    const trimmed = editingText.trim();
    setEditingCueId(null);
    if (!trimmed || trimmed === cue.text) return;
    const rid = realCueId(cue.id);
    await commitCueUpdates([
      { ...(rid ? { cueId: rid } : {}), index: cue.index, text: trimmed },
    ]);
  };

  const splitCue = async (cue: EditableCaptionCue) => {
    if (!onRunTool) return;
    const curFrame = getPlayheadFrame ? getPlayheadFrame() : playheadFrame;
    const playheadMs = Math.round(curFrame * frameMs);
    const midMs = Math.round((cue.startMs + cue.endMs) / 2);
    const splitMs =
      playheadMs > cue.startMs + minCueMs && playheadMs < cue.endMs - minCueMs
        ? playheadMs
        : midMs;
    if (splitMs <= cue.startMs + 20 || splitMs >= cue.endMs - 20) {
      onToast?.(tt('当前字幕太短，无法继续拆分', 'Caption cue is too short to split'));
      return;
    }
    const chars = [...cue.text];
    const ratio = (splitMs - cue.startMs) / Math.max(1, cue.endMs - cue.startMs);
    const splitCharIndex =
      chars.length >= 2
        ? Math.max(1, Math.min(chars.length - 1, Math.round(chars.length * ratio)))
        : undefined;
    const rid = realCueId(cue.id);
    await onRunTool('edit_captions', {
      action: 'cue_split',
      captionTrackId: trackId,
      ...(rid ? { cueId: rid } : {}),
      index: cue.index,
      splitMs,
      ...(typeof splitCharIndex === 'number' ? { splitCharIndex } : {}),
      json: {
        ...(rid ? { cueId: rid } : {}),
        index: cue.index,
        splitMs,
        ...(typeof splitCharIndex === 'number' ? { splitCharIndex } : {}),
      },
    });
  };

  const mergeWithNext = async (cue: EditableCaptionCue, nextCue: EditableCaptionCue) => {
    if (!onRunTool) return;
    const rid1 = realCueId(cue.id);
    const rid2 = realCueId(nextCue.id);
    const payload =
      rid1 && rid2
        ? { cueIds: [rid1, rid2] }
        : { ...(rid1 ? { cueId: rid1 } : {}), index: cue.index };
    await onRunTool('edit_captions', {
      action: 'cue_merge',
      captionTrackId: trackId,
      ...payload,
      json: payload,
    });
  };

  const deleteCue = async (cue: EditableCaptionCue) => {
    if (!onRunTool) return;
    const rid = realCueId(cue.id);
    await onRunTool('edit_captions', {
      action: 'cue_remove',
      captionTrackId: trackId,
      json: {
        ...(rid ? { cueId: rid } : {}),
        index: cue.index,
      },
    });
    if (selectedCueId === cue.id) onSelectCue(null);
  };

  const addCueAtFrame = async (frame: number) => {
    if (disabled || locked || !onRunTool) return;
    const startMs = frameToCueStartMs(frame, fps);
    await onRunTool('edit_captions', {
      action: 'cue_add',
      captionTrackId: trackId,
      json: { text: tt('新建字幕', 'New caption'), startMs, endMs: startMs + 2000 },
    });
  };

  return (
    <div
      className="zrjd-caption-lane-inner"
      onDoubleClick={(e) => {
        if (disabled || locked) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const frame = Math.max(0, Math.round((e.clientX - rect.left) / Math.max(1e-4, pxPerFrame)));
        void addCueAtFrame(frame);
      }}
      title={disabled || locked ? undefined : tt('双击添加字幕句块', 'Double-click to add caption cue')}
    >

      {cues.map((cue, idx) => {
        const ov = preview?.overrides[cue.id];
        const effStartMs = ov?.startMs ?? cue.startMs;
        const effEndMs = ov?.endMs ?? cue.endMs;
        const startFrame = effStartMs / frameMs;
        const rawDurFrames = Math.max(0, (effEndMs - effStartMs) / frameMs);
        if (!rangeIntersectsWindow(startFrame, Math.max(1, rawDurFrames), visibleWindow)) {
          return null;
        }
        const nextCue = idx + 1 < cues.length ? cues[idx + 1] : undefined;
        const nextStartMs = nextCue
          ? (preview?.overrides[nextCue.id]?.startMs ?? nextCue.startMs)
          : undefined;
        const leftPx = startFrame * pxPerFrame;
        const rawWidthPx = rawDurFrames * pxPerFrame;
        const nextLeftPx =
          nextStartMs !== undefined ? (nextStartMs / frameMs) * pxPerFrame : undefined;
        const widthPx = computeTimelineBlockWidthPx(leftPx, rawWidthPx, nextLeftPx, 2);
        const isCompactCue = widthPx < 24;
        const isNarrowCue = widthPx < 10;
        const isHairlineCue = widthPx < 4;
        const isSelected = selectedCueId === cue.id;
        const isEditing = editingCueId === cue.id;

        return (
          <div
            key={cue.id}
            className={`zrjd-caption-track-cue${isSelected ? ' selected' : ''}${
              isEditing ? ' is-editing' : ''
            }`}
            data-compact-cue={isCompactCue ? 'true' : undefined}
            data-narrow-cue={isNarrowCue ? 'true' : undefined}
            data-hairline-cue={isHairlineCue ? 'true' : undefined}
            style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
            title={cue.text}
            onMouseDown={(e) => {
              if (e.button !== 0 || isEditing) return;
              handleCueDrag(e, idx, 'move');
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (disabled || locked) return;
              setEditingCueId(cue.id);
              setEditingText(cue.text);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onSelectCue(cue.id);
              setCueMenu({ cue, nextCue, x: e.clientX, y: e.clientY });
            }}
          >
            {!locked && widthPx >= 12 && (
              <div
                className="zrjd-caption-cue-handle left"
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.stopPropagation();
                  handleCueDrag(e, idx, 'trim-left');
                }}
              />
            )}

            {isEditing ? (
              <input
                autoFocus
                className="zrjd-caption-inline-input"
                value={editingText}
                onChange={(e) => setEditingText(e.target.value)}
                onMouseDown={(e) => e.stopPropagation()}
                onCompositionStart={() => {
                  editingComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  editingComposingRef.current = false;
                }}
                onBlur={() => void commitInlineText(cue)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || editingComposingRef.current || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void commitInlineText(cue);
                  } else if (e.key === 'Escape') {
                    setEditingCueId(null);
                  }
                }}
              />
            ) : !isNarrowCue ? (
              <span className="zrjd-caption-cue-text">{cue.text}</span>
            ) : null}

            {!locked && widthPx >= 12 && (
              <div
                className="zrjd-caption-cue-handle right"
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.stopPropagation();
                  handleCueDrag(e, idx, 'trim-right');
                }}
              />
            )}
          </div>
        );
      })}

      {!disabled &&
        !locked &&
        cues.map((cue, idx) => {
          const nextCue = idx + 1 < cues.length ? cues[idx + 1] : undefined;
          if (!nextCue) return null;
          const leftOv = preview?.overrides[cue.id];
          const rightOv = preview?.overrides[nextCue.id];
          const leftStartMs = leftOv?.startMs ?? cue.startMs;
          const leftEndMs = leftOv?.endMs ?? cue.endMs;
          const rightStartMs = rightOv?.startMs ?? nextCue.startMs;
          const rightEndMs = rightOv?.endMs ?? nextCue.endMs;
          if (Math.abs(rightStartMs - leftEndMs) > frameMs * 1.5) return null;
          const cutFrame = leftEndMs / frameMs;
          if (!rangeIntersectsWindow(cutFrame, 1, visibleWindow)) return null;
          const seamKey = `${cue.id}:${nextCue.id}`;
          const isRollingThisSeam = preview?.activeSeamKey === seamKey;
          const leftWidthPx = Math.max(0, (leftEndMs - leftStartMs) / frameMs) * pxPerFrame;
          const rightWidthPx = Math.max(0, (rightEndMs - rightStartMs) / frameMs) * pxPerFrame;
          if (!isRollingThisSeam && (leftWidthPx < 12 || rightWidthPx < 12)) return null;
          return (
            <div
              key={seamKey}
              className={`zrjd-clip-seam-handle is-caption-seam${isRollingThisSeam ? ' is-active' : ''}`}
              data-seam-handle="true"
              data-caption-seam="true"
              style={{ left: `${cutFrame * pxPerFrame}px` }}
              title={tt('拖动同时调整相邻两条字幕接缝', 'Drag to roll edit seam between adjacent captions')}
              onMouseDown={(e) => handleCueSeamDrag(e, idx, idx + 1)}
            >
              <span className="zrjd-clip-seam-bar" aria-hidden="true" />
              <span className="zrjd-clip-seam-pill" aria-hidden="true">
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                  <path d="M4.2 3L1.5 6L4.2 9V3Z" fill="currentColor" />
                  <rect x="5.4" y="2.2" width="1.2" height="7.6" rx="0.6" fill="currentColor" />
                  <path d="M7.8 3L10.5 6L7.8 9V3Z" fill="currentColor" />
                </svg>
              </span>
            </div>
          );
        })}

      {cueMenu && (
        <div
          ref={menuRef}
          className="zrjd-context-menu zrjd-tl-menu"
          role="menu"
          style={{ position: 'fixed', left: menuPos.left, top: menuPos.top, zIndex: 2150 }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            disabled={disabled || locked}
            onClick={() => {
              setEditingCueId(cueMenu.cue.id);
              setEditingText(cueMenu.cue.text);
              setCueMenu(null);
            }}
          >
            <Pencil size={13} />
            <span className="zrjd-tl-menu-label">{tt('编辑字幕文字', 'Edit caption text')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            disabled={disabled || locked}
            onClick={() => {
              void splitCue(cueMenu.cue);
              setCueMenu(null);
            }}
          >
            <Scissors size={13} />
            <span className="zrjd-tl-menu-label">{tt('拆分为两句', 'Split cue')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            disabled={disabled || locked || !cueMenu.nextCue}
            onClick={() => {
              if (cueMenu.nextCue) void mergeWithNext(cueMenu.cue, cueMenu.nextCue);
              setCueMenu(null);
            }}
          >
            <Combine size={13} />
            <span className="zrjd-tl-menu-label">{tt('与下一句合并', 'Merge with next')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item"
            disabled={disabled || locked}
            onClick={() => {
              void addCueAtFrame(Math.round((cueMenu.cue.endMs + 100) / frameMs));
              setCueMenu(null);
            }}
          >
            <Plus size={13} />
            <span className="zrjd-tl-menu-label">{tt('在后面插入一句', 'Add cue after')}</span>
          </button>
          <div className="zrjd-tl-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="zrjd-tl-menu-item is-danger"
            disabled={disabled || locked}
            onClick={() => {
              void deleteCue(cueMenu.cue);
              setCueMenu(null);
            }}
          >
            <Trash2 size={13} />
            <span className="zrjd-tl-menu-label">{tt('删除字幕句', 'Delete cue')}</span>
          </button>
        </div>
      )}
    </div>
  );
});
