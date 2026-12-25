import { SegmentedTabsContainer } from '../ui/SegmentedTabs';
import type { NleFormatOption, TranslateFn } from './exportModalUtils';

export interface FcpxmlExportTabProps {
  nleFormat: NleFormatOption;
  onNleFormatChange: (format: NleFormatOption) => void;
  fcpxmlIncludeAlpha: boolean;
  onFcpxmlIncludeAlphaChange: (includeAlpha: boolean) => void;
  isRunning: boolean;
  tt: TranslateFn;
}

export function FcpxmlExportTab({
  nleFormat,
  onNleFormatChange,
  fcpxmlIncludeAlpha,
  onFcpxmlIncludeAlphaChange,
  isRunning,
  tt,
}: FcpxmlExportTabProps) {
  return (
    <>
      <label className="zrjd-field">
        <span>{tt('目标剪辑软件', 'Target Software')}</span>
        <SegmentedTabsContainer activeKey={nleFormat} className="zrjd-chip-group zrjd-seg-chip-group">
          <button
            type="button"
            disabled={isRunning}
            className={`zrjd-chip ${nleFormat === 'fcp_xml' ? 'active' : ''}`}
            onClick={() => onNleFormatChange('fcp_xml')}
          >
            Premiere Pro / Final Cut Pro
          </button>
          <button
            type="button"
            disabled={isRunning}
            className={`zrjd-chip ${nleFormat === 'fcp_xml_resolve' ? 'active' : ''}`}
            onClick={() => onNleFormatChange('fcp_xml_resolve')}
          >
            DaVinci Resolve（达芬奇）
          </button>
        </SegmentedTabsContainer>
      </label>

      <label className="zrjd-check-row">
        <input
          type="checkbox"
          disabled={isRunning}
          checked={fcpxmlIncludeAlpha}
          onChange={(e) => onFcpxmlIncludeAlphaChange(e.target.checked)}
        />
        <span>
          {tt(
            '同时导出并自动关联透明动态图层 (ProRes 4444 .mov)',
            'Also export & link transparent overlay (ProRes 4444 .mov)',
          )}
        </span>
      </label>
    </>
  );
}
