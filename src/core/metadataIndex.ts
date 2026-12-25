import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveRebuildableCacheRoot } from './paths';
import { parseProjectDoc } from './schema';
import type { ProjectDoc } from './types';

export interface IndexedProjectRow {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  activeTimelineId: string;
  timelineCount: number;
  mediaCount: number;
  projectDir: string;
  deleted: boolean;
  indexedAt: string;
}

export interface IndexedMediaAssetRow {
  projectId: string;
  assetId: string;
  kind: string;
  name: string;
  src: string;
  originalFilePath?: string;
  sha256?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  sizeBytes?: number;
  updatedAt: string;
}

export interface CacheEntryRecord {
  cacheKey: string;
  pool: 'proxies' | 'filmstrips' | 'waveforms' | 'image-compat' | string;
  projectId?: string;
  assetId?: string;
  filePath: string;
  sizeBytes: number;
  lastAccessMs: number;
  updatedAt?: string;
}

export interface ExportJobRecord {
  jobId: string;
  projectId: string;
  timelineId: string;
  status: string;
  outputPath: string;
  format?: string;
  progress: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MetadataIndexOptions {
  dbPath?: string;
  cacheDir?: string;
  dataDir?: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL,
  active_timeline_id TEXT NOT NULL,
  timeline_count INTEGER NOT NULL,
  media_count INTEGER NOT NULL,
  project_dir TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_assets (
  project_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  src TEXT NOT NULL,
  original_file_path TEXT,
  sha256 TEXT,
  duration_sec REAL,
  width INTEGER,
  height INTEGER,
  fps REAL,
  size_bytes INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, asset_id)
);

CREATE TABLE IF NOT EXISTS cache_entries (
  cache_key TEXT PRIMARY KEY,
  pool TEXT NOT NULL,
  project_id TEXT,
  asset_id TEXT,
  file_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  last_access_ms INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS export_jobs (
  job_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  timeline_id TEXT NOT NULL,
  status TEXT NOT NULL,
  output_path TEXT NOT NULL,
  format TEXT,
  progress REAL NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_projects_updated_at ON projects(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_assets_project ON media_assets(project_id);
CREATE INDEX IF NOT EXISTS idx_cache_entries_pool ON cache_entries(pool, last_access_ms);
CREATE INDEX IF NOT EXISTS idx_export_jobs_project ON export_jobs(project_id, updated_at DESC);
`;

function isCorruptionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  const code = (err as { errcode?: number; code?: string })?.code ?? '';
  return (
    msg.includes('not a database') ||
    msg.includes('malformed') ||
    msg.includes('corrupt') ||
    msg.includes('sqlite_notadb') ||
    msg.includes('sqlite_corrupt') ||
    code === 'ERR_SQLITE_ERROR'
  );
}

function unlinkIfExists(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // ignore unlink failure
  }
}

export function resolveMetadataIndexPath(opts?: MetadataIndexOptions): string {
  if (opts?.dbPath) return path.resolve(opts.dbPath);
  return path.join(resolveRebuildableCacheRoot(opts?.cacheDir, opts?.dataDir), 'metadata-index.sqlite');
}

const initializedDbPaths = new Set<string>();
const lastMediaFingerprintByProject = new Map<string, { dbPath: string; fp: string }>();

function fnv1aStr(hash: number, str: string): number {
  let h = hash >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= 0xff;
  return Math.imul(h, 0x01000193) >>> 0;
}

function computeMediaPoolFingerprint(mediaList: ProjectDoc['media'][string][]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (const a of mediaList) {
    const s = `${a.id}|${a.kind}|${a.name}|${a.src}|${a.originalFilePath ?? ''}|${a.sourceContentHash ?? ''}|${a.durationInFrames}|${a.width ?? ''}|${a.height ?? ''}|${a.fps ?? ''}|${a.sourceSize ?? ''}`;
    h1 = fnv1aStr(h1, s);
    h2 = fnv1aStr(h2 ^ s.length, s);
  }
  return `${mediaList.length}:${h1.toString(16)}-${h2.toString(16)}`;
}

export class MetadataIndex {
  readonly dbPath: string;

  constructor(opts?: MetadataIndexOptions) {
    this.dbPath = resolveMetadataIndexPath(opts);
  }

  private removeDbFiles(): void {
    initializedDbPaths.delete(this.dbPath);
    for (const [pid, entry] of lastMediaFingerprintByProject.entries()) {
      if (entry.dbPath === this.dbPath) lastMediaFingerprintByProject.delete(pid);
    }
    unlinkIfExists(this.dbPath);
    unlinkIfExists(`${this.dbPath}-wal`);
    unlinkIfExists(`${this.dbPath}-shm`);
    unlinkIfExists(`${this.dbPath}-journal`);
  }

  private configureAndInitWritable(db: DatabaseSync, forceSchema: boolean): void {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
    `);
    if (forceSchema || !initializedDbPaths.has(this.dbPath)) {
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec(SCHEMA_SQL);
      initializedDbPaths.add(this.dbPath);
    }
  }

  /**
   * Opens a writable SQLite connection with WAL mode, busy_timeout=5000, synchronous=NORMAL.
   * If the database file is corrupt, deletes and recreates it automatically.
   */
  openWritable(): DatabaseSync {
    const dbExists = existsSync(this.dbPath);
    if (!dbExists) {
      initializedDbPaths.delete(this.dbPath);
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    const needSchema = !dbExists || !initializedDbPaths.has(this.dbPath);
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.dbPath, { timeout: 5000 });
      this.configureAndInitWritable(db, needSchema);
      return db;
    } catch (err) {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
      if (!isCorruptionError(err)) {
        throw err;
      }
      this.removeDbFiles();
      const rebuilt = new DatabaseSync(this.dbPath, { timeout: 5000 });
      try {
        this.configureAndInitWritable(rebuilt, true);
        return rebuilt;
      } catch (rebuildErr) {
        try {
          rebuilt.close();
        } catch {
          // ignore
        }
        throw rebuildErr;
      }
    }
  }

  /**
   * Opens a strictly lockless read-only SQLite connection (`{ readOnly: true }`).
   * Never acquires a write lock and never creates or rebuilds the database if missing or corrupt.
   * Returns `null` when the index does not exist or cannot be read cleanly.
   */
  openReadOnly(): DatabaseSync | null {
    if (!existsSync(this.dbPath)) {
      return null;
    }
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true, timeout: 1000 });
      const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'")
        .get() as { name?: string } | undefined;
      if (!row?.name) {
        db.close();
        return null;
      }
      return db;
    } catch {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
      return null;
    }
  }

  private withWrite<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.openWritable();
    try {
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  private withRead<T>(fn: (db: DatabaseSync) => T): T | null {
    const db = this.openReadOnly();
    if (!db) return null;
    try {
      return fn(db);
    } catch {
      return null;
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  upsertProject(doc: ProjectDoc, projectDir: string, opts?: { deleted?: boolean }): void {
    const now = new Date().toISOString();
    const deletedInt = opts?.deleted ? 1 : 0;
    const timelineCount = Object.keys(doc.timelines).length;
    const mediaList = Object.values(doc.media);
    const mediaCount = mediaList.length;
    const nextMediaFp = computeMediaPoolFingerprint(mediaList);
    const prevFp = lastMediaFingerprintByProject.get(doc.id);
    const mediaUnchanged = Boolean(prevFp && prevFp.dbPath === this.dbPath && prevFp.fp === nextMediaFp);

    const runUpsert = (db: DatabaseSync) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          `INSERT INTO projects (
            id, name, created_at, updated_at, revision, active_timeline_id,
            timeline_count, media_count, project_dir, deleted, indexed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            revision = excluded.revision,
            active_timeline_id = excluded.active_timeline_id,
            timeline_count = excluded.timeline_count,
            media_count = excluded.media_count,
            project_dir = excluded.project_dir,
            deleted = excluded.deleted,
            indexed_at = excluded.indexed_at`,
        ).run(
          doc.id,
          doc.name,
          doc.createdAt,
          doc.updatedAt,
          doc.revision,
          doc.activeTimelineId,
          timelineCount,
          mediaCount,
          path.resolve(projectDir),
          deletedInt,
          now,
        );

        if (!mediaUnchanged) {
          db.prepare('DELETE FROM media_assets WHERE project_id = ?').run(doc.id);
          const insertAsset = db.prepare(
            `INSERT INTO media_assets (
              project_id, asset_id, kind, name, src, original_file_path,
              sha256, duration_sec, width, height, fps, size_bytes, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const asset of mediaList) {
            const durationSec =
              typeof asset.fps === 'number' && asset.fps > 0
                ? asset.durationInFrames / asset.fps
                : null;
            insertAsset.run(
              doc.id,
              asset.id,
              asset.kind,
              asset.name,
              asset.src,
              asset.originalFilePath ?? null,
              asset.sourceContentHash ?? null,
              durationSec,
              typeof asset.width === 'number' ? asset.width : null,
              typeof asset.height === 'number' ? asset.height : null,
              typeof asset.fps === 'number' ? asset.fps : null,
              typeof asset.sourceSize === 'number' ? asset.sourceSize : null,
              now,
            );
          }
        }

        db.exec('COMMIT');
        lastMediaFingerprintByProject.set(doc.id, { dbPath: this.dbPath, fp: nextMediaFp });
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    };

    try {
      this.withWrite(runUpsert);
    } catch (err) {
      if (isCorruptionError(err)) {
        initializedDbPaths.delete(this.dbPath);
        lastMediaFingerprintByProject.delete(doc.id);
        this.withWrite(runUpsert);
        return;
      }
      throw err;
    }
  }

  markProjectDeleted(projectId: string, deleted: boolean, projectDir?: string): void {
    const now = new Date().toISOString();
    this.withWrite((db) => {
      if (projectDir) {
        db.prepare(
          'UPDATE projects SET deleted = ?, project_dir = ?, indexed_at = ? WHERE id = ?',
        ).run(deleted ? 1 : 0, path.resolve(projectDir), now, projectId);
      } else {
        db.prepare('UPDATE projects SET deleted = ?, indexed_at = ? WHERE id = ?').run(
          deleted ? 1 : 0,
          now,
          projectId,
        );
      }
    });
  }

  removeProject(projectId: string): void {
    lastMediaFingerprintByProject.delete(projectId);
    this.withWrite((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM media_assets WHERE project_id = ?').run(projectId);
        db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    });
  }

  listProjects(opts?: { includeDeleted?: boolean }): IndexedProjectRow[] | null {
    return this.withRead((db) => {
      const sql = opts?.includeDeleted
        ? 'SELECT id, name, created_at, updated_at, revision, active_timeline_id, timeline_count, media_count, project_dir, deleted, indexed_at FROM projects ORDER BY updated_at DESC'
        : 'SELECT id, name, created_at, updated_at, revision, active_timeline_id, timeline_count, media_count, project_dir, deleted, indexed_at FROM projects WHERE deleted = 0 ORDER BY updated_at DESC';
      const rows = db.prepare(sql).all() as Array<{
        id: string;
        name: string;
        created_at: string;
        updated_at: string;
        revision: number;
        active_timeline_id: string;
        timeline_count: number;
        media_count: number;
        project_dir: string;
        deleted: number;
        indexed_at: string;
      }>;
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        revision: r.revision,
        activeTimelineId: r.active_timeline_id,
        timelineCount: r.timeline_count,
        mediaCount: r.media_count,
        projectDir: r.project_dir,
        deleted: r.deleted !== 0,
        indexedAt: r.indexed_at,
      }));
    });
  }

  queryMediaAssets(projectId: string): IndexedMediaAssetRow[] | null {
    return this.withRead((db) => {
      const rows = db
        .prepare(
          'SELECT project_id, asset_id, kind, name, src, original_file_path, sha256, duration_sec, width, height, fps, size_bytes, updated_at FROM media_assets WHERE project_id = ? ORDER BY asset_id ASC',
        )
        .all(projectId) as Array<{
        project_id: string;
        asset_id: string;
        kind: string;
        name: string;
        src: string;
        original_file_path: string | null;
        sha256: string | null;
        duration_sec: number | null;
        width: number | null;
        height: number | null;
        fps: number | null;
        size_bytes: number | null;
        updated_at: string;
      }>;
      return rows.map((r) => ({
        projectId: r.project_id,
        assetId: r.asset_id,
        kind: r.kind,
        name: r.name,
        src: r.src,
        ...(r.original_file_path ? { originalFilePath: r.original_file_path } : {}),
        ...(r.sha256 ? { sha256: r.sha256 } : {}),
        ...(typeof r.duration_sec === 'number' ? { durationSec: r.duration_sec } : {}),
        ...(typeof r.width === 'number' ? { width: r.width } : {}),
        ...(typeof r.height === 'number' ? { height: r.height } : {}),
        ...(typeof r.fps === 'number' ? { fps: r.fps } : {}),
        ...(typeof r.size_bytes === 'number' ? { sizeBytes: r.size_bytes } : {}),
        updatedAt: r.updated_at,
      }));
    });
  }

  upsertCacheEntry(entry: CacheEntryRecord): void {
    const now = entry.updatedAt ?? new Date().toISOString();
    this.withWrite((db) => {
      db.prepare(
        `INSERT INTO cache_entries (
          cache_key, pool, project_id, asset_id, file_path, size_bytes, last_access_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          pool = excluded.pool,
          project_id = excluded.project_id,
          asset_id = excluded.asset_id,
          file_path = excluded.file_path,
          size_bytes = excluded.size_bytes,
          last_access_ms = excluded.last_access_ms,
          updated_at = excluded.updated_at`,
      ).run(
        entry.cacheKey,
        entry.pool,
        entry.projectId ?? null,
        entry.assetId ?? null,
        entry.filePath,
        Math.max(0, Math.round(entry.sizeBytes)),
        Math.max(0, Math.round(entry.lastAccessMs)),
        now,
      );
    });
  }

  removeCacheEntry(cacheKey: string): void {
    this.withWrite((db) => {
      db.prepare('DELETE FROM cache_entries WHERE cache_key = ?').run(cacheKey);
    });
  }

  listCacheEntries(pool?: string): CacheEntryRecord[] | null {
    return this.withRead((db) => {
      const rows = (
        pool
          ? db
              .prepare(
                'SELECT cache_key, pool, project_id, asset_id, file_path, size_bytes, last_access_ms, updated_at FROM cache_entries WHERE pool = ? ORDER BY last_access_ms ASC',
              )
              .all(pool)
          : db
              .prepare(
                'SELECT cache_key, pool, project_id, asset_id, file_path, size_bytes, last_access_ms, updated_at FROM cache_entries ORDER BY last_access_ms ASC',
              )
              .all()
      ) as Array<{
        cache_key: string;
        pool: string;
        project_id: string | null;
        asset_id: string | null;
        file_path: string;
        size_bytes: number;
        last_access_ms: number;
        updated_at: string;
      }>;
      return rows.map((r) => ({
        cacheKey: r.cache_key,
        pool: r.pool,
        ...(r.project_id ? { projectId: r.project_id } : {}),
        ...(r.asset_id ? { assetId: r.asset_id } : {}),
        filePath: r.file_path,
        sizeBytes: r.size_bytes,
        lastAccessMs: r.last_access_ms,
        updatedAt: r.updated_at,
      }));
    });
  }

  upsertExportJob(job: ExportJobRecord): void {
    this.withWrite((db) => {
      db.prepare(
        `INSERT INTO export_jobs (
          job_id, project_id, timeline_id, status, output_path, format, progress, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET
          project_id = excluded.project_id,
          timeline_id = excluded.timeline_id,
          status = excluded.status,
          output_path = excluded.output_path,
          format = excluded.format,
          progress = excluded.progress,
          error = excluded.error,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at`,
      ).run(
        job.jobId,
        job.projectId,
        job.timelineId,
        job.status,
        job.outputPath,
        job.format ?? null,
        job.progress,
        job.error ?? null,
        job.createdAt,
        job.updatedAt,
      );
    });
  }

  getExportJob(jobId: string): ExportJobRecord | null {
    return this.withRead((db) => {
      const r = db
        .prepare(
          'SELECT job_id, project_id, timeline_id, status, output_path, format, progress, error, created_at, updated_at FROM export_jobs WHERE job_id = ?',
        )
        .get(jobId) as
        | {
            job_id: string;
            project_id: string;
            timeline_id: string;
            status: string;
            output_path: string;
            format: string | null;
            progress: number;
            error: string | null;
            created_at: string;
            updated_at: string;
          }
        | undefined;
      if (!r) return null;
      return {
        jobId: r.job_id,
        projectId: r.project_id,
        timelineId: r.timeline_id,
        status: r.status,
        outputPath: r.output_path,
        ...(r.format ? { format: r.format } : {}),
        progress: r.progress,
        ...(r.error ? { error: r.error } : {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  }

  listExportJobs(opts?: {
    projectId?: string;
    status?: string;
    limit?: number;
  }): ExportJobRecord[] | null {
    return this.withRead((db) => {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (opts?.projectId) {
        clauses.push('project_id = ?');
        params.push(opts.projectId);
      }
      if (opts?.status) {
        clauses.push('status = ?');
        params.push(opts.status);
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limitSql =
        typeof opts?.limit === 'number' && opts.limit > 0
          ? `LIMIT ${Math.min(1000, Math.round(opts.limit))}`
          : '';
      const rows = db
        .prepare(
          `SELECT job_id, project_id, timeline_id, status, output_path, format, progress, error, created_at, updated_at FROM export_jobs ${whereSql} ORDER BY updated_at DESC ${limitSql}`,
        )
        .all(...params) as Array<{
        job_id: string;
        project_id: string;
        timeline_id: string;
        status: string;
        output_path: string;
        format: string | null;
        progress: number;
        error: string | null;
        created_at: string;
        updated_at: string;
      }>;
      return rows.map((r) => ({
        jobId: r.job_id,
        projectId: r.project_id,
        timelineId: r.timeline_id,
        status: r.status,
        outputPath: r.output_path,
        ...(r.format ? { format: r.format } : {}),
        progress: r.progress,
        ...(r.error ? { error: r.error } : {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
    });
  }

  /**
   * Explicitly rebuilds the project index from disk `.zrjd2` files.
   * Must ONLY be called on an explicit write/repair path—never from read-only queries.
   */
  rebuildFromDisk(projectsRoot: string, opts?: { includeTrash?: boolean }): number {
    let count = 0;
    const entries: Array<{ doc: ProjectDoc; dir: string; deleted: boolean }> = [];

    const scan = (baseDir: string, deleted: boolean) => {
      if (!existsSync(baseDir)) return;
      for (const ent of readdirSync(baseDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (!deleted && ent.name.startsWith('.')) continue;
        const dir = path.join(baseDir, ent.name);
        const jsonPath = path.join(dir, 'project.zrjd2.json');
        if (!existsSync(jsonPath)) continue;
        try {
          const doc = parseProjectDoc(JSON.parse(readFileSync(jsonPath, 'utf8')));
          entries.push({ doc, dir, deleted });
        } catch {
          // ignore invalid project json
        }
      }
    };

    scan(projectsRoot, false);
    if (opts?.includeTrash !== false) {
      scan(path.join(projectsRoot, '.trash'), true);
    }

    this.withWrite((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('DELETE FROM media_assets; DELETE FROM projects;');
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    });

    for (const item of entries) {
      this.upsertProject(item.doc, item.dir, { deleted: item.deleted });
      count += 1;
    }
    return count;
  }
}
