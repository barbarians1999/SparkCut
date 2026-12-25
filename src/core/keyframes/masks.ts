import type { ResolvedClipMask } from '../contracts';
import { clamp, clamp01 } from '../math';
import type { ClipMask, KeyframeProp, MaskPresetId, TimelineItem } from '../types';
import { sampleKeyframes } from './sampling';

export function buildTornPaperMaskDataUrl(): string {
  const pts: string[] = [];
  const steps = 28;
  const jitter = (i: number, amp: number) =>
    Math.sin(i * 2.37 + 0.8) * amp + Math.cos(i * 4.13) * (amp * 0.55);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    pts.push(`${(6 + t * 88).toFixed(2)},${(7 + jitter(i, 1.35)).toFixed(2)}`);
  }
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    pts.push(`${(94 + jitter(i + 31, 1.25)).toFixed(2)},${(7 + t * 86).toFixed(2)}`);
  }
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    pts.push(`${(94 - t * 88).toFixed(2)},${(93 + jitter(i + 67, 1.35)).toFixed(2)}`);
  }
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    pts.push(`${(6 + jitter(i + 97, 1.25)).toFixed(2)},${(93 - t * 86).toFixed(2)}`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><rect width="100" height="100" fill="#000"/><polygon points="${pts.join(' ')}" fill="#fff"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function buildTvScreenMaskDataUrl(): string {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><rect width="100" height="100" fill="#000"/><path d="M 10,14 Q 50,8 90,14 Q 95,50 90,86 Q 50,92 10,86 Q 5,50 10,14 Z" fill="#fff"/></svg>';
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export const TORN_PAPER_MASK_DATA_URL = buildTornPaperMaskDataUrl();
export const TV_WINDOW_MASK_DATA_URL = buildTvScreenMaskDataUrl();

export function createClipMaskPreset(
  preset: MaskPresetId,
  base?: ClipMask | null,
): ClipMask {
  const feather = base?.feather ?? 0;
  const invert = base?.invert === true ? true : undefined;
  const common = {
    ...(feather > 0 ? { feather } : {}),
    ...(invert ? { invert: true } : {}),
  };
  switch (preset) {
    case 'rectangle':
      return { type: 'rectangle', x: 0.15, y: 0.15, width: 0.7, height: 0.7, ...common };
    case 'rounded':
      return { type: 'rectangle', x: 0.15, y: 0.15, width: 0.7, height: 0.7, cornerRadius: 0.14, ...common };
    case 'circle':
      return { type: 'circle', x: 0.25, y: 0.15, width: 0.5, height: 0.7, ...common };
    case 'ellipse':
      return { type: 'ellipse', x: 0.2, y: 0.2, width: 0.6, height: 0.6, ...common };
    case 'slant-right':
      return {
        type: 'polygon', x: 0.12, y: 0.1, width: 0.76, height: 0.8,
        points: [[0.22, 0.1], [0.88, 0.1], [0.78, 0.9], [0.12, 0.9]],
        ...common,
      };
    case 'slant-left':
      return {
        type: 'polygon', x: 0.12, y: 0.1, width: 0.76, height: 0.8,
        points: [[0.12, 0.1], [0.78, 0.1], [0.88, 0.9], [0.22, 0.9]],
        ...common,
      };
    case 'trapezoid':
      return {
        type: 'polygon', x: 0.12, y: 0.12, width: 0.76, height: 0.76,
        points: [[0.24, 0.12], [0.76, 0.12], [0.88, 0.88], [0.12, 0.88]],
        ...common,
      };
    case 'diamond':
      return {
        type: 'polygon', x: 0.16, y: 0.08, width: 0.68, height: 0.84,
        points: [[0.5, 0.08], [0.84, 0.5], [0.5, 0.92], [0.16, 0.5]],
        ...common,
      };
    case 'free-quad':
      return {
        type: 'polygon', x: 0.18, y: 0.14, width: 0.64, height: 0.72,
        points: [[0.18, 0.14], [0.82, 0.18], [0.78, 0.86], [0.2, 0.82]],
        cornerRadius: 0.04,
        ...common,
      };
    case 'torn-paper':
      return {
        type: 'image', x: 0.12, y: 0.1, width: 0.76, height: 0.8,
        maskSrc: TORN_PAPER_MASK_DATA_URL, maskChannel: 'luminance',
        ...common,
      };
    case 'tv-window':
      return {
        type: 'image', x: 0.16, y: 0.12, width: 0.68, height: 0.76,
        maskSrc: TV_WINDOW_MASK_DATA_URL, maskChannel: 'luminance',
        ...common,
      };
  }
}

export function isValidClipMaskType(value: unknown): value is ClipMask['type'] {
  return (
    value === 'rectangle' ||
    value === 'ellipse' ||
    value === 'circle' ||
    value === 'polygon' ||
    value === 'image'
  );
}

function normalizePolygonPoints(
  rawPoints: unknown,
  fallbackBox: { x: number; y: number; width: number; height: number },
): Array<[number, number]> | null {
  if (rawPoints === undefined) {
    const x1 = clamp(fallbackBox.x, 0, 0.999);
    const y1 = clamp(fallbackBox.y, 0, 0.999);
    const x2 = clamp(x1 + fallbackBox.width, x1 + 0.001, 1);
    const y2 = clamp(y1 + fallbackBox.height, y1 + 0.001, 1);
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
  }
  if (!Array.isArray(rawPoints) || rawPoints.length < 3 || rawPoints.length > 16) return null;
  const out: Array<[number, number]> = [];
  for (const pt of rawPoints) {
    if (!Array.isArray(pt) || pt.length < 2) return null;
    const px = Number(pt[0]);
    const py = Number(pt[1]);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    out.push([clamp01(px), clamp01(py)]);
  }
  return out;
}

export function normalizeClipMask(mask: ClipMask | undefined): ClipMask | null {
  if (!mask || !isValidClipMaskType(mask.type)) return null;
  if (
    ![
      mask.x,
      mask.y,
      mask.width,
      mask.height,
      mask.feather ?? 0,
      mask.cornerRadius ?? 0,
    ].every(Number.isFinite)
  ) {
    return null;
  }
  let x = clamp(mask.x, 0, 0.999);
  let y = clamp(mask.y, 0, 0.999);
  let width = clamp(mask.width, 0.001, 1 - x);
  let height = clamp(mask.height, 0.001, 1 - y);
  const feather = clamp(mask.feather ?? 0, 0, 0.5);
  const cornerRadius =
    mask.cornerRadius === undefined ? undefined : clamp(mask.cornerRadius, 0, 0.5);
  const invert = mask.invert === true ? true : undefined;

  let points: Array<[number, number]> | undefined;
  if (mask.type === 'polygon') {
    const normalizedPoints = normalizePolygonPoints(mask.points, { x, y, width, height });
    if (!normalizedPoints) return null;
    let minX = 1;
    let maxX = 0;
    let minY = 1;
    let maxY = 0;
    for (const [px, py] of normalizedPoints) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    if (maxX - minX < 0.001 || maxY - minY < 0.001) return null;
    x = minX;
    y = minY;
    width = maxX - minX;
    height = maxY - minY;
    points = normalizedPoints;
  }

  let maskSrc: string | undefined;
  let maskAssetId: string | undefined;
  let maskChannel: 'luminance' | 'alpha' | undefined;
  if (mask.type === 'image') {
    maskSrc =
      typeof mask.maskSrc === 'string' && mask.maskSrc.trim() ? mask.maskSrc.trim() : undefined;
    maskAssetId =
      typeof mask.maskAssetId === 'string' && mask.maskAssetId.trim()
        ? mask.maskAssetId.trim()
        : undefined;
    if (!maskSrc && !maskAssetId) return null;
    if (mask.maskChannel === 'alpha' || mask.maskChannel === 'luminance') {
      maskChannel = mask.maskChannel;
    }
  }

  return {
    type: mask.type,
    x,
    y,
    width,
    height,
    ...(mask.feather === undefined ? {} : { feather }),
    ...(cornerRadius !== undefined && cornerRadius > 0 ? { cornerRadius } : {}),
    ...(points ? { points } : {}),
    ...(invert ? { invert } : {}),
    ...(maskSrc ? { maskSrc } : {}),
    ...(maskAssetId ? { maskAssetId } : {}),
    ...(maskChannel ? { maskChannel } : {}),
  };
}

function remapPolygonPoints(
  points: ReadonlyArray<readonly [number, number]>,
  fromBox: { x: number; y: number; width: number; height: number },
  toBox: { x: number; y: number; width: number; height: number },
): Array<[number, number]> {
  const fw = Math.max(0.001, fromBox.width);
  const fh = Math.max(0.001, fromBox.height);
  return points.map(([px, py]) => [
    clamp01(toBox.x + ((px - fromBox.x) / fw) * toBox.width),
    clamp01(toBox.y + ((py - fromBox.y) / fh) * toBox.height),
  ]);
}

export function resolveMaskAt(
  item: Pick<TimelineItem, 'mask' | 'keyframes'>,
  localFrame: number,
  canvas: { width: number; height: number },
): ResolvedClipMask | undefined {
  const base = item.mask && normalizeClipMask(item.mask);
  if (!base) return undefined;
  const sample = (prop: KeyframeProp, fallback: number): number => {
    const kfs = item.keyframes?.[prop];
    return kfs?.length ? sampleKeyframes(kfs, localFrame) : fallback;
  };
  const sampledX = clamp(sample('maskX', base.x), 0, 0.999);
  const sampledY = clamp(sample('maskY', base.y), 0, 0.999);
  const sampledW = clamp(sample('maskWidth', base.width), 0.001, 1 - sampledX);
  const sampledH = clamp(sample('maskHeight', base.height), 0.001, 1 - sampledY);
  const sampledFeather = sample('maskFeather', base.feather ?? 0);
  const points =
    base.type === 'polygon' && base.points
      ? Math.abs(sampledX - base.x) < 1e-7 &&
        Math.abs(sampledY - base.y) < 1e-7 &&
        Math.abs(sampledW - base.width) < 1e-7 &&
        Math.abs(sampledH - base.height) < 1e-7
        ? base.points
        : remapPolygonPoints(base.points, base, {
            x: sampledX,
            y: sampledY,
            width: sampledW,
            height: sampledH,
          })
      : undefined;
  const normalized = normalizeClipMask({
    ...base,
    x: sampledX,
    y: sampledY,
    width: sampledW,
    height: sampledH,
    feather: sampledFeather,
    ...(points ? { points } : {}),
  });
  if (!normalized) return undefined;
  const shortSide = Math.max(0, Math.min(canvas.width, canvas.height));
  const cornerRadius = normalized.cornerRadius ?? 0;
  const maskMinSide = Math.max(
    0,
    Math.min(normalized.width * canvas.width, normalized.height * canvas.height),
  );
  const feather = normalized.feather ?? 0;
  return {
    type: normalized.type,
    x: normalized.x,
    y: normalized.y,
    width: normalized.width,
    height: normalized.height,
    feather,
    featherPx: feather * shortSide,
    cornerRadius,
    cornerRadiusPx: cornerRadius * maskMinSide,
    ...(normalized.points ? { points: normalized.points } : {}),
    ...(normalized.invert ? { invert: normalized.invert } : {}),
    ...(normalized.maskSrc ? { maskSrc: normalized.maskSrc } : {}),
    ...(normalized.maskAssetId ? { maskAssetId: normalized.maskAssetId } : {}),
    ...(normalized.maskChannel ? { maskChannel: normalized.maskChannel } : {}),
  };
}
