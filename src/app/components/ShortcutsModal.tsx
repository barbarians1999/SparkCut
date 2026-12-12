import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Keyboard, RotateCcw, Search, X } from 'lucide-react';
import { useT } from '../i18n/locale';
import {
  SHORTCUT_ACTIONS,
  SHORTCUT_ACTION_BY_ID,
  SHORTCUT_CATEGORIES,
  comboFromKeyboardEvent,
  formatShortcutForDisplay,
  getCustomKeymap,
  isMacPlatform,
  useShortcuts,
  type BuiltinShortcutPreset,
  type ShortcutActionId,
  type ShortcutCategory,
  type ShortcutPreset,
} from '../shortcuts';

export interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const PRESET_OPTIONS: ReadonlyArray<{
  id: ShortcutPreset;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}> = [
  {
    id: 'jianying',
    labelZh: '剪映方案',
    labelEn: 'Jianying',
    descZh: 'A 选择 · B 切刀 · Ctrl+B 切分 · V 停用',
    descEn: 'A Select · B Blade · Ctrl+B Split · V Disable',
  },
  {
    id: 'premiere',
    labelZh: 'Premiere 方案',
    labelEn: 'Premiere',
    descZh: 'V 选择 · C 剃刀 · Ctrl+K 切分 · Shift+E 停用',
    descEn: 'V Select · C Razor · Ctrl+K Split · Shift+E Disable',
  },
  {
    id: 'custom',
    labelZh: '自定义',
    labelEn: 'Custom',
    descZh: '点击任意按键行可重新录制自己的操作键位',
    descEn: 'Click any shortcut pill to record a custom key combo',
  },
];

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
  const { locale, tt } = useT();
  const {
    preset,
    customBase,
    keymap,
    conflicts,
    setPreset,
    updateBinding,
    resetBinding,
    resetAll,
    isModified,
  } = useShortcuts();

  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<ShortcutCategory | 'all'>('all');
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);

  useEffect(() => {
    if (!open) {
      setRecordingId(null);
      return;
    }
    if (recordingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, recordingId, onClose]);

  useEffect(() => {
    if (!open || !recordingId) return;
    const onCapture = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecordingId(null);
        return;
      }
      const combo = comboFromKeyboardEvent(e);
      if (!combo) return;
      updateBinding(recordingId, combo);
      void window.zrjdApi?.updateAppSettings
        ?.({ shortcutPreset: 'custom', customKeymap: getCustomKeymap() })
        .catch(() => {});
      setRecordingId(null);
    };
    window.addEventListener('keydown', onCapture, true);
    return () => window.removeEventListener('keydown', onCapture, true);
  }, [open, recordingId, updateBinding]);

  const conflictPeersByAction = useMemo(() => {
    const map = new Map<ShortcutActionId, ShortcutActionId[]>();
    for (const c of conflicts) {
      for (const id of c.actionIds) {
        const peers = c.actionIds.filter((other) => other !== id);
        if (!peers.length) continue;
        const existing = map.get(id) ?? [];
        for (const p of peers) {
          if (!existing.includes(p)) existing.push(p);
        }
        map.set(id, existing);
      }
    }
    return map;
  }, [conflicts]);

  const filteredActions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return SHORTCUT_ACTIONS.filter((action) => {
      if (activeCategory !== 'all' && action.category !== activeCategory) return false;
      if (!q) return true;
      const displayKey = formatShortcutForDisplay(keymap[action.id] ?? '').toLowerCase();
      return (
        action.labelZh.toLowerCase().includes(q) ||
        action.labelEn.toLowerCase().includes(q) ||
        displayKey.includes(q)
      );
    });
  }, [activeCategory, query, keymap]);

  const modifiedCount = useMemo(
    () => SHORTCUT_ACTIONS.filter((a) => isModified(a.id)).length,
    [isModified],
  );

  if (!open) return null;

  const activePresetMeta =
    PRESET_OPTIONS.find((p) => p.id === preset) ?? PRESET_OPTIONS[0]!;
  const rawPresetDesc = locale === 'en' ? activePresetMeta.descEn : activePresetMeta.descZh;
  const presetDesc = isMacPlatform()
    ? rawPresetDesc.replace(/\b(Ctrl|Mod)\b/g, '⌘')
    : rawPresetDesc.replace(/\bMod\b/g, 'Ctrl');

  const actionTitle = (id: ShortcutActionId): string => {
    const def = SHORTCUT_ACTION_BY_ID[id];
    return locale === 'en' ? def.labelEn : def.labelZh;
  };

  return (
    <div
      className="zrjd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tt('快捷键设置', 'Keyboard Shortcuts')}
      onClick={onClose}
    >
      <div
        className="zrjd-modal zrjd-modal-lg"
        style={{ width: 'min(740px, 94vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zrjd-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Keyboard size={16} />
            <h3>{tt('快捷键设置', 'Keyboard Shortcuts')}</h3>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {tt('点击右侧按键即可改绑', 'Click any key pill to rebind')}
            </span>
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

        <div className="zrjd-modal-body" style={{ gap: 12 }}>
          {/* Preset selector bar */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
              padding: '8px 10px',
              borderRadius: 10,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="zrjd-chip-group" role="tablist" aria-label={tt('快捷键方案', 'Shortcut Presets')}>
              {PRESET_OPTIONS.map((opt) => {
                const selected = preset === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`zrjd-chip${selected ? ' active' : ''}`}
                    style={{ borderRadius: 999, fontWeight: selected ? 600 : 500 }}
                    onClick={() => {
                      setRecordingId(null);
                      setPreset(opt.id);
                      void window.zrjdApi?.updateAppSettings
                        ?.({ shortcutPreset: opt.id })
                        .catch(() => {});
                    }}
                  >
                    {locale === 'en' ? opt.labelEn : opt.labelZh}
                  </button>
                );
              })}
            </div>
            <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              {presetDesc}
            </span>
          </div>

          {/* Search + Category filter row (40px uniform row tier) */}
          <div className="zrjd-row-40" style={{ gap: 8, flexWrap: 'wrap' }}>
            <div style={{ position: 'relative', flex: '1 1 200px', minWidth: 180 }}>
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
                className="zrjd-input"
                style={{ paddingLeft: 32, height: 40 }}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tt('搜索操作名称或按键…', 'Search actions or keys…')}
                aria-label={tt('搜索快捷键', 'Search shortcuts')}
              />
            </div>

            {preset === 'custom' && (
              <select
                className="zrjd-select"
                style={{ width: 'auto', height: 40 }}
                aria-label={tt('自定义基准方案', 'Custom Base Preset')}
                value={customBase}
                onChange={(e) => {
                  setRecordingId(null);
                  resetAll(e.target.value as BuiltinShortcutPreset);
                  void window.zrjdApi?.updateAppSettings
                    ?.({ shortcutPreset: 'custom', customKeymap: getCustomKeymap() })
                    .catch(() => {});
                }}
              >
                <option value="jianying">
                  {tt('基于剪映方案重置', 'Reset to Jianying')}
                </option>
                <option value="premiere">
                  {tt('基于 Premiere 方案重置', 'Reset to Premiere')}
                </option>
              </select>
            )}
          </div>

          {/* Category filter pills */}
          <div className="zrjd-chip-group" role="group" aria-label={tt('功能分类', 'Categories')}>
            <button
              type="button"
              className={`zrjd-chip${activeCategory === 'all' ? ' active' : ''}`}
              onClick={() => setActiveCategory('all')}
            >
              {tt('全部', 'All')}
            </button>
            {SHORTCUT_CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                className={`zrjd-chip${activeCategory === cat.id ? ' active' : ''}`}
                onClick={() => setActiveCategory(cat.id)}
              >
                {locale === 'en' ? cat.labelEn : cat.labelZh}
              </button>
            ))}
          </div>

          {/* Global conflict notice */}
          {conflicts.length > 0 && (
            <div
              className="zrjd-warn-hint"
              role="alert"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '8px 10px',
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>
                {tt(
                  '当前存在 {count} 处按键冲突，建议改绑其中一项以免操作混淆。',
                  '{count} shortcut conflict(s) detected. Rebind duplicate keys to avoid ambiguity.',
                  { count: conflicts.length },
                )}
              </span>
            </div>
          )}

          {/* Action list */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {SHORTCUT_CATEGORIES.map((cat) => {
              const rows = filteredActions.filter((a) => a.category === cat.id);
              if (!rows.length) return null;
              return (
                <section key={cat.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: 'var(--text-muted)',
                      paddingLeft: 4,
                    }}
                  >
                    {locale === 'en' ? cat.labelEn : cat.labelZh}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {rows.map((action) => {
                      const isRecording = recordingId === action.id;
                      const peers = conflictPeersByAction.get(action.id) ?? [];
                      const hasConflict = peers.length > 0;
                      const modified = isModified(action.id);
                      const combo = keymap[action.id] ?? '';

                      return (
                        <div
                          key={action.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            minHeight: 38,
                            padding: '6px 10px',
                            borderRadius: 8,
                            background: hasConflict
                              ? 'color-mix(in srgb, var(--danger) 10%, var(--bg-elevated))'
                              : 'var(--bg-elevated)',
                            border: `1px solid ${
                              isRecording
                                ? 'var(--accent)'
                                : hasConflict
                                  ? 'color-mix(in srgb, var(--danger) 48%, transparent)'
                                  : 'var(--border-subtle)'
                            }`,
                          }}
                        >
                          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                            <span style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>
                              {locale === 'en' ? action.labelEn : action.labelZh}
                            </span>
                            {hasConflict && (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 4,
                                  fontSize: 11,
                                  color: 'var(--danger)',
                                }}
                              >
                                <AlertTriangle size={11} />
                                {tt(
                                  '按键冲突：与「{names}」重复',
                                  'Conflict: duplicates "{names}"',
                                  { names: peers.map(actionTitle).join('、') },
                                )}
                              </span>
                            )}
                          </div>

                          {modified && !isRecording && (
                            <button
                              type="button"
                              className="zrjd-icon-btn zrjd-btn-sm"
                              style={{ width: 28, height: 28 }}
                              title={tt('恢复此项默认按键', 'Reset this shortcut')}
                              aria-label={tt('恢复此项默认按键', 'Reset this shortcut')}
                              onClick={() => {
                                resetBinding(action.id);
                                void window.zrjdApi?.updateAppSettings
                                  ?.({ shortcutPreset: 'custom', customKeymap: getCustomKeymap() })
                                  .catch(() => {});
                              }}
                            >
                              <RotateCcw size={13} />
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => setRecordingId(isRecording ? null : action.id)}
                            style={{
                              minWidth: 116,
                              height: 28,
                              padding: '0 10px',
                              borderRadius: 999,
                              fontFamily: 'var(--font-mono)',
                              fontSize: 11,
                              fontWeight: 500,
                              cursor: 'pointer',
                              whiteSpace: 'nowrap',
                              textAlign: 'center',
                              background: isRecording ? 'var(--accent-soft)' : 'var(--cc-inset, #141519)',
                              color: isRecording ? 'var(--accent)' : 'var(--text-primary)',
                              border: `1px solid ${
                                isRecording
                                  ? 'var(--accent)'
                                  : hasConflict
                                    ? 'var(--danger)'
                                    : 'var(--border-strong)'
                              }`,
                            }}
                          >
                            {isRecording
                              ? tt('按下按键… (Esc)', 'Press keys… (Esc)')
                              : formatShortcutForDisplay(combo)}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}

            {filteredActions.length === 0 && (
              <div className="zrjd-empty-hint" style={{ textAlign: 'center', padding: 20 }}>
                {tt('没有找到匹配的快捷键操作', 'No matching shortcuts found')}
              </div>
            )}
          </div>
        </div>

        <div className="zrjd-modal-footer" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {preset === 'custom' && modifiedCount > 0 && (
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                onClick={() => {
                  setRecordingId(null);
                  resetAll();
                  void window.zrjdApi?.updateAppSettings
                    ?.({ shortcutPreset: 'custom', customKeymap: getCustomKeymap() })
                    .catch(() => {});
                }}
              >
                <RotateCcw size={13} />
                {tt('全部恢复预设', 'Reset All to Preset')}
              </button>
            )}
          </div>
          <button type="button" className="zrjd-btn zrjd-btn-primary zrjd-btn-sm" onClick={onClose}>
            {tt('完成', 'Done')}
          </button>
        </div>
      </div>
    </div>
  );
}
