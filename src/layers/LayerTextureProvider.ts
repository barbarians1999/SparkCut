// Unified LayerTextureProvider for ZuorenJiandao 2.0.
// Rasterizes all parametric layers (paper presets, text, 7 vector shapes, svg,
// watermark, 22 caption templates, and all 10 zuoren-explainer-* kits) directly
// via Canvas2D / OffscreenCanvas (with pure-TS pixel fallback in headless Node).
// Caches RgbaSurfaces in a bounded LRU keyed by (itemId, quantizedLocalFrame, propHash).

import { captionStyleFor } from '../core/catalogs';
import type {
  LayerTextureProvider as ILayerTextureProvider,
  PlannedCaptionOverlay,
  PlannedLayer,
  PlannedWatermark,
  RgbaSurface,
  SurfaceMotionTransform,
} from '../core/contracts';
import {
  createSurfaceCanvas,
  drawStyledText,
  setCanvasFont,
  type SurfaceCanvas,
} from './canvasBackend';
import {
  prepareCaptionOverlayLayout,
  prepareCaptionOverlayState,
  renderCaptionsOverlayToContext,
  renderPreparedCaptionOverlayToContext,
  type PreparedCaptionOverlayLayout,
  type PreparedCaptionOverlayState,
} from './captions';
import {
  getExplainerHoldRange,
  renderExplainerToContext,
  resolveExplainerTemplateId,
} from './explainers/index';
import { FontRegistry, sharedFontRegistry } from './FontRegistry';
import { renderPaperBackgroundToContext } from './paperBackgrounds';
import {
  canOffloadTextMotionToGpu,
  computeTextAnimationState,
  computeTextGpuSurfaceMotion,
  computeTextLayerBounds,
  renderSvgLayerToContext,
  renderTextLayerToContext,
  renderVectorShapeToContext,
  renderWatermarkToContext,
  resolveTextStyle,
  resolveVectorShape,
} from './textAndShapes';

export interface LayerTextureProviderOptions {
  fps?: number;
  maxCacheEntries?: number;
  maxCacheBytes?: number;
  fontRegistry?: FontRegistry;
}

function wrapSurfaceWithMotion(
  base: RgbaSurface,
  motion: SurfaceMotionTransform,
): RgbaSurface {
  const wrapped = {
    width: base.width,
    height: base.height,
    premultiplied: base.premultiplied,
    ...(base.gpuSource !== undefined ? { gpuSource: base.gpuSource } : {}),
    ...(base.offsetX !== undefined ? { offsetX: base.offsetX } : {}),
    ...(base.offsetY !== undefined ? { offsetY: base.offsetY } : {}),
    ...(base.fullWidth !== undefined ? { fullWidth: base.fullWidth } : {}),
    ...(base.fullHeight !== undefined ? { fullHeight: base.fullHeight } : {}),
    motion,
  } as RgbaSurface;
  Object.defineProperty(wrapped, 'data', {
    enumerable: true,
    configurable: true,
    get() {
      return base.data;
    },
  });
  return wrapped;
}

function isIdentityMotion(motion: SurfaceMotionTransform): boolean {
  return (
    Math.abs(motion.opacity - 1) < 1e-4 &&
    Math.abs(motion.scale - 1) < 1e-4 &&
    Math.abs(motion.translateX) < 1e-3 &&
    Math.abs(motion.translateY) < 1e-3
  );
}

interface CacheEntry {
  key: string;
  surface: RgbaSurface;
  bytes: number;
}

// Dual 32-bit FNV-1a hash for deterministic prop hashing without Node crypto dependency
function stableHashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
}

function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'number' || t === 'boolean') return String(value);
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`)
      .join(',')}}`;
  }
  return String(value);
}

function isPlannedWatermark(
  layer: PlannedLayer | PlannedCaptionOverlay | PlannedWatermark,
): layer is PlannedWatermark {
  return 'position' in layer && 'text' in layer && !('itemId' in layer);
}

function isPlannedCaptionOverlay(
  layer: PlannedLayer | PlannedCaptionOverlay | PlannedWatermark,
): layer is PlannedCaptionOverlay {
  return 'captions' in layer && 'activePages' in layer && !('itemId' in layer);
}

function isStaticTextLayer(layer: PlannedLayer): boolean {
  const s = resolveTextStyle(layer.props ?? {});
  return (
    s.entrance === 'none' &&
    s.exit === 'none' &&
    !s.strikeAnimated &&
    !s.highlightAnimated &&
    s.underlineMode === 'none'
  );
}

function resolveLayerFps(layer: PlannedLayer, defaultFps: number): number {
  return typeof layer.props?.fps === 'number' && layer.props.fps > 0
    ? layer.props.fps
    : defaultFps;
}

function effectiveFrameKeyForLayer(layer: PlannedLayer, defaultFps: number): number {
  const layerFps = resolveLayerFps(layer, defaultFps);
  if (layer.kind === 'solid') {
    const shape = resolveVectorShape(layer.props);
    if (!shape) return 0; // paper backgrounds are static
    if (shape.drawDurationSec <= 0) {
      if (shape.wipeEntranceFrames > 0) {
        return layer.quantizedLocalFrame >= shape.wipeEntranceFrames ? -1 : layer.quantizedLocalFrame;
      }
      return 0;
    }
    const settle = Math.ceil((shape.drawStartSec + Math.max(0.05, shape.drawDurationSec)) * layerFps);
    return layer.quantizedLocalFrame >= settle ? -1 : layer.quantizedLocalFrame;
  }
  if (layer.kind === 'shape') {
    const shape = resolveVectorShape(layer.props);
    if (!shape) return 0;
    if (shape.drawDurationSec <= 0) {
      if (shape.wipeEntranceFrames > 0) {
        return layer.quantizedLocalFrame >= shape.wipeEntranceFrames ? -1 : layer.quantizedLocalFrame;
      }
      return 0;
    }
    const settle = Math.ceil((shape.drawStartSec + Math.max(0.05, shape.drawDurationSec)) * layerFps);
    return layer.quantizedLocalFrame >= settle ? -1 : layer.quantizedLocalFrame;
  }
  if (layer.kind === 'svg') return 0;
  if (layer.kind === 'text') {
    if (isStaticTextLayer(layer)) return 0;
    const anim = computeTextAnimationState(layer, layerFps);
    return anim.entrance >= 1 && anim.exit >= 1 && !anim.hasContinuousEffects
      ? -1
      : layer.quantizedLocalFrame;
  }
  if (layer.kind === 'motion-graphic') {
    const hold = getExplainerHoldRange(layer, layerFps);
    if (
      hold &&
      layer.quantizedLocalFrame >= hold.settleFrame &&
      layer.quantizedLocalFrame <= hold.exitStartFrame
    ) {
      return -1;
    }
    return layer.quantizedLocalFrame;
  }
  return layer.quantizedLocalFrame;
}

interface PingPongCanvasSlot {
  canvases: [SurfaceCanvas | null, SurfaceCanvas | null];
  idx: number;
  width: number;
  height: number;
}

const MAX_PING_PONG_CANVAS_ITEMS = 64;

export class DefaultLayerTextureProvider implements ILayerTextureProvider {
  private fps: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly fonts: FontRegistry;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pingPongCanvases = new Map<string, PingPongCanvasSlot>();
  private readonly emptySurfaceCache = new Map<string, RgbaSurface>();
  private totalBytes = 0;

  constructor(options?: LayerTextureProviderOptions) {
    this.fps = options?.fps && options.fps > 0 ? options.fps : 30;
    this.maxEntries = options?.maxCacheEntries ?? 128;
    this.maxBytes = options?.maxCacheBytes ?? 256 * 1024 * 1024;
    this.fonts = options?.fontRegistry ?? sharedFontRegistry;
    this.fonts.registerBundledFonts();
  }

  setFps(fps: number): void {
    if (Number.isFinite(fps) && fps > 0) this.fps = fps;
  }

  get fontRegistry(): FontRegistry {
    return this.fonts;
  }

  get cacheStats(): { entries: number; bytes: number } {
    return { entries: this.cache.size, bytes: this.totalBytes };
  }

  clearCache(): void {
    this.cache.clear();
    this.pingPongCanvases.clear();
    this.emptySurfaceCache.clear();
    this.totalBytes = 0;
  }

  private getEmptySurface(fullWidth: number, fullHeight: number): RgbaSurface {
    const key = `${fullWidth}x${fullHeight}`;
    let hit = this.emptySurfaceCache.get(key);
    if (!hit) {
      hit = {
        width: 1,
        height: 1,
        data: new Uint8ClampedArray(4),
        premultiplied: false,
        offsetX: 0,
        offsetY: 0,
        fullWidth,
        fullHeight,
      };
      this.emptySurfaceCache.set(key, hit);
    }
    return hit;
  }

  private acquirePingPongCanvas(itemId: string, width: number, height: number): SurfaceCanvas {
    let slot = this.pingPongCanvases.get(itemId);
    if (slot) {
      this.pingPongCanvases.delete(itemId);
      if (slot.width !== width || slot.height !== height) {
        slot = { canvases: [null, null], idx: 0, width, height };
      }
      this.pingPongCanvases.set(itemId, slot);
    } else {
      while (this.pingPongCanvases.size >= MAX_PING_PONG_CANVAS_ITEMS) {
        const oldestKey = this.pingPongCanvases.keys().next().value;
        if (oldestKey === undefined) break;
        this.pingPongCanvases.delete(oldestKey);
      }
      slot = { canvases: [null, null], idx: 0, width, height };
      this.pingPongCanvases.set(itemId, slot);
    }

    const nextIdx = (slot.idx + 1) & 1;
    slot.idx = nextIdx;
    let sc = slot.canvases[nextIdx];
    if (!sc) {
      sc = createSurfaceCanvas(width, height);
      slot.canvases[nextIdx] = sc;
    }
    return sc;
  }

  private getCached(key: string): RgbaSurface | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    // Refresh LRU order
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.surface;
  }

  private putCached(key: string, surface: RgbaSurface): void {
    const bytes = surface.width * surface.height * 4;
    if (bytes > this.maxBytes) return;

    const existing = this.cache.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.cache.delete(key);
    }

    while (
      (this.cache.size >= this.maxEntries || this.totalBytes + bytes > this.maxBytes) &&
      this.cache.size > 0
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.cache.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
      this.cache.delete(oldestKey);
    }

    this.cache.set(key, { key, surface, bytes });
    this.totalBytes += bytes;
  }

  private describeCacheKey(
    layer: PlannedLayer | PlannedCaptionOverlay | PlannedWatermark,
    width: number,
    height: number,
    preparedCaptionState?: PreparedCaptionOverlayState,
  ): { key: string; isAnimated: boolean } {
    if (isPlannedWatermark(layer)) {
      const hash = stableHashString(canonicalStringify(layer));
      return { key: `wm:${width}x${height}:0:${hash}`, isAnimated: false };
    }
    if (isPlannedCaptionOverlay(layer)) {
      const captionState = preparedCaptionState ?? prepareCaptionOverlayState(layer);
      const hash = stableHashString(canonicalStringify(captionState.cacheState));
      return {
        key: `cap:${width}x${height}:${hash}`,
        isAnimated: captionState.isAnimated,
      };
    }
    const offloadedText = canOffloadTextMotionToGpu(layer);
    const frameKey = offloadedText ? 0 : effectiveFrameKeyForLayer(layer, this.fps);
    const propHash = stableHashString(
      canonicalStringify({
        kind: layer.kind,
        src: layer.src,
        templateId: layer.templateId,
        width: layer.width,
        height: layer.height,
        props: layer.props,
      }),
    );
    return {
      key: `${layer.itemId}:${width}x${height}:${frameKey}:${propHash}`,
      isAnimated: !offloadedText && frameKey !== 0 && frameKey !== -1,
    };
  }

  private async ensureLayerFonts(
    layer: PlannedLayer | PlannedCaptionOverlay | PlannedWatermark,
  ): Promise<void> {
    if (isPlannedWatermark(layer)) {
      await this.fonts.ensureFontLoaded('Geist', 700);
      return;
    }
    if (isPlannedCaptionOverlay(layer)) {
      const baseStyle = captionStyleFor(layer.captions.template);
      const effectiveFamily =
        layer.captions.styleOverride?.fontFamily || baseStyle.fontFamily || 'Noto Sans SC';
      const rawWeight = Number(
        layer.captions.styleOverride?.fontWeight ?? baseStyle.fontWeight ?? 700,
      );
      const effectiveWeight = Number.isFinite(rawWeight)
        ? Math.max(100, Math.min(900, Math.round(rawWeight)))
        : 700;
      await this.fonts.ensureFontLoaded(
        effectiveFamily,
        effectiveWeight,
        layer.captions.styleOverride?.fontAssetId,
      );
      if (effectiveFamily !== 'Noto Sans SC') {
        await this.fonts.ensureFontLoaded('Noto Sans SC', effectiveWeight);
      }
      return;
    }
    const ff = typeof layer.props?.fontFamily === 'string' ? layer.props.fontFamily : '';
    const fa = typeof layer.props?.fontAssetId === 'string' ? layer.props.fontAssetId : undefined;
    if (ff || fa) {
      await this.fonts.ensureFontLoaded(
        ff || 'Noto Sans SC',
        Number(layer.props?.fontWeight ?? 700),
        fa,
      );
    }
  }

  async getLayerSurface(
    layer: PlannedLayer | PlannedCaptionOverlay | PlannedWatermark,
    width: number,
    height: number,
  ): Promise<RgbaSurface> {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const layerFps =
      !isPlannedWatermark(layer) &&
      !isPlannedCaptionOverlay(layer) &&
      typeof layer.props?.fps === 'number' &&
      layer.props.fps > 0
        ? layer.props.fps
        : this.fps;

    const isGpuOffloadedText =
      !isPlannedWatermark(layer) &&
      !isPlannedCaptionOverlay(layer) &&
      canOffloadTextMotionToGpu(layer);

    const captionState = isPlannedCaptionOverlay(layer)
      ? prepareCaptionOverlayState(layer)
      : undefined;
    const { key: cacheKey, isAnimated } = this.describeCacheKey(layer, w, h, captionState);
    if (!isAnimated) {
      const cached = this.getCached(cacheKey);
      if (cached) {
        if (isGpuOffloadedText) {
          const motion = computeTextGpuSurfaceMotion(layer, w, h, layerFps, this.fonts);
          return isIdentityMotion(motion) ? cached : wrapSurfaceWithMotion(cached, motion);
        }
        return cached;
      }
    }

    await this.ensureLayerFonts(layer);

    let cropBounds: { x: number; y: number; width: number; height: number } | null = {
      x: 0,
      y: 0,
      width: w,
      height: h,
    };
    let inlineCaptionOverlay: PlannedCaptionOverlay | null = null;
    let preparedCaptionLayout: PreparedCaptionOverlayLayout | null = null;
    if (isPlannedCaptionOverlay(layer)) {
      preparedCaptionLayout = prepareCaptionOverlayLayout(
        layer,
        w,
        h,
        this.fonts,
        captionState?.blocks,
      );
      cropBounds = preparedCaptionLayout.bounds;
    } else if (!isPlannedWatermark(layer)) {
      if (layer.kind === 'text') {
        cropBounds = computeTextLayerBounds(
          layer,
          w,
          h,
          layerFps,
          this.fonts,
          isGpuOffloadedText ? { skipBlockMotion: true } : undefined,
        );
      } else if (layer.kind === 'captions' && layer.props?.captions) {
        const captions = layer.props.captions as PlannedCaptionOverlay['captions'];
        inlineCaptionOverlay = {
          enabled: true,
          timelineMs: (layer.quantizedLocalFrame / layerFps) * 1000,
          captions,
          activePages: [],
        };
        preparedCaptionLayout = prepareCaptionOverlayLayout(inlineCaptionOverlay, w, h, this.fonts);
        cropBounds = preparedCaptionLayout.bounds;
      }
    }

    if (!cropBounds) {
      return this.getEmptySurface(w, h);
    }

    const targetW = cropBounds.width;
    const targetH = cropBounds.height;
    const pingPongKey = 'itemId' in layer ? layer.itemId : '__captions__';

    const surfaceCanvas = isAnimated
      ? this.acquirePingPongCanvas(pingPongKey, targetW, targetH)
      : createSurfaceCanvas(targetW, targetH);
    const ctx = surfaceCanvas.ctx;
    if (isAnimated) {
      if (surfaceCanvas.isNativeCanvas2D) {
        const nativeCtx = ctx as unknown as {
          setTransform?(a: number, b: number, c: number, d: number, e: number, f: number): void;
          globalAlpha: number;
          globalCompositeOperation: string;
          filter?: string;
        };
        nativeCtx.setTransform?.(1, 0, 0, 1, 0, 0);
        nativeCtx.globalAlpha = 1;
        nativeCtx.globalCompositeOperation = 'source-over';
        if ('filter' in nativeCtx) nativeCtx.filter = 'none';
      }
      ctx.clearRect(0, 0, targetW, targetH);
    }

    ctx.save();
    try {
      if (cropBounds.x !== 0 || cropBounds.y !== 0) {
        ctx.translate(-cropBounds.x, -cropBounds.y);
      }
      if (isPlannedWatermark(layer)) {
        renderWatermarkToContext(ctx, layer, w, h, this.fonts);
      } else if (isPlannedCaptionOverlay(layer)) {
        if (preparedCaptionLayout) {
          renderPreparedCaptionOverlayToContext(ctx, preparedCaptionLayout, h);
        } else {
          renderCaptionsOverlayToContext(ctx, layer, w, h, this.fonts);
        }
      } else {
        if (layer.kind === 'solid') {
          const shape = resolveVectorShape(layer.props);
          if (shape) {
            renderVectorShapeToContext(ctx, shape, w, h, layer.quantizedLocalFrame, layerFps);
          } else {
            renderPaperBackgroundToContext(ctx, layer.props, w, h);
          }
        } else if (layer.kind === 'shape') {
          const shape =
            resolveVectorShape(layer.props) ??
            resolveVectorShape({
              ...(layer.props ?? {}),
              shapeKind: (layer.props?.shapeKind as string | undefined) ?? 'rect',
            });
          if (shape) {
            renderVectorShapeToContext(ctx, shape, w, h, layer.quantizedLocalFrame, layerFps);
          }
        } else if (layer.kind === 'text') {
          renderTextLayerToContext(
            ctx,
            layer,
            w,
            h,
            layerFps,
            this.fonts,
            isGpuOffloadedText ? { skipBlockMotion: true } : undefined,
          );
        } else if (layer.kind === 'svg') {
          await renderSvgLayerToContext(ctx, layer, w, h);
        } else if (layer.kind === 'motion-graphic') {
          const rendered = await renderExplainerToContext(
            ctx,
            layer,
            w,
            h,
            layerFps,
            this.fonts,
          );
          if (!rendered) {
            const tplId = resolveExplainerTemplateId(layer) ?? layer.templateId ?? 'motion-graphic';
            ctx.save();
            ctx.fillStyle = 'rgba(28, 24, 22, 0.85)';
            ctx.fillRect(w * 0.1, h * 0.4, w * 0.8, h * 0.2);
            setCanvasFont(ctx, {
              fontWeight: 700,
              fontSize: Math.max(16, Math.round(h * 0.03)),
              fontFamily: this.fonts.resolveCanvasFontFamily('Noto Sans SC'),
            });
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            drawStyledText(ctx, String(tplId), w / 2, h / 2, { fillColor: '#f4ecda' });
            ctx.restore();
          }
        } else if (inlineCaptionOverlay) {
          if (preparedCaptionLayout) {
            renderPreparedCaptionOverlayToContext(ctx, preparedCaptionLayout, h);
          } else {
            renderCaptionsOverlayToContext(ctx, inlineCaptionOverlay, w, h, this.fonts);
          }
        }
      }
    } finally {
      ctx.restore();
    }

    const surface = surfaceCanvas.toRgbaSurface();
    if (targetW < w || targetH < h || cropBounds.x !== 0 || cropBounds.y !== 0) {
      surface.offsetX = cropBounds.x;
      surface.offsetY = cropBounds.y;
      surface.fullWidth = w;
      surface.fullHeight = h;
    }
    if (isAnimated) {
      surface.volatile = true;
      return surface;
    }
    this.putCached(cacheKey, surface);
    if (isGpuOffloadedText) {
      const motion = computeTextGpuSurfaceMotion(layer, w, h, layerFps, this.fonts);
      return isIdentityMotion(motion) ? surface : wrapSurfaceWithMotion(surface, motion);
    }
    return surface;
  }
}

export function createLayerTextureProvider(
  options?: LayerTextureProviderOptions,
): DefaultLayerTextureProvider {
  return new DefaultLayerTextureProvider(options);
}
