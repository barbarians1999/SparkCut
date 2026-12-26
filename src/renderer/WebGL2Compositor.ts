// Primary WebGL2 GPU compositor implementing UnifiedCompositor (SPEC.md §4.3, §4.7).
// Zero export feature whitelist: preview and export share the exact same GPU shaders and passes.

import { buildImageStylingFallbackDropShadow } from './cpuKernelsHelper';
import type {
  DecodedFrameSurface,
  FramePlan,
  LayerTextureProvider,
  Nv12Surface,
  PlannedCaptionOverlay,
  PlannedLayer,
  PlannedTransition,
  PlannedWatermark,
  ReadbackPixelFormat,
  ReadbackTicket,
  RenderTelemetry,
  RgbaSurface,
  UnifiedCompositor,
  VideoDecodePool,
} from '../core/contracts';
import type {
  AspectFit,
  ClipEffect,
  ProjectDoc,
  SerializableFxDef,
  TransitionDirection,
  TransitionType,
} from '../core/types';
import { ensureCube, loadBundledCubeLuts, type CubeLut } from './CubeLut';
import { resolveImageMaskSurface, parseCssColorRgba } from './maskSvg';
import {
  BLEND_COMPOSITE_FRAG,
  BLEND_MODE_INDEX,
  FIT_PLACE_FRAG,
  GL_COLOR_PIPELINE,
  LAYER_FILTERS_STYLING_FRAG,
  LAYER_MASK_FRAG,
  LAYER_OUTLINE_SHADOW_FRAG,
  MOSAIC_REGION_FRAG,
  NV12_FIT_PLACE_FRAG,
  PASSTHROUGH_FRAG,
  RGBA_TO_NV12_FRAG,
  SEPARABLE_BLUR_FRAG,
  SOURCE_OPACITY_FRAG,
  VERTEX_100,
  VERTEX_300,
  VERTEX_300_PROJECTIVE,
  Y_FLIP_FRAG,
} from './shaders/common';
import { buildFxPasses, resolveFxDef, type FxPass, type UniformValue } from './shaders/fx/index';
import { resolveTransitionShader } from './shaders/transitions/index';
import { TexturePool, type PooledTarget } from './TexturePool';
import {
  buildLayerPixelMatrix,
  isIdentityPixelMatrix,
  pixelMatrixToClipMvp,
} from './transform25d';

const MAX_FAILED_PROGRAMS = 128;
const MAX_LUT_TEXTURES = 32;
const MAX_ASSIST_STATE = 256;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('WebGL2 createShader failed');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? 'unknown shader compile error';
    gl.deleteShader(sh);
    throw new Error(`WebGL2 shader compile failed: ${log}`);
  }
  return sh;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('WebGL2 createProgram failed');
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? 'unknown program link error';
    gl.deleteProgram(prog);
    throw new Error(`WebGL2 program link failed: ${log}`);
  }
  return prog;
}

function isNv12Surface(surface: DecodedFrameSurface): surface is Nv12Surface {
  return 'format' in surface && surface.format === 'nv12';
}

function computeBackgroundFillParams(width: number, height: number, strength: number) {
  const shortSide = Math.max(1, Math.min(width, height));
  const stops = [
    { s: 0, ratio: 0, min: 0, max: 0, br: 1, sat: 1 },
    { s: 25, ratio: 0.02, min: 14, max: 40, br: 0.82, sat: 0.96 },
    { s: 50, ratio: 0.035, min: 24, max: 64, br: 0.72, sat: 0.9 },
    { s: 75, ratio: 0.05, min: 34, max: 84, br: 0.68, sat: 0.88 },
    { s: 100, ratio: 0.065, min: 44, max: 108, br: 0.64, sat: 0.84 },
  ];
  const clamped = Math.max(0, Math.min(100, strength));
  let idx = stops.findIndex((st) => clamped <= st.s);
  if (idx < 0) idx = stops.length - 1;
  const hi = stops[idx]!;
  const lo = idx > 0 ? stops[idx - 1]! : hi;
  const t = hi.s === lo.s ? 0 : (clamped - lo.s) / (hi.s - lo.s);
  const lerp = (a: number, b: number) => a + (b - a) * t;
  const blurRatio = lerp(lo.ratio, hi.ratio);
  const minBlur = lerp(lo.min, hi.min);
  const maxBlur = lerp(lo.max, hi.max);
  const blurPx = Math.max(minBlur, Math.min(maxBlur, Math.round(shortSide * blurRatio)));
  return {
    blurPx,
    brightness: lerp(lo.br, hi.br),
    saturate: lerp(lo.sat, hi.sat),
    overscanScale: 1 + (blurPx * 4) / shortSide,
  };
}

interface UploadedSurfaceEntry {
  tex: WebGLTexture;
  width: number;
  height: number;
  premultiplied: boolean;
  dataRef: Uint8Array | Uint8ClampedArray | TexImageSource;
}

interface AcquiredSurfaceTexture {
  tex: WebGLTexture;
  release: () => void;
}

interface ResolvedLayerSurface {
  surface: DecodedFrameSurface;
  cacheable: boolean;
}

interface PooledNv12Textures {
  width: number;
  height: number;
  yTex: WebGLTexture;
  uvTex: WebGLTexture;
}

interface AcquiredNv12Textures {
  yTex: WebGLTexture;
  uvTex: WebGLTexture;
  release: () => void;
}

interface PboSlotState {
  buffer: WebGLBuffer | null;
  capacityBytes: number;
  sync: WebGLSync | null;
  busy: boolean;
  transparent: boolean;
}

const PBO_RING_SIZE = 3;
const MAX_POOLED_NV12_TEXTURES = 16;
const ASYNC_READBACK_TIMEOUT_MS = 10_000;
const MAX_UPLOADED_SURFACE_CACHE = 96;
export interface CompositorWarmupSpec {
  fxItems?: readonly ClipEffect[];
  transitions?: readonly {
    type: TransitionType;
    direction?: TransitionDirection;
    customFrag?: string;
    customUniforms?: Record<string, number>;
  }[];
  customShaders?: Record<string, SerializableFxDef>;
  hasMosaic?: boolean;
  hasMask?: boolean;
}

export function buildTimelineWarmupSpec(
  projectDoc: ProjectDoc,
  rootTimelineId: string,
): { spec: CompositorWarmupSpec; signature: string } {
  const visited = new Set<string>();
  const fxItems: ClipEffect[] = [];
  const fxKeys = new Set<string>();
  const transitions: NonNullable<CompositorWarmupSpec['transitions']> extends readonly (infer T)[]
    ? T[]
    : never = [];
  const trKeys = new Set<string>();
  let hasMosaic = false;
  let hasMask = false;

  const walk = (tlId: string) => {
    if (!tlId || visited.has(tlId)) return;
    const tl = projectDoc.timelines[tlId];
    if (!tl) return;
    visited.add(tlId);

    for (const item of Object.values(tl.items)) {
      if (!item || item.disabled) continue;
      if (Array.isArray(item.effects)) {
        for (const fx of item.effects) {
          const fk = `${fx.assetId}|${JSON.stringify(fx.overrides ?? null)}`;
          if (!fxKeys.has(fk)) {
            fxKeys.add(fk);
            fxItems.push(fx);
          }
        }
      }
      if (item.kind === 'mosaic' || item.mosaic) hasMosaic = true;
      if (item.mask) hasMask = true;
      if (item.kind === 'sequence' && item.timelineId) {
        walk(item.timelineId);
      }
    }

    for (const tr of Object.values(tl.transitions)) {
      if (!tr || tr.enabled === false || tr.type === 'audio-cross-fade') continue;
      const tk = `${tr.type}|${tr.direction ?? ''}|${tr.customFrag ?? ''}`;
      if (!trKeys.has(tk)) {
        trKeys.add(tk);
        transitions.push({
          type: tr.type,
          direction: tr.direction,
          customFrag: tr.customFrag,
          customUniforms: tr.customUniforms,
        });
      }
    }
  };

  walk(rootTimelineId);

  const customKeys = Object.keys(projectDoc.customShaders ?? {}).sort();
  const signature = [
    rootTimelineId,
    hasMask ? 'm1' : 'm0',
    hasMosaic ? 'z1' : 'z0',
    [...trKeys].sort().join(','),
    [...fxKeys].sort().join(','),
    customKeys.join(','),
  ].join('||');

  return {
    spec: {
      fxItems,
      transitions,
      customShaders: projectDoc.customShaders,
      hasMosaic,
      hasMask,
    },
    signature,
  };
}

interface PlanPrefetchBundle {
  surfaces: Map<PlannedLayer, ResolvedLayerSurface>;
  masks: Map<PlannedLayer, RgbaSurface | null>;
  layerErrors: Map<PlannedLayer, unknown>;
  captions: Map<PlannedCaptionOverlay, RgbaSurface | null>;
  watermarks: Map<PlannedWatermark, RgbaSurface | null>;
  overlayErrors: Map<FramePlan, unknown>;
}

export interface CompositorWarmupResult {
  compiledPrograms: number;
  preloadedLuts: number;
  warnings: string[];
}

export interface CpuLayerAssist {
  renderLayerContent(
    layer: PlannedLayer,
    width: number,
    height: number,
    fps: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RgbaSurface>;
  renderTransitionContent(
    tr: PlannedTransition,
    width: number,
    height: number,
    fps: number,
    frame: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RgbaSurface>;
}

const EMPTY_MASK_SURFACE: RgbaSurface = {
  width: 1,
  height: 1,
  data: new Uint8ClampedArray(4),
  premultiplied: false,
};

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError');
}

export class WebGL2Compositor implements UnifiedCompositor {
  private gl: WebGL2RenderingContext | null = null;
  private canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  private pool: TexturePool | null = null;
  private quadBuf: WebGLBuffer | null = null;
  private projBuf: WebGLBuffer | null = null;
  private projBufW = 0;
  private projBufH = 0;
  private programs = new Map<string, WebGLProgram>();
  private uniformLocCache = new WeakMap<WebGLProgram, Map<string, WebGLUniformLocation | null>>();
  private failedPrograms = new Map<string, Error>();
  private lutTextures = new Map<Float32Array, WebGLTexture>();
  private uploadedSurfaceCache = new Map<object, UploadedSurfaceEntry>();
  private freeNv12Textures = new Map<string, PooledNv12Textures[]>();
  private inUseNv12Textures = new Set<PooledNv12Textures>();
  private pooledNv12Count = 0;
  private dummyLut: WebGLTexture | null = null;
  private floatLinear = false;
  private contextLost = false;
  private disposed = false;
  private pollChannel: MessageChannel | null = null;
  private masterWidth = 1920;
  private masterHeight = 1080;
  private masterTarget: PooledTarget | null = null;
  private readbackTarget: PooledTarget | null = null;
  private nv12ReadbackTarget: PooledTarget | null = null;
  private readbackScratch: Uint8Array | null = null;
  private pboRing: PboSlotState[] = [];
  private pboNextSlot = 0;
  private lastRenderedTransparent = false;
  private onContextLostBound: ((e: Event) => void) | null = null;
  private cpuAssist: CpuLayerAssist | null = null;
  private simulatedLayerFailureKinds = new Set<string>();
  private assistState = new Map<string, { failures: number; stickyUntil: number; reason: string }>();
  private frameSeq = 0;
  private frameAssistCount = 0;
  private frameAssistReasons: string[] = [];

  setCpuAssist(assist: CpuLayerAssist | null): void {
    this.cpuAssist = assist;
  }

  setSimulatedLayerFailureKinds(kinds: readonly string[]): void {
    this.simulatedLayerFailureKinds = new Set(kinds.map((k) => k.trim()).filter(Boolean));
  }

  get isContextLost(): boolean {
    return this.contextLost || Boolean(this.gl?.isContextLost());
  }

  async init(canvas?: unknown): Promise<RenderTelemetry> {
    const startMs = performance.now();
    this.disposed = false;
    this.contextLost = false;

    let targetCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
    if (canvas && typeof (canvas as HTMLCanvasElement).getContext === 'function') {
      targetCanvas = canvas as HTMLCanvasElement;
    } else if (typeof OffscreenCanvas !== 'undefined') {
      targetCanvas = new OffscreenCanvas(this.masterWidth, this.masterHeight);
    }

    if (!targetCanvas) {
      throw new Error('WebGL2 unavailable: no canvas or OffscreenCanvas in current environment');
    }

    const gl = targetCanvas.getContext('webgl2', {
      premultipliedAlpha: false,
      alpha: true,
      preserveDrawingBuffer: true,
    }) as WebGL2RenderingContext | null;

    if (!gl) {
      throw new Error('WebGL2 context creation returned null');
    }

    const colorManaged = gl as WebGL2RenderingContext & {
      drawingBufferColorSpace?: string;
      unpackColorSpace?: string;
    };
    if ('drawingBufferColorSpace' in colorManaged) {
      colorManaged.drawingBufferColorSpace = GL_COLOR_PIPELINE.framebuffer;
    }
    if ('unpackColorSpace' in colorManaged) {
      colorManaged.unpackColorSpace = GL_COLOR_PIPELINE.texture;
    }
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

    const quadBuf = gl.createBuffer();
    if (!quadBuf) throw new Error('WebGL2 createBuffer failed');
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([
        -1, -1, 0, 0,
         1, -1, 1, 0,
        -1,  1, 0, 1,
         1,  1, 1, 1,
      ]),
      gl.STATIC_DRAW,
    );

    const projBuf = gl.createBuffer();
    if (!projBuf) {
      gl.deleteBuffer(quadBuf);
      throw new Error('WebGL2 createBuffer (proj) failed');
    }

    this.canvas = targetCanvas;
    this.gl = gl;
    this.quadBuf = quadBuf;
    this.projBuf = projBuf;
    this.pool = new TexturePool(gl);
    this.floatLinear = Boolean(gl.getExtension('OES_texture_float_linear'));

    if ('addEventListener' in targetCanvas && typeof targetCanvas.addEventListener === 'function') {
      this.onContextLostBound = (ev: Event) => {
        if ('preventDefault' in ev && typeof ev.preventDefault === 'function') {
          ev.preventDefault();
        }
        this.contextLost = true;
      };
      targetCanvas.addEventListener('webglcontextlost', this.onContextLostBound);
    }

    try {
      await loadBundledCubeLuts();
    } catch (err) {
      this.dispose();
      throw err;
    }
    if (this.disposed) {
      throw new Error('WebGL2Compositor disposed during initialization');
    }

    return {
      backend: 'webgl2',
      frameMs: Math.max(0, performance.now() - startMs),
      layerCount: 0,
    };
  }

  private assertReady(): { gl: WebGL2RenderingContext; pool: TexturePool } {
    if (this.disposed) throw new Error('WebGL2Compositor disposed');
    if (!this.gl || !this.pool) throw new Error('WebGL2Compositor not initialized');
    if (this.contextLost || this.gl.isContextLost()) {
      this.contextLost = true;
      throw new Error('WebGL2 context lost');
    }
    return { gl: this.gl, pool: this.pool };
  }

  private getProgram(frag: string, projective = false): WebGLProgram {
    const { gl } = this.assertReady();
    const key = `${projective ? 'proj' : 'quad'}:${frag}`;
    const cachedErr = this.failedPrograms.get(key);
    if (cachedErr) throw cachedErr;
    let prog = this.programs.get(key);
    if (!prog) {
      const is300 = /^\s*#version\s+300\s+es/.test(frag);
      const vs = projective
        ? VERTEX_300_PROJECTIVE
        : is300
          ? VERTEX_300
          : VERTEX_100;
      try {
        prog = linkProgram(gl, vs, frag);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (this.failedPrograms.size >= MAX_FAILED_PROGRAMS) {
          const oldestKey = this.failedPrograms.keys().next().value;
          if (oldestKey !== undefined) this.failedPrograms.delete(oldestKey);
        }
        this.failedPrograms.set(key, error);
        throw error;
      }
      this.programs.set(key, prog);
    }
    return prog;
  }

  private bindFullscreenQuad(prog: WebGLProgram): void {
    const { gl } = this.assertReady();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    const aPos = gl.getAttribLocation(prog, 'a_position');
    if (aPos >= 0) {
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
    }
    const aTex = gl.getAttribLocation(prog, 'a_texCoord');
    if (aTex >= 0) {
      gl.enableVertexAttribArray(aTex);
      gl.vertexAttribPointer(aTex, 2, gl.FLOAT, false, 16, 8);
    }
  }

  private bindProjectiveQuad(prog: WebGLProgram, width: number, height: number): void {
    const { gl } = this.assertReady();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.projBuf);
    if (this.projBufW !== width || this.projBufH !== height) {
      // Top-down pixel corners mapped to GL FBO UV (v=1 at top, v=0 at bottom)
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([
          0, 0, 0, 1,
          width, 0, 1, 1,
          0, height, 0, 0,
          width, height, 1, 0,
        ]),
        gl.DYNAMIC_DRAW,
      );
      this.projBufW = width;
      this.projBufH = height;
    }
    const aPos = gl.getAttribLocation(prog, 'a_posPx');
    if (aPos >= 0) {
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
    }
    const aTex = gl.getAttribLocation(prog, 'a_texCoord');
    if (aTex >= 0) {
      gl.enableVertexAttribArray(aTex);
      gl.vertexAttribPointer(aTex, 2, gl.FLOAT, false, 16, 8);
    }
  }

  private getUniformLoc(prog: WebGLProgram, name: string): WebGLUniformLocation | null {
    let map = this.uniformLocCache.get(prog);
    if (!map) {
      map = new Map<string, WebGLUniformLocation | null>();
      this.uniformLocCache.set(prog, map);
    }
    if (map.has(name)) {
      return map.get(name)!;
    }
    const loc = this.gl!.getUniformLocation(prog, name);
    map.set(name, loc);
    return loc;
  }

  private setUniform(prog: WebGLProgram, name: string, val: UniformValue): void {
    const gl = this.gl!;
    const loc = this.getUniformLoc(prog, name);
    if (!loc) return;
    if (typeof val === 'number') {
      gl.uniform1f(loc, val);
    } else if (val.length === 2) {
      gl.uniform2f(loc, val[0]!, val[1]!);
    } else if (val.length === 3) {
      gl.uniform3f(loc, val[0]!, val[1]!, val[2]!);
    } else if (val.length === 4) {
      gl.uniform4f(loc, val[0]!, val[1]!, val[2]!, val[3]!);
    }
  }

  private setIntUniform(prog: WebGLProgram, name: string, val: number): void {
    const gl = this.gl!;
    const loc = this.getUniformLoc(prog, name);
    if (loc) gl.uniform1i(loc, val);
  }

  private uploadSurface(surface: RgbaSurface, cacheable = false): AcquiredSurfaceTexture {
    const { gl, pool } = this.assertReady();
    const w = Math.max(1, surface.width);
    const h = Math.max(1, surface.height);
    const premul = Boolean(surface.premultiplied);
    const gpuSrc = surface.gpuSource as TexImageSource | undefined;

    if (cacheable) {
      const dataRef = gpuSrc ?? surface.data;
      const cacheObj = (gpuSrc as object | undefined) ?? surface.data;
      const hit = this.uploadedSurfaceCache.get(cacheObj);
      if (
        hit &&
        hit.width === w &&
        hit.height === h &&
        hit.premultiplied === premul &&
        hit.dataRef === dataRef
      ) {
        this.uploadedSurfaceCache.delete(cacheObj);
        this.uploadedSurfaceCache.set(cacheObj, hit);
        return { tex: hit.tex, release: () => {} };
      }
      if (hit) {
        this.uploadedSurfaceCache.delete(cacheObj);
        gl.deleteTexture(hit.tex);
      }
      const tex = gl.createTexture();
      if (!tex) throw new Error('WebGL2 createTexture (cached surface) failed');
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      if (gpuSrc) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, gpuSrc);
      } else {
        const raw = surface.data;
        const bytes =
          raw instanceof Uint8Array
            ? raw
            : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      }
      this.uploadedSurfaceCache.set(cacheObj, {
        tex,
        width: w,
        height: h,
        premultiplied: premul,
        dataRef,
      });
      while (this.uploadedSurfaceCache.size > MAX_UPLOADED_SURFACE_CACHE) {
        const oldestKey = this.uploadedSurfaceCache.keys().next().value;
        if (!oldestKey) break;
        const oldest = this.uploadedSurfaceCache.get(oldestKey);
        this.uploadedSurfaceCache.delete(oldestKey);
        if (oldest) gl.deleteTexture(oldest.tex);
      }
      return { tex, release: () => {} };
    }

    const srcVideoW =
      gpuSrc && 'videoWidth' in gpuSrc && typeof gpuSrc.videoWidth === 'number' && gpuSrc.videoWidth > 0
        ? Math.round(gpuSrc.videoWidth)
        : 0;
    const srcVideoH =
      gpuSrc && 'videoHeight' in gpuSrc && typeof gpuSrc.videoHeight === 'number' && gpuSrc.videoHeight > 0
        ? Math.round(gpuSrc.videoHeight)
        : 0;
    const srcW =
      srcVideoW > 0
        ? srcVideoW
        : gpuSrc && 'width' in gpuSrc && typeof gpuSrc.width === 'number' && gpuSrc.width > 0
          ? Math.round(gpuSrc.width)
          : w;
    const srcH =
      srcVideoH > 0
        ? srcVideoH
        : gpuSrc && 'height' in gpuSrc && typeof gpuSrc.height === 'number' && gpuSrc.height > 0
          ? Math.round(gpuSrc.height)
          : h;
    const entry = pool.acquireTexture(srcW, srcH);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, entry.tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    if (gpuSrc) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, gpuSrc);
    } else {
      const raw = surface.data;
      const bytes =
        raw instanceof Uint8Array
          ? raw
          : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    }
    return {
      tex: entry.tex,
      release: () => pool.releaseTexture(entry),
    };
  }

  private acquireNv12Textures(width: number, height: number): PooledNv12Textures {
    const { gl } = this.assertReady();
    const w = Math.max(2, width & ~1);
    const h = Math.max(2, height & ~1);
    const key = `${w}x${h}`;
    const list = this.freeNv12Textures.get(key);
    const reused = list?.pop();
    if (reused) {
      this.pooledNv12Count -= 1;
      if (list && list.length === 0) this.freeNv12Textures.delete(key);
      this.inUseNv12Textures.add(reused);
      return reused;
    }

    const uvW = Math.max(1, Math.floor(w / 2));
    const uvH = Math.max(1, Math.floor(h / 2));
    const yTex = gl.createTexture();
    const uvTex = gl.createTexture();
    if (!yTex || !uvTex) {
      if (yTex) gl.deleteTexture(yTex);
      if (uvTex) gl.deleteTexture(uvTex);
      throw new Error('WebGL2 createTexture (NV12) failed');
    }

    gl.bindTexture(gl.TEXTURE_2D, yTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, null);

    gl.bindTexture(gl.TEXTURE_2D, uvTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, uvW, uvH, 0, gl.RG, gl.UNSIGNED_BYTE, null);

    gl.bindTexture(gl.TEXTURE_2D, null);

    const entry: PooledNv12Textures = { width: w, height: h, yTex, uvTex };
    this.inUseNv12Textures.add(entry);
    return entry;
  }

  private releaseNv12Textures(entry: PooledNv12Textures): void {
    if (!this.inUseNv12Textures.delete(entry)) return;
    const gl = this.gl;
    if (this.disposed || !gl || this.pooledNv12Count >= MAX_POOLED_NV12_TEXTURES) {
      if (gl) {
        gl.deleteTexture(entry.yTex);
        gl.deleteTexture(entry.uvTex);
      }
      return;
    }
    const key = `${entry.width}x${entry.height}`;
    let list = this.freeNv12Textures.get(key);
    if (!list) {
      list = [];
      this.freeNv12Textures.set(key, list);
    }
    list.push(entry);
    this.pooledNv12Count += 1;
  }

  private uploadNv12Surface(surface: Nv12Surface): AcquiredNv12Textures {
    const { gl } = this.assertReady();
    const w = Math.max(2, surface.width & ~1);
    const h = Math.max(2, surface.height & ~1);
    const uvW = Math.max(1, Math.floor(w / 2));
    const uvH = Math.max(1, Math.floor(h / 2));
    const yLen = w * h;
    const uvLen = uvW * uvH * 2;
    const entry = this.acquireNv12Textures(w, h);
    const yView = surface.data.subarray(0, yLen);
    const uvView = surface.data.subarray(yLen, yLen + uvLen);

    try {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, entry.yTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.UNSIGNED_BYTE, yView);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, entry.uvTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, uvW, uvH, gl.RG, gl.UNSIGNED_BYTE, uvView);
    } catch (err) {
      this.releaseNv12Textures(entry);
      throw err;
    } finally {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    }

    return {
      yTex: entry.yTex,
      uvTex: entry.uvTex,
      release: () => this.releaseNv12Textures(entry),
    };
  }

  private uploadLut3d(size: number, data: Float32Array): WebGLTexture {
    const gl = this.gl!;
    const tex = gl.createTexture();
    if (!tex) throw new Error('WebGL2 createTexture (3D LUT) failed');
    gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (this.floatLinear) {
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, size, size, size, 0, gl.RGB, gl.FLOAT, data);
    } else {
      const u8 = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i += 1) {
        const v = data[i]!;
        u8[i] = v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
      }
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, size, size, size, 0, gl.RGB, gl.UNSIGNED_BYTE, u8);
    }
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_3D, null);
    return tex;
  }

  private getLutTexture(lut?: CubeLut): WebGLTexture {
    if (!lut) {
      if (!this.dummyLut) {
        this.dummyLut = this.uploadLut3d(2, new Float32Array(2 * 2 * 2 * 3));
      }
      return this.dummyLut;
    }
    let tex = this.lutTextures.get(lut.data);
    if (tex) {
      this.lutTextures.delete(lut.data);
      this.lutTextures.set(lut.data, tex);
      return tex;
    }
    const gl = this.gl!;
    while (this.lutTextures.size >= MAX_LUT_TEXTURES) {
      const oldest = this.lutTextures.entries().next().value as
        | [Float32Array, WebGLTexture]
        | undefined;
      if (!oldest) break;
      this.lutTextures.delete(oldest[0]);
      gl.deleteTexture(oldest[1]);
    }
    tex = this.uploadLut3d(lut.size, lut.data);
    this.lutTextures.set(lut.data, tex);
    return tex;
  }

  private bindLutIfUsed(prog: WebGLProgram, unit: number, lut?: CubeLut): number {
    const gl = this.gl!;
    const loc = this.getUniformLoc(prog, 'u_lut');
    if (!loc) return unit;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_3D, this.getLutTexture(lut));
    gl.uniform1i(loc, unit);
    return unit + 1;
  }

  private drawFullscreenPass(
    target: PooledTarget | null,
    frag: string,
    width: number,
    height: number,
    setupUniforms: (prog: WebGLProgram) => void,
    clearColor: [number, number, number, number] | null = [0, 0, 0, 0],
  ): void {
    const gl = this.gl!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fb : null);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    const prog = this.getProgram(frag, false);
    gl.useProgram(prog);
    this.bindFullscreenQuad(prog);
    setupUniforms(prog);
    if (clearColor) {
      gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private runSeparableBlur(
    inputTex: WebGLTexture,
    width: number,
    height: number,
    radius: number,
  ): PooledTarget {
    const { pool } = this.assertReady();
    const gl = this.gl!;
    const scale = radius >= 16 ? 0.25 : radius >= 8 ? 0.5 : 1;
    const bw = scale < 1 ? Math.max(1, Math.round(width * scale)) : width;
    const bh = scale < 1 ? Math.max(1, Math.round(height * scale)) : height;
    const scaledRadius = radius * scale;
    const passH = pool.acquireTarget(bw, bh);
    this.drawFullscreenPass(passH, SEPARABLE_BLUR_FRAG, bw, bh, (prog) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, inputTex);
      this.setIntUniform(prog, 'u_input', 0);
      this.setUniform(prog, 'u_direction', [1, 0]);
      this.setUniform(prog, 'u_resolution', [bw, bh]);
      this.setUniform(prog, 'u_radius', scaledRadius);
    });
    const passV = pool.acquireTarget(bw, bh);
    this.drawFullscreenPass(passV, SEPARABLE_BLUR_FRAG, bw, bh, (prog) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, passH.tex);
      this.setIntUniform(prog, 'u_input', 0);
      this.setUniform(prog, 'u_direction', [0, 1]);
      this.setUniform(prog, 'u_resolution', [bw, bh]);
      this.setUniform(prog, 'u_radius', scaledRadius);
    });
    pool.releaseTarget(passH);
    if (scale < 1) {
      const upsampled = pool.acquireTarget(width, height);
      this.drawFullscreenPass(upsampled, PASSTHROUGH_FRAG, width, height, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, passV.tex);
        this.setIntUniform(prog, 'u_input', 0);
      });
      pool.releaseTarget(passV);
      return upsampled;
    }
    return passV;
  }

  private async resolveLayerSurface(
    layer: PlannedLayer,
    width: number,
    height: number,
    fps: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<ResolvedLayerSurface> {
    if (
      (layer.kind === 'video' || layer.kind === 'gif' || layer.kind === 'image') &&
      layer.src
    ) {
      try {
        const surface = videoPool.getFrameSurface
          ? await videoPool.getFrameSurface(
              layer.sourceAssetId ?? layer.itemId,
              layer.src,
              layer.sourceFrame ?? 0,
              fps,
              'nv12',
            )
          : await videoPool.getFrame(
              layer.sourceAssetId ?? layer.itemId,
              layer.src,
              layer.sourceFrame ?? 0,
              fps,
            );
        return {
          surface,
          cacheable: layer.kind === 'image' && !isNv12Surface(surface),
        };
      } catch (err) {
        if (isAbortError(err)) throw err;
        const surface = await textures.getLayerSurface(layer, width, height);
        return {
          surface,
          cacheable: !surface.volatile,
        };
      }
    }
    const surface = await textures.getLayerSurface(layer, width, height);
    return {
      surface,
      cacheable: !surface.volatile,
    };
  }

  private async runFxChain(
    passes: readonly FxPass[],
    initialTarget: PooledTarget,
    width: number,
    height: number,
  ): Promise<PooledTarget> {
    if (passes.length === 0) return initialTarget;
    const { gl, pool } = this.assertReady();
    const intermediates: PooledTarget[] = [];

    try {
      for (let i = 0; i < passes.length; i += 1) {
        const pass = passes[i]!;
        const scale = pass.scale && pass.scale > 0 && pass.scale < 1 ? pass.scale : 1;
        const passW = scale < 1 ? Math.max(1, Math.round(width * scale)) : width;
        const passH = scale < 1 ? Math.max(1, Math.round(height * scale)) : height;
        const outTarget = pool.acquireTarget(passW, passH);
        intermediates.push(outTarget);

        const inputFrom = pass.inputFrom ?? i - 1;
        const inputTex = i === 0 ? initialTarget.tex : intermediates[inputFrom]?.tex;
        if (!inputTex) throw new Error(`Invalid FX inputFrom=${inputFrom} at pass ${i}`);

        this.drawFullscreenPass(outTarget, pass.frag, passW, passH, (prog) => {
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, inputTex);
          this.setIntUniform(prog, 'u_input', 0);

          let unit = 1;
          for (const [name, passIndex] of Object.entries(pass.samplers ?? {})) {
            const sTex = intermediates[passIndex]?.tex;
            if (!sTex || passIndex >= i) {
              throw new Error(`Invalid FX sampler ${name}=${passIndex} at pass ${i}`);
            }
            gl.activeTexture(gl.TEXTURE0 + unit);
            gl.bindTexture(gl.TEXTURE_2D, sTex);
            this.setIntUniform(prog, name, unit);
            unit += 1;
          }
          this.bindLutIfUsed(prog, unit, pass.lut3d);
          this.setUniform(prog, 'u_width', passW);
          this.setUniform(prog, 'u_height', passH);
          this.setUniform(prog, 'u_canvas_width', width);
          this.setUniform(prog, 'u_canvas_height', height);
          this.setUniform(prog, 'u_resolution', [passW, passH]);
          this.setUniform(prog, 'u_aspect', passW / Math.max(1, passH));
          for (const [k, v] of Object.entries(pass.uniforms ?? {})) {
            this.setUniform(prog, k, v);
          }
        });
      }
      const result = intermediates.pop()!;
      pool.releaseTarget(initialTarget);
      return result;
    } finally {
      for (const temp of intermediates) {
        pool.releaseTarget(temp);
      }
    }
  }

  private recordFrameAssist(key: string, err: unknown, incrementFailures: boolean): void {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 120);
    if (incrementFailures) {
      const prev = this.assistState.get(key);
      const failures = (prev?.failures ?? 0) + 1;
      const stickyUntil = failures >= 3 ? Infinity : this.frameSeq + 300;
      if (prev) {
        this.assistState.delete(key);
      }
      this.assistState.set(key, { failures, stickyUntil, reason: msg });
      if (this.assistState.size > MAX_ASSIST_STATE) {
        for (const [k, entry] of this.assistState) {
          if (this.frameSeq >= entry.stickyUntil) {
            this.assistState.delete(k);
          }
        }
        while (this.assistState.size > MAX_ASSIST_STATE) {
          const oldestKey = this.assistState.keys().next().value;
          if (oldestKey === undefined) break;
          this.assistState.delete(oldestKey);
        }
      }
    }
    this.frameAssistCount += 1;
    if (this.frameAssistReasons.length < 3 && !this.frameAssistReasons.includes(msg)) {
      this.frameAssistReasons.push(msg);
    }
  }

  private setFitPlaceUniforms(
    prog: WebGLProgram,
    surface: RgbaSurface,
    dstWidth: number,
    dstHeight: number,
    cover: boolean,
    overscan: number,
  ): void {
    const fullW = surface.fullWidth ?? surface.width;
    const fullH = surface.fullHeight ?? surface.height;
    this.setIntUniform(prog, 'u_input', 0);
    this.setUniform(prog, 'u_srcSize', [fullW, fullH]);
    this.setUniform(prog, 'u_dstSize', [dstWidth, dstHeight]);
    this.setIntUniform(prog, 'u_cover', cover ? 1 : 0);
    this.setUniform(prog, 'u_overscan', overscan);
    this.setUniform(prog, 'u_straightAlpha', surface.premultiplied ? 0 : 1);
    this.setUniform(prog, 'u_subRectPx', [
      surface.offsetX ?? 0,
      surface.offsetY ?? 0,
      surface.width,
      surface.height,
    ]);
    const motion = surface.motion;
    this.setUniform(prog, 'u_motionPivot', [motion?.pivotX ?? 0, motion?.pivotY ?? 0]);
    this.setUniform(prog, 'u_motionTranslate', [
      motion?.translateX ?? 0,
      motion?.translateY ?? 0,
    ]);
    this.setUniform(prog, 'u_motionScale', motion?.scale ?? 1);
    this.setUniform(prog, 'u_motionOpacity', motion?.opacity ?? 1);
  }

  private uploadCpuContentToTarget(
    surface: RgbaSurface,
    width: number,
    height: number,
  ): PooledTarget {
    const { gl, pool } = this.assertReady();
    const texEntry = this.uploadSurface(surface, false);
    const target = pool.acquireTarget(width, height);
    try {
      this.drawFullscreenPass(target, FIT_PLACE_FRAG, width, height, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texEntry.tex);
        this.setFitPlaceUniforms(prog, surface, width, height, false, 1);
      });
      return target;
    } catch (err) {
      pool.releaseTarget(target);
      throw err;
    } finally {
      texEntry.release();
    }
  }

  private async renderLayerToTarget(
    layer: PlannedLayer,
    width: number,
    height: number,
    fps: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
    sharedPrefetch?: PlanPrefetchBundle,
  ): Promise<PooledTarget> {
    if (this.simulatedLayerFailureKinds.has(layer.kind)) {
      throw new Error(`simulated GPU layer failure (${layer.kind})`);
    }
    const { gl, pool } = this.assertReady();
    let currentTarget: PooledTarget;
    const seqChildPlan =
      layer.kind === 'sequence'
        ? (layer.props?.sequenceChildPlan as FramePlan | undefined)
        : undefined;

    if (seqChildPlan) {
      const seqTarget = pool.acquireTarget(width, height);
      currentTarget = await this.renderPlanOntoTarget(
        seqChildPlan,
        seqTarget,
        width,
        height,
        textures,
        videoPool,
        0,
        sharedPrefetch,
      );
    } else {
      const resolved =
        sharedPrefetch?.surfaces.get(layer) ??
        (await this.resolveLayerSurface(layer, width, height, fps, textures, videoPool));
      const surface = resolved.surface;
      const fit: AspectFit =
        layer.props?.fit === 'cover' ? 'cover' : 'contain';

      let nv12Tex: AcquiredNv12Textures | null = null;
      let rgbaTex: AcquiredSurfaceTexture | null = null;
      let drawPlace: (target: PooledTarget, cover: boolean, overscan: number) => void;

      if (isNv12Surface(surface)) {
        const uploaded = this.uploadNv12Surface(surface);
        nv12Tex = uploaded;
        const colorSpaceCode =
          surface.colorSpace === 'bt709' ? 0 : surface.colorSpace === 'bt2020' ? 2 : 1;
        const colorRangeCode = surface.colorRange === 'pc' ? 1 : 0;
        drawPlace = (target, cover, overscan) => {
          this.drawFullscreenPass(target, NV12_FIT_PLACE_FRAG, width, height, (prog) => {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, uploaded.yTex);
            this.setIntUniform(prog, 'u_yTex', 0);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, uploaded.uvTex);
            this.setIntUniform(prog, 'u_uvTex', 1);
            this.setUniform(prog, 'u_srcSize', [surface.width, surface.height]);
            this.setUniform(prog, 'u_dstSize', [width, height]);
            this.setIntUniform(prog, 'u_cover', cover ? 1 : 0);
            this.setUniform(prog, 'u_overscan', overscan);
            this.setIntUniform(prog, 'u_colorSpace', colorSpaceCode);
            this.setIntUniform(prog, 'u_colorRange', colorRangeCode);
          });
        };
      } else {
        const uploaded = this.uploadSurface(surface, resolved.cacheable);
        rgbaTex = uploaded;
        drawPlace = (target, cover, overscan) => {
          this.drawFullscreenPass(target, FIT_PLACE_FRAG, width, height, (prog) => {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, uploaded.tex);
            this.setFitPlaceUniforms(prog, surface, width, height, cover, overscan);
          });
        };
      }

      try {
        if (layer.backgroundFill) {
          const bgApp = computeBackgroundFillParams(width, height, layer.backgroundFill.strength);
          const bgCover = pool.acquireTarget(width, height);
          drawPlace(bgCover, true, bgApp.overscanScale);
          const bgBlurred = this.runSeparableBlur(
            bgCover.tex,
            width,
            height,
            bgApp.blurPx + layer.filters.blur,
          );
          pool.releaseTarget(bgCover);

          const bgStyled = pool.acquireTarget(width, height);
          this.drawFullscreenPass(bgStyled, LAYER_FILTERS_STYLING_FRAG, width, height, (prog) => {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, bgBlurred.tex);
            this.setIntUniform(prog, 'u_input', 0);
            this.setUniform(prog, 'u_resolution', [width, height]);
            this.setUniform(prog, 'u_brightness', layer.filters.brightness * bgApp.brightness);
            this.setUniform(prog, 'u_contrast', layer.filters.contrast);
            this.setUniform(prog, 'u_saturate', layer.filters.saturate * bgApp.saturate);
            this.setUniform(prog, 'u_crop', [0, 0, 0, 0]);
            this.setUniform(prog, 'u_borderRadius', 0);
            this.setUniform(prog, 'u_singleSideFade', 0);
            this.setIntUniform(prog, 'u_fadeSide', 0);
            this.setUniform(prog, 'u_edgeFade', 0);
            this.setIntUniform(prog, 'u_archivalCard', 0);
            this.setUniform(prog, 'u_archivalTiltRad', 0);
            this.setUniform(prog, 'u_archivalBw', 0);
            this.setIntUniform(prog, 'u_archivalBorder', 0);
          });
          pool.releaseTarget(bgBlurred);

          const fgPlaced = pool.acquireTarget(width, height);
          drawPlace(fgPlaced, false, 1);

          // Composite contain foreground over blurred cover background
          gl.bindFramebuffer(gl.FRAMEBUFFER, bgStyled.fb);
          gl.viewport(0, 0, width, height);
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          const passProg = this.getProgram(PASSTHROUGH_FRAG, false);
          gl.useProgram(passProg);
          this.bindFullscreenQuad(passProg);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, fgPlaced.tex);
          this.setIntUniform(passProg, 'u_input', 0);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          gl.disable(gl.BLEND);
          pool.releaseTarget(fgPlaced);
          currentTarget = bgStyled;
        } else {
          currentTarget = pool.acquireTarget(width, height);
          drawPlace(currentTarget, fit === 'cover', 1);
        }
      } finally {
        nv12Tex?.release();
        rgbaTex?.release();
      }
    }

    // Per-clip FX + LUT chain
    const customShaders = layer.props?.customShaders as
      | Record<string, SerializableFxDef>
      | undefined;
    if (layer.effects.length > 0) {
      for (const fx of layer.effects) {
        const def = resolveFxDef(fx.assetId, customShaders);
        if (def?.cube) await ensureCube(def.cube);
      }
      const fxTime = layer.quantizedLocalFrame / Math.max(1, fps);
      const passes = buildFxPasses(layer.effects, fxTime, customShaders);
      if (passes.length > 0) {
        currentTarget = await this.runFxChain(passes, currentTarget, width, height);
      }
    }

    // Separable blur from filters.blur (+ motion blur)
    if (layer.filters.blur > 0.25 && !layer.backgroundFill) {
      const blurred = this.runSeparableBlur(currentTarget.tex, width, height, layer.filters.blur);
      pool.releaseTarget(currentTarget);
      currentTarget = blurred;
    }

    // Filters + FlexCrop + borderRadius + imageStyling
    const im = layer.imageStyling;
    const crop = layer.transform.crop;
    const hasCrop = Boolean(
      crop && ((crop.left ?? 0) > 0 || (crop.top ?? 0) > 0 || (crop.right ?? 0) > 0 || (crop.bottom ?? 0) > 0),
    );
    const hasFilterPass =
      Math.abs(layer.filters.brightness - 1) > 1e-4 ||
      Math.abs(layer.filters.contrast - 1) > 1e-4 ||
      Math.abs(layer.filters.saturate - 1) > 1e-4 ||
      hasCrop ||
      layer.transform.borderRadius > 0.25 ||
      Boolean(
        im &&
          (im.singleSideFade > 0 ||
            im.bottomFade > 0 ||
            im.edgeFade > 0 ||
            im.archivalCard),
      );

    if (hasFilterPass) {
      const next = pool.acquireTarget(width, height);
      const sideFade = im ? (im.singleSideFade > 0 ? im.singleSideFade : im.bottomFade) : 0;
      const fadeSideIdx =
        im?.fadeSide === 'top' ? 1 : im?.fadeSide === 'left' ? 2 : im?.fadeSide === 'right' ? 3 : 0;
      const borderIdx =
        im?.archivalBorder === 'thin-paper' ? 1 : im?.archivalBorder === 'dark-line' ? 2 : 0;
      this.drawFullscreenPass(next, LAYER_FILTERS_STYLING_FRAG, width, height, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, currentTarget.tex);
        this.setIntUniform(prog, 'u_input', 0);
        this.setUniform(prog, 'u_resolution', [width, height]);
        this.setUniform(prog, 'u_brightness', layer.backgroundFill ? 1 : layer.filters.brightness);
        this.setUniform(prog, 'u_contrast', layer.filters.contrast);
        this.setUniform(prog, 'u_saturate', layer.backgroundFill ? 1 : layer.filters.saturate);
        this.setUniform(prog, 'u_crop', [
          crop?.left ?? 0,
          crop?.top ?? 0,
          crop?.right ?? 0,
          crop?.bottom ?? 0,
        ]);
        this.setUniform(prog, 'u_borderRadius', layer.transform.borderRadius);
        this.setUniform(prog, 'u_singleSideFade', sideFade);
        this.setIntUniform(prog, 'u_fadeSide', fadeSideIdx);
        this.setUniform(prog, 'u_edgeFade', im?.edgeFade ?? 0);
        this.setIntUniform(prog, 'u_archivalCard', im?.archivalCard ? 1 : 0);
        this.setUniform(prog, 'u_archivalTiltRad', ((im?.archivalTilt ?? 0) * Math.PI) / 180);
        this.setUniform(prog, 'u_archivalBw', im?.archivalBw ?? 0);
        this.setIntUniform(prog, 'u_archivalBorder', borderIdx);
      });
      pool.releaseTarget(currentTarget);
      currentTarget = next;
    }

    // ClipMask (5 mask types)
    if (layer.mask) {
      const mask = layer.mask;
      let maskTexEntry: AcquiredSurfaceTexture | null = null;
      if (mask.type === 'image') {
        const maskSurf = sharedPrefetch?.masks.has(layer)
          ? (sharedPrefetch.masks.get(layer) ?? null)
          : await resolveImageMaskSurface(mask, layer, width, height, textures, videoPool);
        maskTexEntry = this.uploadSurface(maskSurf ?? EMPTY_MASK_SURFACE, true);
      }
      try {
        const next = pool.acquireTarget(width, height);
        const maskTypeIdx =
          mask.type === 'rectangle'
            ? 0
            : mask.type === 'ellipse'
              ? 1
              : mask.type === 'circle'
                ? 2
                : mask.type === 'polygon'
                  ? 3
                  : 4;
        this.drawFullscreenPass(next, LAYER_MASK_FRAG, width, height, (prog) => {
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, currentTarget.tex);
          this.setIntUniform(prog, 'u_input', 0);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, maskTexEntry ? maskTexEntry.tex : currentTarget.tex);
          this.setIntUniform(prog, 'u_maskTex', 1);
          this.setUniform(prog, 'u_resolution', [width, height]);
          this.setIntUniform(prog, 'u_maskType', maskTypeIdx);
          this.setUniform(prog, 'u_box', [mask.x, mask.y, mask.width, mask.height]);
          this.setUniform(prog, 'u_featherPx', mask.featherPx);
          this.setUniform(prog, 'u_cornerRadiusPx', mask.cornerRadiusPx);
          this.setIntUniform(prog, 'u_invert', mask.invert ? 1 : 0);
          this.setIntUniform(prog, 'u_maskChannel', mask.maskChannel === 'alpha' ? 1 : 0);
          const pts = mask.points ?? [];
          this.setIntUniform(prog, 'u_polyCount', Math.min(16, pts.length));
          for (let pi = 0; pi < Math.min(16, pts.length); pi += 1) {
            this.setUniform(prog, `u_polyPts[${pi}]`, [pts[pi]![0], pts[pi]![1]]);
          }
        });
        pool.releaseTarget(currentTarget);
        currentTarget = next;
      } finally {
        if (maskTexEntry) maskTexEntry.release();
      }
    }

    // LayerStyling (outline + drop shadow, or legacy imageStyling.dropShadow)
    const effectiveStyling = buildImageStylingFallbackDropShadow(layer);
    if (effectiveStyling && (effectiveStyling.shadow.enabled || effectiveStyling.outline.enabled)) {
      const next = pool.acquireTarget(width, height);
      const sCol = parseCssColorRgba(effectiveStyling.shadow.color, effectiveStyling.shadow.opacity);
      const oCol = parseCssColorRgba(effectiveStyling.outline.color, effectiveStyling.outline.opacity);
      this.drawFullscreenPass(next, LAYER_OUTLINE_SHADOW_FRAG, width, height, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, currentTarget.tex);
        this.setIntUniform(prog, 'u_input', 0);
        this.setUniform(prog, 'u_resolution', [width, height]);
        this.setIntUniform(prog, 'u_outlineEnabled', effectiveStyling.outline.enabled ? 1 : 0);
        this.setIntUniform(
          prog,
          'u_outlineTorn',
          effectiveStyling.outline.style === 'torn-paper' ? 1 : 0,
        );
        this.setUniform(prog, 'u_outlineWidth', effectiveStyling.outline.width);
        this.setUniform(prog, 'u_outlineColor', oCol);
        this.setIntUniform(prog, 'u_shadowEnabled', effectiveStyling.shadow.enabled ? 1 : 0);
        this.setUniform(prog, 'u_shadowOffset', [
          effectiveStyling.shadow.offsetX,
          effectiveStyling.shadow.offsetY,
        ]);
        this.setUniform(prog, 'u_shadowBlur', effectiveStyling.shadow.blur);
        this.setUniform(prog, 'u_shadowColor', sCol);
      });
      pool.releaseTarget(currentTarget);
      currentTarget = next;
    }

    return currentTarget;
  }

  private compositeLayerTargetOntoMaster(
    layerTarget: PooledTarget,
    layer: PlannedLayer,
    width: number,
    height: number,
  ): void {
    const { gl, pool } = this.assertReady();
    const opacity = Math.max(0, Math.min(1, layer.transform.opacity));
    if (opacity <= 0.0001) return;

    const pixelMat = buildLayerPixelMatrix(layer, width, height);
    const identity = isIdentityPixelMatrix(pixelMat);
    const blendMode = layer.transform.blendMode ?? 'normal';

    if (blendMode === 'normal') {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.masterTarget!.fb);
      gl.viewport(0, 0, width, height);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const prog = this.getProgram(SOURCE_OPACITY_FRAG, !identity);
      gl.useProgram(prog);
      if (identity) {
        this.bindFullscreenQuad(prog);
      } else {
        this.bindProjectiveQuad(prog, width, height);
        const mvp = pixelMatrixToClipMvp(pixelMat, width, height);
        const locMvp = this.getUniformLoc(prog, 'u_mvp');
        if (locMvp) gl.uniformMatrix4fv(locMvp, false, mvp);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, layerTarget.tex);
      this.setIntUniform(prog, 'u_input', 0);
      this.setUniform(prog, 'u_opacity', opacity);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disable(gl.BLEND);
      return;
    }

    // Non-normal blend mode: warp & apply opacity into scratch target if needed, then blend with master
    let srcTarget = layerTarget;
    let ownsSrcTarget = false;
    if (!identity || opacity < 0.9999) {
      srcTarget = pool.acquireTarget(width, height);
      ownsSrcTarget = true;
      gl.bindFramebuffer(gl.FRAMEBUFFER, srcTarget.fb);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const prog = this.getProgram(SOURCE_OPACITY_FRAG, !identity);
      gl.useProgram(prog);
      if (identity) {
        this.bindFullscreenQuad(prog);
      } else {
        this.bindProjectiveQuad(prog, width, height);
        const mvp = pixelMatrixToClipMvp(pixelMat, width, height);
        const locMvp = this.getUniformLoc(prog, 'u_mvp');
        if (locMvp) gl.uniformMatrix4fv(locMvp, false, mvp);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, layerTarget.tex);
      this.setIntUniform(prog, 'u_input', 0);
      this.setUniform(prog, 'u_opacity', opacity);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    const blended = pool.acquireTarget(width, height);
    this.drawFullscreenPass(blended, BLEND_COMPOSITE_FRAG, width, height, (prog) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.masterTarget!.tex);
      this.setIntUniform(prog, 'u_dst', 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, srcTarget.tex);
      this.setIntUniform(prog, 'u_src', 1);
      this.setIntUniform(prog, 'u_mode', BLEND_MODE_INDEX[blendMode] ?? 0);
    });

    if (ownsSrcTarget) pool.releaseTarget(srcTarget);
    pool.releaseTarget(this.masterTarget!);
    this.masterTarget = blended;
  }

  private async renderTransitionToTarget(
    tr: PlannedTransition,
    width: number,
    height: number,
    fps: number,
    frame: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
    sharedPrefetch?: PlanPrefetchBundle,
  ): Promise<PooledTarget> {
    const { gl, pool } = this.assertReady();
    const outRaw = await this.renderLayerToTarget(
      tr.outgoingLayer,
      width,
      height,
      fps,
      textures,
      videoPool,
      sharedPrefetch,
    );
    const inRaw = await this.renderLayerToTarget(
      tr.incomingLayer,
      width,
      height,
      fps,
      textures,
      videoPool,
      sharedPrefetch,
    );

    const outOpacity = Math.max(0, Math.min(1, tr.outgoingLayer.transform.opacity));
    let outReady = outRaw;
    if (outOpacity < 0.9999) {
      const outOp = pool.acquireTarget(width, height);
      this.drawFullscreenPass(outOp, SOURCE_OPACITY_FRAG, width, height, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, outRaw.tex);
        this.setIntUniform(prog, 'u_input', 0);
        this.setUniform(prog, 'u_opacity', outOpacity);
      });
      pool.releaseTarget(outRaw);
      outReady = outOp;
    }

    const inOpacity = Math.max(0, Math.min(1, tr.incomingLayer.transform.opacity));
    let inReady = inRaw;
    if (inOpacity < 0.9999) {
      const inOp = pool.acquireTarget(width, height);
      this.drawFullscreenPass(inOp, SOURCE_OPACITY_FRAG, width, height, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, inRaw.tex);
        this.setIntUniform(prog, 'u_input', 0);
        this.setUniform(prog, 'u_opacity', inOpacity);
      });
      pool.releaseTarget(inRaw);
      inReady = inOp;
    }

    const trShader = resolveTransitionShader(tr, {
      time: frame / Math.max(1, fps),
      aspect: width / Math.max(1, height),
      direction: tr.direction ?? 'left',
      width,
      height,
      originX: tr.originX,
      originY: tr.originY,
      lineColor: tr.lineColor,
      lineWidthPx: tr.lineWidthPx,
    });

    const trOut = pool.acquireTarget(width, height);
    this.drawFullscreenPass(trOut, trShader.frag, width, height, (prog) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, outReady.tex);
      this.setIntUniform(prog, 'u_outgoing', 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, inReady.tex);
      this.setIntUniform(prog, 'u_incoming', 1);
      this.setUniform(prog, 'u_progress', Math.max(0, Math.min(1, tr.progress)));
      this.setUniform(prog, 'u_resolution', [width, height]);
      this.setUniform(prog, 'u_aspect', width / Math.max(1, height));
      for (const [k, v] of Object.entries(trShader.uniforms)) {
        this.setUniform(prog, k, v);
      }
    });

    pool.releaseTarget(outReady);
    pool.releaseTarget(inReady);
    return trOut;
  }

  private compositeRgbaSurfaceOntoMaster(
    surface: RgbaSurface,
    width: number,
    height: number,
  ): void {
    if (surface.motion && surface.motion.opacity <= 0.002) return;
    const { gl } = this.assertReady();
    const texEntry = this.uploadSurface(surface, !surface.volatile);
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.masterTarget!.fb);
      gl.viewport(0, 0, width, height);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const prog = this.getProgram(FIT_PLACE_FRAG, false);
      gl.useProgram(prog);
      this.bindFullscreenQuad(prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texEntry.tex);
      this.setFitPlaceUniforms(prog, surface, width, height, false, 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disable(gl.BLEND);
    } finally {
      texEntry.release();
    }
  }

  private async renderPlanOntoTarget(
    plan: FramePlan,
    target: PooledTarget,
    width: number,
    height: number,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
    clearAlpha: number,
    sharedPrefetch?: PlanPrefetchBundle,
  ): Promise<PooledTarget> {
    const { gl, pool } = this.assertReady();
    const prevMaster = this.masterTarget;
    this.masterTarget = target;

    try {
      let bundle = sharedPrefetch;
      if (!bundle) {
        // Recursively prefetch all active leaf layers, nested sequence child plans, transitions,
        // image masks, captions, and watermarks in a single concurrent batch before WebGL2 draws.
        bundle = {
          surfaces: new Map(),
          masks: new Map(),
          layerErrors: new Map(),
          captions: new Map(),
          watermarks: new Map(),
          overlayErrors: new Map(),
        };
        const prefetchTasks: Array<Promise<void>> = [];
        const collectRecursive = (p: FramePlan) => {
          const allLayers: PlannedLayer[] = [
            ...p.layers,
            ...p.transitions.flatMap((tr) => [tr.outgoingLayer, tr.incomingLayer]),
          ];
          for (const layer of allLayers) {
            const seqChildPlan =
              layer.kind === 'sequence'
                ? (layer.props?.sequenceChildPlan as FramePlan | undefined)
                : undefined;
            if (seqChildPlan) {
              collectRecursive(seqChildPlan);
            } else {
              prefetchTasks.push(
                this.resolveLayerSurface(layer, width, height, p.fps, textures, videoPool).then(
                  (resolved) => {
                    bundle!.surfaces.set(layer, resolved);
                  },
                  (err) => {
                    if (!bundle!.layerErrors.has(layer)) bundle!.layerErrors.set(layer, err);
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
                ).then(
                  (maskSurf) => {
                    bundle!.masks.set(layer, maskSurf);
                  },
                  (err) => {
                    if (!bundle!.layerErrors.has(layer)) bundle!.layerErrors.set(layer, err);
                  },
                ),
              );
            }
          }

          const capEntries =
            p.captionOverlays && p.captionOverlays.length > 0
              ? p.captionOverlays
              : p.captions
                ? [p.captions]
                : [];
          for (const capOverlay of capEntries) {
            if (capOverlay.enabled && capOverlay.activePages.length > 0) {
              prefetchTasks.push(
                Promise.resolve(textures.getLayerSurface(capOverlay, width, height)).then(
                  (surf) => {
                    bundle!.captions.set(capOverlay, surf);
                  },
                  (err) => {
                    if (!bundle!.overlayErrors.has(p)) bundle!.overlayErrors.set(p, err);
                  },
                ),
              );
            }
          }

          if (p.watermark?.enabled && p.watermark.text) {
            const wmOverlay = p.watermark;
            prefetchTasks.push(
              Promise.resolve(textures.getLayerSurface(wmOverlay, width, height)).then(
                (surf) => {
                  bundle!.watermarks.set(wmOverlay, surf);
                },
                (err) => {
                  if (!bundle!.overlayErrors.has(p)) bundle!.overlayErrors.set(p, err);
                },
              ),
            );
          }
        };

        collectRecursive(plan);
        if (prefetchTasks.length > 0) {
          await Promise.all(prefetchTasks);
        }
      }

      const overlayPrefetchError = bundle.overlayErrors.get(plan);
      if (overlayPrefetchError !== undefined) {
        throw overlayPrefetchError;
      }
      for (const layerErr of bundle.layerErrors.values()) {
        if (isAbortError(layerErr)) {
          throw layerErr;
        }
      }

      const captionEntries =
        plan.captionOverlays && plan.captionOverlays.length > 0
          ? plan.captionOverlays
          : plan.captions
            ? [plan.captions]
            : [];
      const prefetchedCapSurfs: Array<RgbaSurface | null> = captionEntries.map(
        (capOverlay) => bundle!.captions.get(capOverlay) ?? null,
      );
      const prefetchedWmSurf: RgbaSurface | null = plan.watermark
        ? (bundle.watermarks.get(plan.watermark) ?? null)
        : null;
      const prefetchErrors = bundle.layerErrors;

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.masterTarget.fb);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.clearColor(0, 0, 0, clearAlpha);
      gl.clear(gl.COLOR_BUFFER_BIT);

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
          const key = op.layer.itemId;
          const sticky = this.assistState.get(key);
          const prefetchErr = prefetchErrors.get(op.layer);
          let layerTarget: PooledTarget;
          if (prefetchErr !== undefined || (sticky && this.frameSeq < sticky.stickyUntil)) {
            if (isAbortError(prefetchErr)) throw prefetchErr;
            if (this.isContextLost || !this.cpuAssist) {
              throw prefetchErr ?? new Error(sticky?.reason ?? 'GPU layer assist unavailable');
            }
            const reasonSrc = prefetchErr ?? sticky!.reason;
            try {
              const surf = await this.cpuAssist.renderLayerContent(
                op.layer,
                width,
                height,
                plan.fps,
                textures,
                videoPool,
              );
              layerTarget = this.uploadCpuContentToTarget(surf, width, height);
              this.recordFrameAssist(key, reasonSrc, prefetchErr !== undefined);
            } catch (assistErr) {
              if (isAbortError(assistErr)) throw assistErr;
              throw prefetchErr ?? new Error(sticky?.reason ?? 'CPU layer assist failed');
            }
          } else {
            const snap = pool.captureInUse();
            const nv12Snap = new Set(this.inUseNv12Textures);
            try {
              layerTarget = await this.renderLayerToTarget(
                op.layer,
                width,
                height,
                plan.fps,
                textures,
                videoPool,
                bundle,
              );
            } catch (gpuErr) {
              pool.releaseAcquiredSince(snap);
              for (const nv of [...this.inUseNv12Textures]) {
                if (!nv12Snap.has(nv)) this.releaseNv12Textures(nv);
              }
              if (isAbortError(gpuErr) || this.isContextLost || !this.cpuAssist) throw gpuErr;
              try {
                const surf = await this.cpuAssist.renderLayerContent(
                  op.layer,
                  width,
                  height,
                  plan.fps,
                  textures,
                  videoPool,
                );
                layerTarget = this.uploadCpuContentToTarget(surf, width, height);
                this.recordFrameAssist(key, gpuErr, true);
              } catch (assistErr) {
                if (isAbortError(assistErr)) throw assistErr;
                throw gpuErr;
              }
            }
          }
          try {
            this.compositeLayerTargetOntoMaster(layerTarget, op.layer, width, height);
          } finally {
            pool.releaseTarget(layerTarget);
          }
        } else {
          const key = `tr:${op.transition.transitionId}`;
          const sticky = this.assistState.get(key);
          const prefetchErr =
            prefetchErrors.get(op.transition.outgoingLayer) ??
            prefetchErrors.get(op.transition.incomingLayer);
          let trTarget: PooledTarget;
          if (prefetchErr !== undefined || (sticky && this.frameSeq < sticky.stickyUntil)) {
            if (isAbortError(prefetchErr)) throw prefetchErr;
            if (this.isContextLost || !this.cpuAssist) {
              throw prefetchErr ?? new Error(sticky?.reason ?? 'GPU transition assist unavailable');
            }
            const reasonSrc = prefetchErr ?? sticky!.reason;
            try {
              const surf = await this.cpuAssist.renderTransitionContent(
                op.transition,
                width,
                height,
                plan.fps,
                plan.frame,
                textures,
                videoPool,
              );
              trTarget = this.uploadCpuContentToTarget(surf, width, height);
              this.recordFrameAssist(key, reasonSrc, prefetchErr !== undefined);
            } catch (assistErr) {
              if (isAbortError(assistErr)) throw assistErr;
              throw prefetchErr ?? new Error(sticky?.reason ?? 'CPU transition assist failed');
            }
          } else {
            const snap = pool.captureInUse();
            const nv12Snap = new Set(this.inUseNv12Textures);
            try {
              trTarget = await this.renderTransitionToTarget(
                op.transition,
                width,
                height,
                plan.fps,
                plan.frame,
                textures,
                videoPool,
                bundle,
              );
            } catch (gpuErr) {
              pool.releaseAcquiredSince(snap);
              for (const nv of [...this.inUseNv12Textures]) {
                if (!nv12Snap.has(nv)) this.releaseNv12Textures(nv);
              }
              if (isAbortError(gpuErr) || this.isContextLost || !this.cpuAssist) throw gpuErr;
              try {
                const surf = await this.cpuAssist.renderTransitionContent(
                  op.transition,
                  width,
                  height,
                  plan.fps,
                  plan.frame,
                  textures,
                  videoPool,
                );
                trTarget = this.uploadCpuContentToTarget(surf, width, height);
                this.recordFrameAssist(key, gpuErr, true);
              } catch (assistErr) {
                if (isAbortError(assistErr)) throw assistErr;
                throw gpuErr;
              }
            }
          }
          try {
            const proxyLayer: PlannedLayer = {
              ...op.transition.incomingLayer,
              transform: {
                ...op.transition.incomingLayer.transform,
                opacity: 1,
              },
            };
            this.compositeLayerTargetOntoMaster(trTarget, proxyLayer, width, height);
          } finally {
            pool.releaseTarget(trTarget);
          }
        }
      }

      for (const mosaic of plan.mosaicRegions) {
        const next = pool.acquireTarget(width, height);
        this.drawFullscreenPass(next, MOSAIC_REGION_FRAG, width, height, (prog) => {
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, this.masterTarget!.tex);
          this.setIntUniform(prog, 'u_input', 0);
          this.setUniform(prog, 'u_resolution', [width, height]);
          this.setIntUniform(prog, 'u_shape', mosaic.shape === 'ellipse' ? 1 : 0);
          this.setUniform(prog, 'u_center', [mosaic.centerX, mosaic.centerY]);
          this.setUniform(prog, 'u_size', [mosaic.width, mosaic.height]);
          this.setUniform(prog, 'u_blockSize', Math.max(2, mosaic.strength * 0.6));
          this.setUniform(prog, 'u_featherPx', mosaic.feather);
          this.setUniform(prog, 'u_opacity', mosaic.opacity);
        });
        pool.releaseTarget(this.masterTarget!);
        this.masterTarget = next;
      }

      for (const capSurf of prefetchedCapSurfs) {
        if (capSurf) {
          this.compositeRgbaSurfaceOntoMaster(capSurf, width, height);
        }
      }

      if (prefetchedWmSurf) {
        this.compositeRgbaSurfaceOntoMaster(prefetchedWmSurf, width, height);
      }

      return this.masterTarget!;
    } finally {
      const rendered = this.masterTarget!;
      this.masterTarget = prevMaster === target ? rendered : prevMaster;
    }
  }

  presentExternalFrame(surface: RgbaSurface, transparent: boolean): RenderTelemetry {
    const startMs = performance.now();
    const { gl, pool } = this.assertReady();
    const width = Math.max(1, Math.round(surface.width));
    const height = Math.max(1, Math.round(surface.height));
    this.masterWidth = width;
    this.masterHeight = height;

    if (this.canvas) {
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
    }

    if (this.masterTarget && (this.masterTarget.width !== width || this.masterTarget.height !== height)) {
      pool.releaseTarget(this.masterTarget);
      this.masterTarget = null;
    }
    if (!this.masterTarget) {
      this.masterTarget = pool.acquireTarget(width, height);
    }

    this.lastRenderedTransparent = transparent;
    const texEntry = this.uploadSurface(surface, false);
    try {
      this.drawFullscreenPass(this.masterTarget, FIT_PLACE_FRAG, width, height, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texEntry.tex);
        this.setFitPlaceUniforms(prog, surface, width, height, false, 1);
      });
    } finally {
      texEntry.release();
    }

    this.drawFullscreenPass(
      null,
      PASSTHROUGH_FRAG,
      width,
      height,
      (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.masterTarget!.tex);
        this.setIntUniform(prog, 'u_input', 0);
      },
      transparent ? [0, 0, 0, 0] : [0, 0, 0, 1],
    );

    if (gl.isContextLost()) {
      this.contextLost = true;
      throw new Error('WebGL2 context lost during presentExternalFrame');
    }

    return {
      backend: 'webgl2',
      frameMs: Math.max(0, performance.now() - startMs),
      layerCount: 0,
    };
  }

  async renderFrame(
    plan: FramePlan,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RenderTelemetry> {
    const startMs = performance.now();
    this.frameSeq += 1;
    this.frameAssistCount = 0;
    this.frameAssistReasons = [];
    const { gl, pool } = this.assertReady();
    const width = Math.max(1, Math.round(plan.width));
    const height = Math.max(1, Math.round(plan.height));
    this.masterWidth = width;
    this.masterHeight = height;

    if (this.canvas) {
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
    }

    if (this.masterTarget && (this.masterTarget.width !== width || this.masterTarget.height !== height)) {
      pool.releaseTarget(this.masterTarget);
      this.masterTarget = null;
    }
    if (!this.masterTarget) {
      this.masterTarget = pool.acquireTarget(width, height);
    }

    const transparent = plan.transparentBackground === true;
    this.lastRenderedTransparent = transparent;

    this.masterTarget = await this.renderPlanOntoTarget(
      plan,
      this.masterTarget,
      width,
      height,
      textures,
      videoPool,
      transparent ? 0 : 1,
    );

    // Present to canvas default framebuffer
    this.drawFullscreenPass(
      null,
      PASSTHROUGH_FRAG,
      width,
      height,
      (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.masterTarget!.tex);
        this.setIntUniform(prog, 'u_input', 0);
      },
      transparent ? [0, 0, 0, 0] : [0, 0, 0, 1],
    );

    if (gl.isContextLost()) {
      this.contextLost = true;
      throw new Error('WebGL2 context lost during renderFrame');
    }

    return {
      backend: 'webgl2',
      frameMs: Math.max(0, performance.now() - startMs),
      layerCount: plan.layers.length + plan.transitions.length,
      ...(this.frameAssistCount > 0
        ? {
            cpuAssistedLayers: this.frameAssistCount,
            cpuAssistReasons: [...this.frameAssistReasons],
          }
        : {}),
    };
  }

  readPixelsTopDown(outBuffer?: Uint8Array): Uint8Array {
    const { gl, pool } = this.assertReady();
    if (!this.masterTarget) {
      throw new Error('readPixelsTopDown called before renderFrame');
    }
    const w = this.masterWidth;
    const h = this.masterHeight;
    const byteLen = w * h * 4;
    const target =
      outBuffer && outBuffer.byteLength >= byteLen
        ? outBuffer
        : (this.readbackScratch && this.readbackScratch.byteLength === byteLen
            ? this.readbackScratch
            : (this.readbackScratch = new Uint8Array(byteLen)));

    if (
      this.readbackTarget &&
      (this.readbackTarget.width !== w || this.readbackTarget.height !== h)
    ) {
      pool.releaseTarget(this.readbackTarget);
      this.readbackTarget = null;
    }
    if (!this.readbackTarget) {
      this.readbackTarget = pool.acquireTarget(w, h);
    }

    // GPU Y-flip blit so gl.readPixels returns top-down RGBA bytes directly
    this.drawFullscreenPass(this.readbackTarget, Y_FLIP_FRAG, w, h, (prog) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.masterTarget!.tex);
      this.setIntUniform(prog, 'u_input', 0);
    });

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.readbackTarget.fb);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, target);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (this.lastRenderedTransparent) {
      for (let i = 0; i < byteLen; i += 4) {
        const a = target[i + 3]!;
        if (a === 0) {
          target[i] = 0;
          target[i + 1] = 0;
          target[i + 2] = 0;
        } else if (a < 255) {
          target[i] = Math.min(255, Math.round((target[i]! * 255) / a));
          target[i + 1] = Math.min(255, Math.round((target[i + 1]! * 255) / a));
          target[i + 2] = Math.min(255, Math.round((target[i + 2]! * 255) / a));
        }
      }
    }
    return target;
  }

  supportsAsyncReadback(): boolean {
    return (
      !this.disposed &&
      Boolean(this.gl) &&
      Boolean(this.pool) &&
      !this.isContextLost &&
      typeof this.gl?.fenceSync === 'function' &&
      typeof this.gl?.clientWaitSync === 'function' &&
      typeof this.gl?.getBufferSubData === 'function'
    );
  }

  private ensurePboRing(): PboSlotState[] {
    if (this.pboRing.length === 0) {
      for (let i = 0; i < PBO_RING_SIZE; i += 1) {
        this.pboRing.push({
          buffer: null,
          capacityBytes: 0,
          sync: null,
          busy: false,
          transparent: false,
        });
      }
    }
    return this.pboRing;
  }

  beginAsyncReadback(format: ReadbackPixelFormat): ReadbackTicket | null {
    if (!this.supportsAsyncReadback() || !this.masterTarget) {
      return null;
    }
    const { gl, pool } = this.assertReady();
    const w = this.masterWidth;
    const h = this.masterHeight;

    let readW = w;
    let readH = h;
    let byteLen = w * h * 4;
    if (format === 'nv12') {
      if (w % 4 !== 0 || h % 2 !== 0) {
        return null;
      }
      readW = w / 4;
      readH = h + h / 2;
      byteLen = readW * readH * 4;
    }

    const ring = this.ensurePboRing();
    let slot = -1;
    for (let i = 0; i < PBO_RING_SIZE; i += 1) {
      const candidate = (this.pboNextSlot + i) % PBO_RING_SIZE;
      if (!ring[candidate]!.busy) {
        slot = candidate;
        break;
      }
    }
    if (slot < 0) {
      return null;
    }

    const slotState = ring[slot]!;
    if (!slotState.buffer) {
      slotState.buffer = gl.createBuffer();
      if (!slotState.buffer) {
        return null;
      }
      slotState.capacityBytes = 0;
    }
    slotState.capacityBytes = byteLen;

    let readFb: WebGLFramebuffer;
    if (format === 'nv12') {
      if (
        this.nv12ReadbackTarget &&
        (this.nv12ReadbackTarget.width !== readW || this.nv12ReadbackTarget.height !== readH)
      ) {
        pool.releaseTarget(this.nv12ReadbackTarget);
        this.nv12ReadbackTarget = null;
      }
      if (!this.nv12ReadbackTarget) {
        this.nv12ReadbackTarget = pool.acquireTarget(readW, readH);
      }
      this.drawFullscreenPass(this.nv12ReadbackTarget, RGBA_TO_NV12_FRAG, readW, readH, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.masterTarget!.tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        this.setIntUniform(prog, 'u_input', 0);
        this.setUniform(prog, 'u_srcSize', [w, h]);
      });
      readFb = this.nv12ReadbackTarget.fb;
    } else {
      if (
        this.readbackTarget &&
        (this.readbackTarget.width !== w || this.readbackTarget.height !== h)
      ) {
        pool.releaseTarget(this.readbackTarget);
        this.readbackTarget = null;
      }
      if (!this.readbackTarget) {
        this.readbackTarget = pool.acquireTarget(w, h);
      }
      this.drawFullscreenPass(this.readbackTarget, Y_FLIP_FRAG, w, h, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.masterTarget!.tex);
        this.setIntUniform(prog, 'u_input', 0);
      });
      readFb = this.readbackTarget.fb;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, readFb);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slotState.buffer);
    try {
      // Orphan PBO storage before packing to avoid Chromium shadow-copy stall/warning spam.
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLen, gl.STREAM_READ);
      gl.readPixels(0, 0, readW, readH, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) {
      return null;
    }
    gl.flush();

    slotState.sync = sync;
    slotState.busy = true;
    slotState.transparent = this.lastRenderedTransparent;
    this.pboNextSlot = (slot + 1) % PBO_RING_SIZE;

    return {
      slot,
      format,
      width: w,
      height: h,
      byteLen,
    };
  }

  async finishAsyncReadback(ticket: ReadbackTicket, outBuffer?: Uint8Array): Promise<Uint8Array> {
    const { gl } = this.assertReady();
    const slotState = this.pboRing[ticket.slot];
    if (!slotState || !slotState.busy || !slotState.buffer || !slotState.sync) {
      throw new Error(`Invalid or discarded ReadbackTicket slot=${ticket.slot}`);
    }

    const sync = slotState.sync;
    const deadline = performance.now() + ASYNC_READBACK_TIMEOUT_MS;
    try {
      let pollCount = 0;
      while (true) {
        if (this.disposed || !slotState.busy || slotState.sync !== sync) {
          throw new Error('Async readback discarded or compositor disposed');
        }
        if (this.isContextLost) {
          throw new Error('WebGL2 context lost or disposed during async readback');
        }
        const status = gl.clientWaitSync(sync, 0, 0);
        if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
          break;
        }
        if (status === gl.WAIT_FAILED) {
          throw new Error('WebGL2 gl.clientWaitSync returned WAIT_FAILED');
        }
        if (performance.now() >= deadline) {
          throw new Error(`WebGL2 async readback timed out after ${ASYNC_READBACK_TIMEOUT_MS}ms`);
        }
        await this.yieldPboPoll(pollCount++);
      }
    } catch (err) {
      if (slotState.sync === sync) {
        try {
          gl.deleteSync(sync);
        } catch {
          // ignore deleteSync error
        }
        slotState.sync = null;
        slotState.busy = false;
      }
      throw err;
    }

    try {
      gl.deleteSync(sync);
    } catch {
      // ignore deleteSync error
    }
    slotState.sync = null;

    const dst =
      outBuffer && outBuffer.byteLength >= ticket.byteLen
        ? outBuffer
        : (this.readbackScratch && this.readbackScratch.byteLength === ticket.byteLen
            ? this.readbackScratch
            : (this.readbackScratch = new Uint8Array(ticket.byteLen)));
    const outView = dst.subarray(0, ticket.byteLen);

    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slotState.buffer);
    try {
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, outView);
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      slotState.busy = false;
    }

    if (ticket.format === 'rgba' && slotState.transparent) {
      for (let i = 0; i < ticket.byteLen; i += 4) {
        const a = outView[i + 3]!;
        if (a === 0) {
          outView[i] = 0;
          outView[i + 1] = 0;
          outView[i + 2] = 0;
        } else if (a < 255) {
          outView[i] = Math.min(255, Math.round((outView[i]! * 255) / a));
          outView[i + 1] = Math.min(255, Math.round((outView[i + 1]! * 255) / a));
          outView[i + 2] = Math.min(255, Math.round((outView[i + 2]! * 255) / a));
        }
      }
    }

    return outView;
  }

  private yieldPboPoll(pollCount: number): Promise<void> {
    if (pollCount < 2 && typeof MessageChannel !== 'undefined') {
      if (!this.pollChannel) {
        this.pollChannel = new MessageChannel();
      }
      const ch = this.pollChannel;
      return new Promise<void>((resolve) => {
        ch.port1.onmessage = () => resolve();
        ch.port2.postMessage(null);
      });
    }
    return new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  discardPendingReadbacks(): void {
    const gl = this.gl;
    for (const slotState of this.pboRing) {
      if (slotState.sync && gl) {
        try {
          gl.deleteSync(slotState.sync);
        } catch {
          // ignore deleteSync error
        }
      }
      slotState.sync = null;
      slotState.busy = false;
      slotState.transparent = false;
    }
    if (gl) {
      try {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      } catch {
        // ignore unbind error
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.discardPendingReadbacks();
    this.disposed = true;
    if (this.pollChannel) {
      try {
        this.pollChannel.port1.onmessage = null;
        this.pollChannel.port1.close();
        this.pollChannel.port2.close();
      } catch {
        // ignore
      }
      this.pollChannel = null;
    }
    const gl = this.gl;
    if (this.canvas && this.onContextLostBound && 'removeEventListener' in this.canvas) {
      this.canvas.removeEventListener('webglcontextlost', this.onContextLostBound);
    }
    this.onContextLostBound = null;

    if (gl) {
      for (const slotState of this.pboRing) {
        if (slotState.buffer) {
          gl.deleteBuffer(slotState.buffer);
          slotState.buffer = null;
        }
        slotState.capacityBytes = 0;
      }
      this.pboRing = [];

      if (this.masterTarget && this.pool) {
        this.pool.releaseTarget(this.masterTarget);
      }
      if (this.readbackTarget && this.pool) {
        this.pool.releaseTarget(this.readbackTarget);
      }
      if (this.nv12ReadbackTarget && this.pool) {
        this.pool.releaseTarget(this.nv12ReadbackTarget);
      }
      this.masterTarget = null;
      this.readbackTarget = null;
      this.nv12ReadbackTarget = null;
      this.pool?.dispose();
      this.pool = null;

      for (const list of this.freeNv12Textures.values()) {
        for (const entry of list) {
          gl.deleteTexture(entry.yTex);
          gl.deleteTexture(entry.uvTex);
        }
      }
      this.freeNv12Textures.clear();
      for (const entry of this.inUseNv12Textures) {
        gl.deleteTexture(entry.yTex);
        gl.deleteTexture(entry.uvTex);
      }
      this.inUseNv12Textures.clear();
      this.pooledNv12Count = 0;

      for (const prog of this.programs.values()) {
        gl.deleteProgram(prog);
      }
      this.programs.clear();
      this.failedPrograms.clear();
      for (const tex of this.lutTextures.values()) {
        gl.deleteTexture(tex);
      }
      this.lutTextures.clear();
      for (const entry of this.uploadedSurfaceCache.values()) {
        gl.deleteTexture(entry.tex);
      }
      this.uploadedSurfaceCache.clear();
      if (this.dummyLut) {
        gl.deleteTexture(this.dummyLut);
        this.dummyLut = null;
      }
      if (this.quadBuf) {
        gl.deleteBuffer(this.quadBuf);
        this.quadBuf = null;
      }
      if (this.projBuf) {
        gl.deleteBuffer(this.projBuf);
        this.projBuf = null;
      }
    }
    this.uploadedSurfaceCache.clear();
    this.programs.clear();
    this.failedPrograms.clear();
    this.lutTextures.clear();
    this.assistState.clear();
    this.cpuAssist = null;
    this.freeNv12Textures.clear();
    this.inUseNv12Textures.clear();
    this.pooledNv12Count = 0;
    this.gl = null;
    this.canvas = null;
    this.readbackScratch = null;
  }

  async warmup(spec: CompositorWarmupSpec = {}): Promise<CompositorWarmupResult> {
    this.assertReady();
    const preparedKeys = new Set<string>();
    const warnings: string[] = [];
    let preloadedLuts = 0;

    const compile = (label: string, frag: string, projective = false) => {
      try {
        this.getProgram(frag, projective);
        preparedKeys.add(`${projective ? 'proj' : 'quad'}:${frag}`);
      } catch (err) {
        warnings.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    const coreFrags = [
      ['fit_place', FIT_PLACE_FRAG, false],
      ['nv12_fit_place', NV12_FIT_PLACE_FRAG, false],
      ['passthrough', PASSTHROUGH_FRAG, false],
      ['source_opacity', SOURCE_OPACITY_FRAG, false],
      ['source_opacity_proj', SOURCE_OPACITY_FRAG, true],
      ['filters_styling', LAYER_FILTERS_STYLING_FRAG, false],
      ['blend_composite', BLEND_COMPOSITE_FRAG, false],
      ['rgba_to_nv12', RGBA_TO_NV12_FRAG, false],
      ['separable_blur', SEPARABLE_BLUR_FRAG, false],
      ['y_flip', Y_FLIP_FRAG, false],
      ['outline_shadow', LAYER_OUTLINE_SHADOW_FRAG, false],
    ] as const;
    for (const [label, frag, projective] of coreFrags) {
      compile(label, frag, projective);
    }
    if (spec.hasMask) compile('mask', LAYER_MASK_FRAG, false);
    if (spec.hasMosaic) compile('mosaic', MOSAIC_REGION_FRAG, false);

    const seenFx = new Set<string>();
    for (const fx of spec.fxItems ?? []) {
      const fxKey = `${fx.assetId}|${JSON.stringify(fx.overrides ?? null)}`;
      if (seenFx.has(fxKey)) continue;
      seenFx.add(fxKey);
      try {
        const def = resolveFxDef(fx.assetId, spec.customShaders);
        if (def?.cube) {
          const lut = await ensureCube(def.cube);
          if (lut) {
            this.getLutTexture(lut);
            preloadedLuts += 1;
          }
        }
        const passes = buildFxPasses([fx], 0, spec.customShaders);
        for (let pi = 0; pi < passes.length; pi += 1) {
          const pass = passes[pi]!;
          if (pass.lut3d) {
            this.getLutTexture(pass.lut3d);
            preloadedLuts += 1;
          }
          compile(`fx:${fx.assetId}#${pi}`, pass.frag, false);
        }
      } catch (err) {
        warnings.push(`fx:${fx.assetId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const dummyLayer: PlannedLayer = {
      itemId: 'warmup-dummy',
      trackId: 'V1',
      kind: 'solid',
      zIndex: 0,
      localFrame: 0,
      quantizedLocalFrame: 0,
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        opacity: 1,
        borderRadius: 0,
        perspective: 0,
        rotateX: 0,
        rotateY: 0,
        skewX: 0,
        skewY: 0,
        blendMode: 'normal',
        parallax: 1,
      },
      filters: {
        brightness: 1,
        contrast: 1,
        saturate: 1,
        blur: 0,
      },
      effects: [],
    };

    const seenTr = new Set<string>();
    for (const trSpec of spec.transitions ?? []) {
      const trKey = `${trSpec.type}|${trSpec.direction ?? ''}|${trSpec.customFrag ?? ''}`;
      if (seenTr.has(trKey)) continue;
      seenTr.add(trKey);
      try {
        const tr: PlannedTransition = {
          transitionId: 'warmup-tr',
          type: trSpec.type,
          progress: 0.5,
          outgoingLayer: dummyLayer,
          incomingLayer: dummyLayer,
          direction: trSpec.direction,
          customFrag: trSpec.customFrag,
          customUniforms: trSpec.customUniforms,
        };
        const resolved = resolveTransitionShader(tr, {
          time: 0,
          aspect: this.masterWidth / Math.max(1, this.masterHeight),
          direction: trSpec.direction ?? 'left',
          width: this.masterWidth,
          height: this.masterHeight,
        });
        compile(`transition:${trSpec.type}`, resolved.frag, false);
      } catch (err) {
        warnings.push(
          `transition:${trSpec.type}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      compiledPrograms: preparedKeys.size,
      preloadedLuts,
      warnings,
    };
  }
}
