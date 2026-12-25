import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { getPlatformAdapter } from '../../platform/index';
import {
  createAbortError,
  killProcessTree,
  readEnvWithLegacy,
} from '../../platform/processUtils';
import type { WorkerToMainMessage } from '../workerSupervisor';

export const UNAVAILABLE_MODEL_REASON =
  '本地模型未安装，该增强功能不可用，不影响剪辑与导出';

export function sendWorkerMsg(msg: WorkerToMainMessage): void {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

export function createWorkerAbortError(message = '任务已取消'): Error {
  return createAbortError(message);
}

export function killWorkerProcessTree(proc: ChildProcess | null | undefined): void {
  killProcessTree(proc);
}

export function readWorkerEnv(primary: string, legacy?: string): string | undefined {
  if (legacy) {
    return readEnvWithLegacy(primary, legacy);
  }
  const value = process.env[primary]?.trim();
  return value || undefined;
}

export function isLocalAiDisabled(): boolean {
  return readWorkerEnv('ZRJD2_DISABLE_LOCAL_AI', 'ZUOREN_DISABLE_LOCAL_AI') === '1';
}

export async function resolveFfmpegSafe(customPath?: string): Promise<string | null> {
  const override =
    customPath?.trim() || readWorkerEnv('ZRJD2_FFMPEG_PATH', 'ZUOREN_FFMPEG_PATH');
  if (override) {
    return existsSync(override) ? override : null;
  }
  try {
    const found = await getPlatformAdapter().findFfmpeg();
    return found && existsSync(found) ? found : found || null;
  } catch {
    return null;
  }
}

export function registerWorkerLifecycle(shutdownFn: () => void): void {
  let shuttingDown = false;
  const runOnce = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownFn();
  };
  process.on('disconnect', runOnce);
  process.on('SIGTERM', runOnce);
  process.on('SIGINT', runOnce);
}
