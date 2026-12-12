// Keyframe interpolation, ZoomEffect, PictureAnimations, posterizeFps, Mask, Styling & CameraRig math.
// 100% parity with 0.7.x; pure TypeScript with zero DOM or Node dependencies.

import {
  CAMERA_PRESETS,
  KEYFRAME_PROPERTY_REGISTRY,
  NAMED_BEZIER_EASINGS,
  PAPER_BACKGROUND_PRESETS,
  PICTURE_ANIMATIONS,
} from './catalogs';
import type {
  CameraRigMatrix,
  CameraRigSurfaceSpec,
  ResolvedClipMask,
  ResolvedFilters,
  ResolvedImageStyling,
  ResolvedLayerStyling,
  ResolvedTransform,
  ResolvedZoomState,
} from './contracts';
import { timelineTrackIds } from './schema';
import type {
  ArchivalBorderStyle,
  CameraScope,
  ClipBlendMode,
  ClipMask,
  ClipTransform,
  FadeSide,
  ItemKeyframes,
  Keyframe,
  KeyframeEasing,
  KeyframeProp,
  LayerOutlineStyle,
  MaskPresetId,
  PaperPresetId,
  PictureAnimation,
  PictureComboAnimation,
  TimelineDoc,
  TimelineItem,
  ZoomEffect,
  ZoomShape,
} from './types';

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

const clamp01 = (value: number): number => clamp(value, 0, 1);

// ── 1. Easing & Cubic-Bezier Solver ──────────────────────────────────────────

export function isValidEasing(e: unknown): e is KeyframeEasing {
  if (
    e === 'linear' ||
    e === 'easeIn' ||
    e === 'easeOut' ||
    e === 'easeInOut' ||
    e === 'cubicOut' ||
    e === 'cubicIn' ||
    e === 'expoOut' ||
    e === 'quartInOut' ||
    e === 'springOut'
  ) {
    return true;
  }
  return (
    Array.isArray(e) &&
    e.length === 4 &&
    e.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
    e[0] >= 0 &&
    e[0] <= 1 &&
    e[2] >= 0 &&
    e[2] <= 1
  );
}

const bezierOf = (
  e: KeyframeEasing | undefined,
): readonly [number, number, number, number] | null => {
  if (!e || e === 'linear') return null;
  if (Array.isArray(e)) return e;
  return NAMED_BEZIER_EASINGS[e] ?? null;
};

const bez = (c1: number, c2: number, t: number): number => {
  const u = 1 - t;
  return 3 * u * u * t * c1 + 3 * u * t * t * c2 + t * t * t;
};

const bezSlope = (c1: number, c2: number, t: number): number => {
  const u = 1 - t;
  return 3 * u * u * c1 + 6 * u * t * (c2 - c1) + 3 * t * t * (1 - c2);
};

function solveBezierT(x: number, x1: number, x2: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let t = x;
  for (let i = 0; i < 8; i += 1) {
    const err = bez(x1, x2, t) - x;
    if (Math.abs(err) < 1e-9) return t;
    const slope = bezSlope(x1, x2, t);
    if (Math.abs(slope) < 1e-6) break;
    t = clamp01(t - err / slope);
  }
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i += 1) {
    t = (lo + hi) / 2;
    if (bez(x1, x2, t) < x) lo = t;
    else hi = t;
  }
  return t;
}

export function bezierControlPointsOf(
  easing: KeyframeEasing | undefined,
): readonly [number, number, number, number] {
  const cp = bezierOf(easing);
  return cp ?? [0, 0, 1, 1];
}

export function easeProgress(p: number, easing: KeyframeEasing | undefined): number {
  const c = clamp01(p);
  const cp = bezierOf(easing);
  if (!cp) return c;
  return bez(cp[1], cp[3], solveBezierT(c, cp[0], cp[2]));
}

// ── 2. Keyframe Sampling, Coercion, Splitting (de Casteljau), Retiming ───────

export function coerceKeyframeValue(prop: KeyframeProp, value: number): number {
  const [min, max] = KEYFRAME_PROPERTY_REGISTRY[prop].valueRange;
  return clamp(value, min, max);
}

export function sampleKeyframes(kfs: readonly Keyframe[], frame: number): number {
  if (!kfs.length) return 0;
  if (frame <= kfs[0]!.frame) return kfs[0]!.value;
  const last = kfs[kfs.length - 1]!;
  if (frame >= last.frame) return last.value;
  for (let i = 0; i < kfs.length - 1; i += 1) {
    const a = kfs[i]!;
    const b = kfs[i + 1]!;
    if (frame <= b.frame) {
      const span = b.frame - a.frame;
      if (span <= 0) return b.value;
      return a.value + easeProgress((frame - a.frame) / span, a.easing) * (b.value - a.value);
    }
  }
  return last.value;
}

export function volumeAtFrame(
  item: Pick<TimelineItem, 'volume' | 'keyframes'>,
  localFrame: number,
): number {
  const kfs = item.keyframes?.volume;
  if (!kfs?.length) return item.volume ?? 1;
  return clamp(sampleKeyframes(kfs, localFrame), 0, 2);
}

export function upsertKeyframe(
  kfs: readonly Keyframe[] | undefined,
  frame: number,
  value: number,
  easing?: KeyframeEasing,
): Keyframe[] {
  const rest = (kfs ?? []).filter((k) => k.frame !== frame);
  return [...rest, { frame, value, ...(easing && easing !== 'linear' ? { easing } : {}) }].sort(
    (a, b) => a.frame - b.frame,
  );
}

type Pt = readonly [number, number];
const lerpPt = (a: Pt, b: Pt, t: number): Pt => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
];

function subdivideEasing(
  easing: KeyframeEasing | undefined,
  p: number,
): { my: number; left?: KeyframeEasing; right?: KeyframeEasing } {
  const cp = bezierOf(easing);
  if (!cp) return { my: clamp01(p) };
  const t = solveBezierT(p, cp[0], cp[2]);
  const p1: Pt = [cp[0], cp[1]];
  const p2: Pt = [cp[2], cp[3]];
  const q1 = lerpPt([0, 0], p1, t);
  const q2 = lerpPt(p1, p2, t);
  const q3 = lerpPt(p2, [1, 1], t);
  const r1 = lerpPt(q1, q2, t);
  const r2 = lerpPt(q2, q3, t);
  const [mx, my] = lerpPt(r1, r2, t);
  if (mx <= 1e-6 || mx >= 1 - 1e-6) return { my };
  const left: KeyframeEasing | undefined =
    Math.abs(my) <= 1e-6
      ? undefined
      : [q1[0] / mx, q1[1] / my, r1[0] / mx, r1[1] / my];
  const right: KeyframeEasing | undefined =
    Math.abs(1 - my) <= 1e-6
      ? undefined
      : [(r2[0] - mx) / (1 - mx), (r2[1] - my) / (1 - my), (q3[0] - mx) / (1 - mx), (q3[1] - my) / (1 - my)];
  return { my, left, right };
}

export function splitKeyframes(
  kfs: readonly Keyframe[],
  cutFrame: number,
): [Keyframe[], Keyframe[]] {
  if (!kfs.length) return [[], []];
  const left = kfs.filter((k) => k.frame < cutFrame).map((k) => ({ ...k }));
  const right = kfs
    .filter((k) => k.frame >= cutFrame)
    .map((k) => ({ ...k, frame: k.frame - cutFrame }));
  const a = left[left.length - 1];
  const b = right[0];
  if (a && b) {
    if (b.frame === 0) {
      left.push({ frame: cutFrame, value: b.value });
    } else {
      const { my, left: le, right: re } = subdivideEasing(
        a.easing,
        (cutFrame - a.frame) / (b.frame + cutFrame - a.frame),
      );
      const boundary = a.value + my * (b.value - a.value);
      left[left.length - 1] = {
        frame: a.frame,
        value: a.value,
        ...(le ? { easing: le } : {}),
      };
      left.push({ frame: cutFrame, value: boundary });
      right.unshift({
        frame: 0,
        value: boundary,
        ...(re ? { easing: re } : {}),
      });
    }
  } else if (a && !b) {
    right.push({ frame: 0, value: a.value });
  } else if (!a && b) {
    left.push({ frame: 0, value: kfs[0]!.value });
  }
  return [left, right];
}

export function splitItemKeyframes(
  ik: ItemKeyframes,
  cutFrame: number,
): [ItemKeyframes | undefined, ItemKeyframes | undefined] {
  const l: ItemKeyframes = {};
  const r: ItemKeyframes = {};
  for (const [prop, kfs] of Object.entries(ik) as [KeyframeProp, Keyframe[]][]) {
    if (!kfs?.length) continue;
    const [lk, rk] = splitKeyframes(kfs, cutFrame);
    if (lk.length) l[prop] = lk;
    if (rk.length) r[prop] = rk;
  }
  return [Object.keys(l).length ? l : undefined, Object.keys(r).length ? r : undefined];
}

export function scaleKeyframes(kfs: readonly Keyframe[], factor: number): Keyframe[] {
  if (!Number.isFinite(factor) || factor <= 0) return kfs.map((k) => ({ ...k }));
  const out: Keyframe[] = [];
  for (const k of kfs) {
    const frame = Math.round(k.frame * factor);
    if (out.length && out[out.length - 1]!.frame === frame) {
      out[out.length - 1] = { ...k, frame };
    } else {
      out.push({ ...k, frame });
    }
  }
  return out;
}

export function scaleItemKeyframes(
  ik: ItemKeyframes | undefined,
  factor: number,
): ItemKeyframes | undefined {
  if (!ik || factor === 1) return ik;
  const out: ItemKeyframes = {};
  for (const [prop, kfs] of Object.entries(ik) as [KeyframeProp, Keyframe[]][]) {
    if (kfs?.length) out[prop] = scaleKeyframes(kfs, factor);
  }
  return Object.keys(out).length ? out : undefined;
}

// ── 3. Posterize Time Quantization ───────────────────────────────────────────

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

// ── 4. Transform & Filter Resolution ─────────────────────────────────────────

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

// ── 5. ZoomEffect Evaluation ─────────────────────────────────────────────────

export function shapeCurve(shape: ZoomShape, t: number): number {
  const c = clamp01(t);
  if (shape === 'punch' || shape === 'snap') return 1 - Math.pow(1 - c, 3);
  if (shape === 'hold') return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
  if (shape === 'ease-in') return c * c * c;
  if (shape === 'whip-in') return 1 - Math.pow(1 - c, 5);
  if (shape === 'pulse') {
    const w = Math.sin(c * Math.PI);
    return clamp01(w * (1.15 - 0.15 * c));
  }
  if (shape === 'bounce') {
    const s = 1.70158 * 1.2;
    const x = c - 1;
    return 1 + x * x * ((s + 1) * x + s);
  }
  return c;
}

export function easeFrames(z: ZoomEffect, dur: number): { easeIn: number; easeOut: number } {
  const shape = z.shape ?? 'hold';
  let easeIn: number;
  let easeOut: number;
  switch (shape) {
    case 'instant': easeIn = 0; easeOut = 0; break;
    case 'slow-push': easeIn = dur; easeOut = 0; break;
    case 'punch': easeIn = Math.round(dur * 0.2) || 8; easeOut = 0; break;
    case 'snap': easeIn = Math.round(dur * 0.1) || 4; easeOut = 0; break;
    case 'whip-in': easeIn = Math.round(dur * 0.18) || 6; easeOut = 0; break;
    case 'pulse': easeIn = Math.round(dur * 0.45) || 12; easeOut = Math.round(dur * 0.35) || 10; break;
    case 'zoom-out': easeIn = Math.round(dur * 0.35) || 10; easeOut = 0; break;
    case 'ease-in': easeIn = Math.round(dur * 0.55) || 12; easeOut = 0; break;
    case 'bounce': easeIn = Math.round(dur * 0.4) || 12; easeOut = Math.round(dur * 0.15) || 4; break;
    default: easeIn = 8; easeOut = 8;
  }
  if (z.easeInFrames !== undefined) easeIn = z.easeInFrames;
  if (z.easeOutFrames !== undefined) easeOut = z.easeOutFrames;
  return { easeIn: clamp(easeIn, 0, dur), easeOut: clamp(easeOut, 0, dur) };
}

function reframeAt(
  curve: NonNullable<ZoomEffect['reframeCurve']>,
  f: number,
): ResolvedZoomState | null {
  const ks = curve.keyframes;
  if (!ks.length) return null;
  if (f <= ks[0]!.frame) {
    return {
      magnification: ks[0]!.magnification,
      focalX: ks[0]!.focalPointX,
      focalY: ks[0]!.focalPointY,
    };
  }
  const last = ks[ks.length - 1]!;
  if (f >= last.frame) {
    return {
      magnification: last.magnification,
      focalX: last.focalPointX,
      focalY: last.focalPointY,
    };
  }
  for (let i = 0; i < ks.length - 1; i += 1) {
    const a = ks[i]!;
    const b = ks[i + 1]!;
    if (f >= a.frame && f <= b.frame) {
      const t = b.frame === a.frame ? 0 : (f - a.frame) / (b.frame - a.frame);
      return {
        magnification: a.magnification + (b.magnification - a.magnification) * t,
        focalX: a.focalPointX + (b.focalPointX - a.focalPointX) * t,
        focalY: a.focalPointY + (b.focalPointY - a.focalPointY) * t,
      };
    }
  }
  return null;
}

export function sampleEnvelope(env: readonly number[], t: number): number {
  if (!env.length) return 1;
  if (env.length === 1) return env[0]!;
  const x = clamp01(t) * (env.length - 1);
  const i = Math.min(env.length - 2, Math.floor(x));
  const frac = x - i;
  return env[i]! + (env[i + 1]! - env[i]!) * frac;
}

export function zoomAt(z: ZoomEffect, f: number, dur: number): ResolvedZoomState {
  const focalX = z.focalPointX ?? 0.5;
  const focalY = z.focalPointY ?? 0.5;
  if (z.reframeCurve && z.reframeCurve.keyframes.length) {
    const r = reframeAt(z.reframeCurve, f);
    if (r) return r;
  }
  const mag = z.magnification ?? 1.5;
  if (z.envelope && z.envelope.length >= 2) {
    const env = Math.max(0, sampleEnvelope(z.envelope, dur > 1 ? f / (dur - 1) : 1));
    return { magnification: Math.max(0.05, 1 + (mag - 1) * env), focalX, focalY };
  }
  const shape = z.shape ?? 'hold';
  const { easeIn, easeOut } = easeFrames(z, dur);
  let env: number;
  if (easeIn > 0 && f < easeIn) env = shapeCurve(shape, f / easeIn);
  else if (easeOut > 0 && f > dur - easeOut) env = shapeCurve(shape, (dur - f) / easeOut);
  else env = 1;
  env = clamp01(env);
  if (shape === 'zoom-out') {
    return { magnification: mag + (1 - mag) * env, focalX, focalY };
  }
  return { magnification: 1 + (mag - 1) * env, focalX, focalY };
}

// ── 6. Picture Animations (16 presets) ───────────────────────────────────────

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

// ── 7. ClipMask Normalization, Presets & Sampling ────────────────────────────

export function buildTornPaperMaskDataUrl(): string {
  const pts: string[] = [];
  const steps = 28;
  const jitter = (i: number, amp: number) =>
    Math.sin(i * 2.37 + 0.8) * amp + Math.cos(i * 4.13) * (amp * 0.55);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    pts.push(`${(6 + t * 88).toFixed(2)},${(7 + jitter(i, 1.35)).toFixed(2)}`);
  }
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    pts.push(`${(94 + jitter(i + 31, 1.25)).toFixed(2)},${(7 + t * 86).toFixed(2)}`);
  }
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    pts.push(`${(94 - t * 88).toFixed(2)},${(93 + jitter(i + 67, 1.35)).toFixed(2)}`);
  }
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    pts.push(`${(6 + jitter(i + 97, 1.25)).toFixed(2)},${(93 - t * 86).toFixed(2)}`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><rect width="100" height="100" fill="#000"/><polygon points="${pts.join(' ')}" fill="#fff"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function buildTvScreenMaskDataUrl(): string {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><rect width="100" height="100" fill="#000"/><path d="M 10,14 Q 50,8 90,14 Q 95,50 90,86 Q 50,92 10,86 Q 5,50 10,14 Z" fill="#fff"/></svg>';
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export const TORN_PAPER_MASK_DATA_URL = buildTornPaperMaskDataUrl();
export const TV_WINDOW_MASK_DATA_URL = buildTvScreenMaskDataUrl();

export function createClipMaskPreset(
  preset: MaskPresetId,
  base?: ClipMask | null,
): ClipMask {
  const feather = base?.feather ?? 0;
  const invert = base?.invert === true ? true : undefined;
  const common = {
    ...(feather > 0 ? { feather } : {}),
    ...(invert ? { invert: true } : {}),
  };
  switch (preset) {
    case 'rectangle':
      return { type: 'rectangle', x: 0.15, y: 0.15, width: 0.7, height: 0.7, ...common };
    case 'rounded':
      return { type: 'rectangle', x: 0.15, y: 0.15, width: 0.7, height: 0.7, cornerRadius: 0.14, ...common };
    case 'circle':
      return { type: 'circle', x: 0.25, y: 0.15, width: 0.5, height: 0.7, ...common };
    case 'ellipse':
      return { type: 'ellipse', x: 0.2, y: 0.2, width: 0.6, height: 0.6, ...common };
    case 'slant-right':
      return {
        type: 'polygon', x: 0.12, y: 0.1, width: 0.76, height: 0.8,
        points: [[0.22, 0.1], [0.88, 0.1], [0.78, 0.9], [0.12, 0.9]],
        ...common,
      };
    case 'slant-left':
      return {
        type: 'polygon', x: 0.12, y: 0.1, width: 0.76, height: 0.8,
        points: [[0.12, 0.1], [0.78, 0.1], [0.88, 0.9], [0.22, 0.9]],
        ...common,
      };
    case 'trapezoid':
      return {
        type: 'polygon', x: 0.12, y: 0.12, width: 0.76, height: 0.76,
        points: [[0.24, 0.12], [0.76, 0.12], [0.88, 0.88], [0.12, 0.88]],
        ...common,
      };
    case 'diamond':
      return {
        type: 'polygon', x: 0.16, y: 0.08, width: 0.68, height: 0.84,
        points: [[0.5, 0.08], [0.84, 0.5], [0.5, 0.92], [0.16, 0.5]],
        ...common,
      };
    case 'free-quad':
      return {
        type: 'polygon', x: 0.18, y: 0.14, width: 0.64, height: 0.72,
        points: [[0.18, 0.14], [0.82, 0.18], [0.78, 0.86], [0.2, 0.82]],
        cornerRadius: 0.04,
        ...common,
      };
    case 'torn-paper':
      return {
        type: 'image', x: 0.12, y: 0.1, width: 0.76, height: 0.8,
        maskSrc: TORN_PAPER_MASK_DATA_URL, maskChannel: 'luminance',
        ...common,
      };
    case 'tv-window':
      return {
        type: 'image', x: 0.16, y: 0.12, width: 0.68, height: 0.76,
        maskSrc: TV_WINDOW_MASK_DATA_URL, maskChannel: 'luminance',
        ...common,
      };
  }
}

export function isValidClipMaskType(value: unknown): value is ClipMask['type'] {
  return (
    value === 'rectangle' ||
    value === 'ellipse' ||
    value === 'circle' ||
    value === 'polygon' ||
    value === 'image'
  );
}

function normalizePolygonPoints(
  rawPoints: unknown,
  fallbackBox: { x: number; y: number; width: number; height: number },
): Array<[number, number]> | null {
  if (rawPoints === undefined) {
    const x1 = clamp(fallbackBox.x, 0, 0.999);
    const y1 = clamp(fallbackBox.y, 0, 0.999);
    const x2 = clamp(x1 + fallbackBox.width, x1 + 0.001, 1);
    const y2 = clamp(y1 + fallbackBox.height, y1 + 0.001, 1);
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
  }
  if (!Array.isArray(rawPoints) || rawPoints.length < 3 || rawPoints.length > 16) return null;
  const out: Array<[number, number]> = [];
  for (const pt of rawPoints) {
    if (!Array.isArray(pt) || pt.length < 2) return null;
    const px = Number(pt[0]);
    const py = Number(pt[1]);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    out.push([clamp01(px), clamp01(py)]);
  }
  return out;
}

export function normalizeClipMask(mask: ClipMask | undefined): ClipMask | null {
  if (!mask || !isValidClipMaskType(mask.type)) return null;
  if (
    ![
      mask.x,
      mask.y,
      mask.width,
      mask.height,
      mask.feather ?? 0,
      mask.cornerRadius ?? 0,
    ].every(Number.isFinite)
  ) {
    return null;
  }
  let x = clamp(mask.x, 0, 0.999);
  let y = clamp(mask.y, 0, 0.999);
  let width = clamp(mask.width, 0.001, 1 - x);
  let height = clamp(mask.height, 0.001, 1 - y);
  const feather = clamp(mask.feather ?? 0, 0, 0.5);
  const cornerRadius =
    mask.cornerRadius === undefined ? undefined : clamp(mask.cornerRadius, 0, 0.5);
  const invert = mask.invert === true ? true : undefined;

  let points: Array<[number, number]> | undefined;
  if (mask.type === 'polygon') {
    const normalizedPoints = normalizePolygonPoints(mask.points, { x, y, width, height });
    if (!normalizedPoints) return null;
    let minX = 1;
    let maxX = 0;
    let minY = 1;
    let maxY = 0;
    for (const [px, py] of normalizedPoints) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    if (maxX - minX < 0.001 || maxY - minY < 0.001) return null;
    x = minX;
    y = minY;
    width = maxX - minX;
    height = maxY - minY;
    points = normalizedPoints;
  }

  let maskSrc: string | undefined;
  let maskAssetId: string | undefined;
  let maskChannel: 'luminance' | 'alpha' | undefined;
  if (mask.type === 'image') {
    maskSrc =
      typeof mask.maskSrc === 'string' && mask.maskSrc.trim() ? mask.maskSrc.trim() : undefined;
    maskAssetId =
      typeof mask.maskAssetId === 'string' && mask.maskAssetId.trim()
        ? mask.maskAssetId.trim()
        : undefined;
    if (!maskSrc && !maskAssetId) return null;
    if (mask.maskChannel === 'alpha' || mask.maskChannel === 'luminance') {
      maskChannel = mask.maskChannel;
    }
  }

  return {
    type: mask.type,
    x,
    y,
    width,
    height,
    ...(mask.feather === undefined ? {} : { feather }),
    ...(cornerRadius !== undefined && cornerRadius > 0 ? { cornerRadius } : {}),
    ...(points ? { points } : {}),
    ...(invert ? { invert } : {}),
    ...(maskSrc ? { maskSrc } : {}),
    ...(maskAssetId ? { maskAssetId } : {}),
    ...(maskChannel ? { maskChannel } : {}),
  };
}

function remapPolygonPoints(
  points: ReadonlyArray<readonly [number, number]>,
  fromBox: { x: number; y: number; width: number; height: number },
  toBox: { x: number; y: number; width: number; height: number },
): Array<[number, number]> {
  const fw = Math.max(0.001, fromBox.width);
  const fh = Math.max(0.001, fromBox.height);
  return points.map(([px, py]) => [
    clamp01(toBox.x + ((px - fromBox.x) / fw) * toBox.width),
    clamp01(toBox.y + ((py - fromBox.y) / fh) * toBox.height),
  ]);
}

export function resolveMaskAt(
  item: Pick<TimelineItem, 'mask' | 'keyframes'>,
  localFrame: number,
  canvas: { width: number; height: number },
): ResolvedClipMask | undefined {
  const base = item.mask && normalizeClipMask(item.mask);
  if (!base) return undefined;
  const sample = (prop: KeyframeProp, fallback: number): number => {
    const kfs = item.keyframes?.[prop];
    return kfs?.length ? sampleKeyframes(kfs, localFrame) : fallback;
  };
  const sampledX = clamp(sample('maskX', base.x), 0, 0.999);
  const sampledY = clamp(sample('maskY', base.y), 0, 0.999);
  const sampledW = clamp(sample('maskWidth', base.width), 0.001, 1 - sampledX);
  const sampledH = clamp(sample('maskHeight', base.height), 0.001, 1 - sampledY);
  const sampledFeather = sample('maskFeather', base.feather ?? 0);
  const points =
    base.type === 'polygon' && base.points
      ? Math.abs(sampledX - base.x) < 1e-7 &&
        Math.abs(sampledY - base.y) < 1e-7 &&
        Math.abs(sampledW - base.width) < 1e-7 &&
        Math.abs(sampledH - base.height) < 1e-7
        ? base.points
        : remapPolygonPoints(base.points, base, {
            x: sampledX,
            y: sampledY,
            width: sampledW,
            height: sampledH,
          })
      : undefined;
  const normalized = normalizeClipMask({
    ...base,
    x: sampledX,
    y: sampledY,
    width: sampledW,
    height: sampledH,
    feather: sampledFeather,
    ...(points ? { points } : {}),
  });
  if (!normalized) return undefined;
  const shortSide = Math.max(0, Math.min(canvas.width, canvas.height));
  const cornerRadius = normalized.cornerRadius ?? 0;
  const maskMinSide = Math.max(
    0,
    Math.min(normalized.width * canvas.width, normalized.height * canvas.height),
  );
  const feather = normalized.feather ?? 0;
  return {
    type: normalized.type,
    x: normalized.x,
    y: normalized.y,
    width: normalized.width,
    height: normalized.height,
    feather,
    featherPx: feather * shortSide,
    cornerRadius,
    cornerRadiusPx: cornerRadius * maskMinSide,
    ...(normalized.points ? { points: normalized.points } : {}),
    ...(normalized.invert ? { invert: normalized.invert } : {}),
    ...(normalized.maskSrc ? { maskSrc: normalized.maskSrc } : {}),
    ...(normalized.maskAssetId ? { maskAssetId: normalized.maskAssetId } : {}),
    ...(normalized.maskChannel ? { maskChannel: normalized.maskChannel } : {}),
  };
}

// ── 8. Paper Background, Image Styling & Layer Styling ───────────────────────

const PAPER_PRESET_MAP = new Map(PAPER_BACKGROUND_PRESETS.map((p) => [p.id, p]));

export interface ResolvedPaperBackground {
  presetId: PaperPresetId;
  isTextured: boolean;
  color: string;
  colors: readonly [string, string, string];
  lineColor: string;
  paperGrain: number;
  paperVignette: number;
  paperAccentLine: boolean;
}

const numProp = (value: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
};

const strProp = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

export function resolvePaperBackground(
  props?: Record<string, unknown>,
): ResolvedPaperBackground {
  const p = props ?? {};
  const rawPreset = typeof p.paperPreset === 'string' ? p.paperPreset : 'none';
  const preset =
    rawPreset !== 'none' && rawPreset !== 'custom'
      ? (PAPER_PRESET_MAP.get(rawPreset as Exclude<PaperPresetId, 'none' | 'custom'>) ?? null)
      : null;
  const hasCustomStops =
    typeof p.paperCenterColor === 'string' || typeof p.paperEdgeColor === 'string';
  const isCustom =
    rawPreset === 'custom' || (!preset && rawPreset !== 'none' && hasCustomStops);
  const presetId: PaperPresetId = preset ? preset.id : isCustom ? 'custom' : 'none';
  const midColor = strProp(p.paperMidColor, strProp(p.color, preset?.colors[1] ?? '#1a1a1a'));
  const centerColor = strProp(p.paperCenterColor, preset?.colors[0] ?? midColor);
  const edgeColor = strProp(p.paperEdgeColor, preset?.colors[2] ?? midColor);
  return {
    presetId,
    isTextured: preset !== null || isCustom,
    color: midColor,
    colors: [centerColor, midColor, edgeColor],
    lineColor: strProp(p.paperLineColor, preset?.lineColor ?? '#d4af37'),
    paperGrain: numProp(p.paperGrain, preset?.defaultGrain ?? 20, 0, 100),
    paperVignette: numProp(p.paperVignette, preset?.defaultVignette ?? 30, 0, 100),
    paperAccentLine:
      typeof p.paperAccentLine === 'boolean'
        ? p.paperAccentLine
        : (preset?.defaultAccentLine ?? false),
  };
}

export function resolveImageStyling(props?: Record<string, unknown>): ResolvedImageStyling {
  const p = props ?? {};
  const borderRaw = p.archivalBorder;
  const archivalBorder: ArchivalBorderStyle =
    borderRaw === 'dark-line' || borderRaw === 'none' || borderRaw === 'thin-paper'
      ? borderRaw
      : 'thin-paper';
  const fadeSide: FadeSide =
    p.fadeSide === 'top' || p.fadeSide === 'left' || p.fadeSide === 'right'
      ? p.fadeSide
      : 'bottom';
  const bottomFade = numProp(p.bottomFade, 0, 0, 80);
  const singleSideFade =
    p.singleSideFade !== undefined ? numProp(p.singleSideFade, 0, 0, 80) : bottomFade;
  return {
    bottomFade,
    singleSideFade,
    fadeSide,
    edgeFade: numProp(p.edgeFade, 0, 0, 40),
    dropShadow: p.dropShadow === true,
    dropShadowBlur: numProp(p.dropShadowBlur, 26, 0, 80),
    dropShadowOffsetY: numProp(p.dropShadowOffsetY, 12, -40, 60),
    dropShadowOpacity: numProp(p.dropShadowOpacity, 45, 0, 100),
    archivalCard: p.archivalCard === true,
    archivalTilt: numProp(p.archivalTilt, -2.5, -12, 12),
    archivalBw: numProp(p.archivalBw, 100, 0, 100),
    archivalBorder,
  };
}

export function hasActiveImageStyling(props?: Record<string, unknown>): boolean {
  const s = resolveImageStyling(props);
  return (
    s.singleSideFade > 0 ||
    s.bottomFade > 0 ||
    s.edgeFade > 0 ||
    s.dropShadow ||
    s.archivalCard
  );
}

const opacityPct = (value: unknown, fallback: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const pct = n > 0 && n < 1 ? Math.round(n * 1000) / 10 : n;
  return clamp(pct, 0, 100);
};

export function resolveLayerStyling(
  item: Pick<TimelineItem, 'props' | 'mask'>,
): ResolvedLayerStyling {
  const p = item.props ?? {};
  const promotedLegacyShadow =
    Boolean(item.mask) && p.dropShadow === true && p.layerShadowEnabled !== false;
  const shadowEnabled = p.layerShadowEnabled === true || promotedLegacyShadow;
  const shadowOpacity =
    p.layerShadowOpacity !== undefined
      ? opacityPct(p.layerShadowOpacity, 42)
      : promotedLegacyShadow
        ? opacityPct(p.dropShadowOpacity, 45)
        : 42;
  const shadowBlur =
    p.layerShadowBlur !== undefined
      ? numProp(p.layerShadowBlur, 24, 0, 100)
      : promotedLegacyShadow
        ? numProp(p.dropShadowBlur, 26, 0, 100)
        : 24;
  const shadowOffsetY =
    p.layerShadowOffsetY !== undefined
      ? numProp(p.layerShadowOffsetY, 12, -80, 80)
      : promotedLegacyShadow
        ? numProp(p.dropShadowOffsetY, 12, -80, 80)
        : 12;
  const outlineStyle: LayerOutlineStyle =
    p.layerOutlineStyle === 'torn-paper' ? 'torn-paper' : 'solid';

  return {
    shadow: {
      enabled: shadowEnabled && shadowOpacity > 0,
      color: strProp(p.layerShadowColor, '#000000'),
      opacity: shadowOpacity,
      blur: shadowBlur,
      offsetX: numProp(p.layerShadowOffsetX, 0, -80, 80),
      offsetY: shadowOffsetY,
    },
    outline: {
      enabled: p.layerOutlineEnabled === true,
      style: outlineStyle,
      width: numProp(p.layerOutlineWidth, 8, 1, 40),
      color: strProp(p.layerOutlineColor, '#f8f5ee'),
      opacity: opacityPct(p.layerOutlineOpacity, 100),
    },
  };
}

// ── 9. Virtual Cameras & Parent Rigs (O(1) short-circuit) ────────────────────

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
