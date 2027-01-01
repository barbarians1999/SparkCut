import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import {
  atomicWriteFile,
  ensureProjectDirs,
  getProjectDir,
  getProjectMediaDir,
  getProjectVersionsDir,
  listProjects,
  listVersionSnapshots,
  readProject,
  saveProject,
} from '../core/projectStore';
import { parseProjectDoc } from '../core/schema';
import { CURRENT_SCHEMA_VERSION, type MediaAsset, type ProjectDoc, type TimelineDoc } from '../core/types';
import { sanitizeId } from '../core/paths';
import { collectReferencedAssetIds } from '../server/session/mediaPoolHandlers';
import { getSharedImportedFontStore, type ImportedFontRecord } from '../server/ImportedFontStore';
import { openZipArchive, ZipArchiveWriter } from './zipArchive';

export const PROJECT_PACKAGE_EXT = 'sparkcut';
export const PROJECT_PACKAGE_FORMAT = 'sparkcut-project-package';
export const PROJECT_PACKAGE_VERSION = 1;
const PACKAGE_TOKEN_PREFIX = 'package://';
const DISK_SPACE_SAFETY_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_APP_VERSION = '0.3.7';
const MAX_JSON_ENTRY_BYTES = 128 * 1024 * 1024;

export type ProjectPackageScope = 'all' | 'used';

export interface ProjectPackageProgressEvent {
  readonly phase: 'scanning' | 'packing' | 'extracting' | 'finalizing';
  readonly current: number;
  readonly total: number;
  readonly bytesDone: number;
  readonly bytesTotal: number;
  readonly currentFile?: string;
  readonly progress: number;
}

export interface ProjectPackageMediaEntry {
  readonly token: string;
  readonly archivePath: string;
  readonly bucket: 'media' | 'denoised' | 'masks';
  readonly filename: string;
  readonly bytes: number;
  readonly originalName: string;
}

export interface ProjectPackageFontEntry {
  readonly oldFontAssetId: string;
  readonly archivePath: string;
  readonly storedFilename: string;
  readonly sourceFilename: string;
  readonly family: string;
  readonly postscriptName: string;
  readonly sha256: string;
  readonly faceIndex: number;
  readonly bytes: number;
}

export interface ProjectPackageMissingFile {
  readonly label: string;
  readonly sourcePath: string;
  readonly kind: 'media' | 'denoised' | 'mask' | 'font' | 'prop';
}

export interface ProjectPackageManifest {
  readonly format: typeof PROJECT_PACKAGE_FORMAT;
  readonly version: typeof PROJECT_PACKAGE_VERSION;
  readonly appVersion: string;
  readonly schemaVersion: string;
  readonly exportedAt: string;
  readonly sourceProjectId: string;
  readonly projectName: string;
  readonly scope: ProjectPackageScope;
  readonly includesVersions: boolean;
  readonly mediaEntries: ProjectPackageMediaEntry[];
  readonly fontEntries: ProjectPackageFontEntry[];
  readonly versionFiles: string[];
  readonly missingFiles: ProjectPackageMissingFile[];
  readonly stats: {
    readonly timelineCount: number;
    readonly mediaFileCount: number;
    readonly fontFileCount: number;
    readonly versionCount: number;
    readonly totalContentBytes: number;
  };
}

export interface ProjectPackageEstimate {
  readonly scope: ProjectPackageScope;
  readonly includeVersions: boolean;
  readonly mediaFileCount: number;
  readonly fontFileCount: number;
  readonly versionCount: number;
  readonly estimatedBytes: number;
  readonly missingFiles: ProjectPackageMissingFile[];
  readonly totalTimelineCount: number;
}

export interface ExportProjectPackageOptions {
  readonly projectId: string;
  readonly projectDoc?: ProjectDoc;
  readonly outputPath: string;
  readonly dataDir?: string;
  readonly scope?: ProjectPackageScope;
  readonly includeVersions?: boolean;
  readonly appVersion?: string;
  readonly onProgress?: (ev: ProjectPackageProgressEvent) => void;
}

export interface ExportProjectPackageResult {
  readonly outputPath: string;
  readonly bytes: number;
  readonly projectId: string;
  readonly projectName: string;
  readonly scope: ProjectPackageScope;
  readonly includeVersions: boolean;
  readonly mediaFileCount: number;
  readonly fontFileCount: number;
  readonly versionCount: number;
  readonly missingFiles: ProjectPackageMissingFile[];
  readonly durationMs: number;
}

export interface ImportProjectPackageOptions {
  readonly packagePath: string;
  readonly dataDir?: string;
  readonly name?: string;
  readonly onProgress?: (ev: ProjectPackageProgressEvent) => void;
}

export interface ImportProjectPackageResult {
  readonly projectId: string;
  readonly projectName: string;
  readonly projectDir: string;
  readonly timelineCount: number;
  readonly mediaFileCount: number;
  readonly importedFontCount: number;
  readonly restoredVersionCount: number;
  readonly warnings: string[];
  readonly doc: ProjectDoc;
}

interface PlannedMediaFile {
  readonly token: string;
  readonly archivePath: string;
  readonly bucket: 'media' | 'denoised' | 'masks';
  readonly filename: string;
  readonly sourcePath: string;
  readonly bytes: number;
  readonly originalName: string;
}

interface PlannedFontFile {
  readonly oldFontAssetId: string;
  readonly archivePath: string;
  readonly sourcePath: string;
  readonly storedFilename: string;
  readonly sourceFilename: string;
  readonly family: string;
  readonly postscriptName: string;
  readonly sha256: string;
  readonly faceIndex: number;
  readonly bytes: number;
  readonly writeBinary: boolean;
}

interface PlannedVersionSnapshot {
  readonly versionId: string;
  readonly archivePath: string;
  readonly filePath: string;
  readonly bytes: number;
}

interface VersionEnvelopeLike {
  versionId: string;
  label: string;
  createdAt: string;
  revision: number;
  doc: ProjectDoc;
}

interface PackageScanPlan {
  readonly doc: ProjectDoc;
  readonly portableDoc: ProjectDoc;
  readonly scope: ProjectPackageScope;
  readonly includeVersions: boolean;
  readonly mediaFiles: PlannedMediaFile[];
  readonly fontFiles: PlannedFontFile[];
  readonly versionSnapshots: PlannedVersionSnapshot[];
  readonly pathToToken: Map<string, string>;
  readonly missingFiles: ProjectPackageMissingFile[];
  readonly totalContentBytes: number;
  readonly totalTimelineCount: number;
}

function isLocalFilePath(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:data|https?|blob|library|package|file):/i.test(trimmed)) {
    return false;
  }
  return true;
}

function normalizePathKey(rawPath: string): string {
  const resolved = path.resolve(rawPath.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sanitizeArchiveFilename(rawName: string): string {
  const base = path.basename(rawName.trim() || 'file');
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `file-${randomUUID().slice(0, 6)}`;
  }
  return cleaned;
}

function allocateUniqueName(rawFilename: string, usedNames: Set<string>): string {
  const clean = sanitizeArchiveFilename(rawFilename);
  const key = clean.toLowerCase();
  if (!usedNames.has(key)) {
    usedNames.add(key);
    return clean;
  }
  const ext = path.extname(clean);
  const stem = ext ? clean.slice(0, -ext.length) : clean;
  let counter = 2;
  while (counter < 100_000) {
    const candidate = `${stem}-${counter}${ext}`;
    const cKey = candidate.toLowerCase();
    if (!usedNames.has(cKey)) {
      usedNames.add(cKey);
      return candidate;
    }
    counter += 1;
  }
  const fallback = `${stem}-${randomUUID().slice(0, 8)}${ext}`;
  usedNames.add(fallback.toLowerCase());
  return fallback;
}

async function resolveExistingFile(
  candidates: ReadonlyArray<string | undefined>,
): Promise<{ path: string; size: number } | null> {
  for (const cand of candidates) {
    if (!isLocalFilePath(cand)) continue;
    const resolved = path.resolve(cand.trim());
    try {
      const st = await stat(resolved);
      if (st.isFile()) {
        return { path: resolved, size: st.size };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function collectReferencedAssetIdsForPackage(doc: ProjectDoc): Set<string> {
  const refs = collectReferencedAssetIds(doc);
  const pathToIds = new Map<string, string[]>();
  for (const asset of Object.values(doc.media)) {
    if (isLocalFilePath(asset.src)) {
      const key = normalizePathKey(asset.src);
      const list = pathToIds.get(key) ?? [];
      list.push(asset.id);
      pathToIds.set(key, list);
    }
    if (isLocalFilePath(asset.originalFilePath)) {
      const key = normalizePathKey(asset.originalFilePath);
      const list = pathToIds.get(key) ?? [];
      list.push(asset.id);
      pathToIds.set(key, list);
    }
  }
  for (const tl of Object.values(doc.timelines)) {
    for (const item of Object.values(tl.items)) {
      const propSrc = item.props?.src;
      if (isLocalFilePath(propSrc)) {
        const ids = pathToIds.get(normalizePathKey(propSrc));
        if (ids) {
          for (const id of ids) refs.add(id);
        }
      }
    }
  }
  return refs;
}

function collectFontAssetIds(doc: ProjectDoc): Set<string> {
  const fontIds = new Set<string>();
  const addId = (val: unknown) => {
    if (typeof val === 'string' && val.trim()) {
      fontIds.add(val.trim());
    }
  };
  for (const tl of Object.values(doc.timelines)) {
    addId(tl.captions?.styleOverride?.fontAssetId);
    if (tl.captions?.cueFonts) {
      for (const entry of Object.values(tl.captions.cueFonts)) {
        addId(entry?.fontAssetId);
      }
    }
    for (const track of Object.values(tl.tracks)) {
      addId(track?.captions?.styleOverride?.fontAssetId);
      if (track?.captions?.cueFonts) {
        for (const entry of Object.values(track.captions.cueFonts)) {
          addId(entry?.fontAssetId);
        }
      }
    }
    for (const item of Object.values(tl.items)) {
      addId(item.props?.fontAssetId);
    }
  }
  return fontIds;
}

function rewriteFontAssetIds(doc: ProjectDoc, fontIdMap: Map<string, string>): void {
  if (fontIdMap.size === 0) return;
  const remap = (val: unknown): string | undefined => {
    if (typeof val !== 'string' || !val.trim()) return undefined;
    return fontIdMap.get(val.trim());
  };
  for (const tl of Object.values(doc.timelines)) {
    if (tl.captions?.styleOverride?.fontAssetId) {
      const mapped = remap(tl.captions.styleOverride.fontAssetId);
      if (mapped) tl.captions.styleOverride.fontAssetId = mapped;
    }
    if (tl.captions?.cueFonts) {
      for (const entry of Object.values(tl.captions.cueFonts)) {
        const mapped = remap(entry?.fontAssetId);
        if (mapped) entry.fontAssetId = mapped;
      }
    }
    for (const track of Object.values(tl.tracks)) {
      if (track?.captions?.styleOverride?.fontAssetId) {
        const mapped = remap(track.captions.styleOverride.fontAssetId);
        if (mapped) track.captions.styleOverride.fontAssetId = mapped;
      }
      if (track?.captions?.cueFonts) {
        for (const entry of Object.values(track.captions.cueFonts)) {
          const mapped = remap(entry?.fontAssetId);
          if (mapped) entry.fontAssetId = mapped;
        }
      }
    }
    for (const item of Object.values(tl.items)) {
      if (item.props && typeof item.props.fontAssetId === 'string') {
        const mapped = remap(item.props.fontAssetId);
        if (mapped) item.props.fontAssetId = mapped;
      }
    }
  }
}

function applyPathMapToDoc(doc: ProjectDoc, pathToToken: Map<string, string>): void {
  const mapIfLocal = (raw: string | undefined): string | undefined => {
    if (!isLocalFilePath(raw)) return raw;
    return pathToToken.get(normalizePathKey(raw)) ?? raw;
  };

  for (const asset of Object.values(doc.media)) {
    const mutable = asset as MediaAsset & { originalFilePath?: string };
    const mappedSrc = mapIfLocal(mutable.src);
    const mappedOrig = mapIfLocal(mutable.originalFilePath);
    if (mappedSrc && mappedSrc.startsWith(PACKAGE_TOKEN_PREFIX)) {
      mutable.src = mappedSrc;
      mutable.originalFilePath = mappedSrc;
    } else if (mappedOrig && mappedOrig.startsWith(PACKAGE_TOKEN_PREFIX)) {
      mutable.src = mappedOrig;
      mutable.originalFilePath = mappedOrig;
    }
  }

  for (const tl of Object.values(doc.timelines)) {
    applyPathMapToTimeline(tl, doc, pathToToken);
  }
}

function applyPathMapToTimeline(
  tl: TimelineDoc,
  doc: ProjectDoc,
  pathToToken: Map<string, string>,
): void {
  const mapIfLocal = (raw: string | undefined): string | undefined => {
    if (!isLocalFilePath(raw)) return raw;
    return pathToToken.get(normalizePathKey(raw)) ?? raw;
  };

  for (const item of Object.values(tl.items)) {
    const mutableItem = item as typeof item & { originalFilePath?: string };
    if (mutableItem.sourceAssetId && doc.media[mutableItem.sourceAssetId]?.src?.startsWith(PACKAGE_TOKEN_PREFIX)) {
      const token = doc.media[mutableItem.sourceAssetId]!.src;
      mutableItem.src = token;
      if (mutableItem.originalFilePath !== undefined) {
        mutableItem.originalFilePath = token;
      }
    } else {
      const mappedSrc = mapIfLocal(mutableItem.src);
      if (mappedSrc && mappedSrc.startsWith(PACKAGE_TOKEN_PREFIX)) {
        mutableItem.src = mappedSrc;
      }
      const mappedOrig = mapIfLocal(mutableItem.originalFilePath);
      if (mappedOrig && mappedOrig.startsWith(PACKAGE_TOKEN_PREFIX)) {
        mutableItem.originalFilePath = mappedOrig;
      }
    }

    if (mutableItem.denoisedSrc) {
      const mappedDenoised = mapIfLocal(mutableItem.denoisedSrc);
      if (mappedDenoised) mutableItem.denoisedSrc = mappedDenoised;
    }

    if (mutableItem.mask) {
      if (
        mutableItem.mask.maskAssetId &&
        doc.media[mutableItem.mask.maskAssetId]?.src?.startsWith(PACKAGE_TOKEN_PREFIX)
      ) {
        mutableItem.mask.maskSrc = doc.media[mutableItem.mask.maskAssetId]!.src;
      } else if (mutableItem.mask.maskSrc && isLocalFilePath(mutableItem.mask.maskSrc)) {
        const mappedMask = mapIfLocal(mutableItem.mask.maskSrc);
        if (mappedMask) mutableItem.mask.maskSrc = mappedMask;
      }
    }

    if (mutableItem.props && typeof mutableItem.props.src === 'string' && isLocalFilePath(mutableItem.props.src)) {
      const mappedProp = mapIfLocal(mutableItem.props.src);
      if (mappedProp) {
        mutableItem.props = { ...mutableItem.props, src: mappedProp };
      }
    }
  }
}

function restoreTokensInDoc(doc: ProjectDoc, tokenToPath: Map<string, string>): void {
  const resolveToken = (raw: string | undefined): string | undefined => {
    if (typeof raw !== 'string') return raw;
    if (!raw.startsWith(PACKAGE_TOKEN_PREFIX)) return raw;
    return tokenToPath.get(raw) ?? raw;
  };

  for (const asset of Object.values(doc.media)) {
    const mutable = asset as MediaAsset & { originalFilePath?: string };
    const resolvedSrc = resolveToken(mutable.src);
    if (resolvedSrc !== undefined) mutable.src = resolvedSrc;
    const resolvedOrig = resolveToken(mutable.originalFilePath);
    if (resolvedOrig !== undefined) mutable.originalFilePath = resolvedOrig;
  }

  for (const tl of Object.values(doc.timelines)) {
    for (const item of Object.values(tl.items)) {
      const mutableItem = item as typeof item & { originalFilePath?: string };
      if (mutableItem.src !== undefined) {
        mutableItem.src = resolveToken(mutableItem.src);
      }
      if (mutableItem.originalFilePath !== undefined) {
        mutableItem.originalFilePath = resolveToken(mutableItem.originalFilePath);
      }
      if (mutableItem.denoisedSrc) {
        mutableItem.denoisedSrc = resolveToken(mutableItem.denoisedSrc) ?? null;
      }
      if (mutableItem.mask?.maskSrc) {
        mutableItem.mask.maskSrc = resolveToken(mutableItem.mask.maskSrc);
      }
      if (mutableItem.props && typeof mutableItem.props.src === 'string') {
        const resolvedProp = resolveToken(mutableItem.props.src);
        if (resolvedProp && resolvedProp !== mutableItem.props.src) {
          mutableItem.props = { ...mutableItem.props, src: resolvedProp };
        }
      }
    }
  }
}

async function checkFreeDiskSpace(targetPath: string, requiredBytes: number): Promise<void> {
  if (typeof statfs !== 'function' || requiredBytes <= 0) return;
  let probeDir = path.resolve(targetPath);
  while (!existsSync(probeDir)) {
    const parent = path.dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }
  try {
    const stats = await statfs(probeDir);
    const available = Number(stats.bavail) * Number(stats.bsize);
    const need = requiredBytes + DISK_SPACE_SAFETY_BYTES;
    if (Number.isFinite(available) && available > 0 && available < need) {
      const needGb = (need / (1024 * 1024 * 1024)).toFixed(2);
      const availGb = (available / (1024 * 1024 * 1024)).toFixed(2);
      throw new Error(
        `目标磁盘剩余空间不足（需要约 ${needGb} GB，当前可用 ${availGb} GB），请更换保存位置或清理空间后重试。`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('剩余空间不足')) {
      throw err;
    }
    // ignore statfs unsupported errors
  }
}

async function buildPackageScanPlan(opts: {
  projectId: string;
  projectDoc?: ProjectDoc;
  dataDir?: string;
  scope?: ProjectPackageScope;
  includeVersions?: boolean;
}): Promise<PackageScanPlan> {
  const scope: ProjectPackageScope = opts.scope === 'used' ? 'used' : 'all';
  const includeVersions = opts.includeVersions === true;
  const doc = opts.projectDoc ?? (await readProject(opts.projectId, opts.dataDir));
  const portableDoc = structuredClone(doc);

  const mediaFiles: PlannedMediaFile[] = [];
  const missingFiles: ProjectPackageMissingFile[] = [];
  const missingKeys = new Set<string>();
  const pathToToken = new Map<string, string>();
  const bucketUsedNames: Record<'media' | 'denoised' | 'masks', Set<string>> = {
    media: new Set<string>(),
    denoised: new Set<string>(),
    masks: new Set<string>(),
  };

  let totalContentBytes = 0;

  const recordMissing = (
    label: string,
    sourcePath: string,
    kind: ProjectPackageMissingFile['kind'],
  ) => {
    const key = `${kind}|${normalizePathKey(sourcePath)}`;
    if (missingKeys.has(key)) return;
    missingKeys.add(key);
    missingFiles.push({ label, sourcePath, kind });
  };

  const registerLocalFile = async (
    bucket: 'media' | 'denoised' | 'masks',
    candidates: ReadonlyArray<string | undefined>,
    preferredFilename: string,
    label: string,
    missingKind: ProjectPackageMissingFile['kind'],
  ): Promise<string | null> => {
    for (const cand of candidates) {
      if (!isLocalFilePath(cand)) continue;
      const existing = pathToToken.get(normalizePathKey(cand));
      if (existing) return existing;
    }

    const found = await resolveExistingFile(candidates);
    if (!found) {
      const firstLocal = candidates.find((c) => isLocalFilePath(c));
      if (firstLocal) {
        recordMissing(label, firstLocal, missingKind);
      }
      return null;
    }

    const key = normalizePathKey(found.path);
    const already = pathToToken.get(key);
    if (already) return already;

    const uniqueName = allocateUniqueName(
      preferredFilename || path.basename(found.path),
      bucketUsedNames[bucket],
    );
    const archivePath = `${bucket}/${uniqueName}`;
    const token = `${PACKAGE_TOKEN_PREFIX}${archivePath}`;
    pathToToken.set(key, token);
    for (const cand of candidates) {
      if (isLocalFilePath(cand)) {
        pathToToken.set(normalizePathKey(cand), token);
      }
    }
    mediaFiles.push({
      token,
      archivePath,
      bucket,
      filename: uniqueName,
      sourcePath: found.path,
      bytes: found.size,
      originalName: label || path.basename(found.path),
    });
    totalContentBytes += found.size;
    return token;
  };

  // 1. Project media pool
  const referencedIds = scope === 'used' ? collectReferencedAssetIdsForPackage(doc) : null;
  for (const [assetId, asset] of Object.entries(portableDoc.media)) {
    if (referencedIds && !referencedIds.has(assetId)) {
      delete portableDoc.media[assetId];
      continue;
    }
    const mutable = asset as MediaAsset & { originalFilePath?: string };
    const token = await registerLocalFile(
      'media',
      [mutable.src, mutable.originalFilePath],
      mutable.sourceFilename || mutable.name || path.basename(mutable.src || 'media'),
      mutable.name || mutable.sourceFilename || assetId,
      'media',
    );
    if (token) {
      mutable.src = token;
      mutable.originalFilePath = token;
    }
  }

  // 2. Timeline items (direct src, denoisedSrc, local maskSrc, props.src)
  for (const tl of Object.values(portableDoc.timelines)) {
    for (const item of Object.values(tl.items)) {
      const mutableItem = item as typeof item & { originalFilePath?: string };
      const linkedMedia =
        mutableItem.sourceAssetId ? portableDoc.media[mutableItem.sourceAssetId] : undefined;
      if (linkedMedia && linkedMedia.src.startsWith(PACKAGE_TOKEN_PREFIX)) {
        mutableItem.src = linkedMedia.src;
        if (mutableItem.originalFilePath !== undefined) {
          mutableItem.originalFilePath = linkedMedia.src;
        }
      } else if (isLocalFilePath(mutableItem.src) || isLocalFilePath(mutableItem.originalFilePath)) {
        const token = await registerLocalFile(
          'media',
          [mutableItem.src, mutableItem.originalFilePath],
          mutableItem.sourceFilename ||
            mutableItem.name ||
            path.basename(mutableItem.src || mutableItem.originalFilePath || 'clip'),
          mutableItem.name || mutableItem.id,
          'media',
        );
        if (token) {
          mutableItem.src = token;
          if (mutableItem.originalFilePath !== undefined) {
            mutableItem.originalFilePath = token;
          }
        }
      }

      if (isLocalFilePath(mutableItem.denoisedSrc)) {
        const token = await registerLocalFile(
          'denoised',
          [mutableItem.denoisedSrc],
          path.basename(mutableItem.denoisedSrc),
          `${mutableItem.name || mutableItem.id} (去噪音频)`,
          'denoised',
        );
        if (token) {
          mutableItem.denoisedSrc = token;
        }
      }

      if (mutableItem.mask) {
        const linkedMaskAsset = mutableItem.mask.maskAssetId
          ? portableDoc.media[mutableItem.mask.maskAssetId]
          : undefined;
        if (linkedMaskAsset && linkedMaskAsset.src.startsWith(PACKAGE_TOKEN_PREFIX)) {
          mutableItem.mask.maskSrc = linkedMaskAsset.src;
        } else if (isLocalFilePath(mutableItem.mask.maskSrc)) {
          const token = await registerLocalFile(
            'masks',
            [mutableItem.mask.maskSrc],
            path.basename(mutableItem.mask.maskSrc),
            `${mutableItem.name || mutableItem.id} (遮罩)`,
            'mask',
          );
          if (token) {
            mutableItem.mask.maskSrc = token;
          }
        }
      }

      if (mutableItem.props && isLocalFilePath(mutableItem.props.src)) {
        const propSrc = mutableItem.props.src;
        const token = await registerLocalFile(
          'media',
          [propSrc],
          path.basename(propSrc),
          `${mutableItem.name || mutableItem.id} (组件素材)`,
          'prop',
        );
        if (token) {
          mutableItem.props = { ...mutableItem.props, src: token };
        }
      }
    }
  }

  // 3. Custom imported fonts used in captions / text items
  const fontFiles: PlannedFontFile[] = [];
  const usedFontIds = collectFontAssetIds(portableDoc);
  if (usedFontIds.size > 0) {
    const fontStore = getSharedImportedFontStore({ dataDir: opts.dataDir });
    const writtenFontShaToArchivePath = new Map<string, string>();
    const usedFontArchiveNames = new Set<string>();
    for (const fontId of usedFontIds) {
      const rec = await fontStore.getFont(fontId);
      const diskPath = rec ? await fontStore.getFontFilePath(rec.id) : null;
      if (!rec || !diskPath) {
        recordMissing(`自定义字体 (${fontId})`, fontId, 'font');
        continue;
      }
      const st = await stat(diskPath).catch(() => null);
      if (!st || !st.isFile()) {
        recordMissing(rec.fullName || rec.family || fontId, diskPath, 'font');
        continue;
      }
      const existingArchivePath = writtenFontShaToArchivePath.get(rec.sha256);
      if (existingArchivePath) {
        fontFiles.push({
          oldFontAssetId: fontId,
          archivePath: existingArchivePath,
          sourcePath: diskPath,
          storedFilename: rec.storedFilename,
          sourceFilename: rec.sourceFilename,
          family: rec.family,
          postscriptName: rec.postscriptName,
          sha256: rec.sha256,
          faceIndex: rec.faceIndex,
          bytes: st.size,
          writeBinary: false,
        });
      } else {
        const uniqueFontName = allocateUniqueName(
          rec.storedFilename || rec.sourceFilename || `${rec.id}.ttf`,
          usedFontArchiveNames,
        );
        const archivePath = `fonts/${uniqueFontName}`;
        writtenFontShaToArchivePath.set(rec.sha256, archivePath);
        fontFiles.push({
          oldFontAssetId: fontId,
          archivePath,
          sourcePath: diskPath,
          storedFilename: uniqueFontName,
          sourceFilename: rec.sourceFilename,
          family: rec.family,
          postscriptName: rec.postscriptName,
          sha256: rec.sha256,
          faceIndex: rec.faceIndex,
          bytes: st.size,
          writeBinary: true,
        });
        totalContentBytes += st.size;
      }
    }
  }

  // 4. Optional named version snapshots
  const versionSnapshots: PlannedVersionSnapshot[] = [];
  if (includeVersions) {
    const list = await listVersionSnapshots(doc.id, opts.dataDir);
    for (const snap of list) {
      const st = await stat(snap.filePath).catch(() => null);
      if (!st || !st.isFile()) continue;
      const safeVid = sanitizeId(snap.versionId);
      versionSnapshots.push({
        versionId: safeVid,
        archivePath: `versions/${safeVid}.json`,
        filePath: snap.filePath,
        bytes: st.size,
      });
      totalContentBytes += st.size;
    }
  }

  return {
    doc,
    portableDoc,
    scope,
    includeVersions,
    mediaFiles,
    fontFiles,
    versionSnapshots,
    pathToToken,
    missingFiles,
    totalContentBytes,
    totalTimelineCount: Object.keys(doc.timelines).length,
  };
}

export async function estimateProjectPackage(opts: {
  projectId: string;
  projectDoc?: ProjectDoc;
  dataDir?: string;
  scope?: ProjectPackageScope;
  includeVersions?: boolean;
}): Promise<ProjectPackageEstimate> {
  const plan = await buildPackageScanPlan(opts);
  const uniqueFontBinaries = plan.fontFiles.filter((f) => f.writeBinary).length;
  // Add small overhead estimate for manifest, project JSON, and ZIP central directory
  const overhead = 64 * 1024 + (plan.mediaFiles.length + uniqueFontBinaries + plan.versionSnapshots.length) * 256;
  return {
    scope: plan.scope,
    includeVersions: plan.includeVersions,
    mediaFileCount: plan.mediaFiles.length,
    fontFileCount: uniqueFontBinaries,
    versionCount: plan.versionSnapshots.length,
    estimatedBytes: plan.totalContentBytes + overhead,
    missingFiles: plan.missingFiles,
    totalTimelineCount: plan.totalTimelineCount,
  };
}

export async function exportProjectPackage(
  opts: ExportProjectPackageOptions,
): Promise<ExportProjectPackageResult> {
  const t0 = Date.now();
  opts.onProgress?.({
    phase: 'scanning',
    current: 0,
    total: 0,
    bytesDone: 0,
    bytesTotal: 0,
    progress: 0,
  });

  const plan = await buildPackageScanPlan({
    projectId: opts.projectId,
    projectDoc: opts.projectDoc,
    dataDir: opts.dataDir,
    scope: opts.scope,
    includeVersions: opts.includeVersions,
  });

  let outputPath = path.resolve(opts.outputPath.trim());
  if (!outputPath.toLowerCase().endsWith(`.${PROJECT_PACKAGE_EXT}`)) {
    outputPath = `${outputPath}.${PROJECT_PACKAGE_EXT}`;
  }

  await checkFreeDiskSpace(outputPath, plan.totalContentBytes);

  const uniqueFontFiles = plan.fontFiles.filter((f) => f.writeBinary);
  const manifest: ProjectPackageManifest = {
    format: PROJECT_PACKAGE_FORMAT,
    version: PROJECT_PACKAGE_VERSION,
    appVersion: opts.appVersion?.trim() || DEFAULT_APP_VERSION,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    sourceProjectId: plan.doc.id,
    projectName: plan.doc.name,
    scope: plan.scope,
    includesVersions: plan.includeVersions,
    mediaEntries: plan.mediaFiles.map((f) => ({
      token: f.token,
      archivePath: f.archivePath,
      bucket: f.bucket,
      filename: f.filename,
      bytes: f.bytes,
      originalName: f.originalName,
    })),
    fontEntries: plan.fontFiles.map((f) => ({
      oldFontAssetId: f.oldFontAssetId,
      archivePath: f.archivePath,
      storedFilename: f.storedFilename,
      sourceFilename: f.sourceFilename,
      family: f.family,
      postscriptName: f.postscriptName,
      sha256: f.sha256,
      faceIndex: f.faceIndex,
      bytes: f.bytes,
    })),
    versionFiles: plan.versionSnapshots.map((v) => v.archivePath),
    missingFiles: plan.missingFiles,
    stats: {
      timelineCount: plan.totalTimelineCount,
      mediaFileCount: plan.mediaFiles.length,
      fontFileCount: uniqueFontFiles.length,
      versionCount: plan.versionSnapshots.length,
      totalContentBytes: plan.totalContentBytes,
    },
  };

  const writer = await ZipArchiveWriter.create(outputPath);
  try {
    await writer.addBuffer('manifest.json', JSON.stringify(manifest, null, 2), { compress: true });
    await writer.addBuffer('project.zrjd2.json', JSON.stringify(plan.portableDoc, null, 2), {
      compress: true,
    });

    const totalItems =
      plan.mediaFiles.length + uniqueFontFiles.length + plan.versionSnapshots.length;
    const totalBytes = Math.max(1, plan.totalContentBytes);
    let doneItems = 0;
    let doneBytes = 0;

    const emitPacking = (currentFile: string) => {
      const ratio = Math.min(0.99, doneBytes / totalBytes);
      opts.onProgress?.({
        phase: 'packing',
        current: doneItems,
        total: totalItems,
        bytesDone: doneBytes,
        bytesTotal: plan.totalContentBytes,
        currentFile,
        progress: ratio,
      });
    };

    for (const file of plan.mediaFiles) {
      emitPacking(file.originalName);
      await writer.addFile(file.archivePath, file.sourcePath, {
        onProgress: (delta) => {
          doneBytes += delta;
          emitPacking(file.originalName);
        },
      });
      doneItems += 1;
      emitPacking(file.originalName);
    }

    for (const font of uniqueFontFiles) {
      emitPacking(font.sourceFilename || font.family);
      await writer.addFile(font.archivePath, font.sourcePath, {
        onProgress: (delta) => {
          doneBytes += delta;
          emitPacking(font.sourceFilename || font.family);
        },
      });
      doneItems += 1;
      emitPacking(font.sourceFilename || font.family);
    }

    for (const snap of plan.versionSnapshots) {
      emitPacking(`版本快照 ${snap.versionId}`);
      try {
        const raw = await readFile(snap.filePath, 'utf8');
        const env = JSON.parse(raw) as VersionEnvelopeLike;
        if (env && env.doc && typeof env.doc === 'object') {
          applyPathMapToDoc(env.doc, plan.pathToToken);
          await writer.addBuffer(snap.archivePath, JSON.stringify(env, null, 2), {
            compress: true,
          });
        }
      } catch {
        // skip unreadable version snapshot
      }
      doneBytes += snap.bytes;
      doneItems += 1;
      emitPacking(`版本快照 ${snap.versionId}`);
    }

    opts.onProgress?.({
      phase: 'finalizing',
      current: totalItems,
      total: totalItems,
      bytesDone: plan.totalContentBytes,
      bytesTotal: plan.totalContentBytes,
      progress: 0.99,
    });

    const finalized = await writer.finalize();

    opts.onProgress?.({
      phase: 'finalizing',
      current: totalItems,
      total: totalItems,
      bytesDone: plan.totalContentBytes,
      bytesTotal: plan.totalContentBytes,
      progress: 1,
    });

    return {
      outputPath: finalized.outputPath,
      bytes: finalized.bytes,
      projectId: plan.doc.id,
      projectName: plan.doc.name,
      scope: plan.scope,
      includeVersions: plan.includeVersions,
      mediaFileCount: plan.mediaFiles.length,
      fontFileCount: uniqueFontFiles.length,
      versionCount: plan.versionSnapshots.length,
      missingFiles: plan.missingFiles,
      durationMs: Date.now() - t0,
    };
  } catch (err) {
    await writer.abort();
    throw err;
  }
}

function validateManifest(raw: unknown): ProjectPackageManifest {
  if (!raw || typeof raw !== 'object') {
    throw new Error('所选文件不是有效的星火剪工程包（manifest.json 格式无效）。');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== PROJECT_PACKAGE_FORMAT) {
    throw new Error('所选文件不是有效的星火剪工程包（格式标识不匹配）。');
  }
  if (obj.version !== PROJECT_PACKAGE_VERSION) {
    throw new Error(`暂不支持此工程包版本（v${String(obj.version ?? '?')}），请升级星火剪后重试。`);
  }
  if (!Array.isArray(obj.mediaEntries)) {
    throw new Error('工程包清单缺少媒体索引信息。');
  }
  return obj as unknown as ProjectPackageManifest;
}

function matchImportedFontRecord(
  entry: ProjectPackageFontEntry,
  allFonts: readonly ImportedFontRecord[],
): ImportedFontRecord | undefined {
  const exact = allFonts.find(
    (f) => f.sha256 === entry.sha256 && f.faceIndex === entry.faceIndex,
  );
  if (exact) return exact;
  return allFonts.find((f) => f.sha256 === entry.sha256);
}

export async function importProjectPackage(
  opts: ImportProjectPackageOptions,
): Promise<ImportProjectPackageResult> {
  const resolvedPkg = path.resolve(opts.packagePath.trim());
  if (!existsSync(resolvedPkg)) {
    throw new Error(`找不到工程包文件：${resolvedPkg}`);
  }

  opts.onProgress?.({
    phase: 'scanning',
    current: 0,
    total: 0,
    bytesDone: 0,
    bytesTotal: 0,
    progress: 0,
  });

  const reader = await openZipArchive(resolvedPkg);
  let createdProjectDir: string | null = null;
  try {
    if (!reader.hasEntry('manifest.json') || !reader.hasEntry('project.zrjd2.json')) {
      throw new Error('所选文件不是有效的星火剪工程包（.sparkcut）。');
    }

    const manifestBuf = await reader.readEntryBuffer('manifest.json', MAX_JSON_ENTRY_BYTES);
    let manifestRaw: unknown;
    try {
      manifestRaw = JSON.parse(manifestBuf.toString('utf8'));
    } catch {
      throw new Error('工程包清单（manifest.json）已损坏。');
    }
    const manifest = validateManifest(manifestRaw);

    const projectBuf = await reader.readEntryBuffer('project.zrjd2.json', MAX_JSON_ENTRY_BYTES);
    let parsedDoc: ProjectDoc;
    try {
      parsedDoc = parseProjectDoc(JSON.parse(projectBuf.toString('utf8')));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`工程包内的工程数据已损坏或版本不兼容：${detail}`);
    }

    // Calculate total uncompressed size to verify disk space
    let totalBytes = 0;
    for (const entry of reader.entries) {
      if (!entry.isDirectory) totalBytes += entry.uncompressedSize;
    }

    const newProjectId = sanitizeId(`proj-${randomUUID().slice(0, 8)}`);
    const targetProjectDir = getProjectDir(newProjectId, opts.dataDir);
    await checkFreeDiskSpace(path.dirname(targetProjectDir), totalBytes);

    // Resolve project name (avoid duplicate display names on re-import)
    let resolvedName = opts.name?.trim() || parsedDoc.name || '导入的工程';
    if (!opts.name?.trim()) {
      const existingProjects = await listProjects({ includeDeleted: false, dataDir: opts.dataDir }).catch(
        () => [],
      );
      if (existingProjects.some((p) => p.name === resolvedName)) {
        resolvedName = `${resolvedName} (导入)`;
      }
    }

    await ensureProjectDirs(newProjectId, opts.dataDir);
    createdProjectDir = targetProjectDir;
    const projectMediaDir = getProjectMediaDir(newProjectId, opts.dataDir);
    const projectVersionsDir = getProjectVersionsDir(newProjectId, opts.dataDir);
    const tmpFontsDir = path.join(targetProjectDir, '.tmp-fonts');

    const warnings: string[] = [];
    if (Array.isArray(manifest.missingFiles) && manifest.missingFiles.length > 0) {
      warnings.push(`原工程打包时有 ${manifest.missingFiles.length} 个源文件缺失，已按原路径保留引用。`);
    }

    const tokenToPath = new Map<string, string>();
    const mediaEntries = manifest.mediaEntries;
    const uniqueFontArchives = new Map<string, string>();
    for (const fe of manifest.fontEntries ?? []) {
      if (!uniqueFontArchives.has(fe.archivePath)) {
        uniqueFontArchives.set(fe.archivePath, fe.storedFilename);
      }
    }
    const versionFiles = Array.isArray(manifest.versionFiles) ? manifest.versionFiles : [];
    const totalItems = mediaEntries.length + uniqueFontArchives.size + versionFiles.length;
    const totalBytesSafe = Math.max(1, totalBytes);
    let doneItems = 0;
    let doneBytes = 0;

    const emitExtracting = (currentFile?: string) => {
      opts.onProgress?.({
        phase: 'extracting',
        current: doneItems,
        total: totalItems,
        bytesDone: doneBytes,
        bytesTotal: totalBytes,
        currentFile,
        progress: Math.min(0.95, doneBytes / totalBytesSafe),
      });
    };

    // 1. Extract media / denoised / mask files
    let extractedMediaCount = 0;
    for (const entry of mediaEntries) {
      if (!reader.hasEntry(entry.archivePath)) {
        warnings.push(`工程包内缺少媒体文件：${entry.originalName || entry.archivePath}`);
        continue;
      }
      const safeFilename = sanitizeArchiveFilename(entry.filename || path.basename(entry.archivePath));
      const destDir =
        entry.bucket === 'denoised'
          ? path.join(projectMediaDir, 'denoised')
          : entry.bucket === 'masks'
            ? path.join(projectMediaDir, 'masks')
            : projectMediaDir;
      const destPath = path.resolve(destDir, safeFilename);
      const rel = path.relative(path.resolve(projectMediaDir), destPath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`工程包内存在越界媒体路径：${entry.archivePath}`);
      }

      emitExtracting(entry.originalName || safeFilename);
      await reader.extractEntryToFile(entry.archivePath, destPath, (delta) => {
        doneBytes += delta;
        emitExtracting(entry.originalName || safeFilename);
      });
      tokenToPath.set(entry.token, destPath);
      extractedMediaCount += 1;
      doneItems += 1;
      emitExtracting(entry.originalName || safeFilename);
    }

    // 2. Extract & register custom imported fonts
    const fontIdMap = new Map<string, string>();
    let importedFontCount = 0;
    if (uniqueFontArchives.size > 0) {
      await mkdir(tmpFontsDir, { recursive: true });
      const extractedFontPaths: string[] = [];
      for (const [archivePath, storedFilename] of uniqueFontArchives.entries()) {
        if (!reader.hasEntry(archivePath)) {
          warnings.push(`工程包内缺少字体文件：${storedFilename || archivePath}`);
          continue;
        }
        const safeName = sanitizeArchiveFilename(storedFilename || path.basename(archivePath));
        const tempFontPath = path.resolve(tmpFontsDir, safeName);
        emitExtracting(safeName);
        await reader.extractEntryToFile(archivePath, tempFontPath, (delta) => {
          doneBytes += delta;
          emitExtracting(safeName);
        });
        extractedFontPaths.push(tempFontPath);
        doneItems += 1;
        emitExtracting(safeName);
      }

      if (extractedFontPaths.length > 0) {
        const fontStore = getSharedImportedFontStore({ dataDir: opts.dataDir });
        const fontRes = await fontStore.importFontFiles(extractedFontPaths);
        importedFontCount = fontRes.imported.length;
        for (const fe of fontRes.errors) {
          warnings.push(`字体导入失败（${path.basename(fe.path)}）：${fe.error}`);
        }
        for (const entry of manifest.fontEntries ?? []) {
          const matched = matchImportedFontRecord(entry, fontRes.fonts);
          if (matched) {
            fontIdMap.set(entry.oldFontAssetId, matched.id);
          } else {
            warnings.push(`未能自动关联字体：${entry.family || entry.sourceFilename}`);
          }
        }
      }

      await rm(tmpFontsDir, { recursive: true, force: true }).catch(() => {});
    }

    // 3. Rewrite paths & font IDs in project doc
    opts.onProgress?.({
      phase: 'finalizing',
      current: doneItems,
      total: totalItems,
      bytesDone: doneBytes,
      bytesTotal: totalBytes,
      progress: 0.96,
    });

    restoreTokensInDoc(parsedDoc, tokenToPath);
    rewriteFontAssetIds(parsedDoc, fontIdMap);
    const now = new Date().toISOString();
    const finalDoc = parseProjectDoc({
      ...parsedDoc,
      id: newProjectId,
      name: resolvedName,
      createdAt: now,
      updatedAt: now,
      revision: 0,
    });

    // 4. Restore optional version snapshots
    let restoredVersionCount = 0;
    if (versionFiles.length > 0) {
      await mkdir(projectVersionsDir, { recursive: true });
      for (const vf of versionFiles) {
        if (!reader.hasEntry(vf)) continue;
        try {
          const snapBuf = await reader.readEntryBuffer(vf, MAX_JSON_ENTRY_BYTES);
          const env = JSON.parse(snapBuf.toString('utf8')) as VersionEnvelopeLike;
          if (!env || !env.doc || typeof env.doc !== 'object') continue;
          const snapDoc = parseProjectDoc(env.doc);
          restoreTokensInDoc(snapDoc, tokenToPath);
          rewriteFontAssetIds(snapDoc, fontIdMap);
          snapDoc.id = newProjectId;
          const safeVid = sanitizeId(env.versionId || path.basename(vf, '.json'));
          const outSnapPath = path.join(projectVersionsDir, `${safeVid}.json`);
          await atomicWriteFile(
            outSnapPath,
            JSON.stringify({ ...env, versionId: safeVid, doc: snapDoc }, null, 2),
          );
          restoredVersionCount += 1;
          doneItems += 1;
        } catch {
          warnings.push(`跳过无法恢复的历史快照：${path.basename(vf)}`);
        }
      }
    }

    const saved = await saveProject(finalDoc, opts.dataDir, {
      bumpRevision: false,
      alreadyValidated: true,
    });

    opts.onProgress?.({
      phase: 'finalizing',
      current: totalItems,
      total: totalItems,
      bytesDone: totalBytes,
      bytesTotal: totalBytes,
      progress: 1,
    });

    return {
      projectId: saved.id,
      projectName: saved.name,
      projectDir: targetProjectDir,
      timelineCount: Object.keys(saved.timelines).length,
      mediaFileCount: extractedMediaCount,
      importedFontCount,
      restoredVersionCount,
      warnings,
      doc: saved,
    };
  } catch (err) {
    if (createdProjectDir) {
      await rm(createdProjectDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  } finally {
    await reader.close();
  }
}
