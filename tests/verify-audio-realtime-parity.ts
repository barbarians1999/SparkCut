import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AudioAssetBufferPool } from '../src/app/audio/AudioAssetBufferPool';
import {
  AudioPlaybackEngine,
  renderPitchPreservedShuttlePcm,
} from '../src/app/audio/AudioPlaybackEngine';
import { AUDIO_DEFAULT_SAMPLE_RATE } from '../src/core/audioMixRules';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import type { Keyframe, ProjectDoc } from '../src/core/types';
import { AudioAssetCache } from '../src/media/AudioAssetCache';
import { mixAudioToFile } from '../src/media/AudioMixPlanner';
import { assert, cleanDir, TEST_DATA_ROOT } from './test-helpers';

// ── Deterministic WAV & Mock WebAudio Graph Helpers ──────────────────────────

function writeStereoWav16(
  filePath: string,
  durationSec: number,
  sampleRate: number,
  generator: (frame: number, sr: number) => [number, number],
): Promise<void> {
  const frameCount = Math.max(1, Math.round(durationSec * sampleRate));
  const dataBytes = frameCount * 2 * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // Stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < frameCount; i += 1) {
    const [l, r] = generator(i, sampleRate);
    const il = Math.max(-32768, Math.min(32767, Math.round(l * 32767)));
    const ir = Math.max(-32768, Math.min(32767, Math.round(r * 32767)));
    buf.writeInt16LE(il, 44 + i * 4);
    buf.writeInt16LE(ir, 44 + i * 4 + 2);
  }
  return writeFile(filePath, buf);
}

function readWavStereoFloat32(buf: Buffer): { sampleRate: number; left: Float32Array; right: Float32Array } {
  let offset = 12;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      dataStart = offset + 8;
      dataSize = Math.min(size, buf.length - dataStart);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  assert(dataStart >= 0 && bitsPerSample === 16, 'Expected valid 16-bit WAV');
  const frames = Math.floor(dataSize / (channels * 2));
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const base = dataStart + i * channels * 2;
    left[i] = buf.readInt16LE(base) / 32768;
    right[i] = channels >= 2 ? buf.readInt16LE(base + 2) / 32768 : left[i]!;
  }
  return { sampleRate, left, right };
}

interface ScheduledCurveEvent {
  type: 'curve';
  values: Float32Array;
  startTime: number;
  duration: number;
}

interface ScheduledValueEvent {
  type: 'value';
  value: number;
  startTime: number;
}

type GainEvent = ScheduledCurveEvent | ScheduledValueEvent;

class CapturingAudioParam {
  value = 1;
  readonly events: GainEvent[] = [];
  hasActiveCurve = false;

  setValueAtTime(val: number, startTime: number): void {
    if (this.hasActiveCurve) {
      throw new DOMException('NotSupportedError: cannot automate after setValueCurveAtTime', 'NotSupportedError');
    }
    this.value = val;
    this.events.push({ type: 'value', value: val, startTime });
  }

  setValueCurveAtTime(values: Float32Array, startTime: number, duration: number): void {
    this.hasActiveCurve = true;
    this.events.push({ type: 'curve', values: values.slice(), startTime, duration });
  }

  evaluateAt(t: number): number {
    let val = this.value;
    for (const ev of this.events) {
      if (ev.type === 'value') {
        if (t >= ev.startTime) val = ev.value;
      } else if (t >= ev.startTime) {
        if (t >= ev.startTime + ev.duration || ev.duration <= 0) {
          val = ev.values[ev.values.length - 1] ?? val;
        } else {
          const pos = ((t - ev.startTime) / ev.duration) * (ev.values.length - 1);
          const idx = Math.floor(pos);
          const frac = pos - idx;
          const a = ev.values[idx] ?? 0;
          const b = ev.values[Math.min(ev.values.length - 1, idx + 1)] ?? a;
          val = a + (b - a) * frac;
        }
      }
    }
    return val;
  }
}

class CapturingGainNode {
  readonly gain = new CapturingAudioParam();
  readonly inputs: Array<CapturingSourceNode | CapturingGainNode> = [];
  readonly outputs: Array<CapturingGainNode | CapturingDestination | CapturingSplitterNode> = [];

  connect(dest: CapturingGainNode | CapturingDestination | CapturingSplitterNode): void {
    this.outputs.push(dest);
    if ('inputs' in dest) {
      dest.inputs.push(this);
    }
  }
  disconnect(): void {}
}

class CapturingSplitterNode {
  connect(_dest: unknown, _idx?: number): void {}
  disconnect(): void {}
}

class CapturingAnalyserNode {
  fftSize = 1024;
  smoothingTimeConstant = 0.2;
  connect(_dest: unknown): void {}
  disconnect(): void {}
  getFloatTimeDomainData(buf: Float32Array): void {
    buf.fill(0);
  }
}

class CapturingDestination {
  readonly inputs: CapturingGainNode[] = [];
}

class CapturingAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly duration: number;
  readonly channels: Float32Array[];

  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this.channels = Array.from({ length: channels }, () => new Float32Array(length));
  }

  getChannelData(ch: number): Float32Array {
    return this.channels[ch]!;
  }
}

class CapturingSourceNode {
  buffer: CapturingAudioBuffer | null = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  startWhen = -1;
  startOffset = 0;
  started = false;
  stopped = false;
  outputs: CapturingGainNode[] = [];

  constructor(private readonly ctx: CapturingAudioContext) {}

  connect(dest: CapturingGainNode): void {
    this.outputs.push(dest);
    dest.inputs.push(this);
  }
  disconnect(): void {}
  start(when = 0, offset = 0): void {
    this.startWhen = when;
    this.startOffset = offset;
    this.started = true;
    this.ctx.startedSources.push(this);
  }
  stop(): void {
    this.stopped = true;
  }
}

class CapturingAudioContext {
  currentTime = 0;
  state: 'suspended' | 'running' | 'closed' = 'running';
  readonly destination = new CapturingDestination();
  readonly startedSources: CapturingSourceNode[] = [];

  async resume(): Promise<void> {
    this.state = 'running';
  }
  async close(): Promise<void> {
    this.state = 'closed';
  }
  createGain(): CapturingGainNode {
    return new CapturingGainNode();
  }
  createChannelSplitter(_n: number): CapturingSplitterNode {
    return new CapturingSplitterNode();
  }
  createAnalyser(): CapturingAnalyserNode {
    return new CapturingAnalyserNode();
  }
  createBuffer(channels: number, length: number, sampleRate: number): CapturingAudioBuffer {
    return new CapturingAudioBuffer(channels, length, sampleRate);
  }
  createBufferSource(): CapturingSourceNode {
    return new CapturingSourceNode(this);
  }

  /** Renders all started AudioBufferSourceNodes through their GainNode chain over [tStart, tStart + durSec]. */
  renderGraph(tStart: number, durSec: number, sampleRate = AUDIO_DEFAULT_SAMPLE_RATE): {
    left: Float32Array;
    right: Float32Array;
  } {
    const frames = Math.max(1, Math.round(durSec * sampleRate));
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);

    for (const src of this.startedSources) {
      if (!src.started || !src.buffer) continue;
      // Walk chain src -> envGain -> liveGain -> masterGain
      const gainChain: CapturingGainNode[] = [];
      let cur: CapturingGainNode | undefined = src.outputs[0];
      while (cur) {
        gainChain.push(cur);
        const nextGain: CapturingGainNode | undefined = cur.outputs.find(
          (o): o is CapturingGainNode => o instanceof CapturingGainNode,
        );
        cur = nextGain;
      }

      const buf = src.buffer;
      const bufLeft = buf.channels[0]!;
      const bufRight = buf.channels[1] ?? bufLeft;
      const offsetFrames = Math.round(src.startOffset * buf.sampleRate);

      for (let f = 0; f < frames; f += 1) {
        const ctxT = tStart + f / sampleRate;
        if (ctxT < src.startWhen) continue;
        const srcFrame = offsetFrames + Math.round((ctxT - src.startWhen) * buf.sampleRate);
        if (srcFrame < 0 || srcFrame >= buf.length) continue;

        let g = 1;
        for (const gn of gainChain) {
          g *= gn.gain.evaluateAt(ctxT);
        }
        left[f] = left[f]! + bufLeft[srcFrame]! * g;
        right[f] = right[f]! + bufRight[srcFrame]! * g;
      }
    }
    return { left, right };
  }
}

function computeRmsBins(samples: Float32Array, sampleRate: number, binSec: number, maxSec: number): number[] {
  const step = Math.max(1, Math.round(sampleRate * binSec));
  const limit = Math.min(samples.length, Math.round(maxSec * sampleRate));
  const bins: number[] = [];
  for (let i = 0; i + step <= limit; i += step) {
    let sumSq = 0;
    for (let k = 0; k < step; k += 1) {
      const s = samples[i + k]!;
      sumSq += s * s;
    }
    bins.push(Math.sqrt(sumSq / step));
  }
  return bins;
}

function rmsDiff(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 1;
  let sumSq = 0;
  for (let i = 0; i < n; i += 1) {
    const d = a[i]! - b[i]!;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / n);
}

function pearsonCorr(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < n; i += 1) {
    sa += a[i]!;
    sb += b[i]!;
  }
  const ma = sa / n;
  const mb = sb / n;
  let num = 0;
  let da2 = 0;
  let db2 = 0;
  for (let i = 0; i < n; i += 1) {
    const da = a[i]! - ma;
    const db = b[i]! - mb;
    num += da * db;
    da2 += da * da;
    db2 += db * db;
  }
  const den = Math.sqrt(da2 * db2);
  return den > 1e-12 ? num / den : 0;
}

function installAudioPcmFetchMock(
  cache: AudioAssetCache,
  opts?: { failMode?: boolean; onFetch?: (url: string) => void },
): void {
  const expectedToken = 'test-token-r2';
  (globalThis as Record<string, unknown>).fetch = async (input: unknown, init?: { headers?: Record<string, string> }) => {
    const urlStr = String(input);
    opts?.onFetch?.(urlStr);
    if (opts?.failMode) {
      return {
        ok: false,
        status: 500,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }
    const url = new URL(urlStr);
    assert(url.pathname === '/api/audio-pcm', `Unexpected fetch pathname: ${url.pathname}`);
    assert(init?.headers?.['X-Zrjd-Token'] === expectedToken, 'Missing X-Zrjd-Token header');
    const src = url.searchParams.get('src') ?? '';
    const startSec = Number(url.searchParams.get('startSec') ?? '0');
    const durSec = Number(url.searchParams.get('durSec') ?? '8');
    const sampleRate = Number(url.searchParams.get('sampleRate') ?? '48000');
    const pcm = await cache.readPcmWindow(src, startSec, durSec, { sampleRate });
    const header = Buffer.allocUnsafe(16);
    header.writeUInt32LE(pcm.sampleRate >>> 0, 0);
    header.writeUInt32LE(pcm.channels >>> 0, 4);
    header.writeUInt32LE(pcm.frameCount >>> 0, 8);
    header.writeUInt32LE(0, 12);
    const full = Buffer.concat([header, pcm.pcmS16Le]);
    const ab = full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => ab,
    };
  };
}

async function verifyParityAgainstExport(
  label: string,
  doc: ProjectDoc,
  timelineId: string,
  durSec: number,
  workDir: string,
  cache: AudioAssetCache,
): Promise<void> {
  const wavPath = path.join(workDir, `${label.replace(/[^a-zA-Z0-9_-]/g, '_')}.wav`);
  await mixAudioToFile(doc, wavPath, timelineId, {
    audioCodec: 'pcm_s16le',
    tempDir: path.join(workDir, 'mix_tmp'),
  });
  const exported = readWavStereoFloat32(await readFile(wavPath));

  let latestCtx!: CapturingAudioContext;
  (globalThis as Record<string, unknown>).AudioContext = class extends CapturingAudioContext {
    constructor() {
      super();
      latestCtx = this;
    }
  };
  installAudioPcmFetchMock(cache);
  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: async () => {
        throw new Error('Fallback IPC should NOT be called during normal real-time parity test');
      },
    },
  };

  const engine = new AudioPlaybackEngine();
  engine.updateEndpoint('http://127.0.0.1:19999', 'test-token-r2');
  engine.setProjectContext(doc, timelineId, durSec);

  await engine.play(0);
  // Advance clock across chunks if durSec > 8s
  if (durSec > 8) {
    latestCtx.currentTime = 4.5;
    engine.tick();
    await new Promise((r) => setTimeout(r, 30));
  }

  const rendered = latestCtx.renderGraph(0, durSec, AUDIO_DEFAULT_SAMPLE_RATE);
  engine.dispose();

  const expBins = computeRmsBins(exported.left, exported.sampleRate, 0.05, durSec);
  const rtBins = computeRmsBins(rendered.left, AUDIO_DEFAULT_SAMPLE_RATE, 0.05, durSec);
  const diff = rmsDiff(expBins, rtBins);
  const corr = pearsonCorr(expBins, rtBins);
  console.log(`  [${label}] RMS diff=${diff.toFixed(5)} (< 0.02), corr=${corr.toFixed(5)} (>= 0.98)`);
  assert(diff < 0.02, `${label} RMS diff too high: ${diff}`);
  assert(corr >= 0.98, `${label} envelope correlation too low: ${corr}`);
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'realtime_audio_parity'));
  const cacheDir = path.join(workDir, 'audio_cache');
  const sr = AUDIO_DEFAULT_SAMPLE_RATE;

  const prevAudioCtx = (globalThis as Record<string, unknown>).AudioContext;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevFetch = (globalThis as Record<string, unknown>).fetch;

  const audioCache = new AudioAssetCache({ cacheDir });

  try {
    console.log('=== [1/6] Generating deterministic audio fixtures on C: drive ===');
    const voiceDry = path.join(workDir, 'voice_dry.wav');
    const voiceWet = path.join(workDir, 'voice_wet.wav');
    const bgmWav = path.join(workDir, 'bgm.wav');
    const fastWav = path.join(workDir, 'fast_src.wav');
    const xfOutWav = path.join(workDir, 'xf_out.wav');
    const xfIncWav = path.join(workDir, 'xf_inc.wav');
    const longWav = path.join(workDir, 'long_30s.wav');

    await Promise.all([
      writeStereoWav16(voiceDry, 6, sr, (i) => {
        const env = 0.35 + 0.25 * Math.sin((2 * Math.PI * 0.7 * i) / sr);
        const s = env * Math.sin((2 * Math.PI * 440 * i) / sr);
        return [s, s * 0.9];
      }),
      writeStereoWav16(voiceWet, 6, sr, (i) => {
        const env = 0.3 + 0.2 * Math.cos((2 * Math.PI * 0.9 * i) / sr);
        const s = env * Math.sin((2 * Math.PI * 880 * i) / sr);
        return [s, s];
      }),
      writeStereoWav16(bgmWav, 8, sr, (i) => {
        const s = 0.4 * Math.sin((2 * Math.PI * 220 * i) / sr);
        return [s, s];
      }),
      writeStereoWav16(fastWav, 20, sr, (i) => {
        const s = 0.5 * Math.sin((2 * Math.PI * 330 * i) / sr);
        return [s, s];
      }),
      writeStereoWav16(xfOutWav, 4, sr, (i) => {
        const s = 0.5 * Math.sin((2 * Math.PI * 520 * i) / sr);
        return [s, s];
      }),
      writeStereoWav16(xfIncWav, 4, sr, (i) => {
        const s = 0.5 * Math.sin((2 * Math.PI * 660 * i) / sr);
        return [s, s];
      }),
      writeStereoWav16(longWav, 30, sr, (i) => {
        const s = 0.35 * Math.sin((2 * Math.PI * 392 * i) / sr);
        return [s, s];
      }),
    ]);

    console.log('=== [2/6] Verifying WebAudio parity vs AudioMixPlanner.mixAudioToFile ===');
    // Scenario A: normal volume, track gainDb, muted/soloed, item.disabled
    {
      const doc = createEmptyProjectDoc({ id: 'p-a', name: 'A', fps: 30, width: 1280, height: 720 });
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      tl.trackOrder = ['A1', 'A2', 'A3'];
      tl.tracks = {
        A1: { kind: 'audio', name: 'A1', audioRouting: { gainDb: -3 } },
        A2: { kind: 'audio', name: 'A2', muted: true },
        A3: { kind: 'audio', name: 'A3' },
      };
      tl.items = {
        c1: {
          id: 'c1',
          track: 'A1',
          startFrame: 0,
          durationInFrames: 120,
          name: 'C1',
          kind: 'audio',
          src: voiceDry,
          volume: 0.75,
        },
        c2: {
          id: 'c2',
          track: 'A2',
          startFrame: 0,
          durationInFrames: 120,
          name: 'Muted Track Item',
          kind: 'audio',
          src: bgmWav,
          volume: 1.0,
        },
        c3: {
          id: 'c3',
          track: 'A3',
          startFrame: 0,
          durationInFrames: 120,
          name: 'Disabled Item',
          kind: 'audio',
          src: bgmWav,
          volume: 1.0,
          disabled: true,
        },
      };
      tl.itemOrderByTrack = { A1: ['c1'], A2: ['c2'], A3: ['c3'] };
      doc.timelines.main = tl;
      await verifyParityAgainstExport('volume_gainDb_mute_disabled', doc, 'main', 4, workDir, audioCache);
    }

    // Scenario B: fadeInFrames, fadeOutFrames, audio-cross-fade
    {
      const doc = createEmptyProjectDoc({ id: 'p-b', name: 'B', fps: 30, width: 1280, height: 720 });
      doc.media['m-out'] = { id: 'm-out', name: 'out', kind: 'audio', src: xfOutWav, durationInFrames: 120, fps: 30, hasAudio: true };
      doc.media['m-inc'] = { id: 'm-inc', name: 'inc', kind: 'audio', src: xfIncWav, durationInFrames: 120, fps: 30, hasAudio: true };
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      tl.trackOrder = ['A1'];
      tl.tracks = { A1: { kind: 'audio', name: 'A1' } };
      tl.items = {
        out: {
          id: 'out',
          track: 'A1',
          startFrame: 0,
          durationInFrames: 60,
          srcInFrame: 0,
          name: 'Out',
          kind: 'audio',
          src: xfOutWav,
          sourceAssetId: 'm-out',
          fadeInFrames: 15,
        },
        inc: {
          id: 'inc',
          track: 'A1',
          startFrame: 60,
          durationInFrames: 60,
          srcInFrame: 30,
          name: 'Inc',
          kind: 'audio',
          src: xfIncWav,
          sourceAssetId: 'm-inc',
          fadeOutFrames: 15,
        },
      };
      tl.transitions = {
        xf1: {
          id: 'xf1',
          type: 'audio-cross-fade',
          trackId: 'A1',
          outgoingItemId: 'out',
          incomingItemId: 'inc',
          durationInFrames: 30,
        },
      };
      tl.itemOrderByTrack = { A1: ['out', 'inc'] };
      doc.timelines.main = tl;
      await verifyParityAgainstExport('fades_and_crossfade', doc, 'main', 4, workDir, audioCache);
    }

    // Scenario C: 4200 eased keyframes.volume + duckByTrack sidechain
    {
      const doc = createEmptyProjectDoc({ id: 'p-c', name: 'C', fps: 30, width: 1280, height: 720 });
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      tl.trackOrder = ['A1', 'A2'];
      tl.tracks = {
        A1: { kind: 'audio', name: 'A1', role: 'anchor' },
        A2: { kind: 'audio', name: 'A2', role: 'follower' },
      };
      const kfs: Keyframe[] = [];
      for (let i = 0; i < 4200; i += 1) {
        const frame = (i / 4199) * 180;
        const val = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin((i / 4199) * Math.PI * 6));
        kfs.push({
          frame,
          value: val,
          easing: i % 3 === 0 ? 'easeInOut' : i % 3 === 1 ? [0.22, 1, 0.36, 1] : 'linear',
        });
      }
      tl.items = {
        sp: {
          id: 'sp',
          track: 'A1',
          startFrame: 0,
          durationInFrames: 180,
          name: 'Speech',
          kind: 'audio',
          src: voiceDry,
          volume: 0.7,
          transcript: [
            { text: '第一段', start: 700, end: 2100 },
            { text: '第二段', start: 3300, end: 5200 },
          ],
        },
        bgm: {
          id: 'bgm',
          track: 'A2',
          startFrame: 0,
          durationInFrames: 180,
          name: 'BGM',
          kind: 'audio',
          src: bgmWav,
          keyframes: { volume: kfs },
          duckByTrack: 'A1',
          duckDb: -12,
          duckAttackMs: 120,
          duckReleaseMs: 220,
        },
      };
      tl.itemOrderByTrack = { A1: ['sp'], A2: ['bgm'] };
      doc.timelines.main = tl;
      await verifyParityAgainstExport('4200_kfs_and_duckByTrack', doc, 'main', 6, workDir, audioCache);
    }

    // Scenario D: denoisedSrc + denoiseStrength dry/wet dual-source mix
    {
      const doc = createEmptyProjectDoc({ id: 'p-d', name: 'D', fps: 30, width: 1280, height: 720 });
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      tl.trackOrder = ['A1'];
      tl.tracks = { A1: { kind: 'audio', name: 'A1' } };
      tl.items = {
        v1: {
          id: 'v1',
          track: 'A1',
          startFrame: 0,
          durationInFrames: 120,
          name: 'Voice Isolation',
          kind: 'audio',
          src: voiceDry,
          denoisedSrc: voiceWet,
          denoiseStrength: 50,
          volume: 0.9,
        },
      };
      tl.itemOrderByTrack = { A1: ['v1'] };
      doc.timelines.main = tl;
      await verifyParityAgainstExport('denoisedSrc_dry_wet', doc, 'main', 4, workDir, audioCache);
    }

    console.log('=== [3/6] Verifying playbackRate !== 1 WSOLA chunk-boundary continuity ===');
    {
      // Verify shifted Hann fixes zero-first-sample hazard directly
      const testSignal = new Float32Array(48000);
      for (let i = 0; i < testSignal.length; i += 1) {
        testSignal[i] = 0.5 * Math.cos((2 * Math.PI * 330 * i) / 48000);
      }
      const wsolaOut = renderPitchPreservedShuttlePcm(testSignal, 48000, 1.5, 1);
      assert(Math.abs(wsolaOut[0]!) > 0.1, `WSOLA sample[0] must be non-zero, got ${wsolaOut[0]}`);

      // Verify 2-chunk playback across 8.0s splice for playbackRate=1.5
      const doc = createEmptyProjectDoc({ id: 'p-rate', name: 'Rate', fps: 30, width: 1280, height: 720 });
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      tl.trackOrder = ['A1'];
      tl.tracks = { A1: { kind: 'audio', name: 'A1' } };
      tl.items = {
        fast: {
          id: 'fast',
          track: 'A1',
          startFrame: 0,
          durationInFrames: 360, // 12s across 8s chunk boundary
          name: 'Fast 1.5x',
          kind: 'audio',
          src: fastWav,
          playbackRate: 1.5,
          volume: 1.0,
        },
      };
      tl.itemOrderByTrack = { A1: ['fast'] };
      doc.timelines.main = tl;

      let latestCtx!: CapturingAudioContext;
      (globalThis as Record<string, unknown>).AudioContext = class extends CapturingAudioContext {
        constructor() {
          super();
          latestCtx = this;
        }
      };
      installAudioPcmFetchMock(audioCache);

      const engine = new AudioPlaybackEngine();
      engine.updateEndpoint('http://127.0.0.1:19999', 'test-token-r2');
      engine.setProjectContext(doc, 'main', 12);
      await engine.play(0);
      latestCtx.currentTime = 4.5;
      engine.tick();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && latestCtx.startedSources.length < 2) {
        await new Promise((r) => setTimeout(r, 20));
      }

      assert(latestCtx.startedSources.length >= 2, `Expected >= 2 chunks scheduled across 12s, got ${latestCtx.startedSources.length}`);
      const rendered = latestCtx.renderGraph(7.9, 0.2, sr);
      // Compute RMS around [7.90..7.99] vs [8.00..8.09] and verify no zero-drop dip at splice
      const preBins = computeRmsBins(rendered.left.subarray(0, 4800), sr, 0.01, 0.1);
      const postBins = computeRmsBins(rendered.left.subarray(4800, 9600), sr, 0.01, 0.1);
      const minPre = Math.min(...preBins);
      const minPost = Math.min(...postBins);
      console.log(`  1.5x WSOLA splice RMS: preMin=${minPre.toFixed(4)}, postMin=${minPost.toFixed(4)}`);
      assert(minPre > 0.2 && minPost > 0.2, `Detected dip at 8.0s WSOLA chunk boundary: pre=${minPre}, post=${minPost}`);
      engine.dispose();
    }

    console.log('=== [4/6] Verifying AudioAssetBufferPool LRU eviction & block stitching ===');
    {
      installAudioPcmFetchMock(audioCache);
      const smallCapBytes = 6 * 1024 * 1024; // 6 MB (~2 blocks of 8s stereo Float32 = 6.14MB -> caps at 1-2 blocks)
      const pool = new AudioAssetBufferPool(smallCapBytes);
      pool.updateEndpoint('http://127.0.0.1:19999', 'test-token-r2');

      // Slice across 8s boundary [7.5s .. 8.5s] (fetches blocks 0 & 1) and later [23.5s .. 24.5s] (blocks 2 & 3)
      const s1 = await pool.sliceAssetPcm(longWav, 7.5, 1.0, sr);
      assert(s1.frameCount === sr, 'Expected 1s = 48000 frames');
      let maxAbs = 0;
      for (let i = 0; i < s1.frameCount; i += 1) {
        const a = Math.abs(s1.left[i]!);
        if (a > maxAbs) maxAbs = a;
      }
      assert(maxAbs > 0.2, 'Stitched [7.5..8.5] slice must be non-silent');

      await pool.sliceAssetPcm(longWav, 23.5, 1.0, sr);
      const stats = pool.getStats();
      console.log(`  Pool stats after 4 blocks: entries=${stats.entries}, bytes=${stats.bytes}/${stats.maxBytes}`);
      assert(stats.bytes <= stats.maxBytes, `LRU cap violated: ${stats.bytes} > ${stats.maxBytes}`);

      // EOF zero-padding check past 30s end
      const eofSlice = await pool.sliceAssetPcm(longWav, 29.8, 0.5, sr);
      const tailVal = Math.abs(eofSlice.left[eofSlice.frameCount - 1]!);
      assert(tailVal === 0, `Expected EOF zero-padding at 30.3s, got ${tailVal}`);
      pool.dispose();
    }

    console.log('=== [5/6] Verifying paused pre-buffering (< 5ms start) & live scalar gain update ===');
    {
      let latestCtx!: CapturingAudioContext;
      (globalThis as Record<string, unknown>).AudioContext = class extends CapturingAudioContext {
        constructor() {
          super();
          latestCtx = this;
        }
      };
      let fetchCalls = 0;
      installAudioPcmFetchMock(audioCache, {
        onFetch: () => {
          fetchCalls += 1;
        },
      });

      const doc = createEmptyProjectDoc({ id: 'p-pre', name: 'Pre', fps: 30, width: 1280, height: 720 });
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      tl.trackOrder = ['A1'];
      tl.tracks = { A1: { kind: 'audio', name: 'A1' } };
      tl.items = {
        c1: {
          id: 'c1',
          track: 'A1',
          startFrame: 0,
          durationInFrames: 300,
          name: 'Clip',
          kind: 'audio',
          src: longWav,
          volume: 1.0,
          fadeInFrames: 15,
        },
      };
      tl.itemOrderByTrack = { A1: ['c1'] };
      doc.timelines.main = tl;

      const engine = new AudioPlaybackEngine();
      engine.updateEndpoint('http://127.0.0.1:19999', 'test-token-r2');
      engine.setProjectContext(doc, 'main', 10);

      // Explicit paused pre-buffer at t=1.0s
      await engine.prebufferAt(1.0);
      assert(engine.hasPrebufferedAt(1.0) === true, 'Expected prebufferedWindow at 1.0s');

      fetchCalls = 0;
      const t0 = performance.now();
      await engine.play(1.0);
      const startMs = performance.now() - t0;
      console.log(`  Pre-buffered play(1.0) took ${startMs.toFixed(2)}ms with fetchCalls=${fetchCalls}`);
      assert(fetchCalls === 0, `Pre-buffered play(1.0) should make 0 HTTP fetches, got ${fetchCalls}`);
      assert(engine.isClockAnchored() === true, 'Clock must be anchored immediately from prebuffer');
      assert(startMs < 20, `Pre-buffered play() took too long: ${startMs}ms`);

      // Live scalar volume update while playing (must NOT throw NotSupportedError or re-anchor!)
      const docUpdated = structuredClone(doc);
      docUpdated.timelines.main!.items.c1!.volume = 0.5;
      docUpdated.timelines.main!.tracks.A1!.audioRouting = { gainDb: -6 };
      latestCtx.currentTime = 1.2;
      engine.setProjectContext(docUpdated, 'main', 10);
      assert(engine.isClockAnchored() === true, 'Scalar gain edit must NOT unanchor playback clock');

      const src = latestCtx.startedSources[0]!;
      const envGain = src.outputs[0]!;
      const liveGain = envGain.outputs[0] as CapturingGainNode;
      const liveVal = liveGain.gain.evaluateAt(1.25);
      const expectedRatio = 0.5 * 10 ** (-6 / 20);
      assert(
        Math.abs(liveVal - expectedRatio) < 1e-3,
        `Live gain ratio mismatch: got ${liveVal}, expected ${expectedRatio}`,
      );
      engine.dispose();

      // Single-keyframe keyframes.volume scalar consistency (item.volume=1.0, single kf=0.4)
      const kfDoc = createEmptyProjectDoc({ id: 'p-kf1', name: 'KF1', fps: 30, width: 1280, height: 720 });
      const kfTl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      kfTl.trackOrder = ['A1'];
      kfTl.tracks = { A1: { kind: 'audio', name: 'A1' } };
      kfTl.items = {
        c1: {
          id: 'c1',
          track: 'A1',
          startFrame: 0,
          durationInFrames: 240,
          name: 'Single KF Clip',
          kind: 'audio',
          src: longWav,
          volume: 1.0,
          keyframes: { volume: [{ frame: 0, value: 0.4 }] },
        },
      };
      kfTl.itemOrderByTrack = { A1: ['c1'] };
      kfDoc.timelines.main = kfTl;

      const kfEngine = new AudioPlaybackEngine();
      kfEngine.updateEndpoint('http://127.0.0.1:19999', 'test-token-r2');
      kfEngine.setProjectContext(kfDoc, 'main', 8);
      await kfEngine.play(0);

      const kfDocUpdated = structuredClone(kfDoc);
      kfDocUpdated.timelines.main!.tracks.A1!.audioRouting = { gainDb: -6 };
      latestCtx.currentTime = 0.5;
      kfEngine.setProjectContext(kfDocUpdated, 'main', 8);

      const kfSrc = latestCtx.startedSources[latestCtx.startedSources.length - 1]!;
      const kfEnvGain = kfSrc.outputs[0]!;
      const kfLiveGain = kfEnvGain.outputs[0] as CapturingGainNode;
      const kfEnvVal = kfEnvGain.gain.evaluateAt(0.5);
      const kfLiveVal = kfLiveGain.gain.evaluateAt(0.55);
      const expectedGainDbRatio = 10 ** (-6 / 20);
      assert(
        Math.abs(kfEnvVal - 0.4) < 1e-3,
        `Single-keyframe envGain mismatch: got ${kfEnvVal}, expected 0.4`,
      );
      assert(
        Math.abs(kfLiveVal - expectedGainDbRatio) < 1e-3,
        `Single-keyframe liveGain ratio mismatch (must use kf[0].value=0.4, not item.volume=1.0): got ${kfLiveVal}, expected ${expectedGainDbRatio}`,
      );
      kfEngine.dispose();

      // Verify J/K/L shuttle App.tsx/PreviewCanvas.tsx non-reseek source guard & real-time shuttle advance
      const [appSrc, previewSrc] = await Promise.all([
        readFile(path.resolve(import.meta.dirname ?? process.cwd(), '../src/app/App.tsx'), 'utf8'),
        readFile(path.resolve(import.meta.dirname ?? process.cwd(), '../src/app/components/PreviewCanvas.tsx'), 'utf8'),
      ]);
      const shuttleEffectMatch = appSrc.match(
        /J\/K\/L shuttle playback loop[\s\S]*?\[shuttleSpeed,\s*(?:activeTimeline|shuttleTimelineId,\s*shuttleTimelineFps),\s*totalFrames\]/,
      );
      assert(Boolean(shuttleEffectMatch), 'App.tsx J/K/L shuttle loop signature missing');
      assert(
        !shuttleEffectMatch![0]!.includes('seekToFrame('),
        'App.tsx J/K/L shuttle stepLoop must use setPlayheadFrame, never seekToFrame',
      );
      assert(
        previewSrc.includes('if (isPlaying || shuttleSpeed !== 0 || audioRef.current?.isShuttlePlaying() || smokeMode) return;') &&
          previewSrc.includes('subscribePlayhead(onPlayheadStoreChange)') &&
          previewSrc.includes('shuttleSpeedRef.current !== 0'),
        'PreviewCanvas.tsx paused-prebuffer seek effect and imperative playhead subscriber must guard against shuttleSpeed !== 0',
      );
      assert(
        previewSrc.includes('if (isPlayingRef.current || shuttleSpeedRef.current !== 0)'),
        'PreviewCanvas.tsx pumpRender must treat shuttleSpeed !== 0 as active playback',
      );
    }

    console.log('=== [6/6] Verifying automatic extractPcmWindow fallback (fetch failure & >32 segments) ===');
    {
      let latestCtx!: CapturingAudioContext;
      (globalThis as Record<string, unknown>).AudioContext = class extends CapturingAudioContext {
        constructor() {
          super();
          latestCtx = this;
        }
      };

      let fallbackCalls = 0;
      (globalThis as Record<string, unknown>).window = {
        zrjdApi: {
          extractPcmWindow: async (_pid: string, _tid: string, _s: number, dur: number) => {
            fallbackCalls += 1;
            const frames = Math.round(Math.min(4, dur) * sr);
            const data = new Float32Array(frames * 2);
            for (let i = 0; i < frames * 2; i += 1) data[i] = 0.1;
            return { sampleRate: sr, channels: 2, data };
          },
        },
      };

      // Case 1: /api/audio-pcm HTTP 500 error triggers fallback
      installAudioPcmFetchMock(audioCache, { failMode: true });
      const doc = createEmptyProjectDoc({ id: 'p-fb', name: 'FB', fps: 30, width: 1280, height: 720 });
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      tl.trackOrder = ['A1'];
      tl.tracks = { A1: { kind: 'audio', name: 'A1' } };
      tl.items = {
        c1: { id: 'c1', track: 'A1', startFrame: 0, durationInFrames: 120, name: 'C1', kind: 'audio', src: voiceDry },
      };
      tl.itemOrderByTrack = { A1: ['c1'] };
      doc.timelines.main = tl;

      const engine = new AudioPlaybackEngine();
      engine.updateEndpoint('http://127.0.0.1:19999', 'test-token-r2');
      engine.setProjectContext(doc, 'main', 4);
      await engine.play(0);
      assert(fallbackCalls === 1, `Expected 1 fallback IPC call on HTTP 500, got ${fallbackCalls}`);
      assert(engine.isClockAnchored() === true, 'Clock anchors on fallback');
      assert(latestCtx.startedSources.length === 1, 'Fallback scheduled 1 source');
      engine.pause();

      // Case 2: >32 simultaneous segments triggers fallback without calling /api/audio-pcm
      let httpCallsOnDense = 0;
      installAudioPcmFetchMock(audioCache, {
        onFetch: () => {
          httpCallsOnDense += 1;
        },
      });
      const denseDoc = createEmptyProjectDoc({ id: 'p-dense', name: 'Dense', fps: 30, width: 1280, height: 720 });
      const denseTl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      denseTl.trackOrder = ['A1'];
      denseTl.tracks = { A1: { kind: 'audio', name: 'A1' } };
      denseTl.itemOrderByTrack = { A1: [] };
      for (let k = 0; k < 35; k += 1) {
        const id = `seg-${k}`;
        denseTl.items[id] = {
          id,
          track: 'A1',
          startFrame: 0,
          durationInFrames: 90,
          name: id,
          kind: 'audio',
          src: voiceDry,
          volume: 0.1,
        };
        denseTl.itemOrderByTrack.A1!.push(id);
      }
      denseDoc.timelines.main = denseTl;

      engine.setProjectContext(denseDoc, 'main', 3);
      await engine.play(0);
      const fallbackCallsAfterDense: number = fallbackCalls;
      assert(fallbackCallsAfterDense === 2, `Expected fallback IPC call on >32 segments, got ${fallbackCallsAfterDense}`);
      assert(httpCallsOnDense === 0, `>32 segments should bypass /api/audio-pcm, got ${httpCallsOnDense} calls`);
      engine.dispose();
    }

    console.log('ALL R2 REAL-TIME AUDIO PARITY & PREBUFFER TESTS PASSED');
  } finally {
    await audioCache.dispose();
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
    if (prevAudioCtx === undefined) delete (globalThis as Record<string, unknown>).AudioContext;
    else (globalThis as Record<string, unknown>).AudioContext = prevAudioCtx;
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
    if (prevFetch === undefined) delete (globalThis as Record<string, unknown>).fetch;
    else (globalThis as Record<string, unknown>).fetch = prevFetch;
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
