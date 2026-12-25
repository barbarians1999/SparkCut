// Keyframe interpolation, ZoomEffect, PictureAnimations, posterizeFps, Mask, Styling & CameraRig math.
// 100% parity with 0.7.x; pure TypeScript with zero DOM or Node dependencies.

export { bezierControlPointsOf, easeProgress, isValidEasing } from './keyframes/easing';

export {
  coerceKeyframeValue,
  sampleKeyframes,
  scaleItemKeyframes,
  scaleKeyframes,
  splitItemKeyframes,
  splitKeyframes,
  upsertKeyframe,
  volumeAtFrame,
} from './keyframes/sampling';

export {
  quantizePosterizeFrame,
  resolveClipScaleAxes,
  resolveFiltersAt,
  resolveTransformAt,
} from './keyframes/transforms';

export { easeFrames, sampleEnvelope, shapeCurve, zoomAt } from './keyframes/zoom';

export {
  animationFrames,
  animationProgress,
  pictureAnimationAt,
  pictureAnimationProgress,
  pictureAnimationTiming,
  pictureComboAt,
  rebasePictureAnimationAfterTiming,
  resolvePictureAnimation,
  resolvePictureComboAnimation,
  splitPictureAnimationProps,
} from './keyframes/animations';
export type { PictureComboSample, PictureMotionSample } from './keyframes/animations';

export {
  TORN_PAPER_MASK_DATA_URL,
  TV_WINDOW_MASK_DATA_URL,
  buildTornPaperMaskDataUrl,
  buildTvScreenMaskDataUrl,
  createClipMaskPreset,
  isValidClipMaskType,
  normalizeClipMask,
  resolveMaskAt,
} from './keyframes/masks';

export {
  hasActiveImageStyling,
  resolveImageStyling,
  resolveLayerStyling,
  resolvePaperBackground,
} from './keyframes/styling';
export type { ResolvedPaperBackground } from './keyframes/styling';

export {
  applyParallaxToSurface,
  clampParallax,
  collectItemCameraAncestors,
  createVirtualCameraItem,
  evaluateCameraSurfaceAtFrame,
  hasPotentialCameraRig,
  isVirtualCameraItem,
  resolveCameraScope,
  resolveItemCameraRigAt,
} from './keyframes/cameraRig';
