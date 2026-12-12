import { useEffect, useRef, useState } from 'react';
import type { AudioPlaybackEngine } from '../../audio/AudioPlaybackEngine';
import { useT } from '../../i18n/locale';

export const AUDIO_METER_FLOOR_DB = -60;
export const AUDIO_METER_CLIP_DB = -0.2;
const PEAK_HOLD_MS = 750;
const PEAK_FALLOFF_DB_PER_SEC = 24;
const CLIP_LATCH_MS = 1400;

export function dbToMeterPercent(db: number): number {
  if (!Number.isFinite(db) || db <= AUDIO_METER_FLOOR_DB) return 0;
  if (db >= 0) return 100;
  return Math.max(0, Math.min(100, ((db - AUDIO_METER_FLOOR_DB) / (0 - AUDIO_METER_FLOOR_DB)) * 100));
}

export function formatMeterDb(db: number): string {
  if (!Number.isFinite(db) || db <= AUDIO_METER_FLOOR_DB + 0.5) return '-∞';
  const rounded = Math.round(db * 10) / 10;
  return Math.abs(rounded) < 0.05 ? '0.0' : rounded.toFixed(1);
}

export interface AudioLevelMeterProps {
  audioEngine: AudioPlaybackEngine | null;
  orientation?: 'vertical' | 'horizontal';
  active?: boolean;
  compact?: boolean;
  muted?: boolean;
  seekSeq?: number;
  className?: string;
}

export function AudioLevelMeter({
  audioEngine,
  orientation = 'vertical',
  active = false,
  compact = false,
  muted: mutedProp,
  seekSeq,
  className,
}: AudioLevelMeterProps) {
  const { tt } = useT();
  const isVertical = orientation === 'vertical';
  const [muted, setMuted] = useState(() =>
    Boolean(mutedProp ?? audioEngine?.getStereoLevels().muted),
  );

  const leftBarRef = useRef<HTMLDivElement>(null);
  const rightBarRef = useRef<HTMLDivElement>(null);
  const leftPeakRef = useRef<HTMLDivElement>(null);
  const rightPeakRef = useRef<HTMLDivElement>(null);
  const leftClipRef = useRef<HTMLSpanElement>(null);
  const rightClipRef = useRef<HTMLSpanElement>(null);
  const readoutRef = useRef<HTMLSpanElement>(null);

  const stateRef = useRef({
    peakL: AUDIO_METER_FLOOR_DB,
    peakR: AUDIO_METER_FLOOR_DB,
    peakTimeL: 0,
    peakTimeR: 0,
    clipUntilL: 0,
    clipUntilR: 0,
    lastTs: 0,
  });

  useEffect(() => {
    let rafId = 0;
    let pollId = 0;
    let disposed = false;
    let lastObservedMuted = Boolean(mutedProp ?? audioEngine?.getStereoLevels().muted);

    const paint = (now: number) => {
      if (disposed) return;
      const st = stateRef.current;
      const dtSec = st.lastTs > 0 ? Math.min(0.1, Math.max(0, (now - st.lastTs) / 1000)) : 0;
      st.lastTs = now;

      const reading = audioEngine
        ? audioEngine.getStereoLevels()
        : { leftDb: AUDIO_METER_FLOOR_DB, rightDb: AUDIO_METER_FLOOR_DB, muted: false };
      const effectiveMuted = mutedProp !== undefined ? mutedProp : reading.muted;
      lastObservedMuted = effectiveMuted;

      setMuted((prev) => (prev !== effectiveMuted ? effectiveMuted : prev));

      const leftDb = effectiveMuted ? AUDIO_METER_FLOOR_DB : reading.leftDb;
      const rightDb = effectiveMuted ? AUDIO_METER_FLOOR_DB : reading.rightDb;

      if (leftDb >= st.peakL) {
        st.peakL = leftDb;
        st.peakTimeL = now;
      } else if (now - st.peakTimeL > PEAK_HOLD_MS) {
        st.peakL = Math.max(leftDb, st.peakL - PEAK_FALLOFF_DB_PER_SEC * dtSec);
      }

      if (rightDb >= st.peakR) {
        st.peakR = rightDb;
        st.peakTimeR = now;
      } else if (now - st.peakTimeR > PEAK_HOLD_MS) {
        st.peakR = Math.max(rightDb, st.peakR - PEAK_FALLOFF_DB_PER_SEC * dtSec);
      }

      if (!effectiveMuted && leftDb >= AUDIO_METER_CLIP_DB) st.clipUntilL = now + CLIP_LATCH_MS;
      if (!effectiveMuted && rightDb >= AUDIO_METER_CLIP_DB) st.clipUntilR = now + CLIP_LATCH_MS;

      const leftPct = dbToMeterPercent(leftDb);
      const rightPct = dbToMeterPercent(rightDb);
      const peakLPct = dbToMeterPercent(st.peakL);
      const peakRPct = dbToMeterPercent(st.peakR);

      if (leftBarRef.current) {
        leftBarRef.current.style.clipPath = isVertical
          ? `inset(${(100 - leftPct).toFixed(1)}% 0 0 0)`
          : `inset(0 ${(100 - leftPct).toFixed(1)}% 0 0)`;
      }
      if (rightBarRef.current) {
        rightBarRef.current.style.clipPath = isVertical
          ? `inset(${(100 - rightPct).toFixed(1)}% 0 0 0)`
          : `inset(0 ${(100 - rightPct).toFixed(1)}% 0 0)`;
      }
      if (leftPeakRef.current) {
        leftPeakRef.current.style.opacity = peakLPct > 0.5 ? '1' : '0';
        if (isVertical) {
          leftPeakRef.current.style.bottom = `calc(${peakLPct.toFixed(1)}% - 1px)`;
        } else {
          leftPeakRef.current.style.left = `calc(${peakLPct.toFixed(1)}% - 1px)`;
        }
      }
      if (rightPeakRef.current) {
        rightPeakRef.current.style.opacity = peakRPct > 0.5 ? '1' : '0';
        if (isVertical) {
          rightPeakRef.current.style.bottom = `calc(${peakRPct.toFixed(1)}% - 1px)`;
        } else {
          rightPeakRef.current.style.left = `calc(${peakRPct.toFixed(1)}% - 1px)`;
        }
      }

      const clipL = now < st.clipUntilL;
      const clipR = now < st.clipUntilR;
      if (leftClipRef.current) {
        leftClipRef.current.style.background = clipL
          ? 'var(--cc-danger, #ff453a)'
          : 'var(--cc-border, #2c2e36)';
      }
      if (rightClipRef.current) {
        rightClipRef.current.style.background = clipR
          ? 'var(--cc-danger, #ff453a)'
          : 'var(--cc-border, #2c2e36)';
      }
      if (readoutRef.current) {
        const maxDb = Math.max(leftDb, rightDb);
        readoutRef.current.textContent = effectiveMuted ? tt('静音', 'MUTE') : formatMeterDb(maxDb);
        readoutRef.current.style.color =
          clipL || clipR ? 'var(--cc-danger, #ff453a)' : 'var(--text-muted)';
      }

      const stillAnimating =
        active ||
        Boolean(audioEngine?.isPlaying()) ||
        Boolean(audioEngine?.hasActiveScrubBurst()) ||
        st.peakL > AUDIO_METER_FLOOR_DB + 0.5 ||
        st.peakR > AUDIO_METER_FLOOR_DB + 0.5 ||
        clipL ||
        clipR;

      if (stillAnimating) {
        rafId = requestAnimationFrame(paint);
      } else {
        rafId = 0;
        st.lastTs = 0;
      }
    };

    const ensureRunning = () => {
      if (!rafId && !disposed) {
        rafId = requestAnimationFrame(paint);
      }
    };

    ensureRunning();
    if (audioEngine) {
      pollId = window.setInterval(() => {
        if (!rafId) {
          const curMuted =
            mutedProp !== undefined ? mutedProp : audioEngine.getStereoLevels().muted;
          if (
            audioEngine.isPlaying() ||
            audioEngine.hasActiveScrubBurst() ||
            curMuted !== lastObservedMuted
          ) {
            ensureRunning();
          }
        }
      }, 25);
    }

    return () => {
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (pollId) window.clearInterval(pollId);
    };
  }, [audioEngine, active, isVertical, tt, mutedProp, seekSeq]);

  const gradient = isVertical
    ? 'linear-gradient(to top, #30d158 0%, #30d158 65%, #ffd60a 85%, #ff453a 100%)'
    : 'linear-gradient(to right, #30d158 0%, #30d158 65%, #ffd60a 85%, #ff453a 100%)';

  const trackThickness = compact ? 5 : 6;
  const trackLength = compact ? 74 : 112;

  return (
    <aside
      className={className}
      role="region"
      aria-label={tt('立体声音量电平表', 'Stereo Audio Level Meter')}
      title={tt('实时音量电平（-60dB ~ 0dB）', 'Real-time Stereo Audio Meter (-60dB to 0dB)')}
      style={{
        display: 'inline-flex',
        flexDirection: isVertical ? 'column' : 'row',
        alignItems: 'center',
        gap: isVertical ? 4 : 6,
        padding: compact ? '4px 5px' : '6px 7px',
        borderRadius: 6,
        background: 'var(--cc-inset, #141519)',
        border: '1px solid var(--cc-border, #2c2e36)',
        opacity: muted ? 0.6 : 1,
        userSelect: 'none',
      }}
    >
      <span
        ref={readoutRef}
        style={{
          fontFamily: 'var(--font-mono)',
          fontSize: 10,
          lineHeight: 1,
          minWidth: 28,
          textAlign: 'center',
          color: 'var(--text-muted)',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {muted ? tt('静音', 'MUTE') : '-∞'}
      </span>

      <div
        style={{
          display: 'flex',
          flexDirection: isVertical ? 'row' : 'column',
          gap: 3,
          alignItems: 'center',
        }}
      >
        {[
          { label: 'L', barRef: leftBarRef, peakRef: leftPeakRef, clipRef: leftClipRef },
          { label: 'R', barRef: rightBarRef, peakRef: rightPeakRef, clipRef: rightClipRef },
        ].map((ch) => (
          <div
            key={ch.label}
            style={{
              display: 'flex',
              flexDirection: isVertical ? 'column' : 'row-reverse',
              alignItems: 'center',
              gap: 2,
            }}
          >
            <span
              ref={ch.clipRef}
              aria-label={ch.label === 'L' ? tt('左声道削波指示', 'Left Clip Indicator') : tt('右声道削波指示', 'Right Clip Indicator')}
              style={{
                width: trackThickness,
                height: 4,
                borderRadius: 2,
                background: 'var(--cc-border, #2c2e36)',
                flexShrink: 0,
              }}
            />
            <div
              aria-label={ch.label === 'L' ? tt('左声道电平', 'Left Channel Level') : tt('右声道电平', 'Right Channel Level')}
              style={{
                position: 'relative',
                width: isVertical ? trackThickness : trackLength,
                height: isVertical ? trackLength : trackThickness,
                borderRadius: 3,
                background: 'rgba(0, 0, 0, 0.35)',
                overflow: 'hidden',
              }}
            >
              <div
                ref={ch.barRef}
                style={{
                  position: 'absolute',
                  inset: 0,
                  background: gradient,
                  clipPath: isVertical ? 'inset(100% 0 0 0)' : 'inset(0 100% 0 0)',
                }}
              />
              <div
                ref={ch.peakRef}
                style={{
                  position: 'absolute',
                  ...(isVertical
                    ? { left: 0, right: 0, height: 2, bottom: 0 }
                    : { top: 0, bottom: 0, width: 2, left: 0 }),
                  background: '#ffffff',
                  opacity: 0,
                  pointerEvents: 'none',
                }}
              />
            </div>
          </div>
        ))}
      </div>

      {!compact && (
        <div
          aria-hidden="true"
          style={{
            display: 'flex',
            flexDirection: isVertical ? 'row' : 'column',
            gap: isVertical ? 5 : 2,
            fontSize: 9,
            fontFamily: 'var(--font-mono)',
            color: 'var(--text-muted)',
            lineHeight: 1,
          }}
        >
          <span>L</span>
          <span>R</span>
        </div>
      )}
    </aside>
  );
}
