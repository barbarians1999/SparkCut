import { memo, useMemo, useState } from 'react';
import { Film, Music, Palette, Plus, Trash2 } from 'lucide-react';
import type { MediaAsset, TrackId } from '../../../core/types';
import { useT } from '../../i18n/locale';
import type { DirectoryWatchRule } from '../../types';
import { PillSelect, type PillSelectOption } from '../ui/PillSelect';
import { SegmentedTabsContainer } from '../ui/SegmentedTabs';
import { MediaThumbCard } from './MediaThumbCard';

export interface MediaTabProps {
  mediaPool: Record<string, MediaAsset>;
  fps: number;
  searchQuery: string;
  disabled: boolean;
  projectId?: string;
  decodeBaseUrl?: string;
  decodeToken?: string;
  selectedAssetId?: string | null;
  usedAssetIds: ReadonlySet<string>;
  usedAssetSrcs: ReadonlySet<string>;
  targetVideoTrack: TrackId;
  targetAudioTrack: TrackId;
  videoTrackOptions: PillSelectOption[];
  audioTrackOptions: PillSelectOption[];
  shortTrackName: (tid: TrackId) => string;
  onTargetTrackSelect: (kind: 'video' | 'audio', val: string) => void;
  watchDrawerOpen: boolean;
  watchBusy: boolean;
  projectWatchRules: DirectoryWatchRule[];
  activeWatchRules: DirectoryWatchRule[];
  onAddWatchFolder: () => void;
  onCommitWatchRules: (nextAllRules: DirectoryWatchRule[]) => Promise<void>;
  canReplaceTarget: (asset: MediaAsset) => boolean;
  onCardClick: (asset: MediaAsset) => void;
  onCardContextMenu: (e: React.MouseEvent, asset: MediaAsset) => void;
  onCardAddToTimeline: (asset: MediaAsset) => void;
  onCardReplaceInPlace: (asset: MediaAsset) => void;
  getPlayheadFrame: () => number;
  onAddAuthoredItem: (entry: Record<string, unknown>) => Promise<void>;
}

export const MediaTab = memo(function MediaTab({
  mediaPool,
  fps,
  searchQuery,
  disabled,
  projectId,
  decodeBaseUrl,
  decodeToken,
  selectedAssetId,
  usedAssetIds,
  usedAssetSrcs,
  targetVideoTrack,
  targetAudioTrack,
  videoTrackOptions,
  audioTrackOptions,
  shortTrackName,
  onTargetTrackSelect,
  watchDrawerOpen,
  watchBusy,
  projectWatchRules,
  activeWatchRules,
  onAddWatchFolder,
  onCommitWatchRules,
  canReplaceTarget,
  onCardClick,
  onCardContextMenu,
  onCardAddToTimeline,
  onCardReplaceInPlace,
  getPlayheadFrame,
  onAddAuthoredItem,
}: MediaTabProps) {
  const { locale, tt } = useT();
  const q = searchQuery.trim().toLowerCase();

  // Quick solid/gradient backdrop creator state
  const [solidMode, setSolidMode] = useState<'solid' | 'gradient'>('solid');
  const [solidColor, setSolidColor] = useState('#181a1f');
  const [gradColorA, setGradColorA] = useState('#1e293b');
  const [gradColorB, setGradColorB] = useState('#0f172a');
  const [gradAngle, setGradAngle] = useState(135);

  const assets = useMemo(() => {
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
    const all = Object.values(mediaPool);
    if (!q) return all;
    return all.filter((a) => {
      const kindText = mediaKindLabel(a.kind).toLowerCase();
      return (
        a.name.toLowerCase().includes(q) ||
        a.kind.toLowerCase().includes(q) ||
        kindText.includes(q)
      );
    });
  }, [mediaPool, q, locale, tt]);

  const handleAddSolidBackdrop = () => {
    if (solidMode === 'gradient') {
      void onAddAuthoredItem({
        type: 'solid',
        track: targetVideoTrack,
        startFrame: getPlayheadFrame(),
        durationInFrames: fps * 5,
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
        durationInFrames: fps * 5,
        paperPreset: 'none',
        color: solidColor,
        name: tt('纯色底图', 'Solid Backdrop'),
      });
    }
  };

  return (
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
            onChange={(val) => onTargetTrackSelect('video', val)}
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
            onChange={(val) => onTargetTrackSelect('audio', val)}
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
              onClick={onAddWatchFolder}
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
                <div key={rule.id} className="zrjd-lib-rule-row">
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
                        void onCommitWatchRules(activeWatchRules.filter((r) => r.id !== rule.id))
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
                          void onCommitWatchRules(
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
                          void onCommitWatchRules(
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
                fps={fps}
                isSelected={isSelectedAsset}
                isUsed={usedAssetIds.has(asset.id) || usedAssetSrcs.has(asset.src)}
                canReplaceSelected={canReplaceTarget(asset)}
                disabled={disabled}
                targetTrackName={shortTrackName(
                  asset.kind === 'audio' ? targetAudioTrack : targetVideoTrack,
                )}
                decodeBaseUrl={decodeBaseUrl}
                decodeToken={decodeToken}
                onClick={onCardClick}
                onContextMenu={onCardContextMenu}
                onAddToTimeline={onCardAddToTimeline}
                onReplaceInPlace={onCardReplaceInPlace}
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
  );
});
