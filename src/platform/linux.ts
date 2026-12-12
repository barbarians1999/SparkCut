import { execFile, execFileSync } from 'node:child_process';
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
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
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

function findInPosixPath(binName: string): string | null {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(':')) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.posix.join(trimmed, binName);
    if (existsSync(candidate)) return path.posix.normalize(candidate);
  }
  return null;
}

function findBundledOrKnownLinuxBin(binName: string): string | null {
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const known = [
    ...(resourcesPath ? [path.posix.join(resourcesPath, 'bin', 'linux', binName)] : []),
    path.posix.resolve(process.cwd(), 'resources', 'bin', 'linux', binName),
    path.posix.resolve(process.cwd(), 'assets', 'bin', 'linux', binName),
    `/usr/bin/${binName}`,
    `/usr/local/bin/${binName}`,
    `/snap/bin/${binName}`,
  ];
  for (const c of known) {
    if (existsSync(c)) return path.posix.normalize(c);
  }
  return null;
}

async function resolveLinuxBinary(envKey: string, binName: string): Promise<string> {
  const override = process.env[envKey]?.trim();
  if (override && existsSync(override)) return path.posix.normalize(override);

  const fromPath = findInPosixPath(binName);
  if (fromPath) return fromPath;

  const fromKnown = findBundledOrKnownLinuxBin(binName);
  if (fromKnown) return fromKnown;

  const whichRes = await execFileText('which', [binName], 4000);
  if (whichRes.ok) {
    const first = whichRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (first && existsSync(first)) return path.posix.normalize(first);
  }

  throw new Error(
    `找不到 ${binName}。请安装 FFmpeg（如 sudo apt install ffmpeg）或将其所在目录加入 PATH，或设置 ${envKey} 环境变量。`,
  );
}

function findVaapiRenderDevice(): string | null {
  const defaultDev = '/dev/dri/renderD128';
  if (existsSync(defaultDev)) return defaultDev;
  try {
    if (existsSync('/dev/dri')) {
      for (const entry of readdirSync('/dev/dri')) {
        if (entry.startsWith('renderD')) {
          return `/dev/dri/${entry}`;
        }
      }
    }
  } catch {
    // ignore inaccessible /dev/dri
  }
  return null;
}

async function testVideoEncoder(ffmpegPath: string, codec: string): Promise<boolean> {
  if (codec.endsWith('_vaapi')) {
    const dev = findVaapiRenderDevice();
    if (!dev) return false;
    const res = await execFileText(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-vaapi_device',
        dev,
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=256x256:r=30:d=0.1',
        '-vf',
        'format=nv12,hwupload',
        '-frames:v',
        '2',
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

let cachedFcListDirs: string[] | null = null;

function discoverFcListDirs(): string[] {
  if (cachedFcListDirs !== null) return cachedFcListDirs;
  if (process.platform !== 'linux') {
    cachedFcListDirs = [];
    return cachedFcListDirs;
  }
  try {
    const out = execFileSync('fc-list', ['-f', '%{file}\n'], {
      timeout: 800,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
    });
    const dirs = new Set<string>();
    for (const line of String(out ?? '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      dirs.add(path.posix.dirname(trimmed));
    }
    cachedFcListDirs = Array.from(dirs);
  } catch {
    cachedFcListDirs = [];
  }
  return cachedFcListDirs;
}

export function getLinuxDataDir(): string {
  const envDir = process.env.ZUOREN_DATA_DIR?.trim() || process.env.ZRJD2_DATA_DIR?.trim();
  if (envDir) return path.posix.resolve(envDir);
  const xdgDataHome =
    process.env.XDG_DATA_HOME?.trim() || path.posix.join(os.homedir(), '.local', 'share');
  return path.posix.join(xdgDataHome, 'ZuorenJiandao2');
}

export function getLinuxCacheDir(): string {
  const envCache = process.env.ZUOREN_CACHE_DIR?.trim() || process.env.ZRJD2_CACHE_DIR?.trim();
  if (envCache) return path.posix.resolve(envCache);
  const xdgCacheHome =
    process.env.XDG_CACHE_HOME?.trim() || path.posix.join(os.homedir(), '.cache');
  return path.posix.join(xdgCacheHome, 'ZuorenJiandao2');
}

export const linuxAdapter: PlatformAdapter = {
  platform: 'linux',

  getWindowChrome(): WindowChromeConfig {
    return {
      titleBarStyle: 'default',
      frame: true,
      backgroundColor: '#111214',
    };
  },

  async findFfmpeg(): Promise<string> {
    return resolveLinuxBinary('ZRJD2_FFMPEG_PATH', 'ffmpeg');
  },

  async findFfprobe(): Promise<string> {
    return resolveLinuxBinary('ZRJD2_FFPROBE_PATH', 'ffprobe');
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
    const candidates: HwDecodeMethod[] = ['vaapi', 'cuda', 'qsv', 'vulkan'];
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
    const hasEncoder = (name: string) => new RegExp(`\\b${name}\\b`).test(encText);

    const h264Candidates: HwEncodeCodec[] = ['h264_nvenc', 'h264_qsv', 'h264_vaapi', 'libx264'];
    const hevcCandidates: HwEncodeCodec[] = ['hevc_nvenc', 'hevc_qsv', 'hevc_vaapi', 'libx265'];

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

    const audio: HwAudioEncodeCodec = 'aac';
    return { h264: bestH264, hevc: bestHevc, available, audio };
  },

  getFontSearchDirs(): string[] {
    const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
    const xdgDataHome =
      process.env.XDG_DATA_HOME?.trim() || path.posix.join(os.homedir(), '.local', 'share');
    const base = [
      ...(resourcesPath
        ? [
            path.posix.join(resourcesPath, 'assets', 'fonts'),
            path.posix.join(resourcesPath, 'public', 'fonts'),
          ]
        : []),
      path.posix.resolve(process.cwd(), 'assets', 'fonts'),
      path.posix.resolve(process.cwd(), 'public', 'fonts'),
      '/usr/share/fonts',
      '/usr/local/share/fonts',
      path.posix.join(xdgDataHome, 'fonts'),
      path.posix.join(os.homedir(), '.local', 'share', 'fonts'),
      path.posix.join(os.homedir(), '.fonts'),
      ...discoverFcListDirs(),
    ];
    return Array.from(new Set(base.map((d) => path.posix.normalize(d))));
  },

  getDataDir(): string {
    return getLinuxDataDir();
  },

  normalizePath(input: string): string {
    const trimmed = input.trim();
    if (!trimmed) return trimmed;
    if (/^[a-zA-Z]+:\/\//.test(trimmed) || trimmed.startsWith('data:')) {
      return trimmed;
    }
    return path.posix.normalize(trimmed.replace(/\\/g, '/'));
  },
};
