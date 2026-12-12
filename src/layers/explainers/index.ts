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
