import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  Anchor,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Bookmark,
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Crosshair,
  Eye,
  EyeOff,
  Film,
  FolderArchive,
  Keyboard,
  Link2,
  Lock,
  Magnet,
  Maximize2,
  Mic,
  MoreHorizontal,
  MousePointer2,
  MoveHorizontal,
  Music,
  Plus,
  ScanLine,
  Scissors,
  Sparkles,
  Star,
  Subtitles,
  Trash2,
  Type,
  Ungroup,
  Unlock,
  Users,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { ASPECT_PRESETS } from '../../core/catalogs';
import { PillSelect } from './ui/PillSelect';
import { ModalShell } from './ui/ModalShell';
import type {
  DragCollisionMode,
  Marker,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
  TrackId,
  TrackKind,
  TransitionItem,
  TransitionType,
} from '../../core/types';
import type { ProxyStatus } from '../../media/ProxyManager';
import type { AudioPlaybackEngine } from '../audio/AudioPlaybackEngine';
import { AudioLevelMeter } from './preview/AudioLevelMeter';
import { useT } from '../i18n/locale';
import { SegmentedTabsContainer } from './ui/SegmentedTabs';
import { formatShortcutForDisplay, useShortcuts } from '../shortcuts';
import { setPlaybackActivity, usePlaybackBusy } from '../renderer/playbackActivity';
import {
  getPlayheadFrame as getStorePlayheadFrame,
  subscribePlayhead,
} from '../renderer/playheadStore';
import { formatAspectLabel } from '../utils/format';
import { frameToCueStartMs } from '../utils/subtitleListUtils';
import { ClipContextMenu } from './timeline/ClipContextMenu';
import { MarkerPopover } from './timeline/MarkerPopover';
import type { DroppedAssetPayload } from './timeline/NewTrackDropZone';
import { SlipTwoUpPreview } from './timeline/SlipTwoUpPreview';
import {
  MAX_SPEED_RATE,
  MIN_SPEED_RATE,
  TimelineSpeedPopover,
} from './timeline/TimelineSpeedPopover';
import { TimelineTabs } from './timeline/TimelineTabs';
import {
  TimelinePlayheadOverlay,
  TimelineTimecodeReadout,
} from './timeline/TimelinePlayheadOverlay';
import { TrackContextMenu } from './timeline/TrackContextMenu';
import { TransitionContextMenu } from './timeline/TransitionContextMenu';
import {
  ViewportTrackCanvas,
  buildTimelineIndices,
  expandGroupSelectionFast,
  findNearestSnapFast,
  hasSortedTrackCollision,
  querySortedTrackWindow,
  type DragPreviewState,
  type FadeDragPreviewState,
  type ForbiddenDropState,
  type VolumeDragPreviewState,
} from './timeline/ViewportTrackCanvas';
import {
  TIMELINE_ZOOM_SLIDER_MAX,
  TRACK_ROW_MAX_HEIGHT,
  TRACK_ROW_MIN_HEIGHT,
  canMoveTrackInGroup,
  clampSlipSourceFrame,
  clampTimelineZoom,
  collectDirectionalSelectionIds,
  collectSnapTargets,
  computeAnchoredScrollLeft,
  computePlayheadZoomAnchor,
  computeSeamRollResult,
  computeTrackDeletePlan,
  findOverlappingMainClip,
  formatFramesTimecode,
  formatTimelineZoomPercent,
  formatVolumeDbText,
  getMainTrackId,
  getTrackHeightPx,
  isTrackCompatibleWithClipKind,
  planTrackCollisionResolution,
  sliderValueToTimelineZoom,
  timelineZoomToSliderValue,
  trackKindOfTimeline,
  type TimelineToolMode,
  type TimelineZoomAnchor,
} from './timeline/timelineUtils';

export interface TimelinePanelProps {
  timeline: TimelineDoc;
  playheadFrame?: number;
  isPlaying?: boolean;
  totalFrames: number;
  selectedItemId: string | null;
  zoomPxPerSec: number;
  disabled: boolean;
  onZoomChange: (pxPerSec: number) => void;
  onSeekFrame: (frame: number) => void;
  onPreviewAxisFrame?: (frame: number | null) => void;
  onSelectItem: (itemId: string | null) => void;
  onAddTrack: (kind: 'video' | 'audio') => Promise<void>;
  onToggleTrackProp: (trackId: TrackId, prop: 'hidden' | 'muted' | 'locked') => Promise<void>;
  onSplitAtPlayhead: () => Promise<void>;
  onDuplicateSelected: () => Promise<void>;
  onDeleteSelected: () => Promise<void>;
  onUpdateItemTiming: (
    itemId: string,
    patch: {
      track?: TrackId;
      startFrame?: number;
      durationInFrames?: number;
      srcInFrame?: number;
      trimEdge?: 'left' | 'right';
    },
  ) => Promise<void>;
  // Phase 2 optional props
  project?: ProjectDoc;
  selectedIds?: string[];
  onSelectIds?: (ids: string[]) => void;
  activeTool?: TimelineToolMode;
  onActiveToolChange?: (tool: TimelineToolMode) => void;
  onRunTool?: (toolName: string, args: Record<string, unknown>) => Promise<void>;
  onSwitchTimeline?: (timelineId: string) => void;
  timelineNavStack?: string[];
  onEnterSubdraft?: (timelineId: string) => void;
  onExitSubdraft?: () => void;
  onAddAssetToTrack?: (
    assetId: string,
    trackId: string,
    startFrame: number,
    opts?: { srcInFrame?: number; durationInFrames?: number },
  ) => Promise<void>;
  onInsertAudioAtTrack?: (trackId: TrackId, startFrame: number) => Promise<void>;
  onToast?: (msg: string) => void;
  decodeBaseUrl?: string;
  decodeToken?: string;
  onOpenShortcuts?: () => void;
  onOpenTranscriptWorkspace?: () => void;
  onOpenSceneDetect?: () => void;
  onSetAspectRatio?: (ratio: string, fit: 'contain' | 'cover') => Promise<void>;
  canPaste?: boolean;
  canPasteFx?: boolean;
  onCopy?: (anchorId?: string) => void;
  onCut?: (anchorId?: string) => Promise<void> | void;
  onPaste?: () => Promise<void> | void;
  onCopyAttributes?: (anchorId?: string) => void;
  onPasteAttributes?: (anchorId?: string) => Promise<void> | void;
  selectedLibraryAssetId?: string | null;
  onSelectTrack?: (trackId: TrackId) => void;
  markerNoteTriggerSeq?: number;
  previewQualityMode?: 'smooth' | 'original';
  onTogglePreviewQualityMode?: (mode: 'smooth' | 'original') => void;
  selectedCueId?: string | null;
  onSelectCue?: (cueId: string | null) => void;
  selectedTransitionId?: string | null;
  onSelectTransition?: (transitionId: string | null, incomingItemId?: string) => void;
  hasSubSelection?: boolean;
  onPausePlayback?: () => void;
  onApplyEffect?: (assetId: string, targetItemId?: string) => Promise<void>;
  heightPx?: number;
  zoomActionsRef?: {
    current: { zoomIn: () => void; zoomOut: () => void; zoomFit: () => void } | null;
  };
  audioEngine?: AudioPlaybackEngine | null;
  audioMeterVisible?: boolean;
  audioMuted?: boolean;
  onToggleAudioMute?: () => void;
  audioSeekSeq?: number;
  onSwitchAudioMeterDock?: () => void;
}

const EMPTY_SNAP_TARGETS: readonly number[] = [];

interface ProxyControlCapsuleProps {
  activeCount: number;
  readyCount: number;
  qualityMode: 'smooth' | 'original';
  disabled: boolean;
  onToggleMode: () => void;
}

const ProxyControlCapsule = memo(function ProxyControlCapsule({
  activeCount,
  readyCount,
  qualityMode,
  disabled,
  onToggleMode,
}: ProxyControlCapsuleProps) {
  const { tt } = useT();
  const playbackBusy = usePlaybackBusy();
  return (
    <div
      className="zrjd-btn-group zrjd-proxy-capsule"
      role="group"
      data-proxy-capsule="true"
      aria-label={tt('代理控制', 'Proxy Control')}
      title={tt(
        '流畅模式在剪辑时使用轻量化代理，导出成片永远使用原片画质',
        'Smooth mode uses lightweight proxies during editing; exports always use original media',
      )}
      style={{ flexShrink: 0 }}
    >
      <span
        className="zrjd-btn zrjd-btn-sm"
        style={{ cursor: 'default', pointerEvents: 'none', gap: 5 }}
        data-proxy-queue-status={
          playbackBusy && activeCount > 0 ? 'paused' : activeCount > 0 ? 'active' : 'idle'
        }
      >
        <span
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background:
              activeCount > 0
                ? playbackBusy
                  ? 'var(--warn, #f59e0b)'
                  : 'var(--accent, #3b9eff)'
                : readyCount > 0
                  ? 'var(--ok, #22c55e)'
                  : 'var(--text-muted, #94a3b8)',
            flexShrink: 0,
          }}
        />
        <span>
          {activeCount > 0
            ? playbackBusy
              ? tt('代理让路 {n}', 'Proxy Yield {n}', { n: activeCount })
              : tt('代理 {n}', 'Proxy {n}', { n: activeCount })
            : readyCount > 0
              ? tt('代理就绪 {n}', 'Proxy Ready {n}', { n: readyCount })
              : tt('代理', 'Proxy')}
        </span>
      </span>
      <span className="zrjd-btn-group-divider" aria-hidden="true" />
      <button
        type="button"
        className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${qualityMode === 'smooth' ? ' is-active' : ''}`}
        data-proxy-mode-toggle="true"
        aria-pressed={qualityMode === 'smooth'}
        disabled={disabled}
        onClick={onToggleMode}
        title={
          qualityMode === 'smooth'
            ? tt('当前：流畅模式（点击切换原片画质）', 'Current: Smooth mode (click for Original)')
            : tt('当前：原片画质（点击切换流畅模式）', 'Current: Original quality (click for Smooth)')
        }
      >
        {qualityMode === 'smooth' ? tt('流畅', 'Smooth') : tt('原片', 'Original')}
      </button>
    </div>
  );
});

export function TimelinePanel({
  timeline,
  playheadFrame,
  isPlaying = false,
  totalFrames,
  selectedItemId,
  zoomPxPerSec,
  disabled,
  onZoomChange,
  onSeekFrame,
  onPreviewAxisFrame,
  onSelectItem,
  onAddTrack,
  onToggleTrackProp,
  onSplitAtPlayhead,
  onDuplicateSelected,
  onDeleteSelected,
  onUpdateItemTiming,
  project,
  selectedIds: controlledSelectedIds,
  onSelectIds,
  activeTool: controlledTool,
  onActiveToolChange,
  onRunTool,
  onSwitchTimeline,
  timelineNavStack,
  onEnterSubdraft,
  onExitSubdraft,
  onAddAssetToTrack,
  onInsertAudioAtTrack,
  onToast,
  decodeBaseUrl,
  decodeToken,
  onOpenShortcuts,
  onOpenTranscriptWorkspace,
  onOpenSceneDetect,
  onSetAspectRatio,
  canPaste = false,
  canPasteFx = false,
  onCopy,
  onCut,
  onPaste,
  onCopyAttributes,
  onPasteAttributes,
  selectedLibraryAssetId,
  onSelectTrack,
  markerNoteTriggerSeq,
  previewQualityMode: controlledPreviewQualityMode,
  onTogglePreviewQualityMode,
  selectedCueId: controlledSelectedCueId,
  onSelectCue: controlledOnSelectCue,
  selectedTransitionId: controlledSelectedTransitionId,
  onSelectTransition: controlledOnSelectTransition,
  hasSubSelection = false,
  onPausePlayback,
  onApplyEffect,
  heightPx,
  zoomActionsRef,
  audioEngine = null,
  audioMeterVisible = false,
  audioMuted = false,
  onToggleAudioMute,
  audioSeekSeq = 0,
  onSwitchAudioMeterDock,
}: TimelinePanelProps) {
  const { tt } = useT();
  const paneRef = useRef<HTMLElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const coreGroupsRef = useRef<HTMLDivElement | null>(null);
  const zoomBarRef = useRef<HTMLDivElement | null>(null);
  const headersRef = useRef<HTMLDivElement | null>(null);
  const lanesRef = useRef<HTMLDivElement | null>(null);
  const addTrackWrapRef = useRef<HTMLDivElement | null>(null);
  const moreMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const activeWindowDragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activeWindowDragCleanupRef.current?.();
      activeWindowDragCleanupRef.current = null;
    };
  }, []);

  const attachWindowDragListeners = useCallback(
    (
      onMove: (ev: MouseEvent) => void,
      onComplete: () => void | Promise<void>,
      onUnmountCancel?: () => void,
    ) => {
      activeWindowDragCleanupRef.current?.();
      let cleaned = false;
      const removeListeners = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onEnd);
        window.removeEventListener('blur', onEnd);
      };
      const onEnd = () => {
        if (cleaned) return;
        cleaned = true;
        removeListeners();
        if (activeWindowDragCleanupRef.current === unmountCleanup) {
          activeWindowDragCleanupRef.current = null;
        }
        void onComplete();
      };
      const unmountCleanup = () => {
        if (cleaned) return;
        cleaned = true;
        removeListeners();
        if (activeWindowDragCleanupRef.current === unmountCleanup) {
          activeWindowDragCleanupRef.current = null;
        }
        onUnmountCancel?.();
      };
      activeWindowDragCleanupRef.current = unmountCleanup;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onEnd);
      window.addEventListener('blur', onEnd);
    },
    [],
  );

  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [moreMenuPos, setMoreMenuPos] = useState({ left: 0, top: 0 });
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const overflowGroupElsRef = useRef<Record<string, HTMLDivElement | null>>({});
  const overflowWidthsRef = useRef<Record<string, number>>({
    speed: 78,
    smart: 168,
    aspect: 120,
    align: 460,
    proxy: 132,
  });

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (moreMenuWrapRef.current?.contains(target)) return;
      if (target?.closest('[data-tl-more-popover="true"]')) return;
      setMoreMenuOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [moreMenuOpen]);

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    const order = ['speed', 'smart', 'aspect', 'align', 'proxy'] as const;
    const measure = () => {
      for (const k of order) {
        const el = overflowGroupElsRef.current[k];
        if (el && el.offsetParent !== null) {
          const w = el.getBoundingClientRect().width;
          if (w > 10) overflowWidthsRef.current[k] = w;
        }
      }
      const totalW = toolbar.clientWidth;
      const coreW = coreGroupsRef.current?.getBoundingClientRect().width ?? 360;
      const zoomW = zoomBarRef.current?.getBoundingClientRect().width ?? 220;
      const reserveMore = 82;
      let budget = totalW - coreW - zoomW - 32;
      const nextHidden = new Set<string>();
      let used = 0;
      for (let i = 0; i < order.length; i++) {
        const k = order[i]!;
        const w = (overflowWidthsRef.current[k] ?? 120) + 8;
        const needReserve = i < order.length - 1 ? reserveMore : 0;
        if (used + w <= budget - (nextHidden.size > 0 ? reserveMore : 0)) {
          used += w;
        } else {
          // Once one overflows, also check if reserving "More" button pushes previous items out
          nextHidden.add(k);
          for (let j = i + 1; j < order.length; j++) {
            nextHidden.add(order[j]!);
          }
          // Re-check if previous visible items still fit alongside More button
          let reUsed = 0;
          for (let j = 0; j < i; j++) {
            const pk = order[j]!;
            const pw = (overflowWidthsRef.current[pk] ?? 120) + 8;
            if (reUsed + pw <= budget - reserveMore) {
              reUsed += pw;
            } else {
              nextHidden.add(pk);
            }
          }
          void needReserve;
          break;
        }
      }
      setCollapsedGroups((prev) => {
        if (prev.size === nextHidden.size && [...prev].every((x) => nextHidden.has(x))) {
          return prev;
        }
        return nextHidden;
      });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(toolbar);
    return () => ro.disconnect();
  }, [onOpenSceneDetect, onOpenTranscriptWorkspace, onSetAspectRatio]);

  // Tool mode state (select | select-right | select-left | blade | ripple | slip)
  const { keymap } = useShortcuts();
  const [internalTool, setInternalTool] = useState<TimelineToolMode>('select');
  const activeTool = controlledTool ?? internalTool;
  const setActiveTool = useCallback(
    (next: TimelineToolMode) => {
      if (onActiveToolChange) onActiveToolChange(next);
      else setInternalTool(next);
    },
    [onActiveToolChange],
  );
  const isDirectionalSelectTool = activeTool === 'select-right' || activeTool === 'select-left';
  const [isSingleTrackShift, setIsSingleTrackShift] = useState(false);

  useEffect(() => {
    if (!isDirectionalSelectTool) {
      setIsSingleTrackShift(false);
      return;
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Shift') setIsSingleTrackShift(true);
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.key === 'Shift') setIsSingleTrackShift(false);
    };
    const onBlur = () => setIsSingleTrackShift(false);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [isDirectionalSelectTool]);

  // Proxy Control Capsule state (queue status + smooth/original mode)
  const [internalPreviewQualityMode, setInternalPreviewQualityMode] = useState<'smooth' | 'original'>('smooth');
  const effectiveQualityMode = controlledPreviewQualityMode ?? internalPreviewQualityMode;
  const proxyStatusesRef = useRef<Map<string, ProxyStatus>>(new Map());
  const [proxyQueueCounts, setProxyQueueCounts] = useState<{ active: number; ready: number }>({
    active: 0,
    ready: 0,
  });

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.zrjdApi : undefined;
    if (!api) return;
    let alive = true;
    if (!controlledPreviewQualityMode && api.getAppSettings) {
      void api
        .getAppSettings()
        .then((cfg) => {
          if (alive && (cfg?.previewQualityMode === 'original' || cfg?.previewQualityMode === 'smooth')) {
            setInternalPreviewQualityMode(cfg.previewQualityMode);
          }
        })
        .catch(() => {});
    }
    const unsub = api.onProxyUpdated?.((ev) => {
      if (!ev?.assetId) return;
      proxyStatusesRef.current.set(ev.assetId, ev.status);
      let active = 0;
      let ready = 0;
      for (const st of proxyStatusesRef.current.values()) {
        if (st === 'queued' || st === 'probing' || st === 'running') active += 1;
        else if (st === 'ready') ready += 1;
      }
      setProxyQueueCounts({ active, ready });
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, [controlledPreviewQualityMode]);

  const handleToggleProxyQualityMode = useCallback(() => {
    const next: 'smooth' | 'original' = effectiveQualityMode === 'smooth' ? 'original' : 'smooth';
    if (onTogglePreviewQualityMode) {
      onTogglePreviewQualityMode(next);
      return;
    }
    setInternalPreviewQualityMode(next);
    void window.zrjdApi?.updateAppSettings?.({ previewQualityMode: next }).catch(() => {});
  }, [effectiveQualityMode, onTogglePreviewQualityMode]);

  // O(N) Precomputed Timeline Indices
  const timelineIndices = useMemo(
    () => buildTimelineIndices(timeline),
    [
      timeline.linkGroups,
      timeline.items,
      timeline.markers,
      timeline.transitions,
      timeline.trackOrder,
      timeline.itemOrderByTrack,
    ],
  );

  // Multi-selection state (controlled via selectedIds/onSelectIds or fallback)
  const [internalSelectedIds, setInternalSelectedIds] = useState<string[]>([]);
  const effectiveSelectedIds = useMemo(() => {
    if (controlledSelectedIds) return controlledSelectedIds;
    if (internalSelectedIds.length > 0) return internalSelectedIds;
    return selectedItemId ? [selectedItemId] : [];
  }, [controlledSelectedIds, internalSelectedIds, selectedItemId]);
  const effectiveSelectedIdSet = useMemo(
    () => new Set(effectiveSelectedIds),
    [effectiveSelectedIds],
  );

  const selectionAnchorRef = useRef<string | null>(null);
  const effectiveSelectedIdsRef = useRef<string[]>(effectiveSelectedIds);
  effectiveSelectedIdsRef.current = effectiveSelectedIds;

  const commitSelection = useCallback(
    (ids: string[], expandGroup = true) => {
      const unique = expandGroup
        ? expandGroupSelectionFast(timeline, ids, timelineIndices.groupByItemId)
        : [...new Set(ids)];
      const filtered = unique.filter((id) => Boolean(timeline.items[id]));
      effectiveSelectedIdsRef.current = filtered;
      if (onSelectIds) {
        onSelectIds(filtered);
      } else {
        setInternalSelectedIds(filtered);
        onSelectItem(filtered[0] ?? null);
      }
    },
    [onSelectIds, onSelectItem, timeline, timelineIndices.groupByItemId],
  );

  // Selected caption cue (controlled when passed from App, internal fallback otherwise)
  const [internalSelectedCueId, setInternalSelectedCueId] = useState<string | null>(null);
  const selectedCueId =
    controlledSelectedCueId !== undefined ? controlledSelectedCueId : internalSelectedCueId;
  const handleSelectCue = useCallback(
    (cueId: string | null) => {
      if (controlledOnSelectCue) {
        controlledOnSelectCue(cueId);
      } else {
        setInternalSelectedCueId(cueId);
      }
    },
    [controlledOnSelectCue],
  );

  // Target track & default import tracks
  const [selectedTrackId, setSelectedTrackId] = useState<TrackId | null>(
    () => timeline.interaction?.selectedTrackId ?? null,
  );
  useEffect(() => {
    setSelectedTrackId(timeline.interaction?.selectedTrackId ?? null);
  }, [timeline.interaction?.selectedTrackId]);
  const [localDefaultImport, setLocalDefaultImport] = useState<Partial<Record<TrackKind, TrackId>>>(
    () => timeline.interaction?.defaultImportTracks ?? {},
  );
  useEffect(() => {
    if (timeline.interaction?.defaultImportTracks) {
      setLocalDefaultImport(timeline.interaction.defaultImportTracks);
    }
  }, [timeline.interaction?.defaultImportTracks]);

  // Top 4 Timeline Interaction Toggles & Collision Mode
  const readLocalInteractionBool = (tid: string, key: string, fallback: boolean): boolean => {
    try {
      if (typeof localStorage === 'undefined') return fallback;
      const raw = localStorage.getItem(`zrjd.tl.${tid}.${key}`);
      if (raw === '1') return true;
      if (raw === '0') return false;
    } catch {
      // ignore
    }
    return fallback;
  };
  const writeLocalInteraction = (tid: string, key: string, val: string): void => {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(`zrjd.tl.${tid}.${key}`, val);
    } catch {
      // ignore
    }
  };
  const readLocalCollision = (tid: string): DragCollisionMode => {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(`zrjd.tl.${tid}.dragCollisionMode`);
        if (raw === 'forbid' || raw === 'overwrite' || raw === 'ripple') return raw;
      }
    } catch {
      // ignore
    }
    return 'forbid';
  };

  const [snapping, setSnapping] = useState<boolean>(timeline.interaction?.snapping !== false);
  const [mainTrackMagnet, setMainTrackMagnet] = useState<boolean>(
    timeline.interaction?.mainTrackMagnet ??
      timeline.interaction?.magnet ??
      readLocalInteractionBool(timeline.id, 'mainTrackMagnet', false),
  );
  const [linkage, setLinkage] = useState<boolean>(timeline.interaction?.linkage ?? true);
  const [previewAxis, setPreviewAxis] = useState<boolean>(
    timeline.interaction?.previewAxis ?? readLocalInteractionBool(timeline.id, 'previewAxis', false),
  );
  const [dragCollisionMode, setDragCollisionMode] = useState<DragCollisionMode>(
    timeline.interaction?.dragCollisionMode ?? readLocalCollision(timeline.id),
  );

  useEffect(() => {
    if (typeof timeline.interaction?.snapping === 'boolean') {
      setSnapping(timeline.interaction.snapping);
    }
  }, [timeline.interaction?.snapping]);
  useEffect(() => {
    const persisted = timeline.interaction?.mainTrackMagnet ?? timeline.interaction?.magnet;
    if (typeof persisted === 'boolean') {
      setMainTrackMagnet(persisted);
    }
  }, [timeline.interaction?.mainTrackMagnet, timeline.interaction?.magnet]);
  useEffect(() => {
    if (typeof timeline.interaction?.linkage === 'boolean') {
      setLinkage(timeline.interaction.linkage);
    }
  }, [timeline.interaction?.linkage]);
  useEffect(() => {
    if (typeof timeline.interaction?.previewAxis === 'boolean') {
      setPreviewAxis(timeline.interaction.previewAxis);
    }
  }, [timeline.interaction?.previewAxis]);
  useEffect(() => {
    if (timeline.interaction?.dragCollisionMode) {
      setDragCollisionMode(timeline.interaction.dragCollisionMode);
    }
  }, [timeline.interaction?.dragCollisionMode]);

  // Custom track heights fallback
  const [customHeights, setCustomHeights] = useState<Record<string, number>>({});

  // Add-track dropdown state
  const [addTrackOpen, setAddTrackOpen] = useState(false);
  const [addTrackPos, setAddTrackPos] = useState({ left: 0, top: 0 });
  useEffect(() => {
    if (!addTrackOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!addTrackWrapRef.current?.contains(e.target as Node)) setAddTrackOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [addTrackOpen]);

  // Track inline rename
  const [renamingTrackId, setRenamingTrackId] = useState<TrackId | null>(null);
  const [renameTrackText, setRenameTrackText] = useState('');
  const trackRenameComposingRef = useRef(false);

  // Track delete confirmation
  const [deleteConfirmTrack, setDeleteConfirmTrack] = useState<{
    trackId: string;
    trackName: string;
    itemCount: number;
  } | null>(null);

  // Context menus & marker popover
  const [trackMenu, setTrackMenu] = useState<{ trackId: TrackId; x: number; y: number } | null>(null);
  const [clipMenu, setClipMenu] = useState<{ item: TimelineItem; x: number; y: number } | null>(null);
  const [transitionMenu, setTransitionMenu] = useState<{
    transition: TransitionItem;
    x: number;
    y: number;
  } | null>(null);
  const [internalSelectedTransitionId, setSelectedTransitionId] = useState<string | null>(null);
  const effectiveSelectedTransitionId =
    controlledSelectedTransitionId !== undefined
      ? controlledSelectedTransitionId
      : internalSelectedTransitionId;
  const handleSelectTransition = useCallback(
    (transitionId: string | null, incomingItemId?: string) => {
      if (controlledOnSelectTransition) {
        controlledOnSelectTransition(transitionId, incomingItemId);
      } else {
        setSelectedTransitionId(transitionId);
        if (incomingItemId) commitSelection([incomingItemId]);
      }
    },
    [commitSelection, controlledOnSelectTransition],
  );
  const [markerPopover, setMarkerPopover] = useState<{
    marker: Marker;
    x: number;
    y: number;
  } | null>(null);

  // Drag / Marquee / Snap / Slip / Drop states
  const [dragPreview, setDragPreview] = useState<DragPreviewState | null>(null);
  const [slipPreview, setSlipPreview] = useState<{
    item: TimelineItem;
    srcInFrame: number;
    sourceOutFrame: number;
    appliedDeltaFrames: number;
    clamped: boolean;
  } | null>(null);
  const [snapGuideFrame, setSnapGuideFrame] = useState<number | null>(null);
  const [marqueeBox, setMarqueeBox] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const [dropHoverTrackId, setDropHoverTrackId] = useState<TrackId | null>(null);
  const [forbiddenDropState, setForbiddenDropState] = useState<ForbiddenDropState | null>(null);
  const [altDropClipId, setAltDropClipId] = useState<string | null>(null);
  const [previewAxisHoverFrame, setPreviewAxisHoverFrame] = useState<number | null>(null);
  const [trimTooltip, setTrimTooltip] = useState<{
    side: 'left' | 'right' | 'seam';
    startFrame: number;
    durationInFrames: number;
    rightDurationInFrames?: number;
    deltaFrames: number;
    atLimit?: boolean;
    clientX: number;
    clientY: number;
  } | null>(null);
  const [fadeDragPreview, setFadeDragPreview] = useState<FadeDragPreviewState | null>(null);
  const [volumeDragPreview, setVolumeDragPreview] = useState<VolumeDragPreviewState | null>(null);

  const dragRafRef = useRef<number | null>(null);
  const marqueeRafRef = useRef<number | null>(null);
  const scrubRafRef = useRef<number | null>(null);
  const zoomRafRef = useRef<number | null>(null);
  const pendingZoomRef = useRef<{
    targetZoom: number;
    anchor: TimelineZoomAnchor;
  } | null>(null);
  const zoomSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markZoomActivity = useCallback(() => {
    setPlaybackActivity({ zooming: true });
    if (zoomSettleTimerRef.current !== null) clearTimeout(zoomSettleTimerRef.current);
    zoomSettleTimerRef.current = setTimeout(() => {
      zoomSettleTimerRef.current = null;
      setPlaybackActivity({ zooming: false });
    }, 100);
  }, []);
  const previewAxisLastEmitRef = useRef<number>(0);
  const previewAxisTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewAxisLatestRef = useRef<number | null>(null);
  const isScrubbingRulerRef = useRef(false);
  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
      if (marqueeRafRef.current !== null) cancelAnimationFrame(marqueeRafRef.current);
      if (scrubRafRef.current !== null) cancelAnimationFrame(scrubRafRef.current);
      if (zoomRafRef.current !== null) cancelAnimationFrame(zoomRafRef.current);
      if (zoomSettleTimerRef.current !== null) clearTimeout(zoomSettleTimerRef.current);
      if (previewAxisTimerRef.current !== null) clearTimeout(previewAxisTimerRef.current);
      setPlaybackActivity({ scrubbing: false, zooming: false });
    };
  }, []);

  const emitPreviewAxisFrame = useCallback(
    (frame: number | null) => {
      if (frame === null) {
        if (previewAxisTimerRef.current !== null) {
          clearTimeout(previewAxisTimerRef.current);
          previewAxisTimerRef.current = null;
        }
        previewAxisLatestRef.current = null;
        setPreviewAxisHoverFrame(null);
        onPreviewAxisFrame?.(null);
        return;
      }
      const clamped = Math.max(0, Math.min(Math.max(0, totalFrames - 1), Math.round(frame)));
      setPreviewAxisHoverFrame(clamped);
      previewAxisLatestRef.current = clamped;
      const now = performance.now();
      const elapsed = now - previewAxisLastEmitRef.current;
      if (elapsed >= 34) {
        if (previewAxisTimerRef.current !== null) {
          clearTimeout(previewAxisTimerRef.current);
          previewAxisTimerRef.current = null;
        }
        previewAxisLastEmitRef.current = now;
        onPreviewAxisFrame?.(clamped);
      } else if (previewAxisTimerRef.current === null) {
        previewAxisTimerRef.current = setTimeout(() => {
          previewAxisTimerRef.current = null;
          previewAxisLastEmitRef.current = performance.now();
          onPreviewAxisFrame?.(previewAxisLatestRef.current);
        }, Math.max(1, 34 - elapsed));
      }
    },
    [onPreviewAxisFrame, totalFrames],
  );

  useEffect(() => {
    if (!previewAxis || isPlaying || dragPreview || slipPreview || fadeDragPreview || volumeDragPreview) {
      emitPreviewAxisFrame(null);
    }
  }, [dragPreview, emitPreviewAxisFrame, fadeDragPreview, isPlaying, previewAxis, slipPreview, volumeDragPreview]);

  const fps = Math.max(1, timeline.fps);
  const pxPerFrame = zoomPxPerSec / fps;
  const minTimelineFrames = Math.max(totalFrames + fps * 10, fps * 30);
  const laneWidthPx = Math.max(900, Math.round(minTimelineFrames * pxPerFrame));
  const playheadFrameRef = useRef(playheadFrame ?? getStorePlayheadFrame());
  if (playheadFrame !== undefined) {
    playheadFrameRef.current = playheadFrame;
  }
  useEffect(() => {
    if (playheadFrame !== undefined) {
      playheadFrameRef.current = playheadFrame;
      return;
    }
    playheadFrameRef.current = getStorePlayheadFrame();
    return subscribePlayhead(() => {
      playheadFrameRef.current = getStorePlayheadFrame();
    });
  }, [playheadFrame]);
  const getPlayheadFrameLive = useCallback(
    () => (playheadFrame !== undefined ? playheadFrame : getStorePlayheadFrame()),
    [playheadFrame],
  );
  const playheadScrollSyncRef = useRef<((scrollLeft?: number) => void) | null>(null);
  const pxPerFrameRef = useRef(pxPerFrame);
  pxPerFrameRef.current = pxPerFrame;
  const zoomPxPerSecRef = useRef(zoomPxPerSec);
  zoomPxPerSecRef.current = zoomPxPerSec;
  const fpsRef = useRef(fps);
  fpsRef.current = fps;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const prevZoomPxPerSecRef = useRef(zoomPxPerSec);
  const prevFpsRef = useRef(fps);
  const lastKnownScrollLeftRef = useRef(0);
  const queuedZoomTargetRef = useRef<number | null>(null);
  const pendingScrollAnchorRef = useRef<
    { kind: 'anchor'; anchor: TimelineZoomAnchor } | { kind: 'fit-zero' } | null
  >(null);
  const playheadAnchorSessionRef = useRef<{
    anchor: TimelineZoomAnchor;
    lastAt: number;
  } | null>(null);
  const userScrolledDuringPlayRef = useRef(false);
  const lastProgramScrollAtRef = useRef(0);
  const prevIsPlayingRef = useRef(isPlaying);
  const prevPlayheadForScrollRef = useRef(playheadFrame ?? getStorePlayheadFrame());
  const lanesClientWidthRef = useRef(0);

  // Align horizontal scroll to restored playhead when opening a project or switching timelines
  useLayoutEffect(() => {
    const frame = playheadFrame !== undefined ? playheadFrame : getStorePlayheadFrame();
    playheadFrameRef.current = frame;
    const curPxPerFrame = pxPerFrameRef.current;
    const alignScroll = (): boolean => {
      const el = lanesRef.current;
      if (!el) return false;
      const viewW = el.clientWidth || lanesClientWidthRef.current;
      if (!(viewW > 0)) return false;
      lastProgramScrollAtRef.current = performance.now();
      if (frame > 0) {
        const playheadPx = frame * curPxPerFrame;
        const maxScrollLeft = Math.max(0, el.scrollWidth - viewW);
        const target = Math.max(0, Math.min(maxScrollLeft, Math.round(playheadPx - viewW * 0.35)));
        el.scrollLeft = target;
      } else {
        el.scrollLeft = 0;
      }
      lastKnownScrollLeftRef.current = el.scrollLeft;
      prevPlayheadForScrollRef.current = frame;
      playheadAnchorSessionRef.current = null;
      userScrolledDuringPlayRef.current = false;
      playheadScrollSyncRef.current?.(lastKnownScrollLeftRef.current);
      return true;
    };

    if (alignScroll()) return;
    const rafId = requestAnimationFrame(() => {
      alignScroll();
    });
    return () => cancelAnimationFrame(rafId);
  }, [project?.id, timeline.id]);

  useEffect(() => {
    const el = lanesRef.current;
    if (!el) return;
    lanesClientWidthRef.current = el.clientWidth;
    lastKnownScrollLeftRef.current = el.scrollLeft;
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === el) {
          lanesClientWidthRef.current = entry.contentRect.width;
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleLanesScroll = useCallback(() => {
    const el = lanesRef.current;
    if (!el) return;
    lastKnownScrollLeftRef.current = el.scrollLeft;
    if (performance.now() - lastProgramScrollAtRef.current < 150) return;
    playheadAnchorSessionRef.current = null;
    if (!isPlayingRef.current) return;
    const playheadPx = playheadFrameRef.current * pxPerFrameRef.current;
    const viewW = lanesClientWidthRef.current || el.clientWidth;
    const visible = playheadPx >= el.scrollLeft && playheadPx <= el.scrollLeft + viewW;
    userScrolledDuringPlayRef.current = !visible;
  }, []);

  // Synchronous scrollLeft sync after zoom/fps changes so there is no 1-frame flash or drift
  useLayoutEffect(() => {
    const prevZoom = prevZoomPxPerSecRef.current;
    const prevFps = prevFpsRef.current;
    prevZoomPxPerSecRef.current = zoomPxPerSec;
    prevFpsRef.current = fps;
    queuedZoomTargetRef.current = null;

    if (Math.abs(zoomPxPerSec - prevZoom) < 1e-6 && fps === prevFps) return;
    const req = pendingScrollAnchorRef.current;
    pendingScrollAnchorRef.current = null;

    const el = lanesRef.current;
    if (!el) return;

    if (req?.kind === 'fit-zero') {
      lastProgramScrollAtRef.current = performance.now();
      el.scrollLeft = 0;
      lastKnownScrollLeftRef.current = 0;
      playheadScrollSyncRef.current?.(0);
      return;
    }

    const viewW = lanesClientWidthRef.current || el.clientWidth || 1000;
    const anchor =
      req?.kind === 'anchor'
        ? req.anchor
        : computePlayheadZoomAnchor(
            playheadFrameRef.current,
            lastKnownScrollLeftRef.current,
            viewW,
            prevZoom / Math.max(1, prevFps),
          );
    const nextPxPerFrame = zoomPxPerSec / fps;
    const maxScrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
    const nextScrollLeft = computeAnchoredScrollLeft(anchor, nextPxPerFrame, maxScrollLeft);
    lastProgramScrollAtRef.current = performance.now();
    el.scrollLeft = nextScrollLeft;
    lastKnownScrollLeftRef.current = el.scrollLeft;
    playheadScrollSyncRef.current?.(lastKnownScrollLeftRef.current);

    if (isPlayingRef.current && anchor.source === 'cursor') {
      const playheadPx = playheadFrameRef.current * nextPxPerFrame;
      if (playheadPx < el.scrollLeft || playheadPx > el.scrollLeft + viewW) {
        userScrolledDuringPlayRef.current = true;
      }
    }
  }, [zoomPxPerSec, fps]);

  const applyPlayheadAnchoredZoom = useCallback(
    (nextZoomRaw: number) => {
      const nextZoom = clampTimelineZoom(nextZoomRaw);
      const baseZoom = queuedZoomTargetRef.current ?? zoomPxPerSecRef.current;
      if (Math.abs(nextZoom - baseZoom) < 1e-5) return;

      const el = lanesRef.current;
      const viewW = el ? lanesClientWidthRef.current || el.clientWidth || 1000 : 1000;
      const scrollLeft = lastKnownScrollLeftRef.current;
      const now = performance.now();
      const session = playheadAnchorSessionRef.current;
      let anchor: TimelineZoomAnchor;
      if (
        session &&
        now - session.lastAt < 400 &&
        session.anchor.anchorFrame === playheadFrameRef.current
      ) {
        anchor = session.anchor;
        session.lastAt = now;
      } else {
        anchor = computePlayheadZoomAnchor(
          playheadFrameRef.current,
          scrollLeft,
          viewW,
          pxPerFrameRef.current,
        );
        playheadAnchorSessionRef.current = { anchor, lastAt: now };
      }

      pendingScrollAnchorRef.current = { kind: 'anchor', anchor };
      queuedZoomTargetRef.current = nextZoom;
      markZoomActivity();
      onZoomChange(nextZoom);
    },
    [markZoomActivity, onZoomChange],
  );

  // Page-follow playback + auto-locate when jumping outside viewport (imperative store subscription, zero React re-renders)
  const syncAutoScrollFollow = useCallback((nextFrame: number) => {
    const el = lanesRef.current;
    const wasPlaying = prevIsPlayingRef.current;
    const prevFrame = prevPlayheadForScrollRef.current;
    const curIsPlaying = isPlayingRef.current;
    prevIsPlayingRef.current = curIsPlaying;
    prevPlayheadForScrollRef.current = nextFrame;
    if (!el) return;
    if (curIsPlaying === wasPlaying && nextFrame === prevFrame) return;

    const viewW = lanesClientWidthRef.current || el.clientWidth;
    if (viewW <= 0) return;
    const playheadPx = nextFrame * pxPerFrameRef.current;
    // Read cached scrollLeft to avoid forcing a synchronous DOM layout reflow on every playback frame.
    const leftEdge = lastKnownScrollLeftRef.current;
    const rightEdge = leftEdge + Math.max(40, viewW - 24);

    if (curIsPlaying) {
      if (isScrubbingRulerRef.current) return;
      if (!wasPlaying) {
        userScrolledDuringPlayRef.current = false;
        if (playheadPx < leftEdge || playheadPx >= rightEdge) {
          lastProgramScrollAtRef.current = performance.now();
          el.scrollLeft = Math.max(0, playheadPx - 24);
          lastKnownScrollLeftRef.current = el.scrollLeft;
          playheadAnchorSessionRef.current = null;
          playheadScrollSyncRef.current?.(lastKnownScrollLeftRef.current);
        }
        return;
      }
      if (userScrolledDuringPlayRef.current) {
        if (playheadPx >= leftEdge && playheadPx <= leftEdge + viewW) {
          userScrolledDuringPlayRef.current = false;
        } else {
          return;
        }
      }
      if (playheadPx >= rightEdge || playheadPx < leftEdge) {
        lastProgramScrollAtRef.current = performance.now();
        const movingLeft = nextFrame < prevFrame && playheadPx < leftEdge;
        el.scrollLeft = movingLeft
          ? Math.max(0, playheadPx - Math.max(24, viewW - 48))
          : Math.max(0, playheadPx - 24);
        lastKnownScrollLeftRef.current = el.scrollLeft;
        playheadAnchorSessionRef.current = null;
        playheadScrollSyncRef.current?.(lastKnownScrollLeftRef.current);
      }
      return;
    }

    userScrolledDuringPlayRef.current = false;
    if (!isScrubbingRulerRef.current && Math.abs(nextFrame - prevFrame) > 1) {
      if (playheadPx < leftEdge || playheadPx > leftEdge + viewW - 12) {
        lastProgramScrollAtRef.current = performance.now();
        el.scrollLeft = Math.max(0, playheadPx - Math.min(80, viewW * 0.25));
        lastKnownScrollLeftRef.current = el.scrollLeft;
        playheadAnchorSessionRef.current = null;
        playheadScrollSyncRef.current?.(lastKnownScrollLeftRef.current);
      }
    }
  }, []);

  useEffect(() => {
    if (playheadFrame !== undefined) {
      syncAutoScrollFollow(playheadFrame);
      return;
    }
    syncAutoScrollFollow(getStorePlayheadFrame());
    return subscribePlayhead(() => {
      syncAutoScrollFollow(getStorePlayheadFrame());
    });
  }, [isPlaying, playheadFrame, pxPerFrame, syncAutoScrollFollow]);

  const notify = useCallback(
    (msg: string) => {
      onToast?.(msg);
    },
    [onToast],
  );

  const runTool = useCallback(
    async (toolName: string, args: Record<string, unknown>): Promise<boolean> => {
      if (!onRunTool) return false;
      try {
        await onRunTool(toolName, args);
        return true;
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [notify, onRunTool],
  );

  const kindLabel = useCallback(
    (kind: string): string => {
      switch (kind) {
        case 'video':
          return tt('视频', 'Video');
        case 'image':
          return tt('图片', 'Image');
        case 'gif':
          return tt('动图', 'GIF');
        case 'svg':
          return tt('矢量', 'Vector');
        case 'audio':
          return tt('音频', 'Audio');
        case 'text':
          return tt('文字', 'Text');
        case 'solid':
          return tt('底板', 'Backdrop');
        case 'shape':
          return tt('图形', 'Shape');
        case 'motion-graphic':
          return tt('科普卡', 'Card');
        case 'camera':
          return tt('镜头', 'Camera');
        case 'mosaic':
          return tt('马赛克', 'Mosaic');
        case 'sequence':
          return tt('复合片段', 'Compound');
        case 'captions':
          return tt('字幕', 'Captions');
        default:
          return kind;
      }
    },
    [tt],
  );

  const frameFromClientX = useCallback((clientX: number): number => {
    const el = lanesRef.current;
    if (!el) return playheadFrameRef.current;
    const rect = el.getBoundingClientRect();
    const x = Math.max(0, clientX - rect.left + el.scrollLeft);
    return Math.max(0, Math.round(x / pxPerFrameRef.current));
  }, []);

  // Track geometry for hit-testing Y coordinate -> trackId (plus O(1) lookup map)
  const trackRowLayout = useMemo(() => {
    const rows: Array<{ trackId: TrackId; top: number; height: number; bottom: number }> = [];
    const byId = new Map<TrackId, { trackId: TrackId; top: number; height: number; bottom: number }>();
    // Ruler = 26px (no top auto-create drop zone)
    let y = 26;
    for (const trackId of timeline.trackOrder) {
      const h = customHeights[trackId] ?? getTrackHeightPx(timeline, trackId);
      const row = { trackId, top: y, height: h, bottom: y + h };
      rows.push(row);
      byId.set(trackId, row);
      y += h;
    }
    return { rows, byId, totalBottom: y };
  }, [customHeights, timeline]);

  const trackFromClientY = useCallback(
    (clientY: number): { trackId: TrackId | null } => {
      const el = lanesRef.current;
      if (!el) return { trackId: null };
      const rect = el.getBoundingClientRect();
      const relY = clientY - rect.top + el.scrollTop;
      if (relY < 26) return { trackId: null };
      for (const r of trackRowLayout.rows) {
        if (relY >= r.top && relY < r.bottom) return { trackId: r.trackId };
      }
      return { trackId: null };
    },
    [trackRowLayout],
  );

  const hasCaptionTrack = useMemo(
    () => timeline.trackOrder.some((id) => trackKindOfTimeline(timeline, id) === 'caption'),
    [timeline],
  );

  // Snap targets memoized ONLY when caption track exists, and WITHOUT playheadFrame
  const dragExcludedKey = useMemo(
    () => (dragPreview ? Object.keys(dragPreview.overrides).join(',') : ''),
    [dragPreview],
  );

  const baseSnapTargets = useMemo(() => {
    if (!hasCaptionTrack) return EMPTY_SNAP_TARGETS;
    const excluded = new Set<string>(dragExcludedKey ? dragExcludedKey.split(',') : []);
    return collectSnapTargets(timeline, excluded, 0, timeline.markers);
  }, [dragExcludedKey, hasCaptionTrack, timeline.items, timeline.markers]);

  const getPlayheadFrame = useCallback(() => playheadFrameRef.current, []);

  // ── Ruler Scrub (rAF-throttled) ──
  const handleRulerMouseDownImpl = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.zrjd-marker-pin, .zrjd-marker-range-bar')) return;
    onPausePlayback?.();
    isScrubbingRulerRef.current = true;
    emitPreviewAxisFrame(null);
    setPlaybackActivity({ scrubbing: true });
    let lastFrame = frameFromClientX(e.clientX);
    onSeekFrame(lastFrame);
    const onMove = (ev: MouseEvent) => {
      if (scrubRafRef.current !== null) cancelAnimationFrame(scrubRafRef.current);
      const cx = ev.clientX;
      scrubRafRef.current = requestAnimationFrame(() => {
        scrubRafRef.current = null;
        const nextFrame = frameFromClientX(cx);
        if (nextFrame !== lastFrame) {
          lastFrame = nextFrame;
          onSeekFrame(nextFrame);
        }
      });
    };
    const onUp = () => {
      if (scrubRafRef.current !== null) {
        cancelAnimationFrame(scrubRafRef.current);
        scrubRafRef.current = null;
      }
      isScrubbingRulerRef.current = false;
      setPlaybackActivity({ scrubbing: false });
    };
    attachWindowDragListeners(onMove, onUp, onUp);
  };

  // ── Explicit Separation: rAF-coalesced Ctrl+Wheel Zoom & Shift+Wheel Horizontal Scroll ──
  const handleLanesWheelImpl = (e: WheelEvent) => {
    const el = lanesRef.current;
    if (!el) return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (e.deltaY === 0) return;
      const now = performance.now();
      if (!pendingZoomRef.current) {
        const session = playheadAnchorSessionRef.current;
        let anchor: TimelineZoomAnchor;
        let baseZoom: number;
        if (
          session &&
          now - session.lastAt < 400 &&
          session.anchor.anchorFrame === playheadFrameRef.current
        ) {
          anchor = session.anchor;
          baseZoom = queuedZoomTargetRef.current ?? zoomPxPerSecRef.current;
          session.lastAt = now;
        } else {
          const rect = el.getBoundingClientRect();
          const viewW = lanesClientWidthRef.current || el.clientWidth || rect.width || 1000;
          anchor = computePlayheadZoomAnchor(
            playheadFrameRef.current,
            el.scrollLeft,
            viewW,
            pxPerFrameRef.current,
          );
          playheadAnchorSessionRef.current = { anchor, lastAt: now };
          baseZoom = queuedZoomTargetRef.current ?? zoomPxPerSecRef.current;
        }
        pendingZoomRef.current = {
          targetZoom: baseZoom,
          anchor,
        };
      } else if (playheadAnchorSessionRef.current) {
        playheadAnchorSessionRef.current.lastAt = now;
      }
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      pendingZoomRef.current.targetZoom = clampTimelineZoom(
        pendingZoomRef.current.targetZoom * factor,
      );
      if (zoomRafRef.current === null) {
        zoomRafRef.current = requestAnimationFrame(() => {
          zoomRafRef.current = null;
          const pending = pendingZoomRef.current;
          pendingZoomRef.current = null;
          if (!pending) return;
          if (Math.abs(pending.targetZoom - zoomPxPerSecRef.current) < 1e-5) return;
          pendingScrollAnchorRef.current = { kind: 'anchor', anchor: pending.anchor };
          queuedZoomTargetRef.current = pending.targetZoom;
          markZoomActivity();
          onZoomChange(pending.targetZoom);
        });
      }
      return;
    }
    if (e.shiftKey) {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (delta !== 0 && el.scrollWidth > el.clientWidth) {
        e.preventDefault();
        el.scrollLeft = Math.max(0, el.scrollLeft + delta);
        lastKnownScrollLeftRef.current = el.scrollLeft;
        playheadAnchorSessionRef.current = null;
      }
      return;
    }
  };

  // ── Fit Timeline to Viewport (Shift+Z) ──
  const fitTimelineToViewport = useCallback(() => {
    const el = lanesRef.current;
    const vw = el?.clientWidth ?? 1000;
    const durSec = Math.max(5, totalFrames / fpsRef.current);
    const targetZoom = clampTimelineZoom((vw * 0.88) / durSec);
    playheadAnchorSessionRef.current = null;
    pendingZoomRef.current = null;
    if (Math.abs(targetZoom - zoomPxPerSecRef.current) < 1e-6) {
      if (el) {
        lastProgramScrollAtRef.current = performance.now();
        el.scrollLeft = 0;
        lastKnownScrollLeftRef.current = 0;
      }
      return;
    }
    pendingScrollAnchorRef.current = { kind: 'fit-zero' };
    queuedZoomTargetRef.current = targetZoom;
    onZoomChange(targetZoom);
  }, [onZoomChange, totalFrames]);

  useEffect(() => {
    if (!zoomActionsRef) return;
    zoomActionsRef.current = {
      zoomIn: () =>
        applyPlayheadAnchoredZoom(
          (queuedZoomTargetRef.current ?? zoomPxPerSecRef.current) * 1.25,
        ),
      zoomOut: () =>
        applyPlayheadAnchoredZoom(
          (queuedZoomTargetRef.current ?? zoomPxPerSecRef.current) / 1.25,
        ),
      zoomFit: fitTimelineToViewport,
    };
    return () => {
      zoomActionsRef.current = null;
    };
  }, [applyPlayheadAnchoredZoom, fitTimelineToViewport, zoomActionsRef]);

  // ── Track Actions ──
  const handleCreateTrackImpl = async (
    kind: TrackKind,
    visualRole?: 'text' | 'effect',
    name?: string,
  ) => {
    setAddTrackOpen(false);
    if (disabled) return;
    if (onRunTool) {
      await runTool('edit_track', {
        action: 'create',
        kind,
        ...(visualRole ? { visualRole } : {}),
        ...(name ? { name } : {}),
      });
    } else {
      await onAddTrack(kind === 'audio' ? 'audio' : 'video');
    }
  };

  const handleRequestDeleteTrack = (trackId: TrackId) => {
    const plan = computeTrackDeletePlan(timeline, trackId);
    if (plan.blockedReason === 'main-track') {
      notify(tt('主视频轨受保护，无法删除', 'Main video track is protected and cannot be deleted'));
      return;
    }
    if (plan.blockedReason === 'last-video') {
      notify(tt('至少需要保留一条视频轨道，无法删除', 'At least one video track must remain'));
      return;
    }
    if (plan.blockedReason === 'locked') {
      notify(tt('轨道已锁定，请先解锁后再删除', 'Track is locked; unlock it before deleting'));
      return;
    }
    const trackName = timeline.tracks[trackId]?.name ?? trackId;
    if (plan.requiresConfirmation) {
      setDeleteConfirmTrack({ trackId, trackName, itemCount: plan.itemCount });
      return;
    }
    void runTool('edit_track', { action: 'delete', trackId, cascade: true });
  };

  const handleSetDefaultImportTrack = (trackId: TrackId) => {
    const kind = trackKindOfTimeline(timeline, trackId);
    setLocalDefaultImport((prev) => ({ ...prev, [kind]: trackId }));
    if (onRunTool) {
      void runTool('edit_track', {
        action: 'set_default_import',
        trackId,
        defaultFor: kind,
      });
    }
    notify(
      tt('已将「{name}」设为默认导入轨道', 'Set "{name}" as default import track', {
        name: timeline.tracks[trackId]?.name ?? trackId,
      }),
    );
  };

  // ── Clip Batch Actions ──
  const getBatchIdsFor = useCallback(
    (anchorId?: string): string[] => {
      const base =
        anchorId && !effectiveSelectedIdSet.has(anchorId)
          ? [anchorId]
          : effectiveSelectedIds.length > 0
            ? effectiveSelectedIds
            : anchorId
              ? [anchorId]
              : [];
      return expandGroupSelectionFast(timeline, base, timelineIndices.groupByItemId).filter(
        (id) => timeline.items[id] && !timeline.tracks[timeline.items[id]!.track]?.locked,
      );
    },
    [effectiveSelectedIdSet, effectiveSelectedIds, timeline, timelineIndices.groupByItemId],
  );

  const handleDeleteBatch = useCallback(
    async (ids: string[], ripple: boolean) => {
      if (disabled || ids.length === 0) return;
      const mainId = getMainTrackId(timeline);
      const expanded = new Set(ids);
      if (linkage && !ripple && !mainTrackMagnet) {
        for (const id of ids) {
          const it = timeline.items[id];
          if (it && it.track === mainId) {
            const followers = timelineIndices.followersByMainClipId.get(it.id);
            if (followers) {
              for (const other of followers) {
                if (!timeline.tracks[other.track]?.locked) {
                  expanded.add(other.id);
                }
              }
            }
          }
        }
      } else if ((ripple || mainTrackMagnet) && linkage) {
        for (const id of [...expanded]) {
          const it = timeline.items[id];
          if (it?.mainClipId && expanded.has(it.mainClipId)) {
            expanded.delete(id);
          }
        }
      }
      const targetIds = [...expanded];
      if (onRunTool) {
        await runTool('edit_item', {
          deletes: targetIds.map((itemId) => ({
            itemId,
            ripple: ripple || (mainTrackMagnet && timeline.items[itemId]?.track === mainId),
          })),
        });
        commitSelection([]);
      } else if (targetIds.length === 1 && !ripple) {
        await onDeleteSelected();
      }
    },
    [
      commitSelection,
      disabled,
      linkage,
      mainTrackMagnet,
      onDeleteSelected,
      onRunTool,
      runTool,
      timeline,
      timelineIndices.followersByMainClipId,
    ],
  );

  const handleTrimEdgeToPlayhead = useCallback(
    async (side: 'left' | 'right', anchorId?: string) => {
      if (disabled) return;
      const curPlayhead = getPlayheadFrameLive();
      const targetId = anchorId ?? effectiveSelectedIds[0];
      const item = targetId
        ? timeline.items[targetId]
        : Object.values(timeline.items).find(
            (it) =>
              curPlayhead > it.startFrame &&
              curPlayhead < it.startFrame + it.durationInFrames &&
              !timeline.tracks[it.track]?.locked,
          );
      if (!item) return;
      if (timeline.tracks[item.track]?.locked) {
        notify(tt('轨道已锁定，无法裁剪', 'Track is locked'));
        return;
      }
      const end = item.startFrame + item.durationInFrames;
      if (curPlayhead <= item.startFrame || curPlayhead >= end) {
        notify(tt('请先将播放头移动到片段内部', 'Move playhead inside the clip first'));
        return;
      }
      const isMain = item.track === getMainTrackId(timeline);
      const shouldRipple = mainTrackMagnet && isMain;
      if (onRunTool) {
        await runTool('edit_timeline_ops', {
          action: side === 'left' ? 'trim_left' : 'trim_right',
          itemId: item.id,
          atFrame: curPlayhead,
          ripple: shouldRipple,
        });
        return;
      }
      if (side === 'left') {
        const nextDur = end - curPlayhead;
        await onUpdateItemTiming(item.id, { startFrame: curPlayhead, durationInFrames: nextDur });
      } else {
        const nextDur = curPlayhead - item.startFrame;
        await onUpdateItemTiming(item.id, { durationInFrames: nextDur });
      }
    },
    [disabled, effectiveSelectedIds, getPlayheadFrameLive, mainTrackMagnet, notify, onRunTool, onUpdateItemTiming, runTool, timeline, tt],
  );

  const handleGroupSelection = useCallback(
    async (ungroup: boolean) => {
      if (disabled || !onRunTool) return;
      const ids = getBatchIdsFor();
      if (ids.length === 0) return;
      if (!ungroup && ids.length < 2) {
        notify(tt('请先选中至少 2 个片段再成组', 'Select at least 2 clips to group'));
        return;
      }
      await runTool('edit_timeline_ops', {
        action: ungroup ? 'ungroup' : 'group',
        itemIds: ids,
      });
    },
    [disabled, getBatchIdsFor, notify, onRunTool, runTool, tt],
  );

  const handlePackCompound = useCallback(async () => {
    if (disabled || !onRunTool) return;
    const ids = getBatchIdsFor();
    if (ids.length === 0) return;
    await runTool('manage_timelines', {
      action: 'pack_compound',
      itemIds: ids,
      name: tt('复合片段', 'Compound Clip'),
    });
    commitSelection([]);
  }, [commitSelection, disabled, getBatchIdsFor, onRunTool, runTool, tt]);

  const handleAddMarker = useCallback(
    async (openEditor: boolean) => {
      if (disabled || !onRunTool) return;
      const frame = Math.max(0, Math.round(getPlayheadFrameLive()));
      await runTool('manage_markers', {
        action: 'create',
        fromFrame: frame,
        durationFrames: 0,
        color: 'yellow',
        note: tt('标记', 'Marker'),
      });
      if (openEditor) {
        const rect = paneRef.current?.getBoundingClientRect();
        const placeholder: Marker = {
          id: `mk-pending-${frame}`,
          scope: 'project',
          fromFrame: frame,
          durationFrames: 0,
          color: 'yellow',
          note: tt('标记', 'Marker'),
        };
        setMarkerPopover({
          marker: placeholder,
          x: (rect?.left ?? 200) + 120,
          y: (rect?.top ?? 400) + 20,
        });
      }
    },
    [disabled, getPlayheadFrameLive, onRunTool, runTool, tt],
  );

  // Sync pending marker popover with newly created server marker
  useEffect(() => {
    if (!markerPopover) return;
    if (markerPopover.marker.id.startsWith('mk-pending-')) {
      const found = timeline.markers.find((m) => m.fromFrame === markerPopover.marker.fromFrame);
      if (found) {
        setMarkerPopover((prev) => (prev ? { ...prev, marker: found } : null));
      }
    } else {
      const fresh = timeline.markers.find((m) => m.id === markerPopover.marker.id);
      if (fresh && fresh !== markerPopover.marker) {
        setMarkerPopover((prev) => (prev ? { ...prev, marker: fresh } : null));
      }
    }
  }, [markerPopover, timeline.markers]);

  const prevMarkerTriggerRef = useRef(markerNoteTriggerSeq ?? 0);
  useEffect(() => {
    if (
      typeof markerNoteTriggerSeq === 'number' &&
      markerNoteTriggerSeq > prevMarkerTriggerRef.current
    ) {
      prevMarkerTriggerRef.current = markerNoteTriggerSeq;
      void handleAddMarker(true);
    }
  }, [markerNoteTriggerSeq, handleAddMarker]);

  // ── Blank-Area Pointer: Middle-Mouse Pan OR Left-Click Marquee Selection ──
  const handleLanesCanvasMouseDownImpl = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (
      target.closest(
        '.zrjd-clip, .zrjd-transition-pill, .zrjd-ruler, .zrjd-caption-track-cue, .zrjd-new-track-drop',
      )
    ) {
      return;
    }

    const container = lanesRef.current;
    if (!container) return;

    // Middle-mouse pan
    if (e.button === 1) {
      e.preventDefault();
      const origX = e.clientX;
      const origY = e.clientY;
      const origLeft = container.scrollLeft;
      const origTop = container.scrollTop;
      const onMove = (ev: MouseEvent) => {
        container.scrollLeft = Math.max(0, origLeft - (ev.clientX - origX));
        container.scrollTop = Math.max(0, origTop - (ev.clientY - origY));
        lastKnownScrollLeftRef.current = container.scrollLeft;
        playheadAnchorSessionRef.current = null;
      };
      attachWindowDragListeners(onMove, () => {});
      return;
    }

    if (e.button !== 0) return;

    if (activeTool === 'select-right' || activeTool === 'select-left') {
      const direction = activeTool === 'select-right' ? 'right' : 'left';
      const clickFrame = frameFromClientX(e.clientX);
      const hit = trackFromClientY(e.clientY);
      let ids: string[];
      if (e.shiftKey) {
        if (!hit.trackId) {
          commitSelection([]);
          handleSelectCue(null);
          handleSelectTransition(null);
          return;
        }
        if (timeline.tracks[hit.trackId]?.locked) {
          notify(tt('该轨道已锁定，无法选中', 'Track is locked'));
          return;
        }
        ids = collectDirectionalSelectionIds(timeline, {
          direction,
          pivotFrame: clickFrame,
          singleTrackId: hit.trackId,
        });
      } else {
        ids = collectDirectionalSelectionIds(timeline, {
          direction,
          pivotFrame: clickFrame,
        });
      }
      commitSelection(ids);
      handleSelectCue(null);
      handleSelectTransition(null);
      return;
    }

    const canvasRect = e.currentTarget.getBoundingClientRect();
    const startX = e.clientX - canvasRect.left;
    const startY = e.clientY - canvasRect.top;
    let moved = false;

    const onMove = (ev: MouseEvent) => {
      const curX = ev.clientX - canvasRect.left;
      const curY = ev.clientY - canvasRect.top;
      if (!moved && Math.hypot(curX - startX, curY - startY) < 4) return;
      moved = true;
      const left = Math.min(startX, curX);
      const top = Math.min(startY, curY);
      const width = Math.abs(curX - startX);
      const height = Math.abs(curY - startY);

      if (marqueeRafRef.current !== null) cancelAnimationFrame(marqueeRafRef.current);
      marqueeRafRef.current = requestAnimationFrame(() => {
        marqueeRafRef.current = null;
        setMarqueeBox({ left, top, width, height });

        const minFrame = left / pxPerFrame;
        const maxFrame = (left + width) / pxPerFrame;
        const hitIds: string[] = [];
        for (const row of trackRowLayout.rows) {
          if (row.bottom < top || row.top > top + height) continue;
          if (timeline.tracks[row.trackId]?.locked) continue;
          const hits = querySortedTrackWindow(
            timelineIndices.tracks.get(row.trackId),
            minFrame,
            maxFrame,
          );
          for (const h of hits) {
            hitIds.push(h.id);
          }
        }
        commitSelection(hitIds);
      });
    };

    const onUp = () => {
      if (marqueeRafRef.current !== null) {
        cancelAnimationFrame(marqueeRafRef.current);
        marqueeRafRef.current = null;
      }
      setMarqueeBox(null);
      if (!moved) {
        commitSelection([]);
        handleSelectCue(null);
        handleSelectTransition(null);
      }
    };

    attachWindowDragListeners(onMove, onUp, () => {
      if (marqueeRafRef.current !== null) {
        cancelAnimationFrame(marqueeRafRef.current);
        marqueeRafRef.current = null;
      }
    });
  };

  // ── Clip Pointer Down (Select, Blade Split, Slip, Group/Linkage Move, Trim/Ripple) ──
  const handleClipMouseDownImpl = (
    e: ReactMouseEvent<HTMLDivElement>,
    item: TimelineItem,
    mode: 'move' | 'trim-left' | 'trim-right',
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();

    const trackLocked = timeline.tracks[item.track]?.locked === true;

    // Blade tool: split immediately at click frame
    if (activeTool === 'blade' && mode === 'move') {
      if (disabled || trackLocked) {
        if (trackLocked) notify(tt('该轨道已锁定，无法切分', 'Track is locked'));
        return;
      }
      const clickFrame = frameFromClientX(e.clientX);
      if (clickFrame > item.startFrame && clickFrame < item.startFrame + item.durationInFrames) {
        if (onRunTool) {
          void runTool('split_item', { itemId: item.id, atFrame: clickFrame });
        } else {
          commitSelection([item.id]);
          onSeekFrame(clickFrame);
        }
      }
      return;
    }

    // Directional track select tools (select-right / select-left); Shift restricts to clicked track
    let directionalSelectedIds: string[] | null = null;
    let effectiveMode: 'move' | 'trim-left' | 'trim-right' = mode;
    let wasAlreadyMultiSelected = false;

    if (activeTool === 'select-right' || activeTool === 'select-left') {
      effectiveMode = 'move';
      const direction = activeTool === 'select-right' ? 'right' : 'left';
      const singleTrackId = e.shiftKey ? item.track : null;
      if (singleTrackId && trackLocked) {
        notify(tt('该轨道已锁定，无法选中', 'Track is locked'));
        return;
      }
      const pivotFrame =
        direction === 'right'
          ? item.startFrame
          : item.startFrame + Math.max(1, item.durationInFrames);
      const ids = collectDirectionalSelectionIds(timeline, {
        direction,
        pivotFrame,
        singleTrackId,
        clickedItemId: trackLocked ? null : item.id,
      });
      commitSelection(ids);
      selectionAnchorRef.current = ids.includes(item.id) ? item.id : (ids[0] ?? null);
      if (disabled || trackLocked || ids.length === 0) {
        if (trackLocked && !singleTrackId && ids.length === 0) {
          notify(tt('该轨道已锁定，无法选中', 'Track is locked'));
        }
        return;
      }
      directionalSelectedIds = ids;
    }

    if (!directionalSelectedIds) {
      // Selection handling (Ctrl/Cmd toggle, Shift range, or plain select)
      if (e.ctrlKey || e.metaKey) {
        const curSelected = effectiveSelectedIdsRef.current;
        const exists = curSelected.includes(item.id);
        const next = exists
          ? curSelected.filter((id) => id !== item.id)
          : [...curSelected, item.id];
        commitSelection(next);
        selectionAnchorRef.current = item.id;
        return;
      }

      if (e.shiftKey && selectionAnchorRef.current && timeline.items[selectionAnchorRef.current]) {
        const anchor = timeline.items[selectionAnchorRef.current]!;
        const lo = Math.min(anchor.startFrame, item.startFrame);
        const hi = Math.max(
          anchor.startFrame + anchor.durationInFrames,
          item.startFrame + item.durationInFrames,
        );
        const rangeIds: string[] = [];
        for (const trackId of timeline.trackOrder) {
          if (timeline.tracks[trackId]?.locked) continue;
          const hits = querySortedTrackWindow(timelineIndices.tracks.get(trackId), lo, hi);
          for (const h of hits) {
            if (h.end > lo && h.start < hi) {
              rangeIds.push(h.id);
            }
          }
        }
        commitSelection(rangeIds);
        return;
      }

      wasAlreadyMultiSelected =
        effectiveMode === 'move' &&
        effectiveSelectedIdSet.has(item.id) &&
        effectiveSelectedIds.length > 1;
      if (!effectiveSelectedIdSet.has(item.id)) {
        commitSelection([item.id]);
      }
      selectionAnchorRef.current = item.id;

      if (disabled || trackLocked) {
        if (wasAlreadyMultiSelected) commitSelection([item.id]);
        if (trackLocked) notify(tt('该轨道已锁定，无法修改', 'Track is locked'));
        return;
      }
    }

    // Slip mode (activeTool === 'slip' or Alt-drag on move)
    if (!directionalSelectedIds && effectiveMode === 'move' && (activeTool === 'slip' || e.altKey)) {
      const originX = e.clientX;
      let latestDeltaFrames = 0;
      let slipScrubActive = false;
      let slipMoved = false;

      const onMove = (ev: MouseEvent) => {
        if (!slipMoved) {
          if (Math.abs(ev.clientX - originX) < 3) return;
          slipMoved = true;
        }
        const deltaFrames = Math.round((ev.clientX - originX) / pxPerFrame);
        latestDeltaFrames = deltaFrames;
        const clamped = clampSlipSourceFrame(item, deltaFrames);
        if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null;
          if (!slipScrubActive) {
            slipScrubActive = true;
            setPlaybackActivity({ scrubbing: true });
          }
          setSlipPreview({
            item,
            srcInFrame: clamped.nextSrcInFrame,
            sourceOutFrame: clamped.sourceOutFrame,
            appliedDeltaFrames: clamped.appliedDelta,
            clamped: clamped.clamped,
          });
        });
      };

      const onUp = () => {
        if (dragRafRef.current !== null) {
          cancelAnimationFrame(dragRafRef.current);
          dragRafRef.current = null;
        }
        setSlipPreview(null);
        if (slipScrubActive) {
          slipScrubActive = false;
          setPlaybackActivity({ scrubbing: false });
        }
        if (!slipMoved) return;
        const clamped = clampSlipSourceFrame(item, latestDeltaFrames);
        if (clamped.appliedDelta !== 0 && onRunTool) {
          void runTool('edit_item', {
            updates: [
              {
                itemId: item.id,
                operation: 'slip',
                deltaInFrames: clamped.appliedDelta,
              },
            ],
          });
        }
      };

      attachWindowDragListeners(onMove, onUp, () => {
        if (dragRafRef.current !== null) {
          cancelAnimationFrame(dragRafRef.current);
          dragRafRef.current = null;
        }
        if (slipScrubActive) {
          slipScrubActive = false;
          setPlaybackActivity({ scrubbing: false });
        }
      });
      return;
    }

    // Collect items participating in this drag (directional select / multi-select + group + main-track linkage) in O(N)
    const activeIds = directionalSelectedIds
      ? expandGroupSelectionFast(timeline, directionalSelectedIds, timelineIndices.groupByItemId)
      : effectiveSelectedIdSet.has(item.id)
        ? expandGroupSelectionFast(timeline, effectiveSelectedIds, timelineIndices.groupByItemId)
        : expandGroupSelectionFast(timeline, [item.id], timelineIndices.groupByItemId);
    const activeIdSet = new Set(activeIds);

    const mainTrackId = getMainTrackId(timeline);
    const linkedFollowerIds: string[] = [];
    if (effectiveMode === 'move' && linkage) {
      const seedIds = [...activeIds];
      for (const id of seedIds) {
        const it = timeline.items[id];
        if (it && it.track === mainTrackId) {
          const followers = timelineIndices.followersByMainClipId.get(it.id);
          if (followers) {
            for (const candidate of followers) {
              if (!activeIdSet.has(candidate.id) && !timeline.tracks[candidate.track]?.locked) {
                activeIdSet.add(candidate.id);
                activeIds.push(candidate.id);
                linkedFollowerIds.push(candidate.id);
              }
            }
          }
        }
      }
    }

    const origMap = new Map<string, { track: TrackId; startFrame: number; durationInFrames: number }>();
    const excludedFrameCounts = new Map<number, number>();
    let minOrigStart = Number.POSITIVE_INFINITY;
    for (const id of activeIds) {
      const it = timeline.items[id];
      if (it && !timeline.tracks[it.track]?.locked) {
        origMap.set(id, {
          track: it.track,
          startFrame: it.startFrame,
          durationInFrames: it.durationInFrames,
        });
        const sf = Math.max(0, Math.round(it.startFrame));
        const ef = Math.max(0, Math.round(it.startFrame + it.durationInFrames));
        excludedFrameCounts.set(sf, (excludedFrameCounts.get(sf) ?? 0) + 1);
        excludedFrameCounts.set(ef, (excludedFrameCounts.get(ef) ?? 0) + 1);
        if (it.startFrame < minOrigStart) {
          minOrigStart = it.startFrame;
        }
      }
    }
    if (!Number.isFinite(minOrigStart)) minOrigStart = 0;

    const originX = e.clientX;
    const originY = e.clientY;
    const origStart = item.startFrame;
    const origDur = item.durationInFrames;
    const thresholdFrames = Math.max(2, Math.round(8 / Math.max(1e-4, pxPerFrame)));
    const excludeSet = new Set(origMap.keys());
    const sortedSnapFrames = timelineIndices.sortedSnapFrames;
    const snapFrameCounts = timelineIndices.snapFrameCounts;
    const safePlayheadSnap = Math.max(0, Math.round(getPlayheadFrameLive()));

    // Compute neighbor edge bounds for smooth clamping during single-clip edge trim in 'forbid' mode
    let prevNeighborEndFrame: number | null = null;
    let nextNeighborStartFrame: number | null = null;
    if ((effectiveMode === 'trim-left' || effectiveMode === 'trim-right') && dragCollisionMode === 'forbid') {
      const trackEntries = timelineIndices.tracks.get(item.track)?.sortedEntries ?? [];
      for (const entry of trackEntries) {
        if (excludeSet.has(entry.id)) continue;
        if (effectiveMode === 'trim-left' && entry.end <= origStart) {
          if (prevNeighborEndFrame === null || entry.end > prevNeighborEndFrame) {
            prevNeighborEndFrame = entry.end;
          }
        } else if (effectiveMode === 'trim-right' && entry.start >= origStart + origDur) {
          if (nextNeighborStartFrame === null || entry.start < nextNeighborStartFrame) {
            nextNeighborStartFrame = entry.start;
          }
        }
      }
    }

    let latestOverrides: Record<string, { track?: TrackId; startFrame: number; durationInFrames: number }> = {
      [item.id]: { track: item.track, startFrame: origStart, durationInFrames: origDur },
    };
    let latestForbidden: {
      trackId: TrackId;
      startFrame: number;
      durationInFrames: number;
      reason: 'locked' | 'collision' | 'incompatible';
    } | null = null;

    let dragScrubActive = false;
    let pointerMoved = false;
    emitPreviewAxisFrame(null);

    const onMove = (ev: MouseEvent) => {
      if (!pointerMoved) {
        if (Math.hypot(ev.clientX - originX, ev.clientY - originY) < 3) return;
        pointerMoved = true;
      }
      const rawDeltaFrames = Math.round((ev.clientX - originX) / pxPerFrame);
      let guide: number | null = null;
      let nextForbidden: typeof latestForbidden = null;
      const nextOverrides: Record<
        string,
        { track?: TrackId; startFrame: number; durationInFrames: number }
      > = {};

      if (effectiveMode === 'move') {
        let delta = Math.max(-minOrigStart, rawDeltaFrames);

        if (snapping) {
          const candStart = origStart + delta;
          const candEnd = candStart + origDur;
          const snap = findNearestSnapFast(
            sortedSnapFrames,
            [candStart, candEnd],
            thresholdFrames,
            snapFrameCounts,
            excludedFrameCounts,
            safePlayheadSnap,
          );
          if (snap.guideFrame !== null) {
            delta = Math.max(-minOrigStart, delta + snap.delta);
            guide = snap.guideFrame;
          }
        }

        // Cross-track drag detection for single non-linked move (never auto-creates tracks!)
        let targetTrackOverride: TrackId | undefined;
        let hoveredTrack: TrackId | null = null;
        if (origMap.size === 1) {
          const hit = trackFromClientY(ev.clientY);
          hoveredTrack = hit.trackId;
          if (hit.trackId && hit.trackId !== item.track) {
            const dstKind = trackKindOfTimeline(timeline, hit.trackId);
            const dstLocked = timeline.tracks[hit.trackId]?.locked === true;
            if (dstLocked) {
              nextForbidden = {
                trackId: hit.trackId,
                startFrame: Math.max(0, origStart + delta),
                durationInFrames: origDur,
                reason: 'locked',
              };
            } else if (!isTrackCompatibleWithClipKind(dstKind, item.kind)) {
              nextForbidden = {
                trackId: hit.trackId,
                startFrame: Math.max(0, origStart + delta),
                durationInFrames: origDur,
                reason: 'incompatible',
              };
            } else {
              targetTrackOverride = hit.trackId;
            }
          }
        }

        for (const [id, orig] of origMap.entries()) {
          const effTrack = id === item.id && targetTrackOverride ? targetTrackOverride : orig.track;
          const effStart = Math.max(0, orig.startFrame + delta);
          nextOverrides[id] = {
            track: effTrack,
            startFrame: effStart,
            durationInFrames: orig.durationInFrames,
          };
          if (!nextForbidden && dragCollisionMode === 'forbid') {
            const col = hasSortedTrackCollision(
              timelineIndices.tracks.get(effTrack),
              effStart,
              orig.durationInFrames,
              excludeSet,
            );
            if (col) {
              nextForbidden = {
                trackId: effTrack,
                startFrame: effStart,
                durationInFrames: orig.durationInFrames,
                reason: 'collision',
              };
            }
          }
        }
        if (hoveredTrack && !nextForbidden && timeline.tracks[hoveredTrack]?.locked) {
          nextForbidden = {
            trackId: hoveredTrack,
            startFrame: Math.max(0, origStart + delta),
            durationInFrames: origDur,
            reason: 'locked',
          };
        }
      } else if (effectiveMode === 'trim-left') {
        const isFiniteMedia =
          item.kind === 'video' ||
          item.kind === 'audio' ||
          item.kind === 'gif' ||
          item.kind === 'sequence';
        const trimRate = Math.max(0.01, item.playbackRate ?? 1);
        const origSrcIn = Math.max(0, item.srcInFrame ?? 0);
        const minDelta = Math.max(
          isFiniteMedia
            ? Math.max(-origStart, -Math.floor(origSrcIn / trimRate))
            : -origStart,
          prevNeighborEndFrame !== null ? prevNeighborEndFrame - origStart : Number.NEGATIVE_INFINITY,
        );
        const clampLeftDelta = (d: number) => Math.min(origDur - 1, Math.max(minDelta, d));
        let clampedDelta = clampLeftDelta(rawDeltaFrames);
        if (snapping) {
          const candStart = origStart + clampedDelta;
          const snap = findNearestSnapFast(
            sortedSnapFrames,
            [candStart],
            thresholdFrames,
            snapFrameCounts,
            excludedFrameCounts,
            safePlayheadSnap,
          );
          if (snap.guideFrame !== null) {
            clampedDelta = clampLeftDelta(clampedDelta + snap.delta);
            guide = snap.guideFrame;
          }
        }
        const nextStart = origStart + clampedDelta;
        const nextDur = Math.max(1, origDur - clampedDelta);
        if (dragCollisionMode === 'forbid') {
          const col = hasSortedTrackCollision(
            timelineIndices.tracks.get(item.track),
            nextStart,
            nextDur,
            excludeSet,
          );
          if (col) {
            nextForbidden = {
              trackId: item.track,
              startFrame: nextStart,
              durationInFrames: nextDur,
              reason: 'collision',
            };
          }
        }
        nextOverrides[item.id] = {
          track: item.track,
          startFrame: nextStart,
          durationInFrames: nextDur,
        };
      } else {
        const isFiniteMedia =
          item.kind === 'video' ||
          item.kind === 'audio' ||
          item.kind === 'gif' ||
          item.kind === 'sequence';
        const trimRate = Math.max(0.01, item.playbackRate ?? 1);
        const origSrcIn = Math.max(0, item.srcInFrame ?? 0);
        const rawSrcDur =
          item.sourceDurationInFrames ??
          (item.sourceAssetId ? project?.media[item.sourceAssetId]?.durationInFrames : undefined);
        const baseMaxDur =
          isFiniteMedia && typeof rawSrcDur === 'number' && Number.isFinite(rawSrcDur) && rawSrcDur > 0
            ? Math.max(origDur, Math.max(1, Math.floor(Math.max(1, rawSrcDur - origSrcIn) / trimRate)))
            : Number.POSITIVE_INFINITY;
        const maxDur =
          nextNeighborStartFrame !== null
            ? Math.min(baseMaxDur, Math.max(origDur, nextNeighborStartFrame - origStart))
            : baseMaxDur;
        const clampRightDur = (d: number) => Math.min(maxDur, Math.max(1, d));
        let nextDur = clampRightDur(origDur + rawDeltaFrames);
        if (snapping) {
          const candEnd = origStart + nextDur;
          const snap = findNearestSnapFast(
            sortedSnapFrames,
            [candEnd],
            thresholdFrames,
            snapFrameCounts,
            excludedFrameCounts,
            safePlayheadSnap,
          );
          if (snap.guideFrame !== null) {
            nextDur = clampRightDur(nextDur + snap.delta);
            guide = snap.guideFrame;
          }
        }
        if (dragCollisionMode === 'forbid') {
          const col = hasSortedTrackCollision(
            timelineIndices.tracks.get(item.track),
            origStart,
            nextDur,
            excludeSet,
          );
          if (col) {
            nextForbidden = {
              trackId: item.track,
              startFrame: origStart,
              durationInFrames: nextDur,
              reason: 'collision',
            };
          }
        }
        nextOverrides[item.id] = {
          track: item.track,
          startFrame: origStart,
          durationInFrames: nextDur,
        };
      }

      latestOverrides = nextOverrides;
      latestForbidden = nextForbidden;
      const primaryNext = nextOverrides[item.id]!;
      const capturedTrimTip =
        effectiveMode === 'trim-left' || effectiveMode === 'trim-right'
          ? {
              side: effectiveMode === 'trim-left' ? ('left' as const) : ('right' as const),
              startFrame: primaryNext.startFrame,
              durationInFrames: primaryNext.durationInFrames,
              deltaFrames:
                effectiveMode === 'trim-left'
                  ? primaryNext.startFrame - origStart
                  : primaryNext.durationInFrames - origDur,
              clientX: ev.clientX,
              clientY: ev.clientY,
            }
          : null;
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
      const capturedGuide = guide;
      const capturedForbidden = nextForbidden;
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = null;
        if (!dragScrubActive) {
          dragScrubActive = true;
          setPlaybackActivity({ scrubbing: true });
        }
        setSnapGuideFrame(capturedGuide);
        setForbiddenDropState(capturedForbidden);
        setTrimTooltip(capturedTrimTip);
        setDragPreview({
          overrides: nextOverrides,
          primaryId: item.id,
          linkedMainId: linkedFollowerIds.length > 0 ? item.id : undefined,
          linkedFollowerIds: linkedFollowerIds.length > 0 ? linkedFollowerIds : undefined,
        });
      });
    };

    const onUp = async () => {
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      setDragPreview(null);
      setSnapGuideFrame(null);
      setForbiddenDropState(null);
      setTrimTooltip(null);
      if (dragScrubActive) {
        dragScrubActive = false;
        setPlaybackActivity({ scrubbing: false });
      }

      if (latestForbidden) {
        if (latestForbidden.reason === 'locked') {
          notify(tt('目标轨道已锁定，无法放置片段', 'Target track is locked and cannot accept clips'));
        } else if (latestForbidden.reason === 'incompatible') {
          notify(
            tt(
              '轨道类型不匹配：视频/画面只能放在视频轨，音频只能放在音频轨',
              'Incompatible track: visual clips belong on video tracks and audio on audio tracks',
            ),
          );
        } else {
          notify(
            tt(
              '该位置已有片段重叠，已拦截放置（不会自动新建轨道）',
              'Clip overlaps an existing clip on this track; drop blocked',
            ),
          );
        }
        return;
      }

      if (wasAlreadyMultiSelected && !pointerMoved) {
        commitSelection([item.id]);
      }

      const primaryLatest = latestOverrides[item.id];
      if (!primaryLatest) return;

      const changedUpdates: Array<{
        itemId: string;
        track?: TrackId;
        startFrame: number;
        durationInFrames: number;
        srcInFrame?: number;
        trimEdge?: 'left' | 'right';
      }> = [];
      for (const [id, nextVal] of Object.entries(latestOverrides)) {
        const orig = origMap.get(id);
        if (!orig) continue;
        if (
          nextVal.startFrame !== orig.startFrame ||
          nextVal.durationInFrames !== orig.durationInFrames ||
          (nextVal.track && nextVal.track !== orig.track)
        ) {
          const origTimelineItem = timeline.items[id];
          const isFiniteMedia =
            origTimelineItem &&
            (origTimelineItem.kind === 'video' ||
              origTimelineItem.kind === 'audio' ||
              origTimelineItem.kind === 'gif' ||
              origTimelineItem.kind === 'sequence');
          const leftDelta = nextVal.startFrame - orig.startFrame;
          const nextSrcInFrame =
            effectiveMode === 'trim-left' && isFiniteMedia && leftDelta !== 0
              ? Math.max(
                  0,
                  Math.round(
                    (origTimelineItem.srcInFrame ?? 0) +
                      leftDelta * (origTimelineItem.playbackRate ?? 1),
                  ),
                )
              : undefined;
          changedUpdates.push({
            itemId: id,
            ...(nextVal.track && nextVal.track !== orig.track ? { track: nextVal.track } : {}),
            startFrame: nextVal.startFrame,
            durationInFrames: nextVal.durationInFrames,
            ...(effectiveMode === 'trim-left' ? { trimEdge: 'left' as const } : {}),
            ...(typeof nextSrcInFrame === 'number' ? { srcInFrame: nextSrcInFrame } : {}),
          });
        }
      }

      const changedIdSet = new Set(changedUpdates.map((u) => u.itemId));
      const mainTrackIdForCommit = getMainTrackId(timeline);
      const effectiveUpdates =
        effectiveMode === 'move' && linkage
          ? changedUpdates.filter((u) => {
              const origItem = timeline.items[u.itemId];
              if (
                origItem?.mainClipId &&
                changedIdSet.has(origItem.mainClipId) &&
                timeline.items[origItem.mainClipId]?.track === mainTrackIdForCommit &&
                !u.track
              ) {
                return false;
              }
              return true;
            })
          : changedUpdates;

      if (effectiveUpdates.length === 0) return;

      // Resolve overwrite/ripple collisions on destination track(s)
      const colUpdates: Array<Record<string, unknown>> = [];
      const colAdds: Array<Record<string, unknown>> = [];
      const colDeletes: Array<{ itemId: string; ripple: boolean }> = [];
      if (dragCollisionMode === 'overwrite' || dragCollisionMode === 'ripple') {
        for (const u of effectiveUpdates) {
          const origItem = timeline.items[u.itemId];
          if (!origItem) continue;
          const targetTrack = u.track ?? origItem.track;
          const plan = planTrackCollisionResolution(timeline, {
            mode: dragCollisionMode,
            trackId: targetTrack,
            startFrame: u.startFrame,
            durationInFrames: u.durationInFrames,
            excludeIds: excludeSet,
          });
          colUpdates.push(...plan.updates);
          colAdds.push(...plan.adds);
          colDeletes.push(...plan.deletes);
        }
      }

      const shouldRippleTrim = effectiveMode !== 'move' && activeTool === 'ripple';

      if (onRunTool && (colUpdates.length > 0 || colAdds.length > 0 || colDeletes.length > 0)) {
        const mergedUpdates = new Map<string, Record<string, unknown>>();
        for (const cu of colUpdates) {
          const id = String(cu.itemId);
          mergedUpdates.set(id, { ...(mergedUpdates.get(id) ?? {}), ...cu });
        }
        for (const eu of effectiveUpdates) {
          mergedUpdates.set(eu.itemId, { ...(mergedUpdates.get(eu.itemId) ?? {}), ...eu });
        }
        await runTool('edit_item', {
          ...(colAdds.length > 0 ? { adds: colAdds } : {}),
          updates: [...mergedUpdates.values()],
          ...(colDeletes.length > 0 ? { deletes: colDeletes } : {}),
        });
      } else if (
        onRunTool &&
        (effectiveUpdates.length > 1 ||
          shouldRippleTrim ||
          effectiveUpdates.some((u) => Boolean(u.track)))
      ) {
        if (effectiveUpdates.length === 1 && shouldRippleTrim) {
          const single = effectiveUpdates[0]!;
          await runTool('set_item_timing', {
            itemId: single.itemId,
            startFrame: single.startFrame,
            durationInFrames: single.durationInFrames,
            ...(single.trimEdge ? { trimEdge: single.trimEdge } : {}),
            ...(typeof single.srcInFrame === 'number' ? { srcInFrame: single.srcInFrame } : {}),
            ripple: true,
          });
        } else {
          await runTool('edit_item', { updates: effectiveUpdates });
        }
      } else {
        const first = effectiveUpdates[0]!;
        await onUpdateItemTiming(first.itemId, {
          ...(first.track ? { track: first.track } : {}),
          startFrame: first.startFrame,
          durationInFrames: first.durationInFrames,
          ...(first.trimEdge ? { trimEdge: first.trimEdge } : {}),
          ...(typeof first.srcInFrame === 'number' ? { srcInFrame: first.srcInFrame } : {}),
        });
      }
    };

    attachWindowDragListeners(onMove, onUp, () => {
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      if (dragScrubActive) {
        dragScrubActive = false;
        setPlaybackActivity({ scrubbing: false });
      }
    });
  };

  // ── Seam Rolling Edit (simultaneously edits two adjacent clips) ──
  const handleSeamRollMouseDownImpl = (
    e: ReactMouseEvent<HTMLDivElement>,
    leftItem: TimelineItem,
    rightItem: TimelineItem,
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();

    const trackLocked = timeline.tracks[leftItem.track]?.locked === true;
    if (disabled || trackLocked) {
      if (trackLocked) notify(tt('该轨道已锁定，无法修改', 'Track is locked'));
      return;
    }

    commitSelection([leftItem.id, rightItem.id]);
    selectionAnchorRef.current = leftItem.id;

    const seamKey = `${leftItem.id}:${rightItem.id}`;
    const originX = e.clientX;
    const leftAssetSrcDur = leftItem.sourceAssetId
      ? project?.media[leftItem.sourceAssetId]?.durationInFrames
      : undefined;
    const thresholdFrames = Math.max(2, Math.round(8 / Math.max(1e-4, pxPerFrame)));
    const excludedFrameCounts = new Map<number, number>();
    for (const it of [leftItem, rightItem]) {
      const sf = Math.max(0, Math.round(it.startFrame));
      const ef = Math.max(0, Math.round(it.startFrame + it.durationInFrames));
      excludedFrameCounts.set(sf, (excludedFrameCounts.get(sf) ?? 0) + 1);
      excludedFrameCounts.set(ef, (excludedFrameCounts.get(ef) ?? 0) + 1);
    }
    const sortedSnapFrames = timelineIndices.sortedSnapFrames;
    const snapFrameCounts = timelineIndices.snapFrameCounts;
    const safePlayheadSnap = Math.max(0, Math.round(getPlayheadFrameLive()));

    let latestRoll = computeSeamRollResult(leftItem, rightItem, 0, {
      leftSourceDurationInFrames: leftAssetSrcDur,
    });
    let dragScrubActive = false;
    let pointerMoved = false;
    emitPreviewAxisFrame(null);

    const onMove = (ev: MouseEvent) => {
      if (!pointerMoved) {
        if (Math.abs(ev.clientX - originX) < 3) return;
        pointerMoved = true;
      }
      const rawDeltaFrames = Math.round((ev.clientX - originX) / pxPerFrame);
      let res = computeSeamRollResult(leftItem, rightItem, rawDeltaFrames, {
        leftSourceDurationInFrames: leftAssetSrcDur,
      });
      let guide: number | null = null;
      if (snapping) {
        const snap = findNearestSnapFast(
          sortedSnapFrames,
          [res.cutFrame],
          thresholdFrames,
          snapFrameCounts,
          excludedFrameCounts,
          safePlayheadSnap,
        );
        if (snap.guideFrame !== null) {
          const snappedRes = computeSeamRollResult(leftItem, rightItem, res.delta + snap.delta, {
            leftSourceDurationInFrames: leftAssetSrcDur,
          });
          if (snappedRes.cutFrame === snap.guideFrame) {
            res = snappedRes;
            guide = snap.guideFrame;
          }
        }
      }
      latestRoll = res;

      const nextOverrides: Record<
        string,
        { track?: TrackId; startFrame: number; durationInFrames: number }
      > = {
        [leftItem.id]: {
          track: leftItem.track,
          startFrame: res.leftStartFrame,
          durationInFrames: res.leftDurationInFrames,
        },
        [rightItem.id]: {
          track: rightItem.track,
          startFrame: res.rightStartFrame,
          durationInFrames: res.rightDurationInFrames,
        },
      };
      const capturedTip = {
        side: 'seam' as const,
        startFrame: res.cutFrame,
        durationInFrames: res.leftDurationInFrames,
        rightDurationInFrames: res.rightDurationInFrames,
        deltaFrames: res.delta,
        atLimit: res.clamped,
        clientX: ev.clientX,
        clientY: ev.clientY,
      };
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
      const capturedGuide = guide;
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = null;
        if (!dragScrubActive) {
          dragScrubActive = true;
          setPlaybackActivity({ scrubbing: true });
        }
        setSnapGuideFrame(capturedGuide);
        setTrimTooltip(capturedTip);
        setDragPreview({
          overrides: nextOverrides,
          primaryId: leftItem.id,
          rollingSeamKey: seamKey,
        });
      });
    };

    const onUp = async () => {
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      setDragPreview(null);
      setSnapGuideFrame(null);
      setTrimTooltip(null);
      if (dragScrubActive) {
        dragScrubActive = false;
        setPlaybackActivity({ scrubbing: false });
      }
      if (!pointerMoved) return;

      const changed =
        latestRoll.leftDurationInFrames !== leftItem.durationInFrames ||
        latestRoll.rightStartFrame !== rightItem.startFrame ||
        latestRoll.rightDurationInFrames !== rightItem.durationInFrames;
      if (!changed) return;

      const leftUpdate = {
        itemId: leftItem.id,
        startFrame: latestRoll.leftStartFrame,
        durationInFrames: latestRoll.leftDurationInFrames,
      };
      const rightUpdate = {
        itemId: rightItem.id,
        startFrame: latestRoll.rightStartFrame,
        durationInFrames: latestRoll.rightDurationInFrames,
        trimEdge: 'left' as const,
        ...(typeof latestRoll.rightSrcInFrame === 'number'
          ? { srcInFrame: latestRoll.rightSrcInFrame }
          : {}),
      };

      if (onRunTool) {
        await runTool('edit_item', { updates: [leftUpdate, rightUpdate] });
      } else {
        await onUpdateItemTiming(leftUpdate.itemId, {
          startFrame: leftUpdate.startFrame,
          durationInFrames: leftUpdate.durationInFrames,
        });
        await onUpdateItemTiming(rightUpdate.itemId, {
          startFrame: rightUpdate.startFrame,
          durationInFrames: rightUpdate.durationInFrames,
          trimEdge: rightUpdate.trimEdge,
          ...(typeof rightUpdate.srcInFrame === 'number'
            ? { srcInFrame: rightUpdate.srcInFrame }
            : {}),
        });
      }
    };

    attachWindowDragListeners(onMove, onUp, () => {
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      if (dragScrubActive) {
        dragScrubActive = false;
        setPlaybackActivity({ scrubbing: false });
      }
    });
  };

  // ── In-Track Fine Control: Fade-In / Fade-Out Dot Drag ──
  const handleFadeDotMouseDownImpl = (
    e: ReactMouseEvent<HTMLDivElement>,
    item: TimelineItem,
    side: 'in' | 'out',
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (disabled || timeline.tracks[item.track]?.locked) return;
    if (!effectiveSelectedIdSet.has(item.id)) commitSelection([item.id]);

    const originX = e.clientX;
    const origFadeIn = item.fadeInFrames ?? 0;
    const origFadeOut = item.fadeOutFrames ?? 0;
    const maxAllowed =
      side === 'in'
        ? Math.max(0, item.durationInFrames - origFadeOut)
        : Math.max(0, item.durationInFrames - origFadeIn);
    let latestFrames = side === 'in' ? origFadeIn : origFadeOut;
    let dragStarted = false;

    const onMove = (ev: MouseEvent) => {
      if (!dragStarted) {
        if (Math.abs(ev.clientX - originX) < 3) return;
        dragStarted = true;
      }
      const deltaFrames = Math.round((ev.clientX - originX) / pxPerFrame);
      const raw = side === 'in' ? origFadeIn + deltaFrames : origFadeOut - deltaFrames;
      latestFrames = Math.max(0, Math.min(maxAllowed, raw));
      setFadeDragPreview({
        itemId: item.id,
        side,
        frames: latestFrames,
        clientX: ev.clientX,
        clientY: ev.clientY,
      });
    };

    const onUp = () => {
      setFadeDragPreview(null);
      const prevFrames = side === 'in' ? origFadeIn : origFadeOut;
      if (latestFrames !== prevFrames && onRunTool) {
        void runTool('edit_item', {
          updates: [
            {
              itemId: item.id,
              ...(side === 'in' ? { fadeInFrames: latestFrames } : { fadeOutFrames: latestFrames }),
            },
          ],
        });
      }
    };

    attachWindowDragListeners(onMove, onUp);
  };

  // ── In-Track Fine Control: Volume Line Drag ──
  const handleVolumeLineMouseDownImpl = (
    e: ReactMouseEvent<HTMLDivElement>,
    item: TimelineItem,
    rowHeight: number,
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (!effectiveSelectedIdSet.has(item.id)) commitSelection([item.id]);
    if (disabled || timeline.tracks[item.track]?.locked) return;

    const originY = e.clientY;
    const origVol = Math.max(0, Math.min(2, item.volume ?? 1));
    const usableH = Math.max(20, rowHeight - 10);
    let latestVol = origVol;
    let dragStarted = false;

    const onMove = (ev: MouseEvent) => {
      if (!dragStarted) {
        if (Math.abs(ev.clientY - originY) < 3) return;
        dragStarted = true;
      }
      const dy = originY - ev.clientY;
      const deltaVol = (dy / usableH) * 2.0;
      latestVol = Math.round(Math.max(0, Math.min(2, origVol + deltaVol)) * 100) / 100;
      setVolumeDragPreview({
        itemId: item.id,
        volume: latestVol,
        clientX: ev.clientX,
        clientY: ev.clientY,
      });
    };

    const onUp = () => {
      setVolumeDragPreview(null);
      if (Math.abs(latestVol - origVol) >= 0.005 && onRunTool) {
        void runTool('edit_item', {
          updates: [{ itemId: item.id, volume: latestVol }],
        });
      }
    };

    attachWindowDragListeners(onMove, onUp);
  };

  // ── Drop asset from Library onto existing track (NEVER auto-creates tracks) ──
  const handleDropAssetOnTrackImpl = async (
    payload: DroppedAssetPayload,
    trackId: TrackId,
    startFrame: number,
  ) => {
    if (disabled) return;
    if (!timeline.tracks[trackId]) {
      notify(tt('目标轨道不存在，请先点击「添加轨道」', 'Target track does not exist; create a track first'));
      return;
    }
    if (timeline.tracks[trackId]?.locked) {
      notify(tt('该轨道已锁定，无法放置或修改', 'This track is locked and cannot be modified'));
      return;
    }

    const asset = project?.media[payload.assetId];
    const itemType =
      asset?.kind === 'audio' || payload.kind === 'audio'
        ? 'audio'
        : asset?.kind ?? payload.kind ?? 'video';
    const trackKind = trackKindOfTimeline(timeline, trackId);
    if (!isTrackCompatibleWithClipKind(trackKind, itemType)) {
      notify(
        tt('轨道类型不匹配，请拖入对应类型的已有轨道', 'Incompatible track type for this asset'),
      );
      return;
    }

    const estDuration =
      typeof payload.durationInFrames === 'number'
        ? Math.max(1, Math.round(payload.durationInFrames))
        : asset
          ? Math.max(1, Math.round((asset.durationInFrames / (asset.fps || fps)) * fps))
          : Math.round(fps * 3);

    const colPlan = planTrackCollisionResolution(timeline, {
      mode: dragCollisionMode,
      trackId,
      startFrame,
      durationInFrames: estDuration,
    });
    if (colPlan.blocked) {
      notify(
        tt(
          '该位置已有片段重叠，已拦截放置（不会自动新建轨道）',
          'Clip overlaps an existing clip on this track; drop blocked',
        ),
      );
      return;
    }

    if (onRunTool && (colPlan.updates.length > 0 || colPlan.adds.length > 0 || colPlan.deletes.length > 0)) {
      await runTool('edit_item', {
        adds: [
          ...colPlan.adds,
          {
            type: itemType,
            assetId: payload.assetId,
            track: trackId,
            startFrame,
            ...(typeof payload.srcInFrame === 'number' ? { srcInFrame: payload.srcInFrame } : {}),
            ...(typeof payload.durationInFrames === 'number'
              ? { durationInFrames: payload.durationInFrames }
              : {}),
          },
        ],
        ...(colPlan.updates.length > 0 ? { updates: colPlan.updates } : {}),
        ...(colPlan.deletes.length > 0 ? { deletes: colPlan.deletes } : {}),
      });
      return;
    }

    if (onAddAssetToTrack) {
      await onAddAssetToTrack(payload.assetId, trackId, startFrame, {
        ...(typeof payload.srcInFrame === 'number' ? { srcInFrame: payload.srcInFrame } : {}),
        ...(typeof payload.durationInFrames === 'number'
          ? { durationInFrames: payload.durationInFrames }
          : {}),
      });
      return;
    }
    if (onRunTool) {
      await runTool('edit_item', {
        adds: [
          {
            type: itemType,
            assetId: payload.assetId,
            track: trackId,
            startFrame,
            ...(typeof payload.srcInFrame === 'number' ? { srcInFrame: payload.srcInFrame } : {}),
            ...(typeof payload.durationInFrames === 'number'
              ? { durationInFrames: payload.durationInFrames }
              : {}),
          },
        ],
      });
    }
  };

  const mainTrackId = getMainTrackId(timeline);

  // Linkage visual connector lines during drag (O(1) track row lookup)
  const linkageLines = useMemo(() => {
    if (!dragPreview?.linkedMainId || !dragPreview.linkedFollowerIds?.length) return [];
    const mainOv = dragPreview.overrides[dragPreview.linkedMainId];
    const mainOrig = timeline.items[dragPreview.linkedMainId];
    if (!mainOv || !mainOrig) return [];
    const mainRow = trackRowLayout.byId.get(mainOv.track ?? mainOrig.track);
    if (!mainRow) return [];
    const x1 = (mainOv.startFrame + mainOv.durationInFrames / 2) * pxPerFrame;
    const y1 = mainRow.top + mainRow.height / 2;

    return dragPreview.linkedFollowerIds
      .map((fid) => {
        const fOv = dragPreview.overrides[fid];
        const fOrig = timeline.items[fid];
        if (!fOv || !fOrig) return null;
        const fRow = trackRowLayout.byId.get(fOv.track ?? fOrig.track);
        if (!fRow) return null;
        const x2 = (fOv.startFrame + fOv.durationInFrames / 2) * pxPerFrame;
        const y2 = fRow.top + fRow.height / 2;
        return { id: fid, x1, y1, x2, y2 };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [dragPreview, pxPerFrame, timeline.items, trackRowLayout.byId]);

  const anyTrackSoloed = useMemo(
    () => timeline.trackOrder.some((id) => timeline.tracks[id]?.soloed === true),
    [timeline.trackOrder, timeline.tracks],
  );

  const handleOpenMarkerPopover = useCallback(
    (marker: Marker, x: number, y: number) => {
      setMarkerPopover({ marker, x, y });
    },
    [],
  );

  const handleClipContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem) => {
      e.preventDefault();
      e.stopPropagation();
      if (!effectiveSelectedIdSet.has(item.id)) {
        commitSelection([item.id]);
      }
      setClipMenu({ item, x: e.clientX, y: e.clientY });
    },
    [commitSelection, effectiveSelectedIdSet],
  );

  const handleClipDoubleClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem) => {
      e.stopPropagation();
      if (item.kind === 'sequence' && item.timelineId) {
        if (onEnterSubdraft) onEnterSubdraft(item.timelineId);
        else if (onSwitchTimeline) onSwitchTimeline(item.timelineId);
      }
    },
    [onEnterSubdraft, onSwitchTimeline],
  );

  const handleTransitionMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, tr: TransitionItem, incomingItemId: string) => {
      e.stopPropagation();
      handleSelectTransition(tr.id, incomingItemId);
    },
    [handleSelectTransition],
  );

  const handleTransitionContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, tr: TransitionItem) => {
      e.preventDefault();
      e.stopPropagation();
      handleSelectTransition(tr.id);
      setTransitionMenu({ transition: tr, x: e.clientX, y: e.clientY });
    },
    [handleSelectTransition],
  );

  const handleCanvasMouseMove = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (
        previewAxis &&
        !isPlaying &&
        !isScrubbingRulerRef.current &&
        !dragPreview &&
        !slipPreview &&
        !fadeDragPreview &&
        !volumeDragPreview
      ) {
        emitPreviewAxisFrame(frameFromClientX(e.clientX));
      }
    },
    [
      dragPreview,
      emitPreviewAxisFrame,
      fadeDragPreview,
      frameFromClientX,
      isPlaying,
      previewAxis,
      slipPreview,
      volumeDragPreview,
    ],
  );

  const handleLanesMouseLeave = useCallback(() => {
    emitPreviewAxisFrame(null);
  }, [emitPreviewAxisFrame]);

  // Keep stable callback identities for memoized ViewportTrackCanvas/VirtualizedTrackLane/ClipNode
  const latestHandlersRef = useRef({
    handleRulerMouseDownImpl,
    handleLanesWheelImpl,
    handleCreateTrackImpl,
    handleLanesCanvasMouseDownImpl,
    handleClipMouseDownImpl,
    handleSeamRollMouseDownImpl,
    handleFadeDotMouseDownImpl,
    handleVolumeLineMouseDownImpl,
    handleDropAssetOnTrackImpl,
  });
  latestHandlersRef.current = {
    handleRulerMouseDownImpl,
    handleLanesWheelImpl,
    handleCreateTrackImpl,
    handleLanesCanvasMouseDownImpl,
    handleClipMouseDownImpl,
    handleSeamRollMouseDownImpl,
    handleFadeDotMouseDownImpl,
    handleVolumeLineMouseDownImpl,
    handleDropAssetOnTrackImpl,
  };

  const handleRulerMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => latestHandlersRef.current.handleRulerMouseDownImpl(e),
    [],
  );

  useEffect(() => {
    const el = lanesRef.current;
    if (!el) return;
    const onNativeWheel = (e: WheelEvent) => {
      latestHandlersRef.current.handleLanesWheelImpl(e);
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onNativeWheel);
    };
  }, []);
  const handleCreateTrack = useCallback(
    (kind: TrackKind, visualRole?: 'text' | 'effect', name?: string) =>
      latestHandlersRef.current.handleCreateTrackImpl(kind, visualRole, name),
    [],
  );
  const handleLanesCanvasMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => latestHandlersRef.current.handleLanesCanvasMouseDownImpl(e),
    [],
  );
  const handleClipMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem, mode: 'move' | 'trim-left' | 'trim-right') =>
      latestHandlersRef.current.handleClipMouseDownImpl(e, item, mode),
    [],
  );
  const handleSeamRollMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, leftItem: TimelineItem, rightItem: TimelineItem) =>
      latestHandlersRef.current.handleSeamRollMouseDownImpl(e, leftItem, rightItem),
    [],
  );
  const handleFadeDotMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem, side: 'in' | 'out') =>
      latestHandlersRef.current.handleFadeDotMouseDownImpl(e, item, side),
    [],
  );
  const handleVolumeLineMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, item: TimelineItem, rowHeight: number) =>
      latestHandlersRef.current.handleVolumeLineMouseDownImpl(e, item, rowHeight),
    [],
  );
  const handleDropAssetOnTrack = useCallback(
    (payload: DroppedAssetPayload, trackId: TrackId, startFrame: number) =>
      latestHandlersRef.current.handleDropAssetOnTrackImpl(payload, trackId, startFrame),
    [],
  );

  return (
    <section
      ref={paneRef}
      className="zrjd-timeline-pane"
      style={heightPx ? { height: `${heightPx}px` } : undefined}
    >
      {/* Multi-draft & Subdraft Tab Strip */}
      <TimelineTabs
        project={project}
        activeTimeline={timeline}
        timelineNavStack={timelineNavStack}
        disabled={disabled}
        onSwitchTimeline={onSwitchTimeline}
        onExitSubdraft={onExitSubdraft}
        onRunTool={onRunTool}
        onToast={notify}
      />

      {/* Compact 32px Toolbar */}
      <div className="zrjd-timeline-toolbar zrjd-row-32" ref={toolbarRef}>
        <div className="zrjd-tl-actions">
          <div className="zrjd-tl-core-groups" ref={coreGroupsRef}>
          {/* Categorized Add Track Dropdown */}
          <div className="zrjd-tl-add-track-wrap" ref={addTrackWrapRef}>
            <div className="zrjd-btn-group" role="group" aria-label={tt('添加轨道', 'Add Track')}>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                disabled={disabled}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setAddTrackPos({ left: rect.left, top: rect.bottom + 4 });
                  setAddTrackOpen((v) => !v);
                }}
                aria-expanded={addTrackOpen}
                title={tt('新建轨道（视频 / 特效 / 文字 / 音频 / 字幕）', 'Add track')}
              >
                <Plus size={13} />
                {tt('添加轨道', 'Add Track')}
                <ChevronDown size={11} />
              </button>
            </div>

            {addTrackOpen && (
              <div
                className="zrjd-popover zrjd-tl-menu"
                role="menu"
                style={{ position: 'fixed', left: addTrackPos.left, top: addTrackPos.top, zIndex: 2150 }}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="zrjd-tl-menu-item"
                  onClick={() => void handleCreateTrack('video')}
                >
                  <Film size={13} />
                  <span className="zrjd-tl-menu-label">{tt('视频轨', 'Video Track')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="zrjd-tl-menu-item"
                  onClick={() => void handleCreateTrack('video', 'effect')}
                >
                  <Sparkles size={13} />
                  <span className="zrjd-tl-menu-label">{tt('特效轨', 'Effect Track')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="zrjd-tl-menu-item"
                  onClick={() => void handleCreateTrack('video', 'text')}
                >
                  <Type size={13} />
                  <span className="zrjd-tl-menu-label">{tt('文字轨', 'Text Track')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="zrjd-tl-menu-item"
                  onClick={() => void handleCreateTrack('audio')}
                >
                  <Music size={13} />
                  <span className="zrjd-tl-menu-label">{tt('音频轨', 'Audio Track')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="zrjd-tl-menu-item"
                  onClick={() => void handleCreateTrack('caption')}
                >
                  <Subtitles size={13} />
                  <span className="zrjd-tl-menu-label">{tt('字幕轨', 'Caption Track')}</span>
                </button>
              </div>
            )}
          </div>

          {/* Tool Modes (Select / Track Select Right / Track Select Left / Blade / Ripple / Slip) */}
          <SegmentedTabsContainer activeKey={activeTool} className="zrjd-btn-group zrjd-tl-tool-group" role="group" aria-label={tt('剪辑工具模式', 'Edit Tools')}>
            <button
              type="button"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${activeTool === 'select' ? ' is-active' : ''}`}
              onClick={() => setActiveTool('select')}
              title={tt('选择工具 ({key})', 'Select ({key})', {
                key: formatShortcutForDisplay(keymap.toolSelect),
              })}
            >
              <MousePointer2 size={13} />
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              data-tool="select-right"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${activeTool === 'select-right' ? ' is-active' : ''}`}
              aria-label={tt('向右全选工具', 'Track Select Forward')}
              onClick={() => setActiveTool('select-right')}
              title={tt(
                '向右全选 ({key}) — 点击选中向右全部未锁定轨道，按住 Shift 仅选当前轨道',
                'Track Select Forward ({key}) — Click to select right on all unlocked tracks, Shift+click for single track',
                { key: formatShortcutForDisplay(keymap.toolSelectRight) },
              )}
            >
              <ChevronsRight size={14} />
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              data-tool="select-left"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${activeTool === 'select-left' ? ' is-active' : ''}`}
              aria-label={tt('向左全选工具', 'Track Select Backward')}
              onClick={() => setActiveTool('select-left')}
              title={tt(
                '向左全选 ({key}) — 点击选中向左全部未锁定轨道，按住 Shift 仅选当前轨道',
                'Track Select Backward ({key}) — Click to select left on all unlocked tracks, Shift+click for single track',
                { key: formatShortcutForDisplay(keymap.toolSelectLeft) },
              )}
            >
              <ChevronsLeft size={14} />
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${activeTool === 'blade' ? ' is-active' : ''}`}
              onClick={() => setActiveTool('blade')}
              title={tt('刀片切分工具 ({key})', 'Blade ({key})', {
                key: formatShortcutForDisplay(keymap.toolBlade),
              })}
            >
              <Scissors size={13} />
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${activeTool === 'ripple' ? ' is-active' : ''}`}
              onClick={() => setActiveTool('ripple')}
              title={tt('波纹修剪工具 ({key})', 'Ripple Trim ({key})', {
                key: formatShortcutForDisplay(keymap.toolRipple),
              })}
            >
              <MoveHorizontal size={13} />
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${activeTool === 'slip' ? ' is-active' : ''}`}
              onClick={() => setActiveTool('slip')}
              title={tt('滑移工具 ({key}) — 或按住 Alt 拖动片段', 'Slip ({key}) — or Alt-drag', {
                key: formatShortcutForDisplay(keymap.toolSlip),
              })}
            >
              <ArrowLeftRight size={13} />
              <span style={{ fontSize: 11, fontWeight: 600 }}>{tt('滑移', 'Slip')}</span>
            </button>
          </SegmentedTabsContainer>

          {/* Clip Actions */}
          <div className="zrjd-btn-group" role="group" aria-label={tt('片段编辑', 'Clip Actions')}>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              disabled={disabled || effectiveSelectedIds.length === 0}
              onClick={() => {
                if (effectiveSelectedIds[0] && onRunTool) {
                  void runTool('split_item', {
                    itemId: effectiveSelectedIds[0],
                    atFrame: getPlayheadFrameLive(),
                  });
                } else {
                  void onSplitAtPlayhead();
                }
              }}
              title={tt(
                '在当前指针处切分选中片段 ({key})',
                'Split selected clip at playhead ({key})',
                { key: formatShortcutForDisplay('Mod+B') },
              )}
            >
              <Scissors size={13} />
              {tt('切分', 'Split')}
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              disabled={disabled || effectiveSelectedIds.length === 0}
              onClick={() => {
                if (effectiveSelectedIds.length > 1 && onRunTool) {
                  void (async () => {
                    for (const id of getBatchIdsFor()) {
                      await runTool('duplicate_item', { itemId: id });
                    }
                  })();
                } else {
                  void onDuplicateSelected();
                }
              }}
              title={tt('复制一份选中片段', 'Duplicate selected clip')}
            >
              <Copy size={13} />
              {tt('复制', 'Duplicate')}
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
              disabled={
                disabled ||
                (effectiveSelectedIds.length === 0 &&
                  !selectedCueId &&
                  !effectiveSelectedTransitionId &&
                  !hasSubSelection)
              }
              onClick={() => {
                if (hasSubSelection || selectedCueId || effectiveSelectedTransitionId) {
                  void onDeleteSelected();
                } else {
                  void handleDeleteBatch(getBatchIdsFor(), false);
                }
              }}
              title={tt('删除选中内容 (Delete)', 'Delete selected (Delete)')}
            >
              <Trash2 size={13} />
              {tt('删除', 'Delete')}
            </button>
            {onRunTool && (
              <>
                <span className="zrjd-btn-group-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  disabled={disabled || effectiveSelectedIds.length < 2}
                  onClick={() => void handleGroupSelection(false)}
                  title={tt('成组 ({key})', 'Group ({key})', {
                    key: formatShortcutForDisplay('Mod+G'),
                  })}
                >
                  <Users size={13} />
                </button>
                <span className="zrjd-btn-group-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  disabled={disabled || effectiveSelectedIds.length === 0}
                  onClick={() => void handleGroupSelection(true)}
                  title={tt('解组 ({key})', 'Ungroup ({key})', {
                    key: formatShortcutForDisplay('Mod+Shift+G'),
                  })}
                >
                  <Ungroup size={13} />
                </button>
                <span className="zrjd-btn-group-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  disabled={disabled || effectiveSelectedIds.length === 0}
                  onClick={() => void handlePackCompound()}
                  title={tt('合并为复合片段 / 子草稿 ({key})', 'Merge to subdraft ({key})', {
                    key: formatShortcutForDisplay('Alt+G'),
                  })}
                >
                  <FolderArchive size={13} />
                </button>
              </>
            )}
          </div>
          </div>

          {/* Clip Speed Popover (Target Seconds & Stretch-to-Fill) */}
          <div
            ref={(el) => {
              overflowGroupElsRef.current.speed = el;
            }}
            className={`zrjd-tl-overflow-item${collapsedGroups.has('speed') ? ' is-collapsed' : ''}`}
          >
          {(() => {
            const primarySelectedItem =
              effectiveSelectedIds[0] ? timeline.items[effectiveSelectedIds[0]] ?? null : null;
            return (
              <TimelineSpeedPopover
                item={primarySelectedItem}
                timeline={timeline}
                fps={timeline.fps}
                onChangeRate={(rate, resultingFrames) => {
                  if (!primarySelectedItem || disabled) return;
                  if (onRunTool) {
                    void runTool('edit_item', {
                      updates: [
                        {
                          itemId: primarySelectedItem.id,
                          playbackRate: rate,
                          ...(resultingFrames
                            ? { durationInFrames: resultingFrames, scaleKeyframes: true }
                            : {}),
                        },
                      ],
                    });
                  }
                }}
                onFillToNext={(plan) => {
                  if (!primarySelectedItem || disabled) return;
                  if (onRunTool) {
                    void runTool('edit_item', {
                      updates: [
                        {
                          itemId: primarySelectedItem.id,
                          playbackRate: plan.rate,
                          durationInFrames: plan.resultingFrames,
                          scaleKeyframes: true,
                        },
                      ],
                    });
                  }
                }}
              />
            );
          })()}
          </div>

          {/* Transcript Workspace & Scene Cut Triggers */}
          {(onOpenTranscriptWorkspace || onOpenSceneDetect) && (
            <div
              ref={(el) => {
                overflowGroupElsRef.current.smart = el;
              }}
              className={`zrjd-tl-overflow-item${collapsedGroups.has('smart') ? ' is-collapsed' : ''}`}
            >
            <div className="zrjd-btn-group" role="group" aria-label={tt('智能剪辑工具', 'Smart Edit Tools')}>
              {onOpenTranscriptWorkspace && (
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  disabled={disabled}
                  onClick={onOpenTranscriptWorkspace}
                  title={tt('本地语音转文字 / 删词剪辑 / 静音清理', 'Transcript, Text Cut & Silence Trim')}
                >
                  <Mic size={13} />
                  {tt('文稿/静音', 'Transcript')}
                </button>
              )}
              {onOpenTranscriptWorkspace && onOpenSceneDetect && (
                <span className="zrjd-btn-group-divider" aria-hidden="true" />
              )}
              {onOpenSceneDetect && (
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  disabled={disabled}
                  onClick={onOpenSceneDetect}
                  title={tt('智能检测视频镜头切点并切分或打点', 'Detect Video Scene Cuts')}
                >
                  <ScanLine size={13} />
                  {tt('镜头切分', 'Scene Cut')}
                </button>
              )}
            </div>
            </div>
          )}

          {/* Quick Aspect Ratio Switcher */}
          {onSetAspectRatio && (
            <div
              ref={(el) => {
                overflowGroupElsRef.current.aspect = el;
              }}
              className={`zrjd-tl-overflow-item${collapsedGroups.has('aspect') ? ' is-collapsed' : ''}`}
            >
            <div className="zrjd-btn-group" role="group" aria-label={tt('画幅比例', 'Aspect Ratio')}>
              {(() => {
                const curRatio = formatAspectLabel(timeline.width, timeline.height);
                const activeRatio = ASPECT_PRESETS.some((p) => p.label === curRatio)
                  ? curRatio
                  : '16:9';
                const activeFit = timeline.fit === 'cover' ? 'cover' : 'contain';
                return (
                  <>
                    <PillSelect
                      size="sm"
                      aria-label={tt('画幅比例', 'Aspect Ratio')}
                      disabled={disabled}
                      value={activeRatio}
                      onChange={(val) => void onSetAspectRatio(val, activeFit)}
                      style={{
                        width: 'auto',
                        height: 26,
                        border: 'none',
                        background: 'transparent',
                        padding: '0 6px 0 8px',
                        fontSize: 11,
                      }}
                      options={ASPECT_PRESETS.map((p) => ({
                        value: p.label,
                        label: p.label,
                      }))}
                    />
                    <span className="zrjd-btn-group-divider" aria-hidden="true" />
                    <button
                      type="button"
                      className={`zrjd-btn zrjd-btn-sm${activeFit === 'cover' ? ' is-active' : ''}`}
                      disabled={disabled}
                      onClick={() =>
                        void onSetAspectRatio(
                          activeRatio,
                          activeFit === 'cover' ? 'contain' : 'cover',
                        )
                      }
                      title={
                        activeFit === 'cover'
                          ? tt('当前：铺满裁剪（点击切换为完整保留）', 'Current: Fill/Crop (click for Fit)')
                          : tt('当前：完整保留（点击切换为铺满裁剪）', 'Current: Fit Inside (click for Fill)')
                      }
                    >
                      {activeFit === 'cover' ? tt('铺满', 'Fill') : tt('完整', 'Fit')}
                    </button>
                  </>
                );
              })()}
            </div>
            </div>
          )}

          {/* Top 4 Timeline Switches: Snap, Main-Track Magnet, Linkage, Preview Axis + Collision Mode */}
          <div
            ref={(el) => {
              overflowGroupElsRef.current.align = el;
            }}
            className={`zrjd-tl-overflow-item${collapsedGroups.has('align') ? ' is-collapsed' : ''}`}
          >
          <div className="zrjd-btn-group" role="group" aria-label={tt('辅助对齐与交互开关', 'Timeline Interaction Toggles')}>
            <button
              type="button"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${snapping ? ' is-active' : ''}`}
              data-interaction-toggle="snapping"
              onClick={() => {
                const next = !snapping;
                setSnapping(next);
                if (onRunTool && !disabled) {
                  void runTool('edit_timeline_ops', { action: 'set_interaction', snapping: next });
                }
              }}
              title={tt('自动吸附开关 (S)', 'Toggle snapping (S)')}
              aria-pressed={snapping}
            >
              <Magnet size={13} />
              {tt('自动吸附', 'Snap')}
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${mainTrackMagnet ? ' is-active' : ''}`}
              data-interaction-toggle="mainTrackMagnet"
              onClick={() => {
                const next = !mainTrackMagnet;
                setMainTrackMagnet(next);
                writeLocalInteraction(timeline.id, 'mainTrackMagnet', next ? '1' : '0');
                if (onRunTool && !disabled) {
                  void runTool('edit_timeline_ops', {
                    action: 'set_interaction',
                    mainTrackMagnet: next,
                    magnet: next,
                  });
                }
              }}
              title={
                mainTrackMagnet
                  ? tt('当前：主轨磁吸（删除主轨片段或 Q/W 裁剪时自动闭合空隙 · 快捷键 P）', 'Main track magnet ON (auto-close gaps on Delete / Q·W · P)')
                  : tt('当前：自由模式（保留主轨空隙 · 快捷键 P）', 'Free placement mode (P)')
              }
              aria-pressed={mainTrackMagnet}
            >
              <Anchor size={13} />
              {mainTrackMagnet ? tt('主轨磁吸', 'Main Magnet') : tt('自由模式', 'Free Mode')}
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${linkage ? ' is-active' : ''}`}
              data-interaction-toggle="linkage"
              onClick={() => {
                const next = !linkage;
                setLinkage(next);
                if (onRunTool && !disabled) {
                  void runTool('edit_timeline_ops', { action: 'set_interaction', linkage: next });
                }
              }}
              title={tt('轨道联动开关：拖动主轨片段时同步带动绑定片段', 'Track linkage')}
              aria-pressed={linkage}
            >
              <Link2 size={13} />
              {tt('轨道联动', 'Link')}
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className={`zrjd-btn zrjd-btn-sm zrjd-tl-tool-btn${previewAxis ? ' is-active' : ''}`}
              data-interaction-toggle="previewAxis"
              onClick={() => {
                const next = !previewAxis;
                setPreviewAxis(next);
                writeLocalInteraction(timeline.id, 'previewAxis', next ? '1' : '0');
                if (!next) emitPreviewAxisFrame(null);
                if (onRunTool && !disabled) {
                  void runTool('edit_timeline_ops', { action: 'set_interaction', previewAxis: next });
                }
              }}
              title={tt('预览轴开关 (Y)：鼠标悬停轨道实时预览画面，不移动播放头', 'Preview axis hover scrub (Y)')}
              aria-pressed={previewAxis}
            >
              <Crosshair size={13} />
              {tt('预览轴', 'Preview Axis')}
            </button>
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <PillSelect
              size="sm"
              aria-label={tt('拖拽碰撞模式', 'Drag Collision Mode')}
              disabled={disabled}
              value={dragCollisionMode}
              onChange={(val) => {
                const next = val as DragCollisionMode;
                setDragCollisionMode(next);
                writeLocalInteraction(timeline.id, 'dragCollisionMode', next);
                if (onRunTool && !disabled) {
                  void runTool('edit_timeline_ops', {
                    action: 'set_interaction',
                    dragCollisionMode: next,
                  });
                }
              }}
              title={tt('同轨拖拽/粘贴碰撞处理模式', 'Same-track drag/paste collision mode')}
              style={{
                width: 'auto',
                height: 26,
                border: 'none',
                background: 'transparent',
                padding: '0 6px 0 6px',
                fontSize: 11,
              }}
              options={[
                { value: 'forbid', label: tt('禁叠', 'Block') },
                { value: 'overwrite', label: tt('覆盖', 'Overwrite') },
                { value: 'ripple', label: tt('顺延', 'Ripple') },
              ]}
            />
            {onRunTool && (
              <>
                <span className="zrjd-btn-group-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  disabled={disabled}
                  onClick={() => void handleAddMarker(true)}
                  title={tt('添加标记批注 ({key})', 'Add marker ({key})', {
                    key: formatShortcutForDisplay('Mod+M'),
                  })}
                >
                  <Bookmark size={13} />
                </button>
              </>
            )}
            <span className="zrjd-btn-group-divider" aria-hidden="true" />
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              onClick={fitTimelineToViewport}
              title={tt('适配全片到可视宽度 (Shift+Z)', 'Fit timeline (Shift+Z)')}
            >
              <Maximize2 size={13} />
            </button>
              {onOpenShortcuts && (
              <>
                <span className="zrjd-btn-group-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  onClick={onOpenShortcuts}
                  title={tt('键盘快捷键设置', 'Keyboard shortcuts')}
                >
                  <Keyboard size={13} />
                </button>
              </>
            )}
          </div>
          </div>

          {/* Compact Proxy Control Capsule */}
          <div
            ref={(el) => {
              overflowGroupElsRef.current.proxy = el;
            }}
            className={`zrjd-tl-overflow-item${collapsedGroups.has('proxy') ? ' is-collapsed' : ''}`}
          >
          <ProxyControlCapsule
            activeCount={proxyQueueCounts.active}
            readyCount={proxyQueueCounts.ready}
            qualityMode={effectiveQualityMode}
            disabled={disabled}
            onToggleMode={handleToggleProxyQualityMode}
          />
          </div>

          {collapsedGroups.size > 0 && (
            <div ref={moreMenuWrapRef} style={{ position: 'relative', flexShrink: 0 }}>
              <button
                type="button"
                className={`zrjd-btn zrjd-btn-sm${moreMenuOpen ? ' is-active' : ''}`}
                data-tl-more-btn="true"
                aria-expanded={moreMenuOpen}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setMoreMenuPos({
                    left: Math.min(window.innerWidth - 250, Math.max(8, rect.left)),
                    top: Math.max(8, rect.top - 8),
                  });
                  setMoreMenuOpen((v) => !v);
                }}
                title={tt('展开收起的工具栏功能', 'More timeline controls')}
              >
                <MoreHorizontal size={13} />
                <span>{tt('更多', 'More')}</span>
              </button>

              {moreMenuOpen && (
                <div
                  className="zrjd-popover zrjd-tl-menu"
                  data-tl-more-popover="true"
                  style={{
                    position: 'fixed',
                    left: moreMenuPos.left,
                    top: moreMenuPos.top,
                    transform: 'translateY(-100%)',
                    minWidth: 230,
                    zIndex: 2200,
                    padding: 6,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  {collapsedGroups.has('align') && (
                    <>
                      <button
                        type="button"
                        className={`zrjd-tl-menu-item${snapping ? ' is-active' : ''}`}
                        onClick={() => {
                          const next = !snapping;
                          setSnapping(next);
                          if (onRunTool && !disabled) {
                            void runTool('edit_timeline_ops', { action: 'set_interaction', snapping: next });
                          }
                        }}
                      >
                        <Magnet size={13} />
                        <span className="zrjd-tl-menu-label">{tt('自动吸附', 'Snap')}</span>
                        <span style={{ marginLeft: 'auto', fontSize: 10.5, color: snapping ? 'var(--accent)' : 'var(--text-muted)' }}>
                          {snapping ? tt('已开', 'On') : tt('已关', 'Off')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={`zrjd-tl-menu-item${mainTrackMagnet ? ' is-active' : ''}`}
                        onClick={() => {
                          const next = !mainTrackMagnet;
                          setMainTrackMagnet(next);
                          writeLocalInteraction(timeline.id, 'mainTrackMagnet', next ? '1' : '0');
                          if (onRunTool && !disabled) {
                            void runTool('edit_timeline_ops', { action: 'set_interaction', mainTrackMagnet: next, magnet: next });
                          }
                        }}
                      >
                        <Anchor size={13} />
                        <span className="zrjd-tl-menu-label">{mainTrackMagnet ? tt('主轨磁吸', 'Main Magnet') : tt('自由模式', 'Free Mode')}</span>
                        <span style={{ marginLeft: 'auto', fontSize: 10.5, color: mainTrackMagnet ? 'var(--accent)' : 'var(--text-muted)' }}>
                          {mainTrackMagnet ? tt('已开', 'On') : tt('已关', 'Off')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={`zrjd-tl-menu-item${linkage ? ' is-active' : ''}`}
                        onClick={() => {
                          const next = !linkage;
                          setLinkage(next);
                          if (onRunTool && !disabled) {
                            void runTool('edit_timeline_ops', { action: 'set_interaction', linkage: next });
                          }
                        }}
                      >
                        <Link2 size={13} />
                        <span className="zrjd-tl-menu-label">{tt('轨道联动', 'Link')}</span>
                        <span style={{ marginLeft: 'auto', fontSize: 10.5, color: linkage ? 'var(--accent)' : 'var(--text-muted)' }}>
                          {linkage ? tt('已开', 'On') : tt('已关', 'Off')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={`zrjd-tl-menu-item${previewAxis ? ' is-active' : ''}`}
                        onClick={() => {
                          const next = !previewAxis;
                          setPreviewAxis(next);
                          writeLocalInteraction(timeline.id, 'previewAxis', next ? '1' : '0');
                          if (!next) emitPreviewAxisFrame(null);
                          if (onRunTool && !disabled) {
                            void runTool('edit_timeline_ops', { action: 'set_interaction', previewAxis: next });
                          }
                        }}
                      >
                        <Crosshair size={13} />
                        <span className="zrjd-tl-menu-label">{tt('预览轴', 'Preview Axis')}</span>
                        <span style={{ marginLeft: 'auto', fontSize: 10.5, color: previewAxis ? 'var(--accent)' : 'var(--text-muted)' }}>
                          {previewAxis ? tt('已开', 'On') : tt('已关', 'Off')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="zrjd-tl-menu-item"
                        onClick={() => {
                          const modes: DragCollisionMode[] = ['forbid', 'overwrite', 'ripple'];
                          const next = modes[(modes.indexOf(dragCollisionMode) + 1) % modes.length]!;
                          setDragCollisionMode(next);
                          writeLocalInteraction(timeline.id, 'dragCollisionMode', next);
                          if (onRunTool && !disabled) {
                            void runTool('edit_timeline_ops', { action: 'set_interaction', dragCollisionMode: next });
                          }
                        }}
                      >
                        <span className="zrjd-tl-menu-label">{tt('碰撞模式', 'Collision')}</span>
                        <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--accent)' }}>
                          {dragCollisionMode === 'forbid'
                            ? tt('禁叠', 'Block')
                            : dragCollisionMode === 'overwrite'
                              ? tt('覆盖', 'Overwrite')
                              : tt('顺延', 'Ripple')}
                        </span>
                      </button>
                      {onRunTool && (
                        <button
                          type="button"
                          className="zrjd-tl-menu-item"
                          disabled={disabled}
                          onClick={() => {
                            setMoreMenuOpen(false);
                            void handleAddMarker(true);
                          }}
                        >
                          <Bookmark size={13} />
                          <span className="zrjd-tl-menu-label">{tt('添加标记批注', 'Add Marker')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="zrjd-tl-menu-item"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          fitTimelineToViewport();
                        }}
                      >
                        <Maximize2 size={13} />
                        <span className="zrjd-tl-menu-label">{tt('适配全片到可视宽度', 'Fit Timeline')}</span>
                      </button>
                      {onOpenShortcuts && (
                        <button
                          type="button"
                          className="zrjd-tl-menu-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onOpenShortcuts();
                          }}
                        >
                          <Keyboard size={13} />
                          <span className="zrjd-tl-menu-label">{tt('键盘快捷键设置', 'Shortcuts')}</span>
                        </button>
                      )}
                    </>
                  )}
                  {collapsedGroups.has('smart') && (onOpenTranscriptWorkspace || onOpenSceneDetect) && (
                    <>
                      {onOpenTranscriptWorkspace && (
                        <button
                          type="button"
                          className="zrjd-tl-menu-item"
                          disabled={disabled}
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onOpenTranscriptWorkspace();
                          }}
                        >
                          <Mic size={13} />
                          <span className="zrjd-tl-menu-label">{tt('文稿/静音清理', 'Transcript Workspace')}</span>
                        </button>
                      )}
                      {onOpenSceneDetect && (
                        <button
                          type="button"
                          className="zrjd-tl-menu-item"
                          disabled={disabled}
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onOpenSceneDetect();
                          }}
                        >
                          <ScanLine size={13} />
                          <span className="zrjd-tl-menu-label">{tt('镜头切分检测', 'Scene Cut')}</span>
                        </button>
                      )}
                    </>
                  )}
                  {collapsedGroups.has('aspect') && onSetAspectRatio && (
                    <button
                      type="button"
                      className="zrjd-tl-menu-item"
                      disabled={disabled}
                      onClick={() => {
                        const curRatio = formatAspectLabel(timeline.width, timeline.height);
                        const activeRatio = ASPECT_PRESETS.some((p) => p.label === curRatio) ? curRatio : '16:9';
                        const nextFit = timeline.fit === 'cover' ? 'contain' : 'cover';
                        void onSetAspectRatio(activeRatio, nextFit);
                      }}
                    >
                      <span className="zrjd-tl-menu-label">{tt('画幅填充方式', 'Aspect Fit')}</span>
                      <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--accent)' }}>
                        {timeline.fit === 'cover' ? tt('铺满', 'Fill') : tt('完整', 'Fit')}
                      </span>
                    </button>
                  )}
                  {collapsedGroups.has('proxy') && (
                    <button
                      type="button"
                      className="zrjd-tl-menu-item"
                      disabled={disabled}
                      onClick={() => handleToggleProxyQualityMode()}
                    >
                      <span className="zrjd-tl-menu-label">{tt('代理/预览画质', 'Proxy Quality')}</span>
                      <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--accent)' }}>
                        {effectiveQualityMode === 'smooth' ? tt('流畅', 'Smooth') : tt('原片', 'Original')}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Zoom Controls */}
        <div className="zrjd-tl-zoom" ref={zoomBarRef}>
          <TimelineTimecodeReadout
            fps={fps}
            totalFrames={totalFrames}
            playheadFrameOverride={playheadFrame}
          />
          <button
            type="button"
            className="zrjd-icon-btn zrjd-btn-sm"
            onClick={() => applyPlayheadAnchoredZoom(zoomPxPerSecRef.current * 0.75)}
            title={tt('缩小时间轴视野', 'Zoom out timeline')}
            aria-label={tt('缩小时间轴', 'Zoom out')}
          >
            <ZoomOut size={14} />
          </button>
          <input
            type="range"
            aria-label={tt('时间轴缩放比例', 'Timeline zoom')}
            min={0}
            max={TIMELINE_ZOOM_SLIDER_MAX}
            step={1}
            value={timelineZoomToSliderValue(zoomPxPerSec)}
            onChange={(e) => applyPlayheadAnchoredZoom(sliderValueToTimelineZoom(Number(e.target.value)))}
          />
          <button
            type="button"
            className="zrjd-icon-btn zrjd-btn-sm"
            onClick={() => applyPlayheadAnchoredZoom(zoomPxPerSecRef.current * 1.33)}
            title={tt('放大时间轴视野', 'Zoom in timeline')}
            aria-label={tt('放大时间轴', 'Zoom in')}
          >
            <ZoomIn size={14} />
          </button>
          <span className="zrjd-zoom-label">
            {formatTimelineZoomPercent(zoomPxPerSec)}
          </span>
        </div>
      </div>

      {/* Body: Track Headers + Scrollable Virtualized Lanes */}
      <div className="zrjd-timeline-body">
        <div className="zrjd-track-headers" ref={headersRef}>
          <div className="zrjd-ruler-corner">{tt('轨道', 'Tracks')}</div>

          {timeline.trackOrder.map((trackId) => {
            const cfg = timeline.tracks[trackId];
            const kind = trackKindOfTimeline(timeline, trackId);
            const isAudio = kind === 'audio';
            const isCaption = kind === 'caption';
            const isTextRole = cfg?.visualRole === 'text';
            const isEffectRole = cfg?.visualRole === 'effect';
            const rowHeight = customHeights[trackId] ?? getTrackHeightPx(timeline, trackId);
            const isSelectedTrack = selectedTrackId === trackId;
            const isDefaultImport = localDefaultImport[kind] === trackId;
            const canUp = canMoveTrackInGroup(timeline, trackId, 'up');
            const canDown = canMoveTrackInGroup(timeline, trackId, 'down');
            const badgeClass = isCaption
              ? 'is-caption'
              : isAudio
                ? 'is-audio'
                : isTextRole
                  ? 'is-text'
                  : isEffectRole
                    ? 'is-effect'
                    : 'is-video';

            return (
              <div
                key={trackId}
                className={`zrjd-track-header${isSelectedTrack ? ' is-selected' : ''}`}
                style={{ height: `${rowHeight}px` }}
                onClick={() => {
                  setSelectedTrackId(trackId);
                  onSelectTrack?.(trackId);
                  if (onRunTool && !disabled) {
                    void runTool('edit_track', { action: 'select', trackId });
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setTrackMenu({ trackId, x: e.clientX, y: e.clientY });
                }}
              >
                <div className="zrjd-track-head-left">
                  {onRunTool && (
                    <div className="zrjd-track-reorder-btns">
                      <button
                        type="button"
                        className="zrjd-track-step-btn"
                        disabled={disabled || !canUp}
                        title={tt('上移轨道', 'Move up')}
                        onClick={(e) => {
                          e.stopPropagation();
                          void runTool('edit_track', {
                            action: 'reorder',
                            trackId,
                            direction: 'up',
                          });
                        }}
                      >
                        <ArrowUp size={9} />
                      </button>
                      <button
                        type="button"
                        className="zrjd-track-step-btn"
                        disabled={disabled || !canDown}
                        title={tt('下移轨道', 'Move down')}
                        onClick={(e) => {
                          e.stopPropagation();
                          void runTool('edit_track', {
                            action: 'reorder',
                            trackId,
                            direction: 'down',
                          });
                        }}
                      >
                        <ArrowDown size={9} />
                      </button>
                    </div>
                  )}

                  {renamingTrackId === trackId ? (
                    <input
                      autoFocus
                      className="zrjd-input zrjd-input-sm zrjd-track-rename-input"
                      value={renameTrackText}
                      onChange={(e) => setRenameTrackText(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onCompositionStart={() => {
                        trackRenameComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        trackRenameComposingRef.current = false;
                      }}
                      onBlur={() => {
                        const next = renameTrackText.trim();
                        setRenamingTrackId(null);
                        if (next && next !== (cfg?.name ?? trackId) && onRunTool) {
                          void runTool('edit_track', {
                            action: 'update',
                            trackId,
                            name: next,
                          });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || trackRenameComposingRef.current || e.keyCode === 229) {
                          return;
                        }
                        if (e.key === 'Enter') {
                          e.currentTarget.blur();
                        } else if (e.key === 'Escape') {
                          setRenamingTrackId(null);
                        }
                      }}
                    />
                  ) : (
                    <span
                      className={`zrjd-track-name-badge ${badgeClass}`}
                      title={tt('{name}（双击重命名）', '{name} (double-click to rename)', {
                        name: cfg?.name ?? trackId,
                      })}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        if (disabled || !onRunTool) return;
                        setRenamingTrackId(trackId);
                        setRenameTrackText(cfg?.name ?? trackId);
                      }}
                    >
                      {trackId === mainTrackId && '★ '}
                      {cfg?.name ?? trackId}
                    </span>
                  )}
                </div>

                <div className="zrjd-track-toggles" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className={`zrjd-mini-btn${isDefaultImport ? ' is-star-active' : ''}`}
                    disabled={disabled}
                    onClick={() => handleSetDefaultImportTrack(trackId)}
                    title={
                      isDefaultImport
                        ? tt('当前默认导入轨道', 'Default import track')
                        : tt('设为默认导入轨道', 'Set as default import track')
                    }
                  >
                    <Star size={11} fill={isDefaultImport ? 'currentColor' : 'none'} />
                  </button>

                  {!isAudio && (
                    <button
                      type="button"
                      className={`zrjd-mini-btn ${cfg?.hidden ? 'off' : ''}`}
                      disabled={disabled}
                      onClick={() => void onToggleTrackProp(trackId, 'hidden')}
                      title={cfg?.hidden ? tt('显示此轨道画面', 'Show track') : tt('隐藏此轨道画面', 'Hide track')}
                      aria-label={cfg?.hidden ? tt('显示轨道', 'Show track') : tt('隐藏轨道', 'Hide track')}
                    >
                      {cfg?.hidden ? <EyeOff size={12} /> : <Eye size={12} />}
                    </button>
                  )}

                  {!isCaption && (
                    <button
                      type="button"
                      className={`zrjd-mini-btn ${cfg?.muted || (anyTrackSoloed && !cfg?.soloed) ? 'off' : ''}`}
                      disabled={disabled}
                      onClick={() => void onToggleTrackProp(trackId, 'muted')}
                      title={cfg?.muted ? tt('取消静音', 'Unmute track') : tt('轨道静音', 'Mute track')}
                      aria-label={cfg?.muted ? tt('取消静音', 'Unmute track') : tt('静音', 'Mute track')}
                    >
                      {cfg?.muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                    </button>
                  )}

                  {!isCaption && onRunTool && (
                    <button
                      type="button"
                      className={`zrjd-mini-btn${cfg?.soloed ? ' is-solo-active' : ''}`}
                      disabled={disabled}
                      onClick={() =>
                        void runTool('edit_track', {
                          action: 'update',
                          trackId,
                          soloed: !cfg?.soloed,
                        })
                      }
                      title={cfg?.soloed ? tt('取消独奏', 'Unsolo track') : tt('独奏轨道', 'Solo track')}
                    >
                      <span style={{ fontSize: 10, fontWeight: 700 }}>S</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className={`zrjd-mini-btn ${cfg?.locked ? 'warn' : ''}`}
                    disabled={disabled}
                    onClick={() => void onToggleTrackProp(trackId, 'locked')}
                    title={cfg?.locked ? tt('解锁轨道（允许修改）', 'Unlock track') : tt('锁定轨道（防止误改）', 'Lock track')}
                    aria-label={cfg?.locked ? tt('解锁轨道', 'Unlock track') : tt('锁定轨道', 'Lock track')}
                  >
                    {cfg?.locked ? <Lock size={12} /> : <Unlock size={12} />}
                  </button>
                </div>

                {/* Vertical track height resize handle */}
                <div
                  className="zrjd-track-resize-handle"
                  title={tt('上下拖动调整轨道高度（双击恢复默认）', 'Drag to resize height')}
                  onMouseDown={(e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    const startY = e.clientY;
                    const startH = rowHeight;
                    const onMove = (ev: MouseEvent) => {
                      const nextH = Math.max(
                        TRACK_ROW_MIN_HEIGHT,
                        Math.min(TRACK_ROW_MAX_HEIGHT, Math.round(startH + (ev.clientY - startY))),
                      );
                      setCustomHeights((prev) => ({ ...prev, [trackId]: nextH }));
                    };
                    attachWindowDragListeners(onMove, () => {});
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    setCustomHeights((prev) => {
                      const next = { ...prev };
                      delete next[trackId];
                      return next;
                    });
                  }}
                />
              </div>
            );
          })}

          <div className="zrjd-explicit-track-header-spacer" aria-hidden="true" />
        </div>

        {/* Scrollable Virtualized Track Lanes + Independent Playhead Overlay */}
        <div className="zrjd-lanes-overlay-wrap">
          <TimelinePlayheadOverlay
            pxPerFrame={pxPerFrame}
            lanesRef={lanesRef}
            scrollSyncRef={playheadScrollSyncRef}
            playheadFrameOverride={playheadFrame}
          />
          <ViewportTrackCanvas
            lanesRef={lanesRef}
            headersRef={headersRef}
            timeline={timeline}
            indices={timelineIndices}
            laneWidthPx={laneWidthPx}
            minTimelineFrames={minTimelineFrames}
            totalTrackBottomPx={trackRowLayout.totalBottom}
            fps={fps}
            zoomPxPerSec={zoomPxPerSec}
            pxPerFrame={pxPerFrame}
            playheadFrame={0}
            isPlaying={isPlaying}
            previewAxis={previewAxis}
            previewAxisHoverFrame={previewAxisHoverFrame}
            customHeights={customHeights}
            disabled={disabled}
            activeTool={activeTool}
            isSingleTrackShift={isSingleTrackShift}
            effectiveSelectedIdSet={effectiveSelectedIdSet}
            selectedTransitionId={effectiveSelectedTransitionId}
            selectedCueId={selectedCueId}
            snapping={snapping}
            snapTargets={baseSnapTargets}
            getPlayheadFrame={getPlayheadFrame}
            dragPreview={dragPreview}
            dragCollisionMode={dragCollisionMode}
            dropHoverTrackId={dropHoverTrackId}
            forbiddenDropState={forbiddenDropState}
            altDropClipId={altDropClipId}
            fadeDragPreview={fadeDragPreview}
            volumeDragPreview={volumeDragPreview}
            snapGuideFrame={snapGuideFrame}
            marqueeBox={marqueeBox}
            linkageLines={linkageLines}
            decodeBaseUrl={decodeBaseUrl}
            decodeToken={decodeToken}
            kindLabel={kindLabel}
            frameFromClientX={frameFromClientX}
            onLanesScroll={handleLanesScroll}
            onMouseLeave={handleLanesMouseLeave}
            onCanvasMouseDown={handleLanesCanvasMouseDown}
            onCanvasMouseMove={handleCanvasMouseMove}
            onRulerMouseDown={handleRulerMouseDown}
            onSeekFrame={onSeekFrame}
            onOpenMarkerPopover={handleOpenMarkerPopover}
            onSetDropHoverTrackId={setDropHoverTrackId}
            onSetForbiddenDropState={setForbiddenDropState}
            onSetAltDropClipId={setAltDropClipId}
            onDropAssetOnTrack={handleDropAssetOnTrack}
            onClipMouseDown={handleClipMouseDown}
            onSeamRollMouseDown={handleSeamRollMouseDown}
            onFadeDotMouseDown={handleFadeDotMouseDown}
            onVolumeLineMouseDown={handleVolumeLineMouseDown}
            onClipContextMenu={handleClipContextMenu}
            onClipDoubleClick={handleClipDoubleClick}
            onTransitionMouseDown={handleTransitionMouseDown}
            onTransitionContextMenu={handleTransitionContextMenu}
            onSelectCue={handleSelectCue}
            onApplyEffect={onApplyEffect}
            onSnapGuideChange={setSnapGuideFrame}
            onRunTool={onRunTool}
            onCreateTrack={handleCreateTrack}
            onNotify={notify}
          />
        </div>
        {audioMeterVisible && (
          <div className="zrjd-audio-meter-dock is-timeline" data-audio-meter-dock="timeline">
            <AudioLevelMeter
              audioEngine={audioEngine}
              active={isPlaying}
              orientation="vertical"
              docked
              muted={audioMuted}
              onToggleMute={onToggleAudioMute}
              dockPosition="timeline"
              onSwitchDock={onSwitchAudioMeterDock}
              seekSeq={audioSeekSeq}
            />
          </div>
        )}
      </div>

      {/* Slip Two-Up Preview */}
      {slipPreview && (
        <SlipTwoUpPreview
          item={slipPreview.item}
          srcInFrame={slipPreview.srcInFrame}
          sourceOutFrame={slipPreview.sourceOutFrame}
          appliedDeltaFrames={slipPreview.appliedDeltaFrames}
          clamped={slipPreview.clamped}
          fps={fps}
          decodeBaseUrl={decodeBaseUrl}
          decodeToken={decodeToken}
        />
      )}

      {/* Edge Trim / Fade / Volume Live Tooltip Bubble */}
      {trimTooltip && (
        <div
          className="zrjd-tl-float-tooltip"
          data-trim-tooltip="true"
          style={{
            left: `${Math.max(12, Math.min(window.innerWidth - 240, trimTooltip.clientX + 12))}px`,
            top: `${Math.max(12, trimTooltip.clientY - 36)}px`,
          }}
        >
          {trimTooltip.side === 'seam' ? (
            <>
              {tt('联调接缝', 'Roll Seam')} · {formatFramesTimecode(trimTooltip.startFrame, fps)} ·{' '}
              {tt('左', 'L')} {(trimTooltip.durationInFrames / fps).toFixed(2)}s / {tt('右', 'R')}{' '}
              {((trimTooltip.rightDurationInFrames ?? 0) / fps).toFixed(2)}s (
              {trimTooltip.deltaFrames >= 0
                ? `+${trimTooltip.deltaFrames}f`
                : `${trimTooltip.deltaFrames}f`}
              ){trimTooltip.atLimit ? ` · ${tt('已达边界', 'Limit')}` : ''}
            </>
          ) : (
            <>
              {trimTooltip.side === 'left' ? tt('左裁', 'In') : tt('右裁', 'Out')} ·{' '}
              {formatFramesTimecode(
                trimTooltip.side === 'left'
                  ? trimTooltip.startFrame
                  : trimTooltip.startFrame + trimTooltip.durationInFrames,
                fps,
              )}{' '}
              · {tt('时长', 'Dur')} {(trimTooltip.durationInFrames / fps).toFixed(2)}s (
              {trimTooltip.deltaFrames >= 0
                ? `+${trimTooltip.deltaFrames}f`
                : `${trimTooltip.deltaFrames}f`}
              )
            </>
          )}
        </div>
      )}
      {fadeDragPreview && (
        <div
          className="zrjd-tl-float-tooltip"
          data-fade-tooltip="true"
          style={{
            left: `${Math.max(12, Math.min(window.innerWidth - 200, fadeDragPreview.clientX + 10))}px`,
            top: `${Math.max(12, fadeDragPreview.clientY - 34)}px`,
          }}
        >
          {fadeDragPreview.side === 'in' ? tt('淡入', 'Fade In') : tt('淡出', 'Fade Out')}{' '}
          {(fadeDragPreview.frames / fps).toFixed(2)}s ({fadeDragPreview.frames}f)
        </div>
      )}
      {volumeDragPreview && (
        <div
          className="zrjd-tl-float-tooltip"
          data-volume-tooltip="true"
          style={{
            left: `${Math.max(12, Math.min(window.innerWidth - 200, volumeDragPreview.clientX + 10))}px`,
            top: `${Math.max(12, volumeDragPreview.clientY - 34)}px`,
          }}
        >
          {tt('音量', 'Volume')} {formatVolumeDbText(volumeDragPreview.volume)}
        </div>
      )}

      {/* Track Context Menu */}
      {trackMenu && timeline.tracks[trackMenu.trackId] && (() => {
        const menuPlayheadFrame = getPlayheadFrameLive();
        const tid = trackMenu.trackId;
        const cfg = timeline.tracks[tid]!;
        const kind = trackKindOfTimeline(timeline, tid);
        const plan = computeTrackDeletePlan(timeline, tid);
        const itemsOnTrack = (timeline.itemOrderByTrack[tid] ?? [])
          .map((id) => timeline.items[id])
          .filter((it): it is TimelineItem => Boolean(it));
        const hasLeft = itemsOnTrack.some((it) => it.startFrame < menuPlayheadFrame);
        const hasRight = itemsOnTrack.some((it) => it.startFrame + it.durationInFrames > menuPlayheadFrame);
        const rowH = customHeights[tid] ?? getTrackHeightPx(timeline, tid);

        return (
          <TrackContextMenu
            trackId={tid}
            trackName={cfg.name ?? tid}
            kind={kind}
            x={trackMenu.x}
            y={trackMenu.y}
            hidden={cfg.hidden === true}
            muted={cfg.muted === true}
            soloed={cfg.soloed === true}
            locked={cfg.locked === true}
            canTighten={itemsOnTrack.length >= 1}
            hasContents={plan.hasContents}
            hasSelectable={itemsOnTrack.length > 0}
            hasSelectableLeft={hasLeft}
            hasSelectableRight={hasRight}
            deleteBlockedReason={plan.blockedReason}
            isDefaultImport={localDefaultImport[kind] === tid}
            canSetDefaultImport={!cfg.locked}
            rowHeight={rowH}
            canMoveUp={canMoveTrackInGroup(timeline, tid, 'up')}
            canMoveDown={canMoveTrackInGroup(timeline, tid, 'down')}
            onInsert={
              onRunTool || onInsertAudioAtTrack || onAddAssetToTrack
                ? () => {
                    const insertFrame = getPlayheadFrameLive();
                    if (kind === 'caption') {
                      const cueStartMs = frameToCueStartMs(insertFrame, fps);
                      void runTool('edit_captions', {
                        action: 'cue_add',
                        captionTrackId: tid,
                        json: {
                          text: tt('新建字幕', 'New caption'),
                          startMs: cueStartMs,
                          endMs: cueStartMs + 2000,
                        },
                      });
                    } else if (kind === 'audio') {
                      if (onInsertAudioAtTrack) {
                        void onInsertAudioAtTrack(tid, insertFrame);
                      } else if (
                        selectedLibraryAssetId &&
                        project?.media[selectedLibraryAssetId]?.kind === 'audio' &&
                        onAddAssetToTrack
                      ) {
                        void onAddAssetToTrack(selectedLibraryAssetId, tid, insertFrame);
                      }
                    } else if (kind === 'video') {
                      void runTool('edit_item', {
                        adds: [
                          {
                            type: 'text',
                            track: tid,
                            startFrame: insertFrame,
                            text: tt('标题文字', 'Title'),
                          },
                        ],
                      });
                    }
                  }
                : undefined
            }
            onTighten={() => void runTool('edit_track', { action: 'tighten', trackId: tid })}
            onSelectAll={() => commitSelection(itemsOnTrack.map((i) => i.id))}
            onSelectLeft={() => {
              const curFrame = getPlayheadFrameLive();
              commitSelection(itemsOnTrack.filter((i) => i.startFrame < curFrame).map((i) => i.id));
            }}
            onSelectRight={() => {
              const curFrame = getPlayheadFrameLive();
              commitSelection(
                itemsOnTrack
                  .filter((i) => i.startFrame + i.durationInFrames > curFrame)
                  .map((i) => i.id),
              );
            }}
            onClearTrack={() => {
              if (kind === 'caption') {
                void runTool('edit_captions', {
                  action: 'cue_remove',
                  captionTrackId: tid,
                  json: { clearAll: true },
                });
              } else {
                void runTool('edit_item', {
                  deletes: itemsOnTrack.map((i) => ({ itemId: i.id, ripple: false })),
                });
              }
            }}
            onToggleHidden={() => void onToggleTrackProp(tid, 'hidden')}
            onToggleMuted={() => void onToggleTrackProp(tid, 'muted')}
            onToggleSolo={() =>
              void runTool('edit_track', { action: 'update', trackId: tid, soloed: !cfg.soloed })
            }
            onToggleLocked={() => void onToggleTrackProp(tid, 'locked')}
            onRename={() => {
              setRenamingTrackId(tid);
              setRenameTrackText(cfg.name ?? tid);
            }}
            onSetDefaultImport={() => handleSetDefaultImportTrack(tid)}
            onSetHeight={(h) => {
              setCustomHeights((prev) => {
                const next = { ...prev };
                if (h === null) delete next[tid];
                else next[tid] = h;
                return next;
              });
            }}
            onMoveUp={() => void runTool('edit_track', { action: 'reorder', trackId: tid, direction: 'up' })}
            onMoveDown={() =>
              void runTool('edit_track', { action: 'reorder', trackId: tid, direction: 'down' })
            }
            onDelete={() => handleRequestDeleteTrack(tid)}
            onClose={() => setTrackMenu(null)}
          />
        );
      })()}

      {/* Clip Context Menu */}
      {clipMenu && (() => {
        const menuPlayheadFrame = getPlayheadFrameLive();
        const selectedLibAsset = selectedLibraryAssetId
          ? project?.media[selectedLibraryAssetId]
          : undefined;
        const canReplaceWithLib = Boolean(
          selectedLibAsset &&
            (clipMenu.item.kind === 'audio') === (selectedLibAsset.kind === 'audio'),
        );
        return (
        <ClipContextMenu
          item={clipMenu.item}
          timeline={timeline}
          selectedIds={effectiveSelectedIds}
          playheadFrame={menuPlayheadFrame}
          x={clipMenu.x}
          y={clipMenu.y}
          canPaste={Boolean(canPaste)}
          canPasteFx={Boolean(canPasteFx)}
          canReplaceClip={canReplaceWithLib}
          onCut={() => void onCut?.(clipMenu.item.id)}
          onCopy={() => onCopy?.(clipMenu.item.id)}
          onPaste={() => void onPaste?.()}
          onCopyFx={() => onCopyAttributes?.(clipMenu.item.id)}
          onPasteFx={() => void onPasteAttributes?.(clipMenu.item.id)}
          onReplaceClip={
            selectedLibraryAssetId && onRunTool
              ? () => {
                  void runTool('edit_timeline_ops', {
                    action: 'replace_clip',
                    itemId: clipMenu.item.id,
                    assetId: selectedLibraryAssetId,
                  });
                }
              : undefined
          }
          onSplit={() => {
            if (onRunTool) {
              void runTool('split_item', { itemId: clipMenu.item.id, atFrame: getPlayheadFrameLive() });
            } else {
              void onSplitAtPlayhead();
            }
          }}
          onTrimLeft={() => void handleTrimEdgeToPlayhead('left', clipMenu.item.id)}
          onTrimRight={() => void handleTrimEdgeToPlayhead('right', clipMenu.item.id)}
          onDuplicate={() => void onDuplicateSelected()}
          onDetachAudio={() => {
            if (onRunTool) {
              void runTool('edit_timeline_ops', {
                action: 'detach_audio',
                itemId: clipMenu.item.id,
              });
            }
          }}
          onToggleDisabled={() => {
            const nextDisabled = !(clipMenu.item.pictureDisabled === true);
            const ids = getBatchIdsFor(clipMenu.item.id);
            void runTool('edit_item', {
              updates: ids.map((id) => ({ itemId: id, pictureDisabled: nextDisabled })),
            });
          }}
          onSetSpeed={(rate) => {
            const clamped = Math.max(MIN_SPEED_RATE, Math.min(MAX_SPEED_RATE, rate));
            const speedRate = Number(clamped.toFixed(4));
            const targetIds = getBatchIdsFor(clipMenu.item.id);
            const updates = targetIds
              .map((id) => timeline.items[id])
              .filter(
                (it): it is TimelineItem =>
                  Boolean(it) &&
                  !timeline.tracks[it.track]?.locked &&
                  ['video', 'audio', 'gif', 'sequence'].includes(it.kind),
              )
              .map((it) => {
                const sourceSpan = Math.max(
                  1,
                  Math.round(it.durationInFrames * (it.playbackRate ?? 1)),
                );
                const resultingFrames = Math.max(1, Math.round(sourceSpan / clamped));
                return {
                  itemId: it.id,
                  playbackRate: speedRate,
                  durationInFrames: resultingFrames,
                  scaleKeyframes: true,
                };
              });
            if (updates.length > 0) {
              void runTool('edit_item', { updates });
            }
          }}
          onGroup={() => void handleGroupSelection(false)}
          onUngroup={() => void handleGroupSelection(true)}
          onPackCompound={() => void handlePackCompound()}
          onUnpackCompound={() =>
            void runTool('manage_timelines', {
              action: 'unpack_compound',
              itemId: clipMenu.item.id,
            })
          }
          onEnterSubdraft={(tid) => {
            if (onEnterSubdraft) onEnterSubdraft(tid);
            else if (onSwitchTimeline) onSwitchTimeline(tid);
          }}
          onToggleBindMainTrack={() => {
            const it = clipMenu.item;
            if (it.mainClipId) {
              void runTool('edit_item', {
                updates: [{ itemId: it.id, mainClipId: null }],
              });
            } else {
              const targetMain = findOverlappingMainClip(
                timeline,
                it.startFrame,
                it.durationInFrames,
              );
              if (targetMain) {
                void runTool('edit_item', {
                  updates: [{ itemId: it.id, mainClipId: targetMain.id }],
                });
              }
            }
          }}
          onAddMarker={() => void handleAddMarker(true)}
          onRippleDelete={() => void handleDeleteBatch(getBatchIdsFor(clipMenu.item.id), true)}
          onDelete={() => void handleDeleteBatch(getBatchIdsFor(clipMenu.item.id), false)}
          onClose={() => setClipMenu(null)}
        />
        );
      })()}

      {/* Transition Context Menu */}
      {transitionMenu && (
        <TransitionContextMenu
          transition={transitionMenu.transition}
          fps={fps}
          locked={timeline.tracks[transitionMenu.transition.trackId]?.locked === true}
          isAudioTrack={trackKindOfTimeline(timeline, transitionMenu.transition.trackId) === 'audio'}
          x={transitionMenu.x}
          y={transitionMenu.y}
          onSetDuration={(durationInFrames) => {
            void runTool('edit_item', {
              updates: [
                {
                  type: 'transition',
                  id: transitionMenu.transition.id,
                  durationInFrames,
                },
              ],
            });
          }}
          onReplaceType={(nextType: TransitionType) => {
            void runTool('edit_item', {
              updates: [
                {
                  type: 'transition',
                  id: transitionMenu.transition.id,
                  transitionType: nextType,
                },
              ],
            });
          }}
          onDelete={() => {
            void runTool('edit_item', {
              deletes: [{ type: 'transition', id: transitionMenu.transition.id }],
            });
          }}
          onClose={() => setTransitionMenu(null)}
        />
      )}

      {/* Marker Popover */}
      {markerPopover && (
        <MarkerPopover
          marker={markerPopover.marker}
          fps={fps}
          x={markerPopover.x}
          y={markerPopover.y}
          onUpdate={(patch) => {
            if (markerPopover.marker.id.startsWith('mk-pending-')) return;
            void runTool('manage_markers', {
              action: 'update',
              markerId: markerPopover.marker.id,
              ...patch,
            });
          }}
          onDelete={() => {
            if (markerPopover.marker.id.startsWith('mk-pending-')) return;
            void runTool('manage_markers', {
              action: 'delete',
              markerId: markerPopover.marker.id,
            });
          }}
          onClose={() => setMarkerPopover(null)}
        />
      )}

      {/* Non-Empty Track Delete Confirmation Dialog */}
      {deleteConfirmTrack && (
        <ModalShell
          ariaLabel={tt('确认删除轨道', 'Confirm Track Deletion')}
          onClose={() => setDeleteConfirmTrack(null)}
        >
            <div className="zrjd-modal-header">
              <h3>{tt('确认删除轨道', 'Confirm Track Deletion')}</h3>
            </div>
            <div className="zrjd-modal-body">
              <p style={{ margin: 0, fontSize: 13 }}>
                {tt(
                  '轨道「{name}」包含 {count} 个片段或字幕内容，删除将一并移除并可撤销，确定删除？',
                  'Track "{name}" contains {count} item(s). Deleting it will remove them (undoable). Continue?',
                  {
                    name: deleteConfirmTrack.trackName,
                    count: deleteConfirmTrack.itemCount,
                  },
                )}
              </p>
            </div>
            <div className="zrjd-modal-footer">
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                onClick={() => setDeleteConfirmTrack(null)}
              >
                {tt('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
                onClick={() => {
                  const tid = deleteConfirmTrack.trackId;
                  setDeleteConfirmTrack(null);
                  void runTool('edit_track', { action: 'delete', trackId: tid, cascade: true });
                }}
              >
                {tt('确定删除', 'Delete Track')}
              </button>
            </div>
        </ModalShell>
      )}
    </section>
  );
}
