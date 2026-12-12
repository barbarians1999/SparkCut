import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Check,
  ChevronFirst,
  ChevronLast,
  ChevronLeft,
  ChevronRight,
  Crop,
  Layers,
  Maximize2,
  Pause,
  Play,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  LayerTextureProvider,
  PlannedCaptionOverlay,
  PlannedLayer,
  PlannedWatermark,
  RenderTelemetry,
  RgbaSurface,
  VideoDecodePool,
} from '../../core/contracts';
import { resolveMaskAt } from '../../core/keyframes';
import type { ProjectDoc, TimelineDoc, TimelineItem } from '../../core/types';
import { planFrame } from '../../renderer/planFrame';
import { computeFitRect } from '../../renderer/transform25d';
import { createUnifiedCompositor, type UnifiedCompositor } from '../../renderer/UnifiedCompositor';
import { AudioPlaybackEngine } from '../audio/AudioPlaybackEngine';
import { useT } from '../i18n/locale';
import { BrowserLayerTextureProvider } from '../renderer/BrowserLayerTextureProvider';
import { isPlaybackBusy, setPlaybackActivity } from '../renderer/playbackActivity';
import { RendererVideoPool, type PreviewQualityTier } from '../renderer/RendererVideoPool';
import { isEditableTarget } from '../shortcuts';
import type { RuntimeConfig } from '../types';
import { formatTimecode } from '../utils/format';
import { AudioLevelMeter } from './preview/AudioLevelMeter';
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
  type LiveItemOverride,
  type LiveOverridesMap,
  type PreviewPoint,
} from './preview/liveTransformPreview';

const ZOOM_PRESETS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const;
const MIN_CANVAS_ZOOM = 0.25;
const MAX_CANVAS_ZOOM = 4.0;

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

export interface PreviewCanvasProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  playheadFrame: number;
  seekEvent: { frame: number; seq: number } | null;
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
  onCommitItemPatch?: (itemId: string, patch: Record<string, unknown>) => Promise<void>;
  onCommitItemProps?: (itemId: string, propsPatch: Record<string, unknown>) => Promise<void>;
  onCommitEffectOverrides?: (
    itemId: string,
    effectId: string,
    overrides: Record<string, unknown>,
  ) => Promise<void>;
  onCommitCaptionCueText?: (trackId: string, cueIndex: number, text: string) => Promise<void>;
  onSeekFrame?: (frame: number) => void;
  disabled?: boolean;
  previewQualityMode?: PreviewQualityTier;
  onTogglePreviewQualityMode?: (mode: PreviewQualityTier) => void;
  cropMode?: boolean;
  onToggleCropMode?: () => void;
  onSpacePanActivity?: (used: boolean) => void;
}

export function PreviewCanvas({
  project,
  timeline,
  playheadFrame,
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
  onCommitItemPatch,
  onCommitItemProps,
  onCommitEffectOverrides,
  onCommitCaptionCueText,
  onSeekFrame,
  disabled = false,
  previewQualityMode,
  onTogglePreviewQualityMode,
  cropMode = false,
  onToggleCropMode,
  onSpacePanActivity,
}: PreviewCanvasProps) {
  const { tt } = useT();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const compositorRef = useRef<UnifiedCompositor | null>(null);
  const texturesRef = useRef<BrowserLayerTextureProvider | null>(null);
  const videoPoolRef = useRef<RendererVideoPool | null>(null);
  const audioRef = useRef<AudioPlaybackEngine | null>(null);
  const [audioEngine, setAudioEngine] = useState<AudioPlaybackEngine | null>(null);

  const [muted, setMuted] = useState(false);
  const [compositorReady, setCompositorReady] = useState(false);
  const [telemetry, setTelemetry] = useState<RenderTelemetry | null>(null);
  const [showSafeZones, setShowSafeZones] = useState(false);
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
  const assetSurfaceMapRef = useRef<Map<string, RgbaSurface>>(new Map());

  // Overlapping Layer Picker Menu
  const [overlapMenu, setOverlapMenu] = useState<{
    x: number;
    y: number;
    items: Array<{ item: TimelineItem; trackName: string; isOpaqueAtPoint: boolean }>;
  } | null>(null);

  const effectiveQualityMode: PreviewQualityTier = previewQualityMode ?? internalQualityMode;

  // Transient 60fps drag overrides — never triggers SessionEngine/disk writes on pointermove
  const liveOverridesRef = useRef<LiveOverridesMap>(new Map());
  const liveRafRef = useRef(0);
  const [liveOverrides, setLiveOverrides] = useState<LiveOverridesMap>(() => new Map());

  const renderInFlightRef = useRef(false);
  const pendingRenderRef = useRef<{ project: ProjectDoc; timelineId: string; frame: number } | null>(null);
  const smokeReportedRef = useRef(false);
  const playheadFrameRef = useRef(playheadFrame);
  playheadFrameRef.current = playheadFrame;

  const effectiveSelectedId =
    selectedItemId !== undefined ? selectedItemId : internalSelectedId;

  const handleSelectItem = useCallback(
    (itemId: string | null) => {
      setInternalSelectedId(itemId);
      onSelectItem?.(itemId);
    },
    [onSelectItem],
  );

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

  useEffect(() => {
    return () => {
      if (liveRafRef.current) {
        cancelAnimationFrame(liveRafRef.current);
        liveRafRef.current = 0;
      }
    };
  }, []);

  // Merge transient liveOverrides into shallow-cloned ProjectDoc for 60fps rAF compositing
  const liveProject = useMemo(
    () => buildLiveProjectDoc(project, timeline.id, liveOverrides),
    [liveOverrides, project, timeline.id],
  );
  const liveTimeline = liveProject.timelines[timeline.id] ?? timeline;
  const liveProjectRef = useRef(liveProject);
  liveProjectRef.current = liveProject;
  const liveTimelineIdRef = useRef(liveTimeline.id);
  liveTimelineIdRef.current = liveTimeline.id;

  // Close inline text editor and overlap menu when playback starts, timeline changes, or playhead moves
  useEffect(() => {
    if (isPlaying) {
      setInlineTarget(null);
      setOverlapMenu(null);
    }
  }, [isPlaying]);

  useEffect(() => {
    setInlineTarget(null);
    setOverlapMenu(null);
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

    const compositor = createUnifiedCompositor();
    const textures = new BrowserLayerTextureProvider(timeline.fps, baseUrl, token);
    const videoPool = new RendererVideoPool('preview', baseUrl, token, effectiveQualityMode);
    const audio = new AudioPlaybackEngine();

    compositorRef.current = compositor;
    texturesRef.current = textures;
    videoPoolRef.current = videoPool;
    audioRef.current = audio;
    setAudioEngine(audio);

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
      audio.dispose();
      compositor.dispose();
      void videoPool.dispose();
      compositorRef.current = null;
      texturesRef.current = null;
      videoPoolRef.current = null;
      audioRef.current = null;
    };
  }, []);

  // Update decode endpoint & fps when runtimeConfig or timeline changes
  useEffect(() => {
    if (runtimeConfig) {
      videoPoolRef.current?.updateEndpoint(runtimeConfig.decodeBaseUrl, runtimeConfig.decodeToken);
      texturesRef.current?.updateEndpoint(runtimeConfig.decodeBaseUrl, runtimeConfig.decodeToken);
    }
  }, [runtimeConfig]);

  useEffect(() => {
    texturesRef.current?.setFps(timeline.fps);
    const durSec = Math.max(0.1, totalFrames / Math.max(1, timeline.fps));
    audioRef.current?.setTimeline(project.id, timeline.id, durSec);
  }, [project.id, timeline.id, timeline.fps, totalFrames]);

  useEffect(() => {
    audioRef.current?.setMuted(muted);
  }, [muted]);

  // Render function with single-slot coalescing for smooth scrubbing & 60fps drag preview
  const pumpRender = (doc: ProjectDoc, tlId: string, frame: number) => {
    const compositor = compositorRef.current;
    const textures = texturesRef.current;
    const videoPool = videoPoolRef.current;
    const canvas = canvasRef.current;
    if (!compositor || !textures || !videoPool || !canvas) return;

    if (renderInFlightRef.current) {
      pendingRenderRef.current = { project: doc, timelineId: tlId, frame };
      return;
    }

    const tl = doc.timelines[tlId];
    if (!tl) return;
    if (canvas.width !== tl.width) canvas.width = tl.width;
    if (canvas.height !== tl.height) canvas.height = tl.height;

    renderInFlightRef.current = true;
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
        const hitVideoPool: VideoDecodePool = {
          mode: videoPool.mode,
          getFrame: async (assetId: string, srcPath: string, frameIndex: number, fps: number) => {
            const surf = await videoPool.getFrame(assetId, srcPath, frameIndex, fps);
            if (assetSurfaceMapRef.current.size > 24) {
              const firstKey = assetSurfaceMapRef.current.keys().next().value;
              if (firstKey !== undefined) assetSurfaceMapRef.current.delete(firstKey);
            }
            if (assetId) assetSurfaceMapRef.current.set(assetId, surf);
            if (srcPath) assetSurfaceMapRef.current.set(srcPath, surf);
            return surf;
          },
          evictAsset: (assetId: string) => videoPool.evictAsset(assetId),
          dispose: () => videoPool.dispose(),
        };
        const tel = await compositor.renderFrame(plan, hitTextures, hitVideoPool);
        setTelemetry(tel);
        onTelemetryChange(tel);
      } catch {
        // UnifiedCompositor handles internal fallback cleanly
      } finally {
        renderInFlightRef.current = false;
        const next = pendingRenderRef.current;
        if (next) {
          pendingRenderRef.current = null;
          pumpRender(next.project, next.timelineId, next.frame);
        }
      }
    };
    void run();
  };

  // Render whenever frame/liveProject/timeline updates
  useEffect(() => {
    if (!compositorReady || smokeMode) return;
    pumpRender(liveProject, liveTimeline.id, playheadFrame);
  }, [compositorReady, smokeMode, liveProject, liveTimeline.id, playheadFrame]);

  // Sync preview quality tier (smooth proxy vs original) and re-render current frame
  useEffect(() => {
    const pool = videoPoolRef.current;
    if (!pool) return;
    pool.setQualityMode(effectiveQualityMode);
    if (compositorReady && !smokeMode) {
      pumpRender(liveProjectRef.current, liveTimelineIdRef.current, playheadFrameRef.current);
    }
  }, [effectiveQualityMode, compositorReady, smokeMode]);

  // Evict decoded cache & refresh frame when a background proxy finishes generating
  useEffect(() => {
    const unsub = window.zrjdApi?.onProxyUpdated?.((ev) => {
      if (!ev?.assetId) return;
      videoPoolRef.current?.evictAsset(ev.assetId);
      if (ev.status === 'ready' && compositorReady && !smokeMode) {
        pumpRender(liveProjectRef.current, liveTimelineIdRef.current, playheadFrameRef.current);
      }
    });
    return () => {
      unsub?.();
    };
  }, [compositorReady, smokeMode]);

  // Coordinate playback activity so ProxyManager & ClipMediaLayers yield smoothly during playback
  useEffect(() => {
    setPlaybackActivity({ playing: isPlaying });
    void window.zrjdApi?.setPlaybackBusy?.(isPlaying || isPlaybackBusy()).catch(() => {});
    return () => {
      setPlaybackActivity({ playing: false });
    };
  }, [isPlaying]);

  // Sync external timeline ruler / keyboard seeks to AudioPlaybackEngine
  useEffect(() => {
    if (!seekEvent) return;
    if (isPlaying) {
      audioRef.current?.seek(seekEvent.frame / Math.max(1, timeline.fps));
      return;
    }
    if (muted || smokeMode) return;
    const f = seekEvent.frame;
    let maxGain = 0;
    const anySolo = Object.values(liveTimeline.tracks).some((t) => t?.soloed === true);
    for (const item of Object.values(liveTimeline.items)) {
      if (item.disabled === true || item.pictureDisabled === true) continue;
      if (item.kind !== 'audio' && !(item.kind === 'video' && !item.audioDetached)) continue;
      if (f < item.startFrame || f >= item.startFrame + item.durationInFrames) continue;
      const trk = liveTimeline.tracks[item.track];
      if (trk?.hidden || trk?.muted) continue;
      if (anySolo && !trk?.soloed) continue;
      const vol = Math.max(0, Math.min(2, item.volume ?? 1));
      if (vol > maxGain) maxGain = vol;
    }
    if (maxGain > 0.01) {
      const db = Math.max(-42, Math.min(-2, -16 + 20 * Math.log10(maxGain)));
      audioRef.current?.triggerScrubBurstLevels(db, db, 160);
    }
  }, [seekEvent?.seq, isPlaying, muted, smokeMode, timeline.fps, liveTimeline]);

  // Playback RAF loop synced to AudioPlaybackEngine master clock
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!isPlaying) {
      audio.pause();
      return;
    }

    const fps = Math.max(1, timeline.fps);
    const maxFrame = Math.max(0, totalFrames - 1);
    const startSec = playheadFrameRef.current / fps;
    let rafId = 0;
    let cancelled = false;

    void audio.play(startSec).then(() => {
      if (cancelled) return;
      const tick = () => {
        if (cancelled) return;
        audio.tick();
        if (!audio.isPlaying()) {
          onPlayingChange(false);
          return;
        }
        const sec = audio.getCurrentTimeSec();
        const nextFrame = Math.min(maxFrame, Math.round(sec * fps));
        onPlayheadChange(nextFrame);
        if (nextFrame >= maxFrame) {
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
      audio.pause();
    };
  }, [isPlaying, timeline.fps, totalFrames]);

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
      if (isPlaying) {
        audioRef.current?.seek(clamped / Math.max(1, timeline.fps));
      }
      if (onSeekFrame) {
        onSeekFrame(clamped);
      } else {
        onPlayheadChange(clamped);
      }
    },
    [isPlaying, maxFrame, onPlayheadChange, onSeekFrame, timeline.fps],
  );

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
        const fit = liveTimeline.fit ?? 'contain';
        const fitRect = computeFitRect(W, H, surf.width, surf.height, fit);
        const u = (local.x - fitRect.x) / Math.max(1, fitRect.width);
        const v = (local.y - fitRect.y) / Math.max(1, fitRect.height);
        if (u < 0 || u > 1 || v < 0 || v > 1) return false;
        return sampleSurfaceMaxAlpha(surf, u * surf.width, v * surf.height, 2) >= 8;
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

  const isHardwareGraphics = telemetry?.backend !== 'cpu-fallback';
  const isZoomModified = Math.abs(canvasZoom - 1) > 0.005 || Math.abs(canvasPan.x) > 1 || Math.abs(canvasPan.y) > 1;

  return (
    <section className="zrjd-preview-pane">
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
      >
        <div
          className="zrjd-canvas-frame"
          style={{
            aspectRatio: `${timeline.width} / ${timeline.height}`,
            position: 'relative',
            transform: `translate3d(${canvasPan.x}px, ${canvasPan.y}px, 0) scale(${canvasZoom})`,
            transformOrigin: 'center center',
          }}
        >
          <canvas ref={canvasRef} className="zrjd-preview-canvas" />

          {!smokeMode && (
            <>
              <SafeZoneOverlay visible={showSafeZones} />

              <PreviewTransformOverlay
                project={liveProject}
                timeline={liveTimeline}
                playheadFrame={playheadFrame}
                isPlaying={isPlaying}
                selectedItemId={effectiveSelectedId}
                disabled={disabled}
                cropMode={cropMode}
                viewportScale={canvasZoom}
                onSelectItem={handleSelectItem}
                onPausePlayback={() => onPlayingChange(false)}
                onLiveOverrideChange={handleLiveOverrideChange}
                onCommitItemPatch={onCommitItemPatch}
                onOpenInlineTextEdit={handleOpenInlineTextEdit}
                onRequestAlphaHitTest={filterAlphaHitsAtPoint}
                onRequestOverlapMenu={handleRequestOverlapMenu}
              />

              <PreviewRegionOverlay
                project={liveProject}
                timeline={liveTimeline}
                playheadFrame={playheadFrame}
                isPlaying={isPlaying}
                selectedItemId={effectiveSelectedId}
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
              title={tt('缩小画布 (Ctrl+滚轮)', 'Zoom Out (Ctrl+Wheel)')}
              aria-label={tt('缩小画布', 'Zoom Out Canvas')}
            >
              <ZoomOut size={13} />
            </button>
            <select
              className="zrjd-canvas-zoom-select"
              data-canvas-zoom-select="true"
              aria-label={tt('画布缩放比例', 'Canvas Zoom')}
              title={tt('画布缩放（按住空格+鼠标拖拽可平移画布）', 'Canvas zoom (Hold Space + drag to pan)')}
              value={String(canvasZoom)}
              onChange={(e) => {
                const val = Number(e.target.value);
                if (Number.isFinite(val)) setCanvasZoom(clampZoom(val));
              }}
            >
              {!ZOOM_PRESETS.includes(canvasZoom as (typeof ZOOM_PRESETS)[number]) && (
                <option value={String(canvasZoom)}>{Math.round(canvasZoom * 100)}%</option>
              )}
              {ZOOM_PRESETS.map((z) => (
                <option key={z} value={String(z)}>
                  {Math.round(z * 100)}%
                </option>
              ))}
            </select>
            <button
              type="button"
              className="zrjd-canvas-hud-icon-btn"
              data-canvas-zoom-in="true"
              onClick={() => setCanvasZoom((z) => clampZoom(z * 1.25))}
              disabled={canvasZoom >= MAX_CANVAS_ZOOM}
              title={tt('放大画布 (Ctrl+滚轮)', 'Zoom In (Ctrl+Wheel)')}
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
                  <span className="zrjd-overlap-item-name" title={entry.item.name}>
                    {entry.item.name}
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

      <div className="zrjd-transport-bar">
        <div className="zrjd-timecode-readout">
          <span className="zrjd-tc-current">{formatTimecode(playheadFrame, timeline.fps)}</span>
          <span className="zrjd-tc-sep">/</span>
          <span className="zrjd-tc-total">{formatTimecode(totalFrames, timeline.fps)}</span>
          <span className="zrjd-frame-idx">
            {tt('第 {frame} 帧', 'F{frame}', { frame: playheadFrame })}
          </span>
        </div>

        <div className="zrjd-transport-controls">
          <button
            className="zrjd-icon-btn"
            onClick={() => jumpTo(0)}
            title={tt('跳到开头 (Home)', 'Jump to Start (Home)')}
          >
            <ChevronFirst size={16} />
          </button>
          <button
            className="zrjd-icon-btn"
            onClick={() => jumpTo(playheadFrame - 1)}
            title={tt('上一帧 (←)', 'Previous Frame (←)')}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            className="zrjd-play-btn"
            onClick={() => onPlayingChange(!isPlaying)}
            title={isPlaying ? tt('暂停 (Space)', 'Pause (Space)') : tt('播放 (Space)', 'Play (Space)')}
          >
            {isPlaying ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <button
            className="zrjd-icon-btn"
            onClick={() => jumpTo(playheadFrame + 1)}
            title={tt('下一帧 (→)', 'Next Frame (→)')}
          >
            <ChevronRight size={16} />
          </button>
          <button
            className="zrjd-icon-btn"
            onClick={() => jumpTo(maxFrame)}
            title={tt('跳到末尾 (End)', 'Jump to End (End)')}
          >
            <ChevronLast size={16} />
          </button>
        </div>

        <div className="zrjd-transport-right">
          <div
            className="zrjd-btn-group"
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
              style={{
                padding: '0 8px',
                fontSize: 11,
                borderRadius: 999,
                background:
                  effectiveQualityMode === 'smooth' ? 'var(--accent-soft)' : 'transparent',
                color:
                  effectiveQualityMode === 'smooth' ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              {tt('流畅模式', 'Smooth')}
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              aria-pressed={effectiveQualityMode === 'original'}
              onClick={() => {
                setInternalQualityMode('original');
                onTogglePreviewQualityMode?.('original');
              }}
              style={{
                padding: '0 8px',
                fontSize: 11,
                borderRadius: 999,
                background:
                  effectiveQualityMode === 'original' ? 'var(--accent-soft)' : 'transparent',
                color:
                  effectiveQualityMode === 'original' ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              {tt('原片画质', 'Original')}
            </button>
          </div>
          {telemetry && (
            <span
              className={`zrjd-status-pill ${isHardwareGraphics ? 'gpu' : 'cpu'}`}
              title={
                isHardwareGraphics
                  ? tt(
                      '显卡实时合成预览已开启，画面流畅度高',
                      'Graphics hardware acceleration is active for smooth preview',
                    )
                  : tt(
                      '当前以处理器兼容模式合成预览，稳定性优先',
                      'Running in processor compatibility mode for stability',
                    )
              }
            >
              {isHardwareGraphics
                ? tt('显卡加速就绪', 'Graphics Ready')
                : tt('处理器兼容模式', 'Compatibility Mode')}
            </span>
          )}
          <button
            type="button"
            className="zrjd-icon-btn"
            data-safe-zone-toggle="true"
            aria-pressed={showSafeZones}
            onClick={() => setShowSafeZones((v) => !v)}
            title={tt('安全区参考线', 'Safe Zones')}
            style={
              showSafeZones
                ? {
                    color: 'var(--accent)',
                    background: 'var(--accent-soft)',
                    borderColor: 'rgba(var(--cc-accent-rgb, 59, 158, 255), 0.45)',
                  }
                : undefined
            }
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect
                x="1.5"
                y="2.5"
                width="13"
                height="11"
                rx="1"
                stroke="currentColor"
                strokeWidth="1.2"
                strokeDasharray="2 1.5"
              />
              <rect
                x="3.75"
                y="4.5"
                width="8.5"
                height="7"
                rx="0.5"
                stroke="currentColor"
                strokeWidth="1"
                opacity="0.75"
              />
              <path d="M8 6.8V9.2M6.8 8H9.2" stroke="currentColor" strokeWidth="1.1" />
            </svg>
          </button>
          <AudioLevelMeter
            audioEngine={audioEngine}
            active={isPlaying}
            orientation="horizontal"
            compact
            muted={muted}
            seekSeq={seekEvent?.seq ?? 0}
          />
          <button
            className="zrjd-icon-btn"
            onClick={() => setMuted((m) => !m)}
            title={muted ? tt('取消静音', 'Unmute Preview') : tt('静音预览', 'Mute Preview')}
          >
            {muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
          </button>
          <span className="zrjd-res-tag">
            {timeline.width}×{timeline.height}
          </span>
        </div>
      </div>
    </section>
  );
}
