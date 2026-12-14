import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, readdirSync } from 'node:fs';
import { access, mkdir, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { FFMPEG_PRIVACY_STRIP_ARGS } from '../src/core/contracts';
import { atomicWriteFile } from '../src/core/projectStore';
import type { ProjectDoc } from '../src/core/types';
import { sharedFontRegistry } from '../src/layers/FontRegistry';
import { resolveFilterComplexFileFlag } from '../src/media/AudioMixPlanner';
import { probeMedia } from '../src/media/ffprobe';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { getPlatformAdapter } from '../src/platform/index';
import type {
  ExportedFrameFileInfo,
  HeadlessExportJob,
  HeadlessExportJobFrames,
  HeadlessExportJobVideo,
  HeadlessExportProgress,
  HeadlessExportResult,
} from '../src/server/HeadlessExportRunner';
import { getSharedImportedFontStore } from '../src/server/ImportedFontStore';
import { startLocalAssetServer, type LocalAssetServerHandle } from './assetServer';
import { createNodeCpuFallbackRunner } from './cpuFallbackBridge.mjs';

interface AppDirs {
  readonly appRoot: string;
  readonly distDir: string;
  readonly assetsDir: string;
  readonly publicDir: string;
  readonly preloadPath: string;
}

function resolveAppDirs(): AppDirs {
  const electronDir = import.meta.dirname ?? process.cwd();
  const appRoot = path.resolve(electronDir, '..');
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const assetsDir =
    resourcesPath && existsSync(path.join(resourcesPath, 'assets'))
      ? path.join(resourcesPath, 'assets')
      : path.join(appRoot, 'assets');
  const publicDir =
    resourcesPath && existsSync(path.join(resourcesPath, 'public'))
      ? path.join(resourcesPath, 'public')
      : path.join(appRoot, 'public');

  return {
    appRoot,
    distDir: path.join(appRoot, 'dist'),
    assetsDir,
    publicDir,
    preloadPath: path.join(electronDir, 'preload.cjs'),
  };
}

function execFileText(
  bin: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(err);
          return;
        }
        const exitCode =
          typeof (err as { code?: unknown } | null)?.code === 'number'
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode,
        });
      },
    );
  });
}

function killChild(child: ChildProcess | null): void {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

async function encodeRawRgbaToImageFile(
  ffmpegPath: string,
  rgba: Uint8Array,
  width: number,
  height: number,
  outPath: string,
  format: 'png' | 'jpg',
  quality = 92,
): Promise<number> {
  await mkdir(path.dirname(outPath), { recursive: true });
  const args: string[] = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-s',
    `${width}x${height}`,
    '-i',
    'pipe:0',
    '-frames:v',
    '1',
  ];
  if (format === 'jpg') {
    const qScale = Math.max(1, Math.min(31, Math.round(((100 - quality) / 100) * 28 + 2)));
    args.push('-q:v', String(qScale));
  }
  args.push(...FFMPEG_PRIVACY_STRIP_ARGS, outPath);

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    proc.stderr.on('data', (c: Buffer) => {
      if (stderr.length < 4096) stderr += c.toString('utf8');
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0 && existsSync(outPath)) resolve();
      else reject(new Error(`图像帧编码失败 (code=${code}): ${stderr}`));
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength));
  });

  const st = await stat(outPath);
  return st.size;
}

async function generateContactSheet(
  ffmpegPath: string,
  files: readonly ExportedFrameFileInfo[],
  gridPath: string,
): Promise<string | undefined> {
  if (files.length < 2) return undefined;
  const cols = files.length <= 4 ? 2 : 3;
  const rows = Math.ceil(files.length / cols);
  const listFile = path.join(path.dirname(gridPath), `.grid-${randomUUID().slice(0, 8)}.txt`);
  const listContent = files
    .map((f) => `file '${f.path.replace(/'/g, "'\\''")}'\nduration 1`)
    .join('\n');
  await atomicWriteFile(listFile, listContent);
  try {
    await mkdir(path.dirname(gridPath), { recursive: true });
    const res = await execFileText(
      ffmpegPath,
      [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listFile,
        '-vf',
        `scale=480:-2,tile=${cols}x${rows}:padding=6:color=#111214`,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        ...FFMPEG_PRIVACY_STRIP_ARGS,
        gridPath,
      ],
      30_000,
    );
    if (res.exitCode === 0 && existsSync(gridPath)) return gridPath;
  } catch {
    // ignore non-fatal grid failure
  } finally {
    await unlink(listFile).catch(() => {});
  }
  return undefined;
}

function isHwPixFmtNv12(videoEncoder: string): boolean {
  return (
    videoEncoder.endsWith('_amf') ||
    videoEncoder.endsWith('_nvenc') ||
    videoEncoder.endsWith('_qsv') ||
    videoEncoder.endsWith('_videotoolbox') ||
    videoEncoder.endsWith('_mf')
  );
}

async function buildFfmpegEncodeArgs(
  job: HeadlessExportJobVideo,
  videoEncoder: string,
  inputPixelFormat: 'rgba' | 'nv12' = 'rgba',
): Promise<string[]> {
  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  const includeAudio = job.includeAudio !== false;
  const premixPath = includeAudio
    ? (job as HeadlessExportJobVideo & { audioPremixPath?: string }).audioPremixPath
    : undefined;
  const hasPremix = Boolean(premixPath && existsSync(premixPath));
  const audioInputs = includeAudio ? (job.audioInputPaths ?? []) : [];
  const hasAudioScript =
    includeAudio && !hasPremix && Boolean(job.audioFilterScriptPath && audioInputs.length > 0);
  const hasAudio = includeAudio && (hasPremix || hasAudioScript);

  if (hasPremix && premixPath) {
    args.push('-i', premixPath);
  } else if (hasAudioScript) {
    for (const inp of audioInputs) {
      args.push('-i', inp);
    }
  }

  const videoInputIdx = hasPremix ? 1 : hasAudioScript ? audioInputs.length : 0;
  if (inputPixelFormat === 'nv12') {
    args.push(
      '-f',
      'rawvideo',
      '-pix_fmt',
      'nv12',
      '-color_range',
      'tv',
      '-colorspace',
      'bt709',
      '-s',
      `${job.width}x${job.height}`,
      '-r',
      String(job.fps),
      '-i',
      'pipe:0',
    );
  } else {
    args.push(
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-s',
      `${job.width}x${job.height}`,
      '-r',
      String(job.fps),
      '-i',
      'pipe:0',
    );
  }

  if (hasAudioScript && job.audioFilterScriptPath) {
    const flag = await resolveFilterComplexFileFlag(job.ffmpegPath);
    args.push(flag, job.audioFilterScriptPath);
  }

  args.push('-map', `${videoInputIdx}:v`);
  if (hasPremix) {
    args.push('-map', '0:a');
  } else if (hasAudioScript) {
    args.push('-map', job.audioOutputPad ?? '[aout]');
  }

  if (job.codec === 'prores') {
    args.push('-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le');
  } else if (job.codec === 'prores4444') {
    args.push('-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le');
  } else {
    args.push('-c:v', videoEncoder);
    if (inputPixelFormat === 'nv12' && job.codec !== 'vp8') {
      args.push('-pix_fmt', isHwPixFmtNv12(videoEncoder) ? 'nv12' : 'yuv420p');
      args.push(
        '-color_range',
        'tv',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
      );
    } else {
      args.push('-pix_fmt', 'yuv420p');
    }

    if (job.videoBitrate && job.videoBitrate > 0) {
      args.push('-b:v', String(Math.round(job.videoBitrate)));
    } else if (videoEncoder === 'libx264' || videoEncoder === 'libx265') {
      args.push('-preset', 'veryfast', '-crf', '18');
    } else if (videoEncoder === 'libvpx') {
      args.push('-b:v', '4000k');
    } else if (videoEncoder.endsWith('_amf')) {
      args.push('-quality', 'balanced', '-rc', 'vbr_peak', '-b:v', '8000k');
    } else if (videoEncoder.endsWith('_nvenc')) {
      args.push('-preset', 'p4', '-cq', '19');
    } else if (videoEncoder.endsWith('_videotoolbox')) {
      args.push('-b:v', '8000k');
    }
  }

  if (hasAudio) {
    const audioCodec = job.codec === 'vp8' ? 'libvorbis' : job.selectedAudioEncoder || 'aac';
    args.push('-c:a', audioCodec);
    args.push('-b:a', String(Math.round(job.audioBitrate ?? 192_000)));
  }

  if (job.codec !== 'vp8' && job.codec !== 'prores' && job.codec !== 'prores4444') {
    args.push('-movflags', '+faststart');
  }

  if (job.stripPrivacyMetadata !== false) {
    args.push(...FFMPEG_PRIVACY_STRIP_ARGS, '-metadata:s:v:0', 'handler_name=ZuorenJiandao2');
  }

  const totalFrames = Math.max(1, job.endFrameExclusive - job.startFrame);
  args.push('-frames:v', String(totalFrames));
  args.push(job.outputPath);
  return args;
}

function isFatalEnvironmentError(errOrText: unknown): boolean {
  if (!errOrText) return false;
  const code =
    typeof errOrText === 'object' && errOrText !== null
      ? (errOrText as { code?: unknown }).code
      : undefined;
  if (
    code === 'ENOENT' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EROFS' ||
    code === 'ENOSPC' ||
    code === 'ENOTDIR' ||
    code === 'EMFILE'
  ) {
    return true;
  }
  const msg = errOrText instanceof Error ? errOrText.message : String(errOrText);
  return (
    /\b(ENOENT|EACCES|EROFS|ENOSPC|ENOTDIR|EMFILE)\b/i.test(msg) ||
    /FATAL_ENV_ERROR|MISSING_SOURCE_MEDIA|MISSING_FFMPEG/i.test(msg) ||
    /No space left on device|Permission denied|Read-only file system|No such file or directory|找不到\s*ffmpeg/i.test(
      msg,
    )
  );
}

interface ActiveEncodeSession {
  encoderUsed: string;
  hwEncodeUsed: boolean;
  renderBackend: 'webgl2' | 'cpu-fallback';
  inputPixelFormat: 'rgba' | 'nv12';
  expectedFrameBytes: number;
  nextExpectedFrameIndex: number;
  writeChain: Promise<void>;
  ending: boolean;
  ffmpegProc: ChildProcess | null;
  ffmpegStderr: string;
  ffmpegExited: boolean;
  ffmpegExitCode: number | null;
  ffmpegExitPromise: Promise<number>;
  framesReceived: number;
  exportedFiles: ExportedFrameFileInfo[];
  streamFinishedPromise: Promise<void>;
  resolveStreamFinished: () => void;
  rejectStreamFinished: (err: Error) => void;
}

export async function runHeadlessExportMode(jobPath: string): Promise<number> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const resolvedJobPath = path.resolve(jobPath);
  const job = JSON.parse(await readFile(resolvedJobPath, 'utf8')) as HeadlessExportJob;
  const projectDoc = JSON.parse(await readFile(job.projectFilePath, 'utf8')) as ProjectDoc;
  const timeline = projectDoc.timelines[job.timelineId];
  if (!timeline) {
    throw new Error(`HeadlessExport: timeline "${job.timelineId}" not found.`);
  }

  const adapter = getPlatformAdapter();
  const ffmpegPath =
    job.kind === 'export' ? job.ffmpegPath : await adapter.findFfmpeg();
  const ffprobePath =
    job.kind === 'export' ? job.ffprobePath : await adapter.findFfprobe();

  const decodePool = new DualModeVideoDecodePool({
    mode: 'export',
    ffmpegPath,
    ffprobePath,
    hwDecode: job.kind === 'export' ? [...job.hwDecodeMethods] : undefined,
  });

  const dirs = resolveAppDirs();
  const pipeToken = '';
  const pipePort = 0;
  let activeSession: ActiveEncodeSession | null = null;
  let assetServer: LocalAssetServerHandle | null = null;
  let win: BrowserWindow | null = null;

  const cleanupPartialOutputs = async (): Promise<void> => {
    if (job.kind === 'export' && job.outputPath && existsSync(job.outputPath)) {
      await unlink(job.outputPath).catch(() => {});
    }
    const dirsToSweep = [
      path.dirname(job.resultPath),
      job.kind === 'export' ? path.dirname(job.outputPath) : job.outputDir,
    ];
    for (const dir of dirsToSweep) {
      if (!existsSync(dir)) continue;
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (
          name.startsWith('.tmp-') ||
          name.startsWith('.grid-') ||
          /\.tmp(?:-[^.]+)?\.[^.]+$/i.test(name) ||
          /\.tmp$/i.test(name)
        ) {
          await unlink(path.join(dir, name)).catch(() => {});
        }
      }
    }
  };

  const preflightEnvironment = async (): Promise<void> => {
    if (path.isAbsolute(ffmpegPath) && !existsSync(ffmpegPath)) {
      throw new Error(`FATAL_ENV_ERROR: MISSING_FFMPEG: FFmpeg 可执行文件不存在: ${ffmpegPath}`);
    }
    if (process.platform !== 'win32' && path.isAbsolute(ffmpegPath)) {
      await access(ffmpegPath, constants.X_OK).catch(() => {
        throw new Error(`FATAL_ENV_ERROR: EACCES: FFmpeg 无执行权限: ${ffmpegPath}`);
      });
    }
    const targetDir = job.kind === 'export' ? path.dirname(job.outputPath) : job.outputDir;
    await mkdir(targetDir, { recursive: true });
    await access(targetDir, constants.W_OK);

    const checkRangeStart = job.kind === 'export' ? job.startFrame : Math.min(...job.frames);
    const checkRangeEnd =
      job.kind === 'export' ? job.endFrameExclusive : Math.max(...job.frames) + 1;
    for (const item of Object.values(timeline.items)) {
      if (item.disabled === true) continue;
      const itemEnd = item.startFrame + item.durationInFrames;
      if (itemEnd <= checkRangeStart || item.startFrame >= checkRangeEnd) continue;
      if (
        (item.kind === 'video' ||
          item.kind === 'image' ||
          item.kind === 'gif' ||
          item.kind === 'svg' ||
          item.kind === 'audio') &&
        item.src &&
        !/^(https?:|data:|blob:|library:)/i.test(item.src) &&
        !item.src.startsWith('/assets/') &&
        !existsSync(item.src)
      ) {
        throw new Error(`FATAL_ENV_ERROR: MISSING_SOURCE_MEDIA: 源媒体文件不存在: ${item.src}`);
      }
    }
  };

  let lastProgressWriteMs = 0;
  let progressWriteInFlight = false;
  const writeProgress = async (
    frame: number,
    totalFrames: number,
    renderBackend: 'webgl2' | 'cpu-fallback',
  ) => {
    if (!job.progressPath || progressWriteInFlight) return;
    const now = Date.now();
    if (frame !== 1 && frame !== totalFrames && now - lastProgressWriteMs < 500) {
      return;
    }
    progressWriteInFlight = true;
    lastProgressWriteMs = now;
    const prog: HeadlessExportProgress = {
      jobId: job.jobId,
      frame,
      totalFrames,
      progress: totalFrames > 0 ? Math.min(1, frame / totalFrames) : 1,
      renderBackend,
      updatedAt: new Date().toISOString(),
    };
    try {
      await atomicWriteFile(job.progressPath, JSON.stringify(prog));
    } catch {
      // non-fatal progress write
    } finally {
      progressWriteInFlight = false;
    }
  };

  const expectedFrameBytes = job.width * job.height * 4;
  const totalJobFrames =
    job.kind === 'export'
      ? Math.max(1, job.endFrameExclusive - job.startFrame)
      : Math.max(1, job.frames.length);

  const startSession = async (
    useFallbackEncoder: boolean,
    renderBackend: 'webgl2' | 'cpu-fallback' =
      job.forceCpuRender || job.simulateGpuFailure ? 'cpu-fallback' : 'webgl2',
    pixelFormat: 'rgba' | 'nv12' = 'rgba',
  ): Promise<{ encoderUsed: string; hwEncodeUsed: boolean }> => {
    if (activeSession?.ffmpegProc) {
      killChild(activeSession.ffmpegProc);
    }

    let resolveStreamFinished!: () => void;
    let rejectStreamFinished!: (err: Error) => void;
    const streamFinishedPromise = new Promise<void>((resolve, reject) => {
      resolveStreamFinished = resolve;
      rejectStreamFinished = reject;
    });
    streamFinishedPromise.catch(() => {});

    if (job.kind === 'frames') {
      await mkdir(job.outputDir, { recursive: true });
      activeSession = {
        encoderUsed: job.imageFormat,
        hwEncodeUsed: false,
        renderBackend,
        inputPixelFormat: 'rgba',
        expectedFrameBytes: job.width * job.height * 4,
        nextExpectedFrameIndex: 0,
        writeChain: Promise.resolve(),
        ending: false,
        ffmpegProc: null,
        ffmpegStderr: '',
        ffmpegExited: false,
        ffmpegExitCode: 0,
        ffmpegExitPromise: Promise.resolve(0),
        framesReceived: 0,
        exportedFiles: [],
        streamFinishedPromise,
        resolveStreamFinished,
        rejectStreamFinished,
      };
      return { encoderUsed: job.imageFormat, hwEncodeUsed: false };
    }

    const effectivePixelFormat: 'rgba' | 'nv12' =
      pixelFormat === 'nv12' &&
      !job.transparentBackground &&
      job.codec !== 'prores' &&
      job.codec !== 'prores4444' &&
      job.codec !== 'vp8' &&
      job.width % 4 === 0 &&
      job.height % 2 === 0
        ? 'nv12'
        : 'rgba';
    const sessExpectedFrameBytes =
      effectivePixelFormat === 'nv12'
        ? Math.floor((job.width * job.height * 3) / 2)
        : job.width * job.height * 4;

    await mkdir(path.dirname(job.outputPath), { recursive: true });
    const encoderUsed = useFallbackEncoder ? job.fallbackVideoEncoder : job.selectedVideoEncoder;
    const hwEncodeUsed = encoderUsed !== job.fallbackVideoEncoder;
    const args = await buildFfmpegEncodeArgs(job, encoderUsed, effectivePixelFormat);

    const proc = spawn(job.ffmpegPath, args, {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    proc.stdin.on('error', () => {});

    const sess: ActiveEncodeSession = {
      encoderUsed,
      hwEncodeUsed,
      renderBackend,
      inputPixelFormat: effectivePixelFormat,
      expectedFrameBytes: sessExpectedFrameBytes,
      nextExpectedFrameIndex: job.startFrame,
      writeChain: Promise.resolve(),
      ending: false,
      ffmpegProc: proc,
      ffmpegStderr: '',
      ffmpegExited: false,
      ffmpegExitCode: null,
      ffmpegExitPromise: Promise.resolve(0),
      framesReceived: 0,
      exportedFiles: [],
      streamFinishedPromise,
      resolveStreamFinished,
      rejectStreamFinished,
    };

    proc.stderr.on('data', (c: Buffer) => {
      const txt = c.toString('utf8');
      if (sess.ffmpegStderr.length < 8192) sess.ffmpegStderr += txt;
    });

    sess.ffmpegExitPromise = new Promise<number>((resolve) => {
      proc.on('error', (err) => {
        sess.ffmpegExited = true;
        sess.ffmpegExitCode = 1;
        sess.ffmpegStderr += `\n${err.message}`;
        resolve(1);
      });
      proc.on('close', (code) => {
        sess.ffmpegExited = true;
        sess.ffmpegExitCode = code ?? 1;
        resolve(code ?? 1);
      });
    });

    activeSession = sess;
    return { encoderUsed, hwEncodeUsed };
  };

  const finalizeVideoSession = async (
    sess: ActiveEncodeSession,
    renderBackend: 'webgl2' | 'cpu-fallback',
    fallbackReason?: string,
    warmupInfo?: { warmupCompiledPrograms?: number; warmupWarnings?: readonly string[] },
  ): Promise<{ ok: true; result: HeadlessExportResult } | { ok: false; retryFallback: boolean; error: string }> => {
    const vJob = job as HeadlessExportJobVideo;
    try {
      await sess.streamFinishedPromise;
    } catch (err) {
      killChild(sess.ffmpegProc);
      const msg = err instanceof Error ? err.message : String(err);
      const isFatal = isFatalEnvironmentError(msg) || isFatalEnvironmentError(sess.ffmpegStderr);
      if (isFatal) {
        await cleanupPartialOutputs();
      }
      const canRetry = !isFatal && sess.encoderUsed !== vJob.fallbackVideoEncoder;
      return { ok: false, retryFallback: canRetry, error: msg };
    }

    const exitCode = await sess.ffmpegExitPromise;
    if (exitCode !== 0 || !existsSync(vJob.outputPath)) {
      const msg = `FFmpeg (${sess.encoderUsed}) 编码失败 (code=${exitCode}): ${sess.ffmpegStderr.slice(-800)}`;
      const isFatal = isFatalEnvironmentError(msg) || isFatalEnvironmentError(sess.ffmpegStderr);
      await cleanupPartialOutputs();
      const canRetry = !isFatal && sess.encoderUsed !== vJob.fallbackVideoEncoder;
      return { ok: false, retryFallback: canRetry, error: msg };
    }

    const st = await stat(vJob.outputPath);
    const probe = await probeMedia(vJob.outputPath, vJob.fps, vJob.ffprobePath).catch(() => undefined);
    const decodeStats = decodePool.getStats();
    const finishedAt = new Date().toISOString();
    const premixPath = (vJob as HeadlessExportJobVideo & { audioPremixPath?: string }).audioPremixPath;
    const hasAudioTrack =
      vJob.includeAudio !== false &&
      Boolean((premixPath && existsSync(premixPath)) || vJob.audioInputPaths?.length);
    const result: HeadlessExportResult = {
      ok: true,
      jobId: vJob.jobId,
      kind: 'export',
      renderBackend,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(warmupInfo?.warmupCompiledPrograms !== undefined
        ? { warmupCompiledPrograms: warmupInfo.warmupCompiledPrograms }
        : {}),
      ...(warmupInfo?.warmupWarnings && warmupInfo.warmupWarnings.length > 0
        ? { warmupWarnings: warmupInfo.warmupWarnings }
        : {}),
      startedAt,
      finishedAt,
      durationMs: Date.now() - startedMs,
      outputPath: vJob.outputPath,
      bytes: st.size,
      width: vJob.width,
      height: vJob.height,
      fps: vJob.fps,
      frameCount: sess.framesReceived,
      videoCodecUsed: sess.encoderUsed,
      audioCodecUsed: hasAudioTrack
        ? vJob.codec === 'vp8'
          ? 'libvorbis'
          : vJob.selectedAudioEncoder
        : undefined,
      hwEncodeUsed: sess.hwEncodeUsed,
      decodeMethodUsed: decodeStats.decodeMethodSummary,
      hwDecodeUsed: decodeStats.hwDecodeUsed,
      decodePixelFormat: decodeStats.decodePixelFormat,
      encodeInputPixelFormat: sess.inputPixelFormat,
      ...(probe ? { probe } : {}),
    };
    await atomicWriteFile(vJob.resultPath, JSON.stringify(result, null, 2));
    return { ok: true, result };
  };

  const finalizeFramesSession = async (
    sess: ActiveEncodeSession,
    renderBackend: 'webgl2' | 'cpu-fallback',
    fallbackReason?: string,
    warmupInfo?: { warmupCompiledPrograms?: number; warmupWarnings?: readonly string[] },
  ): Promise<HeadlessExportResult> => {
    const fJob = job as HeadlessExportJobFrames;
    await sess.streamFinishedPromise;
    const sorted = [...sess.exportedFiles].sort((a, b) => a.frame - b.frame);
    let gridPath: string | undefined;
    if (fJob.grid && fJob.gridPath && sorted.length >= 2) {
      gridPath = await generateContactSheet(ffmpegPath, sorted, fJob.gridPath);
    }
    const result: HeadlessExportResult = {
      ok: true,
      jobId: fJob.jobId,
      kind: 'frames',
      renderBackend,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(warmupInfo?.warmupCompiledPrograms !== undefined
        ? { warmupCompiledPrograms: warmupInfo.warmupCompiledPrograms }
        : {}),
      ...(warmupInfo?.warmupWarnings && warmupInfo.warmupWarnings.length > 0
        ? { warmupWarnings: warmupInfo.warmupWarnings }
        : {}),
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      outputDir: fJob.outputDir,
      files: sorted,
      ...(gridPath ? { gridPath } : {}),
    };
    await atomicWriteFile(fJob.resultPath, JSON.stringify(result, null, 2));
    return result;
  };

  // Pure-Node CPU fallback when BrowserWindow fails or crashes
  const runNodeCpuFallback = async (reason: string): Promise<HeadlessExportResult> => {
    const runner = createNodeCpuFallbackRunner();
    const fps = job.kind === 'export' ? job.fps : timeline.fps > 0 ? timeline.fps : 30;
    const compositor = runner.createCompositor(reason);
    const textures = runner.createTextureProvider(fps);
    await compositor.init(undefined);

    const runPass = async (useFallbackEncoder: boolean): Promise<HeadlessExportResult> => {
      await startSession(useFallbackEncoder, 'cpu-fallback', 'rgba');
      const sess = activeSession!;
      const rgbaBuf = new Uint8Array(expectedFrameBytes);

      if (job.kind === 'export') {
        const total = Math.max(1, job.endFrameExclusive - job.startFrame);
        try {
          const planOpts =
            job.transparentBackground || job.isolatedItemId
              ? {
                  ...(job.transparentBackground ? { transparentBackground: true } : {}),
                  ...(job.isolatedItemId ? { isolatedItemId: job.isolatedItemId } : {}),
                }
              : undefined;
          for (let f = job.startFrame; f < job.endFrameExclusive; f += 1) {
            const plan = runner.planFrame(projectDoc, job.timelineId, f, planOpts);
            const withAlpha =
              job.transparentBackground &&
              !(plan as { transparentBackground?: boolean }).transparentBackground
                ? ({ ...plan, transparentBackground: true } as typeof plan)
                : plan;
            // Scale plan to export dimensions if resolution override differs
            const scaledPlan =
              withAlpha.width === job.width && withAlpha.height === job.height
                ? withAlpha
                : { ...withAlpha, width: job.width, height: job.height };
            await compositor.renderFrame(scaledPlan, textures, decodePool);
            const activeAssets = new Set<string>();
            for (const l of scaledPlan.layers) {
              const aid = l.sourceAssetId ?? l.itemId;
              if (aid) activeAssets.add(aid);
            }
            for (const tr of scaledPlan.transitions) {
              const outAid = tr.outgoingLayer.sourceAssetId ?? tr.outgoingLayer.itemId;
              const inAid = tr.incomingLayer.sourceAssetId ?? tr.incomingLayer.itemId;
              if (outAid) activeAssets.add(outAid);
              if (inAid) activeAssets.add(inAid);
            }
            decodePool.releaseInactiveCursors(activeAssets);

            const pixels = compositor.readPixelsTopDown(rgbaBuf);
            const proc = sess.ffmpegProc!;
            if (!proc.stdin || proc.stdin.destroyed || sess.ffmpegExited) {
              throw new Error(`FFmpeg (${sess.encoderUsed}) exited early: ${sess.ffmpegStderr}`);
            }
            const ok = proc.stdin.write(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength));
            if (!ok && proc.stdin.writableNeedDrain && !sess.ffmpegExited) {
              await new Promise<void>((resolve) => {
                const onDone = () => {
                  cleanup();
                  resolve();
                };
                const cleanup = () => {
                  proc.stdin?.removeListener('drain', onDone);
                  proc.stdin?.removeListener('close', onDone);
                  proc.removeListener('close', onDone);
                };
                proc.stdin!.once('drain', onDone);
                proc.stdin!.once('close', onDone);
                proc.once('close', onDone);
              });
              if (sess.ffmpegExited) {
                throw new Error(`FFmpeg (${sess.encoderUsed}) exited during drain: ${sess.ffmpegStderr}`);
              }
            }
            sess.framesReceived += 1;
            await writeProgress(sess.framesReceived, total, 'cpu-fallback');
          }
          sess.ffmpegProc?.stdin?.end();
          sess.resolveStreamFinished();
          const fin = await finalizeVideoSession(sess, 'cpu-fallback', reason);
          if (!fin.ok) {
            if (fin.retryFallback && !useFallbackEncoder) {
              return runPass(true);
            }
            throw new Error(fin.error);
          }
          return fin.result;
        } catch (err) {
          killChild(sess.ffmpegProc);
          const isFatal =
            isFatalEnvironmentError(err) || isFatalEnvironmentError(sess.ffmpegStderr);
          if (isFatal) {
            await cleanupPartialOutputs();
            throw err;
          }
          if (!useFallbackEncoder && sess.encoderUsed !== job.fallbackVideoEncoder) {
            await cleanupPartialOutputs();
            return runPass(true);
          }
          await cleanupPartialOutputs();
          throw err;
        }
      } else {
        for (const frameIdx of job.frames) {
          const plan = runner.planFrame(projectDoc, job.timelineId, frameIdx);
          const scaledPlan =
            plan.width === job.width && plan.height === job.height
              ? plan
              : { ...plan, width: job.width, height: job.height };
          await compositor.renderFrame(scaledPlan, textures, decodePool);
          const pixels = compositor.readPixelsTopDown(rgbaBuf);
          const outFile = path.join(
            job.outputDir,
            `frame-${String(frameIdx).padStart(6, '0')}.${job.imageFormat}`,
          );
          const bytes = await encodeRawRgbaToImageFile(
            ffmpegPath,
            pixels,
            job.width,
            job.height,
            outFile,
            job.imageFormat,
            job.quality ?? 92,
          );
          const sec = Number((frameIdx / fps).toFixed(3));
          sess.exportedFiles.push({
            frame: frameIdx,
            seconds: sec,
            label: `${sec.toFixed(2)}s (f${frameIdx})`,
            path: outFile,
            bytes,
          });
          sess.framesReceived += 1;
        }
        sess.resolveStreamFinished();
        return finalizeFramesSession(sess, 'cpu-fallback', reason);
      }
    };

    try {
      return await runPass(false);
    } finally {
      compositor.dispose();
    }
  };

  try {
    const fontStore = getSharedImportedFontStore({ dataDir: job.dataDir });
    const importedFonts = await fontStore.listFonts();

    assetServer = await startLocalAssetServer({
      distDir: dirs.distDir,
      assetsDir: dirs.assetsDir,
      publicDir: dirs.publicDir,
      fontStore,
      getDecodePool: () => decodePool,
      getHeadlessDescriptor: () => ({
        job,
        projectDoc,
        pipePort,
        pipeToken,
      }),
    });

    sharedFontRegistry.registerImportedFonts(
      importedFonts.map((rec) => ({
        ...rec,
        filePath: path.join(fontStore.fontsDir, rec.storedFilename),
      })),
      assetServer.baseUrl,
      assetServer.token,
    );

    let resolveWorkerDone!: (res: HeadlessExportResult) => void;
    let rejectWorkerDone!: (err: Error) => void;
    const workerDonePromise = new Promise<HeadlessExportResult>((resolve, reject) => {
      resolveWorkerDone = resolve;
      rejectWorkerDone = reject;
    });

    let completedViaBrowser = false;

    ipcMain.handle('zrjd:headless-get-job', () => ({
      job,
      projectDoc,
      decodeBaseUrl: assetServer!.baseUrl,
      decodeToken: assetServer!.token,
      pipePort,
      pipeToken,
      importedFonts,
    }));

    ipcMain.handle(
      'zrjd:headless-start-stream',
      async (
        _ev,
        payload?: {
          useFallbackEncoder?: boolean;
          renderBackend?: 'webgl2' | 'cpu-fallback';
          pixelFormat?: 'rgba' | 'nv12';
        },
      ) => {
        const res = await startSession(
          Boolean(payload?.useFallbackEncoder),
          payload?.renderBackend,
          payload?.pixelFormat ?? 'rgba',
        );
        return { ok: true, ...res };
      },
    );

    const endActiveStream = () => {
      const sess = activeSession;
      if (sess && !sess.ending) {
        sess.ending = true;
        sess.writeChain = sess.writeChain
          .catch(() => {})
          .then(() => {
            if (sess.ffmpegProc?.stdin && !sess.ffmpegProc.stdin.destroyed) {
              sess.ffmpegProc.stdin.end();
            }
            sess.resolveStreamFinished();
          });
      }
    };

    ipcMain.handle(
      'zrjd:headless-write-frame',
      async (_ev, frameIndex: number, rgba: Uint8Array) => {
        const sess = activeSession;
        if (!sess) {
          throw new Error('No active encode session for incoming frame');
        }
        if (sess.ending) {
          throw new Error('Encode stream is already ending');
        }
        const buf = Buffer.isBuffer(rgba)
          ? rgba
          : Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
        if (buf.byteLength !== sess.expectedFrameBytes) {
          throw new Error(
            `Frame ${frameIndex} byte length mismatch: expected ${sess.expectedFrameBytes}, got ${buf.byteLength}`,
          );
        }

        const writeTask = sess.writeChain.then(async () => {
          if (job.kind === 'export') {
            if (frameIndex !== sess.nextExpectedFrameIndex) {
              throw new Error(
                `Out-of-order frame ${frameIndex}: expected ${sess.nextExpectedFrameIndex}`,
              );
            }
            sess.nextExpectedFrameIndex += 1;
            const proc = sess.ffmpegProc;
            if (!proc || !proc.stdin || proc.stdin.destroyed || sess.ffmpegExited) {
              throw new Error(
                `FFmpeg encoder exited early (${sess.ffmpegExitCode}): ${sess.ffmpegStderr.slice(-600)}`,
              );
            }
            const ok = proc.stdin.write(buf);
            sess.framesReceived += 1;
            if (!ok && proc.stdin.writableNeedDrain && !sess.ffmpegExited) {
              await new Promise<void>((resolve) => {
                const onDone = () => {
                  cleanup();
                  resolve();
                };
                const cleanup = () => {
                  proc.stdin?.removeListener('drain', onDone);
                  proc.stdin?.removeListener('close', onDone);
                  proc.removeListener('close', onDone);
                };
                proc.stdin!.once('drain', onDone);
                proc.stdin!.once('close', onDone);
                proc.once('close', onDone);
              });
            }
            void writeProgress(sess.framesReceived, totalJobFrames, sess.renderBackend);
            return;
          }

          const outFile = path.join(
            job.outputDir,
            `frame-${String(frameIndex).padStart(6, '0')}.${job.imageFormat}`,
          );
          const bytes = await encodeRawRgbaToImageFile(
            ffmpegPath,
            buf,
            job.width,
            job.height,
            outFile,
            job.imageFormat,
            job.quality ?? 92,
          );
          const fps = timeline.fps > 0 ? timeline.fps : 30;
          const sec = Number((frameIndex / fps).toFixed(3));
          sess.exportedFiles.push({
            frame: frameIndex,
            seconds: sec,
            label: `${sec.toFixed(2)}s (f${frameIndex})`,
            path: outFile,
            bytes,
          });
          sess.framesReceived += 1;
        });

        sess.writeChain = writeTask.catch(() => {});
        return writeTask;
      },
    );

    ipcMain.handle('zrjd:headless-end-stream', async () => {
      endActiveStream();
      if (activeSession) {
        await activeSession.writeChain.catch(() => {});
      }
    });

    ipcMain.handle(
      'zrjd:headless-finish-stream',
      async (
        _ev,
        payload?: {
          renderBackend?: 'webgl2' | 'cpu-fallback';
          fallbackReason?: string;
          warmupCompiledPrograms?: number;
          warmupWarnings?: readonly string[];
        },
      ) => {
        endActiveStream();
        const sess = activeSession;
        if (!sess) {
          return { ok: false, retryFallback: false, error: 'No active encode session' };
        }
        const backend = payload?.renderBackend ?? 'webgl2';
        const reason = payload?.fallbackReason;
        const warmupInfo = {
          warmupCompiledPrograms: payload?.warmupCompiledPrograms,
          warmupWarnings: payload?.warmupWarnings,
        };
        if (job.kind === 'export') {
          const fin = await finalizeVideoSession(sess, backend, reason, warmupInfo);
          if (fin.ok) {
            completedViaBrowser = true;
            resolveWorkerDone(fin.result);
          }
          return fin;
        }
        const framesRes = await finalizeFramesSession(sess, backend, reason, warmupInfo);
        completedViaBrowser = true;
        resolveWorkerDone(framesRes);
        return { ok: true, result: framesRes };
      },
    );

    ipcMain.handle('zrjd:headless-report-error', (_ev, payload?: { error?: string }) => {
      if (!completedViaBrowser) {
        rejectWorkerDone(new Error(payload?.error ?? 'Renderer headless export error'));
      }
      return { ok: true };
    });

    await preflightEnvironment();

    await app.whenReady();

    try {
      win = new BrowserWindow({
        show: false,
        width: Math.max(320, Math.min(1920, job.width)),
        height: Math.max(240, Math.min(1080, job.height)),
        backgroundColor: '#000000',
        webPreferences: {
          preload: dirs.preloadPath,
          backgroundThrottling: false,
          contextIsolation: true,
          sandbox: false,
        },
      });

      win.webContents.on('render-process-gone', (_ev, details) => {
        if (!completedViaBrowser) {
          rejectWorkerDone(new Error(`BrowserWindow crashed (${details.reason})`));
        }
      });

      win.on('closed', () => {
        win = null;
        if (!completedViaBrowser) {
          rejectWorkerDone(new Error('BrowserWindow closed before export completion'));
        }
      });

      const workerUrl = `${assetServer.baseUrl}/?headlessExport=1&token=${encodeURIComponent(assetServer.token)}`;
      await win.loadURL(workerUrl);

      await workerDonePromise;
      return 0;
    } catch (browserErr) {
      if (completedViaBrowser) return 0;
      const sessRef = activeSession as ActiveEncodeSession | null;
      if (
        isFatalEnvironmentError(browserErr) ||
        (sessRef && isFatalEnvironmentError(sessRef.ffmpegStderr))
      ) {
        if (sessRef?.ffmpegProc) killChild(sessRef.ffmpegProc);
        await cleanupPartialOutputs();
        const msg = browserErr instanceof Error ? browserErr.message : String(browserErr);
        const failResult: HeadlessExportResult = {
          ok: false,
          jobId: job.jobId,
          kind: job.kind,
          renderBackend: sessRef?.renderBackend ?? 'webgl2',
          error: msg,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedMs,
        };
        await atomicWriteFile(job.resultPath, JSON.stringify(failResult, null, 2)).catch(() => {});
        return 1;
      }

      const reason = `browser-window-fallback: ${
        browserErr instanceof Error ? browserErr.message : String(browserErr)
      }`;
      try {
        await runNodeCpuFallback(reason);
        return 0;
      } catch (cpuErr) {
        await cleanupPartialOutputs();
        const msg = cpuErr instanceof Error ? cpuErr.message : String(cpuErr);
        const failResult: HeadlessExportResult = {
          ok: false,
          jobId: job.jobId,
          kind: job.kind,
          renderBackend: 'cpu-fallback',
          fallbackReason: reason,
          error: msg,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedMs,
        };
        await atomicWriteFile(job.resultPath, JSON.stringify(failResult, null, 2)).catch(() => {});
        return 1;
      }
    }
  } catch (fatalErr) {
    await cleanupPartialOutputs();
    const msg = fatalErr instanceof Error ? fatalErr.message : String(fatalErr);
    const failResult: HeadlessExportResult = {
      ok: false,
      jobId: job.jobId,
      kind: job.kind,
      renderBackend: 'webgl2',
      error: msg,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
    };
    await atomicWriteFile(job.resultPath, JSON.stringify(failResult, null, 2)).catch(() => {});
    return 1;
  } finally {
    const sessCleanup = activeSession as ActiveEncodeSession | null;
    if (sessCleanup?.ffmpegProc) {
      killChild(sessCleanup.ffmpegProc);
    }
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
    await decodePool.dispose().catch(() => {});
    if (assetServer) {
      assetServer.closeAllConnections();
      await assetServer.close().catch(() => {});
    }
  }
}
