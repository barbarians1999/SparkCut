import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowLeftFromLine,
  ArrowRightFromLine,
  AudioLines,
  Bookmark,
  Camera,
  Check,
  ChevronFirst,
  ChevronLast,
  Crop,
  FastForward,
  Layers,
  Maximize,
  Maximize2,
  MoreHorizontal,
  Pause,
  Play,
  Rewind,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  DecodedFrameSurface,
  LayerTextureProvider,
  PlannedCaptionOverlay,
  PlannedLayer,
  PlannedWatermark,
  RenderTelemetry,
  RgbaSurface,
  VideoDecodePool,
} from '../../core/contracts';
import { isNv12Surface } from '../../core/contracts';
import { resolveMaskAt } from '../../core/keyframes';
import { getClipDisplayName } from '../../core/schema';
import type {
  CaptionLayout,
  MediaAsset,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
} from '../../core/types';
import { SourcePreviewOverlay } from './preview/SourcePreviewOverlay';
import { planFrame } from '../../renderer/planFrame';
import { computeFitRect } from '../../renderer/transform25d';
import { createUnifiedCompositor, type UnifiedCompositor } from '../../renderer/UnifiedCompositor';
import { PillSelect } from './ui/PillSelect';
import { SegmentedTabsContainer } from './ui/SegmentedTabs';
import { AudioPlaybackEngine } from '../audio/AudioPlaybackEngine';
import { useT } from '../i18n/locale';
import { BrowserLayerTextureProvider } from '../renderer/BrowserLayerTextureProvider';
import { isPlaybackBusy, setPlaybackActivity } from '../renderer/playbackActivity';
import {
  computeShuttleFrameStride,
  PreviewPrefetchController,
} from '../renderer/PreviewPrefetchController';
import { RendererVideoPool, type PreviewQualityTier } from '../renderer/RendererVideoPool';
import { isEditableTarget, isMacPlatform } from '../shortcuts';
import type { ActiveSubSelection, RuntimeConfig } from '../types';
import { formatTimecode } from '../utils/format';
import { AudioLevelMeter, type AudioMeterDock } from './preview/AudioLevelMeter';
import { MotionPathOverlay } from './preview/MotionPathOverlay';
import {
  PreviewInlineTextEditor,
  type InlineTextTarget,
} from './preview/PreviewInlineTextEditor';
import { PreviewRegionOverlay } from './preview/PreviewRegionOverlay';
import { PreviewTransformOverlay } from './preview/PreviewTransformOverlay';
import { SafeZoneOverlay } from './preview/SafeZoneOverlay';
import {
  buildLiveProjectDoc,
  computeItemGeometry,
  inverseMatrixPoint,
  type ActiveCaptionHit,
  type ItemScreenGeometry,
  type LiveCaptionLayoutsMap,
  type LiveItemOverride,
  type LiveOverridesMap,
  type PreviewPoint,
} from './preview/liveTransformPreview';

const ZOOM_PRESETS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const;
const MIN_CANVAS_ZOOM = 0.25;
const MAX_CANVAS_ZOOM = 4.0;
const REGION_EFFECT_ASSET_IDS = new Set<string>([
  'builtin:fx-local-gaussian-blur',
  'builtin:fx-local-mosaic',
  'builtin:fx-rect-mask',
  'builtin:fx-circle-mask',
  'builtin:fx-magnify',
]);

function clampZoom(z: number): number {
  return Math.max(MIN_CANVAS_ZOOM, Math.min(MAX_CANVAS_ZOOM, Math.round(z * 100) / 100));
}

function pointInPolygon(nx: number, ny: number, pts: ReadonlyArray<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i]![0];
    const yi = pts[i]![1];
    const xj = pts[j]![0];
    const yj = pts[j]![1];
    const intersect = yi > ny !== yj > ny && nx < ((xj - xi) * (ny - yi)) / ((yj - yi) || 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function sampleSurfaceMaxAlpha(
  surface: RgbaSurface,
  sx: number,
  sy: number,
  radius: number,
): number {
  const w = surface.width;
  const h = surface.height;
  if (w <= 0 || h <= 0 || surface.data.length < w * h * 4) return 0;
  const x0 = Math.max(0, Math.floor(sx - radius));
  const x1 = Math.min(w - 1, Math.ceil(sx + radius));
  const y0 = Math.max(0, Math.floor(sy - radius));
  const y1 = Math.min(h - 1, Math.ceil(sy + radius));
  let maxA = 0;
  for (let y = y0; y <= y1; y += 1) {
    const rowOff = y * w * 4;
    for (let x = x0; x <= x1; x += 1) {
      const a = surface.data[rowOff + x * 4 + 3] ?? 0;
      if (a > maxA) {
        maxA = a;
        if (maxA >= 24) return maxA;
      }
    }
  }
  return maxA;
}

export const STARTUP_VIDEO_WARMUP_TIMEOUT_MS = 250;

export function wrapHitVideoPool(
  videoPool: VideoDecodePool,
  assetSurfaceMap: Map<string, DecodedFrameSurface>,
): VideoDecodePool {
  const recordSurface = (assetId: string, srcPath: string, surf: DecodedFrameSurface) => {
    if (assetSurfaceMap.size > 24) {
      const firstKey = assetSurfaceMap.keys().next().value;
      if (firstKey !== undefined) assetSurfaceMap.delete(firstKey);
    }
    if (assetId) assetSurfaceMap.set(assetId, surf);
    if (srcPath) assetSurfaceMap.set(srcPath, surf);
  };

  return {
    mode: videoPool.mode,
    getFrame: async (assetId: string, srcPath: string, frameIndex: number, fps: number) => {
      const surf = await videoPool.getFrame(assetId, srcPath, frameIndex, fps);
      recordSurface(assetId, srcPath, surf);
      return surf;
    },
    ...(videoPool.getFrameSurface
      ? {
          getFrameSurface: async (
            assetId: string,
            srcPath: string,
            frameIndex: number,
            fps: number,
            preferredFormat?: 'rgba' | 'nv12',
          ) => {
            const surf = await videoPool.getFrameSurface!(
              assetId,
              srcPath,
              frameIndex,
              fps,
              preferredFormat,
            );
            recordSurface(assetId, srcPath, surf);
            return surf;
          },
        }
      : {}),
    evictAsset: (assetId: string) => videoPool.evictAsset(assetId),
    dispose: () => videoPool.dispose(),
  };
}

export function isSurfaceOpaqueAtLocalPoint(
  surf: DecodedFrameSurface,
  localX: number,
  localY: number,
  compWidth: number,
  compHeight: number,
  fit: TimelineDoc['fit'] = 'contain',
): boolean {
  const fitRect = computeFitRect(compWidth, compHeight, surf.width, surf.height, fit ?? 'contain');
  const u = (localX - fitRect.x) / Math.max(1, fitRect.width);
  const v = (localY - fitRect.y) / Math.max(1, fitRect.height);
  if (u < 0 || u > 1 || v < 0 || v > 1) return false;
  if (isNv12Surface(surf)) return true;
  return sampleSurfaceMaxAlpha(surf, u * surf.width, v * surf.height, 2) >= 8;
}

export async function runTwoPhasePlayStartup(opts: {
  awaitInitialFrame: () => Promise<void>;
  startAudio: () => Promise<void>;
  isCancelled: () => boolean;
  timeoutMs?: number;
}): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? STARTUP_VIDEO_WARMUP_TIMEOUT_MS;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      opts.awaitInitialFrame(),
      new Promise<void>((resolve) => {
        timerId = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // Proceed cleanly to audio startup if initial video warm-up fails
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
  if (opts.isCancelled()) return false;
  await opts.startAudio();
  return !opts.isCancelled();
}

export interface PreviewCanvasProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  playheadFrame: number;
  playheadFrameRef?: React.MutableRefObject<number>;
  seekEvent: { frame: number; seq: number; audioSynced?: boolean } | null;
  totalFrames: number;
  isPlaying: boolean;
  runtimeConfig: RuntimeConfig | null;
  smokeMode?: boolean;
  onPlayheadChange: (frame: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onTelemetryChange: (telemetry: RenderTelemetry) => void;
  // Phase 2 direct-manipulation optional props (backward compatible)
  selectedItemId?: string | null;
  onSelectItem?: (itemId: string | null) => void;
  selectedSubTarget?: ActiveSubSelection | null;
  onSelectSubTarget?: (target: ActiveSubSelection | null) => void;
  selectedCueId?: string | null;
  onSelectCue?: (cueId: string | null) => void;
  onCommitItemPatch?: (itemId: string, patch: Record<string, unknown>) => Promise<void>;
  onCommitItemProps?: (itemId: string, propsPatch: Record<string, unknown>) => Promise<void>;
  onCommitEffectOverrides?: (
    itemId: string,
    effectId: string,
    overrides: Record<string, unknown>,
  ) => Promise<void>;
  onApplyEffect?: (assetId: string, targetItemId?: string) => Promise<void>;
  onCommitCaptionCueText?: (trackId: string, cueIndex: number, text: string) => Promise<void>;
  onCommitCaptionLayout?: (trackId: string, layoutPatch: Partial<CaptionLayout>) => Promise<void>;
  onSeekFrame?: (frame: number) => void;
  disabled?: boolean;
  previewQualityMode?: PreviewQualityTier;
  onTogglePreviewQualityMode?: (mode: PreviewQualityTier) => void;
  cropMode?: boolean;
  onToggleCropMode?: () => void;
  onSpacePanActivity?: (used: boolean) => void;
  shuttleSpeed?: number;
  onShuttleBack?: () => void;
  onShuttleForward?: () => void;
  onAddMarker?: () => void;
  onTrimToPlayhead?: (side: 'left' | 'right') => void;
  onToast?: (msg: string) => void;
  /** 临时在预览框里展示的素材库原片（点时间轴后由外层清空） */
  sourcePreviewAsset?: MediaAsset | null;
  onCloseSourcePreview?: () => void;
  muted?: boolean;
  onMutedChange?: (muted: boolean) => void;
  audioMeterDock?: AudioMeterDock;
  onAudioMeterDockChange?: (dock: AudioMeterDock) => void;
  onAudioEngineChange?: (engine: AudioPlaybackEngine | null) => void;
}

export function PreviewCanvas({
  project,
  timeline,
  playheadFrame,
  playheadFrameRef: externalPlayheadFrameRef,
  seekEvent,
  totalFrames,
  isPlaying,
  runtimeConfig,
  smokeMode = false,
  onPlayheadChange,
  onPlayingChange,
  onTelemetryChange,
  selectedItemId,
  onSelectItem,
  selectedSubTarget,
  onSelectSubTarget,
  selectedCueId,
  onSelectCue,
  onCommitItemPatch,
  onCommitItemProps,
  onCommitEffectOverrides,
  onApplyEffect,
  onCommitCaptionCueText,
  onCommitCaptionLayout,
  onSeekFrame,
  disabled = false,
  previewQualityMode,
  onTogglePreviewQualityMode,
  cropMode = false,
  onToggleCropMode,
  onSpacePanActivity,
  shuttleSpeed = 0,
  onShuttleBack,
  onShuttleForward,
  onAddMarker,
  onTrimToPlayhead,
  onToast,
  sourcePreviewAsset = null,
  onCloseSourcePreview,
  muted: mutedProp,
  onMutedChange,
  audioMeterDock,
  onAudioMeterDockChange,
  onAudioEngineChange,
}: PreviewCanvasProps) {
  const { tt } = useT();
  const paneRef = useRef<HTMLElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fallbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const compositorRef = useRef<UnifiedCompositor | null>(null);
  const texturesRef = useRef<BrowserLayerTextureProvider | null>(null);
  const videoPoolRef = useRef<RendererVideoPool | null>(null);
  const prefetchControllerRef = useRef<PreviewPrefetchController | null>(null);
  const audioRef = useRef<AudioPlaybackEngine | null>(null);
  const [audioEngine, setAudioEngine] = useState<AudioPlaybackEngine | null>(null);
  const onAudioEngineChangeRef = useRef(onAudioEngineChange);
  onAudioEngineChangeRef.current = onAudioEngineChange;

  const [internalMuted, setInternalMuted] = useState(false);
  const effectiveMuted = mutedProp ?? internalMuted;
  const setEffectiveMuted = useCallback(
    (next: boolean) => {
      if (onMutedChange) {
        onMutedChange(next);
      } else {
        setInternalMuted(next);
      }
    },
    [onMutedChange],
  );
  const [internalMeterDock, setInternalMeterDock] = useState<AudioMeterDock>('timeline');
  const effectiveMeterDock = audioMeterDock ?? internalMeterDock;
  const setEffectiveMeterDock = useCallback(
    (next: AudioMeterDock) => {
      if (onAudioMeterDockChange) {
        onAudioMeterDockChange(next);
      } else {
        setInternalMeterDock(next);
      }
    },
    [onAudioMeterDockChange],
  );
  const [compositorReady, setCompositorReady] = useState(false);
  const [telemetry, setTelemetry] = useState<RenderTelemetry | null>(null);
  const [showSafeZones, setShowSafeZones] = useState(false);
  const [meterPopoverOpen, setMeterPopoverOpen] = useState(false);
  const [morePopoverOpen, setMorePopoverOpen] = useState(false);
  const meterWrapRef = useRef<HTMLDivElement | null>(null);
  const moreWrapRef = useRef<HTMLDivElement | null>(null);
  const scrubTrackRef = useRef<HTMLDivElement | null>(null);
  const [internalQualityMode, setInternalQualityMode] = useState<PreviewQualityTier>('smooth');
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  const [inlineTarget, setInlineTarget] = useState<InlineTextTarget | null>(null);

  // 25%-400% Canvas Zoom & Space+Drag Pan
  const [canvasZoom, setCanvasZoom] = useState(1);
  const [canvasPan, setCanvasPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const panGestureRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startPanX: number;
    startPanY: number;
  } | null>(null);

  // Alpha hit-testing caches (bounded to current frame layers/assets)
  const layerSurfaceMapRef = useRef<Map<string, RgbaSurface>>(new Map());
  const assetSurfaceMapRef = useRef<Map<string, DecodedFrameSurface>>(new Map());

  // Overlapping Layer Picker Menu
  const [overlapMenu, setOverlapMenu] = useState<{
    x: number;
    y: number;
    items: Array<{ item: TimelineItem; trackName: string; isOpaqueAtPoint: boolean }>;
  } | null>(null);
  const [fxDragOver, setFxDragOver] = useState(false);

  const effectiveQualityMode: PreviewQualityTier = previewQualityMode ?? internalQualityMode;

  // Transient 60fps drag overrides — never triggers SessionEngine/disk writes on pointermove
  const liveOverridesRef = useRef<LiveOverridesMap>(new Map());
  const liveRafRef = useRef(0);
  const [liveOverrides, setLiveOverrides] = useState<LiveOverridesMap>(() => new Map());
  const liveCaptionLayoutsRef = useRef<LiveCaptionLayoutsMap>(new Map());
  const liveCaptionRafRef = useRef(0);
  const [liveCaptionLayouts, setLiveCaptionLayouts] = useState<LiveCaptionLayoutsMap>(() => new Map());

  const renderInFlightRef = useRef(false);
  const pendingRenderRef = useRef<{ project: ProjectDoc; timelineId: string; frame: number } | null>(null);
  const activeRenderTargetRef = useRef<{ project: ProjectDoc; timelineId: string; frame: number } | null>(null);
  const lastRenderedRef = useRef<{ project: ProjectDoc; timelineId: string; frame: number } | null>(null);
  const lastTelemetryEmitMsRef = useRef(0);
  const lastTelemetrySigRef = useRef('');
  const renderDoneWaitersRef = useRef<Array<() => void>>([]);
  const compositorReadyRef = useRef(false);
  compositorReadyRef.current = compositorReady;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const shuttleSpeedRef = useRef(shuttleSpeed);
  shuttleSpeedRef.current = shuttleSpeed;
  const mutedRef = useRef(effectiveMuted);
  mutedRef.current = effectiveMuted;
  const smokeModeRef = useRef(smokeMode);
  smokeModeRef.current = smokeMode;
  const lastHandledSeekSeqRef = useRef<number>(seekEvent?.seq ?? 0);
  const smokeReportedRef = useRef(false);
  const localPlayheadFrameRef = useRef(playheadFrame);
  localPlayheadFrameRef.current = playheadFrame;
  const getLatestPlayheadFrame = () =>
    externalPlayheadFrameRef ? externalPlayheadFrameRef.current : localPlayheadFrameRef.current;
  const totalFramesRef = useRef(totalFrames);
  totalFramesRef.current = totalFrames;

  const effectiveSelectedId =
    selectedItemId !== undefined ? selectedItemId : internalSelectedId;

  const handleSelectItem = useCallback(
    (itemId: string | null) => {
      setInternalSelectedId(itemId);
      onSelectItem?.(itemId);
    },
    [onSelectItem],
  );

  const handleClearSubTarget = useCallback(() => {
    onSelectSubTarget?.(null);
  }, [onSelectSubTarget]);

  const handleLiveOverrideChange = useCallback(
    (itemId: string, override: LiveItemOverride | null) => {
      if (override === null) {
        if (!liveOverridesRef.current.has(itemId)) return;
        liveOverridesRef.current.delete(itemId);
      } else {
        liveOverridesRef.current.set(itemId, override);
      }
      if (liveRafRef.current) return;
      liveRafRef.current = requestAnimationFrame(() => {
        liveRafRef.current = 0;
        setLiveOverrides(new Map(liveOverridesRef.current));
      });
    },
    [],
  );

  const handleLiveCaptionLayoutChange = useCallback(
    (trackId: string, layout: CaptionLayout | null) => {
      if (layout === null) {
        if (!liveCaptionLayoutsRef.current.has(trackId)) return;
        liveCaptionLayoutsRef.current.delete(trackId);
      } else {
        liveCaptionLayoutsRef.current.set(trackId, layout);
      }
      if (liveCaptionRafRef.current) return;
      liveCaptionRafRef.current = requestAnimationFrame(() => {
        liveCaptionRafRef.current = 0;
        setLiveCaptionLayouts(new Map(liveCaptionLayoutsRef.current));
      });
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (liveRafRef.current) {
        cancelAnimationFrame(liveRafRef.current);
        liveRafRef.current = 0;
      }
      if (liveCaptionRafRef.current) {
        cancelAnimationFrame(liveCaptionRafRef.current);
        liveCaptionRafRef.current = 0;
      }
    };
  }, []);

  // Merge transient liveOverrides into shallow-cloned ProjectDoc for 60fps rAF compositing
  const liveProject = useMemo(
    () => buildLiveProjectDoc(project, timeline.id, liveOverrides, liveCaptionLayouts),
    [liveCaptionLayouts, liveOverrides, project, timeline.id],
  );
  const liveTimeline = liveProject.timelines[timeline.id] ?? timeline;
  const liveProjectRef = useRef(liveProject);
  liveProjectRef.current = liveProject;
  const liveTimelineRef = useRef(liveTimeline);
  liveTimelineRef.current = liveTimeline;
  const liveTimelineIdRef = useRef(liveTimeline.id);
  liveTimelineIdRef.current = liveTimeline.id;

  // Close inline text editor and overlap menu when playback starts, timeline changes, or playhead moves
  useEffect(() => {
    if (isPlaying || shuttleSpeed !== 0) {
      setInlineTarget(null);
      setOverlapMenu(null);
    }
  }, [isPlaying, shuttleSpeed]);

  useEffect(() => {
    setInlineTarget((prev) => (prev ? null : prev));
    setOverlapMenu((prev) => (prev ? null : prev));
  }, [timeline.id, playheadFrame]);

  // Track Space key for Space+Drag canvas pan (ignoring editable inputs & inline text editing)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      if (inlineTarget !== null || isEditableTarget(e.target)) return;
      setSpaceHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceHeld(false);
    };
    const onBlur = () => {
      setSpaceHeld(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [inlineTarget]);

  // Ctrl+Wheel zoom over canvas stage (non-passive so browser zoom is prevented)
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setCanvasZoom((prev) => clampZoom(prev * factor));
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, []);

  // Dismiss overlap menu on outside click or Escape
  useEffect(() => {
    if (!overlapMenu) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (target?.closest('[data-overlap-layer-menu="true"]')) return;
      setOverlapMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOverlapMenu(null);
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [overlapMenu]);

  // Initialize UnifiedCompositor + LayerTextureProvider + VideoPool + AudioEngine once
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let disposed = false;

    const baseUrl = runtimeConfig?.decodeBaseUrl ?? '';
    const token = runtimeConfig?.decodeToken ?? '';

    const compositor = createUnifiedCompositor({
      fallbackCanvas: fallbackCanvasRef.current ?? undefined,
    });
    const textures = new BrowserLayerTextureProvider(timeline.fps, baseUrl, token);
    const videoPool = new RendererVideoPool('preview', baseUrl, token, effectiveQualityMode);
    const prefetchController = new PreviewPrefetchController({ videoPool });
    const audio = new AudioPlaybackEngine();
    if (baseUrl) {
      audio.updateEndpoint(baseUrl, token);
    }

    compositorRef.current = compositor;
    texturesRef.current = textures;
    videoPoolRef.current = videoPool;
    prefetchControllerRef.current = prefetchController;
    audioRef.current = audio;
    setAudioEngine(audio);
    onAudioEngineChangeRef.current?.(audio);

    void compositor.init(canvas).then((tel) => {
      if (disposed) {
        compositor.dispose();
        return;
      }
      setTelemetry(tel);
      onTelemetryChange(tel);
      setCompositorReady(true);
    });

    return () => {
      disposed = true;
      setCompositorReady(false);
      setAudioEngine(null);
      onAudioEngineChangeRef.current?.(null);
      prefetchController.dispose();
      audio.dispose();
      compositor.dispose();
      void videoPool.dispose();
      compositorRef.current = null;
      texturesRef.current = null;
      videoPoolRef.current = null;
      prefetchControllerRef.current = null;
      audioRef.current = null;
    };
  }, []);

  // Update decode endpoint & fps when runtimeConfig or timeline changes
  useEffect(() => {
    if (runtimeConfig) {
      videoPoolRef.current?.updateEndpoint(runtimeConfig.decodeBaseUrl, runtimeConfig.decodeToken);
      texturesRef.current?.updateEndpoint(runtimeConfig.decodeBaseUrl, runtimeConfig.decodeToken);
      audioRef.current?.updateEndpoint(runtimeConfig.decodeBaseUrl, runtimeConfig.decodeToken);
    }
  }, [runtimeConfig]);

  useEffect(() => {
    texturesRef.current?.setFps(liveTimeline.fps);
    const durSec = Math.max(0.1, totalFrames / Math.max(1, liveTimeline.fps));
    audioRef.current?.setProjectContext(liveProject, liveTimeline.id, durSec);
  }, [liveProject, liveTimeline.id, liveTimeline.fps, totalFrames]);

  useEffect(() => {
    audioRef.current?.setMuted(effectiveMuted);
  }, [effectiveMuted]);

  // Keep paused AudioPlaybackEngine playhead synced for debounced pre-buffering
  useEffect(() => {
    if (isPlaying || shuttleSpeed !== 0 || audioRef.current?.isShuttlePlaying() || smokeMode) return;
    audioRef.current?.seek(playheadFrame / Math.max(1, liveTimeline.fps));
  }, [isPlaying, shuttleSpeed, smokeMode, playheadFrame, liveTimeline.fps]);

  const resolveRenderWaiters = () => {
    const waiters = renderDoneWaitersRef.current;
    if (waiters.length === 0) return;
    renderDoneWaitersRef.current = [];
    for (const resolve of waiters) {
      resolve();
    }
  };

  // Render function with single-slot coalescing for smooth scrubbing & 60fps drag preview
  const pumpRender = (doc: ProjectDoc, tlId: string, frame: number) => {
    const compositor = compositorRef.current;
    const textures = texturesRef.current;
    const videoPool = videoPoolRef.current;
    const canvas = canvasRef.current;
    if (!compositor || !textures || !videoPool || !canvas) {
      resolveRenderWaiters();
      return;
    }

    if (renderInFlightRef.current) {
      pendingRenderRef.current = { project: doc, timelineId: tlId, frame };
      return;
    }

    const tl = doc.timelines[tlId];
    if (!tl) {
      resolveRenderWaiters();
      return;
    }
    if (canvas.width !== tl.width) canvas.width = tl.width;
    if (canvas.height !== tl.height) canvas.height = tl.height;
    const fbCanvas = fallbackCanvasRef.current;
    if (fbCanvas) {
      if (fbCanvas.width !== tl.width) fbCanvas.width = tl.width;
      if (fbCanvas.height !== tl.height) fbCanvas.height = tl.height;
    }

    renderInFlightRef.current = true;
    activeRenderTargetRef.current = { project: doc, timelineId: tlId, frame };
    const run = async () => {
      try {
        const plan = planFrame(doc, tlId, frame);
        const activeLayerIds = new Set(plan.layers.map((l) => l.itemId));
        for (const cachedId of layerSurfaceMapRef.current.keys()) {
          if (!activeLayerIds.has(cachedId)) {
            layerSurfaceMapRef.current.delete(cachedId);
          }
        }
        const hitTextures: LayerTextureProvider = {
          getLayerSurface: async (
            layer: PlannedLayer | PlannedCaptionOverlay | PlannedWatermark,
            width: number,
            height: number,
          ): Promise<RgbaSurface> => {
            const surf = await textures.getLayerSurface(layer, width, height);
            if ('itemId' in layer && layer.itemId) {
              layerSurfaceMapRef.current.set(layer.itemId, surf);
            }
            return surf;
          },
        };
        const hitVideoPool = wrapHitVideoPool(videoPool, assetSurfaceMapRef.current);
        const tel = await compositor.renderFrame(plan, hitTextures, hitVideoPool);
        lastRenderedRef.current = { project: doc, timelineId: tlId, frame };
        const sig = `${tel.backend}|${tel.fallbackReason ?? ''}|${tel.cpuAssistedFrame ? 1 : 0}|${(tel.cpuAssistReasons ?? []).join(',')}|${tl.width}x${tl.height}`;
        const nowMs = performance.now();
        if (sig !== lastTelemetrySigRef.current || nowMs - lastTelemetryEmitMsRef.current >= 250) {
          lastTelemetrySigRef.current = sig;
          lastTelemetryEmitMsRef.current = nowMs;
          setTelemetry(tel);
          onTelemetryChange(tel);
        }
        if (!smokeMode) {
          if (isPlayingRef.current || shuttleSpeedRef.current !== 0) {
            if (!pendingRenderRef.current) {
              const activeSpeed = shuttleSpeedRef.current !== 0 ? shuttleSpeedRef.current : 1;
              prefetchControllerRef.current?.onPlaybackFrameRendered(doc, tlId, frame, activeSpeed);
            }
          } else {
            prefetchControllerRef.current?.onPausedFrame(doc, tlId, frame);
          }
        }
      } catch {
        // UnifiedCompositor handles internal fallback cleanly
      } finally {
        renderInFlightRef.current = false;
        activeRenderTargetRef.current = null;
        const next = pendingRenderRef.current;
        if (next) {
          pendingRenderRef.current = null;
          pumpRender(next.project, next.timelineId, next.frame);
          if (!smokeMode && (isPlayingRef.current || shuttleSpeedRef.current !== 0)) {
            const activeSpeed = shuttleSpeedRef.current !== 0 ? shuttleSpeedRef.current : 1;
            prefetchControllerRef.current?.onPlaybackFrameInFlight(
              next.project,
              next.timelineId,
              next.frame,
              activeSpeed,
            );
          }
        } else {
          resolveRenderWaiters();
        }
      }
    };
    void run();
  };

  const ensureInitialFrameReady = (doc: ProjectDoc, tlId: string, frame: number): Promise<void> => {
    if (
      !compositorReadyRef.current ||
      !compositorRef.current ||
      !texturesRef.current ||
      !videoPoolRef.current ||
      !canvasRef.current
    ) {
      return Promise.resolve();
    }
    const last = lastRenderedRef.current;
    if (
      !renderInFlightRef.current &&
      !pendingRenderRef.current &&
      last &&
      last.project === doc &&
      last.timelineId === tlId &&
      last.frame === frame
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      renderDoneWaitersRef.current.push(resolve);
      const active = activeRenderTargetRef.current;
      const pending = pendingRenderRef.current;
      const alreadyTargeting =
        (active && active.project === doc && active.timelineId === tlId && active.frame === frame) ||
        (pending && pending.project === doc && pending.timelineId === tlId && pending.frame === frame);
      if (!alreadyTargeting) {
        pumpRender(doc, tlId, frame);
      }
      if (!renderInFlightRef.current && !pendingRenderRef.current) {
        resolveRenderWaiters();
      }
    });
  };

  useEffect(() => {
    prefetchControllerRef.current?.onTimelineChanged();
  }, [liveTimeline.id]);

  // Sync external timeline ruler / keyboard seeks BEFORE pumpRender so stale prefetches
  // are aborted before the new target frame is rendered and its lookahead is queued.
  useEffect(() => {
    if (!seekEvent || seekEvent.seq === lastHandledSeekSeqRef.current) return;
    lastHandledSeekSeqRef.current = seekEvent.seq;
    const curShuttleSpeed = shuttleSpeedRef.current;
    const curIsPlaying = isPlayingRef.current;
    const curTimeline = liveTimelineRef.current;
    prefetchControllerRef.current?.onSeek();
    if (curIsPlaying || curShuttleSpeed !== 0 || audioRef.current?.isShuttlePlaying()) {
      if (!seekEvent.audioSynced) {
        audioRef.current?.seek(seekEvent.frame / Math.max(1, curTimeline.fps));
      }
      return;
    }
    if (mutedRef.current || smokeModeRef.current) return;
    const f = seekEvent.frame;
    let maxGain = 0;
    const anySolo = Object.values(curTimeline.tracks).some((t) => t?.soloed === true);
    for (const item of Object.values(curTimeline.items)) {
      if (item.disabled === true || item.pictureDisabled === true) continue;
      if (item.kind !== 'audio' && !(item.kind === 'video' && !item.audioDetached)) continue;
      if (f < item.startFrame || f >= item.startFrame + item.durationInFrames) continue;
      const trk = curTimeline.tracks[item.track];
      if (trk?.hidden || trk?.muted) continue;
      if (anySolo && !trk?.soloed) continue;
      const vol = Math.max(0, Math.min(2, item.volume ?? 1));
      if (vol > maxGain) maxGain = vol;
    }
    if (maxGain > 0.01) {
      const db = Math.max(-42, Math.min(-2, -16 + 20 * Math.log10(maxGain)));
      audioRef.current?.triggerScrubBurstLevels(db, db, 160);
    }
  }, [seekEvent]);

  // Render whenever frame/liveProject/timeline updates
  useEffect(() => {
    if (!compositorReady || smokeMode) return;
    const active = activeRenderTargetRef.current;
    const pending = pendingRenderRef.current;
    const last = lastRenderedRef.current;
    if (
      (active &&
        active.project === liveProject &&
        active.timelineId === liveTimeline.id &&
        active.frame === playheadFrame) ||
      (pending &&
        pending.project === liveProject &&
        pending.timelineId === liveTimeline.id &&
        pending.frame === playheadFrame) ||
      (!renderInFlightRef.current &&
        !pendingRenderRef.current &&
        last &&
        last.project === liveProject &&
        last.timelineId === liveTimeline.id &&
        last.frame === playheadFrame)
    ) {
      return;
    }
    pumpRender(liveProject, liveTimeline.id, playheadFrame);
  }, [compositorReady, smokeMode, liveProject, liveTimeline.id, playheadFrame]);

  // Sync preview quality tier (smooth proxy vs original) and re-render current frame
  useEffect(() => {
    const pool = videoPoolRef.current;
    if (!pool) return;
    pool.setQualityMode(effectiveQualityMode);
    if (compositorReady && !smokeMode) {
      pumpRender(liveProjectRef.current, liveTimelineIdRef.current, getLatestPlayheadFrame());
    }
  }, [effectiveQualityMode, compositorReady, smokeMode]);

  // Evict decoded cache & refresh frame when a background proxy finishes generating
  useEffect(() => {
    const unsub = window.zrjdApi?.onProxyUpdated?.((ev) => {
      if (!ev?.assetId) return;
      videoPoolRef.current?.evictAsset(ev.assetId);
      if (ev.status === 'ready' && compositorReady && !smokeMode) {
        pumpRender(liveProjectRef.current, liveTimelineIdRef.current, getLatestPlayheadFrame());
      }
    });
    return () => {
      unsub?.();
    };
  }, [compositorReady, smokeMode]);

  // Coordinate playback activity so ProxyManager & ClipMediaLayers yield smoothly during playback & shuttle
  const activePlaying = isPlaying || shuttleSpeed !== 0;
  useEffect(() => {
    setPlaybackActivity({ playing: activePlaying });
    void window.zrjdApi?.setPlaybackBusy?.(activePlaying || isPlaybackBusy()).catch(() => {});
    return () => {
      setPlaybackActivity({ playing: false });
    };
  }, [activePlaying]);

  // Prime stride-aligned prefetch & GPU decode stride hint immediately on shuttle start/speed-change
  // (parallel with audio WSOLA) and settle paused prefetch cleanly when exiting shuttle playback.
  const prevShuttleSpeedRef = useRef(shuttleSpeed);
  useEffect(() => {
    const prev = prevShuttleSpeedRef.current;
    prevShuttleSpeedRef.current = shuttleSpeed;
    const activeStride =
      shuttleSpeed !== 0 && shuttleSpeed !== 1
        ? computeShuttleFrameStride(liveTimelineRef.current.fps, shuttleSpeed)
        : 1;
    videoPoolRef.current?.setPlaybackStrideHint(activeStride);
    if (shuttleSpeed !== 0 && shuttleSpeed !== 1 && compositorReadyRef.current && !smokeMode) {
      prefetchControllerRef.current?.onPlaybackFrameRendered(
        liveProjectRef.current,
        liveTimelineIdRef.current,
        getLatestPlayheadFrame(),
        shuttleSpeed,
      );
      return;
    }
    if (prev !== 0 && shuttleSpeed === 0 && !isPlaying) {
      prefetchControllerRef.current?.onPause();
      if (compositorReadyRef.current && !smokeMode) {
        prefetchControllerRef.current?.onPausedFrame(
          liveProjectRef.current,
          liveTimelineIdRef.current,
          getLatestPlayheadFrame(),
        );
      }
    }
  }, [shuttleSpeed, isPlaying, smokeMode, liveTimeline.fps]);

  // Playback RAF loop synced to AudioPlaybackEngine master clock (two-phase startup: <=250ms initial video warm-up before audio.play)
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!isPlaying) {
      if (shuttleSpeedRef.current === 0) {
        prefetchControllerRef.current?.onPause();
        audio.pause();
        if (compositorReadyRef.current && !smokeMode) {
          prefetchControllerRef.current?.onPausedFrame(
            liveProjectRef.current,
            liveTimelineIdRef.current,
            getLatestPlayheadFrame(),
          );
        }
      } else if (!audio.isShuttlePlaying()) {
        audio.pause();
      }
      return;
    }

    const fps = Math.max(1, timeline.fps);
    const initMaxFrame = Math.max(0, totalFramesRef.current - 1);
    let startFrame = getLatestPlayheadFrame();
    if (startFrame >= initMaxFrame && initMaxFrame > 0) {
      startFrame = 0;
      onPlayheadChange(0);
    }
    let rafId = 0;
    let cancelled = false;

    void runTwoPhasePlayStartup({
      awaitInitialFrame: () =>
        ensureInitialFrameReady(liveProjectRef.current, liveTimelineIdRef.current, startFrame),
      startAudio: () => {
        const curMax = Math.max(0, totalFramesRef.current - 1);
        const latestFrame = Math.max(0, Math.min(curMax, getLatestPlayheadFrame()));
        return audio.play(latestFrame / fps);
      },
      isCancelled: () => cancelled,
      timeoutMs: STARTUP_VIDEO_WARMUP_TIMEOUT_MS,
    }).then((started) => {
      if (!started || cancelled) return;
      let lastTickFrame = getLatestPlayheadFrame();
      let lastSeenSeekSeq = lastHandledSeekSeqRef.current;
      const tick = () => {
        if (cancelled) return;
        audio.tick();
        if (!audio.isPlaying()) {
          onPlayingChange(false);
          return;
        }
        if (lastHandledSeekSeqRef.current !== lastSeenSeekSeq) {
          lastSeenSeekSeq = lastHandledSeekSeqRef.current;
          lastTickFrame = -1;
        }
        const curMaxFrame = Math.max(0, totalFramesRef.current - 1);
        if (!audio.isClockAnchored()) {
          const sec = audio.getCurrentTimeSec();
          const heldFrame = Math.min(curMaxFrame, Math.round(sec * fps));
          if (heldFrame !== lastTickFrame) {
            lastTickFrame = heldFrame;
            onPlayheadChange(heldFrame);
          }
          rafId = requestAnimationFrame(tick);
          return;
        }
        const sec = audio.getCurrentTimeSec();
        const nextFrame = Math.min(curMaxFrame, Math.round(sec * fps));
        if (nextFrame !== lastTickFrame) {
          lastTickFrame = nextFrame;
          if (compositorReadyRef.current && !smokeMode) {
            pumpRender(liveProjectRef.current, liveTimelineIdRef.current, nextFrame);
          }
          onPlayheadChange(nextFrame);
        }
        if (nextFrame >= curMaxFrame) {
          audio.pause();
          onPlayingChange(false);
          return;
        }
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      prefetchControllerRef.current?.onPause();
      audio.pause();
    };
  }, [isPlaying, timeline.fps, smokeMode]);

  // ZRJD_SMOKE=1 automated graphics render + scrub check
  useEffect(() => {
    if (!smokeMode || !compositorReady || smokeReportedRef.current) return;
    smokeReportedRef.current = true;

    const runSmoke = async () => {
      const compositor = compositorRef.current;
      const textures = texturesRef.current;
      const videoPool = videoPoolRef.current;
      const canvas = canvasRef.current;
      if (!compositor || !textures || !videoPool || !canvas) return;

      try {
        canvas.width = timeline.width;
        canvas.height = timeline.height;

        const plan0 = planFrame(project, timeline.id, 0);
        const tel0 = await compositor.renderFrame(plan0, textures, videoPool);
        const px0 = compositor.readPixelsTopDown().slice();

        let sum0 = 0;
        for (let i = 0; i < px0.length; i += 64) {
          sum0 += px0[i]! + px0[i + 1]! + px0[i + 2]!;
        }

        const scrubFrame = 15;
        onPlayheadChange(scrubFrame);
        const plan15 = planFrame(project, timeline.id, scrubFrame);
        const tel15 = await compositor.renderFrame(plan15, textures, videoPool);
        const px15 = compositor.readPixelsTopDown().slice();

        let diffPixels = 0;
        for (let i = 0; i < px0.length; i += 64) {
          if (
            Math.abs(px0[i]! - px15[i]!) > 2 ||
            Math.abs(px0[i + 1]! - px15[i + 1]!) > 2 ||
            Math.abs(px0[i + 2]! - px15[i + 2]!) > 2
          ) {
            diffPixels += 1;
          }
        }

        setTelemetry(tel15);
        onTelemetryChange(tel15);
        await window.zrjdApi.reportSmokeTelemetry({
          ok: sum0 > 0 && diffPixels > 0,
          backend: tel15.backend,
          fallbackReason: tel15.fallbackReason ?? null,
          frame0Ms: Number(tel0.frameMs.toFixed(2)),
          frame15Ms: Number(tel15.frameMs.toFixed(2)),
          nonBlackLumaSum: sum0,
          scrubDiffSamples: diffPixels,
          width: timeline.width,
          height: timeline.height,
        });
      } catch (err) {
        await window.zrjdApi.reportSmokeTelemetry({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    void runSmoke();
  }, [smokeMode, compositorReady, project, timeline]);

  const maxFrame = Math.max(0, totalFrames - 1);
  const jumpTo = useCallback(
    (frame: number) => {
      const clamped = Math.max(0, Math.min(maxFrame, Math.round(frame)));
      if (onSeekFrame) {
        onSeekFrame(clamped);
      } else {
        if (isPlayingRef.current || shuttleSpeedRef.current !== 0) {
          audioRef.current?.seek(clamped / Math.max(1, timeline.fps));
        }
        onPlayheadChange(clamped);
      }
    },
    [maxFrame, onPlayheadChange, onSeekFrame, timeline.fps],
  );

  useEffect(() => {
    if (!meterPopoverOpen && !morePopoverOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (meterPopoverOpen && !meterWrapRef.current?.contains(target)) {
        setMeterPopoverOpen(false);
      }
      if (morePopoverOpen && !moreWrapRef.current?.contains(target)) {
        setMorePopoverOpen(false);
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [meterPopoverOpen, morePopoverOpen]);

  const handleCaptureSnapshot = useCallback(async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const dataUrl = canvas.toDataURL('image/png');
      const saveFn = window.zrjdApi.saveCanvasSnapshot;
      if (typeof saveFn === 'function') {
        const res = await saveFn({
          projectId: project.id,
          dataUrl,
          frame: playheadFrame,
        });
        if (res?.ok) {
          onToast?.(
            tt('已保存当前画面截图：{path}', 'Saved snapshot: {path}', {
              path: res.filePath ?? 'snapshots',
            }),
          );
          return;
        }
      }
      onToast?.(tt('当前环境不支持截图落盘', 'Snapshot saving unavailable'));
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err));
    }
  }, [onToast, playheadFrame, project.id, tt]);

  const handleToggleFullscreen = useCallback(() => {
    const el = paneRef.current;
    if (!el || typeof document === 'undefined') return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void el.requestFullscreen?.().catch(() => {});
    }
  }, []);

  const handleOpenInlineTextEdit = useCallback(
    (
      req:
        | { kind: 'text'; itemId: string }
        | { kind: 'caption'; hit: ActiveCaptionHit }
        | { kind: 'explainer'; itemId: string },
    ) => {
      if (disabled) return;
      if (req.kind === 'text' || req.kind === 'explainer') {
        const item = liveTimeline.items[req.itemId];
        if (!item) return;
        const geometry = computeItemGeometry(
          liveProject,
          liveTimeline,
          item,
          playheadFrame,
          false,
        );
        setInlineTarget({ kind: req.kind, item, geometry });
      } else {
        setInlineTarget({ kind: 'caption', hit: req.hit });
      }
    },
    [disabled, liveProject, liveTimeline, playheadFrame],
  );

  const isLayerOpaqueAtPoint = useCallback(
    (geom: ItemScreenGeometry, compPt: PreviewPoint): boolean => {
      const item = geom.item;
      if ((item.transform?.opacity ?? 1) <= 0.01) return false;
      const local = inverseMatrixPoint(geom.matrix, compPt);
      if (!local) return false;

      const W = Math.max(1, liveTimeline.width);
      const H = Math.max(1, liveTimeline.height);
      const crop = item.transform?.crop;
      if (crop) {
        const cLeft = (crop.left ?? 0) * W;
        const cTop = (crop.top ?? 0) * H;
        const cRight = (1 - (crop.right ?? 0)) * W;
        const cBottom = (1 - (crop.bottom ?? 0)) * H;
        if (local.x < cLeft || local.x > cRight || local.y < cTop || local.y > cBottom) {
          return false;
        }
      }

      if (item.mask) {
        const resolvedMask = resolveMaskAt(item, geom.localFrame, { width: W, height: H });
        if (resolvedMask) {
          const nx = local.x / W;
          const ny = local.y / H;
          let inside = true;
          if (resolvedMask.type === 'rectangle') {
            inside =
              nx >= resolvedMask.x &&
              nx <= resolvedMask.x + resolvedMask.width &&
              ny >= resolvedMask.y &&
              ny <= resolvedMask.y + resolvedMask.height;
          } else if (resolvedMask.type === 'circle' || resolvedMask.type === 'ellipse') {
            const cx = resolvedMask.x + resolvedMask.width / 2;
            const cy = resolvedMask.y + resolvedMask.height / 2;
            const rx = Math.max(1e-4, resolvedMask.width / 2);
            const ry = Math.max(1e-4, resolvedMask.height / 2);
            const dx = (nx - cx) / rx;
            const dy = (ny - cy) / ry;
            inside = dx * dx + dy * dy <= 1;
          } else if (resolvedMask.type === 'polygon' && resolvedMask.points?.length) {
            inside = pointInPolygon(nx, ny, resolvedMask.points);
          }
          if (resolvedMask.invert) inside = !inside;
          if (!inside) return false;
        }
      }

      if (item.kind === 'mosaic') return true;
      if (item.kind === 'solid') {
        const layerSurf = layerSurfaceMapRef.current.get(item.id);
        if (!layerSurf) return true;
        const sx = (local.x / W) * layerSurf.width;
        const sy = (local.y / H) * layerSurf.height;
        return sampleSurfaceMaxAlpha(layerSurf, sx, sy, 3) >= 8;
      }

      if (
        item.kind === 'text' ||
        item.kind === 'shape' ||
        item.kind === 'motion-graphic' ||
        item.kind === 'svg'
      ) {
        const layerSurf = layerSurfaceMapRef.current.get(item.id);
        if (!layerSurf) return true;
        if (item.kind === 'svg') {
          const fit = item.backgroundFill ? 'contain' : (liveTimeline.fit ?? 'contain');
          const fitRect = computeFitRect(W, H, layerSurf.width, layerSurf.height, fit);
          const u = (local.x - fitRect.x) / Math.max(1, fitRect.width);
          const v = (local.y - fitRect.y) / Math.max(1, fitRect.height);
          if (u < 0 || u > 1 || v < 0 || v > 1) return Boolean(item.backgroundFill);
          return sampleSurfaceMaxAlpha(layerSurf, u * layerSurf.width, v * layerSurf.height, 4) >= 8;
        }
        const sx = (local.x / W) * layerSurf.width;
        const sy = (local.y / H) * layerSurf.height;
        const radius = item.kind === 'text' || item.kind === 'shape' ? 6 : 3;
        return sampleSurfaceMaxAlpha(layerSurf, sx, sy, radius) >= 8;
      }

      if (item.kind === 'image' || item.kind === 'video' || item.kind === 'gif') {
        if (item.backgroundFill) return true;
        const surf =
          (item.sourceAssetId ? assetSurfaceMapRef.current.get(item.sourceAssetId) : undefined) ??
          (item.src ? assetSurfaceMapRef.current.get(item.src) : undefined);
        if (!surf) return true;
        return isSurfaceOpaqueAtLocalPoint(surf, local.x, local.y, W, H, liveTimeline.fit ?? 'contain');
      }

      return true;
    },
    [liveTimeline],
  );

  const filterAlphaHitsAtPoint = useCallback(
    (compPt: PreviewPoint, candidates: ItemScreenGeometry[]): ItemScreenGeometry[] => {
      return candidates.filter((geom) => isLayerOpaqueAtPoint(geom, compPt));
    },
    [isLayerOpaqueAtPoint],
  );

  const handleRequestOverlapMenu = useCallback(
    (clientX: number, clientY: number, compPt: PreviewPoint, hits: ItemScreenGeometry[]) => {
      if (hits.length === 0) return;
      const items = hits.map((h) => ({
        item: h.item,
        trackName: liveTimeline.tracks[h.item.track]?.name || h.item.track,
        isOpaqueAtPoint: isLayerOpaqueAtPoint(h, compPt),
      }));
      setOverlapMenu({ x: clientX, y: clientY, items });
    },
    [isLayerOpaqueAtPoint, liveTimeline.tracks],
  );

  const handleStagePointerDownCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    const target = e.target as Element | null;
    if (target?.closest('[data-canvas-zoom-controls="true"]') || target?.closest('[data-overlap-layer-menu="true"]')) {
      return;
    }
    if ((spaceHeld && e.button === 0) || e.button === 1) {
      e.preventDefault();
      e.stopPropagation();
      onSpacePanActivity?.(true);
      setIsPanning(true);
      e.currentTarget.setPointerCapture(e.pointerId);
      panGestureRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: canvasPan.x,
        startPanY: canvasPan.y,
      };
    }
  };

  const handleStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pg = panGestureRef.current;
    if (!pg || pg.pointerId !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    setCanvasPan({
      x: pg.startPanX + (e.clientX - pg.startClientX),
      y: pg.startPanY + (e.clientY - pg.startClientY),
    });
  };

  const endStagePan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pg = panGestureRef.current;
    if (!pg || pg.pointerId !== e.pointerId) return;
    panGestureRef.current = null;
    setIsPanning(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const resetZoomAndPan = useCallback(() => {
    setCanvasZoom(1);
    setCanvasPan({ x: 0, y: 0 });
  }, []);

  const selectedLiveItem = useMemo(() => {
    if (!effectiveSelectedId) return null;
    const item = liveTimeline.items[effectiveSelectedId];
    if (!item || item.pictureDisabled === true) return null;
    if (liveTimeline.tracks[item.track]?.hidden || liveTimeline.tracks[item.track]?.locked) {
      return null;
    }
    return item;
  }, [effectiveSelectedId, liveTimeline]);

  const hasActiveSubTargetForSelected = (() => {
    if (!effectiveSelectedId || !selectedSubTarget || selectedSubTarget.kind === 'transition') {
      return false;
    }
    if (selectedSubTarget.itemId !== effectiveSelectedId) return false;
    if (selectedSubTarget.kind === 'effect') {
      const fx = selectedLiveItem?.effects?.find((e) => e.id === selectedSubTarget.effectId);
      return Boolean(fx && REGION_EFFECT_ASSET_IDS.has(fx.assetId));
    }
    return true;
  })();

  const isHardwareGraphics = telemetry?.backend !== 'cpu-fallback';
  const isZoomModified = Math.abs(canvasZoom - 1) > 0.005 || Math.abs(canvasPan.x) > 1 || Math.abs(canvasPan.y) > 1;

  return (
    <section ref={paneRef} className="zrjd-preview-pane">
      <div className="zrjd-preview-stage-row">
      <div
        ref={stageRef}
        className={`zrjd-preview-stage${spaceHeld ? ' is-pan-ready' : ''}${isPanning ? ' is-panning' : ''}`}
        data-preview-stage="true"
        data-canvas-zoom={canvasZoom}
        data-canvas-pan-x={Math.round(canvasPan.x)}
        data-canvas-pan-y={Math.round(canvasPan.y)}
        onPointerDownCapture={handleStagePointerDownCapture}
        onPointerMove={handleStagePointerMove}
        onPointerUp={endStagePan}
        onPointerCancel={endStagePan}
        onPointerDown={(e) => {
          if (e.button === 0 && e.target === stageRef.current && !spaceHeld) {
            onSelectItem?.(null);
            onSelectCue?.(null);
            onSelectSubTarget?.(null);
          }
        }}
      >
        <div
          className="zrjd-canvas-frame"
          style={{
            aspectRatio: `${timeline.width} / ${timeline.height}`,
            position: 'relative',
            transform: `translate3d(${canvasPan.x}px, ${canvasPan.y}px, 0) scale(${canvasZoom})`,
            transformOrigin: 'center center',
            ...(fxDragOver ? { boxShadow: '0 0 0 2px var(--accent)' } : {}),
          }}
          onDragOver={(e) => {
            if (disabled || !onApplyEffect) return;
            if (!Array.from(e.dataTransfer.types).includes('application/x-zrjd-effect')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            if (!fxDragOver) setFxDragOver(true);
          }}
          onDragLeave={() => {
            if (fxDragOver) setFxDragOver(false);
          }}
          onDrop={(e) => {
            if (!fxDragOver && !Array.from(e.dataTransfer.types).includes('application/x-zrjd-effect')) {
              return;
            }
            setFxDragOver(false);
            const rawFx = e.dataTransfer.getData('application/x-zrjd-effect');
            if (!rawFx || disabled || !onApplyEffect) return;
            e.preventDefault();
            e.stopPropagation();
            try {
              const parsed = JSON.parse(rawFx) as { assetId?: string; name?: string };
              if (!parsed?.assetId) return;
              const visualKinds = new Set(['video', 'image', 'gif', 'svg', 'solid', 'text', 'shape', 'motion-graphic']);
              let targetId = selectedLiveItem && visualKinds.has(selectedLiveItem.kind) ? selectedLiveItem.id : undefined;
              if (!targetId) {
                for (let ti = liveTimeline.trackOrder.length - 1; ti >= 0; ti -= 1) {
                  const tid = liveTimeline.trackOrder[ti]!;
                  if (liveTimeline.tracks[tid]?.hidden || liveTimeline.tracks[tid]?.locked) continue;
                  const ids = liveTimeline.itemOrderByTrack[tid] ?? [];
                  for (const id of ids) {
                    const it = liveTimeline.items[id];
                    if (
                      it &&
                      visualKinds.has(it.kind) &&
                      playheadFrame >= it.startFrame &&
                      playheadFrame < it.startFrame + it.durationInFrames
                    ) {
                      targetId = it.id;
                      break;
                    }
                  }
                  if (targetId) break;
                }
              }
              if (!targetId) {
                onToast?.(tt('当前播放头位置没有可添加特效的画面片段', 'No visible clip under playhead'));
                return;
              }
              void onApplyEffect(parsed.assetId, targetId);
            } catch {
              // ignore
            }
          }}
        >
          <canvas
            ref={canvasRef}
            className={telemetry?.backend === 'cpu-fallback' ? undefined : 'zrjd-preview-canvas'}
            style={telemetry?.backend === 'cpu-fallback' ? { display: 'none' } : undefined}
          />
          <canvas
            ref={fallbackCanvasRef}
            className={telemetry?.backend === 'cpu-fallback' ? 'zrjd-preview-canvas' : undefined}
            style={telemetry?.backend === 'cpu-fallback' ? undefined : { display: 'none' }}
          />

          {sourcePreviewAsset && (
            <SourcePreviewOverlay
              asset={sourcePreviewAsset}
              decodeBaseUrl={runtimeConfig?.decodeBaseUrl}
              decodeToken={runtimeConfig?.decodeToken}
              onClose={onCloseSourcePreview}
            />
          )}

          {!smokeMode && (
            <>
              <SafeZoneOverlay visible={showSafeZones} />

              <PreviewTransformOverlay
                project={liveProject}
                timeline={liveTimeline}
                playheadFrame={playheadFrame}
                isPlaying={isPlaying}
                selectedItemId={effectiveSelectedId}
                hasActiveSubTarget={hasActiveSubTargetForSelected}
                onClearSubTarget={handleClearSubTarget}
                selectedCueId={selectedCueId}
                onSelectCue={onSelectCue}
                disabled={disabled}
                cropMode={cropMode}
                viewportScale={canvasZoom}
                onSelectItem={handleSelectItem}
                onLiveOverrideChange={handleLiveOverrideChange}
                onCommitItemPatch={onCommitItemPatch}
                onLiveCaptionLayoutChange={handleLiveCaptionLayoutChange}
                onCommitCaptionLayout={onCommitCaptionLayout}
                onOpenInlineTextEdit={handleOpenInlineTextEdit}
                onRequestAlphaHitTest={filterAlphaHitsAtPoint}
                onRequestOverlapMenu={handleRequestOverlapMenu}
              />

              <PreviewRegionOverlay
                project={liveProject}
                timeline={liveTimeline}
                playheadFrame={playheadFrame}
                isPlaying={isPlaying}
                cropMode={cropMode}
                selectedItemId={effectiveSelectedId}
                selectedSubTarget={selectedSubTarget}
                onSelectSubTarget={onSelectSubTarget}
                disabled={disabled}
                viewportScale={canvasZoom}
                onPausePlayback={() => onPlayingChange(false)}
                onLiveOverrideChange={handleLiveOverrideChange}
                onCommitItemPatch={onCommitItemPatch}
                onCommitEffectOverrides={onCommitEffectOverrides}
              />

              {selectedLiveItem &&
                ((selectedLiveItem.keyframes?.x?.length ?? 0) > 0 ||
                  (selectedLiveItem.keyframes?.y?.length ?? 0) > 0) && (
                  <MotionPathOverlay
                    project={liveProject}
                    timeline={liveTimeline}
                    item={selectedLiveItem}
                    playheadFrame={playheadFrame}
                    isPlaying={isPlaying}
                    disabled={disabled}
                    selectedKeyframeFrame={
                      selectedSubTarget?.kind === 'motion-keyframe' &&
                      selectedSubTarget.itemId === selectedLiveItem.id
                        ? selectedSubTarget.localFrame
                        : null
                    }
                    onSelectKeyframe={(frame) =>
                      onSelectSubTarget?.(
                        frame === null
                          ? null
                          : {
                              kind: 'motion-keyframe',
                              itemId: selectedLiveItem.id,
                              localFrame: frame,
                            },
                      )
                    }
                    onLiveOverrideChange={handleLiveOverrideChange}
                    onCommitItemPatch={onCommitItemPatch}
                    onSeekFrame={jumpTo}
                  />
                )}

              <PreviewInlineTextEditor
                target={inlineTarget}
                timeline={liveTimeline}
                onClose={() => setInlineTarget(null)}
                onLiveOverrideChange={handleLiveOverrideChange}
                onCommitItemProps={onCommitItemProps}
                onCommitCaptionCueText={onCommitCaptionCueText}
              />
            </>
          )}
        </div>


        {/* Overlapping Layer Picker Menu */}
        {overlapMenu && (
          <div
            className="zrjd-context-menu zrjd-overlap-layer-menu"
            data-overlap-layer-menu="true"
            style={{
              position: 'fixed',
              left: Math.min(window.innerWidth - 230, Math.max(8, overlapMenu.x)),
              top: Math.min(
                window.innerHeight - Math.max(120, overlapMenu.items.length * 32 + 44),
                Math.max(8, overlapMenu.y),
              ),
              zIndex: 2300,
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="zrjd-overlap-menu-head">
              <Layers size={12} />
              <span>{tt('选择重叠图层', 'Select Layer')}</span>
            </div>
            {overlapMenu.items.map((entry) => {
              const selected = entry.item.id === effectiveSelectedId;
              return (
                <button
                  key={entry.item.id}
                  type="button"
                  className={`zrjd-overlap-menu-item${selected ? ' is-selected' : ''}`}
                  data-overlap-pick-item={entry.item.id}
                  onClick={() => {
                    handleSelectItem(entry.item.id);
                    setOverlapMenu(null);
                  }}
                >
                  <span className="zrjd-overlap-track-tag">{entry.trackName}</span>
                  <span className="zrjd-overlap-item-name" title={getClipDisplayName(entry.item)}>
                    {getClipDisplayName(entry.item)}
                  </span>
                  {!entry.isOpaqueAtPoint && (
                    <span className="zrjd-overlap-alpha-tag">
                      {tt('透明区', 'Clear')}
                    </span>
                  )}
                  {selected && <Check size={13} className="zrjd-overlap-check" />}
                </button>
              );
            })}
          </div>
        )}
      </div>
      {effectiveMeterDock === 'preview' && (
        <div className="zrjd-audio-meter-dock is-preview" data-audio-meter-dock="preview">
          <AudioLevelMeter
            audioEngine={audioEngine}
            active={isPlaying}
            orientation="vertical"
            docked
            muted={effectiveMuted}
            onToggleMute={() => setEffectiveMuted(!effectiveMuted)}
            dockPosition="preview"
            onSwitchDock={() => setEffectiveMeterDock('timeline')}
            seekSeq={seekEvent?.seq ?? 0}
          />
        </div>
      )}
      </div>
        {/* Canvas Viewport Zoom (25%-400%), Pan Hint & Crop Toggle HUD */}
        {!smokeMode && (
          <div
            className="zrjd-canvas-hud-bar"
            data-canvas-zoom-controls="true"
            onPointerDown={(e) => e.stopPropagation()}
          >
            {onToggleCropMode && (
              <button
                type="button"
                className={`zrjd-canvas-hud-btn${cropMode ? ' is-active' : ''}`}
                data-crop-mode-toggle="true"
                aria-pressed={cropMode}
                onClick={onToggleCropMode}
                title={tt('裁剪模式 (Alt+C)', 'Crop Mode (Alt+C)')}
              >
                <Crop size={13} />
                <span>{tt('裁剪', 'Crop')}</span>
              </button>
            )}
            <span className="zrjd-canvas-hud-sep" aria-hidden="true" />
            <button
              type="button"
              className="zrjd-canvas-hud-icon-btn"
              data-canvas-zoom-out="true"
              onClick={() => setCanvasZoom((z) => clampZoom(z / 1.25))}
              disabled={canvasZoom <= MIN_CANVAS_ZOOM}
              title={tt(
                `缩小画布 (${isMacPlatform() ? '⌘' : 'Ctrl'}+滚轮)`,
                `Zoom Out (${isMacPlatform() ? '⌘' : 'Ctrl'}+Wheel)`,
              )}
              aria-label={tt('缩小画布', 'Zoom Out Canvas')}
            >
              <ZoomOut size={13} />
            </button>
            <PillSelect
              size="sm"
              className="zrjd-canvas-zoom-select"
              data-canvas-zoom-select="true"
              aria-label={tt('画布缩放比例', 'Canvas Zoom')}
              title={tt('画布缩放（按住空格+鼠标拖拽可平移画布）', 'Canvas zoom (Hold Space + drag to pan)')}
              value={String(canvasZoom)}
              onChange={(raw) => {
                const val = Number(raw);
                if (Number.isFinite(val)) setCanvasZoom(clampZoom(val));
              }}
              options={[
                ...(!ZOOM_PRESETS.includes(canvasZoom as (typeof ZOOM_PRESETS)[number])
                  ? [{ value: String(canvasZoom), label: `${Math.round(canvasZoom * 100)}%` }]
                  : []),
                ...ZOOM_PRESETS.map((z) => ({ value: String(z), label: `${Math.round(z * 100)}%` })),
              ]}
            />
            <button
              type="button"
              className="zrjd-canvas-hud-icon-btn"
              data-canvas-zoom-in="true"
              onClick={() => setCanvasZoom((z) => clampZoom(z * 1.25))}
              disabled={canvasZoom >= MAX_CANVAS_ZOOM}
              title={tt(
                `放大画布 (${isMacPlatform() ? '⌘' : 'Ctrl'}+滚轮)`,
                `Zoom In (${isMacPlatform() ? '⌘' : 'Ctrl'}+Wheel)`,
              )}
              aria-label={tt('放大画布', 'Zoom In Canvas')}
            >
              <ZoomIn size={13} />
            </button>
            <button
              type="button"
              className={`zrjd-canvas-hud-btn${!isZoomModified ? ' is-muted' : ''}`}
              data-canvas-zoom-fit="true"
              onClick={resetZoomAndPan}
              title={tt('恢复自适应窗口并重置平移', 'Fit canvas to window & reset pan')}
            >
              <Maximize2 size={12} />
              <span>{tt('适配', 'Fit')}</span>
            </button>
          </div>
        )}

      <div className="zrjd-transport-bar">
        {/* Top Row: Current Timecode — Scrubbable Calibrated Bar — Total Duration */}
        <div className="zrjd-transport-scrub-row">
          <span className="zrjd-tc-current">{formatTimecode(playheadFrame, timeline.fps)}</span>
          <div
            ref={scrubTrackRef}
            className="zrjd-transport-scrubber"
            role="slider"
            aria-label={tt('播放进度条', 'Playback Scrubber')}
            aria-valuemin={0}
            aria-valuemax={maxFrame}
            aria-valuenow={playheadFrame}
            onPointerDown={(e) => {
              if (e.button !== 0 || !scrubTrackRef.current) return;
              e.preventDefault();
              if (isPlayingRef.current || shuttleSpeedRef.current !== 0) {
                isPlayingRef.current = false;
                shuttleSpeedRef.current = 0;
                audioRef.current?.pause();
                onPlayingChange(false);
              }
              const el = scrubTrackRef.current;
              el.setPointerCapture(e.pointerId);
              setPlaybackActivity({ scrubbing: true });
              let rafId: number | null = null;
              let lastFrame = -1;
              const seekFromClient = (cx: number) => {
                const rect = el.getBoundingClientRect();
                const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (cx - rect.left) / rect.width)) : 0;
                const nextFrame = Math.round(ratio * maxFrame);
                if (nextFrame === lastFrame) return;
                lastFrame = nextFrame;
                jumpTo(nextFrame);
              };
              seekFromClient(e.clientX);
              const onMove = (ev: PointerEvent) => {
                const cx = ev.clientX;
                if (rafId !== null) cancelAnimationFrame(rafId);
                rafId = requestAnimationFrame(() => {
                  rafId = null;
                  seekFromClient(cx);
                });
              };
              const onUp = (ev: PointerEvent) => {
                if (rafId !== null) {
                  cancelAnimationFrame(rafId);
                  rafId = null;
                }
                if (el.hasPointerCapture(ev.pointerId)) el.releasePointerCapture(ev.pointerId);
                window.removeEventListener('pointermove', onMove);
                window.removeEventListener('pointerup', onUp);
                window.removeEventListener('pointercancel', onUp);
                setPlaybackActivity({ scrubbing: false });
              };
              window.addEventListener('pointermove', onMove);
              window.addEventListener('pointerup', onUp);
              window.addEventListener('pointercancel', onUp);
            }}
          >
            <div className="zrjd-transport-scrub-ticks" aria-hidden="true" />
            <div className="zrjd-transport-scrub-track">
              <div
                className="zrjd-transport-scrub-fill"
                style={{ width: `${maxFrame > 0 ? (playheadFrame / maxFrame) * 100 : 0}%` }}
              />
              <div
                className="zrjd-transport-scrub-thumb"
                style={{ left: `${maxFrame > 0 ? (playheadFrame / maxFrame) * 100 : 0}%` }}
              />
            </div>
          </div>
          <span className="zrjd-tc-total">{formatTimecode(totalFrames, timeline.fps)}</span>
        </div>

        {/* Bottom Row: Left Edit Triggers | Center Playback | Right View/Quality */}
        <div className="zrjd-transport-actions-row">
          <div className="zrjd-transport-left">
            <button
              type="button"
              className="zrjd-icon-btn"
              disabled={disabled}
              onClick={() => onAddMarker?.()}
              title={tt('在当前帧添加标记 (M)', 'Add Marker at Playhead (M)')}
              aria-label={tt('添加标记', 'Add Marker')}
            >
              <Bookmark size={14} />
            </button>
            <button
              type="button"
              className="zrjd-icon-btn"
              disabled={disabled}
              onClick={() => onTrimToPlayhead?.('left')}
              title={tt('删掉播放头左侧 (Q)', 'Trim Left to Playhead (Q)')}
              aria-label={tt('删掉左侧', 'Trim Left')}
            >
              <ArrowLeftFromLine size={14} />
            </button>
            <button
              type="button"
              className="zrjd-icon-btn"
              disabled={disabled}
              onClick={() => onTrimToPlayhead?.('right')}
              title={tt('删掉播放头右侧 (W)', 'Trim Right to Playhead (W)')}
              aria-label={tt('删掉右侧', 'Trim Right')}
            >
              <ArrowRightFromLine size={14} />
            </button>
          </div>

          <div className="zrjd-transport-controls">
            <button
              type="button"
              className="zrjd-icon-btn"
              onClick={() => onShuttleBack?.()}
              title={tt('倍速快退 (J)', 'Shuttle Rewind (J)')}
              aria-label={tt('快退', 'Rewind')}
            >
              <Rewind size={15} />
            </button>
            <button
              type="button"
              className="zrjd-icon-btn"
              onClick={() => {
                onPlayingChange(false);
                jumpTo(playheadFrame - 1);
              }}
              title={tt('上一帧 (←)', 'Previous Frame (←)')}
              aria-label={tt('上一帧', 'Previous Frame')}
            >
              <ChevronFirst size={15} />
            </button>
            <button
              type="button"
              className="zrjd-play-btn"
              onClick={() => {
                if (isPlaying || shuttleSpeed !== 0) {
                  onPlayingChange(false);
                } else {
                  if (playheadFrame >= maxFrame && maxFrame > 0) {
                    jumpTo(0);
                  }
                  onPlayingChange(true);
                }
              }}
              title={
                isPlaying || shuttleSpeed !== 0
                  ? tt('暂停 (Space)', 'Pause (Space)')
                  : tt('播放 (Space)', 'Play (Space)')
              }
              aria-label={
                isPlaying || shuttleSpeed !== 0 ? tt('暂停', 'Pause') : tt('播放', 'Play')
              }
            >
              {isPlaying || shuttleSpeed !== 0 ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <button
              type="button"
              className="zrjd-icon-btn"
              onClick={() => {
                onPlayingChange(false);
                jumpTo(playheadFrame + 1);
              }}
              title={tt('下一帧 (→)', 'Next Frame (→)')}
              aria-label={tt('下一帧', 'Next Frame')}
            >
              <ChevronLast size={15} />
            </button>
            <button
              type="button"
              className="zrjd-icon-btn"
              onClick={() => onShuttleForward?.()}
              title={tt('倍速快进 (L)', 'Shuttle Forward (L)')}
              aria-label={tt('快进', 'Fast Forward')}
            >
              <FastForward size={15} />
            </button>
            {shuttleSpeed !== 0 && shuttleSpeed !== 1 && (
              <span className="zrjd-frame-idx">{shuttleSpeed}×</span>
            )}
          </div>

          <div className="zrjd-transport-right">
            <button
              type="button"
              className="zrjd-icon-btn"
              onClick={() => void handleCaptureSnapshot()}
              title={tt('截取当前画面（存为工程截图）', 'Capture Current Frame PNG')}
              aria-label={tt('截取当前画面', 'Capture Frame')}
            >
              <Camera size={14} />
            </button>

            <SegmentedTabsContainer
              activeKey={effectiveQualityMode}
              className="zrjd-btn-group zrjd-preview-quality-toggle"
              role="group"
              aria-label={tt('预览画质模式', 'Preview Quality')}
              title={tt(
                '只影响剪辑预览流畅度，导出成片永远使用原片画质',
                'Affects editing preview only — exports always use original quality',
              )}
            >
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                aria-pressed={effectiveQualityMode === 'smooth'}
                onClick={() => {
                  setInternalQualityMode('smooth');
                  onTogglePreviewQualityMode?.('smooth');
                }}
              >
                {tt('流畅', 'Smooth')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                aria-pressed={effectiveQualityMode === 'original'}
                onClick={() => {
                  setInternalQualityMode('original');
                  onTogglePreviewQualityMode?.('original');
                }}
              >
                {tt('原片', 'Original')}
              </button>
            </SegmentedTabsContainer>

            <button
              type="button"
              className="zrjd-icon-btn"
              aria-pressed={effectiveMuted}
              onClick={() => setEffectiveMuted(!effectiveMuted)}
              title={effectiveMuted ? tt('取消静音', 'Unmute') : tt('静音预览', 'Mute')}
              aria-label={effectiveMuted ? tt('取消静音', 'Unmute') : tt('静音预览', 'Mute')}
              style={effectiveMuted ? { color: 'var(--danger)' } : undefined}
            >
              {effectiveMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
            </button>

            <div ref={meterWrapRef} style={{ position: 'relative', display: 'inline-flex' }}>
              <button
                type="button"
                className="zrjd-icon-btn"
                data-audio-meter-menu-btn="true"
                aria-pressed={effectiveMeterDock !== 'hidden'}
                onClick={() => setMeterPopoverOpen((v) => !v)}
                title={tt('声音电平位置', 'Audio Level Meter Position')}
                aria-label={tt('音量表', 'Audio Meter')}
                style={
                  meterPopoverOpen || effectiveMeterDock !== 'hidden'
                    ? {
                        color: 'var(--accent)',
                        background: meterPopoverOpen ? 'var(--accent-soft)' : undefined,
                      }
                    : undefined
                }
              >
                <AudioLines size={14} />
              </button>
              {meterPopoverOpen && (
                <div
                  className="zrjd-popover"
                  style={{
                    position: 'absolute',
                    right: 0,
                    bottom: 'calc(100% + 6px)',
                    minWidth: 168,
                    padding: 6,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                    zIndex: 60,
                  }}
                >
                  {(
                    [
                      { value: 'timeline', label: tt('固定在时间轴右侧', 'Dock to Timeline Right') },
                      { value: 'preview', label: tt('固定在画面右侧', 'Dock to Preview Right') },
                      { value: 'hidden', label: tt('隐藏音量电平', 'Hide Audio Meter') },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className="zrjd-tl-menu-item"
                      data-audio-meter-option={opt.value}
                      onClick={() => {
                        setEffectiveMeterDock(opt.value);
                        setMeterPopoverOpen(false);
                      }}
                    >
                      <span>{opt.label}</span>
                      {effectiveMeterDock === opt.value && (
                        <Check size={13} style={{ marginLeft: 'auto', color: 'var(--accent)' }} />
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              className="zrjd-icon-btn"
              onClick={handleToggleFullscreen}
              title={tt('全屏预览画面', 'Fullscreen Preview')}
              aria-label={tt('全屏预览', 'Fullscreen')}
            >
              <Maximize size={14} />
            </button>

            <div ref={moreWrapRef} style={{ position: 'relative', display: 'inline-flex' }}>
              <button
                type="button"
                className="zrjd-icon-btn"
                aria-pressed={morePopoverOpen}
                onClick={() => setMorePopoverOpen((v) => !v)}
                title={tt('更多预览选项（安全区 / 帧号 / 状态）', 'More Preview Options')}
                aria-label={tt('更多预览选项', 'More Options')}
              >
                <MoreHorizontal size={14} />
              </button>
              {morePopoverOpen && (
                <div
                  className="zrjd-popover"
                  style={{
                    position: 'absolute',
                    right: 0,
                    bottom: 'calc(100% + 6px)',
                    minWidth: 200,
                    padding: 8,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    zIndex: 60,
                    fontSize: 11.5,
                  }}
                >
                  <button
                    type="button"
                    className="zrjd-tl-menu-item"
                    data-safe-zone-toggle="true"
                    onClick={() => setShowSafeZones((v) => !v)}
                  >
                    <span>{tt('安全区参考线', 'Safe Zones')}</span>
                    {showSafeZones && <Check size={13} style={{ marginLeft: 'auto', color: 'var(--accent)' }} />}
                  </button>
                  <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 6px', color: 'var(--text-secondary)' }}>
                    <span>{tt('当前帧', 'Frame')}</span>
                    <span className="zrjd-tc-current">{playheadFrame}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 6px', color: 'var(--text-secondary)' }}>
                    <span>{tt('画幅尺寸', 'Resolution')}</span>
                    <span>{timeline.width}×{timeline.height}</span>
                  </div>
                  {telemetry && (
                    <div style={{ padding: '2px 6px' }}>
                      <span className={`zrjd-status-pill ${isHardwareGraphics ? 'gpu' : 'cpu'}`}>
                        {isHardwareGraphics
                          ? tt('显卡加速就绪', 'Graphics Ready')
                          : tt('处理器兼容模式', 'Compatibility Mode')}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
