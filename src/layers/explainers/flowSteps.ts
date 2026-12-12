// Direct Canvas2D renderer for zuoren-explainer-flow-steps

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
  explainerTiming,
  getExplainerPreset,
  hexToRgba,
  pickThemeColor,
  pickThemeColorWithFallback,
  resolveExplainerFont,
  springOut,
  withDesignSpace,
  wrapLinesByWidth,
} from './theme';

export function renderFlowStepsToContext(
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
    const rawSteps = String(p.stepsText || '劳动者\n劳动资料\n*劳动对象')
      .split(/\n|→|->/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6);
    const steps = rawSteps.length ? rawSteps : ['步骤一', '步骤二', '步骤三'];

    const highlightSet = new Set(
      String(p.highlightSteps || '')
        .split(/[,，\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1),
    );

    const parsedStepFrames = String(p.stepFrames || '')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);

    const parsedTimes = String(p.stepTimesSec || '0.2, 1.0, 1.8')
      .split(/[,，\s]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);

    const stepStartFrames: number[] = [];
    for (let i = 0; i < steps.length; i += 1) {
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

    const exitOpacity = f > dur - 10 ? clamp01((dur - f) / 10) : 1;
    if (exitOpacity <= 0.002) return;

    const isVertical = String(p.direction || 'horizontal') === 'vertical';
    const posY = Number(p.posY ?? 50);
    const cardScale = clamp(Number(p.cardScale ?? 100) / 100, 0.5, 1.8);

    const themeKey = String(p.themePreset || 'warm-paper');
    const activePreset = getExplainerPreset(themeKey);
    const boxBg = pickThemeColorWithFallback(
      themeKey,
      p.boxBgColor,
      '#f4ecda',
      p.cardBgColor,
      '#f4ecda',
      activePreset.cardBg,
    );
    const boxInk = pickThemeColorWithFallback(
      themeKey,
      p.boxTextColor,
      '#1c1816',
      p.inkColor,
      '#1c1816',
      activePreset.ink,
    );
    const boxBorder = pickThemeColor(themeKey, p.boxBorderColor, '#8c7a65', activePreset.mutedBar);
    const accentBg = pickThemeColorWithFallback(
      themeKey,
      p.accentBgColor,
      '#a62121',
      p.accentColor,
      '#a62121',
      activePreset.accent,
    );
    const accentInk = pickThemeColor(themeKey, p.accentTextColor, '#fff8ee', activePreset.accentText);
    const arrowColor = pickThemeColorWithFallback(
      themeKey,
      p.arrowColor,
      '#a62121',
      p.accentColor,
      '#a62121',
      activePreset.accent,
    );
    const resolvedFont = resolveExplainerFont(p, 'Noto Sans SC', fonts);

    const rawFlowStyle = String(p.visualStyle || 'classic');
    const flowStyle =
      rawFlowStyle === 'minimal'
        ? 'underline'
        : rawFlowStyle === 'pill-accent'
          ? 'pill'
          : rawFlowStyle;

    const count = steps.length;
    const boxFontSize = count >= 5 ? 38 : count === 4 ? 46 : 54;
    const padV = count >= 5 ? 20 : 32;
    const padH = count >= 5 ? 30 : 46;
    const arrowH = count >= 5 ? 44 : 60;
    const arrowW = count >= 5 ? 64 : 84;
    const gap = isVertical ? (count >= 5 ? 12 : 18) : count >= 5 ? 16 : 24;

    const boxMinW = isVertical ? 520 : count >= 5 ? 190 : 260;
    const boxMaxW = isVertical ? 960 : Math.floor((dw - 200) / count);

    interface MeasuredBox {
      label: string;
      lines: string[];
      isAccent: boolean;
      w: number;
      h: number;
      startFrame: number;
    }

    const measured: MeasuredBox[] = steps.map((rawLabel, idx) => {
      const isAccent = rawLabel.startsWith('*') || highlightSet.has(idx + 1);
      const label = rawLabel.replace(/^\*+/, '').trim();
      setCanvasFont(ctx, {
        fontWeight: isAccent ? 800 : 700,
        fontSize: boxFontSize,
        fontFamily: resolvedFont,
      });
      const effPadH = flowStyle === 'pill' ? padH + 12 : flowStyle === 'underline' ? Math.max(16, Math.round(padH * 0.65)) : padH;
      const lines = wrapLinesByWidth(ctx, label, Math.max(80, boxMaxW - effPadH * 2));
      const maxLineW = Math.max(...lines.map((l) => ctx.measureText(l).width));
      const w = clamp(maxLineW + effPadH * 2, boxMinW, boxMaxW);
      const numExtraH = flowStyle === 'underline' ? Math.max(18, Math.round(boxFontSize * 0.42)) + 8 : 0;
      const effPadT = flowStyle === 'underline' ? 12 : padV;
      const effPadB = flowStyle === 'underline' ? 16 : padV;
      const h = effPadT + effPadB + numExtraH + lines.length * boxFontSize * 1.3;
      return {
        label,
        lines,
        isAccent,
        w,
        h,
        startFrame: stepStartFrames[idx] ?? 0,
      };
    });

    const totalMainSpan = isVertical
      ? measured.reduce((s, b) => s + b.h, 0) + Math.max(0, count - 1) * (arrowH + gap * 2)
      : measured.reduce((s, b) => s + b.w, 0) + Math.max(0, count - 1) * (arrowW + gap * 2);

    ctx.save();
    ctx.globalAlpha *= exitOpacity;
    const centerY = (posY / 100) * dh;
    ctx.translate(dw / 2, centerY);
    ctx.scale(cardScale, cardScale);

    let cursor = -totalMainSpan / 2;

    for (let idx = 0; idx < measured.length; idx += 1) {
      const box = measured[idx]!;
      const boxP = clamp01((f - box.startFrame) / 10);
      const springVal = springOut(boxP);
      const arrowP = idx > 0 ? cubicOut((f - (box.startFrame - 4)) / 8) : 0;

      // Arrow before box
      if (idx > 0) {
        cursor += gap;
        if (arrowP > 0.002) {
          ctx.save();
          ctx.globalAlpha *= clamp01(arrowP * 2);
          ctx.strokeStyle = arrowColor;
          ctx.fillStyle = arrowColor;
          ctx.lineWidth = flowStyle === 'underline' ? 4 : 6;
          ctx.lineCap = 'round';
          if (flowStyle === 'underline') ctx.setLineDash([6, 5]);

          if (isVertical) {
            const ax = 0;
            const ay0 = cursor + 3;
            const ay1 = cursor + 3 + (arrowH - 20) * arrowP;
            ctx.beginPath();
            ctx.moveTo(ax, ay0);
            ctx.lineTo(ax, ay1);
            ctx.stroke();
            ctx.setLineDash([]);
            if (arrowP > 0.35) {
              ctx.save();
              ctx.globalAlpha *= clamp01((arrowP - 0.35) / 0.45);
              ctx.beginPath();
              ctx.moveTo(-11, cursor + arrowH - 20);
              ctx.lineTo(11, cursor + arrowH - 20);
              ctx.lineTo(0, cursor + arrowH - 2);
              ctx.closePath();
              ctx.fill();
              ctx.restore();
            }
          } else {
            const ay = 0;
            const ax0 = cursor + 3;
            const ax1 = cursor + 3 + (arrowW - 26) * arrowP;
            ctx.beginPath();
            ctx.moveTo(ax0, ay);
            ctx.lineTo(ax1, ay);
            ctx.stroke();
            ctx.setLineDash([]);
            if (arrowP > 0.35) {
              ctx.save();
              ctx.globalAlpha *= clamp01((arrowP - 0.35) / 0.45);
              ctx.beginPath();
              ctx.moveTo(cursor + arrowW - 28, -12);
              ctx.lineTo(cursor + arrowW - 28, 12);
              ctx.lineTo(cursor + arrowW - 4, 0);
              ctx.closePath();
              ctx.fill();
              ctx.restore();
            }
          }
          ctx.restore();
        }
        cursor += (isVertical ? arrowH : arrowW) + gap;
      }

      // Draw box
      const bx = isVertical ? -box.w / 2 : cursor;
      const by = isVertical ? cursor : -box.h / 2;
      const boxAlpha = clamp01(boxP * 2.4);

      if (boxAlpha > 0.002) {
        ctx.save();
        ctx.globalAlpha *= boxAlpha;
        const sc = 0.86 + 0.14 * springVal;
        const ty = (1 - springVal) * 14;
        const bcx = bx + box.w / 2;
        const bcy = by + box.h / 2;
        ctx.translate(bcx, bcy + ty);
        ctx.scale(sc, sc);
        ctx.translate(-bcx, -bcy);

        const bg = box.isAccent ? accentBg : boxBg;
        const fg =
          flowStyle === 'underline'
            ? box.isAccent
              ? accentBg
              : boxInk
            : box.isAccent
              ? accentInk
              : boxInk;

        if (flowStyle === 'underline') {
          ctx.fillStyle = box.isAccent ? accentBg : arrowColor;
          ctx.fillRect(bx, by + box.h - 6, box.w, 6);
        } else {
          const radius =
            flowStyle === 'pill'
              ? box.h / 2
              : flowStyle === 'editorial'
                ? 0
                : flowStyle === 'glass'
                  ? 24
                  : 14;

          ctx.save();
          if (flowStyle === 'editorial') {
            ctx.shadowColor = box.isAccent ? boxInk : accentBg;
            ctx.shadowOffsetX = 6;
            ctx.shadowOffsetY = 6;
          } else {
            ctx.shadowColor = box.isAccent ? hexToRgba(accentBg, 0.28) : 'rgba(0,0,0,0.16)';
            ctx.shadowBlur = flowStyle === 'glass' ? 42 : 28;
            ctx.shadowOffsetY = 12;
          }
          ctx.fillStyle =
            flowStyle === 'glass' ? hexToRgba(bg, box.isAccent ? 0.9 : 0.78) : bg;
          drawRoundedRectPath(ctx, bx, by, box.w, box.h, radius);
          ctx.fill();
          ctx.restore();

          ctx.strokeStyle =
            flowStyle === 'editorial'
              ? box.isAccent
                ? accentBg
                : boxInk
              : flowStyle === 'glass'
                ? activePreset.glassBorder
                : box.isAccent
                  ? accentBg
                  : boxBorder;
          ctx.lineWidth = flowStyle === 'glass' ? 1.5 : flowStyle === 'pill' ? 2 : 3;
          drawRoundedRectPath(ctx, bx, by, box.w, box.h, radius);
          ctx.stroke();
        }

        // Box text
        let textTop = by + (flowStyle === 'underline' ? 12 : padV);
        if (flowStyle === 'underline') {
          const numSize = Math.max(18, Math.round(boxFontSize * 0.42));
          setCanvasFont(ctx, { fontWeight: 800, fontSize: numSize, fontFamily: resolvedFont });
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.save();
          ctx.globalAlpha *= 0.9;
          drawStyledText(ctx, String(idx + 1).padStart(2, '0'), bcx, textTop + numSize / 2, {
            fillColor: box.isAccent ? accentBg : arrowColor,
          });
          ctx.restore();
          textTop += numSize + 8;
        }

        setCanvasFont(ctx, {
          fontWeight: box.isAccent ? 800 : 700,
          fontSize: boxFontSize,
          fontFamily: resolvedFont,
        });
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const lineAdv = boxFontSize * 1.3;
        for (let li = 0; li < box.lines.length; li += 1) {
          drawStyledText(ctx, box.lines[li]!, bcx, textTop + li * lineAdv + lineAdv / 2, {
            fillColor: fg,
          });
        }
        ctx.restore();
      }

      cursor += isVertical ? box.h : box.w;
    }

    ctx.restore();
  });
}
