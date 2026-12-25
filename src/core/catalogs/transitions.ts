import type { AudioTransitionType, GlslTransitionType, TransitionType } from '../types';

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
