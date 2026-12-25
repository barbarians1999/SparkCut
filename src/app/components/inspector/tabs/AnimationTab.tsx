import { TRANSITION_LABELS, TRANSITION_ORDER } from '../../../../core/catalogs';
import type { TimelineItem, TransitionDirection, TransitionItem, ZoomShape } from '../../../../core/types';
import { PillSelect } from '../../ui/PillSelect';
import { tCatalog } from '../../../i18n/dict';
import { useT } from '../../../i18n/locale';
import { PictureAnimationControl } from '../PictureAnimationControl';
import { ScalarControl } from '../ScalarControl';
import {
  type InspectorSectionComponent,
  type RenderScalarRow,
  type SharedNumberValue,
  ZOOM_SHAPE_OPTIONS,
} from '../inspectorUtils';

const DIRECTIONAL_TRANSITION_TYPES = new Set<string>([
  'whip-pan',
  'soft-wipe',
  'archival-line-wipe',
  'clean-line-wipe',
  'blinds-reveal',
  'split-slide',
]);

export interface AnimationTabProps {
  primaryItem: TimelineItem;
  isMulti: boolean;
  controlsDisabled: boolean;
  safeFps: number;
  sharedFadeIn: SharedNumberValue;
  sharedFadeOut: SharedNumberValue;
  prevItemId?: string;
  nextItemId?: string;
  incomingTransition?: TransitionItem;
  outgoingTransition?: TransitionItem;
  commitItemPatch: (patch: Record<string, unknown>) => Promise<void>;
  commitPropsPatch: (propsPatch: Record<string, unknown>) => Promise<void>;
  onSetZoom?: (
    itemId: string,
    zoom: { shape: ZoomShape; magnification: number } | null,
  ) => Promise<void>;
  onApplyTransition?: (
    outgoingItemId: string,
    incomingItemId: string,
    transitionType: string,
    durationInFrames?: number,
  ) => Promise<void>;
  onUpdateTransition?: (
    transitionId: string,
    patch: {
      transitionType?: string;
      durationInFrames?: number;
      direction?: TransitionDirection;
    },
  ) => Promise<void>;
  onRemoveTransition?: (transitionId: string) => Promise<void>;
  Section: InspectorSectionComponent;
  renderScalarRow: RenderScalarRow;
}

export function AnimationTab({
  primaryItem,
  isMulti,
  controlsDisabled,
  safeFps,
  sharedFadeIn,
  sharedFadeOut,
  prevItemId,
  nextItemId,
  incomingTransition,
  outgoingTransition,
  commitItemPatch,
  commitPropsPatch,
  onSetZoom,
  onApplyTransition,
  onUpdateTransition,
  onRemoveTransition,
  Section,
  renderScalarRow,
}: AnimationTabProps) {
  const { locale, tt } = useT();
  const props = primaryItem.props ?? {};
  const curZoomShape = primaryItem.zoom?.shape ?? 'none';
  const curZoomMag = primaryItem.zoom?.magnification ?? 1.35;
  const maxFadeSec = Number((primaryItem.durationInFrames / safeFps).toFixed(2));
  const fadeInSec = Number((sharedFadeIn.value / safeFps).toFixed(2));
  const fadeOutSec = Number((sharedFadeOut.value / safeFps).toFixed(2));

  const transitionControlBlock = (
    label: string,
    existing: TransitionItem | undefined,
    outgoingId?: string,
    incomingId?: string,
  ) => {
    if (!outgoingId || !incomingId) return null;
    const curType = existing?.type ?? 'none';
    const curDurSec = existing ? Number((existing.durationInFrames / safeFps).toFixed(2)) : 0.5;
    return (
      <div key={`${outgoingId}->${incomingId}`} className="zrjd-insp-card-box">
        <label className="zrjd-field">
          <span>{label}</span>
          <PillSelect
            disabled={controlsDisabled}
            value={curType}
            aria-label={label}
            onChange={(nextType) => {
              if (nextType === 'none') {
                if (existing && onRemoveTransition) {
                  void onRemoveTransition(existing.id);
                }
              } else if (existing && onUpdateTransition) {
                void onUpdateTransition(existing.id, { transitionType: nextType });
              } else if (onApplyTransition) {
                void onApplyTransition(
                  outgoingId,
                  incomingId,
                  nextType,
                  Math.max(2, Math.round(0.5 * safeFps)),
                );
              }
            }}
            options={[
              { value: 'none', label: tt('无转场（硬切）', 'None (Hard Cut)') },
              ...TRANSITION_ORDER.map((trType) => ({
                value: trType,
                label: tCatalog(TRANSITION_LABELS[trType] ?? trType, locale),
              })),
            ]}
          />
        </label>
        {existing && onUpdateTransition && (
          <>
            {DIRECTIONAL_TRANSITION_TYPES.has(curType) && (
              <label className="zrjd-field">
                <span>{tt('方向', 'Direction')}</span>
                <PillSelect
                  disabled={controlsDisabled}
                  value={existing.direction ?? 'left'}
                  aria-label={tt('方向', 'Direction')}
                  onChange={(nextDir) =>
                    void onUpdateTransition(existing.id, {
                      direction: nextDir as TransitionDirection,
                    })
                  }
                  options={[
                    { value: 'left', label: tt('向左', 'Left') },
                    { value: 'right', label: tt('向右', 'Right') },
                    { value: 'up', label: tt('向上', 'Up') },
                    { value: 'down', label: tt('向下', 'Down') },
                  ]}
                />
              </label>
            )}
            <div className="zrjd-slider-row">
              <div className="zrjd-slider-head" style={{ alignItems: 'center' }}>
                <span>{tt('转场时长（秒）', 'Transition Duration')}</span>
                <ScalarControl
                  ariaLabel={tt('转场时长（秒）', 'Transition Duration (s)')}
                  value={curDurSec}
                  min={0.2}
                  max={3}
                  step={0.1}
                  disabled={controlsDisabled}
                  formatValue={(v) => `${v.toFixed(2)}s`}
                  onChange={(sec) =>
                    void onUpdateTransition(existing.id, {
                      durationInFrames: Math.max(2, Math.round(sec * safeFps)),
                    })
                  }
                />
              </div>
              <input
                type="range"
                min={0.2}
                max={3}
                step={0.1}
                disabled={controlsDisabled}
                value={curDurSec}
                onChange={(e) =>
                  void onUpdateTransition(existing.id, {
                    durationInFrames: Math.max(2, Math.round(Number(e.target.value) * safeFps)),
                  })
                }
              />
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <>
      <Section
        title={tt('片段进出场动画', 'Entrance / Exit / Combo')}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={
          controlsDisabled ||
          (primaryItem.kind === 'text'
            ? String(props.entrance ?? 'none') === 'none' &&
              String(props.exit ?? 'none') === 'none' &&
              String(props.visualCombo ?? 'none') === 'none'
            : String(props.visualEntrance ?? 'none') === 'none' &&
              String(props.visualExit ?? 'none') === 'none' &&
              String(props.visualCombo ?? 'none') === 'none')
        }
        onReset={() =>
          void commitPropsPatch(
            primaryItem.kind === 'text'
              ? { entrance: 'none', exit: 'none', visualCombo: 'none' }
              : { visualEntrance: 'none', visualExit: 'none', visualCombo: 'none' },
          )
        }
      >
        <PictureAnimationControl
          item={primaryItem}
          fps={safeFps}
          disabled={controlsDisabled}
          onChange={(key, value) => void commitPropsPatch({ [key]: value })}
        />
      </Section>

      <Section
        title={tt('淡入淡出', 'Fade In & Out')}
        resetLabel={tt('重置', 'Reset')}
        resetDisabled={controlsDisabled || (sharedFadeIn.value === 0 && sharedFadeOut.value === 0)}
        onReset={() => void commitItemPatch({ fadeInFrames: 0, fadeOutFrames: 0 })}
      >
        {renderScalarRow(
          tt('淡入时长 (秒)', 'Fade In (s)'),
          fadeInSec,
          0,
          Math.max(0.2, Math.min(5, maxFadeSec)),
          0.05,
          (sec) => void commitItemPatch({ fadeInFrames: Math.round(sec * safeFps) }),
          {
            defaultValue: 0,
            mixed: sharedFadeIn.mixed,
            formatVal: (v) => `${v.toFixed(2)}s`,
          },
        )}
        {renderScalarRow(
          tt('淡出时长 (秒)', 'Fade Out (s)'),
          fadeOutSec,
          0,
          Math.max(0.2, Math.min(5, maxFadeSec)),
          0.05,
          (sec) => void commitItemPatch({ fadeOutFrames: Math.round(sec * safeFps) }),
          {
            defaultValue: 0,
            mixed: sharedFadeOut.mixed,
            formatVal: (v) => `${v.toFixed(2)}s`,
          },
        )}
      </Section>

      {!isMulti && onSetZoom && (
        <Section
          title={tt('推拉缩放（镜头推拉）', 'Zoom Motion')}
          defaultOpen={Boolean(primaryItem.zoom)}
          resetLabel={tt('重置', 'Reset')}
          resetDisabled={controlsDisabled || !primaryItem.zoom}
          onReset={() => void onSetZoom(primaryItem.id, null)}
        >
          <label className="zrjd-field">
            <span>{tt('推拉方式', 'Zoom Curve')}</span>
            <PillSelect
              disabled={controlsDisabled}
              value={curZoomShape}
              aria-label={tt('推拉方式', 'Zoom Curve')}
              onChange={(raw) => {
                const val = raw as 'none' | ZoomShape;
                if (val === 'none') {
                  void onSetZoom(primaryItem.id, null);
                } else {
                  void onSetZoom(primaryItem.id, { shape: val, magnification: curZoomMag });
                }
              }}
              options={ZOOM_SHAPE_OPTIONS.map((opt) => ({
                value: opt.id,
                label: locale === 'en' ? opt.en : opt.zh,
              }))}
            />
          </label>
          {primaryItem.zoom &&
            renderScalarRow(
              tt('放大倍率', 'Magnification'),
              curZoomMag,
              1,
              2.5,
              0.05,
              (mag) =>
                void onSetZoom(primaryItem.id, {
                  shape: primaryItem.zoom?.shape ?? 'slow-push',
                  magnification: mag,
                }),
              { defaultValue: 1.35, formatVal: (v) => `${v.toFixed(2)}×` },
            )}
        </Section>
      )}

      {!isMulti && onApplyTransition && (
        <Section
          title={tt('衔接转场', 'Clip Transitions')}
          defaultOpen={Boolean(incomingTransition || outgoingTransition)}
        >
          {!prevItemId && !nextItemId ? (
            <div className="zrjd-insp-muted">
              {tt(
                '本轨紧邻位置还没有其他片段，暂时无法加衔接转场；直接用上面的「片段进出场动画」即可做入场/出场效果。',
                'No adjacent clips on this track for a cut transition. Use Entrance / Exit animations above instead.',
              )}
            </div>
          ) : (
            <>
              {prevItemId &&
                transitionControlBlock(
                  tt('开头衔接转场（与前一段）', 'Incoming Transition'),
                  incomingTransition,
                  prevItemId,
                  primaryItem.id,
                )}
              {nextItemId &&
                transitionControlBlock(
                  tt('结尾衔接转场（与后一段）', 'Outgoing Transition'),
                  outgoingTransition,
                  primaryItem.id,
                  nextItemId,
                )}
            </>
          )}
        </Section>
      )}
    </>
  );
}
