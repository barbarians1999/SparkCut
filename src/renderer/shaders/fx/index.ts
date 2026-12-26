// Unified FX & LUT shader registry + multi-pass graph compiler (all 37 FX + 16 LUTs/looks + custom:*).

import { FX_CATALOG, LUT_CATALOG } from '../../../core/catalogs';
import type { ClipEffect, ClipEffectValue, FxProperty, SerializableFxDef } from '../../../core/types';
import { getCubeSync, type CubeLut } from '../../CubeLut';
import { SEPARABLE_BLUR_FRAG } from '../common';
import {
  ASCII_RAIN_COMPOSITE_FRAG,
  ASCII_RAIN_FRAG,
  FX_FRAG_MAP,
  GAUSSIAN_COPY_FRAG,
  GAUSSIAN_REGION_FRAG,
  TILT_SHIFT_PASS1_FRAG,
  TILT_SHIFT_PASS2_FRAG,
  gaussianFragment,
} from './fxShaders';
import { LUT_FRAG_MAP } from './lookShaders';

export type UniformValue = number | number[];

export interface FxPass {
  frag: string;
  uniforms?: Record<string, UniformValue>;
  inputFrom?: number;
  samplers?: Record<string, number>;
  lut3d?: CubeLut;
  /** Optional resolution multiplier (0 < scale <= 1) for pyramid-downsampled blur passes. */
  scale?: number;
}

export interface FxDef {
  id: string;
  name: string;
  desc: string;
  frag: string;
  props: readonly FxProperty[];
  passes?: readonly string[];
  pipeline?: (uniforms: Record<string, UniformValue>) => FxPass[];
  cube?: string;
}

export function fxUniform(
  p: FxProperty,
  overrides?: Record<string, ClipEffectValue>,
): UniformValue {
  const v = overrides?.[p.key];
  if (p.kind === 'color') {
    return Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)
      ? v.map((n) => Math.min(1, Math.max(0, n)))
      : [...p.default];
  }
  const raw = typeof v === 'number' && Number.isFinite(v) ? v : p.default;
  return Math.min(p.max, Math.max(p.min, raw));
}

export function fxUniforms(
  def: Pick<FxDef, 'props'>,
  overrides?: Record<string, ClipEffectValue>,
): Record<string, UniformValue> {
  const out: Record<string, UniformValue> = {};
  for (const p of def.props) {
    out[p.uniform ?? `u_${p.key}`] = fxUniform(p, overrides);
  }
  return out;
}

function buildBuiltinFxRegistry(): Record<string, FxDef> {
  const out: Record<string, FxDef> = {};
  for (const [id, entry] of Object.entries(FX_CATALOG)) {
    const frag = FX_FRAG_MAP[id] ?? GAUSSIAN_COPY_FRAG;
    if (id === 'builtin:fx-local-gaussian-blur') {
      out[id] = {
        ...entry,
        frag: GAUSSIAN_COPY_FRAG,
        pipeline: (uniforms) => {
          const strength = typeof uniforms.u_strength === 'number' ? uniforms.u_strength : 70;
          const safe = Number.isFinite(strength) ? Math.max(1, Math.min(100, strength)) : 70;
          const rawSigma = Math.max(1, Math.round(safe * 0.24));
          // Pyramid downsampling cuts 1080p local Gaussian blur taps by 16x-60x.
          // Use a 2-step 1.0 -> 0.5 -> 0.25 downsample when scale=0.25 so every output
          // texel cleanly box-averages the full 4x4 patch (no fine-line/text aliasing).
          const scale = rawSigma >= 10 ? 0.25 : rawSigma >= 4 ? 0.5 : 1;
          const blur = gaussianFragment(strength, scale);
          if (scale === 0.25) {
            return [
              { frag: GAUSSIAN_COPY_FRAG },
              { frag: GAUSSIAN_COPY_FRAG, scale: 0.5 },
              { frag: blur, scale, uniforms: { u_direction: [1, 0] } },
              { frag: blur, scale, uniforms: { u_direction: [0, 1] } },
              { frag: GAUSSIAN_REGION_FRAG, inputFrom: 0, samplers: { u_blurred: 3 }, uniforms },
            ];
          }
          return [
            { frag: GAUSSIAN_COPY_FRAG },
            { frag: blur, scale, uniforms: { u_direction: [1, 0] } },
            { frag: blur, scale, uniforms: { u_direction: [0, 1] } },
            { frag: GAUSSIAN_REGION_FRAG, inputFrom: 0, samplers: { u_blurred: 2 }, uniforms },
          ];
        },
      };
    } else if (id === 'builtin:fx-ascii-rain') {
      out[id] = {
        ...entry,
        frag: ASCII_RAIN_FRAG,
        pipeline: (uniforms) => {
          const blurRadius = typeof uniforms.u_blurRadius === 'number' ? uniforms.u_blurRadius : 2;
          const sepRadius = Math.max(0.5, blurRadius * 2);
          return [
            { frag: ASCII_RAIN_FRAG, uniforms },
            { frag: SEPARABLE_BLUR_FRAG, uniforms: { u_direction: [1, 0], u_radius: sepRadius } },
            { frag: SEPARABLE_BLUR_FRAG, uniforms: { u_direction: [0, 1], u_radius: sepRadius } },
            { frag: ASCII_RAIN_COMPOSITE_FRAG, inputFrom: 0, samplers: { u_bloom: 2 }, uniforms },
          ];
        },
      };
    } else if (id === 'builtin:fx-tilt-shift') {
      out[id] = {
        ...entry,
        frag: TILT_SHIFT_PASS1_FRAG,
        passes: [TILT_SHIFT_PASS1_FRAG, TILT_SHIFT_PASS2_FRAG],
      };
    } else {
      out[id] = { ...entry, frag };
    }
  }
  for (const [id, entry] of Object.entries(LUT_CATALOG)) {
    const frag = LUT_FRAG_MAP[id];
    if (!frag) continue;
    out[id] = { ...entry, frag };
  }
  return out;
}

export const BUILTIN_FX_DEFS: Record<string, FxDef> = buildBuiltinFxRegistry();

export function resolveFxDef(
  assetId: string,
  customShaders?: Record<string, SerializableFxDef>,
): FxDef | undefined {
  if (BUILTIN_FX_DEFS[assetId]) return BUILTIN_FX_DEFS[assetId];
  const custom = customShaders?.[assetId];
  if (custom) {
    return {
      id: custom.id,
      name: custom.name,
      desc: custom.desc,
      frag: custom.frag,
      props: custom.props,
      ...(custom.passes ? { passes: custom.passes } : {}),
      ...(custom.cube ? { cube: custom.cube } : {}),
    };
  }
  return undefined;
}

function appendRebasedPasses(out: FxPass[], local: readonly FxPass[]): number {
  const offset = out.length;
  for (const pass of local) {
    out.push({
      ...pass,
      inputFrom: pass.inputFrom == null ? undefined : pass.inputFrom + offset,
      samplers: pass.samplers
        ? Object.fromEntries(
            Object.entries(pass.samplers).map(([name, index]) => [name, index + offset]),
          )
        : undefined,
    });
  }
  return offset;
}

/** Flatten clip effects into an ordered WebGL2 pass graph. */
export function buildFxPasses(
  effects: readonly ClipEffect[],
  time: number,
  customShaders?: Record<string, SerializableFxDef>,
): FxPass[] {
  const out: FxPass[] = [];
  let sharedLocalGaussianBlur: { blurFrag: string; blurredPassIndex: number } | null = null;
  for (const fx of effects) {
    const def = resolveFxDef(fx.assetId, customShaders);
    if (!def) continue;
    const uniforms: Record<string, UniformValue> = {
      ...fxUniforms(def, fx.overrides),
      u_time: time,
    };
    let lut3d: CubeLut | undefined;
    if (def.cube) {
      lut3d = getCubeSync(def.cube) ?? undefined;
      if (!lut3d) uniforms.u_intensity = 0;
    }
    const local: FxPass[] =
      def.pipeline?.(uniforms) ??
      def.passes?.map((frag) => ({ frag, uniforms })) ??
      [{ frag: def.frag, uniforms, lut3d }];

    if (def.id === 'builtin:fx-local-gaussian-blur' && (local.length === 4 || local.length === 5)) {
      const blurIdx = local.length === 5 ? 2 : 1;
      const blurredIdx = local.length === 5 ? 3 : 2;
      const regionIdx = local.length === 5 ? 4 : 3;
      const blurPass = local[blurIdx];
      const regionPass = local[regionIdx];
      if (blurPass && regionPass) {
        const blurFrag = blurPass.frag;
        if (sharedLocalGaussianBlur && sharedLocalGaussianBlur.blurFrag === blurFrag) {
          out.push({
            ...regionPass,
            inputFrom: undefined,
            samplers: { u_blurred: sharedLocalGaussianBlur.blurredPassIndex },
          });
          continue;
        }
        const offset = appendRebasedPasses(out, local);
        sharedLocalGaussianBlur = { blurFrag, blurredPassIndex: offset + blurredIdx };
        continue;
      }
    }
    sharedLocalGaussianBlur = null;
    appendRebasedPasses(out, local);
  }
  return out;
}

export { FX_FRAG_MAP, LUT_FRAG_MAP };
