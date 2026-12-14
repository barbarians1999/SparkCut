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
import { AudioAssetBufferPool } from './AudioAssetBufferPool';

const CHUNK_DURATION_SEC = 8;
const PREFETCH_LEAD_SEC = 4;
const PAUSED_PREBUFFER_SEC = 6;
const PAUSED_PREBUFFER_DEBOUNCE_MS = 60;
const MAX_REALTIME_SEGMENTS_PER_WINDOW = 32;
const GAIN_CURVE_CONTROL_HZ = 180;
const METER_FLOOR_DB = -60;
const METER_CLIP_DB = -0.2;
const METER_FFT_SIZE = 1024;

function clampScalar(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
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

  const hann = new Float32Array(winSize);
  for (let i = 0; i < winSize; i += 1) {
    // Half-sample shifted Hann preserves exact 50% COLA (=1.0) while avoiding hann[0] === 0
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * (i + 0.5)) / winSize));
  }

  const out = new Float32Array(outFrames * ch);
  const winSum = new Float32Array(outFrames);

  let mono: Float32Array;
  if (ch === 1) {
    mono = src;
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
      let refEnergy = 0;
      for (let i = 0; i < cmpLen; i += 2) {
        const r = mono[naturalPos + i]!;
        refEnergy += r * r;
      }
      if (refEnergy > 1e-10) {
        let coarseBest = nominalTarget;
        for (let pos = searchLo; pos <= searchHi; pos += 2) {
          let dot = 0;
          let candEnergy = 0;
          for (let i = 0; i < cmpLen; i += 2) {
            const r = mono[naturalPos + i]!;
            const s = mono[pos + i]!;
            dot += r * s;
            candEnergy += s * s;
          }
          const score = candEnergy > 1e-10 ? dot / Math.sqrt(refEnergy * candEnergy) : -1;
          if (score > bestScore) {
            bestScore = score;
            coarseBest = pos;
          }
        }
        bestPos = coarseBest;
        bestScore = -Infinity;
        const fineLo = Math.max(searchLo, coarseBest - 2);
        const fineHi = Math.min(searchHi, coarseBest + 2);
        for (let pos = fineLo; pos <= fineHi; pos += 1) {
          let dot = 0;
          let candEnergy = 0;
          for (let i = 0; i < cmpLen; i += 1) {
            const r = mono[naturalPos + i]!;
            const s = mono[pos + i]!;
            dot += r * s;
            candEnergy += s * s;
          }
          const denom = Math.sqrt(candEnergy);
          const score = denom > 1e-10 ? dot / denom : -1;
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
  private zeroVolumeItemIds = new Set<string>();
  private readonly bufferPool = new AudioAssetBufferPool();
  private prebufferedWindow: PreparedAudioWindow | null = null;
  private prebufferTimer: ReturnType<typeof setTimeout> | null = null;
  private prebufferSeq = 0;
  private prebufferInFlight: Promise<void> | null = null;

  // Master clock anchors: mediaTimeSec = anchorMediaSec + (audioCtx.currentTime - anchorCtxTime) * rate
  private anchorMediaSec = 0;
  private anchorCtxTime = 0;
  private clockAnchored = false;

  private activeSources: ScheduledChunk[] = [];
  private scheduledUpToSec = 0;
  private prefetchingWindowStart: number | null = null;
  private playGeneration = 0;
  private playToken = 0;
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
        this.playGeneration += 1;
        const gen = this.playGeneration;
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
      this.prebufferedWindow = null;
      this.zeroVolumeItemIds.clear();
    }
    if (changed && this.playing) {
      const cur = Math.max(0, Math.min(this.totalDurationSec, this.getCurrentTimeSec()));
      this.stopSources();
      this.playGeneration += 1;
      const gen = this.playGeneration;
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

  async play(fromSec: number): Promise<void> {
    this.cancelPausedPrebuffer();
    const token = ++this.playToken;
    this.stopSources();
    this.playGeneration += 1;
    const gen = this.playGeneration;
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
    this.cancelPausedPrebuffer();
    const token = ++this.playToken;
    this.stopSources();
    this.playGeneration += 1;
    const gen = this.playGeneration;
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
    this.playGeneration += 1;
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
      this.playGeneration += 1;
      const gen = this.playGeneration;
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
  }

  private schedulePausedPrebuffer(playheadSec: number): void {
    if (this.playing || !this.projectDoc || !this.bufferPool.hasEndpoint() || this.totalDurationSec <= 0) {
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
      if (seq !== this.prebufferSeq || this.playing) return;
      void this.prebufferAt(clamped);
    }, PAUSED_PREBUFFER_DEBOUNCE_MS);
  }

  async prebufferAt(playheadSec: number): Promise<void> {
    if (this.playing || !this.projectDoc || !this.bufferPool.hasEndpoint() || this.totalDurationSec <= 0) {
      return;
    }
    const clamped = Math.max(0, Math.min(this.totalDurationSec, playheadSec));
    if (clamped >= this.totalDurationSec) return;
    const fp = this.fullFingerprint;
    const doc = this.projectDoc;
    const timelineId = this.timelineId;
    const dur = Math.min(PAUSED_PREBUFFER_SEC, Math.max(0.1, this.totalDurationSec - clamped));
    const seq = ++this.prebufferSeq;

    let run!: Promise<void>;
    run = (async () => {
      try {
        const prepared = await this.prepareRealtimeWindow(
          doc,
          timelineId,
          clamped,
          dur,
          AUDIO_DEFAULT_SAMPLE_RATE,
        );
        if (this.playing || seq !== this.prebufferSeq || this.fullFingerprint !== fp) {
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
      if (this.shuttleSpeed > 0) {
        if (this.totalDurationSec <= 0 || cur >= this.totalDurationSec) {
          this.pause();
          return;
        }
        if (this.scheduledUpToSec - cur <= PREFETCH_LEAD_SEC * Math.abs(this.shuttleSpeed)) {
          this.pumpShuttleChunks();
        }
      } else {
        if (this.totalDurationSec <= 0 || cur <= 0) {
          this.pause();
          return;
        }
        if (cur - this.scheduledUpToSec <= PREFETCH_LEAD_SEC * Math.abs(this.shuttleSpeed)) {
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
      const span = Math.min(CHUNK_DURATION_SEC, Math.max(6, 4 * absSpeed));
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
        const windowStart = Math.max(0, anchorSec);
        const remaining = Math.max(0.1, this.totalDurationSec - windowStart);
        const dur = Math.min(span, remaining);
        this.prefetchingWindowStart = windowStart;
        await this.fetchAndScheduleShuttleChunk(windowStart, dur, speed, gen, true);
        if (
          this.playing &&
          token === this.playToken &&
          gen === this.playGeneration &&
          this.clockAnchored &&
          this.scheduledUpToSec < this.totalDurationSec &&
          this.scheduledUpToSec - this.getCurrentTimeSec() <= PREFETCH_LEAD_SEC * absSpeed
        ) {
          this.pumpShuttleChunks();
        }
      } else {
        const windowEnd = Math.max(0, anchorSec);
        const dur = Math.min(span, windowEnd);
        if (dur <= 0.02) {
          this.anchorCtxTime = this.ctx.currentTime;
          this.clockAnchored = true;
          return;
        }
        const windowStart = Math.max(0, windowEnd - dur);
        this.prefetchingWindowStart = windowStart;
        await this.fetchAndScheduleShuttleChunk(windowStart, dur, speed, gen, true);
        if (
          this.playing &&
          token === this.playToken &&
          gen === this.playGeneration &&
          this.clockAnchored &&
          this.scheduledUpToSec > 0 &&
          this.getCurrentTimeSec() - this.scheduledUpToSec <= PREFETCH_LEAD_SEC * absSpeed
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
  }

  private pumpShuttleChunks(): void {
    if (!this.playing || !this.projectId || !this.timelineId || this.shuttleSpeed === 0) return;
    if (this.prefetchingWindowStart !== null) return;
    const speed = this.shuttleSpeed;
    const absSpeed = Math.abs(speed);
    const span = Math.min(CHUNK_DURATION_SEC, Math.max(6, 4 * absSpeed));
    const gen = this.playGeneration;

    if (speed > 0) {
      if (this.scheduledUpToSec >= this.totalDurationSec) return;
      const windowStart = Math.max(0, this.scheduledUpToSec);
      const remaining = Math.max(0.1, this.totalDurationSec - windowStart);
      const dur = Math.min(span, remaining);
      this.prefetchingWindowStart = windowStart;
      void this.fetchAndScheduleShuttleChunk(windowStart, dur, speed, gen);
    } else {
      if (this.scheduledUpToSec <= 0) return;
      const windowEnd = Math.max(0, this.scheduledUpToSec);
      const dur = Math.min(span, windowEnd);
      if (dur <= 0.02) return;
      const windowStart = Math.max(0, windowEnd - dur);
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

  private async mixRealtimeShuttlePcm(
    doc: ProjectDoc,
    timelineId: string,
    windowStartSec: number,
    windowDurationSec: number,
    sampleRate: number,
  ): Promise<{ sampleRate: number; channels: number; data: Float32Array }> {
    const prepared = await this.prepareRealtimeWindow(
      doc,
      timelineId,
      windowStartSec,
      windowDurationSec,
      sampleRate,
    );
    const totalWindowSec = Math.max(0.001, prepared.windowEndSec - prepared.windowStartAlignedSec);
    const totalOutFrames = Math.max(1, Math.round(totalWindowSec * sampleRate));
    if (prepared.segments.length === 0) {
      return { sampleRate, channels: 2, data: new Float32Array(0) };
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
      const hints = { kf: { idx: 0 }, duck: { idx: 0 } };
      for (let i = 0; i < count; i += 1) {
        const localSec = (i / sampleRate) * (segDurSec / Math.max(1e-6, item.frameCount / sampleRate));
        const g = evaluateSegmentFullGainAtSec(item.seg, localSec, prepared.fps, hints);
        const dstIdx = (offsetFrames + i) * 2;
        mixed[dstIdx] = mixed[dstIdx]! + (item.left[i] ?? 0) * g;
        mixed[dstIdx + 1] = mixed[dstIdx + 1]! + (item.right[i] ?? 0) * g;
      }
    }
    return { sampleRate, channels: 2, data: mixed };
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
      let pcm: { sampleRate: number; channels: number; data: Float32Array } | null = null;
      if (this.projectDoc && this.bufferPool.hasEndpoint()) {
        try {
          pcm = await this.mixRealtimeShuttlePcm(
            this.projectDoc,
            this.timelineId,
            windowStartSec,
            windowDurationSec,
            AUDIO_DEFAULT_SAMPLE_RATE,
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
      const frameCount = Math.floor(stretched.length / channels);
      if (frameCount <= 0) {
        if (isStartupAnchor && !this.clockAnchored) {
          this.anchorCtxTime = this.ctx.currentTime;
          this.clockAnchored = true;
        }
        this.scheduledUpToSec =
          speed > 0
            ? Math.max(this.scheduledUpToSec, windowStartSec + windowDurationSec)
            : Math.min(this.scheduledUpToSec, windowStartSec);
        return;
      }

      const audioBuf = this.ctx.createBuffer(channels, frameCount, pcm.sampleRate);
      for (let ch = 0; ch < channels; ch += 1) {
        const chData = audioBuf.getChannelData(ch);
        for (let i = 0; i < frameCount; i += 1) {
          chData[i] = stretched[i * channels + ch] ?? 0;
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
        const targetCtxStart =
          speed > 0
            ? this.anchorCtxTime + (windowStartSec - this.anchorMediaSec) / absSpeed
            : this.anchorCtxTime + (this.anchorMediaSec - (windowStartSec + windowDurationSec)) / absSpeed;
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

      this.scheduledUpToSec =
        speed > 0
          ? windowStartSec + windowDurationSec
          : windowStartSec;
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
