// Pure TypeScript CPU pixel kernels for all 37 builtin:fx-*, 16 LUT/looks,
// 21 builtin:tr-* transitions, 5 masks, layer styling, 12 blend modes, and mosaic.
// Matches GLSL ES 3.00 shaders in src/renderer/shaders/ 1:1.

import { FX_CATALOG, LUT_CATALOG } from '../core/catalogs';
import type {
  PlannedLayer,
  PlannedTransition,
  ResolvedClipMask,
  ResolvedLayerStyling,
  RgbaSurface,
} from '../core/contracts';
import type { ClipBlendMode, ClipEffect, CompositionMosaic } from '../core/types';
import {
  applyCubeLutPixel,
  applyFilmLookPixel,
  getCubeSync,
  isProceduralLookId,
} from './CubeLut';
import {
  clamp01,
  createFloatBuffer,
  fract,
  mix,
  sampleFloatGl,
  separableGaussianBlurFloat,
  smoothstep,
  type FloatBuffer,
} from './cpuKernelsHelper';
import { parseCssColorRgba } from './maskSvg';
import { fxUniforms } from './shaders/fx/index';
import { TRANSITION_SHADERS } from './shaders/transitions/index';

const ASCII_CHARS = [
  9367, 9389, 5101, 18575, 29874, 18855, 23530, 29847,
  31143, 23407, 29647, 27502, 31599, 29679, 27566, 31727,
];

const CLARITY_TAPS: ReadonlyArray<readonly [number, number]> = [
  [-0.326, -0.406], [-0.84, -0.074], [-0.696, 0.457],
  [-0.203, 0.621], [0.962, -0.195], [0.473, -0.48],
  [0.519, 0.767], [0.185, -0.893], [0.507, 0.064],
  [0.896, 0.412], [-0.322, -0.933], [-0.792, -0.598],
];

function wangHashU32(x: number): number {
  let v = x >>> 0;
  v = (v ^ 61 ^ (v >>> 16)) >>> 0;
  v = Math.imul(v, 9) >>> 0;
  v = (v ^ (v >>> 4)) >>> 0;
  v = Math.imul(v, 0x27d4eb2d) >>> 0;
  v = (v ^ (v >>> 15)) >>> 0;
  return v;
}

const clampRange = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

function hash21(px: number, py: number, seed = 0): number {
  const x = fract(px * 123.34);
  const y = fract(py * 456.21);
  const d = x * (x + 45.32 + seed) + y * (y + 45.32 + seed);
  return fract((x + d) * (y + d));
}

function valueNoise(px: number, py: number, seed = 0): number {
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash21(ix, iy, seed);
  const b = hash21(ix + 1, iy, seed);
  const c = hash21(ix, iy + 1, seed);
  const d = hash21(ix + 1, iy + 1, seed);
  return mix(mix(a, b, ux), mix(c, d, ux), uy);
}

function fbmShake(px: number, py: number): number {
  let v = 0;
  let a = 0.5;
  let x = px;
  let y = py;
  for (let i = 0; i < 4; i += 1) {
    v += a * valueNoise(x, y, 0);
    x *= 2;
    y *= 2;
    a *= 0.5;
  }
  return v;
}

function glRand(x: number, y: number): number {
  return fract(Math.sin(x * 12.9898 + y * 78.233) * 43758.5453);
}

function hash1(n: number): number {
  return fract(Math.sin(n) * 43758.5453123);
}

function gradNoise(px: number, py: number): number {
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);

  const gDot = (gx: number, gy: number, dx: number, dy: number): number => {
    const p1 = gx * 127.1 + gy * 311.7;
    const p2 = gx * 269.5 + gy * 183.3;
    const hx = -1 + 2 * fract(Math.sin(p1) * 43758.5453123);
    const hy = -1 + 2 * fract(Math.sin(p2) * 43758.5453123);
    return hx * dx + hy * dy;
  };
  const a = gDot(ix, iy, fx, fy);
  const b = gDot(ix + 1, iy, fx - 1, fy);
  const c = gDot(ix, iy + 1, fx, fy - 1);
  const d = gDot(ix + 1, iy + 1, fx - 1, fy - 1);
  return mix(mix(a, b, ux), mix(c, d, ux), uy);
}

function gradNoiseInk(px: number, py: number): number {
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);

  const gDot = (gx: number, gy: number, dx: number, dy: number): number => {
    const uxInt = ((gx | 0) + 4096) >>> 0;
    const uyInt = ((gy | 0) + 4096) >>> 0;
    const hxBits = wangHashU32((uxInt ^ Math.imul(uyInt, 0x9e3779b1) ^ 0x632be59b) >>> 0);
    const hyBits = wangHashU32((uxInt ^ Math.imul(uyInt, 0x85ebca6b) ^ 0x9e3779b1) >>> 0);
    const hx = -1 + 2 * ((hxBits & 0x00ffffff) / 16777216);
    const hy = -1 + 2 * ((hyBits & 0x00ffffff) / 16777216);
    return hx * dx + hy * dy;
  };
  const a = gDot(ix, iy, fx, fy);
  const b = gDot(ix + 1, iy, fx - 1, fy);
  const c = gDot(ix, iy + 1, fx, fy - 1);
  const d = gDot(ix + 1, iy + 1, fx - 1, fy - 1);
  return mix(mix(a, b, ux), mix(c, d, ux), uy);
}

function fbmGrad4(px: number, py: number): number {
  let val = 0;
  let amp = 0.55;
  let freq = 1;
  for (let i = 0; i < 4; i += 1) {
    val += amp * gradNoiseInk(px * freq, py * freq);
    amp *= 0.5;
    freq *= 2.05;
  }
  return val;
}

function sdRoundedBox(px: number, py: number, bx: number, by: number, r: number): number {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function numUniform(u: Record<string, number | number[]>, key: string, fallback = 0): number {
  const v = u[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function vec3Uniform(
  u: Record<string, number | number[]>,
  key: string,
  fallback: [number, number, number],
): [number, number, number] {
  const v = u[key];
  if (Array.isArray(v) && v.length >= 3) {
    return [v[0] ?? fallback[0], v[1] ?? fallback[1], v[2] ?? fallback[2]];
  }
  return fallback;
}

// ── 1. All 37 FX + 16 LUT/Look CPU Kernels ───────────────────────────────────

export function applyCpuFx(
  src: FloatBuffer,
  effects: readonly ClipEffect[],
  time: number,
): FloatBuffer {
  let cur = src;
  for (const fx of effects) {
    const lutEntry = LUT_CATALOG[fx.assetId];
    if (lutEntry) {
      const uniforms = fxUniforms(lutEntry, fx.overrides);
      const numParams: Record<string, number> = {};
      for (const p of lutEntry.props) {
        const val = uniforms[p.uniform ?? `u_${p.key}`];
        if (typeof val === 'number') numParams[p.key] = val;
      }
      if (lutEntry.cube) {
        const cube = getCubeSync(lutEntry.cube);
        if (!cube) continue;
        const intensity = numParams.intensity ?? 1;
        const out = createFloatBuffer(cur.width, cur.height);
        const s = cur.data;
        const d = out.data;
        for (let i = 0; i < s.length; i += 4) {
          const a = s[i + 3]!;
          if (a <= 0.001) continue;
          const [r, g, b] = applyCubeLutPixel(cube, s[i]! / a, s[i + 1]! / a, s[i + 2]! / a, intensity);
          d[i] = clamp01(r) * a;
          d[i + 1] = clamp01(g) * a;
          d[i + 2] = clamp01(b) * a;
          d[i + 3] = a;
        }
        cur = out;
        continue;
      }
      if (isProceduralLookId(fx.assetId)) {
        const out = createFloatBuffer(cur.width, cur.height);
        const w = cur.width;
        const h = cur.height;
        const s = cur.data;
        const d = out.data;
        for (let y = 0; y < h; y += 1) {
          const v = 1 - (y + 0.5) / h;
          for (let x = 0; x < w; x += 1) {
            const u = (x + 0.5) / w;
            const i = (y * w + x) * 4;
            const a = s[i + 3]!;
            if (a <= 0.001) continue;
            const [r, g, b] = applyFilmLookPixel(
              fx.assetId,
              s[i]! / a,
              s[i + 1]! / a,
              s[i + 2]! / a,
              u,
              v,
              time,
              numParams,
              x,
              y,
            );
            d[i] = clamp01(r) * a;
            d[i + 1] = clamp01(g) * a;
            d[i + 2] = clamp01(b) * a;
            d[i + 3] = a;
          }
        }
        cur = out;
        continue;
      }
    }

    const def = FX_CATALOG[fx.assetId];
    if (!def) continue;
    const u = fxUniforms(def, fx.overrides);
    cur = runSingleCpuFx(cur, fx.assetId, u, time);
  }
  return cur;
}

function runSingleCpuFx(
  src: FloatBuffer,
  assetId: string,
  uniforms: Record<string, number | number[]>,
  time: number,
): FloatBuffer {
  const w = src.width;
  const h = src.height;
  const s = src.data;
  const out = createFloatBuffer(w, h);
  const d = out.data;
  const tmp: [number, number, number, number] = [0, 0, 0, 0];

  if (assetId === 'builtin:fx-local-gaussian-blur') {
    const strength = numUniform(uniforms, 'u_strength', 70);
    const sigma = Math.max(1, Math.round(clampRange(strength, 1, 100) * 0.24));
    const blurred = separableGaussianBlurFloat(src, sigma * 2);
    const cx = numUniform(uniforms, 'u_center_x', 0.5) * w;
    const cy = numUniform(uniforms, 'u_center_y', 0.5) * h;
    const hw = numUniform(uniforms, 'u_width_ratio', 0.35) * w * 0.5;
    const hh = numUniform(uniforms, 'u_height_ratio', 0.35) * h * 0.5;
    const feather = numUniform(uniforms, 'u_feather', 0);
    const b = blurred.data;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const dx = Math.abs(x + 0.5 - cx) - hw;
        const dy = Math.abs(y + 0.5 - cy) - hh;
        const dist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
        const mask = feather > 0 ? 1 - smoothstep(-feather, 0, dist) : dist <= 0 ? 1 : 0;
        const i = (y * w + x) * 4;
        d[i] = mix(s[i]!, b[i]!, mask);
        d[i + 1] = mix(s[i + 1]!, b[i + 1]!, mask);
        d[i + 2] = mix(s[i + 2]!, b[i + 2]!, mask);
        d[i + 3] = mix(s[i + 3]!, b[i + 3]!, mask);
      }
    }
    return out;
  }

  if (assetId === 'builtin:fx-tilt-shift') {
    const focusY = numUniform(uniforms, 'u_focusY', 0.5);
    const focusW = numUniform(uniforms, 'u_focusWidth', 0.2);
    const tiltAngle = numUniform(uniforms, 'u_tiltAngle', 0);
    const blurStrength = numUniform(uniforms, 'u_blurStrength', 12);
    const blurSide = numUniform(uniforms, 'u_blurSide', 0);
    const saturation = numUniform(uniforms, 'u_saturation', 1.3);
    const vignette = numUniform(uniforms, 'u_vignette', 0.2);
    const aspect = w / Math.max(1, h);
    const blurred = separableGaussianBlurFloat(src, Math.max(1, blurStrength * 1.5));
    const b = blurred.data;
    const cs = Math.cos(tiltAngle);
    const sn = Math.sin(tiltAngle);
    for (let y = 0; y < h; y += 1) {
      const v = 1 - (y + 0.5) / h;
      const dy = v - focusY;
      for (let x = 0; x < w; x += 1) {
        const u = (x + 0.5) / w;
        const dx = (u - 0.5) * aspect;
        const signed = dy * cs - dx * sn;
        let active = Math.abs(signed);
        if (blurSide === 1) active = Math.max(0, signed);
        else if (blurSide === 2) active = Math.max(0, -signed);
        const blurT = clamp01(Math.max(0, active - focusW * 0.5) * 4);
        const i = (y * w + x) * 4;
        const a = mix(s[i + 3]!, b[i + 3]!, blurT);
        if (a <= 0.001) continue;
        let r = mix(s[i]!, b[i]!, blurT) / a;
        let g = mix(s[i + 1]!, b[i + 1]!, blurT) / a;
        let bl = mix(s[i + 2]!, b[i + 2]!, blurT) / a;
        const lum = r * 0.2126 + g * 0.7152 + bl * 0.0722;
        r = mix(lum, r, saturation);
        g = mix(lum, g, saturation);
        bl = mix(lum, bl, saturation);
        const vrf = Math.hypot(u - 0.5, v - 0.5);
        const vigFactor = mix(1, 0.1, vignette * smoothstep(0.2, 0.8, vrf));
        const outA = clamp01(a * vigFactor);
        d[i] = clamp01(r * vigFactor) * outA;
        d[i + 1] = clamp01(g * vigFactor) * outA;
        d[i + 2] = clamp01(bl * vigFactor) * outA;
        d[i + 3] = outA;
      }
    }
    return out;
  }

  if (assetId === 'builtin:fx-ascii-rain') {
    const gridSize = Math.max(4, numUniform(uniforms, 'u_gridSize', 8));
    const glow = numUniform(uniforms, 'u_glow', 1.5);
    const blurRadius = numUniform(uniforms, 'u_blurRadius', 2);
    const col = vec3Uniform(uniforms, 'u_color', [0, 0.75, 1]);
    const base = createFloatBuffer(w, h);
    const bd = base.data;
    for (let y = 0; y < h; y += 1) {
      const v = 1 - (y + 0.5) / h;
      const pyGl = v * h;
      for (let x = 0; x < w; x += 1) {
        const u = (x + 0.5) / w;
        const pxGl = u * w;
        const cidX = Math.floor(pxGl / gridSize);
        const cidY = Math.floor(pyGl / gridSize);
        const cuvX = fract(pxGl / gridSize);
        const cuvY = fract(pyGl / gridSize);
        const cu = ((cidX + 0.5) * gridSize) / w;
        const cv = ((cidY + 0.5) * gridSize) / h;
        sampleFloatGl(src, cu, cv, tmp);
        const lum = tmp[0] * 0.299 + tmp[1] * 0.587 + tmp[2] * 0.114;
        const hCell = wangHashU32(((cidX >>> 0) ^ Math.imul(cidY >>> 0, 0x9e3779b1) ^ 0x4b1d5a39) >>> 0);
        const rnd = (hCell & 0x00ffffff) / 16777216;
        const i = (y * w + x) * 4;
        if (lum < 0.05 + rnd * 0.08) continue;
        const mappedLum = clamp01(lum + rnd * 0.3 - 0.15);
        const charIdx = Math.min(15, Math.max(0, Math.floor(mappedLum * 15.99)));
        const lx = cuvX * 5 - 1;
        const ly = cuvY * 7 - 1;
        const gx = Math.floor(lx);
        const gy = Math.floor(ly);
        let charAlpha = 0;
        if (gx >= 0 && gx < 3 && gy >= 0 && gy < 5) {
          const bitIdx = gy * 3 + gx;
          const bitOn = (ASCII_CHARS[charIdx]! >> bitIdx) & 1;
          const box = smoothstep(
            0.65,
            0.2,
            Math.max(Math.abs(fract(lx) - 0.5), Math.abs(fract(ly) - 0.5)),
          );
          charAlpha = bitOn * box;
        }
        const cellGlow = smoothstep(0.8, 0, Math.hypot(cuvX - 0.5, cuvY - 0.5)) * lum * 0.4;
        const intensity = clamp01(charAlpha + cellGlow);
        const scale = intensity * (0.6 + lum * 1.2);
        bd[i] = clamp01(col[0] * scale);
        bd[i + 1] = clamp01(col[1] * scale);
        bd[i + 2] = clamp01(col[2] * scale);
        bd[i + 3] = intensity;
      }
    }
    const bloom = separableGaussianBlurFloat(base, Math.max(0.5, blurRadius * 2));
    const bl = bloom.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = clamp01(bd[i]! + bl[i]! * glow);
      d[i + 1] = clamp01(bd[i + 1]! + bl[i + 1]! * glow);
      d[i + 2] = clamp01(bd[i + 2]! + bl[i + 2]! * glow);
      d[i + 3] = clamp01(bd[i + 3]! + bl[i + 3]! * glow);
    }
    return out;
  }

  for (let y = 0; y < h; y += 1) {
    const v = 1 - (y + 0.5) / h;
    for (let x = 0; x < w; x += 1) {
      const u = (x + 0.5) / w;
      const i = (y * w + x) * 4;
      const r = s[i]!;
      const g = s[i + 1]!;
      const b = s[i + 2]!;
      const a = s[i + 3]!;

      switch (assetId) {
        case 'builtin:fx-invert': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const k = clamp01(numUniform(uniforms, 'u_intensity', 1));
          d[i] = clamp01(mix(sr, 1 - sr, k)) * a;
          d[i + 1] = clamp01(mix(sg, 1 - sg, k)) * a;
          d[i + 2] = clamp01(mix(sb, 1 - sb, k)) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-sepia': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const k = clamp01(numUniform(uniforms, 'u_intensity', 1));
          const ct = numUniform(uniforms, 'u_contrast', 1.1);
          const lum = (sr * 0.299 + sg * 0.587 + sb * 0.114 - 0.5) * ct + 0.5;
          d[i] = clamp01(mix(sr, clamp01(lum * 1.15 + 0.08), k)) * a;
          d[i + 1] = clamp01(mix(sg, clamp01(lum * 0.95 + 0.02), k)) * a;
          d[i + 2] = clamp01(mix(sb, clamp01(lum * 0.72), k)) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-posterize': {
          if (a <= 0.001) break;
          const lv = Math.max(2, numUniform(uniforms, 'u_levels', 5));
          const ct = numUniform(uniforms, 'u_contrast', 1.15);
          const q = (ch: number) =>
            clamp01(Math.floor(clamp01((ch / a - 0.5) * ct + 0.5) * (lv - 1) + 0.5) / (lv - 1)) * a;
          d[i] = q(r);
          d[i + 1] = q(g);
          d[i + 2] = q(b);
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-duotone': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const sh = vec3Uniform(uniforms, 'u_shadowColor', [0.08, 0.12, 0.35]);
          const hi = vec3Uniform(uniforms, 'u_highlightColor', [1, 0.72, 0.35]);
          const ct = numUniform(uniforms, 'u_contrast', 1.2);
          const k = clamp01(numUniform(uniforms, 'u_intensity', 1));
          const lum = clamp01((sr * 0.299 + sg * 0.587 + sb * 0.114 - 0.5) * ct + 0.5);
          d[i] = clamp01(mix(sr, mix(sh[0], hi[0], lum), k)) * a;
          d[i + 1] = clamp01(mix(sg, mix(sh[1], hi[1], lum), k)) * a;
          d[i + 2] = clamp01(mix(sb, mix(sh[2], hi[2], lum), k)) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-vignette': {
          const amt = numUniform(uniforms, 'u_amount', 0.55);
          const soft = Math.max(0.01, numUniform(uniforms, 'u_softness', 0.45));
          const rnd = numUniform(uniforms, 'u_roundness', 1);
          const ux = (u * 2 - 1) * mix(1, rnd, 0.5);
          const uy = v * 2 - 1;
          const edge = 1 - amt * 0.85;
          const vig = smoothstep(edge, edge - soft, Math.hypot(ux, uy));
          d[i] = r * vig;
          d[i + 1] = g * vig;
          d[i + 2] = b * vig;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-archival-vignette': {
          if (a <= 0.001) {
            d[i] = r;
            d[i + 1] = g;
            d[i + 2] = b;
            d[i + 3] = a;
            break;
          }
          const amt = numUniform(uniforms, 'u_amount', 0.52);
          const soft = Math.max(0.05, numUniform(uniforms, 'u_softness', 0.55));
          const rnd = numUniform(uniforms, 'u_roundness', 1.15);
          const tint = vec3Uniform(uniforms, 'u_tintColor', [0.18, 0.1, 0.05]);
          const ux = (u * 2 - 1) * mix(1, rnd, 0.5);
          const uy = v * 2 - 1;
          const edge = 1.15 - amt * 0.72;
          const mask = smoothstep(edge - soft, edge + soft * 0.55, Math.hypot(ux, uy)) * clamp01(amt);
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          d[i] = clamp01(mix(sr, sr * (0.25 + 0.45 * tint[0]), mask)) * a;
          d[i + 1] = clamp01(mix(sg, sg * (0.25 + 0.45 * tint[1]), mask)) * a;
          d[i + 2] = clamp01(mix(sb, sb * (0.25 + 0.45 * tint[2]), mask)) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-film-grain': {
          if (a <= 0.001) break;
          const amt = numUniform(uniforms, 'u_amount', 0.16);
          const sz = Math.floor(Math.max(1, numUniform(uniforms, 'u_size', 1.2)));
          const flick = clampRange(numUniform(uniforms, 'u_flicker', 0.06), 0, 0.5);
          const warmth = numUniform(uniforms, 'u_warmth', 0.08);
          const frameStep = Math.max(0, Math.floor(time * 24 + 1e-4)) >>> 0;
          const gx = (x / sz) >>> 0;
          const gy = (y / sz) >>> 0;
          const h = wangHashU32(
            (gx ^ Math.imul(gy, 0x9e3779b1) ^ Math.imul(frameStep, 0x85ebca6b)) >>> 0,
          );
          const n = (h & 0x00ffffff) / 16777216;
          const fhBits = wangHashU32((frameStep ^ 0x517cc1b7) >>> 0);
          const fh = (fhBits & 0x00ffffff) / 16777216 - 0.5;
          const gate = 1 + fh * flick * 0.35;
          const grain = (n - 0.5) * 2 * amt;
          d[i] = clampRange(r * gate + grain * (1 + warmth * 0.35) * a, 0, a);
          d[i + 1] = clampRange(g * gate + grain * (1 + warmth * 0.1) * a, 0, a);
          d[i + 2] = clampRange(b * gate + grain * (1 - warmth * 0.25) * a, 0, a);
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-halftone-print': {
          if (a <= 0.001) {
            d[i] = r;
            d[i + 1] = g;
            d[i + 2] = b;
            d[i + 3] = a;
            break;
          }
          const dotSize = Math.max(2, numUniform(uniforms, 'u_dotSize', 6));
          const rad = (numUniform(uniforms, 'u_angle', 45) * Math.PI) / 180;
          const k = clamp01(numUniform(uniforms, 'u_intensity', 0.45));
          const ct = numUniform(uniforms, 'u_contrast', 1.2);
          const ink = vec3Uniform(uniforms, 'u_inkColor', [0.1, 0.08, 0.07]);
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const lum = clamp01((sr * 0.299 + sg * 0.587 + sb * 0.114 - 0.5) * ct + 0.5);
          const px = u * w;
          const py = v * h;
          const rx = px * Math.cos(rad) - py * Math.sin(rad);
          const ry = px * Math.sin(rad) + py * Math.cos(rad);
          const cx = ((rx % dotSize) + dotSize) % dotSize - dotSize * 0.5;
          const cy = ((ry % dotSize) + dotSize) % dotSize - dotSize * 0.5;
          const radius = (1 - lum) * dotSize * 0.48;
          const dotMask = 1 - smoothstep(radius - 0.75, radius + 0.75, Math.hypot(cx, cy));
          const pr = mix(sr, sr * mix(1, ink[0], 0.85), dotMask);
          const pg = mix(sg, sg * mix(1, ink[1], 0.85), dotMask);
          const pb = mix(sb, sb * mix(1, ink[2], 0.85), dotMask);
          d[i] = clamp01(mix(sr, pr, k)) * a;
          d[i + 1] = clamp01(mix(sg, pg, k)) * a;
          d[i + 2] = clamp01(mix(sb, pb, k)) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-halftone': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const dotSize = Math.max(2, numUniform(uniforms, 'u_dotSize', 8));
          const ct = numUniform(uniforms, 'u_contrast', 1.3);
          const k = clamp01(numUniform(uniforms, 'u_intensity', 1));
          const lum = clamp01((sr * 0.299 + sg * 0.587 + sb * 0.114 - 0.5) * ct + 0.5);
          const px = u * w;
          const py = v * h;
          const cx = ((px % dotSize) + dotSize) % dotSize - dotSize * 0.5;
          const cy = ((py % dotSize) + dotSize) % dotSize - dotSize * 0.5;
          const radius = (1 - lum) * dotSize * 0.45;
          const dm = 1 - smoothstep(radius - 0.8, radius + 0.8, Math.hypot(cx, cy));
          const ht = mix(1, 0.05, dm);
          d[i] = clamp01(mix(sr, ht, k)) * a;
          d[i + 1] = clamp01(mix(sg, ht, k)) * a;
          d[i + 2] = clamp01(mix(sb, ht, k)) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-ink-roughen': {
          const amt = numUniform(uniforms, 'u_amount', 0.35);
          const sc = Math.max(2, numUniform(uniforms, 'u_scale', 18));
          const dry = numUniform(uniforms, 'u_dryInk', 0.18);
          const seed = numUniform(uniforms, 'u_seed', 7);
          const nx = valueNoise(u * sc, v * sc, seed) - 0.5;
          const ny = valueNoise(u * sc + 17.3, v * sc + 9.1, seed) - 0.5;
          sampleFloatGl(src, u + (nx * amt * 6) / w, v + (ny * amt * 6) / h, tmp);
          if (tmp[3] <= 0.001) break;
          const fiber = valueNoise(u * sc * 3.5 + seed, v * sc * 3.5 + seed * 0.7, seed);
          const inkBreak = smoothstep(0, 0.45, fiber + (1 - clamp01(dry)));
          const alpha = tmp[3] * mix(1, inkBreak, clampRange(dry, 0, 0.85) * 0.45);
          d[i] = (tmp[0] / tmp[3]) * alpha;
          d[i + 1] = (tmp[1] / tmp[3]) * alpha;
          d[i + 2] = (tmp[2] / tmp[3]) * alpha;
          d[i + 3] = alpha;
          break;
        }
        case 'builtin:fx-luma-key': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const k = numUniform(uniforms, 'u_intensity', 1);
          const thresh = numUniform(uniforms, 'u_threshold', 0.03);
          const soft = numUniform(uniforms, 'u_softness', 0.3);
          const gamma = numUniform(uniforms, 'u_gamma', 0.7);
          const maxC = Math.max(sr, sg, sb);
          const alpha = Math.pow(smoothstep(thresh, thresh + soft, maxC), gamma) * a;
          const edgeMask = 1 - smoothstep(0, 0.6, alpha);
          const denom = Math.max(maxC, 0.15);
          const corr = (c: number) => {
            const m = mix(c, (c / denom) * 0.5, edgeMask);
            return clamp01(1 - (1 - m) * (1 - m * 0.2 * k));
          };
          d[i] = corr(sr) * alpha;
          d[i + 1] = corr(sg) * alpha;
          d[i + 2] = corr(sb) * alpha;
          d[i + 3] = alpha;
          break;
        }
        case 'builtin:fx-chroma-key': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const kc = vec3Uniform(uniforms, 'u_keyColor', [0, 1, 0]);
          const sim = numUniform(uniforms, 'u_similarity', 0.18);
          const sm = numUniform(uniforms, 'u_smoothness', 0.08);
          const spill = numUniform(uniforms, 'u_spill', 0.5);
          const pCb = -0.168736 * sr - 0.331264 * sg + 0.5 * sb;
          const pCr = 0.5 * sr - 0.418688 * sg - 0.081312 * sb;
          const kCb = -0.168736 * kc[0] - 0.331264 * kc[1] + 0.5 * kc[2];
          const kCr = 0.5 * kc[0] - 0.418688 * kc[1] - 0.081312 * kc[2];
          const dist = Math.hypot(pCb - kCb, pCr - kCr);
          const alpha = smoothstep(sim, sim + sm, dist) * a;
          const spillAmt = (1 - smoothstep(sim, sim + sm * 3, dist)) * spill;
          const gray = sr * 0.299 + sg * 0.587 + sb * 0.114;
          d[i] = clamp01(mix(sr, gray, spillAmt)) * alpha;
          d[i + 1] = clamp01(mix(sg, gray, spillAmt)) * alpha;
          d[i + 2] = clamp01(mix(sb, gray, spillAmt)) * alpha;
          d[i + 3] = alpha;
          break;
        }
        case 'builtin:fx-color-wheels': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const lift = vec3Uniform(uniforms, 'u_liftColor', [0.5, 0.5, 0.5]);
          const gamma = vec3Uniform(uniforms, 'u_gammaColor', [0.5, 0.5, 0.5]);
          const gain = vec3Uniform(uniforms, 'u_gainColor', [0.5, 0.5, 0.5]);
          const k = clamp01(numUniform(uniforms, 'u_intensity', 1));
          const proc = (v0: number, cIdx: number) =>
            clamp01(
              mix(
                v0,
                Math.pow(
                  clamp01(v0 * (0.25 + gain[cIdx]! * 1.5) + (lift[cIdx]! - 0.5) * 0.5),
                  Math.pow(2, (0.5 - gamma[cIdx]!) * 2),
                ),
                k,
              ),
            ) * a;
          d[i] = proc(sr, 0);
          d[i + 1] = proc(sg, 1);
          d[i + 2] = proc(sb, 2);
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-levels': {
          if (a <= 0.001) break;
          const inB = numUniform(uniforms, 'u_inBlack', 0);
          const inW = numUniform(uniforms, 'u_inWhite', 1);
          const gam = 1 / Math.max(numUniform(uniforms, 'u_gamma', 1), 0.05);
          const outB = numUniform(uniforms, 'u_outBlack', 0);
          const outW = numUniform(uniforms, 'u_outWhite', 1);
          const span = Math.max(inW - inB, 1e-4);
          const lvl = (c: number) =>
            clamp01(outB + Math.pow(clamp01((c / a - inB) / span), gam) * (outW - outB)) * a;
          d[i] = lvl(r);
          d[i + 1] = lvl(g);
          d[i + 2] = lvl(b);
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-highlights-shadows': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const sh = numUniform(uniforms, 'u_shadows', 0);
          const hi = numUniform(uniforms, 'u_highlights', 0);
          const sRng = Math.max(0.05, numUniform(uniforms, 'u_shadowRange', 0.35));
          const hr = Math.max(0.05, numUniform(uniforms, 'u_highlightRange', 0.35));
          const luma = sr * 0.2126 + sg * 0.7152 + sb * 0.0722;
          const sMask = 1 - smoothstep(0, sRng, luma);
          const hMask = smoothstep(1 - hr, 1, luma);
          const adj = (c: number) =>
            clamp01((c + sh * sMask * 0.45 * (1 - c)) * (1 + hi * hMask * 0.6)) * a;
          d[i] = adj(sr);
          d[i + 1] = adj(sg);
          d[i + 2] = adj(sb);
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-clarity': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const amt = numUniform(uniforms, 'u_amount', 0.35);
          const rad = Math.max(1, numUniform(uniforms, 'u_radius', 24));
          const pxX = rad / w;
          const pxY = rad / h;
          const luma = sr * 0.2126 + sg * 0.7152 + sb * 0.0722;
          let mean = luma;
          for (const [tx, ty] of CLARITY_TAPS) {
            sampleFloatGl(src, u + tx * pxX, v + ty * pxY, tmp);
            const ta = tmp[3];
            if (ta > 0.001) {
              mean += (tmp[0] / ta) * 0.2126 + (tmp[1] / ta) * 0.7152 + (tmp[2] / ta) * 0.0722;
            }
          }
          mean /= 13;
          const midW = smoothstep(0, 0.25, luma) * (1 - smoothstep(0.75, 1, luma));
          const boosted = luma + (luma - mean) * amt * 1.6 * midW;
          const mul = luma > 1e-4 ? boosted / luma : 1;
          d[i] = clamp01(sr * mul) * a;
          d[i + 1] = clamp01(sg * mul) * a;
          d[i + 2] = clamp01(sb * mul) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-hsl-qualify': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const hCenter = numUniform(uniforms, 'u_hueCenter', 25);
          const hWidth = numUniform(uniforms, 'u_hueWidth', 25);
          const soft = Math.max(0.5, numUniform(uniforms, 'u_softness', 20));
          const hShift = numUniform(uniforms, 'u_hueShift', 0);
          const satMul = numUniform(uniforms, 'u_satMul', 1);
          const lumaMul = numUniform(uniforms, 'u_lumaMul', 1);
          const maxC = Math.max(sr, sg, sb);
          const minC = Math.min(sr, sg, sb);
          const dc = maxC - minC;
          let hh = 0;
          if (dc > 1e-6) {
            if (maxC === sr) hh = ((sg - sb) / dc + (sg < sb ? 6 : 0)) / 6;
            else if (maxC === sg) hh = ((sb - sr) / dc + 2) / 6;
            else hh = ((sr - sg) / dc + 4) / 6;
          }
          const ss = maxC > 1e-6 ? dc / maxC : 0;
          const vv = maxC;
          const hueDeg = hh * 360;
          let dist = Math.abs(hueDeg - hCenter);
          dist = Math.min(dist, 360 - dist);
          const mask = (1 - smoothstep(hWidth, hWidth + soft, dist)) * smoothstep(0.04, 0.18, ss);
          const nh = fract((hueDeg + hShift) / 360 + 1);
          const ns = clamp01(ss * satMul);
          const nv = clamp01(vv * lumaMul);
          const p6 = nh * 6;
          const f = p6 - Math.floor(p6);
          const p1 = nv * (1 - ns);
          const q1 = nv * (1 - ns * f);
          const t1 = nv * (1 - ns * (1 - f));
          let nr = nv;
          let ng = nv;
          let nb = nv;
          switch (Math.floor(p6) % 6) {
            case 0: nr = nv; ng = t1; nb = p1; break;
            case 1: nr = q1; ng = nv; nb = p1; break;
            case 2: nr = p1; ng = nv; nb = t1; break;
            case 3: nr = p1; ng = q1; nb = nv; break;
            case 4: nr = t1; ng = p1; nb = nv; break;
            case 5: nr = nv; ng = p1; nb = q1; break;
          }
          d[i] = clamp01(mix(sr, nr, mask)) * a;
          d[i + 1] = clamp01(mix(sg, ng, mask)) * a;
          d[i + 2] = clamp01(mix(sb, nb, mask)) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-pixelate': {
          const bSize = Math.max(1, numUniform(uniforms, 'u_blockSize', 12));
          const bx = w / bSize;
          const by = h / bSize;
          sampleFloatGl(src, (Math.floor(u * bx) + 0.5) / bx, (Math.floor(v * by) + 0.5) / by, tmp);
          d[i] = tmp[0]; d[i + 1] = tmp[1]; d[i + 2] = tmp[2]; d[i + 3] = tmp[3];
          break;
        }
        case 'builtin:fx-local-mosaic': {
          const cx = numUniform(uniforms, 'u_center_x', 0.5) * w;
          const cy = numUniform(uniforms, 'u_center_y', 0.3) * h;
          const hw = numUniform(uniforms, 'u_width_ratio', 0.2) * w * 0.5;
          const hh = numUniform(uniforms, 'u_height_ratio', 0.2) * h * 0.5;
          const bs = Math.max(1, numUniform(uniforms, 'u_block_size', 20));
          const feat = Math.max(0.01, numUniform(uniforms, 'u_feather', 4));
          const px = u * w;
          const py = v * h;
          const bu = ((Math.floor(px / bs) + 0.5) * bs) / w;
          const bv = ((Math.floor(py / bs) + 0.5) * bs) / h;
          sampleFloatGl(src, bu, bv, tmp);
          const dx = Math.abs(px - cx) - hw;
          const dy = Math.abs(py - cy) - hh;
          const dist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
          const mask = 1 - smoothstep(-feat, 0, dist);
          d[i] = mix(r, tmp[0], mask);
          d[i + 1] = mix(g, tmp[1], mask);
          d[i + 2] = mix(b, tmp[2], mask);
          d[i + 3] = mix(a, tmp[3], mask);
          break;
        }
        case 'builtin:fx-magnify': {
          const cx = numUniform(uniforms, 'u_center_x', 0.5) * w;
          const cy = numUniform(uniforms, 'u_center_y', 0.5) * h;
          const rad = numUniform(uniforms, 'u_radius', 0.15) * Math.min(w, h) * 0.5;
          const mag = numUniform(uniforms, 'u_magnification', 2);
          const bw = numUniform(uniforms, 'u_border_width', 4);
          const px = u * w;
          const py = v * h;
          const dist = Math.hypot(px - cx, py - cy);
          sampleFloatGl(src, (cx + (px - cx) / mag) / w, (cy + (py - cy) / mag) / h, tmp);
          const inner = 1 - smoothstep(rad - 1.5, rad + 1.5, dist);
          const outer = 1 - smoothstep(rad + bw - 1.5, rad + bw + 1.5, dist);
          const border = clamp01(outer - inner);
          d[i] = mix(mix(r, 1, border), tmp[0], inner);
          d[i + 1] = mix(mix(g, 1, border), tmp[1], inner);
          d[i + 2] = mix(mix(b, 1, border), tmp[2], inner);
          d[i + 3] = mix(mix(a, 1, border), tmp[3], inner);
          break;
        }
        case 'builtin:fx-rect-mask': {
          const cx = numUniform(uniforms, 'u_center_x', 0.5) * w;
          const cy = numUniform(uniforms, 'u_center_y', 0.5) * h;
          const bw = numUniform(uniforms, 'u_rect_width', 0.5) * w * 0.5;
          const bh = numUniform(uniforms, 'u_rect_height', 0.5) * h * 0.5;
          const cr = Math.min(numUniform(uniforms, 'u_corner_radius', 0), Math.min(bw, bh));
          const feat = Math.max(0.001, numUniform(uniforms, 'u_feather', 2));
          const inv = numUniform(uniforms, 'u_invert', 0);
          const dist = sdRoundedBox(u * w - cx, v * h - cy, bw, bh, cr);
          let mask = smoothstep(feat * 0.5, -feat * 0.5, dist);
          if (inv > 0.5) mask = 1 - mask;
          d[i] = r * mask; d[i + 1] = g * mask; d[i + 2] = b * mask; d[i + 3] = a * mask;
          break;
        }
        case 'builtin:fx-circle-mask': {
          const cx = numUniform(uniforms, 'u_center_x', 0.5) * w;
          const cy = numUniform(uniforms, 'u_center_y', 0.5) * h;
          const rad = numUniform(uniforms, 'u_radius', 0.3) * Math.min(w, h) * 0.5;
          const feat = Math.max(0.001, numUniform(uniforms, 'u_feather', 2));
          const inv = numUniform(uniforms, 'u_invert', 0);
          const dist = Math.hypot(u * w - cx, v * h - cy) - rad;
          let mask = smoothstep(feat * 0.5, -feat * 0.5, dist);
          if (inv > 0.5) mask = 1 - mask;
          d[i] = r * mask; d[i + 1] = g * mask; d[i + 2] = b * mask; d[i + 3] = a * mask;
          break;
        }
        case 'builtin:fx-rgb-split': {
          const amt = numUniform(uniforms, 'u_amount', 0.008);
          const ang = numUniform(uniforms, 'u_angle', 0);
          const dx = Math.cos(ang) * amt;
          const dy = Math.sin(ang) * amt;
          sampleFloatGl(src, u + dx, v + dy, tmp);
          const rr = tmp[0];
          sampleFloatGl(src, u - dx, v - dy, tmp);
          const bb = tmp[2];
          d[i] = rr; d[i + 1] = g; d[i + 2] = bb; d[i + 3] = a;
          break;
        }
        case 'builtin:fx-glitch': {
          const intensity = numUniform(uniforms, 'u_intensity', 0.7);
          const blockSize = Math.max(2, numUniform(uniforms, 'u_blockSize', 28));
          const t = Math.max(0, Math.floor(time * 12 + 1e-4)) >>> 0;
          const row = Math.max(0, Math.floor(v * blockSize)) >>> 0;
          const glitchHash = (salt: number) =>
            (wangHashU32((row ^ Math.imul(t, 0x9e3779b1) ^ (salt >>> 0)) >>> 0) & 0x00ffffff) /
            16777216;
          const slice = glitchHash(0x13579bdf);
          const shift = slice > 0.72 ? (glitchHash(0x2468ace0) - 0.5) * 2 * intensity * 0.12 : 0;
          const su = clamp01(u + shift);
          sampleFloatGl(src, su, v, tmp);
          let rr = tmp[0];
          let gg = tmp[1];
          let bb = tmp[2];
          const aa = tmp[3];
          if (glitchHash(0x369cf147) > 0.88) {
            sampleFloatGl(src, clamp01(su + intensity * 0.03), v, tmp);
            rr = tmp[0];
            sampleFloatGl(src, clamp01(su - intensity * 0.03), v, tmp);
            bb = tmp[2];
          }
          if (aa <= 0.001) break;
          if (slice > 0.94) {
            rr = (1 - clamp01(rr / aa)) * aa;
            gg = (1 - clamp01(gg / aa)) * aa;
            bb = (1 - clamp01(bb / aa)) * aa;
          }
          d[i] = rr; d[i + 1] = gg; d[i + 2] = bb; d[i + 3] = aa;
          break;
        }
        case 'builtin:fx-bloom': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const thresh = numUniform(uniforms, 'u_threshold', 0.55);
          const k = numUniform(uniforms, 'u_intensity', 0.85);
          const rad = numUniform(uniforms, 'u_radius', 2.5);
          let ar = 0;
          let ag = 0;
          let ab = 0;
          let wsum = 0;
          for (let oy = -2; oy <= 2; oy += 1) {
            for (let ox = -2; ox <= 2; ox += 1) {
              const wt = Math.exp(-0.5 * (ox * ox + oy * oy));
              sampleFloatGl(src, u + (ox * rad) / w, v + (oy * rad) / h, tmp);
              const ta = tmp[3];
              const tr = ta > 0.001 ? tmp[0] / ta : 0;
              const tg = ta > 0.001 ? tmp[1] / ta : 0;
              const tb = ta > 0.001 ? tmp[2] / ta : 0;
              const lum = tr * 0.299 + tg * 0.587 + tb * 0.114;
              const m = smoothstep(thresh, thresh + 0.2, lum) * wt;
              ar += tr * m;
              ag += tg * m;
              ab += tb * m;
              wsum += wt;
            }
          }
          const inv = 1 / Math.max(wsum, 0.001);
          d[i] = clamp01(sr + ar * inv * k) * a;
          d[i + 1] = clamp01(sg + ag * inv * k) * a;
          d[i + 2] = clamp01(sb + ab * inv * k) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-mirror': {
          const m = Math.floor(numUniform(uniforms, 'u_mode', 0) + 0.5);
          const axis = numUniform(uniforms, 'u_axis', 0.5);
          let su = u;
          let sv = v;
          if (m < 0.5) {
            if (su > axis) su = axis - (su - axis);
          } else if (m < 1.5) {
            if (su < axis) su = axis + (axis - su);
          } else if (m < 2.5) {
            if (sv > axis) sv = axis - (sv - axis);
          } else {
            if (sv < axis) sv = axis + (axis - sv);
          }
          sampleFloatGl(src, su, sv, tmp);
          d[i] = tmp[0]; d[i + 1] = tmp[1]; d[i + 2] = tmp[2]; d[i + 3] = tmp[3];
          break;
        }
        case 'builtin:fx-fisheye': {
          const st = numUniform(uniforms, 'u_strength', 0.55);
          const zm = Math.max(0.2, numUniform(uniforms, 'u_zoom', 1.05));
          const ux = u * 2 - 1;
          const uy = v * 2 - 1;
          const f = 1 + st * (ux * ux + uy * uy);
          const su = (ux * f) / zm * 0.5 + 0.5;
          const sv = (uy * f) / zm * 0.5 + 0.5;
          sampleFloatGl(src, su, sv, tmp, false);
          d[i] = tmp[0]; d[i + 1] = tmp[1]; d[i + 2] = tmp[2]; d[i + 3] = tmp[3];
          break;
        }
        case 'builtin:fx-kaleidoscope': {
          const seg = Math.max(2, numUniform(uniforms, 'u_segments', 6));
          const ang = numUniform(uniforms, 'u_angle', 0);
          const zm = Math.max(0.2, numUniform(uniforms, 'u_zoom', 1));
          const ux = u - 0.5;
          const uy = v - 0.5;
          const rad = Math.hypot(ux, uy) / zm;
          const slice = (Math.PI * 2) / seg;
          let theta = Math.atan2(uy, ux) + ang;
          theta = ((theta % slice) + slice) % slice;
          theta = Math.abs(theta - slice * 0.5);
          sampleFloatGl(src, Math.cos(theta) * rad + 0.5, Math.sin(theta) * rad + 0.5, tmp);
          d[i] = tmp[0]; d[i + 1] = tmp[1]; d[i + 2] = tmp[2]; d[i + 3] = tmp[3];
          break;
        }
        case 'builtin:fx-edge-glow': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const st = numUniform(uniforms, 'u_strength', 1.4);
          const ew = Math.max(0.5, numUniform(uniforms, 'u_width', 1));
          const th = numUniform(uniforms, 'u_threshold', 0.08);
          const col = vec3Uniform(uniforms, 'u_color', [0.4, 0.9, 1]);
          const lumOf = (su: number, sv: number) => {
            sampleFloatGl(src, su, sv, tmp);
            const ta = tmp[3];
            if (ta <= 0.001) return 0;
            return (tmp[0] / ta) * 0.299 + (tmp[1] / ta) * 0.587 + (tmp[2] / ta) * 0.114;
          };
          const lx = lumOf(u + ew / w, v) - lumOf(u - ew / w, v);
          const ly = lumOf(u, v + ew / h) - lumOf(u, v - ew / h);
          const e = smoothstep(th, th + 0.15, Math.hypot(lx, ly)) * st;
          d[i] = clamp01(sr + col[0] * e) * a;
          d[i + 1] = clamp01(sg + col[1] * e) * a;
          d[i + 2] = clamp01(sb + col[2] * e) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-soft-blur': {
          const amt = numUniform(uniforms, 'u_amount', 2.5);
          const px = amt / w;
          const py = amt / h;
          let ar = r * 0.2;
          let ag = g * 0.2;
          let ab = b * 0.2;
          let aa = a * 0.2;
          const addTap = (su: number, sv: number, wt: number) => {
            sampleFloatGl(src, su, sv, tmp);
            ar += tmp[0] * wt; ag += tmp[1] * wt; ab += tmp[2] * wt; aa += tmp[3] * wt;
          };
          addTap(u + px, v, 0.15);
          addTap(u - px, v, 0.15);
          addTap(u, v + py, 0.15);
          addTap(u, v - py, 0.15);
          addTap(u + px, v + py, 0.1);
          addTap(u - px, v - py, 0.1);
          d[i] = ar; d[i + 1] = ag; d[i + 2] = ab; d[i + 3] = aa;
          break;
        }
        case 'builtin:fx-light-leak': {
          if (a <= 0.001) break;
          const sr = r / a;
          const sg = g / a;
          const sb = b / a;
          const k = numUniform(uniforms, 'u_intensity', 0.55);
          const ang = numUniform(uniforms, 'u_angle', 0.7);
          const sp = Math.max(0.05, numUniform(uniforms, 'u_spread', 0.35));
          const tint = vec3Uniform(uniforms, 'u_tint', [1, 0.45, 0.2]);
          const px = (u - 0.5) * Math.cos(ang) + (v - 0.5) * Math.sin(ang);
          const pulse = 0.85 + 0.15 * Math.sin(time * 1.7);
          const band = Math.exp(-Math.pow(px / sp, 2)) * pulse * k;
          d[i] = clamp01(1 - (1 - sr) * (1 - tint[0] * band)) * a;
          d[i + 1] = clamp01(1 - (1 - sg) * (1 - tint[1] * band)) * a;
          d[i + 2] = clamp01(1 - (1 - sb) * (1 - tint[2] * band)) * a;
          d[i + 3] = a;
          break;
        }
        case 'builtin:fx-motion-blur': {
          const amt = numUniform(uniforms, 'u_amount', 2.5) * 8;
          const ang = numUniform(uniforms, 'u_angle', 0);
          const dx = (Math.cos(ang) / w) * amt;
          const dy = (Math.sin(ang) / h) * amt;
          let ar = 0;
          let ag = 0;
          let ab = 0;
          let aa = 0;
          for (let k = 0; k < 12; k += 1) {
            const t = (k / 11 - 0.5) * 2;
            sampleFloatGl(src, u + dx * t, v + dy * t, tmp);
            ar += tmp[0]; ag += tmp[1]; ab += tmp[2]; aa += tmp[3];
          }
          d[i] = ar / 12; d[i + 1] = ag / 12; d[i + 2] = ab / 12; d[i + 3] = aa / 12;
          break;
        }
        case 'builtin:fx-crt': {
          const scan = numUniform(uniforms, 'u_scanlineIntensity', 0.4);
          const curv = numUniform(uniforms, 'u_curvature', 0.15);
          const noiseAmt = numUniform(uniforms, 'u_noiseAmount', 0.05);
          const shift = numUniform(uniforms, 'u_rgbShift', 0.002);
          const bright = numUniform(uniforms, 'u_brightness', 1.1);
          const ux = u - 0.5;
          const uy = v - 0.5;
          const dist2 = ux * ux + uy * uy;
          const du = ux * (1 + curv * dist2) + 0.5;
          const dv = uy * (1 + curv * dist2) + 0.5;
          if (du < 0 || du > 1 || dv < 0 || dv > 1) break;
          const wobble = Math.sin(dv * 50 + time * 5) * 0.001;
          sampleFloatGl(src, du + wobble + shift, dv, tmp);
          const rr = tmp[0];
          sampleFloatGl(src, du + wobble, dv, tmp);
          const gg = tmp[1];
          const srcA = tmp[3];
          sampleFloatGl(src, du + wobble - shift, dv, tmp);
          const bb = tmp[2];
          const sl = (Math.sin(dv * 800) * 0.5 + 0.5) * scan;
          const nz = (glRand(du + fract(time), dv + fract(time)) - 0.5) * noiseAmt;
          const vf = smoothstep(0, 0.2, 1 - Math.hypot(u - 0.5, v - 0.5) * 1.2);
          const outA = srcA * vf;
          d[i] = clampRange((rr * bright - sl + nz) * vf, 0, outA);
          d[i + 1] = clampRange((gg * bright - sl + nz) * vf, 0, outA);
          d[i + 2] = clampRange((bb * bright - sl + nz) * vf, 0, outA);
          d[i + 3] = outA;
          break;
        }
        case 'builtin:fx-shake': {
          const st = numUniform(uniforms, 'u_strength', 1.2);
          const sp = numUniform(uniforms, 'u_speed', 1.8);
          const zm = numUniform(uniforms, 'u_zoom', 1.15);
          const rot = numUniform(uniforms, 'u_rotation', 0.9);
          const br = numUniform(uniforms, 'u_breathe', 0.7);
          const t = time * sp;
          const sx = (fbmShake(t, 0) - 0.5) * st * 0.05;
          const sy = (fbmShake(0, t) - 0.5) * st * 0.05;
          const ang = (fbmShake(t * 0.5, t * 0.5) - 0.5) * rot * 0.1;
          const z = zm * (1 + Math.sin(t * 0.5) * 0.02 * br);
          const cs = Math.cos(ang);
          const sn = Math.sin(ang);
          const px = u - 0.5;
          const py = v - 0.5;
          const su = (px * cs - py * sn) / z + 0.5 + sx;
          const sv = (px * sn + py * cs) / z + 0.5 + sy;
          sampleFloatGl(src, su, sv, tmp, false);
          d[i] = tmp[0]; d[i + 1] = tmp[1]; d[i + 2] = tmp[2]; d[i + 3] = tmp[3];
          break;
        }
        default: {
          d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = a;
        }
      }
    }
  }
  return out;
}

// ── 2. Filters, FlexCrop, borderRadius & imageStyling ────────────────────────

export function applyCpuFiltersAndStyling(src: FloatBuffer, layer: PlannedLayer): FloatBuffer {
  let work = src;
  if (layer.filters.blur > 0.25 && !layer.backgroundFill) {
    work = separableGaussianBlurFloat(work, layer.filters.blur);
  }
  const im = layer.imageStyling;
  const crop = layer.transform.crop;
  const hasCrop = Boolean(
    crop &&
      ((crop.left ?? 0) > 0 ||
        (crop.top ?? 0) > 0 ||
        (crop.right ?? 0) > 0 ||
        (crop.bottom ?? 0) > 0),
  );
  const bright = layer.backgroundFill ? 1 : layer.filters.brightness;
  const contrast = layer.filters.contrast;
  const sat = layer.backgroundFill ? 1 : layer.filters.saturate;
  const radius = layer.transform.borderRadius;
  const sideFade = im ? (im.singleSideFade > 0 ? im.singleSideFade : im.bottomFade) : 0;
  const edgeFade = im?.edgeFade ?? 0;
  const archival = Boolean(im?.archivalCard);

  if (
    Math.abs(bright - 1) <= 1e-4 &&
    Math.abs(contrast - 1) <= 1e-4 &&
    Math.abs(sat - 1) <= 1e-4 &&
    !hasCrop &&
    radius <= 0.25 &&
    sideFade <= 0 &&
    edgeFade <= 0 &&
    !archival
  ) {
    return work;
  }

  const w = work.width;
  const h = work.height;
  const out = createFloatBuffer(w, h);
  const d = out.data;
  const tmp: [number, number, number, number] = [0, 0, 0, 0];
  const tiltRad = ((im?.archivalTilt ?? 0) * Math.PI) / 180;
  const cs = Math.cos(-tiltRad);
  const sn = Math.sin(-tiltRad);
  const bwRatio = clamp01((im?.archivalBw ?? 0) / 100);
  const cLeft = crop?.left ?? 0;
  const cTop = crop?.top ?? 0;
  const cRight = 1 - (crop?.right ?? 0);
  const cBottom = 1 - (crop?.bottom ?? 0);
  const halfW = w * 0.5;
  const halfH = h * 0.5;
  const clampedR = Math.min(radius, Math.min(halfW, halfH));
  const fadeSideIdx =
    im?.fadeSide === 'top' ? 1 : im?.fadeSide === 'left' ? 2 : im?.fadeSide === 'right' ? 3 : 0;
  const borderMode =
    im?.archivalBorder === 'thin-paper' ? 1 : im?.archivalBorder === 'dark-line' ? 2 : 0;

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let tdU = (x + 0.5) / w;
      let tdV = (y + 0.5) / h;
      let borderAlpha = 0;
      let brR = 0;
      let brG = 0;
      let brB = 0;

      if (archival) {
        const px = (tdU - 0.5) * w;
        const py = (tdV - 0.5) * h;
        const rx = (px * cs - py * sn) / 0.92;
        const ry = (px * sn + py * cs) / 0.92;
        tdU = rx / w + 0.5;
        tdV = ry / h + 0.5;
        if (tdU < 0 || tdU > 1 || tdV < 0 || tdV > 1) continue;
        if (borderMode > 0) {
          const minEdge = Math.min(tdU * w, (1 - tdU) * w, tdV * h, (1 - tdV) * h);
          if (minEdge < 2) {
            if (borderMode === 1) {
              brR = 244 / 255; brG = 236 / 255; brB = 218 / 255; borderAlpha = 0.85;
            } else {
              brR = 28 / 255; brG = 24 / 255; brB = 22 / 255; borderAlpha = 0.65;
            }
          }
        }
      }

      if (tdU < cLeft || tdU > cRight || tdV < cTop || tdV > cBottom) continue;

      sampleFloatGl(work, tdU, 1 - tdV, tmp);
      let alpha = tmp[3];
      let r = alpha > 1e-4 ? tmp[0] / alpha : 0;
      let g = alpha > 1e-4 ? tmp[1] / alpha : 0;
      let b = alpha > 1e-4 ? tmp[2] / alpha : 0;

      r = (r * bright - 0.5) * contrast + 0.5;
      g = (g * bright - 0.5) * contrast + 0.5;
      b = (b * bright - 0.5) * contrast + 0.5;
      const lum = r * 0.2126 + g * 0.7152 + b * 0.0722;
      r = clamp01(mix(lum, r, sat));
      g = clamp01(mix(lum, g, sat));
      b = clamp01(mix(lum, b, sat));

      if (archival && bwRatio > 0) {
        const gg = r * 0.299 + g * 0.587 + b * 0.114;
        const ac = 1 + 0.22 * bwRatio;
        const bwr = clamp01((mix(r, gg, bwRatio) - 0.5) * ac + 0.5);
        const bwg = clamp01((mix(g, gg, bwRatio) - 0.5) * ac + 0.5);
        const bwb = clamp01((mix(b, gg, bwRatio) - 0.5) * ac + 0.5);
        const sepAmt = 0.08 * bwRatio;
        r = mix(bwr, clamp01(bwr * 0.393 + bwg * 0.769 + bwb * 0.189), sepAmt);
        g = mix(bwg, clamp01(bwr * 0.349 + bwg * 0.686 + bwb * 0.168), sepAmt);
        b = mix(bwb, clamp01(bwr * 0.272 + bwg * 0.534 + bwb * 0.131), sepAmt);
      }

      if (borderAlpha > 0) {
        r = mix(r, brR, borderAlpha);
        g = mix(g, brG, borderAlpha);
        b = mix(b, brB, borderAlpha);
        alpha = Math.max(alpha, borderAlpha);
      }

      if (radius > 0.25) {
        const dist = sdRoundedBox(tdU * w - halfW, tdV * h - halfH, halfW, halfH, clampedR);
        alpha *= smoothstep(0.75, -0.75, dist);
      }

      if (sideFade > 0) {
        const solidStop = Math.max(0, 1 - sideFade / 100);
        const coord =
          fadeSideIdx === 0 ? tdV : fadeSideIdx === 1 ? 1 - tdV : fadeSideIdx === 2 ? 1 - tdU : tdU;
        if (coord > solidStop) {
          alpha *= clamp01((1 - coord) / Math.max(1 - solidStop, 1e-4));
        }
      }

      if (edgeFade > 0) {
        const e = clampRange(edgeFade / 100, 0.001, 0.45);
        alpha *=
          Math.min(clamp01(tdU / e), clamp01((1 - tdU) / e)) *
          Math.min(clamp01(tdV / e), clamp01((1 - tdV) / e));
      }

      const i = (y * w + x) * 4;
      d[i] = r * alpha;
      d[i + 1] = g * alpha;
      d[i + 2] = b * alpha;
      d[i + 3] = alpha;
    }
  }
  return out;
}

// ── 3. All 5 Mask Types ──────────────────────────────────────────────────────

function sdPolygonPx(
  px: number,
  py: number,
  pts: ReadonlyArray<readonly [number, number]>,
  w: number,
  h: number,
  cornerRadiusPx: number,
): number {
  let d2 = 1e12;
  let inside = false;
  const n = Math.min(16, pts.length);
  for (let i = 0; i < n; i += 1) {
    const j = (i + 1) % n;
    const ax = pts[i]![0] * w;
    const ay = pts[i]![1] * h;
    const bx = pts[j]![0] * w;
    const by = pts[j]![1] * h;
    const pax = px - ax;
    const pay = py - ay;
    const bax = bx - ax;
    const bay = by - ay;
    const hVal = clamp01((pax * bax + pay * bay) / Math.max(bax * bax + bay * bay, 1e-6));
    const dx = pax - bax * hVal;
    const dy = pay - bay * hVal;
    const segD2 = dx * dx + dy * dy;
    if (segD2 < d2) d2 = segD2;
    if (ay > py !== by > py && px < ((bx - ax) * (py - ay)) / (by - ay || 1e-6) + ax) {
      inside = !inside;
    }
  }
  const dist = Math.sqrt(d2);
  return (inside ? -dist : dist) - cornerRadiusPx * 0.25;
}

export function applyCpuMask(
  src: FloatBuffer,
  mask: ResolvedClipMask,
  maskImage: RgbaSurface | null,
): FloatBuffer {
  const w = src.width;
  const h = src.height;
  const out = createFloatBuffer(w, h);
  const s = src.data;
  const d = out.data;

  const boxX = mask.x * w;
  const boxY = mask.y * h;
  const boxW = Math.max(1, mask.width * w);
  const boxH = Math.max(1, mask.height * h);
  const cx = boxX + boxW * 0.5;
  const cy = boxY + boxH * 0.5;
  const halfW = boxW * 0.5;
  const halfH = boxH * 0.5;
  const feat = Math.max(mask.featherPx, 1);
  const circleR = Math.max(0.5, Math.min(boxW, boxH) * 0.5);
  const clampedCorner = Math.min(mask.cornerRadiusPx, Math.min(halfW, halfH));
  const useAlpha = mask.maskChannel === 'alpha';

  for (let y = 0; y < h; y += 1) {
    const py = y + 0.5;
    const tdV = py / h;
    for (let x = 0; x < w; x += 1) {
      const px = x + 0.5;
      const tdU = px / w;
      let m = 1;

      if (mask.type === 'image') {
        const mu = (tdU - mask.x) / Math.max(mask.width, 1e-4);
        const mv = (tdV - mask.y) / Math.max(mask.height, 1e-4);
        if (mu < 0 || mu > 1 || mv < 0 || mv > 1 || !maskImage) {
          m = 0;
        } else {
          const mx = Math.min(maskImage.width - 1, Math.max(0, Math.floor(mu * maskImage.width)));
          const my = Math.min(maskImage.height - 1, Math.max(0, Math.floor(mv * maskImage.height)));
          const mi = (my * maskImage.width + mx) * 4;
          const mr = maskImage.data[mi]! / 255;
          const mg = maskImage.data[mi + 1]! / 255;
          const mb = maskImage.data[mi + 2]! / 255;
          const ma = maskImage.data[mi + 3]! / 255;
          m = useAlpha ? ma : (mr * 0.2126 + mg * 0.7152 + mb * 0.0722) * ma;
          if (mask.featherPx > 0.5) {
            const edge = Math.min(mu * boxW, (1 - mu) * boxW, mv * boxH, (1 - mv) * boxH);
            m *= smoothstep(0, mask.featherPx, edge);
          }
        }
      } else {
        let dist = 0;
        if (mask.type === 'rectangle') {
          dist = sdRoundedBox(px - cx, py - cy, halfW, halfH, clampedCorner);
        } else if (mask.type === 'circle') {
          dist = Math.hypot(px - cx, py - cy) - circleR;
        } else if (mask.type === 'polygon' && mask.points && mask.points.length >= 3) {
          dist = sdPolygonPx(px, py, mask.points, w, h, mask.cornerRadiusPx);
        } else {
          const qx = (px - cx) / Math.max(halfW, 0.5);
          const qy = (py - cy) / Math.max(halfH, 0.5);
          const k0 = Math.hypot(qx, qy);
          const k1 = Math.hypot(qx / Math.max(halfW, 0.5), qy / Math.max(halfH, 0.5));
          dist = (k0 * (k0 - 1)) / Math.max(k1, 1e-5);
        }
        m = smoothstep(feat * 0.5, -feat * 0.5, dist);
      }

      if (mask.invert) m = 1 - m;
      const i = (y * w + x) * 4;
      d[i] = s[i]! * m;
      d[i + 1] = s[i + 1]! * m;
      d[i + 2] = s[i + 2]! * m;
      d[i + 3] = s[i + 3]! * m;
    }
  }
  return out;
}

// ── 4. Layer Styling (Outline + Shadow) ──────────────────────────────────────

export function applyCpuLayerStyling(
  src: FloatBuffer,
  styling: ResolvedLayerStyling,
): FloatBuffer {
  if (!styling.shadow.enabled && !styling.outline.enabled) return src;
  const w = src.width;
  const h = src.height;
  const s = src.data;
  const out = createFloatBuffer(w, h);
  const d = out.data;

  const sCol = parseCssColorRgba(styling.shadow.color, styling.shadow.opacity);
  const oCol = parseCssColorRgba(styling.outline.color, styling.outline.opacity);
  const torn = styling.outline.style === 'torn-paper';
  const ow = Math.max(1, styling.outline.width);
  const sBlur = Math.max(0, Math.min(64, styling.shadow.blur));
  const ox = styling.shadow.offsetX;
  const oy = styling.shadow.offsetY;

  for (let y = 0; y < h; y += 1) {
    const v = 1 - (y + 0.5) / h;
    for (let x = 0; x < w; x += 1) {
      const u = (x + 0.5) / w;
      let underR = 0;
      let underG = 0;
      let underB = 0;
      let underA = 0;

      if (styling.shadow.enabled && sCol[3] > 0.001) {
        const sxBase = x - ox;
        const syBase = y - oy;
        let sAlpha = 0;
        if (sBlur <= 0.5) {
          const ix = Math.round(sxBase);
          const iy = Math.round(syBase);
          if (ix >= 0 && ix < w && iy >= 0 && iy < h) {
            sAlpha = s[(iy * w + ix) * 4 + 3]!;
          }
        } else {
          let wsum = 0;
          const denom = Math.max(2 * (sBlur * 0.45) * (sBlur * 0.45), 1);
          for (let k = 0; k < 16; k += 1) {
            const rad = (Math.sqrt(k + 0.5) / 4) * sBlur;
            const theta = k * 2.39996323;
            const sx = Math.round(sxBase + Math.cos(theta) * rad);
            const sy = Math.round(syBase + Math.sin(theta) * rad);
            const wt = Math.exp(-(rad * rad) / denom);
            const a = sx >= 0 && sx < w && sy >= 0 && sy < h ? s[(sy * w + sx) * 4 + 3]! : 0;
            sAlpha += a * wt;
            wsum += wt;
          }
          sAlpha /= Math.max(wsum, 1e-4);
        }
        underA = clamp01(sAlpha * sCol[3]);
        underR = sCol[0] * underA;
        underG = sCol[1] * underA;
        underB = sCol[2] * underA;
      }

      if (styling.outline.enabled && oCol[3] > 0.001) {
        let baseX = x;
        let baseY = y;
        if (torn) {
          const nux = u * w * 0.035;
          const nuy = v * h * 0.035;
          const scale = Math.max(4, ow * 0.65);
          baseX += (valueNoise(nux, nuy) - 0.5) * scale;
          baseY -= (valueNoise(nux + 17.3, nuy + 9.1) - 0.5) * scale;
        }
        let maxA = 0;
        const bx = Math.round(baseX);
        const by = Math.round(baseY);
        if (bx >= 0 && bx < w && by >= 0 && by < h) {
          maxA = s[(by * w + bx) * 4 + 3]!;
        }
        for (let k = 0; k < 16; k += 1) {
          const ang = (k * Math.PI * 2) / 16;
          const oxk = Math.round(baseX + Math.cos(ang) * ow);
          const oyk = Math.round(baseY + Math.sin(ang) * ow);
          if (oxk >= 0 && oxk < w && oyk >= 0 && oyk < h) {
            const a = s[(oyk * w + oxk) * 4 + 3]!;
            if (a > maxA) maxA = a;
          }
        }
        const oa = clamp01(maxA * oCol[3]);
        underR = oCol[0] * oa + underR * (1 - oa);
        underG = oCol[1] * oa + underG * (1 - oa);
        underB = oCol[2] * oa + underB * (1 - oa);
        underA = oa + underA * (1 - oa);
      }

      const i = (y * w + x) * 4;
      const sa = s[i + 3]!;
      d[i] = s[i]! + underR * (1 - sa);
      d[i + 1] = s[i + 1]! + underG * (1 - sa);
      d[i + 2] = s[i + 2]! + underB * (1 - sa);
      d[i + 3] = sa + underA * (1 - sa);
    }
  }
  return out;
}

// ── 5. All 21 Transitions CPU Kernels ────────────────────────────────────────

export function applyCpuTransition(
  outBuf: FloatBuffer,
  inBuf: FloatBuffer,
  tr: PlannedTransition,
  fps: number,
  frame: number,
): FloatBuffer {
  const w = outBuf.width;
  const h = outBuf.height;
  const result = createFloatBuffer(w, h);
  const d = result.data;
  const p = clamp01(tr.progress);
  const aspect = w / Math.max(1, h);
  const time = frame / Math.max(1, fps);
  const dir = tr.direction ?? 'left';

  const entry =
    tr.type !== 'custom-shader' && tr.type !== 'audio-cross-fade'
      ? TRANSITION_SHADERS[tr.type]
      : undefined;
  const uniforms = entry
    ? entry.uniforms({
        time,
        aspect,
        direction: dir,
        width: w,
        height: h,
        originX: tr.originX,
        originY: tr.originY,
        lineColor: tr.lineColor,
        lineWidthPx: tr.lineWidthPx,
      })
    : {};

  const tmpOut: [number, number, number, number] = [0, 0, 0, 0];
  const tmpIn: [number, number, number, number] = [0, 0, 0, 0];

  for (let y = 0; y < h; y += 1) {
    const v = 1 - (y + 0.5) / h;
    for (let x = 0; x < w; x += 1) {
      const u = (x + 0.5) / w;
      const i = (y * w + x) * 4;
      sampleFloatGl(outBuf, u, v, tmpOut);
      sampleFloatGl(inBuf, u, v, tmpIn);

      switch (tr.type) {
        case 'dip-to-black': {
          const halfD = numUniform(uniforms, 'u_blackDuration', 0.2) * 0.5;
          const outA = 1 - smoothstep(0, clampRange(0.5 - halfD, 0.01, 0.49), p);
          const inA = smoothstep(clampRange(0.5 + halfD, 0.51, 0.99), 1, p);
          d[i] = tmpOut[0] * outA + tmpIn[0] * inA;
          d[i + 1] = tmpOut[1] * outA + tmpIn[1] * inA;
          d[i + 2] = tmpOut[2] * outA + tmpIn[2] * inA;
          d[i + 3] = mix(tmpOut[3], tmpIn[3], p);
          break;
        }
        case 'dip-to-color': {
          const fill = vec3Uniform(uniforms, 'u_color', [0.95, 0.38, 0.14]);
          const hold = clampRange(numUniform(uniforms, 'u_hold', 0.12), 0, 0.5) * 0.5;
          const outA = 1 - smoothstep(0, clampRange(0.5 - hold, 0.05, 0.49), p);
          const inA = smoothstep(clampRange(0.5 + hold, 0.51, 0.95), 1, p);
          const cA = Math.max(0, 1 - outA - inA);
          d[i] = clamp01(tmpOut[0] * outA + tmpIn[0] * inA + fill[0] * cA);
          d[i + 1] = clamp01(tmpOut[1] * outA + tmpIn[1] * inA + fill[1] * cA);
          d[i + 2] = clamp01(tmpOut[2] * outA + tmpIn[2] * inA + fill[2] * cA);
          d[i + 3] = mix(tmpOut[3], tmpIn[3], p);
          break;
        }
        case 'flash': {
          const fc = vec3Uniform(uniforms, 'u_flashColor', [1, 1, 1]);
          const hh = numUniform(uniforms, 'u_flashHold', 0.1) * 0.5;
          const ov = numUniform(uniforms, 'u_overexposure', 2);
          const fa = smoothstep(0, 1, Math.min(smoothstep(0, 0.5 - hh, p), 1 - smoothstep(0.5 + hh, 1, p)));
          const base = p >= 0.5 ? tmpIn : tmpOut;
          d[i] = clamp01(mix(base[0] * (1 + fa * ov), fc[0], fa));
          d[i + 1] = clamp01(mix(base[1] * (1 + fa * ov), fc[1], fa));
          d[i + 2] = clamp01(mix(base[2] * (1 + fa * ov), fc[2], fa));
          d[i + 3] = base[3];
          break;
        }
        case 'luma-blend': {
          const sp = smoothstep(0, 1, p);
          const k = numUniform(uniforms, 'u_intensity', 2);
          const addAmt = numUniform(uniforms, 'u_additiveAmount', 0.5);
          const th = numUniform(uniforms, 'u_threshold', 0.3);
          const lo = tmpOut[0] * 0.2126 + tmpOut[1] * 0.7152 + tmpOut[2] * 0.0722;
          const li = tmpIn[0] * 0.2126 + tmpIn[1] * 0.7152 + tmpIn[2] * 0.0722;
          const curve = Math.sin(sp * Math.PI);
          const bo = 1 + smoothstep(th, 1, lo) * k * curve;
          const bi = 1 + smoothstep(th, 1, li) * k * curve;
          for (let c = 0; c < 3; c += 1) {
            const mo = tmpOut[c]! * (1 - sp) * bo;
            const mi = tmpIn[c]! * sp * bi;
            const scr = 1 - (1 - clamp01(mo)) * (1 - clamp01(mi));
            d[i + c] = mix(scr, clamp01(mo + mi), addAmt);
          }
          d[i + 3] = clamp01(tmpOut[3] * (1 - sp) + tmpIn[3] * sp);
          break;
        }
        case 'circle-wipe': {
          const feat = Math.max(0.001, numUniform(uniforms, 'u_feather', 0.04));
          const rad = Math.hypot((u - 0.5) * aspect, v - 0.5);
          const maxR = Math.hypot(aspect * 0.72, 0.72);
          const m = smoothstep(p * maxR - feat, p * maxR + feat, rad);
          for (let c = 0; c < 4; c += 1) d[i + c] = mix(tmpIn[c]!, tmpOut[c]!, m);
          break;
        }
        case 'blinds-reveal': {
          const ax = Array.isArray(uniforms.u_axis) ? uniforms.u_axis : [1, 0];
          const pos = u * ax[0]! + v * ax[1]!;
          const dist = Math.abs(fract(pos * 10) - 0.5) * 2;
          const sp = p * p * (3 - 2 * p);
          const rev = p <= 0 ? 0 : p >= 1 ? 1 : 1 - smoothstep(sp - 0.025, sp + 0.025, dist);
          for (let c = 0; c < 4; c += 1) d[i + c] = mix(tmpOut[c]!, tmpIn[c]!, rev);
          break;
        }
        case 'mosaic-reveal': {
          const cx = Math.floor(u * 12 * Math.max(aspect, 0.1));
          const cy = Math.floor(v * 12);
          const seed = fract(Math.sin(cx * 127.1 + cy * 311.7) * 43758.5453);
          const th = 0.04 + seed * 0.84;
          const rev = p <= 0 ? 0 : p >= 1 ? 1 : smoothstep(th, th + 0.12, p);
          for (let c = 0; c < 4; c += 1) d[i + c] = mix(tmpOut[c]!, tmpIn[c]!, rev);
          break;
        }
        case 'split-slide': {
          const ax = Array.isArray(uniforms.u_axis) ? uniforms.u_axis : [1, 0];
          const sp = p * p * (3 - 2 * p);
          const pos = u * ax[0]! + v * ax[1]!;
          const side = pos < 0.5 ? 1 : -1;
          const shifted = pos + side * sp * 0.5;
          const rem = pos < 0.5 ? shifted < 0.5 : shifted >= 0.5;
          if (rem) {
            sampleFloatGl(outBuf, u + ax[0]! * side * sp * 0.5, v + ax[1]! * side * sp * 0.5, tmpOut);
            for (let c = 0; c < 4; c += 1) d[i + c] = tmpOut[c]!;
          } else {
            for (let c = 0; c < 4; c += 1) d[i + c] = tmpIn[c]!;
          }
          break;
        }
        case 'soft-wipe': {
          const feat = Math.max(0.001, numUniform(uniforms, 'u_feather', 0.4));
          const par = numUniform(uniforms, 'u_parallax', 0.05);
          const e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
          const wp = e * (1 + feat) - feat;
          const mixVal = smoothstep(wp, wp + feat, u);
          sampleFloatGl(outBuf, u - e * par, v, tmpOut);
          sampleFloatGl(inBuf, u + (1 - e) * par, v, tmpIn);
          const shadow = 1 - Math.sin(mixVal * Math.PI) * 0.15;
          for (let c = 0; c < 3; c += 1) d[i + c] = mix(tmpIn[c]!, tmpOut[c]!, mixVal) * shadow;
          d[i + 3] = mix(tmpIn[3], tmpOut[3], mixVal);
          break;
        }
        case 'archival-line-wipe':
        case 'clean-line-wipe': {
          const uDir = Array.isArray(uniforms.u_dir) ? uniforms.u_dir : [1, 0];
          const lCol = vec3Uniform(
            uniforms,
            'u_lineColor',
            tr.type === 'archival-line-wipe' ? [0.651, 0.129, 0.129] : [1, 1, 1],
          );
          const lw = Math.max(
            0.0006,
            numUniform(uniforms, tr.type === 'archival-line-wipe' ? 'u_lineWidthUv' : 'u_lineWidth', 0.002),
          );
          const ep = p * p * p * (10 - p * (15 - 6 * p));
          const coord =
            Math.abs(uDir[0]!) >= Math.abs(uDir[1]!)
              ? uDir[0]! >= 0 ? u : 1 - u
              : uDir[1]! >= 0 ? v : 1 - v;
          const pos = ep * (1 + lw * 2) - lw;
          const edge =
            tr.type === 'archival-line-wipe'
              ? smoothstep(pos + 0.0008, pos - 0.0008, coord)
              : coord < pos ? 1 : 0;
          const dist = Math.abs(coord - pos);
          const lineA =
            tr.type === 'archival-line-wipe'
              ? smoothstep(lw * 0.75, lw * 0.25, dist) * smoothstep(0, 0.05, p) * smoothstep(1, 0.95, p)
              : smoothstep(lw, lw * 0.3, dist);
          for (let c = 0; c < 3; c += 1) {
            d[i + c] = mix(mix(tmpOut[c]!, tmpIn[c]!, edge), lCol[c]!, lineA);
          }
          d[i + 3] = mix(tmpOut[3], tmpIn[3], edge);
          break;
        }
        case 'ink-bleed': {
          const org = Array.isArray(uniforms.u_origin) ? uniforms.u_origin : [0.5, 0.5];
          const rough = numUniform(uniforms, 'u_roughness', 0.55);
          const dx = (u - org[0]!) * aspect;
          const dy = v - org[1]!;
          const dist = Math.hypot(dx, dy);
          const cDist = (cx: number, cy: number) => Math.hypot((cx - org[0]!) * aspect, cy - org[1]!);
          const maxD = Math.max(cDist(0, 0), cDist(1, 0), cDist(0, 1), cDist(1, 1));
          const organic = (fbmGrad4(dx * 3.4, dy * 3.4) + fbmGrad4(dx * 13.5, dy * 13.5) * 0.28) * rough;
          const pr = smoothstep(0, 1, p);
          const rad = mix(-0.35 * rough, maxD + 0.45 * rough, pr);
          const shape = dist - organic;
          const mask = smoothstep(rad + 0.035, rad - 0.035, shape);
          const edgeBand = smoothstep(0.07, 0, Math.abs(shape - rad)) * 0.42 * smoothstep(0, 0.08, p) * smoothstep(1, 0.9, p);
          const tint = [0.05, 0.04, 0.035];
          for (let c = 0; c < 3; c += 1) {
            const m = mix(tmpOut[c]!, tmpIn[c]!, mask);
            d[i + c] = mix(m, m * 0.48 + tint[c]!, edgeBand);
          }
          d[i + 3] = mix(tmpOut[3], tmpIn[3], mask);
          break;
        }
        case 'organic-dissolve': {
          const glowCol = vec3Uniform(uniforms, 'u_glowColor', [1, 0.55, 0.18]);
          const glowW = numUniform(uniforms, 'u_glowWidth', 0.05);
          const depth = numUniform(uniforms, 'u_depth', 1.8);
          const px = (u * 2 - 1) * aspect;
          const py = v * 2 - 1;
          const n = gradNoise(px * 0.8 + time * 0.003, py * 0.8 + time * 0.003) +
            0.5 * gradNoise(px * 1.6 + time * 0.003, py * 1.6 + time * 0.003);
          const shape = Math.hypot(px, py) - n * depth;
          const T = mix(-depth * 0.5, Math.hypot(aspect, 1) + depth * 0.8, smoothstep(0, 1, p));
          const inside = smoothstep(T + 0.02, T - 0.02, shape);
          const glow = Math.pow(smoothstep(glowW, 0, Math.abs(shape - T)), 1.6);
          const burn = shape > T ? smoothstep(glowW * 4, 0, shape - T) * 0.4 : 0;
          for (let c = 0; c < 3; c += 1) {
            const bc = mix(tmpOut[c]!, tmpIn[c]!, inside) * (1 - burn);
            d[i + c] = clamp01(bc + glowCol[c]! * glow * 2.5);
          }
          d[i + 3] = mix(tmpOut[3], tmpIn[3], inside);
          break;
        }
        case 'whip-pan': {
          const uDir = Array.isArray(uniforms.u_dir) ? uniforms.u_dir : [1, 0];
          const bStr = numUniform(uniforms, 'u_blurStrength', 0.15);
          const bnc = numUniform(uniforms, 'u_bounceback', 0.1);
          const easeWhip = (t: number) => {
            if (t < 0.5) return 4 * t * t * t;
            const f = (t - 1) * 2;
            const b = bnc * 5;
            return 1 + 0.5 * (f * f * ((b + 1) * f + b));
          };
          const off = easeWhip(p);
          const vel = (easeWhip(clamp01(p + 0.01)) - easeWhip(clamp01(p - 0.01))) / 0.02;
          const bLen = vel * bStr;
          const SAMPLES = 16;
          let ar = 0; let ag = 0; let ab = 0; let aa = 0;
          for (let k = 0; k < SAMPLES; k += 1) {
            const sOff = off + bLen * ((k + 0.5) / SAMPLES - 0.5);
            const tu = u + uDir[0]! * sOff;
            const tv = v + uDir[1]! * sOff;
            sampleFloatGl(outBuf, tu, tv, tmpOut);
            sampleFloatGl(inBuf, tu - uDir[0]!, tv - uDir[1]!, tmpIn);
            let mask = 0;
            if (uDir[0]! > 0.5) mask = smoothstep(0.99, 1.01, tu);
            else if (uDir[0]! < -0.5) mask = smoothstep(0.01, -0.01, tu);
            else if (uDir[1]! > 0.5) mask = smoothstep(0.99, 1.01, tv);
            else if (uDir[1]! < -0.5) mask = smoothstep(0.01, -0.01, tv);
            ar += mix(tmpOut[0], tmpIn[0], mask);
            ag += mix(tmpOut[1], tmpIn[1], mask);
            ab += mix(tmpOut[2], tmpIn[2], mask);
            aa += mix(tmpOut[3], tmpIn[3], mask);
          }
          d[i] = ar / SAMPLES; d[i + 1] = ag / SAMPLES; d[i + 2] = ab / SAMPLES; d[i + 3] = aa / SAMPLES;
          break;
        }
        case 'radial-blur': {
          const sp = smoothstep(0, 1, p);
          const blur = numUniform(uniforms, 'u_blurStrength', 0.22) * Math.sin(sp * Math.PI);
          const outU = 0.5 + (u - 0.5) * (1 + sp * 0.35);
          const outV = 0.5 + (v - 0.5) * (1 + sp * 0.35);
          const inU = 0.5 + (u - 0.5) * (1 + (1 - sp) * 0.35);
          const inV = 0.5 + (v - 0.5) * (1 + (1 - sp) * 0.35);
          let ar = 0; let ag = 0; let ab = 0; let aa = 0;
          for (let k = 0; k < 8; k += 1) {
            const t = k / 7;
            sampleFloatGl(outBuf, 0.5 + (outU - 0.5) * (1 - blur * t), 0.5 + (outV - 0.5) * (1 - blur * t), tmpOut);
            sampleFloatGl(inBuf, 0.5 + (inU - 0.5) * (1 - blur * t), 0.5 + (inV - 0.5) * (1 - blur * t), tmpIn);
            ar += mix(tmpOut[0], tmpIn[0], sp);
            ag += mix(tmpOut[1], tmpIn[1], sp);
            ab += mix(tmpOut[2], tmpIn[2], sp);
            aa += mix(tmpOut[3], tmpIn[3], sp);
          }
          d[i] = ar / 8; d[i + 1] = ag / 8; d[i + 2] = ab / 8; d[i + 3] = aa / 8;
          break;
        }
        case 'impact-shake': {
          const inten = Math.pow(1 - Math.abs(p - 0.5) * 2, 3);
          const scale = 1 + 0.08 * inten;
          const t = p * 80;
          const n1 = mix(hash1(Math.floor(t)), hash1(Math.floor(t) + 1), fract(t)) * 2 - 1;
          const n2 = mix(hash1(Math.floor(t + 42)), hash1(Math.floor(t + 42) + 1), fract(t)) * 2 - 1;
          const su = (u - 0.5) / scale + 0.5 + n1 * 0.03 * inten;
          const sv = (v - 0.5) / scale + 0.5 + n2 * 0.03 * inten;
          const srcBuf = p >= 0.5 ? inBuf : outBuf;
          sampleFloatGl(srcBuf, su, sv, tmpOut);
          const flash = Math.pow(inten, 8) * 0.4;
          d[i] = clamp01(tmpOut[0] + flash);
          d[i + 1] = clamp01(tmpOut[1] + flash);
          d[i + 2] = clamp01(tmpOut[2] + flash);
          d[i + 3] = tmpOut[3];
          break;
        }
        case 'anticipation-zoom': {
          const windup = p < 0.3 ? Math.sin((p * Math.PI) / 0.3) : 0;
          const punch = p >= 0.3 ? Math.pow((p - 0.3) / 0.7, 3) : 0;
          const scaleOut = 1 - windup * 0.15 + punch * 6;
          const scaleIn = mix(0.8, 1, 1 - Math.pow(1 - p, 4));
          const outA = 1 - smoothstep(0.4, 0.85, p);
          sampleFloatGl(outBuf, (u - 0.5) / scaleOut + 0.5, (v - 0.5) / scaleOut + 0.5, tmpOut);
          sampleFloatGl(inBuf, (u - 0.5) / scaleIn + 0.5, (v - 0.5) / scaleIn + 0.5, tmpIn);
          for (let c = 0; c < 4; c += 1) d[i + c] = mix(tmpIn[c]!, tmpOut[c]!, outA);
          break;
        }
        case 'glitch-cut': {
          const chaos = 1 - Math.abs(p * 2 - 1);
          const band = Math.floor(v * (18 + chaos * 40));
          const hv = hash1(band + Math.floor(time * 60) + p * 20);
          const shift = (hv - 0.5) * 0.12 * chaos;
          sampleFloatGl(outBuf, u + shift, v, tmpOut);
          sampleFloatGl(inBuf, u - shift * 0.7, v, tmpIn);
          const m = smoothstep(0.25, 0.75, p + (hv - 0.5) * 0.2 * chaos);
          for (let c = 0; c < 4; c += 1) d[i + c] = mix(tmpOut[c]!, tmpIn[c]!, m);
          break;
        }
        case 'rack-focus': {
          const peak = 0.45;
          const rx = p < peak ? p / peak : (1 - p) / (1 - peak);
          const blurAmt = smoothstep(0, 1, rx);
          const mixV = smoothstep(0.35, 0.55, p);
          const rad = blurAmt * 0.04;
          let ar = 0; let ag = 0; let ab = 0; let wsum = 0;
          for (let k = 0; k < 12; k += 1) {
            const rr = Math.sqrt(k + 0.5) / Math.sqrt(12);
            const th = k * 2.39996323;
            const ox = Math.cos(th) * rr * rad;
            const oy = Math.sin(th) * rr * rad * aspect;
            sampleFloatGl(outBuf, u + ox, v + oy, tmpOut);
            sampleFloatGl(inBuf, u + ox, v + oy, tmpIn);
            const wt = 1 + rr * rr * 0.5;
            ar += mix(tmpOut[0], tmpIn[0], mixV) * wt;
            ag += mix(tmpOut[1], tmpIn[1], mixV) * wt;
            ab += mix(tmpOut[2], tmpIn[2], mixV) * wt;
            wsum += wt;
          }
          const vig = clamp01(1 - ((u - 0.5) ** 2 + ((v - 0.5) * aspect) ** 2) * 1.5 * blurAmt);
          const gain = (1 + blurAmt * 0.2) * vig;
          d[i] = clamp01(mix(ar / wsum, 0.5, 0.12 * blurAmt) * gain);
          d[i + 1] = clamp01(mix(ag / wsum, 0.48, 0.12 * blurAmt) * gain);
          d[i + 2] = clamp01(mix(ab / wsum, 0.45, 0.12 * blurAmt) * gain);
          d[i + 3] = mix(tmpOut[3], tmpIn[3], mixV);
          break;
        }
        case 'page-curl': {
          const ep = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
          const rad = 0.12;
          const ang = (15 * Math.PI) / 180;
          const dirX = -Math.cos(ang);
          const dirY = Math.sin(ang);
          const d00 = 0;
          const d10 = aspect * dirX;
          const d01 = dirY;
          const d11 = aspect * dirX + dirY;
          const minD = Math.min(d00, d10, d01, d11);
          const maxD = Math.max(d00, d10, d01, d11);
          const foldPos = mix(minD - rad * 2.5, maxD + rad * 2.5, ep);
          const dist = u * aspect * dirX + v * dirY - foldPos;
          if (dist > rad) {
            const sh = mix(0.75, 1, smoothstep(rad, rad * 2.5, dist));
            d[i] = tmpOut[0] * sh; d[i + 1] = tmpOut[1] * sh; d[i + 2] = tmpOut[2] * sh; d[i + 3] = tmpOut[3];
          } else if (dist > 0) {
            const ratio = clamp01(dist / rad);
            const nz = Math.sqrt(Math.max(0, 1 - ratio * ratio));
            const ao = mix(0.25, 1, ratio);
            const Ltop = rad * (Math.PI - Math.asin(ratio));
            const tu = (u * aspect - dirX * (dist + Ltop)) / aspect;
            const tv = v - dirY * (dist + Ltop);
            if (tu >= 0 && tu <= 1 && tv >= 0 && tv <= 1) {
              const shade = mix(0.9, 0.5, nz);
              d[i] = 0.97 * shade; d[i + 1] = 0.95 * shade; d[i + 2] = 0.9 * shade; d[i + 3] = tmpOut[3];
            } else {
              d[i] = tmpOut[0] * ao; d[i + 1] = tmpOut[1] * ao; d[i + 2] = tmpOut[2] * ao; d[i + 3] = tmpOut[3];
            }
          } else {
            const contact = smoothstep(rad * 0.4, 0, -dist);
            const diff = smoothstep(rad * 3, 0, -dist);
            const sh = mix(1, 0.2, contact * 0.75 + diff * 0.5);
            d[i] = tmpIn[0] * sh; d[i + 1] = tmpIn[1] * sh; d[i + 2] = tmpIn[2] * sh; d[i + 3] = tmpIn[3];
          }
          break;
        }
        case 'cross-dissolve':
        default: {
          const sp = smoothstep(0, 1, p);
          for (let c = 0; c < 4; c += 1) d[i + c] = mix(tmpOut[c]!, tmpIn[c]!, sp);
          break;
        }
      }
    }
  }
  return result;
}

// ── 6. 12 Blend Modes + Composition Mosaic ───────────────────────────────────

const lumRec601 = (r: number, g: number, b: number) => r * 0.3 + g * 0.59 + b * 0.11;

function setLumRgb(r: number, g: number, b: number, targetL: number): [number, number, number] {
  const diff = targetL - lumRec601(r, g, b);
  let nr = r + diff;
  let ng = g + diff;
  let nb = b + diff;
  const l = lumRec601(nr, ng, nb);
  const n = Math.min(nr, ng, nb);
  const x = Math.max(nr, ng, nb);
  if (n < 0) {
    const denom = Math.max(l - n, 1e-5);
    nr = l + ((nr - l) * l) / denom;
    ng = l + ((ng - l) * l) / denom;
    nb = l + ((nb - l) * l) / denom;
  }
  if (x > 1) {
    const denom = Math.max(x - l, 1e-5);
    nr = l + ((nr - l) * (1 - l)) / denom;
    ng = l + ((ng - l) * (1 - l)) / denom;
    nb = l + ((nb - l) * (1 - l)) / denom;
  }
  return [clamp01(nr), clamp01(ng), clamp01(nb)];
}

function softLightCh(b: number, s: number): number {
  if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b);
  const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(Math.max(b, 0));
  return b + (2 * s - 1) * (d - b);
}

export function blendChannelValues(
  mode: ClipBlendMode,
  br: number,
  bg: number,
  bb: number,
  sr: number,
  sg: number,
  sb: number,
): [number, number, number] {
  switch (mode) {
    case 'normal':
      return [sr, sg, sb];
    case 'multiply':
      return [br * sr, bg * sg, bb * sb];
    case 'screen':
      return [br + sr - br * sr, bg + sg - bg * sg, bb + sb - bb * sb];
    case 'overlay':
      return [
        br <= 0.5 ? 2 * br * sr : 1 - 2 * (1 - br) * (1 - sr),
        bg <= 0.5 ? 2 * bg * sg : 1 - 2 * (1 - bg) * (1 - sg),
        bb <= 0.5 ? 2 * bb * sb : 1 - 2 * (1 - bb) * (1 - sb),
      ];
    case 'soft-light':
      return [softLightCh(br, sr), softLightCh(bg, sg), softLightCh(bb, sb)];
    case 'hard-light':
      return [
        sr <= 0.5 ? 2 * br * sr : 1 - 2 * (1 - br) * (1 - sr),
        sg <= 0.5 ? 2 * bg * sg : 1 - 2 * (1 - bg) * (1 - sg),
        sb <= 0.5 ? 2 * bb * sb : 1 - 2 * (1 - bb) * (1 - sb),
      ];
    case 'darken':
      return [Math.min(br, sr), Math.min(bg, sg), Math.min(bb, sb)];
    case 'lighten':
      return [Math.max(br, sr), Math.max(bg, sg), Math.max(bb, sb)];
    case 'color-dodge': {
      const cd = (b: number, s: number) =>
        b <= 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / Math.max(1 - s, 1e-5));
      return [cd(br, sr), cd(bg, sg), cd(bb, sb)];
    }
    case 'color-burn': {
      const cb = (b: number, s: number) =>
        b >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / Math.max(s, 1e-5));
      return [cb(br, sr), cb(bg, sg), cb(bb, sb)];
    }
    case 'difference':
      return [Math.abs(br - sr), Math.abs(bg - sg), Math.abs(bb - sb)];
    case 'luminosity':
      return setLumRgb(br, bg, bb, lumRec601(sr, sg, sb));
    default:
      return [sr, sg, sb];
  }
}

export function applyCpuMosaicRegion(dst: Float32Array, w: number, h: number, m: CompositionMosaic): void {
  const cx = m.centerX * w;
  const cy = m.centerY * h;
  const hw = Math.max(1, m.width * w * 0.5);
  const hh = Math.max(1, m.height * h * 0.5);
  const bSize = Math.max(2, m.strength * 0.6);
  const feat = Math.max(0.01, m.feather);
  const opacity = clamp01(m.opacity);
  const copy = new Float32Array(dst);

  for (let y = 0; y < h; y += 1) {
    const py = y + 0.5;
    for (let x = 0; x < w; x += 1) {
      const px = x + 0.5;
      let dist = 0;
      if (m.shape === 'ellipse') {
        const qx = (px - cx) / hw;
        const qy = (py - cy) / hh;
        const k0 = Math.hypot(qx, qy);
        const k1 = Math.hypot(qx / hw, qy / hh);
        dist = (k0 * (k0 - 1)) / Math.max(k1, 1e-5);
      } else {
        const dx = Math.abs(px - cx) - hw;
        const dy = Math.abs(py - cy) - hh;
        dist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
      }
      const mask = (1 - smoothstep(-feat, 0, dist)) * opacity;
      if (mask <= 0.001) continue;
      const sx = Math.min(w - 1, Math.max(0, Math.floor((Math.floor(px / bSize) + 0.5) * bSize)));
      const sy = Math.min(h - 1, Math.max(0, Math.floor((Math.floor(py / bSize) + 0.5) * bSize)));
      const si = (sy * w + sx) * 4;
      const di = (y * w + x) * 4;
      dst[di] = mix(copy[di]!, copy[si]!, mask);
      dst[di + 1] = mix(copy[di + 1]!, copy[si + 1]!, mask);
      dst[di + 2] = mix(copy[di + 2]!, copy[si + 2]!, mask);
      dst[di + 3] = mix(copy[di + 3]!, copy[si + 3]!, mask);
    }
  }
}
