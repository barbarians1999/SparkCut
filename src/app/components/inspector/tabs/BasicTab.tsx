import { useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import {
  CLIP_BLEND_MODES,
  EXPLAINER_CARD_STYLE_OPTIONS,
  EXPLAINER_THEMES,
  EXPLAINER_THEME_OPTIONS,
  PAPER_PRESET_IDS,
  TEXT_STYLE_PRESETS,
  VECTOR_SHAPE_KINDS,
  captionStyleFor,
} from '../../../../core/catalogs';
import type { CaptionsData, ClipBlendMode, TimelineDoc, TimelineItem } from '../../../../core/types';
import { resolveTextStyle } from '../../../../layers/textAndShapes';
import { PillSelect } from '../../ui/PillSelect';
import { SegmentedTabsContainer } from '../../ui/SegmentedTabs';
import { tCatalog } from '../../../i18n/dict';
import { useT } from '../../../i18n/locale';
import { saveUserTextStyle } from '../../../utils/savedTextStyles';
import {
  CAPTION_SCALE_MAX,
  CAPTION_SCALE_MIN,
  CAPTION_SCALE_STEP,
  TEXT_DESIGN_PX_DEFAULT,
  TEXT_SCALE_MAX,
  TEXT_SCALE_MIN,
  TEXT_SCALE_STEP,
  captionRatioToScale,
  captionScaleToRatio,
  formatFontSizeScale,
  textPxToScale,
  textScaleToPx,
} from '../../../utils/fontSizeScale';
import {
  buildFontWeightSelectOptions,
  normalizeFontWeight,
  resolveFontWeightForSelection,
} from '../../../utils/fontWeight';
import { FontPickerDropdown } from '../../FontPickerModal';
import {
  type InspectorSectionComponent,
  type RenderAnimatableScalarRow,
  type RenderFrameTimingFields,
  type RenderScalarRow,
  type SharedNumberValue,
  explainerStyleLabel,
  explainerThemeLabel,
  paperPresetLabel,
  textStylePresetLabel,
  toHexColor,
} from '../inspectorUtils';

export interface BasicTabProps {
  timeline: TimelineDoc;
  primaryItem: TimelineItem;
  activeItems: TimelineItem[];
  selectedExplainers: TimelineItem[];
  isMulti: boolean;
  controlsDisabled: boolean;
  decodeBaseUrl?: string;
  decodeToken?: string;
  hasSpeedTab: boolean;
  hasBasicTransformChange: boolean;
  has25DChange: boolean;
  hasLayerStylingChange: boolean;
  sharedX: SharedNumberValue;
  sharedY: SharedNumberValue;
  sharedScaleX: SharedNumberValue;
  sharedScaleY: SharedNumberValue;
  sharedRot: SharedNumberValue;
  sharedOpacity: SharedNumberValue;
  sharedPersp: SharedNumberValue;
  sharedRotX: SharedNumberValue;
  sharedRotY: SharedNumberValue;
  sharedSkewX: SharedNumberValue;
  sharedPosterize: SharedNumberValue;
  commitItemPatch: (patch: Record<string, unknown>) => Promise<void>;
  commitPropsPatch: (propsPatch: Record<string, unknown>) => Promise<void>;
  commitExplainerBatchProps: (propsPatch: Record<string, unknown>) => Promise<void>;
  onUpdateItemProps: (itemId: string, propsPatch: Record<string, unknown>) => Promise<void>;
  onToast?: (msg: string) => void;
  Section: InspectorSectionComponent;
  renderScalarRow: RenderScalarRow;
  renderAnimatableScalarRow: RenderAnimatableScalarRow;
  renderFrameTimingFields: RenderFrameTimingFields;
}

function hasActiveTextAnnotation(rawProps: Record<string, unknown> | undefined): boolean {
  const resolved = resolveTextStyle(rawProps ?? {});
  return (
    resolved.strikeAnimated ||
    resolved.highlightAnimated ||
    resolved.underlineMode !== 'none'
  );
}

function parseUnderlineTimesInput(raw: string): number[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/[,，\s]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
}

export function BasicTab({
  timeline,
  primaryItem,
  selectedExplainers,
  isMulti,
  controlsDisabled,
  decodeBaseUrl,
  decodeToken,
  hasSpeedTab,
  hasBasicTransformChange,
  has25DChange,
  hasLayerStylingChange,
  sharedX,
  sharedY,
  sharedScaleX,
  sharedScaleY,
  sharedRot,
  sharedOpacity,
  sharedPersp,
  sharedRotX,
  sharedRotY,
  sharedSkewX,
  sharedPosterize,
  commitItemPatch,
  commitPropsPatch,
  commitExplainerBatchProps,
  onUpdateItemProps,
  onToast,
  Section,
  renderScalarRow,
  renderAnimatableScalarRow,
  renderFrameTimingFields,
}: BasicTabProps) {
  const { locale, tt } = useT();
  const [saveStyleOpen, setSaveStyleOpen] = useState(false);
  const [saveStyleName, setSaveStyleName] = useState('');
  const [textContentDraft, setTextContentDraft] = useState(() => String(primaryItem.props?.text ?? ''));
  const textContentComposingRef = useRef(false);
  const [textStrokeOpen, setTextStrokeOpen] = useState(true);
  const [textBgCardOpen, setTextBgCardOpen] = useState(
    () => Number(primaryItem.props?.backgroundOpacity ?? 0) > 0,
  );
  const [textAnnotationOpen, setTextAnnotationOpen] = useState(
    () => primaryItem.kind === 'text' && hasActiveTextAnnotation(primaryItem.props),
  );
  const [underlineTimesDraft, setUnderlineTimesDraft] = useState(() =>
    resolveTextStyle(primaryItem.props ?? {}).underlineLineTimesSec.join(', '),
  );
  const underlineTimesEditingRef = useRef(false);

  useEffect(() => {
    setTextBgCardOpen(Number(primaryItem.props?.backgroundOpacity ?? 0) > 0);
    setTextAnnotationOpen(
      primaryItem.kind === 'text' && hasActiveTextAnnotation(primaryItem.props),
    );
  }, [primaryItem.id]);

  useEffect(() => {
    if (!underlineTimesEditingRef.current) {
      setUnderlineTimesDraft(
        resolveTextStyle(primaryItem.props ?? {}).underlineLineTimesSec.join(', '),
      );
    }
  }, [primaryItem.id, primaryItem.props?.underlineLineTimesSec]);

  useEffect(() => {
    if (!textContentComposingRef.current) {
      setTextContentDraft(String(primaryItem.props?.text ?? ''));
    }
  }, [primaryItem.id, primaryItem.props?.text]);

  const tr = primaryItem.transform ?? {};
  const props = primaryItem.props ?? {};

  const capData =
    primaryItem.kind === 'captions'
      ? ((props.captions as Partial<CaptionsData> | undefined) ?? timeline.captions)
      : null;
  const capStyleDef = capData ? captionStyleFor(capData.template) : null;
  const capRatio = capData?.styleOverride?.fontSize ?? capStyleDef?.fontSize ?? 0.04;
  const capScale = captionRatioToScale(capRatio);
  const capClipFontWeight = normalizeFontWeight(
    capData?.styleOverride?.fontWeight ?? capStyleDef?.fontWeight,
    400,
  );

  const renderTextControlsSection = () => {
    const textAlign =
      props.align === 'left' || props.align === 'right' || props.align === 'center'
        ? props.align
        : 'center';
    const textFontWeight = normalizeFontWeight(props.fontWeight, 400);
    const isBold = textFontWeight >= 700;
    const isItalic = props.fontStyle === 'italic';
    const isUnderline = props.textDecoration === 'underline';
    const writingMode = props.writingMode === 'vertical-rl' ? 'vertical-rl' : 'horizontal';
    const strokeW = Number(props.strokeWidth ?? 0);
    const shadowEnabled = props.shadowEnabled !== false;
    const bgOpacity = Number(props.backgroundOpacity ?? 0);
    const resolvedText = resolveTextStyle(props);
    const clipDurSec = Math.max(
      0.5,
      Number(((primaryItem.durationInFrames || 150) / Math.max(1, timeline.fps || 30)).toFixed(2)),
    );
    const maxAnnoStartSec = Math.min(
      60,
      Math.max(
        10,
        Math.ceil(clipDurSec),
        Math.ceil(resolvedText.strikeStartSec),
        Math.ceil(resolvedText.highlightStartSec),
      ),
    );
    const commitUnderlineTimes = () => {
      const parsed = parseUnderlineTimesInput(underlineTimesDraft);
      setUnderlineTimesDraft(parsed.join(', '));
      void commitPropsPatch({ underlineLineTimesSec: parsed });
    };

    return (
      <Section
        title={tt('文字', 'Text')}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={controlsDisabled}
        onReset={() =>
          void commitPropsPatch({
            textStylePreset: 'clean',
            fontSize: TEXT_DESIGN_PX_DEFAULT,
            color: '#ffffff',
            align: 'center',
            writingMode: 'horizontal',
            fontWeight: 400,
            fontStyle: 'normal',
            textDecoration: 'none',
            letterSpacing: 0,
            lineHeight: 1.2,
            strokeColor: '#111111',
            strokeWidth: 0,
            shadowEnabled: true,
            shadowOpacity: 55,
            shadowBlur: 16,
            backgroundOpacity: 0,
            accentBarPosition: 'none',
            strikeAnimated: false,
            highlightAnimated: false,
            underlineMode: 'none',
          })
        }
      >
        <label className="zrjd-field">
          <span>{tt('样式预设', 'Style Preset')}</span>
          <PillSelect
            disabled={controlsDisabled}
            value={typeof props.textStylePreset === 'string' ? props.textStylePreset : ''}
            aria-label={tt('样式预设', 'Style Preset')}
            onChange={(val) => {
              const preset = TEXT_STYLE_PRESETS.find((entry) => entry.id === val);
              if (!preset) return;
              void commitPropsPatch({
                strikeAnimated: false,
                highlightAnimated: false,
                underlineMode: 'none',
                textStylePreset: preset.id,
                ...preset.patch,
              });
              if (
                preset.patch.strikeAnimated === true ||
                preset.patch.highlightAnimated === true ||
                (typeof preset.patch.underlineMode === 'string' &&
                  preset.patch.underlineMode !== 'none')
              ) {
                setTextAnnotationOpen(true);
              }
            }}
            options={[
              { value: '', label: tt('自定义样式', 'Custom') },
              ...TEXT_STYLE_PRESETS.map((preset) => ({
                value: preset.id,
                label: textStylePresetLabel(preset.id, preset.label, locale),
              })),
            ]}
          />
        </label>

        <label className="zrjd-field">
          <span>{tt('文字内容', 'Text Content')}</span>
          <textarea
            className="zrjd-textarea"
            rows={2}
            disabled={controlsDisabled}
            value={textContentDraft}
            onCompositionStart={() => {
              textContentComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              textContentComposingRef.current = false;
              const val = e.currentTarget.value;
              setTextContentDraft(val);
              void commitPropsPatch({ text: val });
            }}
            onChange={(e) => {
              const val = e.target.value;
              setTextContentDraft(val);
              if (!textContentComposingRef.current && !(e.nativeEvent as InputEvent).isComposing) {
                void commitPropsPatch({ text: val });
              }
            }}
          />
        </label>

        <div className="zrjd-field">
          <span>{tt('字体样式', 'Font Family')}</span>
          <FontPickerDropdown
            aria-label={tt('字体样式', 'Font Family')}
            value={typeof props.fontFamily === 'string' ? props.fontFamily : ''}
            fontAssetId={typeof props.fontAssetId === 'string' ? props.fontAssetId : null}
            placeholder={tt('默认字体', 'Default Font')}
            sampleText={typeof props.text === 'string' ? props.text : undefined}
            previewWeight={textFontWeight}
            disabled={controlsDisabled}
            decodeBaseUrl={decodeBaseUrl}
            decodeToken={decodeToken}
            onSelect={(choice) =>
              void commitPropsPatch({
                fontFamily: choice.fontFamily,
                fontAssetId: choice.fontAssetId ?? undefined,
                fontWeight: resolveFontWeightForSelection(choice, textFontWeight),
              })
            }
          />
        </div>

        <label className="zrjd-field">
          <span>{tt('字重', 'Font Weight')}</span>
          <PillSelect
            disabled={controlsDisabled}
            value={String(textFontWeight)}
            aria-label={tt('字重', 'Font Weight')}
            options={buildFontWeightSelectOptions(textFontWeight, locale)}
            onChange={(val) => void commitPropsPatch({ fontWeight: Number(val) })}
          />
        </label>

        {renderScalarRow(
          tt('字号', 'Font Size'),
          textPxToScale(Number(props.fontSize ?? TEXT_DESIGN_PX_DEFAULT)),
          TEXT_SCALE_MIN,
          TEXT_SCALE_MAX,
          TEXT_SCALE_STEP,
          (scale) => void commitPropsPatch({ fontSize: textScaleToPx(scale) }),
          {
            defaultValue: textPxToScale(TEXT_DESIGN_PX_DEFAULT),
            formatVal: formatFontSizeScale,
          },
        )}

        <div className="zrjd-field">
          <span>{tt('颜色与对齐', 'Color & Alignment')}</span>
          <div className="zrjd-insp-style-pills">
            <label className="zrjd-insp-color-chip" title={tt('文字颜色', 'Text Color')}>
              <span>{tt('字色', 'Color')}</span>
              <input
                type="color"
                disabled={controlsDisabled}
                value={toHexColor(props.color, '#ffffff')}
                onChange={(e) => void commitPropsPatch({ color: e.target.value })}
              />
            </label>
            <SegmentedTabsContainer
              activeKey={textAlign}
              className="zrjd-insp-segmented"
              role="group"
              aria-label={tt('对齐', 'Alignment')}
            >
              {(['left', 'center', 'right'] as const).map((al) => (
                <button
                  key={al}
                  type="button"
                  disabled={controlsDisabled}
                  aria-pressed={textAlign === al}
                  onClick={() => void commitPropsPatch({ align: al })}
                >
                  {al === 'left' ? tt('左', 'L') : al === 'center' ? tt('中', 'C') : tt('右', 'R')}
                </button>
              ))}
            </SegmentedTabsContainer>
            <div className="zrjd-insp-segmented" role="group" aria-label={tt('粗斜下划线', 'Font Style')}>
              <button
                type="button"
                disabled={controlsDisabled}
                aria-pressed={isBold}
                title={tt('粗体', 'Bold')}
                onClick={() => void commitPropsPatch({ fontWeight: isBold ? 400 : 700 })}
              >
                B
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                aria-pressed={isItalic}
                title={tt('斜体', 'Italic')}
                onClick={() => void commitPropsPatch({ fontStyle: isItalic ? 'normal' : 'italic' })}
              >
                I
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                aria-pressed={isUnderline}
                title={tt('下划线', 'Underline')}
                onClick={() =>
                  void commitPropsPatch({ textDecoration: isUnderline ? 'none' : 'underline' })
                }
              >
                U
              </button>
            </div>
          </div>
        </div>

        <div className="zrjd-field">
          <span>{tt('排版方向', 'Writing Mode')}</span>
          <SegmentedTabsContainer
            activeKey={writingMode}
            className="zrjd-insp-segmented"
            role="group"
            aria-label={tt('排版方向', 'Writing Mode')}
          >
            <button
              type="button"
              disabled={controlsDisabled}
              aria-pressed={writingMode === 'horizontal'}
              onClick={() => void commitPropsPatch({ writingMode: 'horizontal' })}
            >
              {tt('横排', 'Horizontal')}
            </button>
            <button
              type="button"
              disabled={controlsDisabled}
              aria-pressed={writingMode === 'vertical-rl'}
              title={tt('竖排（从右到左）', 'Vertical (Right to Left)')}
              onClick={() => void commitPropsPatch({ writingMode: 'vertical-rl' })}
            >
              {tt('竖排', 'Vertical')}
            </button>
          </SegmentedTabsContainer>
        </div>

        {renderScalarRow(
          tt('字距 (px)', 'Letter Spacing'),
          Number(props.letterSpacing ?? 0),
          -10,
          40,
          1,
          (v) => void commitPropsPatch({ letterSpacing: v }),
          { defaultValue: 0 },
        )}
        {renderScalarRow(
          tt('行距', 'Line Height'),
          Number(props.lineHeight ?? 1.2),
          0.6,
          3,
          0.05,
          (v) => void commitPropsPatch({ lineHeight: v }),
          { defaultValue: 1.2, formatVal: (v) => v.toFixed(2) },
        )}
        {(() => {
          const isVertical = writingMode === 'vertical-rl';
          const designW = primaryItem.width && primaryItem.width > 0 ? primaryItem.width : 1920;
          const designH = primaryItem.height && primaryItem.height > 0 ? primaryItem.height : 1080;
          const refDim = isVertical ? designH : designW;
          const defaultAutoSpan = Math.max(120, refDim - 192);
          const curMaxSpan =
            typeof props.maxWidth === 'number' &&
            Number.isFinite(props.maxWidth) &&
            props.maxWidth > 0
              ? props.maxWidth
              : defaultAutoSpan;
          const defaultPct = Math.round((defaultAutoSpan / refDim) * 100);
          return renderScalarRow(
            isVertical ? tt('竖排栏高 (%)', 'Column Height (%)') : tt('文本框宽度 (%)', 'Text Box Width (%)'),
            Math.round((curMaxSpan / refDim) * 100),
            10,
            100,
            1,
            (pct) => void commitPropsPatch({ maxWidth: Math.round((pct / 100) * refDim) }),
            { defaultValue: defaultPct, formatVal: (v) => `${Math.round(v)}%` },
          );
        })()}

        <details
          className="zrjd-insp-subdetails"
          open={textStrokeOpen}
          onToggle={(e) => setTextStrokeOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>{tt('描边与阴影', 'Stroke & Shadow')}</summary>
          <div className="zrjd-insp-subdetails-body">
            <div className="zrjd-insp-style-pills">
              <label className="zrjd-insp-color-chip">
                <span>{tt('描边色', 'Stroke')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.strokeColor, '#111111')}
                  onChange={(e) => void commitPropsPatch({ strokeColor: e.target.value })}
                />
              </label>
              <label className="zrjd-check-row" style={{ marginLeft: 'auto' }}>
                <input
                  type="checkbox"
                  disabled={controlsDisabled}
                  checked={shadowEnabled}
                  onChange={(e) => void commitPropsPatch({ shadowEnabled: e.target.checked })}
                />
                <span>{tt('开启阴影', 'Shadow')}</span>
              </label>
            </div>
            {renderScalarRow(
              tt('描边粗细 (px)', 'Stroke Width'),
              strokeW,
              0,
              30,
              1,
              (v) => void commitPropsPatch({ strokeWidth: v }),
              { defaultValue: 0 },
            )}
            {shadowEnabled && (
              <>
                {renderScalarRow(
                  tt('阴影不透明度 (%)', 'Shadow Opacity'),
                  Number(props.shadowOpacity ?? 55),
                  0,
                  100,
                  1,
                  (v) => void commitPropsPatch({ shadowOpacity: v }),
                  { defaultValue: 55, formatVal: (v) => `${Math.round(v)}%` },
                )}
                {renderScalarRow(
                  tt('阴影模糊 (px)', 'Shadow Blur'),
                  Number(props.shadowBlur ?? 16),
                  0,
                  80,
                  1,
                  (v) => void commitPropsPatch({ shadowBlur: v }),
                  { defaultValue: 16 },
                )}
              </>
            )}
          </div>
        </details>

        <details
          className="zrjd-insp-subdetails"
          open={textBgCardOpen}
          onToggle={(e) => setTextBgCardOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>{tt('底色卡片背景', 'Background Card')}</summary>
          <div className="zrjd-insp-subdetails-body">
            <div className="zrjd-insp-style-pills">
              <label className="zrjd-insp-color-chip">
                <span>{tt('底色', 'Fill')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.backgroundColor, '#111111')}
                  onChange={(e) =>
                    void commitPropsPatch({
                      backgroundColor: e.target.value,
                      ...(bgOpacity === 0
                        ? {
                            backgroundOpacity: 86,
                            backgroundPaddingX: Number(props.backgroundPaddingX ?? 20) || 20,
                            backgroundPaddingY: Number(props.backgroundPaddingY ?? 12) || 12,
                            backgroundRadius: Number(props.backgroundRadius ?? 8) || 8,
                          }
                        : {}),
                    })
                  }
                />
              </label>
            </div>
            {renderScalarRow(
              tt('底色不透明度 (%)', 'Card Opacity'),
              bgOpacity,
              0,
              100,
              1,
              (v) =>
                void commitPropsPatch({
                  backgroundOpacity: v,
                  ...(v > 0 &&
                  Number(props.backgroundPaddingX ?? 0) === 0 &&
                  Number(props.backgroundPaddingY ?? 0) === 0
                    ? { backgroundPaddingX: 20, backgroundPaddingY: 12, backgroundRadius: 8 }
                    : {}),
                }),
              { defaultValue: 0, formatVal: (v) => `${Math.round(v)}%` },
            )}
            {bgOpacity > 0 && (
              <>
                {renderScalarRow(
                  tt('横向留白 (px)', 'Padding X'),
                  Number(props.backgroundPaddingX ?? 20),
                  0,
                  80,
                  1,
                  (v) => void commitPropsPatch({ backgroundPaddingX: v }),
                  { defaultValue: 20 },
                )}
                {renderScalarRow(
                  tt('纵向留白 (px)', 'Padding Y'),
                  Number(props.backgroundPaddingY ?? 12),
                  0,
                  80,
                  1,
                  (v) => void commitPropsPatch({ backgroundPaddingY: v }),
                  { defaultValue: 12 },
                )}
                {renderScalarRow(
                  tt('圆角大小 (px)', 'Corner Radius'),
                  Number(props.backgroundRadius ?? 8),
                  0,
                  40,
                  1,
                  (v) => void commitPropsPatch({ backgroundRadius: v }),
                  { defaultValue: 8 },
                )}
              </>
            )}
          </div>
        </details>

        <details
          className="zrjd-insp-subdetails"
          open={textAnnotationOpen}
          onToggle={(e) => setTextAnnotationOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>{tt('动态标注 / 划线', 'Animated Annotations')}</summary>
          <div className="zrjd-insp-subdetails-body">
            <label className="zrjd-check-row">
              <input
                type="checkbox"
                disabled={controlsDisabled}
                checked={resolvedText.strikeAnimated}
                onChange={(e) =>
                  void commitPropsPatch(
                    e.target.checked
                      ? {
                          strikeAnimated: true,
                          strikeColor: resolvedText.strikeColor,
                          strikeThickness: resolvedText.strikeThickness,
                          strikeStartSec: resolvedText.strikeStartSec,
                          strikeDurationSec: resolvedText.strikeDurationSec,
                        }
                      : { strikeAnimated: false },
                  )
                }
              />
              <span>{tt('动态删除线', 'Animated Strikethrough')}</span>
            </label>
            {resolvedText.strikeAnimated && (
              <>
                <div className="zrjd-insp-style-pills">
                  <label className="zrjd-insp-color-chip">
                    <span>{tt('划线颜色', 'Strike Color')}</span>
                    <input
                      type="color"
                      disabled={controlsDisabled}
                      value={toHexColor(resolvedText.strikeColor, '#c83228')}
                      onChange={(e) => void commitPropsPatch({ strikeColor: e.target.value })}
                    />
                  </label>
                </div>
                {renderScalarRow(
                  tt('划线粗细 (px)', 'Strike Thickness'),
                  resolvedText.strikeThickness,
                  2,
                  24,
                  1,
                  (v) => void commitPropsPatch({ strikeThickness: v }),
                  { defaultValue: 6 },
                )}
                {renderScalarRow(
                  tt('开始时间 (秒)', 'Start Time (s)'),
                  resolvedText.strikeStartSec,
                  0,
                  maxAnnoStartSec,
                  0.05,
                  (v) => void commitPropsPatch({ strikeStartSec: Number(v.toFixed(2)) }),
                  { defaultValue: 0.4, formatVal: (v) => `${v.toFixed(2)}s` },
                )}
                {renderScalarRow(
                  tt('持续时长 (秒)', 'Duration (s)'),
                  resolvedText.strikeDurationSec,
                  0.08,
                  5,
                  0.05,
                  (v) => void commitPropsPatch({ strikeDurationSec: Number(v.toFixed(2)) }),
                  { defaultValue: 0.35, formatVal: (v) => `${v.toFixed(2)}s` },
                )}
              </>
            )}

            <div
              style={{
                borderTop: '1px solid var(--border-subtle)',
                paddingTop: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <label className="zrjd-check-row">
                <input
                  type="checkbox"
                  disabled={controlsDisabled}
                  checked={resolvedText.highlightAnimated}
                  onChange={(e) =>
                    void commitPropsPatch(
                      e.target.checked
                        ? {
                            highlightAnimated: true,
                            highlightColor: resolvedText.highlightColor,
                            highlightOpacity: resolvedText.highlightOpacity,
                            highlightHeightPct: resolvedText.highlightHeightPct,
                            highlightStartSec: resolvedText.highlightStartSec,
                            highlightDurationSec: resolvedText.highlightDurationSec,
                          }
                        : { highlightAnimated: false },
                    )
                  }
                />
                <span>{tt('荧光条高亮', 'Animated Highlight')}</span>
              </label>
              {resolvedText.highlightAnimated && (
                <>
                  <div className="zrjd-insp-style-pills">
                    <label className="zrjd-insp-color-chip">
                      <span>{tt('高亮颜色', 'Highlight Color')}</span>
                      <input
                        type="color"
                        disabled={controlsDisabled}
                        value={toHexColor(resolvedText.highlightColor, '#f5d547')}
                        onChange={(e) => void commitPropsPatch({ highlightColor: e.target.value })}
                      />
                    </label>
                  </div>
                  {renderScalarRow(
                    tt('高亮不透明度 (%)', 'Highlight Opacity'),
                    resolvedText.highlightOpacity,
                    0,
                    100,
                    1,
                    (v) => void commitPropsPatch({ highlightOpacity: v }),
                    { defaultValue: 62, formatVal: (v) => `${Math.round(v)}%` },
                  )}
                  {renderScalarRow(
                    tt('高亮高度 (%)', 'Highlight Height'),
                    resolvedText.highlightHeightPct,
                    15,
                    100,
                    1,
                    (v) => void commitPropsPatch({ highlightHeightPct: v }),
                    { defaultValue: 44, formatVal: (v) => `${Math.round(v)}%` },
                  )}
                  {renderScalarRow(
                    tt('开始时间 (秒)', 'Start Time (s)'),
                    resolvedText.highlightStartSec,
                    0,
                    maxAnnoStartSec,
                    0.05,
                    (v) => void commitPropsPatch({ highlightStartSec: Number(v.toFixed(2)) }),
                    { defaultValue: 0.15, formatVal: (v) => `${v.toFixed(2)}s` },
                  )}
                  {renderScalarRow(
                    tt('持续时长 (秒)', 'Duration (s)'),
                    resolvedText.highlightDurationSec,
                    0.08,
                    5,
                    0.05,
                    (v) => void commitPropsPatch({ highlightDurationSec: Number(v.toFixed(2)) }),
                    { defaultValue: 0.4, formatVal: (v) => `${v.toFixed(2)}s` },
                  )}
                </>
              )}
            </div>

            <div
              style={{
                borderTop: '1px solid var(--border-subtle)',
                paddingTop: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <label className="zrjd-check-row">
                <input
                  type="checkbox"
                  disabled={controlsDisabled}
                  checked={resolvedText.underlineMode === 'per-line-baseline'}
                  onChange={(e) =>
                    void commitPropsPatch(
                      e.target.checked
                        ? {
                            underlineMode: 'per-line-baseline',
                            underlineColor: resolvedText.underlineColor,
                            underlineThickness: resolvedText.underlineThickness,
                            underlineOffsetPx: resolvedText.underlineOffsetPx,
                            underlineDurationSec: resolvedText.underlineDurationSec,
                          }
                        : { underlineMode: 'none' },
                    )
                  }
                />
                <span>{tt('动态下划线', 'Animated Underline')}</span>
              </label>
              {resolvedText.underlineMode === 'per-line-baseline' && (
                <>
                  <div className="zrjd-insp-style-pills">
                    <label className="zrjd-insp-color-chip">
                      <span>{tt('下划线颜色', 'Underline Color')}</span>
                      <input
                        type="color"
                        disabled={controlsDisabled}
                        value={toHexColor(resolvedText.underlineColor, '#a62121')}
                        onChange={(e) => void commitPropsPatch({ underlineColor: e.target.value })}
                      />
                    </label>
                  </div>
                  {renderScalarRow(
                    tt('线条粗细 (px)', 'Line Thickness'),
                    resolvedText.underlineThickness,
                    1,
                    24,
                    1,
                    (v) => void commitPropsPatch({ underlineThickness: v }),
                    { defaultValue: 6 },
                  )}
                  {renderScalarRow(
                    tt('距文字偏移 (px)', 'Baseline Offset'),
                    resolvedText.underlineOffsetPx,
                    0,
                    32,
                    1,
                    (v) => void commitPropsPatch({ underlineOffsetPx: v }),
                    { defaultValue: 5 },
                  )}
                  {renderScalarRow(
                    tt('持续时长 (秒)', 'Duration (s)'),
                    resolvedText.underlineDurationSec,
                    0.05,
                    5,
                    0.05,
                    (v) => void commitPropsPatch({ underlineDurationSec: Number(v.toFixed(2)) }),
                    { defaultValue: 0.35, formatVal: (v) => `${v.toFixed(2)}s` },
                  )}
                  <label className="zrjd-field">
                    <span>{tt('逐行开始时间 (秒)', 'Per-Line Start (s)')}</span>
                    <input
                      type="text"
                      className="zrjd-input zrjd-input-sm"
                      disabled={controlsDisabled}
                      placeholder="0.2, 0.8"
                      title={tt(
                        '逗号分隔每行开始秒数，留空立即显示',
                        'Comma-separated start seconds per line; leave blank for immediate',
                      )}
                      value={underlineTimesDraft}
                      onFocus={() => {
                        underlineTimesEditingRef.current = true;
                      }}
                      onChange={(e) => setUnderlineTimesDraft(e.target.value)}
                      onBlur={() => {
                        underlineTimesEditingRef.current = false;
                        commitUnderlineTimes();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          underlineTimesEditingRef.current = false;
                          commitUnderlineTimes();
                          e.currentTarget.blur();
                        } else if (e.key === 'Escape') {
                          underlineTimesEditingRef.current = false;
                          setUnderlineTimesDraft(resolvedText.underlineLineTimesSec.join(', '));
                          e.currentTarget.blur();
                        }
                      }}
                    />
                  </label>
                </>
              )}
            </div>
          </div>
        </details>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
          {!saveStyleOpen ? (
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              disabled={controlsDisabled}
              onClick={() => {
                setSaveStyleName('');
                setSaveStyleOpen(true);
              }}
            >
              {tt('保存为我的文字样式', 'Save as My Text Style')}
            </button>
          ) : (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                type="text"
                className="zrjd-input zrjd-input-sm"
                placeholder={tt('样式名称（如：重点红底标题）', 'Style name...')}
                value={saveStyleName}
                onChange={(e) => setSaveStyleName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const saved = saveUserTextStyle(saveStyleName, props);
                    setSaveStyleOpen(false);
                    setSaveStyleName('');
                    onToast?.(tt('已保存样式：{name}', 'Saved style: {name}', { name: saved.name }));
                  } else if (e.key === 'Escape') {
                    setSaveStyleOpen(false);
                  }
                }}
              />
              <button
                type="button"
                className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                onClick={() => {
                  const saved = saveUserTextStyle(saveStyleName, props);
                  setSaveStyleOpen(false);
                  setSaveStyleName('');
                  onToast?.(tt('已保存样式：{name}', 'Saved style: {name}', { name: saved.name }));
                }}
              >
                {tt('保存', 'Save')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                onClick={() => setSaveStyleOpen(false)}
              >
                {tt('取消', 'Cancel')}
              </button>
            </div>
          )}
        </div>
      </Section>
    );
  };

  return (
    <>
      {primaryItem.kind === 'text' && renderTextControlsSection()}

      {primaryItem.kind === 'captions' && capData && (() => {
        const capClipColor = toHexColor(
          capData.styleOverride?.color ?? capStyleDef?.color,
          '#ffffff',
        );
        const capClipStrokeColor = toHexColor(
          capData.styleOverride?.strokeColor ?? capStyleDef?.strokeColor,
          '#000000',
        );
        const capClipStrokeWidth = Number(
          capData.styleOverride?.strokeWidth ?? capStyleDef?.strokeWidth ?? 0,
        );
        const patchCapClipStyle = (patch: Record<string, unknown>) =>
          void onUpdateItemProps(primaryItem.id, {
            captions: {
              ...capData,
              styleOverride: {
                ...(capData.styleOverride ?? {}),
                ...patch,
              },
            },
          });

        return (
          <Section title={tt('字幕字体与样式', 'Caption Font & Style')}>
            <div className="zrjd-field">
              <span>{tt('字幕字体', 'Caption Font')}</span>
              <FontPickerDropdown
                aria-label={tt('字幕字体', 'Caption Font')}
                value={capData.styleOverride?.fontFamily || capStyleDef?.fontFamily || ''}
                fontAssetId={capData.styleOverride?.fontAssetId ?? null}
                placeholder={tt('选择字幕字体', 'Choose Caption Font')}
                previewWeight={capClipFontWeight}
                disabled={controlsDisabled}
                decodeBaseUrl={decodeBaseUrl}
                decodeToken={decodeToken}
                onSelect={(choice) =>
                  patchCapClipStyle({
                    fontFamily: choice.fontFamily,
                    fontAssetId: choice.fontAssetId ?? undefined,
                    fontWeight: resolveFontWeightForSelection(choice, capClipFontWeight),
                  })
                }
              />
            </div>
            <label className="zrjd-field">
              <span>{tt('字重', 'Font Weight')}</span>
              <PillSelect
                disabled={controlsDisabled}
                value={String(capClipFontWeight)}
                aria-label={tt('字重', 'Font Weight')}
                options={buildFontWeightSelectOptions(capClipFontWeight, locale)}
                onChange={(val) => patchCapClipStyle({ fontWeight: Number(val) })}
              />
            </label>
            {renderScalarRow(
              tt('字号', 'Font Size'),
              capScale,
              CAPTION_SCALE_MIN,
              CAPTION_SCALE_MAX,
              CAPTION_SCALE_STEP,
              (scale) => patchCapClipStyle({ fontSize: captionScaleToRatio(scale) }),
              {
                defaultValue: 8,
                formatVal: formatFontSizeScale,
              },
            )}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <label className="zrjd-field">
                <span>{tt('文字颜色', 'Text Color')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={capClipColor}
                  onChange={(e) => patchCapClipStyle({ color: e.target.value })}
                />
              </label>
              <label className="zrjd-field">
                <span>{tt('描边颜色', 'Stroke Color')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={capClipStrokeColor}
                  onChange={(e) => patchCapClipStyle({ strokeColor: e.target.value })}
                />
              </label>
            </div>
            {renderScalarRow(
              tt('描边粗细', 'Stroke Width'),
              capClipStrokeWidth,
              0,
              24,
              0.5,
              (v) => patchCapClipStyle({ strokeWidth: v }),
              { defaultValue: capStyleDef?.strokeWidth ?? 0 },
            )}
          </Section>
        );
      })()}

      {primaryItem.kind === 'solid' && (() => {
        const paperPreset = String(props.paperPreset ?? 'none');
        const solidHex = toHexColor(props.paperMidColor ?? props.color, '#1a1a1a');
        const centerHex = toHexColor(props.paperCenterColor, '#2a2d36');
        const midHex = toHexColor(props.paperMidColor ?? props.color, '#1a1a1a');
        const edgeHex = toHexColor(props.paperEdgeColor, '#0d0e12');
        return (
          <Section title={tt('底板纸张与色彩', 'Backdrop Appearance')}>
            <label className="zrjd-field">
              <span>{tt('底板风格', 'Backdrop Style')}</span>
              <PillSelect
                disabled={controlsDisabled}
                value={paperPreset}
                aria-label={tt('底板风格', 'Backdrop Style')}
                onChange={(val) => void commitPropsPatch({ paperPreset: val })}
                options={PAPER_PRESET_IDS.map((pid) => ({
                  value: pid,
                  label: paperPresetLabel(pid, locale, tt),
                }))}
              />
            </label>
            {paperPreset === 'none' && (
              <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                <span>{tt('纯色颜色', 'Solid Color')}</span>
                <label className="zrjd-insp-color-chip">
                  <input
                    type="color"
                    aria-label={tt('纯色颜色', 'Solid Color')}
                    disabled={controlsDisabled}
                    value={solidHex}
                    onChange={(e) =>
                      void commitPropsPatch({ color: e.target.value, paperMidColor: e.target.value })
                    }
                  />
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                    {solidHex.toUpperCase()}
                  </span>
                </label>
              </div>
            )}
            {paperPreset === 'custom' && (
              <>
                <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                  <span>{tt('中心颜色', 'Center Color')}</span>
                  <label className="zrjd-insp-color-chip">
                    <input
                      type="color"
                      aria-label={tt('中心颜色', 'Center Color')}
                      disabled={controlsDisabled}
                      value={centerHex}
                      onChange={(e) => void commitPropsPatch({ paperCenterColor: e.target.value })}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {centerHex.toUpperCase()}
                    </span>
                  </label>
                </div>
                <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                  <span>{tt('过渡主色', 'Mid Color')}</span>
                  <label className="zrjd-insp-color-chip">
                    <input
                      type="color"
                      aria-label={tt('过渡主色', 'Mid Color')}
                      disabled={controlsDisabled}
                      value={midHex}
                      onChange={(e) =>
                        void commitPropsPatch({ paperMidColor: e.target.value, color: e.target.value })
                      }
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {midHex.toUpperCase()}
                    </span>
                  </label>
                </div>
                <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                  <span>{tt('边缘颜色', 'Edge Color')}</span>
                  <label className="zrjd-insp-color-chip">
                    <input
                      type="color"
                      aria-label={tt('边缘颜色', 'Edge Color')}
                      disabled={controlsDisabled}
                      value={edgeHex}
                      onChange={(e) => void commitPropsPatch({ paperEdgeColor: e.target.value })}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {edgeHex.toUpperCase()}
                    </span>
                  </label>
                </div>
              </>
            )}
            {paperPreset !== 'none' && (
              <>
                {renderScalarRow(
                  tt('纸张颗粒感', 'Paper Grain'),
                  Number(props.paperGrain ?? 20),
                  0,
                  100,
                  1,
                  (v) => void commitPropsPatch({ paperGrain: v }),
                  { defaultValue: 20 },
                )}
                {renderScalarRow(
                  tt('四周暗角', 'Corner Vignette'),
                  Number(props.paperVignette ?? 30),
                  0,
                  100,
                  1,
                  (v) => void commitPropsPatch({ paperVignette: v }),
                  { defaultValue: 30 },
                )}
              </>
            )}
          </Section>
        );
      })()}

      {primaryItem.kind === 'shape' && (() => {
        const shapeKind = String(props.shapeKind ?? 'arrow');
        const strokeHex = toHexColor(props.color, '#d4af37');
        const fillHex = toHexColor(props.fillColor, '#000000');
        return (
          <Section title={tt('图形标注外观', 'Shape Appearance')}>
            <label className="zrjd-field">
              <span>{tt('图形样式', 'Shape Type')}</span>
              <PillSelect
                disabled={controlsDisabled}
                value={shapeKind}
                aria-label={tt('图形样式', 'Shape Type')}
                onChange={(val) => void commitPropsPatch({ shapeKind: val })}
                options={VECTOR_SHAPE_KINDS.map((sk) => ({
                  value: sk.id,
                  label: tCatalog(sk.label, locale),
                }))}
              />
            </label>
            <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
              <span>{tt('线条颜色', 'Stroke Color')}</span>
              <label className="zrjd-insp-color-chip">
                <input
                  type="color"
                  aria-label={tt('线条颜色', 'Stroke Color')}
                  disabled={controlsDisabled}
                  value={strokeHex}
                  onChange={(e) => void commitPropsPatch({ color: e.target.value })}
                />
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                  {strokeHex.toUpperCase()}
                </span>
              </label>
            </div>
            {shapeKind === 'rect' && (
              <>
                <div className="zrjd-slider-head" style={{ alignItems: 'center', marginTop: 2 }}>
                  <span>{tt('填充颜色', 'Fill Color')}</span>
                  <label className="zrjd-insp-color-chip">
                    <input
                      type="color"
                      aria-label={tt('填充颜色', 'Fill Color')}
                      disabled={controlsDisabled}
                      value={fillHex}
                      onChange={(e) => void commitPropsPatch({ fillColor: e.target.value })}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {fillHex.toUpperCase()}
                    </span>
                  </label>
                </div>
                {renderScalarRow(
                  tt('填充不透明度', 'Fill Opacity'),
                  Number(props.fillOpacity ?? 0),
                  0,
                  100,
                  1,
                  (v) => void commitPropsPatch({ fillOpacity: v }),
                  { defaultValue: 0, formatVal: (v) => `${Math.round(v)}%` },
                )}
              </>
            )}
            {renderScalarRow(
              tt('线条粗细', 'Line Thickness'),
              Number(props.strokeWidth ?? (shapeKind === 'rect' ? 3 : 6)),
              shapeKind === 'rect' ? 0 : 1,
              30,
              1,
              (v) => void commitPropsPatch({ strokeWidth: v }),
              { defaultValue: shapeKind === 'rect' ? 3 : 6 },
            )}
            {renderScalarRow(
              tt('动画描绘时长 (秒)', 'Draw Duration (s)'),
              Number(props.drawDurationSec ?? 0.6),
              0,
              5,
              0.1,
              (v) => void commitPropsPatch({ drawDurationSec: v }),
              { defaultValue: 0.6 },
            )}
          </Section>
        );
      })()}

      {selectedExplainers.length >= 2 && (() => {
        const refExp = selectedExplainers[0]!;
        const refProps = refExp.props ?? {};
        const curThemeId = String(refProps.themePreset ?? 'warm-paper');
        const curPreset = EXPLAINER_THEMES[curThemeId] ?? EXPLAINER_THEMES['warm-paper']!;
        const curCardBg = toHexColor(refProps.cardBgColor, curPreset.cardBg);
        const curInk = toHexColor(refProps.inkColor, curPreset.ink);
        const curAccent = toHexColor(refProps.accentColor, curPreset.accent);
        const curStyle = String(refProps.visualStyle ?? 'classic');
        const curFont = String(refProps.fontFamily ?? 'Noto Sans SC');

        const applyThemePresetBatch = (themeId: string) => {
          const preset = EXPLAINER_THEMES[themeId];
          if (preset) {
            void commitExplainerBatchProps({
              themePreset: themeId,
              cardBgColor: preset.cardBg,
              inkColor: preset.ink,
              accentColor: preset.accent,
            });
          } else {
            void commitExplainerBatchProps({ themePreset: themeId });
          }
        };

        return (
          <Section
            title={tt('批量统一样式（科普图卡）', 'Batch Unify Card Style')}
            badge={String(selectedExplainers.length)}
          >
            <div className="zrjd-insp-muted" data-batch-explainer-styling="true">
              {tt('已选中 {n} 个图卡', '{n} cards selected', { n: selectedExplainers.length })}
            </div>

            <div className="zrjd-field">
              <span>{tt('一键套用主题风格', 'One-Click Theme Preset')}</span>
              <PillSelect
                disabled={controlsDisabled}
                data-batch-explainer-theme="true"
                value={curThemeId}
                aria-label={tt('一键套用主题风格', 'One-Click Theme Preset')}
                onChange={(val) => applyThemePresetBatch(val)}
                options={EXPLAINER_THEME_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: explainerThemeLabel(opt.value, opt.label, locale),
                }))}
              />
              <div className="zrjd-batch-theme-swatches">
                {(['warm-paper', 'crimson-archive', 'blueprint-blue', 'dark-charcoal', 'modern-clean', 'editorial-nyt'] as const).map(
                  (tid) => {
                    const p = EXPLAINER_THEMES[tid];
                    if (!p) return null;
                    return (
                      <button
                        key={tid}
                        type="button"
                        className={`zrjd-batch-theme-dot${curThemeId === tid ? ' is-active' : ''}`}
                        data-batch-theme-quick={tid}
                        disabled={controlsDisabled}
                        title={explainerThemeLabel(tid, tid, locale)}
                        onClick={() => applyThemePresetBatch(tid)}
                        style={{
                          background: p.cardBg,
                          borderColor: p.accent,
                        }}
                      >
                        <span style={{ background: p.accent }} />
                      </button>
                    );
                  },
                )}
              </div>
            </div>

            <label className="zrjd-field">
              <span>{tt('统一卡片样式', 'Card Style')}</span>
              <PillSelect
                disabled={controlsDisabled}
                value={curStyle}
                aria-label={tt('统一卡片样式', 'Card Style')}
                onChange={(val) => void commitExplainerBatchProps({ visualStyle: val })}
                options={EXPLAINER_CARD_STYLE_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: explainerStyleLabel(opt.value, opt.label, locale),
                }))}
              />
            </label>

            <div className="zrjd-field">
              <span>{tt('统一色板（底色 / 文字 / 强调色）', 'Unified Palette')}</span>
              <div className="zrjd-insp-style-pills">
                <label className="zrjd-insp-color-chip" title={tt('卡片底色', 'Card Background')}>
                  <span>{tt('底色', 'Bg')}</span>
                  <input
                    type="color"
                    data-batch-explainer-bg="true"
                    disabled={controlsDisabled}
                    value={curCardBg}
                    onChange={(e) =>
                      void commitExplainerBatchProps({
                        themePreset: 'custom',
                        cardBgColor: e.target.value,
                      })
                    }
                  />
                </label>
                <label className="zrjd-insp-color-chip" title={tt('主文字颜色', 'Ink Color')}>
                  <span>{tt('文字', 'Ink')}</span>
                  <input
                    type="color"
                    data-batch-explainer-ink="true"
                    disabled={controlsDisabled}
                    value={curInk}
                    onChange={(e) =>
                      void commitExplainerBatchProps({
                        themePreset: 'custom',
                        inkColor: e.target.value,
                      })
                    }
                  />
                </label>
                <label className="zrjd-insp-color-chip" title={tt('强调高亮色', 'Accent Color')}>
                  <span>{tt('强调', 'Accent')}</span>
                  <input
                    type="color"
                    data-batch-explainer-accent="true"
                    disabled={controlsDisabled}
                    value={curAccent}
                    onChange={(e) =>
                      void commitExplainerBatchProps({
                        themePreset: 'custom',
                        accentColor: e.target.value,
                      })
                    }
                  />
                </label>
              </div>
            </div>

            <div className="zrjd-field">
              <span>{tt('统一字体', 'Unified Font Family')}</span>
              <FontPickerDropdown
                aria-label={tt('统一字体', 'Unified Font Family')}
                data-batch-explainer-font="true"
                value={curFont}
                fontAssetId={typeof refProps.fontAssetId === 'string' ? refProps.fontAssetId : null}
                disabled={controlsDisabled}
                decodeBaseUrl={decodeBaseUrl}
                decodeToken={decodeToken}
                onSelect={(choice) =>
                  void commitExplainerBatchProps({
                    fontFamily: choice.fontFamily,
                    fontAssetId: choice.fontAssetId ?? undefined,
                  })
                }
              />
            </div>

            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
              data-batch-explainer-apply="true"
              disabled={controlsDisabled}
              onClick={() => {
                void commitExplainerBatchProps({
                  themePreset: curThemeId,
                  visualStyle: curStyle,
                  cardBgColor: curCardBg,
                  inkColor: curInk,
                  accentColor: curAccent,
                  fontFamily: curFont,
                  ...(typeof refProps.fontAssetId === 'string'
                    ? { fontAssetId: refProps.fontAssetId }
                    : {}),
                });
                onToast?.(
                  tt('已将当前风格、色板与字体统一应用到 {n} 个科普图卡', 'Unified style applied to {n} info cards', {
                    n: selectedExplainers.length,
                  }),
                );
              }}
            >
              <Sparkles size={13} />
              <span>
                {tt('一键统一全部已选图卡 ({n})', 'Apply Style to All ({n})', {
                  n: selectedExplainers.length,
                })}
              </span>
            </button>
          </Section>
        );
      })()}

      {primaryItem.kind === 'motion-graphic' && selectedExplainers.length < 2 && (
        <Section title={tt('科普图卡外观', 'Card Appearance')}>
          <label className="zrjd-field">
            <span>{tt('配色风格', 'Color Theme')}</span>
            <PillSelect
              disabled={controlsDisabled}
              value={String(props.themePreset ?? 'warm-paper')}
              aria-label={tt('配色风格', 'Color Theme')}
              onChange={(tid) => {
                const preset = EXPLAINER_THEMES[tid];
                void commitPropsPatch(
                  preset
                    ? {
                        themePreset: tid,
                        cardBgColor: preset.cardBg,
                        inkColor: preset.ink,
                        accentColor: preset.accent,
                      }
                    : { themePreset: tid },
                );
              }}
              options={EXPLAINER_THEME_OPTIONS.map((opt) => ({
                value: opt.value,
                label: explainerThemeLabel(opt.value, opt.label, locale),
              }))}
            />
          </label>
          <label className="zrjd-field">
            <span>{tt('卡片样式', 'Card Style')}</span>
            <PillSelect
              disabled={controlsDisabled}
              value={String(props.visualStyle ?? 'classic')}
              aria-label={tt('卡片样式', 'Card Style')}
              onChange={(val) => void commitPropsPatch({ visualStyle: val })}
              options={EXPLAINER_CARD_STYLE_OPTIONS.map((opt) => ({
                value: opt.value,
                label: explainerStyleLabel(opt.value, opt.label, locale),
              }))}
            />
          </label>
          <div className="zrjd-field">
            <span>{tt('自定义色板', 'Palette')}</span>
            <div className="zrjd-insp-style-pills">
              <label className="zrjd-insp-color-chip">
                <span>{tt('底色', 'Bg')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.cardBgColor, '#f4ecda')}
                  onChange={(e) =>
                    void commitPropsPatch({ themePreset: 'custom', cardBgColor: e.target.value })
                  }
                />
              </label>
              <label className="zrjd-insp-color-chip">
                <span>{tt('文字', 'Ink')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.inkColor, '#1c1816')}
                  onChange={(e) =>
                    void commitPropsPatch({ themePreset: 'custom', inkColor: e.target.value })
                  }
                />
              </label>
              <label className="zrjd-insp-color-chip">
                <span>{tt('强调', 'Accent')}</span>
                <input
                  type="color"
                  disabled={controlsDisabled}
                  value={toHexColor(props.accentColor, '#a62121')}
                  onChange={(e) =>
                    void commitPropsPatch({ themePreset: 'custom', accentColor: e.target.value })
                  }
                />
              </label>
            </div>
          </div>
          <div className="zrjd-field">
            <span>{tt('字体样式', 'Font Family')}</span>
            <FontPickerDropdown
              aria-label={tt('字体样式', 'Font Family')}
              value={String(props.fontFamily ?? 'Noto Sans SC')}
              fontAssetId={typeof props.fontAssetId === 'string' ? props.fontAssetId : null}
              disabled={controlsDisabled}
              decodeBaseUrl={decodeBaseUrl}
              decodeToken={decodeToken}
              onSelect={(choice) =>
                void commitPropsPatch({
                  fontFamily: choice.fontFamily,
                  fontAssetId: choice.fontAssetId ?? undefined,
                })
              }
            />
          </div>
          {String(primaryItem.templateId ?? props.templateId ?? '') ===
            'zuoren-explainer-map-route' &&
            renderScalarRow(
              tt('路线描边粗细', 'Route Stroke Width'),
              Number(props.strokeWidth ?? 5),
              2,
              14,
              0.5,
              (v) => void commitPropsPatch({ strokeWidth: v }),
              { defaultValue: 5 },
            )}
        </Section>
      )}

      <Section
        title={tt('变换', 'Transform')}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={controlsDisabled || !hasBasicTransformChange}
        onReset={() =>
          void commitItemPatch({
            transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1 },
            ...(isMulti
              ? {}
              : {
                  keyframes: {
                    x: [],
                    y: [],
                    scale: [],
                    scaleX: [],
                    scaleY: [],
                    rotation: [],
                    opacity: [],
                  },
                }),
          })
        }
      >
        {renderAnimatableScalarRow(
          'x',
          tt('左右移动 (%)', 'Horizontal (%)'),
          sharedX.value,
          -100,
          100,
          0.5,
          (v) => void commitItemPatch({ transform: { x: v } }),
          { defaultValue: 0, mixed: sharedX.mixed },
        )}
        {renderAnimatableScalarRow(
          'y',
          tt('上下移动 (%)', 'Vertical (%)'),
          sharedY.value,
          -100,
          100,
          0.5,
          (v) => void commitItemPatch({ transform: { y: v } }),
          { defaultValue: 0, mixed: sharedY.mixed },
        )}
        {renderAnimatableScalarRow(
          'scaleX',
          tt('横向缩放', 'Scale X'),
          sharedScaleX.value,
          0.1,
          3,
          0.02,
          (v) => void commitItemPatch({ transform: { scaleX: v } }),
          { defaultValue: 1, mixed: sharedScaleX.mixed },
        )}
        {renderAnimatableScalarRow(
          'scaleY',
          tt('纵向缩放', 'Scale Y'),
          sharedScaleY.value,
          0.1,
          3,
          0.02,
          (v) => void commitItemPatch({ transform: { scaleY: v } }),
          { defaultValue: 1, mixed: sharedScaleY.mixed },
        )}
        {renderAnimatableScalarRow(
          'rotation',
          tt('画面旋转 (°)', 'Rotation (°)'),
          sharedRot.value,
          -180,
          180,
          1,
          (v) => void commitItemPatch({ transform: { rotation: v } }),
          { defaultValue: 0, mixed: sharedRot.mixed },
        )}
        {renderAnimatableScalarRow(
          'opacity',
          tt('不透明度', 'Opacity'),
          sharedOpacity.value,
          0,
          1,
          0.02,
          (v) => void commitItemPatch({ transform: { opacity: v } }),
          {
            defaultValue: 1,
            mixed: sharedOpacity.mixed,
            formatVal: (v) => `${Math.round(v * 100)}%`,
          },
        )}
      </Section>

      <Section
        title={tt('立体倾斜（2.5D）', '3D Tilt (2.5D)')}
        defaultOpen={has25DChange}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={controlsDisabled || !has25DChange}
        onReset={() =>
          void commitItemPatch({
            transform: { perspective: 0, rotateX: 0, rotateY: 0, skewX: 0 },
            ...(isMulti
              ? {}
              : {
                  keyframes: {
                    perspective: [],
                    rotateX: [],
                    rotateY: [],
                    skewX: [],
                    skewY: [],
                  },
                }),
          })
        }
      >
        {renderAnimatableScalarRow(
          'perspective',
          tt('立体透视距离', '3D Perspective'),
          sharedPersp.value,
          0,
          2000,
          20,
          (v) => void commitItemPatch({ transform: { perspective: v } }),
          { defaultValue: 0, mixed: sharedPersp.mixed },
        )}
        {renderAnimatableScalarRow(
          'rotateX',
          tt('上下倾斜 (°)', 'Tilt X (°)'),
          sharedRotX.value,
          -60,
          60,
          1,
          (v) => void commitItemPatch({ transform: { rotateX: v } }),
          { defaultValue: 0, mixed: sharedRotX.mixed },
        )}
        {renderAnimatableScalarRow(
          'rotateY',
          tt('左右侧转 (°)', 'Turn Y (°)'),
          sharedRotY.value,
          -60,
          60,
          1,
          (v) => void commitItemPatch({ transform: { rotateY: v } }),
          { defaultValue: 0, mixed: sharedRotY.mixed },
        )}
        {renderAnimatableScalarRow(
          'skewX',
          tt('水平斜切 (°)', 'Skew X (°)'),
          sharedSkewX.value,
          -45,
          45,
          1,
          (v) => void commitItemPatch({ transform: { skewX: v } }),
          { defaultValue: 0, mixed: sharedSkewX.mixed },
        )}
      </Section>

      {(primaryItem.kind === 'video' ||
        primaryItem.kind === 'image' ||
        primaryItem.kind === 'gif' ||
        primaryItem.kind === 'svg' ||
        primaryItem.kind === 'sequence') && (
        <Section
          title={tt('边框与质感', 'Frame & Styling')}
          defaultOpen={hasLayerStylingChange}
          resetLabel={tt('重置', 'Reset')}
          resetDisabled={controlsDisabled || !hasLayerStylingChange}
          onReset={() =>
            void commitPropsPatch({
              archivalCard: false,
              layerShadowEnabled: false,
              layerOutlineEnabled: false,
              layerOutlineStyle: 'solid',
              layerOutlineColor: '#f8f5ee',
              layerOutlineWidth: 8,
              layerOutlineOpacity: 100,
              edgeFade: 0,
            })
          }
        >
          <label className="zrjd-check-row">
            <input
              type="checkbox"
              disabled={controlsDisabled}
              checked={Boolean(props.archivalCard)}
              onChange={(e) => void commitPropsPatch({ archivalCard: e.target.checked })}
            />
            <span>{tt('添加档案相框边', 'Archival Photo Frame')}</span>
          </label>
          <label className="zrjd-check-row">
            <input
              type="checkbox"
              disabled={controlsDisabled}
              checked={Boolean(props.layerShadowEnabled)}
              onChange={(e) => void commitPropsPatch({ layerShadowEnabled: e.target.checked })}
            />
            <span>{tt('添加立体投影', 'Drop Shadow')}</span>
          </label>
          <label className="zrjd-check-row">
            <input
              type="checkbox"
              disabled={controlsDisabled}
              checked={Boolean(props.layerOutlineEnabled)}
              onChange={(e) => void commitPropsPatch({ layerOutlineEnabled: e.target.checked })}
            />
            <span>{tt('添加外框描边', 'Layer Outline')}</span>
          </label>
          {Boolean(props.layerOutlineEnabled) && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 18 }}>
              <div className="zrjd-insp-style-pills">
                <SegmentedTabsContainer
                  activeKey={props.layerOutlineStyle === 'torn-paper' ? 'torn-paper' : 'solid'}
                  className="zrjd-insp-segmented"
                  role="group"
                  aria-label={tt('描边样式', 'Outline Style')}
                >
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    aria-pressed={props.layerOutlineStyle !== 'torn-paper'}
                    onClick={() => void commitPropsPatch({ layerOutlineStyle: 'solid' })}
                  >
                    {tt('实线', 'Solid')}
                  </button>
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    aria-pressed={props.layerOutlineStyle === 'torn-paper'}
                    onClick={() => void commitPropsPatch({ layerOutlineStyle: 'torn-paper' })}
                  >
                    {tt('撕纸边', 'Torn Paper')}
                  </button>
                </SegmentedTabsContainer>
                <label
                  className="zrjd-insp-color-chip"
                  style={{ marginLeft: 'auto' }}
                  title={tt('描边颜色', 'Outline Color')}
                >
                  <span>{tt('描边色', 'Color')}</span>
                  <input
                    type="color"
                    aria-label={tt('描边颜色', 'Outline Color')}
                    disabled={controlsDisabled}
                    value={toHexColor(props.layerOutlineColor, '#f8f5ee')}
                    onChange={(e) => void commitPropsPatch({ layerOutlineColor: e.target.value })}
                  />
                </label>
              </div>
              {renderScalarRow(
                tt('描边粗细 (px)', 'Outline Width (px)'),
                Number(props.layerOutlineWidth ?? 8),
                1,
                40,
                1,
                (v) => void commitPropsPatch({ layerOutlineWidth: v }),
                { defaultValue: 8 },
              )}
              {renderScalarRow(
                tt('描边不透明度 (%)', 'Outline Opacity (%)'),
                Number(props.layerOutlineOpacity ?? 100),
                0,
                100,
                1,
                (v) => void commitPropsPatch({ layerOutlineOpacity: v }),
                { defaultValue: 100, formatVal: (v) => `${Math.round(v)}%` },
              )}
            </div>
          )}
          {renderScalarRow(
            tt('边缘柔化渐隐', 'Edge Fade'),
            Number(props.edgeFade ?? 0),
            0,
            100,
            1,
            (v) => void commitPropsPatch({ edgeFade: v }),
            { defaultValue: 0 },
          )}
        </Section>
      )}

      <Section title={tt('画面叠加与质感', 'Blend & Timing')} defaultOpen={false}>
        <label className="zrjd-field">
          <span>{tt('画面叠加方式', 'Blend Mode')}</span>
          <PillSelect
            disabled={controlsDisabled}
            value={tr.blendMode ?? 'normal'}
            aria-label={tt('画面叠加方式', 'Blend Mode')}
            onChange={(val) =>
              void commitItemPatch({
                transform: { blendMode: val as ClipBlendMode },
              })
            }
            options={CLIP_BLEND_MODES.map((bm) => ({
              value: bm.id,
              label: tCatalog(bm.label, locale),
            }))}
          />
        </label>
        {renderScalarRow(
          tt('定格抽帧感（0=关闭）', 'Stop-Motion Feel (0=Off)'),
          sharedPosterize.value,
          0,
          30,
          1,
          (v) => void commitItemPatch({ posterizeFps: v <= 0 ? 0 : v }),
          {
            defaultValue: 0,
            mixed: sharedPosterize.mixed,
          },
        )}
        {!hasSpeedTab && renderFrameTimingFields()}
      </Section>
    </>
  );
}
