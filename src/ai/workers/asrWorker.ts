import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clamp } from '../../core/math';
import type { TranscriptWord } from '../../core/types';
import {
  discoverAsrEnvironment,
  distributeSegmentWords,
  getDefaultAsrModelDir,
  isSpecialWhisperToken,
  normalizeLanguage,
  parseTimestampMs,
  parseWhisperJsonToWords,
  type WhisperJsonOutput,
} from '../../media/asrCore';
import { getPlatformAdapter } from '../../platform/index';
import type {
  CapabilityProbeInfo,
  LocalAiCapability,
  MainToWorkerMessage,
} from '../workerSupervisor';
import {
  createWorkerAbortError,
  killWorkerProcessTree,
  registerWorkerLifecycle,
  resolveFfmpegSafe,
  sendWorkerMsg,
  UNAVAILABLE_MODEL_REASON,
} from './workerRuntime';

interface ActiveWorkerJob {
  abortController: AbortController;
  proc: ChildProcess | null;
  tempFiles: Set<string>;
}

const activeJobs = new Map<string, ActiveWorkerJob>();

async function cleanupFiles(paths: Iterable<string>): Promise<void> {
  await Promise.all(
    [...paths].map((p) =>
      unlink(p).catch(() => {
        // ignore
      }),
    ),
  );
}

function probeCapability(): Partial<Record<LocalAiCapability, CapabilityProbeInfo>> {
  const env = discoverAsrEnvironment();
  return {
    asr: env.ready
      ? { available: true }
      : { available: false, reason: UNAVAILABLE_MODEL_REASON },
  };
}

function extractWav16kMono(
  ffmpegPath: string,
  srcPath: string,
  wavPath: string,
  job: ActiveWorkerJob,
  opts: { startSec?: number; endSec?: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (job.abortController.signal.aborted) {
      reject(createWorkerAbortError('离线语音识别已取消'));
      return;
    }
    const args: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
    if (typeof opts.startSec === 'number' && Number.isFinite(opts.startSec) && opts.startSec > 0) {
      args.push('-ss', opts.startSec.toFixed(3));
    }
    if (
      typeof opts.endSec === 'number' &&
      Number.isFinite(opts.endSec) &&
      opts.endSec > (opts.startSec ?? 0)
    ) {
      const dur = opts.endSec - Math.max(0, opts.startSec ?? 0);
      args.push('-t', dur.toFixed(3));
    }
    args.push('-i', srcPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath);

    const proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    job.proc = proc;
    let stderr = '';
    let settled = false;

    const onAbort = () => killWorkerProcessTree(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    proc.once('error', (err) => {
      if (settled) return;
      settled = true;
      job.proc = null;
      job.abortController.signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    proc.once('close', (code) => {
      if (settled) return;
      settled = true;
      job.proc = null;
      job.abortController.signal.removeEventListener('abort', onAbort);
      if (job.abortController.signal.aborted) {
        reject(createWorkerAbortError('离线语音识别已取消'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`音频预处理失败 (FFmpeg exit ${code}): ${stderr.slice(-300)}`));
        return;
      }
      resolve();
    });
  });
}

function runWhisperProcess(
  cliPath: string,
  modelPath: string,
  wavPath: string,
  outBase: string,
  language: string,
  threads: number,
  useGpu: boolean,
  offsetMs: number,
  job: ActiveWorkerJob,
  onStream: (pct: number, currentText: string, words: TranscriptWord[]) => void,
): Promise<{ jsonPath: string; streamedWords: TranscriptWord[]; streamedText: string }> {
  return new Promise((resolve, reject) => {
    if (job.abortController.signal.aborted) {
      reject(createWorkerAbortError('离线语音识别已取消'));
      return;
    }
    const args = [
      '-m',
      modelPath,
      '-f',
      wavPath,
      '-t',
      String(clamp(Math.round(threads), 1, 16)),
      '-l',
      language,
      '-ojf',
      '-of',
      outBase,
      '--print-progress',
    ];
    if (!useGpu) args.push('-ng');

    const proc = spawn(cliPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    job.proc = proc;

    let stderr = '';
    let lineBuf = '';
    let latestPct = 0;
    const streamedLines: string[] = [];
    const streamedWords: TranscriptWord[] = [];
    let settled = false;
    let lastStreamEmitMs = 0;
    let streamDirty = false;

    const flushStream = (force = false) => {
      if (!streamDirty) return;
      const now = Date.now();
      if (!force && now - lastStreamEmitMs < 250) return;
      lastStreamEmitMs = now;
      streamDirty = false;
      onStream(latestPct, streamedLines.join('\n'), [...streamedWords]);
    };

    const handleLine = (line: string) => {
      const progMatch = /progress\s*=\s*(\d+(?:\.\d+)?)%/i.exec(line);
      if (progMatch) {
        const pct = clamp(Math.round(Number(progMatch[1])), 0, 100);
        if (pct >= latestPct) {
          latestPct = pct;
          streamDirty = true;
          flushStream(false);
        }
      }
      const segMatch =
        /^\[(\d{2}:\d{2}:\d{2}[.,]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[.,]\d{3})\]\s*(.+)$/.exec(
          line.trim(),
        );
      if (segMatch) {
        const segText = segMatch[3]!.trim();
        if (segText && !isSpecialWhisperToken(segText)) {
          const fromMs = parseTimestampMs(segMatch[1]!) + offsetMs;
          const toMs = parseTimestampMs(segMatch[2]!) + offsetMs;
          streamedLines.push(segText);
          streamedWords.push(...distributeSegmentWords(segText, fromMs, toMs));
          streamDirty = true;
          flushStream(false);
        }
      }
    };

    const consumeChunk = (chunk: Buffer, isStderr: boolean) => {
      const text = chunk.toString('utf8');
      if (isStderr && stderr.length < 8192) {
        stderr = (stderr + text).slice(-8192);
      }
      lineBuf += text;
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() ?? '';
      for (const part of parts) {
        if (part.trim()) handleLine(part);
      }
    };

    const onAbort = () => killWorkerProcessTree(proc);
    job.abortController.signal.addEventListener('abort', onAbort, { once: true });

    proc.stdout?.on('data', (c: Buffer) => consumeChunk(c, false));
    proc.stderr?.on('data', (c: Buffer) => consumeChunk(c, true));

    proc.once('error', (err) => {
      if (settled) return;
      settled = true;
      job.proc = null;
      job.abortController.signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    proc.once('close', (code) => {
      if (settled) return;
      settled = true;
      job.proc = null;
      job.abortController.signal.removeEventListener('abort', onAbort);
      if (lineBuf.trim()) handleLine(lineBuf);
      if (job.abortController.signal.aborted) {
        reject(createWorkerAbortError('离线语音识别已取消'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`离线语音识别退出异常 (code ${code}): ${stderr.slice(-400)}`));
        return;
      }
      flushStream(true);
      resolve({
        jsonPath: `${outBase}.json`,
        streamedWords,
        streamedText: streamedLines.join('\n'),
      });
    });
  });
}

async function runTranscribe(
  requestId: string,
  options: Record<string, unknown>,
  tempDir: string,
): Promise<unknown> {
  const startedAt = Date.now();
  const adapter = getPlatformAdapter();
  const srcPath = adapter.normalizePath(String(options.srcPath ?? ''));

  if (!srcPath || !existsSync(srcPath)) {
    return {
      ok: false,
      requestId,
      missingModel: false,
      modelDir: getDefaultAsrModelDir(),
      message: `找不到媒体文件：${srcPath}`,
    };
  }

  const env = discoverAsrEnvironment({
    customModelDir: typeof options.customModelDir === 'string' ? options.customModelDir : undefined,
    cliPath: typeof options.cliPath === 'string' ? options.cliPath : undefined,
  });

  const explicitModelPath = typeof options.modelPath === 'string' ? options.modelPath.trim() : '';
  const resolvedModelPath =
    explicitModelPath && existsSync(explicitModelPath)
      ? path.normalize(explicitModelPath)
      : env.models[0]?.path ?? null;

  if (!env.cliPath || !resolvedModelPath) {
    return {
      ok: false,
      requestId,
      missingModel: !resolvedModelPath,
      missingCli: !env.cliPath,
      modelDir: env.modelDir,
      message: env.message,
    };
  }

  await mkdir(tempDir, { recursive: true });
  const wavPath = path.join(tempDir, `${requestId}.wav`);
  const outBase = path.join(tempDir, `${requestId}-out`);
  const jsonPath = `${outBase}.json`;

  const job: ActiveWorkerJob = {
    abortController: new AbortController(),
    proc: null,
    tempFiles: new Set([wavPath, jsonPath]),
  };
  activeJobs.set(requestId, job);

  const emitProgress = (event: Record<string, unknown>) => {
    sendWorkerMsg({ kind: 'progress', requestId, event });
  };

  try {
    const ffmpegPath = await resolveFfmpegSafe(
      typeof options.ffmpegPath === 'string' ? options.ffmpegPath : undefined,
    );
    if (!ffmpegPath) {
      throw new Error('找不到 FFmpeg 可执行文件');
    }

    emitProgress({
      requestId,
      progress: 5,
      currentText: '',
      words: [],
      phase: 'extracting',
    });

    await extractWav16kMono(ffmpegPath, srcPath, wavPath, job, {
      startSec: typeof options.startSec === 'number' ? options.startSec : undefined,
      endSec: typeof options.endSec === 'number' ? options.endSec : undefined,
    });

    emitProgress({
      requestId,
      progress: 15,
      currentText: '',
      words: [],
      phase: 'transcribing',
    });

    const startSec = typeof options.startSec === 'number' ? options.startSec : 0;
    const offsetMs = Number.isFinite(startSec) && startSec > 0 ? Math.round(startSec * 1000) : 0;
    const lang = normalizeLanguage(typeof options.language === 'string' ? options.language : undefined);
    const threads =
      typeof options.threads === 'number'
        ? options.threads
        : clamp(os.cpus().length - 1, 2, 8);
    const tryGpuFirst = options.useGpu !== false;

    let runRes: { jsonPath: string; streamedWords: TranscriptWord[]; streamedText: string };
    try {
      runRes = await runWhisperProcess(
        env.cliPath,
        resolvedModelPath,
        wavPath,
        outBase,
        lang,
        threads,
        tryGpuFirst,
        offsetMs,
        job,
        (pct, currentText, words) => {
          emitProgress({
            requestId,
            progress: Math.min(95, 15 + Math.round(pct * 0.8)),
            currentText,
            words,
            phase: 'transcribing',
          });
        },
      );
    } catch (err) {
      if (job.abortController.signal.aborted || !tryGpuFirst) throw err;
      runRes = await runWhisperProcess(
        env.cliPath,
        resolvedModelPath,
        wavPath,
        outBase,
        lang,
        threads,
        false,
        offsetMs,
        job,
        (pct, currentText, words) => {
          emitProgress({
            requestId,
            progress: Math.min(95, 15 + Math.round(pct * 0.8)),
            currentText,
            words,
            phase: 'transcribing',
          });
        },
      );
    }

    emitProgress({
      requestId,
      progress: 96,
      currentText: runRes.streamedText,
      words: runRes.streamedWords,
      phase: 'parsing',
    });

    let finalText = runRes.streamedText;
    let finalWords = runRes.streamedWords;

    if (existsSync(runRes.jsonPath)) {
      const rawJson = await readFile(runRes.jsonPath, 'utf8');
      const parsedJson = JSON.parse(rawJson) as WhisperJsonOutput;
      const fromJson = parseWhisperJsonToWords(parsedJson, offsetMs);
      if (fromJson.words.length > 0 || fromJson.text) {
        finalText = fromJson.text;
        finalWords = fromJson.words;
      }
    }

    emitProgress({
      requestId,
      progress: 100,
      currentText: finalText,
      words: finalWords,
      phase: 'done',
    });

    return {
      ok: true,
      requestId,
      text: finalText,
      words: finalWords,
      modelPath: resolvedModelPath,
      cliPath: env.cliPath,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (job.abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return {
        ok: false,
        requestId,
        missingModel: false,
        canceled: true,
        modelDir: env.modelDir,
        message: '已取消离线语音识别。',
      };
    }
    return {
      ok: false,
      requestId,
      missingModel: false,
      modelDir: env.modelDir,
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    activeJobs.delete(requestId);
    await cleanupFiles(job.tempFiles);
  }
}

async function handleRun(
  requestId: string,
  action: string,
  payload: unknown,
  tempDir: string,
): Promise<unknown> {
  const opts = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  switch (action) {
    case 'status':
      return probeCapability();
    case 'discover':
      return discoverAsrEnvironment({
        customModelDir: typeof opts.customModelDir === 'string' ? opts.customModelDir : undefined,
        cliPath: typeof opts.cliPath === 'string' ? opts.cliPath : undefined,
      });
    case 'transcribe':
      return runTranscribe(requestId, opts, tempDir);
    default:
      throw new Error(`asrWorker 不支持的操作: ${action}`);
  }
}

function shutdownWorker(): void {
  for (const job of activeJobs.values()) {
    job.abortController.abort(createWorkerAbortError('离线语音识别已取消'));
    killWorkerProcessTree(job.proc);
    void cleanupFiles(job.tempFiles);
  }
  activeJobs.clear();
  process.exit(0);
}

process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as MainToWorkerMessage;

  if (msg.kind === 'ping') {
    sendWorkerMsg({ kind: 'pong', id: msg.id, capabilities: probeCapability() });
    return;
  }

  if (msg.kind === 'cancel') {
    const job = activeJobs.get(msg.requestId);
    if (job) {
      job.abortController.abort(createWorkerAbortError('离线语音识别已取消'));
      killWorkerProcessTree(job.proc);
      void cleanupFiles(job.tempFiles);
    }
    return;
  }

  if (msg.kind === 'shutdown') {
    shutdownWorker();
    return;
  }

  if (msg.kind === 'run') {
    void handleRun(msg.requestId, msg.action, msg.payload, msg.tempDir)
      .then((data) => {
        sendWorkerMsg({ kind: 'result', requestId: msg.requestId, ok: true, data });
      })
      .catch((err) => {
        sendWorkerMsg({
          kind: 'result',
          requestId: msg.requestId,
          ok: false,
          error: {
            message: err instanceof Error ? err.message : String(err),
            name: err instanceof Error ? err.name : 'Error',
          },
        });
      });
  }
});

registerWorkerLifecycle(shutdownWorker);

sendWorkerMsg({ kind: 'ready', pid: process.pid, capabilities: probeCapability() });
