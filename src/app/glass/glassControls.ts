// Liquid-glass controls: a travelling glass lens under segmented tabs, and slider / switch
// thumbs that swell into refractive glass while held. Drawn by the shared WebGL2 engine
// (glassRenderer.ts). Native DOM elements keep all keyboard, form, and accessibility
// behaviour; gracefully falls back to CSS styling when WebGL2 is unavailable.

import { getGlassEngine, type GlassEngine, type GlassView, type LensFrame } from './glassRenderer';
import { GLIDE, PRESS, TRAVEL, clamp, lerp, stepSpring, type Spring } from './springs';

export const GLASS_TABS_SELECTOR = [
  '.zrjd-library-rail',
  '.zrjd-insp-tabs',
  '.zrjd-insp-segmented',
  '.zrjd-skin-picker-mode-group',
  '.zrjd-skin-picker-lang-group',
].join(', ');

export const GLASS_RANGE_SELECTOR =
  '.zrjd-slider-row input[type="range"], .zrjd-field input[type="range"], input[type="range"].zrjd-insp-range';
export const GLASS_SWITCH_SELECTOR =
  'input.zrjd-switch[type="checkbox"], input.cc-switch[type="checkbox"]';
export const GLASS_SURFACE_SELECTOR = '.zrjd-topbar, .zrjd-panel, .zrjd-btn, .zrjd-modal';
export const GLASS_CONTROL_SELECTOR = `${GLASS_TABS_SELECTOR}, ${GLASS_RANGE_SELECTOR}, ${GLASS_SWITCH_SELECTOR}`;
const SELECTED_SELECTOR = '[aria-selected="true"], [aria-pressed="true"], .active, .is-active';

type Rgba = readonly [number, number, number, number];

let scratchCtx: CanvasRenderingContext2D | null | undefined;
function getScratch(): CanvasRenderingContext2D | null {
  if (scratchCtx !== undefined) return scratchCtx;
  if (typeof document === 'undefined') {
    scratchCtx = null;
    return null;
  }
  try {
    scratchCtx = document.createElement('canvas').getContext('2d');
  } catch {
    scratchCtx = null;
  }
  return scratchCtx;
}

/** Parse any CSS colour the browser understands into 0-255 rgb + 0-1 alpha. */
export function parseCssColor(value: string): Rgba {
  const scratch = getScratch();
  if (!scratch || !value) return [0, 0, 0, 0];
  scratch.fillStyle = '#000000';
  scratch.fillStyle = value;
  const out = scratch.fillStyle as string;
  if (out.startsWith('#')) {
    const hex = out.length === 4 ? out.replace(/./g, (c, i) => (i ? c + c : c)) : out;
    const n = parseInt(hex.slice(1, 7), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const nums = out.match(/-?\d*\.?\d+/g)?.map(Number) ?? [];
  if (out.startsWith('color(')) {
    return [
      Math.round((nums[0] ?? 0) * 255),
      Math.round((nums[1] ?? 0) * 255),
      Math.round((nums[2] ?? 0) * 255),
      nums[3] ?? 1,
    ];
  }
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 1];
}

/** Compute the switch track rgba() color from `--cc-ink-rgb`, accent colour, and spring position `pos` (0 = off, 1 = on). */
export function switchTrackColor(inkRgb: string, accent: Rgba, pos: number): string {
  const inkNums = inkRgb.split(',').map((n) => Number(n.trim()));
  const t = clamp(pos, 0, 1);
  const mix = (i: 0 | 1 | 2): number => Math.round(lerp(inkNums[i] ?? 128, accent[i], t));
  const alpha = lerp(0.24, 1, t);
  return `rgba(${mix(0)}, ${mix(1)}, ${mix(2)}, ${alpha})`;
}

interface ThemePaintCache {
  inkRgb: string;
  accent: Rgba;
  key: string;
}

let themeCache: ThemePaintCache | null = null;
function invalidateThemeCache(): void {
  themeCache = null;
}
function getThemeColors(): { inkRgb: string; accent: Rgba } {
  if (typeof document === 'undefined') return { inkRgb: '242,242,247', accent: [77, 168, 255, 1] };
  const ds = document.documentElement.dataset;
  const key = `${ds.skin ?? ''}|${ds.theme ?? ''}|${ds.ccSkin ?? ''}`;
  if (themeCache && themeCache.key === key) return themeCache;
  const cs = getComputedStyle(document.documentElement);
  const inkRgb = cs.getPropertyValue('--cc-ink-rgb').trim() || '128,128,128';
  const accent = parseCssColor(cs.getPropertyValue('--cc-accent').trim() || '#4da8ff');
  themeCache = { inkRgb, accent, key };
  return themeCache;
}

const dprNow = (): number =>
  typeof window === 'undefined' ? 1 : Math.min(2, Math.max(1, window.devicePixelRatio || 1));
const rgbString = (c: Rgba, alpha = c[3]): string => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha})`;

function resolveIsLightMode(themeMode?: 'dark' | 'light'): boolean {
  if (themeMode) return themeMode === 'light';
  if (typeof document === 'undefined') return false;
  const { dataset } = document.documentElement;
  return dataset.theme === 'light' || dataset.ccSkinMode === 'light';
}

abstract class ViewBase<M = unknown> implements GlassView {
  readonly canvas = document.createElement('canvas');
  readonly ctx: CanvasRenderingContext2D | null;
  readonly back = document.createElement('canvas');
  readonly backCtx: CanvasRenderingContext2D | null;
  backDirty = true;
  dirty = true;
  protected paintDirty = true;
  texture: WebGLTexture | null = null;
  cssW = 0;
  cssH = 0;
  dpr = 1;
  protected lastLeft = '';
  protected lastTop = '';
  protected disabled = false;
  protected readonly getThemeMode: () => 'dark' | 'light' | undefined;

  constructor(overlay: 'under' | 'over', getThemeMode: () => 'dark' | 'light' | undefined) {
    this.getThemeMode = getThemeMode;
    this.canvas.className = `cc-gl-canvas cc-gl-canvas--${overlay}`;
    this.canvas.setAttribute('aria-hidden', 'true');
    this.canvas.style.position = 'absolute';
    this.canvas.style.pointerEvents = 'none';
    this.canvas.style.zIndex = overlay === 'under' ? '0' : '2';
    this.ctx = this.canvas.getContext('2d');
    this.backCtx = this.back.getContext('2d');
  }

  protected isLight(): boolean {
    return resolveIsLightMode(this.getThemeMode());
  }

  protected setPosition(leftPx: number, topPx: number): void {
    const l = `${leftPx}px`;
    const t = `${topPx}px`;
    if (l !== this.lastLeft) {
      this.lastLeft = l;
      this.canvas.style.left = l;
    }
    if (t !== this.lastTop) {
      this.lastTop = t;
      this.canvas.style.top = t;
    }
  }

  setSize(width: number, height: number): boolean {
    const w = Math.max(0, Math.ceil(width));
    const h = Math.max(0, Math.ceil(height));
    const dpr = dprNow();
    if (w === this.cssW && h === this.cssH && dpr === this.dpr) return false;
    this.cssW = w;
    this.cssH = h;
    this.dpr = dpr;
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.back.width = this.canvas.width;
    this.back.height = this.canvas.height;
    this.paintDirty = true;
    this.backDirty = true;
    this.dirty = true;
    return true;
  }

  protected beginBack(): CanvasRenderingContext2D | null {
    const ctx = this.backCtx;
    if (!ctx) return null;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.back.width, this.back.height);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.paintDirty = false;
    this.backDirty = true;
    return ctx;
  }

  invalidate(): void {
    this.paintDirty = true;
    this.backDirty = true;
    this.dirty = true;
  }

  measure(): void {
    this.applyMeasure(this.readMeasure());
  }

  abstract readMeasure(): M | null;
  abstract applyMeasure(measured: M | null): void;
  abstract hasStateChanged(): boolean;
  abstract step(dt: number, reducedMotion: boolean): boolean;
  abstract frame(): LensFrame | null;
}

// ── Segmented tabs: the selection is a glass lens that travels and swells ─────────────

const TABS_PAD = 10;

interface TabsMeasure {
  w: number;
  h: number;
  selectedEl: HTMLElement | null;
  cx: number;
  cy: number;
  selW: number;
  selH: number;
  radius: number;
}

class TabsView extends ViewBase<TabsMeasure> {
  private readonly cx: Spring = { x: 0, v: 0 };
  private readonly width: Spring = { x: 0, v: 0 };
  private readonly press: Spring = { x: 0, v: 0 };
  private target: { cx: number; cy: number; w: number; h: number; radius: number } | null = null;
  private lastSelectedEl: HTMLElement | null = null;
  private cachedSelectedRadius = 0;
  private placed = false;
  held = false;
  private readonly host: HTMLElement;

  constructor(host: HTMLElement, getThemeMode: () => 'dark' | 'light' | undefined) {
    super('under', getThemeMode);
    this.host = host;
  }

  private findSelected(): HTMLElement | null {
    for (const el of this.host.children) {
      if (el instanceof HTMLElement && el !== this.canvas && el.matches(SELECTED_SELECTOR)) {
        return el;
      }
    }
    return null;
  }

  readMeasure(): TabsMeasure | null {
    const host = this.host;
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (w < 4 || h < 4) return null;
    const selected = this.findSelected();
    if (!selected || selected.offsetWidth < 4) {
      return { w, h, selectedEl: null, cx: 0, cy: 0, selW: 0, selH: 0, radius: 0 };
    }
    let radiusRaw = this.cachedSelectedRadius;
    if (selected !== this.lastSelectedEl || w !== this.cssW - TABS_PAD * 2) {
      radiusRaw = parseFloat(getComputedStyle(selected).borderTopLeftRadius) || 0;
      this.cachedSelectedRadius = radiusRaw;
    }
    const scrollOffset = host.scrollLeft || 0;
    const selW = selected.offsetWidth;
    const selH = selected.offsetHeight;
    return {
      w,
      h,
      selectedEl: selected,
      cx: selected.offsetLeft - scrollOffset + selW / 2 + TABS_PAD,
      cy: selected.offsetTop + selH / 2 + TABS_PAD,
      selW,
      selH,
      radius: Math.min(radiusRaw, selH / 2) || selH / 2,
    };
  }

  applyMeasure(m: TabsMeasure | null): void {
    if (!m) {
      this.target = null;
      this.lastSelectedEl = null;
      return;
    }
    this.setSize(m.w + TABS_PAD * 2, m.h + TABS_PAD * 2);
    this.setPosition(-TABS_PAD, -TABS_PAD);
    if (!m.selectedEl) {
      this.target = null;
      this.lastSelectedEl = null;
      this.dirty = true;
      return;
    }
    this.lastSelectedEl = m.selectedEl;
    const next = {
      cx: m.cx,
      cy: m.cy,
      w: m.selW,
      h: m.selH,
      radius: m.radius,
    };
    const changed =
      !this.target ||
      Math.abs(next.cx - this.target.cx) > 0.5 ||
      Math.abs(next.w - this.target.w) > 0.5;
    this.target = next;
    if (!this.placed) {
      this.cx.x = next.cx;
      this.width.x = next.w;
      this.placed = true;
    }
    if (changed) this.paintDirty = true;
    this.dirty = true;
  }

  hasStateChanged(): boolean {
    return this.findSelected() !== this.lastSelectedEl;
  }

  private paintBackdrop(): void {
    const ctx = this.beginBack();
    if (!ctx) return;
    const host = this.host;
    const hostW = host.clientWidth;
    const hostH = host.clientHeight;
    const style = getComputedStyle(host);
    const track = parseCssColor(style.backgroundColor);
    const radius = Math.min(
      parseFloat(style.borderTopLeftRadius) || hostH / 2,
      hostH / 2,
    );
    if (track[3] > 0) {
      ctx.fillStyle = rgbString(track);
      ctx.beginPath();
      ctx.roundRect(TABS_PAD, TABS_PAD, hostW, hostH, radius);
      ctx.fill();
    }
    ctx.textBaseline = 'alphabetic';
    const scrollOffset = host.scrollLeft || 0;
    for (const child of host.children) {
      if (!(child instanceof HTMLElement) || child === this.canvas) continue;
      // 选中项的文字由真实按钮自己显示；再画进玻璃背景会因折射出现重影
      if (child.matches(SELECTED_SELECTOR)) continue;
      const text = child.textContent?.trim();
      if (!text) continue;
      const cs = getComputedStyle(child);
      const color = parseCssColor(cs.color);
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      ctx.fillStyle = rgbString(color, color[3] * 0.7);
      const m = ctx.measureText(text);
      const x = child.offsetLeft - scrollOffset + (child.offsetWidth - m.width) / 2 + TABS_PAD;
      const y =
        child.offsetTop +
        child.offsetHeight / 2 +
        TABS_PAD +
        (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
      ctx.fillText(text, x, y);
    }
  }

  step(dt: number, reduced: boolean): boolean {
    const t = this.target;
    if (!t) return false;
    if (this.paintDirty) this.paintBackdrop();
    const prevCx = this.cx.x;
    const prevWidth = this.width.x;
    const prevPress = this.press.x;
    const travelling = Math.abs(this.cx.x - t.cx) > 1 || Math.abs(this.width.x - t.w) > 1;
    const pressTarget = this.held || travelling ? 1 : 0;
    if (reduced) {
      this.cx.x = t.cx;
      this.width.x = t.w;
      this.press.x = this.held ? 1 : 0;
      if (this.cx.x !== prevCx || this.width.x !== prevWidth || this.press.x !== prevPress) {
        this.dirty = true;
      }
      return false;
    }
    const a = stepSpring(this.cx, t.cx, TRAVEL.omega, TRAVEL.zeta, dt);
    const b = stepSpring(this.width, t.w, TRAVEL.omega, TRAVEL.zeta, dt);
    const c = stepSpring(this.press, pressTarget, PRESS.omega, PRESS.zeta, dt);
    if (this.cx.x !== prevCx || this.width.x !== prevWidth || this.press.x !== prevPress) {
      this.dirty = true;
    }
    return a || b || c;
  }

  frame(): LensFrame | null {
    const t = this.target;
    if (!t) return null;
    if (this.paintDirty) this.paintBackdrop();
    const p = clamp(this.press.x, -0.1, 1.1);
    const pc = clamp(p, 0, 1);
    const light = this.isLight();
    const hx = (this.width.x / 2) * (1 + 0.1 * p);
    const hy = Math.min((t.h / 2) * (1 + 0.3 * p), this.cssH / 2 - 1);
    return {
      cx: this.cx.x,
      cy: t.cy,
      hx: Math.min(hx, this.cssW / 2 - 1),
      hy,
      radius: Math.min(t.radius * (1 + 0.4 * pc), hy),
      bevel: lerp(Math.min(hy * 0.8, 9), Math.min(hy, 14), pc),
      refract: lerp(2.5, 11, pc),
      dispersion: lerp(0.05, 0.12, pc),
      frost: lerp(light ? 0.55 : 0.8, 0.2, pc),
      tintAlpha: lerp(light ? 0.96 : 0.22, light ? 0.35 : 0.08, pc),
      tint: light ? [1, 1, 1] : [0.86, 0.9, 1],
      rim: light ? 0.55 : 0.5,
      shadow: lerp(light ? 0.12 : 0.28, 0.32, pc),
      shadowSoft: lerp(3, 8, pc),
      shadowOffset: lerp(1, 4, pc),
      full: false,
    };
  }
}

// ── Range slider: flat white pill at rest, clear swelling lens while held ─────────────

const RANGE_PAD_X = 18;
const RANGE_PAD_Y = 16;
const REST_THUMB = { hx: 11, hy: 6.5 };
const HELD_THUMB = { hx: 21, hy: 14 };

interface RangeMeasure {
  w: number;
  h: number;
  left: number;
  top: number;
  disabled: boolean;
  fraction: number;
}

class RangeView extends ViewBase<RangeMeasure> {
  private readonly pos: Spring = { x: 0, v: 0 };
  private readonly press: Spring = { x: 0, v: 0 };
  private fraction = 0;
  private placed = false;
  held = false;
  private readonly input: HTMLInputElement;

  constructor(input: HTMLInputElement, getThemeMode: () => 'dark' | 'light' | undefined) {
    super('over', getThemeMode);
    this.input = input;
  }

  private computeFraction(): number {
    const min = Number(this.input.min || 0);
    const max = Number(this.input.max || 100);
    return max > min ? clamp((Number(this.input.value) - min) / (max - min), 0, 1) : 0;
  }

  readMeasure(): RangeMeasure | null {
    const input = this.input;
    const w = input.offsetWidth;
    const h = input.offsetHeight;
    return {
      w,
      h,
      left: input.offsetLeft - RANGE_PAD_X,
      top: input.offsetTop - RANGE_PAD_Y,
      disabled: input.disabled,
      fraction: this.computeFraction(),
    };
  }

  applyMeasure(m: RangeMeasure | null): void {
    if (!m) return;
    if (this.disabled !== m.disabled) {
      this.disabled = m.disabled;
      this.canvas.style.opacity = m.disabled ? '0.45' : '1';
    }
    if (m.w < 8) return;
    const sized = this.setSize(m.w + RANGE_PAD_X * 2, m.h + RANGE_PAD_Y * 2);
    this.setPosition(m.left, m.top);
    let stateChanged = false;
    if (m.fraction !== this.fraction || !this.placed) {
      this.fraction = m.fraction;
      stateChanged = true;
      if (!this.placed) {
        this.pos.x = m.fraction;
        this.placed = true;
      }
    }
    if (sized || stateChanged) {
      this.paintDirty = true;
      this.dirty = true;
    }
  }

  hasStateChanged(): boolean {
    return this.disabled !== this.input.disabled || this.computeFraction() !== this.fraction;
  }

  private thumbCenter(frac: number): number {
    const travel = this.cssW - RANGE_PAD_X * 2 - REST_THUMB.hx * 2;
    return RANGE_PAD_X + REST_THUMB.hx + clamp(frac, 0, 1) * travel;
  }

  private paintBackdrop(): void {
    const ctx = this.beginBack();
    if (!ctx) return;
    const { inkRgb, accent } = getThemeColors();
    const trackH = 4;
    const y = this.cssH / 2 - trackH / 2;
    const x0 = RANGE_PAD_X;
    const len = this.cssW - RANGE_PAD_X * 2;
    ctx.fillStyle = `rgba(${inkRgb}, ${this.isLight() ? 0.22 : 0.2})`;
    ctx.beginPath();
    ctx.roundRect(x0, y, len, trackH, trackH / 2);
    ctx.fill();
    ctx.fillStyle = rgbString(accent);
    ctx.beginPath();
    ctx.roundRect(x0, y, Math.max(trackH, this.thumbCenter(this.pos.x) - x0), trackH, trackH / 2);
    ctx.fill();
  }

  step(dt: number, reduced: boolean): boolean {
    const prevPos = this.pos.x;
    const prevPress = this.press.x;
    if (reduced) {
      this.pos.x = this.fraction;
      this.press.x = this.held ? 1 : 0;
      if (this.pos.x !== prevPos) this.paintDirty = true;
      if (this.pos.x !== prevPos || this.press.x !== prevPress) this.dirty = true;
      return false;
    }
    const a = stepSpring(this.pos, this.fraction, GLIDE.omega, GLIDE.zeta, dt);
    const b = stepSpring(this.press, this.held ? 1 : 0, PRESS.omega, PRESS.zeta, dt);
    if (a || this.pos.x !== prevPos) this.paintDirty = true;
    if (this.pos.x !== prevPos || this.press.x !== prevPress) this.dirty = true;
    return a || b;
  }

  frame(): LensFrame | null {
    if (this.cssW < 8) return null;
    if (this.paintDirty) this.paintBackdrop();
    const p = clamp(this.press.x, -0.12, 1.15);
    const pc = clamp(p, 0, 1);
    const light = this.isLight();
    const hx = lerp(REST_THUMB.hx, HELD_THUMB.hx, p);
    const hy = Math.min(lerp(REST_THUMB.hy, HELD_THUMB.hy, p), this.cssH / 2 - 1);
    const center = clamp(this.thumbCenter(this.pos.x) - 5 * pc, hx + 1, this.cssW - hx - 1);
    return {
      cx: center,
      cy: this.cssH / 2,
      hx,
      hy,
      radius: hy,
      bevel: lerp(5, 11, pc),
      refract: lerp(3, 13, pc),
      dispersion: lerp(0.04, 0.12, pc),
      frost: lerp(1, 0, pc),
      tintAlpha: lerp(0.97, light ? 0.1 : 0.08, pc),
      tint: [1, 1, 1],
      rim: lerp(0.35, 0.65, pc),
      shadow: lerp(0.28, 0.36, pc),
      shadowSoft: lerp(3, 7, pc),
      shadowOffset: lerp(1.5, 4, pc),
      full: true,
    };
  }
}

// ── Switch: the knob is a white pill that swells into glass while it crosses ──────────

const SWITCH_PAD = 14;

interface SwitchMeasure {
  w: number;
  h: number;
  left: number;
  top: number;
  disabled: boolean;
  checked: boolean;
}

class SwitchView extends ViewBase<SwitchMeasure> {
  private readonly pos: Spring = { x: 0, v: 0 };
  private readonly press: Spring = { x: 0, v: 0 };
  private on = false;
  private placed = false;
  held = false;
  private readonly input: HTMLInputElement;

  constructor(input: HTMLInputElement, getThemeMode: () => 'dark' | 'light' | undefined) {
    super('over', getThemeMode);
    this.input = input;
  }

  readMeasure(): SwitchMeasure | null {
    const input = this.input;
    return {
      w: input.offsetWidth,
      h: input.offsetHeight,
      left: input.offsetLeft - SWITCH_PAD,
      top: input.offsetTop - SWITCH_PAD,
      disabled: input.disabled,
      checked: input.checked,
    };
  }

  applyMeasure(m: SwitchMeasure | null): void {
    if (!m) return;
    if (this.disabled !== m.disabled) {
      this.disabled = m.disabled;
      this.canvas.style.opacity = m.disabled ? '0.45' : '1';
    }
    if (m.w < 8 || m.h < 8) return;
    const sized = this.setSize(m.w + SWITCH_PAD * 2, m.h + SWITCH_PAD * 2);
    this.setPosition(m.left, m.top);
    let stateChanged = false;
    if (m.checked !== this.on || !this.placed) {
      this.on = m.checked;
      stateChanged = true;
      if (!this.placed) {
        this.pos.x = m.checked ? 1 : 0;
        this.placed = true;
      }
    }
    if (sized || stateChanged) {
      this.paintDirty = true;
      this.dirty = true;
    }
  }

  hasStateChanged(): boolean {
    return this.disabled !== this.input.disabled || this.on !== this.input.checked;
  }

  private geometry() {
    const w = this.cssW - SWITCH_PAD * 2;
    const h = this.cssH - SWITCH_PAD * 2;
    const knobH = h - 4;
    const knobW = Math.min(knobH * 1.45, w - 4);
    return { w, h, knobH, knobW, travel: w - knobW - 4 };
  }

  private paintBackdrop(): void {
    const ctx = this.beginBack();
    if (!ctx) return;
    const g = this.geometry();
    const { inkRgb, accent } = getThemeColors();
    ctx.fillStyle = switchTrackColor(inkRgb, accent, this.pos.x);
    ctx.beginPath();
    ctx.roundRect(SWITCH_PAD, SWITCH_PAD, g.w, g.h, g.h / 2);
    ctx.fill();
  }

  step(dt: number, reduced: boolean): boolean {
    const target = this.on ? 1 : 0;
    const prevPos = this.pos.x;
    const prevPress = this.press.x;
    const travelling = Math.abs(this.pos.x - target) > 0.08;
    if (reduced) {
      this.pos.x = target;
      this.press.x = this.held ? 1 : 0;
      if (this.pos.x !== prevPos) this.paintDirty = true;
      if (this.pos.x !== prevPos || this.press.x !== prevPress) this.dirty = true;
      return false;
    }
    const a = stepSpring(this.pos, target, 15, 0.7, dt);
    const b = stepSpring(this.press, this.held || travelling ? 1 : 0, PRESS.omega, PRESS.zeta, dt);
    if (a || this.pos.x !== prevPos) this.paintDirty = true;
    if (this.pos.x !== prevPos || this.press.x !== prevPress) this.dirty = true;
    return a || b;
  }

  frame(): LensFrame | null {
    if (this.cssW < 8) return null;
    if (this.paintDirty) this.paintBackdrop();
    const g = this.geometry();
    const p = clamp(this.press.x, -0.12, 1.15);
    const pc = clamp(p, 0, 1);
    const light = this.isLight();
    const hx = (g.knobW / 2) * lerp(1, 1.5, p);
    const hy = Math.min((g.knobH / 2) * lerp(1, 1.5, p), this.cssH / 2 - 1);
    const center = SWITCH_PAD + 2 + g.knobW / 2 + clamp(this.pos.x, -0.05, 1.05) * g.travel;
    return {
      cx: clamp(center, hx + 1, this.cssW - hx - 1),
      cy: this.cssH / 2,
      hx,
      hy,
      radius: hy,
      bevel: lerp(4, 9, pc),
      refract: lerp(2, 11, pc),
      dispersion: lerp(0.04, 0.11, pc),
      frost: lerp(1, 0, pc),
      tintAlpha: lerp(0.98, light ? 0.1 : 0.08, pc),
      tint: [1, 1, 1],
      rim: lerp(0.3, 0.6, pc),
      shadow: lerp(0.3, 0.38, pc),
      shadowSoft: lerp(2.5, 6, pc),
      shadowOffset: lerp(1.2, 3, pc),
      full: true,
    };
  }
}

// ── Manager ───────────────────────────────────────────────────────────────────────────

type ControlKind = 'tabs' | 'range' | 'switch';

interface Entry {
  host: HTMLElement;
  view: ViewBase & { held: boolean };
  restoreParent?: () => void;
  teardown: () => void;
}

interface PendingEnhance {
  host: HTMLElement;
  kind: ControlKind;
}

interface PreparedEnhance {
  host: HTMLElement;
  kind: ControlKind;
  posTarget: HTMLElement;
  needsRelativePos: boolean;
  view: ViewBase & { held: boolean };
  measured: unknown;
}

const MAX_ENHANCE_PER_FRAME = 3;
const ENHANCE_FRAME_BUDGET_MS = 5;

export interface GlassControlsOptions {
  enabled?: boolean;
  themeMode?: 'dark' | 'light';
}

export function initGlassControls(options?: GlassControlsOptions): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};

  const entries = new Map<Element, Entry>();
  const queuedHosts = new Set<Element>();
  const pendingQueue: PendingEnhance[] = [];
  let engine: GlassEngine | null = null;
  let active = false;
  let bodyObserver: MutationObserver | null = null;
  let timer = 0;
  let scanRaf = 0;
  const mqlTransparency =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-transparency: reduce)')
      : null;
  const mqlContrast =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-contrast: more)')
      : null;

  const getThemeMode = (): 'dark' | 'light' | undefined => options?.themeMode;

  const wanted = (): boolean => {
    const skinEnabled =
      options?.enabled !== undefined
        ? options.enabled
        : document.documentElement.dataset.skin === 'liquid-glass' ||
          document.documentElement.dataset.ccSkinFamily === 'liquid-glass';
    return skinEnabled && !mqlTransparency?.matches && !mqlContrast?.matches;
  };

  const bindEnhancedView = (item: PreparedEnhance): void => {
    const { host, kind, posTarget, needsRelativePos, view, measured } = item;
    if (!engine || entries.has(host) || !host.isConnected) return;

    // Pure DOM write phase (zero layout reads after writes)
    let restoreParent: (() => void) | undefined;
    if (needsRelativePos) {
      posTarget.style.position = 'relative';
      restoreParent = () => {
        posTarget.style.position = '';
      };
    }

    view.canvas.dataset.glFor = kind;
    host.dataset.ccGl = kind;
    if (kind === 'tabs') host.prepend(view.canvas);
    else host.insertAdjacentElement('afterend', view.canvas);
    view.applyMeasure(measured as never);

    const press = (value: boolean) => () => {
      if (view.held === value) return;
      view.held = value;
      view.dirty = true;
      engine?.wake();
    };
    const down = press(true);
    const up = press(false);
    const pointerDown = () => {
      if (!(host as HTMLInputElement).disabled) down();
    };
    host.addEventListener('pointerdown', pointerDown, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    window.addEventListener('blur', up);
    const onState = () => {
      view.measure();
      engine?.wake();
    };
    host.addEventListener('input', onState);
    host.addEventListener('change', onState);
    const onScroll = kind === 'tabs' ? onState : undefined;
    if (onScroll) host.addEventListener('scroll', onScroll, { passive: true });
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onState) : null;
    resize?.observe(host);
    const attrs =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(onState) : null;
    attrs?.observe(
      host,
      kind === 'tabs'
        ? {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['aria-selected', 'aria-pressed', 'class', 'disabled'],
          }
        : { attributes: true, attributeFilter: ['disabled', 'min', 'max', 'value', 'checked'] },
    );

    entries.set(host, {
      host,
      view,
      restoreParent,
      teardown: () => {
        host.removeEventListener('pointerdown', pointerDown, true);
        window.removeEventListener('pointerup', up, true);
        window.removeEventListener('pointercancel', up, true);
        window.removeEventListener('blur', up);
        host.removeEventListener('input', onState);
        host.removeEventListener('change', onState);
        if (onScroll) host.removeEventListener('scroll', onScroll);
        resize?.disconnect();
        attrs?.disconnect();
        engine?.remove(view);
        view.canvas.remove();
        delete host.dataset.ccGl;
        restoreParent?.();
      },
    });

    // Schedule asynchronous coalesced render on next rAF (never synchronous engine.render)
    engine.add(view);
  };

  const prune = (): void => {
    for (const [host, entry] of entries) {
      if (!host.isConnected) {
        entry.teardown();
        entries.delete(host);
      }
    }
  };

  const enqueueCandidates = (): void => {
    const enqueue = (selector: string, kind: ControlKind) => {
      for (const el of document.querySelectorAll<HTMLElement>(selector)) {
        if (!entries.has(el) && !queuedHosts.has(el)) {
          queuedHosts.add(el);
          pendingQueue.push({ host: el, kind });
        }
      }
    };
    enqueue(GLASS_TABS_SELECTOR, 'tabs');
    enqueue(GLASS_RANGE_SELECTOR, 'range');
    enqueue(GLASS_SWITCH_SELECTOR, 'switch');
  };

  const scan = (): void => {
    scanRaf = 0;
    if (!active || !engine) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    prune();
    if (pendingQueue.length === 0) {
      enqueueCandidates();
    }
    if (pendingQueue.length === 0) return;

    // Collect up to MAX_ENHANCE_PER_FRAME controls within frame budget
    const batchItems: PendingEnhance[] = [];
    while (pendingQueue.length > 0 && batchItems.length < MAX_ENHANCE_PER_FRAME) {
      const next = pendingQueue.shift()!;
      queuedHosts.delete(next.host);
      if (!next.host.isConnected || entries.has(next.host)) continue;
      batchItems.push(next);
      if (
        batchItems.length >= 1 &&
        typeof performance !== 'undefined' &&
        performance.now() - t0 >= ENHANCE_FRAME_BUDGET_MS
      ) {
        break;
      }
    }

    // Phase 1: Pure READ pass (batch all getComputedStyle & layout reads BEFORE any DOM writes)
    const prepared: PreparedEnhance[] = [];
    for (const { host, kind } of batchItems) {
      const posTarget = kind === 'tabs' ? host : host.parentElement;
      if (!posTarget) continue;
      const needsRelativePos = getComputedStyle(posTarget).position === 'static';
      const view: ViewBase & { held: boolean } =
        kind === 'tabs'
          ? new TabsView(host, getThemeMode)
          : kind === 'range'
            ? new RangeView(host as HTMLInputElement, getThemeMode)
            : new SwitchView(host as HTMLInputElement, getThemeMode);
      const measured = view.readMeasure();
      prepared.push({ host, kind, posTarget, needsRelativePos, view, measured });
    }

    // Phase 2: Pure WRITE pass (attach canvases & styles without interleaved layout reads)
    for (const item of prepared) {
      bindEnhancedView(item);
    }

    if (pendingQueue.length > 0) {
      scheduleScan();
    }
  };

  const scheduleScan = (): void => {
    if (!active || scanRaf) return;
    scanRaf = window.requestAnimationFrame(scan);
  };

  const relevant = (node: Node): boolean => {
    if (!(node instanceof Element)) return false;
    // Fast-skip timeline clip subtrees during high-frequency virtual scroll
    if (
      node.classList.contains('zrjd-clip') ||
      node.classList.contains('zrjd-clip-media-layers') ||
      node.classList.contains('zrjd-caption-track-cue')
    ) {
      return false;
    }
    return node.matches(GLASS_CONTROL_SELECTOR) || node.querySelector(GLASS_CONTROL_SELECTOR) !== null;
  };

  const start = (): void => {
    if (active) return;
    engine = getGlassEngine();
    if (!engine) return;
    active = true;
    invalidateThemeCache();
    if (typeof MutationObserver !== 'undefined') {
      bodyObserver = new MutationObserver((records) => {
        if (scanRaf || pendingQueue.length > 0) return;
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (relevant(node)) {
              scheduleScan();
              return;
            }
          }
        }
      });
      bodyObserver.observe(document.body ?? document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
    timer = window.setInterval(() => {
      if (document.hidden) return;
      prune();
      let anyDirty = false;
      for (const entry of entries.values()) {
        if (entry.view.hasStateChanged()) {
          entry.view.measure();
          if (entry.view.dirty) anyDirty = true;
        }
      }
      if (anyDirty) engine?.wake();
    }, 500);
    scheduleScan();
  };

  const stop = (): void => {
    if (!active) return;
    active = false;
    bodyObserver?.disconnect();
    bodyObserver = null;
    window.clearInterval(timer);
    if (scanRaf) window.cancelAnimationFrame(scanRaf);
    scanRaf = 0;
    pendingQueue.length = 0;
    queuedHosts.clear();
    for (const entry of entries.values()) entry.teardown();
    entries.clear();
  };

  const sync = (): void => {
    invalidateThemeCache();
    if (wanted()) {
      if (!active) start();
      else {
        for (const entry of entries.values()) entry.view.invalidate();
        engine?.wake();
        scheduleScan();
      }
    } else {
      stop();
    }
  };

  const themeObserver =
    typeof MutationObserver !== 'undefined' ? new MutationObserver(sync) : null;
  themeObserver?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [
      'data-skin',
      'data-theme',
      'data-skin-mode-pref',
      'data-cc-skin',
      'data-cc-skin-family',
      'data-cc-skin-mode',
    ],
  });
  mqlTransparency?.addEventListener('change', sync);
  mqlContrast?.addEventListener('change', sync);
  const onLost = (): void => stop();
  window.addEventListener('zrjd-glass-context-lost', onLost);

  if (document.body) sync();
  else window.addEventListener('DOMContentLoaded', sync, { once: true });

  return () => {
    themeObserver?.disconnect();
    mqlTransparency?.removeEventListener('change', sync);
    mqlContrast?.removeEventListener('change', sync);
    window.removeEventListener('zrjd-glass-context-lost', onLost);
    window.removeEventListener('DOMContentLoaded', sync);
    stop();
  };
}

export { GlassOverlayHost, type GlassOverlayHostProps } from './GlassOverlayHost';
