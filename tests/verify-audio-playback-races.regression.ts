import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { startLocalAssetServer } from '../electron/assetServer';
import { AudioPlaybackEngine } from '../src/app/audio/AudioPlaybackEngine';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import type { ProjectDoc } from '../src/core/types';
import { AudioAssetCache } from '../src/media/AudioAssetCache';
import { probeHwPolicy } from '../src/platform/index';
import { assert, TEST_DATA_ROOT } from './test-helpers';

const REGRESSION_ROOT = path.join(TEST_DATA_ROOT, 'audio_playback_races_regression');

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeStereoWav16(
  filePath: string,
  durationSec: number,
  sampleRate: number,
  generator: (frame: number, sr: number) => [number, number],
): Promise<void> {
  const frameCount = Math.max(1, Math.round(durationSec * sampleRate));
  const dataBytes = frameCount * 4;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frameCount; i += 1) {
    const [l, r] = generator(i, sampleRate);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(l * 32767))), 44 + i * 4);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(r * 32767))), 44 + i * 4 + 2);
  }
  return writeFile(filePath, buf);
}

class MockParam {
  value = 1;
  events: Array<{ type: string; value?: number; values?: Float32Array; startTime: number; duration?: number }> = [];
  setValueAtTime(v: number, t: number): void {
    this.value = v;
    this.events.push({ type: 'value', value: v, startTime: t });
  }
  setValueCurveAtTime(values: Float32Array, t: number, d: number): void {
    this.events.push({ type: 'curve', values: values.slice(), startTime: t, duration: d });
  }
}

class MockGain {
  gain = new MockParam();
  connect(): void {}
  disconnect(): void {}
}

class MockCtx {
  currentTime = 0;
  state: 'suspended' | 'running' | 'closed' = 'running';
  destination = {};
  gains: MockGain[] = [];
  started: Array<{ gainChain: MockGain[] }> = [];
  async resume(): Promise<void> {
    this.state = 'running';
  }
  async close(): Promise<void> {
    this.state = 'closed';
  }
  createGain(): MockGain {
    const g = new MockGain();
    this.gains.push(g);
    return g;
  }
  createChannelSplitter(): { connect(): void; disconnect(): void } {
    return { connect() {}, disconnect() {} };
  }
  createAnalyser(): {
    fftSize: number;
    smoothingTimeConstant: number;
    connect(): void;
    disconnect(): void;
    getFloatTimeDomainData(b: Float32Array): void;
  } {
    return {
      fftSize: 1024,
      smoothingTimeConstant: 0.2,
      connect() {},
      disconnect() {},
      getFloatTimeDomainData(b: Float32Array) {
        b.fill(0);
      },
    };
  }
  createBuffer(ch: number, len: number, sr: number) {
    const channels = Array.from({ length: ch }, () => new Float32Array(len));
    return {
      numberOfChannels: ch,
      length: len,
      sampleRate: sr,
      duration: len / sr,
      getChannelData: (c: number) => channels[c]!,
    };
  }
  createBufferSource() {
    const ctx = this;
    return {
      buffer: null as unknown,
      playbackRate: { value: 1 },
      onended: null as (() => void) | null,
      chain: [] as MockGain[],
      connect(dest: MockGain) {
        this.chain.push(dest);
      },
      disconnect() {},
      start() {
        ctx.started.push({ gainChain: this.chain });
      },
      stop() {},
    };
  }
}

function makeTonePcm(durSec: number, sr = 48000): { sampleRate: number; channels: number; data: Float32Array } {
  const frames = Math.round(durSec * sr);
  const data = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    const v = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.25;
    data[i * 2] = v;
    data[i * 2 + 1] = v;
  }
  return { sampleRate: sr, channels: 2, data };
}

/**
 * Regression 1:
 * A stale rejected chunk from an older playGeneration must NOT overwrite
 * `scheduledUpToSec` of the current generation and skip pumping intermediate chunks.
 */
async function testStaleRejectedChunkDoesNotCorruptScheduledUpToSec(): Promise<void> {
  console.log('--- [1/2] Stale rejected chunk must not corrupt scheduledUpToSec ---');
  let ctx!: MockCtx;
  (globalThis as Record<string, unknown>).AudioContext = class extends MockCtx {
    constructor() {
      super();
      ctx = this;
    }
  };

  const pending = new Map<
    number,
    { resolve: (v: { sampleRate: number; channels: number; data: Float32Array }) => void; reject: (e: Error) => void }
  >();
  const requestedStarts: number[] = [];
  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: (_pid: string, _tid: string, startSec: number) => {
        requestedStarts.push(startSec);
        return new Promise((resolve, reject) => {
          pending.set(startSec, { resolve, reject });
        });
      },
    },
  };

  const engine = new AudioPlaybackEngine();
  engine.setTimeline('p1', 't1', 60);

  // gen=1 starts at 20s -> requests [20..28]
  const p1 = engine.play(20);
  await delay(5);
  assert(pending.has(20), 'Expected initial request at 20s');

  // gen=2 seeks to 2s -> requests [2..10]
  engine.seek(2);
  await delay(5);
  assert(pending.has(2), 'Expected seek request at 2s');

  // gen=2 [2..10] resolves -> clock anchors at 2.0s, scheduledUpToSec = 10.0s
  pending.get(2)!.resolve(makeTonePcm(8));
  await delay(10);
  assert(engine.isClockAnchored(), 'Engine must be anchored after [2..10] resolves');

  // Stale gen=1 [20..28] rejects late
  pending.get(20)!.reject(new Error('stale chunk failed'));
  await delay(10);
  await p1;

  // Advance clock to 8.5s (1.5s before scheduledUpToSec=10.0s <= PREFETCH_LEAD_SEC=4s)
  ctx.currentTime = 6.5;
  engine.tick();
  await delay(10);

  const pumpedNext = requestedStarts.includes(10);
  engine.dispose();
  assert(
    pumpedNext,
    `Expected tick() to pump chunk starting at 10s, got requestedStarts=${JSON.stringify(requestedStarts)}`,
  );
}

/**
 * Regression 2:
 * Scalar volume/gainDb edit via setProjectContext() while initial startup
 * buffering is in-flight (!clockAnchored) must still take effect on the
 * newly scheduled source once startup buffering completes.
 */
async function testScalarEditDuringStartupBufferingTakesEffect(): Promise<void> {
  console.log('--- [2/2] Scalar volume edit during startup buffering must apply to scheduled source ---');
  let ctx!: MockCtx;
  (globalThis as Record<string, unknown>).AudioContext = class extends MockCtx {
    constructor() {
      super();
      ctx = this;
    }
  };
  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: async () => ({ sampleRate: 48000, channels: 2, data: new Float32Array(0) }),
    },
  };

  await rm(REGRESSION_ROOT, { recursive: true, force: true });
  await mkdir(REGRESSION_ROOT, { recursive: true });
  const wavPath = path.join(REGRESSION_ROOT, 'tone.wav');
  await writeStereoWav16(wavPath, 10, 48000, (i, sr) => {
    const s = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.4;
    return [s, s];
  });

  const bins = await probeHwPolicy();
  const audioCache = new AudioAssetCache({
    cacheDir: path.join(REGRESSION_ROOT, 'cache'),
    ffmpegPath: bins.ffmpegPath,
    ffprobePath: bins.ffprobePath,
  });
  const server = await startLocalAssetServer({
    assetsDir: REGRESSION_ROOT,
    distDir: REGRESSION_ROOT,
    publicDir: REGRESSION_ROOT,
    getDecodePool: () => null,
    getAudioAssetCache: () => audioCache,
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/api/audio-pcm')) {
      await delay(60);
    }
    return origFetch(input, init);
  }) as typeof fetch;

  try {
    const makeDoc = (volume: number): ProjectDoc => {
      const doc = createEmptyProjectDoc({ id: 'p-reg', name: 'Reg', fps: 30, width: 1280, height: 720 });
      doc.media['a1'] = {
        id: 'a1',
        name: 'tone.wav',
        kind: 'audio',
        src: wavPath,
        durationInFrames: 300,
        fps: 30,
        hasAudio: true,
      };
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
      tl.trackOrder = ['A1'];
      tl.tracks = { A1: { kind: 'audio', name: 'A1' } };
      tl.items['c1'] = {
        id: 'c1',
        track: 'A1',
        startFrame: 0,
        durationInFrames: 240,
        name: 'c1',
        kind: 'audio',
        src: wavPath,
        sourceAssetId: 'a1',
        srcInFrame: 0,
        sourceDurationInFrames: 300,
        playbackRate: 1,
        volume,
      };
      tl.itemOrderByTrack = { A1: ['c1'] };
      doc.timelines.main = tl;
      return doc;
    };

    const engine = new AudioPlaybackEngine();
    engine.updateEndpoint(server.baseUrl, server.token);
    engine.setProjectContext(makeDoc(1.0), 'main', 8);

    const pPlay = engine.play(0);
    await delay(10);
    assert(engine.isPlaying() && !engine.isClockAnchored(), 'Engine should still be buffering');

    engine.setProjectContext(makeDoc(0.25), 'main', 8);
    await pPlay;

    assert(ctx.started.length === 1, `Expected 1 started source, got ${ctx.started.length}`);
    const envGain = ctx.started[0]!.gainChain[0]!;
    const ev = envGain.gain.events[0]!;
    const envVal = ev.type === 'curve' ? ev.values![0]! : ev.value!;
    const liveGain = ctx.gains[2]!;
    const effectiveGain = envVal * liveGain.gain.value;
    engine.dispose();

    assert(
      Math.abs(effectiveGain - 0.25) <= 0.02,
      `Expected effectiveGain ~0.25 after scalar edit during buffering, got ${effectiveGain}`,
    );
  } finally {
    globalThis.fetch = origFetch;
    await audioCache.dispose();
    await server.close();
  }
}

async function main(): Promise<void> {
  await testStaleRejectedChunkDoesNotCorruptScheduledUpToSec();
  await testScalarEditDuringStartupBufferingTakesEffect();
  console.log('ALL AUDIO PLAYBACK RACE REGRESSION TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
