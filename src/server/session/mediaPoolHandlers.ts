import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { ImageCompatibilityResult, SessionOwner } from '../../core/contracts';
import { readProject, readProjectLock } from '../../core/projectStore';
import type {
  MediaAsset,
  MediaAssetKind,
  MediaFolder,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
  TimelineItemKind,
} from '../../core/types';
import { probeMedia } from '../../media/ffprobe';
import { inspectImageCompatibility } from '../../media/imageCompatibility';
import { getPlatformAdapter, probeHwPolicy } from '../../platform/index';
import {
  DEFAULT_IGNORED_DIR_NAMES,
  SUPPORTED_MEDIA_EXTS as SHARED_SUPPORTED_MEDIA_EXTS,
  scanMediaFilesRecursive,
  streamSha1Hex,
} from '../../platform/processUtils';
import {
  resolveAssetByIdOrPrefix,
  resolveItemByIdOrPrefix,
  resolveTimelineByIdOrPrefix,
  resolveTrackId,
  sanitizeTranscriptWords,
  sha1Hex,
} from '../authoringHelpers';
import type { AssetsImportedEvent, SessionLockManager } from './lockManager';
import { assertTrackUnlocked } from './trackHandlers';

export const SUPPORTED_MEDIA_EXTS = SHARED_SUPPORTED_MEDIA_EXTS;

export const IMAGE_COMPAT_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif', '.gif', '.svg',
]);

export const IGNORED_FOLDER_NAMES = DEFAULT_IGNORED_DIR_NAMES;

const IMPORT_PRE_SCAN_CONCURRENCY = 4;
const STREAM_SHA1_MAX_BYTES = 32 * 1024 * 1024;

export type PreparedImportOutcome =
  | { kind: 'error'; absPath: string; error: string }
  | { kind: 'unsupported'; absPath: string; reason: string }
  | { kind: 'duplicate'; absPath: string; existing: MediaAsset }
  | { kind: 'batch-dup-path'; absPath: string; firstIndex: number }
  | {
      kind: 'ready';
      absPath: string;
      normalizedPath: string;
      imageCompatibility?: ImageCompatibilityResult;
      contentHash: string;
      size: number;
      mtimeMs: number;
      probed: Awaited<ReturnType<typeof probeMedia>>;
    };

export interface MediaPoolImportContext {
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly onAssetsImported?: (event: AssetsImportedEvent) => void;
}

export interface ImportPathsResult {
  imported: MediaAsset[];
  duplicateCount: number;
  unsupportedFiles: Array<{ path: string; reason: string }>;
  errors: Array<{ path: string; error: string }>;
}

export async function prepareLocalPathsForImport(
  ctx: MediaPoolImportContext,
  filePaths: readonly string[],
  existingMedia: readonly MediaAsset[],
  timelineFps: number,
): Promise<{
  outcomes: PreparedImportOutcome[];
  timelineFps: number;
  ffprobePath: string;
}> {
  const adapter = getPlatformAdapter();
  const hw = await probeHwPolicy();
  const hashToAsset = new Map<string, MediaAsset>();
  const srcToAsset = new Map<string, MediaAsset>();
  for (const a of existingMedia) {
    if (a.sourceContentHash && !hashToAsset.has(a.sourceContentHash)) {
      hashToAsset.set(a.sourceContentHash, a);
    }
    if (a.src && !srcToAsset.has(a.src)) {
      srcToAsset.set(a.src, a);
    }
    if (a.originalFilePath && !srcToAsset.has(a.originalFilePath)) {
      srcToAsset.set(a.originalFilePath, a);
    }
  }

  const outcomes: PreparedImportOutcome[] = new Array(filePaths.length);
  const seenBatchPaths = new Map<string, number>();
  const workQueue: Array<{ index: number; absPath: string }> = [];

  for (let i = 0; i < filePaths.length; i += 1) {
    const absPath = adapter.normalizePath(filePaths[i]!);
    if (!existsSync(absPath)) {
      outcomes[i] = { kind: 'error', absPath, error: '文件不存在' };
      continue;
    }
    const ext = path.extname(absPath).toLowerCase();
    if (!SUPPORTED_MEDIA_EXTS.has(ext)) {
      outcomes[i] = {
        kind: 'unsupported',
        absPath,
        reason: `不支持的文件格式 (${ext || 'unknown'})`,
      };
      continue;
    }
    const firstIndex = seenBatchPaths.get(absPath);
    if (firstIndex !== undefined) {
      outcomes[i] = { kind: 'batch-dup-path', absPath, firstIndex };
      continue;
    }
    seenBatchPaths.set(absPath, i);
    workQueue.push({ index: i, absPath });
  }

  let cursor = 0;
  const workerCount = Math.min(IMPORT_PRE_SCAN_CONCURRENCY, workQueue.length);
  if (workerCount > 0) {
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < workQueue.length) {
          const task = workQueue[cursor++];
          if (!task) break;
          const { index, absPath } = task;
          try {
            const fileStat = await stat(absPath);
            if (!fileStat.isFile()) {
              outcomes[index] = { kind: 'error', absPath, error: '目标路径不是文件' };
              continue;
            }
            const existingBySrc = srcToAsset.get(absPath);
            if (existingBySrc) {
              outcomes[index] = { kind: 'duplicate', absPath, existing: existingBySrc };
              continue;
            }
            const contentHash =
              fileStat.size <= STREAM_SHA1_MAX_BYTES
                ? await streamSha1Hex(absPath)
                : sha1Hex(Buffer.from(`${absPath}|${fileStat.size}|${fileStat.mtimeMs}`));
            const existingByHash = hashToAsset.get(contentHash);
            if (existingByHash) {
              outcomes[index] = { kind: 'duplicate', absPath, existing: existingByHash };
              continue;
            }

            const ext = path.extname(absPath).toLowerCase();
            let normalizedPath = absPath;
            let imageCompatibility: ImageCompatibilityResult | undefined;
            if (IMAGE_COMPAT_EXTS.has(ext)) {
              imageCompatibility = await inspectImageCompatibility(absPath, {
                cacheRoot: ctx.cacheDir,
                dataDir: ctx.dataDir,
                ffmpegPath: hw.ffmpegPath,
              });
              normalizedPath = imageCompatibility.normalizedPath;
            }

            const probed = await probeMedia(normalizedPath, timelineFps, hw.ffprobePath);
            outcomes[index] = {
              kind: 'ready',
              absPath,
              normalizedPath,
              ...(imageCompatibility ? { imageCompatibility } : {}),
              contentHash,
              size: fileStat.size,
              mtimeMs: fileStat.mtimeMs,
              probed,
            };
          } catch (err) {
            outcomes[index] = {
              kind: 'error',
              absPath,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }
      }),
    );
  }

  return { outcomes, timelineFps, ffprobePath: hw.ffprobePath };
}

export async function applyPreparedImportsToDoc(
  ctx: MediaPoolImportContext,
  doc: ProjectDoc,
  outcomes: readonly PreparedImportOutcome[],
  folderPath?: string,
  scanTimelineFps?: number,
  ffprobePath?: string,
): Promise<ImportPathsResult> {
  const activeTl = doc.timelines[doc.activeTimelineId];
  const timelineFps = activeTl?.fps ?? 30;

  let targetFolderId: string | undefined;
  if (folderPath?.trim() && folderPath.trim().toLowerCase() !== 'master') {
    const folderName = folderPath.trim();
    const existing = Object.values(doc.mediaFolders).find(
      (f) => f.id === folderName || f.name.toLowerCase() === folderName.toLowerCase(),
    );
    if (existing) {
      targetFolderId = existing.id;
    } else {
      const fid = `fld-${randomUUID().slice(0, 8)}`;
      doc.mediaFolders[fid] = { id: fid, name: folderName };
      targetFolderId = fid;
    }
  }

  const hashToAsset = new Map<string, MediaAsset>();
  const srcToAsset = new Map<string, MediaAsset>();
  for (const a of Object.values(doc.media)) {
    if (a.sourceContentHash && !hashToAsset.has(a.sourceContentHash)) {
      hashToAsset.set(a.sourceContentHash, a);
    }
    if (a.src && !srcToAsset.has(a.src)) {
      srcToAsset.set(a.src, a);
    }
    if (a.originalFilePath && !srcToAsset.has(a.originalFilePath)) {
      srcToAsset.set(a.originalFilePath, a);
    }
  }

  const imported: MediaAsset[] = [];
  const unsupportedFiles: Array<{ path: string; reason: string }> = [];
  const errors: Array<{ path: string; error: string }> = [];
  let duplicateCount = 0;
  const resolvedByIndex = new Array<MediaAsset | undefined>(outcomes.length);

  const buildAndInsertAsset = (
    absPath: string,
    normalizedPath: string,
    contentHash: string,
    size: number,
    mtimeMs: number,
    probed: Awaited<ReturnType<typeof probeMedia>>,
    imageCompatibility?: ImageCompatibilityResult,
  ): MediaAsset => {
    const kind: MediaAssetKind =
      probed.kind === 'video' || probed.kind === 'image' || probed.kind === 'audio' || probed.kind === 'gif' || probed.kind === 'svg'
        ? probed.kind
        : 'file';
    const durationInFrames =
      scanTimelineFps !== undefined && scanTimelineFps === timelineFps
        ? Math.max(1, probed.durationInFrames)
        : probed.kind === 'image' || probed.kind === 'svg'
          ? Math.max(1, Math.round(5 * timelineFps))
          : probed.durationSec > 0
            ? Math.max(1, Math.round(probed.durationSec * timelineFps))
            : Math.max(1, probed.durationInFrames);

    const assetId = `asset-${randomUUID().slice(0, 8)}`;
    const asset: MediaAsset = {
      id: assetId,
      name: path.basename(absPath),
      sourceFilename: path.basename(absPath),
      originalFilePath: absPath,
      kind,
      src: normalizedPath,
      durationInFrames,
      fps: probed.fps,
      hasAudio: probed.hasAudio,
      sourceContentHash: contentHash,
      sourceSize: size,
      sourceModifiedAt: mtimeMs,
      ...(probed.width ? { width: probed.width } : {}),
      ...(probed.height ? { height: probed.height } : {}),
      ...(targetFolderId ? { folderId: targetFolderId } : {}),
      ...(imageCompatibility && (imageCompatibility.isDisguised || imageCompatibility.isCmykOrTiff)
        ? { props: { imageCompatibility } }
        : {}),
    };
    doc.media[assetId] = asset;
    hashToAsset.set(contentHash, asset);
    srcToAsset.set(absPath, asset);
    srcToAsset.set(normalizedPath, asset);
    return asset;
  };

  for (let i = 0; i < outcomes.length; i += 1) {
    const outcome = outcomes[i]!;
    if (outcome.kind === 'error') {
      errors.push({ path: outcome.absPath, error: outcome.error });
      continue;
    }
    if (outcome.kind === 'unsupported') {
      unsupportedFiles.push({ path: outcome.absPath, reason: outcome.reason });
      continue;
    }
    if (outcome.kind === 'batch-dup-path') {
      const firstOutcome = outcomes[outcome.firstIndex];
      if (firstOutcome?.kind === 'error') {
        errors.push({ path: outcome.absPath, error: firstOutcome.error });
      } else if (firstOutcome?.kind === 'unsupported') {
        unsupportedFiles.push({ path: outcome.absPath, reason: firstOutcome.reason });
      } else {
        const existing = resolvedByIndex[outcome.firstIndex] ?? srcToAsset.get(outcome.absPath);
        if (existing) {
          duplicateCount += 1;
          imported.push(existing);
          resolvedByIndex[i] = existing;
        }
      }
      continue;
    }
    if (outcome.kind === 'duplicate') {
      const liveExisting =
        srcToAsset.get(outcome.absPath) ??
        (outcome.existing.sourceContentHash ? hashToAsset.get(outcome.existing.sourceContentHash) : undefined) ??
        doc.media[outcome.existing.id];
      if (liveExisting) {
        duplicateCount += 1;
        imported.push(liveExisting);
        resolvedByIndex[i] = liveExisting;
        continue;
      }
      // Fallback if the asset was removed concurrently during pre-scan
      try {
        const fileStat = await stat(outcome.absPath);
        if (!fileStat.isFile()) {
          errors.push({ path: outcome.absPath, error: '目标路径不是文件' });
          continue;
        }
        const contentHash =
          fileStat.size <= STREAM_SHA1_MAX_BYTES
            ? await streamSha1Hex(outcome.absPath)
            : sha1Hex(Buffer.from(`${outcome.absPath}|${fileStat.size}|${fileStat.mtimeMs}`));
        const existingNow = hashToAsset.get(contentHash) ?? srcToAsset.get(outcome.absPath);
        if (existingNow) {
          duplicateCount += 1;
          imported.push(existingNow);
          resolvedByIndex[i] = existingNow;
          continue;
        }
        const ext = path.extname(outcome.absPath).toLowerCase();
        let normalizedPath = outcome.absPath;
        let imageCompatibility: ImageCompatibilityResult | undefined;
        if (IMAGE_COMPAT_EXTS.has(ext)) {
          imageCompatibility = await inspectImageCompatibility(outcome.absPath, {
            cacheRoot: ctx.cacheDir,
            dataDir: ctx.dataDir,
          });
          normalizedPath = imageCompatibility.normalizedPath;
        }
        const probed = await probeMedia(normalizedPath, timelineFps, ffprobePath);
        const asset = buildAndInsertAsset(
          outcome.absPath,
          normalizedPath,
          contentHash,
          fileStat.size,
          fileStat.mtimeMs,
          probed,
          imageCompatibility,
        );
        imported.push(asset);
        resolvedByIndex[i] = asset;
      } catch (err) {
        errors.push({ path: outcome.absPath, error: err instanceof Error ? err.message : String(err) });
      }
      continue;
    }

    const existing = hashToAsset.get(outcome.contentHash) ?? srcToAsset.get(outcome.absPath);
    if (existing) {
      duplicateCount += 1;
      imported.push(existing);
      resolvedByIndex[i] = existing;
      continue;
    }
    const asset = buildAndInsertAsset(
      outcome.absPath,
      outcome.normalizedPath,
      outcome.contentHash,
      outcome.size,
      outcome.mtimeMs,
      outcome.probed,
      outcome.imageCompatibility,
    );
    imported.push(asset);
    resolvedByIndex[i] = asset;
  }

  if (imported.length > 0 && ctx.onAssetsImported) {
    try {
      ctx.onAssetsImported({ projectId: doc.id, assets: imported });
    } catch {
      // ignore hook failure
    }
  }

  return { imported, duplicateCount, unsupportedFiles, errors };
}

export async function importLocalPathsIntoDoc(
  ctx: MediaPoolImportContext,
  doc: ProjectDoc,
  filePaths: readonly string[],
  folderPath?: string,
): Promise<ImportPathsResult> {
  const activeTl = doc.timelines[doc.activeTimelineId];
  const timelineFps = activeTl?.fps ?? 30;
  const prepared = await prepareLocalPathsForImport(
    ctx,
    filePaths,
    Object.values(doc.media),
    timelineFps,
  );
  return applyPreparedImportsToDoc(
    ctx,
    doc,
    prepared.outcomes,
    folderPath,
    prepared.timelineFps,
    prepared.ffprobePath,
  );
}

export async function collectFolderMediaFiles(
  dirPath: string,
  recursive: boolean,
  allowedExts?: Set<string>,
): Promise<string[]> {
  return scanMediaFilesRecursive(dirPath, IGNORED_FOLDER_NAMES, {
    recursive,
    allowedExts: allowedExts ?? null,
    throwOnRootError: true,
  });
}

export async function executePreScannedAutoCommitImport(
  name: 'import_asset' | 'import_assets' | 'import_folder',
  args: Record<string, unknown>,
  lockManager: SessionLockManager,
  owner: SessionOwner,
): Promise<Record<string, unknown>> {
  const projectId = await lockManager.resolveProjectIdByRef(
    typeof args.projectId === 'string' ? args.projectId : undefined,
  );
  if (lockManager.pendingBeginProjects.has(projectId) && !lockManager.autoCommitQueueByProject.has(projectId)) {
    throw new Error(`工程 "${projectId}" 正在开启另一个编辑会话，请勿并发获取写入锁。`);
  }
  const existingSessId = lockManager.sessionIdByProject.get(projectId);
  if (existingSessId && !lockManager.activeAutoCommitSessionIds.has(existingSessId)) {
    const existingSess = lockManager.sessions.get(existingSessId);
    if (existingSess && existingSess.state.status === 'drafting') {
      throw new Error(`工程 "${projectId}" 已有进行中的编辑会话 (${existingSessId})。`);
    }
  }
  const existingLock = await readProjectLock(projectId, lockManager.dataDir);
  if (existingLock && !lockManager.activeAutoCommitSessionIds.has(existingLock.sessionId)) {
    throw new Error(
      `工程 "${projectId}" 正在被其他写入会话锁定 (owner=${existingLock.owner}, sessionId=${existingLock.sessionId}, pid=${existingLock.pid})。`,
    );
  }

  let filePaths: string[];
  let scannedCount: number | undefined;
  if (name === 'import_asset') {
    const p = String(args.path ?? '').trim();
    if (!p) throw new Error('import_asset 需要提供 path。');
    filePaths = [p];
  } else if (name === 'import_assets') {
    const paths = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : [];
    if (!paths.length) throw new Error('import_assets 需要非空 paths 数组。');
    filePaths = paths;
  } else {
    const dirPath = path.resolve(String(args.path ?? '').trim());
    if (!existsSync(dirPath)) throw new Error(`文件夹不存在: ${dirPath}`);
    const exts = Array.isArray(args.extensions) && args.extensions.length
      ? new Set(
          args.extensions.map((e) =>
            String(e).startsWith('.') ? String(e).toLowerCase() : `.${String(e).toLowerCase()}`,
          ),
        )
      : undefined;
    filePaths = await collectFolderMediaFiles(dirPath, args.recursive !== false, exts);
    scannedCount = filePaths.length;
  }

  const snapshotDoc = await readProject(projectId, lockManager.dataDir);
  const snapshotTl = resolveTimelineByIdOrPrefix(
    snapshotDoc,
    typeof args.timelineId === 'string' ? args.timelineId : undefined,
  );
  const importCtx: MediaPoolImportContext = {
    dataDir: lockManager.dataDir,
    cacheDir: lockManager.cacheDir,
    onAssetsImported: lockManager.onAssetsImported,
  };
  const prepared = await prepareLocalPathsForImport(
    importCtx,
    filePaths,
    Object.values(snapshotDoc.media),
    snapshotTl?.fps ?? 30,
  );

  if (name === 'import_asset') {
    const first = prepared.outcomes[0];
    if (first?.kind === 'error') throw new Error(first.error);
    if (first?.kind === 'unsupported') throw new Error(first.reason);
  }

  const folderPath = typeof args.folderPath === 'string' ? args.folderPath : undefined;
  const resolvedArgs = { ...args, projectId };
  return lockManager.runMutation(resolvedArgs, owner, async (doc) => {
    const res = await applyPreparedImportsToDoc(
      importCtx,
      doc,
      prepared.outcomes,
      folderPath,
      prepared.timelineFps,
      prepared.ffprobePath,
    );
    if (name === 'import_asset') {
      if (res.errors.length) {
        throw new Error(res.errors[0]!.error);
      }
      if (res.unsupportedFiles.length) {
        throw new Error(res.unsupportedFiles[0]!.reason);
      }
      return { ok: true, ...res };
    }
    if (name === 'import_folder') {
      return { ok: true, scannedCount: scannedCount ?? filePaths.length, ...res };
    }
    return { ok: true, ...res };
  });
}

export function collectReferencedAssetIds(doc: ProjectDoc): Set<string> {
  const referencedIds = new Set<string>();
  const srcToAssetIds = new Map<string, string[]>();
  for (const asset of Object.values(doc.media)) {
    if (!asset.src) continue;
    const arr = srcToAssetIds.get(asset.src) ?? [];
    arr.push(asset.id);
    srcToAssetIds.set(asset.src, arr);
  }
  const markBySrc = (src: string | undefined) => {
    if (!src) return;
    const ids = srcToAssetIds.get(src);
    if (ids) {
      for (const id of ids) referencedIds.add(id);
    }
  };
  for (const tl of Object.values(doc.timelines)) {
    for (const item of Object.values(tl.items)) {
      if (item.sourceAssetId) referencedIds.add(item.sourceAssetId);
      if (item.mask?.maskAssetId) referencedIds.add(item.mask.maskAssetId);
      markBySrc(item.src);
      markBySrc(item.mask?.maskSrc);
    }
    const rootCaps = tl.captions;
    if (rootCaps?.cueFonts) {
      for (const entry of Object.values(rootCaps.cueFonts)) {
        if (entry.fontAssetId) referencedIds.add(entry.fontAssetId);
      }
    }
    if (rootCaps?.styleOverride?.fontAssetId) {
      referencedIds.add(rootCaps.styleOverride.fontAssetId);
    }
    for (const track of Object.values(tl.tracks)) {
      const tc = track?.captions;
      if (!tc) continue;
      if (tc.styleOverride?.fontAssetId) referencedIds.add(tc.styleOverride.fontAssetId);
      if (tc.cueFonts) {
        for (const entry of Object.values(tc.cueFonts)) {
          if (entry.fontAssetId) referencedIds.add(entry.fontAssetId);
        }
      }
    }
  }
  return referencedIds;
}

export function getMediaAssetSizeBytes(asset: MediaAsset): number {
  if (typeof asset.sourceSize === 'number' && Number.isFinite(asset.sourceSize) && asset.sourceSize >= 0) {
    return asset.sourceSize;
  }
  if (asset.src && existsSync(asset.src)) {
    try {
      const st = statSync(asset.src);
      if (st.isFile()) return st.size;
    } catch {
      // ignore stat errors
    }
  }
  return 0;
}

export function handleManageMediaPool(doc: ProjectDoc, args: Record<string, unknown>): Record<string, unknown> {
  const action = String(args.action ?? '').trim();
  const assetRefs = Array.isArray(args.assetIds)
    ? args.assetIds.map((s) => String(s).trim()).filter(Boolean)
    : typeof args.assetIds === 'string'
      ? args.assetIds.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

  switch (action) {
    case 'list': {
      return {
        ok: true,
        folders: Object.values(doc.mediaFolders),
        assets: Object.values(doc.media),
      };
    }
    case 'create_folder': {
      const folderName = String(args.name ?? '').trim();
      if (!folderName || folderName.includes('/')) {
        throw new Error('文件夹名称不能为空且不能包含 "/"。');
      }
      const id = `fld-${randomUUID().slice(0, 8)}`;
      const folder: MediaFolder = { id, name: folderName };
      doc.mediaFolders[id] = folder;
      return { ok: true, folder };
    }
    case 'rename_folder': {
      const target = String(args.folderPath ?? '').trim();
      const newName = String(args.newName ?? '').trim();
      const folder = Object.values(doc.mediaFolders).find((f) => f.id === target || f.name === target);
      if (!folder) throw new Error(`找不到文件夹 "${target}"。`);
      folder.name = newName;
      return { ok: true, folder };
    }
    case 'delete_empty_folder': {
      const target = String(args.folderPath ?? '').trim();
      const folder = Object.values(doc.mediaFolders).find((f) => f.id === target || f.name === target);
      if (!folder) throw new Error(`找不到文件夹 "${target}"。`);
      const hasAssets = Object.values(doc.media).some((a) => a.folderId === folder.id);
      if (hasAssets) throw new Error(`文件夹 "${folder.name}" 非空，无法删除。`);
      delete doc.mediaFolders[folder.id];
      return { ok: true, deletedFolderId: folder.id };
    }
    case 'move_assets': {
      const target = String(args.targetPath ?? 'Master').trim();
      let folderId: string | undefined;
      if (target.toLowerCase() !== 'master') {
        const f = Object.values(doc.mediaFolders).find((x) => x.id === target || x.name === target);
        if (!f) throw new Error(`目标文件夹 "${target}" 不存在。`);
        folderId = f.id;
      }
      const moved: string[] = [];
      for (const ref of assetRefs) {
        const asset = resolveAssetByIdOrPrefix(doc, ref);
        if (folderId) asset.folderId = folderId;
        else delete asset.folderId;
        moved.push(asset.id);
      }
      return { ok: true, moved };
    }
    case 'rename_asset': {
      if (assetRefs.length !== 1) throw new Error('rename_asset 需要恰好一个 assetId。');
      const asset = resolveAssetByIdOrPrefix(doc, assetRefs[0]!);
      asset.name = String(args.newName ?? args.name ?? asset.name).trim() || asset.name;
      return { ok: true, asset };
    }
    case 'favorite_assets':
    case 'unfavorite_assets': {
      const fav = action === 'favorite_assets';
      const updated: string[] = [];
      for (const ref of assetRefs) {
        const asset = resolveAssetByIdOrPrefix(doc, ref);
        asset.favorite = fav;
        updated.push(asset.id);
      }
      return { ok: true, favorite: fav, updated };
    }
    case 'scan_unused': {
      const referencedIds = collectReferencedAssetIds(doc);
      const allAssets = Object.values(doc.media);
      const unused = allAssets.filter((a) => !referencedIds.has(a.id));
      const assets = unused.map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        src: a.src,
        sizeBytes: getMediaAssetSizeBytes(a),
        durationInFrames: a.durationInFrames,
        fps: a.fps,
        width: a.width,
        height: a.height,
        folderId: a.folderId,
      }));
      const totalUnusedBytes = assets.reduce((sum, a) => sum + a.sizeBytes, 0);
      return {
        ok: true,
        totalAssets: allAssets.length,
        usedCount: allAssets.length - unused.length,
        unusedCount: assets.length,
        totalUnusedBytes,
        assets,
      };
    }
    case 'clean_unused': {
      const referencedIds = collectReferencedAssetIds(doc);
      const candidates = assetRefs.length > 0
        ? assetRefs.map((ref) => resolveAssetByIdOrPrefix(doc, ref))
        : Object.values(doc.media).filter((a) => !referencedIds.has(a.id));
      const removedAssetIds: string[] = [];
      const skippedInUseIds: string[] = [];
      let freedBytes = 0;
      for (const asset of candidates) {
        if (referencedIds.has(asset.id)) {
          skippedInUseIds.push(asset.id);
          continue;
        }
        if (!doc.media[asset.id]) continue;
        freedBytes += getMediaAssetSizeBytes(asset);
        delete doc.media[asset.id];
        removedAssetIds.push(asset.id);
      }
      return {
        ok: true,
        removedAssetIds,
        skippedInUseIds,
        freedBytes,
        remainingCount: Object.keys(doc.media).length,
      };
    }
    case 'delete_assets': {
      const targets = assetRefs.map((ref) => resolveAssetByIdOrPrefix(doc, ref));
      const referencedIds = collectReferencedAssetIds(doc);
      const inUse = targets.filter((t) => referencedIds.has(t.id));
      if (inUse.length > 0 && args.confirm !== true) {
        return {
          ok: false,
          needsConfirm: true,
          referencedAssetIds: inUse.map((a) => a.id),
          message: '部分素材正被时间轴片段引用，请传入 confirm: true 确认仅从媒体库移除。',
        };
      }
      for (const t of targets) delete doc.media[t.id];
      return { ok: true, deletedAssetIds: targets.map((t) => t.id) };
    }
    case 'relink_asset': {
      const relinkIds = assetRefs.length
        ? assetRefs
        : typeof args.assetId === 'string' && args.assetId.trim()
          ? [args.assetId.trim()]
          : [];
      if (relinkIds.length !== 1) throw new Error('relink_asset 需要恰好一个 assetId。');
      const asset = resolveAssetByIdOrPrefix(doc, relinkIds[0]!);
      const newSrc = String(args.src ?? '').trim();
      if (!newSrc) throw new Error('relink_asset 需要提供 src。');
      asset.src = newSrc;
      if (typeof args.name === 'string' && args.name.trim()) asset.name = args.name.trim();
      if (typeof args.durationInFrames === 'number') asset.durationInFrames = Math.max(1, Math.round(args.durationInFrames));
      if (typeof args.width === 'number') asset.width = args.width;
      if (typeof args.height === 'number') asset.height = args.height;
      let updatedClips = 0;
      for (const tl of Object.values(doc.timelines)) {
        for (const item of Object.values(tl.items)) {
          if (item.sourceAssetId === asset.id) {
            item.src = newSrc;
            updatedClips += 1;
          }
        }
      }
      return { ok: true, asset, updatedClips };
    }
    case 'set_transcript': {
      const singleRef =
        typeof args.assetId === 'string' && args.assetId.trim()
          ? args.assetId.trim()
          : assetRefs[0];
      if (!singleRef) throw new Error('set_transcript 需要提供 assetId。');
      const asset = resolveAssetByIdOrPrefix(doc, singleRef);
      const words = sanitizeTranscriptWords(args.transcript);
      if (!words) throw new Error('set_transcript 需要有效的 transcript 数组。');
      asset.transcript = words;
      asset.transcriptStale = typeof args.transcriptStale === 'boolean' ? args.transcriptStale : false;
      if (typeof args.transcriptGenerationId === 'string') {
        asset.transcriptGenerationId = args.transcriptGenerationId;
      }
      asset.transcribeStatus = 'done';
      delete asset.transcribeError;
      return { ok: true, asset };
    }
    default:
      throw new Error(`未知 manage_media_pool action "${action}"。`);
  }
}

export async function handleReplaceAsset(
  ctx: MediaPoolImportContext,
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const rawPath = String(args.path ?? args.src ?? args.newPath ?? '').trim();
  if (!rawPath) {
    throw new Error('replace_asset 需要提供新素材路径 (path)。');
  }
  const adapter = getPlatformAdapter();
  const absPath = adapter.normalizePath(path.resolve(rawPath));
  if (!existsSync(absPath)) {
    throw new Error(`替换素材文件不存在: ${absPath}`);
  }
  const fileStat = await stat(absPath);
  if (!fileStat.isFile()) {
    throw new Error(`目标路径不是文件: ${absPath}`);
  }
  const ext = path.extname(absPath).toLowerCase();
  if (!SUPPORTED_MEDIA_EXTS.has(ext)) {
    throw new Error(`不支持的媒体格式 (${ext || 'unknown'})`);
  }

  const assetIdArg = typeof args.assetId === 'string' && args.assetId.trim() ? args.assetId.trim() : undefined;
  const itemIdArg = typeof args.itemId === 'string' && args.itemId.trim() ? args.itemId.trim() : undefined;
  const trackArg = typeof args.track === 'string' && args.track.trim() ? args.track.trim() : undefined;
  const oldSrcArg = typeof args.oldSrc === 'string' && args.oldSrc.trim() ? args.oldSrc.trim() : undefined;

  if (!assetIdArg && !itemIdArg && !trackArg && !oldSrcArg) {
    throw new Error('replace_asset 需要至少提供一个定位参数：assetId、itemId、track 或 oldSrc。');
  }

  let targetAsset: MediaAsset | undefined;
  let targetClip: TimelineItem | undefined;

  if (assetIdArg) {
    try {
      targetAsset = resolveAssetByIdOrPrefix(doc, assetIdArg);
    } catch (err) {
      const byName = Object.values(doc.media).filter(
        (a) => a.name === assetIdArg || a.sourceFilename === assetIdArg,
      );
      if (byName.length === 1) {
        targetAsset = byName[0];
      } else {
        throw err;
      }
    }
  } else if (oldSrcArg) {
    const oldNorm = adapter.normalizePath(oldSrcArg);
    const oldBase = path.basename(oldSrcArg);
    const hasSep = oldSrcArg.includes('/') || oldSrcArg.includes('\\');
    const byExact = Object.values(doc.media).filter(
      (a) => a.src === oldNorm || a.src === oldSrcArg || a.originalFilePath === oldNorm,
    );
    if (byExact.length === 1) {
      targetAsset = byExact[0];
    } else if (!hasSep) {
      const byBase = Object.values(doc.media).filter(
        (a) => path.basename(a.src) === oldBase || a.sourceFilename === oldBase || a.name === oldBase,
      );
      if (byBase.length === 1) targetAsset = byBase[0];
      else if (byBase.length > 1) {
        throw new Error(`匹配到多个同名素材 "${oldBase}"，请改用 --asset <assetId> 或完整路径。`);
      }
    }
    if (!targetAsset) {
      const clipMatches = Object.values(timeline.items).filter(
        (it) => it.src === oldNorm || it.src === oldSrcArg || (!hasSep && (path.basename(it.src ?? '') === oldBase || it.name === oldBase)),
      );
      if (clipMatches.length === 1) {
        targetClip = clipMatches[0];
        if (targetClip?.sourceAssetId) targetAsset = doc.media[targetClip.sourceAssetId];
      } else if (clipMatches.length > 1) {
        throw new Error(`匹配到 ${clipMatches.length} 个旧路径片段，请改用 --clip <itemId> 或 --asset <assetId>。`);
      } else {
        throw new Error(`找不到旧素材 "${oldSrcArg}"。`);
      }
    }
  }

  if (itemIdArg) {
    targetClip = resolveItemByIdOrPrefix(timeline, itemIdArg);
    if (!targetAsset && targetClip.sourceAssetId) {
      targetAsset = doc.media[targetClip.sourceAssetId];
    }
  } else if (trackArg && !targetClip) {
    const tid = resolveTrackId(timeline, trackArg);
    const candidates = Object.values(timeline.items).filter(
      (it) => it.track === tid && ['video', 'image', 'gif', 'svg', 'audio'].includes(it.kind),
    );
    if (candidates.length === 0) {
      throw new Error(`轨道 "${tid}" 上没有可替换的音视频或图片片段。`);
    }
    if (candidates.length > 1) {
      const listing = candidates.map((c) => `${c.id}(${c.name})`).join(', ');
      throw new Error(`轨道 "${tid}" 上有 ${candidates.length} 个片段，请改用 --clip <itemId> 或 --asset <assetId> 指定：${listing}`);
    }
    targetClip = candidates[0]!;
    if (!targetAsset && targetClip.sourceAssetId) {
      targetAsset = doc.media[targetClip.sourceAssetId];
    }
  }

  if (targetClip && !['video', 'image', 'gif', 'svg', 'audio'].includes(targetClip.kind)) {
    throw new Error(`片段类型 "${targetClip.kind}" 不支持原位替换素材文件。`);
  }

  const hw = await probeHwPolicy();
  const contentHash =
    fileStat.size <= STREAM_SHA1_MAX_BYTES
      ? await streamSha1Hex(absPath)
      : sha1Hex(Buffer.from(`${absPath}|${fileStat.size}|${fileStat.mtimeMs}`));

  let normalizedPath = absPath;
  let imageCompatibility: ImageCompatibilityResult | undefined;
  if (IMAGE_COMPAT_EXTS.has(ext)) {
    imageCompatibility = await inspectImageCompatibility(absPath, {
      cacheRoot: ctx.cacheDir,
      dataDir: ctx.dataDir,
      ffmpegPath: hw.ffmpegPath,
    });
    normalizedPath = imageCompatibility.normalizedPath;
  }

  const probed = await probeMedia(normalizedPath, timeline.fps, hw.ffprobePath);
  const newKind: MediaAssetKind =
    probed.kind === 'video' || probed.kind === 'image' || probed.kind === 'audio' || probed.kind === 'gif' || probed.kind === 'svg'
      ? probed.kind
      : 'file';
  if (newKind === 'file') {
    throw new Error(`无法识别的媒体类型: ${absPath}`);
  }

  const targetKind = targetClip?.kind ?? targetAsset?.kind;
  if (targetKind) {
    const targetIsAudio = targetKind === 'audio';
    const newIsAudio = newKind === 'audio';
    if (targetIsAudio !== newIsAudio) {
      throw new Error('不支持跨类型原位替换：音频素材只能替换为音频，视觉素材只能替换为视频/图片。');
    }
  }

  const newDurationInFrames =
    probed.kind === 'image' || probed.kind === 'svg'
      ? Math.max(1, Math.round(5 * timeline.fps))
      : probed.durationSec > 0
        ? Math.max(1, Math.round(probed.durationSec * timeline.fps))
        : Math.max(1, probed.durationInFrames);

  const newSourceRevision = `${contentHash.slice(0, 12)}-${Date.now()}`;

  let effectiveScope: 'asset' | 'clip';
  if (args.scope === 'asset' || args.scope === 'clip') {
    effectiveScope = args.scope;
  } else if (assetIdArg || oldSrcArg) {
    effectiveScope = targetAsset ? 'asset' : 'clip';
  } else if (targetAsset) {
    let refCount = 0;
    for (const tl of Object.values(doc.timelines)) {
      for (const it of Object.values(tl.items)) {
        if (
          it.sourceAssetId === targetAsset.id ||
          (!it.sourceAssetId && (it.src === targetAsset.src || (targetAsset.originalFilePath && it.src === targetAsset.originalFilePath)))
        ) {
          refCount += 1;
        }
      }
    }
    effectiveScope = refCount <= 1 ? 'asset' : 'clip';
  } else {
    effectiveScope = 'clip';
  }

  if (effectiveScope === 'asset' && !targetAsset && !targetClip) {
    throw new Error('找不到要替换的媒体库素材。');
  }

  const affectedClips: Array<{ tl: TimelineDoc; item: TimelineItem }> = [];
  if (effectiveScope === 'asset' && targetAsset) {
    for (const tl of Object.values(doc.timelines)) {
      for (const it of Object.values(tl.items)) {
        if (
          it.sourceAssetId === targetAsset.id ||
          (!it.sourceAssetId && (it.src === targetAsset.src || (targetAsset.originalFilePath && it.src === targetAsset.originalFilePath)))
        ) {
          affectedClips.push({ tl, item: it });
        }
      }
    }
  } else if (targetClip) {
    affectedClips.push({ tl: timeline, item: targetClip });
  }

  for (const { tl, item } of affectedClips) {
    assertTrackUnlocked(tl, item.track);
  }

  const oldSrc = targetClip?.src ?? targetAsset?.src ?? '';
  const oldDurationInFrames = targetClip?.durationInFrames ?? targetAsset?.durationInFrames ?? newDurationInFrames;
  const oldSourceDur = targetAsset?.durationInFrames ?? targetClip?.sourceDurationInFrames ?? oldDurationInFrames;
  const explicitName = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined;
  const preserveName = args.preserveName === true;

  let finalAsset: MediaAsset;
  if (effectiveScope === 'asset' && targetAsset) {
    targetAsset.src = normalizedPath;
    Object.assign(targetAsset, {
      originalFilePath: absPath,
      sourceFilename: path.basename(absPath),
    });
    if (!preserveName) {
      targetAsset.name = explicitName ?? path.basename(absPath);
    }
    targetAsset.kind = newKind;
    targetAsset.durationInFrames = newDurationInFrames;
    targetAsset.fps = probed.fps;
    targetAsset.hasAudio = probed.hasAudio;
    targetAsset.sourceContentHash = contentHash;
    targetAsset.sourceSize = fileStat.size;
    targetAsset.sourceModifiedAt = fileStat.mtimeMs;
    targetAsset.sourceRevision = newSourceRevision;
    if (newKind === 'audio') {
      delete targetAsset.width;
      delete targetAsset.height;
    } else {
      if (probed.width) targetAsset.width = probed.width;
      if (probed.height) targetAsset.height = probed.height;
    }
    if (imageCompatibility && (imageCompatibility.isDisguised || imageCompatibility.isCmykOrTiff)) {
      targetAsset.props = { ...(targetAsset.props ?? {}), imageCompatibility };
    }
    finalAsset = targetAsset;
  } else {
    const existingNew = Object.values(doc.media).find(
      (a) => a.src === normalizedPath || a.sourceContentHash === contentHash,
    );
    if (existingNew) {
      existingNew.sourceRevision = newSourceRevision;
      finalAsset = existingNew;
    } else {
      const assetId = `asset-${randomUUID().slice(0, 8)}`;
      finalAsset = {
        id: assetId,
        name: explicitName ?? path.basename(absPath),
        sourceFilename: path.basename(absPath),
        originalFilePath: absPath,
        kind: newKind,
        src: normalizedPath,
        durationInFrames: newDurationInFrames,
        fps: probed.fps,
        hasAudio: probed.hasAudio,
        sourceContentHash: contentHash,
        sourceSize: fileStat.size,
        sourceModifiedAt: fileStat.mtimeMs,
        sourceRevision: newSourceRevision,
        ...(probed.width ? { width: probed.width } : {}),
        ...(probed.height ? { height: probed.height } : {}),
        ...(targetAsset?.folderId ? { folderId: targetAsset.folderId } : {}),
      };
      doc.media[assetId] = finalAsset;
    }
  }

  const syncDuration =
    args.syncDuration === 'keep' || args.syncDuration === 'source' ? args.syncDuration : 'auto';

  const updatedClips: Array<Record<string, unknown>> = [];
  for (const { tl, item } of affectedClips) {
    const prevClipDur = item.durationInFrames;
    const prevSrcDur = item.sourceDurationInFrames ?? oldSourceDur;
    item.sourceAssetId = finalAsset.id;
    item.src = finalAsset.src;
    Object.assign(item, {
      sourceFilename: finalAsset.sourceFilename ?? finalAsset.name,
      originalFilePath: finalAsset.originalFilePath ?? finalAsset.src,
    });
    item.sourceContentHash = finalAsset.sourceContentHash;
    item.sourceRevision = finalAsset.sourceRevision;
    item.sourceDurationInFrames = newDurationInFrames;
    if (!preserveName) {
      item.name = explicitName ?? finalAsset.name;
    }
    if (newKind !== 'audio') {
      if (finalAsset.width) item.width = finalAsset.width;
      if (finalAsset.height) item.height = finalAsset.height;
      if (item.kind !== 'audio' && item.kind !== 'sequence') {
        item.kind = newKind as TimelineItemKind;
      }
    }

    const isFiniteMedia = item.kind !== 'image' && item.kind !== 'svg';
    if (isFiniteMedia) {
      const wasFullUntrimmed =
        (item.srcInFrame ?? 0) === 0 &&
        Math.abs((item.playbackRate ?? 1) - 1) < 1e-4 &&
        prevSrcDur > 0 &&
        Math.abs(prevClipDur - prevSrcDur) <= 2;
      if (syncDuration === 'source' || (syncDuration === 'auto' && wasFullUntrimmed)) {
        item.durationInFrames = newDurationInFrames;
        item.srcInFrame = 0;
      } else {
        const rate = item.playbackRate ?? 1;
        const neededSpan = Math.max(1, Math.round(item.durationInFrames * rate));
        const maxIn = Math.max(0, newDurationInFrames - neededSpan);
        if ((item.srcInFrame ?? 0) > maxIn) {
          item.srcInFrame = maxIn;
        }
      }
    }

    updatedClips.push({
      timelineId: tl.id,
      itemId: item.id,
      track: item.track,
      startFrame: item.startFrame,
      oldDurationInFrames: prevClipDur,
      newDurationInFrames: item.durationInFrames,
    });
  }

  return {
    ok: true,
    scope: effectiveScope,
    assetId: finalAsset.id,
    sourceRevision: finalAsset.sourceRevision ?? null,
    sourceContentHash: finalAsset.sourceContentHash ?? null,
    oldSrc,
    newSrc: finalAsset.src,
    oldDurationInFrames,
    newDurationInFrames,
    durationDeltaFrames: newDurationInFrames - oldDurationInFrames,
    updatedClipCount: updatedClips.length,
    updatedClips,
  };
}
