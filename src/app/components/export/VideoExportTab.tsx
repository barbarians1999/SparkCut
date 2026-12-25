import type { HwPolicy } from '../../../platform/types';
import type { ExportResolution } from '../../../server/HeadlessExportRunner';
import { PillSelect } from '../ui/PillSelect';
import {
  buildBitrateModeOptions,
  buildFpsOptions,
  buildHwAccelOptions,
  buildResolutionOptions,
  buildVideoCodecOptions,
  type BitrateMode,
  type HwAccelMode,
  type TranslateFn,
  type VideoCodecOption,
} from './exportModalUtils';

export interface VideoExportTabProps {
  videoCodec: VideoCodecOption;
  onVideoCodecChange: (codec: VideoCodecOption) => void;
  resolution: ExportResolution;
  onResolutionChange: (resolution: ExportResolution) => void;
  fps: number;
  onFpsChange: (fps: number) => void;
  hw: HwAccelMode;
  onHwChange: (hw: HwAccelMode) => void;
  hwPolicy: HwPolicy | null;
  hasHwEncode: boolean;
  bitrateMode: BitrateMode;
  onBitrateModeChange: (mode: BitrateMode) => void;
  customBitrateMbps: number;
  onCustomBitrateMbpsChange: (mbps: number) => void;
  isRunning: boolean;
  tt: TranslateFn;
}

export function VideoExportTab({
  videoCodec,
  onVideoCodecChange,
  resolution,
  onResolutionChange,
  fps,
  onFpsChange,
  hw,
  onHwChange,
  hwPolicy,
  hasHwEncode,
  bitrateMode,
  onBitrateModeChange,
  customBitrateMbps,
  onCustomBitrateMbpsChange,
  isRunning,
  tt,
}: VideoExportTabProps) {
  const hwAccelOptions = buildHwAccelOptions(tt, hwPolicy, hasHwEncode);

  return (
    <>
      <div className="zrjd-export-grid-3">
        <label className="zrjd-field">
          <span>{tt('视频格式', 'Format')}</span>
          <PillSelect
            disabled={isRunning}
            value={videoCodec}
            aria-label={tt('视频格式', 'Format')}
            onChange={(val) => onVideoCodecChange(val as VideoCodecOption)}
            options={buildVideoCodecOptions(tt)}
          />
        </label>

        <label className="zrjd-field">
          <span>{tt('画面清晰度', 'Resolution')}</span>
          <PillSelect
            disabled={isRunning}
            value={resolution}
            aria-label={tt('画面清晰度', 'Resolution')}
            onChange={(val) => onResolutionChange(val as ExportResolution)}
            options={buildResolutionOptions(tt, true)}
          />
        </label>

        <label className="zrjd-field">
          <span>{tt('导出帧率', 'Frame Rate')}</span>
          <PillSelect
            disabled={isRunning}
            value={String(fps)}
            aria-label={tt('导出帧率', 'Frame Rate')}
            onChange={(val) => onFpsChange(Number(val))}
            options={buildFpsOptions()}
          />
        </label>
      </div>

      {videoCodec === 'prores' ? (
        <label className="zrjd-field">
          <span>{tt('导出加速方式', 'Acceleration')}</span>
          <PillSelect
            disabled
            value={hw}
            aria-label={tt('导出加速方式', 'Acceleration')}
            onChange={(val) => onHwChange(val as HwAccelMode)}
            options={hwAccelOptions}
          />
        </label>
      ) : (
        <div className={`zrjd-export-grid-accel ${bitrateMode === 'custom' ? 'has-custom' : ''}`}>
          <label className="zrjd-field">
            <span>{tt('导出加速方式', 'Acceleration')}</span>
            <PillSelect
              disabled={isRunning}
              value={hw}
              aria-label={tt('导出加速方式', 'Acceleration')}
              onChange={(val) => onHwChange(val as HwAccelMode)}
              options={hwAccelOptions}
            />
          </label>

          <label className="zrjd-field">
            <span>{tt('码率设置', 'Bitrate Mode')}</span>
            <PillSelect
              disabled={isRunning}
              value={bitrateMode}
              aria-label={tt('码率设置', 'Bitrate Mode')}
              onChange={(val) => onBitrateModeChange(val as BitrateMode)}
              options={buildBitrateModeOptions(tt)}
            />
          </label>

          {bitrateMode === 'custom' && (
            <label className="zrjd-field">
              <span>{tt('目标码率 (Mbps)', 'Target Bitrate (Mbps)')}</span>
              <input
                type="number"
                className="zrjd-input"
                min={1}
                max={120}
                step={1}
                disabled={isRunning}
                value={customBitrateMbps}
                onChange={(e) =>
                  onCustomBitrateMbpsChange(
                    Math.max(1, Math.min(120, Number(e.target.value) || 16)),
                  )
                }
              />
            </label>
          )}
        </div>
      )}
    </>
  );
}
