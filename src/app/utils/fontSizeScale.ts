/**
 * Unified unitless font-size scale ("字号") helpers.
 *
 * Underlying storage remains model-native for full project & render compatibility:
 * - Text items store `fontSize` in 1080p design pixels (`22..308`, default `66`).
 * - Captions store `fontSize` as a ratio of composition height (`0.02..0.14`).
 *
 * Both map onto a single intuitive scale where unitless `12` corresponds to
 * `66px` at 1080p (`TEXT_PX_PER_UNIT = 5.5`).
 */

export const TEXT_PX_PER_UNIT = 5.5;
export const TEXT_DESIGN_PX_MIN = 22;
export const TEXT_DESIGN_PX_MAX = 308;
export const TEXT_DESIGN_PX_DEFAULT = 66;
export const TEXT_SCALE_MIN = 4;
export const TEXT_SCALE_MAX = 56;
export const TEXT_SCALE_DEFAULT = 12;
export const TEXT_SCALE_STEP = 0.5;

export const CAPTION_RATIO_MIN = 0.02;
export const CAPTION_RATIO_MAX = 0.14;
export const CAPTION_SCALE_MIN = 4;
export const CAPTION_SCALE_MAX = 27.5;
export const CAPTION_SCALE_DEFAULT = 8;
export const CAPTION_SCALE_STEP = 0.5;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

/** Convert stored 1080p text-clip `fontSize` (`22..308` px) to unitless scale (`4..56`; `66px` -> `12`). */
export function textPxToScale(px: number): number {
  const safePx = Number.isFinite(px) ? px : TEXT_DESIGN_PX_DEFAULT;
  return clamp(Math.round((safePx / TEXT_PX_PER_UNIT) * 10) / 10, TEXT_SCALE_MIN, TEXT_SCALE_MAX);
}

/** Convert unitless text scale (`4..56`) back to stored 1080p design pixels (`22..308`; `12` -> `66`). */
export function textScaleToPx(scale: number): number {
  const safeScale = Number.isFinite(scale) ? scale : TEXT_SCALE_DEFAULT;
  return clamp(
    Math.round(safeScale * TEXT_PX_PER_UNIT * 10) / 10,
    TEXT_DESIGN_PX_MIN,
    TEXT_DESIGN_PX_MAX,
  );
}

/** Convert stored caption height-ratio font size (`0.02..0.14`) to unitless scale (`4..30`). */
export function captionRatioToScale(ratio: number): number {
  const safeRatio = Number.isFinite(ratio) ? ratio : 0.04;
  return clamp(
    Math.round(((safeRatio * 1080) / TEXT_PX_PER_UNIT) * 10) / 10,
    CAPTION_SCALE_MIN,
    CAPTION_SCALE_MAX,
  );
}

/** Convert unitless caption scale (`4..30`) back to stored height-ratio (`0.02..0.14`). */
export function captionScaleToRatio(scale: number): number {
  const safeScale = Number.isFinite(scale) ? scale : CAPTION_SCALE_DEFAULT;
  return clamp(
    Math.round(((safeScale * TEXT_PX_PER_UNIT) / 1080) * 10000) / 10000,
    CAPTION_RATIO_MIN,
    CAPTION_RATIO_MAX,
  );
}

/** Format unitless font-size scale consistently without `px` or `%`. */
export function formatFontSizeScale(scale: number): string {
  const safe = Number.isFinite(scale) ? scale : TEXT_SCALE_DEFAULT;
  const rounded = Math.round(safe * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}
