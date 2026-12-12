import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  aiWorkerSupervisor,
  DISABLED_CAPABILITY_REASON,
  UNAVAILABLE_MODEL_REASON,
} from '../ai/workerSupervisor';
import type { TranscriptWord } from '../core/types';
import { getPlatformAdapter } from '../platform/index';

export interface AsrModelEntry {
  name: string;
  path: string;
  sizeBytes: number;
}

export interface AsrEnvironmentInfo {
  ready: boolean;
  cliPath: string | null;
  modelDir: string;
  customModelDir?: string;
  models: AsrModelEntry[];
  missingCli: boolean;
  missingModel: boolean;
  message: string;
}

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

function createAbortError(message = '离线语音识别已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function getDefaultAsrModelDir(): string {
  const dataDir = getPlatformAdapter().getDataDir();
  return path.join(dataDir, 'models', 'asr');
}

function findExecutableInPath(names: readonly string[]): string | null {
  const rawPath = process.env.PATH ?? process.env.Path ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of rawPath.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const exe of names) {
      const candidate = path.join(trimmed, exe);
      if (existsSync(candidate)) {
        try {
          if (statSync(candidate).isFile()) return path.normalize(candidate);
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

export function findLocalAsrCli(customCliPath?: string): string | null {
  const envOverride =
    process.env.ZUOREN_WHISPER_BIN?.trim() ||
    process.env.ZRJD2_WHISPER_CLI_PATH?.trim();
  const candidates = [customCliPath?.trim(), envOverride].filter((v): v is string => Boolean(v));
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isFile()) return path.normalize(candidate);
      } catch {
        // ignore
      }
    }
  }

  const exeNames =
    process.platform === 'win32'
      ? ['whisper-cli.exe', 'main.exe', 'whisper.exe']
      : ['whisper-cli', 'main', 'whisper'];

  const dataDir = getPlatformAdapter().getDataDir();
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const searchDirs = [
    path.join(dataDir, 'models', 'asr'),
    path.join(dataDir, 'bin'),
    ...(resourcesPath ? [path.join(resourcesPath, 'bin', process.platform)] : []),
    path.resolve(process.cwd(), 'resources', 'bin', process.platform),
    path.resolve(process.cwd(), 'assets', 'bin', process.platform),
  ];

  for (const dir of searchDirs) {
    for (const exe of exeNames) {
      const candidate = path.join(dir, exe);
      if (existsSync(candidate)) {
        try {
          if (statSync(candidate).isFile()) return path.normalize(candidate);
        } catch {
          // ignore
        }
      }
    }
  }

  return findExecutableInPath(exeNames);
}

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

  if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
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
    ctrl.abort(createAbortError());
    return true;
  }
  return canceledSupervisor;
}

export function listActiveAsrJobs(): string[] {
  return [...activeAsrRequests.keys()];
}

interface WhisperJsonToken {
  text?: string;
  offsets?: { from?: number; to?: number };
}

interface WhisperJsonSegment {
  text?: string;
  offsets?: { from?: number; to?: number };
  tokens?: WhisperJsonToken[];
}

interface WhisperJsonOutput {
  transcription?: WhisperJsonSegment[];
}

function isSpecialWhisperToken(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return true;
  if (trimmed.startsWith('<|') && trimmed.endsWith('|>')) return true;
  return false;
}

function distributeSegmentWords(segText: string, fromMs: number, toMs: number): TranscriptWord[] {
  const clean = segText.trim();
  if (!clean || isSpecialWhisperToken(clean)) return [];
  const start = Math.max(0, Math.round(fromMs));
  const end = Math.max(start + 40, Math.round(toMs));
  const tokens =
    clean.match(
      /[\u4e00-\u9fff\u3400-\u4dbf][，。！？；：、,.!?;:]*|[A-Za-z0-9'-]+[，。！？；：、,.!?;:]*/g,
    ) ?? [clean];
  const totalChars = tokens.reduce((s, tk) => s + Math.max(1, tk.length), 0);
  const span = Math.max(40, end - start);
  let cursor = start;
  const out: TranscriptWord[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tk = tokens[i]!;
    const share = (Math.max(1, tk.length) / Math.max(1, totalChars)) * span;
    const wStart = Math.round(cursor);
    const wEnd = i === tokens.length - 1 ? end : Math.max(wStart + 20, Math.round(cursor + share));
    out.push({
      id: `w-${randomUUID().slice(0, 8)}`,
      text: tk,
      start: wStart,
      end: wEnd,
    });
    cursor += share;
  }
  return out;
}

export function parseWhisperJsonToWords(
  parsed: WhisperJsonOutput,
  offsetMs = 0,
): { text: string; words: TranscriptWord[] } {
  const segments = Array.isArray(parsed.transcription) ? parsed.transcription : [];
  const words: TranscriptWord[] = [];
  const lines: string[] = [];

  for (const seg of segments) {
    const segText = (seg.text ?? '').trim();
    if (!segText || isSpecialWhisperToken(segText)) continue;
    lines.push(segText);

    const tokens = Array.isArray(seg.tokens) ? seg.tokens : [];
    const hasBrokenUtf8 = tokens.some((tk) => (tk.text ?? '').includes('\uFFFD'));
    const validTokens = !hasBrokenUtf8
      ? tokens.filter(
          (tk) =>
            typeof tk.text === 'string' &&
            !isSpecialWhisperToken(tk.text) &&
            tk.offsets &&
            typeof tk.offsets.from === 'number' &&
            typeof tk.offsets.to === 'number',
        )
      : [];

    if (validTokens.length > 0) {
      for (const tk of validTokens) {
        const rawText = (tk.text ?? '').trim();
        if (!rawText) continue;
        if (/^[，。！？；：、,.!?;:]+$/.test(rawText) && words.length > 0) {
          const prev = words[words.length - 1]!;
          prev.text += rawText;
          prev.end = Math.max(prev.end, Math.round((tk.offsets!.to ?? 0) + offsetMs));
          continue;
        }
        const wStart = Math.max(0, Math.round((tk.offsets!.from ?? 0) + offsetMs));
        const wEnd = Math.max(wStart + 20, Math.round((tk.offsets!.to ?? 0) + offsetMs));
        words.push({
          id: `w-${randomUUID().slice(0, 8)}`,
          text: rawText,
          start: wStart,
          end: wEnd,
        });
      }
    } else if (
      seg.offsets &&
      typeof seg.offsets.from === 'number' &&
      typeof seg.offsets.to === 'number'
    ) {
      words.push(
        ...distributeSegmentWords(segText, seg.offsets.from + offsetMs, seg.offsets.to + offsetMs),
      );
    }
  }

  return {
    text: lines.join('\n'),
    words,
  };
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

  if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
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
    controller.abort(createAbortError());
  };
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort(createAbortError());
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
