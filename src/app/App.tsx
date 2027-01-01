import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { ArrowUpCircle, ExternalLink, PanelRightClose, PanelRightOpen, X } from 'lucide-react';
import type {
  DirectoryWatchRule,
  PasteAttributesMask,
  RenderTelemetry,
  ScriptRoughCutPlan,
} from '../core/contracts';
import type { ProjectSummary } from '../core/projectStore';
import { createDefaultTimelineDoc, timelineDurationFrames } from '../core/schema';
import { applyCaptionsActionImmutable } from '../core/captionsMutations';
import type {
  ClipEffectValue,
  MediaAsset,
  ProjectDoc,
  TimelineItem,
  TimelineLinkGroup,
  TrackId,
  TranscriptWord,
  TransitionDirection,
  ZoomShape,
} from '../core/types';
import {
  clampRestoredPlayheadFrame,
  clearProjectPlayheadState,
  hydrateProjectPlayheadCache,
  loadProjectPlayheadState,
  mergeProjectPlayheadSnapshot,
  resolveRestoredProjectPlayhead,
  saveProjectPlayheadState,
  shouldPersistPlayheadForOwner,
  type PlayheadOwner,
} from './utils/projectPlayheadMemory';
import { stripIpcErrorPrefix } from './utils/formatErrorMessage';
import { AudioPlaybackEngine } from './audio/AudioPlaybackEngine';
import { sharedFontRegistry } from '../layers/FontRegistry';
import type { HwPolicy } from '../platform/types';
import { InspectorPanel } from './components/InspectorPanel';
import { LibraryPanel, type LibraryTab } from './components/LibraryPanel';
import { MultiWindowConflictBanner } from './components/MultiWindowConflictBanner';
import { PanelResizer } from './components/PanelResizer';
import { PreviewCanvas } from './components/PreviewCanvas';
import type { AudioMeterDock } from './components/preview/AudioLevelMeter';
import { ProjectDashboard } from './components/ProjectDashboard';
import type { SettingsTab } from './components/SettingsModal';
import { TimelinePanel } from './components/TimelinePanel';
import { TopBar } from './components/TopBar';
import { hasOpenModal } from './components/ui/ModalShell';
import { WindowCloseConfirmDialog } from './components/WindowCloseConfirmDialog';
import { computeShuttleFrameStride, quantizeShuttleFrame } from './renderer/PreviewPrefetchController';

const ExportModal = lazy(() =>
  import('./components/ExportModal').then((m) => ({ default: m.ExportModal })),
);
const McpGuideModal = lazy(() =>
  import('./components/McpGuideModal').then((m) => ({ default: m.McpGuideModal })),
);
const PasteAttributesModal = lazy(() =>
  import('./components/PasteAttributesModal').then((m) => ({ default: m.PasteAttributesModal })),
);
const SceneDetectModal = lazy(() =>
  import('./components/SceneDetectModal').then((m) => ({ default: m.SceneDetectModal })),
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const ShortcutsModal = lazy(() =>
  import('./components/ShortcutsModal').then((m) => ({ default: m.ShortcutsModal })),
);
const TranscriptWorkspace = lazy(() =>
  import('./components/TranscriptWorkspace').then((m) => ({ default: m.TranscriptWorkspace })),
);
const VersionHistoryModal = lazy(() =>
  import('./components/VersionHistoryModal').then((m) => ({ default: m.VersionHistoryModal })),
);
import {
  clampTimelineZoom,
  extractEditableCuesForTrack,
  getMainTrackId,
  planTrackCollisionResolution,
  resolveDefaultTargetTrack,
  resolveUnlockedTargetTrack,
  trackKindOfTimeline,
  type ClipFxClipboard,
  type TimelineToolMode,
} from './components/timeline/timelineUtils';
import type { DragCollisionMode } from '../core/types';
import { hasExplicitLocalePref, setLocale, useT } from './i18n/locale';
import { isPlaybackBusy, subscribePlaybackActivity } from './renderer/playbackActivity';
import {
  getPlayheadFrame,
  resetPlayheadStore,
  setHoverPlayheadFrame,
  setPlayheadFrame,
  subscribePlayhead,
} from './renderer/playheadStore';
import { isEditableTarget, matchShortcutEvent, setCustomKeymap, setShortcutPreset, useShortcuts } from './shortcuts';
import { hasExplicitSkinPref, setSkinFamily, setSkinModePref, useSkin } from './theme/skins';
import type {
  ActiveSubSelection,
  LibraryPanelWatchProps,
  PreviewQualityPref,
  ProjectLockStatus,
  ProxyResolutionPref,
  ReleaseUpdateInfo,
  RuntimeConfig,
  TranscriptScriptCutProps,
} from './types';

interface ExtendedFxClipboard extends ClipFxClipboard {
  mask?: TimelineItem['mask'];
  volume?: number;
  keyframes?: TimelineItem['keyframes'];
}

interface AppModalOpenFlags {
  showExport: boolean;
  showShortcuts: boolean;
  showVersions: boolean;
  showMcpGuide: boolean;
  showSettings: boolean;
  showTranscriptWorkspace: boolean;
  showSceneDetect: boolean;
  hasPasteAttrsModal: boolean;
}

function checkAnyModalOpen(
  flags: AppModalOpenFlags,
  includeInlineTextEditor = false,
): boolean {
  if (
    flags.showExport ||
    flags.showShortcuts ||
    flags.showVersions ||
    flags.showMcpGuide ||
    flags.showSettings ||
    flags.showTranscriptWorkspace ||
    flags.showSceneDetect ||
    flags.hasPasteAttrsModal ||
    hasOpenModal()
  ) {
    return true;
  }
  if (typeof document === 'undefined') return false;
  if (includeInlineTextEditor && document.querySelector('[data-inline-text-editor="true"]')) {
    return true;
  }
  return false;
}

function isSameProjectLockStatus(a: ProjectLockStatus, b: ProjectLockStatus): boolean {
  if (a.locked !== b.locked || a.alive !== b.alive) return false;
  if (a.lock === b.lock) return true;
  if (!a.lock || !b.lock) return false;
  return (
    a.lock.owner === b.lock.owner &&
    a.lock.sessionId === b.lock.sessionId &&
    a.lock.pid === b.lock.pid &&
    a.lock.acquiredAt === b.lock.acquiredAt
  );
}

function buildClonedAddPayload(
  item: TimelineItem,
  overrides: {
    track: TrackId;
    startFrame: number;
    durationInFrames?: number;
    srcInFrame?: number;
  },
): Record<string, unknown> {
  const itemExtra = item as unknown as Record<string, unknown>;
  const resolvedSrcIn = overrides.srcInFrame ?? item.srcInFrame;
  return {
    type: item.kind,
    track: overrides.track,
    startFrame: Math.max(0, Math.round(overrides.startFrame)),
    durationInFrames: Math.max(1, Math.round(overrides.durationInFrames ?? item.durationInFrames)),
    name: item.name,
    ...(item.sourceAssetId ? { assetId: item.sourceAssetId } : {}),
    ...(item.src ? { src: item.src } : {}),
    ...(typeof resolvedSrcIn === 'number'
      ? { sourceStartFrame: resolvedSrcIn, srcInFrame: resolvedSrcIn }
      : {}),
    ...(typeof item.sourceDurationInFrames === 'number'
      ? { sourceDurationInFrames: item.sourceDurationInFrames }
      : {}),
    ...(typeof item.playbackRate === 'number' ? { playbackRate: item.playbackRate } : {}),
    ...(typeof item.volume === 'number' ? { volume: item.volume } : {}),
    ...(typeof item.fadeInFrames === 'number' ? { fadeInFrames: item.fadeInFrames } : {}),
    ...(typeof item.fadeOutFrames === 'number' ? { fadeOutFrames: item.fadeOutFrames } : {}),
    ...(item.keyframes ? { keyframes: structuredClone(item.keyframes) } : {}),
    ...(item.zoom ? { zoom: structuredClone(item.zoom) } : {}),
    ...(typeof item.posterizeFps === 'number' ? { posterizeFps: item.posterizeFps } : {}),
    ...(typeof item.backgroundFill === 'boolean' ? { backgroundFill: item.backgroundFill } : {}),
    ...(item.backgroundFillMode ? { backgroundFillMode: item.backgroundFillMode } : {}),
    ...(item.backgroundFillColor ? { backgroundFillColor: item.backgroundFillColor } : {}),
    ...(typeof item.backgroundFillStrength === 'number'
      ? { backgroundFillStrength: item.backgroundFillStrength }
      : {}),
    ...(item.duckByTrack ? { duckByTrack: item.duckByTrack } : {}),
    ...(typeof item.duckDb === 'number' ? { duckDb: item.duckDb } : {}),
    ...(typeof item.duckAttackMs === 'number' ? { duckAttackMs: item.duckAttackMs } : {}),
    ...(typeof item.duckReleaseMs === 'number' ? { duckReleaseMs: item.duckReleaseMs } : {}),
    ...(typeof item.disabled === 'boolean' ? { disabled: item.disabled } : {}),
    ...(typeof item.pictureDisabled === 'boolean' ? { pictureDisabled: item.pictureDisabled } : {}),
    ...(item.effects ? { effects: structuredClone(item.effects) } : {}),
    ...(item.filters ? { filters: structuredClone(item.filters) } : {}),
    ...(item.mask ? { mask: structuredClone(item.mask) } : {}),
    ...(item.mosaic
      ? {
          mosaic: structuredClone(item.mosaic),
          shape: item.mosaic.shape,
          centerX: item.mosaic.centerX,
          centerY: item.mosaic.centerY,
          width: item.mosaic.width,
          height: item.mosaic.height,
          strength: item.mosaic.strength,
          feather: item.mosaic.feather,
          opacity: item.mosaic.opacity,
        }
      : {}),
    ...(item.transform ? { transform: structuredClone(item.transform) } : {}),
    ...(itemExtra.imageStyling ? { imageStyling: structuredClone(itemExtra.imageStyling) } : {}),
    ...(itemExtra.layerStyling ? { layerStyling: structuredClone(itemExtra.layerStyling) } : {}),
    ...(item.props ? { props: structuredClone(item.props) } : {}),
    ...(item.templateId ? { templateId: item.templateId } : {}),
    ...(typeof item.width === 'number' ? { width: item.width } : {}),
    ...(typeof item.height === 'number' ? { height: item.height } : {}),
    ...(item.timelineId ? { timelineId: item.timelineId } : {}),
    ...(typeof item.frameOffset === 'number' ? { frameOffset: item.frameOffset } : {}),
    ...(typeof item.audioDetached === 'boolean' ? { audioDetached: item.audioDetached } : {}),
    ...(Array.isArray(item.transcript) ? { transcript: structuredClone(item.transcript) } : {}),
    ...(typeof item.transcriptStale === 'boolean' ? { transcriptStale: item.transcriptStale } : {}),
    ...(typeof item.transcriptGenerationId === 'string'
      ? { transcriptGenerationId: item.transcriptGenerationId }
      : {}),
  };
}

function createSmokeProjectDoc(): ProjectDoc {
  const tl = createDefaultTimelineDoc({
    id: 'main',
    name: '主时间轴',
    fps: 30,
    width: 1280,
    height: 720,
  });
  tl.items['smoke-bg'] = {
    id: 'smoke-bg',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 90,
    name: '深红档案底',
    kind: 'solid',
    props: {
      paperPreset: 'crimson-archive',
      paperGrain: 22,
      paperVignette: 35,
      paperAccentLine: true,
    },
  };
  tl.items['smoke-text'] = {
    id: 'smoke-text',
    track: 'V2',
    startFrame: 0,
    durationInFrames: 90,
    name: '星火剪',
    kind: 'text',
    props: {
      text: '星火剪',
      fontSize: 66,
      color: '#f4ecda',
      entrance: 'baseline-up',
    },
    keyframes: {
      x: [
        { frame: 0, value: -10, easing: 'easeOut' },
        { frame: 30, value: 0 },
      ],
    },
  };
  tl.itemOrderByTrack.V1 = ['smoke-bg'];
  tl.itemOrderByTrack.V2 = ['smoke-text'];
  const now = new Date().toISOString();
  return {
    schemaVersion: '2.0.0',
    id: 'smoke-project',
    name: '示范工程',
    createdAt: now,
    updatedAt: now,
    revision: 1,
    activeTimelineId: 'main',
    media: {},
    mediaFolders: {},
    timelines: { main: tl },
  };
}

export function App() {
  const { tt } = useT();
  useSkin();
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfig | null>(null);
  const [hwPolicy, setHwPolicy] = useState<HwPolicy | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [deletedProjects, setDeletedProjects] = useState<ProjectSummary[]>([]);
  const [loadingDash, setLoadingDash] = useState(true);
  const [refreshingDash, setRefreshingDash] = useState(false);
  const [refreshingProject, setRefreshingProject] = useState(false);
  const [importingPackage, setImportingPackage] = useState(false);
  const [importPackageProgress, setImportPackageProgress] = useState<number | null>(null);
  const [exportingPackageId, setExportingPackageId] = useState<string | null>(null);

  useEffect(() => {
    if (!importingPackage) {
      setImportPackageProgress(null);
      return;
    }
    const onPkgProg = window.zrjdApi?.onProjectPackageProgress;
    if (typeof onPkgProg !== 'function') return;
    const unsub = onPkgProg((ev) => {
      if (typeof ev?.progress === 'number' && Number.isFinite(ev.progress)) {
        setImportPackageProgress(Math.max(0, Math.min(100, Math.round(ev.progress * 100))));
      }
    });
    return () => {
      unsub?.();
    };
  }, [importingPackage]);

  const [activeProject, setActiveProject] = useState<ProjectDoc | null>(null);
  const [activeTimelineId, setActiveTimelineId] = useState<string>('main');
  const playheadFrameRef = useRef(getPlayheadFrame());
  useEffect(() => {
    playheadFrameRef.current = getPlayheadFrame();
    return subscribePlayhead(() => {
      playheadFrameRef.current = getPlayheadFrame();
    });
  }, []);
  const [libraryTab, setLibraryTab] = useState<LibraryTab>('media');
  const [seekEvent, setSeekEvent] = useState<{ frame: number; seq: number; audioSynced?: boolean } | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [shuttleSpeed, setShuttleSpeed] = useState(0);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [selectedCueId, setSelectedCueId] = useState<string | null>(null);
  const [selectedCueSeq, setSelectedCueSeq] = useState(0);
  const [selectedSubTarget, setSelectedSubTarget] = useState<ActiveSubSelection | null>(null);
  const [activeTool, setActiveTool] = useState<TimelineToolMode>('select');
  const [timelineNavStack, setTimelineNavStack] = useState<string[]>([]);
  const [zoomPxPerSec, setZoomPxPerSec] = useState(40);
  const timelineZoomActionsRef = useRef<{
    zoomIn: () => void;
    zoomOut: () => void;
    zoomFit: () => void;
  } | null>(null);
  const [telemetry, setTelemetry] = useState<RenderTelemetry | null>(null);
  const [lockStatus, setLockStatus] = useState<ProjectLockStatus>({
    locked: false,
    lock: null,
    alive: false,
  });
  const [readOnlyAcknowledgedProjectId, setReadOnlyAcknowledgedProjectId] = useState<string | null>(
    null,
  );
  const [showExport, setShowExport] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showVersions, setShowVersions] = useState(false);
  const [showMcpGuide, setShowMcpGuide] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('appearance');
  const [availableUpdate, setAvailableUpdate] = useState<ReleaseUpdateInfo | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const autoUpdateCheckedRef = useRef(false);
  const openSettingsAt = useCallback((tab: SettingsTab = 'appearance') => {
    setSettingsInitialTab(tab);
    setShowSettings(true);
  }, []);
  const [showTranscriptWorkspace, setShowTranscriptWorkspace] = useState(false);
  const [showSceneDetect, setShowSceneDetect] = useState(false);
  const [autoAsrOnImport, setAutoAsrOnImport] = useState(false);
  const autoAsrOnImportRef = useRef(false);
  autoAsrOnImportRef.current = autoAsrOnImport;
  const autoAsrInflightRef = useRef<Set<string>>(new Set());
  const [previewQualityMode, setPreviewQualityMode] = useState<PreviewQualityPref>('smooth');
  const [proxyResolution, setProxyResolution] = useState<ProxyResolutionPref>('720p');
  const [isImportingMedia, setIsImportingMedia] = useState(false);
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved');
  const [historyStats, setHistoryStats] = useState<{ undoDepth: number; redoDepth: number }>({
    undoDepth: 0,
    redoDepth: 0,
  });
  const [toast, setToast] = useState<string | null>(null);
  const [selectedLibraryAssetId, setSelectedLibraryAssetId] = useState<string | null>(null);
  // 点素材库素材时临时在预览框展示原片；点时间轴或开始播放时恢复
  const [sourcePreviewAssetId, setSourcePreviewAssetId] = useState<string | null>(null);
  useEffect(() => {
    if (!sourcePreviewAssetId) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.('.zrjd-timeline-pane')) setSourcePreviewAssetId(null);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [sourcePreviewAssetId]);
  const effectivePlaying = isPlaying || shuttleSpeed !== 0;
  useEffect(() => {
    if (effectivePlaying) setSourcePreviewAssetId(null);
  }, [effectivePlaying]);
  useEffect(() => {
    if (libraryTab !== 'media') setSourcePreviewAssetId(null);
  }, [libraryTab]);
  useEffect(() => {
    if (selectedItemId) setSourcePreviewAssetId(null);
  }, [selectedItemId]);
  const [selectedTrackId, setSelectedTrackId] = useState<TrackId | null>(null);
  const [markerNoteTriggerSeq, setMarkerNoteTriggerSeq] = useState(0);
  const [clipboardCount, setClipboardCount] = useState(0);
  const [hasFxClipboard, setHasFxClipboard] = useState(false);
  const [cropModeActive, setCropModeActive] = useState(false);
  const [pasteAttrsModalState, setPasteAttrsModalState] = useState<{ targetItemIds: string[] } | null>(null);
  const [watchRules, setWatchRules] = useState<DirectoryWatchRule[]>([]);
  const [leftPanelWidth, setLeftPanelWidth] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem('zrjd.layout.leftW'));
      return Number.isFinite(raw) && raw >= 260 && raw <= 560 ? raw : 368;
    } catch {
      return 368;
    }
  });
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem('zrjd.layout.rightW'));
      return Number.isFinite(raw) && raw >= 280 && raw <= 520 ? raw : 340;
    } catch {
      return 340;
    }
  });
  const [timelineHeight, setTimelineHeight] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem('zrjd.layout.timelineH'));
      return Number.isFinite(raw) && raw >= 180 && raw <= 640 ? raw : 270;
    } catch {
      return 270;
    }
  });
  const [audioMeterDock, setAudioMeterDock] = useState<AudioMeterDock>(() => {
    try {
      const raw = localStorage.getItem('zrjd.layout.audioMeterDock');
      return raw === 'timeline' || raw === 'preview' || raw === 'hidden' ? raw : 'timeline';
    } catch {
      return 'timeline';
    }
  });
  const handleAudioMeterDockChange = useCallback((next: AudioMeterDock) => {
    setAudioMeterDock(next);
    try {
      localStorage.setItem('zrjd.layout.audioMeterDock', next);
    } catch {
      // ignore
    }
  }, []);
  const [previewMuted, setPreviewMuted] = useState(false);
  const [previewAudioEngine, setPreviewAudioEngine] = useState<AudioPlaybackEngine | null>(null);
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);

  useEffect(() => {
    let alive = true;
    void window.zrjdApi
      .windowControl?.('isMaximized')
      .then((max) => {
        if (alive) setIsWindowMaximized(Boolean(max));
      })
      .catch(() => {});
    const unsub = window.zrjdApi.onWindowMaximizedChanged?.((max) => {
      setIsWindowMaximized(Boolean(max));
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, []);

  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440,
  );
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 1279px)').matches;
    }
    return window.innerWidth < 1280;
  });
  const [inspectorDrawerOpen, setInspectorDrawerOpen] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mql =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(max-width: 1279px)')
        : null;
    const syncNarrow = () => {
      setViewportWidth(window.innerWidth);
      const narrow = mql ? mql.matches : window.innerWidth < 1280;
      setIsNarrowViewport((prev) => {
        if (prev !== narrow) {
          setInspectorDrawerOpen(false);
        }
        return narrow;
      });
    };
    syncNarrow();
    window.addEventListener('resize', syncNarrow);
    if (mql) {
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', syncNarrow);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(syncNarrow);
      }
    }
    return () => {
      window.removeEventListener('resize', syncNarrow);
      if (mql) {
        if (typeof mql.removeEventListener === 'function') {
          mql.removeEventListener('change', syncNarrow);
        } else if (typeof mql.removeListener === 'function') {
          mql.removeListener(syncNarrow);
        }
      }
    };
  }, []);

  useEffect(() => {
    if (!isNarrowViewport || !inspectorDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const modalOpen = checkAnyModalOpen({
        showExport,
        showShortcuts,
        showVersions,
        showMcpGuide,
        showSettings,
        showTranscriptWorkspace,
        showSceneDetect,
        hasPasteAttrsModal: pasteAttrsModalState !== null,
      });
      if (modalOpen) return;
      e.preventDefault();
      e.stopPropagation();
      setInspectorDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    isNarrowViewport,
    inspectorDrawerOpen,
    showExport,
    showShortcuts,
    showVersions,
    showMcpGuide,
    showSettings,
    showTranscriptWorkspace,
    showSceneDetect,
    pasteAttrsModalState,
  ]);

  const { keymap } = useShortcuts();
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeProjectIdRef = useRef<string | null>(null);
  activeProjectIdRef.current = activeProject?.id ?? null;
  const activeTimelineIdRef = useRef<string>('main');
  activeTimelineIdRef.current = activeTimelineId;
  const runtimeConfigRef = useRef<RuntimeConfig | null>(null);
  runtimeConfigRef.current = runtimeConfig;
  const hasLoadedProjectsRef = useRef(false);
  const lastFailedMutationRef = useRef<{ toolName: string; args: Record<string, unknown> } | null>(null);
  const clipboardItemsRef = useRef<TimelineItem[]>([]);
  const fxClipboardRef = useRef<ExtendedFxClipboard | null>(null);
  const isImportingMediaRef = useRef(false);
  const rendererBusyCountRef = useRef(0);
  const inFlightUiToolCountRef = useRef(0);
  const spacePlayPendingRef = useRef(false);
  const spacePanUsedRef = useRef(false);
  const enqueuedProxiesRef = useRef<Map<string, string>>(new Map());
  const proxyContextKeyRef = useRef<string>('');
  const lastPlayheadPersistAtRef = useRef(0);
  const playheadPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playheadOwnerRef = useRef<PlayheadOwner>({ projectId: null, timelineId: null });

  const cancelPendingPlayheadPersist = useCallback(() => {
    if (playheadPersistTimerRef.current !== null) {
      clearTimeout(playheadPersistTimerRef.current);
      playheadPersistTimerRef.current = null;
    }
  }, []);

  const persistCurrentPlayhead = useCallback(
    (projectId?: string | null, timelineId?: string | null, frame?: number) => {
      if (runtimeConfigRef.current?.smokeMode) return;
      const hasExplicitTarget = projectId !== undefined || timelineId !== undefined;
      if (!hasExplicitTarget && !playheadOwnerRef.current.projectId) return;
      const pid = projectId ?? playheadOwnerRef.current.projectId ?? activeProjectIdRef.current;
      const tid = timelineId ?? playheadOwnerRef.current.timelineId ?? activeTimelineIdRef.current;
      const fr = frame ?? getPlayheadFrame();
      if (!pid || !tid) return;
      saveProjectPlayheadState(pid, tid, fr);
      lastPlayheadPersistAtRef.current = Date.now();
    },
    [],
  );

  useEffect(() => {
    const pid = activeProject?.id;
    const tid = activeTimelineId;
    if (!pid || !tid || runtimeConfig?.smokeMode) {
      cancelPendingPlayheadPersist();
      return;
    }

    const persistIfOwned = () => {
      if (!shouldPersistPlayheadForOwner(playheadOwnerRef.current, pid, tid)) return;
      persistCurrentPlayhead(pid, tid, getPlayheadFrame());
    };

    if (!effectivePlaying) {
      cancelPendingPlayheadPersist();
      persistIfOwned();
      const unsub = subscribePlayhead(() => {
        if (!shouldPersistPlayheadForOwner(playheadOwnerRef.current, pid, tid)) return;
        if (playheadPersistTimerRef.current !== null) return;
        playheadPersistTimerRef.current = setTimeout(() => {
          playheadPersistTimerRef.current = null;
          persistIfOwned();
        }, 200);
      });
      return () => {
        unsub();
        cancelPendingPlayheadPersist();
        persistIfOwned();
      };
    }

    const timer = setInterval(() => {
      persistIfOwned();
    }, 2000);
    return () => {
      clearInterval(timer);
      persistIfOwned();
    };
  }, [
    activeProject?.id,
    activeTimelineId,
    effectivePlaying,
    runtimeConfig?.smokeMode,
    cancelPendingPlayheadPersist,
    persistCurrentPlayhead,
  ]);

  useEffect(() => {
    return () => {
      if (playheadPersistTimerRef.current !== null) {
        clearTimeout(playheadPersistTimerRef.current);
        playheadPersistTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const flush = () => {
      persistCurrentPlayhead();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        persistCurrentPlayhead();
      }
    };
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [persistCurrentPlayhead]);

  const beginRendererBusy = useCallback(() => {
    const prev = rendererBusyCountRef.current;
    rendererBusyCountRef.current = prev + 1;
    if (prev === 0) {
      void window.zrjdApi.setRendererBusy?.(true).catch(() => {});
    }
  }, []);

  const endRendererBusy = useCallback(() => {
    const prev = rendererBusyCountRef.current;
    const next = Math.max(0, prev - 1);
    rendererBusyCountRef.current = next;
    if (prev > 0 && next === 0) {
      void window.zrjdApi.setRendererBusy?.(false).catch(() => {});
    }
  }, []);

  const handleSelectItemIds = useCallback((ids: string[]) => {
    setSelectedIds(ids);
    setSelectedItemId(ids[0] ?? null);
    setSelectedSubTarget(null);
    setSelectedCueId(null);
  }, []);

  const handleSelectCue = useCallback(
    (cueId: string | null, opts?: { fromPlaybackFollow?: boolean }) => {
      setSelectedCueId(cueId);
      if (cueId !== null) {
        if (!opts?.fromPlaybackFollow) {
          setSelectedCueSeq((s) => s + 1);
        }
        setSelectedIds((prev) => (prev.length === 0 ? prev : []));
        setSelectedItemId((prev) => (prev === null ? prev : null));
        setSelectedSubTarget((prev) => (prev === null ? prev : null));
        if (isNarrowViewport && !opts?.fromPlaybackFollow) {
          setInspectorDrawerOpen(true);
        }
      }
    },
    [isNarrowViewport],
  );

  const handleSelectTransition = useCallback(
    (transitionId: string | null, incomingItemId?: string) => {
      if (transitionId) {
        if (incomingItemId) {
          setSelectedIds([incomingItemId]);
          setSelectedItemId(incomingItemId);
        }
        setSelectedCueId(null);
        setSelectedSubTarget({ kind: 'transition', transitionId });
      } else {
        setSelectedSubTarget((prev) => (prev?.kind === 'transition' ? null : prev));
      }
    },
    [],
  );

  const showToast = useCallback((msg: string) => {
    setToast(stripIpcErrorPrefix(msg));
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 4000);
  }, []);

  const refreshProjects = useCallback(async (opts?: { showLoading?: boolean }) => {
    if (opts?.showLoading ?? !hasLoadedProjectsRef.current) {
      setLoadingDash(true);
    }
    try {
      const [active, allWithTrash] = await Promise.all([
        window.zrjdApi.listProjects(false),
        window.zrjdApi.listProjects(true),
      ]);
      const activeIds = new Set(active.map((p) => p.id));
      setProjects(active);
      setDeletedProjects(allWithTrash.filter((p) => !activeIds.has(p.id)));
      hasLoadedProjectsRef.current = true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDash(false);
    }
  }, [showToast]);

  const refreshImportedFonts = useCallback(async (cfgOverride?: RuntimeConfig | null) => {
    const cfg = cfgOverride ?? runtimeConfigRef.current;
    if (!cfg || cfg.smokeMode) return;
    try {
      const records = await window.zrjdApi.listImportedFonts?.();
      if (Array.isArray(records) && records.length > 0) {
        sharedFontRegistry.registerImportedFonts(records, cfg.decodeBaseUrl, cfg.decodeToken);
      }
    } catch {
      // ignore font preload failures
    }
  }, []);

  const enqueueProjectProxies = useCallback(
    (
      doc: ProjectDoc,
      qualityMode: PreviewQualityPref = previewQualityMode,
      resolution: ProxyResolutionPref = proxyResolution,
    ) => {
      if (qualityMode !== 'smooth' || runtimeConfig?.smokeMode) return;
      const contextKey = `${doc.id}|${qualityMode}|${resolution}`;
      if (proxyContextKeyRef.current !== contextKey) {
        enqueuedProxiesRef.current.clear();
        proxyContextKeyRef.current = contextKey;
      }
      for (const cachedId of enqueuedProxiesRef.current.keys()) {
        if (!doc.media[cachedId]) {
          enqueuedProxiesRef.current.delete(cachedId);
        }
      }
      for (const asset of Object.values(doc.media)) {
        if (asset.kind === 'video' && asset.src) {
          const entryKey = `${asset.src}|${qualityMode}|${resolution}`;
          if (enqueuedProxiesRef.current.get(asset.id) === entryKey) continue;
          enqueuedProxiesRef.current.set(asset.id, entryKey);
          void window.zrjdApi.requestProxyForAsset?.(asset.id, asset.src).catch(() => {
            if (enqueuedProxiesRef.current.get(asset.id) === entryKey) {
              enqueuedProxiesRef.current.delete(asset.id);
            }
          });
        }
      }
    },
    [previewQualityMode, proxyResolution, runtimeConfig?.smokeMode],
  );

  useEffect(() => {
    const nextKey = `${activeProject?.id ?? ''}|${previewQualityMode}|${proxyResolution}`;
    if (proxyContextKeyRef.current !== nextKey) {
      enqueuedProxiesRef.current.clear();
      proxyContextKeyRef.current = nextKey;
    }
  }, [activeProject?.id, previewQualityMode, proxyResolution]);

  // Initial bootstrap
  useEffect(() => {
    let cancelled = false;
    let autoUpdateTimer: ReturnType<typeof setTimeout> | null = null;
    const init = async () => {
      let cfg: RuntimeConfig;
      try {
        cfg = await window.zrjdApi.getRuntimeConfig();
      } catch (err) {
        if (!cancelled) {
          setLoadingDash(false);
          showToast(err instanceof Error ? err.message : String(err));
        }
        return;
      }
      if (cancelled) return;
      setRuntimeConfig(cfg);

      if (cfg.smokeMode) {
        const smokeDoc = createSmokeProjectDoc();
        setActiveProject(smokeDoc);
        setActiveTimelineId(smokeDoc.activeTimelineId);
        setLoadingDash(false);
        return;
      }

      void window.zrjdApi
        .getAppSettings?.()
        .then((appCfg) => {
          if (cancelled || !appCfg) return;
          if (appCfg.previewQualityMode === 'original' || appCfg.previewQualityMode === 'smooth') {
            setPreviewQualityMode(appCfg.previewQualityMode);
          }
          if (appCfg.proxyResolution === '540p' || appCfg.proxyResolution === '720p') {
            setProxyResolution(appCfg.proxyResolution);
          }
          if (typeof appCfg.autoAsrOnImport === 'boolean') {
            setAutoAsrOnImport(appCfg.autoAsrOnImport);
          }
          try {
            if (localStorage.getItem('zrjd.autoAsrOnImport') === '1') {
              setAutoAsrOnImport(true);
            }
            if (!hasExplicitSkinPref()) {
              if (appCfg.skinFamily) setSkinFamily(appCfg.skinFamily);
              if (appCfg.skinModePref) setSkinModePref(appCfg.skinModePref);
            }
            if (!hasExplicitLocalePref() && appCfg.locale) {
              setLocale(appCfg.locale);
            }
            if (!localStorage.getItem('cc.shortcuts.preset') && appCfg.shortcutPreset) {
              setShortcutPreset(appCfg.shortcutPreset);
            }
            if (appCfg.customKeymap && !localStorage.getItem('cc.shortcuts.custom')) {
              setCustomKeymap(appCfg.customKeymap);
            }
          } catch {
            // ignore storage errors
          }
          if (appCfg.autoCheckUpdate !== false && !autoUpdateCheckedRef.current) {
            autoUpdateCheckedRef.current = true;
            autoUpdateTimer = setTimeout(() => {
              if (cancelled) return;
              void window.zrjdApi
                .checkUpdate?.({ auto: true })
                .then((res) => {
                  if (cancelled || !res?.ok || !res.hasUpdate) return;
                  setAvailableUpdate(res);
                  let skipped = false;
                  try {
                    skipped = localStorage.getItem('zrjd.skippedUpdateVersion') === res.latestVersion;
                  } catch {
                    // ignore
                  }
                  setUpdateBannerDismissed(skipped);
                })
                .catch(() => {});
            }, 1500);
          }
        })
        .catch(() => {});

      void refreshImportedFonts(cfg);

      void window.zrjdApi
        .getPlayheadStates?.()
        .then((states) => {
          if (!cancelled && states) {
            hydrateProjectPlayheadCache(states);
          }
        })
        .catch(() => {});

      void window.zrjdApi
        .getHwPolicy()
        .then((hw) => {
          if (!cancelled) setHwPolicy(hw);
        })
        .catch(() => {});

      if (!cancelled) {
        await refreshProjects();
      }
    };
    void init();
    return () => {
      cancelled = true;
      if (autoUpdateTimer) clearTimeout(autoUpdateTimer);
    };
  }, [refreshProjects, refreshImportedFonts, showToast]);

  useEffect(() => {
    const unsub = window.zrjdApi?.onWindowHidden?.(() => {
      persistCurrentPlayhead();
      setIsPlaying(false);
      setShuttleSpeed(0);
    });
    return typeof unsub === 'function' ? unsub : undefined;
  }, [persistCurrentPlayhead]);

  // Forward timeline/preview playback activity to main-process ProxyManager
  useEffect(() => {
    if (runtimeConfig?.smokeMode) return;
    return subscribePlaybackActivity(() => {
      void window.zrjdApi.setPlaybackBusy?.(isPlaybackBusy()).catch(() => {});
    });
  }, [runtimeConfig?.smokeMode]);

  const openProjectById = useCallback(
    async (projectId: string, preserveEditorState = false): Promise<ProjectDoc | null> => {
      try {
        const res = await window.zrjdApi.openProject(projectId);
        const doc = res.doc;
        setActiveProject(doc);
        if (res.history) {
          setHistoryStats(res.history);
        }
        enqueueProjectProxies(doc);
        if (!preserveEditorState) {
          if (
            playheadOwnerRef.current.projectId &&
            playheadOwnerRef.current.projectId !== doc.id
          ) {
            cancelPendingPlayheadPersist();
            persistCurrentPlayhead();
          }
          if (!runtimeConfigRef.current?.smokeMode) {
            mergeProjectPlayheadSnapshot(doc.id, res.playheadState);
          }
          const restored = runtimeConfigRef.current?.smokeMode
            ? { timelineId: doc.activeTimelineId, frame: 0 }
            : resolveRestoredProjectPlayhead(
                loadProjectPlayheadState(doc.id),
                doc.activeTimelineId,
                Object.keys(doc.timelines),
                (tid) => {
                  const tl = doc.timelines[tid];
                  return tl ? Math.max(0, timelineDurationFrames(tl) - 1) : 0;
                },
              );
          cancelPendingPlayheadPersist();
          playheadOwnerRef.current = { projectId: doc.id, timelineId: restored.timelineId };
          activeProjectIdRef.current = doc.id;
          activeTimelineIdRef.current = restored.timelineId;
          playheadFrameRef.current = restored.frame;
          const restoredNavStack: string[] = [];
          if (restored.timelineId !== doc.activeTimelineId) {
            const candidateParents = [
              doc.activeTimelineId,
              ...Object.keys(doc.timelines).filter((tid) => tid !== doc.activeTimelineId),
            ];
            for (const parentTid of candidateParents) {
              if (parentTid === restored.timelineId) continue;
              const parentTl = doc.timelines[parentTid];
              if (
                parentTl &&
                Object.values(parentTl.items).some(
                  (it) => it.kind === 'sequence' && it.timelineId === restored.timelineId,
                )
              ) {
                restoredNavStack.push(parentTid);
                break;
              }
            }
          }
          setActiveTimelineId(restored.timelineId);
          setTimelineNavStack(restoredNavStack);
          resetPlayheadStore(restored.frame);
          setSelectedIds([]);
          setSelectedItemId(null);
          setSelectedCueId(null);
          setSelectedLibraryAssetId(null);
          setSelectedTrackId(
            doc.timelines[restored.timelineId]?.interaction?.selectedTrackId ?? null,
          );
          setIsPlaying(false);
          setShuttleSpeed(0);
          setSaveState('saved');
        } else {
          const prevTlId = activeTimelineIdRef.current;
          const nextTlId = doc.timelines[prevTlId] ? prevTlId : doc.activeTimelineId;
          playheadOwnerRef.current = { projectId: doc.id, timelineId: nextTlId };
          activeProjectIdRef.current = doc.id;
          activeTimelineIdRef.current = nextTlId;
          setActiveTimelineId(nextTlId);
          const nextTl = doc.timelines[nextTlId] ?? Object.values(doc.timelines)[0];
          const nextItems = nextTl?.items ?? {};
          setSelectedIds((prev) => prev.filter((id) => Boolean(nextItems[id])));
          setSelectedItemId((prev) => (prev && nextItems[prev] ? prev : null));
          setSelectedLibraryAssetId((prev) => (prev && doc.media[prev] ? prev : null));
          if (nextTl) {
            const maxFrame = Math.max(0, timelineDurationFrames(nextTl) - 1);
            const clamped = Math.max(0, Math.min(maxFrame, getPlayheadFrame()));
            playheadFrameRef.current = clamped;
            setPlayheadFrame(clamped);
          }
        }
        return doc;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    [cancelPendingPlayheadPersist, enqueueProjectProxies, persistCurrentPlayhead, showToast],
  );

  const handleRefreshDashboard = useCallback(async () => {
    if (refreshingDash) return;
    setRefreshingDash(true);
    try {
      await Promise.all([
        refreshProjects({ showLoading: false }),
        refreshImportedFonts(),
      ]);
      showToast(tt('已刷新工程列表', 'Projects refreshed'));
    } finally {
      setRefreshingDash(false);
    }
  }, [refreshingDash, refreshProjects, refreshImportedFonts, showToast, tt]);

  const handleRefreshActiveProject = useCallback(async () => {
    if (!activeProject || refreshingProject) return;
    const projectId = activeProject.id;
    const prevRevision = activeProject.revision;
    setRefreshingProject(true);
    try {
      if (runtimeConfig?.smokeMode) {
        showToast(tt('已是最新版本', 'Already up to date'));
        return;
      }
      const [reloadedDoc] = await Promise.all([
        openProjectById(projectId, true),
        refreshImportedFonts(),
        window.zrjdApi
          .getProjectLock(projectId)
          .then((st) => setLockStatus((prev) => (isSameProjectLockStatus(prev, st) ? prev : st)))
          .catch(() => {}),
        window.zrjdApi
          .listWatchDirs?.(projectId)
          .then((rules) => {
            if (Array.isArray(rules)) setWatchRules(rules);
          })
          .catch(() => {}),
      ]);
      if (reloadedDoc) {
        setSaveState('saved');
        if (reloadedDoc.revision !== prevRevision) {
          showToast(
            tt('已同步最新修改（第 {rev} 次保存）', 'Synced latest edits (Save #{rev})', {
              rev: reloadedDoc.revision,
            }),
          );
        } else {
          showToast(tt('已是最新版本', 'Already up to date'));
        }
      }
    } finally {
      setRefreshingProject(false);
    }
  }, [
    activeProject,
    refreshingProject,
    runtimeConfig?.smokeMode,
    openProjectById,
    refreshImportedFonts,
    showToast,
    tt,
  ]);

  // Subscribe to MCP/CLI committed events -> atomic UI reload preserving playhead & zoom
  useEffect(() => {
    if (!activeProject || runtimeConfig?.smokeMode) return;
    const projectId = activeProject.id;
    const unsub = window.zrjdApi.onProjectCommitted((ev) => {
      if (ev.projectId === projectId) {
        void openProjectById(projectId, true);
      }
    });
    return unsub;
  }, [activeProject?.id, runtimeConfig?.smokeMode, openProjectById]);

  const triggerAutoAsrForAssets = useCallback(
    (
      projId: string,
      importedList: ReadonlyArray<{ id?: string; kind?: string; src?: string; name?: string }>,
    ) => {
      const wantAutoAsr =
        autoAsrOnImportRef.current ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('zrjd.autoAsrOnImport') === '1');
      if (!wantAutoAsr || importedList.length === 0) return;
      if (!window.zrjdApi.discoverAsrEnvironment || !window.zrjdApi.transcribeLocalAsr) return;

      const candidates = importedList.filter((item) => {
        if (!item?.src || (item.kind !== 'video' && item.kind !== 'audio')) return false;
        const key = item.id ?? item.src;
        if (autoAsrInflightRef.current.has(key)) return false;
        autoAsrInflightRef.current.add(key);
        return true;
      });
      if (candidates.length === 0) return;

      void (async () => {
        try {
          const env = await window.zrjdApi.discoverAsrEnvironment();
          if (!env?.ready || activeProjectIdRef.current !== projId) return;
          let completedAny = false;
          for (const item of candidates) {
            if (activeProjectIdRef.current !== projId) return;
            await window.zrjdApi.transcribeLocalAsr({
              projectId: projId,
              assetId: item.id,
              srcPath: item.src!,
            });
            completedAny = true;
          }
          if (!completedAny || activeProjectIdRef.current !== projId) return;
          await openProjectById(projId, true);
          if (activeProjectIdRef.current !== projId) return;
          showToast(tt('已完成新素材自动语音识别', 'Auto speech recognition completed for imported media'));
        } catch {
          // Background auto-ASR is optional and non-blocking
        } finally {
          for (const item of candidates) {
            autoAsrInflightRef.current.delete(item.id ?? item.src ?? '');
          }
        }
      })();
    },
    [openProjectById, showToast, tt],
  );

  // Directory watch rules & auto-import event subscription
  useEffect(() => {
    if (!activeProject || runtimeConfig?.smokeMode) {
      setWatchRules([]);
      return;
    }
    const projectId = activeProject.id;
    let alive = true;
    void window.zrjdApi
      .listWatchDirs?.(projectId)
      .then((rules) => {
        if (alive && Array.isArray(rules)) setWatchRules(rules);
      })
      .catch(() => {});

    const unsub = window.zrjdApi.onWatchImportEvent?.((ev) => {
      if (ev.projectId !== projectId) return;
      if (ev.status === 'imported') {
        void openProjectById(projectId, true).then((reloadedDoc) => {
          if (!reloadedDoc || activeProjectIdRef.current !== projectId) return;
          const allAssets = Object.values(reloadedDoc.media);
          const matched =
            (ev.assetId ? reloadedDoc.media[ev.assetId] : undefined) ??
            allAssets.find((a) => a.originalFilePath === ev.filePath || a.src === ev.filePath);
          if (matched) {
            triggerAutoAsrForAssets(projectId, [matched]);
          }
        });
        showToast(tt('监听目录已自动导入新素材', 'Auto-imported media from watched folder'));
      } else if (ev.status === 'error' && ev.message) {
        showToast(ev.message);
      }
    });

    return () => {
      alive = false;
      unsub?.();
    };
  }, [activeProject?.id, openProjectById, runtimeConfig?.smokeMode, showToast, triggerAutoAsrForAssets, tt]);

  // Poll project lock status to reflect external MCP/CLI editing sessions
  useEffect(() => {
    if (!activeProject || runtimeConfig?.smokeMode) {
      setLockStatus({ locked: false, lock: null, alive: false });
      setReadOnlyAcknowledgedProjectId(null);
      return;
    }
    let alive = true;
    const projectId = activeProject.id;
    setLockStatus({ locked: false, lock: null, alive: false });
    setReadOnlyAcknowledgedProjectId((prev) => (prev === projectId ? prev : null));
    const check = () => {
      void window.zrjdApi
        .getProjectLock(projectId)
        .then((st) => {
          if (!alive) return;
          setLockStatus((prev) => (isSameProjectLockStatus(prev, st) ? prev : st));
        })
        .catch(() => {});
    };
    check();
    const timer = setInterval(check, 1500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [activeProject?.id, runtimeConfig?.smokeMode]);

  const activeTimeline = useMemo(() => {
    if (!activeProject) return null;
    return (
      activeProject.timelines[activeTimelineId] ??
      activeProject.timelines[activeProject.activeTimelineId] ??
      Object.values(activeProject.timelines)[0] ??
      null
    );
  }, [activeProject, activeTimelineId]);

  const totalFrames = useMemo(
    () =>
      activeTimeline
        ? Math.max(1, timelineDurationFrames(activeTimeline))
        : 1,
    [activeTimeline?.items, activeTimeline?.fps],
  );

  const shuttleSpeedRef = useRef(shuttleSpeed);
  shuttleSpeedRef.current = shuttleSpeed;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  const handlePausePlayback = useCallback(() => {
    if (!isPlayingRef.current && shuttleSpeedRef.current === 0) return;
    isPlayingRef.current = false;
    shuttleSpeedRef.current = 0;
    AudioPlaybackEngine.getActiveInstance()?.pause();
    setShuttleSpeed(0);
    setIsPlaying(false);
  }, []);
  const activeTimelineRef = useRef(activeTimeline);
  activeTimelineRef.current = activeTimeline;
  const seekSeqRef = useRef(0);
  const seekEventRef = useRef(seekEvent);
  seekEventRef.current = seekEvent;

  const seekToFrame = useCallback(
    (frame: number) => {
      const clamped = Math.max(0, Math.min(Math.max(0, totalFrames - 1), Math.round(frame)));
      const seq = seekSeqRef.current + 1;
      seekSeqRef.current = seq;
      playheadFrameRef.current = clamped;
      const engine = AudioPlaybackEngine.getActiveInstance();
      const fps = Math.max(1, activeTimelineRef.current?.fps ?? 30);
      let audioSynced = false;
      if (
        engine &&
        (isPlayingRef.current || shuttleSpeedRef.current !== 0 || engine.isShuttlePlaying())
      ) {
        engine.seek(clamped / fps);
        audioSynced = true;
      }
      const nextEvent = { frame: clamped, seq, audioSynced };
      seekEventRef.current = nextEvent;
      setPlayheadFrame(clamped);
      setSeekEvent(nextEvent);
    },
    [totalFrames],
  );

  useEffect(() => {
    if (effectivePlaying) setHoverPlayheadFrame(null);
  }, [effectivePlaying]);

  useEffect(() => {
    setHoverPlayheadFrame(null);
  }, [activeTimelineId]);

  // J/K/L shuttle playback loop (RAF + pitch-preserved WSOLA AudioPlaybackEngine)
  const shuttleTimelineId = activeTimeline?.id ?? null;
  const shuttleTimelineFps = activeTimeline?.fps ?? 0;

  useEffect(() => {
    if (!shuttleTimelineId) {
      AudioPlaybackEngine.syncActiveShuttle(0, 0);
      return;
    }
    const fps = Math.max(1, shuttleTimelineFps);
    if (shuttleSpeed === 0 || shuttleSpeed === 1) {
      if (shuttleSpeed === 0) {
        AudioPlaybackEngine.syncActiveShuttle(0, playheadFrameRef.current / fps);
      }
      return;
    }

    const maxFrame = Math.max(0, totalFrames - 1);
    let startFrame = playheadFrameRef.current;
    const startSec = startFrame / fps;
    const stride = computeShuttleFrameStride(fps, shuttleSpeed);
    AudioPlaybackEngine.syncActiveShuttle(shuttleSpeed, startSec);

    let rafId = 0;
    let cancelled = false;
    let startPerfMs = performance.now();
    let lastSeenSeekSeq = seekEventRef.current?.seq ?? 0;

    const stepLoop = () => {
      if (cancelled) return;
      const latestSeek = seekEventRef.current;
      if (latestSeek && latestSeek.seq !== lastSeenSeekSeq) {
        lastSeenSeekSeq = latestSeek.seq;
        startFrame = latestSeek.frame;
        startPerfMs = performance.now();
      }
      const engine = AudioPlaybackEngine.getActiveInstance();
      let rawFrame: number;
      if (engine && engine.isShuttlePlaying() && engine.getShuttleSpeed() === shuttleSpeed) {
        if (!engine.isClockAnchored()) {
          const heldFrame = Math.max(0, Math.min(maxFrame, Math.round(engine.getCurrentTimeSec() * fps)));
          startFrame = heldFrame;
          startPerfMs = performance.now();
          if (heldFrame !== playheadFrameRef.current) {
            setPlayheadFrame(heldFrame);
          }
          rafId = requestAnimationFrame(stepLoop);
          return;
        }
        rawFrame = engine.getCurrentTimeSec() * fps;
        startFrame = rawFrame;
        startPerfMs = performance.now();
      } else {
        const elapsedSec = (performance.now() - startPerfMs) / 1000;
        rawFrame = startFrame + elapsedSec * fps * shuttleSpeed;
      }
      if (rawFrame <= 0 && shuttleSpeed < 0) {
        setPlayheadFrame(0);
        setShuttleSpeed(0);
        return;
      }
      if (rawFrame >= maxFrame && shuttleSpeed > 0) {
        setPlayheadFrame(maxFrame);
        setShuttleSpeed(0);
        return;
      }
      const quantized = quantizeShuttleFrame(rawFrame, shuttleSpeed, fps, maxFrame);
      const cur = playheadFrameRef.current;
      const isInitialGridBackstep =
        stride > 1 &&
        Math.abs(quantized - cur) < stride &&
        ((shuttleSpeed > 0 && quantized < cur) || (shuttleSpeed < 0 && quantized > cur));
      if (quantized !== cur && !isInitialGridBackstep) {
        setPlayheadFrame(quantized);
      }
      engine?.tick();
      rafId = requestAnimationFrame(stepLoop);
    };
    rafId = requestAnimationFrame(stepLoop);

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      AudioPlaybackEngine.syncActiveShuttle(0, playheadFrameRef.current / fps);
    };
  }, [shuttleSpeed, shuttleTimelineId, shuttleTimelineFps, totalFrames]);

  const selectedItem: TimelineItem | null = useMemo(() => {
    if (!activeTimeline || !selectedItemId) return null;
    return activeTimeline.items[selectedItemId] ?? null;
  }, [activeTimeline, selectedItemId]);

  const selectedItems: TimelineItem[] = useMemo(() => {
    if (!activeTimeline) return [];
    const ids =
      selectedIds.length > 0
        ? selectedIds
        : selectedItemId
          ? [selectedItemId]
          : [];
    return ids
      .map((id) => activeTimeline.items[id])
      .filter((it): it is TimelineItem => Boolean(it));
  }, [activeTimeline, selectedIds, selectedItemId]);

  const externalLocked = Boolean(
    lockStatus.locked && lockStatus.lock && lockStatus.lock.owner !== 'ui',
  );

  const isPersistenceError = (toolName: string, message: string): boolean => {
    if (toolName === 'undo_last_change' || toolName === 'redo_last_change') return false;
    return /EACCES|EBUSY|ENOSPC|EPERM|ENOENT|写入失败|保存失败|锁|IPC|network|Failed to fetch/i.test(
      message,
    );
  };

  const deriveInspectorItemCoalesceKey = (
    updates: ReadonlyArray<Record<string, unknown>>,
  ): string | undefined => {
    if (updates.length === 0) return undefined;
    const parts: string[] = [];
    for (const u of updates) {
      const id = typeof u.itemId === 'string' ? u.itemId : '';
      if (!id || u.clearKeyframes !== undefined) return undefined;
      const keys: string[] = [];
      for (const [k, v] of Object.entries(u)) {
        if (k === 'itemId') continue;
        if (typeof v === 'boolean') return undefined;
        if (k === 'keyframes' && v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [prop, arr] of Object.entries(v as Record<string, unknown>)) {
            const len = Array.isArray(arr) ? arr.length : 0;
            keys.push(`kf:${prop}:len=${len}`);
          }
        } else if (
          (k === 'transform' || k === 'colorGrade' || k === 'filters' || k === 'mask') &&
          v &&
          typeof v === 'object' &&
          !Array.isArray(v)
        ) {
          const subKeys = Object.keys(v as Record<string, unknown>).sort().join(',');
          keys.push(`${k}:${subKeys}`);
        } else {
          keys.push(k);
        }
      }
      if (keys.length === 0) return undefined;
      keys.sort();
      parts.push(`${id}[${keys.join(',')}]`);
    }
    return `ui:item:${parts.join('|')}`;
  };

  const uiMutationChainRef = useRef<Promise<void>>(Promise.resolve());
  const coalescedCaptionWriteRef = useRef<{
    key: string;
    projectId: string;
    timelineId: string;
    args: Record<string, unknown>;
    flushTimer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const lastOptimisticHistoryKeyRef = useRef<{ key: string; at: number } | null>(null);
  const enqueueProjectProxiesRef = useRef(enqueueProjectProxies);
  enqueueProjectProxiesRef.current = enqueueProjectProxies;

  const applyCommittedDocInPlace = useCallback(
    (doc: ProjectDoc, history?: { undoDepth: number; redoDepth: number }) => {
      const prevDoc = activeProjectRef.current;
      activeProjectRef.current = doc;
      setActiveProject(doc);
      if (history) {
        setHistoryStats(history);
      }
      if (!prevDoc || prevDoc.media !== doc.media) {
        enqueueProjectProxiesRef.current(doc);
      }
      const prevTlId = activeTimelineIdRef.current;
      const nextTlId = doc.timelines[prevTlId] ? prevTlId : doc.activeTimelineId;
      if (nextTlId !== prevTlId) {
        playheadOwnerRef.current = { projectId: doc.id, timelineId: nextTlId };
        activeTimelineIdRef.current = nextTlId;
        setActiveTimelineId(nextTlId);
      }
      const nextTl = doc.timelines[nextTlId] ?? Object.values(doc.timelines)[0];
      if (nextTl) {
        activeTimelineRef.current = nextTl;
        const nextItems = nextTl.items ?? {};
        setSelectedIds((prev) => {
          const filtered = prev.filter((id) => Boolean(nextItems[id]));
          return filtered.length === prev.length ? prev : filtered;
        });
        setSelectedItemId((prev) => (prev && nextItems[prev] ? prev : null));
        setSelectedLibraryAssetId((prev) => (prev && doc.media[prev] ? prev : null));
        const maxFrame = Math.max(0, timelineDurationFrames(nextTl) - 1);
        const curPlayhead = getPlayheadFrame();
        const clamped = Math.max(0, Math.min(maxFrame, curPlayhead));
        if (clamped !== curPlayhead) {
          playheadFrameRef.current = clamped;
          setPlayheadFrame(clamped);
        }
      }
    },
    [],
  );

  const dispatchBackgroundCaptionWrite = useCallback(
    (projectId: string, timelineId: string, deterministicArgs: Record<string, unknown>) => {
      inFlightUiToolCountRef.current += 1;
      setSaveState('saving');
      beginRendererBusy();
      let persistFailed = false;
      const run = uiMutationChainRef.current
        .catch(() => {})
        .then(async () => {
          const res = await window.zrjdApi.executeTool('edit_captions', {
            projectId,
            timelineId,
            autoCommit: true,
            ...deterministicArgs,
            _uiSyncMode: 'meta',
          });
          lastFailedMutationRef.current = null;
          const syncMeta =
            res && typeof res === 'object'
              ? (res._uiSync as { history?: { undoDepth: number; redoDepth: number } } | undefined)
              : undefined;
          if (syncMeta?.history) {
            setHistoryStats(syncMeta.history);
          }
        })
        .catch(async (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (isPersistenceError('edit_captions', msg)) {
            persistFailed = true;
            lastFailedMutationRef.current = { toolName: 'edit_captions', args: deterministicArgs };
            setSaveState('error');
          }
          showToast(msg);
          if (activeProjectIdRef.current === projectId) {
            await openProjectByIdRef.current(projectId, true);
          }
        })
        .finally(() => {
          inFlightUiToolCountRef.current = Math.max(0, inFlightUiToolCountRef.current - 1);
          if (!persistFailed && inFlightUiToolCountRef.current === 0) {
            setSaveState('saved');
          }
          endRendererBusy();
        });
      uiMutationChainRef.current = run;
    },
    [beginRendererBusy, endRendererBusy, showToast],
  );

  const flushCoalescedCaptionWrite = useCallback(() => {
    const pending = coalescedCaptionWriteRef.current;
    if (!pending) return;
    coalescedCaptionWriteRef.current = null;
    if (pending.flushTimer !== null) {
      clearTimeout(pending.flushTimer);
    }
    dispatchBackgroundCaptionWrite(pending.projectId, pending.timelineId, pending.args);
  }, [dispatchBackgroundCaptionWrite]);

  useEffect(() => {
    return () => {
      flushCoalescedCaptionWrite();
    };
  }, [flushCoalescedCaptionWrite]);

  const handleUpdateCaptions = useCallback(
    async (args: Record<string, unknown>): Promise<Record<string, unknown> | boolean> => {
      const proj = activeProjectRef.current;
      const tl = activeTimelineRef.current;
      if (!proj || !tl) return false;

      let updatedTl: typeof tl;
      let result: Record<string, unknown>;
      let deterministicArgs: Record<string, unknown>;
      try {
        const applied = applyCaptionsActionImmutable(tl, args);
        updatedTl = applied.timeline;
        result = applied.result;
        deterministicArgs = applied.deterministicArgs;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(msg);
        return false;
      }

      const now = Date.now();
      const coalesceKey =
        typeof deterministicArgs.historyCoalesceKey === 'string' &&
        deterministicArgs.historyCoalesceKey.trim()
          ? deterministicArgs.historyCoalesceKey.trim()
          : undefined;

      // Optimistic zero-latency UI update (only caption track objects change; items/video/audio refs stay ===)
      const nextDoc: ProjectDoc = {
        ...proj,
        revision: proj.revision + 1,
        updatedAt: new Date().toISOString(),
        timelines: {
          ...proj.timelines,
          [tl.id]: updatedTl,
        },
      };
      activeProjectRef.current = nextDoc;
      activeTimelineRef.current = updatedTl;
      setActiveProject(nextDoc);

      const action = String(args.action ?? '').trim();
      const isReadOnlyCaptionAction =
        action === 'source_list' ||
        (action === 'template' && !args.templatePreset && !args.preset) ||
        (action === 'track' && args.list === true);
      if (!isReadOnlyCaptionAction) {
        const lastKey = lastOptimisticHistoryKeyRef.current;
        const shouldCoalesceHistory =
          Boolean(coalesceKey && lastKey && lastKey.key === coalesceKey && now - lastKey.at <= 1000);
        if (!shouldCoalesceHistory) {
          setHistoryStats((prev) => ({
            undoDepth: Math.min(100, prev.undoDepth + 1),
            redoDepth: 0,
          }));
        }
        lastOptimisticHistoryKeyRef.current = coalesceKey ? { key: coalesceKey, at: now } : null;

        if (coalesceKey && (action === 'style' || action === 'layout')) {
          const prevPending = coalescedCaptionWriteRef.current;
          if (
            prevPending &&
            (prevPending.key !== coalesceKey ||
              prevPending.projectId !== proj.id ||
              prevPending.timelineId !== tl.id)
          ) {
            flushCoalescedCaptionWrite();
          }
          const existing = coalescedCaptionWriteRef.current;
          if (existing?.flushTimer) {
            clearTimeout(existing.flushTimer);
          }
          const flushTimer = setTimeout(() => {
            flushCoalescedCaptionWrite();
          }, 90);
          coalescedCaptionWriteRef.current = {
            key: coalesceKey,
            projectId: proj.id,
            timelineId: tl.id,
            args: deterministicArgs,
            flushTimer,
          };
        } else {
          flushCoalescedCaptionWrite();
          dispatchBackgroundCaptionWrite(proj.id, tl.id, deterministicArgs);
        }
      }

      return result;
    },
    [dispatchBackgroundCaptionWrite, flushCoalescedCaptionWrite, showToast],
  );

  const runUiToolWithResult = useCallback(
    async (
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown> | undefined> => {
      if (toolName === 'edit_captions') {
        const res = await handleUpdateCaptions(args);
        return res && typeof res === 'object' ? res : undefined;
      }
      const proj = activeProjectRef.current;
      if (!proj) return undefined;
      const targetTimelineId = activeTimelineRef.current?.id ?? proj.activeTimelineId;
      flushCoalescedCaptionWrite();
      inFlightUiToolCountRef.current += 1;
      setSaveState('saving');
      beginRendererBusy();
      let persistFailed = false;
      const prevTask = uiMutationChainRef.current;
      let capturedResult: Record<string, unknown> | undefined;
      const run = prevTask
        .catch(() => {})
        .then(async () => {
          const res = await window.zrjdApi.executeTool(toolName, {
            projectId: proj.id,
            timelineId: targetTimelineId,
            autoCommit: true,
            ...args,
            _uiSyncMode: 'full',
          });
          lastFailedMutationRef.current = null;
          const syncPayload =
            res && typeof res === 'object'
              ? (res._uiSync as
                  | { doc?: ProjectDoc; history?: { undoDepth: number; redoDepth: number } }
                  | undefined)
              : undefined;
          if (syncPayload?.doc) {
            if (activeProjectIdRef.current === proj.id) {
              applyCommittedDocInPlace(syncPayload.doc, syncPayload.history);
            }
          } else if (activeProjectIdRef.current === proj.id) {
            await openProjectByIdRef.current(proj.id, true);
          }
          capturedResult = res;
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (isPersistenceError(toolName, msg)) {
            persistFailed = true;
            lastFailedMutationRef.current = { toolName, args };
            setSaveState('error');
          }
          showToast(msg);
          capturedResult = undefined;
        })
        .finally(() => {
          inFlightUiToolCountRef.current = Math.max(0, inFlightUiToolCountRef.current - 1);
          if (!persistFailed && inFlightUiToolCountRef.current === 0) {
            setSaveState('saved');
          }
          endRendererBusy();
        });
      uiMutationChainRef.current = run;
      await run;
      return capturedResult;
    },
    [
      applyCommittedDocInPlace,
      beginRendererBusy,
      endRendererBusy,
      flushCoalescedCaptionWrite,
      handleUpdateCaptions,
      showToast,
    ],
  );

  const runUiTool = useCallback(
    async (toolName: string, args: Record<string, unknown>): Promise<void> => {
      await runUiToolWithResult(toolName, args);
    },
    [runUiToolWithResult],
  );

  const handleTakeoverProjectLock = useCallback(async () => {
    const proj = activeProjectRef.current;
    if (!proj) return;
    await runUiTool('recover_edit_session', { force: true });
    try {
      const st = await window.zrjdApi.getProjectLock(proj.id);
      setLockStatus((prev) => (isSameProjectLockStatus(prev, st) ? prev : st));
      const stillExternal = Boolean(st.locked && st.lock && st.lock.owner !== 'ui');
      if (!stillExternal) {
        setReadOnlyAcknowledgedProjectId((prev) => (prev === proj.id ? null : prev));
      }
    } catch {
      // keep existing lockStatus if re-check fails
    }
  }, [runUiTool]);

  const handleOpenTranscriptWorkspace = useCallback(() => {
    setShowTranscriptWorkspace(true);
  }, []);

  const handleSaveItemTranscript = useCallback(
    async (itemId: string, words: TranscriptWord[]) => {
      await runUiTool('edit_item', { updates: [{ itemId, transcript: words }] });
    },
    [runUiTool],
  );

  const getLivePlayheadFrame = useCallback(() => getPlayheadFrame(), []);

  const groupByItemId = useMemo(() => {
    const map = new Map<string, TimelineLinkGroup>();
    const groups = activeTimeline?.linkGroups;
    if (!groups?.length) return map;
    for (const grp of groups) {
      if (grp.mode !== 'group') continue;
      for (const id of grp.itemIds) {
        if (!map.has(id)) map.set(id, grp);
      }
    }
    return map;
  }, [activeTimeline?.linkGroups]);

  const resolveSelectionIds = useCallback(
    (anchorId?: string, unlockedOnly = false): string[] => {
      if (!activeTimeline) return [];
      const currentSet = new Set<string>();
      if (selectedIds.length > 0) {
        for (const id of selectedIds) {
          if (activeTimeline.items[id]) currentSet.add(id);
        }
      } else if (selectedItemId && activeTimeline.items[selectedItemId]) {
        currentSet.add(selectedItemId);
      }

      const base =
        anchorId && !currentSet.has(anchorId)
          ? [anchorId]
          : currentSet.size > 0
            ? [...currentSet]
            : anchorId
              ? [anchorId]
              : [];

      const expanded = new Set<string>();
      for (const id of base) {
        if (!activeTimeline.items[id]) continue;
        expanded.add(id);
        const grp = groupByItemId.get(id);
        if (grp) {
          for (const memberId of grp.itemIds) {
            if (activeTimeline.items[memberId]) expanded.add(memberId);
          }
        }
      }

      const out: string[] = [];
      for (const id of expanded) {
        const item = activeTimeline.items[id];
        if (!item) continue;
        if (unlockedOnly && activeTimeline.tracks[item.track]?.locked) continue;
        out.push(id);
      }
      return out;
    },
    [activeTimeline, groupByItemId, selectedIds, selectedItemId],
  );

  const handleCopyItems = useCallback(
    (anchorId?: string) => {
      if (!activeTimeline) return;
      const ids = resolveSelectionIds(anchorId, false);
      const copied = ids
        .map((id) => activeTimeline.items[id])
        .filter((it): it is TimelineItem => Boolean(it))
        .map((it) => structuredClone(it));
      if (copied.length === 0) return;
      clipboardItemsRef.current = copied;
      setClipboardCount(copied.length);
      if (copied[0]) {
        fxClipboardRef.current = {
          filters: copied[0].filters ? structuredClone(copied[0].filters) : undefined,
          transform: copied[0].transform ? structuredClone(copied[0].transform) : undefined,
          zoom: copied[0].zoom ? structuredClone(copied[0].zoom) : undefined,
          effects: copied[0].effects ? structuredClone(copied[0].effects) : undefined,
          mask: copied[0].mask ? structuredClone(copied[0].mask) : undefined,
          fadeInFrames: copied[0].fadeInFrames,
          fadeOutFrames: copied[0].fadeOutFrames,
          volume: copied[0].volume,
          keyframes: copied[0].keyframes ? structuredClone(copied[0].keyframes) : undefined,
        };
        setHasFxClipboard(true);
      }
      showToast(tt('已复制 {n} 个片段', 'Copied {n} clip(s)', { n: copied.length }));
    },
    [activeTimeline, resolveSelectionIds, showToast, tt],
  );

  const handleCutItems = useCallback(
    async (anchorId?: string) => {
      if (!activeTimeline || externalLocked) return;
      const ids = resolveSelectionIds(anchorId, true);
      if (ids.length === 0) return;
      const copied = ids
        .map((id) => activeTimeline.items[id])
        .filter((it): it is TimelineItem => Boolean(it))
        .map((it) => structuredClone(it));
      clipboardItemsRef.current = copied;
      setClipboardCount(copied.length);
      await runUiTool('edit_item', {
        deletes: ids.map((itemId) => ({ itemId, ripple: false })),
      });
      handleSelectItemIds([]);
    },
    [activeTimeline, externalLocked, handleSelectItemIds, resolveSelectionIds, runUiTool],
  );

  const readInteractionMainMagnet = useCallback(
    (tl: NonNullable<typeof activeTimeline>): boolean => {
      if (typeof tl.interaction?.mainTrackMagnet === 'boolean') return tl.interaction.mainTrackMagnet;
      if (typeof tl.interaction?.magnet === 'boolean') return tl.interaction.magnet;
      try {
        const raw =
          typeof localStorage !== 'undefined'
            ? localStorage.getItem(`zrjd.tl.${tl.id}.mainTrackMagnet`)
            : null;
        if (raw === '0') return false;
        if (raw === '1') return true;
      } catch {
        // ignore
      }
      return true;
    },
    [],
  );

  const readInteractionPreviewAxis = useCallback(
    (tl: NonNullable<typeof activeTimeline>): boolean => {
      if (typeof tl.interaction?.previewAxis === 'boolean') return tl.interaction.previewAxis;
      try {
        const raw =
          typeof localStorage !== 'undefined'
            ? localStorage.getItem(`zrjd.tl.${tl.id}.previewAxis`)
            : null;
        if (raw === '1') return true;
        if (raw === '0') return false;
      } catch {
        // ignore
      }
      return false;
    },
    [],
  );

  const readInteractionCollisionMode = useCallback(
    (tl: NonNullable<typeof activeTimeline>): DragCollisionMode => {
      if (tl.interaction?.dragCollisionMode) return tl.interaction.dragCollisionMode;
      try {
        const raw =
          typeof localStorage !== 'undefined'
            ? localStorage.getItem(`zrjd.tl.${tl.id}.dragCollisionMode`)
            : null;
        if (raw === 'forbid' || raw === 'overwrite' || raw === 'ripple') return raw;
      } catch {
        // ignore
      }
      return 'forbid';
    },
    [],
  );

  // Auto-prune stale sub-selection when timeline/selection changes
  useEffect(() => {
    if (!activeTimeline || !selectedSubTarget) return;
    if (selectedSubTarget.kind === 'transition') {
      const exists = Boolean(activeTimeline.transitions?.[selectedSubTarget.transitionId]);
      if (!exists) setSelectedSubTarget(null);
      return;
    }
    if (selectedItemId !== selectedSubTarget.itemId) {
      setSelectedSubTarget(null);
      return;
    }
    const item = activeTimeline.items[selectedSubTarget.itemId];
    if (!item) {
      setSelectedSubTarget(null);
      return;
    }
    if (selectedSubTarget.kind === 'effect') {
      const hasFx = (item.effects ?? []).some((e) => e.id === selectedSubTarget.effectId);
      if (!hasFx) setSelectedSubTarget(null);
    } else if (selectedSubTarget.kind === 'mask') {
      if (!item.mask) setSelectedSubTarget(null);
    } else if (selectedSubTarget.kind === 'motion-keyframe') {
      const hasX = (item.keyframes?.x ?? []).some((k) => k.frame === selectedSubTarget.localFrame);
      const hasY = (item.keyframes?.y ?? []).some((k) => k.frame === selectedSubTarget.localFrame);
      if (!hasX && !hasY) setSelectedSubTarget(null);
    }
  }, [activeTimeline, selectedItemId, selectedSubTarget]);

  const deleteCurrentSelection = useCallback(
    async (ripple: boolean): Promise<boolean> => {
      if (!activeTimeline || externalLocked) return false;

      // Priority 1: Active sub-target (effect / mask / motion-keyframe / transition)
      if (selectedSubTarget) {
        if (selectedSubTarget.kind === 'transition') {
          const exists = Boolean(activeTimeline.transitions?.[selectedSubTarget.transitionId]);
          if (!exists) {
            setSelectedSubTarget(null);
            return false;
          }
          await runUiTool('edit_item', {
            deletes: [{ type: 'transition', id: selectedSubTarget.transitionId }],
          });
          setSelectedSubTarget(null);
          showToast(tt('已删除转场', 'Transition removed'));
          return true;
        }

        const item = activeTimeline.items[selectedSubTarget.itemId];
        if (!item) {
          setSelectedSubTarget(null);
          return false;
        }
        if (activeTimeline.tracks[item.track]?.locked) {
          showToast(tt('所选片段所在轨道已锁定，无法执行此操作', 'Selected clips are on locked tracks'));
          return false;
        }

        if (selectedSubTarget.kind === 'effect') {
          await runUiTool('manage_effects', {
            action: 'remove',
            targetItemId: item.id,
            effectId: selectedSubTarget.effectId,
          });
          setSelectedSubTarget(null);
          showToast(
            selectedSubTarget.label
              ? tt('已移除{label}', 'Removed {label}', { label: selectedSubTarget.label })
              : tt('已移除效果', 'Effect removed'),
          );
          return true;
        }

        if (selectedSubTarget.kind === 'mask') {
          await runUiTool('edit_item', {
            updates: [{ itemId: item.id, mask: null }],
          });
          setSelectedSubTarget(null);
          showToast(tt('已移除蒙版', 'Mask removed'));
          return true;
        }

        if (selectedSubTarget.kind === 'motion-keyframe') {
          const nextKf = {
            ...(item.keyframes ?? {}),
            x: (item.keyframes?.x ?? []).filter((k) => k.frame !== selectedSubTarget.localFrame),
            y: (item.keyframes?.y ?? []).filter((k) => k.frame !== selectedSubTarget.localFrame),
          };
          await runUiTool('edit_item', {
            updates: [{ itemId: item.id, keyframes: nextKf }],
          });
          setSelectedSubTarget(null);
          showToast(tt('已删除位置关键帧', 'Position keyframe removed'));
          return true;
        }
      }

      // Priority 2: Selected subtitle cue
      if (selectedCueId) {
        const capTracks = activeTimeline.trackOrder.filter(
          (tid) => trackKindOfTimeline(activeTimeline, tid) === 'caption',
        );
        if (capTracks.length === 0 && activeTimeline.captions) {
          capTracks.push('C1');
        }
        for (const tid of capTracks) {
          const cues = extractEditableCuesForTrack(activeTimeline, tid);
          const match = cues.find((c) => c.id === selectedCueId);
          if (!match) continue;
          if (activeTimeline.tracks[tid]?.locked) {
            showToast(tt('字幕轨已锁定，无法修改', 'Caption track is locked'));
            return false;
          }
          const rid = match.id.startsWith('cue-idx-') ? undefined : match.id;
          await runUiTool('edit_captions', {
            action: 'cue_remove',
            captionTrackId: tid,
            json: {
              ...(rid ? { cueId: rid } : {}),
              index: match.index,
            },
          });
          setSelectedCueId(null);
          showToast(tt('已删除选中字幕', 'Caption cue deleted'));
          return true;
        }
        setSelectedCueId(null);
        return false;
      }

      // Priority 3: Selected timeline clips
      const currentSelection =
        selectedIds.length > 0
          ? selectedIds.filter((id) => Boolean(activeTimeline.items[id]))
          : selectedItemId && activeTimeline.items[selectedItemId]
            ? [selectedItemId]
            : [];
      if (currentSelection.length === 0) return false;

      const mainId = getMainTrackId(activeTimeline);
      const magnetOn = readInteractionMainMagnet(activeTimeline);
      const linkageOn = activeTimeline.interaction?.linkage === true;

      const expanded = new Set<string>();
      for (const id of currentSelection) {
        if (!activeTimeline.items[id]) continue;
        expanded.add(id);
        const grp = groupByItemId.get(id);
        if (grp) {
          for (const memberId of grp.itemIds) {
            if (activeTimeline.items[memberId]) expanded.add(memberId);
          }
        }
      }
      const unlocked = [...expanded].filter(
        (id) =>
          activeTimeline.items[id] &&
          !activeTimeline.tracks[activeTimeline.items[id]!.track]?.locked,
      );
      if (unlocked.length === 0) {
        if (expanded.size > 0) {
          showToast(tt('所选片段所在轨道已锁定，无法执行此操作', 'Selected clips are on locked tracks'));
        }
        return false;
      }

      const finalSet = new Set(unlocked);
      if (ripple) {
        if (linkageOn) {
          for (const id of [...finalSet]) {
            const it = activeTimeline.items[id];
            if (it?.mainClipId && finalSet.has(it.mainClipId)) {
              finalSet.delete(id);
            }
          }
        }
      } else if (linkageOn && !magnetOn) {
        for (const id of unlocked) {
          const it = activeTimeline.items[id];
          if (it && it.track === mainId) {
            for (const other of Object.values(activeTimeline.items)) {
              if (other.mainClipId === it.id && !activeTimeline.tracks[other.track]?.locked) {
                finalSet.add(other.id);
              }
            }
          }
        }
      } else if (linkageOn && magnetOn) {
        for (const id of [...finalSet]) {
          const it = activeTimeline.items[id];
          if (it?.mainClipId && finalSet.has(it.mainClipId)) {
            finalSet.delete(id);
          }
        }
      }

      const finalIds = [...finalSet];
      if (finalIds.length === 1) {
        const target = activeTimeline.items[finalIds[0]!];
        const useRipple = ripple || Boolean(magnetOn && target?.track === mainId);
        await runUiTool('remove_item', { itemId: finalIds[0], ripple: useRipple });
        handleSelectItemIds([]);
        return true;
      }
      if (finalIds.length > 1) {
        await runUiTool('edit_item', {
          deletes: finalIds.map((itemId) => ({
            itemId,
            ripple: ripple || Boolean(magnetOn && activeTimeline.items[itemId]?.track === mainId),
          })),
        });
        handleSelectItemIds([]);
        return true;
      }
      return false;
    },
    [
      activeTimeline,
      externalLocked,
      groupByItemId,
      handleSelectItemIds,
      readInteractionMainMagnet,
      runUiTool,
      selectedCueId,
      selectedIds,
      selectedItemId,
      selectedSubTarget,
      showToast,
      tt,
    ],
  );

  const handlePasteItems = useCallback(async () => {
    const clipList = clipboardItemsRef.current;
    if (!activeTimeline || externalLocked || clipList.length === 0) return;

    let minStart = Infinity;
    for (const it of clipList) {
      if (it.startFrame < minStart) minStart = it.startFrame;
    }
    if (!Number.isFinite(minStart)) minStart = 0;

    const preferredTrackId = activeTimeline.interaction?.selectedTrackId ?? selectedTrackId;
    const collisionMode = readInteractionCollisionMode(activeTimeline);

    // Lazily build O(N log N) per-track sorted interval index for O(K log N) multi-paste collision checks
    type TrackIntervalIndex = {
      entries: Array<{ item: TimelineItem; start: number; end: number }>;
      prefixMaxEnd: number[];
    };
    const trackIndexCache = new Map<TrackId, TrackIntervalIndex>();
    const getTrackIndex = (tid: TrackId): TrackIntervalIndex => {
      let idx = trackIndexCache.get(tid);
      if (idx) return idx;
      const entries: Array<{ item: TimelineItem; start: number; end: number }> = [];
      for (const id of activeTimeline.itemOrderByTrack[tid] ?? []) {
        const existing = activeTimeline.items[id];
        if (!existing) continue;
        entries.push({
          item: existing,
          start: existing.startFrame,
          end: existing.startFrame + existing.durationInFrames,
        });
      }
      entries.sort((a, b) => a.start - b.start);
      const prefixMaxEnd = new Array<number>(entries.length);
      let maxEnd = -Infinity;
      for (let i = 0; i < entries.length; i += 1) {
        if (entries[i]!.end > maxEnd) maxEnd = entries[i]!.end;
        prefixMaxEnd[i] = maxEnd;
      }
      idx = { entries, prefixMaxEnd };
      trackIndexCache.set(tid, idx);
      return idx;
    };

    const queryCollisions = (tid: TrackId, start: number, dur: number): TimelineItem[] => {
      const safeStart = Math.max(0, Math.round(start));
      const safeEnd = safeStart + Math.max(1, Math.round(dur));
      const { entries, prefixMaxEnd } = getTrackIndex(tid);
      if (entries.length === 0) return [];
      let lo = 0;
      let hi = entries.length - 1;
      let firstCandidate = entries.length;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (prefixMaxEnd[mid]! > safeStart) {
          firstCandidate = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      const hits: TimelineItem[] = [];
      for (let i = firstCandidate; i < entries.length; i += 1) {
        const e = entries[i]!;
        if (e.start >= safeEnd) break;
        if (e.end > safeStart) hits.push(e.item);
      }
      return hits;
    };

    const plannedAdds: Array<Record<string, unknown>> = [];
    const colUpdates: Array<Record<string, unknown>> = [];
    const colAdds: Array<Record<string, unknown>> = [];
    const colDeletes: Array<{ itemId: string; ripple: boolean }> = [];
    const deletedIds = new Set<string>();
    const rippleShiftById = new Map<string, number>();

    for (const it of clipList) {
      const clipKind = it.kind === 'audio' ? 'audio' : it.kind === 'captions' ? 'caption' : 'video';
      const preferredValid =
        preferredTrackId &&
        activeTimeline.tracks[preferredTrackId] &&
        !activeTimeline.tracks[preferredTrackId]?.locked &&
        trackKindOfTimeline(activeTimeline, preferredTrackId) === clipKind;
      const targetTrack = preferredValid
        ? preferredTrackId!
        : activeTimeline.tracks[it.track] &&
            !activeTimeline.tracks[it.track]?.locked &&
            trackKindOfTimeline(activeTimeline, it.track) === clipKind
          ? it.track
          : resolveUnlockedTargetTrack(activeTimeline, clipKind, preferredTrackId) ??
            resolveDefaultTargetTrack(activeTimeline, clipKind);

      if (!activeTimeline.tracks[targetTrack] || activeTimeline.tracks[targetTrack]?.locked) {
        showToast(
          tt(
            '目标轨道不存在或已锁定，无法粘贴片段（不会自动新建轨道）',
            'Target track is missing or locked; paste blocked',
          ),
        );
        return;
      }

      const startFrame = Math.max(0, getPlayheadFrame() + (it.startFrame - minStart));
      const colliding = queryCollisions(targetTrack, startFrame, it.durationInFrames);
      if (colliding.length > 0) {
        if (collisionMode === 'forbid') {
          showToast(
            tt(
              '粘贴位置已有片段重叠，已拦截粘贴（不会自动新建轨道）',
              'Paste overlaps an existing clip on this track; paste blocked',
            ),
          );
          return;
        }
        const incStart = Math.max(0, Math.round(startFrame));
        const incEnd = incStart + Math.max(1, Math.round(it.durationInFrames));
        if (collisionMode === 'overwrite') {
          for (const col of colliding) {
            const a = col.startFrame;
            const b = col.startFrame + col.durationInFrames;
            if (a >= incStart && b <= incEnd) {
              if (!deletedIds.has(col.id)) {
                deletedIds.add(col.id);
                colDeletes.push({ itemId: col.id, ripple: false });
              }
            } else if (a < incStart && b <= incEnd) {
              colUpdates.push({ itemId: col.id, durationInFrames: Math.max(1, incStart - a) });
            } else if (a >= incStart && b > incEnd) {
              const delta = incEnd - a;
              const rate = col.playbackRate ?? 1;
              colUpdates.push({
                itemId: col.id,
                startFrame: incEnd,
                durationInFrames: Math.max(1, b - incEnd),
                srcInFrame: (col.srcInFrame ?? 0) + Math.round(delta * rate),
              });
            } else {
              colUpdates.push({ itemId: col.id, durationInFrames: Math.max(1, incStart - a) });
              const tailDelta = incEnd - a;
              const rate = col.playbackRate ?? 1;
              colAdds.push(
                buildClonedAddPayload(col, {
                  track: targetTrack,
                  startFrame: incEnd,
                  durationInFrames: Math.max(1, b - incEnd),
                  srcInFrame: (col.srcInFrame ?? 0) + Math.round(tailDelta * rate),
                }),
              );
            }
          }
        } else {
          // mode === 'ripple'
          const firstOverlapStart = colliding[0]!.startFrame;
          const shift = Math.max(1, incEnd - firstOverlapStart);
          const { entries } = getTrackIndex(targetTrack);
          let lo = 0;
          let hi = entries.length - 1;
          let startIdx = entries.length;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (entries[mid]!.start >= firstOverlapStart) {
              startIdx = mid;
              hi = mid - 1;
            } else {
              lo = mid + 1;
            }
          }
          for (let i = startIdx; i < entries.length; i += 1) {
            const existing = entries[i]!.item;
            rippleShiftById.set(existing.id, (rippleShiftById.get(existing.id) ?? 0) + shift);
          }
        }
      }

      plannedAdds.push(
        buildClonedAddPayload(it, {
          track: targetTrack,
          startFrame,
        }),
      );
    }

    for (const [itemId, shift] of rippleShiftById.entries()) {
      const existing = activeTimeline.items[itemId];
      if (existing) {
        colUpdates.push({ itemId, startFrame: existing.startFrame + shift });
      }
    }

    await runUiTool('edit_item', {
      adds: [...colAdds, ...plannedAdds],
      ...(colUpdates.length > 0 ? { updates: colUpdates } : {}),
      ...(colDeletes.length > 0 ? { deletes: colDeletes } : {}),
    });
  }, [
    activeTimeline,
    externalLocked,
    readInteractionCollisionMode,
    runUiTool,
    selectedTrackId,
    showToast,
    tt,
  ]);

  const handleCopyAttributes = useCallback(
    (anchorId?: string) => {
      if (!activeTimeline) return;
      const ids = resolveSelectionIds(anchorId, false);
      const it = ids[0] ? activeTimeline.items[ids[0]] : undefined;
      if (!it) return;
      fxClipboardRef.current = {
        filters: it.filters ? structuredClone(it.filters) : undefined,
        transform: it.transform ? structuredClone(it.transform) : undefined,
        zoom: it.zoom ? structuredClone(it.zoom) : undefined,
        effects: it.effects ? structuredClone(it.effects) : undefined,
        mask: it.mask ? structuredClone(it.mask) : undefined,
        fadeInFrames: it.fadeInFrames,
        fadeOutFrames: it.fadeOutFrames,
        volume: it.volume,
        keyframes: it.keyframes ? structuredClone(it.keyframes) : undefined,
      };
      setHasFxClipboard(true);
      showToast(tt('已复制效果属性', 'Copied attributes'));
    },
    [activeTimeline, resolveSelectionIds, showToast, tt],
  );

  const availablePasteMask = useMemo<PasteAttributesMask>(() => {
    const fx = fxClipboardRef.current;
    if (!fx) return {};
    const tr = fx.transform;
    const has2d = Boolean(
      tr &&
        ((tr.x ?? 0) !== 0 ||
          (tr.y ?? 0) !== 0 ||
          (tr.scale ?? 1) !== 1 ||
          (tr.scaleX ?? 1) !== 1 ||
          (tr.scaleY ?? 1) !== 1 ||
          (tr.rotation ?? 0) !== 0 ||
          (tr.opacity ?? 1) !== 1 ||
          (tr.borderRadius ?? 0) > 0 ||
          (tr.blendMode && tr.blendMode !== 'normal')),
    );
    const has25d = Boolean(
      tr &&
        ((tr.perspective ?? 0) !== 0 ||
          (tr.rotateX ?? 0) !== 0 ||
          (tr.rotateY ?? 0) !== 0 ||
          (tr.skewX ?? 0) !== 0 ||
          (tr.skewY ?? 0) !== 0),
    );
    const hasCrop = Boolean(
      tr?.crop &&
        ((tr.crop.left ?? 0) > 0 ||
          (tr.crop.top ?? 0) > 0 ||
          (tr.crop.right ?? 0) > 0 ||
          (tr.crop.bottom ?? 0) > 0),
    );
    const hasFilters = Boolean(
      fx.filters &&
        ((fx.filters.brightness ?? 1) !== 1 ||
          (fx.filters.contrast ?? 1) !== 1 ||
          (fx.filters.saturate ?? 1) !== 1 ||
          (fx.filters.blur ?? 0) > 0),
    );
    const hasKeyframes = Boolean(
      fx.keyframes && Object.values(fx.keyframes).some((arr) => Array.isArray(arr) && arr.length > 0),
    );
    return {
      transform: has2d,
      perspective25d: has25d,
      crop: hasCrop,
      filters: hasFilters,
      effects: Boolean(fx.effects && fx.effects.length > 0),
      mask: Boolean(fx.mask),
      zoom: Boolean(fx.zoom),
      fades: (fx.fadeInFrames ?? 0) > 0 || (fx.fadeOutFrames ?? 0) > 0,
      volume: typeof fx.volume === 'number',
      keyframes: hasKeyframes,
    };
  }, [hasFxClipboard, pasteAttrsModalState]);

  const applySelectivePasteAttributes = useCallback(
    async (mask: PasteAttributesMask) => {
      if (!activeTimeline || externalLocked || !fxClipboardRef.current || !pasteAttrsModalState) {
        return;
      }
      const targetIds = pasteAttrsModalState.targetItemIds.filter((id) =>
        Boolean(activeTimeline.items[id]),
      );
      if (targetIds.length === 0) return;
      const fx = fxClipboardRef.current;

      const updates: Array<Record<string, unknown>> = [];
      const deletes: Array<Record<string, unknown>> = [];
      const adds: Array<Record<string, unknown>> = [];

      for (const itemId of targetIds) {
        const target = activeTimeline.items[itemId]!;
        const upd: Record<string, unknown> = { itemId };
        const trPatch: Record<string, unknown> = {};
        const srcTr = fx.transform ?? {};

        if (mask.transform) {
          trPatch.x = srcTr.x ?? 0;
          trPatch.y = srcTr.y ?? 0;
          if (typeof srcTr.scale === 'number') trPatch.scale = srcTr.scale;
          trPatch.scaleX = srcTr.scaleX ?? srcTr.scale ?? 1;
          trPatch.scaleY = srcTr.scaleY ?? srcTr.scale ?? 1;
          trPatch.rotation = srcTr.rotation ?? 0;
          trPatch.opacity = srcTr.opacity ?? 1;
          trPatch.borderRadius = srcTr.borderRadius ?? 0;
          trPatch.blendMode = srcTr.blendMode ?? 'normal';
          if (typeof srcTr.parallax === 'number') trPatch.parallax = srcTr.parallax;
        }
        if (mask.perspective25d) {
          trPatch.perspective = srcTr.perspective ?? 0;
          trPatch.rotateX = srcTr.rotateX ?? 0;
          trPatch.rotateY = srcTr.rotateY ?? 0;
          trPatch.skewX = srcTr.skewX ?? 0;
          trPatch.skewY = srcTr.skewY ?? 0;
        }
        if (mask.crop) {
          trPatch.crop = srcTr.crop ? structuredClone(srcTr.crop) : null;
        }
        if (Object.keys(trPatch).length > 0) {
          upd.transform = trPatch;
        }

        if (mask.filters) {
          upd.filters = fx.filters
            ? structuredClone(fx.filters)
            : { brightness: 1, contrast: 1, saturate: 1, blur: 0 };
        }
        if (mask.mask && target.kind !== 'audio') {
          upd.mask = fx.mask ? structuredClone(fx.mask) : null;
        }
        if (mask.fades) {
          upd.fadeInFrames = typeof fx.fadeInFrames === 'number' ? fx.fadeInFrames : 0;
          upd.fadeOutFrames = typeof fx.fadeOutFrames === 'number' ? fx.fadeOutFrames : 0;
        }
        if (mask.volume && (target.kind === 'audio' || target.kind === 'video')) {
          upd.volume = typeof fx.volume === 'number' ? fx.volume : 1;
        }
        if (mask.keyframes) {
          upd.clearKeyframes = true;
          if (fx.keyframes) {
            upd.keyframes = structuredClone(fx.keyframes);
          }
        }

        if (Object.keys(upd).length > 1) {
          updates.push(upd);
        }

        if (mask.effects && target.kind !== 'audio' && target.kind !== 'camera') {
          if (target.effects && target.effects.length > 0) {
            deletes.push({ type: 'effect', targetItemId: itemId });
          }
          for (const eff of fx.effects ?? []) {
            adds.push({
              type: 'effect',
              targetItemId: itemId,
              assetId: eff.assetId,
              ...(eff.overrides ? { propertyOverrides: structuredClone(eff.overrides) } : {}),
            });
          }
        }

        if (mask.zoom && target.kind !== 'audio' && target.kind !== 'camera') {
          if (fx.zoom) {
            adds.push({
              type: 'zoom',
              targetItemId: itemId,
              shape: fx.zoom.shape,
              magnification: fx.zoom.magnification,
              focalPointX: fx.zoom.focalPointX,
              focalPointY: fx.zoom.focalPointY,
              ...(typeof fx.zoom.easeInFrames === 'number' ? { easeInFrames: fx.zoom.easeInFrames } : {}),
              ...(typeof fx.zoom.easeOutFrames === 'number' ? { easeOutFrames: fx.zoom.easeOutFrames } : {}),
              ...(fx.zoom.envelope ? { envelope: [...fx.zoom.envelope] } : {}),
              ...(fx.zoom.reframeCurve ? { reframeCurve: structuredClone(fx.zoom.reframeCurve) } : {}),
            });
          } else if (target.zoom) {
            deletes.push({ type: 'effect', assetId: 'builtin:zoom', targetItemId: itemId });
          }
        }
      }

      if (updates.length > 0 || deletes.length > 0) {
        await runUiTool('edit_item', {
          ...(updates.length > 0 ? { updates } : {}),
          ...(deletes.length > 0 ? { deletes } : {}),
        });
      }
      if (adds.length > 0) {
        await runUiTool('edit_item', { adds });
      }
      showToast(tt('已选择性粘贴属性到 {n} 个片段', 'Pasted selected attributes to {n} clip(s)', { n: targetIds.length }));
    },
    [activeTimeline, externalLocked, pasteAttrsModalState, runUiTool, showToast, tt],
  );

  const handlePasteAttributes = useCallback(
    (anchorId?: string) => {
      if (!activeTimeline || externalLocked || !fxClipboardRef.current) return;
      const ids = resolveSelectionIds(anchorId, true);
      if (ids.length === 0) {
        showToast(tt('请先选中至少一个目标片段', 'Select at least one target clip first'));
        return;
      }
      setPasteAttrsModalState({ targetItemIds: ids });
    },
    [activeTimeline, externalLocked, resolveSelectionIds, showToast, tt],
  );

  const handleUpdateWatchRules = useCallback(async (rules: DirectoryWatchRule[]) => {
    setWatchRules(rules);
    if (!window.zrjdApi?.setWatchDirs) return;
    try {
      const saved = await window.zrjdApi.setWatchDirs(rules);
      if (Array.isArray(saved)) setWatchRules(saved);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }, [showToast]);

  const handleReplaceClipInPlace = useCallback(
    async (asset: MediaAsset, targetItemId?: string) => {
      const targetId = targetItemId ?? selectedItemId;
      if (!activeProject || !activeTimeline || !targetId) {
        showToast(tt('请先在时间轴选中一个要替换的片段', 'Select a timeline clip to replace first'));
        return;
      }
      const targetItem = activeTimeline.items[targetId];
      if (!targetItem) return;
      if (activeTimeline.tracks[targetItem.track]?.locked) {
        showToast(tt('目标轨道已锁定，无法替换片段', 'Target track is locked; cannot replace clip'));
        return;
      }
      const replaceableKinds = ['video', 'image', 'gif', 'svg', 'audio'];
      if (
        !replaceableKinds.includes(targetItem.kind) ||
        (targetItem.kind === 'audio') !== (asset.kind === 'audio')
      ) {
        showToast(
          (targetItem.kind === 'audio') !== (asset.kind === 'audio')
            ? tt(
                '不支持跨类型原地替换：视频/图片片段只能替换为视觉素材，音频片段只能替换为音频素材',
                'Cannot replace across audio and visual clip types',
              )
            : tt('当前片段类型不支持原地替换', 'Selected clip type does not support in-place replace'),
        );
        return;
      }
      await runUiTool('edit_item', {
        updates: [
          {
            itemId: targetId,
            operation: 'replace_clip_slot',
            assetId: asset.id,
          },
        ],
      });
    },
    [activeProject, activeTimeline, runUiTool, selectedItemId, showToast, tt],
  );

  const handleApplyScriptRoughCut = useCallback(
    async (plan: ScriptRoughCutPlan) => {
      if (!activeProject || !activeTimeline || externalLocked) return;
      inFlightUiToolCountRef.current += 1;
      setSaveState('saving');
      beginRendererBusy();
      let failed = false;
      try {
        try {
          await window.zrjdApi.executeTool('apply_script_rough_cut', {
            projectId: plan.projectId || activeProject.id,
            timelineId: plan.timelineId || activeTimeline.id,
            targetTrackId: plan.targetTrackId,
            plan,
            autoCommit: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isMissingTool = /未知|unknown tool|not found|unsupported/i.test(msg);
          if (!isMissingTool) throw err;

          const targetTrackId = plan.targetTrackId;
          const trackCfg = activeTimeline.tracks[targetTrackId];
          if (!trackCfg || trackCfg.locked) {
            throw new Error(
              tt(
                '目标轨道不存在或已锁定，无法写入粗剪片段',
                'Target track is missing or locked for rough cut',
              ),
            );
          }
          let cursorFrame = getPlayheadFrame();
          const adds: Array<Record<string, unknown>> = [];
          for (const seg of plan.segments) {
            if (!seg.matchedAssetId || seg.durationInFrames <= 0) continue;
            const asset = activeProject.media[seg.matchedAssetId];
            adds.push({
              type: asset?.kind === 'audio' ? 'audio' : asset?.kind ?? 'video',
              assetId: seg.matchedAssetId,
              track: targetTrackId,
              startFrame: cursorFrame,
              srcInFrame: Math.max(0, Math.round(seg.srcInFrame)),
              durationInFrames: Math.max(1, Math.round(seg.durationInFrames)),
              name: seg.scriptText.slice(0, 24) || asset?.name,
            });
            cursorFrame += Math.max(1, Math.round(seg.durationInFrames));
          }
          if (adds.length > 0) {
            await window.zrjdApi.executeTool('edit_item', {
              projectId: activeProject.id,
              timelineId: activeTimeline.id,
              autoCommit: true,
              adds,
            });
          }
        }
        await openProjectById(activeProject.id, true);
        lastFailedMutationRef.current = null;
        showToast(
          tt('已完成脚本粗剪排轨（共 {n} 段）', 'Applied script rough cut ({n} segment(s))', {
            n: plan.segments.length,
          }),
        );
      } catch (err) {
        failed = true;
        setSaveState('error');
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        inFlightUiToolCountRef.current = Math.max(0, inFlightUiToolCountRef.current - 1);
        if (!failed && inFlightUiToolCountRef.current === 0) {
          setSaveState('saved');
        }
        endRendererBusy();
      }
    },
    [
      activeProject,
      activeTimeline,
      beginRendererBusy,
      endRendererBusy,
      externalLocked,
      openProjectById,
      showToast,
      tt,
    ],
  );

  // Full customizable keyboard shortcut dispatcher (Jianying / Premiere / Custom)
  const keydownHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  const keyupHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});

  keydownHandlerRef.current = (e: KeyboardEvent) => {
    const isAnyModalOpen = () =>
      checkAnyModalOpen(
        {
          showExport,
          showShortcuts,
          showVersions,
          showMcpGuide,
          showSettings,
          showTranscriptWorkspace,
          showSceneDetect,
          hasPasteAttrsModal: pasteAttrsModalState !== null,
        },
        true,
      );

    if (!activeProject || !activeTimeline || isAnyModalOpen()) return;
    if (isEditableTarget(e.target)) return;

    const currentSelection = selectedIds.length > 0
      ? selectedIds.filter((id) => Boolean(activeTimeline.items[id]))
      : selectedItemId && activeTimeline.items[selectedItemId]
        ? [selectedItemId]
        : [];

    if (e.key === 'Escape') {
      if (sourcePreviewAssetId !== null) {
        e.preventDefault();
        e.stopPropagation();
        setSourcePreviewAssetId(null);
        return;
      }
      if (selectedSubTarget !== null) {
        e.preventDefault();
        e.stopPropagation();
        setSelectedSubTarget(null);
        return;
      }
      if (selectedCueId !== null) {
        e.preventDefault();
        e.stopPropagation();
        setSelectedCueId(null);
        return;
      }
    }
    if (
      (e.ctrlKey || e.metaKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.key.toLowerCase() === 's' &&
      keymap.saveVersion !== 'Mod+S'
    ) {
      e.preventDefault();
      e.stopPropagation();
      showToast(tt('工程已自动保存', 'Project auto-saved'));
      return;
    }
    const action = matchShortcutEvent(e, keymap);
    if (!action) return;

    const targetEl = e.target as HTMLInputElement | null;
    if (
      targetEl &&
      typeof targetEl.tagName === 'string' &&
      targetEl.tagName.toUpperCase() === 'INPUT' &&
      (targetEl.type === 'range' || targetEl.type === 'checkbox' || targetEl.type === 'radio')
    ) {
      targetEl.blur?.();
    }

    e.preventDefault();
    e.stopPropagation();

    const curFrame = playheadFrameRef.current;

    switch (action) {
      case 'playPause': {
        if (e.code === 'Space') {
          if (e.repeat) return;
          const overCanvas =
            typeof document !== 'undefined' &&
            Boolean(document.querySelector('.zrjd-preview-stage:hover'));
          if (overCanvas) {
            spacePlayPendingRef.current = true;
            spacePanUsedRef.current = false;
            return;
          }
        }
        spacePlayPendingRef.current = false;
        if (shuttleSpeedRef.current !== 0) {
          setShuttleSpeed(0);
          setIsPlaying(false);
        } else {
          if (!isPlaying && playheadFrameRef.current >= Math.max(0, totalFrames - 1) && totalFrames > 1) {
            seekToFrame(0);
          }
          setIsPlaying((p) => !p);
        }
        return;
      }
      case 'shuttleBack': {
        if (e.repeat) return;
        const cur = shuttleSpeedRef.current;
        const next = cur >= 0 ? -1 : cur === -1 ? -2 : cur === -2 ? -4 : -8;
        setIsPlaying(false);
        setShuttleSpeed(next);
        return;
      }
      case 'shuttleStop':
        setShuttleSpeed(0);
        setIsPlaying(false);
        return;
      case 'shuttleForward': {
        if (e.repeat) return;
        const cur = shuttleSpeedRef.current;
        const next = cur === 0 && isPlaying ? 2 : cur <= 0 ? 1 : cur === 1 ? 2 : cur === 2 ? 4 : 8;
        setIsPlaying(next === 1);
        setShuttleSpeed(next);
        return;
      }
      case 'stepBack':
        setShuttleSpeed(0);
        setIsPlaying(false);
        seekToFrame(curFrame - 1);
        return;
      case 'stepForward':
        setShuttleSpeed(0);
        setIsPlaying(false);
        seekToFrame(curFrame + 1);
        return;
      case 'home':
        setShuttleSpeed(0);
        setIsPlaying(false);
        seekToFrame(0);
        return;
      case 'end':
        setShuttleSpeed(0);
        setIsPlaying(false);
        seekToFrame(Math.max(0, totalFrames - 1));
        return;
      case 'toolSelect':
        setActiveTool('select');
        return;
      case 'toolSelectRight':
        setActiveTool('select-right');
        return;
      case 'toolSelectLeft':
        setActiveTool('select-left');
        return;
      case 'toolBlade':
        setActiveTool('blade');
        return;
      case 'toolRipple':
        setActiveTool('ripple');
        return;
      case 'toolSlip':
        setActiveTool('slip');
        return;
      case 'prevMarker': {
        const sorted = [...activeTimeline.markers].sort((a, b) => a.fromFrame - b.fromFrame);
        if (!sorted.length) return;
        const prev =
          [...sorted].reverse().find((m) => m.fromFrame < curFrame) ??
          sorted[sorted.length - 1]!;
        seekToFrame(prev.fromFrame);
        return;
      }
      case 'nextMarker': {
        const sorted = [...activeTimeline.markers].sort((a, b) => a.fromFrame - b.fromFrame);
        if (!sorted.length) return;
        const next = sorted.find((m) => m.fromFrame > curFrame) ?? sorted[0]!;
        seekToFrame(next.fromFrame);
        return;
      }
      case 'zoomIn':
        if (timelineZoomActionsRef.current) {
          timelineZoomActionsRef.current.zoomIn();
        } else {
          setZoomPxPerSec((z) => clampTimelineZoom(z * 1.25));
        }
        return;
      case 'zoomOut':
        if (timelineZoomActionsRef.current) {
          timelineZoomActionsRef.current.zoomOut();
        } else {
          setZoomPxPerSec((z) => clampTimelineZoom(z / 1.25));
        }
        return;
      case 'zoomFit': {
        if (timelineZoomActionsRef.current) {
          timelineZoomActionsRef.current.zoomFit();
        } else {
          const lanesEl = document.querySelector('.zrjd-lanes-scroll') as HTMLElement | null;
          const vw = lanesEl?.clientWidth || 920;
          const durSec = Math.max(5, totalFrames / Math.max(1, activeTimeline.fps));
          setZoomPxPerSec(clampTimelineZoom((vw * 0.88) / durSec));
          if (lanesEl) lanesEl.scrollLeft = 0;
        }
        return;
      }
      default:
        break;
    }

    if (externalLocked) return;

    const resolveTargetUnderPlayhead = (): TimelineItem | null => {
      for (const id of currentSelection) {
        const it = activeTimeline.items[id];
        if (
          it &&
          !activeTimeline.tracks[it.track]?.locked &&
          curFrame > it.startFrame &&
          curFrame < it.startFrame + it.durationInFrames
        ) {
          return it;
        }
      }
      const preferredTracks = [
        ...(selectedTrackId ? [selectedTrackId] : []),
        getMainTrackId(activeTimeline),
        ...activeTimeline.trackOrder,
      ];
      const seenTracks = new Set<string>();
      for (const tid of preferredTracks) {
        if (seenTracks.has(tid)) continue;
        seenTracks.add(tid);
        if (activeTimeline.tracks[tid]?.locked) continue;
        for (const id of activeTimeline.itemOrderByTrack[tid] ?? []) {
          const it = activeTimeline.items[id];
          if (it && curFrame > it.startFrame && curFrame < it.startFrame + it.durationInFrames) {
            return it;
          }
        }
      }
      return null;
    };

    const mainId = getMainTrackId(activeTimeline);
    const magnetOn = readInteractionMainMagnet(activeTimeline);

    const expandAndFilterUnlocked = (): string[] => {
      if (currentSelection.length === 0) return [];
      const expanded = new Set<string>();
      for (const id of currentSelection) {
        if (!activeTimeline.items[id]) continue;
        expanded.add(id);
        const grp = groupByItemId.get(id);
        if (grp) {
          for (const memberId of grp.itemIds) {
            if (activeTimeline.items[memberId]) expanded.add(memberId);
          }
        }
      }
      const unlocked = [...expanded].filter(
        (id) =>
          activeTimeline.items[id] &&
          !activeTimeline.tracks[activeTimeline.items[id]!.track]?.locked,
      );
      if (unlocked.length === 0 && expanded.size > 0) {
        showToast(
          tt('所选片段所在轨道已锁定，无法执行此操作', 'Selected clips are on locked tracks'),
        );
      }
      return unlocked;
    };

    switch (action) {
      case 'undo':
        if (historyStats.undoDepth <= 0) {
          showToast(tt('没有可撤销的操作', 'Nothing to undo'));
        } else {
          void runUiTool('undo_last_change', {});
        }
        break;
      case 'redo':
        if (historyStats.redoDepth <= 0) {
          showToast(tt('没有可重做的操作', 'Nothing to redo'));
        } else {
          void runUiTool('redo_last_change', {});
        }
        break;
      case 'split': {
        const target = resolveTargetUnderPlayhead();
        if (target) {
          void runUiTool('split_item', { itemId: target.id, atFrame: curFrame });
        }
        break;
      }
      case 'trimLeft': {
        const target = resolveTargetUnderPlayhead();
        if (target) {
          void runUiTool('edit_timeline_ops', {
            action: 'trim_left',
            itemId: target.id,
            atFrame: curFrame,
            ripple: magnetOn && target.track === mainId,
          });
        }
        break;
      }
      case 'trimRight': {
        const target = resolveTargetUnderPlayhead();
        if (target) {
          void runUiTool('edit_timeline_ops', {
            action: 'trim_right',
            itemId: target.id,
            atFrame: curFrame,
            ripple: magnetOn && target.track === mainId,
          });
        }
        break;
      }
      case 'delete': {
        void deleteCurrentSelection(false);
        break;
      }
      case 'rippleDelete': {
        void deleteCurrentSelection(true);
        break;
      }
      case 'toggleDisable': {
        const targetIds = expandAndFilterUnlocked();
        if (targetIds.length > 0) {
          const first = activeTimeline.items[targetIds[0]!];
          const nextDisabled = !(first?.pictureDisabled === true);
          void runUiTool('edit_item', {
            updates: targetIds.map((itemId) => ({
              itemId,
              disabled: nextDisabled,
            })),
          });
        }
        break;
      }
      case 'toggleSnap':
        void runUiTool('edit_timeline_ops', {
          action: 'set_interaction',
          snapping: !(activeTimeline.interaction?.snapping !== false),
        });
        break;
      case 'mainTrackMagnet': {
        const next = !magnetOn;
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(`zrjd.tl.${activeTimeline.id}.mainTrackMagnet`, next ? '1' : '0');
          }
        } catch {
          // ignore
        }
        void runUiTool('edit_timeline_ops', {
          action: 'set_interaction',
          mainTrackMagnet: next,
          magnet: next,
        });
        showToast(
          next
            ? tt('已开启主轨磁吸', 'Main track magnet enabled')
            : tt('已切换为自由模式', 'Free placement mode enabled'),
        );
        break;
      }
      case 'toggleLinkage':
        void runUiTool('edit_timeline_ops', {
          action: 'set_interaction',
          linkage: !(activeTimeline.interaction?.linkage !== false),
        });
        break;
      case 'previewAxis': {
        const next = !readInteractionPreviewAxis(activeTimeline);
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(`zrjd.tl.${activeTimeline.id}.previewAxis`, next ? '1' : '0');
          }
        } catch {
          // ignore
        }
        if (!next) setHoverPlayheadFrame(null);
        void runUiTool('edit_timeline_ops', {
          action: 'set_interaction',
          previewAxis: next,
        });
        showToast(
          next
            ? tt('已开启预览轴悬停预览', 'Preview axis enabled')
            : tt('已关闭预览轴', 'Preview axis disabled'),
        );
        break;
      }
      case 'cropMode': {
        const next = !cropModeActive;
        setCropModeActive(next);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('zrjd:toggle-crop-mode', { detail: { active: next } }));
        }
        showToast(
          next
            ? tt('已开启裁剪模式', 'Crop mode enabled')
            : tt('已关闭裁剪模式', 'Crop mode disabled'),
        );
        break;
      }
      case 'group':
        if (currentSelection.length >= 2) {
          void runUiTool('edit_timeline_ops', {
            action: 'group',
            itemIds: currentSelection,
          });
        } else {
          showToast(tt('请先框选至少 2 个片段后再成组', 'Select at least 2 clips to group'));
        }
        break;
      case 'ungroup':
        if (currentSelection.length > 0) {
          void runUiTool('edit_timeline_ops', {
            action: 'ungroup',
            itemIds: currentSelection,
          });
        }
        break;
      case 'packCompound':
        if (currentSelection.length > 0) {
          void runUiTool('manage_timelines', {
            action: 'pack_compound',
            itemIds: currentSelection,
            name: tt('复合片段', 'Compound Clip'),
          });
          handleSelectItemIds([]);
        }
        break;
      case 'addMarker':
        void runUiTool('manage_markers', {
          action: 'create',
          fromFrame: curFrame,
          durationFrames: 0,
          color: 'yellow',
          note: tt('标记', 'Marker'),
        });
        break;
      case 'addMarkerNote':
        setMarkerNoteTriggerSeq((s) => s + 1);
        break;
      case 'copy':
        handleCopyItems();
        break;
      case 'cut':
        void handleCutItems();
        break;
      case 'paste':
        void handlePasteItems();
        break;
      case 'pasteAttributes':
        void handlePasteAttributes();
        break;
      case 'duplicate': {
        const unlockedIds = expandAndFilterUnlocked();
        if (unlockedIds.length === 1) {
          void runUiTool('duplicate_item', { itemId: unlockedIds[0] });
        } else if (unlockedIds.length > 1) {
          const itemsToDup = unlockedIds
            .map((id) => activeTimeline.items[id])
            .filter((it): it is TimelineItem => Boolean(it));
          if (itemsToDup.length > 0) {
            const minStart = Math.min(...itemsToDup.map((it) => it.startFrame));
            const maxEnd = Math.max(
              ...itemsToDup.map((it) => it.startFrame + it.durationInFrames),
            );
            const spanDuration = Math.max(1, maxEnd - minStart);

            const itemsByTrack = new Map<TrackId, TimelineItem[]>();
            const trackMaxEnd = new Map<TrackId, number>();
            for (const existing of Object.values(activeTimeline.items)) {
              const arr = itemsByTrack.get(existing.track) ?? [];
              arr.push(existing);
              itemsByTrack.set(existing.track, arr);
              const end = existing.startFrame + existing.durationInFrames;
              const prevEnd = trackMaxEnd.get(existing.track) ?? 0;
              if (end > prevEnd) trackMaxEnd.set(existing.track, end);
            }

            let shift = spanDuration;
            const hasOverlapAtShift = (delta: number): boolean => {
              for (const it of itemsToDup) {
                const s = it.startFrame + delta;
                const e = s + it.durationInFrames;
                for (const existing of itemsByTrack.get(it.track) ?? []) {
                  const es = existing.startFrame;
                  const ee = es + existing.durationInFrames;
                  if (s < ee && e > es) return true;
                }
              }
              return false;
            };
            if (hasOverlapAtShift(shift)) {
              const involvedMaxEnd = Math.max(
                ...itemsToDup.map((it) => trackMaxEnd.get(it.track) ?? 0),
              );
              shift = Math.max(spanDuration, involvedMaxEnd - minStart);
            }

            const adds = itemsToDup.map((it) =>
              buildClonedAddPayload(it, {
                track: it.track,
                startFrame: it.startFrame + shift,
              }),
            );
            if (adds.length > 0) {
              void runUiTool('edit_item', { adds });
            }
          }
        }
        break;
      }
      case 'saveVersion':
        setShowVersions(true);
        break;
    }
  };

  keyupHandlerRef.current = (e: KeyboardEvent) => {
    const isAnyModalOpen = checkAnyModalOpen(
      {
        showExport,
        showShortcuts,
        showVersions,
        showMcpGuide,
        showSettings,
        showTranscriptWorkspace,
        showSceneDetect,
        hasPasteAttrsModal: pasteAttrsModalState !== null,
      },
      true,
    );
    if (!activeProject || !activeTimeline || isAnyModalOpen) return;
    if (e.code === 'Space' && spacePlayPendingRef.current) {
      const shouldToggle = !spacePanUsedRef.current;
      spacePlayPendingRef.current = false;
      spacePanUsedRef.current = false;
      if (shouldToggle) {
        if (shuttleSpeedRef.current !== 0) {
          setShuttleSpeed(0);
          setIsPlaying(false);
        } else {
          if (!isPlaying && playheadFrameRef.current >= Math.max(0, totalFrames - 1) && totalFrames > 1) {
            seekToFrame(0);
          }
          setIsPlaying((p) => !p);
        }
      }
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => keydownHandlerRef.current(e);
    const onKeyUp = (e: KeyboardEvent) => keyupHandlerRef.current(e);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, []);

  const handleWindowControl = (action: 'minimize' | 'maximize' | 'close') => {
    void window.zrjdApi
      .windowControl(action)
      .then((res) => {
        if (action === 'maximize' && typeof res === 'boolean') {
          setIsWindowMaximized(res);
        }
      })
      .catch(() => {});
  };

  const handleHideToBackground = useCallback(() => {
    persistCurrentPlayhead();
    setIsPlaying(false);
    setShuttleSpeed(0);
  }, [persistCurrentPlayhead]);

  const updateBannerEl =
    availableUpdate?.ok && availableUpdate.hasUpdate && !updateBannerDismissed && !showSettings ? (
      <div
        className="zrjd-update-toast"
        role="status"
        aria-label={tt('软件更新提醒', 'Software Update Available')}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <ArrowUpCircle size={15} color="var(--accent)" />
            <strong style={{ fontSize: 12.5 }}>
              {tt('发现新版本 v{ver}', 'Version v{ver} Available', {
                ver: availableUpdate.latestVersion,
              })}
            </strong>
          </div>
          <button
            type="button"
            className="zrjd-icon-btn zrjd-btn-sm"
            onClick={() => setUpdateBannerDismissed(true)}
            aria-label={tt('关闭', 'Close')}
          >
            <X size={13} />
          </button>
        </div>
        <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
          {tt('当前版本 v{cur}', 'Current v{cur}', { cur: availableUpdate.currentVersion })}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
            onClick={() => {
              setUpdateBannerDismissed(true);
              openSettingsAt('updates');
            }}
          >
            {tt('前往更新', 'Update')}
          </button>
          {availableUpdate.releasePageUrl && (
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              onClick={() => void window.zrjdApi?.openExternalUrl?.(availableUpdate.releasePageUrl!)}
            >
              <ExternalLink size={12} />
              GitHub
            </button>
          )}
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            onClick={() => {
              try {
                localStorage.setItem('zrjd.skippedUpdateVersion', availableUpdate.latestVersion);
              } catch {
                // ignore
              }
              setUpdateBannerDismissed(true);
            }}
          >
            {tt('跳过此版', 'Skip')}
          </button>
        </div>
      </div>
    ) : null;

  const libraryWatchProps: LibraryPanelWatchProps = useMemo(
    () => ({
      watchRules,
      onUpdateWatchRules: handleUpdateWatchRules,
      onReplaceClipInPlace: handleReplaceClipInPlace,
    }),
    [watchRules, handleUpdateWatchRules, handleReplaceClipInPlace],
  );

  const transcriptCutProps: TranscriptScriptCutProps = useMemo(
    () => ({
      onApplyScriptRoughCut: handleApplyScriptRoughCut,
    }),
    [handleApplyScriptRoughCut],
  );

  const activeProjectRef = useRef(activeProject);
  activeProjectRef.current = activeProject;
  const selectedItemRef = useRef(selectedItem);
  selectedItemRef.current = selectedItem;
  const isNarrowViewportRef = useRef(isNarrowViewport);
  isNarrowViewportRef.current = isNarrowViewport;
  const runUiToolRef = useRef(runUiTool);
  runUiToolRef.current = runUiTool;
  const runUiToolWithResultRef = useRef(runUiToolWithResult);
  runUiToolWithResultRef.current = runUiToolWithResult;
  const openProjectByIdRef = useRef(openProjectById);
  openProjectByIdRef.current = openProjectById;
  const triggerAutoAsrForAssetsRef = useRef(triggerAutoAsrForAssets);
  triggerAutoAsrForAssetsRef.current = triggerAutoAsrForAssets;
  const ttRef = useRef(tt);
  ttRef.current = tt;

  const switchActiveTimeline = useCallback(
    (tid: string) => {
      const proj = activeProjectRef.current;
      if (!proj || !proj.timelines[tid]) return;
      const departingTid = activeTimelineIdRef.current;
      if (tid === departingTid) return;
      cancelPendingPlayheadPersist();
      persistCurrentPlayhead(proj.id, departingTid, getPlayheadFrame());
      const targetTl = proj.timelines[tid];
      const maxFrame = targetTl ? Math.max(0, timelineDurationFrames(targetTl) - 1) : 0;
      const saved = runtimeConfigRef.current?.smokeMode
        ? null
        : loadProjectPlayheadState(proj.id);
      const restoredFrame = clampRestoredPlayheadFrame(saved?.frames?.[tid] ?? 0, maxFrame);
      playheadOwnerRef.current = { projectId: proj.id, timelineId: tid };
      activeTimelineIdRef.current = tid;
      playheadFrameRef.current = restoredFrame;
      setIsPlaying(false);
      setShuttleSpeed(0);
      setActiveTimelineId(tid);
      setSelectedTrackId(targetTl?.interaction?.selectedTrackId ?? null);
      setPlayheadFrame(restoredFrame);
      setSelectedCueId(null);
      handleSelectItemIds([]);
    },
    [cancelPendingPlayheadPersist, handleSelectItemIds, persistCurrentPlayhead],
  );

  const handleSelectLibraryAsset = useCallback((asset: MediaAsset) => {
    setSelectedLibraryAssetId(asset.id);
  }, []);

  const handlePreviewLibraryAsset = useCallback((asset: MediaAsset) => {
    setIsPlaying(false);
    setSourcePreviewAssetId(asset.id);
  }, []);

  const handleLibraryImportMedia = useCallback(async () => {
    const projId = activeProjectIdRef.current;
    if (!projId || isImportingMediaRef.current) return;
    isImportingMediaRef.current = true;
    setIsImportingMedia(true);
    beginRendererBusy();
    try {
      const res = await window.zrjdApi.importFilesDialog(projId);
      if (!res.canceled) {
        if (activeProjectIdRef.current !== projId) return;
        await openProjectByIdRef.current(projId, true);
        if (activeProjectIdRef.current !== projId) return;
        const importedList = Array.isArray(res.imported) ? res.imported : [];
        triggerAutoAsrForAssetsRef.current(
          projId,
          importedList as Array<{ id?: string; kind?: string; src?: string; name?: string }>,
        );
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      isImportingMediaRef.current = false;
      setIsImportingMedia(false);
      endRendererBusy();
    }
  }, [beginRendererBusy, endRendererBusy, showToast]);

  const handleLibraryImportFolder = useCallback(async () => {
    const projId = activeProjectIdRef.current;
    if (!projId || isImportingMediaRef.current) return;
    isImportingMediaRef.current = true;
    setIsImportingMedia(true);
    beginRendererBusy();
    try {
      const res = await window.zrjdApi.importFolderDialog?.(projId);
      if (res && !res.canceled) {
        if (activeProjectIdRef.current !== projId) return;
        await openProjectByIdRef.current(projId, true);
        if (activeProjectIdRef.current !== projId) return;
        const importedList = Array.isArray(res.imported) ? res.imported : [];
        showToast(ttRef.current('已从文件夹导入素材', 'Imported media from folder'));
        triggerAutoAsrForAssetsRef.current(
          projId,
          importedList as Array<{ id?: string; kind?: string; src?: string; name?: string }>,
        );
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      isImportingMediaRef.current = false;
      setIsImportingMedia(false);
      endRendererBusy();
    }
  }, [beginRendererBusy, endRendererBusy, showToast]);

  const handleLibraryImportDroppedPaths = useCallback(
    async (paths: string[]) => {
      const projId = activeProjectIdRef.current;
      if (!projId || isImportingMediaRef.current || paths.length === 0) return;
      isImportingMediaRef.current = true;
      setIsImportingMedia(true);
      beginRendererBusy();
      try {
        const res = await window.zrjdApi.importAssetPaths?.(projId, paths);
        if (!res) return;
        if (activeProjectIdRef.current !== projId) return;
        await openProjectByIdRef.current(projId, true);
        if (activeProjectIdRef.current !== projId) return;
        const importedList = Array.isArray(res.imported)
          ? (res.imported as Array<{ id?: string; kind?: string; src?: string; name?: string }>)
          : [];
        const skippedCount = typeof res.skippedCount === 'number' ? res.skippedCount : 0;
        if (importedList.length > 0) {
          showToast(
            skippedCount > 0
              ? ttRef.current(
                  '已拖入导入 {n} 个素材（跳过 {s} 个不支持的文件）',
                  'Imported {n} dropped asset(s) ({s} unsupported skipped)',
                  { n: importedList.length, s: skippedCount },
                )
              : ttRef.current('已拖入导入 {n} 个素材', 'Imported {n} dropped asset(s)', {
                  n: importedList.length,
                }),
          );
          triggerAutoAsrForAssetsRef.current(projId, importedList);
        } else if (skippedCount > 0) {
          showToast(
            ttRef.current(
              '未检测到可导入的音视频或图片文件',
              'No supported video, audio, or image files found',
            ),
          );
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        isImportingMediaRef.current = false;
        setIsImportingMedia(false);
        endRendererBusy();
      }
    },
    [beginRendererBusy, endRendererBusy, showToast],
  );

  const handleLibraryAddAssetToTimeline = useCallback(
    async (asset: MediaAsset, explicitTrackId?: TrackId) => {
      const tl = activeTimelineRef.current;
      if (!tl) return;
      const targetTrack =
        explicitTrackId && tl.tracks[explicitTrackId] ? explicitTrackId : undefined;
      if (targetTrack && tl.tracks[targetTrack]?.locked) {
        showToast(
          ttRef.current(
            '目标轨道已锁定，请先解锁或切换到其他轨道',
            'Target track is locked; unlock or pick another track',
          ),
        );
        return;
      }
      const itemType = asset.kind === 'audio' ? 'audio' : asset.kind;
      await runUiToolRef.current('edit_item', {
        adds: [
          {
            type: itemType,
            assetId: asset.id,
            startFrame: playheadFrameRef.current,
            ...(targetTrack ? { track: targetTrack } : {}),
          },
        ],
      });
    },
    [showToast],
  );

  const handleLibrarySetDefaultImportTrack = useCallback(
    async (trackId: TrackId, kind: 'video' | 'audio') => {
      await runUiToolRef.current('edit_track', {
        action: 'set_default_import',
        trackId,
        defaultFor: kind,
      });
    },
    [],
  );

  const handleLibraryCreateAndSelectTrack = useCallback(async (kind: 'video' | 'audio') => {
    const res = (await runUiToolWithResultRef.current('edit_track', {
      action: 'create',
      kind,
    })) as { created?: string[] } | null;
    const newId = Array.isArray(res?.created) ? res.created[0] : undefined;
    if (newId) {
      await runUiToolRef.current('edit_track', {
        action: 'set_default_import',
        trackId: newId,
        defaultFor: kind,
      });
    }
    return newId ?? null;
  }, []);

  const handleLibraryForceProxy = useCallback(
    async (asset: MediaAsset) => {
      await window.zrjdApi.requestProxyForAsset?.(asset.id, asset.src, { force: true });
      showToast(
        ttRef.current('已加入流畅代理后台生成队列：{name}', 'Queued smooth proxy for {name}', {
          name: asset.name,
        }),
      );
    },
    [showToast],
  );

  const handleLibraryRefreshProject = useCallback(async () => {
    const projId = activeProjectIdRef.current;
    if (!projId) return;
    await openProjectByIdRef.current(projId, true);
  }, []);

  const handleApplyVisualEffect = useCallback(
    async (assetId: string, explicitItemId?: string) => {
      const tl = activeTimelineRef.current;
      if (!tl) return;
      const curSelected = selectedItemRef.current;
      const targetId = explicitItemId ?? curSelected?.id;
      if (!targetId) return;
      if (tl.items[targetId]?.kind === 'audio') {
        showToast(
          ttRef.current(
            '音频片段不支持画面特效，请选中视频或图片片段',
            'Audio clips do not support visual effects; select a video or image clip',
          ),
        );
        return;
      }
      const res = (await runUiToolWithResultRef.current('manage_effects', {
        action: 'add',
        targetItemId: targetId,
        assetId,
      })) as { effect?: { id?: string } } | null;
      const fxId = res?.effect?.id;
      if (explicitItemId && explicitItemId !== curSelected?.id) {
        handleSelectItemIds([explicitItemId]);
      }
      if (typeof fxId === 'string') {
        setSelectedSubTarget({ kind: 'effect', itemId: targetId, effectId: fxId });
        if (isNarrowViewportRef.current) setInspectorDrawerOpen(true);
      }
    },
    [handleSelectItemIds, showToast],
  );

  const handleLibraryApplyEffect = useCallback(
    async (assetId: string, explicitItemId?: string) => {
      if (!activeTimelineRef.current) return;
      const targetId = explicitItemId ?? selectedItemRef.current?.id;
      if (!targetId) {
        showToast(
          ttRef.current(
            '请先选中一个画面片段，或将特效直接拖放到画布/片段上',
            'Select a visual clip or drop the effect onto a clip/canvas',
          ),
        );
        return;
      }
      await handleApplyVisualEffect(assetId, explicitItemId);
    },
    [handleApplyVisualEffect, showToast],
  );

  const handleLibraryApplyTransition = useCallback(
    async (transitionType: string) => {
      const tl = activeTimelineRef.current;
      const curSelected = selectedItemRef.current;
      if (!tl || !curSelected) {
        showToast(
          ttRef.current(
            '请先在时间轴选中一个片段，再添加转场',
            'Select a clip on the timeline first to add a transition',
          ),
        );
        return;
      }
      const isAudioTr = transitionType === 'audio-cross-fade';
      if (isAudioTr && curSelected.kind !== 'audio') {
        showToast(
          ttRef.current('「声音淡入淡出」仅适用于音频片段', 'Audio Crossfade only applies to audio clips'),
        );
        return;
      }
      if (!isAudioTr && curSelected.kind === 'audio') {
        showToast(
          ttRef.current(
            '音频片段仅支持「声音淡入淡出」过渡',
            'Audio clips only support Audio Crossfade transitions',
          ),
        );
        return;
      }
      const trackOrder = tl.itemOrderByTrack[curSelected.track] ?? [];
      const idx = trackOrder.indexOf(curSelected.id);
      const nextId = idx >= 0 && idx + 1 < trackOrder.length ? trackOrder[idx + 1] : undefined;
      const nextItem = nextId ? tl.items[nextId] : undefined;
      if (!nextItem) {
        showToast(
          ttRef.current(
            '当前片段右侧没有紧挨着的片段，暂时无法添加转场。',
            'No adjacent clip to the right on this track to add a transition.',
          ),
        );
        return;
      }
      const gap = Math.abs(
        curSelected.startFrame + curSelected.durationInFrames - nextItem.startFrame,
      );
      if (gap > 2) {
        showToast(
          ttRef.current(
            '当前片段与右侧片段之间有空隙，请先紧贴后再添加转场。',
            'Close the gap between this clip and the next clip before adding a transition.',
          ),
        );
        return;
      }
      await runUiToolRef.current('edit_item', {
        adds: [
          {
            type: 'transition',
            transitionType,
            outgoingItemId: curSelected.id,
            incomingItemId: nextItem.id,
            durationInFrames: 15,
          },
        ],
      });
    },
    [showToast],
  );

  const handleLibraryAddAuthoredItem = useCallback(
    async (entry: Record<string, unknown>) => {
      const tl = activeTimelineRef.current;
      if (typeof entry.track === 'string' && tl?.tracks[entry.track]?.locked) {
        showToast(
          ttRef.current(
            '目标轨道已锁定，请先解锁或切换到其他轨道',
            'Target track is locked; unlock or pick another track',
          ),
        );
        return;
      }
      setSourcePreviewAssetId(null);
      await runUiToolRef.current('edit_item', { adds: [entry] });
    },
    [showToast],
  );

  const handleLibraryUpdateTextProps = useCallback(
    async (itemId: string, propsPatch: Record<string, unknown>) => {
      await runUiToolRef.current('update_item_props', { itemId, props: propsPatch });
    },
    [],
  );

  const handleInspectorUpdateItem = useCallback(
    async (itemId: string, patch: Record<string, unknown>) => {
      const update = { itemId, ...patch };
      const coalesceKey = deriveInspectorItemCoalesceKey([update]);
      await runUiToolRef.current('edit_item', {
        updates: [update],
        ...(coalesceKey ? { historyCoalesceKey: coalesceKey } : {}),
      });
    },
    [],
  );

  const handleInspectorUpdateItemsBatch = useCallback(
    async (updates: Array<Record<string, unknown>>) => {
      const coalesceKey = deriveInspectorItemCoalesceKey(updates);
      await runUiToolRef.current('edit_item', {
        updates,
        ...(coalesceKey ? { historyCoalesceKey: coalesceKey } : {}),
      });
    },
    [],
  );

  const handleInspectorUpdateItemProps = useCallback(
    async (itemId: string, propsPatch: Record<string, unknown>) => {
      const propKeys = Object.keys(propsPatch).sort();
      const isAllBool = propKeys.every((k) => typeof propsPatch[k] === 'boolean');
      const coalesceKey =
        propKeys.length > 0 && !isAllBool
          ? `ui:props:${itemId}:${propKeys.join(',')}`
          : undefined;
      await runUiToolRef.current('update_item_props', {
        itemId,
        props: propsPatch,
        ...(coalesceKey ? { historyCoalesceKey: coalesceKey } : {}),
      });
    },
    [],
  );

  const handleInspectorUpdateEffect = useCallback(
    async (itemId: string, effectId: string, overrides: Record<string, ClipEffectValue>) => {
      const fxKeys = Object.keys(overrides).sort();
      const coalesceKey =
        fxKeys.length > 0 ? `ui:fx:${itemId}:${effectId}:${fxKeys.join(',')}` : undefined;
      await runUiToolRef.current('manage_effects', {
        action: 'update',
        targetItemId: itemId,
        effectId,
        propertyOverrides: overrides,
        ...(coalesceKey ? { historyCoalesceKey: coalesceKey } : {}),
      });
    },
    [],
  );

  const handleInspectorRemoveEffect = useCallback(async (itemId: string, effectId: string) => {
    await runUiToolRef.current('manage_effects', {
      action: 'remove',
      targetItemId: itemId,
      effectId,
    });
  }, []);

  const handleInspectorApplyQuickEffect = useCallback(
    async (itemId: string, assetId: string) => {
      const res = (await runUiToolWithResultRef.current('manage_effects', {
        action: 'add',
        targetItemId: itemId,
        assetId,
      })) as { effect?: { id?: string } } | null;
      const fxId = res?.effect?.id;
      if (typeof fxId === 'string') {
        setSelectedSubTarget({ kind: 'effect', itemId, effectId: fxId });
        if (isNarrowViewportRef.current) setInspectorDrawerOpen(true);
      }
    },
    [],
  );

  const handleInspectorSetZoom = useCallback(
    async (itemId: string, zoom: { shape: ZoomShape; magnification: number } | null) => {
      if (!zoom) {
        await runUiToolRef.current('edit_item', {
          deletes: [{ type: 'effect', assetId: 'builtin:zoom', targetItemId: itemId }],
        });
      } else {
        await runUiToolRef.current('edit_item', {
          adds: [
            {
              type: 'zoom',
              targetItemId: itemId,
              shape: zoom.shape,
              magnification: zoom.magnification,
            },
          ],
        });
      }
    },
    [],
  );

  const handleInspectorApplyTransition = useCallback(
    async (
      outgoingItemId: string,
      incomingItemId: string,
      transitionType: string,
      durationInFrames?: number,
    ) => {
      const tl = activeTimelineRef.current;
      if (!tl) return;
      const outItem = tl.items[outgoingItemId];
      const inItem = tl.items[incomingItemId];
      if (!outItem || !inItem) return;
      const isAudioTr = transitionType === 'audio-cross-fade';
      if (isAudioTr && (outItem.kind !== 'audio' || inItem.kind !== 'audio')) {
        showToast(
          ttRef.current('「声音淡入淡出」仅适用于音频片段', 'Audio Crossfade only applies to audio clips'),
        );
        return;
      }
      if (!isAudioTr && (outItem.kind === 'audio' || inItem.kind === 'audio')) {
        showToast(
          ttRef.current(
            '音频片段仅支持「声音淡入淡出」过渡',
            'Audio clips only support Audio Crossfade transitions',
          ),
        );
        return;
      }
      if (
        outItem.track !== inItem.track ||
        Math.abs(outItem.startFrame + outItem.durationInFrames - inItem.startFrame) > 2
      ) {
        showToast(
          ttRef.current(
            '只有同一轨道上紧邻的片段之间才能添加转场',
            'Transitions can only be added between adjacent clips on the same track',
          ),
        );
        return;
      }
      await runUiToolRef.current('edit_item', {
        adds: [
          {
            type: 'transition',
            transitionType,
            outgoingItemId,
            incomingItemId,
            durationInFrames: durationInFrames ?? 15,
          },
        ],
      });
    },
    [showToast],
  );

  const handleInspectorUpdateTransition = useCallback(
    async (
      transitionId: string,
      patch: {
        transitionType?: string;
        durationInFrames?: number;
        direction?: TransitionDirection;
      },
    ) => {
      await runUiToolRef.current('edit_item', {
        updates: [
          {
            type: 'transition',
            id: transitionId,
            ...patch,
          },
        ],
      });
    },
    [],
  );

  const handleInspectorRemoveTransition = useCallback(async (transitionId: string) => {
    await runUiToolRef.current('edit_item', {
      deletes: [{ type: 'transition', id: transitionId }],
    });
  }, []);

  const handleInspectorSetAspectRatio = useCallback(
    async (ratio: string, fit: 'contain' | 'cover') => {
      await runUiToolRef.current('set_aspect_ratio', { ratio, fit });
    },
    [],
  );

  const handleInspectorUpdateWatermark = useCallback(async (patch: Record<string, unknown>) => {
    const wmKeys = Object.keys(patch).sort();
    const isAllBool = wmKeys.every((k) => typeof patch[k] === 'boolean');
    const coalesceKey =
      wmKeys.length > 0 && !isAllBool ? `ui:wm:${wmKeys.join(',')}` : undefined;
    await runUiToolRef.current('update_watermark', {
      ...patch,
      ...(coalesceKey ? { historyCoalesceKey: coalesceKey } : {}),
    });
  }, []);

  const handleInspectorApplyTrackBackgroundFill = useCallback(
    async (
      trackId: string,
      patch: {
        backgroundFill?: boolean;
        backgroundFillMode?: 'blur' | 'solid';
        backgroundFillColor?: string;
        backgroundFillStrength?: number;
      },
    ) => {
      const tl = activeTimelineRef.current;
      if (!tl) return;
      const targets = Object.values(tl.items).filter(
        (it) => it.track === trackId && (it.kind === 'video' || it.kind === 'image'),
      );
      if (targets.length === 0) return;
      await runUiToolRef.current('edit_item', {
        updates: targets.map((it) => ({ itemId: it.id, ...patch })),
      });
      showToast(
        ttRef.current(
          '已将背景补齐设置应用到本轨 {n} 个片段',
          'Applied background fill to {n} clips on track',
          { n: targets.length },
        ),
      );
    },
    [showToast],
  );

  const handleOpenEffectsLibrary = useCallback(() => setLibraryTab('fx'), []);
  const handleCloseInspectorDrawer = useCallback(() => setInspectorDrawerOpen(false), []);

  if (!activeProject || !activeTimeline) {
    return (
      <>
        <ProjectDashboard
          projects={projects}
          deletedProjects={deletedProjects}
          hwPolicy={hwPolicy}
          runtimeConfig={runtimeConfig}
          loading={loadingDash}
          refreshing={refreshingDash}
          availableUpdate={availableUpdate}
          onRefreshProjects={handleRefreshDashboard}
          onOpenProject={(id) => void openProjectById(id, false)}
          onCreateProject={async (opts) => {
            const created = await window.zrjdApi.createProject(opts);
            await refreshProjects();
            await openProjectById(created.id, false);
          }}
          onDuplicateProject={async (id) => {
            try {
              await window.zrjdApi.duplicateProject(id);
              await refreshProjects();
              showToast(tt('已创建作品副本', 'Project duplicated'));
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
            }
          }}
          exportingPackageId={exportingPackageId}
          importingPackage={importingPackage}
          importPackageProgress={importPackageProgress}
          onExportProjectPackage={async (id) => {
            if (exportingPackageId) return;
            setExportingPackageId(id);
            try {
              const res = await window.zrjdApi.exportProjectPackageDialog(id, { scope: 'all' });
              if (!res || res.canceled) return;
              const missingCount = res.missingFiles?.length ?? 0;
              showToast(
                missingCount > 0
                  ? tt(
                      '工程包已导出（缺失 {n} 个本地文件）',
                      'Package exported ({n} missing files)',
                      { n: missingCount },
                    )
                  : tt('完整工程包已导出', 'Full project package exported'),
              );
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
            } finally {
              setExportingPackageId(null);
            }
          }}
          onImportProjectPackage={async () => {
            if (importingPackage) return;
            setImportingPackage(true);
            setImportPackageProgress(0);
            try {
              const res = await window.zrjdApi.importProjectPackageDialog();
              if (!res || res.canceled) return;
              await refreshProjects();
              if (res.importedFontCount > 0) {
                void refreshImportedFonts();
              }
              const warnCount = res.warnings?.length ?? 0;
              showToast(
                warnCount > 0
                  ? tt(
                      '已导入「{name}」（{w} 项提示）',
                      'Imported "{name}" ({w} notice(s))',
                      { name: res.projectName, w: warnCount },
                    )
                  : tt('已导入工程包「{name}」', 'Imported package "{name}"', {
                      name: res.projectName,
                    }),
              );
              await openProjectById(res.projectId, false);
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
            } finally {
              setImportingPackage(false);
              setImportPackageProgress(null);
            }
          }}
          onDeleteProject={async (id, permanent) => {
            try {
              await window.zrjdApi.deleteProject(id, {
                permanent,
                ...(permanent ? { fromTrash: true } : {}),
              });
              if (permanent) {
                clearProjectPlayheadState(id);
              }
              await refreshProjects();
              showToast(
                permanent
                  ? tt('已彻底删除作品', 'Project permanently deleted')
                  : tt('已移入回收站', 'Moved to Trash'),
              );
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
              void refreshProjects({ showLoading: false });
            }
          }}
          onRestoreProject={async (id) => {
            try {
              await window.zrjdApi.restoreProject(id);
              await refreshProjects();
              showToast(tt('已从回收站恢复', 'Project restored'));
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
              void refreshProjects({ showLoading: false });
            }
          }}
          onRenameProject={async (id, name) => {
            try {
              await window.zrjdApi.renameProject(id, name);
              await refreshProjects();
              showToast(tt('已重命名作品', 'Project renamed'));
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
            }
          }}
          onOpenMcpGuide={() => setShowMcpGuide(true)}
          onOpenSettings={() => openSettingsAt('appearance')}
          onOpenUpdates={() => openSettingsAt('updates')}
          isMaximized={isWindowMaximized}
          onWindowControl={handleWindowControl}
        />
        <Suspense fallback={null}>
          {showMcpGuide && (
            <McpGuideModal
              open={showMcpGuide}
              onClose={() => setShowMcpGuide(false)}
              onToast={showToast}
            />
          )}
          {showShortcuts && (
            <ShortcutsModal open={showShortcuts} onClose={() => setShowShortcuts(false)} />
          )}
          {showSettings && (
            <SettingsModal
              open={showSettings}
              initialTab={settingsInitialTab}
              initialUpdateInfo={availableUpdate}
              onUpdateInfoChange={setAvailableUpdate}
              onClose={() => {
                setShowSettings(false);
                void refreshImportedFonts();
                void window.zrjdApi
                  .getAppSettings?.()
                  .then((cfg) => {
                    if (!cfg) return;
                    if (cfg.previewQualityMode === 'original' || cfg.previewQualityMode === 'smooth') {
                      setPreviewQualityMode(cfg.previewQualityMode);
                    }
                    if (cfg.proxyResolution === '540p' || cfg.proxyResolution === '720p') {
                      setProxyResolution(cfg.proxyResolution);
                    }
                    if (typeof cfg.autoAsrOnImport === 'boolean') setAutoAsrOnImport(cfg.autoAsrOnImport);
                  })
                  .catch(() => {});
              }}
              onOpenShortcuts={() => setShowShortcuts(true)}
              onOpenMcpGuide={() => setShowMcpGuide(true)}
              onToast={showToast}
            />
          )}
        </Suspense>
        <WindowCloseConfirmDialog
          onConfirmClose={() => persistCurrentPlayhead()}
          onHideToBackground={handleHideToBackground}
        />
        {(updateBannerEl || toast) && (
          <div className="zrjd-toast-stack">
            {updateBannerEl}
            {toast && <div className="zrjd-toast">{toast}</div>}
          </div>
        )}
      </>
    );
  }

  const MIN_LEFT_W = 260;
  const MAX_LEFT_W = 560;
  const NARROW_LEFT_MAX = 340;
  const MIN_RIGHT_W = 280;
  const MAX_RIGHT_W = 520;
  const MIN_PREVIEW_W = 360;

  let effectiveLeftW = Math.min(MAX_LEFT_W, Math.max(MIN_LEFT_W, leftPanelWidth));
  let effectiveRightW = Math.min(MAX_RIGHT_W, Math.max(MIN_RIGHT_W, rightPanelWidth));
  let effectiveLeftMax = MAX_LEFT_W;
  let effectiveRightMax = MAX_RIGHT_W;

  if (isNarrowViewport) {
    effectiveLeftMax = Math.max(MIN_LEFT_W, Math.min(NARROW_LEFT_MAX, viewportWidth - 320));
    effectiveLeftW = Math.min(effectiveLeftMax, effectiveLeftW);
  } else {
    const availForSides = Math.max(MIN_LEFT_W + MIN_RIGHT_W, viewportWidth - MIN_PREVIEW_W);
    if (effectiveLeftW + effectiveRightW > availForSides) {
      const excess = effectiveLeftW + effectiveRightW - availForSides;
      const leftShrinkable = Math.max(0, effectiveLeftW - MIN_LEFT_W);
      const rightShrinkable = Math.max(0, effectiveRightW - MIN_RIGHT_W);
      const totalShrinkable = leftShrinkable + rightShrinkable;
      if (totalShrinkable > 0) {
        const leftCut = Math.min(leftShrinkable, Math.round((excess * leftShrinkable) / totalShrinkable));
        const rightCut = Math.min(rightShrinkable, excess - leftCut);
        effectiveLeftW -= leftCut;
        effectiveRightW -= rightCut;
      }
    }
    effectiveLeftMax = Math.max(MIN_LEFT_W, Math.min(MAX_LEFT_W, viewportWidth - effectiveRightW - MIN_PREVIEW_W));
    effectiveRightMax = Math.max(MIN_RIGHT_W, Math.min(MAX_RIGHT_W, viewportWidth - effectiveLeftW - MIN_PREVIEW_W));
  }

  return (
    <div className={`zrjd-editor-shell zrjd-platform-${runtimeConfig?.platform ?? 'win32'}`}>
      <TopBar
        project={activeProject}
        timeline={activeTimeline}
        telemetry={telemetry}
        hwPolicy={hwPolicy}
        lockStatus={lockStatus}
        platform={runtimeConfig?.platform ?? 'win32'}
        saveState={saveState}
        refreshing={refreshingProject}
        onRetrySave={() => {
          const last = lastFailedMutationRef.current;
          if (last) {
            void runUiTool(last.toolName, last.args);
          } else {
            void openProjectById(activeProject.id, true).then(() => setSaveState('saved'));
          }
        }}
        onRefreshProject={handleRefreshActiveProject}
        onBackToDashboard={() => {
          cancelPendingPlayheadPersist();
          persistCurrentPlayhead();
          playheadOwnerRef.current = { projectId: null, timelineId: null };
          setIsPlaying(false);
          setShuttleSpeed(0);
          setTimelineNavStack([]);
          setSelectedIds([]);
          setSelectedItemId(null);
          setSelectedCueId(null);
          setSelectedSubTarget(null);
          setHistoryStats({ undoDepth: 0, redoDepth: 0 });
          setActiveProject(null);
          void refreshProjects();
        }}
        onSwitchTimeline={switchActiveTimeline}
        canUndo={historyStats.undoDepth > 0}
        canRedo={historyStats.redoDepth > 0}
        onUndo={() => {
          if (historyStats.undoDepth <= 0) {
            showToast(tt('没有可撤销的操作', 'Nothing to undo'));
            return;
          }
          void runUiTool('undo_last_change', {});
        }}
        onRedo={() => {
          if (historyStats.redoDepth <= 0) {
            showToast(tt('没有可重做的操作', 'Nothing to redo'));
            return;
          }
          void runUiTool('redo_last_change', {});
        }}
        onRenameProject={async (name) => {
          try {
            await window.zrjdApi.renameProject(activeProject.id, name);
            await openProjectById(activeProject.id, true);
            showToast(tt('已重命名作品', 'Project renamed'));
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err));
          }
        }}
        onRecoverLock={() => void handleTakeoverProjectLock()}
        onOpenExport={() => {
          setIsPlaying(false);
          setShuttleSpeed(0);
          setShowExport(true);
        }}
        onOpenShortcuts={() => setShowShortcuts(true)}
        onOpenVersionHistory={() => setShowVersions(true)}
        onOpenMcpGuide={() => setShowMcpGuide(true)}
        onOpenSettings={() => openSettingsAt('appearance')}
        onOpenUpdates={() => openSettingsAt('updates')}
        availableUpdate={availableUpdate}
        onOpenTranscriptWorkspace={() => setShowTranscriptWorkspace(true)}
        onOpenSceneDetect={() => setShowSceneDetect(true)}
        isMaximized={isWindowMaximized}
        onWindowControl={handleWindowControl}
      />

      {externalLocked && !runtimeConfig?.smokeMode && (
        <MultiWindowConflictBanner
          lockStatus={lockStatus}
          readOnlyAcknowledged={readOnlyAcknowledgedProjectId === activeProject.id}
          onContinueReadOnly={() => setReadOnlyAcknowledgedProjectId(activeProject.id)}
          onTakeover={handleTakeoverProjectLock}
          onBackToList={() => {
            cancelPendingPlayheadPersist();
            persistCurrentPlayhead();
            playheadOwnerRef.current = { projectId: null, timelineId: null };
            setIsPlaying(false);
            setShuttleSpeed(0);
            setTimelineNavStack([]);
            setSelectedIds([]);
            setSelectedItemId(null);
            setReadOnlyAcknowledgedProjectId(null);
            setLockStatus({ locked: false, lock: null, alive: false });
            setActiveProject(null);
            void refreshProjects();
          }}
        />
      )}

      <div
        className="zrjd-workspace"
        data-narrow-workspace={isNarrowViewport ? 'true' : 'false'}
        style={{
          gridTemplateColumns: isNarrowViewport
            ? `${effectiveLeftW}px 1fr`
            : `${effectiveLeftW}px 1fr ${effectiveRightW}px`,
        }}
      >
        <PanelResizer
          direction="horizontal"
          value={effectiveLeftW}
          min={MIN_LEFT_W}
          max={effectiveLeftMax}
          label={tt('拖动调整左侧素材栏宽度', 'Drag to resize media library width')}
          style={{ left: `${effectiveLeftW}px` }}
          onChange={setLeftPanelWidth}
          onCommit={(v) => {
            try {
              localStorage.setItem('zrjd.layout.leftW', String(v));
            } catch {
              // ignore
            }
          }}
          onReset={() => {
            setLeftPanelWidth(368);
            try {
              localStorage.removeItem('zrjd.layout.leftW');
            } catch {
              // ignore
            }
          }}
        />
        {!isNarrowViewport && (
          <PanelResizer
            direction="horizontal"
            invert
            value={effectiveRightW}
            min={MIN_RIGHT_W}
            max={effectiveRightMax}
            label={tt('拖动调整右侧属性栏宽度', 'Drag to resize inspector width')}
            style={{ right: `${effectiveRightW}px`, left: 'auto' }}
            onChange={setRightPanelWidth}
            onCommit={(v) => {
              try {
                localStorage.setItem('zrjd.layout.rightW', String(v));
              } catch {
                // ignore
              }
            }}
            onReset={() => {
              setRightPanelWidth(340);
              try {
                localStorage.removeItem('zrjd.layout.rightW');
              } catch {
                // ignore
              }
            }}
          />
        )}
        <LibraryPanel
          mediaPool={activeProject.media}
          timeline={activeTimeline}
          selectedItem={selectedItem}
          playheadFrameRef={playheadFrameRef}
          activeTab={libraryTab}
          onTabChange={setLibraryTab}
          disabled={externalLocked}
          importing={isImportingMedia}
          projectId={activeProject.id}
          decodeBaseUrl={runtimeConfig?.decodeBaseUrl}
          decodeToken={runtimeConfig?.decodeToken}
          selectedAssetId={selectedLibraryAssetId}
          onSelectAsset={handleSelectLibraryAsset}
          onPreviewAsset={handlePreviewLibraryAsset}
          onImportMedia={handleLibraryImportMedia}
          onImportFolder={handleLibraryImportFolder}
          onImportDroppedPaths={handleLibraryImportDroppedPaths}
          onAddAssetToTimeline={handleLibraryAddAssetToTimeline}
          onSetDefaultImportTrack={handleLibrarySetDefaultImportTrack}
          onCreateAndSelectTrack={handleLibraryCreateAndSelectTrack}
          onForceProxy={handleLibraryForceProxy}
          onRefreshProject={handleLibraryRefreshProject}
          onToast={showToast}
          onApplyEffect={handleLibraryApplyEffect}
          onApplyTransition={handleLibraryApplyTransition}
          onAddAuthoredItem={handleLibraryAddAuthoredItem}
          onUpdateTextProps={handleLibraryUpdateTextProps}
          onUpdateCaptions={handleUpdateCaptions}
          onSaveItemTranscript={handleSaveItemTranscript}
          onOpenTranscriptWorkspace={handleOpenTranscriptWorkspace}
          onSeekFrame={seekToFrame}
          selectedCueId={selectedCueId}
          selectedCueSeq={selectedCueSeq}
          onSelectCue={handleSelectCue}
          isPlaying={effectivePlaying}
          {...(libraryWatchProps as unknown as Partial<ComponentProps<typeof LibraryPanel>>)}
        />

        <PreviewCanvas
          muted={previewMuted}
          onMutedChange={setPreviewMuted}
          audioMeterDock={audioMeterDock}
          onAudioMeterDockChange={handleAudioMeterDockChange}
          onAudioEngineChange={setPreviewAudioEngine}
          sourcePreviewAsset={
            sourcePreviewAssetId ? activeProject.media[sourcePreviewAssetId] ?? null : null
          }
          onCloseSourcePreview={() => setSourcePreviewAssetId(null)}
          project={activeProject}
          timeline={activeTimeline}
          playheadFrameRef={playheadFrameRef}
          seekEvent={seekEvent}
          totalFrames={totalFrames}
          isPlaying={isPlaying}
          runtimeConfig={runtimeConfig}
          smokeMode={Boolean(runtimeConfig?.smokeMode)}
          onPlayheadChange={setPlayheadFrame}
          onPlayingChange={(playing) => {
            if (!playing) setShuttleSpeed(0);
            setIsPlaying(playing);
          }}
          onTelemetryChange={setTelemetry}
          selectedItemId={selectedItemId}
          onSelectItem={(id) => handleSelectItemIds(id ? [id] : [])}
          selectedSubTarget={selectedSubTarget}
          onSelectSubTarget={setSelectedSubTarget}
          selectedCueId={selectedCueId}
          onSelectCue={handleSelectCue}
          onCommitItemPatch={async (itemId, patch) => {
            await runUiTool('edit_item', { updates: [{ itemId, ...patch }] });
          }}
          onCommitItemProps={async (itemId, propsPatch) => {
            await runUiTool('update_item_props', { itemId, props: propsPatch });
          }}
          onCommitEffectOverrides={async (itemId, effectId, overrides) => {
            await runUiTool('manage_effects', {
              action: 'update',
              targetItemId: itemId,
              effectId,
              propertyOverrides: overrides,
            });
          }}
          onApplyEffect={handleApplyVisualEffect}
          onCommitCaptionCueText={async (trackId, cueIndex, text) => {
            await handleUpdateCaptions({
              action: 'cue_update',
              captionTrackId: trackId,
              trackId,
              json: { index: cueIndex, text },
            });
          }}
          onCommitCaptionLayout={async (trackId, layoutPatch) => {
            await handleUpdateCaptions({
              action: 'layout',
              captionTrackId: trackId,
              trackId,
              historyCoalesceKey: `ui:cap-layout:${trackId}:${Object.keys(layoutPatch).sort().join(',')}`,
              json: layoutPatch,
            });
          }}
          onSeekFrame={seekToFrame}
          disabled={externalLocked}
          shuttleSpeed={shuttleSpeed}
          onShuttleBack={() => {
            const cur = shuttleSpeedRef.current;
            const next = cur >= 0 ? -1 : cur === -1 ? -2 : cur === -2 ? -4 : -8;
            setIsPlaying(false);
            setShuttleSpeed(next);
          }}
          onShuttleForward={() => {
            const cur = shuttleSpeedRef.current;
            const next = cur === 0 && isPlaying ? 2 : cur <= 0 ? 1 : cur === 1 ? 2 : cur === 2 ? 4 : 8;
            setIsPlaying(next === 1);
            setShuttleSpeed(next);
          }}
          onAddMarker={() => {
            void runUiTool('manage_markers', {
              action: 'create',
              fromFrame: getPlayheadFrame(),
              durationFrames: 0,
              color: 'yellow',
              note: tt('标记', 'Marker'),
            });
          }}
          onTrimToPlayhead={(side) => {
            if (externalLocked) return;
            const curPlayhead = getPlayheadFrame();
            const curIds = selectedIds.length > 0 ? selectedIds : selectedItemId ? [selectedItemId] : [];
            let target: TimelineItem | null = null;
            for (const id of curIds) {
              const it = activeTimeline.items[id];
              if (
                it &&
                !activeTimeline.tracks[it.track]?.locked &&
                curPlayhead > it.startFrame &&
                curPlayhead < it.startFrame + it.durationInFrames
              ) {
                target = it;
                break;
              }
            }
            if (!target) {
              const mainId = getMainTrackId(activeTimeline);
              for (const tid of [
                ...(selectedTrackId ? [selectedTrackId] : []),
                mainId,
                ...activeTimeline.trackOrder,
              ]) {
                if (activeTimeline.tracks[tid]?.locked) continue;
                for (const id of activeTimeline.itemOrderByTrack[tid] ?? []) {
                  const it = activeTimeline.items[id];
                  if (it && curPlayhead > it.startFrame && curPlayhead < it.startFrame + it.durationInFrames) {
                    target = it;
                    break;
                  }
                }
                if (target) break;
              }
            }
            if (!target) {
              showToast(tt('请将播放头停在需要裁剪的片段中间', 'Move playhead inside a clip to trim'));
              return;
            }
            const mainId = getMainTrackId(activeTimeline);
            const magnetOn = readInteractionMainMagnet(activeTimeline);
            void runUiTool('edit_timeline_ops', {
              action: side === 'left' ? 'trim_left' : 'trim_right',
              itemId: target.id,
              atFrame: curPlayhead,
              ripple: magnetOn && target.track === mainId,
            });
          }}
          onToast={showToast}
          previewQualityMode={previewQualityMode}
          onTogglePreviewQualityMode={(mode) => {
            setPreviewQualityMode(mode);
            void window.zrjdApi.updateAppSettings?.({ previewQualityMode: mode }).catch(() => {});
            if (mode === 'smooth' && activeProject) {
              enqueueProjectProxies(activeProject, mode);
            }
          }}
          cropMode={cropModeActive}
          onToggleCropMode={() => setCropModeActive((v) => !v)}
          onSpacePanActivity={(used) => {
            if (used) spacePanUsedRef.current = true;
          }}
        />

        <InspectorPanel
          timeline={activeTimeline}
          selectedItem={selectedItem}
          selectedItems={selectedItems}
          playheadFrameRef={playheadFrameRef}
          getPlayheadFrame={getLivePlayheadFrame}
          disabled={externalLocked}
          decodeBaseUrl={runtimeConfig?.decodeBaseUrl}
          decodeToken={runtimeConfig?.decodeToken}
          onSeekFrame={seekToFrame}
          onUpdateItem={handleInspectorUpdateItem}
          onUpdateItemsBatch={handleInspectorUpdateItemsBatch}
          onUpdateItemProps={handleInspectorUpdateItemProps}
          onUpdateEffect={handleInspectorUpdateEffect}
          onRemoveEffect={handleInspectorRemoveEffect}
          onApplyQuickEffect={handleInspectorApplyQuickEffect}
          selectedSubTarget={selectedSubTarget}
          onSelectSubTarget={setSelectedSubTarget}
          selectedCueId={selectedCueId}
          selectedCueSeq={selectedCueSeq}
          onSelectCue={handleSelectCue}
          isPlaying={effectivePlaying}
          preferStyleTabWhenCueSelected={libraryTab === 'captions'}
          onUpdateCaptions={handleUpdateCaptions}
          onOpenTranscriptWorkspace={handleOpenTranscriptWorkspace}
          onSetZoom={handleInspectorSetZoom}
          onApplyTransition={handleInspectorApplyTransition}
          onUpdateTransition={handleInspectorUpdateTransition}
          onRemoveTransition={handleInspectorRemoveTransition}
          onSetAspectRatio={handleInspectorSetAspectRatio}
          onUpdateWatermark={handleInspectorUpdateWatermark}
          onApplyTrackBackgroundFill={handleInspectorApplyTrackBackgroundFill}
          onToast={showToast}
          onOpenEffectsLibrary={handleOpenEffectsLibrary}
          drawerMode={isNarrowViewport}
          drawerOpen={!isNarrowViewport || inspectorDrawerOpen}
          onCloseDrawer={handleCloseInspectorDrawer}
        />
        {isNarrowViewport && inspectorDrawerOpen && (
          <div
            className="zrjd-inspector-drawer-scrim"
            aria-hidden="true"
            onClick={() => setInspectorDrawerOpen(false)}
          />
        )}
        {isNarrowViewport && (
          <button
            type="button"
            className="zrjd-inspector-drawer-toggle"
            data-inspector-drawer-toggle="true"
            data-drawer-open={inspectorDrawerOpen ? 'true' : 'false'}
            aria-expanded={inspectorDrawerOpen}
            aria-label={
              inspectorDrawerOpen
                ? tt('收起属性面板', 'Collapse Inspector')
                : tt('展开属性面板', 'Expand Inspector')
            }
            title={
              inspectorDrawerOpen
                ? tt('收起属性面板', 'Collapse Inspector')
                : tt('展开属性面板', 'Expand Inspector')
            }
            onClick={() => setInspectorDrawerOpen((open) => !open)}
          >
            {inspectorDrawerOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
            <span>{tt('属性', 'Props')}</span>
          </button>
        )}
      </div>

      <PanelResizer
        direction="vertical"
        invert
        value={timelineHeight}
        min={180}
        max={typeof window !== 'undefined' ? Math.max(280, Math.round(window.innerHeight * 0.6)) : 540}
        label={tt('上下拖动调整时间轴高度', 'Drag to resize timeline height')}
        onChange={setTimelineHeight}
        onCommit={(v) => {
          try {
            localStorage.setItem('zrjd.layout.timelineH', String(v));
          } catch {
            // ignore
          }
        }}
        onReset={() => {
          setTimelineHeight(270);
          try {
            localStorage.removeItem('zrjd.layout.timelineH');
          } catch {
            // ignore
          }
        }}
      />

      <TimelinePanel
        heightPx={timelineHeight}
        audioEngine={previewAudioEngine}
        audioMeterVisible={audioMeterDock === 'timeline'}
        audioMuted={previewMuted}
        onToggleAudioMute={() => setPreviewMuted((m) => !m)}
        audioSeekSeq={seekEvent?.seq ?? 0}
        onSwitchAudioMeterDock={() => handleAudioMeterDockChange('preview')}
        timeline={activeTimeline}
        isPlaying={effectivePlaying}
        totalFrames={totalFrames}
        selectedItemId={selectedItemId}
        onPausePlayback={handlePausePlayback}
        onApplyEffect={handleApplyVisualEffect}
        selectedCueId={selectedCueId}
        onSelectCue={handleSelectCue}
        selectedTransitionId={
          selectedSubTarget?.kind === 'transition' ? selectedSubTarget.transitionId : null
        }
        onSelectTransition={handleSelectTransition}
        hasSubSelection={Boolean(selectedSubTarget)}
        zoomPxPerSec={zoomPxPerSec}
        disabled={externalLocked}
        onZoomChange={setZoomPxPerSec}
        zoomActionsRef={timelineZoomActionsRef}
        onSeekFrame={seekToFrame}
        onPreviewAxisFrame={setHoverPlayheadFrame}
        onSelectItem={(id) => handleSelectItemIds(id ? [id] : [])}
        onAddTrack={async (kind) => {
          await runUiTool('edit_track', { action: 'create', kind });
        }}
        onToggleTrackProp={async (trackId: TrackId, prop: 'hidden' | 'muted' | 'locked') => {
          const cur = activeTimeline.tracks[trackId]?.[prop] === true;
          await runUiTool('edit_track', {
            action: 'update',
            trackId,
            [prop]: !cur,
          });
        }}
        onSplitAtPlayhead={async () => {
          if (!selectedItemId) return;
          await runUiTool('split_item', {
            itemId: selectedItemId,
            atFrame: getPlayheadFrame(),
          });
        }}
        onDuplicateSelected={async () => {
          if (!selectedItemId) return;
          await runUiTool('duplicate_item', { itemId: selectedItemId });
        }}
        onDeleteSelected={async () => {
          await deleteCurrentSelection(false);
        }}
        onUpdateItemTiming={async (itemId, patch) => {
          if (patch.track) {
            await runUiTool('edit_item', { updates: [{ itemId, ...patch }] });
          } else {
            await runUiTool('set_item_timing', { itemId, ...patch });
          }
        }}
        project={activeProject}
        selectedIds={selectedIds}
        onSelectIds={handleSelectItemIds}
        activeTool={activeTool}
        onActiveToolChange={setActiveTool}
        onRunTool={runUiTool}
        onSwitchTimeline={switchActiveTimeline}
        timelineNavStack={timelineNavStack}
        onEnterSubdraft={(tid) => {
          if (!activeProject.timelines[tid]) return;
          setTimelineNavStack((prev) => [...prev, activeTimeline.id]);
          switchActiveTimeline(tid);
        }}
        onExitSubdraft={() => {
          if (timelineNavStack.length === 0) return;
          const parentId = timelineNavStack[timelineNavStack.length - 1]!;
          setTimelineNavStack((prev) => prev.slice(0, -1));
          if (activeProject.timelines[parentId]) {
            switchActiveTimeline(parentId);
          }
        }}
        onAddAssetToTrack={async (assetId, trackId, startFrame, opts) => {
          if (externalLocked) return;
          const asset = activeProject.media[assetId];
          const kind: 'video' | 'audio' =
            asset?.kind === 'audio' || /^library:(?:sound|bgm|sfx):/.test(assetId) ? 'audio' : 'video';
          if (
            trackId &&
            activeTimeline.tracks[trackId] &&
            trackKindOfTimeline(activeTimeline, trackId) !== kind
          ) {
            showToast(
              kind === 'audio'
                ? tt('音频素材不能放到视频轨，请拖到音频轨', 'Audio clips cannot be placed on video tracks')
                : tt(
                    '视频或画面素材不能放到音频轨（放在音频轨不会显示画面），请拖到视频轨',
                    'Visual clips cannot be placed on audio tracks (no picture would appear); drop on a video track',
                  ),
            );
            return;
          }
          const targetTrack =
            trackId && activeTimeline.tracks[trackId]
              ? trackId
              : resolveUnlockedTargetTrack(activeTimeline, kind, selectedTrackId);
          if (!targetTrack || !activeTimeline.tracks[targetTrack]) {
            showToast(
              tt(
                '没有可用的目标轨道，请先点击「添加轨道」',
                'No target track available; please click + Add Track first',
              ),
            );
            return;
          }
          if (activeTimeline.tracks[targetTrack]?.locked) {
            showToast(
              tt('目标轨道已锁定，无法放置素材', 'Target track is locked and cannot accept media'),
            );
            return;
          }
          const tlFps = Math.max(1, activeTimeline.fps);
          const estDur =
            typeof opts?.durationInFrames === 'number'
              ? Math.max(1, Math.round(opts.durationInFrames))
              : asset
                ? Math.max(1, Math.round((asset.durationInFrames / (asset.fps || tlFps)) * tlFps))
                : Math.round(tlFps * 3);
          const colMode = readInteractionCollisionMode(activeTimeline);
          const colPlan = planTrackCollisionResolution(activeTimeline, {
            mode: colMode,
            trackId: targetTrack,
            startFrame,
            durationInFrames: estDur,
          });
          if (colPlan.blocked) {
            showToast(
              tt(
                '该位置已有片段重叠，已拦截放置（不会自动新建轨道）',
                'Clip overlaps an existing clip on this track; drop blocked',
              ),
            );
            return;
          }
          await runUiTool('edit_item', {
            adds: [
              ...colPlan.adds,
              {
                type: asset?.kind ?? kind,
                assetId,
                track: targetTrack,
                startFrame,
                ...(typeof opts?.srcInFrame === 'number' ? { srcInFrame: opts.srcInFrame } : {}),
                ...(typeof opts?.durationInFrames === 'number'
                  ? { durationInFrames: opts.durationInFrames }
                  : {}),
              },
            ],
            ...(colPlan.updates.length > 0 ? { updates: colPlan.updates } : {}),
            ...(colPlan.deletes.length > 0 ? { deletes: colPlan.deletes } : {}),
          });
        }}
        onInsertAudioAtTrack={async (trackId, startFrame) => {
          if (externalLocked) return;
          const projId = activeProject.id;
          const selectedAsset = selectedLibraryAssetId ? activeProject.media[selectedLibraryAssetId] : undefined;
          if (selectedAsset && selectedAsset.kind === 'audio') {
            await runUiTool('edit_item', {
              adds: [{ type: 'audio', assetId: selectedAsset.id, track: trackId, startFrame }],
            });
            return;
          }
          if (isImportingMediaRef.current) return;
          isImportingMediaRef.current = true;
          setIsImportingMedia(true);
          beginRendererBusy();
          try {
            const res = await window.zrjdApi.importFilesDialog(projId, {
              allowMultiple: false,
              filters: [
                {
                  name: tt('音频文件', 'Audio Files'),
                  extensions: ['mp3', 'wav', 'aac', 'm4a', 'flac', 'ogg', 'opus'],
                },
              ],
            });
            if (res.canceled || activeProjectIdRef.current !== projId) return;
            await openProjectById(projId, true);
            if (activeProjectIdRef.current !== projId) return;
            const importedList = Array.isArray(res.imported)
              ? (res.imported as Array<{ id?: string; kind?: string; src?: string; name?: string }>)
              : [];
            const firstAudio = importedList.find((it) => it?.id && it.kind === 'audio') ?? importedList[0];
            if (firstAudio?.id) {
              await runUiTool('edit_item', {
                adds: [{ type: 'audio', assetId: firstAudio.id, track: trackId, startFrame }],
              });
              triggerAutoAsrForAssets(projId, importedList);
            }
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err));
          } finally {
            isImportingMediaRef.current = false;
            setIsImportingMedia(false);
            endRendererBusy();
          }
        }}
        canPaste={clipboardCount > 0}
        canPasteFx={hasFxClipboard}
        onCopy={handleCopyItems}
        onCut={handleCutItems}
        onPaste={handlePasteItems}
        onCopyAttributes={handleCopyAttributes}
        onPasteAttributes={handlePasteAttributes}
        selectedLibraryAssetId={
          selectedLibraryAssetId && activeProject.media[selectedLibraryAssetId]
            ? selectedLibraryAssetId
            : null
        }
        onSelectTrack={(tid) => setSelectedTrackId(tid)}
        markerNoteTriggerSeq={markerNoteTriggerSeq}
        onToast={showToast}
        decodeBaseUrl={runtimeConfig?.decodeBaseUrl}
        decodeToken={runtimeConfig?.decodeToken}
        onOpenShortcuts={() => setShowShortcuts(true)}
        onOpenTranscriptWorkspace={() => setShowTranscriptWorkspace(true)}
        onOpenSceneDetect={() => setShowSceneDetect(true)}
        onSetAspectRatio={async (ratio, fit) => {
          await runUiTool('set_aspect_ratio', { ratio, fit });
        }}
      />

      <Suspense fallback={null}>
        {showShortcuts && (
          <ShortcutsModal open={showShortcuts} onClose={() => setShowShortcuts(false)} />
        )}

        {showExport && (
          <ExportModal
            project={activeProject}
            timeline={activeTimeline}
            hwPolicy={hwPolicy}
            selectedItemId={selectedItemId}
            onClose={() => setShowExport(false)}
          />
        )}

        {showTranscriptWorkspace && (
          <TranscriptWorkspace
            open={showTranscriptWorkspace}
            project={activeProject}
            timeline={activeTimeline}
            selectedItem={selectedItem}
            onRunTool={runUiToolWithResult}
            onClose={() => setShowTranscriptWorkspace(false)}
            onToast={showToast}
            onSeekFrame={seekToFrame}
            {...(transcriptCutProps as unknown as Partial<ComponentProps<typeof TranscriptWorkspace>>)}
          />
        )}

        {pasteAttrsModalState !== null && (
          <PasteAttributesModal
            open={pasteAttrsModalState !== null}
            availableMask={availablePasteMask}
            targetCount={pasteAttrsModalState?.targetItemIds.length ?? 0}
            onConfirm={applySelectivePasteAttributes}
            onClose={() => setPasteAttrsModalState(null)}
          />
        )}

        {showSceneDetect && (
          <SceneDetectModal
            open={showSceneDetect}
            project={activeProject}
            timeline={activeTimeline}
            selectedItem={selectedItem}
            onRunTool={runUiToolWithResult}
            onClose={() => setShowSceneDetect(false)}
            onToast={showToast}
            onSeekFrame={seekToFrame}
          />
        )}

        {showVersions && (
          <VersionHistoryModal
            open={showVersions}
            projectId={activeProject.id}
            currentRevision={activeProject.revision}
            onRestored={async () => {
              await openProjectById(activeProject.id, true);
            }}
            onClose={() => setShowVersions(false)}
            onToast={showToast}
          />
        )}

        {showMcpGuide && (
          <McpGuideModal
            open={showMcpGuide}
            onClose={() => setShowMcpGuide(false)}
            onToast={showToast}
          />
        )}

        {showSettings && (
          <SettingsModal
            open={showSettings}
            initialTab={settingsInitialTab}
            initialUpdateInfo={availableUpdate}
            onUpdateInfoChange={setAvailableUpdate}
            projectId={activeProject.id}
            onClose={() => {
              setShowSettings(false);
              void refreshImportedFonts();
              void window.zrjdApi
                .getAppSettings?.()
                .then((cfg) => {
                  if (!cfg) return;
                  const nextQuality: PreviewQualityPref =
                    cfg.previewQualityMode === 'original' || cfg.previewQualityMode === 'smooth'
                      ? cfg.previewQualityMode
                      : previewQualityMode;
                  const nextResolution: ProxyResolutionPref =
                    cfg.proxyResolution === '540p' || cfg.proxyResolution === '720p'
                      ? cfg.proxyResolution
                      : proxyResolution;
                  const qualityChanged = nextQuality !== previewQualityMode;
                  const resolutionChanged = nextResolution !== proxyResolution;
                  if (cfg.previewQualityMode === 'original' || cfg.previewQualityMode === 'smooth') {
                    setPreviewQualityMode(nextQuality);
                  }
                  if (cfg.proxyResolution === '540p' || cfg.proxyResolution === '720p') {
                    setProxyResolution(nextResolution);
                  }
                  if (typeof cfg.autoAsrOnImport === 'boolean') setAutoAsrOnImport(cfg.autoAsrOnImport);
                  if ((qualityChanged || resolutionChanged) && nextQuality === 'smooth' && activeProject) {
                    enqueueProjectProxies(activeProject, nextQuality, nextResolution);
                  }
                })
                .catch(() => {});
            }}
            onOpenShortcuts={() => setShowShortcuts(true)}
            onOpenMcpGuide={() => setShowMcpGuide(true)}
            onToast={showToast}
          />
        )}
      </Suspense>

      <WindowCloseConfirmDialog
        onConfirmClose={() => persistCurrentPlayhead()}
        onHideToBackground={handleHideToBackground}
      />

      {(updateBannerEl || toast) && (
        <div className="zrjd-toast-stack">
          {updateBannerEl}
          {toast && <div className="zrjd-toast">{toast}</div>}
        </div>
      )}
    </div>
  );
}
