// Unified dispatcher for all 10 zuoren-explainer-* kits (100% Canvas2D / OffscreenCanvas)

import { EXPLAINER_TEMPLATE_BY_ID, type ExplainerTemplateId } from '../../core/catalogs';
import type { PlannedLayer } from '../../core/contracts';
import type { Canvas2DContextLike } from '../canvasBackend';
import type { FontRegistry } from '../FontRegistry';
import { renderBarChartToContext } from './barChart';
import { renderDataCounterToContext } from './dataCounter';
import { renderFlowStepsToContext } from './flowSteps';
import { renderLineChartToContext } from './lineChart';
import { renderMapRouteToContext } from './mapRoute';
import { renderPieChartToContext } from './pieChart';
import { renderQuoteCardToContext, renderStrikeRefuteToContext } from './quoteAndRefute';
import { renderScanFocusToContext } from './scanFocus';
import { renderTableToContext } from './table';

export const EXPLAINER_TEMPLATE_IDS = Object.keys(
  EXPLAINER_TEMPLATE_BY_ID,
) as readonly ExplainerTemplateId[];

export function isExplainerTemplateId(id: unknown): id is ExplainerTemplateId {
  return typeof id === 'string' && id in EXPLAINER_TEMPLATE_BY_ID;
}

export function resolveExplainerTemplateId(layer: PlannedLayer): ExplainerTemplateId | null {
  const candidate =
    layer.templateId ??
    (typeof layer.props?.templateId === 'string' ? layer.props.templateId : undefined);
  return isExplainerTemplateId(candidate) ? candidate : null;
}

export interface ExplainerHoldRange {
  settleFrame: number;
  exitStartFrame: number;
}

function parseFrameOrSecList(raw: unknown): number[] {
  return String(raw ?? '')
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n) && n >= 0);
}

function resolveExplainerDur(p: Record<string, unknown>, defaultDur: number): number {
  const rawDur = Number(p.durationInFrames ?? p.sourceDurationInFrames ?? defaultDur);
  return Math.max(1, Number.isFinite(rawDur) && rawDur > 0 ? rawDur : defaultDur);
}

function parseOptionalFrame(raw: unknown): number | null {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function getExplainerHoldRange(
  layer: PlannedLayer,
  fpsInput: number,
): ExplainerHoldRange | null {
  const id = resolveExplainerTemplateId(layer);
  if (!id) return null;
  const p = layer.props ?? {};
  const fps = fpsInput > 0 ? fpsInput : 30;

  switch (id) {
    case 'zuoren-explainer-scan-focus': {
      const dur = resolveExplainerDur(p, 150);
      const lockOpt = parseOptionalFrame(p.lockStartFrame);
      const lockFrame =
        lockOpt !== null && lockOpt >= 0
          ? Math.max(0, Math.round(lockOpt))
          : Math.max(0, Math.round(Number(p.lockStartSec ?? 0.4) * fps));
      const scanDurOpt = Number(p.scanDurationFrames);
      const scanStartOpt = parseOptionalFrame(p.scanStartFrame);
      const scanDuration =
        p.scanDurationFrames !== undefined && Number.isFinite(scanDurOpt) && scanDurOpt > 0
          ? Math.max(1, Math.round(scanDurOpt))
          : scanStartOpt !== null && scanStartOpt >= 0
            ? Math.max(1, lockFrame - Math.max(0, Math.round(scanStartOpt)))
            : 12;
      const scanStart =
        scanStartOpt !== null && scanStartOpt >= 0
          ? Math.max(0, Math.round(scanStartOpt))
          : Math.max(0, lockFrame - scanDuration);
      const scanEndFrame = Math.max(scanStart + 1, lockFrame);
      const lockEndOpt = parseOptionalFrame(p.lockEndFrame);
      const lockEndSec = Number(p.lockEndSec ?? 0);
      const exitEnd =
        lockEndOpt !== null && lockEndOpt > 0
          ? Math.min(dur, Math.round(lockEndOpt))
          : lockEndSec > 0
            ? Math.min(dur, Math.round(lockEndSec * fps))
            : dur;
      const exitStartFrame = Math.max(lockFrame + 8, exitEnd - 10);
      const settleFrame = Math.max(scanEndFrame + 3, lockFrame + 15);
      return { settleFrame, exitStartFrame };
    }
    case 'zuoren-explainer-flow-steps': {
      const dur = resolveExplainerDur(p, 180);
      const rawSteps = String(p.stepsText || '劳动者\n劳动资料\n*劳动对象')
        .split(/\n|→|->/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 6);
      const stepCount = rawSteps.length || 3;
      const parsedStepFrames = parseFrameOrSecList(p.stepFrames);
      const parsedTimes = parseFrameOrSecList(p.stepTimesSec || '0.2, 1.0, 1.8');
      const stepStartFrames: number[] = [];
      for (let i = 0; i < stepCount; i += 1) {
        if (parsedStepFrames.length > 0) {
          if (i < parsedStepFrames.length) stepStartFrames.push(Math.round(parsedStepFrames[i]!));
          else stepStartFrames.push((stepStartFrames[i - 1] ?? -Math.round(0.5 * fps)) + Math.round(0.7 * fps));
        } else {
          const sec =
            i < parsedTimes.length
              ? parsedTimes[i]!
              : (i > 0 ? stepStartFrames[i - 1]! / fps : -0.5) + 0.7;
          stepStartFrames.push(Math.round(sec * fps));
        }
      }
      const lastStart = stepStartFrames[stepStartFrames.length - 1] ?? 0;
      return { settleFrame: Math.max(10, lastStart + 10), exitStartFrame: dur - 10 };
    }
    case 'zuoren-explainer-data-counter': {
      const dur = resolveExplainerDur(p, 150);
      const rsOpt = parseOptionalFrame(p.rollStartFrame);
      const rollStartFrame =
        rsOpt !== null && rsOpt >= 0
          ? Math.max(0, Math.round(rsOpt))
          : Math.max(0, Math.round(Math.max(0, Number(p.rollStartSec ?? 0.3)) * fps));
      const reOpt = parseOptionalFrame(p.rollEndFrame);
      const rawRollEndFrame =
        reOpt !== null && reOpt > 0
          ? Math.round(reOpt)
          : Math.round(Math.max(0, Number(p.rollEndSec ?? 1.8)) * fps);
      const rollEndFrame = Math.max(rollStartFrame + 1, rawRollEndFrame);
      return { settleFrame: Math.max(10, rollEndFrame), exitStartFrame: dur - 10 };
    }
    case 'zuoren-explainer-bar-chart': {
      const dur = resolveExplainerDur(p, 180);
      const rawRows = String(p.itemsText || '德国 | 45 | 年\n日本 | 78 | 年\n*新中国 | 27 | 年')
        .split(/\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 6);
      const itemCount = rawRows.length >= 2 ? rawRows.length : 3;
      const parsedItemFrames = parseFrameOrSecList(p.itemFrames);
      const parsedTimesSec = parseFrameOrSecList(p.itemTimesSec || '0.3, 0.9, 1.5');
      const growFrames = Math.max(4, Math.round(Math.max(0.1, Number(p.growDurationSec ?? 0.55)) * fps));
      const startFrames: number[] = [];
      for (let i = 0; i < itemCount; i += 1) {
        if (parsedItemFrames.length > 0) {
          if (i < parsedItemFrames.length) startFrames.push(Math.round(parsedItemFrames[i]!));
          else startFrames.push((startFrames[i - 1] ?? 0) + Math.round(0.55 * fps));
        } else if (i < parsedTimesSec.length) {
          startFrames.push(Math.round(parsedTimesSec[i]! * fps));
        } else {
          startFrames.push(
            i === 0 ? Math.round(0.3 * fps) : startFrames[i - 1]! + Math.round(0.55 * fps),
          );
        }
      }
      const lastStart = startFrames[startFrames.length - 1] ?? 0;
      return {
        settleFrame: Math.max(10, lastStart + Math.max(8, growFrames)),
        exitStartFrame: dur - 10,
      };
    }
    case 'zuoren-explainer-line-chart': {
      const dur = resolveExplainerDur(p, 180);
      const dsOpt = parseOptionalFrame(p.drawStartFrame);
      const drawStartFrame =
        dsOpt !== null && dsOpt >= 0
          ? Math.max(0, Math.round(dsOpt))
          : Math.max(0, Math.round(Math.max(0, Number(p.drawStartSec ?? 0.3)) * fps));
      const deOpt = parseOptionalFrame(p.drawEndFrame);
      const rawDrawEnd =
        deOpt !== null && deOpt > 0
          ? Math.round(deOpt)
          : Math.round(Math.max(0.2, Number(p.drawEndSec ?? 2.4)) * fps);
      const drawEndFrame = Math.max(drawStartFrame + 1, rawDrawEnd);
      const hlTokens = String(p.highlightNodes ?? '1952, 1979')
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const hlCueFramesOverride = parseFrameOrSecList(p.highlightFrames);
      const hlCueTimesSec = parseFrameOrSecList(p.highlightTimesSec ?? '0.5, 2.3');
      let maxCueEnd = 0;
      for (let hIdx = 0; hIdx < hlTokens.length; hIdx += 1) {
        let cueFrame: number;
        if (hIdx < hlCueFramesOverride.length) cueFrame = Math.round(hlCueFramesOverride[hIdx]!);
        else if (hIdx < hlCueTimesSec.length) cueFrame = Math.round(hlCueTimesSec[hIdx]! * fps);
        else cueFrame = drawEndFrame;
        if (cueFrame + 12 > maxCueEnd) maxCueEnd = cueFrame + 12;
      }
      return {
        settleFrame: Math.max(10, drawEndFrame, maxCueEnd),
        exitStartFrame: dur - 10,
      };
    }
    case 'zuoren-explainer-pie-chart': {
      const dur = resolveExplainerDur(p, 180);
      const ssOpt = parseOptionalFrame(p.sweepStartFrame);
      const sweepStartFrame =
        ssOpt !== null && ssOpt >= 0
          ? Math.max(0, Math.round(ssOpt))
          : Math.max(0, Math.round(Math.max(0, Number(p.sweepStartSec ?? 0.3)) * fps));
      const seOpt = parseOptionalFrame(p.sweepEndFrame);
      const rawSweepEnd =
        seOpt !== null && seOpt > 0
          ? Math.round(seOpt)
          : Math.round(Math.max(0.2, Number(p.sweepEndSec ?? 1.4)) * fps);
      const sweepEndFrame = Math.max(sweepStartFrame + 1, rawSweepEnd);
      const csOpt = parseOptionalFrame(p.compareStartFrame);
      const compareStartFrame =
        csOpt !== null && csOpt >= 0
          ? Math.max(0, Math.round(csOpt))
          : Math.max(0, Math.round(Math.max(0, Number(p.compareStartSec ?? 1.6)) * fps));
      const ceOpt = parseOptionalFrame(p.compareEndFrame);
      const rawCompareEnd =
        ceOpt !== null && ceOpt > 0
          ? Math.round(ceOpt)
          : Math.round(Math.max(0.2, Number(p.compareEndSec ?? 2.6)) * fps);
      const compareEndFrame = Math.max(compareStartFrame + 1, rawCompareEnd);
      const isDual = String(p.layoutMode || 'dual') === 'dual';
      return {
        settleFrame: Math.max(10, sweepEndFrame, isDual ? compareEndFrame : 0),
        exitStartFrame: dur - 10,
      };
    }
    case 'zuoren-explainer-quote-card': {
      const dur = resolveExplainerDur(p, 180);
      const rawLines = String(
        p.quoteLines ||
          '过去常有人孤立地看生产工具，\n*但真正起决定作用的是人的劳动与生产关系，\n这才是历史演进的关键脉络。',
      )
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const lineCount = rawLines.length || 1;
      const parsedLineFrames = parseFrameOrSecList(p.lineFrames);
      const parsedTimes = parseFrameOrSecList(p.lineTimesSec || '');
      const totalSec = Math.max(1, dur / fps);
      const lineStartFrames: number[] = [];
      for (let i = 0; i < lineCount; i += 1) {
        if (parsedLineFrames.length > 0) {
          if (i < parsedLineFrames.length) lineStartFrames.push(Math.round(parsedLineFrames[i]!));
          else lineStartFrames.push((lineStartFrames[i - 1] ?? 0) + Math.round(fps));
        } else if (i < parsedTimes.length) {
          lineStartFrames.push(Math.round(parsedTimes[i]! * fps));
        } else if (parsedTimes.length === 0) {
          lineStartFrames.push(
            Math.round((0.2 + (i * (totalSec * 0.68)) / Math.max(1, lineCount)) * fps),
          );
        } else {
          lineStartFrames.push((lineStartFrames[i - 1] ?? 0) + Math.round(fps));
        }
      }
      const lastStart = lineStartFrames[lineStartFrames.length - 1] ?? 0;
      const settleFrame = Math.max(10, lastStart + Math.round(0.3 * fps) + 10);
      return { settleFrame, exitStartFrame: dur - 10 };
    }
    case 'zuoren-explainer-strike-refute': {
      const dur = resolveExplainerDur(p, 120);
      const sfOpt = parseOptionalFrame(p.strikeStartFrame);
      const startFrame =
        sfOpt !== null && sfOpt >= 0
          ? Math.max(0, Math.round(sfOpt))
          : Math.max(0, Math.round(Number(p.strikeStartSec ?? 0.6) * fps));
      const sdOpt = parseOptionalFrame(p.strikeDurationFrames);
      const strikeFrames =
        sdOpt !== null && sdOpt > 0
          ? Math.max(1, Math.round(sdOpt))
          : Math.max(1, Math.round(Math.max(0.05, Number(p.strikeDurationSec ?? 0.35)) * fps));
      return {
        settleFrame: Math.max(9, startFrame + strikeFrames),
        exitStartFrame: dur - 10,
      };
    }
    case 'zuoren-explainer-table': {
      const dur = resolveExplainerDur(p, 180);
      const rawRows = String(
        p.rowsText ??
          '土地制度 | 保留地主土地私有 | *彻底土改实现耕者有其田\n积累能力 | 资本分散难以集中 | *统筹积累投向核心基建\n工业路径 | 依赖外资轻工业起步 | *独立建成完整工业体系',
      )
        .split(/\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const rowCount = rawRows.length || 1;
      const parsedRowFrames = parseFrameOrSecList(p.rowFrames);
      const parsedRowTimesSec = parseFrameOrSecList(p.rowTimesSec ?? '0.3, 0.9, 1.5, 2.1');
      const hasTiming = parsedRowFrames.length > 0 || parsedRowTimesSec.length > 0;
      const rowAnimFrames = Math.max(
        3,
        Math.round(Math.max(0.08, Number(p.rowAnimDurationSec ?? 0.35)) * fps),
      );
      let lastRowEnd = 10;
      if (hasTiming) {
        const lastIdx = rowCount - 1;
        let lastStart = 0;
        if (parsedRowFrames.length > 0) {
          if (lastIdx < parsedRowFrames.length) lastStart = Math.round(parsedRowFrames[lastIdx]!);
          else {
            const last = Math.round(parsedRowFrames[parsedRowFrames.length - 1]!);
            lastStart = last + Math.round(0.5 * fps) * (lastIdx - parsedRowFrames.length + 1);
          }
        } else if (lastIdx < parsedRowTimesSec.length) {
          lastStart = Math.round(parsedRowTimesSec[lastIdx]! * fps);
        } else {
          const lastSec = parsedRowTimesSec[parsedRowTimesSec.length - 1]!;
          lastStart = Math.round((lastSec + 0.55 * (lastIdx - parsedRowTimesSec.length + 1)) * fps);
        }
        lastRowEnd = lastStart + rowAnimFrames;
      }
      return { settleFrame: Math.max(10, lastRowEnd), exitStartFrame: dur - 10 };
    }
    case 'zuoren-explainer-map-route': {
      const dur = resolveExplainerDur(p, 240);
      const defaultRoutes =
        '北京(56,42) -> 沈阳(72,30) -> 鞍山(74,35) -> 长春(78,22) | 0.4 | 1.8 | #c83228 | solid\n西安(44,58) -> 武汉(58,64) -> 株洲(57,74) | 1.1 | 1.6 | #3d5a73 | dashed';
      const rawRoutes = String(p.routesText ?? defaultRoutes)
        .split(/\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      let maxEnd = 10;
      rawRoutes.forEach((line, rIdx) => {
        const parts = line.split('|').map((s) => s.trim());
        const startSec =
          parts[1] !== undefined && parts[1] !== '' && Number.isFinite(Number(parts[1]))
            ? Math.max(0, Number(parts[1]))
            : rIdx * 0.6;
        const durSec =
          parts[2] !== undefined && parts[2] !== '' && Number.isFinite(Number(parts[2]))
            ? Math.max(0.1, Number(parts[2]))
            : 1.5;
        const endF = Math.ceil(startSec * fps + Math.max(3, durSec * fps));
        if (endF > maxEnd) maxEnd = endF;
      });
      const defaultZones = '东北工业走廊(75,30,11,10) | 1.8 | #c83228';
      const rawZones = String(p.zonesText ?? defaultZones)
        .split(/\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      rawZones.forEach((line, zIdx) => {
        const parts = line.split('|').map((s) => s.trim());
        const startSec =
          parts[1] !== undefined && parts[1] !== '' && Number.isFinite(Number(parts[1]))
            ? Math.max(0, Number(parts[1]))
            : 1.4 + zIdx * 0.4;
        const endF = Math.ceil(startSec * fps + Math.max(4, 0.45 * fps));
        if (endF > maxEnd) maxEnd = endF;
      });
      return { settleFrame: maxEnd, exitStartFrame: dur - 10 };
    }
    default:
      return null;
  }
}

export function getExplainerSettleFrame(layer: PlannedLayer, fps: number): number | null {
  return getExplainerHoldRange(layer, fps)?.settleFrame ?? null;
}

export async function renderExplainerToContext(
  ctx: Canvas2DContextLike,
  layer: PlannedLayer,
  width: number,
  height: number,
  fps: number,
  fonts?: FontRegistry,
): Promise<boolean> {
  const id = resolveExplainerTemplateId(layer);
  if (!id) return false;

  switch (id) {
    case 'zuoren-explainer-scan-focus':
      renderScanFocusToContext(ctx, layer, width, height, fps, fonts);
      return true;
    case 'zuoren-explainer-flow-steps':
      renderFlowStepsToContext(ctx, layer, width, height, fps, fonts);
      return true;
    case 'zuoren-explainer-data-counter':
      renderDataCounterToContext(ctx, layer, width, height, fps, fonts);
      return true;
    case 'zuoren-explainer-bar-chart':
      renderBarChartToContext(ctx, layer, width, height, fps, fonts);
      return true;
    case 'zuoren-explainer-line-chart':
      renderLineChartToContext(ctx, layer, width, height, fps, fonts);
      return true;
    case 'zuoren-explainer-pie-chart':
      renderPieChartToContext(ctx, layer, width, height, fps, fonts);
      return true;
    case 'zuoren-explainer-quote-card':
      renderQuoteCardToContext(ctx, layer, width, height, fps, fonts);
      return true;
    case 'zuoren-explainer-strike-refute':
      renderStrikeRefuteToContext(ctx, layer, width, height, fps, fonts);
      return true;
    case 'zuoren-explainer-table':
      renderTableToContext(ctx, layer, width, height, fps, fonts);
      return true;
    case 'zuoren-explainer-map-route':
      await renderMapRouteToContext(ctx, layer, width, height, fps, fonts);
      return true;
    default:
      return false;
  }
}

export {
  renderBarChartToContext,
  renderDataCounterToContext,
  renderFlowStepsToContext,
  renderLineChartToContext,
  renderMapRouteToContext,
  renderPieChartToContext,
  renderQuoteCardToContext,
  renderScanFocusToContext,
  renderStrikeRefuteToContext,
  renderTableToContext,
};
