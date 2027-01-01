export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const PROJECT_PLAYHEAD_STORAGE_PREFIX = 'zrjd.projectPlayhead.v1:';

export interface ProjectPlayheadSnapshot {
  activeTimelineId: string;
  frames: Record<string, number>;
  updatedAt: number;
}

export interface PlayheadOwner {
  projectId: string | null;
  timelineId: string | null;
}

const memoryCache = new Map<string, ProjectPlayheadSnapshot>();

function resolveStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function getPlayheadBridge(): {
  savePlayheadState?: (projectId: string, timelineId: string, frame: number) => void;
  clearPlayheadState?: (projectId: string) => Promise<{ ok: boolean } | void>;
} | null {
  if (typeof window === 'undefined') return null;
  return (window as { zrjdApi?: {
    savePlayheadState?: (projectId: string, timelineId: string, frame: number) => void;
    clearPlayheadState?: (projectId: string) => Promise<{ ok: boolean } | void>;
  } }).zrjdApi ?? null;
}

function normalizeSnapshot(raw: unknown): ProjectPlayheadSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsed = raw as Partial<ProjectPlayheadSnapshot>;
  if (typeof parsed.activeTimelineId !== 'string' || !parsed.activeTimelineId) return null;
  const rawFrames = parsed.frames;
  if (!rawFrames || typeof rawFrames !== 'object' || Array.isArray(rawFrames)) return null;
  const frames: Record<string, number> = {};
  for (const [tid, val] of Object.entries(rawFrames)) {
    if (typeof tid === 'string' && tid && typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      frames[tid] = Math.round(val);
    }
  }
  const updatedAt =
    typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
      ? parsed.updatedAt
      : 0;
  return {
    activeTimelineId: parsed.activeTimelineId,
    frames,
    updatedAt,
  };
}

function cloneSnapshot(snap: ProjectPlayheadSnapshot): ProjectPlayheadSnapshot {
  return {
    activeTimelineId: snap.activeTimelineId,
    frames: { ...snap.frames },
    updatedAt: snap.updatedAt,
  };
}

function mergeSnapshots(
  a: ProjectPlayheadSnapshot | null,
  b: ProjectPlayheadSnapshot | null,
): ProjectPlayheadSnapshot | null {
  if (!a && !b) return null;
  if (!a) return cloneSnapshot(b!);
  if (!b) return cloneSnapshot(a);
  const older = a.updatedAt <= b.updatedAt ? a : b;
  const newer = a.updatedAt <= b.updatedAt ? b : a;
  return {
    activeTimelineId: newer.activeTimelineId,
    frames: {
      ...older.frames,
      ...newer.frames,
    },
    updatedAt: newer.updatedAt,
  };
}

function readSnapshotFromStorage(
  projectId: string,
  store: StorageLike | null,
): ProjectPlayheadSnapshot | null {
  if (!store) return null;
  try {
    const raw = store.getItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}${projectId}`);
    if (!raw) return null;
    return normalizeSnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function shouldPersistPlayheadForOwner(
  owner: PlayheadOwner,
  projectId: string | null | undefined,
  timelineId: string | null | undefined,
): boolean {
  return Boolean(
    projectId && timelineId && owner.projectId === projectId && owner.timelineId === timelineId,
  );
}

export function clampRestoredPlayheadFrame(frame: unknown, maxFrame: number): number {
  const safeMax = Number.isFinite(maxFrame) ? Math.max(0, Math.floor(maxFrame)) : 0;
  if (typeof frame !== 'number' || !Number.isFinite(frame) || frame <= 0) {
    return 0;
  }
  return Math.min(safeMax, Math.round(frame));
}

export function hydrateProjectPlayheadCache(
  map: Record<string, ProjectPlayheadSnapshot> | null | undefined,
): void {
  if (!map || typeof map !== 'object') return;
  for (const [projectId, raw] of Object.entries(map)) {
    if (!projectId) continue;
    mergeProjectPlayheadSnapshot(projectId, raw);
  }
}

export function mergeProjectPlayheadSnapshot(
  projectId: string,
  snapshot: ProjectPlayheadSnapshot | null | undefined,
): ProjectPlayheadSnapshot | null {
  if (!projectId) return null;
  const incoming = normalizeSnapshot(snapshot);
  const store = resolveStorage();
  const local = readSnapshotFromStorage(projectId, store);
  const cached = memoryCache.get(projectId) ?? null;
  const merged = mergeSnapshots(mergeSnapshots(local, cached), incoming);
  if (merged) {
    memoryCache.set(projectId, merged);
    if (store) {
      try {
        store.setItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}${projectId}`, JSON.stringify(merged));
      } catch {
        // ignore storage failures
      }
    }
    return cloneSnapshot(merged);
  }
  return null;
}

export function loadProjectPlayheadState(
  projectId: string,
  storage?: StorageLike,
): ProjectPlayheadSnapshot | null {
  if (!projectId) return null;
  const store = resolveStorage(storage);
  if (storage) {
    return readSnapshotFromStorage(projectId, store);
  }
  const local = readSnapshotFromStorage(projectId, store);
  const cached = memoryCache.get(projectId) ?? null;
  const merged = mergeSnapshots(local, cached);
  if (merged) {
    memoryCache.set(projectId, merged);
    return cloneSnapshot(merged);
  }
  return null;
}

export function saveProjectPlayheadState(
  projectId: string,
  timelineId: string,
  frame: number,
  storage?: StorageLike,
): ProjectPlayheadSnapshot | null {
  if (!projectId || !timelineId) return null;
  const store = resolveStorage(storage);
  const clampedFrame = clampRestoredPlayheadFrame(frame, Number.MAX_SAFE_INTEGER);
  const existing = storage
    ? readSnapshotFromStorage(projectId, store)
    : loadProjectPlayheadState(projectId);
  const nextFrames: Record<string, number> = { ...(existing?.frames ?? {}) };
  nextFrames[timelineId] = clampedFrame;
  const snapshot: ProjectPlayheadSnapshot = {
    activeTimelineId: timelineId,
    frames: nextFrames,
    updatedAt: Date.now(),
  };

  if (storage) {
    if (!store) return null;
    try {
      store.setItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}${projectId}`, JSON.stringify(snapshot));
      return snapshot;
    } catch {
      return null;
    }
  }

  memoryCache.set(projectId, cloneSnapshot(snapshot));
  if (store) {
    try {
      store.setItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}${projectId}`, JSON.stringify(snapshot));
    } catch {
      // ignore storage failures
    }
  }
  try {
    getPlayheadBridge()?.savePlayheadState?.(projectId, timelineId, clampedFrame);
  } catch {
    // ignore IPC failures
  }
  return snapshot;
}

export function clearProjectPlayheadState(projectId: string, storage?: StorageLike): void {
  if (!projectId) return;
  const store = resolveStorage(storage);
  if (storage) {
    try {
      store?.removeItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}${projectId}`);
    } catch {
      // ignore storage failures
    }
    return;
  }
  memoryCache.delete(projectId);
  try {
    store?.removeItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}${projectId}`);
  } catch {
    // ignore storage failures
  }
  try {
    void getPlayheadBridge()?.clearPlayheadState?.(projectId)?.catch?.(() => {});
  } catch {
    // ignore IPC failures
  }
}

export function resolveRestoredProjectPlayhead(
  saved: ProjectPlayheadSnapshot | null,
  defaultTimelineId: string,
  availableTimelineIds: readonly string[],
  getMaxFrame: (timelineId: string) => number,
): { timelineId: string; frame: number } {
  const timelineId =
    saved?.activeTimelineId && availableTimelineIds.includes(saved.activeTimelineId)
      ? saved.activeTimelineId
      : availableTimelineIds.includes(defaultTimelineId)
        ? defaultTimelineId
        : availableTimelineIds[0] ?? defaultTimelineId;

  const rawFrame = saved?.frames?.[timelineId] ?? 0;
  const frame = clampRestoredPlayheadFrame(rawFrame, getMaxFrame(timelineId));
  return { timelineId, frame };
}
