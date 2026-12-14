import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getPlatformAdapter } from '../platform/index';

const FONT_EXTENSIONS = new Set(['.ttf', '.otf', '.ttc']);
const SYSTEM_SCAN_EXTENSIONS = new Set(['.ttf', '.otf', '.ttc', '.woff2']);
const MAX_FONT_BYTES = 128 * 1024 * 1024;
const MAX_FACES = 512;
const MAX_TABLES = 256;
const IMPORTED_MANIFEST_NAME = '.imported-fonts.json';

export interface ImportedFontRecord {
  id: string;
  family: string;
  fullName: string;
  postscriptName: string;
  sourceFilename: string;
  storedFilename: string;
  format: 'truetype' | 'opentype';
  weight: number;
  weightRange?: readonly [number, number];
  style: 'normal' | 'italic';
  faceIndex: number;
  sha256: string;
  aliases: string[];
  importedAt: string;
}

export interface ParsedFontFaceMetadata {
  family: string;
  subfamily: string;
  fullName: string;
  postscriptName: string;
  weight: number;
  style: 'normal' | 'italic';
  faceIndex: number;
  aliases: string[];
  weightRange?: readonly [number, number];
}

export interface ImportFontError {
  path: string;
  error: string;
}

export interface ImportFontFilesResult {
  imported: ImportedFontRecord[];
  skippedDuplicates: number;
  errors: ImportFontError[];
  fonts: ImportedFontRecord[];
}

export interface SystemFontScanEntry {
  family: string;
  fullName: string;
  postscriptName: string;
  path: string;
  format: 'truetype' | 'opentype' | 'woff2' | 'collection';
  weight: number;
  style: 'normal' | 'italic';
  faceIndex: number;
  aliases: string[];
}

export interface ImportedFontStoreOptions {
  dataDir?: string;
  fontsDir?: string;
  systemDirs?: string[];
}

interface SfntTable {
  tag: string;
  offset: number;
  length: number;
}

function assertRange(bytes: Uint8Array, offset: number, length: number): void {
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset > bytes.length ||
    length > bytes.length - offset
  ) {
    throw new Error('字体文件损坏：数据超出文件范围');
  }
}

function bytesView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readU16(bytes: Uint8Array, offset: number): number {
  assertRange(bytes, offset, 2);
  return bytesView(bytes).getUint16(offset);
}

function readU32(bytes: Uint8Array, offset: number): number {
  assertRange(bytes, offset, 4);
  return bytesView(bytes).getUint32(offset);
}

function readTagAt(bytes: Uint8Array, offset: number): string {
  assertRange(bytes, offset, 4);
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

function faceOffsets(bytes: Uint8Array): number[] {
  if (bytes.length < 12 || bytes.length > MAX_FONT_BYTES) {
    throw new Error('字体文件大小无效（支持最大 128 MB）');
  }
  if (readTagAt(bytes, 0) !== 'ttcf') return [0];
  const count = readU32(bytes, 8);
  if (!count || count > MAX_FACES) {
    throw new Error('字体合集中的字面数量无效');
  }
  assertRange(bytes, 12, count * 4);
  return Array.from({ length: count }, (_, i) => readU32(bytes, 12 + i * 4));
}

function tablesAt(bytes: Uint8Array, offset: number): SfntTable[] {
  const signature = readU32(bytes, offset);
  const tag = readTagAt(bytes, offset);
  if (signature !== 0x00010000 && tag !== 'OTTO' && tag !== 'true') {
    throw new Error('不支持的字体格式，请选择 TTF、OTF 或 TTC 文件');
  }
  const count = readU16(bytes, offset + 4);
  if (!count || count > MAX_TABLES) {
    throw new Error('字体数据表数量无效');
  }
  assertRange(bytes, offset + 12, count * 16);
  const tables: SfntTable[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i += 1) {
    const at = offset + 12 + i * 16;
    const tableTag = readTagAt(bytes, at);
    if (seen.has(tableTag)) {
      throw new Error('字体文件包含重复的数据表');
    }
    const table: SfntTable = {
      tag: tableTag,
      offset: readU32(bytes, at + 8),
      length: readU32(bytes, at + 12),
    };
    assertRange(bytes, table.offset, table.length);
    seen.add(tableTag);
    tables.push(table);
  }
  if (!seen.has('name') || !seen.has('head') || !seen.has('cmap')) {
    throw new Error('字体文件缺少必要的名称或轮廓表');
  }
  return tables;
}

function decodeNameBytes(bytes: Uint8Array, platform: number): string {
  let text = '';
  if (platform === 0 || platform === 3) {
    if (bytes.length % 2 !== 0) return '';
    for (let i = 0; i < bytes.length; i += 2) {
      text += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
  } else if (platform === 1) {
    try {
      text = new TextDecoder('macintosh').decode(bytes);
    } catch {
      text = new TextDecoder('latin1').decode(bytes);
    }
  }
  return text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 512);
}

function parseFontNames(
  bytes: Uint8Array,
  table: SfntTable,
): { primary: Map<number, string>; allById: Map<number, string[]> } {
  if (table.length < 6) {
    throw new Error('字体名称表无效');
  }
  const count = readU16(bytes, table.offset + 2);
  const storage = table.offset + readU16(bytes, table.offset + 4);
  if (count > 4096 || 6 + count * 12 > table.length) {
    throw new Error('字体名称表无效');
  }

  const names = new Map<number, { value: string; rank: number }>();
  const allById = new Map<number, string[]>();

  for (let i = 0; i < count; i += 1) {
    const at = table.offset + 6 + i * 12;
    const platform = readU16(bytes, at);
    const language = readU16(bytes, at + 4);
    const id = readU16(bytes, at + 6);
    if (id !== 1 && id !== 2 && id !== 4 && id !== 6 && id !== 16 && id !== 17) continue;

    const length = readU16(bytes, at + 8);
    const start = storage + readU16(bytes, at + 10);
    if (start < table.offset || length > 16384 || start + length > table.offset + table.length) {
      continue;
    }

    const value = decodeNameBytes(bytes.subarray(start, start + length), platform);
    if (!value) continue;

    const list = allById.get(id);
    if (!list) allById.set(id, [value]);
    else if (!list.includes(value)) list.push(value);

    const rank =
      language === 0x0804
        ? 100
        : language === 0x0404
          ? 90
          : language === 0x0409
            ? 80
            : platform === 0
              ? 60
              : platform === 3
                ? 50
                : 10;
    if (rank > (names.get(id)?.rank ?? -1)) {
      names.set(id, { value, rank });
    }
  }

  const primary = new Map<number, string>();
  for (const [id, entry] of names) {
    primary.set(id, entry.value);
  }
  return { primary, allById };
}

function metadataAt(bytes: Uint8Array, offset: number, faceIndex: number): ParsedFontFaceMetadata {
  const tables = tablesAt(bytes, offset);
  const find = (tag: string) => tables.find((t) => t.tag === tag);
  const { primary: names, allById } = parseFontNames(bytes, find('name')!);

  const family = names.get(16) ?? names.get(1);
  if (!family) {
    throw new Error('无法读取字体名称');
  }
  const subfamily = names.get(17) ?? names.get(2) ?? '';
  const fullName = names.get(4) ?? `${family} ${subfamily}`.trim();
  const postscriptName = names.get(6) ?? family;

  const aliasSet = new Set<string>();
  for (const id of [1, 4, 6, 16]) {
    for (const value of allById.get(id) ?? []) {
      if (value !== family && value !== fullName && value !== postscriptName) {
        aliasSet.add(value);
      }
    }
  }

  const os2 = find('OS/2');
  const head = find('head');
  const weight =
    os2 && os2.length >= 6 ? Math.max(1, Math.min(1000, readU16(bytes, os2.offset + 4))) : 400;
  const italic =
    os2 && os2.length >= 64
      ? (readU16(bytes, os2.offset + 62) & 1) !== 0
      : Boolean(head && head.length >= 46 && (readU16(bytes, head.offset + 44) & 2) !== 0);

  let weightRange: readonly [number, number] | undefined;
  const fvar = find('fvar');
  if (fvar && fvar.length >= 16) {
    const axesStart = fvar.offset + readU16(bytes, fvar.offset + 4);
    const axesCount = readU16(bytes, fvar.offset + 8);
    const axisSize = readU16(bytes, fvar.offset + 10);
    if (
      axesCount <= 64 &&
      axisSize >= 20 &&
      axesStart + axesCount * axisSize <= fvar.offset + fvar.length
    ) {
      const view = bytesView(bytes);
      for (let i = 0; i < axesCount; i += 1) {
        const at = axesStart + i * axisSize;
        if (readTagAt(bytes, at) !== 'wght') continue;
        const min = view.getInt32(at + 4) / 65536;
        const max = view.getInt32(at + 12) / 65536;
        if (min >= 1 && max <= 1000 && min <= max) {
          weightRange = [min, max];
        }
      }
    }
  }

  return {
    family,
    subfamily,
    fullName,
    postscriptName,
    weight,
    style: italic ? 'italic' : 'normal',
    faceIndex,
    aliases: [...aliasSet],
    ...(weightRange ? { weightRange } : {}),
  };
}

export function readFontFaces(bytes: Uint8Array): ParsedFontFaceMetadata[] {
  return faceOffsets(bytes).map((offset, index) => metadataAt(bytes, offset, index));
}

function sfntChecksum(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const word =
      (((bytes[i] ?? 0) << 24) |
        ((bytes[i + 1] ?? 0) << 16) |
        ((bytes[i + 2] ?? 0) << 8) |
        (bytes[i + 3] ?? 0)) >>>
      0;
    sum = (sum + word) >>> 0;
  }
  return sum;
}

/**
 * Extract one face from a `.ttc` TrueType Collection (or copy standalone `.ttf`/`.otf`),
 * rebasing table directory offsets and recomputing SFNT + head checksums.
 */
export function standaloneFontFace(
  bytes: Uint8Array,
  faceIndex: number,
): { bytes: Uint8Array; extension: '.ttf' | '.otf'; metadata: ParsedFontFaceMetadata } {
  const offsets = faceOffsets(bytes);
  const offset = offsets[faceIndex];
  if (!Number.isInteger(faceIndex) || offset === undefined) {
    throw new Error('请选择有效的字体集合成员');
  }
  const metadata = metadataAt(bytes, offset, faceIndex);
  const extension: '.ttf' | '.otf' = readTagAt(bytes, offset) === 'OTTO' ? '.otf' : '.ttf';
  if (readTagAt(bytes, 0) !== 'ttcf') {
    return { bytes: bytes.slice(), extension, metadata };
  }

  const tables = tablesAt(bytes, offset)
    .filter((t) => t.tag !== 'DSIG')
    .sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  const padded = (len: number) => Math.ceil(len / 4) * 4;
  const totalLen =
    12 + tables.length * 16 + tables.reduce((acc, table) => acc + padded(table.length), 0);
  if (totalLen > MAX_FONT_BYTES) {
    throw new Error('拆分后的字体文件超过大小上限');
  }

  const out = new Uint8Array(totalLen);
  const outView = bytesView(out);
  out.set(bytes.subarray(offset, offset + 4), 0);
  outView.setUint16(4, tables.length);
  const maxPow2 = 2 ** Math.floor(Math.log2(tables.length));
  outView.setUint16(6, maxPow2 * 16);
  outView.setUint16(8, Math.log2(maxPow2));
  outView.setUint16(10, tables.length * 16 - maxPow2 * 16);

  let cursor = 12 + tables.length * 16;
  let headOffset = -1;

  for (let idx = 0; idx < tables.length; idx += 1) {
    const table = tables[idx]!;
    const dirAt = 12 + idx * 16;
    for (let c = 0; c < 4; c += 1) {
      out[dirAt + c] = table.tag.charCodeAt(c);
    }
    out.set(bytes.subarray(table.offset, table.offset + table.length), cursor);
    if (table.tag === 'head') {
      if (table.length < 12) {
        throw new Error('字体头表无效');
      }
      headOffset = cursor;
      outView.setUint32(cursor + 8, 0);
    }
    outView.setUint32(dirAt + 4, sfntChecksum(out.subarray(cursor, cursor + table.length)));
    outView.setUint32(dirAt + 8, cursor);
    outView.setUint32(dirAt + 12, table.length);
    cursor += padded(table.length);
  }

  if (headOffset < 0) {
    throw new Error('字体缺少头表');
  }
  outView.setUint32(headOffset + 8, (0xb1b0afba - sfntChecksum(out)) >>> 0);
  return { bytes: out, extension, metadata };
}

function isValidRecord(value: unknown): value is ImportedFontRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<ImportedFontRecord>;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.family === 'string' &&
    r.family.length > 0 &&
    typeof r.fullName === 'string' &&
    typeof r.postscriptName === 'string' &&
    typeof r.sourceFilename === 'string' &&
    typeof r.storedFilename === 'string' &&
    r.storedFilename.length > 0 &&
    (r.format === 'truetype' || r.format === 'opentype') &&
    typeof r.weight === 'number' &&
    Number.isFinite(r.weight) &&
    (r.style === 'normal' || r.style === 'italic') &&
    typeof r.faceIndex === 'number' &&
    Number.isInteger(r.faceIndex) &&
    typeof r.sha256 === 'string' &&
    r.sha256.length > 0 &&
    Array.isArray(r.aliases) &&
    typeof r.importedAt === 'string'
  );
}

async function collectFontFiles(dir: string, maxDepth: number): Promise<string[]> {
  if (maxDepth < 0 || !existsSync(dir)) return [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SYSTEM_SCAN_EXTENSIONS.has(ext)) {
        results.push(full);
      }
    } else if (entry.isDirectory() && maxDepth > 0) {
      results.push(...(await collectFontFiles(full, maxDepth - 1)));
    }
  }
  return results;
}

export class ImportedFontStore {
  readonly fontsDir: string;
  readonly manifestPath: string;
  private readonly customSystemDirs?: string[];
  private manifestQueue: Promise<unknown> = Promise.resolve();
  private systemFontsCache: Promise<SystemFontScanEntry[]> | null = null;

  constructor(options?: ImportedFontStoreOptions) {
    const baseDataDir = options?.dataDir ?? getPlatformAdapter().getDataDir();
    this.fontsDir = options?.fontsDir
      ? path.resolve(options.fontsDir)
      : path.join(path.resolve(baseDataDir), 'fonts');
    this.manifestPath = path.join(this.fontsDir, IMPORTED_MANIFEST_NAME);
    this.customSystemDirs = options?.systemDirs;
  }

  private runTask<T>(task: () => Promise<T>): Promise<T> {
    const next = this.manifestQueue.then(task, task);
    this.manifestQueue = next.catch(() => undefined);
    return next;
  }

  private resolveSafeStoredPath(storedFilename: string): string | null {
    const baseName = path.basename(storedFilename);
    if (!baseName || baseName === '.' || baseName === '..') return null;
    const resolved = path.resolve(this.fontsDir, baseName);
    const dirWithSep = this.fontsDir.endsWith(path.sep)
      ? this.fontsDir
      : `${this.fontsDir}${path.sep}`;
    if (!resolved.startsWith(dirWithSep)) return null;
    return resolved;
  }

  private async readManifestUnlocked(): Promise<ImportedFontRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.manifestPath, 'utf8');
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { fonts?: unknown }).fonts)
        ? (parsed as { fonts: unknown[] }).fonts
        : [];
    const seen = new Set<string>();
    const valid: ImportedFontRecord[] = [];
    for (const item of rawList) {
      if (!isValidRecord(item)) continue;
      if (seen.has(item.id)) continue;
      const diskPath = this.resolveSafeStoredPath(item.storedFilename);
      if (!diskPath || !existsSync(diskPath)) continue;
      seen.add(item.id);
      valid.push({
        ...item,
        storedFilename: path.basename(item.storedFilename),
        aliases: item.aliases.filter((a): a is string => typeof a === 'string'),
      });
    }
    return valid;
  }

  private async writeManifestUnlocked(fonts: readonly ImportedFontRecord[]): Promise<void> {
    await mkdir(this.fontsDir, { recursive: true });
    const tempPath = path.join(this.fontsDir, `${IMPORTED_MANIFEST_NAME}.tmp-${randomUUID()}`);
    const payload = `${JSON.stringify({ version: 1, fonts }, null, 2)}\n`;
    await writeFile(tempPath, payload, 'utf8');
    await rename(tempPath, this.manifestPath);
  }

  private async writeFontBinary(storedFilename: string, bytes: Uint8Array, sha256: string): Promise<void> {
    await mkdir(this.fontsDir, { recursive: true });
    const targetPath = this.resolveSafeStoredPath(storedFilename);
    if (!targetPath) {
      throw new Error('无效的字体存储文件名');
    }
    let handle;
    let created = false;
    let written = false;
    try {
      handle = await open(targetPath, 'wx');
      created = true;
      await handle.writeFile(bytes);
      await handle.sync();
      written = true;
    } catch (err) {
      if (!(err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST')) {
        throw err;
      }
      const existingBytes = await readFile(targetPath);
      const existingHash = createHash('sha256').update(existingBytes).digest('hex');
      if (existingHash !== sha256) {
        throw new Error('已存在的字体文件校验不一致');
      }
    } finally {
      await handle?.close();
      if (created && !written) {
        await unlink(targetPath).catch(() => undefined);
      }
    }
  }

  async listFonts(): Promise<ImportedFontRecord[]> {
    return this.runTask(() => this.readManifestUnlocked());
  }

  async getFont(id: string): Promise<ImportedFontRecord | null> {
    if (!id) return null;
    const fonts = await this.listFonts();
    return fonts.find((f) => f.id === id || f.sha256 === id) ?? null;
  }

  async getFontFilePath(id: string): Promise<string | null> {
    const record = await this.getFont(id);
    if (!record) return null;
    const diskPath = this.resolveSafeStoredPath(record.storedFilename);
    if (!diskPath) return null;
    try {
      const info = await stat(diskPath);
      return info.isFile() ? diskPath : null;
    } catch {
      return null;
    }
  }

  async resolveFontAsset(
    id: string,
  ): Promise<{ filePath: string; mimeType: string; record: ImportedFontRecord } | null> {
    const record = await this.getFont(id);
    if (!record) return null;
    const diskPath = this.resolveSafeStoredPath(record.storedFilename);
    if (!diskPath) return null;
    try {
      const info = await stat(diskPath);
      if (!info.isFile()) return null;
    } catch {
      return null;
    }
    const mimeType = record.format === 'opentype' ? 'font/otf' : 'font/ttf';
    return { filePath: diskPath, mimeType, record };
  }

  async importFontFiles(paths: readonly string[]): Promise<ImportFontFilesResult> {
    return this.runTask(async () => {
      await mkdir(this.fontsDir, { recursive: true });
      const existing = await this.readManifestUnlocked();
      const existingBySha = new Map<string, ImportedFontRecord>();
      for (const rec of existing) {
        existingBySha.set(rec.sha256, rec);
      }

      const imported: ImportedFontRecord[] = [];
      let skippedDuplicates = 0;
      const errors: ImportFontError[] = [];

      for (const rawPath of paths) {
        const filePath = typeof rawPath === 'string' ? rawPath.trim() : '';
        if (!filePath) continue;
        try {
          const ext = path.extname(filePath).toLowerCase();
          if (!FONT_EXTENSIONS.has(ext)) {
            throw new Error('仅支持导入 TTF、OTF 或 TTC 字体文件');
          }
          const info = await stat(filePath);
          if (!info.isFile() || info.size <= 0 || info.size > MAX_FONT_BYTES) {
            throw new Error('字体文件无效或超过 128 MB 限制');
          }
          const rawBytes = await readFile(filePath);
          const faces = readFontFaces(rawBytes);
          const sourceFilename = path.basename(filePath);

          for (const faceMeta of faces) {
            const extracted = standaloneFontFace(rawBytes, faceMeta.faceIndex);
            const sha256 = createHash('sha256').update(extracted.bytes).digest('hex');
            if (existingBySha.has(sha256)) {
              skippedDuplicates += 1;
              continue;
            }
            const storedFilename = `font-${sha256}${extracted.extension}`;
            await this.writeFontBinary(storedFilename, extracted.bytes, sha256);

            const record: ImportedFontRecord = {
              id: `font_${sha256}`,
              family: extracted.metadata.family,
              fullName: extracted.metadata.fullName,
              postscriptName: extracted.metadata.postscriptName,
              sourceFilename,
              storedFilename,
              format: extracted.extension === '.otf' ? 'opentype' : 'truetype',
              weight: extracted.metadata.weight,
              ...(extracted.metadata.weightRange ? { weightRange: extracted.metadata.weightRange } : {}),
              style: extracted.metadata.style,
              faceIndex: extracted.metadata.faceIndex,
              sha256,
              aliases: extracted.metadata.aliases,
              importedAt: new Date().toISOString(),
            };
            existingBySha.set(sha256, record);
            imported.push(record);
          }
        } catch (err) {
          errors.push({
            path: filePath,
            error: err instanceof Error ? err.message : '读取字体文件失败',
          });
        }
      }

      const nextFonts = [...imported, ...existing];
      if (imported.length > 0 || !existsSync(this.manifestPath)) {
        await this.writeManifestUnlocked(nextFonts);
      }

      return {
        imported,
        skippedDuplicates,
        errors,
        fonts: nextFonts,
      };
    });
  }

  async removeFont(id: string): Promise<{ ok: boolean; removed: ImportedFontRecord | null }> {
    return this.runTask(async () => {
      const existing = await this.readManifestUnlocked();
      const target = existing.find((item) => item.id === id || item.sha256 === id);
      if (!target) {
        return { ok: false, removed: null };
      }
      const remaining = existing.filter((item) => item.id !== target.id);
      await this.writeManifestUnlocked(remaining);

      const stillReferenced = remaining.some(
        (item) => item.storedFilename === target.storedFilename,
      );
      if (!stillReferenced) {
        const diskPath = this.resolveSafeStoredPath(target.storedFilename);
        if (diskPath) {
          await unlink(diskPath).catch(() => undefined);
        }
      }

      return { ok: true, removed: target };
    });
  }

  async listSystemFonts(refresh = false): Promise<SystemFontScanEntry[]> {
    if (refresh) {
      this.systemFontsCache = null;
    }
    if (this.systemFontsCache) {
      return this.systemFontsCache;
    }

    const scanPromise = (async () => {
      const candidateDirs = this.customSystemDirs
        ? [...this.customSystemDirs]
        : getPlatformAdapter()
            .getFontSearchDirs()
            .filter((dir) => {
              const normalized = path.resolve(dir).toLowerCase();
              const bundledAssets = path.resolve(process.cwd(), 'assets', 'fonts').toLowerCase();
              const bundledPublic = path.resolve(process.cwd(), 'public', 'fonts').toLowerCase();
              return normalized !== bundledAssets && normalized !== bundledPublic;
            });

      const fileSet = new Set<string>();
      for (const dir of candidateDirs) {
        for (const f of await collectFontFiles(dir, 2)) {
          fileSet.add(f);
        }
      }

      const results: SystemFontScanEntry[] = [];
      const seenKey = new Set<string>();

      for (const filePath of fileSet) {
        const ext = path.extname(filePath).toLowerCase();
        const fallbackName = path.basename(filePath, ext);
        if (ext === '.woff2') {
          const dedupKey = `${fallbackName}\u0000woff2\u0000400\u0000normal`;
          if (seenKey.has(dedupKey)) continue;
          seenKey.add(dedupKey);
          results.push({
            family: fallbackName,
            fullName: fallbackName,
            postscriptName: fallbackName,
            path: filePath,
            format: 'woff2',
            weight: 400,
            style: 'normal',
            faceIndex: 0,
            aliases: [],
          });
          continue;
        }

        try {
          const info = await stat(filePath);
          if (!info.isFile() || info.size <= 0 || info.size > MAX_FONT_BYTES) continue;
          const bytes = await readFile(filePath);
          const faces = readFontFaces(bytes);
          const format: SystemFontScanEntry['format'] =
            ext === '.ttc' ? 'collection' : ext === '.otf' ? 'opentype' : 'truetype';
          for (const face of faces) {
            const dedupKey = `${face.postscriptName}\0${face.fullName}\0${face.weight}\0${face.style}`;
            if (seenKey.has(dedupKey)) continue;
            seenKey.add(dedupKey);
            results.push({
              family: face.family,
              fullName: face.fullName,
              postscriptName: face.postscriptName,
              path: filePath,
              format,
              weight: face.weight,
              style: face.style,
              faceIndex: face.faceIndex,
              aliases: face.aliases,
            });
          }
        } catch {
          // Skip unreadable or non-SFNT system font files silently
        }
      }

      results.sort(
        (a, b) =>
          a.family.localeCompare(b.family, 'zh-CN') ||
          a.weight - b.weight ||
          a.style.localeCompare(b.style),
      );
      return results;
    })().catch((err) => {
      this.systemFontsCache = null;
      throw err;
    });

    this.systemFontsCache = scanPromise;
    return scanPromise;
  }
}

let sharedStore: ImportedFontStore | null = null;

export function getSharedImportedFontStore(options?: ImportedFontStoreOptions): ImportedFontStore {
  if (!sharedStore || options) {
    sharedStore = new ImportedFontStore(options);
  }
  return sharedStore;
}
