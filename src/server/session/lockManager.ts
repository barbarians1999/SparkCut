import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { EditSessionState, SessionOwner } from '../../core/contracts';
import { resolveDataRoot, resolveRebuildableCacheRoot, sanitizeId } from '../../core/paths';
import {
  ProjectHistoryStack,
  acquireProjectLock,
  atomicWriteFile,
  getProjectDir,
  getProjectJsonPath,
  getProjectLockPath,
  getProjectVersionsDir,
  getTrashProjectJsonPath,
  isPidAlive,
  listProjects,
  listVersionSnapshots,
  readProject,
  readProjectLock,
  recoverProjectLock,
  releaseProjectLock,
  saveProject,
} from '../../core/projectStore';
import { normalizeTimelineDoc, parseProjectDoc } from '../../core/schema';
import type { MediaAsset, ProjectDoc } from '../../core/types';

export interface ProjectCommittedEvent {
  readonly projectId: string;
  readonly revision: number;
  readonly sessionId: string;
  readonly summary?: string;
  readonly owner?: SessionOwner;
  readonly suppressUiReload?: boolean;
}

export interface AssetsImportedEvent {
  readonly projectId: string;
  readonly assets: readonly MediaAsset[];
}

export interface SessionEngineOptions {
  readonly dataDir?: string;
  readonly cacheDir?: string;
  readonly onProjectCommitted?: (event: ProjectCommittedEvent) => void;
  readonly onAssetsImported?: (event: AssetsImportedEvent) => void;
  readonly editorBaseUrl?: string;
  readonly allowUnattendedExport?: boolean;
  readonly sessionHeartbeatTimeoutMs?: number;
}

export interface StaleSessionInfo {
  readonly sessionId: string;
  readonly projectId: string;
  readonly holderPid?: number;
  readonly owner: string;
  readonly pidAlive: boolean;
  readonly staleReason: 'dead-pid' | 'heartbeat-timeout' | 'active';
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly isZombie: boolean;
}

interface PersistedEditSessionRecord extends EditSessionState {
  pid?: number;
}

export interface InternalEditSession {
  state: EditSessionState;
  workingDoc: ProjectDoc;
  baseDoc: ProjectDoc;
  history: ProjectHistoryStack;
}

const DEFAULT_SESSION_HEARTBEAT_TIMEOUT_MS = 30 * 60 * 1000;

export class SessionLockManager {
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly onProjectCommitted?: (event: ProjectCommittedEvent) => void;
  readonly onAssetsImported?: (event: AssetsImportedEvent) => void;
  private editorBaseUrl: string;
  private editorBaseUrlExplicit: boolean;
  readonly allowUnattendedExport: boolean;
  readonly sessionHeartbeatTimeoutMs: number;
  private activeProjectId: string | null = null;
  private readOnlyTarget = false;
  readonly sessions = new Map<string, InternalEditSession>();
  readonly sessionIdByProject = new Map<string, string>();
  readonly pendingBeginProjects = new Set<string>();
  readonly autoCommitQueueByProject = new Map<string, Promise<void>>();
  readonly activeAutoCommitSessionIds = new Set<string>();
  private readonly uiHistoryByProject = new Map<string, ProjectHistoryStack>();
  private readonly lastCommittedDocByProject = new Map<string, ProjectDoc>();

  constructor(options: SessionEngineOptions = {}) {
    this.dataDir = resolveDataRoot(options.dataDir);
    this.cacheDir = resolveRebuildableCacheRoot(options.cacheDir, this.dataDir);
    this.onProjectCommitted = options.onProjectCommitted;
    this.onAssetsImported = options.onAssetsImported;
    this.editorBaseUrlExplicit = typeof options.editorBaseUrl === 'string' && options.editorBaseUrl.trim().length > 0;
    this.editorBaseUrl = (options.editorBaseUrl ?? 'http://127.0.0.1:5199').replace(/\/+$/, '');
    this.allowUnattendedExport =
      options.allowUnattendedExport ?? process.env.ZRJD_ALLOW_MCP_EXPORT === '1';
    const envTimeout = Number(process.env.ZRJD_SESSION_HEARTBEAT_TIMEOUT_MS);
    this.sessionHeartbeatTimeoutMs =
      typeof options.sessionHeartbeatTimeoutMs === 'number' &&
      Number.isFinite(options.sessionHeartbeatTimeoutMs) &&
      options.sessionHeartbeatTimeoutMs > 0
        ? options.sessionHeartbeatTimeoutMs
        : Number.isFinite(envTimeout) && envTimeout > 0
          ? envTimeout
          : DEFAULT_SESSION_HEARTBEAT_TIMEOUT_MS;
  }

  getUiHistory(projectId: string): ProjectHistoryStack {
    let stack = this.uiHistoryByProject.get(projectId);
    if (!stack) {
      stack = new ProjectHistoryStack(100);
      this.uiHistoryByProject.set(projectId, stack);
    }
    return stack;
  }

  getUiHistoryStats(projectId: string): { undoDepth: number; redoDepth: number } {
    return this.getUiHistory(projectId).stats();
  }

  getLastCommittedDoc(projectId: string): ProjectDoc | undefined {
    return this.lastCommittedDocByProject.get(projectId);
  }

  targetLoadedProject(projectId: string): void {
    this.activeProjectId = projectId;
    this.readOnlyTarget = false;
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.autoCommitQueueByProject.values()]);
    const entries = [...this.sessions.entries()];
    for (const [sid, sess] of entries) {
      if (sess.state.status === 'drafting') {
        sess.state = {
          ...sess.state,
          status: 'discarded',
          updatedAt: new Date().toISOString(),
        };
      }
      sess.history.clear();
      await releaseProjectLock(sess.state.projectId, sid, this.dataDir).catch(() => {});
      this.sessions.delete(sid);
      if (this.sessionIdByProject.get(sess.state.projectId) === sid) {
        this.sessionIdByProject.delete(sess.state.projectId);
      }
      this.activeAutoCommitSessionIds.delete(sid);
    }
    this.autoCommitQueueByProject.clear();
    this.uiHistoryByProject.clear();
    this.lastCommittedDocByProject.clear();
  }

  getActiveProjectId(): string | null {
    return this.activeProjectId;
  }

  setActiveProjectId(projectId: string | null): void {
    this.activeProjectId = projectId;
  }

  isReadOnlyTarget(): boolean {
    return this.readOnlyTarget;
  }

  setReadOnlyTarget(readOnly: boolean): void {
    this.readOnlyTarget = readOnly;
  }

  getActiveDraftingSessions(): EditSessionState[] {
    return [...this.sessions.values()]
      .filter((s) => s.state.status === 'drafting')
      .map((s) => s.state);
  }

  getActiveSessionForProject(projectId: string): InternalEditSession | undefined {
    const sid = this.sessionIdByProject.get(projectId);
    return sid ? this.sessions.get(sid) : undefined;
  }

  clearProjectStateOnDelete(projectId: string): void {
    const activeSid = this.sessionIdByProject.get(projectId);
    if (activeSid) {
      const s = this.sessions.get(activeSid);
      s?.history.clear();
      this.sessions.delete(activeSid);
      this.sessionIdByProject.delete(projectId);
    }
    for (const [sid, s] of this.sessions) {
      if (s.state.projectId === projectId) {
        s.history.clear();
        this.sessions.delete(sid);
      }
    }
    this.uiHistoryByProject.delete(projectId);
    this.lastCommittedDocByProject.delete(projectId);
    if (this.activeProjectId === projectId) this.activeProjectId = null;
  }

  saveExportAssetToWorkingDoc(
    projectId: string,
    editSessionId: string | undefined,
    asset: MediaAsset,
  ): void {
    const activeSessId = editSessionId?.trim() || this.sessionIdByProject.get(projectId);
    const sess = activeSessId ? this.sessions.get(activeSessId) : undefined;
    if (sess && sess.state.status === 'drafting') {
      sess.workingDoc.media[asset.id] = asset;
    }
  }

  setEditorBaseUrl(baseUrl: string): void {
    const trimmed = baseUrl.trim().replace(/\/+$/, '');
    if (!trimmed) return;
    this.editorBaseUrl = trimmed;
    this.editorBaseUrlExplicit = true;
  }

  resolveEffectiveEditorBaseUrl(explicitOverride?: string): string {
    if (explicitOverride && explicitOverride.trim()) {
      return explicitOverride.trim().replace(/\/+$/, '');
    }
    if (this.editorBaseUrlExplicit) {
      return this.editorBaseUrl;
    }
    try {
      const discoveryPath = path.join(this.dataDir, 'discovery.json');
      if (existsSync(discoveryPath)) {
        const parsed = JSON.parse(readFileSync(discoveryPath, 'utf8')) as {
          pid?: number;
          editorBaseUrl?: string;
        };
        if (
          typeof parsed.pid === 'number' &&
          isPidAlive(parsed.pid) &&
          typeof parsed.editorBaseUrl === 'string' &&
          parsed.editorBaseUrl.trim()
        ) {
          return parsed.editorBaseUrl.trim().replace(/\/+$/, '');
        }
      }
    } catch {
      // ignore invalid/unreadable discovery.json and fall back to default
    }
    return this.editorBaseUrl;
  }

  getEditorUrl(projectId?: string, baseUrl?: string): string {
    const pid = projectId ?? this.activeProjectId ?? '';
    const base = this.resolveEffectiveEditorBaseUrl(baseUrl);
    return pid ? `${base}/#/editor/${encodeURIComponent(pid)}` : `${base}/`;
  }

  private getSessionsDir(projectId: string): string {
    return path.join(getProjectDir(projectId, this.dataDir), 'sessions');
  }

  private async persistSessionState(state: EditSessionState, pid = process.pid): Promise<void> {
    const dir = this.getSessionsDir(state.projectId);
    await mkdir(dir, { recursive: true });
    const record: PersistedEditSessionRecord = {
      ...state,
      pid: (state as PersistedEditSessionRecord).pid ?? pid,
    };
    await atomicWriteFile(path.join(dir, `${state.sessionId}.json`), JSON.stringify(record, null, 2));
  }

  private async pruneClosedSessionFiles(projectId: string, maxKeep = 30): Promise<void> {
    const dir = this.getSessionsDir(projectId);
    if (!existsSync(dir)) return;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      const closed: Array<{ fullPath: string; sortKey: string }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const fullPath = path.join(dir, entry.name);
        try {
          const parsed = JSON.parse(await readFile(fullPath, 'utf8')) as PersistedEditSessionRecord;
          if (parsed.status === 'committed' || parsed.status === 'discarded') {
            closed.push({
              fullPath,
              sortKey: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : entry.name,
            });
          }
        } catch {
          // ignore unreadable/corrupt file
        }
      }
      if (closed.length <= maxKeep) return;
      closed.sort((a, b) => b.sortKey.localeCompare(a.sortKey));
      for (const old of closed.slice(maxKeep)) {
        await unlink(old.fullPath).catch(() => {});
      }
    } catch {
      // ignore pruning failures
    }
  }

  async resolveProjectIdByRef(
    rawRef?: string,
    opts?: { includeDeleted?: boolean; preferDeleted?: boolean },
  ): Promise<string> {
    const ref = rawRef?.trim() || this.activeProjectId || '';
    if (!ref) {
      const list = await listProjects({ dataDir: this.dataDir });
      if (list.length === 1) return list[0]!.id;
      throw new Error('未指定目标工程，请先调用 target_project 或传入 projectId。');
    }
    try {
      const sanitized = sanitizeId(ref);
      if (sanitized === ref) {
        if (opts?.preferDeleted && existsSync(getTrashProjectJsonPath(sanitized, this.dataDir))) {
          return sanitized;
        }
        if (!opts?.preferDeleted && existsSync(getProjectJsonPath(sanitized, this.dataDir))) {
          return sanitized;
        }
        if (opts?.includeDeleted && existsSync(getTrashProjectJsonPath(sanitized, this.dataDir))) {
          return sanitized;
        }
      }
    } catch {
      // Fall through to full project listing/prefix lookup
    }
    const projects = await listProjects({
      includeDeleted: opts?.includeDeleted === true,
      dataDir: this.dataDir,
    });
    const pool = opts?.preferDeleted ? projects.filter((p) => p.deleted === true) : projects;
    const exact = pool.find((p) => p.id === ref);
    if (exact) return exact.id;
    const prefixMatches = pool.filter((p) => p.id.startsWith(ref));
    if (prefixMatches.length === 1) return prefixMatches[0]!.id;
    if (prefixMatches.length > 1) {
      throw new Error(`工程前缀 "${ref}" 匹配到多个工程: ${prefixMatches.map((p) => p.id).join(', ')}`);
    }
    return ref;
  }

  async loadWorkingOrDiskDoc(projectId: string, editSessionId?: string): Promise<ProjectDoc> {
    if (editSessionId) {
      const sess = this.sessions.get(editSessionId);
      if (sess && sess.state.status === 'drafting' && sess.state.projectId === projectId) {
        return sess.workingDoc;
      }
    }
    const activeSessId = this.sessionIdByProject.get(projectId);
    if (activeSessId) {
      const sess = this.sessions.get(activeSessId);
      if (sess && sess.state.status === 'drafting' && (!editSessionId || editSessionId === activeSessId)) {
        return sess.workingDoc;
      }
    }
    return readProject(projectId, this.dataDir);
  }

  async beginEditSession(
    args: {
      projectId?: string;
      owner?: SessionOwner;
      clientName?: string;
      approvalMode?: string;
      summary?: string;
    },
    internalOpts?: { isAutoCommit?: boolean },
  ): Promise<EditSessionState & { editSessionId: string }> {
    const projectId = await this.resolveProjectIdByRef(args.projectId);
    const owner: SessionOwner =
      args.owner === 'ui' || args.owner === 'cli' || args.owner === 'mcp'
        ? args.owner
        : args.clientName?.includes('cli')
          ? 'cli'
          : 'mcp';

    if (this.pendingBeginProjects.has(projectId)) {
      throw new Error(`工程 "${projectId}" 正在开启另一个编辑会话，请勿并发获取写入锁。`);
    }

    const existingId = this.sessionIdByProject.get(projectId);
    if (existingId) {
      const existing = this.sessions.get(existingId);
      if (existing && existing.state.status === 'drafting') {
        throw new Error(`工程 "${projectId}" 已有进行中的编辑会话 (${existingId})。`);
      }
    }

    const isAutoCommit = internalOpts?.isAutoCommit === true;
    this.pendingBeginProjects.add(projectId);
    const sessionId = `sess-${Date.now()}-${randomUUID().slice(0, 6)}`;
    if (isAutoCommit) {
      this.activeAutoCommitSessionIds.add(sessionId);
    }
    let lockAcquired = false;
    try {
      await acquireProjectLock(projectId, {
        owner,
        sessionId,
        recoverStale: false,
        dataDir: this.dataDir,
        skipFsync: isAutoCommit,
      });
      lockAcquired = true;

      const doc = await readProject(projectId, this.dataDir);
      const now = new Date().toISOString();
      const state: EditSessionState = {
        sessionId,
        projectId,
        owner,
        status: 'drafting',
        baseRevision: doc.revision,
        startedAt: now,
        updatedAt: now,
        ...(args.summary ? { summary: args.summary } : {}),
      };
      const internal: InternalEditSession = {
        state,
        workingDoc: structuredClone(doc),
        baseDoc: isAutoCommit ? doc : structuredClone(doc),
        history: new ProjectHistoryStack(100),
      };
      this.sessions.set(sessionId, internal);
      this.sessionIdByProject.set(projectId, sessionId);
      this.activeProjectId = projectId;
      this.readOnlyTarget = false;
      if (!isAutoCommit) {
        await this.persistSessionState(state);
      }
      return { ...state, editSessionId: sessionId };
    } catch (err) {
      if (isAutoCommit) {
        this.activeAutoCommitSessionIds.delete(sessionId);
      }
      if (lockAcquired) {
        await releaseProjectLock(projectId, sessionId, this.dataDir).catch(() => {});
      }
      throw err;
    } finally {
      this.pendingBeginProjects.delete(projectId);
    }
  }

  async getEditSession(args: { editSessionId?: string; projectId?: string }): Promise<Record<string, unknown>> {
    const sid =
      args.editSessionId?.trim() ||
      (args.projectId ? this.sessionIdByProject.get(await this.resolveProjectIdByRef(args.projectId)) : undefined) ||
      (this.activeProjectId ? this.sessionIdByProject.get(this.activeProjectId) : undefined);

    if (sid && this.sessions.has(sid)) {
      const s = this.sessions.get(sid)!;
      const lock = await readProjectLock(s.state.projectId, this.dataDir);
      return {
        ...s.state,
        editSessionId: s.state.sessionId,
        lock,
        history: s.history.stats(),
      };
    }

    const pid = args.projectId ? await this.resolveProjectIdByRef(args.projectId) : this.activeProjectId;
    const lock = pid ? await readProjectLock(pid, this.dataDir) : null;
    return {
      editSessionId: null,
      projectId: pid ?? null,
      status: 'none',
      lock,
      uiHistory: pid ? this.uiHistoryByProject.get(pid)?.stats() ?? { undoDepth: 0, redoDepth: 0 } : null,
    };
  }

  async listEditSessions(args: {
    projectId?: string;
    allProjects?: boolean;
    staleOnly?: boolean;
  }): Promise<Record<string, unknown>> {
    let projectId: string | null = null;
    if (args.projectId || (!args.allProjects && this.activeProjectId)) {
      try {
        projectId = await this.resolveProjectIdByRef(args.projectId);
      } catch {
        projectId = null;
      }
    }
    const staleSessions = await this.listStaleEditSessions(
      args.allProjects ? undefined : projectId ?? undefined,
    );
    const filteredStale = args.staleOnly ? staleSessions.filter((s) => s.isZombie) : staleSessions;

    if (!projectId) {
      return {
        ok: true,
        projectId: null,
        lock: null,
        lockAlive: false,
        sessions: [],
        staleSessions: filteredStale,
        zombieCount: staleSessions.filter((s) => s.isZombie).length,
      };
    }

    const lock = await readProjectLock(projectId, this.dataDir);
    const dir = this.getSessionsDir(projectId);
    const persisted: PersistedEditSessionRecord[] = [];
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        try {
          const raw = JSON.parse(readFileSync(path.join(dir, entry.name), 'utf8')) as PersistedEditSessionRecord;
          persisted.push(raw);
        } catch {
          // ignore corrupt session file
        }
      }
    }
    persisted.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      ok: true,
      projectId,
      lock,
      lockAlive: lock ? isPidAlive(lock.pid) : false,
      sessions: persisted.slice(0, 30),
      staleSessions: filteredStale,
      zombieCount: staleSessions.filter((s) => s.isZombie).length,
    };
  }

  private collectCandidateProjectIds(specificProjectId?: string): string[] {
    if (specificProjectId) return [specificProjectId];
    const ids = new Set<string>();
    const projectsRoot = path.join(this.dataDir, 'projects');
    if (existsSync(projectsRoot)) {
      try {
        for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            ids.add(entry.name);
          }
        }
      } catch {
        // ignore
      }
    }
    for (const pid of this.sessionIdByProject.keys()) {
      ids.add(pid);
    }
    for (const sess of this.sessions.values()) {
      if (sess.state.status === 'drafting') {
        ids.add(sess.state.projectId);
      }
    }
    return [...ids];
  }

  async listStaleEditSessions(projectId?: string): Promise<StaleSessionInfo[]> {
    let resolvedTarget: string | undefined;
    if (projectId?.trim()) {
      try {
        resolvedTarget = await this.resolveProjectIdByRef(projectId);
      } catch {
        resolvedTarget = projectId.trim();
      }
    }

    const now = Date.now();
    const candidateProjects = this.collectCandidateProjectIds(resolvedTarget);
    const results: StaleSessionInfo[] = [];

    for (const pid of candidateProjects) {
      const lockPath = getProjectLockPath(pid, this.dataDir);
      const lockExists = existsSync(lockPath);
      const lock = await readProjectLock(pid, this.dataDir);
      let lockMtimeMs = 0;
      if (lockExists) {
        try {
          lockMtimeMs = statSync(lockPath).mtimeMs;
        } catch {
          lockMtimeMs = 0;
        }
      }

      const diskSessions = new Map<string, { record: PersistedEditSessionRecord; mtimeMs: number }>();
      const sessionsDir = this.getSessionsDir(pid);
      if (existsSync(sessionsDir)) {
        try {
          for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
            const fullPath = path.join(sessionsDir, entry.name);
            try {
              const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as PersistedEditSessionRecord;
              if (parsed && typeof parsed.sessionId === 'string') {
                const mtimeMs = statSync(fullPath).mtimeMs;
                diskSessions.set(parsed.sessionId, { record: parsed, mtimeMs });
              }
            } catch {
              // ignore corrupt session file
            }
          }
        } catch {
          // ignore unreadable sessions dir
        }
      }

      const inMemDrafts = new Map<string, InternalEditSession>();
      for (const sess of this.sessions.values()) {
        if (sess.state.projectId === pid && sess.state.status === 'drafting') {
          inMemDrafts.set(sess.state.sessionId, sess);
        }
      }

      const seenSessionIds = new Set<string>();
      for (const [sid, disk] of diskSessions) {
        if (disk.record.status === 'drafting') seenSessionIds.add(sid);
      }
      for (const sid of inMemDrafts.keys()) {
        seenSessionIds.add(sid);
      }
      if (lock) {
        seenSessionIds.add(lock.sessionId);
      }

      for (const sid of seenSessionIds) {
        const mem = inMemDrafts.get(sid);
        const disk = diskSessions.get(sid);
        const diskState = disk?.record;
        const lockMatches = Boolean(lock && lock.sessionId === sid);

        // Skip sessions already committed/discarded on disk unless still holding edit.lock
        if (!mem && !lockMatches && diskState?.status !== 'drafting') {
          continue;
        }

        const holderPid =
          (lockMatches ? lock!.pid : undefined) ??
          (typeof diskState?.pid === 'number' ? diskState.pid : undefined) ??
          (mem ? process.pid : undefined);

        const owner =
          (lockMatches ? lock!.owner : undefined) ??
          mem?.state.owner ??
          diskState?.owner ??
          'unknown';

        const parseTime = (iso?: string): number => {
          if (!iso) return 0;
          const ms = Date.parse(iso);
          return Number.isFinite(ms) ? ms : 0;
        };

        const startedAtCandidates = [
          parseTime(mem?.state.startedAt),
          parseTime(diskState?.startedAt),
          lockMatches ? parseTime(lock!.acquiredAt) : 0,
        ].filter((t) => t > 0);
        const startedAt = startedAtCandidates.length > 0 ? Math.min(...startedAtCandidates) : now;

        const activityCandidates = [
          parseTime(mem?.state.updatedAt),
          parseTime(diskState?.updatedAt),
          disk?.mtimeMs ?? 0,
          lockMatches ? parseTime(lock!.acquiredAt) : 0,
          lockMatches ? lockMtimeMs : 0,
        ].filter((t) => t > 0);
        const lastActivityAt = activityCandidates.length > 0 ? Math.max(...activityCandidates) : startedAt;

        const rawPidAlive = holderPid !== undefined ? isPidAlive(holderPid) : Boolean(mem);
        const orphanedSamePidDisk =
          !mem && !lockMatches && holderPid === process.pid && diskState?.status === 'drafting';
        const orphanedUnknownPidDisk = !mem && !lockMatches && holderPid === undefined;
        const pidAlive = rawPidAlive && !orphanedSamePidDisk && !orphanedUnknownPidDisk;

        let staleReason: StaleSessionInfo['staleReason'];
        let isZombie: boolean;
        if (!pidAlive) {
          staleReason = 'dead-pid';
          isZombie = true;
        } else if (now - lastActivityAt > this.sessionHeartbeatTimeoutMs) {
          staleReason = 'heartbeat-timeout';
          isZombie = true;
        } else {
          staleReason = 'active';
          isZombie = false;
        }

        results.push({
          sessionId: sid,
          projectId: pid,
          ...(holderPid !== undefined ? { holderPid } : {}),
          owner,
          pidAlive,
          staleReason,
          startedAt,
          lastActivityAt,
          isZombie,
        });
      }

      if (lockExists && !lock && now - lockMtimeMs > 2000) {
        results.push({
          sessionId: `corrupt-lock-${pid}`,
          projectId: pid,
          owner: 'unknown',
          pidAlive: false,
          staleReason: 'dead-pid',
          startedAt: lockMtimeMs || now,
          lastActivityAt: lockMtimeMs || now,
          isZombie: true,
        });
      }
    }

    results.sort((a, b) => Number(b.isZombie) - Number(a.isZombie) || a.lastActivityAt - b.lastActivityAt);
    return results;
  }

  async forceReleaseStaleSessions(
    projectId?: string,
    opts?: { forceAll?: boolean },
  ): Promise<{
    releasedCount: number;
    releasedSessionIds: string[];
    affectedProjectIds: string[];
  }> {
    const scanned = await this.listStaleEditSessions(projectId);
    const targets = opts?.forceAll === true ? scanned : scanned.filter((s) => s.isZombie);
    const releasedSessionIds: string[] = [];
    const affectedProjects = new Set<string>();

    for (const entry of targets) {
      const pid = entry.projectId;
      const sid = entry.sessionId;
      let releasedAnyForEntry = false;

      const mem = this.sessions.get(sid);
      if (mem && mem.state.projectId === pid && mem.state.status === 'drafting') {
        mem.workingDoc = structuredClone(mem.baseDoc);
        mem.history.clear();
        mem.state = {
          ...mem.state,
          status: 'discarded',
          updatedAt: new Date().toISOString(),
        };
        await this.persistSessionState(mem.state).catch(() => {});
        if (this.sessionIdByProject.get(pid) === sid) {
          this.sessionIdByProject.delete(pid);
        }
        this.activeAutoCommitSessionIds.delete(sid);
        releasedAnyForEntry = true;
      }

      const sessionFile = path.join(this.getSessionsDir(pid), `${sid}.json`);
      if (existsSync(sessionFile)) {
        try {
          const parsed = JSON.parse(readFileSync(sessionFile, 'utf8')) as PersistedEditSessionRecord;
          if (parsed.status === 'drafting') {
            parsed.status = 'discarded';
            parsed.updatedAt = new Date().toISOString();
            await atomicWriteFile(sessionFile, JSON.stringify(parsed, null, 2));
            releasedAnyForEntry = true;
          }
        } catch {
          // ignore corrupt session file
        }
      }

      const lockPath = getProjectLockPath(pid, this.dataDir);
      if (existsSync(lockPath)) {
        const curLock = await readProjectLock(pid, this.dataDir);
        const shouldRemoveLock =
          !curLock ||
          curLock.sessionId === sid ||
          !isPidAlive(curLock.pid) ||
          opts?.forceAll === true;
        if (shouldRemoveLock) {
          const rec = await recoverProjectLock(pid, { force: true, dataDir: this.dataDir });
          if (rec.recovered) {
            releasedAnyForEntry = true;
          }
        }
      }

      if (releasedAnyForEntry) {
        releasedSessionIds.push(sid);
        affectedProjects.add(pid);
      }
    }

    for (const pid of affectedProjects) {
      this.lastCommittedDocByProject.delete(pid);
      const mappedSid = this.sessionIdByProject.get(pid);
      if (mappedSid) {
        const mem = this.sessions.get(mappedSid);
        if (!mem || mem.state.status !== 'drafting') {
          this.sessionIdByProject.delete(pid);
        }
      }
    }

    return {
      releasedCount: releasedSessionIds.length,
      releasedSessionIds,
      affectedProjectIds: [...affectedProjects],
    };
  }

  async reviewEditSession(
    args: {
      editSessionId?: string;
      summary?: string;
    },
    internalOpts?: { isAutoCommit?: boolean; suppressUiReload?: boolean },
  ): Promise<Record<string, unknown>> {
    const sid =
      args.editSessionId?.trim() ||
      (this.activeProjectId ? this.sessionIdByProject.get(this.activeProjectId) : undefined);
    if (!sid || !this.sessions.has(sid)) {
      throw new Error('找不到活动的编辑会话，无法提交。');
    }
    const sess = this.sessions.get(sid)!;
    if (sess.state.status !== 'drafting') {
      throw new Error(`编辑会话 "${sid}" 当前状态为 "${sess.state.status}"，无法重复提交。`);
    }

    const isAutoCommit = internalOpts?.isAutoCommit === true;
    // Normalize all timelines then validate once before atomic save
    for (const [tid, tl] of Object.entries(sess.workingDoc.timelines)) {
      sess.workingDoc.timelines[tid] = normalizeTimelineDoc(tl);
    }
    const validated = parseProjectDoc(sess.workingDoc);

    const committedDoc = await saveProject(validated, this.dataDir, {
      bumpRevision: true,
      alreadyValidated: true,
    });
    this.lastCommittedDocByProject.set(committedDoc.id, committedDoc);
    const now = new Date().toISOString();
    sess.state = {
      ...sess.state,
      status: 'committed',
      updatedAt: now,
      ...(args.summary ? { summary: args.summary } : {}),
    };
    if (!isAutoCommit) {
      await this.persistSessionState(sess.state);
    }
    await releaseProjectLock(sess.state.projectId, sid, this.dataDir);
    sess.history.clear();
    this.sessions.delete(sid);
    if (!isAutoCommit) {
      void this.pruneClosedSessionFiles(sess.state.projectId).catch(() => {});
    }
    if (this.sessionIdByProject.get(sess.state.projectId) === sid) {
      this.sessionIdByProject.delete(sess.state.projectId);
    }
    if (sess.state.owner !== 'ui') {
      this.uiHistoryByProject.delete(sess.state.projectId);
    }

    this.onProjectCommitted?.({
      projectId: committedDoc.id,
      revision: committedDoc.revision,
      sessionId: sid,
      summary: args.summary,
      owner: sess.state.owner,
      ...(internalOpts?.suppressUiReload ? { suppressUiReload: true } : {}),
    });

    return {
      ok: true,
      status: 'applied',
      editSessionId: sid,
      projectId: committedDoc.id,
      revision: committedDoc.revision,
      updatedAt: committedDoc.updatedAt,
      summary: args.summary ?? null,
    };
  }

  async discardEditSession(
    args: { editSessionId?: string },
    internalOpts?: { isAutoCommit?: boolean },
  ): Promise<Record<string, unknown>> {
    const sid =
      args.editSessionId?.trim() ||
      (this.activeProjectId ? this.sessionIdByProject.get(this.activeProjectId) : undefined);
    if (!sid || !this.sessions.has(sid)) {
      return { ok: true, status: 'already-closed', editSessionId: sid ?? null };
    }
    const sess = this.sessions.get(sid)!;
    const isAutoCommit = internalOpts?.isAutoCommit === true;
    sess.workingDoc = isAutoCommit ? sess.baseDoc : structuredClone(sess.baseDoc);
    sess.history.clear();
    sess.state = {
      ...sess.state,
      status: 'discarded',
      updatedAt: new Date().toISOString(),
    };
    if (!isAutoCommit) {
      await this.persistSessionState(sess.state);
    }
    await releaseProjectLock(sess.state.projectId, sid, this.dataDir);
    this.sessions.delete(sid);
    if (!isAutoCommit) {
      void this.pruneClosedSessionFiles(sess.state.projectId).catch(() => {});
    }
    if (this.sessionIdByProject.get(sess.state.projectId) === sid) {
      this.sessionIdByProject.delete(sess.state.projectId);
    }
    return {
      ok: true,
      status: 'discarded',
      editSessionId: sid,
      projectId: sess.state.projectId,
    };
  }

  async recoverEditSession(args: {
    projectId?: string;
    editSessionId?: string;
    action?: string;
    force?: boolean;
    releaseAllStale?: boolean;
  }): Promise<Record<string, unknown>> {
    if (args.releaseAllStale === true) {
      const res = await this.forceReleaseStaleSessions(args.projectId, {
        forceAll: args.force === true,
      });
      return {
        ok: true,
        recovered: res.releasedCount > 0,
        reason: res.releasedCount > 0 ? 'stale-sessions-released' : 'no-stale-sessions',
        ...res,
      };
    }

    const projectId = await this.resolveProjectIdByRef(args.projectId);
    const force = args.force === true || args.action === 'discard' || args.action === 'unlock';
    const lockRes = await recoverProjectLock(projectId, {
      force,
      dataDir: this.dataDir,
    });

    const targetSessionIds = new Set<string>();
    if (args.editSessionId?.trim()) targetSessionIds.add(args.editSessionId.trim());
    const activeSid = this.sessionIdByProject.get(projectId);
    if (activeSid && (lockRes.recovered || force || args.action === 'discard')) {
      targetSessionIds.add(activeSid);
    }

    for (const sid of targetSessionIds) {
      const sess = this.sessions.get(sid);
      if (sess && sess.state.projectId === projectId && (args.action === 'discard' || lockRes.recovered || force)) {
        sess.workingDoc = structuredClone(sess.baseDoc);
        sess.history.clear();
        sess.state = { ...sess.state, status: 'discarded', updatedAt: new Date().toISOString() };
        await this.persistSessionState(sess.state).catch(() => {});
        if (this.sessionIdByProject.get(projectId) === sid) {
          this.sessionIdByProject.delete(projectId);
        }
      }
    }

    if (lockRes.recovered || force || args.action === 'discard') {
      this.lastCommittedDocByProject.delete(projectId);
      await this.forceReleaseStaleSessions(projectId, { forceAll: force });
    }

    return { ok: true, projectId, ...lockRes };
  }

  private async runSerializedAutoCommit<T>(
    projectId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.autoCommitQueueByProject.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const currentDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => currentDone);
    this.autoCommitQueueByProject.set(projectId, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.autoCommitQueueByProject.get(projectId) === tail) {
        this.autoCommitQueueByProject.delete(projectId);
      }
    }
  }

  async runMutation<T>(
    args: Record<string, unknown>,
    owner: SessionOwner,
    mutator: (doc: ProjectDoc, session: InternalEditSession, ctx: { useUiHistory: boolean }) => Promise<T> | T,
    opts?: { recordHistory?: boolean },
  ): Promise<T> {
    const explicitSessionId = typeof args.editSessionId === 'string' ? args.editSessionId.trim() : '';
    const autoCommit = args.autoCommit === true;

    if (!explicitSessionId && autoCommit) {
      const suppressUiReload = args._suppressUiCommitBroadcast === true;
      const targetProjectId = await this.resolveProjectIdByRef(
        typeof args.projectId === 'string' ? args.projectId : undefined,
      );
      return this.runSerializedAutoCommit(targetProjectId, async () => {
        const begun = await this.beginEditSession(
          {
            projectId: targetProjectId,
            owner,
            summary: 'autoCommit mutation',
          },
          { isAutoCommit: true },
        );
        const sessionId = begun.sessionId;
        const sess = this.sessions.get(sessionId);
        if (!sess || sess.state.status !== 'drafting') {
          this.activeAutoCommitSessionIds.delete(sessionId);
          throw new Error(`编辑会话 "${sessionId}" 不存在或已结束。`);
        }

        const isUiAutoCommit = owner === 'ui';
        const useUiHistory = isUiAutoCommit || args.historyScope === 'ui';
        const coalesceKey =
          typeof args.historyCoalesceKey === 'string' && args.historyCoalesceKey.trim()
            ? args.historyCoalesceKey.trim()
            : undefined;
        const snapshotBefore = sess.baseDoc;
        try {
          const result = await mutator(sess.workingDoc, sess, { useUiHistory });
          if (isUiAutoCommit && opts?.recordHistory !== false) {
            this.getUiHistory(sess.state.projectId).pushSnapshot(snapshotBefore, coalesceKey);
          }
          sess.state = {
            ...sess.state,
            updatedAt: new Date().toISOString(),
          };
          await this.reviewEditSession(
            { editSessionId: sessionId, summary: 'autoCommit' },
            { isAutoCommit: true, suppressUiReload },
          );
          return result;
        } catch (err) {
          sess.workingDoc = snapshotBefore;
          await this.discardEditSession(
            { editSessionId: sessionId },
            { isAutoCommit: true },
          ).catch(() => {});
          throw err;
        } finally {
          this.activeAutoCommitSessionIds.delete(sessionId);
        }
      });
    }

    let sessionId = explicitSessionId;
    if (!sessionId) {
      const activeForProj = this.activeProjectId ? this.sessionIdByProject.get(this.activeProjectId) : undefined;
      if (activeForProj && this.sessions.get(activeForProj)?.state.status === 'drafting' && !autoCommit) {
        sessionId = activeForProj;
      } else {
        throw new Error('写入操作需要先调用 begin_edit_session 开启编辑会话（或传入 autoCommit: true）。');
      }
    }

    const sess = this.sessions.get(sessionId);
    if (!sess || sess.state.status !== 'drafting') {
      throw new Error(`编辑会话 "${sessionId}" 不存在或已结束。`);
    }

    const useUiHistory = args.historyScope === 'ui';
    const snapshotBefore = structuredClone(sess.workingDoc);
    try {
      const result = await mutator(sess.workingDoc, sess, { useUiHistory });
      sess.workingDoc = parseProjectDoc(sess.workingDoc);
      if (opts?.recordHistory !== false) {
        sess.history.pushSnapshot(snapshotBefore);
      }
      sess.state = {
        ...sess.state,
        updatedAt: new Date().toISOString(),
      };
      return result;
    } catch (err) {
      sess.workingDoc = snapshotBefore;
      throw err;
    }
  }

  async handleManageVersions(
    doc: ProjectDoc,
    session: InternalEditSession,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const action = String(args.action ?? '').trim();
    if (action === 'list') {
      const versions = await listVersionSnapshots(doc.id, this.dataDir);
      return {
        ok: true,
        versions: versions.map((v) => ({
          id: v.versionId,
          versionId: v.versionId,
          name: v.label,
          label: v.label,
          createdAt: v.createdAt,
          revision: v.revision,
        })),
      };
    }
    if (action === 'save') {
      // Snapshot session.workingDoc directly without overwriting live project.zrjd2.json on disk mid-session
      const versionsDir = getProjectVersionsDir(doc.id, this.dataDir);
      await mkdir(versionsDir, { recursive: true });
      const createdAt = new Date().toISOString();
      const versionId = `v${doc.revision}-${Date.now()}-${randomUUID().slice(0, 6)}`;
      const label = (typeof args.name === 'string' ? args.name.trim() : '') || `版本 r${doc.revision}`;
      const filePath = path.join(versionsDir, `${versionId}.json`);
      const validatedDraft = parseProjectDoc(doc);
      const envelope = {
        versionId,
        label,
        createdAt,
        revision: validatedDraft.revision,
        doc: structuredClone(validatedDraft),
      };
      await atomicWriteFile(filePath, JSON.stringify(envelope, null, 2));
      const snap = { versionId, label, createdAt, revision: validatedDraft.revision, filePath };
      return {
        ok: true,
        versionId: snap.versionId,
        name: snap.label,
        label: snap.label,
        revision: snap.revision,
        createdAt: snap.createdAt,
        version: { id: snap.versionId, name: snap.label, ...snap },
      };
    }
    if (action === 'restore') {
      const rawId = String(args.versionId ?? '').trim();
      const versions = await listVersionSnapshots(doc.id, this.dataDir);
      const target = versions.find((v) => v.versionId === rawId || v.versionId.startsWith(rawId));
      if (!target) throw new Error(`找不到版本快照 "${rawId}"。`);
      if (args.confirm !== true) {
        return {
          ok: false,
          needsConfirm: true,
          versionId: target.versionId,
          label: target.label,
          message: '恢复版本快照将替换整个工程，请传入 confirm: true 确认。',
        };
      }
      // Load snapshot into session.workingDoc only (do not overwrite disk until review_edit_session commits)
      const envelope = JSON.parse(await readFile(target.filePath, 'utf8')) as { doc: unknown };
      const restored: ProjectDoc = {
        ...parseProjectDoc(envelope.doc),
        id: doc.id,
        revision: doc.revision,
        updatedAt: new Date().toISOString(),
      };
      session.workingDoc = restored;
      this.uiHistoryByProject.delete(doc.id);
      return { ok: true, restoredVersionId: target.versionId, revision: restored.revision };
    }
    if (action === 'delete') {
      const rawId = String(args.versionId ?? '').trim();
      const versions = await listVersionSnapshots(doc.id, this.dataDir);
      const target = versions.find((v) => v.versionId === rawId || v.versionId.startsWith(rawId));
      if (!target) throw new Error(`找不到版本快照 "${rawId}"。`);
      await unlink(path.join(getProjectVersionsDir(doc.id, this.dataDir), `${target.versionId}.json`));
      return { ok: true, deletedVersionId: target.versionId };
    }
    throw new Error(`未知 manage_versions action "${action}"。`);
  }
}
