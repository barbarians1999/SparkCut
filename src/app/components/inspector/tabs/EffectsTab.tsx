import { Plus, RotateCcw, Sparkles, Trash2 } from 'lucide-react';
import { FX_CATALOG, LUT_CATALOG } from '../../../../core/catalogs';
import type { ClipEffect, ClipEffectValue, TimelineItem } from '../../../../core/types';
import { tCatalog } from '../../../i18n/dict';
import { useT } from '../../../i18n/locale';
import type { ActiveSubSelection } from '../../../types';
import {
  type InspectorSectionComponent,
  QUICK_EFFECT_IDS,
  type RenderScalarRow,
  hexToRgbArray,
  rgbArrayToHex,
} from '../inspectorUtils';

export interface EffectsTabProps {
  primaryItem: TimelineItem;
  isMulti: boolean;
  controlsDisabled: boolean;
  selectedSubTarget?: ActiveSubSelection | null;
  onSelectSubTarget?: (target: ActiveSubSelection | null) => void;
  onApplyQuickEffect?: (itemId: string, assetId: string) => Promise<void>;
  onUpdateEffect: (itemId: string, effectId: string, overrides: Record<string, ClipEffectValue>) => Promise<void>;
  onRemoveEffect: (itemId: string, effectId: string) => Promise<void>;
  onOpenEffectsLibrary?: () => void;
  Section: InspectorSectionComponent;
  renderScalarRow: RenderScalarRow;
}

export function EffectsTab({
  primaryItem,
  isMulti,
  controlsDisabled,
  selectedSubTarget,
  onSelectSubTarget,
  onApplyQuickEffect,
  onUpdateEffect,
  onRemoveEffect,
  onOpenEffectsLibrary,
  Section,
  renderScalarRow,
}: EffectsTabProps) {
  const { locale, tt } = useT();
  const effects: ClipEffect[] = primaryItem.effects ?? [];

  return (
    <Section
      title={tt('已加特效链', 'Applied Effects')}
      badge={effects.length > 0 ? String(effects.length) : undefined}
    >
      {isMulti ? (
        <div className="zrjd-insp-muted">
          {tt('请先只选中一个片段后再调整或添加特效。', 'Select a single clip to edit its effects.')}
        </div>
      ) : effects.length === 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {onApplyQuickEffect && (
            <div className="zrjd-quick-fx-grid">
              {QUICK_EFFECT_IDS.map((assetId) => {
                const def = FX_CATALOG[assetId];
                if (!def) return null;
                return (
                  <button
                    key={assetId}
                    type="button"
                    className="zrjd-btn zrjd-btn-sm"
                    disabled={controlsDisabled}
                    onClick={() => void onApplyQuickEffect(primaryItem.id, assetId)}
                  >
                    <Sparkles size={12} />
                    <span>{tCatalog(def.name, locale)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {effects.map((fx) => {
            const def = FX_CATALOG[fx.assetId] ?? LUT_CATALOG[fx.assetId];
            const fxLabel = tCatalog(def?.name ?? fx.assetId, locale);
            const isFxSelected =
              selectedSubTarget?.kind === 'effect' &&
              selectedSubTarget.itemId === primaryItem.id &&
              selectedSubTarget.effectId === fx.id;
            return (
              <div
                key={fx.id}
                className="zrjd-fx-card"
                onClick={() =>
                  onSelectSubTarget?.({
                    kind: 'effect',
                    itemId: primaryItem.id,
                    effectId: fx.id,
                    label: fxLabel,
                  })
                }
                style={
                  isFxSelected
                    ? {
                        borderColor: 'var(--accent)',
                        boxShadow: '0 0 0 1px var(--accent)',
                      }
                    : undefined
                }
              >
                <div className="zrjd-fx-card-head">
                  <span>{fxLabel}</span>
                  <button
                    type="button"
                    className="zrjd-mini-btn warn"
                    disabled={controlsDisabled}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (isFxSelected) onSelectSubTarget?.(null);
                      void onRemoveEffect(primaryItem.id, fx.id);
                    }}
                    title={tt('移除此效果', 'Remove Effect')}
                    aria-label={tt('移除此效果', 'Remove Effect')}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                {def?.props.map((prop) => {
                  if (prop.kind === 'color') {
                    const defaultHex = rgbArrayToHex(prop.default, [1, 1, 1]);
                    const curHex = rgbArrayToHex(fx.overrides?.[prop.key], prop.default);
                    const isDefault = curHex.toLowerCase() === defaultHex.toLowerCase();
                    return (
                      <div
                        key={prop.key}
                        className="zrjd-slider-head"
                        style={{ alignItems: 'center', marginTop: 4 }}
                      >
                        <span>{tCatalog(prop.label, locale)}</span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <label
                            className="zrjd-insp-color-chip"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="color"
                              aria-label={tCatalog(prop.label, locale)}
                              disabled={controlsDisabled}
                              value={curHex}
                              onChange={(e) => {
                                const rgb = hexToRgbArray(e.target.value);
                                if (rgb) void onUpdateEffect(primaryItem.id, fx.id, { [prop.key]: rgb });
                              }}
                            />
                            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                              {curHex.toUpperCase()}
                            </span>
                          </label>
                          <button
                            type="button"
                            className="zrjd-mini-btn"
                            disabled={controlsDisabled || isDefault}
                            onClick={(e) => {
                              e.stopPropagation();
                              void onUpdateEffect(primaryItem.id, fx.id, {
                                [prop.key]: [...prop.default],
                              });
                            }}
                            title={tt('恢复默认颜色', 'Reset Color')}
                            aria-label={tt('恢复默认颜色', 'Reset Color')}
                          >
                            <RotateCcw size={11} />
                          </button>
                        </div>
                      </div>
                    );
                  }
                  const rawVal = fx.overrides?.[prop.key];
                  const curVal = typeof rawVal === 'number' ? rawVal : prop.default;
                  return (
                    <div key={prop.key}>
                      {renderScalarRow(
                        tCatalog(prop.label, locale),
                        curVal,
                        prop.min,
                        prop.max,
                        prop.step ?? 0.01,
                        (nextVal) =>
                          void onUpdateEffect(primaryItem.id, fx.id, { [prop.key]: nextVal }),
                        { defaultValue: prop.default },
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
          {onOpenEffectsLibrary && (
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              style={{ width: '100%', marginTop: 4 }}
              disabled={controlsDisabled}
              onClick={onOpenEffectsLibrary}
            >
              <Plus size={13} />
              <span>{tt('添加特效', 'Add Effect')}</span>
            </button>
          )}
        </>
      )}
    </Section>
  );
}
