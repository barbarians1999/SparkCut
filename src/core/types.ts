// Core domain types for ZuorenJiandao 2.0 (.zrjd2)
// Pure TypeScript types — zero DOM or Node dependencies so both browser and Node tsconfigs compile cleanly.

export const CURRENT_SCHEMA_VERSION = '2.0.0' as const;
export type SchemaVersion = typeof CURRENT_SCHEMA_VERSION;

export type TrackId = string;
export type TrackKind = 'video' | 'audio' | 'caption';
export type TrackVisualRole = 'text' | 'effect';
export type TrackNature = 'caption' | 'audio' | 'text' | 'effect' | 'video';
export type TrackRole = 'anchor' | 'follower';

export type AspectFit = 'contain' | 'cover';

export interface AspectPreset {
  label: string;
  width: number;
  height: number;
}

export interface TranscriptWord {
  id?: string;
  text: string;
  start: number; // ms
  end: number; // ms
  speaker?: string | null;
  deleted?: boolean;
}

export interface TranscriptVariantWord {
  i: number;
  text: string;
}

export interface TranscriptVariant {
  id: string;
  lang: string;
  kind: 'translation' | 'corrected';
  label: string;
  words: TranscriptVariantWord[];
}

export interface TranscriptCarrier {
  transcript?: TranscriptWord[];
  transcriptGenerationId?: string;
  transcriptStale?: boolean;
}

export interface RationalFrameRate {
  numerator: number;
  denominator: number;
}

export interface SourceClockMetadata {
  frameCount: number;
  frameRate: RationalFrameRate;
  dropFrame: boolean;
}

export type MediaAssetKind =
  | 'video'
  | 'image'
  | 'audio'
  | 'motion-graphic'
  | 'gif'
  | 'svg'
  | 'document'
  | 'file';

export type TimelineMediaAssetKind = Exclude<MediaAssetKind, 'document' | 'file'>;
export type AssetTranscribeStatus = 'running' | 'done' | 'failed';

export interface MediaAsset extends TranscriptCarrier {
  id: string;
  name: string;
  readonly sourceFilename?: string;
  readonly originalFilePath?: string;
  kind: MediaAssetKind;
  src: string;
  durationInFrames: number;
  fps?: number;
  hasAudio?: boolean;
  sourceRevision?: string;
  sourceContentHash?: string;
  sourceSize?: number;
  sourceModifiedAt?: number;
  sourceTimecode?: SourceClockMetadata;
  captureClock?: SourceClockMetadata;
  width?: number;
  height?: number;
  code?: string;
  props?: Record<string, unknown>;
  folderId?: string;
  favorite?: boolean;
  transcriptSourceRevision?: string;
  transcribeStatus?: AssetTranscribeStatus;
  transcribeError?: string;
}

export interface MediaFolder {
  id: string;
  name: string;
  parentId?: string;
}

export type CaptionAnchor =
  | 'top'
  | 'center'
  | 'bottom'
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'middle-left'
  | 'middle-center'
  | 'middle-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right';

export interface CaptionLayout {
  anchor?: CaptionAnchor;
  offsetXRatio?: number;
  offsetYRatio?: number;
  widthRatio?: number;
  scale?: number;
  scaleX?: number;
  scaleY?: number;
  rotation?: number;
  opacity?: number;
}

export type CaptionTemplate =
  | 'plain'
  | 'black-bar'
  | 'persona'
  | 'off-the-wall'
  | 'the-french-dispatch'
  | 'dogme'
  | 'boyz-n-the-hood'
  | 'bubble-pop'
  | 'submagic'
  | 'story'
  | 'bili'
  | 'luxe'
  | 'noir'
  | 'atelier'
  | 'product'
  | 'signal'
  | 'studio'
  | 'white-card'
  | 'bold-outline'
  | 'deyi-card'
  | 'tiktok'
  | 'netflix';

export type CaptionPacing = 'word' | 'phrase';

export type CaptionMotionPreset =
  | 'none'
  | 'fade-up'
  | 'pop'
  | 'word-pop'
  | 'karaoke-pulse';

export interface TranslatedCue {
  start: number;
  end: number;
  text: string;
}

export interface CaptionStyle {
  id: CaptionTemplate;
  label: string;
  labelZh: string;
  hint: string;
  fontFamily: string;
  fontAssetId?: string | null;
  fontSize: number;
  fontWeight: number;
  fontStyle?: 'normal' | 'italic' | 'oblique';
  textAlign?: 'left' | 'center' | 'right';
  underline?: boolean;
  strike?: boolean;
  letterSpacing?: number;
  lineHeight?: number;
  color: string;
  highlightColor: string;
  highlightBackground?: string;
  strokeColor: string;
  strokeWidth: number;
  strokeOpacity?: number;
  textShadow: string;
  textShadowSize?: number;
  boxBorderColor?: string;
  boxBorderWidth?: number;
  boxBorderOpacity?: number;
  boxBorderRadius?: number;
  boxShadow?: string;
  boxShadowSize?: number;
  textTransform?: 'none' | 'uppercase';
  displayMode?: 'stacked' | 'inline';
  wordsPerPage?: number;
  maxLines?: number;
  wholeLine?: boolean;
  background?: string;
  backgroundOpacity?: number;
}

export type CaptionStyleOverride = Partial<
  Omit<CaptionStyle, 'id' | 'label' | 'labelZh' | 'hint'>
>;

export interface CaptionWordOverride {
  wordRef?: string;
  hidden?: boolean;
  text?: string;
  forceBreak?: boolean;
  timingOffsetMs?: number;
}

export interface CaptionSourceSpan {
  wordRef: string;
  startMs: number;
  endMs: number;
  sourceText: string;
  timingOffsetMs?: number;
}

export interface CaptionDisplayCuePart {
  id: string;
  text: string;
  sourceSpans: CaptionSourceSpan[];
}

export interface CaptionDisplayCueEdit {
  id: string;
  coveredWordRefs: string[];
  parts: CaptionDisplayCuePart[];
}

export interface CaptionSourceEntry {
  id: string;
  itemId: string;
  words?: TranscriptWord[];
  trackOrder?: number;
  variant?: { variantKind: 'translation'; languageCode: string };
  label?: string;
  visible?: boolean;
  priority?: number;
  slotId?: string;
  anchor?: CaptionAnchor;
  offsetXRatio?: number;
  offsetYRatio?: number;
  scale?: number;
  rotation?: number;
  opacity?: number;
  widthRatio?: number;
  heightRatio?: number;
  style?: CaptionStyleOverride;
  displayCueEdits?: CaptionDisplayCueEdit[];
}

export interface CaptionSlot {
  id: string;
  anchor: CaptionAnchor;
  offsetXRatio?: number;
  offsetYRatio?: number;
  widthRatio?: number;
  heightRatio?: number;
}

export type CaptionLayoutPolicy =
  | { mode: 'single-lane'; maxVisibleSources?: number }
  | { mode: 'auto-stack'; maxVisibleSources?: number }
  | { mode: 'manual-slots'; slots: CaptionSlot[] };

export interface CaptionPerSource {
  maxLines?: number;
}

export interface CaptionsData {
  enabled: boolean;
  template: CaptionTemplate;
  pacing: CaptionPacing;
  motionPreset?: CaptionMotionPreset;
  sourceItemId?: string | null;
  sources?: string[];
  sourceMode?: 'item' | 'timeline';
  words?: TranscriptWord[];
  offsetFrames?: number;
  bilingual?: boolean;
  translationLang?: string;
  translation?: TranslatedCue[];
  translationFingerprint?: string;
  captionVariantId?: string;
  wordOverrides?: Record<number, CaptionWordOverride>;
  styleOverride?: CaptionStyleOverride;
  cueFonts?: Record<string, Pick<CaptionStyleOverride, 'fontFamily' | 'fontAssetId'>>;
  layout?: CaptionLayout;
  sourceEntries?: CaptionSourceEntry[];
  layoutPolicy?: CaptionLayoutPolicy | null;
  perSource?: Record<string, CaptionPerSource>;
}

export interface CaptionPage {
  words: TranscriptWord[];
  start: number; // ms
  end: number; // ms
}

export interface ClipFilters {
  brightness?: number;
  contrast?: number;
  saturate?: number;
  blur?: number;
}

export interface ReframeKeyframe {
  frame: number;
  focalPointX: number;
  focalPointY: number;
  magnification: number;
}

export interface ReframeCurveV1 {
  version: 1;
  timebase: 'effect-frame';
  coordinateSpace: 'composition-normalized';
  keyframes: ReframeKeyframe[];
}

export type ZoomShape =
  | 'hold'
  | 'punch'
  | 'slow-push'
  | 'instant'
  | 'zoom-out'
  | 'ease-in'
  | 'bounce'
  | 'snap'
  | 'pulse'
  | 'whip-in';

export interface ZoomEffect {
  magnification?: number;
  focalPointX?: number;
  focalPointY?: number;
  shape?: ZoomShape;
  easeInFrames?: number;
  easeOutFrames?: number;
  reframeCurve?: ReframeCurveV1;
  envelope?: number[];
  label?: string;
}

export type NamedKeyframeEasing =
  | 'linear'
  | 'easeIn'
  | 'easeOut'
  | 'easeInOut'
  | 'cubicOut'
  | 'cubicIn'
  | 'expoOut'
  | 'quartInOut'
  | 'springOut';

export type CubicBezierTuple = [number, number, number, number];

export type KeyframeEasing =
  | NamedKeyframeEasing
  | CubicBezierTuple;

export interface Keyframe {
  frame: number;
  value: number;
  easing?: KeyframeEasing;
}

export type KeyframeProp =
  | 'x'
  | 'y'
  | 'scale'
  | 'scaleX'
  | 'scaleY'
  | 'rotation'
  | 'opacity'
  | 'borderRadius'
  | 'perspective'
  | 'rotateX'
  | 'rotateY'
  | 'skewX'
  | 'skewY'
  | 'brightness'
  | 'contrast'
  | 'saturate'
  | 'blur'
  | 'maskX'
  | 'maskY'
  | 'maskWidth'
  | 'maskHeight'
  | 'maskFeather'
  | 'volume';

export type ItemKeyframes = Partial<Record<KeyframeProp, Keyframe[]>>;

export interface FlexCrop {
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
}

export type ClipMaskType = 'rectangle' | 'ellipse' | 'circle' | 'polygon' | 'image';

export type MaskPresetId =
  | 'rectangle'
  | 'rounded'
  | 'circle'
  | 'ellipse'
  | 'slant-right'
  | 'slant-left'
  | 'trapezoid'
  | 'diamond'
  | 'free-quad'
  | 'torn-paper'
  | 'tv-window';

export interface ClipMask {
  type: ClipMaskType;
  x: number;
  y: number;
  width: number;
  height: number;
  feather?: number;
  cornerRadius?: number;
  points?: Array<[number, number]>;
  invert?: boolean;
  maskSrc?: string;
  maskAssetId?: string;
  maskChannel?: 'luminance' | 'alpha';
}

export type ClipBlendMode =
  | 'normal'
  | 'multiply'
  | 'screen'
  | 'overlay'
  | 'soft-light'
  | 'hard-light'
  | 'darken'
  | 'lighten'
  | 'color-dodge'
  | 'color-burn'
  | 'difference'
  | 'luminosity';

export interface ClipTransform {
  scale?: number;
  scaleX?: number;
  scaleY?: number;
  x?: number;
  y?: number;
  rotation?: number;
  perspective?: number;
  rotateX?: number;
  rotateY?: number;
  skewX?: number;
  skewY?: number;
  opacity?: number;
  borderRadius?: number;
  crop?: FlexCrop;
  blendMode?: ClipBlendMode;
  parentId?: string;
  parallax?: number;
}

export type ClipEffectValue = number | number[];

export interface ClipEffectMosaicTrack {
  sourceIdentity: string;
  sourceWidth: number;
  sourceHeight: number;
  points: Array<{ sourceFrame: number; x: number; y: number }>;
}

export interface ClipEffect {
  id: string;
  assetId: string;
  overrides?: Record<string, ClipEffectValue>;
  mosaicTrack?: ClipEffectMosaicTrack;
}

export interface CompositionMosaic {
  shape: 'rectangle' | 'ellipse';
  centerX: number;
  centerY: number;
  width: number;
  height: number;
  strength: number;
  feather: number;
  opacity: number;
}

export type PictureAnimation =
  | 'none'
  | 'fade'
  | 'push-left'
  | 'push-right'
  | 'slide-up'
  | 'slide-down'
  | 'zoom'
  | 'whip'
  | 'zoom-out'
  | 'spin-left'
  | 'spin-right'
  | 'pop'
  | 'blur'
  | 'whip-left'
  | 'whip-up'
  | 'whip-down';

export type PictureComboAnimation =
  | 'none'
  | 'pulse'
  | 'float'
  | 'shake-soft'
  | 'swing';

export type PaperPresetId =
  | 'none'
  | 'custom'
  | 'crimson-archive'
  | 'warm-xuan'
  | 'charcoal-dossier'
  | 'ink-blueprint';

export type TextEntrance =
  | 'none'
  | 'fade'
  | 'baseline-up'
  | 'stagger-up'
  | 'word-stagger'
  | 'highlighter'
  | 'slide-up'
  | 'slide-down'
  | 'slide-left'
  | 'slide-right'
  | 'whip-left'
  | 'whip-right'
  | 'scale'
  | 'typewriter'
  | 'wipe'
  | 'blur'
  | 'spring'
  | 'tracking';

export type TextWritingMode = 'horizontal' | 'vertical-rl';
export type TextAnchor = 'center' | 'top-left' | 'middle-left';
export type AccentBarPosition = 'none' | 'left' | 'top';
export type TextUnderlineMode = 'none' | 'per-line-baseline';

export type VectorShapeKind =
  | 'line'
  | 'rect'
  | 'arrow'
  | 'path'
  | 'converge-arrows'
  | 'diverge-arrows'
  | 'bracket-arrow';

export type CameraScope = 'bound' | 'all-below';

export type ArchivalBorderStyle = 'thin-paper' | 'dark-line' | 'none';
export type FadeSide = 'bottom' | 'top' | 'left' | 'right';
export type LayerOutlineStyle = 'solid' | 'torn-paper';
export type LayerShadowPresetId = 'paper-soft' | 'floating-card' | 'deep-3d';

export type TimelineItemKind =
  | 'video'
  | 'image'
  | 'gif'
  | 'svg'
  | 'solid'
  | 'text'
  | 'shape'
  | 'motion-graphic'
  | 'captions'
  | 'audio'
  | 'mosaic'
  | 'camera'
  | 'sequence';

export interface TimelineItem extends TranscriptCarrier {
  id: string;
  mainClipId?: string;
  track: TrackId;
  startFrame: number;
  durationInFrames: number;
  name: string;
  kind: TimelineItemKind;
  templateId?: string;
  code?: string;
  props?: Record<string, unknown>;
  width?: number;
  height?: number;
  src?: string;
  readonly sourceFilename?: string;
  readonly originalFilePath?: string;
  sourceAssetId?: string;
  sourceRevision?: string;
  sourceContentHash?: string;
  timelineId?: string;
  frameOffset?: number;
  sourceDurationInFrames?: number;
  disabled?: boolean;
  pictureDisabled?: boolean;
  multicamGroupId?: string;
  multicamAngleId?: string;
  volume?: number;
  duckByTrack?: TrackId;
  duckDb?: number;
  duckAttackMs?: number;
  duckReleaseMs?: number;
  audioDetached?: boolean;
  srcInFrame?: number;
  fadeInFrames?: number;
  fadeOutFrames?: number;
  audioFadeInFrames?: number;
  audioFadeOutFrames?: number;
  transform?: ClipTransform;
  posterizeFps?: number;
  keyframes?: ItemKeyframes;
  filters?: ClipFilters;
  mask?: ClipMask;
  mosaic?: CompositionMosaic;
  backgroundFill?: boolean;
  backgroundFillMode?: 'blur' | 'solid';
  backgroundFillColor?: string;
  backgroundFillStrength?: number;
  zoom?: ZoomEffect;
  effects?: ClipEffect[];
  playbackRate?: number;
  variants?: TranscriptVariant[];
  denoisedSrc?: string | null;
  denoiseStrength?: number | null;
}

export type CssTransitionType =
  | 'cross-dissolve'
  | 'dip-to-black'
  | 'soft-wipe'
  | 'whip-pan'
  | 'flash'
  | 'luma-blend'
  | 'ink-bleed'
  | 'archival-line-wipe';

export type GlslTransitionType =
  | CssTransitionType
  | 'page-curl'
  | 'rack-focus'
  | 'organic-dissolve'
  | 'impact-shake'
  | 'anticipation-zoom'
  | 'clean-line-wipe'
  | 'circle-wipe'
  | 'radial-blur'
  | 'glitch-cut'
  | 'dip-to-color'
  | 'mosaic-reveal'
  | 'blinds-reveal'
  | 'split-slide';

export type AudioTransitionType = 'audio-cross-fade';

export type TransitionType =
  | GlslTransitionType
  | AudioTransitionType
  | 'custom-shader';

export type TransitionDirection = 'left' | 'right' | 'up' | 'down';

export interface TransitionItem {
  id: string;
  type: TransitionType;
  durationInFrames: number;
  outgoingItemId: string;
  incomingItemId: string;
  trackId: TrackId;
  enabled?: boolean;
  direction?: TransitionDirection;
  originX?: number;
  originY?: number;
  lineColor?: string;
  lineWidthPx?: number;
  customFrag?: string;
  customUniforms?: Record<string, number>;
  customLabel?: string;
}

export interface TrackAudioRouting {
  duckDepthDb?: number;
  gainDb?: number;
  duckByTrack?: TrackId;
  duckAttackMs?: number;
  duckReleaseMs?: number;
}

export interface TrackConfig {
  kind?: TrackKind;
  visualRole?: TrackVisualRole;
  name?: string;
  captions?: CaptionsData | null;
  hidden?: boolean;
  muted?: boolean;
  soloed?: boolean;
  locked?: boolean;
  collapsed?: boolean;
  heightPx?: number;
  isMain?: boolean;
  role?: TrackRole;
  audioRouting?: TrackAudioRouting;
}

export type MarkerColor =
  | 'blue'
  | 'cyan'
  | 'fuchsia'
  | 'green'
  | 'pink'
  | 'purple'
  | 'red'
  | 'yellow';

export interface Marker {
  id: string;
  scope: 'project' | 'item';
  itemId?: string;
  fromFrame: number;
  durationFrames: number;
  note: string;
  color: MarkerColor;
}

export type WatermarkPosition = 'tl' | 'tr' | 'bl' | 'br';

export interface Watermark {
  enabled: boolean;
  text: string;
  position: WatermarkPosition;
  opacity: number;
  fontSize?: number;
  color?: string;
}

export interface TimelineLinkGroup {
  id: string;
  itemIds: string[];
  anchorItemId: string;
  mode: 'linked' | 'sync-lock' | 'group';
}

export interface TimelineFoldGroup {
  id: string;
  track: TrackId;
  itemIds: string[];
  collapsed: boolean;
  label?: string;
  sourceTranscript?: TranscriptWord[];
  transcriptGenerationId?: string;
  sourceVariants?: TranscriptVariant[];
  sourceSpan?: { srcStartFrame: number; srcEndFrame: number };
}

export interface MulticamSyncEvidence {
  angleId: string;
  method: 'source-timecode' | 'capture-clock' | 'audio';
  confidence: number;
  offsetFrames: number;
  referenceClockFrame?: number;
  angleClockFrame?: number;
  lagSeconds?: number;
}

export interface MulticamAngle {
  id: string;
  itemId: string;
  source: TimelineItem;
  label: string;
  micRole?: 'program' | 'reference' | 'camera' | 'scratch' | 'none';
  offsetFrames: number;
  confidence: number;
}

export interface MulticamAngleDecision {
  id: string;
  fromFrame: number;
  toFrame: number;
  angleId: string;
}

export interface MulticamGroup {
  id: string;
  referenceAngleId: string;
  masterAngleId: string;
  angles: MulticamAngle[];
  syncMethod: 'source-timecode' | 'capture-clock' | 'audio';
  evidence: MulticamSyncEvidence[];
  decisions?: MulticamAngleDecision[];
}

export interface FxNumberProperty {
  key: string;
  label: string;
  kind?: 'number';
  default: number;
  min: number;
  max: number;
  step?: number;
  uniform?: string;
}

export interface FxColorProperty {
  key: string;
  label: string;
  kind: 'color';
  default: number[];
  uniform?: string;
}

export type FxProperty = FxNumberProperty | FxColorProperty;

export interface SerializableFxDef {
  id: string;
  name: string;
  desc: string;
  frag: string;
  props: FxProperty[];
  passes?: string[];
  cube?: string;
}

export interface DesignColor {
  role: string;
  value: string;
}

export interface DesignFont {
  family: string;
  role: string;
}

export interface DesignStyle {
  colors: DesignColor[];
  fonts: DesignFont[];
  styleGuide?: string;
}

export type DragCollisionMode = 'forbid' | 'overwrite' | 'ripple';

export interface TimelineInteractionConfig {
  mainTrackId?: TrackId;
  magnet?: boolean;
  mainTrackMagnet?: boolean;
  linkage?: boolean;
  snapping?: boolean;
  previewAxis?: boolean;
  dragCollisionMode?: DragCollisionMode;
  linkedKinds?: Array<'text' | 'video' | 'image' | 'audio' | 'other'>;
  defaultImportTracks?: Partial<Record<TrackKind, TrackId>>;
  selectedTrackId?: TrackId;
}

export type TimelineInteractionSettings = TimelineInteractionConfig;

export interface TimelineDoc {
  id: string;
  name: string;
  order: number;
  hidden?: boolean;
  fps: number;
  width: number;
  height: number;
  fit?: AspectFit;
  compositingOrder?: 'tracks';
  trackOrder: TrackId[];
  tracks: Record<TrackId, TrackConfig>;
  items: Record<string, TimelineItem>;
  itemOrderByTrack: Record<TrackId, string[]>;
  transitions: Record<string, TransitionItem>;
  captions?: CaptionsData | null;
  markers: Marker[];
  watermark: Watermark;
  interaction?: TimelineInteractionConfig;
  linkGroups?: TimelineLinkGroup[];
  foldGroups?: TimelineFoldGroup[];
  multicamGroups?: MulticamGroup[];
  captionsHidden?: boolean;
  selectedId?: string | null;
  selectedIds?: string[];
}

export interface ProjectDoc {
  schemaVersion: SchemaVersion;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  activeTimelineId: string;
  media: Record<string, MediaAsset>;
  mediaFolders: Record<string, MediaFolder>;
  timelines: Record<string, TimelineDoc>;
  designStyle?: DesignStyle;
  customShaders?: Record<string, SerializableFxDef>;
}
