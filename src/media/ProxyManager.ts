import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, stat, unlink, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG_PRIVACY_STRIP_ARGS } from '../core/contracts';
import { getPlatformAdapter, probeHwPolicy } from '../platform/index';
import { isOrphanTempFilename, killProcessTree } from '../platform/processUtils';
import type { HwDecodeMethod, HwPolicy } from '../platform/types';
import { probeKeyframes, probeMedia } from './ffprobe';

export type PreviewQualityMode = 'smooth' | 'original';
export type ProxyResolution = '720p' | '540p';
export type ProxyStatus =
  | 'idle'
  | 'queued'
  | 'probing'
  | 'running'
  | 'ready'
  | 'not-needed'
  | 'failed';
export type CacheCleanupScope = 'inactive' | 'expired' | 'orphan-tmp' | 'all' | 'auto';

export interface VisibleFrameRange {
  startFrame: number;
  endFrame: number;
}

export interface ProxyJob {
  assetId: string;
  srcPath: string;
  clipStartFrame: number;
  clipEndFrame?: number;
  maxWidth?: number;
  maxHeight?: number;
  proxyPath?: string;
  force?: boolean;
}

export interface ProxyUpdateEvent {
  assetId: string;
  srcPath: string;
  proxyPath: string | null;
  status: ProxyStatus;
  progress?: number;
  reason?: string;
  error?: string;
  encoderUsed?: string;
}

export interface EnqueueProxyOptions {
  force?: boolean;
  priorityFrame?: number;
  priorityEndFrame?: number;
}

export interface ProxyManagerOptions {
  cacheDir: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  maxWidth?: number;
  concurrency?: number;
  previewQualityMode?: PreviewQualityMode;
  proxyResolution?: ProxyResolution;
  proxyMaxGb?: number;
  proxyTtlDays?: number;
  hwPolicy?: 'auto' | 'off';
  hwEncoderOverride?: string;
}

export interface CachePoolStats {
  count: number;
  bytes: number;
}

export interface ProxyCacheStats {
  cacheRoot: string;
  proxies: CachePoolStats & {
    maxBytes: number;
    ttlDays: number;
    resolution: ProxyResolution;
  };
  filmstrips: CachePoolStats;
  waveforms: CachePoolStats;
  orphanTmp: CachePoolStats;
  totalBytes: number;
}

export interface CacheCleanupResult {
  removed: number;
  freedBytes: number;
}

interface ActiveTranscode {
  job: ProxyJob;
  proc: ChildProcess | null;
  tmpPath: string;
  abortedByPause: boolean;
  killTimer: ReturnType<typeof setTimeout> | null;
}

const DAY_MS = 86_400_000;
const PLAYBACK_RESUME_DELAY_MS = 600;
const HD_BITRATE_THRESHOLD = 12_000_000;
const LONG_GOP_GAP_SECONDS = 4;
const DIRECT_CODECS = new Set(['h264', 'vp8', 'vp9', 'av1']);
const HIGH_BIT_DEPTH_RE = /(?:10|12|16)(?:le|be)|p010|p016/i;

function resolutionDims(res: ProxyResolution): { maxWidth: number; maxHeight: number } {
  return res === '540p' ? { maxWidth: 960, maxHeight: 540 } : { maxWidth: 1280, maxHeight: 720 };
}

function buildProxyEncoderArgs(encoder: string, proxyThreads: string): string[] {
  switch (encoder) {
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '24', '-qp_p', '24', '-pix_fmt', 'nv12'];
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p1', '-cq', '24', '-pix_fmt', 'nv12'];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '24', '-pix_fmt', 'nv12'];
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-b:v', '4000k', '-pix_fmt', 'nv12'];
    case 'h264_mf':
      return ['-c:v', 'h264_mf', '-b:v', '4000k', '-pix_fmt', 'nv12'];
    case 'libx264':
      return [
        '-c:v',
        'libx264',
        '-threads',
        proxyThreads,
        '-preset',
        'ultrafast',
        '-tune',
        'fastdecode',
        '-crf',
        '24',
        '-pix_fmt',
        'yuv420p',
      ];
    default:
      return ['-c:v', encoder, '-pix_fmt', 'yuv420p'];
  }
}

export class ProxyManager extends EventEmitter {
  private readonly cacheRoot: string;
  private readonly cacheDir: string;
  private readonly concurrency: number;
  private ffmpegPathPromise: Promise<string>;
  private ffprobePathPromise: Promise<string>;
  private readonly hwPolicyMode: 'auto' | 'off';
  private readonly hwEncoderOverride?: string;
  private hwPolicyPromise: Promise<HwPolicy | null>;

  private previewQualityMode: PreviewQualityMode;
  private proxyResolution: ProxyResolution;
  private maxWidth: number;
  private maxHeight: number;
  private proxyMaxGb: number;
  private proxyTtlDays: number;

  private readonly queue: ProxyJob[] = [];
  private readonly readyProxies = new Map<string, string>();
  private readonly proxyToSource = new Map<string, string>();
  private readonly assetStatuses = new Map<string, ProxyUpdateEvent>();
  private readonly activeAssetIds = new Set<string>();
  private readonly activeTranscodes = new Map<string, ActiveTranscode>();
  private readonly activeTmpPaths = new Set<string>();

  private playheadFrame = 0;
  private visibleRange: VisibleFrameRange | null = null;
  private runningCount = 0;
  private pausedByPlayback = false;
  private playbackBusy = false;
  private scrubBusy = false;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(opts: ProxyManagerOptions) {
    super();
    this.cacheRoot = path.resolve(opts.cacheDir);
    this.cacheDir = path.join(this.cacheRoot, 'proxies');
    this.concurrency = Math.max(1, Math.min(4, opts.concurrency ?? 1));
    this.hwPolicyMode = opts.hwPolicy ?? 'auto';
    this.hwEncoderOverride = opts.hwEncoderOverride?.trim() || undefined;
    this.previewQualityMode = opts.previewQualityMode ?? 'smooth';
    this.proxyResolution =
      opts.proxyResolution ?? (opts.maxWidth && opts.maxWidth <= 960 ? '540p' : '720p');
    const dims = resolutionDims(this.proxyResolution);
    this.maxWidth = Math.max(320, opts.maxWidth ?? dims.maxWidth);
    this.maxHeight = dims.maxHeight;
    this.proxyMaxGb = Math.max(0, opts.proxyMaxGb ?? 10);
    this.proxyTtlDays = Math.max(0, opts.proxyTtlDays ?? 30);

    const adapter = getPlatformAdapter();
    this.hwPolicyPromise =
      this.hwPolicyMode === 'off'
        ? Promise.resolve(null)
        : probeHwPolicy().catch(() => null);
    this.ffmpegPathPromise = opts.ffmpegPath
      ? Promise.resolve(opts.ffmpegPath)
      : probeHwPolicy()
          .then((p) => p.ffmpegPath)
          .catch(() => adapter.findFfmpeg());
    this.ffprobePathPromise = opts.ffprobePath
      ? Promise.resolve(opts.ffprobePath)
      : probeHwPolicy()
          .then((p) => p.ffprobePath)
          .catch(() => adapter.findFfprobe());
  }

  getCacheRoot(): string {
    return this.cacheRoot;
  }

  getPreviewQualityMode(): PreviewQualityMode {
    return this.previewQualityMode;
  }

  setPreviewQualityMode(mode: PreviewQualityMode): void {
    this.previewQualityMode = mode;
  }

  getProxyResolution(): ProxyResolution {
    return this.proxyResolution;
  }

  setProxyResolution(resolution: ProxyResolution): void {
    this.proxyResolution = resolution;
    const dims = resolutionDims(resolution);
    this.maxWidth = dims.maxWidth;
    this.maxHeight = dims.maxHeight;
  }

  setRetentionPolicy(policy: { proxyMaxGb?: number; proxyTtlDays?: number }): void {
    if (policy.proxyMaxGb !== undefined && Number.isFinite(policy.proxyMaxGb)) {
      this.proxyMaxGb = Math.max(0, policy.proxyMaxGb);
    }
    if (policy.proxyTtlDays !== undefined && Number.isFinite(policy.proxyTtlDays)) {
      this.proxyTtlDays = Math.max(0, policy.proxyTtlDays);
    }
  }

  isPausedByPlayback(): boolean {
    return this.pausedByPlayback;
  }

  isPausedByScrub(): boolean {
    return this.scrubBusy;
  }

  getAssetStatus(assetId: string): ProxyUpdateEvent | null {
    return this.assetStatuses.get(assetId) ?? null;
  }

  getAllStatuses(): ProxyUpdateEvent[] {
    return [...this.assetStatuses.values()];
  }

  private emitUpdated(event: ProxyUpdateEvent): ProxyUpdateEvent {
    this.assetStatuses.set(event.assetId, event);
    this.emit('updated', event);
    return event;
  }

  private async computeProxyPathFor(
    srcPath: string,
    maxWidth = this.maxWidth,
    maxHeight = this.maxHeight,
    resolution = this.proxyResolution,
  ): Promise<string> {
    const normalized = getPlatformAdapter().normalizePath(srcPath);
    const st = await stat(normalized);
    const key = createHash('sha1')
      .update(`${normalized}|${st.size}|${st.mtimeMs}|res=${resolution}|w=${maxWidth}|h=${maxHeight}`)
      .digest('hex')
      .slice(0, 16);
    return path.join(this.cacheDir, `${key}.mp4`);
  }

  private async computeProxyPath(srcPath: string, maxWidth = this.maxWidth): Promise<string> {
    return this.computeProxyPathFor(srcPath, maxWidth, this.maxHeight, this.proxyResolution);
  }

  private touchFileAccess(filePath: string): void {
    void stat(filePath)
      .then((info) => utimes(filePath, new Date(), new Date(Math.floor(info.mtimeMs))))
      .catch(() => {});
  }

  /**
   * Resolve playback file path.
   * In `mode === 'export'` or `qualityMode === 'original'`, ALWAYS returns `originalPath`.
   */
  resolvePlaybackPath(
    assetId: string,
    originalPath: string,
    mode: 'preview' | 'export' = 'preview',
    qualityMode: PreviewQualityMode = this.previewQualityMode,
  ): string {
    if (mode === 'export' || qualityMode === 'original') {
      return originalPath;
    }
    const proxy = this.readyProxies.get(assetId);
    if (proxy) {
      if (existsSync(proxy)) {
        this.touchFileAccess(proxy);
        return proxy;
      }
      this.readyProxies.delete(assetId);
      this.proxyToSource.delete(proxy);
    }
    return originalPath;
  }

  hasProxy(assetId: string): boolean {
    const p = this.readyProxies.get(assetId);
    if (!p) return false;
    if (existsSync(p)) return true;
    this.readyProxies.delete(assetId);
    this.proxyToSource.delete(p);
    return false;
  }

  pruneOrphanState(validAssetIds?: ReadonlySet<string>): number {
    let pruned = 0;
    const queuedAssetIds = new Set(this.queue.map((q) => q.assetId));

    for (const [assetId, proxyPath] of [...this.readyProxies.entries()]) {
      const missingFile = !existsSync(proxyPath);
      const invalidAsset =
        validAssetIds !== undefined &&
        !validAssetIds.has(assetId) &&
        !this.activeAssetIds.has(assetId) &&
        !queuedAssetIds.has(assetId);
      if (missingFile || invalidAsset) {
        this.readyProxies.delete(assetId);
        this.proxyToSource.delete(proxyPath);
        pruned += 1;
      }
    }

    const liveProxyPaths = new Set(
      [...this.readyProxies.values()].map((p) => path.resolve(p)),
    );
    for (const proxyPath of [...this.proxyToSource.keys()]) {
      if (
        !existsSync(proxyPath) ||
        (validAssetIds !== undefined && !liveProxyPaths.has(path.resolve(proxyPath)))
      ) {
        this.proxyToSource.delete(proxyPath);
        pruned += 1;
      }
    }

    for (const [assetId, ev] of [...this.assetStatuses.entries()]) {
      const invalidAsset =
        validAssetIds !== undefined &&
        !validAssetIds.has(assetId) &&
        !this.activeAssetIds.has(assetId) &&
        !queuedAssetIds.has(assetId);
      const missingProxyFile = Boolean(ev.proxyPath && !existsSync(ev.proxyPath));
      if (invalidAsset || missingProxyFile) {
        this.assetStatuses.delete(assetId);
        pruned += 1;
      }
    }

    for (const assetId of [...this.activeAssetIds]) {
      if (!this.activeTranscodes.has(assetId) && this.runningCount === 0) {
        this.activeAssetIds.delete(assetId);
        pruned += 1;
      }
    }

    return pruned;
  }

  updatePlayhead(frame: number): void {
    this.updateViewportPriority(frame, this.visibleRange);
  }

  /**
   * Dynamically reprioritize pending proxy queue around the current playhead
   * and visible viewport window [startFrame, endFrame].
   */
  updateViewportPriority(
    playheadFrame: number,
    visibleRange?: VisibleFrameRange | null,
  ): void {
    this.playheadFrame = Math.max(0, Math.round(playheadFrame));
    if (visibleRange !== undefined) {
      if (visibleRange === null) {
        this.visibleRange = null;
      } else {
        const startFrame = Math.max(0, Math.round(visibleRange.startFrame));
        const endFrame = Math.max(startFrame, Math.round(visibleRange.endFrame));
        this.visibleRange = { startFrame, endFrame };
      }
    }
    this.sortQueueByPlayhead();
  }

  private abortActiveTranscodesForPause(): void {
    for (const active of this.activeTranscodes.values()) {
      active.abortedByPause = true;
      if (active.proc && active.proc.exitCode === null && active.proc.signalCode === null) {
        try {
          active.proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        if (!active.killTimer) {
          active.killTimer = setTimeout(() => {
            active.killTimer = null;
            try {
              if (active.proc && active.proc.exitCode === null && active.proc.signalCode === null) {
                active.proc.kill('SIGKILL');
              }
            } catch {
              // ignore
            }
          }, 500);
        }
      }
    }
  }

  private applyPauseState(): void {
    if (this.disposed) return;
    const anyBusy = this.playbackBusy || this.scrubBusy;

    if (anyBusy) {
      if (this.resumeTimer !== null) {
        clearTimeout(this.resumeTimer);
        this.resumeTimer = null;
      }
      this.pausedByPlayback = true;
      this.abortActiveTranscodesForPause();
      return;
    }

    if (!this.pausedByPlayback && this.resumeTimer === null) return;
    if (this.resumeTimer !== null) {
      clearTimeout(this.resumeTimer);
    }
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      if (this.disposed || this.playbackBusy || this.scrubBusy) return;
      this.pausedByPlayback = false;
      this.sortQueueByPlayhead();
      this.pump();
    }, PLAYBACK_RESUME_DELAY_MS);
  }

  /**
   * Windows-safe playback yielding:
   * - Never uses POSIX SIGSTOP.
   * - Stops dispatching new jobs while busy.
   * - Aborts any active FFmpeg transcode, deletes its `.tmp-*.mp4` partial file,
   *   and re-queues the job to the front of the queue.
   * - Resumes 600ms after playback/scrubbing/zooming stops.
   */
  setPausedByPlayback(busy: boolean): void {
    this.playbackBusy = Boolean(busy);
    this.applyPauseState();
  }

  /**
   * Windows-safe timeline scrubbing/dragging yielding:
   * Shares the same pause/abort/requeue guard with active playback so proxy
   * transcodes yield immediately whenever the user scrubs or drags clips.
   */
  setPausedByScrub(busy: boolean): void {
    this.scrubBusy = Boolean(busy);
    this.applyPauseState();
  }

  private isJobInVisibleRange(job: ProxyJob): boolean {
    const range = this.visibleRange;
    if (!range) return false;
    const jobStart = job.clipStartFrame;
    const jobEnd = Math.max(jobStart, job.clipEndFrame ?? jobStart);
    return jobEnd >= range.startFrame && jobStart <= range.endFrame;
  }

  private distanceToPlayhead(job: ProxyJob): number {
    const start = job.clipStartFrame;
    const end = Math.max(start, job.clipEndFrame ?? start);
    if (this.playheadFrame >= start && this.playheadFrame <= end) {
      return 0;
    }
    return Math.min(Math.abs(start - this.playheadFrame), Math.abs(end - this.playheadFrame));
  }

  private sortQueueByPlayhead(): void {
    this.queue.sort((a, b) => {
      if (Boolean(a.force) !== Boolean(b.force)) {
        return a.force ? -1 : 1;
      }
      if (this.visibleRange) {
        const aIn = this.isJobInVisibleRange(a);
        const bIn = this.isJobInVisibleRange(b);
        if (aIn !== bIn) {
          return aIn ? -1 : 1;
        }
      }
      return this.distanceToPlayhead(a) - this.distanceToPlayhead(b);
    });
  }

  async enqueueProxy(
    assetId: string,
    srcPath: string,
    opts?: EnqueueProxyOptions,
  ): Promise<ProxyUpdateEvent> {
    if (this.disposed) {
      return { assetId, srcPath, proxyPath: null, status: 'idle', reason: 'disposed' };
    }
    const normalized = getPlatformAdapter().normalizePath(srcPath);
    if (!existsSync(normalized)) {
      return this.emitUpdated({
        assetId,
        srcPath: normalized,
        proxyPath: null,
        status: 'failed',
        reason: 'source-not-found',
        error: `Source file not found: ${normalized}`,
      });
    }

    const proxyPath = await this.computeProxyPath(normalized);
    if (existsSync(proxyPath)) {
      this.readyProxies.set(assetId, proxyPath);
      this.proxyToSource.set(proxyPath, normalized);
      this.touchFileAccess(proxyPath);
      return this.emitUpdated({
        assetId,
        srcPath: normalized,
        proxyPath,
        status: 'ready',
        progress: 1,
        reason: 'cached',
      });
    }

    const clipStartFrame = opts?.priorityFrame ?? this.playheadFrame;
    const clipEndFrame = opts?.priorityEndFrame;
    const force = Boolean(opts?.force);

    const existing = this.queue.find((q) => q.assetId === assetId && q.srcPath === normalized);
    if (existing) {
      existing.clipStartFrame =
        opts?.priorityFrame !== undefined
          ? opts.priorityFrame
          : Math.min(existing.clipStartFrame, clipStartFrame);
      if (clipEndFrame !== undefined) {
        existing.clipEndFrame = clipEndFrame;
      }
      existing.force = existing.force || force;
      existing.proxyPath = proxyPath;
      existing.maxWidth = this.maxWidth;
      existing.maxHeight = this.maxHeight;
      this.sortQueueByPlayhead();
      this.pump();
      return (
        this.assetStatuses.get(assetId) ??
        this.emitUpdated({
          assetId,
          srcPath: normalized,
          proxyPath: null,
          status: 'queued',
        })
      );
    }

    if (this.activeAssetIds.has(assetId)) {
      const active = this.activeTranscodes.get(assetId);
      if (active && force) active.job.force = true;
      return (
        this.assetStatuses.get(assetId) ?? {
          assetId,
          srcPath: normalized,
          proxyPath: null,
          status: 'running',
        }
      );
    }

    const job: ProxyJob = {
      assetId,
      srcPath: normalized,
      clipStartFrame,
      ...(clipEndFrame !== undefined ? { clipEndFrame } : {}),
      maxWidth: this.maxWidth,
      maxHeight: this.maxHeight,
      proxyPath,
      force,
    };
    this.queue.push(job);
    const evt = this.emitUpdated({
      assetId,
      srcPath: normalized,
      proxyPath: null,
      status: 'queued',
      reason: force ? 'forced' : 'auto',
    });
    this.sortQueueByPlayhead();
    this.pump();
    return evt;
  }

  async schedule(job: ProxyJob): Promise<string | null> {
    const res = await this.enqueueProxy(job.assetId, job.srcPath, {
      force: job.force ?? true,
      priorityFrame: job.clipStartFrame,
    });
    return res.status === 'ready' ? res.proxyPath : null;
  }

  private pump(): void {
    if (this.disposed || this.pausedByPlayback) return;
    while (this.runningCount < this.concurrency && this.queue.length > 0 && !this.pausedByPlayback) {
      const next = this.queue.shift()!;
      this.runningCount += 1;
      this.activeAssetIds.add(next.assetId);
      void this.processJob(next).finally(() => {
        this.runningCount -= 1;
        this.activeAssetIds.delete(next.assetId);
        this.pump();
      });
    }
  }

  private async shouldGenerateProxy(job: ProxyJob): Promise<{ needed: boolean; reason: string }> {
    if (job.force) return { needed: true, reason: 'forced' };

    const ffprobePath = await this.ffprobePathPromise;
    const probed = await probeMedia(job.srcPath, 30, ffprobePath);
    if (probed.kind !== 'video') {
      return { needed: false, reason: 'non-video' };
    }

    const w = probed.width ?? 0;
    const h = probed.height ?? 0;
    const longEdge = Math.max(w, h);
    const shortEdge = Math.min(w, h);
    if (longEdge >= 1920 || shortEdge >= 1080) {
      return { needed: true, reason: '1080p-plus' };
    }

    const codec = (probed.codec ?? '').toLowerCase();
    if (codec && !DIRECT_CODECS.has(codec)) {
      return { needed: true, reason: 'unstable-codec' };
    }
    if (probed.pixFmt && HIGH_BIT_DEPTH_RE.test(probed.pixFmt)) {
      return { needed: true, reason: 'high-bit-depth' };
    }
    if (probed.fps >= 48) {
      return { needed: true, reason: 'high-framerate' };
    }

    if (probed.sizeBytes && probed.durationSec > 0) {
      const estimatedBitrate = (probed.sizeBytes * 8) / probed.durationSec;
      if (estimatedBitrate >= HD_BITRATE_THRESHOLD) {
        return { needed: true, reason: 'high-bitrate' };
      }
    }

    if (probed.durationSec > LONG_GOP_GAP_SECONDS * 2) {
      try {
        const kf = await probeKeyframes(job.srcPath, this.cacheRoot, ffprobePath);
        if (kf.keyframesSec.length > 0) {
          let prev = 0;
          let maxGap = kf.keyframesSec[0]!;
          for (const t of kf.keyframesSec) {
            maxGap = Math.max(maxGap, t - prev);
            prev = t;
          }
          maxGap = Math.max(maxGap, probed.durationSec - prev);
          if (maxGap > LONG_GOP_GAP_SECONDS) {
            return { needed: true, reason: 'long-gop' };
          }
        }
      } catch {
        // Keyframe probe failure should not block playback; fall back conservatively.
      }
    }

    return { needed: false, reason: 'source-compatible' };
  }

  private requeueFront(job: ProxyJob): void {
    if (this.disposed) return;
    if (!this.queue.some((q) => q.assetId === job.assetId && q.srcPath === job.srcPath)) {
      this.queue.unshift(job);
    }
    this.emitUpdated({
      assetId: job.assetId,
      srcPath: job.srcPath,
      proxyPath: null,
      status: 'queued',
      reason: this.scrubBusy && !this.playbackBusy ? 'paused-by-scrub' : 'paused-by-playback',
    });
  }

  private async processJob(job: ProxyJob): Promise<void> {
    if (this.disposed) return;
    if (this.pausedByPlayback) {
      this.requeueFront(job);
      return;
    }

    if (!job.proxyPath) {
      job.proxyPath = await this.computeProxyPath(job.srcPath, job.maxWidth ?? this.maxWidth);
    }

    if (existsSync(job.proxyPath)) {
      this.readyProxies.set(job.assetId, job.proxyPath);
      this.proxyToSource.set(job.proxyPath, job.srcPath);
      this.touchFileAccess(job.proxyPath);
      this.emitUpdated({
        assetId: job.assetId,
        srcPath: job.srcPath,
        proxyPath: job.proxyPath,
        status: 'ready',
        progress: 1,
        reason: 'cached',
      });
      return;
    }

    this.emitUpdated({
      assetId: job.assetId,
      srcPath: job.srcPath,
      proxyPath: null,
      status: 'probing',
      reason: 'probing',
    });

    let decision: { needed: boolean; reason: string };
    try {
      decision = await this.shouldGenerateProxy(job);
    } catch (err) {
      if (this.pausedByPlayback) {
        this.requeueFront(job);
        return;
      }
      this.emitUpdated({
        assetId: job.assetId,
        srcPath: job.srcPath,
        proxyPath: null,
        status: 'failed',
        reason: 'probe-failed',
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (this.disposed) return;
    if (this.pausedByPlayback) {
      this.requeueFront(job);
      return;
    }

    if (!decision.needed) {
      this.emitUpdated({
        assetId: job.assetId,
        srcPath: job.srcPath,
        proxyPath: null,
        status: 'not-needed',
        reason: decision.reason,
      });
      return;
    }

    const hwPolicy = await this.hwPolicyPromise;
    if (this.disposed) return;
    if (this.pausedByPlayback) {
      this.requeueFront(job);
      return;
    }

    await this.transcodeJob(job, decision.reason, hwPolicy);
  }

  private async transcodeJob(
    job: ProxyJob,
    reason: string,
    hwPolicy: HwPolicy | null,
  ): Promise<void> {
    if (this.disposed || !job.proxyPath) return;
    if (this.pausedByPlayback) {
      this.requeueFront(job);
      return;
    }

    await mkdir(this.cacheDir, { recursive: true });
    const tmpPath = `${job.proxyPath}.tmp-${process.pid}-${randomUUID().slice(0, 6)}.mp4`;
    const ffmpegPath = await this.ffmpegPathPromise;
    const widthLimit = job.maxWidth ?? this.maxWidth;
    const heightLimit = job.maxHeight ?? this.maxHeight;

    const active: ActiveTranscode = {
      job,
      proc: null,
      tmpPath,
      abortedByPause: false,
      killTimer: null,
    };
    this.activeTranscodes.set(job.assetId, active);
    this.activeTmpPaths.add(tmpPath);

    this.emitUpdated({
      assetId: job.assetId,
      srcPath: job.srcPath,
      proxyPath: null,
      status: 'running',
      progress: 0,
      reason,
    });

    const proxyThreads = String(Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2))));
    const runAttempt = (encoder: string, hwDecode: HwDecodeMethod): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (this.disposed || this.pausedByPlayback) {
          if (this.pausedByPlayback) active.abortedByPause = true;
          reject(new Error('Transcode cancelled before spawn'));
          return;
        }

        const args: string[] = [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-y',
        ];
        if (hwDecode !== 'none') {
          args.push('-hwaccel', hwDecode);
        }
        args.push(
          '-i',
          job.srcPath,
          '-vf',
          `scale='min(${widthLimit},iw)':'min(${heightLimit},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
          '-g',
          '15',
          '-keyint_min',
          '15',
          ...buildProxyEncoderArgs(encoder, proxyThreads),
          '-an',
          ...FFMPEG_PRIVACY_STRIP_ARGS,
          '-movflags',
          '+faststart',
          tmpPath,
        );

        const proc = spawn(ffmpegPath, args, {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        active.proc = proc;

        let stderr = '';
        proc.stderr?.on('data', (c: Buffer) => {
          if (stderr.length < 2048) stderr += c.toString('utf8');
        });
        proc.on('error', (err) => {
          active.proc = null;
          if (active.killTimer) {
            clearTimeout(active.killTimer);
            active.killTimer = null;
          }
          reject(err);
        });
        proc.on('close', (code) => {
          active.proc = null;
          if (active.killTimer) {
            clearTimeout(active.killTimer);
            active.killTimer = null;
          }
          if (active.abortedByPause) {
            reject(new Error('Paused by playback activity'));
          } else if (code === 0 && existsSync(tmpPath)) {
            resolve();
          } else {
            reject(new Error(`代理生成失败 (${encoder}, ${code}): ${stderr}`));
          }
        });
      });

    const useHw = this.hwPolicyMode !== 'off';
    const preferredEncoder = useHw
      ? (this.hwEncoderOverride ?? hwPolicy?.hwEncodeH264 ?? 'libx264')
      : 'libx264';
    const hwDecodeCandidate: HwDecodeMethod =
      useHw && preferredEncoder !== 'libx264' ? (hwPolicy?.hwDecode?.[0] ?? 'none') : 'none';

    const attempts: Array<{ encoder: string; hwDecode: HwDecodeMethod }> = [
      { encoder: preferredEncoder, hwDecode: hwDecodeCandidate },
    ];
    if (preferredEncoder !== 'libx264') {
      if (!this.hwEncoderOverride) {
        if (hwDecodeCandidate !== 'none') {
          attempts.push({ encoder: preferredEncoder, hwDecode: 'none' });
        }
        for (const avail of hwPolicy?.availableEncoders ?? []) {
          if (avail.startsWith('h264_') && avail !== preferredEncoder && avail !== 'libx264') {
            attempts.push({ encoder: avail, hwDecode: 'none' });
          }
        }
      }
      attempts.push({ encoder: 'libx264', hwDecode: 'none' });
    }
    let encoderUsed = preferredEncoder;

    try {
      let lastErr: unknown = null;
      let succeeded = false;
      for (let i = 0; i < attempts.length; i += 1) {
        const attempt = attempts[i]!;
        encoderUsed = attempt.encoder;
        try {
          await runAttempt(attempt.encoder, attempt.hwDecode);
          succeeded = true;
          break;
        } catch (hwErr) {
          lastErr = hwErr;
          await unlink(tmpPath).catch(() => {});
          if (
            active.abortedByPause ||
            this.disposed ||
            !existsSync(job.srcPath) ||
            i === attempts.length - 1
          ) {
            throw hwErr;
          }
          if (this.pausedByPlayback) {
            active.abortedByPause = true;
            throw new Error('Paused by playback activity');
          }
        }
      }
      if (!succeeded && lastErr !== null) throw lastErr;

      if (!this.disposed && !active.abortedByPause) {
        await rename(tmpPath, job.proxyPath);
        this.readyProxies.set(job.assetId, job.proxyPath);
        this.proxyToSource.set(job.proxyPath, job.srcPath);
        this.touchFileAccess(job.proxyPath);
        this.emitUpdated({
          assetId: job.assetId,
          srcPath: job.srcPath,
          proxyPath: job.proxyPath,
          status: 'ready',
          progress: 1,
          reason,
          encoderUsed,
        });
        void this.cleanupCaches('auto').catch(() => {});
      } else {
        await unlink(tmpPath).catch(() => {});
        if (active.abortedByPause && !this.disposed) {
          this.requeueFront(job);
        }
      }
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      if (active.abortedByPause && !this.disposed) {
        this.requeueFront(job);
      } else if (!this.disposed) {
        this.emitUpdated({
          assetId: job.assetId,
          srcPath: job.srcPath,
          proxyPath: null,
          status: 'failed',
          reason,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (active.killTimer) {
        clearTimeout(active.killTimer);
        active.killTimer = null;
      }
      this.activeTranscodes.delete(job.assetId);
      this.activeTmpPaths.delete(tmpPath);
    }
  }

  private async scanPoolDir(
    dir: string,
  ): Promise<Array<{ path: string; bytes: number; lastAccessMs: number; isTmp: boolean }>> {
    const names = await readdir(dir).catch(() => [] as string[]);
    const results: Array<{ path: string; bytes: number; lastAccessMs: number; isTmp: boolean }> = [];
    for (const name of names) {
      const fullPath = path.join(dir, name);
      const info = await stat(fullPath).catch(() => null);
      if (!info?.isFile()) continue;
      results.push({
        path: fullPath,
        bytes: info.size,
        lastAccessMs: Math.max(info.atimeMs, info.mtimeMs),
        isTmp: isOrphanTempFilename(name),
      });
    }
    return results;
  }

  async getCacheStats(cacheRoot = this.cacheRoot): Promise<ProxyCacheStats> {
    const root = path.resolve(cacheRoot);
    const [proxyFiles, filmstripFiles, waveformFiles] = await Promise.all([
      this.scanPoolDir(path.join(root, 'proxies')),
      this.scanPoolDir(path.join(root, 'filmstrips')),
      this.scanPoolDir(path.join(root, 'waveforms')),
    ]);

    const proxies: CachePoolStats = { count: 0, bytes: 0 };
    const filmstrips: CachePoolStats = { count: 0, bytes: 0 };
    const waveforms: CachePoolStats = { count: 0, bytes: 0 };
    const orphanTmp: CachePoolStats = { count: 0, bytes: 0 };

    for (const f of proxyFiles) {
      if (f.isTmp) {
        orphanTmp.count += 1;
        orphanTmp.bytes += f.bytes;
      } else {
        proxies.count += 1;
        proxies.bytes += f.bytes;
      }
    }
    for (const f of filmstripFiles) {
      if (f.isTmp) {
        orphanTmp.count += 1;
        orphanTmp.bytes += f.bytes;
      } else {
        filmstrips.count += 1;
        filmstrips.bytes += f.bytes;
      }
    }
    for (const f of waveformFiles) {
      if (f.isTmp) {
        orphanTmp.count += 1;
        orphanTmp.bytes += f.bytes;
      } else {
        waveforms.count += 1;
        waveforms.bytes += f.bytes;
      }
    }

    return {
      cacheRoot: root,
      proxies: {
        ...proxies,
        maxBytes: this.proxyMaxGb > 0 ? this.proxyMaxGb * 1024 * 1024 * 1024 : 0,
        ttlDays: this.proxyTtlDays,
        resolution: this.proxyResolution,
      },
      filmstrips,
      waveforms,
      orphanTmp,
      totalBytes: proxies.bytes + filmstrips.bytes + waveforms.bytes + orphanTmp.bytes,
    };
  }

  private async resolveProtectedPaths(activePaths?: Iterable<string>): Promise<Set<string>> {
    const protectedSet = new Set<string>();
    if (!activePaths) return protectedSet;
    const adapter = getPlatformAdapter();
    const res720 = resolutionDims('720p');
    const res540 = resolutionDims('540p');

    for (const raw of activePaths) {
      if (!raw) continue;
      const norm = adapter.normalizePath(raw);
      protectedSet.add(path.resolve(norm));
      for (const [proxyPath, srcPath] of this.proxyToSource.entries()) {
        if (path.resolve(srcPath) === path.resolve(norm)) {
          protectedSet.add(path.resolve(proxyPath));
        }
      }
      if (existsSync(norm)) {
        const [p720, p540] = await Promise.all([
          this.computeProxyPathFor(norm, res720.maxWidth, res720.maxHeight, '720p').catch(() => null),
          this.computeProxyPathFor(norm, res540.maxWidth, res540.maxHeight, '540p').catch(() => null),
        ]);
        if (p720) protectedSet.add(path.resolve(p720));
        if (p540) protectedSet.add(path.resolve(p540));
      }
    }
    return protectedSet;
  }

  async cleanupCaches(
    scope: CacheCleanupScope = 'inactive',
    activePaths?: Iterable<string>,
    cacheRoot = this.cacheRoot,
  ): Promise<CacheCleanupResult> {
    const root = path.resolve(cacheRoot);
    const [proxyFiles, filmstripFiles, waveformFiles] = await Promise.all([
      this.scanPoolDir(path.join(root, 'proxies')),
      this.scanPoolDir(path.join(root, 'filmstrips')),
      this.scanPoolDir(path.join(root, 'waveforms')),
    ]);

    const protectedPaths = await this.resolveProtectedPaths(activePaths);
    let removed = 0;
    let freedBytes = 0;

    const tryDelete = async (filePath: string, bytes: number) => {
      try {
        await unlink(filePath);
        removed += 1;
        freedBytes += bytes;
        const resolved = path.resolve(filePath);
        this.proxyToSource.delete(filePath);
        for (const [assetId, readyPath] of this.readyProxies.entries()) {
          if (path.resolve(readyPath) === resolved) {
            this.readyProxies.delete(assetId);
          }
        }
        for (const [assetId, ev] of this.assetStatuses.entries()) {
          if (ev.proxyPath && path.resolve(ev.proxyPath) === resolved) {
            this.assetStatuses.delete(assetId);
          }
        }
      } catch {
        // already deleted or locked
      }
    };

    // Always clean orphan temp files that are not currently actively transcoding.
    for (const f of [...proxyFiles, ...filmstripFiles, ...waveformFiles]) {
      if (f.isTmp && !this.activeTmpPaths.has(f.path)) {
        await tryDelete(f.path, f.bytes);
      }
    }
    if (scope === 'orphan-tmp') {
      return { removed, freedBytes };
    }

    const now = Date.now();
    const ttlMs = this.proxyTtlDays > 0 ? this.proxyTtlDays * DAY_MS : 0;
    const maxBytes = this.proxyMaxGb > 0 ? this.proxyMaxGb * 1024 * 1024 * 1024 : 0;

    if (scope === 'auto' || scope === 'expired') {
      const remainingProxies: typeof proxyFiles = [];
      for (const f of proxyFiles) {
        if (f.isTmp) continue;
        const isProtected = protectedPaths.has(path.resolve(f.path));
        if (!isProtected && ttlMs > 0 && now - f.lastAccessMs > ttlMs) {
          await tryDelete(f.path, f.bytes);
        } else {
          remainingProxies.push(f);
        }
      }

      if (maxBytes > 0) {
        let totalProxyBytes = remainingProxies.reduce((sum, f) => sum + f.bytes, 0);
        if (totalProxyBytes > maxBytes) {
          const sortedLru = [...remainingProxies].sort((a, b) => a.lastAccessMs - b.lastAccessMs);
          for (const f of sortedLru) {
            if (totalProxyBytes <= maxBytes) break;
            if (protectedPaths.has(path.resolve(f.path))) continue;
            await tryDelete(f.path, f.bytes);
            totalProxyBytes -= f.bytes;
          }
        }
      }
      return { removed, freedBytes };
    }

    if (scope === 'inactive' || scope === 'all') {
      for (const f of proxyFiles) {
        if (f.isTmp) continue;
        if (protectedPaths.has(path.resolve(f.path))) continue;
        await tryDelete(f.path, f.bytes);
      }
      for (const f of [...filmstripFiles, ...waveformFiles]) {
        if (f.isTmp) continue;
        if (protectedPaths.has(path.resolve(f.path))) continue;
        await tryDelete(f.path, f.bytes);
      }
    }

    this.pruneOrphanState();
    return { removed, freedBytes };
  }

  async waitForIdle(): Promise<void> {
    while (
      this.runningCount > 0 ||
      (!this.pausedByPlayback && (this.queue.length > 0 || this.resumeTimer !== null))
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.resumeTimer !== null) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    this.queue.length = 0;
    for (const active of this.activeTranscodes.values()) {
      if (active.killTimer) {
        clearTimeout(active.killTimer);
        active.killTimer = null;
      }
      killProcessTree(active.proc);
    }
    this.activeTranscodes.clear();
    this.activeAssetIds.clear();
    for (const tmpPath of this.activeTmpPaths) {
      void unlink(tmpPath).catch(() => {});
    }
    this.activeTmpPaths.clear();
  }
}
