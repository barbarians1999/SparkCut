// Shared helper math and float-buffer utilities for WebGL2Compositor & CpuFallbackCompositor.

import type { PlannedLayer, ResolvedLayerStyling, RgbaSurface } from '../core/contracts';
import type { AspectFit } from '../core/types';

export function buildImageStylingFallbackDropShadow(
  layer: Pick<PlannedLayer, 'layerStyling' | 'imageStyling'>,
): ResolvedLayerStyling | undefined {
  if (layer.layerStyling) return layer.layerStyling;
  const im = layer.imageStyling;
  if (!im || !im.dropShadow || im.dropShadowOpacity <= 0) return undefined;
  return {
    shadow: {
      enabled: true,
      color: '#000000',
      opacity: im.dropShadowOpacity,
      blur: im.dropShadowBlur,
      offsetX: 0,
      offsetY: im.dropShadowOffsetY,
    },
    outline: {
      enabled: false,
      style: 'solid',
      width: 8,
      color: '#f8f5ee',
      opacity: 100,
    },
  };
}

export function computeBackgroundFillAppearance(width: number, height: number, strength: number) {
  const shortSide = Math.max(1, Math.min(width, height));
  const stops = [
    { s: 0, ratio: 0, min: 0, max: 0, br: 1, sat: 1 },
    { s: 25, ratio: 0.02, min: 14, max: 40, br: 0.82, sat: 0.96 },
    { s: 50, ratio: 0.035, min: 24, max: 64, br: 0.72, sat: 0.9 },
    { s: 75, ratio: 0.05, min: 34, max: 84, br: 0.68, sat: 0.88 },
    { s: 100, ratio: 0.065, min: 44, max: 108, br: 0.64, sat: 0.84 },
  ];
  const clamped = Math.max(0, Math.min(100, strength));
  let idx = stops.findIndex((st) => clamped <= st.s);
  if (idx < 0) idx = stops.length - 1;
  const hi = stops[idx]!;
  const lo = idx > 0 ? stops[idx - 1]! : hi;
  const t = hi.s === lo.s ? 0 : (clamped - lo.s) / (hi.s - lo.s);
  const lerp = (a: number, b: number) => a + (b - a) * t;
  const blurRatio = lerp(lo.ratio, hi.ratio);
  const minBlur = lerp(lo.min, hi.min);
  const maxBlur = lerp(lo.max, hi.max);
  const blurPx = Math.max(minBlur, Math.min(maxBlur, Math.round(shortSide * blurRatio)));
  return {
    blurPx,
    brightness: lerp(lo.br, hi.br),
    saturate: lerp(lo.sat, hi.sat),
    overscanScale: 1 + (blurPx * 4) / shortSide,
  };
}

/** Float32 premultiplied RGBA buffer in top-down row order (row 0 = top). */
export interface FloatBuffer {
  width: number;
  height: number;
  data: Float32Array;
}

export function createFloatBuffer(width: number, height: number): FloatBuffer {
  return {
    width,
    height,
    data: new Float32Array(width * height * 4),
  };
}

export function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

export function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export function fract(x: number): number {
  return x - Math.floor(x);
}

/** Sample a FloatBuffer using GL UV coordinates (u in [0..1] left->right, v in [0..1] bottom->top). */
export function sampleFloatGl(
  buf: FloatBuffer,
  u: number,
  v: number,
  out: [number, number, number, number],
  clampEdge = true,
): void {
  const w = buf.width;
  const h = buf.height;
  const cu = clampEdge ? clamp01(u) : u;
  const cv = clampEdge ? clamp01(v) : v;
  if (!clampEdge && (cu < 0 || cu > 1 || cv < 0 || cv > 1)) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    out[3] = 0;
    return;
  }
  const fx = cu * w - 0.5;
  const fy = (1 - cv) * h - 0.5;
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(fy)));
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const tx = fx < 0 ? 0 : fx > w - 1 ? 0 : fx - x0;
  const ty = fy < 0 ? 0 : fy > h - 1 ? 0 : fy - y0;

  const d = buf.data;
  const i00 = (y0 * w + x0) * 4;
  const i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4;
  const i11 = (y1 * w + x1) * 4;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;

  out[0] = d[i00]! * w00 + d[i10]! * w10 + d[i01]! * w01 + d[i11]! * w11;
  out[1] = d[i00 + 1]! * w00 + d[i10 + 1]! * w10 + d[i01 + 1]! * w01 + d[i11 + 1]! * w11;
  out[2] = d[i00 + 2]! * w00 + d[i10 + 2]! * w10 + d[i01 + 2]! * w01 + d[i11 + 2]! * w11;
  out[3] = d[i00 + 3]! * w00 + d[i10 + 3]! * w10 + d[i01 + 3]! * w01 + d[i11 + 3]! * w11;
}

/** Sample a raw RgbaSurface (top-down bytes) with bilinear filtering and convert to premultiplied float. */
export function placeSurfaceIntoFloatBuffer(
  surface: RgbaSurface,
  dstW: number,
  dstH: number,
  fit: AspectFit,
  overscan = 1,
): FloatBuffer {
  const out = createFloatBuffer(dstW, dstH);
  const motion = surface.motion;
  const motionOpacity = motion ? clamp01(motion.opacity) : 1;
  if (motionOpacity <= 0.002) {
    return out;
  }

  const sw = Math.max(1, surface.width);
  const sh = Math.max(1, surface.height);
  const fullW = Math.max(1, surface.fullWidth ?? sw);
  const fullH = Math.max(1, surface.fullHeight ?? sh);
  const subOx = surface.offsetX ?? 0;
  const subOy = surface.offsetY ?? 0;

  const scale =
    (fit === 'cover' ? Math.max(dstW / fullW, dstH / fullH) : Math.min(dstW / fullW, dstH / fullH)) *
    Math.max(0.001, overscan);
  const drawnW = fullW * scale;
  const drawnH = fullH * scale;
  const offX = (dstW - drawnW) * 0.5;
  const offY = (dstH - drawnH) * 0.5;
  const srcData = surface.data;
  const dstData = out.data;
  const isPremul = Boolean(surface.premultiplied);
  const inv255 = 1 / 255;
  const ms = motion && Math.abs(motion.scale) > 0.0001 ? motion.scale : 1;

  for (let y = 0; y < dstH; y += 1) {
    const syNorm = (y + 0.5 - offY) / drawnH;
    if (syNorm < 0 || syNorm > 1) continue;
    const logicalY = syNorm * fullH;
    const srcY = motion
      ? motion.pivotY + (logicalY - motion.pivotY - motion.translateY) / ms
      : logicalY;
    const subY = srcY - subOy;
    if (subY < 0 || subY > sh) continue;

    const fy = subY - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)));
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy < 0 ? 0 : fy > sh - 1 ? 0 : fy - y0;

    for (let x = 0; x < dstW; x += 1) {
      const sxNorm = (x + 0.5 - offX) / drawnW;
      if (sxNorm < 0 || sxNorm > 1) continue;
      const logicalX = sxNorm * fullW;
      const srcX = motion
        ? motion.pivotX + (logicalX - motion.pivotX - motion.translateX) / ms
        : logicalX;
      const subX = srcX - subOx;
      if (subX < 0 || subX > sw) continue;

      const fx = subX - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(fx)));
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx < 0 ? 0 : fx > sw - 1 ? 0 : fx - x0;

      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;

      let r = (srcData[i00]! * w00 + srcData[i10]! * w10 + srcData[i01]! * w01 + srcData[i11]! * w11) * inv255;
      let g = (srcData[i00 + 1]! * w00 + srcData[i10 + 1]! * w10 + srcData[i01 + 1]! * w01 + srcData[i11 + 1]! * w11) * inv255;
      let b = (srcData[i00 + 2]! * w00 + srcData[i10 + 2]! * w10 + srcData[i01 + 2]! * w01 + srcData[i11 + 2]! * w11) * inv255;
      const a = (srcData[i00 + 3]! * w00 + srcData[i10 + 3]! * w10 + srcData[i01 + 3]! * w01 + srcData[i11 + 3]! * w11) * inv255;

      if (!isPremul) {
        r *= a;
        g *= a;
        b *= a;
      }
      const di = (y * dstW + x) * 4;
      dstData[di] = r * motionOpacity;
      dstData[di + 1] = g * motionOpacity;
      dstData[di + 2] = b * motionOpacity;
      dstData[di + 3] = a * motionOpacity;
    }
  }
  return out;
}

/** Fast separable Gaussian blur on a FloatBuffer. */
export function separableGaussianBlurFloat(src: FloatBuffer, radiusPx: number): FloatBuffer {
  const r = Math.max(0, Math.min(120, radiusPx));
  if (r <= 0.25) {
    return { width: src.width, height: src.height, data: new Float32Array(src.data) };
  }
  const w = src.width;
  const h = src.height;
  const sigma = Math.max(r * 0.5, 0.5);
  const taps = Math.min(24, Math.max(1, Math.ceil(sigma * 2.5)));
  const stepPx = Math.max(1, r / taps);
  const weights = new Float32Array(taps * 2 + 1);
  let wsum = 0;
  for (let i = -taps; i <= taps; i += 1) {
    const off = i * stepPx;
    const wt = Math.exp(-(off * off) / (2 * sigma * sigma));
    weights[i + taps] = wt;
    wsum += wt;
  }
  for (let i = 0; i < weights.length; i += 1) weights[i] = weights[i]! / wsum;

  const tmp = new Float32Array(w * h * 4);
  const sData = src.data;
  // Horizontal pass
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    for (let x = 0; x < w; x += 1) {
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let aa = 0;
      for (let i = -taps; i <= taps; i += 1) {
        const sx = Math.max(0, Math.min(w - 1, Math.round(x + i * stepPx)));
        const idx = (rowOff + sx) * 4;
        const wt = weights[i + taps]!;
        ar += sData[idx]! * wt;
        ag += sData[idx + 1]! * wt;
        ab += sData[idx + 2]! * wt;
        aa += sData[idx + 3]! * wt;
      }
      const di = (rowOff + x) * 4;
      tmp[di] = ar;
      tmp[di + 1] = ag;
      tmp[di + 2] = ab;
      tmp[di + 3] = aa;
    }
  }

  const out = new Float32Array(w * h * 4);
  // Vertical pass
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let aa = 0;
      for (let i = -taps; i <= taps; i += 1) {
        const sy = Math.max(0, Math.min(h - 1, Math.round(y + i * stepPx)));
        const idx = (sy * w + x) * 4;
        const wt = weights[i + taps]!;
        ar += tmp[idx]! * wt;
        ag += tmp[idx + 1]! * wt;
        ab += tmp[idx + 2]! * wt;
        aa += tmp[idx + 3]! * wt;
      }
      const di = (y * w + x) * 4;
      out[di] = ar;
      out[di + 1] = ag;
      out[di + 2] = ab;
      out[di + 3] = aa;
    }
  }
  return { width: w, height: h, data: out };
}
