import { memo } from 'react';
import { AUDIO_TRANSITION_ORDER, TRANSITION_LABELS, TRANSITION_ORDER } from '../../../core/catalogs';
import { tCatalog } from '../../i18n/dict';
import { useT } from '../../i18n/locale';
import { TransitionMiniPreview } from './LibraryLivePreviews';

export interface TransitionsTabProps {
  searchQuery: string;
  disabled: boolean;
  hasSelectedItem: boolean;
  onApplyTransition: (transitionType: string) => Promise<void>;
}

export const TransitionsTab = memo(function TransitionsTab({
  searchQuery,
  disabled,
  hasSelectedItem,
  onApplyTransition,
}: TransitionsTabProps) {
  const { locale, tt } = useT();
  const q = searchQuery.trim().toLowerCase();

  const matchedVisualTr = TRANSITION_ORDER.filter((t) => {
    if (!q) return true;
    const zhLabel = TRANSITION_LABELS[t];
    const enLabel = tCatalog(zhLabel, 'en').toLowerCase();
    return t.includes(q) || zhLabel.toLowerCase().includes(q) || enLabel.includes(q);
  });

  const matchedAudioTr = AUDIO_TRANSITION_ORDER.filter((t) => {
    if (!q) return true;
    const zhLabel = TRANSITION_LABELS[t];
    const enLabel = tCatalog(zhLabel, 'en').toLowerCase();
    const audioDesc = tt(
      '让两段声音自然渐弱渐强衔接',
      'Smooth volume crossfade between audio clips',
    ).toLowerCase();
    return (
      t.includes(q) ||
      zhLabel.toLowerCase().includes(q) ||
      enLabel.includes(q) ||
      audioDesc.includes(q)
    );
  });

  const noClipTitle = tt(
    '请先在时间轴选中一个片段，再点击添加转场',
    'Select a clip on the timeline first to add a transition',
  );

  return (
    <div className="zrjd-lib-section">
      {matchedVisualTr.length === 0 && matchedAudioTr.length === 0 && (
        <div className="zrjd-empty-hint">{tt('未找到匹配的转场效果', 'No matching transitions found')}</div>
      )}
      {matchedVisualTr.length > 0 && (
        <>
          <div className="zrjd-group-title">
            {tt('画面转场 ({count})', 'Visual Transitions ({count})', {
              count: matchedVisualTr.length,
            })}
          </div>
          <div className="zrjd-card-grid">
            {matchedVisualTr.map((t) => {
              const trLabel = tCatalog(TRANSITION_LABELS[t], locale);
              return (
                <button
                  key={t}
                  type="button"
                  className="zrjd-lib-item-btn zrjd-lib-preview-card"
                  disabled={disabled}
                  style={!hasSelectedItem ? { opacity: 0.65 } : undefined}
                  title={!hasSelectedItem ? noClipTitle : trLabel}
                  onClick={() => void onApplyTransition(t)}
                >
                  <TransitionMiniPreview transitionType={t} />
                  <span className="zrjd-lib-item-name">{trLabel}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
      {matchedAudioTr.length > 0 && (
        <>
          <div className="zrjd-group-title">{tt('声音过渡', 'Audio Transitions')}</div>
          <div className="zrjd-card-grid">
            {matchedAudioTr.map((t) => {
              const trLabel = tCatalog(TRANSITION_LABELS[t], locale);
              return (
                <button
                  key={t}
                  type="button"
                  className="zrjd-lib-item-btn zrjd-lib-preview-card"
                  disabled={disabled}
                  style={!hasSelectedItem ? { opacity: 0.65 } : undefined}
                  title={!hasSelectedItem ? noClipTitle : trLabel}
                  onClick={() => void onApplyTransition(t)}
                >
                  <TransitionMiniPreview transitionType={t} />
                  <span className="zrjd-lib-item-name">{trLabel}</span>
                  <span className="zrjd-lib-item-desc">
                    {tt('让两段声音自然渐弱渐强衔接', 'Smooth volume crossfade between audio clips')}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
});
