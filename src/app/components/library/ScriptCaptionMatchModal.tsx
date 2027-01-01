import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpToLine,
  Check,
  FileText,
  Mic,
  Scissors,
  Sparkles,
  X,
} from 'lucide-react';
import { formatSrt } from '../../../core/srt';
import type { TimelineDoc, TimelineItem, TrackId, TranscriptWord } from '../../../core/types';
import { sharedFontRegistry } from '../../../layers/FontRegistry';
import { useT } from '../../i18n/locale';
import { formatShortcutForDisplay } from '../../shortcuts';
import {
  buildTimedCharsFromCues,
  buildTimedCharsFromItems,
  cleanCueEdgePunctuation,
  createCaptionLineMeasurer,
  matchScriptToCaptions,
  resolveCaptionPixelMetrics,
  type MatchedCaptionCue,
} from '../../utils/scriptCaptionMatcher';
import { formatCueMs, resolveCueSeekFrame } from '../../utils/subtitleListUtils';
import { extractEditableCuesForTrack, trackKindOfTimeline } from '../timeline/timelineUtils';
import { ModalShell } from '../ui/ModalShell';
import { PillSelect } from '../ui/PillSelect';
import type { UpdateCaptionsResult } from './SubtitleListPanel';

const CUSTOM_ASR_DIR_STORAGE_KEY = 'zrjd.customAsrModelDir';
const CURRENT_CAPTIONS_SOURCE_ID = '__current_captions__';

interface SourceCandidate {
  id: string;
  label: string;
  kind: 'track' | 'captions';
  trackId?: TrackId;
  items: TimelineItem[];
  transcribedCount: number;
  missingCount: number;
}

export interface ScriptCaptionMatchModalProps {
  open: boolean;
  projectId?: string;
  timeline: TimelineDoc;
  activeTrackId: TrackId;
  selectedItemId?: string | null;
  disabled: boolean;
  onClose: () => void;
  onUpdateCaptions: (args: Record<string, unknown>) => Promise<UpdateCaptionsResult>;
  onSaveItemTranscript?: (itemId: string, words: TranscriptWord[]) => Promise<void>;
  onSeekFrame?: (frame: number) => void;
  onToast?: (msg: string) => void;
}

export function ScriptCaptionMatchModal({
  open,
  projectId,
  timeline,
  activeTrackId,
  selectedItemId = null,
  disabled,
  onClose,
  onUpdateCaptions,
  onSaveItemTranscript,
  onSeekFrame,
  onToast,
}: ScriptCaptionMatchModalProps) {
  const { tt } = useT();
  const fps = Math.max(1, timeline.fps);

  const pixelMetrics = useMemo(
    () =>
      resolveCaptionPixelMetrics(timeline, activeTrackId, (fam, assetId) =>
        sharedFontRegistry.resolveCanvasFontFamily(fam, assetId),
      ),
    [timeline, activeTrackId],
  );
  const measureWidth = useMemo(() => createCaptionLineMeasurer(pixelMetrics), [pixelMetrics]);

  const existingCues = useMemo(
    () => extractEditableCuesForTrack(timeline, activeTrackId),
    [timeline, activeTrackId],
  );

  const sourceCandidates = useMemo<SourceCandidate[]>(() => {
    const out: SourceCandidate[] = [];
    const audioTracks: TrackId[] = [];
    const videoTracks: TrackId[] = [];
    for (const tid of timeline.trackOrder) {
      const k = trackKindOfTimeline(timeline, tid);
      if (k === 'audio') audioTracks.push(tid);
      else if (k === 'video') videoTracks.push(tid);
    }
    const orderedTracks = [...audioTracks, ...videoTracks];
    for (const tid of orderedTracks) {
      const items = (timeline.itemOrderByTrack[tid] ?? [])
        .map((id) => timeline.items[id])
        .filter(
          (it): it is TimelineItem =>
            Boolean(it) &&
            (it.kind === 'audio' || it.kind === 'video') &&
            (Boolean(it.src) || (Array.isArray(it.transcript) && it.transcript.length > 0)),
        )
        .sort((a, b) => a.startFrame - b.startFrame);
      if (items.length === 0) continue;
      const transcribedCount = items.filter(
        (it) => Array.isArray(it.transcript) && it.transcript.length > 0,
      ).length;
      const missingCount = items.filter(
        (it) => (!Array.isArray(it.transcript) || it.transcript.length === 0) && Boolean(it.src),
      ).length;
      const trackName = timeline.tracks[tid]?.name || tid;
      const statusText =
        missingCount === 0
          ? tt('已识别', 'Transcribed')
          : transcribedCount > 0
            ? tt('部分待识别', 'Partial ASR')
            : tt('将自动识别', 'Auto ASR');
      out.push({
        id: tid,
        label: tt('{name} · {n} 段（{status}）', '{name} · {n} clip(s) ({status})', {
          name: trackName,
          n: items.length,
          status: statusText,
        }),
        kind: 'track',
        trackId: tid,
        items,
        transcribedCount,
        missingCount,
      });
    }
    if (existingCues.length > 0) {
      out.push({
        id: CURRENT_CAPTIONS_SOURCE_ID,
        label: tt('当前字幕轨时间轴（{n} 条）', 'Current Caption Track ({n} cues)', {
          n: existingCues.length,
        }),
        kind: 'captions',
        items: [],
        transcribedCount: existingCues.length,
        missingCount: 0,
      });
    }
    return out;
  }, [timeline, existingCues.length, tt]);

  const defaultSourceId = useMemo(() => {
    if (selectedItemId && timeline.items[selectedItemId]) {
      const selTrack = timeline.items[selectedItemId]!.track;
      if (sourceCandidates.some((c) => c.id === selTrack)) return selTrack;
    }
    const alreadyReady = sourceCandidates.find((c) => c.kind === 'track' && c.missingCount === 0);
    if (alreadyReady) return alreadyReady.id;
    return sourceCandidates[0]?.id ?? '';
  }, [selectedItemId, timeline.items, sourceCandidates]);

  const [sourceId, setSourceId] = useState(defaultSourceId);
  const [scriptText, setScriptText] = useState('');
  const [segMode, setSegMode] = useState<'smart' | 'preserve-lines'>('smart');
  const [maxWidthInput, setMaxWidthInput] = useState(String(pixelMetrics.maxLineWidthPx));
  const [step, setStep] = useState<'input' | 'preview'>('input');
  const [previewCues, setPreviewCues] = useState<MatchedCaptionCue[]>([]);
  const [overallRatio, setOverallRatio] = useState(0);
  const [busy, setBusy] = useState(false);
  const [asrProgressText, setAsrProgressText] = useState('');
  const [asrPercent, setAsrPercent] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const activeReqIdRef = useRef<string | null>(null);
  const canceledRef = useRef(false);
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map());

  useEffect(() => {
    if (!open) return;
    setMaxWidthInput(String(pixelMetrics.maxLineWidthPx));
    setErrorMsg(null);
    if (!sourceCandidates.some((c) => c.id === sourceId)) {
      setSourceId(defaultSourceId);
    }
  }, [open, pixelMetrics.maxLineWidthPx, sourceCandidates, sourceId, defaultSourceId]);

  useEffect(() => {
    if (!open) return;
    const onAsrProgress = typeof window !== 'undefined' ? window.zrjdApi?.onAsrProgress : undefined;
    if (typeof onAsrProgress !== 'function') return;
    return onAsrProgress((ev) => {
      if (activeReqIdRef.current && ev.requestId !== activeReqIdRef.current) return;
      setAsrPercent(Math.max(0, Math.min(100, Math.round(ev.progress))));
    });
  }, [open]);

  const selectedSource =
    sourceCandidates.find((c) => c.id === sourceId) ?? sourceCandidates[0] ?? null;

  const effectiveMaxWidthPx = useMemo(() => {
    const parsed = Number(maxWidthInput);
    if (!Number.isFinite(parsed) || parsed < 240) return pixelMetrics.maxLineWidthPx;
    return Math.round(parsed);
  }, [maxWidthInput, pixelMetrics.maxLineWidthPx]);

  const handleCancelAsr = useCallback(async () => {
    canceledRef.current = true;
    const reqId = activeReqIdRef.current;
    if (reqId && typeof window.zrjdApi?.cancelAsrJob === 'function') {
      await window.zrjdApi.cancelAsrJob(reqId).catch(() => {});
    }
    activeReqIdRef.current = null;
    setBusy(false);
    setAsrProgressText('');
  }, []);

  const handleRunMatch = async () => {
    if (!scriptText.trim()) {
      setErrorMsg(tt('请先粘贴逐字稿文案。', 'Please paste your script text first.'));
      return;
    }
    if (!selectedSource) {
      setErrorMsg(tt('当前时间轴没有可用的音频/视频或字幕时间参考。', 'No audio/video or caption source found.'));
      return;
    }

    setErrorMsg(null);
    setBusy(true);
    canceledRef.current = false;

    try {
      let timedChars;
      if (selectedSource.kind === 'captions') {
        timedChars = buildTimedCharsFromCues(existingCues);
      } else {
        const effectiveItems: TimelineItem[] = selectedSource.items.map((it) => ({ ...it }));
        const missingItems = effectiveItems.filter(
          (it) => (!Array.isArray(it.transcript) || it.transcript.length === 0) && Boolean(it.src),
        );

        if (missingItems.length > 0) {
          const transcribeFn =
            typeof window !== 'undefined' ? window.zrjdApi?.transcribeLocalAsr : undefined;
          if (typeof transcribeFn !== 'function') {
            setErrorMsg(
              tt(
                '尚未连接本机离线语音识别通道，请先在「文稿剪辑」里完成识别或确认离线语音包已安装。',
                'Offline speech recognition is unavailable. Please transcribe clips or check the local model folder.',
              ),
            );
            return;
          }

          let customModelDir = '';
          try {
            customModelDir = localStorage.getItem(CUSTOM_ASR_DIR_STORAGE_KEY) ?? '';
          } catch {
            customModelDir = '';
          }

          for (let i = 0; i < missingItems.length; i += 1) {
            if (canceledRef.current) return;
            const item = missingItems[i]!;
            const requestId = `match-asr-${Date.now().toString(36)}-${i}`;
            activeReqIdRef.current = requestId;
            setAsrPercent(0);
            setAsrProgressText(
              tt('正在识别口播 ({idx}/{total})…', 'Transcribing clip ({idx}/{total})…', {
                idx: i + 1,
                total: missingItems.length,
              }),
            );

            const res = await transcribeFn({
              requestId,
              projectId,
              timelineId: timeline.id,
              itemId: item.id,
              assetId: item.sourceAssetId,
              srcPath: item.src!,
              customModelDir: customModelDir || undefined,
              language: 'zh',
            });

            if (canceledRef.current) {
              return;
            }
            if (res.ok !== true) {
              if (res.canceled) {
                return;
              }
              setErrorMsg(
                String(
                  res.message ??
                    tt('离线语音识别失败，请检查离线语音包配置。', 'Offline speech recognition failed.'),
                ),
              );
              return;
            }

            const words = Array.isArray(res.words) ? (res.words as TranscriptWord[]) : [];
            item.transcript = words;
            if (onSaveItemTranscript) {
              await onSaveItemTranscript(item.id, words);
            }
          }
          activeReqIdRef.current = null;
          setAsrProgressText('');
        }

        timedChars = buildTimedCharsFromItems(effectiveItems, fps);
      }

      if (timedChars.length === 0) {
        setErrorMsg(tt('未能提取到有效发音时间点，请检查所选轨道是否有语音内容。', 'No speech timestamps found on the selected source.'));
        return;
      }

      const result = matchScriptToCaptions(scriptText, timedChars, {
        mode: segMode,
        maxLineWidthPx: effectiveMaxWidthPx,
        measureLineWidthPx: measureWidth,
        fps,
      });

      if (result.cues.length === 0) {
        setErrorMsg(tt('未能生成有效字幕条目，请检查文稿内容。', 'No caption cues could be generated.'));
        return;
      }

      setPreviewCues(result.cues);
      setOverallRatio(result.overallMatchRatio);
      setStep('preview');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      activeReqIdRef.current = null;
      setAsrProgressText('');
      setBusy(false);
    }
  };

  const handleUpdateCueText = (id: string, nextText: string) => {
    setPreviewCues((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        const w = Math.round(measureWidth(nextText));
        return {
          ...c,
          text: nextText,
          widthPx: w,
          overWidth: w > effectiveMaxWidthPx,
        };
      }),
    );
  };

  const handleMergeWithPrev = (idx: number) => {
    if (idx <= 0) return;
    setPreviewCues((prev) => {
      const cur = prev[idx];
      const before = prev[idx - 1];
      if (!cur || !before) return prev;
      const mergedText = cleanCueEdgePunctuation(`${before.text} ${cur.text}`);
      const w = Math.round(measureWidth(mergedText));
      const merged: MatchedCaptionCue = {
        ...before,
        text: mergedText,
        endMs: Math.max(before.endMs, cur.endMs),
        widthPx: w,
        overWidth: w > effectiveMaxWidthPx,
        matchRatio: Math.min(before.matchRatio, cur.matchRatio),
        confidence:
          before.confidence === 'low' || cur.confidence === 'low'
            ? 'low'
            : before.confidence === 'medium' || cur.confidence === 'medium'
              ? 'medium'
              : 'high',
      };
      return [...prev.slice(0, idx - 1), merged, ...prev.slice(idx + 1)];
    });
  };

  const handleSplitCue = (idx: number) => {
    const cue = previewCues[idx];
    if (!cue || cue.text.length < 2) return;
    const inputEl = inputRefs.current.get(cue.id);
    let splitAt =
      inputEl &&
      document.activeElement === inputEl &&
      typeof inputEl.selectionStart === 'number' &&
      inputEl.selectionStart > 0 &&
      inputEl.selectionStart < cue.text.length
        ? inputEl.selectionStart
        : Math.floor(cue.text.length / 2);

    const leftText = cleanCueEdgePunctuation(cue.text.slice(0, splitAt));
    const rightText = cleanCueEdgePunctuation(cue.text.slice(splitAt));
    if (!leftText || !rightText) return;

    const ratio = Math.max(0.15, Math.min(0.85, leftText.length / Math.max(1, leftText.length + rightText.length)));
    const midMs = Math.round(cue.startMs + (cue.endMs - cue.startMs) * ratio);
    const frameMs = Math.max(16, Math.round(1000 / fps));
    const safeMid = Math.max(cue.startMs + frameMs, Math.min(cue.endMs - frameMs, midMs));

    const leftW = Math.round(measureWidth(leftText));
    const rightW = Math.round(measureWidth(rightText));
    const stamp = Date.now().toString(36);
    const leftCue: MatchedCaptionCue = {
      ...cue,
      id: `${cue.id}-a-${stamp}`,
      text: leftText,
      endMs: safeMid,
      widthPx: leftW,
      overWidth: leftW > effectiveMaxWidthPx,
    };
    const rightCue: MatchedCaptionCue = {
      ...cue,
      id: `${cue.id}-b-${stamp}`,
      text: rightText,
      startMs: safeMid,
      widthPx: rightW,
      overWidth: rightW > effectiveMaxWidthPx,
    };
    setPreviewCues((prev) => [...prev.slice(0, idx), leftCue, rightCue, ...prev.slice(idx + 1)]);
  };

  const handleApplyToTrack = async () => {
    const valid = previewCues
      .map((c) => ({ ...c, text: cleanCueEdgePunctuation(c.text) }))
      .filter((c) => c.text.length > 0);
    if (valid.length === 0) return;

    setBusy(true);
    setErrorMsg(null);
    try {
      const srt = formatSrt(valid.map((c) => ({ text: c.text, start: c.startMs, end: c.endMs })));
      const ok = await onUpdateCaptions({
        action: 'import_srt',
        captionTrackId: activeTrackId,
        json: { srt, mode: 'replace' },
      });
      if (ok === false) return;

      const trackCaps = timeline.tracks[activeTrackId]?.captions ?? timeline.captions;
      if (!trackCaps?.styleOverride?.wholeLine || trackCaps?.styleOverride?.displayMode !== 'inline') {
        await onUpdateCaptions({
          action: 'style',
          captionTrackId: activeTrackId,
          json: { wholeLine: true, displayMode: 'inline' },
        });
      }

      const undoKey = formatShortcutForDisplay('Mod+Z');
      onToast?.(
        tt(
          '已写入 {n} 条字幕到 {track}，可按 {key} 撤回',
          'Wrote {n} caption cues to {track}. Press {key} to undo',
          { n: valid.length, track: activeTrackId, key: undoKey },
        ),
      );
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const lowConfCount = previewCues.filter((c) => c.confidence === 'low').length;
  const overWidthCount = previewCues.filter((c) => c.overWidth).length;

  return (
    <ModalShell
      open={open}
      ariaLabel={tt('文稿匹配生成字幕', 'Match Script to Captions')}
      onClose={busy ? undefined : onClose}
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      modalStyle={{ width: 'min(740px, 94vw)', maxHeight: '86vh' }}
    >
      <div className="zrjd-modal-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <FileText size={16} />
          <h3>
            {tt('文稿匹配（{track}）', 'Script Match ({track})', { track: activeTrackId })}
          </h3>
        </div>
        <button
          type="button"
          className="zrjd-icon-btn"
          disabled={busy}
          aria-label={tt('关闭', 'Close')}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>

      <div className="zrjd-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {step === 'input' ? (
          <>
            <div className="zrjd-script-match-controls">
              <label className="zrjd-script-match-field">
                <span>{tt('时间参考', 'Timing Source')}</span>
                <PillSelect
                  size="sm"
                  value={selectedSource?.id ?? ''}
                  disabled={busy || sourceCandidates.length === 0}
                  aria-label={tt('时间参考', 'Timing Source')}
                  onChange={setSourceId}
                  options={
                    sourceCandidates.length > 0
                      ? sourceCandidates.map((c) => ({ value: c.id, label: c.label }))
                      : [{ value: '', label: tt('暂无可用音视频轨道', 'No audio/video track') }]
                  }
                />
              </label>

              <label className="zrjd-script-match-field">
                <span>{tt('断句方式', 'Line Break')}</span>
                <PillSelect
                  size="sm"
                  value={segMode}
                  disabled={busy}
                  aria-label={tt('断句方式', 'Line Break')}
                  onChange={(v) => setSegMode(v as 'smart' | 'preserve-lines')}
                  options={[
                    { value: 'smart', label: tt('智能语义断句', 'Smart Breaks') },
                    { value: 'preserve-lines', label: tt('按粘贴换行', 'Keep Lines') },
                  ]}
                />
              </label>

              <label
                className="zrjd-script-match-field is-compact"
                title={tt(
                  '当前字体约 {px}px、描边 {stroke}px、列宽 {ratio}%（按实际像素测量单行上限）',
                  'Current font ~{px}px, stroke {stroke}px, width {ratio}% (measured in real pixels)',
                  {
                    px: Math.round(pixelMetrics.fontPx),
                    stroke: pixelMetrics.strokeWidth,
                    ratio: Math.round(pixelMetrics.widthRatio * 100),
                  },
                )}
              >
                <span>{tt('行宽上限(px)', 'Max Width (px)')}</span>
                <input
                  type="number"
                  className="zrjd-input zrjd-input-sm"
                  min={240}
                  max={Math.max(400, pixelMetrics.canvasWidth)}
                  step={10}
                  value={maxWidthInput}
                  disabled={busy}
                  onChange={(e) => setMaxWidthInput(e.target.value)}
                />
              </label>
            </div>

            <textarea
              className="zrjd-textarea"
              rows={10}
              placeholder={tt(
                '在此粘贴完整口播逐字稿（支持分段、标点与括号注释）',
                'Paste the full voiceover script here',
              )}
              value={scriptText}
              disabled={busy}
              onChange={(e) => setScriptText(e.target.value)}
            />

            {busy && asrProgressText && (
              <div className="zrjd-script-match-progress">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Mic size={13} />
                    {asrProgressText} {asrPercent}%
                  </span>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-sm"
                    onClick={() => void handleCancelAsr()}
                  >
                    {tt('取消', 'Cancel')}
                  </button>
                </div>
                <div className="zrjd-script-match-bar">
                  <div className="zrjd-script-match-bar-fill" style={{ width: `${asrPercent}%` }} />
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="zrjd-script-match-summary">
              <span>
                {tt('共 {n} 条 · 对齐度 {pct}%', '{n} cues · {pct}% matched', {
                  n: previewCues.length,
                  pct: Math.round(overallRatio * 100),
                })}
              </span>
              <span style={{ display: 'inline-flex', gap: 6 }}>
                {lowConfCount > 0 && (
                  <span className="zrjd-badge is-warn">
                    <AlertTriangle size={11} />
                    {tt('低置信 {n}', '{n} low', { n: lowConfCount })}
                  </span>
                )}
                {overWidthCount > 0 && (
                  <span className="zrjd-badge is-warn">
                    {tt('超宽 {n}', '{n} wide', { n: overWidthCount })}
                  </span>
                )}
              </span>
            </div>

            <div className="zrjd-script-match-preview">
              {previewCues.map((cue, idx) => (
                <div
                  key={cue.id}
                  className={`zrjd-script-match-row${
                    cue.confidence === 'low' ? ' is-low-conf' : ''
                  }${cue.overWidth ? ' is-over-width' : ''}`}
                >
                  <span className="zrjd-script-match-idx">#{idx + 1}</span>
                  <button
                    type="button"
                    className="zrjd-script-match-time"
                    title={tt('点击跳转到此句位置', 'Click to jump playhead here')}
                    onClick={() =>
                      onSeekFrame?.(resolveCueSeekFrame(cue.startMs, cue.endMs, fps))
                    }
                  >
                    {formatCueMs(cue.startMs)} → {formatCueMs(cue.endMs)}
                  </button>
                  <input
                    ref={(el) => {
                      if (el) inputRefs.current.set(cue.id, el);
                      else inputRefs.current.delete(cue.id);
                    }}
                    type="text"
                    className="zrjd-input zrjd-input-sm zrjd-script-match-text"
                    value={cue.text}
                    onChange={(e) => handleUpdateCueText(cue.id, e.target.value)}
                  />
                  <span
                    className={`zrjd-script-match-width-badge${cue.overWidth ? ' is-over' : ''}`}
                    title={tt('像素宽度 / 上限 {max}px', 'Pixel width / max {max}px', {
                      max: effectiveMaxWidthPx,
                    })}
                  >
                    {cue.widthPx}px
                  </span>
                  <button
                    type="button"
                    className="zrjd-icon-btn"
                    disabled={idx === 0}
                    title={tt('合并到上一条', 'Merge with previous')}
                    onClick={() => handleMergeWithPrev(idx)}
                  >
                    <ArrowUpToLine size={12} />
                  </button>
                  <button
                    type="button"
                    className="zrjd-icon-btn"
                    disabled={cue.text.length < 2}
                    title={tt('从光标处或中点拆分为两条', 'Split at cursor or midpoint')}
                    onClick={() => handleSplitCue(idx)}
                  >
                    <Scissors size={12} />
                  </button>
                </div>
              ))}
            </div>
          </>
        )}

        {errorMsg && <div className="zrjd-error-box">{errorMsg}</div>}
      </div>

      <div className="zrjd-modal-footer">
        {step === 'input' ? (
          <>
            <button type="button" className="zrjd-btn zrjd-btn-sm" disabled={busy} onClick={onClose}>
              {tt('取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
              disabled={disabled || busy || !scriptText.trim() || !selectedSource}
              onClick={() => void handleRunMatch()}
            >
              <Sparkles size={13} />
              <span>
                {selectedSource && selectedSource.missingCount > 0
                  ? tt('识别并匹配', 'Transcribe & Match')
                  : tt('生成匹配预览', 'Preview Match')}
              </span>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              disabled={busy}
              onClick={() => setStep('input')}
            >
              {tt('返回修改文稿', 'Back to Script')}
            </button>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
              disabled={disabled || busy || previewCues.length === 0}
              onClick={() => void handleApplyToTrack()}
            >
              <Check size={13} />
              <span>
                {tt('写入 {track} 字幕轨', 'Write to {track}', { track: activeTrackId })}
              </span>
            </button>
          </>
        )}
      </div>
    </ModalShell>
  );
}
