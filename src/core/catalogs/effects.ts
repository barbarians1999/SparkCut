import type { FxProperty } from '../types';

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
      { key: 'blurSide', label: '模糊区域', default: 0, min: 0, max: 2, step: 1 },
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
    desc: '精细调整画面黑场、白场与中间调明暗对比。',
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
    desc: '将画面沿水平或垂直方向对称镜像拼贴。',
    props: [
      { key: 'mode', label: '镜像方向', default: 0, min: 0, max: 3, step: 1 },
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
      { key: 'width', label: '描边粗细', default: 1, min: 0.5, max: 6, step: 0.25 },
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
