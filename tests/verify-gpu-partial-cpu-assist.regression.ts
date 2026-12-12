// Regression test for per-layer / per-frame CPU assist when WebGL2 hits a layer error.
// Verifies that a single failing layer runs on CPU while the rest of the pipeline stays
// on WebGL2 + NV12 + hardware encoding, and that simulateGpuFailure still forces full cpu-fallback.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { HeadlessExportRunner } from '../src/server/HeadlessExportRunner';
import {
  assert,
  cleanDir,
  computePixelParityMetrics,
  decodeImageToRgba,
  getFfmpegBins,
  runProcess,
  synthesizeTestImage,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

const ROOT = path.join(TEST_DATA_ROOT, 'partial-cpu-assist');
const W = 1920;
const H = 1080;
const FPS = 30;
const FRAMES = 90;

function buildFixtureDoc(vidPath: string, imgPath: string) {
  const doc = createEmptyProjectDoc({
    id: 'partial-cpu-assist-test',
    name: 'Partial CPU Assist Regression',
    fps: FPS,
    width: W,
    height: H,
  });
  doc.media['vid-1'] = {
    id: 'vid-1',
    name: 'base.mp4',
    kind: 'video',
    src: vidPath,
    durationInFrames: FRAMES,
    fps: FPS,
    width: W,
    height: H,
    hasAudio: true,
  };
  doc.media['img-1'] = {
    id: 'img-1',
    name: 'overlay.png',
    kind: 'image',
    src: imgPath,
    durationInFrames: FRAMES,
    width: 480,
    height: 270,
  };

  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: FPS, width: W, height: H });
  tl.trackOrder = ['C1', 'V3', 'V2', 'V1', 'A1'];
  tl.tracks = {
    C1: { kind: 'caption', name: 'C1', captions: { enabled: false, template: 'bili', pacing: 'phrase', words: [] } },
    V3: { kind: 'video', name: 'V3' },
    V2: { kind: 'video', name: 'V2' },
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
  } as typeof tl.tracks;
  tl.itemOrderByTrack = { C1: [], V3: ['txt-1'], V2: ['img-1'], V1: ['vid-1'], A1: [] };

  tl.items['vid-1'] = {
    id: 'vid-1',
    track: 'V1',
    startFrame: 0,
    durationInFrames: FRAMES,
    srcInFrame: 0,
    sourceDurationInFrames: FRAMES,
    name: 'BaseVideo',
    kind: 'video',
    sourceAssetId: 'vid-1',
    src: vidPath,
    width: W,
    height: H,
  };
  tl.items['img-1'] = {
    id: 'img-1',
    track: 'V2',
    startFrame: 0,
    durationInFrames: FRAMES,
    name: 'OverlayImage',
    kind: 'image',
    sourceAssetId: 'img-1',
    src: imgPath,
    width: 480,
    height: 270,
    transform: { x: -420, y: 200, scale: 0.35, opacity: 0.9 },
  };
  tl.items['txt-1'] = {
    id: 'txt-1',
    track: 'V3',
    startFrame: 0,
    durationInFrames: FRAMES,
    name: 'StaticText',
    kind: 'text',
    transform: { y: -220 },
    props: {
      text: '局部处理器补算校验',
      fontSize: 64,
      color: '#f4ecda',
      entrance: 'none',
      exit: 'none',
    },
  };
  doc.timelines.main = tl;
  return doc;
}

async function main(): Promise<void> {
  await cleanDir(ROOT);
  const dataDir = await cleanDir(path.join(ROOT, 'data'));
  const vidPath = path.join(ROOT, 'base_1080p.mp4');
  const imgPath = path.join(ROOT, 'overlay.png');
  await synthesizeTestMp4(vidPath, { durationSec: 3, width: W, height: H, fps: FPS, pattern: 'smptebars' });
  await synthesizeTestImage(imgPath, 480, 270);

  const doc = buildFixtureDoc(vidPath, imgPath);
  const runner = new HeadlessExportRunner(dataDir);

  try {
    // 1. renderFrames parity: normal GPU vs simulated 'text' layer failure (CPU-assisted on GPU)
    console.log('=== [1/5] Checking renderFrames parity with partial text CPU assist ===');
    const normalFramesDir = await cleanDir(path.join(ROOT, 'frames-normal'));
    const assistFramesDir = await cleanDir(path.join(ROOT, 'frames-assist'));
    const sampleFrames = [5, 45, 80];

    const normalRes = await runner.renderFrames({
      projectId: doc.id,
      projectDoc: doc,
      timelineId: 'main',
      frames: sampleFrames,
      format: 'png',
      fullResolution: true,
      outputDir: normalFramesDir,
    });
    assert(normalRes.ok && normalRes.renderBackend === 'webgl2', `Normal renderFrames failed: ${JSON.stringify(normalRes)}`);

    const assistRes = await runner.renderFrames({
      projectId: doc.id,
      projectDoc: doc,
      timelineId: 'main',
      frames: sampleFrames,
      format: 'png',
      fullResolution: true,
      outputDir: assistFramesDir,
      simulateGpuLayerFailureKinds: ['text'],
    });
    assert(assistRes.ok, `Assist renderFrames failed: ${JSON.stringify(assistRes)}`);
    assert(assistRes.renderBackend === 'webgl2', `Expected renderBackend=webgl2, got ${assistRes.renderBackend}`);
    assert(
      typeof assistRes.fallbackReason === 'string' && assistRes.fallbackReason.startsWith('cpu-assist'),
      `Expected fallbackReason to start with "cpu-assist", got ${String(assistRes.fallbackReason)}`,
    );

    const normalFiles = normalRes.files ?? [];
    const assistFiles = assistRes.files ?? [];
    assert(normalFiles.length === sampleFrames.length && assistFiles.length === sampleFrames.length, 'Frame output count mismatch');
    for (let i = 0; i < sampleFrames.length; i += 1) {
      const a = await decodeImageToRgba(normalFiles[i]!.path, W, H);
      const b = await decodeImageToRgba(assistFiles[i]!.path, W, H);
      const m = computePixelParityMetrics(a, b, W, H);
      console.log(`Frame ${sampleFrames[i]}: MAE=${m.meanPerChannelDelta.toFixed(3)}/255, SSIM=${m.ssim.toFixed(5)}`);
      assert(m.meanPerChannelDelta <= 3.0, `Frame ${sampleFrames[i]} MAE too high: ${m.meanPerChannelDelta.toFixed(3)} (> 3.0)`);
      assert(m.ssim >= 0.98, `Frame ${sampleFrames[i]} SSIM too low: ${m.ssim.toFixed(5)} (< 0.98)`);
    }

    // 2. Full 90-frame MP4 export with simulated 'text' layer failure keeps webgl2 + nv12 + hw encode
    console.log('=== [2/5] Checking 90-frame MP4 export with partial text CPU assist ===');
    const mp4Path = path.join(ROOT, 'assist_export.mp4');
    const expRes = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      timelineId: 'main',
      format: 'video',
      codec: 'h264',
      hw: 'auto',
      startFrame: 0,
      endFrameExclusive: FRAMES,
      outputPath: mp4Path,
      includeAudio: true,
      simulateGpuLayerFailureKinds: ['text'],
      timeoutMs: 180_000,
    });
    assert(expRes.ok === true && existsSync(mp4Path), `Assist export failed: ${JSON.stringify(expRes)}`);
    assert(expRes.renderBackend === 'webgl2', `Expected export renderBackend=webgl2, got ${expRes.renderBackend}`);
    assert(expRes.encodeInputPixelFormat === 'nv12', `Expected encodeInputPixelFormat=nv12, got ${String(expRes.encodeInputPixelFormat)}`);
    assert(expRes.videoCodecUsed && expRes.videoCodecUsed !== 'libx264', `Expected HW video encoder, got ${String(expRes.videoCodecUsed)}`);
    assert(
      typeof expRes.fallbackReason === 'string' && expRes.fallbackReason.startsWith('cpu-assist'),
      `Expected export fallbackReason to start with "cpu-assist", got ${String(expRes.fallbackReason)}`,
    );

    const { ffprobe } = await getFfmpegBins();
    const probeRes = await runProcess(
      ffprobe,
      ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'default=nokey=1:noprint_wrappers=1', mp4Path],
      { timeoutMs: 30_000 },
    );
    assert(probeRes.exitCode === 0, `ffprobe failed: ${probeRes.stderr}`);
    const outFrames = Number(probeRes.stdout.trim());
    assert(outFrames === FRAMES, `Expected ${FRAMES} frames in MP4, got ${outFrames}`);
    console.log(`MP4 verified: frames=${outFrames}, encoder=${expRes.videoCodecUsed}, encIn=${expRes.encodeInputPixelFormat}, reason=${expRes.fallbackReason}`);

    // 3. Preserved full-CPU fallback behavior when simulateGpuFailure=true
    console.log('=== [3/5] Verifying simulateGpuFailure still yields full cpu-fallback ===');
    const fullCpuFramesDir = await cleanDir(path.join(ROOT, 'frames-full-cpu'));
    const fullCpuRes = await runner.renderFrames({
      projectId: doc.id,
      projectDoc: doc,
      timelineId: 'main',
      frames: [5],
      format: 'png',
      fullResolution: false,
      outputDir: fullCpuFramesDir,
      simulateGpuFailure: true,
    });
    assert(fullCpuRes.ok === true, `simulateGpuFailure renderFrames failed: ${JSON.stringify(fullCpuRes)}`);
    assert(fullCpuRes.renderBackend === 'cpu-fallback', `Expected renderBackend=cpu-fallback, got ${fullCpuRes.renderBackend}`);

    // 4. Pre-export shader & LUT warmup
    console.log('=== [4/5] Verifying pre-export GPU shader/LUT warmup ===');
    const warmupDoc = structuredClone(doc);
    const warmupTl = warmupDoc.timelines.main!;
    warmupTl.items['img-1']!.effects = [
      { id: 'fx-1', assetId: 'builtin:fx-film-grain', overrides: { grain: 0.3 } },
      { id: 'fx-2', assetId: 'builtin:fx-teal-orange' },
    ];
    warmupTl.items['img-1']!.mask = {
      type: 'rectangle',
      x: 0.5,
      y: 0.5,
      width: 0.8,
      height: 0.8,
      feather: 0.08,
      cornerRadius: 0.04,
    };
    warmupTl.items['vid-2'] = {
      id: 'vid-2',
      track: 'V1',
      startFrame: 60,
      durationInFrames: 30,
      name: 'SecondClip',
      kind: 'video',
      sourceAssetId: 'vid-1',
      src: vidPath,
      width: W,
      height: H,
    };
    warmupTl.items['vid-1']!.durationInFrames = 65;
    warmupTl.itemOrderByTrack.V1 = ['vid-1', 'vid-2'];
    warmupTl.transitions['tr-1'] = {
      id: 'tr-1',
      type: 'cross-dissolve',
      durationInFrames: 10,
      outgoingItemId: 'vid-1',
      incomingItemId: 'vid-2',
      trackId: 'V1',
      enabled: true,
    };
    const warmupFramesDir = await cleanDir(path.join(ROOT, 'frames-warmup'));
    const warmRes = await runner.renderFrames({
      projectId: warmupDoc.id,
      projectDoc: warmupDoc,
      timelineId: 'main',
      frames: [62],
      format: 'png',
      fullResolution: false,
      outputDir: warmupFramesDir,
    });
    assert(warmRes.ok === true && warmRes.renderBackend === 'webgl2', `Warmup renderFrames failed: ${JSON.stringify(warmRes)}`);
    assert(
      (warmRes.warmupCompiledPrograms ?? 0) >= 12,
      `Expected warmupCompiledPrograms >= 12, got ${String(warmRes.warmupCompiledPrograms)}`,
    );
    assert(
      (warmRes.warmupWarnings?.length ?? 0) === 0,
      `Unexpected warmup warnings: ${JSON.stringify(warmRes.warmupWarnings)}`,
    );
    console.log(`Warmup verified: compiledPrograms=${warmRes.warmupCompiledPrograms}, warnings=0`);

    // 5. Segmented >30-frame failure auto-recovers back to GPU once the bad segment passes
    console.log('=== [5/5] Verifying >30-frame bad segment CPU assist recovers back to GPU ===');
    const segMp4Path = path.join(ROOT, 'segmented_recovery.mp4');
    const segRes = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      timelineId: 'main',
      format: 'video',
      codec: 'h264',
      hw: 'auto',
      startFrame: 0,
      endFrameExclusive: FRAMES,
      outputPath: segMp4Path,
      includeAudio: true,
      simulateGpuFrameFailureRange: { startFrame: 10, endFrame: 54 },
      timeoutMs: 180_000,
    });
    assert(segRes.ok === true && existsSync(segMp4Path), `Segmented recovery export failed: ${JSON.stringify(segRes)}`);
    assert(
      segRes.renderBackend === 'webgl2',
      `Expected segmented failure to recover on webgl2 instead of permanent cpu-fallback, got ${segRes.renderBackend} (${segRes.fallbackReason})`,
    );
    assert(
      segRes.encodeInputPixelFormat === 'nv12' && Boolean(segRes.videoCodecUsed && segRes.videoCodecUsed !== 'libx264'),
      `Expected NV12 + HW encode preserved, got enc=${String(segRes.videoCodecUsed)}, pix=${String(segRes.encodeInputPixelFormat)}`,
    );
    const assistMatch = /^cpu-assist:\s*(\d+)\s+frames?/i.exec(segRes.fallbackReason ?? '');
    const assistCount = assistMatch ? Number(assistMatch[1]) : -1;
    assert(
      assistCount >= 45 && assistCount <= 60 && (segRes.fallbackReason ?? '').includes('simulated GPU frame failure'),
      `Expected 45..60 CPU-assisted frames with GPU recovery, got reason="${String(segRes.fallbackReason)}"`,
    );
    console.log(`Segmented recovery verified: ${segRes.fallbackReason}, encoder=${segRes.videoCodecUsed}, encIn=${segRes.encodeInputPixelFormat}`);

    console.log('PASS: verify-gpu-partial-cpu-assist.regression succeeded.');
  } finally {
    runner.dispose();
  }
}

main().catch((err) => {
  console.error('verify-gpu-partial-cpu-assist.regression FAILED:', err);
  process.exit(1);
});
