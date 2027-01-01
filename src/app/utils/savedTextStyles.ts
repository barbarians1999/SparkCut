export interface SavedTextStyleItem {
  id: string;
  name: string;
  builtin?: boolean;
  style: Record<string, unknown>;
}

const STORAGE_KEY = 'zrjd.savedTextStyles.v1';
export const SAVED_TEXT_STYLES_EVENT = 'zrjd-saved-text-styles-changed';

export const DEFAULT_TEXT_STYLE_CARDS: readonly SavedTextStyleItem[] = [
  {
    id: 'builtin-style-clean',
    name: '干净白字',
    builtin: true,
    style: {
      textStylePreset: 'clean',
      color: '#ffffff',
      fontWeight: 400,
      fontStyle: 'normal',
      textDecoration: 'none',
      strokeWidth: 0,
      shadowEnabled: true,
      backgroundOpacity: 0,
      accentBarPosition: 'none',
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'builtin-style-stroke',
    name: '黑边强对比',
    builtin: true,
    style: {
      textStylePreset: 'headline-stroke',
      color: '#ffffff',
      fontWeight: 800,
      fontStyle: 'normal',
      textDecoration: 'none',
      strokeWidth: 6,
      strokeColor: '#000000',
      shadowEnabled: true,
      backgroundOpacity: 0,
      accentBarPosition: 'none',
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'builtin-style-warm-bar',
    name: '暖黄底条',
    builtin: true,
    style: {
      textStylePreset: 'callout-tag',
      color: '#1c1816',
      fontWeight: 700,
      fontStyle: 'normal',
      textDecoration: 'none',
      strokeWidth: 0,
      shadowEnabled: false,
      backgroundOpacity: 0.92,
      backgroundColor: '#f4c542',
      accentBarPosition: 'none',
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
  {
    id: 'builtin-style-crimson',
    name: '深红档案签',
    builtin: true,
    style: {
      textStylePreset: 'archive-label',
      color: '#fff8ee',
      fontWeight: 700,
      fontStyle: 'normal',
      textDecoration: 'none',
      strokeWidth: 0,
      shadowEnabled: false,
      backgroundOpacity: 0.94,
      backgroundColor: '#a62121',
      accentBarPosition: 'none',
      strikeAnimated: false,
      highlightAnimated: false,
      underlineMode: 'none',
    },
  },
];

export function loadUserSavedTextStyles(): SavedTextStyleItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is SavedTextStyleItem =>
        Boolean(x) &&
        typeof x === 'object' &&
        typeof x.id === 'string' &&
        typeof x.name === 'string' &&
        Boolean(x.style) &&
        typeof x.style === 'object',
    );
  } catch {
    return [];
  }
}

function writeUserSavedTextStyles(list: SavedTextStyleItem[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage quota errors
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SAVED_TEXT_STYLES_EVENT));
  }
}

export function extractTextStyleProps(props: Record<string, unknown>): Record<string, unknown> {
  const keys = [
    'textStylePreset',
    'fontFamily',
    'fontAssetId',
    'fontSize',
    'color',
    'align',
    'fontWeight',
    'fontStyle',
    'textDecoration',
    'letterSpacing',
    'lineHeight',
    'strokeWidth',
    'strokeColor',
    'shadowEnabled',
    'backgroundOpacity',
    'backgroundColor',
    'backgroundPadding',
    'accentBarPosition',
    'accentBarColor',
    'accentBarWidth',
    'strikeAnimated',
    'strikeColor',
    'strikeThickness',
    'strikeStartSec',
    'strikeDurationSec',
    'highlightAnimated',
    'highlightColor',
    'highlightOpacity',
    'highlightHeightPct',
    'highlightStartSec',
    'highlightDurationSec',
    'underlineMode',
    'underlineColor',
    'underlineThickness',
    'underlineOffsetPx',
    'underlineLineTimesSec',
    'underlineDurationSec',
  ];
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (props[k] !== undefined) out[k] = props[k];
  }
  return out;
}

export function saveUserTextStyle(name: string, props: Record<string, unknown>): SavedTextStyleItem {
  const existing = loadUserSavedTextStyles();
  const nextItem: SavedTextStyleItem = {
    id: `user-style-${Date.now().toString(36)}`,
    name: name.trim() || `我的样式 ${existing.length + 1}`,
    builtin: false,
    style: extractTextStyleProps(props),
  };
  writeUserSavedTextStyles([nextItem, ...existing]);
  return nextItem;
}

export function renameUserTextStyle(id: string, nextName: string): void {
  const trimmed = nextName.trim();
  if (!trimmed) return;
  const next = loadUserSavedTextStyles().map((item) =>
    item.id === id ? { ...item, name: trimmed } : item,
  );
  writeUserSavedTextStyles(next);
}

export function deleteUserTextStyle(id: string): void {
  const next = loadUserSavedTextStyles().filter((item) => item.id !== id);
  writeUserSavedTextStyles(next);
}
