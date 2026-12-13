import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, rename, stat, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import { getPlatformAdapter, probeHwPolicy } from '../platform/index';
import { probeMedia } from './ffprobe';

export const AUDIO_CACHE_SAMPLE_RATE = 48_000;
export const AUDIO_CACHE_CHANNELS = 2;
export const AUDIO_CACHE_BYTES_PER_SAMPLE = 2; // pcm_s16le
export const AUDIO_CACHE_BYTES_PER_FRAME = AUDIO_CACHE_CHANNELS * AUDIO_CACHE_BYTES_PER_SAMPLE; // 4
export const AUDIO_CACHE_BYTES_PER_SEC = AUDIO_CACHE_SAMPLE_RATE * AUDIO_CACHE_BYTES_PER_FRAME; // 192,000

export const DEFAULT_MAX_WHOLESALE_DURATION_SEC = 45 * 60; // 45 minutes
export const DEFAULT_MAX_WHOLESALE_PCM_BYTES = 512 * 1024 * 1024; // 512 MB
export const DEFAULT_AUDIO_CACHE_MAX_DISK_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const PLAYBACK_RESUME_DELAY_MS = 600;
const TOUCH_THROTTLE_MS = 60_000;
const MAX_LAZY_WINDOW_DURATION_SEC = 120;

export interface AudioAssetCacheOptions {
  cacheDir: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  maxWholesaleDurationSec?: number;
  maxWholesalePcmBytes?: number;
  maxDiskBytes?: number;
}

export interface AudioPcmWindowResult {
  sampleRate: number;
  channels: number;
  frameCount: number;
  pcmS16Le: Buffer;
  fromCache: boolean;
}

export interface AudioCacheStats {
  count: number;
  bytes: number;
  maxBytes: number;
  activeExtractions: number;
  queuedCount: number;
  orphanTmp: {
    count: number;
    bytes: number;
  };
}

export interface AudioCacheCleanupResult {
  removed: number;
  freedBytes: number;
}

export interface AudioEnqueueEntry {
  srcPath: string;
  priority?: number;
  hasAudio?: boolean;
}

interface QueuedExtractionJob {
  normalizedSrc: string;
  priority: number;
  enqueuedAt: number;
}

interface ActiveExtractionState {
  job: QueuedExtractionJob;
  proc: ChildProcess | null;
  tmpPath: string;
  abortedByPlayback: boolean;
  abortedByDispose: boolean;
  killTimer: ReturnType<typeof setTimeout> | null;
}

function createAbortError(message = 'Aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isTmpFilename(name: string): boolean {
  return (
    name.startsWith('.tmp-') ||
    /\.tmp(?:-[^.]+)?\.[^.]+$/i.test(name) ||
    /\.tmp(?:-.*)?$/i.test(name)
  );
}

export function computeAudioCacheKey(
  normalizedSrcPath: string,
  size: number,
  mtimeMs: number,
): string {
  return createHash('sha1')
    .update(`${normalizedSrcPath}|${size}|${mtimeMs}|sr=${AUDIO_CACHE_SAMPLE_RATE}|ch=${AUDIO_CACHE_CHANNELS}|fmt=s16le`)
    .digest('hex');
}

async function unlinkWithRetry(filePath: string): Promise<void> {
  const delays = [0, 25, 75, 150];
  for (let i = 0; i < delays.length; i += 1) {
    if (delays[i]! > 0) {
      await new Promise((r) => setTimeout(r, delays[i]!));
    }
    try {
      await unlink(filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return;
      if (i === delays.length - 1) return;
    }
  }
}

function killProcessTree(proc: ChildProcess | null): void {
  if (!proc || proc.killed) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }
}

export class AudioAssetCache {
  readonly audioCacheDir: string;
  private readonly ffmpegPathOverride?: string;
  private readonly ffprobePathOverride?: string;
  private readonly maxWholesaleDurationSec: number;
  private readonly maxWholesalePcmBytes: number;
  private readonly maxDiskBytes: number;

  private playbackBusy = false;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  private readonly queue: QueuedExtractionJob[] = [];
  private readonly queuedSet = new Set<string>();
  private activeExtraction: ActiveExtractionState | null = null;
  private readonly activeTmpPaths = new Set<string>();
  private readonly activeLazyProcs = new Set<ChildProcess>();
  private readonly skippedMetaKeys = new Set<string>();
  private readonly lastTouchMs = new Map<string, number>();

  private resolvedBinsPromise: Promise<{ ffmpegPath: string; ffprobePath: string }> | null = null;
  private diskCapPromise: Promise<void> | null = null;

  constructor(opts: AudioAssetCacheOptions) {
    this.audioCacheDir = path.join(path.resolve(opts.cacheDir), 'audio-cache');
    this.ffmpegPathOverride = opts.ffmpegPath;
    this.ffprobePathOverride = opts.ffprobePath;
    this.maxWholesaleDurationSec =
      opts.maxWholesaleDurationSec ?? DEFAULT_MAX_WHOLESALE_DURATION_SEC;
    this.maxWholesalePcmBytes =
      opts.maxWholesalePcmBytes ?? DEFAULT_MAX_WHOLESALE_PCM_BYTES;
    this.maxDiskBytes =
      opts.maxDiskBytes ?? DEFAULT_AUDIO_CACHE_MAX_DISK_BYTES;
  }

  private async resolveBins(): Promise<{ ffmpegPath: string; ffprobePath: string }> {
    if (this.ffmpegPathOverride && this.ffprobePathOverride) {
      return {
        ffmpegPath: this.ffmpegPathOverride,
        ffprobePath: this.ffprobePathOverride,
      };
    }
    if (!this.resolvedBinsPromise) {
      this.resolvedBinsPromise = probeHwPolicy().then((policy) => ({
        ffmpegPath: this.ffmpegPathOverride ?? policy.ffmpegPath,
        ffprobePath: this.ffprobePathOverride ?? policy.ffprobePath,
      }));
    }
    return this.resolvedBinsPromise;
  }

  isPlaybackBusy(): boolean {
    return this.playbackBusy;
  }

  setPlaybackBusy(busy: boolean): void {
    if (this.disposed) return;
    if (busy) {
      if (this.resumeTimer) {
        clearTimeout(this.resumeTimer);
        this.resumeTimer = null;
      }
      this.playbackBusy = true;
      if (this.activeExtraction && !this.activeExtraction.abortedByPlayback) {
        this.activeExtraction.abortedByPlayback = true;
        const active = this.activeExtraction;
        killProcessTree(active.proc);
        if (!active.killTimer) {
          active.killTimer = setTimeout(() => {
            try {
              active.proc?.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 1500);
          active.killTimer.unref?.();
        }
      }
      return;
    }

    if (!this.playbackBusy && this.resumeTimer === null) return;
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
    }
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      this.playbackBusy = false;
      this.pumpQueue();
    }, PLAYBACK_RESUME_DELAY_MS);
    this.resumeTimer.unref?.();
  }

  enqueueExtraction(
    srcPath: string,
    opts?: { priority?: number; hasAudio?: boolean },
  ): void {
    if (this.disposed || !srcPath) return;
    if (opts?.hasAudio === false) return;
    const normalizedSrc = getPlatformAdapter().normalizePath(srcPath);
    if (!normalizedSrc) return;
    const priority =
      typeof opts?.priority === 'number' && Number.isFinite(opts.priority) ? opts.priority : 100;

    if (this.activeExtraction?.job.normalizedSrc === normalizedSrc) {
      this.activeExtraction.job.priority = Math.min(this.activeExtraction.job.priority, priority);
      return;
    }
    if (this.queuedSet.has(normalizedSrc)) {
      const existing = this.queue.find((q) => q.normalizedSrc === normalizedSrc);
      if (existing && priority < existing.priority) {
        existing.priority = priority;
      }
      return;
    }
    this.queuedSet.add(normalizedSrc);
    this.queue.push({
      normalizedSrc,
      priority,
      enqueuedAt: Date.now(),
    });
    this.pumpQueue();
  }

  enqueueAssets(entries: readonly AudioEnqueueEntry[]): void {
    if (this.disposed || entries.length === 0) return;
    for (const entry of entries) {
      if (!entry?.srcPath || entry.hasAudio === false) continue;
      const normalizedSrc = getPlatformAdapter().normalizePath(entry.srcPath);
      if (!normalizedSrc) continue;
      const priority =
        typeof entry.priority === 'number' && Number.isFinite(entry.priority)
          ? entry.priority
          : 100;
      if (this.activeExtraction?.job.normalizedSrc === normalizedSrc) {
        this.activeExtraction.job.priority = Math.min(this.activeExtraction.job.priority, priority);
        continue;
      }
      if (this.queuedSet.has(normalizedSrc)) {
        const existing = this.queue.find((q) => q.normalizedSrc === normalizedSrc);
        if (existing && priority < existing.priority) {
          existing.priority = priority;
        }
        continue;
      }
      this.queuedSet.add(normalizedSrc);
      this.queue.push({
        normalizedSrc,
        priority,
        enqueuedAt: Date.now(),
      });
    }
    this.pumpQueue();
  }

  private pumpQueue(): void {
    if (this.disposed || this.playbackBusy || this.activeExtraction || this.queue.length === 0) {
      return;
    }
    this.queue.sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
    const next = this.queue.shift()!;
    this.queuedSet.delete(next.normalizedSrc);
    void this.runExtractionJob(next);
  }

  private async runExtractionJob(job: QueuedExtractionJob): Promise<void> {
    if (this.disposed || this.playbackBusy) {
      if (!this.disposed && !this.queuedSet.has(job.normalizedSrc)) {
        this.queuedSet.add(job.normalizedSrc);
        this.queue.unshift(job);
      }
      return;
    }

    const state: ActiveExtractionState = {
      job,
      proc: null,
      tmpPath: '',
      abortedByPlayback: false,
      abortedByDispose: false,
      killTimer: null,
    };
    this.activeExtraction = state;

    try {
      const srcStat = await stat(job.normalizedSrc).catch(() => null);
      if (!srcStat || !srcStat.isFile()) return;
      if (this.disposed || this.playbackBusy || state.abortedByPlayback) return;

      const metaKey = `${job.normalizedSrc}|${srcStat.size}|${srcStat.mtimeMs}`;
      if (this.skippedMetaKeys.has(metaKey)) return;

      const key = computeAudioCacheKey(job.normalizedSrc, srcStat.size, srcStat.mtimeMs);
      const finalPath = path.join(this.audioCacheDir, `${key}.pcm`);
      if (existsSync(finalPath)) return;

      const { ffmpegPath, ffprobePath } = await this.resolveBins();
      if (this.disposed || this.playbackBusy || state.abortedByPlayback) return;

      const probed = await probeMedia(job.normalizedSrc, 30, ffprobePath).catch(() => null);
      if (!probed || !probed.hasAudio) {
        this.rememberSkippedMetaKey(metaKey);
        return;
      }
      if (
        (probed.durationSec > 0 && probed.durationSec > this.maxWholesaleDurationSec) ||
        probed.durationSec * AUDIO_CACHE_BYTES_PER_SEC > this.maxWholesalePcmBytes
      ) {
        this.rememberSkippedMetaKey(metaKey);
        return;
      }
      if (this.disposed || this.playbackBusy || state.abortedByPlayback) return;

      await mkdir(this.audioCacheDir, { recursive: true });
      if (existsSync(finalPath)) return;

      const tmpPath = path.join(
        this.audioCacheDir,
        `${key}.tmp-${randomUUID().slice(0, 8)}.pcm`,
      );
      state.tmpPath = tmpPath;
      this.activeTmpPaths.add(tmpPath);

      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        job.normalizedSrc,
        '-vn',
        '-f',
        's16le',
        '-acodec',
        'pcm_s16le',
        '-ar',
        String(AUDIO_CACHE_SAMPLE_RATE),
        '-ac',
        String(AUDIO_CACHE_CHANNELS),
        tmpPath,
      ];

      let exceededCap = false;
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const proc = spawn(ffmpegPath, args, {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        state.proc = proc;

        // Re-check if playback or dispose raced with spawn
        if (this.disposed || this.playbackBusy || state.abortedByPlayback) {
          state.abortedByPlayback = state.abortedByPlayback || this.playbackBusy;
          state.abortedByDispose = state.abortedByDispose || this.disposed;
          killProcessTree(proc);
        }

        const capGuard = setInterval(() => {
          void stat(tmpPath)
            .then((st) => {
              if (st.size > this.maxWholesalePcmBytes) {
                exceededCap = true;
                killProcessTree(proc);
              }
            })
            .catch(() => {});
        }, 2000);
        capGuard.unref?.();

        proc.on('error', (err) => {
          clearInterval(capGuard);
          reject(err);
        });
        proc.on('close', (code) => {
          clearInterval(capGuard);
          resolve(code);
        });
      });

      if (exceededCap) {
        this.rememberSkippedMetaKey(metaKey);
        await unlinkWithRetry(tmpPath);
        return;
      }

      if (state.abortedByDispose || this.disposed || state.abortedByPlayback || exitCode !== 0) {
        await unlinkWithRetry(tmpPath);
        return;
      }

      const tmpStat = await stat(tmpPath).catch(() => null);
      if (!tmpStat || !tmpStat.isFile() || tmpStat.size > this.maxWholesalePcmBytes) {
        if (tmpStat && tmpStat.size > this.maxWholesalePcmBytes) {
          this.rememberSkippedMetaKey(metaKey);
        }
        await unlinkWithRetry(tmpPath);
        return;
      }

      await rename(tmpPath, finalPath);
      void this.enforceDiskCap().catch(() => {});
    } catch {
      if (state.tmpPath) {
        await unlinkWithRetry(state.tmpPath);
      }
    } finally {
      if (state.killTimer) {
        clearTimeout(state.killTimer);
        state.killTimer = null;
      }
      if (state.tmpPath) {
        this.activeTmpPaths.delete(state.tmpPath);
      }
      const shouldRequeue = state.abortedByPlayback && !state.abortedByDispose && !this.disposed;
      this.activeExtraction = null;
      if (shouldRequeue && !this.queuedSet.has(job.normalizedSrc)) {
        this.queuedSet.add(job.normalizedSrc);
        this.queue.unshift(job);
      }
      if (!this.disposed && !this.playbackBusy) {
        this.pumpQueue();
      }
    }
  }

  private rememberSkippedMetaKey(metaKey: string): void {
    if (this.skippedMetaKeys.size >= 2048) {
      const oldest = this.skippedMetaKeys.values().next().value;
      if (oldest !== undefined) this.skippedMetaKeys.delete(oldest);
    }
    this.skippedMetaKeys.add(metaKey);
  }

  private touchCacheFileAsync(cachePath: string): void {
    const nowMs = Date.now();
    const prev = this.lastTouchMs.get(cachePath) ?? 0;
    if (nowMs - prev < TOUCH_THROTTLE_MS) return;
    if (this.lastTouchMs.size >= 1024) {
      const oldest = this.lastTouchMs.keys().next().value;
      if (oldest !== undefined) this.lastTouchMs.delete(oldest);
    }
    this.lastTouchMs.set(cachePath, nowMs);
    const nowDate = new Date(nowMs);
    void utimes(cachePath, nowDate, nowDate).catch(() => {});
  }

  async readPcmWindow(
    srcPath: string,
    startSec: number,
    durSec: number,
    opts?: {
      sampleRate?: number;
      signal?: AbortSignal;
      autoEnqueue?: boolean;
    },
  ): Promise<AudioPcmWindowResult> {
    if (this.disposed) {
      throw new Error('AudioAssetCache 已销毁');
    }
    if (opts?.signal?.aborted) {
      throw createAbortError();
    }

    const normalizedSrc = getPlatformAdapter().normalizePath(srcPath);
    if (!normalizedSrc) {
      throw new Error('音频源路径不能为空');
    }

    const srcStat = await stat(normalizedSrc).catch(() => null);
    if (!srcStat || !srcStat.isFile()) {
      throw new Error(`找不到音频源文件: ${normalizedSrc}`);
    }
    if (opts?.signal?.aborted) {
      throw createAbortError();
    }

    const sampleRate =
      typeof opts?.sampleRate === 'number' &&
      Number.isFinite(opts.sampleRate) &&
      opts.sampleRate >= 8000 &&
      opts.sampleRate <= 192_000
        ? Math.round(opts.sampleRate)
        : AUDIO_CACHE_SAMPLE_RATE;

    const safeStartSec = Number.isFinite(startSec) ? Math.max(0, startSec) : 0;
    const safeDurSec = Number.isFinite(durSec)
      ? Math.max(0.001, Math.min(MAX_LAZY_WINDOW_DURATION_SEC, durSec))
      : 10;

    // Fast O(1) random-access byte-range read from canonical 48kHz stereo pcm_s16le sidecar
    if (sampleRate === AUDIO_CACHE_SAMPLE_RATE) {
      const key = computeAudioCacheKey(normalizedSrc, srcStat.size, srcStat.mtimeMs);
      const cachePath = path.join(this.audioCacheDir, `${key}.pcm`);
      const cacheStat = await stat(cachePath).catch(() => null);
      if (cacheStat && cacheStat.isFile()) {
        if (opts?.signal?.aborted) throw createAbortError();
        const frameStart = Math.max(0, Math.floor(safeStartSec * AUDIO_CACHE_SAMPLE_RATE));
        const requestedFrames = Math.max(1, Math.round(safeDurSec * AUDIO_CACHE_SAMPLE_RATE));
        const byteOffset = frameStart * AUDIO_CACHE_BYTES_PER_FRAME;
        const availableBytes = Math.max(0, cacheStat.size - byteOffset);
        const rawBytesToRead = Math.min(
          requestedFrames * AUDIO_CACHE_BYTES_PER_FRAME,
          availableBytes,
        );
        const alignedBytesToRead = rawBytesToRead - (rawBytesToRead % AUDIO_CACHE_BYTES_PER_FRAME);

        this.touchCacheFileAsync(cachePath);

        if (alignedBytesToRead <= 0) {
          return {
            sampleRate: AUDIO_CACHE_SAMPLE_RATE,
            channels: AUDIO_CACHE_CHANNELS,
            frameCount: 0,
            pcmS16Le: Buffer.alloc(0),
            fromCache: true,
          };
        }

        let handle: Awaited<ReturnType<typeof open>> | null = null;
        try {
          handle = await open(cachePath, 'r');
          const buf = Buffer.allocUnsafe(alignedBytesToRead);
          let offset = 0;
          while (offset < alignedBytesToRead) {
            if (opts?.signal?.aborted) throw createAbortError();
            const res = await handle.read(
              buf,
              offset,
              alignedBytesToRead - offset,
              byteOffset + offset,
            );
            if (res.bytesRead <= 0) break;
            offset += res.bytesRead;
          }
          const validBytes = offset - (offset % AUDIO_CACHE_BYTES_PER_FRAME);
          const outBuf = validBytes === buf.length ? buf : buf.subarray(0, validBytes);
          return {
            sampleRate: AUDIO_CACHE_SAMPLE_RATE,
            channels: AUDIO_CACHE_CHANNELS,
            frameCount: Math.floor(validBytes / AUDIO_CACHE_BYTES_PER_FRAME),
            pcmS16Le: outBuf,
            fromCache: true,
          };
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw err;
          }
          // Fall back cleanly to FFmpeg range decode if cachePath was evicted right after stat()
        } finally {
          if (handle) {
            await handle.close().catch(() => {});
          }
        }
      }

      if (opts?.autoEnqueue !== false) {
        this.enqueueExtraction(normalizedSrc, { priority: 10 });
      }
    }

    // Lazy single-asset FFmpeg range decode (used before sidecar finishes or for >45m assets)
    const { ffmpegPath } = await this.resolveBins();
    if (opts?.signal?.aborted) {
      throw createAbortError();
    }

    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      safeStartSec.toFixed(6),
      '-t',
      safeDurSec.toFixed(6),
      '-i',
      normalizedSrc,
      '-vn',
      '-f',
      's16le',
      '-acodec',
      'pcm_s16le',
      '-ar',
      String(sampleRate),
      '-ac',
      String(AUDIO_CACHE_CHANNELS),
      'pipe:1',
    ];

    const rawBuf = await new Promise<Buffer>((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.activeLazyProcs.add(proc);

      const chunks: Buffer[] = [];
      const errs: Buffer[] = [];
      let settled = false;

      const cleanupAbort = () => {
        if (opts?.signal) {
          opts.signal.removeEventListener('abort', onAbort);
        }
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        this.activeLazyProcs.delete(proc);
        reject(err);
      };

      const onAbort = () => {
        killProcessTree(proc);
        setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 500).unref?.();
        finishReject(createAbortError());
      };

      if (opts?.signal) {
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.stderr.on('data', (c: Buffer) => errs.push(c));
      proc.on('error', finishReject);
      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        this.activeLazyProcs.delete(proc);
        if (opts?.signal?.aborted) {
          reject(createAbortError());
          return;
        }
        if (code !== 0) {
          reject(new Error(`单素材音频切片解码失败 (${code}): ${Buffer.concat(errs).toString('utf8')}`));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
    });

    const validBytes = rawBuf.length - (rawBuf.length % AUDIO_CACHE_BYTES_PER_FRAME);
    const aligned = validBytes === rawBuf.length ? rawBuf : rawBuf.subarray(0, validBytes);
    return {
      sampleRate,
      channels: AUDIO_CACHE_CHANNELS,
      frameCount: Math.floor(validBytes / AUDIO_CACHE_BYTES_PER_FRAME),
      pcmS16Le: aligned,
      fromCache: false,
    };
  }

  private async scanCacheDir(): Promise<
    Array<{ name: string; path: string; bytes: number; lastAccessMs: number; isTmp: boolean }>
  > {
    if (!existsSync(this.audioCacheDir)) return [];
    const names = await readdir(this.audioCacheDir).catch(() => [] as string[]);
    const results: Array<{
      name: string;
      path: string;
      bytes: number;
      lastAccessMs: number;
      isTmp: boolean;
    }> = [];
    for (const name of names) {
      const fullPath = path.join(this.audioCacheDir, name);
      const info = await stat(fullPath).catch(() => null);
      if (!info?.isFile()) continue;
      results.push({
        name,
        path: fullPath,
        bytes: info.size,
        lastAccessMs: Math.max(info.atimeMs, info.mtimeMs),
        isTmp: isTmpFilename(name),
      });
    }
    return results;
  }

  async enforceDiskCap(protectedPaths?: Iterable<string>): Promise<AudioCacheCleanupResult> {
    if (this.diskCapPromise) {
      await this.diskCapPromise.catch(() => {});
    }
    let result: AudioCacheCleanupResult = { removed: 0, freedBytes: 0 };
    const run = async () => {
      result = await this.cleanup('auto', protectedPaths);
    };
    this.diskCapPromise = run();
    try {
      await this.diskCapPromise;
    } finally {
      this.diskCapPromise = null;
    }
    return result;
  }

  async sweepOrphanTemps(maxAgeMs = 0): Promise<AudioCacheCleanupResult> {
    const files = await this.scanCacheDir();
    const now = Date.now();
    let removed = 0;
    let freedBytes = 0;
    for (const f of files) {
      if (!f.isTmp || this.activeTmpPaths.has(f.path)) continue;
      if (maxAgeMs > 0 && now - f.lastAccessMs < maxAgeMs) continue;
      try {
        await unlink(f.path);
        removed += 1;
        freedBytes += f.bytes;
      } catch {
        // ignore
      }
    }
    return { removed, freedBytes };
  }

  async getStats(): Promise<AudioCacheStats> {
    const files = await this.scanCacheDir();
    let count = 0;
    let bytes = 0;
    const orphanTmp = { count: 0, bytes: 0 };
    for (const f of files) {
      if (f.isTmp) {
        orphanTmp.count += 1;
        orphanTmp.bytes += f.bytes;
      } else {
        count += 1;
        bytes += f.bytes;
      }
    }
    return {
      count,
      bytes,
      maxBytes: this.maxDiskBytes,
      activeExtractions: this.activeExtraction ? 1 : 0,
      queuedCount: this.queue.length,
      orphanTmp,
    };
  }

  async cleanup(
    scope: 'auto' | 'inactive' | 'all' | 'orphan-tmp' = 'inactive',
    activePaths?: Iterable<string>,
  ): Promise<AudioCacheCleanupResult> {
    const files = await this.scanCacheDir();
    let removed = 0;
    let freedBytes = 0;

    const tryDelete = async (filePath: string, bytes: number) => {
      try {
        await unlink(filePath);
        removed += 1;
        freedBytes += bytes;
      } catch {
        // ignore
      }
    };

    for (const f of files) {
      if (f.isTmp && !this.activeTmpPaths.has(f.path)) {
        await tryDelete(f.path, f.bytes);
      }
    }
    if (scope === 'orphan-tmp') {
      return { removed, freedBytes };
    }

    if (scope === 'all') {
      this.queue.length = 0;
      this.queuedSet.clear();
      if (this.activeExtraction) {
        this.activeExtraction.abortedByDispose = true;
        killProcessTree(this.activeExtraction.proc);
      }
      for (const f of files) {
        if (!f.isTmp) {
          await tryDelete(f.path, f.bytes);
        }
      }
      return { removed, freedBytes };
    }

    const protectedFilenames = new Set<string>();
    if (activePaths) {
      const adapter = getPlatformAdapter();
      for (const raw of activePaths) {
        if (!raw) continue;
        const norm = adapter.normalizePath(raw);
        const st = await stat(norm).catch(() => null);
        if (st?.isFile()) {
          protectedFilenames.add(`${computeAudioCacheKey(norm, st.size, st.mtimeMs)}.pcm`);
        }
      }
    }

    const livePcmFiles = files.filter((f) => !f.isTmp);
    if (scope === 'inactive') {
      for (const f of livePcmFiles) {
        if (!protectedFilenames.has(f.name)) {
          await tryDelete(f.path, f.bytes);
        }
      }
      return { removed, freedBytes };
    }

    // scope === 'auto': enforce bounded LRU disk cap
    if (this.maxDiskBytes > 0) {
      let totalBytes = livePcmFiles.reduce((sum, f) => sum + f.bytes, 0);
      if (totalBytes > this.maxDiskBytes) {
        const sortedOldestFirst = [...livePcmFiles].sort(
          (a, b) => a.lastAccessMs - b.lastAccessMs,
        );
        for (const f of sortedOldestFirst) {
          if (totalBytes <= this.maxDiskBytes) break;
          if (protectedFilenames.has(f.name)) continue;
          await tryDelete(f.path, f.bytes);
          totalBytes -= f.bytes;
        }
      }
    }

    return { removed, freedBytes };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    this.queue.length = 0;
    this.queuedSet.clear();

    if (this.activeExtraction) {
      this.activeExtraction.abortedByDispose = true;
      killProcessTree(this.activeExtraction.proc);
      if (this.activeExtraction.killTimer) {
        clearTimeout(this.activeExtraction.killTimer);
        this.activeExtraction.killTimer = null;
      }
      if (this.activeExtraction.tmpPath) {
        await unlinkWithRetry(this.activeExtraction.tmpPath);
      }
    }

    for (const proc of this.activeLazyProcs) {
      killProcessTree(proc);
    }
    this.activeLazyProcs.clear();
  }
}
