import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { createInflateRaw, deflateRawSync, inflateRawSync } from 'node:zlib';
import * as zlib from 'node:zlib';

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_FILE_HEADER = 0x02014b50;
const SIG_END_CENTRAL_DIR = 0x06054b50;
const SIG_ZIP64_END_CENTRAL_DIR = 0x06064b50;
const SIG_ZIP64_END_CENTRAL_LOCATOR = 0x07064b50;
const EXTRA_ZIP64_ID = 0x0001;

const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const VERSION_EXTRACT_DEFAULT = 20;
const VERSION_EXTRACT_ZIP64 = 45;
const VERSION_MADE_BY = 20;
const VERSION_MADE_BY_ZIP64 = 45;

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const STREAM_CHUNK_SIZE = 1024 * 1024; // 1 MiB
const MAX_EOCD_SEARCH = 65557; // 65535 comment + 22 EOCD header

const nativeCrc32: ((data: Uint8Array, value?: number) => number) | undefined =
  typeof (zlib as { crc32?: unknown }).crc32 === 'function'
    ? ((zlib as unknown as { crc32: (data: Uint8Array, value?: number) => number }).crc32)
    : undefined;

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32Update(chunk: Uint8Array, previous = 0): number {
  if (nativeCrc32) {
    return nativeCrc32(chunk, previous >>> 0) >>> 0;
  }
  const table = getCrcTable();
  let c = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i += 1) {
    c = table[(c ^ chunk[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function normalizeZipEntryName(rawName: string): string {
  if (!rawName || rawName.includes('\0')) {
    throw new Error(`非法的归档条目路径: "${rawName}"`);
  }
  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.startsWith('/')) {
    throw new Error(`归档条目路径不能以 "/" 开头: "${rawName}"`);
  }
  if (/^[A-Za-z]:/.test(normalized) || normalized.includes(':')) {
    throw new Error(`归档条目路径不能包含盘符或冒号: "${rawName}"`);
  }
  const segments = normalized.split('/');
  if (segments.length === 0) {
    throw new Error(`归档条目路径为空: "${rawName}"`);
  }
  const cleanSegments: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new Error(`归档条目路径包含非法上级目录引用: "${rawName}"`);
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw new Error(`归档条目路径无效: "${rawName}"`);
  }
  return cleanSegments.join('/');
}

function resolveInsideDir(destDir: string, relPosix: string): string {
  const safeRel = normalizeZipEntryName(relPosix);
  const root = path.resolve(destDir);
  const resolved = path.resolve(root, ...safeRel.split('/'));
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`归档条目越界，已拒绝解压: "${relPosix}"`);
  }
  return resolved;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function writeU64LE(buf: Buffer, offset: number, value: bigint): void {
  buf.writeBigUInt64LE(value, offset);
}

async function renameWithRetry(src: string, dst: string, maxAttempts = 6): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await rename(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

async function writeAll(fd: FileHandle, buf: Buffer, position: number): Promise<number> {
  let written = 0;
  while (written < buf.length) {
    const res = await fd.write(buf, written, buf.length - written, position + written);
    if (res.bytesWritten <= 0) {
      throw new Error('写入归档文件失败：未写入任何字节。');
    }
    written += res.bytesWritten;
  }
  return position + written;
}

async function readExact(fd: FileHandle, length: number, position: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const res = await fd.read(buf, total, length - total, position + total);
    if (res.bytesRead <= 0) {
      throw new Error('归档文件已损坏或内容被截断。');
    }
    total += res.bytesRead;
  }
  return buf;
}

interface WrittenEntry {
  nameBuf: Buffer;
  name: string;
  method: number;
  crc32: number;
  compressedSize: bigint;
  uncompressedSize: bigint;
  localHeaderOffset: bigint;
  dosTime: number;
  dosDate: number;
  needsZip64: boolean;
}

export interface ZipArchiveEntry {
  readonly name: string;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly isDirectory: boolean;
}

export class ZipArchiveWriter {
  readonly outputPath: string;
  private readonly tmpPath: string;
  private fd: FileHandle | null = null;
  private offset = 0n;
  private readonly entries: WrittenEntry[] = [];
  private readonly seenNames = new Set<string>();
  private closed = false;

  private constructor(outputPath: string, tmpPath: string, fd: FileHandle) {
    this.outputPath = outputPath;
    this.tmpPath = tmpPath;
    this.fd = fd;
  }

  static async create(outputPath: string): Promise<ZipArchiveWriter> {
    const resolved = path.resolve(outputPath);
    await mkdir(path.dirname(resolved), { recursive: true });
    const tmpPath = `${resolved}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    const fd = await open(tmpPath, 'w');
    return new ZipArchiveWriter(resolved, tmpPath, fd);
  }

  private ensureOpen(): FileHandle {
    if (this.closed || !this.fd) {
      throw new Error('归档写入器已关闭。');
    }
    return this.fd;
  }

  private registerUniqueName(rawName: string): { name: string; nameBuf: Buffer } {
    const name = normalizeZipEntryName(rawName);
    if (this.seenNames.has(name)) {
      throw new Error(`归档中存在重复条目路径: "${name}"`);
    }
    this.seenNames.add(name);
    return { name, nameBuf: Buffer.from(name, 'utf8') };
  }

  async addBuffer(
    rawName: string,
    data: Buffer | Uint8Array | string,
    opts?: { compress?: boolean; mtime?: Date },
  ): Promise<void> {
    const fd = this.ensureOpen();
    const { name, nameBuf } = this.registerUniqueName(rawName);
    const rawBuf =
      typeof data === 'string'
        ? Buffer.from(data, 'utf8')
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

    const crc = crc32Update(rawBuf, 0);
    const wantCompress = opts?.compress === true && rawBuf.length > 0;
    let payloadBuf = rawBuf;
    let method = METHOD_STORE;
    if (wantCompress) {
      const deflated = deflateRawSync(rawBuf, { level: 6 });
      if (deflated.length < rawBuf.length) {
        payloadBuf = deflated;
        method = METHOD_DEFLATE;
      }
    }

    const uncompressedSize = BigInt(rawBuf.length);
    const compressedSize = BigInt(payloadBuf.length);
    const localHeaderOffset = this.offset;
    const needsZip64Local =
      uncompressedSize >= BigInt(UINT32_MAX) || compressedSize >= BigInt(UINT32_MAX);
    const needsZip64 = needsZip64Local || localHeaderOffset >= BigInt(UINT32_MAX);
    const { dosTime, dosDate } = toDosDateTime(opts?.mtime ?? new Date());

    const extra = needsZip64Local ? Buffer.alloc(20) : Buffer.alloc(0);
    if (needsZip64Local) {
      extra.writeUInt16LE(EXTRA_ZIP64_ID, 0);
      extra.writeUInt16LE(16, 2);
      writeU64LE(extra, 4, uncompressedSize);
      writeU64LE(extra, 12, compressedSize);
    }

    const header = Buffer.alloc(30);
    header.writeUInt32LE(SIG_LOCAL_FILE_HEADER, 0);
    header.writeUInt16LE(needsZip64Local ? VERSION_EXTRACT_ZIP64 : VERSION_EXTRACT_DEFAULT, 4);
    header.writeUInt16LE(FLAG_UTF8, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(crc >>> 0, 14);
    header.writeUInt32LE(needsZip64Local ? UINT32_MAX : Number(compressedSize), 18);
    header.writeUInt32LE(needsZip64Local ? UINT32_MAX : Number(uncompressedSize), 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(extra.length, 28);

    let pos = Number(this.offset);
    pos = await writeAll(fd, header, pos);
    pos = await writeAll(fd, nameBuf, pos);
    if (extra.length > 0) pos = await writeAll(fd, extra, pos);
    if (payloadBuf.length > 0) pos = await writeAll(fd, payloadBuf, pos);
    this.offset = BigInt(pos);

    this.entries.push({
      nameBuf,
      name,
      method,
      crc32: crc >>> 0,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dosTime,
      dosDate,
      needsZip64,
    });
  }

  async addFile(
    rawName: string,
    sourceFilePath: string,
    opts?: { onProgress?: (bytesReadDelta: number) => void },
  ): Promise<{ bytes: number; crc32: number }> {
    const fd = this.ensureOpen();
    const { name, nameBuf } = this.registerUniqueName(rawName);
    const fileStat = await stat(sourceFilePath);
    if (!fileStat.isFile()) {
      throw new Error(`无法打包非文件目标: "${sourceFilePath}"`);
    }

    const fileSizeBig = BigInt(fileStat.size);
    const localHeaderOffset = this.offset;
    const needsZip64Local = fileSizeBig >= BigInt(UINT32_MAX);
    const needsZip64 = needsZip64Local || localHeaderOffset >= BigInt(UINT32_MAX);
    const { dosTime, dosDate } = toDosDateTime(fileStat.mtime);

    const extra = needsZip64Local ? Buffer.alloc(20) : Buffer.alloc(0);
    if (needsZip64Local) {
      extra.writeUInt16LE(EXTRA_ZIP64_ID, 0);
      extra.writeUInt16LE(16, 2);
      writeU64LE(extra, 4, fileSizeBig);
      writeU64LE(extra, 12, fileSizeBig);
    }

    const header = Buffer.alloc(30);
    header.writeUInt32LE(SIG_LOCAL_FILE_HEADER, 0);
    header.writeUInt16LE(needsZip64Local ? VERSION_EXTRACT_ZIP64 : VERSION_EXTRACT_DEFAULT, 4);
    header.writeUInt16LE(FLAG_UTF8, 6);
    header.writeUInt16LE(METHOD_STORE, 8);
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(0, 14); // patched after streaming
    header.writeUInt32LE(needsZip64Local ? UINT32_MAX : Number(fileSizeBig), 18);
    header.writeUInt32LE(needsZip64Local ? UINT32_MAX : Number(fileSizeBig), 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(extra.length, 28);

    const headerPos = Number(localHeaderOffset);
    let pos = headerPos;
    pos = await writeAll(fd, header, pos);
    pos = await writeAll(fd, nameBuf, pos);
    if (extra.length > 0) pos = await writeAll(fd, extra, pos);

    let crc = 0;
    let totalRead = 0n;
    const readStream = createReadStream(sourceFilePath, { highWaterMark: STREAM_CHUNK_SIZE });
    try {
      for await (const rawChunk of readStream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        crc = crc32Update(chunk, crc);
        pos = await writeAll(fd, chunk, pos);
        totalRead += BigInt(chunk.length);
        opts?.onProgress?.(chunk.length);
      }
    } catch (err) {
      readStream.destroy();
      throw err;
    }

    if (totalRead !== fileSizeBig) {
      // File size changed during export — patch sizes in local header too
      const actualNeedsZip64 = totalRead >= BigInt(UINT32_MAX);
      if (actualNeedsZip64 && !needsZip64Local) {
        throw new Error(`打包期间文件大小发生变化且超过 4GB，请重试: "${sourceFilePath}"`);
      }
      if (needsZip64Local) {
        const patchExtra = Buffer.alloc(16);
        writeU64LE(patchExtra, 0, totalRead);
        writeU64LE(patchExtra, 8, totalRead);
        await writeAll(fd, patchExtra, headerPos + 30 + nameBuf.length + 4);
      } else {
        const patchSizes = Buffer.alloc(8);
        patchSizes.writeUInt32LE(Number(totalRead), 0);
        patchSizes.writeUInt32LE(Number(totalRead), 4);
        await writeAll(fd, patchSizes, headerPos + 18);
      }
    }

    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32LE(crc >>> 0, 0);
    await writeAll(fd, crcBuf, headerPos + 14);

    this.offset = BigInt(pos);
    this.entries.push({
      nameBuf,
      name,
      method: METHOD_STORE,
      crc32: crc >>> 0,
      compressedSize: totalRead,
      uncompressedSize: totalRead,
      localHeaderOffset,
      dosTime,
      dosDate,
      needsZip64: needsZip64 || totalRead >= BigInt(UINT32_MAX),
    });

    return { bytes: Number(totalRead), crc32: crc >>> 0 };
  }

  async finalize(): Promise<{ outputPath: string; bytes: number; entryCount: number }> {
    const fd = this.ensureOpen();
    const cdOffset = this.offset;
    let pos = Number(cdOffset);

    let anyZip64 = this.entries.length >= UINT16_MAX || cdOffset >= BigInt(UINT32_MAX);
    for (const entry of this.entries) {
      const zUncomp = entry.uncompressedSize >= BigInt(UINT32_MAX);
      const zComp = entry.compressedSize >= BigInt(UINT32_MAX);
      const zOffset = entry.localHeaderOffset >= BigInt(UINT32_MAX);
      const hasZ64Extra = zUncomp || zComp || zOffset;
      if (hasZ64Extra) anyZip64 = true;

      let extraLen = 0;
      if (zUncomp) extraLen += 8;
      if (zComp) extraLen += 8;
      if (zOffset) extraLen += 8;
      const extra = hasZ64Extra ? Buffer.alloc(4 + extraLen) : Buffer.alloc(0);
      if (hasZ64Extra) {
        extra.writeUInt16LE(EXTRA_ZIP64_ID, 0);
        extra.writeUInt16LE(extraLen, 2);
        let ePos = 4;
        if (zUncomp) {
          writeU64LE(extra, ePos, entry.uncompressedSize);
          ePos += 8;
        }
        if (zComp) {
          writeU64LE(extra, ePos, entry.compressedSize);
          ePos += 8;
        }
        if (zOffset) {
          writeU64LE(extra, ePos, entry.localHeaderOffset);
        }
      }

      const cdh = Buffer.alloc(46);
      cdh.writeUInt32LE(SIG_CENTRAL_FILE_HEADER, 0);
      cdh.writeUInt16LE(hasZ64Extra ? VERSION_MADE_BY_ZIP64 : VERSION_MADE_BY, 4);
      cdh.writeUInt16LE(hasZ64Extra ? VERSION_EXTRACT_ZIP64 : VERSION_EXTRACT_DEFAULT, 6);
      cdh.writeUInt16LE(FLAG_UTF8, 8);
      cdh.writeUInt16LE(entry.method, 10);
      cdh.writeUInt16LE(entry.dosTime, 12);
      cdh.writeUInt16LE(entry.dosDate, 14);
      cdh.writeUInt32LE(entry.crc32 >>> 0, 16);
      cdh.writeUInt32LE(zComp ? UINT32_MAX : Number(entry.compressedSize), 20);
      cdh.writeUInt32LE(zUncomp ? UINT32_MAX : Number(entry.uncompressedSize), 24);
      cdh.writeUInt16LE(entry.nameBuf.length, 28);
      cdh.writeUInt16LE(extra.length, 30);
      cdh.writeUInt16LE(0, 32); // comment length
      cdh.writeUInt16LE(0, 34); // disk number start
      cdh.writeUInt16LE(0, 36); // internal file attrs
      cdh.writeUInt32LE(0, 38); // external file attrs
      cdh.writeUInt32LE(zOffset ? UINT32_MAX : Number(entry.localHeaderOffset), 42);

      pos = await writeAll(fd, cdh, pos);
      pos = await writeAll(fd, entry.nameBuf, pos);
      if (extra.length > 0) pos = await writeAll(fd, extra, pos);
    }

    const cdEndOffset = BigInt(pos);
    const cdSize = cdEndOffset - cdOffset;
    if (cdSize >= BigInt(UINT32_MAX)) anyZip64 = true;

    if (anyZip64) {
      const zip64EocdOffset = BigInt(pos);
      const zip64Eocd = Buffer.alloc(56);
      zip64Eocd.writeUInt32LE(SIG_ZIP64_END_CENTRAL_DIR, 0);
      writeU64LE(zip64Eocd, 4, 44n); // size of remaining zip64 EOCD record
      zip64Eocd.writeUInt16LE(VERSION_MADE_BY_ZIP64, 12);
      zip64Eocd.writeUInt16LE(VERSION_EXTRACT_ZIP64, 14);
      zip64Eocd.writeUInt32LE(0, 16); // disk number
      zip64Eocd.writeUInt32LE(0, 20); // disk with CD start
      writeU64LE(zip64Eocd, 24, BigInt(this.entries.length));
      writeU64LE(zip64Eocd, 32, BigInt(this.entries.length));
      writeU64LE(zip64Eocd, 40, cdSize);
      writeU64LE(zip64Eocd, 48, cdOffset);
      pos = await writeAll(fd, zip64Eocd, pos);

      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(SIG_ZIP64_END_CENTRAL_LOCATOR, 0);
      locator.writeUInt32LE(0, 4); // disk with zip64 EOCD
      writeU64LE(locator, 8, zip64EocdOffset);
      locator.writeUInt32LE(1, 16); // total disks
      pos = await writeAll(fd, locator, pos);
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(SIG_END_CENTRAL_DIR, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(
      this.entries.length >= UINT16_MAX ? UINT16_MAX : this.entries.length,
      8,
    );
    eocd.writeUInt16LE(
      this.entries.length >= UINT16_MAX ? UINT16_MAX : this.entries.length,
      10,
    );
    eocd.writeUInt32LE(cdSize >= BigInt(UINT32_MAX) ? UINT32_MAX : Number(cdSize), 12);
    eocd.writeUInt32LE(cdOffset >= BigInt(UINT32_MAX) ? UINT32_MAX : Number(cdOffset), 16);
    eocd.writeUInt16LE(0, 20);
    pos = await writeAll(fd, eocd, pos);

    await fd.close();
    this.fd = null;
    this.closed = true;

    try {
      await renameWithRetry(this.tmpPath, this.outputPath);
    } catch (err) {
      await unlink(this.tmpPath).catch(() => {});
      throw err;
    }

    return {
      outputPath: this.outputPath,
      bytes: pos,
      entryCount: this.entries.length,
    };
  }

  async abort(): Promise<void> {
    if (this.fd) {
      await this.fd.close().catch(() => {});
      this.fd = null;
    }
    this.closed = true;
    await unlink(this.tmpPath).catch(() => {});
  }
}

export class ZipArchiveReader {
  readonly filePath: string;
  readonly entries: readonly ZipArchiveEntry[];
  private readonly entryMap = new Map<string, ZipArchiveEntry>();
  private fd: FileHandle | null;

  private constructor(filePath: string, fd: FileHandle, entries: ZipArchiveEntry[]) {
    this.filePath = filePath;
    this.fd = fd;
    this.entries = entries;
    for (const entry of entries) {
      this.entryMap.set(entry.name, entry);
    }
  }

  static async open(filePath: string): Promise<ZipArchiveReader> {
    const resolved = path.resolve(filePath);
    const fileStat = await stat(resolved);
    if (!fileStat.isFile()) {
      throw new Error('所选路径不是有效文件。');
    }
    if (fileStat.size < 22) {
      throw new Error('所选文件不是有效的工程包归档（文件过小）。');
    }

    const fd = await open(resolved, 'r');
    try {
      const searchSize = Math.min(fileStat.size, MAX_EOCD_SEARCH);
      const searchStart = fileStat.size - searchSize;
      const tail = await readExact(fd, searchSize, searchStart);

      let eocdLocalPos = -1;
      for (let i = tail.length - 22; i >= 0; i -= 1) {
        if (tail.readUInt32LE(i) === SIG_END_CENTRAL_DIR) {
          const commentLen = tail.readUInt16LE(i + 20);
          if (i + 22 + commentLen === tail.length) {
            eocdLocalPos = i;
            break;
          }
        }
      }
      if (eocdLocalPos < 0) {
        throw new Error('所选文件不是有效的星火剪工程包（缺少归档索引）。');
      }

      const eocdAbsPos = searchStart + eocdLocalPos;
      let totalEntries = BigInt(tail.readUInt16LE(eocdLocalPos + 10));
      let cdSize = BigInt(tail.readUInt32LE(eocdLocalPos + 12));
      let cdOffset = BigInt(tail.readUInt32LE(eocdLocalPos + 16));

      const needsZip64Lookup =
        totalEntries === BigInt(UINT16_MAX) ||
        cdSize === BigInt(UINT32_MAX) ||
        cdOffset === BigInt(UINT32_MAX);

      if (needsZip64Lookup && eocdAbsPos >= 20) {
        const locBuf = await readExact(fd, 20, eocdAbsPos - 20);
        if (locBuf.readUInt32LE(0) === SIG_ZIP64_END_CENTRAL_LOCATOR) {
          const zip64EocdOffset = locBuf.readBigUInt64LE(8);
          if (zip64EocdOffset >= 0n && zip64EocdOffset + 56n <= BigInt(fileStat.size)) {
            const z64 = await readExact(fd, 56, Number(zip64EocdOffset));
            if (z64.readUInt32LE(0) === SIG_ZIP64_END_CENTRAL_DIR) {
              totalEntries = z64.readBigUInt64LE(32);
              cdSize = z64.readBigUInt64LE(40);
              cdOffset = z64.readBigUInt64LE(48);
            }
          }
        }
      }

      if (
        cdOffset < 0n ||
        cdSize < 0n ||
        cdOffset + cdSize > BigInt(fileStat.size) ||
        cdSize > BigInt(256 * 1024 * 1024)
      ) {
        throw new Error('归档索引范围异常，文件可能已损坏。');
      }

      const cdBuf = await readExact(fd, Number(cdSize), Number(cdOffset));
      const entries: ZipArchiveEntry[] = [];
      let cursor = 0;

      for (let i = 0n; i < totalEntries; i += 1n) {
        if (cursor + 46 > cdBuf.length || cdBuf.readUInt32LE(cursor) !== SIG_CENTRAL_FILE_HEADER) {
          throw new Error('归档中央目录损坏。');
        }
        const method = cdBuf.readUInt16LE(cursor + 10);
        const crc = cdBuf.readUInt32LE(cursor + 16);
        let compressedSize = BigInt(cdBuf.readUInt32LE(cursor + 20));
        let uncompressedSize = BigInt(cdBuf.readUInt32LE(cursor + 24));
        const nameLen = cdBuf.readUInt16LE(cursor + 28);
        const extraLen = cdBuf.readUInt16LE(cursor + 30);
        const commentLen = cdBuf.readUInt16LE(cursor + 32);
        let localHeaderOffset = BigInt(cdBuf.readUInt32LE(cursor + 42));

        const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
        if (recordEnd > cdBuf.length) {
          throw new Error('归档条目头信息被截断。');
        }

        const rawName = cdBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
        const extraBuf = cdBuf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);

        let eCursor = 0;
        while (eCursor + 4 <= extraBuf.length) {
          const id = extraBuf.readUInt16LE(eCursor);
          const sz = extraBuf.readUInt16LE(eCursor + 2);
          if (eCursor + 4 + sz > extraBuf.length) break;
          if (id === EXTRA_ZIP64_ID) {
            let zPos = eCursor + 4;
            const zEnd = zPos + sz;
            if (uncompressedSize === BigInt(UINT32_MAX) && zPos + 8 <= zEnd) {
              uncompressedSize = extraBuf.readBigUInt64LE(zPos);
              zPos += 8;
            }
            if (compressedSize === BigInt(UINT32_MAX) && zPos + 8 <= zEnd) {
              compressedSize = extraBuf.readBigUInt64LE(zPos);
              zPos += 8;
            }
            if (localHeaderOffset === BigInt(UINT32_MAX) && zPos + 8 <= zEnd) {
              localHeaderOffset = extraBuf.readBigUInt64LE(zPos);
            }
          }
          eCursor += 4 + sz;
        }

        const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\');
        const safeName = normalizeZipEntryName(rawName);
        entries.push({
          name: safeName,
          method,
          crc32: crc >>> 0,
          compressedSize: Number(compressedSize),
          uncompressedSize: Number(uncompressedSize),
          localHeaderOffset: Number(localHeaderOffset),
          isDirectory,
        });

        cursor = recordEnd;
      }

      return new ZipArchiveReader(resolved, fd, entries);
    } catch (err) {
      await fd.close().catch(() => {});
      throw err;
    }
  }

  private ensureOpen(): FileHandle {
    if (!this.fd) {
      throw new Error('归档读取器已关闭。');
    }
    return this.fd;
  }

  getEntry(rawName: string): ZipArchiveEntry | undefined {
    try {
      const normalized = normalizeZipEntryName(rawName);
      return this.entryMap.get(normalized);
    } catch {
      return undefined;
    }
  }

  hasEntry(rawName: string): boolean {
    return Boolean(this.getEntry(rawName));
  }

  private async resolveDataOffset(entry: ZipArchiveEntry): Promise<number> {
    const fd = this.ensureOpen();
    const lfh = await readExact(fd, 30, entry.localHeaderOffset);
    if (lfh.readUInt32LE(0) !== SIG_LOCAL_FILE_HEADER) {
      throw new Error(`归档条目本地头损坏: "${entry.name}"`);
    }
    const nameLen = lfh.readUInt16LE(26);
    const extraLen = lfh.readUInt16LE(28);
    return entry.localHeaderOffset + 30 + nameLen + extraLen;
  }

  async readEntryBuffer(rawName: string, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
    const entry = this.getEntry(rawName);
    if (!entry) {
      throw new Error(`归档中缺少必需文件: "${rawName}"`);
    }
    if (entry.isDirectory) {
      throw new Error(`归档条目是目录而非文件: "${rawName}"`);
    }
    if (entry.uncompressedSize > maxBytes) {
      throw new Error(`归档条目超出内存读取上限: "${rawName}"`);
    }
    const fd = this.ensureOpen();
    const dataOffset = await this.resolveDataOffset(entry);
    const raw =
      entry.compressedSize > 0
        ? await readExact(fd, entry.compressedSize, dataOffset)
        : Buffer.alloc(0);

    let out: Buffer;
    if (entry.method === METHOD_STORE) {
      out = raw;
    } else if (entry.method === METHOD_DEFLATE) {
      out = inflateRawSync(raw, { maxOutputLength: Math.max(1, maxBytes) });
    } else {
      throw new Error(`不支持的归档压缩方式 (${entry.method}): "${entry.name}"`);
    }

    if (out.length !== entry.uncompressedSize) {
      throw new Error(`归档条目大小校验失败: "${entry.name}"`);
    }
    const actualCrc = crc32Update(out, 0);
    if ((actualCrc >>> 0) !== (entry.crc32 >>> 0)) {
      throw new Error(`归档条目校验和不一致（文件已损坏）: "${entry.name}"`);
    }
    return out;
  }

  async extractEntryToFile(
    rawName: string,
    destFilePath: string,
    onProgress?: (bytesWrittenDelta: number) => void,
  ): Promise<{ bytes: number; filePath: string }> {
    const entry = this.getEntry(rawName);
    if (!entry) {
      throw new Error(`归档中缺少文件: "${rawName}"`);
    }
    if (entry.isDirectory) {
      throw new Error(`归档条目是目录而非文件: "${rawName}"`);
    }
    if (entry.method !== METHOD_STORE && entry.method !== METHOD_DEFLATE) {
      throw new Error(`不支持的归档压缩方式 (${entry.method}): "${entry.name}"`);
    }

    const resolvedDest = path.resolve(destFilePath);
    await mkdir(path.dirname(resolvedDest), { recursive: true });
    const tmpDest = `${resolvedDest}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;

    const dataOffset = await this.resolveDataOffset(entry);
    let crc = 0;
    let written = 0;

    try {
      if (entry.compressedSize === 0 && entry.uncompressedSize === 0) {
        const handle = await open(tmpDest, 'w');
        await handle.close();
      } else {
        const endInclusive = dataOffset + Math.max(0, entry.compressedSize - 1);
        const readStream = createReadStream(this.filePath, {
          start: dataOffset,
          end: endInclusive,
          highWaterMark: STREAM_CHUNK_SIZE,
        });
        const writeStream = createWriteStream(tmpDest, { highWaterMark: STREAM_CHUNK_SIZE });
        const source: NodeJS.ReadableStream =
          entry.method === METHOD_DEFLATE ? readStream.pipe(createInflateRaw()) : readStream;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const fail = (err: unknown) => {
            if (settled) return;
            settled = true;
            readStream.destroy();
            writeStream.destroy();
            reject(err);
          };

          readStream.on('error', fail);
          source.on('error', fail);
          writeStream.on('error', fail);

          source.on('data', (rawChunk: Buffer | string) => {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            crc = crc32Update(chunk, crc);
            written += chunk.length;
            if (!writeStream.write(chunk)) {
              source.pause();
              writeStream.once('drain', () => source.resume());
            }
            onProgress?.(chunk.length);
          });

          source.on('end', () => {
            writeStream.end(() => {
              if (!settled) {
                settled = true;
                resolve();
              }
            });
          });
        });
      }

      if (written !== entry.uncompressedSize) {
        throw new Error(`解压后文件大小不匹配: "${entry.name}"`);
      }
      if ((crc >>> 0) !== (entry.crc32 >>> 0)) {
        throw new Error(`解压校验失败（文件可能损坏）: "${entry.name}"`);
      }

      await renameWithRetry(tmpDest, resolvedDest);
      return { bytes: written, filePath: resolvedDest };
    } catch (err) {
      await unlink(tmpDest).catch(() => {});
      throw err;
    }
  }

  async extractEntryIntoDir(
    rawName: string,
    destDir: string,
    onProgress?: (bytesWrittenDelta: number) => void,
  ): Promise<{ bytes: number; filePath: string }> {
    const targetPath = resolveInsideDir(destDir, rawName);
    return this.extractEntryToFile(rawName, targetPath, onProgress);
  }

  async close(): Promise<void> {
    if (this.fd) {
      await this.fd.close().catch(() => {});
      this.fd = null;
    }
  }
}

export async function openZipArchive(filePath: string): Promise<ZipArchiveReader> {
  return ZipArchiveReader.open(filePath);
}
