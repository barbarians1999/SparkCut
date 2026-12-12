import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  JIANYING_KEYMAP,
  PREMIERE_KEYMAP,
  SHORTCUT_ACTIONS,
  type ShortcutActionId,
  type ShortcutPreset,
} from './catalog';
import { findShortcutConflicts, type ShortcutConflict } from './match';

export type BuiltinShortcutPreset = 'jianying' | 'premiere';
export type Keymap = Record<ShortcutActionId, string>;

const LS_PRESET_KEY = 'cc.shortcuts.preset';
const LS_CUSTOM_KEY = 'cc.shortcuts.custom';
const LS_CUSTOM_BASE_KEY = 'cc.shortcuts.customBase';

const ACTION_ID_SET = new Set<string>(SHORTCUT_ACTIONS.map((a) => a.id));

function cloneKeymap(source: Readonly<Keymap>): Keymap {
  return { ...source };
}

export function getPresetKeymap(preset: BuiltinShortcutPreset): Keymap {
  return cloneKeymap(preset === 'premiere' ? PREMIERE_KEYMAP : JIANYING_KEYMAP);
}

function readCustomBaseFromStorage(): BuiltinShortcutPreset {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LS_CUSTOM_BASE_KEY) : null;
    if (raw === 'premiere' || raw === 'jianying') return raw;
  } catch {
    // Storage unavailable
  }
  return 'jianying';
}

function writeCustomBaseToStorage(base: BuiltinShortcutPreset): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LS_CUSTOM_BASE_KEY, base);
    }
  } catch {
    // Storage unavailable
  }
}

function sanitizeKeymapInput(
  raw: unknown,
  fallbackBase: BuiltinShortcutPreset,
): Keymap {
  const merged = getPresetKeymap(fallbackBase);
  if (!raw || typeof raw !== 'object') return merged;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (ACTION_ID_SET.has(k) && typeof v === 'string' && v.trim()) {
      merged[k as ShortcutActionId] = v.trim();
    }
  }
  return merged;
}

function readCustomFromStorage(fallbackBase: BuiltinShortcutPreset): {
  keymap: Keymap;
  hasStored: boolean;
} {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LS_CUSTOM_KEY) : null;
    if (!raw) return { keymap: getPresetKeymap(fallbackBase), hasStored: false };
    const parsed = JSON.parse(raw) as unknown;
    return {
      keymap: sanitizeKeymapInput(parsed, fallbackBase),
      hasStored: Boolean(parsed && typeof parsed === 'object'),
    };
  } catch {
    return { keymap: getPresetKeymap(fallbackBase), hasStored: false };
  }
}

function writeCustomToStorage(keymap: Keymap): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LS_CUSTOM_KEY, JSON.stringify(keymap));
    }
  } catch {
    // Storage unavailable
  }
}

function readPresetFromStorage(hasStoredCustom: boolean): ShortcutPreset {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LS_PRESET_KEY) : null;
    if (raw === 'jianying' || raw === 'premiere' || raw === 'custom') return raw;
  } catch {
    // Storage unavailable
  }
  return hasStoredCustom ? 'custom' : 'jianying';
}

function writePresetToStorage(preset: ShortcutPreset): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LS_PRESET_KEY, preset);
    }
  } catch {
    // Storage unavailable
  }
}

let customBaseState: BuiltinShortcutPreset = readCustomBaseFromStorage();
const initialCustom = readCustomFromStorage(customBaseState);
let customKeymapState: Keymap = initialCustom.keymap;
let hasCustomInitialized = initialCustom.hasStored;
let activePresetState: ShortcutPreset = readPresetFromStorage(initialCustom.hasStored);

interface ShortcutsSnapshot {
  preset: ShortcutPreset;
  customBase: BuiltinShortcutPreset;
  keymap: Keymap;
  customKeymap: Keymap;
}

let snapshotCache: ShortcutsSnapshot | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  snapshotCache = null;
  for (const fn of listeners) fn();
}

function buildSnapshot(): ShortcutsSnapshot {
  if (!snapshotCache) {
    const customCopy = cloneKeymap(customKeymapState);
    const effective =
      activePresetState === 'custom'
        ? customCopy
        : getPresetKeymap(activePresetState);
    snapshotCache = {
      preset: activePresetState,
      customBase: customBaseState,
      keymap: effective,
      customKeymap: customCopy,
    };
  }
  return snapshotCache;
}

export function subscribeShortcuts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getShortcutPreset(): ShortcutPreset {
  return activePresetState;
}

export function getCustomBasePreset(): BuiltinShortcutPreset {
  return customBaseState;
}

export function setShortcutPreset(preset: ShortcutPreset): void {
  if (activePresetState === preset) return;
  if (preset === 'custom' && activePresetState !== 'custom' && !hasCustomInitialized) {
    customBaseState = activePresetState;
    customKeymapState = getPresetKeymap(customBaseState);
    hasCustomInitialized = true;
    writeCustomBaseToStorage(customBaseState);
    writeCustomToStorage(customKeymapState);
  }
  activePresetState = preset;
  writePresetToStorage(activePresetState);
  notify();
}

export function setCustomBasePreset(base: BuiltinShortcutPreset): void {
  if (customBaseState === base && hasCustomInitialized) return;
  customBaseState = base;
  customKeymapState = getPresetKeymap(base);
  hasCustomInitialized = true;
  writeCustomBaseToStorage(customBaseState);
  writeCustomToStorage(customKeymapState);
  notify();
}

export function getCustomKeymap(): Keymap {
  return cloneKeymap(customKeymapState);
}

export function setCustomKeymap(next: Partial<Record<ShortcutActionId, string>>): void {
  customKeymapState = sanitizeKeymapInput(next, customBaseState);
  hasCustomInitialized = true;
  writeCustomToStorage(customKeymapState);
  if (activePresetState !== 'custom') {
    activePresetState = 'custom';
    writePresetToStorage('custom');
  }
  notify();
}

export function updateCustomBinding(actionId: ShortcutActionId, combo: string): void {
  const trimmed = combo.trim();
  if (!trimmed || !ACTION_ID_SET.has(actionId)) return;
  if (activePresetState !== 'custom') {
    const prevBase = activePresetState;
    if (!hasCustomInitialized || customBaseState !== prevBase) {
      customBaseState = prevBase;
      customKeymapState = getPresetKeymap(prevBase);
      writeCustomBaseToStorage(customBaseState);
    }
    activePresetState = 'custom';
    writePresetToStorage('custom');
  }
  customKeymapState = {
    ...customKeymapState,
    [actionId]: trimmed,
  };
  hasCustomInitialized = true;
  writeCustomToStorage(customKeymapState);
  notify();
}

export function resetCustomBinding(actionId: ShortcutActionId): void {
  if (!ACTION_ID_SET.has(actionId)) return;
  const baseKeymap = getPresetKeymap(customBaseState);
  if (customKeymapState[actionId] === baseKeymap[actionId]) return;
  customKeymapState = {
    ...customKeymapState,
    [actionId]: baseKeymap[actionId],
  };
  hasCustomInitialized = true;
  writeCustomToStorage(customKeymapState);
  notify();
}

export function resetAllCustomBindings(basePreset?: BuiltinShortcutPreset): void {
  const targetBase = basePreset ?? customBaseState;
  customBaseState = targetBase;
  customKeymapState = getPresetKeymap(targetBase);
  hasCustomInitialized = true;
  writeCustomBaseToStorage(customBaseState);
  writeCustomToStorage(customKeymapState);
  notify();
}

export function getEffectiveKeymap(): Keymap {
  return cloneKeymap(buildSnapshot().keymap);
}

export function isCustomBindingModified(actionId: ShortcutActionId): boolean {
  const base = getPresetKeymap(customBaseState);
  return customKeymapState[actionId] !== base[actionId];
}

export interface UseShortcutsReturn {
  preset: ShortcutPreset;
  customBase: BuiltinShortcutPreset;
  keymap: Keymap;
  customKeymap: Keymap;
  conflicts: ShortcutConflict[];
  setPreset: (preset: ShortcutPreset) => void;
  setCustomBase: (base: BuiltinShortcutPreset) => void;
  setCustomKeymap: (next: Partial<Record<ShortcutActionId, string>>) => void;
  updateBinding: (actionId: ShortcutActionId, combo: string) => void;
  resetBinding: (actionId: ShortcutActionId) => void;
  resetAll: (basePreset?: BuiltinShortcutPreset) => void;
  isModified: (actionId: ShortcutActionId) => boolean;
}

export function getDefaultShortcutCombo(
  actionId: ShortcutActionId,
  preset: BuiltinShortcutPreset = 'jianying',
): string {
  return getPresetKeymap(preset)[actionId];
}

export function useShortcuts(): UseShortcutsReturn {
  const snap = useSyncExternalStore(subscribeShortcuts, buildSnapshot, buildSnapshot);

  const conflicts = useMemo(() => findShortcutConflicts(snap.keymap), [snap.keymap]);

  const isModified = useCallback(
    (actionId: ShortcutActionId) => {
      if (snap.preset !== 'custom') return false;
      const base = snap.customBase === 'premiere' ? PREMIERE_KEYMAP : JIANYING_KEYMAP;
      return snap.customKeymap[actionId] !== base[actionId];
    },
    [snap.preset, snap.customBase, snap.customKeymap],
  );

  return {
    preset: snap.preset,
    customBase: snap.customBase,
    keymap: snap.keymap,
    customKeymap: snap.customKeymap,
    conflicts,
    setPreset: setShortcutPreset,
    setCustomBase: setCustomBasePreset,
    setCustomKeymap,
    updateBinding: updateCustomBinding,
    resetBinding: resetCustomBinding,
    resetAll: resetAllCustomBindings,
    isModified,
  };
}
