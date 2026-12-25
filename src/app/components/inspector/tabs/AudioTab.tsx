import { Volume2 } from 'lucide-react';
import type { TimelineDoc, TimelineItem, TrackId } from '../../../../core/types';
import { PillSelect } from '../../ui/PillSelect';
import { useT } from '../../../i18n/locale';
import type {
  InspectorSectionComponent,
  RenderAnimatableScalarRow,
  RenderScalarRow,
  SharedNumberValue,
} from '../inspectorUtils';

export interface AudioTabProps {
  timeline: TimelineDoc;
  primaryItem: TimelineItem;
  activeItems: TimelineItem[];
  isMulti: boolean;
  controlsDisabled: boolean;
  safeFps: number;
  sharedVolume: SharedNumberValue;
  sharedAudioFadeIn: SharedNumberValue;
  sharedAudioFadeOut: SharedNumberValue;
  audioTrackIds: TrackId[];
  normalizingLoudness: boolean;
  setNormalizingLoudness: (val: boolean) => void;
  commitItemPatch: (patch: Record<string, unknown>) => Promise<void>;
  onUpdateItem: (itemId: string, patch: Record<string, unknown>) => Promise<void>;
  onUpdateItemsBatch?: (updates: Array<Record<string, unknown>>) => Promise<void>;
  onToast?: (msg: string) => void;
  Section: InspectorSectionComponent;
  renderScalarRow: RenderScalarRow;
  renderAnimatableScalarRow: RenderAnimatableScalarRow;
}

export function AudioTab({
  timeline,
  primaryItem,
  activeItems,
  isMulti,
  controlsDisabled,
  safeFps,
  sharedVolume,
  sharedAudioFadeIn,
  sharedAudioFadeOut,
  audioTrackIds,
  normalizingLoudness,
  setNormalizingLoudness,
  commitItemPatch,
  onUpdateItem,
  onUpdateItemsBatch,
  onToast,
  Section,
  renderScalarRow,
  renderAnimatableScalarRow,
}: AudioTabProps) {
  const { tt } = useT();
  const audioFadeFieldIn = primaryItem.kind === 'video' ? 'audioFadeInFrames' : 'fadeInFrames';
  const audioFadeFieldOut = primaryItem.kind === 'video' ? 'audioFadeOutFrames' : 'fadeOutFrames';
  const maxAudioFadeSec = Math.max(
    0.2,
    Math.min(5, primaryItem.durationInFrames / safeFps / 2),
  );
  const hasVolumeKfs = Boolean(!isMulti && primaryItem.keyframes?.volume?.length);

  return (
    <>
      <Section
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
        {renderAnimatableScalarRow(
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
        {renderScalarRow(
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
        {renderScalarRow(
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
      </Section>

      {primaryItem.kind === 'audio' && (
        <Section title={tt('人声响起自动压低背景音', 'Auto-Duck Under Voice')}>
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
              {renderScalarRow(
                tt('自动压低幅度 (dB)', 'Ducking Amount (dB)'),
                primaryItem.duckDb ?? -14,
                -30,
                0,
                1,
                (v) => void commitItemPatch({ duckDb: v }),
                { defaultValue: -14 },
              )}
              {renderScalarRow(
                tt('渐弱进入时长 (ms)', 'Duck Attack (ms)'),
                primaryItem.duckAttackMs ?? 120,
                20,
                1000,
                20,
                (v) => void commitItemPatch({ duckAttackMs: v }),
                { defaultValue: 120 },
              )}
              {renderScalarRow(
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
        </Section>
      )}
    </>
  );
}
