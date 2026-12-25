import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  FFMPEG_PRIVACY_STRIP_ARGS,
  type ImageCompatibilityResult,
} from '../core/contracts';
import { resolveRebuildableCacheRoot } from '../core/paths';
import { getPlatformAdapter, probeHwPolicy } from '../platform/index';

const EXPECTED_FORMAT_BY_EXT: Record<string, string> = {
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.jfif': 'jpeg',
  '.png': 'png',
  '.webp': 'webp',
  '.gif': 'gif',
  '.tif': 'tiff',
  '.tiff': 'tiff',
  '.bmp': 'bmp',
  '.svg': 'svg',
  '.avif': 'avif',
  '.heic': 'heic',
  '.heif': 'heic',
};

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

const STANDALONE_JPEG_MARKERS = new Set([
  0x00, 0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8,
]);

export interface ImageHeaderInspection {
  detectedFormat: string;
  isDisguised: boolean;
  isCmykOrTiff: boolean;
  needsTranscode: boolean;
}

export interface InspectImageCompatibilityOptions {
  cacheRoot?: string;
  dataDir?: string;
  ffmpegPath?: string;
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => {
      hash.update(chunk);
    });
    stream.on('error', (err) => {
      stream.destroy();
      reject(err);
    });
    stream.on('end', () => {
      resolve(hash.digest('hex'));
    });
  });
}

function matchesAscii(buf: Uint8Array, offset: number, ascii: string): boolean {
  if (offset + ascii.length > buf.length) return false;
  for (let i = 0; i < ascii.length; i += 1) {
    if (buf[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

function detectJpegCmykFromBuffer(buf: Uint8Array): boolean {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
    return false;
  }
  let offset = 2;
  let components = 0;
  let adobeColorTransform: number | null = null;

  while (offset + 1 < buf.length) {
    while (offset < buf.length && buf[offset] !== 0xff) {
      offset += 1;
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;
    const marker = buf[offset]!;
    offset += 1;

    if (marker === 0xd9 || marker === 0xda) {
      // EOI or SOS
      break;
    }
    if (STANDALONE_JPEG_MARKERS.has(marker)) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segLen = (buf[offset]! << 8) | buf[offset + 1]!;
    if (segLen < 2) break;
    const payloadOffset = offset + 2;
    const nextOffset = offset + segLen;

    if (SOF_MARKERS.has(marker)) {
      if (payloadOffset + 5 < buf.length) {
        components = buf[payloadOffset + 5]!;
        if (components === 4) {
          return true;
        }
      }
    } else if (marker === 0xee && segLen >= 14 && payloadOffset + 12 <= buf.length) {
      // APP14 Adobe marker: "Adobe\0" + version(2) + flags0(2) + flags1(2) + colorTransform(1)
      if (
        buf[payloadOffset] === 0x41 &&
        buf[payloadOffset + 1] === 0x64 &&
        buf[payloadOffset + 2] === 0x6f &&
        buf[payloadOffset + 3] === 0x62 &&
        buf[payloadOffset + 4] === 0x65
      ) {
        adobeColorTransform = buf[payloadOffset + 11]!;
        if (adobeColorTransform === 2) {
          return true;
        }
      }
    }

    offset = nextOffset;
  }

  return components === 4 || adobeColorTransform === 2;
}

function detectSvgHeader(buf: Uint8Array): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  let text = Buffer.from(buf.subarray(0, sampleLen)).toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const trimmed = text
    .trimStart()
    .replace(/^(?:<\?xml[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*|<!DOCTYPE[\s\S]*?>\s*)*/i, '');
  return /^<svg\b/i.test(trimmed);
}

/**
 * Inspect magic bytes of an image buffer against its file extension.
 */
export function inspectImageHeaderBytes(buf: Uint8Array, extInput: string): ImageHeaderInspection {
  const ext = extInput.startsWith('.') ? extInput.toLowerCase() : `.${extInput.toLowerCase()}`;
  let detectedFormat = 'unknown';
  let isCmykOrTiff = false;

  if (
    buf.length >= 4 &&
    ((buf[0] === 0x49 && buf[1] === 0x49 && (buf[2] === 0x2a || buf[2] === 0x2b) && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && (buf[3] === 0x2a || buf[3] === 0x2b)))
  ) {
    detectedFormat = 'tiff';
    isCmykOrTiff = true;
  } else if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    detectedFormat = 'png';
  } else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    detectedFormat = 'jpeg';
    isCmykOrTiff = detectJpegCmykFromBuffer(buf);
  } else if (
    buf.length >= 12 &&
    matchesAscii(buf, 0, 'RIFF') &&
    matchesAscii(buf, 8, 'WEBP')
  ) {
    detectedFormat = 'webp';
  } else if (
    buf.length >= 6 &&
    (matchesAscii(buf, 0, 'GIF87a') || matchesAscii(buf, 0, 'GIF89a'))
  ) {
    detectedFormat = 'gif';
  } else if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    detectedFormat = 'bmp';
  } else if (buf.length >= 12 && matchesAscii(buf, 4, 'ftyp')) {
    const brand = Buffer.from(buf.subarray(8, 12)).toString('ascii').toLowerCase();
    if (brand === 'avif' || brand === 'avis') {
      detectedFormat = 'avif';
    } else if (
      brand === 'heic' ||
      brand === 'heix' ||
      brand === 'hevc' ||
      brand === 'hevx' ||
      brand === 'mif1' ||
      brand === 'msf1'
    ) {
      detectedFormat = 'heic';
    }
  } else if (detectSvgHeader(buf)) {
    detectedFormat = 'svg';
  }

  const expectedFormat = EXPECTED_FORMAT_BY_EXT[ext];
  const isDisguised =
    detectedFormat !== 'unknown' &&
    Boolean(expectedFormat ? expectedFormat !== detectedFormat : true);

  const needsTranscode =
    isCmykOrTiff ||
    isDisguised ||
    detectedFormat === 'tiff' ||
    detectedFormat === 'heic';

  return {
    detectedFormat,
    isDisguised,
    isCmykOrTiff,
    needsTranscode,
  };
}

async function readImageInspectionBuffer(filePath: string): Promise<Uint8Array> {
  const fh = await open(filePath, 'r');
  try {
    const st = await fh.stat();
    const initialSize = Math.min(st.size, 256 * 1024);
    const buf = Buffer.allocUnsafe(initialSize);
    const { bytesRead } = await fh.read(buf, 0, initialSize, 0);
    const slice = buf.subarray(0, bytesRead);

    // If this is a JPEG with huge APP/EXIF/ICC segments > 256KB before SOF, read up to 2MB
    if (
      slice.length >= 3 &&
      slice[0] === 0xff &&
      slice[1] === 0xd8 &&
      slice[2] === 0xff &&
      st.size > initialSize &&
      !detectJpegCmykFromBuffer(slice)
    ) {
      const largerSize = Math.min(st.size, 2 * 1024 * 1024);
      const largeBuf = Buffer.allocUnsafe(largerSize);
      const res2 = await fh.read(largeBuf, 0, largerSize, 0);
      return largeBuf.subarray(0, res2.bytesRead);
    }

    return slice;
  } finally {
    await fh.close();
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const STRIP_PNG_CHUNKS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME', 'iCCP']);

function stripPngMetadataChunks(pngBuf: Buffer): Buffer {
  if (pngBuf.length < 33 || !pngBuf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('转码生成的 PNG 头部无效');
  }
  const parts: Buffer[] = [pngBuf.subarray(0, 8)];
  let offset = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset + 12 <= pngBuf.length) {
    const length = pngBuf.readUInt32BE(offset);
    const totalLen = 12 + length;
    if (length > 0x7fffffff || offset + totalLen > pngBuf.length) {
      throw new Error('PNG 块长度越界或文件被截断');
    }
    const chunkType = pngBuf.toString('ascii', offset + 4, offset + 8);
    if (chunkType === 'IHDR') sawIhdr = true;
    if (chunkType === 'IDAT' && length > 0) sawIdat = true;

    if (!STRIP_PNG_CHUNKS.has(chunkType)) {
      parts.push(pngBuf.subarray(offset, offset + totalLen));
    }
    offset += totalLen;
    if (chunkType === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (!sawIhdr || !sawIdat || !sawIend) {
    throw new Error('PNG 缺少必要块 (IHDR/IDAT/IEND)');
  }
  return Buffer.concat(parts);
}

async function validatePngFileStructure(filePath: string, fileSize: number): Promise<void> {
  if (fileSize < 33) {
    throw new Error(`PNG 文件过小或被截断 (${fileSize} bytes): ${filePath}`);
  }
  const fh = await open(filePath, 'r');
  try {
    const sig = Buffer.allocUnsafe(8);
    const sigRead = await fh.read(sig, 0, 8, 0);
    if (sigRead.bytesRead < 8 || !sig.equals(PNG_SIGNATURE)) {
      throw new Error(`PNG 文件签名无效: ${filePath}`);
    }

    let offset = 8;
    let sawIhdr = false;
    let sawIdat = false;
    let sawIend = false;
    const hdrBuf = Buffer.allocUnsafe(8);
    const ihdrPayload = Buffer.allocUnsafe(8);

    while (offset + 12 <= fileSize) {
      const r = await fh.read(hdrBuf, 0, 8, offset);
      if (r.bytesRead < 8) {
        throw new Error(`PNG 块头被截断: ${filePath}`);
      }
      const length = hdrBuf.readUInt32BE(0);
      const chunkType = hdrBuf.toString('ascii', 4, 8);
      if (length > 0x7fffffff || offset + 12 + length > fileSize) {
        throw new Error(`PNG 文件块 "${chunkType}" 被截断: ${filePath}`);
      }

      if (!sawIhdr) {
        if (chunkType !== 'IHDR' || length !== 13) {
          throw new Error(`PNG 首块不是有效的 IHDR: ${filePath}`);
        }
        const dr = await fh.read(ihdrPayload, 0, 8, offset + 8);
        if (dr.bytesRead < 8) {
          throw new Error(`PNG IHDR 载荷被截断: ${filePath}`);
        }
        const width = ihdrPayload.readUInt32BE(0);
        const height = ihdrPayload.readUInt32BE(4);
        if (width <= 0 || height <= 0) {
          throw new Error(`PNG IHDR 尺寸无效 (${width}x${height}): ${filePath}`);
        }
        sawIhdr = true;
      } else if (chunkType === 'IDAT' && length > 0) {
        sawIdat = true;
      }

      offset += 12 + length;
      if (chunkType === 'IEND') {
        sawIend = true;
        break;
      }
    }

    if (!sawIhdr || !sawIdat || !sawIend) {
      throw new Error(`PNG 文件不完整或被截断 (缺少 IHDR/IDAT/IEND): ${filePath}`);
    }
  } finally {
    await fh.close();
  }
}

function validateJpegHeaderStructure(buf: Uint8Array, filePath: string, fileSize: number): void {
  if (fileSize < 12 || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
    throw new Error(`JPEG 文件损坏或被截断: ${filePath}`);
  }
  let offset = 2;
  let hasValidSof = false;
  let sawSos = false;

  while (offset + 1 < buf.length) {
    while (offset < buf.length && buf[offset] !== 0xff) offset += 1;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset]!;
    offset += 1;

    if (marker === 0xd9) break;
    if (marker === 0xda) {
      sawSos = true;
      break;
    }
    if (STANDALONE_JPEG_MARKERS.has(marker)) continue;
    if (offset + 2 > buf.length) break;
    const segLen = (buf[offset]! << 8) | buf[offset + 1]!;
    if (segLen < 2) {
      throw new Error(`JPEG 段长度无效: ${filePath}`);
    }
    const payloadOffset = offset + 2;
    if (SOF_MARKERS.has(marker)) {
      if (payloadOffset + 5 >= buf.length) {
        throw new Error(`JPEG SOF 头被截断: ${filePath}`);
      }
      const height = (buf[payloadOffset + 1]! << 8) | buf[payloadOffset + 2]!;
      const width = (buf[payloadOffset + 3]! << 8) | buf[payloadOffset + 4]!;
      if (width <= 0 || height <= 0) {
        throw new Error(`JPEG 尺寸无效 (${width}x${height}): ${filePath}`);
      }
      hasValidSof = true;
    }
    offset += segLen;
  }

  if (!hasValidSof && !sawSos) {
    throw new Error(`JPEG 缺少有效帧头或文件被截断: ${filePath}`);
  }
}

async function validateImageContainerIntegrity(
  filePath: string,
  detectedFormat: string,
  headerBuf: Uint8Array,
  fileSize: number,
): Promise<void> {
  if (detectedFormat === 'unknown' || fileSize < 12) {
    throw new Error(`图片文件格式未知或文件已损坏 (${fileSize} bytes): ${filePath}`);
  }

  switch (detectedFormat) {
    case 'png':
      await validatePngFileStructure(filePath, fileSize);
      return;
    case 'jpeg':
      validateJpegHeaderStructure(headerBuf, filePath, fileSize);
      return;
    case 'gif': {
      if (fileSize < 14 || headerBuf.length < 10) {
        throw new Error(`GIF 文件被截断: ${filePath}`);
      }
      const width = headerBuf[6]! | (headerBuf[7]! << 8);
      const height = headerBuf[8]! | (headerBuf[9]! << 8);
      if (width <= 0 || height <= 0) {
        throw new Error(`GIF 尺寸无效 (${width}x${height}): ${filePath}`);
      }
      return;
    }
    case 'webp': {
      if (fileSize < 20 || headerBuf.length < 12) {
        throw new Error(`WebP 文件被截断: ${filePath}`);
      }
      const riffSize =
        (headerBuf[4]! |
          (headerBuf[5]! << 8) |
          (headerBuf[6]! << 16) |
          (headerBuf[7]! << 24)) >>>
        0;
      if (riffSize < 12) {
        throw new Error(`WebP RIFF 大小无效: ${filePath}`);
      }
      return;
    }
    case 'bmp': {
      if (fileSize < 26 || headerBuf.length < 18) {
        throw new Error(`BMP 文件被截断: ${filePath}`);
      }
      return;
    }
    case 'tiff': {
      if (fileSize < 16 || headerBuf.length < 8) {
        throw new Error(`TIFF 文件被截断: ${filePath}`);
      }
      const le = headerBuf[0] === 0x49 && headerBuf[1] === 0x49;
      const ifdOffset = le
        ? (headerBuf[4]! |
            (headerBuf[5]! << 8) |
            (headerBuf[6]! << 16) |
            (headerBuf[7]! << 24)) >>>
          0
        : (((headerBuf[4]! << 24) |
            (headerBuf[5]! << 16) |
            (headerBuf[6]! << 8) |
            headerBuf[7]!) >>>
          0);
      if (ifdOffset < 8 || ifdOffset >= fileSize) {
        throw new Error(`TIFF IFD 偏移越界: ${filePath}`);
      }
      return;
    }
    case 'svg': {
      const fullText = await readFile(filePath, 'utf8');
      if (!/<svg\b/i.test(fullText) || (!/<\/svg\s*>/i.test(fullText) && !/\/>\s*$/i.test(fullText))) {
        throw new Error(`SVG 文件不完整或缺少闭合标签: ${filePath}`);
      }
      return;
    }
    default:
      return;
  }
}

async function transcodeToCompatiblePng(
  ffmpegPath: string,
  srcPath: string,
  outPath: string,
): Promise<void> {
  await mkdir(path.dirname(outPath), { recursive: true });
  const tmpOutPath = `${outPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp.png`;
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-i',
    srcPath,
    '-frames:v',
    '1',
    '-vf',
    'format=rgba',
    '-fflags',
    '+bitexact',
    '-flags',
    '+bitexact',
    ...FFMPEG_PRIVACY_STRIP_ARGS,
    tmpOutPath,
  ];

  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      proc.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8');
      });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0 && existsSync(tmpOutPath)) {
          resolve();
        } else {
          reject(new Error(`图片兼容性转码失败 (${code}): ${stderr || srcPath}`));
        }
      });
    });

    // FFmpeg's PNG encoder emits an `eXIf` chunk whenever the decoder attaches
    // AV_FRAME_DATA_EXIF frame side data (e.g. TIFF/HEIC). Strip all non-image
    // ancillary metadata chunks directly from the generated PNG before caching.
    const rawPng = await readFile(tmpOutPath);
    const sanitizedPng = stripPngMetadataChunks(rawPng);
    await writeFile(tmpOutPath, sanitizedPng);

    await rename(tmpOutPath, outPath);
  } catch (err) {
    await unlink(tmpOutPath).catch(() => {});
    throw err;
  }
}

/**
 * Inspect file magic bytes and JPEG color space (SOF/APP14) to detect disguised
 * extensions, CMYK JPEGs, TIFFs, or HEIC images.
 * When incompatible with native Chromium/Canvas/WebGL2 decoding, transcodes via
 * FFmpeg (stripping all privacy metadata) to a cache sRGB PNG without altering
 * the user's original source file.
 */
export async function inspectImageCompatibility(
  filePath: string,
  cacheRootOrOpts?: string | InspectImageCompatibilityOptions,
): Promise<ImageCompatibilityResult> {
  const adapter = getPlatformAdapter();
  const absPath = adapter.normalizePath(filePath);
  if (!existsSync(absPath)) {
    throw new Error(`图片文件不存在: ${absPath}`);
  }

  const opts: InspectImageCompatibilityOptions =
    typeof cacheRootOrOpts === 'string'
      ? { cacheRoot: cacheRootOrOpts }
      : (cacheRootOrOpts ?? {});

  const ext = path.extname(absPath).toLowerCase();
  const srcStat = await stat(absPath);
  const headerBuf = await readImageInspectionBuffer(absPath);
  const inspected = inspectImageHeaderBytes(headerBuf, ext);
  await validateImageContainerIntegrity(absPath, inspected.detectedFormat, headerBuf, srcStat.size);

  if (!inspected.needsTranscode) {
    return {
      detectedFormat: inspected.detectedFormat,
      isDisguised: inspected.isDisguised,
      isCmykOrTiff: inspected.isCmykOrTiff,
      normalizedPath: absPath,
    };
  }

  const cacheRoot = resolveRebuildableCacheRoot(opts.cacheRoot, opts.dataDir);
  const compatDir = path.join(cacheRoot, 'image-compat');
  const hash = await sha256File(absPath);

  if (inspected.detectedFormat === 'svg') {
    const svgOutPath = path.join(compatDir, `${hash}.svg`);
    if (!existsSync(svgOutPath)) {
      await mkdir(compatDir, { recursive: true });
      const rawSvg = await readFile(absPath);
      const tmpSvg = `${svgOutPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp.svg`;
      await writeFile(tmpSvg, rawSvg);
      await rename(tmpSvg, svgOutPath);
    }
    return {
      detectedFormat: inspected.detectedFormat,
      isDisguised: inspected.isDisguised,
      isCmykOrTiff: inspected.isCmykOrTiff,
      normalizedPath: svgOutPath,
    };
  }

  const pngOutPath = path.join(compatDir, `${hash}.png`);
  const existingStat = await stat(pngOutPath).catch(() => null);
  if (existingStat?.isFile() && existingStat.size > 0) {
    try {
      const existingPng = await readFile(pngOutPath);
      const sanitizedExisting = stripPngMetadataChunks(existingPng);
      if (sanitizedExisting.length !== existingPng.length) {
        const tmpRefresh = `${pngOutPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp.png`;
        await writeFile(tmpRefresh, sanitizedExisting);
        await rename(tmpRefresh, pngOutPath);
      }
      return {
        detectedFormat: inspected.detectedFormat,
        isDisguised: inspected.isDisguised,
        isCmykOrTiff: inspected.isCmykOrTiff,
        normalizedPath: pngOutPath,
      };
    } catch {
      // Cached PNG is corrupt; re-transcode below
    }
  }

  const ffmpegPath = opts.ffmpegPath ?? (await probeHwPolicy()).ffmpegPath;
  await transcodeToCompatiblePng(ffmpegPath, absPath, pngOutPath);

  return {
    detectedFormat: inspected.detectedFormat,
    isDisguised: inspected.isDisguised,
    isCmykOrTiff: inspected.isCmykOrTiff,
    normalizedPath: pngOutPath,
  };
}
