import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type {
  MulticamSyncAlignedItem,
  MulticamSyncMethod,
  MulticamSyncResult,
  ScriptRoughCutPlan,
  ScriptRoughCutSegment,
} from '../../core/contracts';
import { normalizeTimelineDoc, trackKindOf } from '../../core/schema';
import type {
  ProjectDoc,
  SourceClockMetadata,
  TimelineDoc,
  TimelineItem,
  TimelineItemKind,
  TranscriptWord,
} from '../../core/types';
import { probeHwPolicy } from '../../platform/index';
import {
  isRecord,
  resolveItemByIdOrPrefix,
  resolveTrackId,
  trackAppendFrame,
} from '../authoringHelpers';
import { assertTrackKindCompatible, assertTrackUnlocked } from './trackHandlers';

// ── Audio Cross-Correlation Helpers for Multicam Sync ────────────────────────

async function extractMonoPcmForSync(
  ffmpegPath: string,
  srcPath: string,
  startSec: number,
  durationSec: number,
  sampleRate: number,
): Promise<Float32Array> {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    ...(startSec > 0 ? ['-ss', startSec.toFixed(4)] : []),
    '-t',
    durationSec.toFixed(4),
    '-i',
    srcPath,
    '-vn',
    '-sn',
    '-dn',
    '-ac',
    '1',
    '-ar',
    String(sampleRate),
    '-f',
    'f32le',
    '-acodec',
    'pcm_f32le',
    'pipe:1',
  ];

  const rawBuf = await new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    proc.stdout.on('data', (c: Buffer) => chunks.push(c));
    proc.stderr.on('data', (c: Buffer) => {
      if (errChunks.reduce((s, b) => s + b.length, 0) < 4096) errChunks.push(c);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      const merged = Buffer.concat(chunks);
      if (code !== 0 && merged.length === 0) {
        reject(new Error(`提取多机位同步音频失败 (${code}): ${Buffer.concat(errChunks).toString('utf8')}`));
        return;
      }
      resolve(merged);
    });
  });

  const count = Math.floor(rawBuf.length / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = rawBuf.readFloatLE(i * 4);
  }
  return out;
}

function radix2Fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      const ti = im[i]!;
      re[i] = re[j]!;
      im[i] = im[j]!;
      re[j] = tr;
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((2 * Math.PI) / len) * (inverse ? 1 : -1);
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j]!;
        const uIm = im[i + j]!;
        const vIdx = i + j + half;
        const vRe = re[vIdx]! * wRe - im[vIdx]! * wIm;
        const vIm = re[vIdx]! * wIm + im[vIdx]! * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[vIdx] = uRe - vRe;
        im[vIdx] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    for (let i = 0; i < n; i += 1) {
      re[i] = re[i]! / n;
      im[i] = im[i]! / n;
    }
  }
}

export function computeNormalizedCrossCorrelationLag(
  refSignal: Float32Array,
  targetSignal: Float32Array,
  maxLagSamples: number,
): { lagSamples: number; confidence: number } {
  const lenA = refSignal.length;
  const lenB = targetSignal.length;
  if (lenA === 0 || lenB === 0) {
    return { lagSamples: 0, confidence: 0 };
  }

  let meanA = 0;
  for (let i = 0; i < lenA; i += 1) meanA += refSignal[i]!;
  meanA /= lenA;

  let meanB = 0;
  for (let i = 0; i < lenB; i += 1) meanB += targetSignal[i]!;
  meanB /= lenB;

  let fftSize = 1;
  while (fftSize < lenA + lenB) fftSize <<= 1;

  const aRe = new Float64Array(fftSize);
  const aIm = new Float64Array(fftSize);
  const bRe = new Float64Array(fftSize);
  const bIm = new Float64Array(fftSize);

  const prefixSqA = new Float64Array(lenA + 1);
  const prefixSqB = new Float64Array(lenB + 1);

  for (let i = 0; i < lenA; i += 1) {
    const v = refSignal[i]! - meanA;
    aRe[i] = v;
    prefixSqA[i + 1] = prefixSqA[i]! + v * v;
  }
  for (let i = 0; i < lenB; i += 1) {
    const v = targetSignal[i]! - meanB;
    bRe[i] = v;
    prefixSqB[i + 1] = prefixSqB[i]! + v * v;
  }

  radix2Fft(aRe, aIm, false);
  radix2Fft(bRe, bIm, false);

  const cRe = new Float64Array(fftSize);
  const cIm = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i += 1) {
    // A * conj(B) => IFFT[k] = sum_n a[n] * b[n - k]
    cRe[i] = aRe[i]! * bRe[i]! + aIm[i]! * bIm[i]!;
    cIm[i] = aIm[i]! * bRe[i]! - aRe[i]! * bIm[i]!;
  }
  radix2Fft(cRe, cIm, true);

  const minLag = Math.max(-(lenB - 1), -Math.abs(maxLagSamples));
  const maxLag = Math.min(lenA - 1, Math.abs(maxLagSamples));
  const minOverlap = Math.max(16, Math.floor(Math.min(lenA, lenB) * 0.1));

  let bestLag = 0;
  let bestNcc = -1;

  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const startA = Math.max(0, lag);
    const endA = Math.min(lenA, lenB + lag);
    const overlap = endA - startA;
    if (overlap < minOverlap) continue;
    const startB = startA - lag;
    const endB = startB + overlap;

    const eA = prefixSqA[endA]! - prefixSqA[startA]!;
    const eB = prefixSqB[endB]! - prefixSqB[startB]!;
    const denom = Math.sqrt(eA * eB);
    if (denom <= 1e-9) continue;

    const idx = lag >= 0 ? lag : fftSize + lag;
    const ncc = cRe[idx]! / denom;
    if (ncc > bestNcc) {
      bestNcc = ncc;
      bestLag = lag;
    }
  }

  return {
    lagSamples: bestLag,
    confidence: Math.max(0, Math.min(1, bestNcc)),
  };
}

// ── Script-Mapped Rough Cut Matcher ──────────────────────────────────────────

function normalizeScriptMatchText(raw: string): string {
  return raw
    .replace(/^\s*(?:\d+[.)、:：]|[-*•]|\[[^\]]+\]|【[^】]+】)\s*/u, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function buildCharBigrams(norm: string): Map<string, number> {
  const map = new Map<string, number>();
  if (!norm) return map;
  if (norm.length === 1) {
    map.set(norm, 1);
    return map;
  }
  for (let i = 0; i < norm.length - 1; i += 1) {
    const bg = norm.slice(i, i + 2);
    map.set(bg, (map.get(bg) ?? 0) + 1);
  }
  return map;
}

function computeTextMatchScore(queryRaw: string, candidateRaw: string): number {
  const qNorm = normalizeScriptMatchText(queryRaw);
  const cNorm = normalizeScriptMatchText(candidateRaw);
  if (!qNorm || !cNorm) return 0;

  if (qNorm === cNorm) return 1;
  if (qNorm.length >= 3 && (cNorm.includes(qNorm) || qNorm.includes(cNorm))) {
    const ratio = Math.min(qNorm.length, cNorm.length) / Math.max(qNorm.length, cNorm.length);
    return Math.max(0.75, 0.72 + 0.28 * ratio);
  }

  const qBg = buildCharBigrams(qNorm);
  const cBg = buildCharBigrams(cNorm);
  let overlapBg = 0;
  let totalQ = 0;
  let totalC = 0;
  for (const cnt of qBg.values()) totalQ += cnt;
  for (const cnt of cBg.values()) totalC += cnt;
  for (const [bg, cnt] of qBg.entries()) {
    const cCnt = cBg.get(bg);
    if (cCnt) overlapBg += Math.min(cnt, cCnt);
  }
  const dice = totalQ + totalC > 0 ? (2 * overlapBg) / (totalQ + totalC) : 0;

  // Character/token recall for short Chinese/English phrases
  const qChars = new Set([...qNorm]);
  const cChars = new Set([...cNorm]);
  let charHits = 0;
  for (const ch of qChars) {
    if (cChars.has(ch)) charHits += 1;
  }
  const recall = qChars.size > 0 ? charHits / qChars.size : 0;

  return Math.min(1, 0.65 * dice + 0.35 * recall);
}

interface CandidateTranscriptSpan {
  matchedItemId?: string;
  matchedAssetId?: string;
  trackId?: string;
  srcInFrame: number;
  srcOutFrame: number;
  durationInFrames: number;
  text: string;
}

function collectCandidateTranscriptSpans(
  doc: ProjectDoc,
  timeline: TimelineDoc,
): CandidateTranscriptSpan[] {
  const fps = Math.max(1, timeline.fps || 30);
  const candidates: CandidateTranscriptSpan[] = [];

  const pushWordsSpans = (
    words: readonly TranscriptWord[],
    meta: { matchedItemId?: string; matchedAssetId?: string; trackId?: string; maxFrames: number },
  ) => {
    const active = words.filter((w) => !w.deleted && w.text.trim());
    if (!active.length) return;

    // 1. Phrase chunks split by pause/punctuation
    const phrases: TranscriptWord[][] = [];
    let cur: TranscriptWord[] = [];
    for (const w of active) {
      const prev = cur[cur.length - 1];
      if (prev && (w.start - prev.end >= 500 || cur.length >= 24)) {
        phrases.push(cur);
        cur = [];
      }
      cur.push(w);
      if (/[。！？；.!?;]$/.test(w.text.trim()) && cur.length >= 2) {
        phrases.push(cur);
        cur = [];
      }
    }
    if (cur.length) phrases.push(cur);

    for (const ph of phrases) {
      const startMs = ph[0]!.start;
      const endMs = Math.max(startMs + 80, ph[ph.length - 1]!.end);
      const srcIn = Math.max(0, Math.round((startMs / 1000) * fps));
      const srcOut = Math.max(srcIn + 1, Math.min(meta.maxFrames, Math.round((endMs / 1000) * fps)));
      candidates.push({
        ...(meta.matchedItemId ? { matchedItemId: meta.matchedItemId } : {}),
        ...(meta.matchedAssetId ? { matchedAssetId: meta.matchedAssetId } : {}),
        ...(meta.trackId ? { trackId: meta.trackId } : {}),
        srcInFrame: srcIn,
        srcOutFrame: srcOut,
        durationInFrames: Math.max(1, srcOut - srcIn),
        text: ph.map((w) => w.text).join(' ').trim(),
      });
    }

    // 2. Sliding word windows inside active transcript for fine sub-phrase matching
    const winSizes = [3, 6, 10];
    for (const win of winSizes) {
      if (active.length <= win) continue;
      for (let i = 0; i <= active.length - win; i += Math.max(1, Math.floor(win / 2))) {
        const slice = active.slice(i, i + win);
        const startMs = slice[0]!.start;
        const endMs = Math.max(startMs + 80, slice[slice.length - 1]!.end);
        const srcIn = Math.max(0, Math.round((startMs / 1000) * fps));
        const srcOut = Math.max(srcIn + 1, Math.min(meta.maxFrames, Math.round((endMs / 1000) * fps)));
        candidates.push({
          ...(meta.matchedItemId ? { matchedItemId: meta.matchedItemId } : {}),
          ...(meta.matchedAssetId ? { matchedAssetId: meta.matchedAssetId } : {}),
          ...(meta.trackId ? { trackId: meta.trackId } : {}),
          srcInFrame: srcIn,
          srcOutFrame: srcOut,
          durationInFrames: Math.max(1, srcOut - srcIn),
          text: slice.map((w) => w.text).join(' ').trim(),
        });
      }
    }
  };

  for (const item of Object.values(timeline.items)) {
    if (!Array.isArray(item.transcript) || item.transcript.length === 0) continue;
    const maxFrames = item.sourceDurationInFrames ?? Math.max(1, (item.srcInFrame ?? 0) + item.durationInFrames);
    pushWordsSpans(item.transcript, {
      matchedItemId: item.id,
      matchedAssetId: item.sourceAssetId,
      trackId: item.track,
      maxFrames,
    });
  }

  for (const asset of Object.values(doc.media)) {
    if (Array.isArray(asset.transcript) && asset.transcript.length > 0) {
      pushWordsSpans(asset.transcript, {
        matchedAssetId: asset.id,
        maxFrames: Math.max(1, asset.durationInFrames),
      });
    }
  }

  return candidates;
}

export function buildScriptRoughCutPlanFromDoc(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  rawLines: readonly string[],
  targetTrackId: string,
): ScriptRoughCutPlan {
  const fps = Math.max(1, timeline.fps || 30);
  const transcriptSpans = collectCandidateTranscriptSpans(doc, timeline);
  const assets = Object.values(doc.media).filter(
    (a) => a.kind === 'video' || a.kind === 'audio' || a.kind === 'image' || a.kind === 'gif' || a.kind === 'svg',
  );
  const items = Object.values(timeline.items).filter(
    (it) => Boolean(it.src) && (it.kind === 'video' || it.kind === 'audio' || it.kind === 'image' || it.kind === 'gif' || it.kind === 'svg'),
  );

  const segments: ScriptRoughCutSegment[] = [];
  const unmatchedLines: string[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!.trim();
    if (!line) continue;

    let bestSeg: ScriptRoughCutSegment | null = null;
    let bestScore = 0;

    for (const span of transcriptSpans) {
      const score = computeTextMatchScore(line, span.text);
      if (score > bestScore) {
        bestScore = score;
        bestSeg = {
          segmentIndex: i,
          scriptText: line,
          ...(span.matchedItemId ? { matchedItemId: span.matchedItemId } : {}),
          ...(span.matchedAssetId ? { matchedAssetId: span.matchedAssetId } : {}),
          ...(span.trackId ? { trackId: span.trackId } : {}),
          srcInFrame: span.srcInFrame,
          srcOutFrame: span.srcOutFrame,
          durationInFrames: span.durationInFrames,
          score: Number(score.toFixed(4)),
          matchedText: span.text,
        };
      }
    }

    if (bestScore < 0.24) {
      for (const asset of assets) {
        const label = [asset.name, asset.sourceFilename].filter(Boolean).join(' ');
        const score = computeTextMatchScore(line, label);
        if (score > bestScore) {
          bestScore = score;
          const dur = Math.max(1, asset.durationInFrames || Math.round(3 * fps));
          bestSeg = {
            segmentIndex: i,
            scriptText: line,
            matchedAssetId: asset.id,
            srcInFrame: 0,
            srcOutFrame: dur,
            durationInFrames: dur,
            score: Number(score.toFixed(4)),
            matchedText: asset.name,
          };
        }
      }

      for (const item of items) {
        const label = [item.name, item.sourceFilename].filter(Boolean).join(' ');
        const score = computeTextMatchScore(line, label);
        if (score > bestScore) {
          bestScore = score;
          const srcIn = item.srcInFrame ?? 0;
          const dur = Math.max(1, item.durationInFrames);
          bestSeg = {
            segmentIndex: i,
            scriptText: line,
            matchedItemId: item.id,
            ...(item.sourceAssetId ? { matchedAssetId: item.sourceAssetId } : {}),
            trackId: item.track,
            srcInFrame: srcIn,
            srcOutFrame: srcIn + dur,
            durationInFrames: dur,
            score: Number(score.toFixed(4)),
            matchedText: item.name,
          };
        }
      }
    }

    if (bestSeg && bestScore >= 0.24) {
      segments.push(bestSeg);
    } else {
      unmatchedLines.push(line);
    }
  }

  return {
    projectId: doc.id,
    timelineId: timeline.id,
    targetTrackId,
    fps,
    segments,
    unmatchedLines,
    totalDurationInFrames: segments.reduce((sum, s) => sum + s.durationInFrames, 0),
  };
}

// ── Multicam & Script Rough-Cut Handlers ─────────────────────────────────────

export async function handleSyncMulticam(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
  applyOffsets: boolean,
): Promise<MulticamSyncResult> {
  const rawIds = Array.isArray(args.itemIds)
    ? args.itemIds.map((x) => String(x).trim()).filter(Boolean)
    : [];
  if (rawIds.length < 2) {
    throw new Error('sync_multicam 至少需要 2 个片段 ID (itemIds)。');
  }

  const items: TimelineItem[] = [];
  const seen = new Set<string>();
  for (const id of rawIds) {
    const item = resolveItemByIdOrPrefix(timeline, id);
    if (!seen.has(item.id)) {
      seen.add(item.id);
      items.push(item);
    }
  }
  if (items.length < 2) {
    throw new Error('sync_multicam 至少需要 2 个不重复的片段。');
  }

  const refItem =
    typeof args.referenceItemId === 'string' && args.referenceItemId.trim()
      ? resolveItemByIdOrPrefix(timeline, args.referenceItemId)
      : items[0]!;
  if (!seen.has(refItem.id)) {
    items.unshift(refItem);
    seen.add(refItem.id);
  }

  const requestedMethod = (typeof args.method === 'string' ? args.method : 'auto') as MulticamSyncMethod;
  const fps = Math.max(1, timeline.fps || 30);

  const readClock = (
    item: TimelineItem,
    kind: 'sourceTimecode' | 'captureClock',
  ): SourceClockMetadata | undefined => {
    const asset = item.sourceAssetId ? doc.media[item.sourceAssetId] : undefined;
    const fromAsset = asset?.[kind];
    if (fromAsset && Number.isFinite(fromAsset.frameCount) && fromAsset.frameRate?.numerator > 0 && fromAsset.frameRate?.denominator > 0) {
      return fromAsset;
    }
    const fromProps = isRecord(item.props?.[kind]) ? (item.props?.[kind] as unknown as SourceClockMetadata) : undefined;
    if (fromProps && Number.isFinite(fromProps.frameCount) && fromProps.frameRate?.numerator > 0 && fromProps.frameRate?.denominator > 0) {
      return fromProps;
    }
    return undefined;
  };

  const clockToSec = (item: TimelineItem, clock: SourceClockMetadata): number => {
    const baseSec = clock.frameCount * (clock.frameRate.denominator / clock.frameRate.numerator);
    const inSec = (item.srcInFrame ?? 0) / fps;
    return baseSec + inSec;
  };

  let resolvedMethod: 'source-timecode' | 'capture-clock' | 'audio';
  if (requestedMethod === 'source-timecode' || requestedMethod === 'capture-clock' || requestedMethod === 'audio') {
    resolvedMethod = requestedMethod;
  } else {
    const allHaveTc = items.every((it) => Boolean(readClock(it, 'sourceTimecode')));
    const allHaveCapture = items.every((it) => Boolean(readClock(it, 'captureClock')));
    resolvedMethod = allHaveTc ? 'source-timecode' : allHaveCapture ? 'capture-clock' : 'audio';
  }

  const rawAligned: Array<{
    item: TimelineItem;
    lagSeconds: number;
    rawStartFrame: number;
    confidence: number;
    method: 'source-timecode' | 'capture-clock' | 'audio';
  }> = [];

  if (resolvedMethod === 'source-timecode' || resolvedMethod === 'capture-clock') {
    const clockKey = resolvedMethod === 'source-timecode' ? 'sourceTimecode' : 'captureClock';
    const refClock = readClock(refItem, clockKey);
    if (!refClock) {
      throw new Error(`参考片段 "${refItem.id}" 缺少 ${resolvedMethod} 元数据。`);
    }
    const refClockSec = clockToSec(refItem, refClock);

    for (const item of items) {
      if (item.id === refItem.id) {
        rawAligned.push({
          item,
          lagSeconds: 0,
          rawStartFrame: refItem.startFrame,
          confidence: 1,
          method: resolvedMethod,
        });
        continue;
      }
      const clk = readClock(item, clockKey);
      if (!clk) {
        throw new Error(`片段 "${item.id}" 缺少 ${resolvedMethod} 元数据。`);
      }
      const lagSec = clockToSec(item, clk) - refClockSec;
      rawAligned.push({
        item,
        lagSeconds: lagSec,
        rawStartFrame: Math.round(refItem.startFrame + lagSec * fps),
        confidence: 1,
        method: resolvedMethod,
      });
    }
  } else {
    // Audio cross-correlation
    const maxLagSec = Math.max(0.5, Math.min(120, typeof args.maxLagSec === 'number' && Number.isFinite(args.maxLagSec) ? args.maxLagSec : 15));
    const sampleRate = 8000;
    const hw = await probeHwPolicy();
    const pcmByItemId = new Map<string, Float32Array>();

    for (const item of items) {
      const asset = item.sourceAssetId ? doc.media[item.sourceAssetId] : undefined;
      const srcPath = asset?.src ?? item.src;
      if (!srcPath || !existsSync(srcPath)) {
        throw new Error(`片段 "${item.id}" 的媒体文件不存在，无法进行音频波形同步。`);
      }
      const startSec = Math.max(0, (item.srcInFrame ?? 0) / fps);
      const durSec = Math.max(0.5, Math.min(90, item.durationInFrames / fps));
      const pcm = await extractMonoPcmForSync(hw.ffmpegPath, srcPath, startSec, durSec, sampleRate);
      if (pcm.length === 0) {
        throw new Error(`片段 "${item.id}" 未检测到有效音频波形，无法进行音频同步。`);
      }
      pcmByItemId.set(item.id, pcm);
    }

    const refPcm = pcmByItemId.get(refItem.id)!;
    const maxLagSamples = Math.max(1, Math.round(maxLagSec * sampleRate));

    for (const item of items) {
      if (item.id === refItem.id) {
        rawAligned.push({
          item,
          lagSeconds: 0,
          rawStartFrame: refItem.startFrame,
          confidence: 1,
          method: 'audio',
        });
        continue;
      }
      const targetPcm = pcmByItemId.get(item.id)!;
      const { lagSamples, confidence } = computeNormalizedCrossCorrelationLag(
        refPcm,
        targetPcm,
        maxLagSamples,
      );
      const lagSec = lagSamples / sampleRate;
      rawAligned.push({
        item,
        lagSeconds: lagSec,
        rawStartFrame: Math.round(refItem.startFrame + lagSec * fps),
        confidence,
        method: 'audio',
      });
    }
  }

  const minRawStart = Math.min(...rawAligned.map((entry) => entry.rawStartFrame));
  const shiftNonNeg = minRawStart < 0 ? -minRawStart : 0;

  const alignedItems: MulticamSyncAlignedItem[] = rawAligned.map((entry) => {
    const alignedStartFrame = entry.rawStartFrame + shiftNonNeg;
    const previousStartFrame = entry.item.startFrame;
    return {
      itemId: entry.item.id,
      trackId: entry.item.track,
      offsetFrames: alignedStartFrame - previousStartFrame,
      lagSeconds: Number(((alignedStartFrame - refItem.startFrame - shiftNonNeg) / fps).toFixed(4)),
      confidence: Number(entry.confidence.toFixed(4)),
      method: entry.method,
      previousStartFrame,
      alignedStartFrame,
    };
  });

  if (applyOffsets) {
    for (const aligned of alignedItems) {
      const item = timeline.items[aligned.itemId];
      if (!item) continue;
      if (item.startFrame !== aligned.alignedStartFrame) {
        assertTrackUnlocked(timeline, item.track);
        item.startFrame = aligned.alignedStartFrame;
      }
      if (typeof args.multicamGroupId === 'string' && args.multicamGroupId.trim()) {
        item.multicamGroupId = args.multicamGroupId.trim();
      }
    }
    doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
  }

  return {
    ok: true,
    projectId: doc.id,
    timelineId: timeline.id,
    referenceItemId: refItem.id,
    method: resolvedMethod,
    alignedItems,
    applied: applyOffsets,
    message: applyOffsets
      ? `已按 ${resolvedMethod} 对齐 ${alignedItems.length} 个机位片段`
      : `已完成 ${resolvedMethod} 同步偏移预演（未写入时间轴）`,
  };
}

export function handleApplyScriptRoughCut(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
  apply: boolean,
): {
  ok: boolean;
  applied: boolean;
  plan: ScriptRoughCutPlan;
  createdItemIds?: string[];
  items?: TimelineItem[];
} {
  const fps = Math.max(1, timeline.fps || 30);
  const providedPlan = isRecord(args.plan) ? (args.plan as unknown as ScriptRoughCutPlan) : null;
  const rawTargetTrack =
    args.targetTrackId !== undefined
      ? String(args.targetTrackId)
      : args.trackId !== undefined
        ? String(args.trackId)
        : args.track !== undefined
          ? String(args.track)
          : providedPlan && providedPlan.targetTrackId !== undefined
            ? String(providedPlan.targetTrackId)
            : (timeline.interaction?.mainTrackId ?? 'V1');

  // R1.6: strictly resolve existing track, never auto-create
  const targetTrackId = resolveTrackId(timeline, rawTargetTrack);

  let plan: ScriptRoughCutPlan;
  if (providedPlan && Array.isArray(providedPlan.segments)) {
    plan = {
      projectId: doc.id,
      timelineId: timeline.id,
      targetTrackId,
      fps,
      segments: providedPlan.segments.map((seg, idx) => ({
        ...seg,
        segmentIndex: typeof seg.segmentIndex === 'number' ? seg.segmentIndex : idx,
        srcInFrame: Math.max(0, Math.round(seg.srcInFrame || 0)),
        srcOutFrame: Math.max(1, Math.round(seg.srcOutFrame || Math.max(1, seg.durationInFrames || 1))),
        durationInFrames: Math.max(1, Math.round(seg.durationInFrames || 1)),
      })),
      unmatchedLines: Array.isArray(providedPlan.unmatchedLines)
        ? providedPlan.unmatchedLines.map(String)
        : [],
      totalDurationInFrames: 0,
    };
    plan.totalDurationInFrames = plan.segments.reduce((s, seg) => s + seg.durationInFrames, 0);
  } else {
    const rawLines = Array.isArray(args.lines)
      ? args.lines.map((l) => String(l).trim()).filter(Boolean)
      : String(args.scriptText ?? args.script ?? '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
    if (rawLines.length === 0) {
      throw new Error('apply_script_rough_cut 需要非空 scriptText / lines 或 plan。');
    }
    plan = buildScriptRoughCutPlanFromDoc(doc, timeline, rawLines, targetTrackId);
  }

  if (!apply) {
    return { ok: true, applied: false, plan };
  }

  assertTrackUnlocked(timeline, targetTrackId);

  if (args.replaceTrack === true) {
    for (const [id, item] of Object.entries(timeline.items)) {
      if (item.track === targetTrackId) {
        delete timeline.items[id];
      }
    }
    for (const [trId, tr] of Object.entries(timeline.transitions)) {
      if (tr.trackId === targetTrackId) {
        delete timeline.transitions[trId];
      }
    }
  }

  let cursor =
    typeof args.startFrame === 'number' && Number.isFinite(args.startFrame)
      ? Math.max(0, Math.round(args.startFrame))
      : trackAppendFrame(timeline, targetTrackId);

  const createdItems: TimelineItem[] = [];
  for (const seg of plan.segments) {
    const sourceItem = seg.matchedItemId ? timeline.items[seg.matchedItemId] : undefined;
    const asset =
      (seg.matchedAssetId ? doc.media[seg.matchedAssetId] : undefined) ??
      (sourceItem?.sourceAssetId ? doc.media[sourceItem.sourceAssetId] : undefined);

    const src = asset?.src ?? sourceItem?.src;
    if (!src) continue;

    const targetKind: TimelineItemKind =
      trackKindOf(timeline, targetTrackId) === 'audio'
        ? 'audio'
        : asset?.kind === 'video' || asset?.kind === 'image' || asset?.kind === 'gif' || asset?.kind === 'svg' || asset?.kind === 'audio'
          ? asset.kind
          : sourceItem?.kind ?? 'video';
    assertTrackKindCompatible(timeline, targetTrackId, targetKind);

    const srcDur = asset?.durationInFrames ?? sourceItem?.sourceDurationInFrames ?? Math.max(1, seg.srcOutFrame);
    const clampedIn = Math.max(0, Math.min(Math.max(0, srcDur - 1), Math.round(seg.srcInFrame)));
    const dur = Math.max(1, Math.round(seg.durationInFrames));
    const allWords = sourceItem?.transcript ?? asset?.transcript;
    const startMs = (clampedIn / fps) * 1000;
    const endMs = ((clampedIn + dur) / fps) * 1000;
    const slicedWords = Array.isArray(allWords)
      ? allWords.filter((w) => !w.deleted && w.end > startMs && w.start < endMs)
      : undefined;

    const newId = `item-${randomUUID().slice(0, 8)}`;
    const newItem: TimelineItem = {
      id: newId,
      track: targetTrackId,
      startFrame: cursor,
      durationInFrames: dur,
      name: seg.scriptText.slice(0, 28) || asset?.name || sourceItem?.name || targetKind,
      kind: targetKind,
      src,
      ...(asset
        ? {
            sourceAssetId: asset.id,
            sourceFilename: asset.sourceFilename,
            originalFilePath: asset.originalFilePath,
          }
        : sourceItem
          ? {
              ...(sourceItem.sourceAssetId ? { sourceAssetId: sourceItem.sourceAssetId } : {}),
              ...(sourceItem.sourceFilename ? { sourceFilename: sourceItem.sourceFilename } : {}),
              ...(sourceItem.originalFilePath ? { originalFilePath: sourceItem.originalFilePath } : {}),
            }
          : {}),
      srcInFrame: clampedIn,
      sourceDurationInFrames: srcDur,
      playbackRate: 1,
      ...(asset?.width ? { width: asset.width } : sourceItem?.width ? { width: sourceItem.width } : {}),
      ...(asset?.height ? { height: asset.height } : sourceItem?.height ? { height: sourceItem.height } : {}),
      ...(slicedWords && slicedWords.length > 0 ? { transcript: slicedWords } : {}),
    };

    timeline.items[newId] = newItem;
    createdItems.push(newItem);
    cursor += dur;
  }

  doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
  return {
    ok: true,
    applied: true,
    plan,
    createdItemIds: createdItems.map((it) => it.id),
    items: createdItems,
  };
}
