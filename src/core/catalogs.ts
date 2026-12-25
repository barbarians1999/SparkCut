// Canonical feature catalogs for ZuorenJiandao 2.0 (100% parity with 0.7.x).
// Pure TypeScript — zero DOM or Node dependencies.

export {
  FX_CATALOG,
  FX_IDS,
  FX_LIBRARY_VISIBLE,
  FX_ORDER,
  UNIVERSAL_TEXTURE_FX_IDS,
} from './catalogs/effects';
export type { BuiltinFxCatalogEntry } from './catalogs/effects';

export { LUT_CATALOG, LUT_IDS, LUT_ORDER } from './catalogs/luts';
export type { BuiltinLutCatalogEntry } from './catalogs/luts';

export {
  AUDIO_TRANSITION_ORDER,
  AUDIO_TRANSITION_TYPES,
  CSS_TRANSITION_TYPES,
  GLSL_TRANSITION_TYPES,
  TRANSITION_LABELS,
  TRANSITION_ORDER,
  parseBuiltinTransitionId,
} from './catalogs/transitions';

export {
  CLIP_BLEND_MODES,
  CLIP_MASK_PRESETS,
  FILTER_KEYFRAME_PROPS,
  KEYFRAME_PROPERTY_REGISTRY,
  KEYFRAME_PROPS,
  LAYER_SHADOW_PRESETS,
  NAMED_BEZIER_EASINGS,
  NAMED_EASINGS,
  NAMED_EASING_LABELS,
  PAPER_BACKGROUND_PRESETS,
  PAPER_PRESET_IDS,
  PICTURE_ANIMATIONS,
  PICTURE_COMBO_ANIMATIONS,
  TRANSFORM_3D_KEYFRAME_PROPS,
  ZOOM_SHAPE_LABELS,
  ZOOM_SHAPE_ORDER,
} from './catalogs/motion';
export type { KeyframePropertySpec, PaperBackgroundPreset } from './catalogs/motion';

export {
  ASPECT_PRESETS,
  CAMERA_PRESETS,
  CAMERA_PRESET_ORDER,
  TEXT_ANCHORS,
  TEXT_STYLE_PRESETS,
  TITLE_ANIMATIONS,
  VECTOR_SHAPE_DEFAULTS,
  VECTOR_SHAPE_KINDS,
} from './catalogs/textShapes';
export type { CameraPresetDefinition, TextStylePreset } from './catalogs/textShapes';

export {
  CAPTION_MOTION_OPTIONS,
  CAPTION_STYLES,
  CAPTION_STYLE_BY_ID,
  CAPTION_TEMPLATE_IDS,
  FALLBACK_CAPTION_TEMPLATE,
  captionStyleFor,
} from './catalogs/captions';

export {
  EXPLAINER_CARD_STYLE_OPTIONS,
  EXPLAINER_TEMPLATE_BY_ID,
  EXPLAINER_TEMPLATE_CATALOG,
  EXPLAINER_THEMES,
  EXPLAINER_THEME_OPTIONS,
} from './catalogs/explainers';
export type {
  ExplainerTemplateCatalogEntry,
  ExplainerTemplateId,
  ExplainerThemePalette,
} from './catalogs/explainers';
