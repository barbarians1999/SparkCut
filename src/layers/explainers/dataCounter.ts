// Direct Canvas2D renderer for zuoren-explainer-data-counter

import type { PlannedLayer } from '../../core/contracts';
import {
  drawRoundedRectPath,
  drawStyledText,
  setCanvasFont,
  type Canvas2DContextLike,
} from '../canvasBackend';
import type { FontRegistry } from '../FontRegistry';
import {
  clamp,
  clamp01,
  cubicOut,
  drawExplainerCardChrome,
  explainerTiming,
  getExplainerPreset,
  pickThemeColor,
  resolveExplainerCardChrome,
  resolveExplainerFont,
  withDesignSpace,
} from './theme';

export function renderDataCounterToContext(
  ctx: Canvas2DContextLike,
  layer: PlannedLayer,
  width: number,
  height: number,
  fpsInput: number,
  fonts?: FontRegistry,
): void {
  const p = layer.props ?? {};
  const { f, fps, dur, dw, dh } = explainerTiming(layer, fpsInput, 150);

  withDesignSpace(ctx, width, height, dw, dh, () => {
    const metricName = String(p.metricName || '钢产量对比');
    const startLabel = String(p.startLabel || '旧数据');
    const endLabel = String(p.endLabel || '新数据');
    const startValue = Number.isFinite(Number(p.startValue)) ? Number(p.startValue) : 15.8;
    const endValue = Number.isFinite(Number(p.endValue)) ? Number(p.endValue) : 3178;
    const unit = String(p.unit ?? '万吨');
    const footnote = String(p.footnote || '');

    const rawDec = Number(p.decimals ?? -1);
    const inferDecimals = (n: number): number => {
      const s = String(n);
      const dot = s.indexOf('.');
      return dot >= 0 ? Math.min(4, s.length - dot - 1) : 0;
    };
    const decimals =
      rawDec >= 0
        ? Math.min(4, Math.round(rawDec))
        : Math.max(inferDecimals(startValue), inferDecimals(endValue));

    const rollStartFrame =
      p.rollStartFrame !== undefined &&
      p.rollStartFrame !== '' &&
      Number.isFinite(Number(p.rollStartFrame)) &&
      Number(p.rollStartFrame) >= 0
        ? Math.max(0, Math.round(Number(p.rollStartFrame)))
        : Math.max(0, Math.round(Math.max(0, Number(p.rollStartSec ?? 0.3)) * fps));

    const rawRollEndFrame =
      p.rollEndFrame !== undefined &&
      p.rollEndFrame !== '' &&
      Number.isFinite(Number(p.rollEndFrame)) &&
      Number(p.rollEndFrame) > 0
        ? Math.round(Number(p.rollEndFrame))
        : Math.round(Math.max(0, Number(p.rollEndSec ?? 1.8)) * fps);
    const rollEndFrame = Math.max(rollStartFrame + 1, rawRollEndFrame);

    const rollP =
      f <= rollStartFrame
        ? 0
        : f >= rollEndFrame
          ? 1
          : cubicOut((f - rollStartFrame) / (rollEndFrame - rollStartFrame));
    const currentValue =
      rollP >= 1
        ? endValue
        : rollP <= 0
          ? startValue
          : startValue + (endValue - startValue) * rollP;

    const enterP = cubicOut(f / 10);
    const exitP = f > dur - 10 ? clamp01((dur - f) / 10) : 1;
    const alpha = enterP * exitP;
    if (alpha <= 0.002) return;

    const noteP =
      f >= rollEndFrame
        ? 1
        : cubicOut((f - (rollStartFrame + (rollEndFrame - rollStartFrame) * 0.55)) / 10);

    const themeKey = String(p.themePreset || 'warm-paper');
    const activePreset = getExplainerPreset(themeKey);
    const visualStyle = String(p.visualStyle || 'classic');
    const cardBg = pickThemeColor(themeKey, p.cardBgColor, '#f4ecda', activePreset.cardBg);
    const bgAlpha = activePreset.transparent ? 0 : clamp01(Number(p.cardBgOpacity ?? 95) / 100);
    const inkColor = pickThemeColor(themeKey, p.inkColor, '#1c1816', activePreset.ink);
    const accentColor = pickThemeColor(themeKey, p.accentColor, '#a62121', activePreset.accent);
    const resolvedFont = resolveExplainerFont(p, 'Noto Sans SC', fonts);

    const chrome = resolveExplainerCardChrome(
      visualStyle,
      activePreset,
      cardBg,
      inkColor,
      accentColor,
      bgAlpha,
      {
        radius: 18,
        padX: 66,
        padY: 50,
        padPlainX: 36,
        padPlainY: 24,
        topBarW: 7,
        classicAccentSide: 'top',
      },
    );

    const formatNum = (val: number) =>
      val.toLocaleString('en-US', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });

    const fontScale = clamp(Number(p.fontScale ?? 1) || 1, 0.8, 1.8);
    const fs = (base: number) => Math.round(base * fontScale);
    const titleFontSize =
      Number(p.titleFontSize) > 0 ? Math.round(Number(p.titleFontSize)) : fs(42);

    const cardW = Math.min(1440, dw * 0.88);
    const innerH =
      titleFontSize * 1.25 +
      28 +
      (startLabel || endLabel ? fs(30) * 1.2 + 10 : 0) +
      fs(96) * 1.15 +
      38 +
      18 +
      (footnote ? 24 + fs(34) * 1.2 : 0);
    const cardH = chrome.padY * 2 + innerH;
    const cardX = (dw - cardW) / 2;
    const cardY = (dh - cardH) / 2 + (1 - enterP) * 20;

    ctx.save();
    ctx.globalAlpha *= alpha;

    drawExplainerCardChrome(ctx, cardX, cardY, cardW, cardH, chrome);

    const contentX = cardX + chrome.padX;
    const contentW = cardW - chrome.padX * 2;
    let y = cardY + chrome.padY;

    // Metric title
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    setCanvasFont(ctx, { fontWeight: 700, fontSize: titleFontSize, fontFamily: resolvedFont });
    ctx.save();
    ctx.globalAlpha *= 0.82;
    drawStyledText(ctx, metricName, contentX, y + (titleFontSize * 1.25) / 2, {
      fillColor: inkColor,
    });
    ctx.restore();
    y += titleFontSize * 1.25 + 28;

    // Start value (left) -> Arrow (center) -> Current value (right)
    const labelH = startLabel || endLabel ? fs(30) * 1.2 + 10 : 0;
    const valRowH = fs(96) * 1.15;
    const midY = y + labelH + valRowH / 2;

    if (startLabel) {
      setCanvasFont(ctx, { fontWeight: 500, fontSize: fs(30), fontFamily: resolvedFont });
      ctx.save();
      ctx.globalAlpha *= 0.62;
      drawStyledText(ctx, startLabel, contentX, y + (fs(30) * 1.2) / 2, { fillColor: inkColor });
      ctx.restore();
    }

    ctx.save();
    ctx.globalAlpha *= 0.72;
    const startNumStr = formatNum(startValue);
    setCanvasFont(ctx, { fontWeight: 700, fontSize: fs(70), fontFamily: resolvedFont });
    const startNumW = ctx.measureText(startNumStr).width;
    drawStyledText(ctx, startNumStr, contentX, midY, { fillColor: inkColor });
    if (unit) {
      setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(36), fontFamily: resolvedFont });
      drawStyledText(ctx, unit, contentX + startNumW + 8, midY + fs(10), { fillColor: inkColor });
    }
    ctx.restore();

    // Center arrow
    const arrowCenterX = contentX + contentW * 0.45;
    const arrowLeft = arrowCenterX - 54;
    ctx.save();
    ctx.strokeStyle = accentColor;
    ctx.fillStyle = accentColor;
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(arrowLeft + 6, midY);
    ctx.lineTo(arrowLeft + 6 + 74 * clamp01(enterP * 1.4), midY);
    ctx.stroke();

    ctx.globalAlpha *= enterP;
    ctx.beginPath();
    ctx.moveTo(arrowLeft + 74, midY - 14);
    ctx.lineTo(arrowLeft + 74, midY + 14);
    ctx.lineTo(arrowLeft + 102, midY);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // Right target value
    const rightX = contentX + contentW;
    ctx.textAlign = 'right';
    if (endLabel) {
      setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(30), fontFamily: resolvedFont });
      drawStyledText(ctx, endLabel, rightX, y + (fs(30) * 1.2) / 2, { fillColor: accentColor });
    }
    const curStr = formatNum(currentValue);
    setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(42), fontFamily: resolvedFont });
    const unitW = unit ? ctx.measureText(unit).width + 10 : 0;
    setCanvasFont(ctx, { fontWeight: 900, fontSize: fs(96), fontFamily: resolvedFont });
    drawStyledText(ctx, curStr, rightX - unitW, midY, { fillColor: accentColor });
    if (unit) {
      setCanvasFont(ctx, { fontWeight: 700, fontSize: fs(42), fontFamily: resolvedFont });
      drawStyledText(ctx, unit, rightX, midY + fs(14), { fillColor: accentColor });
    }

    y += labelH + valRowH + 38;

    // Progress bar
    const barRadius = chrome.isEditorial ? 0 : 9;
    ctx.fillStyle = activePreset.track;
    drawRoundedRectPath(ctx, contentX, y, contentW, 18, barRadius);
    ctx.fill();

    const fillW = Math.max(contentW * 0.02, contentW * rollP);
    ctx.fillStyle = accentColor;
    drawRoundedRectPath(ctx, contentX, y, fillW, 18, barRadius);
    ctx.fill();

    y += 18;

    // Footnote
    if (footnote && noteP > 0.002) {
      y += 24 + (1 - noteP) * 8;
      ctx.save();
      ctx.globalAlpha *= noteP;
      ctx.textAlign = 'left';
      setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(34), fontFamily: resolvedFont });
      drawStyledText(ctx, footnote, contentX, y + (fs(34) * 1.2) / 2, {
        fillColor: accentColor,
      });
      ctx.restore();
    }

    ctx.restore();
  });
}
