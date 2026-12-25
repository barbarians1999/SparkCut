import { AlertTriangle, Scissors, Sparkles } from 'lucide-react';
import type { TimelineDoc } from '../../../core/types';
import { useT } from '../../i18n/locale';
import type { ScriptRoughCutPlan } from '../../types';
import { PillSelect } from '../ui/PillSelect';

export interface ScriptCutTabProps {
  timeline: TimelineDoc;
  trackCandidates: readonly string[];
  scriptTargetTrackId: string;
  onScriptTargetTrackIdChange: (trackId: string) => void;
  scriptText: string;
  onScriptTextChange: (text: string) => void;
  scriptBusy: boolean;
  scriptPlan: ScriptRoughCutPlan | null;
  scriptError: string | null;
  onPreviewScriptRoughCut: () => void;
  onApplyScriptRoughCut: () => void;
}

export function ScriptCutTab({
  timeline,
  trackCandidates,
  scriptTargetTrackId,
  onScriptTargetTrackIdChange,
  scriptText,
  onScriptTextChange,
  scriptBusy,
  scriptPlan,
  scriptError,
  onPreviewScriptRoughCut,
  onApplyScriptRoughCut,
}: ScriptCutTabProps) {
  const { tt } = useT();

  return (
    <>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            {tt('每行输入一句脚本或镜头描述，系统将自动匹配已转写口播或素材文件名', 'Enter one script/shot line per row to match transcripts or media names')}
          </span>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <span style={{ color: 'var(--text-secondary)' }}>{tt('目标轨道：', 'Target Track:')}</span>
            <PillSelect
              size="sm"
              style={{ height: 30, fontSize: 12, width: 'auto' }}
              value={scriptTargetTrackId}
              disabled={scriptBusy}
              aria-label={tt('目标轨道', 'Target Track')}
              onChange={onScriptTargetTrackIdChange}
              options={trackCandidates.map((tid) => {
                const cfg = timeline.tracks[tid];
                const locked = cfg?.locked === true;
                return {
                  value: tid,
                  label: `${tid}${cfg?.name && cfg.name !== tid ? ` (${cfg.name})` : ''}${
                    locked ? ` [${tt('已锁定', 'Locked')}]` : ''
                  }`,
                };
              })}
            />
          </label>
        </div>

        <textarea
          className="zrjd-textarea"
          rows={5}
          placeholder={tt(
            '第一句：介绍背景与核心问题\n第二句：展示具体实验数据对比\n第三句：总结结论与下一步行动',
            'Line 1: Introduce context and core problem\nLine 2: Show experiment comparison data\nLine 3: Summarize conclusions',
          )}
          value={scriptText}
          disabled={scriptBusy}
          onChange={(e) => onScriptTextChange(e.target.value)}
        />

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
            disabled={!scriptText.trim() || scriptBusy}
            onClick={onPreviewScriptRoughCut}
          >
            <Sparkles size={13} />
            {scriptBusy ? tt('正在匹配脚本…', 'Matching script…') : tt('生成粗剪匹配方案', 'Preview Rough Cut Plan')}
          </button>
          {scriptPlan && (
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              {tt('命中 {m} 段 · 未匹配 {u} 行 · 总时长 {sec}s', 'Matched {m} · Unmatched {u} · Total {sec}s', {
                m: scriptPlan.segments.length,
                u: scriptPlan.unmatchedLines.length,
                sec: (scriptPlan.totalDurationInFrames / Math.max(1, scriptPlan.fps)).toFixed(1),
              })}
            </span>
          )}
        </div>
      </div>

      {scriptError && <div className="zrjd-error-box">{scriptError}</div>}

      {scriptPlan && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {scriptPlan.segments.length > 0 && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                maxHeight: 210,
                overflowY: 'auto',
                padding: 4,
              }}
            >
              {scriptPlan.segments.map((seg) => (
                <div
                  key={`${seg.segmentIndex}-${seg.matchedItemId ?? seg.matchedAssetId ?? 'seg'}`}
                  style={{
                    padding: '7px 10px',
                    borderRadius: 7,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 3,
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <strong>
                      #{seg.segmentIndex + 1} {seg.scriptText}
                    </strong>
                    <span className="zrjd-badge">
                      {Math.round(seg.score * 100)}% · {(seg.durationInFrames / Math.max(1, scriptPlan.fps)).toFixed(1)}s
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {tt('匹配内容：', 'Matched: ')}{seg.matchedText ?? seg.matchedAssetId ?? seg.matchedItemId}
                    </span>
                    <span style={{ fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                      [{seg.srcInFrame} → {seg.srcOutFrame}]
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {scriptPlan.unmatchedLines.length > 0 && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 7,
                background: 'color-mix(in srgb, var(--warn, #f59e0b) 12%, transparent)',
                border: '1px solid color-mix(in srgb, var(--warn, #f59e0b) 40%, transparent)',
                fontSize: 11.5,
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                <AlertTriangle size={13} />
                <span>{tt('以下脚本行未匹配到合适素材（已跳过）：', 'Unmatched script lines (skipped):')}</span>
              </div>
              {scriptPlan.unmatchedLines.map((line, idx) => (
                <div key={idx} style={{ color: 'var(--text-secondary)', paddingLeft: 19 }}>
                  • {line}
                </div>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
              disabled={
                scriptPlan.segments.length === 0 ||
                scriptBusy ||
                timeline.tracks[scriptPlan.targetTrackId]?.locked === true
              }
              onClick={onApplyScriptRoughCut}
            >
              <Scissors size={13} />
              {tt('应用脚本粗剪到轨道 {track}', 'Apply Rough Cut to {track}', {
                track: scriptPlan.targetTrackId,
              })}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
