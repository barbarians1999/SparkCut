// Unified Canvas2D / OffscreenCanvas backend with pure-TS pixel raster fallback
// for headless Node environments without DOM/Canvas2D.
// Zero hard DOM or Node imports so both browser and Node tsconfigs compile cleanly.

import type { RgbaSurface } from '../core/contracts';

export interface TextMetricsLike {
  width: number;
  actualBoundingBoxAscent?: number;
  actualBoundingBoxDescent?: number;
}

export interface GradientLike {
  addColorStop(offset: number, color: string): void;
}

export interface Canvas2DContextLike {
  fillStyle: string | GradientLike | unknown;
  strokeStyle: string | GradientLike | unknown;
  lineWidth: number;
  lineCap: 'butt' | 'round' | 'square';
  lineJoin: 'bevel' | 'round' | 'miter';
  miterLimit: number;
  globalAlpha: number;
  globalCompositeOperation: string;
  font: string;
  textAlign: 'left' | 'right' | 'center' | 'start' | 'end';
  textBaseline: 'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom';
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  letterSpacing?: string;

  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(x: number, y: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  setLineDash(segments: number[]): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean): void;
  ellipse(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise?: boolean,
  ): void;
  rect(x: number, y: number, w: number, h: number): void;
  fill(fillRule?: 'nonzero' | 'evenodd'): void;
  stroke(): void;
  clip(fillRule?: 'nonzero' | 'evenodd'): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  strokeText(text: string, x: number, y: number, maxWidth?: number): void;
  measureText(text: string): TextMetricsLike;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): GradientLike;
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): GradientLike;
  createPattern?(image: unknown, repetition: string | null): unknown;
  drawImage?(image: unknown, dx: number, dy: number, dw?: number, dh?: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray };
  putImageData?(data: unknown, dx: number, dy: number): void;
}

export interface SurfaceCanvas {
  readonly width: number;
  readonly height: number;
  readonly isNativeCanvas2D: boolean;
  readonly ctx: Canvas2DContextLike;
  readonly rawCanvas?: unknown;
  toRgbaSurface(): RgbaSurface;
}

// ── Color Parsing ────────────────────────────────────────────────────────────

export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number; // 0..255
}

const NAMED_COLORS: Record<string, RgbaColor> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  none: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 255 },
  white: { r: 255, g: 255, b: 255, a: 255 },
  red: { r: 255, g: 0, b: 0, a: 255 },
  green: { r: 0, g: 128, b: 0, a: 255 },
  blue: { r: 0, g: 0, b: 255, a: 255 },
  yellow: { r: 255, g: 255, b: 0, a: 255 },
  cyan: { r: 0, g: 255, b: 255, a: 255 },
  magenta: { r: 255, g: 0, b: 255, a: 255 },
};

const clampByte = (v: number): number => Math.max(0, Math.min(255, Math.round(v)));

export function parseCssColor(raw: unknown, fallback: RgbaColor = { r: 0, g: 0, b: 0, a: 255 }): RgbaColor {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim().toLowerCase();
  if (!s) return fallback;
  const named = NAMED_COLORS[s];
  if (named) return named;

  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? Number.parseInt(hex[3]! + hex[3]!, 16) : 255;
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
        return { r, g, b, a };
      }
    } else if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255;
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
        return { r, g, b, a };
      }
    }
  }

  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(s);
  if (rgbMatch) {
    const r = clampByte(Number(rgbMatch[1]));
    const g = clampByte(Number(rgbMatch[2]));
    const b = clampByte(Number(rgbMatch[3]));
    let a = 255;
    if (rgbMatch[4] !== undefined) {
      const rawA = rgbMatch[4];
      a = rawA.endsWith('%')
        ? clampByte((Number.parseFloat(rawA) / 100) * 255)
        : clampByte(Number.parseFloat(rawA) * 255);
    }
    return { r, g, b, a };
  }

  return fallback;
}

export function cssColorWithAlpha(color: string, alpha01: number): string {
  const c = parseCssColor(color);
  const finalAlpha = Math.max(0, Math.min(1, (c.a / 255) * alpha01));
  return `rgba(${c.r},${c.g},${c.b},${Number(finalAlpha.toFixed(4))})`;
}

// ── Shared Geometry Helpers ──────────────────────────────────────────────────

export function drawRoundedRectPath(
  ctx: Canvas2DContextLike,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, Math.min(Math.abs(w), Math.abs(h)) / 2));
  ctx.beginPath();
  if (r <= 0.01) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

export function drawRoundedRectCornersPath(
  ctx: Canvas2DContextLike,
  x: number,
  y: number,
  w: number,
  h: number,
  tl: number,
  tr: number,
  br: number,
  bl: number,
): void {
  const maxR = Math.min(Math.abs(w), Math.abs(h)) / 2;
  const rTL = Math.max(0, Math.min(tl, maxR));
  const rTR = Math.max(0, Math.min(tr, maxR));
  const rBR = Math.max(0, Math.min(br, maxR));
  const rBL = Math.max(0, Math.min(bl, maxR));
  ctx.beginPath();
  ctx.moveTo(x + rTL, y);
  ctx.lineTo(x + w - rTR, y);
  if (rTR > 0) ctx.quadraticCurveTo(x + w, y, x + w, y + rTR);
  else ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h - rBR);
  if (rBR > 0) ctx.quadraticCurveTo(x + w, y + h, x + w - rBR, y + h);
  else ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + rBL, y + h);
  if (rBL > 0) ctx.quadraticCurveTo(x, y + h, x, y + h - rBL);
  else ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + rTL);
  if (rTL > 0) ctx.quadraticCurveTo(x, y, x + rTL, y);
  else ctx.lineTo(x, y);
  ctx.closePath();
}

// ── Pure-TS Software Rasterizer (Node Headless Fallback) ─────────────────────

interface GradientStop {
  offset: number;
  color: RgbaColor;
}

class PixelGradient implements GradientLike {
  readonly kind: 'linear' | 'radial';
  readonly coords: number[];
  readonly stops: GradientStop[] = [];

  constructor(kind: 'linear' | 'radial', coords: number[]) {
    this.kind = kind;
    this.coords = coords;
  }

  addColorStop(offset: number, color: string): void {
    this.stops.push({
      offset: Math.max(0, Math.min(1, offset)),
      color: parseCssColor(color),
    });
    this.stops.sort((a, b) => a.offset - b.offset);
  }

  sampleAt(x: number, y: number): RgbaColor {
    if (this.stops.length === 0) return { r: 0, g: 0, b: 0, a: 0 };
    if (this.stops.length === 1) return this.stops[0]!.color;

    let t = 0;
    if (this.kind === 'linear') {
      const [x0, y0, x1, y1] = this.coords as [number, number, number, number];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const lenSq = dx * dx + dy * dy;
      t = lenSq > 1e-6 ? ((x - x0) * dx + (y - y0) * dy) / lenSq : 0;
    } else {
      const [x0, y0, r0, x1, y1, r1] = this.coords as [number, number, number, number, number, number];
      const dist = Math.hypot(x - x1, y - y1);
      const cx = x0 + (x1 - x0) * 0.5;
      const cy = y0 + (y1 - y0) * 0.5;
      void cx;
      void cy;
      t = r1 > r0 ? (dist - r0) / (r1 - r0) : 0;
    }
    t = Math.max(0, Math.min(1, t));

    if (t <= this.stops[0]!.offset) return this.stops[0]!.color;
    const last = this.stops[this.stops.length - 1]!;
    if (t >= last.offset) return last.color;

    for (let i = 0; i < this.stops.length - 1; i += 1) {
      const a = this.stops[i]!;
      const b = this.stops[i + 1]!;
      if (t <= b.offset) {
        const span = Math.max(1e-6, b.offset - a.offset);
        const f = (t - a.offset) / span;
        return {
          r: Math.round(a.color.r + (b.color.r - a.color.r) * f),
          g: Math.round(a.color.g + (b.color.g - a.color.g) * f),
          b: Math.round(a.color.b + (b.color.b - a.color.b) * f),
          a: Math.round(a.color.a + (b.color.a - a.color.a) * f),
        };
      }
    }
    return last.color;
  }
}

interface SubPath {
  points: Array<{ x: number; y: number }>;
  closed: boolean;
}

interface ClipBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface PixelState {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
  fillStyle: string | GradientLike | unknown;
  strokeStyle: string | GradientLike | unknown;
  lineWidth: number;
  lineCap: 'butt' | 'round' | 'square';
  lineJoin: 'bevel' | 'round' | 'miter';
  miterLimit: number;
  globalAlpha: number;
  globalCompositeOperation: string;
  font: string;
  textAlign: 'left' | 'right' | 'center' | 'start' | 'end';
  textBaseline: 'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom';
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  lineDash: number[];
  clip: ClipBox;
}

// Compact 5x7 ASCII bitmap glyphs for pure-Node headless fallback
const FONT_5X7: Record<string, number[]> = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '!': [4, 4, 4, 4, 0, 0, 4],
  '"': [10, 10, 0, 0, 0, 0, 0],
  '%': [25, 26, 4, 4, 11, 19, 0],
  '(': [2, 4, 8, 8, 8, 4, 2],
  ')': [8, 4, 2, 2, 2, 4, 8],
  '+': [0, 4, 4, 31, 4, 4, 0],
  ',': [0, 0, 0, 0, 0, 4, 8],
  '-': [0, 0, 0, 31, 0, 0, 0],
  '.': [0, 0, 0, 0, 0, 0, 4],
  '/': [1, 2, 2, 4, 8, 8, 16],
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 2, 4, 8, 31],
  '3': [31, 2, 4, 2, 1, 17, 14],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '5': [31, 16, 30, 1, 1, 17, 14],
  '6': [6, 8, 16, 30, 17, 17, 14],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 2, 12],
  ':': [0, 4, 4, 0, 4, 4, 0],
  '|': [4, 4, 4, 4, 4, 4, 4],
  'A': [14, 17, 17, 31, 17, 17, 17],
  'B': [30, 17, 17, 30, 17, 17, 30],
  'C': [14, 17, 16, 16, 16, 17, 14],
  'D': [28, 18, 17, 17, 17, 18, 28],
  'E': [31, 16, 16, 30, 16, 16, 31],
  'F': [31, 16, 16, 30, 16, 16, 16],
  'G': [14, 17, 16, 23, 17, 17, 15],
  'H': [17, 17, 17, 31, 17, 17, 17],
  'I': [14, 4, 4, 4, 4, 4, 14],
  'J': [7, 2, 2, 2, 2, 18, 12],
  'K': [17, 18, 20, 24, 20, 18, 17],
  'L': [16, 16, 16, 16, 16, 16, 31],
  'M': [17, 27, 21, 21, 17, 17, 17],
  'N': [17, 25, 21, 19, 17, 17, 17],
  'O': [14, 17, 17, 17, 17, 17, 14],
  'P': [30, 17, 17, 30, 16, 16, 16],
  'Q': [14, 17, 17, 17, 21, 18, 13],
  'R': [30, 17, 17, 30, 20, 18, 17],
  'S': [15, 16, 16, 14, 1, 1, 30],
  'T': [31, 4, 4, 4, 4, 4, 4],
  'U': [17, 17, 17, 17, 17, 17, 14],
  'V': [17, 17, 17, 17, 17, 10, 4],
  'W': [17, 17, 17, 21, 21, 27, 17],
  'X': [17, 17, 10, 4, 10, 17, 17],
  'Y': [17, 17, 10, 4, 4, 4, 4],
  'Z': [31, 1, 2, 4, 8, 16, 31],
};

function parseFontPx(font: string): number {
  const m = /(\d+(?:\.\d+)?)px/i.exec(font);
  return m ? Math.max(6, Number(m[1])) : 24;
}

function isWideChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x3000 && code <= 0x30ff)
  );
}

class PixelCanvas2D implements Canvas2DContextLike {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;

  private state: PixelState;
  private stack: PixelState[] = [];
  private subpaths: SubPath[] = [];
  private curPoint: { x: number; y: number } | null = null;
  private lineDash: number[] = [];

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.data = new Uint8ClampedArray(this.width * this.height * 4);
    this.state = {
      a: 1,
      b: 0,
      c: 0,
      d: 1,
      e: 0,
      f: 0,
      fillStyle: '#000000',
      strokeStyle: '#000000',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      miterLimit: 10,
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      font: '24px sans-serif',
      textAlign: 'start',
      textBaseline: 'alphabetic',
      shadowColor: 'rgba(0,0,0,0)',
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      lineDash: [],
      clip: { x0: 0, y0: 0, x1: this.width, y1: this.height },
    };
  }

  get fillStyle() { return this.state.fillStyle; }
  set fillStyle(v) { this.state.fillStyle = v; }
  get strokeStyle() { return this.state.strokeStyle; }
  set strokeStyle(v) { this.state.strokeStyle = v; }
  get lineWidth() { return this.state.lineWidth; }
  set lineWidth(v) { this.state.lineWidth = Number.isFinite(v) && v >= 0 ? v : this.state.lineWidth; }
  get lineCap() { return this.state.lineCap; }
  set lineCap(v) { this.state.lineCap = v; }
  get lineJoin() { return this.state.lineJoin; }
  set lineJoin(v) { this.state.lineJoin = v; }
  get miterLimit() { return this.state.miterLimit; }
  set miterLimit(v) { this.state.miterLimit = v; }
  get globalAlpha() { return this.state.globalAlpha; }
  set globalAlpha(v) { this.state.globalAlpha = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : this.state.globalAlpha; }
  get globalCompositeOperation() { return this.state.globalCompositeOperation; }
  set globalCompositeOperation(v) { this.state.globalCompositeOperation = v; }
  get font() { return this.state.font; }
  set font(v) { this.state.font = v; }
  get textAlign() { return this.state.textAlign; }
  set textAlign(v) { this.state.textAlign = v; }
  get textBaseline() { return this.state.textBaseline; }
  set textBaseline(v) { this.state.textBaseline = v; }
  get shadowColor() { return this.state.shadowColor; }
  set shadowColor(v) { this.state.shadowColor = v; }
  get shadowBlur() { return this.state.shadowBlur; }
  set shadowBlur(v) { this.state.shadowBlur = v; }
  get shadowOffsetX() { return this.state.shadowOffsetX; }
  set shadowOffsetX(v) { this.state.shadowOffsetX = v; }
  get shadowOffsetY() { return this.state.shadowOffsetY; }
  set shadowOffsetY(v) { this.state.shadowOffsetY = v; }

  save(): void {
    this.stack.push({
      ...this.state,
      lineDash: [...this.state.lineDash],
      clip: { ...this.state.clip },
    });
  }

  restore(): void {
    const prev = this.stack.pop();
    if (prev) {
      this.state = prev;
      this.lineDash = prev.lineDash;
    }
  }

  private mulMatrix(a: number, b: number, c: number, d: number, e: number, f: number): void {
    const s = this.state;
    const na = s.a * a + s.c * b;
    const nb = s.b * a + s.d * b;
    const nc = s.a * c + s.c * d;
    const nd = s.b * c + s.d * d;
    const ne = s.a * e + s.c * f + s.e;
    const nf = s.b * e + s.d * f + s.f;
    s.a = na;
    s.b = nb;
    s.c = nc;
    s.d = nd;
    s.e = ne;
    s.f = nf;
  }

  translate(x: number, y: number): void {
    this.mulMatrix(1, 0, 0, 1, x, y);
  }

  rotate(angle: number): void {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    this.mulMatrix(cos, sin, -sin, cos, 0, 0);
  }

  scale(x: number, y: number): void {
    this.mulMatrix(x, 0, 0, y, 0, 0);
  }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.state.a = a;
    this.state.b = b;
    this.state.c = c;
    this.state.d = d;
    this.state.e = e;
    this.state.f = f;
  }

  setLineDash(segments: number[]): void {
    this.lineDash = [...segments];
    this.state.lineDash = this.lineDash;
  }

  private xform(x: number, y: number): { x: number; y: number } {
    const s = this.state;
    return {
      x: s.a * x + s.c * y + s.e,
      y: s.b * x + s.d * y + s.f,
    };
  }

  beginPath(): void {
    this.subpaths = [];
    this.curPoint = null;
  }

  closePath(): void {
    const cur = this.subpaths[this.subpaths.length - 1];
    if (cur && cur.points.length > 0) {
      cur.closed = true;
      this.curPoint = { ...cur.points[0]! };
    }
  }

  moveTo(x: number, y: number): void {
    const p = this.xform(x, y);
    this.subpaths.push({ points: [p], closed: false });
    this.curPoint = p;
  }

  lineTo(x: number, y: number): void {
    const p = this.xform(x, y);
    let cur = this.subpaths[this.subpaths.length - 1];
    if (!cur) {
      cur = { points: [], closed: false };
      this.subpaths.push(cur);
    }
    cur.points.push(p);
    this.curPoint = p;
  }

  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void {
    const p0 = this.curPoint ?? this.xform(cp1x, cp1y);
    const p1 = this.xform(cp1x, cp1y);
    const p2 = this.xform(cp2x, cp2y);
    const p3 = this.xform(x, y);
    let cur = this.subpaths[this.subpaths.length - 1];
    if (!cur) {
      cur = { points: [p0], closed: false };
      this.subpaths.push(cur);
    }
    const steps = 16;
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const u = 1 - t;
      cur.points.push({
        x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
        y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
      });
    }
    this.curPoint = p3;
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    const p0 = this.curPoint ?? this.xform(cpx, cpy);
    const p1 = this.xform(cpx, cpy);
    const p2 = this.xform(x, y);
    let cur = this.subpaths[this.subpaths.length - 1];
    if (!cur) {
      cur = { points: [p0], closed: false };
      this.subpaths.push(cur);
    }
    const steps = 12;
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const u = 1 - t;
      cur.points.push({
        x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
        y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
      });
    }
    this.curPoint = p2;
  }

  arc(
    x: number,
    y: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false,
  ): void {
    this.ellipse(x, y, radius, radius, 0, startAngle, endAngle, counterclockwise);
  }

  ellipse(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false,
  ): void {
    let sweep = endAngle - startAngle;
    if (counterclockwise) {
      if (sweep >= 0) sweep -= Math.PI * 2;
    } else if (sweep <= 0 && Math.abs(sweep) > 1e-6) {
      sweep += Math.PI * 2;
    }
    if (Math.abs(endAngle - startAngle) >= Math.PI * 2 - 1e-5) {
      sweep = counterclockwise ? -Math.PI * 2 : Math.PI * 2;
    }
    const steps = Math.max(12, Math.min(64, Math.ceil(Math.abs(sweep) * 10)));
    const cosR = Math.cos(rotation);
    const sinR = Math.sin(rotation);
    for (let i = 0; i <= steps; i += 1) {
      const ang = startAngle + (sweep * i) / steps;
      const lx = Math.cos(ang) * radiusX;
      const ly = Math.sin(ang) * radiusY;
      const px = x + lx * cosR - ly * sinR;
      const py = y + lx * sinR + ly * cosR;
      if (i === 0 && !this.curPoint) this.moveTo(px, py);
      else this.lineTo(px, py);
    }
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.moveTo(x, y);
    this.lineTo(x + w, y);
    this.lineTo(x + w, y + h);
    this.lineTo(x, y + h);
    this.closePath();
  }

  private samplePaint(style: unknown, x: number, y: number): RgbaColor {
    if (style instanceof PixelGradient) return style.sampleAt(x, y);
    if (typeof style === 'string') return parseCssColor(style);
    return { r: 0, g: 0, b: 0, a: 255 };
  }

  private blendPixel(px: number, py: number, sr: number, sg: number, sb: number, sa01: number): void {
    const clip = this.state.clip;
    if (px < clip.x0 || px >= clip.x1 || py < clip.y0 || py >= clip.y1) return;
    if (px < 0 || px >= this.width || py < 0 || py >= this.height) return;
    const alpha = Math.max(0, Math.min(1, sa01 * this.state.globalAlpha));
    if (alpha <= 0.001) return;

    const idx = (py * this.width + px) * 4;
    const dr = this.data[idx]!;
    const dg = this.data[idx + 1]!;
    const db = this.data[idx + 2]!;
    const da = this.data[idx + 3]! / 255;

    if (this.state.globalCompositeOperation === 'overlay') {
      const ov = (d: number, s: number) => {
        const df = d / 255;
        const sf = s / 255;
        const out = df < 0.5 ? 2 * df * sf : 1 - 2 * (1 - df) * (1 - sf);
        return Math.round((df * (1 - alpha) + out * alpha) * 255);
      };
      this.data[idx] = clampByte(ov(dr, sr));
      this.data[idx + 1] = clampByte(ov(dg, sg));
      this.data[idx + 2] = clampByte(ov(db, sb));
      this.data[idx + 3] = clampByte(Math.max(da, alpha) * 255);
      return;
    }

    const outA = alpha + da * (1 - alpha);
    if (outA <= 1e-6) return;
    this.data[idx] = clampByte((sr * alpha + dr * da * (1 - alpha)) / outA);
    this.data[idx + 1] = clampByte((sg * alpha + dg * da * (1 - alpha)) / outA);
    this.data[idx + 2] = clampByte((sb * alpha + db * da * (1 - alpha)) / outA);
    this.data[idx + 3] = clampByte(outA * 255);
  }

  fill(): void {
    const style = this.state.fillStyle;
    const solid = style instanceof PixelGradient ? null : this.samplePaint(style, 0, 0);
    if (solid && solid.a === 0) return;

    let minX = this.width;
    let minY = this.height;
    let maxX = 0;
    let maxY = 0;
    for (const sp of this.subpaths) {
      for (const p of sp.points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
    }
    const x0 = Math.max(this.state.clip.x0, Math.floor(minX));
    const y0 = Math.max(this.state.clip.y0, Math.floor(minY));
    const x1 = Math.min(this.state.clip.x1, Math.ceil(maxX));
    const y1 = Math.min(this.state.clip.y1, Math.ceil(maxY));
    if (x1 <= x0 || y1 <= y0) return;

    const nodes: number[] = [];
    for (let y = y0; y < y1; y += 1) {
      const sy = y + 0.5;
      nodes.length = 0;
      for (const sp of this.subpaths) {
        const pts = sp.points;
        const n = pts.length;
        if (n < 3) continue;
        for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
          const pi = pts[i]!;
          const pj = pts[j]!;
          if ((pi.y < sy && pj.y >= sy) || (pj.y < sy && pi.y >= sy)) {
            nodes.push(pi.x + ((sy - pi.y) / (pj.y - pi.y)) * (pj.x - pi.x));
          }
        }
      }
      nodes.sort((a, b) => a - b);
      for (let i = 0; i + 1 < nodes.length; i += 2) {
        const sx0 = Math.max(x0, Math.floor(nodes[i]!));
        const sx1 = Math.min(x1, Math.ceil(nodes[i + 1]!));
        for (let x = sx0; x < sx1; x += 1) {
          const c = solid ?? this.samplePaint(style, x + 0.5, sy);
          this.blendPixel(x, y, c.r, c.g, c.b, c.a / 255);
        }
      }
    }
  }

  private strokeSegment(ax: number, ay: number, bx: number, by: number, lw: number, style: unknown): void {
    const half = Math.max(0.5, lw / 2);
    const minX = Math.max(this.state.clip.x0, Math.floor(Math.min(ax, bx) - half - 1));
    const maxX = Math.min(this.state.clip.x1, Math.ceil(Math.max(ax, bx) + half + 1));
    const minY = Math.max(this.state.clip.y0, Math.floor(Math.min(ay, by) - half - 1));
    const maxY = Math.min(this.state.clip.y1, Math.ceil(Math.max(ay, by) + half + 1));
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const solid = style instanceof PixelGradient ? null : this.samplePaint(style, 0, 0);
    if (solid && solid.a === 0) return;

    for (let py = minY; py < maxY; py += 1) {
      for (let px = minX; px < maxX; px += 1) {
        const cx = px + 0.5;
        const cy = py + 0.5;
        let t = lenSq > 1e-6 ? ((cx - ax) * dx + (cy - ay) * dy) / lenSq : 0;
        t = Math.max(0, Math.min(1, t));
        const dist = Math.hypot(cx - (ax + dx * t), cy - (ay + dy * t));
        const cov = Math.max(0, Math.min(1, half + 0.5 - dist));
        if (cov > 0.01) {
          const c = solid ?? this.samplePaint(style, cx, cy);
          this.blendPixel(px, py, c.r, c.g, c.b, (c.a / 255) * cov);
        }
      }
    }
  }

  stroke(): void {
    const scaleAvg = (Math.hypot(this.state.a, this.state.b) + Math.hypot(this.state.c, this.state.d)) * 0.5;
    const lw = Math.max(0.5, this.state.lineWidth * scaleAvg);
    for (const sp of this.subpaths) {
      const pts = sp.points;
      if (pts.length < 2) continue;
      for (let i = 0; i < pts.length - 1; i += 1) {
        this.strokeSegment(pts[i]!.x, pts[i]!.y, pts[i + 1]!.x, pts[i + 1]!.y, lw, this.state.strokeStyle);
      }
      if (sp.closed) {
        this.strokeSegment(pts[pts.length - 1]!.x, pts[pts.length - 1]!.y, pts[0]!.x, pts[0]!.y, lw, this.state.strokeStyle);
      }
    }
  }

  clip(): void {
    let minX = this.width;
    let minY = this.height;
    let maxX = 0;
    let maxY = 0;
    let count = 0;
    for (const sp of this.subpaths) {
      for (const p of sp.points) {
        count += 1;
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
    }
    if (count > 0) {
      this.state.clip = {
        x0: Math.max(this.state.clip.x0, Math.floor(minX)),
        y0: Math.max(this.state.clip.y0, Math.floor(minY)),
        x1: Math.min(this.state.clip.x1, Math.ceil(maxX)),
        y1: Math.min(this.state.clip.y1, Math.ceil(maxY)),
      };
    }
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    const p0 = this.xform(x, y);
    const p1 = this.xform(x + w, y + h);
    const x0 = Math.max(0, Math.floor(Math.min(p0.x, p1.x)));
    const y0 = Math.max(0, Math.floor(Math.min(p0.y, p1.y)));
    const x1 = Math.min(this.width, Math.ceil(Math.max(p0.x, p1.x)));
    const y1 = Math.min(this.height, Math.ceil(Math.max(p0.y, p1.y)));
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        const idx = (py * this.width + px) * 4;
        this.data[idx] = 0;
        this.data[idx + 1] = 0;
        this.data[idx + 2] = 0;
        this.data[idx + 3] = 0;
      }
    }
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    this.beginPath();
    this.rect(x, y, w, h);
    this.fill();
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    this.beginPath();
    this.rect(x, y, w, h);
    this.stroke();
  }

  private measureAdvance(text: string): { width: number; fontPx: number } {
    const fontPx = parseFontPx(this.state.font);
    let width = 0;
    for (const ch of text) {
      width += isWideChar(ch) ? fontPx : fontPx * 0.58;
    }
    return { width, fontPx };
  }

  measureText(text: string): TextMetricsLike {
    const { width, fontPx } = this.measureAdvance(text);
    return {
      width,
      actualBoundingBoxAscent: fontPx * 0.8,
      actualBoundingBoxDescent: fontPx * 0.2,
    };
  }

  private drawGlyphRun(text: string, x: number, y: number, colorStyle: unknown): void {
    const { width, fontPx } = this.measureAdvance(text);
    if (!text || width <= 0) return;

    let startX = x;
    if (this.state.textAlign === 'center') startX -= width / 2;
    else if (this.state.textAlign === 'right' || this.state.textAlign === 'end') startX -= width;

    let topY = y;
    if (this.state.textBaseline === 'alphabetic') topY -= fontPx * 0.82;
    else if (this.state.textBaseline === 'middle') topY -= fontPx * 0.5;
    else if (this.state.textBaseline === 'bottom' || this.state.textBaseline === 'ideographic') topY -= fontPx;

    const c = this.samplePaint(colorStyle, x, y);
    if (c.a <= 0) return;

    let cursorX = startX;
    for (const ch of text) {
      const wide = isWideChar(ch);
      const adv = wide ? fontPx : fontPx * 0.58;
      const upper = ch.toUpperCase();
      const bitmap = FONT_5X7[upper];
      if (bitmap) {
        const cellW = Math.max(1, (adv * 0.82) / 5);
        const cellH = Math.max(1, (fontPx * 0.78) / 7);
        const gx0 = cursorX + adv * 0.09;
        const gy0 = topY + fontPx * 0.11;
        for (let row = 0; row < 7; row += 1) {
          const bits = bitmap[row]!;
          for (let col = 0; col < 5; col += 1) {
            if ((bits & (1 << (4 - col))) !== 0) {
              this.paintSolidRect(gx0 + col * cellW, gy0 + row * cellH, Math.ceil(cellW), Math.ceil(cellH), c);
            }
          }
        }
      } else if (!/\s/.test(ch)) {
        // Deterministic structural glyph silhouette for non-ASCII/CJK characters in pure-Node mode
        const cp = ch.codePointAt(0) ?? 0x4e00;
        const padX = adv * 0.14;
        const padY = fontPx * 0.14;
        const gw = Math.max(2, adv - padX * 2);
        const gh = Math.max(2, fontPx - padY * 2);
        const strokeT = Math.max(1.5, fontPx * 0.12);
        this.paintSolidRect(cursorX + padX, topY + padY, gw, strokeT, c);
        this.paintSolidRect(cursorX + padX, topY + padY + gh - strokeT, gw, strokeT, c);
        if ((cp & 1) === 0) {
          this.paintSolidRect(cursorX + padX, topY + padY, strokeT, gh, c);
          this.paintSolidRect(cursorX + padX + gw - strokeT, topY + padY, strokeT, gh, c);
        } else {
          this.paintSolidRect(cursorX + padX + gw * 0.44, topY + padY, strokeT, gh, c);
          this.paintSolidRect(cursorX + padX, topY + padY + gh * 0.45, gw, strokeT, c);
        }
      }
      cursorX += adv;
    }
  }

  private paintSolidRect(rx: number, ry: number, rw: number, rh: number, c: RgbaColor): void {
    const p0 = this.xform(rx, ry);
    const p1 = this.xform(rx + rw, ry + rh);
    const x0 = Math.max(this.state.clip.x0, Math.floor(Math.min(p0.x, p1.x)));
    const y0 = Math.max(this.state.clip.y0, Math.floor(Math.min(p0.y, p1.y)));
    const x1 = Math.min(this.state.clip.x1, Math.ceil(Math.max(p0.x, p1.x)));
    const y1 = Math.min(this.state.clip.y1, Math.ceil(Math.max(p0.y, p1.y)));
    const a = c.a / 255;
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        this.blendPixel(px, py, c.r, c.g, c.b, a);
      }
    }
  }

  fillText(text: string, x: number, y: number): void {
    this.drawGlyphRun(text, x, y, this.state.fillStyle);
  }

  strokeText(text: string, x: number, y: number): void {
    this.drawGlyphRun(text, x, y, this.state.strokeStyle);
  }

  createLinearGradient(x0: number, y0: number, x1: number, y1: number): GradientLike {
    const p0 = this.xform(x0, y0);
    const p1 = this.xform(x1, y1);
    return new PixelGradient('linear', [p0.x, p0.y, p1.x, p1.y]);
  }

  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): GradientLike {
    const p0 = this.xform(x0, y0);
    const p1 = this.xform(x1, y1);
    const scaleAvg = (Math.hypot(this.state.a, this.state.b) + Math.hypot(this.state.c, this.state.d)) * 0.5;
    return new PixelGradient('radial', [p0.x, p0.y, r0 * scaleAvg, p1.x, p1.y, r1 * scaleAvg]);
  }

  drawImage(image: unknown, dx: number, dy: number, dw?: number, dh?: number): void {
    if (!image || typeof image !== 'object') return;
    const src = image as { width?: number; height?: number; data?: Uint8ClampedArray | Uint8Array };
    if (!src.data || !src.width || !src.height) return;
    const targetW = Math.max(1, Math.round(dw ?? src.width));
    const targetH = Math.max(1, Math.round(dh ?? src.height));
    const p0 = this.xform(dx, dy);
    const p1 = this.xform(dx + targetW, dy + targetH);
    const x0 = Math.max(this.state.clip.x0, Math.floor(Math.min(p0.x, p1.x)));
    const y0 = Math.max(this.state.clip.y0, Math.floor(Math.min(p0.y, p1.y)));
    const x1 = Math.min(this.state.clip.x1, Math.ceil(Math.max(p0.x, p1.x)));
    const y1 = Math.min(this.state.clip.y1, Math.ceil(Math.max(p0.y, p1.y)));
    const spanX = Math.max(1, Math.abs(p1.x - p0.x));
    const spanY = Math.max(1, Math.abs(p1.y - p0.y));
    const ox = Math.min(p0.x, p1.x);
    const oy = Math.min(p0.y, p1.y);
    for (let py = y0; py < y1; py += 1) {
      const sy = Math.min(src.height - 1, Math.max(0, Math.floor(((py - oy) / spanY) * src.height)));
      for (let px = x0; px < x1; px += 1) {
        const sx = Math.min(src.width - 1, Math.max(0, Math.floor(((px - ox) / spanX) * src.width)));
        const sIdx = (sy * src.width + sx) * 4;
        this.blendPixel(
          px,
          py,
          src.data[sIdx]!,
          src.data[sIdx + 1]!,
          src.data[sIdx + 2]!,
          src.data[sIdx + 3]! / 255,
        );
      }
    }
  }

  getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray } {
    if (sx === 0 && sy === 0 && sw === this.width && sh === this.height) {
      return { data: new Uint8ClampedArray(this.data) };
    }
    const out = new Uint8ClampedArray(Math.max(0, sw * sh * 4));
    for (let y = 0; y < sh; y += 1) {
      const srcY = sy + y;
      if (srcY < 0 || srcY >= this.height) continue;
      for (let x = 0; x < sw; x += 1) {
        const srcX = sx + x;
        if (srcX < 0 || srcX >= this.width) continue;
        const sIdx = (srcY * this.width + srcX) * 4;
        const dIdx = (y * sw + x) * 4;
        out[dIdx] = this.data[sIdx]!;
        out[dIdx + 1] = this.data[sIdx + 1]!;
        out[dIdx + 2] = this.data[sIdx + 2]!;
        out[dIdx + 3] = this.data[sIdx + 3]!;
      }
    }
    return { data: out };
  }

  putImageData(imageData: unknown, dx: number, dy: number): void {
    if (!imageData || typeof imageData !== 'object') return;
    const src = imageData as { width?: number; height?: number; data?: Uint8ClampedArray };
    if (!src.data || !src.width || !src.height) return;
    for (let y = 0; y < src.height; y += 1) {
      const ty = dy + y;
      if (ty < 0 || ty >= this.height) continue;
      for (let x = 0; x < src.width; x += 1) {
        const tx = dx + x;
        if (tx < 0 || tx >= this.width) continue;
        const sIdx = (y * src.width + x) * 4;
        const dIdx = (ty * this.width + tx) * 4;
        this.data[dIdx] = src.data[sIdx]!;
        this.data[dIdx + 1] = src.data[sIdx + 1]!;
        this.data[dIdx + 2] = src.data[sIdx + 2]!;
        this.data[dIdx + 3] = src.data[sIdx + 3]!;
      }
    }
  }
}

// ── Native Canvas2D / OffscreenCanvas Detection ──────────────────────────────

export function hasNativeCanvas2D(): boolean {
  if (typeof OffscreenCanvas !== 'undefined') return true;
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') return true;
  return false;
}

function makeLazyNativeSurface(
  width: number,
  height: number,
  canvas: unknown,
  ctx: { getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray } },
): RgbaSurface {
  let cached: Uint8ClampedArray | undefined;
  const surface = {
    width,
    height,
    premultiplied: false,
    gpuSource: canvas,
  } as RgbaSurface;
  Object.defineProperty(surface, 'data', {
    enumerable: true,
    configurable: true,
    get(): Uint8ClampedArray {
      if (!cached) {
        cached = ctx.getImageData(0, 0, width, height).data;
      }
      return cached;
    },
  });
  return surface;
}

export function createSurfaceCanvas(width: number, height: number): SurfaceCanvas {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      return {
        width: w,
        height: h,
        isNativeCanvas2D: true,
        ctx: ctx as unknown as Canvas2DContextLike,
        rawCanvas: canvas,
        toRgbaSurface: () => makeLazyNativeSurface(w, h, canvas, ctx),
      };
    }
  }

  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      return {
        width: w,
        height: h,
        isNativeCanvas2D: true,
        ctx: ctx as unknown as Canvas2DContextLike,
        rawCanvas: canvas,
        toRgbaSurface: () => makeLazyNativeSurface(w, h, canvas, ctx),
      };
    }
  }

  const pixelCtx = new PixelCanvas2D(w, h);
  return {
    width: w,
    height: h,
    isNativeCanvas2D: false,
    ctx: pixelCtx,
    rawCanvas: { width: w, height: h, data: pixelCtx.data },
    toRgbaSurface: () => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(pixelCtx.data),
      premultiplied: false,
    }),
  };
}

// ── Typography Drawing Helpers (with manual letterSpacing & outer stroke) ───

export function setCanvasFont(
  ctx: Canvas2DContextLike,
  opts: {
    fontStyle?: 'normal' | 'italic' | 'oblique';
    fontWeight?: number | string;
    fontSize: number;
    fontFamily: string;
    letterSpacing?: number;
  },
): void {
  const style = opts.fontStyle && opts.fontStyle !== 'normal' ? `${opts.fontStyle} ` : '';
  const weight = opts.fontWeight ?? 400;
  const size = Math.max(1, opts.fontSize);
  ctx.font = `${style}${weight} ${size}px ${opts.fontFamily}`;
  if (typeof ctx.letterSpacing === 'string') {
    ctx.letterSpacing = `${opts.letterSpacing ?? 0}px`;
  }
}

const MAX_MEASURE_TEXT_CACHE = 4096;
const measureTextWidthCache = new Map<string, number>();

export function clearMeasureTextWidthCache(): void {
  measureTextWidthCache.clear();
}

export function measureTextWithSpacing(
  ctx: Canvas2DContextLike,
  text: string,
  letterSpacing = 0,
): number {
  if (!text) return 0;
  const fontKey = typeof ctx.font === 'string' ? ctx.font : '';
  const hasNativeLs = typeof ctx.letterSpacing === 'string';
  const cacheable = Boolean(fontKey) && text.length <= 256;
  const cacheKey = cacheable ? `${fontKey}|${hasNativeLs ? 1 : 0}|${letterSpacing}|${text}` : '';
  if (cacheable) {
    const hit = measureTextWidthCache.get(cacheKey);
    if (hit !== undefined) {
      // Promote to MRU slot for true LRU eviction.
      measureTextWidthCache.delete(cacheKey);
      measureTextWidthCache.set(cacheKey, hit);
      return hit;
    }
  }
  let width: number;
  if (!letterSpacing || Math.abs(letterSpacing) < 1e-3 || hasNativeLs) {
    width = ctx.measureText(text).width;
  } else {
    const chars = Array.from(text);
    let total = 0;
    for (let i = 0; i < chars.length; i += 1) {
      total += ctx.measureText(chars[i]!).width;
      if (i < chars.length - 1) total += letterSpacing;
    }
    width = Math.max(0, total);
  }
  if (cacheable) {
    if (measureTextWidthCache.size >= MAX_MEASURE_TEXT_CACHE) {
      const oldest = measureTextWidthCache.keys().next().value;
      if (oldest !== undefined) measureTextWidthCache.delete(oldest);
    }
    measureTextWidthCache.set(cacheKey, width);
  }
  return width;
}

/**
 * Draw text with optional clean outer stroke (stroke drawn BEFORE fill so stroke
 * never eats glyph interiors) and consistent manual letterSpacing fallback.
 */
export function drawStyledText(
  ctx: Canvas2DContextLike,
  text: string,
  x: number,
  y: number,
  opts: {
    fillColor: string;
    strokeColor?: string;
    strokeWidth?: number;
    strokeOpacity?: number;
    letterSpacing?: number;
    shadowColor?: string;
    shadowBlur?: number;
    shadowOffsetX?: number;
    shadowOffsetY?: number;
  },
): void {
  if (!text) return;
  const ls = opts.letterSpacing ?? 0;
  const needsManualSpacing = Math.abs(ls) > 1e-3 && typeof ctx.letterSpacing !== 'string';
  const strokeW = Math.max(0, opts.strokeWidth ?? 0);
  const strokeAlpha = Math.max(0, Math.min(1, opts.strokeOpacity ?? 1));

  const renderPass = (mode: 'stroke' | 'fill') => {
    if (!needsManualSpacing) {
      if (mode === 'stroke') ctx.strokeText(text, x, y);
      else ctx.fillText(text, x, y);
      return;
    }
    const chars = Array.from(text);
    const totalW = measureTextWithSpacing(ctx, text, ls);
    let cursorX = x;
    if (ctx.textAlign === 'center') cursorX -= totalW / 2;
    else if (ctx.textAlign === 'right' || ctx.textAlign === 'end') cursorX -= totalW;

    ctx.save();
    ctx.textAlign = 'left';
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i]!;
      if (mode === 'stroke') ctx.strokeText(ch, cursorX, y);
      else ctx.fillText(ch, cursorX, y);
      cursorX += measureTextWithSpacing(ctx, ch, 0) + ls;
    }
    ctx.restore();
  };

  // Pass 1: Outer stroke (with shadow if stroke is active, so shadow sits behind stroke)
  if (strokeW > 0 && strokeAlpha > 0 && opts.strokeColor) {
    ctx.save();
    ctx.strokeStyle = cssColorWithAlpha(opts.strokeColor, strokeAlpha);
    ctx.lineWidth = strokeW * 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.miterLimit = 2;
    if (opts.shadowColor && ((opts.shadowBlur ?? 0) > 0 || (opts.shadowOffsetX ?? 0) !== 0 || (opts.shadowOffsetY ?? 0) !== 0)) {
      ctx.shadowColor = opts.shadowColor;
      ctx.shadowBlur = opts.shadowBlur ?? 0;
      ctx.shadowOffsetX = opts.shadowOffsetX ?? 0;
      ctx.shadowOffsetY = opts.shadowOffsetY ?? 0;
    }
    renderPass('stroke');
    ctx.restore();
  }

  // Pass 2: Clean glyph fill on top (with shadow only when no stroke drew the shadow)
  ctx.save();
  ctx.fillStyle = opts.fillColor;
  if (strokeW <= 0 && opts.shadowColor && ((opts.shadowBlur ?? 0) > 0 || (opts.shadowOffsetX ?? 0) !== 0 || (opts.shadowOffsetY ?? 0) !== 0)) {
    ctx.shadowColor = opts.shadowColor;
    ctx.shadowBlur = opts.shadowBlur ?? 0;
    ctx.shadowOffsetX = opts.shadowOffsetX ?? 0;
    ctx.shadowOffsetY = opts.shadowOffsetY ?? 0;
  } else {
    ctx.shadowColor = 'rgba(0,0,0,0)';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  }
  renderPass('fill');
  ctx.restore();
}
