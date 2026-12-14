import { AUDIO_DEFAULT_SAMPLE_RATE } from '../../core/audioMixRules';

export const AUDIO_BUFFER_BLOCK_SEC = 8;
const DEFAULT_MAX_CACHE_BYTES = 96 * 1024 * 1024; // 96 MB LRU cap

const IS_LITTLE_ENDIAN = new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1;

export interface StereoPcmSlice {
  sampleRate: number;
  channels: 2;
  frameCount: number;
  left: Float32Array;
  right: Float32Array;
}

export interface PaddedStereoPcmSlice extends StereoPcmSlice {
  actualPadBeforeFrames: number;
  coreFrames: number;
  padAfterFrames: number;
}

interface CachedAudioBlock {
  key: string;
  src: string;
  sampleRate: number;
  blockIndex: number;
  frameCount: number;
  left: Float32Array;
  right: Float32Array;
  byteLength: number;
}

interface InFlightBlock {
  promise: Promise<CachedAudioBlock>;
  controller: AbortController;
}

function makeBlockKey(src: string, sampleRate: number, blockIndex: number): string {
  return `${src}|sr=${sampleRate}|blk=${blockIndex}`;
}

function decodeAudioPcmBinary(buffer: ArrayBuffer): {
  sampleRate: number;
  channels: number;
  frameCount: number;
  left: Float32Array;
  right: Float32Array;
} {
  if (buffer.byteLength < 16) {
    throw new Error(`Invalid /api/audio-pcm payload: too short (${buffer.byteLength} bytes)`);
  }
  const view = new DataView(buffer);
  const sampleRate = view.getUint32(0, true);
  const channels = Math.max(1, view.getUint32(4, true));
  const frameCount = view.getUint32(8, true);
  const flags = view.getUint32(12, true);

  if (sampleRate < 8000 || sampleRate > 192_000) {
    throw new Error(`Invalid /api/audio-pcm sampleRate: ${sampleRate}`);
  }

  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);
  if (frameCount === 0) {
    return { sampleRate, channels, frameCount: 0, left, right };
  }

  const payloadBytes = buffer.byteLength - 16;
  if (flags === 1) {
    const neededBytes = frameCount * channels * 4;
    if (payloadBytes < neededBytes) {
      throw new Error(`Truncated f32le /api/audio-pcm payload: ${payloadBytes} < ${neededBytes}`);
    }
    const f32 = IS_LITTLE_ENDIAN ? new Float32Array(buffer, 16, frameCount * channels) : null;
    for (let i = 0; i < frameCount; i += 1) {
      const base = i * channels;
      const l = f32 ? f32[base]! : view.getFloat32(16 + base * 4, true);
      const r =
        channels >= 2 ? (f32 ? f32[base + 1]! : view.getFloat32(16 + (base + 1) * 4, true)) : l;
      left[i] = l;
      right[i] = r;
    }
  } else {
    const neededBytes = frameCount * channels * 2;
    if (payloadBytes < neededBytes) {
      throw new Error(`Truncated s16le /api/audio-pcm payload: ${payloadBytes} < ${neededBytes}`);
    }
    const scale = 1 / 32768;
    const i16 = IS_LITTLE_ENDIAN ? new Int16Array(buffer, 16, frameCount * channels) : null;
    if (channels === 1) {
      for (let i = 0; i < frameCount; i += 1) {
        const s = (i16 ? i16[i]! : view.getInt16(16 + i * 2, true)) * scale;
        left[i] = s;
        right[i] = s;
      }
    } else {
      for (let i = 0; i < frameCount; i += 1) {
        const base = i * channels;
        left[i] = (i16 ? i16[base]! : view.getInt16(16 + base * 2, true)) * scale;
        right[i] = (i16 ? i16[base + 1]! : view.getInt16(16 + (base + 1) * 2, true)) * scale;
      }
    }
  }

  return { sampleRate, channels, frameCount, left, right };
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export class AudioAssetBufferPool {
  private baseUrl = '';
  private token = '';
  private readonly maxBytes: number;
  private cache = new Map<string, CachedAudioBlock>();
  private cacheBytes = 0;
  private inFlight = new Map<string, InFlightBlock>();
  private disposed = false;

  constructor(maxBytes = DEFAULT_MAX_CACHE_BYTES) {
    this.maxBytes = Math.max(4 * 1024 * 1024, maxBytes);
  }

  updateEndpoint(baseUrl: string, token: string): void {
    const normalizedBase = baseUrl.replace(/\/+$/, '');
    const changed = normalizedBase !== this.baseUrl || token !== this.token;
    this.baseUrl = normalizedBase;
    this.token = token;
    if (changed) {
      this.clear();
    }
  }

  hasEndpoint(): boolean {
    return this.baseUrl.length > 0;
  }

  hasCachedBlock(src: string, sampleRate: number, blockIndex: number): boolean {
    if (!src || !Number.isFinite(blockIndex) || blockIndex < 0) return false;
    const sr = Math.max(8000, Math.round(sampleRate));
    return this.cache.has(makeBlockKey(src, sr, Math.floor(blockIndex)));
  }

  /**
   * Clamp optional WSOLA edge padding so it uses within-block or already-cached
   * adjacent audio blocks without triggering extra FFmpeg block fetches solely for padding.
   */
  clampPaddingToCachedBlocks(
    src: string,
    sourceStartSec: number,
    sourceDurationSec: number,
    padBeforeSec: number,
    padAfterSec: number,
    sampleRate = AUDIO_DEFAULT_SAMPLE_RATE,
  ): { padBeforeSec: number; padAfterSec: number } {
    const sr = Math.max(8000, Math.round(sampleRate));
    const safeStart = Math.max(0, sourceStartSec);
    const safeDur = Math.max(0, sourceDurationSec);
    const reqBefore = Math.max(0, padBeforeSec);
    const reqAfter = Math.max(0, padAfterSec);
    if (!src || safeDur <= 0) {
      return { padBeforeSec: 0, padAfterSec: 0 };
    }

    const blockFrames = AUDIO_BUFFER_BLOCK_SEC * sr;
    const coreStartFrame = Math.max(0, Math.round(safeStart * sr));
    const coreEndFrame = coreStartFrame + Math.max(1, Math.round(safeDur * sr));
    const coreFirstBlock = Math.floor(coreStartFrame / blockFrames);
    const coreLastBlock = Math.floor((coreEndFrame - 1) / blockFrames);

    let allowedBeforeFrames = Math.min(coreStartFrame, Math.round(reqBefore * sr));
    if (allowedBeforeFrames > 0) {
      const padStartFrame = coreStartFrame - allowedBeforeFrames;
      const padFirstBlock = Math.floor(padStartFrame / blockFrames);
      if (padFirstBlock < coreFirstBlock) {
        let allCached = true;
        for (let b = padFirstBlock; b < coreFirstBlock; b += 1) {
          if (!this.hasCachedBlock(src, sr, b)) {
            allCached = false;
            break;
          }
        }
        if (!allCached) {
          allowedBeforeFrames = Math.max(0, coreStartFrame - coreFirstBlock * blockFrames);
        }
      }
    }

    let allowedAfterFrames = Math.round(reqAfter * sr);
    if (allowedAfterFrames > 0) {
      const padEndFrame = coreEndFrame + allowedAfterFrames;
      const padLastBlock = Math.floor((padEndFrame - 1) / blockFrames);
      if (padLastBlock > coreLastBlock) {
        let allCached = true;
        for (let b = coreLastBlock + 1; b <= padLastBlock; b += 1) {
          if (!this.hasCachedBlock(src, sr, b)) {
            allCached = false;
            break;
          }
        }
        if (!allCached) {
          allowedAfterFrames = Math.max(0, (coreLastBlock + 1) * blockFrames - coreEndFrame);
        }
      }
    }

    return {
      padBeforeSec: allowedBeforeFrames / sr,
      padAfterSec: allowedAfterFrames / sr,
    };
  }

  getStats(): { entries: number; bytes: number; maxBytes: number; inFlight: number } {
    return {
      entries: this.cache.size,
      bytes: this.cacheBytes,
      maxBytes: this.maxBytes,
      inFlight: this.inFlight.size,
    };
  }

  evictAsset(src: string): void {
    for (const [key, entry] of this.cache.entries()) {
      if (entry.src === src) {
        this.cache.delete(key);
        this.cacheBytes -= entry.byteLength;
      }
    }
    const prefix = `${src}|`;
    for (const [key, req] of this.inFlight.entries()) {
      if (key.startsWith(prefix)) {
        req.controller.abort();
        this.inFlight.delete(key);
      }
    }
  }

  clear(): void {
    for (const req of this.inFlight.values()) {
      req.controller.abort();
    }
    this.inFlight.clear();
    this.cache.clear();
    this.cacheBytes = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private touchAndInsert(block: CachedAudioBlock): void {
    const existing = this.cache.get(block.key);
    if (existing) {
      this.cache.delete(block.key);
      this.cacheBytes -= existing.byteLength;
    }
    this.cache.set(block.key, block);
    this.cacheBytes += block.byteLength;

    while (this.cacheBytes > this.maxBytes && this.cache.size > 0) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldest) {
        this.cacheBytes -= oldest.byteLength;
      }
    }
  }

  private async fetchBlock(
    src: string,
    sampleRate: number,
    blockIndex: number,
    signal?: AbortSignal,
  ): Promise<CachedAudioBlock> {
    if (this.disposed) {
      throw new DOMException('AudioAssetBufferPool disposed', 'AbortError');
    }
    if (!this.baseUrl) {
      throw new Error('AudioAssetBufferPool endpoint not configured');
    }

    const key = makeBlockKey(src, sampleRate, blockIndex);
    const hit = this.cache.get(key);
    if (hit) {
      // Refresh LRU position
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }

    let pending = this.inFlight.get(key);
    if (!pending) {
      const controller = new AbortController();
      const startSec = blockIndex * AUDIO_BUFFER_BLOCK_SEC;
      const url =
        `${this.baseUrl}/api/audio-pcm` +
        `?src=${encodeURIComponent(src)}` +
        `&startSec=${startSec.toFixed(6)}` +
        `&durSec=${AUDIO_BUFFER_BLOCK_SEC}` +
        `&sampleRate=${sampleRate}`;
      const headers: Record<string, string> = {};
      if (this.token) {
        headers['X-Zrjd-Token'] = this.token;
      }

      const promise = (async () => {
        try {
          const res = await fetch(url, {
            method: 'GET',
            headers,
            signal: controller.signal,
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} fetching /api/audio-pcm`);
          }
          const buf = await res.arrayBuffer();
          const decoded = decodeAudioPcmBinary(buf);
          const byteLength = decoded.left.byteLength + decoded.right.byteLength;
          const block: CachedAudioBlock = {
            key,
            src,
            sampleRate: decoded.sampleRate,
            blockIndex,
            frameCount: decoded.frameCount,
            left: decoded.left,
            right: decoded.right,
            byteLength,
          };
          if (!this.disposed && !controller.signal.aborted) {
            this.touchAndInsert(block);
          }
          return block;
        } finally {
          if (this.inFlight.get(key)?.controller === controller) {
            this.inFlight.delete(key);
          }
        }
      })();

      pending = { promise, controller };
      this.inFlight.set(key, pending);
    }

    return raceWithAbort(pending.promise, signal);
  }

  async sliceAssetPcm(
    src: string,
    sourceStartSec: number,
    sourceDurationSec: number,
    sampleRate = AUDIO_DEFAULT_SAMPLE_RATE,
    signal?: AbortSignal,
  ): Promise<StereoPcmSlice> {
    const sr = Math.max(8000, Math.round(sampleRate));
    const targetFrames = Math.max(0, Math.round(sourceDurationSec * sr));
    const left = new Float32Array(targetFrames);
    const right = new Float32Array(targetFrames);
    if (targetFrames === 0 || !src) {
      return { sampleRate: sr, channels: 2, frameCount: targetFrames, left, right };
    }

    const rawStartFrame = Math.round(sourceStartSec * sr);
    const rawEndFrame = rawStartFrame + targetFrames;
    const clampedStartFrame = Math.max(0, rawStartFrame);
    if (rawEndFrame <= clampedStartFrame) {
      return { sampleRate: sr, channels: 2, frameCount: targetFrames, left, right };
    }

    const blockFrames = AUDIO_BUFFER_BLOCK_SEC * sr;
    const firstBlock = Math.floor(clampedStartFrame / blockFrames);
    const lastBlock = Math.floor((rawEndFrame - 1) / blockFrames);

    const blocks = await Promise.all(
      Array.from({ length: lastBlock - firstBlock + 1 }, (_, idx) =>
        this.fetchBlock(src, sr, firstBlock + idx, signal),
      ),
    );

    for (const block of blocks) {
      if (block.frameCount <= 0) continue;
      const blockGlobalStart = block.blockIndex * blockFrames;
      const blockGlobalEnd = blockGlobalStart + block.frameCount;
      const copyStart = Math.max(clampedStartFrame, blockGlobalStart);
      const copyEnd = Math.min(rawEndFrame, blockGlobalEnd);
      if (copyEnd <= copyStart) continue;

      const srcOffset = copyStart - blockGlobalStart;
      const dstOffset = copyStart - rawStartFrame;
      const count = copyEnd - copyStart;
      left.set(block.left.subarray(srcOffset, srcOffset + count), dstOffset);
      right.set(block.right.subarray(srcOffset, srcOffset + count), dstOffset);
    }

    return { sampleRate: sr, channels: 2, frameCount: targetFrames, left, right };
  }

  async sliceAssetPcmPadded(
    src: string,
    sourceStartSec: number,
    sourceDurationSec: number,
    padBeforeSec: number,
    padAfterSec: number,
    sampleRate = AUDIO_DEFAULT_SAMPLE_RATE,
    signal?: AbortSignal,
  ): Promise<PaddedStereoPcmSlice> {
    const sr = Math.max(8000, Math.round(sampleRate));
    const safeStart = Math.max(0, sourceStartSec);
    const safeDur = Math.max(0, sourceDurationSec);
    const { padBeforeSec: clampedBefore, padAfterSec: clampedAfter } =
      this.clampPaddingToCachedBlocks(src, safeStart, safeDur, padBeforeSec, padAfterSec, sr);
    const actualStartSec = Math.max(0, safeStart - clampedBefore);
    const actualPadBeforeSec = safeStart - actualStartSec;
    const totalDurSec = actualPadBeforeSec + safeDur + clampedAfter;

    const slice = await this.sliceAssetPcm(src, actualStartSec, totalDurSec, sr, signal);
    const actualPadBeforeFrames = Math.max(0, Math.round(actualPadBeforeSec * sr));
    const coreFrames = Math.max(0, Math.round(safeDur * sr));
    const padAfterFrames = Math.max(0, slice.frameCount - actualPadBeforeFrames - coreFrames);

    return {
      ...slice,
      actualPadBeforeFrames,
      coreFrames,
      padAfterFrames,
    };
  }
}
