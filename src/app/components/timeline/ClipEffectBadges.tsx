import { FX_CATALOG, LUT_CATALOG, TRANSITION_LABELS, ZOOM_SHAPE_LABELS } from '../../../core/catalogs';
import type { TimelineItem, TransitionItem } from '../../../core/types';
import { tCatalog } from '../../i18n/dict';
import { useT } from '../../i18n/locale';

export interface ClipEffectBadgesProps {
  item: TimelineItem;
  inTransition?: TransitionItem | null;
  compact?: boolean;
}

export function ClipEffectBadges({ item, inTransition, compact = false }: ClipEffectBadgesProps) {
  const { locale, tt } = useT();
  const chips: Array<{ key: string; label: string; title: string; kind: string }> = [];

  const effects = item.effects ?? [];
  const fxList = effects.filter((e) => e.assetId in FX_CATALOG || !(e.assetId in LUT_CATALOG));
  const lutList = effects.filter((e) => e.assetId in LUT_CATALOG);

  if (fxList.length > 0) {
    const names = fxList.map((e) => tCatalog(FX_CATALOG[e.assetId]?.name ?? e.assetId, locale));
    chips.push({
      key: 'fx',
      label: fxList.length > 1 ? tt('特效×{n}', 'FX×{n}', { n: fxList.length }) : names[0]!,
      title: names.join(' · '),
      kind: 'fx',
    });
  }

  if (lutList.length > 0) {
    const names = lutList.map((e) => tCatalog(LUT_CATALOG[e.assetId]?.name ?? e.assetId, locale));
    chips.push({
      key: 'lut',
      label: lutList.length > 1 ? tt('调色×{n}', 'Look×{n}', { n: lutList.length }) : tt('调色', 'Look'),
      title: names.join(' · '),
      kind: 'lut',
    });
  }

  const rate = item.playbackRate ?? 1;
  if (Math.abs(rate - 1) >= 0.02) {
    chips.push({
      key: 'speed',
      label: tt('变速 {r}×', '{r}×', { r: Number(rate.toFixed(2)) }),
      title: tt('播放倍速 {r}×', 'Speed {r}×', { r: Number(rate.toFixed(2)) }),
      kind: 'speed',
    });
  }

  const hasMask = Boolean(
    item.mask ||
      effects.some(
        (e) => e.assetId === 'builtin:fx-rect-mask' || e.assetId === 'builtin:fx-circle-mask',
      ),
  );
  if (hasMask) {
    chips.push({
      key: 'mask',
      label: tt('蒙版', 'Mask'),
      title: tt('已启用画面蒙版', 'Mask enabled'),
      kind: 'mask',
    });
  }

  const hasKeyframes = Boolean(
    item.keyframes && Object.values(item.keyframes).some((arr) => Array.isArray(arr) && arr.length > 0),
  );
  if (hasKeyframes) {
    chips.push({
      key: 'kf',
      label: tt('关键帧◆', 'KF◆'),
      title: tt('包含属性关键帧动画', 'Has keyframe animation'),
      kind: 'kf',
    });
  }

  if (item.zoom?.shape || (item.zoom?.reframeCurve?.keyframes?.length ?? 0) > 0) {
    const zLabel = item.zoom?.shape
      ? ZOOM_SHAPE_LABELS[item.zoom.shape] ?? item.zoom.shape
      : tt('推拉镜头', 'Zoom');
    chips.push({
      key: 'zoom',
      label: zLabel,
      title: tt('动态缩放：{name}', 'Zoom: {name}', { name: zLabel }),
      kind: 'zoom',
    });
  }

  if (item.denoisedSrc) {
    chips.push({
      key: 'denoise',
      label: tt('人声降噪', 'Denoise'),
      title: tt('已开启人声降噪', 'Voice denoise active'),
      kind: 'denoise',
    });
  }

  if (inTransition) {
    const trName = tCatalog(TRANSITION_LABELS[inTransition.type] ?? inTransition.type, locale);
    chips.push({
      key: 'tr',
      label: trName,
      title: tt('入场转场：{name}', 'Incoming transition: {name}', { name: trName }),
      kind: 'tr',
    });
  }

  if (chips.length === 0 || compact) return null;

  return (
    <div className="zrjd-clip-badges" aria-hidden="true">
      {chips.slice(0, 4).map((c) => (
        <span
          key={c.key}
          className={`zrjd-clip-badge is-${c.kind}`}
          title={c.title}
        >
          {c.label}
        </span>
      ))}
      {chips.length > 4 && (
        <span className="zrjd-clip-badge is-more">+{chips.length - 4}</span>
      )}
    </div>
  );
}
