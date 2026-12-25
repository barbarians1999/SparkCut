import { KEYFRAME_PROPERTY_REGISTRY } from '../catalogs/motion';
import { clamp, clamp01 } from '../math';
import type {
  ItemKeyframes,
  Keyframe,
  KeyframeEasing,
  KeyframeProp,
  TimelineItem,
} from '../types';
import { bezierOf, easeProgress, solveBezierT } from './easing';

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
