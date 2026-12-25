import { memo } from 'react';
import { Palette, Sparkles } from 'lucide-react';
import { FX_CATALOG, FX_LIBRARY_VISIBLE, LUT_CATALOG, LUT_ORDER } from '../../../core/catalogs';
import { tCatalog } from '../../i18n/dict';
import { useT } from '../../i18n/locale';
import { FxMiniPreview, LutMiniPreview } from './LibraryLivePreviews';

export interface FxTabProps {
  searchQuery: string;
  disabled: boolean;
  onApplyEffect: (assetId: string) => Promise<void>;
}

export const FxTab = memo(function FxTab({
  searchQuery,
  disabled,
  onApplyEffect,
}: FxTabProps) {
  const { locale, tt } = useT();
  const q = searchQuery.trim().toLowerCase();

  const matchedFx = FX_LIBRARY_VISIBLE.map((id) => FX_CATALOG[id]!).filter((fx) => {
    if (!fx) return false;
    if (!q) return true;
    const enName = tCatalog(fx.name, 'en').toLowerCase();
    const enDesc = tCatalog(fx.desc, 'en').toLowerCase();
    return (
      fx.name.toLowerCase().includes(q) ||
      fx.desc.toLowerCase().includes(q) ||
      enName.includes(q) ||
      enDesc.includes(q) ||
      fx.id.includes(q)
    );
  });

  const matchedLuts = LUT_ORDER.map((id) => LUT_CATALOG[id]!).filter((lut) => {
    if (!lut) return false;
    if (!q) return true;
    const enName = tCatalog(lut.name, 'en').toLowerCase();
    const enDesc = tCatalog(lut.desc, 'en').toLowerCase();
    return (
      lut.name.toLowerCase().includes(q) ||
      lut.desc.toLowerCase().includes(q) ||
      enName.includes(q) ||
      enDesc.includes(q) ||
      lut.id.includes(q)
    );
  });

  return (
    <div className="zrjd-lib-section">
      {matchedFx.length === 0 && matchedLuts.length === 0 && (
        <div className="zrjd-empty-hint">{tt('未找到匹配的特效或滤镜', 'No matching effects found')}</div>
      )}
      {matchedFx.length > 0 && (
        <>
          <div className="zrjd-group-title">
            <Sparkles size={13} />{' '}
            {tt('核心实用特效 ({count})', 'Core Effects ({count})', {
              count: matchedFx.length,
            })}
          </div>
          <div className="zrjd-card-grid">
            {matchedFx.map((fx) => {
              const name = tCatalog(fx.name, locale);
              const desc = tCatalog(fx.desc, locale);
              return (
                <button
                  key={fx.id}
                  type="button"
                  className="zrjd-lib-item-btn zrjd-lib-preview-card"
                  disabled={disabled}
                  draggable={!disabled}
                  onDragStart={(e) => {
                    if (disabled) {
                      e.preventDefault();
                      return;
                    }
                    e.dataTransfer.effectAllowed = 'copy';
                    e.dataTransfer.setData(
                      'application/x-zrjd-effect',
                      JSON.stringify({ assetId: fx.id, name }),
                    );
                  }}
                  onClick={() => void onApplyEffect(fx.id)}
                  title={desc}
                >
                  <FxMiniPreview fxId={fx.id} />
                  <span className="zrjd-lib-item-name">{name}</span>
                  <span className="zrjd-lib-item-desc">{desc}</span>
                </button>
              );
            })}
          </div>
        </>
      )}

      {matchedLuts.length > 0 && (
        <>
          <div className="zrjd-group-title">
            <Palette size={13} />{' '}
            {tt('胶片调色风格 ({count})', 'Film Looks & Grading ({count})', {
              count: matchedLuts.length,
            })}
          </div>
          <div className="zrjd-card-grid">
            {matchedLuts.map((lut) => {
              const name = tCatalog(lut.name, locale);
              const desc = tCatalog(lut.desc, locale);
              return (
                <button
                  key={lut.id}
                  type="button"
                  className="zrjd-lib-item-btn zrjd-lib-preview-card"
                  disabled={disabled}
                  draggable={!disabled}
                  onDragStart={(e) => {
                    if (disabled) {
                      e.preventDefault();
                      return;
                    }
                    e.dataTransfer.effectAllowed = 'copy';
                    e.dataTransfer.setData(
                      'application/x-zrjd-effect',
                      JSON.stringify({ assetId: lut.id, name }),
                    );
                  }}
                  onClick={() => void onApplyEffect(lut.id)}
                  title={desc}
                >
                  <LutMiniPreview lutId={lut.id} />
                  <span className="zrjd-lib-item-name">{name}</span>
                  <span className="zrjd-lib-item-desc">{desc}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
});
