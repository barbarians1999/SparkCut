export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const PROJECT_PLAYHEAD_STORAGE_PREFIX = 'zrjd.projectPlayhead.v1:';

export interface ProjectPlayheadSnapshot {
  activeTimelineId: string;
  frames: Record<string, number>;
  updatedAt: number;
}

function resolveStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function clampRestoredPlayheadFrame(frame: unknown, maxFrame: number): number {
  const safeMax = Number.isFinite(maxFrame) ? Math.max(0, Math.floor(maxFrame)) : 0;
  if (typeof frame !== 'number' || !Number.isFinite(frame) || frame <= 0) {
    return 0;
  }
  return Math.min(safeMax, Math.round(frame));
}

export function loadProjectPlayheadState(
  projectId: string,
  storage?: StorageLike,
): ProjectPlayheadSnapshot | null {
  if (!projectId) return null;
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}${projectId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ProjectPlayheadSnapshot> | null;
    if (!parsed || typeof parsed !== 'object') return null;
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
  } catch {
    return null;
  }
}

export function saveProjectPlayheadState(
  projectId: string,
  timelineId: string,
  frame: number,
  storage?: StorageLike,
): ProjectPlayheadSnapshot | null {
  if (!projectId || !timelineId) return null;
  const store = resolveStorage(storage);
  if (!store) return null;
  const existing = loadProjectPlayheadState(projectId, store);
  const nextFrames: Record<string, number> = { ...(existing?.frames ?? {}) };
  nextFrames[timelineId] = clampRestoredPlayheadFrame(frame, Number.MAX_SAFE_INTEGER);
  const snapshot: ProjectPlayheadSnapshot = {
    activeTimelineId: timelineId,
    frames: nextFrames,
    updatedAt: Date.now(),
  };
  try {
    store.setItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}${projectId}`, JSON.stringify(snapshot));
    return snapshot;
  } catch {
    return null;
  }
}

export function clearProjectPlayheadState(projectId: string, storage?: StorageLike): void {
  if (!projectId) return;
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(`${PROJECT_PLAYHEAD_STORAGE_PREFIX}${projectId}`);
  } catch {
    // ignore storage failures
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
