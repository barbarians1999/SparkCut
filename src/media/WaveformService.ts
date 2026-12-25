import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { clamp, clamp01 } from '../core/math';
import { getPlatformAdapter } from '../platform/index';
import { createAbortError, killProcessTree, unlinkWithRetry } from '../platform/processUtils';
import { probeMedia } from './ffprobe';

const WAVEFORM_SAMPLE_RATE = 8000;
const WAVEFORM_TIMEOUT_MS = 180_000;
const DEFAULT_SAMPLES = 2000;
const MAX_SAMPLES = 48_000;
const SUB_BIN_TARGET_CAP = 65_536;
const MAX_CONCURRENT_WAVEFORMS = 3;

export interface WaveformViewportContext {
  playheadMs?: number;
  visibleStartMs?: number;
  visibleEndMs?: number;
  epoch?: number;
}

export interface ExtractWaveformOptions {
  srcPath: string;
  samples?: number;
  cacheDir: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  signal?: AbortSignal;
  priority?: number;
  viewportEpoch?: number;
}

export interface WaveformPeaksResult {
  samples: number[];
  durationSec: number;
}

interface CachedAudioProbeMeta {
  hasAudio: boolean;
  durationSec: number;
}

interface InflightWaveformJob {
  promise: Promise<WaveformPeaksResult>;
  controller: AbortController;
  activeSubscribers: Set<symbol>;
  priority?: number;
  viewportEpoch: number;
}

interface QueuedWaveformRun {
  keyHash: string;
  priority?: number;
  viewportEpoch: number;
  signal: AbortSignal;
  run: () => Promise<WaveformPeaksResult>;
  resolve: (res: WaveformPeaksResult) => void;
  reject: (err: unknown) => void;
}

const audioProbeCache = new Map<string, CachedAudioProbeMeta>();
const inflightAudioProbes = new Map<string, Promise<CachedAudioProbeMeta>>();
const inflightWaveforms = new Map<string, InflightWaveformJob>();
const pendingWaveformRuns: QueuedWaveformRun[] = [];
const activeProcs = new Set<ChildProcess>();
let activeWaveformRuns = 0;
let currentWaveformViewport: WaveformViewportContext = { epoch: 0 };

export function disposeWaveformService(): void {
  for (const job of inflightWaveforms.values()) {
    job.controller.abort();
  }
  inflightWaveforms.clear();
  while (pendingWaveformRuns.length > 0) {
    const q = pendingWaveformRuns.shift()!;
    q.reject(createAbortError('Waveform service disposed'));
  }
  for (const proc of activeProcs) {
    killProcessTree(proc);
  }
  activeProcs.clear();
}

function waveformTaskScore(item: Pick<QueuedWaveformRun, 'priority' | 'viewportEpoch'>): number {
  const epochPenalty = Math.max(0, (currentWaveformViewport.epoch ?? 0) - item.viewportEpoch) * 1_000_000_000;
  const prio =
    typeof item.priority === 'number' && Number.isFinite(item.priority)
      ? Math.max(0, item.priority)
      : 500_000_000;
  return epochPenalty + prio;
}

function pumpWaveformQueue(): void {
  if (activeWaveformRuns >= MAX_CONCURRENT_WAVEFORMS || pendingWaveformRuns.length === 0) {
    return;
  }
  pendingWaveformRuns.sort((a, b) => waveformTaskScore(a) - waveformTaskScore(b));
  while (activeWaveformRuns < MAX_CONCURRENT_WAVEFORMS && pendingWaveformRuns.length > 0) {
    const next = pendingWaveformRuns.shift()!;
    if (next.signal.aborted) {
      next.reject(createAbortError('Waveform extraction aborted'));
      continue;
    }
    activeWaveformRuns += 1;
    void next
      .run()
      .then(next.resolve, next.reject)
      .finally(() => {
        activeWaveformRuns = Math.max(0, activeWaveformRuns - 1);
        pumpWaveformQueue();
      });
  }
}

function scheduleWaveformRun(
  task: Omit<QueuedWaveformRun, 'resolve' | 'reject'>,
): Promise<WaveformPeaksResult> {
  if (task.signal.aborted) {
    return Promise.reject(createAbortError('Waveform extraction aborted'));
  }
  return new Promise<WaveformPeaksResult>((resolve, reject) => {
    const entry: QueuedWaveformRun = { ...task, resolve, reject };
    const onAbort = () => {
      const idx = pendingWaveformRuns.indexOf(entry);
      if (idx >= 0) {
        pendingWaveformRuns.splice(idx, 1);
        reject(createAbortError('Waveform extraction aborted'));
      }
    };
    entry.resolve = (res) => {
      task.signal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    entry.reject = (err) => {
      task.signal.removeEventListener('abort', onAbort);
      reject(err);
    };
    task.signal.addEventListener('abort', onAbort, { once: true });
    pendingWaveformRuns.push(entry);
    pumpWaveformQueue();
  });
}

export function setWaveformViewportContext(ctx: WaveformViewportContext): void {
  currentWaveformViewport = {
    ...currentWaveformViewport,
    ...ctx,
    epoch: ctx.epoch ?? (currentWaveformViewport.epoch ?? 0),
  };
  pendingWaveformRuns.sort((a, b) => waveformTaskScore(a) - waveformTaskScore(b));
}

export function abortStaleWaveformRequests(minEpoch?: number): number {
  const cutoffEpoch = minEpoch ?? (currentWaveformViewport.epoch ?? 0);
  let aborted = 0;
  for (let i = pendingWaveformRuns.length - 1; i >= 0; i -= 1) {
    const q = pendingWaveformRuns[i]!;
    if (q.viewportEpoch < cutoffEpoch) {
      pendingWaveformRuns.splice(i, 1);
      const job = inflightWaveforms.get(q.keyHash);
      if (job && inflightWaveforms.get(q.keyHash) === job) {
        inflightWaveforms.delete(q.keyHash);
        job.controller.abort();
      }
      q.reject(createAbortError('Waveform extraction aborted'));
      aborted += 1;
    }
  }
  return aborted;
}

async function getLightAudioProbeMeta(
  normalizedPath: string,
  size: number,
  mtimeMs: number,
  ffprobePath?: string,
): Promise<CachedAudioProbeMeta> {
  const key = `${normalizedPath}|${size}|${mtimeMs}`;
  const hit = audioProbeCache.get(key);
  if (hit) {
    audioProbeCache.delete(key);
    audioProbeCache.set(key, hit);
    return hit;
  }
  const existing = inflightAudioProbes.get(key);
  if (existing) return existing;

  const pending = (async () => {
    const probed = await probeMedia(normalizedPath, 30, ffprobePath);
    const meta: CachedAudioProbeMeta = {
      hasAudio: Boolean(probed.hasAudio),
      durationSec: Math.max(0, probed.durationSec),
    };
    if (audioProbeCache.size >= 256) {
      const oldest = audioProbeCache.keys().next().value;
      if (oldest !== undefined) audioProbeCache.delete(oldest);
    }
    audioProbeCache.set(key, meta);
    return meta;
  })().finally(() => {
    if (inflightAudioProbes.get(key) === pending) {
      inflightAudioProbes.delete(key);
    }
  });
  inflightAudioProbes.set(key, pending);
  return pending;
}

function clampSamples(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_SAMPLES;
  return clamp(Math.round(raw), 16, MAX_SAMPLES);
}

function resampleToTarget(subBins: readonly number[], targetCount: number): number[] {
  if (targetCount <= 0) return [];
  if (subBins.length === 0) return new Array<number>(targetCount).fill(0);

  const out = new Array<number>(targetCount);
  const n = subBins.length;
  for (let i = 0; i < targetCount; i += 1) {
    const startIdx = Math.floor((i / targetCount) * n);
    const endIdx = Math.max(startIdx + 1, Math.floor(((i + 1) / targetCount) * n));
    let maxVal = 0;
    for (let j = startIdx; j < endIdx && j < n; j += 1) {
      const v = subBins[j] ?? 0;
      if (v > maxVal) maxVal = v;
    }
    const clamped = clamp01(maxVal);
    out[i] = Math.round(clamped * 255);
  }
  return out;
}

function decodePcmPeaks(
  ffmpegPath: string,
  srcPath: string,
  targetSamples: number,
  signal?: AbortSignal,
): Promise<{ samples: number[]; decodedSampleCount: number }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError('Waveform extraction aborted'));
      return;
    }

    const proc: ChildProcess = spawn(
      ffmpegPath,
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        srcPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        String(WAVEFORM_SAMPLE_RATE),
        '-f',
        'f32le',
        'pipe:1',
      ],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    activeProcs.add(proc);

    let carry: Buffer | null = null;
    let stderr = '';
    let timedOut = false;
    let settled = false;

    // Pyramid accumulator: collects peaks per `stride` samples; doubles stride if subBins grows past cap.
    let stride = Math.max(1, Math.floor(WAVEFORM_SAMPLE_RATE / 200)); // 40 samples (~5ms) initially
    let subBins: number[] = [];
    let currentMax = 0;
    let inCurrent = 0;
    let decodedSampleCount = 0;

    const pushSample = (absAmp: number) => {
      decodedSampleCount += 1;
      if (absAmp > currentMax) currentMax = absAmp;
      inCurrent += 1;
      if (inCurrent >= stride) {
        subBins.push(currentMax);
        currentMax = 0;
        inCurrent = 0;
        if (subBins.length >= SUB_BIN_TARGET_CAP) {
          const compacted: number[] = [];
          for (let i = 0; i < subBins.length; i += 2) {
            const a = subBins[i] ?? 0;
            const b = subBins[i + 1] ?? 0;
            compacted.push(a > b ? a : b);
          }
          subBins = compacted;
          stride *= 2;
        }
      }
    };

    const killChild = () => {
      try {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
      } catch {
        // ignore
      }
      killProcessTree(proc);
    };

    const onAbort = () => killChild();

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, WAVEFORM_TIMEOUT_MS);
    timer.unref?.();

    signal?.addEventListener('abort', onAbort, { once: true });

    proc.stdout?.on('data', (chunk: Buffer) => {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      carry = null;
      const usableBytes = buf.length - (buf.length % 4);
      if (usableBytes < buf.length) {
        carry = buf.subarray(usableBytes);
      }
      for (let offset = 0; offset < usableBytes; offset += 4) {
        const sample = buf.readFloatLE(offset);
        const absVal = Number.isFinite(sample) ? Math.abs(sample) : 0;
        pushSample(absVal);
      }
    });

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
        reject(createAbortError('Waveform extraction aborted'));
        return;
      }
      if (timedOut) {
        reject(new Error(`FFmpeg waveform timed out after ${WAVEFORM_TIMEOUT_MS}ms`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`FFmpeg waveform failed (${code}): ${stderr.slice(-400)}`));
        return;
      }
      if (inCurrent > 0) {
        subBins.push(currentMax);
      }
      resolve({
        samples: resampleToTarget(subBins, targetSamples),
        decodedSampleCount,
      });
    });
  });
}

function awaitWaveformWithSignal(
  entry: InflightWaveformJob,
  keyHash: string,
  signal: AbortSignal | undefined,
): Promise<WaveformPeaksResult> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError('Waveform extraction aborted'));
  }
  const subToken = Symbol('waveform-subscriber');
  entry.activeSubscribers.add(subToken);

  if (!signal) {
    return entry.promise.finally(() => {
      entry.activeSubscribers.delete(subToken);
    });
  }

  return new Promise<WaveformPeaksResult>((resolve, reject) => {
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
        if (inflightWaveforms.get(keyHash) === entry) {
          inflightWaveforms.delete(keyHash);
        }
        entry.controller.abort();
        entry.promise.then(
          () => {
            if (!settled) {
              settled = true;
              reject(createAbortError('Waveform extraction aborted'));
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
        reject(createAbortError('Waveform extraction aborted'));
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

export async function extractWaveformPeaks(
  opts: ExtractWaveformOptions,
): Promise<WaveformPeaksResult> {
  if (opts.signal?.aborted) {
    throw createAbortError('Waveform extraction aborted');
  }

  const adapter = getPlatformAdapter();
  const normalized = adapter.normalizePath(opts.srcPath);
  if (!existsSync(normalized)) {
    throw new Error(`Waveform source not found: ${normalized}`);
  }
  const st = await stat(normalized);
  if (!st.isFile()) {
    throw new Error(`Waveform source is not a file: ${normalized}`);
  }

  const targetSamples = clampSamples(opts.samples);
  const waveformsDir = path.join(opts.cacheDir, 'waveforms');
  const keyHash = createHash('sha256')
    .update(`${normalized}|${st.size}|${st.mtimeMs}|samples=${targetSamples}`)
    .digest('hex');
  const finalPath = path.join(waveformsDir, `${keyHash}.json`);

  if (existsSync(finalPath)) {
    try {
      const raw = await readFile(finalPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<WaveformPeaksResult>;
      if (Array.isArray(parsed.samples) && typeof parsed.durationSec === 'number') {
        return {
          samples: parsed.samples,
          durationSec: parsed.durationSec,
        };
      }
    } catch {
      // regenerate corrupt cache
    }
  }

  if (opts.signal?.aborted) {
    throw createAbortError('Waveform extraction aborted');
  }

  let entry = inflightWaveforms.get(keyHash);
  if (entry && entry.controller.signal.aborted) {
    entry = undefined;
  }

  if (!entry) {
    const controller = new AbortController();
    const activeSubscribers = new Set<symbol>();
    const viewportEpoch = opts.viewportEpoch ?? (currentWaveformViewport.epoch ?? 0);
    const jobPromise = scheduleWaveformRun({
      keyHash,
      priority: opts.priority,
      viewportEpoch,
      signal: controller.signal,
      run: async (): Promise<WaveformPeaksResult> => {
        if (controller.signal.aborted) {
          throw createAbortError('Waveform extraction aborted');
        }
        const probed = await getLightAudioProbeMeta(normalized, st.size, st.mtimeMs, opts.ffprobePath);
        if (controller.signal.aborted) {
          throw createAbortError('Waveform extraction aborted');
        }

        await mkdir(waveformsDir, { recursive: true });
        const tmpPath = path.join(
          waveformsDir,
          `${keyHash}.tmp-${process.pid}-${randomUUID().slice(0, 8)}.json`,
        );

        try {
          let result: WaveformPeaksResult;
          if (!probed.hasAudio) {
            result = {
              samples: [],
              durationSec: Math.max(0, probed.durationSec),
            };
          } else {
            const ffmpegPath = opts.ffmpegPath ?? (await adapter.findFfmpeg());
            const { samples, decodedSampleCount } = await decodePcmPeaks(
              ffmpegPath,
              normalized,
              targetSamples,
              controller.signal,
            );
            const durationSec =
              probed.durationSec > 0
                ? probed.durationSec
                : decodedSampleCount / WAVEFORM_SAMPLE_RATE;
            result = { samples, durationSec };
          }

          if (controller.signal.aborted) {
            throw createAbortError('Waveform extraction aborted');
          }

          await writeFile(tmpPath, JSON.stringify(result), 'utf8');
          await rename(tmpPath, finalPath);
          return result;
        } catch (err) {
          await unlinkWithRetry(tmpPath);
          throw err;
        }
      },
    });

    const newEntry: InflightWaveformJob = {
      promise: jobPromise,
      controller,
      activeSubscribers,
      priority: opts.priority,
      viewportEpoch,
    };
    void jobPromise
      .finally(() => {
        if (inflightWaveforms.get(keyHash) === newEntry) {
          inflightWaveforms.delete(keyHash);
        }
      })
      .catch(() => {});
    inflightWaveforms.set(keyHash, newEntry);
    entry = newEntry;
  }

  return awaitWaveformWithSignal(entry, keyHash, opts.signal);
}
