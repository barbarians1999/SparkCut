import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../core/projectStore';
import { timelineTrackIds, trackKindOf } from '../core/schema';
import type {
  CaptionsData,
  CaptionSourceEntry,
  TimelineDoc,
  TimelineItem,
  TranscriptWord,
} from '../core/types';

export interface SubtitleCue {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
}

export interface SubtitleTrackInfo {
  trackId: string;
  name: string;
  enabled: boolean;
  cueCount: number;
}

export interface SubtitleExportOptions {
  trackId?: string;
  format: 'srt' | 'txt';
  outputPath: string;
}

export interface SubtitleExportResult {
  outputPath: string;
  trackId: string;
  format: 'srt' | 'txt';
  cueCount: number;
  bytes: number;
}

const CJK_RE = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function wordDisplayLength(text: string): number {
  let len = 0;
  for (const ch of text) {
    len += CJK_RE.test(ch) ? 1 : 0.5;
  }
  return len;
}

function projectItemTranscriptToTimeline(
  item: TimelineItem,
  words: readonly TranscriptWord[],
  fps: number,
): TranscriptWord[] {
  const safeFps = Math.max(1, fps);
  const rate = Math.max(0.01, item.playbackRate ?? 1);
  const srcInMs = ((item.srcInFrame ?? 0) / safeFps) * 1000;
  const clipStartMs = (item.startFrame / safeFps) * 1000;
  const clipEndMs = ((item.startFrame + item.durationInFrames) / safeFps) * 1000;
  const out: TranscriptWord[] = [];
  for (const w of words) {
    if (w.deleted) continue;
    const startMs = clipStartMs + (w.start - srcInMs) / rate;
    const endMs = clipStartMs + (w.end - srcInMs) / rate;
    if (endMs <= clipStartMs || startMs >= clipEndMs) continue;
    out.push({
      ...w,
      start: Math.max(clipStartMs, startMs),
      end: Math.min(clipEndMs, Math.max(startMs + 1, endMs)),
    });
  }
  return out;
}

function resolveLaneWords(
  captions: CaptionsData,
  items: readonly TimelineItem[],
  fps: number,
  entry?: CaptionSourceEntry,
): TranscriptWord[] {
  if (entry) {
    if (entry.words?.length) return entry.words.filter((w) => !w.deleted);
    const item = items.find((it) => it.id === entry.itemId);
    if (!item?.transcript?.length) return [];
    return projectItemTranscriptToTimeline(item, item.transcript, fps);
  }
  if (captions.sourceMode === 'timeline') {
    const merged = items
      .filter((it) => it.transcript?.length)
      .flatMap((it) => projectItemTranscriptToTimeline(it, it.transcript!, fps));
    return merged.sort((a, b) => a.start - b.start || a.end - b.end);
  }
  if (captions.sources?.length) {
    const merged = captions.sources
      .map((id) => items.find((it) => it.id === id))
      .filter((it): it is TimelineItem => Boolean(it?.transcript?.length))
      .flatMap((it) => projectItemTranscriptToTimeline(it, it.transcript!, fps));
    return merged.sort((a, b) => a.start - b.start || a.end - b.end);
  }
  if (captions.sourceItemId) {
    const item = items.find((it) => it.id === captions.sourceItemId);
    if (!item?.transcript?.length) return [];
    return projectItemTranscriptToTimeline(item, item.transcript, fps);
  }
  const offMs = ((captions.offsetFrames ?? 0) / Math.max(1, fps)) * 1000;
  return (captions.words ?? [])
    .filter((w) => !w.deleted)
    .map((w) => ({ ...w, start: w.start + offMs, end: w.end + offMs }));
}

function joinWordsText(words: readonly TranscriptWord[]): string {
  let out = '';
  for (const w of words) {
    const t = w.text.trim();
    if (!t) continue;
    if (!out) {
      out = t;
      continue;
    }
    const prev = out[out.length - 1] ?? '';
    const curr = t[0] ?? '';
    const needSpace = !CJK_RE.test(prev) && !CJK_RE.test(curr) && !/^[,.!?;:)]/.test(curr);
    out += needSpace ? ` ${t}` : t;
  }
  return out.trim();
}

function groupWordsIntoCues(
  words: readonly TranscriptWord[],
  breakBefore?: ReadonlySet<number>,
  maxChars = 22,
): Array<{ startMs: number; endMs: number; text: string }> {
  const cues: Array<{ startMs: number; endMs: number; text: string }> = [];
  let cur: TranscriptWord[] = [];
  let curLen = 0;

  const flush = () => {
    if (!cur.length) return;
    const text = joinWordsText(cur);
    if (text) {
      const startMs = Math.max(0, Math.round(cur[0]!.start));
      const endMs = Math.max(startMs + 1, Math.round(cur[cur.length - 1]!.end));
      cues.push({ startMs, endMs, text });
    }
    cur = [];
    curLen = 0;
  };

  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (breakBefore?.has(i)) flush();
    const wLen = wordDisplayLength(w.text.trim());
    const gapMs = cur.length > 0 ? w.start - cur[cur.length - 1]!.end : 0;
    if (cur.length > 0 && (curLen + wLen > maxChars || gapMs > 450)) {
      flush();
    }
    cur.push(w);
    curLen += wLen;
    if (/[。！？.!?]$/.test(w.text.trim())) {
      flush();
    }
  }
  flush();
  return cues;
}

function looksLikePreSegmentedCues(words: readonly TranscriptWord[]): boolean {
  if (words.length === 0) return false;
  let multiCharCount = 0;
  for (const w of words) {
    const trimmed = w.text.trim();
    if (trimmed.includes(' ') || wordDisplayLength(trimmed) >= 3) {
      multiCharCount += 1;
    }
  }
  return multiCharCount >= Math.ceil(words.length * 0.5);
}

function resolveCaptionsForTrack(
  timeline: TimelineDoc,
  trackId?: string,
): { trackId: string; captions: CaptionsData | null } {
  const allIds = timelineTrackIds(timeline);
  const captionTracks = allIds.filter((id) => trackKindOf(timeline, id) === 'caption');
  const resolvedId =
    (trackId && timeline.tracks[trackId] ? trackId : undefined) ??
    (captionTracks.includes('C1') ? 'C1' : captionTracks[0] ?? 'C1');
  const trackCfg = timeline.tracks[resolvedId];
  const captions =
    trackCfg?.captions ?? (resolvedId === 'C1' ? (timeline.captions ?? null) : null);
  return { trackId: resolvedId, captions };
}

export function extractSubtitleCuesFromTimeline(
  timeline: TimelineDoc,
  trackId?: string,
): { trackId: string; cues: SubtitleCue[] } {
  const { trackId: resolvedTrackId, captions } = resolveCaptionsForTrack(timeline, trackId);
  if (!captions) {
    return { trackId: resolvedTrackId, cues: [] };
  }

  const items = Object.values(timeline.items);
  const rawCues: Array<{ startMs: number; endMs: number; text: string }> = [];

  if (captions.sourceEntries?.length) {
    for (const entry of captions.sourceEntries) {
      if (entry.visible === false) continue;
      const words = resolveLaneWords(captions, items, timeline.fps, entry);
      if (!words.length) continue;
      if (looksLikePreSegmentedCues(words)) {
        for (const w of words) {
          const text = w.text.replace(/\r?\n/g, ' ').trim();
          if (!text) continue;
          const startMs = Math.max(0, Math.round(w.start));
          const endMs = Math.max(startMs + 1, Math.round(w.end));
          rawCues.push({ startMs, endMs, text });
        }
      } else {
        rawCues.push(...groupWordsIntoCues(words));
      }
    }
  } else {
    const rawWords = resolveLaneWords(captions, items, timeline.fps);
    const words: TranscriptWord[] = [];
    const breakBefore = new Set<number>();
    for (let i = 0; i < rawWords.length; i += 1) {
      const ov = captions.wordOverrides?.[i];
      if (ov?.hidden) continue;
      if (ov?.forceBreak && words.length > 0) breakBefore.add(words.length);
      const w = rawWords[i]!;
      const shift = ov?.timingOffsetMs ?? 0;
      words.push(
        ov?.text || shift
          ? {
              ...w,
              ...(ov?.text ? { text: ov.text } : {}),
              start: w.start + shift,
              end: w.end + shift,
            }
          : w,
      );
    }

    const fromSource = Boolean(
      captions.sourceItemId || captions.sources?.length || captions.sourceMode === 'timeline',
    );
    if (!fromSource && looksLikePreSegmentedCues(words)) {
      for (const w of words) {
        const text = w.text.replace(/\r?\n/g, ' ').trim();
        if (!text) continue;
        const startMs = Math.max(0, Math.round(w.start));
        const endMs = Math.max(startMs + 1, Math.round(w.end));
        rawCues.push({ startMs, endMs, text });
      }
    } else if (words.length > 0) {
      rawCues.push(...groupWordsIntoCues(words, breakBefore));
    }
  }

  rawCues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const cues: SubtitleCue[] = rawCues.map((c, idx) => ({
    index: idx + 1,
    startMs: c.startMs,
    endMs: Math.max(c.startMs + 1, c.endMs),
    text: c.text,
  }));

  return { trackId: resolvedTrackId, cues };
}

export function listSubtitleTracks(timeline: TimelineDoc): SubtitleTrackInfo[] {
  const ids = timelineTrackIds(timeline).filter((id) => trackKindOf(timeline, id) === 'caption');
  if (ids.length === 0 && timeline.captions) {
    const { cues } = extractSubtitleCuesFromTimeline(timeline, 'C1');
    return [
      {
        trackId: 'C1',
        name: 'C1',
        enabled: timeline.captions.enabled,
        cueCount: cues.length,
      },
    ];
  }
  return ids.map((id) => {
    const cfg = timeline.tracks[id];
    const caps = cfg?.captions ?? (id === 'C1' ? timeline.captions : null);
    const { cues } = extractSubtitleCuesFromTimeline(timeline, id);
    return {
      trackId: id,
      name: cfg?.name ?? id,
      enabled: Boolean(caps?.enabled),
      cueCount: cues.length,
    };
  });
}

export function formatSrtTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')},` +
    `${String(millis).padStart(3, '0')}`
  );
}

export function formatSrt(cues: readonly SubtitleCue[]): string {
  if (cues.length === 0) return '';
  return cues
    .map(
      (c, idx) =>
        `${idx + 1}\n${formatSrtTime(c.startMs)} --> ${formatSrtTime(Math.max(c.startMs + 1, c.endMs))}\n${c.text.trim()}`,
    )
    .join('\n\n')
    .concat('\n');
}

export function formatTxt(cues: readonly SubtitleCue[]): string {
  if (cues.length === 0) return '';
  return cues
    .map((c) => c.text.trim())
    .filter(Boolean)
    .join('\n')
    .concat('\n');
}

export async function exportSubtitlesFromTimeline(
  timeline: TimelineDoc,
  opts: SubtitleExportOptions,
): Promise<SubtitleExportResult> {
  if (!opts.outputPath || !opts.outputPath.trim()) {
    throw new Error('exportSubtitlesFromTimeline 需要有效的 outputPath。');
  }
  const format: 'srt' | 'txt' = opts.format === 'txt' ? 'txt' : 'srt';
  const resolvedPath = path.resolve(opts.outputPath.trim());
  const { trackId, cues } = extractSubtitleCuesFromTimeline(timeline, opts.trackId);
  const content = format === 'txt' ? formatTxt(cues) : formatSrt(cues);

  await mkdir(path.dirname(resolvedPath), { recursive: true });
  await atomicWriteFile(resolvedPath, content);

  return {
    outputPath: resolvedPath,
    trackId,
    format,
    cueCount: cues.length,
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}
