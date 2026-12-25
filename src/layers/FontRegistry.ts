// Shared FontRegistry for ZuorenJiandao 2.0 (Preview, Export, and CPU Fallback).
// Registers bundled fonts (assets/fonts/ & public/fonts/) via FontFace API in Chromium/Electron,
// manages cross-project imported fonts (/api/fonts/<id> in browser, filePath in Node),
// discovers OS system fonts via PlatformAdapter in Node/Electron, and provides deterministic
// Canvas2D font-family stacks with Chinese/English alias search, favorites, and recent history.

import type { ImportedFontRecord } from '../server/ImportedFontStore';

export type { ImportedFontRecord };

export const FONT_FAVORITES_STORAGE_KEY = 'cc.fonts.favorites';
export const FONT_RECENT_STORAGE_KEY = 'cc.fonts.recent';

export interface BundledFontSpec {
  family: string;
  importName: string;
  aliases: readonly string[];
  files?: Readonly<Record<number, string>>;
  stylesheet?: string;
  weightRange?: readonly [number, number];
}

export interface FontCatalogInfo {
  family: string;
  aliases: readonly string[];
  source: 'bundled' | 'google' | 'system';
}

export interface SystemFontEntry {
  family: string;
  path: string;
  format: 'truetype' | 'opentype' | 'woff2' | 'collection';
  fullName?: string;
  postscriptName?: string;
  weight?: number;
  style?: 'normal' | 'italic';
  faceIndex?: number;
  aliases?: string[];
}

export type ImportedFontInput = ImportedFontRecord & {
  filePath?: string;
};

export interface RegisteredFontFileEntry {
  family: string;
  filePath: string;
  assetId?: string;
  weight?: number | string;
  style?: 'normal' | 'italic';
  format?: 'truetype' | 'opentype' | 'woff2';
}

export type FontCategory = 'all' | 'builtin' | 'imported' | 'system' | 'favorites' | 'recent';

export interface FontSearchEntry {
  id: string;
  family: string;
  displayName: string;
  category: 'builtin' | 'imported' | 'system';
  aliases: string[];
  sourceFilename?: string;
  fontAssetId?: string;
  weight?: number;
  weightRange?: readonly [number, number];
  style?: 'normal' | 'italic';
  format?: 'truetype' | 'opentype' | 'woff2' | 'collection';
  importedRecord?: ImportedFontInput;
  systemEntry?: SystemFontEntry;
}

export function normalizeFontKey(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\s_\-·.,'"`]+/g, '');
}

export function assetFontFamily(assetId: string): string {
  return `cc-font-${Array.from(assetId).map((ch) => (ch.codePointAt(0) ?? 0).toString(16)).join('-')}`;
}

export const BUNDLED_FONTS: readonly BundledFontSpec[] = [
  {
    family: 'Geist',
    importName: 'Geist',
    aliases: ['Geist Sans', '默认无衬线', 'sans-serif', 'system-ui'],
    files: {
      400: 'fonts/Geist-Regular.woff2',
      500: 'fonts/Geist-Medium.woff2',
      600: 'fonts/Geist-SemiBold.woff2',
      700: 'fonts/Geist-Bold.woff2',
    },
    weightRange: [400, 700],
  },
  {
    family: 'IoskeleyMono',
    importName: 'IoskeleyMono',
    aliases: ['Ioskeley Mono', '等宽字体', '等宽体', 'monospace'],
    files: {
      400: 'fonts/IoskeleyMono-Regular.woff2',
      500: 'fonts/IoskeleyMono-Medium.woff2',
      600: 'fonts/IoskeleyMono-SemiBold.woff2',
      700: 'fonts/IoskeleyMono-Bold.woff2',
    },
    weightRange: [400, 700],
  },
  {
    family: 'Inter',
    importName: 'Inter',
    aliases: ['Inter Tight', 'Inter 现代无衬线'],
    stylesheet: 'assets/fonts/inter/inter.css',
    weightRange: [100, 900],
  },
  {
    family: 'Noto Sans SC',
    importName: 'NotoSansSC',
    aliases: [
      'Noto Sans CJK SC',
      'Source Han Sans SC',
      'Source Han Sans CN',
      '思源黑体',
      '黑体',
      '无衬线体',
    ],
    stylesheet: 'assets/fonts/noto-sans-sc/noto-sans-sc.css',
    weightRange: [100, 900],
  },
  {
    family: 'Smiley Sans',
    importName: 'SmileySans',
    aliases: ['得意黑'],
    files: { 400: 'assets/fonts/smiley-sans/SmileySans-Oblique.woff2' },
  },
  {
    family: 'Qingsong Shouxie Ti Yi',
    importName: 'QingsongShouxieTiYi',
    aliases: ['轻松手写体一', '轻松手写体', '手写体'],
    files: { 400: 'assets/fonts/qingsong-shouxieti-yi/QingsongShouxietiYi-Regular.woff2' },
  },
  {
    family: 'Qingsong Shouxie Ti San P',
    importName: 'QingsongShouxieTiSanP',
    aliases: ['轻松手写体三', '轻松手写体', '手写体'],
    files: { 400: 'assets/fonts/qingsong-shouxieti-san-p/QingsongShouxietiSanP-Regular.woff2' },
  },
  {
    family: 'Pangmen Zhengdao Biaoti Ti',
    importName: 'PangmenZhengdaoBiaotiTi',
    aliases: ['庞门正道标题体', '庞门正道'],
    files: { 400: 'assets/fonts/pangmen-zhengdao-biaotiti/PangmenZhengdaoBiaotiti-Regular.woff2' },
  },
  {
    family: 'Pangmen Zhengdao Qingsong Ti',
    importName: 'PangmenZhengdaoQingsongTi',
    aliases: ['庞门正道轻松体', '庞门正道'],
    files: { 400: 'assets/fonts/pangmen-zhengdao-qingsongti/PangmenZhengdaoQingsongti-Regular.woff2' },
  },
  {
    family: 'Huxiaobo Nanshen Ti',
    importName: 'HuxiaoboNanshenTi',
    aliases: ['胡晓波男神体', '胡晓波'],
    files: { 400: 'assets/fonts/huxiaobo-nanshenti/HuxiaoboNanshenti-Regular.woff2' },
  },
  {
    family: 'Huxiaobo Saobao Ti',
    importName: 'HuxiaoboSaobaoTi',
    aliases: ['胡晓波骚包体', '胡晓波'],
    files: { 400: 'assets/fonts/huxiaobo-saobaoti/HuxiaoboSaobaoti-Regular.woff2' },
  },
  {
    family: 'Huxiaobo Zhenshuai Ti',
    importName: 'HuxiaoboZhenshuaiTi',
    aliases: ['胡晓波真帅体', '胡晓波'],
    files: { 400: 'assets/fonts/huxiaobo-zhenshuaiti/HuxiaoboZhenshuaiti-Regular.woff2' },
  },
  {
    family: 'Douyin Meihao Ti',
    importName: 'DouyinMeihaoTi',
    aliases: ['抖音美好体', '抖音'],
    files: {
      400: 'assets/fonts/douyin-meihaoti/DouyinMeihaoti-Bold.woff2',
      700: 'assets/fonts/douyin-meihaoti/DouyinMeihaoTi-Bold.woff2'.replace('DouyinMeihaoTi', 'DouyinMeihaoti'),
    },
  },
];

export const FONT_ALIAS_FALLBACKS: ReadonlyArray<{
  family: string;
  aliases: readonly string[];
  stack: string;
}> = [
  {
    family: 'Noto Serif SC',
    aliases: [
      'Noto Serif CJK SC',
      'Source Han Serif SC',
      'Source Han Serif CN',
      '思源宋体',
      '思源宋体 CN',
      '宋体',
      '衬线体',
      '中文衬线',
      '书宋',
    ],
    stack: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", "SimSun", "Noto Sans SC", serif',
  },
  {
    family: 'Noto Serif TC',
    aliases: ['Noto Serif CJK TC', 'Source Han Serif TC', '思源宋體', '繁体宋体'],
    stack: '"Noto Serif TC", "Source Han Serif TC", "PMingLiU", "Noto Sans SC", serif',
  },
  {
    family: 'LXGW WenKai TC',
    aliases: ['LXGW WenKai', '霞鹜文楷', '楷体', '文楷', '手写楷书'],
    stack: '"LXGW WenKai TC", "STKaiti", "KaiTi", "Noto Serif SC", serif',
  },
  {
    family: 'Noto Sans SC',
    aliases: ['Noto Sans CJK SC', 'Source Han Sans SC', 'Source Han Sans CN', '思源黑体', '黑体', '无衬线体'],
    stack: '"Noto Sans SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei", "Inter", sans-serif',
  },
  {
    family: 'Geist',
    aliases: ['Geist Sans'],
    stack: '"Geist", "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  {
    family: 'IoskeleyMono',
    aliases: ['Ioskeley Mono'],
    stack: '"IoskeleyMono", ui-monospace, "SFMono-Regular", "Consolas", monospace',
  },
];

const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'ui-rounded',
]);

const DEFAULT_FALLBACK_STACK =
  '"Noto Sans SC", "Inter", "Geist", "PingFang SC", "Microsoft YaHei", sans-serif';

interface BrowserFontFaceLike {
  family: string;
  load(): Promise<BrowserFontFaceLike>;
}

interface BrowserFontFaceCtorLike {
  new (
    family: string,
    source: string,
    descriptors?: { weight?: string; style?: string; display?: string },
  ): BrowserFontFaceLike;
}

interface BrowserFontSetLike {
  add(face: BrowserFontFaceLike): void;
  delete(face: BrowserFontFaceLike): boolean;
  forEach(callback: (face: BrowserFontFaceLike) => void): void;
  load(font: string): Promise<BrowserFontFaceLike[]>;
}

interface BrowserLinkElementLike {
  rel: string;
  href: string;
  dataset: Record<string, string | undefined>;
}

interface BrowserDocumentLike {
  head?: { append(...nodes: unknown[]): void } | null;
  fonts: BrowserFontSetLike;
  querySelector(selector: string): unknown;
  createElement(tagName: string): BrowserLinkElementLike;
}

interface BrowserWindowLike {
  location?: { protocol?: string };
}

interface BrowserStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface BrowserGlobalsLike {
  document?: BrowserDocumentLike;
  window?: BrowserWindowLike;
  localStorage?: BrowserStorageLike;
  FontFace?: BrowserFontFaceCtorLike;
}

function getBrowserGlobals(): BrowserGlobalsLike {
  return globalThis as unknown as BrowserGlobalsLike;
}

const isBrowserDom = (): boolean => {
  const g = getBrowserGlobals();
  return Boolean(g.document && g.document.fonts && g.FontFace);
};

const isNodeRuntime = (): boolean =>
  typeof process !== 'undefined' && Boolean(process.versions?.node);

function isAbsoluteFilePath(input: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(input) || input.startsWith('/') || input.startsWith('\\\\');
}

function basenameOfPath(input: string): string {
  const parts = input.split(/[\\/]/);
  return parts[parts.length - 1] ?? input;
}

function quoteFontName(name: string): string {
  const trimmed = name.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return '';
  if (GENERIC_FAMILIES.has(trimmed.toLowerCase())) return trimmed.toLowerCase();
  return /[\s\u0080-\uffff]/.test(trimmed) ? `"${trimmed}"` : trimmed;
}

function readLocalStorageStringList(key: string, maxItems: number): string[] {
  try {
    const storage = getBrowserGlobals().localStorage;
    if (!storage) return [];
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string' || !item.trim() || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    return [];
  }
}

function writeLocalStorageStringList(key: string, values: readonly string[]): void {
  try {
    const storage = getBrowserGlobals().localStorage;
    if (!storage) return;
    storage.setItem(key, JSON.stringify(values));
  } catch {
    // Ignore storage failures in headless or restricted browser contexts
  }
}

export function readFavoriteFonts(): string[] {
  return readLocalStorageStringList(FONT_FAVORITES_STORAGE_KEY, 200);
}

export function writeFavoriteFonts(keys: readonly string[]): void {
  writeLocalStorageStringList(FONT_FAVORITES_STORAGE_KEY, [...new Set(keys)].slice(0, 200));
}

export function isFavoriteFont(key: string): boolean {
  return readFavoriteFonts().includes(key);
}

export function toggleFavoriteFont(key: string): string[] {
  const current = readFavoriteFonts();
  const next = current.includes(key)
    ? current.filter((item) => item !== key)
    : [...current, key];
  writeFavoriteFonts(next);
  return next;
}

export function readRecentFonts(): string[] {
  return readLocalStorageStringList(FONT_RECENT_STORAGE_KEY, 30);
}

export function recordRecentFont(key: string, limit = 20): string[] {
  const trimmed = key.trim();
  if (!trimmed) return readRecentFonts();
  const current = readRecentFonts();
  const next = [trimmed, ...current.filter((item) => item !== trimmed)].slice(0, Math.max(1, limit));
  writeLocalStorageStringList(FONT_RECENT_STORAGE_KEY, next);
  return next;
}

export function clearRecentFonts(): void {
  writeLocalStorageStringList(FONT_RECENT_STORAGE_KEY, []);
}

function firstChineseAlias(aliases: readonly string[]): string | undefined {
  return aliases.find((a) => /[\u4e00-\u9fff]/.test(a));
}

function bundledFilenames(spec: BundledFontSpec): string[] {
  const names: string[] = [];
  if (spec.stylesheet) names.push(basenameOfPath(spec.stylesheet));
  if (spec.files) {
    for (const file of Object.values(spec.files)) {
      names.push(basenameOfPath(file));
    }
  }
  return names;
}

export class FontRegistry {
  private initialized = false;
  private registeredBundled = false;
  private readonly loadedFamilies = new Map<string, Promise<void>>();
  private readonly customAssets = new Map<
    string,
    { family: string; src: string; face?: BrowserFontFaceLike }
  >();
  private readonly importedFonts = new Map<string, ImportedFontInput>();
  private readonly registeredFontFiles = new Map<string, RegisteredFontFileEntry>();
  private readonly systemFonts = new Map<string, SystemFontEntry[]>();
  private readonly assetBaseUrl: string;

  constructor(opts?: { assetBaseUrl?: string }) {
    this.assetBaseUrl = opts?.assetBaseUrl ?? '';
  }

  private resolveAssetUrl(relPath: string): string {
    const clean = relPath.replace(/^\/+/, '');
    if (this.assetBaseUrl) {
      return `${this.assetBaseUrl.replace(/\/+$/, '')}/${clean}`;
    }
    const win = getBrowserGlobals().window;
    if (win?.location?.protocol === 'file:') {
      // Packaged Electron file:// loads relative to app root/dist
      return `./${clean}`;
    }
    return `/${clean}`;
  }

  findBundledFont(name: string): BundledFontSpec | undefined {
    const key = normalizeFontKey(name);
    if (!key) return undefined;
    return BUNDLED_FONTS.find(
      (f) =>
        normalizeFontKey(f.family) === key ||
        normalizeFontKey(f.importName) === key ||
        f.aliases.some((a) => normalizeFontKey(a) === key),
    );
  }

  findImportedFont(nameOrId: string): ImportedFontInput | undefined {
    const direct = this.importedFonts.get(nameOrId);
    if (direct) return direct;
    const key = normalizeFontKey(nameOrId);
    if (!key) return undefined;
    for (const rec of this.importedFonts.values()) {
      if (
        normalizeFontKey(rec.family) === key ||
        normalizeFontKey(rec.fullName) === key ||
        normalizeFontKey(rec.postscriptName) === key ||
        rec.aliases.some((a) => normalizeFontKey(a) === key)
      ) {
        return rec;
      }
    }
    return undefined;
  }

  resolveCanonicalFamily(rawName: string): string {
    const primary = rawName.split(',')[0]?.trim().replace(/^["']|["']$/g, '') ?? '';
    if (!primary) return 'Noto Sans SC';
    const bundled = this.findBundledFont(primary);
    if (bundled) return bundled.family;
    const imported = this.findImportedFont(primary);
    if (imported) return imported.family;
    const key = normalizeFontKey(primary);
    for (const entry of FONT_ALIAS_FALLBACKS) {
      if (
        normalizeFontKey(entry.family) === key ||
        entry.aliases.some((a) => normalizeFontKey(a) === key)
      ) {
        return entry.family;
      }
    }
    return primary;
  }

  /**
   * Deterministic CSS font-family stack for Canvas2D / OffscreenCanvas.
   * Ensures Preview, Export, and CPU fallback resolve identical typography.
   */
  resolveCanvasFontFamily(rawFamily?: string | null, fontAssetId?: string | null): string {
    const parts: string[] = [];
    if (fontAssetId && fontAssetId.trim()) {
      parts.push(assetFontFamily(fontAssetId.trim()));
    }

    const raw = (rawFamily ?? '').trim();
    if (!raw || raw.toLowerCase() === 'sans-serif' || raw.toLowerCase() === 'system-ui') {
      parts.push('"Noto Sans SC"', '"Inter"', '"Geist"', '"PingFang SC"', '"Microsoft YaHei"', 'sans-serif');
      return parts.join(', ');
    }
    if (raw.toLowerCase() === 'serif') {
      parts.push('"Noto Serif SC"', '"Source Han Serif SC"', '"Songti SC"', '"SimSun"', '"Noto Sans SC"', 'serif');
      return parts.join(', ');
    }
    if (raw.toLowerCase() === 'monospace') {
      parts.push('"IoskeleyMono"', 'ui-monospace', '"Consolas"', 'monospace');
      return parts.join(', ');
    }

    const firstToken = raw.split(',')[0]?.trim().replace(/^["']|["']$/g, '') ?? '';
    if (!fontAssetId && firstToken) {
      const matchedImported = this.findImportedFont(firstToken);
      if (matchedImported) {
        const assetFam = assetFontFamily(matchedImported.id);
        if (!parts.includes(assetFam)) parts.push(assetFam);
      }
    }

    const key = normalizeFontKey(firstToken);
    const aliasMatch = FONT_ALIAS_FALLBACKS.find(
      (e) => normalizeFontKey(e.family) === key || e.aliases.some((a) => normalizeFontKey(a) === key),
    );
    if (aliasMatch) {
      return [...parts, aliasMatch.stack].join(', ');
    }

    const bundled = this.findBundledFont(firstToken);
    if (bundled) {
      const quoted = quoteFontName(bundled.family);
      return [...parts, quoted, DEFAULT_FALLBACK_STACK].join(', ');
    }

    const quotedPrimary = quoteFontName(firstToken);
    if (quotedPrimary) parts.push(quotedPrimary);
    if (raw.includes(',')) {
      for (const extra of raw.split(',').slice(1)) {
        const q = quoteFontName(extra);
        if (q && !parts.includes(q)) parts.push(q);
      }
    }
    for (const fb of DEFAULT_FALLBACK_STACK.split(',').map((s) => s.trim())) {
      if (!parts.includes(fb)) parts.push(fb);
    }
    return parts.join(', ');
  }

  /**
   * Register all bundled fonts (Geist, IoskeleyMono, Inter, Noto Sans SC, Smiley Sans,
   * Qingsong Shouxie, Pangmen Zhengdao, Huxiaobo, Douyin Meihao) via FontFace / stylesheet.
   * Safe to call multiple times (idempotent).
   */
  registerBundledFonts(): void {
    if (this.registeredBundled) return;
    this.registeredBundled = true;
    if (!isBrowserDom()) return;
    const { document: doc, FontFace: FontFaceCtor } = getBrowserGlobals();
    if (!doc || !FontFaceCtor) return;

    for (const font of BUNDLED_FONTS) {
      if (font.stylesheet) {
        const href = this.resolveAssetUrl(font.stylesheet);
        const existing = doc.querySelector(`link[data-zrjd-font="${font.family}"]`);
        if (!existing && doc.head) {
          const link = doc.createElement('link');
          link.rel = 'stylesheet';
          link.href = href;
          link.dataset.zrjdFont = font.family;
          doc.head.append(link);
        }
      }
      if (font.files) {
        for (const [weight, filePath] of Object.entries(font.files)) {
          const url = this.resolveAssetUrl(filePath);
          try {
            const face = new FontFaceCtor(font.family, `url("${url}") format('woff2')`, {
              weight,
              style: 'normal',
              display: 'swap',
            });
            doc.fonts.add(face);
          } catch {
            // Ignore duplicate or malformed URL errors in constrained contexts
          }
        }
      }
    }
  }

  /**
   * Register a custom project font asset (TTF/OTF/WOFF2) under its isolated `cc-font-*` family.
   */
  registerCustomFontAsset(
    assetId: string,
    srcUrl: string,
    opts?: {
      weight?: string;
      style?: 'normal' | 'italic';
      format?: 'truetype' | 'opentype' | 'woff2';
    },
  ): void {
    const family = assetFontFamily(assetId);
    const prev = this.customAssets.get(assetId);
    if (prev && prev.src === srcUrl) {
      return;
    }
    const { document: doc, FontFace: FontFaceCtor } = getBrowserGlobals();
    if (prev?.face && doc?.fonts) {
      try {
        doc.fonts.delete(prev.face);
      } catch {
        // ignore
      }
    }
    let face: BrowserFontFaceLike | undefined;
    if (doc?.fonts && FontFaceCtor) {
      try {
        const formatHint = opts?.format ? ` format('${opts.format}')` : '';
        face = new FontFaceCtor(family, `url("${srcUrl}")${formatHint}`, {
          weight: opts?.weight ?? 'normal',
          style: opts?.style ?? 'normal',
          display: 'swap',
        });
        doc.fonts.add(face);
      } catch {
        // ignore
      }
    }
    this.customAssets.set(assetId, { family, src: srcUrl, face });
  }

  /**
   * Register a font file path in Node (and memory map across runtimes) without requiring node:fs.
   */
  registerFontFile(
    family: string,
    filePath: string,
    opts?: {
      assetId?: string;
      weight?: number | string;
      style?: 'normal' | 'italic';
      format?: 'truetype' | 'opentype' | 'woff2';
    },
  ): void {
    const key = opts?.assetId?.trim() || normalizeFontKey(family);
    if (!key || !filePath) return;
    this.registeredFontFiles.set(key, {
      family,
      filePath,
      assetId: opts?.assetId,
      weight: opts?.weight,
      style: opts?.style,
      format: opts?.format,
    });
    if (opts?.assetId) {
      const existing = this.customAssets.get(opts.assetId);
      if (!existing) {
        this.customAssets.set(opts.assetId, {
          family: assetFontFamily(opts.assetId),
          src: filePath,
        });
      }
    }
  }

  getRegisteredFontFile(familyOrAssetId: string): RegisteredFontFileEntry | undefined {
    const direct = this.registeredFontFiles.get(familyOrAssetId);
    if (direct) return direct;
    return this.registeredFontFiles.get(normalizeFontKey(familyOrAssetId));
  }

  /**
   * Register cross-project imported fonts:
   * - In browser / Electron renderer / headless Chromium: registers `FontFace` via `/api/fonts/<id>`
   * - In Node: calls `registerFontFile` when `filePath` (or an absolute `storedFilename`) is provided
   */
  registerImportedFonts(
    records: readonly ImportedFontInput[],
    baseUrl?: string,
    token?: string,
  ): void {
    const cleanBase = (baseUrl ?? this.assetBaseUrl ?? '').replace(/\/+$/, '');
    const querySuffix = token ? `?token=${encodeURIComponent(token)}` : '';

    for (const record of records) {
      if (!record || !record.id) continue;
      this.importedFonts.set(record.id, record);

      const url = `${cleanBase}/api/fonts/${encodeURIComponent(record.id)}${querySuffix}`;
      this.registerCustomFontAsset(record.id, url, {
        weight: record.weightRange
          ? `${Math.round(record.weightRange[0])} ${Math.round(record.weightRange[1])}`
          : String(record.weight || 400),
        style: record.style ?? 'normal',
        format: record.format,
      });

      if (isNodeRuntime()) {
        const resolvedFilePath =
          record.filePath ??
          (record.storedFilename && isAbsoluteFilePath(record.storedFilename)
            ? record.storedFilename
            : undefined);
        if (resolvedFilePath) {
          this.registerFontFile(record.family, resolvedFilePath, {
            assetId: record.id,
            weight: record.weight,
            style: record.style,
            format: record.format,
          });
        }
      }
    }
  }

  unregisterImportedFont(id: string): void {
    this.importedFonts.delete(id);
    this.registeredFontFiles.delete(id);
    const prev = this.customAssets.get(id);
    const doc = getBrowserGlobals().document;
    if (prev?.face && doc?.fonts) {
      try {
        doc.fonts.delete(prev.face);
      } catch {
        // ignore
      }
    }
    this.customAssets.delete(id);
    for (const key of this.loadedFamilies.keys()) {
      if (key.startsWith(`${assetFontFamily(id)}:`)) {
        this.loadedFamilies.delete(key);
      }
    }
  }

  listImportedFonts(): ImportedFontInput[] {
    return [...this.importedFonts.values()];
  }

  /**
   * Populate OS system fonts in browser/renderer contexts from IPC scan results.
   */
  registerSystemFonts(entries: readonly SystemFontEntry[]): void {
    this.systemFonts.clear();
    for (const entry of entries) {
      if (!entry.family) continue;
      const key = normalizeFontKey(entry.family);
      const list = this.systemFonts.get(key) ?? [];
      list.push(entry);
      this.systemFonts.set(key, list);
    }
  }

  /**
   * Discover OS system fonts via PlatformAdapter.getFontSearchDirs() when running in Node/Electron.
   * In pure browser contexts without Node, resolves immediately with cached entries.
   */
  async discoverSystemFonts(): Promise<ReadonlyMap<string, SystemFontEntry[]>> {
    if (this.initialized) return this.systemFonts;
    this.initialized = true;
    this.registerBundledFonts();

    if (!isNodeRuntime()) {
      return this.systemFonts;
    }

    try {
      const [{ getPlatformAdapter }, fsMod, pathMod] = await Promise.all([
        import(/* @vite-ignore */ '../platform/index'),
        import(/* @vite-ignore */ 'node:fs'),
        import(/* @vite-ignore */ 'node:path'),
      ]);
      const envRoot = process.env.ZRJD_APP_ROOT?.trim();
      const dirs = [
        ...(envRoot
          ? [pathMod.join(envRoot, 'assets', 'fonts'), pathMod.join(envRoot, 'public', 'fonts')]
          : []),
        ...getPlatformAdapter().getFontSearchDirs(),
      ];
      const exts = new Map<string, SystemFontEntry['format']>([
        ['.ttf', 'truetype'],
        ['.otf', 'opentype'],
        ['.woff2', 'woff2'],
        ['.ttc', 'collection'],
      ]);
      const seenDirs = new Set<string>();
      const seenFiles = new Set<string>();
      const walkFonts = (dir: string, depth: number) => {
        if (depth > 3) return;
        let entries: Array<{ name: string; isFile(): boolean; isDirectory(): boolean }> = [];
        try {
          entries = fsMod.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const fullPath = pathMod.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name.toLowerCase() === 'files') continue;
            walkFonts(fullPath, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          if (seenFiles.has(fullPath)) continue;
          seenFiles.add(fullPath);
          const ext = pathMod.extname(entry.name).toLowerCase();
          const format = exts.get(ext);
          if (!format) continue;
          const family = pathMod.basename(entry.name, ext);
          const key = normalizeFontKey(family);
          const list = this.systemFonts.get(key) ?? [];
          list.push({
            family,
            path: fullPath,
            format,
          });
          this.systemFonts.set(key, list);
        }
      };
      for (const rawDir of dirs) {
        const dir = pathMod.resolve(rawDir);
        if (seenDirs.has(dir) || !fsMod.existsSync(dir)) continue;
        seenDirs.add(dir);
        walkFonts(dir, 0);
      }
    } catch {
      // PlatformAdapter unavailable in sandboxed renderer without nodeIntegration
    }

    return this.systemFonts;
  }

  /**
   * Ensure a font family is loaded and ready for Canvas2D measurement & drawing.
   */
  async ensureFontLoaded(rawFamily: string, weight = 400, fontAssetId?: string | null): Promise<void> {
    this.registerBundledFonts();
    if (!isBrowserDom()) return;

    const resolvedAssetId =
      fontAssetId || (!fontAssetId && rawFamily ? this.findImportedFont(rawFamily)?.id : undefined);
    const targetFamily = resolvedAssetId
      ? assetFontFamily(resolvedAssetId)
      : this.resolveCanonicalFamily(rawFamily);
    const cacheKey = `${targetFamily}:${weight}`;
    const existing = this.loadedFamilies.get(cacheKey);
    if (existing) return existing;

    const promise = (async () => {
      const doc = getBrowserGlobals().document;
      if (!doc?.fonts) return;
      try {
        const matching: BrowserFontFaceLike[] = [];
        doc.fonts.forEach((face) => {
          if (normalizeFontKey(face.family) === normalizeFontKey(targetFamily)) {
            matching.push(face);
          }
        });
        if (matching.length > 0) {
          await Promise.allSettled(matching.map((f) => f.load()));
        } else {
          await doc.fonts.load(`${weight} 32px ${quoteFontName(targetFamily) || 'sans-serif'}`);
        }
      } catch {
        // Fallback stack remains usable even if an external font is absent
      }
    })();

    this.loadedFamilies.set(cacheKey, promise);
    return promise;
  }

  private buildAllCatalogEntries(): FontSearchEntry[] {
    const entries: FontSearchEntry[] = [];
    const builtinSeen = new Set<string>();

    for (const spec of BUNDLED_FONTS) {
      builtinSeen.add(normalizeFontKey(spec.family));
      const zhLabel = firstChineseAlias(spec.aliases);
      const filenames = bundledFilenames(spec);
      entries.push({
        id: `builtin:${spec.family}`,
        family: spec.family,
        displayName: zhLabel ?? spec.family,
        category: 'builtin',
        aliases: [...spec.aliases, spec.importName, ...filenames],
        sourceFilename: filenames[0],
        weight: 400,
        ...(spec.weightRange ? { weightRange: spec.weightRange } : {}),
        style: 'normal',
        format: 'woff2',
      });
    }

    for (const fb of FONT_ALIAS_FALLBACKS) {
      const norm = normalizeFontKey(fb.family);
      if (builtinSeen.has(norm)) continue;
      builtinSeen.add(norm);
      const zhLabel = firstChineseAlias(fb.aliases);
      entries.push({
        id: `builtin:${fb.family}`,
        family: fb.family,
        displayName: zhLabel ?? fb.family,
        category: 'builtin',
        aliases: [...fb.aliases],
        weight: 400,
        style: 'normal',
      });
    }

    for (const rec of this.importedFonts.values()) {
      entries.push({
        id: `imported:${rec.id}`,
        family: rec.family,
        displayName: rec.fullName || rec.family,
        category: 'imported',
        aliases: [
          rec.postscriptName,
          rec.sourceFilename,
          rec.storedFilename,
          ...rec.aliases,
        ].filter(Boolean),
        sourceFilename: rec.sourceFilename,
        fontAssetId: rec.id,
        weight: rec.weight,
        ...(rec.weightRange ? { weightRange: rec.weightRange } : {}),
        style: rec.style,
        format: rec.format,
        importedRecord: rec,
      });
    }

    const systemSeen = new Set<string>();
    for (const list of this.systemFonts.values()) {
      for (const sys of list) {
        const filename = basenameOfPath(sys.path);
        const dedup = `${sys.postscriptName ?? sys.family}\0${sys.fullName ?? sys.family}\0${sys.weight ?? 400}\0${sys.style ?? 'normal'}\0${filename}`;
        if (systemSeen.has(dedup)) continue;
        systemSeen.add(dedup);
        entries.push({
          id: `system:${sys.postscriptName ?? sys.family}:${sys.faceIndex ?? 0}:${filename}`,
          family: sys.family,
          displayName: sys.fullName || sys.family,
          category: 'system',
          aliases: [
            ...(sys.postscriptName ? [sys.postscriptName] : []),
            ...(sys.aliases ?? []),
            filename,
          ],
          sourceFilename: filename,
          weight: sys.weight ?? 400,
          style: sys.style ?? 'normal',
          format: sys.format,
          systemEntry: sys,
        });
      }
    }

    return entries;
  }

  /**
   * Search fonts across built-in, imported, system, favorites, and recent categories.
   * Matches English names, Chinese aliases (思源黑体/思源宋体/黑体/楷体/得意黑/庞门正道/胡晓波/抖音美好体), and filenames.
   */
  searchFonts(query: string, category: FontCategory = 'all'): FontSearchEntry[] {
    const allEntries = this.buildAllCatalogEntries();
    const q = normalizeFontKey(query);
    const favs = category === 'favorites' ? readFavoriteFonts() : [];
    const recents = category === 'recent' ? readRecentFonts() : [];

    const matchKeySet = (entry: FontSearchEntry, keys: readonly string[]): number => {
      const candidates = [entry.id, entry.family];
      if (entry.fontAssetId) candidates.push(entry.fontAssetId);
      for (const cand of candidates) {
        const idx = keys.indexOf(cand);
        if (idx >= 0) return idx;
      }
      return -1;
    };

    const filtered = allEntries.filter((entry) => {
      if (category === 'builtin' && entry.category !== 'builtin') return false;
      if (category === 'imported' && entry.category !== 'imported') return false;
      if (category === 'system' && entry.category !== 'system') return false;
      if (category === 'favorites' && matchKeySet(entry, favs) < 0) return false;
      if (category === 'recent' && matchKeySet(entry, recents) < 0) return false;

      if (!q) return true;
      const fields = [
        entry.displayName,
        entry.family,
        entry.sourceFilename ?? '',
        ...entry.aliases,
      ];
      return fields.some((field) => field && normalizeFontKey(field).includes(q));
    });

    if (category === 'recent') {
      filtered.sort((a, b) => matchKeySet(a, recents) - matchKeySet(b, recents));
    }
    return filtered;
  }

  getFavoriteFonts(): string[] {
    return readFavoriteFonts();
  }

  isFavoriteFont(key: string): boolean {
    return isFavoriteFont(key);
  }

  toggleFavoriteFont(key: string): string[] {
    return toggleFavoriteFont(key);
  }

  getRecentFonts(): string[] {
    return readRecentFonts();
  }

  recordRecentFont(key: string, limit = 20): string[] {
    return recordRecentFont(key, limit);
  }

  listKnownFamilies(): string[] {
    const names = new Set<string>();
    for (const f of BUNDLED_FONTS) names.add(f.family);
    for (const f of FONT_ALIAS_FALLBACKS) names.add(f.family);
    for (const rec of this.importedFonts.values()) names.add(rec.family);
    for (const entries of this.systemFonts.values()) {
      for (const e of entries) names.add(e.family);
    }
    return [...names];
  }
}

export const sharedFontRegistry = new FontRegistry();
