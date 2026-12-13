import { AudioPlaybackEngine } from '../src/app/audio/AudioPlaybackEngine';
import { assert } from './test-helpers';

interface StartCall {
  when: number;
  offset: number | undefined;
  stopped: boolean;
  disconnected: boolean;
}

class MockGainNode {
  gain = {
    value: 1,
    setValueAtTime: (_v: number, _t: number) => {},
  };
  connect(_dest: unknown): void {}
  disconnect(): void {}
}

class MockAnalyserNode {
  fftSize = 1024;
  smoothingTimeConstant = 0.2;
  connect(_dest: unknown): void {}
  disconnect(): void {}
  getFloatTimeDomainData(buf: Float32Array): void {
    buf.fill(0);
  }
}

class MockChannelSplitterNode {
  connect(_dest: unknown, _outIdx?: number): void {}
  disconnect(): void {}
}

class MockAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly duration: number;
  private readonly channels: Float32Array[];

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

class MockAudioBufferSourceNode {
  buffer: MockAudioBuffer | null = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  readonly record: StartCall;

  constructor(private readonly tracker: StartCall[]) {
    this.record = { when: -1, offset: undefined, stopped: false, disconnected: false };
  }

  connect(_dest: unknown): void {}
  disconnect(): void {
    this.record.disconnected = true;
  }
  start(when = 0, offset?: number): void {
    this.record.when = when;
    this.record.offset = offset;
    this.tracker.push(this.record);
  }
  stop(): void {
    this.record.stopped = true;
  }
}

class MockAudioContext {
  currentTime = 0;
  state: 'suspended' | 'running' | 'closed' = 'suspended';
  destination = {};
  readonly startedCalls: StartCall[] = [];
  resumeDelayMs = 0;

  async resume(): Promise<void> {
    if (this.resumeDelayMs > 0) {
      await delay(this.resumeDelayMs);
    }
    this.state = 'running';
  }

  async close(): Promise<void> {
    this.state = 'closed';
  }

  createGain(): MockGainNode {
    return new MockGainNode();
  }

  createChannelSplitter(_count: number): MockChannelSplitterNode {
    return new MockChannelSplitterNode();
  }

  createAnalyser(): MockAnalyserNode {
    return new MockAnalyserNode();
  }

  createBuffer(channels: number, length: number, sampleRate: number): MockAudioBuffer {
    return new MockAudioBuffer(channels, length, sampleRate);
  }

  createBufferSource(): MockAudioBufferSourceNode {
    return new MockAudioBufferSourceNode(this.startedCalls);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTonePcm(durationSec: number, sampleRate = 48000, channels = 2): {
  sampleRate: number;
  channels: number;
  data: Float32Array;
} {
  const frames = Math.max(1, Math.round(durationSec * sampleRate));
  const data = new Float32Array(frames * channels);
  for (let i = 0; i < frames; i += 1) {
    const v = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.25;
    for (let c = 0; c < channels; c += 1) {
      data[i * channels + c] = v;
    }
  }
  return { sampleRate, channels, data };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function testDelayedPlayFreezesClockAndZeroHeadClip(): Promise<void> {
  console.log('--- [1/6] Delayed play() freezes clock & starts first source at offset 0 ---');
  let latestCtx!: MockAudioContext;
  (globalThis as Record<string, unknown>).AudioContext = class extends MockAudioContext {
    constructor() {
      super();
      latestCtx = this;
    }
  };

  let extractCalls = 0;
  let pendingFetch: Deferred<{ sampleRate: number; channels: number; data: Float32Array }> | null = null;
  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: async (_pid: string, _tid: string, _startSec: number, _durSec: number) => {
        extractCalls += 1;
        pendingFetch = deferred();
        return pendingFetch.promise;
      },
    },
  };

  const engine = new AudioPlaybackEngine();
  engine.setTimeline('proj-1', 'tl-1', 60);

  const playPromise = engine.play(5.0);

  // Immediately after play() is called (even before resume/fetch resolves):
  assert(engine.isPlaying() === true, 'isPlaying() should be true during startup buffering');
  assert(engine.isClockAnchored() === false, 'isClockAnchored() must be false during buffering');
  assert(engine.getPlaybackPhase() === 'buffering', 'phase must be buffering');
  assert(Math.abs(engine.getCurrentTimeSec() - 5.0) < 1e-6, 'clock must freeze at fromSec=5.0');

  // Simulate audio context advancing 250ms while FFmpeg IPC is still extracting PCM
  await delay(30);
  latestCtx.currentTime = 0.25;
  engine.tick(); // Must not trigger pause or duplicate fetches while !clockAnchored
  assert(engine.isPlaying() === true, 'tick() during buffering must not pause');
  assert(engine.isClockAnchored() === false, 'still unanchored during 250ms delay');
  assert(Math.abs(engine.getCurrentTimeSec() - 5.0) < 1e-6, `clock drifted while buffering: ${engine.getCurrentTimeSec()}`);
  assert(extractCalls === 1, `expected 1 extract call during buffering, got ${extractCalls}`);

  // Now resolve the delayed first audio window
  const firstFetch = pendingFetch as Deferred<{ sampleRate: number; channels: number; data: Float32Array }> | null;
  assert(firstFetch !== null, 'pendingFetch should exist');
  firstFetch.resolve(makeTonePcm(15));
  await playPromise;

  assert(engine.isClockAnchored() === true, 'clock must be anchored once first window resolves');
  assert(engine.getPlaybackPhase() === 'playing', 'phase must transition to playing');
  assert(latestCtx.startedCalls.length === 1, `expected 1 started source, got ${latestCtx.startedCalls.length}`);
  const firstStart = latestCtx.startedCalls[0]!;
  assert(
    firstStart.offset === undefined || firstStart.offset === 0,
    `first source must start at offset 0 (zero head clipping), got offset=${firstStart.offset}`,
  );
  assert(Math.abs(firstStart.when - 0.25) < 1e-6, `first source must start at anchorCtxTime=0.25, got ${firstStart.when}`);
  assert(Math.abs(engine.getCurrentTimeSec() - 5.0) < 1e-6, 'clock starts cleanly at 5.0 when anchored');

  // Advance ctx.currentTime by 1.2s -> media clock advances cleanly to 6.2s
  latestCtx.currentTime = 1.45;
  assert(Math.abs(engine.getCurrentTimeSec() - 6.2) < 1e-6, `expected 6.2s, got ${engine.getCurrentTimeSec()}`);

  engine.dispose();
}

async function testPlayShuttleSynchronousStateAndNoPerformanceRace(): Promise<void> {
  console.log('--- [2/6] playShuttle() synchronous state & no performance.now() race ---');
  let latestCtx!: MockAudioContext;
  (globalThis as Record<string, unknown>).AudioContext = class extends MockAudioContext {
    constructor() {
      super();
      this.resumeDelayMs = 40;
      latestCtx = this;
    }
  };

  let pendingFetch: Deferred<{ sampleRate: number; channels: number; data: Float32Array }> | null = null;
  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: async () => {
        pendingFetch = deferred();
        return pendingFetch.promise;
      },
    },
  };

  const engine = new AudioPlaybackEngine();
  engine.setTimeline('proj-1', 'tl-1', 60);

  const shuttlePromise = engine.playShuttle(12.0, -2);

  // Immediately (synchronously before ctx.resume() resolves!):
  // Mirrors App.tsx check: engine && engine.isShuttlePlaying() && engine.getShuttleSpeed() === shuttleSpeed
  assert(
    AudioPlaybackEngine.getActiveInstance() === engine,
    'active instance must be registered',
  );
  assert(engine.isShuttlePlaying() === true, 'isShuttlePlaying() must be synchronously true before resume resolves');
  assert(engine.getShuttleSpeed() === -2, 'getShuttleSpeed() must be synchronously -2 before resume resolves');
  assert(engine.isClockAnchored() === false, 'isClockAnchored() must be false while resuming/buffering');
  assert(Math.abs(engine.getCurrentTimeSec() - 12.0) < 1e-6, 'shuttle time must stay at 12.0 while resuming');

  await delay(60); // ctx.resume() has completed, still waiting on extractPcmWindow
  latestCtx.currentTime = 0.25;
  assert(engine.isClockAnchored() === false, 'still unanchored while extractPcmWindow pending');
  assert(Math.abs(engine.getCurrentTimeSec() - 12.0) < 1e-6, 'shuttle time must stay frozen at 12.0 during fetch');

  const shuttleFetch = pendingFetch as Deferred<{ sampleRate: number; channels: number; data: Float32Array }> | null;
  assert(shuttleFetch !== null, 'shuttle pendingFetch should exist');
  shuttleFetch.resolve(makeTonePcm(8));
  await shuttlePromise;

  assert(engine.isClockAnchored() === true, 'shuttle clock anchored once ready');
  assert(latestCtx.startedCalls.length === 1, 'shuttle started 1 source');
  assert(
    latestCtx.startedCalls[0]!.offset === undefined || latestCtx.startedCalls[0]!.offset === 0,
    `shuttle first source must start at offset 0, got ${latestCtx.startedCalls[0]!.offset}`,
  );

  // Advance ctx by 0.5s at -2x speed -> 12.0 - 1.0 = 11.0s
  latestCtx.currentTime = 0.75;
  assert(Math.abs(engine.getCurrentTimeSec() - 11.0) < 1e-6, `expected 11.0s at -2x, got ${engine.getCurrentTimeSec()}`);

  engine.dispose();
}

async function testSeekWhilePlayingReFreezesUntilReady(): Promise<void> {
  console.log('--- [3/6] seek() while playing re-freezes clock & supersedes stale seeks ---');
  let latestCtx!: MockAudioContext;
  (globalThis as Record<string, unknown>).AudioContext = class extends MockAudioContext {
    constructor() {
      super();
      latestCtx = this;
    }
  };

  const queue: Array<Deferred<{ sampleRate: number; channels: number; data: Float32Array }>> = [];
  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: async () => {
        const d = deferred<{ sampleRate: number; channels: number; data: Float32Array }>();
        queue.push(d);
        return d.promise;
      },
    },
  };

  const engine = new AudioPlaybackEngine();
  engine.setTimeline('proj-1', 'tl-1', 120);

  const p = engine.play(2.0);
  await delay(10);
  queue[0]!.resolve(makeTonePcm(15));
  await p;

  latestCtx.currentTime = 1.0;
  assert(Math.abs(engine.getCurrentTimeSec() - 3.0) < 1e-6, 'playing at 3.0s');

  // First seek to 20s
  engine.seek(20.0);
  assert(latestCtx.startedCalls[0]!.stopped === true, 'old source must be stopped on seek');
  assert(engine.isClockAnchored() === false, 'clock must re-freeze on seek');
  assert(Math.abs(engine.getCurrentTimeSec() - 20.0) < 1e-6, 'clock must sit at 20.0s');

  await delay(10);
  // Rapid second seek to 45s BEFORE seek(20) resolves
  engine.seek(45.0);
  assert(engine.isClockAnchored() === false, 'clock remains unanchored for seek(45)');
  assert(Math.abs(engine.getCurrentTimeSec() - 45.0) < 1e-6, 'clock jumps to 45.0s');

  // Advance ctx.currentTime while seek(45) is buffering
  latestCtx.currentTime = 1.4;
  assert(Math.abs(engine.getCurrentTimeSec() - 45.0) < 1e-6, 'clock frozen at 45.0s during buffering');

  // Resolve stale seek(20) first — must be completely ignored!
  queue[1]!.resolve(makeTonePcm(15));
  await delay(15);
  assert(engine.isClockAnchored() === false, 'stale seek(20) must NOT anchor clock');
  assert(latestCtx.startedCalls.length === 1, 'stale seek(20) must NOT start a source');

  // Now resolve active seek(45)
  queue[2]!.resolve(makeTonePcm(15));
  await delay(15);
  assert(engine.isClockAnchored() === true, 'seek(45) anchors clock once ready');
  const postSeekCalls: number = latestCtx.startedCalls.length;
  assert(postSeekCalls === 2, `seek(45) starts new source, got ${postSeekCalls}`);
  assert(
    latestCtx.startedCalls[1]!.offset === undefined || latestCtx.startedCalls[1]!.offset === 0,
    'seek(45) source must start at offset 0',
  );

  latestCtx.currentTime = 2.4;
  assert(Math.abs(engine.getCurrentTimeSec() - 46.0) < 1e-6, `expected 46.0s, got ${engine.getCurrentTimeSec()}`);

  engine.dispose();
}

async function testSetTimelineWhilePlayingReBuffersCleanly(): Promise<void> {
  console.log('--- [4/6] setTimeline() switching timeline while playing re-buffers cleanly ---');
  let latestCtx!: MockAudioContext;
  (globalThis as Record<string, unknown>).AudioContext = class extends MockAudioContext {
    constructor() {
      super();
      latestCtx = this;
    }
  };

  const queue: Array<Deferred<{ sampleRate: number; channels: number; data: Float32Array }>> = [];
  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: async () => {
        const d = deferred<{ sampleRate: number; channels: number; data: Float32Array }>();
        queue.push(d);
        return d.promise;
      },
    },
  };

  const engine = new AudioPlaybackEngine();
  engine.setTimeline('proj-1', 'tl-1', 60);
  const p = engine.play(0);
  await delay(10);
  queue[0]!.resolve(makeTonePcm(15));
  await p;

  latestCtx.currentTime = 2.0;
  assert(Math.abs(engine.getCurrentTimeSec() - 2.0) < 1e-6, 'at 2.0s');

  // Switch to tl-2 while playing
  engine.setTimeline('proj-1', 'tl-2', 60);
  assert(engine.isPlaying() === true, 'remains playing after timeline switch');
  assert(engine.isClockAnchored() === false, 'clock must unanchor until tl-2 audio is ready');
  assert(latestCtx.startedCalls[0]!.stopped === true, 'tl-1 source stopped');

  latestCtx.currentTime = 2.5;
  assert(Math.abs(engine.getCurrentTimeSec() - 2.0) < 1e-6, 'clock stays frozen at 2.0s during tl-2 buffering');

  await delay(10);
  queue[1]!.resolve(makeTonePcm(15));
  await delay(15);
  assert(engine.isClockAnchored() === true, 'tl-2 anchored once ready');
  assert(latestCtx.startedCalls.length === 2, 'tl-2 source started');

  latestCtx.currentTime = 3.5;
  assert(Math.abs(engine.getCurrentTimeSec() - 3.0) < 1e-6, 'tl-2 clock advances from 2.0 to 3.0');

  engine.dispose();
}

async function testPauseAndDisposeCancelBufferingCleanly(): Promise<void> {
  console.log('--- [5/6] pause() & dispose() during buffering cancel cleanly ---');
  let latestCtx!: MockAudioContext;
  (globalThis as Record<string, unknown>).AudioContext = class extends MockAudioContext {
    constructor() {
      super();
      latestCtx = this;
    }
  };

  const queue: Array<Deferred<{ sampleRate: number; channels: number; data: Float32Array }>> = [];
  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: async () => {
        const d = deferred<{ sampleRate: number; channels: number; data: Float32Array }>();
        queue.push(d);
        return d.promise;
      },
    },
  };

  const engine = new AudioPlaybackEngine();
  engine.setTimeline('proj-1', 'tl-1', 60);

  const play1 = engine.play(7.5);
  await delay(10);
  latestCtx.currentTime = 0.5;
  const pausedAt = engine.pause();
  assert(Math.abs(pausedAt - 7.5) < 1e-6, `pause() during buffering must return 7.5, got ${pausedAt}`);
  assert(engine.isPlaying() === false, 'isPlaying() false after pause');
  assert(engine.isClockAnchored() === false, 'isClockAnchored() false after pause');
  assert(engine.getPlaybackPhase() === 'idle', 'phase idle after pause');

  queue[0]!.resolve(makeTonePcm(15));
  await play1;
  assert(latestCtx.startedCalls.length === 0, 'paused startup fetch must NOT start stale source');
  assert(engine.isPlaying() === false, 'remains paused after late resolve');

  // Test dispose() during buffering
  const play2 = engine.play(3.0);
  await delay(10);
  engine.dispose();
  assert(AudioPlaybackEngine.getActiveInstance() === null, 'disposed engine removed from activeInstances');
  queue[1]!.resolve(makeTonePcm(15));
  await play2;
  assert(latestCtx.startedCalls.length === 0, 'disposed startup fetch must NOT start stale source');
}

async function testErrorFallbackAndZeroDurationNeverDeadlock(): Promise<void> {
  console.log('--- [6/6] Error fallback & totalDurationSec <= 0 never deadlock ---');
  let latestCtx!: MockAudioContext;
  (globalThis as Record<string, unknown>).AudioContext = class extends MockAudioContext {
    constructor() {
      super();
      latestCtx = this;
    }
  };

  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: async () => {
        throw new Error('Simulated FFmpeg IPC error');
      },
    },
  };

  const engine = new AudioPlaybackEngine();
  engine.setTimeline('proj-1', 'tl-1', 30);
  await engine.play(1.0);
  assert(engine.isPlaying() === true, 'play() continues silently after extraction error');
  assert(engine.isClockAnchored() === true, 'clock anchors on error fallback instead of deadlocking');
  latestCtx.currentTime = 2.0;
  assert(Math.abs(engine.getCurrentTimeSec() - 3.0) < 1e-6, 'silent clock advances normally after error fallback');
  engine.pause();

  // Test empty/silent 0-frame PCM response
  (globalThis as Record<string, unknown>).window = {
    zrjdApi: {
      extractPcmWindow: async () => ({ sampleRate: 48000, channels: 2, data: new Float32Array(0) }),
    },
  };
  await engine.play(0);
  assert(engine.isClockAnchored() === true, 'empty/silent PCM anchors immediately');
  engine.pause();

  // Test totalDurationSec <= 0
  engine.setTimeline('proj-1', 'tl-empty', 0);
  await engine.play(0);
  assert(engine.isClockAnchored() === true, 'zero-duration timeline anchors immediately');
  engine.tick();
  assert(engine.isPlaying() === false, 'tick() on zero-duration timeline pauses cleanly');

  engine.dispose();
}

async function main(): Promise<void> {
  const prevAudioCtx = (globalThis as Record<string, unknown>).AudioContext;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  try {
    await testDelayedPlayFreezesClockAndZeroHeadClip();
    await testPlayShuttleSynchronousStateAndNoPerformanceRace();
    await testSeekWhilePlayingReFreezesUntilReady();
    await testSetTimelineWhilePlayingReBuffersCleanly();
    await testPauseAndDisposeCancelBufferingCleanly();
    await testErrorFallbackAndZeroDurationNeverDeadlock();
    console.log('ALL R1 STARTUP CLOCK TESTS PASSED');
  } finally {
    if (prevAudioCtx === undefined) {
      delete (globalThis as Record<string, unknown>).AudioContext;
    } else {
      (globalThis as Record<string, unknown>).AudioContext = prevAudioCtx;
    }
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
