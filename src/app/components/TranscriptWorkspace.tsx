import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Mic, Scissors, VolumeX, X } from 'lucide-react';
import { formatSrt } from '../../core/srt';
import type { ProjectDoc, TimelineDoc, TimelineItem, TranscriptWord } from '../../core/types';
import { useT } from '../i18n/locale';
import type { ScriptRoughCutPlan, TranscriptScriptCutProps } from '../types';
import { sourceMsToTimelineFrame } from '../utils/timelineMath';
import { ModalShell } from './ui/ModalShell';
import { PillSelect } from './ui/PillSelect';
import {
  browserFallbackDetectSilence,
  buildC1SingleLineCues,
  buildClientScriptRoughCutFallback,
  formatMsShort,
  groupWordsIntoPhrases,
  mergeFrameIntervals,
  timelineFrameToSourceRangeSec,
  visualCharLength,
  type AsrEnvStatus,
  type SilenceCandidate,
  type TranscriptPhrase,
} from './transcript/transcriptAlgorithms';
import { TranscribeTab } from './transcript/TranscribeTab';
import { TextEditTab } from './transcript/TextEditTab';
import { SilenceCutTab } from './transcript/SilenceCutTab';
import { ScriptCutTab } from './transcript/ScriptCutTab';

export {
  browserFallbackDetectSilence,
  buildC1SingleLineCues,
  buildClientScriptRoughCutFallback,
  formatMsShort,
  groupWordsIntoPhrases,
  mergeFrameIntervals,
  sourceMsToTimelineFrame,
  timelineFrameToSourceRangeSec,
  visualCharLength,
  type AsrEnvStatus,
  type SilenceCandidate,
  type TranscriptPhrase,
};

export type TranscriptWorkspaceTab = 'transcribe' | 'text-edit' | 'silence' | 'script-cut';

export interface TranscriptWorkspaceProps extends TranscriptScriptCutProps {
  open: boolean;
  project: ProjectDoc;
  timeline: TimelineDoc;
  selectedItem: TimelineItem | null;
  onRunTool: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  onClose: () => void;
  onToast?: (msg: string) => void;
  mode?: 'modal' | 'drawer';
  initialTab?: TranscriptWorkspaceTab;
  onSeekFrame?: (frame: number) => void;
}

const AUTO_ASR_STORAGE_KEY = 'zrjd.autoAsrOnImport';
const CUSTOM_ASR_DIR_STORAGE_KEY = 'zrjd.customAsrModelDir';

export function TranscriptWorkspace({
  open,
  project,
  timeline,
  selectedItem,
  onRunTool,
  onClose,
  onToast,
  mode = 'modal',
  initialTab = 'transcribe',
  onSeekFrame,
  onApplyScriptRoughCut,
}: TranscriptWorkspaceProps) {
  const { tt } = useT();
  const [tab, setTab] = useState<TranscriptWorkspaceTab>(initialTab);
  const [pickedItemId, setPickedItemId] = useState<string>('');
  const [language, setLanguage] = useState<'zh' | 'en' | 'auto'>('zh');
  const [autoAsrOnImport, setAutoAsrOnImport] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_ASR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [customModelDir, setCustomModelDir] = useState<string>(() => {
    try {
      return localStorage.getItem(CUSTOM_ASR_DIR_STORAGE_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [envStatus, setEnvStatus] = useState<AsrEnvStatus | null>(null);
  const [asrRunning, setAsrRunning] = useState(false);
  const [asrProgress, setAsrProgress] = useState(0);
  const [asrLiveText, setAsrLiveText] = useState('');
  const [asrError, setAsrError] = useState<string | null>(null);
  const activeReqIdRef = useRef<string | null>(null);

  // Text edit state
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedWordIndices, setSelectedWordIndices] = useState<Set<number>>(new Set());
  const [editBusy, setEditBusy] = useState(false);

  // Silence cleanup state
  const [thresholdDb, setThresholdDb] = useState(-26);
  const [minSilenceMs, setMinSilenceMs] = useState(600);
  const [padMs, setPadMs] = useState(150);
  const [silenceScanning, setSilenceScanning] = useState(false);
  const [silenceList, setSilenceList] = useState<SilenceCandidate[]>([]);
  const [silenceError, setSilenceError] = useState<string | null>(null);

  // Script-mapped rough cut state
  const [scriptText, setScriptText] = useState('');
  const [scriptTargetTrackId, setScriptTargetTrackId] = useState<string>(
    timeline.interaction?.mainTrackId ?? timeline.trackOrder.find((id) => !id.startsWith('C')) ?? 'V1',
  );
  const [scriptPlan, setScriptPlan] = useState<ScriptRoughCutPlan | null>(null);
  const [scriptError, setScriptError] = useState<string | null>(null);
  const [scriptBusy, setScriptBusy] = useState(false);

  const fps = Math.max(1, timeline.fps || 30);

  const mediaItems = useMemo(() => {
    const orderMap = new Map(timeline.trackOrder.map((id, idx) => [id, idx]));
    return Object.values(timeline.items)
      .filter((it) => (it.kind === 'video' || it.kind === 'audio') && Boolean(it.src))
      .sort((a, b) => {
        const ta = orderMap.get(a.track) ?? 999;
        const tb = orderMap.get(b.track) ?? 999;
        return ta - tb || a.startFrame - b.startFrame;
      });
  }, [timeline]);

  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (
      justOpened &&
      selectedItem &&
      (selectedItem.kind === 'video' || selectedItem.kind === 'audio') &&
      selectedItem.src
    ) {
      setPickedItemId(selectedItem.id);
      return;
    }
    if (!justOpened && pickedItemId && timeline.items[pickedItemId]) return;
    if (
      selectedItem &&
      (selectedItem.kind === 'video' || selectedItem.kind === 'audio') &&
      selectedItem.src
    ) {
      setPickedItemId(selectedItem.id);
      return;
    }
    const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
    const preferred =
      mediaItems.find((it) => it.track === mainTrackId) ??
      mediaItems.find((it) => it.kind === 'audio') ??
      mediaItems[0];
    setPickedItemId(preferred?.id ?? '');
  }, [open, selectedItem, pickedItemId, timeline.items, timeline.interaction?.mainTrackId, mediaItems]);

  const targetItem = useMemo(
    () => (pickedItemId ? timeline.items[pickedItemId] ?? null : null),
    [pickedItemId, timeline.items],
  );

  const transcriptWords = useMemo<TranscriptWord[]>(() => {
    if (!targetItem) return [];
    let rawWords: TranscriptWord[] = [];
    if (Array.isArray(targetItem.transcript) && targetItem.transcript.length > 0) {
      rawWords = targetItem.transcript;
    } else {
      const asset = targetItem.sourceAssetId ? project.media[targetItem.sourceAssetId] : undefined;
      if (asset && Array.isArray(asset.transcript)) rawWords = asset.transcript;
    }
    if (rawWords.length === 0) return [];
    const range = timelineFrameToSourceRangeSec(targetItem, fps);
    const startMs = range.startSec * 1000;
    const endMs = range.endSec * 1000;
    return rawWords.filter((w) => w.end > startMs + 20 && w.start < endMs - 20);
  }, [targetItem, project.media, fps]);

  const phrases = useMemo(() => groupWordsIntoPhrases(transcriptWords), [transcriptWords]);

  const refreshEnv = useCallback(async () => {
    const fn = typeof window !== 'undefined' ? window.zrjdApi?.discoverAsrEnvironment : undefined;
    if (typeof fn === 'function') {
      try {
        const res = await fn(customModelDir ? { customModelDir } : undefined);
        setEnvStatus(res);
        return;
      } catch {
        // fall through to runtime config path
      }
    }
    try {
      const cfg = await window.zrjdApi?.getRuntimeConfig?.();
      const baseDir = cfg?.dataDir
        ? `${cfg.dataDir}${cfg.dataDir.includes('\\') ? '\\' : '/'}models${cfg.dataDir.includes('\\') ? '\\' : '/'}asr`
        : '';
      const modelDir = customModelDir || baseDir || 'models/asr';
      setEnvStatus({
        ready: false,
        cliPath: null,
        modelDir,
        models: [],
        missingCli: true,
        missingModel: true,
        message: tt(
          `请将离线语音模型包（如 ggml-small.bin）放入：${modelDir}`,
          `Place offline voice model (e.g. ggml-small.bin) in: ${modelDir}`,
        ),
      });
    } catch {
      setEnvStatus(null);
    }
  }, [customModelDir, tt]);

  useEffect(() => {
    if (!open) return;
    void refreshEnv();
  }, [open, refreshEnv]);

  useEffect(() => {
    if (!open) return;
    const onAsrProgress = typeof window !== 'undefined' ? window.zrjdApi?.onAsrProgress : undefined;
    if (typeof onAsrProgress !== 'function') return;
    return onAsrProgress((ev) => {
      if (activeReqIdRef.current && ev.requestId !== activeReqIdRef.current) return;
      setAsrProgress(Math.max(0, Math.min(100, Math.round(ev.progress))));
      if (ev.currentText) setAsrLiveText(ev.currentText);
    });
  }, [open]);

  useEffect(() => {
    if (!open || mode !== 'drawer') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !asrRunning && !editBusy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, mode, asrRunning, editBusy, onClose]);

  const toggleAutoAsr = (checked: boolean) => {
    setAutoAsrOnImport(checked);
    try {
      localStorage.setItem(AUTO_ASR_STORAGE_KEY, checked ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    void window.zrjdApi?.updateAppSettings?.({ autoAsrOnImport: checked }).catch(() => {});
  };

  const handleOpenModelFolder = async () => {
    const dir = customModelDir || envStatus?.modelDir;
    if (!dir) return;
    try {
      await window.zrjdApi?.revealInExplorer?.(dir);
    } catch {
      onToast?.(tt('未能打开文件夹，请手动前往：', 'Could not open folder: ') + dir);
    }
  };

  const handlePickModelFolder = async () => {
    const selectDirFn = typeof window !== 'undefined' ? window.zrjdApi?.selectAsrModelDir : undefined;
    if (typeof selectDirFn === 'function') {
      const res = await selectDirFn();
      if (!res?.canceled && res?.dirPath) {
        setCustomModelDir(res.dirPath);
        try {
          localStorage.setItem(CUSTOM_ASR_DIR_STORAGE_KEY, res.dirPath);
        } catch {
          // ignore
        }
        onToast?.(tt('已切换离线模型目录', 'Updated offline model folder'));
        await refreshEnv();
      }
      return;
    }
    const typed = window.prompt(
      tt('请输入本机存放 ggml-*.bin 离线语音模型的文件夹路径：', 'Enter folder path containing ggml-*.bin model files:'),
      customModelDir || envStatus?.modelDir || '',
    );
    if (typed && typed.trim()) {
      const next = typed.trim();
      setCustomModelDir(next);
      try {
        localStorage.setItem(CUSTOM_ASR_DIR_STORAGE_KEY, next);
      } catch {
        // ignore
      }
    }
  };

  const handleStartAsr = async () => {
    if (!targetItem || !targetItem.src) {
      setAsrError(tt('请先在时间轴选择一段带声音的视频或音频片段。', 'Please select a video or audio clip first.'));
      return;
    }
    const transcribeFn = typeof window !== 'undefined' ? window.zrjdApi?.transcribeLocalAsr : undefined;
    if (typeof transcribeFn !== 'function') {
      setAsrError(
        tt(
          '当前版本尚未连接本机离线识别通道，请确认已放入离线语音包并重启软件后再试。',
          'Offline speech recognition channel is not connected yet. Check your local model folder.',
        ),
      );
      return;
    }

    const requestId = `asr-${Date.now().toString(36)}`;
    activeReqIdRef.current = requestId;
    setAsrRunning(true);
    setAsrProgress(2);
    setAsrLiveText('');
    setAsrError(null);

    try {
      const res = await transcribeFn({
        requestId,
        projectId: project.id,
        timelineId: timeline.id,
        itemId: targetItem.id,
        assetId: targetItem.sourceAssetId,
        srcPath: targetItem.src,
        customModelDir: customModelDir || undefined,
        language,
      });

      if (res.ok !== true) {
        if (res.canceled) {
          onToast?.(tt('已取消语音识别', 'Speech recognition canceled'));
        } else {
          setAsrError(
            String(
              res.message ??
                tt('离线语音识别未能完成，请检查离线模型包是否放对位置。', 'Offline speech recognition failed.'),
            ),
          );
          await refreshEnv();
        }
        return;
      }

      const words = Array.isArray(res.words) ? (res.words as TranscriptWord[]) : [];
      await onRunTool('edit_item', {
        updates: [{ itemId: targetItem.id, transcript: words }],
      });
      setAsrProgress(100);
      onToast?.(tt('语音识别完成，共识别 {n} 个词句', 'Recognized {n} word tokens', { n: words.length }));
    } catch (err) {
      setAsrError(err instanceof Error ? err.message : String(err));
    } finally {
      activeReqIdRef.current = null;
      setAsrRunning(false);
    }
  };

  const handleCancelAsr = async () => {
    const reqId = activeReqIdRef.current;
    if (!reqId) return;
    const cancelFn = typeof window !== 'undefined' ? window.zrjdApi?.cancelAsrJob : undefined;
    if (typeof cancelFn === 'function') {
      await cancelFn(reqId).catch(() => {});
    }
    activeReqIdRef.current = null;
    setAsrRunning(false);
    onToast?.(tt('已取消识别任务', 'Recognition canceled'));
  };

  const handleGenerateC1Subtitles = async () => {
    if (!targetItem) return;
    if (!transcriptWords.length) {
      onToast?.(tt('当前片段还没有文字稿，请先完成离线语音识别。', 'No transcript available for this clip yet.'));
      return;
    }
    const cues = buildC1SingleLineCues(transcriptWords, targetItem, fps);
    if (!cues.length) {
      onToast?.(tt('没有可生成的字幕内容。', 'No subtitle cues could be built.'));
      return;
    }
    setEditBusy(true);
    try {
      const srt = formatSrt(cues);
      const r1 = await onRunTool('edit_captions', {
        action: 'import_srt',
        captionTrackId: 'C1',
        json: { srt, mode: 'replace' },
      });
      if (!r1) return;
      const r2 = await onRunTool('edit_captions', {
        action: 'style',
        captionTrackId: 'C1',
        json: { wholeLine: true, displayMode: 'inline' },
      });
      if (!r2) return;
      const r3 = await onRunTool('edit_captions', {
        action: 'enable',
        captionTrackId: 'C1',
      });
      if (!r3) return;
      onToast?.(
        tt('已一键生成 {n} 条 C1 单行字幕（每行 ≤ 22 字）', 'Generated {n} single-line C1 captions (≤22 chars)', {
          n: cues.length,
        }),
      );
    } finally {
      setEditBusy(false);
    }
  };

  const executeRightToLeftCutAndRipple = useCallback(
    async (
      item: TimelineItem,
      rawCuts: ReadonlyArray<{ fromFrame: number; toFrame: number }>,
    ): Promise<{ removedCount: number; savedFrames: number }> => {
      const clipStart = item.startFrame;
      const clipEnd = item.startFrame + item.durationInFrames;
      const clamped = rawCuts
        .map((c) => ({
          fromFrame: Math.max(clipStart, c.fromFrame),
          toFrame: Math.min(clipEnd, c.toFrame),
        }))
        .filter((c) => c.toFrame - c.fromFrame >= 2);
      const merged = mergeFrameIntervals(clamped, 2);
      if (!merged.length) return { removedCount: 0, savedFrames: 0 };

      const resolveSplitRightId = async (
        splitResult: unknown,
        atFrame: number,
        track: string,
      ): Promise<string | null> => {
        if (splitResult && typeof splitResult === 'object') {
          const r = splitResult as { rightItem?: { id?: string } };
          if (r.rightItem?.id) return r.rightItem.id;
        }
        try {
          const reopened = await window.zrjdApi?.openProject?.(project.id);
          const tl = reopened?.doc?.timelines?.[timeline.id];
          if (tl) {
            const match = Object.values(tl.items).find(
              (it) => it.track === track && Math.abs(it.startFrame - atFrame) <= 1 && it.id !== item.id,
            );
            if (match) return match.id;
          }
        } catch {
          // ignore
        }
        return null;
      };

      // Process from rightmost interval to leftmost so left coordinates never shift!
      const desc = [...merged].sort((a, b) => b.fromFrame - a.fromFrame);
      let currentEnd = clipEnd;
      let removedCount = 0;
      let savedFrames = 0;

      for (const cut of desc) {
        if (cut.fromFrame <= clipStart && cut.toFrame >= currentEnd) {
          await onRunTool('remove_item', { itemId: item.id, ripple: true });
          removedCount += 1;
          savedFrames += currentEnd - clipStart;
          break;
        }

        if (cut.toFrame >= currentEnd) {
          const splitRes = await onRunTool('split_item', {
            itemId: item.id,
            atFrame: cut.fromFrame,
          });
          const rightId = await resolveSplitRightId(splitRes, cut.fromFrame, item.track);
          if (rightId) {
            await onRunTool('remove_item', { itemId: rightId, ripple: true });
            removedCount += 1;
            savedFrames += currentEnd - cut.fromFrame;
            currentEnd = cut.fromFrame;
          }
          continue;
        }

        if (cut.fromFrame <= clipStart) {
          await onRunTool('split_item', {
            itemId: item.id,
            atFrame: cut.toFrame,
          });
          await onRunTool('remove_item', { itemId: item.id, ripple: true });
          removedCount += 1;
          savedFrames += cut.toFrame - clipStart;
          break;
        }

        // Strictly interior cut [cut.fromFrame, cut.toFrame]
        await onRunTool('split_item', {
          itemId: item.id,
          atFrame: cut.toFrame,
        });
        const leftSplitRes = await onRunTool('split_item', {
          itemId: item.id,
          atFrame: cut.fromFrame,
        });
        const middleId = await resolveSplitRightId(leftSplitRes, cut.fromFrame, item.track);
        if (middleId) {
          await onRunTool('remove_item', { itemId: middleId, ripple: true });
          removedCount += 1;
          savedFrames += cut.toFrame - cut.fromFrame;
          currentEnd = cut.fromFrame;
        }
      }

      return { removedCount, savedFrames };
    },
    [onRunTool, project.id, timeline.id],
  );

  // Search matching in Text Edit tab
  const matchingWordIndices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const set = new Set<number>();
    if (!q) return set;
    for (let i = 0; i < transcriptWords.length; i += 1) {
      const w = transcriptWords[i]!;
      if (!w.deleted && w.text.toLowerCase().includes(q)) {
        set.add(i);
      }
    }
    return set;
  }, [searchQuery, transcriptWords]);

  const toggleWordIndex = (idx: number) => {
    setSelectedWordIndices((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const togglePhrase = (phrase: TranscriptPhrase) => {
    const allIn = phrase.words.every((w) => selectedWordIndices.has(w.index));
    setSelectedWordIndices((prev) => {
      const next = new Set(prev);
      for (const w of phrase.words) {
        if (allIn) next.delete(w.index);
        else next.add(w.index);
      }
      return next;
    });
  };

  const handleDeleteSelectedTranscriptRanges = async () => {
    if (!targetItem || selectedWordIndices.size === 0 || editBusy) return;
    if (timeline.tracks[targetItem.track]?.locked) {
      onToast?.(tt('目标片段所在轨道已锁定，无法删除口播词段。', 'Target track is locked.'));
      return;
    }
    const cuts: Array<{ fromFrame: number; toFrame: number }> = [];
    for (const idx of selectedWordIndices) {
      const w = transcriptWords[idx];
      if (!w || w.deleted) continue;
      const fromFrame = sourceMsToTimelineFrame(targetItem, w.start, fps);
      const toFrame = sourceMsToTimelineFrame(targetItem, w.end, fps);
      if (toFrame > fromFrame) {
        cuts.push({ fromFrame, toFrame });
      }
    }
    if (!cuts.length) {
      onToast?.(tt('所选词句不在当前片段可见时间范围内。', 'Selected words are outside this clip range.'));
      return;
    }

    setEditBusy(true);
    try {
      const { removedCount, savedFrames } = await executeRightToLeftCutAndRipple(targetItem, cuts);
      if (removedCount === 0) {
        onToast?.(
          tt(
            '所选词句不在当前片段有效范围内，未删除任何内容',
            'Selected words are outside the clip range; nothing removed',
          ),
        );
        return;
      }
      setSelectedWordIndices(new Set());
      onToast?.(
        tt('已从时间轴删掉 {n} 段口播，共缩短 {sec} 秒（可撤销）', 'Removed {n} speech segment(s), saved {sec}s', {
          n: removedCount,
          sec: (savedFrames / fps).toFixed(2),
        }),
      );
    } finally {
      setEditBusy(false);
    }
  };

  const handleScanSilence = async () => {
    if (!targetItem || !targetItem.src || silenceScanning) return;
    setSilenceScanning(true);
    setSilenceError(null);
    setSilenceList([]);
    try {
      const range = timelineFrameToSourceRangeSec(targetItem, fps);
      const detectFn = typeof window !== 'undefined' ? window.zrjdApi?.detectAudioSilence : undefined;
      let rawSegments: Array<{ startMs: number; endMs: number }>;

      if (typeof detectFn === 'function') {
        const res = await detectFn({
          srcPath: targetItem.src,
          startSec: range.startSec,
          endSec: range.endSec,
          thresholdDb,
          minSilenceMs,
          padMs,
        });
        rawSegments = Array.isArray(res?.silenceSegments) ? res.silenceSegments : [];
      } else {
        rawSegments = await browserFallbackDetectSilence(targetItem, fps, {
          thresholdDb,
          minSilenceMs,
          padMs,
        });
      }

      const clipStart = targetItem.startFrame;
      const clipEnd = targetItem.startFrame + targetItem.durationInFrames;
      const mapped: SilenceCandidate[] = rawSegments
        .map((seg, i) => {
          const tlStart = Math.max(clipStart, Math.round(sourceMsToTimelineFrame(targetItem, seg.startMs, fps)));
          const tlEnd = Math.min(clipEnd, Math.round(sourceMsToTimelineFrame(targetItem, seg.endMs, fps)));
          return {
            id: `sil-${i}-${seg.startMs}`,
            startMs: seg.startMs,
            endMs: seg.endMs,
            timelineStartFrame: tlStart,
            timelineEndFrame: tlEnd,
            checked: true,
          };
        })
        .filter((s) => s.timelineEndFrame - s.timelineStartFrame >= 2);

      setSilenceList(mapped);
      if (!mapped.length) {
        onToast?.(tt('未检测到符合条件的长静音气口。', 'No long silence gaps matched the settings.'));
      }
    } catch (err) {
      setSilenceError(err instanceof Error ? err.message : String(err));
    } finally {
      setSilenceScanning(false);
    }
  };

  const handleToggleSilenceCandidate = useCallback((id: string) => {
    setSilenceList((prev) =>
      prev.map((item) => (item.id === id ? { ...item, checked: !item.checked } : item)),
    );
  }, []);

  const handleApplySilenceAction = async (actionMode: 'delete' | 'compress-200ms') => {
    if (!targetItem || editBusy) return;
    const picked = silenceList.filter((s) => s.checked);
    if (!picked.length) {
      onToast?.(tt('请至少勾选一段静音。', 'Please select at least one silence segment.'));
      return;
    }

    const cuts: Array<{ fromFrame: number; toFrame: number }> = [];
    for (const seg of picked) {
      if (actionMode === 'delete') {
        cuts.push({ fromFrame: seg.timelineStartFrame, toFrame: seg.timelineEndFrame });
      } else {
        // Keep 100ms on each side = 200ms (0.2s) total breath gap
        const trimStartMs = seg.startMs + 100;
        const trimEndMs = seg.endMs - 100;
        if (trimEndMs - trimStartMs >= 40) {
          cuts.push({
            fromFrame: sourceMsToTimelineFrame(targetItem, trimStartMs, fps),
            toFrame: sourceMsToTimelineFrame(targetItem, trimEndMs, fps),
          });
        }
      }
    }

    if (!cuts.length) {
      onToast?.(tt('所选静音本身已短于 0.2 秒，无需压缩。', 'Selected pauses are already shorter than 0.2s.'));
      return;
    }

    setEditBusy(true);
    try {
      const { removedCount, savedFrames } = await executeRightToLeftCutAndRipple(targetItem, cuts);
      setSilenceList([]);
      onToast?.(
        actionMode === 'delete'
          ? tt('已剪掉 {n} 处静音，共精简 {sec} 秒', 'Removed {n} silent gap(s), saved {sec}s', {
              n: removedCount,
              sec: (savedFrames / fps).toFixed(2),
            })
          : tt('已将 {n} 处气口压缩至 0.2 秒，共精简 {sec} 秒', 'Compressed {n} breath gap(s) to 0.2s, saved {sec}s', {
              n: removedCount,
              sec: (savedFrames / fps).toFixed(2),
            }),
      );
    } finally {
      setEditBusy(false);
    }
  };

  const trackCandidates = useMemo(
    () => timeline.trackOrder.filter((id) => (timeline.tracks[id]?.kind ?? 'video') !== 'caption'),
    [timeline.trackOrder, timeline.tracks],
  );

  useEffect(() => {
    if (!trackCandidates.includes(scriptTargetTrackId)) {
      const preferred =
        (timeline.interaction?.mainTrackId && trackCandidates.includes(timeline.interaction.mainTrackId)
          ? timeline.interaction.mainTrackId
          : trackCandidates[0]) ?? 'V1';
      setScriptTargetTrackId(preferred);
    }
  }, [trackCandidates, scriptTargetTrackId, timeline.interaction?.mainTrackId]);

  const handlePreviewScriptRoughCut = async () => {
    const lines = scriptText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      setScriptError(tt('请先输入至少一行分镜或旁白脚本。', 'Enter at least one script or storyboard line first.'));
      return;
    }
    setScriptBusy(true);
    setScriptError(null);
    try {
      let plan: ScriptRoughCutPlan | null = null;
      try {
        const res = (await onRunTool('apply_script_rough_cut', {
          projectId: project.id,
          timelineId: timeline.id,
          scriptText,
          targetTrackId: scriptTargetTrackId,
          previewOnly: true,
        })) as { plan?: ScriptRoughCutPlan } | null | undefined;
        if (res && res.plan) {
          plan = res.plan;
        }
      } catch {
        plan = null;
      }
      if (!plan) {
        plan = buildClientScriptRoughCutFallback(project, timeline, lines, scriptTargetTrackId);
      }
      setScriptPlan(plan);
      if (plan.segments.length === 0) {
        onToast?.(
          tt(
            '未匹配到任何文字稿或素材，请先完成语音转写或调整脚本关键词',
            'No matching transcript or asset found; run ASR or refine script keywords',
          ),
        );
      }
    } catch (err) {
      setScriptError(err instanceof Error ? err.message : String(err));
    } finally {
      setScriptBusy(false);
    }
  };

  const handleApplyScriptRoughCutAction = async () => {
    if (!scriptPlan || scriptPlan.segments.length === 0 || scriptBusy) return;
    if (timeline.tracks[scriptPlan.targetTrackId]?.locked) {
      setScriptError(
        tt(
          '目标轨道 "{track}" 已锁定，请先解锁或选择其他轨道。',
          'Target track "{track}" is locked. Unlock it or choose another track.',
          { track: scriptPlan.targetTrackId },
        ),
      );
      return;
    }
    setScriptBusy(true);
    setScriptError(null);
    try {
      if (onApplyScriptRoughCut) {
        await onApplyScriptRoughCut(scriptPlan);
      } else {
        await onRunTool('apply_script_rough_cut', {
          projectId: project.id,
          timelineId: timeline.id,
          targetTrackId: scriptPlan.targetTrackId,
          plan: scriptPlan,
          previewOnly: false,
        });
      }
      onToast?.(
        tt(
          '已按脚本粗剪排入 {n} 个片段到轨道 {track}（共 {sec} 秒）',
          'Placed {n} rough-cut clips on track {track} ({sec}s)',
          {
            n: scriptPlan.segments.length,
            track: scriptPlan.targetTrackId,
            sec: (scriptPlan.totalDurationInFrames / Math.max(1, scriptPlan.fps)).toFixed(1),
          },
        ),
      );
    } catch (err) {
      setScriptError(err instanceof Error ? err.message : String(err));
    } finally {
      setScriptBusy(false);
    }
  };

  if (!open) return null;

  const totalCheckedSilenceSec = silenceList
    .filter((s) => s.checked)
    .reduce((sum, s) => sum + Math.max(0, (s.endMs - s.startMs) / 1000), 0);

  const innerContent = (
    <>
      <div className="zrjd-modal-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Mic size={16} color="var(--cc-accent, #3b9eff)" />
          <h3>{tt('文字稿与声音工作台', 'Transcript & Voice Workspace')}</h3>
        </div>
        <button
          type="button"
          className="zrjd-icon-btn zrjd-btn-sm"
          onClick={onClose}
          disabled={asrRunning || editBusy}
          aria-label={tt('关闭', 'Close')}
        >
          <X size={15} />
        </button>
      </div>

      {/* Clip Selector + Tabs */}
      <div
        style={{
          padding: '10px 16px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
            {tt('目标口播片段：', 'Target Clip:')}
          </span>
          <PillSelect
            size="sm"
            style={{ flex: 1, minWidth: 200, height: 32, fontSize: 12 }}
            value={pickedItemId}
            disabled={asrRunning || editBusy}
            aria-label={tt('目标口播片段', 'Target Clip')}
            onChange={(val) => {
              setPickedItemId(val);
              setSelectedWordIndices(new Set());
              setSilenceList([]);
            }}
            options={
              mediaItems.length === 0
                ? [{ value: '', label: tt('时间轴暂无音视频片段', 'No audio/video clips on timeline') }]
                : mediaItems.map((it) => ({
                    value: it.id,
                    label: `[${it.track}] ${it.name} (${(it.durationInFrames / fps).toFixed(1)}s)${
                      it.transcript?.length ? ` · ${tt('已有文字稿', 'Transcribed')}` : ''
                    }`,
                  }))
            }
          />
        </div>

        <div className="zrjd-chip-group">
          <button
            type="button"
            className={`zrjd-chip${tab === 'transcribe' ? ' active' : ''}`}
            onClick={() => setTab('transcribe')}
          >
            <Mic size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
            {tt('离线转写与字幕', 'Offline ASR & Captions')}
          </button>
          <button
            type="button"
            className={`zrjd-chip${tab === 'text-edit' ? ' active' : ''}`}
            onClick={() => setTab('text-edit')}
          >
            <Scissors size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
            {tt('文字稿删词直编', 'Text-Based Cut')}
          </button>
          <button
            type="button"
            className={`zrjd-chip${tab === 'silence' ? ' active' : ''}`}
            onClick={() => setTab('silence')}
          >
            <VolumeX size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
            {tt('气口与静音清理', 'Silence Cleanup')}
          </button>
          <button
            type="button"
            className={`zrjd-chip${tab === 'script-cut' ? ' active' : ''}`}
            onClick={() => setTab('script-cut')}
          >
            <FileText size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
            {tt('脚本映射粗剪', 'Script Rough Cut')}
          </button>
        </div>
      </div>

      <div className="zrjd-modal-body" style={{ flex: 1 }}>
        {tab === 'transcribe' && (
          <TranscribeTab
            language={language}
            onLanguageChange={setLanguage}
            autoAsrOnImport={autoAsrOnImport}
            onToggleAutoAsr={toggleAutoAsr}
            envStatus={envStatus}
            customModelDir={customModelDir}
            onOpenModelFolder={() => void handleOpenModelFolder()}
            onPickModelFolder={() => void handlePickModelFolder()}
            asrRunning={asrRunning}
            editBusy={editBusy}
            targetItem={targetItem}
            transcriptWords={transcriptWords}
            phrases={phrases}
            asrProgress={asrProgress}
            asrLiveText={asrLiveText}
            asrError={asrError}
            onStartAsr={() => void handleStartAsr()}
            onCancelAsr={() => void handleCancelAsr()}
            onGenerateC1Subtitles={() => void handleGenerateC1Subtitles()}
          />
        )}

        {tab === 'text-edit' && (
          <TextEditTab
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            matchingWordIndices={matchingWordIndices}
            selectedWordIndices={selectedWordIndices}
            onSelectMatches={() => setSelectedWordIndices(new Set(matchingWordIndices))}
            onClearSelection={() => setSelectedWordIndices(new Set())}
            phrases={phrases}
            onTogglePhrase={togglePhrase}
            onToggleWordIndex={toggleWordIndex}
            targetItem={targetItem}
            fps={fps}
            editBusy={editBusy}
            onSeekFrame={onSeekFrame}
            onDeleteSelected={() => void handleDeleteSelectedTranscriptRanges()}
          />
        )}

        {tab === 'silence' && (
          <SilenceCutTab
            thresholdDb={thresholdDb}
            onThresholdDbChange={setThresholdDb}
            minSilenceMs={minSilenceMs}
            onMinSilenceMsChange={setMinSilenceMs}
            padMs={padMs}
            onPadMsChange={setPadMs}
            targetItem={targetItem}
            silenceScanning={silenceScanning}
            editBusy={editBusy}
            silenceList={silenceList}
            totalCheckedSilenceSec={totalCheckedSilenceSec}
            silenceError={silenceError}
            onScanSilence={() => void handleScanSilence()}
            onToggleSilenceCandidate={handleToggleSilenceCandidate}
            onSeekFrame={onSeekFrame}
            onApplySilenceAction={(actionMode) => void handleApplySilenceAction(actionMode)}
          />
        )}

        {tab === 'script-cut' && (
          <ScriptCutTab
            timeline={timeline}
            trackCandidates={trackCandidates}
            scriptTargetTrackId={scriptTargetTrackId}
            onScriptTargetTrackIdChange={(val) => {
              setScriptTargetTrackId(val);
              setScriptPlan(null);
            }}
            scriptText={scriptText}
            onScriptTextChange={setScriptText}
            scriptBusy={scriptBusy}
            scriptPlan={scriptPlan}
            scriptError={scriptError}
            onPreviewScriptRoughCut={() => void handlePreviewScriptRoughCut()}
            onApplyScriptRoughCut={() => void handleApplyScriptRoughCutAction()}
          />
        )}
      </div>

      <div className="zrjd-modal-footer">
        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm"
          disabled={asrRunning || editBusy}
          onClick={onClose}
        >
          {tt('关闭', 'Close')}
        </button>
      </div>
    </>
  );

  if (mode === 'drawer') {
    return (
      <div
        className="zrjd-modal"
        style={{
          position: 'fixed',
          top: 48,
          right: 12,
          bottom: 12,
          width: 'min(540px, 92vw)',
          zIndex: 100,
          display: 'flex',
          flexDirection: 'column',
        }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal={false}
        aria-label={tt('文字稿与声音智能工作台', 'Transcript & Audio Workspace')}
      >
        {innerContent}
      </div>
    );
  }

  return (
    <ModalShell
      open={open}
      ariaLabel={tt('文字稿与声音智能工作台', 'Transcript & Audio Workspace')}
      onClose={onClose}
      closeOnBackdrop={!asrRunning && !editBusy}
      escapeDisabled={asrRunning || editBusy}
      modalStyle={{ width: 'min(760px, 94vw)' }}
    >
      {innerContent}
    </ModalShell>
  );
}
