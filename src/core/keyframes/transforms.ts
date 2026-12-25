import type { ResolvedFilters, ResolvedTransform } from '../contracts';
import { clamp, clamp01 } from '../math';
import type { ClipBlendMode, ClipTransform, KeyframeProp, TimelineItem } from '../types';
import { sampleKeyframes } from './sampling';

export function quantizePosterizeFrame(
  localFrame: number,
  fps: number,
  posterizeFps?: number,
): number {
  if (!posterizeFps || !Number.isFinite(posterizeFps) || posterizeFps <= 0 || posterizeFps >= fps) {
    return localFrame;
  }
  const safeFps = Math.max(1, fps);
  const targetFps = clamp(posterizeFps, 1, safeFps);
  const step = safeFps / targetFps;
  return Math.floor(Math.max(0, localFrame) / step) * step;
}

export function resolveClipScaleAxes(
  transform: Pick<ClipTransform, 'scale' | 'scaleX' | 'scaleY'> | undefined,
  keyframed?: Partial<Record<'scale' | 'scaleX' | 'scaleY', number | undefined>>,
): { scaleX: number; scaleY: number } {
  const scaleX = keyframed?.scaleX ?? transform?.scaleX ?? keyframed?.scale ?? transform?.scale ?? 1;
  const scaleY = keyframed?.scaleY ?? transform?.scaleY ?? keyframed?.scale ?? transform?.scale ?? 1;
  return { scaleX, scaleY };
}

export function resolveTransformAt(
  item: Pick<TimelineItem, 'transform' | 'keyframes' | 'fadeInFrames' | 'fadeOutFrames' | 'durationInFrames'>,
  localFrame: number,
): ResolvedTransform {
  const sample = (prop: KeyframeProp): number | undefined => {
    const curve = item.keyframes?.[prop];
    return curve?.length ? sampleKeyframes(curve, localFrame) : undefined;
  };
  const { scaleX, scaleY } = resolveClipScaleAxes(item.transform, {
    scale: sample('scale'),
    scaleX: sample('scaleX'),
    scaleY: sample('scaleY'),
  });
  const baseOpacity = clamp01(sample('opacity') ?? item.transform?.opacity ?? 1);
  const fadeIn = Math.max(0, item.fadeInFrames ?? 0);
  const fadeOut = Math.max(0, item.fadeOutFrames ?? 0);
  let fadeMul = 1;
  if (fadeIn > 0 && localFrame < fadeIn) {
    fadeMul *= clamp01(localFrame / fadeIn);
  }
  if (fadeOut > 0 && localFrame > item.durationInFrames - fadeOut) {
    fadeMul *= clamp01((item.durationInFrames - localFrame) / fadeOut);
  }
  const blendMode: ClipBlendMode = item.transform?.blendMode ?? 'normal';
  return {
    x: sample('x') ?? item.transform?.x ?? 0,
    y: sample('y') ?? item.transform?.y ?? 0,
    scaleX,
    scaleY,
    rotation: sample('rotation') ?? item.transform?.rotation ?? 0,
    opacity: baseOpacity * fadeMul,
    borderRadius: Math.max(0, sample('borderRadius') ?? item.transform?.borderRadius ?? 0),
    perspective: clamp(sample('perspective') ?? item.transform?.perspective ?? 1000, 200, 4000),
    rotateX: clamp(sample('rotateX') ?? item.transform?.rotateX ?? 0, -75, 75),
    rotateY: clamp(sample('rotateY') ?? item.transform?.rotateY ?? 0, -75, 75),
    skewX: clamp(sample('skewX') ?? item.transform?.skewX ?? 0, -45, 45),
    skewY: clamp(sample('skewY') ?? item.transform?.skewY ?? 0, -45, 45),
    ...(item.transform?.crop ? { crop: item.transform.crop } : {}),
    blendMode,
    ...(item.transform?.parentId ? { parentId: item.transform.parentId } : {}),
    parallax: clamp(item.transform?.parallax ?? 1, 0, 3),
  };
}

export function resolveFiltersAt(
  item: Pick<TimelineItem, 'filters' | 'keyframes'>,
  localFrame: number,
): ResolvedFilters {
  const sample = (prop: KeyframeProp, fallback: number): number => {
    const curve = item.keyframes?.[prop];
    return curve?.length ? sampleKeyframes(curve, localFrame) : fallback;
  };
  return {
    brightness: clamp(sample('brightness', item.filters?.brightness ?? 1), 0, 2),
    contrast: clamp(sample('contrast', item.filters?.contrast ?? 1), 0, 2),
    saturate: clamp(sample('saturate', item.filters?.saturate ?? 1), 0, 2),
    blur: clamp(sample('blur', item.filters?.blur ?? 0), 0, 30),
  };
}
