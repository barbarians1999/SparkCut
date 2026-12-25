import { randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clamp } from '../core/math';
import { createAbortError, killProcessTree } from '../platform/processUtils';
import {
  AUDIO_DEFAULT_SAMPLE_RATE,
  BALANCED_VOLUME_EXPR_KF_THRESHOLD,
  DEFAULT_DUCK_ATTACK_MS,
  DEFAULT_DUCK_DB,
  DEFAULT_DUCK_RELEASE_MS,
  SPEECH_GAP_MERGE_MS,
  buildAudioCrossfadePlanMap,
  clampDuckAttackMs,
  clampDuckDb,
  clampDuckReleaseMs,
  computeAudioTimelineFingerprint,
  evaluateAudioSegmentGainAtFrame,
  evaluateSegmentFullGainAtSec,
  extractSpeechIntervals,
  hasNonLinearKeyframeEasing,
  hasPotentialClipAudio,
  mergeSpeechFrameIntervals,
  planAudioCrossfade,
  planAudioMix as planAudioMixCore,
  sampleDuckGainAtSec,
  sampleKeyframesFast,
  sampleSidechainDuckGain,
  voiceIsolationMix,
  type AudioCrossfadePlan,
  type AudioMixPlan,
  type CrossfadeCurve,
  type DuckingParams,
  type ItemCrossfadeRecord,
  type PlannedAudioSegment,
} from '../core/audioMixRules';
import { FFMPEG_PRIVACY_STRIP_ARGS } from '../core/contracts';
import type { Keyframe, ProjectDoc } from '../core/types';
import { getPlatformAdapter, probeHwPolicy } from '../platform/index';

export {
  AUDIO_DEFAULT_SAMPLE_RATE,
  BALANCED_VOLUME_EXPR_KF_THRESHOLD,
  DEFAULT_DUCK_ATTACK_MS,
  DEFAULT_DUCK_DB,
  DEFAULT_DUCK_RELEASE_MS,
  SPEECH_GAP_MERGE_MS,
  buildAudioCrossfadePlanMap,
  clampDuckAttackMs,
  clampDuckDb,
  clampDuckReleaseMs,
  computeAudioTimelineFingerprint,
  evaluateAudioSegmentGainAtFrame,
  evaluateSegmentFullGainAtSec,
  extractSpeechIntervals,
  hasNonLinearKeyframeEasing,
  hasPotentialClipAudio,
  mergeSpeechFrameIntervals,
  planAudioCrossfade,
  sampleDuckGainAtSec,
  sampleKeyframesFast,
  sampleSidechainDuckGain,
  voiceIsolationMix,
  type AudioCrossfadePlan,
  type AudioMixPlan,
  type CrossfadeCurve,
  type DuckingParams,
  type ItemCrossfadeRecord,
  type PlannedAudioSegment,
};

const DEFAULT_AUDIO_MIX_TIMEOUT_MS = 180_000;
const activeProcs = new Set<ChildProcess>();

export function disposeAudioMixPlannerProcs(): void {
  for (const proc of activeProcs) {
    killProcessTree(proc);
  }
  activeProcs.clear();
}

export function planAudioMix(
  doc: ProjectDoc,
  timelineId = doc.activeTimelineId,
  opts?: {
    rangeStartFrame?: number;
    rangeEndFrame?: number;
    sampleRate?: number;
    forceMuted?: boolean;
    normalizePath?: (input: string) => string;
  },
): AudioMixPlan {
  const adapter = getPlatformAdapter();
  return planAudioMixCore(doc, timelineId, {
    ...opts,
    normalizePath: opts?.normalizePath ?? ((p) => adapter.normalizePath(p)),
  });
}

function buildAtempoFilters(rate: number): string[] {
  if (Math.abs(rate - 1) < 1e-4) return [];
  const filters: string[] = [];
  let r = rate;
  while (r > 2.0) {
    filters.push('atempo=2.0');
    r /= 2.0;
  }
  while (r < 0.5) {
    filters.push('atempo=0.5');
    r /= 0.5;
  }
  filters.push(`atempo=${r.toFixed(6)}`);
  return filters;
}

/**
 * Compiles volume keyframes into a balanced binary tree FFmpeg `volume` expression
 * of nesting depth <= 12 (safe for FFmpeg's `av_expr_parse` recursion limit).
 * For non-linear easings or > maxSegments intervals, pre-samples exact `sampleKeyframes()`
 * curve into piecewise-linear segments so depth stays strictly <= 12.
 */
export function compileBalancedVolumeExpr(
  keyframes: readonly Keyframe[],
  itemStartSec: number,
  fps: number,
  opts?: {
    maxSegments?: number;
    minGain?: number;
    maxGain?: number;
  },
): string {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const minGain = opts?.minGain ?? 0;
  const maxGain = opts?.maxGain ?? 2;
  const maxSegments = Math.max(2, Math.min(4096, opts?.maxSegments ?? 4096));

  if (!keyframes.length) return '1.000000';
  const sorted = [...keyframes].sort((a, b) => a.frame - b.frame);
  if (sorted.length === 1) {
    return clamp(sorted[0]!.value, minGain, maxGain).toFixed(6);
  }

  const usePreSample =
    hasNonLinearKeyframeEasing(sorted) || sorted.length - 1 > maxSegments;

  const segs: Array<{ t1: number; expr: string }> = [];

  if (!usePreSample) {
    for (let k = 0; k < sorted.length - 1; k += 1) {
      const a = sorted[k]!;
      const b = sorted[k + 1]!;
      const va = clamp(a.value, minGain, maxGain);
      const vb = clamp(b.value, minGain, maxGain);
      const t0 = itemStartSec + a.frame / safeFps;
      let t1 = itemStartSec + b.frame / safeFps;
      if (t1 <= t0) t1 = t0 + 0.0001;
      const span = Math.max(0.0001, t1 - t0);
      const dv = vb - va;
      const expr =
        Math.abs(dv) < 1e-7
          ? va.toFixed(6)
          : `${va.toFixed(6)}+(${dv.toFixed(6)})*clip((t-${t0.toFixed(5)})/${span.toFixed(5)},0,1)`;
      segs.push({ t1, expr });
    }
  } else {
    const firstFrame = sorted[0]!.frame;
    const lastFrame = sorted[sorted.length - 1]!.frame;
    const spanFrames = Math.max(0.001, lastFrame - firstFrame);
    const targetSegs = Math.min(maxSegments, Math.max(64, Math.min(2048, Math.ceil(spanFrames * 2))));
    const cursor = { idx: 0 };
    let prevF = firstFrame;
    let prevV = clamp(sampleKeyframesFast(sorted, prevF, cursor), minGain, maxGain);
    for (let i = 1; i <= targetSegs; i += 1) {
      const f = firstFrame + (spanFrames * i) / targetSegs;
      const v = clamp(sampleKeyframesFast(sorted, f, cursor), minGain, maxGain);
      const t0 = itemStartSec + prevF / safeFps;
      let t1 = itemStartSec + f / safeFps;
      if (t1 <= t0) t1 = t0 + 0.0001;
      const span = Math.max(0.0001, t1 - t0);
      const dv = v - prevV;
      const expr =
        Math.abs(dv) < 1e-7
          ? prevV.toFixed(6)
          : `${prevV.toFixed(6)}+(${dv.toFixed(6)})*clip((t-${t0.toFixed(5)})/${span.toFixed(5)},0,1)`;
      segs.push({ t1, expr });
      prevF = f;
      prevV = v;
    }
  }

  if (segs.length === 0) {
    return clamp(sorted[0]!.value, minGain, maxGain).toFixed(6);
  }

  const buildNode = (lo: number, hi: number): string => {
    if (lo === hi) return segs[lo]!.expr;
    const mid = (lo + hi) >> 1;
    const pivotT = segs[mid]!.t1;
    return `if(lt(t,${pivotT.toFixed(5)}),${buildNode(lo, mid)},${buildNode(mid + 1, hi)})`;
  };
  return buildNode(0, segs.length - 1);
}

function buildDuckIntervalsBalancedExpr(seg: PlannedAudioSegment): string | null {
  if (!seg.duckIntervalsSec?.length || seg.duckFactor === undefined || seg.duckFactor >= 0.9999) {
    return null;
  }
  const duckDb =
    seg.duckDb !== undefined ? seg.duckDb : 20 * Math.log10(Math.max(1e-6, seg.duckFactor));
  const atk = Math.max(0.005, seg.duckAttackSec ?? 0.12);
  const rel = Math.max(0.01, seg.duckReleaseSec ?? 0.35);
  const halfAtk = atk * 0.5;
  const ln10Div20Db = (duckDb / 20) * Math.LN10;

  // Check if all intervals are non-overlapping including attack/release tails and <= 64
  const sorted = [...seg.duckIntervalsSec].sort((a, b) => a[0] - b[0]);
  let hasTailOverlap = false;
  for (let i = 0; i < sorted.length - 1; i += 1) {
    if (sorted[i]![1] + rel > sorted[i + 1]![0] - halfAtk) {
      hasTailOverlap = true;
      break;
    }
  }

  if (!hasTailOverlap && sorted.length <= 64) {
    const nodes: Array<{ endT: number; expr: string }> = sorted.map(([s, e]) => {
      const a0 = s - halfAtk;
      const a1 = s + halfAtk;
      const r1 = e + rel;
      const dfStr = seg.duckFactor!.toFixed(6);
      const expr =
        `if(lt(t,${a0.toFixed(4)}),1,` +
        `if(lt(t,${a1.toFixed(4)}),exp(${ln10Div20Db.toFixed(6)}*(0.5-0.5*cos(PI*(t-${a0.toFixed(4)})/${atk.toFixed(4)}))),` +
        `if(lt(t,${e.toFixed(4)}),${dfStr},` +
        `if(lt(t,${r1.toFixed(4)}),exp(${ln10Div20Db.toFixed(6)}*(0.5+0.5*cos(PI*(t-${e.toFixed(4)})/${rel.toFixed(4)}))),1))))`;
      return { endT: r1, expr };
    });

    const buildTree = (lo: number, hi: number): string => {
      if (lo === hi) return nodes[lo]!.expr;
      const mid = (lo + hi) >> 1;
      return `if(lt(t,${nodes[mid]!.endT.toFixed(4)}),${buildTree(lo, mid)},${buildTree(mid + 1, hi)})`;
    };
    return buildTree(0, nodes.length - 1);
  }

  // Fallback for >64 duck intervals or overlapping tails: sample exact dB-linear cosine envelope into <= 2048 balanced segments
  const segDur = Math.max(0.05, seg.timelineEndSec - seg.timelineStartSec);
  const steps = Math.min(2048, Math.max(128, Math.ceil(segDur * 60)));
  const hint = { idx: 0 };
  const duckKfs: Keyframe[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = (segDur * i) / steps;
    const g = sampleDuckGainAtSec(sorted, t, duckDb, atk, rel, hint);
    duckKfs.push({ frame: t * 1000, value: g });
  }
  return compileBalancedVolumeExpr(duckKfs, 0, 1000, { maxSegments: 2048, minGain: 0, maxGain: 1 });
}

function buildDuckVolumeExpr(seg: PlannedAudioSegment): string {
  const terms: string[] = [seg.gain.toFixed(6)];

  const duckExpr = buildDuckIntervalsBalancedExpr(seg);
  if (duckExpr) {
    terms.push(duckExpr);
  }

  if (seg.crossfades?.length) {
    for (const cf of seg.crossfades) {
      const s = cf.startSec;
      const e = s + cf.durationSec;
      const fn =
        cf.direction === 'out'
          ? `cos(0.5*PI*clip((t-${s.toFixed(4)})/${cf.durationSec.toFixed(4)},0,1))`
          : `sin(0.5*PI*clip((t-${s.toFixed(4)})/${cf.durationSec.toFixed(4)},0,1))`;
      terms.push(`if(between(t,${s.toFixed(4)},${e.toFixed(4)}),${fn},1)`);
    }
  }

  // Mid-fade continuation when a preview/export window boundary cuts inside a clip fade.
  const segDurSec = Math.max(0.001, seg.timelineEndSec - seg.timelineStartSec);
  if (seg.fadeInSec > 0) {
    const fadeInStartLocal = seg.clipStartSec - seg.timelineStartSec;
    const fadeInEndLocal = fadeInStartLocal + seg.fadeInSec;
    if (fadeInStartLocal < 0 && fadeInEndLocal > 0) {
      terms.push(
        `clip((t-(${fadeInStartLocal.toFixed(6)}))/${seg.fadeInSec.toFixed(6)},0,1)`,
      );
    } else if (fadeInEndLocal <= 0) {
      // Fade-in already completed before this window; no adjustment needed.
    } else if (fadeInStartLocal >= segDurSec) {
      terms.push('0');
    }
  }
  if (seg.fadeOutSec > 0) {
    const fadeOutEndLocal = seg.clipEndSec - seg.timelineStartSec;
    const fadeOutStartLocal = fadeOutEndLocal - seg.fadeOutSec;
    if (fadeOutStartLocal < 0 && fadeOutEndLocal > 0) {
      terms.push(
        `clip((${fadeOutEndLocal.toFixed(6)}-t)/${seg.fadeOutSec.toFixed(6)},0,1)`,
      );
    } else if (fadeOutEndLocal <= 0) {
      terms.push('0');
    }
  }

  return terms.join('*');
}

export interface FfmpegAudioScriptSpec {
  inputs: string[];
  filterComplexScript: string;
  outputLabel: string;
}

export function buildFfmpegAudioFilterScript(plan: AudioMixPlan): FfmpegAudioScriptSpec {
  const sr = plan.sampleRate;
  const dur = Math.max(0.01, plan.durationSec);

  if (plan.segments.length === 0) {
    return {
      inputs: [],
      filterComplexScript: `anullsrc=r=${sr}:cl=stereo,atrim=0:${dur.toFixed(6)}[aout]`,
      outputLabel: '[aout]',
    };
  }

  const uniqueInputs: string[] = [];
  const inputIndexBySrc = new Map<string, number>();
  const usageCounts = new Map<number, number>();

  for (const seg of plan.segments) {
    let idx = inputIndexBySrc.get(seg.src);
    if (idx === undefined) {
      idx = uniqueInputs.length;
      uniqueInputs.push(seg.src);
      inputIndexBySrc.set(seg.src, idx);
    }
    usageCounts.set(idx, (usageCounts.get(idx) ?? 0) + 1);
  }

  const lines: string[] = [];
  const splitUsed = new Map<number, number>();
  for (const [idx, count] of usageCounts.entries()) {
    if (count > 1) {
      const labels = Array.from({ length: count }, (_, k) => `[in_${idx}_${k}]`).join('');
      lines.push(`[${idx}:a]asplit=${count}${labels}`);
      splitUsed.set(idx, 0);
    }
  }

  const mixInputs: string[] = [];
  for (let i = 0; i < plan.segments.length; i += 1) {
    const seg = plan.segments[i]!;
    const idx = inputIndexBySrc.get(seg.src)!;
    const count = usageCounts.get(idx)!;
    let srcLabel: string;
    if (count > 1) {
      const nextSlot = splitUsed.get(idx)!;
      splitUsed.set(idx, nextSlot + 1);
      srcLabel = `[in_${idx}_${nextSlot}]`;
    } else {
      srcLabel = `[${idx}:a]`;
    }

    const segDurSec = Math.max(0.001, seg.timelineEndSec - seg.timelineStartSec);
    const chain: string[] = [
      `atrim=start=${seg.sourceStartSec.toFixed(6)}:duration=${seg.sourceDurationSec.toFixed(6)}`,
      'asetpts=PTS-STARTPTS',
      ...buildAtempoFilters(seg.playbackRate),
      `aresample=${sr}`,
      'aformat=sample_fmts=fltp:channel_layouts=stereo',
    ];

    const fadeInStartLocal = seg.clipStartSec - seg.timelineStartSec;
    const fadeInEndLocal = fadeInStartLocal + seg.fadeInSec;
    if (
      seg.fadeInSec > 0 &&
      fadeInStartLocal >= 0 &&
      fadeInStartLocal < segDurSec &&
      fadeInEndLocal > 0
    ) {
      chain.push(`afade=t=in:st=${fadeInStartLocal.toFixed(6)}:d=${seg.fadeInSec.toFixed(6)}`);
    }
    const fadeOutEndLocal = seg.clipEndSec - seg.timelineStartSec;
    const fadeOutStartLocal = fadeOutEndLocal - seg.fadeOutSec;
    if (
      seg.fadeOutSec > 0 &&
      fadeOutStartLocal >= 0 &&
      fadeOutStartLocal < segDurSec &&
      fadeOutEndLocal > 0
    ) {
      chain.push(
        `afade=t=out:st=${fadeOutStartLocal.toFixed(6)}:d=${seg.fadeOutSec.toFixed(6)}`,
      );
    }

    // Balanced binary-tree volume keyframes (depth <= 12) + pre-sampled eased envelope
    if (seg.volumeKeyframes && seg.volumeKeyframes.length >= 2) {
      const kfs = seg.volumeKeyframes;
      const denseOrEased =
        kfs.length > BALANCED_VOLUME_EXPR_KF_THRESHOLD || hasNonLinearKeyframeEasing(kfs);
      if (denseOrEased) {
        chain.push('asetnsamples=n=256:p=0');
      }
      const itemStartSec = (seg.clipStartFrame - seg.timelineStartFrame) / plan.fps;
      const expr = compileBalancedVolumeExpr(kfs, itemStartSec, plan.fps, {
        maxSegments: denseOrEased ? 2048 : 4095,
      });
      chain.push(`volume='${expr}':eval=frame`);
    }

    const duckAndGainExpr = buildDuckVolumeExpr(seg);
    if ((seg.duckIntervalsSec?.length ?? 0) > 16) {
      chain.push('asetnsamples=n=256:p=0');
    }
    chain.push(`volume='${duckAndGainExpr}':eval=frame`);

    const delayMs = Math.max(0, Math.round(seg.windowOffsetSec * 1000));
    if (delayMs > 0) {
      chain.push(`adelay=${delayMs}|${delayMs}`);
    }

    const outLabel = `[seg_${i}]`;
    lines.push(`${srcLabel}${chain.join(',')}${outLabel}`);
    mixInputs.push(outLabel);
  }

  // Mix with silent base so exact window duration is always preserved
  lines.push(`anullsrc=r=${sr}:cl=stereo,atrim=0:${dur.toFixed(6)}[abase]`);
  const allMix = ['[abase]', ...mixInputs];
  lines.push(
    `${allMix.join('')}amix=inputs=${allMix.length}:duration=first:dropout_transition=0:normalize=0[aout]`,
  );

  return {
    inputs: uniqueInputs,
    filterComplexScript: lines.join(';\n'),
    outputLabel: '[aout]',
  };
}

function planRequiresSampledPcmEnvelope(plan: AudioMixPlan): boolean {
  for (const seg of plan.segments) {
    const kfs = seg.volumeKeyframes;
    if (kfs && (kfs.length > BALANCED_VOLUME_EXPR_KF_THRESHOLD || hasNonLinearKeyframeEasing(kfs))) {
      return true;
    }
    if ((seg.duckIntervalsSec?.length ?? 0) > 16) {
      return true;
    }
  }
  return false;
}

async function decodeRawSegmentPcm(
  seg: PlannedAudioSegment,
  sourceStartSec: number,
  sourceDurationSec: number,
  sampleRate: number,
  ffmpegPath: string,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<Float32Array> {
  if (opts?.signal?.aborted) {
    throw createAbortError('音频片段解码已取消');
  }
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_AUDIO_MIX_TIMEOUT_MS;
  const filters: string[] = [
    `atrim=start=${sourceStartSec.toFixed(6)}:duration=${sourceDurationSec.toFixed(6)}`,
    'asetpts=PTS-STARTPTS',
    ...buildAtempoFilters(seg.playbackRate),
    `aresample=${sampleRate}`,
    'aformat=sample_fmts=fltp:channel_layouts=stereo',
  ];
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    seg.src,
    '-vn',
    '-af',
    filters.join(','),
    '-f',
    'f32le',
    '-acodec',
    'pcm_f32le',
    '-ar',
    String(sampleRate),
    '-ac',
    '2',
    'pipe:1',
  ];
  const rawBuf = await new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeProcs.add(proc);
    const chunks: Buffer[] = [];
    const errs: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    const onAbort = () => {
      killProcessTree(proc);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
    }, timeoutMs);
    timer.unref?.();
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
      activeProcs.delete(proc);
    };

    proc.stdout.on('data', (c: Buffer) => chunks.push(c));
    proc.stderr.on('data', (c: Buffer) => {
      if (errs.length < 32) errs.push(c);
    });
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (opts?.signal?.aborted) {
        reject(createAbortError('音频片段解码已取消'));
      } else if (timedOut) {
        reject(new Error(`解码音频片段超时 (${timeoutMs}ms)`));
      } else if (code !== 0) {
        reject(new Error(`解码音频片段失败 (${code}): ${Buffer.concat(errs).toString('utf8')}`));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
  });
  const count = Math.floor(rawBuf.length / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = rawBuf.readFloatLE(i * 4);
  }
  return out;
}

async function renderPlanWindowSampledFloat32(
  plan: AudioMixPlan,
  windowOffsetStartSec: number,
  windowDurSec: number,
  ffmpegPath: string,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<Float32Array> {
  const sr = plan.sampleRate;
  const totalFrames = Math.max(1, Math.round(windowDurSec * sr));
  const mixed = new Float32Array(totalFrames * 2);
  const windowOffsetEndSec = windowOffsetStartSec + windowDurSec;

  for (const seg of plan.segments) {
    if (opts?.signal?.aborted) {
      throw createAbortError('音频混音采样已取消');
    }
    const segDurSec = Math.max(0.001, seg.timelineEndSec - seg.timelineStartSec);
    const segWinStart = seg.windowOffsetSec;
    const segWinEnd = segWinStart + segDurSec;
    const ovStart = Math.max(windowOffsetStartSec, segWinStart);
    const ovEnd = Math.min(windowOffsetEndSec, segWinEnd);
    if (ovEnd <= ovStart) continue;

    const segLocalOffsetSec = ovStart - segWinStart;
    const ovDurSec = ovEnd - ovStart;
    const srcStart = seg.sourceStartSec + segLocalOffsetSec * seg.playbackRate;
    const srcDur = ovDurSec * seg.playbackRate;
    const raw = await decodeRawSegmentPcm(seg, srcStart, srcDur, sr, ffmpegPath, opts);

    const rawFrames = Math.floor(raw.length / 2);
    const dstStartFrame = Math.max(0, Math.round((ovStart - windowOffsetStartSec) * sr));
    const copyFrames = Math.min(rawFrames, totalFrames - dstStartFrame);
    const hints = { kf: { idx: 0 }, duck: { idx: 0 } };
    const sortedKfs = seg.volumeKeyframes?.length
      ? [...seg.volumeKeyframes].sort((a, b) => a.frame - b.frame)
      : undefined;
    const evalSeg: PlannedAudioSegment = sortedKfs
      ? { ...seg, volumeKeyframes: sortedKfs }
      : seg;

    for (let f = 0; f < copyFrames; f += 1) {
      const localSec = segLocalOffsetSec + f / sr;
      const g = evaluateSegmentFullGainAtSec(evalSeg, localSec, plan.fps, hints);
      const rIdx = f * 2;
      const dIdx = (dstStartFrame + f) * 2;
      mixed[dIdx] = mixed[dIdx]! + raw[rIdx]! * g;
      mixed[dIdx + 1] = mixed[dIdx + 1]! + raw[rIdx + 1]! * g;
    }
  }

  return mixed;
}

const filterComplexFileFlagCache = new Map<string, Promise<'-filter_complex_script' | '-/filter_complex'>>();

/** FFmpeg 8+/9+ replaced `-filter_complex_script` with `-/filter_complex <file>`. */
export function resolveFilterComplexFileFlag(
  ffmpegPath: string,
): Promise<'-filter_complex_script' | '-/filter_complex'> {
  let cached = filterComplexFileFlagCache.get(ffmpegPath);
  if (!cached) {
    cached = new Promise((resolve) => {
      execFile(
        ffmpegPath,
        ['-hide_banner', '-h', 'long'],
        { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (_err, stdout) => {
          const text = String(stdout ?? '');
          resolve(text.includes('-filter_complex_script') ? '-filter_complex_script' : '-/filter_complex');
        },
      );
    });
    filterComplexFileFlagCache.set(ffmpegPath, cached);
  }
  return cached;
}

export interface PcmWindowChunk {
  sampleRate: number;
  channels: number;
  windowStartSec: number;
  durationSec: number;
  data: Float32Array;
}

/**
 * Windowed/chunked PCM streaming for live playback (15-second sliding windows).
 * Writes `-filter_complex_script` as a UTF-8 file to avoid Windows 32KB CLI limits.
 */
export async function extractPcmWindow(
  doc: ProjectDoc,
  timelineId = doc.activeTimelineId,
  windowStartSec = 0,
  windowDurationSec = 15,
  opts?: {
    ffmpegPath?: string;
    sampleRate?: number;
    tempDir?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<PcmWindowChunk> {
  if (opts?.signal?.aborted) {
    throw createAbortError('音频分块混合已取消');
  }
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_AUDIO_MIX_TIMEOUT_MS;
  const timeline = doc.timelines[timelineId];
  if (!timeline) throw new Error(`时间轴 "${timelineId}" 不存在。`);
  const fps = Math.max(1, timeline.fps);
  const sampleRate = opts?.sampleRate ?? AUDIO_DEFAULT_SAMPLE_RATE;
  const startFrame = Math.max(0, Math.floor(windowStartSec * fps));
  const endFrame = Math.max(startFrame + 1, Math.ceil((windowStartSec + windowDurationSec) * fps));

  const plan = planAudioMix(doc, timelineId, {
    rangeStartFrame: startFrame,
    rangeEndFrame: endFrame,
    sampleRate,
  });

  if (plan.segments.length === 0) {
    const totalSamples = Math.max(1, Math.round(windowDurationSec * sampleRate)) * 2;
    return {
      sampleRate,
      channels: 2,
      windowStartSec,
      durationSec: windowDurationSec,
      data: new Float32Array(totalSamples),
    };
  }

  const ffmpegPath = opts?.ffmpegPath ?? (await probeHwPolicy()).ffmpegPath;
  if (planRequiresSampledPcmEnvelope(plan)) {
    const data = await renderPlanWindowSampledFloat32(plan, 0, plan.durationSec, ffmpegPath, {
      signal: opts?.signal,
      timeoutMs,
    });
    return {
      sampleRate,
      channels: 2,
      windowStartSec,
      durationSec: data.length / 2 / sampleRate,
      data,
    };
  }

  const scriptSpec = buildFfmpegAudioFilterScript(plan);
  const tempDir = opts?.tempDir ?? os.tmpdir();
  await mkdir(tempDir, { recursive: true });
  const scriptPath = path.join(tempDir, `zrjd2-audio-${randomUUID().slice(0, 8)}.txt`);
  await writeFile(scriptPath, scriptSpec.filterComplexScript, 'utf8');

  try {
    const filterFlag = await resolveFilterComplexFileFlag(ffmpegPath);
    if (opts?.signal?.aborted) {
      throw createAbortError('音频分块混合已取消');
    }
    const args: string[] = ['-hide_banner', '-loglevel', 'error'];
    for (const inp of scriptSpec.inputs) {
      args.push('-i', inp);
    }
    args.push(
      filterFlag,
      scriptPath,
      '-map',
      scriptSpec.outputLabel,
      '-f',
      'f32le',
      '-acodec',
      'pcm_f32le',
      '-ar',
      String(sampleRate),
      '-ac',
      '2',
      'pipe:1',
    );

    const rawBuf = await new Promise<Buffer>((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeProcs.add(proc);
      const chunks: Buffer[] = [];
      const errs: Buffer[] = [];
      let timedOut = false;
      let settled = false;

      const onAbort = () => killProcessTree(proc);
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(proc);
      }, timeoutMs);
      timer.unref?.();
      opts?.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
        activeProcs.delete(proc);
      };

      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.stderr.on('data', (c: Buffer) => {
        if (errs.length < 32) errs.push(c);
      });
      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (opts?.signal?.aborted) {
          reject(createAbortError('音频分块混合已取消'));
        } else if (timedOut) {
          reject(new Error(`音频分块混合超时 (${timeoutMs}ms)`));
        } else if (code !== 0) {
          reject(new Error(`音频分块混合失败 (${code}): ${Buffer.concat(errs).toString('utf8')}`));
        } else {
          resolve(Buffer.concat(chunks));
        }
      });
    });

    const sampleCount = Math.floor(rawBuf.length / 4);
    const aligned = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      aligned[i] = rawBuf.readFloatLE(i * 4);
    }
    return {
      sampleRate,
      channels: 2,
      windowStartSec,
      durationSec: aligned.length / 2 / sampleRate,
      data: aligned,
    };
  } finally {
    await unlink(scriptPath).catch(() => {});
  }
}

export async function mixAudioToFile(
  doc: ProjectDoc,
  outputPath: string,
  timelineId = doc.activeTimelineId,
  opts?: {
    ffmpegPath?: string;
    audioCodec?: string;
    sampleRate?: number;
    tempDir?: string;
    rangeStartFrame?: number;
    rangeEndFrame?: number;
    stripPrivacyMetadata?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<{ outputPath: string; durationSec: number; segmentCount: number }> {
  if (opts?.signal?.aborted) {
    throw createAbortError('混音导出已取消');
  }
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_AUDIO_MIX_TIMEOUT_MS;
  const plan = planAudioMix(doc, timelineId, {
    rangeStartFrame: opts?.rangeStartFrame,
    rangeEndFrame: opts?.rangeEndFrame,
    sampleRate: opts?.sampleRate,
  });
  const policy = await probeHwPolicy();
  const ffmpegPath = opts?.ffmpegPath ?? policy.ffmpegPath;
  const outNorm = getPlatformAdapter().normalizePath(outputPath);
  await mkdir(path.dirname(outNorm), { recursive: true });

  const ext = path.extname(outNorm).toLowerCase();
  const codec = opts?.audioCodec ?? (ext === '.wav' ? 'pcm_s16le' : policy.audioEncoder);

  if (plan.segments.length > 0 && planRequiresSampledPcmEnvelope(plan)) {
    const encodeArgs: string[] = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'f32le',
      '-acodec',
      'pcm_f32le',
      '-ar',
      String(plan.sampleRate),
      '-ac',
      '2',
      '-i',
      'pipe:0',
    ];
    if (opts?.stripPrivacyMetadata !== false) {
      encodeArgs.push(...FFMPEG_PRIVACY_STRIP_ARGS);
    }
    encodeArgs.push('-c:a', codec, '-ar', String(plan.sampleRate), '-ac', '2', outNorm);

    const chunkSec = 15;
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ffmpegPath, encodeArgs, {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      activeProcs.add(proc);
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const onAbort = () => killProcessTree(proc);
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(proc);
      }, timeoutMs);
      timer.unref?.();
      opts?.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
        activeProcs.delete(proc);
      };

      proc.stderr.on('data', (c: Buffer) => {
        if (stderr.length < 4096) stderr += c.toString('utf8');
      });
      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (opts?.signal?.aborted) {
          reject(createAbortError('混音导出已取消'));
        } else if (timedOut) {
          reject(new Error(`混音导出超时 (${timeoutMs}ms)`));
        } else if (code === 0 && existsSync(outNorm)) {
          resolve();
        } else {
          reject(new Error(`混音导出失败 (${code}): ${stderr}`));
        }
      });

      void (async () => {
        try {
          for (let t = 0; t < plan.durationSec; t += chunkSec) {
            if (opts?.signal?.aborted || timedOut || settled) break;
            const dur = Math.min(chunkSec, plan.durationSec - t);
            if (dur <= 1e-6) break;
            const pcm = await renderPlanWindowSampledFloat32(plan, t, dur, ffmpegPath, {
              signal: opts?.signal,
              timeoutMs,
            });
            const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
            if (!proc.stdin.write(buf)) {
              await new Promise<void>((res) => proc.stdin.once('drain', res));
            }
          }
          proc.stdin.end();
        } catch (err) {
          killProcessTree(proc);
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        }
      })();
    });

    return {
      outputPath: outNorm,
      durationSec: plan.durationSec,
      segmentCount: plan.segments.length,
    };
  }

  const scriptSpec = buildFfmpegAudioFilterScript(plan);
  const tempDir = opts?.tempDir ?? os.tmpdir();
  await mkdir(tempDir, { recursive: true });
  const scriptPath = path.join(tempDir, `zrjd2-mix-${randomUUID().slice(0, 8)}.txt`);

  try {
    await writeFile(scriptPath, scriptSpec.filterComplexScript, 'utf8');
    const filterFlag = await resolveFilterComplexFileFlag(ffmpegPath);
    if (opts?.signal?.aborted) {
      throw createAbortError('混音导出已取消');
    }
    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (scriptSpec.inputs.length === 0) {
      const lavfiGraph = scriptSpec.filterComplexScript.replace(/\[[^\]]+\]\s*$/, '');
      args.push('-f', 'lavfi', '-i', lavfiGraph);
    } else {
      for (const inp of scriptSpec.inputs) {
        args.push('-i', inp);
      }
      args.push(filterFlag, scriptPath, '-map', scriptSpec.outputLabel);
    }
    if (opts?.stripPrivacyMetadata !== false) {
      args.push(...FFMPEG_PRIVACY_STRIP_ARGS);
    }
    args.push('-c:a', codec, '-ar', String(plan.sampleRate), '-ac', '2', outNorm);

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      activeProcs.add(proc);
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const onAbort = () => killProcessTree(proc);
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(proc);
      }, timeoutMs);
      timer.unref?.();
      opts?.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
        activeProcs.delete(proc);
      };

      proc.stderr.on('data', (c: Buffer) => {
        if (stderr.length < 4096) stderr += c.toString('utf8');
      });
      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (opts?.signal?.aborted) {
          reject(createAbortError('混音导出已取消'));
        } else if (timedOut) {
          reject(new Error(`混音导出超时 (${timeoutMs}ms)`));
        } else if (code === 0 && existsSync(outNorm)) {
          resolve();
        } else {
          reject(new Error(`混音导出失败 (${code}): ${stderr}`));
        }
      });
    });

    return {
      outputPath: outNorm,
      durationSec: plan.durationSec,
      segmentCount: plan.segments.length,
    };
  } finally {
    await unlink(scriptPath).catch(() => {});
  }
}
