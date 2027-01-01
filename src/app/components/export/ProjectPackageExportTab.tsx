import { AlertTriangle, Package } from 'lucide-react';
import type {
  ProjectPackageEstimate,
  ProjectPackageProgressEvent,
  ProjectPackageScope,
} from '../../../export/projectPackage';
import { formatBytes } from '../../utils/format';
import { SegmentedTabsContainer } from '../ui/SegmentedTabs';
import { renderTabularNums, type TranslateFn } from './exportModalUtils';

export interface ProjectPackageExportTabProps {
  scope: ProjectPackageScope;
  onScopeChange: (scope: ProjectPackageScope) => void;
  includeVersions: boolean;
  onIncludeVersionsChange: (include: boolean) => void;
  estimate: ProjectPackageEstimate | null;
  estimating: boolean;
  progress: ProjectPackageProgressEvent | null;
  isRunning: boolean;
  tt: TranslateFn;
}

export function ProjectPackageExportTab({
  scope,
  onScopeChange,
  includeVersions,
  onIncludeVersionsChange,
  estimate,
  estimating,
  progress,
  isRunning,
  tt,
}: ProjectPackageExportTabProps) {
  const missingList = estimate?.missingFiles ?? [];
  const pct = progress ? Math.max(0, Math.min(100, Math.round(progress.progress * 100))) : 0;

  return (
    <>
      <label className="zrjd-field">
        <span>{tt('打包范围', 'Package Scope')}</span>
        <SegmentedTabsContainer activeKey={scope} className="zrjd-chip-group zrjd-seg-chip-group">
          <button
            type="button"
            disabled={isRunning}
            className={`zrjd-chip ${scope === 'all' ? 'active' : ''}`}
            onClick={() => onScopeChange('all')}
          >
            {tt('全部素材库（推荐）', 'All Media (Recommended)')}
          </button>
          <button
            type="button"
            disabled={isRunning}
            className={`zrjd-chip ${scope === 'used' ? 'active' : ''}`}
            onClick={() => onScopeChange('used')}
          >
            {tt('仅时间轴已用素材', 'Timeline Used Only')}
          </button>
        </SegmentedTabsContainer>
      </label>

      <label className="zrjd-check-row">
        <input
          type="checkbox"
          disabled={isRunning}
          checked={includeVersions}
          onChange={(e) => onIncludeVersionsChange(e.target.checked)}
        />
        <span>{tt('同时打包历史版本快照', 'Include Version Snapshots')}</span>
      </label>

      <div className="zrjd-export-preflight" data-package-estimate="true">
        <div className="zrjd-export-preflight-row">
          <strong className="zrjd-export-preflight-title">
            <Package size={12.5} color="var(--accent)" />
            {tt('工程包清单', 'Package Summary')}
          </strong>
          {estimating && !estimate ? (
            <span>{tt('正在统计…', 'Calculating…')}</span>
          ) : estimate ? (
            <>
              <span>
                {tt('素材 ', 'Media ')}
                <strong style={{ color: 'var(--text-primary)' }}>
                  {renderTabularNums(tt('{n} 个', '{n}', { n: estimate.mediaFileCount }))}
                </strong>
              </span>
              {estimate.fontFileCount > 0 && (
                <span>
                  {tt('自定义字体 ', 'Fonts ')}
                  <strong style={{ color: 'var(--text-primary)' }}>
                    {renderTabularNums(tt('{n} 个', '{n}', { n: estimate.fontFileCount }))}
                  </strong>
                </span>
              )}
              {estimate.versionCount > 0 && (
                <span>
                  {tt('版本快照 ', 'Snapshots ')}
                  <strong style={{ color: 'var(--text-primary)' }}>
                    {renderTabularNums(tt('{n} 个', '{n}', { n: estimate.versionCount }))}
                  </strong>
                </span>
              )}
              <span>
                {tt('预计体积 ', 'Est. Size ')}
                <strong style={{ color: 'var(--text-primary)' }}>
                  {renderTabularNums(formatBytes(estimate.estimatedBytes))}
                </strong>
              </span>
            </>
          ) : (
            <span>{tt('等待统计', 'Pending')}</span>
          )}
        </div>

        {missingList.length > 0 && (
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 6,
              fontSize: 11.5,
              color: 'var(--warn)',
            }}
          >
            <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>
              {tt('检测到 {n} 个本地缺失文件：', '{n} missing local file(s): ', {
                n: missingList.length,
              })}
              {missingList
                .slice(0, 4)
                .map((m) => m.label)
                .join('、')}
              {missingList.length > 4 ? tt(' 等', '…') : ''}
            </span>
          </div>
        )}
      </div>

      {isRunning && (
        <div className="zrjd-export-progress-card" data-package-progress="true">
          <div className="zrjd-exp-row">
            <span>
              {progress?.phase === 'scanning'
                ? tt('正在扫描素材…', 'Scanning files…')
                : progress?.phase === 'finalizing'
                  ? tt('正在封包完成…', 'Finalizing package…')
                  : tt('正在打包：{name}', 'Packing: {name}', {
                      name: progress?.currentFile ?? '',
                    })}
            </span>
            <span className="zrjd-mono-val">{pct}%</span>
          </div>
          <div className="zrjd-progress-track">
            <div className="zrjd-progress-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}
    </>
  );
}
