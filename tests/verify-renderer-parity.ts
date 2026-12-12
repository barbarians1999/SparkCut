import { existsSync } from 'node:fs';
import path from 'node:path';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { DefaultLayerTextureProvider } from '../src/layers/LayerTextureProvider';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { probeMedia } from '../src/media/ffprobe';
import { UnifiedCompositor } from '../src/renderer/UnifiedCompositor';
import { planFrame } from '../src/renderer/planFrame';
import { HeadlessExportRunner } from '../src/server/HeadlessExportRunner';
import {
  assert,
  assertNonBlankSurface,
  cleanDir,
  computePixelParityMetrics,
  computePixelStats,
  decodeImageToRgba,
  extractVideoFrameToPng,
  synthesizeSpeechAndBgmWav,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'renderer_parity'));
  const dataDir = path.join(workDir, 'data');
  const clipAPath = path.join(workDir, 'clip_a.mp4');
  const clipBPath = path.join(workDir, 'clip_b.mp4');
  const speechPath = path.join(workDir, 'speech.wav');
  const bgmPath = path.join(workDir, 'bgm.wav');

  await synthesizeTestMp4(clipAPath, { durationSec: 4, width: 1280, height: 720, fps: 30, toneHz: 440, pattern: 'testsrc2' });
  await synthesizeTestMp4(clipBPath, { durationSec: 4, width: 1280, height: 720, fps: 30, toneHz: 554, pattern: 'smptebars' });
  await synthesizeSpeechAndBgmWav(speechPath, bgmPath, 4);

  const width = 1280;
  const height = 720;
  const fps = 30;

  const doc = createEmptyProjectDoc({
    id: 'parity-proj',
    name: 'Renderer Parity Test',
    fps,
    width,
    height,
  });

  doc.media['asset-a'] = {
    id: 'asset-a',
    name: 'clip_a.mp4',
    kind: 'video',
    src: clipAPath,
    durationInFrames: 120,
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
    durationInFrames: 120,
    fps,
    width,
    height,
    hasAudio: true,
  };
  doc.media['asset-speech'] = {
    id: 'asset-speech',
    name: 'speech.wav',
    kind: 'audio',
    src: speechPath,
    durationInFrames: 120,
    fps,
    hasAudio: true,
  };

  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Parity Main', fps, width, height });
  tl.trackOrder = ['C1', 'V3', 'V2', 'V1', 'A1'];
  tl.tracks = {
    C1: {
      kind: 'caption',
      name: 'C1',
      captions: {
        enabled: true,
        template: 'bili',
        pacing: 'word',
        motionPreset: 'karaoke-pulse',
        words: [
          { id: 'w1', text: '左人剪刀', start: 0, end: 1200 },
          { id: 'w2', text: '统一显卡渲染', start: 1200, end: 2600 },
          { id: 'w3', text: '零白名单导出', start: 2600, end: 4000 },
        ],
      },
    },
    V3: { kind: 'video', name: 'V3' },
    V2: { kind: 'video', name: 'V2' },
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
  };
  tl.captions = tl.tracks.C1!.captions!;
  tl.watermark = {
    enabled: true,
    text: 'ZRJD 2.0 PARITY',
    position: 'tr',
    opacity: 0.72,
    fontSize: 24,
    color: '#f4ecda',
  };

  // V1: crimson-archive paper background
  tl.items['paper-bg'] = {
    id: 'paper-bg',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 90,
    name: 'Crimson Archive Paper',
    kind: 'solid',
    props: {
      paperPreset: 'crimson-archive',
      paperGrain: 20,
      paperVignette: 32,
      paperAccentLine: true,
    },
  };

  // V2: two video clips with LUT + FX + 2.5D transform + polygon mask + cross-dissolve transition
  tl.items['vid-1'] = {
    id: 'vid-1',
    track: 'V2',
    startFrame: 0,
    durationInFrames: 45,
    name: 'Clip A 2.5D',
    kind: 'video',
    src: clipAPath,
    sourceAssetId: 'asset-a',
    srcInFrame: 0,
    sourceDurationInFrames: 120,
    transform: {
      x: -4,
      y: 2,
      scale: 0.76,
      rotation: -2,
      perspective: 950,
      rotateX: 6,
      rotateY: -10,
      skewX: 3,
    },
    mask: {
      type: 'polygon',
      x: 0.08,
      y: 0.08,
      width: 0.84,
      height: 0.82,
      points: [
        [0.08, 0.08],
        [0.92, 0.12],
        [0.88, 0.90],
        [0.12, 0.86],
      ],
      feather: 0.03,
      invert: false,
      cornerRadius: 0.04,
    },
    effects: [
      { id: 'fx-lut', assetId: 'builtin:look-teal-orange', overrides: { intensity: 0.8 } },
      { id: 'fx-cw', assetId: 'builtin:fx-color-wheels', overrides: { gainR: 1.08, liftB: 0.03 } },
      { id: 'fx-grain', assetId: 'builtin:fx-film-grain', overrides: { amount: 0.12 } },
    ],
  };

  tl.items['vid-2'] = {
    id: 'vid-2',
    track: 'V2',
    startFrame: 45,
    durationInFrames: 45,
    name: 'Clip B Masked',
    kind: 'video',
    src: clipBPath,
    sourceAssetId: 'asset-b',
    srcInFrame: 15,
    sourceDurationInFrames: 120,
    transform: {
      x: 4,
      y: -2,
      scale: 0.78,
      perspective: 1000,
      rotateY: 8,
    },
    mask: {
      type: 'polygon',
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
      points: [
        [0.25, 0.25],
        [0.75, 0.25],
        [0.75, 0.75],
        [0.25, 0.75],
      ],
      feather: 0.02,
      invert: true,
    },
    effects: [
      { id: 'fx-lut2', assetId: 'builtin:look-warm', overrides: { intensity: 0.75 } },
    ],
  };

  tl.transitions['tr-1'] = {
    id: 'tr-1',
    type: 'cross-dissolve',
    durationInFrames: 20,
    outgoingItemId: 'vid-1',
    incomingItemId: 'vid-2',
    trackId: 'V2',
    enabled: true,
  };

  // V3: text with per-line-baseline + zuoren-explainer-bar-chart
  tl.items['txt-1'] = {
    id: 'txt-1',
    track: 'V3',
    startFrame: 0,
    durationInFrames: 55,
    name: 'Baseline Text',
    kind: 'text',
    props: {
      text: '左人剪刀 2.0\n同源显卡渲染',
      fontFamily: 'Noto Sans SC',
      fontSize: 48,
      color: '#f4ecda',
      underlineMode: 'per-line-baseline',
      underlineColor: '#d4af37',
      underlineThickness: 5,
      underlineLineTimesSec: '0.1, 0.3',
      underlineDurationSec: 0.4,
    },
    transform: { x: 0, y: -32 },
  };

  tl.items['exp-1'] = {
    id: 'exp-1',
    track: 'V3',
    startFrame: 55,
    durationInFrames: 35,
    name: 'Bar Chart',
    kind: 'motion-graphic',
    templateId: 'zuoren-explainer-bar-chart',
    width,
    height,
    props: {
      chartTitle: '渲染性能对比',
      orientation: 'horizontal',
      itemsText: '0.7.x 混合链路 | 38 | s\n*2.0 GPU 统一管线 | 6 | s',
      itemTimesSec: '0.1, 0.25',
      growDurationSec: 0.35,
      themePreset: 'crimson-archive',
      visualStyle: 'classic',
      cardScale: 68,
      posY: 50,
    },
  };

  tl.items['aud-1'] = {
    id: 'aud-1',
    track: 'A1',
    startFrame: 0,
    durationInFrames: 90,
    name: 'Speech',
    kind: 'audio',
    src: speechPath,
    sourceAssetId: 'asset-speech',
    srcInFrame: 0,
    sourceDurationInFrames: 120,
    volume: 0.85,
  };

  tl.itemOrderByTrack = {
    C1: [],
    V3: ['txt-1', 'exp-1'],
    V2: ['vid-1', 'vid-2'],
    V1: ['paper-bg'],
    A1: ['aud-1'],
  };
  doc.timelines.main = tl;

  const testFrames = [15, 45, 72]; // Frame 15: text+clip1+2.5D+mask; Frame 45: mid-transition; Frame 72: explainer+clip2+inverted-mask
  const runner = new HeadlessExportRunner(dataDir);

  console.log('=== [1/5] Rendering GPU PNG frames (Preview/GPU Pass 1 & Pass 2) ===');
  const gpuDir1 = path.join(workDir, 'gpu_png_1');
  const gpuRes1 = await runner.renderFrames({
    projectDoc: doc,
    timelineId: 'main',
    frames: testFrames,
    format: 'png',
    fullResolution: true,
    outputDir: gpuDir1,
  });
  assert(gpuRes1.ok && gpuRes1.renderBackend === 'webgl2', `Expected GPU webgl2 render, got ${gpuRes1.renderBackend}`);
  assert((gpuRes1.files?.length ?? 0) === testFrames.length, 'Missing GPU PNG frame files');

  const gpuDir2 = path.join(workDir, 'gpu_png_2');
  const gpuRes2 = await runner.renderFrames({
    projectDoc: doc,
    timelineId: 'main',
    frames: testFrames,
    format: 'png',
    fullResolution: true,
    outputDir: gpuDir2,
  });
  assert(gpuRes2.ok && gpuRes2.renderBackend === 'webgl2', 'GPU pass 2 failed');

  console.log('=== [2/5] Exporting GPU MP4 & extracting matching frames ===');
  const gpuMp4Path = path.join(workDir, 'gpu_export.mp4');
  const gpuMp4Res = await runner.prepareAndRunExport({
    projectId: doc.id,
    projectDoc: doc,
    timelineId: 'main',
    codec: 'h264',
    hw: 'auto',
    videoBitrate: 25_000_000,
    outputPath: gpuMp4Path,
  });
  assert(gpuMp4Res.ok && gpuMp4Res.renderBackend === 'webgl2', `GPU MP4 export expected webgl2, got ${gpuMp4Res.renderBackend}`);
  assert(existsSync(gpuMp4Path), 'GPU MP4 missing');

  const mp4ExtractDir = path.join(workDir, 'gpu_mp4_frames');
  const mp4FramePngs: string[] = [];
  for (const f of testFrames) {
    const outPng = path.join(mp4ExtractDir, `mp4-frame-${f}.png`);
    await extractVideoFrameToPng(gpuMp4Path, f, outPng);
    mp4FramePngs.push(outPng);
  }

  console.log('=== [3/5] Rendering Simulated GPU Failure (CpuFallbackCompositor) PNG & MP4 ===');
  const cpuDir = path.join(workDir, 'cpu_fallback_png');
  const cpuRes = await runner.renderFrames({
    projectDoc: doc,
    timelineId: 'main',
    frames: testFrames,
    format: 'png',
    fullResolution: true,
    outputDir: cpuDir,
    simulateGpuFailure: true,
    forceCpu: true,
  });
  assert(cpuRes.ok && cpuRes.renderBackend === 'cpu-fallback', `Expected cpu-fallback, got ${cpuRes.renderBackend}`);
  assert(Boolean(cpuRes.fallbackReason), 'Expected non-empty fallbackReason on simulated GPU failure');

  const cpuMp4Path = path.join(workDir, 'cpu_fallback_export.mp4');
  const cpuMp4Res = await runner.prepareAndRunExport({
    projectId: doc.id,
    projectDoc: doc,
    timelineId: 'main',
    codec: 'h264',
    hw: 'auto',
    simulateGpuFailure: true,
    forceCpu: true,
    outputPath: cpuMp4Path,
  });
  assert(cpuMp4Res.ok && cpuMp4Res.renderBackend === 'cpu-fallback', 'CPU fallback MP4 export failed');
  assert(Boolean(cpuMp4Res.fallbackReason), 'Missing fallbackReason on CPU fallback MP4 export');
  const cpuProbe = await probeMedia(cpuMp4Path, fps);
  assert(cpuProbe.durationSec >= 2.8 && cpuProbe.width === width && cpuProbe.height === height, 'CPU fallback MP4 invalid probe');

  console.log('=== [4/5] Computing pixel parity metrics (GPU vs GPU2, GPU vs MP4, GPU vs CPU fallback) ===');
  for (let i = 0; i < testFrames.length; i += 1) {
    const frame = testFrames[i]!;
    const gpuRgba1 = await decodeImageToRgba(gpuRes1.files![i]!.path, width, height);
    const gpuRgba2 = await decodeImageToRgba(gpuRes2.files![i]!.path, width, height);
    const mp4Rgba = await decodeImageToRgba(mp4FramePngs[i]!, width, height);
    const cpuRgba = await decodeImageToRgba(cpuRes.files![i]!.path, width, height);

    assertNonBlankSurface({ width, height, data: gpuRgba1, premultiplied: false }, `GPU frame ${frame}`);
    assertNonBlankSurface({ width, height, data: cpuRgba, premultiplied: false }, `CPU fallback frame ${frame}`);
    const gpuStats = computePixelStats(gpuRgba1);
    assert(gpuStats.stdDevLuma > 5.0, `GPU frame ${frame} lacks visual variance (std=${gpuStats.stdDevLuma.toFixed(2)})`);

    const detMetrics = computePixelParityMetrics(gpuRgba1, gpuRgba2, width, height);
    const mp4Metrics = computePixelParityMetrics(gpuRgba1, mp4Rgba, width, height);
    const cpuMetrics = computePixelParityMetrics(gpuRgba1, cpuRgba, width, height);

    console.log(
      `Frame ${frame}: ` +
        `GPU-vs-GPU2(delta=${detMetrics.meanPerChannelDelta.toFixed(3)}, PSNR=${detMetrics.psnrDb.toFixed(2)}dB) | ` +
        `GPU-vs-MP4(delta=${mp4Metrics.meanPerChannelDelta.toFixed(3)}, PSNR=${mp4Metrics.psnrDb.toFixed(2)}dB, SSIM=${mp4Metrics.ssim.toFixed(4)}) | ` +
        `GPU-vs-CPU(delta=${cpuMetrics.meanPerChannelDelta.toFixed(3)}, PSNR=${cpuMetrics.psnrDb.toFixed(2)}dB, SSIM=${cpuMetrics.ssim.toFixed(4)})`,
    );

    assert(
      detMetrics.meanPerChannelDelta <= 1.5 && detMetrics.psnrDb >= 48.0,
      `GPU determinism parity failed at frame ${frame}: delta=${detMetrics.meanPerChannelDelta}, PSNR=${detMetrics.psnrDb}`,
    );
    assert(
      mp4Metrics.meanPerChannelDelta <= 5.0 && mp4Metrics.psnrDb >= 32.0 && mp4Metrics.ssim >= 0.95,
      `GPU PNG vs MP4 parity failed at frame ${frame}: delta=${mp4Metrics.meanPerChannelDelta}, PSNR=${mp4Metrics.psnrDb}, SSIM=${mp4Metrics.ssim}`,
    );
    assert(
      cpuMetrics.meanPerChannelDelta <= 4.0 && cpuMetrics.psnrDb >= 34.0 && cpuMetrics.ssim >= 0.96,
      `GPU vs CpuFallbackCompositor parity failed at frame ${frame}: delta=${cpuMetrics.meanPerChannelDelta}, PSNR=${cpuMetrics.psnrDb}, SSIM=${cpuMetrics.ssim}`,
    );
  }

  console.log('=== [5/5] Verifying in-process UnifiedCompositor env-flag GPU-failure fallback ===');
  const prevSim = process.env.ZRJD_SIMULATE_GPU_FAILURE;
  const prevForce = process.env.ZRJD_FORCE_CPU_RENDER;
  process.env.ZRJD_SIMULATE_GPU_FAILURE = '1';
  process.env.ZRJD_FORCE_CPU_RENDER = '1';
  const decodePool = new DualModeVideoDecodePool({ mode: 'preview' });
  const textures = new DefaultLayerTextureProvider({ fps });
  const comp = new UnifiedCompositor();
  try {
    const initTel = await comp.init(undefined);
    assert(initTel.backend === 'cpu-fallback' && Boolean(initTel.fallbackReason), 'Expected cpu-fallback on env fault injection');
    const plan = planFrame(doc, 'main', 15);
    const frameTel = await comp.renderFrame(plan, textures, decodePool);
    assert(frameTel.backend === 'cpu-fallback', 'Expected cpu-fallback renderFrame telemetry');
    const px = comp.readPixelsTopDown();
    assertNonBlankSurface({ width, height, data: px, premultiplied: false }, 'In-process UnifiedCompositor CPU fallback');
  } finally {
    comp.dispose();
    await decodePool.dispose();
    if (prevSim === undefined) delete process.env.ZRJD_SIMULATE_GPU_FAILURE;
    else process.env.ZRJD_SIMULATE_GPU_FAILURE = prevSim;
    if (prevForce === undefined) delete process.env.ZRJD_FORCE_CPU_RENDER;
    else process.env.ZRJD_FORCE_CPU_RENDER = prevForce;
  }

  console.log('PASS: verify-renderer-parity succeeded across Preview/GPU, Export MP4, and CPU fallback.');
}

main().catch((err) => {
  console.error('verify-renderer-parity FAILED:', err);
  process.exit(1);
});
