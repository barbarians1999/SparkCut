// Direct Canvas2D renderer for zuoren-explainer-line-chart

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
  hexToRgba,
  pickThemeColor,
  resolveExplainerCardChrome,
  resolveExplainerFont,
  springOut,
  withDesignSpace,
} from './theme';

interface Pt2 {
  x: number;
  y: number;
  val: number;
}

function traceSmoothHermite(ctx: Canvas2DContextLike, pts: readonly Pt2[]): void {
  if (pts.length <= 2) {
    ctx.moveTo(pts[0]!.x, pts[0]!.y);
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i]!.x, pts[i]!.y);
    return;
  }
  const n = pts.length;
  const dx: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const dxi = Math.max(1e-6, pts[i + 1]!.x - pts[i]!.x);
    dx.push(dxi);
    slopes.push((pts[i + 1]!.y - pts[i]!.y) / dxi);
  }
  const tangents: number[] = [slopes[0]!];
  for (let i = 1; i < n - 1; i += 1) {
    if (slopes[i - 1]! * slopes[i]! <= 0) {
      tangents.push(0);
    } else {
      const w1 = dx[i - 1]! + 2 * dx[i]!;
      const w2 = 2 * dx[i - 1]! + dx[i]!;
      tangents.push((w1 + w2) / (w1 / slopes[i - 1]! + w2 / slopes[i]!));
    }
  }
  tangents.push(slopes[n - 2]!);

  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 0; i < n - 1; i += 1) {
    const hStep = dx[i]! / 3;
    const cp1x = pts[i]!.x + hStep;
    const cp1y = pts[i]!.y + tangents[i]! * hStep;
    const cp2x = pts[i + 1]!.x - hStep;
    const cp2y = pts[i + 1]!.y - tangents[i + 1]! * hStep;
    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, pts[i + 1]!.x, pts[i + 1]!.y);
  }
}

export function renderLineChartToContext(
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
    const secondaryColor = pickThemeColor(
      themeKey,
      p.mutedColor,
      '#3d5a73',
      activePreset.secondary,
    );
    const tertiaryColor = activePreset.tertiary;
    const mutedInk = activePreset.mutedInk;
    const gridColor = activePreset.grid;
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
        padY: 30,
        padPlainX: 24,
        padPlainY: 16,
        topBarW: 5,
        classicAccentSide: 'top',
      },
    );

    const rawXLabels = String(p.xLabels || '1952, 1957, 1965, 1970, 1975, 1979')
      .split(/[,，|｜\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);

    const rawSeriesLines = String(p.seriesText || '*中国钢产量 | 135, 535, 1223, 1779, 2390, 3448')
      .split(/\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 3);

    const parsedSeries = rawSeriesLines
      .map((line, idx) => {
        const pipeIdx = line.search(/[|｜]/);
        let rawName = `曲线 ${idx + 1}`;
        let valuesRaw = line;
        if (pipeIdx >= 0) {
          rawName = line.slice(0, pipeIdx).trim() || rawName;
          valuesRaw = line.slice(pipeIdx + 1).trim();
        }
        const isPrimary =
          rawName.startsWith('*') ||
          (idx === 0 && !rawSeriesLines.some((l) => l.trim().startsWith('*')));
        const name = rawName.replace(/^\*+/, '').trim() || `曲线 ${idx + 1}`;
        const vals = valuesRaw
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => Number(s.replace(/,/g, '')))
          .filter((n) => Number.isFinite(n));
        return { name, isPrimary, values: vals };
      })
      .filter((s) => s.values.length > 0);

    const seriesList =
      parsedSeries.length > 0
        ? parsedSeries
        : [{ name: '中国钢产量', isPrimary: true, values: [135, 535, 1223, 1779, 2390, 3448] }];

    const maxPts = Math.max(2, rawXLabels.length, ...seriesList.map((s) => s.values.length));
    const xLabels = Array.from({ length: maxPts }, (_, i) => rawXLabels[i] || `T${i + 1}`);

    const normalizedSeries = seriesList.map((s, sIdx) => {
      const vals = Array.from({ length: maxPts }, (_, i) =>
        i < s.values.length ? s.values[i]! : s.values[s.values.length - 1]!,
      );
      const color =
        sIdx === 0 ? accentColor : sIdx === 1 ? secondaryColor : tertiaryColor;
      return { ...s, values: vals, color };
    });

    const allValues = normalizedSeries.flatMap((s) => s.values);
    const rawMin = Math.min(...allValues);
    const rawMax = Math.max(...allValues);
    const customYMin = Number(p.yMin ?? -1);
    const customYMax = Number(p.yMax ?? -1);

    const niceMax = (v: number): number => {
      if (v <= 0) return 100;
      const padded = v * 1.15;
      const exp = Math.floor(Math.log10(padded));
      const base = Math.pow(10, exp);
      const frac = padded / base;
      let nf = 10;
      if (frac <= 1.2) nf = 1.2;
      else if (frac <= 1.5) nf = 1.5;
      else if (frac <= 2) nf = 2;
      else if (frac <= 2.5) nf = 2.5;
      else if (frac <= 3) nf = 3;
      else if (frac <= 4) nf = 4;
      else if (frac <= 5) nf = 5;
      else if (frac <= 6) nf = 6;
      else if (frac <= 8) nf = 8;
      return nf * base;
    };

    const yMinVal = customYMin >= 0 ? customYMin : rawMin >= 0 ? 0 : Math.floor(rawMin * 1.1);
    const yMaxVal = customYMax > yMinVal ? customYMax : Math.max(yMinVal + 10, niceMax(rawMax));
    const ySpan = Math.max(1e-6, yMaxVal - yMinVal);

    const drawStartFrame =
      p.drawStartFrame !== undefined &&
      p.drawStartFrame !== '' &&
      Number.isFinite(Number(p.drawStartFrame)) &&
      Number(p.drawStartFrame) >= 0
        ? Math.max(0, Math.round(Number(p.drawStartFrame)))
        : Math.max(0, Math.round(Math.max(0, Number(p.drawStartSec ?? 0.3)) * fps));
    const rawDrawEnd =
      p.drawEndFrame !== undefined &&
      p.drawEndFrame !== '' &&
      Number.isFinite(Number(p.drawEndFrame)) &&
      Number(p.drawEndFrame) > 0
        ? Math.round(Number(p.drawEndFrame))
        : Math.round(Math.max(0.2, Number(p.drawEndSec ?? 2.4)) * fps);
    const drawEndFrame = Math.max(drawStartFrame + 1, rawDrawEnd);
    const drawP =
      f <= drawStartFrame
        ? 0
        : f >= drawEndFrame
          ? 1
          : cubicOut((f - drawStartFrame) / (drawEndFrame - drawStartFrame));

    const hlTokens = String(p.highlightNodes ?? '1952, 1979')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const hlCueFramesOverride = String(p.highlightFrames || '')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);
    const hlCueTimesSec = String(p.highlightTimesSec ?? '0.5, 2.3')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);

    const highlightMap = new Map<number, number>();
    hlTokens.forEach((tok, hIdx) => {
      let idx = xLabels.findIndex((lbl) => lbl === tok);
      if (idx < 0) {
        const n = Number(tok);
        if (Number.isInteger(n) && n >= 1 && n <= maxPts) idx = n - 1;
      }
      if (idx >= 0) {
        let cueFrame: number;
        if (hIdx < hlCueFramesOverride.length) cueFrame = Math.round(hlCueFramesOverride[hIdx]!);
        else if (hIdx < hlCueTimesSec.length) cueFrame = Math.round(hlCueTimesSec[hIdx]! * fps);
        else {
          const frac = maxPts > 1 ? idx / (maxPts - 1) : 0;
          cueFrame = Math.round(drawStartFrame + (drawEndFrame - drawStartFrame) * frac);
        }
        highlightMap.set(idx, cueFrame);
      }
    });

    const enterP = cubicOut(f / 10);
    const exitP = f > dur - 10 ? clamp01((dur - f) / 10) : 1;
    const alpha = enterP * exitP;
    if (alpha <= 0.002) return;

    const chartTitle = String(p.chartTitle ?? '历年钢产量增长趋势').trim();
    const unit = String(p.unit ?? '万吨').trim();
    const footnote = String(p.footnote || '').trim();
    const curveMode = String(p.curveMode || 'linear');
    const showNodeValues = p.showNodeValues !== false;
    const posY = Number(p.posY ?? 46);
    const cardScale = clamp(Number(p.cardScale ?? 100) / 100, 0.5, 1.6);
    const effectiveScale = cardScale * 1.32;
    const fontScale = clamp(Number(p.fontScale ?? 1) || 1, 0.8, 1.8);
    const fs = (base: number) => Math.round(base * fontScale);
    const titleFontSize =
      Number(p.titleFontSize) > 0 ? Math.round(Number(p.titleFontSize)) : fs(32);

    const svgW = 1040;
    const svgH = 400;
    const padL = Math.round(102 + (fontScale - 1) * 34);
    const padR = Math.round(78 + (fontScale - 1) * 44);
    const padT = Math.round(54 + (fontScale - 1) * 28);
    const padB = Math.round(64 + (fontScale - 1) * 22);
    const plotW = svgW - padL - padR;
    const plotH = svgH - padT - padB;

    const formatVal = (val: number) => {
      if (Math.abs(val) < 10 && Math.abs(val - Math.round(val)) > 0.01) return val.toFixed(1);
      return Math.round(val).toLocaleString('en-US');
    };

    const yTicks = [0, 0.25, 0.5, 0.75, 1];
    const footNoteP =
      f >= drawEndFrame
        ? 1
        : cubicOut((f - (drawStartFrame + (drawEndFrame - drawStartFrame) * 0.6)) / 10);

    const cardW = Math.min(1140, dw * 0.89);
    const contentW = cardW - chrome.padX * 2;
    const chartScale = contentW / svgW;
    const chartH = svgH * chartScale;
    const headerH = titleFontSize * 1.25 + 14 + (chrome.isEditorial ? 12 : 0);
    const footH = footnote ? 10 + 12 + fs(22) * 1.25 : 0;
    const cardH = chrome.padY * 2 + headerH + chartH + footH;

    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.translate(dw / 2, (posY / 100) * dh + (1 - enterP) * 18);
    ctx.scale(effectiveScale, effectiveScale);

    const cardX = -cardW / 2;
    const cardY = -cardH / 2;
    drawExplainerCardChrome(ctx, cardX, cardY, cardW, cardH, chrome);

    const contentX = cardX + chrome.padX;
    let y = cardY + chrome.padY;

    // Header row: title + unit pill + series legend
    let cursorX = contentX;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    if (chartTitle) {
      if (!chrome.isEditorial) {
        ctx.fillStyle = accentColor;
        drawRoundedRectPath(
          ctx,
          cursorX,
          y + titleFontSize * 0.08,
          6,
          Math.round(titleFontSize * 0.92),
          3,
        );
        ctx.fill();
        cursorX += 18;
      }
      setCanvasFont(ctx, { fontWeight: 800, fontSize: titleFontSize, fontFamily: resolvedFont });
      drawStyledText(ctx, chartTitle, cursorX, y + (titleFontSize * 1.25) / 2, {
        fillColor: inkColor,
      });
      cursorX += ctx.measureText(chartTitle).width + 14;
    }

    if (unit) {
      const unitTxt = `单位：${unit}`;
      setCanvasFont(ctx, { fontWeight: 700, fontSize: fs(19), fontFamily: resolvedFont });
      const uw = ctx.measureText(unitTxt).width + 20;
      const uh = fs(19) * 1.35;
      ctx.fillStyle = hexToRgba(mutedInk, 0.12);
      drawRoundedRectPath(ctx, cursorX, y + (titleFontSize * 1.25 - uh) / 2, uw, uh, 6);
      ctx.fill();
      drawStyledText(ctx, unitTxt, cursorX + 10, y + (titleFontSize * 1.25) / 2, {
        fillColor: mutedInk,
      });
    }

    if (normalizedSeries.length > 1) {
      setCanvasFont(ctx, { fontWeight: 700, fontSize: fs(21), fontFamily: resolvedFont });
      let lx = contentX + contentW;
      for (let si = normalizedSeries.length - 1; si >= 0; si -= 1) {
        const s = normalizedSeries[si]!;
        const sw = ctx.measureText(s.name).width;
        lx -= sw;
        drawStyledText(ctx, s.name, lx, y + (titleFontSize * 1.25) / 2, { fillColor: inkColor });
        lx -= 26;
        ctx.fillStyle = s.color;
        drawRoundedRectPath(ctx, lx, y + (titleFontSize * 1.25) / 2 - 2, 18, 4, 2);
        ctx.fill();
        lx -= 18;
      }
    }

    if (chrome.isEditorial) {
      ctx.fillStyle = inkColor;
      ctx.fillRect(contentX, y + titleFontSize * 1.25 + 6, contentW, 2);
    }

    y += headerH;

    // Chart plot space scaled to svgW x svgH
    ctx.save();
    ctx.translate(contentX, y);
    ctx.scale(chartScale, chartScale);

    const xOf = (i: number) => padL + (maxPts > 1 ? (i / (maxPts - 1)) * plotW : plotW * 0.5);
    const yOf = (val: number) => padT + plotH - clamp01((val - yMinVal) / ySpan) * plotH;

    // Y grid & labels
    for (let ti = 0; ti < yTicks.length; ti += 1) {
      const ratio = yTicks[ti]!;
      const gy = padT + plotH - ratio * plotH;
      const val = yMinVal + ratio * ySpan;
      ctx.save();
      ctx.strokeStyle = ti === 0 ? hexToRgba(mutedInk, 0.55) : gridColor;
      ctx.lineWidth = ti === 0 ? 2 : 1.2;
      if (ti > 0) ctx.setLineDash([6, 6]);
      ctx.beginPath();
      ctx.moveTo(padL, gy);
      ctx.lineTo(padL + plotW, gy);
      ctx.stroke();
      ctx.restore();

      setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(19), fontFamily: resolvedFont });
      ctx.textAlign = 'end';
      ctx.textBaseline = 'middle';
      drawStyledText(ctx, formatVal(val), padL - 12, gy, { fillColor: mutedInk });
    }

    // X labels & highlight guide lines
    for (let xi = 0; xi < xLabels.length; xi += 1) {
      const gx = xOf(xi);
      const hlCue = highlightMap.get(xi);
      const hlP =
        hlCue !== undefined ? (f >= hlCue + 10 ? 1 : springOut((f - hlCue) / 10)) : 0;
      const isLit = hlP > 0.2;

      if (isLit) {
        ctx.save();
        ctx.globalAlpha *= 0.45 * clamp01(hlP);
        ctx.strokeStyle = accentColor;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(gx, padT);
        ctx.lineTo(gx, padT + plotH);
        ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      ctx.globalAlpha *= 0.6;
      ctx.strokeStyle = mutedInk;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(gx, padT + plotH);
      ctx.lineTo(gx, padT + plotH + 6);
      ctx.stroke();
      ctx.restore();

      setCanvasFont(ctx, {
        fontWeight: isLit ? 800 : 600,
        fontSize: isLit ? fs(23) : fs(20),
        fontFamily: resolvedFont,
      });
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      drawStyledText(
        ctx,
        xLabels[xi]!,
        gx,
        padT + plotH + Math.round(28 * Math.max(1, fontScale * 0.9)),
        { fillColor: isLit ? accentColor : inkColor },
      );
    }

    // Clipped line & area sweep
    const revealW = Math.max(0, plotW * drawP + 16);
    if (revealW > 0.5) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(padL - 8, 0, revealW, svgH);
      ctx.clip();

      for (let si = 0; si < normalizedSeries.length; si += 1) {
        const s = normalizedSeries[si]!;
        const pts: Pt2[] = s.values.map((v, i) => ({ x: xOf(i), y: yOf(v), val: v }));

        if (si === 0 && normalizedSeries.length === 1) {
          ctx.save();
          ctx.beginPath();
          if (curveMode === 'smooth') traceSmoothHermite(ctx, pts);
          else {
            ctx.moveTo(pts[0]!.x, pts[0]!.y);
            for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i]!.x, pts[i]!.y);
          }
          ctx.lineTo(pts[pts.length - 1]!.x, padT + plotH);
          ctx.lineTo(pts[0]!.x, padT + plotH);
          ctx.closePath();
          const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
          grad.addColorStop(0, hexToRgba(accentColor, 0.24));
          grad.addColorStop(1, hexToRgba(accentColor, 0.01));
          ctx.fillStyle = grad;
          ctx.fill();
          ctx.restore();
        }

        ctx.save();
        ctx.strokeStyle = s.color;
        ctx.lineWidth = si === 0 ? 5 : 3.5;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        if (curveMode === 'smooth') traceSmoothHermite(ctx, pts);
        else {
          ctx.moveTo(pts[0]!.x, pts[0]!.y);
          for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i]!.x, pts[i]!.y);
        }
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    }

    // Points & normal node labels (unclipped)
    for (let si = 0; si < normalizedSeries.length; si += 1) {
      const s = normalizedSeries[si]!;
      const pts: Pt2[] = s.values.map((v, i) => ({ x: xOf(i), y: yOf(v), val: v }));
      for (let pi = 0; pi < pts.length; pi += 1) {
        const pt = pts[pi]!;
        const isHl = si === 0 && highlightMap.has(pi);
        const ptFrac = maxPts > 1 ? pi / (maxPts - 1) : 0;
        const ptVis = drawP >= 0.999 ? 1 : clamp01((drawP - ptFrac + 0.04) / 0.08);
        if (ptVis <= 0.01) continue;

        ctx.save();
        ctx.globalAlpha *= ptVis;
        ctx.fillStyle = chrome.isMinimal ? s.color : cardBg;
        ctx.strokeStyle = s.color;
        ctx.lineWidth = si === 0 ? 3.5 : 2.5;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, si === 0 ? 6 : 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        if (showNodeValues && !isHl) {
          ctx.textAlign =
            pts.length > 1 && pi === 0
              ? 'start'
              : pts.length > 1 && pi === pts.length - 1
                ? 'end'
                : 'center';
          ctx.textBaseline = 'bottom';
          setCanvasFont(ctx, {
            fontWeight: 700,
            fontSize: si === 0 ? fs(20) : fs(18),
            fontFamily: resolvedFont,
          });
          drawStyledText(
            ctx,
            formatVal(pt.val),
            pt.x,
            pt.y - Math.round(14 * Math.max(1, fontScale * 0.85)),
            { fillColor: si === 0 ? inkColor : mutedInk },
          );
        }
        ctx.restore();
      }
    }

    // Highlight node callout badges
    const primaryVals = normalizedSeries[0]!.values;
    for (let pi = 0; pi < primaryVals.length; pi += 1) {
      const hlCue = highlightMap.get(pi);
      if (hlCue === undefined) continue;
      const val = primaryVals[pi]!;
      const ptX = xOf(pi);
      const ptY = yOf(val);
      const popP = f >= hlCue + 12 ? 1 : springOut((f - hlCue) / 12);
      if (popP <= 0.02) continue;

      const pillText = `${formatVal(val)}${unit ? ` ${unit}` : ''}`;
      setCanvasFont(ctx, { fontWeight: 800, fontSize: fs(20), fontFamily: resolvedFont });
      const textW = ctx.measureText(pillText).width;
      const pillW = Math.max(Math.round(86 * fontScale), Math.round(textW + 28 * fontScale));
      const pillH = Math.round(36 * fontScale);
      const badgeX = clamp(ptX, padL + pillW / 2, padL + plotW - pillW / 2);
      const badgeY = Math.max(
        Math.round(24 * fontScale),
        ptY - Math.round(34 * Math.max(1, fontScale * 0.9)),
      ) + (1 - popP) * 8;

      ctx.save();
      ctx.globalAlpha *= clamp01(popP * 1.4);

      ctx.fillStyle = hexToRgba(accentColor, 0.22);
      ctx.beginPath();
      ctx.arc(ptX, ptY, 14 * popP, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = accentColor;
      ctx.strokeStyle = activePreset.accentText;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(ptX, ptY, 8.5 * clamp01(popP), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = accentColor;
      drawRoundedRectPath(
        ctx,
        badgeX - pillW / 2,
        badgeY - Math.round(pillH * 0.56),
        pillW,
        pillH,
        chrome.isEditorial ? 0 : chrome.isGlass ? 18 : 7,
      );
      ctx.fill();

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      drawStyledText(ctx, pillText, badgeX, badgeY - Math.round(pillH * 0.06), {
        fillColor: activePreset.accentText,
      });

      ctx.restore();
    }

    ctx.restore(); // end svgW x svgH plot

    y += chartH;

    // Footnote
    if (footnote && footNoteP > 0.002) {
      y += 10;
      ctx.save();
      ctx.globalAlpha *= footNoteP;
      ctx.fillStyle = hexToRgba(mutedInk, 0.22);
      ctx.fillRect(contentX, y, contentW, 1);
      y += 12 + (1 - footNoteP) * 6;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(22), fontFamily: resolvedFont });
      drawStyledText(ctx, footnote, contentX, y + (fs(22) * 1.25) / 2, { fillColor: mutedInk });
      ctx.restore();
    }

    ctx.restore();
  });
}
