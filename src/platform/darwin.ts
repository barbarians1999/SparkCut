import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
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

function resolveDarwinBinary(envKey: string, binName: string): string {
  const override = process.env[envKey]?.trim();
  if (override && existsSync(override)) return path.posix.normalize(override);

  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(':')) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.posix.join(trimmed, binName);
    if (existsSync(candidate)) return candidate;
  }

  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const known = [
    `/opt/homebrew/bin/${binName}`,
    `/usr/local/bin/${binName}`,
    ...(resourcesPath ? [path.posix.join(resourcesPath, 'bin', 'darwin', binName)] : []),
    path.posix.resolve(process.cwd(), 'resources', 'bin', 'darwin', binName),
  ];
  for (const c of known) {
    if (existsSync(c)) return c;
  }

  throw new Error(
    `Cannot find ${binName}. Install FFmpeg via Homebrew (brew install ffmpeg), set ${envKey}, or bundle resources/bin/darwin/${binName}.`,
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

export const darwinAdapter: PlatformAdapter = {
  platform: 'darwin',

  getWindowChrome(): WindowChromeConfig {
    return {
      titleBarStyle: 'hiddenInset',
      frame: true,
      backgroundColor: '#111214',
      trafficLightPosition: { x: 14, y: 14 },
    };
  },

  async findFfmpeg(): Promise<string> {
    return resolveDarwinBinary('ZRJD2_FFMPEG_PATH', 'ffmpeg');
  },

  async findFfprobe(): Promise<string> {
    return resolveDarwinBinary('ZRJD2_FFPROBE_PATH', 'ffprobe');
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
    const out: HwDecodeMethod[] = [];
    if (lines.has('videotoolbox')) out.push('videotoolbox');
    out.push('none');
    return out;
  },

  async probeHwEncode(ffmpegPath: string): Promise<HwEncodeProbeResult> {
    const encRes = await execFileText(ffmpegPath, ['-hide_banner', '-encoders'], 5000);
    const encText = encRes.stdout;
    const hasEncoder = (name: string) => new RegExp(`\\b${name}\\b`).test(encText);

    const available: HwEncodeCodec[] = [];
    let bestH264: HwEncodeCodec = 'libx264';
    if (hasEncoder('h264_videotoolbox') && (await testVideoEncoder(ffmpegPath, 'h264_videotoolbox'))) {
      available.push('h264_videotoolbox');
      bestH264 = 'h264_videotoolbox';
    }
    if (hasEncoder('libx264')) available.push('libx264');

    let bestHevc: HwEncodeCodec = 'libx265';
    if (hasEncoder('hevc_videotoolbox') && (await testVideoEncoder(ffmpegPath, 'hevc_videotoolbox'))) {
      available.push('hevc_videotoolbox');
      bestHevc = 'hevc_videotoolbox';
    }
    if (hasEncoder('libx265')) available.push('libx265');

    let audio: HwAudioEncodeCodec = 'aac';
    if (hasEncoder('aac_at') && (await testAudioEncoder(ffmpegPath, 'aac_at'))) {
      audio = 'aac_at';
    }

    return { h264: bestH264, hevc: bestHevc, available, audio };
  },

  getFontSearchDirs(): string[] {
    return [
      path.posix.resolve(process.cwd(), 'assets', 'fonts'),
      path.posix.resolve(process.cwd(), 'public', 'fonts'),
      '/System/Library/Fonts',
      '/Library/Fonts',
      path.posix.join(os.homedir(), 'Library', 'Fonts'),
    ];
  },

  getDataDir(): string {
    const envDir = process.env.ZRJD2_DATA_DIR?.trim();
    if (envDir) return path.posix.resolve(envDir);
    return path.posix.join(os.homedir(), 'Library', 'Application Support', 'ZuorenJiandao2');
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
