// 8-second windowed real-time WebAudio mixing engine with per-asset PCM cache & sample-accurate master clock.
// Never decodes whole 10+ minute audio files in RAM.

import {
  AUDIO_DEFAULT_SAMPLE_RATE,
  computeAudioTimelineFingerprint,
  evaluateSegmentFullGainAtSec,
  planAudioMix,
  type PlannedAudioSegment,
} from '../../core/audioMixRules';
import type { ProjectDoc } from '../../core/types';
import { AUDIO_BUFFER_BLOCK_SEC, AudioAssetBufferPool } from './AudioAssetBufferPool';

const CHUNK_DURATION_SEC = 8;
const PREFETCH_LEAD_SEC = 4;
const PAUSED_PREBUFFER_SEC = 6;
const PAUSED_PREBUFFER_DEBOUNCE_MS = 60;
const MAX_REALTIME_SEGMENTS_PER_WINDOW = 32;
const GAIN_CURVE_CONTROL_HZ = 180;
const METER_FLOOR_DB = -60;
const METER_CLIP_DB = -0.2;
const METER_FFT_SIZE = 1024;
const WSOLA_HANN_CACHE = new Map<number, Float32Array>();

function getWsolaHannWindow(winSize: number): Float32Array {
  let cached = WSOLA_HANN_CACHE.get(winSize);
  if (!cached) {
    cached = new Float32Array(winSize);
    for (let i = 0; i < winSize; i += 1) {
      // Half-sample shifted Hann preserves exact 50% COLA (=1.0) while avoiding hann[0] === 0
      cached[i] = 0.5 * (1 - Math.cos((2 * Math.PI * (i + 0.5)) / winSize));
    }
    if (WSOLA_HANN_CACHE.size >= 16) {
      WSOLA_HANN_CACHE.clear();
    }
    WSOLA_HANN_CACHE.set(winSize, cached);
  }
  return cached;
}

function clampScalar(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function computeShuttleChunkParams(absSpeed: number): {
  chunkTimelineSec: number;
  prefetchLeadTimelineSec: number;
} {
  const safeSpeed = Math.max(1, Number.isFinite(absSpeed) ? absSpeed : 1);
  // Keep each shuttle chunk <= 1 AUDIO_BUFFER_BLOCK_SEC (8s):
  // 2x -> 4s (0.5 block, 2.0s wall-time), 4x -> 8s (1 block, 2.0s wall-time),
  // 8x -> 8s (1 block, 1.0s wall-time) so startup fetches at most 1 audio block
  // and WSOLA bursts stay bounded.
  const chunkTimelineSec = Math.min(
    AUDIO_BUFFER_BLOCK_SEC,
    Math.max(4, Math.round(2 * safeSpeed)),
  );
  const prefetchLeadTimelineSec = chunkTimelineSec * 0.85;
  return { chunkTimelineSec, prefetchLeadTimelineSec };
}

/**
 * Pure deterministic WSOLA (Waveform Similarity Overlap-Add) with 50% Hanning
 * windowing for pitch-preserving time-stretching and reverse shuttle playback.
 * Supports speeds such as -4, -2, -1, 1, 2, 4 without ever relying on
 * AudioBufferSourceNode.playbackRate (which alters pitch and rejects negative rates).
 */
export function renderPitchPreservedShuttlePcm(
  inputPcm: Float32Array,
  sampleRate: number,
  speed: number,
  channels = 1,
): Float32Array {
  const ch = Math.max(1, Math.floor(channels));
  const totalFrames = Math.floor(inputPcm.length / ch);
  if (totalFrames <= 0 || !Number.isFinite(speed) || speed === 0) {
    return new Float32Array(0);
  }
  const absSpeed = Math.abs(speed);
  const reverse = speed < 0;

  let src: Float32Array;
  if (reverse) {
    src = new Float32Array(totalFrames * ch);
    for (let f = 0; f < totalFrames; f += 1) {
      const srcIdx = (totalFrames - 1 - f) * ch;
      const dstIdx = f * ch;
      for (let c = 0; c < ch; c += 1) {
        src[dstIdx + c] = inputPcm[srcIdx + c]!;
      }
    }
  } else {
    src = inputPcm;
  }

  if (Math.abs(absSpeed - 1) < 1e-4) {
    return reverse ? src : src.slice(0, totalFrames * ch);
  }

  const outFrames = Math.max(1, Math.round(totalFrames / absSpeed));
  const sr = Math.max(8000, sampleRate);
  let winSize = Math.round((0.04 * sr) / 2) * 2;
  winSize = Math.min(
    winSize,
    Math.floor(totalFrames / 2) * 2,
    Math.max(32, Math.floor(outFrames / 2) * 2),
  );

  if (winSize < 16 || totalFrames < 32 || outFrames < 16) {
    const out = new Float32Array(outFrames * ch);
    for (let f = 0; f < outFrames; f += 1) {
      const s = Math.min(totalFrames - 1, Math.floor(f * absSpeed));
      for (let c = 0; c < ch; c += 1) {
        out[f * ch + c] = src[s * ch + c]!;
      }
    }
    return out;
  }

  const hs = winSize >> 1;
  const ha = hs * absSpeed;
  const tolerance = Math.min(hs, Math.max(16, Math.round(0.015 * sr)));

  const hann = getWsolaHannWindow(winSize);

  const out = new Float32Array(outFrames * ch);
  const winSum = new Float32Array(outFrames);

  let mono: Float32Array;
  if (ch === 1) {
    mono = src;
  } else if (ch === 2) {
    mono = new Float32Array(totalFrames);
    for (let f = 0; f < totalFrames; f += 1) {
      const base = f << 1;
      mono[f] = (src[base]! + src[base + 1]!) * 0.5;
    }
  } else {
    mono = new Float32Array(totalFrames);
    const invCh = 1 / ch;
    for (let f = 0; f < totalFrames; f += 1) {
      let s = 0;
      const base = f * ch;
      for (let c = 0; c < ch; c += 1) s += src[base + c]!;
      mono[f] = s * invCh;
    }
  }

  const overlapAdd = (srcStart: number, dstStart: number) => {
    const count = Math.min(winSize, totalFrames - srcStart, outFrames - dstStart);
    if (count <= 0) return;
    if (ch === 2) {
      for (let i = 0; i < count; i += 1) {
        const w = hann[i]!;
        winSum[dstStart + i] = winSum[dstStart + i]! + w;
        const sBase = (srcStart + i) << 1;
        const dBase = (dstStart + i) << 1;
        out[dBase] = out[dBase]! + src[sBase]! * w;
        out[dBase + 1] = out[dBase + 1]! + src[sBase + 1]! * w;
      }
      return;
    }
    if (ch === 1) {
      for (let i = 0; i < count; i += 1) {
        const w = hann[i]!;
        winSum[dstStart + i] = winSum[dstStart + i]! + w;
        out[dstStart + i] = out[dstStart + i]! + src[srcStart + i]! * w;
      }
      return;
    }
    for (let i = 0; i < count; i += 1) {
      const w = hann[i]!;
      winSum[dstStart + i] = winSum[dstStart + i]! + w;
      const sBase = (srcStart + i) * ch;
      const dBase = (dstStart + i) * ch;
      for (let c = 0; c < ch; c += 1) {
        out[dBase + c] = out[dBase + c]! + src[sBase + c]! * w;
      }
    }
  };

  let prevSrcPos = 0;
  overlapAdd(0, 0);

  let m = 1;
  for (let outPos = hs; outPos < outFrames; outPos += hs, m += 1) {
    const naturalPos = Math.min(Math.max(0, totalFrames - winSize), prevSrcPos + hs);
    const nominalTarget = Math.min(Math.max(0, totalFrames - winSize), Math.round(m * ha));
    const searchLo = Math.max(0, nominalTarget - tolerance);
    const searchHi = Math.min(totalFrames - winSize, nominalTarget + tolerance);

    let bestPos = nominalTarget;
    let bestScore = -Infinity;
    const cmpLen = Math.min(hs, totalFrames - naturalPos, totalFrames - searchHi);

    if (cmpLen >= 16 && searchHi > searchLo) {
      const coarseStep = sr >= 24_000 && cmpLen >= 256 ? 8 : sr >= 24_000 ? 4 : 2;
      let refEnergy = 0;
      for (let i = 0; i < cmpLen; i += coarseStep) {
        const r = mono[naturalPos + i]!;
        refEnergy += r * r;
      }
      if (refEnergy > 1e-10) {
        let coarseBest = nominalTarget;
        for (let pos = searchLo; pos <= searchHi; pos += coarseStep) {
          let dot = 0;
          let candEnergy = 0;
          for (let i = 0; i < cmpLen; i += coarseStep) {
            const r = mono[naturalPos + i]!;
            const s = mono[pos + i]!;
            dot += r * s;
            candEnergy += s * s;
          }
          // Monotonic with dot / sqrt(refEnergy * candEnergy), avoiding Math.sqrt in hot loop
          const score =
            candEnergy > 1e-10
              ? dot >= 0
                ? (dot * dot) / candEnergy
                : -((dot * dot) / candEnergy)
              : -1e30;
          if (score > bestScore) {
            bestScore = score;
            coarseBest = pos;
          }
        }
        let medBest = coarseBest;
        if (coarseStep > 2) {
          bestScore = -Infinity;
          const medLo = Math.max(searchLo, coarseBest - coarseStep);
          const medHi = Math.min(searchHi, coarseBest + coarseStep);
          const medInnerStep = cmpLen >= 256 ? 4 : 2;
          for (let pos = medLo; pos <= medHi; pos += 2) {
            let dot = 0;
            let candEnergy = 0;
            for (let i = 0; i < cmpLen; i += medInnerStep) {
              const r = mono[naturalPos + i]!;
              const s = mono[pos + i]!;
              dot += r * s;
              candEnergy += s * s;
            }
            const score =
              candEnergy > 1e-10
                ? dot >= 0
                  ? (dot * dot) / candEnergy
                  : -((dot * dot) / candEnergy)
                : -1e30;
            if (score > bestScore) {
              bestScore = score;
              medBest = pos;
            }
          }
        }
        bestPos = medBest;
        bestScore = -Infinity;
        const fineRadius = coarseStep > 2 ? 2 : coarseStep;
        const fineLo = Math.max(searchLo, medBest - fineRadius);
        const fineHi = Math.min(searchHi, medBest + fineRadius);
        const fineInnerStep = cmpLen >= 256 ? 2 : 1;
        for (let pos = fineLo; pos <= fineHi; pos += 1) {
          let dot = 0;
          let candEnergy = 0;
          for (let i = 0; i < cmpLen; i += fineInnerStep) {
            const r = mono[naturalPos + i]!;
            const s = mono[pos + i]!;
            dot += r * s;
            candEnergy += s * s;
          }
          const score =
            candEnergy > 1e-10
              ? dot >= 0
                ? (dot * dot) / candEnergy
                : -((dot * dot) / candEnergy)
              : -1e30;
          if (score > bestScore) {
            bestScore = score;
            bestPos = pos;
          }
        }
      }
    }

    overlapAdd(bestPos, outPos);
    prevSrcPos = bestPos;
  }

  for (let f = 0; f < outFrames; f += 1) {
    const ws = winSum[f]!;
    if (ws > 1e-12 && Math.abs(ws - 1) > 1e-5) {
      const inv = 1 / ws;
      const base = f * ch;
      for (let c = 0; c < ch; c += 1) {
        out[base + c] = out[base + c]! * inv;
      }
    }
  }
  return out;
}

function clampDb(db: number): number {
  if (!Number.isFinite(db)) return METER_FLOOR_DB;
  return Math.max(METER_FLOOR_DB, Math.min(0, db));
}

function measureAnalyserDb(analyser: AnalyserNode | null, buf: Float32Array<ArrayBuffer> | null): number {
  if (!analyser || !buf) return METER_FLOOR_DB;
  try {
    analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < buf.length; i += 1) {
      const s = Math.abs(buf[i]!);
      if (s > peak) peak = s;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, buf.length));
    const level = Math.max(rms, peak * 0.85);
    if (level <= 1e-4) return METER_FLOOR_DB;
    return clampDb(20 * Math.log10(level));
  } catch {
    return METER_FLOOR_DB;
  }
}

interface ScheduledChunk {
  windowStartSec: number;
  durationSec: number;
  source: AudioBufferSourceNode;
  envGainNode?: GainNode;
  liveGainNode?: GainNode;
  itemId?: string;
  trackId?: string;
  initialScalarGain?: number;
  hasVolumeKeyframes?: boolean;
}

interface PreparedSegment {
  seg: PlannedAudioSegment;
  left: Float32Array;
  right: Float32Array;
  frameCount: number;
  itemId: string;
  trackId: string;
  initialScalarGain: number;
  hasVolumeKeyframes: boolean;
}

interface PreparedAudioWindow {
  fingerprint: string;
  windowStartSec: number;
  windowEndSec: number;
  fps: number;
  sampleRate: number;
  segments: PreparedSegment[];
}

function sampleSegmentGainCurve(
  seg: PlannedAudioSegment,
  skipSec: number,
  segDurSec: number,
  fps: number,
): Float32Array {
  const effDur = Math.max(0, segDurSec - skipSec);
  const count = Math.max(2, Math.min(4096, Math.ceil(effDur * GAIN_CURVE_CONTROL_HZ) + 1));
  const curve = new Float32Array(count);
  const hints = { kf: { idx: 0 }, duck: { idx: 0 } };
  const span = effDur;
  for (let i = 0; i < count; i += 1) {
    const localSec = skipSec + (span * i) / (count - 1);
    const g = evaluateSegmentFullGainAtSec(seg, localSec, fps, hints);
    curve[i] = Number.isFinite(g) ? Math.max(0, Math.min(16, g)) : 0;
  }
  return curve;
}

function interleaveStereo(left: Float32Array, right: Float32Array, frameCount: number): Float32Array {
  const out = new Float32Array(frameCount * 2);
  for (let i = 0; i < frameCount; i += 1) {
    out[i * 2] = left[i] ?? 0;
    out[i * 2 + 1] = right[i] ?? 0;
  }
  return out;
}

function sliceDeinterleaveStereo(
  interleaved: Float32Array,
  startFrame: number,
  targetFrames: number,
): { left: Float32Array; right: Float32Array } {
  const left = new Float32Array(targetFrames);
  const right = new Float32Array(targetFrames);
  const availableFrames = Math.floor(interleaved.length / 2);
  const srcStart = Math.max(0, startFrame);
  const copyCount = Math.max(0, Math.min(targetFrames, availableFrames - srcStart));
  for (let i = 0; i < copyCount; i += 1) {
    const idx = (srcStart + i) * 2;
    left[i] = interleaved[idx] ?? 0;
    right[i] = interleaved[idx + 1] ?? 0;
  }
  return { left, right };
}

export class AudioPlaybackEngine {
  private static activeInstances = new Set<AudioPlaybackEngine>();

  static getActiveInstance(): AudioPlaybackEngine | null {
    let last: AudioPlaybackEngine | null = null;
    for (const inst of AudioPlaybackEngine.activeInstances) {
      last = inst;
    }
    return last;
  }

  static syncActiveShuttle(speed: number, fromSec: number): void {
    const inst = AudioPlaybackEngine.getActiveInstance();
    if (!inst) return;
    if (speed === 0) {
      if (inst.isShuttlePlaying()) {
        inst.stopShuttle();
      }
      return;
    }
    if (speed === 1) return;
    void inst.playShuttle(fromSec, speed);
  }

  private ctx: AudioContext | null = null;
  private playing = false;
  private shuttleSpeed = 0;
  private projectId = '';
  private timelineId = '';
  private totalDurationSec = 0;
  private projectDoc: ProjectDoc | null = null;
  private structuralFingerprint = '';
  private fullFingerprint = '';
  private lastAudioInputRefs: {
    projectId: string;
    timelineId: string;
    fps: number;
    mediaRef: ProjectDoc['media'];
    itemsRef: ProjectDoc['timelines'][string]['items'];
    transitionsRef: ProjectDoc['timelines'][string]['transitions'];
    trackSig: string;
  } | null = null;
  private zeroVolumeItemIds = new Set<string>();
  private readonly bufferPool = new AudioAssetBufferPool();
  private prebufferedWindow: PreparedAudioWindow | null = null;
  private prebufferTimer: ReturnType<typeof setTimeout> | null = null;
  private prebufferSeq = 0;
  private prebufferInFlight: Promise<void> | null = null;
  private prebufferAbortController: AbortController | null = null;

  // Master clock anchors: mediaTimeSec = anchorMediaSec + (audioCtx.currentTime - anchorCtxTime) * rate
  private anchorMediaSec = 0;
  private anchorCtxTime = 0;
  private clockAnchored = false;

  private activeSources: ScheduledChunk[] = [];
  private scheduledUpToSec = 0;
  private prefetchingWindowStart: number | null = null;
  private lastShuttleEdgeFadedAtSec: number | null = null;
  private playGeneration = 0;
  private playAbortController: AbortController | null = null;
  private playToken = 0;
  private disposed = false;
  private muted = false;
  private gainNode: GainNode | null = null;
  private splitterNode: ChannelSplitterNode | null = null;
  private leftAnalyser: AnalyserNode | null = null;
  private rightAnalyser: AnalyserNode | null = null;
  private leftSampleBuf: Float32Array<ArrayBuffer> | null = null;
  private rightSampleBuf: Float32Array<ArrayBuffer> | null = null;
  private scrubLeftDb = METER_FLOOR_DB;
  private scrubRightDb = METER_FLOOR_DB;
  private scrubBurstStartMs = 0;
  private scrubBurstDurationMs = 0;

  constructor() {
    AudioPlaybackEngine.activeInstances.add(this);
  }

  updateEndpoint(baseUrl: string, token: string): void {
    this.bufferPool.updateEndpoint(baseUrl, token);
    if (!this.bufferPool.hasEndpoint()) {
      this.prebufferedWindow = null;
    } else if (!this.playing && this.projectDoc && this.timelineId) {
      this.schedulePausedPrebuffer(this.anchorMediaSec);
    }
  }

  getBufferPoolStats(): { entries: number; bytes: number; maxBytes: number; inFlight: number } {
    return this.bufferPool.getStats();
  }

  evictAssetAudio(src: string): void {
    this.bufferPool.evictAsset(src);
    this.prebufferedWindow = null;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : 1;
      this.gainNode.connect(this.ctx.destination);

      this.splitterNode = this.ctx.createChannelSplitter(2);
      this.leftAnalyser = this.ctx.createAnalyser();
      this.rightAnalyser = this.ctx.createAnalyser();
      this.leftAnalyser.fftSize = METER_FFT_SIZE;
      this.rightAnalyser.fftSize = METER_FFT_SIZE;
      this.leftAnalyser.smoothingTimeConstant = 0.2;
      this.rightAnalyser.smoothingTimeConstant = 0.2;
      this.leftSampleBuf = new Float32Array(new ArrayBuffer(METER_FFT_SIZE * 4));
      this.rightSampleBuf = new Float32Array(new ArrayBuffer(METER_FFT_SIZE * 4));

      this.gainNode.connect(this.splitterNode);
      this.splitterNode.connect(this.leftAnalyser, 0);
      this.splitterNode.connect(this.rightAnalyser, 1);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private collectZeroVolumeItemIds(doc: ProjectDoc, timelineId: string): Set<string> {
    const set = new Set<string>();
    const tl = doc.timelines[timelineId];
    if (!tl) return set;
    for (const item of Object.values(tl.items)) {
      if (item.kind !== 'audio' && item.kind !== 'video') continue;
      if (!item.keyframes?.volume?.length && (item.volume ?? 1) <= 0) {
        set.add(item.id);
      }
    }
    return set;
  }

  setProjectContext(doc: ProjectDoc, timelineId: string, totalDurationSec: number): void {
    const tl = doc.timelines[timelineId];
    if (tl) {
      let trackSig = '';
      for (const tid of tl.trackOrder) {
        const tr = tl.tracks[tid];
        if (!tr || tr.kind === 'caption') continue;
        const r = tr.audioRouting;
        trackSig += `${tid}:${tr.kind ?? ''}:${tr.hidden ? 1 : 0}:${tr.muted ? 1 : 0}:${tr.soloed ? 1 : 0}:${tr.role ?? ''}:${r?.gainDb ?? 0}:${r?.duckByTrack ?? ''}:${r?.duckDepthDb ?? ''}:${r?.duckAttackMs ?? ''}:${r?.duckReleaseMs ?? ''}|`;
      }
      const prevRefs = this.lastAudioInputRefs;
      if (
        prevRefs &&
        prevRefs.projectId === doc.id &&
        prevRefs.timelineId === timelineId &&
        prevRefs.fps === tl.fps &&
        prevRefs.mediaRef === doc.media &&
        prevRefs.itemsRef === tl.items &&
        prevRefs.transitionsRef === tl.transitions &&
        prevRefs.trackSig === trackSig
      ) {
        this.projectDoc = doc;
        this.totalDurationSec = Math.max(0, totalDurationSec);
        return;
      }
      this.lastAudioInputRefs = {
        projectId: doc.id,
        timelineId,
        fps: tl.fps,
        mediaRef: doc.media,
        itemsRef: tl.items,
        transitionsRef: tl.transitions,
        trackSig,
      };
    } else {
      this.lastAudioInputRefs = null;
    }

    const timelineChanged = this.projectId !== doc.id || this.timelineId !== timelineId;
    const nextStructuralFp = computeAudioTimelineFingerprint(doc, timelineId, {
      includeScalarVolume: false,
    });
    const nextFullFp = computeAudioTimelineFingerprint(doc, timelineId, {
      includeScalarVolume: true,
    });
    const nextZeroVol = this.collectZeroVolumeItemIds(doc, timelineId);

    // Detect if any previously-0-volume item became non-zero (was excluded from activeSources)
    let zeroUnmuted = false;
    for (const id of this.zeroVolumeItemIds) {
      if (!nextZeroVol.has(id)) {
        zeroUnmuted = true;
        break;
      }
    }

    const structuralChanged =
      timelineChanged ||
      nextStructuralFp !== this.structuralFingerprint ||
      zeroUnmuted;
    const scalarChanged = !structuralChanged && nextFullFp !== this.fullFingerprint;

    this.projectDoc = doc;
    this.projectId = doc.id;
    this.timelineId = timelineId;
    this.totalDurationSec = Math.max(0, totalDurationSec);
    this.structuralFingerprint = nextStructuralFp;
    this.fullFingerprint = nextFullFp;
    this.zeroVolumeItemIds = nextZeroVol;

    if (this.prebufferedWindow && this.prebufferedWindow.fingerprint !== nextFullFp) {
      this.prebufferedWindow = null;
    }

    if (this.playing) {
      if (structuralChanged) {
        const cur = Math.max(0, Math.min(this.totalDurationSec, this.getCurrentTimeSec()));
        this.stopSources();
        const gen = this.bumpPlayGeneration();
        const token = this.playToken;
        this.clockAnchored = false;
        this.anchorMediaSec = cur;
        this.scheduledUpToSec = cur;
        if (this.ctx) {
          void this.awaitAndAnchorFirstWindow(cur, token, gen);
        }
      } else if (scalarChanged) {
        this.applyLiveScalarGains(doc, timelineId);
      }
      return;
    }

    if (structuralChanged || scalarChanged || !this.prebufferedWindow) {
      this.schedulePausedPrebuffer(this.anchorMediaSec);
    }
  }

  private applyLiveScalarGains(doc: ProjectDoc, timelineId: string): void {
    if (!this.ctx) return;
    const tl = doc.timelines[timelineId];
    if (!tl) return;
    const now = this.ctx.currentTime;
    for (const chunk of this.activeSources) {
      if (!chunk.liveGainNode || !chunk.itemId || !chunk.trackId) continue;
      const item = tl.items[chunk.itemId];
      const trk = tl.tracks[chunk.trackId];
      if (!item || !trk) {
        chunk.liveGainNode.gain.setValueAtTime(0, now);
        continue;
      }
      const volKfs = item.keyframes?.volume;
      const itemScalar = chunk.hasVolumeKeyframes
        ? 1
        : volKfs?.length === 1
          ? clampScalar(volKfs[0]!.value, 0, 2)
          : clampScalar(item.volume ?? 1, 0, 2);
      const db = trk.audioRouting?.gainDb ?? 0;
      const trackGain = 10 ** (clampScalar(db, -60, 12) / 20);
      const nextScalar = itemScalar * trackGain;
      const base = chunk.initialScalarGain ?? 1;
      const ratio = base > 1e-6 ? clampScalar(nextScalar / base, 0, 16) : 0;
      chunk.liveGainNode.gain.setValueAtTime(ratio, now);
    }
  }

  setTimeline(projectId: string, timelineId: string, totalDurationSec: number): void {
    const changed = this.projectId !== projectId || this.timelineId !== timelineId;
    this.projectId = projectId;
    this.timelineId = timelineId;
    this.totalDurationSec = Math.max(0, totalDurationSec);
    if (changed) {
      this.projectDoc = null;
      this.structuralFingerprint = '';
      this.fullFingerprint = '';
      this.lastAudioInputRefs = null;
      this.prebufferedWindow = null;
      this.zeroVolumeItemIds.clear();
    }
    if (changed && this.playing) {
      const cur = Math.max(0, Math.min(this.totalDurationSec, this.getCurrentTimeSec()));
      this.stopSources();
      const gen = this.bumpPlayGeneration();
      const token = this.playToken;
      this.clockAnchored = false;
      this.anchorMediaSec = cur;
      this.scheduledUpToSec = cur;
      if (this.ctx) {
        void this.awaitAndAnchorFirstWindow(cur, token, gen);
      }
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(muted ? 0 : 1, this.ctx.currentTime);
    }
  }

  isPlaying(): boolean {
    return this.playing;
  }

  isClockAnchored(): boolean {
    return this.playing && this.clockAnchored;
  }

  getPlaybackPhase(): 'idle' | 'buffering' | 'playing' {
    if (!this.playing) return 'idle';
    return this.clockAnchored ? 'playing' : 'buffering';
  }

  isShuttlePlaying(): boolean {
    return this.playing && this.shuttleSpeed !== 0;
  }

  getShuttleSpeed(): number {
    return this.playing ? this.shuttleSpeed : 0;
  }

  hasActiveScrubBurst(): boolean {
    if (this.muted || this.scrubBurstDurationMs <= 0) return false;
    return performance.now() - this.scrubBurstStartMs < this.scrubBurstDurationMs;
  }

  triggerScrubBurstLevels(leftDb: number, rightDb: number, durationMs = 160): void {
    this.scrubLeftDb = clampDb(leftDb);
    this.scrubRightDb = clampDb(rightDb);
    this.scrubBurstStartMs = performance.now();
    this.scrubBurstDurationMs = Math.max(40, Math.min(1000, durationMs));
  }

  getStereoLevels(): { leftDb: number; rightDb: number; muted: boolean } {
    if (this.muted) {
      return { leftDb: METER_FLOOR_DB, rightDb: METER_FLOOR_DB, muted: true };
    }
    if (this.playing) {
      const leftDb = measureAnalyserDb(this.leftAnalyser, this.leftSampleBuf);
      const rightDb = measureAnalyserDb(this.rightAnalyser, this.rightSampleBuf);
      return { leftDb, rightDb, muted: false };
    }
    if (this.scrubBurstDurationMs > 0) {
      const elapsed = performance.now() - this.scrubBurstStartMs;
      if (elapsed >= 0 && elapsed < this.scrubBurstDurationMs) {
        const decay = elapsed / this.scrubBurstDurationMs;
        const leftDb = clampDb(this.scrubLeftDb - decay * 18);
        const rightDb = clampDb(this.scrubRightDb - decay * 18);
        return { leftDb, rightDb, muted: false };
      }
      this.scrubBurstDurationMs = 0;
    }
    return { leftDb: METER_FLOOR_DB, rightDb: METER_FLOOR_DB, muted: false };
  }

  getStereoLevelsDb(): { leftDb: number; rightDb: number; clipped: boolean; muted: boolean } {
    const levels = this.getStereoLevels();
    return {
      ...levels,
      clipped: !levels.muted && (levels.leftDb >= METER_CLIP_DB || levels.rightDb >= METER_CLIP_DB),
    };
  }

  getCurrentLevels(): { leftDb: number; rightDb: number; muted: boolean; clipped: boolean } {
    return this.getStereoLevelsDb();
  }

  getCurrentTimeSec(): number {
    if (!this.playing || !this.ctx || !this.clockAnchored) {
      return this.anchorMediaSec;
    }
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchorCtxTime);
    const rate = this.shuttleSpeed !== 0 ? this.shuttleSpeed : 1;
    return Math.max(0, Math.min(this.totalDurationSec, this.anchorMediaSec + elapsed * rate));
  }

  private bumpPlayGeneration(): number {
    this.playGeneration += 1;
    if (this.playAbortController) {
      this.playAbortController.abort();
      this.playAbortController = null;
    }
    return this.playGeneration;
  }

  private getPlayAbortSignal(gen: number): AbortSignal | undefined {
    if (gen !== this.playGeneration || this.disposed) {
      return AbortSignal.abort();
    }
    if (!this.playAbortController) {
      this.playAbortController = new AbortController();
    }
    return this.playAbortController.signal;
  }

  async play(fromSec: number): Promise<void> {
    if (this.disposed) return;
    this.cancelPausedPrebuffer();
    const token = ++this.playToken;
    this.stopSources();
    const gen = this.bumpPlayGeneration();
    this.shuttleSpeed = 0;
    const clamped = Math.max(0, Math.min(this.totalDurationSec, fromSec));
    this.anchorMediaSec = clamped;
    this.scheduledUpToSec = clamped;
    this.playing = true;
    this.clockAnchored = false;

    let ctx: AudioContext;
    try {
      ctx = this.ensureContext();
    } catch (err) {
      this.playing = false;
      throw err;
    }
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    if (!this.playing || token !== this.playToken || gen !== this.playGeneration || !this.ctx) {
      return;
    }
    await this.awaitAndAnchorFirstWindow(clamped, token, gen);
  }

  async playShuttle(fromSec: number, speed: number): Promise<void> {
    if (!Number.isFinite(speed) || speed === 0) {
      this.pause();
      return;
    }
    if (Math.abs(speed - 1) < 1e-4) {
      await this.play(fromSec);
      return;
    }
    if (this.disposed) return;
    this.cancelPausedPrebuffer();
    const token = ++this.playToken;
    this.stopSources();
    const gen = this.bumpPlayGeneration();
    this.shuttleSpeed = speed;
    const clamped = Math.max(0, Math.min(this.totalDurationSec, fromSec));
    this.anchorMediaSec = clamped;
    this.scheduledUpToSec = clamped;
    this.playing = true;
    this.clockAnchored = false;

    let ctx: AudioContext;
    try {
      ctx = this.ensureContext();
    } catch (err) {
      this.playing = false;
      throw err;
    }
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    if (!this.playing || token !== this.playToken || gen !== this.playGeneration || !this.ctx) {
      return;
    }
    await this.awaitAndAnchorFirstWindow(clamped, token, gen);
  }

  stopShuttle(): number {
    if (this.shuttleSpeed === 0) return this.getCurrentTimeSec();
    return this.pause();
  }

  pause(): number {
    this.playToken += 1;
    const cur = this.getCurrentTimeSec();
    this.playing = false;
    this.clockAnchored = false;
    this.shuttleSpeed = 0;
    this.bumpPlayGeneration();
    this.anchorMediaSec = cur;
    this.stopSources();
    this.schedulePausedPrebuffer(cur);
    return cur;
  }

  seek(toSec: number): void {
    const clamped = Math.max(0, Math.min(this.totalDurationSec, toSec));
    this.anchorMediaSec = clamped;
    if (this.playing && this.ctx) {
      this.cancelPausedPrebuffer();
      this.stopSources();
      const gen = this.bumpPlayGeneration();
      const token = this.playToken;
      this.clockAnchored = false;
      this.scheduledUpToSec = clamped;
      void this.awaitAndAnchorFirstWindow(clamped, token, gen);
      return;
    }
    this.schedulePausedPrebuffer(clamped);
  }

  private cancelPausedPrebuffer(): void {
    this.prebufferSeq += 1;
    if (this.prebufferTimer !== null) {
      clearTimeout(this.prebufferTimer);
      this.prebufferTimer = null;
    }
    if (this.prebufferAbortController) {
      this.prebufferAbortController.abort();
      this.prebufferAbortController = null;
    }
  }

  private schedulePausedPrebuffer(playheadSec: number): void {
    if (
      this.disposed ||
      this.playing ||
      !this.projectDoc ||
      !this.bufferPool.hasEndpoint() ||
      this.totalDurationSec <= 0
    ) {
      return;
    }
    this.cancelPausedPrebuffer();
    const clamped = Math.max(0, Math.min(this.totalDurationSec, playheadSec));
    if (clamped >= this.totalDurationSec) return;
    if (
      this.prebufferedWindow &&
      this.prebufferedWindow.fingerprint === this.fullFingerprint &&
      clamped >= this.prebufferedWindow.windowStartSec - 0.02 &&
      clamped < this.prebufferedWindow.windowStartSec + 1.0 &&
      (this.prebufferedWindow.windowEndSec - clamped >= 0.5 ||
        this.prebufferedWindow.windowEndSec >= this.totalDurationSec - 0.02)
    ) {
      return;
    }
    const seq = ++this.prebufferSeq;
    this.prebufferTimer = setTimeout(() => {
      this.prebufferTimer = null;
      if (this.disposed || seq !== this.prebufferSeq || this.playing) return;
      void this.prebufferAt(clamped);
    }, PAUSED_PREBUFFER_DEBOUNCE_MS);
  }

  async prebufferAt(playheadSec: number): Promise<void> {
    if (
      this.disposed ||
      this.playing ||
      !this.projectDoc ||
      !this.bufferPool.hasEndpoint() ||
      this.totalDurationSec <= 0
    ) {
      return;
    }
    const clamped = Math.max(0, Math.min(this.totalDurationSec, playheadSec));
    if (clamped >= this.totalDurationSec) return;
    const fp = this.fullFingerprint;
    const doc = this.projectDoc;
    const timelineId = this.timelineId;
    const dur = Math.min(PAUSED_PREBUFFER_SEC, Math.max(0.1, this.totalDurationSec - clamped));
    this.cancelPausedPrebuffer();
    const seq = this.prebufferSeq;
    const prebufferCtrl = new AbortController();
    this.prebufferAbortController = prebufferCtrl;

    let run!: Promise<void>;
    run = (async () => {
      try {
        const prepared = await this.prepareRealtimeWindow(
          doc,
          timelineId,
          clamped,
          dur,
          AUDIO_DEFAULT_SAMPLE_RATE,
          prebufferCtrl.signal,
        );
        if (this.disposed || this.playing || seq !== this.prebufferSeq || this.fullFingerprint !== fp) {
          return;
        }
        this.prebufferedWindow = {
          fingerprint: fp,
          windowStartSec: clamped,
          windowEndSec: prepared.windowEndSec,
          fps: prepared.fps,
          sampleRate: prepared.sampleRate,
          segments: prepared.segments,
        };
      } catch {
        // Non-fatal: playback will fall back cleanly on play()
      } finally {
        if (this.prebufferAbortController === prebufferCtrl) {
          this.prebufferAbortController = null;
        }
        if (this.prebufferInFlight === run) {
          this.prebufferInFlight = null;
        }
      }
    })();

    this.prebufferInFlight = run;
    await run;
  }

  hasPrebufferedAt(playheadSec: number): boolean {
    const pre = this.prebufferedWindow;
    if (!pre || pre.fingerprint !== this.fullFingerprint) return false;
    return (
      playheadSec >= pre.windowStartSec - 0.02 &&
      playheadSec < pre.windowStartSec + 1.0 &&
      (pre.windowEndSec - playheadSec >= 0.5 || pre.windowEndSec >= this.totalDurationSec - 0.02)
    );
  }

  tick(): void {
    if (!this.playing || !this.clockAnchored) return;
    const cur = this.getCurrentTimeSec();
    if (this.shuttleSpeed !== 0) {
      const { prefetchLeadTimelineSec } = computeShuttleChunkParams(Math.abs(this.shuttleSpeed));
      if (this.shuttleSpeed > 0) {
        if (this.totalDurationSec <= 0 || cur >= this.totalDurationSec) {
          this.pause();
          return;
        }
        if (this.scheduledUpToSec - cur <= prefetchLeadTimelineSec) {
          this.pumpShuttleChunks();
        }
      } else {
        if (this.totalDurationSec <= 0 || cur <= 0) {
          this.pause();
          return;
        }
        if (cur - this.scheduledUpToSec <= prefetchLeadTimelineSec) {
          this.pumpShuttleChunks();
        }
      }
      return;
    }
    if (this.totalDurationSec <= 0 || cur >= this.totalDurationSec) {
      this.pause();
      return;
    }
    if (this.scheduledUpToSec - cur <= PREFETCH_LEAD_SEC) {
      this.pumpChunks();
    }
  }

  private async awaitAndAnchorFirstWindow(
    anchorSec: number,
    token: number,
    gen: number,
  ): Promise<void> {
    if (!this.playing || token !== this.playToken || gen !== this.playGeneration || !this.ctx) {
      return;
    }
    const speed = this.shuttleSpeed;
    if (speed !== 0) {
      const absSpeed = Math.abs(speed);
      const { chunkTimelineSec: span, prefetchLeadTimelineSec } = computeShuttleChunkParams(absSpeed);
      if (
        this.totalDurationSec <= 0 ||
        !this.projectId ||
        !this.timelineId ||
        (speed > 0 && anchorSec >= this.totalDurationSec) ||
        (speed < 0 && anchorSec <= 0)
      ) {
        this.anchorCtxTime = this.ctx.currentTime;
        this.clockAnchored = true;
        return;
      }
      if (speed > 0) {
        const rawStart = Math.max(0, anchorSec);
        const remaining = Math.max(0.1, this.totalDurationSec - rawStart);
        const rawEnd = Math.min(this.totalDurationSec, rawStart + Math.min(span, remaining));
        const aligned = this.alignShuttleWindowToAudioBlocks(rawStart, rawEnd, speed);
        const windowStart = aligned.startSec;
        const dur = Math.max(0.02, aligned.endSec - aligned.startSec);
        this.prefetchingWindowStart = windowStart;
        await this.fetchAndScheduleShuttleChunk(windowStart, dur, speed, gen, true);
        if (
          this.playing &&
          token === this.playToken &&
          gen === this.playGeneration &&
          this.clockAnchored &&
          this.scheduledUpToSec < this.totalDurationSec &&
          this.scheduledUpToSec - this.getCurrentTimeSec() <= prefetchLeadTimelineSec
        ) {
          this.pumpShuttleChunks();
        }
      } else {
        const rawEnd = Math.max(0, anchorSec);
        const rawDur = Math.min(span, rawEnd);
        if (rawDur <= 0.02) {
          this.anchorCtxTime = this.ctx.currentTime;
          this.clockAnchored = true;
          return;
        }
        const rawStart = Math.max(0, rawEnd - rawDur);
        const aligned = this.alignShuttleWindowToAudioBlocks(rawStart, rawEnd, speed);
        const windowStart = aligned.startSec;
        const dur = Math.max(0.02, aligned.endSec - aligned.startSec);
        this.prefetchingWindowStart = windowStart;
        await this.fetchAndScheduleShuttleChunk(windowStart, dur, speed, gen, true);
        if (
          this.playing &&
          token === this.playToken &&
          gen === this.playGeneration &&
          this.clockAnchored &&
          this.scheduledUpToSec > 0 &&
          this.getCurrentTimeSec() - this.scheduledUpToSec <= prefetchLeadTimelineSec
        ) {
          this.pumpShuttleChunks();
        }
      }
      return;
    }

    if (
      this.totalDurationSec <= 0 ||
      anchorSec >= this.totalDurationSec ||
      !this.projectId ||
      !this.timelineId
    ) {
      this.anchorCtxTime = this.ctx.currentTime;
      this.clockAnchored = true;
      return;
    }

    // Fast path: consume matching paused pre-buffer directly from RAM (< 5ms startup)
    const prebuf = this.prebufferedWindow;
    if (
      prebuf &&
      prebuf.fingerprint === this.fullFingerprint &&
      anchorSec >= prebuf.windowStartSec - 0.02 &&
      anchorSec < prebuf.windowStartSec + 1.0 &&
      (prebuf.windowEndSec - anchorSec >= 0.5 || prebuf.windowEndSec >= this.totalDurationSec - 0.02)
    ) {
      this.prebufferedWindow = null;
      this.schedulePreparedRealtimeSegments(
        prebuf.segments,
        prebuf.windowEndSec,
        prebuf.fps,
        prebuf.sampleRate,
        gen,
        true,
      );
      if (
        this.playing &&
        token === this.playToken &&
        gen === this.playGeneration &&
        this.clockAnchored &&
        this.scheduledUpToSec < this.totalDurationSec &&
        this.scheduledUpToSec - this.getCurrentTimeSec() <= PREFETCH_LEAD_SEC
      ) {
        this.pumpChunks();
      }
      return;
    }

    const windowStart = Math.max(0, anchorSec);
    const remaining = Math.max(0.1, this.totalDurationSec - windowStart);
    const dur = Math.min(CHUNK_DURATION_SEC, remaining);
    this.prefetchingWindowStart = windowStart;
    await this.fetchAndScheduleChunk(windowStart, dur, gen, true);
    if (
      this.playing &&
      token === this.playToken &&
      gen === this.playGeneration &&
      this.clockAnchored &&
      this.scheduledUpToSec < this.totalDurationSec &&
      this.scheduledUpToSec - this.getCurrentTimeSec() <= PREFETCH_LEAD_SEC
    ) {
      this.pumpChunks();
    }
  }

  private stopSources(): void {
    for (const chunk of this.activeSources) {
      try {
        chunk.source.stop();
        chunk.source.disconnect();
      } catch {
        // ignore already stopped
      }
      try {
        chunk.envGainNode?.disconnect();
        chunk.liveGainNode?.disconnect();
      } catch {
        // ignore disconnect errors
      }
    }
    this.activeSources = [];
    this.prefetchingWindowStart = null;
    this.lastShuttleEdgeFadedAtSec = null;
  }

  /**
   * Align a shuttle chunk's timeline [startSec, endSec] to whole timeline frames and
   * uncached 8s source audio block boundaries. Prevents fractional-FPS timelines
   * (29.97fps / 23.976fps), trimmed clips (srcInFrame > 0), and speed-ramped clips
   * (playbackRate !== 1) from spilling across extra uncached 8s FFmpeg audio blocks.
   */
  private alignShuttleWindowToAudioBlocks(
    rawStartSec: number,
    rawEndSec: number,
    speed: number,
  ): { startSec: number; endSec: number } {
    const safeStart = Math.max(0, rawStartSec);
    const safeEnd = Math.min(this.totalDurationSec, rawEndSec);
    const tl = this.projectDoc?.timelines[this.timelineId];
    if (!tl || !this.bufferPool.hasEndpoint() || safeEnd <= safeStart + 1e-4) {
      return { startSec: safeStart, endSec: safeEnd };
    }
    const fps = Math.max(1, tl.fps);
    const sr = AUDIO_DEFAULT_SAMPLE_RATE;
    const absSpeed = Math.max(1, Math.abs(speed));
    const rawDur = safeEnd - safeStart;
    const minAlignedSec = Math.min(rawDur, Math.max(1.0, 0.25 * absSpeed));
    const maxTimelineFrame = Math.max(1, Math.ceil(this.totalDurationSec * fps - 1e-4));

    // Quantize start/end to timeline frames without rounding outward across an 8s boundary
    // on fractional-FPS timelines (e.g. 29.97fps: frame 239 = 7.975s, frame 240 = 8.008s).
    const floorStart = Math.max(0, Math.floor(safeStart * fps + 1e-4));
    const ceilStart = Math.min(maxTimelineFrame - 1, Math.max(0, Math.ceil(safeStart * fps - 1e-4)));
    let startFrame = floorStart;
    if (
      ceilStart > floorStart &&
      Math.floor(floorStart / fps / AUDIO_BUFFER_BLOCK_SEC) <
        Math.floor(safeStart / AUDIO_BUFFER_BLOCK_SEC)
    ) {
      startFrame = ceilStart;
    }

    const floorEnd = Math.max(startFrame + 1, Math.floor(safeEnd * fps + 1e-4));
    const ceilEnd = Math.min(maxTimelineFrame, Math.max(startFrame + 1, Math.ceil(safeEnd * fps - 1e-4)));
    let endFrame = ceilEnd;
    const atTimelineEnd = safeEnd >= this.totalDurationSec - 1e-4;
    if (
      !atTimelineEnd &&
      floorEnd < ceilEnd &&
      Math.floor(Math.max(0, ceilEnd / fps - 1e-6) / AUDIO_BUFFER_BLOCK_SEC) >
        Math.floor(Math.max(0, safeEnd - 1e-6) / AUDIO_BUFFER_BLOCK_SEC)
    ) {
      endFrame = floorEnd;
    }

    const plan = planAudioMix(this.projectDoc!, this.timelineId, {
      rangeStartFrame: startFrame,
      rangeEndFrame: endFrame,
      sampleRate: sr,
    });

    if (speed > 0) {
      for (const seg of plan.segments) {
        if (seg.timelineStartSec > startFrame / fps + 0.05) continue;
        const rate = Math.max(1e-4, seg.playbackRate);
        const segSrcEnd = seg.sourceStartSec + seg.sourceDurationSec;
        const lastBlk = Math.floor(Math.max(0, segSrcEnd - 1e-6) / AUDIO_BUFFER_BLOCK_SEC);
        let blk = Math.floor(Math.max(0, seg.sourceStartSec) / AUDIO_BUFFER_BLOCK_SEC);
        while (blk <= lastBlk && this.bufferPool.hasCachedBlock(seg.src, sr, blk)) {
          blk += 1;
        }
        if (blk > lastBlk) continue;
        const nextBlkEnd = (blk + 1) * AUDIO_BUFFER_BLOCK_SEC;
        if (segSrcEnd <= nextBlkEnd + 1e-5) continue;
        if (this.bufferPool.hasCachedBlock(seg.src, sr, blk + 1)) continue;

        const boundaryTimelineSec = seg.timelineStartSec + (nextBlkEnd - seg.sourceStartSec) / rate;
        let candEnd = Math.floor(boundaryTimelineSec * fps + 1e-6);
        while (
          candEnd > startFrame + 1 &&
          seg.sourceStartSec + (candEnd / fps - seg.timelineStartSec) * rate > nextBlkEnd + 1e-6
        ) {
          candEnd -= 1;
        }
        const candDur = (candEnd - startFrame) / fps;
        if (candEnd < endFrame && candDur >= minAlignedSec) {
          endFrame = candEnd;
        }
      }
    } else {
      for (const seg of plan.segments) {
        if (seg.timelineEndSec < endFrame / fps - 0.05) continue;
        const rate = Math.max(1e-4, seg.playbackRate);
        const segSrcEnd = seg.sourceStartSec + seg.sourceDurationSec;
        const firstBlk = Math.floor(Math.max(0, seg.sourceStartSec) / AUDIO_BUFFER_BLOCK_SEC);
        let blk = Math.floor(Math.max(0, segSrcEnd - 1e-6) / AUDIO_BUFFER_BLOCK_SEC);
        while (blk >= firstBlk && this.bufferPool.hasCachedBlock(seg.src, sr, blk)) {
          blk -= 1;
        }
        if (blk < firstBlk) continue;
        const prevBlkStart = blk * AUDIO_BUFFER_BLOCK_SEC;
        if (seg.sourceStartSec >= prevBlkStart - 1e-5) continue;
        if (blk <= 0 || this.bufferPool.hasCachedBlock(seg.src, sr, blk - 1)) continue;

        const boundaryTimelineSec = seg.timelineEndSec - (segSrcEnd - prevBlkStart) / rate;
        let candStart = Math.ceil(boundaryTimelineSec * fps - 1e-6);
        while (
          candStart < endFrame - 1 &&
          segSrcEnd - (seg.timelineEndSec - candStart / fps) * rate < prevBlkStart - 1e-6
        ) {
          candStart += 1;
        }
        const candDur = (endFrame - candStart) / fps;
        if (candStart > startFrame && candDur >= minAlignedSec) {
          startFrame = candStart;
        }
      }
    }

    return {
      startSec: startFrame / fps,
      endSec: Math.min(this.totalDurationSec, endFrame / fps),
    };
  }

  private pumpShuttleChunks(): void {
    if (!this.playing || !this.projectId || !this.timelineId || this.shuttleSpeed === 0) return;
    if (this.prefetchingWindowStart !== null) return;
    const speed = this.shuttleSpeed;
    const absSpeed = Math.abs(speed);
    const { chunkTimelineSec: span } = computeShuttleChunkParams(absSpeed);
    const gen = this.playGeneration;

    if (speed > 0) {
      if (this.scheduledUpToSec >= this.totalDurationSec) return;
      const rawStart = Math.max(0, this.scheduledUpToSec);
      const remaining = Math.max(0.1, this.totalDurationSec - rawStart);
      const rawEnd = Math.min(this.totalDurationSec, rawStart + Math.min(span, remaining));
      const aligned = this.alignShuttleWindowToAudioBlocks(rawStart, rawEnd, speed);
      const windowStart = aligned.startSec;
      const dur = Math.max(0.02, aligned.endSec - aligned.startSec);
      this.prefetchingWindowStart = windowStart;
      void this.fetchAndScheduleShuttleChunk(windowStart, dur, speed, gen);
    } else {
      if (this.scheduledUpToSec <= 0) return;
      const rawEnd = Math.max(0, this.scheduledUpToSec);
      const rawDur = Math.min(span, rawEnd);
      if (rawDur <= 0.02) return;
      const rawStart = Math.max(0, rawEnd - rawDur);
      const aligned = this.alignShuttleWindowToAudioBlocks(rawStart, rawEnd, speed);
      const windowStart = aligned.startSec;
      const dur = Math.max(0.02, aligned.endSec - aligned.startSec);
      this.prefetchingWindowStart = windowStart;
      void this.fetchAndScheduleShuttleChunk(windowStart, dur, speed, gen);
    }
  }

  private async prepareRealtimeWindow(
    doc: ProjectDoc,
    timelineId: string,
    windowStartSec: number,
    windowDurationSec: number,
    sampleRate: number,
    signal?: AbortSignal,
  ): Promise<{
    rangeStartFrame: number;
    rangeEndFrame: number;
    windowStartAlignedSec: number;
    windowEndSec: number;
    fps: number;
    sampleRate: number;
    segments: PreparedSegment[];
  }> {
    const tl = doc.timelines[timelineId];
    if (!tl) {
      throw new Error(`Timeline "${timelineId}" missing`);
    }
    const fps = Math.max(1, tl.fps);
    const rangeStartFrame = Math.max(0, Math.floor(windowStartSec * fps + 1e-4));
    const rangeEndFrame = Math.max(
      rangeStartFrame + 1,
      Math.ceil((windowStartSec + windowDurationSec) * fps - 1e-4),
    );
    const windowStartAlignedSec = rangeStartFrame / fps;
    const windowEndSec = Math.min(this.totalDurationSec, rangeEndFrame / fps);

    const plan = planAudioMix(doc, timelineId, {
      rangeStartFrame,
      rangeEndFrame,
      sampleRate,
    });

    if (plan.segments.length > MAX_REALTIME_SEGMENTS_PER_WINDOW) {
      throw new Error('REALTIME_SEGMENT_CAP_EXCEEDED');
    }

    if (plan.segments.length === 0) {
      return {
        rangeStartFrame,
        rangeEndFrame,
        windowStartAlignedSec,
        windowEndSec,
        fps,
        sampleRate,
        segments: [],
      };
    }

    const segments = await Promise.all(
      plan.segments.map(async (seg): Promise<PreparedSegment> => {
        const sortedKfs =
          seg.volumeKeyframes && seg.volumeKeyframes.length >= 2
            ? [...seg.volumeKeyframes].sort((a, b) => a.frame - b.frame)
            : seg.volumeKeyframes;
        const evalSeg =
          sortedKfs !== seg.volumeKeyframes ? { ...seg, volumeKeyframes: sortedKfs } : seg;

        const segDurSec = Math.max(0.001, seg.timelineEndSec - seg.timelineStartSec);
        const item = tl.items[seg.itemId];
        const trk = item ? tl.tracks[item.track] : undefined;
        const volKfs = item?.keyframes?.volume;
        const hasVolumeKeyframes = Boolean(sortedKfs && sortedKfs.length >= 2);
        const itemScalar = hasVolumeKeyframes
          ? 1
          : volKfs?.length === 1
            ? clampScalar(volKfs[0]!.value, 0, 2)
            : clampScalar(item?.volume ?? 1, 0, 2);
        const db = trk?.audioRouting?.gainDb ?? 0;
        const trackGain = 10 ** (clampScalar(db, -60, 12) / 20);
        const initialScalarGain = itemScalar * trackGain;

        if (Math.abs(seg.playbackRate - 1) < 1e-4) {
          const slice = await this.bufferPool.sliceAssetPcm(
            seg.src,
            seg.sourceStartSec,
            segDurSec,
            sampleRate,
            signal,
          );
          return {
            seg: evalSeg,
            left: slice.left,
            right: slice.right,
            frameCount: slice.frameCount,
            itemId: seg.itemId,
            trackId: item?.track ?? '',
            initialScalarGain,
            hasVolumeKeyframes,
          };
        }

        // Padded WSOLA context (>= winSize before/after) prevents zero-sample & tail-clamp glitches at chunk boundaries
        const padSourceSec = Math.max(0.08, 0.08 * seg.playbackRate);
        const padded = await this.bufferPool.sliceAssetPcmPadded(
          seg.src,
          seg.sourceStartSec,
          seg.sourceDurationSec,
          padSourceSec,
          padSourceSec,
          sampleRate,
          signal,
        );
        const interleaved = interleaveStereo(padded.left, padded.right, padded.frameCount);
        const stretched = renderPitchPreservedShuttlePcm(
          interleaved,
          sampleRate,
          seg.playbackRate,
          2,
        );
        const padOutFrames = Math.round(padded.actualPadBeforeFrames / seg.playbackRate);
        const targetFrames = Math.max(1, Math.round(segDurSec * sampleRate));
        const { left, right } = sliceDeinterleaveStereo(stretched, padOutFrames, targetFrames);

        return {
          seg: evalSeg,
          left,
          right,
          frameCount: targetFrames,
          itemId: seg.itemId,
          trackId: item?.track ?? '',
          initialScalarGain,
          hasVolumeKeyframes,
        };
      }),
    );

    return {
      rangeStartFrame,
      rangeEndFrame,
      windowStartAlignedSec,
      windowEndSec,
      fps,
      sampleRate,
      segments,
    };
  }

  private schedulePreparedRealtimeSegments(
    segments: PreparedSegment[],
    windowEndSec: number,
    fps: number,
    sampleRate: number,
    gen: number,
    isStartupAnchor: boolean,
  ): void {
    if (!this.playing || gen !== this.playGeneration || !this.ctx || !this.gainNode) {
      return;
    }

    if (segments.length === 0) {
      if (isStartupAnchor && !this.clockAnchored) {
        this.anchorCtxTime = this.ctx.currentTime;
        this.clockAnchored = true;
      }
      this.scheduledUpToSec = Math.max(this.scheduledUpToSec, windowEndSec);
      return;
    }

    // Build all AudioBuffers first so anchorNow isn't stale before scheduling
    const built = segments.map((item) => {
      const audioBuf = this.ctx!.createBuffer(2, Math.max(1, item.frameCount), sampleRate);
      if (item.frameCount > 0) {
        audioBuf.getChannelData(0).set(item.left.subarray(0, item.frameCount));
        audioBuf.getChannelData(1).set(item.right.subarray(0, item.frameCount));
      }
      return { item, audioBuf };
    });

    let anchorNow = this.anchorCtxTime;
    if (isStartupAnchor && !this.clockAnchored) {
      anchorNow = this.ctx.currentTime;
      this.anchorCtxTime = anchorNow;
      this.clockAnchored = true;
    }

    for (const { item, audioBuf } of built) {
      const segDurSec = Math.max(0.001, item.seg.timelineEndSec - item.seg.timelineStartSec);
      const segCtxStart = anchorNow + (item.seg.timelineStartSec - this.anchorMediaSec);
      const now = this.ctx.currentTime;
      let effStart = segCtxStart;
      let skipSec = 0;
      if (effStart < now) {
        skipSec = now - effStart;
        effStart = now;
      }
      const effDur = segDurSec - skipSec;
      if (effDur <= 1e-4 || skipSec >= audioBuf.duration) {
        continue;
      }

      const curve = sampleSegmentGainCurve(item.seg, skipSec, segDurSec, fps);
      const source = this.ctx.createBufferSource();
      source.buffer = audioBuf;
      source.playbackRate.value = 1.0;

      const envGainNode = this.ctx.createGain();
      const liveGainNode = this.ctx.createGain();
      liveGainNode.gain.value = 1.0;

      const schedNow = this.ctx.currentTime;
      if (effStart < schedNow) {
        effStart = schedNow;
      }
      if (effDur >= 0.002 && curve.length >= 2) {
        try {
          envGainNode.gain.setValueCurveAtTime(curve, effStart, effDur);
        } catch {
          envGainNode.gain.setValueAtTime(curve[0] ?? item.seg.gain, effStart);
        }
      } else {
        envGainNode.gain.setValueAtTime(curve[0] ?? item.seg.gain, effStart);
      }

      source.connect(envGainNode);
      envGainNode.connect(liveGainNode);
      liveGainNode.connect(this.gainNode);

      if (skipSec > 0) {
        source.start(effStart, skipSec);
      } else {
        source.start(effStart);
      }

      const chunkEntry: ScheduledChunk = {
        windowStartSec: item.seg.timelineStartSec,
        durationSec: effDur,
        source,
        envGainNode,
        liveGainNode,
        itemId: item.itemId,
        trackId: item.trackId,
        initialScalarGain: item.initialScalarGain,
        hasVolumeKeyframes: item.hasVolumeKeyframes,
      };
      this.activeSources.push(chunkEntry);
      source.onended = () => {
        this.activeSources = this.activeSources.filter((s) => s.source !== source);
        try {
          source.disconnect();
          envGainNode.disconnect();
          liveGainNode.disconnect();
        } catch {
          // ignore cleanup disconnect
        }
      };
    }

    if (this.projectDoc && this.timelineId) {
      this.applyLiveScalarGains(this.projectDoc, this.timelineId);
    }
    this.scheduledUpToSec = Math.max(this.scheduledUpToSec, windowEndSec);
  }

  private computeSafeShuttlePad(
    doc: ProjectDoc,
    timelineId: string,
    desiredStart: number,
    desiredEnd: number,
    requestedPadSec: number,
    sampleRate: number,
  ): { padBeforeSec: number; padAfterSec: number } {
    const tl = doc.timelines[timelineId];
    if (!tl || requestedPadSec <= 0) {
      return { padBeforeSec: 0, padAfterSec: 0 };
    }
    const fps = Math.max(1, tl.fps);
    const coreStartFrame = Math.max(0, Math.floor(desiredStart * fps + 1e-4));
    const coreEndFrame = Math.max(
      coreStartFrame + 1,
      Math.ceil(desiredEnd * fps - 1e-4),
    );
    const coreStartAligned = coreStartFrame / fps;
    const coreEndAligned = Math.min(this.totalDurationSec, coreEndFrame / fps);
    const corePlan = planAudioMix(doc, timelineId, {
      rangeStartFrame: coreStartFrame,
      rangeEndFrame: coreEndFrame,
      sampleRate,
    });
    if (corePlan.segments.length === 0) {
      return { padBeforeSec: 0, padAfterSec: 0 };
    }

    let maxBefore = Math.min(requestedPadSec, coreStartAligned);
    let maxAfter = Math.min(requestedPadSec, Math.max(0, this.totalDurationSec - coreEndAligned));

    for (const seg of corePlan.segments) {
      const rate = Math.max(1e-4, seg.playbackRate);
      const touchesStart = seg.timelineStartSec <= coreStartAligned + requestedPadSec + 1 / fps;
      const touchesEnd = seg.timelineEndSec >= coreEndAligned - requestedPadSec - 1 / fps;
      if (!touchesStart && !touchesEnd) continue;

      const clamped = this.bufferPool.clampPaddingToCachedBlocks(
        seg.src,
        seg.sourceStartSec,
        seg.sourceDurationSec,
        touchesStart ? maxBefore * rate : 0,
        touchesEnd ? maxAfter * rate : 0,
        sampleRate,
      );
      if (touchesStart) {
        maxBefore = Math.min(maxBefore, clamped.padBeforeSec / rate);
      }
      if (touchesEnd) {
        maxAfter = Math.min(maxAfter, clamped.padAfterSec / rate);
      }
    }

    // Quantize inward to whole timeline frames so prepareRealtimeWindow's floor/ceil
    // alignment never rounds outward across an 8s audio block boundary.
    const maxEndFrame = Math.max(coreEndFrame, Math.floor(this.totalDurationSec * fps + 1e-4));
    let safeBeforeFrames = Math.min(coreStartFrame, Math.max(0, Math.floor(maxBefore * fps + 1e-6)));
    let safeAfterFrames = Math.min(
      Math.max(0, maxEndFrame - coreEndFrame),
      Math.max(0, Math.floor(maxAfter * fps + 1e-6)),
    );

    // Avoid pulling an adjacent different clip into the padded window if its blocks aren't cached.
    if (safeBeforeFrames > 0 || safeAfterFrames > 0) {
      const coreItemIds = new Set(corePlan.segments.map((s) => s.itemId));
      const expandedPlan = planAudioMix(doc, timelineId, {
        rangeStartFrame: coreStartFrame - safeBeforeFrames,
        rangeEndFrame: coreEndFrame + safeAfterFrames,
        sampleRate,
      });
      const sr = Math.max(8000, Math.round(sampleRate));
      const blockFrames = AUDIO_BUFFER_BLOCK_SEC * sr;
      for (const seg of expandedPlan.segments) {
        if (coreItemIds.has(seg.itemId)) continue;
        const startFrame = Math.max(0, Math.round(seg.sourceStartSec * sr));
        const endFrame = startFrame + Math.max(1, Math.round(seg.sourceDurationSec * sr));
        const firstBlk = Math.floor(startFrame / blockFrames);
        const lastBlk = Math.floor((endFrame - 1) / blockFrames);
        let allCached = true;
        for (let b = firstBlk; b <= lastBlk; b += 1) {
          if (!this.bufferPool.hasCachedBlock(seg.src, sr, b)) {
            allCached = false;
            break;
          }
        }
        if (!allCached) {
          if (seg.timelineStartSec < coreStartAligned) safeBeforeFrames = 0;
          if (seg.timelineEndSec > coreEndAligned) safeAfterFrames = 0;
        }
      }
    }

    return {
      padBeforeSec: safeBeforeFrames / fps,
      padAfterSec: safeAfterFrames / fps,
    };
  }

  private async mixRealtimeShuttlePcm(
    doc: ProjectDoc,
    timelineId: string,
    windowStartSec: number,
    windowDurationSec: number,
    sampleRate: number,
    padTimelineSec = 0,
    signal?: AbortSignal,
  ): Promise<{
    sampleRate: number;
    channels: number;
    data: Float32Array;
    coreStartSec: number;
    coreEndSec: number;
    padBeforeSec: number;
    padAfterSec: number;
  }> {
    const safePad = Math.max(0, padTimelineSec);
    const desiredStart = Math.max(0, windowStartSec);
    const desiredEnd = Math.min(this.totalDurationSec, desiredStart + windowDurationSec);
    const { padBeforeSec, padAfterSec } = this.computeSafeShuttlePad(
      doc,
      timelineId,
      desiredStart,
      desiredEnd,
      safePad,
      sampleRate,
    );
    const paddedStart = Math.max(0, desiredStart - padBeforeSec);
    const paddedEnd = Math.min(this.totalDurationSec, desiredEnd + padAfterSec);
    const paddedDur = Math.max(0.001, paddedEnd - paddedStart);

    const prepared = await this.prepareRealtimeWindow(
      doc,
      timelineId,
      paddedStart,
      paddedDur,
      sampleRate,
      signal,
    );
    const actualPadBeforeSec = Math.max(0, desiredStart - prepared.windowStartAlignedSec);
    const actualPadAfterSec = Math.max(0, prepared.windowEndSec - desiredEnd);
    const totalWindowSec = Math.max(0.001, prepared.windowEndSec - prepared.windowStartAlignedSec);
    const totalOutFrames = Math.max(1, Math.round(totalWindowSec * sampleRate));
    if (prepared.segments.length === 0) {
      return {
        sampleRate,
        channels: 2,
        data: new Float32Array(0),
        coreStartSec: desiredStart,
        coreEndSec: desiredEnd,
        padBeforeSec: 0,
        padAfterSec: 0,
      };
    }
    const mixed = new Float32Array(totalOutFrames * 2);
    for (const item of prepared.segments) {
      const segDurSec = Math.max(0.001, item.seg.timelineEndSec - item.seg.timelineStartSec);
      const offsetFrames = Math.max(
        0,
        Math.round((item.seg.timelineStartSec - prepared.windowStartAlignedSec) * sampleRate),
      );
      const count = Math.min(item.frameCount, totalOutFrames - offsetFrames);
      if (count <= 0) continue;
      const seg = item.seg;
      const isConstantGain =
        !(seg.fadeInSec > 0) &&
        !(seg.fadeOutSec > 0) &&
        !(seg.crossfades && seg.crossfades.length > 0) &&
        !(seg.volumeKeyframes && seg.volumeKeyframes.length >= 2) &&
        !(seg.duckIntervalsSec && seg.duckIntervalsSec.length > 0);
      if (isConstantGain) {
        const g = evaluateSegmentFullGainAtSec(seg, 0, prepared.fps);
        if (g > 1e-6) {
          const left = item.left;
          const right = item.right;
          for (let i = 0; i < count; i += 1) {
            const dstIdx = (offsetFrames + i) * 2;
            mixed[dstIdx] = mixed[dstIdx]! + (left[i] ?? 0) * g;
            mixed[dstIdx + 1] = mixed[dstIdx + 1]! + (right[i] ?? 0) * g;
          }
        }
        continue;
      }
      const hints = { kf: { idx: 0 }, duck: { idx: 0 } };
      const secPerSample = segDurSec / Math.max(1e-6, item.frameCount);
      const BLOCK = 64;
      const left = item.left;
      const right = item.right;
      let g0 = evaluateSegmentFullGainAtSec(seg, 0, prepared.fps, hints);
      for (let base = 0; base < count; base += BLOCK) {
        const end = Math.min(count, base + BLOCK);
        const span = end - base;
        const g1 = evaluateSegmentFullGainAtSec(seg, end * secPerSample, prepared.fps, hints);
        const dg = (g1 - g0) / Math.max(1, span);
        let g = g0;
        for (let i = base; i < end; i += 1) {
          const dstIdx = (offsetFrames + i) * 2;
          mixed[dstIdx] = mixed[dstIdx]! + (left[i] ?? 0) * g;
          mixed[dstIdx + 1] = mixed[dstIdx + 1]! + (right[i] ?? 0) * g;
          g += dg;
        }
        g0 = g1;
      }
    }
    return {
      sampleRate,
      channels: 2,
      data: mixed,
      coreStartSec: desiredStart,
      coreEndSec: desiredEnd,
      padBeforeSec: actualPadBeforeSec,
      padAfterSec: actualPadAfterSec,
    };
  }

  private async fetchAndScheduleShuttleChunk(
    windowStartSec: number,
    windowDurationSec: number,
    speed: number,
    gen: number,
    isStartupAnchor = false,
  ): Promise<void> {
    const absSpeed = Math.abs(speed);
    try {
      // Pad WSOLA window context so chunk edges don't suffer tail-clamp amplitude/phase clicks
      const padTimelineSec = Math.min(0.16, 0.04 * absSpeed);
      let pcm: {
        sampleRate: number;
        channels: number;
        data: Float32Array;
        coreStartSec?: number;
        coreEndSec?: number;
        padBeforeSec?: number;
        padAfterSec?: number;
      } | null = null;
      if (this.projectDoc && this.bufferPool.hasEndpoint()) {
        try {
          pcm = await this.mixRealtimeShuttlePcm(
            this.projectDoc,
            this.timelineId,
            windowStartSec,
            windowDurationSec,
            AUDIO_DEFAULT_SAMPLE_RATE,
            padTimelineSec,
            this.getPlayAbortSignal(gen),
          );
        } catch {
          pcm = null;
        }
      }
      if (!pcm) {
        pcm = await window.zrjdApi.extractPcmWindow(
          this.projectId,
          this.timelineId,
          windowStartSec,
          windowDurationSec,
        );
      }
      if (!this.playing || gen !== this.playGeneration || !this.ctx || !this.gainNode) {
        return;
      }

      const channels = Math.max(1, pcm.channels || 2);
      const stretched = renderPitchPreservedShuttlePcm(pcm.data, pcm.sampleRate, speed, channels);
      const stretchedFrames = Math.floor(stretched.length / channels);
      const coreStartSec = pcm.coreStartSec ?? windowStartSec;
      const coreEndSec = pcm.coreEndSec ?? windowStartSec + windowDurationSec;
      const coreDurSec = Math.max(0.001, coreEndSec - coreStartSec);
      const hasPad = (pcm.padBeforeSec ?? 0) > 1e-4 || (pcm.padAfterSec ?? 0) > 1e-4;
      const leadingPadSec = speed > 0 ? (pcm.padBeforeSec ?? 0) : (pcm.padAfterSec ?? 0);
      const sliceOffsetFrames = hasPad
        ? Math.min(
            Math.max(0, stretchedFrames - 1),
            Math.max(0, Math.round((leadingPadSec / absSpeed) * pcm.sampleRate)),
          )
        : 0;
      const targetFrames = hasPad
        ? Math.max(0, Math.min(stretchedFrames - sliceOffsetFrames, Math.round((coreDurSec / absSpeed) * pcm.sampleRate)))
        : stretchedFrames;

      if (targetFrames <= 0) {
        if (isStartupAnchor && !this.clockAnchored) {
          this.anchorCtxTime = this.ctx.currentTime;
          this.clockAnchored = true;
        }
        this.scheduledUpToSec =
          speed > 0
            ? Math.max(this.scheduledUpToSec, coreEndSec)
            : Math.min(this.scheduledUpToSec, coreStartSec);
        return;
      }

      const audioBuf = this.ctx.createBuffer(channels, targetFrames, pcm.sampleRate);
      if (channels === 2) {
        const ch0 = audioBuf.getChannelData(0);
        const ch1 = audioBuf.getChannelData(1);
        const baseOff = sliceOffsetFrames * 2;
        for (let i = 0; i < targetFrames; i += 1) {
          const idx = baseOff + i * 2;
          ch0[i] = stretched[idx] ?? 0;
          ch1[i] = stretched[idx + 1] ?? 0;
        }
      } else {
        for (let ch = 0; ch < channels; ch += 1) {
          const chData = audioBuf.getChannelData(ch);
          for (let i = 0; i < targetFrames; i += 1) {
            chData[i] = stretched[(sliceOffsetFrames + i) * channels + ch] ?? 0;
          }
        }
      }

      // Apply a symmetrical 3ms half-Hann micro-declick fade whenever a chunk boundary
      // lacked WSOLA padding (or when the preceding chunk faded out at this exact seam)
      // so adjacent shuttle chunks never produce a step-jump click.
      const leadEdgeSec = speed > 0 ? coreStartSec : coreEndSec;
      const trailEdgeSec = speed > 0 ? coreEndSec : coreStartSec;
      const prevEdgeFaded =
        !isStartupAnchor &&
        this.lastShuttleEdgeFadedAtSec !== null &&
        Math.abs(this.lastShuttleEdgeFadedAtSec - leadEdgeSec) < 0.02;
      const leadingUnpadded =
        ((speed > 0 ? (pcm.padBeforeSec ?? 0) : (pcm.padAfterSec ?? 0)) <= 1e-4 &&
          (speed > 0 ? coreStartSec > 1e-4 : coreEndSec < this.totalDurationSec - 1e-4)) ||
        prevEdgeFaded;
      const trailingUnpadded =
        (speed > 0 ? (pcm.padAfterSec ?? 0) : (pcm.padBeforeSec ?? 0)) <= 1e-4 &&
        (speed > 0 ? coreEndSec < this.totalDurationSec - 1e-4 : coreStartSec > 1e-4);
      const fadeSamples = Math.min(Math.floor(targetFrames / 4), Math.round(pcm.sampleRate * 0.003));
      if (fadeSamples >= 8 && (leadingUnpadded || trailingUnpadded)) {
        for (let ch = 0; ch < channels; ch += 1) {
          const chData = audioBuf.getChannelData(ch);
          if (leadingUnpadded) {
            for (let i = 0; i < fadeSamples; i += 1) {
              const g = 0.5 * (1 - Math.cos((Math.PI * (i + 0.5)) / fadeSamples));
              chData[i] = chData[i]! * g;
            }
          }
          if (trailingUnpadded) {
            const base = targetFrames - fadeSamples;
            for (let i = 0; i < fadeSamples; i += 1) {
              const g = 0.5 * (1 + Math.cos((Math.PI * (i + 0.5)) / fadeSamples));
              chData[base + i] = chData[base + i]! * g;
            }
          }
        }
      }
      this.lastShuttleEdgeFadedAtSec = fadeSamples >= 8 && trailingUnpadded ? trailEdgeSec : null;

      const chunkDur = targetFrames / pcm.sampleRate;
      let startAt = 0;
      let startOffset = 0;
      let shouldStart = false;
      if (isStartupAnchor && !this.clockAnchored) {
        const anchorNow = this.ctx.currentTime;
        this.anchorMediaSec = leadEdgeSec;
        this.anchorCtxTime = anchorNow;
        this.clockAnchored = true;
        startAt = anchorNow;
        shouldStart = true;
      } else {
        const targetCtxStart =
          speed > 0
            ? this.anchorCtxTime + (coreStartSec - this.anchorMediaSec) / absSpeed
            : this.anchorCtxTime + (this.anchorMediaSec - coreEndSec) / absSpeed;
        const now = this.ctx.currentTime;
        if (targetCtxStart >= now) {
          startAt = targetCtxStart;
          shouldStart = true;
        } else {
          const offset = now - targetCtxStart;
          if (offset < audioBuf.duration) {
            startAt = now;
            startOffset = offset;
            shouldStart = true;
          }
        }
      }

      if (shouldStart) {
        const source = this.ctx.createBufferSource();
        source.buffer = audioBuf;
        source.playbackRate.value = 1.0; // Pitch preserved via WSOLA PCM stretching
        source.connect(this.gainNode);
        if (startOffset > 0) source.start(startAt, startOffset);
        else source.start(startAt);
        this.activeSources.push({ windowStartSec: coreStartSec, durationSec: chunkDur, source });
        source.onended = () => {
          this.activeSources = this.activeSources.filter((s) => s.source !== source);
          try {
            source.disconnect();
          } catch {
            // ignore
          }
        };
      }

      this.scheduledUpToSec = trailEdgeSec;
    } catch {
      if (this.playing && gen === this.playGeneration) {
        if (isStartupAnchor && this.ctx && !this.clockAnchored) {
          this.anchorCtxTime = this.ctx.currentTime;
          this.clockAnchored = true;
        }
        this.scheduledUpToSec =
          speed > 0
            ? Math.max(this.scheduledUpToSec, windowStartSec + windowDurationSec)
            : Math.min(this.scheduledUpToSec, windowStartSec);
      }
    } finally {
      if (gen === this.playGeneration) {
        this.prefetchingWindowStart = null;
      }
    }
  }

  private pumpChunks(): void {
    if (!this.playing || !this.projectId || !this.timelineId) return;
    if (this.scheduledUpToSec >= this.totalDurationSec) return;
    const windowStart = Math.max(0, this.scheduledUpToSec);
    if (this.prefetchingWindowStart !== null) return;
    const remaining = Math.max(0.1, this.totalDurationSec - windowStart);
    const dur = Math.min(CHUNK_DURATION_SEC, remaining);
    const gen = this.playGeneration;
    this.prefetchingWindowStart = windowStart;

    void this.fetchAndScheduleChunk(windowStart, dur, gen);
  }

  private async fetchAndScheduleChunk(
    windowStartSec: number,
    windowDurationSec: number,
    gen: number,
    isStartupAnchor = false,
  ): Promise<void> {
    try {
      // Primary path: Jianying-style per-asset independent decode + real-time WebAudio mixing
      if (this.projectDoc && this.bufferPool.hasEndpoint()) {
        try {
          const prepared = await this.prepareRealtimeWindow(
            this.projectDoc,
            this.timelineId,
            windowStartSec,
            windowDurationSec,
            AUDIO_DEFAULT_SAMPLE_RATE,
            this.getPlayAbortSignal(gen),
          );
          if (!this.playing || gen !== this.playGeneration || !this.ctx || !this.gainNode) {
            return;
          }
          this.schedulePreparedRealtimeSegments(
            prepared.segments,
            prepared.windowEndSec,
            prepared.fps,
            prepared.sampleRate,
            gen,
            isStartupAnchor,
          );
          return;
        } catch {
          // Automatic fallback to AudioMixPlanner.extractPcmWindow (e.g. fetch failure, missing/corrupt file, or >32 segments)
          if (!this.playing || gen !== this.playGeneration || !this.ctx || !this.gainNode) {
            return;
          }
        }
      }

      const pcm = await window.zrjdApi.extractPcmWindow(
        this.projectId,
        this.timelineId,
        windowStartSec,
        windowDurationSec,
      );
      if (!this.playing || gen !== this.playGeneration || !this.ctx || !this.gainNode) {
        return;
      }

      const channels = Math.max(1, pcm.channels || 2);
      const frameCount = Math.floor(pcm.data.length / channels);
      if (frameCount <= 0) {
        if (isStartupAnchor && !this.clockAnchored) {
          this.anchorCtxTime = this.ctx.currentTime;
          this.clockAnchored = true;
        }
        this.scheduledUpToSec = Math.max(this.scheduledUpToSec, windowStartSec + windowDurationSec);
        return;
      }

      const audioBuf = this.ctx.createBuffer(channels, frameCount, pcm.sampleRate);
      for (let ch = 0; ch < channels; ch += 1) {
        const chData = audioBuf.getChannelData(ch);
        for (let i = 0; i < frameCount; i += 1) {
          chData[i] = pcm.data[i * channels + ch] ?? 0;
        }
      }

      const chunkDur = frameCount / pcm.sampleRate;
      let startAt = 0;
      let startOffset = 0;
      let shouldStart = false;
      if (isStartupAnchor && !this.clockAnchored) {
        const anchorNow = this.ctx.currentTime;
        this.anchorCtxTime = anchorNow;
        this.clockAnchored = true;
        startAt = anchorNow;
        shouldStart = true;
      } else {
        const targetCtxStart = this.anchorCtxTime + (windowStartSec - this.anchorMediaSec);
        const now = this.ctx.currentTime;
        if (targetCtxStart >= now) {
          startAt = targetCtxStart;
          shouldStart = true;
        } else {
          const offset = now - targetCtxStart;
          if (offset < audioBuf.duration) {
            startAt = now;
            startOffset = offset;
            shouldStart = true;
          }
        }
      }

      if (shouldStart) {
        const source = this.ctx.createBufferSource();
        source.buffer = audioBuf;
        source.connect(this.gainNode);
        if (startOffset > 0) source.start(startAt, startOffset);
        else source.start(startAt);
        this.activeSources.push({ windowStartSec, durationSec: chunkDur, source });
        source.onended = () => {
          this.activeSources = this.activeSources.filter((s) => s.source !== source);
          try {
            source.disconnect();
          } catch {
            // ignore
          }
        };
      }

      this.scheduledUpToSec = windowStartSec + Math.max(windowDurationSec, chunkDur);
    } catch {
      // Non-fatal: keep video clock running smoothly even if audio extraction fails
      if (this.playing && gen === this.playGeneration) {
        if (isStartupAnchor && this.ctx && !this.clockAnchored) {
          this.anchorCtxTime = this.ctx.currentTime;
          this.clockAnchored = true;
        }
        this.scheduledUpToSec = Math.max(this.scheduledUpToSec, windowStartSec + windowDurationSec);
      }
    } finally {
      if (gen === this.playGeneration) {
        this.prefetchingWindowStart = null;
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    AudioPlaybackEngine.activeInstances.delete(this);
    this.cancelPausedPrebuffer();
    this.prebufferedWindow = null;
    this.pause();
    this.cancelPausedPrebuffer();
    this.bufferPool.dispose();
    this.scrubBurstDurationMs = 0;
    try {
      this.splitterNode?.disconnect();
      this.leftAnalyser?.disconnect();
      this.rightAnalyser?.disconnect();
      this.gainNode?.disconnect();
    } catch {
      // ignore disconnect errors on teardown
    }
    this.splitterNode = null;
    this.leftAnalyser = null;
    this.rightAnalyser = null;
    this.leftSampleBuf = null;
    this.rightSampleBuf = null;
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.gainNode = null;
    }
  }
}
