// Shared theme, card chrome, animation curves, font, and layout helpers
// for all 10 zuoren-explainer-* Canvas2D kits.

import { EXPLAINER_THEMES, type ExplainerThemePalette } from '../../core/catalogs';
import type { PlannedLayer } from '../../core/contracts';
import {
  cssColorWithAlpha,
  drawRoundedRectPath,
  measureTextWithSpacing,
  type Canvas2DContextLike,
} from '../canvasBackend';
import type { FontRegistry } from '../FontRegistry';

export const clamp = (v: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, v));

export const clamp01 = (v: number): number => clamp(v, 0, 1);

export const cubicOut = (t: number): number => 1 - Math.pow(1 - clamp01(t), 3);

export const easeInOut = (t: number): number => {
  const c = clamp01(t);
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
};

export const springOut = (t: number): number => {
  const x = clamp01(t);
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return 1 - Math.pow(1 - x, 3) * (1 - 1.15 * x) * Math.cos(x * Math.PI * 1.15);
};

export function hexToRgba(hex: string, alpha: number): string {
  return cssColorWithAlpha(hex, alpha);
}

const normHex = (v: unknown): string => String(v ?? '').trim().toLowerCase();

export function pickThemeColor(
  themeKey: string,
  propVal: unknown,
  schemaDef: string,
  presetVal: string,
): string {
  if (themeKey === 'custom') return String(propVal || presetVal);
  if (!propVal || normHex(propVal) === normHex(schemaDef)) return presetVal;
  return String(propVal);
}

export function pickThemeColorWithFallback(
  themeKey: string,
  primaryVal: unknown,
  primarySchemaDef: string,
  fallbackVal: unknown,
  fallbackSchemaDef: string,
  presetVal: string,
): string {
  if (primaryVal && normHex(primaryVal) !== normHex(primarySchemaDef)) {
    return String(primaryVal);
  }
  if (fallbackVal && normHex(fallbackVal) !== normHex(fallbackSchemaDef)) {
    return String(fallbackVal);
  }
  return pickThemeColor(themeKey, primaryVal, primarySchemaDef, presetVal);
}

export function getExplainerPreset(themeKey: string): ExplainerThemePalette {
  return EXPLAINER_THEMES[themeKey] ?? EXPLAINER_THEMES['warm-paper']!;
}

export function resolveExplainerFont(
  props: Record<string, unknown>,
  fallback: string,
  fonts?: FontRegistry,
): string {
  const rawName = String(props.fontFamily ?? '').trim() || fallback;
  const assetId = typeof props.fontAssetId === 'string' ? props.fontAssetId : undefined;
  return fonts ? fonts.resolveCanvasFontFamily(rawName, assetId) : rawName;
}

export interface ExplainerCardChrome {
  isMinimal: boolean;
  isEditorial: boolean;
  isGlass: boolean;
  isPillAccent: boolean;
  bgColor: string;
  bgAlpha: number;
  borderRadius: number;
  borderColor: string;
  borderWidth: number;
  topBarWidth: number;
  leftBarWidth: number;
  accentColor: string;
  inkColor: string;
  padX: number;
  padY: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  shadowBlur: number;
  shadowColor: string;
  textShadow: string;
}

export function resolveExplainerCardChrome(
  visualStyle: string,
  preset: ExplainerThemePalette,
  cardBg: string,
  inkColor: string,
  accentColor: string,
  bgAlpha: number,
  opts?: {
    radius?: number;
    padX?: number;
    padY?: number;
    padPlainX?: number;
    padPlainY?: number;
    topBarW?: number;
    leftBarW?: number;
    classicAccentSide?: 'top' | 'left' | 'none';
    minimalLeftBar?: boolean;
  },
): ExplainerCardChrome {
  const o = opts ?? {};
  const st = String(visualStyle || 'classic');
  const isMinimal = st === 'minimal' || bgAlpha <= 0.01;
  const isEditorial = st === 'editorial';
  const isGlass = st === 'glass';
  const isPillAccent = st === 'pill-accent';
  const padX = o.padX ?? 56;
  const padY = o.padY ?? 44;
  const padPlainX = o.padPlainX ?? 32;
  const padPlainY = o.padPlainY ?? 20;

  if (isMinimal) {
    return {
      isMinimal: true,
      isEditorial: false,
      isGlass: false,
      isPillAccent: false,
      bgColor: 'transparent',
      bgAlpha: 0,
      borderRadius: 0,
      borderColor: 'transparent',
      borderWidth: 0,
      topBarWidth: 0,
      leftBarWidth: o.minimalLeftBar ? 6 : 0,
      accentColor,
      inkColor,
      padX: padPlainX,
      padY: padPlainY,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      shadowBlur: 0,
      shadowColor: 'transparent',
      textShadow: preset.isDark ? 'rgba(0,0,0,0.58)' : 'rgba(255,255,255,0.55)',
    };
  }

  if (isEditorial) {
    return {
      isMinimal: false,
      isEditorial: true,
      isGlass: false,
      isPillAccent: false,
      bgColor: cardBg,
      bgAlpha: Math.max(bgAlpha, 0.92),
      borderRadius: 0,
      borderColor: inkColor,
      borderWidth: 2.5,
      topBarWidth: 0,
      leftBarWidth: 0,
      accentColor,
      inkColor,
      padX,
      padY,
      shadowOffsetX: 10,
      shadowOffsetY: 10,
      shadowBlur: 0,
      shadowColor: accentColor,
      textShadow: 'none',
    };
  }

  if (isGlass) {
    return {
      isMinimal: false,
      isEditorial: false,
      isGlass: true,
      isPillAccent: false,
      bgColor: cardBg,
      bgAlpha: Math.min(bgAlpha, 0.78),
      borderRadius: 28,
      borderColor: preset.glassBorder,
      borderWidth: 1.5,
      topBarWidth: 0,
      leftBarWidth: 0,
      accentColor,
      inkColor,
      padX,
      padY,
      shadowOffsetX: 0,
      shadowOffsetY: 24,
      shadowBlur: 60,
      shadowColor: 'rgba(0,0,0,0.22)',
      textShadow: 'none',
    };
  }

  if (isPillAccent) {
    return {
      isMinimal: false,
      isEditorial: false,
      isGlass: false,
      isPillAccent: true,
      bgColor: cardBg,
      bgAlpha,
      borderRadius: 16,
      borderColor: preset.border,
      borderWidth: 1,
      topBarWidth: 0,
      leftBarWidth: 12,
      accentColor,
      inkColor,
      padX,
      padY,
      shadowOffsetX: 0,
      shadowOffsetY: 16,
      shadowBlur: 40,
      shadowColor: 'rgba(0,0,0,0.18)',
      textShadow: 'none',
    };
  }

  const classicSide = o.classicAccentSide ?? 'top';
  return {
    isMinimal: false,
    isEditorial: false,
    isGlass: false,
    isPillAccent: false,
    bgColor: cardBg,
    bgAlpha,
    borderRadius: o.radius ?? 14,
    borderColor: preset.border,
    borderWidth: classicSide === 'top' ? 1.5 : 0,
    topBarWidth: classicSide === 'top' ? (o.topBarW ?? 5) : 0,
    leftBarWidth: classicSide === 'left' ? (o.leftBarW ?? 8) : 0,
    accentColor,
    inkColor,
    padX,
    padY,
    shadowOffsetX: 0,
    shadowOffsetY: 22,
    shadowBlur: 54,
    shadowColor: preset.isDark ? 'rgba(0,0,0,0.42)' : 'rgba(0,0,0,0.24)',
    textShadow: 'none',
  };
}

export function drawExplainerCardChrome(
  ctx: Canvas2DContextLike,
  x: number,
  y: number,
  w: number,
  h: number,
  chrome: ExplainerCardChrome,
): void {
  if (chrome.isMinimal) {
    if (chrome.leftBarWidth > 0) {
      ctx.save();
      ctx.fillStyle = chrome.accentColor;
      ctx.fillRect(x, y, chrome.leftBarWidth, h);
      ctx.restore();
    }
    return;
  }

  // Fill + Shadow
  ctx.save();
  if (chrome.shadowColor !== 'transparent' && (chrome.shadowBlur > 0 || chrome.shadowOffsetX !== 0 || chrome.shadowOffsetY !== 0)) {
    ctx.shadowColor = chrome.shadowColor;
    ctx.shadowBlur = chrome.shadowBlur;
    ctx.shadowOffsetX = chrome.shadowOffsetX;
    ctx.shadowOffsetY = chrome.shadowOffsetY;
  }
  ctx.fillStyle = hexToRgba(chrome.bgColor, chrome.bgAlpha);
  drawRoundedRectPath(ctx, x, y, w, h, chrome.borderRadius);
  ctx.fill();
  ctx.restore();

  // Border
  if (chrome.borderWidth > 0 && chrome.borderColor !== 'transparent') {
    ctx.save();
    ctx.strokeStyle = chrome.borderColor;
    ctx.lineWidth = chrome.borderWidth;
    drawRoundedRectPath(ctx, x, y, w, h, chrome.borderRadius);
    ctx.stroke();
    ctx.restore();
  }

  // Clipped top / left accent bars
  if (chrome.topBarWidth > 0 || chrome.leftBarWidth > 0) {
    ctx.save();
    drawRoundedRectPath(ctx, x, y, w, h, chrome.borderRadius);
    ctx.clip();
    ctx.fillStyle = chrome.accentColor;
    if (chrome.topBarWidth > 0) {
      ctx.fillRect(x, y, w, chrome.topBarWidth);
    }
    if (chrome.leftBarWidth > 0) {
      ctx.fillRect(x, y, chrome.leftBarWidth, h);
    }
    ctx.restore();
  }
}

export function explainerTiming(
  layer: PlannedLayer,
  fps: number,
  defaultDur: number,
): { f: number; fps: number; dur: number; dw: number; dh: number } {
  const p = layer.props ?? {};
  const dw = layer.width && layer.width > 0 ? layer.width : 1920;
  const dh = layer.height && layer.height > 0 ? layer.height : 1080;
  const rawDur = Number(p.durationInFrames ?? p.sourceDurationInFrames ?? defaultDur);
  const dur = Math.max(1, Number.isFinite(rawDur) && rawDur > 0 ? rawDur : defaultDur);
  return {
    f: layer.quantizedLocalFrame,
    fps: fps > 0 ? fps : 30,
    dur,
    dw,
    dh,
  };
}

export function withDesignSpace(
  ctx: Canvas2DContextLike,
  targetW: number,
  targetH: number,
  designW: number,
  designH: number,
  draw: () => void,
): void {
  const scale = Math.min(targetW / designW, targetH / designH);
  ctx.save();
  ctx.translate((targetW - designW * scale) / 2, (targetH - designH * scale) / 2);
  ctx.scale(scale, scale);
  draw();
  ctx.restore();
}

export function wrapLinesByWidth(
  ctx: Canvas2DContextLike,
  text: string,
  maxWidth: number,
): string[] {
  const paras = text.split('\n');
  const out: string[] = [];
  const safeW = Math.max(20, maxWidth);
  for (const para of paras) {
    if (!para) {
      out.push('');
      continue;
    }
    let cur = '';
    for (const ch of Array.from(para)) {
      const next = cur + ch;
      if (cur && measureTextWithSpacing(ctx, next, 0) > safeW) {
        out.push(cur);
        cur = ch === ' ' ? '' : ch;
      } else {
        cur = next;
      }
    }
    if (cur) out.push(cur);
  }
  return out.length ? out : [''];
}
