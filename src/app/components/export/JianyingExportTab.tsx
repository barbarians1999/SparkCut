import { PillSelect } from '../ui/PillSelect';
import type { JianyingRootCandidate, TranslateFn } from './exportModalUtils';

export interface JianyingExportTabProps {
  jyDraftName: string;
  onJyDraftNameChange: (name: string) => void;
  jyRoots: JianyingRootCandidate[];
  jyRootChoice: string;
  onJyRootChoiceChange: (choice: string) => void;
  jyCustomDir: string;
  onJyCustomDirChange: (dir: string) => void;
  platform: string;
  isRunning: boolean;
  tt: TranslateFn;
}

export function JianyingExportTab({
  jyDraftName,
  onJyDraftNameChange,
  jyRoots,
  jyRootChoice,
  onJyRootChoiceChange,
  jyCustomDir,
  onJyCustomDirChange,
  platform,
  isRunning,
  tt,
}: JianyingExportTabProps) {
  return (
    <>
      <div className="zrjd-two-col">
        <label className="zrjd-field">
          <span>{tt('草稿名称', 'Draft Name')}</span>
          <input
            type="text"
            className="zrjd-input"
            disabled={isRunning}
            value={jyDraftName}
            onChange={(e) => onJyDraftNameChange(e.target.value)}
            placeholder={tt('输入草稿显示名称', 'Draft name')}
          />
        </label>

        <label className="zrjd-field">
          <span>{tt('草稿库目录', 'Draft Library Location')}</span>
          <PillSelect
            disabled={isRunning}
            value={jyRootChoice}
            aria-label={tt('草稿库目录', 'Draft Library Location')}
            onChange={(val) => onJyRootChoiceChange(val)}
            options={[
              {
                value: 'auto',
                label: tt('自动选择本机检测到的草稿库', 'Auto-detect Local Draft Folder'),
              },
              ...jyRoots.map((r) => ({
                value: r.path,
                label: `${r.label} ${r.exists ? tt('（已检测到）', '(Found)') : tt('（默认路径）', '(Default)')}`,
              })),
              { value: 'custom', label: tt('手动输入自定义目录…', 'Custom Folder Path…') },
            ]}
          />
        </label>
      </div>

      {jyRootChoice === 'custom' && (
        <label className="zrjd-field">
          <span>{tt('自定义草稿根目录', 'Custom Draft Root Directory')}</span>
          <input
            type="text"
            className="zrjd-input"
            disabled={isRunning}
            value={jyCustomDir}
            onChange={(e) => onJyCustomDirChange(e.target.value)}
            placeholder={
              platform === 'darwin'
                ? '~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft'
                : 'C:\\Users\\...\\JianyingPro\\User Data\\Projects\\com.lveditor.draft'
            }
          />
        </label>
      )}

      <div
        className="zrjd-warn-hint"
        title={tt('建议用剪映 5.9 及更早版本或 CapCut 国际版打开', 'Use Jianying <= 5.9 or CapCut international')}
      >
        {tt('兼容：剪映 6.0+ 草稿已加密', 'Jianying 6.0+ drafts are encrypted')}
      </div>
    </>
  );
}
