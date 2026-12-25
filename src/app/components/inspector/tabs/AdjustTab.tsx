import type { TimelineItem } from '../../../../core/types';
import { useT } from '../../../i18n/locale';
import { BackgroundFillControl } from '../BackgroundFillControl';
import type {
  InspectorSectionComponent,
  RenderAnimatableScalarRow,
  SharedNumberValue,
} from '../inspectorUtils';

export interface AdjustTabProps {
  primaryItem: TimelineItem;
  activeItems: TimelineItem[];
  isMulti: boolean;
  controlsDisabled: boolean;
  sharedBrightness: SharedNumberValue;
  sharedContrast: SharedNumberValue;
  sharedSaturate: SharedNumberValue;
  sharedBlur: SharedNumberValue;
  hasFiltersChange: boolean;
  commitItemPatch: (patch: Record<string, unknown>) => Promise<void>;
  onApplyTrackBackgroundFill?: (
    trackId: string,
    patch: {
      backgroundFill?: boolean;
      backgroundFillMode?: 'blur' | 'solid';
      backgroundFillColor?: string;
      backgroundFillStrength?: number;
    },
  ) => Promise<void>;
  Section: InspectorSectionComponent;
  renderAnimatableScalarRow: RenderAnimatableScalarRow;
}

export function AdjustTab({
  primaryItem,
  activeItems,
  isMulti,
  controlsDisabled,
  sharedBrightness,
  sharedContrast,
  sharedSaturate,
  sharedBlur,
  hasFiltersChange,
  commitItemPatch,
  onApplyTrackBackgroundFill,
  Section,
  renderAnimatableScalarRow,
}: AdjustTabProps) {
  const { tt } = useT();
  const bgExtra = primaryItem as TimelineItem & {
    backgroundFillMode?: 'blur' | 'solid';
    backgroundFillColor?: string;
  };

  return (
    <>
      {(primaryItem.kind === 'video' ||
        primaryItem.kind === 'image' ||
        primaryItem.kind === 'gif' ||
        primaryItem.kind === 'svg') && (
        <Section
          title={tt('画面补齐背景', 'Background Fill')}
          defaultOpen={Boolean(primaryItem.backgroundFill)}
        >
          <BackgroundFillControl
            enabled={Boolean(primaryItem.backgroundFill)}
            mixed={
              isMulti &&
              activeItems.some(
                (it) => Boolean(it.backgroundFill) !== Boolean(primaryItem.backgroundFill),
              )
            }
            mode={bgExtra.backgroundFillMode ?? 'blur'}
            strength={primaryItem.backgroundFillStrength ?? 60}
            color={bgExtra.backgroundFillColor ?? '#0f1115'}
            disabled={controlsDisabled}
            onToggle={(checked) => void commitItemPatch({ backgroundFill: checked })}
            onModeChange={(mode) =>
              void commitItemPatch({ backgroundFill: true, backgroundFillMode: mode })
            }
            onStrengthChange={(v) =>
              void commitItemPatch({ backgroundFill: true, backgroundFillStrength: v })
            }
            onColorChange={(c) =>
              void commitItemPatch({ backgroundFill: true, backgroundFillColor: c })
            }
            onApplyToTrack={
              onApplyTrackBackgroundFill
                ? () =>
                    void onApplyTrackBackgroundFill(primaryItem.track, {
                      backgroundFill: Boolean(primaryItem.backgroundFill),
                      backgroundFillMode: bgExtra.backgroundFillMode ?? 'blur',
                      backgroundFillColor: bgExtra.backgroundFillColor ?? '#0f1115',
                      backgroundFillStrength: primaryItem.backgroundFillStrength ?? 60,
                    })
                : undefined
            }
          />
        </Section>
      )}

      <Section
        title={tt('基础调色', 'Color Adjustments')}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={controlsDisabled || !hasFiltersChange}
        onReset={() =>
          void commitItemPatch({
            filters: { brightness: 1, contrast: 1, saturate: 1, blur: 0 },
            ...(isMulti
              ? {}
              : {
                  keyframes: {
                    brightness: [],
                    contrast: [],
                    saturate: [],
                    blur: [],
                  },
                }),
          })
        }
      >
        {renderAnimatableScalarRow(
          'brightness',
          tt('亮度', 'Brightness'),
          sharedBrightness.value,
          0.2,
          2,
          0.02,
          (v) => void commitItemPatch({ filters: { brightness: v } }),
          { defaultValue: 1, mixed: sharedBrightness.mixed, formatVal: (v) => `${Math.round(v * 100)}%` },
        )}
        {renderAnimatableScalarRow(
          'contrast',
          tt('对比度', 'Contrast'),
          sharedContrast.value,
          0.2,
          2,
          0.02,
          (v) => void commitItemPatch({ filters: { contrast: v } }),
          { defaultValue: 1, mixed: sharedContrast.mixed, formatVal: (v) => `${Math.round(v * 100)}%` },
        )}
        {renderAnimatableScalarRow(
          'saturate',
          tt('色彩鲜艳度', 'Saturation'),
          sharedSaturate.value,
          0,
          2.5,
          0.02,
          (v) => void commitItemPatch({ filters: { saturate: v } }),
          { defaultValue: 1, mixed: sharedSaturate.mixed, formatVal: (v) => `${Math.round(v * 100)}%` },
        )}
        {renderAnimatableScalarRow(
          'blur',
          tt('画面模糊度', 'Blur'),
          sharedBlur.value,
          0,
          40,
          0.5,
          (v) => void commitItemPatch({ filters: { blur: v } }),
          { defaultValue: 0, mixed: sharedBlur.mixed, formatVal: (v) => `${v.toFixed(1)}px` },
        )}
      </Section>
    </>
  );
}
