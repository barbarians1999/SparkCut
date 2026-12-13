import { darwinAdapter } from './darwin';
import { linuxAdapter } from './linux';
import type { HwPolicy, PlatformAdapter } from './types';
import { win32Adapter } from './win32';

export * from './types';
export { win32Adapter } from './win32';
export { darwinAdapter } from './darwin';
export { linuxAdapter } from './linux';

export function getPlatformAdapter(): PlatformAdapter {
  const platform = typeof process !== 'undefined' ? process.platform : 'win32';
  if (platform === 'darwin') return darwinAdapter;
  if (platform === 'linux') return linuxAdapter;
  return win32Adapter;
}

export const platformAdapter: PlatformAdapter = getPlatformAdapter();

let cachedHwPolicy: HwPolicy | null = null;
let pendingHwPolicy: Promise<HwPolicy> | null = null;

export function clearHwPolicyCache(): void {
  cachedHwPolicy = null;
  pendingHwPolicy = null;
}

export async function probeHwPolicy(forceRefresh = false): Promise<HwPolicy> {
  if (!forceRefresh && cachedHwPolicy) return cachedHwPolicy;
  if (!forceRefresh && pendingHwPolicy) return pendingHwPolicy;

  pendingHwPolicy = (async () => {
    const adapter = getPlatformAdapter();
    const [ffmpegPath, ffprobePath] = await Promise.all([
      adapter.findFfmpeg(),
      adapter.findFfprobe(),
    ]);
    const [hwDecode, hwEncode] = await Promise.all([
      adapter.probeHwDecode(ffmpegPath),
      adapter.probeHwEncode(ffmpegPath),
    ]);
    const policy: HwPolicy = {
      platform: adapter.platform,
      ffmpegPath,
      ffprobePath,
      hwDecode,
      hwEncodeH264: hwEncode.h264,
      hwEncodeHevc: hwEncode.hevc,
      availableEncoders: hwEncode.available,
      audioEncoder: hwEncode.audio,
      probedAt: new Date().toISOString(),
    };
    cachedHwPolicy = policy;
    pendingHwPolicy = null;
    return policy;
  })().catch((err) => {
    pendingHwPolicy = null;
    throw err;
  });

  return pendingHwPolicy;
}
