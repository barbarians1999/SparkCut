import type { TimelineItem } from '../../../core/types';
import type { ExportResolution } from '../../../server/HeadlessExportRunner';
import { PillSelect } from '../ui/PillSelect';
import { SegmentedTabsContainer } from '../ui/SegmentedTabs';
import {
  buildFpsOptions,
  buildResolutionOptions,
  type AlphaScope,
  type TranslateFn,
} from './exportModalUtils';

export interface AlphaExportTabProps {
  alphaScope: AlphaScope;
  onAlphaScopeChange: (scope: AlphaScope) => void;
  selectedVisualItem: TimelineItem | null;
  resolution: ExportResolution;
  onResolutionChange: (resolution: ExportResolution) => void;
  fps: number;
  onFpsChange: (fps: number) => void;
  alphaIncludeAudio: boolean;
  onAlphaIncludeAudioChange: (includeAudio: boolean) => void;
  isRunning: boolean;
  tt: TranslateFn;
}

export function AlphaExportTab({
  alphaScope,
  onAlphaScopeChange,
  selectedVisualItem,
  resolution,
  onResolutionChange,
  fps,
  onFpsChange,
  alphaIncludeAudio,
  onAlphaIncludeAudioChange,
  isRunning,
  tt,
}: AlphaExportTabProps) {
  return (
    <>
      <label className="zrjd-field">
        <span>{tt('导出范围', 'Layer Scope')}</span>
        <SegmentedTabsContainer
          activeKey={alphaScope === 'selected' && selectedVisualItem ? 'selected' : 'all'}
          className="zrjd-chip-group zrjd-seg-chip-group"
        >
          <button
            type="button"
            disabled={isRunning || !selectedVisualItem}
            className={`zrjd-chip ${alphaScope === 'selected' && selectedVisualItem ? 'active' : ''}`}
            onClick={() => onAlphaScopeChange('selected')}
          >
            {selectedVisualItem
              ? tt('仅选中动效/文字片段：{name}', 'Selected Item Only: {name}', {
                  name: selectedVisualItem.name,
                })
              : tt('仅选中动效/文字片段（当前未选中）', 'Selected Item Only (None Selected)')}
          </button>
          <button
            type="button"
            disabled={isRunning}
            className={`zrjd-chip ${alphaScope === 'all' || !selectedVisualItem ? 'active' : ''}`}
            onClick={() => onAlphaScopeChange('all')}
          >
            {tt('全部透明合成层', 'All Transparent Composite Layers')}
          </button>
        </SegmentedTabsContainer>
      </label>

      <div className="zrjd-two-col">
        <label className="zrjd-field">
          <span>{tt('画面清晰度', 'Resolution')}</span>
          <PillSelect
            disabled={isRunning}
            value={resolution}
            aria-label={tt('画面清晰度', 'Resolution')}
            onChange={(val) => onResolutionChange(val as ExportResolution)}
            options={buildResolutionOptions(tt, false)}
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

      <label
        className="zrjd-check-row"
        title={tt('纯透明贴纸通常无需声音', 'Transparent stickers usually do not need audio')}
      >
        <input
          type="checkbox"
          disabled={isRunning}
          checked={alphaIncludeAudio}
          onChange={(e) => onAlphaIncludeAudioChange(e.target.checked)}
        />
        <span>{tt('同时保留声音轨道', 'Include audio track')}</span>
      </label>
    </>
  );
}
