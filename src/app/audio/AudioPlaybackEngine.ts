// 15-second windowed PCM streaming audio engine with sample-accurate master clock.
// Never decodes whole 10+ minute audio files in RAM.

const CHUNK_DURATION_SEC = 15;
const PREFETCH_LEAD_SEC = 4;
const METER_FLOOR_DB = -60;
const METER_CLIP_DB = -0.2;
const METER_FFT_SIZE = 1024;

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
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / winSize));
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
    if (ws > 1e-6 && Math.abs(ws - 1) > 1e-5) {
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

  // Master clock anchors: mediaTimeSec = anchorMediaSec + (audioCtx.currentTime - anchorCtxTime) * rate
  private anchorMediaSec = 0;
  private anchorCtxTime = 0;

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

  setTimeline(projectId: string, timelineId: string, totalDurationSec: number): void {
    const changed = this.projectId !== projectId || this.timelineId !== timelineId;
    this.projectId = projectId;
    this.timelineId = timelineId;
    this.totalDurationSec = Math.max(0, totalDurationSec);
    if (changed && this.playing) {
      const cur = this.getCurrentTimeSec();
      this.stopSources();
      this.anchorMediaSec = cur;
      if (this.ctx) this.anchorCtxTime = this.ctx.currentTime;
      this.scheduledUpToSec = cur;
      this.pumpChunks();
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
    if (!this.playing || !this.ctx) {
      return this.anchorMediaSec;
    }
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchorCtxTime);
    const rate = this.shuttleSpeed !== 0 ? this.shuttleSpeed : 1;
    return Math.max(0, Math.min(this.totalDurationSec, this.anchorMediaSec + elapsed * rate));
  }

  async play(fromSec: number): Promise<void> {
    const token = ++this.playToken;
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    if (token !== this.playToken) return;
    this.stopSources();
    this.playGeneration += 1;
    this.shuttleSpeed = 0;
    const clamped = Math.max(0, Math.min(this.totalDurationSec, fromSec));
    this.anchorMediaSec = clamped;
    this.anchorCtxTime = ctx.currentTime;
    this.scheduledUpToSec = clamped;
    this.playing = true;
    this.pumpChunks();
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
    const token = ++this.playToken;
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    if (token !== this.playToken) return;
    this.stopSources();
    this.playGeneration += 1;
    this.shuttleSpeed = speed;
    const clamped = Math.max(0, Math.min(this.totalDurationSec, fromSec));
    this.anchorMediaSec = clamped;
    this.anchorCtxTime = ctx.currentTime;
    this.scheduledUpToSec = clamped;
    this.playing = true;
    this.pumpShuttleChunks();
  }

  stopShuttle(): number {
    if (this.shuttleSpeed === 0) return this.getCurrentTimeSec();
    return this.pause();
  }

  pause(): number {
    this.playToken += 1;
    const cur = this.getCurrentTimeSec();
    this.playing = false;
    this.shuttleSpeed = 0;
    this.playGeneration += 1;
    this.anchorMediaSec = cur;
    this.stopSources();
    return cur;
  }

  seek(toSec: number): void {
    const clamped = Math.max(0, Math.min(this.totalDurationSec, toSec));
    this.anchorMediaSec = clamped;
    if (this.playing && this.ctx) {
      this.stopSources();
      this.playGeneration += 1;
      this.anchorCtxTime = this.ctx.currentTime;
      this.scheduledUpToSec = clamped;
      if (this.shuttleSpeed !== 0) {
        this.pumpShuttleChunks();
      } else {
        this.pumpChunks();
      }
    }
  }

  tick(): void {
    if (!this.playing) return;
    const cur = this.getCurrentTimeSec();
    if (this.shuttleSpeed !== 0) {
      if (this.shuttleSpeed > 0) {
        if (cur >= this.totalDurationSec && this.totalDurationSec > 0) {
          this.pause();
          return;
        }
        if (this.scheduledUpToSec - cur <= PREFETCH_LEAD_SEC * Math.abs(this.shuttleSpeed)) {
          this.pumpShuttleChunks();
        }
      } else {
        if (cur <= 0) {
          this.pause();
          return;
        }
        if (cur - this.scheduledUpToSec <= PREFETCH_LEAD_SEC * Math.abs(this.shuttleSpeed)) {
          this.pumpShuttleChunks();
        }
      }
      return;
    }
    if (cur >= this.totalDurationSec && this.totalDurationSec > 0) {
      this.pause();
      return;
    }
    if (this.scheduledUpToSec - cur <= PREFETCH_LEAD_SEC) {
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

  private async fetchAndScheduleShuttleChunk(
    windowStartSec: number,
    windowDurationSec: number,
    speed: number,
    gen: number,
  ): Promise<void> {
    const absSpeed = Math.abs(speed);
    try {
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
      const stretched = renderPitchPreservedShuttlePcm(pcm.data, pcm.sampleRate, speed, channels);
      const frameCount = Math.floor(stretched.length / channels);
      if (frameCount <= 0) {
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

      const source = this.ctx.createBufferSource();
      source.buffer = audioBuf;
      source.playbackRate.value = 1.0; // Pitch preserved via WSOLA PCM stretching
      source.connect(this.gainNode);

      const targetCtxStart =
        speed > 0
          ? this.anchorCtxTime + (windowStartSec - this.anchorMediaSec) / absSpeed
          : this.anchorCtxTime + (this.anchorMediaSec - (windowStartSec + windowDurationSec)) / absSpeed;
      const now = this.ctx.currentTime;
      if (targetCtxStart >= now) {
        source.start(targetCtxStart);
      } else {
        const offset = now - targetCtxStart;
        if (offset < audioBuf.duration) {
          source.start(now, offset);
        }
      }

      const chunkDur = frameCount / pcm.sampleRate;
      this.activeSources.push({ windowStartSec, durationSec: chunkDur, source });
      source.onended = () => {
        this.activeSources = this.activeSources.filter((s) => s.source !== source);
      };

      this.scheduledUpToSec =
        speed > 0
          ? windowStartSec + windowDurationSec
          : windowStartSec;
    } catch {
      this.scheduledUpToSec =
        speed > 0
          ? Math.max(this.scheduledUpToSec, windowStartSec + windowDurationSec)
          : Math.min(this.scheduledUpToSec, windowStartSec);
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
  ): Promise<void> {
    try {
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

      const source = this.ctx.createBufferSource();
      source.buffer = audioBuf;
      source.connect(this.gainNode);

      const targetCtxStart = this.anchorCtxTime + (windowStartSec - this.anchorMediaSec);
      const now = this.ctx.currentTime;
      if (targetCtxStart >= now) {
        source.start(targetCtxStart);
      } else {
        const offset = now - targetCtxStart;
        if (offset < audioBuf.duration) {
          source.start(now, offset);
        }
      }

      const chunkDur = frameCount / pcm.sampleRate;
      this.activeSources.push({ windowStartSec, durationSec: chunkDur, source });
      source.onended = () => {
        this.activeSources = this.activeSources.filter((s) => s.source !== source);
      };

      this.scheduledUpToSec = windowStartSec + Math.max(windowDurationSec, chunkDur);
    } catch {
      // Non-fatal: keep video clock running smoothly even if audio extraction fails
      this.scheduledUpToSec = Math.max(this.scheduledUpToSec, windowStartSec + windowDurationSec);
    } finally {
      if (gen === this.playGeneration) {
        this.prefetchingWindowStart = null;
      }
    }
  }

  dispose(): void {
    AudioPlaybackEngine.activeInstances.delete(this);
    this.pause();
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
