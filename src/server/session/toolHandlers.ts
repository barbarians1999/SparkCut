import { existsSync } from 'node:fs';
import path from 'node:path';
import { EXPLAINER_TEMPLATE_CATALOG } from '../../core/catalogs';
import {
  createExportRequiresUserConfirmError,
  type SessionOwner,
  type ToolCallContext,
} from '../../core/contracts';
import {
  createProject,
  deleteProject,
  duplicateProject,
  getProjectDir,
  isPidAlive,
  listProjects,
  listVersionSnapshots,
  readProject,
  readProjectLock,
  readTrashedProject,
  renameProject,
  restoreProject,
} from '../../core/projectStore';
import { timelineDurationFrames, trackKindOf } from '../../core/schema';
import type { CaptionsData, MediaAsset, ProjectDoc, TimelineDoc, TimelineItem } from '../../core/types';
import { importProjectPackage, type ProjectPackageScope } from '../../export/projectPackage';
import { probeMedia } from '../../media/ffprobe';
import { probeHwPolicy } from '../../platform/index';
import { readPackageVersion } from '../../platform/processUtils';
import {
  buildInspectDigest,
  collectCaptionWords,
  isRecord,
  listBundledAudioFiles,
  queryBuiltinLibrary,
  resolveAssetByIdOrPrefix,
  resolveItemByIdOrPrefix,
  resolveTimelineByIdOrPrefix,
  resolveTrackId,
  roundSeconds,
  searchAvailableFonts,
} from '../authoringHelpers';
import { authorizeExportRequest } from '../exportAuth';
import type {
  ExportCodec,
  ExportFormat,
  ExportHwPolicy,
  ExportResolution,
  HeadlessExportRunner,
} from '../HeadlessExportRunner';
import { ALL_MCP_TOOLS, searchToolCatalog } from '../toolCatalog';
import {
  handleAddAudio,
  handleAddMotionGraphic,
  handleEditCaptions,
  handleManageEffects,
  handleManageMarkers,
  handleSubmitShader,
  handleUpdateWatermark,
} from './effectsMarkersHandlers';
import type { InternalEditSession, SessionLockManager } from './lockManager';
import {
  collectFolderMediaFiles,
  executePreScannedAutoCommitImport,
  handleManageMediaPool,
  handleReplaceAsset,
  importLocalPathsIntoDoc,
  type MediaPoolImportContext,
} from './mediaPoolHandlers';
import { handleApplyScriptRoughCut, handleSyncMulticam } from './multicamRoughCut';
import {
  handleClearTimeline,
  handleDuplicateItem,
  handleEditItem,
  handleEditTimelineOps,
  handleMoveItem,
  handleRemoveItem,
  handleSetAspectRatio,
  handleSetItemTiming,
  handleSplitItem,
  handleUpdateItemProps,
} from './timelineOpsHandlers';
import { handleEditTrack, handleManageTimelines } from './trackHandlers';

export const KNOWN_TOOL_NAMES = new Set<string>([
  ...ALL_MCP_TOOLS.map((t) => t.name),
  'openchatcut_status',
  'manage_captions',
]);

export const LEGACY_TOOL_HINTS: Record<string, string> = {
  list_library_assets: 'browse_library',
  list_audio_assets: 'browse_library',
  search_assets: 'browse_library',
};

export interface ToolExecutionContext {
  readonly lockManager: SessionLockManager;
  readonly exportRunner: HeadlessExportRunner;
  readonly owner: SessionOwner;
  readonly callContext?: Partial<ToolCallContext>;
}

export interface ToolHandlerArgs {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly ctx: ToolExecutionContext;
  readonly doc?: ProjectDoc;
  readonly timeline?: TimelineDoc;
  readonly session?: InternalEditSession;
  readonly useUiHistory?: boolean;
}

export interface ToolHandlerEntry {
  readonly readOnly?: boolean | ((args: Record<string, unknown>) => boolean);
  readonly requiresLock?: boolean;
  readonly recordHistory?: boolean | ((args: Record<string, unknown>) => boolean);
  readonly preScanImport?: boolean;
  readonly run: (input: ToolHandlerArgs) => Promise<unknown> | unknown;
}

function getImportContext(lockManager: SessionLockManager): MediaPoolImportContext {
  return {
    dataDir: lockManager.dataDir,
    cacheDir: lockManager.cacheDir,
    onAssetsImported: lockManager.onAssetsImported,
  };
}

async function resolveDocAndTimeline(
  lockManager: SessionLockManager,
  args: Record<string, unknown>,
  existingDoc?: ProjectDoc,
  existingTimeline?: TimelineDoc,
): Promise<{ doc: ProjectDoc; timeline: TimelineDoc }> {
  if (existingDoc && existingTimeline) {
    return { doc: existingDoc, timeline: existingTimeline };
  }
  const doc = existingDoc ?? (await resolveDocOnly(lockManager, args));
  const timeline =
    existingTimeline ??
    resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
  return { doc, timeline };
}

async function resolveDocOnly(
  lockManager: SessionLockManager,
  args: Record<string, unknown>,
): Promise<ProjectDoc> {
  const pid = await lockManager.resolveProjectIdByRef(
    typeof args.projectId === 'string' ? args.projectId : undefined,
  );
  return lockManager.loadWorkingOrDiskDoc(
    pid,
    typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
  );
}

async function runStatusTool({ ctx }: ToolHandlerArgs): Promise<unknown> {
  const hw = await probeHwPolicy().catch(() => null);
  const projects = await listProjects({ dataDir: ctx.lockManager.dataDir });
  const activeProjectId = ctx.lockManager.getActiveProjectId();
  return {
    ok: true,
    app: 'zuoren-jiandao-2',
    version: readPackageVersion(),
    dataDir: ctx.lockManager.dataDir,
    activeProjectId,
    readOnlyTarget: ctx.lockManager.isReadOnlyTarget(),
    activeEditSessions: ctx.lockManager.getActiveDraftingSessions(),
    projectCount: projects.length,
    connectedProjectIds: activeProjectId ? [activeProjectId] : [],
    toolCount: searchToolCatalog({ limit: 100 }).length,
    hwPolicy: hw,
  };
}

function createPreviewFramesEntry(defaults: {
  count: number;
  format: 'png' | 'jpg' | 'jpeg';
  fullResolution: boolean;
  grid: boolean;
}): ToolHandlerEntry {
  return {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const pid =
        typeof args.projectFile === 'string' || args.latest === true
          ? (typeof args.projectId === 'string' ? args.projectId : undefined)
          : await ctx.lockManager.resolveProjectIdByRef(
              typeof args.projectId === 'string' ? args.projectId : undefined,
            );
      let resolvedPid = pid;
      if (!resolvedPid && args.latest === true) {
        const all = await listProjects({ dataDir: ctx.lockManager.dataDir });
        if (!all.length) throw new Error('没有找到任何工程。');
        resolvedPid = all[0]!.id;
      }
      const projectDoc = resolvedPid
        ? await ctx.lockManager.loadWorkingOrDiskDoc(
            resolvedPid,
            typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
          )
        : undefined;
      return ctx.exportRunner.renderFrames({
        projectId: resolvedPid,
        projectDoc,
        projectFile: typeof args.projectFile === 'string' ? args.projectFile : undefined,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        frames: Array.isArray(args.frames) ? args.frames.map(Number) : undefined,
        seconds: Array.isArray(args.seconds) ? args.seconds.map(Number) : undefined,
        fromSeconds: typeof args.fromSeconds === 'number' ? args.fromSeconds : undefined,
        toSeconds: typeof args.toSeconds === 'number' ? args.toSeconds : undefined,
        count: typeof args.count === 'number' ? args.count : defaults.count,
        format: typeof args.format === 'string' ? (args.format as 'png' | 'jpg' | 'jpeg') : defaults.format,
        fullResolution: typeof args.fullResolution === 'boolean' ? args.fullResolution : defaults.fullResolution,
        grid: typeof args.grid === 'boolean' ? args.grid : defaults.grid,
        outputDir: typeof args.outputDir === 'string' ? args.outputDir : undefined,
        forceCpu: args.forceCpu === true,
      });
    },
  };
}

function createExportEntry(isRenderJob: boolean): ToolHandlerEntry {
  return {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const authCtx: ToolCallContext = {
        owner: ctx.owner,
        exportApprovalToken:
          ctx.callContext?.exportApprovalToken ??
          (typeof args.exportApprovalToken === 'string' ? args.exportApprovalToken : undefined),
        allowUnattendedExport:
          ctx.callContext?.allowUnattendedExport ??
          (ctx.lockManager.allowUnattendedExport || process.env.ZRJD_ALLOW_MCP_EXPORT === '1'),
        cliConfirmExport: ctx.callContext?.cliConfirmExport === true,
      };
      const preAuth = authorizeExportRequest(authCtx, {
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        consumeToken: false,
      });
      if (!preAuth.allowed) {
        throw createExportRequiresUserConfirmError(preAuth.message);
      }

      const pid = await ctx.lockManager.resolveProjectIdByRef(
        typeof args.projectId === 'string' ? args.projectId : undefined,
      );
      const doc = await ctx.lockManager.loadWorkingOrDiskDoc(
        pid,
        typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
      );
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
      if (isRenderJob) {
        const job = ctx.exportRunner.submitRenderJob(params);
        return { ok: true, renderId: job.renderId, job };
      }
      const exportResult = await ctx.exportRunner.prepareAndRunExport(params);
      if (args.saveToMediaPool === true && exportResult.mediaPoolAsset) {
        ctx.lockManager.saveExportAssetToWorkingDoc(
          doc.id,
          typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
          exportResult.mediaPoolAsset,
        );
      }
      return exportResult;
    },
  };
}

export const TOOL_HANDLERS: Record<string, ToolHandlerEntry> = {
  // 1. Control & Project Lifecycle
  zrjd_status: { readOnly: true, run: runStatusTool },
  openchatcut_status: { readOnly: true, run: runStatusTool },
  list_projects: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const list = await listProjects({
        includeDeleted: args.includeDeleted === true,
        dataDir: ctx.lockManager.dataDir,
      });
      return list.map((p) => ({
        ...p,
        editorUrl: ctx.lockManager.getEditorUrl(
          p.id,
          typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined,
        ),
      }));
    },
  },
  create_project: {
    readOnly: false,
    run: async ({ args, ctx }) => {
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
        dataDir: ctx.lockManager.dataDir,
      });
      ctx.lockManager.setActiveProjectId(doc.id);
      ctx.lockManager.setReadOnlyTarget(false);
      return {
        ok: true,
        id: doc.id,
        name: doc.name,
        activeTimelineId: doc.activeTimelineId,
        revision: doc.revision,
        editorUrl: ctx.lockManager.getEditorUrl(
          doc.id,
          typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined,
        ),
      };
    },
  },
  delete_project: {
    readOnly: false,
    run: async ({ args, ctx }) => {
      const permanent = args.permanent === true;
      const fromTrash = args.fromTrash === true;
      const projectId = await ctx.lockManager.resolveProjectIdByRef(
        typeof args.projectId === 'string' ? args.projectId : undefined,
        { includeDeleted: permanent || fromTrash, preferDeleted: fromTrash },
      );
      const doc = fromTrash
        ? await readTrashedProject(projectId, ctx.lockManager.dataDir).catch(() => null)
        : (await readProject(projectId, ctx.lockManager.dataDir).catch(() => null)) ??
          (permanent
            ? await readTrashedProject(projectId, ctx.lockManager.dataDir).catch(() => null)
            : null);
      const expectedName = typeof args.expectedName === 'string'
        ? args.expectedName.trim()
        : typeof args.confirmName === 'string'
          ? args.confirmName.trim()
          : '';
      if (expectedName && doc && expectedName !== doc.name) {
        throw new Error(`工程名确认不匹配: 期望 "${expectedName}"，实际 "${doc.name}"。`);
      }
      const activeExistsBefore = existsSync(getProjectDir(projectId, ctx.lockManager.dataDir));
      if (!fromTrash && activeExistsBefore) {
        const lock = await readProjectLock(projectId, ctx.lockManager.dataDir);
        if (lock && isPidAlive(lock.pid) && args.force !== true) {
          throw new Error(`工程 "${projectId}" 正在被编辑会话锁定 (${lock.sessionId})，请先提交或撤销。`);
        }
      }
      await deleteProject(projectId, {
        hard: permanent,
        fromTrash,
        dataDir: ctx.lockManager.dataDir,
      });
      if (!existsSync(getProjectDir(projectId, ctx.lockManager.dataDir))) {
        ctx.lockManager.clearProjectStateOnDelete(projectId);
      }
      return { ok: true, projectId, permanent };
    },
  },
  restore_project: {
    readOnly: false,
    run: async ({ args, ctx }) => {
      const rawRef = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      if (!rawRef) {
        throw new Error('请指定要恢复的工程 ID。');
      }
      const projectId = await ctx.lockManager.resolveProjectIdByRef(rawRef, {
        includeDeleted: true,
        preferDeleted: true,
      });
      const restored = await restoreProject(projectId, ctx.lockManager.dataDir);
      return {
        ok: true,
        id: restored.id,
        name: restored.name,
        editorUrl: ctx.lockManager.getEditorUrl(
          restored.id,
          typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined,
        ),
      };
    },
  },
  duplicate_project: {
    readOnly: false,
    run: async ({ args, ctx }) => {
      const projectId = await ctx.lockManager.resolveProjectIdByRef(
        typeof args.projectId === 'string' ? args.projectId : undefined,
      );
      const dup = await duplicateProject(projectId, {
        ...(typeof args.name === 'string' ? { newName: args.name } : {}),
        ...(typeof args.newId === 'string' ? { newId: args.newId } : {}),
        dataDir: ctx.lockManager.dataDir,
      });
      return {
        ok: true,
        sourceProjectId: projectId,
        newProjectId: dup.id,
        name: dup.name,
        editorUrl: ctx.lockManager.getEditorUrl(
          dup.id,
          typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined,
        ),
      };
    },
  },
  rename_project: {
    readOnly: false,
    run: async ({ args, ctx }) => {
      const projectId = await ctx.lockManager.resolveProjectIdByRef(
        typeof args.projectId === 'string' ? args.projectId : undefined,
      );
      const activeSess = ctx.lockManager.getActiveSessionForProject(projectId);
      const lock = await readProjectLock(projectId, ctx.lockManager.dataDir);
      if (lock && isPidAlive(lock.pid) && (!activeSess || lock.sessionId !== activeSess.state.sessionId)) {
        throw new Error(`工程 "${projectId}" 正在被其他编辑会话锁定 (${lock.sessionId})，无法重命名。`);
      }
      const updated = await renameProject(projectId, String(args.name ?? ''), ctx.lockManager.dataDir);
      if (activeSess) {
        activeSess.workingDoc.name = updated.name;
        activeSess.baseDoc.name = updated.name;
      }
      return {
        ok: true,
        id: updated.id,
        name: updated.name,
        editorUrl: ctx.lockManager.getEditorUrl(
          updated.id,
          typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined,
        ),
      };
    },
  },
  target_project: {
    readOnly: false,
    run: async ({ args, ctx }) => {
      const projectId = await ctx.lockManager.resolveProjectIdByRef(
        typeof args.projectId === 'string' ? args.projectId : undefined,
      );
      const doc = await readProject(projectId, ctx.lockManager.dataDir);
      ctx.lockManager.setActiveProjectId(doc.id);
      ctx.lockManager.setReadOnlyTarget(args.readOnly === true);
      return {
        ok: true,
        projectId: doc.id,
        name: doc.name,
        readOnly: ctx.lockManager.isReadOnlyTarget(),
        editorUrl: ctx.lockManager.getEditorUrl(
          doc.id,
          typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined,
        ),
      };
    },
  },
  get_editor_url: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const projectId = await ctx.lockManager.resolveProjectIdByRef(
        typeof args.projectId === 'string' ? args.projectId : undefined,
      );
      return {
        ok: true,
        projectId,
        editorUrl: ctx.lockManager.getEditorUrl(
          projectId,
          typeof args.editorBaseUrl === 'string' ? args.editorBaseUrl : undefined,
        ),
      };
    },
  },

  // 2. Edit Session Lock
  begin_edit_session: {
    readOnly: false,
    run: async ({ args, ctx }) =>
      ctx.lockManager.beginEditSession({
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        owner: (args.owner as SessionOwner | undefined) ?? ctx.owner,
        clientName: typeof args.clientName === 'string' ? args.clientName : undefined,
        approvalMode: typeof args.approvalMode === 'string' ? args.approvalMode : undefined,
        summary: typeof args.summary === 'string' ? args.summary : undefined,
      }),
  },
  get_edit_session: {
    readOnly: true,
    run: async ({ args, ctx }) =>
      ctx.lockManager.getEditSession({
        editSessionId: typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
      }),
  },
  list_edit_sessions: {
    readOnly: true,
    run: async ({ args, ctx }) =>
      ctx.lockManager.listEditSessions({
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        allProjects: args.allProjects === true,
        staleOnly: args.staleOnly === true,
      }),
  },
  review_edit_session: {
    readOnly: false,
    run: async ({ args, ctx }) =>
      ctx.lockManager.reviewEditSession({
        editSessionId: typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
        summary: typeof args.summary === 'string' ? args.summary : undefined,
      }),
  },
  discard_edit_session: {
    readOnly: false,
    run: async ({ args, ctx }) =>
      ctx.lockManager.discardEditSession({
        editSessionId: typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
      }),
  },
  recover_edit_session: {
    readOnly: false,
    run: async ({ args, ctx }) =>
      ctx.lockManager.recoverEditSession({
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        editSessionId: typeof args.editSessionId === 'string' ? args.editSessionId : undefined,
        action: typeof args.action === 'string' ? args.action : undefined,
        force: args.force === true,
        releaseAllStale: args.releaseAllStale === true,
      }),
  },

  // 3. Read & Inspect (lockless)
  ToolSearch: {
    readOnly: true,
    run: ({ args }) => ({
      ok: true,
      tools: searchToolCatalog({
        query: typeof args.query === 'string' ? args.query : undefined,
        category: typeof args.category === 'string' ? args.category : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      }),
    }),
  },
  browse_library: {
    readOnly: true,
    run: ({ args }) =>
      queryBuiltinLibrary({
        category: typeof args.category === 'string' ? args.category : undefined,
        group: typeof args.group === 'string' ? args.group : undefined,
        query: typeof args.query === 'string' ? args.query : undefined,
        id: typeof args.id === 'string' ? args.id : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        offset: typeof args.offset === 'number' ? args.offset : undefined,
      }),
  },
  list_templates: {
    readOnly: true,
    run: () => ({
      ok: true,
      categories: ['explainer-kits'],
      templates: EXPLAINER_TEMPLATE_CATALOG.map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        tags: t.tags,
        durationInFrames: t.durationInFrames,
      })),
    }),
  },
  search_templates: {
    readOnly: true,
    run: ({ args }) => {
      const q = String(args.query ?? '').trim().toLowerCase();
      const templates = EXPLAINER_TEMPLATE_CATALOG.filter(
        (t) =>
          t.id.toLowerCase().includes(q) ||
          t.name.toLowerCase().includes(q) ||
          t.description.toLowerCase().includes(q) ||
          t.tags.some((tag) => tag.toLowerCase().includes(q)),
      );
      return { ok: true, count: templates.length, templates };
    },
  },
  search_fonts: {
    readOnly: true,
    run: ({ args }) => {
      const fonts = searchAvailableFonts(String(args.query ?? ''));
      return { ok: true, count: fonts.length, fonts };
    },
  },
  list_audio: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const bundled = listBundledAudioFiles();
      let poolAudio: MediaAsset[] = [];
      try {
        const doc = await resolveDocOnly(ctx.lockManager, args);
        poolAudio = Object.values(doc.media).filter((a) => a.kind === 'audio' || a.hasAudio);
      } catch {
        // optional project
      }
      return { ok: true, bundled, poolAudio };
    },
  },
  probe_media: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const source = String(args.source ?? '').trim();
      if (!source) throw new Error('probe_media 需要提供 source。');
      let resolvedPath = source;
      if (!existsSync(source)) {
        const doc = await resolveDocOnly(ctx.lockManager, args);
        const asset = resolveAssetByIdOrPrefix(doc, source);
        resolvedPath = asset.src;
      }
      const hw = await probeHwPolicy();
      const probe = await probeMedia(resolvedPath, 30, hw.ffprobePath);
      return { ok: true, probe };
    },
  },
  read_project: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const { doc, timeline } = await resolveDocAndTimeline(ctx.lockManager, args);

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
    },
  },
  read_timeline: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const { timeline } = await resolveDocAndTimeline(ctx.lockManager, args);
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
    },
  },
  read_captions: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const { timeline } = await resolveDocAndTimeline(ctx.lockManager, args);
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
    },
  },
  read_transcript: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const { timeline } = await resolveDocAndTimeline(ctx.lockManager, args);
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
    },
  },
  find_transcript: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const query = String(args.query ?? '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      if (!query) throw new Error('find_transcript 需要非空 query。');
      const { doc, timeline } = await resolveDocAndTimeline(ctx.lockManager, args);
      const limit = Math.max(1, Math.min(100, Math.round(Number(args.limit ?? 10))));
      const hits: Array<Record<string, unknown>> = [];

      const searchWords = (
        words: readonly { text: string; start: number; end: number; deleted?: boolean }[],
        item?: TimelineItem,
        asset?: MediaAsset,
      ) => {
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
    },
  },

  // 4. Frame Inspection & Export
  export_preview_frames: createPreviewFramesEntry({
    count: 6,
    format: 'png',
    fullResolution: true,
    grid: false,
  }),
  view_timeline_frames: createPreviewFramesEntry({
    count: 4,
    format: 'jpeg',
    fullResolution: false,
    grid: true,
  }),
  view_asset_frames: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const { doc, timeline } = await resolveDocAndTimeline(ctx.lockManager, args);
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

      return ctx.exportRunner.extractAssetFrames({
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
    },
  },
  submit_export: createExportEntry(false),
  submit_render_job: createExportEntry(true),
  detect_jianying_draft_roots: {
    readOnly: true,
    run: ({ ctx }) => ({ ok: true, roots: ctx.exportRunner.detectJianyingDraftRoots() }),
  },
  export_subtitles: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const doc = await resolveDocOnly(ctx.lockManager, args);
      const res = await ctx.exportRunner.exportSubtitles({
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
    },
  },
  export_fcpxml: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const doc = await resolveDocOnly(ctx.lockManager, args);
      const res = await ctx.exportRunner.exportFcpxml({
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
    },
  },
  export_jianying_draft: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const doc = await resolveDocOnly(ctx.lockManager, args);
      const res = await ctx.exportRunner.exportJianyingDraft({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        draftRootDir: typeof args.draftRootDir === 'string' ? args.draftRootDir : undefined,
        draftName: typeof args.draftName === 'string' ? args.draftName : undefined,
      });
      return { ...res };
    },
  },
  export_project_package: {
    readOnly: true,
    run: async ({ args, ctx }) => {
      const doc = await resolveDocOnly(ctx.lockManager, args);
      const scope: ProjectPackageScope = args.scope === 'used' ? 'used' : 'all';
      const res = await ctx.exportRunner.exportProjectPackage({
        projectId: doc.id,
        projectDoc: doc,
        outputPath: typeof args.outputPath === 'string' ? args.outputPath : undefined,
        scope,
        includeVersions: args.includeVersions === true,
        name: typeof args.name === 'string' ? args.name : undefined,
      });
      return { ok: true, ...res };
    },
  },
  import_project_package: {
    readOnly: false,
    run: async ({ args, ctx }) => {
      const packagePath = typeof args.packagePath === 'string' ? args.packagePath.trim() : '';
      if (!packagePath) {
        throw new Error('import_project_package 需要提供 packagePath。');
      }
      const res = await importProjectPackage({
        packagePath,
        dataDir: ctx.lockManager.dataDir,
        name: typeof args.name === 'string' ? args.name : undefined,
      });
      return {
        ok: true,
        projectId: res.projectId,
        projectName: res.projectName,
        projectDir: res.projectDir,
        timelineCount: res.timelineCount,
        mediaFileCount: res.mediaFileCount,
        importedFontCount: res.importedFontCount,
        restoredVersionCount: res.restoredVersionCount,
        warnings: res.warnings,
      };
    },
  },
  track_export: {
    readOnly: true,
    run: ({ args, ctx }) =>
      ctx.exportRunner.trackExport({
        action: args.action === 'wait' ? 'wait' : 'status',
        renderIds: typeof args.renderIds === 'string' ? args.renderIds : undefined,
        latest: typeof args.latest === 'boolean' ? args.onlyActive !== true && args.latest : undefined,
        onlyActive: args.onlyActive === true,
        timelineId: typeof args.timelineId === 'string' ? args.timelineId : undefined,
        timeoutSeconds: typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : undefined,
      }),
  },
  verify_export: {
    readOnly: true,
    run: ({ args, ctx }) =>
      ctx.exportRunner.verifyExport({
        renderId: typeof args.renderId === 'string' ? args.renderId : undefined,
        src: typeof args.src === 'string' ? args.src : undefined,
        outputPath: typeof args.outputPath === 'string' ? args.outputPath : undefined,
      }),
  },
  read_export_history: {
    readOnly: true,
    run: ({ args, ctx }) => {
      const exports = ctx.exportRunner.readExportHistory({
        limit: typeof args.limit === 'number' ? args.limit : 20,
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
      });
      return { ok: true, count: exports.length, exports };
    },
  },

  // 5. Hybrid Tools (Conditional read-only bypass / mutating)
  manage_media_pool: {
    readOnly: (args) => args.action === 'list' || args.action === 'scan_unused',
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) => {
      if (!doc) {
        const loaded = await resolveDocOnly(ctx.lockManager, args);
        return handleManageMediaPool(loaded, args);
      }
      if (args.action === 'replace_asset') {
        const resolved = await resolveDocAndTimeline(ctx.lockManager, args, doc, timeline);
        return handleReplaceAsset(getImportContext(ctx.lockManager), resolved.doc, resolved.timeline, args);
      }
      return handleManageMediaPool(doc, args);
    },
  },
  manage_timelines: {
    readOnly: (args) => args.action === 'list',
    requiresLock: true,
    run: async ({ args, ctx, doc }) => {
      const targetDoc = doc ?? (await resolveDocOnly(ctx.lockManager, args));
      return handleManageTimelines(
        {
          dataDir: ctx.lockManager.dataDir,
          resolveProjectIdByRef: (ref) => ctx.lockManager.resolveProjectIdByRef(ref),
        },
        targetDoc,
        args,
      );
    },
  },
  edit_track: {
    readOnly: (args) => args.action === 'list',
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) => {
      const resolved = await resolveDocAndTimeline(ctx.lockManager, args, doc, timeline);
      return handleEditTrack(resolved.timeline, args);
    },
  },
  manage_effects: {
    readOnly: (args) => args.action === 'list',
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) => {
      const resolved = await resolveDocAndTimeline(ctx.lockManager, args, doc, timeline);
      return handleManageEffects(resolved.doc, resolved.timeline, args);
    },
  },
  manage_markers: {
    readOnly: (args) => args.action === 'list',
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) => {
      const resolved = await resolveDocAndTimeline(ctx.lockManager, args, doc, timeline);
      return handleManageMarkers(resolved.timeline, args);
    },
  },
  edit_captions: {
    readOnly: (args) => args.action === 'source_list' || (args.action === 'track' && args.list === true),
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) => {
      const isReadOnly =
        args.action === 'source_list' || (args.action === 'track' && args.list === true);
      const resolved = await resolveDocAndTimeline(ctx.lockManager, args, doc, timeline);
      return handleEditCaptions(resolved.doc, resolved.timeline, args, isReadOnly);
    },
  },
  manage_versions: {
    readOnly: (args) => args.action === 'list',
    requiresLock: true,
    recordHistory: (args) => args.action !== 'save' && args.action !== 'delete',
    run: async ({ args, ctx, doc, session }) => {
      if (args.action === 'list') {
        const pid = await ctx.lockManager.resolveProjectIdByRef(
          typeof args.projectId === 'string' ? args.projectId : undefined,
        );
        const versions = await listVersionSnapshots(pid, ctx.lockManager.dataDir);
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
      if (!doc || !session) {
        throw new Error('manage_versions 写入操作需要在编辑会话中执行。');
      }
      return ctx.lockManager.handleManageVersions(doc, session, args);
    },
  },
  sync_multicam: {
    readOnly: (args) => args.applyOffsets === false,
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) => {
      const resolved = await resolveDocAndTimeline(ctx.lockManager, args, doc, timeline);
      return handleSyncMulticam(resolved.doc, resolved.timeline, args, args.applyOffsets !== false);
    },
  },
  apply_script_rough_cut: {
    readOnly: (args) => args.previewOnly === true || args.validateOnly === true,
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) => {
      const apply = args.previewOnly !== true && args.validateOnly !== true;
      const resolved = await resolveDocAndTimeline(ctx.lockManager, args, doc, timeline);
      return handleApplyScriptRoughCut(resolved.doc, resolved.timeline, args, apply);
    },
  },

  // 6. Pure Mutating Tools
  undo_last_change: {
    requiresLock: true,
    recordHistory: false,
    run: ({ ctx, doc, session, useUiHistory }) => {
      if (!doc || !session) throw new Error('undo_last_change 需要在编辑会话中执行。');
      const stack = useUiHistory ? ctx.lockManager.getUiHistory(doc.id) : session.history;
      const undone = stack.undo(doc);
      if (!undone) throw new Error('没有可撤销的操作。');
      session.workingDoc = undone;
      return { ok: true, scope: useUiHistory ? 'ui' : 'session', history: stack.stats() };
    },
  },
  redo_last_change: {
    requiresLock: true,
    recordHistory: false,
    run: ({ ctx, doc, session, useUiHistory }) => {
      if (!doc || !session) throw new Error('redo_last_change 需要在编辑会话中执行。');
      const stack = useUiHistory ? ctx.lockManager.getUiHistory(doc.id) : session.history;
      const redone = stack.redo(doc);
      if (!redone) throw new Error('没有可重做的操作。');
      session.workingDoc = redone;
      return { ok: true, scope: useUiHistory ? 'ui' : 'session', history: stack.stats() };
    },
  },
  import_asset: {
    requiresLock: true,
    preScanImport: true,
    run: async ({ args, ctx, doc }) => {
      if (!doc) throw new Error('import_asset 需要在编辑会话中执行。');
      const p = String(args.path ?? '').trim();
      if (!p) throw new Error('import_asset 需要提供 path。');
      const res = await importLocalPathsIntoDoc(
        getImportContext(ctx.lockManager),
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
    },
  },
  import_assets: {
    requiresLock: true,
    preScanImport: true,
    run: async ({ args, ctx, doc }) => {
      if (!doc) throw new Error('import_assets 需要在编辑会话中执行。');
      const paths = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : [];
      if (!paths.length) throw new Error('import_assets 需要非空 paths 数组。');
      const res = await importLocalPathsIntoDoc(
        getImportContext(ctx.lockManager),
        doc,
        paths,
        typeof args.folderPath === 'string' ? args.folderPath : undefined,
      );
      return { ok: true, ...res };
    },
  },
  import_folder: {
    requiresLock: true,
    preScanImport: true,
    run: async ({ args, ctx, doc }) => {
      if (!doc) throw new Error('import_folder 需要在编辑会话中执行。');
      const dirPath = path.resolve(String(args.path ?? '').trim());
      if (!existsSync(dirPath)) throw new Error(`文件夹不存在: ${dirPath}`);
      const exts = Array.isArray(args.extensions) && args.extensions.length
        ? new Set(
            args.extensions.map((e) =>
              String(e).startsWith('.') ? String(e).toLowerCase() : `.${String(e).toLowerCase()}`,
            ),
          )
        : undefined;
      const files = await collectFolderMediaFiles(dirPath, args.recursive !== false, exts);
      const res = await importLocalPathsIntoDoc(
        getImportContext(ctx.lockManager),
        doc,
        files,
        typeof args.folderPath === 'string' ? args.folderPath : undefined,
      );
      return { ok: true, scannedCount: files.length, ...res };
    },
  },
  replace_asset: {
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) =>
      handleReplaceAsset(getImportContext(ctx.lockManager), doc!, timeline!, args),
  },
  edit_item: {
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) =>
      handleEditItem(getImportContext(ctx.lockManager), doc!, timeline!, args),
  },
  update_item_props: {
    requiresLock: true,
    run: ({ args, timeline }) => handleUpdateItemProps(timeline!, args),
  },
  move_item: {
    requiresLock: true,
    run: ({ args, doc, timeline }) => handleMoveItem(doc!, timeline!, args),
  },
  set_item_timing: {
    requiresLock: true,
    run: ({ args, doc, timeline }) => handleSetItemTiming(doc!, timeline!, args),
  },
  duplicate_item: {
    requiresLock: true,
    run: ({ args, doc, timeline }) => handleDuplicateItem(doc!, timeline!, args),
  },
  remove_item: {
    requiresLock: true,
    run: ({ args, doc, timeline }) => handleRemoveItem(doc!, timeline!, args),
  },
  split_item: {
    requiresLock: true,
    run: ({ args, doc, timeline }) => handleSplitItem(doc!, timeline!, args),
  },
  edit_timeline_ops: {
    requiresLock: true,
    run: ({ args, doc, timeline }) => handleEditTimelineOps(doc!, timeline!, args),
  },
  clear_timeline: {
    requiresLock: true,
    run: ({ doc, timeline }) => handleClearTimeline(doc!, timeline!),
  },
  set_aspect_ratio: {
    requiresLock: true,
    run: ({ args, timeline }) => handleSetAspectRatio(timeline!, args),
  },
  add_motion_graphic: {
    requiresLock: true,
    run: ({ args, timeline }) => handleAddMotionGraphic(timeline!, args),
  },
  add_audio: {
    requiresLock: true,
    run: async ({ args, ctx, doc, timeline }) =>
      handleAddAudio(getImportContext(ctx.lockManager), doc!, timeline!, args),
  },
  update_watermark: {
    requiresLock: true,
    run: ({ args, timeline }) => handleUpdateWatermark(timeline!, args),
  },
  submit_shader: {
    requiresLock: true,
    run: ({ args, doc }) => handleSubmitShader(doc!, args),
  },
};

export async function executeToolDispatch(
  rawName: string,
  rawArgs: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<unknown> {
  const name = rawName === 'manage_captions' ? 'edit_captions' : rawName;
  const args = isRecord(rawArgs) ? rawArgs : {};
  const entry = TOOL_HANDLERS[name];

  if (!KNOWN_TOOL_NAMES.has(name) || !entry) {
    const hinted = LEGACY_TOOL_HINTS[name];
    if (hinted) {
      throw new Error(
        `未知或未注册的工具 "${name}"（2.0 已更名为 "${hinted}"，可使用 ToolSearch 或 scut tools 查询可用工具）。`,
      );
    }
    throw new Error(`未知或未注册的工具 "${name}"。请使用 ToolSearch 或 scut tools 查看可用工具列表。`);
  }

  const isReadOnly = typeof entry.readOnly === 'function' ? entry.readOnly(args) : entry.readOnly === true;

  if (!entry.requiresLock || isReadOnly) {
    return entry.run({ name, args, ctx });
  }

  const explicitSessionId = typeof args.editSessionId === 'string' ? args.editSessionId.trim() : '';
  if (
    entry.preScanImport &&
    args.autoCommit === true &&
    !explicitSessionId &&
    (name === 'import_asset' || name === 'import_assets' || name === 'import_folder')
  ) {
    return executePreScannedAutoCommitImport(name, args, ctx.lockManager, ctx.owner);
  }

  const recordHistory =
    typeof entry.recordHistory === 'function'
      ? entry.recordHistory(args)
      : entry.recordHistory !== false;

  return ctx.lockManager.runMutation(
    args,
    ctx.owner,
    async (doc, session, mutCtx) => {
      const timeline = resolveTimelineByIdOrPrefix(
        doc,
        typeof args.timelineId === 'string' ? args.timelineId : undefined,
      );
      return entry.run({
        name,
        args,
        ctx,
        doc,
        timeline,
        session,
        useUiHistory: mutCtx.useUiHistory,
      });
    },
    { recordHistory },
  );
}
