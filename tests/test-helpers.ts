import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { RgbaSurface } from '../src/core/contracts';
import { getPlatformAdapter } from '../src/platform/index';

export const REPO_ROOT = path.resolve(import.meta.dirname ?? process.cwd(), '..');
export const EDIT_BASELINE_ROOT = 'c:\\Users\\User\\Downloads\\EDIT';
export const TEST_DATA_ROOT = 'C:\\ZuorenJiandao-TestData\\v2';

export function assert(cond: unknown, message: string): asserts cond {
  if (!cond) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

export async function ensureDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function cleanDir(dir: string): Promise<string> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return dir;
}

export function runProcess(
  bin: string,
  args: readonly string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      [...args],
      {
        cwd: opts?.cwd ?? REPO_ROOT,
        env: opts?.env ?? process.env,
        timeout: opts?.timeoutMs ?? 120_000,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(err);
          return;
        }
        const exitCode =
          typeof (err as { code?: unknown } | null)?.code === 'number'
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode,
        });
      },
    );
  });
}

export function runStreamingCommand(
  bin: string,
  args: readonly string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], {
      cwd: opts?.cwd ?? REPO_ROOT,
      env: opts?.env ?? process.env,
      windowsHide: true,
      shell: process.platform === 'win32' && bin.toLowerCase().endsWith('.cmd'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      stdout += s;
      process.stdout.write(s);
    });
    child.stderr?.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      stderr += s;
      process.stderr.write(s);
    });

    const timeoutMs = opts?.timeoutMs ?? 600_000;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(new Error(`Command timed out after ${timeoutMs}ms: ${bin} ${args.join(' ')}`));
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
  });
}

export async function getFfmpegBins(): Promise<{ ffmpeg: string; ffprobe: string }> {
  const adapter = getPlatformAdapter();
  const [ffmpeg, ffprobe] = await Promise.all([adapter.findFfmpeg(), adapter.findFfprobe()]);
  return { ffmpeg, ffprobe };
}

/**
 * Synthesize a deterministic colorful moving MP4 video + tone audio fixture.
 */
export async function synthesizeTestMp4(
  outPath: string,
  opts: {
    durationSec: number;
    width?: number;
    height?: number;
    fps?: number;
    toneHz?: number;
    pattern?: 'testsrc2' | 'smptebars' | 'mandelbrot';
  },
): Promise<string> {
  if (existsSync(outPath)) return outPath;
  await ensureDir(path.dirname(outPath));
  const { ffmpeg } = await getFfmpegBins();
  const w = opts.width ?? 1280;
  const h = opts.height ?? 720;
  const fps = opts.fps ?? 30;
  const dur = opts.durationSec;
  const tone = opts.toneHz ?? 440;
  const src = opts.pattern ?? 'testsrc2';

  const res = await runProcess(
    ffmpeg,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `${src}=size=${w}x${h}:rate=${fps}:duration=${dur}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${tone}:sample_rate=48000:duration=${dur}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-g',
      String(fps),
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-shortest',
      outPath,
    ],
    { timeoutMs: 180_000 },
  );
  assert(res.exitCode === 0 && existsSync(outPath), `ffmpeg synth mp4 failed: ${res.stderr}`);
  return outPath;
}

export async function synthesizeTestImage(outPath: string, width = 1280, height = 720): Promise<string> {
  if (existsSync(outPath)) return outPath;
  await ensureDir(path.dirname(outPath));
  const { ffmpeg } = await getFfmpegBins();
  const res = await runProcess(
    ffmpeg,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${width}x${height}:rate=1:duration=1`,
      '-frames:v',
      '1',
      outPath,
    ],
    { timeoutMs: 30_000 },
  );
  assert(res.exitCode === 0 && existsSync(outPath), `ffmpeg synth image failed: ${res.stderr}`);
  return outPath;
}

export async function synthesizeTestGif(outPath: string, width = 320, height = 180): Promise<string> {
  if (existsSync(outPath)) return outPath;
  await ensureDir(path.dirname(outPath));
  const { ffmpeg } = await getFfmpegBins();
  const res = await runProcess(
    ffmpeg,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${width}x${height}:rate=10:duration=1.2`,
      '-vf',
      'split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
      outPath,
    ],
    { timeoutMs: 30_000 },
  );
  assert(res.exitCode === 0 && existsSync(outPath), `ffmpeg synth gif failed: ${res.stderr}`);
  return outPath;
}

export async function synthesizeSpeechAndBgmWav(
  speechOutPath: string,
  bgmOutPath: string,
  durationSec: number,
): Promise<{ speechPath: string; bgmPath: string }> {
  await ensureDir(path.dirname(speechOutPath));
  const { ffmpeg } = await getFfmpegBins();

  if (!existsSync(speechOutPath)) {
    const res = await runProcess(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=330:sample_rate=48000:duration=${durationSec}`,
        '-af',
        'volume=-6dB',
        '-c:a',
        'pcm_s16le',
        '-ac',
        '2',
        speechOutPath,
      ],
      { timeoutMs: 60_000 },
    );
    assert(res.exitCode === 0, `ffmpeg synth speech failed: ${res.stderr}`);
  }

  if (!existsSync(bgmOutPath)) {
    const res = await runProcess(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=220:sample_rate=48000:duration=${durationSec}`,
        '-af',
        'volume=-10dB',
        '-c:a',
        'pcm_s16le',
        '-ac',
        '2',
        bgmOutPath,
      ],
      { timeoutMs: 60_000 },
    );
    assert(res.exitCode === 0, `ffmpeg synth bgm failed: ${res.stderr}`);
  }

  return { speechPath: speechOutPath, bgmPath: bgmOutPath };
}

export async function decodeImageToRgba(
  imagePath: string,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const { ffmpeg } = await getFfmpegBins();
  return new Promise((resolve, reject) => {
    const proc = spawn(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        imagePath,
        '-vf',
        `scale=${width}:${height},format=rgba`,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        'pipe:1',
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const chunks: Buffer[] = [];
    const errs: Buffer[] = [];
    proc.stdout.on('data', (c: Buffer) => chunks.push(c));
    proc.stderr.on('data', (c: Buffer) => errs.push(c));
    proc.on('error', reject);
    proc.on('close', (code) => {
      const merged = Buffer.concat(chunks);
      const expected = width * height * 4;
      if (code !== 0 || merged.length < expected) {
        reject(new Error(`decodeImageToRgba failed (${code}): ${Buffer.concat(errs).toString('utf8')}`));
        return;
      }
      resolve(new Uint8Array(merged.subarray(0, expected)));
    });
  });
}

export async function extractVideoFrameToPng(
  videoPath: string,
  frameIndex: number,
  outPngPath: string,
): Promise<string> {
  await ensureDir(path.dirname(outPngPath));
  const { ffmpeg } = await getFfmpegBins();
  const res = await runProcess(
    ffmpeg,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      videoPath,
      '-vf',
      `select=eq(n\\,${frameIndex})`,
      '-vframes',
      '1',
      outPngPath,
    ],
    { timeoutMs: 60_000 },
  );
  assert(res.exitCode === 0 && existsSync(outPngPath), `extractVideoFrameToPng(${frameIndex}) failed: ${res.stderr}`);
  return outPngPath;
}

export interface PixelParityMetrics {
  readonly width: number;
  readonly height: number;
  readonly meanPerChannelDelta: number;
  readonly maxChannelDelta: number;
  readonly mseRgb: number;
  readonly psnrDb: number;
  readonly ssim: number;
}

export function computePixelStats(rgba: Uint8Array | Uint8ClampedArray): {
  nonZeroAlphaRatio: number;
  meanLuma: number;
  stdDevLuma: number;
} {
  const n = Math.floor(rgba.length / 4);
  if (n === 0) return { nonZeroAlphaRatio: 0, meanLuma: 0, stdDevLuma: 0 };
  let nonZeroAlpha = 0;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    const a = rgba[i + 3]!;
    if (a > 0) nonZeroAlpha += 1;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += luma;
    sumSq += luma * luma;
  }
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  return {
    nonZeroAlphaRatio: nonZeroAlpha / n,
    meanLuma: mean,
    stdDevLuma: Math.sqrt(variance),
  };
}

export function assertNonBlankSurface(surface: RgbaSurface, label: string): void {
  const stats = computePixelStats(surface.data);
  assert(
    stats.nonZeroAlphaRatio > 0.0005 && (stats.meanLuma > 0.2 || stats.stdDevLuma > 0.2),
    `${label} rendered blank/empty (alphaRatio=${stats.nonZeroAlphaRatio.toFixed(4)}, meanLuma=${stats.meanLuma.toFixed(2)}, std=${stats.stdDevLuma.toFixed(2)})`,
  );
}

export function computePixelParityMetrics(
  a: Uint8Array | Uint8ClampedArray,
  b: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): PixelParityMetrics {
  assert(a.length === b.length && a.length === width * height * 4, 'RGBA buffer size mismatch');
  const pixelCount = width * height;
  let sumAbsRgb = 0;
  let sumSqRgb = 0;
  let maxDelta = 0;

  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c += 1) {
      const diff = Math.abs(a[i + c]! - b[i + c]!);
      sumAbsRgb += diff;
      sumSqRgb += diff * diff;
      if (diff > maxDelta) maxDelta = diff;
    }
  }

  const meanPerChannelDelta = sumAbsRgb / (pixelCount * 3);
  const mseRgb = sumSqRgb / (pixelCount * 3);
  const psnrDb = mseRgb <= 1e-12 ? 99.0 : 10 * Math.log10((255 * 255) / mseRgb);

  // 8x8 windowed SSIM on luminance
  const block = 8;
  const cols = Math.floor(width / block);
  const rows = Math.floor(height / block);
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  let ssimSum = 0;
  let blockCount = 0;

  for (let by = 0; by < rows; by += 1) {
    for (let bx = 0; bx < cols; bx += 1) {
      let meanX = 0;
      let meanY = 0;
      const valsX = new Float64Array(block * block);
      const valsY = new Float64Array(block * block);
      let k = 0;
      for (let dy = 0; dy < block; dy += 1) {
        const y = by * block + dy;
        for (let dx = 0; dx < block; dx += 1) {
          const x = bx * block + dx;
          const idx = (y * width + x) * 4;
          const lx = 0.2126 * a[idx]! + 0.7152 * a[idx + 1]! + 0.0722 * a[idx + 2]!;
          const ly = 0.2126 * b[idx]! + 0.7152 * b[idx + 1]! + 0.0722 * b[idx + 2]!;
          valsX[k] = lx;
          valsY[k] = ly;
          meanX += lx;
          meanY += ly;
          k += 1;
        }
      }
      const n = block * block;
      meanX /= n;
      meanY /= n;
      let varX = 0;
      let varY = 0;
      let covXY = 0;
      for (let i = 0; i < n; i += 1) {
        const dx = valsX[i]! - meanX;
        const dy = valsY[i]! - meanY;
        varX += dx * dx;
        varY += dy * dy;
        covXY += dx * dy;
      }
      varX /= n - 1;
      varY /= n - 1;
      covXY /= n - 1;
      const ssimBlock =
        ((2 * meanX * meanY + C1) * (2 * covXY + C2)) /
        ((meanX * meanX + meanY * meanY + C1) * (varX + varY + C2));
      ssimSum += ssimBlock;
      blockCount += 1;
    }
  }

  return {
    width,
    height,
    meanPerChannelDelta,
    maxChannelDelta: maxDelta,
    mseRgb,
    psnrDb,
    ssim: blockCount > 0 ? ssimSum / blockCount : 1,
  };
}

export async function readWavRmsDb(wavPath: string): Promise<number> {
  const buf = await readFile(wavPath);
  // Find 'data' chunk
  let offset = 12;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataStart = offset + 8;
      dataSize = Math.min(size, buf.length - dataStart);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  assert(dataStart >= 0 && dataSize >= 4, `Invalid WAV file: ${wavPath}`);
  let sumSq = 0;
  let samples = 0;
  for (let i = dataStart; i + 1 < dataStart + dataSize; i += 2) {
    const s = buf.readInt16LE(i) / 32768;
    sumSq += s * s;
    samples += 1;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples));
  return rms <= 1e-8 ? -120 : 20 * Math.log10(rms);
}
