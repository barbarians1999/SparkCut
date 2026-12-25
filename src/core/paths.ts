import os from 'node:os';
import path from 'node:path';
import { getPlatformAdapter } from '../platform/index';

export function sanitizeId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`非法工程标识: ${raw}`);
  }
  return cleaned;
}

/**
 * Zone 1: User Data Root (projects `.zrjd2`, `app-settings.json`, `fonts/`, `ai-config.enc`).
 * Respects explicit `dataDir`, then `ZUOREN_DATA_DIR`, then `ZRJD2_DATA_DIR`,
 * then OS-specific user data directory from `PlatformAdapter.getDataDir()`.
 */
export function resolveUserDataRoot(dataDir?: string): string {
  const explicit = dataDir?.trim();
  if (explicit) return path.resolve(explicit);
  const envDir = process.env.ZUOREN_DATA_DIR?.trim() || process.env.ZRJD2_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  return path.resolve(getPlatformAdapter().getDataDir());
}

export function resolveDataRoot(dataDir?: string): string {
  return resolveUserDataRoot(dataDir);
}

/**
 * Zone 2: Rebuildable Cache Root (`proxies/`, `filmstrips/`, `waveforms/`, `image-compat/`, `metadata-index.sqlite`).
 * Respects explicit `cacheDir`, then `ZUOREN_CACHE_DIR` / `ZRJD2_CACHE_DIR`.
 * When `dataDir` / `ZUOREN_DATA_DIR` / `ZRJD2_DATA_DIR` is explicitly overridden without an explicit cache dir,
 * scopes cache to `<userDataRoot>/.rebuildable-cache` so isolated tests do not pollute the real OS cache.
 * Otherwise uses an OS-appropriate cache directory physically separated from `resolveUserDataRoot()`.
 */
export function resolveRebuildableCacheRoot(cacheDir?: string, dataDir?: string): string {
  const explicitCache = cacheDir?.trim();
  if (explicitCache) return path.resolve(explicitCache);

  const envCache = process.env.ZUOREN_CACHE_DIR?.trim() || process.env.ZRJD2_CACHE_DIR?.trim();
  if (envCache) return path.resolve(envCache);

  const hasExplicitDataOverride = Boolean(
    dataDir?.trim() || process.env.ZUOREN_DATA_DIR?.trim() || process.env.ZRJD2_DATA_DIR?.trim(),
  );
  if (hasExplicitDataOverride) {
    return path.join(resolveUserDataRoot(dataDir), '.rebuildable-cache');
  }

  if (process.platform === 'linux') {
    const xdgCache =
      process.env.XDG_CACHE_HOME?.trim() || path.posix.join(os.homedir(), '.cache');
    return path.posix.join(xdgCache, 'ZuorenJiandao2');
  }
  if (process.platform === 'darwin') {
    return path.posix.join(os.homedir(), 'Library', 'Caches', 'ZuorenJiandao2');
  }
  const localAppData =
    process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'ZuorenJiandao2-Cache');
}

/**
 * Zone 3: Managed Test Root (isolated test projects, temporary frames, and automated test artifacts).
 * Respects `ZUOREN_TEST_ROOT` / `ZRJD2_TEST_ROOT`, defaulting to `<os.tmpdir()>/zrjd2-test-root`.
 */
export function resolveManagedTestRoot(subDir?: string): string {
  const envRoot = process.env.ZUOREN_TEST_ROOT?.trim() || process.env.ZRJD2_TEST_ROOT?.trim();
  const base = envRoot ? path.resolve(envRoot) : path.join(os.tmpdir(), 'zrjd2-test-root');
  if (!subDir?.trim()) return base;
  return path.join(base, sanitizeId(subDir));
}
