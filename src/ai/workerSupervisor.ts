import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type LocalAiCapability =
  | 'asr'
  | 'beat'
  | 'semantic'
  | 'tracking'
  | 'scene'
  | 'silence';

export const ALL_LOCAL_AI_CAPABILITIES: readonly LocalAiCapability[] = [
  'asr',
  'beat',
  'semantic',
  'tracking',
  'scene',
  'silence',
];

export type AiWorkerName =
  | 'asrWorker'
  | 'rhythmWorker'
  | 'semanticWorker'
  | 'visionWorker';

export const UNAVAILABLE_MODEL_REASON =
  '本地模型未安装，该增强功能不可用，不影响剪辑与导出';
export const DISABLED_CAPABILITY_REASON =
  '该本地智能功能已手动停用，不影响剪辑与导出';

export interface CapabilityStatus {
  available: boolean;
  reason?: string;
  workerPid?: number;
  restarts: number;
  lastError?: string;
  enabled?: boolean;
}

export interface CapabilityProbeInfo {
  available: boolean;
  reason?: string;
}

export interface BeatAnalysisOptions {
  srcPath: string;
  startSec?: number;
  endSec?: number;
  minBpm?: number;
  maxBpm?: number;
  ffmpegPath?: string;
  requestId?: string;
}

export interface BeatAnalysisResult {
  ok: boolean;
  available: boolean;
  reason?: string;
  bpm: number;
  confidence: number;
  beatsSec: number[];
  downbeatsSec: number[];
  onsetsSec: number[];
  durationSec: number;
}

export interface SemanticSearchCandidate {
  id: string;
  text?: string;
  tags?: string[];
  embedding?: number[];
  srcPath?: string;
}

export interface SemanticSearchOptions {
  query: string;
  topK?: number;
  minScore?: number;
  candidates?: SemanticSearchCandidate[];
  modelDir?: string;
  requestId?: string;
}

export interface SemanticSearchMatch {
  id: string;
  score: number;
  matchedText?: string;
  srcPath?: string;
}

export interface SemanticSearchResult {
  ok: boolean;
  available: boolean;
  reason?: string;
  results: SemanticSearchMatch[];
  modelDir?: string;
}

export interface ObjectTrackingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ObjectTrackingOptions {
  srcPath: string;
  startSec?: number;
  endSec?: number;
  fps?: number;
  initialBox: ObjectTrackingBox;
  maxFrames?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
  requestId?: string;
}

export interface TrackedFrameBox {
  frame: number;
  timeMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
}

export interface ObjectTrackingResult {
  ok: boolean;
  available: boolean;
  reason?: string;
  frames: TrackedFrameBox[];
  fps: number;
}

export type WorkerToMainMessage =
  | { kind: 'ready'; pid: number; capabilities?: Partial<Record<LocalAiCapability, CapabilityProbeInfo>> }
  | { kind: 'pong'; id: string; capabilities?: Partial<Record<LocalAiCapability, CapabilityProbeInfo>> }
  | { kind: 'progress'; requestId: string; event: unknown }
  | { kind: 'result'; requestId: string; ok: true; data: unknown }
  | { kind: 'result'; requestId: string; ok: false; error: { message: string; name?: string; code?: string } };

export type MainToWorkerMessage =
  | { kind: 'ping'; id: string }
  | { kind: 'run'; requestId: string; action: string; payload: unknown; tempDir: string }
  | { kind: 'cancel'; requestId: string }
  | { kind: 'shutdown' };

export interface RunWorkerTaskOptions {
  requestId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (event: unknown) => void;
}

export interface WorkerEntrypointResolution {
  mode: 'built' | 'dev';
  command: string;
  args: string[];
  entryPath: string;
}

const CAPABILITY_WORKER_MAP: Record<LocalAiCapability, AiWorkerName> = {
  asr: 'asrWorker',
  beat: 'rhythmWorker',
  silence: 'rhythmWorker',
  semantic: 'semanticWorker',
  scene: 'visionWorker',
  tracking: 'visionWorker',
};

const WORKER_CAPABILITIES_MAP: Record<AiWorkerName, readonly LocalAiCapability[]> = {
  asrWorker: ['asr'],
  rhythmWorker: ['beat', 'silence'],
  semanticWorker: ['semantic'],
  visionWorker: ['scene', 'tracking'],
};

const MAX_TASK_RESTARTS = 3;
const MAX_IDLE_RESPAWN_STREAK = 3;
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 5_000;
const DEFAULT_TASK_TIMEOUT_MS = 240_000;
const READY_TIMEOUT_MS = 8_000;

function createAbortError(message = '任务已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function getTempWorkerRoot(workerName: AiWorkerName): string {
  return path.join(os.tmpdir(), 'zrjd2-ai-workers', workerName);
}

export function resolveAiWorkerEntrypoint(workerName: AiWorkerName): WorkerEntrypointResolution {
  const forceDev = process.env.ZRJD_AI_WORKER_DEV === '1';
  const currentDir = import.meta.dirname ?? process.cwd();
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;

  const builtCandidates = [
    path.resolve(currentDir, 'workers', `${workerName}.mjs`),
    path.resolve(currentDir, '..', '..', 'dist-electron', 'workers', `${workerName}.mjs`),
    path.resolve(process.cwd(), 'dist-electron', 'workers', `${workerName}.mjs`),
    ...(resourcesPath
      ? [
          path.join(resourcesPath, 'app.asar.unpacked', 'dist-electron', 'workers', `${workerName}.mjs`),
          path.join(resourcesPath, 'dist-electron', 'workers', `${workerName}.mjs`),
        ]
      : []),
  ];

  if (!forceDev) {
    for (const candidate of builtCandidates) {
      if (existsSync(candidate)) {
        return {
          mode: 'built',
          command: process.execPath,
          args: [candidate],
          entryPath: candidate,
        };
      }
    }
  }

  const devCandidates = [
    path.resolve(currentDir, 'workers', `${workerName}.ts`),
    path.resolve(currentDir, '..', '..', 'src', 'ai', 'workers', `${workerName}.ts`),
    path.resolve(process.cwd(), 'src', 'ai', 'workers', `${workerName}.ts`),
  ];
  const entryPath = devCandidates.find((p) => existsSync(p)) ?? devCandidates[0]!;

  const tsxCliCandidates = [
    path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    path.resolve(currentDir, '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  ];
  const tsxCli = tsxCliCandidates.find((p) => existsSync(p));
  if (tsxCli) {
    return {
      mode: 'dev',
      command: process.execPath,
      args: [tsxCli, entryPath],
      entryPath,
    };
  }

  return {
    mode: 'dev',
    command: process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
    args: [entryPath],
    entryPath,
  };
}

interface PendingWorkerTask {
  requestId: string;
  action: string;
  payload: unknown;
  tempDir: string;
  timeoutMs: number;
  attempt: number;
  aborted: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  onProgress?: (event: unknown) => void;
  abortHandler?: () => void;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface PendingPing {
  resolve: (caps: Partial<Record<LocalAiCapability, CapabilityProbeInfo>>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerRuntimeState {
  name: AiWorkerName;
  proc: ChildProcess | null;
  workerPid?: number;
  restarts: number;
  consecutiveIdleCrashes: number;
  lastError?: string;
  ready: boolean;
  readyPromise: Promise<ChildProcess> | null;
  resolveReady: ((proc: ChildProcess) => void) | null;
  rejectReady: ((err: Error) => void) | null;
  disposing: boolean;
  intentionalExit: boolean;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  idleRespawnTimer: ReturnType<typeof setTimeout> | null;
  missedHeartbeats: number;
  pendingTasks: Map<string, PendingWorkerTask>;
  pendingPings: Map<string, PendingPing>;
  cachedProbes: Partial<Record<LocalAiCapability, CapabilityProbeInfo>>;
  activeTempDirs: Set<string>;
}

function killWorkerTree(proc: ChildProcess | null): void {
  if (!proc) return;
  try {
    if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
      proc.kill('SIGKILL');
    }
  } catch {
    // ignore
  }
  if (process.platform === 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref();
    } catch {
      // ignore
    }
  }
}

export class AiWorkerSupervisor {
  private readonly states = new Map<AiWorkerName, WorkerRuntimeState>();
  private readonly disabledCapabilities = new Set<LocalAiCapability>();
  private exitHookRegistered = false;

  constructor() {
    for (const name of [
      'asrWorker',
      'rhythmWorker',
      'semanticWorker',
      'visionWorker',
    ] as const) {
      this.states.set(name, {
        name,
        proc: null,
        restarts: 0,
        consecutiveIdleCrashes: 0,
        ready: false,
        readyPromise: null,
        resolveReady: null,
        rejectReady: null,
        disposing: false,
        intentionalExit: false,
        heartbeatTimer: null,
        idleRespawnTimer: null,
        missedHeartbeats: 0,
        pendingTasks: new Map(),
        pendingPings: new Map(),
        cachedProbes: {},
        activeTempDirs: new Set(),
      });
    }
    this.registerProcessExitHook();
  }

  private registerProcessExitHook(): void {
    if (this.exitHookRegistered) return;
    this.exitHookRegistered = true;
    process.once('beforeExit', () => {
      void this.disposeAll();
    });
    process.once('exit', () => {
      for (const state of this.states.values()) {
        state.disposing = true;
        state.intentionalExit = true;
        this.stopHeartbeat(state);
        if (state.idleRespawnTimer) {
          clearTimeout(state.idleRespawnTimer);
          state.idleRespawnTimer = null;
        }
        if (state.proc && state.proc.exitCode === null && !state.proc.killed) {
          try {
            state.proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }
    });
  }

  setDisabledCapabilities(caps: readonly LocalAiCapability[]): void {
    this.disabledCapabilities.clear();
    for (const cap of caps) {
      if (cap in CAPABILITY_WORKER_MAP) {
        this.disabledCapabilities.add(cap);
      }
    }
  }

  getDisabledCapabilities(): LocalAiCapability[] {
    return [...this.disabledCapabilities];
  }

  setCapabilityEnabled(cap: LocalAiCapability, enabled: boolean): void {
    if (enabled) {
      this.disabledCapabilities.delete(cap);
    } else {
      this.disabledCapabilities.add(cap);
    }
  }

  isCapabilityEnabled(cap: LocalAiCapability): boolean {
    return !this.disabledCapabilities.has(cap);
  }

  getWorkerPid(workerName: AiWorkerName): number | undefined {
    const state = this.states.get(workerName);
    return state?.proc && state.proc.exitCode === null ? state.workerPid : undefined;
  }

  getWorkerRestartCount(workerName: AiWorkerName): number {
    return this.states.get(workerName)?.restarts ?? 0;
  }

  async ensureWorkerStarted(workerName: AiWorkerName): Promise<number> {
    const proc = await this.ensureWorker(workerName);
    return proc.pid ?? 0;
  }

  killWorker(workerName: AiWorkerName, signal: NodeJS.Signals = 'SIGKILL'): boolean {
    const state = this.states.get(workerName);
    if (!state?.proc || state.proc.exitCode !== null) return false;
    try {
      return state.proc.kill(signal);
    } catch {
      return false;
    }
  }

  async getCapabilityStatus(cap: LocalAiCapability): Promise<CapabilityStatus> {
    const workerName = CAPABILITY_WORKER_MAP[cap];
    const state = this.states.get(workerName)!;
    const enabled = this.isCapabilityEnabled(cap);

    if (!enabled) {
      return {
        available: false,
        reason: DISABLED_CAPABILITY_REASON,
        workerPid: this.getWorkerPid(workerName),
        restarts: state.restarts,
        ...(state.lastError ? { lastError: state.lastError } : {}),
        enabled: false,
      };
    }

    if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
      return {
        available: false,
        reason: UNAVAILABLE_MODEL_REASON,
        workerPid: this.getWorkerPid(workerName),
        restarts: state.restarts,
        ...(state.lastError ? { lastError: state.lastError } : {}),
        enabled: true,
      };
    }

    try {
      const caps = await this.pingWorker(workerName);
      const probe = caps[cap] ?? state.cachedProbes[cap];
      if (!probe) {
        return {
          available: false,
          reason: UNAVAILABLE_MODEL_REASON,
          workerPid: this.getWorkerPid(workerName),
          restarts: state.restarts,
          ...(state.lastError ? { lastError: state.lastError } : {}),
          enabled: true,
        };
      }
      return {
        available: probe.available,
        ...(probe.reason ? { reason: probe.reason } : {}),
        workerPid: this.getWorkerPid(workerName),
        restarts: state.restarts,
        ...(state.lastError ? { lastError: state.lastError } : {}),
        enabled: true,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        available: false,
        reason: UNAVAILABLE_MODEL_REASON,
        workerPid: this.getWorkerPid(workerName),
        restarts: state.restarts,
        lastError: state.lastError ?? message,
        enabled: true,
      };
    }
  }

  async getAllCapabilityStatuses(): Promise<Record<LocalAiCapability, CapabilityStatus>> {
    const workerNames: AiWorkerName[] = [
      'asrWorker',
      'rhythmWorker',
      'semanticWorker',
      'visionWorker',
    ];
    if (process.env.ZUOREN_DISABLE_LOCAL_AI !== '1') {
      await Promise.all(
        workerNames.map(async (w) => {
          const capsForWorker = WORKER_CAPABILITIES_MAP[w];
          const anyEnabled = capsForWorker.some((c) => this.isCapabilityEnabled(c));
          if (!anyEnabled) return;
          try {
            await this.pingWorker(w);
          } catch {
            // graceful degradation per capability below
          }
        }),
      );
    }

    const entries = await Promise.all(
      ALL_LOCAL_AI_CAPABILITIES.map(async (cap) => {
        const workerName = CAPABILITY_WORKER_MAP[cap];
        const state = this.states.get(workerName)!;
        const enabled = this.isCapabilityEnabled(cap);

        if (!enabled) {
          return [
            cap,
            {
              available: false,
              reason: DISABLED_CAPABILITY_REASON,
              workerPid: this.getWorkerPid(workerName),
              restarts: state.restarts,
              ...(state.lastError ? { lastError: state.lastError } : {}),
              enabled: false,
            } satisfies CapabilityStatus,
          ] as const;
        }
        if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
          return [
            cap,
            {
              available: false,
              reason: UNAVAILABLE_MODEL_REASON,
              workerPid: this.getWorkerPid(workerName),
              restarts: state.restarts,
              ...(state.lastError ? { lastError: state.lastError } : {}),
              enabled: true,
            } satisfies CapabilityStatus,
          ] as const;
        }

        const probe = state.cachedProbes[cap];
        if (!probe) {
          return [
            cap,
            {
              available: false,
              reason: UNAVAILABLE_MODEL_REASON,
              workerPid: this.getWorkerPid(workerName),
              restarts: state.restarts,
              ...(state.lastError ? { lastError: state.lastError } : {}),
              enabled: true,
            } satisfies CapabilityStatus,
          ] as const;
        }

        return [
          cap,
          {
            available: probe.available,
            ...(probe.reason ? { reason: probe.reason } : {}),
            workerPid: this.getWorkerPid(workerName),
            restarts: state.restarts,
            ...(state.lastError ? { lastError: state.lastError } : {}),
            enabled: true,
          } satisfies CapabilityStatus,
        ] as const;
      }),
    );

    return Object.fromEntries(entries) as Record<LocalAiCapability, CapabilityStatus>;
  }

  async runTask<T>(
    workerName: AiWorkerName,
    action: string,
    payload: unknown,
    opts?: RunWorkerTaskOptions,
  ): Promise<T> {
    if (opts?.signal?.aborted) {
      throw createAbortError();
    }

    const state = this.states.get(workerName);
    if (!state) {
      throw new Error(`未知的本地智能工作进程: ${workerName}`);
    }
    state.disposing = false;

    const requestId = opts?.requestId || `${workerName}-${randomUUID().slice(0, 8)}`;
    const tempDir = path.join(getTempWorkerRoot(workerName), requestId);
    await mkdir(tempDir, { recursive: true });
    state.activeTempDirs.add(tempDir);

    return new Promise<T>((resolve, reject) => {
      const task: PendingWorkerTask = {
        requestId,
        action,
        payload,
        tempDir,
        timeoutMs: opts?.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
        attempt: 0,
        aborted: false,
        timer: null,
        retryTimer: null,
        onProgress: opts?.onProgress,
        signal: opts?.signal,
        resolve: (value) => resolve(value as T),
        reject,
      };

      if (opts?.signal) {
        const onAbort = () => {
          this.cancelTask(workerName, requestId);
        };
        task.abortHandler = onAbort;
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      state.pendingTasks.set(requestId, task);
      void this.dispatchTask(state, task);
    });
  }

  cancelTask(workerName: AiWorkerName, requestId: string): boolean {
    const state = this.states.get(workerName);
    if (!state) return false;
    const task = state.pendingTasks.get(requestId);
    if (!task) return false;

    task.aborted = true;
    if (task.retryTimer) {
      clearTimeout(task.retryTimer);
      task.retryTimer = null;
    }
    if (state.proc && state.proc.connected) {
      this.sendToWorker(state.proc, { kind: 'cancel', requestId });
    }
    this.finishTask(state, task, createAbortError());
    return true;
  }

  async analyzeBeats(opts: BeatAnalysisOptions): Promise<BeatAnalysisResult> {
    if (!this.isCapabilityEnabled('beat')) {
      return {
        ok: false,
        available: false,
        reason: DISABLED_CAPABILITY_REASON,
        bpm: 0,
        confidence: 0,
        beatsSec: [],
        downbeatsSec: [],
        onsetsSec: [],
        durationSec: 0,
      };
    }
    if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
      return {
        ok: false,
        available: false,
        reason: UNAVAILABLE_MODEL_REASON,
        bpm: 0,
        confidence: 0,
        beatsSec: [],
        downbeatsSec: [],
        onsetsSec: [],
        durationSec: 0,
      };
    }
    return this.runTask<BeatAnalysisResult>('rhythmWorker', 'analyze-beats', opts, {
      requestId: opts.requestId,
    });
  }

  async semanticSearch(opts: SemanticSearchOptions): Promise<SemanticSearchResult> {
    if (!this.isCapabilityEnabled('semantic')) {
      return {
        ok: false,
        available: false,
        reason: DISABLED_CAPABILITY_REASON,
        results: [],
      };
    }
    if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
      return {
        ok: false,
        available: false,
        reason: UNAVAILABLE_MODEL_REASON,
        results: [],
      };
    }
    return this.runTask<SemanticSearchResult>('semanticWorker', 'semantic-search', opts, {
      requestId: opts.requestId,
    });
  }

  async trackObject(opts: ObjectTrackingOptions): Promise<ObjectTrackingResult> {
    if (!this.isCapabilityEnabled('tracking')) {
      return {
        ok: false,
        available: false,
        reason: DISABLED_CAPABILITY_REASON,
        frames: [],
        fps: opts.fps ?? 30,
      };
    }
    if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
      return {
        ok: false,
        available: false,
        reason: UNAVAILABLE_MODEL_REASON,
        frames: [],
        fps: opts.fps ?? 30,
      };
    }
    return this.runTask<ObjectTrackingResult>('visionWorker', 'track-object', opts, {
      requestId: opts.requestId,
    });
  }

  async disposeAll(): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const state of this.states.values()) {
      jobs.push(this.disposeWorker(state));
    }
    await Promise.all(jobs);
  }

  private async disposeWorker(state: WorkerRuntimeState): Promise<void> {
    state.disposing = true;
    state.intentionalExit = true;
    this.stopHeartbeat(state);
    if (state.idleRespawnTimer) {
      clearTimeout(state.idleRespawnTimer);
      state.idleRespawnTimer = null;
    }

    for (const ping of state.pendingPings.values()) {
      clearTimeout(ping.timer);
      ping.reject(new Error('工作进程已关闭'));
    }
    state.pendingPings.clear();

    for (const task of [...state.pendingTasks.values()]) {
      if (task.retryTimer) {
        clearTimeout(task.retryTimer);
        task.retryTimer = null;
      }
      this.finishTask(state, task, new Error('工作进程已关闭'));
    }

    const proc = state.proc;
    state.proc = null;
    state.workerPid = undefined;
    state.ready = false;
    state.readyPromise = null;

    if (proc && proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        const timer = setTimeout(() => {
          killWorkerTree(proc);
          try {
            proc.disconnect?.();
          } catch {
            // ignore
          }
          finish();
        }, 600);
        timer.unref?.();
        proc.once('exit', () => {
          clearTimeout(timer);
          finish();
        });
        this.sendToWorker(proc, { kind: 'shutdown' });
      });
    }

    await this.cleanupWorkerTempDirs(state);
  }

  private async cleanupWorkerTempDirs(
    state: WorkerRuntimeState,
    preserveDirs?: ReadonlySet<string>,
  ): Promise<void> {
    const dirs = [...state.activeTempDirs].filter((d) => !preserveDirs?.has(d));
    for (const d of dirs) {
      state.activeTempDirs.delete(d);
    }
    await Promise.all(
      dirs.map((d) =>
        rm(d, { recursive: true, force: true }).catch(() => {
          // ignore cleanup failure
        }),
      ),
    );
  }

  private sendToWorker(proc: ChildProcess, msg: MainToWorkerMessage): boolean {
    if (!proc.connected || typeof proc.send !== 'function') return false;
    try {
      proc.send(msg);
      return true;
    } catch {
      return false;
    }
  }

  private updateProcessRef(state: WorkerRuntimeState): void {
    const proc = state.proc;
    if (!proc) return;
    const isBusy = state.pendingTasks.size > 0 || state.pendingPings.size > 0;
    const stdoutHandle = proc.stdout as unknown as { ref?: () => void; unref?: () => void } | null;
    const stderrHandle = proc.stderr as unknown as { ref?: () => void; unref?: () => void } | null;
    const channelHandle = (
      proc as unknown as { channel?: { ref?: () => void; unref?: () => void } }
    ).channel;

    if (isBusy) {
      proc.ref?.();
      stdoutHandle?.ref?.();
      stderrHandle?.ref?.();
      channelHandle?.ref?.();
    } else {
      proc.unref?.();
      stdoutHandle?.unref?.();
      stderrHandle?.unref?.();
      channelHandle?.unref?.();
    }
  }

  private async dispatchTask(state: WorkerRuntimeState, task: PendingWorkerTask): Promise<void> {
    if (task.aborted || !state.pendingTasks.has(task.requestId)) return;
    try {
      const proc = await this.ensureWorker(state.name);
      if (task.aborted || !state.pendingTasks.has(task.requestId)) return;

      this.updateProcessRef(state);

      if (task.timer) clearTimeout(task.timer);
      task.timer = setTimeout(() => {
        if (!state.pendingTasks.has(task.requestId)) return;
        if (state.proc && state.proc.connected) {
          this.sendToWorker(state.proc, { kind: 'cancel', requestId: task.requestId });
        }
        this.finishTask(
          state,
          task,
          new Error(`${state.name} 任务超时 (${task.timeoutMs}ms)`),
        );
      }, task.timeoutMs);
      task.timer.unref?.();

      const sent = this.sendToWorker(proc, {
        kind: 'run',
        requestId: task.requestId,
        action: task.action,
        payload: task.payload,
        tempDir: task.tempDir,
      });
      if (!sent) {
        throw new Error(`无法向工作进程 ${state.name} 发送任务`);
      }
    } catch (err) {
      if (task.aborted || !state.pendingTasks.has(task.requestId)) return;
      if (task.attempt < MAX_TASK_RESTARTS && !state.disposing) {
        this.scheduleTaskRetry(state, task, err instanceof Error ? err : new Error(String(err)));
      } else {
        this.finishTask(state, task, err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private scheduleTaskRetry(
    state: WorkerRuntimeState,
    task: PendingWorkerTask,
    lastErr: Error,
  ): void {
    if (task.aborted || !state.pendingTasks.has(task.requestId) || state.disposing) {
      this.finishTask(state, task, lastErr);
      return;
    }
    task.attempt += 1;
    if (task.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    const backoffMs = Math.min(800, 100 * Math.pow(2, task.attempt - 1));
    task.retryTimer = setTimeout(() => {
      task.retryTimer = null;
      void this.dispatchTask(state, task);
    }, backoffMs);
  }

  private finishTask(
    state: WorkerRuntimeState,
    task: PendingWorkerTask,
    err?: Error,
    data?: unknown,
  ): void {
    if (!state.pendingTasks.has(task.requestId)) return;
    state.pendingTasks.delete(task.requestId);
    if (task.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    if (task.retryTimer) {
      clearTimeout(task.retryTimer);
      task.retryTimer = null;
    }
    if (task.signal && task.abortHandler) {
      task.signal.removeEventListener('abort', task.abortHandler);
    }
    state.activeTempDirs.delete(task.tempDir);
    void rm(task.tempDir, { recursive: true, force: true }).catch(() => {});
    this.updateProcessRef(state);

    if (err) {
      task.reject(err);
    } else {
      task.resolve(data);
    }
  }

  private async pingWorker(
    workerName: AiWorkerName,
  ): Promise<Partial<Record<LocalAiCapability, CapabilityProbeInfo>>> {
    const state = this.states.get(workerName)!;
    const proc = await this.ensureWorker(workerName);
    const id = `ping-${randomUUID().slice(0, 8)}`;
    this.updateProcessRef(state);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pendingPings.delete(id);
        this.updateProcessRef(state);
        reject(new Error(`${workerName} 心跳超时`));
      }, HEARTBEAT_TIMEOUT_MS);
      timer.unref?.();

      state.pendingPings.set(id, { resolve, reject, timer });
      this.updateProcessRef(state);

      if (!this.sendToWorker(proc, { kind: 'ping', id })) {
        clearTimeout(timer);
        state.pendingPings.delete(id);
        this.updateProcessRef(state);
        reject(new Error(`${workerName} 心跳发送失败`));
      }
    });
  }

  private startHeartbeat(state: WorkerRuntimeState): void {
    this.stopHeartbeat(state);
    state.missedHeartbeats = 0;
    state.heartbeatTimer = setInterval(() => {
      if (state.disposing || !state.proc || state.proc.exitCode !== null) return;
      void this.pingWorker(state.name)
        .then(() => {
          state.missedHeartbeats = 0;
        })
        .catch(() => {
          state.missedHeartbeats += 1;
          if (state.missedHeartbeats >= 2 && state.proc && state.proc.exitCode === null) {
            state.lastError = '心跳探活连续超时，自动重启工作进程';
            killWorkerTree(state.proc);
          }
        });
    }, HEARTBEAT_INTERVAL_MS);
    state.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(state: WorkerRuntimeState): void {
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
  }

  private async ensureWorker(workerName: AiWorkerName): Promise<ChildProcess> {
    const state = this.states.get(workerName)!;
    if (state.proc && state.proc.exitCode === null && state.ready && state.proc.connected) {
      return state.proc;
    }
    if (state.readyPromise) {
      return state.readyPromise;
    }

    if (state.idleRespawnTimer) {
      clearTimeout(state.idleRespawnTimer);
      state.idleRespawnTimer = null;
    }

    const entry = resolveAiWorkerEntrypoint(workerName);
    if (!existsSync(entry.entryPath)) {
      throw new Error(`找不到本地智能工作进程入口：${entry.entryPath}`);
    }

    state.intentionalExit = false;
    state.ready = false;

    const readyPromise = new Promise<ChildProcess>((resolve, reject) => {
      state.resolveReady = resolve;
      state.rejectReady = reject;

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
      };

      const child = spawn(entry.command, entry.args, {
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });

      state.proc = child;
      state.workerPid = child.pid;

      const readyTimer = setTimeout(() => {
        if (state.proc === child && !state.ready) {
          const err = new Error(`${workerName} 启动就绪超时`);
          state.lastError = err.message;
          killWorkerTree(child);
          state.readyPromise = null;
          reject(err);
        }
      }, READY_TIMEOUT_MS);
      readyTimer.unref?.();

      let stderrTail = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
      });
      child.stdout?.on('data', () => {
        // Drain stdout so child process never blocks on pipe buffer
      });

      child.on('message', (raw: unknown) => {
        if (state.proc !== child) return;
        this.handleWorkerMessage(state, raw, readyTimer);
      });

      child.once('error', (err) => {
        clearTimeout(readyTimer);
        if (state.proc !== child) return;
        state.lastError = err.message;
        this.handleWorkerExit(state, child, 1, null, stderrTail);
      });

      child.once('exit', (code, signal) => {
        clearTimeout(readyTimer);
        if (state.proc !== child) return;
        this.handleWorkerExit(state, child, code, signal, stderrTail);
      });
    });

    state.readyPromise = readyPromise;
    return readyPromise;
  }

  private handleWorkerMessage(
    state: WorkerRuntimeState,
    raw: unknown,
    readyTimer: ReturnType<typeof setTimeout>,
  ): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as WorkerToMainMessage;

    if (msg.kind === 'ready') {
      clearTimeout(readyTimer);
      state.ready = true;
      state.consecutiveIdleCrashes = 0;
      state.workerPid = typeof msg.pid === 'number' ? msg.pid : state.proc?.pid;
      if (msg.capabilities) {
        state.cachedProbes = { ...state.cachedProbes, ...msg.capabilities };
      }
      this.startHeartbeat(state);
      this.updateProcessRef(state);
      const res = state.resolveReady;
      state.resolveReady = null;
      state.rejectReady = null;
      state.readyPromise = null;
      if (res && state.proc) res(state.proc);
      return;
    }

    if (msg.kind === 'pong') {
      if (msg.capabilities) {
        state.cachedProbes = { ...state.cachedProbes, ...msg.capabilities };
      }
      const ping = state.pendingPings.get(msg.id);
      if (ping) {
        clearTimeout(ping.timer);
        state.pendingPings.delete(msg.id);
        this.updateProcessRef(state);
        ping.resolve(msg.capabilities ?? state.cachedProbes);
      }
      return;
    }

    if (msg.kind === 'progress') {
      const task = state.pendingTasks.get(msg.requestId);
      task?.onProgress?.(msg.event);
      return;
    }

    if (msg.kind === 'result') {
      const task = state.pendingTasks.get(msg.requestId);
      if (!task) return;
      state.consecutiveIdleCrashes = 0;
      if (msg.ok) {
        this.finishTask(state, task, undefined, msg.data);
      } else {
        const err = new Error(msg.error?.message || `${state.name} 执行失败`);
        if (msg.error?.name) err.name = msg.error.name;
        this.finishTask(state, task, err);
      }
    }
  }

  private handleWorkerExit(
    state: WorkerRuntimeState,
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string,
  ): void {
    this.stopHeartbeat(state);
    state.proc = null;
    state.workerPid = undefined;
    const wasReady = state.ready;
    state.ready = false;

    const rejectReady = state.rejectReady;
    state.resolveReady = null;
    state.rejectReady = null;
    state.readyPromise = null;

    const exitReason = signal
      ? `被信号 ${signal} 终止`
      : `退出 (code ${code ?? 'unknown'})`;
    const errMsg = stderrTail.trim()
      ? `${state.name} 异常${exitReason}: ${stderrTail.trim().slice(-300)}`
      : `${state.name} 异常${exitReason}`;

    for (const ping of state.pendingPings.values()) {
      clearTimeout(ping.timer);
      ping.reject(new Error(errMsg));
    }
    state.pendingPings.clear();

    if (!wasReady && rejectReady) {
      rejectReady(new Error(errMsg));
    }

    if (state.disposing || state.intentionalExit) {
      void this.cleanupWorkerTempDirs(state);
      return;
    }

    state.restarts += 1;
    state.lastError = errMsg;

    const activeTasks = [...state.pendingTasks.values()];
    const preserveTempDirs = new Set<string>();
    for (const task of activeTasks) {
      if (!task.aborted && task.attempt < MAX_TASK_RESTARTS && task.tempDir) {
        preserveTempDirs.add(task.tempDir);
      }
    }
    void this.cleanupWorkerTempDirs(state, preserveTempDirs);
    if (activeTasks.length > 0) {
      for (const task of activeTasks) {
        if (task.aborted) {
          this.finishTask(state, task, createAbortError());
        } else if (task.attempt < MAX_TASK_RESTARTS) {
          this.scheduleTaskRetry(state, task, new Error(errMsg));
        } else {
          this.finishTask(
            state,
            task,
            new Error(`${errMsg}（已自动重试 ${MAX_TASK_RESTARTS} 次仍失败）`),
          );
        }
      }
      return;
    }

    // Idle crash: self-heal respawn within <= 3s
    if (state.consecutiveIdleCrashes < MAX_IDLE_RESPAWN_STREAK) {
      state.consecutiveIdleCrashes += 1;
      const delayMs = 100 * Math.pow(2, state.consecutiveIdleCrashes - 1);
      if (state.idleRespawnTimer) clearTimeout(state.idleRespawnTimer);
      state.idleRespawnTimer = setTimeout(() => {
        state.idleRespawnTimer = null;
        if (state.disposing) return;
        void this.ensureWorker(state.name).catch(() => {});
      }, delayMs);
      state.idleRespawnTimer.unref?.();
    }

    void child;
  }
}

export const aiWorkerSupervisor = new AiWorkerSupervisor();
