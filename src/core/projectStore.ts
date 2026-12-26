import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { link, mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectLockInfo, SessionOwner } from './contracts';
import { MetadataIndex } from './metadataIndex';
import {
  resolveDataRoot,
  resolveManagedTestRoot,
  resolveRebuildableCacheRoot,
  resolveUserDataRoot,
  sanitizeId,
} from './paths';
import { createEmptyProjectDoc, parseProjectDoc } from './schema';
import type { ProjectDoc } from './types';

export {
  resolveDataRoot,
  resolveManagedTestRoot,
  resolveRebuildableCacheRoot,
  resolveUserDataRoot,
};

export interface ProjectSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  activeTimelineId: string;
  timelineCount: number;
  mediaCount: number;
  projectDir: string;
  deleted?: boolean;
}

export interface ProjectVersionSummary {
  versionId: string;
  label: string;
  createdAt: string;
  revision: number;
  filePath: string;
}

interface VersionEnvelope {
  versionId: string;
  label: string;
  createdAt: string;
  revision: number;
  doc: ProjectDoc;
}

const MAX_VALIDATED_DOC_CACHE = 16;
const validatedDocCache = new Map<string, { mtimeMs: number; size: number; doc: ProjectDoc }>();
const ensuredProjectDirs = new Set<string>();
const metadataIndexCache = new Map<string, MetadataIndex>();

function getValidatedDocCached(jsonPath: string, mtimeMs: number, size: number): ProjectDoc | null {
  const key = path.resolve(jsonPath);
  const entry = validatedDocCache.get(key);
  if (!entry || entry.mtimeMs !== mtimeMs || entry.size !== size) return null;
  validatedDocCache.delete(key);
  validatedDocCache.set(key, entry);
  return structuredClone(entry.doc);
}

function setValidatedDocCached(jsonPath: string, mtimeMs: number, size: number, doc: ProjectDoc): void {
  const key = path.resolve(jsonPath);
  validatedDocCache.delete(key);
  while (validatedDocCache.size >= MAX_VALIDATED_DOC_CACHE) {
    const oldest = validatedDocCache.keys().next().value;
    if (oldest === undefined) break;
    validatedDocCache.delete(oldest);
  }
  validatedDocCache.set(key, { mtimeMs, size, doc: structuredClone(doc) });
}

function evictProjectCaches(projectId: string, dataDir?: string): void {
  const dir = path.resolve(getProjectDir(projectId, dataDir));
  const jsonKey = path.resolve(getProjectJsonPath(projectId, dataDir));
  const trashJsonKey = path.resolve(getTrashProjectJsonPath(projectId, dataDir));
  validatedDocCache.delete(jsonKey);
  validatedDocCache.delete(trashJsonKey);
  ensuredProjectDirs.delete(dir);
}

export function getMetadataIndex(opts?: { cacheDir?: string; dataDir?: string }): MetadataIndex {
  const cacheDir = resolveRebuildableCacheRoot(opts?.cacheDir, opts?.dataDir);
  const key = path.resolve(cacheDir);
  let idx = metadataIndexCache.get(key);
  if (!idx) {
    idx = new MetadataIndex({ cacheDir, dataDir: opts?.dataDir });
    metadataIndexCache.set(key, idx);
  }
  return idx;
}

function syncProjectToIndex(
  doc: ProjectDoc,
  dataDir?: string,
  opts?: { deleted?: boolean; projectDir?: string },
): void {
  try {
    const dir = opts?.projectDir ?? getProjectDir(doc.id, dataDir);
    getMetadataIndex({ dataDir }).upsertProject(doc, dir, { deleted: opts?.deleted });
  } catch {
    // Cache/index sync must never block authoritative `.zrjd2` project persistence
  }
}

function markProjectDeletedInIndex(
  projectId: string,
  deleted: boolean,
  projectDir?: string,
  dataDir?: string,
): void {
  try {
    getMetadataIndex({ dataDir }).markProjectDeleted(projectId, deleted, projectDir);
  } catch {
    // Non-fatal
  }
}

function removeProjectFromIndex(projectId: string, dataDir?: string): void {
  try {
    getMetadataIndex({ dataDir }).removeProject(projectId);
  } catch {
    // Non-fatal
  }
}

export function getProjectsRoot(dataDir?: string): string {
  return path.join(resolveDataRoot(dataDir), 'projects');
}

export function getTrashRoot(dataDir?: string): string {
  return path.join(getProjectsRoot(dataDir), '.trash');
}

export function getTrashProjectDir(projectId: string, dataDir?: string): string {
  return path.join(getTrashRoot(dataDir), sanitizeId(projectId));
}

export function getTrashProjectJsonPath(projectId: string, dataDir?: string): string {
  return path.join(getTrashProjectDir(projectId, dataDir), 'project.zrjd2.json');
}

export function getProjectDir(projectId: string, dataDir?: string): string {
  return path.join(getProjectsRoot(dataDir), sanitizeId(projectId));
}

export function getProjectJsonPath(projectId: string, dataDir?: string): string {
  return path.join(getProjectDir(projectId, dataDir), 'project.zrjd2.json');
}

export function getProjectMediaDir(projectId: string, dataDir?: string): string {
  return path.join(getProjectDir(projectId, dataDir), 'media');
}

export function getProjectCacheDir(projectId: string, dataDir?: string): string {
  return path.join(getProjectDir(projectId, dataDir), 'cache');
}

export function getProjectVersionsDir(projectId: string, dataDir?: string): string {
  return path.join(getProjectDir(projectId, dataDir), 'versions');
}

export function getProjectLockPath(projectId: string, dataDir?: string): string {
  return path.join(getProjectDir(projectId, dataDir), 'edit.lock');
}

export async function atomicWriteFile(filePath: string, content: string | Uint8Array): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  await writeFile(tmpPath, content, typeof content === 'string' ? 'utf8' : undefined);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rename(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      break;
    }
  }
  await unlink(tmpPath).catch(() => {});
  throw lastErr;
}

export function atomicWriteFileSync(filePath: string, content: string | Uint8Array): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  writeFileSync(tmpPath, content, typeof content === 'string' ? 'utf8' : undefined);
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function ensureProjectDirs(projectId: string, dataDir?: string): Promise<string> {
  const dir = path.resolve(getProjectDir(projectId, dataDir));
  if (ensuredProjectDirs.has(dir) && existsSync(dir)) {
    return dir;
  }
  await Promise.all([
    mkdir(dir, { recursive: true }),
    mkdir(getProjectMediaDir(projectId, dataDir), { recursive: true }),
    mkdir(getProjectCacheDir(projectId, dataDir), { recursive: true }),
    mkdir(getProjectVersionsDir(projectId, dataDir), { recursive: true }),
  ]);
  ensuredProjectDirs.add(dir);
  return dir;
}

export async function createProject(opts: {
  name: string;
  id?: string;
  fps?: number;
  width?: number;
  height?: number;
  dataDir?: string;
}): Promise<ProjectDoc> {
  const id = sanitizeId(opts.id ?? `proj-${randomUUID().slice(0, 8)}`);
  const jsonPath = getProjectJsonPath(id, opts.dataDir);
  if (existsSync(jsonPath)) {
    throw new Error(`工程 "${id}" 已存在。`);
  }
  await ensureProjectDirs(id, opts.dataDir);
  const doc = createEmptyProjectDoc({
    id,
    name: opts.name.trim() || '未命名工程',
    fps: opts.fps,
    width: opts.width,
    height: opts.height,
  });
  await atomicWriteFile(jsonPath, JSON.stringify(doc, null, 2));
  syncProjectToIndex(doc, opts.dataDir);
  return doc;
}

async function renameWithRetry(src: string, dst: string, maxAttempts = 5): Promise<void> {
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

export async function readProject(projectId: string, dataDir?: string): Promise<ProjectDoc> {
  const jsonPath = getProjectJsonPath(projectId, dataDir);
  let st;
  try {
    st = await stat(jsonPath);
  } catch {
    validatedDocCache.delete(path.resolve(jsonPath));
    throw new Error(`工程 "${projectId}" 不存在。`);
  }
  const cached = getValidatedDocCached(jsonPath, st.mtimeMs, st.size);
  if (cached) return cached;
  const raw = await readFile(jsonPath, 'utf8');
  const parsed = parseProjectDoc(JSON.parse(raw));
  setValidatedDocCached(jsonPath, st.mtimeMs, st.size, parsed);
  return parsed;
}

export async function readTrashedProject(projectId: string, dataDir?: string): Promise<ProjectDoc> {
  const jsonPath = getTrashProjectJsonPath(projectId, dataDir);
  let st;
  try {
    st = await stat(jsonPath);
  } catch {
    validatedDocCache.delete(path.resolve(jsonPath));
    throw new Error(`回收站中找不到工程 "${projectId}"。`);
  }
  const cached = getValidatedDocCached(jsonPath, st.mtimeMs, st.size);
  if (cached) return cached;
  const raw = await readFile(jsonPath, 'utf8');
  const parsed = parseProjectDoc(JSON.parse(raw));
  setValidatedDocCached(jsonPath, st.mtimeMs, st.size, parsed);
  return parsed;
}

export async function saveProject(
  doc: ProjectDoc,
  dataDir?: string,
  opts?: { bumpRevision?: boolean; alreadyValidated?: boolean },
): Promise<ProjectDoc> {
  const nextDoc: ProjectDoc = {
    ...doc,
    revision: opts?.bumpRevision === false ? doc.revision : doc.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  const validated = opts?.alreadyValidated === true ? nextDoc : parseProjectDoc(nextDoc);
  await ensureProjectDirs(validated.id, dataDir);
  const jsonPath = getProjectJsonPath(validated.id, dataDir);
  await atomicWriteFile(jsonPath, JSON.stringify(validated, null, 2));
  try {
    const st = await stat(jsonPath);
    setValidatedDocCached(jsonPath, st.mtimeMs, st.size, validated);
  } catch {
    validatedDocCache.delete(path.resolve(jsonPath));
  }
  syncProjectToIndex(validated, dataDir);
  return validated;
}

export async function listProjects(opts?: {
  includeDeleted?: boolean;
  dataDir?: string;
}): Promise<ProjectSummary[]> {
  const root = getProjectsRoot(opts?.dataDir);
  const trashRoot = getTrashRoot(opts?.dataDir);
  const out: ProjectSummary[] = [];
  const seenDirs = new Set<string>();

  // Lockless read-only SQLite query first; never creates/repairs DB or acquires write lock.
  const indexed = getMetadataIndex({ dataDir: opts?.dataDir }).listProjects({
    includeDeleted: opts?.includeDeleted,
  });
  if (indexed) {
    for (const row of indexed) {
      const jsonPath = path.join(row.projectDir, 'project.zrjd2.json');
      if (!existsSync(jsonPath)) continue;
      const resolvedDir = path.resolve(row.projectDir);
      seenDirs.add(resolvedDir);
      out.push({
        id: row.id,
        name: row.name,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        revision: row.revision,
        activeTimelineId: row.activeTimelineId,
        timelineCount: row.timelineCount,
        mediaCount: row.mediaCount,
        projectDir: row.projectDir,
        ...(row.deleted ? { deleted: true } : {}),
      });
    }
  }

  const scanDir = (baseDir: string, deleted: boolean) => {
    if (!existsSync(baseDir)) return;
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!deleted && entry.name.startsWith('.')) continue;
      const dir = path.join(baseDir, entry.name);
      if (seenDirs.has(path.resolve(dir))) continue;
      const jsonPath = path.join(dir, 'project.zrjd2.json');
      if (!existsSync(jsonPath)) continue;
      try {
        const raw = JSON.parse(readFileSync(jsonPath, 'utf8')) as unknown;
        const doc = parseProjectDoc(raw);
        seenDirs.add(path.resolve(dir));
        out.push({
          id: doc.id,
          name: doc.name,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          revision: doc.revision,
          activeTimelineId: doc.activeTimelineId,
          timelineCount: Object.keys(doc.timelines).length,
          mediaCount: Object.keys(doc.media).length,
          projectDir: dir,
          ...(deleted ? { deleted: true } : {}),
        });
      } catch {
        // Skip invalid/corrupt non-zrjd2 directory
      }
    }
  };

  scanDir(root, false);
  if (opts?.includeDeleted) {
    scanDir(trashRoot, true);
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out;
}

export async function deleteProject(
  projectId: string,
  opts?: { hard?: boolean; fromTrash?: boolean; dataDir?: string },
): Promise<void> {
  const id = sanitizeId(projectId);
  const activeDir = getProjectDir(id, opts?.dataDir);
  const trashDir = getTrashProjectDir(id, opts?.dataDir);
  const activeExists = existsSync(activeDir);
  const trashExists = existsSync(trashDir);

  if (opts?.hard) {
    const targetTrash = opts.fromTrash === true || !activeExists;
    if (targetTrash) {
      if (!trashExists) {
        throw new Error(opts.fromTrash ? `回收站中找不到工程 "${id}"。` : `工程 "${id}" 不存在。`);
      }
      await rm(trashDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      evictProjectCaches(id, opts?.dataDir);
      if (!activeExists) {
        removeProjectFromIndex(id, opts?.dataDir);
      } else {
        try {
          const doc = await readProject(id, opts?.dataDir);
          syncProjectToIndex(doc, opts?.dataDir, { deleted: false, projectDir: activeDir });
        } catch {
          // Non-fatal: active project remains authoritative on disk
        }
      }
      return;
    }
    await rm(activeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    evictProjectCaches(id, opts?.dataDir);
    if (!trashExists) {
      removeProjectFromIndex(id, opts?.dataDir);
    } else {
      markProjectDeletedInIndex(id, true, trashDir, opts?.dataDir);
    }
    return;
  }

  if (!activeExists) {
    if (trashExists) {
      throw new Error(`工程 "${id}" 已在回收站中。`);
    }
    throw new Error(`工程 "${id}" 不存在。`);
  }
  const trashRoot = getTrashRoot(opts?.dataDir);
  await mkdir(trashRoot, { recursive: true });
  if (trashExists) {
    await rm(trashDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  await renameWithRetry(activeDir, trashDir);
  evictProjectCaches(id, opts?.dataDir);
  markProjectDeletedInIndex(id, true, trashDir, opts?.dataDir);
}

export async function restoreProject(
  projectId: string,
  dataDir?: string,
): Promise<ProjectDoc> {
  const id = sanitizeId(projectId);
  const trashDir = getTrashProjectDir(id, dataDir);
  const dstDir = getProjectDir(id, dataDir);
  if (!existsSync(trashDir)) {
    throw new Error(`回收站中找不到工程 "${id}"。`);
  }
  if (existsSync(dstDir)) {
    throw new Error(`工程 "${id}" 已存在，无法还原。`);
  }
  await mkdir(path.dirname(dstDir), { recursive: true });
  await renameWithRetry(trashDir, dstDir);
  evictProjectCaches(id, dataDir);
  const doc = await readProject(id, dataDir);
  syncProjectToIndex(doc, dataDir, { deleted: false, projectDir: dstDir });
  return doc;
}

export async function renameProject(
  projectId: string,
  newName: string,
  dataDir?: string,
): Promise<ProjectDoc> {
  const doc = await readProject(projectId, dataDir);
  const trimmed = newName.trim();
  if (!trimmed) throw new Error('工程名称不能为空。');
  return saveProject({ ...doc, name: trimmed }, dataDir);
}

async function copyDirRecursive(src: string, dst: string): Promise<void> {
  await mkdir(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(s, d);
    } else if (entry.isFile()) {
      await writeFile(d, await readFile(s));
    }
  }
}

export async function duplicateProject(
  projectId: string,
  opts?: { newName?: string; newId?: string; dataDir?: string },
): Promise<ProjectDoc> {
  const srcDoc = await readProject(projectId, opts?.dataDir);
  const newId = sanitizeId(opts?.newId ?? `${srcDoc.id}-copy-${randomUUID().slice(0, 6)}`);
  const dstDir = getProjectDir(newId, opts?.dataDir);
  if (existsSync(dstDir)) {
    throw new Error(`目标工程 "${newId}" 已存在。`);
  }
  await ensureProjectDirs(newId, opts?.dataDir);
  const srcMediaDir = getProjectMediaDir(srcDoc.id, opts?.dataDir);
  if (existsSync(srcMediaDir)) {
    await copyDirRecursive(srcMediaDir, getProjectMediaDir(newId, opts?.dataDir));
  }
  const now = new Date().toISOString();
  const cloned: ProjectDoc = {
    ...structuredClone(srcDoc),
    id: newId,
    name: opts?.newName?.trim() || `${srcDoc.name} (副本)`,
    createdAt: now,
    updatedAt: now,
    revision: 0,
  };
  const validated = parseProjectDoc(cloned);
  await atomicWriteFile(
    getProjectJsonPath(newId, opts?.dataDir),
    JSON.stringify(validated, null, 2),
  );
  syncProjectToIndex(validated, opts?.dataDir);
  return validated;
}

// ── Named Version Snapshots ──────────────────────────────────────────────────

export async function createVersionSnapshot(
  projectId: string,
  label: string,
  dataDir?: string,
): Promise<ProjectVersionSummary> {
  const doc = await readProject(projectId, dataDir);
  const versionsDir = getProjectVersionsDir(projectId, dataDir);
  await mkdir(versionsDir, { recursive: true });
  const createdAt = new Date().toISOString();
  const versionId = `v${doc.revision}-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const filePath = path.join(versionsDir, `${versionId}.json`);
  const envelope: VersionEnvelope = {
    versionId,
    label: label.trim() || `版本 r${doc.revision}`,
    createdAt,
    revision: doc.revision,
    doc,
  };
  await atomicWriteFile(filePath, JSON.stringify(envelope, null, 2));
  return {
    versionId,
    label: envelope.label,
    createdAt,
    revision: envelope.revision,
    filePath,
  };
}

export async function listVersionSnapshots(
  projectId: string,
  dataDir?: string,
): Promise<ProjectVersionSummary[]> {
  const versionsDir = getProjectVersionsDir(projectId, dataDir);
  if (!existsSync(versionsDir)) return [];
  const list: ProjectVersionSummary[] = [];
  for (const entry of readdirSync(versionsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const filePath = path.join(versionsDir, entry.name);
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as VersionEnvelope;
      list.push({
        versionId: parsed.versionId,
        label: parsed.label,
        createdAt: parsed.createdAt,
        revision: parsed.revision,
        filePath,
      });
    } catch {
      // ignore corrupt snapshot
    }
  }
  list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return list;
}

export async function restoreVersionSnapshot(
  projectId: string,
  versionId: string,
  dataDir?: string,
): Promise<ProjectDoc> {
  const safeVid = sanitizeId(versionId);
  const filePath = path.join(getProjectVersionsDir(projectId, dataDir), `${safeVid}.json`);
  if (!existsSync(filePath)) {
    throw new Error(`版本快照 "${versionId}" 不存在。`);
  }
  const envelope = JSON.parse(await readFile(filePath, 'utf8')) as VersionEnvelope;
  const current = await readProject(projectId, dataDir);
  const restored: ProjectDoc = {
    ...parseProjectDoc(envelope.doc),
    id: current.id,
    revision: current.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  const jsonPath = getProjectJsonPath(current.id, dataDir);
  await atomicWriteFile(jsonPath, JSON.stringify(restored, null, 2));
  try {
    const st = await stat(jsonPath);
    setValidatedDocCached(jsonPath, st.mtimeMs, st.size, restored);
  } catch {
    validatedDocCache.delete(path.resolve(jsonPath));
  }
  syncProjectToIndex(restored, dataDir);
  return restored;
}

// ── Undo / Redo History Stack ────────────────────────────────────────────────

export class ProjectHistoryStack {
  private readonly maxEntries: number;
  private undoStack: ProjectDoc[] = [];
  private redoStack: ProjectDoc[] = [];
  private lastCoalesceKey: string | null = null;
  private lastPushAt = 0;

  constructor(maxEntries = 100) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  pushSnapshot(previousDoc: ProjectDoc, coalesceKey?: string, coalesceWindowMs = 1000): void {
    const now = Date.now();
    if (
      coalesceKey &&
      this.undoStack.length > 0 &&
      this.lastCoalesceKey === coalesceKey &&
      now - this.lastPushAt <= coalesceWindowMs
    ) {
      this.lastPushAt = now;
      this.redoStack = [];
      return;
    }
    this.undoStack.push(structuredClone(previousDoc));
    if (this.undoStack.length > this.maxEntries) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    this.lastCoalesceKey = coalesceKey ?? null;
    this.lastPushAt = coalesceKey ? now : 0;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(currentDoc: ProjectDoc): ProjectDoc | null {
    this.lastCoalesceKey = null;
    this.lastPushAt = 0;
    const prev = this.undoStack.pop();
    if (!prev) return null;
    this.redoStack.push(structuredClone(currentDoc));
    return {
      ...structuredClone(prev),
      revision: currentDoc.revision + 1,
      updatedAt: new Date().toISOString(),
    };
  }

  redo(currentDoc: ProjectDoc): ProjectDoc | null {
    this.lastCoalesceKey = null;
    this.lastPushAt = 0;
    const next = this.redoStack.pop();
    if (!next) return null;
    this.undoStack.push(structuredClone(currentDoc));
    return {
      ...structuredClone(next),
      revision: currentDoc.revision + 1,
      updatedAt: new Date().toISOString(),
    };
  }

  stats(): { undoDepth: number; redoDepth: number } {
    return { undoDepth: this.undoStack.length, redoDepth: this.redoStack.length };
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.lastCoalesceKey = null;
    this.lastPushAt = 0;
  }
}

// ── Single-Writer Lock Manager (edit.lock) ───────────────────────────────────

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export async function readProjectLock(
  projectId: string,
  dataDir?: string,
): Promise<ProjectLockInfo | null> {
  const lockPath = getProjectLockPath(projectId, dataDir);
  if (!existsSync(lockPath)) return null;
  try {
    const raw = JSON.parse(await readFile(lockPath, 'utf8')) as Partial<ProjectLockInfo>;
    if (
      typeof raw.sessionId === 'string' &&
      typeof raw.pid === 'number' &&
      typeof raw.owner === 'string' &&
      typeof raw.acquiredAt === 'string'
    ) {
      return raw as ProjectLockInfo;
    }
    return null;
  } catch {
    return null;
  }
}

export async function acquireProjectLock(
  projectId: string,
  opts: {
    owner: SessionOwner;
    sessionId: string;
    pid?: number;
    recoverStale?: boolean;
    dataDir?: string;
    skipFsync?: boolean;
  },
): Promise<ProjectLockInfo> {
  const dir = getProjectDir(projectId, opts.dataDir);
  if (!ensuredProjectDirs.has(path.resolve(dir)) || !existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }
  const lockPath = getProjectLockPath(projectId, opts.dataDir);
  const info: ProjectLockInfo = {
    owner: opts.owner,
    sessionId: opts.sessionId,
    pid: opts.pid ?? process.pid,
    acquiredAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const tmpPath = `${lockPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      const handle = await open(tmpPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify(info, null, 2), 'utf8');
        if (!opts.skipFsync) {
          await handle.sync();
        }
      } finally {
        await handle.close();
      }
      await link(tmpPath, lockPath);
      return info;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      const existing = await readProjectLock(projectId, opts.dataDir);
      if (existing && existing.sessionId === opts.sessionId) {
        return existing;
      }
      let stale = false;
      if (existing) {
        stale = !isPidAlive(existing.pid);
      } else {
        try {
          const st = await stat(lockPath);
          // Only treat a 0-byte/corrupt leftover as stale after 2s, never during a sub-ms race.
          stale = Date.now() - st.mtimeMs > 2000;
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
            continue;
          }
        }
      }
      if (stale && opts.recoverStale !== false) {
        // Coordinate stale lock removal with a short-lived GC guard so two racers
        // cannot delete each other's freshly acquired live lock.
        const gcPath = `${lockPath}.gc`;
        let gcAcquired = false;
        try {
          const gcHandle = await open(gcPath, 'wx');
          gcAcquired = true;
          await gcHandle.close();
        } catch {
          try {
            const gcStat = await stat(gcPath);
            if (Date.now() - gcStat.mtimeMs > 5000) {
              await unlink(gcPath).catch(() => {});
            }
          } catch {
            // ignore
          }
        }
        if (gcAcquired) {
          try {
            const recheck = await readProjectLock(projectId, opts.dataDir);
            const stillStale = recheck
              ? existing
                ? recheck.sessionId === existing.sessionId && !isPidAlive(recheck.pid)
                : !isPidAlive(recheck.pid)
              : !existing;
            if (stillStale) {
              await unlink(lockPath).catch(() => {});
            }
          } finally {
            await unlink(gcPath).catch(() => {});
          }
        } else {
          await new Promise((r) => setTimeout(r, 15));
        }
        continue;
      }
      const holderDesc = existing
        ? `owner=${existing.owner}, sessionId=${existing.sessionId}, pid=${existing.pid}`
        : 'corrupt/initializing lock (<2s)';
      throw new Error(`工程 "${projectId}" 正在被其他写入会话锁定 (${holderDesc})。`);
    } finally {
      await unlink(tmpPath).catch(() => {});
    }
  }
  throw new Error(`无法获取工程 "${projectId}" 写入锁。`);
}

export async function releaseProjectLock(
  projectId: string,
  sessionId: string,
  dataDir?: string,
): Promise<boolean> {
  const lockPath = getProjectLockPath(projectId, dataDir);
  if (!existsSync(lockPath)) return false;
  const existing = await readProjectLock(projectId, dataDir);
  if (existing && existing.sessionId !== sessionId) {
    return false;
  }
  await unlink(lockPath).catch(() => {});
  return true;
}

export async function recoverProjectLock(
  projectId: string,
  opts?: { force?: boolean; dataDir?: string },
): Promise<{ recovered: boolean; previousLock: ProjectLockInfo | null; reason: string }> {
  const lockPath = getProjectLockPath(projectId, opts?.dataDir);
  if (!existsSync(lockPath)) {
    return { recovered: false, previousLock: null, reason: 'no-lock' };
  }
  const existing = await readProjectLock(projectId, opts?.dataDir);
  if (!existing) {
    await unlink(lockPath).catch(() => {});
    return { recovered: true, previousLock: null, reason: 'corrupt-lock-removed' };
  }
  const alive = isPidAlive(existing.pid);
  if (alive && !opts?.force) {
    return { recovered: false, previousLock: existing, reason: 'pid-alive' };
  }
  await unlink(lockPath).catch(() => {});
  return {
    recovered: true,
    previousLock: existing,
    reason: alive ? 'forced' : 'stale-pid',
  };
}

export function getProjectDirStats(projectId: string, dataDir?: string): { exists: boolean; mtimeMs: number } {
  const p = getProjectJsonPath(projectId, dataDir);
  if (!existsSync(p)) return { exists: false, mtimeMs: 0 };
  return { exists: true, mtimeMs: statSync(p).mtimeMs };
}

/**
 * Startup cleanup for orphan `.tmp-*` / `edit.lock.tmp.*` files across project dirs and rebuildable cache pools.
 */
export async function cleanupOrphanTempFiles(opts?: {
  dataDir?: string;
  cacheDir?: string;
  maxAgeMs?: number;
}): Promise<{ removed: number; paths: string[] }> {
  const maxAgeMs = opts?.maxAgeMs ?? 5 * 60 * 1000;
  const now = Date.now();
  const removedPaths: string[] = [];

  const isOrphanTmpName = (name: string): boolean =>
    name.startsWith('.tmp-') ||
    name.startsWith('edit.lock.tmp.') ||
    /\.tmp(?:-[^.]+)?\.[^.]+$/i.test(name) ||
    /\.tmp$/i.test(name);

  const sweepDir = async (dir: string, maxDepth: number): Promise<void> => {
    if (maxDepth < 0 || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await sweepDir(full, maxDepth - 1);
      } else if (ent.isFile() && isOrphanTmpName(ent.name)) {
        try {
          const st = await stat(full);
          if (now - st.mtimeMs >= maxAgeMs) {
            await unlink(full);
            removedPaths.push(full);
          }
        } catch {
          // ignore locked/already removed file
        }
      }
    }
  };

  const projectsRoot = getProjectsRoot(opts?.dataDir);
  const cacheRoot = resolveRebuildableCacheRoot(opts?.cacheDir, opts?.dataDir);
  await Promise.all([
    sweepDir(projectsRoot, 2),
    sweepDir(path.join(cacheRoot, 'proxies'), 1),
    sweepDir(path.join(cacheRoot, 'filmstrips'), 1),
    sweepDir(path.join(cacheRoot, 'waveforms'), 1),
    sweepDir(path.join(cacheRoot, 'image-compat'), 1),
  ]);

  return { removed: removedPaths.length, paths: removedPaths };
}
