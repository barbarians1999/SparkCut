import { SegmentedTabsContainer } from '../ui/SegmentedTabs';
import type { AudioCodecOption, TranslateFn } from './exportModalUtils';

export interface AudioExportTabProps {
  audioCodec: AudioCodecOption;
  onAudioCodecChange: (codec: AudioCodecOption) => void;
  isRunning: boolean;
  tt: TranslateFn;
}

export function AudioExportTab({
  audioCodec,
  onAudioCodecChange,
  isRunning,
  tt,
}: AudioExportTabProps) {
  return (
    <>
      <label className="zrjd-field">
        <span>{tt('音频格式', 'Audio Format')}</span>
        <SegmentedTabsContainer activeKey={audioCodec} className="zrjd-chip-group zrjd-seg-chip-group">
          <button
            type="button"
            disabled={isRunning}
            className={`zrjd-chip ${audioCodec === 'mp3' ? 'active' : ''}`}
            onClick={() => onAudioCodecChange('mp3')}
          >
            {tt('MP3 音轨（体积小 · 通用）', 'MP3 Audio (Compact)')}
          </button>
          <button
            type="button"
            disabled={isRunning}
            className={`zrjd-chip ${audioCodec === 'wav' ? 'active' : ''}`}
            onClick={() => onAudioCodecChange('wav')}
          >
            {tt('WAV 无损音轨（高音质母带）', 'Lossless WAV')}
          </button>
        </SegmentedTabsContainer>
      </label>
    </>
  );
}
