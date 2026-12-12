import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { RgbaSurface } from '../core/contracts';
import { getPlatformAdapter } from '../platform/index';

const DEFAULT_GIF_FRAME_DELAY_MS = 100;

export interface GifTimingInfo {
  width?: number;
  height?: number;
  frameCount: number;
  delaysMs: number[];
  cumulativeMs: number[];
  totalDurationMs: number;
  loopCount: number;
}

function toUint8Array(input: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(0);
}

function asciiAt(bytes: Uint8Array, start: number, len: number): string {
  if (start + len > bytes.length) return '';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += String.fromCharCode(bytes[start + i]!);
  }
  return out;
}

function skipSubBlocks(bytes: Uint8Array, pos: number): number {
  let cursor = pos;
  while (cursor < bytes.length) {
    const size = bytes[cursor]!;
    cursor += 1;
    if (size === 0) break;
    cursor = Math.min(bytes.length, cursor + size);
  }
  return cursor;
}

export function parseGifTiming(input: Uint8Array | ArrayBuffer | ArrayBufferView): GifTimingInfo {
  const bytes = toUint8Array(input);
  const fallback: GifTimingInfo = {
    frameCount: 1,
    delaysMs: [DEFAULT_GIF_FRAME_DELAY_MS],
    cumulativeMs: [0],
    totalDurationMs: DEFAULT_GIF_FRAME_DELAY_MS,
    loopCount: 0,
  };
  if (bytes.length < 14) return fallback;
  const header = asciiAt(bytes, 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') return fallback;

  const width = bytes[6]! | (bytes[7]! << 8);
  const height = bytes[8]! | (bytes[9]! << 8);
  const lsdPacked = bytes[10]!;
  let pos = 13;
  if ((lsdPacked & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((lsdPacked & 0x07) + 1));
    pos = Math.min(bytes.length, pos + gctSize);
  }

  const delaysMs: number[] = [];
  let pendingDelayMs: number | null = null;
  let hasLoopExtension = false;
  let parsedLoopCount = 0;

  while (pos < bytes.length) {
    const block = bytes[pos]!;
    if (block === 0x3b) break;
    if (block === 0x21) {
      if (pos + 2 >= bytes.length) break;
      const label = bytes[pos + 1]!;
      if (label === 0xf9 && pos + 6 < bytes.length && bytes[pos + 2]! >= 4) {
        const delayCs = bytes[pos + 4]! | (bytes[pos + 5]! << 8);
        pendingDelayMs = delayCs <= 1 ? DEFAULT_GIF_FRAME_DELAY_MS : delayCs * 10;
        pos = skipSubBlocks(bytes, pos + 2);
      } else if (label === 0xff && pos + 14 < bytes.length && bytes[pos + 2] === 11) {
        const appId = asciiAt(bytes, pos + 3, 11);
        const subPos = pos + 14;
        if (
          (appId === 'NETSCAPE2.0' || appId === 'ANIMEXTS1.0') &&
          subPos + 3 < bytes.length &&
          bytes[subPos]! >= 3 &&
          bytes[subPos + 1] === 0x01
        ) {
          hasLoopExtension = true;
          parsedLoopCount = bytes[subPos + 2]! | (bytes[subPos + 3]! << 8);
        }
        pos = skipSubBlocks(bytes, pos + 2);
      } else {
        pos = skipSubBlocks(bytes, pos + 2);
      }
      continue;
    }
    if (block === 0x2c) {
      if (pos + 10 > bytes.length) break;
      const idPacked = bytes[pos + 9]!;
      pos += 10;
      if ((idPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((idPacked & 0x07) + 1));
        pos = Math.min(bytes.length, pos + lctSize);
      }
      if (pos >= bytes.length) break;
      pos += 1;
      pos = skipSubBlocks(bytes, pos);
      delaysMs.push(pendingDelayMs ?? DEFAULT_GIF_FRAME_DELAY_MS);
      pendingDelayMs = null;
      continue;
    }
    pos += 1;
  }

  if (delaysMs.length === 0) return { ...fallback, width, height };
  const cumulativeMs: number[] = [];
  let totalDurationMs = 0;
  for (const d of delaysMs) {
    cumulativeMs.push(totalDurationMs);
    totalDurationMs += Math.max(1, d);
  }
  const loopCount = delaysMs.length <= 1 ? 1 : hasLoopExtension ? parsedLoopCount : 1;
  return {
    width,
    height,
    frameCount: delaysMs.length,
    delaysMs,
    cumulativeMs,
    totalDurationMs: Math.max(1, totalDurationMs),
    loopCount,
  };
}

export function gifFrameIndexAtTimeMs(timing: GifTimingInfo, timeMs: number): number {
  const count = timing.frameCount ?? 0;
  if (count <= 1) return 0;
  const total = Math.max(1, timing.totalDurationMs ?? DEFAULT_GIF_FRAME_DELAY_MS);
  const t = Math.max(0, Number.isFinite(timeMs) ? timeMs : 0);
  const loopCount = timing.loopCount ?? 0;

  let localMs: number;
  if (loopCount === 0) {
    localMs = t % total;
  } else {
    if (t >= total * Math.max(1, loopCount)) return count - 1;
    localMs = t % total;
  }

  const cumulative = timing.cumulativeMs ?? [];
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((cumulative[mid] ?? 0) <= localMs) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export async function parseGifFileTiming(filePath: string): Promise<GifTimingInfo> {
  const bytes = await readFile(getPlatformAdapter().normalizePath(filePath));
  return parseGifTiming(bytes);
}

export async function decodeGifFrames(
  filePath: string,
  ffmpegPathOverride?: string,
): Promise<{ timing: GifTimingInfo; frames: RgbaSurface[] }> {
  const adapter = getPlatformAdapter();
  const normalized = adapter.normalizePath(filePath);
  const bytes = await readFile(normalized);
  const timing = parseGifTiming(bytes);
  const width = Math.max(1, timing.width ?? 1);
  const height = Math.max(1, timing.height ?? 1);
  const frameByteSize = width * height * 4;
  const ffmpegPath = ffmpegPathOverride ?? (await adapter.findFfmpeg());

  const rawBuf = await new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        normalized,
        '-fps_mode',
        'passthrough',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        'pipe:1',
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0 && chunks.length === 0) {
        reject(new Error(`GIF 解码失败: ${Buffer.concat(errChunks).toString('utf8')}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });

  const frameCount = Math.max(1, Math.floor(rawBuf.length / frameByteSize));
  const frames: RgbaSurface[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const start = i * frameByteSize;
    const slice = new Uint8Array(frameByteSize);
    rawBuf.copy(slice, 0, start, start + frameByteSize);
    frames.push({ width, height, data: slice, premultiplied: false });
  }
  return { timing, frames };
}
