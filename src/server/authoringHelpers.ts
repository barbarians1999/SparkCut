import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ASPECT_PRESETS,
  CAPTION_MOTION_OPTIONS,
  CAPTION_STYLES,
  CAMERA_PRESETS,
  EXPLAINER_TEMPLATE_CATALOG,
  EXPLAINER_THEMES,
  FX_CATALOG,
  FX_ORDER,
  KEYFRAME_PROPS,
  LAYER_SHADOW_PRESETS,
  LUT_CATALOG,
  LUT_ORDER,
  PAPER_BACKGROUND_PRESETS,
  TEXT_STYLE_PRESETS,
  TRANSITION_LABELS,
  TRANSITION_ORDER,
  AUDIO_TRANSITION_ORDER,
  UNIVERSAL_TEXTURE_FX_IDS,
  VECTOR_SHAPE_DEFAULTS,
  ZOOM_SHAPE_ORDER,
  captionStyleFor,
  parseBuiltinTransitionId,
} from '../core/catalogs';
import {
  createClipMaskPreset,
  isValidClipMaskType,
  isValidEasing,
  normalizeClipMask,
  scaleItemKeyframes,
  splitItemKeyframes,
  splitPictureAnimationProps,
} from '../core/keyframes';
import {
  DEFAULT_CAPTIONS_DATA,
  DEFAULT_WATERMARK,
  createDefaultTimelineDoc,
  normalizeTimelineDoc,
  timelineDurationFrames,
  trackKindOf,
} from '../core/schema';
import { parseSrt } from '../core/srt';
import type {
  CaptionAnchor,
  CaptionLayout,
  CaptionMotionPreset,
  CaptionsData,
  CaptionSourceEntry,
  CaptionStyleOverride,
  CaptionTemplate,
  ClipEffect,
  ClipFilters,
  ClipMask,
  ClipTransform,
  ItemKeyframes,
  Keyframe,
  KeyframeEasing,
  KeyframeProp,
  Marker,
  MarkerColor,
  MediaAsset,
  ProjectDoc,
  SerializableFxDef,
  TimelineDoc,
  TimelineItem,
  TimelineItemKind,
  TrackConfig,
  TrackKind,
  TranscriptWord,
  TransitionDirection,
  TransitionItem,
  TransitionType,
  VectorShapeKind,
  Watermark,
  ZoomEffect,
  ZoomShape,
} from '../core/types';
import { getPlatformAdapter } from '../platform/index';
import { BUNDLED_FONTS, FONT_ALIAS_FALLBACKS, normalizeFontKey } from '../layers/FontRegistry';
import { CAPTION_LINGER_MS, joinCaptionWords, paginateWords } from '../renderer/planFrame';

export function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function sanitizeTranscriptWords(raw: unknown): TranscriptWord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TranscriptWord[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.text !== 'string') continue;
    const start = Number(entry.start);
    const end = Number(entry.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const clampedStart = Math.max(0, start);
    const clampedEnd = Math.max(clampedStart, end);
    out.push({
      ...(typeof entry.id === 'string' && entry.id.trim() ? { id: entry.id.trim() } : {}),
      text: entry.text,
      start: clampedStart,
      end: clampedEnd,
      ...(entry.speaker !== undefined
        ? { speaker: typeof entry.speaker === 'string' ? entry.speaker : null }
        : {}),
      ...(typeof entry.deleted === 'boolean' ? { deleted: entry.deleted } : {}),
    });
  }
  return out;
}

export function applyItemBackgroundAndTranscriptFields(
  item: TimelineItem,
  rawEntry: Record<string, unknown>,
): void {
  if (typeof rawEntry.backgroundFill === 'boolean') {
    item.backgroundFill = rawEntry.backgroundFill;
  }
  if (rawEntry.backgroundFillMode === 'blur' || rawEntry.backgroundFillMode === 'solid') {
    item.backgroundFillMode = rawEntry.backgroundFillMode;
  }
  if (typeof rawEntry.backgroundFillColor === 'string' && rawEntry.backgroundFillColor.trim()) {
    item.backgroundFillColor = rawEntry.backgroundFillColor.trim();
  }
  if (
    typeof rawEntry.backgroundFillStrength === 'number' &&
    Number.isFinite(rawEntry.backgroundFillStrength)
  ) {
    item.backgroundFillStrength = Math.max(0, Math.min(100, rawEntry.backgroundFillStrength));
  }
  if (rawEntry.transcript === null) {
    delete item.transcript;
  } else if (rawEntry.transcript !== undefined) {
    const words = sanitizeTranscriptWords(rawEntry.transcript);
    if (words) {
      item.transcript = words;
      if (rawEntry.transcriptStale === undefined) {
        item.transcriptStale = false;
      }
    }
  }
  if (typeof rawEntry.transcriptStale === 'boolean') {
    item.transcriptStale = rawEntry.transcriptStale;
  }
  if (typeof rawEntry.transcriptGenerationId === 'string') {
    item.transcriptGenerationId = rawEntry.transcriptGenerationId;
  }
}

export function roundSeconds(frames: number, fps: number): number {
  const safeFps = fps > 0 ? fps : 30;
  return Math.round((frames / safeFps) * 1000) / 1000;
}

export function fullWidthEquivalentLength(text: string): number {
  let len = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x3400 && code <= 0x4dbf)
    ) {
      len += 1;
    } else {
      len += 0.5;
    }
  }
  return Math.ceil(len);
}

function resolveScriptDir(): string {
  if (typeof import.meta.dirname === 'string' && import.meta.dirname.length > 0) {
    return import.meta.dirname;
  }
  if (typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')) {
    try {
      return path.dirname(fileURLToPath(import.meta.url));
    } catch {
      // ignore malformed file URL
    }
  }
  if (typeof process.argv[1] === 'string' && process.argv[1].length > 0) {
    return path.dirname(path.resolve(process.argv[1]));
  }
  return process.cwd();
}

export function resolveAppAssetRoot(): string {
  const scriptDir = resolveScriptDir();
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath?.trim();
  const candidates = [
    process.env.ZRJD_APP_ROOT?.trim(),
    resourcesPath,
    process.cwd(),
    path.resolve(scriptDir, '..'),
    path.resolve(scriptDir, '../..'),
    path.resolve(scriptDir, '../../..'),
  ].filter((v): v is string => Boolean(v));

  let fallbackWithAssets: string | null = null;
  const seen = new Set<string>();
  for (const rawDir of candidates) {
    const dir = path.resolve(rawDir);
    if (seen.has(dir)) continue;
    seen.add(dir);
    const assetsDir = path.join(dir, 'assets');
    if (!existsSync(assetsDir)) continue;
    if (
      existsSync(path.join(assetsDir, 'sound-effects')) ||
      existsSync(path.join(assetsDir, 'audio')) ||
      existsSync(path.join(assetsDir, 'fonts'))
    ) {
      return dir;
    }
    fallbackWithAssets ??= dir;
  }
  return fallbackWithAssets ?? process.cwd();
}

export function resolveTrackId(
  timeline: TimelineDoc,
  trackRef: string | undefined,
  preferredKind?: TrackKind,
): string {
  if (trackRef === undefined) {
    const defaultTid = preferredKind ? timeline.interaction?.defaultImportTracks?.[preferredKind] : undefined;
    if (
      defaultTid &&
      timeline.tracks[defaultTid] &&
      timeline.trackOrder.includes(defaultTid) &&
      trackKindOf(timeline, defaultTid) === preferredKind
    ) {
      return defaultTid;
    }
    if (preferredKind === 'audio') {
      const a = timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'audio');
      if (!a) {
        throw new Error(`Track not found: 找不到可用的音频轨道（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
      }
      return a;
    }
    if (preferredKind === 'caption') {
      const c = timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'caption');
      if (!c) {
        throw new Error(`Track not found: 找不到可用的字幕轨道（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
      }
      return c;
    }
    const mainId = timeline.interaction?.mainTrackId;
    const v1 =
      (mainId &&
      timeline.tracks[mainId] &&
      timeline.trackOrder.includes(mainId) &&
      trackKindOf(timeline, mainId) === 'video'
        ? mainId
        : undefined) ??
      (timeline.trackOrder.includes('V1') && timeline.tracks['V1'] ? 'V1' : undefined) ??
      timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'video');
    if (!v1) {
      throw new Error(`Track not found: 找不到可用的视频轨道（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
    }
    return v1;
  }
  const raw = trackRef.trim();
  if (!raw) {
    throw new Error(`Track not found: 轨道标识不能为空（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
  }
  if (timeline.tracks[raw] && timeline.trackOrder.includes(raw)) return raw;
  const upper = raw.toUpperCase();
  if (timeline.tracks[upper] && timeline.trackOrder.includes(upper)) return upper;

  // Alias V1/V2 bottom-up or An/Cn top-down ONLY when tracks of that kind do not use canonical Vn/An/Cn IDs
  const match = /^([VAC])(\d+)$/i.exec(upper);
  if (match) {
    const prefix = match[1]!;
    const idx = Number(match[2]!);
    const kind: TrackKind = prefix === 'A' ? 'audio' : prefix === 'C' ? 'caption' : 'video';
    const matching = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === kind);
    const usesCanonicalIds = matching.some((id) => new RegExp(`^${prefix}\\d+$`, 'i').test(id));
    if (!usesCanonicalIds) {
      if (kind === 'video') {
        const bottomUp = [...matching].reverse();
        if (idx >= 1 && idx <= bottomUp.length) return bottomUp[idx - 1]!;
      } else {
        if (idx >= 1 && idx <= matching.length) return matching[idx - 1]!;
      }
    }
  }

  for (const [id, cfg] of Object.entries(timeline.tracks)) {
    if (timeline.trackOrder.includes(id) && cfg.name && cfg.name.toLowerCase() === raw.toLowerCase()) {
      return id;
    }
  }
  throw new Error(`Track not found: 找不到轨道 "${trackRef}"（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
}

export function resolveItemByIdOrPrefix(
  timeline: TimelineDoc,
  rawId: string | undefined,
): TimelineItem {
  const ref = rawId?.trim();
  if (!ref || ref === 'selected') {
    if (timeline.selectedId && timeline.items[timeline.selectedId]) {
      return timeline.items[timeline.selectedId]!;
    }
    throw new Error('未指定 itemId 且当前没有选中任何片段。');
  }
  if (timeline.items[ref]) return timeline.items[ref]!;
  const matches = Object.values(timeline.items).filter((it) => it.id.startsWith(ref));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`片段 ID 前缀 "${ref}" 匹配到多个片段 (${matches.map((m) => m.id).join(', ')})。`);
  }
  throw new Error(`找不到片段 "${ref}"。`);
}

export function resolveAssetByIdOrPrefix(
  doc: ProjectDoc,
  rawRef: string,
): MediaAsset {
  const ref = rawRef.trim();
  if (doc.media[ref]) return doc.media[ref]!;
  const all = Object.values(doc.media);
  const byPrefix = all.filter((a) => a.id.startsWith(ref));
  if (byPrefix.length === 1) return byPrefix[0]!;
  const byName = all.filter((a) => a.name.toLowerCase() === ref.toLowerCase());
  if (byName.length === 1) return byName[0]!;
  const byFuzzy = all.filter((a) => a.name.toLowerCase().includes(ref.toLowerCase()));
  if (byFuzzy.length === 1) return byFuzzy[0]!;
  throw new Error(`找不到媒体库素材 "${rawRef}"。`);
}

export function resolveTimelineByIdOrPrefix(
  doc: ProjectDoc,
  rawRef?: string,
): TimelineDoc {
  if (!rawRef?.trim()) {
    const active = doc.timelines[doc.activeTimelineId];
    if (!active) throw new Error(`当前激活时间轴 "${doc.activeTimelineId}" 不存在。`);
    return active;
  }
  const ref = rawRef.trim();
  if (doc.timelines[ref]) return doc.timelines[ref]!;
  const all = Object.values(doc.timelines);
  const byPrefix = all.filter((t) => t.id.startsWith(ref));
  if (byPrefix.length === 1) return byPrefix[0]!;
  const byName = all.filter((t) => t.name.toLowerCase() === ref.toLowerCase());
  if (byName.length === 1) return byName[0]!;
  throw new Error(`找不到时间轴 "${rawRef}"。`);
}

export function trackAppendFrame(timeline: TimelineDoc, trackId: string): number {
  let maxEnd = 0;
  for (const item of Object.values(timeline.items)) {
    if (item.track === trackId) {
      maxEnd = Math.max(maxEnd, item.startFrame + item.durationInFrames);
    }
  }
  return maxEnd;
}

export function applyRippleShift(
  timeline: TimelineDoc,
  trackId: string,
  fromFrame: number,
  deltaFrames: number,
  excludeItemId?: string,
): void {
  if (deltaFrames === 0) return;
  for (const item of Object.values(timeline.items)) {
    if (item.track !== trackId || item.id === excludeItemId) continue;
    if (item.startFrame >= fromFrame) {
      item.startFrame = Math.max(0, item.startFrame + deltaFrames);
    }
  }
}

export function computeTrackGapsAndOverlaps(
  items: readonly TimelineItem[],
  fps: number,
): {
  clipCount: number;
  gaps: Array<{ startFrame: number; endFrame: number; startSeconds: number; endSeconds: number; durationSeconds: number }>;
  overlaps: Array<{ startFrame: number; endFrame: number; startSeconds: number; endSeconds: number; durationSeconds: number }>;
} {
  const sorted = [...items].sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const gaps: Array<{ startFrame: number; endFrame: number; startSeconds: number; endSeconds: number; durationSeconds: number }> = [];
  const overlaps: Array<{ startFrame: number; endFrame: number; startSeconds: number; endSeconds: number; durationSeconds: number }> = [];
  let cursor = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const it = sorted[i]!;
    if (i > 0 && it.startFrame > cursor) {
      gaps.push({
        startFrame: cursor,
        endFrame: it.startFrame,
        startSeconds: roundSeconds(cursor, fps),
        endSeconds: roundSeconds(it.startFrame, fps),
        durationSeconds: roundSeconds(it.startFrame - cursor, fps),
      });
    } else if (i > 0 && it.startFrame < cursor) {
      const ovEnd = Math.min(cursor, it.startFrame + it.durationInFrames);
      if (ovEnd > it.startFrame) {
        overlaps.push({
          startFrame: it.startFrame,
          endFrame: ovEnd,
          startSeconds: roundSeconds(it.startFrame, fps),
          endSeconds: roundSeconds(ovEnd, fps),
          durationSeconds: roundSeconds(ovEnd - it.startFrame, fps),
        });
      }
    }
    cursor = Math.max(cursor, it.startFrame + it.durationInFrames);
  }
  return { clipCount: sorted.length, gaps, overlaps };
}

export function collectCaptionWords(timeline: TimelineDoc, captionTrackId?: string): TranscriptWord[] {
  const capTrack = captionTrackId
    ? resolveTrackId(timeline, captionTrackId, 'caption')
    : timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'caption');
  const trackCaps = capTrack ? timeline.tracks[capTrack]?.captions : undefined;
  const caps = trackCaps ?? timeline.captions;
  if (!caps) return [];

  const words: TranscriptWord[] = [];
  if (Array.isArray(caps.words)) {
    words.push(...caps.words.filter((w) => !w.deleted));
  }
  if (Array.isArray(caps.sourceEntries)) {
    for (const entry of caps.sourceEntries) {
      if (entry.visible === false) continue;
      if (Array.isArray(entry.words)) {
        words.push(...entry.words.filter((w) => !w.deleted));
      } else if (entry.itemId && timeline.items[entry.itemId]?.transcript) {
        words.push(...(timeline.items[entry.itemId]!.transcript ?? []).filter((w) => !w.deleted));
      }
    }
  }
  if (!words.length && caps.sourceItemId && timeline.items[caps.sourceItemId]?.transcript) {
    words.push(...(timeline.items[caps.sourceItemId]!.transcript ?? []).filter((w) => !w.deleted));
  }
  if (!words.length && caps.sourceMode === 'timeline') {
    for (const item of Object.values(timeline.items)) {
      if (item.transcript?.length) {
        const offsetMs = (item.startFrame / Math.max(1, timeline.fps)) * 1000;
        for (const w of item.transcript) {
          if (!w.deleted) {
            words.push({ ...w, start: w.start + offsetMs, end: w.end + offsetMs });
          }
        }
      }
    }
  }
  return words.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function buildInspectDigest(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  opts: {
    maxCaptionWidth?: number;
    captionTrackId?: string;
    includeTimelineList?: boolean;
  },
): Record<string, unknown> {
  const maxWidth = opts.maxCaptionWidth ?? 22;
  const fps = timeline.fps;
  const totalFrames = timelineDurationFrames(timeline);
  const trackDigests = timeline.trackOrder.map((id) => {
    const cfg = timeline.tracks[id] ?? {};
    const kind = trackKindOf(timeline, id);
    const items = Object.values(timeline.items).filter((it) => it.track === id);
    const starts = items.map((i) => i.startFrame);
    const ends = items.map((i) => i.startFrame + i.durationInFrames);
    return {
      id,
      alias: id,
      trackType: kind,
      name: cfg.name ?? id,
      itemCount: items.length,
      startFrame: starts.length ? Math.min(...starts) : null,
      endFrame: ends.length ? Math.max(...ends) : null,
      hidden: cfg.hidden === true,
      locked: cfg.locked === true,
      muted: cfg.muted === true,
    };
  });

  const v1Id = timeline.trackOrder.includes('V1')
    ? 'V1'
    : timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'video');
  const v1Items = v1Id ? Object.values(timeline.items).filter((it) => it.track === v1Id) : [];
  const v1Health = computeTrackGapsAndOverlaps(v1Items, fps);

  const audioTracks = timeline.trackOrder
    .filter((id) => trackKindOf(timeline, id) === 'audio')
    .map((id) => {
      const cfg = timeline.tracks[id];
      const items = Object.values(timeline.items).filter((it) => it.track === id);
      return {
        id,
        name: cfg?.name ?? id,
        muted: cfg?.muted === true,
        soloed: cfg?.soloed === true,
        itemCount: items.length,
        audioRouting: cfg?.audioRouting ?? null,
      };
    });

  const capTrackId = opts.captionTrackId
    ? resolveTrackId(timeline, opts.captionTrackId, 'caption')
    : timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'caption') ?? 'C1';
  const caps = timeline.tracks[capTrackId]?.captions ?? timeline.captions ?? null;
  const words = collectCaptionWords(timeline, capTrackId);
  let rawOverWidthCount = 0;
  let punctuationIssueCount = 0;
  let lineBreakCount = 0;
  const issues: Array<{ index: number; text: string; reasons: string[] }> = [];
  words.forEach((w, idx) => {
    const reasons: string[] = [];
    if (fullWidthEquivalentLength(w.text) > maxWidth) {
      rawOverWidthCount += 1;
      reasons.push(`超宽(>${maxWidth})`);
    }
    if (w.text.includes('\n')) {
      lineBreakCount += 1;
      reasons.push('含换行符');
    }
    if (/^[，。！？、；：,.!?]|[。，]{2,}/.test(w.text)) {
      punctuationIssueCount += 1;
      reasons.push('标点异常');
    }
    if (reasons.length && issues.length < 30) {
      issues.push({ index: idx, text: w.text, reasons });
    }
  });

  const effectivePacing: 'word' | 'phrase' | null = caps?.pacing ?? null;
  const effectiveWordsPerPage =
    caps?.styleOverride?.wordsPerPage ??
    captionStyleFor(caps?.template ?? 'black-bar').wordsPerPage ??
    6;
  const useDirectCapWords =
    Boolean(caps) &&
    !caps!.sourceEntries?.length &&
    caps!.sourceMode !== 'timeline' &&
    !caps!.sources?.length &&
    !caps!.sourceItemId;
  const offsetMs = useDirectCapWords ? ((caps?.offsetFrames ?? 0) / Math.max(1, fps)) * 1000 : 0;
  const effectiveWords: TranscriptWord[] = [];
  const breakBefore = new Set<number>();
  for (let i = 0; i < words.length; i += 1) {
    const ov = caps?.wordOverrides?.[i];
    if (ov?.hidden) continue;
    if (ov?.forceBreak && effectiveWords.length > 0) breakBefore.add(effectiveWords.length);
    const w = words[i]!;
    const shift = (ov?.timingOffsetMs ?? 0) + offsetMs;
    effectiveWords.push(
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
  const renderedPages = paginateWords(
    effectiveWords,
    effectivePacing ?? 'word',
    effectiveWordsPerPage,
    breakBefore,
  );

  let mergedPageCount = 0;
  let renderedOverWidthCount = 0;
  for (let pageIdx = 0; pageIdx < renderedPages.length; pageIdx += 1) {
    const page = renderedPages[pageIdx]!;
    if (page.words.length > 1) {
      mergedPageCount += 1;
    }
    const pageText = joinCaptionWords(page.words);
    if (fullWidthEquivalentLength(pageText) > maxWidth) {
      renderedOverWidthCount += 1;
      if (page.words.length > 1 && issues.length < 30) {
        issues.push({
          index: pageIdx,
          text: pageText,
          reasons: [`合并渲染超宽(>${maxWidth}, 合并${page.words.length}条, pacing=${effectivePacing})`],
        });
      }
    }
  }

  let lingerOverGapCount = 0;
  if (effectivePacing === 'phrase' && renderedPages.length > 0) {
    const nonBlackVisualSpans: Array<{ startFrame: number; endFrame: number }> = [];
    for (const tid of timeline.trackOrder) {
      const cfg = timeline.tracks[tid];
      if (cfg?.hidden === true) continue;
      const tKind = trackKindOf(timeline, tid);
      if (tKind === 'audio' || tKind === 'caption') continue;
      for (const it of Object.values(timeline.items)) {
        if (it.track !== tid) continue;
        if (it.disabled === true || it.pictureDisabled === true) continue;
        if (
          it.kind === 'audio' ||
          it.kind === 'camera' ||
          it.kind === 'captions'
        ) {
          continue;
        }
        if (it.kind === 'solid') {
          const rawColor = typeof it.props?.color === 'string' ? it.props.color.trim().toLowerCase().replace(/\s+/g, '') : '';
          if (
            !rawColor ||
            rawColor === '#000' ||
            rawColor === '#000000' ||
            rawColor === 'black' ||
            rawColor === 'rgb(0,0,0)' ||
            rawColor === 'rgba(0,0,0,1)' ||
            rawColor === 'rgba(0,0,0,0)' ||
            rawColor === 'transparent'
          ) {
            continue;
          }
        }
        nonBlackVisualSpans.push({
          startFrame: it.startFrame,
          endFrame: it.startFrame + it.durationInFrames,
        });
      }
    }
    const isFrameCoveredByVisual = (frame: number): boolean =>
      nonBlackVisualSpans.some((span) => frame >= span.startFrame && frame < span.endFrame);
    const minFrameMs = Math.max(34, 1000 / Math.max(1, fps));
    for (let pageIdx = 0; pageIdx < renderedPages.length; pageIdx += 1) {
      const p = renderedPages[pageIdx]!;
      const nextP = renderedPages[pageIdx + 1];
      const visibleUntilMs = nextP ? Math.min(nextP.start, p.end + CAPTION_LINGER_MS) : p.end + CAPTION_LINGER_MS;
      if (visibleUntilMs - p.end < minFrameMs) continue;
      const startLingerFrame = Math.ceil((p.end / 1000) * fps);
      const endLingerFrame = Math.floor(((visibleUntilMs - 1) / 1000) * fps);
      if (endLingerFrame < startLingerFrame) continue;
      const midLingerFrame = Math.floor((startLingerFrame + endLingerFrame) / 2);
      const samples = [startLingerFrame, midLingerFrame, endLingerFrame];
      if (samples.some((fr) => !isFrameCoveredByVisual(fr))) {
        lingerOverGapCount += 1;
        if (issues.length < 30) {
          issues.push({
            index: pageIdx,
            text: joinCaptionWords(p.words),
            reasons: [`短语模式拖尾残留进黑场/空隙(+${Math.round(visibleUntilMs - p.end)}ms, pacing=phrase)`],
          });
        }
      }
    }
  }

  const overWidthCount = Math.max(rawOverWidthCount, renderedOverWidthCount);
  const warnings: string[] = [];
  const avgRawWidth =
    words.length > 0 ? words.reduce((s, w) => s + fullWidthEquivalentLength(w.text), 0) / words.length : 0;
  if (effectivePacing === 'phrase' && mergedPageCount > 0 && (renderedOverWidthCount > 0 || avgRawWidth >= 4)) {
    warnings.push(
      `当前字幕为短语合并模式 (pacing="phrase")，已将多条字幕自动合并为 ${mergedPageCount} 组（其中 ${renderedOverWidthCount} 组合并后超宽 >${maxWidth}），建议改为逐条严格对应模式 (pacing="word")。`,
    );
  }
  if (lingerOverGapCount > 0) {
    warnings.push(
      `当前短语合并模式 (pacing="phrase") 存在 ${lingerOverGapCount} 处字幕在结束时间后继续拖尾残留进黑场或画面空隙（最长 +${CAPTION_LINGER_MS}ms），建议改为逐条严格对应模式 (pacing="word")。`,
    );
  }

  let offlineAssetCount = 0;
  for (const asset of Object.values(doc.media)) {
    if (asset.src && !asset.src.startsWith('http') && !existsSync(asset.src)) {
      offlineAssetCount += 1;
    }
  }

  const timelinesSummary =
    opts.includeTimelineList === false
      ? undefined
      : Object.values(doc.timelines)
          .sort((a, b) => a.order - b.order)
          .map((t) => ({
            id: t.id,
            name: t.name,
            fps: t.fps,
            width: t.width,
            height: t.height,
            totalFrames: timelineDurationFrames(t),
            durationSeconds: roundSeconds(timelineDurationFrames(t), t.fps),
            itemCount: Object.keys(t.items).length,
          }));

  const rawFontSize = caps?.styleOverride?.fontSize ?? null;
  const fontSizePx =
    typeof rawFontSize === 'number' && Number.isFinite(rawFontSize) && rawFontSize > 0
      ? Math.round((rawFontSize > 2 ? rawFontSize : rawFontSize * timeline.height) * 100) / 100
      : null;

  return {
    view: 'inspect',
    projectId: doc.id,
    projectName: doc.name,
    revision: doc.revision,
    activeTimelineId: doc.activeTimelineId,
    ...(timelinesSummary ? { timelines: timelinesSummary, totalTimelineCount: timelinesSummary.length } : {}),
    mediaPool: {
      assetCount: Object.keys(doc.media).length,
      offlineAssetCount,
    },
    timeline: {
      id: timeline.id,
      name: timeline.name,
      fps,
      width: timeline.width,
      height: timeline.height,
      totalFrames,
      durationSeconds: roundSeconds(totalFrames, fps),
      totalItemCount: Object.keys(timeline.items).length,
      tracks: trackDigests,
      audioTracks,
      v1Health,
    },
    captions: {
      enabled: Boolean(caps?.enabled && !timeline.captionsHidden),
      trackId: capTrackId,
      trackAlias: capTrackId,
      template: caps?.template ?? null,
      fontSize: rawFontSize,
      fontSizePx,
      strokeWidth: caps?.styleOverride?.strokeWidth ?? null,
      fontFamily: caps?.styleOverride?.fontFamily ?? null,
      fontWeight: caps?.styleOverride?.fontWeight ?? null,
      layout: caps?.layout ?? null,
      pacing: effectivePacing,
      wordsPerPage: effectiveWordsPerPage,
      cueCount: words.length,
      renderedPageCount: renderedPages.length,
      mergedPageCount,
      maxWidthThreshold: maxWidth,
      rawOverWidthCount,
      renderedOverWidthCount,
      overWidthCount,
      lingerOverGapCount,
      punctuationIssueCount,
      lineBreakCount,
      warnings,
      issues,
    },
  };
}

// ── Library & Font Discovery ──────────────────────────────────────────────────

export function listBundledAudioFiles(): Array<{ id: string; name: string; path: string; category: string }> {
  const root = resolveAppAssetRoot();
  const dirs: Array<{ dir: string; category: string }> = [
    { dir: path.join(root, 'assets', 'audio'), category: 'bgm' },
    { dir: path.join(root, 'assets', 'sound-effects'), category: 'sound-effects' },
  ];
  const seen = new Set<string>();
  const out: Array<{ id: string; name: string; path: string; category: string }> = [];
  for (const { dir, category } of dirs) {
    if (!existsSync(dir)) continue;
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(mp3|wav|m4a|ogg|flac)$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const base = path.basename(e.name, path.extname(e.name));
      if (seen.has(base)) continue;
      seen.add(base);
      out.push({
        id: `library:sound:${base}`,
        name: base,
        path: path.join(dir, e.name),
        category,
      });
    }
  }
  return out;
}

export interface AvailableFontItem {
  family: string;
  source: 'bundled' | 'google' | 'system';
  path?: string;
  aliases?: string[];
}

let cachedFontList: {
  root: string;
  entries: Array<{ item: AvailableFontItem; searchKeys: string[] }>;
} | null = null;

function collectFontFilesRecursive(rootDir: string, maxDepth = 3): string[] {
  const results: string[] = [];
  if (!existsSync(rootDir)) return results;
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let dirEntries;
    try {
      dirEntries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirEntries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'files') continue;
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && /\.(ttf|otf|ttc|woff2?)$/i.test(entry.name)) {
        results.push(fullPath);
      }
    }
  };
  walk(rootDir, 0);
  return results;
}

export function searchAvailableFonts(query: string): AvailableFontItem[] {
  const root = resolveAppAssetRoot();
  if (!cachedFontList || cachedFontList.root !== root) {
    const entries: Array<{ item: AvailableFontItem; searchKeys: string[] }> = [];
    const byNormKey = new Map<string, { item: AvailableFontItem; searchKeys: string[] }>();
    const bundledStemLookup = new Map<string, { item: AvailableFontItem; searchKeys: string[] }>();

    const registerSearchKey = (entry: { item: AvailableFontItem; searchKeys: string[] }, key: string) => {
      const norm = normalizeFontKey(key);
      if (norm && !entry.searchKeys.includes(norm)) {
        entry.searchKeys.push(norm);
      }
    };

    const addFont = (
      family: string,
      source: 'bundled' | 'google' | 'system',
      fontPath?: string,
      aliases?: readonly string[],
      extraKeys?: readonly string[],
    ): { item: AvailableFontItem; searchKeys: string[] } | null => {
      const trimmed = family.trim();
      const key = normalizeFontKey(trimmed);
      if (!key) return null;

      const existing = byNormKey.get(key) ?? bundledStemLookup.get(key);
      if (existing) {
        if (fontPath && !existing.item.path) {
          existing.item.path = fontPath;
        }
        if (aliases?.length) {
          const merged = new Set([...(existing.item.aliases ?? []), ...aliases]);
          existing.item.aliases = [...merged];
          for (const a of aliases) registerSearchKey(existing, a);
        }
        if (extraKeys?.length) {
          for (const k of extraKeys) registerSearchKey(existing, k);
        }
        if (fontPath) {
          registerSearchKey(existing, path.basename(fontPath, path.extname(fontPath)));
        }
        return existing;
      }

      const item: AvailableFontItem = {
        family: trimmed,
        source,
        ...(fontPath ? { path: fontPath } : {}),
        ...(aliases?.length ? { aliases: [...aliases] } : {}),
      };
      const entry = { item, searchKeys: [] as string[] };
      registerSearchKey(entry, trimmed);
      for (const a of aliases ?? []) registerSearchKey(entry, a);
      for (const k of extraKeys ?? []) registerSearchKey(entry, k);
      if (fontPath) {
        registerSearchKey(entry, path.basename(fontPath, path.extname(fontPath)));
      }
      byNormKey.set(key, entry);
      entries.push(entry);
      return entry;
    };

    // Single source of truth: BUNDLED_FONTS + FONT_ALIAS_FALLBACKS from FontRegistry
    for (const spec of BUNDLED_FONTS) {
      let resolvedPath: string | undefined;
      if (spec.files) {
        for (const rel of Object.values(spec.files)) {
          const direct = path.join(root, rel);
          const inPublic = path.join(root, 'public', rel);
          const flatAssets = path.join(root, 'assets', 'fonts', path.basename(rel));
          const found = [direct, inPublic, flatAssets].find((p) => existsSync(p));
          if (found) {
            resolvedPath = found;
            break;
          }
        }
      }
      const entry = addFont(spec.family, 'bundled', resolvedPath, spec.aliases, [spec.importName]);
      if (entry) {
        const importNorm = normalizeFontKey(spec.importName);
        if (importNorm) bundledStemLookup.set(importNorm, entry);
        if (spec.files) {
          for (const rel of Object.values(spec.files)) {
            const stem = path.basename(rel, path.extname(rel));
            const stripped = stem.replace(/[-_](Regular|Bold|Medium|SemiBold|Light|Oblique|Italic)$/i, '');
            const stemNorm = normalizeFontKey(stem);
            const strippedNorm = normalizeFontKey(stripped);
            if (stemNorm) bundledStemLookup.set(stemNorm, entry);
            if (strippedNorm) bundledStemLookup.set(strippedNorm, entry);
            registerSearchKey(entry, stem);
          }
        }
      }
    }

    for (const fb of FONT_ALIAS_FALLBACKS) {
      addFont(fb.family, 'bundled', undefined, fb.aliases);
    }

    const googleInfo = path.join(root, 'assets', 'fonts', 'google-font-info.json');
    if (existsSync(googleInfo)) {
      try {
        const parsed = JSON.parse(readFileSync(googleInfo, 'utf8')) as Record<string, { fontFamily?: string }>;
        for (const [k, v] of Object.entries(parsed)) {
          addFont(v?.fontFamily ?? k, 'google', undefined, v?.fontFamily && v.fontFamily !== k ? [k] : undefined);
        }
      } catch {
        // ignore
      }
    }

    const rawDirs = [
      path.join(root, 'assets', 'fonts'),
      path.join(root, 'public', 'fonts'),
      ...getPlatformAdapter().getFontSearchDirs(),
    ];
    const seenDirs = new Set<string>();
    for (const rawDir of rawDirs) {
      const dir = path.resolve(rawDir);
      if (seenDirs.has(dir) || !existsSync(dir)) continue;
      seenDirs.add(dir);
      for (const fullPath of collectFontFilesRecursive(dir, 3)) {
        const base = path.basename(fullPath, path.extname(fullPath));
        const fam = base.replace(/[-_](Regular|Bold|Medium|SemiBold|Light|Oblique|Italic)$/i, '');
        const matched =
          bundledStemLookup.get(normalizeFontKey(base)) ??
          bundledStemLookup.get(normalizeFontKey(fam));
        if (matched) {
          if (!matched.item.path) {
            matched.item.path = fullPath;
          }
          registerSearchKey(matched, base);
          continue;
        }
        addFont(fam, 'system', fullPath, undefined, [base]);
      }
    }
    cachedFontList = { root, entries };
  }

  const q = normalizeFontKey(query);
  if (!q) return cachedFontList.entries.slice(0, 50).map((e) => e.item);
  return cachedFontList.entries
    .filter((e) => e.searchKeys.some((k) => k.includes(q)))
    .slice(0, 50)
    .map((e) => e.item);
}

export function queryBuiltinLibrary(args: {
  category?: string;
  group?: string;
  query?: string;
  id?: string;
  limit?: number;
  offset?: number;
}): Record<string, unknown> {
  type LibItem = {
    id: string;
    category: string;
    group: string;
    name: string;
    description: string;
    meta?: Record<string, unknown>;
  };

  const items: LibItem[] = [];

  for (const id of FX_ORDER) {
    const fx = FX_CATALOG[id];
    if (!fx) continue;
    items.push({
      id: fx.id,
      category: 'fx',
      group: UNIVERSAL_TEXTURE_FX_IDS.has(fx.id) ? 'archival-universal' : 'shader-fx',
      name: fx.name,
      description: fx.desc,
      meta: { props: fx.props, universal: UNIVERSAL_TEXTURE_FX_IDS.has(fx.id), multiPass: Boolean(fx.multiPass) },
    });
  }

  for (const id of LUT_ORDER) {
    const lut = LUT_CATALOG[id];
    if (!lut) continue;
    items.push({
      id: lut.id,
      category: 'luts',
      group: id.includes('look-') ? 'film-looks' : '3d-luts',
      name: lut.name,
      description: lut.desc,
      meta: { props: lut.props },
    });
  }

  for (const tr of TRANSITION_ORDER) {
    items.push({
      id: `builtin:tr-${tr}`,
      category: 'transitions',
      group: 'glsl-transitions',
      name: TRANSITION_LABELS[tr] ?? tr,
      description: `Built-in GPU GLSL transition "${tr}".`,
      meta: { transitionType: tr },
    });
  }
  for (const atr of AUDIO_TRANSITION_ORDER) {
    items.push({
      id: `builtin:tr-${atr}`,
      category: 'transitions',
      group: 'audio-transitions',
      name: TRANSITION_LABELS[atr] ?? atr,
      description: 'Audio cross-fade transition.',
      meta: { transitionType: atr },
    });
  }

  for (const shape of ZOOM_SHAPE_ORDER) {
    items.push({
      id: `builtin:zoom:${shape}`,
      category: 'zoom',
      group: 'zoom-shapes',
      name: shape,
      description: `Zoom curve preset "${shape}".`,
      meta: { shape },
    });
  }

  for (const tpl of EXPLAINER_TEMPLATE_CATALOG) {
    items.push({
      id: tpl.id,
      category: 'motion-graphics',
      group: 'explainer-kits',
      name: tpl.name,
      description: tpl.description,
      meta: {
        tags: tpl.tags,
        durationInFrames: tpl.durationInFrames,
        defaultProps: tpl.defaultProps,
      },
    });
  }

  for (const snd of listBundledAudioFiles()) {
    items.push({
      id: snd.id,
      category: 'sound-effects',
      group: 'bundled-audio',
      name: snd.name,
      description: `Bundled audio file ${path.basename(snd.path)}`,
      meta: { path: snd.path },
    });
  }

  items.push({
    id: 'builtin:audio-ducking',
    category: 'audio-fx',
    group: 'mixing',
    name: 'Transcript-Aware Sidechain Ducking',
    description: 'Configure duckByTrack/duckDb/duckAttackMs/duckReleaseMs on audio clips or tracks.',
  });

  for (const paper of PAPER_BACKGROUND_PRESETS) {
    items.push({
      id: `builtin:paper:${paper.id}`,
      category: 'papers',
      group: 'archival-paper',
      name: paper.label,
      description: `Paper background preset "${paper.id}".`,
      meta: { ...paper },
    });
  }

  for (const preset of TEXT_STYLE_PRESETS) {
    items.push({
      id: `builtin:text:${preset.id}`,
      category: 'text-presets',
      group: 'text-styles',
      name: preset.label,
      description: `Text style preset "${preset.id}".`,
      meta: { patch: preset.patch },
    });
  }

  for (const cap of CAPTION_STYLES) {
    items.push({
      id: `builtin:caption:${cap.id}`,
      category: 'captions',
      group: 'caption-templates',
      name: `${cap.labelZh} (${cap.label})`,
      description: cap.hint,
      meta: { style: cap },
    });
  }

  if (args.id) {
    const found = items.find((i) => i.id === args.id || i.id.endsWith(`:${args.id}`) || i.id.endsWith(`-${args.id}`));
    if (!found) throw new Error(`媒体库中找不到 ID "${args.id}"。`);
    return { ok: true, item: found };
  }

  const cat = args.category?.trim().toLowerCase();
  const grp = args.group?.trim().toLowerCase();
  const q = args.query?.trim().toLowerCase();
  const filtered = items.filter((it) => {
    if (cat && it.category !== cat) return false;
    if (grp && it.group.toLowerCase() !== grp) return false;
    if (q) {
      return (
        it.id.toLowerCase().includes(q) ||
        it.name.toLowerCase().includes(q) ||
        it.description.toLowerCase().includes(q) ||
        it.group.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const offset = Math.max(0, Math.round(args.offset ?? 0));
  const limit = Math.max(1, Math.min(100, Math.round(args.limit ?? 30)));
  return {
    ok: true,
    total: filtered.length,
    offset,
    limit,
    items: filtered.slice(offset, offset + limit),
  };
}

// ── Keyframe / Transform / Mask / Effect Helpers ─────────────────────────────

const VALID_KEYFRAME_SET = new Set<string>(KEYFRAME_PROPS);

export function sanitizeKeyframesInput(
  raw: unknown,
  existing?: ItemKeyframes,
  clearKeyframes?: boolean | string,
): ItemKeyframes | undefined {
  let base: ItemKeyframes = existing ? structuredClone(existing) : {};
  if (clearKeyframes === true) {
    base = {};
  } else if (typeof clearKeyframes === 'string' && clearKeyframes.trim()) {
    delete base[clearKeyframes.trim() as KeyframeProp];
  }
  if (!isRecord(raw)) {
    return Object.keys(base).length ? base : undefined;
  }

  for (const [prop, arr] of Object.entries(raw)) {
    if (!VALID_KEYFRAME_SET.has(prop)) {
      throw new Error(`不支持的关键帧属性 "${prop}"。可用属性: ${KEYFRAME_PROPS.join(', ')}`);
    }
    if (!Array.isArray(arr)) {
      throw new Error(`关键帧属性 "${prop}" 的值必须是数组。`);
    }
    const parsed: Keyframe[] = arr.map((entry, i) => {
      if (!isRecord(entry) || typeof entry.frame !== 'number' || typeof entry.value !== 'number') {
        throw new Error(`关键帧 "${prop}[${i}]" 必须包含数字 frame 和 value。`);
      }
      let easing: KeyframeEasing | undefined;
      if (entry.easing !== undefined) {
        const normalizedEasing = normalizeEasingInput(entry.easing);
        if (!isValidEasing(normalizedEasing)) {
          throw new Error(`关键帧 "${prop}[${i}]" 缓动 "${String(entry.easing)}" 无效。`);
        }
        easing = normalizedEasing;
      }
      return {
        frame: Math.max(0, Math.round(entry.frame)),
        value: entry.value,
        ...(easing !== undefined ? { easing } : {}),
      };
    });
    parsed.sort((a, b) => a.frame - b.frame);
    if (parsed.length) {
      base[prop as KeyframeProp] = parsed;
    } else {
      delete base[prop as KeyframeProp];
    }
  }
  return Object.keys(base).length ? base : undefined;
}

function normalizeEasingInput(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const alias: Record<string, string> = {
    'ease-in': 'easeIn',
    'ease-out': 'easeOut',
    'ease-in-out': 'easeInOut',
    'cubic-out': 'cubicOut',
    'cubic-in': 'cubicIn',
    'expo-out': 'expoOut',
    'quart-in-out': 'quartInOut',
    'spring-out': 'springOut',
  };
  return alias[raw.trim()] ?? raw.trim();
}

export function sanitizeTransformInput(raw: unknown, existing?: ClipTransform): ClipTransform | undefined {
  if (!isRecord(raw)) return existing;
  const out: ClipTransform = { ...(existing ?? {}) };
  const numFields = [
    'scale', 'scaleX', 'scaleY', 'x', 'y', 'rotation',
    'perspective', 'rotateX', 'rotateY', 'skewX', 'skewY',
    'opacity', 'borderRadius', 'parallax',
  ] as const;
  for (const k of numFields) {
    if (typeof raw[k] === 'number' && Number.isFinite(raw[k] as number)) {
      (out as Record<string, unknown>)[k] = raw[k];
    }
  }
  if (typeof raw.blendMode === 'string') {
    out.blendMode = raw.blendMode as ClipTransform['blendMode'];
  }
  if (typeof raw.parentId === 'string') {
    out.parentId = raw.parentId;
  } else if (raw.parentId === null) {
    delete out.parentId;
  }
  const cropRaw = raw.crop !== undefined ? raw.crop : raw.flexCrop;
  if (cropRaw === null) {
    delete out.crop;
  } else if (isRecord(cropRaw)) {
    out.crop = {
      ...(typeof cropRaw.left === 'number' ? { left: Math.max(0, cropRaw.left) } : {}),
      ...(typeof cropRaw.top === 'number' ? { top: Math.max(0, cropRaw.top) } : {}),
      ...(typeof cropRaw.right === 'number' ? { right: Math.max(0, cropRaw.right) } : {}),
      ...(typeof cropRaw.bottom === 'number' ? { bottom: Math.max(0, cropRaw.bottom) } : {}),
    };
  }
  return out;
}

export function sanitizeFiltersInput(raw: unknown, existing?: ClipFilters): ClipFilters | undefined {
  if (!isRecord(raw)) return existing;
  const out: ClipFilters = { ...(existing ?? {}) };
  for (const k of ['brightness', 'contrast', 'saturate', 'blur'] as const) {
    if (typeof raw[k] === 'number' && Number.isFinite(raw[k] as number)) {
      out[k] = raw[k] as number;
    }
  }
  return out;
}

export function sanitizeMaskInput(raw: unknown): ClipMask | undefined {
  if (raw === null) return undefined;
  if (!isRecord(raw)) return undefined;
  const normCoord = (v: unknown, maxNorm = 1): number | undefined => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    return v > maxNorm ? v / 100 : v;
  };
  const presetName =
    typeof raw.maskPreset === 'string'
      ? raw.maskPreset
      : typeof raw.preset === 'string'
        ? raw.preset
        : undefined;
  if (presetName) {
    const preset = createClipMaskPreset(presetName as Parameters<typeof createClipMaskPreset>[0]);
    const nx = normCoord(raw.x);
    const ny = normCoord(raw.y);
    const nw = normCoord(raw.width);
    const nh = normCoord(raw.height);
    const nf = normCoord(raw.feather, 0.5);
    const ncr = normCoord(raw.cornerRadius, 0.5);
    const merged: ClipMask = {
      ...preset,
      ...(nx !== undefined ? { x: nx } : {}),
      ...(ny !== undefined ? { y: ny } : {}),
      ...(nw !== undefined ? { width: nw } : {}),
      ...(nh !== undefined ? { height: nh } : {}),
      ...(nf !== undefined ? { feather: nf } : {}),
      ...(ncr !== undefined ? { cornerRadius: ncr } : {}),
      ...(typeof raw.invert === 'boolean' ? { invert: raw.invert } : {}),
    };
    return normalizeClipMask(merged) ?? merged;
  }
  const maskType = isValidClipMaskType(raw.type) ? raw.type : 'rectangle';
  const rawPts = Array.isArray(raw.points) ? raw.points : undefined;
  const ptsArePercent = Boolean(
    rawPts?.some((pt) => Array.isArray(pt) && (Number(pt[0]) > 1 || Number(pt[1]) > 1)),
  );
  const points = rawPts
    ? (rawPts
        .filter((pt): pt is [unknown, unknown] => Array.isArray(pt) && pt.length >= 2)
        .map(([px, py]) => [
          ptsArePercent ? Number(px) / 100 : Number(px),
          ptsArePercent ? Number(py) / 100 : Number(py),
        ]) as Array<[number, number]>)
    : undefined;
  const candidate: ClipMask = {
    type: maskType,
    x: normCoord(raw.x) ?? 0.15,
    y: normCoord(raw.y) ?? 0.15,
    width: normCoord(raw.width) ?? 0.7,
    height: normCoord(raw.height) ?? 0.7,
    ...(normCoord(raw.feather, 0.5) !== undefined ? { feather: normCoord(raw.feather, 0.5) } : {}),
    ...(normCoord(raw.cornerRadius, 0.5) !== undefined ? { cornerRadius: normCoord(raw.cornerRadius, 0.5) } : {}),
    ...(points ? { points } : {}),
    ...(typeof raw.invert === 'boolean' ? { invert: raw.invert } : {}),
    ...(typeof raw.maskSrc === 'string' ? { maskSrc: raw.maskSrc } : {}),
    ...(typeof raw.maskAssetId === 'string' ? { maskAssetId: raw.maskAssetId } : {}),
    ...(raw.maskChannel === 'luminance' || raw.maskChannel === 'alpha' ? { maskChannel: raw.maskChannel } : {}),
  };
  return normalizeClipMask(candidate) ?? candidate;
}

export function expandItemProps(
  kind: TimelineItemKind,
  rawProps: Record<string, unknown>,
  existingProps?: Record<string, unknown>,
): Record<string, unknown> {
  let merged: Record<string, unknown> = { ...(existingProps ?? {}), ...rawProps };

  // Expand textStylePreset defaults cleanly when specified
  if (kind === 'text' && typeof rawProps.textStylePreset === 'string') {
    const preset = TEXT_STYLE_PRESETS.find((p) => p.id === rawProps.textStylePreset);
    if (preset) {
      merged = { ...(existingProps ?? {}), ...preset.patch, ...rawProps };
    }
  }
  if (kind === 'text' && typeof rawProps.backgroundColor === 'string' && rawProps.backgroundOpacity === undefined && merged.backgroundOpacity === undefined) {
    merged.backgroundOpacity = 100;
  }

  // Expand paperPreset defaults for solid layers
  if (kind === 'solid' && typeof rawProps.paperPreset === 'string') {
    const preset = PAPER_BACKGROUND_PRESETS.find((p) => p.id === rawProps.paperPreset);
    if (preset) {
      merged = {
        ...(existingProps ?? {}),
        paperCenterColor: preset.colors[0],
        paperMidColor: preset.colors[1],
        paperEdgeColor: preset.colors[2],
        paperLineColor: preset.lineColor,
        paperGrain: preset.defaultGrain,
        paperVignette: preset.defaultVignette,
        paperAccentLine: preset.defaultAccentLine,
        ...rawProps,
      };
    }
  }

  // Expand layerShadowPreset
  if (typeof rawProps.layerShadowPreset === 'string') {
    const preset = LAYER_SHADOW_PRESETS[rawProps.layerShadowPreset as keyof typeof LAYER_SHADOW_PRESETS];
    if (preset) {
      merged = { ...(existingProps ?? {}), ...preset.patch, ...rawProps };
    }
  }

  // Expand shape defaults
  if (kind === 'shape' && typeof merged.shapeKind === 'string') {
    const def = VECTOR_SHAPE_DEFAULTS[merged.shapeKind as VectorShapeKind];
    if (def) {
      merged = { ...def, ...merged };
    }
  }

  return merged;
}

export function buildEffectInstance(
  doc: ProjectDoc,
  assetId: string,
  propertyOverrides?: Record<string, unknown>,
): ClipEffect {
  const builtin = FX_CATALOG[assetId] ?? LUT_CATALOG[assetId];
  const custom = doc.customShaders?.[assetId];
  if (!builtin && !custom) {
    throw new Error(`未知特效或 LUT ID "${assetId}"。可通过 browse_library(category="fx"|"luts") 查询。`);
  }
  const overrides: Record<string, number | number[]> = {};
  if (propertyOverrides) {
    for (const [k, v] of Object.entries(propertyOverrides)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        overrides[k] = v;
      } else if (Array.isArray(v) && v.every((n) => typeof n === 'number')) {
        overrides[k] = v as number[];
      }
    }
  }
  return {
    id: `fx-${randomUUID().slice(0, 8)}`,
    assetId,
    ...(Object.keys(overrides).length ? { overrides } : {}),
  };
}

export function buildTransitionRecord(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  raw: Record<string, unknown>,
): TransitionItem {
  const incomingItemId = resolveItemByIdOrPrefix(
    timeline,
    typeof raw.incomingItemId === 'string' ? raw.incomingItemId : undefined,
  );
  const trackItems = Object.values(timeline.items)
    .filter((it) => it.track === incomingItemId.track && it.id !== incomingItemId.id)
    .sort((a, b) => a.startFrame - b.startFrame);

  const outgoingItem =
    typeof raw.outgoingItemId === 'string'
      ? resolveItemByIdOrPrefix(timeline, raw.outgoingItemId)
      : [...trackItems]
          .reverse()
          .find((it) => it.startFrame + it.durationInFrames <= incomingItemId.startFrame + 2) ?? trackItems[0];

  if (!outgoingItem) {
    throw new Error(`找不到与 "${incomingItemId.id}" 相邻的前序转场片段。`);
  }
  if (outgoingItem.track !== incomingItemId.track) {
    throw new Error('转场两端的片段必须位于同一条轨道上。');
  }
  const outEnd = outgoingItem.startFrame + outgoingItem.durationInFrames;
  if (Math.abs(outEnd - incomingItemId.startFrame) > 2) {
    throw new Error('只有紧邻的片段之间才能添加转场，请先合拢两段间的空隙。');
  }

  const rawTypeOrAsset = String(raw.assetId ?? raw.transitionType ?? raw.type ?? 'builtin:tr-cross-dissolve');
  let transitionType: TransitionType | null = null;
  let customFrag: string | undefined;
  let customUniforms: Record<string, number> | undefined;
  let customLabel: string | undefined;

  if (rawTypeOrAsset.startsWith('custom:')) {
    const customDef = doc.customShaders?.[rawTypeOrAsset];
    if (!customDef) throw new Error(`找不到自定义转场 "${rawTypeOrAsset}"。`);
    transitionType = 'custom-shader';
    customFrag = customDef.frag;
    customLabel = customDef.name;
    if (isRecord(raw.customUniforms)) {
      customUniforms = {};
      for (const [k, v] of Object.entries(raw.customUniforms)) {
        if (typeof v === 'number') customUniforms[k] = v;
      }
    }
  } else {
    transitionType = parseBuiltinTransitionId(rawTypeOrAsset);
    if (!transitionType && (TRANSITION_ORDER as readonly string[]).includes(rawTypeOrAsset)) {
      transitionType = rawTypeOrAsset as TransitionType;
    }
    if (!transitionType && (AUDIO_TRANSITION_ORDER as readonly string[]).includes(rawTypeOrAsset)) {
      transitionType = rawTypeOrAsset as TransitionType;
    }
  }

  if (!transitionType) {
    throw new Error(`不支持的转场类型 "${rawTypeOrAsset}"。`);
  }
  if (transitionType === 'audio-cross-fade') {
    if (outgoingItem.kind !== 'audio' || incomingItemId.kind !== 'audio') {
      throw new Error('「声音淡入淡出」仅适用于音频轨上的音频片段。');
    }
  } else if (outgoingItem.kind === 'audio' || incomingItemId.kind === 'audio') {
    throw new Error('音频片段仅支持「声音淡入淡出」过渡效果。');
  }

  let direction: TransitionDirection | undefined;
  if (raw.direction !== undefined && raw.direction !== null) {
    if (typeof raw.direction !== 'string') {
      throw new Error('转场方向 direction 必须是 left、right、up 或 down。');
    }
    const trimmedDir = raw.direction.trim();
    if (trimmedDir.length > 0) {
      if (trimmedDir !== 'left' && trimmedDir !== 'right' && trimmedDir !== 'up' && trimmedDir !== 'down') {
        throw new Error(`不支持的转场方向 "${trimmedDir}"，仅支持 left、right、up、down。`);
      }
      direction = trimmedDir;
    }
  }

  return {
    id: `tr-${randomUUID().slice(0, 8)}`,
    type: transitionType,
    durationInFrames: Math.max(1, Math.round(Number(raw.durationInFrames ?? Math.round(timeline.fps * 0.5)))),
    outgoingItemId: outgoingItem.id,
    incomingItemId: incomingItemId.id,
    trackId: incomingItemId.track,
    enabled: raw.enabled !== false,
    ...(direction ? { direction } : {}),
    ...(typeof raw.originX === 'number' ? { originX: raw.originX } : {}),
    ...(typeof raw.originY === 'number' ? { originY: raw.originY } : {}),
    ...(typeof raw.lineColor === 'string' ? { lineColor: raw.lineColor } : {}),
    ...(typeof raw.lineWidthPx === 'number' ? { lineWidthPx: raw.lineWidthPx } : {}),
    ...(customFrag ? { customFrag } : {}),
    ...(customUniforms ? { customUniforms } : {}),
    ...(customLabel ? { customLabel } : {}),
  };
}

// ── Captions Authoring ────────────────────────────────────────────────────────

export function applyCaptionsAction(
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): { timeline: TimelineDoc; result: Record<string, unknown> } {
  const action = String(args.action ?? '').trim();
  let payload: Record<string, unknown> = {};
  if (typeof args.json === 'string') {
    const parsed: unknown = JSON.parse(args.json);
    if (!isRecord(parsed)) {
      throw new Error('edit_captions 参数 json 必须是 JSON 对象。');
    }
    payload = parsed;
  } else if (isRecord(args.json)) {
    payload = args.json;
  }

  const capTrackRef = (args.captionTrackId ?? args.captionsItemId) as string | undefined;
  const capTrackId = resolveTrackId(timeline, capTrackRef, 'caption');
  const shouldMirrorLegacyCaptions = capTrackId === 'C1' || !timeline.tracks['C1'];

  const isReadOnlyCaptionAction =
    action === 'source_list' ||
    (action === 'template' && !args.templatePreset && !args.preset) ||
    (action === 'track' && args.list === true);
  if (!isReadOnlyCaptionAction && timeline.tracks[capTrackId]?.locked === true) {
    throw new Error('该轨道已锁定，无法修改或放置片段');
  }

  const ensureTrack = (tl: TimelineDoc, tid: string) => {
    if (!tl.tracks[tid] || !tl.trackOrder.includes(tid)) {
      throw new Error(`Track not found: 找不到字幕轨道 "${tid}"。`);
    }
    if (!tl.tracks[tid]!.captions) {
      tl.tracks[tid]!.captions =
        tid === 'C1' && tl.captions ? structuredClone(tl.captions) : { ...DEFAULT_CAPTIONS_DATA };
    }
    return tl.tracks[tid]!.captions!;
  };

  if (action === 'hide_overlay') {
    timeline.captionsHidden = true;
    return { timeline, result: { ok: true, captionsHidden: true } };
  }
  if (action === 'show_overlay') {
    timeline.captionsHidden = false;
    return { timeline, result: { ok: true, captionsHidden: false } };
  }
  if (action === 'template' && !args.templatePreset && !args.preset) {
    return {
      timeline,
      result: {
        ok: true,
        templates: CAPTION_STYLES.map((s) => ({ id: s.id, label: s.label, labelZh: s.labelZh, hint: s.hint })),
      },
    };
  }

  const caps = ensureTrack(timeline, capTrackId);
  const rawPacing = payload.pacing ?? args.pacing;
  const requestedPacing: 'word' | 'phrase' | undefined =
    rawPacing === 'word' || rawPacing === 'phrase' ? rawPacing : undefined;
  const rawMaxLines = payload.maxLines ?? args.maxLines;
  const requestedMaxLines =
    typeof rawMaxLines === 'number' && Number.isFinite(rawMaxLines) && rawMaxLines >= 1
      ? Math.round(rawMaxLines)
      : undefined;
  const applyCommonCaptionPolicy = (targetCaps: CaptionsData): void => {
    if (requestedPacing) {
      targetCaps.pacing = requestedPacing;
    }
    if (requestedMaxLines !== undefined) {
      targetCaps.styleOverride = {
        ...(targetCaps.styleOverride ?? {}),
        maxLines: requestedMaxLines,
      };
    }
  };

  switch (action) {
    case 'enable': {
      caps.enabled = true;
      const preset = (args.preset ?? args.templatePreset) as string | undefined;
      if (preset && preset !== 'auto' && CAPTION_STYLES.some((s) => s.id === preset)) {
        caps.template = preset as CaptionTemplate;
      }
      if (!caps.sourceMode && !caps.sourceItemId && !caps.words?.length) {
        caps.sourceMode = 'timeline';
      }
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captionTrackId: capTrackId, captions: caps } };
    }
    case 'disable': {
      caps.enabled = false;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captionTrackId: capTrackId, enabled: false } };
    }
    case 'template': {
      const preset = String(args.templatePreset ?? args.preset ?? '').trim();
      if (!CAPTION_STYLES.some((s) => s.id === preset)) {
        throw new Error(`未知字幕模板 "${preset}"。`);
      }
      caps.template = preset as CaptionTemplate;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, template: caps.template, pacing: caps.pacing } };
    }
    case 'animation': {
      const motion = String(args.motionPreset ?? payload.motionPreset ?? 'none') as CaptionMotionPreset;
      if (!CAPTION_MOTION_OPTIONS.some((m) => m.id === motion)) {
        throw new Error(`未知字幕动效 "${motion}"。`);
      }
      caps.motionPreset = motion;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, motionPreset: motion, pacing: caps.pacing } };
    }
    case 'style': {
      const override: CaptionStyleOverride = { ...(caps.styleOverride ?? {}) };
      const mapFields: Array<[string, keyof CaptionStyleOverride]> = [
        ['font', 'fontFamily'],
        ['fontFamily', 'fontFamily'],
        ['fontAssetId', 'fontAssetId'],
        ['color', 'color'],
        ['weight', 'fontWeight'],
        ['fontWeight', 'fontWeight'],
        ['fontStyle', 'fontStyle'],
        ['textAlign', 'textAlign'],
        ['align', 'textAlign'],
        ['underline', 'underline'],
        ['strike', 'strike'],
        ['letterSpacing', 'letterSpacing'],
        ['lineHeight', 'lineHeight'],
        ['strokeColor', 'strokeColor'],
        ['strokeWidth', 'strokeWidth'],
        ['strokeOpacity', 'strokeOpacity'],
        ['highlightColor', 'highlightColor'],
        ['highlightBackground', 'highlightBackground'],
        ['background', 'background'],
        ['backgroundColor', 'background'],
        ['backgroundOpacity', 'backgroundOpacity'],
        ['borderRadius', 'boxBorderRadius'],
        ['boxBorderRadius', 'boxBorderRadius'],
        ['textTransform', 'textTransform'],
        ['displayMode', 'displayMode'],
        ['wordsPerPage', 'wordsPerPage'],
        ['maxLines', 'maxLines'],
        ['wholeLine', 'wholeLine'],
      ];
      for (const [srcK, dstK] of mapFields) {
        if (payload[srcK] !== undefined) {
          (override as Record<string, unknown>)[dstK] = payload[srcK];
        }
      }
      if (override.fontWeight !== undefined) {
        const rawWeight = override.fontWeight as unknown;
        let resolvedWeight: number | null = null;
        if (typeof rawWeight === 'number' && Number.isFinite(rawWeight)) {
          resolvedWeight = Math.max(100, Math.min(900, Math.round(rawWeight)));
        } else if (typeof rawWeight === 'string') {
          const wLower = rawWeight.trim().toLowerCase();
          if (wLower === 'normal' || wLower === 'regular') resolvedWeight = 400;
          else if (wLower === 'bold' || wLower === 'bolder') resolvedWeight = 700;
          else if (wLower === 'lighter') resolvedWeight = 300;
          else if (wLower) {
            const parsed = Number(wLower);
            if (Number.isFinite(parsed)) {
              resolvedWeight = Math.max(100, Math.min(900, Math.round(parsed)));
            }
          }
        }
        if (resolvedWeight !== null) {
          override.fontWeight = resolvedWeight;
        } else {
          delete override.fontWeight;
        }
      }
      const rawSize = payload.sizePx ?? payload.fontSize ?? payload.fontSizeRatio;
      if (typeof rawSize === 'number' && Number.isFinite(rawSize)) {
        override.fontSize = rawSize > 2 ? rawSize / Math.max(1, timeline.height) : rawSize;
      }
      caps.styleOverride = override;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, styleOverride: caps.styleOverride, pacing: caps.pacing } };
    }
    case 'layout': {
      const layout: CaptionLayout = { ...(caps.layout ?? {}) };
      if (typeof payload.preset === 'string') layout.anchor = payload.preset as CaptionLayout['anchor'];
      if (typeof payload.anchor === 'string') layout.anchor = payload.anchor as CaptionLayout['anchor'];
      for (const k of ['offsetXRatio', 'offsetYRatio', 'widthRatio', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity'] as const) {
        if (typeof payload[k] === 'number') layout[k] = payload[k] as number;
      }
      if (isRecord(payload.transforms)) {
        for (const k of ['scale', 'scaleX', 'scaleY', 'rotation', 'opacity'] as const) {
          if (typeof payload.transforms[k] === 'number') layout[k] = payload.transforms[k] as number;
        }
      }
      caps.layout = layout;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, layout, pacing: caps.pacing } };
    }
    case 'positions': {
      const patchEntryPosition = (
        entry: CaptionSourceEntry,
        src: Record<string, unknown>,
      ): CaptionSourceEntry => {
        const next: CaptionSourceEntry = { ...entry };
        const rawAnchor = src.anchor ?? src.preset;
        if (typeof rawAnchor === 'string' && rawAnchor.trim()) {
          next.anchor = rawAnchor.trim() as CaptionAnchor;
        }
        for (const k of [
          'offsetXRatio',
          'offsetYRatio',
          'widthRatio',
          'heightRatio',
          'scale',
          'rotation',
          'opacity',
        ] as const) {
          if (typeof src[k] === 'number' && Number.isFinite(src[k])) {
            next[k] = src[k] as number;
          }
        }
        if (typeof src.slotId === 'string') {
          next.slotId = src.slotId.trim() || undefined;
        } else if (src.slotId === null) {
          delete next.slotId;
        }
        return next;
      };

      const singleSourceId =
        typeof (payload.sourceId ?? args.sourceId) === 'string'
          ? String(payload.sourceId ?? args.sourceId).trim()
          : '';
      const entryUpdates = Array.isArray(payload.positions)
        ? payload.positions
        : Array.isArray(payload.entries)
          ? payload.entries
          : singleSourceId
            ? [payload]
            : [];

      const updatedSourceIds: string[] = [];
      if (entryUpdates.length > 0 && Array.isArray(caps.sourceEntries)) {
        const nextEntries = [...caps.sourceEntries];
        for (const rawUpd of entryUpdates) {
          if (!isRecord(rawUpd)) continue;
          const targetId = String(
            rawUpd.sourceId ?? rawUpd.id ?? rawUpd.itemId ?? singleSourceId,
          ).trim();
          if (!targetId) continue;
          for (let i = 0; i < nextEntries.length; i += 1) {
            const ent = nextEntries[i]!;
            if (ent.id === targetId || ent.itemId === targetId) {
              nextEntries[i] = patchEntryPosition(ent, rawUpd);
              updatedSourceIds.push(ent.id);
            }
          }
        }
        caps.sourceEntries = nextEntries;
      }

      const hasTopLevelLayoutField =
        typeof payload.preset === 'string' ||
        typeof payload.anchor === 'string' ||
        isRecord(payload.transforms) ||
        ['offsetXRatio', 'offsetYRatio', 'widthRatio', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity'].some(
          (k) => typeof payload[k] === 'number',
        );
      if (hasTopLevelLayoutField && !singleSourceId) {
        const layout: CaptionLayout = { ...(caps.layout ?? {}) };
        if (typeof payload.preset === 'string') layout.anchor = payload.preset as CaptionLayout['anchor'];
        if (typeof payload.anchor === 'string') layout.anchor = payload.anchor as CaptionLayout['anchor'];
        for (const k of ['offsetXRatio', 'offsetYRatio', 'widthRatio', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity'] as const) {
          if (typeof payload[k] === 'number' && Number.isFinite(payload[k])) layout[k] = payload[k] as number;
        }
        if (isRecord(payload.transforms)) {
          for (const k of ['scale', 'scaleX', 'scaleY', 'rotation', 'opacity'] as const) {
            if (typeof payload.transforms[k] === 'number' && Number.isFinite(payload.transforms[k])) {
              layout[k] = payload.transforms[k] as number;
            }
          }
        }
        caps.layout = layout;
      }

      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: {
          ok: true,
          captionTrackId: capTrackId,
          layout: caps.layout,
          sourceEntries: caps.sourceEntries ?? [],
          updatedSourceIds,
          pacing: caps.pacing,
        },
      };
    }
    case 'layout_policy': {
      const rawMode = payload.mode ?? args.mode;
      const rawPolicy = isRecord(payload.layoutPolicy) ? payload.layoutPolicy : payload;
      if (rawMode === null) {
        caps.layoutPolicy = null;
      } else if (rawPolicy.mode === 'single-lane' || rawPolicy.mode === 'auto-stack') {
        const maxVisible =
          typeof rawPolicy.maxVisibleSources === 'number' &&
          Number.isFinite(rawPolicy.maxVisibleSources) &&
          rawPolicy.maxVisibleSources >= 1
            ? Math.round(rawPolicy.maxVisibleSources)
            : undefined;
        caps.layoutPolicy = {
          mode: rawPolicy.mode,
          ...(maxVisible !== undefined ? { maxVisibleSources: maxVisible } : {}),
        };
      } else if (rawPolicy.mode === 'manual-slots' && Array.isArray(rawPolicy.slots)) {
        caps.layoutPolicy = {
          mode: 'manual-slots',
          slots: rawPolicy.slots as NonNullable<Extract<CaptionsData['layoutPolicy'], { mode: 'manual-slots' }>>['slots'],
        };
      }
      const override: CaptionStyleOverride = { ...(caps.styleOverride ?? {}) };
      if (typeof payload.wordsPerPage === 'number' && Number.isFinite(payload.wordsPerPage) && payload.wordsPerPage >= 1) {
        override.wordsPerPage = Math.round(payload.wordsPerPage);
      }
      if (typeof payload.wholeLine === 'boolean') {
        override.wholeLine = payload.wholeLine;
      }
      if (Object.keys(override).length > 0) {
        caps.styleOverride = override;
      }
      applyCommonCaptionPolicy(caps);
      const sourceId = typeof (payload.sourceId ?? args.sourceId) === 'string'
        ? String(payload.sourceId ?? args.sourceId).trim()
        : '';
      if (sourceId && requestedMaxLines !== undefined) {
        caps.perSource = {
          ...(caps.perSource ?? {}),
          [sourceId]: {
            ...(caps.perSource?.[sourceId] ?? {}),
            maxLines: requestedMaxLines,
          },
        };
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: {
          ok: true,
          layoutPolicy: caps.layoutPolicy ?? null,
          pacing: caps.pacing,
          styleOverride: caps.styleOverride,
        },
      };
    }
    case 'cue_add': {
      caps.enabled = true;
      const hadNoWords = (caps.words?.length ?? 0) === 0;
      const list = Array.isArray(payload.cues) ? payload.cues : [payload];
      const words = [...(caps.words ?? [])];
      const added: TranscriptWord[] = [];
      for (const entry of list) {
        if (!isRecord(entry) || typeof entry.text !== 'string') continue;
        const start = Math.max(0, Math.round(Number(entry.startMs ?? 0)));
        const end = Math.max(start + 100, Math.round(Number(entry.endMs ?? start + 2000)));
        const cue: TranscriptWord = {
          id: `cue-${randomUUID().slice(0, 8)}`,
          text: entry.text,
          start,
          end,
        };
        words.push(cue);
        added.push(cue);
      }
      words.sort((a, b) => a.start - b.start || a.end - b.end);
      caps.words = words;
      if (requestedPacing) {
        caps.pacing = requestedPacing;
      } else if (hadNoWords && caps.pacing === 'phrase') {
        caps.pacing = 'word';
      }
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: { ok: true, captionTrackId: capTrackId, addedCount: added.length, totalCues: words.length, pacing: caps.pacing, added },
      };
    }
    case 'cue_update': {
      const updates = Array.isArray(payload.cues) ? payload.cues : [{ ...args, ...payload }];
      const words = [...(caps.words ?? [])];
      const minDurMs = Math.max(40, Math.round((2 / Math.max(1, timeline.fps)) * 1000));
      let updatedCount = 0;
      for (const upd of updates) {
        if (!isRecord(upd)) continue;
        let idx = typeof upd.cueId === 'string' ? words.findIndex((w) => w.id === upd.cueId) : -1;
        if (idx < 0 && typeof upd.index === 'number') {
          idx = upd.index;
        }
        if (!Number.isInteger(idx) || idx < 0 || idx >= words.length) continue;
        const cur = words[idx]!;
        const rawStart = upd.startMs ?? upd.start;
        const rawEnd = upd.endMs ?? upd.end;
        const hasStart = typeof rawStart === 'number' && Number.isFinite(rawStart);
        const hasEnd = typeof rawEnd === 'number' && Number.isFinite(rawEnd);
        const nextStart = hasStart ? Math.max(0, Math.round(rawStart)) : cur.start;
        const nextEnd = hasEnd
          ? Math.max(nextStart + minDurMs, Math.round(rawEnd))
          : hasStart
            ? Math.max(nextStart + minDurMs, cur.end)
            : cur.end;
        words[idx] = {
          ...cur,
          ...(typeof upd.text === 'string' ? { text: upd.text } : {}),
          ...(hasStart || hasEnd ? { start: nextStart, end: nextEnd } : {}),
        };
        updatedCount += 1;
      }
      words.sort((a, b) => a.start - b.start || a.end - b.end);
      caps.words = words;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: {
          ok: true,
          captionTrackId: capTrackId,
          updatedCount,
          totalCues: words.length,
          ...(updatedCount === 0
            ? {
                warning: '未命中任何字幕块，请检查 cueId 或 index 是否有效。',
                message: '未命中任何字幕块，请检查 cueId 或 index 是否有效。',
              }
            : {}),
        },
      };
    }
    case 'cue_timing': {
      const updates = Array.isArray(payload.cues) ? payload.cues : [{ ...args, ...payload }];
      const words = [...(caps.words ?? [])];
      const minDurMs = Math.max(40, Math.round((2 / Math.max(1, timeline.fps)) * 1000));
      let updatedCount = 0;
      for (const upd of updates) {
        if (!isRecord(upd)) continue;
        const cueId = typeof upd.cueId === 'string' ? upd.cueId : undefined;
        const index = typeof upd.index === 'number' ? upd.index : -1;
        const idx = cueId ? words.findIndex((w) => w.id === cueId) : index;
        if (idx < 0 || idx >= words.length) continue;
        const cur = words[idx]!;
        const rawStart = upd.startMs ?? upd.start;
        const rawEnd = upd.endMs ?? upd.end;
        const nextStart = typeof rawStart === 'number' && Number.isFinite(rawStart) ? Math.max(0, Math.round(rawStart)) : cur.start;
        const nextEnd =
          typeof rawEnd === 'number' && Number.isFinite(rawEnd)
            ? Math.max(nextStart + minDurMs, Math.round(rawEnd))
            : Math.max(nextStart + minDurMs, cur.end);
        words[idx] = { ...cur, start: nextStart, end: nextEnd };
        updatedCount += 1;
      }
      words.sort((a, b) => a.start - b.start || a.end - b.end);
      caps.words = words;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captionTrackId: capTrackId, updatedCount, totalCues: words.length, cues: words } };
    }
    case 'cue_split': {
      const words = [...(caps.words ?? [])];
      const cueId = typeof (payload.cueId ?? args.cueId) === 'string' ? String(payload.cueId ?? args.cueId) : undefined;
      const index = typeof (payload.index ?? args.index) === 'number' ? Number(payload.index ?? args.index) : -1;
      const idx = cueId ? words.findIndex((w) => w.id === cueId) : index;
      if (idx < 0 || idx >= words.length) {
        throw new Error('找不到要切分的字幕块。');
      }
      const cur = words[idx]!;
      const minHalfMs = Math.max(20, Math.round((1 / Math.max(1, timeline.fps)) * 1000));
      if (cur.end - cur.start < minHalfMs * 2) {
        throw new Error('字幕块时长太短，无法切分。');
      }
      const rawSplitMs = payload.splitMs ?? args.splitMs;
      const splitMs =
        typeof rawSplitMs === 'number' && Number.isFinite(rawSplitMs)
          ? Math.max(cur.start + minHalfMs, Math.min(cur.end - minHalfMs, Math.round(rawSplitMs)))
          : Math.round((cur.start + cur.end) / 2);

      const rawLeftText = payload.leftText ?? args.leftText;
      const rawRightText = payload.rightText ?? args.rightText;
      const explicitLeft = typeof rawLeftText === 'string' ? rawLeftText.trim() : '';
      const explicitRight = typeof rawRightText === 'string' ? rawRightText.trim() : '';

      let leftText = cur.text;
      let rightText = cur.text;
      if (explicitLeft && explicitRight) {
        leftText = explicitLeft;
        rightText = explicitRight;
      } else if (cur.text.length >= 2) {
        const rawCharIdx = payload.splitCharIndex ?? args.splitCharIndex;
        const ratio = (splitMs - cur.start) / Math.max(1, cur.end - cur.start);
        const charIdx =
          typeof rawCharIdx === 'number' && Number.isFinite(rawCharIdx)
            ? Math.max(1, Math.min(cur.text.length - 1, Math.round(rawCharIdx)))
            : Math.max(1, Math.min(cur.text.length - 1, Math.round(cur.text.length * ratio)));
        leftText = cur.text.slice(0, charIdx).trim() || cur.text;
        rightText = cur.text.slice(charIdx).trim() || cur.text;
      }

      const leftCue: TranscriptWord = { ...cur, text: leftText, end: splitMs };
      const rightCue: TranscriptWord = {
        ...cur,
        id: `cue-${randomUUID().slice(0, 8)}`,
        text: rightText,
        start: splitMs,
        end: cur.end,
      };
      words.splice(idx, 1, leftCue, rightCue);
      caps.words = words;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: { ok: true, captionTrackId: capTrackId, leftCue, rightCue, totalCues: words.length },
      };
    }
    case 'cue_merge': {
      const words = [...(caps.words ?? [])];
      const rawIds = Array.isArray(payload.cueIds)
        ? payload.cueIds.map(String)
        : Array.isArray(args.cueIds)
          ? args.cueIds.map(String)
          : null;
      let indices: number[] = [];
      if (rawIds && rawIds.length > 0) {
        const idSet = new Set(rawIds);
        indices = words
          .map((w, i) => (w.id && idSet.has(w.id) ? i : -1))
          .filter((i) => i >= 0);
      } else {
        const cueId = typeof (payload.cueId ?? args.cueId) === 'string' ? String(payload.cueId ?? args.cueId) : undefined;
        const baseIdx = cueId
          ? words.findIndex((w) => w.id === cueId)
          : typeof (payload.index ?? args.index) === 'number'
            ? Number(payload.index ?? args.index)
            : -1;
        if (baseIdx >= 0 && baseIdx + 1 < words.length) {
          indices = [baseIdx, baseIdx + 1];
        }
      }
      indices = [...new Set(indices)].sort((a, b) => a - b);
      if (indices.length < 2) {
        throw new Error('至少需要两条字幕块才能合并。');
      }
      const selected = indices.map((i) => words[i]!);
      const rawMergedText = payload.mergedText ?? args.mergedText;
      let mergedText =
        typeof rawMergedText === 'string' && rawMergedText.trim().length > 0
          ? rawMergedText.trim()
          : '';
      if (!mergedText) {
        for (const part of selected) {
          const t = part.text.trim();
          if (!t) continue;
          if (!mergedText) {
            mergedText = t;
          } else if (
            /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]$/.test(mergedText) ||
            /^[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(t)
          ) {
            mergedText += t;
          } else {
            mergedText += ` ${t}`;
          }
        }
      }
      const mergedCue: TranscriptWord = {
        ...selected[0]!,
        id: selected[0]!.id ?? `cue-${randomUUID().slice(0, 8)}`,
        text: mergedText,
        start: Math.min(...selected.map((c) => c.start)),
        end: Math.max(...selected.map((c) => c.end)),
      };
      const dropSet = new Set(indices);
      const nextWords: TranscriptWord[] = [];
      for (let i = 0; i < words.length; i += 1) {
        if (i === indices[0]) {
          nextWords.push(mergedCue);
        } else if (!dropSet.has(i)) {
          nextWords.push(words[i]!);
        }
      }
      nextWords.sort((a, b) => a.start - b.start || a.end - b.end);
      caps.words = nextWords;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: { ok: true, captionTrackId: capTrackId, mergedCue, totalCues: nextWords.length },
      };
    }
    case 'cue_remove': {
      let words = [...(caps.words ?? [])];
      if (payload.clearAll === true) {
        words = [];
      } else if (Array.isArray(payload.cueIds)) {
        const drop = new Set(payload.cueIds.map(String));
        words = words.filter((w) => !w.id || !drop.has(w.id));
      } else if (typeof payload.cueId === 'string') {
        const beforeLen = words.length;
        words = words.filter((w) => w.id !== payload.cueId);
        if (
          words.length === beforeLen &&
          typeof payload.index === 'number' &&
          payload.index >= 0 &&
          payload.index < words.length
        ) {
          words.splice(payload.index, 1);
        }
      } else if (typeof payload.index === 'number' && payload.index >= 0 && payload.index < words.length) {
        words.splice(payload.index, 1);
      }
      caps.words = words;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captionTrackId: capTrackId, remainingCues: words.length } };
    }
    case 'import_srt': {
      const srtText = String(payload.srt ?? payload.content ?? args.srtContent ?? args.srt ?? args.content ?? '');
      const cues = parseSrt(srtText).map((c) => ({ ...c, id: `cue-${randomUUID().slice(0, 8)}` }));
      const mode = String(payload.mode ?? (payload.createTrack ? 'create_track' : 'replace'));
      const srtPacing: 'word' | 'phrase' = requestedPacing === 'phrase' ? 'phrase' : 'word';
      let targetTrack = capTrackId;
      if (mode === 'create_track') {
        let num = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'caption').length + 1;
        while (timeline.tracks[`C${num}`]) num += 1;
        targetTrack = `C${num}`;
        timeline.trackOrder.unshift(targetTrack);
        timeline.itemOrderByTrack[targetTrack] = [];
        const newCaps: CaptionsData = { ...DEFAULT_CAPTIONS_DATA, enabled: true, pacing: srtPacing, words: cues };
        if (requestedMaxLines !== undefined) {
          newCaps.styleOverride = { maxLines: requestedMaxLines };
        }
        timeline.tracks[targetTrack] = {
          kind: 'caption',
          name: String(payload.name ?? targetTrack),
          captions: newCaps,
        };
      } else {
        const targetCaps = ensureTrack(timeline, targetTrack);
        targetCaps.enabled = true;
        targetCaps.pacing = srtPacing;
        delete targetCaps.sourceMode;
        delete targetCaps.sourceItemId;
        delete targetCaps.sources;
        if (requestedMaxLines !== undefined) {
          targetCaps.styleOverride = { ...(targetCaps.styleOverride ?? {}), maxLines: requestedMaxLines };
        }
        targetCaps.words = mode === 'append_lane' ? [...(targetCaps.words ?? []), ...cues] : cues;
        if (targetTrack === 'C1' || !timeline.tracks['C1']) {
          timeline.captions = structuredClone(targetCaps);
        }
      }
      return { timeline, result: { ok: true, captionTrackId: targetTrack, importedCues: cues.length, pacing: srtPacing } };
    }
    case 'paste_transcript': {
      const script = String(payload.script ?? payload.text ?? '').trim();
      const lines = script
        .split(/\r?\n+/)
        .map((l) => l.trim())
        .filter(Boolean);
      const totalMs = Math.max(1000, roundSeconds(timelineDurationFrames(timeline), timeline.fps) * 1000);
      const stepMs = lines.length ? totalMs / lines.length : 1000;
      const cues: TranscriptWord[] = lines.map((text, idx) => ({
        id: `cue-${randomUUID().slice(0, 8)}`,
        text,
        start: Math.round(idx * stepMs),
        end: Math.round((idx + 0.92) * stepMs),
      }));
      caps.enabled = true;
      caps.pacing = requestedPacing === 'phrase' ? 'phrase' : 'word';
      delete caps.sourceMode;
      delete caps.sourceItemId;
      delete caps.sources;
      caps.words = cues;
      if (requestedMaxLines !== undefined) {
        caps.styleOverride = { ...(caps.styleOverride ?? {}), maxLines: requestedMaxLines };
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captionTrackId: capTrackId, cueCount: cues.length, pacing: caps.pacing } };
    }
    case 'source_set':
    case 'source_add':
    case 'source_remove':
    case 'source_list': {
      if (action === 'source_list') {
        return { timeline, result: { ok: true, sourceMode: caps.sourceMode, sources: caps.sources ?? [], sourceEntries: caps.sourceEntries ?? [] } };
      }
      if (payload.mode === 'timeline') {
        caps.sourceMode = 'timeline';
        caps.sources = undefined;
      } else if (Array.isArray(payload.sources)) {
        const ids = payload.sources
          .map((s) => (typeof s === 'string' ? s : isRecord(s) ? String(s.itemId ?? s.trackId ?? '') : ''))
          .filter(Boolean);
        if (action === 'source_add') {
          caps.sources = [...new Set([...(caps.sources ?? []), ...ids])];
        } else if (action === 'source_remove') {
          const drop = new Set(ids);
          caps.sources = (caps.sources ?? []).filter((id) => !drop.has(id));
        } else {
          caps.sources = ids;
        }
        caps.sourceMode = 'item';
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captions: caps } };
    }
    case 'source_update': {
      const updates = Array.isArray(payload.updates)
        ? payload.updates
        : [{ ...args, ...payload }];
      const entries = [...(caps.sourceEntries ?? [])];
      const updatedEntries: CaptionSourceEntry[] = [];

      for (const rawUpd of updates) {
        if (!isRecord(rawUpd)) continue;
        const targetId = String(rawUpd.sourceId ?? rawUpd.id ?? '').trim();
        const targetItemId = typeof rawUpd.itemId === 'string' ? rawUpd.itemId.trim() : '';
        if (!targetId && !targetItemId) {
          throw new Error('edit_captions source_update 需要提供 sourceId、id 或 itemId。');
        }
        let idx = targetId
          ? entries.findIndex((e) => e.id === targetId || e.itemId === targetId)
          : -1;
        if (idx < 0 && targetItemId) {
          idx = entries.findIndex((e) => e.itemId === targetItemId || e.id === targetItemId);
        }
        if (idx < 0) {
          throw new Error(
            `edit_captions source_update 未找到匹配的字幕来源 "${targetId || targetItemId}"。`,
          );
        }

        const cur = entries[idx]!;
        const next: CaptionSourceEntry = { ...cur };
        if (typeof rawUpd.visible === 'boolean') next.visible = rawUpd.visible;
        if (typeof rawUpd.priority === 'number' && Number.isFinite(rawUpd.priority)) {
          next.priority = rawUpd.priority;
        }
        if (typeof rawUpd.slotId === 'string') {
          next.slotId = rawUpd.slotId.trim() || undefined;
        } else if (rawUpd.slotId === null) {
          delete next.slotId;
        }
        if (typeof rawUpd.label === 'string') next.label = rawUpd.label;
        if (typeof rawUpd.trackOrder === 'number' && Number.isFinite(rawUpd.trackOrder)) {
          next.trackOrder = Math.round(rawUpd.trackOrder);
        } else if (typeof rawUpd.trackOrder === 'string' && rawUpd.trackOrder.trim()) {
          const parsedOrder = Number(rawUpd.trackOrder.trim());
          if (Number.isFinite(parsedOrder)) next.trackOrder = Math.round(parsedOrder);
        }
        if (typeof rawUpd.anchor === 'string' && rawUpd.anchor.trim()) {
          next.anchor = rawUpd.anchor.trim() as CaptionAnchor;
        }
        for (const k of [
          'offsetXRatio',
          'offsetYRatio',
          'scale',
          'rotation',
          'opacity',
          'widthRatio',
          'heightRatio',
        ] as const) {
          if (typeof rawUpd[k] === 'number' && Number.isFinite(rawUpd[k])) {
            next[k] = rawUpd[k] as number;
          }
        }
        if (isRecord(rawUpd.style)) {
          next.style = { ...(cur.style ?? {}), ...(rawUpd.style as CaptionStyleOverride) };
        } else if (rawUpd.style === null) {
          delete next.style;
        }
        if (Array.isArray(rawUpd.words)) {
          const sanitized = sanitizeTranscriptWords(rawUpd.words);
          if (sanitized) next.words = sanitized;
        }
        if (typeof rawUpd.maxLines === 'number' && Number.isFinite(rawUpd.maxLines) && rawUpd.maxLines >= 1) {
          caps.perSource = {
            ...(caps.perSource ?? {}),
            [next.id]: {
              ...(caps.perSource?.[next.id] ?? {}),
              maxLines: Math.round(rawUpd.maxLines),
            },
          };
        }
        entries[idx] = next;
        updatedEntries.push(next);
      }

      caps.sourceEntries = entries;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: {
          ok: true,
          captionTrackId: capTrackId,
          updatedCount: updatedEntries.length,
          sourceEntries: caps.sourceEntries,
          perSource: caps.perSource ?? {},
          pacing: caps.pacing,
        },
      };
    }
    case 'display_text': {
      const overrides = { ...(caps.wordOverrides ?? {}) };
      if (payload.clearOverrides) {
        caps.wordOverrides = {};
      } else if (Array.isArray(payload.overrides)) {
        for (const entry of payload.overrides) {
          if (!isRecord(entry)) continue;
          const idx = typeof entry.wordIndex === 'number' ? entry.wordIndex : 0;
          if (entry.clear) {
            delete overrides[idx];
          } else {
            overrides[idx] = {
              ...(typeof entry.wordRef === 'string' ? { wordRef: entry.wordRef } : {}),
              ...(typeof entry.text === 'string' ? { text: entry.text } : {}),
              ...(typeof entry.hidden === 'boolean' ? { hidden: entry.hidden } : {}),
              ...(typeof entry.forcePageBreak === 'boolean' ? { forceBreak: entry.forcePageBreak } : {}),
            };
          }
        }
        caps.wordOverrides = overrides;
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, wordOverrides: caps.wordOverrides } };
    }
    case 'bilingual':
    case 'language_mode': {
      const mode = String(payload.mode ?? 'original');
      caps.bilingual = mode === 'bilingual';
      if (typeof payload.languageCode === 'string') caps.translationLang = payload.languageCode;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, bilingual: caps.bilingual, translationLang: caps.translationLang } };
    }
    case 'track': {
      if (args.list === true) {
        return {
          timeline,
          result: {
            ok: true,
            tracks: timeline.trackOrder.map((id, order) => ({ id, order, kind: trackKindOf(timeline, id) })),
          },
        };
      }
      const tid = resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined);
      const firstItem = Object.values(timeline.items).find((it) => it.track === tid);
      if (firstItem) {
        caps.sourceItemId = firstItem.id;
        caps.sourceMode = 'item';
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, sourceItemId: caps.sourceItemId ?? null } };
    }
    default: {
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, action, captions: caps } };
    }
  }
}

// ── Custom Shader Builder & Validator ─────────────────────────────────────────

export function buildAndValidateCustomShader(args: {
  type: 'effect' | 'transition';
  prompt?: string;
  name?: string;
  frag?: string;
  properties?: Array<{ key: string; label?: string; default?: number; min?: number; max?: number; step?: number }>;
}): SerializableFxDef {
  const prompt = (args.prompt ?? '').trim() || 'Custom shader';
  const slug = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'shader';
  const id = args.type === 'transition'
    ? `custom:tr-${slug}-${randomUUID().slice(0, 4)}`
    : `custom:fx-${slug}-${randomUUID().slice(0, 4)}`;

  const props = (args.properties ?? []).map((p) => ({
    key: p.key.replace(/[^a-zA-Z0-9_]/g, '_'),
    label: p.label ?? p.key,
    kind: 'number' as const,
    default: typeof p.default === 'number' ? p.default : 0.5,
    min: typeof p.min === 'number' ? p.min : 0,
    max: typeof p.max === 'number' ? p.max : 1,
    step: typeof p.step === 'number' ? p.step : 0.01,
    uniform: `u_${p.key.replace(/[^a-zA-Z0-9_]/g, '_')}`,
  }));

  let frag = args.frag?.trim();
  if (!frag) {
    const uniformLines = props.map((p) => `uniform float ${p.uniform};`).join('\n');
    if (args.type === 'transition') {
      frag = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
${uniformLines}
void main() {
  vec4 a = texture(u_outgoing, v_uv);
  vec4 b = texture(u_incoming, v_uv);
  float t = smoothstep(0.0, 1.0, u_progress);
  fragColor = mix(a, b, t);
}`;
    } else {
      const lower = prompt.toLowerCase();
      if (lower.includes('rgb') || lower.includes('chromatic') || lower.includes('aberration')) {
        frag = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_input;
${uniformLines}
void main() {
  vec2 off = vec2(0.006, 0.0);
  float r = texture(u_input, clamp(v_uv + off, 0.0, 1.0)).r;
  float g = texture(u_input, v_uv).g;
  float b = texture(u_input, clamp(v_uv - off, 0.0, 1.0)).b;
  float a = texture(u_input, v_uv).a;
  fragColor = vec4(r, g, b, a);
}`;
      } else {
        frag = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_input;
${uniformLines}
void main() {
  vec4 c = texture(u_input, v_uv);
  fragColor = c;
}`;
      }
    }
  }

  if (!frag.includes('void main')) {
    throw new Error('自定义 GLSL 着色器必须包含 void main() 入口。');
  }
  if (args.type === 'effect' && !frag.includes('u_input')) {
    throw new Error('效果着色器必须采样 uniform sampler2D u_input。');
  }
  if (args.type === 'transition' && (!frag.includes('u_outgoing') || !frag.includes('u_incoming'))) {
    throw new Error('转场着色器必须采样 uniform sampler2D u_outgoing 与 u_incoming。');
  }

  return {
    id,
    name: args.name?.trim() || prompt.slice(0, 40),
    desc: prompt,
    frag,
    props,
  };
}

export function sha1Hex(data: Buffer): string {
  return createHash('sha1').update(data).digest('hex');
}

export function normalizeWatermarkPatch(
  existing: Watermark | undefined,
  patch: Record<string, unknown>,
): Watermark {
  const cur = existing ?? { ...DEFAULT_WATERMARK };
  return {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
    text: typeof patch.text === 'string' ? patch.text : cur.text,
    position:
      patch.position === 'tl' || patch.position === 'tr' || patch.position === 'bl' || patch.position === 'br'
        ? patch.position
        : cur.position,
    opacity: typeof patch.opacity === 'number' ? Math.max(0, Math.min(1, patch.opacity)) : cur.opacity,
    ...(typeof patch.fontSize === 'number'
      ? { fontSize: Math.max(8, Math.min(200, patch.fontSize)) }
      : cur.fontSize !== undefined
        ? { fontSize: cur.fontSize }
        : {}),
    ...(typeof patch.color === 'string' ? { color: patch.color } : cur.color !== undefined ? { color: cur.color } : {}),
  };
}

export function createMarkerFromArgs(
  raw: Record<string, unknown>,
  timeline: TimelineDoc,
): Marker {
  const color = String(raw.color ?? 'yellow') as MarkerColor;
  const scope = raw.scope === 'item' ? 'item' : 'project';
  let itemId: string | undefined;
  if (scope === 'item') {
    itemId = resolveItemByIdOrPrefix(timeline, typeof raw.itemId === 'string' ? raw.itemId : undefined).id;
  }
  const fromFrame = Math.max(0, Math.round(Number(raw.fromFrame ?? 0)));
  const durationFrames = Math.max(0, Math.round(Number(raw.durationFrames ?? 0)));
  const note = String(raw.note ?? '').trim() || '标记';
  return {
    id: `mk-${randomUUID().slice(0, 8)}`,
    scope,
    ...(itemId ? { itemId } : {}),
    fromFrame,
    durationFrames,
    note,
    color,
  };
}

export function updateTrackConfig(
  timeline: TimelineDoc,
  trackId: string,
  patch: Record<string, unknown>,
): TrackConfig {
  const cur: TrackConfig = { ...(timeline.tracks[trackId] ?? { kind: trackKindOf(timeline, trackId), name: trackId }) };
  if (typeof patch.name === 'string') cur.name = patch.name;
  if (typeof patch.hidden === 'boolean') cur.hidden = patch.hidden;
  if (typeof patch.muted === 'boolean') cur.muted = patch.muted;
  if (typeof patch.soloed === 'boolean') cur.soloed = patch.soloed;
  if (typeof patch.locked === 'boolean') cur.locked = patch.locked;
  if (patch.visualRole === 'text' || patch.visualRole === 'effect') {
    cur.visualRole = patch.visualRole;
  } else if (patch.visualRole === null) {
    delete cur.visualRole;
  }
  if (typeof patch.heightPx === 'number' && Number.isFinite(patch.heightPx) && patch.heightPx > 0) {
    cur.heightPx = Math.max(20, Math.min(400, Math.round(patch.heightPx)));
  }
  if (typeof patch.isMain === 'boolean') {
    cur.isMain = patch.isMain;
    if (patch.isMain) {
      for (const [otherId, cfg] of Object.entries(timeline.tracks)) {
        if (otherId !== trackId && cfg?.isMain) {
          cfg.isMain = false;
        }
      }
      timeline.interaction = { ...(timeline.interaction ?? {}), mainTrackId: trackId };
    }
  }
  if (patch.role === 'anchor' || patch.role === 'follower') cur.role = patch.role;
  if (isRecord(patch.audioRouting)) {
    const ar = { ...(cur.audioRouting ?? {}) };
    if (typeof patch.audioRouting.gainDb === 'number') ar.gainDb = patch.audioRouting.gainDb;
    if (typeof patch.audioRouting.duckDepthDb === 'number') ar.duckDepthDb = patch.audioRouting.duckDepthDb;
    if (typeof patch.audioRouting.duckDb === 'number') ar.duckDepthDb = patch.audioRouting.duckDb;
    if (typeof patch.audioRouting.duckAttackMs === 'number') ar.duckAttackMs = patch.audioRouting.duckAttackMs;
    if (typeof patch.audioRouting.duckReleaseMs === 'number') ar.duckReleaseMs = patch.audioRouting.duckReleaseMs;
    if (typeof patch.audioRouting.duckByTrack === 'string') {
      ar.duckByTrack = resolveTrackId(timeline, patch.audioRouting.duckByTrack);
    } else if (patch.audioRouting.duckByTrack === null) {
      delete ar.duckByTrack;
    }
    cur.audioRouting = ar;
  }
  timeline.tracks[trackId] = cur;
  return cur;
}

export function detectTimelineCycle(
  doc: ProjectDoc,
  parentTimelineId: string,
  childTimelineId: string,
): boolean {
  if (parentTimelineId === childTimelineId) return true;
  const visited = new Set<string>();
  const stack = [childTimelineId];
  while (stack.length > 0) {
    const curId = stack.pop()!;
    if (curId === parentTimelineId) return true;
    if (visited.has(curId)) continue;
    visited.add(curId);
    const tl = doc.timelines[curId];
    if (!tl) continue;
    for (const item of Object.values(tl.items)) {
      if (item.kind === 'sequence' && item.timelineId) {
        stack.push(item.timelineId);
      }
    }
  }
  return false;
}

export {
  ASPECT_PRESETS,
  CAMERA_PRESETS,
  EXPLAINER_TEMPLATE_CATALOG,
  EXPLAINER_THEMES,
  scaleItemKeyframes,
  splitItemKeyframes,
  splitPictureAnimationProps,
  createDefaultTimelineDoc,
  normalizeTimelineDoc,
  timelineDurationFrames,
  trackKindOf,
};
export type { ZoomEffect, ZoomShape };
