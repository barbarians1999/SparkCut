import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject } from 'react';
import { ArrowRightLeft, ChevronDown, ChevronLeft, ChevronRight, Search, X } from 'lucide-react';
import {
  ASPECT_PRESETS,
  CAPTION_STYLES,
  captionStyleFor,
} from '../../core/catalogs';
import type {
  ClipEffect,
  ClipEffectValue,
  KeyframeEasing,
  KeyframeProp,
  TimelineDoc,
  TimelineItem,
  TrackId,
  TransitionDirection,
  TransitionItem,
  WatermarkPosition,
  ZoomShape,
} from '../../core/types';
import { getClipDisplayName, timelineTrackIds } from '../../core/schema';
import { sampleKeyframes, upsertKeyframe } from '../../core/keyframes';
import { PillSelect } from './ui/PillSelect';
import { SegmentedTabsContainer, SlideTabPanel } from './ui/SegmentedTabs';
import { useT } from '../i18n/locale';
import {
  getPlayheadFrame as getStorePlayheadFrame,
  usePlayheadSelector,
} from '../renderer/playheadStore';
import {
  CAPTION_SCALE_MAX,
  CAPTION_SCALE_MIN,
  CAPTION_SCALE_STEP,
  captionRatioToScale,
  captionScaleToRatio,
  formatFontSizeScale,
} from '../utils/fontSizeScale';
import {
  buildFontWeightSelectOptions,
  normalizeFontWeight,
  resolveFontWeightForSelection,
} from '../utils/fontWeight';
import { formatAspectLabel } from '../utils/format';
import type { ActiveSubSelection } from '../types';
import { FontPickerDropdown } from './FontPickerModal';
import { KeyframeCurveEditor } from './inspector/KeyframeCurveEditor';
import { KeyframeRowControls, findAdjacentKeyframes } from './inspector/KeyframeRowControls';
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
import {
  INSPECTOR_TAB_ORDER,
  type InspectorSectionProps,
  type InspectorTab,
  type ScalarRowOptions,
  kindLabel,
  resolveSharedNumber,
  toHexColor,
} from './inspector/inspectorUtils';
import { AdjustTab } from './inspector/tabs/AdjustTab';
import { AnimationTab } from './inspector/tabs/AnimationTab';
import { AudioTab } from './inspector/tabs/AudioTab';
import { BasicTab } from './inspector/tabs/BasicTab';
import { EffectsTab } from './inspector/tabs/EffectsTab';
import { MaskTab } from './inspector/tabs/MaskTab';
import { SpeedTab } from './inspector/tabs/SpeedTab';

function InspectorSection({
  title,
  badge,
  defaultOpen = true,
  onReset,
  resetDisabled,
  resetLabel = '重置',
  children,
}: InspectorSectionProps) {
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
    patch: {
      transitionType?: string;
      durationInFrames?: number;
      direction?: TransitionDirection;
    },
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
  preferStyleTabWhenCueSelected?: boolean;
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
  preferStyleTabWhenCueSelected = false,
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
  const [openCurveProp, setOpenCurveProp] = useState<KeyframeProp | null>(null);
  const [normalizingLoudness, setNormalizingLoudness] = useState(false);
  const [watermarkTextDraft, setWatermarkTextDraft] = useState('');
  const watermarkComposingRef = useRef(false);

  const captionTracks = useMemo(() => {
    const ids = timelineTrackIds(timeline).filter(
      (tid) => trackKindOfTimeline(timeline, tid) === 'caption',
    );
    return ids.length > 0 ? ids : ['C1'];
  }, [timeline]);

  const prevCueSelectedForTabRef = useRef(false);
  useEffect(() => {
    setCaptionTrackOverride(null);
    const hasCue = Boolean(selectedCueId);
    if (hasCue && !prevCueSelectedForTabRef.current && preferStyleTabWhenCueSelected) {
      setCaptionInspectorTab('style');
    } else if (!hasCue && prevCueSelectedForTabRef.current && !preferStyleTabWhenCueSelected) {
      setCaptionInspectorTab('list');
    }
    prevCueSelectedForTabRef.current = hasCue;
  }, [selectedCueId, preferStyleTabWhenCueSelected]);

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
  const selectedHasKeyframes = activeItems.some((it) =>
    Boolean(it.keyframes && Object.keys(it.keyframes).length > 0),
  );
  const inspectorLivePlayhead = Boolean(primaryItem) && (!isPlaying || selectedHasKeyframes);
  const lastLivePlayheadRef = useRef<number>(playheadFrame ?? getStorePlayheadFrame());
  const effectivePlayheadFromStore = usePlayheadSelector((frame) => {
    if (playheadFrame !== undefined) return playheadFrame;
    if (inspectorLivePlayhead) {
      lastLivePlayheadRef.current = frame;
      return frame;
    }
    return lastLivePlayheadRef.current;
  });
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
    } else {
      setDraftStartFrame('');
      setDraftDuration('');
    }
  }, [primaryItem?.id, primaryItem?.startFrame, primaryItem?.durationInFrames]);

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
      const keys = Object.keys(patch).sort().join(',');
      void onUpdateCaptions({
        action: 'style',
        captionTrackId: activeCaptionTrackId,
        trackId: activeCaptionTrackId,
        ...(keys ? { historyCoalesceKey: `ui:cap-style:${activeCaptionTrackId}:${keys}` } : {}),
        json: patch,
      });
    };

    const commitCaptionLayout = (patch: Record<string, unknown>) => {
      const keys = Object.keys(patch).sort().join(',');
      void onUpdateCaptions({
        action: 'layout',
        captionTrackId: activeCaptionTrackId,
        trackId: activeCaptionTrackId,
        ...(keys ? { historyCoalesceKey: `ui:cap-layout:${activeCaptionTrackId}:${keys}` } : {}),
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
              {...(playheadFrame !== undefined ? { playheadFrame } : {})}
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
                  24,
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

  const mask = primaryItem.mask;
  const props = primaryItem.props ?? {};
  const effects: ClipEffect[] = primaryItem.effects ?? [];

  const scalarRow = (
    label: string,
    val: number,
    min: number,
    max: number,
    step: number,
    onCommit: (next: number) => void,
    opts?: ScalarRowOptions,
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

  const effectivePlayhead = playheadFrame ?? effectivePlayheadFromStore;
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
    const liveGlobal = getPlayheadFrame
      ? getPlayheadFrame()
      : (playheadFrame ?? getStorePlayheadFrame());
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
    const liveGlobal = getPlayheadFrame
      ? getPlayheadFrame()
      : (playheadFrame ?? getStorePlayheadFrame());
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
    opts?: ScalarRowOptions,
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

  const sharedRate = resolveSharedNumber(activeItems, (it) => it.playbackRate, 1);
  const sharedPosterize = resolveSharedNumber(activeItems, (it) => it.posterizeFps, 0);
  const sharedX = resolveSharedNumber(activeItems, (it) => it.transform?.x, 0);
  const sharedY = resolveSharedNumber(activeItems, (it) => it.transform?.y, 0);
  const sharedScaleX = resolveSharedNumber(activeItems, (it) => it.transform?.scaleX ?? it.transform?.scale, 1);
  const sharedScaleY = resolveSharedNumber(activeItems, (it) => it.transform?.scaleY ?? it.transform?.scale, 1);
  const sharedRot = resolveSharedNumber(activeItems, (it) => it.transform?.rotation, 0);
  const sharedOpacity = resolveSharedNumber(activeItems, (it) => it.transform?.opacity, 1);
  const sharedPersp = resolveSharedNumber(activeItems, (it) => it.transform?.perspective, 0);
  const sharedRotX = resolveSharedNumber(activeItems, (it) => it.transform?.rotateX, 0);
  const sharedRotY = resolveSharedNumber(activeItems, (it) => it.transform?.rotateY, 0);
  const sharedSkewX = resolveSharedNumber(activeItems, (it) => it.transform?.skewX, 0);
  const sharedBrightness = resolveSharedNumber(activeItems, (it) => it.filters?.brightness, 1);
  const sharedContrast = resolveSharedNumber(activeItems, (it) => it.filters?.contrast, 1);
  const sharedSaturate = resolveSharedNumber(activeItems, (it) => it.filters?.saturate, 1);
  const sharedBlur = resolveSharedNumber(activeItems, (it) => it.filters?.blur, 0);
  const sharedVolume = resolveSharedNumber(activeItems, (it) => it.volume, 1);
  const sharedFadeIn = resolveSharedNumber(activeItems, (it) => it.fadeInFrames, 0);
  const sharedFadeOut = resolveSharedNumber(activeItems, (it) => it.fadeOutFrames, 0);
  const sharedAudioFadeIn = resolveSharedNumber(
    activeItems,
    (it) => (it.kind === 'video' ? (it.audioFadeInFrames ?? it.fadeInFrames) : it.fadeInFrames),
    0,
  );
  const sharedAudioFadeOut = resolveSharedNumber(
    activeItems,
    (it) => (it.kind === 'video' ? (it.audioFadeOutFrames ?? it.fadeOutFrames) : it.fadeOutFrames),
    0,
  );

  const audioTrackIds = timeline.trackOrder.filter(
    (tid) => timeline.tracks[tid]?.kind === 'audio' || tid.startsWith('A'),
  );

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
    (props.layerOutlineStyle !== undefined && props.layerOutlineStyle !== 'solid') ||
    (props.layerOutlineWidth !== undefined && Number(props.layerOutlineWidth) !== 8) ||
    (props.layerOutlineOpacity !== undefined && Number(props.layerOutlineOpacity) !== 100) ||
    (typeof props.layerOutlineColor === 'string' &&
      props.layerOutlineColor.trim().toLowerCase() !== '#f8f5ee') ||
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
              {isMulti ? tt('多选', 'Multi') : kindLabel(primaryItem.kind, tt)}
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

          {visibleTab === 'basic' && (
            <BasicTab
              timeline={timeline}
              primaryItem={primaryItem}
              activeItems={activeItems}
              selectedExplainers={selectedExplainers}
              isMulti={isMulti}
              controlsDisabled={controlsDisabled}
              decodeBaseUrl={decodeBaseUrl}
              decodeToken={decodeToken}
              hasSpeedTab={availableTabs.speed}
              hasBasicTransformChange={hasBasicTransformChange}
              has25DChange={has25DChange}
              hasLayerStylingChange={hasLayerStylingChange}
              sharedX={sharedX}
              sharedY={sharedY}
              sharedScaleX={sharedScaleX}
              sharedScaleY={sharedScaleY}
              sharedRot={sharedRot}
              sharedOpacity={sharedOpacity}
              sharedPersp={sharedPersp}
              sharedRotX={sharedRotX}
              sharedRotY={sharedRotY}
              sharedSkewX={sharedSkewX}
              sharedPosterize={sharedPosterize}
              commitItemPatch={commitItemPatch}
              commitPropsPatch={commitPropsPatch}
              commitExplainerBatchProps={commitExplainerBatchProps}
              onUpdateItemProps={onUpdateItemProps}
              onToast={onToast}
              Section={InspectorSection}
              renderScalarRow={scalarRow}
              renderAnimatableScalarRow={animatableScalarRow}
              renderFrameTimingFields={renderFrameTimingFields}
            />
          )}

          {visibleTab === 'animation' && (
            <AnimationTab
              primaryItem={primaryItem}
              isMulti={isMulti}
              controlsDisabled={controlsDisabled}
              safeFps={safeFps}
              sharedFadeIn={sharedFadeIn}
              sharedFadeOut={sharedFadeOut}
              prevItemId={prevItemId}
              nextItemId={nextItemId}
              incomingTransition={incomingTransition}
              outgoingTransition={outgoingTransition}
              commitItemPatch={commitItemPatch}
              commitPropsPatch={commitPropsPatch}
              onSetZoom={onSetZoom}
              onApplyTransition={onApplyTransition}
              onUpdateTransition={onUpdateTransition}
              onRemoveTransition={onRemoveTransition}
              Section={InspectorSection}
              renderScalarRow={scalarRow}
            />
          )}

          {visibleTab === 'speed' && (
            <SpeedTab
              timeline={timeline}
              primaryItem={primaryItem}
              isMulti={isMulti}
              controlsDisabled={controlsDisabled}
              safeFps={safeFps}
              sharedRate={sharedRate}
              commitItemPatch={commitItemPatch}
              onUpdateItem={onUpdateItem}
              Section={InspectorSection}
              renderScalarRow={scalarRow}
              renderFrameTimingFields={renderFrameTimingFields}
            />
          )}

          {visibleTab === 'audio' && (
            <AudioTab
              timeline={timeline}
              primaryItem={primaryItem}
              activeItems={activeItems}
              isMulti={isMulti}
              controlsDisabled={controlsDisabled}
              safeFps={safeFps}
              sharedVolume={sharedVolume}
              sharedAudioFadeIn={sharedAudioFadeIn}
              sharedAudioFadeOut={sharedAudioFadeOut}
              audioTrackIds={audioTrackIds}
              normalizingLoudness={normalizingLoudness}
              setNormalizingLoudness={setNormalizingLoudness}
              commitItemPatch={commitItemPatch}
              onUpdateItem={onUpdateItem}
              onUpdateItemsBatch={onUpdateItemsBatch}
              onToast={onToast}
              Section={InspectorSection}
              renderScalarRow={scalarRow}
              renderAnimatableScalarRow={animatableScalarRow}
            />
          )}

          {visibleTab === 'mask' && (
            <MaskTab
              primaryItem={primaryItem}
              controlsDisabled={controlsDisabled}
              commitItemPatch={commitItemPatch}
              onSelectSubTarget={onSelectSubTarget}
              Section={InspectorSection}
              renderScalarRow={scalarRow}
            />
          )}

          {visibleTab === 'effects' && (
            <EffectsTab
              primaryItem={primaryItem}
              isMulti={isMulti}
              controlsDisabled={controlsDisabled}
              selectedSubTarget={selectedSubTarget}
              onSelectSubTarget={onSelectSubTarget}
              onApplyQuickEffect={onApplyQuickEffect}
              onUpdateEffect={onUpdateEffect}
              onRemoveEffect={onRemoveEffect}
              onOpenEffectsLibrary={onOpenEffectsLibrary}
              Section={InspectorSection}
              renderScalarRow={scalarRow}
            />
          )}

          {visibleTab === 'adjust' && (
            <AdjustTab
              primaryItem={primaryItem}
              activeItems={activeItems}
              isMulti={isMulti}
              controlsDisabled={controlsDisabled}
              sharedBrightness={sharedBrightness}
              sharedContrast={sharedContrast}
              sharedSaturate={sharedSaturate}
              sharedBlur={sharedBlur}
              hasFiltersChange={hasFiltersChange}
              commitItemPatch={commitItemPatch}
              onApplyTrackBackgroundFill={onApplyTrackBackgroundFill}
              Section={InspectorSection}
              renderAnimatableScalarRow={animatableScalarRow}
            />
          )}
        </SlideTabPanel>
      </div>
    </aside>
  );
});
