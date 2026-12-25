import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Music, Pause, Play, Plus } from 'lucide-react';
import type { TrackId } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { setActiveDraggedAssetKind } from '../timeline/timelineUtils';
import { PillSelect, type PillSelectOption } from '../ui/PillSelect';
import { SegmentedTabsContainer } from '../ui/SegmentedTabs';
import {
  buildBundledAudioAuditionUrl,
  filterBundledAudio,
  type AudioCategory,
  type BundledAudioEntry,
} from './bundledAudioCatalog';

export interface SfxTabProps {
  bundledAudio: readonly BundledAudioEntry[];
  searchQuery: string;
  disabled: boolean;
  isPlaying: boolean;
  decodeBaseUrl?: string;
  decodeToken?: string;
  targetAudioTrack: TrackId;
  audioTrackOptions: PillSelectOption[];
  shortTrackName: (tid: TrackId) => string;
  onTargetTrackSelect: (kind: 'video' | 'audio', val: string) => void;
  getPlayheadFrame: () => number;
  onAddAuthoredItem: (entry: Record<string, unknown>) => Promise<void>;
  onOpenContextMenu: (info: {
    x: number;
    y: number;
    entry: BundledAudioEntry;
    title: string;
  }) => void;
  onToast?: (msg: string) => void;
}

export const SfxTab = memo(function SfxTab({
  bundledAudio,
  searchQuery,
  disabled,
  isPlaying,
  decodeBaseUrl,
  decodeToken,
  targetAudioTrack,
  audioTrackOptions,
  shortTrackName,
  onTargetTrackSelect,
  getPlayheadFrame,
  onAddAuthoredItem,
  onOpenContextMenu,
  onToast,
}: SfxTabProps) {
  const { locale, tt } = useT();
  const [audioCat, setAudioCat] = useState<AudioCategory>('all');
  const [playingAudioId, setPlayingAudioId] = useState<string | null>(null);
  const auditionAudioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    return () => {
      auditionAudioRef.current?.pause();
      auditionAudioRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (isPlaying) {
      auditionAudioRef.current?.pause();
      if (playingAudioId !== null) setPlayingAudioId(null);
    }
  }, [isPlaying, playingAudioId]);

  const filteredAudio = useMemo(
    () => filterBundledAudio(bundledAudio, audioCat, searchQuery),
    [bundledAudio, audioCat, searchQuery],
  );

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
    auditionAudioRef.current.src = buildBundledAudioAuditionUrl(entry, decodeBaseUrl, decodeToken);
    auditionAudioRef.current.currentTime = 0;
    setPlayingAudioId(entry.id);
    void auditionAudioRef.current.play().catch(() => {
      setPlayingAudioId(null);
    });
  };

  return (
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
          onChange={(val) => onTargetTrackSelect('audio', val)}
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
                  onOpenContextMenu({ x: e.clientX, y: e.clientY, entry, title });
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
  );
});
