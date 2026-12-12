import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  Camera,
  Captions,
  Cpu,
  Film,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Globe,
  Image as ImageIcon,
  Layers,
  Mic,
  Music,
  Palette,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Shapes,
  Sparkles,
  Trash2,
  Type,
  Wand2,
} from 'lucide-react';
import {
  AUDIO_TRANSITION_ORDER,
  CAMERA_PRESET_ORDER,
  CAMERA_PRESETS,
  CAPTION_STYLES,
  EXPLAINER_TEMPLATE_CATALOG,
  FX_CATALOG,
  FX_ORDER,
  LUT_CATALOG,
  LUT_ORDER,
  PAPER_BACKGROUND_PRESETS,
  TEXT_STYLE_PRESETS,
  TRANSITION_LABELS,
  TRANSITION_ORDER,
  VECTOR_SHAPE_KINDS,
} from '../../core/catalogs';
import type { MediaAsset, TimelineDoc, TimelineItem, TrackId } from '../../core/types';
import { tCatalog } from '../i18n/dict';
import { useT } from '../i18n/locale';
import type { DirectoryWatchRule, LibraryPanelWatchProps, WatchImportEvent } from '../types';
import {
  TEXT_DESIGN_PX_DEFAULT,
  captionRatioToScale,
  formatFontSizeScale,
  textPxToScale,
} from '../utils/fontSizeScale';
import { formatShortTime } from '../utils/format';
import { MediaCleanupModal } from './MediaCleanupModal';
import {
  MediaSourceRangePanel,
  type MediaSourceRange,
} from './library/MediaSourceRangePanel';
import { SubtitleListPanel } from './library/SubtitleListPanel';
import {
  extractEditableCuesForTrack,
  resolveDefaultTargetTrack,
  trackKindOfTimeline,
} from './timeline/timelineUtils';

type LibraryTab =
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
  disabled: boolean;
  importing?: boolean;
  projectId?: string;
  decodeBaseUrl?: string;
  decodeToken?: string;
  onImportMedia: () => Promise<void>;
  onImportFolder?: () => Promise<void>;
  onOpenCleanup?: () => void;
  onAddAssetToTimeline: (asset: MediaAsset) => Promise<void>;
  onAddAssetRange?: (asset: MediaAsset, range: MediaSourceRange) => Promise<void>;
  onForceProxy?: (asset: MediaAsset) => Promise<void>;
  onRemoveAsset?: (asset: MediaAsset) => Promise<void>;
  onRefreshProject?: () => Promise<void>;
  onToast?: (msg: string) => void;
  onApplyEffect: (assetId: string) => Promise<void>;
  onApplyTransition: (transitionType: string) => Promise<void>;
  onAddAuthoredItem: (entry: Record<string, unknown>) => Promise<void>;
  onUpdateCaptions: (args: Record<string, unknown>) => Promise<void>;
  onOpenTranscriptWorkspace?: () => void;
  onSeekFrame?: (frame: number) => void;
  selectedCueId?: string | null;
  onSelectCue?: (cueId: string | null) => void;
  isPlaying?: boolean;
  selectedAssetId?: string | null;
  onSelectAsset?: (asset: MediaAsset) => void;
}

export function LibraryPanel({
  mediaPool,
  timeline,
  selectedItem,
  playheadFrame,
  disabled,
  importing = false,
  projectId,
  decodeBaseUrl,
  decodeToken,
  onImportMedia,
  onImportFolder,
  onOpenCleanup,
  onAddAssetToTimeline,
  onAddAssetRange,
  onForceProxy,
  onRemoveAsset,
  onRefreshProject,
  onToast,
  onApplyEffect,
  onApplyTransition,
  onAddAuthoredItem,
  onUpdateCaptions,
  onOpenTranscriptWorkspace,
  onSeekFrame,
  selectedCueId,
  onSelectCue,
  isPlaying = false,
  selectedAssetId,
  onSelectAsset,
  watchRules,
  onUpdateWatchRules,
  onReplaceClipInPlace,
}: LibraryPanelProps) {
  const { locale, tt } = useT();
  const [tab, setTab] = useState<LibraryTab>('media');
  const [captionViewMode, setCaptionViewMode] = useState<'list' | 'style'>('list');
  const [activeCaptionTrackId, setActiveCaptionTrackId] = useState<TrackId>('C1');
  const [search, setSearch] = useState('');
  const [srtText, setSrtText] = useState('');
  const [audioCat, setAudioCat] = useState<AudioCategory>('all');
  const [bundledAudio, setBundledAudio] = useState<readonly BundledAudioEntry[]>(FALLBACK_BUNDLED_AUDIO);
  const [playingAudioId, setPlayingAudioId] = useState<string | null>(null);
  const [rangeAssetId, setRangeAssetId] = useState<string | null>(null);
  const [internalCleanupOpen, setInternalCleanupOpen] = useState(false);
  const [localImporting, setLocalImporting] = useState(false);
  const [assetMenu, setAssetMenu] = useState<{ x: number; y: number; asset: MediaAsset } | null>(null);
  const [watchDrawerOpen, setWatchDrawerOpen] = useState(false);
  const [localWatchRules, setLocalWatchRules] = useState<DirectoryWatchRule[]>([]);
  const [watchBusy, setWatchBusy] = useState(false);
  const [mediaViewMode, setMediaViewMode] = useState<'local' | 'stock'>('local');
  const [stockProvider, setStockProvider] = useState<'pexels' | 'pixabay' | 'freesound'>('pexels');
  const [stockKind, setStockKind] = useState<'video' | 'image' | 'audio'>('video');
  const [stockQuery, setStockQuery] = useState('');
  const [stockItems, setStockItems] = useState<
    Array<{
      id: string;
      provider: 'pexels' | 'pixabay' | 'freesound';
      kind: 'video' | 'image' | 'audio';
      title: string;
      previewUrl?: string;
      downloadUrl: string;
      width?: number;
      height?: number;
      durationSec?: number;
      author?: string;
      license?: string;
    }>
  >([]);
  const [stockLoading, setStockLoading] = useState(false);
  const [stockImportingId, setStockImportingId] = useState<string | null>(null);
  const [stockReason, setStockReason] = useState<string | null>(null);
  const isImporting = importing || localImporting;

  // Quick solid/gradient backdrop creator state
  const [solidMode, setSolidMode] = useState<'solid' | 'gradient'>('solid');
  const [solidColor, setSolidColor] = useState('#181a1f');
  const [gradColorA, setGradColorA] = useState('#1e293b');
  const [gradColorB, setGradColorB] = useState('#0f172a');
  const [gradAngle, setGradAngle] = useState(135);

  const auditionAudioRef = useRef<HTMLAudioElement | null>(null);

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
    if (!assetMenu) return;
    const close = () => setAssetMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [assetMenu]);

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

  const assets = Object.values(mediaPool).filter((a) => {
    if (!q) return true;
    const kindText = mediaKindLabel(a.kind).toLowerCase();
    return (
      a.name.toLowerCase().includes(q) ||
      a.kind.toLowerCase().includes(q) ||
      kindText.includes(q)
    );
  });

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

  const rangeAsset = rangeAssetId ? mediaPool[rangeAssetId] ?? null : null;

  const tabs: Array<{ id: LibraryTab; label: string; title: string; icon: typeof Film }> = [
    { id: 'media', label: tt('素材', 'Media'), title: tt('我的素材', 'My Media'), icon: Film },
    { id: 'fx', label: tt('特效', 'FX'), title: tt('特效与调色', 'Effects & Color'), icon: Wand2 },
    { id: 'transitions', label: tt('转场', 'Trans'), title: tt('画面转场', 'Transitions'), icon: Layers },
    { id: 'authoring', label: tt('文字', 'Text'), title: tt('文字与图形', 'Text & Shapes'), icon: Type },
    { id: 'captions', label: tt('字幕', 'Subs'), title: tt('字幕与语音转写', 'Captions & ASR'), icon: Captions },
    { id: 'sfx', label: tt('音效', 'Audio'), title: tt('音效与配乐', 'Audio & SFX'), icon: AudioLines },
    { id: 'explainers', label: tt('图卡', 'Cards'), title: tt('科普图卡与模板', 'Explainer Cards'), icon: Sparkles },
  ];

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

  const targetVideoTrack = resolveDefaultTargetTrack(
    timeline,
    'video',
    timeline.interaction?.selectedTrackId,
  );

  const handleAddSolidBackdrop = () => {
    if (solidMode === 'gradient') {
      void onAddAuthoredItem({
        type: 'solid',
        track: targetVideoTrack,
        startFrame: playheadFrame,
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
        startFrame: playheadFrame,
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
    if (rangeAssetId === asset.id) setRangeAssetId(null);
    await onRefreshProject?.();
  };

  const activeWatchRules = watchRules ?? localWatchRules;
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

  const handleReplaceInPlaceAction = async (asset: MediaAsset) => {
    if (!selectedItem) {
      onToast?.(
        tt(
          '请先在时间线选中一个要替换的片段',
          'Select a timeline clip first to replace it in-place',
        ),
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
  };

  const handleStockSearch = async () => {
    if (stockLoading) return;
    const api = window.zrjdApi as Record<string, any> | undefined;
    if (typeof api?.stockSearch !== 'function') {
      setStockItems([]);
      setStockReason(
        tt(
          '免版权在线检索接口暂未启用，本地素材导入与剪辑不受任何影响。',
          'Stock media search is unavailable right now; local media works normally.',
        ),
      );
      return;
    }
    setStockLoading(true);
    setStockReason(null);
    try {
      const res = (await api.stockSearch(stockQuery.trim(), stockProvider, stockKind)) as {
        ok?: boolean;
        available?: boolean;
        items?: typeof stockItems;
        reason?: string;
      } | null;
      if (!res || res.available === false || res.ok === false) {
        setStockItems([]);
        setStockReason(
          res?.reason ||
            tt(
              '未配置对应免版权库密钥或当前处于离线状态（不影响本地素材）。',
              'Provider key missing or offline (local media remains unaffected).',
            ),
        );
      } else {
        const list = Array.isArray(res.items) ? res.items : [];
        setStockItems(list);
        if (list.length === 0 && stockQuery.trim()) {
          setStockReason(tt('没有找到匹配的免版权素材，请换个关键词试试。', 'No matching stock media found.'));
        }
      }
    } catch (err) {
      setStockItems([]);
      setStockReason(err instanceof Error ? err.message : String(err));
    } finally {
      setStockLoading(false);
    }
  };

  const handleStockImport = async (
    item: (typeof stockItems)[number],
    addToTimeline: boolean,
  ) => {
    if (!projectId || stockImportingId) return;
    const api = window.zrjdApi as Record<string, any> | undefined;
    if (typeof api?.stockImport !== 'function') {
      onToast?.(tt('免版权素材导入服务暂不可用。', 'Stock import service is not connected.'));
      return;
    }
    setStockImportingId(item.id);
    try {
      const res = (await api.stockImport(item.downloadUrl, projectId, {
        provider: item.provider,
        kind: item.kind,
        title: item.title,
        addToTimeline,
        startFrame: playheadFrame,
      })) as { ok?: boolean; reason?: string } | null;
      if (res?.ok) {
        await onRefreshProject?.();
        onToast?.(
          addToTimeline
            ? tt('已下载并添加到时间线：{name}', 'Imported and added to timeline: {name}', {
                name: item.title,
              })
            : tt('已下载到工程素材库：{name}', 'Imported to media pool: {name}', {
                name: item.title,
              }),
        );
      } else {
        onToast?.(res?.reason || tt('导入失败', 'Import failed'));
      }
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err));
    } finally {
      setStockImportingId(null);
    }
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
  const defaultTextSizeLabel = formatFontSizeScale(textPxToScale(TEXT_DESIGN_PX_DEFAULT));

  return (
    <aside className="zrjd-panel zrjd-library">
      <div className="zrjd-library-rail" role="tablist" aria-label={tt('素材与工具分类', 'Library Categories')}>
        {tabs.map((t) => {
          const Icon = t.icon;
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
              <Icon size={16} />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      <div className="zrjd-library-content">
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
          {tab === 'media' && (
            <div className="zrjd-lib-section">
              <div className="zrjd-chip-group" style={{ marginBottom: 4 }}>
                <button
                  type="button"
                  className={`zrjd-chip ${mediaViewMode === 'local' ? 'active' : ''}`}
                  style={{ fontSize: 11, padding: '3px 9px' }}
                  onClick={() => setMediaViewMode('local')}
                >
                  {tt('我的素材', 'My Media')}
                </button>
                <button
                  type="button"
                  className={`zrjd-chip ${mediaViewMode === 'stock' ? 'active' : ''}`}
                  data-stock-media-tab="true"
                  style={{ fontSize: 11, padding: '3px 9px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  onClick={() => setMediaViewMode('stock')}
                >
                  <Globe size={11} />
                  {tt('免版权库', 'Stock')}
                </button>
              </div>

              {mediaViewMode === 'stock' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div
                    style={{
                      padding: 10,
                      borderRadius: 7,
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {(
                        [
                          { id: 'pexels', label: 'Pexels' },
                          { id: 'pixabay', label: 'Pixabay' },
                          { id: 'freesound', label: 'Freesound' },
                        ] as const
                      ).map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className={`zrjd-chip ${stockProvider === p.id ? 'active' : ''}`}
                          style={{ fontSize: 10.5, padding: '2px 8px' }}
                          onClick={() => {
                            setStockProvider(p.id);
                            if (p.id === 'freesound') setStockKind('audio');
                            else if (stockKind === 'audio') setStockKind('video');
                          }}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>

                    <div style={{ display: 'flex', gap: 6 }}>
                      <select
                        className="zrjd-select zrjd-select-sm"
                        style={{ width: 88, height: 28, fontSize: 11 }}
                        value={stockKind}
                        aria-label={tt('免版权素材类型', 'Stock media type')}
                        onChange={(e) => setStockKind(e.target.value as 'video' | 'image' | 'audio')}
                      >
                        <option value="video">{tt('视频', 'Video')}</option>
                        <option value="image">{tt('图片', 'Image')}</option>
                        <option value="audio">{tt('音频', 'Audio')}</option>
                      </select>
                      <input
                        type="text"
                        className="zrjd-input zrjd-input-sm"
                        placeholder={tt('输入英文或中文关键词搜索…', 'Search stock footage, photos, audio…')}
                        value={stockQuery}
                        onChange={(e) => setStockQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleStockSearch();
                        }}
                      />
                      <button
                        type="button"
                        className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                        style={{ height: 28 }}
                        disabled={stockLoading}
                        onClick={() => void handleStockSearch()}
                      >
                        <Search size={12} />
                        {stockLoading ? tt('搜索中', 'Searching') : tt('检索', 'Search')}
                      </button>
                    </div>

                    {stockReason && (
                      <div className="zrjd-warn-hint" style={{ margin: 0 }}>
                        {stockReason}
                      </div>
                    )}
                  </div>

                  {stockItems.length === 0 && !stockReason ? (
                    <div className="zrjd-empty-hint">
                      {tt(
                        '免版权库为可选联网增强功能；在「偏好设置 → 内置 AI 助手」配置密钥后可在此检索免费素材。未配置或离线时，本地素材库完全不受影响。',
                        'Optional online stock search (Pexels / Pixabay / Freesound). Configure a key in Settings → AI Assistant; local media always works offline.',
                      )}
                    </div>
                  ) : (
                    <div className="zrjd-asset-list">
                      {stockItems.map((item) => {
                        const busy = stockImportingId === item.id;
                        return (
                          <div key={item.id} className="zrjd-asset-card">
                            <div className="zrjd-asset-icon">
                              {item.kind === 'audio' ? (
                                <Music size={16} />
                              ) : item.kind === 'image' ? (
                                <ImageIcon size={16} />
                              ) : (
                                <Film size={16} />
                              )}
                            </div>
                            <div className="zrjd-asset-meta">
                              <div className="zrjd-asset-name" title={item.title}>
                                {item.title}
                              </div>
                              <div className="zrjd-asset-sub">
                                {item.provider}
                                {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
                                {item.durationSec ? ` · ${Math.round(item.durationSec)}s` : ''}
                                {item.author ? ` · ${item.author}` : ''}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="zrjd-btn zrjd-btn-sm"
                              style={{ height: 24, padding: '0 7px', fontSize: 10.5 }}
                              disabled={disabled || busy || !projectId}
                              onClick={() => void handleStockImport(item, false)}
                              title={tt('下载并加入素材库', 'Import to Media Pool')}
                            >
                              {busy ? tt('导入中', 'Importing') : tt('入库', 'Import')}
                            </button>
                            <button
                              type="button"
                              className="zrjd-icon-btn zrjd-add-btn"
                              disabled={disabled || busy || !projectId}
                              onClick={() => void handleStockImport(item, true)}
                              title={tt('下载并添加到时间线', 'Import and Add to Timeline')}
                            >
                              <Plus size={14} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <>
              {watchDrawerOpen && (
                <div
                  style={{
                    padding: 10,
                    borderRadius: 7,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    marginBottom: 6,
                  }}
                >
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
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 4,
                            padding: '6px 8px',
                            borderRadius: 6,
                            border: '1px solid var(--border-subtle)',
                            fontSize: 11,
                          }}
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

              {rangeAsset && (rangeAsset.kind === 'video' || rangeAsset.kind === 'audio') && (
                <MediaSourceRangePanel
                  asset={rangeAsset}
                  fps={timeline.fps}
                  decodeBaseUrl={decodeBaseUrl}
                  decodeToken={decodeToken}
                  disabled={disabled}
                  onAddRange={async (asset, range) => {
                    if (onAddAssetRange) {
                      await onAddAssetRange(asset, range);
                    } else {
                      const itemType = asset.kind === 'audio' ? 'audio' : asset.kind;
                      await onAddAuthoredItem({
                        type: itemType,
                        assetId: asset.id,
                        startFrame: playheadFrame,
                        srcInFrame: range.srcInFrame,
                        durationInFrames: range.durationInFrames,
                      });
                    }
                  }}
                  onClose={() => setRangeAssetId(null)}
                />
              )}

              {assets.length === 0 ? (
                <div className="zrjd-empty-hint">
                  {tt(
                    '点击上方“导入”或“导入文件夹”添加视频、图片、动图、矢量图或音频素材',
                    'Click "Import" or "Import Folder" above to add video, image, GIF, SVG, or audio files',
                  )}
                </div>
              ) : (
                <div className="zrjd-asset-list">
                  {assets.map((asset) => {
                    const isRangeOpen = rangeAssetId === asset.id;
                    const isSelectedAsset = selectedAssetId === asset.id;
                    const canPreTrim = asset.kind === 'video' || asset.kind === 'audio';
                    return (
                      <div
                        key={asset.id}
                        className={`zrjd-asset-card${isSelectedAsset ? ' is-selected' : ''}`}
                        style={{
                          borderColor: isRangeOpen || isSelectedAsset ? 'var(--accent)' : undefined,
                          cursor: 'pointer',
                        }}
                        draggable={!disabled}
                        onClick={() => {
                          onSelectAsset?.(asset);
                          if (canPreTrim) {
                            setRangeAssetId((prev) => (prev === asset.id ? null : asset.id));
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          onSelectAsset?.(asset);
                          setAssetMenu({ x: e.clientX, y: e.clientY, asset });
                        }}
                        onDragStart={(e) => {
                          if (disabled) {
                            e.preventDefault();
                            return;
                          }
                          const payload = JSON.stringify({
                            assetId: asset.id,
                            kind: asset.kind,
                            name: asset.name,
                          });
                          e.dataTransfer.effectAllowed = 'copy';
                          e.dataTransfer.setData('application/x-zrjd-asset', payload);
                          e.dataTransfer.setData('text/plain', payload);
                        }}
                      >
                        <div className="zrjd-asset-icon">
                          {asset.kind === 'audio' ? (
                            <Music size={16} />
                          ) : asset.kind === 'image' || asset.kind === 'svg' ? (
                            <ImageIcon size={16} />
                          ) : (
                            <Film size={16} />
                          )}
                        </div>
                        <div className="zrjd-asset-meta">
                          <div className="zrjd-asset-name" title={asset.src}>
                            {asset.name}
                          </div>
                          <div className="zrjd-asset-sub">
                            {mediaKindLabel(asset.kind)}
                            {asset.width && asset.height ? ` · ${asset.width}×${asset.height}` : ''}
                            {asset.durationInFrames > 0
                              ? ` · ${formatShortTime(asset.durationInFrames / (asset.fps || timeline.fps))}`
                              : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="zrjd-icon-btn"
                          disabled={disabled || !selectedItem}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleReplaceInPlaceAction(asset);
                          }}
                          title={
                            selectedItem
                              ? tt('原地替换选中片段（保留位置与特效）', 'In-Place Replace Selected Clip')
                              : tt('先在时间线选中片段后再原地替换', 'Select a timeline clip to replace in-place')
                          }
                          aria-label={tt('原地替换选中片段', 'In-Place Replace Selected Clip')}
                        >
                          <RefreshCw size={13} />
                        </button>
                        <button
                          className="zrjd-icon-btn zrjd-add-btn"
                          disabled={disabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            void onAddAssetToTimeline(asset);
                          }}
                          title={tt('添加到时间线', 'Add to Timeline')}
                        >
                          <Plus size={14} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Quick Solid / Gradient Backdrop Creator */}
              <div
                style={{
                  marginTop: 6,
                  padding: 10,
                  borderRadius: 7,
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <Palette size={13} color="var(--accent)" />
                    {tt('添加纯色 / 渐变底图', 'Quick Solid / Gradient')}
                  </span>
                  <div className="zrjd-chip-group">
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
                  </div>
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
                      <select
                        className="zrjd-select zrjd-select-sm"
                        style={{ width: 62, height: 24, padding: '0 4px', fontSize: 11 }}
                        value={String(gradAngle)}
                        aria-label={tt('渐变角度', 'Gradient angle')}
                        onChange={(e) => setGradAngle(Number(e.target.value))}
                      >
                        <option value="0">0°</option>
                        <option value="45">45°</option>
                        <option value="90">90°</option>
                        <option value="135">135°</option>
                        <option value="180">180°</option>
                      </select>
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
                </>
              )}
            </div>
          )}

          {tab === 'sfx' && (
            <div className="zrjd-lib-section">
              <div className="zrjd-chip-group">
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
              </div>

              <div className="zrjd-asset-list">
                {filteredAudio.map((entry) => {
                  const isPlaying = playingAudioId === entry.id;
                  const title = locale === 'en' ? entry.labelEn : entry.labelZh;
                  return (
                    <div
                      key={entry.id}
                      className="zrjd-asset-card"
                      draggable={!disabled}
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
                        e.dataTransfer.effectAllowed = 'copy';
                        e.dataTransfer.setData('application/x-zrjd-asset', payload);
                        e.dataTransfer.setData('text/plain', payload);
                      }}
                    >
                      <button
                        type="button"
                        className="zrjd-mini-btn"
                        onClick={() => handleToggleAudition(entry)}
                        title={isPlaying ? tt('停止试听', 'Stop preview') : tt('试听音频', 'Audition')}
                        aria-label={isPlaying ? tt('停止试听', 'Stop preview') : tt('试听音频', 'Audition')}
                      >
                        {isPlaying ? <Pause size={13} color="var(--accent)" /> : <Play size={13} />}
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
                            assetId: entry.id,
                            name: title,
                            startFrame: playheadFrame,
                          })
                        }
                        title={tt('添加到播放头', 'Add at playhead')}
                      >
                        <Plus size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {tab === 'fx' && (
            <div className="zrjd-lib-section">
              {!selectedItem && (
                <div className="zrjd-warn-hint">
                  {tt(
                    '请先在时间线选中一个画面片段，再点击添加特效或调色风格',
                    'Select a visual clip on the timeline first to apply an effect or color look',
                  )}
                </div>
              )}
              <div className="zrjd-group-title">
                <Sparkles size={13} />{' '}
                {tt('内置特效 ({count})', 'Built-in Effects ({count})', {
                  count: FX_ORDER.length,
                })}
              </div>
              <div className="zrjd-card-grid">
                {FX_ORDER.map((id) => FX_CATALOG[id]!)
                  .filter((fx) => {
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
                  })
                  .map((fx) => {
                    const name = tCatalog(fx.name, locale);
                    const desc = tCatalog(fx.desc, locale);
                    return (
                      <button
                        key={fx.id}
                        className="zrjd-lib-item-btn"
                        disabled={disabled || !selectedItem}
                        onClick={() => void onApplyEffect(fx.id)}
                        title={desc}
                      >
                        <span className="zrjd-lib-item-name">{name}</span>
                        <span className="zrjd-lib-item-desc">{desc}</span>
                      </button>
                    );
                  })}
              </div>

              <div className="zrjd-group-title">
                <Palette size={13} />{' '}
                {tt('胶片调色风格 ({count})', 'Film Looks & Grading ({count})', {
                  count: LUT_ORDER.length,
                })}
              </div>
              <div className="zrjd-card-grid">
                {LUT_ORDER.map((id) => LUT_CATALOG[id]!)
                  .filter((lut) => {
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
                  })
                  .map((lut) => {
                    const name = tCatalog(lut.name, locale);
                    const desc = tCatalog(lut.desc, locale);
                    return (
                      <button
                        key={lut.id}
                        className="zrjd-lib-item-btn"
                        disabled={disabled || !selectedItem}
                        onClick={() => void onApplyEffect(lut.id)}
                        title={desc}
                      >
                        <span className="zrjd-lib-item-name">{name}</span>
                        <span className="zrjd-lib-item-desc">{desc}</span>
                      </button>
                    );
                  })}
              </div>
            </div>
          )}

          {tab === 'transitions' && (
            <div className="zrjd-lib-section">
              <div className="zrjd-warn-hint">
                {tt(
                  '选中同轨道相邻的前一段画面后，点击转场即可自动添加到衔接处（默认约 0.5 秒）',
                  'Select the preceding clip on the same track, then click a transition to connect adjacent clips (0.5s default)',
                )}
              </div>
              <div className="zrjd-group-title">
                {tt('画面转场 ({count})', 'Visual Transitions ({count})', {
                  count: TRANSITION_ORDER.length,
                })}
              </div>
              <div className="zrjd-card-grid">
                {TRANSITION_ORDER.filter((t) => {
                  if (!q) return true;
                  const zhLabel = TRANSITION_LABELS[t];
                  const enLabel = tCatalog(zhLabel, 'en').toLowerCase();
                  return (
                    t.includes(q) ||
                    zhLabel.toLowerCase().includes(q) ||
                    enLabel.includes(q)
                  );
                }).map((t) => (
                  <button
                    key={t}
                    className="zrjd-lib-item-btn"
                    disabled={disabled || !selectedItem}
                    onClick={() => void onApplyTransition(t)}
                  >
                    <span className="zrjd-lib-item-name">
                      {tCatalog(TRANSITION_LABELS[t], locale)}
                    </span>
                    <span className="zrjd-lib-item-desc">
                      {tt('点击添加到相邻片段之间', 'Add between adjacent clips')}
                    </span>
                  </button>
                ))}
              </div>
              <div className="zrjd-group-title">{tt('声音过渡', 'Audio Transitions')}</div>
              <div className="zrjd-card-grid">
                {AUDIO_TRANSITION_ORDER.map((t) => (
                  <button
                    key={t}
                    className="zrjd-lib-item-btn"
                    disabled={disabled || !selectedItem}
                    onClick={() => void onApplyTransition(t)}
                  >
                    <span className="zrjd-lib-item-name">
                      {tCatalog(TRANSITION_LABELS[t], locale)}
                    </span>
                    <span className="zrjd-lib-item-desc">
                      {tt('让两段声音自然渐弱渐强衔接', 'Smooth volume crossfade between audio clips')}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {tab === 'authoring' && (
            <div className="zrjd-lib-section">
              <div className="zrjd-group-title">
                <Type size={13} />{' '}
                {tt('文字样式预设 ({count})', 'Text Style Presets ({count})', {
                  count: TEXT_STYLE_PRESETS.length,
                })}
              </div>
              <div className="zrjd-card-grid">
                {TEXT_STYLE_PRESETS.filter((preset) => {
                  if (!q) return true;
                  const enLabel = tCatalog(preset.label, 'en').toLowerCase();
                  return (
                    preset.label.toLowerCase().includes(q) ||
                    enLabel.includes(q) ||
                    preset.id.includes(q)
                  );
                }).map((preset) => {
                  const presetName = tCatalog(preset.label, locale);
                  return (
                    <button
                      key={preset.id}
                      className="zrjd-lib-item-btn"
                      disabled={disabled}
                      onClick={() =>
                        void onAddAuthoredItem({
                          type: 'text',
                          startFrame: playheadFrame,
                          durationInFrames: timeline.fps * 4,
                          text: tt(`示例标题 (${presetName})`, `Sample Title (${presetName})`),
                          fontSize: TEXT_DESIGN_PX_DEFAULT,
                          textStylePreset: preset.id,
                        })
                      }
                    >
                      <span className="zrjd-lib-item-name">{presetName}</span>
                      <span className="zrjd-lib-item-desc">
                        {tt('默认字号 {size} · 添加到播放头', 'Size {size} · Add at playhead', {
                          size: defaultTextSizeLabel,
                        })}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="zrjd-group-title">
                <Palette size={13} />{' '}
                {tt('纸张与纯色底板 ({count})', 'Paper & Solid Backdrops ({count})', {
                  count: PAPER_BACKGROUND_PRESETS.length + 1,
                })}
              </div>
              <div className="zrjd-card-grid">
                {PAPER_BACKGROUND_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    className="zrjd-lib-item-btn"
                    disabled={disabled}
                    onClick={() =>
                      void onAddAuthoredItem({
                        type: 'solid',
                        track: targetVideoTrack,
                        startFrame: playheadFrame,
                        durationInFrames: timeline.fps * 5,
                        paperPreset: p.id,
                        name: tCatalog(p.label, locale),
                      })
                    }
                  >
                    <span className="zrjd-lib-item-name">{tCatalog(p.label, locale)}</span>
                    <span className="zrjd-lib-item-desc">{paperPresetDesc(p.id)}</span>
                  </button>
                ))}
                <button
                  className="zrjd-lib-item-btn"
                  disabled={disabled}
                  onClick={() =>
                    void onAddAuthoredItem({
                      type: 'solid',
                      track: targetVideoTrack,
                      startFrame: playheadFrame,
                      durationInFrames: timeline.fps * 5,
                      color: '#181a1f',
                      paperPreset: 'none',
                      name: tt('纯色底板', 'Solid Backdrop'),
                    })
                  }
                >
                  <span className="zrjd-lib-item-name">{tt('纯色背景板', 'Solid Backdrop')}</span>
                  <span className="zrjd-lib-item-desc">
                    {tt('简洁纯色画面衬底', 'Clean solid-color backdrop')}
                  </span>
                </button>
              </div>

              <div className="zrjd-group-title">
                <Shapes size={13} />{' '}
                {tt('矢量标注图形 ({count})', 'Shapes & Arrows ({count})', {
                  count: VECTOR_SHAPE_KINDS.length,
                })}
              </div>
              <div className="zrjd-card-grid">
                {VECTOR_SHAPE_KINDS.map((s) => (
                  <button
                    key={s.id}
                    className="zrjd-lib-item-btn"
                    disabled={disabled}
                    onClick={() =>
                      void onAddAuthoredItem({
                        type: 'shape',
                        startFrame: playheadFrame,
                        durationInFrames: timeline.fps * 4,
                        shapeKind: s.id,
                        name: tCatalog(s.label, locale),
                      })
                    }
                  >
                    <span className="zrjd-lib-item-name">{tCatalog(s.label, locale)}</span>
                    <span className="zrjd-lib-item-desc">{vectorShapeDesc(s.id)}</span>
                  </button>
                ))}
              </div>

              <div className="zrjd-group-title">
                <Camera size={13} /> {tt('虚拟镜头 & 马赛克', 'Virtual Camera & Mosaic')}
              </div>
              <div className="zrjd-card-grid">
                {CAMERA_PRESET_ORDER.map((cid) => {
                  const preset = CAMERA_PRESETS[cid]!;
                  const label = tCatalog(preset.label, locale);
                  const desc = tCatalog(preset.description, locale);
                  return (
                    <button
                      key={cid}
                      className="zrjd-lib-item-btn"
                      disabled={disabled}
                      onClick={() =>
                        void onAddAuthoredItem({
                          type: 'camera',
                          startFrame: playheadFrame,
                          durationInFrames: timeline.fps * 5,
                          cameraPreset: cid,
                          cameraScope: 'all-below',
                          name: tt(`镜头: ${label}`, `Camera: ${label}`),
                        })
                      }
                    >
                      <span className="zrjd-lib-item-name">{label}</span>
                      <span className="zrjd-lib-item-desc">{desc}</span>
                    </button>
                  );
                })}
                <button
                  className="zrjd-lib-item-btn"
                  disabled={disabled}
                  onClick={() =>
                    void onAddAuthoredItem({
                      type: 'mosaic',
                      startFrame: playheadFrame,
                      durationInFrames: timeline.fps * 3,
                      name: tt('局部马赛克遮挡', 'Local Mosaic Blur'),
                    })
                  }
                >
                  <span className="zrjd-lib-item-name">
                    {tt('局部马赛克遮挡', 'Local Mosaic Blur')}
                  </span>
                  <span className="zrjd-lib-item-desc">
                    {tt('为画面指定区域添加打码遮挡', 'Mask a selected region with mosaic blur')}
                  </span>
                </button>
              </div>
            </div>
          )}

          {tab === 'explainers' && (
            <div className="zrjd-lib-section">
              <div className="zrjd-group-title">
                <Sparkles size={13} /> {tt('10 大科普动效套件', '10 Explainer Kits')}
              </div>
              <div className="zrjd-explainer-list">
                {EXPLAINER_TEMPLATE_CATALOG.filter((t) => {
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
                }).map((tpl) => (
                  <div key={tpl.id} className="zrjd-explainer-card">
                    <div className="zrjd-explainer-title">{tCatalog(tpl.name, locale)}</div>
                    <div className="zrjd-explainer-desc">{tCatalog(tpl.description, locale)}</div>
                    <button
                      className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
                      disabled={disabled}
                      onClick={() =>
                        void onAddAuthoredItem({
                          type: 'motion-graphic',
                          templateId: tpl.id,
                          startFrame: playheadFrame,
                          durationInFrames: tpl.durationInFrames,
                          name: tCatalog(tpl.name, locale),
                        })
                      }
                    >
                      <Plus size={13} />
                      {tt('插入到播放头', 'Insert at Playhead')}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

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
                  captionTracks={captionTracks.length > 0 ? captionTracks : ['C1']}
                  onChangeTrackId={setActiveCaptionTrackId}
                  searchQuery={search}
                  playheadFrame={playheadFrame}
                  isPlaying={isPlaying}
                  disabled={disabled}
                  selectedCueId={selectedCueId}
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
                    {CAPTION_STYLES.map((st) => {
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
                    })}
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
                      void onUpdateCaptions({
                        action: 'import_srt',
                        captionTrackId: effectiveCaptionTrackId,
                        json: JSON.stringify({ srt: srtText }),
                      });
                      setSrtText('');
                    }}
                  >
                    {tt('导入字幕并开启', 'Import & Enable Captions')}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right-click context menu for media pool items */}
      {assetMenu && (
        <div
          className="zrjd-context-menu"
          style={{
            position: 'fixed',
            left: Math.min(assetMenu.x, window.innerWidth - 210),
            top: Math.min(assetMenu.y, window.innerHeight - 180),
            zIndex: 2500,
            minWidth: 190,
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
          {(assetMenu.asset.kind === 'video' || assetMenu.asset.kind === 'audio') && (
            <button
              type="button"
              className="zrjd-ctx-item"
              onClick={() => {
                setRangeAssetId(assetMenu.asset.id);
                setAssetMenu(null);
              }}
            >
              <Play size={13} />
              <span>{tt('预剪选段 (I / O)', 'Pre-Trim Range (I / O)')}</span>
            </button>
          )}
          <button
            type="button"
            className="zrjd-ctx-item"
            disabled={disabled}
            onClick={() => {
              const target = assetMenu.asset;
              setAssetMenu(null);
              void onAddAssetToTimeline(target);
            }}
          >
            <Plus size={13} />
            <span>{tt('添加到播放头', 'Add at Playhead')}</span>
          </button>
          <button
            type="button"
            className="zrjd-ctx-item"
            disabled={disabled || !selectedItem}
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
                void handleRemoveAssetAction(target);
              }}
            >
              <Trash2 size={13} />
              <span>{tt('从媒体库移除', 'Remove from Media Pool')}</span>
            </button>
          )}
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
}
