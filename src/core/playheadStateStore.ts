import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFile } from './projectStore';

export interface ProjectPlayheadSnapshot {
  activeTimelineId: string;
  frames: Record<string, number>;
  updatedAt: number;
}

export type PlayheadStateMap = Record<string, ProjectPlayheadSnapshot>;

function clampFrame(frame: unknown): number {
  if (typeof frame !== 'number' || !Number.isFinite(frame) || frame <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.round(frame));
}

export function normalizePlayheadSnapshot(raw: unknown): ProjectPlayheadSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsed = raw as Partial<ProjectPlayheadSnapshot>;
  if (typeof parsed.activeTimelineId !== 'string' || !parsed.activeTimelineId) {
    return null;
  }
  const rawFrames = parsed.frames;
  if (!rawFrames || typeof rawFrames !== 'object' || Array.isArray(rawFrames)) {
    return null;
  }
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

export function normalizePlayheadStateMap(raw: unknown): PlayheadStateMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: PlayheadStateMap = {};
  for (const [projectId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof projectId !== 'string' || !projectId) continue;
    const normalized = normalizePlayheadSnapshot(entry);
    if (normalized) {
      result[projectId] = normalized;
    }
  }
  return result;
}

export function loadPlayheadStateMapSync(filePath: string): PlayheadStateMap {
  if (!existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return normalizePlayheadStateMap(raw);
  } catch {
    return {};
  }
}

export function applyPlayheadUpdate(
  map: PlayheadStateMap,
  projectId: string,
  timelineId: string,
  frame: number,
  now = Date.now(),
): { nextMap: PlayheadStateMap; snapshot: ProjectPlayheadSnapshot } {
  const existing = map[projectId];
  const nextFrames: Record<string, number> = { ...(existing?.frames ?? {}) };
  nextFrames[timelineId] = clampFrame(frame);
  const snapshot: ProjectPlayheadSnapshot = {
    activeTimelineId: timelineId,
    frames: nextFrames,
    updatedAt: Number.isFinite(now) ? now : Date.now(),
  };
  return {
    nextMap: {
      ...map,
      [projectId]: snapshot,
    },
    snapshot,
  };
}

export function removeProjectPlayheadFromMap(
  map: PlayheadStateMap,
  projectId: string,
): PlayheadStateMap {
  if (!(projectId in map)) return map;
  const next = { ...map };
  delete next[projectId];
  return next;
}

export async function savePlayheadStateMapAtomic(
  filePath: string,
  map: PlayheadStateMap,
): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(map, null, 2)}\n`);
}
