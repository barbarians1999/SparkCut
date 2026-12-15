import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, statfs, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import os from 'node:os';
import path from 'node:path';
import {
  FFMPEG_PRIVACY_STRIP_ARGS,
} from '../core/contracts';
import {
  atomicWriteFile,
  getMetadataIndex,
  getProjectCacheDir,
  readProject,
  resolveDataRoot,
  saveProject,
} from '../core/projectStore';
import { timelineDurationFrames, timelineTrackIds } from '../core/schema';
import type { MediaAsset, MediaAssetKind, ProjectDoc, TimelineDoc } from '../core/types';
import {
  buildFfmpegAudioFilterScript,
  mixAudioToFile,
  planAudioMix,
  resolveFilterComplexFileFlag,
  type AudioMixPlan,
} from '../media/AudioMixPlanner';
import { probeMedia, type MediaProbeResult } from '../media/ffprobe';
import { getPlatformAdapter, probeHwPolicy } from '../platform/index';
import type { HwDecodeMethod } from '../platform/types';
import { exportTimelineToFcpxml, type FcpxmlExportResult } from '../export/fcpxml';
import {
  detectJianyingDraftRoots,
  exportTimelineToJianyingDraft,
  type JianyingDraftExportResult,
  type JianyingDraftRootInfo,
} from '../export/jianyingDraft';
import { exportSubtitlesFromTimeline, type SubtitleExportResult } from '../export/subtitleExport';

export type ExportFormat = 'video' | 'audio';
export type ExportHistoryFormat = ExportFormat | 'subtitle' | 'fcpxml' | 'jianying';
export type ExportVideoCodec = 'h264' | 'hevc' | 'vp8' | 'prores' | 'prores4444';
export type ExportAudioCodec = 'mp3' | 'wav';
export type ExportCodec = ExportVideoCodec | ExportAudioCodec;
export type ExportHistoryCodec = ExportCodec | 'srt' | 'txt' | 'fcpxml' | 'jianying';
export type ExportResolution = '480p' | '720p' | '1080p' | '4k' | '2160p';
export type ExportHwPolicy = 'auto' | 'off';

/**
 * Frozen Headless Export Job JSON contract shared between M5 (HeadlessExportRunner)
 * and M4 (`electron/main.ts --headless-export --job <jobPath>`).
 * Zero export feature whitelist: every clip/effect renders through UnifiedCompositor.
 */
export interface HeadlessExportJobBase {
  readonly schemaVersion: '2.0.0';
  readonly jobId: string;
  readonly kind: 'export' | 'frames';
  readonly projectId: string;
  readonly projectFilePath: string;
  readonly timelineId: string;
  readonly dataDir: string;
  readonly resultPath: string;
  readonly progressPath?: string;
  readonly forceCpuRender?: boolean;
  readonly simulateGpuFailure?: boolean;
  readonly simulateGpuLayerFailureKinds?: readonly string[];
  readonly simulateGpuFrameFailureRange?: { readonly startFrame: number; readonly endFrame: number };
  readonly createdAt: string;
}

export interface HeadlessExportJobVideo extends HeadlessExportJobBase {
  readonly kind: 'export';
  readonly outputPath: string;
  readonly format: ExportFormat;
  readonly codec: ExportCodec;
  readonly hwPolicy: ExportHwPolicy;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly videoBitrate?: number;
  readonly audioBitrate?: number;
  readonly ffmpegPath: string;
  readonly ffprobePath: string;
  readonly selectedVideoEncoder: string;
  readonly fallbackVideoEncoder: string;
  readonly selectedAudioEncoder: string;
  readonly hwDecodeMethods: readonly HwDecodeMethod[];
  readonly audioMixPlan?: AudioMixPlan;
  readonly audioFilterScriptPath?: string;
  readonly audioInputPaths?: readonly string[];
  readonly audioOutputPad?: string;
  readonly audioPremixPath?: string;
  readonly transparentBackground?: boolean;
  readonly isolatedItemId?: string;
  readonly stripPrivacyMetadata?: boolean;
  readonly includeAudio?: boolean;
}

export interface HeadlessExportJobFrames extends HeadlessExportJobBase {
  readonly kind: 'frames';
  readonly frames: readonly number[];
  readonly outputDir: string;
  readonly imageFormat: 'png' | 'jpg';
  readonly fullResolution: boolean;
  readonly width: number;
  readonly height: number;
  readonly grid?: boolean;
  readonly gridPath?: string;
  readonly quality?: number;
}

export type HeadlessExportJob = HeadlessExportJobVideo | HeadlessExportJobFrames;

export interface HeadlessExportProgress {
  readonly jobId: string;
  readonly frame: number;
  readonly totalFrames: number;
  readonly progress: number;
  readonly renderBackend?: 'webgl2' | 'cpu-fallback';
  readonly updatedAt: string;
}

export interface ExportedFrameFileInfo {
  readonly frame: number;
  readonly seconds: number;
  readonly label: string;
  readonly path: string;
  readonly bytes: number;
}

export interface HeadlessExportResult {
  readonly ok: boolean;
  readonly jobId: string;
  readonly kind: 'export' | 'frames';
  readonly renderBackend: 'webgl2' | 'cpu-fallback';
  readonly fallbackReason?: string;
  readonly warmupCompiledPrograms?: number;
  readonly warmupWarnings?: readonly string[];
  readonly error?: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  // For kind === 'export'
  readonly outputPath?: string;
  readonly bytes?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly frameCount?: number;
  readonly videoCodecUsed?: string;
  readonly audioCodecUsed?: string;
  readonly hwEncodeUsed?: boolean;
  readonly decodeMethodUsed?: string;
  readonly hwDecodeUsed?: boolean;
  readonly decodePixelFormat?: 'rgba' | 'nv12';
  readonly encodeInputPixelFormat?: 'rgba' | 'nv12';
  readonly probe?: MediaProbeResult;
  readonly mediaPoolAssetId?: string;
  readonly mediaPoolStatus?: 'added' | 'duplicate';
  readonly mediaPoolAsset?: MediaAsset;
  // For kind === 'frames'
  readonly outputDir?: string;
  readonly files?: readonly ExportedFrameFileInfo[];
  readonly gridPath?: string;
}

export type ExportStage = 'video-encode' | 'audio-mix' | 'mux-qc';

export interface ExportProgressEvent {
  readonly renderId: string;
  readonly projectId: string;
  readonly timelineId: string;
  readonly status: ExportJobRecord['status'];
  readonly stage: ExportStage;
  readonly stageIndex: 1 | 2 | 3;
  readonly progress: number;
  readonly currentFrame: number;
  readonly totalFrames: number;
  readonly etaTextZh: string;
  readonly renderBackend?: 'webgl2' | 'cpu-fallback';
  readonly fallbackReason?: string;
  readonly outputPath?: string;
  readonly bytes?: number;
  readonly error?: string;
  readonly createdAt?: string;
  readonly updatedAt: string;
}

export interface ExportPreflightParams {
  readonly projectId?: string;
  readonly projectDoc?: ProjectDoc;
  readonly timelineId?: string;
  readonly format?: ExportFormat;
  readonly codec?: ExportCodec;
  readonly resolution?: ExportResolution;
  readonly fps?: number;
  readonly hw?: ExportHwPolicy;
  readonly outputPath?: string;
  readonly videoBitrate?: number;
}

export interface ExportPreflightEstimate {
  readonly estimatedSeconds: number;
  readonly estimatedDurationTextZh: string;
  readonly timelineDurationSec: number;
  readonly estimatedSizeBytes: number;
  readonly estimatedSizeTextZh: string;
  readonly freeDiskBytes?: number;
  readonly freeDiskTextZh?: string;
  readonly diskSpaceOk: boolean;
  readonly summaryTextZh: string;
  readonly warningsZh: string[];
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

export interface ExportJobRecord {
  readonly renderId: string;
  readonly projectId: string;
  readonly timelineId: string;
  readonly format: ExportHistoryFormat;
  readonly codec: ExportHistoryCodec;
  readonly status: 'queued' | 'rendering' | 'completed' | 'failed' | 'cancelled';
  readonly stage?: ExportStage;
  readonly stageIndex?: 1 | 2 | 3;
  readonly etaTextZh?: string;
  readonly progress: number;
  readonly currentFrame: number;
  readonly totalFrames: number;
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly outputPath: string;
  readonly renderBackend?: 'webgl2' | 'cpu-fallback';
  readonly fallbackReason?: string;
  readonly videoCodecUsed?: string;
  readonly hwEncodeUsed?: boolean;
  readonly bytes?: number;
  readonly durationMs?: number;
  readonly transparentBackground?: boolean;
  readonly stripPrivacyMetadata?: boolean;
  readonly error?: string;
  readonly createdAt: string;
  readonly finishedAt?: string;
  readonly saveToMediaPool?: boolean;
  readonly mediaPoolAssetId?: string;
  readonly mediaPoolStatus?: 'added' | 'duplicate';
}

export interface SubmitExportParams {
  readonly projectId: string;
  readonly projectDoc?: ProjectDoc;
  readonly timelineId?: string;
  readonly format?: ExportFormat;
  readonly codec?: ExportCodec;
  readonly hw?: ExportHwPolicy;
  readonly forceCpu?: boolean;
  readonly simulateGpuFailure?: boolean;
  readonly simulateGpuLayerFailureKinds?: readonly string[];
  readonly simulateGpuFrameFailureRange?: { readonly startFrame: number; readonly endFrame: number };
  readonly resolution?: ExportResolution;
  readonly fps?: number;
  readonly videoBitrate?: number;
  readonly audioBitrate?: number;
  readonly outputPath?: string;
  readonly name?: string;
  readonly startFrame?: number;
  readonly endFrameExclusive?: number;
  readonly startSeconds?: number;
  readonly endSeconds?: number;
  readonly saveToMediaPool?: boolean;
  readonly transparentBackground?: boolean;
  readonly isolatedItemId?: string;
  readonly stripPrivacyMetadata?: boolean;
  readonly includeAudio?: boolean;
  readonly dataDir?: string;
  readonly timeoutMs?: number;
}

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

function parseSimulatedLayerFailureKinds(
  raw?: readonly string[] | string,
): string[] | undefined {
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const cleaned = parts.map((s) => String(s).trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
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
        const exitCode = typeof (err as { code?: unknown } | null)?.code === 'number'
          ? ((err as { code: number }).code)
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

function resolveAppRoot(): string {
  const candidates = [
    process.env.ZRJD_APP_ROOT?.trim(),
    process.cwd(),
    path.resolve(import.meta.dirname ?? process.cwd(), '../..'),
  ].filter((v): v is string => Boolean(v));
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return process.cwd();
}

export function isPackagedElectronBinary(binPath: string): boolean {
  const base = path.basename(binPath).toLowerCase();
  return base !== 'electron' && base !== 'electron.exe' && base !== 'electron.cmd';
}

export function findElectronBinary(appRoot = resolveAppRoot()): string {
  const envPath = process.env.ZRJD_ELECTRON_PATH?.trim();
  if (envPath && existsSync(envPath)) return envPath;

  if (process.versions.electron && existsSync(process.execPath)) {
    return process.execPath;
  }

  const cliDir = import.meta.dirname ?? process.cwd();
  const adjacentPackagedCandidates: string[] = [];
  const installedPackagedCandidates: string[] = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
    adjacentPackagedCandidates.push(
      path.resolve(cliDir, '..', '..', 'SparkCut.exe'),
      path.resolve(cliDir, '..', '..', 'ZuorenJiandao2.exe'),
    );
    installedPackagedCandidates.push(
      path.join(localAppData, 'Programs', '星火剪', 'SparkCut.exe'),
      path.join(localAppData, 'Programs', 'SparkCut', 'SparkCut.exe'),
      path.join(programFiles, '星火剪', 'SparkCut.exe'),
      path.join(programFiles, 'SparkCut', 'SparkCut.exe'),
      path.join(localAppData, 'Programs', '左人剪刀 2.0', 'ZuorenJiandao2.exe'),
      path.join(localAppData, 'Programs', 'ZuorenJiandao 2.0', 'ZuorenJiandao2.exe'),
      path.join(programFiles, '左人剪刀 2.0', 'ZuorenJiandao2.exe'),
    );
  } else if (process.platform === 'darwin') {
    adjacentPackagedCandidates.push(
      path.resolve(cliDir, '..', '..', 'MacOS', 'SparkCut'),
      path.resolve(cliDir, '..', '..', 'MacOS', 'ZuorenJiandao 2.0'),
    );
    installedPackagedCandidates.push(
      '/Applications/SparkCut.app/Contents/MacOS/SparkCut',
      '/Applications/ZuorenJiandao 2.0.app/Contents/MacOS/ZuorenJiandao 2.0',
    );
  } else if (process.platform === 'linux') {
    const appImage = process.env.APPIMAGE?.trim();
    if (appImage) adjacentPackagedCandidates.push(appImage);
    adjacentPackagedCandidates.push(
      path.resolve(cliDir, '..', '..', 'SparkCut'),
      path.resolve(cliDir, '..', '..', 'zuoren-jiandao-2'),
      path.resolve(cliDir, '..', '..', 'ZuorenJiandao2'),
      path.resolve(cliDir, '..', '..', 'ZuorenJiandao 2.0'),
    );
    installedPackagedCandidates.push(
      '/opt/SparkCut/sparkcut',
      '/opt/SparkCut/zuoren-jiandao-2',
      path.join(os.homedir(), 'Applications', 'SparkCut.AppImage'),
      '/opt/ZuorenJiandao2/zuoren-jiandao-2',
      '/opt/ZuorenJiandao 2.0/zuoren-jiandao-2',
      '/usr/local/bin/zuoren-jiandao-2',
      '/usr/bin/zuoren-jiandao-2',
      path.join(os.homedir(), '.local', 'bin', 'zuoren-jiandao-2'),
      path.join(os.homedir(), 'Applications', 'ZuorenJiandao2.AppImage'),
      path.join(os.homedir(), 'Applications', 'ZuorenJiandao-2.AppImage'),
    );
  }

  for (const c of adjacentPackagedCandidates) {
    if (existsSync(c)) return c;
  }

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    candidates.push(
      path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe'),
      path.join(appRoot, 'node_modules', '.bin', 'electron.cmd'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      path.join(appRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'),
      path.join(appRoot, 'node_modules', '.bin', 'electron'),
    );
  } else {
    candidates.push(
      path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron'),
      path.join(appRoot, 'node_modules', '.bin', 'electron'),
    );
  }

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }

  for (const c of installedPackagedCandidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    `未找到 Electron 可执行文件（已检查 ${[...adjacentPackagedCandidates, ...candidates, ...installedPackagedCandidates].join(', ')}）。请确认已在工程目录运行 npm install 或设置 ZRJD_ELECTRON_PATH。`,
  );
}

export function findElectronMainEntry(appRoot = resolveAppRoot()): string {
  const envMain = process.env.ZRJD_MAIN_ENTRY?.trim();
  if (envMain && existsSync(envMain)) return envMain;

  const candidates = [
    path.join(appRoot, 'dist-electron', 'main.mjs'),
    path.join(appRoot, 'dist-electron', 'main.js'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    `未找到 Electron 主进程构建产物 (${candidates[0]})。请先执行 npm run build:electron。`,
  );
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try {
      child.kill('SIGTERM');
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500).unref?.();
    } catch {
      // ignore
    }
  }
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
    const fromS = typeof opts.fromSeconds === 'number' && Number.isFinite(opts.fromSeconds) ? opts.fromSeconds : null;
    const toS = typeof opts.toSeconds === 'number' && Number.isFinite(opts.toSeconds) ? opts.toSeconds : null;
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

function resolveScaledDimensions(
  srcW: number,
  srcH: number,
  resolution?: ExportResolution,
  scaleRatio = 1,
): { width: number; height: number } {
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  if (!resolution) {
    return { width: even(srcW * scaleRatio), height: even(srcH * scaleRatio) };
  }
  const targetShort =
    resolution === '480p'
      ? 480
      : resolution === '720p'
        ? 720
        : resolution === '4k' || resolution === '2160p'
          ? 2160
          : 1080;
  const shortSide = Math.min(srcW, srcH);
  if (shortSide <= 0) return { width: 1920, height: 1080 };
  const factor = (targetShort / shortSide) * scaleRatio;
  return { width: even(srcW * factor), height: even(srcH * factor) };
}

function formatEtaTextZh(remainingSec: number): string {
  if (!Number.isFinite(remainingSec) || remainingSec <= 0) return '即将完成';
  const s = Math.ceil(remainingSec);
  if (s < 60) return `预计剩余约 ${String(s).padStart(2, '0')} 秒`;
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  if (mins < 60) return `预计剩余约 ${mins} 分 ${String(secs).padStart(2, '0')} 秒`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `预计剩余约 ${hrs} 小时 ${String(remMins).padStart(2, '0')} 分钟`;
}

function formatByteSizeZh(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function resolveFreeDiskBytes(targetPath: string): Promise<number | undefined> {
  let probePath = path.resolve(targetPath);
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(probePath)) {
      try {
        const st = await statfs(probePath);
        const avail = Number(st.bavail) * Number(st.bsize);
        if (Number.isFinite(avail) && avail >= 0) return avail;
      } catch {
        return undefined;
      }
      break;
    }
    const parent = path.dirname(probePath);
    if (parent === probePath) break;
    probePath = parent;
  }
  return undefined;
}

async function generateContactSheetWithFfmpeg(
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

export class HeadlessExportRunner {
  private readonly dataDir: string;
  private readonly jobs = new Map<string, ExportJobRecord>();
  private readonly activeProcs = new Map<string, ChildProcess>();
  private readonly cancelledJobIds = new Set<string>();
  private readonly progressListeners = new Set<(event: ExportProgressEvent) => void>();

  constructor(dataDir?: string) {
    this.dataDir = resolveDataRoot(dataDir);
  }

  onProgress(listener: (event: ExportProgressEvent) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  private emitProgress(
    record: ExportJobRecord,
    override?: Partial<Pick<ExportProgressEvent, 'stage' | 'stageIndex' | 'etaTextZh'>>,
  ): ExportJobRecord {
    const stage: ExportStage = override?.stage ?? record.stage ?? 'video-encode';
    const stageIndex: 1 | 2 | 3 =
      override?.stageIndex ?? record.stageIndex ?? (stage === 'audio-mix' ? 2 : stage === 'mux-qc' ? 3 : 1);
    const etaTextZh = override?.etaTextZh ?? record.etaTextZh ?? '正在处理中…';
    const nextRecord: ExportJobRecord = {
      ...record,
      stage,
      stageIndex,
      etaTextZh,
    };
    this.jobs.set(record.renderId, nextRecord);
    const event: ExportProgressEvent = {
      renderId: nextRecord.renderId,
      projectId: nextRecord.projectId,
      timelineId: nextRecord.timelineId,
      status: nextRecord.status,
      stage,
      stageIndex,
      progress: nextRecord.progress,
      currentFrame: nextRecord.currentFrame,
      totalFrames: nextRecord.totalFrames,
      etaTextZh,
      ...(nextRecord.renderBackend ? { renderBackend: nextRecord.renderBackend } : {}),
      ...(nextRecord.fallbackReason ? { fallbackReason: nextRecord.fallbackReason } : {}),
      ...(nextRecord.outputPath ? { outputPath: nextRecord.outputPath } : {}),
      ...(typeof nextRecord.bytes === 'number' ? { bytes: nextRecord.bytes } : {}),
      ...(nextRecord.error ? { error: nextRecord.error } : {}),
      createdAt: nextRecord.createdAt,
      updatedAt: new Date().toISOString(),
    };
    for (const cb of this.progressListeners) {
      try {
        cb(event);
      } catch {
        // ignore listener failure
      }
    }
    return nextRecord;
  }

  getActiveExportJobs(projectId?: string): ExportJobRecord[] {
    return [...this.jobs.values()]
      .filter((j) => {
        if (projectId && j.projectId !== projectId) return false;
        return j.status === 'queued' || j.status === 'rendering';
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async cancelRenderJob(
    renderId: string,
  ): Promise<{ ok: boolean; status?: string; message?: string }> {
    const id = renderId.trim();
    if (!id) return { ok: false, message: '缺少任务编号' };
    const rec = this.jobs.get(id);
    if (!rec) {
      return { ok: false, message: '找不到导出任务' };
    }
    if (rec.status !== 'queued' && rec.status !== 'rendering') {
      return { ok: false, status: rec.status, message: '该导出任务已结束' };
    }
    this.cancelledJobIds.add(id);
    const child = this.activeProcs.get(id);
    if (child) {
      this.activeProcs.delete(id);
      killProcessTree(child);
    }
    const cancelledRec: ExportJobRecord = {
      ...rec,
      status: 'cancelled',
      etaTextZh: '已取消导出',
      error: '已由用户取消导出',
      finishedAt: new Date().toISOString(),
    };
    this.emitProgress(cancelledRec);
    await this.saveHistoryRecord(cancelledRec);
    return { ok: true, status: 'cancelled' };
  }

  async estimateExportPreflight(params: ExportPreflightParams): Promise<ExportPreflightEstimate> {
    let doc = params.projectDoc;
    if (!doc && params.projectId) {
      try {
        doc = await readProject(params.projectId, this.dataDir);
      } catch {
        doc = undefined;
      }
    }
    const timelineId = params.timelineId ?? doc?.activeTimelineId;
    const timeline = doc && timelineId ? doc.timelines[timelineId] : undefined;
    const fps = params.fps && params.fps > 0 ? params.fps : timeline?.fps ?? 30;
    const totalFrames = timeline ? Math.max(1, timelineDurationFrames(timeline)) : 1;
    const timelineDurationSec = totalFrames / Math.max(1, fps);

    const format: ExportFormat =
      params.format ?? (params.codec === 'mp3' || params.codec === 'wav' ? 'audio' : 'video');
    const codec: ExportCodec = params.codec ?? (format === 'audio' ? 'mp3' : 'h264');
    const { width, height } = resolveScaledDimensions(
      timeline?.width ?? 1920,
      timeline?.height ?? 1080,
      params.resolution,
      1,
    );

    const items = timeline ? Object.values(timeline.items) : [];
    const clipCount = items.length;
    let fxCount = 0;
    let has25dOrCamera = false;
    for (const it of items) {
      if (it.effects?.length) fxCount += it.effects.length;
      if (it.kind === 'camera') has25dOrCamera = true;
      const t = it.transform as Record<string, unknown> | undefined;
      if (t && (t.perspective || t.rotateX || t.rotateY || t.skewX || t.skewY)) {
        has25dOrCamera = true;
      }
    }

    const hwPolicy = await probeHwPolicy().catch(() => null);
    const useHw =
      format === 'video' &&
      params.hw !== 'off' &&
      codec !== 'prores' &&
      codec !== 'prores4444' &&
      codec !== 'vp8' &&
      Boolean(hwPolicy && hwPolicy.hwEncodeH264 !== 'libx264');

    let estimatedSeconds: number;
    if (format === 'audio') {
      estimatedSeconds = Math.max(2, Math.round(timelineDurationSec * 0.08 + clipCount * 0.15));
    } else {
      const pixelFactor = (width * height) / (1920 * 1080);
      const complexityFactor =
        1 + Math.min(1.5, fxCount * 0.06 + (has25dOrCamera ? 0.35 : 0) + Math.max(0, clipCount - 10) * 0.01);
      const codecFactor =
        codec === 'prores' || codec === 'prores4444'
          ? 0.9
          : codec === 'hevc'
            ? 1.25
            : codec === 'vp8'
              ? 1.4
              : 1.0;
      const hwSpeedup = useHw ? 0.55 : 1.0;
      estimatedSeconds = Math.max(
        3,
        Math.round(timelineDurationSec * 0.45 * Math.max(0.45, pixelFactor) * complexityFactor * codecFactor * hwSpeedup + 2),
      );
    }

    const defaultBps =
      format === 'audio'
        ? codec === 'wav'
          ? 1_536_000
          : 192_000
        : codec === 'prores4444'
          ? 180_000_000
          : codec === 'prores'
            ? 120_000_000
            : (params.videoBitrate ??
              (params.resolution === '4k' || params.resolution === '2160p'
                ? 35_000_000
                : params.resolution === '720p'
                  ? 8_000_000
                  : params.resolution === '480p'
                    ? 4_000_000
                    : 14_000_000));
    const estimatedSizeBytes = Math.max(
      64 * 1024,
      Math.round((defaultBps / 8) * Math.max(0.5, timelineDurationSec) * 1.08),
    );

    const targetDir = params.outputPath?.trim()
      ? path.dirname(path.resolve(params.outputPath.trim()))
      : this.getExportsRoot();
    const freeDiskBytes = await resolveFreeDiskBytes(targetDir);
    const requiredBytes = estimatedSizeBytes * 1.25 + 64 * 1024 * 1024;
    const diskSpaceOk = freeDiskBytes === undefined ? true : freeDiskBytes >= requiredBytes;

    const warningsZh: string[] = [];
    if (!diskSpaceOk && freeDiskBytes !== undefined) {
      warningsZh.push(
        `目标磁盘可用空间偏紧（剩余 ${formatByteSizeZh(freeDiskBytes)}，建议至少保留 ${formatByteSizeZh(requiredBytes)}）。`,
      );
    }
    if (timelineDurationSec >= 600) {
      warningsZh.push('当前时间轴超过 10 分钟，导出期间请保持电脑接通电源且不要休眠。');
    }

    const estimatedDurationTextZh =
      estimatedSeconds < 60
        ? `约 ${estimatedSeconds} 秒`
        : `约 ${Math.floor(estimatedSeconds / 60)} 分 ${estimatedSeconds % 60} 秒`;
    const estimatedSizeTextZh = `约 ${formatByteSizeZh(estimatedSizeBytes)}`;
    const freeDiskTextZh = freeDiskBytes !== undefined ? formatByteSizeZh(freeDiskBytes) : undefined;
    const summaryTextZh = freeDiskTextZh
      ? `预计耗时 ${estimatedDurationTextZh} · 预计成片 ${estimatedSizeTextZh} · 目标磁盘剩余 ${freeDiskTextZh}`
      : `预计耗时 ${estimatedDurationTextZh} · 预计成片 ${estimatedSizeTextZh}`;

    return {
      estimatedSeconds,
      estimatedDurationTextZh,
      timelineDurationSec,
      estimatedSizeBytes,
      estimatedSizeTextZh,
      ...(freeDiskBytes !== undefined ? { freeDiskBytes, freeDiskTextZh } : {}),
      diskSpaceOk,
      summaryTextZh,
      warningsZh,
    };
  }

  private getExportsRoot(): string {
    return path.join(this.dataDir, 'exports');
  }

  private getHistoryPath(): string {
    return path.join(this.getExportsRoot(), 'history.json');
  }

  private loadHistorySync(): ExportJobRecord[] {
    const p = this.getHistoryPath();
    if (!existsSync(p)) return [];
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as unknown;
      return Array.isArray(parsed) ? (parsed as ExportJobRecord[]) : [];
    } catch {
      return [];
    }
  }

  private syncExportJobToIndex(record: ExportJobRecord): void {
    try {
      getMetadataIndex({ dataDir: this.dataDir }).upsertExportJob({
        jobId: record.renderId,
        projectId: record.projectId,
        timelineId: record.timelineId,
        status: record.status,
        outputPath: record.outputPath,
        format: record.format,
        progress: record.progress,
        ...(record.error ? { error: record.error } : {}),
        createdAt: record.createdAt,
        updatedAt: record.finishedAt ?? new Date().toISOString(),
      });
    } catch {
      // Non-fatal if cache/SQLite unavailable
    }
  }

  private async saveHistoryRecord(record: ExportJobRecord): Promise<void> {
    const existing = this.loadHistorySync().filter((r) => r.renderId !== record.renderId);
    const updated = [record, ...existing].slice(0, 200);
    await atomicWriteFile(this.getHistoryPath(), JSON.stringify(updated, null, 2));
    this.syncExportJobToIndex(record);
  }

  readExportHistory(opts?: { limit?: number; projectId?: string }): ExportJobRecord[] {
    const limit = Math.max(1, Math.min(100, Math.round(opts?.limit ?? 20)));
    const persisted = this.loadHistorySync();
    const byId = new Map<string, ExportJobRecord>();
    for (const r of persisted) byId.set(r.renderId, r);
    for (const r of this.jobs.values()) byId.set(r.renderId, r);
    return [...byId.values()]
      .filter((r) => !opts?.projectId || r.projectId === opts.projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  private async saveOutputToMediaPool(
    projectId: string,
    outputPath: string,
    fps: number,
    ffprobePath: string,
    precomputedProbe?: MediaProbeResult,
  ): Promise<{ asset: MediaAsset; status: 'added' | 'duplicate' }> {
    const probe = precomputedProbe ?? (await probeMedia(outputPath, fps, ffprobePath));
    const st = await stat(outputPath);
    const bytes = st.size <= 32 * 1024 * 1024 ? await readFile(outputPath) : Buffer.from(`${outputPath}|${st.size}|${st.mtimeMs}`);
    const contentHash = createHash('sha1').update(bytes).digest('hex');

    const latestDoc = await readProject(projectId, this.dataDir);
    const existing = Object.values(latestDoc.media).find(
      (a) => a.sourceContentHash === contentHash || a.src === outputPath,
    );
    if (existing) {
      return { asset: existing, status: 'duplicate' };
    }

    const kind: MediaAssetKind =
      probe.kind === 'audio' ? 'audio' : probe.kind === 'video' ? 'video' : 'file';
    const assetId = `asset-${randomUUID().slice(0, 8)}`;
    const asset: MediaAsset = {
      id: assetId,
      name: path.basename(outputPath),
      sourceFilename: path.basename(outputPath),
      originalFilePath: outputPath,
      kind,
      src: outputPath,
      durationInFrames: Math.max(1, probe.durationInFrames),
      fps: probe.fps,
      hasAudio: probe.hasAudio,
      sourceContentHash: contentHash,
      sourceSize: st.size,
      sourceModifiedAt: st.mtimeMs,
      ...(probe.width ? { width: probe.width } : {}),
      ...(probe.height ? { height: probe.height } : {}),
    };
    latestDoc.media[assetId] = asset;
    await saveProject(latestDoc, this.dataDir, { bumpRevision: true });
    return { asset, status: 'added' };
  }

  private async runRangedAudioMixToFile(
    plan: AudioMixPlan,
    outputPath: string,
    ffmpegPath: string,
    audioCodec: string,
    stripPrivacyMetadata = true,
  ): Promise<void> {
    const spec = buildFfmpegAudioFilterScript(plan);
    const scriptPath = path.join(tmpdir(), `zrjd2-audio-range-${randomUUID().slice(0, 8)}.txt`);
    await atomicWriteFile(scriptPath, spec.filterComplexScript);
    try {
      const filterFlag = await resolveFilterComplexFileFlag(ffmpegPath);
      const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
      if (spec.inputs.length === 0) {
        const lavfiGraph = spec.filterComplexScript.replace(/\[[^\]]+\]\s*$/, '');
        args.push('-f', 'lavfi', '-i', lavfiGraph);
      } else {
        for (const inp of spec.inputs) {
          args.push('-i', inp);
        }
        args.push(filterFlag, scriptPath, '-map', spec.outputLabel);
      }
      if (stripPrivacyMetadata) {
        args.push(...FFMPEG_PRIVACY_STRIP_ARGS);
      }
      args.push('-c:a', audioCodec, '-ar', String(plan.sampleRate), '-ac', '2', outputPath);

      const res = await execFileText(ffmpegPath, args, 300_000);
      if (res.exitCode !== 0 || !existsSync(outputPath)) {
        throw new Error(`混音范围导出失败 (${res.exitCode}): ${res.stderr}`);
      }
    } finally {
      await unlink(scriptPath).catch(() => {});
    }
  }

  private async spawnElectronHeadless(
    jobPath: string,
    job: HeadlessExportJob,
    timeoutMs: number,
    onProgress?: (prog: HeadlessExportProgress) => void,
  ): Promise<HeadlessExportResult> {
    const electronBin = findElectronBinary();
    const packaged = isPackagedElectronBinary(electronBin);

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ZRJD2_DATA_DIR: this.dataDir,
    };
    delete childEnv.ELECTRON_RUN_AS_NODE;

    if (job.forceCpuRender) {
      childEnv.ZRJD_FORCE_CPU_RENDER = '1';
    }
    if (job.simulateGpuFailure) {
      childEnv.ZRJD_SIMULATE_GPU_FAILURE = '1';
    }

    const profileDir = path.join(path.dirname(jobPath), 'electron-profile');
    const userDataArg = `--user-data-dir=${profileDir}`;
    const args = packaged
      ? [userDataArg, '--headless-export', '--job', jobPath]
      : [findElectronMainEntry(), userDataArg, '--headless-export', '--job', jobPath];
    const spawnCwd = packaged ? path.dirname(electronBin) : resolveAppRoot();
    const cleanupProfile = () => {
      void rm(profileDir, { recursive: true, force: true }).catch(() => {});
    };

    return new Promise<HeadlessExportResult>((resolve, reject) => {
      const startedMs = Date.now();
      const child = spawn(electronBin, args, {
        cwd: spawnCwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.activeProcs.set(job.jobId, child);

      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 64_000) stdout = stdout.slice(-64_000);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
      });

      const pollTimer = job.progressPath
        ? setInterval(async () => {
            try {
              if (!job.progressPath || !existsSync(job.progressPath)) return;
              const raw = await readFile(job.progressPath, 'utf8');
              const parsed = JSON.parse(raw) as HeadlessExportProgress;
              if (onProgress && typeof parsed.frame === 'number') onProgress(parsed);
            } catch {
              // ignore partial write
            }
          }, 400)
        : null;
      pollTimer?.unref?.();

      const timer = setTimeout(() => {
        if (pollTimer) clearInterval(pollTimer);
        killProcessTree(child);
        this.activeProcs.delete(job.jobId);
        cleanupProfile();
        reject(new Error(`离线渲染任务 ${job.jobId} 超时 (${Math.round(timeoutMs / 1000)}s)。\n${stderr.slice(-1000)}`));
      }, timeoutMs);
      timer.unref?.();

      child.on('error', (err) => {
        clearTimeout(timer);
        if (pollTimer) clearInterval(pollTimer);
        this.activeProcs.delete(job.jobId);
        cleanupProfile();
        reject(err);
      });

      child.on('exit', async (code) => {
        clearTimeout(timer);
        if (pollTimer) clearInterval(pollTimer);
        this.activeProcs.delete(job.jobId);
        cleanupProfile();
        if (this.cancelledJobIds.has(job.jobId)) {
          reject(new Error('EXPORT_CANCELLED'));
          return;
        }
        try {
          if (existsSync(job.resultPath)) {
            const raw = await readFile(job.resultPath, 'utf8');
            const res = JSON.parse(raw) as HeadlessExportResult;
            if (!res.ok) {
              reject(new Error(res.error ?? `Headless export failed (exit=${code})`));
              return;
            }
            resolve(res);
            return;
          }
          reject(
            new Error(
              `Electron headless worker exited (code=${code}) without writing resultPath (${job.resultPath}).\nstderr: ${stderr.slice(-1500)}\nstdout: ${stdout.slice(-1000)}`,
            ),
          );
        } catch (err) {
          reject(
            new Error(
              `Failed to read headless result (${Date.now() - startedMs}ms): ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      });
    });
  }

  async prepareAndRunExport(
    params: SubmitExportParams,
    existingRenderId?: string,
  ): Promise<HeadlessExportResult> {
    const renderId = existingRenderId ?? `exp-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const doc = params.projectDoc ?? (await readProject(params.projectId, this.dataDir));
    const timelineId = params.timelineId ?? doc.activeTimelineId;
    const timeline: TimelineDoc | undefined = doc.timelines[timelineId];
    if (!timeline) {
      throw new Error(`时间轴 "${timelineId}" 不存在。`);
    }

    const format: ExportFormat = params.format ?? (params.codec === 'mp3' || params.codec === 'wav' ? 'audio' : 'video');
    const codec: ExportCodec =
      params.codec ?? (format === 'audio' ? 'mp3' : 'h264');
    const hwPolicy: ExportHwPolicy = params.hw ?? 'auto';
    const forceCpuRender = Boolean(params.forceCpu || process.env.ZRJD_FORCE_CPU_RENDER === '1');
    const simulateGpuFailure = Boolean(params.simulateGpuFailure || process.env.ZRJD_SIMULATE_GPU_FAILURE === '1');
    const simulateGpuLayerFailureKinds = parseSimulatedLayerFailureKinds(
      params.simulateGpuLayerFailureKinds ?? process.env.ZRJD_SIMULATE_GPU_LAYER_FAILURE,
    );
    const transparentBackground = Boolean(params.transparentBackground || codec === 'prores4444');
    const isolatedItemId = params.isolatedItemId?.trim() || undefined;
    const stripPrivacyMetadata = params.stripPrivacyMetadata !== false;
    const includeAudio = params.includeAudio !== false;

    const fps = params.fps && params.fps > 0 ? params.fps : timeline.fps;
    const timelineTotal = timelineDurationFrames(timeline);
    const startFrame = Math.max(
      0,
      Math.round(
        params.startFrame ??
          (typeof params.startSeconds === 'number' ? params.startSeconds * fps : 0),
      ),
    );
    const endFrameExclusive = Math.max(
      startFrame + 1,
      Math.round(
        params.endFrameExclusive ??
          (typeof params.endSeconds === 'number' ? params.endSeconds * fps : timelineTotal),
      ),
    );
    const totalFrames = Math.max(1, endFrameExclusive - startFrame);

    const { width, height } = resolveScaledDimensions(timeline.width, timeline.height, params.resolution, 1);

    const exportsRoot = this.getExportsRoot();
    await mkdir(exportsRoot, { recursive: true });
    const ext =
      format === 'audio'
        ? codec
        : codec === 'vp8'
          ? 'webm'
          : codec === 'prores' || codec === 'prores4444'
            ? 'mov'
            : 'mp4';
    const safeName = (params.name?.trim() || `${doc.name}-${timelineId}-${renderId}`).replace(/[\\/:*?"<>|]/g, '_');
    const outputPath = path.resolve(
      params.outputPath?.trim() || path.join(exportsRoot, `${safeName}.${ext}`),
    );
    await mkdir(path.dirname(outputPath), { recursive: true });

    const jobDir = path.join(getProjectCacheDir(doc.id, this.dataDir), 'headless-jobs', renderId);
    await mkdir(jobDir, { recursive: true });

    const createdAt = new Date().toISOString();
    const initialStage: ExportStage = format === 'audio' ? 'audio-mix' : 'video-encode';
    const initialStageIndex: 1 | 2 = format === 'audio' ? 2 : 1;
    let currentRecord: ExportJobRecord = {
      renderId,
      projectId: doc.id,
      timelineId,
      format,
      codec,
      status: 'rendering',
      stage: initialStage,
      stageIndex: initialStageIndex,
      etaTextZh: format === 'audio' ? '正在混音并生成音频文件…' : '正在准备画面与音轨数据…',
      progress: 0,
      currentFrame: 0,
      totalFrames,
      startFrame,
      endFrameExclusive,
      width,
      height,
      fps,
      outputPath,
      transparentBackground,
      stripPrivacyMetadata,
      createdAt,
      saveToMediaPool: params.saveToMediaPool,
    };
    currentRecord = this.emitProgress(currentRecord);
    this.syncExportJobToIndex(currentRecord);

    const hw = await probeHwPolicy();
    const audioMixPlan = includeAudio
      ? planAudioMix(doc, timelineId, {
          rangeStartFrame: startFrame,
          rangeEndFrame: endFrameExclusive,
          sampleRate: 48_000,
        })
      : {
          timelineId,
          fps,
          rangeStartFrame: startFrame,
          rangeEndFrame: endFrameExclusive,
          durationSec: totalFrames / Math.max(1, fps),
          sampleRate: 48_000,
          segments: [],
        };

    // Audio-only fast path via AudioMixPlanner
    if (format === 'audio') {
      const t0 = Date.now();
      try {
        currentRecord = this.emitProgress(
          { ...currentRecord, progress: 0.25 },
          { stage: 'audio-mix', stageIndex: 2, etaTextZh: '正在提取与混合时间轴音轨…' },
        );
        const audioCodec = codec === 'wav' ? 'pcm_s16le' : 'libmp3lame';
        if (startFrame === 0 && endFrameExclusive >= timelineTotal) {
          await mixAudioToFile(doc, outputPath, timelineId, {
            ffmpegPath: hw.ffmpegPath,
            audioCodec,
            stripPrivacyMetadata,
          });
        } else {
          await this.runRangedAudioMixToFile(
            audioMixPlan,
            outputPath,
            hw.ffmpegPath,
            audioCodec,
            stripPrivacyMetadata,
          );
        }
        currentRecord = this.emitProgress(
          { ...currentRecord, progress: 0.9 },
          { stage: 'mux-qc', stageIndex: 3, etaTextZh: '正在封装音频并校验完整性…' },
        );
        const st = await stat(outputPath);
        const probe = await probeMedia(outputPath, fps, hw.ffprobePath).catch(() => undefined);
        let mediaPoolInfo: { asset: MediaAsset; status: 'added' | 'duplicate' } | undefined;
        if (params.saveToMediaPool === true) {
          mediaPoolInfo = await this.saveOutputToMediaPool(doc.id, outputPath, fps, hw.ffprobePath, probe);
        }
        const finishedAt = new Date().toISOString();
        const durationMs = Date.now() - t0;
        const result: HeadlessExportResult = {
          ok: true,
          jobId: renderId,
          kind: 'export',
          renderBackend: 'cpu-fallback',
          startedAt: createdAt,
          finishedAt,
          durationMs,
          outputPath,
          bytes: st.size,
          fps,
          frameCount: totalFrames,
          audioCodecUsed: codec,
          hwEncodeUsed: false,
          probe,
          ...(mediaPoolInfo
            ? {
                mediaPoolAssetId: mediaPoolInfo.asset.id,
                mediaPoolStatus: mediaPoolInfo.status,
                mediaPoolAsset: mediaPoolInfo.asset,
              }
            : {}),
        };
        const completedRec: ExportJobRecord = {
          ...currentRecord,
          status: 'completed',
          stage: 'mux-qc',
          stageIndex: 3,
          etaTextZh: '导出已完成',
          progress: 1,
          currentFrame: totalFrames,
          bytes: st.size,
          durationMs,
          renderBackend: 'cpu-fallback',
          hwEncodeUsed: false,
          finishedAt,
          ...(mediaPoolInfo
            ? {
                mediaPoolAssetId: mediaPoolInfo.asset.id,
                mediaPoolStatus: mediaPoolInfo.status,
              }
            : {}),
        };
        this.emitProgress(completedRec);
        await this.saveHistoryRecord(completedRec);
        return result;
      } catch (err) {
        if (this.cancelledJobIds.has(renderId)) {
          return {
            ok: false,
            jobId: renderId,
            kind: 'export',
            renderBackend: 'cpu-fallback',
            startedAt: createdAt,
            finishedAt: new Date().toISOString(),
            durationMs: 0,
            outputPath,
            bytes: 0,
            fps,
            frameCount: totalFrames,
            error: '已由用户取消导出',
          };
        }
        const message = err instanceof Error ? err.message : String(err);
        const failedRec: ExportJobRecord = {
          ...currentRecord,
          status: 'failed',
          etaTextZh: '导出失败',
          error: message,
          finishedAt: new Date().toISOString(),
        };
        this.emitProgress(failedRec);
        await this.saveHistoryRecord(failedRec);
        throw err;
      }
    }

    // Write draft-aware project snapshot for Electron headless worker
    const projectFilePath = path.join(jobDir, 'project.snapshot.json');
    await atomicWriteFile(projectFilePath, JSON.stringify(doc, null, 2));

    let audioFilterScriptPath: string | undefined;
    let audioInputPaths: string[] | undefined;
    let audioOutputPad: string | undefined;
    let audioPremixPath: string | undefined;
    if (includeAudio && audioMixPlan.segments.length > 0) {
      const spec = buildFfmpegAudioFilterScript(audioMixPlan);
      audioFilterScriptPath = path.join(jobDir, 'audio-filter.txt');
      await atomicWriteFile(audioFilterScriptPath, spec.filterComplexScript);
      audioInputPaths = spec.inputs;
      audioOutputPad = spec.outputLabel;

      // Pre-mix timeline audio into a single lossless WAV before spawning the video encoder,
      // preventing multi-input `amix` filtergraphs from stalling while waiting on video `pipe:0`.
      const premixTarget = path.join(jobDir, 'audio-premix.wav');
      const filterFlag = await resolveFilterComplexFileFlag(hw.ffmpegPath);
      const premixArgs: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
      if (spec.inputs.length === 0) {
        const lavfiGraph = spec.filterComplexScript.replace(/\[[^\]]+\]\s*$/, '');
        premixArgs.push('-f', 'lavfi', '-i', lavfiGraph);
      } else {
        for (const inp of spec.inputs) {
          premixArgs.push('-i', inp);
        }
        premixArgs.push(filterFlag, audioFilterScriptPath, '-map', spec.outputLabel);
      }
      if (stripPrivacyMetadata) {
        premixArgs.push(...FFMPEG_PRIVACY_STRIP_ARGS);
      }
      premixArgs.push('-c:a', 'pcm_s16le', '-ar', String(audioMixPlan.sampleRate), '-ac', '2', premixTarget);
      const premixRes = await execFileText(hw.ffmpegPath, premixArgs, 300_000);
      if (premixRes.exitCode !== 0 || !existsSync(premixTarget)) {
        throw new Error(`预混音导出失败 (${premixRes.exitCode}): ${premixRes.stderr}`);
      }
      audioPremixPath = premixTarget;
    }

    const isProRes = codec === 'prores' || codec === 'prores4444';
    const fallbackVideoEncoder = isProRes
      ? 'prores_ks'
      : codec === 'hevc'
        ? 'libx265'
        : codec === 'vp8'
          ? 'libvpx'
          : 'libx264';
    const selectedVideoEncoder = isProRes
      ? 'prores_ks'
      : hwPolicy === 'off'
        ? fallbackVideoEncoder
        : codec === 'hevc'
          ? hw.hwEncodeHevc
          : codec === 'vp8'
            ? 'libvpx'
            : hw.hwEncodeH264;

    const resultPath = path.join(jobDir, 'result.json');
    const progressPath = path.join(jobDir, 'progress.json');
    const jobPath = path.join(jobDir, 'job.json');

    const job: HeadlessExportJobVideo = {
      schemaVersion: '2.0.0',
      jobId: renderId,
      kind: 'export',
      projectId: doc.id,
      projectFilePath,
      timelineId,
      dataDir: this.dataDir,
      resultPath,
      progressPath,
      forceCpuRender,
      simulateGpuFailure,
      ...(simulateGpuLayerFailureKinds ? { simulateGpuLayerFailureKinds } : {}),
      ...(params.simulateGpuFrameFailureRange
        ? { simulateGpuFrameFailureRange: params.simulateGpuFrameFailureRange }
        : {}),
      createdAt,
      outputPath,
      format,
      codec,
      hwPolicy,
      width,
      height,
      fps,
      startFrame,
      endFrameExclusive,
      ...(params.videoBitrate ? { videoBitrate: params.videoBitrate } : {}),
      ...(params.audioBitrate ? { audioBitrate: params.audioBitrate } : {}),
      ffmpegPath: hw.ffmpegPath,
      ffprobePath: hw.ffprobePath,
      selectedVideoEncoder,
      fallbackVideoEncoder,
      selectedAudioEncoder: hw.audioEncoder,
      hwDecodeMethods: hw.hwDecode,
      audioMixPlan,
      ...(audioFilterScriptPath ? { audioFilterScriptPath } : {}),
      ...(audioInputPaths ? { audioInputPaths } : {}),
      ...(audioOutputPad ? { audioOutputPad } : {}),
      ...(audioPremixPath ? { audioPremixPath } : {}),
      transparentBackground,
      ...(isolatedItemId ? { isolatedItemId } : {}),
      stripPrivacyMetadata,
      includeAudio,
    };
    await atomicWriteFile(jobPath, JSON.stringify(job, null, 2));

    const defaultTimeout = Math.max(120_000, totalFrames * 250);
    const encodeStartedAt = Date.now();
    try {
      const res = await this.spawnElectronHeadless(
        jobPath,
        job,
        params.timeoutMs ?? defaultTimeout,
        (prog) => {
          const cur = this.jobs.get(renderId);
          if (cur && cur.status === 'rendering') {
            const elapsedSec = (Date.now() - encodeStartedAt) / 1000;
            const doneFrames = Math.max(0, prog.frame);
            const etaSec =
              doneFrames >= 2 && elapsedSec > 0.2
                ? (elapsedSec / doneFrames) * Math.max(0, totalFrames - doneFrames)
                : Math.max(1, totalFrames / Math.max(1, fps) * 0.6);
            const scaledProgress = Math.min(0.9, Math.max(0.02, prog.progress * 0.9));
            this.emitProgress(
              {
                ...cur,
                progress: scaledProgress,
                currentFrame: prog.frame,
                ...(prog.renderBackend ? { renderBackend: prog.renderBackend } : {}),
              },
              {
                stage: 'video-encode',
                stageIndex: 1,
                etaTextZh: formatEtaTextZh(etaSec),
              },
            );
          }
        },
      );

      const curAfterEncode = this.jobs.get(renderId) ?? currentRecord;
      this.emitProgress(
        {
          ...curAfterEncode,
          progress: 0.93,
          currentFrame: totalFrames,
          renderBackend: res.renderBackend,
        },
        {
          stage: 'audio-mix',
          stageIndex: 2,
          etaTextZh: '正在核对音轨混音与同步参数…',
        },
      );

      this.emitProgress(
        {
          ...curAfterEncode,
          progress: 0.97,
          currentFrame: totalFrames,
          renderBackend: res.renderBackend,
        },
        {
          stage: 'mux-qc',
          stageIndex: 3,
          etaTextZh: '正在完成封装与文件完整性校验…',
        },
      );

      const probe =
        res.probe ??
        (existsSync(outputPath) ? await probeMedia(outputPath, fps, hw.ffprobePath).catch(() => undefined) : undefined);
      const bytes = res.bytes ?? (existsSync(outputPath) ? (await stat(outputPath)).size : 0);
      let mediaPoolInfo: { asset: MediaAsset; status: 'added' | 'duplicate' } | undefined;
      if (params.saveToMediaPool === true && existsSync(outputPath)) {
        mediaPoolInfo = await this.saveOutputToMediaPool(doc.id, outputPath, fps, hw.ffprobePath, probe);
      }
      const enriched: HeadlessExportResult = {
        ...res,
        bytes,
        ...(probe ? { probe } : {}),
        ...(mediaPoolInfo
          ? {
              mediaPoolAssetId: mediaPoolInfo.asset.id,
              mediaPoolStatus: mediaPoolInfo.status,
              mediaPoolAsset: mediaPoolInfo.asset,
            }
          : {}),
      };
      const completedRec: ExportJobRecord = {
        ...currentRecord,
        status: 'completed',
        stage: 'mux-qc',
        stageIndex: 3,
        etaTextZh: '导出已完成',
        progress: 1,
        currentFrame: totalFrames,
        bytes,
        durationMs: res.durationMs,
        renderBackend: res.renderBackend,
        fallbackReason: res.fallbackReason,
        videoCodecUsed: res.videoCodecUsed ?? selectedVideoEncoder,
        hwEncodeUsed: res.hwEncodeUsed ?? selectedVideoEncoder !== fallbackVideoEncoder,
        finishedAt: res.finishedAt,
        ...(mediaPoolInfo
          ? {
              mediaPoolAssetId: mediaPoolInfo.asset.id,
              mediaPoolStatus: mediaPoolInfo.status,
            }
          : {}),
      };
      this.emitProgress(completedRec);
      await this.saveHistoryRecord(completedRec);
      return enriched;
    } catch (err) {
      if (this.cancelledJobIds.has(renderId)) {
        return {
          ok: false,
          jobId: renderId,
          kind: 'export',
          renderBackend: 'webgl2',
          startedAt: createdAt,
          finishedAt: new Date().toISOString(),
          durationMs: 0,
          outputPath,
          bytes: 0,
          fps,
          frameCount: totalFrames,
          error: '已由用户取消导出',
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      const failedRec: ExportJobRecord = {
        ...currentRecord,
        status: 'failed',
        etaTextZh: '导出失败',
        error: message,
        finishedAt: new Date().toISOString(),
      };
      this.emitProgress(failedRec);
      await this.saveHistoryRecord(failedRec);
      throw err;
    } finally {
      if (audioPremixPath) {
        await unlink(audioPremixPath).catch(() => {});
      }
    }
  }

  submitRenderJob(params: SubmitExportParams): ExportJobRecord {
    const renderId = `exp-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const format: ExportFormat = params.format ?? (params.codec === 'mp3' || params.codec === 'wav' ? 'audio' : 'video');
    const stub: ExportJobRecord = {
      renderId,
      projectId: params.projectId,
      timelineId: params.timelineId ?? 'main',
      format,
      codec: params.codec ?? (format === 'audio' ? 'mp3' : 'h264'),
      status: 'queued',
      stage: format === 'audio' ? 'audio-mix' : 'video-encode',
      stageIndex: format === 'audio' ? 2 : 1,
      etaTextZh: '任务已提交，正在排队启动…',
      progress: 0,
      currentFrame: 0,
      totalFrames: 0,
      startFrame: params.startFrame ?? 0,
      endFrameExclusive: params.endFrameExclusive ?? 0,
      width: 1920,
      height: 1080,
      fps: params.fps ?? 30,
      outputPath: params.outputPath ?? '',
      createdAt: new Date().toISOString(),
      saveToMediaPool: params.saveToMediaPool,
    };
    const emitted = this.emitProgress(stub);
    this.syncExportJobToIndex(emitted);

    void this.prepareAndRunExport(params, renderId).catch(() => {
      // recorded into this.jobs by prepareAndRunExport
    });
    return emitted;
  }

  async trackExport(opts: {
    action: 'status' | 'wait';
    renderIds?: string;
    latest?: boolean;
    onlyActive?: boolean;
    timelineId?: string;
    timeoutSeconds?: number;
  }): Promise<{ jobs: ExportJobRecord[]; waitExpired?: boolean }> {
    const pickJobs = (): ExportJobRecord[] => {
      const all = this.readExportHistory({ limit: 100 });
      if (opts.renderIds?.trim()) {
        const prefixes = opts.renderIds.split(',').map((s) => s.trim()).filter(Boolean);
        return all.filter((j) => prefixes.some((p) => j.renderId === p || j.renderId.startsWith(p)));
      }
      const filtered = all.filter((j) => {
        if (opts.timelineId && !j.timelineId.startsWith(opts.timelineId)) return false;
        if (opts.onlyActive && j.status !== 'queued' && j.status !== 'rendering') return false;
        return true;
      });
      if (opts.latest !== false) {
        return filtered.length ? [filtered[0]!] : [];
      }
      return filtered;
    };

    if (opts.action === 'status') {
      return { jobs: pickJobs() };
    }

    const timeoutMs = Math.max(0, Math.min(3600, opts.timeoutSeconds ?? 20)) * 1000;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const jobs = pickJobs();
      if (!jobs.length || jobs.every((j) => j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled')) {
        return { jobs, waitExpired: false };
      }
      if (Date.now() >= deadline) {
        return { jobs, waitExpired: true };
      }
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  async renderFrames(params: RenderFramesParams): Promise<HeadlessExportResult> {
    let doc: ProjectDoc;
    if (params.projectDoc) {
      doc = params.projectDoc;
    } else if (params.projectFile) {
      const raw = JSON.parse(await readFile(path.resolve(params.projectFile), 'utf8')) as ProjectDoc;
      doc = raw;
    } else if (params.projectId) {
      doc = await readProject(params.projectId, this.dataDir);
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

    const jobDir = path.join(getProjectCacheDir(doc.id, this.dataDir), 'headless-jobs', jobId);
    await mkdir(jobDir, { recursive: true });
    const projectFilePath = path.join(jobDir, 'project.snapshot.json');
    await atomicWriteFile(projectFilePath, JSON.stringify(doc, null, 2));

    const gridPath = params.grid && frames.length >= 2 ? path.join(outputDir, 'contact-sheet.jpg') : undefined;
    const resultPath = path.join(jobDir, 'result.json');
    const jobPath = path.join(jobDir, 'job.json');

    const job: HeadlessExportJobFrames = {
      schemaVersion: '2.0.0',
      jobId,
      kind: 'frames',
      projectId: doc.id,
      projectFilePath,
      timelineId,
      dataDir: this.dataDir,
      resultPath,
      forceCpuRender: Boolean(params.forceCpu || process.env.ZRJD_FORCE_CPU_RENDER === '1'),
      simulateGpuFailure: Boolean(params.simulateGpuFailure || process.env.ZRJD_SIMULATE_GPU_FAILURE === '1'),
      ...(parseSimulatedLayerFailureKinds(
        params.simulateGpuLayerFailureKinds ?? process.env.ZRJD_SIMULATE_GPU_LAYER_FAILURE,
      )
        ? {
            simulateGpuLayerFailureKinds: parseSimulatedLayerFailureKinds(
              params.simulateGpuLayerFailureKinds ?? process.env.ZRJD_SIMULATE_GPU_LAYER_FAILURE,
            ),
          }
        : {}),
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

    const result = await this.spawnElectronHeadless(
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
  }

  async extractAssetFrames(opts: {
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

  private async collectCutBoundaryTimesSec(opts: {
    durationSec: number;
    projectId?: string;
    timelineId?: string;
    startFrame?: number;
    fps?: number;
  }): Promise<number[]> {
    const durationSec = Math.max(0, opts.durationSec);
    if (durationSec <= 0) return [];
    const maxSec = Math.max(0, durationSec - 0.04);
    const seamTimes: number[] = [];

    if (opts.projectId) {
      try {
        const doc = await readProject(opts.projectId, this.dataDir);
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

  async verifyExport(opts: {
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
      matchedRecord = this.readExportHistory({ limit: 200 }).find(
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
        const timesSec = await this.collectCutBoundaryTimesSec({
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
                    this.getExportsRoot(),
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

  detectJianyingDraftRoots(): JianyingDraftRootInfo[] {
    return detectJianyingDraftRoots();
  }

  async exportSubtitles(opts: {
    projectId: string;
    projectDoc?: ProjectDoc;
    timelineId?: string;
    trackId?: string;
    format?: 'srt' | 'txt';
    outputPath?: string;
    name?: string;
  }): Promise<SubtitleExportResult & { renderId: string }> {
    const t0 = Date.now();
    const doc = opts.projectDoc ?? (await readProject(opts.projectId, this.dataDir));
    const timelineId = opts.timelineId ?? doc.activeTimelineId;
    const timeline = doc.timelines[timelineId];
    if (!timeline) {
      throw new Error(`时间轴 "${timelineId}" 不存在。`);
    }
    const format: 'srt' | 'txt' = opts.format === 'txt' ? 'txt' : 'srt';
    const renderId = `sub-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const exportsRoot = this.getExportsRoot();
    await mkdir(exportsRoot, { recursive: true });
    const safeName = (opts.name?.trim() || `${doc.name}-${timelineId}-subtitles`).replace(/[\\/:*?"<>|]/g, '_');
    const outputPath = path.resolve(
      opts.outputPath?.trim() || path.join(exportsRoot, `${safeName}.${format}`),
    );
    const res = await exportSubtitlesFromTimeline(timeline, {
      trackId: opts.trackId,
      format,
      outputPath,
    });
    const now = new Date().toISOString();
    const totalFrames = timelineDurationFrames(timeline);
    await this.saveHistoryRecord({
      renderId,
      projectId: doc.id,
      timelineId,
      format: 'subtitle',
      codec: format,
      status: 'completed',
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      startFrame: 0,
      endFrameExclusive: totalFrames,
      width: timeline.width,
      height: timeline.height,
      fps: timeline.fps,
      outputPath: res.outputPath,
      bytes: res.bytes,
      durationMs: Date.now() - t0,
      createdAt: now,
      finishedAt: now,
    });
    return { ...res, renderId };
  }

  async exportFcpxml(opts: {
    projectId: string;
    projectDoc?: ProjectDoc;
    timelineId?: string;
    outputPath?: string;
    overlayMovPath?: string;
    nleFormat?: 'fcp_xml' | 'fcp_xml_resolve';
    title?: string;
    name?: string;
  }): Promise<FcpxmlExportResult & { renderId: string }> {
    const t0 = Date.now();
    const doc = opts.projectDoc ?? (await readProject(opts.projectId, this.dataDir));
    const timelineId = opts.timelineId ?? doc.activeTimelineId;
    const timeline = doc.timelines[timelineId];
    if (!timeline) {
      throw new Error(`时间轴 "${timelineId}" 不存在。`);
    }
    const renderId = `xml-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const exportsRoot = this.getExportsRoot();
    await mkdir(exportsRoot, { recursive: true });
    const safeName = (opts.name?.trim() || `${doc.name}-${timelineId}`).replace(/[\\/:*?"<>|]/g, '_');
    const outputPath = path.resolve(
      opts.outputPath?.trim() || path.join(exportsRoot, `${safeName}.fcpxml`),
    );
    const res = await exportTimelineToFcpxml(doc, timelineId, {
      outputPath,
      overlayMovPath: opts.overlayMovPath,
      nleFormat: opts.nleFormat,
      title: opts.title,
    });
    const now = new Date().toISOString();
    const totalFrames = timelineDurationFrames(timeline);
    await this.saveHistoryRecord({
      renderId,
      projectId: doc.id,
      timelineId,
      format: 'fcpxml',
      codec: 'fcpxml',
      status: 'completed',
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      startFrame: 0,
      endFrameExclusive: totalFrames,
      width: timeline.width,
      height: timeline.height,
      fps: timeline.fps,
      outputPath: res.outputPath,
      bytes: res.bytes,
      durationMs: Date.now() - t0,
      createdAt: now,
      finishedAt: now,
    });
    return { ...res, renderId };
  }

  async exportJianyingDraft(opts: {
    projectId: string;
    projectDoc?: ProjectDoc;
    timelineId?: string;
    draftRootDir?: string;
    draftName?: string;
  }): Promise<JianyingDraftExportResult & { renderId: string }> {
    const t0 = Date.now();
    const doc = opts.projectDoc ?? (await readProject(opts.projectId, this.dataDir));
    const timelineId = opts.timelineId ?? doc.activeTimelineId;
    const timeline = doc.timelines[timelineId];
    if (!timeline) {
      throw new Error(`时间轴 "${timelineId}" 不存在。`);
    }
    const renderId = `jy-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const res = await exportTimelineToJianyingDraft(doc, timelineId, {
      draftRootDir: opts.draftRootDir,
      draftName: opts.draftName,
    });
    const now = new Date().toISOString();
    const totalFrames = timelineDurationFrames(timeline);
    const contentStat = await stat(res.draftContentPath).catch(() => null);
    await this.saveHistoryRecord({
      renderId,
      projectId: doc.id,
      timelineId,
      format: 'jianying',
      codec: 'jianying',
      status: 'completed',
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      startFrame: 0,
      endFrameExclusive: totalFrames,
      width: timeline.width,
      height: timeline.height,
      fps: timeline.fps,
      outputPath: res.draftPath,
      bytes: contentStat?.size ?? 0,
      durationMs: Date.now() - t0,
      createdAt: now,
      finishedAt: now,
    });
    return { ...res, renderId };
  }

  dispose(): void {
    for (const [id, proc] of this.activeProcs) {
      killProcessTree(proc);
      this.activeProcs.delete(id);
    }
  }
}
