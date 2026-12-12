import { useCallback, useLayoutEffect, useRef, useState, type FocusEvent } from 'react';
import { ChevronDown, Gauge, MoveHorizontal } from 'lucide-react';
import type { TimelineDoc, TimelineItem } from '../../../core/types';
import { useT } from '../../i18n/locale';

export const QUICK_SPEED_RATES = [0.25, 0.5, 1, 1.5, 2, 4] as const;
export const MIN_SPEED_RATE = 0.1;
export const MAX_SPEED_RATE = 8;

export interface SpeedTargetResult {
  requestedFrames: number;
  resultingFrames: number;
  rate: number;
  clamped: boolean;
}

export type FillToNextGapPlan =
  | {
      ok: true;
      nextClip: TimelineItem;
      gapFrames: number;
      targetFrames: number;
      resultingFrames: number;
      rate: number;
      clamped: boolean;
      remainingGapFrames: number;
    }
  | {
      ok: false;
      reason: 'unsupported' | 'no-next-clip' | 'already-adjacent' | 'min-rate-reached';
    };

export function canAdjustItemSpeed(item: TimelineItem): boolean {
  return item.kind === 'video' || item.kind === 'audio' || item.kind === 'sequence';
}

export function planSpeedForTargetSeconds(
  item: TimelineItem,
  targetSeconds: number,
  fps: number,
): SpeedTargetResult | null {
  if (!canAdjustItemSpeed(item)) return null;
  if (!Number.isFinite(targetSeconds) || targetSeconds <= 0) return null;
  if (!Number.isFinite(fps) || fps <= 0) return null;

  const curRate = Math.max(0.05, item.playbackRate ?? 1);
  const sourceSpan = Math.max(1, Math.round(item.durationInFrames * curRate));
  const requestedFrames = Math.max(1, Math.round(targetSeconds * fps));
  const rawRate = sourceSpan / requestedFrames;
  const clampedRate = Math.max(MIN_SPEED_RATE, Math.min(MAX_SPEED_RATE, rawRate));
  const clamped = rawRate < MIN_SPEED_RATE || rawRate > MAX_SPEED_RATE;
  const resultingFrames = Math.max(1, Math.round(sourceSpan / clampedRate));
  return {
    requestedFrames,
    resultingFrames,
    rate: Number(clampedRate.toFixed(4)),
    clamped,
  };
}

export function computeFillToNextGapPlan(
  timeline: TimelineDoc | undefined,
  item: TimelineItem,
): FillToNextGapPlan {
  if (!canAdjustItemSpeed(item)) {
    return { ok: false, reason: 'unsupported' };
  }
  if (!timeline) {
    return { ok: false, reason: 'no-next-clip' };
  }
  const itemEnd = item.startFrame + item.durationInFrames;
  const nextClip = Object.values(timeline.items)
    .filter((other) => other.id !== item.id && other.track === item.track && other.startFrame >= itemEnd)
    .sort((a, b) => a.startFrame - b.startFrame)[0];

  if (!nextClip) {
    return { ok: false, reason: 'no-next-clip' };
  }
  const gapFrames = nextClip.startFrame - itemEnd;
  if (gapFrames <= 0) {
    return { ok: false, reason: 'already-adjacent' };
  }

  const targetFrames = nextClip.startFrame - item.startFrame;
  const curRate = Math.max(0.05, item.playbackRate ?? 1);
  const sourceSpan = Math.max(1, Math.round(item.durationInFrames * curRate));
  const rawRate = sourceSpan / targetFrames;
  const clampedRate = Math.max(MIN_SPEED_RATE, Math.min(MAX_SPEED_RATE, rawRate));
  const clamped = rawRate < MIN_SPEED_RATE || rawRate > MAX_SPEED_RATE;
  const resultingFrames = Math.max(1, Math.round(sourceSpan / clampedRate));
  if (resultingFrames <= item.durationInFrames) {
    return { ok: false, reason: 'min-rate-reached' };
  }

  return {
    ok: true,
    nextClip,
    gapFrames,
    targetFrames,
    resultingFrames,
    rate: Number(clampedRate.toFixed(4)),
    clamped,
    remainingGapFrames: Math.max(0, targetFrames - resultingFrames),
  };
}

export interface TimelineSpeedPopoverProps {
  item: TimelineItem | null;
  timeline?: TimelineDoc;
  fps?: number;
  open?: boolean;
  popoverOnly?: boolean;
  onOpenChange?: (open: boolean) => void;
  onChangeRate: (rate: number, resultingFrames?: number) => void;
  onFillToNext?: (plan: Extract<FillToNextGapPlan, { ok: true }>) => void;
}

export function TimelineSpeedPopover({
  item,
  timeline,
  fps = 30,
  open: controlledOpen,
  popoverOnly = false,
  onOpenChange,
  onChangeRate,
  onFillToNext,
}: TimelineSpeedPopoverProps) {
  const { tt } = useT();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = controlledOpen ?? uncontrolledOpen;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 8, top: 8 });

  const updatePos = useCallback(() => {
    const btnRect = triggerRef.current?.getBoundingClientRect();
    if (!btnRect) return;
    const popRect = popoverRef.current?.getBoundingClientRect();
    const popW = popRect?.width || 268;
    const popH = popRect?.height || 260;
    const fitsBelow = btnRect.bottom + 6 + popH <= window.innerHeight - 8;
    const rawTop = fitsBelow ? btnRect.bottom + 6 : btnRect.top - popH - 6;
    const top = Math.max(8, Math.min(rawTop, window.innerHeight - popH - 8));
    const left = Math.max(8, Math.min(btnRect.left, window.innerWidth - popW - 8));
    setPos({ left, top });
  }, []);

  useLayoutEffect(() => {
    if (!isOpen || popoverOnly) return;
    updatePos();
    window.addEventListener('resize', updatePos);
    window.addEventListener('scroll', updatePos, true);
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', updatePos, true);
    };
  }, [isOpen, popoverOnly, updatePos]);
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const safeFps = Math.max(1, timeline?.fps ?? fps);
  const rate = item?.playbackRate ?? 1;
  const canSpeed = Boolean(item && canAdjustItemSpeed(item));
  const currentSecondsStr = item ? (item.durationInFrames / safeFps).toFixed(2) : '0.00';
  const syncKey = `${item?.id ?? 'none'}:${currentSecondsStr}`;
  const [draftState, setDraftState] = useState<{ key: string; value: string }>(() => ({
    key: syncKey,
    value: currentSecondsStr,
  }));
  const durationDraft = draftState.key === syncKey ? draftState.value : currentSecondsStr;
  const setDurationDraft = (value: string) => setDraftState({ key: syncKey, value });

  const parsedSeconds = Number(durationDraft.trim());
  const validDraft =
    durationDraft.trim().length > 0 && Number.isFinite(parsedSeconds) && parsedSeconds > 0;
  const previewPlan =
    item && validDraft ? planSpeedForTargetSeconds(item, parsedSeconds, safeFps) : null;
  const fillPlan = item ? computeFillToNextGapPlan(timeline, item) : null;

  const fillDisabledMessage = (() => {
    if (!fillPlan || fillPlan.ok) return undefined;
    switch (fillPlan.reason) {
      case 'no-next-clip':
        return tt('当前轨道后方没有片段', 'No following clip on this track');
      case 'already-adjacent':
        return tt('已紧贴后一片段，无需填充', 'Already adjacent to next clip');
      case 'min-rate-reached':
        return tt('已达最慢 0.10× 上限，无法继续拉长', 'At slowest 0.10× limit');
      default:
        return tt('当前片段不支持变速', 'Speed adjustment not supported');
    }
  })();

  const applyRate = (nextRate: number) => {
    if (!item || !canSpeed) return;
    const clamped = Math.max(MIN_SPEED_RATE, Math.min(MAX_SPEED_RATE, nextRate));
    const sourceSpan = Math.max(1, Math.round(item.durationInFrames * (item.playbackRate ?? 1)));
    const resultingFrames = Math.max(1, Math.round(sourceSpan / clamped));
    onChangeRate(Number(clamped.toFixed(4)), resultingFrames);
    setOpen(false);
  };

  const applyTargetDuration = () => {
    if (!canSpeed || !previewPlan) return;
    onChangeRate(previewPlan.rate, previewPlan.resultingFrames);
    setOpen(false);
  };

  const handleBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setOpen(false);
    }
  };

  const panel = item && (
    <div
      ref={popoverRef}
      data-testid="timeline-speed-popover"
      role="dialog"
      aria-label={tt('片段变速', 'Clip Speed')}
      style={{
        position: popoverOnly ? 'relative' : 'fixed',
        top: popoverOnly ? undefined : pos.top,
        left: popoverOnly ? undefined : pos.left,
        zIndex: popoverOnly ? 40 : 2150,
        width: 268,
        padding: 10,
        borderRadius: 8,
        border: '1px solid var(--cc-border-light, #3c3f4a)',
        background: 'var(--cc-panel-alt, #24262c)',
        boxShadow: '0 10px 28px rgba(0, 0, 0, 0.35)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>
          {tt('播放倍速', 'Playback Speed')}
        </span>
        <span style={{ fontSize: 11, fontFamily: 'var(--font-mono)', color: 'var(--cc-accent, #3b9eff)' }}>
          {Number(rate.toFixed(2))}×
        </span>
      </div>

      {/* Quick rate chips: 0.25×, 0.5×, 1×, 1.5×, 2×, 4× */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }}>
        {QUICK_SPEED_RATES.map((preset) => {
          const active = Math.abs(rate - preset) < 0.01;
          return (
            <button
              key={preset}
              type="button"
              disabled={!canSpeed}
              aria-pressed={active}
              onClick={() => applyRate(preset)}
              style={{
                height: 26,
                borderRadius: 5,
                border: `1px solid ${active ? 'var(--cc-accent, #3b9eff)' : 'var(--cc-border, #2c2e36)'}`,
                background: active
                  ? 'var(--cc-accent-soft, rgba(59, 158, 255, 0.14))'
                  : 'var(--cc-inset, #141519)',
                color: active ? 'var(--cc-accent, #3b9eff)' : 'var(--text-secondary)',
                fontSize: 11,
                fontWeight: active ? 600 : 500,
                cursor: canSpeed ? 'pointer' : 'not-allowed',
                opacity: canSpeed ? 1 : 0.45,
              }}
            >
              {preset}×
            </button>
          );
        })}
      </div>

      {/* Target Seconds Input: "变速成 [xx] 秒" */}
      <div style={{ paddingTop: 6, borderTop: '1px solid var(--cc-border, #2c2e36)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ fontSize: 11, color: 'var(--text-secondary)', flexShrink: 0 }}>
            {tt('变速成', 'Target')}
          </span>
          <input
            data-testid="timeline-speed-duration-input"
            type="number"
            min={0.05}
            step={0.1}
            disabled={!canSpeed}
            value={durationDraft}
            aria-label={tt('变速目标秒数', 'Target Duration (s)')}
            className="zrjd-input"
            onChange={(e) => setDurationDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && canSpeed && validDraft) {
                e.preventDefault();
                applyTargetDuration();
              }
            }}
            style={{
              width: 72,
              height: 26,
              padding: '0 6px',
              fontSize: 11.5,
              fontFamily: 'var(--font-mono)',
              textAlign: 'right',
            }}
          />
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{tt('秒', 's')}</span>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
            disabled={!canSpeed || !previewPlan}
            onClick={applyTargetDuration}
            style={{ marginLeft: 'auto', height: 26, padding: '0 10px', fontSize: 11 }}
          >
            {tt('应用', 'Apply')}
          </button>
        </div>
        {canSpeed && previewPlan && (
          <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 4 }}>
            {previewPlan.clamped
              ? tt('已限制至 {rate}×（约 {sec} 秒）', 'Clamped to {rate}× ({sec}s)', {
                  rate: Number(previewPlan.rate.toFixed(2)),
                  sec: (previewPlan.resultingFrames / safeFps).toFixed(2),
                })
              : tt('自动计算倍速：{rate}×', 'Calculated speed: {rate}×', {
                  rate: Number(previewPlan.rate.toFixed(2)),
                })}
          </div>
        )}
      </div>

      {/* Stretch to fill gap to next clip */}
      {(timeline || onFillToNext) && (
        <div style={{ paddingTop: 6, borderTop: '1px solid var(--cc-border, #2c2e36)' }}>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            disabled={!canSpeed || !fillPlan?.ok}
            title={fillDisabledMessage}
            onClick={() => {
              if (!canSpeed || !fillPlan?.ok) return;
              if (onFillToNext) {
                onFillToNext(fillPlan);
              } else {
                onChangeRate(fillPlan.rate, fillPlan.resultingFrames);
              }
              setOpen(false);
            }}
            style={{ width: '100%', height: 28, fontSize: 11 }}
          >
            <MoveHorizontal size={12} />
            <span>{tt('拉伸填满至后一片段空隙', 'Stretch to Fill Next Gap')}</span>
          </button>
          <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 4 }}>
            {fillPlan?.ok
              ? tt('补齐 {gap} 秒空隙（{rate}×）', 'Fill {gap}s gap ({rate}×)', {
                  gap: (fillPlan.gapFrames / safeFps).toFixed(2),
                  rate: Number(fillPlan.rate.toFixed(2)),
                })
              : fillDisabledMessage}
          </div>
        </div>
      )}
    </div>
  );

  if (popoverOnly) return panel;

  return (
    <div onBlur={handleBlur} style={{ position: 'relative', display: 'inline-flex', flexShrink: 0 }}>
      <button
        ref={triggerRef}
        type="button"
        className="zrjd-btn zrjd-btn-sm"
        disabled={!item}
        aria-expanded={isOpen}
        aria-label={tt('变速', 'Speed')}
        onClick={() => setOpen(!isOpen)}
        style={{ gap: 4, padding: '0 8px', height: 28, fontVariantNumeric: 'tabular-nums' }}
      >
        <Gauge size={13} />
        <span>{Number(rate.toFixed(2))}×</span>
        <ChevronDown size={11} />
      </button>
      {isOpen && panel}
    </div>
  );
}
