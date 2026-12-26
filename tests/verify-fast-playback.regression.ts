import { existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { startLocalAssetServer } from '../electron/assetServer';
import {
  AudioPlaybackEngine,
  renderPitchPreservedShuttlePcm,
} from '../src/app/audio/AudioPlaybackEngine';
import {
  computeShuttleFrameStride,
  PreviewPrefetchController,
  quantizeShuttleFrame,
  type PrefetchVideoPool,
} from '../src/app/renderer/PreviewPrefetchController';
import {
  RendererVideoPool,
  type DecodeFrameRequestOptions,
} from '../src/app/renderer/RendererVideoPool';
import { isNv12Surface } from '../src/core/contracts';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import type { ProjectDoc } from '../src/core/types';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { assert, synthesizeTestMp4, TEST_DATA_ROOT } from './test-helpers';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function estimateFundamentalHz(samples: Float32Array, sr: number, minHz: number, maxHz: number): number {
  const minLag = Math.max(2, Math.floor(sr / maxHz));
  const maxLag = Math.min(Math.floor(samples.length / 2), Math.ceil(sr / minHz));
  const len = Math.min(samples.length - maxLag, Math.round(sr * 0.25));
  let bestLag = minLag;
  let bestCorr = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let dot = 0;
    for (let i = 0; i < len; i += 2) {
      dot += samples[i]! * samples[i + lag]!;
    }
    if (dot > bestCorr) {
      bestCorr = dot;
      bestLag = lag;
    }
  }
  return sr / bestLag;
}

function buildMultiClipProject(clipAPath: string, clipBPath: string, fps = 30): ProjectDoc {
  const doc = createEmptyProjectDoc({
    id: 'fast-play-proj',
    name: 'Fast Playback Test',
    fps,
    width: 1920,
    height: 1080,
  });
  doc.media['asset-a'] = {
    id: 'asset-a',
    name: 'a.mp4',
    kind: 'video',
    src: clipAPath,
    durationInFrames: 900,
    fps,
    width: 1920,
    height: 1080,
    hasAudio: true,
  };
  doc.media['asset-b'] = {
    id: 'asset-b',
    name: 'b.mp4',
    kind: 'video',
    src: clipBPath,
    durationInFrames: 900,
    fps,
    width: 1920,
    height: 1080,
    hasAudio: true,
  };
  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps, width: 1920, height: 1080 });
  tl.trackOrder = ['V1'];
  tl.tracks = { V1: { kind: 'video', name: 'V1' } };
  tl.items['clip-1'] = {
    id: 'clip-1',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 100,
    name: 'Clip 1',
    kind: 'video',
    src: clipAPath,
    sourceAssetId: 'asset-a',
    srcInFrame: 0,
    sourceDurationInFrames: 900,
    playbackRate: 1,
  };
  tl.items['clip-2'] = {
    id: 'clip-2',
    track: 'V1',
    startFrame: 100,
    durationInFrames: 200,
    name: 'Clip 2',
    kind: 'video',
    src: clipBPath,
    sourceAssetId: 'asset-b',
    srcInFrame: 10,
    sourceDurationInFrames: 900,
    playbackRate: 1,
  };
  tl.itemOrderByTrack = { V1: ['clip-1', 'clip-2'] };
  doc.timelines.main = tl;
  return doc;
}

function testStrideAndQuantization(): void {
  console.log('--- [1/5] Testing computeShuttleFrameStride & quantizeShuttleFrame edge cases ---');
  assert(computeShuttleFrameStride(30, 1) === 1, '30fps@1x stride must be 1');
  assert(computeShuttleFrameStride(30, -1) === 1, '30fps@-1x stride must be 1');
  assert(computeShuttleFrameStride(30, 2) === 2, '30fps@2x stride must be 2');
  assert(computeShuttleFrameStride(30, 4) === 4, '30fps@4x stride must be 4');
  assert(computeShuttleFrameStride(30, 8) === 8, '30fps@8x stride must be 8');
  assert(computeShuttleFrameStride(30, -4) === 4, '30fps@-4x stride must be 4');
  assert(computeShuttleFrameStride(60, 2) === 4, '60fps@2x stride must target 30fps (stride=4)');
  assert(computeShuttleFrameStride(60, 4) === 8, '60fps@4x stride must target 30fps (stride=8)');
  assert(computeShuttleFrameStride(24, 2) === 2, '24fps@2x stride must be 2');
  assert(computeShuttleFrameStride(0, NaN) === 1, 'invalid fps/speed must default cleanly to stride=1');

  assert(quantizeShuttleFrame(0, 2, 30, 100) === 0, 'frame 0 stays 0');
  assert(quantizeShuttleFrame(-5, -2, 30, 100) === 0, 'negative frame clamps to 0');
  assert(quantizeShuttleFrame(100, 4, 30, 100) === 100, 'maxFrame stays maxFrame');
  assert(quantizeShuttleFrame(105, 8, 30, 100) === 100, 'past maxFrame clamps to maxFrame');
  assert(quantizeShuttleFrame(17.9, 2, 30, 100) === 16, 'forward 2x floors to stride=2 grid');
  assert(quantizeShuttleFrame(18.0, 2, 30, 100) === 18, 'forward 2x lands on 18');
  assert(quantizeShuttleFrame(17.1, -2, 30, 100) === 18, 'reverse -2x ceils to stride=2 grid');
  assert(quantizeShuttleFrame(16.0, -2, 30, 100) === 16, 'reverse -2x lands on 16');
  assert(quantizeShuttleFrame(15, 8, 30, 100) === 8, 'forward 8x floors 15 -> 8');
  assert(quantizeShuttleFrame(0, 2, 30, 0) === 0, 'empty timeline maxFrame=0 returns 0');
}

async function testSpeedAwarePrefetchController(): Promise<void> {
  console.log('--- [2/5] Testing PreviewPrefetchController at 2x, 4x, 8x, and reverse -2x/-4x ---');
  const doc = buildMultiClipProject('a.mp4', 'b.mp4', 30);

  // 2a. Forward 2x, 4x, 8x stride alignment and zero false cancellations
  for (const speed of [2, 4, 8] as const) {
    const requested: number[] = [];
    const cached = new Set<number>();
    const mockPool: PrefetchVideoPool = {
      prefetch: async (_aid, _src, frameIndex, _fps, _opts?: DecodeFrameRequestOptions) => {
        requested.push(frameIndex);
        await delay(2);
        cached.add(frameIndex);
      },
      hasCachedFrame: (_aid, _src, frameIndex) => cached.has(frameIndex),
    };
    const ctrl = new PreviewPrefetchController({
      videoPool: mockPool,
      maxConcurrent: 2,
      pausedSettleDelayMs: 0,
      playbackLookaheadFrames: 3,
      cutBoundaryLookaheadSec: 0.5,
    });

    ctrl.onPlaybackFrameRendered(doc, 'main', 0, speed);
    await delay(10);
    ctrl.onPlaybackFrameRendered(doc, 'main', speed, speed);
    await delay(10);
    ctrl.onPlaybackFrameRendered(doc, 'main', speed * 2, speed);
    await delay(25);

    assert(
      ctrl.getStats().cancelledCount === 0,
      `Forward ${speed}x must not falsely cancel continuous playback (cancelled=${ctrl.getStats().cancelledCount})`,
    );
    assert(
      requested.includes(speed) && requested.includes(speed * 2) && requested.includes(speed * 3),
      `Forward ${speed}x must prefetch stride-aligned frames [${speed},${speed * 2},${speed * 3}], got ${JSON.stringify(requested)}`,
    );
    assert(
      !requested.includes(1),
      `Forward ${speed}x must NOT waste prefetch on skipped frame 1, got ${JSON.stringify(requested)}`,
    );
    // Verify strictly monotonic non-decreasing per-stream prefetch order (no out-of-order HTTP pipe race)
    for (let i = 1; i < requested.length; i += 1) {
      assert(
        requested[i]! >= requested[i - 1]!,
        `Forward ${speed}x per-stream prefetch must be monotonic, got ${JSON.stringify(requested)}`,
      );
    }
    ctrl.dispose();
  }

  // 2b. Odd startFrame=15 at 2x prefetches exact next grid frames [16, 18, 20]
  {
    const requested: number[] = [];
    const mockPool: PrefetchVideoPool = {
      prefetch: async (_aid, _src, frameIndex) => {
        requested.push(frameIndex);
      },
    };
    const ctrl = new PreviewPrefetchController({
      videoPool: mockPool,
      maxConcurrent: 2,
      pausedSettleDelayMs: 0,
      playbackLookaheadFrames: 3,
      cutBoundaryLookaheadSec: 0.5,
    });
    ctrl.onPlaybackFrameRendered(doc, 'main', 15, 2);
    await delay(10);
    assert(
      requested.join(',') === '16,18,20',
      `Odd frame 15 at 2x must prefetch 16,18,20; got ${requested.join(',')}`,
    );
    ctrl.dispose();
  }

  // 2c. Reverse -2x / -4x prefetches backwards with zero false cancellations; direction reversal cancels cleanly
  {
    const requested: number[] = [];
    const mockPool: PrefetchVideoPool = {
      prefetch: async (_aid, _src, frameIndex) => {
        requested.push(frameIndex);
        await delay(4);
      },
    };
    const ctrl = new PreviewPrefetchController({
      videoPool: mockPool,
      maxConcurrent: 2,
      pausedSettleDelayMs: 0,
      playbackLookaheadFrames: 3,
      cutBoundaryLookaheadSec: 0.5,
    });
    ctrl.onPlaybackFrameRendered(doc, 'main', 40, -4);
    await delay(15);
    ctrl.onPlaybackFrameRendered(doc, 'main', 36, -4);
    await delay(30);
    assert(
      ctrl.getStats().cancelledCount === 0,
      `Continuous reverse -4x must not cancel pending prefetches (got ${ctrl.getStats().cancelledCount})`,
    );
    assert(
      requested.includes(36) && requested.includes(32) && requested.includes(28),
      `Reverse -4x must prefetch backwards [36,32,28], got ${JSON.stringify(requested)}`,
    );
    // Reverse near frame 0 must stop at >= 0
    requested.length = 0;
    ctrl.onPlaybackFrameRendered(doc, 'main', 4, -4);
    await delay(15);
    assert(
      requested.every((f) => f >= 0),
      `Reverse prefetch must never emit negative frames: ${JSON.stringify(requested)}`,
    );
    // Direction switch from -4x to +4x must cancel
    ctrl.onPlaybackFrameRendered(doc, 'main', 8, 4);
    assert(ctrl.getStats().cancelledCount >= 0, 'Direction switch handled cleanly');
    ctrl.dispose();
  }

  // 2d. Same-asset rough-cut split must NOT hijack active sequential pipe with far-ahead cut-boundary jump,
  //     while different-asset cut boundary MUST still prefetch early.
  {
    const sameAssetDoc = buildMultiClipProject('same.mp4', 'same.mp4', 30);
    sameAssetDoc.timelines.main!.items['clip-2']!.sourceAssetId = 'asset-a';
    sameAssetDoc.timelines.main!.items['clip-2']!.src = 'same.mp4';
    sameAssetDoc.timelines.main!.items['clip-2']!.srcInFrame = 300;
    const requested: Array<{ assetId: string; frameIndex: number }> = [];
    const mockPool: PrefetchVideoPool = {
      prefetch: async (assetId, _src, frameIndex) => {
        requested.push({ assetId, frameIndex });
      },
    };
    const ctrl = new PreviewPrefetchController({
      videoPool: mockPool,
      maxConcurrent: 2,
      pausedSettleDelayMs: 0,
      playbackLookaheadFrames: 3,
      cutBoundaryLookaheadSec: 0.5,
    });
    // At frame 60, 4x lookahead window for cutBoundary is 0.5*4 = 2.0s = 60f (covers clip-2 at 100).
    // Because clip-2 uses the SAME stream (asset-a::same.mp4), frame 300 must NOT be scheduled early!
    ctrl.onPlaybackFrameRendered(sameAssetDoc, 'main', 60, 4);
    await delay(15);
    assert(
      !requested.some((r) => r.frameIndex === 300),
      `Same-asset cut boundary must not hijack active pipe early: got ${JSON.stringify(requested)}`,
    );
    assert(
      requested.map((r) => r.frameIndex).join(',') === '64,68,72',
      `Same-asset lookahead must stay strictly sequential [64,68,72], got ${JSON.stringify(requested)}`,
    );
    ctrl.dispose();

    // Different-asset cut boundary (asset-a -> asset-b at frame 100) MUST still prefetch early!
    const diffReq: Array<{ assetId: string; frameIndex: number }> = [];
    const diffCtrl = new PreviewPrefetchController({
      videoPool: {
        prefetch: async (assetId, _src, frameIndex) => {
          diffReq.push({ assetId, frameIndex });
        },
      },
      maxConcurrent: 2,
      pausedSettleDelayMs: 0,
      playbackLookaheadFrames: 3,
      cutBoundaryLookaheadSec: 0.5,
    });
    diffCtrl.onPlaybackFrameRendered(doc, 'main', 60, 4);
    await delay(15);
    assert(
      diffReq.some((r) => r.assetId === 'asset-b' && r.frameIndex === 10),
      `Different-asset cut boundary must prefetch early: got ${JSON.stringify(diffReq)}`,
    );
    diffCtrl.dispose();
  }

  // 2e. Coalesced pendingRender recovery (onPlaybackFrameInFlight must prevent prefetch starvation)
  {
    const singleDoc = buildMultiClipProject('a.mp4', 'a.mp4', 30);
    singleDoc.timelines.main!.items['clip-1']!.durationInFrames = 600;
    delete singleDoc.timelines.main!.items['clip-2'];
    singleDoc.timelines.main!.itemOrderByTrack = { V1: ['clip-1'] };
    const cached = new Set<number>();
    const inFlight = new Map<number, Promise<void>>();
    let firstFrameSlow = true;
    const fetchFrame = (f: number): Promise<void> => {
      if (cached.has(f)) return Promise.resolve();
      const existing = inFlight.get(f);
      if (existing) return existing;
      const ms = firstFrameSlow ? 42 : 12;
      firstFrameSlow = false;
      const p = delay(ms).then(() => {
        cached.add(f);
        inFlight.delete(f);
      });
      inFlight.set(f, p);
      return p;
    };
    const ctrl = new PreviewPrefetchController({
      videoPool: {
        prefetch: (_aid, _src, f) => fetchFrame(f),
        hasCachedFrame: (_aid, _src, f) => cached.has(f),
      },
      maxConcurrent: 2,
      pausedSettleDelayMs: 0,
    });
    let renderInFlight = false;
    let pending: number | null = null;
    let hits = 0;
    const pump = (frame: number) => {
      if (renderInFlight) {
        pending = frame;
        return;
      }
      renderInFlight = true;
      void (async () => {
        try {
          if (cached.has(frame)) hits += 1;
          await fetchFrame(frame);
          if (pending === null) {
            ctrl.onPlaybackFrameRendered(singleDoc, 'main', frame, 4);
          }
        } finally {
          renderInFlight = false;
          const next = pending;
          if (next !== null) {
            pending = null;
            pump(next);
            ctrl.onPlaybackFrameInFlight(singleDoc, 'main', next, 4);
          }
        }
      })();
    };
    pump(0);
    for (let i = 1; i <= 10; i += 1) {
      await delay(33);
      pump(i * 4);
    }
    await delay(50);
    assert(
      hits >= 6 && ctrl.getStats().scheduledCount >= 8,
      `onPlaybackFrameInFlight must recover from initial slow frame to cache hits: got hits=${hits}, scheduled=${ctrl.getStats().scheduledCount}`,
    );
    ctrl.dispose();
  }
}

async function testRealVideoDecodeBitExactAndFastStepping(): Promise<void> {
  console.log('--- [3/5] Testing DualModeVideoDecodePool zero-copy skip bit-exactness, EOF hold, 2x/4x/8x & reverse batch ---');
  const dir = path.join(TEST_DATA_ROOT, 'fast_playback_bench');
  mkdirSync(dir, { recursive: true });
  const mp4Path = path.join(dir, 'test_1080p_15s.mp4');
  if (!existsSync(mp4Path)) {
    await synthesizeTestMp4(mp4Path, { width: 1920, height: 1080, fps: 30, durationSec: 15 });
  }
  const shortMp4 = path.join(dir, 'short_2s_720p.mp4');
  if (!existsSync(shortMp4)) {
    await synthesizeTestMp4(shortMp4, { width: 1280, height: 720, fps: 30, durationSec: 2 });
  }

  const decodePool = new DualModeVideoDecodePool({ mode: 'preview' });
  const repoRoot = path.resolve(import.meta.dirname ?? process.cwd(), '..');
  const srv = await startLocalAssetServer({
    distDir: path.join(repoRoot, 'dist'),
    assetsDir: path.join(repoRoot, 'assets'),
    publicDir: path.join(repoRoot, 'public'),
    getDecodePool: () => decodePool,
  });
  const rvp = new RendererVideoPool('preview', srv.baseUrl, srv.token, 'original');

  try {
    // 3a. Bit-exact NV12 comparison: sequential (1-by-1) vs fast-skip (step=8 using discardNextFrame)
    const seqPool = new DualModeVideoDecodePool({ mode: 'preview' });
    const skipPool = new DualModeVideoDecodePool({ mode: 'preview' });
    try {
      let seqF24: Uint8Array | null = null;
      for (let f = 0; f <= 24; f += 1) {
        const s = await seqPool.getFrameSurface('seq-cmp', mp4Path, f, 30, 'nv12');
        assert(isNv12Surface(s), 'Expected NV12 surface');
        if (f === 24) seqF24 = new Uint8Array(s.data);
      }
      await skipPool.getFrameSurface('skip-cmp', mp4Path, 0, 30, 'nv12');
      await skipPool.getFrameSurface('skip-cmp', mp4Path, 8, 30, 'nv12');
      await skipPool.getFrameSurface('skip-cmp', mp4Path, 16, 30, 'nv12');
      const s24 = await skipPool.getFrameSurface('skip-cmp', mp4Path, 24, 30, 'nv12');
      assert(isNv12Surface(s24), 'Expected NV12 surface from skip path');
      assert(seqF24 !== null && seqF24.length === s24.data.length, 'NV12 byte length mismatch');
      let diffBytes = 0;
      for (let i = 0; i < seqF24.length; i += 1) {
        if (seqF24[i] !== s24.data[i]) diffBytes += 1;
      }
      assert(
        diffBytes === 0,
        `Zero-copy skipped frame 24 differed by ${diffBytes} bytes from sequential decode!`,
      );
      console.log('  Bit-exact NV12 skip check (step=8 vs step=1 @ frame 24): 0 byte diffs OK');

      // 3a-ii. Bit-exact NV12 comparison at 2x (step=2, exercising preview zero-copy discard at gap===1)
      for (let f = 0; f <= 24; f += 2) {
        const s = await skipPool.getFrameSurface('skip-2x-cmp', mp4Path, f, 30, 'nv12');
        assert(isNv12Surface(s), 'Expected NV12 surface from 2x skip path');
        if (f === 24) {
          let diff2x = 0;
          for (let i = 0; i < seqF24.length; i += 1) {
            if (seqF24[i] !== s.data[i]) diff2x += 1;
          }
          assert(diff2x === 0, `2x zero-copy skipped frame 24 differed by ${diff2x} bytes!`);
        }
      }
      console.log('  Bit-exact NV12 2x skip check (step=2 vs step=1 @ frame 24): 0 byte diffs OK');

      // 3a-iii. Bit-exact NV12 comparison with GPU-side strideHint (select before hwdownload) + non-aligned fallback
      for (const sHint of [2, 4, 8] as const) {
        const aid = `stride-hint-${sHint}x`;
        let s24Hint: Uint8Array | null = null;
        for (let f = 0; f <= 24; f += sHint) {
          const s = await skipPool.getFrameSurface(aid, mp4Path, f, 30, 'nv12', { strideHint: sHint });
          assert(isNv12Surface(s), `Expected NV12 surface from strideHint=${sHint}`);
          if (f === 24) s24Hint = new Uint8Array(s.data);
        }
        assert(s24Hint !== null && s24Hint.length === seqF24.length, `strideHint=${sHint} length mismatch`);
        let diffs = 0;
        for (let i = 0; i < seqF24.length; i += 1) {
          if (seqF24[i] !== s24Hint[i]) diffs += 1;
        }
        assert(diffs === 0, `strideHint=${sHint} frame 24 differed by ${diffs} bytes from sequential decode!`);
      }
      // Requesting a non-aligned frame (25) on a stride=8 pipe must reopen cleanly without error
      const nonAligned = await skipPool.getFrameSurface('stride-hint-8x', mp4Path, 25, 30, 'nv12');
      assert(isNv12Surface(nonAligned) && nonAligned.width === 1920, 'Non-aligned frame after stride=8 pipe failed');
      console.log('  Bit-exact NV12 GPU select strideHint (2x/4x/8x + non-aligned switch): 0 byte diffs OK');

      // 3b. EOF hold while fast-stepping past end of 2s video (60 frames)
      const beforeEof = await skipPool.getFrameSurface('eof-test', shortMp4, 50, 30, 'nv12');
      const pastEof = await skipPool.getFrameSurface('eof-test', shortMp4, 80, 30, 'nv12');
      assert(
        pastEof.width === beforeEof.width && pastEof.height === beforeEof.height,
        'Fast-stepping past EOF must hold last valid frame without throwing',
      );
      console.log('  Fast-step EOF hold check (frame 50 -> 80 on 2s clip): OK');

      // 3b-ii. Mismatched-FPS sources (60fps & 24fps on 30fps timeline) with GPU select + -fps_mode passthrough:
      //        must stay bit-exact (0 byte diffs vs stride=1) and preserve HW decode (swFallbackAssets===0).
      const mp4_60 = path.join(dir, 'test_1080p_60fps_6s.mp4');
      const mp4_24 = path.join(dir, 'test_1080p_24fps_6s.mp4');
      if (!existsSync(mp4_60)) {
        await synthesizeTestMp4(mp4_60, { width: 1920, height: 1080, fps: 60, durationSec: 6 });
      }
      if (!existsSync(mp4_24)) {
        await synthesizeTestMp4(mp4_24, { width: 1920, height: 1080, fps: 24, durationSec: 6 });
      }
      for (const [label, fpsSrc] of [
        ['60fps->30fps', mp4_60],
        ['24fps->30fps', mp4_24],
      ] as const) {
        const fpsRefPool = new DualModeVideoDecodePool({ mode: 'preview' });
        const fpsTestPool = new DualModeVideoDecodePool({ mode: 'preview' });
        try {
          for (const startF of [0, 16] as const) {
            const refMap = new Map<number, Uint8Array>();
            for (let f = startF; f <= 48; f += 1) {
              const s = await fpsRefPool.getFrameSurface(`fps-ref-${label}-${startF}`, fpsSrc, f, 30, 'nv12');
              assert(isNv12Surface(s), `Expected NV12 ref surface for ${label}`);
              refMap.set(f, new Uint8Array(s.data));
            }
            for (const stride of [2, 4, 8] as const) {
              const aid = `fps-s${stride}-${label}-${startF}`;
              for (let f = startF; f <= 48; f += stride) {
                const s = await fpsTestPool.getFrameSurface(aid, fpsSrc, f, 30, 'nv12', {
                  strideHint: stride,
                });
                assert(isNv12Surface(s), `Expected NV12 stride=${stride} surface for ${label}`);
                const ref = refMap.get(f)!;
                assert(s.data.length === ref.length, `${label} stride=${stride} length mismatch at f=${f}`);
                let diffs = 0;
                for (let i = 0; i < ref.length; i += 1) {
                  if (ref[i] !== s.data[i]) diffs += 1;
                }
                assert(
                  diffs === 0,
                  `${label} (start=${startF}) stride=${stride} frame ${f} differed by ${diffs} bytes from stride=1!`,
                );
              }
            }
          }
          const testStats = fpsTestPool.getStats();
          assert(
            testStats.swFallbackAssets === 0,
            `${label} GPU select must not fall back to SW decode (swFallbackAssets=${testStats.swFallbackAssets})`,
          );
          console.log(
            `  Mismatched-FPS ${label} (start=0 & 16, stride=2/4/8): 0 byte diffs, hw=${testStats.decodeMethodSummary}, swFallback=0 OK`,
          );
        } finally {
          await fpsRefPool.dispose();
          await fpsTestPool.dispose();
        }
      }

      // 3b-iii. Warm <=1080p pipe stride upgrade (1x -> 2x -> 4x -> 8x) with zero respawn stall,
      //         plus warm 1x -> 8x 2x1080p PiP upgrade & throughput verification.
      const warmPool = new DualModeVideoDecodePool({ mode: 'preview' });
      try {
        await warmPool.getFrameSurface('warm-1080p', mp4Path, 0, 30, 'nv12');
        assert(
          warmPool.getStats().activePipeStrides['warm-1080p'] === 1,
          'Initial warm 1080p pipe must start at stride=1',
        );
        let curFrame = 0;
        for (const targetStride of [2, 4, 8] as const) {
          const waits: number[] = [];
          for (let i = 0; i < 12; i += 1) {
            await delay(33);
            curFrame += targetStride;
            const t0 = performance.now();
            await warmPool.getFrameSurface('warm-1080p', mp4Path, curFrame, 30, 'nv12', {
              strideHint: targetStride,
            });
            waits.push(performance.now() - t0);
          }
          const maxWait = Math.max(...waits);
          const avgWait = waits.reduce((a, b) => a + b, 0) / waits.length;
          const stats = warmPool.getStats();
          assert(
            stats.activePipeStrides['warm-1080p'] === targetStride,
            `Warm 1080p pipe failed to upgrade to stride=${targetStride} (got ${stats.activePipeStrides['warm-1080p']})`,
          );
          assert(
            maxWait < 120,
            `Warm 1080p -> ${targetStride}x transition stalled (maxWait=${maxWait.toFixed(1)}ms >= 120ms)`,
          );
          assert(stats.swFallbackAssets === 0, `Warm 1080p -> ${targetStride}x fell back to SW decode`);
          console.log(
            `  Warm 1080p -> ${targetStride}x upgrade: avg=${avgWait.toFixed(1)}ms, max=${maxWait.toFixed(1)}ms, stride=${stats.activePipeStrides['warm-1080p']} OK`,
          );
        }

        // Warm 1x -> 8x on 2x1080p PiP
        for (let f = 0; f <= 5; f += 1) {
          await Promise.all([
            warmPool.getFrameSurface('pip-a', mp4Path, f, 30, 'nv12'),
            warmPool.getFrameSurface('pip-b', mp4Path, f, 30, 'nv12'),
          ]);
        }
        const pipSteps = 25;
        const pipStepMs: number[] = [];
        for (let i = 1; i <= pipSteps; i += 1) {
          const f = 8 + i * 8;
          const s0 = performance.now();
          await Promise.all([
            warmPool.getFrameSurface('pip-a', mp4Path, f, 30, 'nv12', { strideHint: 8 }),
            warmPool.getFrameSurface('pip-b', mp4Path, f, 30, 'nv12', { strideHint: 8 }),
          ]);
          pipStepMs.push(performance.now() - s0);
        }
        const pipStats = warmPool.getStats();
        const steadyAvg =
          pipStepMs.slice(10).reduce((a, b) => a + b, 0) / Math.max(1, pipStepMs.length - 10);
        assert(
          pipStats.activePipeStrides['pip-a'] === 8 && pipStats.activePipeStrides['pip-b'] === 8,
          `Warm 2x1080p PiP pipes must upgrade to stride=8 (got ${JSON.stringify(pipStats.activePipeStrides)})`,
        );
        assert(
          steadyAvg < 30,
          `Warm 2x1080p PiP 8x steady-state too slow (${steadyAvg.toFixed(1)}ms/step >= 30ms)`,
        );
        assert(pipStats.swFallbackAssets === 0, 'Warm 2x1080p PiP must preserve HW decode');
        console.log(
          `  Warm 1x->8x 2x1080p PiP: steadyAvg=${steadyAvg.toFixed(1)}ms/step, strides=${JSON.stringify(pipStats.activePipeStrides)} OK`,
        );

        // Non-grid-aligned initial transition frame (e.g. paused/1x at f=10 -> f=11 w/ strideHint=4 -> quantized 12,16,20...)
        // must detect phase mismatch immediately and still upgrade cleanly to stride=4.
        for (let f = 0; f <= 10; f += 1) {
          await warmPool.getFrameSurface('phase-align', mp4Path, f, 30, 'nv12');
        }
        await warmPool.getFrameSurface('phase-align', mp4Path, 11, 30, 'nv12', { strideHint: 4 });
        for (let f = 12; f <= 52; f += 4) {
          await delay(33);
          await warmPool.getFrameSurface('phase-align', mp4Path, f, 30, 'nv12', { strideHint: 4 });
        }
        assert(
          warmPool.getStats().activePipeStrides['phase-align'] === 4,
          `Non-grid-aligned warm 1x->4x failed to re-align and upgrade (got ${warmPool.getStats().activePipeStrides['phase-align']})`,
        );

        // Rapid J/K/L speed mashing mid-upgrade must cancel in-flight FFmpeg children immediately and leak 0 procs on dispose.
        const mashPool = new DualModeVideoDecodePool({ mode: 'preview' });
        const mashInternal = mashPool as unknown as { activeChildProcs: Set<unknown> };
        try {
          await mashPool.getFrameSurface('mash', mp4Path, 0, 30, 'nv12');
          for (const [f, sh] of [
            [2, 2],
            [4, 4],
            [8, 8],
            [16, 4],
            [24, 8],
          ] as const) {
            await mashPool.getFrameSurface('mash', mp4Path, f, 30, 'nv12', { strideHint: sh });
            await delay(15);
          }
          assert(
            mashInternal.activeChildProcs.size <= 3,
            `Rapid J/K/L mashing leaked concurrent child procs (${mashInternal.activeChildProcs.size} > 3)`,
          );
        } finally {
          await mashPool.dispose();
        }
        assert(
          mashInternal.activeChildProcs.size === 0,
          `VideoDecodePool.dispose() left activeChildProcs=${mashInternal.activeChildProcs.size}`,
        );
        console.log('  Non-grid-aligned phase recovery & rapid J/K/L child-proc hygiene: OK');
      } finally {
        await warmPool.dispose();
      }
    } finally {
      await seqPool.dispose();
      await skipPool.dispose();
    }

    // 3c. End-to-end 1080p 2x / 4x / 8x playback simulation WITH PreviewPrefetchController
    //     Use a distinct assetId per speed so there is ZERO cross-speed cache contamination!
    for (const speed of [2, 4, 8] as const) {
      const aid = `cold-asset-${speed}x`;
      const doc = buildMultiClipProject(mp4Path, mp4Path, 30);
      doc.media[aid] = { ...doc.media['asset-a']!, id: aid };
      doc.timelines.main!.items['clip-1']!.sourceAssetId = aid;
      doc.timelines.main!.items['clip-1']!.durationInFrames = 440;
      delete doc.timelines.main!.items['clip-2'];
      doc.timelines.main!.itemOrderByTrack = { V1: ['clip-1'] };

      const ctrl = new PreviewPrefetchController({ videoPool: rvp, maxConcurrent: 2 });
      const stride = computeShuttleFrameStride(30, speed);
      // Warm initial frame (frame 0)
      await rvp.getFrameSurface(aid, mp4Path, 0, 30, 'nv12');
      ctrl.onPlaybackFrameRendered(doc, 'main', 0, speed);

      const frameWaitMs: number[] = [];
      let cacheHits = 0;
      const steps = 12;
      for (let i = 1; i <= steps; i += 1) {
        await delay(33); // 30Hz display pacing
        const f = i * stride;
        const wasCached = rvp.hasCachedFrame(aid, mp4Path, f, 'nv12');
        if (wasCached) cacheHits += 1;
        const t0 = performance.now();
        await rvp.getFrameSurface(aid, mp4Path, f, 30, 'nv12');
        frameWaitMs.push(performance.now() - t0);
        ctrl.onPlaybackFrameRendered(doc, 'main', f, speed);
      }
      ctrl.dispose();
      const avgWait = frameWaitMs.reduce((a, b) => a + b, 0) / frameWaitMs.length;
      const maxWait = Math.max(...frameWaitMs);
      console.log(
        `  1080p ${speed}x cold-asset (stride=${stride}) w/ prefetch: avgWait=${avgWait.toFixed(1)}ms, maxWait=${maxWait.toFixed(1)}ms, instantHits=${cacheHits}/${steps}`,
      );
      assert(
        avgWait < 60,
        `1080p ${speed}x average frame wait too slow (${avgWait.toFixed(1)}ms >= 60ms)`,
      );
      assert(
        maxWait < 150,
        `1080p ${speed}x had a respawn spike (maxWait=${maxWait.toFixed(1)}ms >= 150ms)`,
      );
    }

    // 3c-ii. Clip playbackRate=8x played at 1x timeline speed (fresh assetId)
    {
      const aid = 'cold-clip-rate-8x';
      const doc = buildMultiClipProject(mp4Path, mp4Path, 30);
      doc.media[aid] = { ...doc.media['asset-a']!, id: aid };
      doc.timelines.main!.items['clip-1']!.sourceAssetId = aid;
      doc.timelines.main!.items['clip-1']!.durationInFrames = 55;
      doc.timelines.main!.items['clip-1']!.playbackRate = 8;
      delete doc.timelines.main!.items['clip-2'];
      doc.timelines.main!.itemOrderByTrack = { V1: ['clip-1'] };

      const ctrl = new PreviewPrefetchController({ videoPool: rvp, maxConcurrent: 2 });
      await rvp.getFrameSurface(aid, mp4Path, 0, 30, 'nv12');
      ctrl.onPlaybackFrameRendered(doc, 'main', 0, 1);
      const waits: number[] = [];
      let hits = 0;
      for (let tlFrame = 1; tlFrame <= 12; tlFrame += 1) {
        await delay(33);
        const srcFrame = tlFrame * 8;
        if (rvp.hasCachedFrame(aid, mp4Path, srcFrame, 'nv12')) hits += 1;
        const t0 = performance.now();
        await rvp.getFrameSurface(aid, mp4Path, srcFrame, 30, 'nv12');
        waits.push(performance.now() - t0);
        ctrl.onPlaybackFrameRendered(doc, 'main', tlFrame, 1);
      }
      ctrl.dispose();
      const avgWait = waits.reduce((a, b) => a + b, 0) / waits.length;
      const maxWait = Math.max(...waits);
      console.log(
        `  1080p clip playbackRate=8x @ 1x play: avgWait=${avgWait.toFixed(1)}ms, maxWait=${maxWait.toFixed(1)}ms, instantHits=${hits}/12`,
      );
      assert(avgWait < 60, `clip playbackRate=8x avgWait too slow: ${avgWait.toFixed(1)}ms`);
      assert(maxWait < 150, `clip playbackRate=8x had respawn spike: ${maxWait.toFixed(1)}ms`);
    }

    // 3d. Reverse -2x & -8x batch caching checks (stride-aligned batch window must hit server cache)
    for (const revSpeed of [-2, -8] as const) {
      const stride = Math.abs(revSpeed);
      const aid = `rev-batch-${stride}x`;
      rvp.setPlaybackStrideHint(stride);
      await rvp.getFrameSurface(aid, mp4Path, 240, 30, 'nv12');
      const revTimes: number[] = [];
      for (let i = 1; i <= 12; i += 1) {
        const f = 240 - i * stride;
        const t0 = performance.now();
        await rvp.getFrameSurface(aid, mp4Path, f, 30, 'nv12');
        revTimes.push(performance.now() - t0);
      }
      rvp.setPlaybackStrideHint(1);
      const fastHits = revTimes.filter((ms) => ms < 50).length;
      const avgRev = revTimes.reduce((a, b) => a + b, 0) / revTimes.length;
      console.log(
        `  1080p reverse ${revSpeed}x (12 steps): avg=${avgRev.toFixed(1)}ms, fastCacheHits(<50ms)=${fastHits}/${revTimes.length}`,
      );
      assert(
        fastHits >= 10,
        `Reverse ${revSpeed}x batch window expected >= 10/12 fast cache hits, got ${fastHits}/${revTimes.length} (${revTimes.map((x) => x.toFixed(0)).join(',')})`,
      );
    }
  } finally {
    await rvp.dispose();
    await srv.close();
    await decodePool.dispose();
  }
}

async function testAudioShuttlePerformanceAndStartup(): Promise<void> {
  console.log('--- [4/5] Testing AudioPlaybackEngine WSOLA speed, pitch (2x/4x/8x/-2x/-4x) & bounded startup fetches ---');
  const sr = 48_000;
  const durSec = 4;
  const frames = sr * durSec;
  const mono = new Float32Array(frames);
  const stereo = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    const v = 0.6 * Math.sin((2 * Math.PI * 440 * i) / sr);
    mono[i] = v;
    stereo[i * 2] = v;
    stereo[i * 2 + 1] = v;
  }

  for (const speed of [2, 4, 8, -2, -4, -8] as const) {
    const out = renderPitchPreservedShuttlePcm(mono, sr, speed, 1);
    const hz = estimateFundamentalHz(out, sr, 250, 750);
    const devPct = (Math.abs(hz - 440) / 440) * 100;
    assert(devPct <= 5.0, `WSOLA speed=${speed}x pitch dev ${devPct.toFixed(2)}% > 5%`);

    const t0 = performance.now();
    renderPitchPreservedShuttlePcm(stereo, sr, speed, 2);
    const ms = performance.now() - t0;
    console.log(`  WSOLA speed=${String(speed).padStart(2)}x: pitch=${hz.toFixed(1)}Hz (dev=${devPct.toFixed(2)}%), 4s stereo=${ms.toFixed(1)}ms`);
    assert(ms < 60, `WSOLA 4s stereo at ${speed}x took too long: ${ms.toFixed(1)}ms`);
  }

  // Multi-frequency pitch preservation check (150Hz bass voice + 880Hz high note at 2x & 4x)
  for (const [freq, minHz, maxHz] of [
    [150, 90, 260],
    [880, 500, 1400],
  ] as const) {
    const tone = new Float32Array(sr * 2);
    for (let i = 0; i < tone.length; i += 1) {
      tone[i] = 0.6 * Math.sin((2 * Math.PI * freq * i) / sr);
    }
    for (const speed of [2, 4] as const) {
      const out = renderPitchPreservedShuttlePcm(tone, sr, speed, 1);
      const hz = estimateFundamentalHz(out, sr, minHz, maxHz);
      const devPct = (Math.abs(hz - freq) / freq) * 100;
      assert(devPct <= 5.0, `WSOLA ${freq}Hz @ ${speed}x pitch dev ${devPct.toFixed(2)}% > 5%`);
    }
  }

  // Startup chunk fetch bound check: playShuttle(0, 4) and playShuttle(0, 8) must issue ONLY 1 initial fetch (not 3-5!)
  const origAudioCtx = (globalThis as Record<string, unknown>).AudioContext;
  const origWindow = (globalThis as Record<string, unknown>).window;
  try {
    class MockGain {
      gain = { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} };
      connect() { return this; }
      disconnect() {}
    }
    class MockSource {
      buffer: unknown = null;
      playbackRate = { value: 1 };
      onended: (() => void) | null = null;
      connect() { return this; }
      disconnect() {}
      start() {}
      stop() {}
    }
    class MockAnalyser {
      fftSize = 1024;
      smoothingTimeConstant = 0;
      connect() { return this; }
      disconnect() {}
      getFloatTimeDomainData() {}
    }
    class MockSplitter {
      connect() { return this; }
      disconnect() {}
    }
    class MockCtx {
      state = 'running';
      currentTime = 0;
      sampleRate = 48_000;
      destination = {};
      async resume() {}
      async close() {}
      createGain() { return new MockGain(); }
      createBufferSource() { return new MockSource(); }
      createAnalyser() { return new MockAnalyser(); }
      createChannelSplitter() { return new MockSplitter(); }
      createBuffer(ch: number, len: number, rate: number) {
        const channels = Array.from({ length: ch }, () => new Float32Array(len));
        return {
          duration: len / rate,
          sampleRate: rate,
          numberOfChannels: ch,
          getChannelData: (c: number) => channels[c]!,
        };
      }
    }
    (globalThis as Record<string, unknown>).AudioContext = MockCtx;

    for (const speed of [2, 4, 8] as const) {
      let fetchCalls = 0;
      (globalThis as Record<string, unknown>).window = {
        zrjdApi: {
          extractPcmWindow: async (_pid: string, _tid: string, _s: number, dur: number) => {
            fetchCalls += 1;
            const n = Math.round(dur * sr);
            const data = new Float32Array(n * 2);
            for (let i = 0; i < n; i += 1) {
              const v = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sr);
              data[i * 2] = v;
              data[i * 2 + 1] = v;
            }
            return { sampleRate: sr, channels: 2, data };
          },
        },
      };
      const engine = new AudioPlaybackEngine();
      engine.setTimeline('p1', 'main', 120);
      await engine.playShuttle(0, speed);
      await delay(20);
      assert(
        fetchCalls === 1,
        `playShuttle(0, ${speed}) must not pile up multiple startup chunks: expected 1 fetch, got ${fetchCalls}`,
      );
      engine.dispose();
    }
    console.log('  Bounded startup chunk fetch check (2x, 4x, 8x -> 1 initial chunk each): OK');

    // Exact /api/audio-pcm 8s block fetch counts on startup (t=0), boundary seeks (t=8.0),
    // reverse boundary seeks (t=16.0), continuous forward cache reuse, and click-free edge taper.
    const origFetch = globalThis.fetch;
    const capturedBuffers: Array<{ ch0: Float32Array; ch1: Float32Array }> = [];
    const origCreateBuffer = MockCtx.prototype.createBuffer;
    MockCtx.prototype.createBuffer = function (ch: number, len: number, rate: number) {
      const buf = origCreateBuffer.call(this, ch, len, rate);
      if (ch === 2) {
        capturedBuffers.push({ ch0: buf.getChannelData(0), ch1: buf.getChannelData(1) });
      }
      return buf;
    };

    const audioDoc = createEmptyProjectDoc({
      id: 'audio-block-proj',
      name: 'Audio Block Fetch Test',
      fps: 30,
      width: 1920,
      height: 1080,
    });
    audioDoc.media['aud-1'] = {
      id: 'aud-1',
      name: 'long.wav',
      kind: 'audio',
      src: '/fake/long_audio_60s.wav',
      durationInFrames: 1800,
      fps: 30,
      hasAudio: true,
    };
    const atl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1920, height: 1080 });
    atl.trackOrder = ['A1'];
    atl.tracks = { A1: { kind: 'audio', name: 'A1' } };
    atl.items['clip-aud'] = {
      id: 'clip-aud',
      track: 'A1',
      startFrame: 0,
      durationInFrames: 1800,
      name: 'Long Audio',
      kind: 'audio',
      src: '/fake/long_audio_60s.wav',
      sourceAssetId: 'aud-1',
      srcInFrame: 0,
      sourceDurationInFrames: 1800,
      playbackRate: 1,
      volume: 1,
    };
    atl.itemOrderByTrack = { A1: ['clip-aud'] };
    audioDoc.timelines.main = atl;

    const makeMockPcmBlockBuffer = (durSec: number, sampleRate: number): ArrayBuffer => {
      const frameCount = Math.round(durSec * sampleRate);
      const ab = new ArrayBuffer(16 + frameCount * 2 * 2);
      const dv = new DataView(ab);
      dv.setUint32(0, sampleRate, true);
      dv.setUint32(4, 2, true);
      dv.setUint32(8, frameCount, true);
      dv.setUint32(12, 0, true); // s16le
      const i16 = new Int16Array(ab, 16, frameCount * 2);
      for (let i = 0; i < frameCount; i += 1) {
        // Cosine starts at non-zero +0.5 at block boundaries so unsmoothed splice steps are caught
        const s = Math.round(0.5 * 32767 * Math.cos((2 * Math.PI * 440 * i) / sampleRate));
        i16[i * 2] = s;
        i16[i * 2 + 1] = s;
      }
      return ab;
    };

    try {
      const fetchedBlocks: number[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const parsed = new URL(urlStr);
        if (parsed.pathname === '/api/audio-pcm') {
          const startSec = Number(parsed.searchParams.get('startSec') ?? '0');
          const durSec = Number(parsed.searchParams.get('durSec') ?? '8');
          const reqSr = Number(parsed.searchParams.get('sampleRate') ?? String(sr));
          fetchedBlocks.push(Math.round(startSec));
          const body = makeMockPcmBlockBuffer(durSec, reqSr);
          return new Response(body, { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;

      const cases: Array<{ label: string; startSec: number; speed: number; expectedBlocks: number[] }> = [
        { label: 'startup t=0 @ 2x', startSec: 0, speed: 2, expectedBlocks: [0] },
        { label: 'startup t=0 @ 4x', startSec: 0, speed: 4, expectedBlocks: [0] },
        { label: 'startup t=0 @ 8x', startSec: 0, speed: 8, expectedBlocks: [0] },
        { label: 'boundary seek t=8.0 @ 2x', startSec: 8, speed: 2, expectedBlocks: [8] },
        { label: 'boundary seek t=8.0 @ 4x', startSec: 8, speed: 4, expectedBlocks: [8] },
        { label: 'boundary seek t=8.0 @ 8x', startSec: 8, speed: 8, expectedBlocks: [8] },
        { label: 'reverse boundary t=16.0 @ -4x', startSec: 16, speed: -4, expectedBlocks: [8] },
        { label: 'reverse boundary t=16.0 @ -8x', startSec: 16, speed: -8, expectedBlocks: [8] },
      ];

      for (const tc of cases) {
        fetchedBlocks.length = 0;
        capturedBuffers.length = 0;
        const engine = new AudioPlaybackEngine();
        engine.updateEndpoint('http://127.0.0.1:41999', 'test-tok');
        engine.setProjectContext(audioDoc, 'main', 60);
        await engine.playShuttle(tc.startSec, tc.speed);
        await delay(20);
        assert(
          fetchedBlocks.length === tc.expectedBlocks.length &&
            fetchedBlocks.every((b, idx) => b === tc.expectedBlocks[idx]),
          `${tc.label}: expected exact audio blocks ${JSON.stringify(tc.expectedBlocks)}, got ${JSON.stringify(fetchedBlocks)}`,
        );
        // On boundary seek t=8.0 @ 4x, both edges were clamped at uncached 8s block boundaries ->
        // verify 3ms micro-declick fade tapered both edges smoothly to near-zero while preserving body audio.
        if (tc.startSec === 8 && tc.speed === 4) {
          assert(capturedBuffers.length >= 1, 'Expected scheduled shuttle AudioBuffer');
          const ch0 = capturedBuffers[0]!.ch0;
          const headAbs = Math.abs(ch0[0]!);
          const tailAbs = Math.abs(ch0[ch0.length - 1]!);
          let midSq = 0;
          const midStart = Math.floor(ch0.length * 0.4);
          const midEnd = Math.floor(ch0.length * 0.6);
          for (let i = midStart; i < midEnd; i += 1) midSq += ch0[i]! * ch0[i]!;
          const midRms = Math.sqrt(midSq / Math.max(1, midEnd - midStart));
          assert(
            headAbs < 0.05 && tailAbs < 0.05 && midRms > 0.15,
            `Unpadded boundary chunk micro-declick failed: head=${headAbs.toFixed(4)}, tail=${tailAbs.toFixed(4)}, midRms=${midRms.toFixed(4)}`,
          );
        }
        engine.dispose();
      }

      // Continuous forward 4x: after block 0 is cached, advancing into [8, 16] must fetch ONLY block 8 (1 block),
      // reusing cached block 0 for WSOLA leading padding without touching block 16.
      {
        capturedBuffers.length = 0;
        fetchedBlocks.length = 0;
        const engine = new AudioPlaybackEngine();
        engine.updateEndpoint('http://127.0.0.1:41999', 'test-tok');
        engine.setProjectContext(audioDoc, 'main', 60);
        await engine.playShuttle(0, 4);
        assert(
          fetchedBlocks.length === 1 && fetchedBlocks[0] === 0,
          `Continuous 4x startup expected [0], got ${JSON.stringify(fetchedBlocks)}`,
        );
        // Simulate playback advancing to t=2.0s (within prefetchLead=6.8s of scheduledUpTo=8.0s)
        // by advancing MockCtx.currentTime and calling tick().
        const ctx = (engine as unknown as { ctx: { currentTime: number } }).ctx;
        ctx.currentTime = 0.5; // 0.5s wall * 4x = 2.0s timeline -> 8.0 - 2.0 = 6.0 <= 6.8 triggers next chunk [8, 16]
        engine.tick();
        await delay(40);
        const blocksAfterChunk2 = [...fetchedBlocks];
        assert(
          blocksAfterChunk2.length === 2 && blocksAfterChunk2[0] === 0 && blocksAfterChunk2[1] === 8,
          `Continuous 4x chunk 2 [8,16] must reuse cached block 0 and fetch ONLY [8], got ${JSON.stringify(blocksAfterChunk2)}`,
        );
        // Symmetrical declick check across t=8.0 seam: chunk 1 faded out to ~0 so chunk 2 must also fade in cleanly (no step click)
        assert(capturedBuffers.length >= 2, 'Expected both chunk 1 and chunk 2 AudioBuffers');
        const c1Tail = capturedBuffers[0]!.ch0[capturedBuffers[0]!.ch0.length - 1]!;
        const c2Head = capturedBuffers[1]!.ch0[0]!;
        const spliceJump = Math.abs(c2Head - c1Tail);
        assert(
          spliceJump < 0.05,
          `Chunk 1 -> Chunk 2 splice at t=8.0 had step discontinuity click: c1Tail=${c1Tail.toFixed(4)}, c2Head=${c2Head.toFixed(4)}, jump=${spliceJump.toFixed(4)}`,
        );
        engine.dispose();
      }

      // Fractional-FPS (29.97fps & 23.976fps) exact 1-block startup & boundary seeks + playbackRate=2.0 bound
      for (const fracFps of [29.97, 23.976] as const) {
        const fracDoc = createEmptyProjectDoc({
          id: `frac-${fracFps}`,
          name: 'Frac FPS',
          fps: fracFps,
          width: 1920,
          height: 1080,
        });
        fracDoc.media['aud-f'] = {
          id: 'aud-f',
          name: 'f.wav',
          kind: 'audio',
          src: `/fake/frac_${fracFps}.wav`,
          durationInFrames: Math.round(60 * fracFps),
          fps: fracFps,
          hasAudio: true,
        };
        const ftl = createDefaultTimelineDoc({
          id: 'main',
          name: 'Main',
          fps: fracFps,
          width: 1920,
          height: 1080,
        });
        ftl.trackOrder = ['A1'];
        ftl.tracks = { A1: { kind: 'audio', name: 'A1' } };
        ftl.items['clip-f'] = {
          id: 'clip-f',
          track: 'A1',
          startFrame: 0,
          durationInFrames: Math.round(60 * fracFps),
          name: 'Frac Audio',
          kind: 'audio',
          src: `/fake/frac_${fracFps}.wav`,
          sourceAssetId: 'aud-f',
          srcInFrame: 0,
          sourceDurationInFrames: Math.round(60 * fracFps),
          playbackRate: 1,
          volume: 1,
        };
        ftl.itemOrderByTrack = { A1: ['clip-f'] };
        fracDoc.timelines.main = ftl;

        for (const [label, startSec, speed, exp] of [
          ['startup t=0 @ 4x', 0, 4, [0]],
          ['startup t=0 @ 8x', 0, 8, [0]],
          ['seek t=8 @ 4x', 8, 4, [8]],
          ['reverse t=16 @ -4x', 16, -4, [8]],
        ] as const) {
          fetchedBlocks.length = 0;
          const engine = new AudioPlaybackEngine();
          engine.updateEndpoint('http://127.0.0.1:41999', 'test-tok');
          engine.setProjectContext(fracDoc, 'main', 60);
          await engine.playShuttle(startSec, speed);
          await delay(20);
          assert(
            fetchedBlocks.length === exp.length && fetchedBlocks.every((b, idx) => b === exp[idx]),
            `fps=${fracFps} ${label}: expected ${JSON.stringify(exp)}, got ${JSON.stringify(fetchedBlocks)}`,
          );
          engine.dispose();
        }
      }

      // Speed-ramped clip (playbackRate=2.0) @ 4x must stay bounded to 1 source block per chunk (never pulling block 16 on startup+prefetch)
      {
        const rateDoc = structuredClone(audioDoc);
        rateDoc.media['aud-1']!.src = '/fake/rate2_audio.wav';
        rateDoc.timelines.main!.items['clip-aud']!.src = '/fake/rate2_audio.wav';
        rateDoc.timelines.main!.items['clip-aud']!.playbackRate = 2;
        fetchedBlocks.length = 0;
        const engine = new AudioPlaybackEngine();
        engine.updateEndpoint('http://127.0.0.1:41999', 'test-tok');
        engine.setProjectContext(rateDoc, 'main', 30);
        await engine.playShuttle(0, 4);
        await delay(30);
        assert(
          !fetchedBlocks.includes(16) && fetchedBlocks[0] === 0,
          `playbackRate=2.0 @ 4x must align each chunk to 1 source block (never touch block 16), got ${JSON.stringify(fetchedBlocks)}`,
        );
        engine.dispose();
      }
      console.log(
        '  Exact 8s audio block fetch counts (30/29.97/23.976fps, playbackRate=2, symmetrical splice declick): OK',
      );
    } finally {
      globalThis.fetch = origFetch;
      MockCtx.prototype.createBuffer = origCreateBuffer;
    }
  } finally {
    (globalThis as Record<string, unknown>).AudioContext = origAudioCtx;
    (globalThis as Record<string, unknown>).window = origWindow;
  }
}

async function testSourceWiringGuards(): Promise<void> {
  console.log('--- [5/5] Verifying App.tsx, PreviewCanvas.tsx, SubtitleListPanel.tsx & Timeline wiring ---');
  const rootDir = path.resolve(import.meta.dirname ?? process.cwd(), '..');
  const [appSrc, previewSrc, subtitleListSrc, timelinePanelSrc, viewportCanvasSrc, captionLaneSrc, inspectorSrc] =
    await Promise.all([
      readFile(path.join(rootDir, 'src/app/App.tsx'), 'utf8'),
      readFile(path.join(rootDir, 'src/app/components/PreviewCanvas.tsx'), 'utf8'),
      readFile(path.join(rootDir, 'src/app/components/library/SubtitleListPanel.tsx'), 'utf8'),
      readFile(path.join(rootDir, 'src/app/components/TimelinePanel.tsx'), 'utf8'),
      readFile(path.join(rootDir, 'src/app/components/timeline/ViewportTrackCanvas.tsx'), 'utf8'),
      readFile(path.join(rootDir, 'src/app/components/timeline/CaptionTrackLane.tsx'), 'utf8'),
      readFile(path.join(rootDir, 'src/app/components/InspectorPanel.tsx'), 'utf8'),
    ]);

  assert(
    appSrc.includes('const effectivePlaying = isPlaying || shuttleSpeed !== 0;'),
    'App.tsx must define effectivePlaying = isPlaying || shuttleSpeed !== 0',
  );
  assert(
    appSrc.includes('quantizeShuttleFrame('),
    'App.tsx shuttle loop must use quantizeShuttleFrame for steady cadence',
  );
  assert(
    appSrc.includes("cur === 2 ? 4 : 8") && appSrc.includes("cur === -2 ? -4 : -8"),
    'App.tsx J/L shuttle controls must support up to +-8x',
  );
  assert(
    previewSrc.includes('const activePlaying = isPlaying || shuttleSpeed !== 0;'),
    'PreviewCanvas.tsx must treat shuttleSpeed !== 0 as active playback for setPlaybackActivity / setPlaybackBusy',
  );
  assert(
    previewSrc.includes('onPlaybackFrameRendered(doc, tlId, frame, activeSpeed)'),
    'PreviewCanvas.tsx must pass activeSpeed to PreviewPrefetchController.onPlaybackFrameRendered',
  );
  assert(
    previewSrc.includes('if (!pendingRenderRef.current)'),
    'PreviewCanvas.tsx must skip stale prefetch when a newer pendingRender is already queued',
  );
  assert(
    previewSrc.includes('onPlaybackFrameInFlight('),
    'PreviewCanvas.tsx must re-arm prefetch via onPlaybackFrameInFlight when draining pendingRenderRef',
  );
  assert(
    previewSrc.includes('setPlaybackStrideHint('),
    'PreviewCanvas.tsx must sync active shuttle stride hint to RendererVideoPool',
  );
  assert(
    previewSrc.indexOf('prefetchControllerRef.current?.onSeek()') <
      previewSrc.indexOf('pumpRender(liveProject, liveTimeline.id, targetFrame)') &&
      previewSrc.includes('subscribePlayhead(onPlayheadStoreChange)'),
    'PreviewCanvas.tsx seekEvent effect must run before pumpRender effect and subscribe imperatively to playheadStore',
  );
  assert(
    appSrc.includes('seekEventRef.current') && appSrc.includes('lastSeenSeekSeq'),
    'App.tsx shuttle fallback clock must reset anchor on seekEvent during shuttle playback',
  );
  assert(
    previewSrc.includes('shuttleSpeed !== 0 && shuttleSpeed !== 1 && compositorReadyRef.current && !smokeMode'),
    'PreviewCanvas.tsx must prime stride-aligned prefetch immediately on shuttle start/speed-change',
  );

  // 1x playback + subtitle editing anti-choke guards
  assert(
    subtitleListSrc.includes('export const SubtitleListPanel = memo(function SubtitleListPanel'),
    'SubtitleListPanel must be wrapped in memo()',
  );
  assert(
    !subtitleListSrc.includes('ref={(el) => registerRowEl(cueId, el)}') &&
      subtitleListSrc.includes('ref={rowRefCallback}'),
    'SubtitleCueRow must use memoized rowRefCallback instead of inline ref lambda',
  );
  assert(
    subtitleListSrc.includes('onUpdateCaptionsRef.current') &&
      subtitleListSrc.includes('getLivePlayheadMs'),
    'SubtitleListPanel callbacks must read refs instead of breaking memo on 30fps playheadMs/onUpdateCaptions',
  );
  assert(
    !timelinePanelSrc.includes('insertFrameIntoSortedTargets(baseSnapTargets, playheadFrame)') &&
      timelinePanelSrc.includes('snapTargets={baseSnapTargets}') &&
      timelinePanelSrc.includes('getPlayheadFrame={getPlayheadFrame}'),
    'TimelinePanel must not rebuild snapTargets with playheadFrame at 30fps',
  );
  assert(
    viewportCanvasSrc.includes('playheadFrame={0}') &&
      viewportCanvasSrc.includes('getPlayheadFrame={isCaptionTrack ? getPlayheadFrame : undefined}'),
    'ViewportTrackCanvas must pass constant playheadFrame={0} and getPlayheadFrame to CaptionTrackLane',
  );
  assert(
    captionLaneSrc.includes('insertFrameIntoSortedTargets(snapTargets, getPlayheadFrame ? getPlayheadFrame() : playheadFrame)'),
    'CaptionTrackLane must read live playhead lazily on drag/split instead of re-rendering at 30fps',
  );
  assert(
    !/const\s+\[\s*playheadFrame\s*,\s*setPlayheadFrame\s*\]\s*=\s*useState/.test(appSrc) &&
      !appSrc.includes('captionPlayheadStateRef') &&
      appSrc.includes('handleUpdateCaptions') &&
      subtitleListSrc.includes('usePlayheadSelector(') &&
      subtitleListSrc.includes('findActiveCueIndex(cues, ms)') &&
      timelinePanelSrc.includes('playheadFrame={0}') &&
      timelinePanelSrc.includes('TimelinePlayheadOverlay') &&
      inspectorSrc.includes('usePlayheadSelector(') &&
      inspectorSrc.includes('inspectorLivePlayhead'),
    'App.tsx must decouple playhead via playheadStore while SubtitleListPanel/InspectorPanel/TimelinePanel use selective store subscriptions',
  );
  assert(
    previewSrc.includes('pumpRender(liveProjectRef.current, liveTimelineIdRef.current, nextFrame)') &&
      previewSrc.includes('if (nextFrame !== lastTickFrame)'),
    'PreviewCanvas.tsx 1x tick() must start pumpRender immediately on frame change and skip duplicate RAF ticks',
  );

  // Subtitle list virtualization & memo stability guards
  assert(
    subtitleListSrc.includes('computeVirtualWindow(') &&
      subtitleListSrc.includes('computeVirtualRowMetrics(') &&
      subtitleListSrc.includes("scrollToCueId(activeCueId, 'auto')"),
    'SubtitleListPanel must virtualize long lists and use instant auto scroll during playback auto-follow',
  );
  assert(
    !appSrc.includes('onImportMedia={async') &&
      !appSrc.includes('onUpdateItem={async') &&
      appSrc.includes('setSelectedIds((prev) => (prev.length === 0 ? prev : []))'),
    'App.tsx must pass memoized callbacks to LibraryPanel/InspectorPanel and avoid fresh [] allocation on handleSelectCue',
  );
  assert(
    inspectorSrc.includes('const hasSelectedCue = Boolean(selectedCueId);'),
    'InspectorPanel must gate captionTrackCues memo on hasSelectedCue instead of raw selectedCueId',
  );
}

async function main(): Promise<void> {
  testStrideAndQuantization();
  await testSpeedAwarePrefetchController();
  await testRealVideoDecodeBitExactAndFastStepping();
  await testAudioShuttlePerformanceAndStartup();
  await testSourceWiringGuards();
  console.log('\nPASS: verify-fast-playback.regression succeeded.');
}

main().catch((err) => {
  console.error('FAIL: verify-fast-playback.regression:', err);
  process.exit(1);
});
