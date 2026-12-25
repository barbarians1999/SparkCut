import { PICTURE_ANIMATIONS } from '../catalogs/motion';
import { clamp, clamp01 } from '../math';
import type { PictureAnimation, PictureComboAnimation, TimelineItem } from '../types';

const PICTURE_ANIMATION_SET = new Set<string>(PICTURE_ANIMATIONS.map((a) => a.id));

export function animationFrames(value: unknown, fallback = 12): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(clamp(n, 1, 300)) : fallback;
}

export function animationProgress(
  frame: number,
  duration: number,
  entranceFrames: number,
  exitFrames: number,
): { entrance: number; exit: number } {
  const span = Math.max(0, duration - 1);
  if (span < 2) return { entrance: 1, exit: 1 };
  const total = entranceFrames + exitFrames;
  const factor = total > span ? span / total : 1;
  return {
    entrance: entranceFrames > 0 ? clamp01(frame / (entranceFrames * factor)) : 1,
    exit: exitFrames > 0 ? clamp01((span - frame) / (exitFrames * factor)) : 1,
  };
}

export function resolvePictureAnimation(props: Record<string, unknown> = {}) {
  const kind = (value: unknown): PictureAnimation =>
    typeof value === 'string' && PICTURE_ANIMATION_SET.has(value)
      ? (value as PictureAnimation)
      : 'none';
  return {
    entrance: kind(props.visualEntrance),
    exit: kind(props.visualExit),
    entranceFrames: animationFrames(props.visualEntranceFrames),
    exitFrames: animationFrames(props.visualExitFrames),
  };
}

interface MotionWindow {
  from: number;
  until: number;
}

const isValidWindow = (value: unknown): value is MotionWindow =>
  Boolean(
    value &&
      typeof value === 'object' &&
      Number.isFinite((value as MotionWindow).from) &&
      Number.isFinite((value as MotionWindow).until) &&
      (value as MotionWindow).until > (value as MotionWindow).from &&
      Math.abs((value as MotionWindow).from) < Number.MAX_SAFE_INTEGER &&
      Math.abs((value as MotionWindow).until) < Number.MAX_SAFE_INTEGER,
  );

export function pictureAnimationTiming(
  item: Pick<TimelineItem, 'kind' | 'props' | 'durationInFrames'>,
): { entrance: MotionWindow | null; exit: MotionWindow | null } {
  const props = item.kind === 'audio' || item.kind === 'text' ? {} : (item.props ?? {});
  const motion = resolvePictureAnimation(props);
  const span = Math.max(0, item.durationInFrames - 1);
  const a = motion.entrance === 'none' ? 0 : motion.entranceFrames;
  const b = motion.exit === 'none' ? 0 : motion.exitFrames;
  const anchoredA = isValidWindow(props.visualEntranceWindow) ? props.visualEntranceWindow : null;
  const anchoredB = isValidWindow(props.visualExitWindow) ? props.visualExitWindow : null;
  const factor = a + b > span ? span / (a + b) : 1;
  return {
    entrance:
      motion.entrance === 'none'
        ? null
        : anchoredA
          ? anchoredA
          : span < 2
            ? null
            : { from: 0, until: anchoredB ? Math.min(a, span) : a * factor },
    exit:
      motion.exit === 'none'
        ? null
        : anchoredB
          ? anchoredB
          : span < 2
            ? null
            : { from: span - (anchoredA ? Math.min(b, span) : b * factor), until: span },
  };
}

export function pictureAnimationProgress(
  item: Pick<TimelineItem, 'kind' | 'props' | 'durationInFrames'>,
  frame: number,
): { entrance: number; exit: number } {
  const timing = pictureAnimationTiming(item);
  return {
    entrance: timing.entrance
      ? clamp01((frame - timing.entrance.from) / (timing.entrance.until - timing.entrance.from))
      : 1,
    exit: timing.exit
      ? clamp01((timing.exit.until - frame) / (timing.exit.until - timing.exit.from))
      : 1,
  };
}

export interface PictureMotionSample {
  x: number;
  y: number;
  rotation: number;
  scale: number;
  opacity: number;
  blur: number;
}

function motionAt(kind: PictureAnimation, progress: number): PictureMotionSample {
  const p = clamp01(progress);
  const rest = Math.pow(1 - p, 3);
  const x =
    kind === 'push-left' || kind === 'whip-left'
      ? -100 * rest
      : kind === 'push-right' || kind === 'whip'
        ? 100 * rest
        : 0;
  const y =
    kind === 'slide-up' || kind === 'whip-up'
      ? 100 * rest
      : kind === 'slide-down' || kind === 'whip-down'
        ? -100 * rest
        : 0;
  const rotation =
    kind === 'whip'
      ? 12 * rest
      : kind === 'whip-left'
        ? -12 * rest
        : kind === 'whip-up'
          ? -12 * rest
          : kind === 'whip-down'
            ? 12 * rest
            : kind === 'spin-left'
              ? -90 * rest
              : kind === 'spin-right'
                ? 90 * rest
                : 0;
  const pop = 1 + 2.70158 * Math.pow(p - 1, 3) + 1.70158 * Math.pow(p - 1, 2);
  const scale =
    kind === 'zoom'
      ? 1 - rest * 0.18
      : kind === 'zoom-out'
        ? 1 + rest * 0.35
        : kind === 'spin-left' || kind === 'spin-right'
          ? 1 - rest * 0.3
          : kind === 'pop'
            ? 0.65 + pop * 0.35
            : 1;
  const fadeKinds = new Set<PictureAnimation>([
    'fade',
    'zoom',
    'zoom-out',
    'whip',
    'whip-left',
    'whip-up',
    'whip-down',
    'spin-left',
    'spin-right',
    'pop',
    'blur',
  ]);
  const opacity = fadeKinds.has(kind) ? p : 1;
  const blur = kind.startsWith('whip') || kind === 'blur' ? rest * 12 : 0;
  return { x, y, rotation, scale, opacity, blur };
}

export function pictureAnimationAt(
  item: Pick<TimelineItem, 'kind' | 'props' | 'durationInFrames'>,
  frame: number,
): PictureMotionSample & { surfaces: [PictureMotionSample, PictureMotionSample] } {
  const motion = resolvePictureAnimation(
    item.kind === 'audio' || item.kind === 'text' ? {} : item.props,
  );
  const progress = pictureAnimationProgress(item, frame);
  const a = motionAt(motion.entrance, progress.entrance);
  const b = motionAt(motion.exit, progress.exit);
  return {
    x: a.x + b.x,
    y: a.y + b.y,
    rotation: a.rotation + b.rotation,
    scale: a.scale * b.scale,
    opacity: a.opacity * b.opacity,
    blur: a.blur + b.blur,
    surfaces: [a, b],
  };
}

export interface PictureComboSample {
  x: number;
  y: number;
  rotation: number;
  scale: number;
}

const PICTURE_COMBO_SET = new Set<string>([
  'none',
  'pulse',
  'float',
  'shake-soft',
  'swing',
]);

export function resolvePictureComboAnimation(
  props: Record<string, unknown> = {},
): PictureComboAnimation {
  const raw = props.visualCombo;
  return typeof raw === 'string' && PICTURE_COMBO_SET.has(raw)
    ? (raw as PictureComboAnimation)
    : 'none';
}

export function pictureComboAt(
  item: Pick<TimelineItem, 'kind' | 'props'>,
  frame: number,
  fps = 30,
): PictureComboSample {
  if (item.kind === 'audio' || item.kind === 'captions' || item.kind === 'camera') {
    return { x: 0, y: 0, rotation: 0, scale: 1 };
  }
  const combo = resolvePictureComboAnimation(item.props);
  if (combo === 'none') {
    return { x: 0, y: 0, rotation: 0, scale: 1 };
  }
  const safeFps = fps > 0 && Number.isFinite(fps) ? fps : 30;
  const t = Math.max(0, frame) / safeFps;
  switch (combo) {
    case 'pulse': {
      const wave = 0.7 * Math.sin(t * Math.PI * 2) + 0.3 * Math.sin(t * Math.PI * 4);
      return { x: 0, y: 0, rotation: 0, scale: 1 + 0.045 * wave };
    }
    case 'float': {
      return {
        x: 0.6 * Math.sin(t * Math.PI * 0.55),
        y: -1.6 * Math.sin(t * Math.PI * 1.1),
        rotation: 0.8 * Math.sin(t * Math.PI * 0.7),
        scale: 1,
      };
    }
    case 'shake-soft': {
      return {
        x: 0.7 * Math.sin(t * 17) + 0.35 * Math.sin(t * 29),
        y: 0.5 * Math.sin(t * 21),
        rotation: 0.9 * Math.sin(t * 15),
        scale: 1,
      };
    }
    case 'swing': {
      return {
        x: 0.8 * Math.sin(t * Math.PI),
        y: 0,
        rotation: 3.5 * Math.sin(t * Math.PI),
        scale: 1,
      };
    }
    default:
      return { x: 0, y: 0, rotation: 0, scale: 1 };
  }
}

export function splitPictureAnimationProps(
  item: Pick<TimelineItem, 'kind' | 'props' | 'durationInFrames'>,
  offset: number,
): TimelineItem['props'] {
  const timing = pictureAnimationTiming(item);
  if (!timing.entrance && !timing.exit) return item.props;
  const shift = (window: MotionWindow) => ({
    from: window.from - offset,
    until: window.until - offset,
  });
  return {
    ...item.props,
    ...(timing.entrance ? { visualEntranceWindow: shift(timing.entrance) } : {}),
    ...(timing.exit ? { visualExitWindow: shift(timing.exit) } : {}),
  };
}

export function rebasePictureAnimationAfterTiming(
  item: TimelineItem,
  next: TimelineItem,
): TimelineItem {
  if (
    item.kind === 'audio' ||
    item.kind === 'text' ||
    !item.props ||
    (item.props.visualEntranceWindow === undefined && item.props.visualExitWindow === undefined) ||
    (item.durationInFrames === next.durationInFrames &&
      (item.srcInFrame ?? 0) === (next.srcInFrame ?? 0) &&
      (item.playbackRate ?? 1) === (next.playbackRate ?? 1))
  ) {
    return next;
  }
  const timing = pictureAnimationTiming(item);
  const entranceVisible = Boolean(timing.entrance && timing.entrance.until > 0);
  const exitVisible = Boolean(timing.exit && timing.exit.from < item.durationInFrames - 1);
  return {
    ...next,
    props: {
      ...next.props,
      ...(!entranceVisible && timing.entrance ? { visualEntrance: 'none' } : {}),
      ...(!exitVisible && timing.exit ? { visualExit: 'none' } : {}),
      visualEntranceWindow: undefined,
      visualExitWindow: undefined,
    },
  };
}
