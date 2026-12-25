import { PAPER_BACKGROUND_PRESETS } from '../catalogs/motion';
import type { ResolvedImageStyling, ResolvedLayerStyling } from '../contracts';
import { clamp } from '../math';
import type {
  ArchivalBorderStyle,
  FadeSide,
  LayerOutlineStyle,
  PaperPresetId,
  TimelineItem,
} from '../types';

const PAPER_PRESET_MAP = new Map(PAPER_BACKGROUND_PRESETS.map((p) => [p.id, p]));

export interface ResolvedPaperBackground {
  presetId: PaperPresetId;
  isTextured: boolean;
  color: string;
  colors: readonly [string, string, string];
  lineColor: string;
  paperGrain: number;
  paperVignette: number;
  paperAccentLine: boolean;
}

const numProp = (value: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
};

const strProp = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

export function resolvePaperBackground(
  props?: Record<string, unknown>,
): ResolvedPaperBackground {
  const p = props ?? {};
  const rawPreset = typeof p.paperPreset === 'string' ? p.paperPreset : 'none';
  const preset =
    rawPreset !== 'none' && rawPreset !== 'custom'
      ? (PAPER_PRESET_MAP.get(rawPreset as Exclude<PaperPresetId, 'none' | 'custom'>) ?? null)
      : null;
  const hasCustomStops =
    typeof p.paperCenterColor === 'string' || typeof p.paperEdgeColor === 'string';
  const isCustom =
    rawPreset === 'custom' || (!preset && rawPreset !== 'none' && hasCustomStops);
  const presetId: PaperPresetId = preset ? preset.id : isCustom ? 'custom' : 'none';
  const midColor = strProp(p.paperMidColor, strProp(p.color, preset?.colors[1] ?? '#1a1a1a'));
  const centerColor = strProp(p.paperCenterColor, preset?.colors[0] ?? midColor);
  const edgeColor = strProp(p.paperEdgeColor, preset?.colors[2] ?? midColor);
  return {
    presetId,
    isTextured: preset !== null || isCustom,
    color: midColor,
    colors: [centerColor, midColor, edgeColor],
    lineColor: strProp(p.paperLineColor, preset?.lineColor ?? '#d4af37'),
    paperGrain: numProp(p.paperGrain, preset?.defaultGrain ?? 20, 0, 100),
    paperVignette: numProp(p.paperVignette, preset?.defaultVignette ?? 30, 0, 100),
    paperAccentLine:
      typeof p.paperAccentLine === 'boolean'
        ? p.paperAccentLine
        : (preset?.defaultAccentLine ?? false),
  };
}

export function resolveImageStyling(props?: Record<string, unknown>): ResolvedImageStyling {
  const p = props ?? {};
  const borderRaw = p.archivalBorder;
  const archivalBorder: ArchivalBorderStyle =
    borderRaw === 'dark-line' || borderRaw === 'none' || borderRaw === 'thin-paper'
      ? borderRaw
      : 'thin-paper';
  const fadeSide: FadeSide =
    p.fadeSide === 'top' || p.fadeSide === 'left' || p.fadeSide === 'right'
      ? p.fadeSide
      : 'bottom';
  const bottomFade = numProp(p.bottomFade, 0, 0, 80);
  const singleSideFade =
    p.singleSideFade !== undefined ? numProp(p.singleSideFade, 0, 0, 80) : bottomFade;
  return {
    bottomFade,
    singleSideFade,
    fadeSide,
    edgeFade: numProp(p.edgeFade, 0, 0, 40),
    dropShadow: p.dropShadow === true,
    dropShadowBlur: numProp(p.dropShadowBlur, 26, 0, 80),
    dropShadowOffsetY: numProp(p.dropShadowOffsetY, 12, -40, 60),
    dropShadowOpacity: numProp(p.dropShadowOpacity, 45, 0, 100),
    archivalCard: p.archivalCard === true,
    archivalTilt: numProp(p.archivalTilt, -2.5, -12, 12),
    archivalBw: numProp(p.archivalBw, 100, 0, 100),
    archivalBorder,
  };
}

export function hasActiveImageStyling(props?: Record<string, unknown>): boolean {
  const s = resolveImageStyling(props);
  return (
    s.singleSideFade > 0 ||
    s.bottomFade > 0 ||
    s.edgeFade > 0 ||
    s.dropShadow ||
    s.archivalCard
  );
}

const opacityPct = (value: unknown, fallback: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const pct = n > 0 && n < 1 ? Math.round(n * 1000) / 10 : n;
  return clamp(pct, 0, 100);
};

export function resolveLayerStyling(
  item: Pick<TimelineItem, 'props' | 'mask'>,
): ResolvedLayerStyling {
  const p = item.props ?? {};
  const promotedLegacyShadow =
    Boolean(item.mask) && p.dropShadow === true && p.layerShadowEnabled !== false;
  const shadowEnabled = p.layerShadowEnabled === true || promotedLegacyShadow;
  const shadowOpacity =
    p.layerShadowOpacity !== undefined
      ? opacityPct(p.layerShadowOpacity, 42)
      : promotedLegacyShadow
        ? opacityPct(p.dropShadowOpacity, 45)
        : 42;
  const shadowBlur =
    p.layerShadowBlur !== undefined
      ? numProp(p.layerShadowBlur, 24, 0, 100)
      : promotedLegacyShadow
        ? numProp(p.dropShadowBlur, 26, 0, 100)
        : 24;
  const shadowOffsetY =
    p.layerShadowOffsetY !== undefined
      ? numProp(p.layerShadowOffsetY, 12, -80, 80)
      : promotedLegacyShadow
        ? numProp(p.dropShadowOffsetY, 12, -80, 80)
        : 12;
  const outlineStyle: LayerOutlineStyle =
    p.layerOutlineStyle === 'torn-paper' ? 'torn-paper' : 'solid';

  return {
    shadow: {
      enabled: shadowEnabled && shadowOpacity > 0,
      color: strProp(p.layerShadowColor, '#000000'),
      opacity: shadowOpacity,
      blur: shadowBlur,
      offsetX: numProp(p.layerShadowOffsetX, 0, -80, 80),
      offsetY: shadowOffsetY,
    },
    outline: {
      enabled: p.layerOutlineEnabled === true,
      style: outlineStyle,
      width: numProp(p.layerOutlineWidth, 8, 1, 40),
      color: strProp(p.layerOutlineColor, '#f8f5ee'),
      opacity: opacityPct(p.layerOutlineOpacity, 100),
    },
  };
}
