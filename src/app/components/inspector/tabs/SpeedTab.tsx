import { useEffect, useState } from 'react';
import type { TimelineDoc, TimelineItem } from '../../../../core/types';
import { useT } from '../../../i18n/locale';
import {
  type InspectorSectionComponent,
  QUICK_SPEED_PRESETS,
  type RenderFrameTimingFields,
  type RenderScalarRow,
  type SharedNumberValue,
} from '../inspectorUtils';

export interface SpeedTabProps {
  timeline: TimelineDoc;
  primaryItem: TimelineItem;
  isMulti: boolean;
  controlsDisabled: boolean;
  safeFps: number;
  sharedRate: SharedNumberValue;
  commitItemPatch: (patch: Record<string, unknown>) => Promise<void>;
  onUpdateItem: (itemId: string, patch: Record<string, unknown>) => Promise<void>;
  Section: InspectorSectionComponent;
  renderScalarRow: RenderScalarRow;
  renderFrameTimingFields: RenderFrameTimingFields;
}

export function SpeedTab({
  timeline,
  primaryItem,
  isMulti,
  controlsDisabled,
  safeFps,
  sharedRate,
  commitItemPatch,
  onUpdateItem,
  Section,
  renderScalarRow,
  renderFrameTimingFields,
}: SpeedTabProps) {
  const { tt } = useT();
  const [targetSecDraft, setTargetSecDraft] = useState(() =>
    (primaryItem.durationInFrames / safeFps).toFixed(2),
  );

  useEffect(() => {
    setTargetSecDraft((primaryItem.durationInFrames / safeFps).toFixed(2));
  }, [primaryItem.id, primaryItem.durationInFrames, safeFps]);

  return (
    <>
      <Section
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
        {renderScalarRow(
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
      </Section>

      {!isMulti && (
        <Section title={tt('按目标秒数自动变速', 'Target Duration Speed')}>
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
        </Section>
      )}

      {!isMulti && (
        <Section title={tt('精确起止帧', 'Frame Timing')} defaultOpen={false}>
          {renderFrameTimingFields()}
        </Section>
      )}
    </>
  );
}
