import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MediaAsset } from '../../core/types';
import type { AudioMixPlan } from '../../media/AudioMixPlanner';
import type { MediaProbeResult } from '../../media/ffprobe';
import { killProcessTree } from '../../platform/processUtils';
import type { HwDecodeMethod } from '../../platform/types';
import type { ExportCodec, ExportFormat, ExportHwPolicy } from './exportHistory';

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

export function parseSimulatedLayerFailureKinds(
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

export function resolveAppRoot(): string {
  const candidates = [
    process.env.ZRJD_APP_ROOT?.trim(),
    process.cwd(),
    path.resolve(import.meta.dirname ?? process.cwd(), '..'),
    path.resolve(import.meta.dirname ?? process.cwd(), '../..'),
    path.resolve(import.meta.dirname ?? process.cwd(), '../../..'),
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
      path.resolve(cliDir, '..', '..', '..', 'SparkCut.exe'),
      path.resolve(cliDir, '..', '..', '..', 'ZuorenJiandao2.exe'),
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
      path.resolve(cliDir, '..', '..', '..', 'MacOS', 'SparkCut'),
      path.resolve(cliDir, '..', '..', '..', 'MacOS', 'ZuorenJiandao 2.0'),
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
      path.resolve(cliDir, '..', '..', '..', 'SparkCut'),
      path.resolve(cliDir, '..', '..', '..', 'zuoren-jiandao-2'),
      path.resolve(cliDir, '..', '..', '..', 'ZuorenJiandao2'),
      path.resolve(cliDir, '..', '..', '..', 'ZuorenJiandao 2.0'),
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

export interface SpawnElectronHeadlessParams {
  readonly dataDir: string;
  readonly jobPath: string;
  readonly job: HeadlessExportJob;
  readonly timeoutMs: number;
  readonly activeProcs: Map<string, ChildProcess>;
  readonly cancelledJobIds: ReadonlySet<string>;
  readonly onProgress?: (prog: HeadlessExportProgress) => void;
}

export async function spawnElectronHeadless(
  params: SpawnElectronHeadlessParams,
): Promise<HeadlessExportResult> {
  const { dataDir, jobPath, job, timeoutMs, activeProcs, cancelledJobIds, onProgress } = params;
  const electronBin = findElectronBinary();
  const packaged = isPackagedElectronBinary(electronBin);

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ZRJD2_DATA_DIR: dataDir,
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
    activeProcs.set(job.jobId, child);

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
      activeProcs.delete(job.jobId);
      cleanupProfile();
      reject(
        new Error(
          `离线渲染任务 ${job.jobId} 超时 (${Math.round(timeoutMs / 1000)}s)。\n${stderr.slice(-1000)}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      activeProcs.delete(job.jobId);
      cleanupProfile();
      reject(err);
    });

    child.on('exit', async (code) => {
      clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      activeProcs.delete(job.jobId);
      cleanupProfile();
      if (cancelledJobIds.has(job.jobId)) {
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
