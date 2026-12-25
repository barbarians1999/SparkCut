import { memo, useEffect, useRef, useState } from 'react';
import {
  ArrowLeftFromLine,
  ArrowRightFromLine,
  AudioLines,
  Bookmark,
  Camera,
  Check,
  ChevronFirst,
  ChevronLast,
  FastForward,
  Maximize,
  MoreHorizontal,
  Pause,
  Play,
  Rewind,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { RenderTelemetry } from '../../../core/contracts';
import { useT } from '../../i18n/locale';
import { setPlaybackActivity } from '../../renderer/playbackActivity';
import { useEffectivePreviewFrame } from '../../renderer/playheadStore';
import type { PreviewQualityTier } from '../../renderer/RendererVideoPool';
import { formatTimecode } from '../../utils/format';
import { SegmentedTabsContainer } from '../ui/SegmentedTabs';
import type { AudioMeterDock } from './AudioLevelMeter';

export interface PreviewTransportBarProps {
  fps: number;
  timelineWidth: number;
  timelineHeight: number;
  totalFrames: number;
  isPlaying: boolean;
  shuttleSpeed: number;
  disabled?: boolean;
  playheadFrameOverride?: number;
  effectiveQualityMode: PreviewQualityTier;
  effectiveMuted: boolean;
  effectiveMeterDock: AudioMeterDock;
  showSafeZones: boolean;
  telemetry: RenderTelemetry | null;
  onJumpTo: (frame: number) => void;
  onPauseForScrub: () => void;
  onPlayingChange: (playing: boolean) => void;
  onShuttleBack?: () => void;
  onShuttleForward?: () => void;
  onAddMarker?: () => void;
  onTrimToPlayhead?: (side: 'left' | 'right') => void;
  onCaptureSnapshot: (frame: number) => void;
  onSelectQualityMode: (mode: PreviewQualityTier) => void;
  onToggleMute: () => void;
  onChangeMeterDock: (dock: AudioMeterDock) => void;
  onToggleFullscreen: () => void;
  onToggleSafeZones: () => void;
}

export const PreviewTransportBar = memo(function PreviewTransportBar({
  fps,
  timelineWidth,
  timelineHeight,
  totalFrames,
  isPlaying,
  shuttleSpeed,
  disabled = false,
  playheadFrameOverride,
  effectiveQualityMode,
  effectiveMuted,
  effectiveMeterDock,
  showSafeZones,
  telemetry,
  onJumpTo,
  onPauseForScrub,
  onPlayingChange,
  onShuttleBack,
  onShuttleForward,
  onAddMarker,
  onTrimToPlayhead,
  onCaptureSnapshot,
  onSelectQualityMode,
  onToggleMute,
  onChangeMeterDock,
  onToggleFullscreen,
  onToggleSafeZones,
}: PreviewTransportBarProps) {
  const { tt } = useT();
  const activePlaying = isPlaying || shuttleSpeed !== 0;
  const storePreviewFrame = useEffectivePreviewFrame(activePlaying);
  const currentFrame = playheadFrameOverride !== undefined ? playheadFrameOverride : storePreviewFrame;
  const maxFrame = Math.max(0, totalFrames - 1);
  const isHardwareGraphics = telemetry?.backend !== 'cpu-fallback';

  const [meterPopoverOpen, setMeterPopoverOpen] = useState(false);
  const [morePopoverOpen, setMorePopoverOpen] = useState(false);
  const meterWrapRef = useRef<HTMLDivElement | null>(null);
  const moreWrapRef = useRef<HTMLDivElement | null>(null);
  const scrubTrackRef = useRef<HTMLDivElement | null>(null);
  const activeWindowDragCleanupRef = useRef<(() => void) | null>(null);
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const shuttleSpeedRef = useRef(shuttleSpeed);
  shuttleSpeedRef.current = shuttleSpeed;

  useEffect(() => {
    return () => {
      activeWindowDragCleanupRef.current?.();
      activeWindowDragCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!meterPopoverOpen && !morePopoverOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (meterPopoverOpen && !meterWrapRef.current?.contains(target)) {
        setMeterPopoverOpen(false);
      }
      if (morePopoverOpen && !moreWrapRef.current?.contains(target)) {
        setMorePopoverOpen(false);
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [meterPopoverOpen, morePopoverOpen]);

  return (
    <div className="zrjd-transport-bar">
      {/* Top Row: Current Timecode — Scrubbable Calibrated Bar — Total Duration */}
      <div className="zrjd-transport-scrub-row">
        <span className="zrjd-tc-current">{formatTimecode(currentFrame, fps)}</span>
        <div
          ref={scrubTrackRef}
          className="zrjd-transport-scrubber"
          role="slider"
          aria-label={tt('播放进度条', 'Playback Scrubber')}
          aria-valuemin={0}
          aria-valuemax={maxFrame}
          aria-valuenow={currentFrame}
          onPointerDown={(e) => {
            if (e.button !== 0 || !scrubTrackRef.current) return;
            e.preventDefault();
            if (isPlayingRef.current || shuttleSpeedRef.current !== 0) {
              onPauseForScrub();
            }
            const el = scrubTrackRef.current;
            el.setPointerCapture(e.pointerId);
            setPlaybackActivity({ scrubbing: true });
            let rafId: number | null = null;
            let lastFrame = -1;
            const seekFromClient = (cx: number) => {
              const rect = el.getBoundingClientRect();
              const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (cx - rect.left) / rect.width)) : 0;
              const nextFrame = Math.round(ratio * maxFrame);
              if (nextFrame === lastFrame) return;
              lastFrame = nextFrame;
              onJumpTo(nextFrame);
            };
            seekFromClient(e.clientX);
            const onMove = (ev: PointerEvent) => {
              const cx = ev.clientX;
              if (rafId !== null) cancelAnimationFrame(rafId);
              rafId = requestAnimationFrame(() => {
                rafId = null;
                seekFromClient(cx);
              });
            };
            activeWindowDragCleanupRef.current?.();
            let cleaned = false;
            const cleanup = (ev?: PointerEvent) => {
              if (cleaned) return;
              cleaned = true;
              if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
              }
              const pid = ev?.pointerId ?? e.pointerId;
              if (el.hasPointerCapture(pid)) el.releasePointerCapture(pid);
              window.removeEventListener('pointermove', onMove);
              window.removeEventListener('pointerup', onUp);
              window.removeEventListener('pointercancel', onUp);
              window.removeEventListener('blur', onBlur);
              if (activeWindowDragCleanupRef.current === cleanup) {
                activeWindowDragCleanupRef.current = null;
              }
              setPlaybackActivity({ scrubbing: false });
            };
            const onUp = (ev: PointerEvent) => cleanup(ev);
            const onBlur = () => cleanup();
            activeWindowDragCleanupRef.current = cleanup;
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
            window.addEventListener('pointercancel', onUp);
            window.addEventListener('blur', onBlur);
          }}
        >
          <div className="zrjd-transport-scrub-ticks" aria-hidden="true" />
          <div className="zrjd-transport-scrub-track">
            <div
              className="zrjd-transport-scrub-fill"
              style={{ width: `${maxFrame > 0 ? (currentFrame / maxFrame) * 100 : 0}%` }}
            />
            <div
              className="zrjd-transport-scrub-thumb"
              style={{ left: `${maxFrame > 0 ? (currentFrame / maxFrame) * 100 : 0}%` }}
            />
          </div>
        </div>
        <span className="zrjd-tc-total">{formatTimecode(totalFrames, fps)}</span>
      </div>

      {/* Bottom Row: Left Edit Triggers | Center Playback | Right View/Quality */}
      <div className="zrjd-transport-actions-row">
        <div className="zrjd-transport-left">
          <button
            type="button"
            className="zrjd-icon-btn"
            disabled={disabled}
            onClick={() => onAddMarker?.()}
            title={tt('在当前帧添加标记 (M)', 'Add Marker at Playhead (M)')}
            aria-label={tt('添加标记', 'Add Marker')}
          >
            <Bookmark size={14} />
          </button>
          <button
            type="button"
            className="zrjd-icon-btn"
            disabled={disabled}
            onClick={() => onTrimToPlayhead?.('left')}
            title={tt('删掉播放头左侧 (Q)', 'Trim Left to Playhead (Q)')}
            aria-label={tt('删掉左侧', 'Trim Left')}
          >
            <ArrowLeftFromLine size={14} />
          </button>
          <button
            type="button"
            className="zrjd-icon-btn"
            disabled={disabled}
            onClick={() => onTrimToPlayhead?.('right')}
            title={tt('删掉播放头右侧 (W)', 'Trim Right to Playhead (W)')}
            aria-label={tt('删掉右侧', 'Trim Right')}
          >
            <ArrowRightFromLine size={14} />
          </button>
        </div>

        <div className="zrjd-transport-controls">
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={() => onShuttleBack?.()}
            title={tt('倍速快退 (J)', 'Shuttle Rewind (J)')}
            aria-label={tt('快退', 'Rewind')}
          >
            <Rewind size={15} />
          </button>
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={() => {
              onPlayingChange(false);
              onJumpTo(currentFrame - 1);
            }}
            title={tt('上一帧 (←)', 'Previous Frame (←)')}
            aria-label={tt('上一帧', 'Previous Frame')}
          >
            <ChevronFirst size={15} />
          </button>
          <button
            type="button"
            className="zrjd-play-btn"
            onClick={() => {
              if (activePlaying) {
                onPlayingChange(false);
              } else {
                if (currentFrame >= maxFrame && maxFrame > 0) {
                  onJumpTo(0);
                }
                onPlayingChange(true);
              }
            }}
            title={
              activePlaying
                ? tt('暂停 (Space)', 'Pause (Space)')
                : tt('播放 (Space)', 'Play (Space)')
            }
            aria-label={
              activePlaying ? tt('暂停', 'Pause') : tt('播放', 'Play')
            }
          >
            {activePlaying ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={() => {
              onPlayingChange(false);
              onJumpTo(currentFrame + 1);
            }}
            title={tt('下一帧 (→)', 'Next Frame (→)')}
            aria-label={tt('下一帧', 'Next Frame')}
          >
            <ChevronLast size={15} />
          </button>
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={() => onShuttleForward?.()}
            title={tt('倍速快进 (L)', 'Shuttle Forward (L)')}
            aria-label={tt('快进', 'Fast Forward')}
          >
            <FastForward size={15} />
          </button>
          {shuttleSpeed !== 0 && shuttleSpeed !== 1 && (
            <span className="zrjd-frame-idx">{shuttleSpeed}×</span>
          )}
        </div>

        <div className="zrjd-transport-right">
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={() => onCaptureSnapshot(currentFrame)}
            title={tt('截取当前画面（存为工程截图）', 'Capture Current Frame PNG')}
            aria-label={tt('截取当前画面', 'Capture Frame')}
          >
            <Camera size={14} />
          </button>

          <SegmentedTabsContainer
            activeKey={effectiveQualityMode}
            className="zrjd-btn-group zrjd-preview-quality-toggle"
            role="group"
            aria-label={tt('预览画质模式', 'Preview Quality')}
            title={tt(
              '只影响剪辑预览流畅度，导出成片永远使用原片画质',
              'Affects editing preview only — exports always use original quality',
            )}
          >
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              aria-pressed={effectiveQualityMode === 'smooth'}
              onClick={() => onSelectQualityMode('smooth')}
            >
              {tt('流畅', 'Smooth')}
            </button>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              aria-pressed={effectiveQualityMode === 'original'}
              onClick={() => onSelectQualityMode('original')}
            >
              {tt('原片', 'Original')}
            </button>
          </SegmentedTabsContainer>

          <button
            type="button"
            className="zrjd-icon-btn"
            aria-pressed={effectiveMuted}
            onClick={onToggleMute}
            title={effectiveMuted ? tt('取消静音', 'Unmute') : tt('静音预览', 'Mute')}
            aria-label={effectiveMuted ? tt('取消静音', 'Unmute') : tt('静音预览', 'Mute')}
            style={effectiveMuted ? { color: 'var(--danger)' } : undefined}
          >
            {effectiveMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
          </button>

          <div ref={meterWrapRef} style={{ position: 'relative', display: 'inline-flex' }}>
            <button
              type="button"
              className="zrjd-icon-btn"
              data-audio-meter-menu-btn="true"
              aria-pressed={effectiveMeterDock !== 'hidden'}
              onClick={() => setMeterPopoverOpen((v) => !v)}
              title={tt('声音电平位置', 'Audio Level Meter Position')}
              aria-label={tt('音量表', 'Audio Meter')}
              style={
                meterPopoverOpen || effectiveMeterDock !== 'hidden'
                  ? {
                      color: 'var(--accent)',
                      background: meterPopoverOpen ? 'var(--accent-soft)' : undefined,
                    }
                  : undefined
              }
            >
              <AudioLines size={14} />
            </button>
            {meterPopoverOpen && (
              <div
                className="zrjd-popover"
                style={{
                  position: 'absolute',
                  right: 0,
                  bottom: 'calc(100% + 6px)',
                  minWidth: 168,
                  padding: 6,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                  zIndex: 60,
                }}
              >
                {(
                  [
                    { value: 'timeline', label: tt('固定在时间轴右侧', 'Dock to Timeline Right') },
                    { value: 'preview', label: tt('固定在画面右侧', 'Dock to Preview Right') },
                    { value: 'hidden', label: tt('隐藏音量电平', 'Hide Audio Meter') },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className="zrjd-tl-menu-item"
                    data-audio-meter-option={opt.value}
                    onClick={() => {
                      onChangeMeterDock(opt.value);
                      setMeterPopoverOpen(false);
                    }}
                  >
                    <span>{opt.label}</span>
                    {effectiveMeterDock === opt.value && (
                      <Check size={13} style={{ marginLeft: 'auto', color: 'var(--accent)' }} />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={onToggleFullscreen}
            title={tt('全屏预览画面', 'Fullscreen Preview')}
            aria-label={tt('全屏预览', 'Fullscreen')}
          >
            <Maximize size={14} />
          </button>

          <div ref={moreWrapRef} style={{ position: 'relative', display: 'inline-flex' }}>
            <button
              type="button"
              className="zrjd-icon-btn"
              aria-pressed={morePopoverOpen}
              onClick={() => setMorePopoverOpen((v) => !v)}
              title={tt('更多预览选项（安全区 / 帧号 / 状态）', 'More Preview Options')}
              aria-label={tt('更多预览选项', 'More Options')}
            >
              <MoreHorizontal size={14} />
            </button>
            {morePopoverOpen && (
              <div
                className="zrjd-popover"
                style={{
                  position: 'absolute',
                  right: 0,
                  bottom: 'calc(100% + 6px)',
                  minWidth: 200,
                  padding: 8,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  zIndex: 60,
                  fontSize: 11.5,
                }}
              >
                <button
                  type="button"
                  className="zrjd-tl-menu-item"
                  data-safe-zone-toggle="true"
                  onClick={onToggleSafeZones}
                >
                  <span>{tt('安全区参考线', 'Safe Zones')}</span>
                  {showSafeZones && <Check size={13} style={{ marginLeft: 'auto', color: 'var(--accent)' }} />}
                </button>
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 6px', color: 'var(--text-secondary)' }}>
                  <span>{tt('当前帧', 'Frame')}</span>
                  <span className="zrjd-tc-current">{currentFrame}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 6px', color: 'var(--text-secondary)' }}>
                  <span>{tt('画幅尺寸', 'Resolution')}</span>
                  <span>{timelineWidth}×{timelineHeight}</span>
                </div>
                {telemetry && (
                  <div style={{ padding: '2px 6px' }}>
                    <span className={`zrjd-status-pill ${isHardwareGraphics ? 'gpu' : 'cpu'}`}>
                      {isHardwareGraphics
                        ? tt('显卡加速就绪', 'Graphics Ready')
                        : tt('处理器兼容模式', 'Compatibility Mode')}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
