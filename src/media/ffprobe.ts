import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ColorRangeTag, ColorSpaceTag } from '../core/contracts';
import { getPlatformAdapter } from '../platform/index';
import type { MediaAssetKind, RationalFrameRate } from '../core/types';

export function mapColorSpaceTag(colorSpace?: string): ColorSpaceTag {
  const normalized = colorSpace?.trim().toLowerCase();
  if (normalized === 'bt709') return 'bt709';
  if (normalized === 'bt2020nc' || normalized === 'bt2020c') return 'bt2020';
  return 'bt601';
}

export function mapColorRangeTag(colorRange?: string): ColorRangeTag {
  const normalized = colorRange?.trim().toLowerCase();
  if (normalized === 'pc' || normalized === 'jpeg') return 'pc';
  return 'tv';
}

export interface MediaProbeResult {
  srcPath: string;
  kind: MediaAssetKind;
  durationSec: number;
  fps: number;
  fpsRational: RationalFrameRate;
  durationInFrames: number;
  width?: number;
  height?: number;
  codec?: string;
  pixFmt?: string;
  colorSpace?: string;
  colorRange?: string;
  colorTransfer?: string;
  colorPrimaries?: string;
  rotation: number;
  hasAudio: boolean;
  audioCodec?: string;
  audioSampleRate?: number;
  audioChannels?: number;
  sizeBytes?: number;
  mtimeMs?: number;
}

export interface GopKeyframeIndex {
  srcPath: string;
  sizeBytes: number;
  mtimeMs: number;
  keyframesSec: number[];
}

interface RawFfprobeStream {
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  color_space?: string;
  color_range?: string;
  color_transfer?: string;
  color_primaries?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  duration?: string;
  nb_frames?: string;
  sample_rate?: string;
  channels?: number;
  tags?: Record<string, string>;
  side_data_list?: Array<{ rotation?: number }>;
}

interface RawFfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
    tags?: Record<string, string>;
  };
  streams?: RawFfprobeStream[];
  chapters?: Array<{
    id?: number;
    start_time?: string;
    end_time?: string;
    tags?: Record<string, string>;
  }>;
}

export interface PrivacyMetadataReport {
  srcPath: string;
  formatTags: Record<string, string>;
  streamTags: Array<{ streamIndex: number; codecType?: string; tags: Record<string, string> }>;
  chapters: Array<{ id?: number; startTime?: string; endTime?: string; tags?: Record<string, string> }>;
  sensitiveTagsFound: Array<{ scope: string; key: string; value: string }>;
  hasPrivacyMetadata: boolean;
}

function execFilePromise(
  bin: string,
  args: string[],
  timeoutMs = 20_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${path.basename(bin)} failed: ${stderr || err.message}`));
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

function parseRationalFps(raw: string | undefined): RationalFrameRate | null {
  if (!raw) return null;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return { numerator: Math.round(num), denominator: Math.round(den) };
    }
  }
  const single = Number(raw);
  if (Number.isFinite(single) && single > 0) {
    return { numerator: Math.round(single * 1000), denominator: 1000 };
  }
  return null;
}

function extractRotation(stream: RawFfprobeStream | undefined): number {
  if (!stream) return 0;
  const sideRot = stream.side_data_list?.find((s) => typeof s.rotation === 'number')?.rotation;
  const tagRot = stream.tags?.rotate ? Number(stream.tags.rotate) : undefined;
  const raw = sideRot ?? tagRot ?? 0;
  if (!Number.isFinite(raw)) return 0;
  const norm = ((Math.round(raw) % 360) + 360) % 360;
  return norm;
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff', '.tif', '.avif']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg', '.opus', '.wma']);

function parseSvgSize(content: string): { width: number; height: number } {
  const vbMatch = /viewBox\s*=\s*["']\s*[-+\d.]+\s+[-+\d.]+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/i.exec(content);
  if (vbMatch) {
    const w = Math.round(Number(vbMatch[1]));
    const h = Math.round(Number(vbMatch[2]));
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  const wMatch = /\bwidth\s*=\s*["'](\d+(?:\.\d+)?)/i.exec(content);
  const hMatch = /\bheight\s*=\s*["'](\d+(?:\.\d+)?)/i.exec(content);
  const w = wMatch ? Math.round(Number(wMatch[1])) : 1920;
  const h = hMatch ? Math.round(Number(hMatch[1])) : 1080;
  return { width: w > 0 ? w : 1920, height: h > 0 ? h : 1080 };
}

export async function probeMedia(
  rawPath: string,
  targetTimelineFps = 30,
  ffprobePathOverride?: string,
): Promise<MediaProbeResult> {
  const adapter = getPlatformAdapter();
  const srcPath = adapter.normalizePath(rawPath);
  if (!existsSync(srcPath)) {
    throw new Error(`媒体文件不存在: ${srcPath}`);
  }
  const fileStat = await stat(srcPath);
  const ext = path.extname(srcPath).toLowerCase();
  const safeTimelineFps = Number.isFinite(targetTimelineFps) && targetTimelineFps > 0 ? targetTimelineFps : 30;

  if (ext === '.svg') {
    const svgText = await readFile(srcPath, 'utf8');
    if (!/<svg\b/i.test(svgText)) {
      throw new Error(`SVG 文件损坏或缺少 <svg> 根元素: ${srcPath}`);
    }
    const size = parseSvgSize(svgText);
    return {
      srcPath,
      kind: 'svg',
      durationSec: 5,
      fps: safeTimelineFps,
      fpsRational: { numerator: Math.round(safeTimelineFps), denominator: 1 },
      durationInFrames: Math.max(1, Math.round(5 * safeTimelineFps)),
      width: size.width,
      height: size.height,
      codec: 'svg',
      rotation: 0,
      hasAudio: false,
      sizeBytes: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
    };
  }

  const ffprobePath = ffprobePathOverride ?? (await adapter.findFfprobe());
  const { stdout } = await execFilePromise(ffprobePath, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    srcPath,
  ]);

  const parsed = JSON.parse(stdout) as RawFfprobeOutput;
  const streams = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const isGif = ext === '.gif' || videoStream?.codec_name === 'gif';
  const isImage =
    !isGif &&
    (IMAGE_EXTS.has(ext) ||
      (Boolean(videoStream) &&
        !audioStream &&
        (parsed.format?.format_name?.includes('image2') ||
          parsed.format?.format_name?.includes('png_pipe') ||
          parsed.format?.format_name?.includes('jpeg_pipe') ||
          parsed.format?.format_name?.includes('webp_pipe'))));

  const kind: MediaAssetKind = isGif
    ? 'gif'
    : isImage
      ? 'image'
      : videoStream && !AUDIO_EXTS.has(ext)
        ? 'video'
        : audioStream
          ? 'audio'
          : 'file';

  if (kind === 'file') {
    throw new Error(`媒体文件损坏或不包含有效音视频/图像流: ${srcPath}`);
  }
  if (kind === 'image' || kind === 'gif' || kind === 'video') {
    const w = videoStream?.width;
    const h = videoStream?.height;
    if (
      !videoStream ||
      typeof w !== 'number' ||
      !Number.isFinite(w) ||
      w <= 0 ||
      typeof h !== 'number' ||
      !Number.isFinite(h) ||
      h <= 0
    ) {
      throw new Error(`媒体文件损坏或图像尺寸无效: ${srcPath}`);
    }
  }

  const formatDur = Number(parsed.format?.duration);
  const vDur = Number(videoStream?.duration);
  const aDur = Number(audioStream?.duration);
  let durationSec =
    Number.isFinite(formatDur) && formatDur > 0
      ? formatDur
      : Number.isFinite(vDur) && vDur > 0
        ? vDur
        : Number.isFinite(aDur) && aDur > 0
          ? aDur
          : kind === 'image' || kind === 'gif'
            ? 5
            : 0;

  if (kind === 'image' && durationSec <= 0) durationSec = 5;

  const fpsRational =
    parseRationalFps(videoStream?.avg_frame_rate) ??
    parseRationalFps(videoStream?.r_frame_rate) ?? {
      numerator: Math.round(safeTimelineFps),
      denominator: 1,
    };
  const fps = fpsRational.numerator / fpsRational.denominator;

  const rotation = extractRotation(videoStream);
  let width = videoStream?.width;
  let height = videoStream?.height;
  if ((rotation === 90 || rotation === 270) && width && height) {
    [width, height] = [height, width];
  }

  const durationInFrames =
    kind === 'image'
      ? Math.max(1, Math.round(5 * safeTimelineFps))
      : Math.max(1, Math.round(durationSec * safeTimelineFps));

  return {
    srcPath,
    kind,
    durationSec,
    fps: Number.isFinite(fps) && fps > 0 ? fps : safeTimelineFps,
    fpsRational,
    durationInFrames,
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(videoStream?.codec_name ? { codec: videoStream.codec_name } : {}),
    ...(videoStream?.pix_fmt ? { pixFmt: videoStream.pix_fmt } : {}),
    ...(videoStream?.color_space ? { colorSpace: videoStream.color_space } : {}),
    ...(videoStream?.color_range ? { colorRange: videoStream.color_range } : {}),
    ...(videoStream?.color_transfer ? { colorTransfer: videoStream.color_transfer } : {}),
    ...(videoStream?.color_primaries ? { colorPrimaries: videoStream.color_primaries } : {}),
    rotation,
    hasAudio: Boolean(audioStream),
    ...(audioStream?.codec_name ? { audioCodec: audioStream.codec_name } : {}),
    ...(audioStream?.sample_rate ? { audioSampleRate: Number(audioStream.sample_rate) } : {}),
    ...(audioStream?.channels ? { audioChannels: audioStream.channels } : {}),
    sizeBytes: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
  };
}

export async function probeKeyframes(
  rawPath: string,
  cacheDir?: string,
  ffprobePathOverride?: string,
): Promise<GopKeyframeIndex> {
  const adapter = getPlatformAdapter();
  const srcPath = adapter.normalizePath(rawPath);
  const st = await stat(srcPath);
  let cacheFile: string | null = null;
  if (cacheDir) {
    const hash = createHash('sha1').update(`${srcPath}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 16);
    const indexDir = path.join(cacheDir, 'index');
    cacheFile = path.join(indexDir, `${hash}.json`);
    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(await readFile(cacheFile, 'utf8')) as GopKeyframeIndex;
        if (
          cached.sizeBytes === st.size &&
          Math.abs(cached.mtimeMs - st.mtimeMs) < 1 &&
          Array.isArray(cached.keyframesSec)
        ) {
          return cached;
        }
      } catch {
        // regenerate
      }
    }
  }

  const ffprobePath = ffprobePathOverride ?? (await adapter.findFfprobe());
  const keyframesSec = await new Promise<number[]>((resolve, reject) => {
    const proc = spawn(
      ffprobePath,
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-skip_frame',
        'nokey',
        '-show_entries',
        'packet=pts_time,flags',
        '-of',
        'csv=p=0',
        srcPath,
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const parsedPts: number[] = [];
    let carry = '';
    let stderr = '';
    let settled = false;

    const processLines = (chunkText: string, flush: boolean): void => {
      carry += chunkText;
      const lines = carry.split(/\r?\n/);
      carry = flush ? '' : (lines.pop() ?? '');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const commaIdx = trimmed.indexOf(',');
        const rawPts = (commaIdx >= 0 ? trimmed.slice(0, commaIdx) : trimmed).trim();
        const flags = (commaIdx >= 0 ? trimmed.slice(commaIdx + 1) : '').trim();
        if (flags && !flags.includes('K')) continue;
        if (!rawPts || rawPts === 'N/A') continue;
        const t = Number(rawPts);
        if (Number.isFinite(t) && t >= 0) {
          parsedPts.push(t);
        }
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore kill error
      }
      reject(new Error(`${path.basename(ffprobePath)} failed: timed out after 45000ms`));
    }, 45_000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      processLines(chunk.toString('utf8'), false);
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
      reject(new Error(`${path.basename(ffprobePath)} failed: ${stderr || err.message}`));
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`${path.basename(ffprobePath)} failed: ${stderr || `exit code ${code}`}`));
        return;
      }
      processLines('', true);
      resolve(parsedPts);
    });
  });
  keyframesSec.sort((a, b) => a - b);

  const result: GopKeyframeIndex = {
    srcPath,
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    keyframesSec,
  };

  if (cacheFile) {
    await mkdir(path.dirname(cacheFile), { recursive: true });
    await writeFile(cacheFile, JSON.stringify(result), 'utf8').catch(() => {});
  }
  return result;
}

const SENSITIVE_PRIVACY_TAG_RE =
  /(?:location|gps|latitude|longitude|altitude|make|model|artist|author|copyright|comment|description|album_artist|device|serial|com\.apple\.quicktime\.)/i;

export async function probePrivacyMetadata(
  rawPath: string,
  ffprobePathOverride?: string,
): Promise<PrivacyMetadataReport> {
  const adapter = getPlatformAdapter();
  const srcPath = adapter.normalizePath(rawPath);
  if (!existsSync(srcPath)) {
    throw new Error(`媒体文件不存在: ${srcPath}`);
  }
  const ffprobePath = ffprobePathOverride ?? (await adapter.findFfprobe());
  const { stdout } = await execFilePromise(ffprobePath, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    '-show_chapters',
    srcPath,
  ]);
  const parsed = JSON.parse(stdout) as RawFfprobeOutput;
  const formatTags: Record<string, string> = { ...(parsed.format?.tags ?? {}) };
  const streamTags = (parsed.streams ?? []).map((s, idx) => ({
    streamIndex: idx,
    ...(s.codec_type ? { codecType: s.codec_type } : {}),
    tags: { ...(s.tags ?? {}) },
  }));
  const chapters = (parsed.chapters ?? []).map((ch) => ({
    ...(typeof ch.id === 'number' ? { id: ch.id } : {}),
    ...(ch.start_time !== undefined ? { startTime: ch.start_time } : {}),
    ...(ch.end_time !== undefined ? { endTime: ch.end_time } : {}),
    ...(ch.tags ? { tags: { ...ch.tags } } : {}),
  }));

  const sensitiveTagsFound: Array<{ scope: string; key: string; value: string }> = [];
  for (const [k, v] of Object.entries(formatTags)) {
    if (SENSITIVE_PRIVACY_TAG_RE.test(k)) {
      sensitiveTagsFound.push({ scope: 'format', key: k, value: String(v) });
    }
  }
  for (const st of streamTags) {
    for (const [k, v] of Object.entries(st.tags)) {
      if (SENSITIVE_PRIVACY_TAG_RE.test(k)) {
        sensitiveTagsFound.push({
          scope: `stream:${st.streamIndex}`,
          key: k,
          value: String(v),
        });
      }
    }
  }

  return {
    srcPath,
    formatTags,
    streamTags,
    chapters,
    sensitiveTagsFound,
    hasPrivacyMetadata: sensitiveTagsFound.length > 0 || chapters.length > 0,
  };
}
