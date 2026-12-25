import type {
  EditSessionState,
  SessionOwner,
  ToolCallContext,
} from '../core/contracts';
import { HeadlessExportRunner } from './HeadlessExportRunner';
import {
  SessionLockManager,
  type SessionEngineOptions,
  type StaleSessionInfo,
} from './session/lockManager';
import { executeToolDispatch } from './session/toolHandlers';

export type {
  AssetsImportedEvent,
  ProjectCommittedEvent,
  SessionEngineOptions,
  StaleSessionInfo,
} from './session/lockManager';
export {
  IGNORED_FOLDER_NAMES,
  IMAGE_COMPAT_EXTS,
  SUPPORTED_MEDIA_EXTS,
} from './session/mediaPoolHandlers';
export {
  buildScriptRoughCutPlanFromDoc,
  computeNormalizedCrossCorrelationLag,
} from './session/multicamRoughCut';

export class SessionEngine {
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly exportRunner: HeadlessExportRunner;
  private readonly lockManager: SessionLockManager;

  constructor(options: SessionEngineOptions = {}) {
    this.lockManager = new SessionLockManager(options);
    this.dataDir = this.lockManager.dataDir;
    this.cacheDir = this.lockManager.cacheDir;
    this.exportRunner = new HeadlessExportRunner(this.dataDir);
  }

  getUiHistoryStats(projectId: string): { undoDepth: number; redoDepth: number } {
    return this.lockManager.getUiHistoryStats(projectId);
  }

  getLastCommittedDoc(projectId: string): import('../core/types').ProjectDoc | undefined {
    return this.lockManager.getLastCommittedDoc(projectId);
  }

  targetLoadedProject(projectId: string): void {
    this.lockManager.targetLoadedProject(projectId);
  }

  async dispose(): Promise<void> {
    await this.lockManager.dispose();
    this.exportRunner.dispose();
  }

  getActiveProjectId(): string | null {
    return this.lockManager.getActiveProjectId();
  }

  setEditorBaseUrl(baseUrl: string): void {
    this.lockManager.setEditorBaseUrl(baseUrl);
  }

  getEditorUrl(projectId?: string, baseUrl?: string): string {
    return this.lockManager.getEditorUrl(projectId, baseUrl);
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
    return this.lockManager.beginEditSession(args, internalOpts);
  }

  async getEditSession(args: { editSessionId?: string; projectId?: string }): Promise<Record<string, unknown>> {
    return this.lockManager.getEditSession(args);
  }

  async listEditSessions(args: {
    projectId?: string;
    allProjects?: boolean;
    staleOnly?: boolean;
  }): Promise<Record<string, unknown>> {
    return this.lockManager.listEditSessions(args);
  }

  async listStaleEditSessions(projectId?: string): Promise<StaleSessionInfo[]> {
    return this.lockManager.listStaleEditSessions(projectId);
  }

  async forceReleaseStaleSessions(
    projectId?: string,
    opts?: { forceAll?: boolean },
  ): Promise<{
    releasedCount: number;
    releasedSessionIds: string[];
    affectedProjectIds: string[];
  }> {
    return this.lockManager.forceReleaseStaleSessions(projectId, opts);
  }

  async reviewEditSession(args: {
    editSessionId?: string;
    summary?: string;
  }): Promise<Record<string, unknown>> {
    return this.lockManager.reviewEditSession(args);
  }

  async discardEditSession(args: { editSessionId?: string }): Promise<Record<string, unknown>> {
    return this.lockManager.discardEditSession(args);
  }

  async recoverEditSession(args: {
    projectId?: string;
    editSessionId?: string;
    action?: string;
    force?: boolean;
    releaseAllStale?: boolean;
  }): Promise<Record<string, unknown>> {
    return this.lockManager.recoverEditSession(args);
  }

  async executeTool(
    rawName: string,
    rawArgs: Record<string, unknown> = {},
    owner: SessionOwner = 'mcp',
    context?: Partial<ToolCallContext>,
  ): Promise<unknown> {
    return executeToolDispatch(rawName, rawArgs, {
      lockManager: this.lockManager,
      exportRunner: this.exportRunner,
      owner,
      callContext: context,
    });
  }
}
