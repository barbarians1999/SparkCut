// Direct Canvas2D / OffscreenCanvas renderers for:
// - 8 TEXT_STYLE_PRESETS + 16 TITLE_ANIMATIONS + per-line-baseline + strikeAnimated + highlightAnimated
// - 7 VECTOR_SHAPE_KINDS (line, rect, arrow, path, converge-arrows, diverge-arrows, bracket-arrow)
// - kind: 'svg' asset rasterization
// - PlannedWatermark (tl, tr, bl, br)

import {
  TEXT_STYLE_PRESETS,
  TITLE_ANIMATIONS,
  VECTOR_SHAPE_DEFAULTS,
} from '../core/catalogs';
import type { PlannedLayer, PlannedWatermark, SurfaceMotionTransform } from '../core/contracts';
import type {
  AccentBarPosition,
  TextAnchor,
  TextEntrance,
  TextUnderlineMode,
  TextWritingMode,
  VectorShapeKind,
} from '../core/types';
import {
  createSurfaceCanvas,
  cssColorWithAlpha,
  drawRoundedRectPath,
  drawStyledText,
  measureTextWithSpacing,
  setCanvasFont,
  type Canvas2DContextLike,
  type SurfaceCanvas,
} from './canvasBackend';
import type { FontRegistry } from './FontRegistry';

// ── Shared Helpers ───────────────────────────────────────────────────────────

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));
const clamp01 = (v: number): number => clamp(v, 0, 1);

const num = (value: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
};

const str = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value ? value : fallback;

function normalizeOpacityPercent(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const pct = n > 0 && n < 1 ? Math.round(n * 1000) / 10 : n;
  return clamp(pct, 0, 100);
}

function extractColorAlphaPercent(color: string): number {
  const trimmed = color.trim();
  if (!trimmed || trimmed.toLowerCase() === 'transparent') return 0;
  if (/^#[0-9a-f]{8}$/i.test(trimmed)) {
    return Math.round((Number.parseInt(trimmed.slice(7, 9), 16) / 255) * 1000) / 10;
  }
  if (/^#[0-9a-f]{4}$/i.test(trimmed)) {
    return Math.round((Number.parseInt(trimmed[4]! + trimmed[4]!, 16) / 255) * 1000) / 10;
  }
  const rgbaMatch = /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/i.exec(trimmed);
  if (rgbaMatch) {
    const a = Number(rgbaMatch[1]);
    if (Number.isFinite(a)) return clamp(Math.round(a * 1000) / 10, 0, 100);
  }
  return 100;
}

function parseUnderlineLineTimes(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n >= 0);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    return trimmed
      .split(/[,，\s]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);
  }
  return [];
}

// ── 1. Rich Text Styles & 16 Animations ──────────────────────────────────────

export interface ResolvedTextStyle {
  fontSize: number;
  fontWeight: number;
  color: string;
  text: string;
  maxWidth?: number;
  align: 'left' | 'center' | 'right';
  anchor: TextAnchor;
  writingMode: TextWritingMode;
  fontFamily: string;
  fontAssetId?: string;
  fontStyle: 'normal' | 'italic';
  textDecoration: 'none' | 'underline';
  letterSpacing: number;
  lineHeight: number;
  strokeColor: string;
  strokeWidth: number;
  shadowEnabled: boolean;
  shadowColor: string;
  shadowOpacity: number;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  backgroundColor: string;
  backgroundOpacity: number;
  backgroundPadding: number;
  backgroundPaddingX: number;
  backgroundPaddingY: number;
  backgroundRadius: number;
  accentBarPosition: AccentBarPosition;
  accentBarColor: string;
  accentBarWidth: number;
  entrance: TextEntrance;
  entranceFrames: number;
  exit: TextEntrance;
  exitFrames: number;
  typewriterCursor: boolean;
  typewriterCursorColor: string;
  strikeAnimated: boolean;
  strikeColor: string;
  strikeThickness: number;
  strikeStartSec: number;
  strikeDurationSec: number;
  highlightAnimated: boolean;
  highlightColor: string;
  highlightOpacity: number;
  highlightHeightPct: number;
  highlightStartSec: number;
  highlightDurationSec: number;
  underlineMode: TextUnderlineMode;
  underlineColor: string;
  underlineThickness: number;
  underlineOffsetPx: number;
  underlineLineTimesSec: number[];
  underlineDurationSec: number;
}

const TEXT_PRESET_MAP = new Map(TEXT_STYLE_PRESETS.map((p) => [p.id, p]));
const TITLE_ANIMATION_SET = new Set<string>(TITLE_ANIMATIONS.map((a) => a.id));
const HEX_COLOR_RE = /^#([\da-f]{3}|[\da-f]{6})$/i;

export const TEXT_ANCHOR_MARGIN_X = 96;
export const TEXT_ANCHOR_MARGIN_Y = 96;

export function resolveTextStyle(
  props: Record<string, unknown> = {},
  fonts?: FontRegistry,
): ResolvedTextStyle {
  const preset =
    typeof props.textStylePreset === 'string'
      ? TEXT_PRESET_MAP.get(props.textStylePreset)
      : undefined;
  const merged: Record<string, unknown> = { ...preset?.patch, ...props };

  const rawFamily = str(merged.fontFamily, 'Geist, system-ui, -apple-system, sans-serif');
  const fontAssetId =
    typeof merged.fontAssetId === 'string' && merged.fontAssetId ? merged.fontAssetId : undefined;
  const fontFamily = fonts
    ? fonts.resolveCanvasFontFamily(rawFamily, fontAssetId)
    : rawFamily;

  const anchor: TextAnchor =
    merged.anchor === 'top-left' || merged.anchor === 'middle-left' ? merged.anchor : 'center';
  const writingMode: TextWritingMode =
    merged.writingMode === 'vertical-rl' ? 'vertical-rl' : 'horizontal';
  const defaultAlign: 'left' | 'center' | 'right' = anchor === 'center' ? 'center' : 'left';
  const align =
    merged.align === 'left' || merged.align === 'right' || merged.align === 'center'
      ? merged.align
      : defaultAlign;

  const backgroundPadding = num(merged.backgroundPadding, 0, 0, 160);
  const backgroundPaddingX =
    merged.backgroundPaddingX !== undefined
      ? num(merged.backgroundPaddingX, backgroundPadding, 0, 160)
      : backgroundPadding;
  const backgroundPaddingY =
    merged.backgroundPaddingY !== undefined
      ? num(merged.backgroundPaddingY, backgroundPadding, 0, 120)
      : backgroundPadding;

  const accentBarPosition: AccentBarPosition =
    merged.accentBarPosition === 'left' || merged.accentBarPosition === 'top'
      ? merged.accentBarPosition
      : 'none';

  const shadowColor = str(merged.shadowColor, 'rgba(0,0,0,0.55)');
  const shadowOpacity =
    merged.shadowOpacity !== undefined
      ? normalizeOpacityPercent(merged.shadowOpacity, 55)
      : HEX_COLOR_RE.test(shadowColor.trim())
        ? 55
        : 100;

  const hasExplicitBgColor =
    typeof merged.backgroundColor === 'string' &&
    merged.backgroundColor.trim().length > 0 &&
    merged.backgroundColor.trim().toLowerCase() !== 'transparent';
  const backgroundOpacity =
    merged.backgroundOpacity !== undefined
      ? normalizeOpacityPercent(merged.backgroundOpacity, 0)
      : hasExplicitBgColor
        ? extractColorAlphaPercent(String(merged.backgroundColor))
        : 0;

  const entrance: TextEntrance =
    typeof merged.entrance === 'string' && TITLE_ANIMATION_SET.has(merged.entrance)
      ? (merged.entrance as TextEntrance)
      : 'none';
  const exit: TextEntrance =
    typeof merged.exit === 'string' && TITLE_ANIMATION_SET.has(merged.exit)
      ? (merged.exit as TextEntrance)
      : 'none';

  const underlineMode: TextUnderlineMode =
    merged.underlineMode === 'per-line-baseline' ? 'per-line-baseline' : 'none';
  const rawMaxWidth = Number(merged.maxWidth);
  const maxWidth =
    Number.isFinite(rawMaxWidth) && rawMaxWidth > 0
      ? clamp(Math.round(rawMaxWidth), 80, 3840)
      : undefined;

  const color = str(merged.color, '#ffffff');
  const typewriterCursor = merged.typewriterCursor === true;
  const typewriterCursorColor = str(merged.typewriterCursorColor, color);

  return {
    fontFamily,
    fontAssetId,
    fontStyle: merged.fontStyle === 'italic' ? 'italic' : 'normal',
    textDecoration: merged.textDecoration === 'underline' ? 'underline' : 'none',
    letterSpacing: num(merged.letterSpacing, 0, -10, 40),
    lineHeight: num(merged.lineHeight, 1.2, 0.6, 3),
    strokeColor: str(merged.strokeColor, '#111111'),
    strokeWidth: num(merged.strokeWidth, 0, 0, 30),
    shadowEnabled: merged.shadowEnabled !== false,
    shadowColor,
    shadowOpacity,
    shadowBlur: num(merged.shadowBlur, 16, 0, 80),
    shadowOffsetX: num(merged.shadowOffsetX, 0, -80, 80),
    shadowOffsetY: num(merged.shadowOffsetY, 3, -80, 80),
    backgroundColor: str(merged.backgroundColor, '#111111'),
    backgroundOpacity,
    backgroundPadding,
    backgroundPaddingX,
    backgroundPaddingY,
    backgroundRadius: num(merged.backgroundRadius, 0, 0, 120),
    accentBarPosition,
    accentBarColor: str(merged.accentBarColor, '#d4af37'),
    accentBarWidth: num(merged.accentBarWidth, 4, 1, 24),
    entrance,
    entranceFrames: Math.round(num(merged.entranceFrames, 12, 1, 300)),
    exit,
    exitFrames: Math.round(num(merged.exitFrames, 12, 1, 300)),
    typewriterCursor,
    typewriterCursorColor,
    strikeAnimated: merged.strikeAnimated === true,
    strikeColor: str(merged.strikeColor, '#c83228'),
    strikeThickness: num(merged.strikeThickness, 6, 2, 24),
    strikeStartSec: num(merged.strikeStartSec, 0.4, 0, 60),
    strikeDurationSec: num(merged.strikeDurationSec, 0.35, 0.08, 5),
    highlightAnimated: merged.highlightAnimated === true,
    highlightColor: str(merged.highlightColor, '#f5d547'),
    highlightOpacity: normalizeOpacityPercent(merged.highlightOpacity, 62),
    highlightHeightPct: num(merged.highlightHeightPct, 44, 15, 100),
    highlightStartSec: num(merged.highlightStartSec, 0.15, 0, 60),
    highlightDurationSec: num(merged.highlightDurationSec, 0.4, 0.08, 5),
    underlineMode,
    underlineColor: str(merged.underlineColor, '#a62121'),
    underlineThickness: num(merged.underlineThickness, 6, 1, 24),
    underlineOffsetPx: num(merged.underlineOffsetPx, 5, 0, 32),
    underlineLineTimesSec: parseUnderlineLineTimes(merged.underlineLineTimesSec),
    underlineDurationSec: num(merged.underlineDurationSec, 0.35, 0.05, 5),
    fontSize: num(merged.fontSize, 96, 24, 300),
    fontWeight: num(merged.fontWeight, 400, 100, 900),
    color,
    text: String(merged.text ?? '文字'),
    maxWidth,
    align,
    anchor,
    writingMode,
  };
}

function titleAnimationProgress(
  frame: number,
  duration: number,
  entranceFrames: number,
  exitFrames: number,
): { entrance: number; exit: number } {
  const span = Math.max(0, duration - 1);
  if (span < 2) return { entrance: 1, exit: 1 };
  const total = entranceFrames + exitFrames;
  const factor = total > span ? span / total : 1;
  return {
    entrance: entranceFrames > 0 ? clamp01(frame / (entranceFrames * factor)) : 1,
    exit: exitFrames > 0 ? clamp01((span - frame) / (exitFrames * factor)) : 1,
  };
}

interface TitleMotionTransform {
  opacity: number;
  translateX: number; // px in design space
  translateY: number; // px in design space
  scale: number;
  clipRightPct: number; // 0..100
  blurPx: number;
  extraLetterSpacing: number;
  motionBlurX: number; // horizontal streak tail in design px
}

function evalTitleBlockMotion(
  kind: TextEntrance,
  progress: number,
  blockW: number,
  blockH: number,
  dw = 1920,
): TitleMotionTransform {
  const p = clamp01(progress);
  const base: TitleMotionTransform = {
    opacity: 1,
    translateX: 0,
    translateY: 0,
    scale: 1,
    clipRightPct: 0,
    blurPx: 0,
    extraLetterSpacing: 0,
    motionBlurX: 0,
  };
  switch (kind) {
    case 'wipe':
      base.clipRightPct = (1 - p) * 100;
      break;
    case 'blur':
      base.opacity = p;
      base.blurPx = (1 - p) * 16;
      break;
    case 'tracking':
      base.opacity = p;
      base.extraLetterSpacing = (1 - p) * 24;
      break;
    case 'spring': {
      const settle = p >= 1 ? 1 : 1 - Math.pow(1 - p, 3) * Math.cos(p * Math.PI * 3);
      base.opacity = p;
      base.translateY = (1 - settle) * 28;
      base.scale = 0.85 + settle * 0.15;
      break;
    }
    case 'fade':
      base.opacity = p;
      break;
    case 'scale':
      base.scale = 0.82 + p * 0.18;
      break;
    case 'slide-up':
      base.translateY = (1 - p) * blockH;
      break;
    case 'slide-down':
      base.translateY = (p - 1) * blockH;
      break;
    case 'slide-left':
      base.translateX = (1 - p) * blockW;
      break;
    case 'slide-right':
      base.translateX = (p - 1) * blockW;
      break;
    case 'whip-left':
    case 'whip-right': {
      const dist = Math.max(blockW * 1.15, dw * 0.45);
      const sign = kind === 'whip-left' ? -1 : 1;
      const decay = Math.pow(1 - p, 2.85);
      const osc = Math.cos(p * Math.PI * 1.55);
      const dispFactor = p >= 1 ? 0 : decay * osc;
      const dFactorDp =
        p >= 1
          ? 0
          : -2.85 * Math.pow(1 - p, 1.85) * osc -
            Math.PI * 1.55 * decay * Math.sin(p * Math.PI * 1.55);
      const speed = Math.abs(dFactorDp);
      base.opacity = clamp01(p * 3.5);
      base.translateX = sign * dist * dispFactor;
      base.motionBlurX =
        p >= 1 ? 0 : -Math.sign(sign * dFactorDp || sign) * clamp(speed * 14, 0, 56);
      break;
    }
    case 'highlighter':
      if (p < 1) base.opacity = Math.min(1, p * 1.4);
      break;
    default:
      break;
  }
  return base;
}

function wrapTextLines(
  ctx: Canvas2DContextLike,
  text: string,
  maxWidth: number,
  letterSpacing: number,
): string[] {
  const paragraphs = text.split('\n');
  const lines: string[] = [];
  const safeMax = Math.max(40, maxWidth);

  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let current = '';
    const tokens = Array.from(para);
    for (const ch of tokens) {
      const next = current + ch;
      if (current && measureTextWithSpacing(ctx, next, letterSpacing) > safeMax) {
        lines.push(current);
        current = ch === ' ' ? '' : ch;
      } else {
        current = next;
      }
    }
    if (current || para === '') lines.push(current);
  }
  return lines.length ? lines : [''];
}

function segmentGraphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (e) => e.segment);
  }
  return Array.from(text);
}

function segmentWords(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text), (e) => e.segment);
  }
  return text.split(/(\s+)/).filter(Boolean);
}

function underlineLineProgress(
  lineIndex: number,
  localFrame: number,
  fps: number,
  times: readonly number[],
  durationSec: number,
): number {
  if (!times.length) return 1;
  const startSec =
    lineIndex < times.length
      ? times[lineIndex]!
      : times[times.length - 1]! + 0.45 * (lineIndex - times.length + 1);
  const curSec = fps > 0 ? localFrame / fps : 0;
  const raw = clamp01((curSec - startSec) / Math.max(0.05, durationSec));
  return 1 - Math.pow(1 - raw, 3);
}

export interface TextAnimationState {
  entrance: number;
  exit: number;
  hasContinuousEffects: boolean;
}

export function computeTextAnimationState(
  layer: PlannedLayer,
  fps: number,
  styleInput?: ReturnType<typeof resolveTextStyle>,
): TextAnimationState {
  const props = layer.props ?? {};
  const style = styleInput ?? resolveTextStyle(props);
  const localFrame = layer.quantizedLocalFrame;
  const rawDuration = Number(props.durationInFrames ?? props.sourceDurationInFrames ?? 150);
  const effectiveDuration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 150;
  const progress = titleAnimationProgress(
    localFrame,
    effectiveDuration,
    style.entrance === 'none' ? 0 : style.entranceFrames,
    style.exit === 'none' ? 0 : style.exitFrames,
  );
  const hasContinuousEffects =
    style.strikeAnimated ||
    style.highlightAnimated ||
    style.underlineMode !== 'none' ||
    (style.typewriterCursor &&
      (style.entrance === 'typewriter' || style.exit === 'typewriter'));
  void fps;
  return {
    entrance: progress.entrance,
    exit: progress.exit,
    hasContinuousEffects,
  };
}

let textMeasureCanvas: SurfaceCanvas | null = null;
function getTextMeasureCtx(): Canvas2DContextLike {
  if (!textMeasureCanvas) {
    textMeasureCanvas = createSurfaceCanvas(1, 1);
  }
  return textMeasureCanvas.ctx;
}

function wrapVerticalColumns(
  text: string,
  maxColH: number,
  charAdvance: number,
): string[] {
  const paragraphs = text.split('\n');
  const cols: string[] = [];
  const safeMaxH = Math.max(charAdvance, maxColH);
  for (const para of paragraphs) {
    if (!para) {
      cols.push('');
      continue;
    }
    let current = '';
    let count = 0;
    const tokens = segmentGraphemes(para);
    for (const ch of tokens) {
      if (count > 0 && (count + 1) * charAdvance > safeMaxH) {
        cols.push(current);
        if (ch === ' ') {
          current = '';
          count = 0;
        } else {
          current = ch;
          count = 1;
        }
      } else {
        current += ch;
        count += 1;
      }
    }
    if (current || para === '') cols.push(current);
  }
  return cols.length ? cols : [''];
}

export interface TextLayoutBox {
  writingMode: TextWritingMode;
  lines: string[];
  lineWidths: number[];
  lineAdvance: number;
  charAdvance: number;
  colHeights: number[];
  textBlockW: number;
  textBlockH: number;
  perLineActive: boolean;
  padL: number;
  padR: number;
  padT: number;
  padB: number;
  boxW: number;
  boxH: number;
  boxX: number;
  boxY: number;
}

export function computeTextLayoutBox(
  ctx: Canvas2DContextLike | null | undefined,
  style: ResolvedTextStyle,
  dw: number,
  dh: number,
  effectiveLetterSpacing: number = style.letterSpacing,
): TextLayoutBox {
  const measureCtx = ctx ?? getTextMeasureCtx();
  setCanvasFont(measureCtx, {
    fontStyle: style.fontStyle,
    fontWeight: style.fontWeight,
    fontSize: style.fontSize,
    fontFamily: style.fontFamily,
    letterSpacing: effectiveLetterSpacing,
  });

  const lineAdvance = style.fontSize * style.lineHeight;
  const charAdvance = Math.max(style.fontSize * 0.5, style.fontSize * 1.05 + effectiveLetterSpacing);
  const accentLeft = style.accentBarPosition === 'left' ? style.accentBarWidth : 0;
  const accentTop = style.accentBarPosition === 'top' ? style.accentBarWidth : 0;
  const perLineActive = style.underlineMode === 'per-line-baseline';

  let lines: string[];
  let lineWidths: number[];
  let colHeights: number[];
  let textBlockW: number;
  let textBlockH: number;
  let padL: number;
  let padR: number;
  let padT: number;
  let padB: number;

  if (style.writingMode === 'vertical-rl') {
    const safeDhMax = Math.max(120, dh - TEXT_ANCHOR_MARGIN_Y * 2);
    const maxColH =
      style.maxWidth !== undefined
        ? clamp(style.maxWidth, 80, safeDhMax)
        : safeDhMax;
    lines = wrapVerticalColumns(style.text, maxColH, charAdvance);
    colHeights = lines.map((col) => segmentGraphemes(col).length * charAdvance);
    lineWidths = lines.map(() => lineAdvance);
    const measuredMaxColH = Math.max(charAdvance, ...colHeights);
    textBlockW = Math.max(lineAdvance, lines.length * lineAdvance);
    textBlockH =
      style.maxWidth !== undefined
        ? Math.max(maxColH, measuredMaxColH)
        : Math.max(charAdvance, measuredMaxColH);

    const extraUnderlineRight = perLineActive
      ? style.underlineOffsetPx + style.underlineThickness + 2
      : 0;
    padL = style.backgroundPaddingX + accentLeft;
    padR = style.backgroundPaddingX + extraUnderlineRight;
    padT = style.backgroundPaddingY + accentTop;
    padB = style.backgroundPaddingY;
  } else {
    const maxTextW =
      style.maxWidth !== undefined
        ? Math.max(80, style.maxWidth)
        : Math.max(120, dw - TEXT_ANCHOR_MARGIN_X * 2);
    lines = wrapTextLines(measureCtx, style.text, maxTextW, effectiveLetterSpacing);
    lineWidths = lines.map((l) => measureTextWithSpacing(measureCtx, l, effectiveLetterSpacing));
    colHeights = lines.map(() => lineAdvance);
    const measuredTextW = Math.max(style.fontSize * 0.5, ...lineWidths);
    textBlockW =
      style.maxWidth !== undefined ? Math.max(maxTextW, measuredTextW) : measuredTextW;
    textBlockH = Math.max(lineAdvance, lines.length * lineAdvance);

    const extraUnderlineBottom = perLineActive
      ? style.underlineOffsetPx + style.underlineThickness + 2
      : 0;
    padL = style.backgroundPaddingX + accentLeft;
    padR = style.backgroundPaddingX;
    padT = style.backgroundPaddingY + accentTop;
    padB = style.backgroundPaddingY + extraUnderlineBottom;
  }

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

  return {
    writingMode: style.writingMode,
    lines,
    lineWidths,
    lineAdvance,
    charAdvance,
    colHeights,
    textBlockW,
    textBlockH,
    perLineActive,
    padL,
    padR,
    padT,
    padB,
    boxW,
    boxH,
    boxX,
    boxY,
  };
}

interface MeasuredTextLayout {
  style: ReturnType<typeof resolveTextStyle>;
  dw: number;
  dh: number;
  fitScale: number;
  originOffX: number;
  originOffY: number;
  localFrame: number;
  progress: TextAnimationState;
  effectiveLetterSpacing: number;
  lines: string[];
  lineWidths: number[];
  lineAdvance: number;
  charAdvance: number;
  colHeights: number[];
  textBlockW: number;
  textBlockH: number;
  perLineActive: boolean;
  padL: number;
  padR: number;
  padT: number;
  padB: number;
  boxW: number;
  boxH: number;
  boxX: number;
  boxY: number;
  entMotion: TitleMotionTransform;
  extMotion: TitleMotionTransform;
  totalOpacity: number;
  combinedScale: number;
  combinedTx: number;
  combinedTy: number;
  combinedClipRight: number;
  combinedBlur: number;
  combinedMotionBlurX: number;
}

function measureTextLayout(
  ctx: Canvas2DContextLike,
  layer: PlannedLayer,
  width: number,
  height: number,
  fps: number,
  fonts?: FontRegistry,
  styleInput?: ReturnType<typeof resolveTextStyle>,
): MeasuredTextLayout {
  const props = layer.props ?? {};
  const style = styleInput ?? resolveTextStyle(props, fonts);
  const dw = layer.width && layer.width > 0 ? layer.width : 1920;
  const dh = layer.height && layer.height > 0 ? layer.height : 1080;
  const fitScale = Math.min(width / dw, height / dh);
  const originOffX = (width - dw * fitScale) / 2;
  const originOffY = (height - dh * fitScale) / 2;

  const localFrame = layer.quantizedLocalFrame;
  const progress = computeTextAnimationState(layer, fps, style);

  const rawEntranceTracking = style.entrance === 'tracking' ? (1 - progress.entrance) * 24 : 0;
  const rawExitTracking = style.exit === 'tracking' ? (1 - progress.exit) * 24 : 0;
  const effectiveLetterSpacing = style.letterSpacing + rawEntranceTracking + rawExitTracking;

  const layout = computeTextLayoutBox(ctx, style, dw, dh, effectiveLetterSpacing);
  const {
    lines,
    lineWidths,
    lineAdvance,
    charAdvance,
    colHeights,
    textBlockW,
    textBlockH,
    perLineActive,
    padL,
    padR,
    padT,
    padB,
    boxW,
    boxH,
    boxX,
    boxY,
  } = layout;

  const entMotion = evalTitleBlockMotion(style.entrance, progress.entrance, boxW, boxH, dw);
  const extMotion = evalTitleBlockMotion(style.exit, progress.exit, boxW, boxH, dw);
  const totalOpacity = clamp01(entMotion.opacity * extMotion.opacity);

  return {
    style,
    dw,
    dh,
    fitScale,
    originOffX,
    originOffY,
    localFrame,
    progress,
    effectiveLetterSpacing,
    lines,
    lineWidths,
    lineAdvance,
    charAdvance,
    colHeights,
    textBlockW,
    textBlockH,
    perLineActive,
    padL,
    padR,
    padT,
    padB,
    boxW,
    boxH,
    boxX,
    boxY,
    entMotion,
    extMotion,
    totalOpacity,
    combinedScale: entMotion.scale * extMotion.scale,
    combinedTx: entMotion.translateX + extMotion.translateX,
    combinedTy: entMotion.translateY + extMotion.translateY,
    combinedClipRight: Math.max(entMotion.clipRightPct, extMotion.clipRightPct),
    combinedBlur: entMotion.blurPx + extMotion.blurPx,
    combinedMotionBlurX: entMotion.motionBlurX + extMotion.motionBlurX,
  };
}

export function computeTextLayerBounds(
  layer: PlannedLayer,
  width: number,
  height: number,
  fps: number,
  fonts?: FontRegistry,
  options?: { skipBlockMotion?: boolean },
): { x: number; y: number; width: number; height: number } | null {
  const m = measureTextLayout(getTextMeasureCtx(), layer, width, height, fps, fonts);
  const skipMotion = options?.skipBlockMotion === true;
  if (!skipMotion && m.totalOpacity <= 0.002) {
    return null;
  }

  const { style } = m;
  const shadowPad = style.shadowEnabled ? style.shadowBlur * 2.5 : 0;
  const shadowMinX = style.shadowEnabled ? Math.min(0, style.shadowOffsetX) - shadowPad : 0;
  const shadowMaxX = style.shadowEnabled ? Math.max(0, style.shadowOffsetX) + shadowPad : 0;
  const shadowMinY = style.shadowEnabled ? Math.min(0, style.shadowOffsetY) - shadowPad : 0;
  const shadowMaxY = style.shadowEnabled ? Math.max(0, style.shadowOffsetY) + shadowPad : 0;
  const blurPad = skipMotion ? 0 : m.combinedBlur * 3;
  const motionBlurPadX = skipMotion ? 0 : Math.abs(m.combinedMotionBlurX);
  const cursorActive =
    style.typewriterCursor && (style.entrance === 'typewriter' || style.exit === 'typewriter');
  const cursorBlockMax = Math.max(4, Math.round(style.fontSize * 0.5)) + Math.max(4, style.fontSize * 0.15);
  const cursorPadX = cursorActive && style.writingMode !== 'vertical-rl' ? cursorBlockMax : 0;
  const cursorPadY = cursorActive && style.writingMode === 'vertical-rl' ? cursorBlockMax : 0;
  const extraX =
    style.strokeWidth + style.fontSize * 0.55 + blurPad + motionBlurPadX + cursorPadX + 24;
  const extraY =
    style.strokeWidth + style.fontSize * 0.55 + blurPad + m.lineAdvance * 0.5 + cursorPadY + 24;

  const localMinX = m.boxX + shadowMinX - extraX;
  const localMaxX = m.boxX + m.boxW + shadowMaxX + extraX;
  const localMinY = m.boxY + shadowMinY - extraY;
  const localMaxY = m.boxY + m.boxH + shadowMaxY + extraY;

  const centerX = m.boxX + m.boxW / 2;
  const centerY = m.boxY + m.boxH / 2;
  const scale = skipMotion ? 1 : m.combinedScale;
  const tx = skipMotion ? 0 : m.combinedTx;
  const ty = skipMotion ? 0 : m.combinedTy;

  const dMinX = centerX + (localMinX - centerX) * scale + tx;
  const dMaxX = centerX + (localMaxX - centerX) * scale + tx;
  const dMinY = centerY + (localMinY - centerY) * scale + ty;
  const dMaxY = centerY + (localMaxY - centerY) * scale + ty;

  const outMinX = m.originOffX + dMinX * m.fitScale;
  const outMaxX = m.originOffX + dMaxX * m.fitScale;
  const outMinY = m.originOffY + dMinY * m.fitScale;
  const outMaxY = m.originOffY + dMaxY * m.fitScale;

  if (outMaxX <= 0 || outMaxY <= 0 || outMinX >= width || outMinY >= height) {
    return null;
  }

  const x0 = Math.max(0, Math.floor(outMinX / 32) * 32);
  const y0 = Math.max(0, Math.floor(outMinY / 32) * 32);
  const x1 = Math.min(width, Math.ceil(outMaxX / 32) * 32);
  const y1 = Math.min(height, Math.ceil(outMaxY / 32) * 32);
  const cropW = Math.max(0, x1 - x0);
  const cropH = Math.max(0, y1 - y0);
  if (cropW <= 0 || cropH <= 0) return null;
  if (cropW * cropH >= width * height * 0.78) {
    return { x: 0, y: 0, width, height };
  }
  return { x: x0, y: y0, width: cropW, height: cropH };
}

const GPU_OFFLOADABLE_TEXT_MOTIONS = new Set<TextEntrance>([
  'none',
  'fade',
  'scale',
  'slide-up',
  'slide-down',
  'slide-left',
  'slide-right',
  'spring',
]);

export function canOffloadTextMotionToGpu(
  layer: PlannedLayer,
  styleInput?: ReturnType<typeof resolveTextStyle>,
): boolean {
  if (layer.kind !== 'text') return false;
  const style = styleInput ?? resolveTextStyle(layer.props ?? {});
  if (style.entrance === 'none' && style.exit === 'none') return false;
  if (
    !GPU_OFFLOADABLE_TEXT_MOTIONS.has(style.entrance) ||
    !GPU_OFFLOADABLE_TEXT_MOTIONS.has(style.exit)
  ) {
    return false;
  }
  return !style.strikeAnimated && !style.highlightAnimated && style.underlineMode === 'none';
}

export function computeTextGpuSurfaceMotion(
  layer: PlannedLayer,
  width: number,
  height: number,
  fps: number,
  fonts?: FontRegistry,
  styleInput?: ReturnType<typeof resolveTextStyle>,
): SurfaceMotionTransform {
  const m = measureTextLayout(getTextMeasureCtx(), layer, width, height, fps, fonts, styleInput);
  return {
    opacity: m.totalOpacity,
    pivotX: m.originOffX + (m.boxX + m.boxW / 2) * m.fitScale,
    pivotY: m.originOffY + (m.boxY + m.boxH / 2) * m.fitScale,
    translateX: m.combinedTx * m.fitScale,
    translateY: m.combinedTy * m.fitScale,
    scale: m.combinedScale,
  };
}

function drawVerticalGlyph(
  ctx: Canvas2DContextLike,
  ch: string,
  colCenterX: number,
  charCenterY: number,
  style: ResolvedTextStyle,
  glyphShadow: string | undefined,
): void {
  if (!ch || /^\s$/.test(ch)) return;
  const isAsciiAlnum = /^[A-Za-z0-9]$/.test(ch);
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (typeof ctx.letterSpacing === 'string') {
    ctx.letterSpacing = '0px';
  }
  if (isAsciiAlnum) {
    ctx.translate(colCenterX, charCenterY);
    ctx.rotate(Math.PI / 2);
    drawStyledText(ctx, ch, 0, 0, {
      fillColor: style.color,
      strokeColor: style.strokeColor,
      strokeWidth: style.strokeWidth,
      letterSpacing: 0,
      shadowColor: glyphShadow,
      shadowBlur: style.shadowBlur,
      shadowOffsetX: style.shadowOffsetX,
      shadowOffsetY: style.shadowOffsetY,
    });
  } else {
    drawStyledText(ctx, ch, colCenterX, charCenterY, {
      fillColor: style.color,
      strokeColor: style.strokeColor,
      strokeWidth: style.strokeWidth,
      letterSpacing: 0,
      shadowColor: glyphShadow,
      shadowBlur: style.shadowBlur,
      shadowOffsetX: style.shadowOffsetX,
      shadowOffsetY: style.shadowOffsetY,
    });
  }
  ctx.restore();
}

export function renderTextLayerToContext(
  ctx: Canvas2DContextLike,
  layer: PlannedLayer,
  width: number,
  height: number,
  fps: number,
  fonts?: FontRegistry,
  options?: { skipBlockMotion?: boolean },
): void {
  const m = measureTextLayout(ctx, layer, width, height, fps, fonts);
  const {
    style,
    fitScale,
    originOffX,
    originOffY,
    localFrame,
    progress,
    effectiveLetterSpacing,
    lines,
    lineWidths,
    lineAdvance,
    charAdvance,
    colHeights,
    textBlockW,
    textBlockH,
    perLineActive,
    padL,
    padT,
    boxW,
    boxH,
    boxX,
    boxY,
    totalOpacity,
    combinedScale,
    combinedTx,
    combinedTy,
    combinedClipRight,
    combinedBlur,
    combinedMotionBlurX,
  } = m;

  const skipMotion = options?.skipBlockMotion === true;
  if (!skipMotion && totalOpacity <= 0.002) {
    return;
  }

  ctx.save();
  ctx.translate(originOffX, originOffY);
  ctx.scale(fitScale, fitScale);

  if (!skipMotion) {
    ctx.globalAlpha *= totalOpacity;
    const centerX = boxX + boxW / 2;
    const centerY = boxY + boxH / 2;
    ctx.translate(centerX + combinedTx, centerY + combinedTy);
    ctx.scale(combinedScale, combinedScale);
    ctx.translate(-centerX, -centerY);

    if (combinedBlur > 0.25 && 'filter' in ctx) {
      (ctx as unknown as { filter: string }).filter = `blur(${combinedBlur.toFixed(1)}px)`;
    }

    if (combinedClipRight > 0.01) {
      ctx.beginPath();
      if (style.writingMode === 'vertical-rl') {
        const visibleH = Math.max(0, boxH * (1 - combinedClipRight / 100));
        ctx.rect(boxX - 24, boxY - 24, boxW + 48, visibleH + 48);
      } else {
        const visibleW = Math.max(0, boxW * (1 - combinedClipRight / 100));
        ctx.rect(boxX - 24, boxY - 24, visibleW + 48, boxH + 48);
      }
      ctx.clip();
    }
  }

  const hasCardBg =
    style.backgroundOpacity > 0 && style.backgroundColor.trim().toLowerCase() !== 'transparent';
  const shadowRgba =
    style.shadowEnabled &&
    (style.shadowBlur > 0 || style.shadowOffsetX !== 0 || style.shadowOffsetY !== 0)
      ? cssColorWithAlpha(style.shadowColor, style.shadowOpacity / 100)
      : undefined;

  const hlStartFrame = Math.max(0, style.highlightStartSec * fps);
  const hlSpanFrames = Math.max(1, style.highlightDurationSec * fps);
  const rawHlP = style.highlightAnimated
    ? clamp01((localFrame - hlStartFrame) / hlSpanFrames)
    : 1;
  const hlTimedP = style.highlightAnimated ? 1 - Math.pow(1 - rawHlP, 4) : 1;
  const hlEntranceP =
    style.entrance === 'highlighter' ? 1 - Math.pow(1 - progress.entrance, 4) : 1;
  const showHighlight = style.highlightAnimated || style.entrance === 'highlighter';
  const hlScaleX = showHighlight ? hlEntranceP * hlTimedP : 0;

  const textOriginX = boxX + padL;
  const textOriginY = boxY + padT;

  const typingProgress = Math.min(
    style.entrance === 'typewriter' ? progress.entrance : 1,
    style.exit === 'typewriter' ? progress.exit : 1,
  );
  const baselineProgress = Math.min(
    style.entrance === 'baseline-up' ? progress.entrance : 1,
    style.exit === 'baseline-up' ? progress.exit : 1,
  );
  const staggerMode =
    style.entrance === 'word-stagger' || style.exit === 'word-stagger'
      ? 'word'
      : style.entrance === 'stagger-up' || style.exit === 'stagger-up'
        ? 'char'
        : null;
  const staggerProgress = Math.min(
    style.entrance === 'stagger-up' || style.entrance === 'word-stagger' ? progress.entrance : 1,
    style.exit === 'stagger-up' || style.exit === 'word-stagger' ? progress.exit : 1,
  );

  const cursorActive =
    style.typewriterCursor &&
    (style.entrance === 'typewriter' || style.exit === 'typewriter') &&
    !(style.exit === 'typewriter' && progress.exit <= 0.002);
  const blinkOn = Math.floor((localFrame / Math.max(1, fps)) * 2) % 2 === 0;
  const glyphShadow = !hasCardBg ? shadowRgba : undefined;

  const renderTextBody = (): void => {
    // Card background + shadow + accent bar
    if (hasCardBg) {
      ctx.save();
      if (shadowRgba) {
        ctx.shadowColor = shadowRgba;
        ctx.shadowBlur = style.shadowBlur;
        ctx.shadowOffsetX = style.shadowOffsetX;
        ctx.shadowOffsetY = style.shadowOffsetY;
      }
      ctx.fillStyle = cssColorWithAlpha(style.backgroundColor, style.backgroundOpacity / 100);
      drawRoundedRectPath(ctx, boxX, boxY, boxW, boxH, style.backgroundRadius);
      ctx.fill();
      ctx.restore();
    }

    if (style.accentBarPosition !== 'none') {
      ctx.save();
      if (hasCardBg && style.backgroundRadius > 0) {
        drawRoundedRectPath(ctx, boxX, boxY, boxW, boxH, style.backgroundRadius);
        ctx.clip();
      }
      ctx.fillStyle = style.accentBarColor;
      if (style.accentBarPosition === 'left') {
        ctx.fillRect(boxX, boxY, style.accentBarWidth, boxH);
      } else {
        ctx.fillRect(boxX, boxY, boxW, style.accentBarWidth);
      }
      ctx.restore();
    }

    if (style.writingMode === 'vertical-rl') {
      const colOriginY = (colH: number): number =>
        style.align === 'center'
          ? textOriginY + (textBlockH - colH) / 2
          : style.align === 'right'
            ? textOriginY + (textBlockH - colH)
            : textOriginY;
      const colCenterXAt = (ci: number): number =>
        textOriginX + textBlockW - lineAdvance * (ci + 0.5);

      if (showHighlight && hlScaleX > 0.002) {
        const padEm = style.fontSize * 0.12;
        const hlW = (style.fontSize * style.highlightHeightPct) / 100;
        ctx.save();
        ctx.fillStyle = cssColorWithAlpha(style.highlightColor, style.highlightOpacity / 100);
        for (let ci = 0; ci < lines.length; ci += 1) {
          const ch = colHeights[ci] ?? 0;
          if (!lines[ci]?.trim() || ch <= 0) continue;
          const cx = colCenterXAt(ci);
          const cy = colOriginY(ch) - padEm;
          const fullH = ch + padEm * 2;
          drawRoundedRectPath(ctx, cx - hlW / 2, cy, hlW, fullH * hlScaleX, 4);
          ctx.fill();
        }
        ctx.restore();
      }

      if (perLineActive) {
        for (let ci = 0; ci < lines.length; ci += 1) {
          const ch = colHeights[ci] ?? 0;
          if (!lines[ci]?.trim() || ch <= 0) continue;
          const ulP = underlineLineProgress(
            ci,
            localFrame,
            fps,
            style.underlineLineTimesSec,
            style.underlineDurationSec,
          );
          if (ulP <= 0.002) continue;
          const cx = colCenterXAt(ci);
          const cy = colOriginY(ch);
          const ulX = cx + style.fontSize * 0.52 + style.underlineOffsetPx;
          ctx.save();
          ctx.fillStyle = style.underlineColor;
          drawRoundedRectPath(
            ctx,
            ulX,
            cy,
            style.underlineThickness,
            Math.max(2, ch * ulP),
            style.underlineThickness / 2,
          );
          ctx.fill();
          ctx.restore();
        }
      }

      const vCursorW = style.fontSize * 0.92;
      const vCursorH = Math.max(4, Math.round(style.fontSize * 0.5));
      const vCursorGap = Math.max(2, style.fontSize * 0.08);

      if (typingProgress < 1) {
        const allGraphemes = segmentGraphemes(style.text);
        const revealCount = Math.floor(allGraphemes.length * typingProgress);
        let consumed = 0;
        let cursorX = colCenterXAt(0) - vCursorW / 2;
        let cursorY = colOriginY(colHeights[0] ?? 0);
        for (let ci = 0; ci < lines.length; ci += 1) {
          const col = lines[ci]!;
          const ch = colHeights[ci] ?? 0;
          const cx = colCenterXAt(ci);
          const cy = colOriginY(ch);
          const colChars = segmentGraphemes(col);
          const visibleCount = clamp(revealCount - consumed, 0, colChars.length);
          consumed += colChars.length + (ci < lines.length - 1 ? 1 : 0);
          for (let ki = 0; ki < visibleCount; ki += 1) {
            drawVerticalGlyph(
              ctx,
              colChars[ki]!,
              cx,
              cy + ki * charAdvance + charAdvance / 2,
              style,
              glyphShadow,
            );
          }
          if (visibleCount > 0) {
            cursorX = cx - vCursorW / 2;
            cursorY = cy + visibleCount * charAdvance + vCursorGap;
          }
        }
        if (cursorActive) {
          ctx.save();
          ctx.fillStyle = style.typewriterCursorColor;
          ctx.fillRect(cursorX, cursorY, vCursorW, vCursorH);
          ctx.restore();
        }
      } else if (baselineProgress < 1) {
        const totalStagger = Math.min(0.45, Math.max(0, lines.length - 1) * 0.14);
        const step = lines.length > 1 ? totalStagger / (lines.length - 1) : 0;
        const win = Math.max(0.25, 1 - totalStagger);
        for (let ci = 0; ci < lines.length; ci += 1) {
          const col = lines[ci]!;
          const ch = colHeights[ci] ?? 0;
          const cx = colCenterXAt(ci);
          const cy = colOriginY(ch);
          const lp = clamp01((baselineProgress - ci * step) / win);
          const eased = 1 - Math.pow(1 - lp, 4);
          ctx.save();
          ctx.beginPath();
          ctx.rect(
            cx - lineAdvance / 2,
            cy - charAdvance * 0.12,
            lineAdvance,
            Math.max(ch, charAdvance) + charAdvance * 0.24,
          );
          ctx.clip();
          const offsetX = (1 - eased) * lineAdvance * 1.16;
          const colChars = segmentGraphemes(col);
          for (let ki = 0; ki < colChars.length; ki += 1) {
            drawVerticalGlyph(
              ctx,
              colChars[ki]!,
              cx + offsetX,
              cy + ki * charAdvance + charAdvance / 2,
              style,
              glyphShadow,
            );
          }
          ctx.restore();
        }
      } else if (staggerMode && staggerProgress < 1) {
        const allUnits =
          staggerMode === 'word' ? segmentWords(style.text) : segmentGraphemes(style.text);
        const totalVisible = allUnits.filter((u) => !/^\s+$/.test(u)).length;
        const win = 0.45;
        let seen = 0;
        for (let ci = 0; ci < lines.length; ci += 1) {
          const col = lines[ci]!;
          const ch = colHeights[ci] ?? 0;
          const cx = colCenterXAt(ci);
          const cy = colOriginY(ch);
          const units = staggerMode === 'word' ? segmentWords(col) : segmentGraphemes(col);
          let ki = 0;
          for (const unit of units) {
            const unitChars = segmentGraphemes(unit);
            if (!/^\s+$/.test(unit)) {
              const start = totalVisible > 1 ? (seen / (totalVisible - 1)) * (1 - win) : 0;
              seen += 1;
              const lp = clamp01((staggerProgress - start) / win);
              const eased = 1 - Math.pow(1 - lp, 4);
              if (eased > 0.005) {
                ctx.save();
                ctx.globalAlpha *= eased;
                for (let j = 0; j < unitChars.length; j += 1) {
                  drawVerticalGlyph(
                    ctx,
                    unitChars[j]!,
                    cx,
                    cy + (ki + j) * charAdvance + charAdvance / 2 + (1 - eased) * charAdvance * 0.42,
                    style,
                    glyphShadow,
                  );
                }
                ctx.restore();
              }
            }
            ki += unitChars.length;
          }
        }
      } else {
        for (let ci = 0; ci < lines.length; ci += 1) {
          const col = lines[ci]!;
          const ch = colHeights[ci] ?? 0;
          const cx = colCenterXAt(ci);
          const cy = colOriginY(ch);
          const colChars = segmentGraphemes(col);
          for (let ki = 0; ki < colChars.length; ki += 1) {
            drawVerticalGlyph(
              ctx,
              colChars[ki]!,
              cx,
              cy + ki * charAdvance + charAdvance / 2,
              style,
              glyphShadow,
            );
          }
          if (style.textDecoration === 'underline' && ch > 0) {
            ctx.save();
            ctx.fillStyle = style.color;
            ctx.fillRect(
              cx + style.fontSize * 0.52,
              cy,
              Math.max(2, style.fontSize * 0.06),
              ch,
            );
            ctx.restore();
          }
        }
        if (cursorActive && style.entrance === 'typewriter' && blinkOn) {
          const lastCi = Math.max(0, lines.length - 1);
          const lastCh = colHeights[lastCi] ?? 0;
          const lastCx = colCenterXAt(lastCi);
          const lastCy = colOriginY(lastCh);
          ctx.save();
          ctx.fillStyle = style.typewriterCursorColor;
          ctx.fillRect(lastCx - vCursorW / 2, lastCy + lastCh + vCursorGap, vCursorW, vCursorH);
          ctx.restore();
        }
      }

      if (style.strikeAnimated) {
        const strikeStartFrame = Math.max(0, style.strikeStartSec * fps);
        const strikeSpanFrames = Math.max(1, style.strikeDurationSec * fps);
        const rawStrikeP = clamp01((localFrame - strikeStartFrame) / strikeSpanFrames);
        const strikeP = 1 - Math.pow(1 - rawStrikeP, 3);
        if (strikeP > 0.002) {
          ctx.save();
          ctx.fillStyle = style.strikeColor;
          for (let ci = 0; ci < lines.length; ci += 1) {
            const cx = colCenterXAt(ci);
            const strikeX = cx - style.strikeThickness / 2;
            drawRoundedRectPath(
              ctx,
              strikeX,
              boxY,
              style.strikeThickness,
              boxH * strikeP,
              style.strikeThickness / 2,
            );
            ctx.fill();
          }
          ctx.restore();
        }
      }
      return;
    }

    // Horizontal mode
    if (showHighlight && hlScaleX > 0.002) {
      const padEm = style.fontSize * 0.12;
      const hlX = textOriginX - padEm;
      const hlFullW = textBlockW + padEm * 2;
      const hlH = (textBlockH * style.highlightHeightPct) / 100;
      const hlY = textOriginY + textBlockH - hlH - style.fontSize * 0.06;
      ctx.save();
      ctx.fillStyle = cssColorWithAlpha(style.highlightColor, style.highlightOpacity / 100);
      drawRoundedRectPath(ctx, hlX, hlY, hlFullW * hlScaleX, hlH, 4);
      ctx.fill();
      ctx.restore();
    }

    if (perLineActive) {
      for (let li = 0; li < lines.length; li += 1) {
        const lw = lineWidths[li] ?? 0;
        if (!lines[li]?.trim() || lw <= 0) continue;
        const ulP = underlineLineProgress(
          li,
          localFrame,
          fps,
          style.underlineLineTimesSec,
          style.underlineDurationSec,
        );
        if (ulP <= 0.002) continue;
        const lineX =
          style.align === 'center'
            ? textOriginX + (textBlockW - lw) / 2
            : style.align === 'right'
              ? textOriginX + (textBlockW - lw)
              : textOriginX;
        const baselineBottom = textOriginY + li * lineAdvance + style.fontSize * 0.96;
        ctx.save();
        ctx.fillStyle = style.underlineColor;
        drawRoundedRectPath(
          ctx,
          lineX,
          baselineBottom + style.underlineOffsetPx,
          Math.max(2, lw * ulP),
          style.underlineThickness,
          style.underlineThickness / 2,
        );
        ctx.fill();
        ctx.restore();
      }
    }

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    const hCursorH = style.fontSize * 0.92;
    const hCursorW = Math.max(4, Math.round(style.fontSize * 0.5));
    const hCursorGap = Math.max(2, style.fontSize * 0.08);
    const lineXAt = (li: number): number => {
      const lw = lineWidths[li] ?? 0;
      return style.align === 'center'
        ? textOriginX + (textBlockW - lw) / 2
        : style.align === 'right'
          ? textOriginX + (textBlockW - lw)
          : textOriginX;
    };

    if (typingProgress < 1) {
      const allGraphemes = segmentGraphemes(style.text);
      const revealCount = Math.floor(allGraphemes.length * typingProgress);
      let consumed = 0;
      let cursorX = lineXAt(0);
      let cursorY = textOriginY + lineAdvance / 2 - hCursorH / 2;
      for (let li = 0; li < lines.length; li += 1) {
        const line = lines[li]!;
        const lineX = lineXAt(li);
        const lineCenterY = textOriginY + li * lineAdvance + lineAdvance / 2;
        const lineGraphemes = segmentGraphemes(line);
        const visibleCount = clamp(revealCount - consumed, 0, lineGraphemes.length);
        consumed += lineGraphemes.length + (li < lines.length - 1 ? 1 : 0);
        const visibleText = lineGraphemes.slice(0, visibleCount).join('');
        if (visibleText) {
          drawStyledText(ctx, visibleText, lineX, lineCenterY, {
            fillColor: style.color,
            strokeColor: style.strokeColor,
            strokeWidth: style.strokeWidth,
            letterSpacing: effectiveLetterSpacing,
            shadowColor: glyphShadow,
            shadowBlur: style.shadowBlur,
            shadowOffsetX: style.shadowOffsetX,
            shadowOffsetY: style.shadowOffsetY,
          });
          const visW = measureTextWithSpacing(ctx, visibleText, effectiveLetterSpacing);
          cursorX = lineX + visW + hCursorGap;
          cursorY = lineCenterY - hCursorH / 2;
        }
      }
      if (cursorActive) {
        ctx.save();
        ctx.fillStyle = style.typewriterCursorColor;
        ctx.fillRect(cursorX, cursorY, hCursorW, hCursorH);
        ctx.restore();
      }
    } else if (baselineProgress < 1) {
      const totalStagger = Math.min(0.45, Math.max(0, lines.length - 1) * 0.14);
      const step = lines.length > 1 ? totalStagger / (lines.length - 1) : 0;
      const win = Math.max(0.25, 1 - totalStagger);
      for (let li = 0; li < lines.length; li += 1) {
        const line = lines[li]!;
        const lw = lineWidths[li]!;
        const lineX = lineXAt(li);
        const lineTopY = textOriginY + li * lineAdvance;
        const lp = clamp01((baselineProgress - li * step) / win);
        const eased = 1 - Math.pow(1 - lp, 4);
        ctx.save();
        ctx.beginPath();
        ctx.rect(
          lineX - style.fontSize * 0.1,
          lineTopY - style.fontSize * 0.12,
          lw + style.fontSize * 0.2,
          lineAdvance + style.fontSize * 0.12,
        );
        ctx.clip();
        const offsetY = (1 - eased) * lineAdvance * 1.16;
        drawStyledText(ctx, line, lineX, lineTopY + lineAdvance / 2 + offsetY, {
          fillColor: style.color,
          strokeColor: style.strokeColor,
          strokeWidth: style.strokeWidth,
          letterSpacing: effectiveLetterSpacing,
          shadowColor: glyphShadow,
          shadowBlur: style.shadowBlur,
          shadowOffsetX: style.shadowOffsetX,
          shadowOffsetY: style.shadowOffsetY,
        });
        ctx.restore();
      }
    } else if (staggerMode && staggerProgress < 1) {
      const allUnits =
        staggerMode === 'word' ? segmentWords(style.text) : segmentGraphemes(style.text);
      const totalVisible = allUnits.filter((u) => !/^\s+$/.test(u)).length;
      const win = 0.45;
      let seen = 0;
      for (let li = 0; li < lines.length; li += 1) {
        const line = lines[li]!;
        let cursorX = lineXAt(li);
        const lineCenterY = textOriginY + li * lineAdvance + lineAdvance / 2;
        const units = staggerMode === 'word' ? segmentWords(line) : segmentGraphemes(line);
        for (const unit of units) {
          const uw = measureTextWithSpacing(ctx, unit, effectiveLetterSpacing);
          if (!/^\s+$/.test(unit)) {
            const start = totalVisible > 1 ? (seen / (totalVisible - 1)) * (1 - win) : 0;
            seen += 1;
            const lp = clamp01((staggerProgress - start) / win);
            const eased = 1 - Math.pow(1 - lp, 4);
            if (eased > 0.005) {
              ctx.save();
              ctx.globalAlpha *= eased;
              drawStyledText(ctx, unit, cursorX, lineCenterY + (1 - eased) * lineAdvance * 0.42, {
                fillColor: style.color,
                strokeColor: style.strokeColor,
                strokeWidth: style.strokeWidth,
                letterSpacing: effectiveLetterSpacing,
                shadowColor: glyphShadow,
                shadowBlur: style.shadowBlur,
                shadowOffsetX: style.shadowOffsetX,
                shadowOffsetY: style.shadowOffsetY,
              });
              ctx.restore();
            }
          }
          cursorX += uw + (Math.abs(effectiveLetterSpacing) > 1e-3 ? effectiveLetterSpacing : 0);
        }
      }
    } else {
      for (let li = 0; li < lines.length; li += 1) {
        const line = lines[li]!;
        const lw = lineWidths[li]!;
        const lineX = lineXAt(li);
        const lineCenterY = textOriginY + li * lineAdvance + lineAdvance / 2;
        drawStyledText(ctx, line, lineX, lineCenterY, {
          fillColor: style.color,
          strokeColor: style.strokeColor,
          strokeWidth: style.strokeWidth,
          letterSpacing: effectiveLetterSpacing,
          shadowColor: glyphShadow,
          shadowBlur: style.shadowBlur,
          shadowOffsetX: style.shadowOffsetX,
          shadowOffsetY: style.shadowOffsetY,
        });
        if (style.textDecoration === 'underline' && lw > 0) {
          ctx.save();
          ctx.fillStyle = style.color;
          ctx.fillRect(
            lineX,
            textOriginY + li * lineAdvance + style.fontSize * 0.98,
            lw,
            Math.max(2, style.fontSize * 0.06),
          );
          ctx.restore();
        }
      }
      if (cursorActive && style.entrance === 'typewriter' && blinkOn) {
        const lastLi = Math.max(0, lines.length - 1);
        const lastLw = lineWidths[lastLi] ?? 0;
        const lastLineX = lineXAt(lastLi);
        const lastCenterY = textOriginY + lastLi * lineAdvance + lineAdvance / 2;
        ctx.save();
        ctx.fillStyle = style.typewriterCursorColor;
        ctx.fillRect(
          lastLineX + lastLw + hCursorGap,
          lastCenterY - hCursorH / 2,
          hCursorW,
          hCursorH,
        );
        ctx.restore();
      }
    }

    if (style.strikeAnimated) {
      const strikeStartFrame = Math.max(0, style.strikeStartSec * fps);
      const strikeSpanFrames = Math.max(1, style.strikeDurationSec * fps);
      const rawStrikeP = clamp01((localFrame - strikeStartFrame) / strikeSpanFrames);
      const strikeP = 1 - Math.pow(1 - rawStrikeP, 3);
      if (strikeP > 0.002) {
        const strikeY = boxY + boxH * 0.52 - style.strikeThickness / 2;
        ctx.save();
        ctx.fillStyle = style.strikeColor;
        drawRoundedRectPath(
          ctx,
          boxX,
          strikeY,
          boxW * strikeP,
          style.strikeThickness,
          style.strikeThickness / 2,
        );
        ctx.fill();
        ctx.restore();
      }
    }
  };

  if (!skipMotion && Math.abs(combinedMotionBlurX) > 1.0) {
    const taps: ReadonlyArray<readonly [number, number]> = [
      [0.9, 0.14],
      [0.55, 0.22],
      [0.25, 0.3],
    ];
    for (const [frac, alpha] of taps) {
      ctx.save();
      ctx.globalAlpha *= alpha;
      ctx.translate(combinedMotionBlurX * frac, 0);
      renderTextBody();
      ctx.restore();
    }
  }
  renderTextBody();

  ctx.restore();
}

// ── 2. 7 Vector Shapes ───────────────────────────────────────────────────────

export type VectorDashPattern = 'solid' | 'dashed' | 'dotted';
export type VectorFlowDirection = 'right' | 'left' | 'up' | 'down';
export type VectorBranchStyle = 'curved' | 'elbow';

export interface ResolvedVectorShape {
  kind: VectorShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  strokeWidth: number;
  dashPattern: VectorDashPattern;
  opacity: number;
  cornerRadius: number;
  fillColor: string;
  fillOpacity: number;
  arrowHeadSize: number;
  bidirectional: boolean;
  direction: VectorFlowDirection;
  branchCount: number;
  branchStyle: VectorBranchStyle;
  pathPoints: Array<[number, number]>;
  pathSmooth: boolean;
  showEndArrow: boolean;
  showHeadDot: boolean;
  drawDurationSec: number;
  drawStartSec: number;
  wipeEntranceFrames: number;
}

const DEFAULT_PATH_POINTS: Array<[number, number]> = [
  [0.18, 0.65],
  [0.42, 0.42],
  [0.65, 0.52],
  [0.84, 0.28],
];

export function isVectorShapeKind(value: unknown): value is VectorShapeKind {
  return (
    value === 'line' ||
    value === 'rect' ||
    value === 'arrow' ||
    value === 'path' ||
    value === 'converge-arrows' ||
    value === 'diverge-arrows' ||
    value === 'bracket-arrow'
  );
}

export function isTopologyVectorShape(kind: VectorShapeKind): boolean {
  return (
    kind === 'converge-arrows' || kind === 'diverge-arrows' || kind === 'bracket-arrow'
  );
}

function parsePathPoints(
  raw: unknown,
  fallback: Array<[number, number]> = DEFAULT_PATH_POINTS,
): Array<[number, number]> {
  if (!Array.isArray(raw) || raw.length < 2) return fallback;
  const pts: Array<[number, number]> = [];
  for (const entry of raw.slice(0, 64)) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const x = Number(entry[0]);
    const y = Number(entry[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    pts.push([clamp01(x), clamp01(y)]);
  }
  return pts.length >= 2 ? pts : fallback;
}

export function resolveVectorShape(props: Record<string, unknown> = {}): ResolvedVectorShape | null {
  const rawKind = props.shapeKind;
  if (!isVectorShapeKind(rawKind)) return null;
  const d = VECTOR_SHAPE_DEFAULTS[rawKind] as Record<string, unknown>;
  const dashPattern: VectorDashPattern =
    props.dashPattern === 'dashed' || props.dashPattern === 'dotted' ? props.dashPattern : 'solid';
  const direction: VectorFlowDirection =
    props.direction === 'left' ||
    props.direction === 'right' ||
    props.direction === 'up' ||
    props.direction === 'down'
      ? props.direction
      : ((d.direction as VectorFlowDirection | undefined) ?? 'right');
  const branchStyle: VectorBranchStyle =
    props.branchStyle === 'curved' || props.branchStyle === 'elbow'
      ? props.branchStyle
      : ((d.branchStyle as VectorBranchStyle | undefined) ?? 'curved');

  const drawDurationSec = num(props.drawDurationSec, Number(d.drawDurationSec ?? 0), 0, 15);
  const wipeEntranceFrames =
    rawKind === 'rect' && drawDurationSec <= 0 && props.entrance === 'wipe'
      ? Math.round(num(props.entranceFrames, 12, 1, 300))
      : 0;

  return {
    kind: rawKind,
    x1: num(props.x1, Number(d.x1 ?? 0.25), 0, 1),
    y1: num(props.y1, Number(d.y1 ?? 0.5), 0, 1),
    x2: num(props.x2, Number(d.x2 ?? 0.75), 0, 1),
    y2: num(props.y2, Number(d.y2 ?? 0.5), 0, 1),
    x: num(props.x, Number(d.x ?? 0.25), 0, 1),
    y: num(props.y, Number(d.y ?? 0.25), 0, 1),
    width: num(props.width, Number(d.width ?? 0.5), 0.01, 1),
    height: num(props.height, Number(d.height ?? 0.5), 0.01, 1),
    color: str(props.color, String(d.color ?? '#d4af37')),
    strokeWidth:
      rawKind === 'rect'
        ? num(props.strokeWidth, Number(d.strokeWidth ?? 3), 0, 30)
        : num(props.strokeWidth, Number(d.strokeWidth ?? 2), 1, 30),
    dashPattern,
    opacity: num(props.opacity, Number(d.opacity ?? 100), 0, 100),
    cornerRadius: num(props.cornerRadius, Number(d.cornerRadius ?? 0), 0, 80),
    fillColor: str(props.fillColor, String(d.fillColor ?? '#000000')),
    fillOpacity: num(props.fillOpacity, Number(d.fillOpacity ?? 0), 0, 100),
    arrowHeadSize: num(props.arrowHeadSize, Number(d.arrowHeadSize ?? 16), 6, 48),
    bidirectional: props.bidirectional === true,
    direction,
    branchCount: Math.round(num(props.branchCount, Number(d.branchCount ?? 3), 2, 6)),
    branchStyle,
    pathPoints: parsePathPoints(props.pathPoints, (d.pathPoints as Array<[number, number]>) ?? DEFAULT_PATH_POINTS),
    pathSmooth: props.pathSmooth !== false,
    showEndArrow: props.showEndArrow !== false,
    showHeadDot: props.showHeadDot !== false,
    drawDurationSec,
    drawStartSec: num(props.drawStartSec, Number(d.drawStartSec ?? 0), 0, 60),
    wipeEntranceFrames,
  };
}

interface Pt2 {
  x: number;
  y: number;
}

function buildSampledPolyline(
  points: ReadonlyArray<readonly [number, number]>,
  canvasW: number,
  canvasH: number,
  smooth: boolean,
): {
  dense: Pt2[];
  cumLen: number[];
  totalLen: number;
  sampleAt: (t: number) => { x: number; y: number; angleDeg: number };
} {
  const pts = (points.length >= 2 ? points : DEFAULT_PATH_POINTS).map(([nx, ny]) => ({
    x: nx * canvasW,
    y: ny * canvasH,
  }));
  const dense: Pt2[] = [{ ...pts[0]! }];

  if (!smooth) {
    for (let i = 1; i < pts.length; i += 1) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      for (let s = 1; s <= 16; s += 1) {
        const t = s / 16;
        dense.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    }
  } else {
    for (let i = 0; i < pts.length - 1; i += 1) {
      const p0 = pts[Math.max(0, i - 1)]!;
      const p1 = pts[i]!;
      const p2 = pts[i + 1]!;
      const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      for (let s = 1; s <= 24; s += 1) {
        const t = s / 24;
        const u = 1 - t;
        dense.push({
          x: u * u * u * p1.x + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * p2.x,
          y: u * u * u * p1.y + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * p2.y,
        });
      }
    }
  }

  const cumLen = [0];
  let totalLen = 0;
  for (let i = 1; i < dense.length; i += 1) {
    totalLen += Math.hypot(dense[i]!.x - dense[i - 1]!.x, dense[i]!.y - dense[i - 1]!.y);
    cumLen.push(totalLen);
  }
  const safeTotal = Math.max(1, totalLen);

  return {
    dense,
    cumLen,
    totalLen: safeTotal,
    sampleAt: (rawT: number) => {
      const target = clamp01(rawT) * safeTotal;
      let idx = 1;
      while (idx < cumLen.length - 1 && cumLen[idx]! < target) idx += 1;
      const prevL = cumLen[idx - 1] ?? 0;
      const nextL = cumLen[idx] ?? safeTotal;
      const localT = clamp01((target - prevL) / Math.max(1e-4, nextL - prevL));
      const a = dense[idx - 1] ?? dense[0]!;
      const b = dense[idx] ?? a;
      return {
        x: a.x + (b.x - a.x) * localT,
        y: a.y + (b.y - a.y) * localT,
        angleDeg: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
      };
    },
  };
}

function strokePartialDense(
  ctx: Canvas2DContextLike,
  dense: readonly Pt2[],
  cumLen: readonly number[],
  totalLen: number,
  progress: number,
): void {
  const p = clamp01(progress);
  if (p <= 0.001 || dense.length < 2) return;
  const target = p * totalLen;
  ctx.beginPath();
  ctx.moveTo(dense[0]!.x, dense[0]!.y);
  for (let i = 1; i < dense.length; i += 1) {
    const l = cumLen[i]!;
    if (l <= target) {
      ctx.lineTo(dense[i]!.x, dense[i]!.y);
    } else {
      const prevL = cumLen[i - 1] ?? 0;
      const frac = clamp01((target - prevL) / Math.max(1e-4, l - prevL));
      const a = dense[i - 1]!;
      const b = dense[i]!;
      ctx.lineTo(a.x + (b.x - a.x) * frac, a.y + (b.y - a.y) * frac);
      break;
    }
  }
  ctx.stroke();
}

function sampleCubicSegment(p0: Pt2, c1: Pt2, c2: Pt2, p3: Pt2, steps = 24): {
  dense: Pt2[];
  cumLen: number[];
  totalLen: number;
} {
  const dense: Pt2[] = [p0];
  for (let s = 1; s <= steps; s += 1) {
    const t = s / steps;
    const u = 1 - t;
    dense.push({
      x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y,
    });
  }
  const cumLen = [0];
  let totalLen = 0;
  for (let i = 1; i < dense.length; i += 1) {
    totalLen += Math.hypot(dense[i]!.x - dense[i - 1]!.x, dense[i]!.y - dense[i - 1]!.y);
    cumLen.push(totalLen);
  }
  return { dense, cumLen, totalLen: Math.max(1, totalLen) };
}

function samplePolylineSegments(pts: readonly Pt2[]): {
  dense: Pt2[];
  cumLen: number[];
  totalLen: number;
} {
  const dense: Pt2[] = [pts[0]!];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    for (let s = 1; s <= 12; s += 1) {
      const t = s / 12;
      dense.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  const cumLen = [0];
  let totalLen = 0;
  for (let i = 1; i < dense.length; i += 1) {
    totalLen += Math.hypot(dense[i]!.x - dense[i - 1]!.x, dense[i]!.y - dense[i - 1]!.y);
    cumLen.push(totalLen);
  }
  return { dense, cumLen, totalLen: Math.max(1, totalLen) };
}

function dashSegmentsFor(shape: ResolvedVectorShape): number[] {
  if (shape.dashPattern === 'dashed') return [shape.strokeWidth * 3.5, shape.strokeWidth * 2];
  if (shape.dashPattern === 'dotted') return [shape.strokeWidth, shape.strokeWidth * 1.8];
  return [];
}

function drawArrowheadTriangle(
  ctx: Canvas2DContextLike,
  tip: Pt2,
  dirX: number,
  dirY: number,
  headSize: number,
  color: string,
  alpha = 1,
): void {
  if (alpha <= 0.01) return;
  const perpX = -dirY;
  const perpY = dirX;
  const b1x = tip.x - dirX * headSize + perpX * (headSize * 0.48);
  const b1y = tip.y - dirY * headSize + perpY * (headSize * 0.48);
  const b2x = tip.x - dirX * headSize - perpX * (headSize * 0.48);
  const b2y = tip.y - dirY * headSize - perpY * (headSize * 0.48);
  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(b1x, b1y);
  ctx.lineTo(b2x, b2y);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function renderVectorShapeToContext(
  ctx: Canvas2DContextLike,
  shape: ResolvedVectorShape,
  width: number,
  height: number,
  localFrame: number,
  fps: number,
): void {
  const curSec = fps > 0 ? localFrame / fps : 0;
  const usesRectWipe = shape.kind === 'rect' && shape.drawDurationSec <= 0 && shape.wipeEntranceFrames > 0;
  const rawP =
    shape.drawDurationSec > 0
      ? clamp01((curSec - shape.drawStartSec) / Math.max(0.05, shape.drawDurationSec))
      : usesRectWipe
        ? clamp01(localFrame / shape.wipeEntranceFrames)
        : 1;
  const drawP =
    shape.drawDurationSec > 0 || usesRectWipe ? 1 - Math.pow(1 - rawP, 3) : 1;
  const animated = (shape.drawDurationSec > 0 || usesRectWipe) && drawP < 0.9999;

  ctx.save();
  ctx.globalAlpha *= clamp01(shape.opacity / 100);
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineWidth = shape.strokeWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const dash = dashSegmentsFor(shape);
  ctx.setLineDash(dash);

  if (shape.kind === 'path') {
    const geom = buildSampledPolyline(shape.pathPoints, width, height, shape.pathSmooth);
    const head = geom.sampleAt(drawP);
    strokePartialDense(ctx, geom.dense, geom.cumLen, geom.totalLen, drawP);

    if (drawP > 0.02 && (shape.showHeadDot || shape.showEndArrow)) {
      ctx.save();
      ctx.setLineDash([]);
      ctx.translate(head.x, head.y);
      ctx.rotate((head.angleDeg * Math.PI) / 180);
      if (shape.showHeadDot && animated) {
        ctx.save();
        ctx.globalAlpha *= 0.26;
        ctx.fillStyle = shape.color;
        ctx.beginPath();
        ctx.arc(0, 0, shape.strokeWidth * 2.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();

        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = shape.color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, shape.strokeWidth * 1.15, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      if (shape.showEndArrow) {
        const s = shape.arrowHeadSize;
        ctx.fillStyle = shape.color;
        ctx.beginPath();
        ctx.moveTo(s * 0.65, 0);
        ctx.lineTo(-s * 0.52, -s * 0.46);
        ctx.lineTo(-s * 0.25, 0);
        ctx.lineTo(-s * 0.52, s * 0.46);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.restore();
    return;
  }

  if (isTopologyVectorShape(shape.kind)) {
    const bx = shape.x * width;
    const by = shape.y * height;
    const bw = Math.max(12, shape.width * width);
    const bh = Math.max(12, shape.height * height);
    const dir = shape.direction;
    const pt = (u: number, v: number): Pt2 => {
      if (dir === 'left') return { x: bx + (1 - u) * bw, y: by + v * bh };
      if (dir === 'down') return { x: bx + v * bw, y: by + u * bh };
      if (dir === 'up') return { x: bx + v * bw, y: by + (1 - u) * bh };
      return { x: bx + u * bw, y: by + v * bh };
    };
    const flowSpan = dir === 'left' || dir === 'right' ? bw : bh;
    const headPx = shape.arrowHeadSize;
    const headU = Math.min(0.28, headPx / Math.max(24, flowSpan));
    const tipBackU = Math.max(0.55, 1 - headU * 0.72);
    const vec =
      dir === 'left'
        ? { dx: -1, dy: 0 }
        : dir === 'down'
          ? { dx: 0, dy: 1 }
          : dir === 'up'
            ? { dx: 0, dy: -1 }
            : { dx: 1, dy: 0 };

    const primaryP = !animated ? 1 : clamp01(drawP / 0.52);
    const secondaryP = !animated ? 1 : clamp01((drawP - 0.38) / 0.52);
    const headOpacity = !animated ? 1 : clamp01((drawP - 0.88) / 0.12);

    interface Segment {
      stage: 'primary' | 'secondary';
      sampled: { dense: Pt2[]; cumLen: number[]; totalLen: number };
    }
    const segs: Segment[] = [];
    const heads: Pt2[] = [];

    if (shape.kind === 'converge-arrows') {
      const n = Math.max(2, Math.min(6, shape.branchCount));
      const pMerge = pt(0.6, 0.5);
      for (let i = 0; i < n; i += 1) {
        const vi = i / (n - 1);
        const p0 = pt(0, vi);
        if (Math.abs(vi - 0.5) < 1e-4) {
          segs.push({ stage: 'primary', sampled: samplePolylineSegments([p0, pMerge]) });
        } else if (shape.branchStyle === 'elbow') {
          segs.push({
            stage: 'primary',
            sampled: samplePolylineSegments([p0, pt(0.32, vi), pt(0.32, 0.5), pMerge]),
          });
        } else {
          segs.push({
            stage: 'primary',
            sampled: sampleCubicSegment(p0, pt(0.32, vi), pt(0.3, 0.5), pMerge),
          });
        }
      }
      segs.push({ stage: 'secondary', sampled: samplePolylineSegments([pMerge, pt(tipBackU, 0.5)]) });
      heads.push(pt(1, 0.5));
    } else if (shape.kind === 'diverge-arrows') {
      const n = Math.max(2, Math.min(6, shape.branchCount));
      const pStart = pt(0, 0.5);
      const pSplit = pt(0.38, 0.5);
      segs.push({ stage: 'primary', sampled: samplePolylineSegments([pStart, pSplit]) });
      for (let i = 0; i < n; i += 1) {
        const vi = i / (n - 1);
        const pEnd = pt(tipBackU, vi);
        if (Math.abs(vi - 0.5) < 1e-4) {
          segs.push({ stage: 'secondary', sampled: samplePolylineSegments([pSplit, pEnd]) });
        } else if (shape.branchStyle === 'elbow') {
          segs.push({
            stage: 'secondary',
            sampled: samplePolylineSegments([pSplit, pt(0.64, 0.5), pt(0.64, vi), pEnd]),
          });
        } else {
          segs.push({
            stage: 'secondary',
            sampled: sampleCubicSegment(pSplit, pt(0.66, 0.5), pt(0.66, vi), pEnd),
          });
        }
        heads.push(pt(1, vi));
      }
    } else {
      // bracket-arrow
      if (shape.branchStyle === 'elbow') {
        const pMid = pt(0.24, 0.5);
        segs.push({
          stage: 'primary',
          sampled: samplePolylineSegments([pt(0, 0.04), pt(0.24, 0.04), pMid]),
        });
        segs.push({
          stage: 'primary',
          sampled: samplePolylineSegments([pt(0, 0.96), pt(0.24, 0.96), pMid]),
        });
        segs.push({
          stage: 'secondary',
          sampled: samplePolylineSegments([pMid, pt(tipBackU, 0.5)]),
        });
      } else {
        const pApex = pt(0.36, 0.5);
        segs.push({
          stage: 'primary',
          sampled: sampleCubicSegment(pt(0, 0.04), pt(0.24, 0.04), pt(0.14, 0.46), pApex),
        });
        segs.push({
          stage: 'primary',
          sampled: sampleCubicSegment(pt(0, 0.96), pt(0.24, 0.96), pt(0.14, 0.54), pApex),
        });
        segs.push({
          stage: 'secondary',
          sampled: samplePolylineSegments([pApex, pt(tipBackU, 0.5)]),
        });
      }
      heads.push(pt(1, 0.5));
    }

    for (const seg of segs) {
      const stageP = seg.stage === 'primary' ? primaryP : secondaryP;
      strokePartialDense(ctx, seg.sampled.dense, seg.sampled.cumLen, seg.sampled.totalLen, stageP);
    }
    if (headOpacity > 0.01) {
      ctx.setLineDash([]);
      for (const tip of heads) {
        drawArrowheadTriangle(ctx, tip, vec.dx, vec.dy, headPx, shape.color, headOpacity);
      }
    }
    ctx.restore();
    return;
  }

  if (shape.kind === 'rect') {
    const rx = shape.x * width;
    const ry = shape.y * height;
    const rw = Math.max(1, shape.width * width);
    const rh = Math.max(1, shape.height * height);

    if (animated) {
      if (drawP <= 0.0001) {
        ctx.restore();
        return;
      }
      ctx.beginPath();
      ctx.rect(0, 0, width * drawP, height);
      ctx.clip();
    }

    if (shape.fillOpacity > 0) {
      ctx.save();
      ctx.fillStyle = cssColorWithAlpha(shape.fillColor, shape.fillOpacity / 100);
      drawRoundedRectPath(ctx, rx, ry, rw, rh, shape.cornerRadius);
      ctx.fill();
      ctx.restore();
    }
    if (shape.strokeWidth > 0) {
      drawRoundedRectPath(ctx, rx, ry, rw, rh, shape.cornerRadius);
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  // line | arrow
  const px1 = shape.x1 * width;
  const py1 = shape.y1 * height;
  const px2 = shape.x2 * width;
  const py2 = shape.y2 * height;
  const dx = px2 - px1;
  const dy = py2 - py1;
  const len = Math.max(1e-4, Math.hypot(dx, dy));
  const dirX = dx / len;
  const dirY = dy / len;

  const endX = px1 + dx * drawP;
  const endY = py1 + dy * drawP;

  if (shape.kind === 'arrow') {
    const headReveal = !animated ? 1 : clamp01((drawP - 0.88) / 0.12);
    // Trim line slightly inside head so line cap doesn't poke past triangle tip
    const lineEndX =
      (!animated || headReveal > 0.02) && len > shape.arrowHeadSize
        ? endX - dirX * (shape.arrowHeadSize * 0.45)
        : endX;
    const lineEndY =
      (!animated || headReveal > 0.02) && len > shape.arrowHeadSize
        ? endY - dirY * (shape.arrowHeadSize * 0.45)
        : endY;
    const lineStartX =
      shape.bidirectional && len > shape.arrowHeadSize
        ? px1 + dirX * (shape.arrowHeadSize * 0.45)
        : px1;
    const lineStartY =
      shape.bidirectional && len > shape.arrowHeadSize
        ? py1 + dirY * (shape.arrowHeadSize * 0.45)
        : py1;

    ctx.beginPath();
    ctx.moveTo(lineStartX, lineStartY);
    ctx.lineTo(lineEndX, lineEndY);
    ctx.stroke();

    ctx.setLineDash([]);
    if (!animated || headReveal > 0.02) {
      drawArrowheadTriangle(
        ctx,
        { x: endX, y: endY },
        dirX,
        dirY,
        shape.arrowHeadSize,
        shape.color,
        headReveal,
      );
    }
    if (shape.bidirectional && (!animated || drawP > 0.05)) {
      drawArrowheadTriangle(
        ctx,
        { x: px1, y: py1 },
        -dirX,
        -dirY,
        shape.arrowHeadSize,
        shape.color,
        animated ? clamp01(drawP / 0.25) : 1,
      );
    }
  } else {
    ctx.beginPath();
    ctx.moveTo(px1, py1);
    ctx.lineTo(endX, endY);
    ctx.stroke();
  }

  ctx.restore();
}

// ── 3. SVG Asset Rasterizer ──────────────────────────────────────────────────

const MAX_SVG_IMAGE_CACHE_ENTRIES = 64;
const svgImageCache = new Map<string, HTMLImageElement>();

function getCachedSvgImage(key: string): HTMLImageElement | undefined {
  const hit = svgImageCache.get(key);
  if (!hit) return undefined;
  svgImageCache.delete(key);
  svgImageCache.set(key, hit);
  return hit;
}

function setCachedSvgImage(key: string, img: HTMLImageElement): void {
  if (svgImageCache.has(key)) {
    svgImageCache.delete(key);
  } else if (svgImageCache.size >= MAX_SVG_IMAGE_CACHE_ENTRIES) {
    const oldest = svgImageCache.keys().next().value;
    if (oldest !== undefined) svgImageCache.delete(oldest);
  }
  svgImageCache.set(key, img);
}

function parseSvgAttrNumber(raw: string | undefined, fallback = 0): number {
  if (!raw) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function getSvgAttribute(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2]) : undefined;
}

function rasterizeBasicSvgPrimitivesToContext(
  ctx: Canvas2DContextLike,
  svgText: string,
  width: number,
  height: number,
): boolean {
  const svgOpen = /<svg\b([^>]*)>/i.exec(svgText);
  if (!svgOpen) return false;
  const vbRaw = getSvgAttribute(svgOpen[1]!, 'viewBox');
  let vbX = 0;
  let vbY = 0;
  let vbW = parseSvgAttrNumber(getSvgAttribute(svgOpen[1]!, 'width'), width);
  let vbH = parseSvgAttrNumber(getSvgAttribute(svgOpen[1]!, 'height'), height);
  if (vbRaw) {
    const parts = vbRaw.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) {
      [vbX, vbY, vbW, vbH] = parts as [number, number, number, number];
    }
  }
  const scale = Math.min(width / Math.max(1, vbW), height / Math.max(1, vbH));
  const offsetX = (width - vbW * scale) / 2 - vbX * scale;
  const offsetY = (height - vbH * scale) / 2 - vbY * scale;

  ctx.save();
  ctx.translate(offsetX, offsetY);
  ctx.scale(scale, scale);

  let drewAny = false;
  const tagRe = /<(rect|circle|ellipse|line|polygon|polyline)\b([^>]*)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(svgText)) !== null) {
    const tag = m[1]!.toLowerCase();
    const attrs = m[2]!;
    const fill = getSvgAttribute(attrs, 'fill') ?? '#000000';
    const stroke = getSvgAttribute(attrs, 'stroke') ?? 'none';
    const strokeWidth = parseSvgAttrNumber(getSvgAttribute(attrs, 'stroke-width'), 1);
    const opacity = parseSvgAttrNumber(getSvgAttribute(attrs, 'opacity'), 1);

    ctx.save();
    ctx.globalAlpha *= clamp01(opacity);
    ctx.beginPath();

    if (tag === 'rect') {
      const rx = parseSvgAttrNumber(getSvgAttribute(attrs, 'x'), 0);
      const ry = parseSvgAttrNumber(getSvgAttribute(attrs, 'y'), 0);
      const rw = parseSvgAttrNumber(getSvgAttribute(attrs, 'width'), 0);
      const rh = parseSvgAttrNumber(getSvgAttribute(attrs, 'height'), 0);
      const corner = parseSvgAttrNumber(getSvgAttribute(attrs, 'rx'), 0);
      drawRoundedRectPath(ctx, rx, ry, rw, rh, corner);
    } else if (tag === 'circle') {
      const cx = parseSvgAttrNumber(getSvgAttribute(attrs, 'cx'), 0);
      const cy = parseSvgAttrNumber(getSvgAttribute(attrs, 'cy'), 0);
      const r = parseSvgAttrNumber(getSvgAttribute(attrs, 'r'), 0);
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
    } else if (tag === 'ellipse') {
      const cx = parseSvgAttrNumber(getSvgAttribute(attrs, 'cx'), 0);
      const cy = parseSvgAttrNumber(getSvgAttribute(attrs, 'cy'), 0);
      const rx = parseSvgAttrNumber(getSvgAttribute(attrs, 'rx'), 0);
      const ry = parseSvgAttrNumber(getSvgAttribute(attrs, 'ry'), 0);
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    } else if (tag === 'line') {
      const x1 = parseSvgAttrNumber(getSvgAttribute(attrs, 'x1'), 0);
      const y1 = parseSvgAttrNumber(getSvgAttribute(attrs, 'y1'), 0);
      const x2 = parseSvgAttrNumber(getSvgAttribute(attrs, 'x2'), 0);
      const y2 = parseSvgAttrNumber(getSvgAttribute(attrs, 'y2'), 0);
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
    } else if (tag === 'polygon' || tag === 'polyline') {
      const rawPts = (getSvgAttribute(attrs, 'points') ?? '').trim().split(/[\s,]+/).map(Number);
      for (let i = 0; i + 1 < rawPts.length; i += 2) {
        if (i === 0) ctx.moveTo(rawPts[i]!, rawPts[i + 1]!);
        else ctx.lineTo(rawPts[i]!, rawPts[i + 1]!);
      }
      if (tag === 'polygon') ctx.closePath();
    }

    if (fill !== 'none' && fill !== 'transparent' && tag !== 'line' && tag !== 'polyline') {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke !== 'none' && stroke !== 'transparent' && strokeWidth > 0) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = strokeWidth;
      ctx.stroke();
    }
    ctx.restore();
    drewAny = true;
  }

  ctx.restore();
  return drewAny;
}

export async function renderSvgLayerToContext(
  ctx: Canvas2DContextLike,
  layer: PlannedLayer,
  width: number,
  height: number,
): Promise<void> {
  const src = layer.src ?? (typeof layer.props?.src === 'string' ? layer.props.src : '');
  const inlineSvg = typeof layer.props?.svg === 'string' ? layer.props.svg : '';
  const svgSource = inlineSvg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(inlineSvg)}`
    : src;

  if (!svgSource) return;

  // Browser / Electron Canvas2D path: rasterize SVG via Image -> Canvas2D drawImage
  if (typeof Image !== 'undefined' && ctx.drawImage) {
    let img = getCachedSvgImage(svgSource);
    if (!img) {
      img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise<void>((resolve) => {
        img!.onload = () => resolve();
        img!.onerror = () => resolve();
        img!.src = svgSource;
      });
      if (img.complete && img.naturalWidth > 0) {
        setCachedSvgImage(svgSource, img);
      }
    }
    if (img.complete && img.naturalWidth > 0) {
      const scale = Math.min(width / img.naturalWidth, height / img.naturalHeight);
      const dw = img.naturalWidth * scale;
      const dh = img.naturalHeight * scale;
      ctx.drawImage(img, (width - dw) / 2, (height - dh) / 2, dw, dh);
      return;
    }
  }

  // Headless Node fallback: decode inline SVG data URI or local SVG file and rasterize primitives
  let rawSvg = inlineSvg;
  if (!rawSvg && svgSource.startsWith('data:image/svg+xml')) {
    const comma = svgSource.indexOf(',');
    if (comma >= 0) {
      const payload = svgSource.slice(comma + 1);
      const header = svgSource.slice(0, comma).toLowerCase();
      rawSvg = header.includes(';base64')
        ? Buffer.from(payload, 'base64').toString('utf8')
        : decodeURIComponent(payload);
    }
  } else if (!rawSvg && typeof process !== 'undefined' && process.versions?.node) {
    try {
      const fsMod = await import(/* @vite-ignore */ 'node:fs');
      const filePath = svgSource.startsWith('file://')
        ? new URL(svgSource)
        : svgSource;
      if (fsMod.existsSync(filePath)) {
        rawSvg = fsMod.readFileSync(filePath, 'utf8');
      }
    } catch {
      // ignore unreadable path
    }
  }

  if (rawSvg && rasterizeBasicSvgPrimitivesToContext(ctx, rawSvg, width, height)) {
    return;
  }

  // Minimal non-blank badge fallback if external SVG URL cannot be fetched in offline Node
  ctx.save();
  ctx.strokeStyle = '#d4af37';
  ctx.lineWidth = Math.max(2, Math.round(Math.min(width, height) * 0.01));
  drawRoundedRectPath(ctx, width * 0.1, height * 0.1, width * 0.8, height * 0.8, 12);
  ctx.stroke();
  ctx.restore();
}

// ── 4. Watermark Overlay ─────────────────────────────────────────────────────

export function renderWatermarkToContext(
  ctx: Canvas2DContextLike,
  watermark: PlannedWatermark,
  width: number,
  height: number,
  fonts?: FontRegistry,
): void {
  if (!watermark.enabled || !watermark.text) return;
  const opacity = clamp01(watermark.opacity);
  if (opacity <= 0.002) return;

  const fontSize =
    watermark.fontSize && watermark.fontSize > 0
      ? watermark.fontSize * (height / 1080)
      : Math.max(12, Math.round(height * 0.035));
  const pad = Math.round(height * 0.04);
  const fontFamily = fonts
    ? fonts.resolveCanvasFontFamily('Geist, system-ui, -apple-system, sans-serif')
    : 'Geist, system-ui, -apple-system, sans-serif';

  ctx.save();
  ctx.globalAlpha *= opacity;
  setCanvasFont(ctx, {
    fontWeight: 700,
    fontSize,
    fontFamily,
  });

  const isTop = watermark.position[0] === 't';
  const isLeft = watermark.position[1] === 'l';
  ctx.textAlign = isLeft ? 'left' : 'right';
  ctx.textBaseline = isTop ? 'top' : 'bottom';

  const x = isLeft ? pad : width - pad;
  const y = isTop ? pad : height - pad;

  drawStyledText(ctx, watermark.text, x, y, {
    fillColor: watermark.color ?? '#ffffff',
    shadowColor: 'rgba(0,0,0,0.6)',
    shadowBlur: 8 * (height / 1080),
    shadowOffsetX: 0,
    shadowOffsetY: 2 * (height / 1080),
  });
  ctx.restore();
}
