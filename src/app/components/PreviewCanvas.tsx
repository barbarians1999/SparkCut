import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Check,
  Crop,
  Layers,
  Maximize2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  DecodedFrameSurface,
  FramePlan,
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
import {
  buildTimelineWarmupSpec,
  createUnifiedCompositor,
  type UnifiedCompositor,
} from '../../renderer/UnifiedCompositor';
import { PillSelect } from './ui/PillSelect';
import { AudioPlaybackEngine } from '../audio/AudioPlaybackEngine';
import { useT } from '../i18n/locale';
import { BrowserLayerTextureProvider } from '../renderer/BrowserLayerTextureProvider';
import { isPlaybackBusy, setPlaybackActivity } from '../renderer/playbackActivity';
import {
  getEffectivePreviewFrame,
  getPlayheadFrame as getStorePlayheadFrame,
  setPlayheadFrame as setStorePlayheadFrame,
  subscribeHoverPlayhead,
  subscribePlayhead,
  useHoverPlayheadFrame,
  usePlayheadSelector,
} from '../renderer/playheadStore';
import {
  computeShuttleFrameStride,
  PreviewPrefetchController,
} from '../renderer/PreviewPrefetchController';
import { RendererLiveVideoPool } from '../renderer/RendererLiveVideoPool';
import { RendererVideoPool, type PreviewQualityTier } from '../renderer/RendererVideoPool';
import { isEditableTarget, isMacPlatform } from '../shortcuts';
import type { ActiveSubSelection, RuntimeConfig } from '../types';
import { AudioLevelMeter, type AudioMeterDock } from './preview/AudioLevelMeter';
import { MotionPathOverlay } from './preview/MotionPathOverlay';
import {
  PreviewInlineTextEditor,
  type InlineTextTarget,
} from './preview/PreviewInlineTextEditor';
import { PreviewRegionOverlay } from './preview/PreviewRegionOverlay';
import { PreviewTransformOverlay } from './preview/PreviewTransformOverlay';
import { PreviewTransportBar } from './preview/PreviewTransportBar';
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

export function makeLiveVideoSlotKey(itemId: string | undefined, assetId: string, srcPath: string): string {
  return `${itemId ?? ''}::${assetId}::${srcPath}`;
}

interface LiveClipLookupEntry {
  slotKey: string;
  playbackRate: number;
}

function collectLiveClipsFromPlan(
  plan: FramePlan,
  tlItems: Record<string, TimelineItem> | undefined,
  doc: ProjectDoc,
  activeSlots: Set<string>,
  byReqKey: Map<string, LiveClipLookupEntry[]>,
  parentRate = 1,
): void {
  const visitLayer = (layer: PlannedLayer) => {
    const item =
      tlItems?.[layer.itemId] ??
      doc.timelines[plan.timelineId]?.items[layer.itemId];
    const itemRate =
      item && typeof item.playbackRate === 'number' && Number.isFinite(item.playbackRate)
        ? Math.max(0.05, Math.min(16, item.playbackRate))
        : 1;
    const effectiveRate = Math.max(0.05, Math.min(16, parentRate * itemRate));
    if ((layer.kind === 'video' || layer.kind === 'gif') && layer.src) {
      const assetId = layer.sourceAssetId ?? layer.itemId;
      const slotKey = makeLiveVideoSlotKey(layer.itemId, assetId, layer.src);
      activeSlots.add(slotKey);
      const reqKey = `${assetId}::${layer.src}::${layer.sourceFrame ?? 0}`;
      let list = byReqKey.get(reqKey);
      if (!list) {
        list = [];
        byReqKey.set(reqKey, list);
      }
      list.push({ slotKey, playbackRate: effectiveRate });
    }
    const childPlan = layer.props?.sequenceChildPlan as FramePlan | undefined;
    if (childPlan && Array.isArray(childPlan.layers)) {
      collectLiveClipsFromPlan(
        childPlan,
        doc.timelines[childPlan.timelineId]?.items,
        doc,
        activeSlots,
        byReqKey,
        effectiveRate,
      );
    }
  };
  for (const l of plan.layers) visitLayer(l);
  for (const tr of plan.transitions) {
    visitLayer(tr.outgoingLayer);
    visitLayer(tr.incomingLayer);
  }
}

export interface LivePreviewVideoContext {
  livePool: RendererLiveVideoPool;
  byReqKey: Map<string, LiveClipLookupEntry[]>;
  signal?: AbortSignal;
  allowPausedSeek?: boolean;
}

function isAbortErr(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError');
}

export function wrapHitVideoPool(
  videoPool: VideoDecodePool,
  assetSurfaceMap: Map<string, DecodedFrameSurface>,
  liveCtx?: LivePreviewVideoContext,
): VideoDecodePool {
  const recordSurface = (assetId: string, srcPath: string, surf: DecodedFrameSurface) => {
    if (assetSurfaceMap.size > 24) {
      const firstKey = assetSurfaceMap.keys().next().value;
      if (firstKey !== undefined) assetSurfaceMap.delete(firstKey);
    }
    if (assetId) assetSurfaceMap.set(assetId, surf);
    if (srcPath) assetSurfaceMap.set(srcPath, surf);
  };
  const usedCount = liveCtx ? new Map<string, number>() : null;
  const resolveSlot = (assetId: string, srcPath: string, frameIndex: number) => {
    if (!liveCtx || !usedCount) return null;
    const reqKey = `${assetId}::${srcPath}::${frameIndex}`;
    const list = liveCtx.byReqKey.get(reqKey);
    const idx = usedCount.get(reqKey) ?? 0;
    const entry = list?.[idx] ?? list?.[0];
    if (list && idx < list.length) {
      usedCount.set(reqKey, idx + 1);
    }
    return {
      slotKey: entry?.slotKey ?? makeLiveVideoSlotKey(undefined, assetId, srcPath),
      clipRate: entry?.playbackRate ?? 1,
    };
  };
  const tryLiveOrWait = async (
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
    preferredFormat?: 'rgba' | 'nv12',
  ): Promise<RgbaSurface | null> => {
    if (!liveCtx) return null;
    const slot = resolveSlot(assetId, srcPath, frameIndex);
    if (!slot) return null;
    const immediate = liveCtx.livePool.tryAcquireLiveSurface(
      slot.slotKey,
      assetId,
      srcPath,
      frameIndex,
      fps,
      slot.clipRate,
    );
    if (immediate) return immediate;

    // If a RAM-cached frame is already ready, serve it instantly without waiting.
    const cacheCheck = (videoPool as Partial<RendererVideoPool>).hasCachedFrame;
    if (
      typeof cacheCheck === 'function' &&
      cacheCheck.call(videoPool, assetId, srcPath, frameIndex, preferredFormat ?? 'nv12')
    ) {
      return null;
    }

    // Wait briefly for Chromium's native GPU <video> decoder instead of spawning a competing
    // 800-2500ms FFmpeg d3d11va child process during forward live playback.
    if (liveCtx.livePool.isManagedByLivePool(slot.slotKey, srcPath)) {
      return liveCtx.livePool.waitForReady(
        slot.slotKey,
        assetId,
        srcPath,
        frameIndex,
        fps,
        slot.clipRate,
        600,
        liveCtx.signal,
      );
    }
    // Paused timeline click/scrub fast path: seek Chromium's warm GPU <video> decoder directly
    // (~15-55ms) instead of falling back to a cold FFmpeg subprocess.
    if (liveCtx.allowPausedSeek && liveCtx.livePool.canServeLivePath(srcPath)) {
      return liveCtx.livePool.acquirePausedSurface(
        slot.slotKey,
        assetId,
        srcPath,
        frameIndex,
        fps,
        slot.clipRate,
        450,
        liveCtx.signal,
      );
    }
    return null;
  };
  const callPoolGetFrameSurface = (
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
    preferredFormat?: 'rgba' | 'nv12',
  ): Promise<DecodedFrameSurface> => {
    const fn = videoPool.getFrameSurface! as (
      assetId: string,
      srcPath: string,
      frameIndex: number,
      fps: number,
      preferredFormat?: 'rgba' | 'nv12',
      opts?: { signal?: AbortSignal },
    ) => Promise<DecodedFrameSurface>;
    return liveCtx?.signal
      ? fn.call(videoPool, assetId, srcPath, frameIndex, fps, preferredFormat, {
          signal: liveCtx.signal,
        })
      : fn.call(videoPool, assetId, srcPath, frameIndex, fps, preferredFormat);
  };

  return {
    mode: videoPool.mode,
    getFrame: async (assetId: string, srcPath: string, frameIndex: number, fps: number) => {
      const liveSurf = await tryLiveOrWait(assetId, srcPath, frameIndex, fps, 'rgba');
      if (liveSurf) {
        recordSurface(assetId, srcPath, liveSurf);
        return liveSurf;
      }
      if (liveCtx?.signal?.aborted) {
        const err = new Error('render aborted');
        err.name = 'AbortError';
        throw err;
      }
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
            const liveSurf = await tryLiveOrWait(
              assetId,
              srcPath,
              frameIndex,
              fps,
              preferredFormat,
            );
            if (liveSurf) {
              recordSurface(assetId, srcPath, liveSurf);
              return liveSurf;
            }
            if (liveCtx?.signal?.aborted) {
              const err = new Error('render aborted');
              err.name = 'AbortError';
              throw err;
            }
            const surf = await callPoolGetFrameSurface(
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
  if (isNv12Surface(surf) || surf.gpuSource !== undefined) return true;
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

interface PreviewInteractiveOverlaysProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  isPlaying: boolean;
  shuttleSpeed: number;
  playheadFrameProp?: number;
  selectedLiveItem: TimelineItem | null;
  effectiveSelectedId: string | null;
  hasActiveSubTarget: boolean;
  selectedSubTarget?: ActiveSubSelection | null;
  selectedCueId?: string | null;
  disabled: boolean;
  cropMode: boolean;
  canvasZoom: number;
  inlineTarget: InlineTextTarget | null;
  onClearSubTarget: () => void;
  onSelectCue?: (cueId: string | null) => void;
  onSelectItem: (itemId: string | null) => void;
  onSelectSubTarget?: (target: ActiveSubSelection | null) => void;
  onPausePlayback: () => void;
  onLiveOverrideChange: (itemId: string, override: LiveItemOverride | null) => void;
  onCommitItemPatch?: (itemId: string, patch: Record<string, unknown>) => Promise<void>;
  onCommitItemProps?: (itemId: string, propsPatch: Record<string, unknown>) => Promise<void>;
  onCommitEffectOverrides?: (
    itemId: string,
    effectId: string,
    overrides: Record<string, unknown>,
  ) => Promise<void>;
  onLiveCaptionLayoutChange: (trackId: string, layout: CaptionLayout | null) => void;
  onCommitCaptionLayout?: (trackId: string, layoutPatch: Partial<CaptionLayout>) => Promise<void>;
  onCommitCaptionCueText?: (trackId: string, cueIndex: number, text: string) => Promise<void>;
  onOpenInlineTextEdit: (
    req:
      | { kind: 'text'; itemId: string }
      | { kind: 'caption'; hit: ActiveCaptionHit }
      | { kind: 'explainer'; itemId: string },
  ) => void;
  onRequestAlphaHitTest: (compPt: PreviewPoint, candidates: ItemScreenGeometry[]) => ItemScreenGeometry[];
  onRequestOverlapMenu: (
    clientX: number,
    clientY: number,
    compPt: PreviewPoint,
    hits: ItemScreenGeometry[],
  ) => void;
  onCloseInlineEditor: () => void;
  onSeekFrame: (frame: number) => void;
}

const PreviewInteractiveOverlays = memo(function PreviewInteractiveOverlays({
  project,
  timeline,
  isPlaying,
  shuttleSpeed,
  playheadFrameProp,
  selectedLiveItem,
  effectiveSelectedId,
  hasActiveSubTarget,
  selectedSubTarget,
  selectedCueId,
  disabled,
  cropMode,
  canvasZoom,
  inlineTarget,
  onClearSubTarget,
  onSelectCue,
  onSelectItem,
  onSelectSubTarget,
  onPausePlayback,
  onLiveOverrideChange,
  onCommitItemPatch,
  onCommitItemProps,
  onCommitEffectOverrides,
  onLiveCaptionLayoutChange,
  onCommitCaptionLayout,
  onCommitCaptionCueText,
  onOpenInlineTextEdit,
  onRequestAlphaHitTest,
  onRequestOverlapMenu,
  onCloseInlineEditor,
  onSeekFrame,
}: PreviewInteractiveOverlaysProps) {
  const activeEditing = !isPlaying && shuttleSpeed === 0;
  const hasMotionPath = Boolean(
    selectedLiveItem &&
      ((selectedLiveItem.keyframes?.x?.length ?? 0) > 0 ||
        (selectedLiveItem.keyframes?.y?.length ?? 0) > 0),
  );
  const selectedPlayheadFrame = usePlayheadSelector((frame) => {
    if (playheadFrameProp !== undefined) return playheadFrameProp;
    return activeEditing || hasMotionPath ? frame : 0;
  });
  const hoverFrame = useHoverPlayheadFrame();
  const overlayPlayheadFrame =
    playheadFrameProp !== undefined
      ? playheadFrameProp
      : activeEditing && hoverFrame !== null
        ? hoverFrame
        : selectedPlayheadFrame;

  return (
    <>
      <PreviewTransformOverlay
        project={project}
        timeline={timeline}
        playheadFrame={overlayPlayheadFrame}
        isPlaying={isPlaying}
        selectedItemId={effectiveSelectedId}
        hasActiveSubTarget={hasActiveSubTarget}
        onClearSubTarget={onClearSubTarget}
        selectedCueId={selectedCueId}
        onSelectCue={onSelectCue}
        disabled={disabled}
        cropMode={cropMode}
        viewportScale={canvasZoom}
        onSelectItem={onSelectItem}
        onLiveOverrideChange={onLiveOverrideChange}
        onCommitItemPatch={onCommitItemPatch}
        onLiveCaptionLayoutChange={onLiveCaptionLayoutChange}
        onCommitCaptionLayout={onCommitCaptionLayout}
        onOpenInlineTextEdit={onOpenInlineTextEdit}
        onRequestAlphaHitTest={onRequestAlphaHitTest}
        onRequestOverlapMenu={onRequestOverlapMenu}
      />

      <PreviewRegionOverlay
        project={project}
        timeline={timeline}
        playheadFrame={overlayPlayheadFrame}
        isPlaying={isPlaying}
        cropMode={cropMode}
        selectedItemId={effectiveSelectedId}
        selectedSubTarget={selectedSubTarget}
        onSelectSubTarget={onSelectSubTarget}
        disabled={disabled}
        viewportScale={canvasZoom}
        onPausePlayback={onPausePlayback}
        onLiveOverrideChange={onLiveOverrideChange}
        onCommitItemPatch={onCommitItemPatch}
        onCommitEffectOverrides={onCommitEffectOverrides}
      />

      {selectedLiveItem && hasMotionPath && (
        <MotionPathOverlay
          project={project}
          timeline={timeline}
          item={selectedLiveItem}
          playheadFrame={overlayPlayheadFrame}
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
          onLiveOverrideChange={onLiveOverrideChange}
          onCommitItemPatch={onCommitItemPatch}
          onSeekFrame={onSeekFrame}
        />
      )}

      <PreviewInlineTextEditor
        target={inlineTarget}
        timeline={timeline}
        onClose={onCloseInlineEditor}
        onLiveOverrideChange={onLiveOverrideChange}
        onCommitItemProps={onCommitItemProps}
        onCommitCaptionCueText={onCommitCaptionCueText}
      />
    </>
  );
});

export interface PreviewCanvasProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  playheadFrame?: number;
  playheadFrameRef?: React.MutableRefObject<number>;
  seekEvent: { frame: number; seq: number; audioSynced?: boolean } | null;
  totalFrames: number;
  isPlaying: boolean;
  runtimeConfig: RuntimeConfig | null;
  smokeMode?: boolean;
  onPlayheadChange?: (frame: number) => void;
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
  const liveVideoPoolRef = useRef<RendererLiveVideoPool | null>(null);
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
  const [internalQualityMode, setInternalQualityMode] = useState<PreviewQualityTier>('smooth');
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  const [inlineTarget, setInlineTarget] = useState<InlineTextTarget | null>(null);
  const inlineTargetRef = useRef<InlineTextTarget | null>(null);
  inlineTargetRef.current = inlineTarget;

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
  const overlapMenuRef = useRef<typeof overlapMenu>(null);
  overlapMenuRef.current = overlapMenu;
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
  const activeRenderAbortRef = useRef<AbortController | null>(null);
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
  const playheadFramePropRef = useRef<number | undefined>(playheadFrame);
  playheadFramePropRef.current = playheadFrame;
  const localPlayheadFrameRef = useRef(
    playheadFrame ?? getEffectivePreviewFrame(isPlaying || shuttleSpeed !== 0),
  );
  if (playheadFrame !== undefined) {
    localPlayheadFrameRef.current = playheadFrame;
  }
  const getLatestPlayheadFrame = () =>
    playheadFramePropRef.current !== undefined
      ? playheadFramePropRef.current
      : externalPlayheadFrameRef
        ? getEffectivePreviewFrame(isPlayingRef.current || shuttleSpeedRef.current !== 0)
        : localPlayheadFrameRef.current;
  const totalFramesRef = useRef(totalFrames);
  totalFramesRef.current = totalFrames;
  const emitPlayheadChange = useCallback(
    (frame: number) => {
      if (onPlayheadChange) {
        onPlayheadChange(frame);
      } else {
        setStorePlayheadFrame(frame);
      }
    },
    [onPlayheadChange],
  );
  const emitPlayheadChangeRef = useRef(emitPlayheadChange);
  emitPlayheadChangeRef.current = emitPlayheadChange;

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
    const videoPool = new RendererVideoPool(
      'preview',
      baseUrl,
      token,
      effectiveQualityMode,
      128 * 1024 * 1024,
    );
    const liveVideoPool = new RendererLiveVideoPool(baseUrl, token, effectiveQualityMode);
    const prefetchController = new PreviewPrefetchController({
      videoPool,
      onPrewarmTarget: (target) => {
        const slotKey = makeLiveVideoSlotKey(target.itemId, target.assetId, target.srcPath);
        liveVideoPool.prewarm(
          slotKey,
          target.assetId,
          target.srcPath,
          target.sourceFrame,
          target.fps,
          target.playbackRate ?? 1,
        );
      },
      shouldPrefetchDecode: (target) => {
        if (shuttleSpeedRef.current < 0) return true;
        const slotKey = makeLiveVideoSlotKey(target.itemId, target.assetId, target.srcPath);
        if (!isPlayingRef.current && shuttleSpeedRef.current === 0) {
          return !liveVideoPool.canServeLivePath(target.srcPath);
        }
        return !liveVideoPool.isManagedByLivePool(slotKey, target.srcPath);
      },
    });
    const audio = new AudioPlaybackEngine();
    if (baseUrl) {
      audio.updateEndpoint(baseUrl, token);
    }

    compositorRef.current = compositor;
    texturesRef.current = textures;
    videoPoolRef.current = videoPool;
    liveVideoPoolRef.current = liveVideoPool;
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

    const warmAudioTimer = setTimeout(() => {
      if (!disposed) audio.warmContext();
    }, 600);

    return () => {
      disposed = true;
      clearTimeout(warmAudioTimer);
      activeRenderAbortRef.current?.abort();
      activeRenderAbortRef.current = null;
      setCompositorReady(false);
      setAudioEngine(null);
      onAudioEngineChangeRef.current?.(null);
      prefetchController.dispose();
      audio.dispose();
      compositor.dispose();
      liveVideoPool.dispose();
      void videoPool.dispose();
      compositorRef.current = null;
      texturesRef.current = null;
      videoPoolRef.current = null;
      liveVideoPoolRef.current = null;
      prefetchControllerRef.current = null;
      audioRef.current = null;
    };
  }, []);

  // Update decode endpoint & fps when runtimeConfig or timeline changes
  useEffect(() => {
    if (runtimeConfig) {
      videoPoolRef.current?.updateEndpoint(runtimeConfig.decodeBaseUrl, runtimeConfig.decodeToken);
      liveVideoPoolRef.current?.updateEndpoint(runtimeConfig.decodeBaseUrl, runtimeConfig.decodeToken);
      texturesRef.current?.updateEndpoint(runtimeConfig.decodeBaseUrl, runtimeConfig.decodeToken);
      audioRef.current?.updateEndpoint(runtimeConfig.decodeBaseUrl, runtimeConfig.decodeToken);
    }
  }, [runtimeConfig]);

  useEffect(() => {
    texturesRef.current?.setFps(liveTimeline.fps);
    const durSec = Math.max(0.1, totalFrames / Math.max(1, liveTimeline.fps));
    audioRef.current?.setProjectContext(liveProject, liveTimeline.id, durSec);
  }, [liveProject, liveTimeline.id, liveTimeline.fps, totalFrames]);

  const warmupPlan = useMemo(
    () => buildTimelineWarmupSpec(liveProject, liveTimeline.id),
    [liveProject, liveTimeline.id],
  );
  const lastWarmupSigRef = useRef<string>('');
  useEffect(() => {
    if (!compositorReady || smokeMode || !compositorRef.current) return;
    if (warmupPlan.signature === lastWarmupSigRef.current) return;
    lastWarmupSigRef.current = warmupPlan.signature;
    void compositorRef.current.warmup(warmupPlan.spec);
  }, [compositorReady, smokeMode, warmupPlan]);

  useEffect(() => {
    audioRef.current?.setMuted(effectiveMuted);
  }, [effectiveMuted]);

  // Keep paused AudioPlaybackEngine playhead synced for debounced pre-buffering
  useEffect(() => {
    if (isPlaying || shuttleSpeed !== 0 || audioRef.current?.isShuttlePlaying() || smokeMode) return;
    const frame = playheadFramePropRef.current ?? getStorePlayheadFrame();
    audioRef.current?.seek(frame / Math.max(1, liveTimeline.fps));
  }, [isPlaying, shuttleSpeed, smokeMode, playheadFrame, liveTimeline.fps]);

  const syncLiveVideoPlaybackState = () => {
    const pool = liveVideoPoolRef.current;
    if (!pool) return;
    const curSpeed = shuttleSpeedRef.current;
    const curPlaying = isPlayingRef.current;
    const isActive = curPlaying || curSpeed !== 0;
    const speed = curSpeed !== 0 ? curSpeed : curPlaying ? 1 : 0;
    const audio = audioRef.current;
    const clockRunning = isActive && speed > 0 && Boolean(audio && audio.isClockAnchored());
    pool.setPlaybackState(isActive, speed, clockRunning);
  };

  const abortActiveRender = () => {
    pendingRenderRef.current = null;
    const ctrl = activeRenderAbortRef.current;
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort();
    }
  };

  const preemptStaleRenderForTarget = (doc: ProjectDoc, tlId: string, targetFrame: number) => {
    const active = activeRenderTargetRef.current;
    if (!renderInFlightRef.current || !active) {
      return;
    }
    const activeAlive = Boolean(
      activeRenderAbortRef.current && !activeRenderAbortRef.current.signal.aborted,
    );
    if (
      activeAlive &&
      active.project === doc &&
      active.timelineId === tlId &&
      active.frame === targetFrame
    ) {
      return;
    }
    pendingRenderRef.current = { project: doc, timelineId: tlId, frame: targetFrame };
    const ctrl = activeRenderAbortRef.current;
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort();
    }
  };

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
    const renderAbort = new AbortController();
    activeRenderAbortRef.current = renderAbort;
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
        let liveCtx: LivePreviewVideoContext | undefined;
        const livePool = liveVideoPoolRef.current;
        if (livePool && !smokeMode) {
          const activeSlots = new Set<string>();
          const byReqKey = new Map<string, LiveClipLookupEntry[]>();
          collectLiveClipsFromPlan(plan, tl.items, doc, activeSlots, byReqKey);
          livePool.beginFrame(activeSlots);
          const isReverseShuttle = shuttleSpeedRef.current < 0;
          const allowPausedSeek = !isPlayingRef.current && shuttleSpeedRef.current === 0;
          liveCtx = {
            livePool,
            byReqKey,
            signal: renderAbort.signal,
            allowPausedSeek: allowPausedSeek && !isReverseShuttle,
          };
        }
        const hitVideoPool = wrapHitVideoPool(videoPool, assetSurfaceMapRef.current, liveCtx);
        const tel = await compositor.renderFrame(plan, hitTextures, hitVideoPool);
        if (renderAbort.signal.aborted) return;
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
      } catch (err) {
        if (!isAbortErr(err)) {
          // UnifiedCompositor handles internal fallback cleanly
        }
      } finally {
        if (activeRenderAbortRef.current === renderAbort) {
          activeRenderAbortRef.current = null;
        }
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
    abortActiveRender();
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
    const targetDoc = liveProjectRef.current;
    const targetTlId = curTimeline.id;
    const targetSeekFrame = getEffectivePreviewFrame(curIsPlaying || curShuttleSpeed !== 0);
    preemptStaleRenderForTarget(targetDoc, targetTlId, targetSeekFrame);
    prefetchControllerRef.current?.onSeek();
    if (
      compositorReadyRef.current &&
      !smokeModeRef.current &&
      !renderInFlightRef.current
    ) {
      const last = lastRenderedRef.current;
      if (
        !last ||
        last.project !== targetDoc ||
        last.timelineId !== targetTlId ||
        last.frame !== targetSeekFrame
      ) {
        pumpRender(targetDoc, targetTlId, targetSeekFrame);
      }
    }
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

  // Render whenever frame/liveProject/timeline updates (when playheadFrame prop is omitted, store drives renders imperatively)
  useEffect(() => {
    if (!compositorReady || smokeMode) return;
    const targetFrame =
      playheadFramePropRef.current ??
      getEffectivePreviewFrame(isPlayingRef.current || shuttleSpeedRef.current !== 0);
    localPlayheadFrameRef.current = targetFrame;
    const active = activeRenderTargetRef.current;
    const activeAlive = Boolean(
      activeRenderAbortRef.current && !activeRenderAbortRef.current.signal.aborted,
    );
    const pending = pendingRenderRef.current;
    const last = lastRenderedRef.current;
    if (
      (activeAlive &&
        active &&
        active.project === liveProject &&
        active.timelineId === liveTimeline.id &&
        active.frame === targetFrame) ||
      (pending &&
        pending.project === liveProject &&
        pending.timelineId === liveTimeline.id &&
        pending.frame === targetFrame) ||
      (!renderInFlightRef.current &&
        !pendingRenderRef.current &&
        last &&
        last.project === liveProject &&
        last.timelineId === liveTimeline.id &&
        last.frame === targetFrame)
    ) {
      return;
    }
    pumpRender(liveProject, liveTimeline.id, targetFrame);
  }, [compositorReady, smokeMode, liveProject, liveTimeline.id, playheadFrame]);

  // Imperatively subscribe to playheadStore so 30-60 FPS playback/scrubbing renders canvas without PreviewCanvas re-renders
  useEffect(() => {
    const onPlayheadStoreChange = () => {
      if (playheadFramePropRef.current !== undefined) return;
      const nextFrame = getEffectivePreviewFrame(
        isPlayingRef.current || shuttleSpeedRef.current !== 0,
      );
      localPlayheadFrameRef.current = nextFrame;
      if (inlineTargetRef.current !== null) setInlineTarget(null);
      if (overlapMenuRef.current !== null) setOverlapMenu(null);

      if (
        !isPlayingRef.current &&
        shuttleSpeedRef.current === 0 &&
        !audioRef.current?.isShuttlePlaying() &&
        !smokeModeRef.current
      ) {
        audioRef.current?.seek(
          getStorePlayheadFrame() / Math.max(1, liveTimelineRef.current.fps),
        );
      } else {
        syncLiveVideoPlaybackState();
      }

      if (!compositorReadyRef.current || smokeModeRef.current) return;
      const doc = liveProjectRef.current;
      const tlId = liveTimelineIdRef.current;
      const active = activeRenderTargetRef.current;
      const activeAlive = Boolean(
        activeRenderAbortRef.current && !activeRenderAbortRef.current.signal.aborted,
      );
      const pending = pendingRenderRef.current;
      const last = lastRenderedRef.current;
      if (
        (activeAlive && active && active.project === doc && active.timelineId === tlId && active.frame === nextFrame) ||
        (pending && pending.project === doc && pending.timelineId === tlId && pending.frame === nextFrame) ||
        (!renderInFlightRef.current &&
          !pendingRenderRef.current &&
          last &&
          last.project === doc &&
          last.timelineId === tlId &&
          last.frame === nextFrame)
      ) {
        return;
      }
      if (!isPlayingRef.current && shuttleSpeedRef.current === 0 && renderInFlightRef.current) {
        preemptStaleRenderForTarget(doc, tlId, nextFrame);
        return;
      }
      pumpRender(doc, tlId, nextFrame);
    };

    const unsubPlayhead = subscribePlayhead(onPlayheadStoreChange);
    const unsubHover = subscribeHoverPlayhead(onPlayheadStoreChange);
    return () => {
      unsubPlayhead();
      unsubHover();
    };
  }, []);

  // Sync preview quality tier (smooth proxy vs original) and re-render current frame
  useEffect(() => {
    const pool = videoPoolRef.current;
    if (!pool) return;
    pool.setQualityMode(effectiveQualityMode);
    liveVideoPoolRef.current?.setQualityMode(effectiveQualityMode);
    if (compositorReady && !smokeMode) {
      pumpRender(liveProjectRef.current, liveTimelineIdRef.current, getLatestPlayheadFrame());
    }
  }, [effectiveQualityMode, compositorReady, smokeMode]);

  // Evict decoded cache & refresh frame when a background proxy finishes generating
  useEffect(() => {
    const unsub = window.zrjdApi?.onProxyUpdated?.((ev) => {
      if (!ev?.assetId) return;
      videoPoolRef.current?.evictAsset(ev.assetId);
      liveVideoPoolRef.current?.evictAsset(ev.assetId);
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
    syncLiveVideoPlaybackState();
    void window.zrjdApi?.setPlaybackBusy?.(activePlaying || isPlaybackBusy()).catch(() => {});
    return () => {
      setPlaybackActivity({ playing: false });
      liveVideoPoolRef.current?.setPlaybackState(false, 0, false);
    };
  }, [activePlaying, shuttleSpeed]);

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
    syncLiveVideoPlaybackState();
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
      const settleFrame = getLatestPlayheadFrame();
      liveVideoPoolRef.current?.setPlaybackState(false, 0, false);
      preemptStaleRenderForTarget(liveProjectRef.current, liveTimelineIdRef.current, settleFrame);
      prefetchControllerRef.current?.onPause();
      if (compositorReadyRef.current && !smokeMode) {
        if (!renderInFlightRef.current) {
          const last = lastRenderedRef.current;
          if (
            !last ||
            last.project !== liveProjectRef.current ||
            last.timelineId !== liveTimelineIdRef.current ||
            last.frame !== settleFrame
          ) {
            pumpRender(liveProjectRef.current, liveTimelineIdRef.current, settleFrame);
          }
        }
        prefetchControllerRef.current?.onPausedFrame(
          liveProjectRef.current,
          liveTimelineIdRef.current,
          settleFrame,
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
        const settleFrame = getLatestPlayheadFrame();
        liveVideoPoolRef.current?.setPlaybackState(false, 0, false);
        preemptStaleRenderForTarget(liveProjectRef.current, liveTimelineIdRef.current, settleFrame);
        prefetchControllerRef.current?.onPause();
        audio.pause();
        if (compositorReadyRef.current && !smokeMode) {
          if (!renderInFlightRef.current) {
            const last = lastRenderedRef.current;
            if (
              !last ||
              last.project !== liveProjectRef.current ||
              last.timelineId !== liveTimelineIdRef.current ||
              last.frame !== settleFrame
            ) {
              pumpRender(liveProjectRef.current, liveTimelineIdRef.current, settleFrame);
            }
          }
          prefetchControllerRef.current?.onPausedFrame(
            liveProjectRef.current,
            liveTimelineIdRef.current,
            settleFrame,
          );
        }
      } else if (!audio.isShuttlePlaying()) {
        audio.pause();
      }
      return;
    }

    syncLiveVideoPlaybackState();

    const fps = Math.max(1, timeline.fps);
    const initMaxFrame = Math.max(0, totalFramesRef.current - 1);
    let startFrame = getLatestPlayheadFrame();
    if (startFrame >= initMaxFrame && initMaxFrame > 0) {
      startFrame = 0;
      emitPlayheadChangeRef.current(0);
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
          liveVideoPoolRef.current?.setClockRunning(false);
          const sec = audio.getCurrentTimeSec();
          const heldFrame = Math.min(curMaxFrame, Math.round(sec * fps));
          if (heldFrame !== lastTickFrame) {
            lastTickFrame = heldFrame;
            emitPlayheadChangeRef.current(heldFrame);
          }
          rafId = requestAnimationFrame(tick);
          return;
        }
        liveVideoPoolRef.current?.setClockRunning(true);
        const sec = audio.getCurrentTimeSec();
        const nextFrame = Math.min(curMaxFrame, Math.round(sec * fps));
        if (nextFrame !== lastTickFrame) {
          lastTickFrame = nextFrame;
          if (compositorReadyRef.current && !smokeMode) {
            pumpRender(liveProjectRef.current, liveTimelineIdRef.current, nextFrame);
          }
          emitPlayheadChangeRef.current(nextFrame);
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
        emitPlayheadChangeRef.current(scrubFrame);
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
        emitPlayheadChangeRef.current(clamped);
      }
    },
    [maxFrame, onSeekFrame, timeline.fps],
  );

  const handleCaptureSnapshot = useCallback(
    async (frame?: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      try {
        const dataUrl = canvas.toDataURL('image/png');
        const saveFn = window.zrjdApi.saveCanvasSnapshot;
        if (typeof saveFn === 'function') {
          const res = await saveFn({
            projectId: project.id,
            dataUrl,
            frame: frame ?? getLatestPlayheadFrame(),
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
    },
    [onToast, project.id, tt],
  );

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
          getLatestPlayheadFrame(),
          false,
        );
        setInlineTarget({ kind: req.kind, item, geometry });
      } else {
        setInlineTarget({ kind: 'caption', hit: req.hit });
      }
    },
    [disabled, liveProject, liveTimeline],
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

  const isZoomModified = Math.abs(canvasZoom - 1) > 0.005 || Math.abs(canvasPan.x) > 1 || Math.abs(canvasPan.y) > 1;
  const handlePausePlayback = useCallback(() => onPlayingChange(false), [onPlayingChange]);
  const handleCloseInlineEditor = useCallback(() => setInlineTarget(null), []);
  const handlePauseForScrub = useCallback(() => {
    isPlayingRef.current = false;
    shuttleSpeedRef.current = 0;
    const settleFrame = getLatestPlayheadFrame();
    liveVideoPoolRef.current?.setPlaybackState(false, 0, false);
    preemptStaleRenderForTarget(liveProjectRef.current, liveTimelineIdRef.current, settleFrame);
    audioRef.current?.pause();
    onPlayingChange(false);
  }, [onPlayingChange]);
  const handleSelectQualityMode = useCallback(
    (mode: PreviewQualityTier) => {
      setInternalQualityMode(mode);
      onTogglePreviewQualityMode?.(mode);
    },
    [onTogglePreviewQualityMode],
  );
  const handleToggleMute = useCallback(() => {
    setEffectiveMuted(!effectiveMuted);
  }, [effectiveMuted, setEffectiveMuted]);
  const handleToggleSafeZones = useCallback(() => {
    setShowSafeZones((v) => !v);
  }, []);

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
              const curPlayhead = getLatestPlayheadFrame();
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
                      curPlayhead >= it.startFrame &&
                      curPlayhead < it.startFrame + it.durationInFrames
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

              <PreviewInteractiveOverlays
                project={liveProject}
                timeline={liveTimeline}
                isPlaying={isPlaying}
                shuttleSpeed={shuttleSpeed}
                playheadFrameProp={playheadFrame}
                selectedLiveItem={selectedLiveItem}
                effectiveSelectedId={effectiveSelectedId}
                hasActiveSubTarget={hasActiveSubTargetForSelected}
                selectedSubTarget={selectedSubTarget}
                selectedCueId={selectedCueId}
                disabled={disabled}
                cropMode={cropMode}
                canvasZoom={canvasZoom}
                inlineTarget={inlineTarget}
                onClearSubTarget={handleClearSubTarget}
                onSelectCue={onSelectCue}
                onSelectItem={handleSelectItem}
                onSelectSubTarget={onSelectSubTarget}
                onPausePlayback={handlePausePlayback}
                onLiveOverrideChange={handleLiveOverrideChange}
                onCommitItemPatch={onCommitItemPatch}
                onCommitItemProps={onCommitItemProps}
                onCommitEffectOverrides={onCommitEffectOverrides}
                onLiveCaptionLayoutChange={handleLiveCaptionLayoutChange}
                onCommitCaptionLayout={onCommitCaptionLayout}
                onCommitCaptionCueText={onCommitCaptionCueText}
                onOpenInlineTextEdit={handleOpenInlineTextEdit}
                onRequestAlphaHitTest={filterAlphaHitsAtPoint}
                onRequestOverlapMenu={handleRequestOverlapMenu}
                onCloseInlineEditor={handleCloseInlineEditor}
                onSeekFrame={jumpTo}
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

      <PreviewTransportBar
        fps={timeline.fps}
        timelineWidth={timeline.width}
        timelineHeight={timeline.height}
        totalFrames={totalFrames}
        isPlaying={isPlaying}
        shuttleSpeed={shuttleSpeed}
        disabled={disabled}
        playheadFrameOverride={playheadFrame}
        effectiveQualityMode={effectiveQualityMode}
        effectiveMuted={effectiveMuted}
        effectiveMeterDock={effectiveMeterDock}
        showSafeZones={showSafeZones}
        telemetry={telemetry}
        onJumpTo={jumpTo}
        onPauseForScrub={handlePauseForScrub}
        onPlayingChange={onPlayingChange}
        onShuttleBack={onShuttleBack}
        onShuttleForward={onShuttleForward}
        onAddMarker={onAddMarker}
        onTrimToPlayhead={onTrimToPlayhead}
        onCaptureSnapshot={(frame) => void handleCaptureSnapshot(frame)}
        onSelectQualityMode={handleSelectQualityMode}
        onToggleMute={handleToggleMute}
        onChangeMeterDock={setEffectiveMeterDock}
        onToggleFullscreen={handleToggleFullscreen}
        onToggleSafeZones={handleToggleSafeZones}
      />
    </section>
  );
}
