// Whole-manuscript forced alignment & pixel-accurate Chinese caption segmentation.
// Strictly implements the user-confirmed formatting rules:
// 1. Strip leading/trailing exclamation marks (`！` / `!`, and `！”` -> `”`).
// 2. Split on `——` and strip dangling `——`; protect single proper-noun dash `—`.
// 3. Preserve paired parentheses including trailing `）`; treat A/B/C-class
//    non-spoken parentheticals (years, Latin acronyms, stats) as optional in speech.
// 4. Keep syntax-forbidden split blacklists, EXCEPT allow `的`/`在` at line end
//    when left side is >= 6 effective chars and right side opens cleanly.
// 5. Merge clauses with <= 5 effective chars into next (or prev at sentence end)
//    using a single space `' '`; do NOT space-merge clauses > 5 effective chars.
// 6. Preserve inner commas (`，` / `、`) inside single lines.
// 7. Enforce single-line limit in pixels derived from the active caption track.

import { captionStyleFor } from '../../core/catalogs';
import { clamp } from '../../core/math';
import type {
  CaptionStyle,
  CaptionStyleOverride,
  TimelineDoc,
  TimelineItem,
  TrackId,
  TranscriptWord,
} from '../../core/types';
import { sourceMsToTimelineFrame } from './timelineMath';

export interface TimedChar {
  ch: string;
  norm: string;
  startMs: number;
  endMs: number;
  clipId?: string;
}

export interface CaptionPixelMetrics {
  fontPx: number;
  fontFamily: string;
  fontWeight: number;
  fontStyle: 'normal' | 'italic' | 'oblique';
  letterSpacing: number;
  strokeWidth: number;
  widthRatio: number;
  canvasWidth: number;
  maxLineWidthPx: number;
}

export interface ScriptMatchOptions {
  mode?: 'smart' | 'preserve-lines';
  maxLineWidthPx: number;
  measureLineWidthPx: (text: string) => number;
  fps: number;
  shortGapStitchMs?: number;
  longPauseSplitMs?: number;
  minCueMs?: number;
}

export interface MatchedCaptionCue {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  widthPx: number;
  overWidth: boolean;
  matchRatio: number;
  confidence: 'high' | 'medium' | 'low';
  paragraphIndex: number;
}

export interface ScriptMatchResult {
  cues: MatchedCaptionCue[];
  overallMatchRatio: number;
  lowConfidenceCount: number;
  overWidthCount: number;
}

interface CharAlignInfo {
  ch: string;
  origIndex: number;
  paragraphIndex: number;
  isSpoken: boolean;
  optionalSilent: boolean;
  isProtected: boolean;
  startMs: number;
  endMs: number;
  aligned: boolean;
  exactMatch: boolean;
}

interface SpokenToken {
  norm: string;
  origIdx: number;
  optional: boolean;
}

interface AsrAlignedToken {
  norm: string;
  startMs: number;
  endMs: number;
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/;
const FULLWIDTH_ALNUM_RE = /[\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/;
const OPTIONAL_PAREN_CONTENT_RE = /^[\d\s.,%—\-–~年月日A-Za-z·/+:]+$/;

const SINGLE_DIRECTIONAL_RE = /^[上下中里内外前后间旁底端]/;
const SAFE_DIRECTIONAL_OPENERS = [
  '中国',
  '国内',
  '工人',
  '上涨',
  '国际',
  '中心',
  '中外',
  '内外',
  '前后',
  '上下',
  '上下游',
  '上世纪',
  '下半',
  '上半',
  '中期',
  '中产',
  '中东',
  '中央',
  '外部',
  '内部',
  '外汇',
  '外贸',
  '前景',
  '后者',
  '前者',
  '基层',
  '底层',
  '极端',
  '终端',
  '后台',
  '间歇',
  '期间',
  '里面',
  '旁边',
  '下面',
  '上面',
  '下来',
  '上去',
  '起来',
];

const BOUND_SUFFIX_START_RE = /^[人者家员工们性化率权制度额量值费税款法论派系]/;
const PROPER_SUFFIXES = [
  '家族',
  '集团',
  '公司',
  '银行',
  '保险',
  '政权',
  '政府',
  '制度',
  '法案',
  '运动',
  '阶级',
  '主义',
  '认同',
  '委员会',
  '政党',
];
const MODAL_OR_PARTICLE_START_RE = /^[的地得了解着过吗呢吧啊等]/;
const MODAL_START_ALLOW = ['了解', '的话', '确实', '的确', '得到', '得以', '等着', '等待', '等级', '等等'];

const APPROX_END_RE =
  /(?:高达|超过|不足|将近|不到|至少|多达|低至|跌至|升至|涨至|约|达|近|逾)$/;
const NUM_CLASSIFIER_END_RE =
  /(?:\d+|[零一二两三四五六七八九十百千万亿几数]+)(?:个|家|名|位|种|类|次|项|条|件|批|年|月|天|日|周|岁|倍|亿|万|千|百|米|公里|元|美元|欧元|镑|人|座|套|台|辆|只|张|页|字|句|段|篇|部|期|章|节|户|所|处|倍|成|点)$/;
const DEMONSTRATIVE_END_RE = /(?:给哪|这|那|该|每|各|某|哪)$/;
const FORBIDDEN_TAIL_WORDS = [
  '之所以',
  '围绕',
  '关于',
  '除了',
  '随着',
  '因为',
  '由于',
  '不仅',
  '已经',
  '正在',
  '成为',
  '作为',
  '通过',
  '变成',
  '相当于',
  '依靠',
  '针对',
  '直到',
  '甚至',
  '对于',
  '为了',
  '以及',
  '地',
  '得',
  '和',
  '与',
  '及',
  '或',
  '并',
  '而',
  '但',
  '却',
  '则',
  '且',
  '把',
  '将',
  '被',
  '对',
  '向',
  '从',
  '自',
  '由',
  '当',
  '同',
  '跟',
  '比',
  '给',
  '为',
  '靠',
  '凭',
  '按',
  '因',
  '既',
  '更',
  '最',
  '已',
  '正',
  '曾',
  '刚',
  '就',
  '才',
  '都',
  '也',
  '还',
  '又',
  '再',
  '只',
  '仅',
  '仍',
  '是',
  '第',
];

const GOOD_LEFT_END_RE = /(?:以来|之前|之后|期间|时候|以后|以前|之下|之中|之上|之后|后|中|下|时)$/;
const GOOD_RIGHT_START_RE =
  /^(?:标志着|意味着|反映了|相当于|尤其是|就是|成为|通过|依托|凭借|以及|同时|是|把|将|被|对|从|在|用)/;
const CLEAN_DE_ZAI_OPENER_RE =
  /^(?:\d|[一两二三四五六七八九十几每这那同全整个所有那个这个一个一种])/;
const STRONG_ADVERSATIVE_START_RE = /^(?:但是|然而|可是|另一方面)/;

const ZH_DIGIT_MAP: Record<string, number> = {
  〇: 0,
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function toHalfwidthLower(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCharCode(code - 0xfee0).toLowerCase();
  }
  return ch.toLowerCase();
}

function isSpokenChar(ch: string): boolean {
  return CJK_RE.test(ch) || ASCII_ALNUM_RE.test(ch) || FULLWIDTH_ALNUM_RE.test(ch) || ch === '%' || ch === '％';
}

export function countEffectiveChars(text: string): number {
  let n = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch) || ASCII_ALNUM_RE.test(ch) || FULLWIDTH_ALNUM_RE.test(ch)) {
      n += 1;
    }
  }
  return n;
}

function resolveFontPxForMetrics(
  preset: CaptionStyle & { sizePx?: number },
  height: number,
): number {
  if (typeof preset.sizePx === 'number' && Number.isFinite(preset.sizePx) && preset.sizePx > 0) {
    return preset.sizePx;
  }
  const raw = Number.isFinite(preset.fontSize) && preset.fontSize > 0 ? preset.fontSize : 0.059259;
  return raw > 2 ? raw : height * raw;
}

export function resolveCaptionPixelMetrics(
  timeline: Pick<TimelineDoc, 'width' | 'height' | 'trackOrder' | 'tracks' | 'captions'>,
  trackId: TrackId,
  resolveFontFamily?: (family: string, fontAssetId?: string) => string,
): CaptionPixelMetrics {
  const firstCapTrack = timeline.trackOrder.find((id) => {
    const k = timeline.tracks[id]?.kind;
    if (k) return k === 'caption';
    return id.trim().toUpperCase()[0] === 'C';
  });
  const caps =
    timeline.tracks[trackId]?.captions ?? (trackId === firstCapTrack ? timeline.captions : null);
  const base = captionStyleFor(caps?.template);
  const override = (caps?.styleOverride ?? {}) as CaptionStyleOverride & { sizePx?: number };
  const merged: CaptionStyle & { sizePx?: number } = { ...base, ...override };

  const canvasWidth = Math.max(320, Number.isFinite(timeline.width) ? timeline.width : 1920);
  const canvasHeight = Math.max(240, Number.isFinite(timeline.height) ? timeline.height : 1080);
  const fontPx = resolveFontPxForMetrics(merged, canvasHeight);
  const widthRatio =
    typeof caps?.layout?.widthRatio === 'number' && Number.isFinite(caps.layout.widthRatio)
      ? clamp(caps.layout.widthRatio, 0.2, 0.98)
      : 0.8;
  const fontFamily = resolveFontFamily
    ? resolveFontFamily(merged.fontFamily, merged.fontAssetId ?? undefined)
    : merged.fontFamily || 'sans-serif';
  const fontWeight = clamp(merged.fontWeight || 400, 100, 1000);
  const fontStyle =
    merged.fontStyle === 'italic' || merged.fontStyle === 'oblique' ? merged.fontStyle : 'normal';
  const letterSpacing = Number.isFinite(merged.letterSpacing) ? (merged.letterSpacing ?? 0) : 0;
  const strokeWidth = Number.isFinite(merged.strokeWidth) ? Math.max(0, merged.strokeWidth ?? 0) : 0;

  const rawBoxWidth = canvasWidth * widthRatio;
  const safeMargin =
    widthRatio >= 0.92
      ? Math.max(120, Math.round(canvasWidth * 0.08))
      : Math.max(16, Math.round(fontPx * 0.35));
  const maxLineWidthPx = Math.max(240, Math.round(rawBoxWidth - safeMargin));

  return {
    fontPx,
    fontFamily,
    fontWeight,
    fontStyle,
    letterSpacing,
    strokeWidth,
    widthRatio,
    canvasWidth,
    maxLineWidthPx,
  };
}

let cachedMeasureCanvas: HTMLCanvasElement | null = null;
let cachedMeasureCtx: CanvasRenderingContext2D | null = null;

function getBrowserMeasureCtx(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (!cachedMeasureCanvas) {
    cachedMeasureCanvas = document.createElement('canvas');
    cachedMeasureCtx = cachedMeasureCanvas.getContext('2d');
  }
  return cachedMeasureCtx;
}

export function estimateCaptionTextWidthPx(text: string, metrics: CaptionPixelMetrics): number {
  if (!text) return 0;
  const chars = [...text];
  let total = 0;
  for (const ch of chars) {
    if (/\s/.test(ch)) {
      total += metrics.fontPx * 0.32;
    } else if (CJK_RE.test(ch) || /[\u3000-\u303f\uff00-\uffef—]/.test(ch)) {
      total += metrics.fontPx * 1.0;
    } else if (/[A-Za-z0-9]/.test(ch)) {
      total += metrics.fontPx * 0.56;
    } else {
      total += metrics.fontPx * 0.45;
    }
  }
  if (metrics.letterSpacing !== 0 && chars.length > 1) {
    total += metrics.letterSpacing * (chars.length - 1);
  }
  return Math.max(0, total + metrics.strokeWidth * 2);
}

export function createCaptionLineMeasurer(metrics: CaptionPixelMetrics): (text: string) => number {
  const ctx = getBrowserMeasureCtx();
  if (!ctx) {
    return (text: string) => estimateCaptionTextWidthPx(text, metrics);
  }
  const fontDecl = `${metrics.fontStyle} ${metrics.fontWeight} ${metrics.fontPx}px ${metrics.fontFamily}`;
  const widthCache = new Map<string, number>();
  return (text: string) => {
    if (!text) return 0;
    const hit = widthCache.get(text);
    if (hit !== undefined) return hit;
    ctx.font = fontDecl;
    let w: number;
    if (metrics.letterSpacing === 0) {
      w = ctx.measureText(text).width;
    } else {
      const chars = [...text];
      w = 0;
      for (const ch of chars) {
        w += ctx.measureText(ch).width;
      }
      if (chars.length > 1) w += metrics.letterSpacing * (chars.length - 1);
    }
    const finalW = Math.max(0, w + metrics.strokeWidth * 2);
    if (widthCache.size < 4096) widthCache.set(text, finalW);
    return finalW;
  };
}

function parseZhIntegerString(raw: string): number | null {
  if (!raw) return null;
  let hasUnit = false;
  for (const ch of raw) {
    if (ch === '十' || ch === '百' || ch === '千') {
      hasUnit = true;
      break;
    }
    if (ZH_DIGIT_MAP[ch] === undefined) return null;
  }
  if (!hasUnit) {
    let digits = '';
    for (const ch of raw) digits += String(ZH_DIGIT_MAP[ch]!);
    return Number(digits);
  }
  let total = 0;
  let cur = 0;
  for (const ch of raw) {
    const d = ZH_DIGIT_MAP[ch];
    if (d !== undefined) {
      cur = d;
    } else if (ch === '十') {
      total += (cur === 0 && total === 0 ? 1 : cur) * 10;
      cur = 0;
    } else if (ch === '百') {
      total += (cur === 0 ? 1 : cur) * 100;
      cur = 0;
    } else if (ch === '千') {
      total += (cur === 0 ? 1 : cur) * 1000;
      cur = 0;
    }
  }
  return total + cur;
}

/**
 * Normalizes a Chinese spoken number snippet (e.g. `二零二四`, `十三`, `百分之四十六点七`)
 * into canonical Arabic-digit tokens so manuscript digits and ASR Chinese numerals align.
 */
function buildAsrAlignedTokens(asrChars: readonly TimedChar[]): AsrAlignedToken[] {
  const out: AsrAlignedToken[] = [];
  let i = 0;
  const n = asrChars.length;

  while (i < n) {
    const ch = asrChars[i]!;
    if (!isSpokenChar(ch.ch)) {
      i += 1;
      continue;
    }

    // Check `百分之<num>(点<digits>)?`
    if (
      ch.ch === '百' &&
      i + 2 < n &&
      asrChars[i + 1]!.ch === '分' &&
      asrChars[i + 2]!.ch === '之'
    ) {
      let j = i + 3;
      let intRaw = '';
      while (j < n && (ZH_DIGIT_MAP[asrChars[j]!.ch] !== undefined || '十百千'.includes(asrChars[j]!.ch))) {
        intRaw += asrChars[j]!.ch;
        j += 1;
      }
      const intVal = parseZhIntegerString(intRaw);
      if (intVal !== null) {
        let numStr = String(intVal);
        if (j < n && asrChars[j]!.ch === '点') {
          let k = j + 1;
          let frac = '';
          while (k < n && ZH_DIGIT_MAP[asrChars[k]!.ch] !== undefined) {
            frac += String(ZH_DIGIT_MAP[asrChars[k]!.ch]!);
            k += 1;
          }
          if (frac) {
            numStr += `.${frac}`;
            j = k;
          }
        }
        const canonical = `${numStr}%`;
        const startMs = asrChars[i]!.startMs;
        const endMs = asrChars[j - 1]!.endMs;
        const step = Math.max(1, (endMs - startMs) / canonical.length);
        for (let c = 0; c < canonical.length; c += 1) {
          out.push({
            norm: canonical[c]!,
            startMs: Math.round(startMs + c * step),
            endMs: Math.round(startMs + (c + 1) * step),
          });
        }
        i = j;
        continue;
      }
    }

    // Check Chinese digit/unit run (length >= 2) like `二零二四` or `十三`
    if (ZH_DIGIT_MAP[ch.ch] !== undefined || ch.ch === '十') {
      let j = i;
      let raw = '';
      while (j < n && (ZH_DIGIT_MAP[asrChars[j]!.ch] !== undefined || '十百千'.includes(asrChars[j]!.ch))) {
        raw += asrChars[j]!.ch;
        j += 1;
      }
      if (raw.length >= 2) {
        const val = parseZhIntegerString(raw);
        if (val !== null) {
          let canonical = String(val);
          if (j < n && asrChars[j]!.ch === '点') {
            let k = j + 1;
            let frac = '';
            while (k < n && ZH_DIGIT_MAP[asrChars[k]!.ch] !== undefined) {
              frac += String(ZH_DIGIT_MAP[asrChars[k]!.ch]!);
              k += 1;
            }
            if (frac) {
              canonical += `.${frac}`;
              j = k;
            }
          }
          const startMs = asrChars[i]!.startMs;
          const endMs = asrChars[j - 1]!.endMs;
          const step = Math.max(1, (endMs - startMs) / canonical.length);
          for (let c = 0; c < canonical.length; c += 1) {
            out.push({
              norm: canonical[c]!,
              startMs: Math.round(startMs + c * step),
              endMs: Math.round(startMs + (c + 1) * step),
            });
          }
          i = j;
          continue;
        }
      } else if (ZH_DIGIT_MAP[ch.ch] !== undefined) {
        out.push({
          norm: String(ZH_DIGIT_MAP[ch.ch]!),
          startMs: ch.startMs,
          endMs: ch.endMs,
        });
        i += 1;
        continue;
      }
    }

    const hw = toHalfwidthLower(ch.ch);
    out.push({
      norm: hw,
      startMs: ch.startMs,
      endMs: ch.endMs,
    });
    i += 1;
  }

  return out;
}

export function buildTimedCharsFromItems(
  items: readonly TimelineItem[],
  fps: number,
): TimedChar[] {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const sorted = [...items]
    .filter((it) => Array.isArray(it.transcript) && it.transcript.length > 0)
    .sort((a, b) => a.startFrame - b.startFrame);

  const out: TimedChar[] = [];
  let prevEndMs = 0;

  for (const item of sorted) {
    const clipStartMs = (item.startFrame / safeFps) * 1000;
    const clipEndMs = ((item.startFrame + item.durationInFrames) / safeFps) * 1000;
    for (const w of item.transcript as readonly TranscriptWord[]) {
      if (w.deleted || !w.text) continue;
      const trimmed = w.text.trim();
      if (!trimmed) continue;
      const rawStart = (sourceMsToTimelineFrame(item, w.start, safeFps) / safeFps) * 1000;
      const rawEnd = (sourceMsToTimelineFrame(item, w.end, safeFps) / safeFps) * 1000;
      if (rawEnd <= clipStartMs || rawStart >= clipEndMs) continue;
      const startMs = Math.max(clipStartMs, prevEndMs, Math.round(rawStart));
      const endMs = Math.min(clipEndMs, Math.max(startMs + 20, Math.round(rawEnd)));
      const chars = [...trimmed];
      const step = Math.max(1, (endMs - startMs) / Math.max(1, chars.length));
      for (let i = 0; i < chars.length; i += 1) {
        const ch = chars[i]!;
        const cs = Math.round(startMs + i * step);
        const ce = Math.max(cs + 1, Math.round(startMs + (i + 1) * step));
        out.push({
          ch,
          norm: toHalfwidthLower(ch),
          startMs: cs,
          endMs: ce,
          clipId: item.id,
        });
      }
      prevEndMs = Math.max(prevEndMs, endMs);
    }
  }

  return out;
}

export function buildTimedCharsFromCues(
  cues: ReadonlyArray<{ text: string; startMs: number; endMs: number }>,
): TimedChar[] {
  const out: TimedChar[] = [];
  let prevEndMs = 0;
  const sorted = [...cues].sort((a, b) => a.startMs - b.startMs);
  for (const cue of sorted) {
    const cleaned = cue.text.replace(/[\r\n]+/g, ' ').trim();
    if (!cleaned) continue;
    const chars = [...cleaned].filter((ch) => isSpokenChar(ch));
    if (!chars.length) continue;
    const startMs = Math.max(prevEndMs, Math.round(cue.startMs));
    const endMs = Math.max(startMs + chars.length, Math.round(cue.endMs));
    const step = (endMs - startMs) / chars.length;
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i]!;
      const cs = Math.round(startMs + i * step);
      const ce = Math.max(cs + 1, Math.round(startMs + (i + 1) * step));
      out.push({
        ch,
        norm: toHalfwidthLower(ch),
        startMs: cs,
        endMs: ce,
      });
    }
    prevEndMs = Math.max(prevEndMs, endMs);
  }
  return out;
}

function detectOptionalSilentParenRanges(rawScript: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const chars = [...rawScript];
  for (let i = 0; i < chars.length; i += 1) {
    const open = chars[i];
    if (open !== '（' && open !== '(') continue;
    const close = open === '（' ? '）' : ')';
    let j = i + 1;
    while (j < chars.length && chars[j] !== close && chars[j] !== '\n') j += 1;
    if (j < chars.length && chars[j] === close) {
      const inner = chars.slice(i + 1, j).join('').trim();
      if (inner.length > 0 && OPTIONAL_PAREN_CONTENT_RE.test(inner)) {
        ranges.push([i, j]);
        i = j;
      }
    }
  }
  return ranges;
}

function detectProtectedMask(chars: readonly string[]): boolean[] {
  const n = chars.length;
  const mask = new Array<boolean>(n).fill(false);

  // Paired brackets: 《...》, （...）, (...), short “...” (<= 14 chars), short ‘...’
  const pairs: Array<[string, string, number]> = [
    ['《', '》', 40],
    ['（', '）', 32],
    ['(', ')', 32],
    ['“', '”', 12],
    ['‘', '’', 12],
  ];
  for (const [open, close, maxLen] of pairs) {
    for (let i = 0; i < n; i += 1) {
      if (chars[i] !== open) continue;
      let j = i + 1;
      while (j < n && chars[j] !== close && chars[j] !== '\n' && j - i <= maxLen) j += 1;
      if (j < n && chars[j] === close) {
        for (let k = i; k < j; k += 1) mask[k] = true;
      }
    }
  }

  // Numbers / decimals / percentages / English words / single proper-noun dash `—`
  for (let i = 0; i < n; i += 1) {
    const cur = chars[i]!;
    const next = chars[i + 1] ?? '';
    if (
      (ASCII_ALNUM_RE.test(cur) || cur === '.') &&
      (ASCII_ALNUM_RE.test(next) || next === '.' || next === '%' || next === '％' || next === '—' || next === '-')
    ) {
      mask[i] = true;
    }
    if (cur === '—' && chars[i - 1] !== '—' && next !== '—') {
      // Single connecting dash between proper nouns (e.g. 赫鲁晓夫—勃列日涅夫)
      if (i > 0) mask[i - 1] = true;
      mask[i] = true;
    }
  }

  return mask;
}

interface AnchorPair {
  sIdx: number;
  aIdx: number;
}

function findMonotonicAnchors(
  spoken: readonly SpokenToken[],
  asr: readonly AsrAlignedToken[],
): AnchorPair[] {
  const gramLen = spoken.length >= 24 && asr.length >= 24 ? 4 : 3;
  if (spoken.length < gramLen || asr.length < gramLen) return [];

  const asrMap = new Map<string, number[]>();
  for (let j = 0; j <= asr.length - gramLen; j += 1) {
    let g = '';
    for (let k = 0; k < gramLen; k += 1) g += asr[j + k]!.norm;
    const list = asrMap.get(g);
    if (!list) {
      asrMap.set(g, [j]);
    } else if (list.length <= 3) {
      list.push(j);
    }
  }

  const candidates: AnchorPair[] = [];
  for (let i = 0; i <= spoken.length - gramLen; i += 1) {
    if (spoken[i]!.optional) continue;
    let g = '';
    let skip = false;
    for (let k = 0; k < gramLen; k += 1) {
      if (spoken[i + k]!.optional) {
        skip = true;
        break;
      }
      g += spoken[i + k]!.norm;
    }
    if (skip) continue;
    const hits = asrMap.get(g);
    if (hits && hits.length === 1) {
      candidates.push({ sIdx: i, aIdx: hits[0]! });
    }
  }

  if (candidates.length === 0) return [];

  // Longest Increasing Subsequence on aIdx (since candidates are sorted by sIdx)
  const m = candidates.length;
  const dp = new Int32Array(m);
  const parent = new Int32Array(m).fill(-1);
  let bestLen = 0;
  let bestEnd = 0;

  for (let i = 0; i < m; i += 1) {
    dp[i] = 1;
    const cur = candidates[i]!;
    for (let p = Math.max(0, i - 64); p < i; p += 1) {
      const prev = candidates[p]!;
      if (prev.aIdx < cur.aIdx && prev.sIdx < cur.sIdx && dp[p]! + 1 > dp[i]!) {
        dp[i] = dp[p]! + 1;
        parent[i] = p;
      }
    }
    if (dp[i]! > bestLen) {
      bestLen = dp[i]!;
      bestEnd = i;
    }
  }

  const rawChain: AnchorPair[] = [];
  for (let idx = bestEnd; idx !== -1; idx = parent[idx]!) {
    rawChain.push(candidates[idx]!);
  }
  rawChain.reverse();

  // Keep well-spaced non-overlapping anchors
  const spaced: AnchorPair[] = [];
  for (const a of rawChain) {
    const last = spaced[spaced.length - 1];
    if (!last || (a.sIdx >= last.sIdx + gramLen && a.aIdx >= last.aIdx + gramLen)) {
      spaced.push(a);
    }
  }
  return spaced;
}

function alignIntervalDP(
  spoken: readonly SpokenToken[],
  sStart: number,
  sEnd: number,
  asr: readonly AsrAlignedToken[],
  aStart: number,
  aEnd: number,
  onMatch: (sIdx: number, aIdx: number, exact: boolean) => void,
): void {
  const n = sEnd - sStart;
  const m = aEnd - aStart;
  if (n <= 0 || m <= 0) return;

  const NEG_INF = -1e9;
  const useBand = n * m > 16000;
  const band = useBand ? Math.max(48, Math.abs(n - m) + 36) : Math.max(n, m) + 1;
  const stride = m + 1;

  // For banded huge intervals, fall back to proportional mapping for extreme outliers
  if (useBand && n > 600 && m > 600) {
    for (let i = 0; i < n; i += 1) {
      const sTok = spoken[sStart + i]!;
      if (sTok.optional) continue;
      const mapped = Math.min(m - 1, Math.floor((i * m) / n));
      const aTok = asr[aStart + mapped]!;
      onMatch(sStart + i, aStart + mapped, sTok.norm === aTok.norm);
    }
    return;
  }

  const scores = new Int32Array((n + 1) * stride).fill(NEG_INF);
  // 0 = none, 1 = diag, 2 = up (skip script), 3 = left (skip asr)
  const bt = new Uint8Array((n + 1) * stride);

  scores[0] = 0;
  for (let i = 1; i <= n; i += 1) {
    const gapCost = spoken[sStart + i - 1]!.optional ? 0 : -2;
    scores[i * stride] = scores[(i - 1) * stride]! + gapCost;
    bt[i * stride] = 2;
  }
  for (let j = 1; j <= m; j += 1) {
    scores[j] = scores[j - 1]! - 2;
    bt[j] = 3;
  }

  for (let i = 1; i <= n; i += 1) {
    const sTok = spoken[sStart + i - 1]!;
    const skipScriptCost = sTok.optional ? 0 : -2;
    const expectedJ = m > 0 ? Math.round((i * m) / n) : 0;
    const jMin = useBand ? Math.max(1, expectedJ - band) : 1;
    const jMax = useBand ? Math.min(m, expectedJ + band) : m;
    const rowOff = i * stride;
    const prevOff = (i - 1) * stride;

    for (let j = jMin; j <= jMax; j += 1) {
      const aTok = asr[aStart + j - 1]!;
      const exact = !sTok.optional && sTok.norm === aTok.norm;
      const diagScore = scores[prevOff + j - 1]! + (exact ? 3 : sTok.optional ? -4 : -1);
      const upScore = scores[prevOff + j]! + skipScriptCost;
      const leftScore = scores[rowOff + j - 1]! - 2;

      let best = diagScore;
      let dir = 1;
      if (upScore > best) {
        best = upScore;
        dir = 2;
      }
      if (leftScore > best) {
        best = leftScore;
        dir = 3;
      }
      scores[rowOff + j] = best;
      bt[rowOff + j] = dir;
    }
  }

  let i = n;
  let j = m;
  const pairs: Array<[number, number, boolean]> = [];
  while (i > 0 || j > 0) {
    const dir = bt[i * stride + j]!;
    if (dir === 1 && i > 0 && j > 0) {
      const sTok = spoken[sStart + i - 1]!;
      const aTok = asr[aStart + j - 1]!;
      if (!sTok.optional) {
        pairs.push([sStart + i - 1, aStart + j - 1, sTok.norm === aTok.norm]);
      }
      i -= 1;
      j -= 1;
    } else if (dir === 2 && i > 0) {
      i -= 1;
    } else if (j > 0) {
      j -= 1;
    } else {
      i -= 1;
    }
  }

  for (let p = pairs.length - 1; p >= 0; p -= 1) {
    const [si, ai, exact] = pairs[p]!;
    onMatch(si, ai, exact);
  }
}

function alignScriptChars(
  rawScript: string,
  asrChars: readonly TimedChar[],
): CharAlignInfo[] {
  const normalized = rawScript.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const chars = [...normalized];
  const n = chars.length;

  const optRanges = detectOptionalSilentParenRanges(normalized);
  const optionalMask = new Array<boolean>(n).fill(false);
  for (const [s, e] of optRanges) {
    for (let k = s; k <= e; k += 1) optionalMask[k] = true;
  }

  const protectedMask = detectProtectedMask(chars);

  const info: CharAlignInfo[] = [];
  const spokenTokens: SpokenToken[] = [];
  let para = 0;

  for (let i = 0; i < n; i += 1) {
    const ch = chars[i]!;
    if (ch === '\n') {
      info.push({
        ch,
        origIndex: i,
        paragraphIndex: para,
        isSpoken: false,
        optionalSilent: false,
        isProtected: false,
        startMs: 0,
        endMs: 0,
        aligned: false,
        exactMatch: false,
      });
      para += 1;
      continue;
    }
    const opt = optionalMask[i]!;
    const spoken = isSpokenChar(ch) && !opt;
    info.push({
      ch,
      origIndex: i,
      paragraphIndex: para,
      isSpoken: spoken,
      optionalSilent: opt,
      isProtected: protectedMask[i]!,
      startMs: 0,
      endMs: 0,
      aligned: false,
      exactMatch: false,
    });
    if (isSpokenChar(ch)) {
      let norm = toHalfwidthLower(ch);
      if (ZH_DIGIT_MAP[ch] !== undefined) norm = String(ZH_DIGIT_MAP[ch]!);
      if (ch === '％') norm = '%';
      spokenTokens.push({ norm, origIdx: i, optional: opt });
    }
  }

  const asrTokens = buildAsrAlignedTokens(asrChars);
  if (asrTokens.length === 0) {
    return info;
  }

  const anchors = findMonotonicAnchors(spokenTokens, asrTokens);
  const assignMatch = (sIdx: number, aIdx: number, exact: boolean) => {
    const origIdx = spokenTokens[sIdx]!.origIdx;
    const item = info[origIdx]!;
    const tok = asrTokens[aIdx]!;
    item.startMs = tok.startMs;
    item.endMs = tok.endMs;
    item.aligned = true;
    item.exactMatch = exact;
  };

  let prevS = 0;
  let prevA = 0;
  for (const anc of anchors) {
    alignIntervalDP(spokenTokens, prevS, anc.sIdx, asrTokens, prevA, anc.aIdx, assignMatch);
    const gramLen = spokenTokens.length >= 24 && asrTokens.length >= 24 ? 4 : 3;
    for (let k = 0; k < gramLen; k += 1) {
      if (anc.sIdx + k < spokenTokens.length && anc.aIdx + k < asrTokens.length) {
        assignMatch(anc.sIdx + k, anc.aIdx + k, true);
      }
    }
    prevS = anc.sIdx + gramLen;
    prevA = anc.aIdx + gramLen;
  }
  alignIntervalDP(
    spokenTokens,
    prevS,
    spokenTokens.length,
    asrTokens,
    prevA,
    asrTokens.length,
    assignMatch,
  );

  // Interpolate timestamps for unmatched, optional-silent, and punctuation chars
  const totalStart = asrTokens[0]!.startMs;
  const totalEnd = asrTokens[asrTokens.length - 1]!.endMs;

  const alignedIndices: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (info[i]!.aligned) alignedIndices.push(i);
  }

  if (alignedIndices.length === 0) {
    const step = Math.max(1, (totalEnd - totalStart) / Math.max(1, n));
    for (let i = 0; i < n; i += 1) {
      info[i]!.startMs = Math.round(totalStart + i * step);
      info[i]!.endMs = Math.max(info[i]!.startMs + 1, Math.round(totalStart + (i + 1) * step));
    }
    return info;
  }

  // Fill before first anchor
  const firstAligned = alignedIndices[0]!;
  for (let i = 0; i < firstAligned; i += 1) {
    const ratio = firstAligned > 0 ? i / firstAligned : 0;
    const t = Math.round(totalStart + (info[firstAligned]!.startMs - totalStart) * ratio);
    info[i]!.startMs = t;
    info[i]!.endMs = t;
  }

  // Fill between anchors
  for (let k = 0; k + 1 < alignedIndices.length; k += 1) {
    const leftIdx = alignedIndices[k]!;
    const rightIdx = alignedIndices[k + 1]!;
    const gapCount = rightIdx - leftIdx - 1;
    if (gapCount <= 0) continue;
    const tStart = info[leftIdx]!.endMs;
    const tEnd = Math.max(tStart, info[rightIdx]!.startMs);
    for (let g = 1; g <= gapCount; g += 1) {
      const idx = leftIdx + g;
      const item = info[idx]!;
      if (item.optionalSilent) {
        // Silent parens stay anchored softly at left neighbor end without consuming real speech pause
        item.startMs = tStart;
        item.endMs = tStart;
      } else {
        const s = Math.round(tStart + ((tEnd - tStart) * (g - 1)) / gapCount);
        const e = Math.round(tStart + ((tEnd - tStart) * g) / gapCount);
        item.startMs = s;
        item.endMs = Math.max(s, e);
      }
    }
  }

  // Fill after last anchor
  const lastAligned = alignedIndices[alignedIndices.length - 1]!;
  const rem = n - 1 - lastAligned;
  if (rem > 0) {
    const tStart = info[lastAligned]!.endMs;
    for (let i = lastAligned + 1; i < n; i += 1) {
      const t = Math.round(tStart + ((totalEnd - tStart) * (i - lastAligned)) / rem);
      info[i]!.startMs = t;
      info[i]!.endMs = Math.max(t, totalEnd);
    }
  }

  return info;
}

/**
 * Cleans leading/trailing punctuation according to the user-confirmed rules:
 * - Rule #1: strip leading/trailing `！` / `!` (and `！”` -> `”`).
 * - Rule #2: strip dangling leading/trailing `——`.
 * - Rule #3: preserve paired trailing `）`.
 * - Rule #6: keep inner commas (`，` / `、`) untouched.
 * - Preserve trailing `？`, `”`, `’`, `》`, `）`, `%`.
 */
export function cleanCueEdgePunctuation(raw: string): string {
  let s = raw.replace(/[\r\n]+/g, ' ').replace(/[ \t\u3000]+/g, ' ').trim();
  if (!s) return '';

  // Remove leading dangling punctuation / double em-dash
  s = s.replace(/^(?:——|[，。、；：！,;:\-–\s])+/u, '');
  // Remove punctuation tucked right before closing quotes at the end: 。” / ，” / ！” -> ”
  s = s.replace(/[，。、；：！,;:!]+([”’）》]+)$/u, '$1');
  // Remove trailing dangling punctuation / double em-dash (Rule #1 strips ！, Rule #2 strips ——)
  s = s.replace(/(?:——|[，。、；：！,;:!\s])+$/u, '');
  // Re-run once in case stripping exposed a quote-adjacent comma or dangling dash
  s = s.replace(/[，。、；：！,;:!]+([”’）》]+)$/u, '$1');
  s = s.replace(/(?:——|[，。、；：！,;:!\s])+$/u, '');
  // Collapse any spaces created around cleanup
  s = s.replace(/ {2,}/g, ' ').trim();
  return s;
}

function getSegmentText(chars: readonly CharAlignInfo[]): string {
  return chars.map((c) => c.ch).join('');
}

function trimSliceEdges(chars: readonly CharAlignInfo[]): CharAlignInfo[] {
  let s = 0;
  let e = chars.length;
  while (s < e && /\s/.test(chars[s]!.ch)) s += 1;
  while (e > s && /\s/.test(chars[e - 1]!.ch)) e -= 1;
  return chars.slice(s, e);
}

function splitIntoBigSentences(
  chars: readonly CharAlignInfo[],
  longPauseSplitMs: number,
  shortGapStitchMs: number,
): CharAlignInfo[][] {
  const sentences: CharAlignInfo[][] = [];
  let cur: CharAlignInfo[] = [];

  const flush = () => {
    const trimmed = trimSliceEdges(cur);
    if (trimmed.length > 0 && countEffectiveChars(getSegmentText(trimmed)) > 0) {
      sentences.push(trimmed);
    }
    cur = [];
  };

  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i]!;
    if (c.ch === '\n') {
      flush();
      continue;
    }

    // Check real pause before appending spoken char
    if (cur.length > 0 && c.isSpoken) {
      let lastSpoken: CharAlignInfo | null = null;
      for (let k = cur.length - 1; k >= 0; k -= 1) {
        if (cur[k]!.isSpoken) {
          lastSpoken = cur[k]!;
          break;
        }
      }
      if (lastSpoken) {
        const gap = c.startMs - lastSpoken.endMs;
        const paraChanged = lastSpoken.paragraphIndex !== c.paragraphIndex;
        if (gap > longPauseSplitMs || (paraChanged && gap >= shortGapStitchMs)) {
          flush();
        }
      }
    }

    // Split on double em-dash `——` outside protected spans (Rule #2)
    if (
      !c.isProtected &&
      c.ch === '—' &&
      i + 1 < chars.length &&
      chars[i + 1]!.ch === '—'
    ) {
      flush();
      i += 1;
      continue;
    }

    cur.push(c);

    if (c.isProtected) continue;

    // Sentence-end punctuation outside protected spans
    if (c.ch === '。' || c.ch === '！' || c.ch === '？' || c.ch === '；') {
      // Absorb immediately following closing quote / paren / bracket
      while (i + 1 < chars.length && /[”’）》]/.test(chars[i + 1]!.ch)) {
        i += 1;
        cur.push(chars[i]!);
      }
      flush();
      continue;
    }

    // Closing quote followed by colon: `”：`
    if (c.ch === '：' && cur.length >= 2 && cur[cur.length - 2]!.ch === '”') {
      flush();
    }
  }
  flush();
  return sentences;
}

interface ClausePiece {
  chars: CharAlignInfo[];
  hasCommaAfter: boolean;
  separatorAfter: string; // '，' | '：' | ' ' | ''
}

function splitSentenceIntoClauses(sentence: readonly CharAlignInfo[]): ClausePiece[] {
  const pieces: ClausePiece[] = [];
  let cur: CharAlignInfo[] = [];

  for (let i = 0; i < sentence.length; i += 1) {
    const c = sentence[i]!;
    if (!c.isProtected && (c.ch === '，' || c.ch === ',' || c.ch === '：')) {
      const trimmed = trimSliceEdges(cur);
      if (trimmed.length > 0) {
        pieces.push({
          chars: trimmed,
          hasCommaAfter: true,
          separatorAfter: c.ch === '：' ? '：' : '，',
        });
      }
      cur = [];
      continue;
    }
    cur.push(c);
  }
  const tail = trimSliceEdges(cur);
  if (tail.length > 0) {
    pieces.push({
      chars: tail,
      hasCommaAfter: false,
      separatorAfter: '',
    });
  }
  return pieces;
}

function joinClausesWithChars(a: ClausePiece, b: ClausePiece, sep: string): ClausePiece {
  const ref = a.chars[a.chars.length - 1] ?? b.chars[0]!;
  const sepChar: CharAlignInfo = {
    ch: sep,
    origIndex: ref.origIndex,
    paragraphIndex: ref.paragraphIndex,
    isSpoken: false,
    optionalSilent: false,
    isProtected: false,
    startMs: ref.endMs,
    endMs: b.chars[0]?.startMs ?? ref.endMs,
    aligned: false,
    exactMatch: false,
  };
  return {
    chars: [...a.chars, sepChar, ...b.chars],
    hasCommaAfter: b.hasCommaAfter,
    separatorAfter: b.separatorAfter,
  };
}

/**
 * Rule #5: merge any clause with <= 5 effective chars into next (or prev if at end)
 * separated by a single space `' '`. Clauses > 5 effective chars are NOT space-merged.
 */
function mergeShortClausesWithSpace(rawClauses: readonly ClausePiece[]): ClausePiece[] {
  if (rawClauses.length <= 1) return [...rawClauses];
  const clauses = rawClauses.map((c) => ({ ...c, chars: [...c.chars] }));

  let i = 0;
  while (i < clauses.length && clauses.length > 1) {
    const eff = countEffectiveChars(getSegmentText(clauses[i]!.chars));
    if (eff <= 5) {
      if (i + 1 < clauses.length) {
        const merged = joinClausesWithChars(clauses[i]!, clauses[i + 1]!, ' ');
        clauses.splice(i, 2, merged);
        // Do not advance i: check if merged result is still <= 5 chars
        continue;
      } else {
        const merged = joinClausesWithChars(clauses[i - 1]!, clauses[i]!, ' ');
        clauses.splice(i - 1, 2, merged);
        i = Math.max(0, i - 1);
        continue;
      }
    }
    i += 1;
  }

  return clauses;
}

function isSafeDirectionalOpener(rightText: string): boolean {
  for (const w of SAFE_DIRECTIONAL_OPENERS) {
    if (rightText.startsWith(w)) return true;
  }
  return false;
}

function isSafeModalOpener(rightText: string): boolean {
  for (const w of MODAL_START_ALLOW) {
    if (rightText.startsWith(w)) return true;
  }
  return false;
}

function splitsProperSuffix(leftText: string, rightText: string): boolean {
  for (const suf of PROPER_SUFFIXES) {
    if (rightText.startsWith(suf) && leftText.length >= 1) {
      return true;
    }
  }
  return false;
}

function endsWithForbiddenTail(leftText: string): boolean {
  for (const w of FORBIDDEN_TAIL_WORDS) {
    if (leftText.endsWith(w)) return true;
  }
  return false;
}

/**
 * Evaluates a candidate split index `k` inside a single clause's `chars` array.
 * Lower cost = better split. Returns `Infinity` for hard-illegal cuts.
 */
function scoreClauseSplitPoint(
  chars: readonly CharAlignInfo[],
  k: number,
  leftText: string,
  rightText: string,
): number {
  if (k <= 0 || k >= chars.length) return Number.POSITIVE_INFINITY;
  const prevChar = chars[k - 1]!;
  const curChar = chars[k]!;

  // Never split inside protected spans (brackets, numbers, English words, single dash)
  if (prevChar.isProtected) return Number.POSITIVE_INFINITY;

  // Never leave tiny orphan on either side
  const leftEff = countEffectiveChars(leftText);
  const rightEff = countEffectiveChars(rightText);
  if (leftEff < 2 || rightEff < 2) return Number.POSITIVE_INFINITY;

  // Never split right before closing punctuation
  if (/^[，。、；：！？,.;:!?）》”’%]/.test(curChar.ch)) {
    return Number.POSITIVE_INFINITY;
  }

  // First priority: enumeration comma `、`
  if (prevChar.ch === '、') {
    if (leftEff >= 5 && rightEff >= 5) return -120;
    if (leftEff >= 4 && rightEff >= 4) return -70;
    return -20;
  }

  // Clean space boundary (e.g. from <= 5 char introducer merge)
  if (curChar.ch === ' ' || prevChar.ch === ' ') {
    return -30;
  }

  const cleanLeft = leftText.trim();
  const cleanRight = rightText.trim();

  // Rule #4: tight semantic package exception for `的` / `在` at line end
  if (cleanLeft.endsWith('的') || cleanLeft.endsWith('在')) {
    const cleanOpener =
      CLEAN_DE_ZAI_OPENER_RE.test(cleanRight) ||
      (rightEff >= 4 && !MODAL_OR_PARTICLE_START_RE.test(cleanRight) && !BOUND_SUFFIX_START_RE.test(cleanRight));
    if (leftEff >= 6 && cleanOpener) {
      return -60;
    }
    return 1000;
  }

  // Avoid splitting a tight verb+在 complement like `锁定｜在1895年`
  if (cleanRight.startsWith('在') && /^在[\d一两二三四五六七八九十]/.test(cleanRight) && /(?:定|放|落|停|留|建|写|摆|聚|集|压|绑|挂|印|卡|记|列|藏|埋)$/.test(cleanLeft)) {
    return 850;
  }

  let penalty = 0;

  // Blacklist 1: single-char directional/scope word starting right side
  if (SINGLE_DIRECTIONAL_RE.test(cleanRight) && !isSafeDirectionalOpener(cleanRight)) {
    penalty += 900;
  }

  // Blacklist 2: bound suffix / object or [Name] + proper suffix
  if (splitsProperSuffix(cleanLeft, cleanRight)) {
    penalty += 950;
  } else if (BOUND_SUFFIX_START_RE.test(cleanRight) && !isSafeDirectionalOpener(cleanRight)) {
    penalty += 800;
  }

  // Blacklist 3: approximator / num+classifier / demonstrative ending left side
  if (APPROX_END_RE.test(cleanLeft) && /^[\d零一二两三四五六七八九十百千]/.test(cleanRight)) {
    penalty += 950;
  }
  if (NUM_CLASSIFIER_END_RE.test(cleanLeft) && !/^(?:但是|然而|可是|而且|并且|同时|已经|正在|随后|因此|所以|如果|虽然)/.test(cleanRight)) {
    penalty += 750;
  }
  if (DEMONSTRATIVE_END_RE.test(cleanLeft)) {
    penalty += 900;
  }

  // Blacklist 4: dangling function words / half-predicates at line end
  if (endsWithForbiddenTail(cleanLeft)) {
    penalty += 850;
  }

  // Blacklist 5: structural/modal particle starting right side
  if (MODAL_OR_PARTICLE_START_RE.test(cleanRight) && !isSafeModalOpener(cleanRight)) {
    penalty += 900;
  }

  // Prefer natural syntax joints
  if (GOOD_RIGHT_START_RE.test(cleanRight)) {
    penalty -= 35;
  }
  if (GOOD_LEFT_END_RE.test(cleanLeft)) {
    penalty -= 25;
  }

  return penalty;
}

function splitOversizedClause(
  chars: readonly CharAlignInfo[],
  maxLineWidthPx: number,
  measureWidth: (text: string) => number,
): CharAlignInfo[][] {
  const fullText = cleanCueEdgePunctuation(getSegmentText(chars));
  if (measureWidth(fullText) <= maxLineWidthPx || chars.length <= 2) {
    return [trimSliceEdges(chars)];
  }

  const totalW = measureWidth(fullText);
  const targetParts = Math.max(2, Math.ceil(totalW / Math.max(80, maxLineWidthPx * 0.94)));
  const idealW = totalW / targetParts;

  // Try balanced split into 2 halves first when targetParts === 2 (fast & crisp),
  // otherwise recurse on any piece that still exceeds maxLineWidthPx.
  let bestK = -1;
  let bestCost = Number.POSITIVE_INFINITY;

  for (let k = 1; k < chars.length; k += 1) {
    const leftSlice = trimSliceEdges(chars.slice(0, k));
    const rightSlice = trimSliceEdges(chars.slice(k));
    if (!leftSlice.length || !rightSlice.length) continue;

    const leftRaw = getSegmentText(leftSlice);
    const rightRaw = getSegmentText(rightSlice);
    const leftClean = cleanCueEdgePunctuation(leftRaw);
    const rightClean = cleanCueEdgePunctuation(rightRaw);
    if (!leftClean || !rightClean) continue;

    const leftW = measureWidth(leftClean);
    const rightW = measureWidth(rightClean);

    // If splitting into 2 parts, strongly prefer cuts where both parts fit within maxLineWidthPx
    const overPenalty =
      (leftW > maxLineWidthPx ? (targetParts === 2 ? 4000 : 120) : 0) +
      (rightW > maxLineWidthPx && targetParts === 2 ? 4000 : 0);

    const syntaxCost = scoreClauseSplitPoint(chars, k, leftRaw, rightRaw);
    if (!Number.isFinite(syntaxCost)) continue;

    const balancePenalty =
      targetParts === 2
        ? (Math.abs(leftW - rightW) / Math.max(100, maxLineWidthPx)) * 90
        : (Math.abs(leftW - idealW) / Math.max(100, maxLineWidthPx)) * 90;

    // Penalize tiny dangling pieces (< 6 effective chars) when alternatives exist
    const leftEff = countEffectiveChars(leftClean);
    const rightEff = countEffectiveChars(rightClean);
    const stubPenalty = (leftEff < 6 ? (6 - leftEff) * 28 : 0) + (rightEff < 6 ? (6 - rightEff) * 28 : 0);

    const totalCost = overPenalty + syntaxCost + balancePenalty + stubPenalty;
    if (totalCost < bestCost) {
      bestCost = totalCost;
      bestK = k;
    }
  }

  // Fallback when every position was inside a giant protected span
  if (bestK === -1) {
    let acc = '';
    let cut = Math.max(1, Math.floor(chars.length / 2));
    for (let k = 1; k < chars.length; k += 1) {
      acc += chars[k - 1]!.ch;
      if (measureWidth(acc) > maxLineWidthPx) {
        cut = Math.max(1, k - 1);
        break;
      }
    }
    bestK = cut;
  }

  const left = trimSliceEdges(chars.slice(0, bestK));
  const right = trimSliceEdges(chars.slice(bestK));
  if (!left.length) return [right];
  if (!right.length) return [left];

  return [
    ...splitOversizedClause(left, maxLineWidthPx, measureWidth),
    ...splitOversizedClause(right, maxLineWidthPx, measureWidth),
  ];
}

function finalizeCueSlice(
  slice: readonly CharAlignInfo[],
  index: number,
  measureWidth: (text: string) => number,
  maxLineWidthPx: number,
): MatchedCaptionCue | null {
  const cleaned = cleanCueEdgePunctuation(getSegmentText(slice));
  if (!cleaned) return null;

  const spoken = slice.filter((c) => c.isSpoken);
  const exactCount = spoken.filter((c) => c.exactMatch).length;
  const alignedCount = spoken.filter((c) => c.aligned).length;
  const matchRatio =
    spoken.length > 0 ? Math.min(1, (exactCount + (alignedCount - exactCount) * 0.45) / spoken.length) : 1;

  const startMs = slice[0]!.startMs;
  const endMs = Math.max(startMs, slice[slice.length - 1]!.endMs);
  const widthPx = Math.round(measureWidth(cleaned));
  const confidence: MatchedCaptionCue['confidence'] =
    matchRatio >= 0.7 ? 'high' : matchRatio >= 0.4 ? 'medium' : 'low';

  return {
    id: `match-${index + 1}`,
    text: cleaned,
    startMs,
    endMs,
    widthPx,
    overWidth: widthPx > maxLineWidthPx,
    matchRatio,
    confidence,
    paragraphIndex: slice[0]!.paragraphIndex,
  };
}

function quantizeToFrameMs(ms: number, fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const frame = Math.max(0, Math.round((ms * safeFps) / 1000));
  return Math.round((frame * 1000) / safeFps);
}

export function matchScriptToCaptions(
  rawScript: string,
  timedChars: readonly TimedChar[],
  options: ScriptMatchOptions,
): ScriptMatchResult {
  const mode = options.mode ?? 'smart';
  const safeFps = Number.isFinite(options.fps) && options.fps > 0 ? options.fps : 30;
  const frameMs = Math.max(16, Math.round(1000 / safeFps));
  const maxLineWidthPx = Math.max(200, Math.round(options.maxLineWidthPx));
  const measureWidth = options.measureLineWidthPx;
  const shortGapStitchMs = options.shortGapStitchMs ?? 600;
  const longPauseSplitMs = options.longPauseSplitMs ?? 800;
  const minCueMs = options.minCueMs ?? 500;

  const aligned = alignScriptChars(rawScript, timedChars);
  const rawSlices: CharAlignInfo[][] = [];

  if (mode === 'preserve-lines') {
    let cur: CharAlignInfo[] = [];
    for (const c of aligned) {
      if (c.ch === '\n') {
        const t = trimSliceEdges(cur);
        if (t.length > 0 && cleanCueEdgePunctuation(getSegmentText(t))) rawSlices.push(t);
        cur = [];
      } else {
        cur.push(c);
      }
    }
    const tail = trimSliceEdges(cur);
    if (tail.length > 0 && cleanCueEdgePunctuation(getSegmentText(tail))) rawSlices.push(tail);
  } else {
    const bigSentences = splitIntoBigSentences(aligned, longPauseSplitMs, shortGapStitchMs);

    for (const sentence of bigSentences) {
      const rawClauses = splitSentenceIntoClauses(sentence);
      const clauses = mergeShortClausesWithSpace(rawClauses);

      // Whole big sentence fits single line -> keep inner commas intact (Rule #6)
      const wholeChars: CharAlignInfo[] = [];
      for (let i = 0; i < clauses.length; i += 1) {
        wholeChars.push(...clauses[i]!.chars);
        if (i + 1 < clauses.length && clauses[i]!.hasCommaAfter) {
          const ref = clauses[i]!.chars[clauses[i]!.chars.length - 1]!;
          wholeChars.push({
            ch: clauses[i]!.separatorAfter || '，',
            origIndex: ref.origIndex,
            paragraphIndex: ref.paragraphIndex,
            isSpoken: false,
            optionalSilent: false,
            isProtected: false,
            startMs: ref.endMs,
            endMs: ref.endMs,
            aligned: false,
            exactMatch: false,
          });
        }
      }

      const wholeClean = cleanCueEdgePunctuation(getSegmentText(wholeChars));
      if (measureWidth(wholeClean) <= maxLineWidthPx) {
        rawSlices.push(wholeChars);
        continue;
      }

      // Otherwise process clauses strictly respecting full-clause comma boundaries
      let idx = 0;
      while (idx < clauses.length) {
        const cur = clauses[idx]!;
        const curText = cleanCueEdgePunctuation(getSegmentText(cur.chars));
        const curEff = countEffectiveChars(curText);

        // Allowed pair-merge of two complete clauses only if both fit together,
        // shorter <= 9 effective chars, and second doesn't open with strong adversative
        if (idx + 1 < clauses.length) {
          const nxt = clauses[idx + 1]!;
          const nxtText = cleanCueEdgePunctuation(getSegmentText(nxt.chars));
          const nxtEff = countEffectiveChars(nxtText);
          if (
            Math.min(curEff, nxtEff) <= 9 &&
            !STRONG_ADVERSATIVE_START_RE.test(nxtText)
          ) {
            const pair = joinClausesWithChars(cur, nxt, cur.separatorAfter || '，');
            const pairClean = cleanCueEdgePunctuation(getSegmentText(pair.chars));
            if (measureWidth(pairClean) <= maxLineWidthPx) {
              rawSlices.push(pair.chars);
              idx += 2;
              continue;
            }
          }
        }

        if (measureWidth(curText) <= maxLineWidthPx) {
          rawSlices.push(cur.chars);
        } else {
          const splitPieces = splitOversizedClause(cur.chars, maxLineWidthPx, measureWidth);
          rawSlices.push(...splitPieces);
        }
        idx += 1;
      }
    }
  }

  const cues: MatchedCaptionCue[] = [];
  for (let i = 0; i < rawSlices.length; i += 1) {
    const built = finalizeCueSlice(rawSlices[i]!, cues.length, measureWidth, maxLineWidthPx);
    if (built) cues.push(built);
  }

  // Quantize to frame grid, stitch short same-paragraph gaps, and prevent overlap
  for (let i = 0; i < cues.length; i += 1) {
    const c = cues[i]!;
    c.startMs = quantizeToFrameMs(c.startMs, safeFps);
    c.endMs = Math.max(c.startMs + frameMs, quantizeToFrameMs(c.endMs, safeFps));
  }

  for (let i = 0; i < cues.length; i += 1) {
    const cur = cues[i]!;
    const next = cues[i + 1];
    if (next) {
      if (next.startMs < cur.startMs + frameMs) {
        next.startMs = cur.startMs + frameMs;
        if (next.endMs < next.startMs + frameMs) {
          next.endMs = next.startMs + frameMs;
        }
      }
      if (cur.endMs > next.startMs) {
        cur.endMs = Math.max(cur.startMs + frameMs, next.startMs);
      }
      const gap = next.startMs - cur.endMs;
      if (gap > 0 && gap < shortGapStitchMs && cur.paragraphIndex === next.paragraphIndex) {
        cur.endMs = next.startMs;
      } else if (cur.endMs - cur.startMs < minCueMs && gap > 0) {
        cur.endMs = Math.min(next.startMs, cur.startMs + minCueMs);
      }
    } else if (cur.endMs - cur.startMs < minCueMs) {
      cur.endMs = cur.startMs + minCueMs;
    }
  }

  const overallMatchRatio =
    cues.length > 0
      ? cues.reduce((sum, c) => sum + c.matchRatio, 0) / cues.length
      : 0;
  const lowConfidenceCount = cues.filter((c) => c.confidence === 'low').length;
  const overWidthCount = cues.filter((c) => c.overWidth).length;

  return {
    cues,
    overallMatchRatio,
    lowConfidenceCount,
    overWidthCount,
  };
}
