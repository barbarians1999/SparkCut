import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { FX_CATALOG } from '../../../core/catalogs';
import {
  coerceKeyframeValue,
  normalizeClipMask,
  resolveMaskAt,
  resolveTransformAt,
  upsertKeyframe,
} from '../../../core/keyframes';
import type {
  ClipEffect,
  ClipMask,
  CompositionMosaic,
  ItemKeyframes,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
} from '../../../core/types';
import type { ActiveSubSelection } from '../../types';
import { useT } from '../../i18n/locale';
import {
  clientToCompositionPoint,
  computeItemPixelMatrix,
  inverseMatrixPoint,
  projectMatrixPoint,
  type LiveItemOverride,
  type PreviewPoint,
} from './liveTransformPreview';

const REGION_EFFECT_IDS = new Set<string>([
  'builtin:fx-local-gaussian-blur',
  'builtin:fx-local-mosaic',
  'builtin:fx-rect-mask',
  'builtin:fx-circle-mask',
  'builtin:fx-magnify',
]);

const BORDER_RADIUS_ELIGIBLE_KINDS = new Set<TimelineItem['kind']>([
  'video',
  'image',
  'gif',
  'svg',
  'solid',
  'motion-graphic',
]);

type RegionHandle =
  | 'move'
  | 'nw'
  | 'n'
  | 'ne'
  | 'e'
  | 'se'
  | 's'
  | 'sw'
  | 'w'
  | 'feather'
  | 'corner-radius';

const HANDLE_LIST: readonly Exclude<RegionHandle, 'move' | 'feather' | 'corner-radius'>[] = [
  'nw',
  'n',
  'ne',
  'e',
  'se',
  's',
  'sw',
  'w',
];

const HANDLE_CURSORS: Record<Exclude<RegionHandle, 'move' | 'feather' | 'corner-radius'>, string> = {
  nw: 'nwse-resize',
  n: 'ns-resize',
  ne: 'nesw-resize',
  e: 'ew-resize',
  se: 'nwse-resize',
  s: 'ns-resize',
  sw: 'nesw-resize',
  w: 'ew-resize',
};

interface RegionTarget {
  id: string;
  label: string;
  source: 'mosaic' | 'mask' | 'effect' | 'border-radius';
  effect?: ClipEffect;
  shape: 'rect' | 'circle' | 'ellipse';
  /** Top-down normalized bounds [0..1] in target space */
  cx: number;
  cy: number;
  w: number;
  h: number;
  /** True when target lives in layer space (effects / clip mask / borderRadius); false when master comp space (item.mosaic). */
  inLayerSpace: boolean;
  supportsFeather: boolean;
  /** Normalized feather relative to min(W, H) [0..0.5] */
  featherNorm: number;
  /** Raw feather value (normalized for mask, px for fx/mosaic) */
  featherRaw: number;
  supportsCornerRadius: boolean;
  /** Normalized corner radius relative to min(w*W, h*H) [0..0.5] */
  cornerRadiusNorm: number;
  /** Raw corner radius (normalized for mask, px for fx/transform) */
  cornerRadiusRaw: number;
}

interface DragState {
  pointerId: number;
  item: TimelineItem;
  localFrame: number;
  target: RegionTarget;
  handle: RegionHandle;
  startClient: PreviewPoint;
  startRegion: { cx: number; cy: number; w: number; h: number };
  startMask?: ClipMask;
  startFeatherRaw: number;
  startCornerRadiusRaw: number;
  moved: boolean;
  latestCommit:
    | { kind: 'mosaic'; mosaic: CompositionMosaic }
    | { kind: 'mask'; mask: ClipMask; keyframes?: ItemKeyframes }
    | { kind: 'effect'; effectId: string; overrides: Record<string, number> }
    | { kind: 'border-radius'; borderRadius: number; keyframes?: ItemKeyframes }
    | null;
}

export interface PreviewRegionOverlayProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  playheadFrame: number;
  isPlaying: boolean;
  cropMode?: boolean;
  selectedItemId: string | null;
  selectedSubTarget?: ActiveSubSelection | null;
  onSelectSubTarget?: (target: ActiveSubSelection | null) => void;
  disabled?: boolean;
  viewportScale?: number;
  onPausePlayback: () => void;
  onLiveOverrideChange: (itemId: string, override: LiveItemOverride | null) => void;
  onCommitItemPatch?: (itemId: string, patch: Record<string, unknown>) => Promise<void>;
  onCommitEffectOverrides?: (
    itemId: string,
    effectId: string,
    overrides: Record<string, unknown>,
  ) => Promise<void>;
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

function fxNum(fx: ClipEffect, key: string, fallback: number): number {
  const v = fx.overrides?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function collectRegionTargets(
  item: TimelineItem,
  timeline: TimelineDoc,
  localFrame: number,
  tt: (zh: string, en: string) => string,
): RegionTarget[] {
  const targets: RegionTarget[] = [];
  const W = Math.max(1, timeline.width);
  const H = Math.max(1, timeline.height);
  const shortSide = Math.max(1, Math.min(W, H));

  if (item.kind === 'mosaic' && item.mosaic) {
    const fPx = clamp(item.mosaic.feather ?? 0, 0, 200);
    targets.push({
      id: 'item:mosaic',
      label: tt('马赛克区域', 'Mosaic Region'),
      source: 'mosaic',
      shape: item.mosaic.shape === 'ellipse' ? 'ellipse' : 'rect',
      cx: clamp(item.mosaic.centerX, 0, 1),
      cy: clamp(item.mosaic.centerY, 0, 1),
      w: clamp(item.mosaic.width, 0.02, 1),
      h: clamp(item.mosaic.height, 0.02, 1),
      inLayerSpace: false,
      supportsFeather: true,
      featherNorm: clamp(fPx / shortSide, 0, 0.5),
      featherRaw: fPx,
      supportsCornerRadius: false,
      cornerRadiusNorm: 0,
      cornerRadiusRaw: 0,
    });
  }

  if (item.mask && item.kind !== 'audio') {
    const resolved = resolveMaskAt(item, localFrame, { width: W, height: H }) ?? item.mask;
    const fNorm = clamp(resolved.feather ?? 0, 0, 0.5);
    const crNorm = clamp(resolved.cornerRadius ?? 0, 0, 0.5);
    targets.push({
      id: 'item:mask',
      label: tt('遮罩范围', 'Mask Area'),
      source: 'mask',
      shape:
        resolved.type === 'circle'
          ? 'circle'
          : resolved.type === 'ellipse'
            ? 'ellipse'
            : 'rect',
      cx: clamp(resolved.x + resolved.width / 2, 0, 1),
      cy: clamp(resolved.y + resolved.height / 2, 0, 1),
      w: clamp(resolved.width, 0.02, 1),
      h: clamp(resolved.height, 0.02, 1),
      inLayerSpace: true,
      supportsFeather: true,
      featherNorm: fNorm,
      featherRaw: fNorm,
      supportsCornerRadius: resolved.type === 'rectangle',
      cornerRadiusNorm: crNorm,
      cornerRadiusRaw: crNorm,
    });
  }

  for (const fx of item.effects ?? []) {
    if (!REGION_EFFECT_IDS.has(fx.assetId)) continue;
    const cat = FX_CATALOG[fx.assetId];
    const def = (key: string, fb: number) => {
      const p = cat?.props.find((pr) => pr.key === key);
      return p && typeof p.default === 'number' ? p.default : fb;
    };

    if (fx.assetId === 'builtin:fx-local-gaussian-blur') {
      const fPx = clamp(fxNum(fx, 'feather', def('feather', 0)), 0, 100);
      targets.push({
        id: fx.id,
        label: tt('局部模糊', 'Local Blur'),
        source: 'effect',
        effect: fx,
        shape: 'rect',
        cx: clamp(fxNum(fx, 'center_x', def('center_x', 0.5)), 0, 1),
        cy: clamp(fxNum(fx, 'center_y', def('center_y', 0.5)), 0, 1),
        w: clamp(fxNum(fx, 'width_ratio', def('width_ratio', 0.35)), 0.02, 1),
        h: clamp(fxNum(fx, 'height_ratio', def('height_ratio', 0.35)), 0.02, 1),
        inLayerSpace: true,
        supportsFeather: true,
        featherNorm: clamp(fPx / shortSide, 0, 0.5),
        featherRaw: fPx,
        supportsCornerRadius: false,
        cornerRadiusNorm: 0,
        cornerRadiusRaw: 0,
      });
    } else if (fx.assetId === 'builtin:fx-local-mosaic') {
      const fPx = clamp(fxNum(fx, 'feather', def('feather', 4)), 0, 100);
      targets.push({
        id: fx.id,
        label: tt('局部马赛克', 'Local Mosaic'),
        source: 'effect',
        effect: fx,
        shape: 'rect',
        cx: clamp(fxNum(fx, 'center_x', def('center_x', 0.5)), 0, 1),
        // Shader/CPU kernel uses bottom-up v for center_y
        cy: clamp(1 - fxNum(fx, 'center_y', def('center_y', 0.3)), 0, 1),
        w: clamp(fxNum(fx, 'width_ratio', def('width_ratio', 0.2)), 0.02, 1),
        h: clamp(fxNum(fx, 'height_ratio', def('height_ratio', 0.2)), 0.02, 1),
        inLayerSpace: true,
        supportsFeather: true,
        featherNorm: clamp(fPx / shortSide, 0, 0.5),
        featherRaw: fPx,
        supportsCornerRadius: false,
        cornerRadiusNorm: 0,
        cornerRadiusRaw: 0,
      });
    } else if (fx.assetId === 'builtin:fx-rect-mask') {
      const wNorm = clamp(fxNum(fx, 'width', def('width', 0.5)), 0.02, 1);
      const hNorm = clamp(fxNum(fx, 'height', def('height', 0.5)), 0.02, 1);
      const fPx = clamp(fxNum(fx, 'feather', def('feather', 2)), 0, 200);
      const crPx = clamp(fxNum(fx, 'corner_radius', def('corner_radius', 0)), 0, 1000);
      const rectMinSide = Math.max(1, Math.min(wNorm * W, hNorm * H));
      targets.push({
        id: fx.id,
        label: tt('方形蒙版', 'Rect Mask'),
        source: 'effect',
        effect: fx,
        shape: 'rect',
        cx: clamp(fxNum(fx, 'center_x', def('center_x', 0.5)), 0, 1),
        cy: clamp(1 - fxNum(fx, 'center_y', def('center_y', 0.5)), 0, 1),
        w: wNorm,
        h: hNorm,
        inLayerSpace: true,
        supportsFeather: true,
        featherNorm: clamp(fPx / shortSide, 0, 0.5),
        featherRaw: fPx,
        supportsCornerRadius: true,
        cornerRadiusNorm: clamp(crPx / rectMinSide, 0, 0.5),
        cornerRadiusRaw: crPx,
      });
    } else if (fx.assetId === 'builtin:fx-circle-mask') {
      const r = clamp(fxNum(fx, 'radius', def('radius', 0.3)), 0.02, 1);
      const fPx = clamp(fxNum(fx, 'feather', def('feather', 2)), 0, 200);
      targets.push({
        id: fx.id,
        label: tt('圆形蒙版', 'Circle Mask'),
        source: 'effect',
        effect: fx,
        shape: 'circle',
        cx: clamp(fxNum(fx, 'center_x', def('center_x', 0.5)), 0, 1),
        cy: clamp(1 - fxNum(fx, 'center_y', def('center_y', 0.5)), 0, 1),
        w: clamp((r * shortSide) / W, 0.02, 1),
        h: clamp((r * shortSide) / H, 0.02, 1),
        inLayerSpace: true,
        supportsFeather: true,
        featherNorm: clamp(fPx / shortSide, 0, 0.5),
        featherRaw: fPx,
        supportsCornerRadius: false,
        cornerRadiusNorm: 0,
        cornerRadiusRaw: 0,
      });
    } else if (fx.assetId === 'builtin:fx-magnify') {
      const r = clamp(fxNum(fx, 'radius', def('radius', 0.15)), 0.02, 1);
      targets.push({
        id: fx.id,
        label: tt('放大镜', 'Magnify'),
        source: 'effect',
        effect: fx,
        shape: 'circle',
        cx: clamp(fxNum(fx, 'center_x', def('center_x', 0.5)), 0, 1),
        cy: clamp(1 - fxNum(fx, 'center_y', def('center_y', 0.5)), 0, 1),
        w: clamp((r * shortSide) / W, 0.02, 1),
        h: clamp((r * shortSide) / H, 0.02, 1),
        inLayerSpace: true,
        supportsFeather: false,
        featherNorm: 0,
        featherRaw: 0,
        supportsCornerRadius: false,
        cornerRadiusNorm: 0,
        cornerRadiusRaw: 0,
      });
    }
  }

  // Layer transform.borderRadius target for visual layers
  if (BORDER_RADIUS_ELIGIBLE_KINDS.has(item.kind)) {
    const resolvedTr = resolveTransformAt(item, localFrame);
    const brPx = Math.max(0, resolvedTr.borderRadius ?? 0);
    if (brPx > 0 || targets.length === 0) {
      targets.push({
        id: 'item:borderRadius',
        label: tt('图层圆角', 'Corner Radius'),
        source: 'border-radius',
        shape: 'rect',
        cx: 0.5,
        cy: 0.5,
        w: 1,
        h: 1,
        inLayerSpace: true,
        supportsFeather: false,
        featherNorm: 0,
        featherRaw: 0,
        supportsCornerRadius: true,
        cornerRadiusNorm: clamp(brPx / shortSide, 0, 0.5),
        cornerRadiusRaw: brPx,
      });
    }
  }

  return targets;
}

export function PreviewRegionOverlay({
  timeline,
  playheadFrame,
  isPlaying,
  cropMode = false,
  selectedItemId,
  selectedSubTarget,
  onSelectSubTarget,
  disabled = false,
  viewportScale = 1,
  onPausePlayback,
  onLiveOverrideChange,
  onCommitItemPatch,
  onCommitEffectOverrides,
}: PreviewRegionOverlayProps) {
  const { tt } = useT();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [activeRegionId, setActiveRegionId] = useState<string | null>(null);
  const [dragHud, setDragHud] = useState<string | null>(null);

  const selectedItem = useMemo(() => {
    if (isPlaying || cropMode || !selectedItemId) return null;
    const item = timeline.items[selectedItemId];
    if (!item || item.pictureDisabled === true) return null;
    if (timeline.tracks[item.track]?.hidden || timeline.tracks[item.track]?.locked) return null;
    if (playheadFrame < item.startFrame || playheadFrame >= item.startFrame + item.durationInFrames) {
      return null;
    }
    return item;
  }, [isPlaying, playheadFrame, selectedItemId, timeline]);

  const localFrame = selectedItem ? Math.max(0, Math.round(playheadFrame - selectedItem.startFrame)) : 0;

  const targets = useMemo(() => {
    if (!selectedItem) return [];
    return collectRegionTargets(selectedItem, timeline, localFrame, tt);
  }, [localFrame, selectedItem, timeline, tt]);

  useEffect(() => {
    if (!selectedItem || !selectedSubTarget) return;
    if (selectedSubTarget.kind === 'effect' && selectedSubTarget.itemId === selectedItem.id) {
      setActiveRegionId(selectedSubTarget.effectId);
    } else if (selectedSubTarget.kind === 'mask' && selectedSubTarget.itemId === selectedItem.id) {
      setActiveRegionId('item:mask');
    }
  }, [selectedItem, selectedSubTarget]);

  const activeTarget = useMemo(() => {
    if (targets.length === 0) return null;
    return targets.find((t) => t.id === activeRegionId) ?? targets[0]!;
  }, [activeRegionId, targets]);

  const itemMatrix = useMemo(() => {
    if (!selectedItem || !activeTarget?.inLayerSpace) return null;
    return computeItemPixelMatrix(timeline, selectedItem, playheadFrame, false);
  }, [activeTarget?.inLayerSpace, playheadFrame, selectedItem, timeline]);

  const invScale = 1 / Math.max(0.25, viewportScale);

  const geometry = useMemo(() => {
    if (!activeTarget) return null;
    const W = timeline.width;
    const H = timeline.height;
    const shortSide = Math.max(1, Math.min(W, H));
    const x0 = clamp(activeTarget.cx - activeTarget.w / 2, 0, 1);
    const y0 = clamp(activeTarget.cy - activeTarget.h / 2, 0, 1);
    const x1 = clamp(activeTarget.cx + activeTarget.w / 2, 0, 1);
    const y1 = clamp(activeTarget.cy + activeTarget.h / 2, 0, 1);
    const xm = (x0 + x1) / 2;
    const ym = (y0 + y1) / 2;

    const mapPt = (nx: number, ny: number): PreviewPoint => {
      const compPt = { x: nx * W, y: ny * H };
      if (itemMatrix && activeTarget.inLayerSpace) {
        return projectMatrixPoint(itemMatrix, compPt);
      }
      return compPt;
    };

    const nw = mapPt(x0, y0);
    const n = mapPt(xm, y0);
    const ne = mapPt(x1, y0);
    const e = mapPt(x1, ym);
    const se = mapPt(x1, y1);
    const s = mapPt(xm, y1);
    const sw = mapPt(x0, y1);
    const w = mapPt(x0, ym);
    const center = mapPt(xm, ym);

    // Feather ring + handle position along outward top edge normal
    let featherHandle: PreviewPoint | null = null;
    let featherCorners: readonly [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint] | null = null;
    let featherRx = 0;
    let featherRy = 0;
    if (activeTarget.supportsFeather) {
      const fNorm = activeTarget.featherNorm;
      const fxPad = (fNorm * shortSide) / W;
      const fyPad = (fNorm * shortSide) / H;
      const minHandleOffsetNorm = Math.max(0.025, 22 / shortSide);
      const handleOffsetY = Math.max(fyPad, minHandleOffsetNorm);
      featherHandle = mapPt(xm, Math.max(-0.12, y0 - handleOffsetY));
      if (fNorm > 0.001) {
        const fnw = mapPt(x0 - fxPad, y0 - fyPad);
        const fne = mapPt(x1 + fxPad, y0 - fyPad);
        const fse = mapPt(x1 + fxPad, y1 + fyPad);
        const fsw = mapPt(x0 - fxPad, y1 + fyPad);
        const fe = mapPt(x1 + fxPad, ym);
        const fs = mapPt(xm, y1 + fyPad);
        featherCorners = [fnw, fne, fse, fsw];
        featherRx = Math.max(1, Math.hypot(fe.x - center.x, fe.y - center.y));
        featherRy = Math.max(1, Math.hypot(fs.x - center.x, fs.y - center.y));
      }
    }

    // Corner radius dot handle inside nw corner along diagonal toward center
    let cornerRadiusHandle: PreviewPoint | null = null;
    if (activeTarget.supportsCornerRadius) {
      const boxMinPx = Math.max(1, Math.min(activeTarget.w * W, activeTarget.h * H));
      const rPx = activeTarget.cornerRadiusNorm * boxMinPx;
      const minInsetPx = activeTarget.source === 'border-radius' ? 28 : 20;
      const diagPx = Math.max(minInsetPx, rPx * 0.707);
      const dxN = clamp(diagPx / W, 0, activeTarget.w * 0.45);
      const dyN = clamp(diagPx / H, 0, activeTarget.h * 0.45);
      cornerRadiusHandle = mapPt(x0 + dxN, y0 + dyN);
    }

    return {
      handles: { nw, n, ne, e, se, s, sw, w },
      corners: [nw, ne, se, sw] as const,
      center,
      rx: Math.max(1, Math.hypot(e.x - center.x, e.y - center.y)),
      ry: Math.max(1, Math.hypot(s.x - center.x, s.y - center.y)),
      angleDeg: (Math.atan2(e.y - center.y, e.x - center.x) * 180) / Math.PI,
      featherHandle,
      featherCorners,
      featherRx,
      featherRy,
      cornerRadiusHandle,
    };
  }, [activeTarget, itemMatrix, timeline.height, timeline.width]);

  const finishDrag = useCallback(
    (commit: boolean) => {
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      setDragHud(null);
      if (!commit || !d.moved || !d.latestCommit) {
        onLiveOverrideChange(d.item.id, null);
        return;
      }
      const c = d.latestCommit;
      const itemId = d.item.id;
      if (c.kind === 'mosaic' && onCommitItemPatch) {
        void onCommitItemPatch(itemId, { mosaic: c.mosaic }).finally(() =>
          onLiveOverrideChange(itemId, null),
        );
      } else if (c.kind === 'mask' && onCommitItemPatch) {
        void onCommitItemPatch(itemId, {
          mask: c.mask,
          ...(c.keyframes ? { keyframes: c.keyframes } : {}),
        }).finally(() => onLiveOverrideChange(itemId, null));
      } else if (c.kind === 'border-radius' && onCommitItemPatch) {
        void onCommitItemPatch(itemId, {
          ...(c.keyframes ? { keyframes: c.keyframes } : { transform: { borderRadius: c.borderRadius } }),
        }).finally(() => onLiveOverrideChange(itemId, null));
      } else if (c.kind === 'effect' && onCommitEffectOverrides) {
        void onCommitEffectOverrides(itemId, c.effectId, c.overrides).finally(() =>
          onLiveOverrideChange(itemId, null),
        );
      } else {
        onLiveOverrideChange(itemId, null);
      }
    },
    [onCommitEffectOverrides, onCommitItemPatch, onLiveOverrideChange],
  );

  useEffect(() => {
    return () => {
      if (dragRef.current) {
        onLiveOverrideChange(dragRef.current.item.id, null);
        dragRef.current = null;
      }
    };
  }, [onLiveOverrideChange]);

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      const root = rootRef.current;
      if (!d || !root || d.pointerId !== event.pointerId) return;

      const cssDx = event.clientX - d.startClient.x;
      const cssDy = event.clientY - d.startClient.y;
      if (!d.moved && Math.hypot(cssDx, cssDy) < 2.5) return;
      d.moved = true;

      const rect = root.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const W = timeline.width;
      const H = timeline.height;
      const shortSide = Math.max(1, Math.min(W, H));

      const startComp = clientToCompositionPoint(d.startClient.x, d.startClient.y, rect, timeline);
      const curComp = clientToCompositionPoint(event.clientX, event.clientY, rect, timeline);

      let dxPx = curComp.x - startComp.x;
      let dyPx = curComp.y - startComp.y;
      let curLocal = curComp;

      if (d.target.inLayerSpace) {
        const mat = computeItemPixelMatrix(timeline, d.item, playheadFrame, false);
        const l0 = inverseMatrixPoint(mat, startComp);
        const l1 = inverseMatrixPoint(mat, curComp);
        if (l0 && l1) {
          dxPx = l1.x - l0.x;
          dyPx = l1.y - l0.y;
          curLocal = l1;
        }
      }

      const dxNorm = dxPx / W;
      const dyNorm = dyPx / H;
      const r4 = (n: number) => Math.round(n * 10000) / 10000;

      // ── Handle 1: Feather drag ──
      if (d.handle === 'feather') {
        const topEdgeY = (d.startRegion.cy - d.startRegion.h / 2) * H;
        const outwardDistPx = Math.max(0, topEdgeY - curLocal.y);
        const deltaOutwardPx = -dyPx;

        if (d.target.source === 'mask' && d.startMask) {
          const nextFeather = clamp(
            r4(Math.max(0, d.startFeatherRaw + deltaOutwardPx / shortSide)),
            0,
            0.5,
          );
          const hasKf = Boolean(d.item.keyframes?.maskFeather?.length);
          const nextKfs: ItemKeyframes | undefined = hasKf
            ? {
                ...(d.item.keyframes ?? {}),
                maskFeather: upsertKeyframe(
                  d.item.keyframes?.maskFeather,
                  d.localFrame,
                  nextFeather,
                ),
              }
            : undefined;
          const nextMask = normalizeClipMask({ ...d.startMask, feather: nextFeather }) ?? {
            ...d.startMask,
            feather: nextFeather,
          };
          d.latestCommit = {
            kind: 'mask',
            mask: nextMask,
            ...(nextKfs ? { keyframes: nextKfs } : {}),
          };
          setDragHud(`${tt('羽化', 'Feather')} ${Math.round(nextFeather * shortSide)}px`);
          onLiveOverrideChange(d.item.id, {
            mask: nextMask,
            ...(nextKfs ? { keyframes: nextKfs } : {}),
          });
          return;
        }

        if (d.target.source === 'mosaic' && d.item.mosaic) {
          const nextFeatherPx = Math.round(clamp(d.startFeatherRaw + deltaOutwardPx, 0, 200));
          const nextMosaic: CompositionMosaic = { ...d.item.mosaic, feather: nextFeatherPx };
          d.latestCommit = { kind: 'mosaic', mosaic: nextMosaic };
          setDragHud(`${tt('羽化', 'Feather')} ${nextFeatherPx}px`);
          onLiveOverrideChange(d.item.id, { mosaic: nextMosaic });
          return;
        }

        if (d.target.source === 'effect' && d.target.effect) {
          const fx = d.target.effect;
          const maxF =
            fx.assetId === 'builtin:fx-rect-mask' || fx.assetId === 'builtin:fx-circle-mask'
              ? 200
              : 100;
          const nextFeatherPx = Math.round(
            clamp(d.startFeatherRaw + (outwardDistPx > 0 ? deltaOutwardPx : deltaOutwardPx), 0, maxF),
          );
          const patch = { feather: nextFeatherPx };
          const nextEffects = (d.item.effects ?? []).map((entry) =>
            entry.id === fx.id
              ? { ...entry, overrides: { ...(entry.overrides ?? {}), ...patch } }
              : entry,
          );
          d.latestCommit = { kind: 'effect', effectId: fx.id, overrides: patch };
          setDragHud(`${tt('羽化', 'Feather')} ${nextFeatherPx}px`);
          onLiveOverrideChange(d.item.id, { effects: nextEffects });
          return;
        }
        return;
      }

      // ── Handle 2: Corner Radius / Border Radius drag ──
      if (d.handle === 'corner-radius') {
        const nwX = (d.startRegion.cx - d.startRegion.w / 2) * W;
        const nwY = (d.startRegion.cy - d.startRegion.h / 2) * H;
        const diagInPx = ((curLocal.x - nwX) + (curLocal.y - nwY)) * 0.5;
        const deltaDiagPx = (dxPx + dyPx) * 0.5;

        if (d.target.source === 'border-radius') {
          const maxBr = Math.round(shortSide * 0.5);
          const nextBr = Math.round(clamp(d.startCornerRadiusRaw + deltaDiagPx, 0, maxBr));
          const hasKf = Boolean(d.item.keyframes?.borderRadius?.length);
          const nextKfs: ItemKeyframes | undefined = hasKf
            ? {
                ...(d.item.keyframes ?? {}),
                borderRadius: upsertKeyframe(
                  d.item.keyframes?.borderRadius,
                  d.localFrame,
                  coerceKeyframeValue('borderRadius', nextBr),
                ),
              }
            : undefined;
          d.latestCommit = {
            kind: 'border-radius',
            borderRadius: nextBr,
            ...(nextKfs ? { keyframes: nextKfs } : {}),
          };
          setDragHud(`${tt('圆角', 'Radius')} ${nextBr}px`);
          onLiveOverrideChange(d.item.id, {
            ...(nextKfs ? { keyframes: nextKfs } : { transform: { borderRadius: nextBr } }),
          });
          return;
        }

        if (d.target.source === 'mask' && d.startMask) {
          const boxMinSide = Math.max(1, Math.min(d.startRegion.w * W, d.startRegion.h * H));
          const nextCr = clamp(
            r4(Math.max(0, d.startCornerRadiusRaw + (deltaDiagPx * Math.SQRT2) / boxMinSide)),
            0,
            0.5,
          );
          const nextMask = normalizeClipMask({ ...d.startMask, cornerRadius: nextCr }) ?? {
            ...d.startMask,
            cornerRadius: nextCr,
          };
          d.latestCommit = { kind: 'mask', mask: nextMask };
          setDragHud(`${tt('圆角', 'Radius')} ${Math.round(nextCr * boxMinSide)}px`);
          onLiveOverrideChange(d.item.id, { mask: nextMask });
          return;
        }

        if (d.target.source === 'effect' && d.target.effect) {
          const fx = d.target.effect;
          const boxMinSide = Math.max(1, Math.min(d.startRegion.w * W, d.startRegion.h * H));
          const maxPx = Math.min(1000, Math.round(boxMinSide * 0.5));
          const nextCrPx = Math.round(
            clamp(
              d.startCornerRadiusRaw + (diagInPx >= 0 ? deltaDiagPx * Math.SQRT2 : deltaDiagPx),
              0,
              maxPx,
            ),
          );
          const patch = { corner_radius: nextCrPx };
          const nextEffects = (d.item.effects ?? []).map((entry) =>
            entry.id === fx.id
              ? { ...entry, overrides: { ...(entry.overrides ?? {}), ...patch } }
              : entry,
          );
          d.latestCommit = { kind: 'effect', effectId: fx.id, overrides: patch };
          setDragHud(`${tt('圆角', 'Radius')} ${nextCrPx}px`);
          onLiveOverrideChange(d.item.id, { effects: nextEffects });
          return;
        }
        return;
      }

      // ── Handle 3: Bounds move / resize ──
      const minSpan = 0.02;
      let left = d.startRegion.cx - d.startRegion.w / 2;
      let right = d.startRegion.cx + d.startRegion.w / 2;
      let top = d.startRegion.cy - d.startRegion.h / 2;
      let bottom = d.startRegion.cy + d.startRegion.h / 2;

      if (d.handle === 'move') {
        const clampedDx = clamp(dxNorm, -left, 1 - right);
        const clampedDy = clamp(dyNorm, -top, 1 - bottom);
        left += clampedDx;
        right += clampedDx;
        top += clampedDy;
        bottom += clampedDy;
      } else {
        if (d.handle.includes('w')) left = clamp(left + dxNorm, 0, right - minSpan);
        if (d.handle.includes('e')) right = clamp(right + dxNorm, left + minSpan, 1);
        if (d.handle.includes('n')) top = clamp(top + dyNorm, 0, bottom - minSpan);
        if (d.handle.includes('s')) bottom = clamp(bottom + dyNorm, top + minSpan, 1);
      }

      const nextW = clamp(right - left, minSpan, 1);
      const nextH = clamp(bottom - top, minSpan, 1);
      const nextCx = clamp(left + nextW / 2, 0, 1);
      const nextCy = clamp(top + nextH / 2, 0, 1);

      if (d.target.source === 'mosaic' && d.item.mosaic) {
        const nextMosaic: CompositionMosaic = {
          ...d.item.mosaic,
          centerX: r4(nextCx),
          centerY: r4(nextCy),
          width: r4(nextW),
          height: r4(nextH),
        };
        d.latestCommit = { kind: 'mosaic', mosaic: nextMosaic };
        onLiveOverrideChange(d.item.id, { mosaic: nextMosaic });
        return;
      }

      if (d.target.source === 'mask' && d.startMask) {
        const base = d.startMask;
        let nextPoints = base.points;
        if (base.type === 'polygon' && base.points?.length) {
          const fw = Math.max(0.001, base.width);
          const fh = Math.max(0.001, base.height);
          nextPoints = base.points.map(([px, py]) => [
            clamp(left + ((px - base.x) / fw) * nextW, 0, 1),
            clamp(top + ((py - base.y) / fh) * nextH, 0, 1),
          ]);
        }
        const candidate: ClipMask = {
          ...base,
          x: r4(left),
          y: r4(top),
          width: r4(nextW),
          height: r4(nextH),
          ...(nextPoints ? { points: nextPoints } : {}),
        };
        const nextMask = normalizeClipMask(candidate) ?? candidate;
        d.latestCommit = { kind: 'mask', mask: nextMask };
        onLiveOverrideChange(d.item.id, { mask: nextMask });
        return;
      }

      if (d.target.source === 'effect' && d.target.effect) {
        const fx = d.target.effect;
        let patch: Record<string, number>;
        if (fx.assetId === 'builtin:fx-local-gaussian-blur') {
          patch = {
            center_x: r4(nextCx),
            center_y: r4(nextCy),
            width_ratio: r4(nextW),
            height_ratio: r4(nextH),
          };
        } else if (fx.assetId === 'builtin:fx-local-mosaic') {
          patch = {
            center_x: r4(nextCx),
            center_y: r4(1 - nextCy),
            width_ratio: r4(nextW),
            height_ratio: r4(nextH),
          };
        } else if (fx.assetId === 'builtin:fx-rect-mask') {
          patch = {
            center_x: r4(nextCx),
            center_y: r4(1 - nextCy),
            width: r4(nextW),
            height: r4(nextH),
          };
        } else {
          // builtin:fx-circle-mask & builtin:fx-magnify share circle center/radius convention
          const diamPx = d.handle === 'n' || d.handle === 's' ? nextH * H : nextW * W;
          const nextRadius = clamp(diamPx / shortSide, 0.02, 1);
          patch = {
            center_x: r4(nextCx),
            center_y: r4(1 - nextCy),
            radius: r4(nextRadius),
          };
        }

        const nextEffects = (d.item.effects ?? []).map((entry) =>
          entry.id === fx.id
            ? { ...entry, overrides: { ...(entry.overrides ?? {}), ...patch } }
            : entry,
        );
        d.latestCommit = { kind: 'effect', effectId: fx.id, overrides: patch };
        onLiveOverrideChange(d.item.id, { effects: nextEffects });
      }
    },
    [onLiveOverrideChange, playheadFrame, timeline, tt],
  );

  if (isPlaying || cropMode || !selectedItem || !activeTarget || !geometry) return null;

  const isBorderRadiusOnly = activeTarget.source === 'border-radius';

  const focusRegionTarget = (target: RegionTarget) => {
    if (!selectedItem || !onSelectSubTarget) return;
    if (target.source === 'effect' && target.effect) {
      onSelectSubTarget({
        kind: 'effect',
        itemId: selectedItem.id,
        effectId: target.effect.id,
        label: target.label,
      });
    } else if (target.source === 'mask') {
      onSelectSubTarget({ kind: 'mask', itemId: selectedItem.id });
    }
  };

  const isRegionFocused = Boolean(
    selectedItem &&
      ((activeTarget.source === 'effect' &&
        selectedSubTarget?.kind === 'effect' &&
        selectedSubTarget.itemId === selectedItem.id &&
        selectedSubTarget.effectId === activeTarget.effect?.id) ||
        (activeTarget.source === 'mask' &&
          selectedSubTarget?.kind === 'mask' &&
          selectedSubTarget.itemId === selectedItem.id)),
  );

  const startHandleDrag = (
    event: ReactPointerEvent<HTMLElement | SVGElement>,
    handle: RegionHandle,
  ) => {
    if (disabled || event.button !== 0 || dragRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    focusRegionTarget(activeTarget);
    onPausePlayback();
    rootRef.current?.setPointerCapture(event.pointerId);
    const startMask =
      activeTarget.source === 'mask' && selectedItem.mask
        ? (normalizeClipMask(selectedItem.mask) ?? selectedItem.mask)
        : undefined;
    dragRef.current = {
      pointerId: event.pointerId,
      item: selectedItem,
      localFrame,
      target: activeTarget,
      handle,
      startClient: { x: event.clientX, y: event.clientY },
      startRegion: {
        cx: activeTarget.cx,
        cy: activeTarget.cy,
        w: activeTarget.w,
        h: activeTarget.h,
      },
      startMask,
      startFeatherRaw: activeTarget.featherRaw,
      startCornerRadiusRaw: activeTarget.cornerRadiusRaw,
      moved: false,
      latestCommit: null,
    };
  };

  const pct = (pt: PreviewPoint) => ({
    left: `${(pt.x / Math.max(1, timeline.width)) * 100}%`,
    top: `${(pt.y / Math.max(1, timeline.height)) * 100}%`,
  });

  const handleScaleFactor = Math.min(1.5, Math.max(0.75, invScale));

  return (
    <div
      ref={rootRef}
      data-preview-region-overlay="true"
      data-region-focused={isRegionFocused ? 'true' : 'false'}
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 4,
        pointerEvents: 'none',
        touchAction: 'none',
      }}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => {
        if (dragRef.current?.pointerId === e.pointerId) {
          onPointerMove(e);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          finishDrag(true);
        }
      }}
      onPointerCancel={(e) => {
        if (dragRef.current?.pointerId === e.pointerId) finishDrag(false);
      }}
      onLostPointerCapture={() => finishDrag(false)}
    >
      {/* Region switcher pill when item has >1 interactive region */}
      {targets.length > 1 && (
        <div
          style={{
            position: 'absolute',
            left: 10,
            bottom: 10,
            display: 'flex',
            gap: 4,
            padding: '3px 6px',
            borderRadius: 999,
            background: 'rgba(16, 17, 20, 0.84)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            pointerEvents: 'auto',
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {targets.map((t) => {
            const active = t.id === activeTarget.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setActiveRegionId(t.id);
                  focusRegionTarget(t);
                }}
                style={{
                  border: 'none',
                  borderRadius: 999,
                  padding: '2px 8px',
                  fontSize: 11,
                  cursor: 'pointer',
                  background: active ? 'var(--cc-gold, #e6b84c)' : 'transparent',
                  color: active ? '#111' : '#e5e5ea',
                  fontWeight: active ? 600 : 400,
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>
      )}

      <svg
        viewBox={`0 0 ${timeline.width} ${timeline.height}`}
        preserveAspectRatio="none"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          overflow: 'visible',
          pointerEvents: 'none',
        }}
      >
        {!isBorderRadiusOnly && (
          <polygon
            data-region-box={activeTarget.id}
            points={geometry.corners.map((c) => `${c.x},${c.y}`).join(' ')}
            fill={isRegionFocused ? 'rgba(230, 184, 76, 0.1)' : 'rgba(230, 184, 76, 0.06)'}
            stroke="var(--cc-gold, #e6b84c)"
            strokeWidth={isRegionFocused ? 2.25 : 1.75}
            strokeDasharray={isRegionFocused ? undefined : '6 4'}
            vectorEffect="non-scaling-stroke"
            style={{
              pointerEvents: !disabled && isRegionFocused ? 'all' : 'none',
              cursor: !disabled && isRegionFocused ? 'move' : 'default',
            }}
            onPointerDown={(e) => {
              if (!isRegionFocused) return;
              startHandleDrag(e, 'move');
            }}
          />
        )}

        {(activeTarget.shape === 'circle' || activeTarget.shape === 'ellipse') && (
          <ellipse
            cx={geometry.center.x}
            cy={geometry.center.y}
            rx={geometry.rx}
            ry={geometry.ry}
            transform={`rotate(${geometry.angleDeg} ${geometry.center.x} ${geometry.center.y})`}
            fill="none"
            stroke="var(--cc-gold, #e6b84c)"
            strokeWidth={1.5}
            strokeDasharray="4 3"
            vectorEffect="non-scaling-stroke"
            style={{ pointerEvents: 'none' }}
          />
        )}

        {/* Feather Outer Ring & Stem */}
        {activeTarget.supportsFeather && geometry.featherHandle && (
          <>
            <line
              x1={geometry.handles.n.x}
              y1={geometry.handles.n.y}
              x2={geometry.featherHandle.x}
              y2={geometry.featherHandle.y}
              stroke="rgba(125, 211, 252, 0.85)"
              strokeWidth={1.25}
              strokeDasharray="3 2"
              vectorEffect="non-scaling-stroke"
            />
            {geometry.featherCorners && activeTarget.shape === 'rect' && (
              <polygon
                points={geometry.featherCorners.map((c) => `${c.x},${c.y}`).join(' ')}
                fill="none"
                stroke="rgba(125, 211, 252, 0.68)"
                strokeWidth={1.25}
                strokeDasharray="3 3"
                vectorEffect="non-scaling-stroke"
              />
            )}
            {(activeTarget.shape === 'circle' || activeTarget.shape === 'ellipse') &&
              geometry.featherRx > 0 && (
                <ellipse
                  cx={geometry.center.x}
                  cy={geometry.center.y}
                  rx={geometry.featherRx}
                  ry={geometry.featherRy}
                  transform={`rotate(${geometry.angleDeg} ${geometry.center.x} ${geometry.center.y})`}
                  fill="none"
                  stroke="rgba(125, 211, 252, 0.68)"
                  strokeWidth={1.25}
                  strokeDasharray="3 3"
                  vectorEffect="non-scaling-stroke"
                />
              )}
          </>
        )}
      </svg>

      {!disabled &&
        isRegionFocused &&
        !isBorderRadiusOnly &&
        HANDLE_LIST.map((h) => {
          const pt = geometry.handles[h];
          return (
            <button
              key={h}
              type="button"
              data-region-handle={h}
              aria-label={tt('调整区域 {handle}', 'Adjust region {handle}', { handle: h })}
              onPointerDown={(e) => startHandleDrag(e, h)}
              style={{
                position: 'absolute',
                ...pct(pt),
                width: 9 * handleScaleFactor,
                height: 9 * handleScaleFactor,
                transform: 'translate(-50%, -50%)',
                padding: 0,
                borderRadius: 2,
                background: '#18181b',
                border: '1.5px solid var(--cc-gold, #e6b84c)',
                boxShadow: '0 1px 3px rgba(0,0,0,0.6)',
                cursor: HANDLE_CURSORS[h],
                pointerEvents: 'auto',
              }}
            />
          );
        })}

      {/* Feather Visual Drag Handle */}
      {!disabled && isRegionFocused && activeTarget.supportsFeather && geometry.featherHandle && (
        <button
          type="button"
          data-region-handle="feather"
          aria-label={tt('调整边缘羽化', 'Adjust edge feather')}
          title={tt('上下拖动调整边缘羽化柔化度', 'Drag to adjust edge feather')}
          onPointerDown={(e) => startHandleDrag(e, 'feather')}
          style={{
            position: 'absolute',
            ...pct(geometry.featherHandle),
            width: 11 * handleScaleFactor,
            height: 11 * handleScaleFactor,
            transform: 'translate(-50%, -50%) rotate(45deg)',
            padding: 0,
            borderRadius: 2,
            background: '#38bdf8',
            border: '1.5px solid #0b141c',
            boxShadow: '0 1px 4px rgba(0,0,0,0.65)',
            cursor: 'ns-resize',
            pointerEvents: 'auto',
          }}
        />
      )}

      {/* Corner Radius / Border Radius Visual Dot Handle */}
      {!disabled && isRegionFocused && activeTarget.supportsCornerRadius && geometry.cornerRadiusHandle && (
        <button
          type="button"
          data-region-handle="corner-radius"
          aria-label={tt('调整圆角半径', 'Adjust corner radius')}
          title={tt('斜向拖动调整圆角半径', 'Drag diagonally to adjust corner radius')}
          onPointerDown={(e) => startHandleDrag(e, 'corner-radius')}
          style={{
            position: 'absolute',
            ...pct(geometry.cornerRadiusHandle),
            width: 10 * handleScaleFactor,
            height: 10 * handleScaleFactor,
            transform: 'translate(-50%, -50%)',
            padding: 0,
            borderRadius: '50%',
            background: '#fbbf24',
            border: '1.5px solid #18181b',
            boxShadow: '0 1px 4px rgba(0,0,0,0.65)',
            cursor: 'nwse-resize',
            pointerEvents: 'auto',
          }}
        />
      )}

      {dragHud && (
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: `${Math.max(10, Math.min(90, (geometry.center.x / Math.max(1, timeline.width)) * 100))}%`,
            top: `${Math.max(8, Math.min(92, (geometry.handles.n.y / Math.max(1, timeline.height)) * 100))}%`,
            transform: 'translate(-50%, -26px)',
            padding: '3px 8px',
            borderRadius: 6,
            background: 'rgba(16, 17, 20, 0.88)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            color: '#f2f2f7',
            fontSize: 11,
            fontFamily: 'var(--font-mono)',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.45)',
          }}
        >
          {dragHud}
        </div>
      )}
    </div>
  );
}
