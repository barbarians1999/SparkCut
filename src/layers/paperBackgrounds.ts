// Direct Canvas2D / OffscreenCanvas parametric renderer for all 6 PaperPresetIds:
// crimson-archive, warm-xuan, charcoal-dossier, ink-blueprint, custom, none.

import { PAPER_BACKGROUND_PRESETS, type PaperBackgroundPreset } from '../core/catalogs';
import type { PaperPresetId } from '../core/types';
import {
  createSurfaceCanvas,
  cssColorWithAlpha,
  type Canvas2DContextLike,
  type SurfaceCanvas,
} from './canvasBackend';

export interface ResolvedPaperBackground {
  presetId: PaperPresetId;
  preset: PaperBackgroundPreset | null;
  isTextured: boolean;
  color: string;
  colors: readonly [string, string, string];
  lineColor: string;
  paperGrain: number;
  paperVignette: number;
  paperAccentLine: boolean;
}

const PRESET_MAP = new Map<Exclude<PaperPresetId, 'none' | 'custom'>, PaperBackgroundPreset>(
  PAPER_BACKGROUND_PRESETS.map((p) => [p.id, p]),
);

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));

const num = (value: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
};

const pickHex = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

export function resolvePaperBackground(props?: Record<string, unknown>): ResolvedPaperBackground {
  const p = props ?? {};
  const rawPreset = typeof p.paperPreset === 'string' ? p.paperPreset : 'none';
  const preset =
    rawPreset !== 'none' && rawPreset !== 'custom'
      ? (PRESET_MAP.get(rawPreset as Exclude<PaperPresetId, 'none' | 'custom'>) ?? null)
      : null;
  const hasCustomStops =
    typeof p.paperCenterColor === 'string' || typeof p.paperEdgeColor === 'string';
  const isCustom =
    rawPreset === 'custom' || (!preset && rawPreset !== 'none' && hasCustomStops);
  const presetId: PaperPresetId = preset ? preset.id : isCustom ? 'custom' : 'none';
  const midColor = pickHex(p.paperMidColor, pickHex(p.color, preset?.colors[1] ?? '#1a1a1a'));
  const centerColor = pickHex(p.paperCenterColor, preset?.colors[0] ?? midColor);
  const edgeColor = pickHex(p.paperEdgeColor, preset?.colors[2] ?? midColor);
  return {
    presetId,
    preset,
    isTextured: preset !== null || isCustom,
    color: midColor,
    colors: [centerColor, midColor, edgeColor],
    lineColor: pickHex(p.paperLineColor, preset?.lineColor ?? '#d4af37'),
    paperGrain: num(p.paperGrain, preset?.defaultGrain ?? 20, 0, 100),
    paperVignette: num(p.paperVignette, preset?.defaultVignette ?? 30, 0, 100),
    paperAccentLine:
      typeof p.paperAccentLine === 'boolean'
        ? p.paperAccentLine
        : (preset?.defaultAccentLine ?? false),
  };
}

// Deterministic 128x128 grayscale paper grain tile (matches 0.7.x xorshift32 seed=27)
const GRAIN_TILE_SIZE = 128;
let cachedGrainBuffer: Uint8ClampedArray | null = null;
let cachedGrainCanvas: SurfaceCanvas | null = null;

function getGrainBuffer(): Uint8ClampedArray {
  if (cachedGrainBuffer) return cachedGrainBuffer;
  const buf = new Uint8ClampedArray(GRAIN_TILE_SIZE * GRAIN_TILE_SIZE * 4);
  let seed = 27;
  for (let i = 0; i < GRAIN_TILE_SIZE * GRAIN_TILE_SIZE; i += 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const n1 = (seed >>> 0) % 256;
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const n2 = (seed >>> 0) % 256;
    const v = (n1 + n2) >> 1;
    const o = i * 4;
    buf[o] = v;
    buf[o + 1] = v;
    buf[o + 2] = v;
    buf[o + 3] = 255;
  }
  cachedGrainBuffer = buf;
  return buf;
}

function getGrainTileCanvas(): SurfaceCanvas {
  if (cachedGrainCanvas) return cachedGrainCanvas;
  const tile = createSurfaceCanvas(GRAIN_TILE_SIZE, GRAIN_TILE_SIZE);
  const data = getGrainBuffer();
  if (tile.isNativeCanvas2D && typeof ImageData !== 'undefined' && tile.ctx.putImageData) {
    const imgData = new ImageData(new Uint8ClampedArray(data), GRAIN_TILE_SIZE, GRAIN_TILE_SIZE);
    tile.ctx.putImageData(imgData, 0, 0);
  } else {
    tile.ctx.putImageData?.({ width: GRAIN_TILE_SIZE, height: GRAIN_TILE_SIZE, data }, 0, 0);
  }
  cachedGrainCanvas = tile;
  return tile;
}

function drawPaperFibersAndGrid(
  ctx: Canvas2DContextLike,
  paper: ResolvedPaperBackground,
  width: number,
  height: number,
): void {
  if (!paper.isTextured) return;

  if (paper.presetId === 'ink-blueprint') {
    ctx.save();
    ctx.strokeStyle = cssColorWithAlpha(paper.lineColor, 0.055);
    ctx.lineWidth = Math.max(1, height / 1080);
    const step = Math.max(24, Math.round(width / 24));
    for (let x = step; x < width; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = step; y < height; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  if (paper.paperGrain <= 0) return;

  // Subtle deterministic paper fiber flecks matching archival xuan/dossier feel
  ctx.save();
  const fiberAlpha = Math.min(0.055, (paper.paperGrain / 100) * 0.045);
  ctx.strokeStyle =
    paper.presetId === 'warm-xuan'
      ? `rgba(120,92,58,${fiberAlpha.toFixed(4)})`
      : `rgba(255,244,225,${fiberAlpha.toFixed(4)})`;
  ctx.lineWidth = Math.max(1, height / 1080);

  let seed = 1337;
  const nextRand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0xffffffff;
  };
  const fiberCount = Math.min(48, Math.round(18 + paper.paperGrain * 0.25));
  for (let i = 0; i < fiberCount; i += 1) {
    const x = nextRand() * width;
    const y = nextRand() * height;
    const angle = (nextRand() - 0.5) * 1.4;
    const len = (8 + nextRand() * 22) * (width / 1920);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(angle) * len, y + Math.sin(angle) * len);
    ctx.stroke();
  }
  ctx.restore();
}

export function renderPaperBackgroundToContext(
  ctx: Canvas2DContextLike,
  props: Record<string, unknown> | undefined,
  width: number,
  height: number,
): void {
  const paper = resolvePaperBackground(props);

  // 1. Base fill or elliptical radial gradient
  ctx.save();
  if (!paper.isTextured) {
    ctx.fillStyle = paper.color;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
    return;
  }

  ctx.save();
  ctx.translate(width * 0.5, height * 0.46);
  ctx.scale(Math.max(1, width * 0.78), Math.max(1, height * 0.74));
  const bgGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  bgGrad.addColorStop(0, paper.colors[0]);
  bgGrad.addColorStop(0.58, paper.colors[1]);
  bgGrad.addColorStop(1, paper.colors[2]);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(-1.5, -1.5, 3, 3);
  ctx.restore();

  // 2. Subtle archival fibers / blueprint grid
  drawPaperFibersAndGrid(ctx, paper, width, height);

  // 3. Deterministic tileable paper grain with overlay blend
  const grainOpacity =
    paper.paperGrain > 0 ? Math.min(0.42, (paper.paperGrain / 100) * 0.38) : 0;
  if (grainOpacity > 0.001) {
    const tile = getGrainTileCanvas();
    const tileDrawSize = Math.max(64, Math.round(180 * (Math.min(width, height) / 1080)));
    ctx.save();
    ctx.globalAlpha = grainOpacity;
    ctx.globalCompositeOperation = 'overlay';
    if (ctx.createPattern && tile.isNativeCanvas2D && tile.rawCanvas) {
      const pattern = ctx.createPattern(tile.rawCanvas, 'repeat');
      if (pattern) {
        const scaleFactor = tileDrawSize / GRAIN_TILE_SIZE;
        ctx.save();
        ctx.scale(scaleFactor, scaleFactor);
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, width / scaleFactor + 2, height / scaleFactor + 2);
        ctx.restore();
      }
    } else if (ctx.drawImage) {
      for (let y = 0; y < height; y += tileDrawSize) {
        for (let x = 0; x < width; x += tileDrawSize) {
          ctx.drawImage(tile.rawCanvas, x, y, tileDrawSize, tileDrawSize);
        }
      }
    }
    ctx.restore();
  }

  // 4. Radial vignette
  const vignetteAlpha =
    paper.paperVignette > 0 ? Math.min(0.75, (paper.paperVignette / 100) * 0.55) : 0;
  if (vignetteAlpha > 0.001) {
    ctx.save();
    ctx.translate(width * 0.5, height * 0.48);
    ctx.scale(Math.max(1, width * 0.76), Math.max(1, height * 0.72));
    const vigGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    vigGrad.addColorStop(0, 'rgba(0,0,0,0)');
    vigGrad.addColorStop(0.46, 'rgba(0,0,0,0)');
    vigGrad.addColorStop(1, `rgba(0,0,0,${vignetteAlpha.toFixed(3)})`);
    ctx.fillStyle = vigGrad;
    ctx.fillRect(-1.5, -1.5, 3, 3);
    ctx.restore();
  }

  // 5. Optional archival top accent rule
  if (paper.paperAccentLine) {
    const leftX = width * 0.045;
    const rightX = width * 0.955;
    const lineY = height * 0.055;
    const lineH = Math.max(1.5, 1.5 * (height / 1080));
    ctx.save();
    ctx.globalAlpha = 0.52;
    ctx.fillStyle = paper.lineColor;
    ctx.fillRect(leftX, lineY, rightX - leftX, lineH);
    ctx.restore();
  }

  ctx.restore();
}
