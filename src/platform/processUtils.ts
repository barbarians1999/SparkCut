import { execFile, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, type Dirent } from 'node:fs';
import { readdir, realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

export interface ExecFileTextResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly ok: boolean;
}

export const SUPPORTED_MEDIA_EXTS: ReadonlySet<string> = new Set([
  '.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v',
  '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif',
  '.gif', '.svg',
  '.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg', '.opus',
]);

export const DEFAULT_IGNORED_DIR_NAMES: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
]);

export function createAbortError(message = 'Aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function killProcessTree(proc: ChildProcess | null | undefined): void {
  if (!proc) return;
  const pid = proc.pid;
  if (process.platform === 'win32' && pid) {
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch {
      // ignore
    }
    return;
  }
  try {
    if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
      proc.kill('SIGKILL');
    }
  } catch {
    // ignore
  }
}

export function execFileText(
  bin: string,
  args: readonly string[],
  timeoutMs = 10_000,
  opts?: { maxBuffer?: number; rejectOnEnoent?: boolean },
): Promise<ExecFileTextResult> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      [...args],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: opts?.maxBuffer ?? 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (opts?.rejectOnEnoent && err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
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
          ok: !err,
        });
      },
    );
  });
}

export async function unlinkWithRetry(filePath: string, retries = 4): Promise<void> {
  const attempts = Math.max(1, Math.round(retries));
  const baseDelays = [0, 20, 60, 120];
  for (let i = 0; i < attempts; i += 1) {
    const delay = i < baseDelays.length ? baseDelays[i]! : 150;
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay));
    }
    try {
      await unlink(filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return;
      if (i === attempts - 1) return;
    }
  }
}

export function readPackageVersion(startDir?: string): string {
  const candidates = [
    ...(startDir ? [path.join(startDir, 'package.json')] : []),
    path.join(process.cwd(), 'package.json'),
    path.resolve(import.meta.dirname ?? process.cwd(), '../../package.json'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf8')) as { version?: string };
        if (typeof parsed.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim();
        }
      } catch {
        // ignore
      }
    }
  }
  return '0.3.4';
}

export function isOrphanTempFilename(name: string): boolean {
  return (
    name.startsWith('.tmp-') ||
    name.startsWith('.grid-') ||
    name.startsWith('edit.lock.tmp.') ||
    /\.tmp(?:-[^.]+)?\.[^.]+$/i.test(name) ||
    /\.tmp(?:-.*)?$/i.test(name)
  );
}

export async function scanMediaFilesRecursive(
  rootDir: string,
  ignoredNames: ReadonlySet<string> = DEFAULT_IGNORED_DIR_NAMES,
  opts?: {
    recursive?: boolean;
    allowedExts?: ReadonlySet<string> | null;
    throwOnRootError?: boolean;
  },
): Promise<string[]> {
  const recursive = opts?.recursive !== false;
  const allowedExts =
    opts?.allowedExts === undefined ? SUPPORTED_MEDIA_EXTS : opts.allowedExts;
  const throwOnRootError = opts?.throwOnRootError === true;
  const visitedRealDirs = new Set<string>();
  const out: string[] = [];

  const walk = async (dirPath: string, isRoot: boolean): Promise<void> => {
    let realDir: string;
    let entries: Dirent[];
    if (isRoot && throwOnRootError) {
      realDir = await realpath(dirPath);
      if (visitedRealDirs.has(realDir)) return;
      visitedRealDirs.add(realDir);
      entries = await readdir(dirPath, { withFileTypes: true });
    } else {
      try {
        realDir = await realpath(dirPath);
        if (visitedRealDirs.has(realDir)) return;
        visitedRealDirs.add(realDir);
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (ignoredNames.has(entry.name)) continue;
        if (recursive) {
          await walk(full, false);
        }
      } else if (entry.isSymbolicLink()) {
        const st = await stat(full).catch(() => null);
        if (!st) continue;
        if (st.isDirectory()) {
          if (ignoredNames.has(entry.name)) continue;
          if (recursive) {
            await walk(full, false);
          }
        } else if (st.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!allowedExts || allowedExts.has(ext)) {
            out.push(full);
          }
        }
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!allowedExts || allowedExts.has(ext)) {
          out.push(full);
        }
      }
    }
  };

  await walk(rootDir, true);
  return out;
}

export function streamSha1Hex(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha1');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => {
      hash.update(chunk);
    });
    stream.on('error', (err) => {
      stream.destroy();
      reject(err);
    });
    stream.on('end', () => {
      resolve(hash.digest('hex'));
    });
  });
}

export function readEnvWithLegacy(primaryKey: string, legacyKey: string): string | undefined {
  const primary = process.env[primaryKey]?.trim();
  if (primary) return primary;
  const legacy = process.env[legacyKey]?.trim();
  return legacy || undefined;
}
