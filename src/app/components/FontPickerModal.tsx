import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, FolderPlus, RefreshCw, Search, Star, Trash2, Type, X } from 'lucide-react';
import {
  normalizeFontKey,
  sharedFontRegistry,
  type FontCategory,
  type FontSearchEntry,
  type ImportedFontRecord,
  type SystemFontEntry,
} from '../../layers/FontRegistry';
import { useT } from '../i18n/locale';
import { formatFontWeightShort } from '../utils/fontWeight';
import { SegmentedTabsContainer } from './ui/SegmentedTabs';

export interface FontSelectionResult {
  fontFamily: string;
  fontAssetId?: string;
  displayName?: string;
  source?: 'builtin' | 'imported' | 'system';
  weight?: number;
  weightRange?: readonly [number, number];
}

export interface FontPickerModalProps {
  open: boolean;
  value?: string;
  fontAssetId?: string | null;
  sampleText?: string;
  previewWeight?: number;
  onSelect: (choice: FontSelectionResult) => void;
  onClose: () => void;
  decodeBaseUrl?: string;
  decodeToken?: string;
}

export interface FontPickerDropdownProps {
  value?: string;
  fontAssetId?: string | null;
  placeholder?: string;
  sampleText?: string;
  previewWeight?: number;
  disabled?: boolean;
  decodeBaseUrl?: string;
  decodeToken?: string;
  onSelect: (choice: FontSelectionResult) => void;
  'aria-label'?: string;
  [dataAttr: `data-${string}`]: string | undefined;
}

type FontTabId = Exclude<FontCategory, 'all'>;

interface ImportDialogResponse {
  canceled?: boolean;
  imported?: ImportedFontRecord[];
  skippedDuplicates?: number;
  errors?: Array<{ path: string; error: string }>;
}

interface SystemFontsApiItem {
  family: string;
  fullName?: string;
  postscriptName?: string;
  path?: string;
  format?: 'truetype' | 'opentype' | 'woff2' | 'collection';
  weight?: number;
  style?: 'normal' | 'italic';
  faceIndex?: number;
  aliases?: string[];
}

interface FontBridgeApi {
  listImportedFonts?: () => Promise<ImportedFontRecord[]>;
  importFontsDialog?: () => Promise<ImportDialogResponse | null>;
  removeImportedFont?: (id: string) => Promise<{ ok: boolean }>;
  listSystemFonts?: (
    refresh?: boolean,
  ) => Promise<
    | SystemFontsApiItem[]
    | { fonts?: SystemFontsApiItem[]; faces?: SystemFontsApiItem[] }
  >;
}

const TABS: ReadonlyArray<{ id: FontTabId; zh: string; en: string }> = [
  { id: 'builtin', zh: '内置精选', en: 'Built-in' },
  { id: 'imported', zh: '已导入', en: 'Imported' },
  { id: 'system', zh: '系统字体', en: 'System Fonts' },
  { id: 'favorites', zh: '收藏', en: 'Favorites' },
  { id: 'recent', zh: '最近使用', en: 'Recent' },
];

const COMPACT_TABS: ReadonlyArray<{ id: FontTabId; zh: string; en: string }> = [
  { id: 'builtin', zh: '内置', en: 'Built-in' },
  { id: 'imported', zh: '已导入', en: 'Imported' },
  { id: 'system', zh: '系统', en: 'System' },
  { id: 'favorites', zh: '收藏', en: 'Fav' },
  { id: 'recent', zh: '最近', en: 'Recent' },
];

function getFontBridge(): FontBridgeApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.zrjdApi as unknown as FontBridgeApi | undefined;
}

function isEntryFavorite(entry: FontSearchEntry, favorites: readonly string[]): boolean {
  if (favorites.includes(entry.id)) return true;
  if (favorites.includes(entry.family)) return true;
  if (entry.fontAssetId && favorites.includes(entry.fontAssetId)) return true;
  return false;
}

function isEntrySelected(
  entry: FontSearchEntry,
  value: string,
  fontAssetId?: string | null,
): boolean {
  if (fontAssetId && fontAssetId.trim()) {
    return entry.fontAssetId === fontAssetId.trim();
  }
  if (!value.trim() || entry.fontAssetId) return false;
  const targetNorm = normalizeFontKey(value.split(',')[0] ?? value);
  if (!targetNorm) return false;
  if (normalizeFontKey(entry.family) === targetNorm) return true;
  return entry.aliases.some((alias) => normalizeFontKey(alias) === targetNorm);
}

interface FontPreviewCardProps {
  entry: FontSearchEntry;
  selected: boolean;
  favorite: boolean;
  sampleText: string;
  previewWeight?: number;
  busy: boolean;
  onSelectEntry: (entry: FontSearchEntry) => void;
  onToggleFavorite: (entry: FontSearchEntry) => void;
  onDeleteImported?: (entry: FontSearchEntry) => void;
}

function useLazyFontPreview(
  entry: FontSearchEntry,
  previewWeight?: number,
) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [loaded, setLoaded] = useState(false);

  const effectivePreviewWeight = entry.weightRange
    ? Math.max(
        entry.weightRange[0],
        Math.min(entry.weightRange[1], previewWeight ?? entry.weight ?? 400),
      )
    : (entry.weight ?? 400);

  useEffect(() => {
    let active = true;
    const load = () => {
      void sharedFontRegistry
        .ensureFontLoaded(entry.family, effectivePreviewWeight, entry.fontAssetId)
        .then(() => {
          if (active) setLoaded(true);
        })
        .catch(() => undefined);
    };

    const node = cardRef.current;
    if (typeof IntersectionObserver === 'undefined' || !node) {
      load();
      return () => {
        active = false;
      };
    }

    const observer = new IntersectionObserver(
      (items) => {
        if (items.some((item) => item.isIntersecting)) {
          observer.disconnect();
          load();
        }
      },
      { rootMargin: '120px' },
    );
    observer.observe(node);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [entry.family, effectivePreviewWeight, entry.fontAssetId]);

  const previewFontFamily = useMemo(
    () => sharedFontRegistry.resolveCanvasFontFamily(entry.family, entry.fontAssetId),
    [entry.family, entry.fontAssetId],
  );

  return { cardRef, loaded, effectivePreviewWeight, previewFontFamily };
}

const FontPreviewCard = memo(function FontPreviewCard({
  entry,
  selected,
  favorite,
  sampleText,
  previewWeight,
  busy,
  onSelectEntry,
  onToggleFavorite,
  onDeleteImported,
}: FontPreviewCardProps) {
  const { tt, locale } = useT();
  const { cardRef, loaded, effectivePreviewWeight, previewFontFamily } = useLazyFontPreview(
    entry,
    previewWeight,
  );

  const sourceTag =
    entry.category === 'builtin'
      ? tt('内置', 'Built-in')
      : entry.category === 'imported'
        ? tt('已导入', 'Imported')
        : tt('本机', 'System');

  const formatTag =
    entry.format === 'opentype'
      ? 'OTF'
      : entry.format === 'truetype'
        ? 'TTF'
        : entry.format === 'collection'
          ? 'TTC'
          : undefined;

  const showSecondaryFamily =
    normalizeFontKey(entry.displayName) !== normalizeFontKey(entry.family);

  return (
    <div
      ref={cardRef}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      className={`zrjd-font-modal-card${selected ? ' is-selected' : ''}`}
      onClick={() => {
        if (!busy) onSelectEntry(entry);
      }}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !busy) {
          e.preventDefault();
          onSelectEntry(entry);
        }
      }}
      style={{
        cursor: busy ? 'wait' : 'pointer',
      }}
    >
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text-primary)' }}>
            {entry.displayName}
          </span>
          {showSecondaryFamily && (
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{entry.family}</span>
          )}
          <span
            style={{
              fontSize: 10.5,
              padding: '1px 7px',
              borderRadius: 999,
              background: 'var(--cc-inset, #141519)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            {sourceTag}
          </span>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {entry.weightRange
              ? tt('可调字重 {min}-{max}', 'Weights {min}-{max}', {
                  min: Math.round(entry.weightRange[0]),
                  max: Math.round(entry.weightRange[1]),
                })
              : formatFontWeightShort(entry.weight, locale)}
            {entry.style === 'italic' ? ` · ${tt('斜体', 'Italic')}` : ''}
            {formatTag ? ` · ${formatTag}` : ''}
          </span>
        </div>

        <div
          style={{
            fontFamily: previewFontFamily,
            fontWeight: effectivePreviewWeight,
            fontStyle: entry.style ?? 'normal',
            fontSize: 20,
            lineHeight: 1.35,
            color: 'var(--text-primary)',
            opacity: loaded || entry.category === 'system' ? 1 : 0.88,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {sampleText}
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
        <button
          type="button"
          className="zrjd-icon-btn zrjd-btn-sm"
          aria-label={favorite ? tt('取消收藏', 'Remove from favorites') : tt('收藏字体', 'Add to favorites')}
          aria-pressed={favorite}
          title={favorite ? tt('取消收藏', 'Unfavorite') : tt('收藏字体', 'Favorite')}
          onClick={(e) => {
            e.stopPropagation();
            onToggleFavorite(entry);
          }}
          style={{
            color: favorite ? 'var(--warn, #e6b84c)' : 'var(--text-muted)',
          }}
        >
          <Star size={15} fill={favorite ? 'currentColor' : 'none'} />
        </button>

        {entry.category === 'imported' && entry.fontAssetId && onDeleteImported && (
          <button
            type="button"
            className="zrjd-icon-btn zrjd-btn-sm zrjd-btn-danger"
            aria-label={tt('移除已导入字体', 'Delete imported font')}
            title={tt('从全局字体库移除', 'Remove from imported library')}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              onDeleteImported(entry);
            }}
          >
            <Trash2 size={14} />
          </button>
        )}
      </div>
    </div>
  );
});

const FontCompactRow = memo(function FontCompactRow({
  entry,
  selected,
  favorite,
  previewWeight,
  busy,
  onSelectEntry,
  onToggleFavorite,
  onDeleteImported,
}: Omit<FontPreviewCardProps, 'sampleText'>) {
  const { tt, locale } = useT();
  const { cardRef, loaded, effectivePreviewWeight, previewFontFamily } = useLazyFontPreview(
    entry,
    previewWeight,
  );

  const sourceTag =
    entry.category === 'builtin'
      ? tt('内置', 'Built-in')
      : entry.category === 'imported'
        ? tt('已导入', 'Imported')
        : tt('本机', 'System');

  const formatTag =
    entry.format === 'opentype'
      ? 'OTF'
      : entry.format === 'truetype'
        ? 'TTF'
        : entry.format === 'collection'
          ? 'TTC'
          : undefined;

  const showSecondaryFamily =
    normalizeFontKey(entry.displayName) !== normalizeFontKey(entry.family);

  const weightLabel = entry.weightRange
    ? tt('可调字重 {min}-{max}', 'Weights {min}-{max}', {
        min: Math.round(entry.weightRange[0]),
        max: Math.round(entry.weightRange[1]),
      })
    : formatFontWeightShort(entry.weight, locale);

  const metaParts = [
    showSecondaryFamily ? entry.family : null,
    sourceTag,
    `${weightLabel}${entry.style === 'italic' ? ` · ${tt('斜体', 'Italic')}` : ''}`,
    formatTag ?? null,
  ].filter(Boolean);

  return (
    <div
      ref={cardRef}
      role="option"
      aria-selected={selected}
      data-font-selected={selected ? 'true' : undefined}
      tabIndex={0}
      className={`zrjd-font-popover-row${selected ? ' is-selected' : ''}`}
      style={{ cursor: busy ? 'wait' : 'pointer' }}
      onClick={() => {
        if (!busy) onSelectEntry(entry);
      }}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !busy) {
          e.preventDefault();
          onSelectEntry(entry);
        }
      }}
    >
      <div className="zrjd-font-popover-row-main">
        <div
          className="zrjd-font-popover-sample"
          style={{
            fontFamily: previewFontFamily,
            fontWeight: effectivePreviewWeight,
            fontStyle: entry.style ?? 'normal',
            opacity: loaded || entry.category === 'system' ? 1 : 0.88,
          }}
        >
          {entry.displayName}
        </div>
        <div className="zrjd-font-popover-meta">{metaParts.join(' · ')}</div>
      </div>

      <div className="zrjd-font-popover-row-actions">
        {selected && <Check size={13} className="zrjd-font-popover-check" aria-hidden="true" />}
        <button
          type="button"
          className="zrjd-icon-btn zrjd-font-popover-icon-btn"
          aria-label={favorite ? tt('取消收藏', 'Remove from favorites') : tt('收藏字体', 'Add to favorites')}
          aria-pressed={favorite}
          title={favorite ? tt('取消收藏', 'Unfavorite') : tt('收藏字体', 'Favorite')}
          onClick={(e) => {
            e.stopPropagation();
            onToggleFavorite(entry);
          }}
          style={{
            color: favorite ? 'var(--warn, #e6b84c)' : 'var(--text-muted)',
          }}
        >
          <Star size={13} fill={favorite ? 'currentColor' : 'none'} />
        </button>

        {entry.category === 'imported' && entry.fontAssetId && onDeleteImported && (
          <button
            type="button"
            className="zrjd-icon-btn zrjd-font-popover-icon-btn zrjd-btn-danger"
            aria-label={tt('移除已导入字体', 'Delete imported font')}
            title={tt('从全局字体库移除', 'Remove from imported library')}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              onDeleteImported(entry);
            }}
          >
            <Trash2 size={13} />
          </button>
        )}
      </div>
    </div>
  );
});

interface UseFontPickerControllerArgs {
  open: boolean;
  value?: string;
  fontAssetId?: string | null;
  decodeBaseUrl?: string;
  decodeToken?: string;
  onSelect: (choice: FontSelectionResult) => void;
  onClose: () => void;
  closeOnSelect: boolean;
}

function useFontPickerController({
  open,
  value = '',
  fontAssetId,
  decodeBaseUrl,
  decodeToken,
  onSelect,
  onClose,
  closeOnSelect,
}: UseFontPickerControllerArgs) {
  const { tt } = useT();
  const [activeTab, setActiveTab] = useState<FontTabId>('builtin');
  const [query, setQuery] = useState('');
  const [resolvedEndpoint, setResolvedEndpoint] = useState<{ baseUrl: string; token: string }>({
    baseUrl: decodeBaseUrl ?? '',
    token: decodeToken ?? '',
  });
  const [importedRevision, setImportedRevision] = useState(0);
  const [systemRevision, setSystemRevision] = useState(0);
  const [systemLoaded, setSystemLoaded] = useState(false);
  const [systemLoading, setSystemLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [confirmDeleteFont, setConfirmDeleteFont] = useState<FontSearchEntry | null>(null);
  const [favorites, setFavorites] = useState<string[]>(() => sharedFontRegistry.getFavoriteFonts());
  const [recent, setRecent] = useState<string[]>(() => sharedFontRegistry.getRecentFonts());
  const wasOpenRef = useRef(false);

  const effectiveBaseUrl = decodeBaseUrl ?? resolvedEndpoint.baseUrl;
  const effectiveToken = decodeToken ?? resolvedEndpoint.token;

  const refreshImportedFonts = useCallback(
    async (baseOverride?: string, tokenOverride?: string) => {
      const bridge = getFontBridge();
      if (!bridge?.listImportedFonts) return;
      try {
        const records = await bridge.listImportedFonts();
        if (Array.isArray(records)) {
          sharedFontRegistry.registerImportedFonts(
            records,
            baseOverride ?? effectiveBaseUrl,
            tokenOverride ?? effectiveToken,
          );
          setImportedRevision((v) => v + 1);
        }
      } catch {
        // Ignore if main process font store is unavailable
      }
    },
    [effectiveBaseUrl, effectiveToken],
  );

  const loadSystemFonts = useCallback(async (forceRefresh = false) => {
    const bridge = getFontBridge();
    if (!bridge?.listSystemFonts) {
      setSystemLoaded(true);
      return;
    }
    setSystemLoading(true);
    setErrorMessage(null);
    try {
      const raw = await bridge.listSystemFonts(forceRefresh);
      const list = Array.isArray(raw) ? raw : (raw?.fonts ?? raw?.faces ?? []);
      const mapped: SystemFontEntry[] = list
        .filter((item) => Boolean(item && typeof item.family === 'string' && item.family))
        .map((item) => ({
          family: item.family,
          fullName: item.fullName,
          postscriptName: item.postscriptName,
          path: item.path ?? item.family,
          format: item.format ?? 'truetype',
          weight: item.weight,
          style: item.style,
          faceIndex: item.faceIndex,
          aliases: item.aliases,
        }));
      sharedFontRegistry.registerSystemFonts(mapped);
      setSystemLoaded(true);
      setSystemRevision((v) => v + 1);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : tt('读取本机系统字体失败', 'Failed to scan system fonts'),
      );
    } finally {
      setSystemLoading(false);
    }
  }, [tt]);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      setConfirmDeleteFont(null);
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    sharedFontRegistry.registerBundledFonts();
    setFavorites(sharedFontRegistry.getFavoriteFonts());
    setRecent(sharedFontRegistry.getRecentFonts());
    setStatusMessage(null);
    setErrorMessage(null);
    if (justOpened) {
      setQuery('');
      if (fontAssetId) {
        setActiveTab('imported');
      } else if (value) {
        const builtinHit = sharedFontRegistry
          .searchFonts('', 'builtin')
          .some((e) => e.family === value || e.id === value);
        if (builtinHit) {
          setActiveTab('builtin');
        } else {
          const importedHit = sharedFontRegistry
            .searchFonts('', 'imported')
            .some((e) => e.family === value || e.id === value);
          if (importedHit) {
            setActiveTab('imported');
          } else {
            setActiveTab('system');
          }
        }
      } else {
        setActiveTab('builtin');
      }
    }

    let active = true;
    const bootstrap = async () => {
      let base = decodeBaseUrl ?? '';
      let tok = decodeToken ?? '';
      if (!base && typeof window !== 'undefined' && window.zrjdApi?.getRuntimeConfig) {
        try {
          const cfg = await window.zrjdApi.getRuntimeConfig();
          base = cfg.decodeBaseUrl ?? '';
          tok = cfg.decodeToken ?? '';
          if (active) setResolvedEndpoint({ baseUrl: base, token: tok });
        } catch {
          // ignore
        }
      }
      if (active) {
        await refreshImportedFonts(base, tok);
      }
    };
    void bootstrap();
    return () => {
      active = false;
    };
  }, [open, value, fontAssetId, decodeBaseUrl, decodeToken, refreshImportedFonts]);

  useEffect(() => {
    if (!open || systemLoaded || systemLoading) return;
    if (
      activeTab === 'system' ||
      activeTab === 'favorites' ||
      activeTab === 'recent' ||
      query.trim().length > 0
    ) {
      void loadSystemFonts(false);
    }
  }, [open, activeTab, query, systemLoaded, systemLoading, loadSystemFonts]);

  const handleImportFiles = useCallback(async () => {
    const bridge = getFontBridge();
    if (!bridge?.importFontsDialog) {
      setErrorMessage(
        tt(
          '当前预览环境暂不支持批量导入本地字体，请在星火剪桌面端中使用。',
          'Batch font import is available in the desktop application.',
        ),
      );
      return;
    }
    setImporting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await bridge.importFontsDialog();
      if (!res || res.canceled) return;
      await refreshImportedFonts();
      setActiveTab('imported');
      setQuery('');

      const importedCount = res.imported?.length ?? 0;
      const skippedCount = res.skippedDuplicates ?? 0;
      const errCount = res.errors?.length ?? 0;

      if (importedCount > 0 || skippedCount > 0) {
        const parts: string[] = [];
        if (importedCount > 0) {
          parts.push(tt('已成功导入 {count} 个字体', 'Imported {count} font(s)', { count: importedCount }));
        }
        if (skippedCount > 0) {
          parts.push(tt('自动跳过 {count} 个重复字体', 'skipped {count} duplicate(s)', { count: skippedCount }));
        }
        setStatusMessage(parts.join('，'));
      }
      if (errCount > 0) {
        const firstErr = res.errors?.[0]?.error;
        setErrorMessage(
          firstErr
            ? tt('有 {count} 个文件无法读取：{reason}', '{count} file(s) failed: {reason}', {
                count: errCount,
                reason: firstErr,
              })
            : tt('有 {count} 个字体文件无法读取', '{count} font file(s) could not be read', {
                count: errCount,
              }),
        );
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : tt('导入字体失败，请检查文件格式', 'Failed to import font files'),
      );
    } finally {
      setImporting(false);
    }
  }, [refreshImportedFonts, tt]);

  const handleDeleteImported = useCallback(
    async (entry: FontSearchEntry) => {
      if (!entry.fontAssetId) return;
      const bridge = getFontBridge();
      setErrorMessage(null);
      try {
        if (bridge?.removeImportedFont) {
          await bridge.removeImportedFont(entry.fontAssetId);
        }
        sharedFontRegistry.unregisterImportedFont(entry.fontAssetId);
        await refreshImportedFonts();
        setImportedRevision((v) => v + 1);
        setStatusMessage(
          tt('已移除字体「{name}」', 'Removed "{name}"', { name: entry.displayName }),
        );
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : tt('移除字体失败', 'Failed to remove font'),
        );
      }
    },
    [refreshImportedFonts, tt],
  );

  const handleToggleFavorite = useCallback((entry: FontSearchEntry) => {
    const next = sharedFontRegistry.toggleFavoriteFont(entry.id);
    setFavorites(next);
  }, []);

  const handleSelectEntry = useCallback(
    (entry: FontSearchEntry) => {
      const nextRecent = sharedFontRegistry.recordRecentFont(entry.id);
      setRecent(nextRecent);
      void sharedFontRegistry
        .ensureFontLoaded(entry.family, entry.weight ?? 400, entry.fontAssetId)
        .catch(() => undefined);
      onSelect({
        fontFamily: entry.family,
        ...(entry.fontAssetId ? { fontAssetId: entry.fontAssetId } : {}),
        displayName: entry.displayName,
        source: entry.category,
        ...(typeof entry.weight === 'number' ? { weight: entry.weight } : {}),
        ...(entry.weightRange ? { weightRange: entry.weightRange } : {}),
      });
      if (closeOnSelect) {
        onClose();
      }
    },
    [onSelect, onClose, closeOnSelect],
  );

  const isSearching = query.trim().length > 0;

  const entries = useMemo(() => {
    void importedRevision;
    void systemRevision;
    void favorites;
    void recent;
    if (!isSearching) {
      return sharedFontRegistry.searchFonts('', activeTab);
    }
    const merged: FontSearchEntry[] = [];
    const seen = new Set<string>();
    for (const cat of ['imported', 'builtin', 'system'] as const) {
      for (const item of sharedFontRegistry.searchFonts(query, cat)) {
        const key = `${item.category}:${item.id}:${item.family}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
    }
    return merged;
  }, [query, isSearching, activeTab, importedRevision, systemRevision, favorites, recent]);

  const tabCounts = useMemo(() => {
    void importedRevision;
    void systemRevision;
    void favorites;
    void recent;
    return {
      builtin: sharedFontRegistry.searchFonts('', 'builtin').length,
      imported: sharedFontRegistry.searchFonts('', 'imported').length,
      system: sharedFontRegistry.searchFonts('', 'system').length,
      favorites: sharedFontRegistry.searchFonts('', 'favorites').length,
      recent: sharedFontRegistry.searchFonts('', 'recent').length,
    };
  }, [importedRevision, systemRevision, favorites, recent]);

  return {
    activeTab,
    setActiveTab,
    query,
    setQuery,
    systemLoading,
    importing,
    statusMessage,
    errorMessage,
    confirmDeleteFont,
    setConfirmDeleteFont,
    favorites,
    isSearching,
    entries,
    tabCounts,
    loadSystemFonts,
    handleImportFiles,
    handleDeleteImported,
    handleToggleFavorite,
    handleSelectEntry,
  };
}

export function FontPickerModal({
  open,
  value = '',
  fontAssetId,
  sampleText,
  previewWeight,
  onSelect,
  onClose,
  decodeBaseUrl,
  decodeToken,
}: FontPickerModalProps) {
  const { tt } = useT();
  const {
    activeTab,
    setActiveTab,
    query,
    setQuery,
    systemLoading,
    importing,
    statusMessage,
    errorMessage,
    confirmDeleteFont,
    setConfirmDeleteFont,
    favorites,
    isSearching,
    entries,
    tabCounts,
    loadSystemFonts,
    handleImportFiles,
    handleDeleteImported,
    handleToggleFavorite,
    handleSelectEntry,
  } = useFontPickerController({
    open,
    value,
    fontAssetId,
    decodeBaseUrl,
    decodeToken,
    onSelect,
    onClose,
    closeOnSelect: true,
  });

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const previewSample =
    sampleText?.trim() || tt('星火剪 · 视频字幕字体效果 Aa Bb 123', 'SparkCut · Font Sample Aa Bb 123');

  return (
    <div
      className="zrjd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tt('选择字体', 'Choose Font')}
      onClick={onClose}
    >
      <div
        className="zrjd-modal zrjd-modal-lg"
        style={{ width: 'min(760px, 94vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zrjd-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Type size={16} />
            <h3>{tt('选择字体', 'Choose Font')}</h3>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="zrjd-icon-btn zrjd-btn-sm"
              onClick={onClose}
              title={tt('关闭', 'Close')}
              aria-label={tt('关闭', 'Close')}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="zrjd-modal-body" style={{ gap: 10 }}>
          {/* Top search + batch import bar (uniform 40px height tier) */}
          <div className="zrjd-row-48" style={{ minHeight: 40, gap: 8, flexWrap: 'wrap' }}>
            <div style={{ position: 'relative', flex: '1 1 240px', minWidth: 200 }}>
              <Search
                size={14}
                style={{
                  position: 'absolute',
                  left: 11,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-muted)',
                  pointerEvents: 'none',
                }}
              />
              <input
                type="text"
                autoFocus
                className="zrjd-input"
                style={{ height: 40, paddingLeft: 32, paddingRight: query ? 30 : 12 }}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tt(
                  '搜索字体名、中文别名（思源黑体 / 得意黑 / 楷体）或文件名…',
                  'Search font name, alias (Noto / Smiley), or filename…',
                )}
                aria-label={tt('搜索字体', 'Search fonts')}
              />
              {query && (
                <button
                  type="button"
                  className="zrjd-icon-btn"
                  style={{
                    position: 'absolute',
                    right: 4,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    width: 28,
                    height: 28,
                  }}
                  aria-label={tt('清空搜索', 'Clear search')}
                  onClick={() => setQuery('')}
                >
                  <X size={13} />
                </button>
              )}
            </div>

            <button
              type="button"
              className="zrjd-btn zrjd-btn-primary"
              style={{ height: 40, padding: '0 14px' }}
              disabled={importing}
              onClick={() => void handleImportFiles()}
            >
              <FolderPlus size={15} />
              <span>
                {importing
                  ? tt('正在导入…', 'Importing…')
                  : tt('+ 批量导入字体 (.ttf / .otf / .ttc)', '+ Import Fonts (.ttf / .otf / .ttc)')}
              </span>
            </button>
          </div>

          {/* 5 Category tabs */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <SegmentedTabsContainer activeKey={isSearching ? '' : activeTab} className="zrjd-chip-group zrjd-seg-chip-group" role="tablist" aria-label={tt('字体分类', 'Font Categories')}>
              {TABS.map((tab) => {
                const selected = !isSearching && activeTab === tab.id;
                const count = tabCounts[tab.id];
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`zrjd-chip${selected ? ' active' : ''}`}
                    style={{ borderRadius: 999, fontWeight: selected ? 600 : 500 }}
                    onClick={() => {
                      if (isSearching) setQuery('');
                      setActiveTab(tab.id);
                    }}
                  >
                    {tt(tab.zh, tab.en)}
                    {count > 0 ? ` (${count})` : ''}
                  </button>
                );
              })}
            </SegmentedTabsContainer>

            {activeTab === 'system' && (
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                disabled={systemLoading}
                onClick={() => void loadSystemFonts(true)}
              >
                <RefreshCw size={13} />
                <span>{systemLoading ? tt('扫描中…', 'Scanning…') : tt('刷新本机字体', 'Refresh System')}</span>
              </button>
            )}
          </div>

          {statusMessage && (
            <div className="zrjd-export-note" role="status">
              {statusMessage}
            </div>
          )}

          {errorMessage && (
            <div className="zrjd-warn-hint" role="alert">
              {errorMessage}
            </div>
          )}

          {/* Font preview list */}
          <div
            role="listbox"
            aria-label={tt('字体列表', 'Font List')}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              minHeight: 240,
              maxHeight: '50vh',
              overflowY: 'auto',
              paddingRight: 2,
            }}
          >
            {activeTab === 'system' && systemLoading && entries.length === 0 && (
              <div className="zrjd-empty-hint" style={{ textAlign: 'center', padding: 32 }}>
                {tt('正在扫描本机已安装的字体…', 'Scanning installed system fonts…')}
              </div>
            )}

            {entries.map((entry) => (
              <FontPreviewCard
                key={entry.id}
                entry={entry}
                selected={isEntrySelected(entry, value, fontAssetId)}
                favorite={isEntryFavorite(entry, favorites)}
                sampleText={previewSample}
                previewWeight={previewWeight}
                busy={importing}
                onSelectEntry={handleSelectEntry}
                onToggleFavorite={handleToggleFavorite}
                onDeleteImported={entry.category === 'imported' ? (item) => setConfirmDeleteFont(item) : undefined}
              />
            ))}

            {!systemLoading && entries.length === 0 && (
              <div className="zrjd-empty-hint" style={{ textAlign: 'center', padding: 32 }}>
                {query.trim()
                  ? tt('未找到匹配字体', 'No matching fonts')
                  : activeTab === 'imported'
                    ? tt('暂无已导入字体', 'No imported fonts')
                    : activeTab === 'favorites'
                      ? tt('暂无收藏字体', 'No favorite fonts')
                      : activeTab === 'recent'
                        ? tt('暂无最近使用字体', 'No recent fonts')
                        : tt('暂未发现可用的系统字体', 'No system fonts available')}
              </div>
            )}
          </div>

          {confirmDeleteFont && (
            <div
              role="alertdialog"
              aria-label={tt('移除字体确认', 'Confirm Font Removal')}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '9px 12px',
                borderRadius: 8,
                background: 'var(--bg-elevated)',
                border: '1px solid var(--danger)',
                fontSize: 12.5,
              }}
            >
              <span style={{ color: 'var(--text-primary)' }}>
                {tt('确定从全局字体库移除「{name}」吗？', 'Remove "{name}" from imported fonts?', {
                  name: confirmDeleteFont.displayName,
                })}
              </span>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  onClick={() => setConfirmDeleteFont(null)}
                >
                  {tt('取消', 'Cancel')}
                </button>
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
                  onClick={() => {
                    const target = confirmDeleteFont;
                    setConfirmDeleteFont(null);
                    void handleDeleteImported(target);
                  }}
                >
                  {tt('确认移除', 'Remove')}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="zrjd-modal-footer" style={{ justifyContent: 'flex-end', alignItems: 'center' }}>
          <button type="button" className="zrjd-btn zrjd-btn-sm" onClick={onClose}>
            {tt('关闭', 'Close')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function FontPickerDropdown({
  value = '',
  fontAssetId,
  placeholder,
  previewWeight,
  disabled = false,
  decodeBaseUrl,
  decodeToken,
  onSelect,
  'aria-label': ariaLabel,
  ...restProps
}: FontPickerDropdownProps) {
  const { tt } = useT();
  const [open, setOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
    maxHeight: number;
  }>({ top: 0, left: 0, width: 328, maxHeight: 420 });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const dataProps: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(restProps)) {
    if (k.startsWith('data-') && v !== undefined) {
      dataProps[k] = v;
    }
  }

  const closePopover = useCallback(() => {
    setOpen(false);
  }, []);

  const {
    activeTab,
    setActiveTab,
    query,
    setQuery,
    systemLoading,
    importing,
    statusMessage,
    errorMessage,
    confirmDeleteFont,
    setConfirmDeleteFont,
    favorites,
    isSearching,
    entries,
    tabCounts,
    loadSystemFonts,
    handleImportFiles,
    handleDeleteImported,
    handleToggleFavorite,
    handleSelectEntry,
  } = useFontPickerController({
    open,
    value,
    fontAssetId,
    decodeBaseUrl,
    decodeToken,
    onSelect,
    onClose: closePopover,
    closeOnSelect: false,
  });

  const updatePopoverPosition = useCallback((closeIfOutOfView = false) => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (closeIfOutOfView) {
      if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) {
        setOpen(false);
        return;
      }
      let anc: HTMLElement | null = trigger.parentElement;
      while (anc && anc !== document.body) {
        const cs = getComputedStyle(anc);
        if (/(auto|scroll|hidden|clip)/.test(cs.overflowY) || /(auto|scroll|hidden|clip)/.test(cs.overflowX)) {
          const pr = anc.getBoundingClientRect();
          if (
            pr.width > 0 &&
            pr.height > 0 &&
            (rect.bottom <= pr.top || rect.top >= pr.bottom || rect.right <= pr.left || rect.left >= pr.right)
          ) {
            setOpen(false);
            return;
          }
        }
        anc = anc.parentElement;
      }
    }

    const width = Math.min(vw - 16, Math.max(rect.width, 316), 360);
    let left = rect.right - width;
    if (left < 8) left = 8;
    if (left + width > vw - 8) left = Math.max(8, vw - width - 8);

    const spaceBelow = vh - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < 280 && spaceAbove > spaceBelow;
    const maxHeight = Math.min(480, Math.max(220, openUp ? spaceAbove : spaceBelow));

    const nextPos = openUp
      ? { bottom: Math.max(8, vh - rect.top + 6), left, width, maxHeight }
      : { top: Math.max(8, rect.bottom + 6), left, width, maxHeight };

    setPopoverPos((prev) =>
      prev.top === nextPos.top &&
      prev.bottom === nextPos.bottom &&
      prev.left === nextPos.left &&
      prev.width === nextPos.width &&
      prev.maxHeight === nextPos.maxHeight
        ? prev
        : nextPos,
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePopoverPosition(false);
    const raf = requestAnimationFrame(() => {
      updatePopoverPosition(false);
      const selectedEl = popoverRef.current?.querySelector<HTMLElement>('[data-font-selected="true"]');
      selectedEl?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, updatePopoverPosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleViewportChange = (e?: Event) => {
      if (e && e.target instanceof Node && popoverRef.current?.contains(e.target)) {
        return;
      }
      updatePopoverPosition(e?.type === 'scroll');
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('resize', handleViewportChange, { passive: true });
    window.addEventListener('scroll', handleViewportChange, { capture: true, passive: true });
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, updatePopoverPosition]);

  const popoverStyle: CSSProperties = {
    ...(popoverPos.top !== undefined ? { top: popoverPos.top } : {}),
    ...(popoverPos.bottom !== undefined ? { bottom: popoverPos.bottom } : {}),
    left: popoverPos.left,
    width: popoverPos.width,
    maxHeight: popoverPos.maxHeight,
  };

  const displayLabel = value?.trim() || placeholder || tt('选择字体', 'Choose Font');

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={`zrjd-pill-select zrjd-select-sm zrjd-pill-select-sm zrjd-font-picker-trigger${open ? ' is-open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel ?? tt('选择字体', 'Choose Font')}
        title={displayLabel}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        {...dataProps}
      >
        <span className="zrjd-pill-select-value">{displayLabel}</span>
        <ChevronDown size={13} className="zrjd-pill-select-chevron" aria-hidden="true" />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            className="zrjd-popover zrjd-font-popover"
            role="dialog"
            aria-label={tt('选择字体', 'Choose Font')}
            style={popoverStyle}
          >
            <div className="zrjd-font-popover-header">
              <div className="zrjd-font-popover-search-wrap">
                <Search
                  size={13}
                  style={{
                    position: 'absolute',
                    left: 9,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--text-muted)',
                    pointerEvents: 'none',
                  }}
                />
                <input
                  type="text"
                  className="zrjd-input zrjd-font-popover-search"
                  style={{ paddingRight: query ? 26 : 9 }}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={tt('搜索字体名、别名…', 'Search fonts…')}
                  aria-label={tt('搜索字体', 'Search fonts')}
                />
                {query && (
                  <button
                    type="button"
                    className="zrjd-icon-btn"
                    style={{
                      position: 'absolute',
                      right: 2,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      width: 22,
                      height: 22,
                    }}
                    aria-label={tt('清空搜索', 'Clear search')}
                    onClick={() => setQuery('')}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm zrjd-font-popover-import-btn"
                title={tt('批量导入字体 (.ttf / .otf / .ttc)', 'Import Fonts (.ttf / .otf / .ttc)')}
                disabled={importing}
                onClick={() => void handleImportFiles()}
              >
                <FolderPlus size={13} />
                <span>{importing ? tt('导入中…', 'Importing…') : tt('导入', 'Import')}</span>
              </button>

              <button
                type="button"
                className="zrjd-icon-btn zrjd-font-popover-close-btn"
                onClick={closePopover}
                title={tt('关闭', 'Close')}
                aria-label={tt('关闭', 'Close')}
              >
                <X size={13} />
              </button>
            </div>

            <div className="zrjd-font-popover-tabs-row">
              <SegmentedTabsContainer activeKey={isSearching ? '' : activeTab} className="zrjd-font-popover-tabs zrjd-seg-chip-group" role="tablist" aria-label={tt('字体分类', 'Font Categories')}>
                {COMPACT_TABS.map((tab) => {
                  const selected = !isSearching && activeTab === tab.id;
                  const count = tabCounts[tab.id];
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={`zrjd-chip zrjd-font-popover-tab${selected ? ' active' : ''}`}
                      style={{ fontWeight: selected ? 600 : 500 }}
                      onClick={() => {
                        if (isSearching) setQuery('');
                        setActiveTab(tab.id);
                      }}
                    >
                      {tt(tab.zh, tab.en)}
                      {count > 0 ? ` (${count})` : ''}
                    </button>
                  );
                })}
              </SegmentedTabsContainer>

              {activeTab === 'system' && (
                <button
                  type="button"
                  className="zrjd-icon-btn zrjd-font-popover-icon-btn"
                  disabled={systemLoading}
                  title={tt('刷新本机字体', 'Refresh System Fonts')}
                  aria-label={tt('刷新本机字体', 'Refresh System Fonts')}
                  onClick={() => void loadSystemFonts(true)}
                >
                  <RefreshCw size={12} className={systemLoading ? 'zrjd-icon-spin' : undefined} />
                </button>
              )}
            </div>

            {statusMessage && (
              <div className="zrjd-export-note" role="status" style={{ padding: '5px 8px', fontSize: 11.5 }}>
                {statusMessage}
              </div>
            )}

            {errorMessage && (
              <div className="zrjd-warn-hint" role="alert" style={{ padding: '5px 8px', fontSize: 11.5 }}>
                {errorMessage}
              </div>
            )}

            <div
              className="zrjd-font-popover-list"
              role="listbox"
              aria-label={tt('字体列表', 'Font List')}
            >
              {activeTab === 'system' && systemLoading && entries.length === 0 && (
                <div className="zrjd-empty-hint" style={{ textAlign: 'center', padding: 24 }}>
                  {tt('正在扫描本机已安装的字体…', 'Scanning installed system fonts…')}
                </div>
              )}

              {entries.map((entry) => (
                <FontCompactRow
                  key={entry.id}
                  entry={entry}
                  selected={isEntrySelected(entry, value, fontAssetId)}
                  favorite={isEntryFavorite(entry, favorites)}
                  previewWeight={previewWeight}
                  busy={importing}
                  onSelectEntry={handleSelectEntry}
                  onToggleFavorite={handleToggleFavorite}
                  onDeleteImported={entry.category === 'imported' ? (item) => setConfirmDeleteFont(item) : undefined}
                />
              ))}

              {!systemLoading && entries.length === 0 && (
                <div className="zrjd-empty-hint" style={{ textAlign: 'center', padding: 24 }}>
                  {query.trim()
                    ? tt('未找到匹配字体', 'No matching fonts')
                    : activeTab === 'imported'
                      ? tt('暂无已导入字体', 'No imported fonts')
                      : activeTab === 'favorites'
                        ? tt('暂无收藏字体', 'No favorite fonts')
                        : activeTab === 'recent'
                          ? tt('暂无最近使用字体', 'No recent fonts')
                          : tt('暂未发现可用的系统字体', 'No system fonts available')}
                </div>
              )}
            </div>

            {confirmDeleteFont && (
              <div
                role="alertdialog"
                aria-label={tt('移除字体确认', 'Confirm Font Removal')}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '7px 9px',
                  borderRadius: 8,
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--danger)',
                  fontSize: 11.5,
                  flexShrink: 0,
                }}
              >
                <span style={{ color: 'var(--text-primary)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {tt('移除「{name}」？', 'Remove "{name}"?', {
                    name: confirmDeleteFont.displayName,
                  })}
                </span>
                <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-sm"
                    onClick={() => setConfirmDeleteFont(null)}
                  >
                    {tt('取消', 'Cancel')}
                  </button>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
                    onClick={() => {
                      const target = confirmDeleteFont;
                      setConfirmDeleteFont(null);
                      void handleDeleteImported(target);
                    }}
                  >
                    {tt('移除', 'Remove')}
                  </button>
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
