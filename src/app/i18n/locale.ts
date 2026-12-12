import { useCallback, useSyncExternalStore } from 'react';

export type Locale = 'zh' | 'en';

const STORAGE_KEY = 'cc.locale';
const listeners = new Set<() => void>();

function readStoredLocale(): Locale {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (raw === 'en' || raw === 'zh') return raw;
  } catch {
    // Storage may be unavailable in restricted environments
  }
  return 'zh';
}

let currentLocale: Locale = readStoredLocale();

function applyDocumentLang(locale: Locale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
  }
}

export function hasExplicitLocalePref(): boolean {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    return raw === 'en' || raw === 'zh';
  } catch {
    return false;
  }
}

export function initLocale(): void {
  const next = readStoredLocale();
  const changed = next !== currentLocale;
  currentLocale = next;
  applyDocumentLang(currentLocale);
  if (changed) {
    for (const fn of listeners) fn();
  }
}

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(locale: Locale): void {
  const normalized: Locale = locale === 'en' ? 'en' : 'zh';
  const changed = normalized !== currentLocale;
  currentLocale = normalized;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, normalized);
    }
  } catch {
    // Ignore storage write failures
  }
  applyDocumentLang(normalized);
  if (changed) {
    for (const fn of listeners) fn();
  }
}

export function subscribeLocale(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function formatMessage(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in params ? String(params[key]) : match,
  );
}

export function tt(
  zh: string,
  en: string,
  params?: Record<string, string | number>,
): string {
  const template = currentLocale === 'en' ? en : zh;
  return formatMessage(template, params);
}

export function useT(): {
  locale: Locale;
  setLocale: (l: Locale) => void;
  tt: (zh: string, en: string, params?: Record<string, string | number>) => string;
} {
  const locale = useSyncExternalStore(subscribeLocale, getLocale, () => 'zh' as Locale);
  const translate = useCallback(
    (zh: string, en: string, params?: Record<string, string | number>) =>
      formatMessage(locale === 'en' ? en : zh, params),
    [locale],
  );
  return { locale, setLocale, tt: translate };
}

applyDocumentLang(currentLocale);
