// Direct Canvas2D renderer for zuoren-explainer-scan-focus

import type { PlannedLayer } from '../../core/contracts';
import {
  drawRoundedRectPath,
  drawStyledText,
  setCanvasFont,
  type Canvas2DContextLike,
} from '../canvasBackend';
import type { FontRegistry } from '../FontRegistry';
import {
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

export function renderScanFocusToContext(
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
    const cx = (Number(p.boxX ?? 42) / 100) * dw;
    const cy = (Number(p.boxY ?? 48) / 100) * dh;
    const bw = Math.max(40, (Number(p.boxW ?? 28) / 100) * dw);
    const bh = Math.max(40, (Number(p.boxH ?? 32) / 100) * dh);
    const x0 = cx - bw / 2;
    const y0 = cy - bh / 2;
    const x1 = cx + bw / 2;
    const y1 = cy + bh / 2;

    const lockFrame =
      p.lockStartFrame !== undefined &&
      p.lockStartFrame !== '' &&
      Number.isFinite(Number(p.lockStartFrame)) &&
      Number(p.lockStartFrame) >= 0
        ? Math.max(0, Math.round(Number(p.lockStartFrame)))
        : Math.max(0, Math.round(Number(p.lockStartSec ?? 0.4) * fps));

    const scanDuration =
      p.scanDurationFrames !== undefined &&
      Number.isFinite(Number(p.scanDurationFrames)) &&
      Number(p.scanDurationFrames) > 0
        ? Math.max(1, Math.round(Number(p.scanDurationFrames)))
        : p.scanStartFrame !== undefined &&
            p.scanStartFrame !== '' &&
            Number.isFinite(Number(p.scanStartFrame)) &&
            Number(p.scanStartFrame) >= 0
          ? Math.max(1, lockFrame - Math.max(0, Math.round(Number(p.scanStartFrame))))
          : 12;

    const scanStart =
      p.scanStartFrame !== undefined &&
      p.scanStartFrame !== '' &&
      Number.isFinite(Number(p.scanStartFrame)) &&
      Number(p.scanStartFrame) >= 0
        ? Math.max(0, Math.round(Number(p.scanStartFrame)))
        : Math.max(0, lockFrame - scanDuration);
    const scanEndFrame = Math.max(scanStart + 1, lockFrame);
    const scanP =
      f < scanStart
        ? 0
        : f <= scanEndFrame
          ? clamp01((f - scanStart) / Math.max(1, scanEndFrame - scanStart))
          : 1;
    const scanVisible = f >= scanStart && f <= scanEndFrame + 2;
    const scanOpacity =
      f > scanEndFrame ? clamp01(1 - (f - scanEndFrame) / 2) : clamp01(scanP * 3);

    const lockEndSec = Number(p.lockEndSec ?? 0);
    const exitEnd =
      p.lockEndFrame !== undefined &&
      p.lockEndFrame !== '' &&
      Number.isFinite(Number(p.lockEndFrame)) &&
      Number(p.lockEndFrame) > 0
        ? Math.min(dur, Math.round(Number(p.lockEndFrame)))
        : lockEndSec > 0
          ? Math.min(dur, Math.round(lockEndSec * fps))
          : dur;
    const exitStart = Math.max(lockFrame + 8, exitEnd - 10);
    const exitOpacity =
      f >= exitEnd
        ? 0
        : f > exitStart
          ? clamp01((exitEnd - f) / Math.max(1, exitEnd - exitStart))
          : 1;
    if (exitOpacity <= 0.002) return;

    const lockP = clamp01((f - lockFrame) / 10);
    const boxSpring = springOut(lockP);
    const boxScale = lockP <= 0 ? 1.22 : 1.22 - 0.22 * boxSpring;
    const boxOpacity = clamp01(lockP * 2.2) * exitOpacity;

    const leaderP = cubicOut((f - (lockFrame + 3)) / 10);
    const labelP = cubicOut((f - (lockFrame + 6)) / 9);

    const resolvedFont = resolveExplainerFont(p, 'Noto Sans SC', fonts);
    const themeKey = String(p.themePreset || 'warm-paper');
    const activePreset = getExplainerPreset(themeKey);
    const frameColor = pickThemeColor(themeKey, p.frameColor, '#f4ecda', activePreset.scanFrame);
    const accentColor = pickThemeColor(
      themeKey,
      p.accentColor,
      '#c83228',
      themeKey === 'warm-paper' ? '#c83228' : activePreset.accent,
    );
    const textColor = pickThemeColorWithFallback(
      themeKey,
      p.textColor,
      '#fff8ee',
      p.inkColor,
      '#1c1816',
      activePreset.scanText,
    );
    const labelBgColor = pickThemeColorWithFallback(
      themeKey,
      p.labelBgColor,
      '#1c1816',
      p.cardBgColor,
      '#f4ecda',
      activePreset.scanLabelBg,
    );
    const bgAlpha = activePreset.transparent
      ? 0
      : clamp01(Number(p.labelBgOpacity ?? 78) / 100);

    const rawScanStyle = String(p.visualStyle || 'classic');
    const scanStyle =
      rawScanStyle === 'editorial'
        ? 'dashed-frame'
        : rawScanStyle === 'glass'
          ? 'circle-radar'
          : rawScanStyle === 'minimal'
            ? 'underline-callout'
            : rawScanStyle === 'pill-accent'
              ? 'full-box'
              : rawScanStyle;

    // Leader coordinates
    const dir = String(p.leaderDir || p.leaderDirection || 'right');
    const len = Math.max(30, Number(p.leaderLength ?? 140));
    const arm = Math.max(22, Math.min(56, Math.min(bw, bh) * 0.24));
    const strokeW = 5;

    let ax = x1;
    let ay = cy;
    let mx = ax + 24;
    let my = ay - 18;
    let ex = mx + len;
    let ey = my;

    if (dir === 'left') {
      ax = x0;
      ay = cy;
      mx = ax - 24;
      my = ay - 18;
      ex = mx - len;
      ey = my;
    } else if (dir === 'down') {
      ax = cx;
      ay = y1;
      mx = ax + 20;
      my = ay + Math.max(24, len * 0.55);
      ex = mx + Math.max(48, len * 0.7);
      ey = my;
    } else if (dir === 'up') {
      ax = cx;
      ay = y0;
      mx = ax + 20;
      my = ay - Math.max(24, len * 0.55);
      ex = mx + Math.max(48, len * 0.7);
      ey = my;
    }

    const parseEndCoord = (val: unknown): number | null => {
      if (val === undefined || val === null || val === '') return null;
      const n = Number(val);
      return Number.isFinite(n) && n >= 0 ? Math.max(0, Math.min(100, n)) : null;
    };
    let endXPct = parseEndCoord(p.endX ?? p.targetX ?? p.leaderEndX);
    let endYPct = parseEndCoord(p.endY ?? p.targetY ?? p.leaderEndY);
    if (endXPct === null && endYPct === null && typeof p.endPoint === 'string' && p.endPoint.trim()) {
      const parts = p.endPoint
        .split(/[,，\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n));
      if (parts.length >= 2 && parts[0]! >= 0 && parts[1]! >= 0) {
        endXPct = Math.max(0, Math.min(100, parts[0]!));
        endYPct = Math.max(0, Math.min(100, parts[1]!));
      }
    }

    if (endXPct !== null || endYPct !== null) {
      const tx = endXPct !== null ? (endXPct / 100) * dw : ex;
      const ty = endYPct !== null ? (endYPct / 100) * dh : ey;
      if (tx > x1 + 16) {
        ax = x1;
        ay = cy;
        const dx = tx - ax;
        const dy = ty - ay;
        const diagRun =
          dx <= 36
            ? dx * 0.4
            : Math.min(dx * 0.55, Math.max(18, Math.min(Math.abs(dy), dx - 28)));
        mx = ax + Math.max(0, diagRun);
        my = ty;
      } else if (tx < x0 - 16) {
        ax = x0;
        ay = cy;
        const dx = ax - tx;
        const dy = ty - ay;
        const diagRun =
          dx <= 36
            ? dx * 0.4
            : Math.min(dx * 0.55, Math.max(18, Math.min(Math.abs(dy), dx - 28)));
        mx = ax - Math.max(0, diagRun);
        my = ty;
      } else {
        ax = cx;
        ay = ty < cy ? y0 : y1;
        const dxAbs = Math.abs(tx - ax);
        const dyAbs = Math.abs(ty - ay);
        const signX = tx >= ax ? 1 : -1;
        if (dxAbs < 12) {
          mx = (ax + tx) / 2;
          my = (ay + ty) / 2;
        } else {
          const diagX =
            dxAbs <= 32
              ? dxAbs * 0.4
              : Math.min(dxAbs * 0.45, Math.max(12, Math.min(dyAbs * 0.5, dxAbs - 24)));
          mx = ax + signX * Math.max(0, diagX);
          my = ty;
        }
      }
      ex = tx;
      ey = ty;
    }

    const pointsLeft = ex < ax - 4;
    const rawLabel =
      p.labelText === undefined || p.labelText === null ? '重点目标锁定' : String(p.labelText);
    const labelText = rawLabel.trim();
    const subText = String(p.subText ?? '').trim();
    const hasLabelCard = labelText.length > 0 || subText.length > 0;

    // 1. Scanning sweep line
    if (scanVisible) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, y0, bw, bh);
      ctx.clip();
      ctx.globalAlpha *= scanOpacity * exitOpacity;

      const beamY = y0 + scanP * bh;
      const trailGrad = ctx.createLinearGradient(0, beamY - 36, 0, beamY);
      trailGrad.addColorStop(0, 'rgba(0,0,0,0)');
      trailGrad.addColorStop(1, hexToRgba(accentColor, 0.45));
      ctx.fillStyle = trailGrad;
      ctx.fillRect(x0, beamY - 36, bw, 36);

      ctx.shadowColor = accentColor;
      ctx.shadowBlur = 12;
      ctx.fillStyle = frameColor;
      ctx.fillRect(x0, beamY - 2, bw, 4);
      ctx.restore();
    }

    // 2. Target Lock Box
    if (boxOpacity > 0.002) {
      ctx.save();
      ctx.globalAlpha *= boxOpacity;
      ctx.translate(cx, cy);
      ctx.scale(boxScale, boxScale);
      ctx.translate(-bw / 2, -bh / 2);

      if (scanStyle === 'classic') {
        ctx.save();
        ctx.globalAlpha *= 0.28;
        ctx.strokeStyle = frameColor;
        ctx.lineWidth = 1;
        ctx.strokeRect(0, 0, bw, bh);
        ctx.restore();
      }

      if (scanStyle === 'full-box') {
        ctx.fillStyle = hexToRgba(accentColor, 0.12);
        ctx.strokeStyle = frameColor;
        ctx.lineWidth = strokeW;
        drawRoundedRectPath(ctx, 0, 0, bw, bh, 10);
        ctx.fill();
        ctx.stroke();
      } else if (scanStyle === 'dashed-frame') {
        ctx.strokeStyle = frameColor;
        ctx.lineWidth = strokeW;
        ctx.setLineDash([16, 10]);
        ctx.strokeRect(0, 0, bw, bh);
        ctx.setLineDash([]);
      } else if (scanStyle === 'circle-radar') {
        ctx.fillStyle = hexToRgba(accentColor, 0.08);
        ctx.strokeStyle = frameColor;
        ctx.lineWidth = strokeW;
        ctx.beginPath();
        ctx.ellipse(bw / 2, bh / 2, bw / 2, bh / 2, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.save();
        ctx.globalAlpha *= 0.7;
        ctx.strokeStyle = accentColor;
        ctx.lineWidth = 2.5;
        ctx.setLineDash([10, 8]);
        ctx.beginPath();
        ctx.ellipse(
          bw / 2,
          bh / 2,
          Math.max(8, bw / 2 - 12),
          Math.max(8, bh / 2 - 12),
          0,
          0,
          Math.PI * 2,
        );
        ctx.stroke();
        ctx.restore();
      } else if (scanStyle === 'underline-callout') {
        ctx.strokeStyle = accentColor;
        ctx.lineWidth = strokeW + 1;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(0, bh);
        ctx.lineTo(bw, bh);
        ctx.stroke();

        ctx.save();
        ctx.globalAlpha *= 0.75;
        ctx.strokeStyle = frameColor;
        ctx.lineWidth = Math.max(3, strokeW - 1.5);
        ctx.lineCap = 'square';
        ctx.beginPath();
        ctx.moveTo(arm, 0);
        ctx.lineTo(0, 0);
        ctx.lineTo(0, arm);
        ctx.moveTo(bw - arm, 0);
        ctx.lineTo(bw, 0);
        ctx.lineTo(bw, arm);
        ctx.stroke();
        ctx.restore();
      } else {
        // classic corner brackets
        ctx.strokeStyle = frameColor;
        ctx.lineWidth = strokeW;
        ctx.lineCap = 'square';
        ctx.beginPath();
        ctx.moveTo(arm, 0);
        ctx.lineTo(0, 0);
        ctx.lineTo(0, arm);
        ctx.moveTo(bw - arm, 0);
        ctx.lineTo(bw, 0);
        ctx.lineTo(bw, arm);
        ctx.moveTo(0, bh - arm);
        ctx.lineTo(0, bh);
        ctx.lineTo(arm, bh);
        ctx.moveTo(bw - arm, bh);
        ctx.lineTo(bw, bh);
        ctx.lineTo(bw, bh - arm);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 3. Leader Polyline + Anchor/End Dots
    if (leaderP > 0.002) {
      const seg1 = Math.hypot(mx - ax, my - ay);
      const seg2 = Math.hypot(ex - mx, ey - my);
      const totalLen = Math.max(1, seg1 + seg2);
      const drawDist = totalLen * leaderP;

      ctx.save();
      ctx.globalAlpha *= exitOpacity;
      ctx.strokeStyle = accentColor;
      ctx.lineWidth = 4.5;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      if (drawDist <= seg1) {
        const f1 = seg1 > 0 ? drawDist / seg1 : 1;
        ctx.lineTo(ax + (mx - ax) * f1, ay + (my - ay) * f1);
      } else {
        ctx.lineTo(mx, my);
        const f2 = seg2 > 0 ? clamp01((drawDist - seg1) / seg2) : 1;
        ctx.lineTo(mx + (ex - mx) * f2, my + (ey - my) * f2);
      }
      ctx.stroke();

      // Anchor dot
      ctx.fillStyle = accentColor;
      ctx.strokeStyle = frameColor;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(ax, ay, 6.5 * clamp01(leaderP * 3), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // End dot
      const endDotP = cubicOut((leaderP - 0.65) / 0.35);
      if (endDotP > 0.01) {
        if (!hasLabelCard) {
          ctx.save();
          ctx.globalAlpha *= 0.45 * endDotP;
          ctx.strokeStyle = accentColor;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(ex, ey, 13 * endDotP, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
        ctx.fillStyle = accentColor;
        ctx.strokeStyle = frameColor;
        ctx.lineWidth = hasLabelCard ? 1.5 : 2.2;
        ctx.beginPath();
        ctx.arc(ex, ey, (hasLabelCard ? 4.5 : 7) * endDotP, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    // 4. Callout Label Card
    if (hasLabelCard && labelP > 0.002) {
      ctx.save();
      ctx.globalAlpha *= labelP * exitOpacity;

      const padX = scanStyle === 'circle-radar' ? 28 : scanStyle === 'underline-callout' || bgAlpha <= 0.01 ? 10 : 22;
      const padL = scanStyle === 'full-box' || scanStyle === 'classic' ? 18 : padX;
      const padY = scanStyle === 'underline-callout' || bgAlpha <= 0.01 ? 8 : 14;
      const maxCardW = 580;

      setCanvasFont(ctx, { fontWeight: 700, fontSize: 40, fontFamily: resolvedFont });
      const labelLines = labelText ? wrapLinesByWidth(ctx, labelText, maxCardW - padL - padX) : [];
      const labelMaxW = labelLines.length
        ? Math.max(...labelLines.map((l) => ctx.measureText(l).width))
        : 0;

      setCanvasFont(ctx, { fontWeight: 400, fontSize: 28, fontFamily: resolvedFont });
      const subLines = subText ? wrapLinesByWidth(ctx, subText, maxCardW - padL - padX) : [];
      const subMaxW = subLines.length
        ? Math.max(...subLines.map((l) => ctx.measureText(l).width))
        : 0;

      const cardW = Math.min(maxCardW, Math.max(120, Math.max(labelMaxW, subMaxW) + padL + padX));
      const labelH = labelLines.length * 40 * 1.3;
      const subH = subLines.length * 28 * 1.35;
      const gapH = labelText && subText ? 6 : 0;
      const cardH = padY * 2 + labelH + gapH + subH;

      const cardX = pointsLeft ? ex - 14 - cardW : ex + 14;
      const cardY = ey - 38 + (1 - labelP) * 10;

      if (scanStyle === 'underline-callout' || bgAlpha <= 0.01) {
        ctx.fillStyle = accentColor;
        ctx.fillRect(cardX, cardY + cardH - 4, cardW, 4);
      } else if (scanStyle === 'dashed-frame') {
        ctx.save();
        ctx.shadowColor = accentColor;
        ctx.shadowOffsetX = 6;
        ctx.shadowOffsetY = 6;
        ctx.fillStyle = hexToRgba(labelBgColor, Math.max(bgAlpha, 0.9));
        ctx.fillRect(cardX, cardY, cardW, cardH);
        ctx.restore();
        ctx.strokeStyle = textColor;
        ctx.lineWidth = 2;
        ctx.strokeRect(cardX, cardY, cardW, cardH);
      } else if (scanStyle === 'circle-radar') {
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.3)';
        ctx.shadowBlur = 30;
        ctx.shadowOffsetY = 12;
        ctx.fillStyle = hexToRgba(labelBgColor, bgAlpha);
        drawRoundedRectPath(ctx, cardX, cardY, cardW, cardH, cardH / 2);
        ctx.fill();
        ctx.restore();
        ctx.strokeStyle = accentColor;
        ctx.lineWidth = 2;
        drawRoundedRectPath(ctx, cardX, cardY, cardW, cardH, cardH / 2);
        ctx.stroke();
      } else {
        const radius = scanStyle === 'full-box' ? 10 : 8;
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.34)';
        ctx.shadowBlur = 24;
        ctx.shadowOffsetY = 8;
        ctx.fillStyle = hexToRgba(labelBgColor, bgAlpha);
        drawRoundedRectPath(ctx, cardX, cardY, cardW, cardH, radius);
        ctx.fill();
        ctx.restore();

        if (scanStyle === 'full-box') {
          ctx.strokeStyle = accentColor;
          ctx.lineWidth = 1.5;
          drawRoundedRectPath(ctx, cardX, cardY, cardW, cardH, radius);
          ctx.stroke();
        }
        ctx.save();
        drawRoundedRectPath(ctx, cardX, cardY, cardW, cardH, radius);
        ctx.clip();
        ctx.fillStyle = accentColor;
        ctx.fillRect(cardX, cardY, scanStyle === 'full-box' ? 6 : 5, cardH);
        ctx.restore();
      }

      const textShadow =
        scanStyle === 'underline-callout' || bgAlpha <= 0.01
          ? activePreset.isDark
            ? 'rgba(0,0,0,0.65)'
            : 'rgba(255,255,255,0.6)'
          : undefined;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';

      let cursorY = cardY + padY;
      if (labelLines.length) {
        setCanvasFont(ctx, { fontWeight: 700, fontSize: 40, fontFamily: resolvedFont });
        for (const line of labelLines) {
          drawStyledText(ctx, line, cardX + padL, cursorY + 26, {
            fillColor: textColor,
            shadowColor: textShadow,
            shadowBlur: textShadow ? 10 : 0,
            shadowOffsetY: textShadow ? 2 : 0,
          });
          cursorY += 40 * 1.3;
        }
      }
      if (subLines.length) {
        cursorY += gapH;
        setCanvasFont(ctx, { fontWeight: 400, fontSize: 28, fontFamily: resolvedFont });
        ctx.save();
        ctx.globalAlpha *= 0.78;
        for (const line of subLines) {
          drawStyledText(ctx, line, cardX + padL, cursorY + 19, {
            fillColor: textColor,
            shadowColor: textShadow,
            shadowBlur: textShadow ? 10 : 0,
            shadowOffsetY: textShadow ? 2 : 0,
          });
          cursorY += 28 * 1.35;
        }
        ctx.restore();
      }
      ctx.restore();
    }
  });
}
