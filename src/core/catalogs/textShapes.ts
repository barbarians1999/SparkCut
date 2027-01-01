import type {
  AspectPreset,
  CameraScope,
  KeyframeProp,
  NamedKeyframeEasing,
  TextAnchor,
  TextEntrance,
  VectorShapeKind,
} from '../types';

export const TITLE_ANIMATIONS: ReadonlyArray<{ id: TextEntrance; label: string }> = [
  { id: 'none', label: '无' },
  { id: 'fade', label: '淡入／淡出' },
  { id: 'baseline-up', label: '底线裁切滑出／底线裁切收起' },
  { id: 'stagger-up', label: '逐字错峰浮现／逐字错峰收起' },
  { id: 'word-stagger', label: '逐词错峰浮现／逐词错峰收起' },
  { id: 'highlighter', label: '荧光条横扫高亮／淡出收起' },
  { id: 'slide-up', label: '上滑' },
  { id: 'slide-down', label: '下滑' },
  { id: 'slide-left', label: '左滑' },
  { id: 'slide-right', label: '右滑' },
  { id: 'whip-left', label: '左甩入／左甩出' },
  { id: 'whip-right', label: '右甩入／右甩出' },
  { id: 'scale', label: '缩放' },
  { id: 'typewriter', label: '打字显现／擦除' },
  { id: 'wipe', label: '遮罩擦入／擦出' },
  { id: 'blur', label: '柔焦显现／消失' },
  { id: 'spring', label: '弹性落定／收起' },
  { id: 'tracking', label: '字距展开／收拢' },
];

export interface TextStylePreset {
  id: string;
  label: string;
  patch: Record<string, unknown>;
}

export const TEXT_STYLE_PRESETS: readonly TextStylePreset[] = [
  {
    id: 'clean',
    label: '简洁',
    patch: {
      fontFamily: 'sans-serif',
      fontWeight: 400,
      fontStyle: 'normal',
      textDecoration: 'none',
      lineHeight: 1.2,
      strokeWidth: 0,
      shadowEnabled: true,
      shadowColor: 'rgba(0,0,0,0.55)',
      shadowOpacity: 55,
      shadowBlur: 16,
      shadowOffsetX: 0,
      shadowOffsetY: 3,
      backgroundOpacity: 0,
      backgroundPadding: 0,
      backgroundPaddingX: 0,
      backgroundPaddingY: 0,
      backgroundRadius: 0,
      accentBarPosition: 'none',
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'outlined',
    label: '描边标题',
    patch: {
      fontFamily: 'sans-serif',
      fontWeight: 800,
      strokeColor: '#111111',
      strokeWidth: 5,
      shadowEnabled: false,
      backgroundOpacity: 0,
      backgroundPadding: 0,
      backgroundPaddingX: 0,
      backgroundPaddingY: 0,
      accentBarPosition: 'none',
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'boxed',
    label: '色块标题',
    patch: {
      fontFamily: 'sans-serif',
      fontWeight: 800,
      strokeWidth: 0,
      shadowEnabled: false,
      backgroundColor: '#111111',
      backgroundOpacity: 86,
      backgroundPadding: 22,
      backgroundPaddingX: 22,
      backgroundPaddingY: 22,
      backgroundRadius: 14,
      accentBarPosition: 'none',
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'lower-third',
    label: '下三分之一',
    patch: {
      fontFamily: 'sans-serif',
      fontWeight: 700,
      strokeWidth: 0,
      shadowEnabled: false,
      backgroundColor: '#0b0b0b',
      backgroundOpacity: 82,
      backgroundPadding: 16,
      backgroundPaddingX: 18,
      backgroundPaddingY: 12,
      backgroundRadius: 6,
      accentBarPosition: 'left',
      accentBarColor: '#d4af37',
      accentBarWidth: 4,
      entrance: 'slide-left',
      entranceFrames: 12,
      exit: 'fade',
      exitFrames: 8,
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'archival-tag',
    label: '深色词条卡',
    patch: {
      fontFamily: 'sans-serif',
      fontWeight: 700,
      color: '#fff8ee',
      strokeWidth: 0,
      shadowEnabled: true,
      shadowColor: '#000000',
      shadowOpacity: 42,
      shadowBlur: 20,
      shadowOffsetX: 0,
      shadowOffsetY: 8,
      backgroundColor: '#1c1816',
      backgroundOpacity: 88,
      backgroundPadding: 16,
      backgroundPaddingX: 22,
      backgroundPaddingY: 12,
      backgroundRadius: 6,
      accentBarPosition: 'left',
      accentBarColor: '#d4af37',
      accentBarWidth: 4,
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'archival-top-tag',
    label: '顶部色条卡',
    patch: {
      fontFamily: 'sans-serif',
      fontWeight: 700,
      color: '#1c1816',
      strokeWidth: 0,
      shadowEnabled: true,
      shadowColor: '#000000',
      shadowOpacity: 30,
      shadowBlur: 18,
      shadowOffsetX: 0,
      shadowOffsetY: 6,
      backgroundColor: '#f4ecda',
      backgroundOpacity: 94,
      backgroundPadding: 18,
      backgroundPaddingX: 24,
      backgroundPaddingY: 14,
      backgroundRadius: 8,
      accentBarPosition: 'top',
      accentBarColor: '#a62121',
      accentBarWidth: 4,
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'refute-strike',
    label: '动态划线批驳',
    patch: {
      fontWeight: 800,
      strikeAnimated: true,
      strikeColor: '#c83228',
      strikeThickness: 7,
      strikeStartSec: 0.4,
      strikeDurationSec: 0.35,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'highlighter-mark',
    label: '荧光条高亮',
    patch: {
      fontWeight: 700,
      highlightAnimated: true,
      highlightColor: '#f5d547',
      highlightOpacity: 62,
      highlightHeightPct: 44,
      highlightStartSec: 0.15,
      highlightDurationSec: 0.4,
      strikeAnimated: false,
      underlineMode: 'none',
    },
  },
];

export const TEXT_ANCHORS: readonly TextAnchor[] = ['center', 'top-left', 'middle-left'];

export const VECTOR_SHAPE_KINDS: ReadonlyArray<{ id: VectorShapeKind; label: string }> = [
  { id: 'line', label: '精细直线' },
  { id: 'rect', label: '矩形边框' },
  { id: 'arrow', label: '指向箭头' },
  { id: 'path', label: '自定义路径' },
  { id: 'converge-arrows', label: '汇聚箭头' },
  { id: 'diverge-arrows', label: '发散箭头' },
  { id: 'bracket-arrow', label: '括弧合并' },
];

export const VECTOR_SHAPE_DEFAULTS: Record<VectorShapeKind, Record<string, unknown>> = {
  line: {
    x1: 0.25,
    y1: 0.5,
    x2: 0.75,
    y2: 0.5,
    color: '#d4af37',
    strokeWidth: 2,
    dashPattern: 'solid',
    opacity: 100,
    drawDurationSec: 0,
    drawStartSec: 0,
  },
  rect: {
    x: 0.25,
    y: 0.25,
    width: 0.5,
    height: 0.5,
    color: '#d4af37',
    strokeWidth: 3,
    dashPattern: 'solid',
    cornerRadius: 4,
    fillColor: '#000000',
    fillOpacity: 0,
    opacity: 100,
    drawDurationSec: 0,
    drawStartSec: 0,
  },
  arrow: {
    x1: 0.25,
    y1: 0.5,
    x2: 0.75,
    y2: 0.5,
    color: '#d4af37',
    strokeWidth: 3,
    dashPattern: 'solid',
    arrowHeadSize: 16,
    bidirectional: false,
    opacity: 100,
    drawDurationSec: 0,
    drawStartSec: 0,
  },
  path: {
    pathPoints: [[0.18, 0.65], [0.42, 0.42], [0.65, 0.52], [0.84, 0.28]],
    pathSmooth: true,
    showEndArrow: true,
    showHeadDot: true,
    color: '#c83228',
    strokeWidth: 5,
    dashPattern: 'solid',
    arrowHeadSize: 18,
    opacity: 100,
    drawDurationSec: 1.4,
    drawStartSec: 0,
  },
  'converge-arrows': {
    x: 0.22,
    y: 0.24,
    width: 0.56,
    height: 0.34,
    color: '#d4af37',
    strokeWidth: 4,
    dashPattern: 'solid',
    arrowHeadSize: 18,
    direction: 'down',
    branchCount: 3,
    branchStyle: 'curved',
    drawDurationSec: 0.6,
    drawStartSec: 0,
    opacity: 100,
  },
  'diverge-arrows': {
    x: 0.22,
    y: 0.24,
    width: 0.56,
    height: 0.34,
    color: '#d4af37',
    strokeWidth: 4,
    dashPattern: 'solid',
    arrowHeadSize: 18,
    direction: 'up',
    branchCount: 3,
    branchStyle: 'curved',
    drawDurationSec: 0.6,
    drawStartSec: 0,
    opacity: 100,
  },
  'bracket-arrow': {
    x: 0.25,
    y: 0.26,
    width: 0.42,
    height: 0.36,
    color: '#d4af37',
    strokeWidth: 4,
    dashPattern: 'solid',
    arrowHeadSize: 18,
    direction: 'right',
    branchCount: 2,
    branchStyle: 'curved',
    drawDurationSec: 0.6,
    drawStartSec: 0,
    opacity: 100,
  },
};

export interface CameraPresetDefinition {
  id: string;
  label: string;
  description: string;
  defaultScope: CameraScope;
  buildKeyframes: (durationInFrames: number) => Partial<Record<KeyframeProp, Array<{ frame: number; value: number; easing?: NamedKeyframeEasing }>>>;
}

const lastFrameOf = (durationInFrames: number): number => Math.max(1, Math.round(durationInFrames) - 1);

export const CAMERA_PRESETS: Record<string, CameraPresetDefinition> = {
  static: {
    id: 'static',
    label: '自由镜头（手动关键帧）',
    description: '默认静止容器，自行调整位置、缩放、旋转关键帧',
    defaultScope: 'bound',
    buildKeyframes: () => ({}),
  },
  'gallery-pan': {
    id: 'gallery-pan',
    label: '画廊横移',
    description: '微幅放大后从左到右丝滑横移，适合多画框/长卷展示',
    defaultScope: 'bound',
    buildKeyframes: (durationInFrames) => {
      const end = lastFrameOf(durationInFrames);
      return {
        scale: [
          { frame: 0, value: 1.06, easing: 'quartInOut' },
          { frame: end, value: 1.06 },
        ],
        x: [
          { frame: 0, value: 6, easing: 'quartInOut' },
          { frame: end, value: -6 },
        ],
      };
    },
  },
  'slow-push': {
    id: 'slow-push',
    label: '电影稳推',
    description: '先快后慢稳稳推进焦点（1.0x -> 1.18x）',
    defaultScope: 'bound',
    buildKeyframes: (durationInFrames) => {
      const end = lastFrameOf(durationInFrames);
      return {
        scale: [
          { frame: 0, value: 1, easing: 'expoOut' },
          { frame: end, value: 1.18 },
        ],
      };
    },
  },
  'slow-pull': {
    id: 'slow-pull',
    label: '电影拉远',
    description: '由近及远平顺拉开视野（1.18x -> 1.0x）',
    defaultScope: 'bound',
    buildKeyframes: (durationInFrames) => {
      const end = lastFrameOf(durationInFrames);
      return {
        scale: [
          { frame: 0, value: 1.18, easing: 'expoOut' },
          { frame: end, value: 1 },
        ],
      };
    },
  },
  'pan-left': {
    id: 'pan-left',
    label: '向左跟拍',
    description: '镜头向左平顺移动，形成内容向右掠过的视觉流',
    defaultScope: 'bound',
    buildKeyframes: (durationInFrames) => {
      const end = lastFrameOf(durationInFrames);
      return {
        scale: [{ frame: 0, value: 1.08 }],
        x: [
          { frame: 0, value: -7, easing: 'quartInOut' },
          { frame: end, value: 7 },
        ],
      };
    },
  },
  'pan-right': {
    id: 'pan-right',
    label: '向右跟拍',
    description: '镜头向右平顺移动，适合画册或时间线左移浏览',
    defaultScope: 'bound',
    buildKeyframes: (durationInFrames) => {
      const end = lastFrameOf(durationInFrames);
      return {
        scale: [{ frame: 0, value: 1.08 }],
        x: [
          { frame: 0, value: 7, easing: 'quartInOut' },
          { frame: end, value: -7 },
        ],
      };
    },
  },
};

export const CAMERA_PRESET_ORDER: readonly string[] = [
  'gallery-pan',
  'slow-push',
  'slow-pull',
  'pan-right',
  'pan-left',
  'static',
];

export const ASPECT_PRESETS: readonly AspectPreset[] = [
  { label: '16:9', width: 1920, height: 1080 },
  { label: '9:16', width: 1080, height: 1920 },
  { label: '1:1', width: 1080, height: 1080 },
  { label: '4:3', width: 1440, height: 1080 },
  { label: '3:4', width: 1080, height: 1440 },
];
