import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckSquare,
  FileText,
  FolderOpen,
  Mic,
  Scissors,
  Search,
  Sparkles,
  Square,
  Subtitles,
  Trash2,
  VolumeX,
  X,
} from 'lucide-react';
import { formatSrt } from '../../core/srt';
import type { ProjectDoc, TimelineDoc, TimelineItem, TranscriptWord } from '../../core/types';
import { useT } from '../i18n/locale';
import type { ScriptRoughCutPlan, TranscriptScriptCutProps } from '../types';
import { PillSelect } from './ui/PillSelect';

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

interface AsrEnvStatus {
  ready: boolean;
  cliPath: string | null;
  modelDir: string;
  customModelDir?: string;
  models: Array<{ name: string; path: string; sizeBytes: number }>;
  missingCli: boolean;
  missingModel: boolean;
  message: string;
}

interface AsrProgressPayload {
  requestId: string;
  progress: number;
  currentText: string;
  words: TranscriptWord[];
  phase?: string;
}

interface SilenceCandidate {
  id: string;
  startMs: number;
  endMs: number;
  timelineStartFrame: number;
  timelineEndFrame: number;
  checked: boolean;
}

interface TranscriptPhrase {
  id: string;
  startMs: number;
  endMs: number;
  words: Array<{ index: number; word: TranscriptWord }>;
}

interface OptionalMediaBridge {
  discoverAsrEnvironment?: (opts?: { customModelDir?: string }) => Promise<AsrEnvStatus>;
  checkAsrEnvironment?: (opts?: { customModelDir?: string }) => Promise<AsrEnvStatus>;
  transcribeLocalAsr?: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  asrTranscribe?: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  cancelAsrJob?: (requestId: string) => Promise<unknown>;
  asrCancel?: (requestId: string) => Promise<unknown>;
  onAsrProgress?: (cb: (ev: AsrProgressPayload) => void) => () => void;
  selectAsrModelDir?: () => Promise<{ canceled?: boolean; dirPath?: string }>;
  detectAudioSilence?: (opts: Record<string, unknown>) => Promise<{
    silenceSegments?: Array<{ startMs: number; endMs: number }>;
    durationSec?: number;
  }>;
  detectSilence?: (opts: Record<string, unknown>) => Promise<{
    silenceSegments?: Array<{ startMs: number; endMs: number }>;
    durationSec?: number;
  }>;
}

const AUTO_ASR_STORAGE_KEY = 'zrjd.autoAsrOnImport';
const CUSTOM_ASR_DIR_STORAGE_KEY = 'zrjd.customAsrModelDir';
const MAX_C1_CHARS_PER_LINE = 22;

function getOptionalBridge(): OptionalMediaBridge {
  if (typeof window === 'undefined') return {};
  return (window.zrjdApi ?? {}) as unknown as OptionalMediaBridge;
}

function formatMsShort(ms: number): string {
  const safe = Math.max(0, ms);
  const totalSec = safe / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toFixed(1).padStart(4, '0')}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function visualCharLength(text: string): number {
  let units = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) {
      units += 0.35;
    } else if (/[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/.test(ch)) {
      units += 1;
    } else {
      units += 0.6;
    }
  }
  return Math.ceil(units);
}

function sourceMsToTimelineFrame(item: TimelineItem, sourceMs: number, fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const rate =
    Number.isFinite(item.playbackRate) && (item.playbackRate ?? 1) > 0
      ? (item.playbackRate ?? 1)
      : 1;
  const srcIn = item.srcInFrame ?? 0;
  const sourceFrame = (sourceMs / 1000) * safeFps;
  const localFrame = (sourceFrame - srcIn) / rate;
  return item.startFrame + localFrame;
}

function timelineFrameToSourceRangeSec(
  item: TimelineItem,
  fps: number,
): { startSec: number; endSec: number } {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const rate =
    Number.isFinite(item.playbackRate) && (item.playbackRate ?? 1) > 0
      ? (item.playbackRate ?? 1)
      : 1;
  const srcIn = item.srcInFrame ?? 0;
  const startSec = Math.max(0, srcIn / safeFps);
  const endSec = Math.max(startSec + 0.05, (srcIn + item.durationInFrames * rate) / safeFps);
  return { startSec, endSec };
}

function buildC1SingleLineCues(
  words: readonly TranscriptWord[],
  item: TimelineItem,
  fps: number,
): Array<{ text: string; start: number; end: number }> {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const clipStartMs = (item.startFrame / safeFps) * 1000;
  const clipEndMs = ((item.startFrame + item.durationInFrames) / safeFps) * 1000;

  const mapped: Array<{ text: string; start: number; end: number }> = [];
  for (const w of words) {
    if (w.deleted || !w.text.trim()) continue;
    const rawStart = (sourceMsToTimelineFrame(item, w.start, safeFps) / safeFps) * 1000;
    const rawEnd = (sourceMsToTimelineFrame(item, w.end, safeFps) / safeFps) * 1000;
    if (rawEnd <= clipStartMs || rawStart >= clipEndMs) continue;
    const start = Math.max(clipStartMs, Math.round(rawStart));
    const end = Math.min(clipEndMs, Math.max(start + 60, Math.round(rawEnd)));
    mapped.push({ text: w.text.trim(), start, end });
  }

  const cues: Array<{ text: string; start: number; end: number }> = [];
  let curText = '';
  let curStart = 0;
  let curEnd = 0;

  const flush = () => {
    const cleaned = curText.replace(/[，、]+$/g, '').trim();
    if (cleaned) {
      cues.push({
        text: cleaned,
        start: Math.max(0, Math.round(curStart)),
        end: Math.max(Math.round(curStart) + 120, Math.round(curEnd)),
      });
    }
    curText = '';
  };

  for (let i = 0; i < mapped.length; i += 1) {
    const token = mapped[i]!;
    if (visualCharLength(token.text) > MAX_C1_CHARS_PER_LINE) {
      flush();
      const chars = [...token.text];
      const chunkCount = Math.ceil(chars.length / MAX_C1_CHARS_PER_LINE);
      const stepMs = (token.end - token.start) / Math.max(1, chunkCount);
      for (let k = 0; k < chunkCount; k += 1) {
        const piece = chars.slice(k * MAX_C1_CHARS_PER_LINE, (k + 1) * MAX_C1_CHARS_PER_LINE).join('');
        cues.push({
          text: piece,
          start: Math.round(token.start + k * stepMs),
          end: Math.max(Math.round(token.start + k * stepMs) + 120, Math.round(token.start + (k + 1) * stepMs)),
        });
      }
      continue;
    }

    const gapMs = curText ? token.start - curEnd : 0;
    const needsSpace =
      curText.length > 0 &&
      /[A-Za-z0-9]$/.test(curText) &&
      /^[A-Za-z0-9]/.test(token.text);
    const candidate = curText ? `${curText}${needsSpace ? ' ' : ''}${token.text}` : token.text;

    if (curText && (gapMs >= 450 || visualCharLength(candidate) > MAX_C1_CHARS_PER_LINE)) {
      flush();
    }

    if (!curText) {
      curText = token.text;
      curStart = token.start;
      curEnd = token.end;
    } else {
      curText = `${curText}${needsSpace && !curText.endsWith(' ') ? ' ' : ''}${token.text}`;
      curEnd = Math.max(curEnd, token.end);
    }

    const len = visualCharLength(curText);
    const endsMajorPunct = /[。！？；.!?;]$/.test(token.text);
    const endsMinorPunct = /[，、,]$/.test(token.text);
    if ((endsMajorPunct && len >= 4) || (endsMinorPunct && len >= 12) || len >= MAX_C1_CHARS_PER_LINE) {
      flush();
    }
  }
  flush();
  return cues;
}

function groupWordsIntoPhrases(words: readonly TranscriptWord[]): TranscriptPhrase[] {
  const phrases: TranscriptPhrase[] = [];
  let current: TranscriptPhrase | null = null;
  let lastEnd = 0;

  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (w.deleted || !w.text.trim()) continue;
    const gap = current ? w.start - lastEnd : 0;
    const curChars = current ? current.words.reduce((s, x) => s + x.word.text.length, 0) : 0;
    if (current && (gap > 650 || curChars >= 28)) {
      phrases.push(current);
      current = null;
    }
    if (!current) {
      current = {
        id: `phr-${i}-${w.start}`,
        startMs: w.start,
        endMs: w.end,
        words: [{ index: i, word: w }],
      };
    } else {
      current.endMs = Math.max(current.endMs, w.end);
      current.words.push({ index: i, word: w });
    }
    lastEnd = w.end;
    if (/[。！？；.!?;]$/.test(w.text.trim()) && current.words.length >= 2) {
      phrases.push(current);
      current = null;
    }
  }
  if (current) phrases.push(current);
  return phrases;
}

function mergeFrameIntervals(
  intervals: ReadonlyArray<{ fromFrame: number; toFrame: number }>,
  minGapFrames = 2,
): Array<{ fromFrame: number; toFrame: number }> {
  const sorted = intervals
    .filter((it) => Number.isFinite(it.fromFrame) && Number.isFinite(it.toFrame) && it.toFrame > it.fromFrame)
    .map((it) => ({ fromFrame: Math.round(it.fromFrame), toFrame: Math.round(it.toFrame) }))
    .filter((it) => it.toFrame - it.fromFrame >= 2)
    .sort((a, b) => a.fromFrame - b.fromFrame || a.toFrame - b.toFrame);
  const merged: Array<{ fromFrame: number; toFrame: number }> = [];
  for (const cur of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && cur.fromFrame <= prev.toFrame + minGapFrames) {
      prev.toFrame = Math.max(prev.toFrame, cur.toFrame);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

async function browserFallbackDetectSilence(
  item: TimelineItem,
  fps: number,
  params: { thresholdDb: number; minSilenceMs: number; padMs: number },
): Promise<Array<{ startMs: number; endMs: number }>> {
  const cfg = await window.zrjdApi?.getRuntimeConfig?.().catch(() => null);
  if (!cfg?.decodeBaseUrl || !item.src) {
    throw new Error('本地音频服务尚未就绪，无法扫描静音。');
  }
  const url = `${cfg.decodeBaseUrl}/api/local-file?src=${encodeURIComponent(item.src)}&token=${encodeURIComponent(cfg.decodeToken ?? '')}`;
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error('读取音频文件失败，请确认素材仍在原路径。');
  }
  const arrayBuf = await resp.arrayBuffer();
  const audioCtx = new OfflineAudioContext(1, 1, 44100);
  const decoded = await audioCtx.decodeAudioData(arrayBuf);
  const chCount = decoded.numberOfChannels;
  const len = decoded.length;
  const mono = new Float32Array(len);
  for (let ch = 0; ch < chCount; ch += 1) {
    const data = decoded.getChannelData(ch);
    for (let i = 0; i < len; i += 1) mono[i]! += data[i]! / chCount;
  }

  const windowMs = 50;
  const winSamples = Math.max(1, Math.round((decoded.sampleRate * windowMs) / 1000));
  const range = timelineFrameToSourceRangeSec(item, fps);
  const startSample = Math.max(0, Math.floor(range.startSec * decoded.sampleRate));
  const endSample = Math.min(len, Math.ceil(range.endSec * decoded.sampleRate));
  const env: number[] = [];
  for (let pos = startSample; pos < endSample; pos += winSamples) {
    const stop = Math.min(pos + winSamples, endSample);
    let sumSq = 0;
    for (let i = pos; i < stop; i += 1) {
      const s = mono[i]!;
      sumSq += s * s;
    }
    env.push(Math.sqrt(sumSq / Math.max(1, stop - pos)));
  }
  if (!env.length) return [];
  const toDb = (r: number) => 20 * Math.log10(Math.max(r, 1e-8));
  const sorted = [...env].sort((a, b) => a - b);
  const p85 = sorted[Math.min(sorted.length - 1, Math.floor(0.85 * (sorted.length - 1)))] ?? 0;
  const refDb = toDb(p85);
  if (refDb < -60) return [];
  const gateDb = Math.min(refDb + params.thresholdDb, -35);

  const offsetMs = Math.round(range.startSec * 1000);
  const maxMs = Math.round((range.endSec - range.startSec) * 1000);
  const out: Array<{ startMs: number; endMs: number }> = [];
  let runStart = -1;
  for (let w = 0; w <= env.length; w += 1) {
    const silent = w < env.length && toDb(env[w]!) < gateDb;
    if (silent && runStart < 0) runStart = w;
    if (!silent && runStart >= 0) {
      const rawStart = runStart * windowMs;
      const rawEnd = Math.min(maxMs, w * windowMs);
      if (rawEnd - rawStart >= params.minSilenceMs) {
        const s = Math.max(0, rawStart + params.padMs);
        const e = Math.min(maxMs, rawEnd - params.padMs);
        if (e > s) out.push({ startMs: offsetMs + s, endMs: offsetMs + e });
      }
      runStart = -1;
    }
  }
  return out;
}

function buildClientScriptRoughCutFallback(
  project: ProjectDoc,
  timeline: TimelineDoc,
  lines: readonly string[],
  targetTrackId: string,
): ScriptRoughCutPlan {
  const fps = Math.max(1, timeline.fps || 30);
  const norm = (raw: string) =>
    raw
      .replace(/^\s*(?:\d+[.)、:：]|[-*•]|\[[^\]]+\]|【[^】]+】)\s*/u, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '');
  const scoreText = (q: string, c: string): number => {
    const qn = norm(q);
    const cn = norm(c);
    if (!qn || !cn) return 0;
    if (qn === cn) return 1;
    if (qn.length >= 3 && (cn.includes(qn) || qn.includes(cn))) return 0.8;
    const qs = new Set([...qn]);
    const cs = new Set([...cn]);
    let hits = 0;
    for (const ch of qs) if (cs.has(ch)) hits += 1;
    return qs.size > 0 ? (hits / qs.size) * 0.7 : 0;
  };

  const candidates: Array<{
    matchedItemId?: string;
    matchedAssetId?: string;
    trackId?: string;
    srcInFrame: number;
    srcOutFrame: number;
    text: string;
  }> = [];

  for (const item of Object.values(timeline.items)) {
    const words = (item.transcript ?? []).filter((w) => !w.deleted && w.text.trim());
    if (words.length > 0) {
      for (const ph of groupWordsIntoPhrases(words)) {
        const srcIn = Math.max(0, Math.round((ph.startMs / 1000) * fps));
        const srcOut = Math.max(srcIn + 1, Math.round((ph.endMs / 1000) * fps));
        candidates.push({
          matchedItemId: item.id,
          matchedAssetId: item.sourceAssetId,
          trackId: item.track,
          srcInFrame: srcIn,
          srcOutFrame: srcOut,
          text: ph.words.map((w) => w.word.text).join(' '),
        });
      }
    }
  }
  for (const asset of Object.values(project.media)) {
    const words = (asset.transcript ?? []).filter((w) => !w.deleted && w.text.trim());
    if (words.length > 0) {
      for (const ph of groupWordsIntoPhrases(words)) {
        const srcIn = Math.max(0, Math.round((ph.startMs / 1000) * fps));
        const srcOut = Math.max(srcIn + 1, Math.round((ph.endMs / 1000) * fps));
        candidates.push({
          matchedAssetId: asset.id,
          srcInFrame: srcIn,
          srcOutFrame: srcOut,
          text: ph.words.map((w) => w.word.text).join(' '),
        });
      }
    } else if (asset.kind === 'video' || asset.kind === 'audio' || asset.kind === 'image') {
      candidates.push({
        matchedAssetId: asset.id,
        srcInFrame: 0,
        srcOutFrame: Math.max(1, asset.durationInFrames),
        text: asset.name,
      });
    }
  }

  const segments: ScriptRoughCutPlan['segments'] = [];
  const unmatchedLines: string[] = [];
  lines.forEach((line, idx) => {
    let best: (typeof candidates)[number] | null = null;
    let bestScore = 0;
    for (const cand of candidates) {
      const s = scoreText(line, cand.text);
      if (s > bestScore) {
        bestScore = s;
        best = cand;
      }
    }
    if (best && bestScore >= 0.24) {
      segments.push({
        segmentIndex: idx,
        scriptText: line,
        ...(best.matchedItemId ? { matchedItemId: best.matchedItemId } : {}),
        ...(best.matchedAssetId ? { matchedAssetId: best.matchedAssetId } : {}),
        ...(best.trackId ? { trackId: best.trackId } : {}),
        srcInFrame: best.srcInFrame,
        srcOutFrame: best.srcOutFrame,
        durationInFrames: Math.max(1, best.srcOutFrame - best.srcInFrame),
        score: Number(bestScore.toFixed(4)),
        matchedText: best.text,
      });
    } else {
      unmatchedLines.push(line);
    }
  });

  return {
    projectId: project.id,
    timelineId: timeline.id,
    targetTrackId,
    fps,
    segments,
    unmatchedLines,
    totalDurationInFrames: segments.reduce((sum, s) => sum + s.durationInFrames, 0),
  };
}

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
    const bridge = getOptionalBridge();
    const fn = bridge.discoverAsrEnvironment ?? bridge.checkAsrEnvironment;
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
      const baseDir = cfg?.dataDir ? `${cfg.dataDir}${cfg.dataDir.includes('\\') ? '\\' : '/'}models${cfg.dataDir.includes('\\') ? '\\' : '/'}asr` : '';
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
    const bridge = getOptionalBridge();
    if (typeof bridge.onAsrProgress !== 'function') return;
    return bridge.onAsrProgress((ev) => {
      if (activeReqIdRef.current && ev.requestId !== activeReqIdRef.current) return;
      setAsrProgress(Math.max(0, Math.min(100, Math.round(ev.progress))));
      if (ev.currentText) setAsrLiveText(ev.currentText);
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !asrRunning && !editBusy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, asrRunning, editBusy, onClose]);

  const toggleAutoAsr = (checked: boolean) => {
    setAutoAsrOnImport(checked);
    try {
      localStorage.setItem(AUTO_ASR_STORAGE_KEY, checked ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    const api = window.zrjdApi as unknown as { updateAppSettings?: (p: Record<string, unknown>) => Promise<unknown> };
    void api?.updateAppSettings?.({ autoAsrOnImport: checked }).catch(() => {});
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
    const bridge = getOptionalBridge();
    if (typeof bridge.selectAsrModelDir === 'function') {
      const res = await bridge.selectAsrModelDir();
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
    const bridge = getOptionalBridge();
    const transcribeFn = bridge.transcribeLocalAsr ?? bridge.asrTranscribe;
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
    const bridge = getOptionalBridge();
    const cancelFn = bridge.cancelAsrJob ?? bridge.asrCancel;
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
      const bridge = getOptionalBridge();
      const detectFn = bridge.detectAudioSilence ?? bridge.detectSilence;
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

  const containerStyle: React.CSSProperties =
    mode === 'drawer'
      ? {
          position: 'fixed',
          top: 48,
          right: 12,
          bottom: 12,
          width: 'min(540px, 92vw)',
          zIndex: 100,
          display: 'flex',
          flexDirection: 'column',
        }
      : {
          width: 'min(760px, 94vw)',
        };

  const innerCard = (
    <div
      className="zrjd-modal"
      style={containerStyle}
      onClick={(e) => e.stopPropagation()}
      role="dialog"
      aria-modal={mode === 'modal'}
      aria-label={tt('文字稿与声音智能工作台', 'Transcript & Audio Workspace')}
    >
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
                  onChange={(val) => setLanguage(val as 'zh' | 'en' | 'auto')}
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
                  onChange={(e) => toggleAutoAsr(e.target.checked)}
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
                  <button type="button" className="zrjd-btn zrjd-btn-sm" onClick={() => void handleOpenModelFolder()}>
                    <FolderOpen size={12} />
                    {tt('打开模型目录', 'Open Folder')}
                  </button>
                  <button type="button" className="zrjd-btn zrjd-btn-sm" onClick={() => void handlePickModelFolder()}>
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
                  onClick={() => void handleCancelAsr()}
                >
                  {tt('取消识别', 'Cancel')}
                </button>
              ) : (
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                  disabled={!targetItem || editBusy}
                  onClick={() => void handleStartAsr()}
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
                onClick={() => void handleGenerateC1Subtitles()}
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
        )}

        {tab === 'text-edit' && (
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
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              {searchQuery.trim() && (
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  disabled={matchingWordIndices.size === 0}
                  onClick={() => setSelectedWordIndices(new Set(matchingWordIndices))}
                >
                  {tt('全选匹配 ({n})', 'Select Matches ({n})', { n: matchingWordIndices.size })}
                </button>
              )}

              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                disabled={selectedWordIndices.size === 0}
                onClick={() => setSelectedWordIndices(new Set())}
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
                        onClick={() => togglePhrase(phrase)}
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
                              onClick={() => toggleWordIndex(index)}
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
                onClick={() => void handleDeleteSelectedTranscriptRanges()}
              >
                <Trash2 size={13} />
                {tt('从时间轴删掉所选句段', 'Delete Selected from Timeline')}
              </button>
            </div>
          </>
        )}

        {tab === 'silence' && (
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
                  onChange={(e) => setThresholdDb(Number(e.target.value))}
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
                  onChange={(e) => setMinSilenceMs(Number(e.target.value))}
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
                  onChange={(e) => setPadMs(Number(e.target.value))}
                />
              </label>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                disabled={!targetItem || silenceScanning || editBusy}
                onClick={() => void handleScanSilence()}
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
                      onChange={() =>
                        setSilenceList((prev) =>
                          prev.map((item) => (item.id === seg.id ? { ...item, checked: !item.checked } : item)),
                        )
                      }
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
                onClick={() => void handleApplySilenceAction('compress-200ms')}
              >
                {tt('压缩气口至 0.2 秒', 'Compress Gaps to 0.2s')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-danger zrjd-btn-sm"
                disabled={silenceList.every((s) => !s.checked) || editBusy}
                onClick={() => void handleApplySilenceAction('delete')}
              >
                <Trash2 size={13} />
                {tt('直接剪掉全部静音', 'Delete All Silence')}
              </button>
            </div>
          </>
        )}

        {tab === 'script-cut' && (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {tt('每行输入一句脚本或镜头描述，系统将自动匹配已转写口播或素材文件名', 'Enter one script/shot line per row to match transcripts or media names')}
                </span>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <span style={{ color: 'var(--text-secondary)' }}>{tt('目标轨道：', 'Target Track:')}</span>
                  <PillSelect
                    size="sm"
                    style={{ height: 30, fontSize: 12, width: 'auto' }}
                    value={scriptTargetTrackId}
                    disabled={scriptBusy}
                    aria-label={tt('目标轨道', 'Target Track')}
                    onChange={(val) => {
                      setScriptTargetTrackId(val);
                      setScriptPlan(null);
                    }}
                    options={trackCandidates.map((tid) => {
                      const cfg = timeline.tracks[tid];
                      const locked = cfg?.locked === true;
                      return {
                        value: tid,
                        label: `${tid}${cfg?.name && cfg.name !== tid ? ` (${cfg.name})` : ''}${
                          locked ? ` [${tt('已锁定', 'Locked')}]` : ''
                        }`,
                      };
                    })}
                  />
                </label>
              </div>

              <textarea
                className="zrjd-textarea"
                rows={5}
                placeholder={tt(
                  '第一句：介绍背景与核心问题\n第二句：展示具体实验数据对比\n第三句：总结结论与下一步行动',
                  'Line 1: Introduce context and core problem\nLine 2: Show experiment comparison data\nLine 3: Summarize conclusions',
                )}
                value={scriptText}
                disabled={scriptBusy}
                onChange={(e) => setScriptText(e.target.value)}
              />

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                  disabled={!scriptText.trim() || scriptBusy}
                  onClick={() => void handlePreviewScriptRoughCut()}
                >
                  <Sparkles size={13} />
                  {scriptBusy ? tt('正在匹配脚本…', 'Matching script…') : tt('生成粗剪匹配方案', 'Preview Rough Cut Plan')}
                </button>
                {scriptPlan && (
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {tt('命中 {m} 段 · 未匹配 {u} 行 · 总时长 {sec}s', 'Matched {m} · Unmatched {u} · Total {sec}s', {
                      m: scriptPlan.segments.length,
                      u: scriptPlan.unmatchedLines.length,
                      sec: (scriptPlan.totalDurationInFrames / Math.max(1, scriptPlan.fps)).toFixed(1),
                    })}
                  </span>
                )}
              </div>
            </div>

            {scriptError && <div className="zrjd-error-box">{scriptError}</div>}

            {scriptPlan && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {scriptPlan.segments.length > 0 && (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      maxHeight: 210,
                      overflowY: 'auto',
                      padding: 4,
                    }}
                  >
                    {scriptPlan.segments.map((seg) => (
                      <div
                        key={`${seg.segmentIndex}-${seg.matchedItemId ?? seg.matchedAssetId ?? 'seg'}`}
                        style={{
                          padding: '7px 10px',
                          borderRadius: 7,
                          background: 'var(--bg-elevated)',
                          border: '1px solid var(--border-subtle)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 3,
                          fontSize: 12,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <strong>
                            #{seg.segmentIndex + 1} {seg.scriptText}
                          </strong>
                          <span className="zrjd-badge">
                            {Math.round(seg.score * 100)}% · {(seg.durationInFrames / Math.max(1, scriptPlan.fps)).toFixed(1)}s
                          </span>
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {tt('匹配内容：', 'Matched: ')}{seg.matchedText ?? seg.matchedAssetId ?? seg.matchedItemId}
                          </span>
                          <span style={{ fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                            [{seg.srcInFrame} → {seg.srcOutFrame}]
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {scriptPlan.unmatchedLines.length > 0 && (
                  <div
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      background: 'color-mix(in srgb, var(--warn, #f59e0b) 12%, transparent)',
                      border: '1px solid color-mix(in srgb, var(--warn, #f59e0b) 40%, transparent)',
                      fontSize: 11.5,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                      <AlertTriangle size={13} />
                      <span>{tt('以下脚本行未匹配到合适素材（已跳过）：', 'Unmatched script lines (skipped):')}</span>
                    </div>
                    {scriptPlan.unmatchedLines.map((line, idx) => (
                      <div key={idx} style={{ color: 'var(--text-secondary)', paddingLeft: 19 }}>
                        • {line}
                      </div>
                    ))}
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                    disabled={
                      scriptPlan.segments.length === 0 ||
                      scriptBusy ||
                      timeline.tracks[scriptPlan.targetTrackId]?.locked === true
                    }
                    onClick={() => void handleApplyScriptRoughCutAction()}
                  >
                    <Scissors size={13} />
                    {tt('应用脚本粗剪到轨道 {track}', 'Apply Rough Cut to {track}', {
                      track: scriptPlan.targetTrackId,
                    })}
                  </button>
                </div>
              </div>
            )}
          </>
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
    </div>
  );

  if (mode === 'drawer') {
    return innerCard;
  }

  return (
    <div
      className="zrjd-modal-backdrop"
      onClick={() => {
        if (!asrRunning && !editBusy) onClose();
      }}
    >
      {innerCard}
    </div>
  );
}
