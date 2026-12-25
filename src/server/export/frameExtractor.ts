import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FFMPEG_PRIVACY_STRIP_ARGS } from '../../core/contracts';
import { atomicWriteFile, getProjectCacheDir, readProject } from '../../core/projectStore';
import { timelineDurationFrames, timelineTrackIds } from '../../core/schema';
import type { ProjectDoc } from '../../core/types';
import { probeMedia, type MediaProbeResult } from '../../media/ffprobe';
import { getPlatformAdapter, probeHwPolicy } from '../../platform/index';
import { execFileText } from '../../platform/processUtils';
import {
  parseSimulatedLayerFailureKinds,
  type ExportedFrameFileInfo,
  type HeadlessExportJob,
  type HeadlessExportJobFrames,
  type HeadlessExportResult,
} from './electronProcess';
import { getExportsRoot, type ExportJobRecord } from './exportHistory';
import { resolveScaledDimensions } from './exportPreflight';

export interface RenderFramesParams {
  readonly projectId?: string;
  readonly projectDoc?: ProjectDoc;
  readonly projectFile?: string;
  readonly timelineId?: string;
  readonly frames?: readonly number[];
  readonly seconds?: readonly number[];
  readonly fromSeconds?: number;
  readonly toSeconds?: number;
  readonly count?: number;
  readonly format?: 'png' | 'jpg' | 'jpeg';
  readonly fullResolution?: boolean;
  readonly grid?: boolean;
  readonly outputDir?: string;
  readonly forceCpu?: boolean;
  readonly simulateGpuFailure?: boolean;
  readonly simulateGpuLayerFailureKinds?: readonly string[];
  readonly simulateGpuFrameFailureRange?: { readonly startFrame: number; readonly endFrame: number };
  readonly dataDir?: string;
  readonly timeoutMs?: number;
}

export interface VerifyExportResult {
  readonly ok: boolean;
  readonly filePath: string;
  readonly probe: MediaProbeResult;
  readonly issues: Array<{ severity: 'error' | 'warning'; code: string; message: string }>;
  readonly blackSegments: number;
  readonly freezeSegments: number;
  readonly silenceSegments: number;
  readonly contactSheetPath?: string;
  readonly cutBoundaryTimesSec?: number[];
}

export function resolveFrameIndices(
  opts: Pick<RenderFramesParams, 'frames' | 'seconds' | 'fromSeconds' | 'toSeconds' | 'count'>,
  totalFrames: number,
  fps: number,
): number[] {
  const safeFps = fps > 0 && Number.isFinite(fps) ? fps : 30;
  const maxFrame = Math.max(0, Math.round(totalFrames) - 1);
  let raw: number[];

  if (Array.isArray(opts.frames) && opts.frames.length > 0) {
    raw = opts.frames.map(Number).filter(Number.isFinite);
  } else if (Array.isArray(opts.seconds) && opts.seconds.length > 0) {
    raw = opts.seconds.map((s) => Math.round(Number(s) * safeFps)).filter(Number.isFinite);
  } else {
    const count = Math.max(1, Math.min(64, Math.round(Number(opts.count) || 6)));
    const fromS =
      typeof opts.fromSeconds === 'number' && Number.isFinite(opts.fromSeconds) ? opts.fromSeconds : null;
    const toS =
      typeof opts.toSeconds === 'number' && Number.isFinite(opts.toSeconds) ? opts.toSeconds : null;
    if (fromS != null && toS != null && toS > fromS) {
      const fromF = Math.max(0, Math.round(fromS * safeFps));
      const toF = Math.min(maxFrame + 1, Math.round(toS * safeFps));
      const span = Math.max(1, toF - fromF);
      raw = Array.from({ length: count }, (_, i) => fromF + Math.round(((i + 0.5) / count) * span));
    } else {
      const span = Math.max(1, maxFrame + 1);
      raw = Array.from({ length: count }, (_, i) => Math.round(((i + 0.5) / count) * span));
    }
  }

  return [...new Set(raw.map((f) => Math.max(0, Math.min(maxFrame, Math.round(f)))))].sort((a, b) => a - b);
}

export async function generateContactSheetWithFfmpeg(
  ffmpegPath: string,
  frameFiles: readonly ExportedFrameFileInfo[],
  gridPath: string,
  opts?: { minFrames?: number; thumbWidth?: number },
): Promise<string | undefined> {
  const minFrames = opts?.minFrames ?? 2;
  if (frameFiles.length < minFrames || frameFiles.length === 0) return undefined;
  const cols = frameFiles.length === 1 ? 1 : frameFiles.length <= 4 ? 2 : 3;
  const rows = Math.ceil(frameFiles.length / cols);
  const thumbWidth = opts?.thumbWidth ?? 480;
  const workDir = path.dirname(gridPath);
  const listFile = path.join(workDir, `.grid-concat-${randomUUID().slice(0, 8)}.txt`);
  const listContent = frameFiles
    .map((f) => `file '${f.path.replace(/'/g, "'\\''")}'\nduration 1`)
    .join('\n');
  await atomicWriteFile(listFile, listContent);
  const isPng = gridPath.toLowerCase().endsWith('.png');
  try {
    await mkdir(path.dirname(gridPath), { recursive: true });
    const ffArgs = [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      listFile,
      '-vf',
      `scale=${thumbWidth}:-2,tile=${cols}x${rows}:padding=6:color=#111214`,
      '-frames:v',
      '1',
      ...(isPng ? [] : ['-q:v', '3']),
      ...FFMPEG_PRIVACY_STRIP_ARGS,
      gridPath,
    ];
    const res = await execFileText(ffmpegPath, ffArgs, 45_000);
    if (res.exitCode === 0 && existsSync(gridPath)) return gridPath;
  } catch {
    // ignore non-fatal contact sheet generation failure
  } finally {
    await unlink(listFile).catch(() => {});
  }
  return undefined;
}

export async function renderTimelineFrames(opts: {
  dataDir: string;
  params: RenderFramesParams;
  spawnHeadless: (jobPath: string, job: HeadlessExportJob, timeoutMs: number) => Promise<HeadlessExportResult>;
}): Promise<HeadlessExportResult> {
  const { dataDir, params, spawnHeadless } = opts;
  let doc: ProjectDoc;
  if (params.projectDoc) {
    doc = params.projectDoc;
  } else if (params.projectFile) {
    const raw = JSON.parse(await readFile(path.resolve(params.projectFile), 'utf8')) as ProjectDoc;
    doc = raw;
  } else if (params.projectId) {
    doc = await readProject(params.projectId, dataDir);
  } else {
    throw new Error('renderFrames 需要提供 projectId、projectDoc 或 projectFile。');
  }

  const timelineId = params.timelineId ?? doc.activeTimelineId;
  const timeline = doc.timelines[timelineId];
  if (!timeline) {
    throw new Error(`时间轴 "${timelineId}" 不存在。`);
  }

  const totalFrames = timelineDurationFrames(timeline);
  const frames = resolveFrameIndices(params, totalFrames, timeline.fps);
  const fullResolution = params.fullResolution !== false;
  const scale = fullResolution ? 1 : 0.5;
  const { width, height } = resolveScaledDimensions(timeline.width, timeline.height, undefined, scale);
  const rawFmt = String(params.format ?? 'png').trim().toLowerCase();
  const imageFormat: 'png' | 'jpg' = rawFmt === 'jpg' || rawFmt === 'jpeg' ? 'jpg' : 'png';

  const jobId = `frames-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const outputDir = params.outputDir
    ? path.resolve(params.outputDir)
    : await mkdtemp(path.join(tmpdir(), 'zrjd2-frames-'));
  await mkdir(outputDir, { recursive: true });

  const jobDir = path.join(getProjectCacheDir(doc.id, dataDir), 'headless-jobs', jobId);
  await mkdir(jobDir, { recursive: true });
  try {
    const projectFilePath = path.join(jobDir, 'project.snapshot.json');
    await atomicWriteFile(projectFilePath, JSON.stringify(doc, null, 2));

    const gridPath = params.grid && frames.length >= 2 ? path.join(outputDir, 'contact-sheet.jpg') : undefined;
    const resultPath = path.join(jobDir, 'result.json');
    const jobPath = path.join(jobDir, 'job.json');
    const parsedLayerFailureKinds = parseSimulatedLayerFailureKinds(
      params.simulateGpuLayerFailureKinds ?? process.env.ZRJD_SIMULATE_GPU_LAYER_FAILURE,
    );

    const job: HeadlessExportJobFrames = {
      schemaVersion: '2.0.0',
      jobId,
      kind: 'frames',
      projectId: doc.id,
      projectFilePath,
      timelineId,
      dataDir,
      resultPath,
      forceCpuRender: Boolean(params.forceCpu || process.env.ZRJD_FORCE_CPU_RENDER === '1'),
      simulateGpuFailure: Boolean(params.simulateGpuFailure || process.env.ZRJD_SIMULATE_GPU_FAILURE === '1'),
      ...(parsedLayerFailureKinds ? { simulateGpuLayerFailureKinds: parsedLayerFailureKinds } : {}),
      ...(params.simulateGpuFrameFailureRange
        ? { simulateGpuFrameFailureRange: params.simulateGpuFrameFailureRange }
        : {}),
      createdAt: new Date().toISOString(),
      frames,
      outputDir,
      imageFormat,
      fullResolution,
      width,
      height,
      ...(params.grid ? { grid: true } : {}),
      ...(gridPath ? { gridPath } : {}),
      quality: imageFormat === 'jpg' ? 92 : 100,
    };
    await atomicWriteFile(jobPath, JSON.stringify(job, null, 2));

    const result = await spawnHeadless(
      jobPath,
      job,
      params.timeoutMs ?? Math.max(60_000, frames.length * 4000),
    );

    if (params.grid && !result.gridPath && result.files && result.files.length >= 2 && gridPath) {
      const ffmpegPath = await getPlatformAdapter().findFfmpeg();
      const generatedGrid = await generateContactSheetWithFfmpeg(ffmpegPath, result.files, gridPath);
      if (generatedGrid) {
        return { ...result, gridPath: generatedGrid };
      }
    }
    return result;
  } finally {
    if (process.env.ZRJD2_KEEP_HEADLESS_JOB_DIR !== '1') {
      await rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function extractAssetFramesFromMedia(opts: {
  srcPath: string;
  fps?: number;
  durationInFrames?: number;
  sourceStartFrame?: number;
  sourceDurationInFrames?: number;
  sourceTimesMs?: readonly number[];
  frames?: readonly number[];
  seconds?: readonly number[];
  fromSeconds?: number;
  toSeconds?: number;
  count?: number;
  outputDir?: string;
}): Promise<{
  ok: true;
  srcPath: string;
  outputDir: string;
  files: ExportedFrameFileInfo[];
  gridPath?: string;
}> {
  const adapter = getPlatformAdapter();
  const ffmpegPath = await adapter.findFfmpeg();
  const probe = await probeMedia(opts.srcPath, opts.fps ?? 30);
  if (probe.kind === 'audio') {
    throw new Error('音频素材没有画面帧。');
  }

  const fps = probe.fps > 0 ? probe.fps : opts.fps ?? 30;
  const winStartSec = typeof opts.sourceStartFrame === 'number' ? opts.sourceStartFrame / fps : 0;
  const winEndSec =
    typeof opts.sourceDurationInFrames === 'number'
      ? winStartSec + opts.sourceDurationInFrames / fps
      : probe.durationSec;

  let timesSec: number[] = [];
  if (opts.sourceTimesMs?.length) {
    timesSec = opts.sourceTimesMs.map((ms) => Math.max(0, ms / 1000));
  } else if (opts.frames?.length) {
    timesSec = opts.frames.map((f) => Math.max(0, f / fps));
  } else if (opts.seconds?.length) {
    timesSec = opts.seconds.map((s) => Math.max(0, s));
  } else {
    const count = Math.max(1, Math.min(8, Math.round(opts.count ?? 6)));
    const fromS = typeof opts.fromSeconds === 'number' ? Math.max(winStartSec, opts.fromSeconds) : winStartSec;
    const toS = typeof opts.toSeconds === 'number' ? Math.min(winEndSec, opts.toSeconds) : winEndSec;
    const span = Math.max(0.05, toS - fromS);
    timesSec = Array.from({ length: count }, (_, i) => fromS + ((i + 0.5) / count) * span);
  }

  timesSec = [...new Set(timesSec.map((t) => Math.max(0, Math.min(Math.max(0, probe.durationSec - 0.02), t))))].sort(
    (a, b) => a - b,
  );

  const outputDir = opts.outputDir
    ? path.resolve(opts.outputDir)
    : await mkdtemp(path.join(tmpdir(), 'zrjd2-asset-frames-'));
  await mkdir(outputDir, { recursive: true });

  const files: ExportedFrameFileInfo[] = [];
  for (let i = 0; i < timesSec.length; i += 1) {
    const sec = timesSec[i]!;
    const frame = Math.round(sec * fps);
    const outFile = path.join(outputDir, `asset-frame-${String(i + 1).padStart(2, '0')}-${frame}f.jpg`);
    await execFileText(
      ffmpegPath,
      [
        '-y',
        '-ss',
        sec.toFixed(3),
        '-i',
        probe.srcPath,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        ...FFMPEG_PRIVACY_STRIP_ARGS,
        outFile,
      ],
      20_000,
    );
    if (existsSync(outFile)) {
      const st = await stat(outFile);
      files.push({
        frame,
        seconds: Number(sec.toFixed(3)),
        label: `${sec.toFixed(2)}s (f${frame})`,
        path: outFile,
        bytes: st.size,
      });
    }
  }

  const gridPath =
    files.length >= 2
      ? await generateContactSheetWithFfmpeg(ffmpegPath, files, path.join(outputDir, 'asset-contact-sheet.jpg'))
      : undefined;

  return {
    ok: true,
    srcPath: probe.srcPath,
    outputDir,
    files,
    ...(gridPath ? { gridPath } : {}),
  };
}

export async function collectCutBoundaryTimesSec(
  dataDir: string,
  opts: {
    durationSec: number;
    projectId?: string;
    timelineId?: string;
    startFrame?: number;
    fps?: number;
  },
): Promise<number[]> {
  const durationSec = Math.max(0, opts.durationSec);
  if (durationSec <= 0) return [];
  const maxSec = Math.max(0, durationSec - 0.04);
  const seamTimes: number[] = [];

  if (opts.projectId) {
    try {
      const doc = await readProject(opts.projectId, dataDir);
      const tlId = opts.timelineId ?? doc.activeTimelineId;
      const tl = doc.timelines[tlId];
      if (tl) {
        const tlFps = opts.fps && opts.fps > 0 ? opts.fps : tl.fps || 30;
        const baseStart = opts.startFrame ?? 0;
        const orderedTrackIds = timelineTrackIds(tl);
        const boundarySet: number[] = [];
        for (const tid of orderedTrackIds) {
          const itemIds = tl.itemOrderByTrack[tid] ?? [];
          for (const itemId of itemIds) {
            const it = tl.items[itemId];
            if (!it || it.kind === 'audio' || it.kind === 'captions') continue;
            const startS = (it.startFrame - baseStart) / tlFps;
            const endS = (it.startFrame + it.durationInFrames - baseStart) / tlFps;
            if (startS > 0.05 && startS < maxSec) boundarySet.push(startS);
            if (endS > 0.05 && endS < maxSec) boundarySet.push(endS);
          }
        }
        boundarySet.sort((a, b) => a - b);
        for (const t of boundarySet) {
          if (seamTimes.length === 0 || t - seamTimes[seamTimes.length - 1]! >= 0.25) {
            seamTimes.push(Number(t.toFixed(3)));
          }
        }
      }
    } catch {
      // Fallback to evenly spaced sampling below when project cannot be loaded
    }
  }

  const picked: number[] = [];
  const pushUnique = (t: number) => {
    const clamped = Number(Math.max(0, Math.min(maxSec, t)).toFixed(3));
    if (!picked.some((x) => Math.abs(x - clamped) < 0.15)) {
      picked.push(clamped);
    }
  };

  pushUnique(Math.min(0.1, durationSec * 0.08));
  if (seamTimes.length > 0) {
    const maxInterior = 7;
    if (seamTimes.length <= maxInterior) {
      for (const t of seamTimes) pushUnique(t);
    } else {
      for (let i = 0; i < maxInterior; i += 1) {
        const idx = Math.floor((i / (maxInterior - 1)) * (seamTimes.length - 1));
        pushUnique(seamTimes[idx]!);
      }
    }
  }
  if (durationSec > 0.2) {
    pushUnique(Math.max(0, durationSec - 0.15));
  }

  // Fallback evenly-spaced frames if single-clip or standalone file (< 4 samples)
  if (picked.length < 4 && durationSec >= 0.4) {
    const targetCount = Math.min(6, Math.max(3, Math.round(durationSec >= 3 ? 6 : 4)));
    for (let i = 0; i < targetCount; i += 1) {
      pushUnique(((i + 0.5) / targetCount) * durationSec);
    }
  }

  return picked.sort((a, b) => a - b).slice(0, 9);
}

export async function verifyExportedFile(opts: {
  dataDir: string;
  history: ExportJobRecord[];
  renderId?: string;
  src?: string;
  outputPath?: string;
  projectId?: string;
  timelineId?: string;
  contactSheetPath?: string;
}): Promise<VerifyExportResult> {
  let targetPath = opts.outputPath ?? opts.src;
  let matchedRecord: ExportJobRecord | undefined;
  if (opts.renderId) {
    matchedRecord = opts.history.find(
      (j) => j.renderId === opts.renderId || j.renderId.startsWith(opts.renderId!),
    );
    if (!targetPath) {
      if (!matchedRecord) throw new Error(`找不到导出任务 "${opts.renderId}"。`);
      targetPath = matchedRecord.outputPath;
    }
  }
  if (!targetPath) {
    throw new Error('verify_export 需要提供 renderId、outputPath 或 src。');
  }
  const resolved = path.resolve(targetPath);
  if (!existsSync(resolved)) {
    throw new Error(`导出文件不存在: ${resolved}`);
  }

  const hw = await probeHwPolicy();
  const probe = await probeMedia(resolved, 30, hw.ffprobePath);
  const issues: Array<{ severity: 'error' | 'warning'; code: string; message: string }> = [];

  if (probe.durationSec <= 0) {
    issues.push({ severity: 'error', code: 'zero-duration', message: '导出文件时长为 0 秒。' });
  }
  if (probe.kind === 'video' && (!probe.width || !probe.height)) {
    issues.push({ severity: 'error', code: 'missing-video-stream', message: '导出文件缺少有效视频流。' });
  }

  let blackSegments = 0;
  let freezeSegments = 0;
  let silenceSegments = 0;
  let contactSheetPath: string | undefined;
  let cutBoundaryTimesSec: number[] | undefined;

  if (probe.kind === 'video') {
    const det = await execFileText(
      hw.ffmpegPath,
      [
        '-v',
        'info',
        '-threads',
        '4',
        '-i',
        resolved,
        '-vf',
        'scale=320:-2,blackdetect=d=0.4:pix_th=0.08,freezedetect=n=0.002:d=1.5',
        '-threads',
        '4',
        '-an',
        '-f',
        'null',
        '-',
      ],
      300_000,
    ).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
    blackSegments = (det.stderr.match(/black_start:/g) ?? []).length;
    freezeSegments = (det.stderr.match(/lavfi\.freezedetect\.freeze_start:/g) ?? []).length;
    if (blackSegments > 0) {
      issues.push({
        severity: 'warning',
        code: 'black-frames-detected',
        message: `检测到 ${blackSegments} 段持续黑屏 (>=0.4s)。`,
      });
    }
    if (freezeSegments > 0) {
      issues.push({
        severity: 'warning',
        code: 'frozen-frames-detected',
        message: `检测到 ${freezeSegments} 段长时间静止画面 (>=1.5s)。`,
      });
    }

    if (probe.durationSec > 0) {
      const timesSec = await collectCutBoundaryTimesSec(opts.dataDir, {
        durationSec: probe.durationSec,
        projectId: opts.projectId ?? matchedRecord?.projectId,
        timelineId: opts.timelineId ?? matchedRecord?.timelineId,
        startFrame: matchedRecord?.startFrame,
        fps: matchedRecord?.fps ?? probe.fps,
      });
      if (timesSec.length > 0) {
        cutBoundaryTimesSec = timesSec;
        const tempFrameDir = await mkdtemp(path.join(tmpdir(), 'zrjd2-qc-frames-'));
        try {
          const extractedFiles: ExportedFrameFileInfo[] = [];
          for (let i = 0; i < timesSec.length; i += 1) {
            const sec = timesSec[i]!;
            const framePath = path.join(tempFrameDir, `cut-${String(i + 1).padStart(2, '0')}.png`);
            const extRes = await execFileText(
              hw.ffmpegPath,
              [
                '-y',
                '-ss',
                sec.toFixed(3),
                '-i',
                resolved,
                '-frames:v',
                '1',
                ...FFMPEG_PRIVACY_STRIP_ARGS,
                framePath,
              ],
              30_000,
            ).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
            if (extRes.exitCode === 0 && existsSync(framePath)) {
              const st = await stat(framePath);
              extractedFiles.push({
                frame: Math.round(sec * (probe.fps || 30)),
                seconds: sec,
                label: `${sec.toFixed(2)}s`,
                path: framePath,
                bytes: st.size,
              });
            }
          }
          if (extractedFiles.length > 0) {
            const safeStem = path
              .basename(resolved, path.extname(resolved))
              .replace(/[\\/:*?"<>|]/g, '_');
            const targetSheet = opts.contactSheetPath
              ? path.resolve(opts.contactSheetPath)
              : path.join(
                  getExportsRoot(opts.dataDir),
                  'qc-sheets',
                  `${safeStem}-${Date.now()}-${randomUUID().slice(0, 6)}.png`,
                );
            contactSheetPath = await generateContactSheetWithFfmpeg(
              hw.ffmpegPath,
              extractedFiles,
              targetSheet,
              { minFrames: 1, thumbWidth: 360 },
            );
          }
        } finally {
          await rm(tempFrameDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }

  if (probe.hasAudio) {
    const audioDet = await execFileText(
      hw.ffmpegPath,
      ['-v', 'info', '-i', resolved, '-vn', '-af', 'silencedetect=n=-50dB:d=2.0', '-f', 'null', '-'],
      300_000,
    ).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
    silenceSegments = (audioDet.stderr.match(/silence_start:/g) ?? []).length;
  }

  const hasError = issues.some((i) => i.severity === 'error');
  return {
    ok: !hasError,
    filePath: resolved,
    probe,
    issues,
    blackSegments,
    freezeSegments,
    silenceSegments,
    ...(contactSheetPath ? { contactSheetPath } : {}),
    ...(cutBoundaryTimesSec ? { cutBoundaryTimesSec } : {}),
  };
}
