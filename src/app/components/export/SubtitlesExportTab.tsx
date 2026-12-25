import type { TimelineDoc } from '../../../core/types';
import { PillSelect } from '../ui/PillSelect';
import type { SubtitleExportFormat, TranslateFn } from './exportModalUtils';

export interface SubtitlesExportTabProps {
  timeline: TimelineDoc;
  captionTracks: string[];
  subTrackId: string;
  onSubTrackIdChange: (trackId: string) => void;
  subFormat: SubtitleExportFormat;
  onSubFormatChange: (format: SubtitleExportFormat) => void;
  subCueCount: number;
  isRunning: boolean;
  tt: TranslateFn;
}

export function SubtitlesExportTab({
  timeline,
  captionTracks,
  subTrackId,
  onSubTrackIdChange,
  subFormat,
  onSubFormatChange,
  subCueCount,
  isRunning,
  tt,
}: SubtitlesExportTabProps) {
  return (
    <>
      <div className="zrjd-two-col">
        <label className="zrjd-field">
          <span>{tt('选择字幕轨道', 'Caption Track')}</span>
          <PillSelect
            disabled={isRunning || captionTracks.length === 0}
            value={subTrackId}
            aria-label={tt('选择字幕轨道', 'Caption Track')}
            onChange={(val) => onSubTrackIdChange(val)}
            options={captionTracks.map((tid) => ({
              value: tid,
              label: `${timeline.tracks[tid]?.name || tid} (${tid})`,
            }))}
          />
        </label>

        <label className="zrjd-field">
          <span>{tt('文件格式', 'File Format')}</span>
          <PillSelect
            disabled={isRunning}
            value={subFormat}
            aria-label={tt('文件格式', 'File Format')}
            onChange={(val) => onSubFormatChange(val as SubtitleExportFormat)}
            options={[
              { value: 'srt', label: tt('标准字幕 (SubRip .srt)', 'SubRip (.srt)') },
              { value: 'txt', label: tt('纯文本稿 (.txt)', 'Plain Text (.txt)') },
            ]}
          />
        </label>
      </div>

      {subCueCount === 0 && (
        <div className="zrjd-warn-hint">
          {tt(
            '当前选中的字幕轨还没有内容，导出文件将为空；请先生成或导入字幕。',
            'The selected caption track currently has no cues.',
          )}
        </div>
      )}
    </>
  );
}
