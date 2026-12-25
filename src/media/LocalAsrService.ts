import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  aiWorkerSupervisor,
  DISABLED_CAPABILITY_REASON,
  UNAVAILABLE_MODEL_REASON,
} from '../ai/workerSupervisor';
import type { TranscriptWord } from '../core/types';
import { createAbortError, readEnvWithLegacy } from '../platform/processUtils';
import {
  findLocalAsrCli,
  getDefaultAsrModelDir,
  parseWhisperJsonToWords,
  type AsrEnvironmentInfo,
  type AsrModelEntry,
} from './asrCore';

export {
  findLocalAsrCli,
  getDefaultAsrModelDir,
  parseWhisperJsonToWords,
  type AsrEnvironmentInfo,
  type AsrModelEntry,
};

export interface AsrProgressEvent {
  requestId: string;
  progress: number;
  currentText: string;
  words: TranscriptWord[];
  phase: 'extracting' | 'transcribing' | 'parsing' | 'done';
}

export interface LocalAsrOptions {
  requestId?: string;
  srcPath: string;
  modelPath?: string;
  customModelDir?: string;
  cliPath?: string;
  language?: string;
  startSec?: number;
  endSec?: number;
  threads?: number;
  useGpu?: boolean;
  ffmpegPath?: string;
  onProgress?: (event: AsrProgressEvent) => void;
  signal?: AbortSignal;
}

export type LocalAsrResult =
  | {
      ok: true;
      requestId: string;
      text: string;
      words: TranscriptWord[];
      modelPath: string;
      cliPath: string;
      durationMs: number;
    }
  | {
      ok: false;
      requestId: string;
      missingModel: boolean;
      missingCli?: boolean;
      canceled?: boolean;
      modelDir: string;
      message: string;
    };

const activeAsrRequests = new Map<string, AbortController>();

export async function discoverLocalAsrEnvironment(opts?: {
  customModelDir?: string;
  cliPath?: string;
}): Promise<AsrEnvironmentInfo> {
  const fallbackModelDir = opts?.customModelDir?.trim()
    ? path.normalize(opts.customModelDir.trim())
    : getDefaultAsrModelDir();

  if (!aiWorkerSupervisor.isCapabilityEnabled('asr')) {
    return {
      ready: false,
      cliPath: null,
      modelDir: fallbackModelDir,
      models: [],
      missingCli: true,
      missingModel: true,
      message: DISABLED_CAPABILITY_REASON,
    };
  }

  if (readEnvWithLegacy('ZRJD2_DISABLE_LOCAL_AI', 'ZUOREN_DISABLE_LOCAL_AI') === '1') {
    return {
      ready: false,
      cliPath: null,
      modelDir: fallbackModelDir,
      models: [],
      missingCli: true,
      missingModel: true,
      message: UNAVAILABLE_MODEL_REASON,
    };
  }

  try {
    return await aiWorkerSupervisor.runTask<AsrEnvironmentInfo>(
      'asrWorker',
      'discover',
      opts ?? {},
      { timeoutMs: 15_000 },
    );
  } catch {
    return {
      ready: false,
      cliPath: null,
      modelDir: fallbackModelDir,
      models: [],
      missingCli: true,
      missingModel: true,
      message: UNAVAILABLE_MODEL_REASON,
    };
  }
}

export function cancelAsrJob(requestId: string): boolean {
  const ctrl = activeAsrRequests.get(requestId);
  const canceledSupervisor = aiWorkerSupervisor.cancelTask('asrWorker', requestId);
  if (ctrl) {
    ctrl.abort(createAbortError('离线语音识别已取消'));
    return true;
  }
  return canceledSupervisor;
}

export function listActiveAsrJobs(): string[] {
  return [...activeAsrRequests.keys()];
}

export async function transcribeLocalAsr(options: LocalAsrOptions): Promise<LocalAsrResult> {
  const requestId = options.requestId || `asr-${randomUUID().slice(0, 8)}`;
  const fallbackModelDir = options.customModelDir?.trim()
    ? path.normalize(options.customModelDir.trim())
    : getDefaultAsrModelDir();

  if (!aiWorkerSupervisor.isCapabilityEnabled('asr')) {
    return {
      ok: false,
      requestId,
      missingModel: true,
      modelDir: fallbackModelDir,
      message: DISABLED_CAPABILITY_REASON,
    };
  }

  if (readEnvWithLegacy('ZRJD2_DISABLE_LOCAL_AI', 'ZUOREN_DISABLE_LOCAL_AI') === '1') {
    return {
      ok: false,
      requestId,
      missingModel: true,
      modelDir: fallbackModelDir,
      message: UNAVAILABLE_MODEL_REASON,
    };
  }

  const controller = new AbortController();
  activeAsrRequests.set(requestId, controller);

  const onExternalAbort = () => {
    controller.abort(createAbortError('离线语音识别已取消'));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort(createAbortError('离线语音识别已取消'));
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const payload = {
      requestId,
      srcPath: options.srcPath,
      modelPath: options.modelPath,
      customModelDir: options.customModelDir,
      cliPath: options.cliPath,
      language: options.language,
      startSec: options.startSec,
      endSec: options.endSec,
      threads: options.threads,
      useGpu: options.useGpu,
      ffmpegPath: options.ffmpegPath,
    };

    return await aiWorkerSupervisor.runTask<LocalAsrResult>('asrWorker', 'transcribe', payload, {
      requestId,
      timeoutMs: 600_000,
      signal: controller.signal,
      onProgress: (ev) => {
        if (ev && typeof ev === 'object') {
          options.onProgress?.(ev as AsrProgressEvent);
        }
      },
    });
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return {
        ok: false,
        requestId,
        missingModel: false,
        canceled: true,
        modelDir: fallbackModelDir,
        message: '已取消离线语音识别。',
      };
    }
    return {
      ok: false,
      requestId,
      missingModel: false,
      modelDir: fallbackModelDir,
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort);
    activeAsrRequests.delete(requestId);
  }
}

export class LocalAsrService {
  discoverEnvironment(opts?: {
    customModelDir?: string;
    cliPath?: string;
  }): Promise<AsrEnvironmentInfo> {
    return discoverLocalAsrEnvironment(opts);
  }

  transcribe(options: LocalAsrOptions): Promise<LocalAsrResult> {
    return transcribeLocalAsr(options);
  }

  cancel(requestId: string): boolean {
    return cancelAsrJob(requestId);
  }

  listActiveJobs(): string[] {
    return listActiveAsrJobs();
  }
}

export const localAsrService = new LocalAsrService();
