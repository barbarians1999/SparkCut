// Direct Canvas2D renderers for zuoren-explainer-quote-card and zuoren-explainer-strike-refute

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
  pickThemeColorWithFallback,
  resolveExplainerCardChrome,
  resolveExplainerFont,
  withDesignSpace,
  wrapLinesByWidth,
} from './theme';

export function renderQuoteCardToContext(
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
    const rawLines = String(
      p.quoteLines ||
        '过去常有人孤立地看生产工具，\n*但真正起决定作用的是人的劳动与生产关系，\n这才是历史演进的关键脉络。',
    )
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const lines = rawLines.length ? rawLines : ['请填入需要逐句点亮的引文'];

    const highlightSet = new Set(
      String(p.highlightLines || '')
        .split(/[,，\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1),
    );
    const strikeSet = new Set(
      String(p.strikeLines || '')
        .split(/[,，\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1),
    );

    const parsedLineFrames = String(p.lineFrames || '')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);

    const parsedTimes = String(p.lineTimesSec || '')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);

    const totalSec = Math.max(1, dur / fps);
    const lineStartFrames: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (parsedLineFrames.length > 0) {
        if (i < parsedLineFrames.length) lineStartFrames.push(Math.round(parsedLineFrames[i]!));
        else lineStartFrames.push((lineStartFrames[i - 1] ?? 0) + Math.round(fps));
      } else if (i < parsedTimes.length) {
        lineStartFrames.push(Math.round(parsedTimes[i]! * fps));
      } else if (parsedTimes.length === 0) {
        lineStartFrames.push(
          Math.round((0.2 + (i * (totalSec * 0.68)) / Math.max(1, lines.length)) * fps),
        );
      } else {
        lineStartFrames.push((lineStartFrames[i - 1] ?? 0) + Math.round(fps));
      }
    }

    const dimAlpha = clamp01(Number(p.dimOpacity ?? 28) / 100);
    const fontSize = clamp(Number(p.fontSize ?? 62), 28, 120);
    const themeKey = String(p.themePreset || 'dark-ink');
    const activePreset = getExplainerPreset(themeKey);
    const visualStyle = String(p.visualStyle || 'classic');
    const cardBg = pickThemeColor(themeKey, p.cardBgColor, '#1c1816', activePreset.cardBg);
    const cardAlpha = activePreset.transparent ? 0 : clamp01(Number(p.cardBgOpacity ?? 72) / 100);
    const inkColor = pickThemeColor(themeKey, p.inkColor, '#f4ecda', activePreset.ink);
    const accentColor = pickThemeColor(themeKey, p.accentColor, '#e0b84c', activePreset.accent);
    const sourceText = String(p.sourceText || '');
    const resolvedFont = resolveExplainerFont(p, 'Noto Serif SC', fonts);

    const chrome = resolveExplainerCardChrome(
      visualStyle,
      activePreset,
      cardBg,
      inkColor,
      accentColor,
      cardAlpha,
      {
        radius: 12,
        padX: 68,
        padY: 54,
        padPlainX: 52,
        padPlainY: 24,
        leftBarW: 8,
        classicAccentSide: 'left',
        minimalLeftBar: true,
      },
    );

    const enterP = cubicOut(f / 10);
    const exitP = f > dur - 10 ? clamp01((dur - f) / 10) : 1;
    const alpha = enterP * exitP;
    if (alpha <= 0.002) return;

    const cardW = Math.min(1520, dw * 0.88);
    const contentW = cardW - chrome.padX * 2;
    const lineAdv = fontSize * 1.5;

    const parsedQuotes = lines.map((raw, idx) => {
      const isStrike = raw.startsWith('~') || strikeSet.has(idx + 1);
      const isHighlight = raw.startsWith('*') || highlightSet.has(idx + 1);
      const cleanText = raw.replace(/^[*~]+/, '').trim();
      setCanvasFont(ctx, {
        fontWeight: isHighlight ? 800 : 600,
        fontSize,
        fontFamily: resolvedFont,
      });
      const wrapped = wrapLinesByWidth(ctx, cleanText, contentW);
      const maxW = Math.max(...wrapped.map((w) => ctx.measureText(w).width));
      return {
        idx,
        isStrike,
        isHighlight,
        wrapped,
        maxW,
        startFrame: lineStartFrames[idx] ?? 0,
      };
    });

    const sourceFontSize = Math.max(28, Math.round(fontSize * 0.56));
    const linesTotalH =
      parsedQuotes.reduce((s, q) => s + q.wrapped.length * lineAdv, 0) +
      Math.max(0, parsedQuotes.length - 1) * 24;
    const sourceH = sourceText ? 30 + sourceFontSize * 1.25 : 0;
    const cardH = chrome.padY * 2 + linesTotalH + sourceH;

    const cardX = (dw - cardW) / 2;
    const cardY = (dh - cardH) / 2 + (1 - enterP) * 18;

    ctx.save();
    ctx.globalAlpha *= alpha;
    drawExplainerCardChrome(ctx, cardX, cardY, cardW, cardH, chrome);

    const contentX = cardX + chrome.padX;
    let y = cardY + chrome.padY;

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    for (let i = 0; i < parsedQuotes.length; i += 1) {
      const q = parsedQuotes[i]!;
      const litP = cubicOut((f - q.startFrame) / 8);
      const strikeP = q.isStrike
        ? cubicOut((f - (q.startFrame + Math.round(0.3 * fps))) / 10)
        : 0;
      const lineOpacity = dimAlpha + (1 - dimAlpha) * litP;
      const finalOpacity = q.isStrike && strikeP > 0.5 ? lineOpacity * 0.72 : lineOpacity;
      const color = q.isHighlight && litP > 0.25 ? accentColor : inkColor;

      setCanvasFont(ctx, {
        fontWeight: q.isHighlight ? 800 : 600,
        fontSize,
        fontFamily: resolvedFont,
      });

      ctx.save();
      ctx.globalAlpha *= finalOpacity;
      for (let wi = 0; wi < q.wrapped.length; wi += 1) {
        const sub = q.wrapped[wi]!;
        const subW = ctx.measureText(sub).width;
        const cy = y + lineAdv / 2;
        drawStyledText(ctx, sub, contentX, cy, { fillColor: color });

        if (q.isHighlight && litP > 0.01) {
          ctx.save();
          ctx.globalAlpha *= litP;
          ctx.fillStyle = accentColor;
          drawRoundedRectPath(
            ctx,
            contentX,
            y + lineAdv - 8,
            subW * litP,
            5,
            2,
          );
          ctx.fill();
          ctx.restore();
        }
        if (q.isStrike && strikeP > 0.01) {
          ctx.fillStyle = activePreset.strikeRed;
          drawRoundedRectPath(
            ctx,
            contentX,
            cy - 3.5,
            subW * strikeP,
            7,
            3,
          );
          ctx.fill();
        }
        y += lineAdv;
      }
      ctx.restore();
      if (i < parsedQuotes.length - 1) y += 24;
    }

    if (sourceText) {
      y += 30;
      ctx.save();
      ctx.globalAlpha *= 0.75;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      setCanvasFont(ctx, { fontWeight: 500, fontSize: sourceFontSize, fontFamily: resolvedFont });
      drawStyledText(ctx, sourceText, contentX + contentW, y + (sourceFontSize * 1.25) / 2, {
        fillColor: inkColor,
      });
      ctx.restore();
    }

    ctx.restore();
  });
}

export function renderStrikeRefuteToContext(
  ctx: Canvas2DContextLike,
  layer: PlannedLayer,
  width: number,
  height: number,
  fpsInput: number,
  fonts?: FontRegistry,
): void {
  const p = layer.props ?? {};
  const { f, fps, dur, dw, dh } = explainerTiming(layer, fpsInput, 120);

  withDesignSpace(ctx, width, height, dw, dh, () => {
    const claimText = String(p.claimText || '“重工业起步只能完全依赖外部援助”');
    const correctionText = String(p.correctionText || '实证：自主积累与内生动员才是主力');

    const startFrame =
      p.strikeStartFrame !== undefined &&
      p.strikeStartFrame !== '' &&
      Number.isFinite(Number(p.strikeStartFrame)) &&
      Number(p.strikeStartFrame) >= 0
        ? Math.max(0, Math.round(Number(p.strikeStartFrame)))
        : Math.max(0, Math.round(Number(p.strikeStartSec ?? 0.6) * fps));

    const strikeFrames =
      p.strikeDurationFrames !== undefined &&
      p.strikeDurationFrames !== '' &&
      Number.isFinite(Number(p.strikeDurationFrames)) &&
      Number(p.strikeDurationFrames) > 0
        ? Math.max(1, Math.round(Number(p.strikeDurationFrames)))
        : Math.max(1, Math.round(Math.max(0.05, Number(p.strikeDurationSec ?? 0.35)) * fps));

    const strikeP =
      f <= startFrame
        ? 0
        : f >= startFrame + strikeFrames
          ? 1
          : cubicOut((f - startFrame) / strikeFrames);
    const verdictP =
      f >= startFrame + strikeFrames
        ? 1
        : cubicOut((f - (startFrame + Math.round(strikeFrames * 0.65))) / 8);

    const enterP = cubicOut(f / 9);
    const exitP = f > dur - 10 ? clamp01((dur - f) / 10) : 1;
    const alpha = enterP * exitP;
    if (alpha <= 0.002) return;

    const fontSize = clamp(Number(p.fontSize ?? 74), 28, 140);
    const themeKey = String(p.themePreset || 'warm-paper');
    const activePreset = getExplainerPreset(themeKey);
    const visualStyle = String(p.visualStyle || 'classic');
    const textColor = pickThemeColorWithFallback(
      themeKey,
      p.textColor,
      '#1c1816',
      p.inkColor,
      '#1c1816',
      activePreset.ink,
    );
    const strikeColor = pickThemeColorWithFallback(
      themeKey,
      p.strikeColor,
      '#c83228',
      p.accentColor,
      '#a62121',
      themeKey === 'warm-paper' ? '#c83228' : activePreset.accent,
    );
    const verdictTextColor =
      themeKey === 'warm-paper' ? '#fff8ee' : activePreset.accentText;
    const strikeThickness = clamp(Number(p.strikeThickness ?? 11), 4, 24);
    const cardBg = pickThemeColor(themeKey, p.cardBgColor, '#f4ecda', activePreset.cardBg);
    const cardAlpha = activePreset.transparent ? 0 : clamp01(Number(p.cardBgOpacity ?? 90) / 100);
    const resolvedFont = resolveExplainerFont(p, 'Noto Sans SC', fonts);

    const chrome = resolveExplainerCardChrome(
      visualStyle,
      activePreset,
      cardBg,
      textColor,
      strikeColor,
      cardAlpha,
      {
        radius: 16,
        padX: 72,
        padY: 56,
        padPlainX: 36,
        padPlainY: 22,
        classicAccentSide: 'none',
      },
    );

    const maxCardW = dw * 0.88;
    const maxTextW = maxCardW - chrome.padX * 2;
    setCanvasFont(ctx, { fontWeight: 800, fontSize, fontFamily: resolvedFont });
    const claimLines = wrapLinesByWidth(ctx, claimText, maxTextW);
    const claimMaxW = Math.max(...claimLines.map((l) => ctx.measureText(l).width));
    const claimLineH = fontSize * 1.3;
    const claimH = claimLines.length * claimLineH;

    const verdictFontSize = Math.max(30, Math.round(fontSize * 0.5));
    setCanvasFont(ctx, { fontWeight: 700, fontSize: verdictFontSize, fontFamily: resolvedFont });
    const verdictTextW = correctionText ? ctx.measureText(correctionText).width : 0;
    const verdictPillW = correctionText ? verdictTextW + 60 : 0;
    const verdictPillH = correctionText ? verdictFontSize * 1.25 + 24 : 0;

    const cardW = Math.min(maxCardW, Math.max(claimMaxW, verdictPillW) + chrome.padX * 2);
    const cardH = chrome.padY * 2 + claimH + (correctionText ? 32 + verdictPillH : 0);

    ctx.save();
    ctx.globalAlpha *= alpha;
    const scale = 0.94 + 0.06 * enterP;
    ctx.translate(dw / 2, dh / 2);
    ctx.scale(scale, scale);

    const cardX = -cardW / 2;
    const cardY = -cardH / 2;
    drawExplainerCardChrome(ctx, cardX, cardY, cardW, cardH, chrome);

    let y = cardY + chrome.padY;

    // Claim text + strike bar
    setCanvasFont(ctx, { fontWeight: 800, fontSize, fontFamily: resolvedFont });
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.save();
    ctx.globalAlpha *= 1 - 0.42 * strikeP;
    for (let li = 0; li < claimLines.length; li += 1) {
      drawStyledText(ctx, claimLines[li]!, 0, y + li * claimLineH + claimLineH / 2, {
        fillColor: textColor,
      });
    }
    ctx.restore();

    if (strikeP > 0.002) {
      const strikeSpanW = claimMaxW * 1.04;
      const strikeX = -strikeSpanW / 2;
      const strikeY = y + claimH * 0.52 - strikeThickness / 2;
      ctx.save();
      ctx.shadowColor = hexToRgba(strikeColor, 0.35);
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 2;
      ctx.fillStyle = strikeColor;
      drawRoundedRectPath(
        ctx,
        strikeX,
        strikeY,
        strikeSpanW * strikeP,
        strikeThickness,
        chrome.isEditorial ? 0 : strikeThickness / 2,
      );
      ctx.fill();
      ctx.restore();
    }

    y += claimH;

    // Verdict pill
    if (correctionText && verdictP > 0.002) {
      y += 32 + (1 - verdictP) * 12;
      ctx.save();
      ctx.globalAlpha *= verdictP;
      ctx.fillStyle = strikeColor;
      const rad = chrome.isEditorial ? 0 : chrome.isGlass ? verdictPillH / 2 : 8;
      drawRoundedRectPath(ctx, -verdictPillW / 2, y, verdictPillW, verdictPillH, rad);
      ctx.fill();

      setCanvasFont(ctx, { fontWeight: 700, fontSize: verdictFontSize, fontFamily: resolvedFont });
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      drawStyledText(ctx, correctionText, 0, y + verdictPillH / 2, {
        fillColor: verdictTextColor,
      });
      ctx.restore();
    }

    ctx.restore();
  });
}
