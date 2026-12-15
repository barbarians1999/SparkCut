// Direct Canvas2D renderer for zuoren-explainer-bar-chart

import type { PlannedLayer } from '../../core/contracts';
import {
  drawRoundedRectCornersPath,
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
  hexToRgba,
  pickThemeColor,
  resolveExplainerCardChrome,
  resolveExplainerFont,
  withDesignSpace,
} from './theme';

function niceCeiling(maxVal: number): number {
  if (maxVal <= 0) return 100;
  const padded = maxVal * 1.12;
  const exp = Math.floor(Math.log10(padded));
  const base = Math.pow(10, exp);
  const frac = padded / base;
  let niceFrac = 10;
  if (frac <= 1.2) niceFrac = 1.2;
  else if (frac <= 1.5) niceFrac = 1.5;
  else if (frac <= 2) niceFrac = 2;
  else if (frac <= 2.5) niceFrac = 2.5;
  else if (frac <= 3) niceFrac = 3;
  else if (frac <= 4) niceFrac = 4;
  else if (frac <= 5) niceFrac = 5;
  else if (frac <= 6) niceFrac = 6;
  else if (frac <= 8) niceFrac = 8;
  return niceFrac * base;
}

export function computeBarChartAxisMax(
  items: readonly { value: number; unit: string }[],
  defaultUnit: string,
  customMax?: number,
): number {
  const dataMax = Math.max(1, ...items.map((it) => it.value));
  if (typeof customMax === 'number' && Number.isFinite(customMax) && customMax > 0) {
    return Math.max(dataMax, customMax);
  }
  const isPercentUnit = (u: string): boolean => u === '%' || u === '％';
  const isPercentSeries =
    items.length > 0 &&
    items.every((it) => isPercentUnit(it.unit) || (!it.unit && isPercentUnit(defaultUnit)));
  const rawMax = niceCeiling(dataMax);
  if (isPercentSeries && dataMax <= 100) {
    return Math.min(100, rawMax);
  }
  return rawMax;
}

interface FittedLabel {
  lines: string[];
  fontSize: number;
}

function splitTwoBalancedLines(
  ctx: Canvas2DContextLike,
  text: string,
  maxW: number,
  fontWeight: number,
  fontFamily: string,
  fontSize: number,
): string[] {
  setCanvasFont(ctx, { fontWeight, fontSize, fontFamily });
  if (ctx.measureText(text).width <= maxW) return [text];

  const chars = Array.from(text);
  if (chars.length <= 1) return [text];

  let bestSplit = -1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 1; i < chars.length; i += 1) {
    const line1 = chars.slice(0, i).join('').trimEnd();
    const line2 = chars.slice(i).join('').trimStart();
    if (!line1 || !line2) continue;
    const w1 = ctx.measureText(line1).width;
    const w2 = ctx.measureText(line2).width;
    const overflow = Math.max(0, w1 - maxW) + Math.max(0, w2 - maxW);
    const prevCh = chars[i - 1]!;
    const curCh = chars[i]!;
    const isGoodBreak =
      curCh === '（' ||
      curCh === '(' ||
      /\s/.test(prevCh) ||
      /[，、；：,:·\-—/]/.test(prevCh);
    const balance = Math.abs(w1 - w2);
    const score = overflow * 1000 + (isGoodBreak ? 0 : 120) + balance;
    if (score < bestScore) {
      bestScore = score;
      bestSplit = i;
    }
  }
  if (bestSplit > 0) {
    const l1 = chars.slice(0, bestSplit).join('').trimEnd();
    const l2 = chars.slice(bestSplit).join('').trimStart();
    if (l1 && l2) return [l1, l2];
  }
  return [text];
}

function truncateLineToWidth(
  ctx: Canvas2DContextLike,
  text: string,
  maxW: number,
  fontWeight: number,
  fontFamily: string,
  fontSize: number,
): string {
  setCanvasFont(ctx, { fontWeight, fontSize, fontFamily });
  if (ctx.measureText(text).width <= maxW) return text;
  const chars = Array.from(text);
  while (chars.length > 1 && ctx.measureText(`${chars.join('')}…`).width > maxW) {
    chars.pop();
  }
  return chars.length ? `${chars.join('')}…` : '…';
}

function fitLabelLines(
  ctx: Canvas2DContextLike,
  text: string,
  maxW: number,
  baseFontSize: number,
  fontWeight: number,
  fontFamily: string,
  maxLines = 2,
): FittedLabel {
  const safeMaxW = Math.max(24, maxW);
  setCanvasFont(ctx, { fontWeight, fontSize: baseFontSize, fontFamily });
  if (ctx.measureText(text).width <= safeMaxW) {
    return { lines: [text], fontSize: baseFontSize };
  }

  if (maxLines <= 1) {
    const measured = ctx.measureText(text).width;
    const scaled = Math.max(13, Math.floor(baseFontSize * (safeMaxW / Math.max(1, measured))));
    setCanvasFont(ctx, { fontWeight, fontSize: scaled, fontFamily });
    if (ctx.measureText(text).width <= safeMaxW) {
      return { lines: [text], fontSize: scaled };
    }
    return {
      lines: [truncateLineToWidth(ctx, text, safeMaxW, fontWeight, fontFamily, scaled)],
      fontSize: scaled,
    };
  }

  let fontSize = Math.max(13, Math.round(baseFontSize * 0.84));
  let lines = splitTwoBalancedLines(ctx, text, safeMaxW, fontWeight, fontFamily, fontSize);
  setCanvasFont(ctx, { fontWeight, fontSize, fontFamily });
  let widest = Math.max(...lines.map((l) => ctx.measureText(l).width));

  if (widest > safeMaxW) {
    const ratio = safeMaxW / widest;
    fontSize = Math.max(13, Math.floor(fontSize * ratio * 0.98));
    lines = splitTwoBalancedLines(ctx, text, safeMaxW, fontWeight, fontFamily, fontSize);
    setCanvasFont(ctx, { fontWeight, fontSize, fontFamily });
    widest = Math.max(...lines.map((l) => ctx.measureText(l).width));
  }

  if (widest > safeMaxW) {
    lines = lines.map((l) => truncateLineToWidth(ctx, l, safeMaxW, fontWeight, fontFamily, fontSize));
  }

  return { lines, fontSize };
}

export function renderBarChartToContext(
  ctx: Canvas2DContextLike,
  layer: PlannedLayer,
  width: number,
  height: number,
  fpsInput: number,
  fonts?: FontRegistry,
): void {
  const p = layer.props ?? {};
  const { f, fps, dur, dw, dh } = explainerTiming(layer, fpsInput, 180);

  withDesignSpace(ctx, width, height, dw, dh, () => {
    const resolvedFont = resolveExplainerFont(p, 'Noto Sans SC', fonts);
    const themeKey = String(p.themePreset || 'warm-paper');
    const visualStyle = String(p.visualStyle || 'classic');
    const activePreset = getExplainerPreset(themeKey);
    const cardBg = pickThemeColor(themeKey, p.cardBgColor, '#f4ecda', activePreset.cardBg);
    const inkColor = pickThemeColor(themeKey, p.inkColor, '#1c1816', activePreset.ink);
    const accentColor = pickThemeColor(themeKey, p.accentColor, '#a62121', activePreset.accent);
    const mutedBarColor = pickThemeColor(themeKey, p.mutedColor, '#8f8172', activePreset.mutedBar);
    const mutedInk = activePreset.mutedInk;
    const gridColor = activePreset.grid;
    const trackColor = activePreset.track;
    const bgAlpha = activePreset.transparent ? 0 : clamp01(Number(p.cardBgOpacity ?? 96) / 100);

    const chrome = resolveExplainerCardChrome(
      visualStyle,
      activePreset,
      cardBg,
      inkColor,
      accentColor,
      bgAlpha,
      {
        radius: 14,
        padX: 44,
        padY: 32,
        padPlainX: 24,
        padPlainY: 16,
        topBarW: 5,
        classicAccentSide: 'top',
      },
    );

    const defaultUnit = String(p.defaultUnit ?? '').trim();
    const highlightSet = new Set(
      String(p.highlightIndex || '')
        .split(/[,，\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1),
    );

    const parseNumeric = (raw: unknown) => {
      const cleaned = String(raw || '').replace(/,/g, '').trim();
      const m = /-?\d+(?:\.\d+)?/.exec(cleaned);
      if (!m) return { num: 0, unit: '', decimals: 0 };
      const val = Number(m[0]);
      const idx = cleaned.indexOf(m[0]);
      const rest = (cleaned.slice(0, idx) + cleaned.slice(idx + m[0].length)).trim();
      const dot = m[0].indexOf('.');
      const decimals = dot >= 0 ? Math.min(3, m[0].length - dot - 1) : 0;
      return { num: Number.isFinite(val) ? val : 0, unit: rest, decimals };
    };

    const rawRows = String(p.itemsText || '德国 | 45 | 年\n日本 | 78 | 年\n*新中国 | 27 | 年')
      .split(/\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 6);

    const parsedItems = rawRows.map((line, idx) => {
      const parts = line.split(/[|｜,，\t]+/).map((s) => s.trim());
      const rawName = parts[0] || `项目 ${idx + 1}`;
      const isStarred = rawName.startsWith('*') || highlightSet.has(idx + 1);
      const name = rawName.replace(/^\*+/, '').trim() || `项目 ${idx + 1}`;
      const parsedVal = parseNumeric(parts[1] ?? '0');
      const unit = parts[2] !== undefined && parts[2] !== '' ? parts[2] : parsedVal.unit || defaultUnit;
      const displayText = parts[3] && parts[3].trim() ? parts[3].trim() : '';
      return {
        name,
        value: Math.max(0, parsedVal.num),
        decimals: parsedVal.decimals,
        unit,
        displayText,
        isAccent: isStarred,
      };
    });

    const items =
      parsedItems.length >= 2
        ? parsedItems
        : parsedItems.length === 1
          ? [
              parsedItems[0]!,
              {
                name: '对照项',
                value: Math.max(10, Math.round(parsedItems[0]!.value * 0.5)),
                decimals: 0,
                unit: parsedItems[0]!.unit,
                displayText: '',
                isAccent: false,
              },
            ]
          : [
              { name: '德国', value: 45, decimals: 0, unit: '年', displayText: '', isAccent: false },
              { name: '日本', value: 78, decimals: 0, unit: '年', displayText: '', isAccent: false },
              { name: '新中国', value: 27, decimals: 0, unit: '年', displayText: '', isAccent: true },
            ];

    const customMax = Number(p.maxValue ?? 0);
    const axisMax = computeBarChartAxisMax(items, defaultUnit, customMax);

    const parsedItemFrames = String(p.itemFrames || '')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);

    const parsedTimesSec = String(p.itemTimesSec || '0.3, 0.9, 1.5')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);

    const growFrames = Math.max(4, Math.round(Math.max(0.1, Number(p.growDurationSec ?? 0.55)) * fps));
    const startFrames: number[] = [];
    for (let i = 0; i < items.length; i += 1) {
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

    const enterP = cubicOut(f / 10);
    const exitP = f > dur - 10 ? clamp01((dur - f) / 10) : 1;
    const alpha = enterP * exitP;
    if (alpha <= 0.002) return;

    const lastStart = startFrames[startFrames.length - 1] ?? 0;
    const footnoteP =
      f >= lastStart + growFrames
        ? 1
        : cubicOut((f - (lastStart + Math.round(growFrames * 0.45))) / 10);

    const isVertical = String(p.orientation || 'horizontal') === 'vertical';
    const showGrid = p.showGrid !== false;
    const showValueRoll = p.showValueRoll !== false;
    const posY = Number(p.posY ?? 46);
    const cardScale = clamp(Number(p.cardScale ?? 100) / 100, 0.5, 1.6);
    const effectiveScale = cardScale * 1.32;
    const fontScale = clamp(Number(p.fontScale ?? 1) || 1, 0.8, 1.8);
    const fs = (base: number) => Math.round(base * fontScale);
    const titleFontSize =
      Number(p.titleFontSize) > 0 ? Math.round(Number(p.titleFontSize)) : fs(32);
    const chartTitle = String(p.chartTitle ?? '工业化进程耗时对比').trim();
    const footnote = String(p.footnote || '').trim();
    const vAxisW = Math.round(84 * Math.max(1, fontScale * 0.88));

    const formatNum = (val: number, decimals: number) => {
      if (decimals > 0) {
        return val.toLocaleString('en-US', {
          minimumFractionDigits: decimals,
          maximumFractionDigits: decimals,
        });
      }
      return Math.round(val).toLocaleString('en-US');
    };

    const formatAxisTick = (val: number) => {
      if (axisMax <= 10) return Number(val.toFixed(1)).toString();
      return Math.round(val).toLocaleString('en-US');
    };

    const count = items.length;
    const rowGap = count >= 6 ? 18 : count === 5 ? 22 : 28;
    const baseBarHeight = count >= 6 ? 34 : count === 5 ? 40 : 48;
    const ticks = [0, 0.25, 0.5, 0.75, 1];

    const cardW = Math.min(1120, dw * 0.88);
    const contentWPre = cardW - chrome.padX * 2;
    const baseLabelFontSize = fs(count >= 5 ? 23 : 26);

    let hValW = Math.round(156 * Math.max(1, fontScale * 0.92));
    let hLabelW = Math.round(168 * Math.max(1, fontScale * 0.88));
    let barHeight = baseBarHeight;
    let fittedHorizontalLabels: FittedLabel[] = [];
    let fittedVerticalLabels: FittedLabel[] = [];

    if (!isVertical) {
      let maxValW = 0;
      let maxLabelMeasured = 0;
      for (const it of items) {
        const valText =
          it.displayText || `${formatNum(it.value, it.decimals)}${it.unit ? ` ${it.unit}` : ''}`;
        setCanvasFont(ctx, {
          fontWeight: it.isAccent ? 900 : 700,
          fontSize: baseLabelFontSize,
          fontFamily: resolvedFont,
        });
        maxValW = Math.max(maxValW, ctx.measureText(valText).width);

        setCanvasFont(ctx, {
          fontWeight: it.isAccent ? 800 : 700,
          fontSize: baseLabelFontSize,
          fontFamily: resolvedFont,
        });
        maxLabelMeasured = Math.max(maxLabelMeasured, ctx.measureText(it.name).width);
      }
      hValW = Math.round(
        clamp(Math.max(156 * Math.max(1, fontScale * 0.92), maxValW + 8), 120, contentWPre * 0.24),
      );
      const minLabelW = Math.round(168 * Math.max(1, fontScale * 0.88));
      const minPlotW = Math.max(260, Math.round(contentWPre * 0.34));
      const maxLabelW = Math.max(
        minLabelW,
        Math.min(Math.round(contentWPre * 0.38), contentWPre - hValW - 30 - minPlotW),
      );
      hLabelW = Math.round(clamp(Math.ceil(maxLabelMeasured) + 8, minLabelW, maxLabelW));

      fittedHorizontalLabels = items.map((it) =>
        fitLabelLines(
          ctx,
          it.name,
          hLabelW,
          baseLabelFontSize,
          it.isAccent ? 800 : 700,
          resolvedFont,
          2,
        ),
      );
      const maxWrappedLabelFs = fittedHorizontalLabels.reduce(
        (m, fl) => (fl.lines.length > 1 ? Math.max(m, fl.fontSize) : m),
        0,
      );
      if (maxWrappedLabelFs > 0) {
        barHeight = Math.max(baseBarHeight, Math.ceil(maxWrappedLabelFs * 2.35));
      }
    } else {
      const plotWPre = Math.max(120, contentWPre - vAxisW - 26);
      const vSlotMaxW = Math.max(60, Math.floor(plotWPre / count - 10));
      const vBaseFs = fs(count >= 5 ? 21 : 24);
      fittedVerticalLabels = items.map((it) =>
        fitLabelLines(ctx, it.name, vSlotMaxW, vBaseFs, it.isAccent ? 800 : 700, resolvedFont, 2),
      );
    }

    const maxVertWrapFs = fittedVerticalLabels.reduce(
      (m, fl) => (fl.lines.length > 1 ? Math.max(m, fl.fontSize) : m),
      0,
    );
    const titleH = chartTitle ? titleFontSize * 1.25 + (isVertical ? 20 : 24) + (chrome.isEditorial ? 12 : 0) : 0;
    const bodyH = isVertical
      ? 10 + 340 + 12 + fs(24) * 1.3 + (maxVertWrapFs > 0 ? Math.ceil(maxVertWrapFs * 1.2) : 0)
      : count * barHeight + Math.max(0, count - 1) * rowGap + (showGrid ? Math.round(38 * Math.max(1, fontScale * 0.9)) : 4);
    const footH = footnote ? 18 + 12 + fs(22) * 1.25 : 0;
    const cardH = chrome.padY * 2 + titleH + bodyH + footH;

    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.translate(dw / 2, (posY / 100) * dh + (1 - enterP) * 18);
    ctx.scale(effectiveScale, effectiveScale);

    const cardX = -cardW / 2;
    const cardY = -cardH / 2;

    drawExplainerCardChrome(ctx, cardX, cardY, cardW, cardH, chrome);

    const contentX = cardX + chrome.padX;
    const contentW = cardW - chrome.padX * 2;
    let y = cardY + chrome.padY;

    // Title
    if (chartTitle) {
      if (!chrome.isEditorial) {
        ctx.fillStyle = accentColor;
        drawRoundedRectPath(
          ctx,
          contentX,
          y + titleFontSize * 0.08,
          6,
          Math.round(titleFontSize * 0.92),
          chrome.isGlass ? 3 : 3,
        );
        ctx.fill();
      }
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      setCanvasFont(ctx, { fontWeight: 800, fontSize: titleFontSize, fontFamily: resolvedFont });
      drawStyledText(
        ctx,
        chartTitle,
        contentX + (chrome.isEditorial ? 0 : 18),
        y + (titleFontSize * 1.25) / 2,
        { fillColor: inkColor },
      );
      if (chrome.isEditorial) {
        ctx.fillStyle = inkColor;
        ctx.fillRect(contentX, y + titleFontSize * 1.25 + 6, contentW, 2);
      }
      y += titleH;
    }

    if (!isVertical) {
      const plotLeft = contentX + hLabelW + 16;
      const plotRight = contentX + contentW - hValW - 14;
      const plotW = Math.max(80, plotRight - plotLeft);
      const barsH = count * barHeight + Math.max(0, count - 1) * rowGap;

      if (showGrid) {
        for (let ti = 0; ti < ticks.length; ti += 1) {
          const ratio = ticks[ti]!;
          const gx = plotLeft + ratio * plotW;
          ctx.save();
          if (ti === 0) {
            ctx.globalAlpha *= 0.48;
            ctx.strokeStyle = mutedInk;
            ctx.lineWidth = 2;
          } else {
            ctx.strokeStyle = gridColor;
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 4]);
          }
          ctx.beginPath();
          ctx.moveTo(gx, y);
          ctx.lineTo(gx, y + barsH + 6);
          ctx.stroke();
          ctx.restore();

          setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(18), fontFamily: resolvedFont });
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          drawStyledText(ctx, formatAxisTick(axisMax * ratio), gx, y + barsH + 22, {
            fillColor: mutedInk,
          });
        }
      }

      for (let idx = 0; idx < items.length; idx += 1) {
        const it = items[idx]!;
        const startF = startFrames[idx] ?? 0;
        const rawP =
          f <= startF
            ? 0
            : f >= startF + growFrames
              ? 1
              : cubicOut((f - startF) / growFrames);
        const labelFade =
          f <= startF ? 0 : f >= startF + 8 ? 1 : cubicOut((f - startF) / 8);
        const fillRatio = clamp01(it.value / Math.max(1e-6, axisMax)) * rawP;
        const displayNum = rawP >= 1 ? it.value : showValueRoll ? it.value * rawP : it.value;
        const valueStr =
          rawP >= 1 && it.displayText
            ? it.displayText
            : `${formatNum(displayNum, it.decimals)}${it.unit ? ` ${it.unit}` : ''}`;
        const barFill = it.isAccent ? accentColor : mutedBarColor;
        const rowY = y + idx * (barHeight + rowGap);
        const midY = rowY + barHeight / 2;

        // Category label
        if (labelFade > 0.002) {
          const fitted = fittedHorizontalLabels[idx] ?? {
            lines: [it.name],
            fontSize: baseLabelFontSize,
          };
          const lineH = fitted.fontSize * 1.18;
          const totalH = fitted.lines.length * lineH;
          const firstLineY = midY - totalH / 2 + lineH / 2;
          ctx.save();
          ctx.globalAlpha *= labelFade;
          ctx.textAlign = 'right';
          ctx.textBaseline = 'middle';
          setCanvasFont(ctx, {
            fontWeight: it.isAccent ? 800 : 700,
            fontSize: fitted.fontSize,
            fontFamily: resolvedFont,
          });
          for (let li = 0; li < fitted.lines.length; li += 1) {
            drawStyledText(ctx, fitted.lines[li]!, contentX + hLabelW, firstLineY + li * lineH, {
              fillColor: it.isAccent ? accentColor : inkColor,
            });
          }
          ctx.restore();
        }

        // Bar track
        const barRad = chrome.isEditorial ? 0 : chrome.isGlass ? barHeight / 2 : 8;
        ctx.fillStyle = trackColor;
        drawRoundedRectPath(ctx, plotLeft, rowY, plotW, barHeight, barRad);
        ctx.fill();

        // Filled bar
        const fillW = plotW * fillRatio;
        if (fillW > 0.5) {
          ctx.save();
          if (it.isAccent) {
            ctx.shadowColor = hexToRgba(accentColor, 0.36);
            ctx.shadowBlur = 14;
            ctx.shadowOffsetY = 4;
          }
          ctx.fillStyle = barFill;
          if (chrome.isEditorial) {
            ctx.fillRect(plotLeft, rowY, fillW, barHeight);
          } else if (chrome.isGlass) {
            drawRoundedRectPath(ctx, plotLeft, rowY, fillW, barHeight, barHeight / 2);
            ctx.fill();
          } else {
            drawRoundedRectCornersPath(ctx, plotLeft, rowY, fillW, barHeight, 0, 8, 8, 0);
            ctx.fill();
          }
          ctx.restore();
        }

        // Value label
        if (rawP > 0.02) {
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          setCanvasFont(ctx, {
            fontWeight: it.isAccent ? 900 : 700,
            fontSize: fs(count >= 5 ? 23 : 26),
            fontFamily: resolvedFont,
          });
          drawStyledText(ctx, valueStr, plotRight + 14, midY, {
            fillColor: it.isAccent ? accentColor : inkColor,
          });
        }
      }
      y += bodyH;
    } else {
      // Vertical column chart
      const plotTop = y + 10;
      const plotH = 340;
      const plotLeft = contentX + vAxisW + 10;
      const plotW = Math.max(120, contentW - vAxisW - 26);

      // Y ticks + grid
      for (let ti = 0; ti < ticks.length; ti += 1) {
        const ratio = ticks[ti]!;
        const gy = plotTop + plotH - ratio * plotH;
        setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(19), fontFamily: resolvedFont });
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        drawStyledText(ctx, formatAxisTick(axisMax * ratio), contentX + vAxisW - 6, gy, {
          fillColor: mutedInk,
        });

        if (ti === 0) {
          ctx.fillStyle = hexToRgba(mutedInk, 0.55);
          ctx.fillRect(plotLeft, gy - 1, plotW, 2);
        } else if (showGrid) {
          ctx.save();
          ctx.strokeStyle = gridColor;
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(plotLeft, gy);
          ctx.lineTo(plotLeft + plotW, gy);
          ctx.stroke();
          ctx.restore();
        }
      }

      const colSlotW = plotW / count;
      const colW = count >= 5 ? 76 : count === 4 ? 92 : 112;
      for (let idx = 0; idx < items.length; idx += 1) {
        const it = items[idx]!;
        const startF = startFrames[idx] ?? 0;
        const rawP =
          f <= startF
            ? 0
            : f >= startF + growFrames
              ? 1
              : cubicOut((f - startF) / growFrames);
        const labelFade =
          f <= startF ? 0 : f >= startF + 8 ? 1 : cubicOut((f - startF) / 8);
        const colH = clamp01(it.value / Math.max(1e-6, axisMax)) * rawP * (plotH * 0.86);
        const cx = plotLeft + colSlotW * (idx + 0.5);
        const colX = cx - colW / 2;
        const colY = plotTop + plotH - colH;
        const barFill = it.isAccent ? accentColor : mutedBarColor;

        if (colH > 0.5) {
          ctx.save();
          if (it.isAccent) {
            ctx.shadowColor = hexToRgba(accentColor, 0.32);
            ctx.shadowBlur = 16;
            ctx.shadowOffsetY = -4;
          }
          ctx.fillStyle = barFill;
          const rTop = chrome.isEditorial ? 0 : chrome.isGlass ? 14 : 8;
          drawRoundedRectCornersPath(ctx, colX, colY, colW, colH, rTop, rTop, 0, 0);
          ctx.fill();
          ctx.restore();
        }

        if (rawP > 0.02) {
          const displayNum = rawP >= 1 ? it.value : showValueRoll ? it.value * rawP : it.value;
          const valueStr =
            rawP >= 1 && it.displayText
              ? it.displayText
              : `${formatNum(displayNum, it.decimals)}${it.unit ? ` ${it.unit}` : ''}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          setCanvasFont(ctx, {
            fontWeight: it.isAccent ? 900 : 700,
            fontSize: fs(count >= 5 ? 20 : 23),
            fontFamily: resolvedFont,
          });
          drawStyledText(ctx, valueStr, cx, colY - 8, {
            fillColor: it.isAccent ? accentColor : inkColor,
          });
        }

        if (labelFade > 0.002) {
          const fitted = fittedVerticalLabels[idx] ?? {
            lines: [it.name],
            fontSize: fs(count >= 5 ? 21 : 24),
          };
          const lineH = fitted.fontSize * 1.18;
          ctx.save();
          ctx.globalAlpha *= labelFade;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          setCanvasFont(ctx, {
            fontWeight: it.isAccent ? 800 : 700,
            fontSize: fitted.fontSize,
            fontFamily: resolvedFont,
          });
          for (let li = 0; li < fitted.lines.length; li += 1) {
            drawStyledText(ctx, fitted.lines[li]!, cx, plotTop + plotH + 12 + li * lineH, {
              fillColor: it.isAccent ? accentColor : inkColor,
            });
          }
          ctx.restore();
        }
      }
      y += bodyH;
    }

    // Footnote
    if (footnote && footnoteP > 0.002) {
      y += 18;
      ctx.save();
      ctx.globalAlpha *= footnoteP;
      ctx.fillStyle = hexToRgba(mutedInk, 0.22);
      ctx.fillRect(contentX, y, contentW, 1);
      y += 12 + (1 - footnoteP) * 6;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(22), fontFamily: resolvedFont });
      drawStyledText(ctx, footnote, contentX, y + (fs(22) * 1.25) / 2, { fillColor: mutedInk });
      ctx.restore();
    }

    ctx.restore();
  });
}
