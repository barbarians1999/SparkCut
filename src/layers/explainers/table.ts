// Direct Canvas2D renderer for zuoren-explainer-table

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
  wrapLinesByWidth,
} from './theme';

export function renderTableToContext(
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
    const mutedInk = activePreset.mutedInk;
    const defaultAlphaPct = themeKey === 'dark-charcoal' ? 84 : 94;
    const rawOpacity =
      p.cardBgOpacity !== undefined && p.cardBgOpacity !== ''
        ? Number(p.cardBgOpacity)
        : defaultAlphaPct;
    const bgAlpha = activePreset.transparent
      ? 0
      : clamp01((Number.isFinite(rawOpacity) ? rawOpacity : defaultAlphaPct) / 100);
    const fontScale = clamp(Number(p.fontScale ?? 1) || 1, 0.7, 1.8);
    const fs = (base: number) => Math.round(base * fontScale);
    const padX = Math.round(22 * fontScale);
    const padY = Math.round(14 * fontScale);

    const chrome = resolveExplainerCardChrome(
      visualStyle,
      activePreset,
      cardBg,
      inkColor,
      accentColor,
      bgAlpha,
      {
        radius: 16,
        padX: Math.round(38 * fontScale),
        padY: Math.round(30 * fontScale),
        padPlainX: 24,
        padPlainY: 16,
        topBarW: 6,
        classicAccentSide: 'top',
      },
    );

    const normalizeCellBreaks = (txt: string) =>
      String(txt || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/\\n/g, '\n')
        .trim();

    const rawHeaders = String(
      p.headersText ?? '对照维度 | 印度（私有制） | *新中国（公有制）',
    )
      .split(/[|｜]+/)
      .map((s) => s.trim())
      .filter((s, _idx, arr) => s.length > 0 || arr.length <= 1);

    const parsedHeaders = (
      rawHeaders.length >= 2 ? rawHeaders : ['对照维度', '对比项 A', '*对比项 B']
    ).map((h) => ({
      text: normalizeCellBreaks(h.replace(/^\*+/, '').trim()),
      isAccent: h.startsWith('*'),
    }));

    const rawRows = String(
      p.rowsText ??
        '土地制度 | 保留地主土地私有 | *彻底土改实现耕者有其田\n积累能力 | 资本分散难以集中 | *统筹积累投向核心基建\n工业路径 | 依赖外资轻工业起步 | *独立建成完整工业体系',
    )
      .split(/\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const parsedRows = (rawRows.length ? rawRows : ['示例维度 | 方案 A | *方案 B']).map(
      (line) => {
        const rawCells = line.split(/[|｜]+/).map((s) => s.trim());
        const firstRaw = rawCells[0] || '';
        const rowAccent = firstRaw.startsWith('*');
        const cells = rawCells.map((cell, ci) => ({
          text: normalizeCellBreaks(cell.replace(/^\*+/, '').trim()),
          isAccent: ci === 0 ? rowAccent : cell.startsWith('*'),
        }));
        return { rowAccent, cells };
      },
    );

    const colCount = Math.max(
      parsedHeaders.length,
      ...parsedRows.map((r) => r.cells.length),
      2,
    );
    const headers = Array.from(
      { length: colCount },
      (_, ci) => parsedHeaders[ci] ?? { text: `列 ${ci + 1}`, isAccent: false },
    );
    const rows = parsedRows.map((r) => ({
      rowAccent: r.rowAccent,
      cells: Array.from(
        { length: colCount },
        (_, ci) => r.cells[ci] ?? { text: '', isAccent: false },
      ),
    }));

    const rawWeights = String(p.colWeights || '')
      .split(/[,，:：|\s]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    const weights = Array.from({ length: colCount }, (_, ci) => {
      if (ci < rawWeights.length) return rawWeights[ci]!;
      if (colCount >= 3) return ci === 0 ? 0.82 : 1.25;
      return ci === 0 ? 0.9 : 1.3;
    });
    const weightSum = weights.reduce((s, w) => s + w, 0);

    const parsedRowFrames = String(p.rowFrames || '')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);

    const parsedRowTimesSec = String(p.rowTimesSec ?? '0.3, 0.9, 1.5, 2.1')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n >= 0);

    const hasTiming = parsedRowFrames.length > 0 || parsedRowTimesSec.length > 0;
    const rowAnimFrames = Math.max(
      3,
      Math.round(Math.max(0.08, Number(p.rowAnimDurationSec ?? 0.35)) * fps),
    );
    const rowStarts = rows.map((_, rIdx) => {
      if (!hasTiming) return 0;
      if (parsedRowFrames.length > 0) {
        if (rIdx < parsedRowFrames.length) return Math.round(parsedRowFrames[rIdx]!);
        const last = Math.round(parsedRowFrames[parsedRowFrames.length - 1]!);
        return last + Math.round(0.5 * fps) * (rIdx - parsedRowFrames.length + 1);
      }
      if (rIdx < parsedRowTimesSec.length) return Math.round(parsedRowTimesSec[rIdx]! * fps);
      const lastSec = parsedRowTimesSec[parsedRowTimesSec.length - 1]!;
      return Math.round((lastSec + 0.55 * (rIdx - parsedRowTimesSec.length + 1)) * fps);
    });

    const enterP = cubicOut(f / 10);
    const exitP = f > dur - 10 ? clamp01((dur - f) / 10) : 1;
    const alpha = enterP * exitP;
    if (alpha <= 0.002) return;

    const tableTitle = String(p.tableTitle ?? '两种制度核心对照').trim();
    const titleFontSize =
      Number(p.titleFontSize) > 0 ? Math.round(Number(p.titleFontSize)) : fs(34);
    const footnote = String(p.footnote || '').trim();
    const posY = Number(p.posY ?? 45);
    const cardScale = clamp(Number(p.cardScale ?? 100) / 100, 0.5, 1.5);

    const cellBorderColor = activePreset.isDark
      ? hexToRgba(inkColor, 0.2)
      : hexToRgba(mutedInk, 0.28);
    const outerBorderColor = activePreset.isDark
      ? hexToRgba(accentColor, 0.45)
      : hexToRgba(inkColor, 0.28);
    const headerBg = hexToRgba(accentColor, activePreset.isDark ? 0.22 : 0.12);
    const accentHeaderBg = accentColor;
    const zebraBg = activePreset.isDark
      ? 'rgba(255,255,255,0.035)'
      : hexToRgba(mutedInk, 0.06);
    const rowHighlightBg = hexToRgba(accentColor, activePreset.isDark ? 0.2 : 0.12);
    const cellHighlightBg = hexToRgba(accentColor, activePreset.isDark ? 0.16 : 0.09);

    const lastRowEnd = rowStarts.length ? rowStarts[rowStarts.length - 1]! + rowAnimFrames : 10;
    const footnoteP =
      f >= lastRowEnd ? 1 : cubicOut((f - Math.max(0, lastRowEnd - 12)) / 10);

    const cardW = Math.min(1440, dw * 0.91);
    const contentW = cardW - chrome.padX * 2;
    const colWidths = weights.map((w) => (w / weightSum) * contentW);
    const colOffsets: number[] = [];
    let accX = 0;
    for (const cw of colWidths) {
      colOffsets.push(accX);
      accX += cw;
    }

    // Measure header and rows
    const headerFontPx = fs(25);
    const headerLineH = headerFontPx * 1.35;
    setCanvasFont(ctx, { fontWeight: 800, fontSize: headerFontPx, fontFamily: resolvedFont });
    const headerWrapped = headers.map((h, ci) =>
      wrapLinesByWidth(ctx, h.text, Math.max(40, colWidths[ci]! - padX * 2)),
    );
    const headerH =
      Math.max(1, ...headerWrapped.map((l) => l.length)) * headerLineH + padY * 2;

    const cellFontPx = fs(23);
    const cellLineH = cellFontPx * 1.44;
    const rowMetrics = rows.map((row) => {
      const cellWrapped = row.cells.map((cell, ci) => {
        const colAccent = headers[ci]?.isAccent ?? false;
        const bold = row.rowAccent || cell.isAccent || colAccent || ci === 0;
        setCanvasFont(ctx, {
          fontWeight: bold ? 700 : 500,
          fontSize: cellFontPx,
          fontFamily: resolvedFont,
        });
        return wrapLinesByWidth(ctx, cell.text, Math.max(40, colWidths[ci]! - padX * 2));
      });
      const rowH = Math.max(1, ...cellWrapped.map((l) => l.length)) * cellLineH + padY * 2;
      return { cellWrapped, rowH };
    });

    const tableH = headerH + rowMetrics.reduce((s, r) => s + r.rowH, 0);
    const titleH = tableTitle
      ? titleFontSize * 1.25 +
        Math.round(18 * fontScale) +
        (chrome.isEditorial ? Math.round(10 * fontScale) : 0)
      : 0;
    const footH = footnote
      ? Math.round(14 * fontScale) + Math.round(10 * fontScale) + fs(20) * 1.25
      : 0;
    const cardH = chrome.padY * 2 + titleH + tableH + footH;

    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.translate(dw / 2, (posY / 100) * dh + (1 - enterP) * 18);
    ctx.scale(cardScale, cardScale);

    const cardX = -cardW / 2;
    const cardY = -cardH / 2;
    drawExplainerCardChrome(ctx, cardX, cardY, cardW, cardH, chrome);

    const contentX = cardX + chrome.padX;
    let y = cardY + chrome.padY;

    // Title
    if (tableTitle) {
      if (!chrome.isEditorial) {
        ctx.fillStyle = accentColor;
        drawRoundedRectPath(
          ctx,
          contentX,
          y + titleFontSize * 0.08,
          Math.max(5, Math.round(6 * fontScale)),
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
        tableTitle,
        contentX + (chrome.isEditorial ? 0 : Math.max(5, Math.round(6 * fontScale)) + Math.round(12 * fontScale)),
        y + (titleFontSize * 1.25) / 2,
        { fillColor: inkColor },
      );
      if (chrome.isEditorial) {
        ctx.fillStyle = inkColor;
        ctx.fillRect(contentX, y + titleFontSize * 1.25 + Math.round(6 * fontScale), contentW, 2);
      }
      y += titleH;
    }

    // Table container clip
    const tableTopY = y;
    const tableRadius = chrome.isEditorial ? 0 : 10;
    ctx.save();
    drawRoundedRectPath(ctx, contentX, tableTopY, contentW, tableH, tableRadius);
    ctx.clip();

    // Header row
    for (let ci = 0; ci < colCount; ci += 1) {
      const h = headers[ci]!;
      const cx = contentX + colOffsets[ci]!;
      const cw = colWidths[ci]!;
      ctx.fillStyle = h.isAccent ? accentHeaderBg : headerBg;
      ctx.fillRect(cx, y, cw, headerH);
      if (ci > 0) {
        ctx.fillStyle = cellBorderColor;
        ctx.fillRect(cx, y, 1, headerH);
      }

      const lines = headerWrapped[ci]!;
      const textBlockH = lines.length * headerLineH;
      const textTopY = y + (headerH - textBlockH) / 2;
      setCanvasFont(ctx, { fontWeight: 800, fontSize: headerFontPx, fontFamily: resolvedFont });
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (let li = 0; li < lines.length; li += 1) {
        drawStyledText(ctx, lines[li]!, cx + padX, textTopY + li * headerLineH + headerLineH / 2, {
          fillColor: h.isAccent ? activePreset.accentText : inkColor,
        });
      }
    }
    ctx.fillStyle = outerBorderColor;
    ctx.fillRect(contentX, y + headerH - 2, contentW, 2);
    y += headerH;

    // Data rows
    for (let ri = 0; ri < rows.length; ri += 1) {
      const row = rows[ri]!;
      const metrics = rowMetrics[ri]!;
      const startF = rowStarts[ri] ?? 0;
      const rowP = !hasTiming
        ? 1
        : f <= startF
          ? 0
          : f >= startF + rowAnimFrames
            ? 1
            : cubicOut((f - startF) / rowAnimFrames);

      if (rowP > 0.002) {
        const ty = (1 - rowP) * 14;
        ctx.save();
        ctx.globalAlpha *= rowP;
        ctx.translate(0, ty);

        if (row.rowAccent) {
          ctx.fillStyle = rowHighlightBg;
          ctx.fillRect(contentX, y, contentW, metrics.rowH);
          ctx.fillStyle = accentColor;
          ctx.fillRect(contentX, y, 5, metrics.rowH);
        } else if (ri % 2 === 1) {
          ctx.fillStyle = zebraBg;
          ctx.fillRect(contentX, y, contentW, metrics.rowH);
        }

        if (ri > 0) {
          ctx.fillStyle = cellBorderColor;
          ctx.fillRect(contentX, y, contentW, 1);
        }

        for (let ci = 0; ci < colCount; ci += 1) {
          const cell = row.cells[ci]!;
          const cx = contentX + colOffsets[ci]!;
          const cw = colWidths[ci]!;
          const colAccent = headers[ci]?.isAccent ?? false;
          const cellHighlighted = row.rowAccent || cell.isAccent || colAccent;

          if (!row.rowAccent && (cell.isAccent || colAccent)) {
            ctx.fillStyle = cellHighlightBg;
            ctx.fillRect(cx, y, cw, metrics.rowH);
          }
          if (ci > 0) {
            ctx.fillStyle = cellBorderColor;
            ctx.fillRect(cx, y, 1, metrics.rowH);
          }

          const lines = metrics.cellWrapped[ci]!;
          const textBlockH = lines.length * cellLineH;
          const textTopY = y + (metrics.rowH - textBlockH) / 2;
          const fg =
            row.rowAccent || cell.isAccent
              ? activePreset.isDark
                ? '#ffffff'
                : accentColor
              : inkColor;
          setCanvasFont(ctx, {
            fontWeight: cellHighlighted || ci === 0 ? 700 : 500,
            fontSize: cellFontPx,
            fontFamily: resolvedFont,
          });
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          for (let li = 0; li < lines.length; li += 1) {
            drawStyledText(
              ctx,
              lines[li]!,
              cx + padX + (ci === 0 ? 5 : 0),
              textTopY + li * cellLineH + cellLineH / 2,
              { fillColor: fg },
            );
          }
        }
        ctx.restore();
      }
      y += metrics.rowH;
    }

    ctx.restore(); // end table clip

    // Outer table border
    ctx.strokeStyle = outerBorderColor;
    ctx.lineWidth = 1.5;
    drawRoundedRectPath(ctx, contentX, tableTopY, contentW, tableH, tableRadius);
    ctx.stroke();

    // Footnote
    if (footnote && footnoteP > 0.002) {
      y += Math.round(14 * fontScale);
      ctx.save();
      ctx.globalAlpha *= footnoteP;
      ctx.fillStyle = cellBorderColor;
      ctx.fillRect(contentX, y, contentW, 1);
      y += Math.round(10 * fontScale) + (1 - footnoteP) * 6;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(20), fontFamily: resolvedFont });
      drawStyledText(ctx, footnote, contentX, y + (fs(20) * 1.25) / 2, { fillColor: mutedInk });
      ctx.restore();
    }

    ctx.restore();
  });
}
