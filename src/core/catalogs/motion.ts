import type {
  ClipBlendMode,
  KeyframeProp,
  LayerShadowPresetId,
  MaskPresetId,
  NamedKeyframeEasing,
  PaperPresetId,
  PictureAnimation,
  PictureComboAnimation,
  ZoomShape,
} from '../types';

export interface KeyframePropertySpec {
  id: KeyframeProp;
  label: string;
  valueRange: readonly [number, number];
  editorRange: readonly [number, number];
  step: number;
  defaultValue: number;
}

export const KEYFRAME_PROPERTY_REGISTRY: Record<KeyframeProp, KeyframePropertySpec> = {
  x: { id: 'x', label: '水平', valueRange: [-400, 400], editorRange: [-100, 100], step: 1, defaultValue: 0 },
  y: { id: 'y', label: '垂直', valueRange: [-400, 400], editorRange: [-100, 100], step: 1, defaultValue: 0 },
  scale: { id: 'scale', label: '缩放比例', valueRange: [0, 10], editorRange: [0.1, 3], step: 0.05, defaultValue: 1 },
  scaleX: { id: 'scaleX', label: '横向缩放', valueRange: [0, 10], editorRange: [0.1, 3], step: 0.05, defaultValue: 1 },
  scaleY: { id: 'scaleY', label: '纵向缩放', valueRange: [0, 10], editorRange: [0.1, 3], step: 0.05, defaultValue: 1 },
  rotation: { id: 'rotation', label: '旋转', valueRange: [-3600, 3600], editorRange: [-180, 180], step: 1, defaultValue: 0 },
  opacity: { id: 'opacity', label: '透明', valueRange: [0, 1], editorRange: [0, 1], step: 0.01, defaultValue: 1 },
  borderRadius: { id: 'borderRadius', label: '圆角', valueRange: [0, 1000], editorRange: [0, 500], step: 1, defaultValue: 0 },
  perspective: { id: 'perspective', label: '透视景深', valueRange: [200, 4000], editorRange: [200, 3000], step: 25, defaultValue: 1000 },
  rotateX: { id: 'rotateX', label: 'X轴倾斜', valueRange: [-75, 75], editorRange: [-75, 75], step: 1, defaultValue: 0 },
  rotateY: { id: 'rotateY', label: 'Y轴倾斜', valueRange: [-75, 75], editorRange: [-75, 75], step: 1, defaultValue: 0 },
  skewX: { id: 'skewX', label: '水平斜切', valueRange: [-45, 45], editorRange: [-45, 45], step: 1, defaultValue: 0 },
  skewY: { id: 'skewY', label: '垂直斜切', valueRange: [-45, 45], editorRange: [-45, 45], step: 1, defaultValue: 0 },
  brightness: { id: 'brightness', label: '亮度', valueRange: [0, 2], editorRange: [0, 2], step: 0.05, defaultValue: 1 },
  contrast: { id: 'contrast', label: '对比', valueRange: [0, 2], editorRange: [0, 2], step: 0.05, defaultValue: 1 },
  saturate: { id: 'saturate', label: '饱和', valueRange: [0, 2], editorRange: [0, 2], step: 0.05, defaultValue: 1 },
  blur: { id: 'blur', label: '模糊', valueRange: [0, 30], editorRange: [0, 30], step: 0.5, defaultValue: 0 },
  maskX: { id: 'maskX', label: '遮罩左侧', valueRange: [0, 1], editorRange: [0, 1], step: 0.01, defaultValue: 0 },
  maskY: { id: 'maskY', label: '遮罩顶部', valueRange: [0, 1], editorRange: [0, 1], step: 0.01, defaultValue: 0 },
  maskWidth: { id: 'maskWidth', label: '遮罩宽度', valueRange: [0.001, 1], editorRange: [0.001, 1], step: 0.01, defaultValue: 1 },
  maskHeight: { id: 'maskHeight', label: '遮罩高度', valueRange: [0.001, 1], editorRange: [0.001, 1], step: 0.01, defaultValue: 1 },
  maskFeather: { id: 'maskFeather', label: '羽化', valueRange: [0, 0.5], editorRange: [0, 0.5], step: 0.005, defaultValue: 0 },
  volume: { id: 'volume', label: '音量', valueRange: [0, 2], editorRange: [0, 2], step: 0.05, defaultValue: 1 },
};

export const KEYFRAME_PROPS = Object.freeze(
  Object.keys(KEYFRAME_PROPERTY_REGISTRY) as KeyframeProp[],
);

export const TRANSFORM_3D_KEYFRAME_PROPS = Object.freeze([
  'perspective',
  'rotateX',
  'rotateY',
  'skewX',
  'skewY',
] as const satisfies readonly KeyframeProp[]);

export const FILTER_KEYFRAME_PROPS = Object.freeze([
  'brightness',
  'contrast',
  'saturate',
  'blur',
] as const satisfies readonly KeyframeProp[]);

export const NAMED_EASINGS: readonly NamedKeyframeEasing[] = [
  'linear',
  'easeIn',
  'easeOut',
  'easeInOut',
  'cubicOut',
  'cubicIn',
  'expoOut',
  'quartInOut',
  'springOut',
];

export const NAMED_BEZIER_EASINGS: Record<Exclude<NamedKeyframeEasing, 'linear'>, readonly [number, number, number, number]> = {
  easeIn: [0.42, 0, 1, 1],
  easeOut: [0, 0, 0.58, 1],
  easeInOut: [0.42, 0, 0.58, 1],
  cubicOut: [0.22, 1, 0.36, 1],
  expoOut: [0.16, 1, 0.3, 1],
  cubicIn: [0.32, 0, 0.67, 0],
  quartInOut: [0.76, 0, 0.24, 1],
  springOut: [0.34, 1.36, 0.64, 1],
};

export const NAMED_EASING_LABELS: Record<
  NamedKeyframeEasing,
  { zh: string; en: string }
> = {
  expoOut: { zh: '先快后慢稳停', en: 'Fast-Out Smooth Stop' },
  cubicIn: { zh: '先慢后快离场', en: 'Slow-In Fast Exit' },
  quartInOut: { zh: '两头慢中间快', en: 'Slow Ends Fast Middle' },
  springOut: { zh: '轻微回弹', en: 'Gentle Bounce' },
  cubicOut: { zh: '柔和减速', en: 'Soft Decelerate' },
  easeInOut: { zh: '缓入缓出', en: 'Ease In-Out' },
  easeOut: { zh: '缓出', en: 'Ease Out' },
  easeIn: { zh: '缓入', en: 'Ease In' },
  linear: { zh: '匀速直线', en: 'Linear' },
};

export const PICTURE_ANIMATIONS: ReadonlyArray<{ id: PictureAnimation; label: string }> = [
  { id: 'none', label: '无' },
  { id: 'fade', label: '淡入／淡出' },
  { id: 'push-left', label: '左侧推入／退出' },
  { id: 'push-right', label: '右侧推入／退出' },
  { id: 'slide-up', label: '下方滑入／退出' },
  { id: 'slide-down', label: '上方滑入／退出' },
  { id: 'zoom', label: '缩放显现／收起' },
  { id: 'whip', label: '甩入／甩出' },
  { id: 'zoom-out', label: '拉远显现／放大退出' },
  { id: 'spin-left', label: '左旋入场／左旋退出' },
  { id: 'spin-right', label: '右旋入场／右旋退出' },
  { id: 'pop', label: '弹入／弹出' },
  { id: 'blur', label: '柔焦显现／柔焦消失' },
  { id: 'whip-left', label: '左甩入／左甩出' },
  { id: 'whip-up', label: '向上甩入／向上甩出' },
  { id: 'whip-down', label: '向下甩入／向下甩出' },
];

export const PICTURE_COMBO_ANIMATIONS: ReadonlyArray<{
  id: PictureComboAnimation;
  label: string;
  labelEn: string;
}> = [
  { id: 'none', label: '无', labelEn: 'None' },
  { id: 'pulse', label: '心跳呼吸脉冲', labelEn: 'Heartbeat Pulse' },
  { id: 'float', label: '轻盈悬浮漂浮', labelEn: 'Gentle Float' },
  { id: 'shake-soft', label: '轻微震动强调', labelEn: 'Soft Shake' },
  { id: 'swing', label: '缓慢摇摆', labelEn: 'Soft Swing' },
];

export const ZOOM_SHAPE_ORDER: readonly ZoomShape[] = [
  'punch',
  'hold',
  'slow-push',
  'instant',
  'zoom-out',
  'ease-in',
  'bounce',
  'snap',
  'pulse',
  'whip-in',
];

export const ZOOM_SHAPE_LABELS: Record<ZoomShape, string> = {
  punch: '冲击',
  hold: '推进拉回',
  'slow-push': '慢推',
  instant: '瞬时',
  'zoom-out': '拉远',
  'ease-in': '缓入推近',
  bounce: '弹性推近',
  snap: '快切推近',
  pulse: '心跳脉冲',
  'whip-in': '甩入推近',
};

export const CLIP_MASK_PRESETS: ReadonlyArray<{ id: MaskPresetId; label: string }> = [
  { id: 'rectangle', label: '矩形' },
  { id: 'rounded', label: '圆角矩形' },
  { id: 'circle', label: '正圆' },
  { id: 'ellipse', label: '椭圆' },
  { id: 'slant-right', label: '右斜切窗' },
  { id: 'slant-left', label: '左斜切窗' },
  { id: 'trapezoid', label: '梯形画框' },
  { id: 'diamond', label: '菱形' },
  { id: 'free-quad', label: '自由四角' },
  { id: 'torn-paper', label: '撕纸毛边' },
  { id: 'tv-window', label: '复古电视窗' },
];

export const CLIP_BLEND_MODES: ReadonlyArray<{ id: ClipBlendMode; label: string }> = [
  { id: 'normal', label: '正常' },
  { id: 'multiply', label: '正片叠底（去白融纸）' },
  { id: 'screen', label: '滤色（去黑提亮）' },
  { id: 'overlay', label: '叠加（增强质感）' },
  { id: 'soft-light', label: '柔光（自然融合）' },
  { id: 'hard-light', label: '强光' },
  { id: 'darken', label: '变暗' },
  { id: 'lighten', label: '变亮' },
  { id: 'color-burn', label: '颜色加深' },
  { id: 'color-dodge', label: '颜色减淡' },
  { id: 'difference', label: '差值' },
  { id: 'luminosity', label: '明度' },
];

export const LAYER_SHADOW_PRESETS: Record<LayerShadowPresetId, { label: string; patch: Record<string, unknown> }> = {
  'paper-soft': {
    label: '轻柔纸影',
    patch: {
      layerShadowEnabled: true,
      layerShadowColor: '#000000',
      layerShadowOpacity: 36,
      layerShadowBlur: 18,
      layerShadowOffsetX: 0,
      layerShadowOffsetY: 8,
    },
  },
  'floating-card': {
    label: '悬浮卡片',
    patch: {
      layerShadowEnabled: true,
      layerShadowColor: '#000000',
      layerShadowOpacity: 48,
      layerShadowBlur: 32,
      layerShadowOffsetX: 4,
      layerShadowOffsetY: 16,
    },
  },
  'deep-3d': {
    label: '深邃立体',
    patch: {
      layerShadowEnabled: true,
      layerShadowColor: '#000000',
      layerShadowOpacity: 62,
      layerShadowBlur: 48,
      layerShadowOffsetX: 10,
      layerShadowOffsetY: 26,
    },
  },
};

export interface PaperBackgroundPreset {
  id: Exclude<PaperPresetId, 'none' | 'custom'>;
  label: string;
  colors: readonly [string, string, string];
  lineColor: string;
  defaultGrain: number;
  defaultVignette: number;
  defaultAccentLine: boolean;
}

export const PAPER_PRESET_IDS: readonly PaperPresetId[] = [
  'none',
  'custom',
  'crimson-archive',
  'warm-xuan',
  'charcoal-dossier',
  'ink-blueprint',
];

export const PAPER_BACKGROUND_PRESETS: readonly PaperBackgroundPreset[] = [
  {
    id: 'crimson-archive',
    label: '深红档案底',
    colors: ['#7f1418', '#5e0a0e', '#360507'],
    lineColor: '#d4af37',
    defaultGrain: 22,
    defaultVignette: 35,
    defaultAccentLine: true,
  },
  {
    id: 'warm-xuan',
    label: '暖黄宣纸底',
    colors: ['#f4ecda', '#eadec5', '#dbc8a8'],
    lineColor: '#a62121',
    defaultGrain: 20,
    defaultVignette: 28,
    defaultAccentLine: true,
  },
  {
    id: 'charcoal-dossier',
    label: '暗灰卷宗底',
    colors: ['#2e2b29', '#1d1b1a', '#111010'],
    lineColor: '#c7a454',
    defaultGrain: 22,
    defaultVignette: 35,
    defaultAccentLine: false,
  },
  {
    id: 'ink-blueprint',
    label: '靛青图纸底',
    colors: ['#20354a', '#152433', '#0c1620'],
    lineColor: '#d4af37',
    defaultGrain: 18,
    defaultVignette: 32,
    defaultAccentLine: true,
  },
];
