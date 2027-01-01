import type { BrowserWindow } from 'electron';
import type { AppSettings, CliInstallResult } from '../../src/app/types';
import type { PlayheadStateMap, ProjectPlayheadSnapshot } from '../../src/core/playheadStateStore';
import type { ProjectDoc } from '../../src/core/types';
import type { AudioAssetCache } from '../../src/media/AudioAssetCache';
import type { ProxyManager } from '../../src/media/ProxyManager';
import type { DualModeVideoDecodePool } from '../../src/media/VideoDecodePool';
import type { PlatformAdapter } from '../../src/platform/index';
import type { ImportedFontRecord, ImportedFontStore } from '../../src/server/ImportedFontStore';
import type { HttpMcpServerHandle } from '../../src/server/McpServer';
import type { SessionEngine } from '../../src/server/SessionEngine';
import type { LocalAssetServerHandle } from '../assetServer';
import type { DirectoryWatchController } from '../directoryWatch';

export interface MainAppDirs {
  appRoot: string;
  appVersion: string;
  distDir: string;
  assetsDir: string;
  publicDir: string;
  preloadPath: string;
}

export interface MainIpcContext {
  dirs: MainAppDirs;
  adapter: PlatformAdapter;
  dataDir: string;
  cacheDir: string;
  tempAudioDir: string;
  settingsPath: string;
  managedTestRoot: string;
  isSmokeMode: boolean;
  isAutomatedCdpMode: boolean;
  sessionEngine: SessionEngine;
  fontStore: ImportedFontStore;
  getMainWindow: () => BrowserWindow | null;
  getOwnerWindow: () => BrowserWindow | undefined;
  getAssetServer: () => LocalAssetServerHandle | null;
  getHttpMcp: () => HttpMcpServerHandle | null;
  getDecodePool: () => DualModeVideoDecodePool | null;
  getProxyManager: () => ProxyManager | null;
  getAudioAssetCache: () => AudioAssetCache | null;
  getDirectoryWatch: () => DirectoryWatchController | null;
  getAppSettings: () => AppSettings;
  updateAppSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  getPlayheadStates: () => PlayheadStateMap;
  getProjectPlayheadState: (projectId: string) => ProjectPlayheadSnapshot | null;
  saveProjectPlayheadState: (
    projectId: string,
    timelineId: string,
    frame: number,
  ) => Promise<ProjectPlayheadSnapshot | null>;
  clearProjectPlayheadState: (projectId: string) => Promise<void>;
  enqueueProjectAudioAssets: (doc: ProjectDoc) => void;
  syncImportedFontsToRegistry: () => Promise<ImportedFontRecord[]>;
  getActiveProjectMediaPaths: () => Promise<string[]>;
  evictActiveProjectDecodeCache: () => Promise<void>;
  activeMediaAbortControllers: Set<AbortController>;
  resolveCliEntryPath: (appRoot: string) => string | null;
  installCliToPath: (appRoot: string) => Promise<CliInstallResult>;
  cleanupResources: () => Promise<void>;
}
