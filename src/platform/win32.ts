import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  HwAudioEncodeCodec,
  HwDecodeMethod,
  HwEncodeCodec,
  HwEncodeProbeResult,
  PlatformAdapter,
  WindowChromeConfig,
} from './types';

function execFileText(
  bin: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

function findInEnvPath(exeName: string): string | null {
  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  for (const dir of pathEnv.split(';')) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.join(trimmed, exeName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findBundledBin(exeName: string): string | null {
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const roots = [
    ...(resourcesPath ? [path.join(resourcesPath, 'bin', 'win32')] : []),
    path.resolve(process.cwd(), 'resources', 'bin', 'win32'),
    path.resolve(process.cwd(), 'assets', 'bin', 'win32'),
  ];
  for (const dir of roots) {
    const candidate = path.join(dir, exeName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findKnownWindowsFfmpegDir(exeName: string): string | null {
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const directCandidates = [
    path.join(localAppData, 'Programs', 'ffmpeg', 'bin', exeName),
    path.join(os.homedir(), 'scoop', 'shims', exeName),
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'ffmpeg', 'bin', exeName),
    path.join('C:\\ffmpeg', 'bin', exeName),
  ];
  for (const c of directCandidates) {
    if (existsSync(c)) return c;
  }
  const ffmpegProgramsRoot = path.join(localAppData, 'Programs', 'ffmpeg');
  if (existsSync(ffmpegProgramsRoot)) {
    try {
      for (const entry of readdirSync(ffmpegProgramsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const nested = path.join(ffmpegProgramsRoot, entry.name, 'bin', exeName);
        if (existsSync(nested)) return nested;
      }
    } catch {
      // ignore unreadable dir
    }
  }
  return null;
}

async function resolveWindowsBinary(
  envKey: string,
  exeName: string,
): Promise<string> {
  const override = process.env[envKey]?.trim();
  if (override && existsSync(override)) return path.normalize(override);

  const fromPath = findInEnvPath(exeName);
  if (fromPath) return path.normalize(fromPath);

  const fromBundled = findBundledBin(exeName);
  if (fromBundled) return path.normalize(fromBundled);

  const fromKnown = findKnownWindowsFfmpegDir(exeName);
  if (fromKnown) return path.normalize(fromKnown);

  const whereRes = await execFileText('where.exe', [exeName], 4000);
  if (whereRes.ok) {
    const first = whereRes.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first && existsSync(first)) return path.normalize(first);
  }

  throw new Error(
    `找不到 ${exeName}。请将 FFmpeg bin 目录加入 PATH，或设置 ${envKey} 环境变量，或放置到 resources/bin/win32/${exeName}。`,
  );
}

async function testVideoEncoder(ffmpegPath: string, codec: string): Promise<boolean> {
  const res = await execFileText(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=256x256:r=30:d=0.1',
      '-frames:v',
      '2',
      '-pix_fmt',
      'yuv420p',
      '-c:v',
      codec,
      '-f',
      'null',
      '-',
    ],
    8000,
  );
  return res.ok;
}

async function testAudioEncoder(ffmpegPath: string, codec: string): Promise<boolean> {
  const res = await execFileText(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo',
      '-t',
      '0.05',
      '-c:a',
      codec,
      '-f',
      'null',
      '-',
    ],
    8000,
  );
  return res.ok;
}

export const win32Adapter: PlatformAdapter = {
  platform: 'win32',

  getWindowChrome(): WindowChromeConfig {
    return {
      titleBarStyle: 'hidden',
      frame: false,
      backgroundColor: '#111214',
    };
  },

  async findFfmpeg(): Promise<string> {
    return resolveWindowsBinary('ZRJD2_FFMPEG_PATH', 'ffmpeg.exe');
  },

  async findFfprobe(): Promise<string> {
    return resolveWindowsBinary('ZRJD2_FFPROBE_PATH', 'ffprobe.exe');
  },

  async probeHwDecode(ffmpegPath: string): Promise<HwDecodeMethod[]> {
    const res = await execFileText(ffmpegPath, ['-hide_banner', '-hwaccels'], 5000);
    if (!res.ok) return ['none'];
    const lines = new Set(
      res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim().toLowerCase())
        .filter(Boolean),
    );
    const candidates: HwDecodeMethod[] = ['d3d11va', 'dxva2', 'd3d12va'];
    const supported: HwDecodeMethod[] = [];
    for (const hw of candidates) {
      if (lines.has(hw)) supported.push(hw);
    }
    supported.push('none');
    return supported;
  },

  async probeHwEncode(ffmpegPath: string): Promise<HwEncodeProbeResult> {
    const encRes = await execFileText(ffmpegPath, ['-hide_banner', '-encoders'], 5000);
    const encText = encRes.stdout;
    const hasEncoder = (name: string) =>
      new RegExp(`\\b${name}\\b`).test(encText);

    const h264Candidates: HwEncodeCodec[] = [
      'h264_amf',
      'h264_nvenc',
      'h264_qsv',
      'h264_mf',
      'libx264',
    ];
    const hevcCandidates: HwEncodeCodec[] = [
      'hevc_amf',
      'hevc_nvenc',
      'hevc_qsv',
      'hevc_mf',
      'libx265',
    ];

    const available: HwEncodeCodec[] = [];
    let bestH264: HwEncodeCodec = 'libx264';
    let foundH264 = false;
    for (const codec of h264Candidates) {
      if (!hasEncoder(codec)) continue;
      if (codec === 'libx264') {
        available.push(codec);
        if (!foundH264) bestH264 = codec;
        continue;
      }
      if (await testVideoEncoder(ffmpegPath, codec)) {
        available.push(codec);
        if (!foundH264) {
          bestH264 = codec;
          foundH264 = true;
        }
      }
    }

    let bestHevc: HwEncodeCodec = 'libx265';
    let foundHevc = false;
    for (const codec of hevcCandidates) {
      if (!hasEncoder(codec)) continue;
      if (codec === 'libx265') {
        available.push(codec);
        if (!foundHevc) bestHevc = codec;
        continue;
      }
      if (await testVideoEncoder(ffmpegPath, codec)) {
        available.push(codec);
        if (!foundHevc) {
          bestHevc = codec;
          foundHevc = true;
        }
      }
    }

    let audio: HwAudioEncodeCodec = 'aac';
    if (hasEncoder('aac_mf') && (await testAudioEncoder(ffmpegPath, 'aac_mf'))) {
      audio = 'aac_mf';
    }

    return { h264: bestH264, hevc: bestHevc, available, audio };
  },

  getFontSearchDirs(): string[] {
    const winDir = process.env.WINDIR ?? 'C:\\Windows';
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
    return [
      ...(resourcesPath
        ? [path.join(resourcesPath, 'assets', 'fonts'), path.join(resourcesPath, 'public', 'fonts')]
        : []),
      path.resolve(process.cwd(), 'assets', 'fonts'),
      path.resolve(process.cwd(), 'public', 'fonts'),
      path.join(winDir, 'Fonts'),
      path.join(localAppData, 'Microsoft', 'Windows', 'Fonts'),
    ];
  },

  getDataDir(): string {
    const envDir = process.env.ZRJD2_DATA_DIR?.trim();
    if (envDir) return path.resolve(envDir);
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'ZuorenJiandao2');
  },

  normalizePath(input: string): string {
    const trimmed = input.trim();
    if (!trimmed) return trimmed;
    if (/^[a-zA-Z]+:\/\//.test(trimmed) || trimmed.startsWith('data:')) {
      return trimmed;
    }
    return path.win32.normalize(trimmed.replace(/\//g, '\\'));
  },
};
