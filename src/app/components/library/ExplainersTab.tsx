import { memo } from 'react';
import { Camera, Film, Palette, Shapes, Sparkles } from 'lucide-react';
import {
  CAMERA_PRESET_ORDER,
  CAMERA_PRESETS,
  EXPLAINER_TEMPLATE_CATALOG,
  PAPER_BACKGROUND_PRESETS,
  VECTOR_SHAPE_KINDS,
} from '../../../core/catalogs';
import type { TrackId } from '../../../core/types';
import { tCatalog } from '../../i18n/dict';
import { useT } from '../../i18n/locale';
import { PillSelect, type PillSelectOption } from '../ui/PillSelect';
import { ExplainerMiniPreview } from './LibraryLivePreviews';
import {
  CameraSwatch,
  MosaicSwatch,
  PaperSwatch,
  ShapeSwatch,
  SolidSwatch,
} from './LibraryStaticPreviews';

export interface ExplainersTabProps {
  searchQuery: string;
  disabled: boolean;
  fps: number;
  targetVideoTrack: TrackId;
  videoTrackOptions: PillSelectOption[];
  onTargetTrackSelect: (kind: 'video' | 'audio', val: string) => void;
  getPlayheadFrame: () => number;
  onAddAuthoredItem: (entry: Record<string, unknown>) => Promise<void>;
}

export const ExplainersTab = memo(function ExplainersTab({
  searchQuery,
  disabled,
  fps,
  targetVideoTrack,
  videoTrackOptions,
  onTargetTrackSelect,
  getPlayheadFrame,
  onAddAuthoredItem,
}: ExplainersTabProps) {
  const { locale, tt } = useT();
  const q = searchQuery.trim().toLowerCase();

  const paperPresetDesc = (presetId: string): string => {
    switch (presetId) {
      case 'crimson-archive':
        return tt('深红复古纸纹配金色细线', 'Crimson archive paper with gold line');
      case 'warm-xuan':
        return tt('温润米黄宣纸质感背景', 'Warm Xuan paper backdrop');
      case 'charcoal-dossier':
        return tt('沉稳暗灰档案卷宗纸面', 'Muted dark charcoal dossier paper');
      case 'ink-blueprint':
        return tt('靛青蓝图档案工程底板', 'Indigo blueprint archive sheet');
      default:
        return tt('纸质质感档案背景', 'Textured paper backdrop');
    }
  };

  const vectorShapeDesc = (shapeId: string): string => {
    switch (shapeId) {
      case 'line':
        return tt('可调粗细与长度的标注直线', 'Adjustable annotation line');
      case 'rect':
        return tt('用于框选重点区域的线框', 'Outline rectangle to highlight areas');
      case 'arrow':
        return tt('单向手绘或直线指示箭头', 'Directional pointer arrow');
      case 'path':
        return tt('自由绘制的多段折线或曲线路径', 'Custom multi-point path');
      case 'converge-arrows':
        return tt('多条线索向中心汇聚的箭头', 'Multiple arrows converging to a point');
      case 'diverge-arrows':
        return tt('从一点向多个方向发散的箭头', 'Arrows branching outward from one point');
      case 'bracket-arrow':
        return tt('用于归纳或合并多行的括号指示', 'Bracket pointer for grouping items');
      default:
        return tt('可自定义样式的矢量图形', 'Customizable vector shape');
    }
  };

  const matchedExplainers = EXPLAINER_TEMPLATE_CATALOG.filter((t) => {
    if (!q) return true;
    const enName = tCatalog(t.name, 'en').toLowerCase();
    const enDesc = tCatalog(t.description, 'en').toLowerCase();
    return (
      t.name.toLowerCase().includes(q) ||
      t.description.toLowerCase().includes(q) ||
      enName.includes(q) ||
      enDesc.includes(q) ||
      t.id.toLowerCase().includes(q)
    );
  });

  const matchedPapers = PAPER_BACKGROUND_PRESETS.filter((p) => {
    if (!q) return true;
    const zhLabel = p.label;
    const enLabel = tCatalog(zhLabel, 'en').toLowerCase();
    const desc = paperPresetDesc(p.id).toLowerCase();
    return (
      zhLabel.toLowerCase().includes(q) ||
      enLabel.includes(q) ||
      desc.includes(q) ||
      p.id.toLowerCase().includes(q)
    );
  });

  const showSolidCard =
    !q ||
    '纯色背景板'.includes(q) ||
    '纯色底板'.includes(q) ||
    'solid backdrop'.includes(q);

  const matchedShapes = VECTOR_SHAPE_KINDS.filter((s) => {
    if (!q) return true;
    const enLabel = tCatalog(s.label, 'en').toLowerCase();
    const desc = vectorShapeDesc(s.id).toLowerCase();
    return (
      s.label.toLowerCase().includes(q) ||
      enLabel.includes(q) ||
      desc.includes(q) ||
      s.id.toLowerCase().includes(q)
    );
  });

  const matchedCameras = CAMERA_PRESET_ORDER.filter((cid) => {
    if (!q) return true;
    const preset = CAMERA_PRESETS[cid]!;
    const enLabel = tCatalog(preset.label, 'en').toLowerCase();
    const enDesc = tCatalog(preset.description, 'en').toLowerCase();
    return (
      preset.label.toLowerCase().includes(q) ||
      preset.description.toLowerCase().includes(q) ||
      enLabel.includes(q) ||
      enDesc.includes(q) ||
      cid.toLowerCase().includes(q)
    );
  });

  const showMosaicCard =
    !q ||
    '局部马赛克遮挡'.includes(q) ||
    'mosaic'.includes(q) ||
    'blur'.includes(q);

  const hasAnyMatch =
    matchedExplainers.length > 0 ||
    matchedPapers.length > 0 ||
    showSolidCard ||
    matchedShapes.length > 0 ||
    matchedCameras.length > 0 ||
    showMosaicCard;

  return (
    <div className="zrjd-lib-section">
      <div className="zrjd-lib-target-bar" data-lib-target-bar="explainers">
        <span className="zrjd-lib-target-label">
          <Film size={12} className="zrjd-lib-target-icon is-video" />
          {tt('目标轨道', 'Target Track')}
        </span>
        <PillSelect
          size="sm"
          className="zrjd-lib-target-select"
          data-lib-target-select="explainers-video"
          aria-label={tt('目标视频轨', 'Target Video Track')}
          disabled={disabled || videoTrackOptions.length === 0}
          value={targetVideoTrack}
          options={videoTrackOptions}
          onChange={(val) => onTargetTrackSelect('video', val)}
        />
      </div>

      {!hasAnyMatch && (
        <div className="zrjd-empty-hint">
          {tt('未找到匹配的图卡、底板或图形', 'No matching graphics or backdrops found')}
        </div>
      )}

      {matchedExplainers.length > 0 && (
        <>
          <div className="zrjd-group-title">
            <Sparkles size={13} /> {tt('10 大科普动效套件', '10 Explainer Kits')}
          </div>
          <div className="zrjd-card-grid">
            {matchedExplainers.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="zrjd-lib-item-btn zrjd-lib-preview-card"
                disabled={disabled}
                title={tCatalog(tpl.description, locale)}
                onClick={() =>
                  void onAddAuthoredItem({
                    type: 'motion-graphic',
                    track: targetVideoTrack,
                    templateId: tpl.id,
                    startFrame: getPlayheadFrame(),
                    durationInFrames: tpl.durationInFrames,
                    name: tCatalog(tpl.name, locale),
                  })
                }
              >
                <ExplainerMiniPreview templateId={tpl.id} />
                <span className="zrjd-lib-item-name">{tCatalog(tpl.name, locale)}</span>
              </button>
            ))}
          </div>
        </>
      )}

      {(matchedPapers.length > 0 || showSolidCard) && (
        <>
          <div className="zrjd-group-title">
            <Palette size={13} />{' '}
            {tt('纸张与纯色底板 ({count})', 'Paper & Solid Backdrops ({count})', {
              count: matchedPapers.length + (showSolidCard ? 1 : 0),
            })}
          </div>
          <div className="zrjd-card-grid">
            {matchedPapers.map((p) => (
              <button
                key={p.id}
                type="button"
                className="zrjd-lib-item-btn zrjd-lib-preview-card"
                title={paperPresetDesc(p.id)}
                disabled={disabled}
                onClick={() =>
                  void onAddAuthoredItem({
                    type: 'solid',
                    track: targetVideoTrack,
                    startFrame: getPlayheadFrame(),
                    durationInFrames: fps * 5,
                    paperPreset: p.id,
                    name: tCatalog(p.label, locale),
                  })
                }
              >
                <PaperSwatch colors={p.colors} lineColor={p.lineColor} />
                <span className="zrjd-lib-item-name">{tCatalog(p.label, locale)}</span>
              </button>
            ))}
            {showSolidCard && (
              <button
                type="button"
                className="zrjd-lib-item-btn zrjd-lib-preview-card"
                disabled={disabled}
                onClick={() =>
                  void onAddAuthoredItem({
                    type: 'solid',
                    track: targetVideoTrack,
                    startFrame: getPlayheadFrame(),
                    durationInFrames: fps * 5,
                    color: '#181a1f',
                    paperPreset: 'none',
                    name: tt('纯色底板', 'Solid Backdrop'),
                  })
                }
              >
                <SolidSwatch />
                <span className="zrjd-lib-item-name">{tt('纯色背景板', 'Solid Backdrop')}</span>
              </button>
            )}
          </div>
        </>
      )}

      {matchedShapes.length > 0 && (
        <>
          <div className="zrjd-group-title">
            <Shapes size={13} />{' '}
            {tt('矢量标注图形 ({count})', 'Shapes & Arrows ({count})', {
              count: matchedShapes.length,
            })}
          </div>
          <div className="zrjd-card-grid">
            {matchedShapes.map((s) => (
              <button
                key={s.id}
                type="button"
                className="zrjd-lib-item-btn zrjd-lib-preview-card"
                title={vectorShapeDesc(s.id)}
                disabled={disabled}
                onClick={() =>
                  void onAddAuthoredItem({
                    type: 'shape',
                    track: targetVideoTrack,
                    startFrame: getPlayheadFrame(),
                    durationInFrames: fps * 4,
                    shapeKind: s.id,
                    name: tCatalog(s.label, locale),
                  })
                }
              >
                <ShapeSwatch kind={s.id} />
                <span className="zrjd-lib-item-name">{tCatalog(s.label, locale)}</span>
              </button>
            ))}
          </div>
        </>
      )}

      {(matchedCameras.length > 0 || showMosaicCard) && (
        <>
          <div className="zrjd-group-title">
            <Camera size={13} /> {tt('虚拟镜头 & 马赛克', 'Virtual Camera & Mosaic')}
          </div>
          <div className="zrjd-card-grid">
            {matchedCameras.map((cid) => {
              const preset = CAMERA_PRESETS[cid]!;
              const label = tCatalog(preset.label, locale);
              const desc = tCatalog(preset.description, locale);
              return (
                <button
                  key={cid}
                  type="button"
                  className="zrjd-lib-item-btn zrjd-lib-preview-card"
                  title={desc}
                  disabled={disabled}
                  onClick={() =>
                    void onAddAuthoredItem({
                      type: 'camera',
                      track: targetVideoTrack,
                      startFrame: getPlayheadFrame(),
                      durationInFrames: fps * 5,
                      cameraPreset: cid,
                      cameraScope: 'all-below',
                      name: tt(`镜头: ${label}`, `Camera: ${label}`),
                    })
                  }
                >
                  <CameraSwatch presetId={cid} />
                  <span className="zrjd-lib-item-name">{label}</span>
                </button>
              );
            })}
            {showMosaicCard && (
              <button
                type="button"
                className="zrjd-lib-item-btn zrjd-lib-preview-card"
                disabled={disabled}
                onClick={() =>
                  void onAddAuthoredItem({
                    type: 'mosaic',
                    track: targetVideoTrack,
                    startFrame: getPlayheadFrame(),
                    durationInFrames: fps * 3,
                    name: tt('局部马赛克遮挡', 'Local Mosaic Blur'),
                  })
                }
              >
                <MosaicSwatch />
                <span className="zrjd-lib-item-name">
                  {tt('局部马赛克遮挡', 'Local Mosaic Blur')}
                </span>
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
});
