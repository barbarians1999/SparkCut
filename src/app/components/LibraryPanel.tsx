import { memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  Cpu,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Type,
} from 'lucide-react';
import type { MediaAsset, TimelineDoc, TimelineItem, TrackId } from '../../core/types';
import { useT } from '../i18n/locale';
import { getPlayheadFrame as getStorePlayheadFrame } from '../renderer/playheadStore';
import type { DirectoryWatchRule, LibraryPanelWatchProps, WatchImportEvent } from '../types';
import { TEXT_DESIGN_PX_DEFAULT } from '../utils/fontSizeScale';
import { deleteUserTextStyle, type SavedTextStyleItem } from '../utils/savedTextStyles';
import { MediaCleanupModal } from './MediaCleanupModal';
import { AuthoringTab } from './library/AuthoringTab';
import {
  FALLBACK_BUNDLED_AUDIO,
  mapBundledAudioList,
  type BundledAudioEntry,
} from './library/bundledAudioCatalog';
import { CaptionsTab } from './library/CaptionsTab';
import { ExplainersTab } from './library/ExplainersTab';
import { FxTab } from './library/FxTab';
import { MediaTab } from './library/MediaTab';
import { SfxTab } from './library/SfxTab';
import type { UpdateCaptionsResult } from './library/SubtitleListPanel';
import { TransitionsTab } from './library/TransitionsTab';
import { trackKindOfTimeline } from './timeline/timelineUtils';
import { ModalShell } from './ui/ModalShell';
import type { PillSelectOption } from './ui/PillSelect';
import { SegmentedTabsContainer, SlideTabPanel } from './ui/SegmentedTabs';

export type LibraryTab =
  | 'media'
  | 'sfx'
  | 'fx'
  | 'transitions'
  | 'authoring'
  | 'explainers'
  | 'captions';

export interface LibraryPanelProps extends LibraryPanelWatchProps {
  mediaPool: Record<string, MediaAsset>;
  timeline: TimelineDoc;
  selectedItem: TimelineItem | null;
  playheadFrame?: number;
  playheadFrameRef?: MutableRefObject<number>;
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
  onSaveItemTranscript?: (itemId: string, words: NonNullable<TimelineItem['transcript']>) => Promise<void>;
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

const CREATE_VIDEO_TRACK_VAL = '__create_video__';
const CREATE_AUDIO_TRACK_VAL = '__create_audio__';

function isExternalFileDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types);
  if (!types.includes('Files')) return false;
  if (types.includes('application/x-zrjd-asset') || types.includes('application/x-zrjd-effect')) {
    return false;
  }
  return true;
}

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
  onSaveItemTranscript,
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
  const { tt } = useT();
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

  const getPlayheadFrame = useCallback(
    () =>
      playheadFrame !== undefined
        ? playheadFrame
        : (playheadFrameRef?.current ?? getStorePlayheadFrame()),
    [playheadFrame, playheadFrameRef],
  );

  const [captionViewMode, setCaptionViewMode] = useState<'list' | 'style'>('list');
  const [search, setSearch] = useState('');
  const [bundledAudio, setBundledAudio] = useState<readonly BundledAudioEntry[]>(FALLBACK_BUNDLED_AUDIO);
  const [internalCleanupOpen, setInternalCleanupOpen] = useState(false);
  const [localImporting, setLocalImporting] = useState(false);
  const [assetMenu, setAssetMenu] = useState<{ x: number; y: number; asset: MediaAsset } | null>(null);
  const [sfxMenu, setSfxMenu] = useState<{
    x: number;
    y: number;
    entry: BundledAudioEntry;
    title: string;
  } | null>(null);
  const [textStyleMenu, setTextStyleMenu] = useState<{
    x: number;
    y: number;
    item: SavedTextStyleItem;
  } | null>(null);
  const [renameStyleRequest, setRenameStyleRequest] = useState<{
    id: string;
    name: string;
    seq: number;
  } | null>(null);
  const [confirmRemoveAsset, setConfirmRemoveAsset] = useState<MediaAsset | null>(null);
  const [watchDrawerOpen, setWatchDrawerOpen] = useState(false);
  const [localWatchRules, setLocalWatchRules] = useState<DirectoryWatchRule[]>([]);
  const [watchBusy, setWatchBusy] = useState(false);
  const isImporting = importing || localImporting;

  const osDragDepthRef = useRef(0);
  const [osFileDragOver, setOsFileDragOver] = useState(false);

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
    const api = window.zrjdApi;
    if (typeof api?.listBundledAudio !== 'function') return;
    let alive = true;
    void api
      .listBundledAudio()
      .then((list) => {
        if (!alive || !Array.isArray(list) || list.length === 0) return;
        setBundledAudio(mapBundledAudioList(list));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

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

  const handleReplaceInPlaceAction = useCallback(
    async (asset: MediaAsset) => {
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
    },
    [selectedItem, isCompatibleReplaceTarget, onToast, tt, onReplaceClipInPlace, projectId, onRefreshProject],
  );

  const handleCardReplaceInPlace = useCallback(
    (asset: MediaAsset) => {
      void handleReplaceInPlaceAction(asset);
    },
    [handleReplaceInPlaceAction],
  );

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
    const api = window.zrjdApi;
    setLocalImporting(true);
    try {
      if (projectId && typeof api?.importFolderDialog === 'function') {
        const res = await api.importFolderDialog(projectId);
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

  const handleForceProxyAction = async (asset: MediaAsset) => {
    if (onForceProxy) {
      await onForceProxy(asset);
      return;
    }
    const api = window.zrjdApi;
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

  const commitWatchRules = useCallback(
    async (nextAllRules: DirectoryWatchRule[]) => {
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
    },
    [onToast, onUpdateWatchRules],
  );

  const handleAddWatchFolder = useCallback(async () => {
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
  }, [activeWatchRules, commitWatchRules, onToast, projectId, tt, watchBusy]);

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
              <MediaTab
                mediaPool={mediaPool}
                fps={timeline.fps}
                searchQuery={search}
                disabled={disabled}
                projectId={projectId}
                decodeBaseUrl={decodeBaseUrl}
                decodeToken={decodeToken}
                selectedAssetId={selectedAssetId}
                usedAssetIds={usedAssetIds}
                usedAssetSrcs={usedAssetSrcs}
                targetVideoTrack={targetVideoTrack}
                targetAudioTrack={targetAudioTrack}
                videoTrackOptions={videoTrackOptions}
                audioTrackOptions={audioTrackOptions}
                shortTrackName={shortTrackName}
                onTargetTrackSelect={handleTargetTrackSelect}
                watchDrawerOpen={watchDrawerOpen}
                watchBusy={watchBusy}
                projectWatchRules={projectWatchRules}
                activeWatchRules={activeWatchRules}
                onAddWatchFolder={() => void handleAddWatchFolder()}
                onCommitWatchRules={commitWatchRules}
                canReplaceTarget={isCompatibleReplaceTarget}
                onCardClick={handleCardClick}
                onCardContextMenu={handleCardContextMenu}
                onCardAddToTimeline={handleCardAddToTimeline}
                onCardReplaceInPlace={handleCardReplaceInPlace}
                getPlayheadFrame={getPlayheadFrame}
                onAddAuthoredItem={onAddAuthoredItem}
              />
            )}

            {tab === 'sfx' && (
              <SfxTab
                bundledAudio={bundledAudio}
                searchQuery={search}
                disabled={disabled}
                isPlaying={isPlaying}
                decodeBaseUrl={decodeBaseUrl}
                decodeToken={decodeToken}
                targetAudioTrack={targetAudioTrack}
                audioTrackOptions={audioTrackOptions}
                shortTrackName={shortTrackName}
                onTargetTrackSelect={handleTargetTrackSelect}
                getPlayheadFrame={getPlayheadFrame}
                onAddAuthoredItem={onAddAuthoredItem}
                onOpenContextMenu={setSfxMenu}
                onToast={onToast}
              />
            )}

            {tab === 'fx' && (
              <FxTab
                searchQuery={search}
                disabled={disabled}
                onApplyEffect={onApplyEffect}
              />
            )}

            {tab === 'transitions' && (
              <TransitionsTab
                searchQuery={search}
                disabled={disabled}
                hasSelectedItem={Boolean(selectedItem)}
                onApplyTransition={onApplyTransition}
              />
            )}

            {tab === 'authoring' && (
              <AuthoringTab
                searchQuery={search}
                disabled={disabled}
                fps={timeline.fps}
                selectedItem={selectedItem}
                targetVideoTrack={targetVideoTrack}
                videoTrackOptions={videoTrackOptions}
                onTargetTrackSelect={handleTargetTrackSelect}
                getPlayheadFrame={getPlayheadFrame}
                onAddAuthoredItem={onAddAuthoredItem}
                onUpdateTextProps={onUpdateTextProps}
                onToast={onToast}
                onOpenTextStyleMenu={setTextStyleMenu}
                renameRequest={renameStyleRequest}
              />
            )}

            {tab === 'explainers' && (
              <ExplainersTab
                searchQuery={search}
                disabled={disabled}
                fps={timeline.fps}
                targetVideoTrack={targetVideoTrack}
                videoTrackOptions={videoTrackOptions}
                onTargetTrackSelect={handleTargetTrackSelect}
                getPlayheadFrame={getPlayheadFrame}
                onAddAuthoredItem={onAddAuthoredItem}
              />
            )}

            {tab === 'captions' && (
              <CaptionsTab
                projectId={projectId}
                timeline={timeline}
                selectedItemId={selectedItem?.id ?? null}
                searchQuery={search}
                captionViewMode={captionViewMode}
                onChangeCaptionViewMode={setCaptionViewMode}
                {...(playheadFrame !== undefined ? { playheadFrame } : {})}
                playheadFrameRef={playheadFrameRef}
                isPlaying={isPlaying}
                disabled={disabled}
                selectedCueId={selectedCueId}
                selectedCueSeq={selectedCueSeq}
                onSelectCue={onSelectCue}
                onSeekFrame={onSeekFrame}
                onUpdateCaptions={onUpdateCaptions}
                onSaveItemTranscript={onSaveItemTranscript}
                onOpenTranscriptWorkspace={onOpenTranscriptWorkspace}
                onToast={onToast}
              />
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
                  setRenameStyleRequest((prev) => ({
                    id: target.id,
                    name: target.name,
                    seq: (prev?.seq ?? 0) + 1,
                  }));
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
        <ModalShell
          ariaLabel={tt('移除素材确认', 'Confirm Remove Media')}
          onClose={() => setConfirmRemoveAsset(null)}
          modalClassName="zrjd-tl-confirm-modal"
        >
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
        </ModalShell>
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
