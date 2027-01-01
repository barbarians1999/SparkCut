import { memo, useMemo, useState, type MutableRefObject } from 'react';
import { Mic } from 'lucide-react';
import { CAPTION_STYLES } from '../../../core/catalogs';
import type { TimelineDoc, TrackId, TranscriptWord } from '../../../core/types';
import { tCatalog } from '../../i18n/dict';
import { useT } from '../../i18n/locale';
import { captionRatioToScale, formatFontSizeScale } from '../../utils/fontSizeScale';
import { extractEditableCuesForTrack, trackKindOfTimeline } from '../timeline/timelineUtils';
import { SubtitleListPanel, type UpdateCaptionsResult } from './SubtitleListPanel';

const DEFAULT_CAPTION_TRACKS: readonly TrackId[] = ['C1'];

export interface CaptionsTabProps {
  projectId?: string;
  timeline: TimelineDoc;
  selectedItemId?: string | null;
  searchQuery: string;
  captionViewMode: 'list' | 'style';
  onChangeCaptionViewMode: (mode: 'list' | 'style') => void;
  playheadFrame?: number;
  playheadFrameRef?: MutableRefObject<number>;
  isPlaying: boolean;
  disabled: boolean;
  selectedCueId?: string | null;
  selectedCueSeq?: number;
  onSelectCue?: (cueId: string | null, opts?: { fromPlaybackFollow?: boolean }) => void;
  onSeekFrame?: (frame: number) => void;
  onUpdateCaptions: (args: Record<string, unknown>) => Promise<UpdateCaptionsResult>;
  onSaveItemTranscript?: (itemId: string, words: TranscriptWord[]) => Promise<void>;
  onOpenTranscriptWorkspace?: () => void;
  onToast?: (msg: string) => void;
}

export const CaptionsTab = memo(function CaptionsTab({
  projectId,
  timeline,
  selectedItemId = null,
  searchQuery,
  captionViewMode,
  onChangeCaptionViewMode,
  playheadFrame,
  playheadFrameRef,
  isPlaying,
  disabled,
  selectedCueId,
  selectedCueSeq = 0,
  onSelectCue,
  onSeekFrame,
  onUpdateCaptions,
  onSaveItemTranscript,
  onOpenTranscriptWorkspace,
  onToast,
}: CaptionsTabProps) {
  const { locale, tt } = useT();
  const q = searchQuery.trim().toLowerCase();

  const [activeCaptionTrackId, setActiveCaptionTrackId] = useState<TrackId>('C1');
  const [srtText, setSrtText] = useState('');

  const captionTracks = useMemo(
    () => timeline.trackOrder.filter((id) => trackKindOfTimeline(timeline, id) === 'caption'),
    [timeline],
  );
  const effectiveCaptionTrackId = useMemo(() => {
    if (captionTracks.includes(activeCaptionTrackId)) return activeCaptionTrackId;
    return captionTracks[0] ?? 'C1';
  }, [activeCaptionTrackId, captionTracks]);
  const captionCueCount = useMemo(
    () => extractEditableCuesForTrack(timeline, effectiveCaptionTrackId).length,
    [timeline, effectiveCaptionTrackId],
  );

  const caps =
    timeline.tracks[effectiveCaptionTrackId]?.captions ??
    (effectiveCaptionTrackId === captionTracks[0] ? timeline.captions : null);

  const matchedCapStyles = CAPTION_STYLES.filter((st) => {
    if (!q) return true;
    const enHint = tCatalog(st.hint, 'en').toLowerCase();
    return (
      st.label.toLowerCase().includes(q) ||
      st.labelZh.toLowerCase().includes(q) ||
      st.hint.toLowerCase().includes(q) ||
      enHint.includes(q) ||
      st.id.toLowerCase().includes(q)
    );
  });

  return (
    <div className="zrjd-lib-section">
      <div className="zrjd-chip-group" style={{ marginBottom: 4 }}>
        <button
          type="button"
          className={`zrjd-chip ${captionViewMode === 'list' ? 'active' : ''}`}
          style={{ fontSize: 11, padding: '3px 9px' }}
          onClick={() => onChangeCaptionViewMode('list')}
        >
          {tt('字幕列表 ({n})', 'Subtitle List ({n})', { n: captionCueCount })}
        </button>
        <button
          type="button"
          className={`zrjd-chip ${captionViewMode === 'style' ? 'active' : ''}`}
          style={{ fontSize: 11, padding: '3px 9px' }}
          onClick={() => onChangeCaptionViewMode('style')}
        >
          {tt('样式与导入', 'Style & Import')}
        </button>
      </div>

      {captionViewMode === 'list' ? (
        <SubtitleListPanel
          projectId={projectId}
          timeline={timeline}
          selectedItemId={selectedItemId}
          activeTrackId={effectiveCaptionTrackId}
          captionTracks={captionTracks.length > 0 ? captionTracks : DEFAULT_CAPTION_TRACKS}
          onChangeTrackId={setActiveCaptionTrackId}
          searchQuery={searchQuery}
          {...(playheadFrame !== undefined ? { playheadFrame } : {})}
          playheadFrameRef={playheadFrameRef}
          isPlaying={isPlaying}
          disabled={disabled}
          selectedCueId={selectedCueId}
          selectedCueSeq={selectedCueSeq}
          onSelectCue={onSelectCue}
          onSeekFrame={onSeekFrame}
          onUpdateCaptions={onUpdateCaptions}
          onSaveItemTranscript={onSaveItemTranscript}
          onOpenTranscriptWorkspace={onOpenTranscriptWorkspace}
          onToast={onToast}
        />
      ) : (
        <>
          {onOpenTranscriptWorkspace && (
            <button
              type="button"
              className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
              style={{ width: '100%' }}
              disabled={disabled}
              onClick={onOpenTranscriptWorkspace}
            >
              <Mic size={14} />
              <span>{tt('本地语音转文字 / 删词剪辑 / 静音清理', 'Voice to Text / Text Cut / Silence Trim')}</span>
            </button>
          )}

          <div className="zrjd-field">
            <span>{tt('字幕开关', 'Captions')}</span>
            <button
              className={`zrjd-btn zrjd-btn-sm ${caps?.enabled ? 'zrjd-btn-primary' : ''}`}
              disabled={disabled}
              onClick={() =>
                void onUpdateCaptions({
                  action: caps?.enabled ? 'disable' : 'enable',
                  captionTrackId: effectiveCaptionTrackId,
                })
              }
            >
              {caps?.enabled
                ? tt('已开启字幕（点击关闭）', 'Captions On (Click to Disable)')
                : tt('未开启字幕（点击开启）', 'Captions Off (Click to Enable)')}
            </button>
          </div>

          <div className="zrjd-group-title">{tt('22 套字幕样式', '22 Caption Styles')}</div>
          <div className="zrjd-card-grid">
            {matchedCapStyles.length === 0 ? (
              <div className="zrjd-empty-hint" style={{ gridColumn: '1 / -1' }}>
                {tt('未找到匹配的字幕样式', 'No matching caption styles')}
              </div>
            ) : (
              matchedCapStyles.map((st) => {
                const styleTitle = locale === 'en' ? st.label : st.labelZh;
                const styleSize = formatFontSizeScale(captionRatioToScale(st.fontSize));
                const styleHint = tCatalog(st.hint, locale);
                return (
                  <button
                    key={st.id}
                    className={`zrjd-lib-item-btn ${caps?.template === st.id ? 'selected' : ''}`}
                    disabled={disabled}
                    onClick={() => {
                      void (async () => {
                        if (!caps?.enabled) {
                          await onUpdateCaptions({
                            action: 'enable',
                            captionTrackId: effectiveCaptionTrackId,
                            templatePreset: st.id,
                          });
                        } else {
                          await onUpdateCaptions({
                            action: 'template',
                            captionTrackId: effectiveCaptionTrackId,
                            templatePreset: st.id,
                          });
                        }
                      })();
                    }}
                  >
                    <span className="zrjd-lib-item-name">{styleTitle}</span>
                    <span className="zrjd-lib-item-desc">
                      {tt('字号 {size} · {hint}', 'Size {size} · {hint}', {
                        size: styleSize,
                        hint: styleHint,
                      })}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="zrjd-group-title">{tt('导入 SRT 字幕文本', 'Import SRT Subtitles')}</div>
          <textarea
            className="zrjd-textarea"
            rows={4}
            placeholder={tt(
              '1\n00:00:00,000 --> 00:00:02,500\n这里粘贴 SRT 字幕内容',
              '1\n00:00:00,000 --> 00:00:02,500\nPaste SRT subtitle content here',
            )}
            value={srtText}
            onChange={(e) => setSrtText(e.target.value)}
          />
          <button
            className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
            disabled={disabled || !srtText.trim()}
            onClick={() => {
              void (async () => {
                const ok = await onUpdateCaptions({
                  action: 'import_srt',
                  captionTrackId: effectiveCaptionTrackId,
                  json: JSON.stringify({ srt: srtText }),
                });
                if (ok !== false) {
                  setSrtText('');
                  onToast?.(tt('已导入字幕并开启显示', 'Imported and enabled captions'));
                }
              })();
            }}
          >
            {tt('导入字幕并开启', 'Import & Enable Captions')}
          </button>
        </>
      )}
    </div>
  );
});
