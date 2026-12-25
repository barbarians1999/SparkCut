import { NAMED_BEZIER_EASINGS } from '../catalogs/motion';
import { clamp01 } from '../math';
import type { KeyframeEasing } from '../types';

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

export const bezierOf = (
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

export function solveBezierT(x: number, x1: number, x2: number): number {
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
