import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  ColorRangeTag,
  ColorSpaceTag,
  DecodedFrameSurface,
  Nv12Surface,
  RgbaSurface,
  VideoDecodePool as IVideoDecodePool,
} from '../core/contracts';
import { isNv12Surface } from '../core/contracts';
import { getPlatformAdapter, probeHwPolicy } from '../platform/index';
import type { HwDecodeMethod } from '../platform/types';
import {
  mapColorRangeTag,
  mapColorSpaceTag,
  probeKeyframes,
  probeMedia,
  type MediaProbeResult,
} from './ffprobe';
import { decodeGifFrames, gifFrameIndexAtTimeMs, type GifTimingInfo } from './gifTiming';

const DEFAULT_MAX_PREVIEW_PIPES = 8;
const DEFAULT_MAX_CACHE_BYTES = 384 * 1024 * 1024; // 384 MB (preview)
const DEFAULT_MAX_EXPORT_CACHE_BYTES = 48 * 1024 * 1024; // 48 MB sliding window (export)
const MAX_PROBE_CACHE_ENTRIES = 512;
const MAX_KEYFRAME_WARMUP_ENTRIES = 512;
const MAX_GIF_CACHE_ENTRIES = 16;
const SINGLE_IMAGE_DECODE_TIMEOUT_MS = 30_000;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff', '.tif', '.avif']);

function hasAlphaPixFmt(pixFmt?: string): boolean {
  if (!pixFmt) return false;
  const p = pixFmt.trim().toLowerCase();
  return (
    p.startsWith('yuva') ||
    p.startsWith('rgba') ||
    p.startsWith('bgra') ||
    p.startsWith('argb') ||
    p.startsWith('abgr') ||
    p.startsWith('gbrap') ||
    p === 'pal8' ||
    p.startsWith('ya') ||
    p.startsWith('ayuv')
  );
}

export interface VideoDecodePoolOptions {
  mode: 'preview' | 'export';
  ffmpegPath?: string;
  ffprobePath?: string;
  hwDecode?: HwDecodeMethod[];
  cacheDir?: string;
  maxPreviewPipes?: number;
  maxCacheBytes?: number;
  maxDecodeWidth?: number;
  maxDecodeHeight?: number;
}

interface CacheEntry {
  key: string;
  assetId: string;
  surface: DecodedFrameSurface;
  bytes: number;
}

class PipeFrameReader {
  private readonly proc: ChildProcess;
  private readonly frameBytes: number;
  private readonly highWatermark: number;
  private readonly lowWatermark: number;
  private chunks: Buffer[] = [];
  private headIdx = 0;
  private headOffset = 0;
  private totalBuffered = 0;
  private maxBufferedBytes = 0;
  private stdoutPaused = false;
  private ended = false;
  private disposed = false;
  private exitCode: number | null = null;
  private stderrText = '';
  private disposePromise: Promise<void> | null = null;
  private waiters: Array<{
    resolve: (buf: Buffer | null) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    discardOnly: boolean;
  }> = [];

  constructor(proc: ChildProcess, frameBytes: number, mode: 'preview' | 'export' = 'preview') {
    this.proc = proc;
    this.frameBytes = frameBytes;
    const previewHighFrames = Math.max(
      4,
      Math.min(12, Math.floor((48 * 1024 * 1024) / Math.max(1, frameBytes))),
    );
    this.highWatermark = mode === 'export' ? frameBytes * 8 : frameBytes * previewHighFrames;
    this.lowWatermark =
      mode === 'export' ? frameBytes * 4 : frameBytes * Math.max(2, Math.floor(previewHighFrames / 2));

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.length === 0 || this.ended) return;
      this.chunks.push(chunk);
      this.totalBuffered += chunk.length;
      this.flushWaiters();
      if (this.totalBuffered > this.maxBufferedBytes) {
        this.maxBufferedBytes = this.totalBuffered;
      }
      if (!this.stdoutPaused && !this.ended && this.totalBuffered >= this.highWatermark) {
        this.stdoutPaused = true;
        proc.stdout?.pause();
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (this.stderrText.length < 4096) {
        this.stderrText += chunk.toString('utf8');
      }
    });

    proc.on('error', (err) => {
      this.ended = true;
      this.rejectAll(err);
    });

    proc.on('close', (code) => {
      this.ended = true;
      this.exitCode = code;
      this.flushWaiters();
    });
  }

  get isClosed(): boolean {
    return this.ended && this.totalBuffered < this.frameBytes;
  }

  get isCleanEof(): boolean {
    return this.ended && !this.disposed && this.exitCode === 0 && this.totalBuffered < this.frameBytes;
  }

  get stderr(): string {
    return this.stderrText;
  }

  get bufferedBytes(): number {
    return this.totalBuffered;
  }

  get peakBufferedBytes(): number {
    return this.maxBufferedBytes;
  }

  private maybeResumeStdout(): void {
    if (this.stdoutPaused && !this.ended && this.totalBuffered <= this.lowWatermark) {
      this.stdoutPaused = false;
      this.proc.stdout?.resume();
    }
  }

  private popFrameBuffer(): Buffer | null {
    if (this.totalBuffered < this.frameBytes) return null;

    // Fast path: head chunk holds an exact whole frame at offset 0 (zero copy).
    const first = this.chunks[this.headIdx]!;
    if (this.headOffset === 0 && first.length === this.frameBytes) {
      this.headIdx += 1;
      this.totalBuffered -= this.frameBytes;
      if (this.headIdx >= 64) {
        this.chunks = this.chunks.slice(this.headIdx);
        this.headIdx = 0;
      }
      this.maybeResumeStdout();
      return first;
    }

    const out = Buffer.allocUnsafe(this.frameBytes);
    let copied = 0;
    while (copied < this.frameBytes && this.headIdx < this.chunks.length) {
      const head = this.chunks[this.headIdx]!;
      const avail = head.length - this.headOffset;
      const needed = this.frameBytes - copied;
      if (avail <= needed) {
        head.copy(out, copied, this.headOffset, head.length);
        copied += avail;
        this.headIdx += 1;
        this.headOffset = 0;
      } else {
        head.copy(out, copied, this.headOffset, this.headOffset + needed);
        this.headOffset += needed;
        copied += needed;
      }
    }
    this.totalBuffered -= this.frameBytes;
    if (this.headIdx >= 64) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
    this.maybeResumeStdout();
    return out;
  }

  private discardFrameBuffer(): boolean {
    if (this.totalBuffered < this.frameBytes) return false;
    let remaining = this.frameBytes;
    while (remaining > 0 && this.headIdx < this.chunks.length) {
      const head = this.chunks[this.headIdx]!;
      const avail = head.length - this.headOffset;
      if (avail <= remaining) {
        remaining -= avail;
        this.headIdx += 1;
        this.headOffset = 0;
      } else {
        this.headOffset += remaining;
        remaining = 0;
      }
    }
    this.totalBuffered -= this.frameBytes;
    if (this.headIdx >= 64) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
    this.maybeResumeStdout();
    return true;
  }

  private flushWaiters(): void {
    while (this.waiters.length > 0) {
      const w = this.waiters[0]!;
      if (w.discardOnly) {
        if (this.discardFrameBuffer()) {
          this.waiters.shift();
          clearTimeout(w.timer);
          w.resolve(Buffer.alloc(0));
          continue;
        }
      } else {
        const frame = this.popFrameBuffer();
        if (frame) {
          this.waiters.shift();
          clearTimeout(w.timer);
          w.resolve(frame);
          continue;
        }
      }
      if (this.ended) {
        this.waiters.shift();
        clearTimeout(w.timer);
        w.resolve(null);
        continue;
      }
      break;
    }
  }

  private rejectAll(err: Error): void {
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  readNextFrame(timeoutMs = 15_000): Promise<Buffer | null> {
    if (this.waiters.length === 0) {
      const immediate = this.popFrameBuffer();
      if (immediate) return Promise.resolve(immediate);
    }
    if (this.ended && this.totalBuffered < this.frameBytes) return Promise.resolve(null);

    return new Promise<Buffer | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`FFmpeg 解码读取帧超时 (${timeoutMs}ms): ${this.stderrText.slice(0, 300)}`));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer, discardOnly: false });
      this.flushWaiters();
    });
  }

  discardNextFrame(timeoutMs = 15_000): Promise<boolean> {
    if (this.waiters.length === 0 && this.discardFrameBuffer()) {
      return Promise.resolve(true);
    }
    if (this.ended && this.totalBuffered < this.frameBytes) return Promise.resolve(false);

    return new Promise<boolean>((resolve, reject) => {
      const wrappedResolve = (buf: Buffer | null) => resolve(buf !== null);
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`FFmpeg 解码跳帧超时 (${timeoutMs}ms): ${this.stderrText.slice(0, 300)}`));
      }, timeoutMs);
      this.waiters.push({ resolve: wrappedResolve, reject, timer, discardOnly: true });
      this.flushWaiters();
    });
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.ended = true;
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      clearTimeout(w.timer);
      w.resolve(null);
    }
    this.chunks = [];
    this.headIdx = 0;
    this.headOffset = 0;
    this.totalBuffered = 0;
    if (this.stdoutPaused) {
      this.stdoutPaused = false;
      this.proc.stdout?.resume();
    }
    try {
      this.proc.stdout?.destroy();
    } catch {
      // ignore
    }
    try {
      this.proc.stderr?.destroy();
    } catch {
      // ignore
    }
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      this.disposePromise = Promise.resolve();
      return this.disposePromise;
    }
    this.disposePromise = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 500);
      this.proc.once('close', done);
      try {
        if (!this.proc.killed) {
          this.proc.kill('SIGKILL');
        }
      } catch {
        done();
      }
    });
    return this.disposePromise;
  }
}

interface DecoderStreamPipe {
  pipeKey: string;
  assetId: string;
  srcPath: string;
  width: number;
  height: number;
  fps: number;
  pixelFormat: 'rgba' | 'nv12';
  colorSpace: ColorSpaceTag;
  colorRange: ColorRangeTag;
  frameStride: number;
  batchStartFrame: number;
  nextFrameIndex: number;
  lastUsedAt: number;
  lastSurface: DecodedFrameSurface | null;
  eofReached: boolean;
  reader: PipeFrameReader;
  hwMethod: HwDecodeMethod;
  inUse: number;
  /** Serialize reads on the same pipe so concurrent calls never scramble frame order. */
  tail: Promise<void>;
}

interface PendingStrideUpgrade {
  assetId: string;
  targetStride: number;
  handoffFrame: number;
  pixelFormat: 'rgba' | 'nv12';
  width: number;
  height: number;
  fps: number;
  cancelled: boolean;
  inFlightPipe: DecoderStreamPipe | null;
  readyPipe: DecoderStreamPipe | null;
}

function makeDecodeAbortError(message = '视频解码请求已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function awaitWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeDecodeAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(makeDecodeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

interface InFlightDecodeEntry {
  promise: Promise<DecodedFrameSurface>;
  pinned: boolean;
  signals: Set<AbortSignal>;
}

export class DualModeVideoDecodePool implements IVideoDecodePool {
  readonly mode: 'preview' | 'export';
  private readonly maxPreviewPipes: number;
  private readonly maxCacheBytes: number;
  private readonly cacheDir?: string;
  private readonly maxDecodeWidth?: number;
  private readonly maxDecodeHeight?: number;

  private ffmpegPathPromise: Promise<string>;
  private ffprobePathPromise: Promise<string>;
  private hwDecodePromise: Promise<HwDecodeMethod[]>;

  private readonly probeCache = new Map<string, Promise<MediaProbeResult>>();
  private readonly keyframeWarmupStarted = new Set<string>();
  private readonly swOnlyAssets = new Set<string>();
  private readonly assetGenerations = new Map<string, number>();
  private readonly gifCache = new Map<string, Promise<{ timing: GifTimingInfo; frames: RgbaSurface[] }>>();

  // LRU decoded frame cache (insertion order = LRU -> MRU; keys include format suffix so NV12 & RGBA never collide)
  private readonly frameCache = new Map<string, CacheEntry>();
  private cacheBytesUsed = 0;

  // In-flight request deduplication (with abort-refcounting so cancelling one prefetch never cancels a live caller)
  private readonly inFlight = new Map<string, InFlightDecodeEntry>();

  // Open persistent pipes (preview caps at maxPreviewPipes with O(1) LRU eviction; export keeps active cursors)
  private readonly openPipes = new Map<string, DecoderStreamPipe>();
  private readonly pendingStrideUpgrades = new Map<string, PendingStrideUpgrade>();
  private readonly pendingUpgradeTasks = new Set<Promise<void>>();
  private readonly pipeQueues = new Map<string, Promise<void>>();
  private readonly lastRequestByPipe = new Map<string, { frame: number; step: number }>();
  private readonly streamCursorSlots = new Map<
    string,
    Array<{ slotKey: string; lastFrame: number; lastSeq: number }>
  >();
  private cursorSeq = 0;
  private readonly pendingPipeDisposes = new Set<Promise<void>>();
  private readonly activeChildProcs = new Set<ChildProcess>();
  private readonly observedDecodeMethods = new Set<HwDecodeMethod>();
  private readonly observedDecodeFormats = new Set<'rgba' | 'nv12'>();
  private activePreviewDecodes = 0;
  private readonly previewDecodeWaiters: Array<() => void> = [];
  private disposed = false;

  private async withPreviewDecodeSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.mode !== 'preview') return fn();
    while (this.activePreviewDecodes >= this.maxPreviewPipes) {
      if (this.disposed) {
        throw new Error('VideoDecodePool 已释放。');
      }
      await new Promise<void>((resolve) => {
        this.previewDecodeWaiters.push(resolve);
      });
    }
    if (this.disposed) {
      throw new Error('VideoDecodePool 已释放。');
    }
    this.activePreviewDecodes += 1;
    try {
      return await fn();
    } finally {
      this.activePreviewDecodes = Math.max(0, this.activePreviewDecodes - 1);
      const next = this.previewDecodeWaiters.shift();
      next?.();
    }
  }

  private trackPipeDispose(pipe: DecoderStreamPipe): Promise<void> {
    const p = pipe.reader.dispose().catch(() => {});
    this.pendingPipeDisposes.add(p);
    void p.finally(() => {
      this.pendingPipeDisposes.delete(p);
    });
    return p;
  }

  private cancelPendingStrideUpgrade(pipeKey: string): void {
    const pending = this.pendingStrideUpgrades.get(pipeKey);
    if (!pending) return;
    pending.cancelled = true;
    this.pendingStrideUpgrades.delete(pipeKey);
    const ready = pending.readyPipe;
    const inFlight = pending.inFlightPipe;
    pending.readyPipe = null;
    pending.inFlightPipe = null;
    if (ready) {
      void this.trackPipeDispose(ready);
    }
    if (inFlight && inFlight !== ready) {
      void this.trackPipeDispose(inFlight);
    }
  }

  private startBackgroundStrideUpgrade(
    pipeKey: string,
    assetId: string,
    srcPath: string,
    handoffFrame: number,
    fps: number,
    width: number,
    height: number,
    srcWidth: number,
    srcHeight: number,
    srcFps: number,
    hwMethod: HwDecodeMethod,
    pixelFormat: 'rgba' | 'nv12',
    colorSpace: ColorSpaceTag,
    colorRange: ColorRangeTag,
    targetStride: number,
    genAtStart: number,
  ): void {
    this.cancelPendingStrideUpgrade(pipeKey);
    const pending: PendingStrideUpgrade = {
      assetId,
      targetStride,
      handoffFrame,
      pixelFormat,
      width,
      height,
      fps,
      cancelled: false,
      inFlightPipe: null,
      readyPipe: null,
    };
    this.pendingStrideUpgrades.set(pipeKey, pending);

    const task = (async () => {
      let warmPipe: DecoderStreamPipe | null = null;
      try {
        warmPipe = await this.openVideoPipe(
          pipeKey,
          assetId,
          srcPath,
          handoffFrame,
          fps,
          width,
          height,
          srcWidth,
          srcHeight,
          srcFps,
          hwMethod,
          pixelFormat,
          colorSpace,
          colorRange,
          targetStride,
          true,
        );
        if (pending.cancelled || this.disposed || this.getAssetGen(assetId) !== genAtStart) {
          await this.trackPipeDispose(warmPipe);
          if (this.pendingStrideUpgrades.get(pipeKey) === pending) {
            this.pendingStrideUpgrades.delete(pipeKey);
          }
          return;
        }
        // Expose inFlightPipe so immediate cancellation (e.g. rapid J/K/L mashing or seek)
        // terminates the FFmpeg child process immediately instead of waiting for frame 1.
        pending.inFlightPipe = warmPipe;
        const firstBuf = await warmPipe.reader.readNextFrame();
        pending.inFlightPipe = null;
        if (
          !firstBuf ||
          pending.cancelled ||
          this.disposed ||
          this.getAssetGen(assetId) !== genAtStart
        ) {
          await this.trackPipeDispose(warmPipe);
          if (this.pendingStrideUpgrades.get(pipeKey) === pending) {
            this.pendingStrideUpgrades.delete(pipeKey);
          }
          return;
        }
        this.observedDecodeMethods.add(warmPipe.hwMethod);
        this.observedDecodeFormats.add(warmPipe.pixelFormat);
        const firstSurf: DecodedFrameSurface =
          warmPipe.pixelFormat === 'nv12'
            ? ({
                format: 'nv12',
                width,
                height,
                data: new Uint8Array(firstBuf.buffer, firstBuf.byteOffset, firstBuf.byteLength),
                colorSpace: warmPipe.colorSpace,
                colorRange: warmPipe.colorRange,
              } satisfies Nv12Surface)
            : ({
                width,
                height,
                data: new Uint8Array(firstBuf.buffer, firstBuf.byteOffset, firstBuf.byteLength),
                premultiplied: false,
              } satisfies RgbaSurface);
        warmPipe.lastSurface = firstSurf;
        this.putCache(
          `${assetId}:${srcPath}:${warmPipe.nextFrameIndex}:${warmPipe.pixelFormat}`,
          assetId,
          firstSurf,
        );
        warmPipe.nextFrameIndex += warmPipe.frameStride;
        // Double-check cancellation right before publishing readyPipe
        if (pending.cancelled || this.disposed || this.getAssetGen(assetId) !== genAtStart) {
          await this.trackPipeDispose(warmPipe);
          if (this.pendingStrideUpgrades.get(pipeKey) === pending) {
            this.pendingStrideUpgrades.delete(pipeKey);
          }
          return;
        }
        pending.readyPipe = warmPipe;
      } catch {
        pending.inFlightPipe = null;
        if (warmPipe) {
          await this.trackPipeDispose(warmPipe);
        }
        if (this.pendingStrideUpgrades.get(pipeKey) === pending) {
          this.pendingStrideUpgrades.delete(pipeKey);
        }
      }
    })();
    this.pendingUpgradeTasks.add(task);
    void task.finally(() => {
      this.pendingUpgradeTasks.delete(task);
    });
  }

  private touchPipe(pipeKey: string, pipe: DecoderStreamPipe): void {
    pipe.lastUsedAt = Date.now();
    if (this.openPipes.get(pipeKey) === pipe) {
      this.openPipes.delete(pipeKey);
      this.openPipes.set(pipeKey, pipe);
    }
  }

  private recordCacheHitOnCursorSlot(
    basePipeKey: string,
    safeFrame: number,
    strideHint?: number,
  ): void {
    const slots = this.streamCursorSlots.get(basePipeKey);
    if (!slots || slots.length === 0) return;
    const explicitStride =
      this.mode === 'preview' &&
      typeof strideHint === 'number' &&
      Number.isFinite(strideHint) &&
      strideHint >= 2
        ? Math.max(1, Math.min(16, Math.round(strideHint)))
        : 1;
    const slotWindow = Math.max(24, explicitStride * 4);
    let best: { slotKey: string; lastFrame: number; lastSeq: number } | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const s of slots) {
      const d = Math.abs(safeFrame - s.lastFrame);
      if (d <= slotWindow && d < bestDist) {
        best = s;
        bestDist = d;
      }
    }
    if (best) {
      best.lastFrame = safeFrame;
      best.lastSeq = ++this.cursorSeq;
    }
  }

  private selectStreamPipeKey(
    basePipeKey: string,
    safeFrame: number,
    explicitStride: number,
  ): string {
    const slotWindow = Math.max(24, explicitStride * 4);
    const busyCloseWindow = Math.max(6, explicitStride * 2);
    const forwardReuseWindow = Math.min(150, Math.max(90, explicitStride * 12));
    const isSlotBusy = (slotKey: string) =>
      this.pipeQueues.has(slotKey) || (this.openPipes.get(slotKey)?.inUse ?? 0) > 0;
    const idleSlotDistance = (s: { slotKey: string; lastFrame: number }): number => {
      let best = Math.abs(safeFrame - s.lastFrame);
      const p = this.openPipes.get(s.slotKey);
      if (p && (!p.reader.isClosed || p.eofReached || p.reader.isCleanEof)) {
        if (safeFrame < p.batchStartFrame) {
          best = Math.min(best, p.batchStartFrame - safeFrame);
        }
      }
      return best;
    };

    let slots = this.streamCursorSlots.get(basePipeKey);
    if (!slots || slots.length === 0) {
      const slot = { slotKey: `${basePipeKey}#0`, lastFrame: safeFrame, lastSeq: ++this.cursorSeq };
      this.streamCursorSlots.set(basePipeKey, [slot]);
      return slot.slotKey;
    }

    if (slots.length === 1) {
      const s0 = slots[0]!;
      const delta = safeFrame - s0.lastFrame;
      const busy0 = isSlotBusy(s0.slotKey);
      const pipe0 = this.openPipes.get(s0.slotKey);
      const stayOnZero =
        delta === 0 ||
        (busy0 && delta > 0 && delta <= busyCloseWindow) ||
        (!busy0 && idleSlotDistance(s0) <= slotWindow) ||
        (!busy0 &&
          delta > 0 &&
          delta <= forwardReuseWindow &&
          Boolean(pipe0 && (!pipe0.reader.isClosed || pipe0.eofReached || pipe0.reader.isCleanEof)));
      if (stayOnZero) {
        s0.lastFrame = safeFrame;
        s0.lastSeq = ++this.cursorSeq;
        return s0.slotKey;
      }
      const s1 = { slotKey: `${basePipeKey}#1`, lastFrame: safeFrame, lastSeq: ++this.cursorSeq };
      slots.push(s1);
      return s1.slotKey;
    }

    let bestForward: { slot: { slotKey: string; lastFrame: number; lastSeq: number }; delta: number } | null = null;
    for (const s of slots) {
      const delta = safeFrame - s.lastFrame;
      if (delta < 0) continue;
      const maxD = isSlotBusy(s.slotKey) ? busyCloseWindow : slotWindow;
      if (delta <= maxD && (!bestForward || delta < bestForward.delta)) {
        bestForward = { slot: s, delta };
      }
    }
    if (bestForward) {
      bestForward.slot.lastFrame = safeFrame;
      bestForward.slot.lastSeq = ++this.cursorSeq;
      return bestForward.slot.slotKey;
    }

    let bestReverse: { slot: { slotKey: string; lastFrame: number; lastSeq: number }; absDelta: number } | null = null;
    for (const s of slots) {
      if (isSlotBusy(s.slotKey)) continue;
      const absDelta = idleSlotDistance(s);
      if (absDelta <= slotWindow && (!bestReverse || absDelta < bestReverse.absDelta)) {
        bestReverse = { slot: s, absDelta };
      }
    }
    if (bestReverse) {
      bestReverse.slot.lastFrame = safeFrame;
      bestReverse.slot.lastSeq = ++this.cursorSeq;
      return bestReverse.slot.slotKey;
    }

    const idleSlots = slots.filter((s) => !isSlotBusy(s.slotKey));
    const pool = idleSlots.length > 0 ? idleSlots : slots;
    let victim = pool[0]!;
    for (let i = 1; i < pool.length; i += 1) {
      if (pool[i]!.lastSeq < victim.lastSeq) victim = pool[i]!;
    }
    victim.lastFrame = safeFrame;
    victim.lastSeq = ++this.cursorSeq;
    return victim.slotKey;
  }

  private enqueuePipeTask<T>(pipeKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pipeQueues.get(pipeKey) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.pipeQueues.set(pipeKey, tail);
    tail.finally(() => {
      if (this.pipeQueues.get(pipeKey) === tail) {
        this.pipeQueues.delete(pipeKey);
      }
    });
    return run;
  }

  constructor(opts: VideoDecodePoolOptions) {
    this.mode = opts.mode;
    this.maxPreviewPipes = Math.max(1, opts.maxPreviewPipes ?? DEFAULT_MAX_PREVIEW_PIPES);
    const defaultCache =
      opts.mode === 'export' ? DEFAULT_MAX_EXPORT_CACHE_BYTES : DEFAULT_MAX_CACHE_BYTES;
    this.maxCacheBytes = Math.max(8 * 1024 * 1024, opts.maxCacheBytes ?? defaultCache);
    this.cacheDir = opts.cacheDir;
    this.maxDecodeWidth = opts.maxDecodeWidth;
    this.maxDecodeHeight = opts.maxDecodeHeight;

    const adapter = getPlatformAdapter();
    this.ffmpegPathPromise = opts.ffmpegPath
      ? Promise.resolve(opts.ffmpegPath)
      : adapter.findFfmpeg();
    this.ffprobePathPromise = opts.ffprobePath
      ? Promise.resolve(opts.ffprobePath)
      : adapter.findFfprobe();
    this.hwDecodePromise = opts.hwDecode
      ? Promise.resolve(opts.hwDecode)
      : probeHwPolicy()
          .then((p) => p.hwDecode)
          .catch(() => ['none'] as HwDecodeMethod[]);
  }

  private touchCache(key: string): DecodedFrameSurface | undefined {
    const entry = this.frameCache.get(key);
    if (!entry) return undefined;
    this.frameCache.delete(key);
    this.frameCache.set(key, entry);
    return entry.surface;
  }

  private putCache(key: string, assetId: string, surface: DecodedFrameSurface): void {
    const existing = this.frameCache.get(key);
    if (existing) {
      this.cacheBytesUsed -= existing.bytes;
      this.frameCache.delete(key);
    }
    const bytes = surface.data.byteLength;
    while (this.cacheBytesUsed + bytes > this.maxCacheBytes && this.frameCache.size > 0) {
      const oldestKey = this.frameCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.frameCache.get(oldestKey)!;
      this.frameCache.delete(oldestKey);
      this.cacheBytesUsed -= oldest.bytes;
    }
    this.frameCache.set(key, { key, assetId, surface, bytes });
    this.cacheBytesUsed += bytes;
  }

  private getMeta(srcPath: string, fps: number): Promise<MediaProbeResult> {
    const normalized = getPlatformAdapter().normalizePath(srcPath);
    let p = this.probeCache.get(normalized);
    if (p) {
      this.probeCache.delete(normalized);
      this.probeCache.set(normalized, p);
      return p;
    }
    while (this.probeCache.size >= MAX_PROBE_CACHE_ENTRIES) {
      const oldestKey = this.probeCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.probeCache.delete(oldestKey);
    }
    p = this.ffprobePathPromise
      .then((ffprobe) => probeMedia(normalized, fps, ffprobe))
      .catch((err) => {
        this.probeCache.delete(normalized);
        throw err;
      });
    this.probeCache.set(normalized, p);
    return p;
  }

  private warmupKeyframes(srcPath: string): void {
    if (!this.cacheDir || this.keyframeWarmupStarted.has(srcPath)) return;
    while (this.keyframeWarmupStarted.size >= MAX_KEYFRAME_WARMUP_ENTRIES) {
      const oldest = this.keyframeWarmupStarted.values().next().value;
      if (oldest === undefined) break;
      this.keyframeWarmupStarted.delete(oldest);
    }
    this.keyframeWarmupStarted.add(srcPath);
    this.ffprobePathPromise
      .then((ffprobe) => probeKeyframes(srcPath, this.cacheDir, ffprobe))
      .catch(() => {});
  }

  private computeOutputDims(srcW: number, srcH: number): { width: number; height: number } {
    let width = Math.max(2, Math.round(srcW));
    let height = Math.max(2, Math.round(srcH));
    if (this.maxDecodeWidth && width > this.maxDecodeWidth) {
      const ratio = this.maxDecodeWidth / width;
      width = this.maxDecodeWidth;
      height = Math.max(2, Math.round(height * ratio));
    }
    if (this.maxDecodeHeight && height > this.maxDecodeHeight) {
      const ratio = this.maxDecodeHeight / height;
      height = this.maxDecodeHeight;
      width = Math.max(2, Math.round(width * ratio));
    }
    // Keep even dims for clean scaling
    width = Math.max(2, width & ~1);
    height = Math.max(2, height & ~1);
    return { width, height };
  }

  private evictOldestPreviewPipeIfNeeded(
    protectKey?: string,
    maxAllowed = this.maxPreviewPipes,
  ): void {
    if (this.mode !== 'preview') return;
    const cap = Math.max(0, maxAllowed);
    while (this.openPipes.size > cap) {
      let victimKey: string | null = null;
      let victimPipe: DecoderStreamPipe | null = null;
      for (const [key, pipe] of this.openPipes.entries()) {
        if (key === protectKey || pipe.inUse > 0) continue;
        victimKey = key;
        victimPipe = pipe;
        break;
      }
      if (!victimKey || !victimPipe) break;
      this.cancelPendingStrideUpgrade(victimKey);
      this.openPipes.delete(victimKey);
      void this.trackPipeDispose(victimPipe);
    }
  }

  private async openVideoPipe(
    pipeKey: string,
    assetId: string,
    srcPath: string,
    startFrame: number,
    fps: number,
    width: number,
    height: number,
    srcWidth: number,
    srcHeight: number,
    srcFps: number,
    hwMethod: HwDecodeMethod,
    pixelFormat: 'rgba' | 'nv12',
    colorSpace: ColorSpaceTag,
    colorRange: ColorRangeTag,
    frameStride = 1,
    skipEvict = false,
  ): Promise<DecoderStreamPipe> {
    if (!skipEvict) {
      this.evictOldestPreviewPipeIfNeeded(pipeKey, this.maxPreviewPipes - 1);
    }
    const ffmpegPath = await this.ffmpegPathPromise;
    if (this.disposed) {
      throw new Error('VideoDecodePool 已释放。');
    }
    const seekSec = Math.max(0, startFrame / Math.max(1, fps));
    const safeStride =
      this.mode === 'preview' && Number.isFinite(frameStride)
        ? Math.max(1, Math.min(16, Math.round(frameStride)))
        : 1;

    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    const vfParts: string[] = [];
    if (pixelFormat === 'nv12' && hwMethod === 'd3d11va') {
      args.push('-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11');
      if (safeStride === 1) {
        vfParts.push('hwdownload', 'format=nv12');
      }
    } else if (hwMethod !== 'none') {
      args.push('-hwaccel', hwMethod);
    }
    if (seekSec > 0) {
      args.push('-ss', seekSec.toFixed(6));
    }
    args.push('-i', srcPath, '-an', '-sn', '-dn');

    if (Math.abs(srcFps - fps) >= 0.05) {
      vfParts.push(`fps=${fps}`);
    }
    if (safeStride > 1) {
      // Decimate skipped frames BEFORE hwdownload / scale / stdout pipe so GPU-decoded skipped
      // frames never cross PCIe or Node buffers during 2x/4x/8x or reverse batch preview.
      vfParts.push(`select='not(mod(n,${safeStride}))'`);
      if (pixelFormat === 'nv12' && hwMethod === 'd3d11va') {
        vfParts.push('hwdownload', 'format=nv12');
      }
    }
    if (srcWidth !== width || srcHeight !== height) {
      vfParts.push(`scale=${width}:${height}`);
    }
    if (vfParts.length > 0) {
      args.push('-vf', vfParts.join(','));
    }
    if (safeStride > 1) {
      args.push('-fps_mode', 'passthrough');
    }
    args.push('-f', 'rawvideo', '-pix_fmt', pixelFormat, 'pipe:1');

    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.activeChildProcs.add(proc);
    const untrack = () => {
      this.activeChildProcs.delete(proc);
    };
    proc.once('close', untrack);
    proc.once('error', untrack);
    const frameBytes =
      pixelFormat === 'nv12' ? Math.floor((width * height * 3) / 2) : width * height * 4;
    const reader = new PipeFrameReader(proc, frameBytes, this.mode);

    return {
      pipeKey,
      assetId,
      srcPath,
      width,
      height,
      fps,
      pixelFormat,
      colorSpace,
      colorRange,
      frameStride: safeStride,
      batchStartFrame: startFrame,
      nextFrameIndex: startFrame,
      lastUsedAt: Date.now(),
      lastSurface: null,
      eofReached: false,
      reader,
      hwMethod,
      inUse: 0,
      tail: Promise.resolve(),
    };
  }

  private async decodeSingleImage(
    srcPath: string,
    width: number,
    height: number,
    srcWidth: number,
    srcHeight: number,
  ): Promise<RgbaSurface> {
    const ffmpegPath = await this.ffmpegPathPromise;
    if (this.disposed) {
      throw new Error('VideoDecodePool 已释放。');
    }
    const frameBytes = width * height * 4;
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-i',
      srcPath,
      '-frames:v',
      '1',
    ];
    if (srcWidth !== width || srcHeight !== height) {
      args.push('-vf', `scale=${width}:${height}`);
    }
    args.push('-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1');
    const rawBuf = await new Promise<Buffer>((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.activeChildProcs.add(proc);
      const chunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.activeChildProcs.delete(proc);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          proc.stdout?.destroy();
          proc.stderr?.destroy();
          if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
            proc.kill('SIGKILL');
          }
        } catch {
          // ignore
        }
        reject(new Error(`静态图解码超时 (${SINGLE_IMAGE_DECODE_TIMEOUT_MS}ms)`));
      }, SINGLE_IMAGE_DECODE_TIMEOUT_MS);

      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.stderr.on('data', (c: Buffer) => errChunks.push(c));
      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        const merged = Buffer.concat(chunks);
        if (code !== 0 && merged.length < frameBytes) {
          reject(new Error(`静态图解码失败: ${Buffer.concat(errChunks).toString('utf8')}`));
          return;
        }
        resolve(merged);
      });
    });

    const data = new Uint8Array(frameBytes);
    rawBuf.copy(data, 0, 0, Math.min(frameBytes, rawBuf.length));
    return { width, height, data, premultiplied: false };
  }

  private getAssetGen(assetId: string): number {
    return this.assetGenerations.get(assetId) ?? 0;
  }

  private async getGifFrame(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
  ): Promise<RgbaSurface> {
    const gifKey = `${assetId}::${srcPath}`;
    let p = this.gifCache.get(gifKey);
    if (p) {
      this.gifCache.delete(gifKey);
      this.gifCache.set(gifKey, p);
    } else {
      while (this.gifCache.size >= MAX_GIF_CACHE_ENTRIES) {
        const oldestKey = this.gifCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.gifCache.delete(oldestKey);
      }
      p = this.ffmpegPathPromise
        .then((ffmpeg) => decodeGifFrames(srcPath, ffmpeg))
        .catch((err) => {
          this.gifCache.delete(gifKey);
          throw err;
        });
      this.gifCache.set(gifKey, p);
    }
    const decoded = await p;
    const timeMs = (Math.max(0, frameIndex) / Math.max(1, fps)) * 1000;
    const idx = gifFrameIndexAtTimeMs(decoded.timing, timeMs);
    return decoded.frames[idx] ?? decoded.frames[decoded.frames.length - 1]!;
  }

  async getFrame(
    assetId: string,
    rawSrcPath: string,
    frameIndex: number,
    fps = 30,
  ): Promise<RgbaSurface> {
    const surface = await this.getFrameSurface(assetId, rawSrcPath, frameIndex, fps, 'rgba');
    if (isNv12Surface(surface)) {
      throw new Error('Unexpected NV12 surface returned for RGBA request');
    }
    return surface;
  }

  async getFrameSurface(
    assetId: string,
    rawSrcPath: string,
    frameIndex: number,
    fps = 30,
    preferredFormat: 'rgba' | 'nv12' = 'rgba',
    opts?: { strideHint?: number; signal?: AbortSignal },
  ): Promise<DecodedFrameSurface> {
    if (this.disposed) {
      throw new Error('VideoDecodePool 已释放。');
    }
    const signal = opts?.signal;
    if (signal?.aborted) {
      throw makeDecodeAbortError();
    }
    const adapter = getPlatformAdapter();
    const srcPath = adapter.normalizePath(rawSrcPath);
    if (!existsSync(srcPath)) {
      throw new Error(`视频/图像源文件不存在: ${srcPath}`);
    }

    const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
    const safeFrame = Math.max(0, Math.floor(frameIndex));
    const ext = path.extname(srcPath).toLowerCase();

    if (ext === '.gif') {
      return this.getGifFrame(assetId, srcPath, safeFrame, safeFps);
    }

    const isStaticImage = IMAGE_EXTS.has(ext);
    const cacheKey = isStaticImage
      ? `${assetId}:${srcPath}:static:rgba`
      : `${assetId}:${srcPath}:${safeFrame}:${preferredFormat}`;
    const hit = this.touchCache(cacheKey);
    if (hit) {
      if (!isStaticImage) {
        this.recordCacheHitOnCursorSlot(
          `${assetId}::${srcPath}::${preferredFormat}`,
          safeFrame,
          opts?.strideHint,
        );
      }
      return hit;
    }

    const existingFlight = this.inFlight.get(cacheKey);
    if (existingFlight) {
      if (!signal) {
        existingFlight.pinned = true;
      } else {
        existingFlight.signals.add(signal);
      }
      return awaitWithAbortSignal(existingFlight.promise, signal);
    }

    const genAtStart = this.getAssetGen(assetId);
    const flightEntry: InFlightDecodeEntry = {
      promise: Promise.resolve(undefined as unknown as DecodedFrameSurface),
      pinned: !signal,
      signals: signal ? new Set<AbortSignal>([signal]) : new Set<AbortSignal>(),
    };
    const isFlightAborted = (): boolean => {
      if (flightEntry.pinned || flightEntry.signals.size === 0) return false;
      for (const s of flightEntry.signals) {
        if (!s.aborted) return false;
      }
      return true;
    };

    const task = (async (): Promise<DecodedFrameSurface> => {
      if (isFlightAborted()) throw makeDecodeAbortError();
      const meta = await this.getMeta(srcPath, safeFps);
      if (isFlightAborted()) throw makeDecodeAbortError();
      const srcWidth = meta.width ?? 1920;
      const srcHeight = meta.height ?? 1080;
      const srcFps = meta.fps ?? safeFps;
      const { width, height } = this.computeOutputDims(srcWidth, srcHeight);

      if (isStaticImage || meta.kind === 'image') {
        const imageCacheKey = `${assetId}:${srcPath}:static:rgba`;
        const imageHit = this.touchCache(imageCacheKey);
        if (imageHit) return imageHit;
        const surf = await this.decodeSingleImage(srcPath, width, height, srcWidth, srcHeight);
        if (this.getAssetGen(assetId) === genAtStart) {
          this.putCache(imageCacheKey, assetId, surf);
        }
        return surf;
      }

      if (meta.kind === 'gif') {
        return this.getGifFrame(assetId, srcPath, safeFrame, safeFps);
      }

      if (this.mode === 'preview') {
        this.warmupKeyframes(srcPath);
      }

      const canNv12 =
        preferredFormat === 'nv12' &&
        width % 2 === 0 &&
        height % 2 === 0 &&
        !hasAlphaPixFmt(meta.pixFmt);
      const actualFormat: 'rgba' | 'nv12' = canNv12 ? 'nv12' : 'rgba';
      const actualCacheKey = `${assetId}:${srcPath}:${safeFrame}:${actualFormat}`;
      const colorSpace = mapColorSpaceTag(meta.colorSpace);
      const colorRange = mapColorRangeTag(meta.colorRange);

      const basePipeKey = `${assetId}::${srcPath}::${actualFormat}`;
      const hwCandidates = await this.hwDecodePromise;
      if (isFlightAborted()) throw makeDecodeAbortError();
      const preferredHw: HwDecodeMethod = this.swOnlyAssets.has(basePipeKey)
        ? 'none'
        : (hwCandidates[0] ?? 'none');

      const explicitStride =
        this.mode === 'preview' &&
        typeof opts?.strideHint === 'number' &&
        Number.isFinite(opts.strideHint) &&
        opts.strideHint >= 2
          ? Math.max(1, Math.min(16, Math.round(opts.strideHint)))
          : 1;
      const pipeKey = this.selectStreamPipeKey(basePipeKey, safeFrame, explicitStride);

      return this.enqueuePipeTask(pipeKey, () => {
        if (isFlightAborted()) {
          throw makeDecodeAbortError();
        }
        return this.withPreviewDecodeSlot(async () => {
          if (isFlightAborted()) {
            throw makeDecodeAbortError();
          }
          const queuedHit = this.touchCache(actualCacheKey);
          if (queuedHit) return queuedHit;

          let effectiveStride = explicitStride;
          let requestDelta = 0;
          if (this.mode === 'preview') {
            const prevReq = this.lastRequestByPipe.get(pipeKey);
            requestDelta = prevReq ? safeFrame - prevReq.frame : 0;
            if (
              effectiveStride === 1 &&
              prevReq &&
              requestDelta >= 2 &&
              requestDelta <= 16 &&
              requestDelta === prevReq.step
            ) {
              effectiveStride = requestDelta;
            }
            this.lastRequestByPipe.set(pipeKey, { frame: safeFrame, step: requestDelta });
          }

          const maxForwardStep =
            this.mode === 'export'
              ? 24
              : effectiveStride === 1
                ? Math.min(150, Math.max(90, Math.round(safeFps * 4)))
                : Math.min(64, Math.max(36, Math.round(safeFps * 1.5)));

          const effectiveHw: HwDecodeMethod = this.swOnlyAssets.has(basePipeKey) ? 'none' : preferredHw;

          const decodeViaPipe = async (hwMethod: HwDecodeMethod): Promise<DecodedFrameSurface> => {
            let pipe = this.openPipes.get(pipeKey);
            const pendingUpgrade = this.pendingStrideUpgrades.get(pipeKey);
            if (pendingUpgrade) {
              // Once requests step at targetStride, verify the pre-warmed pipe matches the stream's
              // actual stride phase (prevents a non-grid-aligned transition frame from stranding the upgrade).
              const phaseMismatch =
                requestDelta === pendingUpgrade.targetStride &&
                (pendingUpgrade.handoffFrame - safeFrame) % pendingUpgrade.targetStride !== 0;
              const upgradeStillMatches =
                this.mode === 'preview' &&
                !phaseMismatch &&
                pendingUpgrade.targetStride === effectiveStride &&
                pendingUpgrade.pixelFormat === actualFormat &&
                pendingUpgrade.width === width &&
                pendingUpgrade.height === height &&
                Math.abs(pendingUpgrade.fps - safeFps) < 1e-4 &&
                safeFrame <= pendingUpgrade.handoffFrame + maxForwardStep &&
                (!pipe || safeFrame >= pipe.nextFrameIndex);
              if (!upgradeStillMatches) {
                this.cancelPendingStrideUpgrade(pipeKey);
              } else if (pendingUpgrade.readyPipe) {
                const warmPipe = pendingUpgrade.readyPipe;
                const warmAligned =
                  !warmPipe.reader.isClosed &&
                  safeFrame >= warmPipe.nextFrameIndex &&
                  safeFrame - warmPipe.nextFrameIndex <= maxForwardStep &&
                  (safeFrame - warmPipe.nextFrameIndex) % warmPipe.frameStride === 0;
                if (warmAligned) {
                  // Zero-stall atomic handoff: adopt the pre-warmed GPU-select pipe
                  // and dispose the lower-stride pipe asynchronously.
                  pendingUpgrade.readyPipe = null;
                  this.pendingStrideUpgrades.delete(pipeKey);
                  if (pipe && pipe !== warmPipe) {
                    this.openPipes.delete(pipeKey);
                    void this.trackPipeDispose(pipe);
                  }
                  pipe = warmPipe;
                  this.openPipes.set(pipeKey, pipe);
                  this.evictOldestPreviewPipeIfNeeded(pipeKey, this.maxPreviewPipes);
                } else if (safeFrame >= warmPipe.nextFrameIndex) {
                  // Playhead reached or passed the ready pipe out of phase; discard and re-align.
                  this.cancelPendingStrideUpgrade(pipeKey);
                }
              }
            }

            const strideAligned =
              Boolean(pipe) &&
              (pipe!.frameStride <= 1 ||
                (safeFrame >= pipe!.nextFrameIndex &&
                  (safeFrame - pipe!.nextFrameIndex) % pipe!.frameStride === 0));
            const canReuse =
              pipe &&
              (!pipe.reader.isClosed ||
                ((pipe.eofReached || pipe.reader.isCleanEof) && pipe.lastSurface !== null)) &&
              pipe.pixelFormat === actualFormat &&
              pipe.width === width &&
              pipe.height === height &&
              Math.abs(pipe.fps - safeFps) < 1e-4 &&
              strideAligned &&
              safeFrame >= pipe.nextFrameIndex &&
              safeFrame - pipe.nextFrameIndex <= maxForwardStep;

            // When reusing a warm lower-stride pipe (e.g. paused/1x -> 2x/4x/8x or 2x -> 4x -> 8x)
            // on ANY resolution (including <= 1080p), keep serving the current frame with zero stall
            // while pre-warming a GPU-select replacement pipe ahead of the playhead.
            if (
              canReuse &&
              this.mode === 'preview' &&
              effectiveStride > pipe!.frameStride &&
              effectiveStride >= 2 &&
              !this.pendingStrideUpgrades.has(pipeKey)
            ) {
              const handoffFrame = safeFrame + effectiveStride * 6;
              const totalClipFrames =
                meta.durationSec && meta.durationSec > 0
                  ? Math.floor(meta.durationSec * safeFps)
                  : Number.POSITIVE_INFINITY;
              if (handoffFrame < totalClipFrames) {
                this.startBackgroundStrideUpgrade(
                  pipeKey,
                  assetId,
                  srcPath,
                  handoffFrame,
                  safeFps,
                  width,
                  height,
                  srcWidth,
                  srcHeight,
                  srcFps,
                  hwMethod,
                  actualFormat,
                  colorSpace,
                  colorRange,
                  effectiveStride,
                  genAtStart,
                );
              }
            }

            let isReverseBatchOpen = false;
            if (!canReuse) {
              this.cancelPendingStrideUpgrade(pipeKey);
              const revCandidateStep = pipe
                ? pipe.batchStartFrame > safeFrame
                  ? pipe.batchStartFrame - safeFrame
                  : pipe.nextFrameIndex - pipe.frameStride - safeFrame
                : 0;
              const revStride =
                explicitStride > 1
                  ? explicitStride
                  : revCandidateStep >= 2 && revCandidateStep <= 16
                    ? revCandidateStep
                    : 1;
              const maxReverseGap = Math.max(24, revStride * 4);
              const isNearReverseStep =
                this.mode === 'preview' &&
                Boolean(pipe) &&
                (!pipe!.reader.isClosed || pipe!.eofReached || pipe!.reader.isCleanEof) &&
                ((safeFrame < pipe!.batchStartFrame &&
                  pipe!.batchStartFrame - safeFrame <= maxReverseGap) ||
                  (safeFrame < pipe!.nextFrameIndex &&
                    pipe!.nextFrameIndex - safeFrame <= maxReverseGap));

              let openStartFrame = safeFrame;
              let openStride = this.mode === 'preview' ? effectiveStride : 1;
              if (isNearReverseStep) {
                const batchFrames = revStride === 1 ? 16 : 10;
                const stepsBack = Math.min(batchFrames - 1, Math.floor(safeFrame / revStride));
                openStartFrame = safeFrame - stepsBack * revStride;
                openStride = revStride;
              }
              isReverseBatchOpen = openStartFrame < safeFrame;
              if (pipe) {
                this.openPipes.delete(pipeKey);
                await this.trackPipeDispose(pipe);
              }
              if (isFlightAborted()) {
                throw makeDecodeAbortError();
              }
              if (this.disposed || this.getAssetGen(assetId) !== genAtStart) {
                throw new Error(`视频解码已取消 (${assetId})`);
              }
              pipe = await this.openVideoPipe(
                pipeKey,
                assetId,
                srcPath,
                openStartFrame,
                safeFps,
                width,
                height,
                srcWidth,
                srcHeight,
                srcFps,
                hwMethod,
                actualFormat,
                colorSpace,
                colorRange,
                openStride,
              );
              if (this.disposed || this.getAssetGen(assetId) !== genAtStart) {
                await this.trackPipeDispose(pipe);
                throw new Error(`视频解码已取消 (${assetId})`);
              }
              const superseded = this.openPipes.get(pipeKey);
              if (superseded && superseded !== pipe) {
                this.openPipes.delete(pipeKey);
                await this.trackPipeDispose(superseded);
              }
              this.openPipes.set(pipeKey, pipe);
              this.evictOldestPreviewPipeIfNeeded(pipeKey, this.maxPreviewPipes);
            }

            const activePipe = pipe!;
            activePipe.inUse += 1;
            this.touchPipe(pipeKey, activePipe);
            let resultSurface: DecodedFrameSurface | null = null;
            let pipeFailure: Error | null = null;

            const runStep = activePipe.tail.then(async () => {
              this.touchPipe(pipeKey, activePipe);
              while (activePipe.nextFrameIndex <= safeFrame) {
                if (activePipe.eofReached && activePipe.lastSurface !== null) {
                  if (!this.disposed && this.getAssetGen(assetId) === genAtStart) {
                    this.putCache(
                      `${assetId}:${srcPath}:${activePipe.nextFrameIndex}:${activePipe.pixelFormat}`,
                      assetId,
                      activePipe.lastSurface,
                    );
                  }
                  if (activePipe.nextFrameIndex === safeFrame) {
                    resultSurface = activePipe.lastSurface;
                  }
                  activePipe.nextFrameIndex += activePipe.frameStride;
                  continue;
                }
                // Zero-copy discard skipped intermediate frames during fast forward stepping (2x/4x/8x)
                // when we already have a lastSurface for EOF hold. In preview mode keep small 1x gaps
                // (<=24 frames) cached in RAM so close same-asset overlaps/transitions hit cache.
                const skipGapThreshold =
                  this.mode === 'preview'
                    ? effectiveStride <= 1 && activePipe.frameStride <= 1
                      ? 24
                      : 0
                    : activePipe.frameStride;
                if (
                  !isReverseBatchOpen &&
                  activePipe.lastSurface !== null &&
                  safeFrame - activePipe.nextFrameIndex > skipGapThreshold
                ) {
                  const ok = await activePipe.reader.discardNextFrame();
                  if (!ok) {
                    activePipe.eofReached = true;
                    if (!this.disposed && this.getAssetGen(assetId) === genAtStart) {
                      this.putCache(
                        `${assetId}:${srcPath}:${safeFrame}:${activePipe.pixelFormat}`,
                        assetId,
                        activePipe.lastSurface,
                      );
                    }
                    resultSurface = activePipe.lastSurface;
                    activePipe.nextFrameIndex = safeFrame + activePipe.frameStride;
                    return;
                  }
                  activePipe.nextFrameIndex += activePipe.frameStride;
                  continue;
                }
                const buf = await activePipe.reader.readNextFrame();
                if (!buf) {
                  if (activePipe.lastSurface) {
                    // Past EOF: hold last valid decoded frame cleanly instead of failing.
                    activePipe.eofReached = true;
                    if (!this.disposed && this.getAssetGen(assetId) === genAtStart) {
                      this.putCache(
                        `${assetId}:${srcPath}:${safeFrame}:${activePipe.pixelFormat}`,
                        assetId,
                        activePipe.lastSurface,
                      );
                    }
                    resultSurface = activePipe.lastSurface;
                    activePipe.nextFrameIndex = safeFrame + activePipe.frameStride;
                    return;
                  }
                  pipeFailure = new Error(
                    `解码器未输出帧 (hw=${activePipe.hwMethod}): ${activePipe.reader.stderr}`,
                  );
                  return;
                }
                this.observedDecodeMethods.add(activePipe.hwMethod);
                this.observedDecodeFormats.add(activePipe.pixelFormat);
                const surf: DecodedFrameSurface =
                  activePipe.pixelFormat === 'nv12'
                    ? ({
                        format: 'nv12',
                        width,
                        height,
                        data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
                        colorSpace: activePipe.colorSpace,
                        colorRange: activePipe.colorRange,
                      } satisfies Nv12Surface)
                    : ({
                        width,
                        height,
                        data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
                        premultiplied: false,
                      } satisfies RgbaSurface);
                activePipe.lastSurface = surf;
                if (!this.disposed && this.getAssetGen(assetId) === genAtStart) {
                  this.putCache(
                    `${assetId}:${srcPath}:${activePipe.nextFrameIndex}:${activePipe.pixelFormat}`,
                    assetId,
                    surf,
                  );
                }
                if (activePipe.nextFrameIndex === safeFrame) {
                  resultSurface = surf;
                }
                activePipe.nextFrameIndex += activePipe.frameStride;
              }
            });

            activePipe.tail = runStep.catch(() => {});
            try {
              await runStep;
            } catch (err) {
              if (this.openPipes.get(pipeKey) === activePipe) {
                this.openPipes.delete(pipeKey);
              }
              await this.trackPipeDispose(activePipe);
              throw err;
            } finally {
              activePipe.inUse = Math.max(0, activePipe.inUse - 1);
            }

            if (pipeFailure) {
              if (this.openPipes.get(pipeKey) === activePipe) {
                this.openPipes.delete(pipeKey);
              }
              await this.trackPipeDispose(activePipe);
              throw pipeFailure;
            }
            if (!resultSurface) {
              throw new Error(`未能获取帧 ${safeFrame} (${srcPath})`);
            }
            return resultSurface;
          };

          try {
            return await decodeViaPipe(effectiveHw);
          } catch (err) {
            if (
              this.disposed ||
              this.getAssetGen(assetId) !== genAtStart ||
              (err instanceof Error && err.name === 'AbortError') ||
              isFlightAborted()
            ) {
              throw err;
            }
            if (effectiveHw !== 'none') {
              // Automatic per-stream HW -> SW fallback
              this.swOnlyAssets.add(basePipeKey);
              const stalePipe = this.openPipes.get(pipeKey);
              if (stalePipe) {
                this.openPipes.delete(pipeKey);
                await this.trackPipeDispose(stalePipe);
              }
              return await decodeViaPipe('none');
            }
            throw err;
          }
        });
      });
    })().finally(() => {
      if (this.inFlight.get(cacheKey) === flightEntry) {
        this.inFlight.delete(cacheKey);
      }
    });

    flightEntry.promise = task;
    // Prevent unhandled rejection if every caller aborted early while the underlying promise later rejects.
    task.catch(() => {});
    this.inFlight.set(cacheKey, flightEntry);
    return awaitWithAbortSignal(task, signal);
  }

  /** Export mode helper: close open decoders whose assets are no longer active at current frame. */
  releaseInactiveCursors(activeAssetIds: ReadonlySet<string>): void {
    for (const [key, pipe] of this.openPipes.entries()) {
      if (!activeAssetIds.has(pipe.assetId)) {
        this.openPipes.delete(key);
        void this.trackPipeDispose(pipe);
      }
    }
  }

  evictAsset(assetId: string): void {
    this.assetGenerations.set(assetId, this.getAssetGen(assetId) + 1);
    for (const [key, pending] of this.pendingStrideUpgrades.entries()) {
      if (pending.assetId === assetId) {
        this.cancelPendingStrideUpgrade(key);
      }
    }
    for (const [key, pipe] of this.openPipes.entries()) {
      if (pipe.assetId === assetId) {
        this.openPipes.delete(key);
        void this.trackPipeDispose(pipe);
      }
    }
    for (const [key, entry] of this.frameCache.entries()) {
      if (entry.assetId === assetId) {
        this.frameCache.delete(key);
        this.cacheBytesUsed -= entry.bytes;
      }
    }
    const prefix = `${assetId}::`;
    for (const key of this.gifCache.keys()) {
      if (key === assetId || key.startsWith(prefix)) {
        this.gifCache.delete(key);
      }
    }
    for (const key of this.swOnlyAssets) {
      if (key === assetId || key.startsWith(prefix)) {
        this.swOnlyAssets.delete(key);
      }
    }
    for (const key of this.lastRequestByPipe.keys()) {
      if (key.startsWith(prefix)) {
        this.lastRequestByPipe.delete(key);
      }
    }
    for (const key of this.streamCursorSlots.keys()) {
      if (key.startsWith(prefix)) {
        this.streamCursorSlots.delete(key);
      }
    }
  }

  getStats(): {
    mode: 'preview' | 'export';
    openPipeCount: number;
    cachedFrames: number;
    cacheBytesUsed: number;
    pipeBufferedBytes: number;
    peakPipeBufferedBytes: number;
    swFallbackAssets: number;
    activeDecodeMethods: string[];
    observedDecodeMethods: string[];
    decodeMethodSummary: string;
    hwDecodeUsed: boolean;
    decodePixelFormat: 'rgba' | 'nv12';
    activePipeStrides: Record<string, number>;
  } {
    let pipeBufferedBytes = 0;
    let peakPipeBufferedBytes = 0;
    const activePipeStrides: Record<string, number> = {};
    for (const pipe of this.openPipes.values()) {
      pipeBufferedBytes += pipe.reader.bufferedBytes;
      if (pipe.reader.peakBufferedBytes > peakPipeBufferedBytes) {
        peakPipeBufferedBytes = pipe.reader.peakBufferedBytes;
      }
      activePipeStrides[pipe.assetId] = pipe.frameStride;
    }
    const activeDecodeMethods = Array.from(
      new Set(Array.from(this.openPipes.values()).map((p) => p.hwMethod)),
    );
    const observedDecodeMethods = Array.from(this.observedDecodeMethods);
    const decodeMethodSummary =
      observedDecodeMethods.length > 0
        ? observedDecodeMethods.join('+')
        : activeDecodeMethods.length > 0
          ? activeDecodeMethods.join('+')
          : 'none';
    const hwDecodeUsed = observedDecodeMethods.some((m) => m !== 'none');
    const decodePixelFormat: 'rgba' | 'nv12' = this.observedDecodeFormats.has('nv12')
      ? 'nv12'
      : 'rgba';
    return {
      mode: this.mode,
      openPipeCount: this.openPipes.size,
      cachedFrames: this.frameCache.size,
      cacheBytesUsed: this.cacheBytesUsed,
      pipeBufferedBytes,
      peakPipeBufferedBytes,
      swFallbackAssets: this.swOnlyAssets.size,
      activeDecodeMethods,
      observedDecodeMethods,
      decodeMethodSummary,
      hwDecodeUsed,
      decodePixelFormat,
      activePipeStrides,
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    while (this.previewDecodeWaiters.length > 0) {
      const w = this.previewDecodeWaiters.shift();
      w?.();
    }
    for (const key of Array.from(this.pendingStrideUpgrades.keys())) {
      this.cancelPendingStrideUpgrade(key);
    }
    const closing = Array.from(this.openPipes.values()).map((pipe) => this.trackPipeDispose(pipe));
    this.openPipes.clear();
    for (const proc of this.activeChildProcs) {
      try {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
          proc.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
    }
    this.activeChildProcs.clear();
    this.frameCache.clear();
    this.cacheBytesUsed = 0;
    this.gifCache.clear();
    this.probeCache.clear();
    this.keyframeWarmupStarted.clear();
    this.inFlight.clear();
    this.lastRequestByPipe.clear();
    this.streamCursorSlots.clear();
    await Promise.all([...closing, ...this.pendingUpgradeTasks, ...this.pendingPipeDisposes]);
    if (this.pendingPipeDisposes.size > 0) {
      await Promise.all([...this.pendingPipeDisposes]);
    }
  }
}

export { DualModeVideoDecodePool as VideoDecodePoolImpl };
