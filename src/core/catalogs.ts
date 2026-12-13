// Canonical feature catalogs for ZuorenJiandao 2.0 (100% parity with 0.7.x).
// Pure TypeScript — zero DOM or Node dependencies.

import type {
  AspectPreset,
  AudioTransitionType,
  CameraScope,
  CaptionMotionPreset,
  CaptionStyle,
  CaptionTemplate,
  ClipBlendMode,
  FxProperty,
  GlslTransitionType,
  KeyframeProp,
  LayerShadowPresetId,
  MaskPresetId,
  NamedKeyframeEasing,
  PaperPresetId,
  PictureAnimation,
  PictureComboAnimation,
  TextAnchor,
  TextEntrance,
  TransitionType,
  VectorShapeKind,
  ZoomShape,
} from './types';

// ── 1. Built-in Effects (37 builtin:fx-*) ──────────────────────────────────

export interface BuiltinFxCatalogEntry {
  id: string;
  name: string;
  desc: string;
  props: readonly FxProperty[];
  multiPass?: boolean;
}

const INVERT_PROP: FxProperty = {
  key: 'invert',
  label: '反转',
  default: 0,
  min: 0,
  max: 1,
  step: 1,
};

export const FX_CATALOG: Record<string, BuiltinFxCatalogEntry> = {
  'builtin:fx-local-gaussian-blur': {
    id: 'builtin:fx-local-gaussian-blur',
    name: '高斯模糊',
    desc: '局部或全屏高斯模糊，可调整强度、位置、尺寸和边缘羽化。',
    multiPass: true,
    props: [
      { key: 'center_x', label: '水平位置', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'center_y', label: '垂直位置', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'width_ratio', label: '宽度', default: 0.35, min: 0.01, max: 1, step: 0.01 },
      { key: 'height_ratio', label: '高度', default: 0.35, min: 0.01, max: 1, step: 0.01 },
      { key: 'strength', label: '模糊强度', default: 70, min: 1, max: 100, step: 1 },
      { key: 'feather', label: '羽化', default: 0, min: 0, max: 100, step: 1 },
    ],
  },
  'builtin:fx-luma-key': {
    id: 'builtin:fx-luma-key',
    name: '黑底叠加',
    desc: '把黑色背景变透明、保留亮部，像 Screen 混合——叠加火焰/烟雾/漏光/粒子等黑底素材。',
    props: [
      { key: 'intensity', label: '强度', default: 1, min: 0, max: 3, step: 0.05 },
      { key: 'threshold', label: '阈值', default: 0.03, min: 0, max: 0.2, step: 0.005 },
      { key: 'softness', label: '柔和', default: 0.3, min: 0.05, max: 0.8, step: 0.01 },
      { key: 'gamma', label: 'Gamma', default: 0.7, min: 0.3, max: 2, step: 0.05 },
    ],
  },
  'builtin:fx-local-mosaic': {
    id: 'builtin:fx-local-mosaic',
    name: '局部马赛克',
    desc: '对矩形区域打码，可调位置/尺寸/块大小/羽化。',
    props: [
      { key: 'center_x', label: '中心 X', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'center_y', label: '中心 Y', default: 0.3, min: 0, max: 1, step: 0.01 },
      { key: 'width_ratio', label: '宽度', default: 0.2, min: 0, max: 1, step: 0.01 },
      { key: 'height_ratio', label: '高度', default: 0.2, min: 0, max: 1, step: 0.01 },
      { key: 'block_size', label: '块大小', default: 20, min: 1, max: 200, step: 1 },
      { key: 'feather', label: '羽化', default: 4, min: 0, max: 100, step: 1 },
    ],
  },
  'builtin:fx-magnify': {
    id: 'builtin:fx-magnify',
    name: '放大镜',
    desc: '在指定圆心加一个放大镜头，可调半径/倍率/边框。',
    props: [
      { key: 'center_x', label: '中心 X', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'center_y', label: '中心 Y', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'radius', label: '半径', default: 0.15, min: 0.01, max: 1, step: 0.01 },
      { key: 'magnification', label: '倍率', default: 2, min: 1, max: 8, step: 0.1 },
      { key: 'border_width', label: '边框', default: 4, min: 0, max: 20, step: 1 },
    ],
  },
  'builtin:fx-rect-mask': {
    id: 'builtin:fx-rect-mask',
    name: '方形蒙版',
    desc: '把画面裁成圆角矩形，可调位置/尺寸/圆角/羽化/反转。',
    props: [
      { key: 'center_x', label: '中心 X', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'center_y', label: '中心 Y', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'width', label: '宽度', default: 0.5, min: 0, max: 1, step: 0.01, uniform: 'u_rect_width' },
      { key: 'height', label: '高度', default: 0.5, min: 0, max: 1, step: 0.01, uniform: 'u_rect_height' },
      { key: 'corner_radius', label: '圆角', default: 0, min: 0, max: 1000, step: 1 },
      { key: 'feather', label: '羽化', default: 2, min: 0, max: 200, step: 1 },
      INVERT_PROP,
    ],
  },
  'builtin:fx-circle-mask': {
    id: 'builtin:fx-circle-mask',
    name: '圆形蒙版',
    desc: '把画面裁成柔边圆形，可调圆心/半径/羽化/反转。',
    props: [
      { key: 'center_x', label: '中心 X', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'center_y', label: '中心 Y', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'radius', label: '半径', default: 0.3, min: 0, max: 1, step: 0.01 },
      { key: 'feather', label: '羽化', default: 2, min: 0, max: 200, step: 1 },
      INVERT_PROP,
    ],
  },
  'builtin:fx-crt': {
    id: 'builtin:fx-crt',
    name: 'CRT 复古显像管',
    desc: '模拟 CRT 显像管：扫描线/屏幕弯曲/RGB 偏移/噪点/暗角。动画。',
    props: [
      { key: 'scanlineIntensity', label: '扫描线', default: 0.4, min: 0, max: 1, step: 0.01 },
      { key: 'curvature', label: '弯曲', default: 0.15, min: 0, max: 1, step: 0.01 },
      { key: 'noiseAmount', label: '噪点', default: 0.05, min: 0, max: 1, step: 0.01 },
      { key: 'rgbShift', label: 'RGB 偏移', default: 0.002, min: 0, max: 0.05, step: 0.001 },
      { key: 'brightness', label: '亮度', default: 1.1, min: 0, max: 3, step: 0.05 },
    ],
  },
  'builtin:fx-ascii-rain': {
    id: 'builtin:fx-ascii-rain',
    name: 'ASCII 字符雨',
    desc: '在视频亮部生成蓝色发光 ASCII 字符雨。',
    multiPass: true,
    props: [
      { key: 'gridSize', label: '字符大小', default: 8, min: 4, max: 32, step: 1 },
      { key: 'glow', label: '发光强度', default: 1.5, min: 0, max: 4, step: 0.1 },
      { key: 'blurRadius', label: '泛光范围', default: 2, min: 0, max: 8, step: 0.5 },
      { key: 'color', label: '字符颜色', kind: 'color', default: [0, 0.7490196078431373, 1], uniform: 'u_color' },
    ],
  },
  'builtin:fx-shake': {
    id: 'builtin:fx-shake',
    name: '手持运镜',
    desc: 'fbm 噪声抖动 + 旋转/缩放/呼吸，模拟手持相机运动。动画。',
    props: [
      { key: 'strength', label: '强度', default: 1.2, min: 0, max: 5, step: 0.1 },
      { key: 'speed', label: '速度', default: 1.8, min: 0, max: 10, step: 0.1 },
      { key: 'zoom', label: '缩放', default: 1.15, min: 1, max: 2, step: 0.01 },
      { key: 'rotation', label: '旋转', default: 0.9, min: 0, max: 5, step: 0.1 },
      { key: 'breathe', label: '呼吸', default: 0.7, min: 0, max: 3, step: 0.1 },
    ],
  },
  'builtin:fx-tilt-shift': {
    id: 'builtin:fx-tilt-shift',
    name: '移轴镜头',
    desc: '模拟移轴镜头：一条焦点带清晰、上下渐糊 + 饱和度/暗角。两遍可分离高斯模糊。',
    multiPass: true,
    props: [
      { key: 'focusY', label: '焦点位置', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'focusWidth', label: '焦点带宽', default: 0.2, min: 0, max: 1, step: 0.01 },
      { key: 'tiltAngle', label: '倾角', default: 0, min: -3.14159, max: 3.14159, step: 0.01 },
      { key: 'blurStrength', label: '模糊强度', default: 12, min: 0, max: 40, step: 0.5 },
      { key: 'blurSide', label: '模糊侧(0双/1上/2下)', default: 0, min: 0, max: 2, step: 1 },
      { key: 'saturation', label: '饱和度', default: 1.3, min: 0, max: 3, step: 0.05 },
      { key: 'vignette', label: '暗角', default: 0.2, min: 0, max: 1, step: 0.01 },
    ],
  },
  'builtin:fx-chroma-key': {
    id: 'builtin:fx-chroma-key',
    name: '色度键/绿幕',
    desc: '按键色（默认绿幕）抠除背景，可调容差/羽化/溢色抑制。',
    props: [
      { key: 'keyColor', label: '键色', kind: 'color', default: [0, 1, 0], uniform: 'u_keyColor' },
      { key: 'similarity', label: '容差', default: 0.18, min: 0, max: 0.6, step: 0.01 },
      { key: 'smoothness', label: '羽化', default: 0.08, min: 0.001, max: 0.4, step: 0.005 },
      { key: 'spill', label: '溢色抑制', default: 0.5, min: 0, max: 1, step: 0.01 },
    ],
  },
  'builtin:fx-color-wheels': {
    id: 'builtin:fx-color-wheels',
    name: '三路色轮',
    desc: '调色台三路色轮：lift 暗部偏移、gamma 中间调、gain 亮部增益，均以 0.5 灰为中性，逐通道作用。',
    props: [
      { key: 'liftColor', label: '暗部 Lift', kind: 'color', default: [0.5, 0.5, 0.5], uniform: 'u_liftColor' },
      { key: 'gammaColor', label: '中间调 Gamma', kind: 'color', default: [0.5, 0.5, 0.5], uniform: 'u_gammaColor' },
      { key: 'gainColor', label: '亮部 Gain', kind: 'color', default: [0.5, 0.5, 0.5], uniform: 'u_gainColor' },
      { key: 'intensity', label: '强度', default: 1, min: 0, max: 1, step: 0.01 },
    ],
  },
  'builtin:fx-levels': {
    id: 'builtin:fx-levels',
    name: '色阶',
    desc: '输入黑/白场重映射 + 中间调 Gamma + 输出黑/白场（逐通道），配合 inspect_color 的黑白点读数使用。',
    props: [
      { key: 'inBlack', label: '输入黑场', default: 0, min: 0, max: 0.5, step: 0.005 },
      { key: 'inWhite', label: '输入白场', default: 1, min: 0.5, max: 1, step: 0.005 },
      { key: 'gamma', label: 'Gamma', default: 1, min: 0.2, max: 3, step: 0.02 },
      { key: 'outBlack', label: '输出黑场', default: 0, min: 0, max: 0.5, step: 0.005 },
      { key: 'outWhite', label: '输出白场', default: 1, min: 0.5, max: 1, step: 0.005 },
    ],
  },
  'builtin:fx-highlights-shadows': {
    id: 'builtin:fx-highlights-shadows',
    name: '高光/阴影',
    desc: '按亮度软掩膜分别调整：提亮暗部（保护高光）、回收或增强高光。',
    props: [
      { key: 'shadows', label: '阴影', default: 0, min: -1, max: 1, step: 0.02 },
      { key: 'highlights', label: '高光', default: 0, min: -1, max: 1, step: 0.02 },
      { key: 'shadowRange', label: '阴影范围', default: 0.35, min: 0.1, max: 0.7, step: 0.01 },
      { key: 'highlightRange', label: '高光范围', default: 0.35, min: 0.1, max: 0.7, step: 0.01 },
    ],
  },
  'builtin:fx-clarity': {
    id: 'builtin:fx-clarity',
    name: '清晰度',
    desc: '中间调局部对比（亮度 unsharp）：正值增质感，负值柔化肤质。',
    props: [
      { key: 'amount', label: '强度', default: 0.35, min: -1, max: 1, step: 0.02 },
      { key: 'radius', label: '半径(px)', default: 24, min: 4, max: 64, step: 1 },
    ],
  },
  'builtin:fx-hsl-qualify': {
    id: 'builtin:fx-hsl-qualify',
    name: 'HSL 定向调整',
    desc: '二级校色：只对选中的色相区间（中心±宽度+羽化）做色相偏移/饱和度/明度调整；肤色、天空、品牌色定向修。',
    props: [
      { key: 'hueCenter', label: '色相中心(°)', default: 25, min: 0, max: 360, step: 1 },
      { key: 'hueWidth', label: '选区宽(°)', default: 25, min: 5, max: 90, step: 1 },
      { key: 'softness', label: '羽化(°)', default: 20, min: 1, max: 60, step: 1 },
      { key: 'hueShift', label: '色相偏移(°)', default: 0, min: -60, max: 60, step: 1 },
      { key: 'satMul', label: '饱和度×', default: 1, min: 0, max: 2, step: 0.02 },
      { key: 'lumaMul', label: '明度×', default: 1, min: 0.5, max: 1.5, step: 0.01 },
    ],
  },
  'builtin:fx-vignette': {
    id: 'builtin:fx-vignette',
    name: '暗角',
    desc: '四周压暗，突出中心主体。可调强度/柔和/圆度。',
    props: [
      { key: 'amount', label: '强度', default: 0.55, min: 0, max: 1, step: 0.01 },
      { key: 'softness', label: '柔和', default: 0.45, min: 0.05, max: 1, step: 0.01 },
      { key: 'roundness', label: '圆度', default: 1, min: 0.5, max: 2, step: 0.01 },
    ],
  },
  'builtin:fx-film-grain': {
    id: 'builtin:fx-film-grain',
    name: '胶片颗粒 (16mm)',
    desc: '16mm 胶片颗粒、微闪烁与暖调质感，支持实拍与纸面/文字图层。动画。',
    props: [
      { key: 'amount', label: '强度', default: 0.16, min: 0, max: 0.6, step: 0.01 },
      { key: 'size', label: '颗粒大小', default: 1.2, min: 0.5, max: 4, step: 0.1 },
      { key: 'flicker', label: '微闪烁', default: 0.06, min: 0, max: 0.3, step: 0.01 },
      { key: 'warmth', label: '暖调感', default: 0.08, min: 0, max: 0.5, step: 0.01 },
    ],
  },
  'builtin:fx-halftone-print': {
    id: 'builtin:fx-halftone-print',
    name: '印刷半调网点 (45°)',
    desc: '45° 旋转印刷半调网点叠印，模拟历史报刊与老印刷品网目质感。',
    props: [
      { key: 'dotSize', label: '网点间距', default: 6, min: 2, max: 24, step: 1 },
      { key: 'angle', label: '网线角度(°)', default: 45, min: 0, max: 90, step: 1 },
      { key: 'intensity', label: '叠印强度', default: 0.45, min: 0, max: 1, step: 0.01 },
      { key: 'contrast', label: '反差', default: 1.2, min: 0.5, max: 2.5, step: 0.05 },
      { key: 'inkColor', label: '油墨色', kind: 'color', default: [0.1, 0.08, 0.07], uniform: 'u_inkColor' },
    ],
  },
  'builtin:fx-archival-vignette': {
    id: 'builtin:fx-archival-vignette',
    name: '档案胶片暗角',
    desc: '暖暗胶片四角晕染，柔和收束视线到画面主体。',
    props: [
      { key: 'amount', label: '强度', default: 0.52, min: 0, max: 1, step: 0.01 },
      { key: 'softness', label: '柔和', default: 0.55, min: 0.1, max: 1, step: 0.01 },
      { key: 'roundness', label: '圆度', default: 1.15, min: 0.5, max: 2, step: 0.01 },
      { key: 'tintColor', label: '晕染色调', kind: 'color', default: [0.18, 0.1, 0.05], uniform: 'u_tintColor' },
    ],
  },
  'builtin:fx-ink-roughen': {
    id: 'builtin:fx-ink-roughen',
    name: '印章墨迹毛边',
    desc: '轻微不规则墨迹边缘与干墨颗粒，适合印章、粗横杠与构成主义色块。',
    props: [
      { key: 'amount', label: '毛边幅度', default: 0.35, min: 0, max: 1, step: 0.01 },
      { key: 'scale', label: '颗粒频率', default: 18, min: 4, max: 60, step: 1 },
      { key: 'dryInk', label: '干墨质感', default: 0.18, min: 0, max: 0.8, step: 0.01 },
      { key: 'seed', label: '随机种子', default: 7, min: 1, max: 99, step: 1 },
    ],
  },
  'builtin:fx-rgb-split': {
    id: 'builtin:fx-rgb-split',
    name: 'RGB 分离',
    desc: '通道错位色差，赛博/故障感。',
    props: [
      { key: 'amount', label: '偏移', default: 0.008, min: 0, max: 0.05, step: 0.001 },
      { key: 'angle', label: '方向', default: 0, min: 0, max: 6.2832, step: 0.05 },
    ],
  },
  'builtin:fx-glitch': {
    id: 'builtin:fx-glitch',
    name: '故障闪烁',
    desc: '横向切片错位 + 偶发反色/色差。动画。',
    props: [
      { key: 'intensity', label: '强度', default: 0.7, min: 0, max: 2, step: 0.05 },
      { key: 'blockSize', label: '切片密度', default: 28, min: 4, max: 80, step: 1 },
    ],
  },
  'builtin:fx-bloom': {
    id: 'builtin:fx-bloom',
    name: '光晕 Bloom',
    desc: '亮部溢光，电影高光感。',
    props: [
      { key: 'threshold', label: '阈值', default: 0.55, min: 0, max: 1, step: 0.01 },
      { key: 'intensity', label: '强度', default: 0.85, min: 0, max: 3, step: 0.05 },
      { key: 'radius', label: '半径', default: 2.5, min: 0.5, max: 8, step: 0.1 },
    ],
  },
  'builtin:fx-pixelate': {
    id: 'builtin:fx-pixelate',
    name: '像素化',
    desc: '整帧像素块风格化。',
    props: [{ key: 'blockSize', label: '块大小', default: 12, min: 2, max: 80, step: 1 }],
  },
  'builtin:fx-posterize': {
    id: 'builtin:fx-posterize',
    name: '色调分离',
    desc: '减少色阶，插画/海报感。',
    props: [
      { key: 'levels', label: '色阶', default: 5, min: 2, max: 16, step: 1 },
      { key: 'contrast', label: '对比', default: 1.15, min: 0.5, max: 2.5, step: 0.05 },
    ],
  },
  'builtin:fx-duotone': {
    id: 'builtin:fx-duotone',
    name: '双色调',
    desc: '按亮度映射阴影色与高光色。',
    props: [
      { key: 'shadowColor', label: '阴影色', kind: 'color', default: [0.08, 0.12, 0.35], uniform: 'u_shadowColor' },
      { key: 'highlightColor', label: '高光色', kind: 'color', default: [1.0, 0.72, 0.35], uniform: 'u_highlightColor' },
      { key: 'contrast', label: '对比', default: 1.2, min: 0.5, max: 2.5, step: 0.05 },
      { key: 'intensity', label: '强度', default: 1, min: 0, max: 1, step: 0.01 },
    ],
  },
  'builtin:fx-mirror': {
    id: 'builtin:fx-mirror',
    name: '镜像对称',
    desc: '左右/上下镜像拼贴。mode: 0左→右 1右→左 2上→下 3下→上。',
    props: [
      { key: 'mode', label: '模式', default: 0, min: 0, max: 3, step: 1 },
      { key: 'axis', label: '轴线', default: 0.5, min: 0.1, max: 0.9, step: 0.01 },
    ],
  },
  'builtin:fx-fisheye': {
    id: 'builtin:fx-fisheye',
    name: '鱼眼',
    desc: '桶形畸变广角效果。',
    props: [
      { key: 'strength', label: '强度', default: 0.55, min: 0, max: 1.5, step: 0.01 },
      { key: 'zoom', label: '缩放', default: 1.05, min: 0.5, max: 2, step: 0.01 },
    ],
  },
  'builtin:fx-kaleidoscope': {
    id: 'builtin:fx-kaleidoscope',
    name: '万花筒',
    desc: '径向分片镜像，万花筒图案。',
    props: [
      { key: 'segments', label: '分片', default: 6, min: 2, max: 16, step: 1 },
      { key: 'angle', label: '旋转', default: 0, min: 0, max: 6.2832, step: 0.05 },
      { key: 'zoom', label: '缩放', default: 1, min: 0.4, max: 2, step: 0.01 },
    ],
  },
  'builtin:fx-edge-glow': {
    id: 'builtin:fx-edge-glow',
    name: '边缘发光',
    desc: 'Sobel 边缘检测叠加彩色描边。',
    props: [
      { key: 'strength', label: '强度', default: 1.4, min: 0, max: 4, step: 0.05 },
      { key: 'threshold', label: '阈值', default: 0.08, min: 0, max: 0.5, step: 0.01 },
      { key: 'color', label: '颜色', kind: 'color', default: [0.4, 0.9, 1.0], uniform: 'u_color' },
    ],
  },
  'builtin:fx-soft-blur': {
    id: 'builtin:fx-soft-blur',
    name: '柔焦模糊',
    desc: '轻量全图柔焦。',
    props: [{ key: 'amount', label: '模糊量', default: 2.5, min: 0, max: 12, step: 0.1 }],
  },
  'builtin:fx-light-leak': {
    id: 'builtin:fx-light-leak',
    name: '漏光',
    desc: '胶片漏光色带，轻微呼吸动画。',
    props: [
      { key: 'intensity', label: '强度', default: 0.55, min: 0, max: 1.5, step: 0.01 },
      { key: 'angle', label: '角度', default: 0.7, min: 0, max: 6.2832, step: 0.05 },
      { key: 'spread', label: '宽度', default: 0.35, min: 0.05, max: 1, step: 0.01 },
      { key: 'tint', label: '色调', kind: 'color', default: [1.0, 0.45, 0.2], uniform: 'u_tint' },
    ],
  },
  'builtin:fx-sepia': {
    id: 'builtin:fx-sepia',
    name: '棕褐色',
    desc: '经典 Sepia 复古染色。',
    props: [
      { key: 'intensity', label: '强度', default: 1, min: 0, max: 1, step: 0.01 },
      { key: 'contrast', label: '对比', default: 1.1, min: 0.5, max: 2, step: 0.05 },
    ],
  },
  'builtin:fx-invert': {
    id: 'builtin:fx-invert',
    name: '反色',
    desc: 'RGB 反相，负片/故障风格。',
    props: [{ key: 'intensity', label: '强度', default: 1, min: 0, max: 1, step: 0.01 }],
  },
  'builtin:fx-halftone': {
    id: 'builtin:fx-halftone',
    name: '半色调网点',
    desc: '印刷网点/漫画圆点风格。',
    props: [
      { key: 'dotSize', label: '网点大小', default: 8, min: 2, max: 32, step: 1 },
      { key: 'contrast', label: '对比', default: 1.3, min: 0.5, max: 2.5, step: 0.05 },
      { key: 'intensity', label: '强度', default: 1, min: 0, max: 1, step: 0.01 },
    ],
  },
  'builtin:fx-motion-blur': {
    id: 'builtin:fx-motion-blur',
    name: '运动模糊',
    desc: '定向拖影，表现速度感。',
    props: [
      { key: 'amount', label: '模糊量', default: 2.5, min: 0, max: 12, step: 0.1 },
      { key: 'angle', label: '方向', default: 0, min: 0, max: 6.2832, step: 0.05 },
    ],
  },
};

export const FX_ORDER = [
  'builtin:fx-local-gaussian-blur',
  'builtin:fx-rect-mask',
  'builtin:fx-circle-mask',
  'builtin:fx-local-mosaic',
  'builtin:fx-magnify',
  'builtin:fx-tilt-shift',
  'builtin:fx-crt',
  'builtin:fx-ascii-rain',
  'builtin:fx-shake',
  'builtin:fx-luma-key',
  'builtin:fx-chroma-key',
  'builtin:fx-color-wheels',
  'builtin:fx-levels',
  'builtin:fx-highlights-shadows',
  'builtin:fx-clarity',
  'builtin:fx-hsl-qualify',
  'builtin:fx-vignette',
  'builtin:fx-film-grain',
  'builtin:fx-halftone-print',
  'builtin:fx-archival-vignette',
  'builtin:fx-ink-roughen',
  'builtin:fx-rgb-split',
  'builtin:fx-glitch',
  'builtin:fx-bloom',
  'builtin:fx-pixelate',
  'builtin:fx-posterize',
  'builtin:fx-duotone',
  'builtin:fx-mirror',
  'builtin:fx-fisheye',
  'builtin:fx-kaleidoscope',
  'builtin:fx-edge-glow',
  'builtin:fx-soft-blur',
  'builtin:fx-light-leak',
  'builtin:fx-sepia',
  'builtin:fx-invert',
  'builtin:fx-halftone',
  'builtin:fx-motion-blur',
] as const;

/** Pruned core 13 built-in effects displayed in the Library FX tab (catalog retains all 37 for project compatibility). */
export const FX_LIBRARY_VISIBLE: readonly string[] = [
  // 遮挡类
  'builtin:fx-local-gaussian-blur',
  'builtin:fx-local-mosaic',
  'builtin:fx-rect-mask',
  'builtin:fx-circle-mask',
  // 抠像叠加
  'builtin:fx-chroma-key',
  'builtin:fx-luma-key',
  // 档案质感
  'builtin:fx-film-grain',
  'builtin:fx-vignette',
  'builtin:fx-archival-vignette',
  'builtin:fx-halftone-print',
  'builtin:fx-ink-roughen',
  // 镜头运动
  'builtin:fx-shake',
  'builtin:fx-magnify',
] as const;

export const FX_IDS: readonly string[] = [...FX_ORDER];

export const UNIVERSAL_TEXTURE_FX_IDS = new Set<string>([
  'builtin:fx-film-grain',
  'builtin:fx-halftone-print',
  'builtin:fx-archival-vignette',
  'builtin:fx-ink-roughen',
]);

// ── 2. LUTs & Film Looks (16 builtin:*) ─────────────────────────────────────

export interface BuiltinLutCatalogEntry extends BuiltinFxCatalogEntry {
  cube?: string;
}

export const LUT_CATALOG: Record<string, BuiltinLutCatalogEntry> = {
  'builtin:slog3-s709': {
    id: 'builtin:slog3-s709',
    name: 'Sony S-Log3 → s709',
    desc: 'Sony S-Log3 / S-Gamut3.Cine → Rec.709。.cube 三维查找表（Sony_Slog3_s709.cube, 33³）',
    cube: '/luts/Sony_Slog3_s709.cube',
    props: [{ key: 'intensity', label: '强度', default: 1, min: 0, max: 1, step: 0.01 }],
  },
  'builtin:canon-log3-709': {
    id: 'builtin:canon-log3-709',
    name: 'Canon Log 3 → BT.709',
    desc: 'Canon Cinema Gamut / Canon Log 3 → Canon 709。.cube 三维查找表（CinemaGamut_CanonLog3-to-Canon709_33_Ver.1.0.cube, 33³）',
    cube: '/luts/CinemaGamut_CanonLog3-to-Canon709_33_Ver.1.0.cube',
    props: [{ key: 'intensity', label: '强度', default: 1, min: 0, max: 1, step: 0.01 }],
  },
  'builtin:look-teal-orange': {
    id: 'builtin:look-teal-orange',
    name: '青橙电影感',
    desc: '阴影偏青、高光偏橙的好莱坞调色。',
    props: [
      { key: 'intensity', label: '强度', default: 0.85, min: 0, max: 1, step: 0.01 },
      { key: 'contrast', label: '对比', default: 1.1, min: 0.6, max: 1.8, step: 0.02 },
    ],
  },
  'builtin:look-mono': {
    id: 'builtin:look-mono',
    name: '黑白胶片',
    desc: '高对比黑白 + 轻微动态颗粒。',
    props: [
      { key: 'intensity', label: '强度', default: 1, min: 0, max: 1, step: 0.01 },
      { key: 'contrast', label: '对比', default: 1.25, min: 0.6, max: 2.2, step: 0.02 },
      { key: 'grain', label: '颗粒', default: 0.08, min: 0, max: 0.4, step: 0.01 },
    ],
  },
  'builtin:look-warm': {
    id: 'builtin:look-warm',
    name: '暖调复古',
    desc: '偏暖色温与轻度褪色，复古质感。',
    props: [
      { key: 'intensity', label: '强度', default: 0.9, min: 0, max: 1, step: 0.01 },
      { key: 'temperature', label: '色温', default: 0.7, min: 0, max: 1.5, step: 0.02 },
      { key: 'fade', label: '褪色', default: 0.35, min: 0, max: 1, step: 0.01 },
    ],
  },
  'builtin:look-cool': {
    id: 'builtin:look-cool',
    name: '冷调青蓝',
    desc: '偏冷色温，阴影加压蓝。',
    props: [
      { key: 'intensity', label: '强度', default: 0.85, min: 0, max: 1, step: 0.01 },
      { key: 'temperature', label: '冷度', default: 0.75, min: 0, max: 1.5, step: 0.02 },
      { key: 'shadows', label: '阴影蓝', default: 0.55, min: 0, max: 1, step: 0.01 },
    ],
  },
  'builtin:look-sunset': {
    id: 'builtin:look-sunset',
    name: '日落暖金',
    desc: '高光偏金、阴影压暖的黄昏感。',
    props: [
      { key: 'intensity', label: '强度', default: 0.9, min: 0, max: 1, step: 0.01 },
      { key: 'warmth', label: '暖度', default: 1, min: 0, max: 1.5, step: 0.02 },
    ],
  },
  'builtin:look-cyber': {
    id: 'builtin:look-cyber',
    name: '赛博霓虹',
    desc: '阴影青蓝、高光品红的霓虹科幻调。',
    props: [
      { key: 'intensity', label: '强度', default: 0.85, min: 0, max: 1, step: 0.01 },
      { key: 'contrast', label: '对比', default: 1.2, min: 0.6, max: 2, step: 0.02 },
    ],
  },
  'builtin:look-bleach': {
    id: 'builtin:look-bleach',
    name: '漂白旁路',
    desc: '低饱和 + 抬黑的漂白旁路电影感。',
    props: [
      { key: 'intensity', label: '强度', default: 0.9, min: 0, max: 1, step: 0.01 },
      { key: 'fade', label: '褪色', default: 0.45, min: 0, max: 1, step: 0.01 },
    ],
  },
  'builtin:look-fuji-chrome': {
    id: 'builtin:look-fuji-chrome',
    name: '富士 Classic Chrome',
    desc: '低饱和、柔和对比、中灰偏冷——旅行/街拍纪录片感（灵感自富士胶片模拟，非官方 LUT）。',
    props: [
      { key: 'intensity', label: '强度', default: 0.92, min: 0, max: 1, step: 0.01 },
      { key: 'fade', label: '褪色', default: 0.4, min: 0, max: 1, step: 0.01 },
      { key: 'grain', label: '颗粒', default: 0.06, min: 0, max: 0.35, step: 0.01 },
    ],
  },
  'builtin:look-fuji-portra': {
    id: 'builtin:look-fuji-portra',
    name: '富士人像 Pro Neg',
    desc: '奶油肤色、粉柔高光、抬黑阴影——人像/生活感（灵感自 Portra / Pro Neg）。',
    props: [
      { key: 'intensity', label: '强度', default: 0.9, min: 0, max: 1, step: 0.01 },
      { key: 'warmth', label: '暖度', default: 0.85, min: 0, max: 1.5, step: 0.02 },
      { key: 'softness', label: '柔和', default: 0.7, min: 0, max: 1, step: 0.02 },
      { key: 'grain', label: '颗粒', default: 0.05, min: 0, max: 0.3, step: 0.01 },
    ],
  },
  'builtin:look-fuji-velvia': {
    id: 'builtin:look-fuji-velvia',
    name: '富士 Velvia 风光',
    desc: '高饱和绿/蓝、通透对比——景区/自然风光（灵感自 Velvia 反转片）。',
    props: [
      { key: 'intensity', label: '强度', default: 0.88, min: 0, max: 1, step: 0.01 },
      { key: 'saturation', label: '饱和', default: 1.1, min: 0.4, max: 1.8, step: 0.02 },
      { key: 'contrast', label: '对比', default: 1.15, min: 0.7, max: 1.8, step: 0.02 },
      { key: 'grain', label: '颗粒', default: 0.04, min: 0, max: 0.25, step: 0.01 },
    ],
  },
  'builtin:look-ricoh-gr': {
    id: 'builtin:look-ricoh-gr',
    name: '理光 GR 街拍',
    desc: '硬一点对比、冷中性灰、城市纪实——GR 随手拍感（灵感自理光街拍审美）。',
    props: [
      { key: 'intensity', label: '强度', default: 0.9, min: 0, max: 1, step: 0.01 },
      { key: 'contrast', label: '对比', default: 1.22, min: 0.8, max: 1.8, step: 0.02 },
      { key: 'cool', label: '冷调', default: 0.75, min: 0, max: 1.5, step: 0.02 },
      { key: 'grain', label: '颗粒', default: 0.07, min: 0, max: 0.35, step: 0.01 },
    ],
  },
  'builtin:look-kodak-gold': {
    id: 'builtin:look-kodak-gold',
    name: '柯达金 Gold',
    desc: '暖黄绿怀旧、软对比——千禧年随手拍 / 家庭相册感（灵感自 Kodak Gold）。',
    props: [
      { key: 'intensity', label: '强度', default: 0.9, min: 0, max: 1, step: 0.01 },
      { key: 'yellow', label: '金黄', default: 1, min: 0, max: 1.5, step: 0.02 },
      { key: 'fade', label: '褪色', default: 0.4, min: 0, max: 1, step: 0.01 },
      { key: 'grain', label: '颗粒', default: 0.08, min: 0, max: 0.4, step: 0.01 },
    ],
  },
  'builtin:look-disposable': {
    id: 'builtin:look-disposable',
    name: '拍立得 / 一次性',
    desc: '软糊、绿偏、粗颗粒、暗角——拍立得与一次性相机那味。',
    props: [
      { key: 'intensity', label: '强度', default: 0.92, min: 0, max: 1, step: 0.01 },
      { key: 'cast', label: '偏色', default: 0.9, min: 0, max: 1.5, step: 0.02 },
      { key: 'grain', label: '颗粒', default: 0.16, min: 0, max: 0.5, step: 0.01 },
      { key: 'vignette', label: '暗角', default: 0.45, min: 0, max: 1, step: 0.01 },
    ],
  },
  'builtin:look-cinestill': {
    id: 'builtin:look-cinestill',
    name: 'CineStill 夜景',
    desc: '钨丝灯冷青、高光微溢——夜街/霓虹（灵感自 CineStill 800T）。',
    props: [
      { key: 'intensity', label: '强度', default: 0.88, min: 0, max: 1, step: 0.01 },
      { key: 'cyan', label: '青冷', default: 0.95, min: 0, max: 1.5, step: 0.02 },
      { key: 'contrast', label: '对比', default: 1.18, min: 0.7, max: 1.8, step: 0.02 },
      { key: 'grain', label: '颗粒', default: 0.09, min: 0, max: 0.4, step: 0.01 },
    ],
  },
};

export const LUT_ORDER = [
  'builtin:slog3-s709',
  'builtin:canon-log3-709',
  'builtin:look-fuji-chrome',
  'builtin:look-fuji-portra',
  'builtin:look-fuji-velvia',
  'builtin:look-ricoh-gr',
  'builtin:look-kodak-gold',
  'builtin:look-disposable',
  'builtin:look-cinestill',
  'builtin:look-teal-orange',
  'builtin:look-mono',
  'builtin:look-warm',
  'builtin:look-cool',
  'builtin:look-sunset',
  'builtin:look-cyber',
  'builtin:look-bleach',
] as const;

export const LUT_IDS: readonly string[] = [...LUT_ORDER];

// ── 3. Transitions (21 visual + 1 audio + custom-shader) ────────────────────

export const TRANSITION_ORDER: readonly GlslTransitionType[] = [
  'ink-bleed',
  'archival-line-wipe',
  'anticipation-zoom',
  'clean-line-wipe',
  'cross-dissolve',
  'dip-to-black',
  'flash',
  'impact-shake',
  'luma-blend',
  'organic-dissolve',
  'page-curl',
  'rack-focus',
  'soft-wipe',
  'whip-pan',
  'circle-wipe',
  'radial-blur',
  'glitch-cut',
  'dip-to-color',
  'mosaic-reveal',
  'blinds-reveal',
  'split-slide',
];

export const AUDIO_TRANSITION_ORDER: readonly AudioTransitionType[] = [
  'audio-cross-fade',
];

export const GLSL_TRANSITION_TYPES: ReadonlySet<string> = new Set<string>([
  ...TRANSITION_ORDER,
  'custom-shader',
]);

export const CSS_TRANSITION_TYPES: ReadonlySet<string> = new Set<string>([
  'cross-dissolve',
  'dip-to-black',
  'soft-wipe',
  'whip-pan',
  'flash',
  'luma-blend',
  'ink-bleed',
  'archival-line-wipe',
]);

export const AUDIO_TRANSITION_TYPES: ReadonlySet<AudioTransitionType> = new Set<AudioTransitionType>([
  'audio-cross-fade',
]);

export const TRANSITION_LABELS: Record<TransitionType, string> = {
  'ink-bleed': '宣纸墨迹晕染',
  'archival-line-wipe': '细线平滑拉幕',
  'anticipation-zoom': '推进转场',
  'clean-line-wipe': '划线擦除转场',
  'cross-dissolve': '叠化转场',
  'dip-to-black': '闪黑转场',
  flash: '闪白转场',
  'impact-shake': '冲击抖动转场',
  'luma-blend': '叠加转场',
  'organic-dissolve': '光溶转场',
  'page-curl': '翻页转场',
  'rack-focus': '焦点转场',
  'soft-wipe': '柔化擦除转场',
  'whip-pan': '甩镜转场',
  'circle-wipe': '圆形擦除转场',
  'radial-blur': '径向模糊转场',
  'glitch-cut': '故障切换转场',
  'dip-to-color': '闪色转场',
  'mosaic-reveal': '棋盘消散转场',
  'blinds-reveal': '百叶开合转场',
  'split-slide': '双向分屏转场',
  'audio-cross-fade': '音频交叉淡化',
  'custom-shader': '自定义着色器转场',
};

export function parseBuiltinTransitionId(assetId: string): TransitionType | null {
  const raw = assetId.replace(/^builtin:tr-/, '');
  if ((TRANSITION_ORDER as readonly string[]).includes(raw)) return raw as TransitionType;
  if ((AUDIO_TRANSITION_ORDER as readonly string[]).includes(raw)) return raw as TransitionType;
  return null;
}

// ── 4. Keyframes, Easings, Picture Animations, Zoom, Masks, Styling ─────────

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

// ── 5. Text, Vector Shapes, Virtual Cameras, Aspect Presets ─────────────────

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

// ── 6. Captions (22 templates + 5 motion presets) ───────────────────────────

export const CAPTION_STYLES: readonly CaptionStyle[] = [
  { id: 'plain', label: 'Plain', labelZh: '简洁白字', hint: '白字无底，适合口播', fontFamily: 'Inter', fontSize: 0.042, fontWeight: 400, color: '#fff', highlightColor: '#fff', strokeColor: '#000', strokeWidth: 0, textShadow: 'none' },
  { id: 'black-bar', label: 'Subtitle Bar', labelZh: '黑底白字', hint: '整句黑底条，经典字幕（默认）', fontFamily: 'Noto Sans SC', fontSize: 0.04, fontWeight: 700, color: '#fff', highlightColor: '#fff', strokeColor: '#000', strokeWidth: 0, textShadow: 'none', wholeLine: true, background: '#000000c9' },
  { id: 'netflix', label: 'Netflix', labelZh: '影院白字', hint: '轻阴影，像正片字幕', fontFamily: 'Roboto', fontSize: 0.039, fontWeight: 400, color: '#fff', highlightColor: '#fff', strokeColor: '#000', strokeWidth: 0, textShadow: '2px 2px 3px #000b' },
  { id: 'bili', label: 'Bili Clean', labelZh: '清爽高亮', hint: '青底高亮当前词，中文友好', fontFamily: 'Noto Sans SC', fontSize: 0.04, fontWeight: 800, color: '#F8FAFC', highlightColor: '#07121F', highlightBackground: '#6EE7F9', strokeColor: '#000c', strokeWidth: 1, textShadow: 'none' },
  { id: 'tiktok', label: 'TikTok Pop', labelZh: '短视频撞色', hint: '粉红高亮，适合竖屏', fontFamily: 'Noto Sans SC', fontSize: 0.043, fontWeight: 900, color: '#FFFDF7', highlightColor: '#fff', highlightBackground: '#FF2E63', strokeColor: '#2B2118', strokeWidth: 2.5, textShadow: '0 3px 7px #000b' },
  { id: 'story', label: 'Story Yellow', labelZh: '故事黄高亮', hint: '白字 + 黄高亮', fontFamily: 'DM Sans', fontSize: 0.037, fontWeight: 800, color: '#fff', highlightColor: '#FFD84A', strokeColor: '#1E1600', strokeWidth: 1, textShadow: '0 2px 6px #000d' },
  { id: 'bold-outline', label: 'Bold Outline', labelZh: '粗描边', hint: '强描边，远看也清晰', fontFamily: 'Inter Tight', fontSize: 0.042, fontWeight: 800, color: '#fff', highlightColor: '#fff', strokeColor: '#040404', strokeWidth: 11.5, textShadow: '0 3px 11px #000b', wordsPerPage: 3 },
  { id: 'studio', label: 'Studio Clean', labelZh: '工作室白底', hint: '深字浅底，干净', fontFamily: 'Inter Tight', fontSize: 0.038, fontWeight: 800, color: '#F8F7F2', highlightColor: '#111', highlightBackground: '#fffffff0', strokeColor: '#000', strokeWidth: 0, textShadow: 'none' },
  { id: 'white-card', label: 'White Card', labelZh: '白卡片', hint: '灰字白底卡片', fontFamily: 'Inter Tight', fontSize: 0.042, fontWeight: 800, color: '#ABABAB', highlightColor: '#040404', strokeColor: '#040404', strokeWidth: 0, textShadow: 'none' },
  { id: 'the-french-dispatch', label: 'The French Dispatch', labelZh: '杂志黄标', hint: '黑字黄高亮，文艺', fontFamily: 'Newsreader', fontSize: 0.05, fontWeight: 500, color: '#0F0F0F', highlightColor: '#0F0F0F', highlightBackground: '#F6C239', strokeColor: '#000', strokeWidth: 0, textShadow: 'none', wordsPerPage: 3 },
  { id: 'bubble-pop', label: 'Bubble Pop', labelZh: '气泡大字', hint: '大号撞色，强调词', fontFamily: 'Bangers', fontSize: 0.1, fontWeight: 400, color: '#fff', highlightColor: '#FFEC1A', strokeColor: '#0A0A0A', strokeWidth: 5, textShadow: 'none', textTransform: 'uppercase', wordsPerPage: 2 },
  { id: 'submagic', label: 'Submagic', labelZh: '绿底堆叠', hint: '绿色高亮、可堆叠', fontFamily: 'Mulish', fontSize: 0.07, fontWeight: 800, color: '#fff', highlightColor: '#0A0A0A', highlightBackground: '#00E83C', strokeColor: '#000', strokeWidth: 0, textShadow: 'none', displayMode: 'stacked' },
  { id: 'off-the-wall', label: 'Off the Wall', labelZh: '黑白堆叠', hint: '黑字白底，堆叠两行', fontFamily: 'Bangers', fontSize: 0.063, fontWeight: 400, color: '#000', highlightColor: '#000', highlightBackground: '#fff', strokeColor: '#000', strokeWidth: 0, textShadow: 'none', displayMode: 'stacked' },
  { id: 'boyz-n-the-hood', label: 'Boyz n the Hood', labelZh: '黄字大标题', hint: '超大字 + 黄高亮', fontFamily: 'Bowlby One', fontSize: 0.095, fontWeight: 400, color: '#fff', highlightColor: '#FFF200', strokeColor: '#000', strokeWidth: 5, textShadow: '0 0 6px #000b', textTransform: 'uppercase' },
  { id: 'dogme', label: 'Dogme', labelZh: '霓虹大写', hint: '全大写 + 彩边光', fontFamily: 'Archivo Black', fontSize: 0.042, fontWeight: 900, color: '#FCFCFA', highlightColor: '#FCFCFA', strokeColor: '#000', strokeWidth: 0, textShadow: '1px 0 0 #ff384033,-1px 0 0 #38b4ff33,0 1px 2px #000a,0 0 14px #0005', textTransform: 'uppercase' },
  { id: 'persona', label: 'Persona', labelZh: '灰调衬线', hint: '灰字，偏设计感', fontFamily: 'Mulish', fontSize: 0.06, fontWeight: 900, color: '#9C928A', highlightColor: '#1F1B17', strokeColor: '#000', strokeWidth: 0, textShadow: 'none' },
  { id: 'luxe', label: 'Luxe Serif', labelZh: '奢华金', hint: '金色字，典雅', fontFamily: 'Playfair Display', fontSize: 0.039, fontWeight: 800, color: '#F8E8C6', highlightColor: '#17110A', highlightBackground: '#F8E8C6eb', strokeColor: '#000a', strokeWidth: 0.5, textShadow: 'none' },
  { id: 'noir', label: 'Noir Glass', labelZh: '暗夜红', hint: '暗调 + 红高亮', fontFamily: 'Cormorant Garamond', fontSize: 0.041, fontWeight: 700, color: '#F5EFE3', highlightColor: '#FFF8EA', highlightBackground: '#8E263B', strokeColor: '#0009', strokeWidth: 0.5, textShadow: '0 3px 12px #000b' },
  { id: 'atelier', label: 'Atelier Cut', labelZh: '工坊红底', hint: '深字红底高亮', fontFamily: 'Fraunces', fontSize: 0.038, fontWeight: 800, color: '#24120A', highlightColor: '#FFF1DA', highlightBackground: '#B64A3B', strokeColor: '#000', strokeWidth: 0, textShadow: 'none' },
  { id: 'product', label: 'Product Beam', labelZh: '产品绿标', hint: '青白字 + 荧光绿', fontFamily: 'Sora', fontSize: 0.038, fontWeight: 800, color: '#F7FFF9', highlightColor: '#071007', highlightBackground: '#A3FF12', strokeColor: '#000', strokeWidth: 0, textShadow: 'none' },
  { id: 'signal', label: 'Signal Flux', labelZh: '信号青', hint: '科技风青绿高亮', fontFamily: 'Unbounded', fontSize: 0.034, fontWeight: 800, color: '#EAFBFF', highlightColor: '#061016', highlightBackground: '#4DFFDF', strokeColor: '#000', strokeWidth: 0, textShadow: '0 0 6px #4dffdf2e,0 3px 10px #000b', textTransform: 'uppercase' },
  { id: 'deyi-card', label: 'Deyi Card', labelZh: '得意黑', hint: '中文展示字体', fontFamily: 'Smiley Sans', fontSize: 0.042, fontWeight: 400, color: '#fff', highlightColor: '#fff', strokeColor: '#000', strokeWidth: 0, textShadow: 'none' },
];

export const CAPTION_TEMPLATE_IDS = CAPTION_STYLES.map((s) => s.id) as readonly CaptionTemplate[];

export const CAPTION_STYLE_BY_ID = Object.fromEntries(
  CAPTION_STYLES.map((s) => [s.id, s]),
) as Record<CaptionTemplate, CaptionStyle>;

export const FALLBACK_CAPTION_TEMPLATE: CaptionTemplate = 'plain';

export function captionStyleFor(template: unknown): CaptionStyle {
  return (typeof template === 'string'
    ? CAPTION_STYLE_BY_ID[template as CaptionTemplate]
    : undefined) ?? CAPTION_STYLE_BY_ID[FALLBACK_CAPTION_TEMPLATE];
}

export const CAPTION_MOTION_OPTIONS: ReadonlyArray<{ id: CaptionMotionPreset; label: string }> = [
  { id: 'none', label: '无动效' },
  { id: 'fade-up', label: '淡入上浮' },
  { id: 'pop', label: '弹性入场' },
  { id: 'word-pop', label: '逐词弹出' },
  { id: 'karaoke-pulse', label: '卡拉 OK 脉冲' },
];

// ── 7. 10 Explainer Kits + 13 Themes + 5 Card Styles ────────────────────────

export const EXPLAINER_THEME_OPTIONS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '暖黄宣纸 · 砖红', value: 'warm-paper' },
  { label: '深红档案 · 暗金', value: 'crimson-archive' },
  { label: '深蓝蓝图 · 亮青', value: 'blueprint-blue' },
  { label: '深炭现代 · 半透明', value: 'dark-charcoal' },
  { label: '墨黑底卡 · 暖金', value: 'dark-ink' },
  { label: '极简白卡 · 钴蓝', value: 'modern-clean' },
  { label: '暗夜科技 · 冰青', value: 'slate-tech' },
  { label: '欧美报刊 · 墨绿', value: 'editorial-nyt' },
  { label: '深夜纪实 · 琥珀橙', value: 'midnight-amber' },
  { label: '学院米白 · 藏青', value: 'ivory-indigo' },
  { label: '透明无底 · 亮色字', value: 'transparent-light' },
  { label: '透明无底 · 深色字', value: 'transparent-dark' },
  { label: '自定义配色', value: 'custom' },
];

export interface ExplainerThemePalette {
  cardBg: string;
  ink: string;
  mutedInk: string;
  accent: string;
  accentText: string;
  mutedBar: string;
  mutedSlice: string;
  secondary: string;
  tertiary: string;
  palette: readonly string[];
  grid: string;
  track: string;
  border: string;
  glassBorder: string;
  shadow: string;
  transparent: boolean;
  isDark: boolean;
  scanFrame: string;
  scanLabelBg: string;
  scanText: string;
  strikeRed: string;
}

export const EXPLAINER_THEMES: Record<string, ExplainerThemePalette> = {
  'warm-paper': {
    cardBg: '#f4ecda', ink: '#1c1816', mutedInk: '#6b5d4f', accent: '#a62121', accentText: '#fff8ee',
    mutedBar: '#8f8172', mutedSlice: '#b5a38d', secondary: '#3d5a73', tertiary: '#6b7a4b',
    palette: ['#5c6b73', '#c49a52', '#6d7f6e', '#8c6d62', '#7a6f82'],
    grid: 'rgba(107,93,79,0.22)', track: 'rgba(140,122,101,0.14)', border: 'rgba(140,122,101,0.38)',
    glassBorder: 'rgba(255,255,255,0.45)', shadow: '0 22px 54px rgba(0,0,0,0.26)',
    transparent: false, isDark: false, scanFrame: '#f4ecda', scanLabelBg: '#1c1816', scanText: '#fff8ee', strikeRed: '#c83228',
  },
  'crimson-archive': {
    cardBg: '#4b0a0e', ink: '#f7efe0', mutedInk: '#d9c5a3', accent: '#d4af37', accentText: '#1c1816',
    mutedBar: '#a3756c', mutedSlice: '#a3756c', secondary: '#e6a96b', tertiary: '#9cb5a0',
    palette: ['#7d5654', '#c2a278', '#6e7b7a', '#9e7f5a', '#6d5b6f'],
    grid: 'rgba(244,236,218,0.18)', track: 'rgba(244,236,218,0.10)', border: 'rgba(212,175,55,0.38)',
    glassBorder: 'rgba(212,175,55,0.42)', shadow: '0 22px 54px rgba(0,0,0,0.42)',
    transparent: false, isDark: true, scanFrame: '#f7efe0', scanLabelBg: '#4b0a0e', scanText: '#f7efe0', strikeRed: '#d4af37',
  },
  'blueprint-blue': {
    cardBg: '#0e2238', ink: '#eef5ff', mutedInk: '#9ec0e6', accent: '#58b4ff', accentText: '#091829',
    mutedBar: '#4c7199', mutedSlice: '#5b82ab', secondary: '#7ce0d3', tertiary: '#f0b865',
    palette: ['#4c7199', '#7ce0d3', '#f0b865', '#93c5fd', '#a5b4fc'],
    grid: 'rgba(116,184,255,0.22)', track: 'rgba(116,184,255,0.12)', border: 'rgba(116,184,255,0.36)',
    glassBorder: 'rgba(147,197,253,0.42)', shadow: '0 24px 58px rgba(4,12,24,0.48)',
    transparent: false, isDark: true, scanFrame: '#58b4ff', scanLabelBg: '#0e2238', scanText: '#eef5ff', strikeRed: '#fb7185',
  },
  'dark-charcoal': {
    cardBg: '#16181d', ink: '#f5f6f8', mutedInk: '#b2b8c4', accent: '#e05a47', accentText: '#ffffff',
    mutedBar: '#5c6370', mutedSlice: '#5c6370', secondary: '#60a5fa', tertiary: '#34d399',
    palette: ['#5c6370', '#60a5fa', '#34d399', '#fbbf24', '#a78bfa'],
    grid: 'rgba(255,255,255,0.14)', track: 'rgba(255,255,255,0.08)', border: 'rgba(255,255,255,0.20)',
    glassBorder: 'rgba(255,255,255,0.26)', shadow: '0 22px 54px rgba(0,0,0,0.44)',
    transparent: false, isDark: true, scanFrame: '#f5f6f8', scanLabelBg: '#16181d', scanText: '#f5f6f8', strikeRed: '#e05a47',
  },
  'dark-ink': {
    cardBg: '#1c1816', ink: '#f4ecda', mutedInk: '#c4b8a4', accent: '#e0b84c', accentText: '#1c1816',
    mutedBar: '#6e6258', mutedSlice: '#6e6258', secondary: '#d97757', tertiary: '#8ab17d',
    palette: ['#6e6258', '#d97757', '#8ab17d', '#5d8aa8', '#b08ea2'],
    grid: 'rgba(244,236,218,0.16)', track: 'rgba(244,236,218,0.10)', border: 'rgba(224,184,76,0.34)',
    glassBorder: 'rgba(255,255,255,0.22)', shadow: '0 22px 54px rgba(0,0,0,0.44)',
    transparent: false, isDark: true, scanFrame: '#f4ecda', scanLabelBg: '#1c1816', scanText: '#f4ecda', strikeRed: '#c83228',
  },
  'modern-clean': {
    cardBg: '#ffffff', ink: '#111827', mutedInk: '#64748b', accent: '#2563eb', accentText: '#ffffff',
    mutedBar: '#94a3b8', mutedSlice: '#cbd5e1', secondary: '#0ea5e9', tertiary: '#10b981',
    palette: ['#94a3b8', '#38bdf8', '#10b981', '#8b5cf6', '#f59e0b'],
    grid: 'rgba(100,116,139,0.20)', track: 'rgba(148,163,184,0.16)', border: 'rgba(203,213,225,0.85)',
    glassBorder: 'rgba(255,255,255,0.72)', shadow: '0 22px 54px rgba(15,23,42,0.14)',
    transparent: false, isDark: false, scanFrame: '#2563eb', scanLabelBg: '#ffffff', scanText: '#111827', strikeRed: '#dc2626',
  },
  'slate-tech': {
    cardBg: '#0f172a', ink: '#f8fafc', mutedInk: '#94a3b8', accent: '#38bdf8', accentText: '#0f172a',
    mutedBar: '#475569', mutedSlice: '#475569', secondary: '#818cf8', tertiary: '#34d399',
    palette: ['#475569', '#818cf8', '#34d399', '#fbbf24', '#f472b6'],
    grid: 'rgba(148,163,184,0.20)', track: 'rgba(148,163,184,0.14)', border: 'rgba(56,189,248,0.34)',
    glassBorder: 'rgba(148,163,184,0.32)', shadow: '0 24px 58px rgba(2,6,23,0.48)',
    transparent: false, isDark: true, scanFrame: '#38bdf8', scanLabelBg: '#0f172a', scanText: '#f8fafc', strikeRed: '#fb7185',
  },
  'editorial-nyt': {
    cardBg: '#fafaf9', ink: '#18181b', mutedInk: '#52525b', accent: '#0f766e', accentText: '#ffffff',
    mutedBar: '#a1a1aa', mutedSlice: '#d4d4d8', secondary: '#3f3f46', tertiary: '#b45309',
    palette: ['#a1a1aa', '#14b8a6', '#d97706', '#6366f1', '#71717a'],
    grid: 'rgba(82,82,91,0.18)', track: 'rgba(161,161,170,0.16)', border: 'rgba(24,24,27,0.28)',
    glassBorder: 'rgba(255,255,255,0.68)', shadow: '0 18px 46px rgba(24,24,27,0.14)',
    transparent: false, isDark: false, scanFrame: '#18181b', scanLabelBg: '#fafaf9', scanText: '#18181b', strikeRed: '#be123c',
  },
  'midnight-amber': {
    cardBg: '#141417', ink: '#f4f4f5', mutedInk: '#a1a1aa', accent: '#f59e0b', accentText: '#141417',
    mutedBar: '#52525b', mutedSlice: '#52525b', secondary: '#fb923c', tertiary: '#38bdf8',
    palette: ['#52525b', '#fb923c', '#38bdf8', '#a78bfa', '#34d399'],
    grid: 'rgba(161,161,170,0.18)', track: 'rgba(161,161,170,0.12)', border: 'rgba(245,158,11,0.36)',
    glassBorder: 'rgba(255,255,255,0.20)', shadow: '0 24px 58px rgba(0,0,0,0.50)',
    transparent: false, isDark: true, scanFrame: '#f59e0b', scanLabelBg: '#141417', scanText: '#f4f4f5', strikeRed: '#ef4444',
  },
  'ivory-indigo': {
    cardBg: '#f8f7f4', ink: '#1e293b', mutedInk: '#64748b', accent: '#4f46e5', accentText: '#ffffff',
    mutedBar: '#94a3b8', mutedSlice: '#cbd5e1', secondary: '#0284c7', tertiary: '#0d9488',
    palette: ['#94a3b8', '#0284c7', '#0d9488', '#e11d48', '#d97706'],
    grid: 'rgba(100,116,139,0.20)', track: 'rgba(148,163,184,0.16)', border: 'rgba(79,70,229,0.26)',
    glassBorder: 'rgba(255,255,255,0.68)', shadow: '0 20px 50px rgba(30,41,59,0.15)',
    transparent: false, isDark: false, scanFrame: '#4f46e5', scanLabelBg: '#f8f7f4', scanText: '#1e293b', strikeRed: '#e11d48',
  },
  'transparent-light': {
    cardBg: '#1c1816', ink: '#f7efe0', mutedInk: '#d9c5a3', accent: '#d4af37', accentText: '#1c1816',
    mutedBar: '#a3756c', mutedSlice: '#a3756c', secondary: '#e6a96b', tertiary: '#9cb5a0',
    palette: ['#7d5654', '#c2a278', '#6e7b7a', '#9e7f5a', '#6d5b6f'],
    grid: 'rgba(244,236,218,0.22)', track: 'rgba(244,236,218,0.10)', border: 'transparent',
    glassBorder: 'rgba(255,255,255,0.24)', shadow: 'none',
    transparent: true, isDark: true, scanFrame: '#f7efe0', scanLabelBg: '#1c1816', scanText: '#f7efe0', strikeRed: '#ef4444',
  },
  'transparent-dark': {
    cardBg: '#f4ecda', ink: '#1c1816', mutedInk: '#5c4f42', accent: '#a62121', accentText: '#fff8ee',
    mutedBar: '#8f8172', mutedSlice: '#b5a38d', secondary: '#3d5a73', tertiary: '#6b7a4b',
    palette: ['#5c6b73', '#c49a52', '#6d7f6e', '#8c6d62', '#7a6f82'],
    grid: 'rgba(92,79,66,0.22)', track: 'rgba(92,79,66,0.10)', border: 'transparent',
    glassBorder: 'rgba(255,255,255,0.45)', shadow: 'none',
    transparent: true, isDark: false, scanFrame: '#1c1816', scanLabelBg: '#f4ecda', scanText: '#1c1816', strikeRed: '#c83228',
  },
};

export const EXPLAINER_CARD_STYLE_OPTIONS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '经典卡片（顶条+圆角）', value: 'classic' },
  { label: '报刊硬边（直角+实框）', value: 'editorial' },
  { label: '现代毛玻璃（大圆角+柔光）', value: 'glass' },
  { label: '极简无框（透明去底卡）', value: 'minimal' },
  { label: '左侧粗条（左饰条+柔卡）', value: 'pill-accent' },
];

export type ExplainerTemplateId =
  | 'zuoren-explainer-scan-focus'
  | 'zuoren-explainer-flow-steps'
  | 'zuoren-explainer-data-counter'
  | 'zuoren-explainer-bar-chart'
  | 'zuoren-explainer-line-chart'
  | 'zuoren-explainer-pie-chart'
  | 'zuoren-explainer-quote-card'
  | 'zuoren-explainer-strike-refute'
  | 'zuoren-explainer-table'
  | 'zuoren-explainer-map-route';

export interface ExplainerTemplateCatalogEntry {
  id: ExplainerTemplateId;
  name: string;
  description: string;
  tags: readonly string[];
  width: number;
  height: number;
  fps: number;
  durationInFrames: number;
  defaultProps: Record<string, unknown>;
}

export const EXPLAINER_TEMPLATE_CATALOG: readonly ExplainerTemplateCatalogEntry[] = [
  {
    id: 'zuoren-explainer-scan-focus',
    name: '重点扫描锁定框',
    description: '先从上往下扫过亮线，随后四角瞄准框弹性收拢锁定目标，并自动伸出折线标注说明。',
    tags: ['科普', '标注', '扫描框', '实拍'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 150,
    defaultProps: {
      labelText: '重点目标锁定',
      subText: '',
      boxX: 42,
      boxY: 48,
      boxW: 28,
      boxH: 32,
      leaderDirection: 'right',
      leaderLength: 140,
      endX: -1,
      endY: -1,
      lockStartSec: 0.4,
      lockEndSec: 0,
      themePreset: 'warm-paper',
      visualStyle: 'classic',
      fontFamily: 'Noto Sans SC',
      frameColor: '#f4ecda',
      accentColor: '#c83228',
      textColor: '#fff8ee',
      labelBgColor: '#1c1816',
      labelBgOpacity: 78,
    },
  },
  {
    id: 'zuoren-explainer-flow-steps',
    name: '多步箭头流程图',
    description: '填入步骤词与时间点，方框与连接箭头跟随讲解节奏逐个弹出（词前加 * 即设为重点框）。',
    tags: ['科普', '流程图', '逻辑链', '箭头'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 180,
    defaultProps: {
      stepsText: '劳动者\n劳动资料\n*劳动对象',
      stepTimesSec: '0.2, 1.0, 1.8',
      highlightSteps: '',
      direction: 'horizontal',
      posY: 50,
      cardScale: 100,
      themePreset: 'warm-paper',
      visualStyle: 'classic',
      fontFamily: 'Noto Sans SC',
      boxBgColor: '#f4ecda',
      boxTextColor: '#1c1816',
      boxBorderColor: '#8c7a65',
      accentBgColor: '#a62121',
      accentTextColor: '#fff8ee',
      arrowColor: '#a62121',
    },
  },
  {
    id: 'zuoren-explainer-data-counter',
    name: '数据滚动对比卡',
    description: '左侧旧数据对比右侧快速跳动增长的新数值，同步拉长进度条并显示增长倍数备注。',
    tags: ['科普', '数据对比', '数字滚动', '进度条'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 150,
    defaultProps: {
      metricName: '钢产量对比',
      startLabel: '旧数据',
      startValue: 15.8,
      endLabel: '新数据',
      endValue: 3178,
      unit: '万吨',
      decimals: -1,
      rollStartSec: 0.3,
      rollEndSec: 1.8,
      footnote: '增长约 200 倍',
      themePreset: 'warm-paper',
      visualStyle: 'classic',
      fontFamily: 'Noto Sans SC',
      fontScale: 1,
      titleFontSize: 0,
      cardBgColor: '#f4ecda',
      cardBgOpacity: 95,
      inkColor: '#1c1816',
      accentColor: '#a62121',
    },
  },
  {
    id: 'zuoren-explainer-bar-chart',
    name: '条形 / 柱状统计图',
    description: '填入 2～6 组“名称 | 数值 | 单位”，自动按真实数值比例伸长柱条，支持横向条形/竖向柱状切换与踩点逐条入场。',
    tags: ['科普', '柱状图', '条形图', '数据对比'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 180,
    defaultProps: {
      chartTitle: '工业化进程耗时对比',
      orientation: 'horizontal',
      itemsText: '德国 | 45 | 年\n日本 | 78 | 年\n*新中国 | 27 | 年',
      defaultUnit: '',
      highlightIndex: '',
      itemTimesSec: '0.3, 0.9, 1.5',
      growDurationSec: 0.55,
      itemFrames: '',
      maxValue: 0,
      showGrid: true,
      showValueRoll: true,
      footnote: '注：条形长度按真实数值比例自动计算',
      themePreset: 'warm-paper',
      visualStyle: 'classic',
      posY: 46,
      cardScale: 100,
      fontScale: 1,
      titleFontSize: 0,
      cardBgOpacity: 96,
      fontFamily: 'Noto Sans SC',
      cardBgColor: '#f4ecda',
      inkColor: '#1c1816',
      accentColor: '#a62121',
      mutedColor: '#8f8172',
    },
  },
  {
    id: 'zuoren-explainer-line-chart',
    name: '折线统计图',
    description: '支持 1～3 组趋势线从左向右动态描线生长，自动生成坐标轴与淡色网格线，并可设置关键节点踩点高亮弹出数值。',
    tags: ['科普', '折线图', '趋势曲线', '增长变化'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 180,
    defaultProps: {
      chartTitle: '历年钢产量增长趋势',
      xLabels: '1952, 1957, 1965, 1970, 1975, 1979',
      seriesText: '*中国钢产量 | 135, 535, 1223, 1779, 2390, 3448',
      unit: '万吨',
      curveMode: 'linear',
      drawStartSec: 0.3,
      drawEndSec: 2.4,
      highlightNodes: '1952, 1979',
      highlightTimesSec: '0.5, 2.3',
      drawStartFrame: -1,
      drawEndFrame: -1,
      highlightFrames: '',
      yMin: -1,
      yMax: -1,
      showNodeValues: true,
      footnote: '数据来源：国家统计局历史统计资料',
      themePreset: 'warm-paper',
      visualStyle: 'classic',
      posY: 46,
      cardScale: 100,
      fontScale: 1,
      titleFontSize: 0,
      cardBgOpacity: 96,
      fontFamily: 'Noto Sans SC',
      cardBgColor: '#f4ecda',
      inkColor: '#1c1816',
      accentColor: '#a62121',
      mutedColor: '#3d5a73',
    },
  },
  {
    id: 'zuoren-explainer-pie-chart',
    name: '扇形 / 圆环占比图',
    description: '填入 2～6 组“名称 | 占比”，支持单图结构占比与左右双图前后对比（圆环/实心扇形、顺时针扫出或动态比例过渡）。',
    tags: ['科普', '饼图', '圆环图', '占比对比'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 180,
    defaultProps: {
      chartTitle: '全国文盲率前后变化对比',
      layoutMode: 'dual',
      chartStyle: 'donut',
      slicesText: '*文盲人口 | 80\n识字人口 | 20',
      leftTitle: '1949 年',
      compareSlicesText: '*文盲人口 | 20\n识字人口 | 80',
      rightTitle: '1978 年',
      compareBadge: '↓ 60 个百分点',
      dualAnimStyle: 'morph',
      sweepStartSec: 0.3,
      sweepEndSec: 1.4,
      compareStartSec: 1.6,
      compareEndSec: 2.6,
      sweepStartFrame: -1,
      sweepEndFrame: -1,
      compareStartFrame: -1,
      compareEndFrame: -1,
      footnote: '注：扇区角度按占比自动计算，支持 2～6 项结构对比',
      themePreset: 'warm-paper',
      visualStyle: 'classic',
      posY: 46,
      cardScale: 100,
      fontScale: 1,
      titleFontSize: 0,
      cardBgOpacity: 96,
      fontFamily: 'Noto Sans SC',
      cardBgColor: '#f4ecda',
      inkColor: '#1c1816',
      accentColor: '#a62121',
      mutedColor: '#b5a38d',
    },
  },
  {
    id: 'zuoren-explainer-quote-card',
    name: '金句逐句点亮卡片',
    description: '带左侧竖线的引文卡片，未念到的句子呈暗色，念到时逐句变亮（行首加 * 自动变色加下划线）。',
    tags: ['科普', '金句', '引文', '逐句点亮'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 180,
    defaultProps: {
      quoteLines: '过去常有人孤立地看生产工具，\n*但真正起决定作用的是人的劳动与生产关系，\n这才是历史演进的关键脉络。',
      lineTimesSec: '0.2, 1.6, 3.4',
      highlightLines: '',
      strikeLines: '',
      sourceText: '—— 文献摘录',
      dimOpacity: 28,
      fontSize: 62,
      themePreset: 'dark-ink',
      visualStyle: 'classic',
      fontFamily: 'Noto Serif SC',
      cardBgColor: '#1c1816',
      cardBgOpacity: 72,
      inkColor: '#f4ecda',
      accentColor: '#e0b84c',
    },
  },
  {
    id: 'zuoren-explainer-strike-refute',
    name: '动态划线批驳卡片',
    description: '在错误观点或旧说法上方从左往右动态划过一道粗横线，做出当场划掉并给出结论的批驳效果。',
    tags: ['科普', '批驳', '划线', '错句划掉'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 120,
    defaultProps: {
      claimText: '“重工业起步只能完全依赖外部援助”',
      correctionText: '实证：自主积累与内生动员才是主力',
      strikeStartSec: 0.6,
      strikeDurationSec: 0.35,
      fontSize: 74,
      themePreset: 'warm-paper',
      visualStyle: 'classic',
      fontFamily: 'Noto Sans SC',
      textColor: '#1c1816',
      strikeColor: '#c83228',
      strikeThickness: 11,
      cardBgColor: '#f4ecda',
      cardBgOpacity: 90,
    },
  },
  {
    id: 'zuoren-explainer-table',
    name: '档案对照表',
    description: '自动对齐的档案对照表组件，支持可选主标题、| 分隔表头与多行数据、格内换行、* 高亮整行或重点列、列宽权重、逐行踩点入场及多套配色主题。',
    tags: ['科普', '对照表', '对比表格', '档案'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 180,
    defaultProps: {
      tableTitle: '两种制度核心对照',
      headersText: '对照维度 | 印度（私有制） | *新中国（公有制）',
      rowsText: '土地制度 | 保留地主土地私有 | *彻底土改实现耕者有其田\n积累能力 | 资本分散难以集中 | *统筹积累投向核心基建\n工业路径 | 依赖外资轻工业起步 | *独立建成完整工业体系',
      colWeights: '',
      rowTimesSec: '0.3, 0.9, 1.5, 2.1',
      rowFrames: '',
      rowAnimDurationSec: 0.35,
      fontScale: 1,
      titleFontSize: 0,
      footnote: '',
      themePreset: 'warm-paper',
      visualStyle: 'classic',
      fontFamily: 'Noto Sans SC',
      posY: 45,
      cardScale: 100,
      cardBgOpacity: 94,
      cardBgColor: '#f4ecda',
      inkColor: '#1c1816',
      accentColor: '#a62121',
    },
  },
  {
    id: 'zuoren-explainer-map-route',
    name: '历史路线地图',
    description: '动态历史地图与矢量路径描边组件，支持底图叠加、多路线平滑曲线沿途生长、光点箭头推进、节点标注与重点区域高亮。',
    tags: ['科普', '地图', '路线', '箭头', '历史'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 240,
    defaultProps: {
      title: '重点路线与区域示意图',
      subtitle: '',
      mapImageSrc: '',
      mapBgOpacity: 0,
      showGridOverlay: true,
      routesText: '北京(56,42) -> 沈阳(72,30) -> 鞍山(74,35) -> 长春(78,22) | 0.4 | 1.8 | #a62121 | solid\n西安(44,58) -> 武汉(58,64) -> 株洲(57,74) | 1.1 | 1.6 | #3d5a73 | dashed',
      zonesText: '东北工业走廊(75,30,11,10) | 1.8 | #a62121',
      curveStyle: 'smooth',
      strokeWidth: 5,
      showHeadGlow: true,
      showWaypoints: true,
      fontScale: 1,
      themePreset: 'warm-paper',
      visualStyle: 'classic',
      fontFamily: 'Noto Sans SC',
      cardBgColor: '#f4ecda',
      inkColor: '#1c1816',
      accentColor: '#a62121',
    },
  },
];

export const EXPLAINER_TEMPLATE_BY_ID = Object.fromEntries(
  EXPLAINER_TEMPLATE_CATALOG.map((t) => [t.id, t]),
) as Record<ExplainerTemplateId, ExplainerTemplateCatalogEntry>;
