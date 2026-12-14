// .cube 3D LUT parser, bundled asset loader, trilinear CPU sampler,
// and 14 procedural film look definitions/processors (100% parity with 0.7.x).

import { LUT_CATALOG } from '../core/catalogs';

export interface CubeLut {
  size: number;
  /** RGB floating point of size^3 * 3, normalized to [0, 1] according to domain */
  data: Float32Array;
  title?: string;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
}

const MIN_SIZE = 2;
const MAX_SIZE = 64;

/** Parse .cube text (Adobe/IRIDAS 3D LUT). Throws with context on malformed input. */
export function parseCubeLut(text: string): CubeLut {
  let size: number | null = null;
  let title: string | undefined;
  const domainMin: [number, number, number] = [0, 0, 0];
  const domainMax: [number, number, number] = [1, 1, 1];
  const values: number[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('TITLE')) {
      const m = line.match(/^TITLE\s+"(.*)"\s*$/);
      if (m) title = m[1];
      continue;
    }
    if (line.startsWith('LUT_3D_SIZE')) {
      const token = line.split(/\s+/)[1];
      const n = Number(token);
      if (!Number.isInteger(n) || n < MIN_SIZE || n > MAX_SIZE) {
        throw new Error(
          `Invalid LUT_3D_SIZE ${token ?? ''} (must be integer in [${MIN_SIZE}, ${MAX_SIZE}])`,
        );
      }
      size = n;
      continue;
    }
    if (line.startsWith('LUT_1D_SIZE')) {
      throw new Error('1D LUT (.cube LUT_1D_SIZE) not supported');
    }
    if (line.startsWith('DOMAIN_MIN') || line.startsWith('DOMAIN_MAX')) {
      const parts = line.split(/\s+/).slice(1).map(Number);
      if (parts.length !== 3 || parts.some(Number.isNaN)) {
        throw new Error(`Malformed ${line.split(/\s+/)[0]}: ${line}`);
      }
      const target = line.startsWith('DOMAIN_MIN') ? domainMin : domainMax;
      target[0] = parts[0]!;
      target[1] = parts[1]!;
      target[2] = parts[2]!;
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length !== 3) {
      throw new Error(`Expected 3 floats per data line, got ${parts.length}: "${line}"`);
    }
    for (const p of parts) {
      const n = Number(p);
      if (Number.isNaN(n)) throw new Error(`Non-numeric value: "${p}"`);
      values.push(n);
    }
  }

  if (size === null) throw new Error('Missing LUT_3D_SIZE header');
  const expected = size * size * size * 3;
  if (values.length !== expected) {
    throw new Error(`Expected ${expected} values for ${size}^3 LUT, got ${values.length}`);
  }
  const span: [number, number, number] = [
    domainMax[0] - domainMin[0],
    domainMax[1] - domainMin[1],
    domainMax[2] - domainMin[2],
  ];
  if (span[0] <= 0 || span[1] <= 0 || span[2] <= 0) {
    throw new Error('DOMAIN_MAX must be strictly greater than DOMAIN_MIN on every channel');
  }
  const data = new Float32Array(expected);
  for (let i = 0; i < values.length; i += 3) {
    data[i] = (values[i]! - domainMin[0]) / span[0];
    data[i + 1] = (values[i + 1]! - domainMin[1]) / span[1];
    data[i + 2] = (values[i + 2]! - domainMin[2]) / span[2];
  }
  return { size, data, title, domainMin, domainMax };
}

export const parseCube = parseCubeLut;

export const BUNDLED_CUBE_URLS: Record<string, string> = {
  'builtin:slog3-s709': '/luts/Sony_Slog3_s709.cube',
  'builtin:canon-log3-709': '/luts/CinemaGamut_CanonLog3-to-Canon709_33_Ver.1.0.cube',
};

const cubeCache = new Map<string, CubeLut | null>();
const cubePending = new Map<string, Promise<CubeLut | null>>();

function normalizeLookupKeys(url: string): string[] {
  const clean = url.trim();
  const keys = [clean];
  if (clean.startsWith('/luts/')) {
    keys.push(`assets${clean}`);
    keys.push(clean.slice(1));
  } else if (clean.startsWith('luts/')) {
    keys.push(`/${clean}`);
    keys.push(`assets/${clean}`);
  }
  return keys;
}

export function getCubeSync(url: string): CubeLut | null {
  for (const key of normalizeLookupKeys(url)) {
    if (cubeCache.has(key)) return cubeCache.get(key) ?? null;
  }
  return null;
}

export function cubeSettled(url: string): boolean {
  return normalizeLookupKeys(url).some((key) => cubeCache.has(key));
}

export function primeCube(url: string, lut: CubeLut | null): void {
  for (const key of normalizeLookupKeys(url)) {
    cubeCache.set(key, lut);
  }
}

async function readCubeText(url: string): Promise<string> {
  const isNode =
    typeof process !== 'undefined' &&
    Boolean(process.versions?.node);

  if (isNode && !/^https?:\/\//i.test(url)) {
    const fsSpec = 'node:' + 'fs/promises';
    const pathSpec = 'node:' + 'path';
    const [{ readFile }, pathMod] = await Promise.all([
      import(/* @vite-ignore */ fsSpec) as Promise<typeof import('node:fs/promises')>,
      import(/* @vite-ignore */ pathSpec) as Promise<typeof import('node:path')>,
    ]);
    const clean = url.replace(/^file:\/\//i, '');
    const candidates: string[] = [];
    if (pathMod.isAbsolute(clean) && !clean.startsWith('/luts/')) {
      candidates.push(clean);
    }
    const rel = clean.replace(/^\/+/, '');
    const cwd = process.cwd();
    candidates.push(pathMod.join(cwd, 'assets', rel));
    candidates.push(pathMod.join(cwd, rel));
    if (rel.startsWith('assets/')) {
      candidates.push(pathMod.join(cwd, rel));
    }
    const baseName = pathMod.basename(rel);
    candidates.push(pathMod.join(cwd, 'assets', 'luts', baseName));

    // Also probe relative to module location when running from dist/ or bundled CLI
    if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')) {
      const moduleDir = pathMod.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
      candidates.push(pathMod.resolve(moduleDir, '../../assets/luts', baseName));
      candidates.push(pathMod.resolve(moduleDir, '../assets/luts', baseName));
    }

    for (const candidate of candidates) {
      try {
        return await readFile(candidate, 'utf8');
      } catch {
        // try next candidate
      }
    }
  }

  if (typeof fetch === 'function') {
    const fetchUrl = url.startsWith('/luts/') ? `.${url}` : url;
    try {
      const res = await fetch(url);
      if (res.ok) return await res.text();
    } catch {
      // fall through to relative fetch
    }
    if (fetchUrl !== url) {
      const res2 = await fetch(fetchUrl);
      if (res2.ok) return await res2.text();
    }
    const assetUrl = url.startsWith('/luts/') ? `/assets${url}` : url;
    if (assetUrl !== url) {
      const res3 = await fetch(assetUrl);
      if (res3.ok) return await res3.text();
    }
  }
  throw new Error(`Unable to load .cube LUT from "${url}"`);
}

export function ensureCube(url: string): Promise<CubeLut | null> {
  if (cubeSettled(url)) return Promise.resolve(getCubeSync(url));
  const inflight = cubePending.get(url);
  if (inflight) return inflight;
  const p = (async () => {
    try {
      const text = await readCubeText(url);
      const lut = parseCubeLut(text);
      primeCube(url, lut);
      return lut;
    } catch {
      primeCube(url, null);
      return null;
    } finally {
      cubePending.delete(url);
    }
  })();
  cubePending.set(url, p);
  return p;
}

export async function loadBundledCubeLuts(): Promise<void> {
  const urls = Object.values(LUT_CATALOG)
    .map((entry) => entry.cube)
    .filter((u): u is string => Boolean(u));
  await Promise.all(urls.map((u) => ensureCube(u)));
}

// ── Trilinear 3D LUT Sampling + BT.709 Transfer (matches lut.frag) ───────────

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v);

function linearToBt709(v: number): number {
  const x = v < 0 ? 0 : v;
  return x < 0.018 ? x * 4.5 : 1.099 * Math.pow(x, 0.45) - 0.099;
}

function bt709ToLinear(v: number): number {
  const x = clamp01(v);
  return x < 0.081 ? x / 4.5 : Math.pow((x + 0.099) / 1.099, 1.0 / 0.45);
}

/**
 * Sample a 3D CubeLut with trilinear interpolation.
 * In .cube format, Red varies fastest, then Green, then Blue:
 * index = ((bIdx * size + gIdx) * size + rIdx) * 3.
 */
export function sampleCubeLutTrilinear(
  lut: CubeLut,
  rIn: number,
  gIn: number,
  bIn: number,
): [number, number, number] {
  const N = lut.size;
  const maxIdx = N - 1;
  const rCoord = clamp01(rIn) * maxIdx;
  const gCoord = clamp01(gIn) * maxIdx;
  const bCoord = clamp01(bIn) * maxIdx;

  const r0 = Math.floor(rCoord);
  const g0 = Math.floor(gCoord);
  const b0 = Math.floor(bCoord);
  const r1 = r0 < maxIdx ? r0 + 1 : maxIdx;
  const g1 = g0 < maxIdx ? g0 + 1 : maxIdx;
  const b1 = b0 < maxIdx ? b0 + 1 : maxIdx;

  const fr = rCoord - r0;
  const fg = gCoord - g0;
  const fb = bCoord - b0;

  const data = lut.data;
  const strideG = N * 3;
  const strideB = N * N * 3;

  const idx000 = b0 * strideB + g0 * strideG + r0 * 3;
  const idx100 = b0 * strideB + g0 * strideG + r1 * 3;
  const idx010 = b0 * strideB + g1 * strideG + r0 * 3;
  const idx110 = b0 * strideB + g1 * strideG + r1 * 3;
  const idx001 = b1 * strideB + g0 * strideG + r0 * 3;
  const idx101 = b1 * strideB + g0 * strideG + r1 * 3;
  const idx011 = b1 * strideB + g1 * strideG + r0 * 3;
  const idx111 = b1 * strideB + g1 * strideG + r1 * 3;

  const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c += 1) {
    const c00 = lerp(data[idx000 + c]!, data[idx100 + c]!, fr);
    const c10 = lerp(data[idx010 + c]!, data[idx110 + c]!, fr);
    const c01 = lerp(data[idx001 + c]!, data[idx101 + c]!, fr);
    const c11 = lerp(data[idx011 + c]!, data[idx111 + c]!, fr);
    const c0 = lerp(c00, c10, fg);
    const c1 = lerp(c01, c11, fg);
    out[c] = lerp(c0, c1, fb);
  }
  return out;
}

/** Full lut.frag pixel equivalence: BT.709 encode -> 3D LUT -> mix(intensity) -> BT.709 decode. */
export function applyCubeLutPixel(
  lut: CubeLut,
  r: number,
  g: number,
  b: number,
  intensity: number,
): [number, number, number] {
  const k = clamp01(intensity);
  const er = linearToBt709(r);
  const eg = linearToBt709(g);
  const eb = linearToBt709(b);
  const [gr, gg, gb] = sampleCubeLutTrilinear(lut, er, eg, eb);
  return [
    bt709ToLinear(er + (gr - er) * k),
    bt709ToLinear(eg + (gg - eg) * k),
    bt709ToLinear(eb + (gb - eb) * k),
  ];
}

// ── 14 Procedural Film Looks (CPU math matching look-*.frag 1:1) ───────────────

const clampRange = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;
const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
function wangHashU32(x: number): number {
  let v = x >>> 0;
  v = (v ^ 61 ^ (v >>> 16)) >>> 0;
  v = Math.imul(v, 9) >>> 0;
  v = (v ^ (v >>> 4)) >>> 0;
  v = Math.imul(v, 0x27d4eb2d) >>> 0;
  v = (v ^ (v >>> 15)) >>> 0;
  return v;
}
function grainHashCell(
  px: number,
  py: number,
  time: number,
  rate: number,
  cellPx: number,
  salt: number,
): number {
  const gx = Math.floor(Math.max(0, px) / cellPx) >>> 0;
  const gy = Math.floor(Math.max(0, py) / cellPx) >>> 0;
  const stepIdx = rate > 0 ? Math.max(0, Math.floor(time * rate + 1e-4)) >>> 0 : 0;
  const h = wangHashU32(
    (gx ^ Math.imul(gy, 0x9e3779b1) ^ Math.imul(stepIdx, 0x85ebca6b) ^ (salt >>> 0)) >>> 0,
  );
  return (h & 0x00ffffff) / 16777216;
}

export type FilmLookId =
  | 'builtin:look-fuji-chrome'
  | 'builtin:look-fuji-portra'
  | 'builtin:look-fuji-velvia'
  | 'builtin:look-ricoh-gr'
  | 'builtin:look-kodak-gold'
  | 'builtin:look-disposable'
  | 'builtin:look-cinestill'
  | 'builtin:look-teal-orange'
  | 'builtin:look-mono'
  | 'builtin:look-warm'
  | 'builtin:look-cool'
  | 'builtin:look-sunset'
  | 'builtin:look-cyber'
  | 'builtin:look-bleach';

export function isProceduralLookId(assetId: string): assetId is FilmLookId {
  return assetId in LUT_CATALOG && assetId.startsWith('builtin:look-');
}

export function applyFilmLookPixel(
  lookId: string,
  rIn: number,
  gIn: number,
  bIn: number,
  u: number,
  v: number,
  time: number,
  params: Record<string, number>,
  pxInput?: number,
  pyInput?: number,
): [number, number, number] {
  let r = rIn;
  let g = gIn;
  let b = bIn;
  const intensity = clamp01(params.intensity ?? 1);
  const px = pxInput ?? Math.floor(u * 640);
  const py = pyInput ?? Math.floor((1 - v) * 360);

  switch (lookId) {
    case 'builtin:look-teal-orange': {
      const contrast = params.contrast ?? 1.1;
      const gx = (r - 0.5) * contrast + 0.5;
      const gy = (g - 0.5) * contrast + 0.5;
      const gz = (b - 0.5) * contrast + 0.5;
      const lum = gx * 0.299 + gy * 0.587 + gz * 0.114;
      const t = smoothstep(0.25, 0.75, lum);
      const gr = mix(0.15 * lum * 1.4, 0.95 * (0.4 + lum * 0.9), t);
      const gg = mix(0.45 * lum * 1.4, 0.55 * (0.4 + lum * 0.9), t);
      const gb = mix(0.55 * lum * 1.4, 0.25 * (0.4 + lum * 0.9), t);
      const mr = clamp01(mix(gx * 0.55 + gr * 0.45, gr, 0.35));
      const mg = clamp01(mix(gy * 0.55 + gg * 0.45, gg, 0.35));
      const mb = clamp01(mix(gz * 0.55 + gb * 0.45, gb, 0.35));
      return [mix(rIn, mr, intensity), mix(gIn, mg, intensity), mix(bIn, mb, intensity)];
    }
    case 'builtin:look-mono': {
      const contrast = params.contrast ?? 1.25;
      const grain = params.grain ?? 0.08;
      let y = r * 0.299 + g * 0.587 + b * 0.114;
      y = clamp01((y - 0.5) * contrast + 0.5);
      const n = (grainHashCell(px, py, time, 20, 1, 0x11111111) - 0.5) * grain;
      const m = clamp01(y + n);
      return [mix(rIn, m, intensity), mix(gIn, m, intensity), mix(bIn, m, intensity)];
    }
    case 'builtin:look-warm': {
      const temp = params.temperature ?? 0.7;
      const fade = params.fade ?? 0.35;
      r *= 1 + temp * 0.25;
      b *= 1 - temp * 0.2;
      const lum = (r + g + b) * 0.3;
      r = mix(r, lum, fade * 0.35);
      g = mix(g, lum, fade * 0.35);
      b = mix(b, lum, fade * 0.35);
      r = clamp01(mix(r, r * 1.05, 0.35));
      g = clamp01(mix(g, g * 0.95, 0.35));
      b = clamp01(mix(b, b * 0.8, 0.35));
      return [mix(rIn, r, intensity), mix(gIn, g, intensity), mix(bIn, b, intensity)];
    }
    case 'builtin:look-cool': {
      const temp = params.temperature ?? 0.75;
      const shadows = params.shadows ?? 0.55;
      b *= 1 + temp * 0.22;
      r *= 1 - temp * 0.12;
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      const t = (1 - lum) * shadows;
      r = clamp01(mix(r, r * 0.75, t));
      g = clamp01(mix(g, g * 0.9, t));
      b = clamp01(mix(b, b * 1.15, t));
      return [mix(rIn, r, intensity), mix(gIn, g, intensity), mix(bIn, b, intensity)];
    }
    case 'builtin:look-sunset': {
      const warmth = params.warmth ?? 1;
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      r = clampRange(r * (1 + 0.25 * warmth) + 0.08 * warmth, 0, 1.5);
      b = clamp01(b * (1 - 0.15 * warmth) - 0.05 * warmth + lum * 0.05);
      const hi = smoothstep(0.55, 1, lum) * 0.18 * warmth;
      r = mix(r, 1.0, hi);
      g = mix(g, 0.78, hi);
      b = mix(b, 0.55, hi);
      return [mix(rIn, r, intensity), mix(gIn, g, intensity), mix(bIn, b, intensity)];
    }
    case 'builtin:look-cyber': {
      const contrast = params.contrast ?? 1.2;
      const xr = (r - 0.5) * contrast + 0.5;
      const xg = (g - 0.5) * contrast + 0.5;
      const xb = (b - 0.5) * contrast + 0.5;
      const lum = xr * 0.299 + xg * 0.587 + xb * 0.114;
      const t = smoothstep(0.25, 0.75, lum);
      const sr = mix(xr, 0.05, 0.45);
      const sg = mix(xg, 0.35, 0.45);
      const sb = mix(xb, 0.55, 0.45);
      const hr = mix(xr, 1.0, 0.35);
      const hg = mix(xg, 0.25, 0.35);
      const hb = mix(xb, 0.75, 0.35);
      const lr = mix(sr, hr, t);
      const lg = mix(sg, hg, t);
      const lb = clampRange(mix(sb, hb, t) + 0.08, 0, 1.2);
      return [mix(rIn, lr, intensity), mix(gIn, lg, intensity), mix(bIn, lb, intensity)];
    }
    case 'builtin:look-bleach': {
      const fade = params.fade ?? 0.45;
      const lum = r * 0.2126 + g * 0.7152 + b * 0.0722;
      const sc = (x: number) => {
        let d = mix(x, lum, 0.55);
        d = mix(d, d * d * (3 - 2 * d), 0.25);
        d = mix(d, 0.5, fade * 0.35);
        return clamp01(d * 1.08);
      };
      return [mix(rIn, sc(r), intensity), mix(gIn, sc(g), intensity), mix(bIn, sc(b), intensity)];
    }
    case 'builtin:look-fuji-chrome': {
      const fade = params.fade ?? 0.4;
      const grain = params.grain ?? 0.06;
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      r = mix(lum, r, 0.72);
      g = mix(lum, g, 0.72);
      b = mix(lum, b, 0.72);
      r = mix(r, Math.max(r, 0.06), fade * 0.45);
      g = mix(g, Math.max(g, 0.06), fade * 0.45);
      b = mix(b, Math.max(b, 0.06), fade * 0.45);
      const sc = (x: number) => {
        const cx = clamp01(x);
        return mix(cx, cx * cx * (3 - 2 * cx), 0.28);
      };
      r = sc(r);
      g = sc(g);
      b = sc(b);
      b = clamp01(b + 0.04 * (1 - lum));
      r = clamp01(r + 0.025 * smoothstep(0.45, 0.95, lum));
      g = clamp01(g * 0.98);
      const n = (grainHashCell(px, py, time, 18, 1, 0x22222222) - 0.5) * grain;
      return [
        mix(rIn, clamp01(r + n), intensity),
        mix(gIn, clamp01(g + n), intensity),
        mix(bIn, clamp01(b + n), intensity),
      ];
    }
    case 'builtin:look-fuji-portra': {
      const warmth = params.warmth ?? 0.85;
      const softness = params.softness ?? 0.7;
      const grain = params.grain ?? 0.05;
      const lum = r * 0.2126 + g * 0.7152 + b * 0.0722;
      r = mix(r, (r - 0.5) * 0.88 + 0.5, softness);
      g = mix(g, (g - 0.5) * 0.88 + 0.5, softness);
      b = mix(b, (b - 0.5) * 0.88 + 0.5, softness);
      const floorLift = 0.08 + lum * 0.05;
      r = Math.min(mix(r, Math.max(r, floorLift), 0.35), 0.96);
      g = Math.min(mix(g, Math.max(g, floorLift), 0.35), 0.96);
      b = Math.min(mix(b, Math.max(b, floorLift), 0.35), 0.96);
      r = clampRange(r * (1 + 0.12 * warmth), 0, 1.2);
      g = clampRange(g * (1 + 0.04 * warmth) - 0.02, 0, 1.1);
      b = clamp01(b * (1 - 0.1 * warmth) + 0.02);
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const k = mix(1, 0.82, smoothstep(0.15, 0.55, sat));
      r = mix(lum, r, k);
      g = mix(lum, g, k);
      b = mix(lum, b, k);
      const n = (grainHashCell(px, py, time, 12, 1, 0x33333333) - 0.5) * grain;
      return [
        mix(rIn, clamp01(r + n), intensity),
        mix(gIn, clamp01(g + n), intensity),
        mix(bIn, clamp01(b + n), intensity),
      ];
    }
    case 'builtin:look-fuji-velvia': {
      const sat = params.saturation ?? 1.1;
      const contrast = params.contrast ?? 1.15;
      const grain = params.grain ?? 0.04;
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      r = clampRange(((r - 0.5) * contrast + 0.5) * (1 + 0.06 * sat), 0, 1.15);
      g = clampRange(((g - 0.5) * contrast + 0.5) * (1 + 0.18 * sat), 0, 1.25);
      b = clampRange(((b - 0.5) * contrast + 0.5) * (1 + 0.14 * sat), 0, 1.2);
      const sk = 0.55 + 0.45 * sat;
      r = mix(lum, r, sk);
      g = mix(lum, g, sk);
      b = clamp01(mix(lum, b, sk) + 0.03 * (1 - lum));
      const n = (grainHashCell(px, py, time, 16, 1, 0x44444444) - 0.5) * grain;
      return [
        mix(rIn, clamp01(r + n), intensity),
        mix(gIn, clamp01(g + n), intensity),
        mix(bIn, clamp01(b + n), intensity),
      ];
    }
    case 'builtin:look-ricoh-gr': {
      const contrast = params.contrast ?? 1.22;
      const cool = params.cool ?? 0.75;
      const grain = params.grain ?? 0.07;
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      r = clampRange(((r - 0.5) * contrast + 0.5) * (1 - 0.05 * cool), 0, 1.05);
      g = clampRange(((g - 0.5) * contrast + 0.5) * (1 + 0.04 * cool), 0, 1.1);
      b = clampRange(((b - 0.5) * contrast + 0.5) * (1 + 0.08 * cool), 0, 1.15);
      r = Math.max(mix(lum, r, 0.88) - 0.02, 0) * 1.04;
      g = Math.max(mix(lum, g, 0.88) - 0.02, 0) * 1.04;
      b = Math.max(mix(lum, b, 0.88) - 0.02, 0) * 1.04;
      const n = (grainHashCell(px, py, time, 22, 1, 0x55555555) - 0.5) * grain;
      return [
        mix(rIn, clamp01(r + n), intensity),
        mix(gIn, clamp01(g + n), intensity),
        mix(bIn, clamp01(b + n), intensity),
      ];
    }
    case 'builtin:look-kodak-gold': {
      const yellow = params.yellow ?? 1;
      const fade = params.fade ?? 0.4;
      const grain = params.grain ?? 0.08;
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      const s = (x: number) => mix(x, Math.max(mix(x, x * x * (3 - 2 * x), 0.2), 0.07), fade * 0.5);
      r = clampRange(s(r) * (1 + 0.14 * yellow), 0, 1.2);
      g = clampRange(s(g) * (1 + 0.1 * yellow) + 0.02 + 0.03 * (1 - lum) * yellow, 0, 1.1);
      b = clamp01(s(b) * (1 - 0.16 * yellow));
      r = mix(lum, r, 0.9);
      g = mix(lum, g, 0.9);
      b = mix(lum, b, 0.9);
      const n = (grainHashCell(px, py, time, 14, 1, 0x66666666) - 0.5) * grain;
      return [
        mix(rIn, clamp01(r + n), intensity),
        mix(gIn, clamp01(g + n), intensity),
        mix(bIn, clamp01(b + n), intensity),
      ];
    }
    case 'builtin:look-disposable': {
      const cast = params.cast ?? 0.9;
      const grain = params.grain ?? 0.16;
      const vig = params.vignette ?? 0.45;
      const lum = r * 0.3 + g * 0.59 + b * 0.11;
      const tL = 0.15 + lum * 0.7;
      r = mix(lum, mix(r, tL, 0.35), 0.75);
      g = mix(lum, mix(g, tL, 0.35), 0.75);
      b = mix(lum, mix(b, tL, 0.35), 0.75);
      g = clampRange(g + 0.06 * cast, 0, 1.1);
      r = clampRange(r + 0.03 * cast * smoothstep(0.5, 1, lum), 0, 1.1);
      b = clamp01(b - 0.04 * cast + 0.03 * smoothstep(0.6, 1, lum));
      const dx = u * 2 - 1;
      const dy = v * 2 - 1;
      const vf = mix(1, smoothstep(1.4, 0.35, Math.hypot(dx, dy)), vig);
      const n = (grainHashCell(px, py, time, 10, 1, 0x77777777) - 0.5) * grain;
      const n2 = (grainHashCell(px, py, 0, 0, 3, 0x88888888) - 0.5) * grain * 0.5;
      return [
        mix(rIn, clamp01(r * vf + n + n2), intensity),
        mix(gIn, clamp01(g * vf + n + n2), intensity),
        mix(bIn, clamp01(b * vf + n + n2), intensity),
      ];
    }
    case 'builtin:look-cinestill': {
      const cyan = params.cyan ?? 0.95;
      const contrast = params.contrast ?? 1.18;
      const grain = params.grain ?? 0.09;
      const lum = r * 0.2126 + g * 0.7152 + b * 0.0722;
      r = (r - 0.5) * contrast + 0.5;
      g = (g - 0.5) * contrast + 0.5;
      b = (b - 0.5) * contrast + 0.5;
      b = clampRange(b + 0.1 * cyan * (1 - lum), 0, 1.2);
      g = clampRange(g + 0.04 * cyan, 0, 1.15);
      r = clampRange(r - 0.05 * cyan * (1 - lum) + 0.06 * smoothstep(0.55, 1, lum), 0, 1.15);
      const hi = smoothstep(0.65, 0.95, lum) * 0.45 * cyan;
      r = mix(r, Math.min(r * 0.9 + 0.08, 1), hi);
      g = mix(g, Math.min(g * 1.05 + 0.08, 1), hi);
      b = mix(b, Math.min(b * 1.12 + 0.08, 1), hi);
      const n = (grainHashCell(px, py, time, 20, 1, 0x99999999) - 0.5) * grain;
      return [
        mix(rIn, clamp01(r + n), intensity),
        mix(gIn, clamp01(g + n), intensity),
        mix(bIn, clamp01(b + n), intensity),
      ];
    }
    default:
      return [rIn, gIn, bIn];
  }
}
