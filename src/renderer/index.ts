// Public entry point for M2 Unified GPU Renderer & CPU Fallback (src/renderer/**).

export { planFrame, POST_SEQUENCE_EFFECT_IDS, type PlanFrameOptions } from './planFrame';
export {
  parseCubeLut,
  parseCube,
  getCubeSync,
  cubeSettled,
  ensureCube,
  primeCube,
  loadBundledCubeLuts,
  sampleCubeLutTrilinear,
  applyCubeLutPixel,
  applyFilmLookPixel,
  isProceduralLookId,
  BUNDLED_CUBE_URLS,
  type CubeLut,
  type FilmLookId,
} from './CubeLut';
export {
  TexturePool,
  type PooledTarget,
  type PooledTexture,
  type TexturePoolOptions,
  type TexturePoolStats,
} from './TexturePool';
export { WebGL2Compositor } from './WebGL2Compositor';
export { CpuFallbackCompositor } from './CpuFallbackCompositor';
export {
  UnifiedCompositor,
  createUnifiedCompositor,
  type UnifiedCompositorOptions,
} from './UnifiedCompositor';
export { GL_COLOR_PIPELINE, BLEND_MODE_INDEX } from './shaders/common';
export {
  BUILTIN_FX_DEFS,
  FX_FRAG_MAP,
  LUT_FRAG_MAP,
  buildFxPasses,
  fxUniform,
  fxUniforms,
  resolveFxDef,
  type FxDef,
  type FxPass,
  type UniformValue,
} from './shaders/fx/index';
export {
  TRANSITION_SHADERS,
  resolveTransitionShader,
  type TransitionShaderEntry,
  type TransitionUniformCtx,
} from './shaders/transitions/index';
export {
  buildLayerPixelMatrix,
  computeFitRect,
  invertPlanarHomography,
  isIdentityPixelMatrix,
  pixelMatrixToClipMvp,
} from './transform25d';
