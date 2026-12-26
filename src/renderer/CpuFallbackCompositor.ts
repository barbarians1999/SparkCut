// Pure TypeScript software RGBA compositor implementing UnifiedCompositor.
// Runs identically in Electron/browser AND in pure Node headless without WebGL/DOM.

import type {
  FramePlan,
  LayerTextureProvider,
  PlannedLayer,
  PlannedTransition,
  RenderTelemetry,
  RgbaSurface,
  UnifiedCompositor,
  VideoDecodePool,
} from '../core/contracts';
import type { AspectFit, ClipBlendMode } from '../core/types';
import { ensureCube, loadBundledCubeLuts } from './CubeLut';
import {
  applyCpuFiltersAndStyling,
  applyCpuFx,
  applyCpuLayerStyling,
  applyCpuMask,
  applyCpuMosaicRegion,
  applyCpuTransition,
  blendChannelValues,
} from './cpuKernels';
import {
  buildImageStylingFallbackDropShadow,
  clamp01,
  computeBackgroundFillAppearance,
  createFloatBuffer,
  placeSurfaceIntoFloatBuffer,
  sampleFloatGl,
  separableGaussianBlurFloat,
  type FloatBuffer,
} from './cpuKernelsHelper';
import { resolveImageMaskSurface } from './maskSvg';
import { resolveFxDef } from './shaders/fx/index';
import {
  buildLayerPixelMatrix,
  invertPlanarHomography,
  isIdentityPixelMatrix,
} from './transform25d';

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError');
}

export class CpuFallbackCompositor implements UnifiedCompositor {
  private readonly fallbackReason: string;
  private canvas2d: CanvasRenderingContext2D | null = null;
  private canvasEl: HTMLCanvasElement | null = null;
  private width = 1920;
  private height = 1080;
  private rgbaBuffer = new Uint8Array(1920 * 1080 * 4);
  private assistRgbaBuffer: Uint8Array | null = null;
  private disposed = false;

  constructor(fallbackReason = 'cpu-fallback-requested') {
    this.fallbackReason = fallbackReason;
  }

  async init(canvas?: unknown): Promise<RenderTelemetry> {
    const startMs = performance.now();
    this.disposed = false;
    if (canvas && typeof (canvas as HTMLCanvasElement).getContext === 'function') {
      const el = canvas as HTMLCanvasElement;
      this.canvasEl = el;
      this.canvas2d = el.getContext('2d');
    } else {
      this.canvasEl = null;
      this.canvas2d = null;
    }
    await loadBundledCubeLuts();
    return {
      backend: 'cpu-fallback',
      fallbackReason: this.fallbackReason,
      frameMs: Math.max(0, performance.now() - startMs),
      layerCount: 0,
    };
  }

  private async resolveLayerSurface(
    layer: PlannedLayer,
    width: number,
    height: number,
    fps: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RgbaSurface> {
    if (
      (layer.kind === 'video' || layer.kind === 'gif' || layer.kind === 'image') &&
      layer.src
    ) {
      try {
        return await videoPool.getFrame(
          layer.sourceAssetId ?? layer.itemId,
          layer.src,
          layer.sourceFrame ?? 0,
          fps,
        );
      } catch (err) {
        if (isAbortError(err)) throw err;
        return await textures.getLayerSurface(layer, width, height);
      }
    }
    return await textures.getLayerSurface(layer, width, height);
  }

  private async renderLayerBuffer(
    layer: PlannedLayer,
    width: number,
    height: number,
    fps: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
    prefetchedSurfaces?: ReadonlyMap<PlannedLayer, RgbaSurface>,
    prefetchedMasks?: ReadonlyMap<PlannedLayer, RgbaSurface | null>,
  ): Promise<FloatBuffer> {
    const seqChildPlan =
      layer.kind === 'sequence'
        ? (layer.props?.sequenceChildPlan as FramePlan | undefined)
        : undefined;

    let work: FloatBuffer;
    if (seqChildPlan) {
      work = await this.renderPlanToFloatBuffer(seqChildPlan, width, height, textures, videoPool, 0);
    } else {
      const surface =
        prefetchedSurfaces?.get(layer) ??
        (await this.resolveLayerSurface(layer, width, height, fps, textures, videoPool));
      const fit: AspectFit = layer.props?.fit === 'cover' ? 'cover' : 'contain';

      if (layer.backgroundFill) {
        const bgApp = computeBackgroundFillAppearance(width, height, layer.backgroundFill.strength);
        const bgCover = placeSurfaceIntoFloatBuffer(surface, width, height, 'cover', bgApp.overscanScale);
        const bgBlurred = separableGaussianBlurFloat(bgCover, bgApp.blurPx + layer.filters.blur);
        const bd = bgBlurred.data;
        const br = layer.filters.brightness * bgApp.brightness;
        const ct = layer.filters.contrast;
        const sat = layer.filters.saturate * bgApp.saturate;
        for (let i = 0; i < bd.length; i += 4) {
          const a = bd[i + 3]!;
          if (a <= 1e-4) continue;
          let r = ((bd[i]! / a) * br - 0.5) * ct + 0.5;
          let g = ((bd[i + 1]! / a) * br - 0.5) * ct + 0.5;
          let b = ((bd[i + 2]! / a) * br - 0.5) * ct + 0.5;
          const l = r * 0.2126 + g * 0.7152 + b * 0.0722;
          bd[i] = clamp01(l + (r - l) * sat) * a;
          bd[i + 1] = clamp01(l + (g - l) * sat) * a;
          bd[i + 2] = clamp01(l + (b - l) * sat) * a;
        }
        const fg = placeSurfaceIntoFloatBuffer(surface, width, height, 'contain', 1);
        const fd = fg.data;
        for (let i = 0; i < bd.length; i += 4) {
          const fa = fd[i + 3]!;
          if (fa <= 1e-4) continue;
          const inv = 1 - fa;
          bd[i] = fd[i]! + bd[i]! * inv;
          bd[i + 1] = fd[i + 1]! + bd[i + 1]! * inv;
          bd[i + 2] = fd[i + 2]! + bd[i + 2]! * inv;
          bd[i + 3] = fa + bd[i + 3]! * inv;
        }
        work = bgBlurred;
      } else {
        work = placeSurfaceIntoFloatBuffer(surface, width, height, fit, 1);
      }
    }

    if (layer.effects.length > 0) {
      for (const fx of layer.effects) {
        const def = resolveFxDef(fx.assetId);
        if (def?.cube) await ensureCube(def.cube);
      }
      work = applyCpuFx(work, layer.effects, layer.quantizedLocalFrame / Math.max(1, fps));
    }

    work = applyCpuFiltersAndStyling(work, layer);

    if (layer.mask) {
      const maskSurf =
        layer.mask.type === 'image'
          ? prefetchedMasks?.has(layer)
            ? (prefetchedMasks.get(layer) ?? null)
            : await resolveImageMaskSurface(layer.mask, layer, width, height, textures, videoPool)
          : null;
      work = applyCpuMask(work, layer.mask, maskSurf);
    }

    const styling = buildImageStylingFallbackDropShadow(layer);
    if (styling && (styling.shadow.enabled || styling.outline.enabled)) {
      work = applyCpuLayerStyling(work, styling);
    }
    return work;
  }

  private compositeLayerBufferOntoMaster(
    master: Float32Array,
    src: FloatBuffer,
    layer: PlannedLayer,
    width: number,
    height: number,
  ): void {
    const opacity = clamp01(layer.transform.opacity);
    if (opacity <= 0.0001) return;
    const blendMode: ClipBlendMode = layer.transform.blendMode ?? 'normal';
    const pixelMat = buildLayerPixelMatrix(layer, width, height);
    const identity = isIdentityPixelMatrix(pixelMat);
    const invH = identity ? null : invertPlanarHomography(pixelMat);
    if (!identity && !invH) return;

    const sData = src.data;
    const sampleTmp: [number, number, number, number] = [0, 0, 0, 0];

    for (let y = 0; y < height; y += 1) {
      const py = y + 0.5;
      for (let x = 0; x < width; x += 1) {
        const px = x + 0.5;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let sa = 0;

        if (identity || !invH) {
          const si = (y * width + x) * 4;
          sr = sData[si]! * opacity;
          sg = sData[si + 1]! * opacity;
          sb = sData[si + 2]! * opacity;
          sa = sData[si + 3]! * opacity;
        } else {
          const sw = invH[6]! * px + invH[7]! * py + invH[8]!;
          if (Math.abs(sw) < 1e-6) continue;
          const sx = (invH[0]! * px + invH[1]! * py + invH[2]!) / sw;
          const sy = (invH[3]! * px + invH[4]! * py + invH[5]!) / sw;
          const u = sx / width;
          const v = 1 - sy / height;
          if (u < 0 || u > 1 || v < 0 || v > 1) continue;
          sampleFloatGl(src, u, v, sampleTmp, false);
          sr = sampleTmp[0] * opacity;
          sg = sampleTmp[1] * opacity;
          sb = sampleTmp[2] * opacity;
          sa = sampleTmp[3] * opacity;
        }

        if (sa <= 0.0001) continue;
        const di = (y * width + x) * 4;
        const dr = master[di]!;
        const dg = master[di + 1]!;
        const db = master[di + 2]!;
        const da = master[di + 3]!;

        if (blendMode === 'normal') {
          const invSa = 1 - sa;
          master[di] = sr + dr * invSa;
          master[di + 1] = sg + dg * invSa;
          master[di + 2] = sb + db * invSa;
          master[di + 3] = sa + da * invSa;
        } else {
          const cbR = da > 1e-4 ? clamp01(dr / da) : 0;
          const cbG = da > 1e-4 ? clamp01(dg / da) : 0;
          const cbB = da > 1e-4 ? clamp01(db / da) : 0;
          const csR = clamp01(sr / sa);
          const csG = clamp01(sg / sa);
          const csB = clamp01(sb / sa);
          const [bR, bG, bB] = blendChannelValues(blendMode, cbR, cbG, cbB, csR, csG, csB);
          const sda = sa * da;
          master[di] = clamp01(sr * (1 - da) + dr * (1 - sa) + sda * bR);
          master[di + 1] = clamp01(sg * (1 - da) + dg * (1 - sa) + sda * bG);
          master[di + 2] = clamp01(sb * (1 - da) + db * (1 - sa) + sda * bB);
          master[di + 3] = clamp01(sa + da * (1 - sa));
        }
      }
    }
  }

  private compositeOverlaySurfaceOntoMaster(
    master: Float32Array,
    surface: RgbaSurface,
    width: number,
    height: number,
  ): void {
    const placed = placeSurfaceIntoFloatBuffer(surface, width, height, 'contain', 1);
    const pd = placed.data;
    for (let i = 0; i < master.length; i += 4) {
      const sa = pd[i + 3]!;
      if (sa <= 0.0001) continue;
      const inv = 1 - sa;
      master[i] = pd[i]! + master[i]! * inv;
      master[i + 1] = pd[i + 1]! + master[i + 1]! * inv;
      master[i + 2] = pd[i + 2]! + master[i + 2]! * inv;
      master[i + 3] = sa + master[i + 3]! * inv;
    }
  }

  private async renderPlanToFloatBuffer(
    plan: FramePlan,
    width: number,
    height: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
    clearAlpha: number,
  ): Promise<FloatBuffer> {
    // Prefetch all active layer decodes, image masks, captions, and watermark concurrently
    const allLayers: PlannedLayer[] = [
      ...plan.layers,
      ...plan.transitions.flatMap((tr) => [tr.outgoingLayer, tr.incomingLayer]),
    ];
    const prefetchedSurfaces = new Map<PlannedLayer, RgbaSurface>();
    const prefetchedMasks = new Map<PlannedLayer, RgbaSurface | null>();
    const prefetchTasks: Array<Promise<void>> = [];

    for (const layer of allLayers) {
      const isSeqPlan =
        layer.kind === 'sequence' && Boolean(layer.props?.sequenceChildPlan);
      if (!isSeqPlan) {
        prefetchTasks.push(
          this.resolveLayerSurface(layer, width, height, plan.fps, textures, videoPool).then(
            (surf) => {
              prefetchedSurfaces.set(layer, surf);
            },
          ),
        );
      }
      if (layer.mask?.type === 'image') {
        prefetchTasks.push(
          resolveImageMaskSurface(
            layer.mask,
            layer,
            width,
            height,
            textures,
            videoPool,
          ).then((maskSurf) => {
            prefetchedMasks.set(layer, maskSurf);
          }),
        );
      }
    }

    const captionEntries =
      plan.captionOverlays && plan.captionOverlays.length > 0
        ? plan.captionOverlays
        : plan.captions
          ? [plan.captions]
          : [];
    const prefetchedCapSurfs: Array<RgbaSurface | null> = new Array(captionEntries.length).fill(null);
    for (let i = 0; i < captionEntries.length; i += 1) {
      const capOverlay = captionEntries[i]!;
      if (capOverlay.enabled && capOverlay.activePages.length > 0) {
        prefetchTasks.push(
          Promise.resolve(textures.getLayerSurface(capOverlay, width, height)).then((surf) => {
            prefetchedCapSurfs[i] = surf;
          }),
        );
      }
    }

    let prefetchedWmSurf: RgbaSurface | null = null;
    if (plan.watermark?.enabled && plan.watermark.text) {
      const wmOverlay = plan.watermark;
      prefetchTasks.push(
        Promise.resolve(textures.getLayerSurface(wmOverlay, width, height)).then((surf) => {
          prefetchedWmSurf = surf;
        }),
      );
    }

    if (prefetchTasks.length > 0) {
      await Promise.all(prefetchTasks);
    }

    const masterBuf = createFloatBuffer(width, height);
    const master = masterBuf.data;
    if (clearAlpha > 0) {
      for (let i = 3; i < master.length; i += 4) {
        master[i] = clearAlpha;
      }
    }

    type DrawOp =
      | { kind: 'layer'; z: number; layer: PlannedLayer }
      | { kind: 'transition'; z: number; transition: PlannedTransition };
    const ops: DrawOp[] = [
      ...plan.layers.map((layer) => ({ kind: 'layer' as const, z: layer.zIndex, layer })),
      ...plan.transitions.map((tr) => ({
        kind: 'transition' as const,
        z: Math.max(tr.outgoingLayer.zIndex, tr.incomingLayer.zIndex),
        transition: tr,
      })),
    ];
    ops.sort((a, b) => a.z - b.z);

    for (const op of ops) {
      if (op.kind === 'layer') {
        const layerBuf = await this.renderLayerBuffer(
          op.layer,
          width,
          height,
          plan.fps,
          textures,
          videoPool,
          prefetchedSurfaces,
          prefetchedMasks,
        );
        this.compositeLayerBufferOntoMaster(master, layerBuf, op.layer, width, height);
      } else {
        const tr = op.transition;
        const outBuf = await this.renderLayerBuffer(
          tr.outgoingLayer,
          width,
          height,
          plan.fps,
          textures,
          videoPool,
          prefetchedSurfaces,
          prefetchedMasks,
        );
        const inBuf = await this.renderLayerBuffer(
          tr.incomingLayer,
          width,
          height,
          plan.fps,
          textures,
          videoPool,
          prefetchedSurfaces,
          prefetchedMasks,
        );
        const outOp = clamp01(tr.outgoingLayer.transform.opacity);
        const inOp = clamp01(tr.incomingLayer.transform.opacity);
        if (outOp < 0.9999) {
          for (let i = 0; i < outBuf.data.length; i += 1) outBuf.data[i] = outBuf.data[i]! * outOp;
        }
        if (inOp < 0.9999) {
          for (let i = 0; i < inBuf.data.length; i += 1) inBuf.data[i] = inBuf.data[i]! * inOp;
        }
        const trBuf = applyCpuTransition(outBuf, inBuf, tr, plan.fps, plan.frame);
        const proxyLayer: PlannedLayer = {
          ...tr.incomingLayer,
          transform: {
            ...tr.incomingLayer.transform,
            opacity: 1,
          },
        };
        this.compositeLayerBufferOntoMaster(master, trBuf, proxyLayer, width, height);
      }
    }

    for (const mosaic of plan.mosaicRegions) {
      applyCpuMosaicRegion(master, width, height, mosaic);
    }

    for (const capSurf of prefetchedCapSurfs) {
      if (capSurf) {
        this.compositeOverlaySurfaceOntoMaster(master, capSurf, width, height);
      }
    }

    if (prefetchedWmSurf) {
      this.compositeOverlaySurfaceOntoMaster(master, prefetchedWmSurf, width, height);
    }

    return masterBuf;
  }

  async renderFrame(
    plan: FramePlan,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RenderTelemetry> {
    if (this.disposed) throw new Error('CpuFallbackCompositor disposed');
    const startMs = performance.now();
    const width = Math.max(1, Math.round(plan.width));
    const height = Math.max(1, Math.round(plan.height));
    this.width = width;
    this.height = height;

    const clearAlpha = plan.transparentBackground === true ? 0 : 1;
    const masterBuf = await this.renderPlanToFloatBuffer(plan, width, height, textures, videoPool, clearAlpha);
    const master = masterBuf.data;

    const byteLen = width * height * 4;
    if (this.rgbaBuffer.byteLength !== byteLen) {
      this.rgbaBuffer = new Uint8Array(byteLen);
    }
    const out = this.rgbaBuffer;
    for (let i = 0; i < byteLen; i += 4) {
      const a = clamp01(master[i + 3]!);
      // Unpremultiply or output straight RGBA with opaque alpha=255 for opaque black clear
      if (a <= 1e-4) {
        out[i] = 0;
        out[i + 1] = 0;
        out[i + 2] = 0;
        out[i + 3] = 0;
      } else if (a < 0.9999) {
        out[i] = Math.round(clamp01(master[i]! / a) * 255);
        out[i + 1] = Math.round(clamp01(master[i + 1]! / a) * 255);
        out[i + 2] = Math.round(clamp01(master[i + 2]! / a) * 255);
        out[i + 3] = Math.round(a * 255);
      } else {
        out[i] = Math.round(clamp01(master[i]!) * 255);
        out[i + 1] = Math.round(clamp01(master[i + 1]!) * 255);
        out[i + 2] = Math.round(clamp01(master[i + 2]!) * 255);
        out[i + 3] = 255;
      }
    }

    if (this.canvas2d && this.canvasEl) {
      if (this.canvasEl.width !== width) this.canvasEl.width = width;
      if (this.canvasEl.height !== height) this.canvasEl.height = height;
      if (typeof ImageData !== 'undefined') {
        const imgData = new ImageData(new Uint8ClampedArray(out), width, height);
        this.canvas2d.putImageData(imgData, 0, 0);
      }
    }

    return {
      backend: 'cpu-fallback',
      fallbackReason: this.fallbackReason,
      frameMs: Math.max(0, performance.now() - startMs),
      layerCount: plan.layers.length + plan.transitions.length,
    };
  }

  private floatBufferToPremulRgba(buf: FloatBuffer): RgbaSurface {
    const byteLen = buf.width * buf.height * 4;
    if (!this.assistRgbaBuffer || this.assistRgbaBuffer.byteLength !== byteLen) {
      this.assistRgbaBuffer = new Uint8Array(byteLen);
    }
    const d = buf.data;
    const out = this.assistRgbaBuffer;
    for (let i = 0; i < byteLen; i += 1) {
      out[i] = Math.round(clamp01(d[i]!) * 255);
    }
    return {
      width: buf.width,
      height: buf.height,
      data: out,
      premultiplied: true,
    };
  }

  async renderLayerContentToRgba(
    layer: PlannedLayer,
    width: number,
    height: number,
    fps: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RgbaSurface> {
    if (this.disposed) throw new Error('CpuFallbackCompositor disposed');
    const buf = await this.renderLayerBuffer(
      layer,
      Math.max(1, Math.round(width)),
      Math.max(1, Math.round(height)),
      fps,
      textures,
      videoPool,
    );
    return this.floatBufferToPremulRgba(buf);
  }

  async renderTransitionContentToRgba(
    tr: PlannedTransition,
    width: number,
    height: number,
    fps: number,
    frame: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RgbaSurface> {
    if (this.disposed) throw new Error('CpuFallbackCompositor disposed');
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const outBuf = await this.renderLayerBuffer(
      tr.outgoingLayer,
      w,
      h,
      fps,
      textures,
      videoPool,
    );
    const inBuf = await this.renderLayerBuffer(
      tr.incomingLayer,
      w,
      h,
      fps,
      textures,
      videoPool,
    );
    const outOp = clamp01(tr.outgoingLayer.transform.opacity);
    const inOp = clamp01(tr.incomingLayer.transform.opacity);
    if (outOp < 0.9999) {
      for (let i = 0; i < outBuf.data.length; i += 1) outBuf.data[i] = outBuf.data[i]! * outOp;
    }
    if (inOp < 0.9999) {
      for (let i = 0; i < inBuf.data.length; i += 1) inBuf.data[i] = inBuf.data[i]! * inOp;
    }
    const trBuf = applyCpuTransition(outBuf, inBuf, tr, fps, frame);
    return this.floatBufferToPremulRgba(trBuf);
  }

  async renderFrameToRgba(
    plan: FramePlan,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RgbaSurface> {
    await this.renderFrame(plan, textures, videoPool);
    return {
      width: this.width,
      height: this.height,
      data: this.readPixelsTopDown(),
      premultiplied: false,
    };
  }

  readPixelsTopDown(outBuffer?: Uint8Array): Uint8Array {
    if (this.disposed) throw new Error('CpuFallbackCompositor disposed');
    const byteLen = this.width * this.height * 4;
    if (outBuffer && outBuffer.byteLength >= byteLen) {
      outBuffer.set(this.rgbaBuffer.subarray(0, byteLen));
      return outBuffer;
    }
    return this.rgbaBuffer.slice(0, byteLen);
  }

  dispose(): void {
    this.disposed = true;
    this.canvas2d = null;
    this.canvasEl = null;
    this.assistRgbaBuffer = null;
  }
}
