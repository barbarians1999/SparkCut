import type { ComponentType, ReactNode } from 'react';
import { TORN_PAPER_MASK_DATA_URL, TV_WINDOW_MASK_DATA_URL } from '../../../core/keyframes';
import type { ClipMask, KeyframeProp, TimelineItem, ZoomShape } from '../../../core/types';
import { tCatalog } from '../../i18n/dict';
import type { Locale } from '../../i18n/locale';

export type InspectorTab = 'basic' | 'audio' | 'speed' | 'animation' | 'mask' | 'effects' | 'adjust';

export const INSPECTOR_TAB_ORDER: readonly InspectorTab[] = [
  'basic',
  'audio',
  'speed',
  'animation',
  'mask',
  'effects',
  'adjust',
];

export const QUICK_SPEED_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export const ZOOM_SHAPE_OPTIONS: ReadonlyArray<{ id: 'none' | ZoomShape; zh: string; en: string }> = [
  { id: 'none', zh: '不启用推拉', en: 'None' },
  { id: 'slow-push', zh: '平滑慢推近', en: 'Smooth Push In' },
  { id: 'ease-in', zh: '缓入推近', en: 'Ease-In Zoom' },
  { id: 'punch', zh: '强调推进', en: 'Punch Zoom' },
  { id: 'zoom-out', zh: '由近拉远', en: 'Zoom Out' },
  { id: 'bounce', zh: '弹性缩放', en: 'Bounce Zoom' },
  { id: 'hold', zh: '固定局部放大', en: 'Hold Magnify' },
];

export const QUICK_EFFECT_IDS = [
  'builtin:fx-local-mosaic',
  'builtin:fx-film-grain',
  'builtin:fx-vignette',
  'builtin:fx-soft-blur',
] as const;

export interface SharedNumberValue {
  value: number;
  mixed: boolean;
}

export interface ScalarRowOptions {
  defaultValue?: number;
  mixed?: boolean;
  formatVal?: (next: number) => string;
}

export type RenderScalarRow = (
  label: string,
  val: number,
  min: number,
  max: number,
  step: number,
  onCommit: (next: number) => void,
  opts?: ScalarRowOptions,
) => ReactNode;

export type RenderAnimatableScalarRow = (
  prop: KeyframeProp,
  label: string,
  val: number,
  min: number,
  max: number,
  step: number,
  onCommitBase: (next: number) => void,
  opts?: ScalarRowOptions,
) => ReactNode;

export type RenderFrameTimingFields = () => ReactNode;

export interface InspectorSectionProps {
  title: string;
  badge?: string;
  defaultOpen?: boolean;
  onReset?: () => void;
  resetDisabled?: boolean;
  resetLabel?: string;
  children: ReactNode;
}

export type InspectorSectionComponent = ComponentType<InspectorSectionProps>;

export type TranslateFn = (zh: string, en: string, params?: Record<string, string | number>) => string;

export function toHexColor(raw: unknown, fallback = '#000000'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    const r = trimmed[1]!;
    const g = trimmed[2]!;
    const b = trimmed[3]!;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return fallback;
}

export function rgbArrayToHex(raw: unknown, fallbackRgb: readonly number[]): string {
  const arr =
    Array.isArray(raw) && raw.length >= 3 && raw.slice(0, 3).every((n) => typeof n === 'number' && Number.isFinite(n))
      ? raw
      : fallbackRgb;
  const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  const hex = (b: number) => b.toString(16).padStart(2, '0');
  return `#${hex(toByte(Number(arr[0] ?? 0)))}${hex(toByte(Number(arr[1] ?? 0)))}${hex(toByte(Number(arr[2] ?? 0)))}`;
}

export function hexToRgbArray(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return null;
  const r4 = (v: number) => Math.round((v / 255) * 10000) / 10000;
  return [r4(parseInt(m[1]!, 16)), r4(parseInt(m[2]!, 16)), r4(parseInt(m[3]!, 16))];
}

export function detectMaskPresetValue(mask?: ClipMask): string {
  if (!mask) return 'none';
  if (mask.type === 'image') {
    if (mask.maskSrc === TORN_PAPER_MASK_DATA_URL) return 'torn-paper';
    if (mask.maskSrc === TV_WINDOW_MASK_DATA_URL) return 'tv-window';
    return 'torn-paper';
  }
  if (mask.type === 'rectangle' && (mask.cornerRadius ?? 0) > 0) {
    return 'rounded';
  }
  if (mask.type === 'polygon' && mask.points?.length === 4) {
    const p0 = mask.points[0]!;
    const p1 = mask.points[1]!;
    if (Math.abs(p0[0] - 0.5) < 0.02) return 'diamond';
    if (Math.abs(p0[0] - 0.22) < 0.02) return 'slant-right';
    if (Math.abs(p0[0] - 0.12) < 0.02 && Math.abs(p1[0] - 0.78) < 0.02) return 'slant-left';
    if (Math.abs(p0[0] - 0.24) < 0.02) return 'trapezoid';
    return 'free-quad';
  }
  return mask.type;
}

export function resolveSharedNumber(
  activeItems: readonly TimelineItem[],
  getter: (it: TimelineItem) => number | undefined,
  fallback: number,
): SharedNumberValue {
  if (activeItems.length === 0) return { value: fallback, mixed: false };
  const first = getter(activeItems[0]!) ?? fallback;
  for (let i = 1; i < activeItems.length; i += 1) {
    const val = getter(activeItems[i]!) ?? fallback;
    if (Math.abs(val - first) > 1e-4) {
      return { value: first, mixed: true };
    }
  }
  return { value: first, mixed: false };
}

export function kindLabel(kind: string, tt: TranslateFn): string {
  switch (kind) {
    case 'video':
      return tt('视频', 'Video');
    case 'image':
      return tt('图片', 'Image');
    case 'gif':
      return tt('动图', 'GIF');
    case 'svg':
      return tt('矢量图', 'Vector');
    case 'audio':
      return tt('音频', 'Audio');
    case 'text':
      return tt('文字', 'Text');
    case 'solid':
      return tt('底板', 'Backdrop');
    case 'shape':
      return tt('图形', 'Shape');
    case 'motion-graphic':
      return tt('科普图卡', 'Info Card');
    case 'camera':
      return tt('镜头运动', 'Camera');
    case 'mosaic':
      return tt('马赛克', 'Mosaic');
    case 'sequence':
      return tt('复合片段', 'Compound');
    case 'captions':
      return tt('字幕', 'Captions');
    default:
      return kind;
  }
}

export function paperPresetLabel(id: string, locale: Locale, tt: TranslateFn): string {
  switch (id) {
    case 'none':
      return tt('纯色底板', 'Solid Color');
    case 'custom':
      return tt('自定义配色', 'Custom');
    case 'crimson-archive':
      return tCatalog('深红档案底', locale);
    case 'warm-xuan':
      return tCatalog('暖黄宣纸底', locale);
    case 'charcoal-dossier':
      return tCatalog('暗灰卷宗底', locale);
    case 'ink-blueprint':
      return tCatalog('靛青图纸底', locale);
    default:
      return id;
  }
}

export function maskPresetLabel(id: string, fallbackZh: string, locale: Locale): string {
  const enMap: Record<string, string> = {
    rectangle: 'Rectangle',
    rounded: 'Rounded Rectangle',
    circle: 'Circle',
    ellipse: 'Ellipse',
    'slant-right': 'Right Slant',
    'slant-left': 'Left Slant',
    trapezoid: 'Trapezoid',
    diamond: 'Diamond',
    'free-quad': 'Free Quad',
    'torn-paper': 'Torn Paper Edge',
    'tv-window': 'Retro TV Frame',
  };
  return locale === 'en' ? (enMap[id] ?? fallbackZh) : fallbackZh;
}

export function textStylePresetLabel(id: string, fallbackZh: string, locale: Locale): string {
  const enMap: Record<string, string> = {
    clean: 'Clean Title',
    outlined: 'Outlined Title',
    boxed: 'Boxed Title',
    'lower-third': 'Lower Third',
    'archival-tag': 'Dark Tag Card',
    'archival-top-tag': 'Top Accent Card',
    'refute-strike': 'Animated Strike',
    'highlighter-mark': 'Highlighter Sweep',
  };
  return locale === 'en' ? (enMap[id] ?? fallbackZh) : fallbackZh;
}

export function explainerThemeLabel(value: string, fallbackZh: string, locale: Locale): string {
  const enMap: Record<string, string> = {
    'warm-paper': 'Warm Paper · Brick Red',
    'crimson-archive': 'Crimson Archive · Gold',
    'blueprint-blue': 'Blueprint Blue · Cyan',
    'dark-charcoal': 'Dark Charcoal · Translucent',
    'dark-ink': 'Dark Ink · Warm Gold',
    'modern-clean': 'Clean White · Cobalt',
    'slate-tech': 'Slate Tech · Ice Cyan',
    'editorial-nyt': 'Editorial Paper · Forest',
    'midnight-amber': 'Midnight · Amber',
    'ivory-indigo': 'Ivory · Indigo',
    'transparent-light': 'Transparent · Light Ink',
    'transparent-dark': 'Transparent · Dark Ink',
    custom: 'Custom Theme',
  };
  return locale === 'en' ? (enMap[value] ?? fallbackZh) : fallbackZh;
}

export function explainerStyleLabel(value: string, fallbackZh: string, locale: Locale): string {
  const enMap: Record<string, string> = {
    classic: 'Classic Card (Top Accent + Rounded)',
    editorial: 'Editorial Sharp (Square + Border)',
    glass: 'Modern Frosted Glass',
    minimal: 'Minimal Borderless',
    'pill-accent': 'Left Accent Bar',
  };
  return locale === 'en' ? (enMap[value] ?? fallbackZh) : fallbackZh;
}
