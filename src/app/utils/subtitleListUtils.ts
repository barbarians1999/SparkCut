export const DEFAULT_SUBTITLE_WARN_CHARS = 22;

export interface SubtitleListCueLike {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  index: number;
  source?: 'words' | 'entry';
}

export interface SubtitleCueUpdatePatch {
  cueId?: string;
  index: number;
  text?: string;
  startMs?: number;
  endMs?: number;
}

export function realCueId(id: string): string | undefined {
  return id.startsWith('cue-idx-') ? undefined : id;
}

export function countCueVisibleChars(text: string): number {
  return text.replace(/[\r\n]/g, '').trim().length;
}

export function formatCueMs(ms: number): string {
  const clamped = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalTenths = Math.round(clamped / 100);
  const tenths = totalTenths % 10;
  const totalSec = Math.floor(totalTenths / 10);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hours = Math.floor(totalMin / 60);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${pad2(min)}:${pad2(sec)}.${tenths}`;
  }
  return `${pad2(totalMin)}:${pad2(sec)}.${tenths}`;
}

/**
 * Resolves the first timeline frame whose timestamp `(frame * 1000) / fps`
 * lands inside `[startMs, endMs)` so seeking to a cue lands on a visible frame.
 */
export function resolveCueSeekFrame(
  startMs: number,
  endMs: number | undefined,
  fps: number,
): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const safeStart = Number.isFinite(startMs) ? Math.max(0, startMs) : 0;
  if (safeStart === 0) return 0;

  let frame = Math.max(0, Math.ceil((safeStart * safeFps) / 1000 - 1e-9));
  if ((frame * 1000) / safeFps < safeStart) {
    frame += 1;
  }
  if (
    typeof endMs === 'number' &&
    Number.isFinite(endMs) &&
    endMs > safeStart &&
    (frame * 1000) / safeFps >= endMs
  ) {
    return Math.max(0, Math.round((((safeStart + endMs) / 2) * safeFps) / 1000));
  }
  return frame;
}

/**
 * Converts a timeline frame to a cue `startMs` floored to integer ms so
 * `(frame * 1000) / fps >= startMs` always holds at that frame.
 */
export function frameToCueStartMs(frame: number, fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const safeFrame = Number.isFinite(frame) ? Math.max(0, Math.round(frame)) : 0;
  return Math.max(0, Math.floor((safeFrame * 1000) / safeFps));
}

export function parseCueTimeMs(input: string): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Plain non-negative seconds (e.g. "12", "12.5", "83.25")
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.round(seconds * 1000);
  }

  // HH:MM:SS(.mmm|,mmm)
  const hmsMatch = trimmed.match(/^(\d{1,3}):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/);
  if (hmsMatch) {
    const h = Number(hmsMatch[1]);
    const m = Number(hmsMatch[2]);
    const s = Number(hmsMatch[3]);
    const frac = hmsMatch[4] ? Number(hmsMatch[4].padEnd(3, '0')) : 0;
    if (m > 59 || s > 59) return null;
    return ((h * 3600 + m * 60 + s) * 1000) + frac;
  }

  // MM:SS(.mmm|,mmm)
  const msMatch = trimmed.match(/^(\d{1,4}):(\d{1,2})(?:[.,](\d{1,3}))?$/);
  if (msMatch) {
    const m = Number(msMatch[1]);
    const s = Number(msMatch[2]);
    const frac = msMatch[3] ? Number(msMatch[3].padEnd(3, '0')) : 0;
    if (s > 59) return null;
    return ((m * 60 + s) * 1000) + frac;
  }

  return null;
}

export function findActiveCueIndex<T extends { startMs: number; endMs: number }>(
  cues: readonly T[],
  playheadMs: number,
): number {
  if (cues.length === 0 || !Number.isFinite(playheadMs)) return -1;
  let lo = 0;
  let hi = cues.length - 1;
  let upper = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid]!.startMs <= playheadMs) {
      upper = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (upper < 0) return -1;
  for (let i = upper; i >= 0; i -= 1) {
    const cue = cues[i]!;
    if (cue.startMs <= playheadMs && playheadMs < cue.endMs) {
      return i;
    }
  }
  return -1;
}

export function filterCuesByQuery<T extends { text: string; startMs?: number; endMs?: number }>(
  cues: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return cues.slice();
  const indexMatch = /^#(\d+)$/.exec(q);
  const targetRowNum = indexMatch ? Number(indexMatch[1]) : null;
  const hasColon = q.includes(':');
  const stripLeadingZero = (s: string) => s.replace(/^0(\d:)/, '$1');
  return cues.filter((cue, idx) => {
    if (cue.text.toLowerCase().includes(q)) return true;
    if (targetRowNum !== null && idx + 1 === targetRowNum) return true;
    if (hasColon && typeof cue.startMs === 'number') {
      const startText = formatCueMs(cue.startMs).toLowerCase();
      const endText = typeof cue.endMs === 'number' ? formatCueMs(cue.endMs).toLowerCase() : '';
      if (
        startText.includes(q) ||
        stripLeadingZero(startText).includes(q) ||
        endText.includes(q) ||
        stripLeadingZero(endText).includes(q)
      ) {
        return true;
      }
    }
    return false;
  });
}

export function splitTextByHighlightQuery(
  text: string,
  query: string,
): Array<{ text: string; match: boolean }> {
  const q = query.trim();
  if (!q || !text) return [{ text, match: false }];
  const lowerText = text.toLowerCase();
  const lowerQuery = q.toLowerCase();
  const qLen = lowerQuery.length;
  const out: Array<{ text: string; match: boolean }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    const idx = lowerText.indexOf(lowerQuery, cursor);
    if (idx === -1) {
      out.push({ text: text.slice(cursor), match: false });
      break;
    }
    if (idx > cursor) {
      out.push({ text: text.slice(cursor, idx), match: false });
    }
    out.push({ text: text.slice(idx, idx + qLen), match: true });
    cursor = idx + qLen;
  }
  return out.length > 0 ? out : [{ text, match: false }];
}

function replaceLiteralCaseInsensitive(
  text: string,
  findText: string,
  replaceText: string,
): { nextText: string; count: number } {
  if (!findText) {
    return { nextText: text, count: 0 };
  }
  const lowerText = text.toLowerCase();
  const lowerFind = findText.toLowerCase();
  const findLen = findText.length;
  let cursor = 0;
  let count = 0;
  let out = '';
  while (cursor < text.length) {
    const idx = lowerText.indexOf(lowerFind, cursor);
    if (idx === -1) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, idx) + replaceText;
    count += 1;
    cursor = idx + findLen;
  }
  if (count === 0 || out === text) {
    return { nextText: text, count: 0 };
  }
  return { nextText: out, count };
}

export function buildSingleCueReplaceUpdate<T extends SubtitleListCueLike>(
  cue: T,
  findText: string,
  replaceText: string,
): { update: SubtitleCueUpdatePatch; replacementCount: number } | null {
  const { nextText, count } = replaceLiteralCaseInsensitive(cue.text, findText, replaceText);
  if (count === 0) return null;
  return {
    update: {
      cueId: realCueId(cue.id),
      index: cue.index,
      text: nextText,
    },
    replacementCount: count,
  };
}

export function buildReplaceUpdates<T extends SubtitleListCueLike>(
  cues: readonly T[],
  findText: string,
  replaceText: string,
): {
  updates: SubtitleCueUpdatePatch[];
  matchedCues: number;
  replacementCount: number;
} {
  if (!findText) {
    return { updates: [], matchedCues: 0, replacementCount: 0 };
  }
  const updates: SubtitleCueUpdatePatch[] = [];
  let matchedCues = 0;
  let replacementCount = 0;
  for (const cue of cues) {
    const res = buildSingleCueReplaceUpdate(cue, findText, replaceText);
    if (!res) continue;
    matchedCues += 1;
    replacementCount += res.replacementCount;
    updates.push(res.update);
  }
  return { updates, matchedCues, replacementCount };
}

export function buildTimeShiftUpdates<T extends SubtitleListCueLike>(
  cues: readonly T[],
  deltaMs: number,
  minDurationMs = 100,
): {
  updates: SubtitleCueUpdatePatch[];
  shiftedCount: number;
} {
  const roundedDelta = Number.isFinite(deltaMs) ? Math.round(deltaMs) : 0;
  if (roundedDelta === 0 || cues.length === 0) {
    return { updates: [], shiftedCount: 0 };
  }
  const safeMinDur = Math.max(20, Math.round(minDurationMs));
  const updates: SubtitleCueUpdatePatch[] = [];
  for (const cue of cues) {
    const nextStart = Math.max(0, Math.round(cue.startMs + roundedDelta));
    const nextEnd = Math.max(nextStart + safeMinDur, Math.round(cue.endMs + roundedDelta));
    if (nextStart !== cue.startMs || nextEnd !== cue.endMs) {
      updates.push({
        cueId: realCueId(cue.id),
        index: cue.index,
        startMs: nextStart,
        endMs: nextEnd,
      });
    }
  }
  return { updates, shiftedCount: updates.length };
}

const CJK_OR_FULLWIDTH_END_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]$/;
const CJK_OR_FULLWIDTH_START_RE = /^[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

export type CueSplitAtCaretPlan =
  | { kind: 'split'; leftText: string; rightText: string; splitMs: number }
  | { kind: 'commit_only' }
  | { kind: 'too_short' };

export function planCueSplitAtCaret(
  text: string,
  startMs: number,
  endMs: number,
  selectionStart: number,
  selectionEnd: number,
  minHalfMs: number,
): CueSplitAtCaretPlan {
  const selStart = Math.max(0, Math.min(text.length, Math.round(selectionStart)));
  const selEnd = Math.max(selStart, Math.min(text.length, Math.round(selectionEnd)));
  const leftText = text.slice(0, selStart).trim();
  const rightText = text.slice(selEnd).trim();
  if (!leftText || !rightText) {
    return { kind: 'commit_only' };
  }

  const safeMinHalf = Math.max(20, Math.round(minHalfMs));
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs < safeMinHalf * 2) {
    return { kind: 'too_short' };
  }

  const leftCount = [...leftText.replace(/\s+/g, '')].length || [...leftText].length;
  const rightCount = [...rightText.replace(/\s+/g, '')].length || [...rightText].length;
  const ratio = leftCount / Math.max(1, leftCount + rightCount);
  const rawSplitMs = Math.round(startMs + (endMs - startMs) * ratio);
  const splitMs = Math.max(startMs + safeMinHalf, Math.min(endMs - safeMinHalf, rawSplitMs));
  return { kind: 'split', leftText, rightText, splitMs };
}

export function joinCueTexts(
  leftText: string,
  rightText: string,
): {
  mergedText: string;
  joinCaretForBackward: number;
  joinCaretForForward: number;
} {
  const a = leftText.trim();
  const b = rightText.trim();
  if (!a && !b) {
    return { mergedText: '', joinCaretForBackward: 0, joinCaretForForward: 0 };
  }
  if (!a) {
    return { mergedText: b, joinCaretForBackward: 0, joinCaretForForward: 0 };
  }
  if (!b) {
    return { mergedText: a, joinCaretForBackward: a.length, joinCaretForForward: a.length };
  }
  const sep = CJK_OR_FULLWIDTH_END_RE.test(a) || CJK_OR_FULLWIDTH_START_RE.test(b) ? '' : ' ';
  const mergedText = `${a}${sep}${b}`;
  return {
    mergedText,
    joinCaretForBackward: a.length + sep.length,
    joinCaretForForward: a.length,
  };
}

export type CueSplitByTimePlan =
  | { kind: 'split'; leftText: string; rightText: string; splitMs: number; usedPlayhead: boolean }
  | { kind: 'too_short' };

export function planCueSplitByTime(
  text: string,
  startMs: number,
  endMs: number,
  playheadMs: number,
  minHalfMs: number,
): CueSplitByTimePlan {
  const safeMinHalf = Math.max(20, Math.round(minHalfMs));
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs < safeMinHalf * 2) {
    return { kind: 'too_short' };
  }

  const usedPlayhead =
    Number.isFinite(playheadMs) &&
    playheadMs >= startMs + safeMinHalf &&
    playheadMs <= endMs - safeMinHalf;
  const splitMs = usedPlayhead ? Math.round(playheadMs) : Math.round((startMs + endMs) / 2);

  const trimmed = text.trim() || text;
  const chars = [...trimmed];
  let leftText = trimmed;
  let rightText = trimmed;
  if (chars.length >= 2) {
    const ratio = (splitMs - startMs) / Math.max(1, endMs - startMs);
    const charIdx = Math.max(1, Math.min(chars.length - 1, Math.round(chars.length * ratio)));
    leftText = chars.slice(0, charIdx).join('').trim() || trimmed;
    rightText = chars.slice(charIdx).join('').trim() || trimmed;
  }

  return { kind: 'split', leftText, rightText, splitMs, usedPlayhead };
}

export function computeCenteredScrollTop(
  currentScrollTop: number,
  containerTop: number,
  containerHeight: number,
  rowTop: number,
  rowHeight: number,
  maxScrollTop: number,
): number {
  const safeMax = Math.max(0, Number.isFinite(maxScrollTop) ? maxScrollTop : 0);
  if (!(containerHeight > 0)) {
    return Math.max(0, Math.min(safeMax, Math.round(currentScrollTop)));
  }
  const rowCenterInContent = currentScrollTop + (rowTop - containerTop) + rowHeight / 2;
  const desired = rowCenterInContent - containerHeight / 2;
  return Math.max(0, Math.min(safeMax, Math.round(desired)));
}

export function resolveSubtitleScrollBehavior(
  currentScrollTop: number,
  targetScrollTop: number,
  containerHeight: number,
  preferred: 'auto' | 'smooth',
): 'auto' | 'smooth' {
  if (preferred === 'auto') return 'auto';
  if (Math.abs(targetScrollTop - currentScrollTop) > Math.max(1, containerHeight) * 1.5) {
    return 'auto';
  }
  return 'smooth';
}

export const SUBTITLE_VIRTUALIZE_THRESHOLD = 40;
export const SUBTITLE_ROW_ESTIMATED_HEIGHT = 68;
export const SUBTITLE_ROW_GAP = 6;
export const SUBTITLE_VIRTUAL_OVERSCAN = 8;

export interface VirtualRowMetrics {
  offsets: Float64Array;
  heights: Float64Array;
  totalHeight: number;
}

export interface VirtualWindowRange {
  startIdx: number;
  endIdx: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
}

export function computeVirtualRowMetrics(
  cueIds: readonly string[],
  measuredHeights: ReadonlyMap<string, number>,
  estimatedHeight = SUBTITLE_ROW_ESTIMATED_HEIGHT,
  gap = SUBTITLE_ROW_GAP,
): VirtualRowMetrics {
  const n = cueIds.length;
  const offsets = new Float64Array(n);
  const heights = new Float64Array(n);
  const safeEst = Number.isFinite(estimatedHeight) && estimatedHeight > 0
    ? estimatedHeight
    : SUBTITLE_ROW_ESTIMATED_HEIGHT;
  const safeGap = Number.isFinite(gap) && gap >= 0 ? gap : SUBTITLE_ROW_GAP;

  for (let i = 0; i < n; i += 1) {
    const measured = measuredHeights.get(cueIds[i]!);
    const h = typeof measured === 'number' && Number.isFinite(measured) && measured > 0
      ? measured
      : safeEst;
    heights[i] = h;
    offsets[i] = i === 0 ? 0 : offsets[i - 1]! + heights[i - 1]! + safeGap;
  }

  const totalHeight = n === 0 ? 0 : offsets[n - 1]! + heights[n - 1]!;
  return { offsets, heights, totalHeight };
}

export function computeVirtualWindow(
  offsets: Float64Array,
  heights: Float64Array,
  totalHeight: number,
  scrollTopInList: number,
  viewportHeight: number,
  overscan = SUBTITLE_VIRTUAL_OVERSCAN,
): VirtualWindowRange {
  const n = offsets.length;
  if (n === 0) {
    return { startIdx: 0, endIdx: -1, topSpacerPx: 0, bottomSpacerPx: 0 };
  }

  const viewTop = Math.max(0, Number.isFinite(scrollTopInList) ? scrollTopInList : 0);
  const viewBottom = viewTop + Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 600);
  const safeOverscan = Math.max(0, Math.round(overscan));

  let lo = 0;
  let hi = n - 1;
  let firstVisible = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid]! + heights[mid]! >= viewTop) {
      firstVisible = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  lo = firstVisible;
  hi = n - 1;
  let lastVisible = firstVisible;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid]! <= viewBottom) {
      lastVisible = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const startIdx = Math.max(0, firstVisible - safeOverscan);
  const endIdx = Math.min(n - 1, lastVisible + safeOverscan);
  const topSpacerPx = startIdx > 0 ? offsets[startIdx]! : 0;
  const bottomSpacerPx =
    endIdx + 1 < n ? Math.max(0, totalHeight - (offsets[endIdx]! + heights[endIdx]!)) : 0;

  return { startIdx, endIdx, topSpacerPx, bottomSpacerPx };
}

export function computeVirtualCenteredScrollTop(
  listOffsetTop: number,
  rowOffsetInList: number,
  rowHeight: number,
  containerHeight: number,
  maxScrollTop: number,
): number {
  if (!(containerHeight > 0)) return 0;
  const safeListOffset = Number.isFinite(listOffsetTop) ? listOffsetTop : 0;
  const safeRowOffset = Number.isFinite(rowOffsetInList) ? rowOffsetInList : 0;
  const safeRowHeight = Number.isFinite(rowHeight) ? rowHeight : 0;
  const safeMax = Math.max(0, Number.isFinite(maxScrollTop) ? maxScrollTop : 0);
  const desired = safeListOffset + safeRowOffset + safeRowHeight / 2 - containerHeight / 2;
  return Math.max(0, Math.min(safeMax, Math.round(desired)));
}
