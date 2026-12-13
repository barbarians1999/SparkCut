import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  Check,
  Cpu,
  Download,
  ExternalLink,
  Film,
  FolderPlus,
  HardDrive,
  Keyboard,
  Languages,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sun,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import type {
  CapabilityStatus,
  CloseBehaviorPref,
  DownloadUpdateResult,
  LocalAiCapability,
  ReleaseUpdateInfo,
  UpdateProgressEvent,
} from '../types';
import { useT } from '../i18n/locale';
import { PillSelect } from './ui/PillSelect';
import { SegmentedTabsContainer, SlideTabPanel } from './ui/SegmentedTabs';
import { useShortcuts, type ShortcutPreset } from '../shortcuts';
import {
  SKIN_FAMILIES,
  getSkinTokens,
  useSkin,
  type SkinFamily,
  type SkinModePref,
} from '../theme/skins';
import { FontPickerModal } from './FontPickerModal';

export type SettingsTab =
  | 'appearance'
  | 'shortcuts'
  | 'proxy'
  | 'fonts'
  | 'ai'
  | 'updates';

export interface AppSettingsState {
  skinFamily: SkinFamily;
  skinModePref: SkinModePref;
  locale: 'zh' | 'en';
  previewQualityMode: 'smooth' | 'original';
  proxyResolution: '720p' | '540p';
  proxyMaxGb: number;
  proxyTtlDays: number;
  disabledAiCapabilities?: LocalAiCapability[];
  updateRepoOverride?: string;
  closeBehavior?: CloseBehaviorPref;
  autoCheckUpdate?: boolean;
}

export interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  projectId?: string;
  initialUpdateInfo?: ReleaseUpdateInfo | null;
  onUpdateInfoChange?: (info: ReleaseUpdateInfo | null) => void;
  onClose: () => void;
  onOpenShortcuts?: () => void;
  onOpenMcpGuide?: () => void;
  onToast?: (msg: string) => void;
}

interface NormalizedProxyStats {
  proxyCount: number;
  proxyBytes: number;
  proxyMaxBytes: number;
  timelineBytes: number;
  orphanCount: number;
  orphanBytes: number;
}

interface ImportedFontSummary {
  id: string;
  family: string;
  fullName?: string;
  sourceFilename?: string;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(2)} GB`;
  if (bytes >= mib) return `${(bytes / mib).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function normalizeProxyStats(raw: Record<string, any> | null | undefined): NormalizedProxyStats | null {
  if (!raw) return null;
  const proxies = raw.proxies ?? raw.proxy ?? {};
  const filmstrips = raw.filmstrips ?? {};
  const waveforms = raw.waveforms ?? {};
  const timeline = raw.timeline ?? {};
  const orphan = raw.orphanTmp ?? {};
  return {
    proxyCount: Number(proxies.count ?? 0),
    proxyBytes: Number(proxies.bytes ?? 0),
    proxyMaxBytes: Number(proxies.maxBytes ?? 10 * 1024 * 1024 * 1024),
    timelineBytes:
      Number(timeline.bytes ?? 0) ||
      Number(filmstrips.bytes ?? 0) + Number(waveforms.bytes ?? 0),
    orphanCount: Number(orphan.count ?? 0),
    orphanBytes: Number(orphan.bytes ?? 0),
  };
}

export function SettingsModal({
  open,
  initialTab = 'appearance',
  initialUpdateInfo = null,
  onUpdateInfoChange,
  onClose,
  onOpenShortcuts,
  onToast,
}: SettingsModalProps) {
  const { locale, setLocale, tt } = useT();
  const { family, modePref, resolvedMode, setFamily, setModePref } = useSkin();
  const { preset, setPreset, conflicts } = useShortcuts();

  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [settings, setSettings] = useState<AppSettingsState>({
    skinFamily: family,
    skinModePref: modePref,
    locale,
    previewQualityMode: 'smooth',
    proxyResolution: '720p',
    proxyMaxGb: 10,
    proxyTtlDays: 30,
    closeBehavior: 'ask',
    autoCheckUpdate: true,
  });
  const settingsRef = useRef<AppSettingsState>(settings);
  settingsRef.current = settings;
  const [stats, setStats] = useState<NormalizedProxyStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cacheNotice, setCacheNotice] = useState<string | null>(null);
  const [importedFonts, setImportedFonts] = useState<ImportedFontSummary[]>([]);
  const [showFontPicker, setShowFontPicker] = useState(false);
  const [aiCapabilities, setAiCapabilities] = useState<
    Partial<Record<LocalAiCapability, CapabilityStatus>>
  >({});
  const [aiLoading, setAiLoading] = useState(false);

  const [appVersion, setAppVersion] = useState('0.1.7');
  const [repoOverrideInput, setRepoOverrideInput] = useState('');
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateDownloading, setUpdateDownloading] = useState(false);
  const [updateApplying, setUpdateApplying] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<ReleaseUpdateInfo | null>(null);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressEvent | null>(null);
  const [downloadedUpdate, setDownloadedUpdate] = useState<DownloadUpdateResult | null>(null);
  const [updateNotice, setUpdateNotice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open || !initialUpdateInfo?.ok || !initialUpdateInfo.hasUpdate) return;
    setUpdateInfo((prev) => {
      if (prev?.ok && prev.hasUpdate && prev.latestVersion === initialUpdateInfo.latestVersion) {
        return prev;
      }
      return initialUpdateInfo;
    });
    setUpdateNotice((prev) =>
      prev ?? {
        ok: true,
        text: tt('发现新版本 v{ver}，可下载或前往 GitHub 查看。', 'New version v{ver} is available.', {
          ver: initialUpdateInfo.latestVersion,
        }),
      },
    );
  }, [open, initialUpdateInfo, tt]);

  const loadProxyStats = useCallback(async () => {
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.getProxyStats !== 'function') {
      setStats(null);
      return;
    }
    setStatsLoading(true);
    try {
      const raw = (await api.getProxyStats()) as Record<string, any>;
      setStats(normalizeProxyStats(raw));
    } catch {
      // ignore stats error
    } finally {
      setStatsLoading(false);
    }
  }, []);

  const loadFonts = useCallback(async () => {
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.listImportedFonts !== 'function') return;
    try {
      const list = (await api.listImportedFonts()) as ImportedFontSummary[];
      if (Array.isArray(list)) setImportedFonts(list);
    } catch {
      // ignore
    }
  }, []);

  const loadAiCapabilities = useCallback(async () => {
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.getAiCapabilities !== 'function') return;
    setAiLoading(true);
    try {
      const caps = (await api.getAiCapabilities()) as Partial<
        Record<LocalAiCapability, CapabilityStatus>
      >;
      if (caps && typeof caps === 'object') {
        setAiCapabilities(caps);
      }
    } catch {
      // ignore
    } finally {
      setAiLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.getAppSettings === 'function') {
      void api
        .getAppSettings()
        .then((res: Partial<AppSettingsState>) => {
          if (!res) return;
          setSettings((prev) => {
            const next: AppSettingsState = {
              ...prev,
              ...(res.previewQualityMode ? { previewQualityMode: res.previewQualityMode } : {}),
              ...(res.proxyResolution ? { proxyResolution: res.proxyResolution } : {}),
              ...(typeof res.proxyMaxGb === 'number' ? { proxyMaxGb: res.proxyMaxGb } : {}),
              ...(typeof res.proxyTtlDays === 'number' ? { proxyTtlDays: res.proxyTtlDays } : {}),
              ...(Array.isArray(res.disabledAiCapabilities)
                ? { disabledAiCapabilities: res.disabledAiCapabilities }
                : {}),
              ...(typeof res.updateRepoOverride === 'string'
                ? { updateRepoOverride: res.updateRepoOverride }
                : {}),
              ...(res.closeBehavior ? { closeBehavior: res.closeBehavior } : {}),
              ...(typeof res.autoCheckUpdate === 'boolean'
                ? { autoCheckUpdate: res.autoCheckUpdate }
                : {}),
            };
            settingsRef.current = next;
            return next;
          });
          if (typeof res.updateRepoOverride === 'string') {
            setRepoOverrideInput(res.updateRepoOverride);
          } else {
            setRepoOverrideInput('');
          }
        })
        .catch(() => {});
    }
    if (typeof api?.getRuntimeConfig === 'function') {
      void api
        .getRuntimeConfig()
        .then((cfg: { appVersion?: string }) => {
          if (cfg?.appVersion) setAppVersion(cfg.appVersion);
        })
        .catch(() => {});
    }
    void loadProxyStats();
    void loadFonts();
    void loadAiCapabilities();
  }, [open, loadProxyStats, loadFonts, loadAiCapabilities]);

  useEffect(() => {
    if (!open) return;
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.onUpdateProgress !== 'function') return;
    const unsub = api.onUpdateProgress((ev: UpdateProgressEvent) => {
      setUpdateProgress(ev);
    });
    return typeof unsub === 'function' ? unsub : undefined;
  }, [open]);

  useEffect(() => {
    if (!open || showFontPicker) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, showFontPicker, onClose]);

  const persistAppSettings = async (patch: Partial<AppSettingsState>) => {
    const next = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    setSettings((prev) => {
      const merged = { ...prev, ...patch };
      settingsRef.current = merged;
      return merged;
    });
    try {
      localStorage.setItem('zrjd.appSettings', JSON.stringify(next));
    } catch {
      // ignore
    }
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.updateAppSettings === 'function') {
      try {
        await api.updateAppSettings(patch);
      } catch {
        // ignore
      }
    }
    if (
      patch.proxyResolution !== undefined ||
      patch.proxyMaxGb !== undefined ||
      patch.proxyTtlDays !== undefined
    ) {
      void loadProxyStats();
    }
  };

  const handleCleanupCache = async (scope: 'inactive' | 'all') => {
    if (cleaning) return;
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.cleanupCaches !== 'function') {
      setCacheNotice(tt('缓存清理接口正在连接中，保存后可刷新查看。', 'Cache cleanup will take effect after integration.'));
      return;
    }
    setCleaning(true);
    setCacheNotice(null);
    try {
      const res = (await api.cleanupCaches(scope)) as { removed?: number; freedBytes?: number };
      const removed = Number(res?.removed ?? 0);
      const freed = Number(res?.freedBytes ?? 0);
      const msg =
        removed > 0
          ? tt('已清理 {count} 个缓存文件，释放 {size}', 'Cleaned {count} cache file(s), freed {size}', {
              count: removed,
              size: formatBytes(freed),
            })
          : tt('当前没有可清理的缓存文件', 'No cache files needed cleanup');
      setCacheNotice(msg);
      onToast?.(msg);
      await loadProxyStats();
    } catch (err) {
      setCacheNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setCleaning(false);
    }
  };

  const handleImportFonts = async () => {
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.importFontsDialog !== 'function') {
      setShowFontPicker(true);
      return;
    }
    try {
      const res = (await api.importFontsDialog()) as {
        canceled?: boolean;
        imported?: ImportedFontSummary[];
      } | null;
      if (res && !res.canceled) {
        const n = res.imported?.length ?? 0;
        onToast?.(tt('已导入 {n} 个本地字体，所有工程通用', 'Imported {n} font(s) globally', { n }));
        await loadFonts();
      }
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err));
    }
  };

  if (!open) return null;

  const navTabs: Array<{ id: SettingsTab; label: string; icon: typeof Settings }> = [
    { id: 'appearance', label: tt('外观与语言', 'Appearance'), icon: Palette },
    { id: 'shortcuts', label: tt('快捷键', 'Shortcuts'), icon: Keyboard },
    { id: 'proxy', label: tt('流畅代理与缓存', 'Proxy & Cache'), icon: HardDrive },
    { id: 'fonts', label: tt('本地字体', 'Local Fonts'), icon: Type },
    { id: 'ai', label: tt('本地智能', 'Local AI'), icon: Cpu },
    { id: 'updates', label: tt('软件更新', 'Updates'), icon: ArrowUpCircle },
  ];

  const aiCapabilityRows: Array<{
    id: LocalAiCapability;
    label: string;
    desc: string;
  }> = [
    {
      id: 'asr',
      label: tt('语音转字幕', 'Speech Transcription'),
      desc: tt('离线生成逐字时间轴与字幕', 'Generate word-level captions offline'),
    },
    {
      id: 'beat',
      label: tt('音乐节拍分析', 'Music Beat Analysis'),
      desc: tt('识别音乐节拍与重音落点', 'Detect tempo, beats, and downbeats'),
    },
    {
      id: 'semantic',
      label: tt('素材画面检索', 'Semantic Media Search'),
      desc: tt('按画面语义描述搜索本地素材', 'Search local media by meaning'),
    },
    {
      id: 'tracking',
      label: tt('画面目标追踪', 'Object Motion Tracking'),
      desc: tt('自动跟踪画面主体区域位移', 'Track a selected region across frames'),
    },
    {
      id: 'scene',
      label: tt('镜头自动切分', 'Scene Cut Detection'),
      desc: tt('自动识别视频中的镜头切换点', 'Detect shot cuts in video clips'),
    },
    {
      id: 'silence',
      label: tt('静音片段检测', 'Silence Detection'),
      desc: tt('识别音频中的停顿与气口区间', 'Detect silent intervals in speech'),
    },
  ];

  const handleToggleAiCapability = async (cap: LocalAiCapability, enabled: boolean) => {
    const current = new Set(settings.disabledAiCapabilities ?? []);
    if (enabled) {
      current.delete(cap);
    } else {
      current.add(cap);
    }
    await persistAppSettings({ disabledAiCapabilities: [...current] });
    await loadAiCapabilities();
  };

  const handleCheckUpdate = async () => {
    if (updateChecking) return;
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.checkUpdate !== 'function') {
      setUpdateNotice({
        ok: false,
        text: tt('当前运行环境暂不支持在线检查更新。', 'Update checking is unavailable in this environment.'),
      });
      return;
    }
    setUpdateChecking(true);
    setUpdateNotice(null);
    setDownloadedUpdate(null);
    setUpdateProgress(null);
    try {
      const repoOverride = repoOverrideInput.trim() || undefined;
      const res = (await api.checkUpdate({ repoOverride })) as ReleaseUpdateInfo;
      setUpdateInfo(res);
      onUpdateInfoChange?.(res);
      if (!res.ok) {
        setUpdateNotice({
          ok: false,
          text: res.error || tt('无法连接更新服务器，请检查网络后重试。', 'Unable to reach update server.'),
        });
      } else if (res.hasUpdate) {
        setUpdateNotice({
          ok: true,
          text: tt('发现新版本 v{ver}，下载时将自动核对安全指纹。', 'New version v{ver} is available.', {
            ver: res.latestVersion,
          }),
        });
      } else {
        setUpdateNotice({
          ok: true,
          text: tt('当前 v{ver} 已是最新版本。', 'You are already on the latest version (v{ver}).', {
            ver: res.currentVersion,
          }),
        });
      }
    } catch (err) {
      setUpdateNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setUpdateChecking(false);
    }
  };

  const handleDownloadUpdate = async () => {
    if (updateDownloading) return;
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.downloadUpdate !== 'function') return;
    setUpdateDownloading(true);
    setUpdateNotice(null);
    try {
      const repoOverride = repoOverrideInput.trim() || undefined;
      const res = (await api.downloadUpdate({ repoOverride })) as DownloadUpdateResult;
      setDownloadedUpdate(res);
      const msg = tt(
        '新版本安装包已下载并通过安全校验，可点击“立即安装并重启”。',
        'Update downloaded and verified. Click Install & Restart when ready.',
      );
      setUpdateNotice({ ok: true, text: msg });
      onToast?.(msg);
    } catch (err) {
      setDownloadedUpdate(null);
      setUpdateNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setUpdateDownloading(false);
    }
  };

  const handleApplyUpdate = async () => {
    if (updateApplying) return;
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.applyUpdate !== 'function') return;
    setUpdateApplying(true);
    setUpdateNotice(null);
    try {
      const res = (await api.applyUpdate()) as { ok?: boolean; message?: string };
      setUpdateNotice({
        ok: Boolean(res?.ok),
        text: res?.message || tt('正在安装更新并准备重启…', 'Applying update and restarting…'),
      });
    } catch (err) {
      setUpdateNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setUpdateApplying(false);
    }
  };

  const proxyPct =
    stats && stats.proxyMaxBytes > 0
      ? Math.min(100, Math.round((stats.proxyBytes / stats.proxyMaxBytes) * 100))
      : 0;

  return (
    <>
      <div
        className="zrjd-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label={tt('软件设置', 'Settings')}
        onClick={onClose}
      >
        <div
          className="zrjd-modal zrjd-modal-lg"
          style={{ width: 'min(760px, 94vw)' }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="zrjd-modal-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Settings size={16} color="var(--accent)" />
              <h3>{tt('偏好设置', 'Preferences')}</h3>
            </div>
            <button
              type="button"
              className="zrjd-icon-btn zrjd-btn-sm"
              onClick={onClose}
              aria-label={tt('关闭', 'Close')}
            >
              <X size={15} />
            </button>
          </div>

          <SegmentedTabsContainer
            activeKey={tab}
            style={{
              display: 'flex',
              gap: 6,
              padding: '10px 16px',
              borderBottom: '1px solid var(--border-subtle)',
              flexWrap: 'wrap',
            }}
          >
            {navTabs.map((tItem) => {
              const Icon = tItem.icon;
              const active = tab === tItem.id;
              return (
                <button
                  key={tItem.id}
                  type="button"
                  className={`zrjd-chip ${active ? 'active' : ''}`}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, padding: '6px 12px' }}
                  onClick={() => setTab(tItem.id)}
                >
                  <Icon size={13} />
                  <span>{tItem.label}</span>
                </button>
              );
            })}
          </SegmentedTabsContainer>

          <div className="zrjd-modal-body" style={{ minHeight: 320 }}>
            <SlideTabPanel tabKey={tab} tabOrder={navTabs.map((n) => n.id)}>
            {tab === 'appearance' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{tt('明暗模式', 'Appearance Mode')}</span>
                  <div className="zrjd-chip-group">
                    {(
                      [
                        { id: 'system', label: tt('跟随系统', 'System'), icon: Monitor },
                        { id: 'dark', label: tt('深色夜间', 'Dark'), icon: Moon },
                        { id: 'light', label: tt('浅色日间', 'Light'), icon: Sun },
                      ] as const
                    ).map((m) => {
                      const MIcon = m.icon;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className={`zrjd-chip ${modePref === m.id ? 'active' : ''}`}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                          onClick={() => {
                            setModePref(m.id);
                            void persistAppSettings({ skinModePref: m.id });
                          }}
                        >
                          <MIcon size={13} />
                          {m.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{tt('界面风格皮肤', 'Theme Family')}</span>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8 }}>
                    {SKIN_FAMILIES.map((item) => {
                      const tokens = getSkinTokens(item.id, resolvedMode);
                      const active = family === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            setFamily(item.id);
                            void persistAppSettings({ skinFamily: item.id });
                          }}
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 6,
                            padding: 10,
                            borderRadius: 8,
                            textAlign: 'left',
                            cursor: 'pointer',
                            background: active ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                            border: active
                              ? '1.5px solid var(--accent)'
                              : '1px solid var(--border-subtle)',
                            color: 'var(--text-primary)',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                            <strong style={{ fontSize: 12.5 }}>
                              {locale === 'en' ? item.nameEn : item.nameZh}
                            </strong>
                            {active && <Check size={14} color="var(--accent)" />}
                          </div>
                          <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                            {locale === 'en' ? item.taglineEn : item.taglineZh}
                          </span>
                          <div style={{ display: 'flex', gap: 5, marginTop: 2 }}>
                            <span style={{ width: 14, height: 14, borderRadius: 99, background: tokens.bg, border: '1px solid var(--border-strong)' }} />
                            <span style={{ width: 14, height: 14, borderRadius: 99, background: tokens.panelAlt, border: '1px solid var(--border-strong)' }} />
                            <span style={{ width: 14, height: 14, borderRadius: 99, background: tokens.accent }} />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <Languages size={13} />
                    {tt('界面语言', 'Language')}
                  </span>
                  <div className="zrjd-chip-group">
                    <button
                      type="button"
                      className={`zrjd-chip ${locale === 'zh' ? 'active' : ''}`}
                      onClick={() => {
                        setLocale('zh');
                        void persistAppSettings({ locale: 'zh' });
                      }}
                    >
                      简体中文
                    </button>
                    <button
                      type="button"
                      className={`zrjd-chip ${locale === 'en' ? 'active' : ''}`}
                      onClick={() => {
                        setLocale('en');
                        void persistAppSettings({ locale: 'en' });
                      }}
                    >
                      English
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{tt('关闭主窗口时', 'When Closing Window')}</span>
                  <div className="zrjd-chip-group">
                    {(
                      [
                        { id: 'ask', label: tt('每次询问', 'Always Ask') },
                        { id: 'hide', label: tt('隐藏到后台', 'Hide to Background') },
                        { id: 'quit', label: tt('彻底关闭', 'Quit Completely') },
                      ] as Array<{ id: CloseBehaviorPref; label: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`zrjd-chip ${(settings.closeBehavior ?? 'ask') === opt.id ? 'active' : ''}`}
                        onClick={() => void persistAppSettings({ closeBehavior: opt.id })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {tab === 'shortcuts' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  {tt(
                    '选择熟悉的剪辑键位习惯，或进入快捷键面板自定义任意操作的键位。',
                    'Choose a built-in shortcut preset or customize individual keybindings.',
                  )}
                </div>
                <div className="zrjd-chip-group">
                  {(
                    [
                      { id: 'jianying', label: tt('剪映方案', 'Jianying') },
                      { id: 'premiere', label: tt('Premiere 方案', 'Premiere') },
                      { id: 'custom', label: tt('自定义方案', 'Custom') },
                    ] as Array<{ id: ShortcutPreset; label: string }>
                  ).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`zrjd-chip ${preset === p.id ? 'active' : ''}`}
                      onClick={() => setPreset(p.id)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                {conflicts.length > 0 && (
                  <div className="zrjd-warn-hint">
                    {tt('当前存在 {n} 组按键冲突，建议打开快捷键窗口调整。', '{n} shortcut conflict(s) detected.', {
                      n: conflicts.length,
                    })}
                  </div>
                )}
                {onOpenShortcuts && (
                  <div>
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                      onClick={() => {
                        onClose();
                        onOpenShortcuts();
                      }}
                    >
                      <Keyboard size={14} />
                      {tt('打开可视化快捷键改绑面板', 'Open Visual Shortcut Editor')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {tab === 'proxy' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>
                    {tt('预览画质与智能代理策略', 'Preview Quality & Smart Proxy')}
                  </strong>
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {tt('只影响剪辑预览流畅度，导出成片永远使用原片画质', 'Preview only — exports always use original media')}
                  </span>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <label className="zrjd-field">
                    <span>{tt('默认预览模式', 'Default Preview Mode')}</span>
                    <PillSelect
                      value={settings.previewQualityMode}
                      aria-label={tt('默认预览模式', 'Default Preview Mode')}
                      onChange={(val) =>
                        void persistAppSettings({
                          previewQualityMode: val === 'original' ? 'original' : 'smooth',
                        })
                      }
                      options={[
                        { value: 'smooth', label: tt('流畅模式（自动使用轻量化代理）', 'Smooth (Smart Proxy)') },
                        { value: 'original', label: tt('原片画质（始终直解原文件）', 'Original Quality') },
                      ]}
                    />
                  </label>

                  <label className="zrjd-field">
                    <span>{tt('流畅代理清晰度', 'Proxy Resolution')}</span>
                    <PillSelect
                      value={settings.proxyResolution}
                      aria-label={tt('流畅代理清晰度', 'Proxy Resolution')}
                      onChange={(val) =>
                        void persistAppSettings({
                          proxyResolution: val === '540p' ? '540p' : '720p',
                        })
                      }
                      options={[
                        { value: '720p', label: tt('720p（清晰流畅推荐）', '720p (Recommended)') },
                        { value: '540p', label: tt('540p（更省磁盘空间）', '540p (Save Space)') },
                      ]}
                    />
                  </label>

                  <label className="zrjd-field">
                    <span>{tt('代理缓存空间上限', 'Proxy Cache Limit')}</span>
                    <PillSelect
                      value={String(settings.proxyMaxGb)}
                      aria-label={tt('代理缓存空间上限', 'Proxy Cache Limit')}
                      onChange={(val) =>
                        void persistAppSettings({ proxyMaxGb: Number(val) || 10 })
                      }
                      options={[
                        { value: '5', label: '5 GB' },
                        { value: '10', label: tt('10 GB（推荐）', '10 GB (Recommended)') },
                        { value: '20', label: '20 GB' },
                        { value: '50', label: '50 GB' },
                      ]}
                    />
                  </label>

                  <label className="zrjd-field">
                    <span>{tt('自动清理过期代理', 'Auto-Clean Stale Proxies')}</span>
                    <PillSelect
                      value={String(settings.proxyTtlDays)}
                      aria-label={tt('自动清理过期代理', 'Auto-Clean Stale Proxies')}
                      onChange={(val) =>
                        void persistAppSettings({ proxyTtlDays: Number(val) })
                      }
                      options={[
                        { value: '7', label: tt('7 天未用自动清理', 'After 7 days unused') },
                        { value: '14', label: tt('14 天未用自动清理', 'After 14 days unused') },
                        { value: '30', label: tt('30 天未用自动清理（推荐）', 'After 30 days (Recommended)') },
                        { value: '0', label: tt('关闭按天自动清理', 'Never auto-delete') },
                      ]}
                    />
                  </label>
                </div>

                {/* Live Cache Usage Card */}
                <div
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  {statsLoading && !stats ? (
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {tt('正在统计缓存占用空间…', 'Calculating cache usage…')}
                    </span>
                  ) : stats ? (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                        <span>
                          <Film size={13} style={{ verticalAlign: '-2px', marginRight: 5 }} />
                          {tt('流畅代理缓存（{count} 个文件）', 'Smooth Proxies ({count} files)', {
                            count: stats.proxyCount,
                          })}
                        </span>
                        <span style={{ fontFamily: 'var(--font-mono)' }}>
                          {formatBytes(stats.proxyBytes)} / {formatBytes(stats.proxyMaxBytes)}
                        </span>
                      </div>
                      <div className="zrjd-progress-track">
                        <div className="zrjd-progress-fill" style={{ width: `${proxyPct}%` }} />
                      </div>
                      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        <span>
                          {tt('时间轴胶片缩略图与波形：{size}', 'Thumbnails & Waveforms: {size}', {
                            size: formatBytes(stats.timelineBytes),
                          })}
                        </span>
                        {stats.orphanCount > 0 && (
                          <span>
                            {tt('未完成临时残片：{size}', 'Orphan temp files: {size}', {
                              size: formatBytes(stats.orphanBytes),
                            })}
                          </span>
                        )}
                      </div>
                    </>
                  ) : (
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {tt('暂无代理缓存统计数据，导入大视频播放后会自动生成。', 'No proxy cache data yet.')}
                    </span>
                  )}

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-sm"
                      disabled={cleaning}
                      onClick={() => void handleCleanupCache('inactive')}
                    >
                      <Trash2 size={12} />
                      {cleaning ? tt('清理中…', 'Cleaning…') : tt('清理非当前工程缓存', 'Clean Inactive Cache')}
                    </button>
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-sm"
                      style={{ color: 'var(--danger)' }}
                      disabled={cleaning}
                      onClick={() => void handleCleanupCache('all')}
                    >
                      <Trash2 size={12} />
                      {tt('清空全部缓存', 'Clear All Cache')}
                    </button>
                  </div>
                  {cacheNotice && (
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{cacheNotice}</div>
                  )}
                </div>
              </div>
            )}

            {tab === 'fonts' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  {tt(
                    '导入的本地字体（.ttf / .otf / .ttc）会在所有工程之间通用，预览与导出画面保持一致。',
                    'Imported fonts (.ttf / .otf / .ttc) are shared across all projects for both preview and export.',
                  )}
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                    onClick={() => void handleImportFonts()}
                  >
                    <FolderPlus size={14} />
                    {tt('批量导入本地字体', 'Import Local Fonts')}
                  </button>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-sm"
                    onClick={() => setShowFontPicker(true)}
                  >
                    <Type size={14} />
                    {tt('打开字体库与收藏管理', 'Browse Font Library')}
                  </button>
                </div>

                <div
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <strong style={{ fontSize: 12 }}>
                    {tt('已导入全局字体 ({n})', 'Imported Global Fonts ({n})', {
                      n: importedFonts.length,
                    })}
                  </strong>
                  {importedFonts.length === 0 ? (
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {tt('尚未导入自定义字体；内置字体与系统字体已可直接使用。', 'No custom fonts imported yet.')}
                    </span>
                  ) : (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {importedFonts.map((f) => (
                        <span key={f.id} className="zrjd-badge">
                          {f.fullName || f.family}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {tab === 'ai' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <strong style={{ fontSize: 13 }}>
                      {tt('本地智能模型与状态', 'Local Smart Models & Status')}
                    </strong>
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {tt(
                        '所有智能能力运行在独立隔离服务中；未安装模型时仅对应增强功能不可用，不影响剪辑与导出。',
                        'Smart capabilities run in isolated services; missing models never block core editing or export.',
                      )}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="zrjd-btn zrjd-btn-sm"
                    disabled={aiLoading}
                    onClick={() => void loadAiCapabilities()}
                  >
                    <RefreshCw size={12} />
                    {aiLoading ? tt('检测中…', 'Checking…') : tt('刷新状态', 'Refresh')}
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {aiCapabilityRows.map((row) => {
                    const status = aiCapabilities[row.id];
                    const disabledByUser = (settings.disabledAiCapabilities ?? []).includes(row.id);
                    const available = Boolean(status?.available) && !disabledByUser;
                    const badgeText = disabledByUser
                      ? tt('已停用', 'Disabled')
                      : available
                        ? tt('可用', 'Ready')
                        : tt('不可用', 'Unavailable');
                    const statusText =
                      status?.reason ??
                      (available
                        ? row.desc
                        : tt(
                            '本地模型未安装，该增强功能不可用，不影响剪辑与导出',
                            'Local model not installed; core editing and export remain unaffected.',
                          ));
                    return (
                      <div
                        key={row.id}
                        style={{
                          padding: '10px 12px',
                          borderRadius: 8,
                          background: 'var(--bg-elevated)',
                          border: '1px solid var(--border-subtle)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: 12.5 }}>{row.label}</strong>
                            <span
                              className="zrjd-badge"
                              style={{
                                color: available ? 'var(--accent)' : 'var(--text-secondary)',
                              }}
                            >
                              {badgeText}
                            </span>
                            {typeof status?.workerPid === 'number' && status.workerPid > 0 && (
                              <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                                {tt('服务进程 #{pid}', 'Service #{pid}', { pid: status.workerPid })}
                              </span>
                            )}
                            {typeof status?.restarts === 'number' && (
                              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                {tt('重启 {n} 次', 'Restarts: {n}', { n: status.restarts })}
                              </span>
                            )}
                          </div>
                          <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                            {statusText}
                          </span>
                        </div>

                        <label
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            fontSize: 12,
                            cursor: 'pointer',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={!disabledByUser}
                            onChange={(e) => void handleToggleAiCapability(row.id, e.target.checked)}
                          />
                          <span>{disabledByUser ? tt('停用', 'Off') : tt('启用', 'On')}</span>
                        </label>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {tab === 'updates' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {/* Software Self-Update Card */}
                <div
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <strong style={{ fontSize: 13 }}>
                        {tt('软件检查与安全更新', 'Software Updates')}
                      </strong>
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {tt(
                          '直连官方发布源获取新版，下载后会自动比对 SHA-512 安全指纹并支持失败自动回滚。',
                          'Downloads directly from GitHub Releases with automatic SHA-512 verification and safe rollback.',
                        )}
                      </span>
                    </div>
                    <span className="zrjd-badge" style={{ fontFamily: 'var(--font-mono)' }}>
                      {tt('当前版本 v{ver}', 'Current v{ver}', { ver: appVersion })}
                    </span>
                  </div>

                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 7,
                      fontSize: 12,
                      color: 'var(--text-primary)',
                      cursor: 'pointer',
                      width: 'fit-content',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={settings.autoCheckUpdate !== false}
                      onChange={(e) => void persistAppSettings({ autoCheckUpdate: e.target.checked })}
                    />
                    <span>{tt('打开软件时自动检查 GitHub 更新', 'Check GitHub for updates on startup')}</span>
                  </label>

                  <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                    <label className="zrjd-field" style={{ flex: 1, minWidth: 220 }}>
                      <span>{tt('更新仓库地址（留空使用官方默认仓库）', 'Update Repository (Optional Override)')}</span>
                      <input
                        type="text"
                        className="zrjd-input zrjd-input-sm"
                        value={repoOverrideInput}
                        placeholder="barbarians1999/SparkCut"
                        onChange={(e) => setRepoOverrideInput(e.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-sm"
                      onClick={() =>
                        void persistAppSettings({
                          updateRepoOverride: repoOverrideInput.trim() || undefined,
                        })
                      }
                    >
                      {tt('保存更新源', 'Save Source')}
                    </button>
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                      disabled={updateChecking || updateDownloading}
                      onClick={() => void handleCheckUpdate()}
                    >
                      <RefreshCw size={13} />
                      {updateChecking ? tt('检查中…', 'Checking…') : tt('检查更新', 'Check for Updates')}
                    </button>
                  </div>

                  {updateInfo?.ok && updateInfo.hasUpdate && (
                    <div
                      style={{
                        padding: 10,
                        borderRadius: 6,
                        background: 'var(--bg-surface, var(--panel))',
                        border: '1px solid var(--border-subtle)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <strong style={{ fontSize: 12.5 }}>
                            {tt('发现新版本 v{ver}', 'Version v{ver} Available', {
                              ver: updateInfo.latestVersion,
                            })}
                          </strong>
                          {typeof updateInfo.size === 'number' && updateInfo.size > 0 && (
                            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                              {formatBytes(updateInfo.size)}
                            </span>
                          )}
                        </div>
                        <span
                          className="zrjd-badge"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            color: downloadedUpdate?.sha512Verified ? 'var(--success)' : 'var(--accent)',
                          }}
                        >
                          <ShieldCheck size={12} />
                          {downloadedUpdate?.sha512Verified
                            ? tt('SHA-512 安全校验通过', 'SHA-512 Verified')
                            : tt('支持 SHA-512 指纹校验', 'SHA-512 Protected')}
                        </span>
                      </div>

                      {updateProgress && (updateDownloading || updateProgress.percent > 0) && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <div className="zrjd-progress-track">
                            <div
                              className="zrjd-progress-fill"
                              style={{ width: `${Math.min(100, Math.round(updateProgress.percent))}%` }}
                            />
                          </div>
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {updateProgress.message || `${Math.round(updateProgress.percent)}%`}
                          </span>
                        </div>
                      )}

                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        {updateInfo.downloadUrl && updateInfo.sha512 ? (
                          !downloadedUpdate?.sha512Verified ? (
                            <button
                              type="button"
                              className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                              disabled={updateDownloading}
                              onClick={() => void handleDownloadUpdate()}
                            >
                              <Download size={13} />
                              {updateDownloading
                                ? tt('正在下载并校验…', 'Downloading & Verifying…')
                                : tt('下载并校验更新', 'Download & Verify Update')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                              disabled={updateApplying}
                              onClick={() => void handleApplyUpdate()}
                            >
                              <ArrowUpCircle size={13} />
                              {updateApplying
                                ? tt('正在启动安装…', 'Installing…')
                                : tt('立即安装并重启', 'Install Update & Restart')}
                            </button>
                          )
                        ) : (
                          updateInfo.releasePageUrl && (
                            <button
                              type="button"
                              className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                              onClick={() =>
                                void window.zrjdApi?.openExternalUrl?.(updateInfo.releasePageUrl!)
                              }
                            >
                              <ExternalLink size={13} />
                              {tt('前往 GitHub 下载', 'Open GitHub Release')}
                            </button>
                          )
                        )}
                        {updateInfo.downloadUrl && updateInfo.sha512 && updateInfo.releasePageUrl && (
                          <button
                            type="button"
                            className="zrjd-btn zrjd-btn-sm"
                            onClick={() =>
                              void window.zrjdApi?.openExternalUrl?.(updateInfo.releasePageUrl!)
                            }
                          >
                            <ExternalLink size={13} />
                            {tt('查看 GitHub 发布页', 'View on GitHub')}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {updateNotice && (
                    <div
                      style={{
                        fontSize: 12,
                        color: updateNotice.ok ? 'var(--text-secondary)' : 'var(--danger)',
                      }}
                    >
                      {updateNotice.text}
                    </div>
                  )}
                </div>
              </div>
            )}
            </SlideTabPanel>
          </div>

          <div className="zrjd-modal-footer">
            <button type="button" className="zrjd-btn zrjd-btn-sm zrjd-btn-primary" onClick={onClose}>
              {tt('完成', 'Done')}
            </button>
          </div>
        </div>
      </div>

      <FontPickerModal
        open={showFontPicker}
        onSelect={() => setShowFontPicker(false)}
        onClose={() => {
          setShowFontPicker(false);
          void loadFonts();
        }}
      />
    </>
  );
}
