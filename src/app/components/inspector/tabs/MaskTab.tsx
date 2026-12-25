import { CLIP_MASK_PRESETS } from '../../../../core/catalogs';
import type { MaskPresetId, TimelineItem } from '../../../../core/types';
import { PillSelect } from '../../ui/PillSelect';
import { useT } from '../../../i18n/locale';
import type { ActiveSubSelection } from '../../../types';
import {
  type InspectorSectionComponent,
  type RenderScalarRow,
  detectMaskPresetValue,
  maskPresetLabel,
} from '../inspectorUtils';

export interface MaskTabProps {
  primaryItem: TimelineItem;
  controlsDisabled: boolean;
  commitItemPatch: (patch: Record<string, unknown>) => Promise<void>;
  onSelectSubTarget?: (target: ActiveSubSelection | null) => void;
  Section: InspectorSectionComponent;
  renderScalarRow: RenderScalarRow;
}

export function MaskTab({
  primaryItem,
  controlsDisabled,
  commitItemPatch,
  onSelectSubTarget,
  Section,
  renderScalarRow,
}: MaskTabProps) {
  const { locale, tt } = useT();
  const mask = primaryItem.mask;

  return (
    <Section
      title={tt('蒙版形状与羽化', 'Mask Shape & Feather')}
      resetLabel={tt('重置', 'Reset')}
      resetDisabled={controlsDisabled || !mask}
      onReset={() => {
        onSelectSubTarget?.(null);
        void commitItemPatch({ mask: null });
      }}
    >
      <div className="zrjd-field">
        <span>{tt('遮罩形状', 'Mask Shape')}</span>
        <PillSelect
          disabled={controlsDisabled}
          value={detectMaskPresetValue(mask)}
          aria-label={tt('遮罩形状', 'Mask Shape')}
          onChange={(v) => {
            if (v === 'none') {
              onSelectSubTarget?.(null);
              void commitItemPatch({ mask: null });
            } else {
              onSelectSubTarget?.({ kind: 'mask', itemId: primaryItem.id });
              void commitItemPatch({
                mask: {
                  maskPreset: v as MaskPresetId,
                  feather: 0.04,
                },
              });
            }
          }}
          options={[
            { value: 'none', label: tt('不启用遮罩', 'No Mask') },
            ...CLIP_MASK_PRESETS.map((mp) => ({
              value: mp.id,
              label: maskPresetLabel(mp.id, mp.label, locale),
            })),
          ]}
        />
      </div>
      {mask ? (
        <>
          {renderScalarRow(
            tt('遮罩宽度', 'Mask Width'),
            mask.width,
            0.05,
            1,
            0.01,
            (v) => void commitItemPatch({ mask: { ...mask, width: v } }),
            { defaultValue: 0.7 },
          )}
          {renderScalarRow(
            tt('遮罩高度', 'Mask Height'),
            mask.height,
            0.05,
            1,
            0.01,
            (v) => void commitItemPatch({ mask: { ...mask, height: v } }),
            { defaultValue: 0.7 },
          )}
          {renderScalarRow(
            tt('边缘柔化（羽化）', 'Feather'),
            mask.feather ?? 0,
            0,
            0.5,
            0.01,
            (v) => void commitItemPatch({ mask: { ...mask, feather: v } }),
            { defaultValue: 0.04 },
          )}
          <label className="zrjd-check-row">
            <input
              type="checkbox"
              disabled={controlsDisabled}
              checked={Boolean(mask.invert)}
              onChange={(e) =>
                void commitItemPatch({
                  mask: { ...mask, invert: e.target.checked },
                })
              }
            />
            <span>{tt('保留遮罩外区域（反转）', 'Invert Mask Area')}</span>
          </label>
        </>
      ) : (
        <div className="zrjd-insp-muted">{tt('未添加遮罩', 'No mask')}</div>
      )}
    </Section>
  );
}
