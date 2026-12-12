// Direct Canvas2D renderer for zuoren-explainer-pie-chart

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
  withDesignSpace,
} from './theme';

interface PieSlice {
  name: string;
  pct: number;
  isAccent: boolean;
  color: string;
}

export function renderPieChartToContext(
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
    const mutedSliceColor = pickThemeColor(
      themeKey,
      p.mutedColor,
      '#b5a38d',
      activePreset.mutedSlice,
    );
    const mutedInk = activePreset.mutedInk;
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

    const parseSlices = (rawText: unknown, fallback: string): PieSlice[] => {
      const rows = String(rawText || fallback)
        .split(/\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 6);
      const parsed = rows.map((line, idx) => {
        const parts = line.split(/[|｜,，\t]+/).map((s) => s.trim());
        const rawName = parts[0] || `类别 ${idx + 1}`;
        const isAccent = rawName.startsWith('*');
        const name = rawName.replace(/^\*+/, '').trim() || `类别 ${idx + 1}`;
        const numMatch = /-?\d+(?:\.\d+)?/.exec(String(parts[1] ?? '0').replace(/,/g, ''));
        const rawVal = numMatch ? Math.max(0, Number(numMatch[0])) : 0;
        return { name, rawVal, isAccent };
      });
      const nonZero =
        parsed.length >= 2
          ? parsed
          : [
              { name: '文盲人口', rawVal: 80, isAccent: true },
              { name: '识字人口', rawVal: 20, isAccent: false },
            ];
      const total = nonZero.reduce((sum, s) => sum + s.rawVal, 0);
      const safeTotal = total > 0 ? total : nonZero.length;
      const hasExplicitAccent = nonZero.some((s) => s.isAccent);
      let nonAccentIdx = 0;
      return nonZero.map((s, idx) => {
        const accent = hasExplicitAccent ? s.isAccent : idx === 0;
        let color: string;
        if (accent) {
          color = accentColor;
        } else {
          color =
            nonAccentIdx === 0
              ? mutedSliceColor
              : activePreset.palette[(nonAccentIdx - 1) % activePreset.palette.length]!;
          nonAccentIdx += 1;
        }
        const pct = total > 0 ? (s.rawVal / safeTotal) * 100 : 100 / nonZero.length;
        return { name: s.name, pct, isAccent: accent, color };
      });
    };

    const leftSlices = parseSlices(p.slicesText, '*文盲人口 | 80\n识字人口 | 20');
    const rightSlices = parseSlices(p.compareSlicesText, '*文盲人口 | 20\n识字人口 | 80');

    const isDual = String(p.layoutMode || 'dual') === 'dual';
    const isDonut = String(p.chartStyle || 'donut') === 'donut';
    const dualAnimStyle = String(p.dualAnimStyle || 'morph');

    const sweepStartFrame =
      p.sweepStartFrame !== undefined &&
      p.sweepStartFrame !== '' &&
      Number.isFinite(Number(p.sweepStartFrame)) &&
      Number(p.sweepStartFrame) >= 0
        ? Math.max(0, Math.round(Number(p.sweepStartFrame)))
        : Math.max(0, Math.round(Math.max(0, Number(p.sweepStartSec ?? 0.3)) * fps));
    const rawSweepEnd =
      p.sweepEndFrame !== undefined &&
      p.sweepEndFrame !== '' &&
      Number.isFinite(Number(p.sweepEndFrame)) &&
      Number(p.sweepEndFrame) > 0
        ? Math.round(Number(p.sweepEndFrame))
        : Math.round(Math.max(0.2, Number(p.sweepEndSec ?? 1.4)) * fps);
    const sweepEndFrame = Math.max(sweepStartFrame + 1, rawSweepEnd);
    const sweepP =
      f <= sweepStartFrame
        ? 0
        : f >= sweepEndFrame
          ? 1
          : cubicOut((f - sweepStartFrame) / (sweepEndFrame - sweepStartFrame));

    const compareStartFrame =
      p.compareStartFrame !== undefined &&
      p.compareStartFrame !== '' &&
      Number.isFinite(Number(p.compareStartFrame)) &&
      Number(p.compareStartFrame) >= 0
        ? Math.max(0, Math.round(Number(p.compareStartFrame)))
        : Math.max(0, Math.round(Math.max(0, Number(p.compareStartSec ?? 1.6)) * fps));
    const rawCompareEnd =
      p.compareEndFrame !== undefined &&
      p.compareEndFrame !== '' &&
      Number.isFinite(Number(p.compareEndFrame)) &&
      Number(p.compareEndFrame) > 0
        ? Math.round(Number(p.compareEndFrame))
        : Math.round(Math.max(0.2, Number(p.compareEndSec ?? 2.6)) * fps);
    const compareEndFrame = Math.max(compareStartFrame + 1, rawCompareEnd);
    const compareP =
      f <= compareStartFrame
        ? 0
        : f >= compareEndFrame
          ? 1
          : cubicOut((f - compareStartFrame) / (compareEndFrame - compareStartFrame));

    const enterP = cubicOut(f / 10);
    const exitP = f > dur - 10 ? clamp01((dur - f) / 10) : 1;
    const alpha = enterP * exitP;
    if (alpha <= 0.002) return;

    const posY = Number(p.posY ?? 46);
    const cardScale = clamp(Number(p.cardScale ?? 100) / 100, 0.5, 1.6);
    const effectiveScale = cardScale * 1.32;
    const fontScale = clamp(Number(p.fontScale ?? 1) || 1, 0.8, 1.8);
    const fs = (base: number) => Math.round(base * fontScale);
    const titleFontSize =
      Number(p.titleFontSize) > 0 ? Math.round(Number(p.titleFontSize)) : fs(32);
    const chartTitle = String(p.chartTitle ?? '全国文盲率前后变化对比').trim();
    const leftTitle = String(p.leftTitle ?? '1949 年').trim();
    const rightTitle = String(p.rightTitle ?? '1978 年').trim();
    const compareBadge = String(p.compareBadge ?? '↓ 60 个百分点').trim();
    const footnote = String(p.footnote || '').trim();

    const formatPct = (val: number) => {
      const rounded = Math.round(val * 10) / 10;
      return `${Math.abs(rounded - Math.round(rounded)) < 0.05 ? Math.round(rounded) : rounded.toFixed(1)}%`;
    };

    const polar = (cx: number, cy: number, r: number, deg: number) => {
      const rad = (deg * Math.PI) / 180;
      return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
    };

    const drawPieChart = (
      slices: readonly PieSlice[],
      sweepRatio: number,
      cx: number,
      cy: number,
      rOuter: number,
      explodePx: number,
      showNamesInCallout: boolean,
    ) => {
      const rInner = isDonut ? Math.round(rOuter * (fontScale > 1.1 ? 0.6 : 0.56)) : 0;
      const totalSweepDeg = 360 * clamp01(sweepRatio);
      const maxAngle = -90 + Math.max(0, Math.min(360, totalSweepDeg));

      // Background ring/circle
      ctx.save();
      ctx.fillStyle = hexToRgba(mutedInk, 0.12);
      ctx.beginPath();
      ctx.arc(cx, cy, rOuter, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      let cursor = -90;
      interface Callout {
        slice: PieSlice;
        ax: number;
        ay: number;
        kx: number;
        ky: number;
        onRight: boolean;
        reveal: number;
      }
      const callouts: Callout[] = [];

      for (let i = 0; i < slices.length; i += 1) {
        const sl = slices[i]!;
        const fullSpan = (sl.pct / 100) * 360;
        const sliceEnd = cursor + fullSpan;
        const visEnd = Math.min(sliceEnd, maxAngle);
        const visSpan = Math.max(0, visEnd - cursor);
        const midDeg = cursor + fullSpan / 2;
        const offset = sl.isAccent && explodePx > 0 ? explodePx : 0;
        const ox = offset > 0 ? Math.cos((midDeg * Math.PI) / 180) * offset : 0;
        const oy = offset > 0 ? Math.sin((midDeg * Math.PI) / 180) * offset : 0;

        if (visSpan > 0.08) {
          const startRad = (cursor * Math.PI) / 180;
          const endRad = ((cursor + Math.min(359.98, visSpan)) * Math.PI) / 180;
          const scx = cx + ox;
          const scy = cy + oy;
          ctx.save();
          ctx.fillStyle = sl.color;
          ctx.beginPath();
          if (rInner <= 0.5) {
            if (visSpan >= 359.9) {
              ctx.arc(scx, scy, rOuter, 0, Math.PI * 2);
            } else {
              ctx.moveTo(scx, scy);
              ctx.arc(scx, scy, rOuter, startRad, endRad, false);
              ctx.closePath();
            }
          } else {
            ctx.arc(scx, scy, rOuter, startRad, endRad, false);
            ctx.arc(scx, scy, rInner, endRad, startRad, true);
            ctx.closePath();
          }
          ctx.fill();
          if (visSpan < 359.9) {
            ctx.strokeStyle =
              !chrome.isMinimal && bgAlpha > 0 ? cardBg : 'rgba(0,0,0,0.22)';
            ctx.lineWidth = 2.5;
            ctx.lineJoin = 'round';
            ctx.stroke();
          }
          ctx.restore();
        }

        if (sl.pct >= 0.5) {
          const anchorPt = polar(cx + ox, cy + oy, rOuter + 6, midDeg);
          const kneePt = polar(cx + ox, cy + oy, rOuter + 28, midDeg);
          const onRight = Math.cos((midDeg * Math.PI) / 180) >= -0.05;
          callouts.push({
            slice: sl,
            ax: anchorPt.x,
            ay: anchorPt.y,
            kx: kneePt.x,
            ky: kneePt.y,
            onRight,
            reveal: clamp01((totalSweepDeg - (cursor + 90 + fullSpan * 0.35)) / 24),
          });
        }
        cursor = sliceEnd;
      }

      // Donut center label
      if (isDonut) {
        const focusSlice = slices.find((s) => s.isAccent) ?? slices[0]!;
        const focusDisplayPct =
          sweepRatio >= 1 ? focusSlice.pct : focusSlice.pct * clamp01(sweepRatio);
        const centerPctFont = Math.min(isDual ? fs(40) : fs(48), Math.round(rInner * 0.74));
        const centerNameFont = Math.min(isDual ? fs(20) : fs(23), Math.round(rInner * 0.36));

        ctx.save();
        ctx.globalAlpha *= clamp01(sweepRatio * 2.5);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        setCanvasFont(ctx, { fontWeight: 900, fontSize: centerPctFont, fontFamily: resolvedFont });
        drawStyledText(ctx, formatPct(focusDisplayPct), cx, cy - centerNameFont * 0.45, {
          fillColor: accentColor,
        });
        setCanvasFont(ctx, { fontWeight: 700, fontSize: centerNameFont, fontFamily: resolvedFont });
        drawStyledText(ctx, focusSlice.name, cx, cy + centerNameFont * 0.9, {
          fillColor: mutedInk,
        });
        ctx.restore();
      }

      // Spread vertical callouts per side so labels never collide
      const adjustSide = (list: Callout[]) => {
        const sorted = [...list].sort((a, b) => a.ky - b.ky);
        const minGap = Math.round(40 * fontScale);
        for (let i = 1; i < sorted.length; i += 1) {
          if (sorted[i]!.ky - sorted[i - 1]!.ky < minGap) {
            sorted[i]!.ky = sorted[i - 1]!.ky + minGap;
          }
        }
        return sorted;
      };

      const allCallouts = [
        ...adjustSide(callouts.filter((c) => c.onRight)),
        ...adjustSide(callouts.filter((c) => !c.onRight)),
      ];

      for (const c of allCallouts) {
        if (c.reveal <= 0.02) continue;
        const endX = c.onRight
          ? c.kx + (showNamesInCallout ? 28 : 20)
          : c.kx - (showNamesInCallout ? 28 : 20);
        const textX = endX + (c.onRight ? 8 : -8);
        ctx.save();
        ctx.globalAlpha *= c.reveal;
        ctx.strokeStyle = c.slice.isAccent ? accentColor : mutedInk;
        ctx.lineWidth = 2;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(c.ax, c.ay);
        ctx.lineTo(c.kx, c.ky);
        ctx.lineTo(endX, c.ky);
        ctx.stroke();

        ctx.fillStyle = c.slice.color;
        ctx.beginPath();
        ctx.arc(c.ax, c.ay, 3.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.textAlign = c.onRight ? 'left' : 'right';
        ctx.textBaseline = 'middle';
        setCanvasFont(ctx, {
          fontWeight: c.slice.isAccent ? 800 : 700,
          fontSize: showNamesInCallout ? fs(22) : fs(23),
          fontFamily: resolvedFont,
        });
        drawStyledText(
          ctx,
          showNamesInCallout ? `${c.slice.name} ${formatPct(c.slice.pct)}` : formatPct(c.slice.pct),
          textX,
          c.ky,
          { fillColor: c.slice.isAccent ? accentColor : inkColor },
        );
        ctx.restore();
      }
    };

    const canMorph = isDual && dualAnimStyle === 'morph' && leftSlices.length === rightSlices.length;
    const activeRightSlices = canMorph
      ? rightSlices.map((rs, i) => ({
          ...rs,
          pct: leftSlices[i]!.pct + (rs.pct - leftSlices[i]!.pct) * compareP,
        }))
      : rightSlices;
    const rightSweepRatio = canMorph ? sweepP : compareP;

    const legendSlices = isDual
      ? rightSlices.map((rs, idx) => ({
          name: rs.name,
          color: rs.color,
          isAccent: rs.isAccent,
          label:
            leftSlices[idx] && leftSlices[idx]!.name === rs.name
              ? `${rs.name}（${formatPct(leftSlices[idx]!.pct)} → ${formatPct(rs.pct)}）`
              : `${rs.name} ${formatPct(rs.pct)}`,
        }))
      : leftSlices.map((ls) => ({
          name: ls.name,
          color: ls.color,
          isAccent: ls.isAccent,
          label: `${ls.name} ${formatPct(ls.pct)}`,
        }));

    const footTargetFrame = isDual ? compareEndFrame : sweepEndFrame;
    const footNoteP =
      f >= footTargetFrame
        ? 1
        : cubicOut(
            (f - (sweepStartFrame + Math.round((footTargetFrame - sweepStartFrame) * 0.55))) / 10,
          );

    const cardW = Math.min(isDual ? 1160 : 1000, dw * 0.9);
    const contentW = cardW - chrome.padX * 2;
    const titleH = chartTitle
      ? titleFontSize * 1.25 + (isDual ? 16 : 8) + (chrome.isEditorial ? 12 : 0)
      : 0;
    const subTitleH = isDual && (leftTitle || rightTitle) ? fs(24) * 1.3 + 4 : 0;
    const bodyH = isDual ? subTitleH + 330 : 420;
    const legendH = 10 + fs(22) * 1.4;
    const footH = footnote ? 16 + 12 + fs(22) * 1.25 : 0;
    const cardH = chrome.padY * 2 + titleH + bodyH + legendH + footH;

    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.translate(dw / 2, (posY / 100) * dh + (1 - enterP) * 18);
    ctx.scale(effectiveScale, effectiveScale);

    const cardX = -cardW / 2;
    const cardY = -cardH / 2;
    drawExplainerCardChrome(ctx, cardX, cardY, cardW, cardH, chrome);

    const contentX = cardX + chrome.padX;
    let y = cardY + chrome.padY;

    // Title
    if (chartTitle) {
      if (!chrome.isEditorial) {
        ctx.fillStyle = accentColor;
        drawRoundedRectPath(ctx, contentX, y + titleFontSize * 0.08, 6, Math.round(titleFontSize * 0.92), 3);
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

    if (!isDual) {
      drawPieChart(leftSlices, sweepP, 0, y + 210, 148, 8, true);
      y += 420;
    } else {
      const sideW = (contentW - 158 - 24) / 2;
      const leftCx = contentX + sideW / 2;
      const rightCx = contentX + contentW - sideW / 2;
      const chartCy = y + subTitleH + 165;

      if (leftTitle) {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        setCanvasFont(ctx, { fontWeight: 800, fontSize: fs(24), fontFamily: resolvedFont });
        drawStyledText(ctx, leftTitle, leftCx, y + (fs(24) * 1.2) / 2, { fillColor: mutedInk });
      }
      drawPieChart(leftSlices, sweepP, leftCx, chartCy, 112, 5, false);

      // Center arrow + compareBadge
      ctx.save();
      ctx.globalAlpha *= clamp01(0.25 + 0.75 * compareP);
      const midX = 0;
      const arrowY = chartCy - 16;
      ctx.strokeStyle = accentColor;
      ctx.fillStyle = accentColor;
      ctx.lineWidth = 4.5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(midX - 38, arrowY);
      ctx.lineTo(midX - 38 + 60 * Math.max(0.25, compareP), arrowY);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(midX + 20, arrowY - 10);
      ctx.lineTo(midX + 20, arrowY + 10);
      ctx.lineTo(midX + 40, arrowY);
      ctx.closePath();
      ctx.fill();

      if (compareBadge) {
        ctx.save();
        ctx.globalAlpha *= compareP >= 0.99 ? 1 : clamp01(compareP * 1.4);
        setCanvasFont(ctx, { fontWeight: 800, fontSize: fs(20), fontFamily: resolvedFont });
        const bw = ctx.measureText(compareBadge).width + 28;
        const bh = fs(20) * 1.3 + 12;
        ctx.fillStyle = accentColor;
        drawRoundedRectPath(ctx, midX - bw / 2, chartCy + 10, bw, bh, chrome.isEditorial ? 2 : bh / 2);
        ctx.fill();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        drawStyledText(ctx, compareBadge, midX, chartCy + 10 + bh / 2, {
          fillColor: activePreset.accentText,
        });
        ctx.restore();
      }
      ctx.restore();

      ctx.save();
      ctx.globalAlpha *= canMorph ? 1 : clamp01(0.2 + 0.8 * rightSweepRatio);
      if (rightTitle) {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        setCanvasFont(ctx, { fontWeight: 800, fontSize: fs(24), fontFamily: resolvedFont });
        drawStyledText(ctx, rightTitle, rightCx, y + (fs(24) * 1.2) / 2, { fillColor: accentColor });
      }
      drawPieChart(activeRightSlices, rightSweepRatio, rightCx, chartCy, 112, 5, false);
      ctx.restore();

      y += bodyH;
    }

    // Legend row
    y += 10;
    setCanvasFont(ctx, { fontWeight: 700, fontSize: fs(22), fontFamily: resolvedFont });
    const legendWidths = legendSlices.map((lg) => 14 + 9 + ctx.measureText(lg.label).width);
    const totalLegendW = legendWidths.reduce((s, w) => s + w, 0) + Math.max(0, legendSlices.length - 1) * 26;
    let lx = -totalLegendW / 2;
    const legendMidY = y + (fs(22) * 1.4) / 2;

    for (let li = 0; li < legendSlices.length; li += 1) {
      const lg = legendSlices[li]!;
      ctx.fillStyle = lg.color;
      drawRoundedRectPath(
        ctx,
        lx,
        legendMidY - 7,
        14,
        14,
        chrome.isEditorial ? 0 : chrome.isGlass ? 7 : 4,
      );
      ctx.fill();
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      setCanvasFont(ctx, {
        fontWeight: lg.isAccent ? 800 : 600,
        fontSize: fs(22),
        fontFamily: resolvedFont,
      });
      drawStyledText(ctx, lg.label, lx + 23, legendMidY, {
        fillColor: lg.isAccent ? accentColor : inkColor,
      });
      lx += legendWidths[li]! + 26;
    }
    y += fs(22) * 1.4;

    // Footnote
    if (footnote && footNoteP > 0.002) {
      y += 16;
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
