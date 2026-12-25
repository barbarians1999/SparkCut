import type { ProjectDoc, TimelineDoc, TimelineItem, TranscriptWord } from '../../../core/types';
import type { ScriptRoughCutPlan } from '../../types';
import { sourceMsToTimelineFrame } from '../../utils/timelineMath';

export { sourceMsToTimelineFrame };

export interface AsrEnvStatus {
  ready: boolean;
  cliPath: string | null;
  modelDir: string;
  customModelDir?: string;
  models: Array<{ name: string; path: string; sizeBytes: number }>;
  missingCli: boolean;
  missingModel: boolean;
  message: string;
}

export interface SilenceCandidate {
  id: string;
  startMs: number;
  endMs: number;
  timelineStartFrame: number;
  timelineEndFrame: number;
  checked: boolean;
}

export interface TranscriptPhrase {
  id: string;
  startMs: number;
  endMs: number;
  words: Array<{ index: number; word: TranscriptWord }>;
}

export const MAX_C1_CHARS_PER_LINE = 22;

export function formatMsShort(ms: number): string {
  const safe = Math.max(0, ms);
  const totalSec = safe / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toFixed(1).padStart(4, '0')}`;
}

export function visualCharLength(text: string): number {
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

export function timelineFrameToSourceRangeSec(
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

export function buildC1SingleLineCues(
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

export function groupWordsIntoPhrases(words: readonly TranscriptWord[]): TranscriptPhrase[] {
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

export function mergeFrameIntervals(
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

export async function browserFallbackDetectSilence(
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

export function buildClientScriptRoughCutFallback(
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
