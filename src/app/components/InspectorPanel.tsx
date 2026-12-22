import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject, type ReactNode } from 'react';
import { ArrowRightLeft, ChevronDown, ChevronLeft, ChevronRight, Plus, RotateCcw, Search, Sparkles, Trash2, Volume2, X } from 'lucide-react';
import {
  ASPECT_PRESETS,
  CAPTION_STYLES,
  CLIP_BLEND_MODES,
  CLIP_MASK_PRESETS,
  EXPLAINER_CARD_STYLE_OPTIONS,
  EXPLAINER_THEMES,
  EXPLAINER_THEME_OPTIONS,
  FX_CATALOG,
  LUT_CATALOG,
  PAPER_PRESET_IDS,
  TEXT_STYLE_PRESETS,
  TRANSITION_LABELS,
  TRANSITION_ORDER,
  VECTOR_SHAPE_KINDS,
  captionStyleFor,
} from '../../core/catalogs';
import type {
  CaptionsData,
  ClipBlendMode,
  ClipEffect,
  ClipEffectValue,
  ClipMask,
  KeyframeEasing,
  KeyframeProp,
  MaskPresetId,
  TimelineDoc,
  TimelineItem,
  TrackId,
  TransitionItem,
  WatermarkPosition,
  ZoomShape,
} from '../../core/types';
import { getClipDisplayName, timelineTrackIds } from '../../core/schema';
import {
  TORN_PAPER_MASK_DATA_URL,
  TV_WINDOW_MASK_DATA_URL,
  sampleKeyframes,
  upsertKeyframe,
} from '../../core/keyframes';
import { PillSelect } from './ui/PillSelect';
import { SegmentedTabsContainer, SlideTabPanel } from './ui/SegmentedTabs';
import { tCatalog } from '../i18n/dict';
import { useT } from '../i18n/locale';
import { saveUserTextStyle } from '../utils/savedTextStyles';
import {
  CAPTION_SCALE_MAX,
  CAPTION_SCALE_MIN,
  CAPTION_SCALE_STEP,
  TEXT_DESIGN_PX_DEFAULT,
  TEXT_SCALE_MAX,
  TEXT_SCALE_MIN,
  TEXT_SCALE_STEP,
  captionRatioToScale,
  captionScaleToRatio,
  formatFontSizeScale,
  textPxToScale,
  textScaleToPx,
} from '../utils/fontSizeScale';
import {
  buildFontWeightSelectOptions,
  normalizeFontWeight,
  resolveFontWeightForSelection,
} from '../utils/fontWeight';
import { formatAspectLabel } from '../utils/format';
import type { ActiveSubSelection } from '../types';
import { FontPickerDropdown } from './FontPickerModal';
import { BackgroundFillControl } from './inspector/BackgroundFillControl';
import { KeyframeCurveEditor } from './inspector/KeyframeCurveEditor';
import { KeyframeRowControls, findAdjacentKeyframes } from './inspector/KeyframeRowControls';
import { PictureAnimationControl } from './inspector/PictureAnimationControl';
import { ScalarControl } from './inspector/ScalarControl';
import { SubtitleListPanel, type UpdateCaptionsResult } from './library/SubtitleListPanel';
import { formatShortcutForDisplay } from '../shortcuts';
import {
  buildReplaceUpdates,
  buildSingleCueReplaceUpdate,
  filterCuesByQuery,
  resolveCueSeekFrame,
} from '../utils/subtitleListUtils';
import { extractEditableCuesForTrack, trackKindOfTimeline } from './timeline/timelineUtils';

type InspectorTab = 'basic' | 'audio' | 'speed' | 'animation' | 'mask' | 'effects' | 'adjust';

const INSPECTOR_TAB_ORDER: readonly InspectorTab[] = [
  'basic',
  'audio',
  'speed',
  'animation',
  'mask',
  'effects',
  'adjust',
];

const QUICK_SPEED_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

const ZOOM_SHAPE_OPTIONS: ReadonlyArray<{ id: 'none' | ZoomShape; zh: string; en: string }> = [
  { id: 'none', zh: '不启用推拉', en: 'None' },
  { id: 'slow-push', zh: '平滑慢推近', en: 'Smooth Push In' },
  { id: 'ease-in', zh: '缓入推近', en: 'Ease-In Zoom' },
  { id: 'punch', zh: '强调推进', en: 'Punch Zoom' },
  { id: 'zoom-out', zh: '由近拉远', en: 'Zoom Out' },
  { id: 'bounce', zh: '弹性缩放', en: 'Bounce Zoom' },
  { id: 'hold', zh: '固定局部放大', en: 'Hold Magnify' },
];

const QUICK_EFFECT_IDS = [
  'builtin:fx-local-mosaic',
  'builtin:fx-film-grain',
  'builtin:fx-vignette',
  'builtin:fx-soft-blur',
] as const;

function toHexColor(raw: unknown, fallback = '#000000'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    const r = trimmed[1]!;
    const g = trimmed[2]!;
    const b = trimmed[3]!;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return fallback;
}

function rgbArrayToHex(raw: unknown, fallbackRgb: readonly number[]): string {
  const arr =
    Array.isArray(raw) && raw.length >= 3 && raw.slice(0, 3).every((n) => typeof n === 'number' && Number.isFinite(n))
      ? raw
      : fallbackRgb;
  const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  const hex = (b: number) => b.toString(16).padStart(2, '0');
  return `#${hex(toByte(Number(arr[0] ?? 0)))}${hex(toByte(Number(arr[1] ?? 0)))}${hex(toByte(Number(arr[2] ?? 0)))}`;
}

function hexToRgbArray(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return null;
  const r4 = (v: number) => Math.round((v / 255) * 10000) / 10000;
  return [r4(parseInt(m[1]!, 16)), r4(parseInt(m[2]!, 16)), r4(parseInt(m[3]!, 16))];
}

function detectMaskPresetValue(mask?: ClipMask): string {
  if (!mask) return 'none';
  if (mask.type === 'image') {
    if (mask.maskSrc === TORN_PAPER_MASK_DATA_URL) return 'torn-paper';
    if (mask.maskSrc === TV_WINDOW_MASK_DATA_URL) return 'tv-window';
    return 'torn-paper';
  }
  if (mask.type === 'rectangle' && (mask.cornerRadius ?? 0) > 0) {
    return 'rounded';
  }
  if (mask.type === 'polygon' && mask.points?.length === 4) {
    const p0 = mask.points[0]!;
    const p1 = mask.points[1]!;
    if (Math.abs(p0[0] - 0.5) < 0.02) return 'diamond';
    if (Math.abs(p0[0] - 0.22) < 0.02) return 'slant-right';
    if (Math.abs(p0[0] - 0.12) < 0.02 && Math.abs(p1[0] - 0.78) < 0.02) return 'slant-left';
    if (Math.abs(p0[0] - 0.24) < 0.02) return 'trapezoid';
    return 'free-quad';
  }
  return mask.type;
}

function InspectorSection({
  title,
  badge,
  defaultOpen = true,
  onReset,
  resetDisabled,
  resetLabel = '重置',
  children,
}: {
  title: string;
  badge?: string;
  defaultOpen?: boolean;
  onReset?: () => void;
  resetDisabled?: boolean;
  resetLabel?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="zrjd-insp-group" data-open={open ? 'true' : 'false'}>
      <div className="zrjd-insp-section-head">
        <button
          type="button"
          className="zrjd-insp-section-toggle"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
        >
          <span className="zrjd-insp-section-title">{title}</span>
          {badge && <span className="zrjd-badge">{badge}</span>}
          <span className="zrjd-insp-section-chevron" aria-hidden="true">
            <ChevronDown size={13} />
          </span>
        </button>
        {onReset && (
          <button
            type="button"
            className="zrjd-insp-reset-btn"
            disabled={resetDisabled}
            onClick={(e) => {
              e.stopPropagation();
              onReset();
            }}
          >
            {resetLabel}
          </button>
        )}
      </div>
      <div
        className="zrjd-insp-section-collapse"
        data-open={open ? 'true' : 'false'}
        aria-hidden={!open}
        inert={!open ? true : undefined}
      >
        <div className="zrjd-insp-section-inner">
          <div className="zrjd-insp-section-body">{children}</div>
        </div>
      </div>
    </div>
  );
}

export interface InspectorPanelProps {
  timeline: TimelineDoc;
  selectedItem: TimelineItem | null;
  selectedItems?: TimelineItem[];
  playheadFrame?: number;
  playheadFrameRef?: MutableRefObject<number>;
  getPlayheadFrame?: () => number;
  disabled: boolean;
  decodeBaseUrl?: string;
  decodeToken?: string;
  onSeekFrame?: (frame: number) => void;
  onUpdateItem: (itemId: string, patch: Record<string, unknown>) => Promise<void>;
  onUpdateItemsBatch?: (updates: Array<Record<string, unknown>>) => Promise<void>;
  onUpdateItemProps: (itemId: string, propsPatch: Record<string, unknown>) => Promise<void>;
  onUpdateEffect: (itemId: string, effectId: string, overrides: Record<string, ClipEffectValue>) => Promise<void>;
  onRemoveEffect: (itemId: string, effectId: string) => Promise<void>;
  onApplyQuickEffect?: (itemId: string, assetId: string) => Promise<void>;
  onSetZoom?: (
    itemId: string,
    zoom: { shape: ZoomShape; magnification: number } | null,
  ) => Promise<void>;
  onApplyTransition?: (
    outgoingItemId: string,
    incomingItemId: string,
    transitionType: string,
    durationInFrames?: number,
  ) => Promise<void>;
  onUpdateTransition?: (
    transitionId: string,
    patch: { transitionType?: string; durationInFrames?: number },
  ) => Promise<void>;
  onRemoveTransition?: (transitionId: string) => Promise<void>;
  onSetAspectRatio: (ratio: string, fit: 'contain' | 'cover') => Promise<void>;
  onUpdateWatermark: (patch: Record<string, unknown>) => Promise<void>;
  onApplyTrackBackgroundFill?: (
    trackId: string,
    patch: {
      backgroundFill?: boolean;
      backgroundFillMode?: 'blur' | 'solid';
      backgroundFillColor?: string;
      backgroundFillStrength?: number;
    },
  ) => Promise<void>;
  onToast?: (msg: string) => void;
  selectedSubTarget?: ActiveSubSelection | null;
  onSelectSubTarget?: (target: ActiveSubSelection | null) => void;
  selectedCueId?: string | null;
  selectedCueSeq?: number;
  onSelectCue?: (cueId: string | null, opts?: { fromPlaybackFollow?: boolean }) => void;
  isPlaying?: boolean;
  onUpdateCaptions?: (args: Record<string, unknown>) => Promise<UpdateCaptionsResult>;
  onOpenTranscriptWorkspace?: () => void;
  onOpenEffectsLibrary?: () => void;
  drawerMode?: boolean;
  drawerOpen?: boolean;
  onCloseDrawer?: () => void;
}

export const InspectorPanel = memo(function InspectorPanel({
  timeline,
  selectedItem,
  selectedItems,
  playheadFrame,
  playheadFrameRef,
  getPlayheadFrame,
  disabled,
  decodeBaseUrl,
  decodeToken,
  onSeekFrame,
  onUpdateItem,
  onUpdateItemsBatch,
  onUpdateItemProps,
  onUpdateEffect,
  onRemoveEffect,
  onApplyQuickEffect,
  onSetZoom,
  onApplyTransition,
  onUpdateTransition,
  onRemoveTransition,
  onSetAspectRatio,
  onUpdateWatermark,
  onApplyTrackBackgroundFill,
  onToast,
  selectedSubTarget,
  onSelectSubTarget,
  selectedCueId = null,
  selectedCueSeq = 0,
  onSelectCue,
  isPlaying = false,
  onUpdateCaptions,
  onOpenTranscriptWorkspace,
  onOpenEffectsLibrary,
  drawerMode = false,
  drawerOpen = true,
  onCloseDrawer,
}: InspectorPanelProps) {
  const { locale, tt } = useT();
  const tabGroupId = useId();
  const [activeTab, setActiveTab] = useState<InspectorTab>('basic');
  const tabsWrapRef = useRef<HTMLDivElement | null>(null);
  const [tabScrollState, setTabScrollState] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });

  const syncTabScrollState = useCallback(() => {
    const scroller = tabsWrapRef.current?.querySelector<HTMLElement>('.zrjd-insp-tabs');
    if (!scroller) {
      setTabScrollState({ left: false, right: false });
      return;
    }
    const left = scroller.scrollLeft > 2;
    const right = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2;
    setTabScrollState((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);
  const autoTabRestoreRef = useRef<{ prevTab: InspectorTab; appliedTab: InspectorTab } | null>(null);
  const [captionInspectorTab, setCaptionInspectorTab] = useState<'list' | 'style'>('list');
  const [captionSearch, setCaptionSearch] = useState('');
  const [captionReplaceOpen, setCaptionReplaceOpen] = useState(false);
  const [captionReplace, setCaptionReplace] = useState('');
  const [captionTrackOverride, setCaptionTrackOverride] = useState<TrackId | null>(null);
  const [draftStartFrame, setDraftStartFrame] = useState('');
  const [draftDuration, setDraftDuration] = useState('');
  const [saveStyleOpen, setSaveStyleOpen] = useState(false);
  const [saveStyleName, setSaveStyleName] = useState('');
  const [targetSecDraft, setTargetSecDraft] = useState('');
  const [openCurveProp, setOpenCurveProp] = useState<KeyframeProp | null>(null);
  const [normalizingLoudness, setNormalizingLoudness] = useState(false);
  const [watermarkTextDraft, setWatermarkTextDraft] = useState('');
  const watermarkComposingRef = useRef(false);
  const [textContentDraft, setTextContentDraft] = useState('');
  const textContentComposingRef = useRef(false);

  const captionTracks = useMemo(() => {
    const ids = timelineTrackIds(timeline).filter(
      (tid) => trackKindOfTimeline(timeline, tid) === 'caption',
    );
    return ids.length > 0 ? ids : ['C1'];
  }, [timeline]);

  useEffect(() => {
    setCaptionTrackOverride(null);
  }, [selectedCueId]);

  const cueTrackLookup = useMemo(() => {
    const map = new Map<string, TrackId>();
    for (const tid of captionTracks) {
      const cues = extractEditableCuesForTrack(timeline, tid);
      for (const cue of cues) {
        if (!map.has(cue.id)) {
          map.set(cue.id, tid);
        }
      }
    }
    return map;
  }, [captionTracks, timeline]);

  const activeCaptionTrackId = useMemo(() => {
    if (captionTrackOverride && captionTracks.includes(captionTrackOverride)) {
      return captionTrackOverride;
    }
    if (selectedCueId) {
      const matchedTrack = cueTrackLookup.get(selectedCueId);
      if (matchedTrack) return matchedTrack;
    }
    return captionTracks[0] ?? 'C1';
  }, [captionTrackOverride, captionTracks, cueTrackLookup, selectedCueId]);

  const activeItems: TimelineItem[] =
    selectedItems && selectedItems.length > 0
      ? selectedItems
      : selectedItem
        ? [selectedItem]
        : [];
  const primaryItem = activeItems[0] ?? selectedItem;
  const selectedExplainers = activeItems.filter((it) => it.kind === 'motion-graphic');
  const isMulti = activeItems.length > 1;
  const isTrackLocked = activeItems.some((it) => timeline.tracks[it.track]?.locked === true);
  const controlsDisabled = disabled || isTrackLocked;

  const safeFps = Math.max(1, timeline.fps || 30);

  const captionSearchInputRef = useRef<HTMLInputElement | null>(null);
  const captionReplaceInputRef = useRef<HTMLInputElement | null>(null);
  const captionScrollRef = useRef<HTMLDivElement | null>(null);
  const hasSelectedCue = Boolean(selectedCueId);
  const captionTrackCues = useMemo(
    () =>
      !primaryItem && hasSelectedCue && onUpdateCaptions
        ? extractEditableCuesForTrack(timeline, activeCaptionTrackId)
        : [],
    [primaryItem, hasSelectedCue, onUpdateCaptions, timeline, activeCaptionTrackId],
  );
  const matchedCaptionCues = useMemo(
    () => filterCuesByQuery(captionTrackCues, captionSearch),
    [captionTrackCues, captionSearch],
  );
  const captionReplacePreview = useMemo(
    () => buildReplaceUpdates(captionTrackCues, captionSearch, captionReplace),
    [captionTrackCues, captionSearch, captionReplace],
  );
  const firstReplaceMatch = useMemo(() => {
    if (!captionReplaceOpen || !captionSearch.trim()) return null;
    for (const cue of captionTrackCues) {
      const res = buildSingleCueReplaceUpdate(cue, captionSearch, captionReplace);
      if (res) return { cue, ...res };
    }
    return null;
  }, [captionReplaceOpen, captionTrackCues, captionSearch, captionReplace]);
  useEffect(() => {
    if (captionInspectorTab === 'list' && captionSearch.trim() && captionScrollRef.current) {
      captionScrollRef.current.scrollTop = 0;
    }
  }, [captionSearch, captionInspectorTab]);

  useEffect(() => {
    setOpenCurveProp(null);
    if (primaryItem) {
      setDraftStartFrame(String(primaryItem.startFrame));
      setDraftDuration(String(primaryItem.durationInFrames));
      setTargetSecDraft((primaryItem.durationInFrames / safeFps).toFixed(2));
      if (!textContentComposingRef.current) {
        setTextContentDraft(String(primaryItem.props?.text ?? ''));
      }
    } else {
      setDraftStartFrame('');
      setDraftDuration('');
      setTargetSecDraft('');
      setTextContentDraft('');
    }
  }, [primaryItem?.id, primaryItem?.startFrame, primaryItem?.durationInFrames, primaryItem?.props?.text, safeFps]);

  useEffect(() => {
    if (!watermarkComposingRef.current) {
      setWatermarkTextDraft(timeline.watermark?.text ?? '');
    }
  }, [timeline.watermark?.text]);

  const primaryId = primaryItem?.id;
  const activeKeySignature = activeItems.map((it) => `${it.id}:${it.kind}`).join(',');
  const availableTabs: Record<InspectorTab, boolean> = useMemo(
    () =>
      primaryId
        ? {
            basic: activeItems.some((it) => it.kind !== 'audio'),
            audio: activeItems.every((it) => it.kind === 'audio' || it.kind === 'video'),
            speed: activeItems.every(
              (it) => it.kind === 'audio' || it.kind === 'video' || it.kind === 'sequence',
            ),
            animation: activeItems.every(
              (it) => it.kind !== 'audio' && it.kind !== 'mosaic' && it.kind !== 'camera',
            ),
            mask: activeItems.every(
              (it) => it.kind !== 'audio' && it.kind !== 'mosaic' && it.kind !== 'camera',
            ),
            effects: activeItems.every((it) => it.kind !== 'audio' && it.kind !== 'camera'),
            adjust: activeItems.every(
              (it) => it.kind !== 'audio' && it.kind !== 'mosaic' && it.kind !== 'camera',
            ),
          }
        : {
            basic: true,
            audio: false,
            speed: false,
            animation: false,
            mask: false,
            effects: false,
            adjust: false,
          },
    [primaryId, activeKeySignature],
  );

  const fallbackTab = INSPECTOR_TAB_ORDER.find((tabId) => availableTabs[tabId]) ?? 'basic';
  const visibleTab = availableTabs[activeTab] ? activeTab : fallbackTab;

  useEffect(() => {
    const wrap = tabsWrapRef.current;
    const scroller = wrap?.querySelector<HTMLElement>('.zrjd-insp-tabs');
    if (!scroller) return;
    syncTabScrollState();
    const onScroll = () => syncTabScrollState();
    const onWheel = (e: WheelEvent) => {
      if (scroller.scrollWidth <= scroller.clientWidth + 2) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        scroller.scrollLeft += e.deltaY;
      }
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', onWheel, { passive: false });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => syncTabScrollState()) : null;
    ro?.observe(scroller);
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      ro?.disconnect();
    };
  }, [syncTabScrollState, primaryId, activeKeySignature]);

  useEffect(() => {
    const activeBtn = document.getElementById(`${tabGroupId}-${visibleTab}-tab`);
    activeBtn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    syncTabScrollState();
  }, [tabGroupId, visibleTab, syncTabScrollState]);

  useEffect(() => {
    if (!availableTabs[activeTab] && activeTab !== fallbackTab) {
      setActiveTab(fallbackTab);
    }
  }, [activeTab, fallbackTab, availableTabs.basic, availableTabs.audio, availableTabs.speed, availableTabs.animation, availableTabs.mask, availableTabs.effects, availableTabs.adjust]);

  useEffect(() => {
    if (!selectedSubTarget || !primaryItem) {
      const pending = autoTabRestoreRef.current;
      if (pending) {
        autoTabRestoreRef.current = null;
        if (activeTab === pending.appliedTab && availableTabs[pending.prevTab]) {
          setActiveTab(pending.prevTab);
        }
      }
      return;
    }
    let targetTab: InspectorTab | null = null;
    if (selectedSubTarget.kind === 'transition') {
      if (availableTabs.animation) targetTab = 'animation';
    } else if (selectedSubTarget.itemId === primaryItem.id) {
      if (selectedSubTarget.kind === 'effect' && availableTabs.effects) {
        targetTab = 'effects';
      } else if (selectedSubTarget.kind === 'mask' && availableTabs.mask) {
        targetTab = 'mask';
      }
    }
    if (targetTab && activeTab !== targetTab) {
      if (!autoTabRestoreRef.current) {
        autoTabRestoreRef.current = { prevTab: activeTab, appliedTab: targetTab };
      } else {
        autoTabRestoreRef.current.appliedTab = targetTab;
      }
      setActiveTab(targetTab);
    }
  }, [selectedSubTarget, primaryItem?.id, availableTabs.effects, availableTabs.mask, availableTabs.animation]);

  const resolveSharedNumber = (
    getter: (it: TimelineItem) => number | undefined,
    fallback: number,
  ): { value: number; mixed: boolean } => {
    if (activeItems.length === 0) return { value: fallback, mixed: false };
    const first = getter(activeItems[0]!) ?? fallback;
    for (let i = 1; i < activeItems.length; i += 1) {
      const val = getter(activeItems[i]!) ?? fallback;
      if (Math.abs(val - first) > 1e-4) {
        return { value: first, mixed: true };
      }
    }
    return { value: first, mixed: false };
  };

  const commitItemPatch = async (patch: Record<string, unknown>) => {
    if (activeItems.length === 0) return;
    if (isMulti && onUpdateItemsBatch) {
      await onUpdateItemsBatch(activeItems.map((it) => ({ itemId: it.id, ...patch })));
      return;
    }
    for (const it of activeItems) {
      await onUpdateItem(it.id, patch);
    }
  };

  const commitPropsPatch = async (propsPatch: Record<string, unknown>) => {
    if (activeItems.length === 0) return;
    if (isMulti && onUpdateItemsBatch) {
      await onUpdateItemsBatch(
        activeItems.map((it) => ({
          itemId: it.id,
          props: { ...(it.props ?? {}), ...propsPatch },
        })),
      );
      return;
    }
    for (const it of activeItems) {
      await onUpdateItemProps(it.id, propsPatch);
    }
  };

  const kindLabel = (kind: string): string => {
    switch (kind) {
      case 'video':
        return tt('视频', 'Video');
      case 'image':
        return tt('图片', 'Image');
      case 'gif':
        return tt('动图', 'GIF');
      case 'svg':
        return tt('矢量图', 'Vector');
      case 'audio':
        return tt('音频', 'Audio');
      case 'text':
        return tt('文字', 'Text');
      case 'solid':
        return tt('底板', 'Backdrop');
      case 'shape':
        return tt('图形', 'Shape');
      case 'motion-graphic':
        return tt('科普图卡', 'Info Card');
      case 'camera':
        return tt('镜头运动', 'Camera');
      case 'mosaic':
        return tt('马赛克', 'Mosaic');
      case 'sequence':
        return tt('复合片段', 'Compound');
      case 'captions':
        return tt('字幕', 'Captions');
      default:
        return kind;
    }
  };

  const paperPresetLabel = (id: string): string => {
    switch (id) {
      case 'none':
        return tt('纯色底板', 'Solid Color');
      case 'custom':
        return tt('自定义配色', 'Custom');
      case 'crimson-archive':
        return tCatalog('深红档案底', locale);
      case 'warm-xuan':
        return tCatalog('暖黄宣纸底', locale);
      case 'charcoal-dossier':
        return tCatalog('暗灰卷宗底', locale);
      case 'ink-blueprint':
        return tCatalog('靛青图纸底', locale);
      default:
        return id;
    }
  };

  const maskPresetLabel = (id: string, fallbackZh: string): string => {
    const enMap: Record<string, string> = {
      rectangle: 'Rectangle',
      rounded: 'Rounded Rectangle',
      circle: 'Circle',
      ellipse: 'Ellipse',
      'slant-right': 'Right Slant',
      'slant-left': 'Left Slant',
      trapezoid: 'Trapezoid',
      diamond: 'Diamond',
      'free-quad': 'Free Quad',
      'torn-paper': 'Torn Paper Edge',
      'tv-window': 'Retro TV Frame',
    };
    return locale === 'en' ? (enMap[id] ?? fallbackZh) : fallbackZh;
  };

  const textStylePresetLabel = (id: string, fallbackZh: string): string => {
    const enMap: Record<string, string> = {
      clean: 'Clean Title',
      outlined: 'Outlined Title',
      boxed: 'Boxed Title',
      'lower-third': 'Lower Third',
      'archival-tag': 'Dark Tag Card',
      'archival-top-tag': 'Top Accent Card',
      'refute-strike': 'Animated Strike',
      'highlighter-mark': 'Highlighter Sweep',
    };
    return locale === 'en' ? (enMap[id] ?? fallbackZh) : fallbackZh;
  };

  const explainerThemeLabel = (value: string, fallbackZh: string): string => {
    const enMap: Record<string, string> = {
      'warm-paper': 'Warm Paper · Brick Red',
      'crimson-archive': 'Crimson Archive · Gold',
      'blueprint-blue': 'Blueprint Blue · Cyan',
      'dark-charcoal': 'Dark Charcoal · Translucent',
      'dark-ink': 'Dark Ink · Warm Gold',
      'modern-clean': 'Clean White · Cobalt',
      'slate-tech': 'Slate Tech · Ice Cyan',
      'editorial-nyt': 'Editorial Paper · Forest',
      'midnight-amber': 'Midnight · Amber',
      'ivory-indigo': 'Ivory · Indigo',
      'transparent-light': 'Transparent · Light Ink',
      'transparent-dark': 'Transparent · Dark Ink',
      custom: 'Custom Theme',
    };
    return locale === 'en' ? (enMap[value] ?? fallbackZh) : fallbackZh;
  };

  const explainerStyleLabel = (value: string, fallbackZh: string): string => {
    const enMap: Record<string, string> = {
      classic: 'Classic Card (Top Accent + Rounded)',
      editorial: 'Editorial Sharp (Square + Border)',
      glass: 'Modern Frosted Glass',
      minimal: 'Minimal Borderless',
      'pill-accent': 'Left Accent Bar',
    };
    return locale === 'en' ? (enMap[value] ?? fallbackZh) : fallbackZh;
  };

  if (!primaryItem && selectedCueId && onUpdateCaptions) {
    const capTrackCfg = timeline.tracks[activeCaptionTrackId];
    const capTrackLocked = capTrackCfg?.locked === true;
    const capControlsDisabled = disabled || capTrackLocked;
    const activeCaps =
      capTrackCfg?.captions ??
      (activeCaptionTrackId === 'C1' || activeCaptionTrackId === captionTracks[0]
        ? timeline.captions
        : undefined);
    const captionTrackReadOnly =
      capTrackLocked ||
      (captionTrackCues.length > 0 &&
        captionTrackCues.every((c) => c.source === 'entry') &&
        !(activeCaps?.words && activeCaps.words.length > 0));
    const captionReplaceDisabled =
      disabled || captionTrackReadOnly || captionTrackCues.length === 0;
    const selectedCaptionCue = captionTrackCues.find((c) => c.id === selectedCueId) ?? null;
    const selectedReplaceMatch =
      captionReplaceOpen && selectedCaptionCue && captionSearch.trim()
        ? buildSingleCueReplaceUpdate(selectedCaptionCue, captionSearch, captionReplace)
        : null;
    const currentReplaceTarget =
      selectedCaptionCue && selectedReplaceMatch
        ? { cue: selectedCaptionCue, ...selectedReplaceMatch }
        : firstReplaceMatch;

    const handleReplaceCurrentCaption = async () => {
      if (captionReplaceDisabled || !currentReplaceTarget) return;
      const replaceTargets = captionTrackCues.filter((cue) =>
        Boolean(buildSingleCueReplaceUpdate(cue, captionSearch, captionReplace)),
      );
      const curTargetIdx = replaceTargets.findIndex((c) => c.id === currentReplaceTarget.cue.id);
      const nextMatch =
        replaceTargets.length > 1 && curTargetIdx >= 0
          ? replaceTargets[(curTargetIdx + 1) % replaceTargets.length]!
          : null;
      const ok = await onUpdateCaptions({
        action: 'cue_update',
        captionTrackId: activeCaptionTrackId,
        json: { cues: [currentReplaceTarget.update] },
      });
      if (ok === false) return;
      if (nextMatch) {
        onSelectCue?.(nextMatch.id);
        onSeekFrame?.(resolveCueSeekFrame(nextMatch.startMs, nextMatch.endMs, timeline.fps));
      }
    };

    const handleReplaceAllCaptions = async () => {
      if (captionReplaceDisabled || captionReplacePreview.updates.length === 0) return;
      const ok = await onUpdateCaptions({
        action: 'cue_update',
        captionTrackId: activeCaptionTrackId,
        json: { cues: captionReplacePreview.updates },
      });
      if (ok === false) return;
      const undoKey = formatShortcutForDisplay('Mod+Z');
      onToast?.(
        tt(
          '已替换 {count} 处（涉及 {cues} 句），可按 {key} 撤回',
          'Replaced {count} match(es) across {cues} cue(s). Press {key} to undo',
          {
            count: captionReplacePreview.replacementCount,
            cues: captionReplacePreview.matchedCues,
            key: undoKey,
          },
        ),
      );
    };
    const baseCapStyle = captionStyleFor(activeCaps?.template);
    const capOverride = activeCaps?.styleOverride ?? {};
    const capLayout = activeCaps?.layout ?? {};
    const capFontFamily = capOverride.fontFamily || baseCapStyle.fontFamily;
    const capFontWeight = normalizeFontWeight(capOverride.fontWeight ?? baseCapStyle.fontWeight, 400);
    const rawCapFontSize = capOverride.fontSize ?? baseCapStyle.fontSize ?? 0.04;
    const capFontRatio =
      rawCapFontSize > 2 ? rawCapFontSize / Math.max(1, timeline.height || 1080) : rawCapFontSize;
    const capFontScale = captionRatioToScale(capFontRatio);
    const capColor = toHexColor(capOverride.color ?? baseCapStyle.color, '#ffffff');
    const capStrokeColor = toHexColor(capOverride.strokeColor ?? baseCapStyle.strokeColor, '#000000');
    const capStrokeWidth = Number(capOverride.strokeWidth ?? baseCapStyle.strokeWidth ?? 0);
    const capAlign = capOverride.textAlign ?? baseCapStyle.textAlign ?? 'center';
    const capScaleX = Number(capLayout.scaleX ?? capLayout.scale ?? 1);
    const capScaleY = Number(capLayout.scaleY ?? capLayout.scale ?? 1);
    const capOffsetXPct = Number(((capLayout.offsetXRatio ?? 0) * 100).toFixed(1));
    const capOffsetYPct = Number(((capLayout.offsetYRatio ?? 0) * 100).toFixed(1));
    const capWidthPct = Math.round((capLayout.widthRatio ?? 0.8) * 100);
    const capRotation = Number((capLayout.rotation ?? 0).toFixed(1));
    const capOpacityPct = Math.round((capLayout.opacity ?? 1) * 100);

    const commitCaptionStyle = (patch: Record<string, unknown>) => {
      void onUpdateCaptions({
        action: 'style',
        captionTrackId: activeCaptionTrackId,
        trackId: activeCaptionTrackId,
        json: patch,
      });
    };

    const commitCaptionLayout = (patch: Record<string, unknown>) => {
      void onUpdateCaptions({
        action: 'layout',
        captionTrackId: activeCaptionTrackId,
        trackId: activeCaptionTrackId,
        json: patch,
      });
    };

    const captionScalarRow = (
      label: string,
      val: number,
      min: number,
      max: number,
      step: number,
      onCommit: (next: number) => void,
      opts?: { defaultValue?: number; formatVal?: (next: number) => string },
    ) => (
      <div className="zrjd-slider-row">
        <div className="zrjd-slider-head" style={{ alignItems: 'center' }}>
          <span>{label}</span>
          <ScalarControl
            ariaLabel={label}
            value={val}
            min={min}
            max={max}
            step={step}
            defaultValue={opts?.defaultValue}
            disabled={capControlsDisabled}
            formatValue={opts?.formatVal}
            onChange={onCommit}
          />
        </div>
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          disabled={capControlsDisabled}
          value={val}
          onChange={(e) => onCommit(Number(e.target.value))}
        />
      </div>
    );

    const hasCapLayoutChange =
      Math.abs(capLayout.offsetXRatio ?? 0) > 1e-4 ||
      Math.abs(capLayout.offsetYRatio ?? 0) > 1e-4 ||
      Math.abs(capScaleX - 1) > 1e-3 ||
      Math.abs(capScaleY - 1) > 1e-3 ||
      Math.abs(capRotation) > 1e-3 ||
      Math.abs((capLayout.widthRatio ?? 0.8) - 0.8) > 1e-3 ||
      Math.abs((capLayout.opacity ?? 1) - 1) > 1e-3;

    return (
      <aside
        className="zrjd-panel zrjd-inspector"
        data-inspector-drawer={drawerMode ? 'true' : 'false'}
        data-drawer-open={drawerMode ? (drawerOpen ? 'true' : 'false') : 'true'}
        aria-hidden={drawerMode && !drawerOpen ? true : undefined}
      >
          <div className="zrjd-inspector-header">
            <div className="zrjd-inspector-header-top">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="zrjd-inspector-heading">{tt('字幕', 'Subtitles')}</span>
                <span className="zrjd-badge" style={{ fontSize: 10.5 }}>
                  {activeCaptionTrackId}
                </span>
              </div>
              <div className="zrjd-inspector-header-actions">
                <button
                  type="button"
                  className="zrjd-icon-btn zrjd-btn-sm"
                  onClick={() => onSelectCue?.(null)}
                  aria-label={tt('取消选中字幕', 'Deselect Subtitle')}
                  title={tt('取消选中字幕（返回工程属性）', 'Deselect Subtitle')}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
          </div>

          <SegmentedTabsContainer
            activeKey={captionInspectorTab}
            className="zrjd-insp-tabs"
            role="tablist"
            aria-label={tt('字幕编辑分类', 'Subtitle Inspector Tabs')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={captionInspectorTab === 'list'}
              className={`zrjd-insp-tab${captionInspectorTab === 'list' ? ' active' : ''}`}
              onClick={() => setCaptionInspectorTab('list')}
            >
              <span>{tt('字幕列表', 'Subtitle List')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={captionInspectorTab === 'style'}
              className={`zrjd-insp-tab${captionInspectorTab === 'style' ? ' active' : ''}`}
              onClick={() => setCaptionInspectorTab('style')}
            >
              <span>{tt('样式与位置', 'Style & Layout')}</span>
            </button>
          </SegmentedTabsContainer>

          {captionInspectorTab === 'list' && (
            <div className="zrjd-sublist-search-bar">
              <div className="zrjd-sublist-search-row">
                <div className="zrjd-input zrjd-input-sm zrjd-sublist-search-field">
                  <Search size={13} className="zrjd-sublist-search-icon" aria-hidden="true" />
                  <input
                    ref={captionSearchInputRef}
                    type="text"
                    className="zrjd-sublist-search-input"
                    value={captionSearch}
                    onChange={(e) => setCaptionSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Escape' && captionSearch) {
                        e.preventDefault();
                        e.stopPropagation();
                        setCaptionSearch('');
                        return;
                      }
                      if (e.key === 'Enter' && captionSearch.trim() && matchedCaptionCues.length > 0) {
                        e.preventDefault();
                        const curIdx = matchedCaptionCues.findIndex((c) => c.id === selectedCueId);
                        const nextIdx = e.shiftKey
                          ? curIdx > 0
                            ? curIdx - 1
                            : matchedCaptionCues.length - 1
                          : curIdx >= 0
                            ? (curIdx + 1) % matchedCaptionCues.length
                            : 0;
                        const target = matchedCaptionCues[nextIdx]!;
                        onSelectCue?.(target.id);
                        onSeekFrame?.(resolveCueSeekFrame(target.startMs, target.endMs, timeline.fps));
                      }
                    }}
                    placeholder={tt('搜索字幕、#序号或时间…', 'Search text, #index or time…')}
                    aria-label={tt('搜索字幕内容', 'Search subtitles')}
                  />
                  {captionSearch.trim() && (
                    <div className="zrjd-sublist-search-suffix">
                      <span
                        className={`zrjd-sublist-search-count${matchedCaptionCues.length === 0 ? ' is-empty' : ''}`}
                      >
                        {matchedCaptionCues.length}/{captionTrackCues.length}
                      </span>
                      <button
                        type="button"
                        className="zrjd-sublist-search-clear"
                        onClick={() => {
                          setCaptionSearch('');
                          captionSearchInputRef.current?.focus();
                        }}
                        aria-label={tt('清空搜索', 'Clear search')}
                        title={tt('清空搜索', 'Clear search')}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className={`zrjd-icon-btn zrjd-btn-sm zrjd-sublist-replace-toggle${captionReplaceOpen ? ' is-active' : ''}`}
                  onClick={() => {
                    const next = !captionReplaceOpen;
                    setCaptionReplaceOpen(next);
                    if (next) {
                      requestAnimationFrame(() => captionReplaceInputRef.current?.focus());
                    }
                  }}
                  aria-expanded={captionReplaceOpen}
                  aria-label={tt('查找并替换', 'Find and Replace')}
                  title={tt('查找并替换', 'Find and Replace')}
                >
                  <ArrowRightLeft size={13} />
                </button>
              </div>
              {captionReplaceOpen && (
                <div className="zrjd-sublist-replace-row">
                  <div className="zrjd-input zrjd-input-sm zrjd-sublist-search-field">
                    <input
                      ref={captionReplaceInputRef}
                      type="text"
                      className="zrjd-sublist-search-input"
                      value={captionReplace}
                      disabled={captionReplaceDisabled}
                      onChange={(e) => setCaptionReplace(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          setCaptionReplaceOpen(false);
                          captionSearchInputRef.current?.focus();
                          return;
                        }
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          void handleReplaceAllCaptions();
                        } else if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleReplaceCurrentCaption();
                        }
                      }}
                      placeholder={tt('替换为…', 'Replace with…')}
                      aria-label={tt('替换为', 'Replace with')}
                    />
                    {captionReplace && (
                      <button
                        type="button"
                        className="zrjd-sublist-search-clear"
                        onClick={() => {
                          setCaptionReplace('');
                          captionReplaceInputRef.current?.focus();
                        }}
                        aria-label={tt('清空替换内容', 'Clear replace text')}
                        title={tt('清空替换内容', 'Clear replace text')}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-sm zrjd-sublist-replace-btn"
                    disabled={captionReplaceDisabled || !currentReplaceTarget}
                    title={tt('替换当前匹配字幕并跳到下一处', 'Replace current match and jump to next')}
                    onClick={() => void handleReplaceCurrentCaption()}
                  >
                    {tt('替换', 'Replace')}
                  </button>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-sm zrjd-btn-primary zrjd-sublist-replace-btn"
                    disabled={captionReplaceDisabled || captionReplacePreview.updates.length === 0}
                    title={tt('替换全部匹配字幕', 'Replace all matches')}
                    onClick={() => void handleReplaceAllCaptions()}
                  >
                    {tt('全部', 'All')}
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="zrjd-inspector-scroll" ref={captionScrollRef}>
            {captionInspectorTab === 'list' ? (
              <SubtitleListPanel
                timeline={timeline}
                activeTrackId={activeCaptionTrackId}
                captionTracks={captionTracks}
                onChangeTrackId={setCaptionTrackOverride}
                searchQuery={captionSearch}
                hideReplaceAction={true}
                playheadFrame={playheadFrame ?? 0}
                playheadFrameRef={playheadFrameRef}
                isPlaying={isPlaying}
                disabled={disabled}
                selectedCueId={selectedCueId}
                selectedCueSeq={selectedCueSeq}
                onSelectCue={onSelectCue}
                onSeekFrame={onSeekFrame}
                onUpdateCaptions={onUpdateCaptions}
                onOpenTranscriptWorkspace={onOpenTranscriptWorkspace}
                onToast={onToast}
              />
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <InspectorSection title={tt('样式与字体', 'Style & Font')}>
                  <label className="zrjd-field">
                    <span>{tt('字幕样式模板', 'Style Preset')}</span>
                    <PillSelect
                      disabled={capControlsDisabled}
                      value={activeCaps?.template ?? 'plain'}
                      aria-label={tt('字幕样式模板', 'Style Preset')}
                      onChange={(val) =>
                        void onUpdateCaptions({
                          action: activeCaps?.enabled ? 'template' : 'enable',
                          captionTrackId: activeCaptionTrackId,
                          trackId: activeCaptionTrackId,
                          templatePreset: val,
                        })
                      }
                      options={CAPTION_STYLES.map((st) => ({
                        value: st.id,
                        label: locale === 'en' ? st.label : st.labelZh,
                      }))}
                    />
                  </label>
                  <div className="zrjd-field">
                    <span>{tt('字幕字体', 'Caption Font')}</span>
                    <FontPickerDropdown
                      aria-label={tt('字幕字体', 'Caption Font')}
                      value={capFontFamily}
                      fontAssetId={capOverride.fontAssetId ?? null}
                      placeholder={tt('选择字幕字体', 'Choose Caption Font')}
                      previewWeight={capFontWeight}
                      disabled={capControlsDisabled}
                      decodeBaseUrl={decodeBaseUrl}
                      decodeToken={decodeToken}
                      onSelect={(choice) =>
                        commitCaptionStyle({
                          fontFamily: choice.fontFamily,
                          fontAssetId: choice.fontAssetId ?? null,
                          fontWeight: resolveFontWeightForSelection(choice, capFontWeight),
                        })
                      }
                    />
                  </div>
                  <label className="zrjd-field">
                    <span>{tt('字重', 'Font Weight')}</span>
                    <PillSelect
                      disabled={capControlsDisabled}
                      value={String(capFontWeight)}
                      aria-label={tt('字重', 'Font Weight')}
                      options={buildFontWeightSelectOptions(capFontWeight, locale)}
                      onChange={(val) => commitCaptionStyle({ fontWeight: Number(val) })}
                    />
                  </label>
                  {captionScalarRow(
                    tt('字号', 'Font Size'),
                    capFontScale,
                    CAPTION_SCALE_MIN,
                    CAPTION_SCALE_MAX,
                    CAPTION_SCALE_STEP,
                    (scale) => commitCaptionStyle({ fontSize: captionScaleToRatio(scale) }),
                    { defaultValue: 8, formatVal: formatFontSizeScale },
                  )}
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <label className="zrjd-field">
                      <span>{tt('文字颜色', 'Text Color')}</span>
                      <input
                        type="color"
                        disabled={capControlsDisabled}
                        value={capColor}
                        onChange={(e) => commitCaptionStyle({ color: e.target.value })}
                      />
                    </label>
                    <label className="zrjd-field">
                      <span>{tt('描边颜色', 'Stroke Color')}</span>
                      <input
                        type="color"
                        disabled={capControlsDisabled}
                        value={capStrokeColor}
                        onChange={(e) => commitCaptionStyle({ strokeColor: e.target.value })}
                      />
                    </label>
                  </div>
                  {captionScalarRow(
                    tt('描边粗细', 'Stroke Width'),
                    capStrokeWidth,
                    0,
                    16,
                    0.5,
                    (v) => commitCaptionStyle({ strokeWidth: v }),
                    { defaultValue: baseCapStyle.strokeWidth ?? 0 },
                  )}
                  <div className="zrjd-field">
                    <span>{tt('对齐方式', 'Alignment')}</span>
                    <div className="zrjd-chip-group">
                      {(
                        [
                          { id: 'left', label: tt('左对齐', 'Left') },
                          { id: 'center', label: tt('居中', 'Center') },
                          { id: 'right', label: tt('右对齐', 'Right') },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          className={`zrjd-chip ${capAlign === opt.id ? 'active' : ''}`}
                          disabled={capControlsDisabled}
                          onClick={() => commitCaptionStyle({ textAlign: opt.id })}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </InspectorSection>

                <InspectorSection
                  title={tt('位置与文本框', 'Position & Box')}
                  resetLabel={tt('重置', 'Reset')}
                  resetDisabled={capControlsDisabled || !hasCapLayoutChange}
                  onReset={() =>
                    commitCaptionLayout({
                      offsetXRatio: 0,
                      offsetYRatio: 0,
                      widthRatio: 0.8,
                      scale: 1,
                      scaleX: 1,
                      scaleY: 1,
                      rotation: 0,
                      opacity: 1,
                    })
                  }
                >
                  {captionScalarRow(
                    tt('水平位置 (%)', 'Horizontal (%)'),
                    capOffsetXPct,
                    -100,
                    100,
                    0.5,
                    (v) => commitCaptionLayout({ offsetXRatio: Number((v / 100).toFixed(4)) }),
                    { defaultValue: 0, formatVal: (v) => `${v.toFixed(1)}%` },
                  )}
                  {captionScalarRow(
                    tt('垂直位置 (%)', 'Vertical (%)'),
                    capOffsetYPct,
                    -100,
                    100,
                    0.5,
                    (v) => commitCaptionLayout({ offsetYRatio: Number((v / 100).toFixed(4)) }),
                    { defaultValue: 0, formatVal: (v) => `${v.toFixed(1)}%` },
                  )}
                  {captionScalarRow(
                    tt('文本框宽度 (%)', 'Text Box Width (%)'),
                    capWidthPct,
                    20,
                    98,
                    1,
                    (v) => commitCaptionLayout({ widthRatio: Number((v / 100).toFixed(4)) }),
                    { defaultValue: 80, formatVal: (v) => `${Math.round(v)}%` },
                  )}
                  {captionScalarRow(
                    tt('旋转 (°)', 'Rotation (°)'),
                    capRotation,
                    -180,
                    180,
                    0.5,
                    (v) => commitCaptionLayout({ rotation: v }),
                    { defaultValue: 0, formatVal: (v) => `${v.toFixed(1)}°` },
                  )}
                  {captionScalarRow(
                    tt('不透明度 (%)', 'Opacity (%)'),
                    capOpacityPct,
                    0,
                    100,
                    1,
                    (v) => commitCaptionLayout({ opacity: Number((v / 100).toFixed(4)) }),
                    { defaultValue: 100, formatVal: (v) => `${Math.round(v)}%` },
                  )}
                  {captionScalarRow(
                    tt('水平拉伸 (%)', 'Width Scale (%)'),
                    Math.round(capScaleX * 100),
                    20,
                    400,
                    1,
                    (v) => commitCaptionLayout({ scaleX: Number((v / 100).toFixed(4)) }),
                    { defaultValue: 100, formatVal: (v) => `${Math.round(v)}%` },
                  )}
                  {captionScalarRow(
                    tt('垂直拉伸 (%)', 'Height Scale (%)'),
                    Math.round(capScaleY * 100),
                    20,
                    400,
                    1,
                    (v) => commitCaptionLayout({ scaleY: Number((v / 100).toFixed(4)) }),
                    { defaultValue: 100, formatVal: (v) => `${Math.round(v)}%` },
                  )}
                </InspectorSection>
              </div>
            )}
          </div>
        </aside>
    );
  }

  if (!primaryItem) {
    const curRatio = formatAspectLabel(timeline.width, timeline.height);
    const wm = timeline.watermark;
    return (
      <aside
        className="zrjd-panel zrjd-inspector"
        data-inspector-drawer={drawerMode ? 'true' : 'false'}
        data-drawer-open={drawerMode ? (drawerOpen ? 'true' : 'false') : 'true'}
        aria-hidden={drawerMode && !drawerOpen ? true : undefined}
      >
        <div className="zrjd-inspector-header">
          <div className="zrjd-inspector-header-top">
            <span className="zrjd-inspector-heading">{tt('工程属性', 'Project Settings')}</span>
            {drawerMode && onCloseDrawer && (
              <button
                type="button"
                className="zrjd-icon-btn zrjd-btn-sm zrjd-inspector-drawer-close"
                onClick={onCloseDrawer}
                aria-label={tt('收起属性面板', 'Collapse Inspector')}
                title={tt('收起属性面板', 'Collapse Inspector')}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <div className="zrjd-inspector-subname">
            {tt('全局画幅比例与全片角标设置', 'Canvas ratio & corner watermark')}
          </div>
        </div>
        <div className="zrjd-inspector-scroll">
          <InspectorSection title={tt('画幅与画面适配', 'Aspect & Framing')}>
            <label className="zrjd-field">
              <span>{tt('画幅比例', 'Aspect Ratio')}</span>
              <PillSelect
                disabled={disabled}
                value={ASPECT_PRESETS.some((p) => p.label === curRatio) ? curRatio : '16:9'}
                aria-label={tt('画幅比例', 'Aspect Ratio')}
                onChange={(val) => void onSetAspectRatio(val, timeline.fit ?? 'contain')}
                options={ASPECT_PRESETS.map((p) => ({
                  value: p.label,
                  label: `${p.label} (${p.width}×${p.height})`,
                }))}
              />
            </label>
            <label className="zrjd-field">
              <span>{tt('默认铺排方式', 'Default Framing')}</span>
              <PillSelect
                disabled={disabled}
                value={timeline.fit ?? 'contain'}
                aria-label={tt('默认铺排方式', 'Default Framing')}
                onChange={(val) =>
                  void onSetAspectRatio(
                    ASPECT_PRESETS.some((p) => p.label === curRatio) ? curRatio : '16:9',
                    val === 'cover' ? 'cover' : 'contain',
                  )
                }
                options={[
                  { value: 'contain', label: tt('完整保留画面（不裁切）', 'Fit Inside (No Crop)') },
                  { value: 'cover', label: tt('铺满整个屏幕（自动裁边）', 'Fill Screen (Auto Crop)') },
                ]}
              />
            </label>
          </InspectorSection>

          <InspectorSection title={tt('全片角标水印', 'Watermark')}>
            <label className="zrjd-check-row">
              <input
                type="checkbox"
                disabled={disabled}
                checked={wm.enabled}
                onChange={(e) => void onUpdateWatermark({ enabled: e.target.checked })}
              />
              <span>{tt('启用角落水印', 'Show Corner Watermark')}</span>
            </label>
            <label className="zrjd-field">
              <span>{tt('水印文字', 'Watermark Text')}</span>
              <input
                type="text"
                className="zrjd-input"
                disabled={disabled}
                value={watermarkTextDraft}
                onCompositionStart={() => {
                  watermarkComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  watermarkComposingRef.current = false;
                  const val = e.currentTarget.value;
                  setWatermarkTextDraft(val);
                  void onUpdateWatermark({ text: val });
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  setWatermarkTextDraft(val);
                  if (!watermarkComposingRef.current && !(e.nativeEvent as InputEvent).isComposing) {
                    void onUpdateWatermark({ text: val });
                  }
                }}
                placeholder={tt('输入水印内容', 'Enter watermark text')}
              />
            </label>
            <label className="zrjd-field">
              <span>{tt('摆放位置', 'Corner Position')}</span>
              <PillSelect
                disabled={disabled}
                value={wm.position}
                aria-label={tt('摆放位置', 'Corner Position')}
                onChange={(val) =>
                  void onUpdateWatermark({ position: val as WatermarkPosition })
                }
                options={[
                  { value: 'tl', label: tt('左上角', 'Top Left') },
                  { value: 'tr', label: tt('右上角', 'Top Right') },
                  { value: 'bl', label: tt('左下角', 'Bottom Left') },
                  { value: 'br', label: tt('右下角', 'Bottom Right') },
                ]}
              />
            </label>
            <div className="zrjd-slider-row">
              <div className="zrjd-slider-head">
                <span>{tt('透明度', 'Opacity')}</span>
                <ScalarControl
                  ariaLabel={tt('水印透明度', 'Watermark Opacity')}
                  value={wm.opacity}
                  min={0}
                  max={1}
                  step={0.05}
                  defaultValue={0.75}
                  disabled={disabled}
                  formatValue={(v) => `${Math.round(v * 100)}%`}
                  onChange={(v) => void onUpdateWatermark({ opacity: v })}
                />
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                disabled={disabled}
                value={wm.opacity}
                onChange={(e) => void onUpdateWatermark({ opacity: Number(e.target.value) })}
              />
            </div>
          </InspectorSection>

          <div className="zrjd-empty-hint">
            {tt('未选中片段', 'No clip selected')}
          </div>
        </div>
      </aside>
    );
  }

  const tr = primaryItem.transform ?? {};
  const mask = primaryItem.mask;
  const props = primaryItem.props ?? {};
  const effects: ClipEffect[] = primaryItem.effects ?? [];
  const bgExtra = primaryItem as TimelineItem & {
    backgroundFillMode?: 'blur' | 'solid';
    backgroundFillColor?: string;
  };

  const scalarRow = (
    label: string,
    val: number,
    min: number,
    max: number,
    step: number,
    onCommit: (next: number) => void,
    opts?: {
      defaultValue?: number;
      mixed?: boolean;
      formatVal?: (next: number) => string;
    },
  ) => (
    <div className="zrjd-slider-row">
      <div className="zrjd-slider-head" style={{ alignItems: 'center' }}>
        <span>{label}</span>
        <ScalarControl
          ariaLabel={label}
          value={val}
          min={min}
          max={max}
          step={step}
          defaultValue={opts?.defaultValue}
          mixed={opts?.mixed}
          disabled={controlsDisabled}
          formatValue={opts?.formatVal}
          onChange={onCommit}
        />
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        disabled={controlsDisabled}
        value={val}
        onChange={(e) => onCommit(Number(e.target.value))}
      />
    </div>
  );

  const effectivePlayhead = playheadFrame ?? primaryItem.startFrame;
  const rawLocalFrame = effectivePlayhead - primaryItem.startFrame;
  const inClipRange = rawLocalFrame >= 0 && rawLocalFrame < primaryItem.durationInFrames;
  const localFrame = Math.max(
    0,
    Math.min(Math.max(0, primaryItem.durationInFrames - 1), rawLocalFrame),
  );

  const commitKeyframeSet = (
    prop: KeyframeProp,
    frame: number,
    value: number,
    easing?: KeyframeEasing,
  ) => {
    const liveGlobal = getPlayheadFrame ? getPlayheadFrame() : effectivePlayhead;
    const liveLocal = Math.max(
      0,
      Math.min(Math.max(0, primaryItem.durationInFrames - 1), liveGlobal - primaryItem.startFrame),
    );
    const targetFrame = frame === localFrame ? liveLocal : frame;
    const existing = primaryItem.keyframes?.[prop];
    const nextList = upsertKeyframe(existing, targetFrame, value, easing);
    void onUpdateItem(primaryItem.id, {
      keyframes: { [prop]: nextList },
    });
  };

  const commitKeyframeRemove = (prop: KeyframeProp, frame: number) => {
    const liveGlobal = getPlayheadFrame ? getPlayheadFrame() : effectivePlayhead;
    const liveLocal = Math.max(
      0,
      Math.min(Math.max(0, primaryItem.durationInFrames - 1), liveGlobal - primaryItem.startFrame),
    );
    const targetFrame = frame === localFrame ? liveLocal : frame;
    const existing = primaryItem.keyframes?.[prop];
    if (!existing?.length) return;
    const nextList = existing.filter((k) => k.frame !== targetFrame);
    if (nextList.length === 0 && openCurveProp === prop) {
      setOpenCurveProp(null);
    }
    void onUpdateItem(primaryItem.id, {
      keyframes: { [prop]: nextList },
    });
  };

  const animatableScalarRow = (
    prop: KeyframeProp,
    label: string,
    val: number,
    min: number,
    max: number,
    step: number,
    onCommitBase: (next: number) => void,
    opts?: {
      defaultValue?: number;
      mixed?: boolean;
      formatVal?: (next: number) => string;
    },
  ) => {
    const kfs = !isMulti ? primaryItem.keyframes?.[prop] : undefined;
    const hasKfs = Boolean(kfs && kfs.length > 0);
    const displayVal = hasKfs && kfs ? sampleKeyframes(kfs, localFrame) : val;
    const curveShowing = !isMulti && openCurveProp === prop;
    const { at, prev } = findAdjacentKeyframes(kfs, localFrame);
    const curveTargetKf = at ?? prev ?? kfs?.[0];
    const sliderDisabled = controlsDisabled || (hasKfs && !inClipRange);

    return (
      <div className="zrjd-slider-row" key={`kf-${prop}`}>
        <div className="zrjd-slider-head" style={{ alignItems: 'center', gap: 4 }}>
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {label}
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <ScalarControl
              ariaLabel={label}
              value={displayVal}
              min={min}
              max={max}
              step={step}
              defaultValue={opts?.defaultValue}
              mixed={!hasKfs && opts?.mixed}
              disabled={sliderDisabled}
              formatValue={opts?.formatVal}
              onChange={(next) => {
                if (hasKfs) {
                  if (inClipRange) commitKeyframeSet(prop, localFrame, next, at?.easing);
                } else {
                  onCommitBase(next);
                }
              }}
            />
            {!isMulti && (
              <KeyframeRowControls
                keyframes={kfs}
                playheadFrame={rawLocalFrame}
                currentValue={displayVal}
                inRange={inClipRange}
                disabled={controlsDisabled}
                curveOpen={curveShowing}
                onAddOrUpdate={(f, v, easing) => commitKeyframeSet(prop, f, v, easing)}
                onRemove={(f) => commitKeyframeRemove(prop, f)}
                onSeek={(targetLocal) => {
                  const abs = primaryItem.startFrame + targetLocal;
                  onSeekFrame?.(abs);
                }}
                onToggleCurve={() => setOpenCurveProp((cur) => (cur === prop ? null : prop))}
              />
            )}
          </div>
        </div>
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          disabled={sliderDisabled}
          value={displayVal}
          onChange={(e) => {
            const next = Number(e.target.value);
            if (hasKfs) {
              if (inClipRange) commitKeyframeSet(prop, localFrame, next, at?.easing);
            } else {
              onCommitBase(next);
            }
          }}
        />
        {curveShowing && curveTargetKf && (
          <KeyframeCurveEditor
            easing={curveTargetKf.easing}
            disabled={controlsDisabled}
            onChange={(nextEasing) =>
              commitKeyframeSet(prop, curveTargetKf.frame, curveTargetKf.value, nextEasing)
            }
            onClose={() => setOpenCurveProp(null)}
          />
        )}
      </div>
    );
  };

  const sharedRate = resolveSharedNumber((it) => it.playbackRate, 1);
  const sharedPosterize = resolveSharedNumber((it) => it.posterizeFps, 0);
  const sharedX = resolveSharedNumber((it) => it.transform?.x, 0);
  const sharedY = resolveSharedNumber((it) => it.transform?.y, 0);
  const sharedScaleX = resolveSharedNumber((it) => it.transform?.scaleX ?? it.transform?.scale, 1);
  const sharedScaleY = resolveSharedNumber((it) => it.transform?.scaleY ?? it.transform?.scale, 1);
  const sharedRot = resolveSharedNumber((it) => it.transform?.rotation, 0);
  const sharedOpacity = resolveSharedNumber((it) => it.transform?.opacity, 1);
  const sharedPersp = resolveSharedNumber((it) => it.transform?.perspective, 0);
  const sharedRotX = resolveSharedNumber((it) => it.transform?.rotateX, 0);
  const sharedRotY = resolveSharedNumber((it) => it.transform?.rotateY, 0);
  const sharedSkewX = resolveSharedNumber((it) => it.transform?.skewX, 0);
  const sharedBrightness = resolveSharedNumber((it) => it.filters?.brightness, 1);
  const sharedContrast = resolveSharedNumber((it) => it.filters?.contrast, 1);
  const sharedSaturate = resolveSharedNumber((it) => it.filters?.saturate, 1);
  const sharedBlur = resolveSharedNumber((it) => it.filters?.blur, 0);
  const sharedVolume = resolveSharedNumber((it) => it.volume, 1);
  const sharedFadeIn = resolveSharedNumber((it) => it.fadeInFrames, 0);
  const sharedFadeOut = resolveSharedNumber((it) => it.fadeOutFrames, 0);
  const sharedAudioFadeIn = resolveSharedNumber(
    (it) => (it.kind === 'video' ? (it.audioFadeInFrames ?? it.fadeInFrames) : it.fadeInFrames),
    0,
  );
  const sharedAudioFadeOut = resolveSharedNumber(
    (it) => (it.kind === 'video' ? (it.audioFadeOutFrames ?? it.fadeOutFrames) : it.fadeOutFrames),
    0,
  );

  const capData =
    primaryItem.kind === 'captions'
      ? ((props.captions as Partial<CaptionsData> | undefined) ?? timeline.captions)
      : null;
  const capStyleDef = capData ? captionStyleFor(capData.template) : null;
  const capRatio = capData?.styleOverride?.fontSize ?? capStyleDef?.fontSize ?? 0.04;
  const capScale = captionRatioToScale(capRatio);
  const capClipFontWeight = normalizeFontWeight(
    capData?.styleOverride?.fontWeight ?? capStyleDef?.fontWeight,
    400,
  );

  const audioTrackIds = timeline.trackOrder.filter(
    (tid) => timeline.tracks[tid]?.kind === 'audio' || tid.startsWith('A'),
  );

  // Adjacent transitions on this clip's track
  const trackOrder = timeline.itemOrderByTrack[primaryItem.track] ?? [];
  const itemTrackIndex = trackOrder.indexOf(primaryItem.id);
  const prevItemId = itemTrackIndex > 0 ? trackOrder[itemTrackIndex - 1] : undefined;
  const nextItemId =
    itemTrackIndex >= 0 && itemTrackIndex + 1 < trackOrder.length
      ? trackOrder[itemTrackIndex + 1]
      : undefined;
  const allTransitions = Object.values(timeline.transitions ?? {}) as TransitionItem[];
  const incomingTransition = !isMulti
    ? allTransitions.find((t) => t.incomingItemId === primaryItem.id)
    : undefined;
  const outgoingTransition = !isMulti
    ? allTransitions.find((t) => t.outgoingItemId === primaryItem.id)
    : undefined;

  const hasBasicTransformChange =
    Math.abs(sharedX.value) > 1e-4 ||
    Math.abs(sharedY.value) > 1e-4 ||
    Math.abs(sharedScaleX.value - 1) > 1e-4 ||
    Math.abs(sharedScaleY.value - 1) > 1e-4 ||
    Math.abs(sharedRot.value) > 1e-4 ||
    Math.abs(sharedOpacity.value - 1) > 1e-4 ||
    Boolean(
      !isMulti &&
        (primaryItem.keyframes?.x?.length ||
          primaryItem.keyframes?.y?.length ||
          primaryItem.keyframes?.scale?.length ||
          primaryItem.keyframes?.scaleX?.length ||
          primaryItem.keyframes?.scaleY?.length ||
          primaryItem.keyframes?.rotation?.length ||
          primaryItem.keyframes?.opacity?.length),
    );

  const has25DChange =
    Math.abs(sharedPersp.value) > 1e-4 ||
    Math.abs(sharedRotX.value) > 1e-4 ||
    Math.abs(sharedRotY.value) > 1e-4 ||
    Math.abs(sharedSkewX.value) > 1e-4 ||
    Boolean(
      !isMulti &&
        (primaryItem.keyframes?.perspective?.length ||
          primaryItem.keyframes?.rotateX?.length ||
          primaryItem.keyframes?.rotateY?.length ||
          primaryItem.keyframes?.skewX?.length ||
          primaryItem.keyframes?.skewY?.length),
    );

  const hasLayerStylingChange =
    Boolean(props.archivalCard) ||
    Boolean(props.layerShadowEnabled) ||
    Boolean(props.layerOutlineEnabled) ||
    Number(props.edgeFade ?? 0) > 0;

  const hasFiltersChange =
    Math.abs(sharedBrightness.value - 1) > 1e-4 ||
    Math.abs(sharedContrast.value - 1) > 1e-4 ||
    Math.abs(sharedSaturate.value - 1) > 1e-4 ||
    Math.abs(sharedBlur.value) > 1e-4 ||
    Boolean(
      !isMulti &&
        (primaryItem.keyframes?.brightness?.length ||
          primaryItem.keyframes?.contrast?.length ||
          primaryItem.keyframes?.saturate?.length ||
          primaryItem.keyframes?.blur?.length),
    );

  const hasAnimationActive =
    (primaryItem.kind === 'text'
      ? String(props.entrance ?? 'none') !== 'none' || String(props.exit ?? 'none') !== 'none'
      : String(props.visualEntrance ?? 'none') !== 'none' ||
        String(props.visualExit ?? 'none') !== 'none') ||
    String(props.visualCombo ?? 'none') !== 'none' ||
    sharedFadeIn.value > 0 ||
    sharedFadeOut.value > 0 ||
    Boolean(primaryItem.zoom) ||
    Boolean(incomingTransition) ||
    Boolean(outgoingTransition);

  const basicTabLabel = activeItems.every((it) => it.kind === 'text')
    ? tt('文字', 'Text')
    : activeItems.every((it) => it.kind === 'captions')
      ? tt('字幕', 'Captions')
      : tt('画面', 'Basic');

  const tabMeta: ReadonlyArray<{
    id: InspectorTab;
    label: string;
    hasDot: boolean;
  }> = [
    { id: 'basic', label: basicTabLabel, hasDot: false },
    { id: 'audio', label: tt('音频', 'Audio'), hasDot: Math.abs(sharedVolume.value - 1) > 1e-4 || Boolean(primaryItem.duckByTrack) },
    { id: 'speed', label: tt('变速', 'Speed'), hasDot: Math.abs(sharedRate.value - 1) > 1e-4 },
    { id: 'animation', label: tt('动画', 'Anim'), hasDot: hasAnimationActive },
    { id: 'mask', label: tt('蒙版', 'Mask'), hasDot: Boolean(mask) },
    { id: 'effects', label: tt('特效', 'FX'), hasDot: effects.length > 0 },
    { id: 'adjust', label: tt('调整', 'Adjust'), hasDot: hasFiltersChange || Boolean(primaryItem.backgroundFill) },
  ];

  const handleTabKeyDown = (current: InspectorTab, event: KeyboardEvent<HTMLButtonElement>) => {
    const enabledTabs = tabMeta.filter((t) => availableTabs[t.id]).map((t) => t.id);
    const idx = enabledTabs.indexOf(current);
    if (idx < 0) return;
    let nextTab: InspectorTab | undefined;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextTab = enabledTabs[(idx + 1) % enabledTabs.length];
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextTab = enabledTabs[(idx - 1 + enabledTabs.length) % enabledTabs.length];
    } else if (event.key === 'Home') {
      nextTab = enabledTabs[0];
    } else if (event.key === 'End') {
      nextTab = enabledTabs[enabledTabs.length - 1];
    }
    if (!nextTab) return;
    event.preventDefault();
    autoTabRestoreRef.current = null;
    setActiveTab(nextTab);
    requestAnimationFrame(() => document.getElementById(`${tabGroupId}-${nextTab}-tab`)?.focus());
  };

  const commitExplainerBatchProps = async (propsPatch: Record<string, unknown>) => {
    const targets = selectedExplainers.length > 0 ? selectedExplainers : activeItems;
    if (targets.length === 0) return;
    if (onUpdateItemsBatch) {
      await onUpdateItemsBatch(
        targets.map((it) => ({
          itemId: it.id,
          props: { ...(it.props ?? {}), ...propsPatch },
        })),
      );
      return;
    }
    for (const it of targets) {
      await onUpdateItemProps(it.id, propsPatch);
    }
  };

  const renderBasicTransformSection = () => (
    <InspectorSection
      title={tt('变换', 'Transform')}
      resetLabel={tt('重置', 'Reset')}
      resetDisabled={controlsDisabled || !hasBasicTransformChange}
      onReset={() =>
        void commitItemPatch({
          transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1 },
          ...(isMulti
            ? {}
            : {
                keyframes: {
                  x: [],
                  y: [],
                  scale: [],
                  scaleX: [],
                  scaleY: [],
                  rotation: [],
                  opacity: [],
                },
              }),
        })
      }
    >
      {animatableScalarRow(
        'x',
        tt('左右移动 (%)', 'Horizontal (%)'),
        sharedX.value,
        -100,
        100,
        0.5,
        (v) => void commitItemPatch({ transform: { x: v } }),
        { defaultValue: 0, mixed: sharedX.mixed },
      )}
      {animatableScalarRow(
        'y',
        tt('上下移动 (%)', 'Vertical (%)'),
        sharedY.value,
        -100,
        100,
        0.5,
        (v) => void commitItemPatch({ transform: { y: v } }),
        { defaultValue: 0, mixed: sharedY.mixed },
      )}
      {animatableScalarRow(
        'scaleX',
        tt('横向缩放', 'Scale X'),
        sharedScaleX.value,
        0.1,
        3,
        0.02,
        (v) => void commitItemPatch({ transform: { scaleX: v } }),
        { defaultValue: 1, mixed: sharedScaleX.mixed },
      )}
      {animatableScalarRow(
        'scaleY',
        tt('纵向缩放', 'Scale Y'),
        sharedScaleY.value,
        0.1,
        3,
        0.02,
        (v) => void commitItemPatch({ transform: { scaleY: v } }),
        { defaultValue: 1, mixed: sharedScaleY.mixed },
      )}
      {animatableScalarRow(
        'rotation',
        tt('画面旋转 (°)', 'Rotation (°)'),
        sharedRot.value,
        -180,
        180,
        1,
        (v) => void commitItemPatch({ transform: { rotation: v } }),
        { defaultValue: 0, mixed: sharedRot.mixed },
      )}
      {animatableScalarRow(
        'opacity',
        tt('不透明度', 'Opacity'),
        sharedOpacity.value,
        0,
        1,
        0.02,
        (v) => void commitItemPatch({ transform: { opacity: v } }),
        {
          defaultValue: 1,
          mixed: sharedOpacity.mixed,
          formatVal: (v) => `${Math.round(v * 100)}%`,
        },
      )}
    </InspectorSection>
  );

  const render25DSection = () => (
    <InspectorSection
      title={tt('立体倾斜（2.5D）', '3D Tilt (2.5D)')}
      defaultOpen={has25DChange}
      resetLabel={tt('重置', 'Reset')}
      resetDisabled={controlsDisabled || !has25DChange}
      onReset={() =>
        void commitItemPatch({
          transform: { perspective: 0, rotateX: 0, rotateY: 0, skewX: 0 },
          ...(isMulti
            ? {}
            : {
                keyframes: {
                  perspective: [],
                  rotateX: [],
                  rotateY: [],
                  skewX: [],
                  skewY: [],
                },
              }),
        })
      }
    >
      {animatableScalarRow(
        'perspective',
        tt('立体透视距离', '3D Perspective'),
        sharedPersp.value,
        0,
        2000,
        20,
        (v) => void commitItemPatch({ transform: { perspective: v } }),
        { defaultValue: 0, mixed: sharedPersp.mixed },
      )}
      {animatableScalarRow(
        'rotateX',
        tt('上下倾斜 (°)', 'Tilt X (°)'),
        sharedRotX.value,
        -60,
        60,
        1,
        (v) => void commitItemPatch({ transform: { rotateX: v } }),
        { defaultValue: 0, mixed: sharedRotX.mixed },
      )}
      {animatableScalarRow(
        'rotateY',
        tt('左右侧转 (°)', 'Turn Y (°)'),
        sharedRotY.value,
        -60,
        60,
        1,
        (v) => void commitItemPatch({ transform: { rotateY: v } }),
        { defaultValue: 0, mixed: sharedRotY.mixed },
      )}
      {animatableScalarRow(
        'skewX',
        tt('水平斜切 (°)', 'Skew X (°)'),
        sharedSkewX.value,
        -45,
        45,
        1,
        (v) => void commitItemPatch({ transform: { skewX: v } }),
        { defaultValue: 0, mixed: sharedSkewX.mixed },
      )}
    </InspectorSection>
  );

  const renderFrameTimingFields = () =>
    !isMulti ? (
      <div className="zrjd-two-col">
        <label className="zrjd-field">
          <span>{tt('开始位置（帧）', 'Start Frame')}</span>
          <input
            type="number"
            className="zrjd-input zrjd-input-sm"
            disabled={controlsDisabled}
            min={0}
            value={draftStartFrame}
            onChange={(e) => setDraftStartFrame(e.target.value)}
            onBlur={() => {
              const parsed = Math.round(Number(draftStartFrame));
              if (Number.isFinite(parsed) && parsed >= 0) {
                if (parsed !== primaryItem.startFrame) {
                  void onUpdateItem(primaryItem.id, { startFrame: parsed });
                } else {
                  setDraftStartFrame(String(primaryItem.startFrame));
                }
              } else {
                setDraftStartFrame(String(primaryItem.startFrame));
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                (e.currentTarget as HTMLInputElement).blur();
              } else if (e.key === 'Escape') {
                setDraftStartFrame(String(primaryItem.startFrame));
                (e.currentTarget as HTMLInputElement).blur();
              }
            }}
          />
        </label>
        <label className="zrjd-field">
          <span>{tt('持续时长（帧）', 'Duration (Frames)')}</span>
          <input
            type="number"
            className="zrjd-input zrjd-input-sm"
            disabled={controlsDisabled}
            min={1}
            value={draftDuration}
            onChange={(e) => setDraftDuration(e.target.value)}
            onBlur={() => {
              const parsed = Math.round(Number(draftDuration));
              if (Number.isFinite(parsed) && parsed >= 1) {
                if (parsed !== primaryItem.durationInFrames) {
                  void onUpdateItem(primaryItem.id, { durationInFrames: parsed });
                }
              } else {
                setDraftDuration(String(primaryItem.durationInFrames));
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                (e.currentTarget as HTMLInputElement).blur();
              }
            }}
          />
        </label>
      </div>
    ) : null;

  const renderBlendAndTimingSection = (includeTiming: boolean) => (
    <InspectorSection
      title={tt('画面叠加与质感', 'Blend & Timing')}
      defaultOpen={false}
    >
      <label className="zrjd-field">
        <span>{tt('画面叠加方式', 'Blend Mode')}</span>
        <PillSelect
          disabled={controlsDisabled}
          value={tr.blendMode ?? 'normal'}
          aria-label={tt('画面叠加方式', 'Blend Mode')}
          onChange={(val) =>
            void commitItemPatch({
              transform: { blendMode: val as ClipBlendMode },
            })
          }
          options={CLIP_BLEND_MODES.map((bm) => ({
            value: bm.id,
            label: tCatalog(bm.label, locale),
          }))}
        />
      </label>
      {scalarRow(
        tt('定格抽帧感（0=关闭）', 'Stop-Motion Feel (0=Off)'),
        sharedPosterize.value,
        0,
        30,
        1,
        (v) => void commitItemPatch({ posterizeFps: v <= 0 ? 0 : v }),
        {
          defaultValue: 0,
          mixed: sharedPosterize.mixed,
        },
      )}
      {includeTiming && renderFrameTimingFields()}
    </InspectorSection>
  );

  const renderTextControlsSection = () => {
    const textAlign =
      props.align === 'left' || props.align === 'right' || props.align === 'center'
        ? props.align
        : 'center';
    const textFontWeight = normalizeFontWeight(props.fontWeight, 400);
    const isBold = textFontWeight >= 700;
    const isItalic = props.fontStyle === 'italic';
    const isUnderline = props.textDecoration === 'underline';
    const strokeW = Number(props.strokeWidth ?? 0);
    const shadowEnabled = props.shadowEnabled !== false;
    const bgOpacity = Number(props.backgroundOpacity ?? 0);

    return (
      <InspectorSection
        title={tt('文字', 'Text')}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={controlsDisabled}
        onReset={() =>
          void commitPropsPatch({
            textStylePreset: 'clean',
            fontSize: TEXT_DESIGN_PX_DEFAULT,
            color: '#ffffff',
            align: 'center',
            fontWeight: 400,
            fontStyle: 'normal',
            textDecoration: 'none',
            letterSpacing: 0,
            lineHeight: 1.2,
            strokeWidth: 0,
            shadowEnabled: true,
            backgroundOpacity: 0,
          })
        }
      >
        <label className="zrjd-field">
          <span>{tt('样式预设', 'Style Preset')}</span>
          <PillSelect
            disabled={controlsDisabled}
            value={typeof props.textStylePreset === 'string' ? props.textStylePreset : ''}
            aria-label={tt('样式预设', 'Style Preset')}
            onChange={(val) => {
              const preset = TEXT_STYLE_PRESETS.find((entry) => entry.id === val);
              if (!preset) return;
              void commitPropsPatch({
                textStylePreset: preset.id,
                ...preset.patch,
              });
            }}
            options={[
              { value: '', label: tt('自定义样式', 'Custom') },
              ...TEXT_STYLE_PRESETS.map((preset) => ({
                value: preset.id,
                label: textStylePresetLabel(preset.id, preset.label),
              })),
            ]}
          />
        </label>

        <label className="zrjd-field">
          <span>{tt('文字内容', 'Text Content')}</span>
          <textarea
            className="zrjd-textarea"
            rows={2}
            disabled={controlsDisabled}
            value={textContentDraft}
            onCompositionStart={() => {
              textContentComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              textContentComposingRef.current = false;
              const val = e.currentTarget.value;
              setTextContentDraft(val);
              void commitPropsPatch({ text: val });
            }}
            onChange={(e) => {
              const val = e.target.value;
              setTextContentDraft(val);
              if (!textContentComposingRef.current && !(e.nativeEvent as InputEvent).isComposing) {
                void commitPropsPatch({ text: val });
              }
            }}
          />
        </label>

        <div className="zrjd-field">
          <span>{tt('字体样式', 'Font Family')}</span>
          <FontPickerDropdown
            aria-label={tt('字体样式', 'Font Family')}
            value={typeof props.fontFamily === 'string' ? props.fontFamily : ''}
            fontAssetId={typeof props.fontAssetId === 'string' ? props.fontAssetId : null}
            placeholder={tt('默认字体', 'Default Font')}
            sampleText={typeof props.text === 'string' ? props.text : undefined}
            previewWeight={textFontWeight}
            disabled={controlsDisabled}
            decodeBaseUrl={decodeBaseUrl}
            decodeToken={decodeToken}
            onSelect={(choice) =>
              void commitPropsPatch({
                fontFamily: choice.fontFamily,
                fontAssetId: choice.fontAssetId ?? undefined,
                fontWeight: resolveFontWeightForSelection(choice, textFontWeight),
              })
            }
          />
        </div>

        <label className="zrjd-field">
          <span>{tt('字重', 'Font Weight')}</span>
          <PillSelect
            disabled={controlsDisabled}
            value={String(textFontWeight)}
            aria-label={tt('字重', 'Font Weight')}
            options={buildFontWeightSelectOptions(textFontWeight, locale)}
            onChange={(val) => void commitPropsPatch({ fontWeight: Number(val) })}
          />
        </label>

        {scalarRow(
          tt('字号', 'Font Size'),
          textPxToScale(Number(props.fontSize ?? TEXT_DESIGN_PX_DEFAULT)),
          TEXT_SCALE_MIN,
          TEXT_SCALE_MAX,
          TEXT_SCALE_STEP,
          (scale) => void commitPropsPatch({ fontSize: textScaleToPx(scale) }),
          {
            defaultValue: textPxToScale(TEXT_DESIGN_PX_DEFAULT),
            formatVal: formatFontSizeScale,
          },
        )}

        <div className="zrjd-field">
          <span>{tt('颜色与对齐', 'Color & Alignment')}</span>
          <div className="zrjd-insp-style-pills">
            <label className="zrjd-insp-color-chip" title={tt('文字颜色', 'Text Color')}>
              <span>{tt('字色', 'Color')}</span>
              <input
                type="color"
                disabled={controlsDisabled}
                value={toHexColor(props.color, '#ffffff')}
                onChange={(e) => void commitPropsPatch({ color: e.target.value })}
              />
            </label>
            <SegmentedTabsContainer
              activeKey={textAlign}
              className="zrjd-insp-segmented"
              role="group"
              aria-label={tt('对齐', 'Alignment')}
            >
              {(['left', 'center', 'right'] as const).map((al) => (
                <button
                  key={al}
                  type="button"
                  disabled={controlsDisabled}
                  aria-pressed={textAlign === al}
                  onClick={() => void commitPropsPatch({ align: al })}
                >
                  {al === 'left' ? tt('左', 'L') : al === 'center' ? tt('中', 'C') : tt('右', 'R')}
                </button>
              ))}
            </SegmentedTabsContainer>
            <div className="zrjd-insp-segmented" role="group" aria-label={tt('粗斜下划线', 'Font Style')}>
              <button
                type="button"
                disabled={controlsDisabled}
                aria-pressed={isBold}
                title={tt('粗体', 'Bold')}
                onClick={() => void commitPropsPatch({ fontWeight: isBold ? 400 : 700 })}
              >
                B
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                aria-pressed={isItalic}
                title={tt('斜体', 'Italic')}
                onClick={() => void commitPropsPatch({ fontStyle: isItalic ? 'normal' : 'italic' })}
              >
                I
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                aria-pressed={isUnderline}
                title={tt('下划线', 'Underline')}
                onClick={() =>
                  void commitPropsPatch({ textDecoration: isUnderline ? 'none' : 'underline' })
                }
              >
                U
              </button>
            </div>
          </div>
        </div>

        {scalarRow(
          tt('字距 (px)', 'Letter Spacing'),
          Number(props.letterSpacing ?? 0),
          -10,
          40,
          1,
          (v) => void commitPropsPatch({ letterSpacing: v }),
          { defaultValue: 0 },
        )}
        {scalarRow(
          tt('行距', 'Line Height'),
          Number(props.lineHeight ?? 1.2),
          0.6,
          3,
          0.05,
          (v) => void commitPropsPatch({ lineHeight: v }),
          { defaultValue: 1.2, formatVal: (v) => v.toFixed(2) },
        )}
        {(() => {
          const designW = primaryItem.width && primaryItem.width > 0 ? primaryItem.width : 1920;
          const defaultAutoW = Math.max(120, designW - 192);
          const curMaxW =
            typeof props.maxWidth === 'number' &&
            Number.isFinite(props.maxWidth) &&
            props.maxWidth > 0
              ? props.maxWidth
              : defaultAutoW;
          const defaultPct = Math.round((defaultAutoW / designW) * 100);
          return scalarRow(
            tt('文本框宽度 (%)', 'Text Box Width (%)'),
            Math.round((curMaxW / designW) * 100),
            10,
            100,
            1,
            (pct) => void commitPropsPatch({ maxWidth: Math.round((pct / 100) * designW) }),
            { defaultValue: defaultPct, formatVal: (v) => `${Math.round(v)}%` },
          );
        })()}

        <details
          className="zrjd-insp-subdetails"
          open={strokeW > 0 || !shadowEnabled ? true : undefined}
        >
          <summary>{tt('描边与阴影', 'Stroke & Shadow')}</summary>
          <div className="zrjd-insp-subdetails-body">
            <div className="zrjd-insp-style-pills">
              <label className="zrjd-insp-color-chip">
                <span>{tt('描边色', 'Stroke')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.strokeColor, '#111111')}
                  onChange={(e) => void commitPropsPatch({ strokeColor: e.target.value })}
                />
              </label>
              <label className="zrjd-check-row" style={{ marginLeft: 'auto' }}>
                <input
                  type="checkbox"
                  disabled={controlsDisabled}
                  checked={shadowEnabled}
                  onChange={(e) => void commitPropsPatch({ shadowEnabled: e.target.checked })}
                />
                <span>{tt('开启阴影', 'Shadow')}</span>
              </label>
            </div>
            {scalarRow(
              tt('描边粗细 (px)', 'Stroke Width'),
              strokeW,
              0,
              30,
              1,
              (v) => void commitPropsPatch({ strokeWidth: v }),
              { defaultValue: 0 },
            )}
            {shadowEnabled && (
              <>
                {scalarRow(
                  tt('阴影不透明度 (%)', 'Shadow Opacity'),
                  Number(props.shadowOpacity ?? 55),
                  0,
                  100,
                  1,
                  (v) => void commitPropsPatch({ shadowOpacity: v }),
                  { defaultValue: 55, formatVal: (v) => `${Math.round(v)}%` },
                )}
                {scalarRow(
                  tt('阴影模糊 (px)', 'Shadow Blur'),
                  Number(props.shadowBlur ?? 16),
                  0,
                  80,
                  1,
                  (v) => void commitPropsPatch({ shadowBlur: v }),
                  { defaultValue: 16 },
                )}
              </>
            )}
          </div>
        </details>

        <details className="zrjd-insp-subdetails" open={bgOpacity > 0 ? true : undefined}>
          <summary>{tt('底色卡片背景', 'Background Card')}</summary>
          <div className="zrjd-insp-subdetails-body">
            <div className="zrjd-insp-style-pills">
              <label className="zrjd-insp-color-chip">
                <span>{tt('底色', 'Fill')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.backgroundColor, '#111111')}
                  onChange={(e) =>
                    void commitPropsPatch({
                      backgroundColor: e.target.value,
                      ...(bgOpacity === 0
                        ? {
                            backgroundOpacity: 86,
                            backgroundPaddingX: Number(props.backgroundPaddingX ?? 20) || 20,
                            backgroundPaddingY: Number(props.backgroundPaddingY ?? 12) || 12,
                            backgroundRadius: Number(props.backgroundRadius ?? 8) || 8,
                          }
                        : {}),
                    })
                  }
                />
              </label>
            </div>
            {scalarRow(
              tt('底色不透明度 (%)', 'Card Opacity'),
              bgOpacity,
              0,
              100,
              1,
              (v) =>
                void commitPropsPatch({
                  backgroundOpacity: v,
                  ...(v > 0 &&
                  Number(props.backgroundPaddingX ?? 0) === 0 &&
                  Number(props.backgroundPaddingY ?? 0) === 0
                    ? { backgroundPaddingX: 20, backgroundPaddingY: 12, backgroundRadius: 8 }
                    : {}),
                }),
              { defaultValue: 0, formatVal: (v) => `${Math.round(v)}%` },
            )}
            {bgOpacity > 0 && (
              <>
                {scalarRow(
                  tt('横向留白 (px)', 'Padding X'),
                  Number(props.backgroundPaddingX ?? 20),
                  0,
                  80,
                  1,
                  (v) => void commitPropsPatch({ backgroundPaddingX: v }),
                  { defaultValue: 20 },
                )}
                {scalarRow(
                  tt('纵向留白 (px)', 'Padding Y'),
                  Number(props.backgroundPaddingY ?? 12),
                  0,
                  80,
                  1,
                  (v) => void commitPropsPatch({ backgroundPaddingY: v }),
                  { defaultValue: 12 },
                )}
                {scalarRow(
                  tt('圆角大小 (px)', 'Corner Radius'),
                  Number(props.backgroundRadius ?? 8),
                  0,
                  40,
                  1,
                  (v) => void commitPropsPatch({ backgroundRadius: v }),
                  { defaultValue: 8 },
                )}
              </>
            )}
          </div>
        </details>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
          {!saveStyleOpen ? (
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              disabled={controlsDisabled}
              onClick={() => {
                setSaveStyleName('');
                setSaveStyleOpen(true);
              }}
            >
              {tt('保存为我的文字样式', 'Save as My Text Style')}
            </button>
          ) : (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                type="text"
                className="zrjd-input zrjd-input-sm"
                placeholder={tt('样式名称（如：重点红底标题）', 'Style name...')}
                value={saveStyleName}
                onChange={(e) => setSaveStyleName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const saved = saveUserTextStyle(saveStyleName, props);
                    setSaveStyleOpen(false);
                    setSaveStyleName('');
                    onToast?.(tt('已保存样式：{name}', 'Saved style: {name}', { name: saved.name }));
                  } else if (e.key === 'Escape') {
                    setSaveStyleOpen(false);
                  }
                }}
              />
              <button
                type="button"
                className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                onClick={() => {
                  const saved = saveUserTextStyle(saveStyleName, props);
                  setSaveStyleOpen(false);
                  setSaveStyleName('');
                  onToast?.(tt('已保存样式：{name}', 'Saved style: {name}', { name: saved.name }));
                }}
              >
                {tt('保存', 'Save')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                onClick={() => setSaveStyleOpen(false)}
              >
                {tt('取消', 'Cancel')}
              </button>
            </div>
          )}
        </div>
      </InspectorSection>
    );
  };

  const renderBasicTab = () => (
    <>
      {primaryItem.kind === 'text' && renderTextControlsSection()}

      {primaryItem.kind === 'captions' && capData && (
        <InspectorSection title={tt('字幕字体与字号', 'Caption Font & Size')}>
          <div className="zrjd-field">
            <span>{tt('字幕字体', 'Caption Font')}</span>
            <FontPickerDropdown
              aria-label={tt('字幕字体', 'Caption Font')}
              value={capData.styleOverride?.fontFamily || capStyleDef?.fontFamily || ''}
              fontAssetId={capData.styleOverride?.fontAssetId ?? null}
              placeholder={tt('选择字幕字体', 'Choose Caption Font')}
              previewWeight={capClipFontWeight}
              disabled={controlsDisabled}
              decodeBaseUrl={decodeBaseUrl}
              decodeToken={decodeToken}
              onSelect={(choice) =>
                void onUpdateItemProps(primaryItem.id, {
                  captions: {
                    ...capData,
                    styleOverride: {
                      ...(capData.styleOverride ?? {}),
                      fontFamily: choice.fontFamily,
                      fontAssetId: choice.fontAssetId ?? undefined,
                      fontWeight: resolveFontWeightForSelection(choice, capClipFontWeight),
                    },
                  },
                })
              }
            />
          </div>
          <label className="zrjd-field">
            <span>{tt('字重', 'Font Weight')}</span>
            <PillSelect
              disabled={controlsDisabled}
              value={String(capClipFontWeight)}
              aria-label={tt('字重', 'Font Weight')}
              options={buildFontWeightSelectOptions(capClipFontWeight, locale)}
              onChange={(val) =>
                void onUpdateItemProps(primaryItem.id, {
                  captions: {
                    ...capData,
                    styleOverride: {
                      ...(capData.styleOverride ?? {}),
                      fontWeight: Number(val),
                    },
                  },
                })
              }
            />
          </label>
          {scalarRow(
            tt('字号', 'Font Size'),
            capScale,
            CAPTION_SCALE_MIN,
            CAPTION_SCALE_MAX,
            CAPTION_SCALE_STEP,
            (scale) =>
              void onUpdateItemProps(primaryItem.id, {
                captions: {
                  ...capData,
                  styleOverride: {
                    ...(capData.styleOverride ?? {}),
                    fontSize: captionScaleToRatio(scale),
                  },
                },
              }),
            {
              defaultValue: 8,
              formatVal: formatFontSizeScale,
            },
          )}
        </InspectorSection>
      )}

      {primaryItem.kind === 'solid' && (() => {
        const paperPreset = String(props.paperPreset ?? 'none');
        const solidHex = toHexColor(props.paperMidColor ?? props.color, '#1a1a1a');
        const centerHex = toHexColor(props.paperCenterColor, '#2a2d36');
        const midHex = toHexColor(props.paperMidColor ?? props.color, '#1a1a1a');
        const edgeHex = toHexColor(props.paperEdgeColor, '#0d0e12');
        return (
          <InspectorSection title={tt('底板纸张与色彩', 'Backdrop Appearance')}>
            <label className="zrjd-field">
              <span>{tt('底板风格', 'Backdrop Style')}</span>
              <PillSelect
                disabled={controlsDisabled}
                value={paperPreset}
                aria-label={tt('底板风格', 'Backdrop Style')}
                onChange={(val) => void commitPropsPatch({ paperPreset: val })}
                options={PAPER_PRESET_IDS.map((pid) => ({
                  value: pid,
                  label: paperPresetLabel(pid),
                }))}
              />
            </label>
            {paperPreset === 'none' && (
              <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                <span>{tt('纯色颜色', 'Solid Color')}</span>
                <label className="zrjd-insp-color-chip">
                  <input
                    type="color"
                    aria-label={tt('纯色颜色', 'Solid Color')}
                    disabled={controlsDisabled}
                    value={solidHex}
                    onChange={(e) =>
                      void commitPropsPatch({ color: e.target.value, paperMidColor: e.target.value })
                    }
                  />
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                    {solidHex.toUpperCase()}
                  </span>
                </label>
              </div>
            )}
            {paperPreset === 'custom' && (
              <>
                <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                  <span>{tt('中心颜色', 'Center Color')}</span>
                  <label className="zrjd-insp-color-chip">
                    <input
                      type="color"
                      aria-label={tt('中心颜色', 'Center Color')}
                      disabled={controlsDisabled}
                      value={centerHex}
                      onChange={(e) => void commitPropsPatch({ paperCenterColor: e.target.value })}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {centerHex.toUpperCase()}
                    </span>
                  </label>
                </div>
                <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                  <span>{tt('过渡主色', 'Mid Color')}</span>
                  <label className="zrjd-insp-color-chip">
                    <input
                      type="color"
                      aria-label={tt('过渡主色', 'Mid Color')}
                      disabled={controlsDisabled}
                      value={midHex}
                      onChange={(e) =>
                        void commitPropsPatch({ paperMidColor: e.target.value, color: e.target.value })
                      }
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {midHex.toUpperCase()}
                    </span>
                  </label>
                </div>
                <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                  <span>{tt('边缘颜色', 'Edge Color')}</span>
                  <label className="zrjd-insp-color-chip">
                    <input
                      type="color"
                      aria-label={tt('边缘颜色', 'Edge Color')}
                      disabled={controlsDisabled}
                      value={edgeHex}
                      onChange={(e) => void commitPropsPatch({ paperEdgeColor: e.target.value })}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {edgeHex.toUpperCase()}
                    </span>
                  </label>
                </div>
              </>
            )}
            {paperPreset !== 'none' && (
              <>
                {scalarRow(
                  tt('纸张颗粒感', 'Paper Grain'),
                  Number(props.paperGrain ?? 20),
                  0,
                  100,
                  1,
                  (v) => void commitPropsPatch({ paperGrain: v }),
                  { defaultValue: 20 },
                )}
                {scalarRow(
                  tt('四周暗角', 'Corner Vignette'),
                  Number(props.paperVignette ?? 30),
                  0,
                  100,
                  1,
                  (v) => void commitPropsPatch({ paperVignette: v }),
                  { defaultValue: 30 },
                )}
              </>
            )}
          </InspectorSection>
        );
      })()}

      {primaryItem.kind === 'shape' && (() => {
        const shapeKind = String(props.shapeKind ?? 'arrow');
        const strokeHex = toHexColor(props.color, '#d4af37');
        const fillHex = toHexColor(props.fillColor, '#000000');
        return (
          <InspectorSection title={tt('图形标注外观', 'Shape Appearance')}>
            <label className="zrjd-field">
              <span>{tt('图形样式', 'Shape Type')}</span>
              <PillSelect
                disabled={controlsDisabled}
                value={shapeKind}
                aria-label={tt('图形样式', 'Shape Type')}
                onChange={(val) => void commitPropsPatch({ shapeKind: val })}
                options={VECTOR_SHAPE_KINDS.map((sk) => ({
                  value: sk.id,
                  label: tCatalog(sk.label, locale),
                }))}
              />
            </label>
            <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
              <span>{tt('线条颜色', 'Stroke Color')}</span>
              <label className="zrjd-insp-color-chip">
                <input
                  type="color"
                  aria-label={tt('线条颜色', 'Stroke Color')}
                  disabled={controlsDisabled}
                  value={strokeHex}
                  onChange={(e) => void commitPropsPatch({ color: e.target.value })}
                />
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                  {strokeHex.toUpperCase()}
                </span>
              </label>
            </div>
            {shapeKind === 'rect' && (
              <>
                <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                  <span>{tt('填充颜色', 'Fill Color')}</span>
                  <label className="zrjd-insp-color-chip">
                    <input
                      type="color"
                      aria-label={tt('填充颜色', 'Fill Color')}
                      disabled={controlsDisabled}
                      value={fillHex}
                      onChange={(e) => void commitPropsPatch({ fillColor: e.target.value })}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {fillHex.toUpperCase()}
                    </span>
                  </label>
                </div>
                {scalarRow(
                  tt('填充不透明度', 'Fill Opacity'),
                  Number(props.fillOpacity ?? 0),
                  0,
                  100,
                  1,
                  (v) => void commitPropsPatch({ fillOpacity: v }),
                  { defaultValue: 0, formatVal: (v) => `${Math.round(v)}%` },
                )}
              </>
            )}
            {scalarRow(
              tt('线条粗细', 'Line Thickness'),
              Number(props.strokeWidth ?? 6),
              1,
              30,
              1,
              (v) => void commitPropsPatch({ strokeWidth: v }),
              { defaultValue: 6 },
            )}
            {scalarRow(
              tt('动画描绘时长 (秒)', 'Draw Duration (s)'),
              Number(props.drawDurationSec ?? 0.6),
              0,
              5,
              0.1,
              (v) => void commitPropsPatch({ drawDurationSec: v }),
              { defaultValue: 0.6 },
            )}
          </InspectorSection>
        );
      })()}

      {selectedExplainers.length >= 2 && (() => {
        const refExp = selectedExplainers[0]!;
        const refProps = refExp.props ?? {};
        const curThemeId = String(refProps.themePreset ?? 'warm-paper');
        const curPreset = EXPLAINER_THEMES[curThemeId] ?? EXPLAINER_THEMES['warm-paper']!;
        const curCardBg = toHexColor(refProps.cardBgColor, curPreset.cardBg);
        const curInk = toHexColor(refProps.inkColor, curPreset.ink);
        const curAccent = toHexColor(refProps.accentColor, curPreset.accent);
        const curStyle = String(refProps.visualStyle ?? 'classic');
        const curFont = String(refProps.fontFamily ?? 'Noto Sans SC');

        const applyThemePresetBatch = (themeId: string) => {
          const preset = EXPLAINER_THEMES[themeId];
          if (preset) {
            void commitExplainerBatchProps({
              themePreset: themeId,
              cardBgColor: preset.cardBg,
              inkColor: preset.ink,
              accentColor: preset.accent,
            });
          } else {
            void commitExplainerBatchProps({ themePreset: themeId });
          }
        };

        return (
          <InspectorSection
            title={tt('批量统一样式（科普图卡）', 'Batch Unify Card Style')}
            badge={String(selectedExplainers.length)}
          >
            <div className="zrjd-insp-muted" data-batch-explainer-styling="true">
              {tt('已选中 {n} 个图卡', '{n} cards selected', { n: selectedExplainers.length })}
            </div>

            <div className="zrjd-field">
              <span>{tt('一键套用主题风格', 'One-Click Theme Preset')}</span>
              <PillSelect
                disabled={controlsDisabled}
                data-batch-explainer-theme="true"
                value={curThemeId}
                aria-label={tt('一键套用主题风格', 'One-Click Theme Preset')}
                onChange={(val) => applyThemePresetBatch(val)}
                options={EXPLAINER_THEME_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: explainerThemeLabel(opt.value, opt.label),
                }))}
              />
              <div className="zrjd-batch-theme-swatches">
                {(['warm-paper', 'crimson-archive', 'blueprint-blue', 'dark-charcoal', 'modern-clean', 'editorial-nyt'] as const).map(
                  (tid) => {
                    const p = EXPLAINER_THEMES[tid];
                    if (!p) return null;
                    return (
                      <button
                        key={tid}
                        type="button"
                        className={`zrjd-batch-theme-dot${curThemeId === tid ? ' is-active' : ''}`}
                        data-batch-theme-quick={tid}
                        disabled={controlsDisabled}
                        title={explainerThemeLabel(tid, tid)}
                        onClick={() => applyThemePresetBatch(tid)}
                        style={{
                          background: p.cardBg,
                          borderColor: p.accent,
                        }}
                      >
                        <span style={{ background: p.accent }} />
                      </button>
                    );
                  },
                )}
              </div>
            </div>

            <label className="zrjd-field">
              <span>{tt('统一卡片样式', 'Card Style')}</span>
              <PillSelect
                disabled={controlsDisabled}
                value={curStyle}
                aria-label={tt('统一卡片样式', 'Card Style')}
                onChange={(val) => void commitExplainerBatchProps({ visualStyle: val })}
                options={EXPLAINER_CARD_STYLE_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: explainerStyleLabel(opt.value, opt.label),
                }))}
              />
            </label>

            <div className="zrjd-field">
              <span>{tt('统一色板（底色 / 文字 / 强调色）', 'Unified Palette')}</span>
              <div className="zrjd-insp-style-pills">
                <label className="zrjd-insp-color-chip" title={tt('卡片底色', 'Card Background')}>
                  <span>{tt('底色', 'Bg')}</span>
                  <input
                    type="color"
                    data-batch-explainer-bg="true"
                    disabled={controlsDisabled}
                    value={curCardBg}
                    onChange={(e) =>
                      void commitExplainerBatchProps({
                        themePreset: 'custom',
                        cardBgColor: e.target.value,
                      })
                    }
                  />
                </label>
                <label className="zrjd-insp-color-chip" title={tt('主文字颜色', 'Ink Color')}>
                  <span>{tt('文字', 'Ink')}</span>
                  <input
                    type="color"
                    data-batch-explainer-ink="true"
                    disabled={controlsDisabled}
                    value={curInk}
                    onChange={(e) =>
                      void commitExplainerBatchProps({
                        themePreset: 'custom',
                        inkColor: e.target.value,
                      })
                    }
                  />
                </label>
                <label className="zrjd-insp-color-chip" title={tt('强调高亮色', 'Accent Color')}>
                  <span>{tt('强调', 'Accent')}</span>
                  <input
                    type="color"
                    data-batch-explainer-accent="true"
                    disabled={controlsDisabled}
                    value={curAccent}
                    onChange={(e) =>
                      void commitExplainerBatchProps({
                        themePreset: 'custom',
                        accentColor: e.target.value,
                      })
                    }
                  />
                </label>
              </div>
            </div>

            <div className="zrjd-field">
              <span>{tt('统一字体', 'Unified Font Family')}</span>
              <FontPickerDropdown
                aria-label={tt('统一字体', 'Unified Font Family')}
                data-batch-explainer-font="true"
                value={curFont}
                fontAssetId={typeof refProps.fontAssetId === 'string' ? refProps.fontAssetId : null}
                disabled={controlsDisabled}
                decodeBaseUrl={decodeBaseUrl}
                decodeToken={decodeToken}
                onSelect={(choice) =>
                  void commitExplainerBatchProps({
                    fontFamily: choice.fontFamily,
                    fontAssetId: choice.fontAssetId ?? undefined,
                  })
                }
              />
            </div>

            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
              data-batch-explainer-apply="true"
              disabled={controlsDisabled}
              onClick={() => {
                void commitExplainerBatchProps({
                  themePreset: curThemeId,
                  visualStyle: curStyle,
                  cardBgColor: curCardBg,
                  inkColor: curInk,
                  accentColor: curAccent,
                  fontFamily: curFont,
                  ...(typeof refProps.fontAssetId === 'string'
                    ? { fontAssetId: refProps.fontAssetId }
                    : {}),
                });
                onToast?.(
                  tt('已将当前风格、色板与字体统一应用到 {n} 个科普图卡', 'Unified style applied to {n} info cards', {
                    n: selectedExplainers.length,
                  }),
                );
              }}
            >
              <Sparkles size={13} />
              <span>
                {tt('一键统一全部已选图卡 ({n})', 'Apply Style to All ({n})', {
                  n: selectedExplainers.length,
                })}
              </span>
            </button>
          </InspectorSection>
        );
      })()}

      {primaryItem.kind === 'motion-graphic' && selectedExplainers.length < 2 && (
        <InspectorSection title={tt('科普图卡外观', 'Card Appearance')}>
          <label className="zrjd-field">
            <span>{tt('配色风格', 'Color Theme')}</span>
            <PillSelect
              disabled={controlsDisabled}
              value={String(props.themePreset ?? 'warm-paper')}
              aria-label={tt('配色风格', 'Color Theme')}
              onChange={(tid) => {
                const preset = EXPLAINER_THEMES[tid];
                void commitPropsPatch(
                  preset
                    ? {
                        themePreset: tid,
                        cardBgColor: preset.cardBg,
                        inkColor: preset.ink,
                        accentColor: preset.accent,
                      }
                    : { themePreset: tid },
                );
              }}
              options={EXPLAINER_THEME_OPTIONS.map((opt) => ({
                value: opt.value,
                label: explainerThemeLabel(opt.value, opt.label),
              }))}
            />
          </label>
          <label className="zrjd-field">
            <span>{tt('卡片样式', 'Card Style')}</span>
            <PillSelect
              disabled={controlsDisabled}
              value={String(props.visualStyle ?? 'classic')}
              aria-label={tt('卡片样式', 'Card Style')}
              onChange={(val) => void commitPropsPatch({ visualStyle: val })}
              options={EXPLAINER_CARD_STYLE_OPTIONS.map((opt) => ({
                value: opt.value,
                label: explainerStyleLabel(opt.value, opt.label),
              }))}
            />
          </label>
          <div className="zrjd-field">
            <span>{tt('自定义色板', 'Palette')}</span>
            <div className="zrjd-insp-style-pills">
              <label className="zrjd-insp-color-chip">
                <span>{tt('底色', 'Bg')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.cardBgColor, '#f4ecda')}
                  onChange={(e) =>
                    void commitPropsPatch({ themePreset: 'custom', cardBgColor: e.target.value })
                  }
                />
              </label>
              <label className="zrjd-insp-color-chip">
                <span>{tt('文字', 'Ink')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.inkColor, '#1c1816')}
                  onChange={(e) =>
                    void commitPropsPatch({ themePreset: 'custom', inkColor: e.target.value })
                  }
                />
              </label>
              <label className="zrjd-insp-color-chip">
                <span>{tt('强调', 'Accent')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.accentColor, '#a62121')}
                  onChange={(e) =>
                    void commitPropsPatch({ themePreset: 'custom', accentColor: e.target.value })
                  }
                />
              </label>
            </div>
          </div>
          <div className="zrjd-field">
            <span>{tt('字体样式', 'Font Family')}</span>
            <FontPickerDropdown
              aria-label={tt('字体样式', 'Font Family')}
              value={String(props.fontFamily ?? 'Noto Sans SC')}
              fontAssetId={typeof props.fontAssetId === 'string' ? props.fontAssetId : null}
              disabled={controlsDisabled}
              decodeBaseUrl={decodeBaseUrl}
              decodeToken={decodeToken}
              onSelect={(choice) =>
                void commitPropsPatch({
                  fontFamily: choice.fontFamily,
                  fontAssetId: choice.fontAssetId ?? undefined,
                })
              }
            />
          </div>
        </InspectorSection>
      )}

      {renderBasicTransformSection()}
      {render25DSection()}

      {(primaryItem.kind === 'video' ||
        primaryItem.kind === 'image' ||
        primaryItem.kind === 'gif' ||
        primaryItem.kind === 'svg') && (
        <InspectorSection
          title={tt('边框与质感', 'Frame & Styling')}
          defaultOpen={hasLayerStylingChange}
          resetLabel={tt('重置', 'Reset')}
          resetDisabled={controlsDisabled || !hasLayerStylingChange}
          onReset={() =>
            void commitPropsPatch({
              archivalCard: false,
              layerShadowEnabled: false,
              layerOutlineEnabled: false,
              edgeFade: 0,
            })
          }
        >
          <label className="zrjd-check-row">
            <input
              type="checkbox"
              disabled={controlsDisabled}
              checked={Boolean(props.archivalCard)}
              onChange={(e) => void commitPropsPatch({ archivalCard: e.target.checked })}
            />
            <span>{tt('添加档案相框边', 'Archival Photo Frame')}</span>
          </label>
          <label className="zrjd-check-row">
            <input
              type="checkbox"
              disabled={controlsDisabled}
              checked={Boolean(props.layerShadowEnabled)}
              onChange={(e) => void commitPropsPatch({ layerShadowEnabled: e.target.checked })}
            />
            <span>{tt('添加立体投影', 'Drop Shadow')}</span>
          </label>
          <label className="zrjd-check-row">
            <input
              type="checkbox"
              disabled={controlsDisabled}
              checked={Boolean(props.layerOutlineEnabled)}
              onChange={(e) => void commitPropsPatch({ layerOutlineEnabled: e.target.checked })}
            />
            <span>{tt('添加外框描边', 'Layer Outline')}</span>
          </label>
          {scalarRow(
            tt('边缘柔化渐隐', 'Edge Fade'),
            Number(props.edgeFade ?? 0),
            0,
            100,
            1,
            (v) => void commitPropsPatch({ edgeFade: v }),
            { defaultValue: 0 },
          )}
        </InspectorSection>
      )}

      {renderBlendAndTimingSection(!availableTabs.speed)}
    </>
  );

  const renderAnimationTab = () => {
    const curZoomShape = primaryItem.zoom?.shape ?? 'none';
    const curZoomMag = primaryItem.zoom?.magnification ?? 1.35;
    const maxFadeSec = Number((primaryItem.durationInFrames / safeFps).toFixed(2));
    const fadeInSec = Number((sharedFadeIn.value / safeFps).toFixed(2));
    const fadeOutSec = Number((sharedFadeOut.value / safeFps).toFixed(2));

    const transitionControlBlock = (
      label: string,
      existing: TransitionItem | undefined,
      outgoingId?: string,
      incomingId?: string,
    ) => {
      if (!outgoingId || !incomingId) return null;
      const curType = existing?.type ?? 'none';
      const curDurSec = existing ? Number((existing.durationInFrames / safeFps).toFixed(2)) : 0.5;
      return (
        <div
          key={`${outgoingId}->${incomingId}`}
          className="zrjd-insp-card-box"
        >
          <label className="zrjd-field">
            <span>{label}</span>
            <PillSelect
              disabled={controlsDisabled}
              value={curType}
              aria-label={label}
              onChange={(nextType) => {
                if (nextType === 'none') {
                  if (existing && onRemoveTransition) {
                    void onRemoveTransition(existing.id);
                  }
                } else if (existing && onUpdateTransition) {
                  void onUpdateTransition(existing.id, { transitionType: nextType });
                } else if (onApplyTransition) {
                  void onApplyTransition(
                    outgoingId,
                    incomingId,
                    nextType,
                    Math.max(2, Math.round(0.5 * safeFps)),
                  );
                }
              }}
              options={[
                { value: 'none', label: tt('无转场（硬切）', 'None (Hard Cut)') },
                ...TRANSITION_ORDER.map((trType) => ({
                  value: trType,
                  label: tCatalog(TRANSITION_LABELS[trType] ?? trType, locale),
                })),
              ]}
            />
          </label>
          {existing && onUpdateTransition && (
            <div className="zrjd-slider-row">
              <div className="zrjd-slider-head" style={{ alignItems: 'center' }}>
                <span>{tt('转场时长（秒）', 'Transition Duration')}</span>
                <ScalarControl
                  ariaLabel={tt('转场时长（秒）', 'Transition Duration (s)')}
                  value={curDurSec}
                  min={0.2}
                  max={3}
                  step={0.1}
                  disabled={controlsDisabled}
                  formatValue={(v) => `${v.toFixed(2)}s`}
                  onChange={(sec) =>
                    void onUpdateTransition(existing.id, {
                      durationInFrames: Math.max(2, Math.round(sec * safeFps)),
                    })
                  }
                />
              </div>
              <input
                type="range"
                min={0.2}
                max={3}
                step={0.1}
                disabled={controlsDisabled}
                value={curDurSec}
                onChange={(e) =>
                  void onUpdateTransition(existing.id, {
                    durationInFrames: Math.max(2, Math.round(Number(e.target.value) * safeFps)),
                  })
                }
              />
            </div>
          )}
        </div>
      );
    };

    return (
      <>
        <InspectorSection
          title={tt('片段进出场动画', 'Entrance / Exit / Combo')}
          resetLabel={tt('重置', 'Reset')}
          resetDisabled={
            controlsDisabled ||
            (primaryItem.kind === 'text'
              ? String(props.entrance ?? 'none') === 'none' &&
                String(props.exit ?? 'none') === 'none' &&
                String(props.visualCombo ?? 'none') === 'none'
              : String(props.visualEntrance ?? 'none') === 'none' &&
                String(props.visualExit ?? 'none') === 'none' &&
                String(props.visualCombo ?? 'none') === 'none')
          }
          onReset={() =>
            void commitPropsPatch(
              primaryItem.kind === 'text'
                ? { entrance: 'none', exit: 'none', visualCombo: 'none' }
                : { visualEntrance: 'none', visualExit: 'none', visualCombo: 'none' },
            )
          }
        >
          <PictureAnimationControl
            item={primaryItem}
            fps={safeFps}
            disabled={controlsDisabled}
            onChange={(key, value) => void commitPropsPatch({ [key]: value })}
          />
        </InspectorSection>

        <InspectorSection
          title={tt('淡入淡出', 'Fade In & Out')}
          resetLabel={tt('重置', 'Reset')}
          resetDisabled={controlsDisabled || (sharedFadeIn.value === 0 && sharedFadeOut.value === 0)}
          onReset={() => void commitItemPatch({ fadeInFrames: 0, fadeOutFrames: 0 })}
        >
          {scalarRow(
            tt('淡入时长 (秒)', 'Fade In (s)'),
            fadeInSec,
            0,
            Math.max(0.2, Math.min(5, maxFadeSec)),
            0.05,
            (sec) => void commitItemPatch({ fadeInFrames: Math.round(sec * safeFps) }),
            {
              defaultValue: 0,
              mixed: sharedFadeIn.mixed,
              formatVal: (v) => `${v.toFixed(2)}s`,
            },
          )}
          {scalarRow(
            tt('淡出时长 (秒)', 'Fade Out (s)'),
            fadeOutSec,
            0,
            Math.max(0.2, Math.min(5, maxFadeSec)),
            0.05,
            (sec) => void commitItemPatch({ fadeOutFrames: Math.round(sec * safeFps) }),
            {
              defaultValue: 0,
              mixed: sharedFadeOut.mixed,
              formatVal: (v) => `${v.toFixed(2)}s`,
            },
          )}
        </InspectorSection>

        {!isMulti && onSetZoom && (
          <InspectorSection
            title={tt('推拉缩放（镜头推拉）', 'Zoom Motion')}
            defaultOpen={Boolean(primaryItem.zoom)}
            resetLabel={tt('重置', 'Reset')}
            resetDisabled={controlsDisabled || !primaryItem.zoom}
            onReset={() => void onSetZoom(primaryItem.id, null)}
          >
            <label className="zrjd-field">
              <span>{tt('推拉方式', 'Zoom Curve')}</span>
              <PillSelect
                disabled={controlsDisabled}
                value={curZoomShape}
                aria-label={tt('推拉方式', 'Zoom Curve')}
                onChange={(raw) => {
                  const val = raw as 'none' | ZoomShape;
                  if (val === 'none') {
                    void onSetZoom(primaryItem.id, null);
                  } else {
                    void onSetZoom(primaryItem.id, { shape: val, magnification: curZoomMag });
                  }
                }}
                options={ZOOM_SHAPE_OPTIONS.map((opt) => ({
                  value: opt.id,
                  label: locale === 'en' ? opt.en : opt.zh,
                }))}
              />
            </label>
            {primaryItem.zoom &&
              scalarRow(
                tt('放大倍率', 'Magnification'),
                curZoomMag,
                1,
                2.5,
                0.05,
                (mag) =>
                  void onSetZoom(primaryItem.id, {
                    shape: primaryItem.zoom?.shape ?? 'slow-push',
                    magnification: mag,
                  }),
                { defaultValue: 1.35, formatVal: (v) => `${v.toFixed(2)}×` },
              )}
          </InspectorSection>
        )}

        {!isMulti && onApplyTransition && (
          <InspectorSection
            title={tt('衔接转场', 'Clip Transitions')}
            defaultOpen={Boolean(incomingTransition || outgoingTransition)}
          >
            {!prevItemId && !nextItemId ? (
              <div className="zrjd-insp-muted">
                {tt(
                  '本轨紧邻位置还没有其他片段，暂时无法加衔接转场；直接用上面的「片段进出场动画」即可做入场/出场效果。',
                  'No adjacent clips on this track for a cut transition. Use Entrance / Exit animations above instead.',
                )}
              </div>
            ) : (
              <>
                {prevItemId &&
                  transitionControlBlock(
                    tt('开头衔接转场（与前一段）', 'Incoming Transition'),
                    incomingTransition,
                    prevItemId,
                    primaryItem.id,
                  )}
                {nextItemId &&
                  transitionControlBlock(
                    tt('结尾衔接转场（与后一段）', 'Outgoing Transition'),
                    outgoingTransition,
                    primaryItem.id,
                    nextItemId,
                  )}
              </>
            )}
          </InspectorSection>
        )}
      </>
    );
  };

  const renderSpeedTab = () => (
    <>
      <InspectorSection
        title={tt('播放倍速', 'Playback Speed')}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={controlsDisabled || Math.abs(sharedRate.value - 1) < 1e-4}
        onReset={() => void commitItemPatch({ playbackRate: 1 })}
      >
        <div className="zrjd-speed-chips">
          {QUICK_SPEED_PRESETS.map((rate) => {
            const active = !sharedRate.mixed && Math.abs(sharedRate.value - rate) < 0.02;
            return (
              <button
                key={rate}
                type="button"
                className={`zrjd-chip ${active ? 'active' : ''}`}
                disabled={controlsDisabled}
                onClick={() => void commitItemPatch({ playbackRate: rate })}
              >
                {rate}×
              </button>
            );
          })}
        </div>
        {scalarRow(
          tt('精细倍速', 'Fine Speed'),
          sharedRate.value,
          0.25,
          4,
          0.05,
          (v) => void commitItemPatch({ playbackRate: v }),
          {
            defaultValue: 1,
            mixed: sharedRate.mixed,
            formatVal: (v) => `${v.toFixed(2)}×`,
          },
        )}
      </InspectorSection>

      {!isMulti && (
        <InspectorSection title={tt('按目标秒数自动变速', 'Target Duration Speed')}>
          <div className="zrjd-field">
            <span>{tt('希望这个片段播完正好用时（秒）', 'Target Clip Duration (seconds)')}</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="number"
                className="zrjd-input zrjd-input-sm"
                style={{ flex: 1 }}
                min={0.2}
                max={3600}
                step={0.1}
                disabled={controlsDisabled}
                value={targetSecDraft}
                onChange={(e) => setTargetSecDraft(e.target.value)}
              />
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
                disabled={controlsDisabled}
                onClick={() => {
                  const targetSec = Number(targetSecDraft);
                  if (!Number.isFinite(targetSec) || targetSec <= 0.1) return;
                  const targetFrames = Math.max(1, Math.round(targetSec * safeFps));
                  const curRate = primaryItem.playbackRate ?? 1;
                  const nextRate = Math.max(
                    0.1,
                    Math.min(8, Number((curRate * (primaryItem.durationInFrames / targetFrames)).toFixed(3))),
                  );
                  void onUpdateItem(primaryItem.id, {
                    playbackRate: nextRate,
                    durationInFrames: targetFrames,
                  });
                }}
              >
                {tt('套用时长', 'Apply')}
              </button>
            </div>
          </div>
          <div className="zrjd-insp-muted">
            {tt(
              '当前片段时长约 {sec} 秒（{frames} 帧），会自动换算倍速并对齐时长。',
              'Currently {sec}s ({frames} frames); calculates speed automatically.',
              {
                sec: (primaryItem.durationInFrames / safeFps).toFixed(2),
                frames: primaryItem.durationInFrames,
              },
            )}
          </div>
          {(() => {
            const trackClips = Object.values(timeline.items)
              .filter((it) => it.track === primaryItem.track)
              .sort((a, b) => a.startFrame - b.startFrame);
            const curIdx = trackClips.findIndex((it) => it.id === primaryItem.id);
            const prevClip = curIdx > 0 ? trackClips[curIdx - 1] : undefined;
            const nextClip =
              curIdx >= 0 && curIdx + 1 < trackClips.length ? trackClips[curIdx + 1] : undefined;
            const curStart = primaryItem.startFrame;
            const curDur = primaryItem.durationInFrames;
            const curEnd = curStart + curDur;
            const curRate = primaryItem.playbackRate ?? 1;

            const prevEnd = prevClip ? prevClip.startFrame + prevClip.durationInFrames : 0;
            const gapBefore = prevClip ? curStart - prevEnd : 0;
            const targetDurBefore = curDur + gapBefore;
            const rateBefore =
              gapBefore > 0 && targetDurBefore > 0
                ? Number((curRate * (curDur / targetDurBefore)).toFixed(3))
                : 0;
            const canFillBackward =
              !controlsDisabled &&
              Boolean(prevClip) &&
              gapBefore > 0 &&
              rateBefore >= 0.1 &&
              rateBefore <= 10;

            const gapAfter = nextClip ? nextClip.startFrame - curEnd : 0;
            const targetDurAfter = curDur + gapAfter;
            const rateAfter =
              gapAfter > 0 && targetDurAfter > 0
                ? Number((curRate * (curDur / targetDurAfter)).toFixed(3))
                : 0;
            const canFillForward =
              !controlsDisabled &&
              Boolean(nextClip) &&
              gapAfter > 0 &&
              rateAfter >= 0.1 &&
              rateAfter <= 10;

            const backwardReason = !prevClip
              ? tt('左侧没有相邻片段', 'No previous clip on this track')
              : gapBefore <= 0
                ? tt('左侧已无缝相接', 'No gap before this clip')
                : rateBefore < 0.1 || rateBefore > 10
                  ? tt('所需倍速超出 0.1×–10× 范围', 'Required speed exceeds 0.1×–10×')
                  : tt('自动降/提速并向前延伸，刚好填满左侧空隙（{rate}×）', 'Fill gap before ({rate}×)', {
                      rate: rateBefore,
                    });

            const forwardReason = !nextClip
              ? tt('右侧没有相邻片段', 'No next clip on this track')
              : gapAfter <= 0
                ? tt('右侧已无缝相接', 'No gap after this clip')
                : rateAfter < 0.1 || rateAfter > 10
                  ? tt('所需倍速超出 0.1×–10× 范围', 'Required speed exceeds 0.1×–10×')
                  : tt('自动降/提速并向后延伸，刚好填满右侧空隙（{rate}×）', 'Fill gap after ({rate}×)', {
                      rate: rateAfter,
                    });

            return (
              <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  style={{ flex: 1 }}
                  disabled={!canFillBackward}
                  title={backwardReason}
                  onClick={() => {
                    if (!canFillBackward) return;
                    void onUpdateItem(primaryItem.id, {
                      startFrame: prevEnd,
                      durationInFrames: targetDurBefore,
                      playbackRate: rateBefore,
                    });
                  }}
                >
                  {tt('向前填充', 'Fill Backward')}
                </button>
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  style={{ flex: 1 }}
                  disabled={!canFillForward}
                  title={forwardReason}
                  onClick={() => {
                    if (!canFillForward) return;
                    void onUpdateItem(primaryItem.id, {
                      durationInFrames: targetDurAfter,
                      playbackRate: rateAfter,
                    });
                  }}
                >
                  {tt('向后填充', 'Fill Forward')}
                </button>
              </div>
            );
          })()}
        </InspectorSection>
      )}

      {!isMulti && (
        <InspectorSection title={tt('精确起止帧', 'Frame Timing')} defaultOpen={false}>
          {renderFrameTimingFields()}
        </InspectorSection>
      )}
    </>
  );

  const renderAudioTab = () => {
    const audioFadeFieldIn = primaryItem.kind === 'video' ? 'audioFadeInFrames' : 'fadeInFrames';
    const audioFadeFieldOut = primaryItem.kind === 'video' ? 'audioFadeOutFrames' : 'fadeOutFrames';
    const maxAudioFadeSec = Math.max(
      0.2,
      Math.min(5, primaryItem.durationInFrames / safeFps / 2),
    );
    const hasVolumeKfs = Boolean(!isMulti && primaryItem.keyframes?.volume?.length);
    return (
    <>
      <InspectorSection
        title={tt('音量与淡入淡出', 'Volume & Fades')}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={
          controlsDisabled ||
          (Math.abs(sharedVolume.value - 1) < 1e-4 &&
            !hasVolumeKfs &&
            sharedAudioFadeIn.value === 0 &&
            sharedAudioFadeOut.value === 0)
        }
        onReset={() => {
          if (activeItems.length === 0) return;
          if (isMulti && onUpdateItemsBatch) {
            void onUpdateItemsBatch(
              activeItems.map((it) => ({
                itemId: it.id,
                volume: 1,
                ...(it.kind === 'video'
                  ? { audioFadeInFrames: 0, audioFadeOutFrames: 0 }
                  : { fadeInFrames: 0, fadeOutFrames: 0 }),
              })),
            );
          } else {
            void commitItemPatch({
              volume: 1,
              [audioFadeFieldIn]: 0,
              [audioFadeFieldOut]: 0,
              ...(isMulti ? {} : { keyframes: { volume: [] } }),
            });
          }
        }}
      >
        {animatableScalarRow(
          'volume',
          tt('音量大小', 'Volume'),
          sharedVolume.value,
          0,
          2,
          0.05,
          (v) => void commitItemPatch({ volume: v }),
          {
            defaultValue: 1,
            mixed: sharedVolume.mixed,
            formatVal: (v) => `${Math.round(v * 100)}%`,
          },
        )}
        {!isMulti && (
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            disabled={controlsDisabled || normalizingLoudness || !primaryItem.src}
            style={{ width: '100%' }}
            onClick={() => {
              if (!primaryItem.src) return;
              setNormalizingLoudness(true);
              void (async () => {
                try {
                  const res = await window.zrjdApi.normalizeAudioLoudness({
                    srcPath: primaryItem.src!,
                    targetLufs: -14,
                  });
                  if (res.isSilent) {
                    onToast?.(tt('当前片段几乎无声音，未调整音量', 'Clip appears silent; volume unchanged'));
                  } else {
                    await onUpdateItem(primaryItem.id, { volume: res.suggestedVolumeMultiplier });
                    onToast?.(
                      tt(
                        '已完成响度标准化（{from} LUFS → -14 LUFS，音量调至 {pct}%）',
                        'Loudness normalized ({from} LUFS → -14 LUFS, volume {pct}%)',
                        {
                          from: res.integratedLufs.toFixed(1),
                          pct: Math.round(res.suggestedVolumeMultiplier * 100),
                        },
                      ),
                    );
                  }
                } catch (err) {
                  onToast?.(err instanceof Error ? err.message : String(err));
                } finally {
                  setNormalizingLoudness(false);
                }
              })();
            }}
          >
            <Volume2 size={13} />
            <span>
              {normalizingLoudness
                ? tt('正在分析响度…', 'Analyzing loudness…')
                : tt('一键响度标准化 (-14 LUFS)', 'Normalize Loudness (-14 LUFS)')}
            </span>
          </button>
        )}
        {scalarRow(
          tt('声音淡入 (秒)', 'Audio Fade In (s)'),
          Number((sharedAudioFadeIn.value / safeFps).toFixed(2)),
          0,
          maxAudioFadeSec,
          0.05,
          (sec) => {
            const frames = Math.round(sec * safeFps);
            if (isMulti && onUpdateItemsBatch) {
              void onUpdateItemsBatch(
                activeItems.map((it) => ({
                  itemId: it.id,
                  ...(it.kind === 'video'
                    ? { audioFadeInFrames: frames }
                    : { fadeInFrames: frames }),
                })),
              );
            } else {
              void commitItemPatch({ [audioFadeFieldIn]: frames });
            }
          },
          {
            defaultValue: 0,
            mixed: sharedAudioFadeIn.mixed,
            formatVal: (v) => `${v.toFixed(2)}s`,
          },
        )}
        {scalarRow(
          tt('声音淡出 (秒)', 'Audio Fade Out (s)'),
          Number((sharedAudioFadeOut.value / safeFps).toFixed(2)),
          0,
          maxAudioFadeSec,
          0.05,
          (sec) => {
            const frames = Math.round(sec * safeFps);
            if (isMulti && onUpdateItemsBatch) {
              void onUpdateItemsBatch(
                activeItems.map((it) => ({
                  itemId: it.id,
                  ...(it.kind === 'video'
                    ? { audioFadeOutFrames: frames }
                    : { fadeOutFrames: frames }),
                })),
              );
            } else {
              void commitItemPatch({ [audioFadeFieldOut]: frames });
            }
          },
          {
            defaultValue: 0,
            mixed: sharedAudioFadeOut.mixed,
            formatVal: (v) => `${v.toFixed(2)}s`,
          },
        )}
      </InspectorSection>

      {primaryItem.kind === 'audio' && (
        <InspectorSection title={tt('人声响起自动压低背景音', 'Auto-Duck Under Voice')}>
          <label className="zrjd-field">
            <span>{tt('参考人声轨道', 'Voice Reference Track')}</span>
            <PillSelect
              disabled={controlsDisabled}
              value={primaryItem.duckByTrack ?? ''}
              aria-label={tt('参考人声轨道', 'Voice Reference Track')}
              onChange={(val) =>
                void commitItemPatch({
                  duckByTrack: val ? val : null,
                })
              }
              options={[
                { value: '', label: tt('不启用自动避让', 'Off') },
                ...audioTrackIds
                  .filter((tid) => tid !== primaryItem.track)
                  .map((tid) => {
                    const tName = timeline.tracks[tid]?.name || tid;
                    return {
                      value: tid,
                      label: tName === tid ? tid : `${tName} (${tid})`,
                    };
                  }),
              ]}
            />
          </label>
          {primaryItem.duckByTrack && (
            <>
              {scalarRow(
                tt('自动压低幅度 (dB)', 'Ducking Amount (dB)'),
                primaryItem.duckDb ?? -14,
                -30,
                0,
                1,
                (v) => void commitItemPatch({ duckDb: v }),
                { defaultValue: -14 },
              )}
              {scalarRow(
                tt('渐弱进入时长 (ms)', 'Duck Attack (ms)'),
                primaryItem.duckAttackMs ?? 120,
                20,
                1000,
                20,
                (v) => void commitItemPatch({ duckAttackMs: v }),
                { defaultValue: 120 },
              )}
              {scalarRow(
                tt('恢复音量时长 (ms)', 'Duck Release (ms)'),
                primaryItem.duckReleaseMs ?? 320,
                50,
                2000,
                20,
                (v) => void commitItemPatch({ duckReleaseMs: v }),
                { defaultValue: 320 },
              )}
            </>
          )}
        </InspectorSection>
      )}
    </>
    );
  };

  const renderMaskTab = () => (
    <InspectorSection
      title={tt('蒙版形状与羽化', 'Mask Shape & Feather')}
      resetLabel={tt('重置', 'Reset')}
      resetDisabled={controlsDisabled || !mask}
      onReset={() => {
        onSelectSubTarget?.(null);
        void commitItemPatch({ mask: null });
      }}
    >
      <div className="zrjd-field">
        <span>{tt('遮罩形状', 'Mask Shape')}</span>
        <PillSelect
          disabled={controlsDisabled}
          value={detectMaskPresetValue(mask)}
          aria-label={tt('遮罩形状', 'Mask Shape')}
          onChange={(v) => {
            if (v === 'none') {
              onSelectSubTarget?.(null);
              void commitItemPatch({ mask: null });
            } else {
              onSelectSubTarget?.({ kind: 'mask', itemId: primaryItem.id });
              void commitItemPatch({
                mask: {
                  maskPreset: v as MaskPresetId,
                  feather: 0.04,
                },
              });
            }
          }}
          options={[
            { value: 'none', label: tt('不启用遮罩', 'No Mask') },
            ...CLIP_MASK_PRESETS.map((mp) => ({
              value: mp.id,
              label: maskPresetLabel(mp.id, mp.label),
            })),
          ]}
        />
      </div>
      {mask ? (
        <>
          {scalarRow(
            tt('遮罩宽度', 'Mask Width'),
            mask.width,
            0.05,
            1,
            0.01,
            (v) => void commitItemPatch({ mask: { ...mask, width: v } }),
            { defaultValue: 0.7 },
          )}
          {scalarRow(
            tt('遮罩高度', 'Mask Height'),
            mask.height,
            0.05,
            1,
            0.01,
            (v) => void commitItemPatch({ mask: { ...mask, height: v } }),
            { defaultValue: 0.7 },
          )}
          {scalarRow(
            tt('边缘柔化（羽化）', 'Feather'),
            mask.feather ?? 0,
            0,
            0.5,
            0.01,
            (v) => void commitItemPatch({ mask: { ...mask, feather: v } }),
            { defaultValue: 0.04 },
          )}
          <label className="zrjd-check-row">
            <input
              type="checkbox"
              disabled={controlsDisabled}
              checked={Boolean(mask.invert)}
              onChange={(e) =>
                void commitItemPatch({
                  mask: { ...mask, invert: e.target.checked },
                })
              }
            />
            <span>{tt('保留遮罩外区域（反转）', 'Invert Mask Area')}</span>
          </label>
        </>
      ) : (
        <div className="zrjd-insp-muted">{tt('未添加遮罩', 'No mask')}</div>
      )}
    </InspectorSection>
  );

  const renderEffectsTab = () => (
    <InspectorSection
      title={tt('已加特效链', 'Applied Effects')}
      badge={effects.length > 0 ? String(effects.length) : undefined}
    >
      {isMulti ? (
        <div className="zrjd-insp-muted">
          {tt('请先只选中一个片段后再调整或添加特效。', 'Select a single clip to edit its effects.')}
        </div>
      ) : effects.length === 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {onApplyQuickEffect && (
            <div className="zrjd-quick-fx-grid">
              {QUICK_EFFECT_IDS.map((assetId) => {
                const def = FX_CATALOG[assetId];
                if (!def) return null;
                return (
                  <button
                    key={assetId}
                    type="button"
                    className="zrjd-btn zrjd-btn-sm"
                    disabled={controlsDisabled}
                    onClick={() => void onApplyQuickEffect(primaryItem.id, assetId)}
                  >
                    <Sparkles size={12} />
                    <span>{tCatalog(def.name, locale)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {effects.map((fx) => {
          const def = FX_CATALOG[fx.assetId] ?? LUT_CATALOG[fx.assetId];
          const fxLabel = tCatalog(def?.name ?? fx.assetId, locale);
          const isFxSelected =
            selectedSubTarget?.kind === 'effect' &&
            selectedSubTarget.itemId === primaryItem.id &&
            selectedSubTarget.effectId === fx.id;
          return (
            <div
              key={fx.id}
              className="zrjd-fx-card"
              onClick={() =>
                onSelectSubTarget?.({
                  kind: 'effect',
                  itemId: primaryItem.id,
                  effectId: fx.id,
                  label: fxLabel,
                })
              }
              style={
                isFxSelected
                  ? {
                      borderColor: 'var(--accent)',
                      boxShadow: '0 0 0 1px var(--accent)',
                    }
                  : undefined
              }
            >
              <div className="zrjd-fx-card-head">
                <span>{fxLabel}</span>
                <button
                  type="button"
                  className="zrjd-mini-btn warn"
                  disabled={controlsDisabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isFxSelected) onSelectSubTarget?.(null);
                    void onRemoveEffect(primaryItem.id, fx.id);
                  }}
                  title={tt('移除此效果', 'Remove Effect')}
                  aria-label={tt('移除此效果', 'Remove Effect')}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              {def?.props.map((prop) => {
                if (prop.kind === 'color') {
                  const defaultHex = rgbArrayToHex(prop.default, [1, 1, 1]);
                  const curHex = rgbArrayToHex(fx.overrides?.[prop.key], prop.default);
                  const isDefault = curHex.toLowerCase() === defaultHex.toLowerCase();
                  return (
                    <div
                      key={prop.key}
                      className="zrjd-slider-head"
                      style={{ alignItems: 'center', marginTop: 4 }}
                    >
                      <span>{tCatalog(prop.label, locale)}</span>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <label
                          className="zrjd-insp-color-chip"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="color"
                            aria-label={tCatalog(prop.label, locale)}
                            disabled={controlsDisabled}
                            value={curHex}
                            onChange={(e) => {
                              const rgb = hexToRgbArray(e.target.value);
                              if (rgb) void onUpdateEffect(primaryItem.id, fx.id, { [prop.key]: rgb });
                            }}
                          />
                          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                            {curHex.toUpperCase()}
                          </span>
                        </label>
                        <button
                          type="button"
                          className="zrjd-mini-btn"
                          disabled={controlsDisabled || isDefault}
                          onClick={(e) => {
                            e.stopPropagation();
                            void onUpdateEffect(primaryItem.id, fx.id, {
                              [prop.key]: [...prop.default],
                            });
                          }}
                          title={tt('恢复默认颜色', 'Reset Color')}
                          aria-label={tt('恢复默认颜色', 'Reset Color')}
                        >
                          <RotateCcw size={11} />
                        </button>
                      </div>
                    </div>
                  );
                }
                const rawVal = fx.overrides?.[prop.key];
                const curVal = typeof rawVal === 'number' ? rawVal : prop.default;
                return (
                  <div key={prop.key}>
                    {scalarRow(
                      tCatalog(prop.label, locale),
                      curVal,
                      prop.min,
                      prop.max,
                      prop.step ?? 0.01,
                      (nextVal) =>
                        void onUpdateEffect(primaryItem.id, fx.id, { [prop.key]: nextVal }),
                      { defaultValue: prop.default },
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
          {onOpenEffectsLibrary && (
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              style={{ width: '100%', marginTop: 4 }}
              disabled={controlsDisabled}
              onClick={onOpenEffectsLibrary}
            >
              <Plus size={13} />
              <span>{tt('添加特效', 'Add Effect')}</span>
            </button>
          )}
        </>
      )}
    </InspectorSection>
  );

  const renderAdjustTab = () => (
    <>
      {(primaryItem.kind === 'video' ||
        primaryItem.kind === 'image' ||
        primaryItem.kind === 'gif' ||
        primaryItem.kind === 'svg') && (
        <InspectorSection
          title={tt('画面补齐背景', 'Background Fill')}
          defaultOpen={Boolean(primaryItem.backgroundFill)}
        >
          <BackgroundFillControl
            enabled={Boolean(primaryItem.backgroundFill)}
            mixed={
              isMulti &&
              activeItems.some(
                (it) => Boolean(it.backgroundFill) !== Boolean(primaryItem.backgroundFill),
              )
            }
            mode={bgExtra.backgroundFillMode ?? 'blur'}
            strength={primaryItem.backgroundFillStrength ?? 60}
            color={bgExtra.backgroundFillColor ?? '#0f1115'}
            disabled={controlsDisabled}
            onToggle={(checked) => void commitItemPatch({ backgroundFill: checked })}
            onModeChange={(mode) =>
              void commitItemPatch({ backgroundFill: true, backgroundFillMode: mode })
            }
            onStrengthChange={(v) =>
              void commitItemPatch({ backgroundFill: true, backgroundFillStrength: v })
            }
            onColorChange={(c) =>
              void commitItemPatch({ backgroundFill: true, backgroundFillColor: c })
            }
            onApplyToTrack={
              onApplyTrackBackgroundFill
                ? () =>
                    void onApplyTrackBackgroundFill(primaryItem.track, {
                      backgroundFill: Boolean(primaryItem.backgroundFill),
                      backgroundFillMode: bgExtra.backgroundFillMode ?? 'blur',
                      backgroundFillColor: bgExtra.backgroundFillColor ?? '#0f1115',
                      backgroundFillStrength: primaryItem.backgroundFillStrength ?? 60,
                    })
                : undefined
            }
          />
        </InspectorSection>
      )}

      <InspectorSection
        title={tt('基础调色', 'Color Adjustments')}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={controlsDisabled || !hasFiltersChange}
        onReset={() =>
          void commitItemPatch({
            filters: { brightness: 1, contrast: 1, saturate: 1, blur: 0 },
            ...(isMulti
              ? {}
              : {
                  keyframes: {
                    brightness: [],
                    contrast: [],
                    saturate: [],
                    blur: [],
                  },
                }),
          })
        }
      >
        {animatableScalarRow(
          'brightness',
          tt('亮度', 'Brightness'),
          sharedBrightness.value,
          0.2,
          2,
          0.02,
          (v) => void commitItemPatch({ filters: { brightness: v } }),
          { defaultValue: 1, mixed: sharedBrightness.mixed, formatVal: (v) => `${Math.round(v * 100)}%` },
        )}
        {animatableScalarRow(
          'contrast',
          tt('对比度', 'Contrast'),
          sharedContrast.value,
          0.2,
          2,
          0.02,
          (v) => void commitItemPatch({ filters: { contrast: v } }),
          { defaultValue: 1, mixed: sharedContrast.mixed, formatVal: (v) => `${Math.round(v * 100)}%` },
        )}
        {animatableScalarRow(
          'saturate',
          tt('色彩鲜艳度', 'Saturation'),
          sharedSaturate.value,
          0,
          2.5,
          0.02,
          (v) => void commitItemPatch({ filters: { saturate: v } }),
          { defaultValue: 1, mixed: sharedSaturate.mixed, formatVal: (v) => `${Math.round(v * 100)}%` },
        )}
        {animatableScalarRow(
          'blur',
          tt('画面模糊度', 'Blur'),
          sharedBlur.value,
          0,
          40,
          0.5,
          (v) => void commitItemPatch({ filters: { blur: v } }),
          { defaultValue: 0, mixed: sharedBlur.mixed, formatVal: (v) => `${v.toFixed(1)}px` },
        )}
      </InspectorSection>
    </>
  );

  return (
      <aside
        className="zrjd-panel zrjd-inspector"
        data-inspector-drawer={drawerMode ? 'true' : 'false'}
        data-drawer-open={drawerMode ? (drawerOpen ? 'true' : 'false') : 'true'}
        aria-hidden={drawerMode && !drawerOpen ? true : undefined}
      >
        <div className="zrjd-inspector-header">
          <div className="zrjd-inspector-header-top">
            <span className="zrjd-inspector-heading">
              {primaryItem.kind === 'captions'
                ? tt('字幕属性', 'Caption Properties')
                : tt('片段属性', 'Clip Properties')}
            </span>
            <div className="zrjd-inspector-header-actions">
              <span className="zrjd-badge">
                {isMulti ? tt('多选', 'Multi') : kindLabel(primaryItem.kind)}
              </span>
              {drawerMode && onCloseDrawer && (
                <button
                  type="button"
                  className="zrjd-icon-btn zrjd-btn-sm zrjd-inspector-drawer-close"
                  onClick={onCloseDrawer}
                  aria-label={tt('收起属性面板', 'Collapse Inspector')}
                  title={tt('收起属性面板', 'Collapse Inspector')}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>
          <div className="zrjd-inspector-subname" title={getClipDisplayName(primaryItem)}>
            {isMulti
              ? tt('已选 {n} 个片段（统一调节）', '{n} clips selected', { n: activeItems.length })
              : getClipDisplayName(primaryItem)}
          </div>
        </div>

        <div
          ref={tabsWrapRef}
          className={`zrjd-insp-tabs-wrap${tabScrollState.left ? ' can-scroll-left' : ''}${tabScrollState.right ? ' can-scroll-right' : ''}`}
        >
          {tabScrollState.left && (
            <button
              type="button"
              className="zrjd-insp-tabs-scroll-btn left"
              aria-label={tt('向左滚动属性分类', 'Scroll categories left')}
              title={tt('向左滚动查看隐藏分类', 'Scroll left')}
              onClick={() => {
                const scroller = tabsWrapRef.current?.querySelector<HTMLElement>('.zrjd-insp-tabs');
                scroller?.scrollBy({ left: -96, behavior: 'smooth' });
              }}
            >
              <ChevronLeft size={12} />
            </button>
          )}
          <SegmentedTabsContainer
            activeKey={visibleTab}
            className="zrjd-insp-tabs"
            role="tablist"
            aria-label={tt('属性分类', 'Inspector Categories')}
          >
            {tabMeta
              .filter((t) => availableTabs[t.id])
              .map((tabItem) => {
                const selected = visibleTab === tabItem.id;
                return (
                  <button
                    key={tabItem.id}
                    id={`${tabGroupId}-${tabItem.id}-tab`}
                    type="button"
                    role="tab"
                    aria-controls={`${tabGroupId}-panel`}
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    className={`zrjd-insp-tab${selected ? ' active' : ''}`}
                    onClick={() => {
                      autoTabRestoreRef.current = null;
                      setActiveTab(tabItem.id);
                    }}
                    onKeyDown={(e) => handleTabKeyDown(tabItem.id, e)}
                  >
                    <span>{tabItem.label}</span>
                    {tabItem.hasDot && <span className="zrjd-insp-tab-dot" aria-hidden="true" />}
                  </button>
                );
              })}
          </SegmentedTabsContainer>
          {tabScrollState.right && (
            <button
              type="button"
              className="zrjd-insp-tabs-scroll-btn right"
              aria-label={tt('向右滚动属性分类', 'Scroll categories right')}
              title={tt('向右滚动查看隐藏分类', 'Scroll right')}
              onClick={() => {
                const scroller = tabsWrapRef.current?.querySelector<HTMLElement>('.zrjd-insp-tabs');
                scroller?.scrollBy({ left: 96, behavior: 'smooth' });
              }}
            >
              <ChevronRight size={12} />
            </button>
          )}
        </div>

        <div
          id={`${tabGroupId}-panel`}
          role="tabpanel"
          aria-labelledby={`${tabGroupId}-${visibleTab}-tab`}
          className="zrjd-inspector-scroll"
        >
          <SlideTabPanel
            tabKey={visibleTab}
            tabOrder={tabMeta.map((t) => t.id)}
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            {isTrackLocked && (
              <div className="zrjd-warn-hint" role="status">
                {tt('所属轨道已锁定，请先解锁再编辑', 'Track is locked — unlock it before editing')}
              </div>
            )}

            {visibleTab === 'basic' && renderBasicTab()}
            {visibleTab === 'animation' && renderAnimationTab()}
            {visibleTab === 'speed' && renderSpeedTab()}
            {visibleTab === 'audio' && renderAudioTab()}
            {visibleTab === 'mask' && renderMaskTab()}
            {visibleTab === 'effects' && renderEffectsTab()}
            {visibleTab === 'adjust' && renderAdjustTab()}
          </SlideTabPanel>
        </div>
      </aside>
  );
});
