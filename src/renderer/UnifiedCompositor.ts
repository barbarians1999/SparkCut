// UnifiedCompositor facade wrapping WebGL2Compositor with automatic CpuFallbackCompositor
// fallback on env overrides, missing WebGL2 context, webglcontextlost, or any shader/FBO/draw error.

import type {
  FramePlan,
  LayerTextureProvider,
  ReadbackPixelFormat,
  ReadbackTicket,
  RenderTelemetry,
  UnifiedCompositor as IUnifiedCompositor,
  VideoDecodePool,
} from '../core/contracts';
import { CpuFallbackCompositor } from './CpuFallbackCompositor';
import { WebGL2Compositor } from './WebGL2Compositor';

export interface UnifiedCompositorOptions {
  forceCpu?: boolean;
  onFallback?: (telemetry: RenderTelemetry) => void;
}

function envFlagEnabled(name: string): boolean {
  if (typeof process === 'undefined' || !process.env) return false;
  const val = process.env[name];
  return val === '1' || val === 'true';
}

export class UnifiedCompositor implements IUnifiedCompositor {
  private readonly options: UnifiedCompositorOptions;
  private gpu: WebGL2Compositor | null = null;
  private cpu: CpuFallbackCompositor | null = null;
  private activeBackend: 'webgl2' | 'cpu-fallback' = 'webgl2';
  private fallbackReason: string | undefined;
  private canvas: unknown;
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
    const telemetry = await this.cpu.init(this.canvas);
    this.lastTelemetry = telemetry;
    this.options.onFallback?.(telemetry);
    return telemetry;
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
      this.gpu = gpu;
      this.activeBackend = 'webgl2';
      this.fallbackReason = undefined;
      this.lastTelemetry = telemetry;
      return telemetry;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return await this.switchToCpu(`webgl2-init-failed: ${msg}`);
    }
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
        await this.switchToCpu('webglcontextlost');
      } else {
        try {
          const telemetry = await this.gpu.renderFrame(plan, textures, videoPool);
          this.lastTelemetry = telemetry;
          return telemetry;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await this.switchToCpu(`webgl2-render-failed: ${msg}`);
        }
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
    if (this.gpu) {
      this.gpu.dispose();
      this.gpu = null;
    }
    if (this.cpu) {
      this.cpu.dispose();
      this.cpu = null;
    }
  }
}

export function createUnifiedCompositor(
  options?: UnifiedCompositorOptions,
): UnifiedCompositor {
  return new UnifiedCompositor(options);
}
