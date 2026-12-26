import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TimelineDoc, TimelineItem } from '../../../core/types';
import { resolveTextStyle } from '../../../layers/textAndShapes';
import { useT } from '../../i18n/locale';
import {
  TEXT_DESIGN_PX_DEFAULT,
  TEXT_SCALE_MAX,
  TEXT_SCALE_MIN,
  TEXT_SCALE_STEP,
  captionRatioToScale,
  formatFontSizeScale,
  textPxToScale,
  textScaleToPx,
} from '../../utils/fontSizeScale';
import { buildFontWeightSelectOptions, normalizeFontWeight } from '../../utils/fontWeight';
import type {
  ActiveCaptionHit,
  ItemScreenGeometry,
  LiveItemOverride,
} from './liveTransformPreview';

const COLOR_SWATCHES = [
  '#ffffff',
  '#111111',
  '#FFD84A',
  '#FF5A5A',
  '#3B9EFF',
  '#30D158',
  '#E6B84C',
];

export type InlineTextTarget =
  | { kind: 'text'; item: TimelineItem; geometry: ItemScreenGeometry }
  | { kind: 'caption'; hit: ActiveCaptionHit }
  | { kind: 'explainer'; item: TimelineItem; geometry: ItemScreenGeometry };

export interface PreviewInlineTextEditorProps {
  target: InlineTextTarget | null;
  timeline: TimelineDoc;
  onClose: () => void;
  onLiveOverrideChange?: (itemId: string, override: LiveItemOverride | null) => void;
  onCommitItemProps?: (itemId: string, propsPatch: Record<string, unknown>) => Promise<void>;
  onCommitCaptionCueText?: (trackId: string, cueIndex: number, text: string) => Promise<void>;
}

interface ExplainerFieldDef {
  key: string;
  zh: string;
  en: string;
  multiline?: boolean;
}

function explainerFieldsForTemplate(templateId: string, props: Record<string, unknown>): ExplainerFieldDef[] {
  switch (templateId) {
    case 'zuoren-explainer-bar-chart':
      return [
        { key: 'chartTitle', zh: '图表标题', en: 'Chart Title' },
        { key: 'itemsText', zh: '数据项（每行：名称 | 数值 | 单位）', en: 'Data Rows (Name | Value | Unit)', multiline: true },
        { key: 'footnote', zh: '底部注释', en: 'Footnote' },
      ];
    case 'zuoren-explainer-line-chart':
      return [
        { key: 'chartTitle', zh: '图表标题', en: 'Chart Title' },
        { key: 'xLabels', zh: '横轴标签（逗号分隔）', en: 'X-Axis Labels' },
        { key: 'seriesText', zh: '折线系列（每行：名称 | 数值序列）', en: 'Series (Name | Values)', multiline: true },
        { key: 'unit', zh: '数值单位', en: 'Unit' },
        { key: 'footnote', zh: '底部注释', en: 'Footnote' },
      ];
    case 'zuoren-explainer-pie-chart':
      return [
        { key: 'chartTitle', zh: '图表标题', en: 'Chart Title' },
        { key: 'slicesText', zh: '扇区数据（名称 | 数值）', en: 'Slices (Name | Value)', multiline: true },
        ...(props.layoutMode === 'dual'
          ? [
              { key: 'leftTitle', zh: '左图标题', en: 'Left Title' },
              { key: 'rightTitle', zh: '右图标题', en: 'Right Title' },
              { key: 'compareSlicesText', zh: '右图对比数据', en: 'Compare Slices', multiline: true },
              { key: 'compareBadge', zh: '对比结论徽章', en: 'Compare Badge' },
            ]
          : []),
        { key: 'footnote', zh: '底部注释', en: 'Footnote' },
      ];
    case 'zuoren-explainer-table':
      return [
        { key: 'tableTitle', zh: '表格主标题', en: 'Table Title' },
        { key: 'headersText', zh: '表头', en: 'Headers' },
        { key: 'rowsText', zh: '表格行', en: 'Rows', multiline: true },
        { key: 'footnote', zh: '底部注释', en: 'Footnote' },
      ];
    case 'zuoren-explainer-data-counter':
      return [
        { key: 'metricName', zh: '指标名称', en: 'Metric Title' },
        { key: 'startLabel', zh: '旧值标签', en: 'Start Label' },
        { key: 'endLabel', zh: '新值标签', en: 'End Label' },
        { key: 'unit', zh: '数值单位', en: 'Unit' },
        { key: 'footnote', zh: '底部备注', en: 'Footnote' },
      ];
    case 'zuoren-explainer-flow-steps':
      return [{ key: 'stepsText', zh: '流程步骤（每行一步，*开头高亮）', en: 'Steps (One per line, * to highlight)', multiline: true }];
    case 'zuoren-explainer-quote-card':
      return [
        { key: 'quoteLines', zh: '引文内容（每行一句）', en: 'Quote Lines', multiline: true },
        { key: 'sourceText', zh: '出处标注', en: 'Source Attribution' },
      ];
    case 'zuoren-explainer-strike-refute':
      return [
        { key: 'claimText', zh: '待批驳观点', en: 'Claim Text' },
        { key: 'correctionText', zh: '纠正结论', en: 'Correction Text' },
      ];
    case 'zuoren-explainer-scan-focus':
      return [
        { key: 'labelText', zh: '标注主文字', en: 'Label Text' },
        { key: 'subText', zh: '补充说明', en: 'Subtext' },
      ];
    case 'zuoren-explainer-map-route':
      return [
        { key: 'title', zh: '地图标题', en: 'Map Title' },
        { key: 'subtitle', zh: '副标题', en: 'Subtitle' },
      ];
    default:
      return [{ key: 'title', zh: '标题文字', en: 'Title' }];
  }
}

export function PreviewInlineTextEditor({
  target,
  timeline,
  onClose,
  onLiveOverrideChange,
  onCommitItemProps,
  onCommitCaptionCueText,
}: PreviewInlineTextEditorProps) {
  const { tt, locale } = useT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const firstExplainerInputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const committedRef = useRef(false);

  const [draftText, setDraftText] = useState('');
  const [fontScale, setFontScale] = useState(12);
  const [color, setColor] = useState('#ffffff');
  const [strokeColor, setStrokeColor] = useState('#111111');
  const [strokeWidth, setStrokeWidth] = useState(0);
  const [fontWeight, setFontWeight] = useState(700);
  const [align, setAlign] = useState<'left' | 'center' | 'right'>('center');
  const [showColorPop, setShowColorPop] = useState(false);
  const [showStrokePop, setShowStrokePop] = useState(false);

  // Explainer inline fields state
  const [explainerDraft, setExplainerDraft] = useState<Record<string, string>>({});

  const targetKey =
    target?.kind === 'text'
      ? `text:${target.item.id}`
      : target?.kind === 'explainer'
        ? `explainer:${target.item.id}`
        : target?.kind === 'caption'
          ? `cap:${target.hit.trackId}:${target.hit.cueIndex}`
          : '';

  const explainerTemplateId =
    target?.kind === 'explainer'
      ? String(target.item.templateId ?? target.item.props?.templateId ?? '')
      : '';

  const explainerFieldDefs = useMemo(() => {
    if (target?.kind !== 'explainer') return [];
    return explainerFieldsForTemplate(explainerTemplateId, target.item.props ?? {});
  }, [explainerTemplateId, target]);

  useEffect(() => {
    committedRef.current = false;
    setShowColorPop(false);
    setShowStrokePop(false);
    if (!target) return;
    if (target.kind === 'text') {
      const style = resolveTextStyle(target.item.props ?? {});
      setDraftText(style.text);
      setFontScale(textPxToScale(style.fontSize || TEXT_DESIGN_PX_DEFAULT));
      setColor(style.color || '#ffffff');
      setStrokeColor(style.strokeColor || '#111111');
      setStrokeWidth(Number.isFinite(style.strokeWidth) ? style.strokeWidth : 0);
      setFontWeight(style.fontWeight || 700);
      setAlign(style.align || 'center');
      const timer = requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.select();
      });
      return () => cancelAnimationFrame(timer);
    }
    if (target.kind === 'explainer') {
      const p = target.item.props ?? {};
      const next: Record<string, string> = {};
      for (const f of explainerFieldsForTemplate(
        String(target.item.templateId ?? p.templateId ?? ''),
        p,
      )) {
        next[f.key] = typeof p[f.key] === 'string' ? (p[f.key] as string) : String(p[f.key] ?? '');
      }
      setExplainerDraft(next);
      const timer = requestAnimationFrame(() => {
        firstExplainerInputRef.current?.focus();
      });
      return () => cancelAnimationFrame(timer);
    }
    setDraftText(target.hit.cueText);
    setFontScale(captionRatioToScale(target.hit.fontSizeRatio));
    setColor(target.hit.color || '#ffffff');
    setFontWeight(target.hit.fontWeight || 700);
    setAlign(target.hit.textAlign || 'center');
    const timer = requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.select();
    });
    return () => cancelAnimationFrame(timer);
  }, [targetKey]);

  const commitAndClose = useCallback(() => {
    if (committedRef.current || !target) {
      onClose();
      return;
    }
    committedRef.current = true;
    if (target.kind === 'text') {
      const itemId = target.item.id;
      const patch: Record<string, unknown> = {
        text: draftText,
        fontSize: textScaleToPx(fontScale),
        color,
        strokeColor,
        strokeWidth,
        fontWeight,
        align,
      };
      if (onCommitItemProps) {
        void onCommitItemProps(itemId, patch).finally(() => {
          onLiveOverrideChange?.(itemId, null);
        });
      } else {
        onLiveOverrideChange?.(itemId, null);
      }
    } else if (target.kind === 'explainer') {
      const itemId = target.item.id;
      const patch: Record<string, unknown> = { ...explainerDraft };
      if (onCommitItemProps) {
        void onCommitItemProps(itemId, patch).finally(() => {
          onLiveOverrideChange?.(itemId, null);
        });
      } else {
        onLiveOverrideChange?.(itemId, null);
      }
    } else {
      if (onCommitCaptionCueText && draftText !== target.hit.cueText) {
        void onCommitCaptionCueText(target.hit.trackId, target.hit.cueIndex, draftText);
      }
    }
    onClose();
  }, [
    align,
    color,
    draftText,
    explainerDraft,
    fontScale,
    fontWeight,
    onClose,
    onCommitCaptionCueText,
    onCommitItemProps,
    onLiveOverrideChange,
    strokeColor,
    strokeWidth,
    target,
  ]);

  const cancelAndClose = useCallback(() => {
    if (committedRef.current) return;
    committedRef.current = true;
    if (target?.kind === 'text' || target?.kind === 'explainer') {
      onLiveOverrideChange?.(target.item.id, null);
    }
    onClose();
  }, [onClose, onLiveOverrideChange, target]);

  // Commit when clicking outside the editor container
  useEffect(() => {
    if (!target) return;
    const onDocPointerDown = (e: PointerEvent) => {
      if (containerRef.current && e.target instanceof Node && !containerRef.current.contains(e.target)) {
        commitAndClose();
      }
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    return () => document.removeEventListener('pointerdown', onDocPointerDown, true);
  }, [commitAndClose, target]);

  // Live preview style/text changes for text layers
  const pushLiveTextPreview = useCallback(
    (next: {
      text?: string;
      scale?: number;
      color?: string;
      strokeColor?: string;
      strokeWidth?: number;
      weight?: number;
      align?: 'left' | 'center' | 'right';
    }) => {
      if (!target || target.kind !== 'text' || !onLiveOverrideChange) return;
      onLiveOverrideChange(target.item.id, {
        props: {
          text: next.text ?? draftText,
          fontSize: textScaleToPx(next.scale ?? fontScale),
          color: next.color ?? color,
          strokeColor: next.strokeColor ?? strokeColor,
          strokeWidth: next.strokeWidth ?? strokeWidth,
          fontWeight: next.weight ?? fontWeight,
          align: next.align ?? align,
        },
      });
    },
    [
      align,
      color,
      draftText,
      fontScale,
      fontWeight,
      onLiveOverrideChange,
      strokeColor,
      strokeWidth,
      target,
    ],
  );

  const updateExplainerField = useCallback(
    (key: string, value: string) => {
      if (!target || target.kind !== 'explainer') return;
      setExplainerDraft((prev) => {
        const next = { ...prev, [key]: value };
        onLiveOverrideChange?.(target.item.id, { props: next });
        return next;
      });
    },
    [onLiveOverrideChange, target],
  );

  if (!target) return null;

  const W = Math.max(1, timeline.width);
  const H = Math.max(1, timeline.height);

  let boxLeftPct = 10;
  let boxTopPct = 40;
  let boxWidthPct = 80;
  let boxHeightPct = 18;
  let previewCssFontPx = 20;

  if (target.kind === 'text') {
    const xs = target.geometry.corners.map((c) => c.x);
    const ys = target.geometry.corners.map((c) => c.y);
    const minX = Math.max(0, Math.min(...xs) - 18);
    const maxX = Math.min(W, Math.max(...xs) + 18);
    const minY = Math.max(0, Math.min(...ys) - 10);
    const maxY = Math.min(H, Math.max(...ys) + 10);
    boxWidthPct = Math.max(24, ((maxX - minX) / W) * 100);
    boxHeightPct = Math.max(10, ((maxY - minY) / H) * 100);
    boxLeftPct = Math.max(2, Math.min(100 - boxWidthPct - 2, (minX / W) * 100));
    boxTopPct = Math.max(8, Math.min(100 - boxHeightPct - 4, (minY / H) * 100));
    const designPx = textScaleToPx(fontScale);
    previewCssFontPx = Math.max(13, Math.min(48, (designPx / 1080) * 360));
  } else if (target.kind === 'explainer') {
    boxWidthPct = 72;
    boxHeightPct = 36;
    boxLeftPct = 14;
    boxTopPct = 16;
  } else {
    const r = target.hit.rect;
    boxLeftPct = Math.max(2, (r.x / W) * 100);
    boxTopPct = Math.max(8, (r.y / H) * 100);
    boxWidthPct = Math.max(30, (r.width / W) * 100);
    boxHeightPct = Math.max(10, (r.height / H) * 100);
    previewCssFontPx = Math.max(13, Math.min(34, (textScaleToPx(fontScale) / 1080) * 320));
  }

  const barBelow = boxTopPct < 16;

  // Parse table cells when editing a table explainer
  const isTable = target.kind === 'explainer' && explainerTemplateId === 'zuoren-explainer-table';
  const tableHeaders = isTable
    ? String(explainerDraft.headersText ?? '')
        .split(/[|｜]+/)
        .map((c) => c.trim())
    : [];
  const tableRows = isTable
    ? String(explainerDraft.rowsText ?? '')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((line) => line.split(/[|｜]+/).map((c) => c.trim()))
    : [];
  const tableColCount = Math.max(
    1,
    tableHeaders.length,
    ...tableRows.map((r) => r.length),
  );

  return (
    <div
      data-preview-inline-editor="true"
      data-inline-text-editor="true"
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 10,
        pointerEvents: 'auto',
        background: 'rgba(0, 0, 0, 0.22)',
      }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) {
          e.stopPropagation();
          commitAndClose();
        }
      }}
    >
      <div
        ref={containerRef}
        style={{
          position: 'absolute',
          left: `${boxLeftPct}%`,
          top: `${boxTopPct}%`,
          width: `${boxWidthPct}%`,
          minHeight: target.kind === 'explainer' ? undefined : `${boxHeightPct}%`,
          maxHeight: target.kind === 'explainer' ? '76%' : undefined,
        }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {/* Floating Mini Style Bar */}
        <div
          data-inline-text-stylebar="true"
          onMouseDown={(e) => {
            if (target.kind !== 'explainer') e.preventDefault();
          }}
          style={{
            position: 'absolute',
            left: '50%',
            ...(barBelow ? { top: 'calc(100% + 8px)' } : { bottom: 'calc(100% + 8px)' }),
            transform: 'translateX(-50%)',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            padding: '4px 8px',
            borderRadius: 999,
            background: 'rgba(20, 22, 27, 0.94)',
            backdropFilter: 'blur(18px)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.5)',
            color: '#f2f2f7',
            fontSize: 12,
            whiteSpace: 'nowrap',
            zIndex: 12,
          }}
        >
          {target.kind === 'explainer' && (
            <span style={{ fontSize: 11, color: '#d4d4d8', padding: '0 4px' }}>
              {isTable
                ? tt('画布原地编辑表格内容（Esc 取消）', 'Edit table inline (Esc to cancel)')
                : tt('画布原地编辑科普文案（Esc 取消）', 'Edit card text inline (Esc to cancel)')}
            </span>
          )}

          {target.kind === 'text' && (
            <>
              {/* Font size (unitless scale) */}
              <button
                type="button"
                title={tt('减小字号', 'Decrease Size')}
                onClick={() => {
                  const next = Math.max(TEXT_SCALE_MIN, Math.round((fontScale - TEXT_SCALE_STEP) * 10) / 10);
                  setFontScale(next);
                  pushLiveTextPreview({ scale: next });
                }}
                style={miniBtnStyle(false)}
              >
                A−
              </button>
              <span
                title={tt('字号', 'Font Size')}
                style={{
                  minWidth: 26,
                  textAlign: 'center',
                  fontSize: 11,
                  fontFamily: 'var(--font-mono)',
                  color: '#d4d4d8',
                }}
              >
                {formatFontSizeScale(fontScale)}
              </span>
              <button
                type="button"
                title={tt('增大字号', 'Increase Size')}
                onClick={() => {
                  const next = Math.min(TEXT_SCALE_MAX, Math.round((fontScale + TEXT_SCALE_STEP) * 10) / 10);
                  setFontScale(next);
                  pushLiveTextPreview({ scale: next });
                }}
                style={miniBtnStyle(false)}
              >
                A+
              </button>

              <span style={dividerStyle} />

              {/* Color swatch */}
              <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                <button
                  type="button"
                  title={tt('文字颜色', 'Text Color')}
                  onClick={() => {
                    setShowStrokePop(false);
                    setShowColorPop((v) => !v);
                  }}
                  style={miniBtnStyle(showColorPop)}
                >
                  <span
                    style={{
                      width: 12,
                      height: 12,
                      borderRadius: '50%',
                      background: color,
                      border: '1px solid rgba(255,255,255,0.45)',
                      display: 'inline-block',
                    }}
                  />
                </button>
                {showColorPop && (
                  <div
                    onMouseDown={(e) => e.preventDefault()}
                    style={{
                      position: 'absolute',
                      top: 'calc(100% + 6px)',
                      left: '50%',
                      transform: 'translateX(-50%)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '6px 8px',
                      borderRadius: 10,
                      background: 'rgba(20, 22, 27, 0.96)',
                      border: '1px solid rgba(255, 255, 255, 0.16)',
                      boxShadow: '0 8px 20px rgba(0,0,0,0.55)',
                    }}
                  >
                    {COLOR_SWATCHES.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        onClick={() => {
                          setColor(hex);
                          setShowColorPop(false);
                          pushLiveTextPreview({ color: hex });
                        }}
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: '50%',
                          padding: 0,
                          border:
                            color.toLowerCase() === hex.toLowerCase()
                              ? '2px solid var(--cc-accent, #3b9eff)'
                              : '1px solid rgba(255,255,255,0.35)',
                          background: hex,
                          cursor: 'pointer',
                        }}
                      />
                    ))}
                    <input
                      type="color"
                      aria-label={tt('自定义颜色', 'Custom color')}
                      value={/^#[0-9a-f]{6}$/i.test(color) ? color : '#ffffff'}
                      onChange={(e) => {
                        setColor(e.target.value);
                        pushLiveTextPreview({ color: e.target.value });
                      }}
                      style={{
                        width: 20,
                        height: 18,
                        padding: 0,
                        border: 'none',
                        background: 'transparent',
                        cursor: 'pointer',
                      }}
                    />
                  </div>
                )}
              </div>

              {/* Stroke color & width */}
              <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                <button
                  type="button"
                  title={tt('文字描边与粗细', 'Text Stroke & Width')}
                  onClick={() => {
                    setShowColorPop(false);
                    setShowStrokePop((v) => !v);
                  }}
                  style={{ ...miniBtnStyle(showStrokePop), gap: 3 }}
                >
                  <span
                    style={{
                      width: 12,
                      height: 12,
                      borderRadius: '50%',
                      border: `2.5px solid ${strokeColor}`,
                      background: 'transparent',
                      opacity: strokeWidth > 0 ? 1 : 0.45,
                      display: 'inline-block',
                      boxSizing: 'border-box',
                    }}
                  />
                  {strokeWidth > 0 && (
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5 }}>
                      {strokeWidth}
                    </span>
                  )}
                </button>
                {showStrokePop && (
                  <div
                    onMouseDown={(e) => e.stopPropagation()}
                    style={{
                      position: 'absolute',
                      top: 'calc(100% + 6px)',
                      left: '50%',
                      transform: 'translateX(-50%)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      padding: '8px 10px',
                      borderRadius: 10,
                      background: 'rgba(20, 22, 27, 0.96)',
                      border: '1px solid rgba(255, 255, 255, 0.16)',
                      boxShadow: '0 8px 20px rgba(0,0,0,0.55)',
                      zIndex: 14,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      {COLOR_SWATCHES.map((hex) => (
                        <button
                          key={hex}
                          type="button"
                          onClick={() => {
                            const nextW = strokeWidth === 0 ? 4 : strokeWidth;
                            setStrokeColor(hex);
                            setStrokeWidth(nextW);
                            pushLiveTextPreview({ strokeColor: hex, strokeWidth: nextW });
                          }}
                          style={{
                            width: 16,
                            height: 16,
                            borderRadius: '50%',
                            padding: 0,
                            border:
                              strokeColor.toLowerCase() === hex.toLowerCase()
                                ? '2px solid var(--cc-accent, #3b9eff)'
                                : '1px solid rgba(255,255,255,0.35)',
                            background: hex,
                            cursor: 'pointer',
                          }}
                        />
                      ))}
                      <input
                        type="color"
                        aria-label={tt('自定义描边颜色', 'Custom stroke color')}
                        value={/^#[0-9a-f]{6}$/i.test(strokeColor) ? strokeColor : '#111111'}
                        onChange={(e) => {
                          const nextColor = e.target.value;
                          const nextW = strokeWidth === 0 ? 4 : strokeWidth;
                          setStrokeColor(nextColor);
                          setStrokeWidth(nextW);
                          pushLiveTextPreview({ strokeColor: nextColor, strokeWidth: nextW });
                        }}
                        style={{
                          width: 20,
                          height: 18,
                          padding: 0,
                          border: 'none',
                          background: 'transparent',
                          cursor: 'pointer',
                        }}
                      />
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <input
                        type="range"
                        aria-label={tt('描边粗细', 'Stroke Width')}
                        min={0}
                        max={30}
                        step={1}
                        value={strokeWidth}
                        onChange={(e) => {
                          const nextW = Number(e.target.value);
                          setStrokeWidth(nextW);
                          pushLiveTextPreview({ strokeWidth: nextW });
                        }}
                        style={{ width: 120, cursor: 'pointer' }}
                      />
                      <span
                        style={{
                          minWidth: 30,
                          textAlign: 'right',
                          fontSize: 11,
                          fontFamily: 'var(--font-mono)',
                          color: '#d4d4d8',
                        }}
                      >
                        {strokeWidth}px
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* Bold */}
              <button
                type="button"
                title={tt('加粗', 'Bold')}
                onClick={() => {
                  const next = fontWeight >= 700 ? 400 : 700;
                  setFontWeight(next);
                  pushLiveTextPreview({ weight: next });
                }}
                style={miniBtnStyle(fontWeight >= 700)}
              >
                <strong>B</strong>
              </button>

              {/* Font Weight */}
              <select
                aria-label={tt('字重', 'Font Weight')}
                title={tt('字重', 'Font Weight')}
                value={String(normalizeFontWeight(fontWeight, 700))}
                onMouseDown={(e) => e.stopPropagation()}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setFontWeight(next);
                  pushLiveTextPreview({ weight: next });
                }}
                style={{
                  height: 22,
                  padding: '0 4px',
                  borderRadius: 6,
                  border: '1px solid rgba(255,255,255,0.16)',
                  background: 'rgba(255,255,255,0.08)',
                  color: '#f2f2f7',
                  fontSize: 11,
                  cursor: 'pointer',
                  outline: 'none',
                }}
              >
                {buildFontWeightSelectOptions(normalizeFontWeight(fontWeight, 700), locale).map(
                  (opt) => (
                    <option
                      key={opt.value}
                      value={opt.value}
                      style={{ background: '#1c1d22', color: '#f2f2f7' }}
                    >
                      {opt.label}
                    </option>
                  ),
                )}
              </select>

              {/* Alignment */}
              <button
                type="button"
                title={tt('对齐方式', 'Alignment')}
                onClick={() => {
                  const next = align === 'left' ? 'center' : align === 'center' ? 'right' : 'left';
                  setAlign(next);
                  pushLiveTextPreview({ align: next });
                }}
                style={miniBtnStyle(false)}
              >
                {align === 'left' ? tt('左', 'L') : align === 'right' ? tt('右', 'R') : tt('中', 'C')}
              </button>

              <span style={dividerStyle} />
            </>
          )}

          <button
            type="button"
            onClick={commitAndClose}
            style={{
              border: 'none',
              borderRadius: 999,
              padding: '2px 10px',
              fontSize: 11,
              fontWeight: 600,
              cursor: 'pointer',
              background: 'var(--cc-accent, #3b9eff)',
              color: '#fff',
            }}
          >
            {tt('完成', 'Done')}
          </button>
        </div>

        {/* Explainer Inline Editor (Table Cells / Chart Titles & Labels) */}
        {target.kind === 'explainer' ? (
          <div
            className="zrjd-inline-explainer-editor"
            data-inline-explainer-editor={explainerTemplateId}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cancelAndClose();
              } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                commitAndClose();
              }
            }}
          >
            {isTable ? (
              <>
                <label className="zrjd-inline-exp-field">
                  <span>{tt('表格主标题', 'Table Title')}</span>
                  <input
                    ref={(el) => {
                      firstExplainerInputRef.current = el;
                    }}
                    type="text"
                    className="zrjd-input zrjd-input-sm"
                    value={explainerDraft.tableTitle ?? ''}
                    onChange={(e) => updateExplainerField('tableTitle', e.target.value)}
                    data-inline-explainer-field="tableTitle"
                  />
                </label>
                <div className="zrjd-inline-table-grid" style={{ gridTemplateColumns: `repeat(${tableColCount}, minmax(0, 1fr))` }}>
                  {Array.from({ length: tableColCount }, (_, ci) => (
                    <input
                      key={`h-${ci}`}
                      type="text"
                      className="zrjd-input zrjd-input-sm is-header"
                      value={tableHeaders[ci] ?? ''}
                      placeholder={tt('表头 {n}', 'Header {n}', { n: ci + 1 })}
                      onChange={(e) => {
                        const next = Array.from({ length: tableColCount }, (__, idx) =>
                          idx === ci ? e.target.value : (tableHeaders[idx] ?? ''),
                        );
                        updateExplainerField('headersText', next.join(' | '));
                      }}
                      data-inline-table-header={ci}
                    />
                  ))}
                  {tableRows.map((row, ri) =>
                    Array.from({ length: tableColCount }, (_, ci) => (
                      <input
                        key={`r-${ri}-${ci}`}
                        type="text"
                        className="zrjd-input zrjd-input-sm"
                        value={row[ci] ?? ''}
                        placeholder={tt('单元格', 'Cell')}
                        onChange={(e) => {
                          const nextRows = tableRows.map((r, rIdx) => {
                            const padded = Array.from({ length: tableColCount }, (__, cIdx) =>
                              rIdx === ri && cIdx === ci ? e.target.value : (r[cIdx] ?? ''),
                            );
                            return padded.join(' | ');
                          });
                          updateExplainerField('rowsText', nextRows.join('\n'));
                        }}
                        data-inline-table-cell={`${ri}:${ci}`}
                      />
                    )),
                  )}
                </div>
                <label className="zrjd-inline-exp-field">
                  <span>{tt('底部注释', 'Footnote')}</span>
                  <input
                    type="text"
                    className="zrjd-input zrjd-input-sm"
                    value={explainerDraft.footnote ?? ''}
                    onChange={(e) => updateExplainerField('footnote', e.target.value)}
                    data-inline-explainer-field="footnote"
                  />
                </label>
              </>
            ) : (
              explainerFieldDefs.map((field, idx) => (
                <label key={field.key} className="zrjd-inline-exp-field">
                  <span>{tt(field.zh, field.en)}</span>
                  {field.multiline ? (
                    <textarea
                      ref={
                        idx === 0
                          ? (el) => {
                              firstExplainerInputRef.current = el;
                            }
                          : undefined
                      }
                      className="zrjd-textarea"
                      rows={3}
                      value={explainerDraft[field.key] ?? ''}
                      onChange={(e) => updateExplainerField(field.key, e.target.value)}
                      data-inline-explainer-field={field.key}
                    />
                  ) : (
                    <input
                      ref={
                        idx === 0
                          ? (el) => {
                              firstExplainerInputRef.current = el;
                            }
                          : undefined
                      }
                      type="text"
                      className="zrjd-input zrjd-input-sm"
                      value={explainerDraft[field.key] ?? ''}
                      onChange={(e) => updateExplainerField(field.key, e.target.value)}
                      data-inline-explainer-field={field.key}
                    />
                  )}
                </label>
              ))
            )}
          </div>
        ) : (
          /* Inline Transparent Textarea for Text & Captions */
          <textarea
            ref={textareaRef}
            value={draftText}
            rows={Math.min(6, Math.max(1, draftText.split('\n').length))}
            onChange={(e) => {
              const next = e.target.value;
              setDraftText(next);
              pushLiveTextPreview({ text: next });
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
                e.preventDefault();
                commitAndClose();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cancelAndClose();
              }
            }}
            style={{
              width: '100%',
              minHeight: '100%',
              resize: 'none',
              padding: '6px 10px',
              borderRadius: 6,
              border: '1.5px solid var(--cc-accent, #3b9eff)',
              background: 'rgba(12, 13, 16, 0.55)',
              backdropFilter: 'blur(4px)',
              color,
              fontSize: previewCssFontPx,
              fontWeight,
              textAlign: align,
              lineHeight: 1.25,
              fontFamily: 'var(--font-ui)',
              outline: 'none',
              boxShadow: '0 4px 18px rgba(0, 0, 0, 0.45)',
              ...(target.kind === 'text' && strokeWidth > 0
                ? {
                    paintOrder: 'stroke fill' as const,
                    WebkitTextStroke: `${Math.max(0.5, (strokeWidth / 1080) * 360).toFixed(1)}px ${strokeColor}`,
                  }
                : {}),
            }}
          />
        )}
      </div>
    </div>
  );
}

const dividerStyle = {
  width: 1,
  height: 14,
  background: 'rgba(255, 255, 255, 0.16)',
  margin: '0 2px',
} as const;

function miniBtnStyle(active: boolean) {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 24,
    height: 24,
    padding: '0 6px',
    borderRadius: 999,
    border: 'none',
    cursor: 'pointer',
    background: active ? 'rgba(59, 158, 255, 0.28)' : 'transparent',
    color: active ? '#7cc4ff' : '#f2f2f7',
    fontSize: 11,
  } as const;
}
