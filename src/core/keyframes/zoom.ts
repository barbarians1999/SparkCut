import type { ResolvedZoomState } from '../contracts';
import { clamp, clamp01 } from '../math';
import type { ZoomEffect, ZoomShape } from '../types';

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
