import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { Keyframe, KeyframeEasing } from '../../../core/types';
import { useT } from '../../i18n/locale';

export interface KeyframeRowControlsProps {
  keyframes: readonly Keyframe[] | undefined;
  playheadFrame: number;
  currentValue: number;
  inRange?: boolean;
  disabled?: boolean;
  curveOpen?: boolean;
  onAddOrUpdate: (frame: number, value: number, easing?: KeyframeEasing) => void;
  onRemove: (frame: number) => void;
  onSeek: (frame: number) => void;
  onToggleCurve?: (frame: number) => void;
}

export function findAdjacentKeyframes(
  keyframes: readonly Keyframe[] | undefined,
  playheadFrame: number,
): { prev?: Keyframe; at?: Keyframe; next?: Keyframe } {
  if (!keyframes || keyframes.length === 0) return {};
  const sorted = [...keyframes].sort((a, b) => a.frame - b.frame);
  let prev: Keyframe | undefined;
  let at: Keyframe | undefined;
  let next: Keyframe | undefined;
  for (const kf of sorted) {
    if (kf.frame < playheadFrame) {
      prev = kf;
    } else if (kf.frame === playheadFrame) {
      at = kf;
    } else if (!next) {
      next = kf;
    }
  }
  return { prev, at, next };
}

export function KeyframeRowControls({
  keyframes,
  playheadFrame,
  currentValue,
  inRange = true,
  disabled = false,
  curveOpen = false,
  onAddOrUpdate,
  onRemove,
  onSeek,
  onToggleCurve,
}: KeyframeRowControlsProps) {
  const { tt } = useT();
  const frame = Math.max(0, Math.round(playheadFrame));
  const rawFrame = Math.round(playheadFrame);
  const { prev, at, next } = findAdjacentKeyframes(keyframes, rawFrame);
  const hasAny = Boolean(keyframes && keyframes.length > 0);
  const canPrev = !disabled && Boolean(prev);
  const canNext = !disabled && Boolean(next);
  const canAdd = !disabled && inRange;
  const canRemove = !disabled && inRange && Boolean(at);
  const canCurve = !disabled && Boolean(onToggleCurve) && Boolean(at || hasAny);

  const outsideMsg = tt(
    '把播放头移到当前片段范围内才能打关键帧',
    'Move playhead inside this clip to edit keyframes',
  );

  return (
    <span
      className="zrjd-kf-row-controls"
      style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}
    >
      <button
        type="button"
        disabled={!canPrev}
        className="zrjd-kf-btn"
        aria-label={prev ? tt('上一关键帧', 'Previous Keyframe') : tt('没有更早的关键帧', 'No Earlier Keyframe')}
        title={prev ? tt('上一关键帧', 'Previous Keyframe') : tt('没有更早的关键帧', 'No Earlier Keyframe')}
        onClick={() => prev && onSeek(prev.frame)}
      >
        <ChevronLeft size={12} />
      </button>

      <button
        type="button"
        disabled={!canAdd}
        aria-pressed={Boolean(at)}
        className={`zrjd-kf-btn${at ? ' is-at' : hasAny ? ' is-has-any' : ''}`}
        aria-label={
          !inRange
            ? outsideMsg
            : at
              ? tt('更新当前位置关键帧', 'Update Keyframe at Playhead')
              : tt('在当前位置添加关键帧', 'Add Keyframe at Playhead')
        }
        title={
          !inRange
            ? outsideMsg
            : at
              ? tt('更新当前位置关键帧', 'Update Keyframe at Playhead')
              : tt('在当前位置添加关键帧', 'Add Keyframe at Playhead')
        }
        onClick={() => canAdd && onAddOrUpdate(frame, currentValue, at?.easing)}
      >
        <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
          <polygon
            points="6,1.2 10.8,6 6,10.8 1.2,6"
            fill={at ? 'currentColor' : 'none'}
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      </button>

      <button
        type="button"
        disabled={!canNext}
        className="zrjd-kf-btn"
        aria-label={next ? tt('下一关键帧', 'Next Keyframe') : tt('没有更晚的关键帧', 'No Later Keyframe')}
        title={next ? tt('下一关键帧', 'Next Keyframe') : tt('没有更晚的关键帧', 'No Later Keyframe')}
        onClick={() => next && onSeek(next.frame)}
      >
        <ChevronRight size={12} />
      </button>

      <button
        type="button"
        disabled={!canRemove}
        className="zrjd-kf-btn is-danger"
        aria-label={tt('删除当前关键帧', 'Remove Keyframe at Playhead')}
        title={tt('删除当前关键帧', 'Remove Keyframe at Playhead')}
        onClick={() => canRemove && onRemove(frame)}
      >
        <X size={11} />
      </button>

      {onToggleCurve && (
        <button
          type="button"
          disabled={!canCurve}
          aria-expanded={curveOpen}
          className={`zrjd-kf-btn is-curve${curveOpen ? ' is-curve-open' : ''}`}
          aria-label={tt('调节动画曲线', 'Adjust Easing Curve')}
          title={tt('调节动画曲线', 'Adjust Easing Curve')}
          onClick={() => canCurve && onToggleCurve(at ? at.frame : frame)}
        >
          <svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true">
            <path
              d="M2 11.5 C 5.5 11.5, 4.5 2.5, 12 2.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
            <circle cx="2" cy="11.5" r="1.3" fill="currentColor" />
            <circle cx="12" cy="2.5" r="1.3" fill="currentColor" />
          </svg>
        </button>
      )}
    </span>
  );
}
