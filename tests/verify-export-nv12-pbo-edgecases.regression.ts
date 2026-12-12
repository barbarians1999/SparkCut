import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isNv12Surface } from '../src/core/contracts';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { probeMedia } from '../src/media/ffprobe';
import { probeHwPolicy } from '../src/platform/index';
import { HeadlessExportRunner } from '../src/server/HeadlessExportRunner';
import { RendererVideoPool } from '../src/app/renderer/RendererVideoPool';
import { startLocalAssetServer } from '../electron/assetServer';
import {
  assert,
  cleanDir,
  computePixelParityMetrics,
  computePixelStats,
  decodeImageToRgba,
  extractVideoFrameToPng,
  getFfmpegBins,
  REPO_ROOT,
  runProcess,
  synthesizeTestImage,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

async function synthesizeTaggedMp4(
  outPath: string,
  opts: {
    durationSec: number;
    width: number;
    height: number;
    fps?: number;
    pattern?: 'testsrc2' | 'smptebars';
    colorSpace?: 'bt709' | 'smpte170m';
    colorRange?: 'tv' | 'pc';
  },
): Promise<string> {
  if (existsSync(outPath)) return outPath;
  await mkdir(path.dirname(outPath), { recursive: true });
  const { ffmpeg } = await getFfmpegBins();
  const fps = opts.fps ?? 30;
  const pattern = opts.pattern ?? 'smptebars';
  const args: string[] = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `${pattern}=size=${opts.width}x${opts.height}:rate=${fps}:duration=${opts.durationSec}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=48000:duration=${opts.durationSec}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    opts.colorRange === 'pc' ? 'yuvj420p' : 'yuv420p',
    '-g',
    String(fps),
  ];
  if (opts.colorSpace) {
    args.push(
      '-colorspace',
      opts.colorSpace,
      '-color_primaries',
      opts.colorSpace,
      '-color_trc',
      opts.colorSpace,
    );
  }
  if (opts.colorRange) {
    args.push('-color_range', opts.colorRange);
  }
  args.push('-c:a', 'aac', '-ac', '2', '-shortest', outPath);
  const res = await runProcess(ffmpeg, args, { timeoutMs: 60_000 });
  assert(res.exitCode === 0 && existsSync(outPath), `synth tagged mp4 failed: ${res.stderr}`);
  return outPath;
}

function buildSingleVideoProject(
  id: string,
  width: number,
  height: number,
  fps: number,
  srcPath: string,
  durationInFrames: number,
) {
  const doc = createEmptyProjectDoc({ id, name: id, fps, width, height });
  doc.media['vid-asset'] = {
    id: 'vid-asset',
    name: path.basename(srcPath),
    kind: 'video',
    src: srcPath,
    durationInFrames,
    fps,
    width,
    height,
    hasAudio: true,
  };
  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps, width, height });
  tl.items['clip-1'] = {
    id: 'clip-1',
    track: 'V1',
    startFrame: 0,
    durationInFrames,
    name: 'Clip 1',
    kind: 'video',
    src: srcPath,
    sourceAssetId: 'vid-asset',
    srcInFrame: 0,
    sourceDurationInFrames: durationInFrames,
  };
  tl.itemOrderByTrack.V1 = ['clip-1'];
  doc.timelines.main = tl;
  return doc;
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'nv12_pbo_edgecases_regression'));
  const dataDir = path.join(workDir, 'data');
  const hw = await probeHwPolicy();
  const runner = new HeadlessExportRunner(dataDir);

  try {
    // 1. Non-zero startFrame (15..45) at 1920x1080 with NV12 PBO pipeline
    console.log('=== [1/6] 1920x1080 non-zero startFrame (15..45) NV12 PBO export ===');
    {
      const src1080 = path.join(workDir, 'src_1080_bt709.mp4');
      await synthesizeTaggedMp4(src1080, {
        durationSec: 2,
        width: 1920,
        height: 1080,
        fps: 30,
        pattern: 'testsrc2',
        colorSpace: 'bt709',
        colorRange: 'tv',
      });
      const doc = buildSingleVideoProject('edge-nonzero-start', 1920, 1080, 30, src1080, 60);
      const outPath = path.join(workDir, 'out_1080_start15.mp4');
      const res = await runner.prepareAndRunExport({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: 'main',
        codec: 'h264',
        hw: 'auto',
        startFrame: 15,
        endFrameExclusive: 45,
        outputPath: outPath,
        includeAudio: true,
        timeoutMs: 120_000,
      });
      assert(res.ok, `Non-zero startFrame export failed: ${res.error}`);
      assert(res.renderBackend === 'webgl2', `Expected webgl2 backend, got ${res.renderBackend}`);
      assert(res.encodeInputPixelFormat === 'nv12', `Expected nv12 encodeInputPixelFormat, got ${res.encodeInputPixelFormat}`);
      assert(res.frameCount === 30, `Expected frameCount=30, got ${res.frameCount}`);

      const probed = await probeMedia(outPath, 30, hw.ffprobePath);
      assert(probed.width === 1920 && probed.height === 1080, `Probe dims mismatch: ${probed.width}x${probed.height}`);
      assert(Math.abs(probed.durationInFrames - 30) <= 1, `Expected ~30 frames, got ${probed.durationInFrames}`);
      assert(probed.colorSpace === 'bt709', `Expected bt709 colorSpace tag, got ${probed.colorSpace}`);

      // Frame-exact check: exported frame 0 must match source frame 15 (not frame 0), frame 29 must match source frame 44
      const expF0Png = await extractVideoFrameToPng(outPath, 0, path.join(workDir, 'exp_f0.png'));
      const expF29Png = await extractVideoFrameToPng(outPath, 29, path.join(workDir, 'exp_f29.png'));
      const srcF0Png = await extractVideoFrameToPng(src1080, 0, path.join(workDir, 'src_f0.png'));
      const srcF15Png = await extractVideoFrameToPng(src1080, 15, path.join(workDir, 'src_f15.png'));
      const srcF44Png = await extractVideoFrameToPng(src1080, 44, path.join(workDir, 'src_f44.png'));

      const [expF0, expF29, srcF0, srcF15, srcF44] = await Promise.all([
        decodeImageToRgba(expF0Png, 1920, 1080),
        decodeImageToRgba(expF29Png, 1920, 1080),
        decodeImageToRgba(srcF0Png, 1920, 1080),
        decodeImageToRgba(srcF15Png, 1920, 1080),
        decodeImageToRgba(srcF44Png, 1920, 1080),
      ]);
      const matchStart = computePixelParityMetrics(expF0, srcF15, 1920, 1080);
      const mismatchF0 = computePixelParityMetrics(expF0, srcF0, 1920, 1080);
      const matchEnd = computePixelParityMetrics(expF29, srcF44, 1920, 1080);
      console.log(
        `  start15 f0 vs srcF15: MAE=${matchStart.meanPerChannelDelta.toFixed(2)} SSIM=${matchStart.ssim.toFixed(4)} | vs srcF0 MAE=${mismatchF0.meanPerChannelDelta.toFixed(2)} | f29 vs srcF44 MAE=${matchEnd.meanPerChannelDelta.toFixed(2)} SSIM=${matchEnd.ssim.toFixed(4)}`,
      );
      assert(
        matchStart.meanPerChannelDelta < 5.0 && matchStart.ssim > 0.96,
        `Non-zero startFrame frame 0 parity failed: MAE=${matchStart.meanPerChannelDelta}, SSIM=${matchStart.ssim}`,
      );
      assert(
        mismatchF0.meanPerChannelDelta > matchStart.meanPerChannelDelta * 2,
        `Exported frame 0 unexpectedly matched source frame 0 instead of 15`,
      );
      assert(
        matchEnd.meanPerChannelDelta < 5.0 && matchEnd.ssim > 0.96,
        `Non-zero startFrame frame 29 parity failed: MAE=${matchEnd.meanPerChannelDelta}, SSIM=${matchEnd.ssim}`,
      );
    }

    // 2. Non-multiple-of-4 width (642x360) must cleanly fall back to rgba readback and match CPU fallback
    console.log('=== [2/6] Non-mod-4 width (642x360) RGBA readback fallback & parity ===');
    {
      const src642 = path.join(workDir, 'src_642x360.mp4');
      await synthesizeTestMp4(src642, {
        durationSec: 1.5,
        width: 642,
        height: 360,
        fps: 30,
        pattern: 'smptebars',
      });
      const doc = buildSingleVideoProject('edge-642x360', 642, 360, 30, src642, 30);
      const gpuOut = path.join(workDir, 'out_642_gpu.mp4');
      const cpuOut = path.join(workDir, 'out_642_cpu.mp4');
      const gpuRes = await runner.prepareAndRunExport({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: 'main',
        codec: 'h264',
        hw: 'auto',
        startFrame: 0,
        endFrameExclusive: 30,
        outputPath: gpuOut,
        timeoutMs: 90_000,
      });
      assert(gpuRes.ok, `642x360 GPU export failed: ${gpuRes.error}`);
      assert(gpuRes.renderBackend === 'webgl2', `Expected webgl2, got ${gpuRes.renderBackend}`);
      assert(
        gpuRes.encodeInputPixelFormat === 'rgba',
        `Expected rgba readback for non-mod-4 width 642, got ${gpuRes.encodeInputPixelFormat}`,
      );
      assert(gpuRes.decodePixelFormat === 'nv12', `Expected nv12 decode for even 642x360, got ${gpuRes.decodePixelFormat}`);

      const cpuRes = await runner.prepareAndRunExport({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: 'main',
        codec: 'h264',
        hw: 'off',
        forceCpu: true,
        startFrame: 0,
        endFrameExclusive: 30,
        outputPath: cpuOut,
        timeoutMs: 90_000,
      });
      assert(cpuRes.ok && cpuRes.renderBackend === 'cpu-fallback', `642x360 CPU export failed: ${cpuRes.error}`);

      const [gpuPng, cpuPng] = await Promise.all([
        extractVideoFrameToPng(gpuOut, 15, path.join(workDir, 'gpu_642_f15.png')),
        extractVideoFrameToPng(cpuOut, 15, path.join(workDir, 'cpu_642_f15.png')),
      ]);
      const [gpuRgba, cpuRgba] = await Promise.all([
        decodeImageToRgba(gpuPng, 642, 360),
        decodeImageToRgba(cpuPng, 642, 360),
      ]);
      const metrics = computePixelParityMetrics(gpuRgba, cpuRgba, 642, 360);
      console.log(`  642x360 GPU vs CPU parity: MAE=${metrics.meanPerChannelDelta.toFixed(2)} SSIM=${metrics.ssim.toFixed(4)}`);
      assert(
        metrics.meanPerChannelDelta < 4.5 && metrics.ssim > 0.96,
        `642x360 parity failed: MAE=${metrics.meanPerChannelDelta}, SSIM=${metrics.ssim}`,
      );
    }

    // 3. BT.709 TV vs BT.601 TV vs BT.709 PC + odd-mod-4 input (426x240) into 640x360 NV12 export
    console.log('=== [3/6] Color-tag parity (BT.709 TV, BT.601 TV, BT.709 PC @ 426x240) ===');
    {
      const cases = [
        { name: 'bt709_tv', w: 640, h: 360, colorSpace: 'bt709' as const, colorRange: 'tv' as const },
        { name: 'bt601_tv', w: 640, h: 360, colorSpace: 'smpte170m' as const, colorRange: 'tv' as const },
        { name: 'bt709_pc_426', w: 426, h: 240, colorSpace: 'bt709' as const, colorRange: 'pc' as const },
      ];
      for (const c of cases) {
        const src = path.join(workDir, `src_${c.name}.mp4`);
        await synthesizeTaggedMp4(src, {
          durationSec: 1.2,
          width: c.w,
          height: c.h,
          fps: 30,
          pattern: 'smptebars',
          colorSpace: c.colorSpace,
          colorRange: c.colorRange,
        });
        const doc = buildSingleVideoProject(`color-${c.name}`, 640, 360, 30, src, 24);
        const gpuOut = path.join(workDir, `out_${c.name}_gpu.mp4`);
        const cpuOut = path.join(workDir, `out_${c.name}_cpu.mp4`);
        const gpuRes = await runner.prepareAndRunExport({
          projectId: doc.id,
          projectDoc: doc,
          timelineId: 'main',
          codec: 'h264',
          hw: 'auto',
          startFrame: 0,
          endFrameExclusive: 24,
          outputPath: gpuOut,
          timeoutMs: 90_000,
        });
        assert(gpuRes.ok && gpuRes.renderBackend === 'webgl2', `${c.name} GPU export failed: ${gpuRes.error}`);
        assert(gpuRes.encodeInputPixelFormat === 'nv12', `${c.name} expected nv12 encode, got ${gpuRes.encodeInputPixelFormat}`);
        assert(gpuRes.decodePixelFormat === 'nv12', `${c.name} expected nv12 decode, got ${gpuRes.decodePixelFormat}`);

        const cpuRes = await runner.prepareAndRunExport({
          projectId: doc.id,
          projectDoc: doc,
          timelineId: 'main',
          codec: 'h264',
          hw: 'off',
          forceCpu: true,
          startFrame: 0,
          endFrameExclusive: 24,
          outputPath: cpuOut,
          timeoutMs: 90_000,
        });
        assert(cpuRes.ok && cpuRes.renderBackend === 'cpu-fallback', `${c.name} CPU export failed: ${cpuRes.error}`);

        const [gpuPng, cpuPng] = await Promise.all([
          extractVideoFrameToPng(gpuOut, 12, path.join(workDir, `gpu_${c.name}_f12.png`)),
          extractVideoFrameToPng(cpuOut, 12, path.join(workDir, `cpu_${c.name}_f12.png`)),
        ]);
        const [gpuRgba, cpuRgba] = await Promise.all([
          decodeImageToRgba(gpuPng, 640, 360),
          decodeImageToRgba(cpuPng, 640, 360),
        ]);
        const m = computePixelParityMetrics(gpuRgba, cpuRgba, 640, 360);
        console.log(`  ${c.name} parity: MAE=${m.meanPerChannelDelta.toFixed(2)} max=${m.maxChannelDelta} SSIM=${m.ssim.toFixed(4)}`);
        assert(
          m.meanPerChannelDelta < 4.5 && m.ssim > 0.96,
          `${c.name} color parity failed: MAE=${m.meanPerChannelDelta}, SSIM=${m.ssim}`,
        );
      }
    }

    // 4. Transparent background (prores4444 + vp8) preserves RGBA & alpha channel
    console.log('=== [4/6] Transparent background (prores4444 + vp8) RGBA preservation ===');
    {
      const imgPath = path.join(workDir, 'overlay_fg.png');
      await synthesizeTestImage(imgPath, 320, 180);
      const doc = createEmptyProjectDoc({ id: 'alpha-edge', name: 'Alpha Edge', fps: 30, width: 640, height: 360 });
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 640, height: 360 });
      tl.items['fg'] = {
        id: 'fg',
        track: 'V1',
        startFrame: 0,
        durationInFrames: 12,
        name: 'FG',
        kind: 'image',
        src: imgPath,
        transform: { scale: 0.4 },
      };
      tl.itemOrderByTrack.V1 = ['fg'];
      doc.timelines.main = tl;

      const movOut = path.join(workDir, 'alpha_prores.mov');
      const proresRes = await runner.prepareAndRunExport({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: 'main',
        codec: 'prores4444',
        transparentBackground: true,
        hw: 'auto',
        startFrame: 0,
        endFrameExclusive: 10,
        outputPath: movOut,
        includeAudio: false,
        timeoutMs: 90_000,
      });
      assert(proresRes.ok && proresRes.renderBackend === 'webgl2', `prores4444 failed: ${proresRes.error}`);
      assert(proresRes.encodeInputPixelFormat === 'rgba', `prores4444 must use rgba, got ${proresRes.encodeInputPixelFormat}`);
      assert(
        proresRes.probe?.pixFmt === 'yuva444p10le' || proresRes.probe?.pixFmt === 'yuva444p12le',
        `Expected yuva444p10le/yuva444p12le, got ${proresRes.probe?.pixFmt}`,
      );

      const f5Png = await extractVideoFrameToPng(movOut, 5, path.join(workDir, 'alpha_f5.png'));
      const f5Rgba = await decodeImageToRgba(f5Png, 640, 360);
      const cornerAlpha = f5Rgba[3]!;
      const centerIdx = (180 * 640 + 320) * 4;
      const centerAlpha = f5Rgba[centerIdx + 3]!;
      assert(cornerAlpha === 0, `Expected transparent corner alpha=0, got ${cornerAlpha}`);
      assert(centerAlpha === 255, `Expected opaque center alpha=255, got ${centerAlpha}`);

      const vp8Out = path.join(workDir, 'alpha_vp8.webm');
      const vp8Res = await runner.prepareAndRunExport({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: 'main',
        codec: 'vp8',
        transparentBackground: true,
        hw: 'auto',
        startFrame: 0,
        endFrameExclusive: 10,
        outputPath: vp8Out,
        includeAudio: false,
        timeoutMs: 90_000,
      });
      assert(vp8Res.ok && vp8Res.renderBackend === 'webgl2', `vp8 alpha failed: ${vp8Res.error}`);
      assert(vp8Res.encodeInputPixelFormat === 'rgba', `vp8 must use rgba, got ${vp8Res.encodeInputPixelFormat}`);
    }

    // 5. ZRJD_FORCE_CPU_RENDER=1, ZRJD_SIMULATE_GPU_FAILURE=1, and non-zero startFrame retryFallback
    console.log('=== [5/6] Env CPU fallback & non-zero startFrame retryFallback ===');
    {
      const imgPath = path.join(workDir, 'fallback_img.png');
      await synthesizeTestImage(imgPath, 640, 360);
      const doc = createEmptyProjectDoc({ id: 'fallback-edge', name: 'Fallback Edge', fps: 30, width: 640, height: 360 });
      const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 640, height: 360 });
      tl.items['img'] = {
        id: 'img',
        track: 'V1',
        startFrame: 0,
        durationInFrames: 30,
        name: 'IMG',
        kind: 'image',
        src: imgPath,
      };
      tl.itemOrderByTrack.V1 = ['img'];
      doc.timelines.main = tl;

      const prevForce = process.env.ZRJD_FORCE_CPU_RENDER;
      const prevSim = process.env.ZRJD_SIMULATE_GPU_FAILURE;
      try {
        process.env.ZRJD_FORCE_CPU_RENDER = '1';
        delete process.env.ZRJD_SIMULATE_GPU_FAILURE;
        const r1 = await runner.prepareAndRunExport({
          projectId: doc.id,
          projectDoc: doc,
          timelineId: 'main',
          codec: 'h264',
          hw: 'auto',
          startFrame: 0,
          endFrameExclusive: 15,
          outputPath: path.join(workDir, 'env_force_cpu.mp4'),
          timeoutMs: 60_000,
        });
        assert(r1.ok && r1.renderBackend === 'cpu-fallback', `ZRJD_FORCE_CPU_RENDER=1 failed: ${JSON.stringify(r1)}`);
        assert(r1.encodeInputPixelFormat === 'rgba', `Expected rgba on cpu-fallback, got ${r1.encodeInputPixelFormat}`);

        delete process.env.ZRJD_FORCE_CPU_RENDER;
        process.env.ZRJD_SIMULATE_GPU_FAILURE = '1';
        const r2 = await runner.prepareAndRunExport({
          projectId: doc.id,
          projectDoc: doc,
          timelineId: 'main',
          codec: 'h264',
          hw: 'auto',
          startFrame: 0,
          endFrameExclusive: 15,
          outputPath: path.join(workDir, 'env_sim_fail.mp4'),
          timeoutMs: 60_000,
        });
        assert(r2.ok && r2.renderBackend === 'cpu-fallback', `ZRJD_SIMULATE_GPU_FAILURE=1 failed: ${JSON.stringify(r2)}`);
        assert(r2.encodeInputPixelFormat === 'rgba', `Expected rgba on simulated GPU fail, got ${r2.encodeInputPixelFormat}`);
      } finally {
        if (prevForce === undefined) delete process.env.ZRJD_FORCE_CPU_RENDER;
        else process.env.ZRJD_FORCE_CPU_RENDER = prevForce;
        if (prevSim === undefined) delete process.env.ZRJD_SIMULATE_GPU_FAILURE;
        else process.env.ZRJD_SIMULATE_GPU_FAILURE = prevSim;
      }

      // Non-zero startFrame (10..25) with broken HW encoder -> retryFallback via NV12 + libx264
      const jobDir = path.join(workDir, 'retry_nonzero_job');
      await mkdir(jobDir, { recursive: true });
      const snapPath = path.join(jobDir, 'project.snapshot.json');
      const jobPath = path.join(jobDir, 'job.json');
      const resultPath = path.join(jobDir, 'result.json');
      const progressPath = path.join(jobDir, 'progress.json');
      const outPath = path.join(jobDir, 'recovered_start10.mp4');
      await writeFile(snapPath, JSON.stringify(doc, null, 2), 'utf8');
      await writeFile(
        jobPath,
        JSON.stringify(
          {
            schemaVersion: '2.0.0',
            jobId: 'reg-retry-nonzero',
            kind: 'export',
            projectId: doc.id,
            projectFilePath: snapPath,
            timelineId: 'main',
            dataDir,
            resultPath,
            progressPath,
            forceCpuRender: false,
            simulateGpuFailure: false,
            createdAt: new Date().toISOString(),
            outputPath: outPath,
            format: 'video',
            codec: 'h264',
            hwPolicy: 'auto',
            width: 640,
            height: 360,
            fps: 30,
            startFrame: 10,
            endFrameExclusive: 25,
            ffmpegPath: hw.ffmpegPath,
            ffprobePath: hw.ffprobePath,
            selectedVideoEncoder: 'nonexistent_broken_hw_encoder',
            fallbackVideoEncoder: 'libx264',
            selectedAudioEncoder: hw.audioEncoder,
            hwDecodeMethods: hw.hwDecode,
          },
          null,
          2,
        ),
        'utf8',
      );
      const electronExe = path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
      const mainMjs = path.join(REPO_ROOT, 'dist-electron', 'main.mjs');
      const procRes = await runProcess(electronExe, [mainMjs, '--headless-export', '--job', jobPath], {
        cwd: REPO_ROOT,
        timeoutMs: 30_000,
      });
      assert(procRes.exitCode === 0 && existsSync(resultPath), `retryFallback non-zero start failed: ${procRes.stderr}`);
      const parsed = JSON.parse(await readFile(resultPath, 'utf8')) as {
        ok?: boolean;
        renderBackend?: string;
        videoCodecUsed?: string;
        hwEncodeUsed?: boolean;
        encodeInputPixelFormat?: string;
        frameCount?: number;
      };
      assert(parsed.ok === true, `Expected ok=true, got ${JSON.stringify(parsed)}`);
      assert(parsed.renderBackend === 'webgl2', `Expected webgl2 retry path (no cpu-fallback), got ${parsed.renderBackend}`);
      assert(parsed.videoCodecUsed === 'libx264' && parsed.hwEncodeUsed === false, `Expected libx264 fallback, got ${JSON.stringify(parsed)}`);
      assert(parsed.encodeInputPixelFormat === 'nv12', `Expected nv12 retry path, got ${parsed.encodeInputPixelFormat}`);
      assert(parsed.frameCount === 15, `Expected frameCount=15, got ${parsed.frameCount}`);
      const probed = await probeMedia(outPath, 30, hw.ffprobePath);
      assert(probed.durationInFrames === 15, `Expected 15 frames in recovered MP4, got ${probed.durationInFrames}`);
    }

    // 6. Concurrent decode cache format isolation (DualModeVideoDecodePool + assetServer + RendererVideoPool)
    console.log('=== [6/6] Concurrent NV12 vs RGBA decode cache format isolation ===');
    {
      const srcIso = path.join(workDir, 'src_iso_bt709.mp4');
      await synthesizeTaggedMp4(srcIso, {
        durationSec: 1.0,
        width: 320,
        height: 180,
        fps: 30,
        pattern: 'testsrc2',
        colorSpace: 'bt709',
        colorRange: 'tv',
      });
      const pool = new DualModeVideoDecodePool({
        mode: 'export',
        ffmpegPath: hw.ffmpegPath,
        ffprobePath: hw.ffprobePath,
        hwDecode: hw.hwDecode,
      });
      const server = await startLocalAssetServer({
        distDir: path.join(REPO_ROOT, 'dist'),
        assetsDir: path.join(REPO_ROOT, 'assets'),
        publicDir: path.join(REPO_ROOT, 'public'),
        getDecodePool: () => pool,
      });
      const rendererPool = new RendererVideoPool('export', server.baseUrl, server.token);
      try {
        const frames = [0, 1, 2, 3, 4, 5];
        const concurrentPoolResults = await Promise.all(
          frames.flatMap((f) => [
            pool.getFrameSurface('iso-asset', srcIso, f, 30, 'nv12'),
            pool.getFrameSurface('iso-asset', srcIso, f, 30, 'rgba'),
          ]),
        );
        for (let i = 0; i < frames.length; i += 1) {
          const nv = concurrentPoolResults[i * 2]!;
          const rg = concurrentPoolResults[i * 2 + 1]!;
          assert(isNv12Surface(nv), `Pool concurrent frame ${i} nv12 returned RGBA!`);
          assert(nv.data.byteLength === 320 * 180 * 1.5, `NV12 byteLen mismatch: ${nv.data.byteLength}`);
          assert(nv.colorSpace === 'bt709' && nv.colorRange === 'tv', `NV12 color tag mismatch: ${nv.colorSpace}/${nv.colorRange}`);
          assert(!isNv12Surface(rg), `Pool concurrent frame ${i} rgba returned NV12!`);
          assert(rg.data.byteLength === 320 * 180 * 4, `RGBA byteLen mismatch: ${rg.data.byteLength}`);
        }
        // Interleaved cached re-reads
        for (const f of [2, 4, 1]) {
          const rg2 = await pool.getFrame('iso-asset', srcIso, f, 30);
          const nv2 = await pool.getFrameSurface('iso-asset', srcIso, f, 30, 'nv12');
          assert(!isNv12Surface(rg2) && rg2.data.byteLength === 320 * 180 * 4, 'Cached RGBA corrupted');
          assert(isNv12Surface(nv2) && nv2.data.byteLength === 320 * 180 * 1.5, 'Cached NV12 corrupted');
          const stats = computePixelStats(rg2.data);
          assert(stats.meanLuma > 5, 'Cached RGBA blank');
        }

        // RendererVideoPool over HTTP /api/decode-frame concurrent isolation
        const httpResults = await Promise.all(
          [0, 1, 2, 3].flatMap((f) => [
            rendererPool.getFrame('iso-asset', srcIso, f, 30),
            rendererPool.getFrameSurface('iso-asset', srcIso, f, 30, 'nv12'),
          ]),
        );
        for (let i = 0; i < 4; i += 1) {
          const rg = httpResults[i * 2]!;
          const nv = httpResults[i * 2 + 1]!;
          assert(!isNv12Surface(rg) && rg.data.byteLength === 320 * 180 * 4, 'RendererVideoPool RGBA mismatch');
          assert(isNv12Surface(nv) && nv.data.byteLength === 320 * 180 * 1.5, 'RendererVideoPool NV12 mismatch');
          assert(nv.colorSpace === 'bt709' && nv.colorRange === 'tv', 'RendererVideoPool NV12 color tag mismatch');
        }

        pool.evictAsset('iso-asset');
        const st = pool.getStats();
        assert(st.cachedFrames === 0 && st.cacheBytesUsed === 0, `evictAsset left cached entries: ${JSON.stringify(st)}`);
      } finally {
        await rendererPool.dispose();
        server.closeAllConnections();
        await server.close();
        await pool.dispose();
      }
    }

    console.log('PASS: verify-export-nv12-pbo-edgecases.regression succeeded.');
  } finally {
    runner.dispose();
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('verify-export-nv12-pbo-edgecases.regression FAILED:', err);
  process.exit(1);
});
