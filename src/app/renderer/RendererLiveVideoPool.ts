// Zero-copy browser-native GPU video playback pool for live preview.
// During forward preview playback (1x/2x/4x/8x), streams local MP4/MOV/WebM directly
// through Chromium's hardware decoder (D3D11/VCN) via the asset server's HTTP 206 Range
// endpoint and hands the live HTMLVideoElement straight to WebGL2 (gpuSource), eliminating
// FFmpeg child-process cold starts, hwdownload PCIe readbacks, Node buffer copies, and
// 3MB+ per-frame localhost HTTP transfers.
// Paused exact frames, scrubbing, reverse shuttle, unsupported codecs, and headless export
// continue to fall back cleanly to the frame-exact RendererVideoPool / VideoDecodePool.

import type { RgbaSurface } from '../../core/contracts';
import type { PreviewQualityTier } from './RendererVideoPool';

const LIVE_VIDEO_EXTS = ['.mp4', '.mov', '.m4v', '.webm', '.mkv'];
const MAX_LIVE_VIDEO_ELEMENTS = 10;
const SEEK_COOLDOWN_MS = 180;
const MAX_STALE_SEEK_DRIFT_SEC = 1.6;
const ERROR_RETRY_COOLDOWN_MS = 30_000;

interface LiveVideoEntry {
  slotKey: string;
  assetId: string;
  srcPath: string;
  url: string;
  el: HTMLVideoElement;
  lastUsedAt: number;
  lastSeekAtMs: number;
  lastSeekTargetSec: number;
  lastTargetSec: number;
  lastSourceFrame: number;
  lastSourceFrameChangedAtMs: number;
  heldFrozen: boolean;
  pendingSeekSec: number | null;
  effectiveRate: number;
  ready: boolean;
  failed: boolean;
  cleanup: () => void;
}

function makeAbortError(msg = 'live-video-wait aborted'): Error {
  const err = new Error(msg);
  err.name = 'AbortError';
  return err;
}

function isLiveVideoPath(srcPath: string): boolean {
  if (!srcPath) return false;
  const lower = srcPath.toLowerCase();
  const qIdx = lower.indexOf('?');
  const clean = qIdx >= 0 ? lower.slice(0, qIdx) : lower;
  return LIVE_VIDEO_EXTS.some((ext) => clean.endsWith(ext));
}

function makeLazyVideoSurface(el: HTMLVideoElement, width: number, height: number): RgbaSurface {
  let cached: Uint8ClampedArray | undefined;
  const surface = {
    width,
    height,
    premultiplied: false,
    gpuSource: el,
    volatile: true,
  } as RgbaSurface;
  Object.defineProperty(surface, 'data', {
    enumerable: true,
    configurable: true,
    get(): Uint8ClampedArray {
      if (!cached) {
        if (typeof document !== 'undefined' && el.readyState >= 2 && width > 0 && height > 0) {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.drawImage(el, 0, 0, width, height);
              cached = ctx.getImageData(0, 0, width, height).data;
              return cached;
            }
          } catch {
            // fall through to zero buffer
          }
        }
        cached = new Uint8ClampedArray(width * height * 4);
      }
      return cached;
    },
  });
  return surface;
}

export class RendererLiveVideoPool {
  private baseUrl: string;
  private token: string;
  private qualityMode: PreviewQualityTier;
  private readonly maxElements: number;
  private readonly entries = new Map<string, LiveVideoEntry>();
  private readonly failedSrcs = new Map<string, number>();
  private activeSlotKeys = new Set<string>();
  private playing = false;
  private speed = 0;
  private clockRunning = false;
  private disposed = false;

  constructor(
    baseUrl: string,
    token: string,
    qualityMode: PreviewQualityTier = 'smooth',
    maxElements = MAX_LIVE_VIDEO_ELEMENTS,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.qualityMode = qualityMode;
    this.maxElements = Math.max(2, maxElements);
  }

  private get isSupported(): boolean {
    return (
      !this.disposed &&
      Boolean(this.baseUrl) &&
      typeof document !== 'undefined' &&
      typeof document.createElement === 'function'
    );
  }

  updateEndpoint(baseUrl: string, token: string): void {
    const nextBase = baseUrl.replace(/\/+$/, '');
    const changed = nextBase !== this.baseUrl || token !== this.token;
    this.baseUrl = nextBase;
    this.token = token;
    if (changed) {
      this.clearAll();
    }
  }

  setQualityMode(mode: PreviewQualityTier): void {
    if (this.qualityMode === mode) return;
    this.qualityMode = mode;
    this.clearAll();
  }

  setClockRunning(running: boolean): void {
    const isForward = this.playing && this.speed > 0 && this.speed <= 16;
    const nextRunning = isForward && running;
    if (this.clockRunning === nextRunning) return;
    this.clockRunning = nextRunning;
    if (!nextRunning) {
      for (const entry of this.entries.values()) {
        entry.heldFrozen = false;
        entry.lastSourceFrameChangedAtMs = 0;
        if (!entry.el.paused) {
          try {
            entry.el.pause();
          } catch {
            // ignore
          }
        }
      }
      return;
    }
    this.resumeActiveEntries(this.speed);
  }

  private resumeActiveEntries(forwardSpeed: number): void {
    const now = performance.now();
    for (const key of this.activeSlotKeys) {
      const entry = this.entries.get(key);
      if (!entry || entry.failed) continue;
      entry.heldFrozen = false;
      entry.lastSourceFrameChangedAtMs = now;
      const rate = Math.max(0.1, Math.min(16, entry.effectiveRate * forwardSpeed));
      if (Math.abs(entry.el.playbackRate - rate) > 0.01) {
        try {
          entry.el.playbackRate = rate;
        } catch {
          // ignore
        }
      }
      if (entry.el.paused && entry.ready) {
        entry.el.play().catch(() => {});
      }
    }
  }

  setPlaybackState(playing: boolean, speed: number, clockRunning = playing): void {
    const nextSpeed = Number.isFinite(speed) ? speed : 0;
    const isForward = playing && nextSpeed > 0 && nextSpeed <= 16;
    const nextClockRunning = isForward && clockRunning;
    const wasRunning = this.clockRunning;
    this.playing = playing;
    this.speed = nextSpeed;
    this.clockRunning = nextClockRunning;

    if (!nextClockRunning) {
      if (wasRunning || !isForward) {
        for (const entry of this.entries.values()) {
          entry.heldFrozen = false;
          entry.lastSourceFrameChangedAtMs = 0;
          if (!entry.el.paused) {
            try {
              entry.el.pause();
            } catch {
              // ignore
            }
          }
        }
      }
      return;
    }

    // Resume only active frame elements immediately (Pause -> Play < 2ms with zero FFmpeg respawn).
    this.resumeActiveEntries(nextSpeed);
  }

  /**
   * Mark which clip slots are visible on the current frame so LRU eviction never
   * drops an actively displayed decoder element.
   */
  beginFrame(activeSlots: ReadonlySet<string>): void {
    this.activeSlotKeys = new Set(activeSlots);
  }

  private buildUrl(assetId: string, srcPath: string): string {
    const params = new URLSearchParams();
    if (this.token) params.set('token', this.token);
    params.set('path', srcPath);
    if (this.qualityMode === 'smooth' && assetId) {
      params.set('quality', 'smooth');
      params.set('assetId', assetId);
    }
    return `${this.baseUrl}/api/local-file?${params.toString()}`;
  }

  private isSrcFailed(srcPath: string): boolean {
    const failedAt = this.failedSrcs.get(srcPath);
    if (failedAt === undefined) return false;
    if (Date.now() - failedAt > ERROR_RETRY_COOLDOWN_MS) {
      this.failedSrcs.delete(srcPath);
      return false;
    }
    return true;
  }

  private destroyEntry(entry: LiveVideoEntry): void {
    entry.cleanup();
    try {
      entry.el.pause();
      entry.el.removeAttribute('src');
      entry.el.load();
    } catch {
      // ignore
    }
  }

  private evictIfNeeded(protectKey?: string): void {
    while (this.entries.size >= this.maxElements) {
      let victim: LiveVideoEntry | null = null;
      for (const entry of this.entries.values()) {
        if (entry.slotKey === protectKey) continue;
        if (this.activeSlotKeys.has(entry.slotKey)) continue;
        if (!victim || entry.lastUsedAt < victim.lastUsedAt) {
          victim = entry;
        }
      }
      if (!victim) break;
      this.entries.delete(victim.slotKey);
      this.destroyEntry(victim);
    }
  }

  private ensureEntry(
    slotKey: string,
    assetId: string,
    srcPath: string,
    clipPlaybackRate: number,
  ): LiveVideoEntry | null {
    if (!this.isSupported || !isLiveVideoPath(srcPath) || this.isSrcFailed(srcPath)) {
      return null;
    }
    const url = this.buildUrl(assetId, srcPath);
    const existing = this.entries.get(slotKey);
    if (existing && existing.srcPath === srcPath && existing.url === url && !existing.failed) {
      existing.lastUsedAt = performance.now();
      existing.effectiveRate = Math.max(0.05, Math.min(16, clipPlaybackRate));
      return existing;
    }
    if (existing) {
      this.entries.delete(slotKey);
      this.destroyEntry(existing);
    }

    // Reuse an inactive warm decoder for the exact same URL (e.g. clicking across blade-split
    // clips of the same source MP4) instead of paying a ~350ms D3D11 cold decoder init.
    let donor: LiveVideoEntry | null = null;
    for (const candidate of this.entries.values()) {
      if (candidate.slotKey === slotKey || this.activeSlotKeys.has(candidate.slotKey)) continue;
      if (candidate.srcPath !== srcPath || candidate.url !== url || candidate.failed) continue;
      if (candidate.el.readyState < 1) continue;
      if (
        !donor ||
        (candidate.ready && !donor.ready) ||
        (candidate.ready === donor.ready && candidate.lastUsedAt > donor.lastUsedAt)
      ) {
        donor = candidate;
      }
    }
    if (donor) {
      this.entries.delete(donor.slotKey);
      donor.slotKey = slotKey;
      donor.assetId = assetId;
      donor.lastUsedAt = performance.now();
      donor.effectiveRate = Math.max(0.05, Math.min(16, clipPlaybackRate));
      this.entries.set(slotKey, donor);
      return donor;
    }

    this.evictIfNeeded(slotKey);

    const el = document.createElement('video');
    el.muted = true;
    el.defaultMuted = true;
    el.playsInline = true;
    el.preload = 'auto';
    el.crossOrigin = 'anonymous';
    try {
      el.preservesPitch = false;
    } catch {
      // optional property
    }

    const entry: LiveVideoEntry = {
      slotKey,
      assetId,
      srcPath,
      url,
      el,
      lastUsedAt: performance.now(),
      lastSeekAtMs: 0,
      lastSeekTargetSec: -1,
      lastTargetSec: 0,
      lastSourceFrame: -1,
      lastSourceFrameChangedAtMs: 0,
      heldFrozen: false,
      pendingSeekSec: null,
      effectiveRate: Math.max(0.05, Math.min(16, clipPlaybackRate)),
      ready: false,
      failed: false,
      cleanup: () => {},
    };

    const onMetadata = () => {
      if (this.disposed || entry.failed || this.entries.get(entry.slotKey) !== entry) return;
      if (entry.pendingSeekSec !== null) {
        const target = entry.pendingSeekSec;
        entry.pendingSeekSec = null;
        const clamped = this.clampSeekTime(el, target);
        if (Math.abs(el.currentTime - clamped) > 0.15) {
          this.safeSeek(entry, clamped, true);
        }
      }
    };
    const onReady = () => {
      if (this.disposed || entry.failed || this.entries.get(entry.slotKey) !== entry) return;
      if (el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0) {
        entry.ready = true;
        if (this.clockRunning && this.speed > 0 && this.activeSlotKeys.has(entry.slotKey) && !entry.heldFrozen && el.paused) {
          const rate = Math.max(0.1, Math.min(16, entry.effectiveRate * this.speed));
          try {
            el.playbackRate = rate;
          } catch {
            // ignore
          }
          if (!Number.isFinite(el.duration) || el.currentTime < el.duration - 0.05) {
            el.play().catch(() => {});
          }
        }
      }
    };
    const onError = () => {
      if (this.disposed || this.entries.get(entry.slotKey) !== entry) return;
      entry.failed = true;
      entry.ready = false;
      this.failedSrcs.set(srcPath, Date.now());
      this.entries.delete(entry.slotKey);
      this.destroyEntry(entry);
    };

    el.addEventListener('loadedmetadata', onMetadata);
    el.addEventListener('loadeddata', onReady);
    el.addEventListener('canplay', onReady);
    el.addEventListener('seeked', onReady);
    el.addEventListener('error', onError);
    entry.cleanup = () => {
      el.removeEventListener('loadedmetadata', onMetadata);
      el.removeEventListener('loadeddata', onReady);
      el.removeEventListener('canplay', onReady);
      el.removeEventListener('seeked', onReady);
      el.removeEventListener('error', onError);
    };

    el.src = url;
    this.entries.set(slotKey, entry);
    return entry;
  }

  private clampSeekTime(el: HTMLVideoElement, targetSec: number): number {
    if (Number.isFinite(el.duration) && el.duration > 0) {
      return Math.max(0, Math.min(Math.max(0, el.duration - 0.01), targetSec));
    }
    return Math.max(0, targetSec);
  }

  private safeSeek(entry: LiveVideoEntry, targetSec: number, force = false): void {
    const now = performance.now();
    const clamped = this.clampSeekTime(entry.el, targetSec);
    if (!force) {
      if (entry.el.seeking && Math.abs(entry.lastSeekTargetSec - clamped) < 0.5) return;
      if (now - entry.lastSeekAtMs < SEEK_COOLDOWN_MS && Math.abs(entry.lastSeekTargetSec - clamped) < 0.5) {
        return;
      }
    }
    entry.lastSeekAtMs = now;
    entry.lastSeekTargetSec = clamped;
    try {
      entry.el.currentTime = clamped;
    } catch {
      // ignore if metadata isn't loaded yet; loadeddata/next frame will sync
    }
  }

  /**
   * Non-blocking pre-warm for upcoming clips, transitions, or paused/seeked frames
   * so cut boundaries and Pause -> Play start instantly from VRAM.
   */
  prewarm(
    slotKey: string,
    assetId: string,
    srcPath: string,
    sourceFrame: number,
    fps: number,
    clipPlaybackRate = 1,
  ): void {
    const entry = this.ensureEntry(slotKey, assetId, srcPath, clipPlaybackRate);
    if (!entry) return;
    // Never seek an actively playing <video> element during prewarm: lookahead/boundary
    // prewarm calls would otherwise thrash Chromium's hardware decoder backward/forward.
    if (this.clockRunning && this.activeSlotKeys.has(slotKey) && !entry.el.paused) {
      return;
    }
    const safeFps = Math.max(1, fps);
    const frameDur = 1 / safeFps;
    const targetSec = this.playing
      ? Math.max(0, sourceFrame / safeFps)
      : Math.max(0, (Math.max(0, sourceFrame) + 0.25) * frameDur);
    entry.lastTargetSec = targetSec;
    if (entry.el.readyState >= 1) {
      entry.pendingSeekSec = null;
      const clamped = this.clampSeekTime(entry.el, targetSec);
      const drift = Math.abs(entry.el.currentTime - clamped);
      if (
        !this.playing &&
        this.activeSlotKeys.has(slotKey) &&
        (entry.el.seeking || drift <= Math.max(frameDur, 0.04))
      ) {
        return;
      }
      if (drift > 0.15) {
        this.safeSeek(entry, clamped);
      }
    } else if (targetSec > 0.05) {
      entry.pendingSeekSec = targetSec;
    } else {
      entry.pendingSeekSec = null;
    }
  }

  /**
   * Returns true if this file path is eligible for Chromium's native GPU `<video>` decoder
   * regardless of whether playback is currently active (enables paused click/scrub fast seek).
   */
  canServeLivePath(srcPath: string): boolean {
    return this.isSupported && isLiveVideoPath(srcPath) && !this.isSrcFailed(srcPath);
  }

  /**
   * Seek Chromium's native GPU `<video>` decoder directly while paused or scrubbing so
   * single-clicks inside warm/split clips resolve in ~15-55ms instead of cold FFmpeg spawns.
   * Returns null on timeout/error/unsupported codec so callers fall back cleanly.
   */
  async acquirePausedSurface(
    slotKey: string,
    assetId: string,
    srcPath: string,
    sourceFrame: number,
    fps: number,
    clipPlaybackRate = 1,
    timeoutMs = 450,
    signal?: AbortSignal,
  ): Promise<RgbaSurface | null> {
    if (signal?.aborted) throw makeAbortError();
    if (!this.canServeLivePath(srcPath) || this.playing) return null;
    const entry = this.ensureEntry(slotKey, assetId, srcPath, clipPlaybackRate);
    if (!entry) return null;

    const el = entry.el;
    if (!el.paused) {
      try {
        el.pause();
      } catch {
        // ignore
      }
    }

    const safeFps = Math.max(1, fps);
    const frameDur = 1 / safeFps;
    const targetSec = Math.max(0, (Math.max(0, sourceFrame) + 0.25) * frameDur);
    entry.lastTargetSec = targetSec;
    entry.lastSourceFrame = sourceFrame;
    entry.lastSourceFrameChangedAtMs = 0;
    entry.heldFrozen = false;
    entry.lastUsedAt = performance.now();
    this.activeSlotKeys.add(slotKey);

    const exactTol = Math.max(frameDur * 0.75, 0.02);
    const acceptTol = Math.max(frameDur * 1.6, 0.06);
    const isAtTarget = (tol: number) => {
      if (el.readyState < 2 || el.videoWidth <= 0 || el.videoHeight <= 0 || el.seeking) {
        return false;
      }
      if (entry.pendingSeekSec !== null) return false;
      const clamped = this.clampSeekTime(el, targetSec);
      return Math.abs(el.currentTime - clamped) <= tol;
    };

    if (isAtTarget(exactTol)) {
      entry.ready = true;
      return makeLazyVideoSurface(el, el.videoWidth, el.videoHeight);
    }

    let correctedOnce = false;
    if (el.readyState >= 1) {
      entry.pendingSeekSec = null;
      const clamped = this.clampSeekTime(el, targetSec);
      if (Math.abs(el.currentTime - clamped) > exactTol) {
        this.safeSeek(entry, clamped, true);
      }
    } else {
      entry.pendingSeekSec = targetSec;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (aborted = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        el.removeEventListener('loadedmetadata', onCheck);
        el.removeEventListener('loadeddata', onCheck);
        el.removeEventListener('canplay', onCheck);
        el.removeEventListener('seeked', onCheck);
        el.removeEventListener('error', onErr);
        signal?.removeEventListener('abort', onAbort);
        if (aborted) reject(makeAbortError());
        else resolve();
      };
      const onCheck = () => {
        if (this.disposed || entry.failed || this.entries.get(entry.slotKey) !== entry) {
          done();
          return;
        }
        if (el.readyState >= 1 && !el.seeking) {
          const clamped = this.clampSeekTime(el, targetSec);
          if (Math.abs(el.currentTime - clamped) > exactTol) {
            if (!correctedOnce && entry.pendingSeekSec === null) {
              correctedOnce = true;
              this.safeSeek(entry, clamped, true);
            }
            if (Math.abs(el.currentTime - clamped) > acceptTol) {
              return;
            }
          }
        }
        if (
          el.readyState >= 2 &&
          el.videoWidth > 0 &&
          el.videoHeight > 0 &&
          !el.seeking &&
          entry.pendingSeekSec === null &&
          Math.abs(el.currentTime - this.clampSeekTime(el, targetSec)) <= acceptTol
        ) {
          done();
        }
      };
      const onErr = () => done();
      const onAbort = () => done(true);
      const timer = setTimeout(() => done(), Math.max(32, timeoutMs));
      el.addEventListener('loadedmetadata', onCheck);
      el.addEventListener('loadeddata', onCheck);
      el.addEventListener('canplay', onCheck);
      el.addEventListener('seeked', onCheck);
      el.addEventListener('error', onErr);
      signal?.addEventListener('abort', onAbort, { once: true });
      onCheck();
    });

    if (signal?.aborted) throw makeAbortError();
    if (this.disposed || entry.failed || this.entries.get(entry.slotKey) !== entry) return null;
    if (el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0 && !el.seeking) {
      entry.ready = true;
      if (!el.paused) {
        try {
          el.pause();
        } catch {
          // ignore
        }
      }
      return makeLazyVideoSurface(el, el.videoWidth, el.videoHeight);
    }
    return null;
  }

  /**
   * Returns true if this clip should be handled exclusively by Chromium's native GPU
   * `<video>` decoder during forward preview playback (even while warming up), so
   * PreviewPrefetchController does not spawn competing FFmpeg d3d11va child processes.
   */
  isManagedByLivePool(_slotKey: string, srcPath: string): boolean {
    if (!this.isSupported || !this.playing || this.speed <= 0 || this.speed > 16) return false;
    return isLiveVideoPath(srcPath) && !this.isSrcFailed(srcPath);
  }

  /**
   * Returns true if this clip is currently warm and being served by native GPU `<video>`,
   * telling PreviewPrefetchController to skip competing FFmpeg pipe decodes.
   */
  isServingClip(slotKey: string, srcPath: string): boolean {
    if (!this.isSupported || !this.playing || this.speed <= 0 || this.speed > 16) return false;
    if (!isLiveVideoPath(srcPath) || this.isSrcFailed(srcPath)) return false;
    const entry = this.entries.get(slotKey);
    return Boolean(entry && entry.srcPath === srcPath && !entry.failed && entry.ready);
  }

  /**
   * Wait briefly for a cold or seeking live `<video>` element to produce a GPU frame
   * instead of immediately falling back to a slow FFmpeg d3d11va cold spawn.
   */
  async waitForReady(
    slotKey: string,
    assetId: string,
    srcPath: string,
    sourceFrame: number,
    fps: number,
    clipPlaybackRate = 1,
    timeoutMs = 600,
    signal?: AbortSignal,
  ): Promise<RgbaSurface | null> {
    if (signal?.aborted) throw makeAbortError();
    if (!this.isSupported || !this.playing || this.speed <= 0 || this.speed > 16) return null;
    const entry = this.ensureEntry(slotKey, assetId, srcPath, clipPlaybackRate);
    if (!entry) return null;

    const targetSec = Math.max(0, sourceFrame / Math.max(1, fps));
    entry.lastTargetSec = targetSec;
    entry.lastUsedAt = performance.now();
    this.activeSlotKeys.add(slotKey);
    if (entry.el.readyState < 1 && targetSec > 0.05) {
      entry.pendingSeekSec = targetSec;
    }

    const immediate = this.tryAcquireLiveSurface(
      slotKey,
      assetId,
      srcPath,
      sourceFrame,
      fps,
      clipPlaybackRate,
    );
    if (immediate) return immediate;

    const el = entry.el;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (aborted = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        el.removeEventListener('loadeddata', onReady);
        el.removeEventListener('canplay', onReady);
        el.removeEventListener('seeked', onReady);
        el.removeEventListener('error', onErr);
        signal?.removeEventListener('abort', onAbort);
        if (aborted) reject(makeAbortError());
        else resolve();
      };
      const onReady = () => {
        if (el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0 && !el.seeking) {
          done();
        }
      };
      const onErr = () => done();
      const onAbort = () => done(true);
      const timer = setTimeout(() => done(), Math.max(16, timeoutMs));
      el.addEventListener('loadeddata', onReady);
      el.addEventListener('canplay', onReady);
      el.addEventListener('seeked', onReady);
      el.addEventListener('error', onErr);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0 && !el.seeking) {
        done();
      }
    });

    if (signal?.aborted) throw makeAbortError();
    if (this.disposed || entry.failed || this.entries.get(slotKey) !== entry) return null;
    if (el.readyState < 2 || el.videoWidth <= 0 || el.videoHeight <= 0) return null;
    return this.tryAcquireLiveSurface(
      slotKey,
      assetId,
      srcPath,
      sourceFrame,
      fps,
      clipPlaybackRate,
    );
  }

  /**
   * Attempt to return a zero-copy GPU HTMLVideoElement surface for live forward playback.
   * Returns null if not playing forward, unsupported codec, cold decoder, or huge seek jump,
   * so caller seamlessly falls back to RendererVideoPool.
   */
  tryAcquireLiveSurface(
    slotKey: string,
    assetId: string,
    srcPath: string,
    sourceFrame: number,
    fps: number,
    clipPlaybackRate = 1,
  ): RgbaSurface | null {
    if (!this.isSupported || !this.playing || this.speed <= 0 || this.speed > 16) return null;
    const entry = this.ensureEntry(slotKey, assetId, srcPath, clipPlaybackRate);
    if (!entry) return null;

    const targetSec = Math.max(0, sourceFrame / Math.max(1, fps));
    entry.lastTargetSec = targetSec;
    entry.lastUsedAt = performance.now();
    this.activeSlotKeys.add(slotKey);

    const desiredRate = Math.max(0.1, Math.min(16, entry.effectiveRate * this.speed));
    const el = entry.el;

    if (el.readyState < 2 || el.videoWidth <= 0 || el.videoHeight <= 0) {
      if (el.readyState >= 1) {
        const clamped = this.clampSeekTime(el, targetSec);
        if (Math.abs(el.currentTime - clamped) > 0.12) {
          this.safeSeek(entry, clamped);
        }
      } else if (targetSec > 0.05) {
        entry.pendingSeekSec = targetSec;
      }
      if (this.clockRunning && el.paused) {
        try {
          el.playbackRate = desiredRate;
        } catch {
          // ignore
        }
        el.play().catch(() => {});
      }
      return null;
    }

    entry.ready = true;
    const clampedTarget = this.clampSeekTime(el, targetSec);
    const drift = el.currentTime - clampedTarget;
    const absDrift = Math.abs(drift);

    if (!this.clockRunning) {
      // Serving warm paused frame while audio clock is buffering / anchoring (zero runaway!).
      if (!el.paused) {
        try {
          el.pause();
        } catch {
          // ignore
        }
      }
      if (absDrift > 0.12) {
        this.safeSeek(entry, clampedTarget);
      }
      entry.lastSourceFrame = sourceFrame;
      entry.lastSourceFrameChangedAtMs = 0;
      entry.heldFrozen = false;
      return makeLazyVideoSurface(el, el.videoWidth, el.videoHeight);
    }

    // Detect clamped/frozen segments (e.g., sourceDurationInFrames or file end hold) using
    // elapsed wall-clock time instead of render-call count so 120Hz displays, fractional-FPS
    // timelines, or redundant UI re-renders never falsely pause live playback.
    const nowMs = performance.now();
    if (entry.lastSourceFrame !== sourceFrame || entry.lastSourceFrameChangedAtMs <= 0) {
      entry.lastSourceFrame = sourceFrame;
      entry.lastSourceFrameChangedAtMs = nowMs;
      entry.heldFrozen = false;
    }
    const freezeHoldMs = Math.max(220, Math.round(140 / Math.max(0.1, desiredRate)));
    if (
      nowMs - entry.lastSourceFrameChangedAtMs >= freezeHoldMs ||
      (Number.isFinite(el.duration) && el.duration > 0 && targetSec >= el.duration - 0.04)
    ) {
      entry.heldFrozen = true;
      if (!el.paused) {
        try {
          el.pause();
        } catch {
          // ignore
        }
      }
      if (absDrift > 0.25 && !el.seeking) {
        this.safeSeek(entry, clampedTarget);
      }
      return makeLazyVideoSurface(el, el.videoWidth, el.videoHeight);
    }

    const inSyncTolerance = Math.max(0.18, Math.min(0.45, 0.12 * desiredRate));
    const hardSeekThreshold = Math.max(0.42, Math.min(0.95, 0.25 * desiredRate));

    if (absDrift > hardSeekThreshold) {
      if (!el.seeking || absDrift > MAX_STALE_SEEK_DRIFT_SEC) {
        this.safeSeek(entry, clampedTarget);
      }
      if (el.paused) {
        el.play().catch(() => {});
      }
      // If drift is extreme (distant cut/seek), let frame-exact decode render once while seeking.
      if (absDrift > MAX_STALE_SEEK_DRIFT_SEC) {
        return null;
      }
    } else if (absDrift > inSyncTolerance) {
      // Gentle rate nudge keeps playback buttery-smooth without seek stalls!
      const nudge = drift > 0 ? 0.92 : 1.08;
      const nudgedRate = Math.max(0.1, Math.min(16, desiredRate * nudge));
      if (Math.abs(el.playbackRate - nudgedRate) > 0.01) {
        try {
          el.playbackRate = nudgedRate;
        } catch {
          // ignore
        }
      }
    } else {
      if (Math.abs(el.playbackRate - desiredRate) > 0.01) {
        try {
          el.playbackRate = desiredRate;
        } catch {
          // ignore
        }
      }
    }

    if (el.paused && (!Number.isFinite(el.duration) || clampedTarget < el.duration - 0.05)) {
      el.play().catch(() => {});
    }

    return makeLazyVideoSurface(el, el.videoWidth, el.videoHeight);
  }

  /**
   * Returns true if the given slot already has a decoded GPU frame close to sourceFrame.
   */
  hasReadyFrameNear(slotKey: string, srcPath: string, sourceFrame: number, fps: number): boolean {
    if (!this.isSupported || !isLiveVideoPath(srcPath) || this.isSrcFailed(srcPath)) return false;
    const entry = this.entries.get(slotKey);
    if (!entry || entry.srcPath !== srcPath || entry.failed || !entry.ready) return false;
    const targetSec = Math.max(0, sourceFrame / Math.max(1, fps));
    const clamped = this.clampSeekTime(entry.el, targetSec);
    return entry.el.readyState >= 2 && Math.abs(entry.el.currentTime - clamped) <= 0.35;
  }

  evictAsset(assetId: string): void {
    for (const [k, entry] of this.entries.entries()) {
      if (entry.assetId === assetId) {
        this.failedSrcs.delete(entry.srcPath);
        this.entries.delete(k);
        this.destroyEntry(entry);
      }
    }
  }

  clearAll(): void {
    for (const entry of this.entries.values()) {
      this.destroyEntry(entry);
    }
    this.entries.clear();
    this.activeSlotKeys.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.playing = false;
    this.speed = 0;
    this.clockRunning = false;
    this.clearAll();
    this.failedSrcs.clear();
  }
}
