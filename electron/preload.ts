import { contextBridge, ipcRenderer, webUtils } from 'electron';

contextBridge.exposeInMainWorld('zrjdApi', {
  platform: process.platform,
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return (file as File & { path?: string }).path ?? '';
    }
  },
  getRuntimeConfig: () => ipcRenderer.invoke('zrjd:get-runtime-config'),
  windowControl: (action: 'minimize' | 'maximize' | 'close' | 'isMaximized') =>
    ipcRenderer.invoke('zrjd:window-control', action),
  onWindowMaximizedChanged: (callback: (maximized: boolean) => void) => {
    const listener = (_ev: Electron.IpcRendererEvent, maximized: boolean) => {
      callback(Boolean(maximized));
    };
    ipcRenderer.on('zrjd:window-maximized-changed', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:window-maximized-changed', listener);
    };
  },
  getStatus: () => ipcRenderer.invoke('zrjd:get-status'),
  getHwPolicy: () => ipcRenderer.invoke('zrjd:get-hw-policy'),
  getFontDirs: () => ipcRenderer.invoke('zrjd:get-font-dirs'),
  listProjects: (includeDeleted = false) =>
    ipcRenderer.invoke('zrjd:list-projects', includeDeleted),
  createProject: (opts: {
    name: string;
    fps?: number;
    width?: number;
    height?: number;
  }) => ipcRenderer.invoke('zrjd:create-project', opts),
  openProject: (projectId: string) =>
    ipcRenderer.invoke('zrjd:open-project', projectId),
  deleteProject: (projectId: string, opts?: { permanent?: boolean; fromTrash?: boolean }) =>
    ipcRenderer.invoke('zrjd:delete-project', projectId, opts),
  restoreProject: (projectId: string) =>
    ipcRenderer.invoke('zrjd:restore-project', projectId),
  duplicateProject: (projectId: string, opts?: { name?: string }) =>
    ipcRenderer.invoke('zrjd:duplicate-project', projectId, opts),
  renameProject: (projectId: string, name: string) =>
    ipcRenderer.invoke('zrjd:rename-project', projectId, name),
  getProjectLock: (projectId: string) =>
    ipcRenderer.invoke('zrjd:get-project-lock', projectId),
  getPlayheadStates: () => ipcRenderer.invoke('zrjd:get-playhead-states'),
  savePlayheadState: (projectId: string, timelineId: string, frame: number) => {
    ipcRenderer.send('zrjd:save-playhead-state-now', projectId, timelineId, frame);
  },
  clearPlayheadState: (projectId: string) =>
    ipcRenderer.invoke('zrjd:clear-playhead-state', projectId),
  executeTool: (toolName: string, args: Record<string, unknown> = {}) =>
    ipcRenderer.invoke('zrjd:execute-tool', toolName, args),
  importFilesDialog: (
    projectId: string,
    opts?: { allowMultiple?: boolean; filters?: Array<{ name: string; extensions: string[] }> },
  ) => ipcRenderer.invoke('zrjd:import-files-dialog', projectId, opts),
  importFolderDialog: (projectId: string) =>
    ipcRenderer.invoke('zrjd:import-folder-dialog', projectId),
  importAssetPaths: (projectId: string, paths: string[]) =>
    ipcRenderer.invoke('zrjd:import-asset-paths', projectId, paths),
  saveExportDialog: (defaultName: string, ext: string) =>
    ipcRenderer.invoke('zrjd:save-export-dialog', defaultName, ext),
  probeMedia: (source: string, projectId?: string) =>
    ipcRenderer.invoke('zrjd:probe-media', source, projectId),
  extractPcmWindow: (
    projectId: string,
    timelineId: string,
    windowStartSec: number,
    windowDurationSec: number,
  ) =>
    ipcRenderer.invoke(
      'zrjd:extract-pcm-window',
      projectId,
      timelineId,
      windowStartSec,
      windowDurationSec,
    ),
  submitExport: (params: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:submit-export', params),
  submitRenderJob: (params: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:submit-render-job', params),
  cancelExport: (renderId: string) =>
    ipcRenderer.invoke('zrjd:cancel-export', renderId),
  trackExport: (opts: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:track-export', opts),
  verifyExport: (opts: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:verify-export', opts),
  readExportHistory: (opts?: { limit?: number; projectId?: string }) =>
    ipcRenderer.invoke('zrjd:read-export-history', opts),
  exportPreviewFrames: (params: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:export-preview-frames', params),
  onProjectCommitted: (
    callback: (event: {
      projectId: string;
      revision: number;
      sessionId: string;
      summary?: string;
      owner?: 'ui' | 'mcp' | 'cli';
      suppressUiReload?: boolean;
    }) => void,
  ) => {
    const listener = (
      _ev: Electron.IpcRendererEvent,
      payload: {
        projectId: string;
        revision: number;
        sessionId: string;
        summary?: string;
        owner?: 'ui' | 'mcp' | 'cli';
        suppressUiReload?: boolean;
      },
    ) => {
      callback(payload);
    };
    ipcRenderer.on('zrjd:project-committed', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:project-committed', listener);
    };
  },
  reportSmokeTelemetry: (telemetry: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:smoke-report', telemetry),

  // Phase 3 App Settings, Proxy & Cache Management
  getAppSettings: () => ipcRenderer.invoke('zrjd:get-app-settings'),
  updateAppSettings: (patch: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:update-app-settings', patch),
  getProxyStats: () => ipcRenderer.invoke('zrjd:get-proxy-stats'),
  setPlaybackBusy: (busy: boolean) => ipcRenderer.invoke('zrjd:set-playback-busy', busy),
  requestProxy: (
    assetId: string,
    srcPath: string,
    opts?: boolean | { force?: boolean; priorityFrame?: number },
  ) => ipcRenderer.invoke('zrjd:request-proxy', assetId, srcPath, opts),
  requestProxyForAsset: (
    assetId: string,
    srcPath: string,
    opts?: boolean | { force?: boolean; priorityFrame?: number },
  ) => ipcRenderer.invoke('zrjd:request-proxy', assetId, srcPath, opts),
  cleanupCaches: (scope?: string) => ipcRenderer.invoke('zrjd:cleanup-caches', scope),
  onProxyUpdated: (callback: (event: Record<string, unknown>) => void) => {
    const listener = (_ev: Electron.IpcRendererEvent, payload: Record<string, unknown>) => {
      callback(payload);
    };
    ipcRenderer.on('zrjd:proxy-updated', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:proxy-updated', listener);
    };
  },

  // Phase 3 Global Fonts
  listImportedFonts: () => ipcRenderer.invoke('zrjd:list-imported-fonts'),
  importFontsDialog: () => ipcRenderer.invoke('zrjd:import-fonts-dialog'),
  importFontFiles: (paths: readonly string[]) =>
    ipcRenderer.invoke('zrjd:import-font-files', paths),
  removeImportedFont: (id: string) => ipcRenderer.invoke('zrjd:remove-imported-font', id),
  listSystemFonts: (refresh = false) => ipcRenderer.invoke('zrjd:list-system-fonts', refresh),

  // Phase 3 Bundled Audio, MCP Guide & Explorer
  listBundledAudio: () => ipcRenderer.invoke('zrjd:list-bundled-audio'),
  getMcpConfigInfo: () => ipcRenderer.invoke('zrjd:get-mcp-config-info'),
  installMcpClientConfig: (client: string) =>
    ipcRenderer.invoke('zrjd:install-mcp-client-config', client),
  resetMcpToken: () => ipcRenderer.invoke('zrjd:reset-mcp-token'),
  revealInExplorer: (targetPath: string) =>
    ipcRenderer.invoke('zrjd:reveal-in-explorer', targetPath),

  // Phase 3 Window Close Confirmation
  setRendererBusy: (busy: boolean) => ipcRenderer.invoke('zrjd:set-renderer-busy', busy),
  onClosePrompt: (
    callback: (req: { requestId: string; reason: 'idle' | 'saving' | 'exporting' | 'both' }) => void,
  ) => {
    const listener = (
      _ev: Electron.IpcRendererEvent,
      payload: { requestId: string; reason: 'idle' | 'saving' | 'exporting' | 'both' },
    ) => {
      if (payload?.requestId) {
        ipcRenderer.send('zrjd:close-prompt-ack', payload.requestId);
      }
      callback(payload);
    };
    ipcRenderer.on('zrjd:close-prompt', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:close-prompt', listener);
    };
  },
  respondClosePrompt: (resp: {
    requestId: string;
    action: 'cancel' | 'hide' | 'quit';
    remember?: boolean;
  }) => ipcRenderer.invoke('zrjd:respond-close-prompt', resp),
  onWindowHidden: (callback: () => void) => {
    const listener = () => {
      callback();
    };
    ipcRenderer.on('zrjd:window-hidden', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:window-hidden', listener);
    };
  },
  openExternalUrl: (url: string) => ipcRenderer.invoke('zrjd:open-external-url', url),

  // Phase 4 Sidecar Exports
  exportSubtitles: (params: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:export-subtitles', params),
  exportFcpxml: (params: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:export-fcpxml', params),
  exportJianyingDraft: (params: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:export-jianying-draft', params),
  detectJianyingDraftRoots: () => ipcRenderer.invoke('zrjd:detect-jianying-draft-roots'),

  // SparkCut Project Package (.sparkcut) Export & Import
  estimateProjectPackage: (params: {
    projectId: string;
    scope?: 'all' | 'used';
    includeVersions?: boolean;
  }) => ipcRenderer.invoke('zrjd:estimate-project-package', params),
  exportProjectPackage: (params: {
    projectId: string;
    outputPath?: string;
    scope?: 'all' | 'used';
    includeVersions?: boolean;
    name?: string;
  }) => ipcRenderer.invoke('zrjd:export-project-package', params),
  exportProjectPackageDialog: (
    projectId: string,
    opts?: { scope?: 'all' | 'used'; includeVersions?: boolean },
  ) => ipcRenderer.invoke('zrjd:export-project-package-dialog', projectId, opts),
  importProjectPackageDialog: () => ipcRenderer.invoke('zrjd:import-project-package-dialog'),
  importProjectPackage: (packagePath: string, opts?: { name?: string }) =>
    ipcRenderer.invoke('zrjd:import-project-package', packagePath, opts),
  onProjectPackageProgress: (callback: (event: Record<string, unknown>) => void) => {
    const listener = (_ev: Electron.IpcRendererEvent, payload: Record<string, unknown>) => {
      callback(payload);
    };
    ipcRenderer.on('zrjd:project-package-progress', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:project-package-progress', listener);
    };
  },

  // Phase 4 Local ASR, Silence, Scene Detection & Loudness
  discoverAsrEnvironment: (opts?: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:discover-asr-environment', opts),
  transcribeLocalAsr: (opts: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:transcribe-local-asr', opts),
  cancelAsrJob: (requestId: string) =>
    ipcRenderer.invoke('zrjd:cancel-asr-job', requestId),
  onAsrProgress: (callback: (event: Record<string, unknown>) => void) => {
    const listener = (_ev: Electron.IpcRendererEvent, payload: Record<string, unknown>) => {
      callback(payload);
    };
    ipcRenderer.on('zrjd:asr-progress', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:asr-progress', listener);
    };
  },
  selectAsrModelDir: () => ipcRenderer.invoke('zrjd:select-asr-model-dir'),
  detectAudioSilence: (opts: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:detect-audio-silence', opts),
  detectVideoScenes: (opts: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:detect-video-scenes', opts),
  normalizeAudioLoudness: (opts: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:normalize-audio-loudness', opts),

  // M2 Directory Watch & Multicam Sync
  listWatchDirs: (projectId?: string) => ipcRenderer.invoke('zrjd:list-watch-dirs', projectId),
  setWatchDirs: (rules: unknown[]) => ipcRenderer.invoke('zrjd:set-watch-dirs', rules),
  selectWatchDirDialog: () => ipcRenderer.invoke('zrjd:select-watch-dir-dialog'),
  onWatchImportEvent: (callback: (event: Record<string, unknown>) => void) => {
    const listener = (_ev: Electron.IpcRendererEvent, payload: Record<string, unknown>) => {
      callback(payload);
    };
    ipcRenderer.on('zrjd:watch-import-event', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:watch-import-event', listener);
    };
  },
  syncMulticamTracks: (req: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:sync-multicam-tracks', req),

  // M3 Isolated Local AI Capabilities
  getAiCapabilities: () => ipcRenderer.invoke('zrjd:get-ai-capabilities'),
  analyzeBeats: (opts: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:analyze-beats', opts),
  semanticSearch: (opts: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:semantic-search', opts),
  trackObject: (opts: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:track-object', opts),

  // M4 Stale Session Recovery & Export Progress/Preflight
  listStaleEditSessions: (projectId?: string) =>
    ipcRenderer.invoke('zrjd:list-stale-sessions', projectId),
  forceReleaseStaleSessions: (projectId?: string) =>
    ipcRenderer.invoke('zrjd:force-release-stale-sessions', projectId),
  getActiveExportJobs: (projectId?: string) =>
    ipcRenderer.invoke('zrjd:get-active-export-jobs', projectId),
  estimateExportPreflight: (params: Record<string, unknown>) =>
    ipcRenderer.invoke('zrjd:estimate-export-preflight', params),
  saveCanvasSnapshot: (payload: { projectId: string; dataUrl: string; frame?: number }) =>
    ipcRenderer.invoke('zrjd:save-canvas-snapshot', payload),
  onExportProgress: (callback: (event: Record<string, unknown>) => void) => {
    const listener = (_ev: Electron.IpcRendererEvent, payload: Record<string, unknown>) => {
      callback(payload);
    };
    ipcRenderer.on('zrjd:export-progress', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:export-progress', listener);
    };
  },

  // M5 Self-Updater & CLI PATH Installer
  checkUpdate: (opts?: { repoOverride?: string; baseUrl?: string; auto?: boolean }) =>
    ipcRenderer.invoke('zrjd:check-update', opts),
  downloadUpdate: (opts?: { repoOverride?: string; baseUrl?: string }) =>
    ipcRenderer.invoke('zrjd:download-update', opts),
  applyUpdate: () => ipcRenderer.invoke('zrjd:apply-update'),
  installCliPath: () => ipcRenderer.invoke('zrjd:install-cli-path'),
  onUpdateProgress: (callback: (event: Record<string, unknown>) => void) => {
    const listener = (_ev: Electron.IpcRendererEvent, payload: Record<string, unknown>) => {
      callback(payload);
    };
    ipcRenderer.on('zrjd:update-progress', listener);
    return () => {
      ipcRenderer.removeListener('zrjd:update-progress', listener);
    };
  },
});

contextBridge.exposeInMainWorld('zrjdExport', {
  getJob: () => ipcRenderer.invoke('zrjd:headless-get-job'),
  startStream: (opts?: {
    useFallbackEncoder?: boolean;
    renderBackend?: 'webgl2' | 'cpu-fallback';
    pixelFormat?: 'rgba' | 'nv12';
  }) => ipcRenderer.invoke('zrjd:headless-start-stream', opts),
  writeRawFrame: (frameIndex: number, rgba: Uint8Array) =>
    ipcRenderer.invoke('zrjd:headless-write-frame', frameIndex, rgba),
  finishStream: async (opts?: {
    renderBackend?: 'webgl2' | 'cpu-fallback';
    fallbackReason?: string;
    warmupCompiledPrograms?: number;
    warmupWarnings?: readonly string[];
  }) => {
    await ipcRenderer.invoke('zrjd:headless-end-stream').catch(() => {});
    return ipcRenderer.invoke('zrjd:headless-finish-stream', opts);
  },
  disconnectStream: () => {
    void ipcRenderer.invoke('zrjd:headless-end-stream').catch(() => {});
  },
  reportError: (error: string) =>
    ipcRenderer.invoke('zrjd:headless-report-error', { error }),
});
