import { useSyncExternalStore } from 'react';

export type SkinFamily = 'liquid-glass' | 'constructivism' | 'studio' | 'minimalism' | 'prism';
export type SkinModePref = 'system' | 'dark' | 'light';
export type ResolvedSkinMode = 'dark' | 'light';

export interface SkinTokens {
  bg: string;
  inset: string;
  panel: string;
  panelAlt: string;
  hover: string;
  border: string;
  borderLight: string;
  text: string;
  textMuted: string;
  textDim: string;
  textStrong: string;
  headingBg: string;
  headingInk: string;
  headingEdge: string;
  accent: string;
  accentDeep: string;
  accentRgb: string;
  onAccent: string;
  inkRgb: string;
  shadowRgb: string;
  colorScheme: 'dark' | 'light';
  gold: string;
  select: string;
  success: string;
  danger: string;
  onDanger: string;
  tlTrack: string;
  tlSidePanel: string;
  trackVideo: string;
  trackAudioA1: string;
  trackAudioA2: string;
  trackCaption: string;
  trackVideoInk: string;
  trackAudioInk: string;
  trackCaptionInk: string;
  clipVideo: string;
  clipAudio: string;
  clipMg: string;
  clipText: string;
  clipInk: string;
}

export interface SkinFamilyMeta {
  id: SkinFamily;
  nameZh: string;
  nameEn: string;
  taglineZh: string;
  taglineEn: string;
}

export const SKIN_FAMILIES: readonly SkinFamilyMeta[] = [
  {
    id: 'prism',
    nameZh: '卡片',
    nameEn: 'Card',
    taglineZh: '无边超椭圆浮卡 · 液态弹簧动效',
    taglineEn: 'Borderless squircle cards & fluid spring motion',
  },
  {
    id: 'liquid-glass',
    nameZh: '毛玻璃',
    nameEn: 'Frosted Glass',
    taglineZh: '柔和磨砂胶囊 · 圆润工作台',
    taglineEn: 'Frosted floating controls & rounded panels',
  },
  {
    id: 'constructivism',
    nameZh: '构成主义',
    nameEn: 'Constructivism',
    taglineZh: '直角几何平面 · 朱红秩序线',
    taglineEn: 'Zero-radius geometry & vermilion accent rule',
  },
  {
    id: 'studio',
    nameZh: '黑白工作室',
    nameEn: 'Studio',
    taglineZh: '白瓷曜石浮层 · 黑白实心胶囊',
    taglineEn: 'Porcelain & obsidian cards, solid ink pills',
  },
  {
    id: 'minimalism',
    nameZh: '极简主义',
    nameEn: 'Minimalism',
    taglineZh: '哑光细线分隔 · 极简橙点',
    taglineEn: 'Matte hairline borders & Braun orange dot',
  },
];

const LIQUID_GLASS_DARK: SkinTokens = {
  bg: '#101114',
  inset: '#141519',
  panel: '#191a1e',
  panelAlt: '#24262c',
  hover: '#2e3139',
  border: '#2c2e36',
  borderLight: '#3c3f4a',
  text: '#f2f2f7',
  textMuted: '#b8b8be',
  textDim: '#a4a4ae',
  textStrong: '#ffffff',
  headingBg: '#006be6',
  headingInk: '#ffffff',
  headingEdge: '#5cb0ff',
  accent: '#4da8ff',
  accentDeep: '#006be6',
  accentRgb: '77,168,255',
  onAccent: '#051529',
  inkRgb: '242,242,247',
  shadowRgb: '0,0,0',
  colorScheme: 'dark',
  gold: '#e6b84c',
  select: '#4da8ff',
  success: '#30d158',
  danger: '#ff857a',
  onDanger: '#1a0403',
  tlTrack: '#141518',
  tlSidePanel: '#191a1e',
  trackVideo: '#5ac8fa',
  trackAudioA1: '#30d158',
  trackAudioA2: '#64d2ff',
  trackCaption: '#bf5af2',
  trackVideoInk: '#071426',
  trackAudioInk: '#061f0d',
  trackCaptionInk: '#12061c',
  clipVideo: '#2a4c6b',
  clipAudio: '#245746',
  clipMg: '#6e3a50',
  clipText: '#563f73',
  clipInk: '#ffffff',
};

const LIQUID_GLASS_LIGHT: SkinTokens = {
  bg: '#e8ecf0',
  inset: '#eff1f5',
  panel: '#ffffff',
  panelAlt: '#f2f4f7',
  hover: '#e6e9ef',
  border: '#dcdfe5',
  borderLight: '#c4c9d2',
  text: '#1d1d1f',
  textMuted: '#515154',
  textDim: '#535359',
  textStrong: '#000000',
  headingBg: '#006be6',
  headingInk: '#ffffff',
  headingEdge: '#4da3ff',
  accent: '#004ca8',
  accentDeep: '#003a82',
  accentRgb: '0,76,168',
  onAccent: '#ffffff',
  inkRgb: '29,29,31',
  shadowRgb: '15,23,36',
  colorScheme: 'light',
  gold: '#734b00',
  select: '#004ca8',
  success: '#136629',
  danger: '#a80011',
  onDanger: '#ffffff',
  tlTrack: '#f5f6f8',
  tlSidePanel: '#ffffff',
  trackVideo: '#35699e',
  trackAudioA1: '#16662b',
  trackAudioA2: '#09698c',
  trackCaption: '#713e96',
  trackVideoInk: '#ffffff',
  trackAudioInk: '#ffffff',
  trackCaptionInk: '#ffffff',
  clipVideo: '#3b6a94',
  clipAudio: '#2e755c',
  clipMg: '#8c4b65',
  clipText: '#583f78',
  clipInk: '#ffffff',
};

const CONSTRUCTIVISM_DARK: SkinTokens = {
  bg: '#080807',
  inset: '#10100e',
  panel: '#161614',
  panelAlt: '#21201c',
  hover: '#2c2b25',
  border: '#3e3b33',
  borderLight: '#6a6558',
  text: '#f2ece0',
  textMuted: '#cfc8b8',
  textDim: '#a19988',
  textStrong: '#ffffff',
  headingBg: '#c8281c',
  headingInk: '#ffffff',
  headingEdge: '#e04235',
  accent: '#ff6b5c',
  accentDeep: '#c8281c',
  accentRgb: '255,107,92',
  onAccent: '#140504',
  inkRgb: '242,236,224',
  shadowRgb: '0,0,0',
  colorScheme: 'dark',
  gold: '#d49a2a',
  select: '#ff6b5c',
  success: '#52b78f',
  danger: '#ff7588',
  onDanger: '#180408',
  tlTrack: '#121210',
  tlSidePanel: '#181815',
  trackVideo: '#35699e',
  trackAudioA1: '#c88d22',
  trackAudioA2: '#55b592',
  trackCaption: '#c8281c',
  trackVideoInk: '#ffffff',
  trackAudioInk: '#141008',
  trackCaptionInk: '#ffffff',
  clipVideo: '#204664',
  clipAudio: '#245745',
  clipMg: '#8d5b0c',
  clipText: '#b8251a',
  clipInk: '#ffffff',
};

const CONSTRUCTIVISM_LIGHT: SkinTokens = {
  bg: '#e5dcc8',
  inset: '#ece4d2',
  panel: '#f5efe1',
  panelAlt: '#e9e0ce',
  hover: '#dfd3bc',
  border: '#141412',
  borderLight: '#3a3730',
  text: '#141412',
  textMuted: '#3a3730',
  textDim: '#524d43',
  textStrong: '#0a0a08',
  headingBg: '#c8281c',
  headingInk: '#ffffff',
  headingEdge: '#141412',
  accent: '#9e1b11',
  accentDeep: '#7d130b',
  accentRgb: '158,27,17',
  onAccent: '#ffffff',
  inkRgb: '20,20,18',
  shadowRgb: '10,10,8',
  colorScheme: 'light',
  gold: '#6b4300',
  select: '#9e1b11',
  success: '#19543e',
  danger: '#99112e',
  onDanger: '#ffffff',
  tlTrack: '#efe8d8',
  tlSidePanel: '#e8dfcc',
  trackVideo: '#204664',
  trackAudioA1: '#8f5e0c',
  trackAudioA2: '#245745',
  trackCaption: '#c8281c',
  trackVideoInk: '#ffffff',
  trackAudioInk: '#ffffff',
  trackCaptionInk: '#ffffff',
  clipVideo: '#204664',
  clipAudio: '#245745',
  clipMg: '#8d5b0c',
  clipText: '#b8251a',
  clipInk: '#ffffff',
};

const STUDIO_DARK: SkinTokens = {
  bg: '#0d0e11',
  inset: '#111216',
  panel: '#16171c',
  panelAlt: '#1e2027',
  hover: '#282b34',
  border: '#292b33',
  borderLight: '#3b3e4a',
  text: '#f4f4f2',
  textMuted: '#b5b8c2',
  textDim: '#9fa3ae',
  textStrong: '#ffffff',
  headingBg: '#f4f4f2',
  headingInk: '#111215',
  headingEdge: '#ffffff',
  accent: '#f4f4f2',
  accentDeep: '#dcdce2',
  accentRgb: '244,244,242',
  onAccent: '#111215',
  inkRgb: '244,244,242',
  shadowRgb: '0,0,0',
  colorScheme: 'dark',
  gold: '#ffe066',
  select: '#f4f4f2',
  success: '#4cd48c',
  danger: '#ff7070',
  onDanger: '#180406',
  tlTrack: '#111216',
  tlSidePanel: '#16171c',
  trackVideo: '#93a8c4',
  trackAudioA1: '#78ba9c',
  trackAudioA2: '#c9b882',
  trackCaption: '#b49cc9',
  trackVideoInk: '#0d1117',
  trackAudioInk: '#091711',
  trackCaptionInk: '#130d19',
  clipVideo: '#283444',
  clipAudio: '#213b31',
  clipMg: '#443a24',
  clipText: '#362f44',
  clipInk: '#ffffff',
};

const STUDIO_LIGHT: SkinTokens = {
  bg: '#e3e6ec',
  inset: '#eceff4',
  panel: '#f8f9fc',
  panelAlt: '#eef0f5',
  hover: '#e4e7ef',
  border: '#d5d9e2',
  borderLight: '#bcc2cf',
  text: '#141518',
  textMuted: '#4c515c',
  textDim: '#555b68',
  textStrong: '#0b0c0e',
  headingBg: '#141518',
  headingInk: '#ffffff',
  headingEdge: '#2e313a',
  accent: '#141518',
  accentDeep: '#2c2f36',
  accentRgb: '20,21,24',
  onAccent: '#ffffff',
  inkRgb: '20,21,24',
  shadowRgb: '15,20,34',
  colorScheme: 'light',
  gold: '#7a5a00',
  select: '#141518',
  success: '#15663a',
  danger: '#a61c24',
  onDanger: '#ffffff',
  tlTrack: '#eef0f5',
  tlSidePanel: '#f8f9fc',
  trackVideo: '#3b526b',
  trackAudioA1: '#265c45',
  trackAudioA2: '#6b5930',
  trackCaption: '#5a446e',
  trackVideoInk: '#ffffff',
  trackAudioInk: '#ffffff',
  trackCaptionInk: '#ffffff',
  clipVideo: '#3a4c61',
  clipAudio: '#2c5746',
  clipMg: '#63502b',
  clipText: '#4d4061',
  clipInk: '#ffffff',
};

const MINIMALISM_DARK: SkinTokens = {
  bg: '#0e0e0d',
  inset: '#1a1a18',
  panel: '#151514',
  panelAlt: '#1e1e1b',
  hover: '#272723',
  border: '#2a2a26',
  borderLight: '#3d3d37',
  text: '#ecece7',
  textMuted: '#b6b6ae',
  textDim: '#96968e',
  textStrong: '#ffffff',
  headingBg: '#ecece7',
  headingInk: '#141413',
  headingEdge: '#ff6e38',
  accent: '#ff6e38',
  accentDeep: '#d44812',
  accentRgb: '255,110,56',
  onAccent: '#141413',
  inkRgb: '236,236,231',
  shadowRgb: '0,0,0',
  colorScheme: 'dark',
  gold: '#e0a038',
  select: '#ff6e38',
  success: '#5bb883',
  danger: '#ff6b72',
  onDanger: '#160406',
  tlTrack: '#121211',
  tlSidePanel: '#151514',
  trackVideo: '#7b8794',
  trackAudioA1: '#658a76',
  trackAudioA2: '#8f8470',
  trackCaption: '#9b7b8c',
  trackVideoInk: '#111316',
  trackAudioInk: '#0e1712',
  trackCaptionInk: '#161013',
  clipVideo: '#2f353d',
  clipAudio: '#293830',
  clipMg: '#42352f',
  clipText: '#3a3340',
  clipInk: '#ffffff',
};

const MINIMALISM_LIGHT: SkinTokens = {
  bg: '#f1f1ec',
  inset: '#e9e9e3',
  panel: '#fafafa',
  panelAlt: '#f1f1ec',
  hover: '#e5e5de',
  border: '#dcdcd4',
  borderLight: '#c4c4bc',
  text: '#181816',
  textMuted: '#4e4e4a',
  textDim: '#5b5b55',
  textStrong: '#0d0d0c',
  headingBg: '#181816',
  headingInk: '#fafafa',
  headingEdge: '#d9480f',
  accent: '#a63205',
  accentDeep: '#872703',
  accentRgb: '166,50,5',
  onAccent: '#ffffff',
  inkRgb: '24,24,22',
  shadowRgb: '20,20,18',
  colorScheme: 'light',
  gold: '#7a2b09',
  select: '#a63205',
  success: '#19613a',
  danger: '#a31616',
  onDanger: '#ffffff',
  tlTrack: '#f5f5f1',
  tlSidePanel: '#fafafa',
  trackVideo: '#5a6470',
  trackAudioA1: '#4e6b5c',
  trackAudioA2: '#7a6c55',
  trackCaption: '#7d5868',
  trackVideoInk: '#ffffff',
  trackAudioInk: '#ffffff',
  trackCaptionInk: '#ffffff',
  clipVideo: '#525c68',
  clipAudio: '#486355',
  clipMg: '#755c52',
  clipText: '#55485e',
  clipInk: '#ffffff',
};

const PRISM_DARK: SkinTokens = {
  bg: '#0b0f17',
  inset: '#1d2638',
  panel: '#151c28',
  panelAlt: '#243045',
  hover: '#2d3b54',
  border: '#2c374b',
  borderLight: '#41506b',
  text: '#edf2fb',
  textMuted: '#b4c2d9',
  textDim: '#9aaac4',
  textStrong: '#ffffff',
  headingBg: '#1a6ae5',
  headingInk: '#ffffff',
  headingEdge: '#5ea9ff',
  accent: '#5ea9ff',
  accentDeep: '#1458c7',
  accentRgb: '94,169,255',
  onAccent: '#061830',
  inkRgb: '237,242,251',
  shadowRgb: '0,0,0',
  colorScheme: 'dark',
  gold: '#eab308',
  select: '#5ea9ff',
  success: '#34d399',
  danger: '#fb7185',
  onDanger: '#1f050a',
  tlTrack: '#101622',
  tlSidePanel: '#151c28',
  trackVideo: '#60a5fa',
  trackAudioA1: '#4ade80',
  trackAudioA2: '#38bdf8',
  trackCaption: '#c084fc',
  trackVideoInk: '#091526',
  trackAudioInk: '#052110',
  trackCaptionInk: '#1b0929',
  clipVideo: '#244b78',
  clipAudio: '#1f5446',
  clipMg: '#3a4a7a',
  clipText: '#4c3b75',
  clipInk: '#ffffff',
};

const PRISM_LIGHT: SkinTokens = {
  bg: '#e8eef6',
  inset: '#eef3fa',
  panel: '#ffffff',
  panelAlt: '#e3ebf7',
  hover: '#d6e2f4',
  border: '#d3ddec',
  borderLight: '#b8c7de',
  text: '#101828',
  textMuted: '#435166',
  textDim: '#516078',
  textStrong: '#060b14',
  headingBg: '#125cd4',
  headingInk: '#ffffff',
  headingEdge: '#4d94ff',
  accent: '#125cd4',
  accentDeep: '#0d4cb5',
  accentRgb: '18,92,212',
  onAccent: '#ffffff',
  inkRgb: '16,24,40',
  shadowRgb: '15,28,56',
  colorScheme: 'light',
  gold: '#855000',
  select: '#125cd4',
  success: '#12733e',
  danger: '#c21b30',
  onDanger: '#ffffff',
  tlTrack: '#f2f6fc',
  tlSidePanel: '#ffffff',
  trackVideo: '#1d5bbf',
  trackAudioA1: '#15733b',
  trackAudioA2: '#0b6d8f',
  trackCaption: '#6d3ba6',
  trackVideoInk: '#ffffff',
  trackAudioInk: '#ffffff',
  trackCaptionInk: '#ffffff',
  clipVideo: '#33629e',
  clipAudio: '#266e51',
  clipMg: '#485a8c',
  clipText: '#563d7a',
  clipInk: '#ffffff',
};

const TOKEN_MATRIX: Record<SkinFamily, Record<ResolvedSkinMode, SkinTokens>> = {
  'liquid-glass': {
    dark: LIQUID_GLASS_DARK,
    light: LIQUID_GLASS_LIGHT,
  },
  constructivism: {
    dark: CONSTRUCTIVISM_DARK,
    light: CONSTRUCTIVISM_LIGHT,
  },
  studio: {
    dark: STUDIO_DARK,
    light: STUDIO_LIGHT,
  },
  minimalism: {
    dark: MINIMALISM_DARK,
    light: MINIMALISM_LIGHT,
  },
  prism: {
    dark: PRISM_DARK,
    light: PRISM_LIGHT,
  },
};

const SKIN_STORAGE_KEY = 'cc.skin';
const MODE_PREF_STORAGE_KEY = 'cc.skin.modePref';
const DEFAULT_FAMILY: SkinFamily = 'prism';
const DEFAULT_MODE_PREF: SkinModePref = 'dark';

export interface SkinSnapshot {
  family: SkinFamily;
  modePref: SkinModePref;
  resolvedMode: ResolvedSkinMode;
}

const listeners = new Set<() => void>();
let systemListenerBound = false;

function readStorage(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
    }
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

function normalizeFamily(raw: string | null | undefined): SkinFamily {
  if (!raw) return DEFAULT_FAMILY;
  if (raw === 'liquid-glass' || raw.startsWith('liquid-glass-')) return 'liquid-glass';
  if (raw === 'constructivism' || raw.startsWith('constructivism-') || raw === 'constructivist') {
    return 'constructivism';
  }
  if (raw === 'studio' || raw.startsWith('studio-')) return 'studio';
  if (raw === 'minimalism' || raw.startsWith('minimalism-')) return 'minimalism';
  if (raw === 'prism' || raw.startsWith('prism-') || raw === 'flclash' || raw === 'card') return 'prism';
  return DEFAULT_FAMILY;
}

function normalizeModePref(raw: string | null | undefined): SkinModePref {
  if (raw === 'system' || raw === 'dark' || raw === 'light') return raw;
  return DEFAULT_MODE_PREF;
}

function querySystemMode(): ResolvedSkinMode {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
  } catch {
    // matchMedia may be unavailable.
  }
  return 'dark';
}

function resolveMode(pref: SkinModePref): ResolvedSkinMode {
  return pref === 'system' ? querySystemMode() : pref;
}

let currentSnapshot: SkinSnapshot = {
  family: normalizeFamily(readStorage(SKIN_STORAGE_KEY)),
  modePref: normalizeModePref(readStorage(MODE_PREF_STORAGE_KEY)),
  resolvedMode: resolveMode(normalizeModePref(readStorage(MODE_PREF_STORAGE_KEY))),
};

function applyDomAttributes(snap: SkinSnapshot): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-skin', snap.family);
  root.setAttribute('data-theme', snap.resolvedMode);
  root.setAttribute('data-skin-mode-pref', snap.modePref);
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function updateSnapshot(family: SkinFamily, modePref: SkinModePref): void {
  const resolvedMode = resolveMode(modePref);
  const changed =
    currentSnapshot.family !== family ||
    currentSnapshot.modePref !== modePref ||
    currentSnapshot.resolvedMode !== resolvedMode;
  currentSnapshot = { family, modePref, resolvedMode };
  applyDomAttributes(currentSnapshot);
  if (changed) {
    emitChange();
  }
}

export function getSkinTokens(family: SkinFamily, mode: ResolvedSkinMode): SkinTokens {
  return TOKEN_MATRIX[family][mode];
}

export function hasExplicitSkinPref(): boolean {
  return readStorage(SKIN_STORAGE_KEY) !== null || readStorage(MODE_PREF_STORAGE_KEY) !== null;
}

export function initSkins(): void {
  const savedFamily = normalizeFamily(readStorage(SKIN_STORAGE_KEY));
  const savedModePref = normalizeModePref(readStorage(MODE_PREF_STORAGE_KEY));
  updateSnapshot(savedFamily, savedModePref);

  if (!systemListenerBound && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    systemListenerBound = true;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const handleSystemChange = () => {
      if (currentSnapshot.modePref === 'system') {
        updateSnapshot(currentSnapshot.family, 'system');
      }
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleSystemChange);
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(handleSystemChange);
    }
  }
}

export function getSkinFamily(): SkinFamily {
  return currentSnapshot.family;
}

export function setSkinFamily(family: SkinFamily): void {
  const normalized = normalizeFamily(family);
  writeStorage(SKIN_STORAGE_KEY, normalized);
  updateSnapshot(normalized, currentSnapshot.modePref);
}

export function getSkinModePref(): SkinModePref {
  return currentSnapshot.modePref;
}

export function setSkinModePref(pref: SkinModePref): void {
  const normalized = normalizeModePref(pref);
  writeStorage(MODE_PREF_STORAGE_KEY, normalized);
  updateSnapshot(currentSnapshot.family, normalized);
}

export function getResolvedSkinMode(): ResolvedSkinMode {
  return currentSnapshot.resolvedMode;
}

function subscribeSkin(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSkinSnapshot(): SkinSnapshot {
  return currentSnapshot;
}

export function useSkin(): {
  family: SkinFamily;
  modePref: SkinModePref;
  resolvedMode: ResolvedSkinMode;
  setFamily: (f: SkinFamily) => void;
  setModePref: (m: SkinModePref) => void;
} {
  const snap = useSyncExternalStore(subscribeSkin, getSkinSnapshot, getSkinSnapshot);
  return {
    family: snap.family,
    modePref: snap.modePref,
    resolvedMode: snap.resolvedMode,
    setFamily: setSkinFamily,
    setModePref: setSkinModePref,
  };
}
