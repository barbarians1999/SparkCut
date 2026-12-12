import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { probeMedia } from '../src/media/ffprobe';
import { probeHwPolicy } from '../src/platform/index';
import { HeadlessExportRunner } from '../src/server/HeadlessExportRunner';
import {
  assert,
  cleanDir,
  REPO_ROOT,
  runProcess,
  synthesizeTestImage,
  TEST_DATA_ROOT,
} from './test-helpers';

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'hw_encode_fallback_regression'));
  const dataDir = path.join(workDir, 'data');
  const imgPath = path.join(workDir, 'sample.png');
  await synthesizeTestImage(imgPath, 320, 180);

  const hw = await probeHwPolicy();

  const doc = createEmptyProjectDoc({
    id: 'hw-fallback-reg',
    name: 'HW Encode Fallback Regression',
    fps: 30,
    width: 320,
    height: 180,
  });
  const tl = createDefaultTimelineDoc({
    id: 'main',
    name: 'Main',
    fps: 30,
    width: 320,
    height: 180,
  });
  tl.items['img-1'] = {
    id: 'img-1',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 30,
    name: 'img',
    kind: 'image',
    src: imgPath,
  };
  tl.itemOrderByTrack.V1 = ['img-1'];
  doc.timelines.main = tl;

  // 1. hw: 'off' must force libx264 directly
  const runner = new HeadlessExportRunner(dataDir);
  const offOut = path.join(workDir, 'hw_off.mp4');
  const offRes = await runner.prepareAndRunExport({
    projectId: doc.id,
    projectDoc: doc,
    timelineId: 'main',
    codec: 'h264',
    hw: 'off',
    outputPath: offOut,
    timeoutMs: 30_000,
  });
  assert(offRes.ok && offRes.videoCodecUsed === 'libx264' && !offRes.hwEncodeUsed, 'hw: off failed to select libx264');

  // 2. Broken selectedVideoEncoder on 30-frame export must recover to libx264 without hanging or crashing
  const jobDir = path.join(workDir, 'broken_hw_30f');
  await mkdir(jobDir, { recursive: true });
  const snapPath = path.join(jobDir, 'project.snapshot.json');
  const jobPath = path.join(jobDir, 'job.json');
  const resultPath = path.join(jobDir, 'result.json');
  const progressPath = path.join(jobDir, 'progress.json');
  const recoveredOut = path.join(jobDir, 'recovered.mp4');
  await writeFile(snapPath, JSON.stringify(doc, null, 2), 'utf8');
  await writeFile(
    jobPath,
    JSON.stringify(
      {
        schemaVersion: '2.0.0',
        jobId: 'reg-broken-hw-30f',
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
        outputPath: recoveredOut,
        format: 'video',
        codec: 'h264',
        hwPolicy: 'auto',
        width: 320,
        height: 180,
        fps: 30,
        startFrame: 0,
        endFrameExclusive: 30,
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
    timeoutMs: 25_000,
  });

  assert(
    procRes.exitCode === 0,
    `Broken HW encoder 30-frame export failed/hung (exitCode=${procRes.exitCode}): ${procRes.stderr}`,
  );
  assert(existsSync(resultPath), `Missing result.json at ${resultPath}`);
  const parsed = JSON.parse(await readFile(resultPath, 'utf8')) as {
    ok?: boolean;
    videoCodecUsed?: string;
    hwEncodeUsed?: boolean;
    renderBackend?: string;
  };
  assert(parsed.ok === true, `Expected ok=true, got ${JSON.stringify(parsed)}`);
  assert(parsed.videoCodecUsed === 'libx264', `Expected libx264 fallback, got ${parsed.videoCodecUsed}`);
  assert(parsed.hwEncodeUsed === false, 'Expected hwEncodeUsed=false after SW fallback');

  const probed = await probeMedia(recoveredOut, 30, hw.ffprobePath);
  assert(probed.durationInFrames === 30 && probed.width === 320 && probed.height === 180, 'Recovered MP4 probe mismatch');

  console.log('PASS: verify-hw-encode-fallback.regression succeeded.');
}

main().catch((err) => {
  console.error('verify-hw-encode-fallback.regression FAILED:', err);
  process.exit(1);
});
