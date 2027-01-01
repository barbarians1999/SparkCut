import { memo, useEffect, useRef, useState } from 'react';
import { Film, Plus, Type } from 'lucide-react';
import type { TimelineItem, TrackId } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { TEXT_DESIGN_PX_DEFAULT } from '../../utils/fontSizeScale';
import {
  DEFAULT_TEXT_STYLE_CARDS,
  SAVED_TEXT_STYLES_EVENT,
  extractTextStyleProps,
  loadUserSavedTextStyles,
  renameUserTextStyle,
  saveUserTextStyle,
  type SavedTextStyleItem,
} from '../../utils/savedTextStyles';
import { PillSelect, type PillSelectOption } from '../ui/PillSelect';

export interface AuthoringTabProps {
  searchQuery: string;
  disabled: boolean;
  fps: number;
  selectedItem: TimelineItem | null;
  targetVideoTrack: TrackId;
  videoTrackOptions: PillSelectOption[];
  onTargetTrackSelect: (kind: 'video' | 'audio', val: string) => void;
  getPlayheadFrame: () => number;
  onAddAuthoredItem: (entry: Record<string, unknown>) => Promise<void>;
  onUpdateTextProps?: (itemId: string, propsPatch: Record<string, unknown>) => Promise<void>;
  onToast?: (msg: string) => void;
  onOpenTextStyleMenu: (info: { x: number; y: number; item: SavedTextStyleItem }) => void;
  renameRequest?: { id: string; name: string; seq: number } | null;
}

export const AuthoringTab = memo(function AuthoringTab({
  searchQuery,
  disabled,
  fps,
  selectedItem,
  targetVideoTrack,
  videoTrackOptions,
  onTargetTrackSelect,
  getPlayheadFrame,
  onAddAuthoredItem,
  onUpdateTextProps,
  onToast,
  onOpenTextStyleMenu,
  renameRequest,
}: AuthoringTabProps) {
  const { tt } = useT();
  const q = searchQuery.trim().toLowerCase();

  const [userTextStyles, setUserTextStyles] = useState<SavedTextStyleItem[]>(() =>
    loadUserSavedTextStyles(),
  );
  const [renamingStyleId, setRenamingStyleId] = useState<string | null>(null);
  const [renamingStyleName, setRenamingStyleName] = useState('');
  const renamingStyleComposingRef = useRef(false);

  useEffect(() => {
    const syncStyles = () => setUserTextStyles(loadUserSavedTextStyles());
    window.addEventListener(SAVED_TEXT_STYLES_EVENT, syncStyles);
    window.addEventListener('storage', syncStyles);
    return () => {
      window.removeEventListener(SAVED_TEXT_STYLES_EVENT, syncStyles);
      window.removeEventListener('storage', syncStyles);
    };
  }, []);

  useEffect(() => {
    if (!renameRequest) return;
    setRenamingStyleId(renameRequest.id);
    setRenamingStyleName(renameRequest.name);
  }, [renameRequest]);

  const allStyleCards = [...userTextStyles, ...DEFAULT_TEXT_STYLE_CARDS];
  const matchedStyles = allStyleCards.filter((st) => (!q ? true : st.name.toLowerCase().includes(q)));

  return (
    <div className="zrjd-lib-section">
      <div className="zrjd-lib-target-bar" data-lib-target-bar="authoring">
        <span className="zrjd-lib-target-label">
          <Film size={12} className="zrjd-lib-target-icon is-video" />
          {tt('目标轨道', 'Target Track')}
        </span>
        <PillSelect
          size="sm"
          className="zrjd-lib-target-select"
          data-lib-target-select="authoring-video"
          aria-label={tt('目标视频轨', 'Target Video Track')}
          disabled={disabled || videoTrackOptions.length === 0}
          value={targetVideoTrack}
          options={videoTrackOptions}
          onChange={(val) => onTargetTrackSelect('video', val)}
        />
      </div>

      <button
        type="button"
        className="zrjd-btn zrjd-btn-primary"
        style={{ width: '100%' }}
        disabled={disabled}
        onClick={() =>
          void onAddAuthoredItem({
            type: 'text',
            track: targetVideoTrack,
            startFrame: getPlayheadFrame(),
            durationInFrames: fps * 4,
            text: tt('输入文字内容', 'Enter Text'),
            fontSize: TEXT_DESIGN_PX_DEFAULT,
            textStylePreset: 'clean',
          })
        }
      >
        <Plus size={15} />
        {tt('插入文字', 'Insert Text')}
      </button>

      <div className="zrjd-group-title">
        <Type size={13} />{' '}
        {tt('我的文字样式 ({count})', 'My Text Styles ({count})', {
          count: allStyleCards.length,
        })}
      </div>

      <button
        type="button"
        className="zrjd-btn"
        style={{ width: '100%' }}
        disabled={disabled}
        onClick={() => {
          const base =
            selectedItem?.kind === 'text'
              ? extractTextStyleProps({
                  ...((selectedItem.props ?? {}) as Record<string, unknown>),
                })
              : { ...DEFAULT_TEXT_STYLE_CARDS[0]!.style };
          const existing = userTextStyles.length + 1;
          const saved = saveUserTextStyle(tt('我的样式 {n}', 'My Style {n}', { n: existing }), base);
          setUserTextStyles(loadUserSavedTextStyles());
          setRenamingStyleName(saved.name);
          setRenamingStyleId(saved.id);
        }}
      >
        <Plus size={15} />
        {tt('新建样式', 'New Style')}
      </button>

      <div className="zrjd-card-grid">
        {matchedStyles.map((card) => {
          const st = card.style;
          const bgOp = Number(st.backgroundOpacity ?? 0);
          const rawStrokeW = Number(st.strokeWidth ?? 0);
          const hasStroke = rawStrokeW > 0;
          const previewStrokePx = Math.min(6, Math.max(1, Number((rawStrokeW * 0.45).toFixed(1))));
          const bgCss = bgOp > 0 ? String(st.backgroundColor ?? '#111111') : 'transparent';
          const applyCardStyle = () => {
            if (selectedItem?.kind === 'text' && onUpdateTextProps) {
              void onUpdateTextProps(selectedItem.id, {
                accentBarPosition: 'none',
                strikeAnimated: false,
                highlightAnimated: false,
                underlineMode: 'none',
                ...st,
              });
              onToast?.(tt('已套用文字样式：{name}', 'Applied style: {name}', { name: card.name }));
            } else {
              void onAddAuthoredItem({
                type: 'text',
                track: targetVideoTrack,
                startFrame: getPlayheadFrame(),
                durationInFrames: fps * 4,
                text: card.name,
                fontSize: TEXT_DESIGN_PX_DEFAULT,
                ...st,
              });
            }
          };

          if (renamingStyleId === card.id) {
            return (
              <div
                key={card.id}
                className="zrjd-lib-item-btn"
                style={{ gap: 6, cursor: 'default' }}
              >
                <input
                  type="text"
                  className="zrjd-input zrjd-input-sm"
                  value={renamingStyleName}
                  autoFocus
                  onChange={(e) => setRenamingStyleName(e.target.value)}
                  onCompositionStart={() => {
                    renamingStyleComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    renamingStyleComposingRef.current = false;
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.nativeEvent.isComposing ||
                      renamingStyleComposingRef.current ||
                      e.keyCode === 229
                    ) {
                      return;
                    }
                    if (e.key === 'Enter') {
                      renameUserTextStyle(card.id, renamingStyleName);
                      setRenamingStyleId(null);
                    } else if (e.key === 'Escape') {
                      setRenamingStyleId(null);
                    }
                  }}
                />
                <div style={{ display: 'flex', gap: 4 }}>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                    style={{ flex: 1, height: 24, fontSize: 11 }}
                    onClick={() => {
                      renameUserTextStyle(card.id, renamingStyleName);
                      setRenamingStyleId(null);
                    }}
                  >
                    {tt('确定', 'OK')}
                  </button>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-sm"
                    style={{ flex: 1, height: 24, fontSize: 11 }}
                    onClick={() => setRenamingStyleId(null)}
                  >
                    {tt('取消', 'Cancel')}
                  </button>
                </div>
              </div>
            );
          }

          return (
            <button
              key={card.id}
              type="button"
              className="zrjd-lib-item-btn zrjd-text-style-card"
              disabled={disabled}
              onClick={applyCardStyle}
              onContextMenu={(e) => {
                e.preventDefault();
                onOpenTextStyleMenu({ x: e.clientX, y: e.clientY, item: card });
              }}
              title={tt(
                '点击套用或插入（右键可管理自定义样式）',
                'Click to apply/insert (right-click for options)',
              )}
            >
              <div className="zrjd-text-style-preview">
                <span
                  style={{
                    color: String(st.color ?? '#ffffff'),
                    fontWeight: Number(st.fontWeight ?? 400),
                    fontStyle: st.fontStyle === 'italic' ? 'italic' : 'normal',
                    textDecoration: st.textDecoration === 'underline' ? 'underline' : 'none',
                    backgroundColor: bgCss,
                    padding: bgOp > 0 ? '2px 8px' : '0',
                    borderRadius: bgOp > 0 ? 6 : 0,
                    paintOrder: 'stroke fill',
                    WebkitTextStroke: hasStroke
                      ? `${previewStrokePx}px ${String(st.strokeColor ?? '#000000')}`
                      : undefined,
                    textShadow:
                      st.shadowEnabled !== false && bgOp === 0
                        ? '0 1px 4px rgba(0,0,0,0.8)'
                        : undefined,
                  }}
                >
                  Aa {tt('标题', 'Title')}
                </span>
              </div>
              <span className="zrjd-lib-item-name">
                {card.name}
                {!card.builtin ? ` · ${tt('自存', 'Saved')}` : ''}
              </span>
            </button>
          );
        })}
        {q && matchedStyles.length === 0 && (
          <div className="zrjd-empty-hint" style={{ gridColumn: '1 / -1' }}>
            {tt('未找到匹配的文字样式', 'No matching text styles')}
          </div>
        )}
      </div>
    </div>
  );
});
