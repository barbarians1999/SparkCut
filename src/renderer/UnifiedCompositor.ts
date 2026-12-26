// UnifiedCompositor facade wrapping WebGL2Compositor with automatic CpuFallbackCompositor
// fallback on env overrides, missing WebGL2 context, webglcontextlost, or any shader/FBO/draw error.

import type {
  FramePlan,
  LayerTextureProvider,
  PlannedLayer,
  PlannedTransition,
  ReadbackPixelFormat,
  ReadbackTicket,
  RenderTelemetry,
  RgbaSurface,
  UnifiedCompositor as IUnifiedCompositor,
  VideoDecodePool,
} from '../core/contracts';
import { CpuFallbackCompositor } from './CpuFallbackCompositor';
import {
  buildTimelineWarmupSpec,
  WebGL2Compositor,
  type CompositorWarmupResult,
  type CompositorWarmupSpec,
  type CpuLayerAssist,
} from './WebGL2Compositor';

export { buildTimelineWarmupSpec };

export interface UnifiedCompositorOptions {
  forceCpu?: boolean;
  allowOffscreenReinit?: boolean;
  fallbackCanvas?: unknown;
  simulateLayerFailureKinds?: readonly string[];
  simulateFrameFailureRange?: { readonly startFrame: number; readonly endFrame: number };
  onFallback?: (telemetry: RenderTelemetry) => void;
}

function envFlagEnabled(name: string): boolean {
  if (typeof process === 'undefined' || !process.env) return false;
  const val = process.env[name];
  return val === '1' || val === 'true';
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError');
}

export class UnifiedCompositor implements IUnifiedCompositor {
  private readonly options: UnifiedCompositorOptions;
  private gpu: WebGL2Compositor | null = null;
  private cpu: CpuFallbackCompositor | null = null;
  private assistCpu: CpuFallbackCompositor | null = null;
  private assistCpuReady = false;
  private activeBackend: 'webgl2' | 'cpu-fallback' = 'webgl2';
  private fallbackReason: string | undefined;
  private canvas: unknown;
  private consecutiveFrameFailures = 0;
  private segmentSkipProbeRemaining = 0;
  private lastSegmentAssistReason = '';
  private reinitAttempts = 0;
  private disposed = false;
  private lastTelemetry: RenderTelemetry = {
    backend: 'webgl2',
    frameMs: 0,
    layerCount: 0,
  };

  constructor(options: UnifiedCompositorOptions = {}) {
    this.options = options;
  }

  get telemetry(): RenderTelemetry {
    return this.lastTelemetry;
  }

  private async switchToCpu(reason: string): Promise<RenderTelemetry> {
    if (this.disposed) return this.lastTelemetry;
    if (this.gpu) {
      try {
        this.gpu.discardPendingReadbacks();
      } catch {
        // ignore readback cleanup errors on failed GPU context
      }
      try {
        this.gpu.dispose();
      } catch {
        // ignore dispose errors on failed GPU context
      }
      this.gpu = null;
    }
    this.activeBackend = 'cpu-fallback';
    this.fallbackReason = reason;
    if (!this.cpu) {
      this.cpu = new CpuFallbackCompositor(reason);
    }
    const target = this.options.fallbackCanvas ?? this.canvas;
    const telemetry = await this.cpu.init(target);
    if (this.disposed) {
      this.cpu.dispose();
      this.cpu = null;
      return this.lastTelemetry;
    }
    this.lastTelemetry = telemetry;
    this.options.onFallback?.(telemetry);
    return telemetry;
  }

  private async ensureAssistCpu(): Promise<CpuFallbackCompositor> {
    if (!this.assistCpu) {
      this.assistCpu = new CpuFallbackCompositor('cpu-assist');
      this.assistCpuReady = false;
    }
    if (!this.assistCpuReady) {
      await this.assistCpu.init(undefined);
      this.assistCpuReady = true;
    }
    return this.assistCpu;
  }

  private createCpuAssistAdapter(): CpuLayerAssist {
    return {
      renderLayerContent: async (
        layer: PlannedLayer,
        width: number,
        height: number,
        fps: number,
        textures: LayerTextureProvider,
        videoPool: VideoDecodePool,
      ): Promise<RgbaSurface> => {
        const cpu = await this.ensureAssistCpu();
        return await cpu.renderLayerContentToRgba(layer, width, height, fps, textures, videoPool);
      },
      renderTransitionContent: async (
        tr: PlannedTransition,
        width: number,
        height: number,
        fps: number,
        frame: number,
        textures: LayerTextureProvider,
        videoPool: VideoDecodePool,
      ): Promise<RgbaSurface> => {
        const cpu = await this.ensureAssistCpu();
        return await cpu.renderTransitionContentToRgba(
          tr,
          width,
          height,
          fps,
          frame,
          textures,
          videoPool,
        );
      },
    };
  }

  private configureGpuAssist(gpu: WebGL2Compositor): void {
    gpu.setCpuAssist(this.createCpuAssistAdapter());
    gpu.setSimulatedLayerFailureKinds(this.options.simulateLayerFailureKinds ?? []);
  }

  private async tryOffscreenReinitAndRender(
    plan: FramePlan,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
    reason: string,
  ): Promise<RenderTelemetry> {
    if (!this.options.allowOffscreenReinit || this.reinitAttempts >= 3) {
      return await this.switchToCpu(reason);
    }
    if (this.gpu) {
      try {
        this.gpu.discardPendingReadbacks();
      } catch {
        // ignore readback cleanup errors
      }
      try {
        this.gpu.dispose();
      } catch {
        // ignore dispose errors
      }
      this.gpu = null;
    }
    this.reinitAttempts += 1;
    try {
      const nextGpu = new WebGL2Compositor();
      await nextGpu.init(undefined);
      this.configureGpuAssist(nextGpu);
      const telemetry = await nextGpu.renderFrame(plan, textures, videoPool);
      this.gpu = nextGpu;
      this.activeBackend = 'webgl2';
      this.fallbackReason = undefined;
      this.consecutiveFrameFailures = 0;
      this.segmentSkipProbeRemaining = 0;
      this.lastSegmentAssistReason = '';
      const outTel: RenderTelemetry = {
        ...telemetry,
        invalidatedPendingReadbacks: true,
      };
      this.lastTelemetry = outTel;
      return outTel;
    } catch (reinitErr) {
      const rMsg = reinitErr instanceof Error ? reinitErr.message : String(reinitErr);
      return await this.switchToCpu(`${reason}; reinit-failed: ${rMsg}`);
    }
  }

  async init(canvas?: unknown): Promise<RenderTelemetry> {
    this.canvas = canvas;
    if (this.options.forceCpu || envFlagEnabled('ZRJD_FORCE_CPU_RENDER')) {
      return await this.switchToCpu('ZRJD_FORCE_CPU_RENDER');
    }
    if (envFlagEnabled('ZRJD_SIMULATE_GPU_FAILURE')) {
      return await this.switchToCpu('ZRJD_SIMULATE_GPU_FAILURE');
    }
    try {
      const gpu = new WebGL2Compositor();
      const telemetry = await gpu.init(canvas);
      if (this.disposed) {
        gpu.dispose();
        return this.lastTelemetry;
      }
      this.configureGpuAssist(gpu);
      this.gpu = gpu;
      this.activeBackend = 'webgl2';
      this.fallbackReason = undefined;
      this.consecutiveFrameFailures = 0;
      this.segmentSkipProbeRemaining = 0;
      this.lastSegmentAssistReason = '';
      this.lastTelemetry = telemetry;
      return telemetry;
    } catch (err) {
      if (this.disposed) return this.lastTelemetry;
      const msg = err instanceof Error ? err.message : String(err);
      return await this.switchToCpu(`webgl2-init-failed: ${msg}`);
    }
  }

  async warmup(spec: CompositorWarmupSpec = {}): Promise<CompositorWarmupResult> {
    if (this.activeBackend === 'webgl2' && this.gpu && !this.gpu.isContextLost) {
      try {
        return await this.gpu.warmup(spec);
      } catch (err) {
        return {
          compiledPrograms: 0,
          preloadedLuts: 0,
          warnings: [err instanceof Error ? err.message : String(err)],
        };
      }
    }
    return { compiledPrograms: 0, preloadedLuts: 0, warnings: [] };
  }

  async renderFrame(
    plan: FramePlan,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RenderTelemetry> {
    if (
      this.activeBackend === 'webgl2' &&
      (this.options.forceCpu ||
        envFlagEnabled('ZRJD_FORCE_CPU_RENDER') ||
        envFlagEnabled('ZRJD_SIMULATE_GPU_FAILURE'))
    ) {
      await this.switchToCpu(
        envFlagEnabled('ZRJD_SIMULATE_GPU_FAILURE')
          ? 'ZRJD_SIMULATE_GPU_FAILURE'
          : 'ZRJD_FORCE_CPU_RENDER',
      );
    }

    if (this.activeBackend === 'webgl2' && this.gpu) {
      if (this.gpu.isContextLost) {
        return await this.tryOffscreenReinitAndRender(
          plan,
          textures,
          videoPool,
          'webglcontextlost',
        );
      }

      const assistWholeFrame = async (reason: string): Promise<RenderTelemetry> => {
        const t0 = performance.now();
        const cpu = await this.ensureAssistCpu();
        const rgba = await cpu.renderFrameToRgba(plan, textures, videoPool);
        this.gpu!.presentExternalFrame(rgba, plan.transparentBackground === true);
        const assistTel: RenderTelemetry = {
          backend: 'webgl2',
          cpuAssistedFrame: true,
          cpuAssistReasons: [reason],
          frameMs: Math.max(0, performance.now() - t0),
          layerCount: plan.layers.length + plan.transitions.length,
        };
        this.lastTelemetry = assistTel;
        return assistTel;
      };

      if (this.segmentSkipProbeRemaining > 0) {
        this.segmentSkipProbeRemaining -= 1;
        try {
          return await assistWholeFrame(
            this.lastSegmentAssistReason || 'webgl2-segment-assist',
          );
        } catch (assistErr) {
          const msg = assistErr instanceof Error ? assistErr.message : String(assistErr);
          return await this.tryOffscreenReinitAndRender(
            plan,
            textures,
            videoPool,
            `webgl2-render-failed: ${msg}`,
          );
        }
      }

      const simRange = this.options.simulateFrameFailureRange;
      const simulatedFail =
        simRange !== undefined &&
        plan.frame >= simRange.startFrame &&
        plan.frame <= simRange.endFrame;

      try {
        if (simulatedFail) {
          throw new Error('simulated GPU frame failure');
        }
        const telemetry = await this.gpu.renderFrame(plan, textures, videoPool);
        this.consecutiveFrameFailures = 0;
        this.segmentSkipProbeRemaining = 0;
        this.lastSegmentAssistReason = '';
        this.lastTelemetry = telemetry;
        return telemetry;
      } catch (err) {
        if (isAbortError(err)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (!this.gpu.isContextLost) {
          this.consecutiveFrameFailures += 1;
          const cleanReason = msg.slice(0, 120);
          this.lastSegmentAssistReason = cleanReason;
          if (this.consecutiveFrameFailures >= 3) {
            this.segmentSkipProbeRemaining = 14;
          }
          try {
            return await assistWholeFrame(cleanReason);
          } catch {
            // Fall through to offscreen reinit / permanent switchToCpu
          }
        }
        return await this.tryOffscreenReinitAndRender(
          plan,
          textures,
          videoPool,
          `webgl2-render-failed: ${msg}`,
        );
      }
    }

    if (!this.cpu) {
      await this.switchToCpu(this.fallbackReason ?? 'cpu-fallback');
    }
    const telemetry = await this.cpu!.renderFrame(plan, textures, videoPool);
    this.lastTelemetry = telemetry;
    return telemetry;
  }

  readPixelsTopDown(outBuffer?: Uint8Array): Uint8Array {
    if (this.activeBackend === 'webgl2' && this.gpu) {
      try {
        return this.gpu.readPixelsTopDown(outBuffer);
      } catch (err) {
        if (isAbortError(err)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.fallbackReason = `webgl2-readback-failed: ${msg}`;
      }
    }
    if (this.cpu) {
      return this.cpu.readPixelsTopDown(outBuffer);
    }
    throw new Error('UnifiedCompositor: no active backend available for readPixelsTopDown');
  }

  supportsAsyncReadback(): boolean {
    return this.activeBackend === 'webgl2' && this.gpu !== null && this.gpu.supportsAsyncReadback();
  }

  beginAsyncReadback(format: ReadbackPixelFormat): ReadbackTicket | null {
    if (this.activeBackend !== 'webgl2' || !this.gpu) {
      return null;
    }
    return this.gpu.beginAsyncReadback(format);
  }

  async finishAsyncReadback(ticket: ReadbackTicket, outBuffer?: Uint8Array): Promise<Uint8Array> {
    if (this.activeBackend !== 'webgl2' || !this.gpu) {
      throw new Error('UnifiedCompositor: async readback unavailable on current backend');
    }
    return await this.gpu.finishAsyncReadback(ticket, outBuffer);
  }

  discardPendingReadbacks(): void {
    if (this.gpu) {
      try {
        this.gpu.discardPendingReadbacks();
      } catch {
        // ignore cleanup errors
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.gpu) {
      this.gpu.dispose();
      this.gpu = null;
    }
    if (this.cpu) {
      this.cpu.dispose();
      this.cpu = null;
    }
    if (this.assistCpu) {
      this.assistCpu.dispose();
      this.assistCpu = null;
      this.assistCpuReady = false;
    }
  }
}

export function createUnifiedCompositor(
  options?: UnifiedCompositorOptions,
): UnifiedCompositor {
  return new UnifiedCompositor(options);
}
