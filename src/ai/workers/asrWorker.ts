import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TranscriptWord } from '../../core/types';
import { getPlatformAdapter } from '../../platform/index';
import type {
  CapabilityProbeInfo,
  LocalAiCapability,
  MainToWorkerMessage,
  WorkerToMainMessage,
} from '../workerSupervisor';

const UNAVAILABLE_MODEL_REASON =
  '本地模型未安装，该增强功能不可用，不影响剪辑与导出';

interface AsrModelEntry {
  name: string;
  path: string;
  sizeBytes: number;
}

interface AsrEnvironmentInfo {
  ready: boolean;
  cliPath: string | null;
  modelDir: string;
  customModelDir?: string;
  models: AsrModelEntry[];
  missingCli: boolean;
  missingModel: boolean;
  message: string;
}

interface ActiveWorkerJob {
  abortController: AbortController;
  proc: ChildProcess | null;
  tempFiles: Set<string>;
}

const activeJobs = new Map<string, ActiveWorkerJob>();

function sendMsg(msg: WorkerToMainMessage): void {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function createAbortError(message = '离线语音识别已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function killProcessTree(proc: ChildProcess | null): void {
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

async function cleanupFiles(paths: Iterable<string>): Promise<void> {
  await Promise.all(
    [...paths].map((p) =>
      unlink(p).catch(() => {
        // ignore
      }),
    ),
  );
}

function getDefaultAsrModelDir(): string {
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

function findLocalAsrCli(customCliPath?: string): string | null {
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

const PREFERRED_MODEL_ORDER = [
  'ggml-large-v3-turbo',
  'ggml-medium',
  'ggml-small',
  'ggml-base',
  'ggml-tiny',
];

function scoreModelName(fileName: string): number {
  const lower = fileName.toLowerCase();
  for (let i = 0; i < PREFERRED_MODEL_ORDER.length; i += 1) {
    if (lower.includes(PREFERRED_MODEL_ORDER[i]!)) return i;
  }
  return PREFERRED_MODEL_ORDER.length;
}

function scanModelDir(dir: string): AsrModelEntry[] {
  if (!dir || !existsSync(dir)) return [];
  const entries: AsrModelEntry[] = [];
  try {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      if (!dirent.isFile()) continue;
      if (!dirent.name.toLowerCase().endsWith('.bin')) continue;
      const fullPath = path.join(dir, dirent.name);
      try {
        const st = statSync(fullPath);
        if (st.size > 1024 * 1024) {
          entries.push({
            name: dirent.name,
            path: path.normalize(fullPath),
            sizeBytes: st.size,
          });
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return entries.sort(
    (a, b) => scoreModelName(a.name) - scoreModelName(b.name) || a.name.localeCompare(b.name),
  );
}

function discoverAsrEnvironment(opts?: {
  customModelDir?: string;
  cliPath?: string;
}): AsrEnvironmentInfo {
  const defaultDir = getDefaultAsrModelDir();
  if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
    return {
      ready: false,
      cliPath: null,
      modelDir: opts?.customModelDir?.trim()
        ? path.normalize(opts.customModelDir.trim())
        : defaultDir,
      models: [],
      missingCli: true,
      missingModel: true,
      message: UNAVAILABLE_MODEL_REASON,
    };
  }

  const envModel = process.env.ZUOREN_WHISPER_MODEL?.trim();
  const customDir = opts?.customModelDir?.trim() || process.env.ZRJD2_ASR_MODEL_DIR?.trim();
  const dirsToScan = [
    ...(customDir ? [path.normalize(customDir)] : []),
    defaultDir,
  ];
  const seenPaths = new Set<string>();
  const models: AsrModelEntry[] = [];

  if (envModel && existsSync(envModel)) {
    try {
      const st = statSync(envModel);
      if (st.isFile()) {
        const norm = path.normalize(envModel);
        seenPaths.add(norm);
        models.push({
          name: path.basename(norm),
          path: norm,
          sizeBytes: st.size,
        });
      } else if (st.isDirectory()) {
        dirsToScan.unshift(path.normalize(envModel));
      }
    } catch {
      // ignore
    }
  }

  for (const dir of dirsToScan) {
    for (const m of scanModelDir(dir)) {
      if (!seenPaths.has(m.path)) {
        seenPaths.add(m.path);
        models.push(m);
      }
    }
  }

  const cliPath = findLocalAsrCli(opts?.cliPath);
  const missingCli = !cliPath;
  const missingModel = models.length === 0;
  const ready = !missingCli && !missingModel;
  const activeModelDir = customDir ? path.normalize(customDir) : defaultDir;

  let message = '本机离线语音识别环境已就绪。';
  if (missingCli && missingModel) {
    message = `尚未安装离线语音识别程序和语音模型包。请将识别程序（${process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'}）以及离线语音模型（如 ggml-small.bin）放入：${activeModelDir}`;
  } else if (missingCli) {
    message = `已找到语音模型，但缺少离线识别程序（${process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'}）。请将程序放到：${activeModelDir}`;
  } else if (missingModel) {
    message = `尚未放入离线语音模型包（ggml-*.bin）。请将离线模型文件放入：${activeModelDir}，或在工作台选择已有模型文件夹。`;
  }

  return {
    ready,
    cliPath,
    modelDir: activeModelDir,
    ...(customDir ? { customModelDir: path.normalize(customDir) } : {}),
    models,
    missingCli,
    missingModel,
    message,
  };
}

function probeCapability(): Partial<Record<LocalAiCapability, CapabilityProbeInfo>> {
  const env = discoverAsrEnvironment();
  return {
    asr: env.ready
      ? { available: true }
      : { available: false, reason: UNAVAILABLE_MODEL_REASON },
  };
}

function normalizeLanguage(language?: string): string {
  const raw = (language ?? 'zh').trim().toLowerCase();
  if (!raw || raw === 'auto' || raw === 'autodetect') return 'auto';
  if (raw.startsWith('zh') || raw === 'cmn' || raw === 'yue') return 'zh';
  if (raw.startsWith('en')) return 'en';
  return raw.slice(0, 4);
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

function parseWhisperJsonToWords(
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

  return { text: lines.join('\n'), words };
}

function parseTimestampMs(raw: string): number {
  const m = /^(\d{2}):(\d{2}):(\d{2})[.,](\d{3})$/.exec(raw.trim());
  if (!m) return 0;
  return (
    Number(m[1]) * 3_600_000 +
    Number(m[2]) * 60_000 +
    Number(m[3]) * 1000 +
    Number(m[4])
  );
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
      reject(createAbortError());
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

    const onAbort = () => killProcessTree(proc);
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
        reject(createAbortError());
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
      reject(createAbortError());
      return;
    }
    const args = [
      '-m',
      modelPath,
      '-f',
      wavPath,
      '-t',
      String(Math.max(1, Math.min(16, Math.round(threads)))),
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
        const pct = Math.max(0, Math.min(100, Math.round(Number(progMatch[1]))));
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

    const onAbort = () => killProcessTree(proc);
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
        reject(createAbortError());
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
    sendMsg({ kind: 'progress', requestId, event });
  };

  try {
    const ffmpegPath =
      typeof options.ffmpegPath === 'string' && options.ffmpegPath
        ? options.ffmpegPath
        : await adapter.findFfmpeg();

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
        : Math.min(8, Math.max(2, os.cpus().length - 1));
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
    job.abortController.abort(createAbortError());
    killProcessTree(job.proc);
    void cleanupFiles(job.tempFiles);
  }
  activeJobs.clear();
  process.exit(0);
}

process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as MainToWorkerMessage;

  if (msg.kind === 'ping') {
    sendMsg({ kind: 'pong', id: msg.id, capabilities: probeCapability() });
    return;
  }

  if (msg.kind === 'cancel') {
    const job = activeJobs.get(msg.requestId);
    if (job) {
      job.abortController.abort(createAbortError());
      killProcessTree(job.proc);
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
        sendMsg({ kind: 'result', requestId: msg.requestId, ok: true, data });
      })
      .catch((err) => {
        sendMsg({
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

process.on('SIGTERM', shutdownWorker);
process.on('SIGINT', shutdownWorker);

sendMsg({ kind: 'ready', pid: process.pid, capabilities: probeCapability() });
