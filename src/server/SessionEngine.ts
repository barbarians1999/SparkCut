import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { EXPLAINER_TEMPLATE_CATALOG, FX_CATALOG, LUT_CATALOG, parseBuiltinTransitionId } from '../core/catalogs';
import {
  authorizeExportRequest,
  createExportRequiresUserConfirmError,
  resolveRebuildableCacheRoot,
  type EditSessionState,
  type ImageCompatibilityResult,
  type MulticamSyncAlignedItem,
  type MulticamSyncMethod,
  type MulticamSyncResult,
  type ScriptRoughCutPlan,
  type ScriptRoughCutSegment,
  type SessionOwner,
  type ToolCallContext,
} from '../core/contracts';
import {
  ProjectHistoryStack,
  acquireProjectLock,
  atomicWriteFile,
  createProject,
  deleteProject,
  duplicateProject,
  getProjectDir,
  getProjectLockPath,
  getProjectMediaDir,
  getProjectVersionsDir,
  isPidAlive,
  listProjects,
  listVersionSnapshots,
  readProject,
  readProjectLock,
  recoverProjectLock,
  releaseProjectLock,
  renameProject,
  resolveDataRoot,
  restoreProject,
  saveProject,
} from '../core/projectStore';
import {
  createDefaultTimelineDoc,
  formatTextClipName,
  isTrackKindCompatibleWithItemKind,
  normalizeTimelineDoc,
  parseProjectDoc,
  timelineDurationFrames,
  trackKindOf,
} from '../core/schema';
import type {
  CaptionsData,
  ClipEffect,
  Marker,
  MediaAsset,
  MediaAssetKind,
  MediaFolder,
  ProjectDoc,
  SourceClockMetadata,
  TimelineDoc,
  TimelineItem,
  TimelineItemKind,
  TrackKind,
  TranscriptWord,
  ZoomEffect,
  ZoomShape,
} from '../core/types';
import { probeMedia } from '../media/ffprobe';
import { inspectImageCompatibility } from '../media/imageCompatibility';
import { getPlatformAdapter, probeHwPolicy } from '../platform/index';
import {
  ASPECT_PRESETS,
  CAMERA_PRESETS,
  applyCaptionsAction,
  applyItemBackgroundAndTranscriptFields,
  buildAndValidateCustomShader,
  buildEffectInstance,
  buildInspectDigest,
  buildTransitionRecord,
  collectCaptionWords,
  createMarkerFromArgs,
  detectTimelineCycle,
  expandItemProps,
  isRecord,
  listBundledAudioFiles,
  normalizeWatermarkPatch,
  queryBuiltinLibrary,
  resolveAssetByIdOrPrefix,
  resolveItemByIdOrPrefix,
  resolveTimelineByIdOrPrefix,
  resolveTrackId,
  roundSeconds,
  sanitizeFiltersInput,
  sanitizeKeyframesInput,
  sanitizeMaskInput,
  sanitizeTranscriptWords,
  sanitizeTransformInput,
  scaleItemKeyframes,
  searchAvailableFonts,
  sha1Hex,
  splitItemKeyframes,
  splitPictureAnimationProps,
  trackAppendFrame,
  updateTrackConfig,
} from './authoringHelpers';
import {
  HeadlessExportRunner,
  type ExportCodec,
  type ExportFormat,
  type ExportHwPolicy,
  type ExportResolution,
} from './HeadlessExportRunner';
import { ALL_MCP_TOOLS, searchToolCatalog } from './toolCatalog';

const KNOWN_TOOL_NAMES = new Set<string>([
  ...ALL_MCP_TOOLS.map((t) => t.name),
  'openchatcut_status',
  'manage_captions',
]);

const LEGACY_TOOL_HINTS: Record<string, string> = {
  list_library_assets: 'browse_library',
  list_audio_assets: 'browse_library',
  search_assets: 'browse_library',
};

function shiftKeyframesForLeftTrim(
  ik: TimelineItem['keyframes'] | undefined,
  delta: number,
): TimelineItem['keyframes'] | undefined {
  if (!ik || delta === 0) return ik;
  if (delta > 0) {
    return splitItemKeyframes(ik, delta)[1];
  }
  const shift = -delta;
  const out: NonNullable<TimelineItem['keyframes']> = {};
  for (const [prop, kfs] of Object.entries(ik) as Array<[keyof NonNullable<TimelineItem['keyframes']>, Array<{ frame: number; value: number; easing?: unknown }>]>) {
    if (!kfs?.length) continue;
    out[prop] = kfs.map((k) => ({ ...k, frame: Math.max(0, k.frame + shift) })) as never;
  }
  return Object.keys(out).length ? out : undefined;
}

function readPackageVersion(): string {
  const candidates = [
    path.join(process.cwd(), 'package.json'),
    path.resolve(import.meta.dirname ?? process.cwd(), '../../package.json'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf8')) as { version?: string };
        if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
      } catch {
        // ignore
      }
    }
  }
  return '0.2.6';
}

export interface ProjectCommittedEvent {
  readonly projectId: string;
  readonly revision: number;
  readonly sessionId: string;
  readonly summary?: string;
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

interface InternalEditSession {
  state: EditSessionState;
  workingDoc: ProjectDoc;
  baseDoc: ProjectDoc;
  history: ProjectHistoryStack;
}

const DEFAULT_SESSION_HEARTBEAT_TIMEOUT_MS = 30 * 60 * 1000;

export const SUPPORTED_MEDIA_EXTS = new Set([
  '.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v',
  '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif',
  '.gif', '.svg',
  '.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg', '.opus',
]);

export const IMAGE_COMPAT_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif', '.gif', '.svg',
]);

export const IGNORED_FOLDER_NAMES = new Set(['.git', 'node_modules', '__pycache__', '.venv']);
const IMPORT_PRE_SCAN_CONCURRENCY = 4;
const STREAM_SHA1_MAX_BYTES = 32 * 1024 * 1024;

function streamSha1Hex(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha1');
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

type PreparedImportOutcome =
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

export class SessionEngine {
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly exportRunner: HeadlessExportRunner;
  private readonly onProjectCommitted?: (event: ProjectCommittedEvent) => void;
  private readonly onAssetsImported?: (event: AssetsImportedEvent) => void;
  private editorBaseUrl: string;
  private editorBaseUrlExplicit: boolean;
  private readonly allowUnattendedExport: boolean;
  private readonly sessionHeartbeatTimeoutMs: number;
  private activeProjectId: string | null = null;
  private readOnlyTarget = false;
  private readonly sessions = new Map<string, InternalEditSession>();
  private readonly sessionIdByProject = new Map<string, string>();
  private readonly pendingBeginProjects = new Set<string>();
  private readonly autoCommitQueueByProject = new Map<string, Promise<void>>();
  private readonly activeAutoCommitSessionIds = new Set<string>();
  private readonly uiHistoryByProject = new Map<string, ProjectHistoryStack>();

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
    this.exportRunner = new HeadlessExportRunner(this.dataDir);
  }

  private getUiHistory(projectId: string): ProjectHistoryStack {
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

  private assertTrackUnlocked(timeline: TimelineDoc, trackId: string): void {
    if (timeline.tracks[trackId]?.locked === true) {
      throw new Error('该轨道已锁定，无法修改或放置片段');
    }
  }

  private syncTimelineInPlace(timeline: TimelineDoc): void {
    const norm = normalizeTimelineDoc(timeline);
    timeline.trackOrder = norm.trackOrder;
    timeline.tracks = norm.tracks;
    timeline.itemOrderByTrack = norm.itemOrderByTrack;
  }

  private assertTrackKindCompatible(
    timeline: TimelineDoc,
    trackId: string,
    itemKind: string,
  ): void {
    const tKind = trackKindOf(timeline, trackId);
    if (!isTrackKindCompatibleWithItemKind(tKind, itemKind)) {
      if (tKind === 'audio') {
        throw new Error(
          `轨道类型不匹配：无法将视频或画面片段放入音频轨 "${trackId}"，请选择视频轨。`,
        );
      }
      if (tKind === 'caption') {
        throw new Error(`轨道类型不匹配：字幕轨 "${trackId}" 仅支持字幕片段。`);
      }
      throw new Error(
        `轨道类型不匹配：无法将${itemKind === 'audio' ? '音频' : '字幕'}片段放入视频轨 "${trackId}"。`,
      );
    }
  }

  private shiftLinkedFollowers(timeline: TimelineDoc, mainClipId: string, deltaFrames: number): void {
    if (deltaFrames === 0) return;
    for (const item of Object.values(timeline.items)) {
      if (item.mainClipId !== mainClipId) continue;
      if (timeline.tracks[item.track]?.locked) continue;
      item.startFrame = Math.max(0, item.startFrame + deltaFrames);
    }
  }

  private deleteLinkedFollowers(timeline: TimelineDoc, mainClipId: string): void {
    const toRemove = Object.values(timeline.items).filter(
      (it) => it.mainClipId === mainClipId && !timeline.tracks[it.track]?.locked,
    );
    for (const follower of toRemove) {
      delete timeline.items[follower.id];
      for (const [trId, tr] of Object.entries(timeline.transitions)) {
        if (tr.incomingItemId === follower.id || tr.outgoingItemId === follower.id) {
          delete timeline.transitions[trId];
        }
      }
    }
  }

  private applyTrackRippleWithLinkage(
    timeline: TimelineDoc,
    trackId: string,
    fromFrame: number,
    deltaFrames: number,
    excludeItemId?: string,
  ): void {
    if (deltaFrames === 0) return;
    const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
    const linkageOn = timeline.interaction?.linkage === true && trackId === mainTrackId;
    const shiftedMainIds: string[] = [];
    for (const item of Object.values(timeline.items)) {
      if (item.track !== trackId || item.id === excludeItemId) continue;
      if (item.startFrame >= fromFrame) {
        item.startFrame = Math.max(0, item.startFrame + deltaFrames);
        if (linkageOn) shiftedMainIds.push(item.id);
      }
    }
    for (const mid of shiftedMainIds) {
      this.shiftLinkedFollowers(timeline, mid, deltaFrames);
    }
  }

  getActiveProjectId(): string | null {
    return this.activeProjectId;
  }

  setEditorBaseUrl(baseUrl: string): void {
    const trimmed = baseUrl.trim().replace(/\/+$/, '');
    if (!trimmed) return;
    this.editorBaseUrl = trimmed;
    this.editorBaseUrlExplicit = true;
  }

  private resolveEffectiveEditorBaseUrl(explicitOverride?: string): string {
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

  private async resolveProjectIdByRef(rawRef?: string): Promise<string> {
    const ref = rawRef?.trim() || this.activeProjectId || '';
    if (!ref) {
      const list = await listProjects({ dataDir: this.dataDir });
      if (list.length === 1) return list[0]!.id;
      throw new Error('未指定目标工程，请先调用 target_project 或传入 projectId。');
    }
    const projects = await listProjects({ includeDeleted: false, dataDir: this.dataDir });
    const exact = projects.find((p) => p.id === ref);
    if (exact) return exact.id;
    const prefixMatches = projects.filter((p) => p.id.startsWith(ref));
    if (prefixMatches.length === 1) return prefixMatches[0]!.id;
    if (prefixMatches.length > 1) {
      throw new Error(`工程前缀 "${ref}" 匹配到多个工程: ${prefixMatches.map((p) => p.id).join(', ')}`);
    }
    return ref;
  }

  private async loadWorkingOrDiskDoc(projectId: string, editSessionId?: string): Promise<ProjectDoc> {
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

  // ── Session Lock Lifecycle ──────────────────────────────────────────────────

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

    this.pendingBeginProjects.add(projectId);
    const sessionId = `sess-${Date.now()}-${randomUUID().slice(0, 6)}`;
    if (internalOpts?.isAutoCommit) {
      this.activeAutoCommitSessionIds.add(sessionId);
    }
    let lockAcquired = false;
    try {
      await acquireProjectLock(projectId, {
        owner,
        sessionId,
        recoverStale: false,
        dataDir: this.dataDir,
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
        baseDoc: structuredClone(doc),
        history: new ProjectHistoryStack(100),
      };
      this.sessions.set(sessionId, internal);
      this.sessionIdByProject.set(projectId, sessionId);
      this.activeProjectId = projectId;
      this.readOnlyTarget = false;
      await this.persistSessionState(state);
      return { ...state, editSessionId: sessionId };
    } catch (err) {
      if (internalOpts?.isAutoCommit) {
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

  async reviewEditSession(args: {
    editSessionId?: string;
    summary?: string;
  }): Promise<Record<string, unknown>> {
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

    // Validate & normalize all timelines before atomic save
    const validated = parseProjectDoc(sess.workingDoc);
    for (const [tid, tl] of Object.entries(validated.timelines)) {
      validated.timelines[tid] = normalizeTimelineDoc(tl);
    }

    const committedDoc = await saveProject(validated, this.dataDir, { bumpRevision: true });
    const now = new Date().toISOString();
    sess.state = {
      ...sess.state,
      status: 'committed',
      updatedAt: now,
      ...(args.summary ? { summary: args.summary } : {}),
    };
    await this.persistSessionState(sess.state);
    await releaseProjectLock(sess.state.projectId, sid, this.dataDir);
    sess.history.clear();
    this.sessions.delete(sid);
    void this.pruneClosedSessionFiles(sess.state.projectId).catch(() => {});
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

  async discardEditSession(args: { editSessionId?: string }): Promise<Record<string, unknown>> {
    const sid =
      args.editSessionId?.trim() ||
      (this.activeProjectId ? this.sessionIdByProject.get(this.activeProjectId) : undefined);
    if (!sid || !this.sessions.has(sid)) {
      return { ok: true, status: 'already-closed', editSessionId: sid ?? null };
    }
    const sess = this.sessions.get(sid)!;
    sess.workingDoc = structuredClone(sess.baseDoc);
    sess.history.clear();
    sess.state = {
      ...sess.state,
      status: 'discarded',
      updatedAt: new Date().toISOString(),
    };
    await this.persistSessionState(sess.state);
    await releaseProjectLock(sess.state.projectId, sid, this.dataDir);
    this.sessions.delete(sid);
    void this.pruneClosedSessionFiles(sess.state.projectId).catch(() => {});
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

  private async runMutation<T>(
    args: Record<string, unknown>,
    owner: SessionOwner,
    mutator: (doc: ProjectDoc, session: InternalEditSession, ctx: { useUiHistory: boolean }) => Promise<T> | T,
    opts?: { recordHistory?: boolean },
  ): Promise<T> {
    const explicitSessionId = typeof args.editSessionId === 'string' ? args.editSessionId.trim() : '';
    const autoCommit = args.autoCommit === true;

    if (!explicitSessionId && autoCommit) {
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
        const snapshotBefore = structuredClone(sess.workingDoc);
        try {
          const result = await mutator(sess.workingDoc, sess, { useUiHistory });
          sess.workingDoc = parseProjectDoc(sess.workingDoc);
          if (opts?.recordHistory !== false) {
            sess.history.pushSnapshot(snapshotBefore, coalesceKey);
            if (isUiAutoCommit) {
              this.getUiHistory(sess.state.projectId).pushSnapshot(snapshotBefore, coalesceKey);
            }
          }
          sess.state = {
            ...sess.state,
            updatedAt: new Date().toISOString(),
          };
          await this.reviewEditSession({ editSessionId: sessionId, summary: 'autoCommit' });
          return result;
        } catch (err) {
          sess.workingDoc = snapshotBefore;
          await this.discardEditSession({ editSessionId: sessionId }).catch(() => {});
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

  // ── Media Import & Pool ─────────────────────────────────────────────────────

  private async prepareLocalPathsForImport(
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
                  cacheRoot: this.cacheDir,
                  dataDir: this.dataDir,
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

  private async applyPreparedImportsToDoc(
    doc: ProjectDoc,
    outcomes: readonly PreparedImportOutcome[],
    folderPath?: string,
    scanTimelineFps?: number,
    ffprobePath?: string,
  ): Promise<{
    imported: MediaAsset[];
    duplicateCount: number;
    unsupportedFiles: Array<{ path: string; reason: string }>;
    errors: Array<{ path: string; error: string }>;
  }> {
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
              cacheRoot: this.cacheDir,
              dataDir: this.dataDir,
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

    if (imported.length > 0 && this.onAssetsImported) {
      try {
        this.onAssetsImported({ projectId: doc.id, assets: imported });
      } catch {
        // ignore hook failure
      }
    }

    return { imported, duplicateCount, unsupportedFiles, errors };
  }

  private async importLocalPathsIntoDoc(
    doc: ProjectDoc,
    filePaths: readonly string[],
    folderPath?: string,
  ): Promise<{
    imported: MediaAsset[];
    duplicateCount: number;
    unsupportedFiles: Array<{ path: string; reason: string }>;
    errors: Array<{ path: string; error: string }>;
  }> {
    const activeTl = doc.timelines[doc.activeTimelineId];
    const timelineFps = activeTl?.fps ?? 30;
    const prepared = await this.prepareLocalPathsForImport(
      filePaths,
      Object.values(doc.media),
      timelineFps,
    );
    return this.applyPreparedImportsToDoc(
      doc,
      prepared.outcomes,
      folderPath,
      prepared.timelineFps,
      prepared.ffprobePath,
    );
  }

  private async collectFolderMediaFiles(
    dirPath: string,
    recursive: boolean,
    allowedExts?: Set<string>,
    visitedRealDirs = new Set<string>(),
    isRoot = true,
  ): Promise<string[]> {
    let realDir: string;
    let entries: Dirent[];
    if (isRoot) {
      realDir = await realpath(dirPath);
      if (visitedRealDirs.has(realDir)) return [];
      visitedRealDirs.add(realDir);
      entries = await readdir(dirPath, { withFileTypes: true });
    } else {
      try {
        realDir = await realpath(dirPath);
        if (visitedRealDirs.has(realDir)) return [];
        visitedRealDirs.add(realDir);
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch {
        return [];
      }
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    const out: string[] = [];
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_FOLDER_NAMES.has(entry.name)) continue;
        if (recursive) {
          try {
            out.push(...(await this.collectFolderMediaFiles(full, true, allowedExts, visitedRealDirs, false)));
          } catch {
            // Skip unreadable/permission-denied subdirectories
          }
        }
      } else if (entry.isSymbolicLink()) {
        try {
          const st = await stat(full);
          if (st.isDirectory()) {
            if (IGNORED_FOLDER_NAMES.has(entry.name)) continue;
            if (recursive) {
              out.push(...(await this.collectFolderMediaFiles(full, true, allowedExts, visitedRealDirs, false)));
            }
          } else if (st.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (!allowedExts || allowedExts.has(ext)) {
              out.push(full);
            }
          }
        } catch {
          // Skip broken/unreadable symlinks
        }
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!allowedExts || allowedExts.has(ext)) {
          out.push(full);
        }
      }
    }
    return out;
  }

  // ── Unified Tool Dispatch ───────────────────────────────────────────────────

  async executeTool(
    name: string,
    rawArgs: Record<string, unknown> = {},
    owner: SessionOwner = 'mcp',
    context?: Partial<ToolCallContext>,
  ): Promise<unknown> {
    const args = isRecord(rawArgs) ? rawArgs : {};

    // 1. Control & Project Lifecycle
    if (name === 'zrjd_status' || name === 'openchatcut_status') {
      const hw = await probeHwPolicy().catch(() => null);
      const projects = await listProjects({ dataDir: this.dataDir });
      return {
        ok: true,
        app: 'zuoren-jiandao-2',
        version: readPackageVersion(),
        dataDir: this.dataDir,
        activeProjectId: this.activeProjectId,
        readOnlyTarget: this.readOnlyTarget,
        activeEditSessions: [...this.sessions.values()]
          .filter((s) => s.state.status === 'drafting')
          .map((s) => s.state),
        projectCount: projects.length,
        connectedProjectIds: this.activeProjectId ? [this.activeProjectId] : [],
        toolCount: searchToolCatalog({ limit: 100 }).length,
        hwPolicy: hw,
      };
    }

    if (name === 'list_projects') {
      const list = await listProjects({
        includeDeleted: args.includeDeleted === true,
        dataDir: this.dataDir,
      });
      return list.map((p) => ({
        ...p,
        editorUrl: this.getEditorUrl(p.id, typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined),
      }));
    }

    if (name === 'create_project') {
      const doc = await createProject({
        name: typeof args.name === 'string' ? args.name : '未命名工程',
        ...(typeof args.id === 'string' ? { id: args.id } : {}),
        ...(typeof args.fps === 'number' ? { fps: args.fps } : {}),
        ...(typeof (args.compositionWidth ?? args.width) === 'number'
          ? { width: Number(args.compositionWidth ?? args.width) }
          : {}),
        ...(typeof (args.compositionHeight ?? args.height) === 'number'
          ? { height: Number(args.compositionHeight ?? args.height) }
          : {}),
        dataDir: this.dataDir,
      });
      this.activeProjectId = doc.id;
      this.readOnlyTarget = false;
      return {
        ok: true,
        id: doc.id,
        name: doc.name,
        activeTimelineId: doc.activeTimelineId,
        revision: doc.revision,
        editorUrl: this.getEditorUrl(doc.id, typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined),
      };
    }

    if (name === 'delete_project') {
      const projectId = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await readProject(projectId, this.dataDir).catch(() => null);
      const expectedName = typeof args.expectedName === 'string'
        ? args.expectedName.trim()
        : typeof args.confirmName === 'string'
          ? args.confirmName.trim()
          : '';
      if (expectedName && doc && expectedName !== doc.name) {
        throw new Error(`工程名确认不匹配: 期望 "${expectedName}"，实际 "${doc.name}"。`);
      }
      const lock = await readProjectLock(projectId, this.dataDir);
      if (lock && isPidAlive(lock.pid) && args.force !== true) {
        throw new Error(`工程 "${projectId}" 正在被编辑会话锁定 (${lock.sessionId})，请先提交或撤销。`);
      }
      await deleteProject(projectId, { hard: args.permanent === true, dataDir: this.dataDir });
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
      if (this.activeProjectId === projectId) this.activeProjectId = null;
      return { ok: true, projectId, permanent: args.permanent === true };
    }

    if (name === 'restore_project') {
      const projectId = String(args.projectId ?? '').trim();
      const restored = await restoreProject(projectId, this.dataDir);
      return {
        ok: true,
        id: restored.id,
        name: restored.name,
        editorUrl: this.getEditorUrl(restored.id, typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined),
      };
    }

    if (name === 'duplicate_project') {
      const projectId = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const dup = await duplicateProject(projectId, {
        ...(typeof args.name === 'string' ? { newName: args.name } : {}),
        ...(typeof args.newId === 'string' ? { newId: args.newId } : {}),
        dataDir: this.dataDir,
      });
      return {
        ok: true,
        sourceProjectId: projectId,
        newProjectId: dup.id,
        name: dup.name,
        editorUrl: this.getEditorUrl(dup.id, typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined),
      };
    }

    if (name === 'rename_project') {
      const projectId = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const activeSid = this.sessionIdByProject.get(projectId);
      const activeSess = activeSid ? this.sessions.get(activeSid) : undefined;
      const lock = await readProjectLock(projectId, this.dataDir);
      if (lock && isPidAlive(lock.pid) && (!activeSess || lock.sessionId !== activeSess.state.sessionId)) {
        throw new Error(`工程 "${projectId}" 正在被其他编辑会话锁定 (${lock.sessionId})，无法重命名。`);
      }
      const updated = await renameProject(projectId, String(args.name ?? ''), this.dataDir);
      if (activeSess) {
        activeSess.workingDoc.name = updated.name;
        activeSess.baseDoc.name = updated.name;
      }
      return {
        ok: true,
        id: updated.id,
        name: updated.name,
        editorUrl: this.getEditorUrl(updated.id, typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined),
      };
    }

    if (name === 'target_project') {
      const projectId = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await readProject(projectId, this.dataDir);
      this.activeProjectId = doc.id;
      this.readOnlyTarget = args.readOnly === true;
      return {
        ok: true,
        projectId: doc.id,
        name: doc.name,
        readOnly: this.readOnlyTarget,
        editorUrl: this.getEditorUrl(doc.id, typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined),
      };
    }

    if (name === 'get_editor_url') {
      const projectId = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      return {
        ok: true,
        projectId,
        editorUrl: this.getEditorUrl(projectId, typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined),
      };
    }

    // 2. Edit Session Lock
    if (name === 'begin_edit_session') {
      return this.beginEditSession({
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        owner: (args.owner as SessionOwner | undefined) ?? owner,
        clientName: typeof args.clientName === 'string' ? args.clientName : undefined,
        approvalMode: typeof args.approvalMode === 'string' ? args.approvalMode : undefined,
        summary: typeof args.summary === 'string' ? args.summary : undefined,
      });
    }
    if (name === 'get_edit_session') {
      return this.getEditSession({
        editSessionId: typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
      });
    }
    if (name === 'list_edit_sessions') {
      return this.listEditSessions({
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        allProjects: args.allProjects === true,
        staleOnly: args.staleOnly === true,
      });
    }
    if (name === 'review_edit_session') {
      return this.reviewEditSession({
        editSessionId: typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
        summary: typeof args.summary === 'string' ? args.summary : undefined,
      });
    }
    if (name === 'discard_edit_session') {
      return this.discardEditSession({
        editSessionId: typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
      });
    }
    if (name === 'recover_edit_session') {
      return this.recoverEditSession({
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        editSessionId: typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
        action: typeof args.action === 'string' ? args.action : undefined,
        force: args.force === true,
        releaseAllStale: args.releaseAllStale === true,
      });
    }

    // 3. Read & Inspect (lockless)
    if (name === 'ToolSearch') {
      return {
        ok: true,
        tools: searchToolCatalog({
          query: typeof args.query === 'string' ? args.query : undefined,
          category: typeof args.category === 'string' ? args.category : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        }),
      };
    }

    if (name === 'browse_library') {
      return queryBuiltinLibrary({
        category: typeof args.category === 'string' ? args.category : undefined,
        group: typeof args.group === 'string' ? args.group : undefined,
        query: typeof args.query === 'string' ? args.query : undefined,
        id: typeof args.id === 'string' ? args.id : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        offset: typeof args.offset === 'number' ? args.offset : undefined,
      });
    }

    if (name === 'list_templates') {
      return {
        ok: true,
        categories: ['explainer-kits'],
        templates: EXPLAINER_TEMPLATE_CATALOG.map((t) => ({
          id: t.id,
          name: t.name,
          description: t.description,
          tags: t.tags,
          durationInFrames: t.durationInFrames,
        })),
      };
    }

    if (name === 'search_templates') {
      const q = String(args.query ?? '').trim().toLowerCase();
      const templates = EXPLAINER_TEMPLATE_CATALOG.filter(
        (t) =>
          t.id.toLowerCase().includes(q) ||
          t.name.toLowerCase().includes(q) ||
          t.description.toLowerCase().includes(q) ||
          t.tags.some((tag) => tag.toLowerCase().includes(q)),
      );
      return { ok: true, count: templates.length, templates };
    }

    if (name === 'search_fonts') {
      const fonts = searchAvailableFonts(String(args.query ?? ''));
      return { ok: true, count: fonts.length, fonts };
    }

    if (name === 'list_audio') {
      const bundled = listBundledAudioFiles();
      let poolAudio: MediaAsset[] = [];
      try {
        const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
        const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
        poolAudio = Object.values(doc.media).filter((a) => a.kind === 'audio' || a.hasAudio);
      } catch {
        // optional project
      }
      return { ok: true, bundled, poolAudio };
    }

    if (name === 'probe_media') {
      const source = String(args.source ?? '').trim();
      if (!source) throw new Error('probe_media 需要提供 source。');
      let resolvedPath = source;
      if (!existsSync(source)) {
        const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
        const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
        const asset = resolveAssetByIdOrPrefix(doc, source);
        resolvedPath = asset.src;
      }
      const hw = await probeHwPolicy();
      const probe = await probeMedia(resolvedPath, 30, hw.ffprobePath);
      return { ok: true, probe };
    }

    if (
      name === 'manage_media_pool' &&
      (args.action === 'list' || args.action === 'scan_unused')
    ) {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      return this.handleManageMediaPool(doc, args);
    }

    if (name === 'read_project') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);

      if (args.view === 'inspect') {
        return buildInspectDigest(doc, timeline, {
          maxCaptionWidth: typeof args.maxCaptionWidth === 'number' ? args.maxCaptionWidth : undefined,
          captionTrackId: typeof args.captionTrackId === 'string' ? args.captionTrackId : undefined,
          includeTimelineList: args.includeTimelineList !== false,
        });
      }

      if (args.view === 'assets') {
        let assets = Object.values(doc.media);
        if (typeof args.assetId === 'string' && args.assetId.trim()) {
          const prefixes = args.assetId.split(',').map((s) => s.trim()).filter(Boolean);
          assets = assets.filter((a) => prefixes.some((p) => a.id.startsWith(p)));
        }
        return {
          ok: true,
          projectId: doc.id,
          assetCount: assets.length,
          assets: args.code === true ? assets : assets.map(({ code: _code, ...rest }) => rest),
          folders: Object.values(doc.mediaFolders),
        };
      }

      let items = Object.values(timeline.items);
      if (typeof args.track === 'string' && args.track.trim()) {
        const tid = resolveTrackId(timeline, args.track);
        items = items.filter((it) => it.track === tid);
      }
      if (typeof args.fromFrame === 'number') {
        const ff = args.fromFrame;
        items = items.filter((it) => it.startFrame + it.durationInFrames > ff);
      }
      if (typeof args.toFrame === 'number') {
        const tf = args.toFrame;
        items = items.filter((it) => it.startFrame < tf);
      }
      if (typeof args.itemId === 'string' && args.itemId.trim()) {
        const prefixes = args.itemId.split(',').map((s) => s.trim()).filter(Boolean);
        items = items.filter((it) => prefixes.some((p) => it.id.startsWith(p)));
      }

      const tlSummary = {
        ...timeline,
        totalFrames: timelineDurationFrames(timeline),
        durationSeconds: roundSeconds(timelineDurationFrames(timeline), timeline.fps),
        items,
      };

      if (args.view === 'timeline') {
        return { ok: true, projectId: doc.id, timeline: tlSummary };
      }

      return {
        ok: true,
        project: {
          id: doc.id,
          name: doc.name,
          schemaVersion: doc.schemaVersion,
          revision: doc.revision,
          activeTimelineId: doc.activeTimelineId,
          timelines: Object.values(doc.timelines).map((t) => ({
            id: t.id,
            name: t.name,
            fps: t.fps,
            width: t.width,
            height: t.height,
            totalFrames: timelineDurationFrames(t),
          })),
          customShaders: doc.customShaders ?? {},
        },
        timeline: tlSummary,
        mediaPool: {
          assetCount: Object.keys(doc.media).length,
          assets: Object.values(doc.media),
        },
      };
    }

    if (name === 'read_timeline') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      const totalFrames = timelineDurationFrames(timeline);

      let items = Object.values(timeline.items);
      const trackArg = (args.trackId ?? args.track) as string | undefined;
      if (trackArg?.trim()) {
        const tid = resolveTrackId(timeline, trackArg);
        items = items.filter((it) => it.track === tid);
      }
      const ff =
        typeof args.fromFrame === 'number'
          ? args.fromFrame
          : typeof args.fromSeconds === 'number'
            ? Math.floor(args.fromSeconds * timeline.fps)
            : undefined;
      const tf =
        typeof args.toFrame === 'number'
          ? args.toFrame
          : typeof args.toSeconds === 'number'
            ? Math.ceil(args.toSeconds * timeline.fps)
            : undefined;
      if (ff !== undefined) items = items.filter((it) => it.startFrame + it.durationInFrames > ff);
      if (tf !== undefined) items = items.filter((it) => it.startFrame < tf);
      items.sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));

      return {
        ok: true,
        timelineId: timeline.id,
        name: timeline.name,
        fps: timeline.fps,
        width: timeline.width,
        height: timeline.height,
        totalFrames,
        durationSeconds: roundSeconds(totalFrames, timeline.fps),
        totalItemCount: Object.keys(timeline.items).length,
        tracks: timeline.trackOrder.map((id) => {
          const cfg = timeline.tracks[id];
          const count = Object.values(timeline.items).filter((it) => it.track === id).length;
          return {
            id,
            kind: trackKindOf(timeline, id),
            name: cfg?.name ?? id,
            hidden: cfg?.hidden === true,
            muted: cfg?.muted === true,
            soloed: cfg?.soloed === true,
            locked: cfg?.locked === true,
            audioRouting: cfg?.audioRouting ?? null,
            clipCount: count,
          };
        }),
        items: args.summaryOnly === true ? [] : items,
        transitions: Object.values(timeline.transitions),
        markers: timeline.markers,
        watermark: timeline.watermark,
      };
    }

    if (name === 'read_captions') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      const enrichCaptionsForRead = (caps: CaptionsData | null, timelineHeight: number) => {
        if (!caps) return null;
        const rawSize = caps.styleOverride?.fontSize;
        const computedPx =
          typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0
            ? Math.round((rawSize > 2 ? rawSize : rawSize * Math.max(1, timelineHeight)) * 100) / 100
            : null;
        const style: Record<string, unknown> = {
          ...(caps.styleOverride ?? {}),
          ...(computedPx !== null ? { fontSizePx: computedPx, sizePx: computedPx } : {}),
        };
        return {
          ...caps,
          style,
        };
      };
      if (args.list === true) {
        const capTracks = timeline.trackOrder
          .filter((id) => trackKindOf(timeline, id) === 'caption')
          .map((id) => ({
            id,
            name: timeline.tracks[id]?.name ?? id,
            captions: enrichCaptionsForRead(timeline.tracks[id]?.captions ?? timeline.captions ?? null, timeline.height),
          }));
        return { ok: true, captionsHidden: timeline.captionsHidden === true, tracks: capTracks };
      }
      const capTrackId = typeof args.captionTrackId === 'string'
        ? resolveTrackId(timeline, args.captionTrackId, 'caption')
        : timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'caption');
      const rawCaps = capTrackId ? (timeline.tracks[capTrackId]?.captions ?? timeline.captions ?? null) : null;
      const enriched = enrichCaptionsForRead(rawCaps, timeline.height);
      const fontSizePx =
        enriched && typeof enriched.style?.fontSizePx === 'number' ? enriched.style.fontSizePx : null;
      const words = capTrackId ? collectCaptionWords(timeline, capTrackId) : [];
      return {
        ok: true,
        captionTrackId: capTrackId,
        captionsHidden: timeline.captionsHidden === true,
        captions: enriched,
        style: enriched?.style ?? {},
        fontSizePx,
        cues: words.map((w, index) => ({
          cueId: w.id ?? `cue-${index}`,
          index,
          text: w.text,
          startMs: w.start,
          endMs: w.end,
        })),
      };
    }

    if (name === 'read_transcript') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      const pauseMs = Math.round((typeof args.silenceThresholdSeconds === 'number' ? args.silenceThresholdSeconds : 0.5) * 1000);
      const maxWords = Math.max(1, Math.min(100, Math.round(Number(args.maxWordsPerPhrase ?? 40))));

      let items = Object.values(timeline.items).filter((it) => Array.isArray(it.transcript) && it.transcript.length > 0);
      if (typeof args.itemId === 'string' && args.itemId.trim()) {
        const target = resolveItemByIdOrPrefix(timeline, args.itemId);
        items = items.filter((it) => it.id === target.id);
      } else if (typeof args.track === 'string' && args.track.trim()) {
        const tid = resolveTrackId(timeline, args.track);
        items = items.filter((it) => it.track === tid);
      }

      const phrases: Array<Record<string, unknown>> = [];
      for (const item of items) {
        const words = (item.transcript ?? []).filter((w) => !w.deleted);
        let cur: typeof words = [];
        const flush = () => {
          if (!cur.length) return;
          const startMs = cur[0]!.start;
          const endMs = cur[cur.length - 1]!.end;
          phrases.push({
            itemId: item.id,
            track: item.track,
            text: cur.map((w) => w.text).join(' '),
            startMs,
            endMs,
            fromFrame: item.startFrame + Math.round((startMs / 1000) * timeline.fps),
            toFrame: item.startFrame + Math.round((endMs / 1000) * timeline.fps),
            wordCount: cur.length,
          });
          cur = [];
        };
        for (const w of words) {
          const prev = cur[cur.length - 1];
          if (prev && (w.start - prev.end >= pauseMs || cur.length >= maxWords || w.speaker !== prev.speaker)) {
            flush();
          }
          cur.push(w);
        }
        flush();
      }
      const offset = Math.max(0, Math.round(Number(args.offset ?? 0)));
      const limit = Math.max(1, Math.min(200, Math.round(Number(args.limit ?? 80))));
      return {
        ok: true,
        totalPhrases: phrases.length,
        phrases: phrases.slice(offset, offset + limit),
      };
    }

    if (name === 'find_transcript') {
      const query = String(args.query ?? '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      if (!query) throw new Error('find_transcript 需要非空 query。');
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      const limit = Math.max(1, Math.min(100, Math.round(Number(args.limit ?? 10))));
      const hits: Array<Record<string, unknown>> = [];

      const searchWords = (words: readonly { text: string; start: number; end: number; deleted?: boolean }[], item?: TimelineItem, asset?: MediaAsset) => {
        const active = words.filter((w) => !w.deleted);
        for (let i = 0; i < active.length; i += 1) {
          let combined = '';
          for (let j = i; j < Math.min(active.length, i + 24); j += 1) {
            combined += active[j]!.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
            if (combined.includes(query)) {
              const startMs = active[i]!.start;
              const endMs = active[j]!.end;
              hits.push({
                ...(item ? { itemId: item.id, track: item.track } : {}),
                ...(asset ? { assetId: asset.id } : {}),
                text: active.slice(i, j + 1).map((w) => w.text).join(' '),
                startMs,
                endMs,
                ...(item
                  ? {
                      fromFrame: item.startFrame + Math.round((startMs / 1000) * timeline.fps),
                      toFrame: item.startFrame + Math.round((endMs / 1000) * timeline.fps),
                    }
                  : {}),
                ...(args.includeWordTimestamps === true ? { words: active.slice(i, j + 1) } : {}),
              });
              i = j;
              break;
            }
          }
          if (hits.length >= limit) break;
        }
      };

      if (typeof args.asset === 'string' && args.asset.trim()) {
        const asset = resolveAssetByIdOrPrefix(doc, args.asset);
        searchWords(asset.transcript ?? [], undefined, asset);
      } else {
        const trackFilter = typeof args.track === 'string' ? resolveTrackId(timeline, args.track) : undefined;
        for (const item of Object.values(timeline.items)) {
          if (trackFilter && item.track !== trackFilter) continue;
          if (item.transcript?.length) searchWords(item.transcript, item);
          if (hits.length >= limit) break;
        }
      }
      return { ok: true, count: hits.length, hits };
    }

    // 4. Frame Inspection & Export
    if (name === 'export_preview_frames' || name === 'view_timeline_frames') {
      const pid =
        typeof args.projectFile === 'string' || args.latest === true
          ? (typeof args.projectId === 'string' ? args.projectId : undefined)
          : await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      let resolvedPid = pid;
      if (!resolvedPid && args.latest === true) {
        const all = await listProjects({ dataDir: this.dataDir });
        if (!all.length) throw new Error('没有找到任何工程。');
        resolvedPid = all[0]!.id;
      }
      const projectDoc = resolvedPid
        ? await this.loadWorkingOrDiskDoc(resolvedPid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined)
        : undefined;
      return this.exportRunner.renderFrames({
        projectId: resolvedPid,
        projectDoc,
        projectFile: typeof args.projectFile === 'string' ? args.projectFile : undefined,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        frames: Array.isArray(args.frames) ? args.frames.map(Number) : undefined,
        seconds: Array.isArray(args.seconds) ? args.seconds.map(Number) : undefined,
        fromSeconds: typeof args.fromSeconds === 'number' ? args.fromSeconds : undefined,
        toSeconds: typeof args.toSeconds === 'number' ? args.toSeconds : undefined,
        count: typeof args.count === 'number' ? args.count : name === 'view_timeline_frames' ? 4 : 6,
        format: typeof args.format === 'string' ? (args.format as 'png' | 'jpg' | 'jpeg') : name === 'view_timeline_frames' ? 'jpeg' : 'png',
        fullResolution: typeof args.fullResolution === 'boolean' ? args.fullResolution : name === 'export_preview_frames',
        grid: typeof args.grid === 'boolean' ? args.grid : name === 'view_timeline_frames',
        outputDir: typeof args.outputDir === 'string' ? args.outputDir : undefined,
        forceCpu: args.forceCpu === true,
      });
    }

    if (name === 'view_asset_frames') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      let srcPath: string;
      let sourceStartFrame: number | undefined;
      let sourceDurationInFrames: number | undefined;

      if (typeof args.itemId === 'string' && args.itemId.trim()) {
        const item = resolveItemByIdOrPrefix(timeline, args.itemId);
        const asset = item.sourceAssetId ? doc.media[item.sourceAssetId] : undefined;
        srcPath = asset?.src ?? item.src ?? '';
        sourceStartFrame = item.srcInFrame;
        sourceDurationInFrames = item.sourceDurationInFrames ?? item.durationInFrames;
      } else if (typeof args.assetId === 'string' && args.assetId.trim()) {
        const asset = resolveAssetByIdOrPrefix(doc, args.assetId);
        srcPath = asset.src;
      } else {
        throw new Error('view_asset_frames 需要提供 assetId 或 itemId。');
      }

      return this.exportRunner.extractAssetFrames({
        srcPath,
        fps: timeline.fps,
        sourceStartFrame,
        sourceDurationInFrames,
        sourceTimesMs: Array.isArray(args.sourceTimesMs) ? args.sourceTimesMs.map(Number) : undefined,
        frames: Array.isArray(args.frames) ? args.frames.map(Number) : undefined,
        seconds: Array.isArray(args.seconds) ? args.seconds.map(Number) : undefined,
        fromSeconds: typeof args.fromSeconds === 'number' ? args.fromSeconds : undefined,
        toSeconds: typeof args.toSeconds === 'number' ? args.toSeconds : undefined,
        count: typeof args.count === 'number' ? args.count : undefined,
        outputDir: typeof args.outputDir === 'string' ? args.outputDir : undefined,
      });
    }

    if (name === 'submit_export' || name === 'submit_render_job') {
      const authCtx: ToolCallContext = {
        owner,
        exportApprovalToken:
          context?.exportApprovalToken ??
          (typeof args.exportApprovalToken === 'string' ? args.exportApprovalToken : undefined),
        allowUnattendedExport:
          context?.allowUnattendedExport ??
          (this.allowUnattendedExport || process.env.ZRJD_ALLOW_MCP_EXPORT === '1'),
        cliConfirmExport: context?.cliConfirmExport === true,
      };
      const preAuth = authorizeExportRequest(authCtx, {
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        consumeToken: false,
      });
      if (!preAuth.allowed) {
        throw createExportRequiresUserConfirmError(preAuth.message);
      }

      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const targetTimelineId =
        typeof args.timelineId === 'string' && args.timelineId.trim()
          ? args.timelineId.trim()
          : doc.activeTimelineId;
      const finalAuth = authorizeExportRequest(authCtx, {
        projectId: doc.id,
        timelineId: targetTimelineId,
        consumeToken: true,
      });
      if (!finalAuth.allowed) {
        throw createExportRequiresUserConfirmError(finalAuth.message);
      }

      const params = {
        projectId: doc.id,
        projectDoc: doc,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        format: typeof args.format === 'string' ? (args.format as ExportFormat) : undefined,
        codec: typeof args.codec === 'string' ? (args.codec as ExportCodec) : undefined,
        hw: typeof args.hw === 'string' ? (args.hw as ExportHwPolicy) : undefined,
        forceCpu: args.forceCpu === true,
        resolution: typeof args.resolution === 'string' ? (args.resolution as ExportResolution) : undefined,
        fps: typeof args.fps === 'number' ? args.fps : undefined,
        videoBitrate: typeof args.videoBitrate === 'number' ? args.videoBitrate : undefined,
        outputPath: typeof args.outputPath === 'string' ? args.outputPath : undefined,
        name: typeof args.name === 'string' ? args.name : undefined,
        startFrame: typeof args.startFrame === 'number' ? args.startFrame : undefined,
        endFrameExclusive: typeof args.endFrameExclusive === 'number' ? args.endFrameExclusive : undefined,
        startSeconds: typeof args.startSeconds === 'number' ? args.startSeconds : undefined,
        endSeconds: typeof args.endSeconds === 'number' ? args.endSeconds : undefined,
        saveToMediaPool: args.saveToMediaPool === true,
        transparentBackground: args.transparentBackground === true,
        isolatedItemId:
          typeof args.isolatedItemId === 'string' && args.isolatedItemId.trim()
            ? args.isolatedItemId.trim()
            : undefined,
        stripPrivacyMetadata:
          typeof args.stripPrivacyMetadata === 'boolean' ? args.stripPrivacyMetadata : undefined,
        includeAudio: typeof args.includeAudio === 'boolean' ? args.includeAudio : undefined,
      };
      if (name === 'submit_render_job') {
        const job = this.exportRunner.submitRenderJob(params);
        return { ok: true, renderId: job.renderId, job };
      }
      const exportResult = await this.exportRunner.prepareAndRunExport(params);
      if (args.saveToMediaPool === true && exportResult.mediaPoolAsset) {
        const activeSessId =
          (typeof args.editSessionId === 'string' ? args.editSessionId.trim() : '') ||
          this.sessionIdByProject.get(doc.id);
        const sess = activeSessId ? this.sessions.get(activeSessId) : undefined;
        if (sess && sess.state.status === 'drafting') {
          sess.workingDoc.media[exportResult.mediaPoolAsset.id] = exportResult.mediaPoolAsset;
        }
      }
      return exportResult;
    }

    if (name === 'detect_jianying_draft_roots') {
      return { ok: true, roots: this.exportRunner.detectJianyingDraftRoots() };
    }

    if (name === 'export_subtitles') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const res = await this.exportRunner.exportSubtitles({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        trackId:
          typeof (args.trackId ?? args.captionTrackId) === 'string'
            ? String(args.trackId ?? args.captionTrackId)
            : undefined,
        format: args.format === 'txt' ? 'txt' : 'srt',
        outputPath: typeof args.outputPath === 'string' ? args.outputPath : undefined,
        name: typeof args.name === 'string' ? args.name : undefined,
      });
      return { ok: true, ...res };
    }

    if (name === 'export_fcpxml') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const res = await this.exportRunner.exportFcpxml({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        outputPath: typeof args.outputPath === 'string' ? args.outputPath : undefined,
        overlayMovPath: typeof args.overlayMovPath === 'string' ? args.overlayMovPath : undefined,
        nleFormat: args.nleFormat === 'fcp_xml_resolve' ? 'fcp_xml_resolve' : 'fcp_xml',
        title: typeof args.title === 'string' ? args.title : undefined,
        name: typeof args.name === 'string' ? args.name : undefined,
      });
      return { ok: true, ...res };
    }

    if (name === 'export_jianying_draft') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const res = await this.exportRunner.exportJianyingDraft({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        draftRootDir: typeof args.draftRootDir === 'string' ? args.draftRootDir : undefined,
        draftName: typeof args.draftName === 'string' ? args.draftName : undefined,
      });
      return { ...res };
    }

    if (name === 'manage_timelines' && args.action === 'list') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      return this.handleManageTimelines(doc, args);
    }

    if (name === 'edit_track' && args.action === 'list') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      return this.handleEditTrack(timeline, args);
    }

    if (name === 'manage_effects' && args.action === 'list') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      return this.handleManageEffects(doc, timeline, args);
    }

    if (name === 'manage_markers' && args.action === 'list') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      return this.handleManageMarkers(timeline, args);
    }

    if (name === 'manage_captions' && args.action === 'source_list') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      return applyCaptionsAction(timeline, args).result;
    }

    if (name === 'manage_versions' && args.action === 'list') {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const versions = await listVersionSnapshots(pid, this.dataDir);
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

    if (name === 'track_export') {
      return this.exportRunner.trackExport({
        action: args.action === 'wait' ? 'wait' : 'status',
        renderIds: typeof args.renderIds === 'string' ? args.renderIds : undefined,
        latest: typeof args.latest === 'boolean' ? args.onlyActive !== true && args.latest : undefined,
        onlyActive: args.onlyActive === true,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        timeoutSeconds: typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : undefined,
      });
    }

    if (name === 'verify_export') {
      return this.exportRunner.verifyExport({
        renderId: typeof args.renderId === 'string' ? args.renderId : undefined,
        src: typeof args.src === 'string' ? args.src : undefined,
        outputPath: typeof args.outputPath === 'string' ? args.outputPath : undefined,
      });
    }

    if (name === 'read_export_history') {
      const exports = this.exportRunner.readExportHistory({
        limit: typeof args.limit === 'number' ? args.limit : 20,
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
      });
      return { ok: true, count: exports.length, exports };
    }

    if (name === 'sync_multicam' && args.applyOffsets === false) {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      return this.handleSyncMulticam(doc, timeline, args, false);
    }

    if (name === 'apply_script_rough_cut' && (args.previewOnly === true || args.validateOnly === true)) {
      const pid = await this.resolveProjectIdByRef(typeof args.projectId === 'string' ? args.projectId : undefined);
      const doc = await this.loadWorkingOrDiskDoc(pid, typeof args.editSessionId === 'string' ? args.editSessionId : undefined);
      const timeline = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      return this.handleApplyScriptRoughCut(doc, timeline, args, false);
    }

    if (!KNOWN_TOOL_NAMES.has(name)) {
      const hinted = LEGACY_TOOL_HINTS[name];
      if (hinted) {
        throw new Error(
          `未知或未注册的工具 "${name}"（2.0 已更名为 "${hinted}"，可使用 ToolSearch 或 scut tools 查询可用工具）。`,
        );
      }
      throw new Error(`未知或未注册的工具 "${name}"。请使用 ToolSearch 或 scut tools 查看可用工具列表。`);
    }

    // 5. Mutations (must hold editSessionId or autoCommit: true)
    const explicitSessionId = typeof args.editSessionId === 'string' ? args.editSessionId.trim() : '';
    if (
      (name === 'import_folder' || name === 'import_assets' || name === 'import_asset') &&
      args.autoCommit === true &&
      !explicitSessionId
    ) {
      const projectId = await this.resolveProjectIdByRef(
        typeof args.projectId === 'string' ? args.projectId : undefined,
      );
      if (this.pendingBeginProjects.has(projectId) && !this.autoCommitQueueByProject.has(projectId)) {
        throw new Error(`工程 "${projectId}" 正在开启另一个编辑会话，请勿并发获取写入锁。`);
      }
      const existingSessId = this.sessionIdByProject.get(projectId);
      if (existingSessId && !this.activeAutoCommitSessionIds.has(existingSessId)) {
        const existingSess = this.sessions.get(existingSessId);
        if (existingSess && existingSess.state.status === 'drafting') {
          throw new Error(`工程 "${projectId}" 已有进行中的编辑会话 (${existingSessId})。`);
        }
      }
      const existingLock = await readProjectLock(projectId, this.dataDir);
      if (existingLock && !this.activeAutoCommitSessionIds.has(existingLock.sessionId)) {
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
        filePaths = await this.collectFolderMediaFiles(dirPath, args.recursive !== false, exts);
        scannedCount = filePaths.length;
      }

      const snapshotDoc = await readProject(projectId, this.dataDir);
      const snapshotTl = resolveTimelineByIdOrPrefix(
        snapshotDoc,
        typeof args.timelineId === 'string' ? args.timelineId : undefined,
      );
      const prepared = await this.prepareLocalPathsForImport(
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
      return this.runMutation(resolvedArgs, owner, async (doc) => {
        const res = await this.applyPreparedImportsToDoc(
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

    const recordHistory =
      name !== 'undo_last_change' &&
      name !== 'redo_last_change' &&
      !(name === 'manage_versions' && (args.action === 'save' || args.action === 'delete'));
    return this.runMutation(args, owner, async (doc, session, ctx) => {
      return this.executeMutatingTool(name, args, doc, session, ctx.useUiHistory);
    }, { recordHistory });
  }

  private async executeMutatingTool(
    name: string,
    args: Record<string, unknown>,
    doc: ProjectDoc,
    session: InternalEditSession,
    useUiHistory = false,
  ): Promise<unknown> {
    const timeline = resolveTimelineByIdOrPrefix(
      doc,
      typeof args.timelineId === 'string' ? args.timelineId : undefined,
    );

    if (name === 'undo_last_change') {
      const stack = useUiHistory ? this.getUiHistory(doc.id) : session.history;
      const undone = stack.undo(doc);
      if (!undone) throw new Error('没有可撤销的操作。');
      session.workingDoc = undone;
      return { ok: true, scope: useUiHistory ? 'ui' : 'session', history: stack.stats() };
    }

    if (name === 'redo_last_change') {
      const stack = useUiHistory ? this.getUiHistory(doc.id) : session.history;
      const redone = stack.redo(doc);
      if (!redone) throw new Error('没有可重做的操作。');
      session.workingDoc = redone;
      return { ok: true, scope: useUiHistory ? 'ui' : 'session', history: stack.stats() };
    }

    if (name === 'import_asset') {
      const p = String(args.path ?? '').trim();
      if (!p) throw new Error('import_asset 需要提供 path。');
      const res = await this.importLocalPathsIntoDoc(
        doc,
        [p],
        typeof args.folderPath === 'string' ? args.folderPath : undefined,
      );
      if (res.errors.length) {
        throw new Error(res.errors[0]!.error);
      }
      if (res.unsupportedFiles.length) {
        throw new Error(res.unsupportedFiles[0]!.reason);
      }
      return { ok: true, ...res };
    }

    if (name === 'import_assets') {
      const paths = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : [];
      if (!paths.length) throw new Error('import_assets 需要非空 paths 数组。');
      const res = await this.importLocalPathsIntoDoc(
        doc,
        paths,
        typeof args.folderPath === 'string' ? args.folderPath : undefined,
      );
      return { ok: true, ...res };
    }

    if (name === 'import_folder') {
      const dirPath = path.resolve(String(args.path ?? '').trim());
      if (!existsSync(dirPath)) throw new Error(`文件夹不存在: ${dirPath}`);
      const exts = Array.isArray(args.extensions) && args.extensions.length
        ? new Set(args.extensions.map((e) => (String(e).startsWith('.') ? String(e).toLowerCase() : `.${String(e).toLowerCase()}`)))
        : undefined;
      const files = await this.collectFolderMediaFiles(dirPath, args.recursive !== false, exts);
      const res = await this.importLocalPathsIntoDoc(
        doc,
        files,
        typeof args.folderPath === 'string' ? args.folderPath : undefined,
      );
      return { ok: true, scannedCount: files.length, ...res };
    }

    if (name === 'manage_media_pool') {
      if (args.action === 'replace_asset') {
        return this.handleReplaceAsset(doc, timeline, args);
      }
      return this.handleManageMediaPool(doc, args);
    }

    if (name === 'replace_asset') {
      return this.handleReplaceAsset(doc, timeline, args);
    }

    if (name === 'manage_versions') {
      return this.handleManageVersions(doc, session, args);
    }

    if (name === 'manage_timelines') {
      return this.handleManageTimelines(doc, args);
    }

    if (name === 'edit_track') {
      return this.handleEditTrack(timeline, args);
    }

    if (name === 'edit_item') {
      return this.handleEditItem(doc, timeline, args);
    }

    if (name === 'update_item_props') {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      this.assertTrackUnlocked(timeline, item.track);
      const rawProps = isRecord(args.props) ? args.props : {};
      item.props = expandItemProps(item.kind, rawProps, item.props);
      if (
        item.kind === 'text' &&
        Object.prototype.hasOwnProperty.call(rawProps, 'text') &&
        rawProps.text !== undefined
      ) {
        item.name = formatTextClipName(item.props.text);
      }
      return { ok: true, itemId: item.id, name: item.name, props: item.props };
    }

    if (name === 'move_item') {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      this.assertTrackUnlocked(timeline, item.track);
      const oldTrack = item.track;
      const oldStart = item.startFrame;
      const rawTrackRef = args.track ?? args.trackId;
      if (typeof rawTrackRef === 'string') {
        const nextTrack = resolveTrackId(timeline, rawTrackRef);
        this.assertTrackUnlocked(timeline, nextTrack);
        this.assertTrackKindCompatible(timeline, nextTrack, item.kind);
        item.track = nextTrack;
      }
      if (typeof args.startFrame === 'number' && Number.isFinite(args.startFrame)) {
        item.startFrame = Math.max(0, Math.round(args.startFrame));
      }
      const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
      if (
        timeline.interaction?.linkage === true &&
        oldTrack === mainTrackId &&
        item.track === mainTrackId &&
        item.startFrame !== oldStart
      ) {
        this.shiftLinkedFollowers(timeline, item.id, item.startFrame - oldStart);
      }
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, item };
    }

    if (name === 'set_item_timing') {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      this.assertTrackUnlocked(timeline, item.track);
      const oldTrack = item.track;
      const oldStart = item.startFrame;
      const oldEnd = item.startFrame + item.durationInFrames;
      const rawTrackRef = args.track ?? args.trackId;
      if (typeof rawTrackRef === 'string') {
        const nextTrack = resolveTrackId(timeline, rawTrackRef);
        this.assertTrackUnlocked(timeline, nextTrack);
        this.assertTrackKindCompatible(timeline, nextTrack, item.kind);
        item.track = nextTrack;
      }
      if (typeof args.startFrame === 'number' && Number.isFinite(args.startFrame)) {
        item.startFrame = Math.max(0, Math.round(args.startFrame));
      }
      if (typeof args.durationInFrames === 'number' && Number.isFinite(args.durationInFrames)) {
        item.durationInFrames = Math.max(1, Math.round(args.durationInFrames));
      }
      const isLeftTrim = args.trimEdge === 'left' && item.startFrame !== oldStart;
      const leftDelta = item.startFrame - oldStart;
      const isFiniteMedia =
        item.kind === 'video' ||
        item.kind === 'audio' ||
        item.kind === 'gif' ||
        item.kind === 'sequence';
      if (typeof args.srcInFrame === 'number' && Number.isFinite(args.srcInFrame)) {
        item.srcInFrame = Math.max(0, Math.round(args.srcInFrame));
      } else if (isLeftTrim && isFiniteMedia) {
        item.srcInFrame = Math.max(
          0,
          (item.srcInFrame ?? 0) + Math.round(leftDelta * (item.playbackRate ?? 1)),
        );
      }
      if (isLeftTrim && item.keyframes) {
        const nextKfs = shiftKeyframesForLeftTrim(item.keyframes, leftDelta);
        if (nextKfs) item.keyframes = nextKfs;
        else delete item.keyframes;
      }
      if (typeof args.fadeInSeconds === 'number') {
        item.fadeInFrames = Math.max(0, Math.round(args.fadeInSeconds * timeline.fps));
      }
      if (typeof args.fadeOutSeconds === 'number') {
        item.fadeOutFrames = Math.max(0, Math.round(args.fadeOutSeconds * timeline.fps));
      }
      if (typeof args.audioFadeInSeconds === 'number') {
        item.audioFadeInFrames = Math.max(0, Math.round(args.audioFadeInSeconds * timeline.fps));
      }
      if (typeof args.audioFadeOutSeconds === 'number') {
        item.audioFadeOutFrames = Math.max(0, Math.round(args.audioFadeOutSeconds * timeline.fps));
      }
      const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
      if (
        !isLeftTrim &&
        timeline.interaction?.linkage === true &&
        oldTrack === mainTrackId &&
        item.track === mainTrackId &&
        item.startFrame !== oldStart
      ) {
        this.shiftLinkedFollowers(timeline, item.id, item.startFrame - oldStart);
      }
      if (isLeftTrim && args.ripple === true) {
        item.startFrame = oldStart;
        this.applyTrackRippleWithLinkage(timeline, item.track, oldEnd, -leftDelta, item.id);
      } else {
        const newEnd = item.startFrame + item.durationInFrames;
        if (args.ripple === true && newEnd !== oldEnd) {
          this.applyTrackRippleWithLinkage(timeline, item.track, oldEnd, newEnd - oldEnd, item.id);
        }
      }
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, item };
    }

    if (name === 'duplicate_item') {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      this.assertTrackUnlocked(timeline, item.track);
      const copy: TimelineItem = {
        ...structuredClone(item),
        id: `item-${randomUUID().slice(0, 8)}`,
        startFrame: trackAppendFrame(timeline, item.track),
      };
      timeline.items[copy.id] = copy;
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, item: copy };
    }

    if (name === 'remove_item') {
      const rawIds = Array.isArray(args.itemIds) && args.itemIds.length > 0
        ? args.itemIds.map(String)
        : [typeof args.itemId === 'string' ? args.itemId : ''];
      const targets = rawIds
        .map((id) => resolveItemByIdOrPrefix(timeline, id || undefined))
        .filter((item, idx, arr) => arr.findIndex((x) => x.id === item.id) === idx);
      for (const t of targets) {
        this.assertTrackUnlocked(timeline, t.track);
      }
      const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
      const linkageOn = timeline.interaction?.linkage === true;
      const sortedForRipple = [...targets].sort((a, b) => b.startFrame - a.startFrame);
      for (const target of sortedForRipple) {
        const len = target.durationInFrames;
        const start = target.startFrame;
        const track = target.track;
        delete timeline.items[target.id];
        for (const [tid, tr] of Object.entries(timeline.transitions)) {
          if (tr.incomingItemId === target.id || tr.outgoingItemId === target.id) {
            delete timeline.transitions[tid];
          }
        }
        if (args.ripple === true) {
          if (linkageOn && track === mainTrackId) {
            this.deleteLinkedFollowers(timeline, target.id);
          }
          this.applyTrackRippleWithLinkage(timeline, track, start + len, -len);
        }
      }
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return {
        ok: true,
        removedId: targets[0]?.id,
        removedIds: targets.map((t) => t.id),
      };
    }

    if (name === 'split_item') {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      this.assertTrackUnlocked(timeline, item.track);
      const atFrame = Math.round(Number(args.atFrame));
      if (!Number.isFinite(atFrame) || atFrame <= item.startFrame || atFrame >= item.startFrame + item.durationInFrames) {
        throw new Error(`切分帧 ${atFrame} 必须严格位于片段 [${item.startFrame}, ${item.startFrame + item.durationInFrames}) 内部。`);
      }
      const leftDur = atFrame - item.startFrame;
      const rightDur = item.durationInFrames - leftDur;
      const rate = item.playbackRate ?? 1;
      const [leftKf, rightKf] = item.keyframes
        ? splitItemKeyframes(item.keyframes, leftDur)
        : [undefined, undefined];
      const leftAnim = splitPictureAnimationProps(item, 0);
      const rightAnim = splitPictureAnimationProps(item, leftDur);

      const rightId = `item-${randomUUID().slice(0, 8)}`;
      const rightItem: TimelineItem = {
        ...structuredClone(item),
        id: rightId,
        startFrame: atFrame,
        durationInFrames: rightDur,
        ...(typeof item.srcInFrame === 'number'
          ? { srcInFrame: item.srcInFrame + Math.round(leftDur * rate) }
          : { srcInFrame: Math.round(leftDur * rate) }),
        ...(rightKf ? { keyframes: rightKf } : { keyframes: undefined }),
        ...(rightAnim ? { props: rightAnim } : {}),
      };
      item.durationInFrames = leftDur;
      if (leftKf) item.keyframes = leftKf;
      else delete item.keyframes;
      if (leftAnim) item.props = leftAnim;

      timeline.items[rightId] = rightItem;
      for (const [trId, tr] of Object.entries(timeline.transitions)) {
        if (tr.outgoingItemId === item.id) {
          const incoming = timeline.items[tr.incomingItemId];
          if (
            incoming &&
            incoming.track === rightItem.track &&
            Math.abs(rightItem.startFrame + rightItem.durationInFrames - incoming.startFrame) <= 2
          ) {
            tr.outgoingItemId = rightId;
            tr.durationInFrames = Math.max(
              1,
              Math.min(tr.durationInFrames, rightItem.durationInFrames, incoming.durationInFrames),
            );
          } else {
            delete timeline.transitions[trId];
          }
        }
      }
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, leftItem: item, rightItem };
    }

    if (name === 'edit_timeline_ops') {
      return this.handleEditTimelineOps(doc, timeline, args);
    }

    if (name === 'clear_timeline') {
      for (const item of Object.values(timeline.items)) {
        this.assertTrackUnlocked(timeline, item.track);
      }
      for (const tr of Object.values(timeline.transitions)) {
        this.assertTrackUnlocked(timeline, tr.trackId);
      }
      timeline.items = {};
      timeline.transitions = {};
      timeline.markers = [];
      for (const tid of timeline.trackOrder) {
        timeline.itemOrderByTrack[tid] = [];
      }
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, timelineId: timeline.id };
    }

    if (name === 'set_aspect_ratio') {
      const ratio = String(args.ratio ?? '').trim();
      const preset = ASPECT_PRESETS.find((p) => p.label === ratio);
      if (!preset) throw new Error(`不支持的画幅比例 "${ratio}"。`);
      timeline.width = preset.width;
      timeline.height = preset.height;
      if (args.fit === 'contain' || args.fit === 'cover') {
        timeline.fit = args.fit;
      }
      return { ok: true, width: timeline.width, height: timeline.height, fit: timeline.fit ?? 'contain' };
    }

    if (name === 'manage_effects') {
      return this.handleManageEffects(doc, timeline, args);
    }

    if (name === 'edit_captions') {
      const { timeline: updatedTl, result } = applyCaptionsAction(timeline, args);
      doc.timelines[timeline.id] = normalizeTimelineDoc(updatedTl);
      return result;
    }

    if (name === 'add_motion_graphic') {
      return this.handleAddMotionGraphic(timeline, args);
    }

    if (name === 'add_audio') {
      return this.handleAddAudio(doc, timeline, args);
    }

    if (name === 'manage_markers') {
      return this.handleManageMarkers(timeline, args);
    }

    if (name === 'update_watermark') {
      timeline.watermark = normalizeWatermarkPatch(timeline.watermark, args);
      return { ok: true, watermark: timeline.watermark };
    }

    if (name === 'submit_shader') {
      const shaderDef = buildAndValidateCustomShader({
        type: args.type === 'transition' ? 'transition' : 'effect',
        prompt: typeof args.prompt === 'string' ? args.prompt : typeof args.description === 'string' ? args.description : undefined,
        name: typeof args.name === 'string' ? args.name : undefined,
        frag: typeof args.frag === 'string' ? args.frag : undefined,
        properties: Array.isArray(args.properties) ? (args.properties as Array<{ key: string; label?: string; default?: number; min?: number; max?: number; step?: number }>) : undefined,
      });
      if (!doc.customShaders) doc.customShaders = {};
      doc.customShaders[shaderDef.id] = shaderDef;
      return {
        ok: true,
        id: shaderDef.id,
        assetId: shaderDef.id,
        type: args.type === 'transition' ? 'transition' : 'effect',
        shader: shaderDef,
      };
    }

    if (name === 'sync_multicam') {
      return this.handleSyncMulticam(doc, timeline, args, args.applyOffsets !== false);
    }

    if (name === 'apply_script_rough_cut') {
      const apply = args.previewOnly !== true && args.validateOnly !== true;
      return this.handleApplyScriptRoughCut(doc, timeline, args, apply);
    }

    throw new Error(`未知或未实现的工具 "${name}"。`);
  }

  // ── Specialized Mutation Handlers ───────────────────────────────────────────

  private collectReferencedAssetIds(doc: ProjectDoc): Set<string> {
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

  private getMediaAssetSizeBytes(asset: MediaAsset): number {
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

  private handleManageMediaPool(doc: ProjectDoc, args: Record<string, unknown>): Record<string, unknown> {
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
        const referencedIds = this.collectReferencedAssetIds(doc);
        const allAssets = Object.values(doc.media);
        const unused = allAssets.filter((a) => !referencedIds.has(a.id));
        const assets = unused.map((a) => ({
          id: a.id,
          name: a.name,
          kind: a.kind,
          src: a.src,
          sizeBytes: this.getMediaAssetSizeBytes(a),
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
        const referencedIds = this.collectReferencedAssetIds(doc);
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
          freedBytes += this.getMediaAssetSizeBytes(asset);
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
        const referencedIds = this.collectReferencedAssetIds(doc);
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

  private async handleReplaceAsset(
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
        cacheRoot: this.cacheDir,
        dataDir: this.dataDir,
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
      this.assertTrackUnlocked(tl, item.track);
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

  private async handleManageVersions(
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

  private async handleManageTimelines(doc: ProjectDoc, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const action = String(args.action ?? '').trim();

    switch (action) {
      case 'list': {
        const list = Object.values(doc.timelines)
          .sort((a, b) => a.order - b.order)
          .map((t) => ({
            id: t.id,
            name: t.name,
            active: t.id === doc.activeTimelineId,
            fps: t.fps,
            width: t.width,
            height: t.height,
            totalFrames: timelineDurationFrames(t),
            itemCount: Object.keys(t.items).length,
            hidden: t.hidden === true,
          }));
        return { ok: true, activeTimelineId: doc.activeTimelineId, timelines: list };
      }
      case 'create': {
        const specs = Array.isArray(args.timelines) && args.timelines.length
          ? args.timelines
          : [{ name: args.name, ratio: args.ratio, width: args.width, height: args.height, fps: args.fps }];
        const created: TimelineDoc[] = [];
        for (const s of specs) {
          if (!isRecord(s)) continue;
          const preset = typeof s.ratio === 'string' ? ASPECT_PRESETS.find((p) => p.label === s.ratio) : undefined;
          const id = `tl-${randomUUID().slice(0, 6)}`;
          const order = Object.keys(doc.timelines).length;
          const tl = createDefaultTimelineDoc({
            id,
            name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : `时间轴 ${order + 1}`,
            order,
            fps: typeof s.fps === 'number' ? s.fps : doc.timelines[doc.activeTimelineId]?.fps ?? 30,
            width: preset?.width ?? (typeof s.width === 'number' ? s.width : 1920),
            height: preset?.height ?? (typeof s.height === 'number' ? s.height : 1080),
          });
          doc.timelines[id] = tl;
          created.push(tl);
        }
        if (args.activate !== false && created.length) {
          doc.activeTimelineId = created[created.length - 1]!.id;
        }
        return { ok: true, activeTimelineId: doc.activeTimelineId, created };
      }
      case 'duplicate': {
        const src = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
        const newId = `tl-${randomUUID().slice(0, 6)}`;
        const copy: TimelineDoc = {
          ...structuredClone(src),
          id: newId,
          name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : `${src.name} (副本)`,
          order: Object.keys(doc.timelines).length,
        };
        doc.timelines[newId] = copy;
        if (args.activate !== false) doc.activeTimelineId = newId;
        return { ok: true, timeline: copy, activeTimelineId: doc.activeTimelineId };
      }
      case 'switch': {
        const target = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
        doc.activeTimelineId = target.id;
        return { ok: true, activeTimelineId: target.id };
      }
      case 'update': {
        const target = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
        if (typeof args.name === 'string' && args.name.trim()) target.name = args.name.trim();
        if (typeof args.ratio === 'string') {
          const preset = ASPECT_PRESETS.find((p) => p.label === args.ratio);
          if (!preset) throw new Error(`未知画幅比例 "${args.ratio}"。`);
          target.width = preset.width;
          target.height = preset.height;
        } else {
          if (typeof args.width === 'number') target.width = Math.max(64, Math.round(args.width));
          if (typeof args.height === 'number') target.height = Math.max(64, Math.round(args.height));
        }
        if (args.fit === 'contain' || args.fit === 'cover') target.fit = args.fit;
        if (typeof args.hidden === 'boolean') {
          if (args.hidden && Object.values(doc.timelines).filter((t) => !t.hidden).length <= 1 && !target.hidden) {
            throw new Error('不能隐藏最后一个可见时间轴。');
          }
          target.hidden = args.hidden;
        }
        return { ok: true, timeline: target };
      }
      case 'delete': {
        const ids = Array.isArray(args.timelineIds)
          ? args.timelineIds.map(String)
          : [String(args.timelineId ?? '')];
        const deleted: string[] = [];
        for (const ref of ids) {
          if (!ref) continue;
          const target = resolveTimelineByIdOrPrefix(doc, ref);
          if (Object.keys(doc.timelines).length <= 1) {
            throw new Error('不能删除工程中唯一的时间轴。');
          }
          for (const [otherId, otherTl] of Object.entries(doc.timelines)) {
            if (otherId === target.id) continue;
            const referenced = Object.values(otherTl.items).some(
              (it) => it.kind === 'sequence' && it.timelineId === target.id,
            );
            if (referenced) {
              throw new Error('该子草稿正被其他时间轴引用，请先删除对应复合片段');
            }
          }
          delete doc.timelines[target.id];
          deleted.push(target.id);
          if (doc.activeTimelineId === target.id) {
            doc.activeTimelineId = Object.keys(doc.timelines)[0]!;
          }
        }
        return { ok: true, deleted, activeTimelineId: doc.activeTimelineId };
      }
      case 'insert': {
        const active = resolveTimelineByIdOrPrefix(doc);
        const child = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
        if (detectTimelineCycle(doc, active.id, child.id)) {
          throw new Error(`循环嵌套错误：不能将 "${child.id}" 插入 "${active.id}"。`);
        }
        const trackId = resolveTrackId(active, typeof args.track === 'string' ? args.track : undefined, 'video');
        this.assertTrackUnlocked(active, trackId);
        const childDur = timelineDurationFrames(child);
        const srcIn = Math.max(0, Math.round(Number(args.sourceStartFrame ?? 0)));
        const srcDur = Math.max(1, Math.round(Number(args.sourceDurationInFrames ?? Math.max(1, childDur - srcIn))));
        const rate = typeof args.playbackRate === 'number' ? Math.max(0.1, Math.min(8, args.playbackRate)) : 1;
        const dur = Math.max(1, Math.round(srcDur / rate));
        const startFrame =
          typeof args.startFrame === 'number' ? Math.max(0, Math.round(args.startFrame)) : trackAppendFrame(active, trackId);

        const seqItem: TimelineItem = {
          id: `seq-${randomUUID().slice(0, 8)}`,
          track: trackId,
          startFrame,
          durationInFrames: dur,
          name: child.name,
          kind: 'sequence',
          timelineId: child.id,
          srcInFrame: srcIn,
          sourceDurationInFrames: srcDur,
          playbackRate: rate,
        };
        active.items[seqItem.id] = seqItem;
        doc.timelines[active.id] = normalizeTimelineDoc(active);
        return { ok: true, item: seqItem };
      }
      case 'pack_compound': {
        const active = resolveTimelineByIdOrPrefix(doc);
        const rawIds = Array.isArray(args.itemIds) ? args.itemIds.map(String) : [];
        if (!rawIds.length) throw new Error('pack_compound 需要提供至少一个 itemId。');
        const targets = rawIds.map((id) => resolveItemByIdOrPrefix(active, id));
        const hostTrack = targets[0]!.track;
        for (const t of targets) {
          this.assertTrackUnlocked(active, t.track);
        }
        this.assertTrackUnlocked(active, hostTrack);
        const packedIds = new Set(targets.map((t) => t.id));
        const minStart = Math.min(...targets.map((t) => t.startFrame));
        const maxEnd = Math.max(...targets.map((t) => t.startFrame + t.durationInFrames));
        const childId = `tl-cmp-${randomUUID().slice(0, 6)}`;
        const child = createDefaultTimelineDoc({
          id: childId,
          name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : '复合片段',
          order: Object.keys(doc.timelines).length,
          fps: active.fps,
          width: active.width,
          height: active.height,
        });
        child.trackOrder = [...active.trackOrder];
        child.tracks = structuredClone(active.tracks);
        for (const t of targets) {
          const cloned = structuredClone(t);
          cloned.startFrame = Math.max(0, t.startFrame - minStart);
          child.items[cloned.id] = cloned;
          delete active.items[t.id];
        }
        for (const [trId, tr] of Object.entries(active.transitions)) {
          const hasOut = packedIds.has(tr.outgoingItemId);
          const hasIn = packedIds.has(tr.incomingItemId);
          if (hasOut && hasIn) {
            child.transitions[trId] = structuredClone(tr);
            delete active.transitions[trId];
          } else if (hasOut || hasIn) {
            delete active.transitions[trId];
          }
        }
        doc.timelines[childId] = normalizeTimelineDoc(child);

        const seqItem: TimelineItem = {
          id: `seq-${randomUUID().slice(0, 8)}`,
          track: hostTrack,
          startFrame: minStart,
          durationInFrames: Math.max(1, maxEnd - minStart),
          name: child.name,
          kind: 'sequence',
          timelineId: childId,
          srcInFrame: 0,
          sourceDurationInFrames: Math.max(1, maxEnd - minStart),
          playbackRate: 1,
        };
        active.items[seqItem.id] = seqItem;
        doc.timelines[active.id] = normalizeTimelineDoc(active);
        return { ok: true, compoundTimelineId: childId, sequenceItem: seqItem };
      }
      case 'unpack_compound': {
        const active = resolveTimelineByIdOrPrefix(doc);
        const seqItem = resolveItemByIdOrPrefix(active, typeof args.itemId === 'string' ? args.itemId : undefined);
        if (seqItem.kind !== 'sequence' || !seqItem.timelineId) {
          throw new Error(`片段 "${seqItem.id}" 不是复合序列片段。`);
        }
        const child = doc.timelines[seqItem.timelineId];
        if (!child) throw new Error(`复合片段引用的时间轴 "${seqItem.timelineId}" 不存在。`);
        this.assertTrackUnlocked(active, seqItem.track);
        const srcIn = seqItem.srcInFrame ?? 0;
        const rate = seqItem.playbackRate ?? 1;
        const windowEnd = srcIn + (seqItem.sourceDurationInFrames ?? Math.round(seqItem.durationInFrames * rate));
        const plannedUnpacked: TimelineItem[] = [];

        for (const childItem of Object.values(child.items)) {
          const itemEnd = childItem.startFrame + childItem.durationInFrames;
          if (itemEnd <= srcIn || childItem.startFrame >= windowEnd) continue;

          const clippedStart = Math.max(srcIn, childItem.startFrame);
          const clippedEnd = Math.min(windowEnd, itemEnd);
          const newId = `item-${randomUUID().slice(0, 8)}`;
          let dstTrack =
            active.tracks[childItem.track] &&
            isTrackKindCompatibleWithItemKind(trackKindOf(active, childItem.track), childItem.kind)
              ? childItem.track
              : active.trackOrder.find((tid) =>
                  isTrackKindCompatibleWithItemKind(trackKindOf(active, tid), childItem.kind),
                );
          if (!dstTrack) {
            const neededKind: TrackKind =
              childItem.kind === 'audio' ? 'audio' : childItem.kind === 'captions' ? 'caption' : 'video';
            const prefix = neededKind === 'audio' ? 'A' : neededKind === 'caption' ? 'C' : 'V';
            let idx = 1;
            while (active.tracks[`${prefix}${idx}`]) idx += 1;
            dstTrack = `${prefix}${idx}`;
            active.tracks[dstTrack] = { kind: neededKind, name: dstTrack };
            active.trackOrder.push(dstTrack);
          }
          this.assertTrackUnlocked(active, dstTrack);
          plannedUnpacked.push({
            ...structuredClone(childItem),
            id: newId,
            track: dstTrack,
            startFrame: seqItem.startFrame + Math.round((clippedStart - srcIn) / rate),
            durationInFrames: Math.max(1, Math.round((clippedEnd - clippedStart) / rate)),
          });
        }
        const unpackedIds: string[] = [];
        for (const unpacked of plannedUnpacked) {
          active.items[unpacked.id] = unpacked;
          unpackedIds.push(unpacked.id);
        }
        delete active.items[seqItem.id];
        doc.timelines[active.id] = normalizeTimelineDoc(active);
        return { ok: true, removedSequenceId: seqItem.id, unpackedItemIds: unpackedIds };
      }
      case 'import_from_project': {
        const shouldInsertIntoActive = args.insertIntoActive !== false;
        const activeForInsert = shouldInsertIntoActive ? resolveTimelineByIdOrPrefix(doc) : null;
        const insertTrackId = activeForInsert
          ? resolveTrackId(activeForInsert, typeof args.track === 'string' ? args.track : undefined, 'video')
          : null;
        if (activeForInsert && insertTrackId) {
          this.assertTrackUnlocked(activeForInsert, insertTrackId);
        }
        const srcProjId = await this.resolveProjectIdByRef(typeof args.sourceProjectId === 'string' ? args.sourceProjectId : undefined);
        const srcDoc = await readProject(srcProjId, this.dataDir);
        const srcTl = resolveTimelineByIdOrPrefix(
          srcDoc,
          typeof args.sourceTimelineId === 'string' ? args.sourceTimelineId : undefined,
        );

        // 1. Recursively collect nested sequence timelines with cycle detection (children-first post-order)
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const stackTrace: string[] = [];
        const closureTimelines: TimelineDoc[] = [];

        const collectClosure = (tlId: string): void => {
          if (visiting.has(tlId)) {
            const cyclePath = [...stackTrace, tlId].join(' -> ');
            throw new Error(`循环嵌套错误：源工程时间轴存在循环引用 (${cyclePath})。`);
          }
          if (visited.has(tlId)) return;
          const tl = srcDoc.timelines[tlId];
          if (!tl) return;
          visiting.add(tlId);
          stackTrace.push(tlId);
          for (const item of Object.values(tl.items)) {
            if (item.kind === 'sequence' && item.timelineId) {
              collectClosure(item.timelineId);
            }
          }
          stackTrace.pop();
          visiting.delete(tlId);
          visited.add(tlId);
          closureTimelines.push(tl);
        };
        collectClosure(srcTl.id);

        // 2. Collect referenced media assets (and custom shaders) across the entire closure
        const referencedAssetIds = new Set<string>();
        const srcPathToAssetId = new Map<string, string>();
        const normalizePathKey = (p: string): string => {
          const resolved = path.resolve(p);
          return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        };
        for (const [aid, a] of Object.entries(srcDoc.media)) {
          if (a.src) srcPathToAssetId.set(normalizePathKey(a.src), aid);
          if (a.originalFilePath) srcPathToAssetId.set(normalizePathKey(a.originalFilePath), aid);
        }
        const trackFontRefs = (caps?: TimelineDoc['captions']): void => {
          if (!caps) return;
          if (caps.styleOverride?.fontAssetId) referencedAssetIds.add(caps.styleOverride.fontAssetId);
          if (caps.cueFonts) {
            for (const cf of Object.values(caps.cueFonts)) {
              if (cf?.fontAssetId) referencedAssetIds.add(cf.fontAssetId);
            }
          }
          if (Array.isArray(caps.sourceEntries)) {
            for (const se of caps.sourceEntries) {
              if (se?.style?.fontAssetId) referencedAssetIds.add(se.style.fontAssetId);
            }
          }
        };

        for (const tl of closureTimelines) {
          trackFontRefs(tl.captions);
          for (const cfg of Object.values(tl.tracks)) {
            trackFontRefs(cfg?.captions);
          }
          for (const item of Object.values(tl.items)) {
            if (item.sourceAssetId && srcDoc.media[item.sourceAssetId]) {
              referencedAssetIds.add(item.sourceAssetId);
            } else if (item.src) {
              const matchedAid = srcPathToAssetId.get(normalizePathKey(item.src));
              if (matchedAid) referencedAssetIds.add(matchedAid);
            }
            if (item.mask?.maskAssetId && srcDoc.media[item.mask.maskAssetId]) {
              referencedAssetIds.add(item.mask.maskAssetId);
            }
            if (Array.isArray(item.effects) && srcDoc.customShaders) {
              for (const fx of item.effects) {
                if (fx.assetId && srcDoc.customShaders[fx.assetId]) {
                  doc.customShaders = doc.customShaders ?? {};
                  if (!doc.customShaders[fx.assetId]) {
                    doc.customShaders[fx.assetId] = structuredClone(srcDoc.customShaders[fx.assetId]!);
                  }
                }
              }
            }
          }
        }

        // 3. Deduplicate media assets by sourceContentHash (falling back cleanly to byteSize+path)
        const getByteSize = (asset: MediaAsset): number | undefined => {
          if (typeof asset.sourceSize === 'number' && Number.isFinite(asset.sourceSize) && asset.sourceSize >= 0) {
            return asset.sourceSize;
          }
          for (const candidate of [asset.originalFilePath, asset.src]) {
            if (candidate && existsSync(candidate)) {
              try {
                const st = statSync(candidate);
                if (st.isFile()) return st.size;
              } catch {
                // ignore
              }
            }
          }
          return undefined;
        };

        const hashToDst = new Map<string, string>();
        const sizePathToDst = new Map<string, string>();
        const pathOnlyToDst = new Map<string, string>();

        const registerDstAsset = (asset: MediaAsset): void => {
          const hash = asset.sourceContentHash?.trim();
          if (hash && !hashToDst.has(hash)) {
            hashToDst.set(hash, asset.id);
          }
          const byteSize = getByteSize(asset);
          for (const p of [asset.originalFilePath, asset.src]) {
            if (!p) continue;
            const norm = normalizePathKey(p);
            if (byteSize !== undefined) {
              const key = `${byteSize}|${norm}`;
              if (!sizePathToDst.has(key)) sizePathToDst.set(key, asset.id);
            }
            if (!pathOnlyToDst.has(norm)) pathOnlyToDst.set(norm, asset.id);
          }
        };

        for (const a of Object.values(doc.media)) {
          registerDstAsset(a);
        }

        const assetIdMap = new Map<string, string>();
        let deduplicatedAssetCount = 0;
        let importedAssetCount = 0;

        for (const oldId of referencedAssetIds) {
          const asset = srcDoc.media[oldId];
          if (!asset) continue;
          const hash = asset.sourceContentHash?.trim();
          let existingId = hash ? hashToDst.get(hash) : undefined;

          if (!existingId && !hash) {
            const byteSize = getByteSize(asset);
            for (const p of [asset.originalFilePath, asset.src]) {
              if (!p) continue;
              const norm = normalizePathKey(p);
              if (byteSize !== undefined) {
                existingId = sizePathToDst.get(`${byteSize}|${norm}`);
                if (existingId) break;
              } else {
                existingId = pathOnlyToDst.get(norm);
                if (existingId) break;
              }
            }
          } else if (!existingId && hash) {
            // Also check if an existing dst asset lacks a hash but has identical byteSize+path
            const byteSize = getByteSize(asset);
            if (byteSize !== undefined) {
              for (const p of [asset.originalFilePath, asset.src]) {
                if (!p) continue;
                const candId = sizePathToDst.get(`${byteSize}|${normalizePathKey(p)}`);
                const candAsset = candId ? doc.media[candId] : undefined;
                if (candAsset && !candAsset.sourceContentHash?.trim()) {
                  existingId = candId;
                  break;
                }
              }
            }
          }

          if (existingId && doc.media[existingId]) {
            assetIdMap.set(oldId, existingId);
            deduplicatedAssetCount += 1;
            continue;
          }

          let newAssetId = `asset-${randomUUID().slice(0, 8)}`;
          while (doc.media[newAssetId]) {
            newAssetId = `asset-${randomUUID().slice(0, 8)}`;
          }
          const srcMediaDir = getProjectMediaDir(srcDoc.id, this.dataDir);
          let finalSrc = asset.src;
          const normSrcMediaDir = normalizePathKey(srcMediaDir);
          const normAssetSrc = normalizePathKey(asset.src);
          if (
            (normAssetSrc === normSrcMediaDir || normAssetSrc.startsWith(normSrcMediaDir + path.sep)) &&
            existsSync(asset.src)
          ) {
            const dstMediaDir = getProjectMediaDir(doc.id, this.dataDir);
            await mkdir(dstMediaDir, { recursive: true });
            const dstPath = path.join(dstMediaDir, `${newAssetId}-${path.basename(asset.src)}`);
            await atomicWriteFile(dstPath, await readFile(asset.src));
            finalSrc = dstPath;
          }
          const clonedAsset: MediaAsset = {
            ...structuredClone(asset),
            id: newAssetId,
            src: finalSrc,
          };
          if (clonedAsset.folderId && !doc.mediaFolders[clonedAsset.folderId]) {
            delete clonedAsset.folderId;
          }
          doc.media[newAssetId] = clonedAsset;
          registerDstAsset(clonedAsset);
          assetIdMap.set(oldId, newAssetId);
          importedAssetCount += 1;
        }

        // 4. Pre-allocate unique timelineIdMap for every timeline in the closure
        const timelineIdMap = new Map<string, string>();
        const allocatedTlIds = new Set<string>(Object.keys(doc.timelines));
        for (const tl of closureTimelines) {
          let newTlId = `tl-imp-${randomUUID().slice(0, 6)}`;
          while (allocatedTlIds.has(newTlId)) {
            newTlId = `tl-imp-${randomUUID().slice(0, 6)}`;
          }
          allocatedTlIds.add(newTlId);
          timelineIdMap.set(tl.id, newTlId);
        }

        // 5. Deeply remap all graph IDs on every imported timeline (root + nested sub-timelines)
        const remapCaptionsData = (
          caps: TimelineDoc['captions'],
          itemIdMap: Map<string, string>,
        ): TimelineDoc['captions'] => {
          if (!caps) return caps;
          const next = structuredClone(caps);
          if (typeof next.sourceItemId === 'string' && itemIdMap.has(next.sourceItemId)) {
            next.sourceItemId = itemIdMap.get(next.sourceItemId)!;
          }
          if (Array.isArray(next.sources)) {
            next.sources = next.sources.map((s) => itemIdMap.get(s) ?? s);
          }
          if (Array.isArray(next.sourceEntries)) {
            next.sourceEntries = next.sourceEntries.map((entry) => ({
              ...entry,
              itemId: itemIdMap.get(entry.itemId) ?? entry.itemId,
              ...(entry.style?.fontAssetId && assetIdMap.has(entry.style.fontAssetId)
                ? {
                    style: {
                      ...entry.style,
                      fontAssetId: assetIdMap.get(entry.style.fontAssetId)!,
                    },
                  }
                : {}),
            }));
          }
          if (next.styleOverride?.fontAssetId && assetIdMap.has(next.styleOverride.fontAssetId)) {
            next.styleOverride.fontAssetId = assetIdMap.get(next.styleOverride.fontAssetId)!;
          }
          if (next.cueFonts) {
            for (const cf of Object.values(next.cueFonts)) {
              if (cf?.fontAssetId && assetIdMap.has(cf.fontAssetId)) {
                cf.fontAssetId = assetIdMap.get(cf.fontAssetId)!;
              }
            }
          }
          return next;
        };

        const importedTimelineIds: string[] = [];
        let rootTrackIdMapObj: Record<string, string> = {};
        let rootItemIdMapObj: Record<string, string> = {};
        let rootGroupIdMapObj: Record<string, string> = {};

        for (const sourceTl of closureTimelines) {
          const newTlId = timelineIdMap.get(sourceTl.id)!;
          const trackIdMap = new Map<string, string>();
          const itemIdMap = new Map<string, string>();
          const groupIdMap = new Map<string, string>();
          const multicamGroupIdMap = new Map<string, string>();
          const allocatedTrackIds = new Set<string>();
          const allocatedItemIds = new Set<string>();
          const allocatedGroupIds = new Set<string>();

          const allocTrackId = (oldTrackId: string): string => {
            const existing = trackIdMap.get(oldTrackId);
            if (existing) return existing;
            const kind = trackKindOf(sourceTl, oldTrackId);
            const prefix = kind === 'audio' ? 'A' : kind === 'caption' ? 'C' : 'V';
            let cand = `${prefix}_imp_${randomUUID().slice(0, 6)}`;
            while (allocatedTrackIds.has(cand) || cand === oldTrackId) {
              cand = `${prefix}_imp_${randomUUID().slice(0, 6)}`;
            }
            allocatedTrackIds.add(cand);
            trackIdMap.set(oldTrackId, cand);
            return cand;
          };

          const allocItemId = (oldItemId: string, kind: TimelineItemKind): string => {
            const existing = itemIdMap.get(oldItemId);
            if (existing) return existing;
            const prefix = kind === 'sequence' ? 'seq-imp' : 'item-imp';
            let cand = `${prefix}-${randomUUID().slice(0, 8)}`;
            while (allocatedItemIds.has(cand) || cand === oldItemId) {
              cand = `${prefix}-${randomUUID().slice(0, 8)}`;
            }
            allocatedItemIds.add(cand);
            itemIdMap.set(oldItemId, cand);
            return cand;
          };

          const allocGroupId = (oldGroupId: string): string => {
            const existing = groupIdMap.get(oldGroupId);
            if (existing) return existing;
            let cand = `grp-imp-${randomUUID().slice(0, 8)}`;
            while (allocatedGroupIds.has(cand) || cand === oldGroupId) {
              cand = `grp-imp-${randomUUID().slice(0, 8)}`;
            }
            allocatedGroupIds.add(cand);
            groupIdMap.set(oldGroupId, cand);
            return cand;
          };

          for (const tid of sourceTl.trackOrder) allocTrackId(tid);
          for (const tid of Object.keys(sourceTl.tracks)) allocTrackId(tid);
          for (const it of Object.values(sourceTl.items)) {
            allocTrackId(it.track);
            const rawTrackId = (it as unknown as Record<string, unknown>).trackId;
            if (typeof rawTrackId === 'string' && rawTrackId) allocTrackId(rawTrackId);
            allocItemId(it.id, it.kind);
            const rawGroupId = (it as unknown as Record<string, unknown>).groupId;
            if (typeof rawGroupId === 'string' && rawGroupId) allocGroupId(rawGroupId);
            if (it.multicamGroupId && !multicamGroupIdMap.has(it.multicamGroupId)) {
              multicamGroupIdMap.set(it.multicamGroupId, `mc-imp-${randomUUID().slice(0, 8)}`);
            }
          }
          if (Array.isArray(sourceTl.linkGroups)) {
            for (const g of sourceTl.linkGroups) {
              allocGroupId(g.id);
            }
          } else if (isRecord(sourceTl.linkGroups)) {
            for (const gKey of Object.keys(sourceTl.linkGroups)) {
              allocGroupId(gKey);
            }
          }
          if (Array.isArray(sourceTl.multicamGroups)) {
            for (const mg of sourceTl.multicamGroups) {
              if (mg?.id && !multicamGroupIdMap.has(mg.id)) {
                multicamGroupIdMap.set(mg.id, `mc-imp-${randomUUID().slice(0, 8)}`);
              }
            }
          }

          // Remap tracks & track-level audioRouting.duckByTrack + captions
          const newTrackOrder = sourceTl.trackOrder.map((tid) => trackIdMap.get(tid) ?? allocTrackId(tid));
          const newTracks: TimelineDoc['tracks'] = {};
          for (const [oldTid, cfg] of Object.entries(sourceTl.tracks)) {
            const newTid = trackIdMap.get(oldTid) ?? allocTrackId(oldTid);
            const clonedCfg = structuredClone(cfg);
            if (!clonedCfg.kind) {
              clonedCfg.kind = trackKindOf(sourceTl, oldTid);
            }
            if (clonedCfg.audioRouting?.duckByTrack && trackIdMap.has(clonedCfg.audioRouting.duckByTrack)) {
              clonedCfg.audioRouting = {
                ...clonedCfg.audioRouting,
                duckByTrack: trackIdMap.get(clonedCfg.audioRouting.duckByTrack)!,
              };
            }
            if (clonedCfg.captions) {
              clonedCfg.captions = remapCaptionsData(clonedCfg.captions, itemIdMap);
            }
            newTracks[newTid] = clonedCfg;
          }

          // Remap items
          const newItems: Record<string, TimelineItem> = {};
          for (const [oldItemId, rawItem] of Object.entries(sourceTl.items)) {
            const newItemId = itemIdMap.get(oldItemId) ?? allocItemId(oldItemId, rawItem.kind);
            const cloned = structuredClone(rawItem);
            cloned.id = newItemId;
            const rawItemRecord = cloned as unknown as Record<string, unknown>;
            const sourceTrackRef =
              typeof rawItemRecord.trackId === 'string' && rawItemRecord.trackId
                ? rawItemRecord.trackId
                : cloned.track;
            const newTrackId = trackIdMap.get(sourceTrackRef) ?? trackIdMap.get(cloned.track) ?? cloned.track;
            cloned.track = newTrackId;
            if (typeof rawItemRecord.trackId === 'string') {
              rawItemRecord.trackId = newTrackId;
            }
            if (typeof rawItemRecord.groupId === 'string' && groupIdMap.has(rawItemRecord.groupId)) {
              rawItemRecord.groupId = groupIdMap.get(rawItemRecord.groupId)!;
            }
            if (cloned.mainClipId && itemIdMap.has(cloned.mainClipId)) {
              cloned.mainClipId = itemIdMap.get(cloned.mainClipId)!;
            }
            if (cloned.duckByTrack && trackIdMap.has(cloned.duckByTrack)) {
              cloned.duckByTrack = trackIdMap.get(cloned.duckByTrack)!;
            }
            if (cloned.transform?.parentId && itemIdMap.has(cloned.transform.parentId)) {
              cloned.transform = {
                ...cloned.transform,
                parentId: itemIdMap.get(cloned.transform.parentId)!,
              };
            }
            if (cloned.multicamGroupId && multicamGroupIdMap.has(cloned.multicamGroupId)) {
              cloned.multicamGroupId = multicamGroupIdMap.get(cloned.multicamGroupId)!;
            }

            const srcAssetRef =
              (cloned.sourceAssetId && assetIdMap.has(cloned.sourceAssetId) ? cloned.sourceAssetId : undefined) ??
              (cloned.src ? srcPathToAssetId.get(normalizePathKey(cloned.src)) : undefined);
            if (srcAssetRef && assetIdMap.has(srcAssetRef)) {
              const mappedId = assetIdMap.get(srcAssetRef)!;
              if (doc.media[mappedId]) {
                cloned.sourceAssetId = mappedId;
                cloned.src = doc.media[mappedId]!.src;
              }
            }
            if (cloned.mask?.maskAssetId && assetIdMap.has(cloned.mask.maskAssetId)) {
              const mappedMaskAssetId = assetIdMap.get(cloned.mask.maskAssetId)!;
              cloned.mask.maskAssetId = mappedMaskAssetId;
              if (doc.media[mappedMaskAssetId]) {
                cloned.mask.maskSrc = doc.media[mappedMaskAssetId]!.src;
              }
            }
            if (cloned.kind === 'sequence' && cloned.timelineId && timelineIdMap.has(cloned.timelineId)) {
              cloned.timelineId = timelineIdMap.get(cloned.timelineId)!;
            }

            newItems[newItemId] = cloned;
          }

          // Remap transitions (new keys + new id + remapped trackId, outgoingItemId, incomingItemId)
          const newTransitions: TimelineDoc['transitions'] = {};
          const allocatedTrIds = new Set<string>();
          for (const tr of Object.values(sourceTl.transitions)) {
            const newOut = itemIdMap.get(tr.outgoingItemId);
            const newIn = itemIdMap.get(tr.incomingItemId);
            if (!newOut || !newIn || !newItems[newOut] || !newItems[newIn]) continue;
            let newTrId = `tr-imp-${randomUUID().slice(0, 8)}`;
            while (allocatedTrIds.has(newTrId)) {
              newTrId = `tr-imp-${randomUUID().slice(0, 8)}`;
            }
            allocatedTrIds.add(newTrId);
            newTransitions[newTrId] = {
              ...structuredClone(tr),
              id: newTrId,
              trackId: trackIdMap.get(tr.trackId) ?? tr.trackId,
              outgoingItemId: newOut,
              incomingItemId: newIn,
            };
          }

          // Remap linkGroups
          let newLinkGroups: TimelineDoc['linkGroups'];
          if (Array.isArray(sourceTl.linkGroups)) {
            newLinkGroups = sourceTl.linkGroups
              .map((g) => {
                const mappedItems = g.itemIds
                  .map((id) => itemIdMap.get(id))
                  .filter((id): id is string => Boolean(id && newItems[id]));
                if (mappedItems.length === 0) return null;
                const mappedAnchor =
                  (itemIdMap.get(g.anchorItemId) && newItems[itemIdMap.get(g.anchorItemId)!]
                    ? itemIdMap.get(g.anchorItemId)!
                    : mappedItems[0]!);
                return {
                  ...structuredClone(g),
                  id: groupIdMap.get(g.id) ?? allocGroupId(g.id),
                  itemIds: mappedItems,
                  anchorItemId: mappedAnchor,
                };
              })
              .filter((g): g is NonNullable<typeof g> => g !== null);
          }

          // Remap foldGroups
          const newFoldGroups = Array.isArray(sourceTl.foldGroups)
            ? sourceTl.foldGroups.map((fg) => ({
                ...structuredClone(fg),
                id: `fold-imp-${randomUUID().slice(0, 8)}`,
                track: trackIdMap.get(fg.track) ?? fg.track,
                itemIds: fg.itemIds
                  .map((id) => itemIdMap.get(id))
                  .filter((id): id is string => Boolean(id && newItems[id])),
              }))
            : undefined;

          // Remap multicamGroups
          const newMulticamGroups = Array.isArray(sourceTl.multicamGroups)
            ? sourceTl.multicamGroups.map((mg) => ({
                ...structuredClone(mg),
                id: (mg?.id && multicamGroupIdMap.get(mg.id)) || `mc-imp-${randomUUID().slice(0, 8)}`,
                angles: Array.isArray(mg.angles)
                  ? mg.angles.map((ang) => ({
                      ...structuredClone(ang),
                      itemId: itemIdMap.get(ang.itemId) ?? ang.itemId,
                      source: ang.source
                        ? {
                            ...structuredClone(ang.source),
                            id: itemIdMap.get(ang.source.id) ?? ang.source.id,
                            track: trackIdMap.get(ang.source.track) ?? ang.source.track,
                            ...(ang.source.sourceAssetId && assetIdMap.has(ang.source.sourceAssetId)
                              ? {
                                  sourceAssetId: assetIdMap.get(ang.source.sourceAssetId)!,
                                  src: doc.media[assetIdMap.get(ang.source.sourceAssetId)!]?.src ?? ang.source.src,
                                }
                              : {}),
                            ...(ang.source.multicamGroupId && multicamGroupIdMap.has(ang.source.multicamGroupId)
                              ? { multicamGroupId: multicamGroupIdMap.get(ang.source.multicamGroupId)! }
                              : {}),
                          }
                        : ang.source,
                    }))
                  : [],
              }))
            : undefined;

          // Remap markers
          const newMarkers = sourceTl.markers.map((m) => ({
            ...structuredClone(m),
            id: `mk-imp-${randomUUID().slice(0, 8)}`,
            ...(m.scope === 'item' && m.itemId && itemIdMap.has(m.itemId)
              ? { itemId: itemIdMap.get(m.itemId)! }
              : {}),
          }));

          // Remap interaction track references
          const newInteraction = sourceTl.interaction ? structuredClone(sourceTl.interaction) : undefined;
          if (newInteraction) {
            if (newInteraction.mainTrackId && trackIdMap.has(newInteraction.mainTrackId)) {
              newInteraction.mainTrackId = trackIdMap.get(newInteraction.mainTrackId)!;
            }
            if (newInteraction.selectedTrackId && trackIdMap.has(newInteraction.selectedTrackId)) {
              newInteraction.selectedTrackId = trackIdMap.get(newInteraction.selectedTrackId)!;
            }
            if (newInteraction.defaultImportTracks) {
              for (const k of ['video', 'audio', 'caption'] as const) {
                const ref = newInteraction.defaultImportTracks[k];
                if (ref && trackIdMap.has(ref)) {
                  newInteraction.defaultImportTracks[k] = trackIdMap.get(ref)!;
                }
              }
            }
          }

          const remappedTl: TimelineDoc = {
            ...structuredClone(sourceTl),
            id: newTlId,
            name:
              sourceTl.id === srcTl.id && typeof args.name === 'string' && args.name.trim()
                ? args.name.trim()
                : sourceTl.name,
            order: Object.keys(doc.timelines).length,
            trackOrder: newTrackOrder,
            tracks: newTracks,
            items: newItems,
            itemOrderByTrack: {},
            transitions: newTransitions,
            captions: remapCaptionsData(sourceTl.captions, itemIdMap),
            markers: newMarkers,
            ...(newInteraction ? { interaction: newInteraction } : {}),
            ...(newLinkGroups !== undefined ? { linkGroups: newLinkGroups } : {}),
            ...(newFoldGroups !== undefined ? { foldGroups: newFoldGroups } : {}),
            ...(newMulticamGroups !== undefined ? { multicamGroups: newMulticamGroups } : {}),
            selectedId:
              sourceTl.selectedId && itemIdMap.has(sourceTl.selectedId)
                ? itemIdMap.get(sourceTl.selectedId)!
                : null,
            selectedIds: Array.isArray(sourceTl.selectedIds)
              ? sourceTl.selectedIds
                  .map((id) => itemIdMap.get(id))
                  .filter((id): id is string => Boolean(id))
              : [],
          };

          doc.timelines[newTlId] = normalizeTimelineDoc(remappedTl);
          importedTimelineIds.push(newTlId);

          if (sourceTl.id === srcTl.id) {
            rootTrackIdMapObj = Object.fromEntries(trackIdMap);
            rootItemIdMapObj = Object.fromEntries(itemIdMap);
            rootGroupIdMapObj = Object.fromEntries(groupIdMap);
          }
        }

        const rootImportedTlId = timelineIdMap.get(srcTl.id)!;
        const rootImportedTl = doc.timelines[rootImportedTlId]!;

        let insertedItem: TimelineItem | undefined;
        if (activeForInsert && insertTrackId) {
          const dur = timelineDurationFrames(rootImportedTl);
          insertedItem = {
            id: `seq-${randomUUID().slice(0, 8)}`,
            track: insertTrackId,
            startFrame: trackAppendFrame(activeForInsert, insertTrackId),
            durationInFrames: dur,
            name: rootImportedTl.name,
            kind: 'sequence',
            timelineId: rootImportedTlId,
            srcInFrame: 0,
            sourceDurationInFrames: dur,
            playbackRate: 1,
          };
          activeForInsert.items[insertedItem.id] = insertedItem;
          doc.timelines[activeForInsert.id] = normalizeTimelineDoc(activeForInsert);
        }

        return {
          ok: true,
          importedTimelineId: rootImportedTlId,
          importedTimelineIds,
          insertedItem,
          importedAssetCount,
          deduplicatedAssetCount,
          assetIdMap: Object.fromEntries(assetIdMap),
          timelineIdMap: Object.fromEntries(timelineIdMap),
          trackIdMap: rootTrackIdMapObj,
          itemIdMap: rootItemIdMapObj,
          groupIdMap: rootGroupIdMapObj,
        };
      }
      default:
        throw new Error(`未知 manage_timelines action "${action}"。`);
    }
  }

  private handleEditTrack(timeline: TimelineDoc, args: Record<string, unknown>): Record<string, unknown> {
    const rawAction = String(args.action ?? '').trim();
    const action = rawAction === 'add' ? 'create' : rawAction === 'rename' ? 'update' : rawAction;
    let payload: Record<string, unknown> = {};
    if (typeof args.json === 'string') {
      const parsed: unknown = JSON.parse(args.json);
      if (!isRecord(parsed)) {
        throw new Error('edit_track 参数 json 必须是 JSON 对象。');
      }
      payload = parsed;
    } else if (isRecord(args.json)) {
      payload = args.json;
    }

    switch (action) {
      case 'list': {
        return {
          ok: true,
          tracks: timeline.trackOrder.map((id, order) => {
            const kind = trackKindOf(timeline, id);
            return {
              id,
              alias: id,
              order,
              kind,
              type: kind,
              ...timeline.tracks[id],
              itemCount: Object.values(timeline.items).filter((it) => it.track === id).length,
            };
          }),
        };
      }
      case 'create': {
        const kind = (payload.trackType ?? payload.kind ?? args.trackType ?? args.kind ?? 'video') as TrackKind;
        const rawVisualRole = payload.visualRole ?? args.visualRole;
        const visualRole = rawVisualRole === 'text' || rawVisualRole === 'effect' ? rawVisualRole : undefined;
        const rawHeight = payload.heightPx ?? args.heightPx;
        const heightPx =
          typeof rawHeight === 'number' && Number.isFinite(rawHeight) && rawHeight > 0
            ? Math.max(20, Math.min(400, Math.round(rawHeight)))
            : undefined;
        const isMain = (payload.isMain ?? args.isMain) === true && kind === 'video';
        const count = Math.max(1, Math.min(20, Math.round(Number(payload.count ?? args.count ?? 1))));
        const prefix = kind === 'audio' ? 'A' : kind === 'caption' ? 'C' : 'V';
        const created: string[] = [];
        for (let i = 0; i < count; i += 1) {
          let num = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === kind).length + 1;
          while (timeline.tracks[`${prefix}${num}`]) num += 1;
          const id = `${prefix}${num}`;
          timeline.tracks[id] = {
            kind,
            name: String(payload.name ?? args.name ?? id),
            ...(kind === 'video' && visualRole ? { visualRole } : {}),
            ...(heightPx !== undefined ? { heightPx } : {}),
            ...(isMain ? { isMain: true } : {}),
            ...(payload.role === 'anchor' || payload.role === 'follower' ? { role: payload.role } : {}),
          };
          if (isMain) {
            for (const [otherId, cfg] of Object.entries(timeline.tracks)) {
              if (otherId !== id && cfg?.isMain) cfg.isMain = false;
            }
            timeline.interaction = { ...(timeline.interaction ?? {}), mainTrackId: id };
          }
          if (kind === 'video') {
            const firstVideoIdx = timeline.trackOrder.findIndex((tid) => trackKindOf(timeline, tid) === 'video');
            if (firstVideoIdx >= 0) {
              timeline.trackOrder.splice(firstVideoIdx, 0, id);
            } else {
              let lastCapIdx = -1;
              for (let idx = timeline.trackOrder.length - 1; idx >= 0; idx -= 1) {
                if (trackKindOf(timeline, timeline.trackOrder[idx]!) === 'caption') {
                  lastCapIdx = idx;
                  break;
                }
              }
              const firstAudioIdx = timeline.trackOrder.findIndex((tid) => trackKindOf(timeline, tid) === 'audio');
              if (lastCapIdx >= 0) timeline.trackOrder.splice(lastCapIdx + 1, 0, id);
              else if (firstAudioIdx >= 0) timeline.trackOrder.splice(firstAudioIdx, 0, id);
              else timeline.trackOrder.unshift(id);
            }
          } else if (kind === 'caption') {
            timeline.trackOrder.unshift(id);
          } else {
            timeline.trackOrder.push(id);
          }
          timeline.itemOrderByTrack[id] = [];
          created.push(id);
        }
        return { ok: true, created, trackOrder: timeline.trackOrder };
      }
      case 'update': {
        const tid = resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined);
        const mergedPatch: Record<string, unknown> = {
          ...payload,
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.hidden !== undefined ? { hidden: args.hidden } : {}),
          ...(args.muted !== undefined ? { muted: args.muted } : {}),
          ...(args.soloed !== undefined ? { soloed: args.soloed } : {}),
          ...(args.locked !== undefined ? { locked: args.locked } : {}),
          ...(args.visualRole !== undefined ? { visualRole: args.visualRole } : {}),
          ...(args.heightPx !== undefined ? { heightPx: args.heightPx } : {}),
          ...(args.isMain !== undefined ? { isMain: args.isMain } : {}),
          ...(args.role !== undefined ? { role: args.role } : {}),
          ...(args.audioRouting !== undefined ? { audioRouting: args.audioRouting } : {}),
        };
        const cfg = updateTrackConfig(timeline, tid, mergedPatch);
        return { ok: true, trackId: tid, config: cfg };
      }
      case 'delete': {
        const cascade = Boolean(args.cascade ?? payload.cascade);
        const ids = Array.isArray(args.trackIds)
          ? args.trackIds.map(String)
          : [resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined)];
        const deleted: string[] = [];
        for (const rawId of ids) {
          const tid = resolveTrackId(timeline, rawId);
          const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
          if (tid === mainTrackId || timeline.tracks[tid]?.isMain === true) {
            throw new Error('主视频轨（或最后一条视频轨）受保护，无法删除');
          }
          if (
            trackKindOf(timeline, tid) === 'video' &&
            timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'video').length <= 1
          ) {
            throw new Error('主视频轨（或最后一条视频轨）受保护，无法删除');
          }
          if (timeline.tracks[tid]?.locked === true) {
            throw new Error('轨道已锁定，请先解锁再删除');
          }
          const itemsOnTrack = Object.values(timeline.items).filter((it) => it.track === tid);
          const transitionsOnTrack = Object.values(timeline.transitions).filter((tr) => tr.trackId === tid);
          const captionWordsCount =
            trackKindOf(timeline, tid) === 'caption' ? (timeline.tracks[tid]?.captions?.words?.length ?? 0) : 0;
          if ((itemsOnTrack.length > 0 || transitionsOnTrack.length > 0 || captionWordsCount > 0) && !cascade) {
            throw new Error(`轨道 "${tid}" 上仍有片段，不能删除非空轨道。`);
          }
          if (cascade) {
            const removedItemIds = new Set(itemsOnTrack.map((it) => it.id));
            for (const it of itemsOnTrack) {
              delete timeline.items[it.id];
            }
            for (const [trId, tr] of Object.entries(timeline.transitions)) {
              if (
                tr.trackId === tid ||
                removedItemIds.has(tr.incomingItemId) ||
                removedItemIds.has(tr.outgoingItemId)
              ) {
                delete timeline.transitions[trId];
              }
            }
          }
          delete timeline.tracks[tid];
          delete timeline.itemOrderByTrack[tid];
          timeline.trackOrder = timeline.trackOrder.filter((x) => x !== tid);
          if (timeline.interaction?.selectedTrackId === tid) {
            delete timeline.interaction.selectedTrackId;
          }
          if (timeline.interaction?.defaultImportTracks) {
            for (const k of ['video', 'audio', 'caption'] as const) {
              if (timeline.interaction.defaultImportTracks[k] === tid) {
                delete timeline.interaction.defaultImportTracks[k];
              }
            }
          }
          deleted.push(tid);
        }
        return { ok: true, deleted };
      }
      case 'reorder': {
        const rawOrder = (args.trackOrder ?? payload.trackOrder) as unknown;
        if (Array.isArray(rawOrder) && rawOrder.length > 0) {
          const nextOrder = rawOrder.map(String);
          if (
            nextOrder.length !== timeline.trackOrder.length ||
            new Set(nextOrder).size !== timeline.trackOrder.length ||
            nextOrder.some((id) => !timeline.trackOrder.includes(id))
          ) {
            throw new Error('trackOrder 必须包含当前时间轴的全部轨道且不能重复。');
          }
          const sectionRank = (k: TrackKind) => (k === 'caption' ? 0 : k === 'video' ? 1 : 2);
          let maxRank = -1;
          for (const id of nextOrder) {
            const r = sectionRank(trackKindOf(timeline, id));
            if (r < maxRank) {
              throw new Error('轨道排序必须保持字幕区在视频区上方、视频区在音频区上方。');
            }
            maxRank = r;
          }
          timeline.trackOrder = nextOrder;
          return { ok: true, trackOrder: timeline.trackOrder };
        }

        const tid = resolveTrackId(
          timeline,
          typeof (args.trackId ?? payload.trackId) === 'string' ? String(args.trackId ?? payload.trackId) : undefined,
        );
        const kind = trackKindOf(timeline, tid);
        const captions = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'caption');
        const videos = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'video');
        const audios = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'audio');
        const section = kind === 'caption' ? captions : kind === 'audio' ? audios : videos;
        const curIdx = section.indexOf(tid);
        const dir = args.direction ?? payload.direction;
        const rawToIdx = args.toIndex ?? args.targetIndex ?? payload.toIndex ?? payload.targetIndex;

        let targetIdx = curIdx;
        if (dir === 'up') {
          targetIdx = Math.max(0, curIdx - 1);
        } else if (dir === 'down') {
          targetIdx = Math.min(section.length - 1, curIdx + 1);
        } else if (typeof rawToIdx === 'number' && Number.isFinite(rawToIdx)) {
          targetIdx = Math.max(0, Math.min(section.length - 1, Math.round(rawToIdx)));
        } else {
          throw new Error('reorder 需要提供 direction ("up" | "down")、toIndex 或 trackOrder。');
        }

        if (targetIdx !== curIdx) {
          section.splice(curIdx, 1);
          section.splice(targetIdx, 0, tid);
          timeline.trackOrder = [...captions, ...videos, ...audios];
        }
        return { ok: true, trackId: tid, trackOrder: timeline.trackOrder };
      }
      case 'set_default_import': {
        const tid = resolveTrackId(
          timeline,
          typeof (args.trackId ?? payload.trackId) === 'string' ? String(args.trackId ?? payload.trackId) : undefined,
        );
        const tKind = trackKindOf(timeline, tid);
        const defaultFor = String(args.defaultFor ?? payload.defaultFor ?? tKind) as TrackKind;
        if (defaultFor !== 'video' && defaultFor !== 'audio' && defaultFor !== 'caption') {
          throw new Error('defaultFor 必须是 video、audio 或 caption。');
        }
        if (tKind !== defaultFor) {
          throw new Error(`轨道 "${tid}" 类型 (${tKind}) 与默认导入类别 (${defaultFor}) 不匹配。`);
        }
        timeline.interaction = {
          ...(timeline.interaction ?? {}),
          defaultImportTracks: {
            ...(timeline.interaction?.defaultImportTracks ?? {}),
            [defaultFor]: tid,
          },
        };
        return { ok: true, defaultImportTracks: timeline.interaction.defaultImportTracks };
      }
      case 'select': {
        const rawTid = args.trackId ?? payload.trackId;
        if (rawTid === null || rawTid === '') {
          if (timeline.interaction) delete timeline.interaction.selectedTrackId;
          return { ok: true, selectedTrackId: null };
        }
        const tid = resolveTrackId(timeline, typeof rawTid === 'string' ? rawTid : undefined);
        timeline.interaction = {
          ...(timeline.interaction ?? {}),
          selectedTrackId: tid,
        };
        return { ok: true, selectedTrackId: tid };
      }
      case 'tighten': {
        const tid = resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined);
        this.assertTrackUnlocked(timeline, tid);
        const list = Object.values(timeline.items)
          .filter((it) => it.track === tid)
          .sort((a, b) => a.startFrame - b.startFrame);
        let cursor = 0;
        for (const it of list) {
          it.startFrame = cursor;
          cursor += it.durationInFrames;
        }
        this.syncTimelineInPlace(timeline);
        return { ok: true, trackId: tid, itemCount: list.length, totalFrames: cursor };
      }
      case 'reorder_items': {
        const tid = resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined);
        this.assertTrackUnlocked(timeline, tid);
        const rawOrder = (payload.itemIds ?? payload.orderedIds) as unknown;
        if (!Array.isArray(rawOrder) || !rawOrder.length) {
          throw new Error('reorder_items 需要 json.itemIds 数组。');
        }
        const items: TimelineItem[] = [];
        const seenIds = new Set<string>();
        for (const rawId of rawOrder) {
          const it = resolveItemByIdOrPrefix(timeline, String(rawId));
          if (seenIds.has(it.id)) continue;
          seenIds.add(it.id);
          this.assertTrackUnlocked(timeline, it.track);
          this.assertTrackKindCompatible(timeline, tid, it.kind);
          items.push(it);
        }
        let cursor = Math.min(...items.map((it) => it.startFrame));
        for (const it of items) {
          it.track = tid;
          it.startFrame = cursor;
          cursor += it.durationInFrames;
        }
        this.syncTimelineInPlace(timeline);
        return { ok: true, trackId: tid, orderedIds: items.map((i) => i.id) };
      }
      default:
        throw new Error(`未知 edit_track action "${rawAction}"。`);
    }
  }

  private handleEditTimelineOps(
    doc: ProjectDoc,
    timeline: TimelineDoc,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    const action = String(args.action ?? '').trim();
    const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';

    switch (action) {
      case 'group': {
        const rawIds = Array.isArray(args.itemIds) ? args.itemIds.map(String) : [];
        const targets = rawIds.map((id) => resolveItemByIdOrPrefix(timeline, id));
        const uniqueIds = [...new Set(targets.map((t) => t.id))];
        if (uniqueIds.length < 2) {
          throw new Error('成组至少需要 2 个片段。');
        }
        for (const t of targets) {
          this.assertTrackUnlocked(timeline, t.track);
        }
        const groupId = `grp-${randomUUID().slice(0, 8)}`;
        const group = {
          id: groupId,
          itemIds: uniqueIds,
          anchorItemId: uniqueIds[0]!,
          mode: 'group' as const,
        };
        timeline.linkGroups = [...(timeline.linkGroups ?? []), group];
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, group };
      }
      case 'ungroup': {
        const rawIds = Array.isArray(args.itemIds) && args.itemIds.length > 0
          ? args.itemIds.map(String)
          : typeof args.itemId === 'string'
            ? [args.itemId]
            : [];
        if (rawIds.length === 0) throw new Error('ungroup 需要提供 itemIds 或 itemId。');
        const resolved = rawIds.map((id) => resolveItemByIdOrPrefix(timeline, id));
        for (const t of resolved) {
          this.assertTrackUnlocked(timeline, t.track);
        }
        const dropSet = new Set(resolved.map((t) => t.id));
        const before = timeline.linkGroups?.length ?? 0;
        timeline.linkGroups = (timeline.linkGroups ?? []).filter(
          (g) => !(g.mode === 'group' && g.itemIds.some((id) => dropSet.has(id))),
        );
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, removedGroups: before - (timeline.linkGroups?.length ?? 0) };
      }
      case 'set_interaction': {
        const next = { ...(timeline.interaction ?? {}) };
        if (typeof args.magnet === 'boolean') next.magnet = args.magnet;
        if (typeof args.mainTrackMagnet === 'boolean') {
          next.mainTrackMagnet = args.mainTrackMagnet;
          if (typeof args.magnet !== 'boolean') next.magnet = args.mainTrackMagnet;
        } else if (typeof args.magnet === 'boolean' && next.mainTrackMagnet === undefined) {
          next.mainTrackMagnet = args.magnet;
        }
        if (typeof args.linkage === 'boolean') next.linkage = args.linkage;
        if (typeof args.snapping === 'boolean') next.snapping = args.snapping;
        if (typeof args.previewAxis === 'boolean') next.previewAxis = args.previewAxis;
        if (args.dragCollisionMode !== undefined) {
          if (
            args.dragCollisionMode === 'forbid' ||
            args.dragCollisionMode === 'overwrite' ||
            args.dragCollisionMode === 'ripple'
          ) {
            next.dragCollisionMode = args.dragCollisionMode;
          } else {
            throw new Error(
              `无效的 dragCollisionMode "${String(args.dragCollisionMode)}"（可选: forbid, overwrite, ripple）。`,
            );
          }
        }
        if (typeof args.mainTrackId === 'string') {
          next.mainTrackId = resolveTrackId(timeline, args.mainTrackId, 'video');
        }
        if (isRecord(args.defaultImportTracks)) {
          const mergedDefaults = { ...(next.defaultImportTracks ?? {}) };
          for (const kind of ['video', 'audio', 'caption'] as const) {
            const val = args.defaultImportTracks[kind];
            if (val === null || val === '') {
              delete mergedDefaults[kind];
            } else if (typeof val === 'string') {
              const resolvedTid = resolveTrackId(timeline, val, kind);
              if (trackKindOf(timeline, resolvedTid) !== kind) {
                throw new Error(`轨道 "${resolvedTid}" 类型与默认导入类别 (${kind}) 不匹配。`);
              }
              mergedDefaults[kind] = resolvedTid;
            }
          }
          next.defaultImportTracks = mergedDefaults;
        }
        timeline.interaction = next;

        const autoBound: Array<{ itemId: string; mainClipId: string }> = [];
        if (args.linkage === true) {
          const mainClips = Object.values(timeline.items).filter((it) => it.track === mainTrackId);
          for (const item of Object.values(timeline.items)) {
            if (item.track === mainTrackId) continue;
            if (timeline.tracks[item.track]?.locked) continue;
            if (item.mainClipId && timeline.items[item.mainClipId]?.track === mainTrackId) continue;
            const itemEnd = item.startFrame + item.durationInFrames;
            let bestMain: TimelineItem | null = null;
            let bestOverlap = 0;
            for (const m of mainClips) {
              const overlap = Math.min(itemEnd, m.startFrame + m.durationInFrames) - Math.max(item.startFrame, m.startFrame);
              if (
                overlap > bestOverlap ||
                (overlap > 0 && overlap === bestOverlap && bestMain && m.startFrame < bestMain.startFrame)
              ) {
                bestOverlap = overlap;
                bestMain = m;
              }
            }
            if (bestMain) {
              item.mainClipId = bestMain.id;
              autoBound.push({ itemId: item.id, mainClipId: bestMain.id });
            }
          }
        }
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, interaction: timeline.interaction, autoBound };
      }
      case 'bind_to_main': {
        const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
        this.assertTrackUnlocked(timeline, item.track);
        if (item.track === mainTrackId) {
          throw new Error('主轨片段无需绑定到主轨。');
        }
        let mainClip: TimelineItem | undefined;
        if (typeof args.mainClipId === 'string' && args.mainClipId.trim()) {
          mainClip = resolveItemByIdOrPrefix(timeline, args.mainClipId);
        } else {
          const itemEnd = item.startFrame + item.durationInFrames;
          let bestOverlap = 0;
          for (const m of Object.values(timeline.items)) {
            if (m.track !== mainTrackId) continue;
            const overlap = Math.min(itemEnd, m.startFrame + m.durationInFrames) - Math.max(item.startFrame, m.startFrame);
            if (overlap > bestOverlap) {
              bestOverlap = overlap;
              mainClip = m;
            }
          }
        }
        if (!mainClip) {
          throw new Error('未找到与该片段重叠的主轨片段，无法绑定。');
        }
        item.mainClipId = mainClip.id;
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, itemId: item.id, mainClipId: mainClip.id };
      }
      case 'unbind_from_main': {
        const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
        this.assertTrackUnlocked(timeline, item.track);
        delete item.mainClipId;
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, itemId: item.id };
      }
      case 'trim_left': {
        const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
        this.assertTrackUnlocked(timeline, item.track);
        const atFrame = Math.round(Number(args.atFrame));
        const oldStart = item.startFrame;
        const oldEnd = oldStart + item.durationInFrames;
        if (!Number.isFinite(atFrame) || atFrame <= oldStart || atFrame >= oldEnd) {
          throw new Error(`trim_left 帧 ${atFrame} 必须严格位于片段 [${oldStart}, ${oldEnd}) 内部。`);
        }
        const delta = atFrame - oldStart;
        const rate = item.playbackRate ?? 1;
        item.srcInFrame = (item.srcInFrame ?? 0) + Math.round(delta * rate);
        item.durationInFrames = oldEnd - atFrame;
        if (item.keyframes) {
          const [, rightKf] = splitItemKeyframes(item.keyframes, delta);
          if (rightKf) item.keyframes = rightKf;
          else delete item.keyframes;
        }
        if (args.ripple === true) {
          item.startFrame = oldStart;
          this.applyTrackRippleWithLinkage(timeline, item.track, atFrame, -delta, item.id);
        } else {
          item.startFrame = atFrame;
        }
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, item };
      }
      case 'trim_right': {
        const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
        this.assertTrackUnlocked(timeline, item.track);
        const atFrame = Math.round(Number(args.atFrame));
        if (!Number.isFinite(atFrame) || atFrame <= item.startFrame) {
          throw new Error(`trim_right 帧 ${atFrame} 必须大于片段起始帧 ${item.startFrame}。`);
        }
        const oldEnd = item.startFrame + item.durationInFrames;
        item.durationInFrames = atFrame - item.startFrame;
        if (args.ripple === true && atFrame !== oldEnd) {
          this.applyTrackRippleWithLinkage(timeline, item.track, oldEnd, atFrame - oldEnd, item.id);
        }
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, item };
      }
      case 'slip': {
        const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
        this.assertTrackUnlocked(timeline, item.track);
        const rawSrcIn = Math.round(Number(args.srcInFrame ?? 0));
        const rate = item.playbackRate ?? 1;
        const span = rate === 1 ? item.durationInFrames : Math.max(1, Math.round(item.durationInFrames * rate));
        const maxDur = item.sourceDurationInFrames ?? Math.max((item.srcInFrame ?? 0) + span, span);
        const maxIn = Math.max(0, maxDur - span);
        const clamped = Math.max(0, Math.min(maxIn, rawSrcIn));
        item.srcInFrame = clamped;
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, item, srcInFrame: clamped };
      }
      case 'detach_audio': {
        const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
        this.assertTrackUnlocked(timeline, item.track);
        if (item.kind === 'audio') {
          throw new Error('音频片段无需分离音频。');
        }
        if (!item.src) {
          throw new Error('该片段没有可分离的音频源。');
        }
        const defaultAudio = timeline.interaction?.defaultImportTracks?.audio;
        const audioTrackId =
          defaultAudio &&
          timeline.tracks[defaultAudio] &&
          trackKindOf(timeline, defaultAudio) === 'audio' &&
          !timeline.tracks[defaultAudio]?.locked
            ? defaultAudio
            : timeline.trackOrder.find(
                (id) => trackKindOf(timeline, id) === 'audio' && !timeline.tracks[id]?.locked,
              );
        if (!audioTrackId) {
          throw new Error('没有可用的未锁定音频轨道。');
        }
        const audioItem: TimelineItem = {
          id: `aud-${randomUUID().slice(0, 8)}`,
          track: audioTrackId,
          startFrame: item.startFrame,
          durationInFrames: item.durationInFrames,
          name: `${item.name} (音频)`,
          kind: 'audio',
          src: item.src,
          ...(item.sourceAssetId ? { sourceAssetId: item.sourceAssetId } : {}),
          srcInFrame: item.srcInFrame ?? 0,
          ...(item.sourceDurationInFrames ? { sourceDurationInFrames: item.sourceDurationInFrames } : {}),
          ...(item.playbackRate ? { playbackRate: item.playbackRate } : {}),
          volume: item.volume ?? 1,
          ...(item.track === mainTrackId
            ? { mainClipId: item.id }
            : item.mainClipId
              ? { mainClipId: item.mainClipId }
              : {}),
        };
        item.audioDetached = true;
        item.volume = 0;
        timeline.items[audioItem.id] = audioItem;
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, videoItem: item, audioItem };
      }
      case 'replace_clip': {
        const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
        this.assertTrackUnlocked(timeline, item.track);
        const asset = resolveAssetByIdOrPrefix(doc, String(args.assetId ?? ''));
        item.sourceAssetId = asset.id;
        item.src = asset.src;
        item.name = asset.name;
        item.srcInFrame = 0;
        item.sourceDurationInFrames = asset.durationInFrames;
        if (asset.width) item.width = asset.width;
        if (asset.height) item.height = asset.height;
        Object.assign(item, {
          ...(asset.sourceFilename ? { sourceFilename: asset.sourceFilename } : {}),
          ...(asset.originalFilePath ? { originalFilePath: asset.originalFilePath } : {}),
        });
        doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
        return { ok: true, item };
      }
      default:
        throw new Error(`未知 edit_timeline_ops action "${action}"。`);
    }
  }

  private handleManageEffects(
    doc: ProjectDoc,
    timeline: TimelineDoc,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    const action = String(args.action ?? '').trim();
    if (action === 'list') {
      return {
        ok: true,
        effects: Object.values(FX_CATALOG),
        luts: Object.values(LUT_CATALOG),
        customShaders: Object.values(doc.customShaders ?? {}),
      };
    }

    const item = resolveItemByIdOrPrefix(
      timeline,
      typeof args.targetItemId === 'string' ? args.targetItemId : undefined,
    );
    this.assertTrackUnlocked(timeline, item.track);

    if (action === 'add') {
      if (item.kind === 'audio') {
        throw new Error('音频片段不支持添加画面特效或调色，请选中视频或图片片段。');
      }
      const assetId = String(args.assetId ?? '').trim();
      const fx = buildEffectInstance(
        doc,
        assetId,
        isRecord(args.propertyOverrides) ? args.propertyOverrides : undefined,
      );
      item.effects = [...(item.effects ?? []), fx];
      return { ok: true, itemId: item.id, effect: fx };
    }

    if (action === 'update') {
      const effects = [...(item.effects ?? [])];
      if (!effects.length) throw new Error(`片段 "${item.id}" 没有特效实例。`);
      const idx =
        typeof args.effectId === 'string'
          ? effects.findIndex((e) => e.id === args.effectId || e.id.startsWith(args.effectId as string))
          : 0;
      if (idx < 0) throw new Error(`找不到特效实例 "${String(args.effectId)}"。`);
      const cur = effects[idx]!;
      const patch = isRecord(args.propertyOverrides) ? args.propertyOverrides : {};
      const nextOverrides: Record<string, number | number[]> = { ...(cur.overrides ?? {}) };
      for (const [k, v] of Object.entries(patch)) {
        if (typeof v === 'number' || (Array.isArray(v) && v.every((n) => typeof n === 'number'))) {
          nextOverrides[k] = v as number | number[];
        }
      }
      effects[idx] = { ...cur, overrides: nextOverrides };
      item.effects = effects;
      return { ok: true, itemId: item.id, effect: effects[idx] };
    }

    if (action === 'remove') {
      const effects = [...(item.effects ?? [])];
      if (!effects.length) return { ok: true, itemId: item.id, removed: 0 };
      if (typeof args.effectId === 'string') {
        item.effects = effects.filter((e) => e.id !== args.effectId && !e.id.startsWith(args.effectId as string));
      } else {
        item.effects = effects.slice(1);
      }
      return { ok: true, itemId: item.id, remainingEffects: item.effects };
    }

    throw new Error(`未知 manage_effects action "${action}"。`);
  }

  private handleAddMotionGraphic(timeline: TimelineDoc, args: Record<string, unknown>): Record<string, unknown> {
    const rawName = String(args.templateId ?? args.templateName ?? '').trim().toLowerCase();
    const tpl = EXPLAINER_TEMPLATE_CATALOG.find(
      (t) =>
        t.id.toLowerCase() === rawName ||
        t.id.toLowerCase().endsWith(rawName) ||
        t.name.toLowerCase().includes(rawName),
    );
    if (!tpl) {
      throw new Error(`找不到科普/动效模板 "${String(args.templateId ?? args.templateName ?? '')}"。`);
    }
    const rawTrackRef = args.track ?? args.trackId;
    const trackId = resolveTrackId(timeline, typeof rawTrackRef === 'string' ? rawTrackRef : undefined, 'video');
    this.assertTrackUnlocked(timeline, trackId);
    const startFrame =
      typeof args.startFrame === 'number'
        ? Math.max(0, Math.round(args.startFrame))
        : trackAppendFrame(timeline, trackId);
    const dur =
      typeof args.durationInFrames === 'number'
        ? Math.max(1, Math.round(args.durationInFrames))
        : tpl.durationInFrames;

    if (args.ripple === true) {
      this.applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
    }

    const item: TimelineItem = {
      id: `mg-${randomUUID().slice(0, 8)}`,
      track: trackId,
      startFrame,
      durationInFrames: dur,
      name: tpl.name,
      kind: 'motion-graphic',
      templateId: tpl.id,
      width: tpl.width,
      height: tpl.height,
      props: {
        ...structuredClone(tpl.defaultProps),
        ...(isRecord(args.props) ? args.props : {}),
      },
    };
    timeline.items[item.id] = item;
    this.syncTimelineInPlace(timeline);
    return { ok: true, item };
  }

  private async handleAddAudio(
    doc: ProjectDoc,
    timeline: TimelineDoc,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const rawTrackRef = args.track ?? args.trackId;
    const trackId = resolveTrackId(timeline, typeof rawTrackRef === 'string' ? rawTrackRef : undefined, 'audio');
    this.assertTrackUnlocked(timeline, trackId);
    let asset: MediaAsset | undefined;

    if (typeof args.assetId === 'string' && args.assetId.trim()) {
      asset = resolveAssetByIdOrPrefix(doc, args.assetId);
    } else {
      const q = String(args.audioName ?? '').trim().toLowerCase();
      asset = Object.values(doc.media).find(
        (a) => (a.kind === 'audio' || a.hasAudio) && a.name.toLowerCase().includes(q),
      );
      if (!asset) {
        const bundled = listBundledAudioFiles();
        const found = bundled.find(
          (b) => b.name.toLowerCase().includes(q) || b.id.toLowerCase() === q,
        ) ?? bundled[0];
        if (!found) throw new Error(`找不到音频素材 "${String(args.audioName ?? '')}"。`);
        const res = await this.importLocalPathsIntoDoc(doc, [found.path]);
        asset = res.imported[0];
      }
    }
    if (!asset) throw new Error('未能解析音频素材。');

    const startFrame =
      typeof args.startFrame === 'number'
        ? Math.max(0, Math.round(args.startFrame))
        : trackAppendFrame(timeline, trackId);
    const dur =
      typeof args.durationInFrames === 'number'
        ? Math.max(1, Math.round(args.durationInFrames))
        : asset.durationInFrames;

    if (args.ripple === true) {
      this.applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
    }

    const item: TimelineItem = {
      id: `aud-${randomUUID().slice(0, 8)}`,
      track: trackId,
      startFrame,
      durationInFrames: dur,
      name: asset.name,
      kind: 'audio',
      src: asset.src,
      sourceAssetId: asset.id,
      srcInFrame: 0,
      sourceDurationInFrames: asset.durationInFrames,
      volume: typeof args.volume === 'number' ? Math.max(0, Math.min(2, args.volume)) : 1,
      ...(typeof args.duckByTrack === 'string'
        ? { duckByTrack: resolveTrackId(timeline, args.duckByTrack) }
        : {}),
      ...(typeof args.duckDb === 'number' ? { duckDb: args.duckDb } : {}),
      ...(typeof args.duckAttackMs === 'number' ? { duckAttackMs: args.duckAttackMs } : {}),
      ...(typeof args.duckReleaseMs === 'number' ? { duckReleaseMs: args.duckReleaseMs } : {}),
    };
    timeline.items[item.id] = item;
    this.syncTimelineInPlace(timeline);
    return { ok: true, item };
  }

  private handleManageMarkers(timeline: TimelineDoc, args: Record<string, unknown>): Record<string, unknown> {
    const action = String(args.action ?? '').trim();
    if (action === 'list') {
      return { ok: true, markers: timeline.markers };
    }
    if (action === 'create') {
      const inputs = Array.isArray(args.markers) ? args.markers : [args];
      const created = inputs.filter(isRecord).map((m) => createMarkerFromArgs(m, timeline));
      timeline.markers.push(...created);
      return { ok: true, created };
    }
    if (action === 'update') {
      const updates = Array.isArray(args.updates)
        ? args.updates
        : [{ ...args, id: args.markerId }];
      let updatedCount = 0;
      for (const u of updates) {
        if (!isRecord(u) || typeof u.id !== 'string') continue;
        const m = timeline.markers.find((x) => x.id === u.id || x.id.startsWith(String(u.id)));
        if (!m) continue;
        if (typeof u.note === 'string') m.note = u.note;
        if (typeof u.fromFrame === 'number') m.fromFrame = Math.max(0, Math.round(u.fromFrame));
        if (typeof u.durationFrames === 'number') m.durationFrames = Math.max(0, Math.round(u.durationFrames));
        if (typeof u.color === 'string') m.color = u.color as Marker['color'];
        updatedCount += 1;
      }
      return { ok: true, updatedCount };
    }
    if (action === 'delete') {
      const id = String(args.markerId ?? '').trim();
      const before = timeline.markers.length;
      timeline.markers = timeline.markers.filter((m) => m.id !== id && !m.id.startsWith(id));
      return { ok: true, deletedCount: before - timeline.markers.length };
    }
    throw new Error(`未知 manage_markers action "${action}"。`);
  }

  private async handleEditItem(
    doc: ProjectDoc,
    timeline: TimelineDoc,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    // Stage on a cloned timeline so validateOnly or any failure leaves zero partial mutations
    const draftTl: TimelineDoc = structuredClone(timeline);
    const added: Array<Record<string, unknown>> = [];
    const updated: Array<Record<string, unknown>> = [];
    const deleted: Array<Record<string, unknown>> = [];

    const adds = Array.isArray(args.adds) ? args.adds : [];
    const updates = Array.isArray(args.updates) ? args.updates : [];
    const deletes = Array.isArray(args.deletes) ? args.deletes : [];

    // 1. ADDS
    for (const rawEntry of adds) {
      if (!isRecord(rawEntry)) throw new Error('adds 项必须是对象。');
      const kind = String(rawEntry.type ?? '').trim();

      if (kind === 'effect') {
        const target = resolveItemByIdOrPrefix(
          draftTl,
          typeof rawEntry.targetItemId === 'string' ? rawEntry.targetItemId : undefined,
        );
        this.assertTrackUnlocked(draftTl, target.track);
        if (target.kind === 'audio') {
          throw new Error('音频片段不支持添加画面特效或调色，请选中视频或图片片段。');
        }
        const fx = buildEffectInstance(
          doc,
          String(rawEntry.assetId ?? ''),
          isRecord(rawEntry.propertyOverrides) ? rawEntry.propertyOverrides : undefined,
        );
        target.effects = [...(target.effects ?? []), fx];
        added.push({ type: 'effect', targetItemId: target.id, effect: fx });
        continue;
      }

      if (kind === 'transition') {
        const tr = buildTransitionRecord(doc, draftTl, rawEntry);
        this.assertTrackUnlocked(draftTl, tr.trackId);
        draftTl.transitions[tr.id] = tr;
        added.push({ type: 'transition', transition: tr });
        continue;
      }

      if (kind === 'zoom') {
        const target = resolveItemByIdOrPrefix(
          draftTl,
          typeof rawEntry.targetItemId === 'string' ? rawEntry.targetItemId : undefined,
        );
        this.assertTrackUnlocked(draftTl, target.track);
        const zoom: ZoomEffect = {
          magnification: typeof rawEntry.magnification === 'number' ? rawEntry.magnification : 1.35,
          focalPointX: typeof rawEntry.focalPointX === 'number' ? rawEntry.focalPointX : 0.5,
          focalPointY: typeof rawEntry.focalPointY === 'number' ? rawEntry.focalPointY : 0.5,
          shape: typeof rawEntry.shape === 'string' ? (rawEntry.shape as ZoomShape) : 'ease-in',
          ...(typeof rawEntry.easeInFrames === 'number' ? { easeInFrames: rawEntry.easeInFrames } : {}),
          ...(typeof rawEntry.easeOutFrames === 'number' ? { easeOutFrames: rawEntry.easeOutFrames } : {}),
          ...(Array.isArray(rawEntry.envelope) ? { envelope: rawEntry.envelope.map(Number) } : {}),
          ...(isRecord(rawEntry.reframeCurve) ? { reframeCurve: rawEntry.reframeCurve as unknown as ZoomEffect['reframeCurve'] } : {}),
        };
        target.zoom = zoom;
        added.push({ type: 'zoom', targetItemId: target.id, zoom });
        continue;
      }

      const item = await this.buildAddedTimelineItem(doc, draftTl, rawEntry, args.ripple === true);
      this.assertTrackUnlocked(draftTl, item.track);
      draftTl.items[item.id] = item;
      added.push({ type: item.kind, item });
    }

    const mainTrackId = draftTl.interaction?.mainTrackId ?? 'V1';
    const linkageOn = draftTl.interaction?.linkage === true;

    // 2. UPDATES
    for (const rawEntry of updates) {
      if (!isRecord(rawEntry)) throw new Error('updates 项必须是对象。');
      const updType = typeof rawEntry.type === 'string' ? rawEntry.type.trim() : '';
      if (updType === 'generic' || updType === 'clip') {
        throw new Error(`update type "${updType}" not supported: 请填写片段真实类型 (video/image/audio/text/solid/shape/motion-graphic/gif/svg/sequence/camera/mosaic) 或 effect/transition。`);
      }

      if (updType === 'transition') {
        const trId = String(rawEntry.id ?? rawEntry.transitionId ?? '').trim();
        const tr = draftTl.transitions[trId] ?? Object.values(draftTl.transitions).find((t) => t.id.startsWith(trId));
        if (!tr) throw new Error(`找不到转场 "${trId}"。`);
        this.assertTrackUnlocked(draftTl, tr.trackId);
        if (typeof rawEntry.durationInFrames === 'number') tr.durationInFrames = Math.max(1, Math.round(rawEntry.durationInFrames));
        if (typeof rawEntry.direction === 'string') tr.direction = rawEntry.direction as TransitionItemKindDirection;
        if (typeof rawEntry.assetId === 'string' || typeof rawEntry.transitionType === 'string') {
          const parsed = parseBuiltinTransitionId(String(rawEntry.assetId ?? rawEntry.transitionType));
          if (parsed) tr.type = parsed;
        }
        if (typeof rawEntry.originX === 'number') tr.originX = rawEntry.originX;
        if (typeof rawEntry.originY === 'number') tr.originY = rawEntry.originY;
        if (typeof rawEntry.lineColor === 'string') tr.lineColor = rawEntry.lineColor;
        if (typeof rawEntry.lineWidthPx === 'number') tr.lineWidthPx = rawEntry.lineWidthPx;
        updated.push({ type: 'transition', transition: tr });
        continue;
      }

      if (updType === 'effect') {
        const target = resolveItemByIdOrPrefix(
          draftTl,
          typeof rawEntry.targetItemId === 'string' ? rawEntry.targetItemId : undefined,
        );
        this.assertTrackUnlocked(draftTl, target.track);
        const effects = [...(target.effects ?? [])];
        const fxId = typeof rawEntry.id === 'string' ? rawEntry.id : typeof rawEntry.effectId === 'string' ? rawEntry.effectId : '';
        const idx = fxId ? effects.findIndex((e) => e.id === fxId || e.id.startsWith(fxId)) : 0;
        if (idx < 0 || !effects[idx]) throw new Error(`找不到特效 "${fxId}"。`);
        const cur = effects[idx]!;
        const patch = isRecord(rawEntry.propertyOverrides) ? rawEntry.propertyOverrides : {};
        effects[idx] = {
          ...cur,
          ...(typeof rawEntry.assetId === 'string' ? { assetId: rawEntry.assetId } : {}),
          overrides: { ...(cur.overrides ?? {}), ...(patch as Record<string, number | number[]>) },
        };
        target.effects = effects;
        updated.push({ type: 'effect', targetItemId: target.id, effect: effects[idx] });
        continue;
      }

      const item = resolveItemByIdOrPrefix(
        draftTl,
        typeof (rawEntry.itemId ?? rawEntry.id) === 'string' ? String(rawEntry.itemId ?? rawEntry.id) : undefined,
      );
      this.assertTrackUnlocked(draftTl, item.track);
      const oldTrack = item.track;
      const oldStart = item.startFrame;

      // Slip operation
      if (rawEntry.operation === 'slip') {
        const delta = Math.round(Number(rawEntry.deltaInFrames ?? 0));
        const curIn = item.srcInFrame ?? 0;
        const srcSpan = Math.max(1, Math.round(item.durationInFrames * (item.playbackRate ?? 1)));
        const maxDur = item.sourceDurationInFrames ?? Math.max(curIn + srcSpan, 1_000_000);
        const nextIn = Math.max(0, Math.min(Math.max(0, maxDur - srcSpan), curIn + delta));
        const appliedDelta = nextIn - curIn;
        item.srcInFrame = nextIn;
        updated.push({
          type: item.kind,
          itemId: item.id,
          operation: 'slip',
          appliedDeltaInFrames: appliedDelta,
          srcInFrame: nextIn,
          clamped: appliedDelta !== delta,
        });
        continue;
      }

      // Non-ripple in-place clip slot replacement (preserves startFrame, durationInFrames, transitions, effects, filters, keyframes, transform, fades)
      if (rawEntry.operation === 'replace_clip_slot') {
        const assetRef = typeof rawEntry.assetId === 'string' ? rawEntry.assetId.trim() : '';
        const rawSrc = typeof rawEntry.src === 'string' ? rawEntry.src.trim() : '';
        if (!assetRef && !rawSrc) {
          throw new Error('replace_clip_slot 需要提供 assetId 或 src。');
        }
        const asset = assetRef ? resolveAssetByIdOrPrefix(doc, assetRef) : undefined;
        if (asset) {
          const itemIsAudio = item.kind === 'audio';
          const assetIsAudio = asset.kind === 'audio';
          const itemIsReplaceable = ['video', 'image', 'gif', 'svg', 'audio'].includes(item.kind);
          if (!itemIsReplaceable || itemIsAudio !== assetIsAudio) {
            throw new Error(
              itemIsAudio !== assetIsAudio
                ? '不支持跨类型原地替换：视频/图片片段只能替换为视觉素材，音频片段只能替换为音频素材。'
                : `片段类型 "${item.kind}" 不支持原地素材替换。`,
            );
          }
        }
        const nextSrc = asset?.src ?? rawSrc;
        if (!nextSrc) {
          throw new Error('replace_clip_slot 无法解析有效媒体源路径。');
        }

        if (asset) {
          item.sourceAssetId = asset.id;
          item.src = asset.src;
          Object.assign(item, {
            sourceFilename: asset.sourceFilename ?? asset.name,
            originalFilePath: asset.originalFilePath ?? asset.src,
            ...(asset.sourceContentHash ? { sourceContentHash: asset.sourceContentHash } : {}),
            ...(asset.sourceRevision ? { sourceRevision: asset.sourceRevision } : {}),
          });
          if (rawEntry.preserveName !== true) {
            item.name = typeof rawEntry.name === 'string' ? rawEntry.name : asset.name;
          }
          if (asset.width) item.width = asset.width;
          if (asset.height) item.height = asset.height;
          if (
            (asset.kind === 'video' || asset.kind === 'image' || asset.kind === 'gif' || asset.kind === 'svg') &&
            item.kind !== 'audio' &&
            item.kind !== 'sequence'
          ) {
            item.kind = asset.kind;
          }
        } else {
          item.src = nextSrc;
          if (typeof rawEntry.name === 'string') item.name = rawEntry.name;
          if (typeof rawEntry.width === 'number') item.width = rawEntry.width;
          if (typeof rawEntry.height === 'number') item.height = rawEntry.height;
        }

        const newSrcDur =
          typeof rawEntry.sourceDurationInFrames === 'number' && Number.isFinite(rawEntry.sourceDurationInFrames)
            ? Math.max(1, Math.round(rawEntry.sourceDurationInFrames))
            : (asset?.durationInFrames ?? item.sourceDurationInFrames ?? Math.max(1, item.durationInFrames));
        const isStatic = item.kind === 'image' || item.kind === 'svg';
        const rate = item.playbackRate ?? 1;
        const neededSrcSpan = Math.max(1, Math.round(item.durationInFrames * rate));
        const requestedInRaw = rawEntry.srcInFrame ?? rawEntry.sourceStartFrame;
        const requestedIn =
          typeof requestedInRaw === 'number' && Number.isFinite(requestedInRaw)
            ? Math.max(0, Math.round(requestedInRaw))
            : (item.srcInFrame ?? 0);
        const requestedOutRaw = rawEntry.srcOutFrame ?? rawEntry.sourceEndFrame;
        let maxInBound = Math.max(0, newSrcDur - neededSrcSpan);
        if (typeof requestedOutRaw === 'number' && Number.isFinite(requestedOutRaw)) {
          const clampedOut = Math.max(1, Math.min(newSrcDur, Math.round(requestedOutRaw)));
          maxInBound = Math.max(0, Math.min(maxInBound, clampedOut - 1));
        }
        const clampedSrcIn = isStatic ? 0 : Math.max(0, Math.min(maxInBound, requestedIn));
        item.srcInFrame = clampedSrcIn;
        item.sourceDurationInFrames = newSrcDur;
        const effectiveSrcOut = isStatic ? newSrcDur : Math.min(newSrcDur, clampedSrcIn + neededSrcSpan);

        updated.push({
          type: item.kind,
          itemId: item.id,
          operation: 'replace_clip_slot',
          item,
          srcInFrame: clampedSrcIn,
          srcOutFrame: effectiveSrcOut,
        });
        continue;
      }

      // Replace media / relink media
      if (rawEntry.operation === 'replace_media' || rawEntry.operation === 'relink_media') {
        const newSrc = String(rawEntry.src ?? '').trim();
        if (!newSrc) throw new Error(`${String(rawEntry.operation)} 需要 src。`);
        item.src = newSrc;
        if (typeof rawEntry.name === 'string') item.name = rawEntry.name;
        if (typeof rawEntry.durationInFrames === 'number') item.durationInFrames = Math.max(1, Math.round(rawEntry.durationInFrames));
        if (typeof rawEntry.width === 'number') item.width = rawEntry.width;
        if (typeof rawEntry.height === 'number') item.height = rawEntry.height;
        if (rawEntry.operation === 'relink_media') delete item.sourceAssetId;
        updated.push({ type: item.kind, item });
        continue;
      }

      // Pool asset replacement
      if (typeof rawEntry.assetId === 'string' && rawEntry.assetId.trim()) {
        const asset = resolveAssetByIdOrPrefix(doc, rawEntry.assetId);
        item.sourceAssetId = asset.id;
        item.src = asset.src;
        const repSrcIn = rawEntry.srcInFrame ?? rawEntry.sourceStartFrame;
        item.srcInFrame = typeof repSrcIn === 'number' && Number.isFinite(repSrcIn)
          ? Math.max(0, Math.round(repSrcIn))
          : 0;
        if (typeof rawEntry.sourceDurationInFrames === 'number') {
          item.sourceDurationInFrames = Math.max(1, Math.round(rawEntry.sourceDurationInFrames));
        } else {
          item.sourceDurationInFrames = asset.durationInFrames;
        }
      }

      const trackVal = rawEntry.track ?? rawEntry.trackId;
      if (typeof trackVal === 'string') {
        const nextTrack = resolveTrackId(draftTl, trackVal);
        this.assertTrackUnlocked(draftTl, nextTrack);
        this.assertTrackKindCompatible(draftTl, nextTrack, item.kind);
        item.track = nextTrack;
      }
      const prevStartBeforeEdit = item.startFrame;
      const startVal = rawEntry.fromFrame ?? rawEntry.startFrame;
      if (typeof startVal === 'number' && Number.isFinite(startVal)) {
        item.startFrame = Math.max(0, Math.round(startVal));
      }
      if (typeof rawEntry.durationInFrames === 'number' && Number.isFinite(rawEntry.durationInFrames)) {
        const newDur = Math.max(1, Math.round(rawEntry.durationInFrames));
        if (item.keyframes && newDur !== item.durationInFrames && rawEntry.scaleKeyframes === true) {
          item.keyframes = scaleItemKeyframes(item.keyframes, newDur / Math.max(1, item.durationInFrames));
        }
        item.durationInFrames = newDur;
      }
      const srcInVal = rawEntry.srcInFrame ?? rawEntry.sourceStartFrame;
      const isLeftTrimUpdate = rawEntry.trimEdge === 'left' && item.startFrame !== prevStartBeforeEdit;
      const editLeftDelta = item.startFrame - prevStartBeforeEdit;
      const isEditFiniteMedia =
        item.kind === 'video' ||
        item.kind === 'audio' ||
        item.kind === 'gif' ||
        item.kind === 'sequence';
      if (typeof srcInVal === 'number' && Number.isFinite(srcInVal)) {
        item.srcInFrame = Math.max(0, Math.round(srcInVal));
      } else if (isLeftTrimUpdate && isEditFiniteMedia) {
        item.srcInFrame = Math.max(
          0,
          (item.srcInFrame ?? 0) + Math.round(editLeftDelta * (item.playbackRate ?? 1)),
        );
      }
      if (isLeftTrimUpdate && item.keyframes && rawEntry.keyframes === undefined) {
        const nextKfs = shiftKeyframesForLeftTrim(item.keyframes, editLeftDelta);
        if (nextKfs) item.keyframes = nextKfs;
        else delete item.keyframes;
      }
      if (typeof rawEntry.sourceDurationInFrames === 'number') {
        item.sourceDurationInFrames = Math.max(1, Math.round(rawEntry.sourceDurationInFrames));
      }
      if (rawEntry.mainClipId === null) {
        delete item.mainClipId;
      } else if (typeof rawEntry.mainClipId === 'string' && rawEntry.mainClipId.trim()) {
        item.mainClipId = rawEntry.mainClipId;
      }
      if (typeof rawEntry.name === 'string') item.name = rawEntry.name;
      if (typeof rawEntry.volume === 'number') item.volume = Math.max(0, Math.min(2, rawEntry.volume));
      if (typeof rawEntry.fadeInSeconds === 'number') item.fadeInFrames = Math.max(0, Math.round(rawEntry.fadeInSeconds * draftTl.fps));
      if (typeof rawEntry.fadeOutSeconds === 'number') item.fadeOutFrames = Math.max(0, Math.round(rawEntry.fadeOutSeconds * draftTl.fps));
      if (typeof rawEntry.fadeInFrames === 'number') item.fadeInFrames = Math.max(0, Math.round(rawEntry.fadeInFrames));
      if (typeof rawEntry.fadeOutFrames === 'number') item.fadeOutFrames = Math.max(0, Math.round(rawEntry.fadeOutFrames));
      if (typeof rawEntry.audioFadeInSeconds === 'number') item.audioFadeInFrames = Math.max(0, Math.round(rawEntry.audioFadeInSeconds * draftTl.fps));
      if (typeof rawEntry.audioFadeOutSeconds === 'number') item.audioFadeOutFrames = Math.max(0, Math.round(rawEntry.audioFadeOutSeconds * draftTl.fps));
      if (typeof rawEntry.audioFadeInFrames === 'number') item.audioFadeInFrames = Math.max(0, Math.round(rawEntry.audioFadeInFrames));
      if (typeof rawEntry.audioFadeOutFrames === 'number') item.audioFadeOutFrames = Math.max(0, Math.round(rawEntry.audioFadeOutFrames));
      if (typeof (rawEntry.speed ?? rawEntry.playbackRate) === 'number') {
        item.playbackRate = Math.max(0.1, Math.min(8, Number(rawEntry.speed ?? rawEntry.playbackRate)));
      }
      if (typeof (rawEntry.disabled ?? rawEntry.pictureDisabled) === 'boolean') {
        const dis = Boolean(rawEntry.disabled ?? rawEntry.pictureDisabled);
        item.disabled = dis;
        item.pictureDisabled = dis;
      }
      if (rawEntry.posterizeFps !== undefined) {
        item.posterizeFps =
          rawEntry.posterizeFps === null || rawEntry.posterizeFps === 0
            ? undefined
            : Math.max(1, Math.min(30, Math.round(Number(rawEntry.posterizeFps))));
      }
      applyItemBackgroundAndTranscriptFields(item, rawEntry);
      if (rawEntry.duckByTrack === null) {
        delete item.duckByTrack;
      } else if (typeof rawEntry.duckByTrack === 'string') {
        item.duckByTrack = resolveTrackId(draftTl, rawEntry.duckByTrack);
      }
      if (typeof rawEntry.duckDb === 'number') item.duckDb = rawEntry.duckDb;
      if (typeof rawEntry.duckAttackMs === 'number') item.duckAttackMs = rawEntry.duckAttackMs;
      if (typeof rawEntry.duckReleaseMs === 'number') item.duckReleaseMs = rawEntry.duckReleaseMs;

      if (rawEntry.transform !== undefined) {
        item.transform = sanitizeTransformInput(rawEntry.transform, item.transform);
      }
      if (rawEntry.filters !== undefined) {
        item.filters = sanitizeFiltersInput(rawEntry.filters, item.filters);
      }
      if (rawEntry.mask !== undefined) {
        item.mask = sanitizeMaskInput(rawEntry.mask);
      }
      if (rawEntry.keyframes !== undefined || rawEntry.clearKeyframes !== undefined) {
        item.keyframes = sanitizeKeyframesInput(
          rawEntry.keyframes,
          item.keyframes,
          rawEntry.clearKeyframes as boolean | string | undefined,
        );
      }
      if (isRecord(rawEntry.props)) {
        item.props = expandItemProps(item.kind, rawEntry.props, item.props);
        if (
          item.kind === 'text' &&
          typeof rawEntry.name !== 'string' &&
          Object.prototype.hasOwnProperty.call(rawEntry.props, 'text') &&
          rawEntry.props.text !== undefined
        ) {
          item.name = formatTextClipName(item.props.text);
        }
      }
      if (linkageOn && oldTrack === mainTrackId && item.track === mainTrackId && item.startFrame !== oldStart) {
        this.shiftLinkedFollowers(draftTl, item.id, item.startFrame - oldStart);
      }
      updated.push({ type: item.kind, item });
    }

    // 3. DELETES
    for (const rawEntry of deletes) {
      if (!isRecord(rawEntry)) throw new Error('deletes 项必须是对象。');
      const delType = String(rawEntry.type ?? '').trim();
      if (delType === 'transition') {
        const tid = String(rawEntry.id ?? rawEntry.transitionId ?? '');
        const existingTr = draftTl.transitions[tid];
        if (existingTr) this.assertTrackUnlocked(draftTl, existingTr.trackId);
        delete draftTl.transitions[tid];
        deleted.push({ type: 'transition', id: tid });
        continue;
      }
      if (delType === 'effect') {
        const target = resolveItemByIdOrPrefix(
          draftTl,
          typeof rawEntry.targetItemId === 'string' ? rawEntry.targetItemId : undefined,
        );
        this.assertTrackUnlocked(draftTl, target.track);
        if (rawEntry.assetId === 'builtin:zoom') {
          delete target.zoom;
          deleted.push({ type: 'zoom', targetItemId: target.id });
        } else if (typeof (rawEntry.id ?? rawEntry.effectId) === 'string') {
          const eid = String(rawEntry.id ?? rawEntry.effectId);
          target.effects = (target.effects ?? []).filter((e) => e.id !== eid && !e.id.startsWith(eid));
          deleted.push({ type: 'effect', targetItemId: target.id, effectId: eid });
        } else {
          target.effects = [];
          deleted.push({ type: 'effect', targetItemId: target.id, clearedAll: true });
        }
        continue;
      }
      const target = resolveItemByIdOrPrefix(
        draftTl,
        typeof (rawEntry.itemId ?? rawEntry.id) === 'string' ? String(rawEntry.itemId ?? rawEntry.id) : undefined,
      );
      this.assertTrackUnlocked(draftTl, target.track);
      const len = target.durationInFrames;
      const start = target.startFrame;
      const track = target.track;
      delete draftTl.items[target.id];
      for (const [trId, tr] of Object.entries(draftTl.transitions)) {
        if (tr.incomingItemId === target.id || tr.outgoingItemId === target.id) {
          delete draftTl.transitions[trId];
        }
      }
      if (rawEntry.ripple === true) {
        if (linkageOn && track === mainTrackId) {
          this.deleteLinkedFollowers(draftTl, target.id);
        }
        this.applyTrackRippleWithLinkage(draftTl, track, start + len, -len);
      }
      deleted.push({ type: target.kind, itemId: target.id });
    }

    const addedItemIds = added.map((entry) => {
      if (isRecord(entry.item) && typeof entry.item.id === 'string') return entry.item.id;
      if (isRecord(entry.transition) && typeof entry.transition.id === 'string') return entry.transition.id;
      if (isRecord(entry.effect) && typeof entry.effect.id === 'string') return entry.effect.id;
      if (typeof entry.targetItemId === 'string') return entry.targetItemId;
      return '';
    });
    const normalized = normalizeTimelineDoc(draftTl);
    if (args.validateOnly === true) {
      return { ok: true, validateOnly: true, added, addedItemIds, updated, deleted };
    }
    doc.timelines[timeline.id] = normalized;
    return { ok: true, added, addedItemIds, updated, deleted };
  }

  private async buildAddedTimelineItem(
    doc: ProjectDoc,
    timeline: TimelineDoc,
    raw: Record<string, unknown>,
    ripple: boolean,
  ): Promise<TimelineItem> {
    const typeStr = String(raw.type ?? '').trim() as TimelineItemKind;
    const preferredTrackKind: TrackKind =
      typeStr === 'audio' ? 'audio' : typeStr === 'captions' ? 'caption' : 'video';
    const rawTrack = raw.track ?? raw.trackId;
    const trackRef = typeof rawTrack === 'string' ? rawTrack : undefined;
    const trackId = resolveTrackId(timeline, trackRef, preferredTrackKind);
    this.assertTrackUnlocked(timeline, trackId);
    this.assertTrackKindCompatible(timeline, trackId, typeStr);
    const startFrameRaw = raw.fromFrame ?? raw.startFrame;
    const startFrame =
      typeof startFrameRaw === 'number' && Number.isFinite(startFrameRaw)
        ? Math.max(0, Math.round(startFrameRaw))
        : trackAppendFrame(timeline, trackId);

    const fadeInFrames =
      typeof raw.fadeInFrames === 'number' && Number.isFinite(raw.fadeInFrames)
        ? Math.max(0, Math.round(raw.fadeInFrames))
        : typeof raw.fadeInSeconds === 'number' && Number.isFinite(raw.fadeInSeconds)
          ? Math.max(0, Math.round(raw.fadeInSeconds * timeline.fps))
          : undefined;
    const fadeOutFrames =
      typeof raw.fadeOutFrames === 'number' && Number.isFinite(raw.fadeOutFrames)
        ? Math.max(0, Math.round(raw.fadeOutFrames))
        : typeof raw.fadeOutSeconds === 'number' && Number.isFinite(raw.fadeOutSeconds)
          ? Math.max(0, Math.round(raw.fadeOutSeconds * timeline.fps))
          : undefined;
    const parsedZoom: ZoomEffect | undefined = isRecord(raw.zoom)
      ? {
          ...(typeof raw.zoom.magnification === 'number' && Number.isFinite(raw.zoom.magnification)
            ? { magnification: Math.max(0.05, Math.min(16, raw.zoom.magnification)) }
            : {}),
          ...(typeof raw.zoom.focalPointX === 'number' && Number.isFinite(raw.zoom.focalPointX)
            ? { focalPointX: Math.max(0, Math.min(1, raw.zoom.focalPointX)) }
            : {}),
          ...(typeof raw.zoom.focalPointY === 'number' && Number.isFinite(raw.zoom.focalPointY)
            ? { focalPointY: Math.max(0, Math.min(1, raw.zoom.focalPointY)) }
            : {}),
          ...(typeof raw.zoom.shape === 'string' ? { shape: raw.zoom.shape as ZoomShape } : {}),
          ...(typeof raw.zoom.easeInFrames === 'number' && Number.isFinite(raw.zoom.easeInFrames)
            ? { easeInFrames: Math.max(0, Math.round(raw.zoom.easeInFrames)) }
            : {}),
          ...(typeof raw.zoom.easeOutFrames === 'number' && Number.isFinite(raw.zoom.easeOutFrames)
            ? { easeOutFrames: Math.max(0, Math.round(raw.zoom.easeOutFrames)) }
            : {}),
          ...(Array.isArray(raw.zoom.envelope)
            ? { envelope: raw.zoom.envelope.map(Number).filter(Number.isFinite) }
            : {}),
          ...(isRecord(raw.zoom.reframeCurve)
            ? { reframeCurve: raw.zoom.reframeCurve as unknown as ZoomEffect['reframeCurve'] }
            : {}),
          ...(typeof raw.zoom.label === 'string' ? { label: raw.zoom.label } : {}),
        }
      : undefined;
    const effects: ClipEffect[] = Array.isArray(raw.effects)
      ? raw.effects
          .filter(isRecord)
          .map((e) => {
            const fx = buildEffectInstance(
              doc,
              String(e.assetId ?? ''),
              isRecord(e.overrides ?? e.propertyOverrides)
                ? ((e.overrides ?? e.propertyOverrides) as Record<string, unknown>)
                : undefined,
            );
            if (isRecord(e.mosaicTrack)) {
              fx.mosaicTrack = e.mosaicTrack as unknown as ClipEffect['mosaicTrack'];
            }
            return fx;
          })
      : [];

    const id = `item-${randomUUID().slice(0, 8)}`;
    const baseCommon = {
      id,
      track: trackId,
      startFrame,
      ...(typeof raw.mainClipId === 'string' ? { mainClipId: raw.mainClipId } : {}),
      ...(typeof (raw.disabled ?? raw.pictureDisabled) === 'boolean'
        ? {
            disabled: typeof raw.disabled === 'boolean' ? raw.disabled : Boolean(raw.pictureDisabled),
            pictureDisabled:
              typeof raw.pictureDisabled === 'boolean' ? raw.pictureDisabled : Boolean(raw.disabled),
          }
        : {}),
      ...(fadeInFrames !== undefined ? { fadeInFrames } : {}),
      ...(fadeOutFrames !== undefined ? { fadeOutFrames } : {}),
      ...(parsedZoom ? { zoom: parsedZoom } : {}),
      ...(typeof raw.volume === 'number' && Number.isFinite(raw.volume)
        ? { volume: Math.max(0, Math.min(2, raw.volume)) }
        : {}),
      ...(typeof raw.duckByTrack === 'string' ? { duckByTrack: resolveTrackId(timeline, raw.duckByTrack) } : {}),
      ...(typeof raw.duckDb === 'number' && Number.isFinite(raw.duckDb) ? { duckDb: raw.duckDb } : {}),
      ...(typeof raw.duckAttackMs === 'number' && Number.isFinite(raw.duckAttackMs)
        ? { duckAttackMs: raw.duckAttackMs }
        : {}),
      ...(typeof raw.duckReleaseMs === 'number' && Number.isFinite(raw.duckReleaseMs)
        ? { duckReleaseMs: raw.duckReleaseMs }
        : {}),
      ...(effects.length ? { effects } : {}),
      ...(raw.transform !== undefined ? { transform: sanitizeTransformInput(raw.transform) } : {}),
      ...(raw.filters !== undefined ? { filters: sanitizeFiltersInput(raw.filters) } : {}),
      ...(raw.mask !== undefined ? { mask: sanitizeMaskInput(raw.mask) } : {}),
      ...(raw.keyframes !== undefined ? { keyframes: sanitizeKeyframesInput(raw.keyframes) } : {}),
      ...(typeof raw.posterizeFps === 'number' && raw.posterizeFps > 0
        ? { posterizeFps: Math.max(1, Math.min(30, Math.round(raw.posterizeFps))) }
        : {}),
      ...(typeof raw.backgroundFill === 'boolean' ? { backgroundFill: raw.backgroundFill } : {}),
      ...(raw.backgroundFillMode === 'blur' || raw.backgroundFillMode === 'solid'
        ? { backgroundFillMode: raw.backgroundFillMode as 'blur' | 'solid' }
        : {}),
      ...(typeof raw.backgroundFillColor === 'string' && raw.backgroundFillColor.trim()
        ? { backgroundFillColor: raw.backgroundFillColor.trim() }
        : {}),
      ...(typeof raw.backgroundFillStrength === 'number'
        ? { backgroundFillStrength: Math.max(0, Math.min(100, raw.backgroundFillStrength)) }
        : {}),
      ...(Array.isArray(raw.transcript) && sanitizeTranscriptWords(raw.transcript)
        ? { transcript: sanitizeTranscriptWords(raw.transcript) }
        : {}),
      ...(typeof raw.transcriptStale === 'boolean' ? { transcriptStale: raw.transcriptStale } : {}),
      ...(typeof raw.transcriptGenerationId === 'string'
        ? { transcriptGenerationId: raw.transcriptGenerationId }
        : {}),
    };

    // Motion Graphic (explainer kit)
    if (typeStr === 'motion-graphic') {
      const tplRef = String(raw.templateId ?? raw.assetId ?? '').replace(/^library:motion-graphic:/, '');
      const tpl = EXPLAINER_TEMPLATE_CATALOG.find(
        (t) => t.id === tplRef || t.id.endsWith(tplRef) || t.name === tplRef,
      );
      const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : tpl?.durationInFrames ?? 150;
      if (ripple) this.applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
      return {
        ...baseCommon,
        name: typeof raw.name === 'string' ? raw.name : tpl?.name ?? '动效卡片',
        kind: 'motion-graphic',
        durationInFrames: dur,
        templateId: tpl?.id ?? tplRef,
        width: tpl?.width ?? timeline.width,
        height: tpl?.height ?? timeline.height,
        props: {
          ...(tpl ? structuredClone(tpl.defaultProps) : {}),
          ...(isRecord(raw.props) ? raw.props : {}),
        },
      };
    }

    // Authored Text
    if (typeStr === 'text') {
      const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 4);
      const propKeys = [
        'text', 'fontFamily', 'fontSize', 'color', 'fontWeight', 'align', 'anchor',
        'textStylePreset', 'entrance', 'exit', 'backgroundColor', 'backgroundOpacity',
        'backgroundPaddingX', 'backgroundPaddingY', 'backgroundRadius',
        'accentBarPosition', 'accentBarColor', 'accentBarWidth',
        'shadowEnabled', 'shadowColor', 'shadowOpacity', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY',
        'strokeColor', 'strokeWidth', 'strikeAnimated', 'strikeColor', 'strikeThickness', 'strikeStartSec', 'strikeDurationSec',
        'highlightAnimated', 'highlightColor', 'highlightOpacity', 'highlightHeightPct', 'highlightStartSec', 'highlightDurationSec',
        'underlineMode', 'underlineColor', 'underlineThickness', 'underlineOffsetPx', 'underlineLineTimesSec', 'underlineDurationSec',
        'layerShadowEnabled', 'layerShadowColor', 'layerShadowOpacity', 'layerShadowBlur', 'layerShadowOffsetX', 'layerShadowOffsetY',
        'layerOutlineEnabled', 'layerOutlineStyle', 'layerOutlineColor', 'layerOutlineWidth', 'layerOutlineOpacity',
      ];
      const inlineProps: Record<string, unknown> = {};
      for (const k of propKeys) {
        if (raw[k] !== undefined) inlineProps[k] = raw[k];
      }
      const props = expandItemProps('text', { ...inlineProps, ...(isRecord(raw.props) ? raw.props : {}) });
      if (ripple) this.applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
      return {
        ...baseCommon,
        name: typeof raw.name === 'string' ? raw.name : formatTextClipName(props.text),
        kind: 'text',
        durationInFrames: dur,
        props,
      };
    }

    // Authored Solid / Paper Background
    if (typeStr === 'solid') {
      const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 5);
      const propKeys = [
        'color', 'paperPreset', 'paperCenterColor', 'paperMidColor', 'paperEdgeColor',
        'paperLineColor', 'paperGrain', 'paperVignette', 'paperAccentLine',
        'gradientColors', 'gradientAngle',
      ];
      const inlineProps: Record<string, unknown> = {};
      for (const k of propKeys) {
        if (raw[k] !== undefined) inlineProps[k] = raw[k];
      }
      const props = expandItemProps('solid', { ...inlineProps, ...(isRecord(raw.props) ? raw.props : {}) });
      if (ripple) this.applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
      return {
        ...baseCommon,
        name: typeof raw.name === 'string' ? raw.name : String(props.paperPreset ?? '纯色/纸张底板'),
        kind: 'solid',
        durationInFrames: dur,
        props,
      };
    }

    // Authored Vector Shape
    if (typeStr === 'shape') {
      const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 4);
      const inlineProps: Record<string, unknown> = {};
      for (const k of [
        'shapeKind', 'x1', 'y1', 'x2', 'y2', 'x', 'y', 'width', 'height', 'color', 'strokeWidth',
        'dashPattern', 'opacity', 'cornerRadius', 'fillColor', 'fillOpacity', 'arrowHeadSize',
        'bidirectional', 'direction', 'branchCount', 'branchStyle', 'pathPoints', 'pathSmooth',
        'showEndArrow', 'showHeadDot', 'drawDurationSec', 'drawStartSec',
      ]) {
        if (raw[k] !== undefined) inlineProps[k] = raw[k];
      }
      const props = expandItemProps('shape', { shapeKind: 'arrow', ...inlineProps, ...(isRecord(raw.props) ? raw.props : {}) });
      if (ripple) this.applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
      return {
        ...baseCommon,
        name: typeof raw.name === 'string' ? raw.name : `矢量图形 (${String(props.shapeKind ?? 'shape')})`,
        kind: 'shape',
        durationInFrames: dur,
        props,
      };
    }

    // Virtual Camera Rig
    if (typeStr === 'camera') {
      const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 5);
      const presetId = typeof raw.cameraPreset === 'string' ? raw.cameraPreset : 'static';
      const preset = CAMERA_PRESETS[presetId] ?? CAMERA_PRESETS.static!;
      const presetKf = preset.buildKeyframes(dur);
      const kf = raw.keyframes !== undefined ? sanitizeKeyframesInput(raw.keyframes) : presetKf;
      const scope = raw.cameraScope === 'all-below' || raw.cameraScope === 'bound' ? raw.cameraScope : preset.defaultScope;
      if (ripple) this.applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
      return {
        ...baseCommon,
        name: typeof raw.name === 'string' ? raw.name : preset.label,
        kind: 'camera',
        durationInFrames: dur,
        ...(kf ? { keyframes: kf } : {}),
        props: {
          cameraPreset: preset.id,
          cameraScope: scope,
          ...(isRecord(raw.props) ? raw.props : {}),
        },
      };
    }

    // Mosaic Region
    if (typeStr === 'mosaic') {
      const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 3);
      return {
        ...baseCommon,
        name: typeof raw.name === 'string' ? raw.name : '马赛克遮挡',
        kind: 'mosaic',
        durationInFrames: dur,
        mosaic: {
          shape: raw.shape === 'ellipse' ? 'ellipse' : 'rectangle',
          centerX: typeof raw.centerX === 'number' ? raw.centerX : 0.5,
          centerY: typeof raw.centerY === 'number' ? raw.centerY : 0.5,
          width: typeof raw.width === 'number' ? raw.width : 0.25,
          height: typeof raw.height === 'number' ? raw.height : 0.25,
          strength: typeof raw.strength === 'number' ? raw.strength : 20,
          feather: typeof raw.feather === 'number' ? raw.feather : 4,
          opacity: typeof raw.opacity === 'number' ? raw.opacity : 1,
        },
      };
    }

    // Nested Sequence / Compound Clip
    if (typeStr === 'sequence') {
      const refTlId = typeof raw.timelineId === 'string' ? raw.timelineId.trim() : '';
      if (!refTlId) {
        throw new Error('添加 "sequence" 片段需要提供有效的 timelineId。');
      }
      const childTl = resolveTimelineByIdOrPrefix(doc, refTlId);
      if (detectTimelineCycle(doc, timeline.id, childTl.id)) {
        throw new Error(`循环嵌套错误：不能将 "${childTl.id}" 插入 "${timeline.id}"。`);
      }
      const rawSrcIn = raw.srcInFrame ?? raw.sourceStartFrame;
      const srcInFrame =
        typeof rawSrcIn === 'number' && Number.isFinite(rawSrcIn)
          ? Math.max(0, Math.round(rawSrcIn))
          : 0;
      const childDur = timelineDurationFrames(childTl);
      const srcDur =
        typeof raw.sourceDurationInFrames === 'number' && Number.isFinite(raw.sourceDurationInFrames)
          ? Math.max(1, Math.round(raw.sourceDurationInFrames))
          : Math.max(1, childDur - srcInFrame);
      const rate = typeof (raw.speed ?? raw.playbackRate) === 'number'
        ? Math.max(0.1, Math.min(8, Number(raw.speed ?? raw.playbackRate)))
        : 1;
      const dur =
        typeof raw.durationInFrames === 'number' && Number.isFinite(raw.durationInFrames)
          ? Math.max(1, Math.round(raw.durationInFrames))
          : Math.max(1, Math.round(srcDur / rate));
      if (ripple) this.applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
      return {
        ...baseCommon,
        name: typeof raw.name === 'string' ? raw.name : childTl.name,
        kind: 'sequence',
        durationInFrames: dur,
        timelineId: childTl.id,
        srcInFrame,
        sourceDurationInFrames: srcDur,
        playbackRate: rate,
        ...(isRecord(raw.props) ? { props: expandItemProps('sequence', raw.props) } : {}),
      };
    }

    // Pool Media or Bundled Sound (video/image/gif/svg/audio)
    const assetRef = String(raw.assetId ?? '');
    let asset: MediaAsset | undefined;
    if (/^library:(?:sound|bgm|sfx):/.test(assetRef)) {
      const sndName = assetRef.replace(/^library:(?:sound|bgm|sfx):/, '');
      const bundled = listBundledAudioFiles().find((b) => b.name === sndName || b.id === assetRef);
      if (!bundled) throw new Error(`找不到内置音效 "${assetRef}"。`);
      asset = Object.values(doc.media).find(
        (a) => a.kind === 'audio' && a.src === bundled.path,
      );
      if (!asset) {
        const importedRes = await this.importLocalPathsIntoDoc(doc, [bundled.path]).catch(() => null);
        asset = importedRes?.imported?.[0];
      }
      if (!asset) {
        const aid = `asset-${randomUUID().slice(0, 8)}`;
        asset = {
          id: aid,
          name: bundled.name,
          kind: 'audio',
          src: bundled.path,
          durationInFrames: Math.round(timeline.fps * 10),
          hasAudio: true,
        };
        doc.media[aid] = asset;
      }
    } else if (assetRef) {
      asset = resolveAssetByIdOrPrefix(doc, assetRef);
    }

    const src = asset?.src ?? (typeof raw.src === 'string' ? raw.src : undefined);
    if (!src) throw new Error(`添加 "${typeStr}" 片段需要提供有效的 assetId 或 src。`);

    const assetFps = asset?.fps ?? timeline.fps;
    const rawSrcIn = raw.srcInFrame ?? raw.sourceStartFrame;
    const srcInFrame =
      typeof rawSrcIn === 'number' && Number.isFinite(rawSrcIn)
        ? Math.max(0, Math.round(rawSrcIn))
        : typeof raw.sourceStartMs === 'number'
          ? Math.max(0, Math.round((raw.sourceStartMs / 1000) * assetFps))
          : 0;
    const srcDur =
      typeof raw.sourceDurationInFrames === 'number'
        ? Math.max(1, Math.round(raw.sourceDurationInFrames))
        : typeof raw.sourceEndMs === 'number' && typeof raw.sourceStartMs === 'number'
          ? Math.max(1, Math.round(((raw.sourceEndMs - raw.sourceStartMs) / 1000) * assetFps))
          : asset?.durationInFrames ?? Math.round(timeline.fps * 5);
    const rate = typeof (raw.speed ?? raw.playbackRate) === 'number'
      ? Math.max(0.1, Math.min(8, Number(raw.speed ?? raw.playbackRate)))
      : 1;
    const dur =
      typeof raw.durationInFrames === 'number'
        ? Math.max(1, Math.round(raw.durationInFrames))
        : Math.max(1, Math.round(srcDur / rate));

    if (ripple) this.applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);

    const resolvedKind: TimelineItemKind =
      typeStr ||
      (asset?.kind === 'video' || asset?.kind === 'image' || asset?.kind === 'gif' || asset?.kind === 'svg' || asset?.kind === 'audio'
        ? asset.kind
        : 'video');

    return {
      ...baseCommon,
      name: typeof raw.name === 'string' ? raw.name : asset?.name ?? resolvedKind,
      kind: resolvedKind,
      durationInFrames: dur,
      src,
      ...(asset ? { sourceAssetId: asset.id, sourceFilename: asset.sourceFilename, originalFilePath: asset.originalFilePath } : {}),
      srcInFrame,
      sourceDurationInFrames: srcDur,
      playbackRate: rate,
      ...(asset?.width ? { width: asset.width } : {}),
      ...(asset?.height ? { height: asset.height } : {}),
      ...(isRecord(raw.props) ? { props: expandItemProps(resolvedKind, raw.props) } : {}),
    };
  }

  // ── M2 Multicam Sync & Script-Mapped Rough Cut ──────────────────────────────

  private async handleSyncMulticam(
    doc: ProjectDoc,
    timeline: TimelineDoc,
    args: Record<string, unknown>,
    applyOffsets: boolean,
  ): Promise<MulticamSyncResult> {
    const rawIds = Array.isArray(args.itemIds)
      ? args.itemIds.map((x) => String(x).trim()).filter(Boolean)
      : [];
    if (rawIds.length < 2) {
      throw new Error('sync_multicam 至少需要 2 个片段 ID (itemIds)。');
    }

    const items: TimelineItem[] = [];
    const seen = new Set<string>();
    for (const id of rawIds) {
      const item = resolveItemByIdOrPrefix(timeline, id);
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
    if (items.length < 2) {
      throw new Error('sync_multicam 至少需要 2 个不重复的片段。');
    }

    const refItem =
      typeof args.referenceItemId === 'string' && args.referenceItemId.trim()
        ? resolveItemByIdOrPrefix(timeline, args.referenceItemId)
        : items[0]!;
    if (!seen.has(refItem.id)) {
      items.unshift(refItem);
      seen.add(refItem.id);
    }

    const requestedMethod = (typeof args.method === 'string' ? args.method : 'auto') as MulticamSyncMethod;
    const fps = Math.max(1, timeline.fps || 30);

    const readClock = (
      item: TimelineItem,
      kind: 'sourceTimecode' | 'captureClock',
    ): SourceClockMetadata | undefined => {
      const asset = item.sourceAssetId ? doc.media[item.sourceAssetId] : undefined;
      const fromAsset = asset?.[kind];
      if (fromAsset && Number.isFinite(fromAsset.frameCount) && fromAsset.frameRate?.numerator > 0 && fromAsset.frameRate?.denominator > 0) {
        return fromAsset;
      }
      const fromProps = isRecord(item.props?.[kind]) ? (item.props?.[kind] as unknown as SourceClockMetadata) : undefined;
      if (fromProps && Number.isFinite(fromProps.frameCount) && fromProps.frameRate?.numerator > 0 && fromProps.frameRate?.denominator > 0) {
        return fromProps;
      }
      return undefined;
    };

    const clockToSec = (item: TimelineItem, clock: SourceClockMetadata): number => {
      const baseSec = clock.frameCount * (clock.frameRate.denominator / clock.frameRate.numerator);
      const inSec = (item.srcInFrame ?? 0) / fps;
      return baseSec + inSec;
    };

    let resolvedMethod: 'source-timecode' | 'capture-clock' | 'audio';
    if (requestedMethod === 'source-timecode' || requestedMethod === 'capture-clock' || requestedMethod === 'audio') {
      resolvedMethod = requestedMethod;
    } else {
      const allHaveTc = items.every((it) => Boolean(readClock(it, 'sourceTimecode')));
      const allHaveCapture = items.every((it) => Boolean(readClock(it, 'captureClock')));
      resolvedMethod = allHaveTc ? 'source-timecode' : allHaveCapture ? 'capture-clock' : 'audio';
    }

    const rawAligned: Array<{
      item: TimelineItem;
      lagSeconds: number;
      rawStartFrame: number;
      confidence: number;
      method: 'source-timecode' | 'capture-clock' | 'audio';
    }> = [];

    if (resolvedMethod === 'source-timecode' || resolvedMethod === 'capture-clock') {
      const clockKey = resolvedMethod === 'source-timecode' ? 'sourceTimecode' : 'captureClock';
      const refClock = readClock(refItem, clockKey);
      if (!refClock) {
        throw new Error(`参考片段 "${refItem.id}" 缺少 ${resolvedMethod} 元数据。`);
      }
      const refClockSec = clockToSec(refItem, refClock);

      for (const item of items) {
        if (item.id === refItem.id) {
          rawAligned.push({
            item,
            lagSeconds: 0,
            rawStartFrame: refItem.startFrame,
            confidence: 1,
            method: resolvedMethod,
          });
          continue;
        }
        const clk = readClock(item, clockKey);
        if (!clk) {
          throw new Error(`片段 "${item.id}" 缺少 ${resolvedMethod} 元数据。`);
        }
        const lagSec = clockToSec(item, clk) - refClockSec;
        rawAligned.push({
          item,
          lagSeconds: lagSec,
          rawStartFrame: Math.round(refItem.startFrame + lagSec * fps),
          confidence: 1,
          method: resolvedMethod,
        });
      }
    } else {
      // Audio cross-correlation
      const maxLagSec = Math.max(0.5, Math.min(120, typeof args.maxLagSec === 'number' && Number.isFinite(args.maxLagSec) ? args.maxLagSec : 15));
      const sampleRate = 8000;
      const hw = await probeHwPolicy();
      const pcmByItemId = new Map<string, Float32Array>();

      for (const item of items) {
        const asset = item.sourceAssetId ? doc.media[item.sourceAssetId] : undefined;
        const srcPath = asset?.src ?? item.src;
        if (!srcPath || !existsSync(srcPath)) {
          throw new Error(`片段 "${item.id}" 的媒体文件不存在，无法进行音频波形同步。`);
        }
        const startSec = Math.max(0, (item.srcInFrame ?? 0) / fps);
        const durSec = Math.max(0.5, Math.min(90, item.durationInFrames / fps));
        const pcm = await extractMonoPcmForSync(hw.ffmpegPath, srcPath, startSec, durSec, sampleRate);
        if (pcm.length === 0) {
          throw new Error(`片段 "${item.id}" 未检测到有效音频波形，无法进行音频同步。`);
        }
        pcmByItemId.set(item.id, pcm);
      }

      const refPcm = pcmByItemId.get(refItem.id)!;
      const maxLagSamples = Math.max(1, Math.round(maxLagSec * sampleRate));

      for (const item of items) {
        if (item.id === refItem.id) {
          rawAligned.push({
            item,
            lagSeconds: 0,
            rawStartFrame: refItem.startFrame,
            confidence: 1,
            method: 'audio',
          });
          continue;
        }
        const targetPcm = pcmByItemId.get(item.id)!;
        const { lagSamples, confidence } = computeNormalizedCrossCorrelationLag(
          refPcm,
          targetPcm,
          maxLagSamples,
        );
        const lagSec = lagSamples / sampleRate;
        rawAligned.push({
          item,
          lagSeconds: lagSec,
          rawStartFrame: Math.round(refItem.startFrame + lagSec * fps),
          confidence,
          method: 'audio',
        });
      }
    }

    const minRawStart = Math.min(...rawAligned.map((entry) => entry.rawStartFrame));
    const shiftNonNeg = minRawStart < 0 ? -minRawStart : 0;

    const alignedItems: MulticamSyncAlignedItem[] = rawAligned.map((entry) => {
      const alignedStartFrame = entry.rawStartFrame + shiftNonNeg;
      const previousStartFrame = entry.item.startFrame;
      return {
        itemId: entry.item.id,
        trackId: entry.item.track,
        offsetFrames: alignedStartFrame - previousStartFrame,
        lagSeconds: Number(((alignedStartFrame - refItem.startFrame - shiftNonNeg) / fps).toFixed(4)),
        confidence: Number(entry.confidence.toFixed(4)),
        method: entry.method,
        previousStartFrame,
        alignedStartFrame,
      };
    });

    if (applyOffsets) {
      for (const aligned of alignedItems) {
        const item = timeline.items[aligned.itemId];
        if (!item) continue;
        if (item.startFrame !== aligned.alignedStartFrame) {
          this.assertTrackUnlocked(timeline, item.track);
          item.startFrame = aligned.alignedStartFrame;
        }
        if (typeof args.multicamGroupId === 'string' && args.multicamGroupId.trim()) {
          item.multicamGroupId = args.multicamGroupId.trim();
        }
      }
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
    }

    return {
      ok: true,
      projectId: doc.id,
      timelineId: timeline.id,
      referenceItemId: refItem.id,
      method: resolvedMethod,
      alignedItems,
      applied: applyOffsets,
      message: applyOffsets
        ? `已按 ${resolvedMethod} 对齐 ${alignedItems.length} 个机位片段`
        : `已完成 ${resolvedMethod} 同步偏移预演（未写入时间轴）`,
    };
  }

  private handleApplyScriptRoughCut(
    doc: ProjectDoc,
    timeline: TimelineDoc,
    args: Record<string, unknown>,
    apply: boolean,
  ): {
    ok: boolean;
    applied: boolean;
    plan: ScriptRoughCutPlan;
    createdItemIds?: string[];
    items?: TimelineItem[];
  } {
    const fps = Math.max(1, timeline.fps || 30);
    const providedPlan = isRecord(args.plan) ? (args.plan as unknown as ScriptRoughCutPlan) : null;
    const rawTargetTrack =
      args.targetTrackId !== undefined
        ? String(args.targetTrackId)
        : args.trackId !== undefined
          ? String(args.trackId)
          : args.track !== undefined
            ? String(args.track)
            : providedPlan && providedPlan.targetTrackId !== undefined
              ? String(providedPlan.targetTrackId)
              : (timeline.interaction?.mainTrackId ?? 'V1');

    // R1.6: strictly resolve existing track, never auto-create
    const targetTrackId = resolveTrackId(timeline, rawTargetTrack);

    let plan: ScriptRoughCutPlan;
    if (providedPlan && Array.isArray(providedPlan.segments)) {
      plan = {
        projectId: doc.id,
        timelineId: timeline.id,
        targetTrackId,
        fps,
        segments: providedPlan.segments.map((seg, idx) => ({
          ...seg,
          segmentIndex: typeof seg.segmentIndex === 'number' ? seg.segmentIndex : idx,
          srcInFrame: Math.max(0, Math.round(seg.srcInFrame || 0)),
          srcOutFrame: Math.max(1, Math.round(seg.srcOutFrame || Math.max(1, seg.durationInFrames || 1))),
          durationInFrames: Math.max(1, Math.round(seg.durationInFrames || 1)),
        })),
        unmatchedLines: Array.isArray(providedPlan.unmatchedLines)
          ? providedPlan.unmatchedLines.map(String)
          : [],
        totalDurationInFrames: 0,
      };
      plan.totalDurationInFrames = plan.segments.reduce((s, seg) => s + seg.durationInFrames, 0);
    } else {
      const rawLines = Array.isArray(args.lines)
        ? args.lines.map((l) => String(l).trim()).filter(Boolean)
        : String(args.scriptText ?? args.script ?? '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
      if (rawLines.length === 0) {
        throw new Error('apply_script_rough_cut 需要非空 scriptText / lines 或 plan。');
      }
      plan = buildScriptRoughCutPlanFromDoc(doc, timeline, rawLines, targetTrackId);
    }

    if (!apply) {
      return { ok: true, applied: false, plan };
    }

    this.assertTrackUnlocked(timeline, targetTrackId);

    if (args.replaceTrack === true) {
      for (const [id, item] of Object.entries(timeline.items)) {
        if (item.track === targetTrackId) {
          delete timeline.items[id];
        }
      }
      for (const [trId, tr] of Object.entries(timeline.transitions)) {
        if (tr.trackId === targetTrackId) {
          delete timeline.transitions[trId];
        }
      }
    }

    let cursor =
      typeof args.startFrame === 'number' && Number.isFinite(args.startFrame)
        ? Math.max(0, Math.round(args.startFrame))
        : trackAppendFrame(timeline, targetTrackId);

    const createdItems: TimelineItem[] = [];
    for (const seg of plan.segments) {
      const sourceItem = seg.matchedItemId ? timeline.items[seg.matchedItemId] : undefined;
      const asset =
        (seg.matchedAssetId ? doc.media[seg.matchedAssetId] : undefined) ??
        (sourceItem?.sourceAssetId ? doc.media[sourceItem.sourceAssetId] : undefined);

      const src = asset?.src ?? sourceItem?.src;
      if (!src) continue;

      const targetKind: TimelineItemKind =
        trackKindOf(timeline, targetTrackId) === 'audio'
          ? 'audio'
          : asset?.kind === 'video' || asset?.kind === 'image' || asset?.kind === 'gif' || asset?.kind === 'svg' || asset?.kind === 'audio'
            ? asset.kind
            : sourceItem?.kind ?? 'video';
      this.assertTrackKindCompatible(timeline, targetTrackId, targetKind);

      const srcDur = asset?.durationInFrames ?? sourceItem?.sourceDurationInFrames ?? Math.max(1, seg.srcOutFrame);
      const clampedIn = Math.max(0, Math.min(Math.max(0, srcDur - 1), Math.round(seg.srcInFrame)));
      const dur = Math.max(1, Math.round(seg.durationInFrames));
      const allWords = sourceItem?.transcript ?? asset?.transcript;
      const startMs = (clampedIn / fps) * 1000;
      const endMs = ((clampedIn + dur) / fps) * 1000;
      const slicedWords = Array.isArray(allWords)
        ? allWords.filter((w) => !w.deleted && w.end > startMs && w.start < endMs)
        : undefined;

      const newId = `item-${randomUUID().slice(0, 8)}`;
      const newItem: TimelineItem = {
        id: newId,
        track: targetTrackId,
        startFrame: cursor,
        durationInFrames: dur,
        name: seg.scriptText.slice(0, 28) || asset?.name || sourceItem?.name || targetKind,
        kind: targetKind,
        src,
        ...(asset
          ? {
              sourceAssetId: asset.id,
              sourceFilename: asset.sourceFilename,
              originalFilePath: asset.originalFilePath,
            }
          : sourceItem
            ? {
                ...(sourceItem.sourceAssetId ? { sourceAssetId: sourceItem.sourceAssetId } : {}),
                ...(sourceItem.sourceFilename ? { sourceFilename: sourceItem.sourceFilename } : {}),
                ...(sourceItem.originalFilePath ? { originalFilePath: sourceItem.originalFilePath } : {}),
              }
            : {}),
        srcInFrame: clampedIn,
        sourceDurationInFrames: srcDur,
        playbackRate: 1,
        ...(asset?.width ? { width: asset.width } : sourceItem?.width ? { width: sourceItem.width } : {}),
        ...(asset?.height ? { height: asset.height } : sourceItem?.height ? { height: sourceItem.height } : {}),
        ...(slicedWords && slicedWords.length > 0 ? { transcript: slicedWords } : {}),
      };

      timeline.items[newId] = newItem;
      createdItems.push(newItem);
      cursor += dur;
    }

    doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
    return {
      ok: true,
      applied: true,
      plan,
      createdItemIds: createdItems.map((it) => it.id),
      items: createdItems,
    };
  }
}

type TransitionItemKindDirection = 'left' | 'right' | 'up' | 'down';

// ── Audio Cross-Correlation Helpers for Multicam Sync ────────────────────────

async function extractMonoPcmForSync(
  ffmpegPath: string,
  srcPath: string,
  startSec: number,
  durationSec: number,
  sampleRate: number,
): Promise<Float32Array> {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    ...(startSec > 0 ? ['-ss', startSec.toFixed(4)] : []),
    '-t',
    durationSec.toFixed(4),
    '-i',
    srcPath,
    '-vn',
    '-sn',
    '-dn',
    '-ac',
    '1',
    '-ar',
    String(sampleRate),
    '-f',
    'f32le',
    '-acodec',
    'pcm_f32le',
    'pipe:1',
  ];

  const rawBuf = await new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    proc.stdout.on('data', (c: Buffer) => chunks.push(c));
    proc.stderr.on('data', (c: Buffer) => {
      if (errChunks.reduce((s, b) => s + b.length, 0) < 4096) errChunks.push(c);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      const merged = Buffer.concat(chunks);
      if (code !== 0 && merged.length === 0) {
        reject(new Error(`提取多机位同步音频失败 (${code}): ${Buffer.concat(errChunks).toString('utf8')}`));
        return;
      }
      resolve(merged);
    });
  });

  const count = Math.floor(rawBuf.length / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = rawBuf.readFloatLE(i * 4);
  }
  return out;
}

function radix2Fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      const ti = im[i]!;
      re[i] = re[j]!;
      im[i] = im[j]!;
      re[j] = tr;
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((2 * Math.PI) / len) * (inverse ? 1 : -1);
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j]!;
        const uIm = im[i + j]!;
        const vIdx = i + j + half;
        const vRe = re[vIdx]! * wRe - im[vIdx]! * wIm;
        const vIm = re[vIdx]! * wIm + im[vIdx]! * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[vIdx] = uRe - vRe;
        im[vIdx] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    for (let i = 0; i < n; i += 1) {
      re[i] = re[i]! / n;
      im[i] = im[i]! / n;
    }
  }
}

export function computeNormalizedCrossCorrelationLag(
  refSignal: Float32Array,
  targetSignal: Float32Array,
  maxLagSamples: number,
): { lagSamples: number; confidence: number } {
  const lenA = refSignal.length;
  const lenB = targetSignal.length;
  if (lenA === 0 || lenB === 0) {
    return { lagSamples: 0, confidence: 0 };
  }

  let meanA = 0;
  for (let i = 0; i < lenA; i += 1) meanA += refSignal[i]!;
  meanA /= lenA;

  let meanB = 0;
  for (let i = 0; i < lenB; i += 1) meanB += targetSignal[i]!;
  meanB /= lenB;

  let fftSize = 1;
  while (fftSize < lenA + lenB) fftSize <<= 1;

  const aRe = new Float64Array(fftSize);
  const aIm = new Float64Array(fftSize);
  const bRe = new Float64Array(fftSize);
  const bIm = new Float64Array(fftSize);

  const prefixSqA = new Float64Array(lenA + 1);
  const prefixSqB = new Float64Array(lenB + 1);

  for (let i = 0; i < lenA; i += 1) {
    const v = refSignal[i]! - meanA;
    aRe[i] = v;
    prefixSqA[i + 1] = prefixSqA[i]! + v * v;
  }
  for (let i = 0; i < lenB; i += 1) {
    const v = targetSignal[i]! - meanB;
    bRe[i] = v;
    prefixSqB[i + 1] = prefixSqB[i]! + v * v;
  }

  radix2Fft(aRe, aIm, false);
  radix2Fft(bRe, bIm, false);

  const cRe = new Float64Array(fftSize);
  const cIm = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i += 1) {
    // A * conj(B) => IFFT[k] = sum_n a[n] * b[n - k]
    cRe[i] = aRe[i]! * bRe[i]! + aIm[i]! * bIm[i]!;
    cIm[i] = aIm[i]! * bRe[i]! - aRe[i]! * bIm[i]!;
  }
  radix2Fft(cRe, cIm, true);

  const minLag = Math.max(-(lenB - 1), -Math.abs(maxLagSamples));
  const maxLag = Math.min(lenA - 1, Math.abs(maxLagSamples));
  const minOverlap = Math.max(16, Math.floor(Math.min(lenA, lenB) * 0.1));

  let bestLag = 0;
  let bestNcc = -1;

  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const startA = Math.max(0, lag);
    const endA = Math.min(lenA, lenB + lag);
    const overlap = endA - startA;
    if (overlap < minOverlap) continue;
    const startB = startA - lag;
    const endB = startB + overlap;

    const eA = prefixSqA[endA]! - prefixSqA[startA]!;
    const eB = prefixSqB[endB]! - prefixSqB[startB]!;
    const denom = Math.sqrt(eA * eB);
    if (denom <= 1e-9) continue;

    const idx = lag >= 0 ? lag : fftSize + lag;
    const ncc = cRe[idx]! / denom;
    if (ncc > bestNcc) {
      bestNcc = ncc;
      bestLag = lag;
    }
  }

  return {
    lagSamples: bestLag,
    confidence: Math.max(0, Math.min(1, bestNcc)),
  };
}

// ── Script-Mapped Rough Cut Matcher ──────────────────────────────────────────

function normalizeScriptMatchText(raw: string): string {
  return raw
    .replace(/^\s*(?:\d+[.)、:：]|[-*•]|\[[^\]]+\]|【[^】]+】)\s*/u, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function buildCharBigrams(norm: string): Map<string, number> {
  const map = new Map<string, number>();
  if (!norm) return map;
  if (norm.length === 1) {
    map.set(norm, 1);
    return map;
  }
  for (let i = 0; i < norm.length - 1; i += 1) {
    const bg = norm.slice(i, i + 2);
    map.set(bg, (map.get(bg) ?? 0) + 1);
  }
  return map;
}

function computeTextMatchScore(queryRaw: string, candidateRaw: string): number {
  const qNorm = normalizeScriptMatchText(queryRaw);
  const cNorm = normalizeScriptMatchText(candidateRaw);
  if (!qNorm || !cNorm) return 0;

  if (qNorm === cNorm) return 1;
  if (qNorm.length >= 3 && (cNorm.includes(qNorm) || qNorm.includes(cNorm))) {
    const ratio = Math.min(qNorm.length, cNorm.length) / Math.max(qNorm.length, cNorm.length);
    return Math.max(0.75, 0.72 + 0.28 * ratio);
  }

  const qBg = buildCharBigrams(qNorm);
  const cBg = buildCharBigrams(cNorm);
  let overlapBg = 0;
  let totalQ = 0;
  let totalC = 0;
  for (const cnt of qBg.values()) totalQ += cnt;
  for (const cnt of cBg.values()) totalC += cnt;
  for (const [bg, cnt] of qBg.entries()) {
    const cCnt = cBg.get(bg);
    if (cCnt) overlapBg += Math.min(cnt, cCnt);
  }
  const dice = totalQ + totalC > 0 ? (2 * overlapBg) / (totalQ + totalC) : 0;

  // Character/token recall for short Chinese/English phrases
  const qChars = new Set([...qNorm]);
  const cChars = new Set([...cNorm]);
  let charHits = 0;
  for (const ch of qChars) {
    if (cChars.has(ch)) charHits += 1;
  }
  const recall = qChars.size > 0 ? charHits / qChars.size : 0;

  return Math.min(1, 0.65 * dice + 0.35 * recall);
}

interface CandidateTranscriptSpan {
  matchedItemId?: string;
  matchedAssetId?: string;
  trackId?: string;
  srcInFrame: number;
  srcOutFrame: number;
  durationInFrames: number;
  text: string;
}

function collectCandidateTranscriptSpans(
  doc: ProjectDoc,
  timeline: TimelineDoc,
): CandidateTranscriptSpan[] {
  const fps = Math.max(1, timeline.fps || 30);
  const candidates: CandidateTranscriptSpan[] = [];

  const pushWordsSpans = (
    words: readonly TranscriptWord[],
    meta: { matchedItemId?: string; matchedAssetId?: string; trackId?: string; maxFrames: number },
  ) => {
    const active = words.filter((w) => !w.deleted && w.text.trim());
    if (!active.length) return;

    // 1. Phrase chunks split by pause/punctuation
    const phrases: TranscriptWord[][] = [];
    let cur: TranscriptWord[] = [];
    for (const w of active) {
      const prev = cur[cur.length - 1];
      if (prev && (w.start - prev.end >= 500 || cur.length >= 24)) {
        phrases.push(cur);
        cur = [];
      }
      cur.push(w);
      if (/[。！？；.!?;]$/.test(w.text.trim()) && cur.length >= 2) {
        phrases.push(cur);
        cur = [];
      }
    }
    if (cur.length) phrases.push(cur);

    for (const ph of phrases) {
      const startMs = ph[0]!.start;
      const endMs = Math.max(startMs + 80, ph[ph.length - 1]!.end);
      const srcIn = Math.max(0, Math.round((startMs / 1000) * fps));
      const srcOut = Math.max(srcIn + 1, Math.min(meta.maxFrames, Math.round((endMs / 1000) * fps)));
      candidates.push({
        ...(meta.matchedItemId ? { matchedItemId: meta.matchedItemId } : {}),
        ...(meta.matchedAssetId ? { matchedAssetId: meta.matchedAssetId } : {}),
        ...(meta.trackId ? { trackId: meta.trackId } : {}),
        srcInFrame: srcIn,
        srcOutFrame: srcOut,
        durationInFrames: Math.max(1, srcOut - srcIn),
        text: ph.map((w) => w.text).join(' ').trim(),
      });
    }

    // 2. Sliding word windows inside active transcript for fine sub-phrase matching
    const winSizes = [3, 6, 10];
    for (const win of winSizes) {
      if (active.length <= win) continue;
      for (let i = 0; i <= active.length - win; i += Math.max(1, Math.floor(win / 2))) {
        const slice = active.slice(i, i + win);
        const startMs = slice[0]!.start;
        const endMs = Math.max(startMs + 80, slice[slice.length - 1]!.end);
        const srcIn = Math.max(0, Math.round((startMs / 1000) * fps));
        const srcOut = Math.max(srcIn + 1, Math.min(meta.maxFrames, Math.round((endMs / 1000) * fps)));
        candidates.push({
          ...(meta.matchedItemId ? { matchedItemId: meta.matchedItemId } : {}),
          ...(meta.matchedAssetId ? { matchedAssetId: meta.matchedAssetId } : {}),
          ...(meta.trackId ? { trackId: meta.trackId } : {}),
          srcInFrame: srcIn,
          srcOutFrame: srcOut,
          durationInFrames: Math.max(1, srcOut - srcIn),
          text: slice.map((w) => w.text).join(' ').trim(),
        });
      }
    }
  };

  for (const item of Object.values(timeline.items)) {
    if (!Array.isArray(item.transcript) || item.transcript.length === 0) continue;
    const maxFrames = item.sourceDurationInFrames ?? Math.max(1, (item.srcInFrame ?? 0) + item.durationInFrames);
    pushWordsSpans(item.transcript, {
      matchedItemId: item.id,
      matchedAssetId: item.sourceAssetId,
      trackId: item.track,
      maxFrames,
    });
  }

  for (const asset of Object.values(doc.media)) {
    if (Array.isArray(asset.transcript) && asset.transcript.length > 0) {
      pushWordsSpans(asset.transcript, {
        matchedAssetId: asset.id,
        maxFrames: Math.max(1, asset.durationInFrames),
      });
    }
  }

  return candidates;
}

export function buildScriptRoughCutPlanFromDoc(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  rawLines: readonly string[],
  targetTrackId: string,
): ScriptRoughCutPlan {
  const fps = Math.max(1, timeline.fps || 30);
  const transcriptSpans = collectCandidateTranscriptSpans(doc, timeline);
  const assets = Object.values(doc.media).filter(
    (a) => a.kind === 'video' || a.kind === 'audio' || a.kind === 'image' || a.kind === 'gif' || a.kind === 'svg',
  );
  const items = Object.values(timeline.items).filter(
    (it) => Boolean(it.src) && (it.kind === 'video' || it.kind === 'audio' || it.kind === 'image' || it.kind === 'gif' || it.kind === 'svg'),
  );

  const segments: ScriptRoughCutSegment[] = [];
  const unmatchedLines: string[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!.trim();
    if (!line) continue;

    let bestSeg: ScriptRoughCutSegment | null = null;
    let bestScore = 0;

    for (const span of transcriptSpans) {
      const score = computeTextMatchScore(line, span.text);
      if (score > bestScore) {
        bestScore = score;
        bestSeg = {
          segmentIndex: i,
          scriptText: line,
          ...(span.matchedItemId ? { matchedItemId: span.matchedItemId } : {}),
          ...(span.matchedAssetId ? { matchedAssetId: span.matchedAssetId } : {}),
          ...(span.trackId ? { trackId: span.trackId } : {}),
          srcInFrame: span.srcInFrame,
          srcOutFrame: span.srcOutFrame,
          durationInFrames: span.durationInFrames,
          score: Number(score.toFixed(4)),
          matchedText: span.text,
        };
      }
    }

    if (bestScore < 0.24) {
      for (const asset of assets) {
        const label = [asset.name, asset.sourceFilename].filter(Boolean).join(' ');
        const score = computeTextMatchScore(line, label);
        if (score > bestScore) {
          bestScore = score;
          const dur = Math.max(1, asset.durationInFrames || Math.round(3 * fps));
          bestSeg = {
            segmentIndex: i,
            scriptText: line,
            matchedAssetId: asset.id,
            srcInFrame: 0,
            srcOutFrame: dur,
            durationInFrames: dur,
            score: Number(score.toFixed(4)),
            matchedText: asset.name,
          };
        }
      }

      for (const item of items) {
        const label = [item.name, item.sourceFilename].filter(Boolean).join(' ');
        const score = computeTextMatchScore(line, label);
        if (score > bestScore) {
          bestScore = score;
          const srcIn = item.srcInFrame ?? 0;
          const dur = Math.max(1, item.durationInFrames);
          bestSeg = {
            segmentIndex: i,
            scriptText: line,
            matchedItemId: item.id,
            ...(item.sourceAssetId ? { matchedAssetId: item.sourceAssetId } : {}),
            trackId: item.track,
            srcInFrame: srcIn,
            srcOutFrame: srcIn + dur,
            durationInFrames: dur,
            score: Number(score.toFixed(4)),
            matchedText: item.name,
          };
        }
      }
    }

    if (bestSeg && bestScore >= 0.24) {
      segments.push(bestSeg);
    } else {
      unmatchedLines.push(line);
    }
  }

  return {
    projectId: doc.id,
    timelineId: timeline.id,
    targetTrackId,
    fps,
    segments,
    unmatchedLines,
    totalDurationInFrames: segments.reduce((sum, s) => sum + s.durationInFrames, 0),
  };
}
