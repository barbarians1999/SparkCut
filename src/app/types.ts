import type {
  BeatAnalysisOptions,
  BeatAnalysisResult,
  CapabilityStatus,
  LocalAiCapability,
  ObjectTrackingOptions,
  ObjectTrackingResult,
  SemanticSearchOptions,
  SemanticSearchResult,
} from '../ai/workerSupervisor';
import type {
  ApplyUpdateResult,
  CliInstallResult,
  DirectoryWatchRule,
  DownloadUpdateResult,
  MulticamSyncRequest,
  MulticamSyncResult,
  PasteAttributesMask,
  ProjectLockInfo,
  ReleaseUpdateInfo,
  ScriptRoughCutPlan,
  UpdateProgressEvent,
  WatchImportEvent,
} from '../core/contracts';
import type { ProjectSummary } from '../core/projectStore';
import type { MediaAsset, ProjectDoc } from '../core/types';
import type { FcpxmlExportResult } from '../export/fcpxml';
import type { JianyingDraftExportResult, JianyingDraftRootInfo } from '../export/jianyingDraft';
import type {
  ExportProjectPackageResult,
  ImportProjectPackageResult,
  ProjectPackageEstimate,
  ProjectPackageProgressEvent,
  ProjectPackageScope,
} from '../export/projectPackage';
import type { SubtitleExportResult } from '../export/subtitleExport';
import type { AsrEnvironmentInfo, AsrProgressEvent, LocalAsrResult } from '../media/LocalAsrService';
import type { LoudnessAnalysisResult } from '../media/LoudnessNormalizer';
import type {
  CacheCleanupResult,
  CacheCleanupScope,
  ProxyCacheStats,
  ProxyUpdateEvent,
} from '../media/ProxyManager';
import type { SceneDetectionResult } from '../media/SceneDetector';
import type { SilenceDetectionResult } from '../media/SilenceDetector';
import type { HwPolicy, PlatformKind } from '../platform/types';
import type {
  ExportJobRecord,
  ExportPreflightEstimate,
  ExportPreflightParams,
  ExportProgressEvent,
  ExportStage,
  HeadlessExportJob,
  HeadlessExportResult,
} from '../server/HeadlessExportRunner';
import type {
  ImportedFontRecord,
  ImportFontFilesResult,
  SystemFontScanEntry,
} from '../server/ImportedFontStore';
import type { StaleSessionInfo } from '../server/SessionEngine';

export type {
  AsrEnvironmentInfo,
  AsrProgressEvent,
  BeatAnalysisOptions,
  BeatAnalysisResult,
  CacheCleanupResult,
  CacheCleanupScope,
  CapabilityStatus,
  ExportPreflightEstimate,
  ExportPreflightParams,
  ExportProgressEvent,
  ExportStage,
  FcpxmlExportResult,
  ImportedFontRecord,
  ImportFontFilesResult,
  JianyingDraftExportResult,
  JianyingDraftRootInfo,
  LocalAiCapability,
  LocalAsrResult,
  LoudnessAnalysisResult,
  ObjectTrackingOptions,
  ObjectTrackingResult,
  ProxyCacheStats,
  ProxyUpdateEvent,
  SceneDetectionResult,
  SemanticSearchOptions,
  SemanticSearchResult,
  SilenceDetectionResult,
  StaleSessionInfo,
  SubtitleExportResult,
  SystemFontScanEntry,
  DirectoryWatchRule,
  DownloadUpdateResult,
  ApplyUpdateResult,
  CliInstallResult,
  MulticamSyncRequest,
  MulticamSyncResult,
  PasteAttributesMask,
  ReleaseUpdateInfo,
  ScriptRoughCutPlan,
  UpdateProgressEvent,
  WatchImportEvent,
};

export interface LibraryPanelWatchProps {
  watchRules?: DirectoryWatchRule[];
  onUpdateWatchRules?: (rules: DirectoryWatchRule[]) => Promise<void> | void;
  onReplaceClipInPlace?: (asset: MediaAsset, targetItemId?: string) => Promise<void> | void;
}

export interface TranscriptScriptCutProps {
  onApplyScriptRoughCut?: (plan: ScriptRoughCutPlan) => Promise<void> | void;
}

export type SkinFamilyPref = 'liquid-glass' | 'constructivism' | 'studio' | 'minimalism' | 'prism';
export type SkinModePref = 'system' | 'dark' | 'light';
export type LocalePref = 'zh' | 'en';
export type ShortcutPresetPref = 'jianying' | 'premiere' | 'custom';
export type PreviewQualityPref = 'smooth' | 'original';
export type ProxyResolutionPref = '720p' | '540p';
export type CloseBehaviorPref = 'ask' | 'hide' | 'quit';

export interface AppSettings {
  skinFamily: SkinFamilyPref;
  skinModePref: SkinModePref;
  locale: LocalePref;
  shortcutPreset: ShortcutPresetPref;
  customKeymap?: Record<string, string>;
  previewQualityMode: PreviewQualityPref;
  proxyResolution: ProxyResolutionPref;
  proxyMaxGb: number;
  proxyTtlDays: number;
  stripPrivacyMetadata: boolean;
  autoQaAfterExport: boolean;
  recentExportHistoryLimit: number;
  autoAsrOnImport?: boolean;
  disabledAiCapabilities?: LocalAiCapability[];
  updateRepoOverride?: string;
  closeBehavior?: CloseBehaviorPref;
  autoCheckUpdate?: boolean;
}

export interface BundledAudioItem {
  id: string;
  name: string;
  category: 'bgm' | 'sfx';
  path: string;
  url: string;
}

export type McpClientId = 'claude' | 'codex' | 'cursor' | 'antigravity';
export type McpClientStatus = 'connected' | 'outdated' | 'not-configured' | 'invalid-config';

export interface McpClientInfoEntry {
  client: McpClientId;
  status: McpClientStatus;
  configPath: string;
  error?: string;
}

export interface McpConfigInfo {
  endpoint: string;
  token: string;
  discoveryPath: string;
  cliCommand: string;
  cliAvailable: boolean;
  clients: McpClientInfoEntry[];
  preferredPort?: number;
  usedFallbackPort?: boolean;
}

export interface ClosePromptRequest {
  requestId: string;
  reason: 'idle' | 'saving' | 'exporting' | 'both';
}

export interface ClosePromptResponse {
  requestId: string;
  action: 'cancel' | 'hide' | 'quit';
  remember?: boolean;
}

export interface RuntimeConfig {
  decodeBaseUrl: string;
  decodeToken: string;
  smokeMode: boolean;
  mcpEndpoint: string;
  dataDir: string;
  appVersion: string;
  platform: PlatformKind;
}

export interface ProjectLockStatus {
  locked: boolean;
  lock: ProjectLockInfo | null;
  alive: boolean;
}

export interface PcmWindowResponse {
  sampleRate: number;
  channels: number;
  windowStartSec: number;
  durationSec: number;
  data: Float32Array;
}

export interface VerifyExportResult {
  ok: boolean;
  filePath: string;
  probe: Record<string, unknown>;
  issues: Array<{ severity: 'error' | 'warning'; code: string; message: string }>;
  blackSegments: number;
  freezeSegments: number;
  silenceSegments: number;
  contactSheetPath?: string;
  cutBoundaryTimesSec?: number[];
}

export interface ProxyStatsResponse extends ProxyCacheStats {
  audioCache?: { count: number; bytes: number; maxBytes: number };
  timeline?: { count?: number; bytes?: number };
  proxy?: ProxyCacheStats['proxies'];
}

export interface ZrjdApi {
  platform: PlatformKind;
  getRuntimeConfig: () => Promise<RuntimeConfig>;
  windowControl: (action: 'minimize' | 'maximize' | 'close' | 'isMaximized') => Promise<boolean>;
  onWindowMaximizedChanged?: (callback: (maximized: boolean) => void) => () => void;
  getStatus: () => Promise<Record<string, unknown>>;
  getHwPolicy: () => Promise<HwPolicy>;
  getFontDirs: () => Promise<string[]>;
  listProjects: (includeDeleted?: boolean) => Promise<Array<ProjectSummary & { editorUrl?: string }>>;
  createProject: (opts: {
    name: string;
    fps?: number;
    width?: number;
    height?: number;
  }) => Promise<{ ok: boolean; id: string; name: string }>;
  openProject: (projectId: string) => Promise<{
    ok: boolean;
    doc: ProjectDoc;
    history?: { undoDepth: number; redoDepth: number };
    playheadState?: {
      activeTimelineId: string;
      frames: Record<string, number>;
      updatedAt: number;
    } | null;
  }>;
  getPlayheadStates?: () => Promise<
    Record<
      string,
      {
        activeTimelineId: string;
        frames: Record<string, number>;
        updatedAt: number;
      }
    >
  >;
  savePlayheadState?: (projectId: string, timelineId: string, frame: number) => void;
  clearPlayheadState?: (projectId: string) => Promise<{ ok: boolean } | void>;
  deleteProject: (
    projectId: string,
    opts?: { permanent?: boolean; fromTrash?: boolean },
  ) => Promise<{ ok: boolean }>;
  restoreProject: (projectId: string) => Promise<{ ok: boolean; id: string }>;
  duplicateProject: (projectId: string, opts?: { name?: string }) => Promise<{ ok: boolean; newProjectId: string }>;
  renameProject: (projectId: string, name: string) => Promise<{ ok: boolean }>;
  getProjectLock: (projectId: string) => Promise<ProjectLockStatus>;
  executeTool: (toolName: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  importFilesDialog: (
    projectId: string,
    opts?: { allowMultiple?: boolean; filters?: Array<{ name: string; extensions: string[] }> },
  ) => Promise<{
    ok?: boolean;
    canceled?: boolean;
    imported?: unknown[];
    importedCount?: number;
    [key: string]: unknown;
  }>;
  importFolderDialog: (projectId: string) => Promise<{
    ok?: boolean;
    canceled?: boolean;
    imported?: unknown[];
    importedCount?: number;
    [key: string]: unknown;
  }>;
  importAssetPaths?: (projectId: string, paths: string[]) => Promise<{
    ok?: boolean;
    imported?: unknown[];
    skippedCount?: number;
    [key: string]: unknown;
  }>;
  getPathForFile?: (file: File) => string;
  saveExportDialog: (
    defaultName: string,
    ext: string,
  ) => Promise<{ canceled: boolean; filePath?: string }>;
  probeMedia: (source: string, projectId?: string) => Promise<Record<string, unknown>>;
  extractPcmWindow: (
    projectId: string,
    timelineId: string,
    windowStartSec: number,
    windowDurationSec: number,
  ) => Promise<PcmWindowResponse>;
  submitExport: (params: Record<string, unknown>) => Promise<HeadlessExportResult>;
  submitRenderJob: (params: Record<string, unknown>) => Promise<{ ok: boolean; renderId: string; job: ExportJobRecord }>;
  cancelExport?: (renderId: string) => Promise<{ ok: boolean; status?: string; message?: string }>;
  trackExport: (opts: Record<string, unknown>) => Promise<{ jobs: ExportJobRecord[]; waitExpired?: boolean }>;
  verifyExport: (opts: Record<string, unknown>) => Promise<VerifyExportResult>;
  readExportHistory: (opts?: { limit?: number; projectId?: string }) => Promise<{ ok: boolean; exports: ExportJobRecord[] }>;
  exportPreviewFrames: (params: Record<string, unknown>) => Promise<HeadlessExportResult>;
  onProjectCommitted: (
    callback: (event: {
      projectId: string;
      revision: number;
      sessionId: string;
      summary?: string;
      owner?: 'ui' | 'mcp' | 'cli';
      suppressUiReload?: boolean;
    }) => void,
  ) => () => void;
  reportSmokeTelemetry: (telemetry: Record<string, unknown>) => Promise<{ ok: boolean }>;

  // Phase 3 App Settings, Proxy & Cache Management
  getAppSettings: () => Promise<AppSettings>;
  updateAppSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  getProxyStats: () => Promise<ProxyStatsResponse>;
  setPlaybackBusy: (busy: boolean) => Promise<{ ok: boolean }>;
  requestProxy: (
    assetId: string,
    srcPath: string,
    opts?: boolean | { force?: boolean; priorityFrame?: number },
  ) => Promise<ProxyUpdateEvent>;
  requestProxyForAsset: (
    assetId: string,
    srcPath: string,
    opts?: boolean | { force?: boolean; priorityFrame?: number },
  ) => Promise<ProxyUpdateEvent>;
  cleanupCaches: (
    scope?: CacheCleanupScope | 'non-active' | 'all-proxies' | 'thumbnails' | 'audio-cache',
  ) => Promise<CacheCleanupResult>;
  onProxyUpdated: (callback: (event: ProxyUpdateEvent) => void) => () => void;

  // Phase 3 Global Fonts
  listImportedFonts: () => Promise<ImportedFontRecord[]>;
  importFontsDialog: () => Promise<ImportFontFilesResult & { canceled: boolean }>;
  importFontFiles: (paths: readonly string[]) => Promise<ImportFontFilesResult>;
  removeImportedFont: (id: string) => Promise<{ ok: boolean; removed: ImportedFontRecord | null }>;
  listSystemFonts: (refresh?: boolean) => Promise<SystemFontScanEntry[]>;

  // Phase 3 Bundled Audio, MCP Guide & Explorer
  listBundledAudio: () => Promise<BundledAudioItem[]>;
  getMcpConfigInfo: () => Promise<McpConfigInfo>;
  installMcpClientConfig: (client: McpClientId) => Promise<{ ok: boolean; path?: string; error?: string }>;
  resetMcpToken?: () => Promise<{ ok: boolean; token?: string; updatedClients?: McpClientId[]; error?: string }>;
  revealInExplorer: (targetPath: string) => Promise<{ ok: boolean }>;

  // Phase 3 Window Close Confirmation
  setRendererBusy: (busy: boolean) => Promise<{ ok: boolean }>;
  onClosePrompt: (callback: (req: ClosePromptRequest) => void) => () => void;
  respondClosePrompt: (resp: ClosePromptResponse) => Promise<{ ok: boolean }>;
  onWindowHidden?: (callback: () => void) => () => void;
  openExternalUrl?: (url: string) => Promise<{ ok: boolean; error?: string }>;

  // Phase 4 Sidecar Exports (Subtitles, FCPXML, Jianying Draft)
  exportSubtitles: (params: {
    projectId: string;
    timelineId?: string;
    trackId?: string;
    format?: 'srt' | 'txt';
    outputPath?: string;
    name?: string;
  }) => Promise<SubtitleExportResult & { ok?: boolean; renderId: string }>;
  exportFcpxml: (params: {
    projectId: string;
    timelineId?: string;
    outputPath?: string;
    overlayMovPath?: string;
    nleFormat?: 'fcp_xml' | 'fcp_xml_resolve';
    title?: string;
    name?: string;
  }) => Promise<FcpxmlExportResult & { ok?: boolean; renderId: string }>;
  exportJianyingDraft: (params: {
    projectId: string;
    timelineId?: string;
    draftRootDir?: string;
    draftName?: string;
  }) => Promise<JianyingDraftExportResult & { renderId: string }>;
  detectJianyingDraftRoots: () => Promise<{ ok: boolean; roots: JianyingDraftRootInfo[] }>;

  // SparkCut Project Package (.sparkcut) Export & Import
  estimateProjectPackage: (params: {
    projectId: string;
    scope?: ProjectPackageScope;
    includeVersions?: boolean;
  }) => Promise<ProjectPackageEstimate>;
  exportProjectPackage: (params: {
    projectId: string;
    outputPath?: string;
    scope?: ProjectPackageScope;
    includeVersions?: boolean;
    name?: string;
  }) => Promise<ExportProjectPackageResult & { renderId: string }>;
  exportProjectPackageDialog: (
    projectId: string,
    opts?: { scope?: ProjectPackageScope; includeVersions?: boolean },
  ) => Promise<
    | { canceled: true }
    | ({ canceled: false; renderId: string } & ExportProjectPackageResult)
  >;
  importProjectPackageDialog: () => Promise<
    | { canceled: true }
    | ({ canceled: false; ok: boolean } & ImportProjectPackageResult)
  >;
  importProjectPackage: (
    packagePath: string,
    opts?: { name?: string },
  ) => Promise<{ ok: boolean } & ImportProjectPackageResult>;
  onProjectPackageProgress: (callback: (event: ProjectPackageProgressEvent) => void) => () => void;

  // Phase 4 Local ASR, Silence, Scene Detection & Loudness Normalization
  discoverAsrEnvironment: (opts?: {
    customModelDir?: string;
    cliPath?: string;
  }) => Promise<AsrEnvironmentInfo>;
  transcribeLocalAsr: (opts: {
    requestId?: string;
    projectId?: string;
    timelineId?: string;
    itemId?: string;
    assetId?: string;
    srcPath: string;
    modelPath?: string;
    customModelDir?: string;
    cliPath?: string;
    language?: string;
    startSec?: number;
    endSec?: number;
    threads?: number;
    useGpu?: boolean;
  }) => Promise<LocalAsrResult>;
  cancelAsrJob: (requestId: string) => Promise<{ ok: boolean; canceled: boolean }>;
  onAsrProgress: (callback: (event: AsrProgressEvent) => void) => () => void;
  selectAsrModelDir: () => Promise<{ canceled: boolean; dirPath?: string }>;
  detectAudioSilence: (opts: {
    srcPath: string;
    startSec?: number;
    endSec?: number;
    windowMs?: number;
    thresholdDb?: number;
    absoluteFloorDb?: number;
    minSilenceMs?: number;
    padMs?: number;
    speechPercentile?: number;
  }) => Promise<SilenceDetectionResult>;
  detectVideoScenes: (opts: {
    srcPath: string;
    startSec?: number;
    endSec?: number;
    threshold?: number;
    minClipSec?: number;
    maxCuts?: number;
    fps?: number;
  }) => Promise<SceneDetectionResult>;
  normalizeAudioLoudness: (opts: {
    srcPath: string;
    startSec?: number;
    endSec?: number;
    targetLufs?: number;
  }) => Promise<LoudnessAnalysisResult>;

  // M2 Directory Watch & Multicam Sync
  listWatchDirs?: (projectId?: string) => Promise<DirectoryWatchRule[]>;
  setWatchDirs?: (rules: DirectoryWatchRule[]) => Promise<DirectoryWatchRule[]>;
  selectWatchDirDialog?: () => Promise<{ canceled: boolean; dirPath?: string }>;
  onWatchImportEvent?: (callback: (event: WatchImportEvent) => void) => () => void;
  syncMulticamTracks?: (req: MulticamSyncRequest) => Promise<MulticamSyncResult>;

  // M3 Isolated Local AI Capabilities
  getAiCapabilities: () => Promise<Record<LocalAiCapability, CapabilityStatus>>;
  analyzeBeats: (opts: BeatAnalysisOptions) => Promise<BeatAnalysisResult>;
  semanticSearch: (opts: SemanticSearchOptions) => Promise<SemanticSearchResult>;
  trackObject: (opts: ObjectTrackingOptions) => Promise<ObjectTrackingResult>;

  // M4 Stale Session Recovery & Export Progress/Preflight
  listStaleEditSessions: (projectId?: string) => Promise<StaleSessionInfo[]>;
  forceReleaseStaleSessions: (projectId?: string) => Promise<{
    releasedCount: number;
    releasedSessionIds: string[];
    affectedProjectIds: string[];
  }>;
  getActiveExportJobs: (projectId?: string) => Promise<ExportJobRecord[]>;
  estimateExportPreflight: (params: ExportPreflightParams) => Promise<ExportPreflightEstimate>;
  saveCanvasSnapshot?: (payload: {
    projectId: string;
    dataUrl: string;
    frame?: number;
  }) => Promise<{ ok: boolean; filePath?: string; error?: string }>;
  onExportProgress: (callback: (event: ExportProgressEvent) => void) => () => void;

  // M5 Self-Updater & CLI PATH Installer
  checkUpdate: (opts?: { repoOverride?: string; baseUrl?: string; auto?: boolean }) => Promise<ReleaseUpdateInfo>;
  downloadUpdate: (opts?: { repoOverride?: string; baseUrl?: string }) => Promise<DownloadUpdateResult>;
  applyUpdate: () => Promise<ApplyUpdateResult>;
  installCliPath: () => Promise<CliInstallResult>;
  onUpdateProgress: (callback: (event: UpdateProgressEvent) => void) => () => void;
}

export type ActiveSubSelection =
  | { kind: 'effect'; itemId: string; effectId: string; label?: string }
  | { kind: 'mask'; itemId: string }
  | { kind: 'motion-keyframe'; itemId: string; localFrame: number }
  | { kind: 'transition'; transitionId: string };

export interface HeadlessJobInitPayload {
  job: HeadlessExportJob;
  projectDoc: ProjectDoc;
  decodeBaseUrl: string;
  decodeToken: string;
  importedFonts?: ImportedFontRecord[];
}

export interface ZrjdExportBridge {
  getJob: () => Promise<HeadlessJobInitPayload>;
  startStream: (opts?: {
    useFallbackEncoder?: boolean;
    renderBackend?: 'webgl2' | 'cpu-fallback';
    pixelFormat?: 'rgba' | 'nv12';
  }) => Promise<{
    ok: boolean;
    encoderUsed: string;
    hwEncodeUsed: boolean;
  }>;
  writeRawFrame: (frameIndex: number, rgba: Uint8Array) => Promise<void>;
  finishStream: (opts?: {
    renderBackend?: 'webgl2' | 'cpu-fallback';
    fallbackReason?: string;
    warmupCompiledPrograms?: number;
    warmupWarnings?: readonly string[];
  }) => Promise<
    | { ok: true; result: HeadlessExportResult }
    | { ok: false; retryFallback: boolean; error: string }
  >;
  disconnectStream: () => void;
  reportError: (error: string) => Promise<{ ok: boolean }>;
}

declare global {
  interface Window {
    zrjdApi: ZrjdApi;
    zrjdExport?: ZrjdExportBridge;
  }
}
