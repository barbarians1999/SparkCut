import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Cpu,
  Film,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Mic,
  Music,
  Palette,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Shapes,
  Sparkles,
  Trash2,
  Type,
} from 'lucide-react';
import { PillSelect, type PillSelectOption } from './ui/PillSelect';
import { SegmentedTabsContainer, SlideTabPanel } from './ui/SegmentedTabs';
import { MediaThumbCard } from './library/MediaThumbCard';
import {
  ExplainerMiniPreview,
  FxMiniPreview,
  LutMiniPreview,
  TransitionMiniPreview,
} from './library/LibraryLivePreviews';
import {
  AUDIO_TRANSITION_ORDER,
  CAMERA_PRESET_ORDER,
  CAMERA_PRESETS,
  CAPTION_STYLES,
  EXPLAINER_TEMPLATE_CATALOG,
  FX_CATALOG,
  FX_LIBRARY_VISIBLE,
  LUT_CATALOG,
  LUT_ORDER,
  PAPER_BACKGROUND_PRESETS,
  TRANSITION_LABELS,
  TRANSITION_ORDER,
  VECTOR_SHAPE_KINDS,
} from '../../core/catalogs';
import {
  DEFAULT_TEXT_STYLE_CARDS,
  SAVED_TEXT_STYLES_EVENT,
  deleteUserTextStyle,
  extractTextStyleProps,
  loadUserSavedTextStyles,
  renameUserTextStyle,
  saveUserTextStyle,
  type SavedTextStyleItem,
} from '../utils/savedTextStyles';
import {
  CameraSwatch,
  MosaicSwatch,
  PaperSwatch,
  ShapeSwatch,
  SolidSwatch,
} from './library/LibraryStaticPreviews';
import type { MediaAsset, TimelineDoc, TimelineItem, TrackId } from '../../core/types';
import { tCatalog } from '../i18n/dict';
import { useT } from '../i18n/locale';
import type { DirectoryWatchRule, LibraryPanelWatchProps, WatchImportEvent } from '../types';
import {
  TEXT_DESIGN_PX_DEFAULT,
  captionRatioToScale,
  formatFontSizeScale,
} from '../utils/fontSizeScale';
import { MediaCleanupModal } from './MediaCleanupModal';
import { SubtitleListPanel, type UpdateCaptionsResult } from './library/SubtitleListPanel';
import {
  extractEditableCuesForTrack,
  setActiveDraggedAssetKind,
  trackKindOfTimeline,
} from './timeline/timelineUtils';

export type LibraryTab =
  | 'media'
  | 'sfx'
  | 'fx'
  | 'transitions'
  | 'authoring'
  | 'explainers'
  | 'captions';

type AudioCategory = 'all' | 'bgm' | 'whoosh' | 'ui' | 'impact' | 'ambient';

interface BundledAudioEntry {
  id: string;
  name: string;
  labelZh: string;
  labelEn: string;
  category: Exclude<AudioCategory, 'all'>;
  assetUrl: string;
  filePath?: string;
}

const FALLBACK_BUNDLED_AUDIO: readonly BundledAudioEntry[] = [
  // BGM tracks (assets/audio/)
  { id: 'library:sound:track-1', name: 'track-1', labelZh: '轻快纪录配乐 01', labelEn: 'Documentary BGM 01', category: 'bgm', assetUrl: '/assets/audio/track-1.mp3' },
  { id: 'library:sound:track-2', name: 'track-2', labelZh: '历史沉思配乐 02', labelEn: 'Reflective BGM 02', category: 'bgm', assetUrl: '/assets/audio/track-2.mp3' },
  { id: 'library:sound:track-3', name: 'track-3', labelZh: '叙事推进配乐 03', labelEn: 'Narrative Pulse BGM 03', category: 'bgm', assetUrl: '/assets/audio/track-3.mp3' },
  // Sound Effects (assets/sound-effects/)
  { id: 'library:sound:airy-short-whoosh', name: 'airy-short-whoosh', labelZh: '轻柔短风声甩入', labelEn: 'Airy Short Whoosh', category: 'whoosh', assetUrl: '/assets/sound-effects/airy-short-whoosh.mp3' },
  { id: 'library:sound:deep-short-whoosh', name: 'deep-short-whoosh', labelZh: '低沉短促转场声', labelEn: 'Deep Short Whoosh', category: 'whoosh', assetUrl: '/assets/sound-effects/deep-short-whoosh.mp3' },
  { id: 'library:sound:simple-whoosh', name: 'simple-whoosh', labelZh: '简洁擦过转场声', labelEn: 'Simple Whoosh', category: 'whoosh', assetUrl: '/assets/sound-effects/simple-whoosh.mp3' },
  { id: 'library:sound:soft-air-whoosh', name: 'soft-air-whoosh', labelZh: '柔和气流感转场', labelEn: 'Soft Air Whoosh', category: 'whoosh', assetUrl: '/assets/sound-effects/soft-air-whoosh.mp3' },
  { id: 'library:sound:record-scratch-rewind', name: 'record-scratch-rewind', labelZh: '唱片倒带划碟声', labelEn: 'Record Scratch Rewind', category: 'whoosh', assetUrl: '/assets/sound-effects/record-scratch-rewind.mp3' },
  { id: 'library:sound:record-scratch-stop', name: 'record-scratch-stop', labelZh: '唱片急停刹声', labelEn: 'Record Scratch Stop', category: 'whoosh', assetUrl: '/assets/sound-effects/record-scratch-stop.mp3' },
  { id: 'library:sound:clean-ding', name: 'clean-ding', labelZh: '清脆提示叮声', labelEn: 'Clean Ding', category: 'ui', assetUrl: '/assets/sound-effects/clean-ding.mp3' },
  { id: 'library:sound:crisp-ui-click', name: 'crisp-ui-click', labelZh: '清脆界面点击', labelEn: 'Crisp UI Click', category: 'ui', assetUrl: '/assets/sound-effects/crisp-ui-click.mp3' },
  { id: 'library:sound:mouse-click', name: 'mouse-click', labelZh: '鼠标清脆单击', labelEn: 'Mouse Click', category: 'ui', assetUrl: '/assets/sound-effects/mouse-click.mp3' },
  { id: 'library:sound:new-notification-ping', name: 'new-notification-ping', labelZh: '新消息提示音', labelEn: 'Notification Ping', category: 'ui', assetUrl: '/assets/sound-effects/new-notification-ping.mp3' },
  { id: 'library:sound:phone-notification-ping', name: 'phone-notification-ping', labelZh: '手机消息提示音', labelEn: 'Phone Notification', category: 'ui', assetUrl: '/assets/sound-effects/phone-notification-ping.mp3' },
  { id: 'library:sound:sent-message-ping', name: 'sent-message-ping', labelZh: '发送消息提示', labelEn: 'Sent Message Ping', category: 'ui', assetUrl: '/assets/sound-effects/sent-message-ping.mp3' },
  { id: 'library:sound:success-chime', name: 'success-chime', labelZh: '成功提示和弦', labelEn: 'Success Chime', category: 'ui', assetUrl: '/assets/sound-effects/success-chime.mp3' },
  { id: 'library:sound:synthetic-bubble-pop', name: 'synthetic-bubble-pop', labelZh: '气泡弹出声', labelEn: 'Bubble Pop', category: 'ui', assetUrl: '/assets/sound-effects/synthetic-bubble-pop.mp3' },
  { id: 'library:sound:tiny-bubble-pop', name: 'tiny-bubble-pop', labelZh: '小气泡轻弹声', labelEn: 'Tiny Bubble Pop', category: 'ui', assetUrl: '/assets/sound-effects/tiny-bubble-pop.mp3' },
  { id: 'library:sound:ui-pop-up-alert', name: 'ui-pop-up-alert', labelZh: '弹窗提示音', labelEn: 'Popup Alert', category: 'ui', assetUrl: '/assets/sound-effects/ui-pop-up-alert.mp3' },
  { id: 'library:sound:cash-register-success', name: 'cash-register-success', labelZh: '收银机叮咚声', labelEn: 'Cash Register', category: 'ui', assetUrl: '/assets/sound-effects/cash-register-success.mp3' },
  { id: 'library:sound:censor-beep', name: 'censor-beep', labelZh: '消音哔声', labelEn: 'Censor Beep', category: 'ui', assetUrl: '/assets/sound-effects/censor-beep.mp3' },
  { id: 'library:sound:deep-impact-hit', name: 'deep-impact-hit', labelZh: '重低音砸点冲击', labelEn: 'Deep Impact Hit', category: 'impact', assetUrl: '/assets/sound-effects/deep-impact-hit.mp3' },
  { id: 'library:sound:vine-boom-impact', name: 'vine-boom-impact', labelZh: '重鼓点强调冲击', labelEn: 'Boom Impact', category: 'impact', assetUrl: '/assets/sound-effects/vine-boom-impact.mp3' },
  { id: 'library:sound:dramatic-thunder-roll', name: 'dramatic-thunder-roll', labelZh: '戏剧雷鸣滚奏', labelEn: 'Dramatic Thunder Roll', category: 'impact', assetUrl: '/assets/sound-effects/dramatic-thunder-roll.mp3' },
  { id: 'library:sound:fast-suspense-riser', name: 'fast-suspense-riser', labelZh: '快速悬念拉升', labelEn: 'Fast Suspense Riser', category: 'impact', assetUrl: '/assets/sound-effects/fast-suspense-riser.mp3' },
  { id: 'library:sound:long-suspense-riser', name: 'long-suspense-riser', labelZh: '长悬念气氛推高', labelEn: 'Long Suspense Riser', category: 'impact', assetUrl: '/assets/sound-effects/long-suspense-riser.mp3' },
  { id: 'library:sound:sharp-bass-riser', name: 'sharp-bass-riser', labelZh: '低音上扬强调', labelEn: 'Sharp Bass Riser', category: 'impact', assetUrl: '/assets/sound-effects/sharp-bass-riser.mp3' },
  { id: 'library:sound:short-drum-roll-sting', name: 'short-drum-roll-sting', labelZh: '短鼓点收尾', labelEn: 'Short Drum Roll', category: 'impact', assetUrl: '/assets/sound-effects/short-drum-roll-sting.mp3' },
  { id: 'library:sound:anime-wow-reaction', name: 'anime-wow-reaction', labelZh: '惊叹反应音效', labelEn: 'Wow Reaction', category: 'impact', assetUrl: '/assets/sound-effects/anime-wow-reaction.mp3' },
  { id: 'library:sound:awkward-crow-flyby', name: 'awkward-crow-flyby', labelZh: '冷场乌鸦飞过', labelEn: 'Awkward Crow Flyby', category: 'impact', assetUrl: '/assets/sound-effects/awkward-crow-flyby.mp3' },
  { id: 'library:sound:sitcom-laugh-track', name: 'sitcom-laugh-track', labelZh: '情景喜剧笑声', labelEn: 'Laugh Track', category: 'impact', assetUrl: '/assets/sound-effects/sitcom-laugh-track.mp3' },
  { id: 'library:sound:camera-shutter', name: 'camera-shutter', labelZh: '相机快门定格', labelEn: 'Camera Shutter', category: 'ambient', assetUrl: '/assets/sound-effects/camera-shutter.mp3' },
  { id: 'library:sound:short-shutter-click', name: 'short-shutter-click', labelZh: '短促快门咔嚓', labelEn: 'Short Shutter Click', category: 'ambient', assetUrl: '/assets/sound-effects/short-shutter-click.mp3' },
  { id: 'library:sound:vintage-camera-shutter', name: 'vintage-camera-shutter', labelZh: '复古机械快门声', labelEn: 'Vintage Camera Shutter', category: 'ambient', assetUrl: '/assets/sound-effects/vintage-camera-shutter.mp3' },
  { id: 'library:sound:gear-turn-click', name: 'gear-turn-click', labelZh: '齿轮机械转动声', labelEn: 'Gear Turn Click', category: 'ambient', assetUrl: '/assets/sound-effects/gear-turn-click.mp3' },
  { id: 'library:sound:light-clock-tick', name: 'light-clock-tick', labelZh: '轻柔时钟走字声', labelEn: 'Clock Tick', category: 'ambient', assetUrl: '/assets/sound-effects/light-clock-tick.mp3' },
  { id: 'library:sound:keyboard-typing-loop', name: 'keyboard-typing-loop', labelZh: '键盘连续打字声', labelEn: 'Keyboard Typing Loop', category: 'ambient', assetUrl: '/assets/sound-effects/keyboard-typing-loop.mp3' },
  { id: 'library:sound:slow-dell-keyboard-typing', name: 'slow-dell-keyboard-typing', labelZh: '慢速薄膜键盘打字', labelEn: 'Slow Keyboard Typing', category: 'ambient', assetUrl: '/assets/sound-effects/slow-dell-keyboard-typing.mp3' },
  { id: 'library:sound:mechanical-clicking-loop', name: 'mechanical-clicking-loop', labelZh: '机械按键连续声', labelEn: 'Mechanical Clicking', category: 'ambient', assetUrl: '/assets/sound-effects/mechanical-clicking-loop.mp3' },
  { id: 'library:sound:glitchy-tv-signal', name: 'glitchy-tv-signal', labelZh: '电视信号雪花干扰', labelEn: 'Glitchy TV Signal', category: 'ambient', assetUrl: '/assets/sound-effects/glitchy-tv-signal.mp3' },
  { id: 'library:sound:tv-switch-off-noise', name: 'tv-switch-off-noise', labelZh: '老电视关机断电声', labelEn: 'TV Switch Off', category: 'ambient', assetUrl: '/assets/sound-effects/tv-switch-off-noise.mp3' },
  { id: 'library:sound:video-call-ringtone', name: 'video-call-ringtone', labelZh: '视频通话铃声', labelEn: 'Video Call Ringtone', category: 'ambient', assetUrl: '/assets/sound-effects/video-call-ringtone.mp3' },
];

export interface LibraryPanelProps extends LibraryPanelWatchProps {
  mediaPool: Record<string, MediaAsset>;
  timeline: TimelineDoc;
  selectedItem: TimelineItem | null;
  playheadFrame: number;
  playheadFrameRef?: React.MutableRefObject<number>;
  activeTab?: LibraryTab;
  onTabChange?: (tab: LibraryTab) => void;
  disabled: boolean;
  importing?: boolean;
  projectId?: string;
  decodeBaseUrl?: string;
  decodeToken?: string;
  onImportMedia: () => Promise<void>;
  onImportFolder?: () => Promise<void>;
  onImportDroppedPaths?: (paths: string[]) => Promise<void>;
  onOpenCleanup?: () => void;
  onAddAssetToTimeline: (asset: MediaAsset, trackId?: TrackId) => Promise<void>;
  onSetDefaultImportTrack?: (trackId: TrackId, kind: 'video' | 'audio') => Promise<void>;
  onCreateAndSelectTrack?: (kind: 'video' | 'audio') => Promise<TrackId | null>;
  onForceProxy?: (asset: MediaAsset) => Promise<void>;
  onRemoveAsset?: (asset: MediaAsset) => Promise<void>;
  onRefreshProject?: () => Promise<void>;
  onToast?: (msg: string) => void;
  onApplyEffect: (assetId: string) => Promise<void>;
  onApplyTransition: (transitionType: string) => Promise<void>;
  onAddAuthoredItem: (entry: Record<string, unknown>) => Promise<void>;
  onUpdateTextProps?: (itemId: string, propsPatch: Record<string, unknown>) => Promise<void>;
  onUpdateCaptions: (args: Record<string, unknown>) => Promise<UpdateCaptionsResult>;
  onOpenTranscriptWorkspace?: () => void;
  onSeekFrame?: (frame: number) => void;
  selectedCueId?: string | null;
  selectedCueSeq?: number;
  onSelectCue?: (cueId: string | null, opts?: { fromPlaybackFollow?: boolean }) => void;
  isPlaying?: boolean;
  selectedAssetId?: string | null;
  onSelectAsset?: (asset: MediaAsset) => void;
  /** 点击素材卡片：在中间预览大框里临时展示该素材 */
  onPreviewAsset?: (asset: MediaAsset) => void;
}

const DEFAULT_CAPTION_TRACKS: readonly TrackId[] = ['C1'];

export const LibraryPanel = memo(function LibraryPanel({
  mediaPool,
  timeline,
  selectedItem,
  playheadFrame,
  playheadFrameRef,
  activeTab: controlledTab,
  onTabChange,
  disabled,
  importing = false,
  projectId,
  decodeBaseUrl,
  decodeToken,
  onImportMedia,
  onImportFolder,
  onImportDroppedPaths,
  onOpenCleanup,
  onAddAssetToTimeline,
  onSetDefaultImportTrack,
  onCreateAndSelectTrack,
  onForceProxy,
  onRemoveAsset,
  onRefreshProject,
  onToast,
  onApplyEffect,
  onApplyTransition,
  onAddAuthoredItem,
  onUpdateTextProps,
  onUpdateCaptions,
  onOpenTranscriptWorkspace,
  onSeekFrame,
  selectedCueId,
  selectedCueSeq = 0,
  onSelectCue,
  isPlaying = false,
  selectedAssetId,
  onSelectAsset,
  onPreviewAsset,
  watchRules,
  onUpdateWatchRules,
  onReplaceClipInPlace,
}: LibraryPanelProps) {
  const { locale, tt } = useT();
  const [internalTab, setInternalTab] = useState<LibraryTab>('media');
  const tab = controlledTab ?? internalTab;
  const setTab = useCallback(
    (next: LibraryTab) => {
      if (controlledTab === undefined) {
        setInternalTab(next);
      }
      onTabChange?.(next);
    },
    [controlledTab, onTabChange],
  );
  const localPlayheadRef = useRef(playheadFrame);
  localPlayheadRef.current = playheadFrame;
  const getPlayheadFrame = useCallback(
    () => playheadFrameRef?.current ?? localPlayheadRef.current,
    [playheadFrameRef],
  );
  const [captionViewMode, setCaptionViewMode] = useState<'list' | 'style'>('list');
  const [activeCaptionTrackId, setActiveCaptionTrackId] = useState<TrackId>('C1');
  const [search, setSearch] = useState('');
  const [srtText, setSrtText] = useState('');
  const [audioCat, setAudioCat] = useState<AudioCategory>('all');
  const [bundledAudio, setBundledAudio] = useState<readonly BundledAudioEntry[]>(FALLBACK_BUNDLED_AUDIO);
  const [playingAudioId, setPlayingAudioId] = useState<string | null>(null);
  const [internalCleanupOpen, setInternalCleanupOpen] = useState(false);
  const [localImporting, setLocalImporting] = useState(false);
  const [assetMenu, setAssetMenu] = useState<{ x: number; y: number; asset: MediaAsset } | null>(null);
  const [sfxMenu, setSfxMenu] = useState<{
    x: number;
    y: number;
    entry: BundledAudioEntry;
    title: string;
  } | null>(null);
  const [userTextStyles, setUserTextStyles] = useState<SavedTextStyleItem[]>(() =>
    loadUserSavedTextStyles(),
  );
  const [textStyleMenu, setTextStyleMenu] = useState<{
    x: number;
    y: number;
    item: SavedTextStyleItem;
  } | null>(null);
  const [renamingStyleId, setRenamingStyleId] = useState<string | null>(null);
  const [renamingStyleName, setRenamingStyleName] = useState('');
  const renamingStyleComposingRef = useRef(false);
  const [confirmRemoveAsset, setConfirmRemoveAsset] = useState<MediaAsset | null>(null);
  const [watchDrawerOpen, setWatchDrawerOpen] = useState(false);
  const [localWatchRules, setLocalWatchRules] = useState<DirectoryWatchRule[]>([]);
  const [watchBusy, setWatchBusy] = useState(false);
  const isImporting = importing || localImporting;

  // Quick solid/gradient backdrop creator state
  const [solidMode, setSolidMode] = useState<'solid' | 'gradient'>('solid');
  const [solidColor, setSolidColor] = useState('#181a1f');
  const [gradColorA, setGradColorA] = useState('#1e293b');
  const [gradColorB, setGradColorB] = useState('#0f172a');
  const [gradAngle, setGradAngle] = useState(135);

  const auditionAudioRef = useRef<HTMLAudioElement | null>(null);
  const osDragDepthRef = useRef(0);
  const [osFileDragOver, setOsFileDragOver] = useState(false);

  const isExternalFileDrag = (dt: DataTransfer | null): boolean => {
    if (!dt) return false;
    const types = Array.from(dt.types);
    if (!types.includes('Files')) return false;
    if (types.includes('application/x-zrjd-asset') || types.includes('application/x-zrjd-effect')) {
      return false;
    }
    return true;
  };

  useEffect(() => {
    const syncStyles = () => setUserTextStyles(loadUserSavedTextStyles());
    window.addEventListener(SAVED_TEXT_STYLES_EVENT, syncStyles);
    window.addEventListener('storage', syncStyles);
    return () => {
      window.removeEventListener(SAVED_TEXT_STYLES_EVENT, syncStyles);
      window.removeEventListener('storage', syncStyles);
    };
  }, []);

  useEffect(() => {
    if (!textStyleMenu) return;
    const close = () => setTextStyleMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
    };
  }, [textStyleMenu]);

  useEffect(() => {
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.listBundledAudio !== 'function') return;
    let alive = true;
    void api
      .listBundledAudio()
      .then((list: Array<{ id?: string; name?: string; path?: string; url?: string; category?: string }>) => {
        if (!alive || !Array.isArray(list) || list.length === 0) return;
        const fallbackByName = new Map(FALLBACK_BUNDLED_AUDIO.map((b) => [b.name, b]));
        const mapped: BundledAudioEntry[] = list.map((item) => {
          const baseName = String(item.name ?? item.id ?? 'audio');
          const fb = fallbackByName.get(baseName);
          const cat: Exclude<AudioCategory, 'all'> =
            fb?.category ?? (item.category === 'bgm' || baseName.startsWith('track-') ? 'bgm' : 'ui');
          return {
            id: item.id || `library:sound:${baseName}`,
            name: baseName,
            labelZh: fb?.labelZh ?? baseName,
            labelEn: fb?.labelEn ?? baseName,
            category: cat,
            assetUrl:
              item.url ||
              (cat === 'bgm'
                ? `/assets/audio/${baseName}.mp3`
                : `/assets/sound-effects/${baseName}.mp3`),
            filePath: item.path,
          };
        });
        setBundledAudio(mapped);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      auditionAudioRef.current?.pause();
      auditionAudioRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (tab !== 'sfx' || isPlaying) {
      auditionAudioRef.current?.pause();
      if (playingAudioId !== null) setPlayingAudioId(null);
    }
  }, [tab, isPlaying, playingAudioId]);

  useEffect(() => {
    setSearch('');
  }, [tab]);

  useEffect(() => {
    if (!assetMenu && !sfxMenu) return;
    const close = () => {
      setAssetMenu(null);
      setSfxMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [assetMenu, sfxMenu]);

  useEffect(() => {
    if (watchRules) {
      setLocalWatchRules(watchRules);
      return;
    }
    const listFn = window.zrjdApi?.listWatchDirs;
    if (typeof listFn !== 'function') return;
    let alive = true;
    void listFn(projectId)
      .then((rules) => {
        if (alive && Array.isArray(rules)) setLocalWatchRules(rules);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [watchRules, projectId]);

  useEffect(() => {
    const subFn = window.zrjdApi?.onWatchImportEvent;
    if (typeof subFn !== 'function') return;
    return subFn((ev: WatchImportEvent) => {
      if (projectId && ev.projectId !== projectId) return;
      if (ev.status === 'imported') {
        void onRefreshProject?.();
        onToast?.(
          tt('监听目录自动入库：{name}', 'Auto-imported from watched folder: {name}', {
            name: ev.filePath.split(/[/\\]/).pop() ?? ev.filePath,
          }),
        );
      } else if (ev.status === 'error' && ev.message) {
        onToast?.(ev.message);
      }
    });
  }, [projectId, onRefreshProject, onToast, tt]);

  const handleCardClick = useCallback(
    (asset: MediaAsset) => {
      onSelectAsset?.(asset);
      onPreviewAsset?.(asset);
    },
    [onSelectAsset, onPreviewAsset],
  );

  const handleCardContextMenu = useCallback(
    (e: React.MouseEvent, asset: MediaAsset) => {
      e.preventDefault();
      onSelectAsset?.(asset);
      setAssetMenu({ x: e.clientX, y: e.clientY, asset });
    },
    [onSelectAsset],
  );

  const videoTrackIds = useMemo(
    () => timeline.trackOrder.filter((id) => trackKindOfTimeline(timeline, id) === 'video'),
    [timeline],
  );
  const audioTrackIds = useMemo(
    () => timeline.trackOrder.filter((id) => trackKindOfTimeline(timeline, id) === 'audio'),
    [timeline],
  );

  const resolvePreferredTrack = useCallback(
    (kind: 'video' | 'audio'): TrackId => {
      const configured = timeline.interaction?.defaultImportTracks?.[kind];
      if (
        configured &&
        timeline.tracks[configured] &&
        trackKindOfTimeline(timeline, configured) === kind &&
        !timeline.tracks[configured]?.locked
      ) {
        return configured;
      }
      const selectedTid = timeline.interaction?.selectedTrackId;
      if (
        selectedTid &&
        timeline.tracks[selectedTid] &&
        trackKindOfTimeline(timeline, selectedTid) === kind &&
        !timeline.tracks[selectedTid]?.locked
      ) {
        return selectedTid;
      }
      if (kind === 'video') {
        const mainId = timeline.interaction?.mainTrackId;
        if (
          mainId &&
          timeline.tracks[mainId] &&
          trackKindOfTimeline(timeline, mainId) === 'video' &&
          !timeline.tracks[mainId]?.locked
        ) {
          return mainId;
        }
        if (timeline.tracks['V1'] && !timeline.tracks['V1']?.locked) {
          return 'V1';
        }
      }
      const list = kind === 'video' ? videoTrackIds : audioTrackIds;
      const firstUnlocked = list.find((id) => !timeline.tracks[id]?.locked);
      if (firstUnlocked) return firstUnlocked;
      return list[0] ?? (kind === 'audio' ? 'A1' : 'V1');
    },
    [audioTrackIds, timeline, videoTrackIds],
  );

  const targetVideoTrack = useMemo(
    () => resolvePreferredTrack('video'),
    [resolvePreferredTrack],
  );
  const targetAudioTrack = useMemo(
    () => resolvePreferredTrack('audio'),
    [resolvePreferredTrack],
  );

  const shortTrackName = useCallback(
    (tid: TrackId): string => timeline.tracks[tid]?.name?.trim() || tid,
    [timeline.tracks],
  );

  const formatTrackLabel = useCallback(
    (tid: TrackId): string => {
      const cfg = timeline.tracks[tid];
      const base = cfg?.name?.trim() || tid;
      const isMain = tid === timeline.interaction?.mainTrackId;
      return `${base}${isMain ? ' ★' : ''}${cfg?.locked ? ` (${tt('锁定', 'Locked')})` : ''}`;
    },
    [timeline.interaction?.mainTrackId, timeline.tracks, tt],
  );

  const CREATE_VIDEO_TRACK_VAL = '__create_video__';
  const CREATE_AUDIO_TRACK_VAL = '__create_audio__';

  const videoTrackOptions = useMemo<PillSelectOption[]>(() => {
    const opts: PillSelectOption[] = videoTrackIds.map((tid) => ({
      value: tid,
      label: formatTrackLabel(tid),
      disabled: Boolean(timeline.tracks[tid]?.locked),
    }));
    if (onCreateAndSelectTrack) {
      opts.push({
        value: CREATE_VIDEO_TRACK_VAL,
        label: tt('+ 新建视频轨', '+ New Video Track'),
      });
    }
    return opts;
  }, [formatTrackLabel, onCreateAndSelectTrack, timeline.tracks, tt, videoTrackIds]);

  const audioTrackOptions = useMemo<PillSelectOption[]>(() => {
    const opts: PillSelectOption[] = audioTrackIds.map((tid) => ({
      value: tid,
      label: formatTrackLabel(tid),
      disabled: Boolean(timeline.tracks[tid]?.locked),
    }));
    if (onCreateAndSelectTrack) {
      opts.push({
        value: CREATE_AUDIO_TRACK_VAL,
        label: tt('+ 新建音频轨', '+ New Audio Track'),
      });
    }
    return opts;
  }, [audioTrackIds, formatTrackLabel, onCreateAndSelectTrack, timeline.tracks, tt]);

  const handleTargetTrackSelect = useCallback(
    (kind: 'video' | 'audio', val: string) => {
      if (val === CREATE_VIDEO_TRACK_VAL || val === CREATE_AUDIO_TRACK_VAL) {
        void onCreateAndSelectTrack?.(kind);
        return;
      }
      if (timeline.tracks[val]) {
        void onSetDefaultImportTrack?.(val, kind);
      }
    },
    [onCreateAndSelectTrack, onSetDefaultImportTrack, timeline.tracks],
  );

  const handleCardAddToTimeline = useCallback(
    (asset: MediaAsset) => {
      const targetTrack = asset.kind === 'audio' ? targetAudioTrack : targetVideoTrack;
      void onAddAssetToTimeline(asset, targetTrack);
    },
    [onAddAssetToTimeline, targetAudioTrack, targetVideoTrack],
  );

  const isCompatibleReplaceTarget = useCallback(
    (asset: MediaAsset): boolean => {
      if (!selectedItem) return false;
      if (!['video', 'image', 'gif', 'svg', 'audio'].includes(selectedItem.kind)) return false;
      return (selectedItem.kind === 'audio') === (asset.kind === 'audio');
    },
    [selectedItem],
  );

  const handleReplaceInPlaceAction = useCallback(async (asset: MediaAsset) => {
    if (!selectedItem) {
      onToast?.(
        tt(
          '请先在时间线选中一个要替换的片段',
          'Select a timeline clip first to replace it in-place',
        ),
      );
      return;
    }
    if (!isCompatibleReplaceTarget(asset)) {
      onToast?.(
        (selectedItem.kind === 'audio') !== (asset.kind === 'audio')
          ? tt(
              '不支持跨类型原地替换：视频/图片片段只能替换为视觉素材，音频片段只能替换为音频素材',
              'Cannot replace across audio and visual clip types',
            )
          : tt('当前选中片段类型不支持原地替换', 'Selected clip type does not support in-place replace'),
      );
      return;
    }
    if (onReplaceClipInPlace) {
      await onReplaceClipInPlace(asset, selectedItem.id);
      return;
    }
    try {
      await window.zrjdApi.executeTool('edit_item', {
        ...(projectId ? { projectId } : {}),
        updates: [
          {
            itemId: selectedItem.id,
            operation: 'replace_clip_slot',
            assetId: asset.id,
          },
        ],
        autoCommit: true,
      });
      await onRefreshProject?.();
      onToast?.(
        tt(
          '已原地替换选中片段（保留时间位置、转场与特效）',
          'Replaced selected clip in-place (kept position, transitions & effects)',
        ),
      );
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err));
    }
  }, [selectedItem, isCompatibleReplaceTarget, onToast, tt, onReplaceClipInPlace, projectId, onRefreshProject]);

  const handleCardReplaceInPlace = useCallback(
    (asset: MediaAsset) => {
      void handleReplaceInPlaceAction(asset);
    },
    [handleReplaceInPlaceAction],
  );

  const q = search.trim().toLowerCase();

  const mediaKindLabel = (kind: MediaAsset['kind']): string => {
    switch (kind) {
      case 'video':
        return tt('视频', 'Video');
      case 'audio':
        return tt('音频', 'Audio');
      case 'image':
        return tt('图片', 'Image');
      case 'svg':
        return tt('矢量图', 'Vector');
      default:
        return kind;
    }
  };

  const paperPresetDesc = (presetId: string): string => {
    switch (presetId) {
      case 'crimson-archive':
        return tt('深红复古纸纹配金色细线', 'Crimson archive paper with gold line');
      case 'warm-xuan':
        return tt('温润米黄宣纸质感背景', 'Warm Xuan paper backdrop');
      case 'charcoal-dossier':
        return tt('沉稳暗灰档案卷宗纸面', 'Muted dark charcoal dossier paper');
      case 'ink-blueprint':
        return tt('靛青蓝图档案工程底板', 'Indigo blueprint archive sheet');
      default:
        return tt('纸质质感档案背景', 'Textured paper backdrop');
    }
  };

  const vectorShapeDesc = (shapeId: string): string => {
    switch (shapeId) {
      case 'line':
        return tt('可调粗细与长度的标注直线', 'Adjustable annotation line');
      case 'rect':
        return tt('用于框选重点区域的线框', 'Outline rectangle to highlight areas');
      case 'arrow':
        return tt('单向手绘或直线指示箭头', 'Directional pointer arrow');
      case 'path':
        return tt('自由绘制的多段折线或曲线路径', 'Custom multi-point path');
      case 'converge-arrows':
        return tt('多条线索向中心汇聚的箭头', 'Multiple arrows converging to a point');
      case 'diverge-arrows':
        return tt('从一点向多个方向发散的箭头', 'Arrows branching outward from one point');
      case 'bracket-arrow':
        return tt('用于归纳或合并多行的括号指示', 'Bracket pointer for grouping items');
      default:
        return tt('可自定义样式的矢量图形', 'Customizable vector shape');
    }
  };

  const assets = useMemo(() => {
    const all = Object.values(mediaPool);
    if (tab !== 'media' || !q) return all;
    return all.filter((a) => {
      const kindText = mediaKindLabel(a.kind).toLowerCase();
      return (
        a.name.toLowerCase().includes(q) ||
        a.kind.toLowerCase().includes(q) ||
        kindText.includes(q)
      );
    });
  }, [mediaPool, q, tab, locale]);

  const filteredAudio = useMemo(() => {
    return bundledAudio.filter((entry) => {
      if (audioCat !== 'all' && entry.category !== audioCat) return false;
      if (!q) return true;
      return (
        entry.name.toLowerCase().includes(q) ||
        entry.labelZh.toLowerCase().includes(q) ||
        entry.labelEn.toLowerCase().includes(q)
      );
    });
  }, [bundledAudio, audioCat, q]);


  const tabs: Array<{ id: LibraryTab; label: string; title: string }> = useMemo(
    () => [
      { id: 'media', label: tt('素材', 'Media'), title: tt('我的素材', 'My Media') },
      { id: 'fx', label: tt('特效', 'FX'), title: tt('特效与调色', 'Effects & Color') },
      { id: 'transitions', label: tt('转场', 'Trans'), title: tt('画面转场', 'Transitions') },
      { id: 'authoring', label: tt('文字', 'Text'), title: tt('文字与图形', 'Text & Shapes') },
      { id: 'captions', label: tt('字幕', 'Subs'), title: tt('字幕与语音转写', 'Captions & ASR') },
      { id: 'sfx', label: tt('音效', 'Audio'), title: tt('音效与配乐', 'Audio & SFX') },
      { id: 'explainers', label: tt('图卡', 'Cards'), title: tt('科普图卡与模板', 'Explainer Cards') },
    ],
    [tt],
  );
  const tabOrder = useMemo(() => tabs.map((t) => t.id), [tabs]);

  const handleImportFolderClick = async () => {
    if (isImporting) return;
    if (onImportFolder) {
      await onImportFolder();
      return;
    }
    const api = window.zrjdApi as unknown as Record<string, any>;
    setLocalImporting(true);
    try {
      if (projectId && typeof api?.importFolderDialog === 'function') {
        const res = (await api.importFolderDialog(projectId)) as { canceled?: boolean; importedCount?: number };
        if (res && !res.canceled) {
          await onRefreshProject?.();
          onToast?.(tt('已从文件夹导入素材', 'Imported media from folder'));
        }
      } else {
        await onImportMedia();
      }
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalImporting(false);
    }
  };

  const handleOpenCleanupClick = () => {
    if (onOpenCleanup) {
      onOpenCleanup();
    } else {
      setInternalCleanupOpen(true);
    }
  };

  const handleAddSolidBackdrop = () => {
    if (solidMode === 'gradient') {
      void onAddAuthoredItem({
        type: 'solid',
        track: targetVideoTrack,
        startFrame: getPlayheadFrame(),
        durationInFrames: timeline.fps * 5,
        paperPreset: 'none',
        color: gradColorA,
        gradientColors: [gradColorA, gradColorB],
        gradientAngle: gradAngle,
        name: tt('渐变底图', 'Gradient Backdrop'),
      });
    } else {
      void onAddAuthoredItem({
        type: 'solid',
        track: targetVideoTrack,
        startFrame: getPlayheadFrame(),
        durationInFrames: timeline.fps * 5,
        paperPreset: 'none',
        color: solidColor,
        name: tt('纯色底图', 'Solid Backdrop'),
      });
    }
  };

  const handleToggleAudition = (entry: BundledAudioEntry) => {
    if (playingAudioId === entry.id) {
      auditionAudioRef.current?.pause();
      setPlayingAudioId(null);
      return;
    }
    if (!auditionAudioRef.current) {
      auditionAudioRef.current = new Audio();
      auditionAudioRef.current.onended = () => setPlayingAudioId(null);
      auditionAudioRef.current.onerror = () => {
        setPlayingAudioId(null);
        onToast?.(tt('试听加载失败，可直接点击 + 加入轨道', 'Preview failed; click + to add directly'));
      };
    }
    const base = decodeBaseUrl ? decodeBaseUrl.replace(/\/$/, '') : '';
    const src =
      entry.filePath && base
        ? `${base}/api/local-file?src=${encodeURIComponent(entry.filePath)}${decodeToken ? `&token=${encodeURIComponent(decodeToken)}` : ''}`
        : `${base}${entry.assetUrl}`;
    auditionAudioRef.current.src = src;
    auditionAudioRef.current.currentTime = 0;
    setPlayingAudioId(entry.id);
    void auditionAudioRef.current.play().catch(() => {
      setPlayingAudioId(null);
    });
  };

  const handleForceProxyAction = async (asset: MediaAsset) => {
    if (onForceProxy) {
      await onForceProxy(asset);
      return;
    }
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.requestProxyForAsset === 'function') {
      await api.requestProxyForAsset(asset.id, asset.src, { force: true });
      onToast?.(tt('已加入流畅代理后台生成队列：{name}', 'Queued smooth proxy for {name}', { name: asset.name }));
    } else {
      onToast?.(tt('已记录流畅代理生成请求：{name}', 'Proxy generation requested for {name}', { name: asset.name }));
    }
  };

  const handleRemoveAssetAction = async (asset: MediaAsset) => {
    if (onRemoveAsset) {
      await onRemoveAsset(asset);
      return;
    }
    if (!projectId) return;
    await window.zrjdApi.executeTool('manage_media_pool', {
      projectId,
      action: 'delete_assets',
      assetIds: asset.id,
      confirm: true,
      autoCommit: true,
    });
    await onRefreshProject?.();
  };

  const activeWatchRules = watchRules ?? localWatchRules;
  const { usedAssetIds, usedAssetSrcs } = useMemo(() => {
    const ids = new Set<string>();
    const srcs = new Set<string>();
    for (const it of Object.values(timeline.items)) {
      if (it.sourceAssetId) ids.add(it.sourceAssetId);
      if (it.src) srcs.add(it.src);
    }
    return { usedAssetIds: ids, usedAssetSrcs: srcs };
  }, [timeline.items]);

  const projectWatchRules = useMemo(
    () => (projectId ? activeWatchRules.filter((r) => r.projectId === projectId) : activeWatchRules),
    [activeWatchRules, projectId],
  );
  const enabledWatchCount = projectWatchRules.filter((r) => r.enabled).length;

  const commitWatchRules = async (nextAllRules: DirectoryWatchRule[]) => {
    setWatchBusy(true);
    try {
      if (onUpdateWatchRules) {
        await onUpdateWatchRules(nextAllRules);
        setLocalWatchRules(nextAllRules);
      } else if (typeof window.zrjdApi?.setWatchDirs === 'function') {
        const saved = await window.zrjdApi.setWatchDirs(nextAllRules);
        setLocalWatchRules(saved);
      } else {
        setLocalWatchRules(nextAllRules);
      }
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err));
    } finally {
      setWatchBusy(false);
    }
  };

  const handleAddWatchFolder = async () => {
    if (!projectId || watchBusy) return;
    let dirPath: string | undefined;
    if (typeof window.zrjdApi?.selectWatchDirDialog === 'function') {
      const picked = await window.zrjdApi.selectWatchDirDialog();
      if (picked?.canceled || !picked?.dirPath) return;
      dirPath = picked.dirPath;
    } else {
      const entered = window.prompt(tt('请输入要监听的本地文件夹路径：', 'Enter folder path to watch:'));
      if (!entered || !entered.trim()) return;
      dirPath = entered.trim();
    }
    if (!dirPath) return;
    const duplicate = activeWatchRules.some(
      (r) => r.projectId === projectId && r.dirPath.toLowerCase() === dirPath!.toLowerCase(),
    );
    if (duplicate) {
      onToast?.(tt('该目录已在当前工程监听列表中', 'This folder is already watched for this project'));
      return;
    }
    const nextRule: DirectoryWatchRule = {
      id: `watch-${Date.now().toString(36)}`,
      dirPath,
      projectId,
      enabled: true,
      recursive: true,
    };
    await commitWatchRules([...activeWatchRules, nextRule]);
    onToast?.(tt('已开启目录自动入库监听', 'Watch folder added'));
  };

  const captionTracks = useMemo(
    () => timeline.trackOrder.filter((id) => trackKindOfTimeline(timeline, id) === 'caption'),
    [timeline],
  );
  const effectiveCaptionTrackId = useMemo(() => {
    if (captionTracks.includes(activeCaptionTrackId)) return activeCaptionTrackId;
    return captionTracks[0] ?? 'C1';
  }, [activeCaptionTrackId, captionTracks]);
  const captionCueCount = useMemo(
    () => extractEditableCuesForTrack(timeline, effectiveCaptionTrackId).length,
    [timeline, effectiveCaptionTrackId],
  );

  const caps =
    timeline.tracks[effectiveCaptionTrackId]?.captions ??
    (effectiveCaptionTrackId === captionTracks[0] ? timeline.captions : null);

  return (
    <aside className="zrjd-panel zrjd-library">
      <SegmentedTabsContainer
        activeKey={tab}
        className="zrjd-library-rail"
        role="tablist"
        aria-label={tt('素材与工具分类', 'Library Categories')}
      >
        {tabs.map((t) => {
          const selected = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={selected}
              className={`zrjd-rail-btn ${selected ? 'active' : ''}`}
              onClick={() => setTab(t.id)}
              title={t.title}
            >
              <span>{t.label}</span>
            </button>
          );
        })}
      </SegmentedTabsContainer>

      <div
        className="zrjd-library-content"
        onDragEnter={(e) => {
          if (disabled || !isExternalFileDrag(e.dataTransfer)) return;
          e.preventDefault();
          osDragDepthRef.current += 1;
          if (!osFileDragOver) setOsFileDragOver(true);
        }}
        onDragOver={(e) => {
          if (disabled || !isExternalFileDrag(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (!osFileDragOver) setOsFileDragOver(true);
        }}
        onDragLeave={(e) => {
          if (!isExternalFileDrag(e.dataTransfer)) return;
          osDragDepthRef.current = Math.max(0, osDragDepthRef.current - 1);
          if (osDragDepthRef.current === 0) setOsFileDragOver(false);
        }}
        onDrop={(e) => {
          if (!isExternalFileDrag(e.dataTransfer)) return;
          e.preventDefault();
          e.stopPropagation();
          osDragDepthRef.current = 0;
          setOsFileDragOver(false);
          if (disabled) return;
          const droppedPaths = Array.from(e.dataTransfer.files)
            .map((file) => {
              const resolved = window.zrjdApi?.getPathForFile?.(file);
              if (resolved) return resolved;
              return (file as File & { path?: string }).path ?? '';
            })
            .filter(Boolean);
          if (droppedPaths.length === 0) {
            onToast?.(tt('无法读取拖入文件的本地路径', 'Could not read local path of dropped files'));
            return;
          }
          if (tab !== 'media') setTab('media');
          if (onImportDroppedPaths) {
            void onImportDroppedPaths(droppedPaths);
          } else if (projectId && window.zrjdApi?.importAssetPaths) {
            void window.zrjdApi.importAssetPaths(projectId, droppedPaths).then(() => onRefreshProject?.());
          }
        }}
      >
        {osFileDragOver && (
          <div className="zrjd-library-drop-overlay" aria-hidden="true">
            <FolderPlus size={24} color="var(--accent)" />
            <span>{tt('松开鼠标导入到素材库', 'Drop files to import into Media Library')}</span>
          </div>
        )}
        <div className="zrjd-library-header" style={{ flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', gap: 6, width: '100%' }}>
            <input
              type="text"
              className="zrjd-input zrjd-input-sm"
              placeholder={
                tab === 'captions' && captionViewMode === 'list'
                  ? tt('搜索字幕内容...', 'Search subtitles...')
                  : tt('搜索素材、音效、特效、模板...', 'Search media, audio, effects...')
              }
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {tab === 'media' && (
              <button
                className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                onClick={() => void onImportMedia()}
                disabled={disabled || isImporting}
                aria-busy={isImporting}
                title={tt('导入本地音视频或图片文件', 'Import media files')}
              >
                <FolderPlus size={14} />
                {isImporting ? tt('导入中...', 'Importing...') : tt('导入', 'Import')}
              </button>
            )}
          </div>
          {tab === 'media' && (
            <div style={{ display: 'flex', gap: 6, width: '100%' }}>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                style={{ flex: 1, fontSize: 11, height: 28 }}
                disabled={disabled || isImporting}
                aria-busy={isImporting}
                onClick={() => void handleImportFolderClick()}
                title={tt('批量扫描并导入整个文件夹中的媒体素材', 'Import an entire folder of media')}
              >
                <FolderInput size={12} />
                {isImporting ? tt('导入中...', 'Importing...') : tt('导入文件夹', 'Import Folder')}
              </button>
              <button
                type="button"
                className={`zrjd-btn zrjd-btn-sm ${watchDrawerOpen ? 'zrjd-btn-primary' : ''}`}
                style={{ flex: 1, fontSize: 11, height: 28 }}
                disabled={disabled}
                onClick={() => setWatchDrawerOpen((v) => !v)}
                title={tt('管理自动扫描入库的监听文件夹', 'Manage auto-import watch folders')}
              >
                <FolderOpen size={12} />
                {enabledWatchCount > 0
                  ? tt('目录监听 ({n})', 'Watch ({n})', { n: enabledWatchCount })
                  : tt('目录监听', 'Watch Folders')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                style={{ fontSize: 11, height: 28, padding: '0 8px' }}
                disabled={disabled}
                onClick={handleOpenCleanupClick}
                title={tt('扫描并清理工程中未使用的素材', 'Scan and clean unused media')}
              >
                <Trash2 size={12} />
                {tt('清理', 'Clean')}
              </button>
            </div>
          )}
        </div>

        <div className="zrjd-library-scroll">
          <SlideTabPanel tabKey={tab} tabOrder={tabOrder}>
          {tab === 'media' && (
            <div className="zrjd-lib-section">
              <div className="zrjd-lib-target-bar is-dual" data-lib-target-bar="media">
                <div
                  className="zrjd-lib-target-slot"
                  title={tt('点击 + 添加视频/图片/底图时的目标轨道', 'Target track when clicking + on visual media')}
                >
                  <Film size={12} className="zrjd-lib-target-icon is-video" />
                  <PillSelect
                    size="sm"
                    className="zrjd-lib-target-select"
                    data-lib-target-select="video"
                    aria-label={tt('目标视频轨', 'Target Video Track')}
                    disabled={disabled || videoTrackOptions.length === 0}
                    value={targetVideoTrack}
                    options={videoTrackOptions}
                    onChange={(val) => handleTargetTrackSelect('video', val)}
                  />
                </div>
                <div
                  className="zrjd-lib-target-slot"
                  title={tt('点击 + 添加音频时的目标轨道', 'Target track when clicking + on audio media')}
                >
                  <Music size={12} className="zrjd-lib-target-icon is-audio" />
                  <PillSelect
                    size="sm"
                    className="zrjd-lib-target-select"
                    data-lib-target-select="audio"
                    aria-label={tt('目标音频轨', 'Target Audio Track')}
                    disabled={disabled || audioTrackOptions.length === 0}
                    value={targetAudioTrack}
                    options={audioTrackOptions}
                    onChange={(val) => handleTargetTrackSelect('audio', val)}
                  />
                </div>
              </div>
              {watchDrawerOpen && (
                <div className="zrjd-lib-drawer">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 600 }}>
                      {tt('自动入库监听目录', 'Watched Auto-Import Folders')}
                    </span>
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                      style={{ height: 24, fontSize: 11 }}
                      disabled={disabled || watchBusy || !projectId}
                      onClick={() => void handleAddWatchFolder()}
                    >
                      <Plus size={12} />
                      {tt('添加目录', 'Add Folder')}
                    </button>
                  </div>
                  {projectWatchRules.length === 0 ? (
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.4 }}>
                      {tt(
                        '添加目录后，放入其中的音视频与图片将自动去重并导入当前工程。',
                        'New media placed in watched folders is automatically deduplicated and imported.',
                      )}
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {projectWatchRules.map((rule) => (
                        <div
                          key={rule.id}
                          className="zrjd-lib-rule-row"
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <span
                              style={{
                                fontFamily: 'var(--font-mono)',
                                fontSize: 10.5,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                flex: 1,
                              }}
                              title={rule.dirPath}
                            >
                              {rule.dirPath}
                            </span>
                            <button
                              type="button"
                              className="zrjd-icon-btn"
                              disabled={watchBusy}
                              onClick={() =>
                                void commitWatchRules(activeWatchRules.filter((r) => r.id !== rule.id))
                              }
                              title={tt('移除监听', 'Remove rule')}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--text-secondary)' }}>
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                              <input
                                type="checkbox"
                                checked={rule.enabled}
                                disabled={watchBusy}
                                onChange={(e) =>
                                  void commitWatchRules(
                                    activeWatchRules.map((r) =>
                                      r.id === rule.id ? { ...r, enabled: e.target.checked } : r,
                                    ),
                                  )
                                }
                              />
                              <span>{tt('启用', 'Enabled')}</span>
                            </label>
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                              <input
                                type="checkbox"
                                checked={rule.recursive !== false}
                                disabled={watchBusy}
                                onChange={(e) =>
                                  void commitWatchRules(
                                    activeWatchRules.map((r) =>
                                      r.id === rule.id ? { ...r, recursive: e.target.checked } : r,
                                    ),
                                  )
                                }
                              />
                              <span>{tt('含子目录', 'Recursive')}</span>
                            </label>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {assets.length === 0 ? (
                <div className="zrjd-empty-hint">
                  {q ? tt('未找到匹配的素材', 'No matching media found') : tt('暂无素材', 'No media')}
                </div>
              ) : (
                <div className="zrjd-media-grid">
                  {assets.map((asset) => {
                    const isSelectedAsset = selectedAssetId === asset.id;
                    return (
                      <MediaThumbCard
                        key={asset.id}
                        asset={asset}
                        fps={timeline.fps}
                        isSelected={isSelectedAsset}
                        isUsed={usedAssetIds.has(asset.id) || usedAssetSrcs.has(asset.src)}
                        canReplaceSelected={isCompatibleReplaceTarget(asset)}
                        disabled={disabled}
                        targetTrackName={shortTrackName(
                          asset.kind === 'audio' ? targetAudioTrack : targetVideoTrack,
                        )}
                        decodeBaseUrl={decodeBaseUrl}
                        decodeToken={decodeToken}
                        onClick={handleCardClick}
                        onContextMenu={handleCardContextMenu}
                        onAddToTimeline={handleCardAddToTimeline}
                        onReplaceInPlace={handleCardReplaceInPlace}
                      />
                    );
                  })}
                </div>
              )}

              {/* Quick Solid / Gradient Backdrop Creator */}
              <div className="zrjd-lib-card" style={{ marginTop: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <Palette size={13} color="var(--accent)" />
                    {tt('添加纯色 / 渐变底图', 'Quick Solid / Gradient')}
                  </span>
                  <SegmentedTabsContainer activeKey={solidMode} className="zrjd-chip-group zrjd-seg-chip-group">
                    <button
                      type="button"
                      className={`zrjd-chip ${solidMode === 'solid' ? 'active' : ''}`}
                      style={{ padding: '2px 7px', fontSize: 10.5 }}
                      onClick={() => setSolidMode('solid')}
                    >
                      {tt('纯色', 'Solid')}
                    </button>
                    <button
                      type="button"
                      className={`zrjd-chip ${solidMode === 'gradient' ? 'active' : ''}`}
                      style={{ padding: '2px 7px', fontSize: 10.5 }}
                      onClick={() => setSolidMode('gradient')}
                    >
                      {tt('渐变', 'Gradient')}
                    </button>
                  </SegmentedTabsContainer>
                </div>

                {solidMode === 'solid' ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="color"
                      value={solidColor}
                      aria-label={tt('底图颜色', 'Backdrop color')}
                      onChange={(e) => setSolidColor(e.target.value)}
                      style={{ width: 32, height: 24, border: 'none', background: 'transparent', cursor: 'pointer' }}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-secondary)', flex: 1 }}>
                      {solidColor}
                    </span>
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                      style={{ height: 26, fontSize: 11 }}
                      disabled={disabled}
                      onClick={handleAddSolidBackdrop}
                    >
                      <Plus size={12} />
                      {tt('添加底图', 'Add')}
                    </button>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <input
                        type="color"
                        value={gradColorA}
                        aria-label={tt('渐变起点色', 'Gradient start color')}
                        onChange={(e) => setGradColorA(e.target.value)}
                        style={{ width: 28, height: 24, border: 'none', background: 'transparent', cursor: 'pointer' }}
                      />
                      <input
                        type="color"
                        value={gradColorB}
                        aria-label={tt('渐变终点色', 'Gradient end color')}
                        onChange={(e) => setGradColorB(e.target.value)}
                        style={{ width: 28, height: 24, border: 'none', background: 'transparent', cursor: 'pointer' }}
                      />
                      <PillSelect
                        size="sm"
                        style={{ width: 66, height: 26, padding: '0 6px', fontSize: 11 }}
                        value={String(gradAngle)}
                        aria-label={tt('渐变角度', 'Gradient angle')}
                        onChange={(val) => setGradAngle(Number(val))}
                        options={[
                          { value: '0', label: '0°' },
                          { value: '45', label: '45°' },
                          { value: '90', label: '90°' },
                          { value: '135', label: '135°' },
                          { value: '180', label: '180°' },
                        ]}
                      />
                      <div
                        style={{
                          flex: 1,
                          height: 18,
                          borderRadius: 4,
                          border: '1px solid var(--border-subtle)',
                          background: `linear-gradient(${gradAngle}deg, ${gradColorA}, ${gradColorB})`,
                        }}
                      />
                      <button
                        type="button"
                        className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                        style={{ height: 26, fontSize: 11 }}
                        disabled={disabled}
                        onClick={handleAddSolidBackdrop}
                      >
                        <Plus size={12} />
                        {tt('添加', 'Add')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'sfx' && (
            <div className="zrjd-lib-section">
              <div className="zrjd-lib-target-bar" data-lib-target-bar="sfx">
                <span className="zrjd-lib-target-label">
                  <Music size={12} className="zrjd-lib-target-icon is-audio" />
                  {tt('音频轨', 'Audio Track')}
                </span>
                <PillSelect
                  size="sm"
                  className="zrjd-lib-target-select"
                  data-lib-target-select="sfx-audio"
                  aria-label={tt('目标音频轨', 'Target Audio Track')}
                  disabled={disabled || audioTrackOptions.length === 0}
                  value={targetAudioTrack}
                  options={audioTrackOptions}
                  onChange={(val) => handleTargetTrackSelect('audio', val)}
                />
              </div>

              <SegmentedTabsContainer activeKey={audioCat} className="zrjd-chip-group zrjd-seg-chip-group">
                {(
                  [
                    { id: 'all', label: tt('全部', 'All') },
                    { id: 'bgm', label: tt('配乐 BGM', 'BGM') },
                    { id: 'whoosh', label: tt('转场气声', 'Whoosh') },
                    { id: 'ui', label: tt('提示点击', 'UI & Ding') },
                    { id: 'impact', label: tt('冲击强调', 'Impact') },
                    { id: 'ambient', label: tt('机械/环境', 'Mechanical') },
                  ] as Array<{ id: AudioCategory; label: string }>
                ).map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    className={`zrjd-chip ${audioCat === cat.id ? 'active' : ''}`}
                    style={{ fontSize: 10.5, padding: '3px 8px' }}
                    onClick={() => setAudioCat(cat.id)}
                  >
                    {cat.label}
                  </button>
                ))}
              </SegmentedTabsContainer>

              <div className="zrjd-asset-list">
                {filteredAudio.length === 0 ? (
                  <div className="zrjd-empty-hint">{tt('未找到匹配的音效或配乐', 'No matching audio found')}</div>
                ) : (
                  filteredAudio.map((entry) => {
                    const isEntryPlaying = playingAudioId === entry.id;
                    const title = locale === 'en' ? entry.labelEn : entry.labelZh;
                    return (
                      <div
                        key={entry.id}
                        className="zrjd-asset-card"
                        draggable={!disabled}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setSfxMenu({ x: e.clientX, y: e.clientY, entry, title });
                        }}
                        onDragStart={(e) => {
                          if (disabled) {
                            e.preventDefault();
                            return;
                          }
                          const payload = JSON.stringify({
                            assetId: entry.id,
                            kind: 'audio',
                            name: title,
                          });
                          setActiveDraggedAssetKind('audio');
                          e.dataTransfer.effectAllowed = 'copy';
                          e.dataTransfer.setData('application/x-zrjd-asset', payload);
                          e.dataTransfer.setData('application/x-zrjd-kind-audio', '1');
                          e.dataTransfer.setData('text/plain', payload);
                        }}
                        onDragEnd={() => {
                          setActiveDraggedAssetKind(null);
                        }}
                      >
                        <button
                          type="button"
                          className="zrjd-mini-btn"
                          onClick={() => handleToggleAudition(entry)}
                          title={isEntryPlaying ? tt('停止试听', 'Stop preview') : tt('试听音频', 'Audition')}
                          aria-label={isEntryPlaying ? tt('停止试听', 'Stop preview') : tt('试听音频', 'Audition')}
                        >
                          {isEntryPlaying ? <Pause size={13} color="var(--accent)" /> : <Play size={13} />}
                        </button>
                      <div className="zrjd-asset-meta">
                        <div className="zrjd-asset-name" title={entry.name}>
                          {title}
                        </div>
                        <div className="zrjd-asset-sub">
                          {entry.category === 'bgm' ? tt('内置配乐', 'Music') : tt('内置音效', 'SFX')} · {entry.name}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="zrjd-icon-btn zrjd-add-btn"
                        disabled={disabled}
                        onClick={() =>
                          void onAddAuthoredItem({
                            type: 'audio',
                            track: targetAudioTrack,
                            assetId: entry.id,
                            name: title,
                            startFrame: getPlayheadFrame(),
                          })
                        }
                        title={tt('添加到 {track}', 'Add to {track}', {
                          track: shortTrackName(targetAudioTrack),
                        })}
                      >
                        <Plus size={14} />
                      </button>
                    </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {tab === 'fx' && (() => {
            const matchedFx = FX_LIBRARY_VISIBLE.map((id) => FX_CATALOG[id]!).filter((fx) => {
              if (!fx) return false;
              if (!q) return true;
              const enName = tCatalog(fx.name, 'en').toLowerCase();
              const enDesc = tCatalog(fx.desc, 'en').toLowerCase();
              return (
                fx.name.toLowerCase().includes(q) ||
                fx.desc.toLowerCase().includes(q) ||
                enName.includes(q) ||
                enDesc.includes(q) ||
                fx.id.includes(q)
              );
            });
            const matchedLuts = LUT_ORDER.map((id) => LUT_CATALOG[id]!).filter((lut) => {
              if (!lut) return false;
              if (!q) return true;
              const enName = tCatalog(lut.name, 'en').toLowerCase();
              const enDesc = tCatalog(lut.desc, 'en').toLowerCase();
              return (
                lut.name.toLowerCase().includes(q) ||
                lut.desc.toLowerCase().includes(q) ||
                enName.includes(q) ||
                enDesc.includes(q) ||
                lut.id.includes(q)
              );
            });
            return (
              <div className="zrjd-lib-section">
                {matchedFx.length === 0 && matchedLuts.length === 0 && (
                  <div className="zrjd-empty-hint">{tt('未找到匹配的特效或滤镜', 'No matching effects found')}</div>
                )}
                {matchedFx.length > 0 && (
                  <>
                    <div className="zrjd-group-title">
                      <Sparkles size={13} />{' '}
                      {tt('核心实用特效 ({count})', 'Core Effects ({count})', {
                        count: matchedFx.length,
                      })}
                    </div>
                    <div className="zrjd-card-grid">
                      {matchedFx.map((fx) => {
                        const name = tCatalog(fx.name, locale);
                        const desc = tCatalog(fx.desc, locale);
                        return (
                          <button
                            key={fx.id}
                            type="button"
                            className="zrjd-lib-item-btn zrjd-lib-preview-card"
                            disabled={disabled}
                            draggable={!disabled}
                            onDragStart={(e) => {
                              if (disabled) {
                                e.preventDefault();
                                return;
                              }
                              e.dataTransfer.effectAllowed = 'copy';
                              e.dataTransfer.setData(
                                'application/x-zrjd-effect',
                                JSON.stringify({ assetId: fx.id, name }),
                              );
                            }}
                            onClick={() => void onApplyEffect(fx.id)}
                            title={desc}
                          >
                            <FxMiniPreview fxId={fx.id} />
                            <span className="zrjd-lib-item-name">{name}</span>
                            <span className="zrjd-lib-item-desc">{desc}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}

                {matchedLuts.length > 0 && (
                  <>
                    <div className="zrjd-group-title">
                      <Palette size={13} />{' '}
                      {tt('胶片调色风格 ({count})', 'Film Looks & Grading ({count})', {
                        count: matchedLuts.length,
                      })}
                    </div>
                    <div className="zrjd-card-grid">
                      {matchedLuts.map((lut) => {
                        const name = tCatalog(lut.name, locale);
                        const desc = tCatalog(lut.desc, locale);
                        return (
                          <button
                            key={lut.id}
                            type="button"
                            className="zrjd-lib-item-btn zrjd-lib-preview-card"
                            disabled={disabled}
                            draggable={!disabled}
                            onDragStart={(e) => {
                              if (disabled) {
                                e.preventDefault();
                                return;
                              }
                              e.dataTransfer.effectAllowed = 'copy';
                              e.dataTransfer.setData(
                                'application/x-zrjd-effect',
                                JSON.stringify({ assetId: lut.id, name }),
                              );
                            }}
                            onClick={() => void onApplyEffect(lut.id)}
                            title={desc}
                          >
                            <LutMiniPreview lutId={lut.id} />
                            <span className="zrjd-lib-item-name">{name}</span>
                            <span className="zrjd-lib-item-desc">{desc}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            );
          })()}

          {tab === 'transitions' && (() => {
            const matchedVisualTr = TRANSITION_ORDER.filter((t) => {
              if (!q) return true;
              const zhLabel = TRANSITION_LABELS[t];
              const enLabel = tCatalog(zhLabel, 'en').toLowerCase();
              return t.includes(q) || zhLabel.toLowerCase().includes(q) || enLabel.includes(q);
            });
            const matchedAudioTr = AUDIO_TRANSITION_ORDER.filter((t) => {
              if (!q) return true;
              const zhLabel = TRANSITION_LABELS[t];
              const enLabel = tCatalog(zhLabel, 'en').toLowerCase();
              const audioDesc = tt('让两段声音自然渐弱渐强衔接', 'Smooth volume crossfade between audio clips').toLowerCase();
              return (
                t.includes(q) ||
                zhLabel.toLowerCase().includes(q) ||
                enLabel.includes(q) ||
                audioDesc.includes(q)
              );
            });
            const noClipTitle = tt(
              '请先在时间轴选中一个片段，再点击添加转场',
              'Select a clip on the timeline first to add a transition',
            );
            return (
              <div className="zrjd-lib-section">
                {matchedVisualTr.length === 0 && matchedAudioTr.length === 0 && (
                  <div className="zrjd-empty-hint">{tt('未找到匹配的转场效果', 'No matching transitions found')}</div>
                )}
                {matchedVisualTr.length > 0 && (
                  <>
                    <div className="zrjd-group-title">
                      {tt('画面转场 ({count})', 'Visual Transitions ({count})', {
                        count: matchedVisualTr.length,
                      })}
                    </div>
                    <div className="zrjd-card-grid">
                      {matchedVisualTr.map((t) => {
                        const trLabel = tCatalog(TRANSITION_LABELS[t], locale);
                        return (
                          <button
                            key={t}
                            type="button"
                            className="zrjd-lib-item-btn zrjd-lib-preview-card"
                            disabled={disabled}
                            style={!selectedItem ? { opacity: 0.65 } : undefined}
                            title={!selectedItem ? noClipTitle : trLabel}
                            onClick={() => void onApplyTransition(t)}
                          >
                            <TransitionMiniPreview transitionType={t} />
                            <span className="zrjd-lib-item-name">{trLabel}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
                {matchedAudioTr.length > 0 && (
                  <>
                    <div className="zrjd-group-title">{tt('声音过渡', 'Audio Transitions')}</div>
                    <div className="zrjd-card-grid">
                      {matchedAudioTr.map((t) => {
                        const trLabel = tCatalog(TRANSITION_LABELS[t], locale);
                        return (
                          <button
                            key={t}
                            type="button"
                            className="zrjd-lib-item-btn zrjd-lib-preview-card"
                            disabled={disabled}
                            style={!selectedItem ? { opacity: 0.65 } : undefined}
                            title={!selectedItem ? noClipTitle : trLabel}
                            onClick={() => void onApplyTransition(t)}
                          >
                            <TransitionMiniPreview transitionType={t} />
                            <span className="zrjd-lib-item-name">{trLabel}</span>
                            <span className="zrjd-lib-item-desc">
                              {tt('让两段声音自然渐弱渐强衔接', 'Smooth volume crossfade between audio clips')}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            );
          })()}

          {tab === 'authoring' && (
            <div className="zrjd-lib-section">
              <div className="zrjd-lib-target-bar" data-lib-target-bar="authoring">
                <span className="zrjd-lib-target-label">
                  <Film size={12} className="zrjd-lib-target-icon is-video" />
                  {tt('目标轨道', 'Target Track')}
                </span>
                <PillSelect
                  size="sm"
                  className="zrjd-lib-target-select"
                  data-lib-target-select="authoring-video"
                  aria-label={tt('目标视频轨', 'Target Video Track')}
                  disabled={disabled || videoTrackOptions.length === 0}
                  value={targetVideoTrack}
                  options={videoTrackOptions}
                  onChange={(val) => handleTargetTrackSelect('video', val)}
                />
              </div>

              <button
                type="button"
                className="zrjd-btn zrjd-btn-primary"
                style={{ width: '100%' }}
                disabled={disabled}
                onClick={() =>
                  void onAddAuthoredItem({
                    type: 'text',
                    track: targetVideoTrack,
                    startFrame: getPlayheadFrame(),
                    durationInFrames: timeline.fps * 4,
                    text: tt('输入文字内容', 'Enter Text'),
                    fontSize: TEXT_DESIGN_PX_DEFAULT,
                    textStylePreset: 'clean',
                  })
                }
              >
                <Plus size={15} />
                {tt('插入文字', 'Insert Text')}
              </button>

              <div className="zrjd-group-title">
                <Type size={13} />{' '}
                {tt('我的文字样式 ({count})', 'My Text Styles ({count})', {
                  count: userTextStyles.length + DEFAULT_TEXT_STYLE_CARDS.length,
                })}
              </div>

              <button
                type="button"
                className="zrjd-btn"
                style={{ width: '100%' }}
                disabled={disabled}
                onClick={() => {
                  const base =
                    selectedItem?.kind === 'text'
                      ? extractTextStyleProps({
                          ...((selectedItem.props ?? {}) as Record<string, unknown>),
                        })
                      : { ...DEFAULT_TEXT_STYLE_CARDS[0]!.style };
                  const existing = userTextStyles.length + 1;
                  const saved = saveUserTextStyle(tt('我的样式 {n}', 'My Style {n}', { n: existing }), base);
                  setUserTextStyles(loadUserSavedTextStyles());
                  setRenamingStyleName(saved.name);
                  setRenamingStyleId(saved.id);
                }}
              >
                <Plus size={15} />
                {tt('新建样式', 'New Style')}
              </button>

              <div className="zrjd-card-grid">
                {[...userTextStyles, ...DEFAULT_TEXT_STYLE_CARDS]
                  .filter((st) => (!q ? true : st.name.toLowerCase().includes(q)))
                  .map((card) => {
                    const st = card.style;
                    const bgOp = Number(st.backgroundOpacity ?? 0);
                    const hasStroke = Number(st.strokeWidth ?? 0) > 0;
                    const bgCss =
                      bgOp > 0
                        ? String(st.backgroundColor ?? '#111111')
                        : 'transparent';
                    const applyCardStyle = () => {
                      if (selectedItem?.kind === 'text' && onUpdateTextProps) {
                        void onUpdateTextProps(selectedItem.id, { ...st });
                        onToast?.(tt('已套用文字样式：{name}', 'Applied style: {name}', { name: card.name }));
                      } else {
                        void onAddAuthoredItem({
                          type: 'text',
                          track: targetVideoTrack,
                          startFrame: getPlayheadFrame(),
                          durationInFrames: timeline.fps * 4,
                          text: card.name,
                          fontSize: TEXT_DESIGN_PX_DEFAULT,
                          ...st,
                        });
                      }
                    };

                    if (renamingStyleId === card.id) {
                      return (
                        <div
                          key={card.id}
                          className="zrjd-lib-item-btn"
                          style={{ gap: 6, cursor: 'default' }}
                        >
                          <input
                            type="text"
                            className="zrjd-input zrjd-input-sm"
                            value={renamingStyleName}
                            autoFocus
                            onChange={(e) => setRenamingStyleName(e.target.value)}
                            onCompositionStart={() => {
                              renamingStyleComposingRef.current = true;
                            }}
                            onCompositionEnd={() => {
                              renamingStyleComposingRef.current = false;
                            }}
                            onKeyDown={(e) => {
                              if (
                                e.nativeEvent.isComposing ||
                                renamingStyleComposingRef.current ||
                                e.keyCode === 229
                              ) {
                                return;
                              }
                              if (e.key === 'Enter') {
                                renameUserTextStyle(card.id, renamingStyleName);
                                setRenamingStyleId(null);
                              } else if (e.key === 'Escape') {
                                setRenamingStyleId(null);
                              }
                            }}
                          />
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                              style={{ flex: 1, height: 24, fontSize: 11 }}
                              onClick={() => {
                                renameUserTextStyle(card.id, renamingStyleName);
                                setRenamingStyleId(null);
                              }}
                            >
                              {tt('确定', 'OK')}
                            </button>
                            <button
                              type="button"
                              className="zrjd-btn zrjd-btn-sm"
                              style={{ flex: 1, height: 24, fontSize: 11 }}
                              onClick={() => setRenamingStyleId(null)}
                            >
                              {tt('取消', 'Cancel')}
                            </button>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <button
                        key={card.id}
                        type="button"
                        className="zrjd-lib-item-btn zrjd-text-style-card"
                        disabled={disabled}
                        onClick={applyCardStyle}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setTextStyleMenu({ x: e.clientX, y: e.clientY, item: card });
                        }}
                        title={tt(
                          '点击套用或插入（右键可管理自定义样式）',
                          'Click to apply/insert (right-click for options)',
                        )}
                      >
                        <div className="zrjd-text-style-preview">
                          <span
                            style={{
                              color: String(st.color ?? '#ffffff'),
                              fontWeight: Number(st.fontWeight ?? 400),
                              fontStyle: st.fontStyle === 'italic' ? 'italic' : 'normal',
                              textDecoration: st.textDecoration === 'underline' ? 'underline' : 'none',
                              backgroundColor: bgCss,
                              padding: bgOp > 0 ? '2px 8px' : '0',
                              borderRadius: bgOp > 0 ? 6 : 0,
                              paintOrder: 'stroke fill',
                              WebkitTextStroke: hasStroke
                                ? `2.5px ${String(st.strokeColor ?? '#000000')}`
                                : undefined,
                              textShadow:
                                st.shadowEnabled !== false && bgOp === 0
                                  ? '0 1px 4px rgba(0,0,0,0.8)'
                                  : undefined,
                            }}
                          >
                            Aa {tt('标题', 'Title')}
                          </span>
                        </div>
                        <span className="zrjd-lib-item-name">
                          {card.name}
                          {!card.builtin ? ` · ${tt('自存', 'Saved')}` : ''}
                        </span>
                      </button>
                    );
                  })}
                {q &&
                  [...userTextStyles, ...DEFAULT_TEXT_STYLE_CARDS].filter((st) =>
                    st.name.toLowerCase().includes(q),
                  ).length === 0 && (
                    <div className="zrjd-empty-hint" style={{ gridColumn: '1 / -1' }}>
                      {tt('未找到匹配的文字样式', 'No matching text styles')}
                    </div>
                  )}
              </div>
            </div>
          )}

          {tab === 'explainers' && (() => {
            const matchedExplainers = EXPLAINER_TEMPLATE_CATALOG.filter((t) => {
              if (!q) return true;
              const enName = tCatalog(t.name, 'en').toLowerCase();
              const enDesc = tCatalog(t.description, 'en').toLowerCase();
              return (
                t.name.toLowerCase().includes(q) ||
                t.description.toLowerCase().includes(q) ||
                enName.includes(q) ||
                enDesc.includes(q) ||
                t.id.toLowerCase().includes(q)
              );
            });
            const matchedPapers = PAPER_BACKGROUND_PRESETS.filter((p) => {
              if (!q) return true;
              const zhLabel = p.label;
              const enLabel = tCatalog(zhLabel, 'en').toLowerCase();
              const desc = paperPresetDesc(p.id).toLowerCase();
              return (
                zhLabel.toLowerCase().includes(q) ||
                enLabel.includes(q) ||
                desc.includes(q) ||
                p.id.toLowerCase().includes(q)
              );
            });
            const showSolidCard =
              !q ||
              '纯色背景板'.includes(q) ||
              '纯色底板'.includes(q) ||
              'solid backdrop'.includes(q);
            const matchedShapes = VECTOR_SHAPE_KINDS.filter((s) => {
              if (!q) return true;
              const enLabel = tCatalog(s.label, 'en').toLowerCase();
              const desc = vectorShapeDesc(s.id).toLowerCase();
              return (
                s.label.toLowerCase().includes(q) ||
                enLabel.includes(q) ||
                desc.includes(q) ||
                s.id.toLowerCase().includes(q)
              );
            });
            const matchedCameras = CAMERA_PRESET_ORDER.filter((cid) => {
              if (!q) return true;
              const preset = CAMERA_PRESETS[cid]!;
              const enLabel = tCatalog(preset.label, 'en').toLowerCase();
              const enDesc = tCatalog(preset.description, 'en').toLowerCase();
              return (
                preset.label.toLowerCase().includes(q) ||
                preset.description.toLowerCase().includes(q) ||
                enLabel.includes(q) ||
                enDesc.includes(q) ||
                cid.toLowerCase().includes(q)
              );
            });
            const showMosaicCard =
              !q ||
              '局部马赛克遮挡'.includes(q) ||
              'mosaic'.includes(q) ||
              'blur'.includes(q);
            const hasAnyMatch =
              matchedExplainers.length > 0 ||
              matchedPapers.length > 0 ||
              showSolidCard ||
              matchedShapes.length > 0 ||
              matchedCameras.length > 0 ||
              showMosaicCard;

            return (
              <div className="zrjd-lib-section">
                <div className="zrjd-lib-target-bar" data-lib-target-bar="explainers">
                  <span className="zrjd-lib-target-label">
                    <Film size={12} className="zrjd-lib-target-icon is-video" />
                    {tt('目标轨道', 'Target Track')}
                  </span>
                  <PillSelect
                    size="sm"
                    className="zrjd-lib-target-select"
                    data-lib-target-select="explainers-video"
                    aria-label={tt('目标视频轨', 'Target Video Track')}
                    disabled={disabled || videoTrackOptions.length === 0}
                    value={targetVideoTrack}
                    options={videoTrackOptions}
                    onChange={(val) => handleTargetTrackSelect('video', val)}
                  />
                </div>

                {!hasAnyMatch && (
                  <div className="zrjd-empty-hint">
                    {tt('未找到匹配的图卡、底板或图形', 'No matching graphics or backdrops found')}
                  </div>
                )}

                {matchedExplainers.length > 0 && (
                  <>
                    <div className="zrjd-group-title">
                      <Sparkles size={13} /> {tt('10 大科普动效套件', '10 Explainer Kits')}
                    </div>
                    <div className="zrjd-card-grid">
                      {matchedExplainers.map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          className="zrjd-lib-item-btn zrjd-lib-preview-card"
                          disabled={disabled}
                          title={tCatalog(tpl.description, locale)}
                          onClick={() =>
                            void onAddAuthoredItem({
                              type: 'motion-graphic',
                              track: targetVideoTrack,
                              templateId: tpl.id,
                              startFrame: getPlayheadFrame(),
                              durationInFrames: tpl.durationInFrames,
                              name: tCatalog(tpl.name, locale),
                            })
                          }
                        >
                          <ExplainerMiniPreview templateId={tpl.id} />
                          <span className="zrjd-lib-item-name">{tCatalog(tpl.name, locale)}</span>
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {(matchedPapers.length > 0 || showSolidCard) && (
                  <>
                    <div className="zrjd-group-title">
                      <Palette size={13} />{' '}
                      {tt('纸张与纯色底板 ({count})', 'Paper & Solid Backdrops ({count})', {
                        count: matchedPapers.length + (showSolidCard ? 1 : 0),
                      })}
                    </div>
                    <div className="zrjd-card-grid">
                      {matchedPapers.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className="zrjd-lib-item-btn zrjd-lib-preview-card"
                          title={paperPresetDesc(p.id)}
                          disabled={disabled}
                          onClick={() =>
                            void onAddAuthoredItem({
                              type: 'solid',
                              track: targetVideoTrack,
                              startFrame: getPlayheadFrame(),
                              durationInFrames: timeline.fps * 5,
                              paperPreset: p.id,
                              name: tCatalog(p.label, locale),
                            })
                          }
                        >
                          <PaperSwatch colors={p.colors} lineColor={p.lineColor} />
                          <span className="zrjd-lib-item-name">{tCatalog(p.label, locale)}</span>
                        </button>
                      ))}
                      {showSolidCard && (
                        <button
                          type="button"
                          className="zrjd-lib-item-btn zrjd-lib-preview-card"
                          disabled={disabled}
                          onClick={() =>
                            void onAddAuthoredItem({
                              type: 'solid',
                              track: targetVideoTrack,
                              startFrame: getPlayheadFrame(),
                              durationInFrames: timeline.fps * 5,
                              color: '#181a1f',
                              paperPreset: 'none',
                              name: tt('纯色底板', 'Solid Backdrop'),
                            })
                          }
                        >
                          <SolidSwatch />
                          <span className="zrjd-lib-item-name">{tt('纯色背景板', 'Solid Backdrop')}</span>
                        </button>
                      )}
                    </div>
                  </>
                )}

                {matchedShapes.length > 0 && (
                  <>
                    <div className="zrjd-group-title">
                      <Shapes size={13} />{' '}
                      {tt('矢量标注图形 ({count})', 'Shapes & Arrows ({count})', {
                        count: matchedShapes.length,
                      })}
                    </div>
                    <div className="zrjd-card-grid">
                      {matchedShapes.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          className="zrjd-lib-item-btn zrjd-lib-preview-card"
                          title={vectorShapeDesc(s.id)}
                          disabled={disabled}
                          onClick={() =>
                            void onAddAuthoredItem({
                              type: 'shape',
                              track: targetVideoTrack,
                              startFrame: getPlayheadFrame(),
                              durationInFrames: timeline.fps * 4,
                              shapeKind: s.id,
                              name: tCatalog(s.label, locale),
                            })
                          }
                        >
                          <ShapeSwatch kind={s.id} />
                          <span className="zrjd-lib-item-name">{tCatalog(s.label, locale)}</span>
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {(matchedCameras.length > 0 || showMosaicCard) && (
                  <>
                    <div className="zrjd-group-title">
                      <Camera size={13} /> {tt('虚拟镜头 & 马赛克', 'Virtual Camera & Mosaic')}
                    </div>
                    <div className="zrjd-card-grid">
                      {matchedCameras.map((cid) => {
                        const preset = CAMERA_PRESETS[cid]!;
                        const label = tCatalog(preset.label, locale);
                        const desc = tCatalog(preset.description, locale);
                        return (
                          <button
                            key={cid}
                            type="button"
                            className="zrjd-lib-item-btn zrjd-lib-preview-card"
                            title={desc}
                            disabled={disabled}
                            onClick={() =>
                              void onAddAuthoredItem({
                                type: 'camera',
                                track: targetVideoTrack,
                                startFrame: getPlayheadFrame(),
                                durationInFrames: timeline.fps * 5,
                                cameraPreset: cid,
                                cameraScope: 'all-below',
                                name: tt(`镜头: ${label}`, `Camera: ${label}`),
                              })
                            }
                          >
                            <CameraSwatch presetId={cid} />
                            <span className="zrjd-lib-item-name">{label}</span>
                          </button>
                        );
                      })}
                      {showMosaicCard && (
                        <button
                          type="button"
                          className="zrjd-lib-item-btn zrjd-lib-preview-card"
                          disabled={disabled}
                          onClick={() =>
                            void onAddAuthoredItem({
                              type: 'mosaic',
                              track: targetVideoTrack,
                              startFrame: getPlayheadFrame(),
                              durationInFrames: timeline.fps * 3,
                              name: tt('局部马赛克遮挡', 'Local Mosaic Blur'),
                            })
                          }
                        >
                          <MosaicSwatch />
                          <span className="zrjd-lib-item-name">
                            {tt('局部马赛克遮挡', 'Local Mosaic Blur')}
                          </span>
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })()}

          {tab === 'captions' && (
            <div className="zrjd-lib-section">
              <div className="zrjd-chip-group" style={{ marginBottom: 4 }}>
                <button
                  type="button"
                  className={`zrjd-chip ${captionViewMode === 'list' ? 'active' : ''}`}
                  style={{ fontSize: 11, padding: '3px 9px' }}
                  onClick={() => setCaptionViewMode('list')}
                >
                  {tt('字幕列表 ({n})', 'Subtitle List ({n})', { n: captionCueCount })}
                </button>
                <button
                  type="button"
                  className={`zrjd-chip ${captionViewMode === 'style' ? 'active' : ''}`}
                  style={{ fontSize: 11, padding: '3px 9px' }}
                  onClick={() => setCaptionViewMode('style')}
                >
                  {tt('样式与导入', 'Style & Import')}
                </button>
              </div>

              {captionViewMode === 'list' ? (
                <SubtitleListPanel
                  timeline={timeline}
                  activeTrackId={effectiveCaptionTrackId}
                  captionTracks={captionTracks.length > 0 ? captionTracks : DEFAULT_CAPTION_TRACKS}
                  onChangeTrackId={setActiveCaptionTrackId}
                  searchQuery={search}
                  playheadFrame={playheadFrame}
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
                <>
                  {onOpenTranscriptWorkspace && (
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                      style={{ width: '100%' }}
                      disabled={disabled}
                      onClick={onOpenTranscriptWorkspace}
                    >
                      <Mic size={14} />
                      <span>{tt('本地语音转文字 / 删词剪辑 / 静音清理', 'Voice to Text / Text Cut / Silence Trim')}</span>
                    </button>
                  )}

                  <div className="zrjd-field">
                    <span>{tt('字幕开关', 'Captions')}</span>
                    <button
                      className={`zrjd-btn zrjd-btn-sm ${caps?.enabled ? 'zrjd-btn-primary' : ''}`}
                      disabled={disabled}
                      onClick={() =>
                        void onUpdateCaptions({
                          action: caps?.enabled ? 'disable' : 'enable',
                          captionTrackId: effectiveCaptionTrackId,
                        })
                      }
                    >
                      {caps?.enabled
                        ? tt('已开启字幕（点击关闭）', 'Captions On (Click to Disable)')
                        : tt('未开启字幕（点击开启）', 'Captions Off (Click to Enable)')}
                    </button>
                  </div>

                  <div className="zrjd-group-title">
                    {tt('22 套字幕样式', '22 Caption Styles')}
                  </div>
                  <div className="zrjd-card-grid">
                    {(() => {
                      const matchedCapStyles = CAPTION_STYLES.filter((st) => {
                        if (!q) return true;
                        const enHint = tCatalog(st.hint, 'en').toLowerCase();
                        return (
                          st.label.toLowerCase().includes(q) ||
                          st.labelZh.toLowerCase().includes(q) ||
                          st.hint.toLowerCase().includes(q) ||
                          enHint.includes(q) ||
                          st.id.toLowerCase().includes(q)
                        );
                      });
                      if (matchedCapStyles.length === 0) {
                        return (
                          <div className="zrjd-empty-hint" style={{ gridColumn: '1 / -1' }}>
                            {tt('未找到匹配的字幕样式', 'No matching caption styles')}
                          </div>
                        );
                      }
                      return matchedCapStyles.map((st) => {
                        const styleTitle = locale === 'en' ? st.label : st.labelZh;
                        const styleSize = formatFontSizeScale(captionRatioToScale(st.fontSize));
                        const styleHint = tCatalog(st.hint, locale);
                        return (
                          <button
                            key={st.id}
                            className={`zrjd-lib-item-btn ${caps?.template === st.id ? 'selected' : ''}`}
                            disabled={disabled}
                            onClick={() => {
                              void (async () => {
                                if (!caps?.enabled) {
                                  await onUpdateCaptions({
                                    action: 'enable',
                                    captionTrackId: effectiveCaptionTrackId,
                                    templatePreset: st.id,
                                  });
                                } else {
                                  await onUpdateCaptions({
                                    action: 'template',
                                    captionTrackId: effectiveCaptionTrackId,
                                    templatePreset: st.id,
                                  });
                                }
                              })();
                            }}
                          >
                            <span className="zrjd-lib-item-name">{styleTitle}</span>
                            <span className="zrjd-lib-item-desc">
                              {tt('字号 {size} · {hint}', 'Size {size} · {hint}', {
                                size: styleSize,
                                hint: styleHint,
                              })}
                            </span>
                          </button>
                        );
                      });
                    })()}
                  </div>

                  <div className="zrjd-group-title">
                    {tt('导入 SRT 字幕文本', 'Import SRT Subtitles')}
                  </div>
                  <textarea
                    className="zrjd-textarea"
                    rows={4}
                    placeholder={tt(
                      '1\n00:00:00,000 --> 00:00:02,500\n这里粘贴 SRT 字幕内容',
                      '1\n00:00:00,000 --> 00:00:02,500\nPaste SRT subtitle content here',
                    )}
                    value={srtText}
                    onChange={(e) => setSrtText(e.target.value)}
                  />
                  <button
                    className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
                    disabled={disabled || !srtText.trim()}
                    onClick={() => {
                      void (async () => {
                        const ok = await onUpdateCaptions({
                          action: 'import_srt',
                          captionTrackId: effectiveCaptionTrackId,
                          json: JSON.stringify({ srt: srtText }),
                        });
                        if (ok !== false) {
                          setSrtText('');
                          onToast?.(tt('已导入字幕并开启显示', 'Imported and enabled captions'));
                        }
                      })();
                    }}
                  >
                    {tt('导入字幕并开启', 'Import & Enable Captions')}
                  </button>
                </>
              )}
            </div>
          )}
          </SlideTabPanel>
        </div>
      </div>

      {textStyleMenu && (
        <div
          className="zrjd-context-menu"
          style={{
            position: 'fixed',
            left: Math.min(textStyleMenu.x, window.innerWidth - 200),
            top: Math.min(textStyleMenu.y, window.innerHeight - 160),
            zIndex: 2500,
            minWidth: 180,
            padding: 4,
            borderRadius: 10,
            border: '1px solid var(--border-strong)',
            boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {selectedItem?.kind === 'text' && onUpdateTextProps && (
            <button
              type="button"
              className="zrjd-ctx-item"
              onClick={() => {
                const target = textStyleMenu.item;
                setTextStyleMenu(null);
                void onUpdateTextProps(selectedItem.id, { ...target.style });
              }}
            >
              <Sparkles size={13} />
              <span>{tt('应用到选中文字', 'Apply to Selected Text')}</span>
            </button>
          )}
          <button
            type="button"
            className="zrjd-ctx-item"
            onClick={() => {
              const target = textStyleMenu.item;
              setTextStyleMenu(null);
              void onAddAuthoredItem({
                type: 'text',
                track: targetVideoTrack,
                startFrame: getPlayheadFrame(),
                durationInFrames: timeline.fps * 4,
                text: target.name,
                fontSize: TEXT_DESIGN_PX_DEFAULT,
                ...target.style,
              });
            }}
          >
            <Plus size={13} />
            <span>{tt('插入新文字到播放头', 'Insert New Text at Playhead')}</span>
          </button>
          {!textStyleMenu.item.builtin && (
            <>
              <button
                type="button"
                className="zrjd-ctx-item"
                onClick={() => {
                  const target = textStyleMenu.item;
                  setTextStyleMenu(null);
                  setRenamingStyleId(target.id);
                  setRenamingStyleName(target.name);
                }}
              >
                <Type size={13} />
                <span>{tt('重命名', 'Rename')}</span>
              </button>
              <button
                type="button"
                className="zrjd-ctx-item danger"
                onClick={() => {
                  const target = textStyleMenu.item;
                  setTextStyleMenu(null);
                  deleteUserTextStyle(target.id);
                }}
              >
                <Trash2 size={13} />
                <span>{tt('删除样式', 'Delete Style')}</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* Right-click context menu for media pool items */}
      {assetMenu && (() => {
        const isAudioAsset = assetMenu.asset.kind === 'audio';
        const defaultTrack = isAudioAsset ? targetAudioTrack : targetVideoTrack;
        const unlockedCompatible = (isAudioAsset ? audioTrackIds : videoTrackIds).filter(
          (tid) => !timeline.tracks[tid]?.locked,
        );
        return (
        <div
          className="zrjd-context-menu"
          style={{
            position: 'fixed',
            left: Math.min(assetMenu.x, window.innerWidth - 220),
            top: Math.min(assetMenu.y, window.innerHeight - 220),
            zIndex: 2500,
            minWidth: 200,
            padding: 4,
            borderRadius: 8,
            border: '1px solid var(--border-strong)',
            boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="zrjd-ctx-item"
            disabled={disabled}
            onClick={() => {
              const target = assetMenu.asset;
              setAssetMenu(null);
              void onAddAssetToTimeline(target, defaultTrack);
            }}
          >
            <Plus size={13} />
            <span>
              {tt('添加到 {track}', 'Add to {track}', { track: shortTrackName(defaultTrack) })}
            </span>
          </button>
          {unlockedCompatible.length >= 2 && (
            <div className="zrjd-ctx-track-row" data-ctx-track-picker="true">
              <span className="zrjd-ctx-track-label">{tt('指定轨道', 'Track')}</span>
              {unlockedCompatible.map((tid) => (
                <button
                  key={tid}
                  type="button"
                  className={`zrjd-ctx-track-pill${tid === defaultTrack ? ' is-active' : ''}`}
                  disabled={disabled}
                  onClick={() => {
                    const target = assetMenu.asset;
                    setAssetMenu(null);
                    void onAddAssetToTimeline(target, tid);
                  }}
                >
                  {shortTrackName(tid)}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="zrjd-ctx-item"
            disabled={disabled || !isCompatibleReplaceTarget(assetMenu.asset)}
            title={
              !selectedItem
                ? tt('请先在时间轴选中一个片段', 'Select a timeline clip first')
                : !isCompatibleReplaceTarget(assetMenu.asset)
                  ? tt('素材与选中片段类型不匹配', 'Asset kind is incompatible with selected clip')
                  : undefined
            }
            onClick={() => {
              const target = assetMenu.asset;
              setAssetMenu(null);
              void handleReplaceInPlaceAction(target);
            }}
          >
            <RefreshCw size={13} />
            <span>{tt('原地替换选中片段', 'In-Place Replace Selected Clip')}</span>
          </button>
          {assetMenu.asset.kind === 'video' && (
            <button
              type="button"
              className="zrjd-ctx-item"
              onClick={() => {
                const target = assetMenu.asset;
                setAssetMenu(null);
                void handleForceProxyAction(target);
              }}
            >
              <Cpu size={13} />
              <span>{tt('强制生成流畅代理', 'Force Generate Smooth Proxy')}</span>
            </button>
          )}
          {projectId && (
            <button
              type="button"
              className="zrjd-ctx-item danger"
              disabled={disabled}
              onClick={() => {
                const target = assetMenu.asset;
                setAssetMenu(null);
                setConfirmRemoveAsset(target);
              }}
            >
              <Trash2 size={13} />
              <span>{tt('从媒体库移除', 'Remove from Media Pool')}</span>
            </button>
          )}
        </div>
        );
      })()}

      {/* Right-click context menu for bundled SFX/BGM items */}
      {sfxMenu && (() => {
        const unlockedAudio = audioTrackIds.filter((tid) => !timeline.tracks[tid]?.locked);
        return (
          <div
            className="zrjd-context-menu"
            style={{
              position: 'fixed',
              left: Math.min(sfxMenu.x, window.innerWidth - 220),
              top: Math.min(sfxMenu.y, window.innerHeight - 160),
              zIndex: 2500,
              minWidth: 200,
              padding: 4,
              borderRadius: 8,
              border: '1px solid var(--border-strong)',
              boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="zrjd-ctx-item"
              disabled={disabled}
              onClick={() => {
                const { entry, title } = sfxMenu;
                setSfxMenu(null);
                void onAddAuthoredItem({
                  type: 'audio',
                  track: targetAudioTrack,
                  assetId: entry.id,
                  name: title,
                  startFrame: getPlayheadFrame(),
                });
              }}
            >
              <Plus size={13} />
              <span>
                {tt('添加到 {track}', 'Add to {track}', {
                  track: shortTrackName(targetAudioTrack),
                })}
              </span>
            </button>
            {unlockedAudio.length >= 2 && (
              <div className="zrjd-ctx-track-row" data-ctx-track-picker="true">
                <span className="zrjd-ctx-track-label">{tt('指定轨道', 'Track')}</span>
                {unlockedAudio.map((tid) => (
                  <button
                    key={tid}
                    type="button"
                    className={`zrjd-ctx-track-pill${tid === targetAudioTrack ? ' is-active' : ''}`}
                    disabled={disabled}
                    onClick={() => {
                      const { entry, title } = sfxMenu;
                      setSfxMenu(null);
                      void onAddAuthoredItem({
                        type: 'audio',
                        track: tid,
                        assetId: entry.id,
                        name: title,
                        startFrame: getPlayheadFrame(),
                      });
                    }}
                  >
                    {shortTrackName(tid)}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })()}

      {confirmRemoveAsset && (
        <div
          className="zrjd-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={tt('移除素材确认', 'Confirm Remove Media')}
          onClick={() => setConfirmRemoveAsset(null)}
        >
          <div className="zrjd-modal zrjd-tl-confirm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="zrjd-modal-header">
              <h3>{tt('从媒体库移除素材', 'Remove from Media Pool')}</h3>
            </div>
            <div className="zrjd-modal-body">
              <p style={{ margin: 0, fontSize: 13 }}>
                {usedAssetIds.has(confirmRemoveAsset.id) || usedAssetSrcs.has(confirmRemoveAsset.src)
                  ? tt(
                      '素材「{name}」正在当前时间轴中使用，移除后可能导致对应片段失效。确定从媒体库移除吗？（不会删除硬盘原文件）',
                      '"{name}" is currently used on the timeline. Removing it may break timeline clips. Remove from media pool? (Disk file will remain.)',
                      { name: confirmRemoveAsset.name },
                    )
                  : tt(
                      '确定将「{name}」从当前工程媒体库移除吗？（不会删除硬盘原文件）',
                      'Remove "{name}" from this project media pool? (Disk file will remain.)',
                      { name: confirmRemoveAsset.name },
                    )}
              </p>
            </div>
            <div className="zrjd-modal-footer">
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                onClick={() => setConfirmRemoveAsset(null)}
              >
                {tt('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
                onClick={() => {
                  const target = confirmRemoveAsset;
                  setConfirmRemoveAsset(null);
                  void handleRemoveAssetAction(target);
                }}
              >
                {tt('确认移除', 'Remove')}
              </button>
            </div>
          </div>
        </div>
      )}

      {projectId && (
        <MediaCleanupModal
          open={internalCleanupOpen}
          projectId={projectId}
          onCleaned={async () => {
            await onRefreshProject?.();
          }}
          onClose={() => setInternalCleanupOpen(false)}
          onToast={onToast}
        />
      )}
    </aside>
  );
});
