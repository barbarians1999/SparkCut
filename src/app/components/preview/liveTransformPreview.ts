import { captionStyleFor } from '../../../core/catalogs';
import type { FramePlan, PlannedLayer } from '../../../core/contracts';
import {
  hasPotentialCameraRig,
  pictureAnimationAt,
  quantizePosterizeFrame,
  resolveItemCameraRigAt,
  resolveMaskAt,
  resolveTransformAt,
  isVirtualCameraItem,
  zoomAt,
} from '../../../core/keyframes';
import { timelineTrackIds, trackKindOf } from '../../../core/schema';
import type {
  CaptionAnchor,
  CaptionLayout,
  CaptionsData,
  MediaAsset,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
} from '../../../core/types';
import { measureCaptionOverlayGeometry } from '../../../layers/captions';
import { sharedFontRegistry } from '../../../layers/FontRegistry';
import { measureTextWithSpacing, setCanvasFont } from '../../../layers/canvasBackend';
import {
  TEXT_ANCHOR_MARGIN_X,
  TEXT_ANCHOR_MARGIN_Y,
  resolveTextStyle,
  resolveVectorShape,
} from '../../../layers/textAndShapes';
import { planFrame } from '../../../renderer/planFrame';
import {
  buildLayerPixelMatrix,
  computeFitRect,
  invertPlanarHomography,
  type Mat4,
} from '../../../renderer/transform25d';

export interface PreviewPoint {
  x: number;
  y: number;
}

export interface PreviewSize {
  width: number;
  height: number;
}

export interface PreviewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type LiveItemOverride = Partial<TimelineItem>;
export type LiveOverridesMap = Map<string, LiveItemOverride>;
export type LiveCaptionLayoutsMap = Map<string, CaptionLayout>;

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));

export function pointInQuad(
  pt: PreviewPoint,
  corners: readonly [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint],
): boolean {
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i]!;
    const b = corners[(i + 1) % 4]!;
    const cross = (b.x - a.x) * (pt.y - a.y) - (b.y - a.y) * (pt.x - a.x);
    if (cross > 1e-3) pos += 1;
    else if (cross < -1e-3) neg += 1;
    if (pos > 0 && neg > 0) return false;
  }
  return true;
}

export function applyLiveOverrideToItem(
  item: TimelineItem,
  override?: LiveItemOverride,
): TimelineItem {
  if (!override) return item;
  return {
    ...item,
    ...override,
    ...(override.transform
      ? { transform: { ...(item.transform ?? {}), ...override.transform } }
      : {}),
    ...(override.keyframes
      ? { keyframes: { ...(item.keyframes ?? {}), ...override.keyframes } }
      : {}),
    ...(override.filters
      ? { filters: { ...(item.filters ?? {}), ...override.filters } }
      : {}),
    ...(override.props
      ? { props: { ...(item.props ?? {}), ...override.props } }
      : {}),
  };
}

export function buildLiveProjectDoc(
  project: ProjectDoc,
  timelineId: string,
  liveOverrides: ReadonlyMap<string, LiveItemOverride>,
  liveCaptionLayouts?: ReadonlyMap<string, CaptionLayout>,
): ProjectDoc {
  const hasItems = liveOverrides.size > 0;
  const hasCaptions = Boolean(liveCaptionLayouts && liveCaptionLayouts.size > 0);
  if (!hasItems && !hasCaptions) return project;
  const tl = project.timelines[timelineId];
  if (!tl) return project;

  let changed = false;
  const nextItems: Record<string, TimelineItem> = hasItems ? { ...tl.items } : tl.items;
  if (hasItems) {
    for (const [itemId, override] of liveOverrides.entries()) {
      const base = tl.items[itemId];
      if (!base) continue;
      nextItems[itemId] = applyLiveOverrideToItem(base, override);
      changed = true;
    }
  }

  let nextTracks = tl.tracks;
  let nextRootCaptions = tl.captions;
  if (hasCaptions && liveCaptionLayouts) {
    for (const [trackId, layoutOverride] of liveCaptionLayouts.entries()) {
      const trackCfg = tl.tracks[trackId];
      if (trackCfg?.captions) {
        if (nextTracks === tl.tracks) nextTracks = { ...tl.tracks };
        nextTracks[trackId] = {
          ...trackCfg,
          captions: {
            ...trackCfg.captions,
            layout: {
              ...(trackCfg.captions.layout ?? {}),
              ...layoutOverride,
            },
          },
        };
        changed = true;
      }
      if (tl.captions && (trackId === 'C1' || !trackCfg?.captions)) {
        nextRootCaptions = {
          ...tl.captions,
          layout: {
            ...(tl.captions.layout ?? {}),
            ...layoutOverride,
          },
        };
        changed = true;
      }
    }
  }

  if (!changed) return project;

  return {
    ...project,
    timelines: {
      ...project.timelines,
      [timelineId]: {
        ...tl,
        items: nextItems,
        tracks: nextTracks,
        ...(nextRootCaptions !== tl.captions ? { captions: nextRootCaptions } : {}),
      },
    },
  };
}

// ── Composition Geometry & Hit Testing ───────────────────────────────────────

let measureCtx: CanvasRenderingContext2D | null | undefined;

function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (measureCtx === undefined) {
    try {
      const c = document.createElement('canvas');
      measureCtx = c.getContext('2d');
    } catch {
      measureCtx = null;
    }
  }
  return measureCtx;
}

function wrapLinesWidth(
  ctx: CanvasRenderingContext2D | null,
  text: string,
  maxWidth: number,
  fontSize: number,
  letterSpacing: number,
): number[] {
  const paragraphs = text.split('\n');
  const widths: number[] = [];
  const safeMax = Math.max(40, maxWidth);
  const measureStr = (s: string): number => {
    if (!s) return 0;
    if (ctx) {
      return measureTextWithSpacing(ctx, s, letterSpacing);
    }
    let w = 0;
    for (const ch of s) {
      w += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? fontSize : fontSize * 0.56;
    }
    return w + Math.max(0, s.length - 1) * letterSpacing;
  };

  for (const para of paragraphs) {
    if (!para) {
      widths.push(0);
      continue;
    }
    let current = '';
    for (const ch of Array.from(para)) {
      const next = current + ch;
      if (current && measureStr(next) > safeMax) {
        widths.push(measureStr(current));
        current = ch === ' ' ? '' : ch;
      } else {
        current = next;
      }
    }
    if (current) widths.push(measureStr(current));
  }
  return widths.length ? widths : [0];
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

function intersectRects(a: PreviewRect, b: PreviewRect): PreviewRect {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) {
    return { x: x1, y: y1, width: 1, height: 1 };
  }
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

export function measureItemBaseRect(
  project: ProjectDoc,
  timeline: TimelineDoc,
  item: TimelineItem,
  localFrame: number,
): PreviewRect {
  const W = Math.max(1, timeline.width);
  const H = Math.max(1, timeline.height);
  const fullCanvas: PreviewRect = { x: 0, y: 0, width: W, height: H };

  if (item.kind === 'mosaic') {
    const m = item.mosaic;
    if (!m) return fullCanvas;
    return {
      x: (m.centerX - m.width / 2) * W,
      y: (m.centerY - m.height / 2) * H,
      width: Math.max(4, m.width * W),
      height: Math.max(4, m.height * H),
    };
  }

  let rect = fullCanvas;

  if (item.kind === 'text') {
    const style = resolveTextStyle(item.props ?? {});
    const dw = item.width && item.width > 0 ? item.width : 1920;
    const dh = item.height && item.height > 0 ? item.height : 1080;
    const fitScale = Math.min(W / dw, H / dh);
    const ctx = getMeasureCtx();
    if (ctx) {
      setCanvasFont(ctx, {
        fontStyle: style.fontStyle,
        fontWeight: style.fontWeight,
        fontSize: style.fontSize,
        fontFamily: style.fontFamily,
        letterSpacing: style.letterSpacing,
      });
    }
    const maxTextW =
      style.maxWidth !== undefined
        ? Math.max(80, style.maxWidth)
        : Math.max(120, dw - TEXT_ANCHOR_MARGIN_X * 2);
    const lineWidths = wrapLinesWidth(ctx, style.text, maxTextW, style.fontSize, style.letterSpacing);
    const lineAdvance = style.fontSize * style.lineHeight;
    const measuredTextW = Math.max(style.fontSize * 0.5, ...lineWidths);
    const textBlockW =
      style.maxWidth !== undefined ? Math.max(maxTextW, measuredTextW) : measuredTextW;
    const textBlockH = Math.max(lineAdvance, lineWidths.length * lineAdvance);
    const accentLeft = style.accentBarPosition === 'left' ? style.accentBarWidth : 0;
    const accentTop = style.accentBarPosition === 'top' ? style.accentBarWidth : 0;
    const extraUnderline =
      style.underlineMode === 'per-line-baseline'
        ? style.underlineOffsetPx + style.underlineThickness + 2
        : 0;
    const padL = style.backgroundPaddingX + accentLeft;
    const padR = style.backgroundPaddingX;
    const padT = style.backgroundPaddingY + accentTop;
    const padB = style.backgroundPaddingY + extraUnderline;
    const boxW = textBlockW + padL + padR;
    const boxH = textBlockH + padT + padB;

    let boxX = (dw - boxW) / 2;
    let boxY = (dh - boxH) / 2;
    if (style.anchor === 'top-left') {
      boxX = TEXT_ANCHOR_MARGIN_X;
      boxY = TEXT_ANCHOR_MARGIN_Y;
    } else if (style.anchor === 'middle-left') {
      boxX = TEXT_ANCHOR_MARGIN_X;
      boxY = (dh - boxH) / 2;
    } else {
      if (style.align === 'left') boxX = TEXT_ANCHOR_MARGIN_X;
      else if (style.align === 'right') boxX = dw - TEXT_ANCHOR_MARGIN_X - boxW;
      else boxX = (dw - boxW) / 2;
      boxY = (dh - boxH) / 2;
    }

    rect = {
      x: (W - dw * fitScale) / 2 + boxX * fitScale,
      y: (H - dh * fitScale) / 2 + boxY * fitScale,
      width: Math.max(16, boxW * fitScale),
      height: Math.max(16, boxH * fitScale),
    };
  } else if (item.kind === 'shape' || (item.kind === 'solid' && resolveVectorShape(item.props))) {
    const shape = resolveVectorShape(item.props ?? {});
    if (shape) {
      const pad = Math.max(16, shape.strokeWidth * 2 + shape.arrowHeadSize);
      if (shape.kind === 'line' || shape.kind === 'arrow') {
        const minX = Math.min(shape.x1, shape.x2) * W - pad;
        const maxX = Math.max(shape.x1, shape.x2) * W + pad;
        const minY = Math.min(shape.y1, shape.y2) * H - pad;
        const maxY = Math.max(shape.y1, shape.y2) * H + pad;
        rect = {
          x: clamp(minX, 0, W),
          y: clamp(minY, 0, H),
          width: Math.max(24, Math.min(W, maxX) - Math.max(0, minX)),
          height: Math.max(24, Math.min(H, maxY) - Math.max(0, minY)),
        };
      } else if (shape.kind === 'path') {
        let minX = 1;
        let maxX = 0;
        let minY = 1;
        let maxY = 0;
        for (const [px, py] of shape.pathPoints) {
          minX = Math.min(minX, px);
          maxX = Math.max(maxX, px);
          minY = Math.min(minY, py);
          maxY = Math.max(maxY, py);
        }
        const x1 = Math.max(0, minX * W - pad);
        const y1 = Math.max(0, minY * H - pad);
        const x2 = Math.min(W, maxX * W + pad);
        const y2 = Math.min(H, maxY * H + pad);
        rect = { x: x1, y: y1, width: Math.max(24, x2 - x1), height: Math.max(24, y2 - y1) };
      } else {
        rect = {
          x: shape.x * W,
          y: shape.y * H,
          width: Math.max(24, shape.width * W),
          height: Math.max(24, shape.height * H),
        };
      }
    }
  } else if (item.kind === 'solid') {
    const mask = item.mask ? resolveMaskAt(item, localFrame, { width: W, height: H }) : undefined;
    if (mask) {
      rect = {
        x: mask.x * W,
        y: mask.y * H,
        width: Math.max(8, mask.width * W),
        height: Math.max(8, mask.height * H),
      };
    }
  } else if (
    item.kind === 'video' ||
    item.kind === 'image' ||
    item.kind === 'gif' ||
    item.kind === 'svg'
  ) {
    const asset = findMediaAsset(project, item);
    const srcW = item.width ?? asset?.width ?? W;
    const srcH = item.height ?? asset?.height ?? H;
    const fit = item.backgroundFill ? 'contain' : (timeline.fit ?? 'contain');
    rect = computeFitRect(W, H, srcW, srcH, fit);
  }

  const crop = item.transform?.crop;
  if (
    crop &&
    ((crop.left ?? 0) > 0 || (crop.top ?? 0) > 0 || (crop.right ?? 0) > 0 || (crop.bottom ?? 0) > 0)
  ) {
    const cropRect: PreviewRect = {
      x: (crop.left ?? 0) * W,
      y: (crop.top ?? 0) * H,
      width: Math.max(4, (1 - (crop.left ?? 0) - (crop.right ?? 0)) * W),
      height: Math.max(4, (1 - (crop.top ?? 0) - (crop.bottom ?? 0)) * H),
    };
    rect = intersectRects(rect, cropRect);
  }

  return rect;
}

export function computeItemPixelMatrix(
  timeline: TimelineDoc,
  item: TimelineItem,
  frame: number,
  includePictureMotion = false,
): Mat4 {
  const rawLocal = frame - item.startFrame + (item.frameOffset ?? 0);
  const clampedLocal = clamp(rawLocal, 0, Math.max(0, item.durationInFrames - 1));
  const quantizedLocal = quantizePosterizeFrame(clampedLocal, timeline.fps, item.posterizeFps);
  const baseTransform = resolveTransformAt(item, quantizedLocal);
  const motion = includePictureMotion ? pictureAnimationAt(item, quantizedLocal) : null;
  const transform = motion
    ? {
        ...baseTransform,
        x: baseTransform.x + motion.x,
        y: baseTransform.y + motion.y,
        rotation: baseTransform.rotation + motion.rotation,
        scaleX: baseTransform.scaleX * motion.scale,
        scaleY: baseTransform.scaleY * motion.scale,
      }
    : baseTransform;

  const zoom = item.zoom
    ? zoomAt(item.zoom, quantizedLocal, item.durationInFrames)
    : undefined;
  const cameraRig = hasPotentialCameraRig(timeline, item)
    ? resolveItemCameraRigAt(timeline, item, frame)
    : undefined;

  const proxyLayer: Pick<PlannedLayer, 'transform' | 'cameraRig' | 'zoom'> = {
    transform,
    ...(cameraRig ? { cameraRig } : {}),
    ...(zoom ? { zoom } : {}),
  };
  return buildLayerPixelMatrix(proxyLayer, Math.max(1, timeline.width), Math.max(1, timeline.height));
}

export function projectMatrixPoint(mat: Mat4, pt: PreviewPoint): PreviewPoint {
  const x = mat[0]! * pt.x + mat[4]! * pt.y + mat[12]!;
  const y = mat[1]! * pt.x + mat[5]! * pt.y + mat[13]!;
  const w = mat[3]! * pt.x + mat[7]! * pt.y + mat[15]!;
  if (!Number.isFinite(w) || Math.abs(w) < 1e-6) return { x, y };
  return { x: x / w, y: y / w };
}

export function inverseMatrixPoint(mat: Mat4, pt: PreviewPoint): PreviewPoint | null {
  const inv = invertPlanarHomography(mat);
  if (!inv) return null;
  const sx = inv[0]! * pt.x + inv[1]! * pt.y + inv[2]!;
  const sy = inv[3]! * pt.x + inv[4]! * pt.y + inv[5]!;
  const sw = inv[6]! * pt.x + inv[7]! * pt.y + inv[8]!;
  if (!Number.isFinite(sw) || Math.abs(sw) < 1e-6) return null;
  return { x: sx / sw, y: sy / sw };
}

export interface ItemScreenGeometry {
  item: TimelineItem;
  localFrame: number;
  baseRect: PreviewRect;
  matrix: Mat4;
  transform: {
    x: number;
    y: number;
    scaleX: number;
    scaleY: number;
    rotation: number;
  };
  /** 4 corners in composition pixels: [nw, ne, se, sw] */
  corners: readonly [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint];
  /** 8 handles in composition pixels */
  handles: {
    nw: PreviewPoint;
    n: PreviewPoint;
    ne: PreviewPoint;
    e: PreviewPoint;
    se: PreviewPoint;
    s: PreviewPoint;
    sw: PreviewPoint;
    w: PreviewPoint;
  };
  center: PreviewPoint;
}

export function computeItemGeometry(
  project: ProjectDoc,
  timeline: TimelineDoc,
  item: TimelineItem,
  frame: number,
  includePictureMotion = false,
): ItemScreenGeometry {
  const rawLocal = frame - item.startFrame + (item.frameOffset ?? 0);
  const localFrame = clamp(rawLocal, 0, Math.max(0, item.durationInFrames - 1));
  const quantizedLocal = quantizePosterizeFrame(localFrame, timeline.fps, item.posterizeFps);
  const resolved = resolveTransformAt(item, quantizedLocal);
  const baseRect = measureItemBaseRect(project, timeline, item, quantizedLocal);
  const matrix = computeItemPixelMatrix(timeline, item, frame, includePictureMotion);

  const x0 = baseRect.x;
  const y0 = baseRect.y;
  const x1 = baseRect.x + baseRect.width;
  const y1 = baseRect.y + baseRect.height;
  const xm = (x0 + x1) / 2;
  const ym = (y0 + y1) / 2;

  const nw = projectMatrixPoint(matrix, { x: x0, y: y0 });
  const ne = projectMatrixPoint(matrix, { x: x1, y: y0 });
  const se = projectMatrixPoint(matrix, { x: x1, y: y1 });
  const sw = projectMatrixPoint(matrix, { x: x0, y: y1 });
  const n = projectMatrixPoint(matrix, { x: xm, y: y0 });
  const e = projectMatrixPoint(matrix, { x: x1, y: ym });
  const s = projectMatrixPoint(matrix, { x: xm, y: y1 });
  const w = projectMatrixPoint(matrix, { x: x0, y: ym });
  const center = projectMatrixPoint(matrix, { x: xm, y: ym });

  return {
    item,
    localFrame: Math.max(0, Math.round(frame - item.startFrame)),
    baseRect,
    matrix,
    transform: {
      x: resolved.x,
      y: resolved.y,
      scaleX: resolved.scaleX,
      scaleY: resolved.scaleY,
      rotation: resolved.rotation,
    },
    corners: [nw, ne, se, sw],
    handles: { nw, n, ne, e, se, s, sw, w },
    center,
  };
}

/** Returns visible, unlocked visual items at `frame`, sorted top-to-bottom (frontmost first). */
export function visibleSelectableItems(timeline: TimelineDoc, frame: number): TimelineItem[] {
  const trackIds = timelineTrackIds(timeline);
  const out: TimelineItem[] = [];

  for (const tid of trackIds) {
    const cfg = timeline.tracks[tid];
    if (cfg?.hidden || cfg?.locked) continue;
    const kind = trackKindOf(timeline, tid);
    if (kind === 'audio' || kind === 'caption') continue;

    const order = timeline.itemOrderByTrack[tid];
    const itemsInTrack: TimelineItem[] = [];
    if (order?.length) {
      const seen = new Set<string>();
      for (const id of order) {
        const it = timeline.items[id];
        if (it && it.track === tid) {
          itemsInTrack.push(it);
          seen.add(id);
        }
      }
      for (const it of Object.values(timeline.items)) {
        if (it.track === tid && !seen.has(it.id)) itemsInTrack.push(it);
      }
    } else {
      itemsInTrack.push(
        ...Object.values(timeline.items)
          .filter((it) => it.track === tid)
          .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id)),
      );
    }

    // Later items in same track draw above earlier items
    for (let i = itemsInTrack.length - 1; i >= 0; i -= 1) {
      const it = itemsInTrack[i]!;
      if (it.pictureDisabled === true) continue;
      if (it.kind === 'audio' || it.kind === 'captions' || isVirtualCameraItem(it)) continue;
      if (frame < it.startFrame || frame >= it.startFrame + it.durationInFrames) continue;
      out.push(it);
    }
  }
  return out;
}

export function hitTestCompositionItems(
  project: ProjectDoc,
  timeline: TimelineDoc,
  frame: number,
  point: PreviewPoint,
): ItemScreenGeometry[] {
  const candidates = visibleSelectableItems(timeline, frame);
  const hits: ItemScreenGeometry[] = [];
  for (const item of candidates) {
    const geom = computeItemGeometry(project, timeline, item, frame, true);
    const local = inverseMatrixPoint(geom.matrix, point);
    if (!local) continue;
    const { baseRect } = geom;
    if (
      local.x >= baseRect.x &&
      local.x <= baseRect.x + baseRect.width &&
      local.y >= baseRect.y &&
      local.y <= baseRect.y + baseRect.height
    ) {
      hits.push(geom);
    }
  }
  return hits;
}

export interface ActiveCaptionHit {
  trackId: string;
  cueIndex: number;
  cueText: string;
  rect: PreviewRect;
  corners: [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint];
  hitCorners: [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint];
  handles: Record<'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w', PreviewPoint>;
  center: PreviewPoint;
  rotationDeg: number;
  scaleX: number;
  scaleY: number;
  verticalAnchor: 'top' | 'middle' | 'bottom';
  anchor: CaptionAnchor;
  offsetXRatio: number;
  offsetYRatio: number;
  widthRatio: number;
  opacity: number;
  pageCueIds: string[];
  captions: CaptionsData;
  fontSizeRatio: number;
  color: string;
  fontWeight: number;
  textAlign: 'left' | 'center' | 'right';
}

function resolveActiveCaptionTrackId(timeline: TimelineDoc): string | null {
  if (timeline.captionsHidden === true) return null;
  for (const tid of timelineTrackIds(timeline)) {
    const cfg = timeline.tracks[tid];
    if (cfg && !cfg.hidden && !cfg.locked && cfg.captions?.enabled) {
      return tid;
    }
  }
  if (timeline.captions?.enabled) {
    const firstCap = timelineTrackIds(timeline).find(
      (id) =>
        trackKindOf(timeline, id) === 'caption' &&
        !timeline.tracks[id]?.hidden &&
        !timeline.tracks[id]?.locked,
    );
    if (firstCap) return firstCap;
    if (!timeline.tracks['C1']?.hidden && !timeline.tracks['C1']?.locked) return 'C1';
  }
  return null;
}

function computeCaptionRect(
  captions: CaptionsData,
  width: number,
  height: number,
  fontPx: number,
): PreviewRect {
  const layout = captions.layout;
  const widthRatio =
    typeof layout?.widthRatio === 'number' && Number.isFinite(layout.widthRatio)
      ? clamp(layout.widthRatio, 0.2, 0.98)
      : 0.8;
  const maxWidth = width * widthRatio;
  const anchor: CaptionAnchor = layout?.anchor ?? 'bottom-center';
  const vertical = anchor.startsWith('top')
    ? 'top'
    : anchor.startsWith('middle') || anchor === 'center'
      ? 'middle'
      : 'bottom';
  const horizontal = anchor.endsWith('left')
    ? 'left'
    : anchor.endsWith('right')
      ? 'right'
      : 'center';

  const offsetX = (layout?.offsetXRatio ?? 0) * width;
  const offsetY = (layout?.offsetYRatio ?? 0) * height;
  const padX = (width - maxWidth) / 2;

  const xCenter =
    horizontal === 'left'
      ? padX + maxWidth / 2 + offsetX
      : horizontal === 'right'
        ? width - padX - maxWidth / 2 + offsetX
        : width / 2 + offsetX;

  const bottomRatio = !layout && captions.template === 'netflix' ? 0.09 : 0.08;
  const yAnchor =
    vertical === 'top'
      ? height * 0.08 + offsetY
      : vertical === 'middle'
        ? height * 0.5 + offsetY
        : height * (1 - bottomRatio) - offsetY;

  const boxHeight = Math.max(fontPx * 2.1, height * 0.11);
  const top =
    vertical === 'top'
      ? yAnchor - fontPx * 0.35
      : vertical === 'middle'
        ? yAnchor - boxHeight / 2
        : yAnchor - boxHeight + fontPx * 0.35;

  return {
    x: clamp(xCenter - maxWidth / 2, 0, Math.max(0, width - maxWidth)),
    y: clamp(top, 0, Math.max(0, height - boxHeight)),
    width: maxWidth,
    height: boxHeight,
  };
}

export function findActiveCaptionAtFrame(
  project: ProjectDoc,
  timeline: TimelineDoc,
  frame: number,
  point?: PreviewPoint,
): ActiveCaptionHit | null {
  let plan: FramePlan;
  try {
    plan = planFrame(project, timeline.id, frame);
  } catch {
    return null;
  }

  const overlays = plan.captionOverlays ?? (plan.captions ? [plan.captions] : []);
  if (overlays.length === 0) return null;

  const fallbackTrackId = resolveActiveCaptionTrackId(timeline);

  for (let i = overlays.length - 1; i >= 0; i -= 1) {
    const overlay = overlays[i]!;
    const trackId = overlay.trackId ?? fallbackTrackId;
    if (!trackId) continue;
    const trackCfg = timeline.tracks[trackId];
    if (trackCfg?.locked || trackCfg?.hidden) continue;
    if (!overlay.enabled || overlay.activePages.length === 0) continue;

    const page = overlay.activePages[0];
    if (!page || page.words.length === 0) continue;

    const captions = overlay.captions;
    const words = captions.words ?? [];
    if (words.length === 0) continue;

    const baseStyle = captionStyleFor(captions.template);
    const override = captions.styleOverride;
    const rawFontSize = override?.fontSize ?? baseStyle.fontSize ?? 0.04;
    const fontSizeRatio = rawFontSize > 2 ? rawFontSize / Math.max(1, timeline.height) : rawFontSize;
    const fontPx = rawFontSize > 2 ? rawFontSize : timeline.height * fontSizeRatio;
    const measured = measureCaptionOverlayGeometry(
      overlay,
      timeline.width,
      timeline.height,
      sharedFontRegistry,
    );
    const fallbackRect = measured
      ? measured.rect
      : computeCaptionRect(captions, timeline.width, timeline.height, fontPx);
    const corners: [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint] = measured
      ? measured.corners
      : [
          { x: fallbackRect.x, y: fallbackRect.y },
          { x: fallbackRect.x + fallbackRect.width, y: fallbackRect.y },
          { x: fallbackRect.x + fallbackRect.width, y: fallbackRect.y + fallbackRect.height },
          { x: fallbackRect.x, y: fallbackRect.y + fallbackRect.height },
        ];
    const hitCorners: [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint] = measured
      ? measured.hitCorners
      : corners;

    if (point && !pointInQuad(point, hitCorners)) {
      continue;
    }

    const handles = measured
      ? measured.handles
      : {
          nw: corners[0],
          n: { x: fallbackRect.x + fallbackRect.width / 2, y: fallbackRect.y },
          ne: corners[1],
          e: { x: fallbackRect.x + fallbackRect.width, y: fallbackRect.y + fallbackRect.height / 2 },
          se: corners[2],
          s: { x: fallbackRect.x + fallbackRect.width / 2, y: fallbackRect.y + fallbackRect.height },
          sw: corners[3],
          w: { x: fallbackRect.x, y: fallbackRect.y + fallbackRect.height / 2 },
        };
    const center = measured
      ? measured.center
      : {
          x: fallbackRect.x + fallbackRect.width / 2,
          y: fallbackRect.y + fallbackRect.height / 2,
        };

    // Match the active cue/word inside `captions.words`
    const timelineMs = overlay.timelineMs;
    let targetWord = page.words[0]!;
    if (page.words.length > 1) {
      let bestDist = Infinity;
      for (const pw of page.words) {
        if (timelineMs >= pw.start && timelineMs <= pw.end) {
          targetWord = pw;
          break;
        }
        const dist = Math.min(Math.abs(timelineMs - pw.start), Math.abs(timelineMs - pw.end));
        if (dist < bestDist) {
          bestDist = dist;
          targetWord = pw;
        }
      }
    }

    let cueIndex = -1;
    if (targetWord.id) {
      cueIndex = words.findIndex((w) => w.id === targetWord.id);
    }
    if (cueIndex < 0) {
      const offMs = ((captions.offsetFrames ?? 0) / Math.max(1, timeline.fps)) * 1000;
      cueIndex = words.findIndex(
        (w) =>
          w.text === targetWord.text &&
          Math.abs(w.start + offMs - targetWord.start) <= 4,
      );
    }
    if (cueIndex < 0) continue;

    const pageCueIds: string[] = [];
    for (const pw of page.words) {
      if (pw.id) {
        pageCueIds.push(pw.id);
      } else {
        const offMs = ((captions.offsetFrames ?? 0) / Math.max(1, timeline.fps)) * 1000;
        const idx = words.findIndex(
          (w) => w.text === pw.text && Math.abs(w.start + offMs - pw.start) <= 4,
        );
        if (idx >= 0) pageCueIds.push(words[idx]!.id ?? `cue-idx-${idx}`);
      }
    }

    return {
      trackId,
      cueIndex,
      cueText: words[cueIndex]!.text,
      rect: fallbackRect,
      corners,
      hitCorners,
      handles,
      center,
      rotationDeg: measured?.rotationDeg ?? captions.layout?.rotation ?? 0,
      scaleX: measured?.scaleX ?? captions.layout?.scaleX ?? captions.layout?.scale ?? 1,
      scaleY: measured?.scaleY ?? captions.layout?.scaleY ?? captions.layout?.scale ?? 1,
      verticalAnchor: measured?.verticalAnchor ?? 'bottom',
      anchor: measured?.anchor ?? captions.layout?.anchor ?? 'bottom-center',
      offsetXRatio: measured?.offsetXRatio ?? captions.layout?.offsetXRatio ?? 0,
      offsetYRatio: measured?.offsetYRatio ?? captions.layout?.offsetYRatio ?? 0,
      widthRatio: measured?.widthRatio ?? captions.layout?.widthRatio ?? 0.8,
      opacity: measured?.opacity ?? captions.layout?.opacity ?? 1,
      pageCueIds,
      captions,
      fontSizeRatio,
      color: override?.color ?? baseStyle.color ?? '#ffffff',
      fontWeight: override?.fontWeight ?? baseStyle.fontWeight ?? 700,
      textAlign: override?.textAlign ?? baseStyle.textAlign ?? 'center',
    };
  }

  return null;
}

export function clientToCompositionPoint(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  timeline: Pick<TimelineDoc, 'width' | 'height'>,
): PreviewPoint {
  const u = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
  const v = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
  return {
    x: u * timeline.width,
    y: v * timeline.height,
  };
}

export interface CaptionBoxResizeParams {
  handle: 'nw' | 'ne' | 'e' | 'se' | 'sw' | 'w';
  startLayout: CaptionLayout;
  startWidthRatio: number;
  startOffsetXRatio: number;
  startOffsetYRatio: number;
  startScaleX: number;
  startRotationDeg: number;
  verticalAnchor: 'top' | 'middle' | 'bottom';
  startCenter: PreviewPoint;
  startComp: PreviewPoint;
  currentComp: PreviewPoint;
  timelineWidth: number;
  timelineHeight: number;
  /** When true, anchor the opposite edge instead of resizing symmetrically around center. */
  anchorOppositeEdge?: boolean;
}

export function computeCaptionBoxResizeLayout(params: CaptionBoxResizeParams): CaptionLayout {
  const {
    handle,
    startLayout,
    startWidthRatio,
    startOffsetXRatio,
    startOffsetYRatio,
    startScaleX,
    startRotationDeg,
    verticalAnchor,
    startCenter,
    startComp,
    currentComp,
    timelineWidth,
    timelineHeight,
    anchorOppositeEdge = false,
  } = params;

  const round4 = (n: number) => Math.round(n * 10000) / 10000;
  const rad = (startRotationDeg * Math.PI) / 180;
  const u = { x: Math.cos(rad), y: Math.sin(rad) };
  const p0 = (startComp.x - startCenter.x) * u.x + (startComp.y - startCenter.y) * u.y;
  const p1 = (currentComp.x - startCenter.x) * u.x + (currentComp.y - startCenter.y) * u.y;
  const side = handle === 'e' || handle === 'ne' || handle === 'se' ? 1 : -1;
  const deltaVisual = side * (p1 - p0);

  const safeScaleX = Math.max(0.2, Number.isFinite(startScaleX) && startScaleX > 0 ? startScaleX : 1);
  const safeW = Math.max(1, timelineWidth);
  const safeH = Math.max(1, timelineHeight);
  const clampedStartRatio = clamp(
    Number.isFinite(startWidthRatio) ? startWidthRatio : 0.8,
    0.2,
    0.98,
  );
  const startVisualWidth = clampedStartRatio * safeW * safeScaleX;

  if (!anchorOppositeEdge) {
    const nextVisualWidth = startVisualWidth + 2 * deltaVisual;
    const nextWidthRatio = round4(clamp(nextVisualWidth / (safeW * safeScaleX), 0.2, 0.98));
    return {
      ...startLayout,
      widthRatio: nextWidthRatio,
    };
  }

  const nextVisualWidth = startVisualWidth + deltaVisual;
  const nextWidthRatio = round4(clamp(nextVisualWidth / (safeW * safeScaleX), 0.2, 0.98));
  const actualDeltaVisual = (nextWidthRatio - clampedStartRatio) * safeW * safeScaleX;
  const shift = (side * actualDeltaVisual) / 2;
  const dxComp = shift * u.x;
  const dyComp = shift * u.y;
  const nextOffsetXRatio = round4(clamp(startOffsetXRatio + dxComp / safeW, -1, 1));
  const signedDy = verticalAnchor === 'bottom' ? -dyComp : dyComp;
  const nextOffsetYRatio = round4(clamp(startOffsetYRatio + signedDy / safeH, -1, 1));

  return {
    ...startLayout,
    widthRatio: nextWidthRatio,
    offsetXRatio: nextOffsetXRatio,
    offsetYRatio: nextOffsetYRatio,
  };
}

export interface TextBoxResizeParams {
  handle: 'nw' | 'ne' | 'e' | 'se' | 'sw' | 'w';
  boxEdgeMode: 'left' | 'center' | 'right';
  startMaxWidth: number;
  maxAllowedWidth: number;
  startTransform: {
    x: number;
    y: number;
    scaleX: number;
    scaleY: number;
    rotation: number;
  };
  fitScale: number;
  startCenter: PreviewPoint;
  startComp: PreviewPoint;
  currentComp: PreviewPoint;
  anchorOppositeEdge?: boolean;
}

export interface TextBoxResizeResult {
  maxWidth: number;
  shiftTransform?: { x: number; y: number };
}

export function computeTextBoxResizeUpdate(params: TextBoxResizeParams): TextBoxResizeResult {
  const {
    handle,
    boxEdgeMode,
    startMaxWidth,
    maxAllowedWidth,
    startTransform,
    fitScale,
    startCenter,
    startComp,
    currentComp,
    anchorOppositeEdge = false,
  } = params;

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const rad = (startTransform.rotation * Math.PI) / 180;
  const u = { x: Math.cos(rad), y: Math.sin(rad) };
  const p0 = (startComp.x - startCenter.x) * u.x + (startComp.y - startCenter.y) * u.y;
  const p1 = (currentComp.x - startCenter.x) * u.x + (currentComp.y - startCenter.y) * u.y;
  const side = handle === 'e' || handle === 'ne' || handle === 'se' ? 1 : -1;
  const deltaComp = side * (p1 - p0);

  const safeScaleX = Math.max(
    0.05,
    Number.isFinite(startTransform.scaleX) && startTransform.scaleX > 0
      ? startTransform.scaleX
      : 1,
  );
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  const scaleToComp = Math.max(1e-3, safeFit * safeScaleX);
  const minW = 80;
  const maxW = Math.max(minW, Math.round(maxAllowedWidth));
  const clampedStart = clamp(
    Number.isFinite(startMaxWidth) && startMaxWidth > 0 ? startMaxWidth : 400,
    minW,
    maxW,
  );

  if (boxEdgeMode === 'center' && !anchorOppositeEdge) {
    const nextW = Math.round(clamp(clampedStart + (2 * deltaComp) / scaleToComp, minW, maxW));
    return { maxWidth: nextW };
  }

  const nextW = Math.round(clamp(clampedStart + deltaComp / scaleToComp, minW, maxW));
  const actualDeltaComp = (nextW - clampedStart) * scaleToComp;

  let shift = 0;
  if (boxEdgeMode === 'center') {
    shift = (side * actualDeltaComp) / 2;
  } else if (boxEdgeMode === 'left') {
    shift = side === 1 ? 0 : -actualDeltaComp;
  } else {
    shift = side === -1 ? 0 : actualDeltaComp;
  }

  if (Math.abs(shift) < 1e-3) {
    return { maxWidth: nextW };
  }
  return {
    maxWidth: nextW,
    shiftTransform: {
      x: round2(startTransform.x + shift * u.x),
      y: round2(startTransform.y + shift * u.y),
    },
  };
}
