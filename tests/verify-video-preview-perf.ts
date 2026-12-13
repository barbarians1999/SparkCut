import { existsSync } from 'node:fs';
import path from 'node:path';
import type { DecodedFrameSurface, Nv12Surface, RgbaSurface, VideoDecodePool } from '../src/core/contracts';
import { isNv12Surface } from '../src/core/contracts';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import type { ProjectDoc } from '../src/core/types';
import { startLocalAssetServer } from '../electron/assetServer';
import { probeHwPolicy } from '../src/platform/index';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { HeadlessExportRunner } from '../src/server/HeadlessExportRunner';
import {
  isSurfaceOpaqueAtLocalPoint,
  runTwoPhasePlayStartup,
  wrapHitVideoPool,
} from '../src/app/components/PreviewCanvas';
import {
  PreviewPrefetchController,
  type PrefetchVideoPool,
} from '../src/app/renderer/PreviewPrefetchController';
import {
  RendererVideoPool,
  type DecodeFrameRequestOptions,
} from '../src/app/renderer/RendererVideoPool';
import {
  assert,
  assertNonBlankSurface,
  cleanDir,
  decodeImageToRgba,
  getFfmpegBins,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

const LONG_18M_720P = path.join(TEST_DATA_ROOT, 'long_import_responsiveness', 'shared', 'long_18m_1080s.mp4');
const SHORT_1080P = path.join(TEST_DATA_ROOT, 'partial-cpu-assist', 'base_1080p.mp4');
const SEG_0_720P = path.join(TEST_DATA_ROOT, 'long_fixture', 'seg_0.mp4');
const SEG_1_720P = path.join(TEST_DATA_ROOT, 'long_fixture', 'seg_1.mp4');

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeDecodePayload(width: number, height: number, format: 'nv12' | 'rgba', fillByte = 128): ArrayBuffer {
  const payloadBytes = format === 'nv12' ? Math.floor((width * height * 3) / 2) : width * height * 4;
  const buf = new ArrayBuffer(12 + payloadBytes);
  const view = new DataView(buf);
  view.setUint32(0, width, true);
  view.setUint32(4, height, true);
  const flags = format === 'nv12' ? 0x100 : 0;
  view.setUint32(8, flags >>> 0, true);
  new Uint8Array(buf, 12).fill(fillByte);
  return buf;
}

function buildMultiClipProject(clipAPath: string, clipBPath: string, width = 1280, height = 720, fps = 30): ProjectDoc {
  const doc = createEmptyProjectDoc({
    id: 'perf-proj',
    name: 'Preview Perf Test',
    fps,
    width,
    height,
  });
  doc.media['asset-a'] = {
    id: 'asset-a',
    name: 'clip_a.mp4',
    kind: 'video',
    src: clipAPath,
    durationInFrames: 900,
    fps,
    width,
    height,
    hasAudio: true,
  };
  doc.media['asset-b'] = {
    id: 'asset-b',
    name: 'clip_b.mp4',
    kind: 'video',
    src: clipBPath,
    durationInFrames: 900,
    fps,
    width,
    height,
    hasAudio: true,
  };
  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps, width, height });
  tl.trackOrder = ['V1'];
  tl.tracks = { V1: { kind: 'video', name: 'V1' } };
  tl.items['clip-1'] = {
    id: 'clip-1',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 30,
    name: 'Clip 1',
    kind: 'video',
    src: clipAPath,
    sourceAssetId: 'asset-a',
    srcInFrame: 10,
    sourceDurationInFrames: 900,
    playbackRate: 1,
  };
  tl.items['clip-2'] = {
    id: 'clip-2',
    track: 'V1',
    startFrame: 30,
    durationInFrames: 30,
    name: 'Clip 2',
    kind: 'video',
    src: clipBPath,
    sourceAssetId: 'asset-b',
    srcInFrame: 25,
    sourceDurationInFrames: 900,
    playbackRate: 1,
  };
  tl.itemOrderByTrack = { V1: ['clip-1', 'clip-2'] };
  doc.timelines.main = tl;
  return doc;
}

async function testHitVideoPoolAndNv12Guard(): Promise<void> {
  console.log('--- [1/5] Testing hitVideoPool NV12 forwarding & isSurfaceOpaqueAtLocalPoint guard ---');
  const requestedFormats: string[] = [];
  const zeroNv12: Nv12Surface = {
    format: 'nv12',
    width: 1280,
    height: 720,
    data: new Uint8Array(Math.floor((1280 * 720 * 3) / 2)), // all zeros!
    colorSpace: 'bt709',
    colorRange: 'tv',
  };
  const rgbaWithBorder: RgbaSurface = {
    width: 100,
    height: 100,
    data: (() => {
      const d = new Uint8ClampedArray(100 * 100 * 4);
      // Center 20x20 opaque, border transparent (alpha=0)
      for (let y = 40; y < 60; y += 1) {
        for (let x = 40; x < 60; x += 1) {
          const idx = (y * 100 + x) * 4;
          d[idx] = 255;
          d[idx + 1] = 255;
          d[idx + 2] = 255;
          d[idx + 3] = 255;
        }
      }
      return d;
    })(),
  };

  const mockPool: VideoDecodePool = {
    mode: 'preview',
    getFrame: async () => {
      requestedFormats.push('rgba');
      return rgbaWithBorder;
    },
    getFrameSurface: async (_aid, _src, _f, _fps, preferredFormat = 'rgba') => {
      requestedFormats.push(preferredFormat);
      return preferredFormat === 'nv12' ? zeroNv12 : rgbaWithBorder;
    },
    evictAsset: () => {},
    dispose: async () => {},
  };

  const surfaceMap = new Map<string, DecodedFrameSurface>();
  const wrapped = wrapHitVideoPool(mockPool, surfaceMap);
  assert(typeof wrapped.getFrameSurface === 'function', 'hitVideoPool must expose getFrameSurface');

  const gotNv12 = await wrapped.getFrameSurface!('a1', 'clip.mp4', 0, 30, 'nv12');
  assert(isNv12Surface(gotNv12), 'hitVideoPool.getFrameSurface must return NV12 surface');
  assert(requestedFormats[0] === 'nv12', `Expected nv12 request, got ${requestedFormats[0]}`);
  assert(surfaceMap.get('a1') === zeroNv12, 'assetSurfaceMap must store NV12 surface by assetId');

  // Guard check: even with all-zero NV12 bytes, hit inside 16:9 fitRect must return true; outside fitRect returns false
  assert(
    isSurfaceOpaqueAtLocalPoint(zeroNv12, 640, 360, 1280, 720, 'contain') === true,
    'NV12 surface must return true inside fitRect regardless of Y/UV byte values',
  );
  // Letterbox test: 1280x720 inside 1280x1080 -> top/bottom bars are outside fitRect
  assert(
    isSurfaceOpaqueAtLocalPoint(zeroNv12, 640, 10, 1280, 1080, 'contain') === false,
    'NV12 surface outside letterbox fitRect must return false',
  );

  // RGBA still preserves exact alpha hit-testing
  assert(
    isSurfaceOpaqueAtLocalPoint(rgbaWithBorder, 50, 50, 100, 100, 'contain') === true,
    'RGBA opaque center must hit',
  );
  assert(
    isSurfaceOpaqueAtLocalPoint(rgbaWithBorder, 5, 5, 100, 100, 'contain') === false,
    'RGBA transparent border must not hit',
  );
}

async function testRendererVideoPoolPreviewLruAndInvalidation(): Promise<void> {
  console.log('--- [2/5] Testing RendererVideoPool(preview) 48 MB LRU, NV12 prefetch, evictAsset & setQualityMode ---');
  const origFetch = globalThis.fetch;
  let fetchCalls: Array<{ url: string; frameIndex: number; quality: string }> = [];

  // 1920x1080 NV12 = 3,110,400 bytes (~2.97 MB). 18 frames = ~53.4 MB > 48 MB cap!
  const W = 1920;
  const H = 1080;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as { frameIndex: number; quality: string };
    fetchCalls.push({ url, frameIndex: body.frameIndex, quality: body.quality });
    const isNv12 = url.includes('accept=nv12');
    const payload = makeFakeDecodePayload(W, H, isNv12 ? 'nv12' : 'rgba', (body.frameIndex % 200) + 1);
    return new Response(payload, { status: 200 });
  }) as typeof fetch;

  const pool = new RendererVideoPool('preview', 'http://127.0.0.1:9999', 'tok', 'smooth');
  try {
    // 1. Default prefetch in preview mode requests accept=nv12 and populates videoCache
    await pool.prefetch('asset-1', 'video.mp4', 0, 30);
    assert(fetchCalls.length === 1, `Expected 1 fetch for prefetch, got ${fetchCalls.length}`);
    assert(fetchCalls[0]!.url.includes('accept=nv12'), 'Preview prefetch must request accept=nv12');
    assert(pool.hasCachedFrame('asset-1', 'video.mp4', 0, 'nv12'), 'Prefetched frame must be in preview videoCache');

    // 2. Subsequent getFrameSurface hits cache with 0 fetches
    const t0 = performance.now();
    const s0 = await pool.getFrameSurface('asset-1', 'video.mp4', 0, 30, 'nv12');
    const hitMs = performance.now() - t0;
    assert(isNv12Surface(s0), 'Cached surface must be NV12');
    assert(fetchCalls.length === 1, `Expected 0 extra fetches on cache hit, got ${fetchCalls.length}`);
    assert(hitMs < 5, `Expected <5ms cache hit, got ${hitMs.toFixed(2)}ms`);

    // 3. 48 MB LRU bound test: fetch 18 frames (~53.4 MB > 48 MB)
    for (let f = 1; f <= 18; f += 1) {
      await pool.getFrameSurface('asset-1', 'video.mp4', f, 30, 'nv12');
    }
    const stats = pool.getCacheStats();
    assert(
      stats.videoCacheBytes <= 48 * 1024 * 1024,
      `Preview videoCache exceeded 48 MB cap: ${stats.videoCacheBytes}`,
    );
    assert(!pool.hasCachedFrame('asset-1', 'video.mp4', 0, 'nv12'), 'Oldest frame 0 should be LRU-evicted');
    assert(pool.hasCachedFrame('asset-1', 'video.mp4', 18, 'nv12'), 'Newest frame 18 should remain cached');

    // 4. evictAsset removes only matching assetId
    await pool.getFrameSurface('asset-2', 'video2.mp4', 0, 30, 'nv12');
    pool.evictAsset('asset-1');
    assert(!pool.hasCachedFrame('asset-1', 'video.mp4', 18, 'nv12'), 'evictAsset must clear asset-1');
    assert(pool.hasCachedFrame('asset-2', 'video2.mp4', 0, 'nv12'), 'evictAsset must preserve asset-2');

    // 5. setQualityMode clears videoCache and isolates quality key
    const beforeSwitch = fetchCalls.length;
    pool.setQualityMode('original');
    assert(!pool.hasCachedFrame('asset-2', 'video2.mp4', 0, 'nv12'), 'setQualityMode must invalidate videoCache');
    await pool.getFrameSurface('asset-2', 'video2.mp4', 0, 30, 'nv12');
    assert(fetchCalls.length === beforeSwitch + 1, 'Expected fresh fetch after setQualityMode');
    assert(fetchCalls[fetchCalls.length - 1]!.quality === 'original', 'Expected quality=original after switch');
  } finally {
    await pool.dispose();
    globalThis.fetch = origFetch;
  }
}

async function testPreviewPrefetchController(): Promise<void> {
  console.log('--- [3/5] Testing PreviewPrefetchController (settle, lookahead, <=2 concurrency, cut-boundary, abort) ---');
  const doc = buildMultiClipProject('clip_a.mp4', 'clip_b.mp4');

  // 3a. Paused/Seek settle + Playback lookahead + cut-boundary
  {
    const calls: Array<{ assetId: string; frameIndex: number; acceptNv12?: boolean; aborted: boolean }> = [];
    const mockPool: PrefetchVideoPool = {
      prefetch: async (assetId, _src, frameIndex, _fps, opts?: DecodeFrameRequestOptions) => {
        const rec = { assetId, frameIndex, acceptNv12: opts?.acceptNv12, aborted: false };
        calls.push(rec);
        await delay(5);
        if (opts?.signal?.aborted) rec.aborted = true;
      },
    };
    const ctrl = new PreviewPrefetchController({
      videoPool: mockPool,
      maxConcurrent: 2,
      pausedSettleDelayMs: 30,
      playbackLookaheadFrames: 3,
      cutBoundaryLookaheadSec: 0.5,
    });

    // Rapid seek twice -> only settled frame should fire
    ctrl.onPausedFrame(doc, 'main', 2);
    ctrl.onPausedFrame(doc, 'main', 5);
    assert(calls.length === 0, 'Paused settle must debounce before firing');
    await delay(70);
    // Clip 1 starts at 0 with srcInFrame=10 -> timeline 5,6,7 map to source 15,16,17
    assert(
      calls.map((c) => `${c.assetId}:${c.frameIndex}`).join(',') === 'asset-a:15,asset-a:16,asset-a:17',
      `Unexpected paused settle targets: ${JSON.stringify(calls)}`,
    );
    assert(calls.every((c) => c.acceptNv12 === true), 'Prefetch must request acceptNv12=true');

    // Playback at timeline frame 22: lookahead [23,24,25] -> src [33,34,35] + cut-boundary clip-2 at frame 30 (<= 0.5s=15f) -> asset-b:25
    calls.length = 0;
    ctrl.onPlaybackFrameRendered(doc, 'main', 22);
    await delay(60);
    const playbackKeys = calls.map((c) => `${c.assetId}:${c.frameIndex}`);
    assert(playbackKeys.includes('asset-a:33') && playbackKeys.includes('asset-a:35'), `Missing lookahead frames: ${playbackKeys}`);
    assert(playbackKeys.includes('asset-b:25'), `Missing upcoming cut-boundary clip-2 entry frame (asset-b:25): ${playbackKeys}`);
    ctrl.dispose();
  }

  // 3b. Concurrency cap <= 2 and immediate cancellation on seek/pause
  {
    let active = 0;
    let maxObserved = 0;
    const signals: AbortSignal[] = [];
    const mockPool: PrefetchVideoPool = {
      prefetch: async (_aid, _src, _f, _fps, opts?: DecodeFrameRequestOptions) => {
        active += 1;
        if (active > maxObserved) maxObserved = active;
        if (opts?.signal) signals.push(opts.signal);
        await delay(50);
        active -= 1;
      },
    };
    const ctrl = new PreviewPrefetchController({
      videoPool: mockPool,
      maxConcurrent: 2,
      pausedSettleDelayMs: 0,
      playbackLookaheadFrames: 3,
      cutBoundaryLookaheadSec: 0.5,
    });

    ctrl.onPlaybackFrameRendered(doc, 'main', 22); // queues 4 targets
    await delay(10);
    assert(ctrl.getStats().activeCount === 2, `Expected activeCount=2, got ${ctrl.getStats().activeCount}`);
    assert(ctrl.getStats().peakConcurrent <= 2, `Exceeded maxConcurrent=2: ${ctrl.getStats().peakConcurrent}`);

    // Cancel on seek -> in-flight AbortSignals must immediately abort & queue cleared
    ctrl.onSeek();
    assert(signals.length === 2 && signals.every((s) => s.aborted), 'Seek must abort in-flight prefetch signals');
    assert(ctrl.getStats().queuedCount === 0, 'Seek must clear pending prefetch queue');
    await delay(60);
    assert(maxObserved === 2, `Expected peak concurrency 2, got ${maxObserved}`);
    ctrl.dispose();
  }
}

async function testTwoPhasePlayStartup(): Promise<void> {
  console.log('--- [4/5] Testing two-phase startup coordination (<=250ms warm-up & cancel guard) ---');
  // Case A: warm frame -> starts audio immediately
  {
    let audioStarted = false;
    const t0 = performance.now();
    const ok = await runTwoPhasePlayStartup({
      awaitInitialFrame: async () => {},
      startAudio: async () => {
        audioStarted = true;
      },
      isCancelled: () => false,
      timeoutMs: 250,
    });
    const elapsed = performance.now() - t0;
    assert(ok && audioStarted, 'Warm startup must start audio');
    assert(elapsed < 40, `Warm startup took too long: ${elapsed.toFixed(1)}ms`);
  }

  // Case B: cold video (60ms) -> audio starts AFTER video finishes
  {
    const order: string[] = [];
    const ok = await runTwoPhasePlayStartup({
      awaitInitialFrame: async () => {
        await delay(60);
        order.push('video');
      },
      startAudio: async () => {
        order.push('audio');
      },
      isCancelled: () => false,
      timeoutMs: 250,
    });
    assert(ok && order.join(',') === 'video,audio', `Expected video before audio, got ${order.join(',')}`);
  }

  // Case C: stalled video (>600ms) -> bounded by <=250ms timeout
  {
    let audioStarted = false;
    const t0 = performance.now();
    const ok = await runTwoPhasePlayStartup({
      awaitInitialFrame: () => delay(600),
      startAudio: async () => {
        audioStarted = true;
      },
      isCancelled: () => false,
      timeoutMs: 250,
    });
    const elapsed = performance.now() - t0;
    assert(ok && audioStarted, 'Timed-out startup must still start audio');
    assert(elapsed >= 220 && elapsed < 420, `Expected ~250ms bounded wait, got ${elapsed.toFixed(1)}ms`);
  }

  // Case D: cancelled during warm-up -> audio must NOT start
  {
    let cancelled = false;
    let audioStarted = false;
    setTimeout(() => {
      cancelled = true;
    }, 25);
    const ok = await runTwoPhasePlayStartup({
      awaitInitialFrame: () => delay(200),
      startAudio: async () => {
        audioStarted = true;
      },
      isCancelled: () => cancelled,
      timeoutMs: 250,
    });
    assert(!ok && !audioStarted, 'Cancelled startup must not start audio');
  }
}

async function testRealCDriveBenchmarkAndSilentFrames(): Promise<void> {
  console.log('--- [5/5] Real C: drive preview benchmark & headless silent NV12 frame check ---');
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'video_preview_perf'));
  const dataDir = path.join(workDir, 'data');

  const longSrc = existsSync(LONG_18M_720P)
    ? LONG_18M_720P
    : await synthesizeTestMp4(path.join(workDir, 'fallback_720.mp4'), { durationSec: 4, width: 1280, height: 720, fps: 30 });
  const src1080 = existsSync(SHORT_1080P)
    ? SHORT_1080P
    : await synthesizeTestMp4(path.join(workDir, 'fallback_1080.mp4'), { durationSec: 3, width: 1920, height: 1080, fps: 30 });
  const seg0 = existsSync(SEG_0_720P) ? SEG_0_720P : longSrc;
  const seg1 = existsSync(SEG_1_720P) ? SEG_1_720P : src1080;

  const [bins, hw] = await Promise.all([getFfmpegBins(), probeHwPolicy()]);
  const decodePool = new DualModeVideoDecodePool({
    mode: 'preview',
    ffmpegPath: bins.ffmpeg,
    ffprobePath: bins.ffprobe,
    hwDecode: hw.hwDecode,
    maxPreviewPipes: 6,
  });
  const server = await startLocalAssetServer({
    distDir: path.join(process.cwd(), 'dist'),
    assetsDir: path.join(process.cwd(), 'assets'),
    publicDir: path.join(process.cwd(), 'public'),
    getDecodePool: () => decodePool,
  });
  const rendererPool = new RendererVideoPool('preview', server.baseUrl, server.token, 'smooth');

  try {
    // A. Baseline RGBA vs NV12 vs Preview LRU Cache Hit (1080p & 18m 720p)
    const tColdRgba0 = performance.now();
    const rgba1080 = await rendererPool.getFrame('a1080', src1080, 15, 30);
    const coldRgbaMs = performance.now() - tColdRgba0;
    assert(!isNv12Surface(rgba1080) && rgba1080.width === 1920, 'Expected 1080p RGBA surface');

    const tColdNv12_0 = performance.now();
    const nv12_1080 = await rendererPool.getFrameSurface('a1080', src1080, 30, 30, 'nv12');
    const coldNv12Ms = performance.now() - tColdNv12_0;
    assert(isNv12Surface(nv12_1080) && nv12_1080.width === 1920, 'Expected 1080p NV12 surface');

    const tRepeatHit0 = performance.now();
    const nv12_1080_hit = await rendererPool.getFrameSurface('a1080', src1080, 30, 30, 'nv12');
    const repeatHitMs = performance.now() - tRepeatHit0;
    assert(isNv12Surface(nv12_1080_hit), 'Repeat hit must return NV12');
    assert(repeatHitMs < 2.0, `Expected <2ms repeat seek cache hit, got ${repeatHitMs.toFixed(2)}ms`);

    // 18-minute 720p seek + repeat hit
    const tLongSeek0 = performance.now();
    const longSeekSurf = await rendererPool.getFrameSurface('long18m', longSrc, 18000, 30, 'nv12');
    const longSeekMs = performance.now() - tLongSeek0;
    assert(isNv12Surface(longSeekSurf), '18m seek must return NV12');

    const tLongHit0 = performance.now();
    await rendererPool.getFrameSurface('long18m', longSrc, 18000, 30, 'nv12');
    const longHitMs = performance.now() - tLongHit0;
    assert(longHitMs < 2.0, `Expected <2ms 18m repeat hit, got ${longHitMs.toFixed(2)}ms`);

    // B. Paused settle + Cut-boundary prefetch warm-up on real multi-clip timeline
    const doc = buildMultiClipProject(seg0, seg1, 1280, 720, 30);
    const ctrl = new PreviewPrefetchController({
      videoPool: rendererPool,
      maxConcurrent: 2,
      pausedSettleDelayMs: 20,
      playbackLookaheadFrames: 3,
      cutBoundaryLookaheadSec: 0.5,
    });

    // Simulate paused at frame 10 -> wait for settle -> startup frame 10..12 should hit cache in <2ms!
    ctrl.onPausedFrame(doc, 'main', 10);
    await delay(500);
    const tWarmStart0 = performance.now();
    const warmStartSurf = await rendererPool.getFrameSurface('asset-a', seg0, 20, 30, 'nv12');
    const warmStartMs = performance.now() - tWarmStart0;
    assert(isNv12Surface(warmStartSurf), 'Warm start frame must be NV12');
    assert(warmStartMs < 2.0, `Expected <2ms warm startup hit after paused settle, got ${warmStartMs.toFixed(2)}ms`);

    // Simulate playback frame 22 (within 0.5s of clip-2 at frame 30) -> wait for boundary prefetch -> clip-2 entry frame should hit <2ms!
    ctrl.onPlaybackFrameRendered(doc, 'main', 22);
    await delay(500);
    const tCutEntry0 = performance.now();
    const cutEntrySurf = await rendererPool.getFrameSurface('asset-b', seg1, 25, 30, 'nv12');
    const cutEntryMs = performance.now() - tCutEntry0;
    assert(isNv12Surface(cutEntrySurf), 'Cut-boundary entry frame must be NV12');
    assert(cutEntryMs < 2.0, `Expected <2ms cut-boundary hit after lookahead prefetch, got ${cutEntryMs.toFixed(2)}ms`);
    ctrl.dispose();

    const poolStats = decodePool.getStats();
    const rendererStats = rendererPool.getCacheStats();
    console.log(
      `Benchmark (C: drive, hwDecodeUsed=${poolStats.hwDecodeUsed}, format=${poolStats.decodePixelFormat}): ` +
        `1080p cold RGBA=${coldRgbaMs.toFixed(1)}ms, cold NV12=${coldNv12Ms.toFixed(1)}ms, repeat hit=${repeatHitMs.toFixed(3)}ms | ` +
        `18m 720p seek=${longSeekMs.toFixed(1)}ms -> repeat hit=${longHitMs.toFixed(3)}ms | ` +
        `paused-settle warm start=${warmStartMs.toFixed(3)}ms | cut-boundary warm entry=${cutEntryMs.toFixed(3)}ms | ` +
        `rendererCache=${rendererStats.videoCachedFrames} frames (${(rendererStats.videoCacheBytes / (1024 * 1024)).toFixed(2)} MB)`,
    );

    // C. Headless silent NV12 compositor frame extraction (NO MP4 export!)
    const runner = new HeadlessExportRunner(dataDir);
    try {
      const pngDir = path.join(workDir, 'silent_frames');
      const renderRes = await runner.renderFrames({
        projectDoc: doc,
        timelineId: 'main',
        frames: [10, 30],
        format: 'png',
        fullResolution: true,
        outputDir: pngDir,
      });
      assert(renderRes.ok, `Silent frame render failed: ${renderRes.error}`);
      assert(renderRes.renderBackend === 'webgl2', `Expected webgl2 backend, got ${renderRes.renderBackend}`);
      assert((renderRes.files?.length ?? 0) === 2, 'Expected 2 silent preview PNG frames');
      for (const fileInfo of renderRes.files!) {
        const rgba = await decodeImageToRgba(fileInfo.path, 1280, 720);
        assertNonBlankSurface({ width: 1280, height: 720, data: rgba, premultiplied: false }, path.basename(fileInfo.path));
      }
    } finally {
      runner.dispose();
    }
  } finally {
    await rendererPool.dispose();
    server.closeAllConnections();
    await server.close();
    await decodePool.dispose();
  }
}

async function main(): Promise<void> {
  await testHitVideoPoolAndNv12Guard();
  await testRendererVideoPoolPreviewLruAndInvalidation();
  await testPreviewPrefetchController();
  await testTwoPhasePlayStartup();
  await testRealCDriveBenchmarkAndSilentFrames();
  console.log('PASS: verify-video-preview-perf succeeded.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
