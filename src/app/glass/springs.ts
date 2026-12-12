// Spring physics for the liquid-glass controls.
// Damped harmonic spring math adapted from bilalgursen/liquid-glass (MIT).

export interface Spring {
  x: number;
  v: number;
}

/** Advance `s` towards `target`; returns true while it is still moving. */
export function stepSpring(s: Spring, target: number, omega: number, zeta: number, dt: number): boolean {
  const d = s.x - target;
  if (zeta > 0.9995) {
    const b = s.v + omega * d;
    const e = Math.exp(-omega * dt);
    s.x = target + (d + b * dt) * e;
    s.v = (s.v - omega * b * dt) * e;
  } else {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const b = (s.v + zeta * omega * d) / wd;
    const e = Math.exp(-zeta * omega * dt);
    const cos = Math.cos(wd * dt);
    const sin = Math.sin(wd * dt);
    const x = (d * cos + b * sin) * e;
    s.x = target + x;
    s.v = e * wd * (b * cos - d * sin) - zeta * omega * x;
  }
  const settled =
    Math.abs(s.x - target) < 5e-4 * Math.max(1, Math.abs(target)) &&
    Math.abs(s.v) < 0.005;
  if (settled) {
    s.x = target;
    s.v = 0;
  }
  return !settled;
}

export const PRESS = { omega: 16, zeta: 0.6 } as const;
export const TRAVEL = { omega: 15, zeta: 0.66 } as const;
export const GLIDE = { omega: 30, zeta: 1 } as const;

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

/**
 * CSS `linear()` easing that follows an under-damped spring from 0 to 1 (it overshoots
 * and settles). Used for menus that grow out of the button that opened them.
 */
export function springEasing(
  omega = 22,
  zeta = 0.62,
  samples = 36,
  seconds = 0.55,
): { easing: string; duration: number } {
  const wd = omega * Math.sqrt(1 - zeta * zeta);
  const points: string[] = [];
  for (let i = 0; i <= samples; i++) {
    const t = (i / samples) * seconds;
    const e = Math.exp(-zeta * omega * t);
    const value = 1 - e * (Math.cos(wd * t) + ((zeta * omega) / wd) * Math.sin(wd * t));
    points.push((i === samples ? 1 : value).toFixed(4));
  }
  return { easing: `linear(${points.join(', ')})`, duration: Math.round(seconds * 1000) };
}
