import { createHash } from 'node:crypto';
import { createReadStream, existsSync, watch, type Dirent, type FSWatcher } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DirectoryWatchRule, WatchImportEvent } from '../src/core/contracts';
import { atomicWriteFile, readProject, resolveUserDataRoot } from '../src/core/projectStore';
import { getPlatformAdapter } from '../src/platform/index';
import type { SessionEngine } from '../src/server/SessionEngine';

const WATCH_SUPPORTED_EXTS = new Set([
  '.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v',
  '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif',
  '.gif', '.svg',
  '.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg', '.opus',
]);

const IGNORED_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv']);
const STREAM_HASH_MAX_BYTES = 32 * 1024 * 1024;

function streamSha1Hex(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha1');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => {
      stream.destroy();
      reject(err);
    });
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function normalizeWatchRules(rawRules: readonly Partial<DirectoryWatchRule>[]): DirectoryWatchRule[] {
  const adapter = getPlatformAdapter();
  const seenIds = new Set<string>();
  const out: DirectoryWatchRule[] = [];
  for (const r of rawRules) {
    if (!r || typeof r !== 'object') continue;
    const rawDir = typeof r.dirPath === 'string' ? r.dirPath.trim() : '';
    const projectId = typeof r.projectId === 'string' ? r.projectId.trim() : '';
    if (!rawDir || !projectId) continue;
    const id =
      typeof r.id === 'string' && r.id.trim() && !seenIds.has(r.id.trim())
        ? r.id.trim()
        : `watch-${out.length + 1}-${createHash('sha1').update(`${projectId}|${rawDir}`).digest('hex').slice(0, 8)}`;
    seenIds.add(id);
    out.push({
      id,
      dirPath: adapter.normalizePath(rawDir),
      projectId,
      ...(typeof r.folderName === 'string' && r.folderName.trim() ? { folderName: r.folderName.trim() } : {}),
      enabled: r.enabled !== false,
      recursive: r.recursive !== false,
    });
  }
  return out;
}

export interface DirectoryWatchControllerOptions {
  dataDir?: string;
  sessionEngine: SessionEngine;
  persistFilePath?: string;
  debounceMs?: number;
  onWatchEvent?: (event: WatchImportEvent) => void;
}

interface ActiveWatchHandle {
  rule: DirectoryWatchRule;
  watchers: FSWatcher[];
  watchedDirs: Set<string>;
  usesNativeRecursive: boolean;
  pendingFiles: Set<string>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  rescanTimer: ReturnType<typeof setTimeout> | null;
}

export class DirectoryWatchController {
  private readonly dataDir: string;
  private readonly persistFilePath: string;
  private readonly sessionEngine: SessionEngine;
  private readonly debounceMs: number;
  private readonly onWatchEvent?: (event: WatchImportEvent) => void;

  private rules: DirectoryWatchRule[] = [];
  private readonly activeWatchers = new Map<string, ActiveWatchHandle>();
  private readonly seenKeys = new Map<string, string>();
  private readonly projectQueue = new Map<string, Promise<void>>();
  private reconcileQueue: Promise<void> = Promise.resolve();
  private reconcileSeq = 0;
  private disposed = false;

  constructor(options: DirectoryWatchControllerOptions) {
    this.dataDir = resolveUserDataRoot(options.dataDir ?? options.sessionEngine.dataDir);
    this.persistFilePath = options.persistFilePath ?? path.join(this.dataDir, 'watch-dirs.json');
    this.sessionEngine = options.sessionEngine;
    this.debounceMs = Math.max(50, Math.round(options.debounceMs ?? 280));
    this.onWatchEvent = options.onWatchEvent;
  }

  async init(): Promise<DirectoryWatchRule[]> {
    if (this.disposed) return [];
    if (existsSync(this.persistFilePath)) {
      try {
        const raw = JSON.parse(await readFile(this.persistFilePath, 'utf8'));
        if (Array.isArray(raw)) {
          this.rules = normalizeWatchRules(raw);
        }
      } catch {
        this.rules = [];
      }
    }
    await this.reconcileWatchers();
    return this.listRules();
  }

  listRules(projectId?: string): DirectoryWatchRule[] {
    const filtered = projectId
      ? this.rules.filter((r) => r.projectId === projectId)
      : this.rules;
    return filtered.map((r) => ({ ...r }));
  }

  async setRules(nextRules: readonly Partial<DirectoryWatchRule>[]): Promise<DirectoryWatchRule[]> {
    if (this.disposed) return [];
    this.rules = normalizeWatchRules(nextRules);
    await mkdir(path.dirname(this.persistFilePath), { recursive: true });
    await atomicWriteFile(this.persistFilePath, `${JSON.stringify(this.rules, null, 2)}\n`);
    await this.reconcileWatchers();
    return this.listRules();
  }

  /**
   * Manually trigger a scan for a rule (useful for deterministic testing or user rescan).
   */
  async scanRule(ruleId: string): Promise<WatchImportEvent[]> {
    const rule = this.rules.find((r) => r.id === ruleId);
    if (!rule || !rule.enabled) return [];
    return this.scanDirectoryAndImport(rule);
  }

  dispose(): void {
    this.disposed = true;
    for (const handle of this.activeWatchers.values()) {
      this.closeHandle(handle);
    }
    this.activeWatchers.clear();
    this.seenKeys.clear();
  }

  private closeHandle(handle: ActiveWatchHandle): void {
    if (handle.flushTimer) {
      clearTimeout(handle.flushTimer);
      handle.flushTimer = null;
    }
    if (handle.rescanTimer) {
      clearTimeout(handle.rescanTimer);
      handle.rescanTimer = null;
    }
    for (const w of handle.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    handle.watchers.length = 0;
    handle.watchedDirs.clear();
    handle.pendingFiles.clear();
  }

  private emit(event: WatchImportEvent): void {
    try {
      this.onWatchEvent?.(event);
    } catch {
      // ignore listener errors
    }
  }

  private async reconcileWatchers(): Promise<void> {
    const seq = ++this.reconcileSeq;
    const run = this.reconcileQueue
      .catch(() => {})
      .then(async () => {
        if (this.disposed || seq !== this.reconcileSeq) return;

        const desiredById = new Map<string, DirectoryWatchRule>();
        for (const rule of this.rules) {
          if (rule.enabled) {
            desiredById.set(rule.id, rule);
          }
        }

        // Stop removed or changed rules
        for (const [id, handle] of this.activeWatchers.entries()) {
          const next = desiredById.get(id);
          if (
            !next ||
            next.dirPath !== handle.rule.dirPath ||
            next.projectId !== handle.rule.projectId ||
            next.recursive !== handle.rule.recursive ||
            next.folderName !== handle.rule.folderName
          ) {
            this.closeHandle(handle);
            this.activeWatchers.delete(id);
          }
        }

        // Start new rules and perform initial scan
        for (const rule of desiredById.values()) {
          if (this.disposed || seq !== this.reconcileSeq) return;
          if (this.activeWatchers.has(rule.id)) continue;
          if (!existsSync(rule.dirPath)) {
            this.emit({
              ruleId: rule.id,
              projectId: rule.projectId,
              filePath: rule.dirPath,
              status: 'error',
              message: `监听目录不存在: ${rule.dirPath}`,
              timestamp: Date.now(),
            });
            continue;
          }

          const handle: ActiveWatchHandle = {
            rule,
            watchers: [],
            watchedDirs: new Set(),
            usesNativeRecursive: false,
            pendingFiles: new Set(),
            flushTimer: null,
            rescanTimer: null,
          };
          this.activeWatchers.set(rule.id, handle);
          await this.attachWatchers(handle);
          if (this.disposed || seq !== this.reconcileSeq || this.activeWatchers.get(rule.id) !== handle) {
            this.closeHandle(handle);
            if (this.activeWatchers.get(rule.id) === handle) {
              this.activeWatchers.delete(rule.id);
            }
            return;
          }
          void this.scanDirectoryAndImport(rule);
        }
      });
    this.reconcileQueue = run;
    await run;
  }

  private async attachWatchers(handle: ActiveWatchHandle): Promise<void> {
    const { rule } = handle;
    const onFsChange = (baseDir: string, filename: string | Buffer | null) => {
      if (this.disposed || this.activeWatchers.get(rule.id) !== handle) return;
      if (!filename) {
        this.scheduleFullRescan(handle);
        return;
      }
      const rel = String(filename);
      const fullPath = path.resolve(baseDir, rel);
      const ext = path.extname(fullPath).toLowerCase();
      if (WATCH_SUPPORTED_EXTS.has(ext)) {
        handle.pendingFiles.add(fullPath);
        this.scheduleFlush(handle);
      } else if (!ext) {
        // Possible newly created subdirectory
        this.scheduleFullRescan(handle);
      }
    };

    try {
      const watcher = watch(
        rule.dirPath,
        { recursive: Boolean(rule.recursive) },
        (_eventType, filename) => onFsChange(rule.dirPath, filename),
      );
      watcher.on('error', () => {});
      handle.watchers.push(watcher);
      handle.usesNativeRecursive = true;
      return;
    } catch {
      // Fallback for platforms where recursive watch is unsupported
    }

    await this.syncNonRecursiveSubdirs(handle, onFsChange);
  }

  private async syncNonRecursiveSubdirs(
    handle: ActiveWatchHandle,
    onFsChange: (baseDir: string, filename: string | Buffer | null) => void,
  ): Promise<void> {
    const dirsToWatch = handle.rule.recursive
      ? await this.collectSubdirs(handle.rule.dirPath)
      : [handle.rule.dirPath];
    for (const dir of dirsToWatch) {
      if (this.disposed || this.activeWatchers.get(handle.rule.id) !== handle) return;
      if (handle.watchedDirs.has(dir)) continue;
      try {
        const w = watch(dir, { recursive: false }, (_eventType, filename) =>
          onFsChange(dir, filename),
        );
        w.on('error', () => {});
        handle.watchers.push(w);
        handle.watchedDirs.add(dir);
      } catch {
        // ignore unreadable subdir
      }
    }
  }

  private scheduleFullRescan(handle: ActiveWatchHandle): void {
    if (handle.rescanTimer) clearTimeout(handle.rescanTimer);
    handle.rescanTimer = setTimeout(() => {
      handle.rescanTimer = null;
      if (this.disposed || this.activeWatchers.get(handle.rule.id) !== handle) return;
      if (handle.rule.recursive && !handle.usesNativeRecursive) {
        void this.syncNonRecursiveSubdirs(handle, (baseDir, filename) => {
          if (this.disposed || this.activeWatchers.get(handle.rule.id) !== handle) return;
          if (!filename) {
            this.scheduleFullRescan(handle);
            return;
          }
          const fullPath = path.resolve(baseDir, String(filename));
          const ext = path.extname(fullPath).toLowerCase();
          if (WATCH_SUPPORTED_EXTS.has(ext)) {
            handle.pendingFiles.add(fullPath);
            this.scheduleFlush(handle);
          } else if (!ext) {
            this.scheduleFullRescan(handle);
          }
        });
      }
      void this.scanDirectoryAndImport(handle.rule);
    }, this.debounceMs);
  }

  private scheduleFlush(handle: ActiveWatchHandle): void {
    if (handle.flushTimer) clearTimeout(handle.flushTimer);
    handle.flushTimer = setTimeout(() => {
      handle.flushTimer = null;
      if (this.disposed || this.activeWatchers.get(handle.rule.id) !== handle) return;
      const files = [...handle.pendingFiles];
      handle.pendingFiles.clear();
      if (files.length > 0) {
        void this.enqueueImportFiles(handle.rule, files);
      }
    }, this.debounceMs);
  }

  private async collectSubdirs(rootDir: string): Promise<string[]> {
    const out: string[] = [rootDir];
    const visited = new Set<string>();
    const walk = async (dir: string) => {
      const real = await realpath(dir).catch(() => null);
      if (!real || visited.has(real)) return;
      visited.add(real);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
      for (const entry of entries) {
        if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        out.push(full);
        await walk(full);
      }
    };
    await walk(rootDir);
    return out;
  }

  private async collectMediaFiles(dirPath: string, recursive: boolean): Promise<string[]> {
    const out: string[] = [];
    const visited = new Set<string>();
    const walk = async (dir: string) => {
      const real = await realpath(dir).catch(() => null);
      if (!real || visited.has(real)) return;
      visited.add(real);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          if (recursive) await walk(full);
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          const st = await stat(full).catch(() => null);
          if (!st) continue;
          if (st.isDirectory()) {
            if (recursive && !IGNORED_DIRS.has(entry.name)) await walk(full);
          } else if (st.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (WATCH_SUPPORTED_EXTS.has(ext)) {
              out.push(full);
            }
          }
        }
      }
    };
    await walk(dirPath);
    return out;
  }

  private async scanDirectoryAndImport(rule: DirectoryWatchRule): Promise<WatchImportEvent[]> {
    if (this.disposed || !existsSync(rule.dirPath)) return [];
    const files = await this.collectMediaFiles(rule.dirPath, rule.recursive !== false);
    if (files.length === 0) return [];
    return this.enqueueImportFiles(rule, files);
  }

  private enqueueImportFiles(
    rule: DirectoryWatchRule,
    rawFiles: readonly string[],
  ): Promise<WatchImportEvent[]> {
    const prev = this.projectQueue.get(rule.projectId) ?? Promise.resolve();
    let resultEvents: WatchImportEvent[] = [];
    const next = prev
      .catch(() => {})
      .then(async () => {
        resultEvents = await this.processImportFiles(rule, rawFiles);
      });
    this.projectQueue.set(rule.projectId, next);
    return next.then(() => resultEvents);
  }

  private async processImportFiles(
    rule: DirectoryWatchRule,
    rawFiles: readonly string[],
  ): Promise<WatchImportEvent[]> {
    if (this.disposed) return [];
    const adapter = getPlatformAdapter();
    const events: WatchImportEvent[] = [];

    let doc;
    try {
      doc = await readProject(rule.projectId, this.dataDir);
    } catch (err) {
      const ev: WatchImportEvent = {
        ruleId: rule.id,
        projectId: rule.projectId,
        filePath: rule.dirPath,
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
        timestamp: Date.now(),
      };
      this.emit(ev);
      return [ev];
    }

    const knownPaths = new Set<string>();
    const knownHashes = new Set<string>();
    const assetByPath = new Map<string, string>();
    const assetByHash = new Map<string, string>();
    for (const asset of Object.values(doc.media)) {
      if (asset.src) {
        const norm = adapter.normalizePath(asset.src);
        knownPaths.add(norm);
        assetByPath.set(norm, asset.id);
      }
      if (asset.originalFilePath) {
        const normOrig = adapter.normalizePath(asset.originalFilePath);
        knownPaths.add(normOrig);
        assetByPath.set(normOrig, asset.id);
      }
      if (asset.sourceContentHash) {
        knownHashes.add(asset.sourceContentHash);
        assetByHash.set(asset.sourceContentHash, asset.id);
      }
    }

    const toImport: string[] = [];
    for (const rawPath of rawFiles) {
      const absPath = adapter.normalizePath(rawPath);
      const ext = path.extname(absPath).toLowerCase();
      if (!WATCH_SUPPORTED_EXTS.has(ext)) continue;

      const fileStat = await stat(absPath).catch(() => null);
      if (!fileStat?.isFile() || fileStat.size === 0) {
        continue;
      }

      const pathKey = `${rule.projectId}::path::${absPath}`;
      const stamp = `${fileStat.size}:${fileStat.mtimeMs}`;
      const prevSeenHash = this.seenKeys.get(pathKey);

      if (knownPaths.has(absPath)) {
        if (prevSeenHash === stamp) continue;
        this.seenKeys.set(pathKey, stamp);
        const ev: WatchImportEvent = {
          ruleId: rule.id,
          projectId: rule.projectId,
          filePath: absPath,
          assetId: assetByPath.get(absPath),
          status: 'skipped',
          message: '素材已在媒体池中，自动跳过重复入库',
          timestamp: Date.now(),
        };
        events.push(ev);
        this.emit(ev);
        continue;
      }

      if (prevSeenHash && knownHashes.has(prevSeenHash)) {
        continue;
      }
      if (prevSeenHash && !knownHashes.has(prevSeenHash)) {
        this.seenKeys.delete(pathKey);
      }

      // Brief file-size stability check so files still being copied on Windows aren't hashed prematurely
      await new Promise((r) => setTimeout(r, 150));
      const stat2 = await stat(absPath).catch(() => null);
      if (!stat2?.isFile() || stat2.size === 0) {
        continue;
      }
      if (stat2.size !== fileStat.size) {
        const activeHandle = this.activeWatchers.get(rule.id);
        if (activeHandle && !this.disposed) {
          activeHandle.pendingFiles.add(absPath);
          this.scheduleFlush(activeHandle);
        }
        continue;
      }

      let contentHash: string;
      try {
        contentHash =
          stat2.size <= STREAM_HASH_MAX_BYTES
            ? await streamSha1Hex(absPath)
            : createHash('sha1').update(`${absPath}|${stat2.size}|${stat2.mtimeMs}`).digest('hex');
      } catch {
        continue;
      }

      if (knownHashes.has(contentHash)) {
        this.seenKeys.set(pathKey, contentHash);
        const ev: WatchImportEvent = {
          ruleId: rule.id,
          projectId: rule.projectId,
          filePath: absPath,
          assetId: assetByHash.get(contentHash),
          status: 'skipped',
          message: '检测到相同内容哈希素材，已跳过重复入库',
          timestamp: Date.now(),
        };
        events.push(ev);
        this.emit(ev);
        continue;
      }

      // Reserve in batch so duplicates inside rawFiles don't sneak through
      knownPaths.add(absPath);
      knownHashes.add(contentHash);
      toImport.push(absPath);
    }

    if (toImport.length === 0) {
      return events;
    }

    try {
      const res = (await this.sessionEngine.executeTool(
        'import_assets',
        {
          projectId: rule.projectId,
          paths: toImport,
          ...(rule.folderName ? { folderPath: rule.folderName } : {}),
          autoCommit: true,
        },
        'ui',
      )) as {
        ok?: boolean;
        imported?: Array<{ id: string; originalFilePath?: string; src: string; sourceContentHash?: string }>;
        errors?: Array<{ path: string; error: string }>;
      };

      const importedList = Array.isArray(res?.imported) ? res.imported : [];
      const errByPath = new Map((res?.errors ?? []).map((e) => [adapter.normalizePath(e.path), e.error]));

      for (const absPath of toImport) {
        const errMsg = errByPath.get(absPath);
        if (errMsg) {
          const ev: WatchImportEvent = {
            ruleId: rule.id,
            projectId: rule.projectId,
            filePath: absPath,
            status: 'error',
            message: errMsg,
            timestamp: Date.now(),
          };
          events.push(ev);
          this.emit(ev);
          continue;
        }

        const matched = importedList.find(
          (a) =>
            (a.originalFilePath && adapter.normalizePath(a.originalFilePath) === absPath) ||
            adapter.normalizePath(a.src) === absPath,
        );
        if (matched?.sourceContentHash) {
          this.seenKeys.set(`${rule.projectId}::path::${absPath}`, matched.sourceContentHash);
        } else {
          this.seenKeys.delete(`${rule.projectId}::path::${absPath}`);
        }
        const ev: WatchImportEvent = {
          ruleId: rule.id,
          projectId: rule.projectId,
          filePath: absPath,
          ...(matched?.id ? { assetId: matched.id } : {}),
          status: 'imported',
          message: `监听目录自动入库: ${path.basename(absPath)}`,
          timestamp: Date.now(),
        };
        events.push(ev);
        this.emit(ev);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const absPath of toImport) {
        const ev: WatchImportEvent = {
          ruleId: rule.id,
          projectId: rule.projectId,
          filePath: absPath,
          status: 'error',
          message,
          timestamp: Date.now(),
        };
        events.push(ev);
        this.emit(ev);
      }
    }

    return events;
  }
}
