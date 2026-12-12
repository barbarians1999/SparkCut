import { existsSync } from 'node:fs';
import path from 'node:path';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { extractPcmWindow } from '../src/media/AudioMixPlanner';
import { ProxyManager } from '../src/media/ProxyManager';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { probeMedia } from '../src/media/ffprobe';
import { probeHwPolicy } from '../src/platform/index';
import { planFrame } from '../src/renderer/planFrame';
import { HeadlessExportRunner } from '../src/server/HeadlessExportRunner';
import {
  assert,
  assertNonBlankSurface,
  cleanDir,
  computePixelStats,
  decodeImageToRgba,
  ensureDir,
  extractVideoFrameToPng,
  getFfmpegBins,
  runProcess,
  synthesizeSpeechAndBgmWav,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

async function probeStreamDurations(
  ffprobe: string,
  mp4Path: string,
): Promise<{ videoDuration: number; audioDuration: number; videoCodec: string; audioCodec: string }> {
  const res = await runProcess(ffprobe, [
    '-v',
    'error',
    '-show_streams',
    '-of',
    'json',
    mp4Path,
  ]);
  assert(res.exitCode === 0, `ffprobe streams failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout) as {
    streams?: Array<{ codec_type?: string; codec_name?: string; duration?: string }>;
  };
  const v = parsed.streams?.find((s) => s.codec_type === 'video');
  const a = parsed.streams?.find((s) => s.codec_type === 'audio');
  assert(v && a, `Missing video or audio stream in ${mp4Path}`);
  return {
    videoDuration: Number(v.duration ?? 0),
    audioDuration: Number(a.duration ?? 0),
    videoCodec: v.codec_name ?? '',
    audioCodec: a.codec_name ?? '',
  };
}

async function main(): Promise<void> {
  const fixtureDir = await ensureDir(path.join(TEST_DATA_ROOT, 'long_fixture'));
  const dataDir = path.join(fixtureDir, 'data');
  const width = 1280;
  const height = 720;
  const fps = 30;
  const totalFrames = 18_300; // 610 seconds = 10m10s (> 10 minutes)

  console.log('=== [1/5] Preparing >=10-minute deterministic media fixtures on test data root ===');
  const clipPaths: string[] = [];
  const patterns: Array<'testsrc2' | 'smptebars'> = ['testsrc2', 'smptebars'];
  for (let i = 0; i < 8; i += 1) {
    const p = path.join(fixtureDir, `seg_${i}.mp4`);
    await synthesizeTestMp4(p, {
      durationSec: 30,
      width,
      height,
      fps,
      toneHz: 300 + i * 55,
      pattern: patterns[i % 2]!,
    });
    clipPaths.push(p);
  }
  const speechPath = path.join(fixtureDir, 'long_speech.wav');
  const bgmPath = path.join(fixtureDir, 'long_bgm.wav');
  await synthesizeSpeechAndBgmWav(speechPath, bgmPath, 60);

  const doc = createEmptyProjectDoc({
    id: 'long-timeline-proj',
    name: 'Long 10m+ Timeline Test',
    fps,
    width,
    height,
  });

  for (let i = 0; i < clipPaths.length; i += 1) {
    doc.media[`vid-${i}`] = {
      id: `vid-${i}`,
      name: `seg_${i}.mp4`,
      kind: 'video',
      src: clipPaths[i]!,
      durationInFrames: 900,
      fps,
      width,
      height,
      hasAudio: true,
    };
  }
  doc.media['aud-speech'] = {
    id: 'aud-speech',
    name: 'long_speech.wav',
    kind: 'audio',
    src: speechPath,
    durationInFrames: 1800,
    fps,
    hasAudio: true,
  };
  doc.media['aud-bgm'] = {
    id: 'aud-bgm',
    name: 'long_bgm.wav',
    kind: 'audio',
    src: bgmPath,
    durationInFrames: 1800,
    fps,
    hasAudio: true,
  };

  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Long Main', fps, width, height });
  tl.trackOrder = ['C1', 'V3', 'V2', 'V1', 'A1', 'A3'];
  tl.tracks = {
    C1: {
      kind: 'caption',
      name: 'C1',
      captions: {
        enabled: true,
        template: 'black-bar',
        pacing: 'phrase',
        motionPreset: 'none',
        words: [
          { id: 'c0', text: '长片时间轴零卡顿测试开始', start: 0, end: 120_000 },
          { id: 'c1', text: '五分钟中段音画同步校验', start: 295_000, end: 320_000 },
          { id: 'c2', text: '十分钟尾段硬件压片输出', start: 565_000, end: 610_000 },
        ],
      },
    },
    V3: { kind: 'video', name: 'V3' },
    V2: { kind: 'video', name: 'V2' },
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
    A3: { kind: 'audio', name: 'A3', role: 'follower' },
  };
  tl.captions = tl.tracks.C1!.captions!;
  tl.itemOrderByTrack = {
    C1: [],
    V3: [],
    V2: [],
    V1: [],
    A1: [],
    A3: [],
  };

  // V1: 21 tiled video clips covering [0, 18300)
  let vCursor = 0;
  let idx = 0;
  while (vCursor < totalFrames) {
    const segLen = Math.min(900, totalFrames - vCursor);
    const assetIdx = idx % clipPaths.length;
    const itemId = `v1-${idx}`;
    tl.items[itemId] = {
      id: itemId,
      track: 'V1',
      startFrame: vCursor,
      durationInFrames: segLen,
      name: `V1 Seg ${idx}`,
      kind: 'video',
      src: clipPaths[assetIdx]!,
      sourceAssetId: `vid-${assetIdx}`,
      srcInFrame: 0,
      sourceDurationInFrames: 900,
    };
    tl.itemOrderByTrack.V1!.push(itemId);
    vCursor += segLen;
    idx += 1;
  }

  // V2: B-roll + 2.5D archival cards + FX across start/mid/end
  const brollPositions = [300, 3000, 6000, 9000, 12000, 15000, 17400];
  for (let b = 0; b < brollPositions.length; b += 1) {
    const assetIdx = (b + 3) % clipPaths.length;
    const id = `v2-${b}`;
    tl.items[id] = {
      id,
      track: 'V2',
      startFrame: brollPositions[b]!,
      durationInFrames: 240,
      name: `B-Roll 2.5D ${b}`,
      kind: 'video',
      src: clipPaths[assetIdx]!,
      sourceAssetId: `vid-${assetIdx}`,
      srcInFrame: 30,
      sourceDurationInFrames: 900,
      transform: {
        x: b % 2 === 0 ? 12 : -12,
        y: 4,
        scale: 0.48,
        perspective: 950,
        rotateY: b % 2 === 0 ? -12 : 12,
      },
      props: { archivalCard: true },
      effects: [{ id: `v2fx-${b}`, assetId: 'builtin:fx-archival-vignette', overrides: { amount: 0.3 } }],
    };
    tl.itemOrderByTrack.V2!.push(id);
  }

  // V3: explainer overlays
  const expFrames = [150, 8950, 17100];
  for (let e = 0; e < expFrames.length; e += 1) {
    const id = `v3-exp-${e}`;
    tl.items[id] = {
      id,
      track: 'V3',
      startFrame: expFrames[e]!,
      durationInFrames: 180,
      name: `Explainer ${e}`,
      kind: 'motion-graphic',
      templateId: 'zuoren-explainer-data-counter',
      width,
      height,
      props: {
        metricName: `章节进度 ${e + 1}`,
        startValue: 100,
        endValue: 1000 * (e + 1),
        themePreset: 'crimson-archive',
        cardScale: 62,
      },
    };
    tl.itemOrderByTrack.V3!.push(id);
  }

  // A1 (speech with transcript) + A3 (BGM with duckByTrack) tiled across full 18300 frames
  let aCursor = 0;
  let aIdx = 0;
  while (aCursor < totalFrames) {
    const segLen = Math.min(1800, totalFrames - aCursor);
    const spId = `a1-${aIdx}`;
    tl.items[spId] = {
      id: spId,
      track: 'A1',
      startFrame: aCursor,
      durationInFrames: segLen,
      name: `Voice ${aIdx}`,
      kind: 'audio',
      src: speechPath,
      sourceAssetId: 'aud-speech',
      srcInFrame: 0,
      sourceDurationInFrames: 1800,
      volume: 0.85,
      transcript: [
        { text: '旁白段一', start: 0, end: 18_000 },
        { text: '旁白段二', start: 22_000, end: 52_000 },
      ],
    };
    tl.itemOrderByTrack.A1!.push(spId);

    const bgId = `a3-${aIdx}`;
    tl.items[bgId] = {
      id: bgId,
      track: 'A3',
      startFrame: aCursor,
      durationInFrames: segLen,
      name: `BGM ${aIdx}`,
      kind: 'audio',
      src: bgmPath,
      sourceAssetId: 'aud-bgm',
      srcInFrame: 0,
      sourceDurationInFrames: 1800,
      volume: 0.5,
      duckByTrack: 'A1',
      duckDb: -12,
    };
    tl.itemOrderByTrack.A3!.push(bgId);

    aCursor += segLen;
    aIdx += 1;
  }

  doc.timelines.main = tl;

  if (!process.argv.includes('--only=6')) {
  console.log('=== [2/5] Testing DualModeVideoDecodePool(preview) 60 rapid random scrubs across 0..18299 ===');
  const previewPool = new DualModeVideoDecodePool({
    mode: 'preview',
    cacheDir: path.join(fixtureDir, 'decode_cache'),
    maxPreviewPipes: 6,
  });
  const scrubLatencies: number[] = [];
  try {
    // Deterministic pseudo-random scrub targets across all 8 assets & 0..18299
    for (let s = 0; s < 60; s += 1) {
      const targetFrame = Math.floor(((s * 7919) % totalFrames));
      const segIndex = Math.min(Math.floor(targetFrame / 900), Math.floor(totalFrames / 900));
      const assetIdx = segIndex % clipPaths.length;
      const localFrame = targetFrame % 900;
      const t0 = performance.now();
      const surf = await previewPool.getFrame(`vid-${assetIdx}`, clipPaths[assetIdx]!, localFrame, fps);
      scrubLatencies.push(performance.now() - t0);
      assertNonBlankSurface(surf, `Preview scrub frame ${targetFrame}`);
      assert(
        previewPool.getStats().openPipeCount <= 6,
        `Preview LRU pipe cap exceeded: ${previewPool.getStats().openPipeCount}`,
      );
    }
    const sortedLat = [...scrubLatencies].sort((a, b) => a - b);
    const p50 = sortedLat[Math.floor(sortedLat.length * 0.5)]!;
    const p95 = sortedLat[Math.floor(sortedLat.length * 0.95)]!;
    console.log(
      `Preview scrub (60 seeks across 10m+): P50=${p50.toFixed(1)}ms, P95=${p95.toFixed(1)}ms, openPipes=${previewPool.getStats().openPipeCount}`,
    );
  } finally {
    await previewPool.dispose();
  }

  // Verify export-mode releaseInactiveCursors closes pipes for inactive assets
  {
    const exportPool = new DualModeVideoDecodePool({ mode: 'export' });
    try {
      await exportPool.getFrame('vid-0', clipPaths[0]!, 5, fps);
      await exportPool.getFrame('vid-1', clipPaths[1]!, 5, fps);
      await exportPool.getFrame('vid-2', clipPaths[2]!, 5, fps);
      assert(exportPool.getStats().openPipeCount === 3, `Expected 3 open export pipes, got ${exportPool.getStats().openPipeCount}`);
      exportPool.releaseInactiveCursors(new Set(['vid-1']));
      assert(exportPool.getStats().openPipeCount === 1, `Expected 1 pipe after releaseInactiveCursors, got ${exportPool.getStats().openPipeCount}`);
    } finally {
      await exportPool.dispose();
    }
  }

  console.log('=== [3/5] Testing planFrame + 15s windowed extractPcmWindow at 0m, 5m, 9.5m ===');
  for (const sec of [0, 300, 570]) {
    const f = sec * fps;
    const plan = planFrame(doc, 'main', f);
    assert(plan.layers.length >= 1, `planFrame(${f}) had no layers`);
    const pcm = await extractPcmWindow(doc, 'main', sec, 15, {
      tempDir: path.join(fixtureDir, 'pcm_tmp'),
    });
    assert(pcm.data.length > 48_000 * 2 * 10, `PCM window at ${sec}s too short: ${pcm.data.length}`);
    let nonZero = 0;
    for (let i = 0; i < pcm.data.length; i += 256) {
      const v = pcm.data[i]!;
      assert(Number.isFinite(v), `Non-finite PCM sample at ${sec}s`);
      if (Math.abs(v) > 1e-4) nonZero += 1;
    }
    assert(nonZero > 10, `PCM window at ${sec}s was silent`);
    console.log(`Windowed PCM at ${sec}s: ${pcm.durationSec.toFixed(2)}s, ${pcm.data.length} float samples OK`);
  }

  console.log('=== [4/5] Running full 18,300-frame HW MP4 export (WebGL2 + h264_amf) ===');
  const hwPolicy = await probeHwPolicy();
  console.log(`Probed HW policy: decode=[${hwPolicy.hwDecode.join(',')}], h264=${hwPolicy.hwEncodeH264}`);
  assert(
    hwPolicy.hwEncodeH264 !== 'libx264',
    `Expected HW H.264 encoder (e.g. h264_amf on Radeon 780M), got ${hwPolicy.hwEncodeH264}`,
  );

  const outMp4 = path.join(fixtureDir, 'long_10m_export.mp4');
  const runner = new HeadlessExportRunner(dataDir);
  const tExport0 = performance.now();
  const exportRes = await runner.prepareAndRunExport({
    projectId: doc.id,
    projectDoc: doc,
    timelineId: 'main',
    codec: 'h264',
    hw: 'auto',
    outputPath: outMp4,
    timeoutMs: 1_800_000,
  });
  const exportSec = (performance.now() - tExport0) / 1000;
  console.log(
    `Long export finished in ${exportSec.toFixed(1)}s: backend=${exportRes.renderBackend}, hwEncodeUsed=${exportRes.hwEncodeUsed}, codec=${exportRes.videoCodecUsed}, bytes=${exportRes.bytes}`,
  );

  assert(exportRes.ok && existsSync(outMp4), 'Long export MP4 missing');
  assert(exportRes.renderBackend === 'webgl2', `Expected webgl2, got ${exportRes.renderBackend}`);
  assert(exportRes.hwEncodeUsed === true, `Expected hwEncodeUsed=true, got ${exportRes.hwEncodeUsed}`);

  console.log('=== [5/5] Verifying ffprobe A/V sync & sampled frames across 0m, 3m, 6m, 9.5m ===');
  const { ffprobe } = await getFfmpegBins();
  const probe = await probeMedia(outMp4, fps, ffprobe);
  assert(probe.durationSec >= 600.0, `Expected duration >= 600s, got ${probe.durationSec}`);
  assert(probe.hasAudio && probe.width === width && probe.height === height, `Invalid probe: ${JSON.stringify(probe)}`);

  const streamDur = await probeStreamDurations(ffprobe, outMp4);
  const avDiff = Math.abs(streamDur.videoDuration - streamDur.audioDuration);
  console.log(
    `Streams: video=${streamDur.videoDuration.toFixed(4)}s (${streamDur.videoCodec}), audio=${streamDur.audioDuration.toFixed(4)}s (${streamDur.audioCodec}), |v-a|=${avDiff.toFixed(4)}s`,
  );
  assert(avDiff < 0.05, `A/V sync drift too large: |video - audio| = ${avDiff.toFixed(4)}s >= 0.05s`);

  for (const sampleFrame of [15, 5400, 10800, 17150]) {
    const png = path.join(fixtureDir, `long_sample_${sampleFrame}.png`);
    await extractVideoFrameToPng(outMp4, sampleFrame, png);
    const rgba = await decodeImageToRgba(png, width, height);
    const st = computePixelStats(rgba);
    assert(st.meanLuma > 5 && st.stdDevLuma > 5, `Long export sample frame ${sampleFrame} looks black/blank`);
  }
  }

  console.log('=== [6/6] Testing 40-minute (2400s, 1,600 clips) planning + ProxyManager playhead-first priority & yield ===');
  {
    const doc40 = createEmptyProjectDoc({
      id: 'long-40m-proj',
      name: 'Long 40m 1600-clip Timeline',
      fps,
      width,
      height,
    });
    for (let i = 0; i < clipPaths.length; i += 1) {
      doc40.media[`vid-${i}`] = doc.media[`vid-${i}`]!;
    }
    doc40.media['aud-speech'] = doc.media['aud-speech']!;
    const tl40 = createDefaultTimelineDoc({ id: 'main', name: 'Main 40m', fps, width, height });
    tl40.trackOrder = ['V2', 'V1', 'A1'];
    tl40.tracks = {
      V2: { kind: 'video', name: 'V2' },
      V1: { kind: 'video', name: 'V1' },
      A1: { kind: 'audio', name: 'A1', role: 'anchor' },
    };
    tl40.itemOrderByTrack = { V2: [], V1: [], A1: [] };

    // 1,200 x 60f clips on V1 (= 72,000 frames = 2,400s = 40m) + 200 on V2 + 200 on A1 = 1,600 clips
    for (let i = 0; i < 1_200; i += 1) {
      const id = `v1-40m-${i}`;
      const aIdx = i % clipPaths.length;
      tl40.items[id] = {
        id,
        track: 'V1',
        startFrame: i * 60,
        durationInFrames: 60,
        name: `V1-${i}`,
        kind: 'video',
        src: clipPaths[aIdx]!,
        sourceAssetId: `vid-${aIdx}`,
        srcInFrame: 0,
        sourceDurationInFrames: 900,
      };
      tl40.itemOrderByTrack.V1!.push(id);
    }
    for (let i = 0; i < 200; i += 1) {
      const id = `v2-40m-${i}`;
      const aIdx = (i + 2) % clipPaths.length;
      tl40.items[id] = {
        id,
        track: 'V2',
        startFrame: i * 360 + 30,
        durationInFrames: 120,
        name: `V2-${i}`,
        kind: 'video',
        src: clipPaths[aIdx]!,
        sourceAssetId: `vid-${aIdx}`,
        srcInFrame: 0,
        sourceDurationInFrames: 900,
        transform: { scale: 0.45, x: 180, y: -90 },
      };
      tl40.itemOrderByTrack.V2!.push(id);
    }
    for (let i = 0; i < 200; i += 1) {
      const id = `a1-40m-${i}`;
      tl40.items[id] = {
        id,
        track: 'A1',
        startFrame: i * 360,
        durationInFrames: 360,
        name: `A1-${i}`,
        kind: 'audio',
        src: speechPath,
        sourceAssetId: 'aud-speech',
        srcInFrame: 0,
        sourceDurationInFrames: 1800,
      };
      tl40.itemOrderByTrack.A1!.push(id);
    }
    doc40.timelines.main = tl40;
    assert(Object.keys(tl40.items).length === 1_600, `Expected 1600 clips, got ${Object.keys(tl40.items).length}`);

    const planTimes: number[] = [];
    for (let k = 0; k < 30; k += 1) {
      const f = Math.floor((k * 71_950) / 29);
      const t0 = performance.now();
      const plan = planFrame(doc40, 'main', f);
      planTimes.push(performance.now() - t0);
      assert(plan.layers.length >= 1, `40m planFrame(${f}) had 0 layers`);
    }
    const sortedPlan = [...planTimes].sort((a, b) => a - b);
    const planP95 = sortedPlan[Math.floor(sortedPlan.length * 0.95)]!;
    console.log(`40m 1600-clip planFrame P95=${planP95.toFixed(2)}ms (< 16ms)`);
    assert(planP95 < 16, `40m planFrame P95 ${planP95.toFixed(2)}ms >= 16ms`);

    for (const sec of [0, 1200, 2370]) {
      const pcm = await extractPcmWindow(doc40, 'main', sec, 8, {
        tempDir: path.join(fixtureDir, 'pcm_40m_tmp'),
      });
      assert(pcm.data.length > 48_000 * 2 * 5, `40m PCM window at ${sec}s too short`);
    }

    // ProxyManager playhead-first priority & playback/scrub yield verification
    const proxyCacheDir = await cleanDir(path.join(fixtureDir, 'proxy_priority_cache'));
    const pm = new ProxyManager({
      cacheDir: proxyCacheDir,
      previewQualityMode: 'smooth',
      concurrency: 1,
    });
    const readyOrder: string[] = [];
    const failedAssets: string[] = [];
    pm.on('updated', (ev: { assetId: string; status: string; error?: string }) => {
      if (ev.status === 'ready' && !readyOrder.includes(ev.assetId)) readyOrder.push(ev.assetId);
      if (ev.status === 'failed') failedAssets.push(`${ev.assetId}:${ev.error ?? 'err'}`);
    });
    try {
      pm.setPausedByPlayback(true);
      assert(pm.isPausedByPlayback() === true, 'ProxyManager must report pausedByPlayback=true');

      await pm.enqueueProxy('far-start', clipPaths[0]!, { force: true, priorityFrame: 0, priorityEndFrame: 90 });
      await pm.enqueueProxy('mid-playhead', clipPaths[1]!, { force: true, priorityFrame: 36_000, priorityEndFrame: 36_090 });
      await pm.enqueueProxy('far-end', clipPaths[2]!, { force: true, priorityFrame: 70_000, priorityEndFrame: 70_090 });

      pm.updateViewportPriority(36_020, { startFrame: 35_800, endFrame: 36_300 });
      pm.setPausedByPlayback(false);

      // Briefly exercise scrub pause/yield while jobs run
      await new Promise((r) => setTimeout(r, 750));
      pm.setPausedByScrub(true);
      assert(pm.isPausedByScrub() === true && pm.isPausedByPlayback() === true, 'ProxyManager scrub yield must pause queue');
      await new Promise((r) => setTimeout(r, 150));
      pm.setPausedByScrub(false);

      // Wait for 600ms resume debounce + all 3 proxy jobs to finish
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && readyOrder.length < 3 && failedAssets.length === 0) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await pm.waitForIdle();
      assert(failedAssets.length === 0, `Proxy jobs failed: ${failedAssets.join(', ')}`);
      assert(
        readyOrder.length === 3 && readyOrder[0] === 'mid-playhead',
        `Expected playhead/viewport job "mid-playhead" to finish first (all 3 ready), got order=${JSON.stringify(readyOrder)}`,
      );
      const stats = await pm.getCacheStats();
      assert(stats.orphanTmp.count === 0, `Expected 0 leftover tmp files after scrub yield, got ${stats.orphanTmp.count}`);
      console.log(`ProxyManager playhead-first order verified: ${readyOrder.join(' -> ')} (0 orphan tmp)`);
    } finally {
      await pm.dispose();
    }
  }

  console.log('PASS: verify-long-timeline succeeded (10m HW export + A/V sync < 0.05s + 40m 1600-clip plan/PCM + ProxyManager priority/yield).');
}

main().catch((err) => {
  console.error('verify-long-timeline FAILED:', err);
  process.exit(1);
});
