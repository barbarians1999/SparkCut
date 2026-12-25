import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { TranscriptWord } from '../core/types';
import { getPlatformAdapter } from '../platform/index';
import { readEnvWithLegacy } from '../platform/processUtils';

export const ASR_UNAVAILABLE_MODEL_REASON =
  '本地模型未安装，该增强功能不可用，不影响剪辑与导出';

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

export interface WhisperJsonToken {
  text?: string;
  offsets?: { from?: number; to?: number };
}

export interface WhisperJsonSegment {
  text?: string;
  offsets?: { from?: number; to?: number };
  tokens?: WhisperJsonToken[];
}

export interface WhisperJsonOutput {
  transcription?: WhisperJsonSegment[];
}

const PREFERRED_MODEL_ORDER = [
  'ggml-large-v3-turbo',
  'ggml-medium',
  'ggml-small',
  'ggml-base',
  'ggml-tiny',
];

export function getDefaultAsrModelDir(): string {
  const dataDir = getPlatformAdapter().getDataDir();
  return path.join(dataDir, 'models', 'asr');
}

export function findExecutableInPath(names: readonly string[]): string | null {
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
  const envOverride = readEnvWithLegacy('ZRJD2_WHISPER_CLI_PATH', 'ZUOREN_WHISPER_BIN');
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

export function scoreModelName(fileName: string): number {
  const lower = fileName.toLowerCase();
  for (let i = 0; i < PREFERRED_MODEL_ORDER.length; i += 1) {
    if (lower.includes(PREFERRED_MODEL_ORDER[i]!)) return i;
  }
  return PREFERRED_MODEL_ORDER.length;
}

export function scanModelDir(dir: string): AsrModelEntry[] {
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

export function discoverAsrEnvironment(opts?: {
  customModelDir?: string;
  cliPath?: string;
}): AsrEnvironmentInfo {
  const defaultDir = getDefaultAsrModelDir();
  if (readEnvWithLegacy('ZRJD2_DISABLE_LOCAL_AI', 'ZUOREN_DISABLE_LOCAL_AI') === '1') {
    return {
      ready: false,
      cliPath: null,
      modelDir: opts?.customModelDir?.trim()
        ? path.normalize(opts.customModelDir.trim())
        : defaultDir,
      models: [],
      missingCli: true,
      missingModel: true,
      message: ASR_UNAVAILABLE_MODEL_REASON,
    };
  }

  const envModel = readEnvWithLegacy('ZRJD2_WHISPER_MODEL', 'ZUOREN_WHISPER_MODEL');
  const customDir =
    opts?.customModelDir?.trim() ||
    readEnvWithLegacy('ZRJD2_ASR_MODEL_DIR', 'ZUOREN_ASR_MODEL_DIR');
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

export function normalizeLanguage(language?: string): string {
  const raw = (language ?? 'zh').trim().toLowerCase();
  if (!raw || raw === 'auto' || raw === 'autodetect') return 'auto';
  if (raw.startsWith('zh') || raw === 'cmn' || raw === 'yue') return 'zh';
  if (raw.startsWith('en')) return 'en';
  return raw.slice(0, 4);
}

export function isSpecialWhisperToken(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return true;
  if (trimmed.startsWith('<|') && trimmed.endsWith('|>')) return true;
  return false;
}

export function distributeSegmentWords(
  segText: string,
  fromMs: number,
  toMs: number,
): TranscriptWord[] {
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

export function parseTimestampMs(raw: string): number {
  const m = /^(\d{2}):(\d{2}):(\d{2})[.,](\d{3})$/.exec(raw.trim());
  if (!m) return 0;
  return (
    Number(m[1]) * 3_600_000 +
    Number(m[2]) * 60_000 +
    Number(m[3]) * 1000 +
    Number(m[4])
  );
}
