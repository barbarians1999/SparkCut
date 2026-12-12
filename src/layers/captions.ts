// Direct Canvas2D / OffscreenCanvas renderer for all 22 CaptionTemplates,
// 5 CaptionMotionPresets, C1 single-line (sizePx), karaoke word highlight,
// multi-lane sourceEntries, bilingual dual-line layout, and clean outer stroke.

import { captionStyleFor } from '../core/catalogs';
import type { PlannedCaptionOverlay } from '../core/contracts';
import type {
  CaptionLayout,
  CaptionMotionPreset,
  CaptionPage,
  CaptionsData,
  CaptionSourceEntry,
  CaptionStyle,
  CaptionStyleOverride,
  CaptionTemplate,
  TranscriptWord,
  TranslatedCue,
} from '../core/types';
import {
  createSurfaceCanvas,
  cssColorWithAlpha,
  drawRoundedRectPath,
  drawStyledText,
  measureTextWithSpacing,
  setCanvasFont,
  type Canvas2DContextLike,
  type SurfaceCanvas,
} from './canvasBackend';
import type { FontRegistry } from './FontRegistry';

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));
const clamp01 = (v: number): number => clamp(v, 0, 1);

const PAGE_ENTER_MS = 180;
const PAGE_EXIT_MS = 120;
const WORD_ENTER_MS = 140;
const LINGER_MS = 1500;
const CJK_RE = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function easeOutCubic(v: number): number {
  const c = clamp01(v);
  return 1 - (1 - c) ** 3;
}

function easeOutBack(v: number): number {
  const c = clamp01(v);
  const s = 1.70158;
  return 1 + (s + 1) * (c - 1) ** 3 + s * (c - 1) ** 2;
}

function normalizeMotionPreset(raw: unknown): CaptionMotionPreset {
  if (raw === 'fade' || raw === 'slide-up') return 'fade-up';
  if (raw === 'karaoke-sweep') return 'karaoke-pulse';
  if (
    raw === 'none' ||
    raw === 'fade-up' ||
    raw === 'pop' ||
    raw === 'word-pop' ||
    raw === 'karaoke-pulse'
  ) {
    return raw;
  }
  return 'none';
}

function joinCaptionWords(ws: readonly { text: string }[]): string {
  let out = '';
  for (const w of ws) {
    if (!w.text) continue;
    if (out && !(CJK_RE.test(out.slice(-1)) && CJK_RE.test(w.text[0] ?? ''))) out += ' ';
    out += w.text;
  }
  return out;
}

function currentWordIndex(page: CaptionPage, ms: number): number {
  let idx = 0;
  for (let i = 0; i < page.words.length; i += 1) {
    if (ms >= page.words[i]!.start) idx = i;
  }
  return idx;
}

function activeTranslation(cues: readonly TranslatedCue[], ms: number): TranslatedCue | null {
  for (let i = cues.length - 1; i >= 0; i -= 1) {
    const cue = cues[i]!;
    if (ms >= cue.start) {
      const until = cues[i + 1]?.start ?? cue.end + LINGER_MS;
      return ms < until ? cue : null;
    }
  }
  return null;
}

function normalizeComparableColor(color: string | undefined): string {
  return (color ?? '').trim().toLowerCase().replace(/\s+/g, '');
}

function captionNeedsWordActiveState(preset: CaptionStyle): boolean {
  if (preset.wholeLine) return false;
  if (
    preset.highlightBackground &&
    (!preset.background ||
      normalizeComparableColor(preset.highlightBackground) !==
        normalizeComparableColor(preset.background))
  ) {
    return true;
  }
  if (!preset.background && (preset.boxBorderWidth ?? 0) > 0) return true;
  if (!preset.background && preset.boxShadow && preset.boxShadow !== 'none') return true;
  return normalizeComparableColor(preset.color) !== normalizeComparableColor(preset.highlightColor);
}

interface ParsedShadow {
  offsetX: number;
  offsetY: number;
  blur: number;
  color: string;
}

function parseFirstCssShadow(raw: string | undefined, explicitSize?: number): ParsedShadow | null {
  const s = (raw ?? '').trim();
  if ((!s || s.toLowerCase() === 'none') && (!explicitSize || explicitSize <= 0)) return null;
  const source = !s || s.toLowerCase() === 'none' ? '0 3px 8px #000000aa' : s;
  const firstLayer = source.split(/,(?![^(]*\))/)[0]?.trim() ?? '';
  if (!firstLayer || firstLayer.toLowerCase() === 'none') return null;

  const numRe = /(-?(?:\d+(?:\.\d+)?|\.\d+))(?:px)?/g;
  const tokens = firstLayer.split(/\s+/);
  const nums: number[] = [];
  const colorParts: string[] = [];
  for (const tok of tokens) {
    if (tok.toLowerCase() === 'inset') continue;
    const m = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(?:px)?$/i.exec(tok);
    if (m && nums.length < 3) {
      nums.push(Number(m[1]));
    } else {
      colorParts.push(tok);
    }
  }
  void numRe;
  const offsetX = nums[0] ?? 0;
  const offsetY = nums[1] ?? 2;
  const blur = explicitSize !== undefined && Number.isFinite(explicitSize)
    ? Math.max(0, explicitSize)
    : Math.max(0, nums[2] ?? 4);
  if (blur === 0 && offsetX === 0 && offsetY === 0) return null;
  return {
    offsetX,
    offsetY,
    blur,
    color: colorParts.join(' ') || 'rgba(0,0,0,0.65)',
  };
}

function resolveFontPx(preset: CaptionStyle & { sizePx?: number }, height: number): number {
  if (typeof preset.sizePx === 'number' && Number.isFinite(preset.sizePx) && preset.sizePx > 0) {
    return preset.sizePx;
  }
  const raw = Number.isFinite(preset.fontSize) && preset.fontSize > 0 ? preset.fontSize : 0.04;
  return raw > 2 ? raw : height * raw;
}

function buildEffectivePreset(
  base: CaptionStyle,
  override?: CaptionStyleOverride & { sizePx?: number },
  cueFont?: Pick<CaptionStyleOverride, 'fontFamily' | 'fontAssetId'>,
): CaptionStyle & { sizePx?: number } {
  return {
    ...base,
    ...(override ?? {}),
    ...(cueFont ?? {}),
  };
}

interface PlacedCaptionBlock {
  page: CaptionPage;
  preset: CaptionStyle & { sizePx?: number };
  layout?: CaptionLayout;
  motionPreset: CaptionMotionPreset;
  bilingualText?: string;
}

function applyWordOverridesSimple(
  words: readonly TranscriptWord[],
  overrides: CaptionsData['wordOverrides'],
): TranscriptWord[] {
  if (!overrides) return [...words];
  const out: TranscriptWord[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const ov = overrides[i];
    if (ov?.hidden) continue;
    const w = words[i]!;
    const shift = ov?.timingOffsetMs ?? 0;
    out.push({
      ...w,
      ...(ov?.text ? { text: ov.text } : {}),
      start: w.start + shift,
      end: w.end + shift,
    });
  }
  return out;
}

function resolveFallbackActivePages(captions: CaptionsData, ms: number): CaptionPage[] {
  const words = applyWordOverridesSimple(captions.words ?? [], captions.wordOverrides);
  if (!words.length) return [];
  const style = captionStyleFor(captions.template);
  const perPage = captions.pacing === 'word' ? 1 : (style.wordsPerPage ?? 6);
  const pages: CaptionPage[] = [];
  for (let i = 0; i < words.length; i += perPage) {
    const slice = words.slice(i, i + perPage);
    if (slice.length) {
      pages.push({ words: slice, start: slice[0]!.start, end: slice[slice.length - 1]!.end });
    }
  }
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    const p = pages[i]!;
    if (ms >= p.start) {
      const until = pages[i + 1]?.start ?? p.end + LINGER_MS;
      return ms < until ? [p] : [];
    }
  }
  return [];
}

function resolveEntryActivePage(entry: CaptionSourceEntry, ms: number): CaptionPage | null {
  const words = entry.words ?? [];
  if (!words.length) return null;
  for (let i = words.length - 1; i >= 0; i -= 1) {
    const w = words[i]!;
    if (ms >= w.start && ms < w.end) {
      return { words: [w], start: w.start, end: w.end };
    }
  }
  return null;
}

function collectPlacement(
  layout: CaptionLayout | undefined,
  template: CaptionTemplate,
  width: number,
  height: number,
): {
  xCenter: number;
  yAnchor: number;
  vertical: 'top' | 'middle' | 'bottom';
  horizontal: 'left' | 'center' | 'right';
  maxWidth: number;
  scale: number;
  rotationDeg: number;
  opacity: number;
} {
  const widthRatio =
    typeof layout?.widthRatio === 'number' && Number.isFinite(layout.widthRatio)
      ? clamp(layout.widthRatio, 0.2, 0.98)
      : 0.8;
  const maxWidth = width * widthRatio;

  if (!layout || (
    layout.anchor === undefined &&
    layout.offsetXRatio === undefined &&
    layout.offsetYRatio === undefined &&
    layout.widthRatio === undefined &&
    layout.scale === undefined &&
    layout.rotation === undefined &&
    layout.opacity === undefined
  )) {
    const bottomRatio = template === 'netflix' ? 0.09 : 0.08;
    return {
      xCenter: width / 2,
      yAnchor: height * (1 - bottomRatio),
      vertical: 'bottom',
      horizontal: 'center',
      maxWidth,
      scale: 1,
      rotationDeg: 0,
      opacity: 1,
    };
  }

  const anchor = layout.anchor ?? 'bottom-center';
  const vertical: 'top' | 'middle' | 'bottom' = anchor.startsWith('top')
    ? 'top'
    : anchor.startsWith('middle') || anchor === 'center'
      ? 'middle'
      : 'bottom';
  const horizontal: 'left' | 'center' | 'right' = anchor.endsWith('left')
    ? 'left'
    : anchor.endsWith('right')
      ? 'right'
      : 'center';
  const offsetX = (layout.offsetXRatio ?? 0) * width;
  const offsetY = (layout.offsetYRatio ?? 0) * height;
  const padX = (width - maxWidth) / 2;

  const xCenter =
    horizontal === 'left'
      ? padX + maxWidth / 2 + offsetX
      : horizontal === 'right'
        ? width - padX - maxWidth / 2 + offsetX
        : width / 2 + offsetX;
  const yAnchor =
    vertical === 'top'
      ? height * 0.08 + offsetY
      : vertical === 'middle'
        ? height * 0.5 + offsetY
        : height * (1 - 0.08) - offsetY;

  return {
    xCenter,
    yAnchor,
    vertical,
    horizontal,
    maxWidth,
    scale: layout.scale && layout.scale > 0 ? layout.scale : 1,
    rotationDeg: layout.rotation ?? 0,
    opacity: layout.opacity !== undefined ? clamp01(layout.opacity) : 1,
  };
}

interface WordTokenRender {
  text: string;
  isActive: boolean;
  word: TranscriptWord;
  width: number;
  boxPadX: number;
  boxPadY: number;
  bgColor?: string;
  borderColor?: string;
  borderWidth: number;
  borderRadius: number;
  boxShadow: ParsedShadow | null;
  textColor: string;
  motionScale: number;
  motionOpacity: number;
}

function buildRenderedLineTokens(
  ctx: Canvas2DContextLike,
  page: CaptionPage,
  preset: CaptionStyle & { sizePx?: number },
  fontPx: number,
  maxWidth: number,
  curIdx: number,
  motionPreset: CaptionMotionPreset,
  ms: number,
): { lines: WordTokenRender[][]; lineHeightPx: number } {
  const letterSpacing = preset.letterSpacing ?? 0;
  const lineHeightPx = fontPx * (preset.lineHeight ?? 1.25);
  const stacked = preset.displayMode === 'stacked';
  const wordGap = fontPx * 0.2;
  const boxPadX = fontPx * 0.14;
  const boxPadY = fontPx * 0.04;
  const borderWidth = Math.max(0, preset.boxBorderWidth ?? 0);
  const boxShadow = parseFirstCssShadow(preset.boxShadow, preset.boxShadowSize);
  const bgAlpha = preset.backgroundOpacity ?? 1;

  const makeWordMotion = (w: TranscriptWord) => {
    if (motionPreset === 'word-pop') {
      const enter = easeOutBack((ms - w.start) / WORD_ENTER_MS);
      const visible = ms >= w.start;
      return {
        scale: 0.72 + enter * 0.28,
        opacity: visible ? 1 : 0,
      };
    }
    if (motionPreset === 'karaoke-pulse' && ms >= w.start && ms <= w.end) {
      const dur = Math.max(1, w.end - w.start);
      const p = clamp01((ms - w.start) / dur);
      return {
        scale: 1 + Math.sin(p * Math.PI) * 0.08,
        opacity: 1,
      };
    }
    return { scale: 1, opacity: 1 };
  };

  if (preset.wholeLine) {
    let rawSentence = joinCaptionWords(page.words);
    if (preset.textTransform === 'uppercase') rawSentence = rawSentence.toUpperCase();
    const bgColor = preset.background
      ? cssColorWithAlpha(preset.background, bgAlpha)
      : undefined;
    const hasBox = Boolean(bgColor || borderWidth > 0 || boxShadow);
    const padX = hasBox ? fontPx * 0.42 : 0;
    const padY = hasBox ? fontPx * 0.1 : 0;

    // Wrap whole sentence into lines fitting maxWidth
    const chars = Array.from(rawSentence);
    const wrappedLines: string[] = [];
    let cur = '';
    for (const ch of chars) {
      if (ch === '\n') {
        wrappedLines.push(cur);
        cur = '';
        continue;
      }
      const next = cur + ch;
      if (cur && measureTextWithSpacing(ctx, next, letterSpacing) + padX * 2 > maxWidth) {
        wrappedLines.push(cur);
        cur = ch === ' ' ? '' : ch;
      } else {
        cur = next;
      }
    }
    if (cur || wrappedLines.length === 0) wrappedLines.push(cur);

    const lines: WordTokenRender[][] = wrappedLines.map((lineText) => {
      const w = measureTextWithSpacing(ctx, lineText, letterSpacing);
      return [
        {
          text: lineText,
          isActive: false,
          word: page.words[0] ?? { text: lineText, start: page.start, end: page.end },
          width: w,
          boxPadX: padX,
          boxPadY: padY,
          bgColor,
          borderColor:
            borderWidth > 0
              ? cssColorWithAlpha(preset.boxBorderColor ?? preset.strokeColor, preset.boxBorderOpacity ?? 1)
              : undefined,
          borderWidth,
          borderRadius: hasBox ? (preset.boxBorderRadius ?? 6) : 0,
          boxShadow,
          textColor: preset.color,
          motionScale: 1,
          motionOpacity: 1,
        },
      ];
    });
    return { lines, lineHeightPx };
  }

  // Word-flow / stacked tokens
  const tokens: WordTokenRender[] = page.words.map((w, idx) => {
    const prev = page.words[idx - 1];
    let display = w.text;
    if (!stacked && prev && joinCaptionWords([prev, w]) !== `${prev.text}${w.text}`) {
      display = w.text;
    }
    if (preset.textTransform === 'uppercase') display = display.toUpperCase();
    const isActive = idx === curIdx;
    const rawBg = isActive ? (preset.highlightBackground ?? preset.background) : preset.background;
    const bgColor = rawBg ? cssColorWithAlpha(rawBg, bgAlpha) : undefined;
    const visibleBox = isActive || Boolean(preset.background);
    const hasBox = Boolean(bgColor || (visibleBox && borderWidth > 0) || (visibleBox && boxShadow));
    const motion = makeWordMotion(w);
    return {
      text: display,
      isActive,
      word: w,
      width: measureTextWithSpacing(ctx, display, letterSpacing),
      boxPadX: hasBox ? boxPadX : 0,
      boxPadY: hasBox ? boxPadY : 0,
      bgColor,
      borderColor:
        visibleBox && borderWidth > 0
          ? cssColorWithAlpha(preset.boxBorderColor ?? preset.strokeColor, preset.boxBorderOpacity ?? 1)
          : undefined,
      borderWidth: visibleBox ? borderWidth : 0,
      borderRadius: hasBox ? (preset.boxBorderRadius ?? 6) : 0,
      boxShadow: visibleBox ? boxShadow : null,
      textColor: isActive ? preset.highlightColor : preset.color,
      motionScale: motion.scale,
      motionOpacity: motion.opacity,
    };
  });

  if (stacked) {
    return { lines: tokens.map((t) => [t]), lineHeightPx: lineHeightPx + wordGap };
  }

  const lines: WordTokenRender[][] = [];
  let currentLine: WordTokenRender[] = [];
  let currentWidth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const prevWord = i > 0 ? tokens[i - 1]!.word : undefined;
    const needsGap =
      currentLine.length > 0 &&
      prevWord !== undefined &&
      joinCaptionWords([prevWord, tok.word]) !== `${prevWord.text}${tok.word.text}`;
    const gap = needsGap ? wordGap : 0;
    const tokTotalW = tok.width + tok.boxPadX * 2;
    if (currentLine.length > 0 && currentWidth + gap + tokTotalW > maxWidth) {
      lines.push(currentLine);
      currentLine = [tok];
      currentWidth = tokTotalW;
    } else {
      currentLine.push(tok);
      currentWidth += gap + tokTotalW;
    }
  }
  if (currentLine.length) lines.push(currentLine);

  return { lines, lineHeightPx };
}

function renderCaptionBlock(
  ctx: Canvas2DContextLike,
  block: PlacedCaptionBlock,
  template: CaptionTemplate,
  width: number,
  height: number,
  ms: number,
  fonts?: FontRegistry,
): void {
  const { page, preset, motionPreset, bilingualText } = block;
  const placement = collectPlacement(block.layout, template, width, height);
  if (placement.opacity <= 0.002) return;

  let pageOpacity = 1;
  let pageTranslateY = 0;
  let pageScale = 1;
  if (motionPreset === 'fade-up' || motionPreset === 'pop') {
    const enter = easeOutCubic((ms - page.start) / PAGE_ENTER_MS);
    const exit = clamp01((page.end - ms) / PAGE_EXIT_MS);
    pageOpacity = Math.min(enter, exit);
    if (motionPreset === 'fade-up') {
      pageTranslateY = (1 - enter) * 18 * (height / 1080);
    } else {
      const back = easeOutBack((ms - page.start) / PAGE_ENTER_MS);
      pageScale = 0.78 + back * 0.22;
    }
  }
  if (pageOpacity <= 0.002) return;

  const fontPx = resolveFontPx(preset, height);
  const resolvedFont = fonts
    ? fonts.resolveCanvasFontFamily(preset.fontFamily, preset.fontAssetId)
    : preset.fontFamily;
  const fontStyle =
    preset.fontStyle === 'italic' || preset.fontStyle === 'oblique' ? preset.fontStyle : 'normal';
  const letterSpacing = preset.letterSpacing ?? 0;

  setCanvasFont(ctx, {
    fontStyle,
    fontWeight: clamp(preset.fontWeight || 400, 100, 1000),
    fontSize: fontPx,
    fontFamily: resolvedFont,
    letterSpacing,
  });

  const curIdx = captionNeedsWordActiveState(preset) ? currentWordIndex(page, ms) : -1;
  const { lines, lineHeightPx } = buildRenderedLineTokens(
    ctx,
    page,
    preset,
    fontPx,
    placement.maxWidth,
    curIdx,
    motionPreset,
    ms,
  );

  let bilingualH = 0;
  let bilingualFontPx = 0;
  if (bilingualText) {
    bilingualFontPx =
      template === 'tiktok'
        ? 54 * (height / 1080)
        : template === 'netflix'
          ? 42 * (height / 1080)
          : 40 * (height / 1080);
    bilingualH = bilingualFontPx * 1.25 + fontPx * 0.35;
  }

  const totalBlockH = lines.length * lineHeightPx + bilingualH;
  const blockTopY =
    placement.vertical === 'top'
      ? placement.yAnchor
      : placement.vertical === 'middle'
        ? placement.yAnchor - totalBlockH / 2
        : placement.yAnchor - totalBlockH;

  const align = preset.textAlign ?? placement.horizontal;
  const textShadow = parseFirstCssShadow(preset.textShadow, preset.textShadowSize);
  const wordGap = fontPx * 0.2;

  ctx.save();
  ctx.globalAlpha *= placement.opacity * pageOpacity;

  const pivotX = placement.xCenter;
  const pivotY = blockTopY + totalBlockH / 2;
  ctx.translate(pivotX, pivotY + pageTranslateY);
  if (placement.rotationDeg !== 0) {
    ctx.rotate((placement.rotationDeg * Math.PI) / 180);
  }
  ctx.scale(placement.scale * pageScale, placement.scale * pageScale);
  ctx.translate(-pivotX, -pivotY);

  // Render caption lines
  for (let li = 0; li < lines.length; li += 1) {
    const lineTokens = lines[li]!;
    let lineW = 0;
    for (let ti = 0; ti < lineTokens.length; ti += 1) {
      const tok = lineTokens[ti]!;
      const prev = ti > 0 ? lineTokens[ti - 1]!.word : undefined;
      const needsGap =
        ti > 0 &&
        !preset.wholeLine &&
        prev !== undefined &&
        joinCaptionWords([prev, tok.word]) !== `${prev.text}${tok.word.text}`;
      if (needsGap) lineW += wordGap;
      lineW += tok.width + tok.boxPadX * 2;
    }

    let cursorX =
      align === 'left'
        ? placement.xCenter - placement.maxWidth / 2
        : align === 'right'
          ? placement.xCenter + placement.maxWidth / 2 - lineW
          : placement.xCenter - lineW / 2;
    const lineCenterY = blockTopY + li * lineHeightPx + lineHeightPx / 2;

    for (let ti = 0; ti < lineTokens.length; ti += 1) {
      const tok = lineTokens[ti]!;
      const prev = ti > 0 ? lineTokens[ti - 1]!.word : undefined;
      const needsGap =
        ti > 0 &&
        !preset.wholeLine &&
        prev !== undefined &&
        joinCaptionWords([prev, tok.word]) !== `${prev.text}${tok.word.text}`;
      if (needsGap) cursorX += wordGap;

      const fullW = tok.width + tok.boxPadX * 2;
      const boxH = fontPx * 1.12 + tok.boxPadY * 2;
      const tokCenterX = cursorX + fullW / 2;
      const tokBottomY = lineCenterY + boxH / 2;

      if (tok.motionOpacity > 0.002) {
        ctx.save();
        ctx.globalAlpha *= tok.motionOpacity;
        if (Math.abs(tok.motionScale - 1) > 1e-3) {
          ctx.translate(tokCenterX, tokBottomY);
          ctx.scale(tok.motionScale, tok.motionScale);
          ctx.translate(-tokCenterX, -tokBottomY);
        }

        // Background box + border + box shadow
        if (tok.bgColor || tok.borderWidth > 0) {
          ctx.save();
          if (tok.boxShadow) {
            ctx.shadowColor = tok.boxShadow.color;
            ctx.shadowBlur = tok.boxShadow.blur;
            ctx.shadowOffsetX = tok.boxShadow.offsetX;
            ctx.shadowOffsetY = tok.boxShadow.offsetY;
          }
          drawRoundedRectPath(
            ctx,
            cursorX,
            lineCenterY - boxH / 2,
            fullW,
            boxH,
            tok.borderRadius,
          );
          if (tok.bgColor) {
            ctx.fillStyle = tok.bgColor;
            ctx.fill();
          }
          if (tok.borderWidth > 0 && tok.borderColor) {
            ctx.shadowColor = 'rgba(0,0,0,0)';
            ctx.shadowBlur = 0;
            ctx.strokeStyle = tok.borderColor;
            ctx.lineWidth = tok.borderWidth;
            ctx.stroke();
          }
          ctx.restore();
        }

        // Glyph outer stroke + fill
        setCanvasFont(ctx, {
          fontStyle,
          fontWeight: clamp(preset.fontWeight || 400, 100, 1000),
          fontSize: fontPx,
          fontFamily: resolvedFont,
          letterSpacing,
        });
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        const strokeW = Math.max(0, (preset.strokeWidth ?? 0) * 0.5);
        drawStyledText(ctx, tok.text, cursorX + tok.boxPadX, lineCenterY, {
          fillColor: tok.textColor,
          strokeColor: preset.strokeColor,
          strokeWidth: strokeW,
          strokeOpacity: preset.strokeOpacity ?? 1,
          letterSpacing,
          shadowColor: textShadow?.color,
          shadowBlur: textShadow?.blur,
          shadowOffsetX: textShadow?.offsetX,
          shadowOffsetY: textShadow?.offsetY,
        });

        // Optional underline / strike decorations
        if (preset.underline) {
          ctx.fillStyle = tok.textColor;
          ctx.fillRect(
            cursorX + tok.boxPadX,
            lineCenterY + fontPx * 0.45,
            tok.width,
            Math.max(1.5, fontPx * 0.06),
          );
        }
        if (preset.strike) {
          ctx.fillStyle = tok.textColor;
          ctx.fillRect(
            cursorX + tok.boxPadX,
            lineCenterY,
            tok.width,
            Math.max(1.5, fontPx * 0.06),
          );
        }
        ctx.restore();
      }

      cursorX += fullW;
    }
  }

  // Bilingual translated second line
  if (bilingualText) {
    const trColor = template === 'netflix' ? '#e8e8e8' : '#ffe14d';
    const trY = blockTopY + lines.length * lineHeightPx + fontPx * 0.35 + bilingualFontPx * 0.6;
    setCanvasFont(ctx, {
      fontWeight: 600,
      fontSize: bilingualFontPx,
      fontFamily: resolvedFont,
    });
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    drawStyledText(ctx, bilingualText, placement.xCenter, trY, {
      fillColor: trColor,
      strokeColor: '#000000',
      strokeWidth: Math.max(1.5, bilingualFontPx * 0.06),
      shadowColor: 'rgba(0,0,0,0.8)',
      shadowBlur: 10 * (height / 1080),
      shadowOffsetX: 0,
      shadowOffsetY: 2 * (height / 1080),
    });
  }

  ctx.restore();
}

function findMatchingActivePageForEntry(
  entry: CaptionSourceEntry,
  activePages: readonly CaptionPage[],
  usedIndices: Set<number>,
  timelineMs: number,
  allLanesHavePages: boolean,
  entryIndex: number,
): CaptionPage | null {
  if (entry.words && entry.words.length > 0) {
    const entryWordIds = new Set(
      entry.words.map((w) => w.id).filter((id): id is string => Boolean(id)),
    );
    for (let pi = 0; pi < activePages.length; pi += 1) {
      if (usedIndices.has(pi)) continue;
      const page = activePages[pi]!;
      const matched = page.words.some((pw) => {
        if (pw.id && entryWordIds.has(pw.id)) return true;
        return entry.words!.some(
          (ew) =>
            ew.text === pw.text &&
            Math.abs(ew.start - pw.start) <= 1 &&
            Math.abs(ew.end - pw.end) <= 1,
        );
      });
      if (matched) {
        usedIndices.add(pi);
        return page;
      }
    }
    return resolveEntryActivePage(entry, timelineMs);
  }

  for (let pi = 0; pi < activePages.length; pi += 1) {
    if (usedIndices.has(pi)) continue;
    const page = activePages[pi]!;
    const matched = page.words.some(
      (pw) =>
        Boolean(pw.id) &&
        (pw.id!.startsWith(`${entry.id}:`) || pw.id!.startsWith(`${entry.itemId}:`)),
    );
    if (matched) {
      usedIndices.add(pi);
      return page;
    }
  }

  if (allLanesHavePages && !usedIndices.has(entryIndex)) {
    const page = activePages[entryIndex] ?? null;
    if (page) {
      usedIndices.add(entryIndex);
      return page;
    }
  }

  return null;
}

function computePageMotionCacheKey(
  motionPreset: CaptionMotionPreset,
  page: CaptionPage,
  timelineMs: number,
): string | number {
  if (motionPreset === 'none') return 0;

  const isSteadyMidCue =
    timelineMs - page.start > PAGE_ENTER_MS + 40 &&
    page.end - timelineMs > PAGE_EXIT_MS + 40;

  if (motionPreset === 'fade-up' || motionPreset === 'pop') {
    return isSteadyMidCue
      ? 'steady'
      : `${Math.round(timelineMs - page.start)}:${Math.round(page.end - timelineMs)}`;
  }

  if (motionPreset === 'word-pop') {
    const allWordsSettledOrFuture = page.words.every(
      (w) => timelineMs < w.start || timelineMs - w.start > WORD_ENTER_MS + 40,
    );
    if (isSteadyMidCue && allWordsSettledOrFuture) {
      const visibleMask = page.words.map((w) => (timelineMs >= w.start ? '1' : '0')).join('');
      return `steady:${visibleMask}`;
    }
    return Math.round(timelineMs);
  }

  // karaoke-pulse
  const activePulsing = page.words.some(
    (w) => timelineMs >= w.start && timelineMs <= w.end,
  );
  if (isSteadyMidCue && !activePulsing) {
    return 'steady';
  }
  return activePulsing ? Math.round(timelineMs) : 'idle';
}

function resolveCaptionOverlayBlocks(overlay: PlannedCaptionOverlay): PlacedCaptionBlock[] {
  if (!overlay.enabled || !overlay.captions.enabled) return [];
  const { captions, timelineMs } = overlay;
  const basePreset = buildEffectivePreset(
    captionStyleFor(captions.template),
    captions.styleOverride as CaptionStyleOverride & { sizePx?: number } | undefined,
  );
  const motionPreset = normalizeMotionPreset(captions.motionPreset);

  if (captions.sourceEntries && captions.sourceEntries.length > 0) {
    const visibleEntries = captions.sourceEntries.filter((e) => e.visible !== false);
    const policy = captions.layoutPolicy ?? { mode: 'auto-stack' };
    const cap =
      policy.mode === 'single-lane'
        ? Math.max(1, policy.maxVisibleSources ?? 1)
        : policy.mode === 'auto-stack' && policy.maxVisibleSources
          ? Math.max(1, policy.maxVisibleSources)
          : visibleEntries.length;

    const usedPageIndices = new Set<number>();
    const allLanesHavePages = overlay.activePages.length === visibleEntries.length;
    const activeLanes: Array<{ entry: CaptionSourceEntry; page: CaptionPage }> = [];
    for (let i = 0; i < visibleEntries.length; i += 1) {
      const entry = visibleEntries[i]!;
      const page = findMatchingActivePageForEntry(
        entry,
        overlay.activePages,
        usedPageIndices,
        timelineMs,
        allLanesHavePages,
        i,
      );
      if (page && page.words.length > 0) {
        activeLanes.push({ entry, page });
      }
    }

    const sorted =
      policy.mode === 'single-lane'
        ? [...activeLanes].sort((a, b) => (a.entry.priority ?? 0) - (b.entry.priority ?? 0))
        : activeLanes;

    const picked = sorted.slice(0, cap);
    return picked.map(({ entry, page }, li) => {
      let laneLayout: CaptionLayout | undefined = captions.layout;
      if (policy.mode === 'manual-slots' && entry.slotId) {
        const slot = policy.slots.find((s) => s.id === entry.slotId);
        if (slot) {
          laneLayout = {
            anchor: slot.anchor,
            offsetXRatio: slot.offsetXRatio,
            offsetYRatio: slot.offsetYRatio,
            widthRatio: slot.widthRatio,
          };
        }
      } else if (entry.anchor || entry.widthRatio !== undefined || entry.offsetYRatio !== undefined) {
        laneLayout = {
          anchor: entry.anchor ?? 'bottom-center',
          offsetXRatio: entry.offsetXRatio,
          offsetYRatio: entry.offsetYRatio,
          widthRatio: entry.widthRatio,
          scale: entry.scale,
          rotation: entry.rotation,
          opacity: entry.opacity,
        };
      } else if (picked.length > 1) {
        laneLayout = {
          ...(captions.layout ?? { anchor: 'bottom-center' }),
          offsetYRatio: (captions.layout?.offsetYRatio ?? 0) + (picked.length - 1 - li) * 0.08,
        };
      }

      const lanePreset = buildEffectivePreset(
        basePreset,
        entry.style as CaptionStyleOverride & { sizePx?: number } | undefined,
      );
      return {
        page,
        preset: lanePreset,
        layout: laneLayout,
        motionPreset,
      };
    });
  }

  const pages =
    overlay.activePages.length > 0
      ? overlay.activePages
      : resolveFallbackActivePages(captions, timelineMs);
  const page = pages[0];
  if (!page || page.words.length === 0) return [];

  const firstWordId = page.words[0]?.id;
  const cueFont = firstWordId ? captions.cueFonts?.[firstWordId] : undefined;
  const effectivePreset = buildEffectivePreset(basePreset, undefined, cueFont);
  const translated =
    captions.bilingual && captions.translation
      ? activeTranslation(captions.translation, timelineMs)
      : null;

  return [
    {
      page,
      preset: effectivePreset,
      layout: captions.layout,
      motionPreset,
      bilingualText: translated?.text,
    },
  ];
}

/**
 * Compute a frame-stable cache key payload for PlannedCaptionOverlay so static
 * captions (motionPreset === 'none') and steady-state mid-cue frames reuse
 * cached RGBA surfaces across ticks instead of re-rasterizing every frame.
 */
export function describeCaptionOverlayCacheState(overlay: PlannedCaptionOverlay): unknown {
  if (!overlay.enabled || !overlay.captions.enabled) return 'disabled';
  const blocks = resolveCaptionOverlayBlocks(overlay);
  if (blocks.length === 0) return 'empty';
  const { captions, timelineMs } = overlay;
  return {
    template: captions.template,
    pacing: captions.pacing,
    laneMode: captions.layoutPolicy?.mode ?? (captions.sourceEntries?.length ? 'auto-stack' : 'single'),
    blocks: blocks.map((b) => ({
      page: b.page,
      curIdx: captionNeedsWordActiveState(b.preset)
        ? currentWordIndex(b.page, timelineMs)
        : -1,
      motionKey: computePageMotionCacheKey(b.motionPreset, b.page, timelineMs),
      preset: b.preset,
      layout: b.layout,
      bilingualText: b.bilingualText ?? null,
    })),
  };
}

let captionMeasureCanvas: SurfaceCanvas | null = null;
function getCaptionMeasureCtx(): Canvas2DContextLike {
  if (!captionMeasureCanvas) {
    captionMeasureCanvas = createSurfaceCanvas(1, 1);
  }
  return captionMeasureCanvas.ctx;
}

export function isCaptionOverlayPerFrameAnimated(overlay: PlannedCaptionOverlay): boolean {
  if (!overlay.enabled || !overlay.captions.enabled) return false;
  const blocks = resolveCaptionOverlayBlocks(overlay);
  if (blocks.length === 0) return false;
  const ms = overlay.timelineMs;
  return blocks.some((b) => {
    if (b.motionPreset === 'none') return false;
    const mk = computePageMotionCacheKey(b.motionPreset, b.page, ms);
    return mk !== 0 && mk !== 'idle' && !String(mk).startsWith('steady');
  });
}

export function computeCaptionOverlayBounds(
  overlay: PlannedCaptionOverlay,
  width: number,
  height: number,
  fonts?: FontRegistry,
): { x: number; y: number; width: number; height: number } | null {
  const blocks = resolveCaptionOverlayBlocks(overlay);
  if (blocks.length === 0) return null;

  const { captions, timelineMs: ms } = overlay;
  const ctx = getCaptionMeasureCtx();
  const resScale = height / 1080;

  let globalMinX = Infinity;
  let globalMinY = Infinity;
  let globalMaxX = -Infinity;
  let globalMaxY = -Infinity;

  for (const block of blocks) {
    const { page, preset, motionPreset, bilingualText } = block;
    const placement = collectPlacement(block.layout, captions.template, width, height);
    if (placement.opacity <= 0.002) continue;

    let pageOpacity = 1;
    let pageTranslateY = 0;
    let pageScale = 1;
    if (motionPreset === 'fade-up' || motionPreset === 'pop') {
      const enter = easeOutCubic((ms - page.start) / PAGE_ENTER_MS);
      const exit = clamp01((page.end - ms) / PAGE_EXIT_MS);
      pageOpacity = Math.min(enter, exit);
      if (motionPreset === 'fade-up') {
        pageTranslateY = (1 - enter) * 18 * resScale;
      } else {
        const back = easeOutBack((ms - page.start) / PAGE_ENTER_MS);
        pageScale = 0.78 + back * 0.22;
      }
    }
    if (pageOpacity <= 0.002) continue;

    const fontPx = resolveFontPx(preset, height);
    const resolvedFont = fonts
      ? fonts.resolveCanvasFontFamily(preset.fontFamily, preset.fontAssetId)
      : preset.fontFamily;
    const fontStyle =
      preset.fontStyle === 'italic' || preset.fontStyle === 'oblique' ? preset.fontStyle : 'normal';
    const letterSpacing = preset.letterSpacing ?? 0;

    setCanvasFont(ctx, {
      fontStyle,
      fontWeight: clamp(preset.fontWeight || 400, 100, 1000),
      fontSize: fontPx,
      fontFamily: resolvedFont,
      letterSpacing,
    });

    const curIdx = captionNeedsWordActiveState(preset) ? currentWordIndex(page, ms) : -1;
    const { lines, lineHeightPx } = buildRenderedLineTokens(
      ctx,
      page,
      preset,
      fontPx,
      placement.maxWidth,
      curIdx,
      motionPreset,
      ms,
    );

    let bilingualH = 0;
    let bilingualW = 0;
    if (bilingualText) {
      const bilingualFontPx =
        captions.template === 'netflix'
          ? 42 * resScale
          : captions.template === 'tiktok'
            ? 54 * resScale
            : 40 * resScale;
      bilingualH = bilingualFontPx * 1.25 + fontPx * 0.35;
      setCanvasFont(ctx, {
        fontWeight: 600,
        fontSize: bilingualFontPx,
        fontFamily: resolvedFont,
      });
      bilingualW = ctx.measureText(bilingualText).width + bilingualFontPx * 0.5;
    }

    const totalBlockH = lines.length * lineHeightPx + bilingualH;
    const blockTopY =
      placement.vertical === 'top'
        ? placement.yAnchor
        : placement.vertical === 'middle'
          ? placement.yAnchor - totalBlockH / 2
          : placement.yAnchor - totalBlockH;

    const align = preset.textAlign ?? placement.horizontal;
    const wordGap = fontPx * 0.2;

    let minLeft = Infinity;
    let maxRight = -Infinity;
    for (let li = 0; li < lines.length; li += 1) {
      const lineTokens = lines[li]!;
      let lineW = 0;
      for (let ti = 0; ti < lineTokens.length; ti += 1) {
        const tok = lineTokens[ti]!;
        const prev = ti > 0 ? lineTokens[ti - 1]!.word : undefined;
        const needsGap =
          ti > 0 &&
          !preset.wholeLine &&
          prev !== undefined &&
          joinCaptionWords([prev, tok.word]) !== `${prev.text}${tok.word.text}`;
        if (needsGap) lineW += wordGap;
        lineW += tok.width + tok.boxPadX * 2;
      }
      const lineStart =
        align === 'left'
          ? placement.xCenter - placement.maxWidth / 2
          : align === 'right'
            ? placement.xCenter + placement.maxWidth / 2 - lineW
            : placement.xCenter - lineW / 2;
      if (lineStart < minLeft) minLeft = lineStart;
      if (lineStart + lineW > maxRight) maxRight = lineStart + lineW;
    }

    if (bilingualW > 0) {
      minLeft = Math.min(minLeft, placement.xCenter - bilingualW / 2);
      maxRight = Math.max(maxRight, placement.xCenter + bilingualW / 2);
    }
    if (!Number.isFinite(minLeft) || !Number.isFinite(maxRight)) continue;

    const textShadow = parseFirstCssShadow(preset.textShadow, preset.textShadowSize);
    const boxShadow = parseFirstCssShadow(preset.boxShadow, preset.boxShadowSize);
    const shadowBlur = Math.max(textShadow?.blur ?? 0, boxShadow?.blur ?? 0);
    const shadowOffX = Math.max(Math.abs(textShadow?.offsetX ?? 0), Math.abs(boxShadow?.offsetX ?? 0));
    const shadowOffY = Math.max(Math.abs(textShadow?.offsetY ?? 0), Math.abs(boxShadow?.offsetY ?? 0));
    const strokeW = Math.max(0, (preset.strokeWidth ?? 0) * 0.5);
    const borderW = Math.max(0, preset.boxBorderWidth ?? 0);

    const padX = Math.max(48 * resScale, strokeW + borderW + shadowBlur * 2.5 + shadowOffX + fontPx * 0.45);
    const padY = Math.max(40 * resScale, strokeW + borderW + shadowBlur * 2.5 + shadowOffY + fontPx * 0.45);

    const lx0 = minLeft - padX;
    const ly0 = blockTopY - padY;
    const lx1 = maxRight + padX;
    const ly1 = blockTopY + totalBlockH + padY;

    const pivotX = placement.xCenter;
    const pivotY = blockTopY + totalBlockH / 2;
    const tokExtraScale =
      motionPreset === 'word-pop' || motionPreset === 'karaoke-pulse' ? 1.12 : 1;
    const scaleTotal = placement.scale * Math.max(1, pageScale) * tokExtraScale;
    const rad = (placement.rotationDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);

    const corners: Array<[number, number]> = [
      [lx0, ly0],
      [lx1, ly0],
      [lx0, ly1],
      [lx1, ly1],
    ];
    for (const [cx, cy] of corners) {
      const dx = (cx - pivotX) * scaleTotal;
      const dy = (cy - pivotY) * scaleTotal;
      const rx = pivotX + dx * cos - dy * sin;
      const ry = pivotY + pageTranslateY + dx * sin + dy * cos;
      if (rx < globalMinX) globalMinX = rx;
      if (ry < globalMinY) globalMinY = ry;
      if (rx > globalMaxX) globalMaxX = rx;
      if (ry > globalMaxY) globalMaxY = ry;
    }
  }

  if (!Number.isFinite(globalMinX) || globalMaxX <= 0 || globalMaxY <= 0) {
    return null;
  }
  const x0 = Math.max(0, Math.floor(globalMinX / 32) * 32);
  const y0 = Math.max(0, Math.floor(globalMinY / 32) * 32);
  const x1 = Math.min(width, Math.ceil(globalMaxX / 32) * 32);
  const y1 = Math.min(height, Math.ceil(globalMaxY / 32) * 32);
  const cropW = Math.max(0, x1 - x0);
  const cropH = Math.max(0, y1 - y0);
  if (cropW <= 0 || cropH <= 0) return null;
  if (cropW * cropH >= width * height * 0.78) {
    return { x: 0, y: 0, width, height };
  }
  return { x: x0, y: y0, width: cropW, height: cropH };
}

export function renderCaptionsOverlayToContext(
  ctx: Canvas2DContextLike,
  overlay: PlannedCaptionOverlay,
  width: number,
  height: number,
  fonts?: FontRegistry,
): void {
  const blocks = resolveCaptionOverlayBlocks(overlay);
  if (blocks.length === 0) return;
  const { captions, timelineMs } = overlay;
  for (const block of blocks) {
    renderCaptionBlock(
      ctx,
      block,
      captions.template,
      width,
      height,
      timelineMs,
      fonts,
    );
  }
}
