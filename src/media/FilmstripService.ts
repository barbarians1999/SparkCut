import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { FFMPEG_PRIVACY_STRIP_ARGS } from '../core/contracts';
import { clamp } from '../core/math';
import { getPlatformAdapter } from '../platform/index';
import { createAbortError, killProcessTree, unlinkWithRetry } from '../platform/processUtils';
import type { HwDecodeMethod } from '../platform/types';
import { probeMedia } from './ffprobe';

const FILMSTRIP_TIMEOUT_MS = 120_000;
const DEFAULT_WIDTH = 160;
const DEFAULT_HEIGHT = 90;
const DEFAULT_COUNT = 8;
const MAX_COUNT = 64;
const MAX_CONCURRENT_FILMSTRIPS = 4;
const MAX_CONCURRENT_FILMSTRIP_INPUTS = 4;

export interface FilmstripViewportContext {
  playheadMs?: number;
  visibleStartMs?: number;
  visibleEndMs?: number;
  epoch?: number;
}

export interface ExtractFilmstripOptions {
  srcPath: string;
  startMs?: number;
  endMs?: number;
  count?: number;
  width?: number;
  height?: number;
  cacheDir: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  signal?: AbortSignal;
  priority?: number;
  viewportEpoch?: number;
}

export interface FilmstripSpriteResult {
  filePath: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  frameCount: number;
  cellWidth: number;
  cellHeight: number;
  cached: boolean;
}

interface CachedProbeMeta {
  durationMs: number;
  width: number;
  height: number;
}

interface InflightFilmstripJob {
  promise: Promise<FilmstripSpriteResult>;
  controller: AbortController;
  activeSubscribers: Set<symbol>;
  startMs: number;
  endMs: number;
  priority?: number;
  viewportEpoch: number;
}

interface QueuedFilmstripRun {
  keyHash: string;
  startMs: number;
  endMs: number;
  priority?: number;
  viewportEpoch: number;
  signal: AbortSignal;
  run: () => Promise<FilmstripSpriteResult>;
  resolve: (res: FilmstripSpriteResult) => void;
  reject: (err: unknown) => void;
}

const probeMetaCache = new Map<string, CachedProbeMeta>();
const inflightProbeMeta = new Map<string, Promise<CachedProbeMeta>>();
const inflightFilmstrips = new Map<string, InflightFilmstripJob>();
const pendingFilmstripRuns: QueuedFilmstripRun[] = [];
const activeProcs = new Set<ChildProcess>();
const hwDecodeCache = new Map<string, Promise<HwDecodeMethod | null>>();
let activeFilmstripRuns = 0;
let currentFilmstripViewport: FilmstripViewportContext = { epoch: 0 };

async function getCachedHwDecodeMethod(ffmpegPath: string): Promise<HwDecodeMethod | null> {
  let pending = hwDecodeCache.get(ffmpegPath);
  if (!pending) {
    pending = getPlatformAdapter()
      .probeHwDecode(ffmpegPath)
      .then((methods) => methods.find((m) => m !== 'none') ?? null)
      .catch(() => null);
    if (hwDecodeCache.size >= 16) {
      const oldest = hwDecodeCache.keys().next().value;
      if (oldest !== undefined) hwDecodeCache.delete(oldest);
    }
    hwDecodeCache.set(ffmpegPath, pending);
  }
  return pending;
}

export function disposeFilmstripService(): void {
  for (const job of inflightFilmstrips.values()) {
    job.controller.abort();
  }
  inflightFilmstrips.clear();
  while (pendingFilmstripRuns.length > 0) {
    const q = pendingFilmstripRuns.shift()!;
    q.reject(createAbortError('Filmstrip service disposed'));
  }
  for (const proc of activeProcs) {
    killProcessTree(proc);
  }
  activeProcs.clear();
}

function filmstripTaskScore(item: Pick<QueuedFilmstripRun, 'startMs' | 'endMs' | 'priority' | 'viewportEpoch'>): number {
  const epochPenalty = Math.max(0, (currentFilmstripViewport.epoch ?? 0) - item.viewportEpoch) * 1_000_000_000;
  if (typeof item.priority === 'number' && Number.isFinite(item.priority)) {
    return epochPenalty + Math.max(0, item.priority);
  }
  const visStart = currentFilmstripViewport.visibleStartMs;
  const visEnd = currentFilmstripViewport.visibleEndMs;
  const inViewport =
    visStart !== undefined && visEnd !== undefined
      ? item.endMs >= visStart && item.startMs <= visEnd
      : true;
  const tierPenalty = inViewport ? 0 : 100_000_000;
  const playhead = currentFilmstripViewport.playheadMs;
  const dist =
    playhead !== undefined
      ? playhead >= item.startMs && playhead <= item.endMs
        ? 0
        : Math.min(Math.abs(item.startMs - playhead), Math.abs(item.endMs - playhead))
      : item.startMs;
  return epochPenalty + tierPenalty + dist;
}

function pumpFilmstripQueue(): void {
  if (activeFilmstripRuns >= MAX_CONCURRENT_FILMSTRIPS || pendingFilmstripRuns.length === 0) {
    return;
  }
  pendingFilmstripRuns.sort((a, b) => filmstripTaskScore(a) - filmstripTaskScore(b));
  while (activeFilmstripRuns < MAX_CONCURRENT_FILMSTRIPS && pendingFilmstripRuns.length > 0) {
    const next = pendingFilmstripRuns.shift()!;
    if (next.signal.aborted) {
      next.reject(createAbortError('Filmstrip extraction aborted'));
      continue;
    }
    activeFilmstripRuns += 1;
    void next
      .run()
      .then(next.resolve, next.reject)
      .finally(() => {
        activeFilmstripRuns = Math.max(0, activeFilmstripRuns - 1);
        pumpFilmstripQueue();
      });
  }
}

function scheduleFilmstripRun(
  task: Omit<QueuedFilmstripRun, 'resolve' | 'reject'>,
): Promise<FilmstripSpriteResult> {
  if (task.signal.aborted) {
    return Promise.reject(createAbortError('Filmstrip extraction aborted'));
  }
  return new Promise<FilmstripSpriteResult>((resolve, reject) => {
    const entry: QueuedFilmstripRun = { ...task, resolve, reject };
    const onAbort = () => {
      const idx = pendingFilmstripRuns.indexOf(entry);
      if (idx >= 0) {
        pendingFilmstripRuns.splice(idx, 1);
        reject(createAbortError('Filmstrip extraction aborted'));
      }
    };
    task.signal.addEventListener('abort', onAbort, { once: true });
    pendingFilmstripRuns.push({
      ...entry,
      resolve: (res) => {
        task.signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
      reject: (err) => {
        task.signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    });
    // Replace pushed entry reference so onAbort finds exact entry
    const pushed = pendingFilmstripRuns[pendingFilmstripRuns.length - 1]!;
    task.signal.removeEventListener('abort', onAbort);
    const onAbortPushed = () => {
      const idx = pendingFilmstripRuns.indexOf(pushed);
      if (idx >= 0) {
        pendingFilmstripRuns.splice(idx, 1);
        reject(createAbortError('Filmstrip extraction aborted'));
      }
    };
    task.signal.addEventListener('abort', onAbortPushed, { once: true });
    pushed.resolve = (res) => {
      task.signal.removeEventListener('abort', onAbortPushed);
      resolve(res);
    };
    pushed.reject = (err) => {
      task.signal.removeEventListener('abort', onAbortPushed);
      reject(err);
    };
    pumpFilmstripQueue();
  });
}

export function setFilmstripViewportContext(ctx: FilmstripViewportContext): void {
  currentFilmstripViewport = {
    ...currentFilmstripViewport,
    ...ctx,
    epoch: ctx.epoch ?? (currentFilmstripViewport.epoch ?? 0),
  };
  pendingFilmstripRuns.sort((a, b) => filmstripTaskScore(a) - filmstripTaskScore(b));
}

export function abortStaleFilmstripRequests(minEpoch?: number): number {
  const cutoffEpoch = minEpoch ?? (currentFilmstripViewport.epoch ?? 0);
  const visStart = currentFilmstripViewport.visibleStartMs;
  const visEnd = currentFilmstripViewport.visibleEndMs;
  let aborted = 0;

  for (let i = pendingFilmstripRuns.length - 1; i >= 0; i -= 1) {
    const q = pendingFilmstripRuns[i]!;
    const outOfEpoch = q.viewportEpoch < cutoffEpoch;
    const outOfView =
      visStart !== undefined && visEnd !== undefined && (q.endMs < visStart || q.startMs > visEnd);
    if (outOfEpoch || outOfView) {
      pendingFilmstripRuns.splice(i, 1);
      const job = inflightFilmstrips.get(q.keyHash);
      if (job && inflightFilmstrips.get(q.keyHash) === job) {
        inflightFilmstrips.delete(q.keyHash);
        job.controller.abort();
      }
      q.reject(createAbortError('Filmstrip extraction aborted'));
      aborted += 1;
    }
  }
  return aborted;
}

function clampInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return clamp(Math.round(raw), min, max);
}

function evenDim(val: number): number {
  return Math.max(2, val & ~1);
}

async function getLightProbeMeta(
  normalizedPath: string,
  size: number,
  mtimeMs: number,
  ffprobePath?: string,
): Promise<CachedProbeMeta> {
  const key = `${normalizedPath}|${size}|${mtimeMs}`;
  const hit = probeMetaCache.get(key);
  if (hit) return hit;

  const existing = inflightProbeMeta.get(key);
  if (existing) return existing;

  const pending = (async () => {
    const probed = await probeMedia(normalizedPath, 30, ffprobePath);
    const meta: CachedProbeMeta = {
      durationMs: Math.max(0, Math.round(probed.durationSec * 1000)),
      width: probed.width ?? 1920,
      height: probed.height ?? 1080,
    };
    if (probeMetaCache.size > 256) {
      const oldest = probeMetaCache.keys().next().value;
      if (oldest !== undefined) probeMetaCache.delete(oldest);
    }
    probeMetaCache.set(key, meta);
    return meta;
  })().finally(() => {
    if (inflightProbeMeta.get(key) === pending) {
      inflightProbeMeta.delete(key);
    }
  });
  inflightProbeMeta.set(key, pending);
  return pending;
}

function spawnFfmpegWithAbort(
  ffmpegPath: string,
  args: string[],
  signal?: AbortSignal,
  timeoutMs = FILMSTRIP_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError('Filmstrip extraction aborted'));
      return;
    }

    const proc: ChildProcess = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    activeProcs.add(proc);

    let stderr = '';
    let timedOut = false;
    let settled = false;

    const killChild = () => {
      try {
        proc.stderr?.destroy();
      } catch {
        // ignore
      }
      killProcessTree(proc);
    };

    const onAbort = () => {
      killChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();

    signal?.addEventListener('abort', onAbort, { once: true });

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      activeProcs.delete(proc);
      reject(err);
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      activeProcs.delete(proc);
      if (signal?.aborted) {
        reject(createAbortError('Filmstrip extraction aborted'));
      } else if (timedOut) {
        reject(new Error(`FFmpeg filmstrip timed out after ${timeoutMs}ms`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg filmstrip failed (${code}): ${stderr.slice(-400)}`));
      }
    });
  });
}

function awaitFilmstripWithSignal(
  entry: InflightFilmstripJob,
  keyHash: string,
  signal: AbortSignal | undefined,
): Promise<FilmstripSpriteResult> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError('Filmstrip extraction aborted'));
  }
  const subToken = Symbol('filmstrip-subscriber');
  entry.activeSubscribers.add(subToken);

  if (!signal) {
    return entry.promise.finally(() => {
      entry.activeSubscribers.delete(subToken);
    });
  }

  return new Promise<FilmstripSpriteResult>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      entry.activeSubscribers.delete(subToken);
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      entry.activeSubscribers.delete(subToken);
      signal.removeEventListener('abort', onAbort);
      if (entry.activeSubscribers.size === 0) {
        if (inflightFilmstrips.get(keyHash) === entry) {
          inflightFilmstrips.delete(keyHash);
        }
        entry.controller.abort();
        entry.promise.then(
          () => {
            if (!settled) {
              settled = true;
              reject(createAbortError('Filmstrip extraction aborted'));
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          },
        );
      } else {
        settled = true;
        reject(createAbortError('Filmstrip extraction aborted'));
      }
    };

    signal.addEventListener('abort', onAbort, { once: true });

    entry.promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export async function extractFilmstripSprite(
  opts: ExtractFilmstripOptions,
): Promise<FilmstripSpriteResult> {
  if (opts.signal?.aborted) {
    throw createAbortError('Filmstrip extraction aborted');
  }

  const adapter = getPlatformAdapter();
  const normalized = adapter.normalizePath(opts.srcPath);
  if (!existsSync(normalized)) {
    throw new Error(`Filmstrip source not found: ${normalized}`);
  }
  const st = await stat(normalized);
  if (!st.isFile()) {
    throw new Error(`Filmstrip source is not a file: ${normalized}`);
  }

  const count = clampInt(opts.count, DEFAULT_COUNT, 1, MAX_COUNT);
  const cellWidth = evenDim(clampInt(opts.width, DEFAULT_WIDTH, 16, 640));
  const cellHeight = evenDim(clampInt(opts.height, DEFAULT_HEIGHT, 16, 360));

  const meta = await getLightProbeMeta(normalized, st.size, st.mtimeMs, opts.ffprobePath);
  if (opts.signal?.aborted) {
    throw createAbortError('Filmstrip extraction aborted');
  }

  const durationMs = meta.durationMs > 0 ? meta.durationMs : Math.max(1, Math.round(opts.endMs ?? 5000));
  const rawStartMs = opts.startMs !== undefined && Number.isFinite(opts.startMs) ? Math.max(0, Math.round(opts.startMs)) : 0;
  const startMs = Math.min(rawStartMs, Math.max(0, durationMs - 1));
  const rawEndMs = opts.endMs !== undefined && Number.isFinite(opts.endMs) ? Math.round(opts.endMs) : durationMs;
  const endMs = Math.max(startMs + 1, Math.min(durationMs, rawEndMs));

  const filmstripsDir = path.join(opts.cacheDir, 'filmstrips');
  const keyHash = createHash('sha256')
    .update(`${normalized}|${st.size}|${st.mtimeMs}|start=${startMs}|end=${endMs}|count=${count}|w=${cellWidth}|h=${cellHeight}`)
    .digest('hex');
  const finalPath = path.join(filmstripsDir, `${keyHash}.jpg`);

  if (existsSync(finalPath)) {
    return {
      filePath: finalPath,
      startMs,
      endMs,
      durationMs,
      frameCount: count,
      cellWidth,
      cellHeight,
      cached: true,
    };
  }

  let entry = inflightFilmstrips.get(keyHash);
  if (entry && entry.controller.signal.aborted) {
    entry = undefined;
  }

  if (!entry) {
    const controller = new AbortController();
    const activeSubscribers = new Set<symbol>();
    const viewportEpoch = opts.viewportEpoch ?? (currentFilmstripViewport.epoch ?? 0);
    const jobPromise = scheduleFilmstripRun({
      keyHash,
      startMs,
      endMs,
      priority: opts.priority,
      viewportEpoch,
      signal: controller.signal,
      run: async (): Promise<FilmstripSpriteResult> => {
        if (controller.signal.aborted) {
          throw createAbortError('Filmstrip extraction aborted');
        }
        await mkdir(filmstripsDir, { recursive: true });
        const tmpPath = path.join(
          filmstripsDir,
          `${keyHash}.tmp-${process.pid}-${randomUUID().slice(0, 8)}.jpg`,
        );

        const ffmpegPath = opts.ffmpegPath ?? (await adapter.findFfmpeg());
        const hwDecodeMethod = await getCachedHwDecodeMethod(ffmpegPath);
        if (controller.signal.aborted) {
          throw createAbortError('Filmstrip extraction aborted');
        }
        const maxSeekSec = Math.max(0, durationMs / 1000 - 0.05);
        const spanMs = Math.max(1, endMs - startMs);
        const scaleCrop = `scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=increase,crop=${cellWidth}:${cellHeight}`;

        const runFfmpegWithHwFallback = async (
          buildArgs: (hw: HwDecodeMethod | null) => string[],
          outFile: string,
        ): Promise<void> => {
          if (hwDecodeMethod) {
            try {
              await spawnFfmpegWithAbort(ffmpegPath, buildArgs(hwDecodeMethod), controller.signal);
              return;
            } catch (err) {
              if (controller.signal.aborted) throw err;
              await unlinkWithRetry(outFile);
            }
          }
          await spawnFfmpegWithAbort(ffmpegPath, buildArgs(null), controller.signal);
        };

        const buildSliceArgs = (
          timesSec: readonly number[],
          outFile: string,
          qVal: string,
          hw: HwDecodeMethod | null,
        ): string[] => {
          if (timesSec.length === 1) {
            return [
              '-nostdin',
              '-hide_banner',
              '-loglevel',
              'error',
              '-y',
              ...(hw ? ['-hwaccel', hw] : []),
              '-ss',
              timesSec[0]!.toFixed(3),
              '-i',
              normalized,
              '-an',
              '-frames:v',
              '1',
              '-vf',
              scaleCrop,
              '-q:v',
              qVal,
              ...FFMPEG_PRIVACY_STRIP_ARGS,
              outFile,
            ];
          }
          const inputArgs: string[] = [];
          const filterParts: string[] = [];
          const hstackInputs: string[] = [];
          for (let i = 0; i < timesSec.length; i += 1) {
            if (hw) inputArgs.push('-hwaccel', hw);
            inputArgs.push('-ss', timesSec[i]!.toFixed(3), '-i', normalized);
            filterParts.push(`[${i}:v]trim=end_frame=1,${scaleCrop}[v${i}]`);
            hstackInputs.push(`[v${i}]`);
          }
          const filterComplex = `${filterParts.join(';')};${hstackInputs.join('')}hstack=inputs=${timesSec.length}[out]`;
          return [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            ...inputArgs,
            '-filter_complex',
            filterComplex,
            '-map',
            '[out]',
            '-an',
            '-frames:v',
            '1',
            '-q:v',
            qVal,
            ...FFMPEG_PRIVACY_STRIP_ARGS,
            outFile,
          ];
        };

        try {
          if (count === 1) {
            const tSec = Math.max(0, Math.min(maxSeekSec, (startMs + spanMs * 0.5) / 1000));
            await runFfmpegWithHwFallback(
              (hw) => buildSliceArgs([tSec], tmpPath, '3', hw),
              tmpPath,
            );
          } else if (count <= 16) {
            const sampleTimesSec: number[] = [];
            for (let i = 0; i < count; i += 1) {
              const rawSec = (startMs + ((i + 0.5) / count) * spanMs) / 1000;
              sampleTimesSec.push(Math.max(0, Math.min(maxSeekSec, rawSec)));
            }
            if (sampleTimesSec.length <= MAX_CONCURRENT_FILMSTRIP_INPUTS) {
              await runFfmpegWithHwFallback(
                (hw) => buildSliceArgs(sampleTimesSec, tmpPath, '3', hw),
                tmpPath,
              );
            } else {
              const chunkTmpPaths: string[] = [];
              try {
                for (
                  let start = 0, chunkIdx = 0;
                  start < sampleTimesSec.length;
                  start += MAX_CONCURRENT_FILMSTRIP_INPUTS, chunkIdx += 1
                ) {
                  if (controller.signal.aborted) {
                    throw createAbortError('Filmstrip extraction aborted');
                  }
                  const chunkTimes = sampleTimesSec.slice(
                    start,
                    start + MAX_CONCURRENT_FILMSTRIP_INPUTS,
                  );
                  const chunkPath = path.join(
                    filmstripsDir,
                    `${keyHash}.chunk-${chunkIdx}.tmp-${process.pid}-${randomUUID().slice(0, 8)}.jpg`,
                  );
                  chunkTmpPaths.push(chunkPath);
                  await runFfmpegWithHwFallback(
                    (hw) => buildSliceArgs(chunkTimes, chunkPath, '2', hw),
                    chunkPath,
                  );
                }

                if (controller.signal.aborted) {
                  throw createAbortError('Filmstrip extraction aborted');
                }

                const hstackArgs: string[] = [
                  '-nostdin',
                  '-hide_banner',
                  '-loglevel',
                  'error',
                  '-y',
                ];
                for (const cp of chunkTmpPaths) {
                  hstackArgs.push('-i', cp);
                }
                hstackArgs.push(
                  '-filter_complex',
                  `hstack=inputs=${chunkTmpPaths.length}`,
                  '-an',
                  '-frames:v',
                  '1',
                  '-q:v',
                  '3',
                  ...FFMPEG_PRIVACY_STRIP_ARGS,
                  tmpPath,
                );
                await spawnFfmpegWithAbort(ffmpegPath, hstackArgs, controller.signal);
              } finally {
                for (const cp of chunkTmpPaths) {
                  await unlinkWithRetry(cp);
                }
              }
            }
          } else {
            const startSec = startMs / 1000;
            const spanSec = Math.max(0.05, spanMs / 1000);
            const sampleFps = count / spanSec;
            await runFfmpegWithHwFallback(
              (hw) => [
                '-nostdin',
                '-hide_banner',
                '-loglevel',
                'error',
                '-y',
                ...(hw ? ['-hwaccel', hw] : []),
                '-ss',
                startSec.toFixed(3),
                '-t',
                spanSec.toFixed(3),
                '-i',
                normalized,
                '-an',
                '-vf',
                `fps=${sampleFps.toFixed(6)},${scaleCrop},tile=${count}x1`,
                '-frames:v',
                '1',
                '-q:v',
                '3',
                ...FFMPEG_PRIVACY_STRIP_ARGS,
                tmpPath,
              ],
              tmpPath,
            );
          }

          if (controller.signal.aborted) {
            throw createAbortError('Filmstrip extraction aborted');
          }
          if (!existsSync(tmpPath)) {
            throw new Error('FFmpeg did not produce filmstrip output');
          }

          await rename(tmpPath, finalPath);

          return {
            filePath: finalPath,
            startMs,
            endMs,
            durationMs,
            frameCount: count,
            cellWidth,
            cellHeight,
            cached: false,
          };
        } catch (err) {
          await unlinkWithRetry(tmpPath);
          throw err;
        }
      },
    });

    const newEntry: InflightFilmstripJob = {
      promise: jobPromise,
      controller,
      activeSubscribers,
      startMs,
      endMs,
      priority: opts.priority,
      viewportEpoch,
    };
    void jobPromise
      .finally(() => {
        if (inflightFilmstrips.get(keyHash) === newEntry) {
          inflightFilmstrips.delete(keyHash);
        }
      })
      .catch(() => {});
    inflightFilmstrips.set(keyHash, newEntry);
    entry = newEntry;
  }

  return awaitFilmstripWithSignal(entry, keyHash, opts.signal);
}
