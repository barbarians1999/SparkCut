import { CAMERA_PRESETS } from '../catalogs/textShapes';
import type { CameraRigMatrix, CameraRigSurfaceSpec } from '../contracts';
import { clamp } from '../math';
import { timelineTrackIds } from '../schema';
import type { CameraScope, TimelineDoc, TimelineItem } from '../types';
import { sampleKeyframes } from './sampling';
import { resolveClipScaleAxes } from './transforms';

const MAX_RIG_DEPTH = 4;

export function isVirtualCameraItem(
  item: Pick<TimelineItem, 'kind' | 'props'> | null | undefined,
): boolean {
  if (!item) return false;
  if (item.kind === 'camera') return true;
  return item.kind === 'solid' && item.props?.cameraRig === true;
}

export function resolveCameraScope(
  item: Pick<TimelineItem, 'props'> | null | undefined,
): CameraScope {
  return item?.props?.cameraScope === 'all-below' ? 'all-below' : 'bound';
}

export function clampParallax(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return clamp(value, 0, 3);
}

interface CameraRigIndex {
  byId: Record<string, TimelineItem>;
  broadcastCams: TimelineItem[];
}

const cameraRigIndexCache = new WeakMap<Record<string, TimelineItem>, CameraRigIndex>();

function getCameraRigIndex(items: Record<string, TimelineItem>): CameraRigIndex {
  let cached = cameraRigIndexCache.get(items);
  if (cached) return cached;
  const broadcastCams: TimelineItem[] = [];
  for (const entry of Object.values(items)) {
    if (isVirtualCameraItem(entry) && resolveCameraScope(entry) === 'all-below') {
      broadcastCams.push(entry);
    }
  }
  cached = { byId: items, broadcastCams };
  cameraRigIndexCache.set(items, cached);
  return cached;
}

export function hasPotentialCameraRig(
  timeline: Pick<TimelineDoc, 'items' | 'tracks' | 'trackOrder'> | null | undefined,
  item: TimelineItem,
): boolean {
  if (!timeline) return false;
  if (item.transform?.parentId?.trim()) return true;
  if (isVirtualCameraItem(item)) return false;
  return getCameraRigIndex(timeline.items).broadcastCams.length > 0;
}

function isControllerActiveAt(
  controller: Pick<TimelineItem, 'startFrame' | 'durationInFrames' | 'pictureDisabled' | 'track'>,
  timeline: Pick<TimelineDoc, 'tracks'>,
  globalFrame: number,
): boolean {
  if (controller.pictureDisabled) return false;
  if (timeline.tracks[controller.track]?.hidden) return false;
  return (
    globalFrame >= controller.startFrame &&
    globalFrame < controller.startFrame + controller.durationInFrames
  );
}

export function evaluateCameraSurfaceAtFrame(
  item: TimelineItem,
  localFrame: number,
): CameraRigSurfaceSpec {
  const kf = (
    prop:
      | 'x'
      | 'y'
      | 'rotation'
      | 'scale'
      | 'scaleX'
      | 'scaleY'
      | 'perspective'
      | 'rotateX'
      | 'rotateY'
      | 'skewX'
      | 'skewY',
  ): number | undefined => {
    const curve = item.keyframes?.[prop];
    return curve?.length ? sampleKeyframes(curve, localFrame) : undefined;
  };
  const { scaleX, scaleY } = resolveClipScaleAxes(item.transform, {
    scale: kf('scale'),
    scaleX: kf('scaleX'),
    scaleY: kf('scaleY'),
  });
  const perspective = kf('perspective') ?? item.transform?.perspective;
  const rotateX = kf('rotateX') ?? item.transform?.rotateX;
  const rotateY = kf('rotateY') ?? item.transform?.rotateY;
  const skewX = kf('skewX') ?? item.transform?.skewX;
  const skewY = kf('skewY') ?? item.transform?.skewY;
  return {
    x: kf('x') ?? item.transform?.x ?? 0,
    y: kf('y') ?? item.transform?.y ?? 0,
    rotation: kf('rotation') ?? item.transform?.rotation ?? 0,
    scaleX: Math.max(0.05, scaleX),
    scaleY: Math.max(0.05, scaleY),
    ...(perspective !== undefined ? { perspective } : {}),
    ...(rotateX !== undefined ? { rotateX } : {}),
    ...(rotateY !== undefined ? { rotateY } : {}),
    ...(skewX !== undefined ? { skewX } : {}),
    ...(skewY !== undefined ? { skewY } : {}),
  };
}

export function applyParallaxToSurface(
  surface: CameraRigSurfaceSpec,
  parallax: number,
): CameraRigSurfaceSpec {
  const p = clampParallax(parallax);
  if (p === 0) return { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 };
  if (Math.abs(p - 1) < 1e-6) return surface;
  return {
    x: surface.x * p,
    y: surface.y * p,
    rotation: surface.rotation * p,
    scaleX: Math.max(0.05, 1 + (surface.scaleX - 1) * p),
    scaleY: Math.max(0.05, 1 + (surface.scaleY - 1) * p),
    ...(surface.perspective !== undefined ? { perspective: surface.perspective } : {}),
    ...(surface.rotateX !== undefined ? { rotateX: surface.rotateX * p } : {}),
    ...(surface.rotateY !== undefined ? { rotateY: surface.rotateY * p } : {}),
    ...(surface.skewX !== undefined ? { skewX: surface.skewX * p } : {}),
    ...(surface.skewY !== undefined ? { skewY: surface.skewY * p } : {}),
  };
}

const isIdentitySurface = (s: CameraRigSurfaceSpec): boolean =>
  Math.abs(s.x) < 1e-5 &&
  Math.abs(s.y) < 1e-5 &&
  Math.abs(s.rotation) < 1e-5 &&
  Math.abs(s.scaleX - 1) < 1e-5 &&
  Math.abs(s.scaleY - 1) < 1e-5 &&
  Math.abs(s.rotateX ?? 0) < 1e-5 &&
  Math.abs(s.rotateY ?? 0) < 1e-5 &&
  Math.abs(s.skewX ?? 0) < 1e-5 &&
  Math.abs(s.skewY ?? 0) < 1e-5;

export function collectItemCameraAncestors(
  timeline: Pick<TimelineDoc, 'items' | 'tracks' | 'trackOrder'>,
  item: TimelineItem,
  globalFrame: number,
): TimelineItem[] {
  const { byId, broadcastCams: allBroadcastCams } = getCameraRigIndex(timeline.items);
  const visited = new Set<string>([item.id]);
  const chainInnerFirst: TimelineItem[] = [];

  let current: TimelineItem = item;
  for (let hop = 0; hop < MAX_RIG_DEPTH; hop += 1) {
    const parentId = current.transform?.parentId?.trim();
    if (!parentId || visited.has(parentId)) break;
    visited.add(parentId);
    const parent = byId[parentId];
    if (!parent) break;
    if (isControllerActiveAt(parent, timeline, globalFrame)) {
      chainInnerFirst.push(parent);
    }
    current = parent;
  }

  const ordered = chainInnerFirst.reverse();
  if (isVirtualCameraItem(item)) return ordered;
  if (!allBroadcastCams.length) return ordered;

  const trackOrder = timelineTrackIds(timeline);
  const rootItem = ordered[0] ?? item;
  const rootTrackIdx = trackOrder.indexOf(rootItem.track);
  if (rootTrackIdx > 0) {
    const broadcastCams = allBroadcastCams
      .filter(
        (candidate) =>
          !visited.has(candidate.id) && isControllerActiveAt(candidate, timeline, globalFrame),
      )
      .map((cam) => ({ cam, idx: trackOrder.indexOf(cam.track) }))
      .filter((entry) => entry.idx >= 0 && entry.idx < rootTrackIdx)
      .sort((a, b) => a.idx - b.idx)
      .map((entry) => entry.cam);
    return [...broadcastCams, ...ordered];
  }
  return ordered;
}

export function resolveItemCameraRigAt(
  timeline: Pick<TimelineDoc, 'items' | 'tracks' | 'trackOrder'> | null | undefined,
  item: TimelineItem,
  globalFrame: number,
): CameraRigMatrix | undefined {
  if (!timeline) return undefined;
  const ancestors = collectItemCameraAncestors(timeline, item, globalFrame);
  if (!ancestors.length) return undefined;

  const parallax = clampParallax(item.transform?.parallax);
  const surfaces: CameraRigSurfaceSpec[] = [];
  for (const controller of ancestors) {
    const localFrame = Math.max(0, Math.round(globalFrame) - controller.startFrame);
    const baseSurface = evaluateCameraSurfaceAtFrame(controller, localFrame);
    const scaled = applyParallaxToSurface(baseSurface, parallax);
    if (!isIdentitySurface(scaled)) surfaces.push(scaled);
  }
  if (!surfaces.length && !ancestors.length) return undefined;
  return {
    surfaces,
    controllerIds: ancestors.map((c) => c.id),
  };
}

export function createVirtualCameraItem(opts: {
  id: string;
  track: string;
  startFrame: number;
  durationInFrames: number;
  name?: string;
  scope?: CameraScope;
  preset?: string;
}): TimelineItem {
  const presetDef =
    CAMERA_PRESETS[opts.preset ?? 'gallery-pan'] ?? CAMERA_PRESETS['gallery-pan']!;
  const duration = Math.max(1, Math.round(opts.durationInFrames));
  const keyframes = presetDef.buildKeyframes(duration);
  const scope = opts.scope ?? presetDef.defaultScope;
  return {
    id: opts.id,
    track: opts.track,
    startFrame: Math.max(0, Math.round(opts.startFrame)),
    durationInFrames: duration,
    name: opts.name?.trim() || `虚拟镜头 · ${presetDef.label}`,
    kind: 'camera',
    props: {
      cameraRig: true,
      cameraScope: scope,
      cameraPreset: presetDef.id,
    },
    ...(Object.keys(keyframes).length ? { keyframes } : {}),
  };
}
