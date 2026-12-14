export interface FontWeightOption {
  value: number;
  labelZh: string;
  labelEn: string;
  shortZh: string;
  shortEn: string;
}

export const FONT_WEIGHT_OPTIONS: readonly FontWeightOption[] = [
  { value: 100, labelZh: '极细 (100)', labelEn: 'Thin (100)', shortZh: '极细', shortEn: 'Thin' },
  { value: 200, labelZh: '特细 (200)', labelEn: 'Extra Light (200)', shortZh: '特细', shortEn: 'Extra Light' },
  { value: 300, labelZh: '细体 (300)', labelEn: 'Light (300)', shortZh: '细体', shortEn: 'Light' },
  { value: 400, labelZh: '常规 (400)', labelEn: 'Regular (400)', shortZh: '常规', shortEn: 'Regular' },
  { value: 500, labelZh: '中等 (500)', labelEn: 'Medium (500)', shortZh: '中等', shortEn: 'Medium' },
  { value: 600, labelZh: '半粗 (600)', labelEn: 'SemiBold (600)', shortZh: '半粗', shortEn: 'SemiBold' },
  { value: 700, labelZh: '粗体 (700)', labelEn: 'Bold (700)', shortZh: '粗体', shortEn: 'Bold' },
  { value: 800, labelZh: '特粗 (800)', labelEn: 'Extra Bold (800)', shortZh: '特粗', shortEn: 'Extra Bold' },
  { value: 900, labelZh: '超粗 (900)', labelEn: 'Black (900)', shortZh: '超粗', shortEn: 'Black' },
];

export function normalizeFontWeight(raw: unknown, fallback = 400): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback)
      ? Math.max(100, Math.min(900, Math.round(fallback)))
      : 400;

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return safeFallback;
    return Math.max(100, Math.min(900, Math.round(raw)));
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return safeFallback;
    if (trimmed === 'normal' || trimmed === 'regular') return 400;
    if (trimmed === 'bold' || trimmed === 'bolder') return 700;
    if (trimmed === 'lighter') return 300;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return Math.max(100, Math.min(900, Math.round(parsed)));
    }
  }

  return safeFallback;
}

export function formatFontWeightShort(
  weight: number | undefined,
  locale: 'zh' | 'en' = 'zh',
): string {
  const w = typeof weight === 'number' && Number.isFinite(weight) ? weight : 400;
  let opt: FontWeightOption;
  if (w <= 150) opt = FONT_WEIGHT_OPTIONS[0]!;
  else if (w <= 250) opt = FONT_WEIGHT_OPTIONS[1]!;
  else if (w <= 350) opt = FONT_WEIGHT_OPTIONS[2]!;
  else if (w <= 450) opt = FONT_WEIGHT_OPTIONS[3]!;
  else if (w <= 550) opt = FONT_WEIGHT_OPTIONS[4]!;
  else if (w <= 650) opt = FONT_WEIGHT_OPTIONS[5]!;
  else if (w <= 750) opt = FONT_WEIGHT_OPTIONS[6]!;
  else if (w <= 850) opt = FONT_WEIGHT_OPTIONS[7]!;
  else opt = FONT_WEIGHT_OPTIONS[8]!;
  return locale === 'en' ? opt.shortEn : opt.shortZh;
}

export function buildFontWeightSelectOptions(
  currentWeight: number,
  locale: 'zh' | 'en' = 'zh',
): Array<{ value: string; label: string }> {
  const normalized = normalizeFontWeight(currentWeight, 400);
  const items = FONT_WEIGHT_OPTIONS.map((opt) => ({
    num: opt.value,
    value: String(opt.value),
    label: locale === 'en' ? opt.labelEn : opt.labelZh,
  }));
  if (!items.some((item) => item.num === normalized)) {
    items.push({
      num: normalized,
      value: String(normalized),
      label: locale === 'en' ? `Custom (${normalized})` : `自定义 (${normalized})`,
    });
    items.sort((a, b) => a.num - b.num);
  }
  return items.map(({ value, label }) => ({ value, label }));
}

export function resolveFontWeightForSelection(
  choice: { weight?: number; weightRange?: readonly [number, number] },
  currentWeight: number,
): number {
  const cur = normalizeFontWeight(currentWeight, 400);
  if (choice.weightRange) {
    const [minW, maxW] = choice.weightRange;
    return normalizeFontWeight(Math.max(minW, Math.min(maxW, cur)), 400);
  }
  return normalizeFontWeight(choice.weight, 400);
}
