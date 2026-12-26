// Pure TypeScript mask image decoder/rasterizer for data:image/svg+xml masks
// (e.g. TORN_PAPER_MASK_DATA_URL, TV_WINDOW_MASK_DATA_URL) and CSS color parsing.
// Works identically in pure Node headless (no DOM) and Electron/Browser.

import type {
  LayerTextureProvider,
  PlannedLayer,
  ResolvedClipMask,
  RgbaSurface,
  VideoDecodePool,
} from '../core/contracts';

export function parseCssColorRgba(color: string, opacityPct = 100): [number, number, number, number] {
  const alphaMul = Math.max(0, Math.min(1, opacityPct / 100));
  const clean = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(clean)) {
    return [
      Number.parseInt(clean.slice(1, 3), 16) / 255,
      Number.parseInt(clean.slice(3, 5), 16) / 255,
      Number.parseInt(clean.slice(5, 7), 16) / 255,
      alphaMul,
    ];
  }
  if (/^#[0-9a-f]{8}$/i.test(clean)) {
    return [
      Number.parseInt(clean.slice(1, 3), 16) / 255,
      Number.parseInt(clean.slice(3, 5), 16) / 255,
      Number.parseInt(clean.slice(5, 7), 16) / 255,
      (Number.parseInt(clean.slice(7, 9), 16) / 255) * alphaMul,
    ];
  }
  if (/^#[0-9a-f]{3}$/i.test(clean)) {
    return [
      Number.parseInt(clean[1]! + clean[1]!, 16) / 255,
      Number.parseInt(clean[2]! + clean[2]!, 16) / 255,
      Number.parseInt(clean[3]! + clean[3]!, 16) / 255,
      alphaMul,
    ];
  }
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
    clean,
  );
  if (m) {
    return [
      Math.max(0, Math.min(1, Number(m[1]) / 255)),
      Math.max(0, Math.min(1, Number(m[2]) / 255)),
      Math.max(0, Math.min(1, Number(m[3]) / 255)),
      Math.max(0, Math.min(1, m[4] !== undefined ? Number(m[4]) : 1)) * alphaMul,
    ];
  }
  return [0, 0, 0, alphaMul];
}

function pointInPolygon(px: number, py: number, pts: ReadonlyArray<readonly [number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i]![0];
    const yi = pts[i]![1];
    const xj = pts[j]![0];
    const yj = pts[j]![1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-9) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function rasterizePolygonSurface(
  ptsNormalized: ReadonlyArray<readonly [number, number]>,
  width: number,
  height: number,
): RgbaSurface {
  const data = new Uint8ClampedArray(width * height * 4);
  const scaled = ptsNormalized.map(([x, y]) => [x * width, y * height] as const);
  for (let y = 0; y < height; y += 1) {
    const py = y + 0.5;
    for (let x = 0; x < width; x += 1) {
      const px = x + 0.5;
      const v = pointInPolygon(px, py, scaled) ? 255 : 0;
      const idx = (y * width + x) * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  return { width, height, data, premultiplied: false };
}

function sampleQuadBezier(
  p0: [number, number],
  p1: [number, number],
  p2: [number, number],
  steps = 12,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const u = 1 - t;
    out.push([
      u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
      u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
    ]);
  }
  return out;
}

function parseSvgMaskDataUrl(src: string, width: number, height: number): RgbaSurface | null {
  if (!src.startsWith('data:image/svg+xml')) return null;
  const commaIdx = src.indexOf(',');
  if (commaIdx < 0) return null;
  const meta = src.slice(0, commaIdx);
  const body = src.slice(commaIdx + 1);
  let svgText = '';
  try {
    svgText = meta.includes(';base64')
      ? Buffer.from(body, 'base64').toString('utf8')
      : decodeURIComponent(body);
  } catch {
    return null;
  }

  let vw = 100;
  let vh = 100;
  const vbMatch = /viewBox\s*=\s*["']\s*[\d.-]+\s+[\d.-]+\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(svgText);
  if (vbMatch) {
    vw = Math.max(1, Number(vbMatch[1]));
    vh = Math.max(1, Number(vbMatch[2]));
  }

  // Match <polygon points="...">
  const polyMatch = /<polygon\b[^>]*\bpoints\s*=\s*["']([^"']+)["']/i.exec(svgText);
  if (polyMatch) {
    const nums = polyMatch[1]!.trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
    const pts: Array<[number, number]> = [];
    for (let i = 0; i + 1 < nums.length; i += 2) {
      pts.push([nums[i]! / vw, nums[i + 1]! / vh]);
    }
    if (pts.length >= 3) return rasterizePolygonSurface(pts, width, height);
  }

  // Match <path d="..."> supporting M, L, Q, Z (e.g. TV_WINDOW_MASK_DATA_URL)
  const pathMatch = /<path\b[^>]*\bd\s*=\s*["']([^"']+)["']/i.exec(svgText);
  if (pathMatch) {
    const tokens = pathMatch[1]!.match(/[MLQZmlqz]|-?\d+(?:\.\d+)?/g) ?? [];
    const pts: Array<[number, number]> = [];
    let cur: [number, number] = [0, 0];
    let i = 0;
    let cmd = 'M';
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (/^[MLQZmlqz]$/.test(tok)) {
        cmd = tok;
        i += 1;
        if (cmd === 'Z' || cmd === 'z') break;
        continue;
      }
      if (cmd === 'M' || cmd === 'L') {
        const x = Number(tokens[i++]);
        const y = Number(tokens[i++]);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          cur = [x / vw, y / vh];
          pts.push(cur);
        }
      } else if (cmd === 'Q') {
        const cx = Number(tokens[i++]);
        const cy = Number(tokens[i++]);
        const ex = Number(tokens[i++]);
        const ey = Number(tokens[i++]);
        if ([cx, cy, ex, ey].every(Number.isFinite)) {
          const p1: [number, number] = [cx / vw, cy / vh];
          const p2: [number, number] = [ex / vw, ey / vh];
          pts.push(...sampleQuadBezier(cur, p1, p2, 16));
          cur = p2;
        }
      } else {
        i += 1;
      }
    }
    if (pts.length >= 3) return rasterizePolygonSurface(pts, width, height);
  }

  return null;
}

const maskSurfaceCache = new Map<string, RgbaSurface>();

export async function resolveImageMaskSurface(
  mask: ResolvedClipMask,
  layer: PlannedLayer,
  width: number,
  height: number,
  textures: LayerTextureProvider,
  videoPool?: VideoDecodePool,
): Promise<RgbaSurface | null> {
  const mw = Math.max(8, Math.round(mask.width * width));
  const mh = Math.max(8, Math.round(mask.height * height));

  if (mask.maskSrc) {
    const cacheKey = `${mask.maskSrc}:${mw}x${mh}`;
    const cached = maskSurfaceCache.get(cacheKey);
    if (cached) return cached;

    const svgParsed = parseSvgMaskDataUrl(mask.maskSrc, mw, mh);
    if (svgParsed) {
      if (maskSurfaceCache.size > 64) maskSurfaceCache.clear();
      maskSurfaceCache.set(cacheKey, svgParsed);
      return svgParsed;
    }

    if (!mask.maskSrc.startsWith('data:image/svg+xml') && videoPool) {
      try {
        return await videoPool.getFrame(mask.maskAssetId || mask.maskSrc, mask.maskSrc, 0, 30);
      } catch (err) {
        if (err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError') {
          throw err;
        }
        // Fall through to LayerTextureProvider when VideoDecodePool cannot decode the mask path
      }
    }
  }

  if (mask.maskAssetId || mask.maskSrc) {
    try {
      const maskLayer: PlannedLayer = {
        ...layer,
        itemId: `${layer.itemId}:mask`,
        kind: 'image',
        src: mask.maskSrc,
        sourceAssetId: mask.maskAssetId,
      };
      return await textures.getLayerSurface(maskLayer, mw, mh);
    } catch {
      return null;
    }
  }
  return null;
}
