import { SHORTCUT_ACTIONS, type ShortcutActionId } from './catalog';

export interface ParsedChord {
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export interface ShortcutConflict {
  combo: string;
  signature: string;
  actionIds: ShortcutActionId[];
}

const CODE_KEY_FALLBACK: Readonly<Record<string, string>> = {
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Backquote: '`',
  Equal: '=',
  Minus: '-',
  Space: 'space',
  Home: 'home',
  End: 'end',
  Delete: 'delete',
  Backspace: 'backspace',
  Enter: 'enter',
  Tab: 'tab',
  ArrowLeft: 'arrowleft',
  ArrowRight: 'arrowright',
  ArrowUp: 'arrowup',
  ArrowDown: 'arrowdown',
};

const DISPLAY_KEY_MAP: Readonly<Record<string, string>> = {
  space: 'Space',
  arrowleft: '←',
  arrowright: '→',
  arrowup: '↑',
  arrowdown: '↓',
  home: 'Home',
  end: 'End',
  delete: 'Delete',
  backspace: 'Backspace',
  enter: 'Enter',
  tab: 'Tab',
};

const CANONICAL_KEY_MAP: Readonly<Record<string, string>> = {
  space: 'Space',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  home: 'Home',
  end: 'End',
  delete: 'Delete',
  backspace: 'Backspace',
  enter: 'Enter',
  tab: 'Tab',
};

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const uaPlatform = nav.userAgentData?.platform;
  if (typeof uaPlatform === 'string' && uaPlatform) {
    return /mac|iphone|ipad/i.test(uaPlatform);
  }
  return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
}

const NON_TEXT_INPUT_TYPES = new Set([
  'range',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'color',
  'file',
  'image',
]);

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    type?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT') {
    const inputType = typeof el.type === 'string' ? el.type.toLowerCase() : 'text';
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  try {
    return Boolean(el.closest?.('[contenteditable]:not([contenteditable="false"])'));
  } catch {
    return false;
  }
}

export function normalizeShortcutKey(key: string): string {
  if (key === ' ') return 'space';
  const k = key.trim().toLowerCase();
  if (k === 'space' || k === 'spacebar') return 'space';
  if (k === 'escape' || k === 'esc') return 'escape';
  if (k === 'backspace') return 'backspace';
  if (k === 'delete' || k === 'del') return 'delete';
  if (k === 'enter' || k === 'return') return 'enter';
  if (k === 'tab') return 'tab';
  if (k === 'home') return 'home';
  if (k === 'end') return 'end';
  if (k === '←' || k === 'left' || k === 'arrowleft') return 'arrowleft';
  if (k === '→' || k === 'right' || k === 'arrowright') return 'arrowright';
  if (k === '↑' || k === 'up' || k === 'arrowup') return 'arrowup';
  if (k === '↓' || k === 'down' || k === 'arrowdown') return 'arrowdown';
  if (k === '=' || k === 'equal') return '=';
  if (k === '+' || k === 'add') return '+';
  if (k === '-' || k === 'minus' || k === 'subtract') return '-';
  if (k === '`' || k === 'backquote' || k === '·') return '`';
  if (k === '/' || k === 'slash') return '/';
  if (k === '\\' || k === 'backslash') return '\\';
  if (k === '【' || k === '{') return '[';
  if (k === '】' || k === '}') return ']';
  if (k === '，') return ',';
  if (k === '。') return '.';
  return k;
}

function codeToShortcutKey(code: string): string | undefined {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return CODE_KEY_FALLBACK[code];
}

export function eventShortcutKey(
  e: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'> & { code?: string },
): string {
  const normalized = normalizeShortcutKey(e.key || '');
  const code = e.code ?? '';
  const hasModifier = e.altKey || e.ctrlKey || e.metaKey;

  if (normalized === 'process' || normalized === 'unidentified' || !normalized) {
    return codeToShortcutKey(code) ?? normalized;
  }
  if (!hasModifier && CODE_KEY_FALLBACK[code] && !/^[a-z0-9`\-=[\]\\;',./ ]$/i.test(e.key)) {
    return CODE_KEY_FALLBACK[code]!;
  }
  if (
    hasModifier &&
    !/^[a-z0-9`\-=[\]\\;',./]$/.test(normalized) &&
    !normalized.startsWith('arrow') &&
    !(normalized in CANONICAL_KEY_MAP)
  ) {
    return codeToShortcutKey(code) ?? normalized;
  }
  return normalized;
}

export function parseChord(raw: string): ParsedChord | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Support trailing '+' key like "Mod++" or "+"
  const tokens: string[] = [];
  let buf = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '+') {
      if (buf.trim()) {
        tokens.push(buf.trim());
        buf = '';
      } else if (i === trimmed.length - 1 || trimmed.slice(i + 1).trim() === '') {
        tokens.push('+');
        break;
      }
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) tokens.push(buf.trim());
  if (!tokens.length) return null;

  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = '';

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === 'mod' || low === 'cmd' || low === 'command' || low === 'meta' || low === '⌘') {
      mod = true;
    } else if (low === 'ctrl' || low === 'control') {
      ctrl = true;
    } else if (low === 'alt' || low === 'option' || low === '⌥') {
      alt = true;
    } else if (low === 'shift' || low === '⇧') {
      shift = true;
    } else {
      key = normalizeShortcutKey(tok);
    }
  }

  if (!key) return null;
  return { mod, ctrl, alt, shift, key };
}

export function parseBindingAlts(combo: string): ParsedChord[] {
  const trimmed = combo.trim();
  if (!trimmed) return [];
  if (trimmed === '/') {
    const slash = parseChord('/');
    return slash ? [slash] : [];
  }
  return trimmed
    .split(/\s+\/\s+/)
    .map((part) => parseChord(part))
    .filter((c): c is ParsedChord => c !== null);
}

export function chordSignature(chord: ParsedChord): string {
  return `${chord.mod ? 'M' : ''}${chord.ctrl ? 'C' : ''}${chord.alt ? 'A' : ''}${chord.shift ? 'S' : ''}:${chord.key}`;
}

export function formatShortcutForDisplay(combo: string, isMac?: boolean): string {
  const trimmed = combo.trim();
  if (!trimmed) return '';
  const mac = isMac ?? isMacPlatform();
  const alts = parseBindingAlts(trimmed);
  if (!alts.length) {
    return trimmed.replace(/\bMod\b/gi, mac ? '⌘' : 'Ctrl');
  }
  return alts
    .map((chord) => {
      const parts: string[] = [];
      if (chord.mod) parts.push(mac ? '⌘' : 'Ctrl');
      if (chord.ctrl) parts.push('Ctrl');
      if (chord.alt) parts.push(mac ? '⌥' : 'Alt');
      if (chord.shift) parts.push('Shift');
      const keyLabel =
        DISPLAY_KEY_MAP[chord.key] ??
        (chord.key.length === 1 ? chord.key.toUpperCase() : chord.key);
      parts.push(keyLabel);
      return parts.join(' + ');
    })
    .join(' / ');
}

export function comboFromKeyboardEvent(
  e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & { code?: string },
  isMac?: boolean,
): string | null {
  const key = eventShortcutKey(e);
  if (
    !key ||
    key === 'shift' ||
    key === 'control' ||
    key === 'alt' ||
    key === 'meta' ||
    key === 'escape' ||
    key === 'unidentified' ||
    key === 'process'
  ) {
    return null;
  }
  const mac = isMac ?? isMacPlatform();
  const parts: string[] = [];
  if (mac ? e.metaKey : e.ctrlKey) parts.push('Mod');
  if (mac && e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  const keyToken =
    CANONICAL_KEY_MAP[key] ?? (key.length === 1 ? key.toUpperCase() : key);
  parts.push(keyToken);
  return parts.join('+');
}

function matchChord(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  chord: ParsedChord,
  key: string,
  codeFallback: string | undefined,
  isMac: boolean,
): boolean {
  if (chord.key !== key && (!codeFallback || chord.key !== codeFallback)) {
    return false;
  }
  const hasMod = isMac ? e.metaKey : e.ctrlKey;
  if (chord.mod !== hasMod) return false;
  if (chord.ctrl) {
    if (!e.ctrlKey) return false;
  } else if (isMac && e.ctrlKey) {
    return false;
  } else if (!isMac && e.metaKey) {
    return false;
  }
  if (!chord.mod && !chord.ctrl) {
    if (isMac && e.metaKey) return false;
    if (!isMac && e.ctrlKey) return false;
  }
  if (chord.alt !== e.altKey) return false;
  if (chord.shift !== e.shiftKey) return false;
  return true;
}

function chordScore(chord: ParsedChord): number {
  let score = 0;
  if (chord.mod) score += 4;
  if (chord.ctrl) score += 3;
  if (chord.alt) score += 2;
  if (chord.shift) score += 2;
  return score;
}

export function matchShortcutEvent(
  e: KeyboardEvent,
  keymap: Partial<Record<ShortcutActionId, string>>,
  options?: { isMac?: boolean },
): ShortcutActionId | null {
  if (e.isComposing || e.keyCode === 229) return null;
  if (isEditableTarget(e.target)) return null;

  const key = eventShortcutKey(e);
  if (!key || key === 'shift' || key === 'control' || key === 'alt' || key === 'meta') {
    return null;
  }

  const isMac = options?.isMac ?? isMacPlatform();
  const codeFallback =
    !e.altKey && !e.ctrlKey && !e.metaKey ? CODE_KEY_FALLBACK[e.code ?? ''] : undefined;

  const hasTextSelection =
    typeof window !== 'undefined' && Boolean(window.getSelection?.()?.toString().trim());

  const matches: Array<{ id: ShortcutActionId; score: number }> = [];
  const occupiedSignatures = new Set<string>();

  for (const action of SHORTCUT_ACTIONS) {
    const binding = keymap[action.id];
    if (!binding) continue;
    const alts = parseBindingAlts(binding);
    for (const chord of alts) {
      occupiedSignatures.add(chordSignature(chord));
      if (action.id === 'copy' && hasTextSelection) continue;
      if (matchChord(e, chord, key, codeFallback, isMac)) {
        matches.push({ id: action.id, score: chordScore(chord) });
      }
    }
  }

  if (matches.length > 0) {
    matches.sort((a, b) => b.score - a.score);
    return matches[0]!.id;
  }

  // Secondary convenience aliases when default bindings are active and secondary keys are unbound
  const tryAlias = (
    actionId: ShortcutActionId,
    expectedBindingSigs: string[],
    aliasCombo: string,
  ): ShortcutActionId | null => {
    const binding = keymap[actionId];
    if (!binding) return null;
    const activeSigs = parseBindingAlts(binding).map(chordSignature);
    if (!activeSigs.some((sig) => expectedBindingSigs.includes(sig))) return null;
    const aliasChord = parseChord(aliasCombo);
    if (!aliasChord) return null;
    if (occupiedSignatures.has(chordSignature(aliasChord))) return null;
    return matchChord(e, aliasChord, key, codeFallback, isMac) ? actionId : null;
  };

  return (
    tryAlias('redo', ['MS:z'], 'Mod+Y') ??
    tryAlias('delete', [':delete'], 'Backspace') ??
    tryAlias('zoomIn', ['M:='], 'Mod++') ??
    tryAlias('zoomFit', [':\\'], 'Shift+Z') ??
    tryAlias('zoomFit', ['S:z'], '\\') ??
    tryAlias('pasteAttributes', ['MA:v'], 'Mod+Shift+V') ??
    null
  );
}

export function findShortcutConflicts(
  keymap: Partial<Record<ShortcutActionId, string>>,
): ShortcutConflict[] {
  const bySignature = new Map<string, { combo: string; actionIds: ShortcutActionId[] }>();

  for (const action of SHORTCUT_ACTIONS) {
    const raw = keymap[action.id];
    if (!raw || !raw.trim()) continue;
    const chords = parseBindingAlts(raw);
    for (const chord of chords) {
      const sig = chordSignature(chord);
      const entry = bySignature.get(sig);
      if (!entry) {
        bySignature.set(sig, { combo: raw.trim(), actionIds: [action.id] });
      } else if (!entry.actionIds.includes(action.id)) {
        entry.actionIds.push(action.id);
      }
    }
  }

  const conflicts: ShortcutConflict[] = [];
  for (const [signature, entry] of bySignature.entries()) {
    if (entry.actionIds.length >= 2) {
      conflicts.push({
        combo: entry.combo,
        signature,
        actionIds: entry.actionIds,
      });
    }
  }
  return conflicts;
}
