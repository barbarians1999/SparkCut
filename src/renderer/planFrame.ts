// Pure frame planner: ProjectDoc + timelineId + frame -> FramePlan.
// Zero DOM, zero FFmpeg, zero IO. Shared identically by Preview, Export, and CPU fallback.

import {
  hasPotentialCameraRig,
  pictureAnimationAt,
  pictureComboAt,
  quantizePosterizeFrame,
  resolveFiltersAt,
  resolveImageStyling,
  resolveItemCameraRigAt,
  resolveLayerStyling,
  resolveMaskAt,
  resolveTransformAt,
  isVirtualCameraItem,
  zoomAt,
  hasActiveImageStyling,
} from '../core/keyframes';
import { captionStyleFor } from '../core/catalogs';
import type {
  CameraRigMatrix,
  CameraRigSurfaceSpec,
  FramePlan,
  PlannedCaptionOverlay,
  PlannedLayer,
  PlannedTransition,
  PlannedWatermark,
} from '../core/contracts';
import { timelineTrackIds, trackKindOf } from '../core/schema';
import type {
  CaptionPage,
  CaptionsData,
  CaptionSourceEntry,
  ClipEffect,
  CompositionMosaic,
  MediaAsset,
  ProjectDoc,
  SerializableFxDef,
  TimelineDoc,
  TimelineItem,
  TranscriptWord,
  TransitionItem,
} from '../core/types';

export const POST_SEQUENCE_EFFECT_IDS = new Set<string>([
  'builtin:fx-film-grain',
  'builtin:fx-archival-vignette',
]);

export interface PlanFrameOptions {
  previewQuality?: boolean;
  customShaders?: Record<string, SerializableFxDef>;
  transparentBackground?: boolean;
  isolatedItemId?: string;
  skipOverlays?: boolean;
}

const MAX_SEQUENCE_DEPTH = 16;
export const CAPTION_LINGER_MS = 1500;
const LINGER_MS = CAPTION_LINGER_MS;
const CJK_RE = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function findMediaAsset(
  project: ProjectDoc,
  item: Pick<TimelineItem, 'sourceAssetId' | 'src'>,
): MediaAsset | undefined {
  if (item.sourceAssetId && project.media[item.sourceAssetId]) {
    return project.media[item.sourceAssetId];
  }
  if (item.src) {
    for (const asset of Object.values(project.media)) {
      if (asset.src === item.src) return asset;
    }
  }
  return undefined;
}

function resolveEffectsAtFrame(
  effects: readonly ClipEffect[] | undefined,
  sourceFrame: number,
  item: Pick<TimelineItem, 'sourceAssetId' | 'sourceRevision' | 'sourceContentHash' | 'originalFilePath' | 'src'>,
): ClipEffect[] {
  if (!effects?.length) return [];
  const identity =
    item.sourceAssetId || item.sourceRevision || item.sourceContentHash
      ? JSON.stringify([
          item.sourceAssetId ?? null,
          item.sourceRevision ?? null,
          item.sourceContentHash?.toLowerCase() ?? null,
        ])
      : item.originalFilePath || item.src
        ? JSON.stringify([item.originalFilePath ?? item.src])
        : null;

  return effects.map((fx) => {
    if (
      fx.assetId !== 'builtin:fx-local-gaussian-blur' ||
      !fx.mosaicTrack ||
      !identity ||
      fx.mosaicTrack.sourceIdentity !== identity ||
      fx.mosaicTrack.points.length < 2
    ) {
      return fx;
    }
    const pts = fx.mosaicTrack.points;
    let cx = pts[0]!.x;
    let cy = pts[0]!.y;
    if (sourceFrame >= pts[pts.length - 1]!.sourceFrame) {
      cx = pts[pts.length - 1]!.x;
      cy = pts[pts.length - 1]!.y;
    } else if (sourceFrame > pts[0]!.sourceFrame) {
      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        if (sourceFrame <= b.sourceFrame) {
          const span = Math.max(1e-6, b.sourceFrame - a.sourceFrame);
          const t = clamp((sourceFrame - a.sourceFrame) / span, 0, 1);
          cx = a.x + (b.x - a.x) * t;
          cy = a.y + (b.y - a.y) * t;
          break;
        }
      }
    }
    return {
      ...fx,
      overrides: {
        ...fx.overrides,
        center_x: cx,
        center_y: cy,
      },
    };
  });
}

function resolveSingleLayer(
  project: ProjectDoc,
  timeline: TimelineDoc,
  item: TimelineItem,
  frame: number,
  zIndex: number,
  options: PlanFrameOptions,
): PlannedLayer {
  const rawLocalFrame = frame - item.startFrame + (item.frameOffset ?? 0);
  const clampedLocal = clamp(rawLocalFrame, 0, Math.max(0, item.durationInFrames - 1));
  const quantizedLocalFrame = quantizePosterizeFrame(clampedLocal, timeline.fps, item.posterizeFps);

  const baseTransform = resolveTransformAt(item, quantizedLocalFrame);
  const motion = pictureAnimationAt(item, quantizedLocalFrame);
  const combo = pictureComboAt(item, quantizedLocalFrame, timeline.fps);
  const transform = {
    ...baseTransform,
    x: baseTransform.x + motion.x + combo.x,
    y: baseTransform.y + motion.y + combo.y,
    rotation: baseTransform.rotation + motion.rotation + combo.rotation,
    scaleX: baseTransform.scaleX * motion.scale * combo.scale,
    scaleY: baseTransform.scaleY * motion.scale * combo.scale,
    opacity: clamp(baseTransform.opacity * motion.opacity, 0, 1),
  };

  const baseFilters = resolveFiltersAt(item, quantizedLocalFrame);
  const filters = {
    ...baseFilters,
    blur: clamp(baseFilters.blur + motion.blur, 0, 30),
  };

  const mask = resolveMaskAt(item, quantizedLocalFrame, {
    width: timeline.width,
    height: timeline.height,
  });
  const zoom = item.zoom
    ? zoomAt(item.zoom, quantizedLocalFrame, item.durationInFrames)
    : undefined;
  const cameraRig = hasPotentialCameraRig(timeline, item)
    ? resolveItemCameraRigAt(timeline, item, frame)
    : undefined;

  const asset = findMediaAsset(project, item);
  const src = item.src ?? asset?.src;
  const sourceAssetId = item.sourceAssetId ?? asset?.id;
  const width = item.width ?? asset?.width;
  const height = item.height ?? asset?.height;

  const effectiveLocalForSource = item.posterizeFps ? quantizedLocalFrame : Math.max(0, rawLocalFrame);
  const rate = Math.max(0.01, item.playbackRate ?? 1);
  const rawSourceFrame = Math.floor((item.srcInFrame ?? 0) + effectiveLocalForSource * rate);
  const maxSrcFrames = item.sourceDurationInFrames ?? asset?.durationInFrames;
  const sourceFrame =
    item.kind === 'video' || item.kind === 'gif'
      ? maxSrcFrames && maxSrcFrames > 0
        ? Math.min(maxSrcFrames - 1, Math.max(0, rawSourceFrame))
        : Math.max(0, rawSourceFrame)
      : undefined;

  const imageStyling = hasActiveImageStyling(item.props)
    ? resolveImageStyling(item.props)
    : undefined;
  const resolvedLayerStyling = resolveLayerStyling(item);
  const layerStyling =
    resolvedLayerStyling.shadow.enabled || resolvedLayerStyling.outline.enabled
      ? resolvedLayerStyling
      : undefined;

  const isSolidBgFill =
    item.backgroundFill === true &&
    item.backgroundFillMode === 'solid' &&
    (item.kind === 'video' || item.kind === 'image');
  const backgroundFill =
    item.backgroundFill === true &&
    !isSolidBgFill &&
    (item.kind === 'video' || item.kind === 'image')
      ? {
          strength:
            typeof item.backgroundFillStrength === 'number'
              ? clamp(item.backgroundFillStrength, 0, 100)
              : 50,
        }
      : undefined;

  const effects = resolveEffectsAtFrame(item.effects, sourceFrame ?? rawSourceFrame, item);
  const customShaders = options.customShaders ?? project.customShaders;

  return {
    itemId: item.id,
    trackId: item.track,
    kind: item.kind,
    zIndex,
    localFrame: rawLocalFrame,
    quantizedLocalFrame,
    ...(sourceFrame !== undefined ? { sourceFrame } : {}),
    ...(src ? { src } : {}),
    ...(sourceAssetId ? { sourceAssetId } : {}),
    transform,
    filters,
    ...(mask ? { mask } : {}),
    effects,
    ...(imageStyling ? { imageStyling } : {}),
    ...(layerStyling ? { layerStyling } : {}),
    ...(cameraRig ? { cameraRig } : {}),
    ...(backgroundFill ? { backgroundFill } : {}),
    ...(zoom ? { zoom } : {}),
    ...(item.templateId ? { templateId: item.templateId } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    props: {
      ...(item.props ?? {}),
      fit: isSolidBgFill ? 'contain' : (timeline.fit ?? 'contain'),
      ...(item.code ? { code: item.code } : {}),
      ...(options.previewQuality ? { previewQuality: true } : {}),
      ...(customShaders ? { customShaders } : {}),
      fps: timeline.fps,
      durationInFrames: item.durationInFrames,
    },
  };
}

function isTransformIdentitySurface(s: CameraRigSurfaceSpec): boolean {
  return (
    Math.abs(s.x) < 1e-5 &&
    Math.abs(s.y) < 1e-5 &&
    Math.abs(s.rotation) < 1e-5 &&
    Math.abs(s.scaleX - 1) < 1e-5 &&
    Math.abs(s.scaleY - 1) < 1e-5 &&
    Math.abs(s.rotateX ?? 0) < 1e-5 &&
    Math.abs(s.rotateY ?? 0) < 1e-5 &&
    Math.abs(s.skewX ?? 0) < 1e-5 &&
    Math.abs(s.skewY ?? 0) < 1e-5
  );
}

function canFlattenSingleChildSequence(parentSeq: PlannedLayer, child: PlannedLayer): boolean {
  if (parentSeq.layerStyling || parentSeq.imageStyling || parentSeq.zoom) return false;
  if (parentSeq.transform.borderRadius > 0.25) return false;
  const crop = parentSeq.transform.crop;
  if (
    crop &&
    ((crop.left ?? 0) > 0 || (crop.top ?? 0) > 0 || (crop.right ?? 0) > 0 || (crop.bottom ?? 0) > 0)
  ) {
    return false;
  }
  if ((parentSeq.transform.blendMode ?? 'normal') !== 'normal') return false;
  if (
    Math.abs(parentSeq.filters.brightness - 1) > 1e-4 ||
    Math.abs(parentSeq.filters.contrast - 1) > 1e-4 ||
    Math.abs(parentSeq.filters.saturate - 1) > 1e-4 ||
    parentSeq.filters.blur > 0.25
  ) {
    return false;
  }
  if (parentSeq.mask && (child.mask || child.layerStyling)) return false;
  return true;
}

function composeParentSequenceOntoLayer(
  child: PlannedLayer,
  parentSeq: PlannedLayer,
  hoistedPostEffects: readonly ClipEffect[],
  zIndex: number,
): PlannedLayer {
  const outerSurfaces: CameraRigSurfaceSpec[] = [];
  if (parentSeq.cameraRig?.surfaces.length) {
    outerSurfaces.push(...parentSeq.cameraRig.surfaces);
  }
  const seqSurface: CameraRigSurfaceSpec = {
    x: parentSeq.transform.x,
    y: parentSeq.transform.y,
    rotation: parentSeq.transform.rotation,
    scaleX: parentSeq.transform.scaleX,
    scaleY: parentSeq.transform.scaleY,
    perspective: parentSeq.transform.perspective,
    rotateX: parentSeq.transform.rotateX,
    rotateY: parentSeq.transform.rotateY,
    skewX: parentSeq.transform.skewX,
    skewY: parentSeq.transform.skewY,
  };
  if (!isTransformIdentitySurface(seqSurface)) {
    outerSurfaces.push(seqSurface);
  }
  if (child.cameraRig?.surfaces.length) {
    outerSurfaces.push(...child.cameraRig.surfaces);
  }
  const controllerIds = [
    ...(parentSeq.cameraRig?.controllerIds ?? []),
    parentSeq.itemId,
    ...(child.cameraRig?.controllerIds ?? []),
  ];
  const cameraRig: CameraRigMatrix | undefined = outerSurfaces.length
    ? { surfaces: outerSurfaces, controllerIds }
    : child.cameraRig;

  const mergedEffects =
    hoistedPostEffects.length > 0
      ? [...child.effects, ...hoistedPostEffects]
      : child.effects;

  return {
    ...child,
    zIndex,
    transform: {
      ...child.transform,
      opacity: clamp(child.transform.opacity * parentSeq.transform.opacity, 0, 1),
    },
    ...(cameraRig ? { cameraRig } : {}),
    ...(child.mask ? {} : parentSeq.mask ? { mask: parentSeq.mask } : {}),
    effects: mergedEffects,
  };
}

// ── Captions Resolution ──────────────────────────────────────────────────────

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

function wordDisplayLength(text: string): number {
  let len = 0;
  for (const ch of text) {
    len += CJK_RE.test(ch) ? 1 : 0.5;
  }
  return len;
}

export function joinCaptionWords(ws: readonly { text: string }[]): string {
  let out = '';
  for (const w of ws) {
    if (!w.text) continue;
    if (out && !(CJK_RE.test(out.slice(-1)) && CJK_RE.test(w.text[0] ?? ''))) out += ' ';
    out += w.text;
  }
  return out;
}

export function paginateWords(
  words: readonly TranscriptWord[],
  pacing: 'word' | 'phrase',
  maxWordsPerPage = 6,
  breakBefore?: ReadonlySet<number>,
  maxCharsPerPage = 48,
): CaptionPage[] {
  if (!words.length) return [];
  if (pacing === 'word') {
    return words.map((w) => ({ words: [w], start: w.start, end: w.end }));
  }
  const pages: CaptionPage[] = [];
  let cur: TranscriptWord[] = [];
  let curChars = 0;

  const flush = () => {
    if (!cur.length) return;
    pages.push({
      words: cur,
      start: cur[0]!.start,
      end: cur[cur.length - 1]!.end,
    });
    cur = [];
    curChars = 0;
  };

  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (breakBefore?.has(i)) flush();
    const wLen = wordDisplayLength(w.text);
    const gapMs = cur.length > 0 ? w.start - cur[cur.length - 1]!.end : 0;
    if (
      cur.length > 0 &&
      (cur.length >= maxWordsPerPage || curChars + wLen > maxCharsPerPage || gapMs > 600)
    ) {
      flush();
    }
    cur.push(w);
    curChars += wLen;
    if (/[。！？.!?]$/.test(w.text.trim())) {
      flush();
    }
  }
  flush();
  return pages;
}

function isPagesSortedByStart(pages: readonly CaptionPage[]): boolean {
  for (let i = 1; i < pages.length; i += 1) {
    if (pages[i]!.start < pages[i - 1]!.start) return false;
  }
  return true;
}

function activePageAtMs(
  pages: readonly CaptionPage[],
  ms: number,
  pacing: 'word' | 'phrase' = 'phrase',
  sortedByStart = true,
): CaptionPage | null {
  if (pages.length === 0) return null;
  if (!sortedByStart) {
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const p = pages[i]!;
      if (ms >= p.start) {
        if (pacing === 'word' && p.end > p.start) {
          const until = pages[i + 1] ? Math.min(pages[i + 1]!.start, p.end) : p.end;
          return ms < until ? p : null;
        }
        const until = pages[i + 1]
          ? Math.min(pages[i + 1]!.start, p.end + LINGER_MS)
          : p.end + LINGER_MS;
        return ms < until ? p : null;
      }
    }
    return null;
  }
  let lo = 0;
  let hi = pages.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pages[mid]!.start <= ms) {
      hit = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (hit < 0) return null;
  const p = pages[hit]!;
  const next = pages[hit + 1];
  if (pacing === 'word' && p.end > p.start) {
    const until = next ? Math.min(next.start, p.end) : p.end;
    return ms < until ? p : null;
  }
  const until = next
    ? Math.min(next.start, p.end + LINGER_MS)
    : p.end + LINGER_MS;
  return ms < until ? p : null;
}

function computeWordsStamp(words: readonly TranscriptWord[] | undefined): number {
  if (!words?.length) return 0;
  let h = (2166136261 ^ words.length) >>> 0;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    h = Math.imul(
      h ^
        Math.round(w.start * 1000) ^
        (Math.round(w.end * 1000) << 1) ^
        (w.deleted ? 0x55555 : 0),
      16777619,
    );
    const t = w.text;
    h = Math.imul(h ^ t.length, 16777619);
    for (let j = 0; j < t.length; j += 1) {
      h = Math.imul(h ^ t.charCodeAt(j), 16777619);
    }
  }
  return h >>> 0;
}

function computeWordOverridesStamp(
  overrides: CaptionsData['wordOverrides'],
): number {
  if (!overrides) return 0;
  const keys = Object.keys(overrides);
  if (!keys.length) return 0;
  let h = (2166136261 ^ keys.length) >>> 0;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    const ov = overrides[Number(k)];
    h = Math.imul(h ^ (Number(k) | 0), 16777619);
    if (!ov) continue;
    h = Math.imul(
      h ^
        (ov.hidden ? 1 : 0) ^
        (ov.forceBreak ? 2 : 0) ^
        (Math.round((ov.timingOffsetMs ?? 0) * 1000) << 2),
      16777619,
    );
    if (ov.text) {
      for (let j = 0; j < ov.text.length; j += 1) {
        h = Math.imul(h ^ ov.text.charCodeAt(j), 16777619);
      }
    }
  }
  return h >>> 0;
}

interface CachedCaptionPagination {
  fps: number;
  pacing: 'word' | 'phrase';
  maxPerPage: number;
  offsetFrames: number;
  wordsRef: readonly TranscriptWord[] | undefined;
  wordsLen: number;
  wordsStamp: number;
  firstWordRef: TranscriptWord | undefined;
  lastWordRef: TranscriptWord | undefined;
  wordOverridesRef: CaptionsData['wordOverrides'];
  wordOverridesStamp: number;
  sourceMode: CaptionsData['sourceMode'];
  sourceItemId: CaptionsData['sourceItemId'];
  sourcesRef: CaptionsData['sources'];
  pages: CaptionPage[];
  sortedByStart: boolean;
}

const captionPaginationCache = new WeakMap<CaptionsData, CachedCaptionPagination>();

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

function buildPlannedCaptionOverlay(
  timeline: TimelineDoc,
  frame: number,
  captions: CaptionsData,
  trackId: string,
): PlannedCaptionOverlay {
  const safeFps = Math.max(1, timeline.fps);
  const timelineMs = (frame * 1000) / safeFps;
  const style = captionStyleFor(captions.template);
  const maxPerPage = captions.styleOverride?.wordsPerPage ?? style.wordsPerPage ?? 6;
  const activePages: CaptionPage[] = [];

  if (captions.sourceEntries?.length) {
    const items = Object.values(timeline.items);
    for (const entry of captions.sourceEntries) {
      if (entry.visible === false) continue;
      const words = resolveLaneWords(captions, items, timeline.fps, entry);
      const pages = paginateWords(words, captions.pacing, maxPerPage);
      const hit = activePageAtMs(pages, timelineMs, captions.pacing, isPagesSortedByStart(pages));
      if (hit) activePages.push(hit);
    }
  } else if (
    captions.sourceMode !== 'timeline' &&
    !captions.sources?.length &&
    !captions.sourceItemId
  ) {
    const offsetFrames = captions.offsetFrames ?? 0;
    const rawWordsRef = captions.words;
    const wordsLen = rawWordsRef?.length ?? 0;
    const firstWordRef = wordsLen > 0 ? rawWordsRef![0] : undefined;
    const lastWordRef = wordsLen > 0 ? rawWordsRef![wordsLen - 1] : undefined;
    const wordsStamp = computeWordsStamp(rawWordsRef);
    const wordOverridesStamp = computeWordOverridesStamp(captions.wordOverrides);
    const cached = captionPaginationCache.get(captions);
    let pages: CaptionPage[];
    let sortedByStart: boolean;
    if (
      cached &&
      cached.fps === safeFps &&
      cached.pacing === captions.pacing &&
      cached.maxPerPage === maxPerPage &&
      cached.offsetFrames === offsetFrames &&
      cached.wordsRef === rawWordsRef &&
      cached.wordsLen === wordsLen &&
      cached.wordsStamp === wordsStamp &&
      cached.firstWordRef === firstWordRef &&
      cached.lastWordRef === lastWordRef &&
      cached.wordOverridesRef === captions.wordOverrides &&
      cached.wordOverridesStamp === wordOverridesStamp &&
      cached.sourceMode === captions.sourceMode &&
      cached.sourceItemId === captions.sourceItemId &&
      cached.sourcesRef === captions.sources
    ) {
      pages = cached.pages;
      sortedByStart = cached.sortedByStart;
    } else {
      const offMs = (offsetFrames / safeFps) * 1000;
      const rawWords = (rawWordsRef ?? [])
        .filter((w) => !w.deleted)
        .map((w) => ({ ...w, start: w.start + offMs, end: w.end + offMs }));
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
      pages = paginateWords(words, captions.pacing, maxPerPage, breakBefore);
      sortedByStart = isPagesSortedByStart(pages);
      captionPaginationCache.set(captions, {
        fps: safeFps,
        pacing: captions.pacing,
        maxPerPage,
        offsetFrames,
        wordsRef: rawWordsRef,
        wordsLen,
        wordsStamp,
        firstWordRef,
        lastWordRef,
        wordOverridesRef: captions.wordOverrides,
        wordOverridesStamp,
        sourceMode: captions.sourceMode,
        sourceItemId: captions.sourceItemId,
        sourcesRef: captions.sources,
        pages,
        sortedByStart,
      });
    }
    const hit = activePageAtMs(pages, timelineMs, captions.pacing, sortedByStart);
    if (hit) activePages.push(hit);
  } else {
    const items = Object.values(timeline.items);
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
    const pages = paginateWords(words, captions.pacing, maxPerPage, breakBefore);
    const hit = activePageAtMs(pages, timelineMs, captions.pacing, isPagesSortedByStart(pages));
    if (hit) activePages.push(hit);
  }

  return {
    trackId,
    enabled: true,
    timelineMs,
    captions,
    activePages,
  };
}

function resolveCaptionsOverlays(
  timeline: TimelineDoc,
  frame: number,
): { primary?: PlannedCaptionOverlay; overlays: PlannedCaptionOverlay[] } {
  if (timeline.captionsHidden === true) return { overlays: [] };

  const trackIds = timelineTrackIds(timeline);
  const overlays: PlannedCaptionOverlay[] = [];
  let primary: PlannedCaptionOverlay | undefined;

  // Walk bottom-to-top so higher caption tracks composite above lower ones
  for (let i = trackIds.length - 1; i >= 0; i -= 1) {
    const tid = trackIds[i]!;
    const cfg = timeline.tracks[tid];
    if (cfg && !cfg.hidden && cfg.captions?.enabled) {
      const ov = buildPlannedCaptionOverlay(timeline, frame, cfg.captions, tid);
      overlays.push(ov);
      if (tid === 'C1' || !primary) {
        primary = ov;
      }
    }
  }
  if (!overlays.some((o) => o.trackId === 'C1')) {
    primary = overlays[overlays.length - 1];
  }

  if (overlays.length === 0 && timeline.captions?.enabled) {
    const fallback = buildPlannedCaptionOverlay(timeline, frame, timeline.captions, 'C1');
    overlays.push(fallback);
    primary = fallback;
  }

  return { primary, overlays };
}

// ── Recursive Timeline Planner ───────────────────────────────────────────────

interface InternalPlanResult {
  layers: PlannedLayer[];
  transitions: PlannedTransition[];
  mosaicRegions: CompositionMosaic[];
  postSequenceEffects: ClipEffect[];
}

function applyPostEffectsToPlanNodes(
  target: { layers: PlannedLayer[]; transitions: PlannedTransition[] },
  postEffects: readonly ClipEffect[],
): void {
  if (postEffects.length === 0) return;
  const topLayer = target.layers[target.layers.length - 1];
  const topTr = target.transitions[target.transitions.length - 1];
  const topLayerZ = topLayer ? topLayer.zIndex : -Infinity;
  const topTrZ = topTr
    ? Math.max(topTr.outgoingLayer.zIndex, topTr.incomingLayer.zIndex)
    : -Infinity;

  if (topLayer && topLayerZ >= topTrZ) {
    topLayer.effects = [...topLayer.effects, ...postEffects];
    return;
  }
  if (topTr) {
    topTr.outgoingLayer.effects = [...topTr.outgoingLayer.effects, ...postEffects];
    topTr.incomingLayer.effects = [...topTr.incomingLayer.effects, ...postEffects];
  }
}

function computeSequenceChildFrame(
  item: TimelineItem,
  parentFps: number,
  childFps: number,
  frame: number,
): number {
  const rawSeqLocal = frame - item.startFrame + (item.frameOffset ?? 0);
  const qSeqLocal = quantizePosterizeFrame(Math.max(0, rawSeqLocal), parentFps, item.posterizeFps);
  const fpsRatio = childFps / Math.max(1, parentFps);
  return Math.max(
    0,
    Math.floor((item.srcInFrame ?? 0) + qSeqLocal * Math.max(0.01, item.playbackRate ?? 1) * fpsRatio),
  );
}

function resolveTransitionEndpointLayer(
  project: ProjectDoc,
  timeline: TimelineDoc,
  item: TimelineItem,
  frame: number,
  zIndex: number,
  options: PlanFrameOptions,
  visited: Set<string>,
): PlannedLayer {
  const baseLayer = resolveSingleLayer(project, timeline, item, frame, zIndex, options);
  if (item.kind !== 'sequence') return baseLayer;
  if (!item.timelineId || visited.has(item.timelineId) || visited.size >= MAX_SEQUENCE_DEPTH) {
    return baseLayer;
  }
  const childTimeline = project.timelines[item.timelineId];
  if (!childTimeline) return baseLayer;

  const childFrame = computeSequenceChildFrame(item, timeline.fps, childTimeline.fps, frame);
  const nextVisited = new Set(visited);
  nextVisited.add(timeline.id);
  nextVisited.add(childTimeline.id);

  const childPlan = planTimelineInternal(project, childTimeline, childFrame, options, nextVisited);
  const { primary: childCaptions, overlays: childCaptionOverlays } = resolveCaptionsOverlays(
    childTimeline,
    childFrame,
  );
  const hasChildCaptions = childCaptionOverlays.some(
    (ov) => ov.enabled && ov.activePages.length > 0,
  );
  const childWatermark: PlannedWatermark | undefined =
    childTimeline.watermark?.enabled && childTimeline.watermark.text
      ? { ...childTimeline.watermark }
      : undefined;

  if (
    childPlan.layers.length === 1 &&
    childPlan.transitions.length === 0 &&
    childPlan.mosaicRegions.length === 0 &&
    !hasChildCaptions &&
    !childWatermark &&
    canFlattenSingleChildSequence(baseLayer, childPlan.layers[0]!)
  ) {
    const seqEffects = [...baseLayer.effects, ...childPlan.postSequenceEffects];
    return composeParentSequenceOntoLayer(childPlan.layers[0]!, baseLayer, seqEffects, zIndex);
  }

  applyPostEffectsToPlanNodes(childPlan, childPlan.postSequenceEffects);
  const sequenceChildPlan: FramePlan = {
    timelineId: childTimeline.id,
    frame: childFrame,
    fps: childTimeline.fps,
    width: childTimeline.width,
    height: childTimeline.height,
    layers: childPlan.layers,
    transitions: childPlan.transitions,
    mosaicRegions: childPlan.mosaicRegions,
    ...(childCaptions ? { captions: childCaptions } : {}),
    ...(childCaptionOverlays.length > 0 ? { captionOverlays: childCaptionOverlays } : {}),
    ...(childWatermark ? { watermark: childWatermark } : {}),
  };
  return {
    ...baseLayer,
    props: {
      ...(baseLayer.props ?? {}),
      sequenceChildPlan,
    },
  };
}

function getTrackItemsOrdered(timeline: TimelineDoc, trackId: string): TimelineItem[] {
  const order = timeline.itemOrderByTrack[trackId];
  if (order?.length) {
    const list: TimelineItem[] = [];
    const seen = new Set<string>();
    for (const id of order) {
      const it = timeline.items[id];
      if (it && it.track === trackId) {
        list.push(it);
        seen.add(id);
      }
    }
    for (const it of Object.values(timeline.items)) {
      if (it.track === trackId && !seen.has(it.id)) list.push(it);
    }
    return list;
  }
  return Object.values(timeline.items)
    .filter((it) => it.track === trackId)
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
}

function hasNonCaptionVisualOverlapAbove(
  timeline: TimelineDoc,
  trackIds: readonly string[],
  seqItem: TimelineItem,
  frame: number,
): boolean {
  const seqTrackIdx = trackIds.indexOf(seqItem.track);
  for (let i = 0; i < trackIds.length; i += 1) {
    const tid = trackIds[i]!;
    if (timeline.tracks[tid]?.hidden) continue;
    const kind = trackKindOf(timeline, tid);
    if (kind === 'audio' || kind === 'caption') continue;
    if (seqTrackIdx >= 0 && i > seqTrackIdx) continue;
    const items = getTrackItemsOrdered(timeline, tid);
    for (const cand of items) {
      if (cand.id === seqItem.id) continue;
      if (cand.disabled === true || cand.pictureDisabled === true) continue;
      if (cand.kind === 'audio' || cand.kind === 'captions' || isVirtualCameraItem(cand)) continue;
      if (i === seqTrackIdx && cand.startFrame <= seqItem.startFrame) continue;
      if (frame >= cand.startFrame && frame < cand.startFrame + cand.durationInFrames) {
        return true;
      }
    }
  }
  return false;
}

function planTimelineInternal(
  project: ProjectDoc,
  timeline: TimelineDoc,
  frame: number,
  options: PlanFrameOptions,
  visited: Set<string>,
): InternalPlanResult {
  const trackIds = timelineTrackIds(timeline);
  const layers: PlannedLayer[] = [];
  const transitions: PlannedTransition[] = [];
  const mosaicRegions: CompositionMosaic[] = [];
  const postSequenceEffects: ClipEffect[] = [];

  const isolatedId = visited.size === 0 ? options.isolatedItemId?.trim() || undefined : undefined;
  const childOptions: PlanFrameOptions =
    options.isolatedItemId !== undefined
      ? { ...options, isolatedItemId: undefined }
      : options;

  // 1. Identify active visual transitions at `frame`
  const consumedByTransition = new Set<string>();
  const activeTransitionByIncoming = new Map<
    string,
    { tr: TransitionItem; outgoing: TimelineItem; incoming: TimelineItem; progress: number }
  >();

  if (!isolatedId) {
    for (const tr of Object.values(timeline.transitions)) {
      if (!tr || tr.enabled === false || tr.type === 'audio-cross-fade') continue;
      const outgoing = timeline.items[tr.outgoingItemId];
      const incoming = timeline.items[tr.incomingItemId];
      if (!outgoing || !incoming) continue;
      if (outgoing.track !== incoming.track) continue;
      if (outgoing.kind === 'audio' || incoming.kind === 'audio') continue;
      if (Math.abs(outgoing.startFrame + outgoing.durationInFrames - incoming.startFrame) > 2) continue;
      if (outgoing.disabled || incoming.disabled || outgoing.pictureDisabled || incoming.pictureDisabled) continue;
      if (timeline.tracks[outgoing.track]?.hidden || timeline.tracks[incoming.track]?.hidden) continue;

      const L = Math.max(1, Math.floor(tr.durationInFrames));
      const half = Math.floor(L / 2);
      const winStart = incoming.startFrame - half;
      const winEnd = winStart + L;
      if (frame >= winStart && frame < winEnd) {
        const progress = L === 1 ? 1 : clamp((frame - winStart) / (L - 1), 0, 1);
        consumedByTransition.add(outgoing.id);
        consumedByTransition.add(incoming.id);
        activeTransitionByIncoming.set(incoming.id, { tr, outgoing, incoming, progress });
      }
    }
  }

  // 2. Walk tracks bottom-to-top (trackOrder is top-to-bottom)
  let nextZ = 0;
  for (let tIdx = trackIds.length - 1; tIdx >= 0; tIdx -= 1) {
    const trackId = trackIds[tIdx]!;
    const trackCfg = timeline.tracks[trackId];
    if (trackCfg?.hidden) continue;
    const tKind = trackKindOf(timeline, trackId);
    if (tKind === 'audio' || tKind === 'caption') continue;

    const trackItems = getTrackItemsOrdered(timeline, trackId);
    for (const item of trackItems) {
      if (isolatedId && item.id !== isolatedId) continue;
      if (item.disabled === true || item.pictureDisabled === true) continue;
      if (item.kind === 'audio' || item.kind === 'captions') continue;
      if (isVirtualCameraItem(item)) continue;

      // Emit active transition at incoming item's z-slot
      const trHit = activeTransitionByIncoming.get(item.id);
      if (trHit) {
        const outLayer = resolveTransitionEndpointLayer(
          project,
          timeline,
          trHit.outgoing,
          frame,
          nextZ,
          options,
          visited,
        );
        const inLayer = resolveTransitionEndpointLayer(
          project,
          timeline,
          trHit.incoming,
          frame,
          nextZ,
          options,
          visited,
        );
        transitions.push({
          transitionId: trHit.tr.id,
          type: trHit.tr.type,
          progress: trHit.progress,
          outgoingLayer: outLayer,
          incomingLayer: inLayer,
          ...(trHit.tr.direction ? { direction: trHit.tr.direction } : {}),
          ...(trHit.tr.originX !== undefined ? { originX: trHit.tr.originX } : {}),
          ...(trHit.tr.originY !== undefined ? { originY: trHit.tr.originY } : {}),
          ...(trHit.tr.lineColor ? { lineColor: trHit.tr.lineColor } : {}),
          ...(trHit.tr.lineWidthPx !== undefined ? { lineWidthPx: trHit.tr.lineWidthPx } : {}),
          ...(trHit.tr.customFrag ? { customFrag: trHit.tr.customFrag } : {}),
          ...(trHit.tr.customUniforms ? { customUniforms: trHit.tr.customUniforms } : {}),
        });
        nextZ += 1;
        continue;
      }

      if (consumedByTransition.has(item.id)) continue;

      const activeAtFrame =
        frame >= item.startFrame && frame < item.startFrame + item.durationInFrames;
      if (!activeAtFrame) continue;

      if (item.kind === 'mosaic') {
        if (item.mosaic) mosaicRegions.push(item.mosaic);
        continue;
      }

      if (item.kind === 'sequence') {
        if (!item.timelineId || visited.has(item.timelineId) || visited.size >= MAX_SEQUENCE_DEPTH) {
          continue;
        }
        const childTimeline = project.timelines[item.timelineId];
        if (!childTimeline) continue;

        const parentSeqLayer = resolveSingleLayer(project, timeline, item, frame, nextZ, options);
        const childFrame = computeSequenceChildFrame(item, timeline.fps, childTimeline.fps, frame);

        const nextVisited = new Set(visited);
        nextVisited.add(timeline.id);
        nextVisited.add(childTimeline.id);

        const childPlan = planTimelineInternal(project, childTimeline, childFrame, childOptions, nextVisited);
        const { primary: childCaptions, overlays: childCaptionOverlays } = resolveCaptionsOverlays(
          childTimeline,
          childFrame,
        );
        const hasChildCaptions = childCaptionOverlays.some(
          (ov) => ov.enabled && ov.activePages.length > 0,
        );
        const childWatermark: PlannedWatermark | undefined =
          childTimeline.watermark?.enabled && childTimeline.watermark.text
            ? { ...childTimeline.watermark }
            : undefined;

        const upperOverlap = hasNonCaptionVisualOverlapAbove(timeline, trackIds, item, frame);
        const seqOwnPost = parentSeqLayer.effects.filter((e) => POST_SEQUENCE_EFFECT_IDS.has(e.assetId));
        const seqOtherFx = parentSeqLayer.effects.filter((e) => !POST_SEQUENCE_EFFECT_IDS.has(e.assetId));
        const combinedPost = [...childPlan.postSequenceEffects, ...seqOwnPost];

        const canFlatten =
          childPlan.transitions.length === 0 &&
          childPlan.mosaicRegions.length === 0 &&
          !hasChildCaptions &&
          !childWatermark &&
          (childPlan.layers.length === 0 ||
            (childPlan.layers.length === 1 &&
              canFlattenSingleChildSequence(parentSeqLayer, childPlan.layers[0]!)));

        if (canFlatten) {
          // When a parent non-caption visual layer overlaps above, stop hoisting and scope
          // POST_SEQUENCE_EFFECT_IDS inside this sequence; otherwise hoist upward without duplicating.
          const fxForChildren: ClipEffect[] = upperOverlap
            ? [...seqOtherFx, ...combinedPost]
            : seqOtherFx;
          if (!upperOverlap && combinedPost.length > 0) {
            postSequenceEffects.push(...combinedPost);
          }

          if (childPlan.layers.length === 1) {
            layers.push(
              composeParentSequenceOntoLayer(childPlan.layers[0]!, parentSeqLayer, fxForChildren, nextZ),
            );
            nextZ += 1;
          }
          continue;
        }

        // Composite compound sequence offscreen as a unified layer so group opacity, masks,
        // torn-paper/solid outlines, filters, crop, borderRadius, and multi-layer blends stay exact.
        let seqLayerEffects: ClipEffect[];
        if (!upperOverlap) {
          if (combinedPost.length > 0) {
            postSequenceEffects.push(...combinedPost);
          }
          seqLayerEffects = seqOtherFx;
        } else {
          applyPostEffectsToPlanNodes(childPlan, childPlan.postSequenceEffects);
          seqLayerEffects = [...seqOtherFx, ...seqOwnPost];
        }

        const sequenceChildPlan: FramePlan = {
          timelineId: childTimeline.id,
          frame: childFrame,
          fps: childTimeline.fps,
          width: childTimeline.width,
          height: childTimeline.height,
          layers: childPlan.layers,
          transitions: childPlan.transitions,
          mosaicRegions: childPlan.mosaicRegions,
          ...(childCaptions ? { captions: childCaptions } : {}),
          ...(childCaptionOverlays.length > 0 ? { captionOverlays: childCaptionOverlays } : {}),
          ...(childWatermark ? { watermark: childWatermark } : {}),
        };
        layers.push({
          ...parentSeqLayer,
          zIndex: nextZ,
          effects: seqLayerEffects,
          props: {
            ...(parentSeqLayer.props ?? {}),
            sequenceChildPlan,
          },
        });
        nextZ += 1;
        continue;
      }

      const fgLayer = resolveSingleLayer(project, timeline, item, frame, nextZ, options);
      if (
        item.backgroundFill === true &&
        item.backgroundFillMode === 'solid' &&
        (item.kind === 'video' || item.kind === 'image')
      ) {
        const bgLayer: PlannedLayer = {
          itemId: `${item.id}__bgfill`,
          trackId: item.track,
          kind: 'solid',
          zIndex: nextZ,
          localFrame: fgLayer.localFrame,
          quantizedLocalFrame: fgLayer.quantizedLocalFrame,
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            opacity: fgLayer.transform.opacity,
            borderRadius: 0,
            perspective: 0,
            rotateX: 0,
            rotateY: 0,
            skewX: 0,
            skewY: 0,
            blendMode: 'normal',
            parallax: 1,
          },
          filters: { brightness: 1, contrast: 1, saturate: 1, blur: 0 },
          effects: [],
          props: {
            paperPreset: 'none',
            color: item.backgroundFillColor || '#0f1115',
            fit: 'cover',
            fps: timeline.fps,
            durationInFrames: item.durationInFrames,
          },
        };
        layers.push(bgLayer);
        nextZ += 1;
        fgLayer.zIndex = nextZ;
      }
      layers.push(fgLayer);
      nextZ += 1;
    }
  }

  return { layers, transitions, mosaicRegions, postSequenceEffects };
}

export function planFrame(
  project: ProjectDoc,
  timelineId: string,
  frame: number,
  options: PlanFrameOptions = {},
): FramePlan {
  const timeline = project.timelines[timelineId];
  if (!timeline) {
    throw new Error(`planFrame: timeline "${timelineId}" not found in project "${project.id}"`);
  }
  const safeFrame = Math.max(0, Math.floor(Number.isFinite(frame) ? frame : 0));
  const isolatedId = options.isolatedItemId?.trim() || undefined;
  const transparentBackground = Boolean(options.transparentBackground || isolatedId);
  const internal = planTimelineInternal(project, timeline, safeFrame, options, new Set<string>());
  if (internal.postSequenceEffects.length > 0) {
    applyPostEffectsToPlanNodes(internal, internal.postSequenceEffects);
  }
  const skipOverlays = Boolean(isolatedId || options.skipOverlays);
  const { primary: captions, overlays: captionOverlays } = skipOverlays
    ? { primary: undefined, overlays: [] as PlannedCaptionOverlay[] }
    : resolveCaptionsOverlays(timeline, safeFrame);
  const watermark: PlannedWatermark | undefined =
    !skipOverlays && timeline.watermark?.enabled && timeline.watermark.text
      ? { ...timeline.watermark }
      : undefined;

  return {
    timelineId: timeline.id,
    frame: safeFrame,
    fps: timeline.fps,
    width: timeline.width,
    height: timeline.height,
    layers: internal.layers,
    transitions: internal.transitions,
    mosaicRegions: internal.mosaicRegions,
    ...(captions ? { captions } : {}),
    ...(captionOverlays.length > 0 ? { captionOverlays } : {}),
    ...(watermark ? { watermark } : {}),
    ...(transparentBackground ? { transparentBackground: true } : {}),
    ...(isolatedId ? { isolatedItemId: isolatedId } : {}),
  };
}
