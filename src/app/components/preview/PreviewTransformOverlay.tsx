import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { coerceKeyframeValue, upsertKeyframe } from '../../../core/keyframes';
import type {
  CaptionLayout,
  ClipTransform,
  FlexCrop,
  ItemKeyframes,
  KeyframeProp,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
} from '../../../core/types';
import { resolveTextStyle } from '../../../layers/textAndShapes';
import { useT } from '../../i18n/locale';
import {
  clientToCompositionPoint,
  computeCaptionBoxResizeLayout,
  computeItemGeometry,
  computeTextBoxResizeUpdate,
  findActiveCaptionAtFrame,
  hitTestCompositionItems,
  inverseMatrixPoint,
  measureItemBaseRect,
  pointInQuad,
  projectMatrixPoint,
  visibleSelectableItems,
  type ActiveCaptionHit,
  type ItemScreenGeometry,
  type LiveItemOverride,
  type PreviewPoint,
  type PreviewRect,
  type PreviewSize,
} from './liveTransformPreview';

export type ScaleHandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

interface SnapGuide {
  axis: 'x' | 'y';
  pos: number; // composition pixels
  source: 'canvas' | 'layer';
}

interface GestureState {
  pointerId: number;
  mode: 'move' | 'scale' | 'rotate' | 'crop';
  handle?: ScaleHandleId;
  item: TimelineItem;
  localFrame: number;
  startClient: PreviewPoint;
  startComp: PreviewPoint;
  startLocalComp?: PreviewPoint;
  startCenter: PreviewPoint;
  startTransform: {
    x: number;
    y: number;
    scaleX: number;
    scaleY: number;
    rotation: number;
  };
  startCrop?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    effLeft: number;
    effTop: number;
    effRight: number;
    effBottom: number;
    uLeft: number;
    uTop: number;
    uRight: number;
    uBottom: number;
  };
  startCorners: readonly [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint];
  startTextBox?: {
    dw: number;
    fitScale: number;
    startMaxWidth: number;
    maxAllowedWidth: number;
    boxEdgeMode: 'left' | 'center' | 'right';
  };
  otherLayerBoxes: PreviewRect[];
  moved: boolean;
  latestPatch: Record<string, unknown> | null;
}

interface CaptionGestureState {
  pointerId: number;
  mode: 'move' | 'scale' | 'rotate';
  handle?: ScaleHandleId;
  trackId: string;
  startClient: PreviewPoint;
  startComp: PreviewPoint;
  startCenter: PreviewPoint;
  startCorners: readonly [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint];
  verticalAnchor: 'top' | 'middle' | 'bottom';
  startLayout: CaptionLayout;
  startOffsetXRatio: number;
  startOffsetYRatio: number;
  startWidthRatio: number;
  startScaleX: number;
  startScaleY: number;
  startRotation: number;
  textAlign: 'left' | 'center' | 'right';
  otherLayerBoxes: PreviewRect[];
  moved: boolean;
  latestLayout: CaptionLayout | null;
}

export interface PreviewTransformOverlayProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  playheadFrame: number;
  isPlaying: boolean;
  selectedItemId: string | null;
  hasActiveSubTarget?: boolean;
  onClearSubTarget?: () => void;
  selectedCueId?: string | null;
  onSelectCue?: (cueId: string | null) => void;
  disabled?: boolean;
  cropMode?: boolean;
  viewportScale?: number;
  onSelectItem: (itemId: string | null) => void;
  onLiveOverrideChange: (itemId: string, override: LiveItemOverride | null) => void;
  onCommitItemPatch?: (itemId: string, patch: Record<string, unknown>) => Promise<void>;
  onLiveCaptionLayoutChange?: (trackId: string, layout: CaptionLayout | null) => void;
  onCommitCaptionLayout?: (trackId: string, layoutPatch: Partial<CaptionLayout>) => Promise<void>;
  onOpenInlineTextEdit?: (
    target:
      | { kind: 'text'; itemId: string }
      | { kind: 'caption'; hit: ActiveCaptionHit }
      | { kind: 'explainer'; itemId: string },
  ) => void;
  onRequestAlphaHitTest?: (
    compPt: PreviewPoint,
    candidateGeoms: ItemScreenGeometry[],
  ) => ItemScreenGeometry[];
  onRequestOverlapMenu?: (
    clientX: number,
    clientY: number,
    compPt: PreviewPoint,
    hits: ItemScreenGeometry[],
  ) => void;
}

const HANDLE_CURSORS: Record<ScaleHandleId, string> = {
  nw: 'nwse-resize',
  n: 'ns-resize',
  ne: 'nesw-resize',
  e: 'ew-resize',
  se: 'nwse-resize',
  s: 'ns-resize',
  sw: 'nesw-resize',
  w: 'ew-resize',
};

const HANDLE_KEYS: readonly ScaleHandleId[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const CAPTION_HANDLE_KEYS: readonly ScaleHandleId[] = ['nw', 'ne', 'e', 'se', 'sw', 'w'];
const DRAG_THRESHOLD_PX = 3;
const SNAP_THRESHOLD_CSS_PX = 8;
const DOUBLE_CLICK_MS = 340;

function buildTransformOrKeyframeOverride(
  item: TimelineItem,
  localFrame: number,
  values: Partial<Record<'x' | 'y' | 'scale' | 'scaleX' | 'scaleY' | 'rotation', number>>,
): { override: LiveItemOverride; commitPatch: Record<string, unknown> } {
  const transformPatch: ClipTransform = {};
  const nextKeyframes: ItemKeyframes = { ...(item.keyframes ?? {}) };
  let wroteKeyframes = false;

  for (const [prop, value] of Object.entries(values) as Array<
    ['x' | 'y' | 'scale' | 'scaleX' | 'scaleY' | 'rotation', number]
  >) {
    if (!Number.isFinite(value)) continue;
    const clamped = coerceKeyframeValue(prop as KeyframeProp, value);
    if (item.keyframes?.[prop]?.length) {
      const existingEasing = item.keyframes[prop]?.find((k) => k.frame === localFrame)?.easing;
      nextKeyframes[prop] = upsertKeyframe(nextKeyframes[prop], localFrame, clamped, existingEasing);
      wroteKeyframes = true;
    } else {
      transformPatch[prop] = clamped;
    }
  }

  const override: LiveItemOverride = {
    ...(Object.keys(transformPatch).length > 0 ? { transform: transformPatch } : {}),
    ...(wroteKeyframes ? { keyframes: nextKeyframes } : {}),
  };
  const commitPatch: Record<string, unknown> = {
    ...(Object.keys(transformPatch).length > 0 ? { transform: transformPatch } : {}),
    ...(wroteKeyframes ? { keyframes: nextKeyframes } : {}),
  };
  return { override, commitPatch };
}

export function PreviewTransformOverlay({
  project,
  timeline,
  playheadFrame,
  isPlaying,
  selectedItemId,
  hasActiveSubTarget = false,
  onClearSubTarget,
  selectedCueId = null,
  onSelectCue,
  disabled = false,
  cropMode = false,
  viewportScale = 1,
  onSelectItem,
  onLiveOverrideChange,
  onCommitItemPatch,
  onLiveCaptionLayoutChange,
  onCommitCaptionLayout,
  onOpenInlineTextEdit,
  onRequestAlphaHitTest,
  onRequestOverlapMenu,
}: PreviewTransformOverlayProps) {
  const { tt } = useT();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<GestureState | null>(null);
  const captionGestureRef = useRef<CaptionGestureState | null>(null);
  const cycleRef = useRef<{ point: PreviewPoint; ids: string[]; index: number } | null>(null);
  const lastClickRef = useRef<{ targetKey: string; at: number } | null>(null);

  const [displaySize, setDisplaySize] = useState<PreviewSize>({
    width: timeline.width,
    height: timeline.height,
  });
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [dragHud, setDragHud] = useState<string | null>(null);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => {
      if (!el.isConnected) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setDisplaySize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, [timeline.width, timeline.height]);

  useEffect(() => {
    cycleRef.current = null;
  }, [playheadFrame, timeline.id, timeline.width, timeline.height]);

  const selectedGeom: ItemScreenGeometry | null = useMemo(() => {
    if (isPlaying || !selectedItemId) return null;
    const item = timeline.items[selectedItemId];
    if (!item || item.pictureDisabled === true) return null;
    if (item.kind === 'audio' || item.kind === 'captions') return null;
    if (timeline.tracks[item.track]?.hidden || timeline.tracks[item.track]?.locked) return null;
    if (playheadFrame < item.startFrame || playheadFrame >= item.startFrame + item.durationInFrames) {
      return null;
    }
    return computeItemGeometry(project, timeline, item, playheadFrame, false);
  }, [isPlaying, playheadFrame, project, selectedItemId, timeline]);

  const selectedCaptionHit: ActiveCaptionHit | null = useMemo(() => {
    if (isPlaying || !selectedCueId) return null;
    const hit = findActiveCaptionAtFrame(project, timeline, playheadFrame);
    if (!hit) return null;
    const cue = hit.captions.words?.[hit.cueIndex];
    const cueId = cue?.id ?? `cue-idx-${hit.cueIndex}`;
    if (cueId !== selectedCueId && !hit.pageCueIds.includes(selectedCueId)) return null;
    return hit;
  }, [isPlaying, playheadFrame, project, selectedCueId, timeline]);

  const captionRotateHandle = useMemo(() => {
    if (!selectedCaptionHit || cropMode) return null;
    const topMid = selectedCaptionHit.handles.n;
    const dx = topMid.x - selectedCaptionHit.center.x;
    const dy = topMid.y - selectedCaptionHit.center.y;
    const len = Math.hypot(dx, dy) || 1;
    const scale =
      displaySize.width > 0 && displaySize.height > 0
        ? Math.min(displaySize.width / timeline.width, displaySize.height / timeline.height) *
          Math.max(0.25, viewportScale)
        : Math.max(0.25, viewportScale);
    const offsetComp = scale > 0 ? 28 / scale : 28;
    return {
      stem: topMid,
      handle: {
        x: topMid.x + (dx / len) * offsetComp,
        y: topMid.y + (dy / len) * offsetComp,
      },
    };
  }, [cropMode, displaySize.height, displaySize.width, selectedCaptionHit, timeline.height, timeline.width, viewportScale]);

  const rotateHandle = useMemo(() => {
    if (!selectedGeom || cropMode) return null;
    const topMid = selectedGeom.handles.n;
    const dx = topMid.x - selectedGeom.center.x;
    const dy = topMid.y - selectedGeom.center.y;
    const len = Math.hypot(dx, dy) || 1;
    const scale =
      displaySize.width > 0 && displaySize.height > 0
        ? Math.min(displaySize.width / timeline.width, displaySize.height / timeline.height) *
          Math.max(0.25, viewportScale)
        : Math.max(0.25, viewportScale);
    const offsetComp = scale > 0 ? 28 / scale : 28;
    return {
      stem: topMid,
      handle: {
        x: topMid.x + (dx / len) * offsetComp,
        y: topMid.y + (dy / len) * offsetComp,
      },
    };
  }, [cropMode, displaySize.height, displaySize.width, selectedGeom, timeline.height, timeline.width, viewportScale]);

  const cropBoxGeom = useMemo(() => {
    if (!cropMode || !selectedGeom) return null;
    const item = selectedGeom.item;
    if (item.kind === 'mosaic' || item.kind === 'camera') return null;
    const W = Math.max(1, timeline.width);
    const H = Math.max(1, timeline.height);
    const uncroppedItem: TimelineItem = {
      ...item,
      transform: { ...(item.transform ?? {}), crop: undefined },
    };
    const uncroppedRect = measureItemBaseRect(
      project,
      timeline,
      uncroppedItem,
      selectedGeom.localFrame,
    );
    const uLeft = Math.max(0, Math.min(0.9, uncroppedRect.x / W));
    const uTop = Math.max(0, Math.min(0.9, uncroppedRect.y / H));
    const uRight = Math.max(0, Math.min(0.9, 1 - (uncroppedRect.x + uncroppedRect.width) / W));
    const uBottom = Math.max(0, Math.min(0.9, 1 - (uncroppedRect.y + uncroppedRect.height) / H));

    const curCrop = item.transform?.crop;
    const rawLeft = Math.max(0, curCrop?.left ?? 0);
    const rawTop = Math.max(0, curCrop?.top ?? 0);
    const rawRight = Math.max(0, curCrop?.right ?? 0);
    const rawBottom = Math.max(0, curCrop?.bottom ?? 0);

    const effLeft = Math.min(0.95, Math.max(uLeft, rawLeft));
    const effRight = Math.min(0.95 - effLeft, Math.max(uRight, rawRight));
    const effTop = Math.min(0.95, Math.max(uTop, rawTop));
    const effBottom = Math.min(0.95 - effTop, Math.max(uBottom, rawBottom));

    const x0 = effLeft * W;
    const x1 = (1 - effRight) * W;
    const y0 = effTop * H;
    const y1 = (1 - effBottom) * H;
    const xm = (x0 + x1) / 2;
    const ym = (y0 + y1) / 2;
    const mat = selectedGeom.matrix;

    const nw = projectMatrixPoint(mat, { x: x0, y: y0 });
    const n = projectMatrixPoint(mat, { x: xm, y: y0 });
    const ne = projectMatrixPoint(mat, { x: x1, y: y0 });
    const e = projectMatrixPoint(mat, { x: x1, y: ym });
    const se = projectMatrixPoint(mat, { x: x1, y: y1 });
    const s = projectMatrixPoint(mat, { x: xm, y: y1 });
    const sw = projectMatrixPoint(mat, { x: x0, y: y1 });
    const w = projectMatrixPoint(mat, { x: x0, y: ym });

    const ux0 = uncroppedRect.x;
    const uy0 = uncroppedRect.y;
    const ux1 = uncroppedRect.x + uncroppedRect.width;
    const uy1 = uncroppedRect.y + uncroppedRect.height;

    return {
      uncroppedCorners: [
        projectMatrixPoint(mat, { x: ux0, y: uy0 }),
        projectMatrixPoint(mat, { x: ux1, y: uy0 }),
        projectMatrixPoint(mat, { x: ux1, y: uy1 }),
        projectMatrixPoint(mat, { x: ux0, y: uy1 }),
      ] as const,
      corners: [nw, ne, se, sw] as const,
      handles: { nw, n, ne, e, se, s, sw, w },
      cropState: {
        left: rawLeft,
        top: rawTop,
        right: rawRight,
        bottom: rawBottom,
        effLeft,
        effTop,
        effRight,
        effBottom,
        uLeft,
        uTop,
        uRight,
        uBottom,
      },
    };
  }, [cropMode, project, selectedGeom, timeline]);

  const overlapAtSelection = useMemo(() => {
    if (!selectedGeom || !onRequestOverlapMenu) return null;
    const raw = hitTestCompositionItems(project, timeline, playheadFrame, selectedGeom.center);
    if (raw.length < 2) return null;
    return { point: selectedGeom.center, hits: raw };
  }, [onRequestOverlapMenu, playheadFrame, project, selectedGeom, timeline]);

  const computeSnap = useCallback(
    (
      rawDxComp: number,
      rawDyComp: number,
      startCorners: readonly [PreviewPoint, PreviewPoint, PreviewPoint, PreviewPoint],
      otherBoxes: readonly PreviewRect[],
      cssRect: DOMRect,
    ): { dxComp: number; dyComp: number; guides: SnapGuide[] } => {
      const W = timeline.width;
      const H = timeline.height;
      const scale = cssRect.width > 0 ? cssRect.width / W : 1;
      const threshold = SNAP_THRESHOLD_CSS_PX / Math.max(0.1, scale);

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const c of startCorners) {
        const px = c.x + rawDxComp;
        const py = c.y + rawDyComp;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      const midX = (minX + maxX) / 2;
      const midY = (minY + maxY) / 2;

      const xTargets: Array<{ pos: number; source: 'canvas' | 'layer' }> = [
        { pos: W * 0.5, source: 'canvas' },
        { pos: W * 0.05, source: 'canvas' },
        { pos: W * 0.95, source: 'canvas' },
        { pos: W * 0.1, source: 'canvas' },
        { pos: W * 0.9, source: 'canvas' },
        { pos: W / 3, source: 'canvas' },
        { pos: (W * 2) / 3, source: 'canvas' },
      ];
      const yTargets: Array<{ pos: number; source: 'canvas' | 'layer' }> = [
        { pos: H * 0.5, source: 'canvas' },
        { pos: H * 0.05, source: 'canvas' },
        { pos: H * 0.95, source: 'canvas' },
        { pos: H * 0.1, source: 'canvas' },
        { pos: H * 0.9, source: 'canvas' },
        { pos: H / 3, source: 'canvas' },
        { pos: (H * 2) / 3, source: 'canvas' },
      ];
      for (const b of otherBoxes) {
        xTargets.push(
          { pos: b.x, source: 'layer' },
          { pos: b.x + b.width / 2, source: 'layer' },
          { pos: b.x + b.width, source: 'layer' },
        );
        yTargets.push(
          { pos: b.y, source: 'layer' },
          { pos: b.y + b.height / 2, source: 'layer' },
          { pos: b.y + b.height, source: 'layer' },
        );
      }

      let bestSnapDx = 0;
      let bestDistX = threshold;
      let matchedX: SnapGuide | null = null;
      for (const anchorX of [midX, minX, maxX]) {
        for (const t of xTargets) {
          const dist = Math.abs(t.pos - anchorX);
          if (dist < bestDistX) {
            bestDistX = dist;
            bestSnapDx = t.pos - anchorX;
            matchedX = { axis: 'x', pos: t.pos, source: t.source };
          }
        }
      }

      let bestSnapDy = 0;
      let bestDistY = threshold;
      let matchedY: SnapGuide | null = null;
      for (const anchorY of [midY, minY, maxY]) {
        for (const t of yTargets) {
          const dist = Math.abs(t.pos - anchorY);
          if (dist < bestDistY) {
            bestDistY = dist;
            bestSnapDy = t.pos - anchorY;
            matchedY = { axis: 'y', pos: t.pos, source: t.source };
          }
        }
      }

      const guides: SnapGuide[] = [];
      if (matchedX) guides.push(matchedX);
      if (matchedY) guides.push(matchedY);

      return {
        dxComp: rawDxComp + bestSnapDx,
        dyComp: rawDyComp + bestSnapDy,
        guides,
      };
    },
    [timeline.height, timeline.width],
  );

  const finishGesture = useCallback(
    (commit: boolean) => {
      const g = gestureRef.current;
      if (!g) return;
      gestureRef.current = null;
      setSnapGuides([]);
      setDragHud(null);
      if (commit && g.moved && g.latestPatch && onCommitItemPatch) {
        const patch = g.latestPatch;
        const itemId = g.item.id;
        void onCommitItemPatch(itemId, patch).finally(() => {
          onLiveOverrideChange(itemId, null);
        });
      } else {
        onLiveOverrideChange(g.item.id, null);
      }
    },
    [onCommitItemPatch, onLiveOverrideChange],
  );

  const finishCaptionGesture = useCallback(
    (commit: boolean) => {
      const cg = captionGestureRef.current;
      if (!cg) return;
      captionGestureRef.current = null;
      setSnapGuides([]);
      setDragHud(null);
      if (commit && cg.moved && cg.latestLayout && onCommitCaptionLayout) {
        const trackId = cg.trackId;
        const layout = cg.latestLayout;
        void onCommitCaptionLayout(trackId, layout).finally(() => {
          onLiveCaptionLayoutChange?.(trackId, null);
        });
      } else {
        onLiveCaptionLayoutChange?.(cg.trackId, null);
      }
    },
    [onCommitCaptionLayout, onLiveCaptionLayoutChange],
  );

  useEffect(() => {
    return () => {
      if (gestureRef.current) {
        onLiveOverrideChange(gestureRef.current.item.id, null);
        gestureRef.current = null;
      }
      if (captionGestureRef.current) {
        onLiveCaptionLayoutChange?.(captionGestureRef.current.trackId, null);
        captionGestureRef.current = null;
      }
    };
  }, [onLiveCaptionLayoutChange, onLiveOverrideChange]);

  const applyCaptionGestureMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const cg = captionGestureRef.current;
      const root = rootRef.current;
      if (!cg || !root || cg.pointerId !== event.pointerId) return;

      const cssDx = event.clientX - cg.startClient.x;
      const cssDy = event.clientY - cg.startClient.y;
      if (!cg.moved && Math.hypot(cssDx, cssDy) < DRAG_THRESHOLD_PX) return;
      cg.moved = true;

      const rect = root.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const currentComp = clientToCompositionPoint(event.clientX, event.clientY, rect, timeline);
      const W = Math.max(1, timeline.width);
      const H = Math.max(1, timeline.height);
      const round4 = (n: number) => Math.round(n * 10000) / 10000;

      if (cg.mode === 'move') {
        const rawDxComp = (cssDx / rect.width) * W;
        const rawDyComp = (cssDy / rect.height) * H;
        const snapped = event.altKey
          ? { dxComp: rawDxComp, dyComp: rawDyComp, guides: [] }
          : computeSnap(rawDxComp, rawDyComp, cg.startCorners, cg.otherLayerBoxes, rect);

        const nextOffsetXRatio = round4(
          Math.max(-1, Math.min(1, cg.startOffsetXRatio + snapped.dxComp / W)),
        );
        const signedDy = cg.verticalAnchor === 'bottom' ? -snapped.dyComp : snapped.dyComp;
        const nextOffsetYRatio = round4(
          Math.max(-1, Math.min(1, cg.startOffsetYRatio + signedDy / H)),
        );
        const nextLayout: CaptionLayout = {
          ...cg.startLayout,
          offsetXRatio: nextOffsetXRatio,
          offsetYRatio: nextOffsetYRatio,
        };
        cg.latestLayout = nextLayout;
        setSnapGuides(snapped.guides);
        setDragHud(`X ${(nextOffsetXRatio * 100).toFixed(1)}% · Y ${(nextOffsetYRatio * 100).toFixed(1)}%`);
        onLiveCaptionLayoutChange?.(cg.trackId, nextLayout);
        return;
      }

      if (cg.mode === 'rotate') {
        const a0 = Math.atan2(cg.startComp.y - cg.startCenter.y, cg.startComp.x - cg.startCenter.x);
        const a1 = Math.atan2(currentComp.y - cg.startCenter.y, currentComp.x - cg.startCenter.x);
        const degDelta = ((a1 - a0) * 180) / Math.PI;
        let nextRot = cg.startRotation + degDelta;
        if (event.shiftKey) {
          nextRot = Math.round(nextRot / 15) * 15;
        }
        nextRot = Math.round(nextRot * 10) / 10;
        const nextLayout: CaptionLayout = {
          ...cg.startLayout,
          rotation: nextRot,
        };
        cg.latestLayout = nextLayout;
        setDragHud(`${Math.round(nextRot)}°`);
        onLiveCaptionLayoutChange?.(cg.trackId, nextLayout);
        return;
      }

      if (cg.mode === 'scale' && cg.handle) {
        const handle = cg.handle;
        const isRightSide = handle === 'e' || handle === 'ne' || handle === 'se';
        const isLeftSide = handle === 'w' || handle === 'nw' || handle === 'sw';
        if (!isRightSide && !isLeftSide) return;
        const anchorOppositeEdge =
          event.altKey ||
          (cg.textAlign === 'left' && isRightSide) ||
          (cg.textAlign === 'right' && isLeftSide);
        const nextLayout = computeCaptionBoxResizeLayout({
          handle: handle as 'nw' | 'ne' | 'e' | 'se' | 'sw' | 'w',
          startLayout: cg.startLayout,
          startWidthRatio: cg.startWidthRatio,
          startOffsetXRatio: cg.startOffsetXRatio,
          startOffsetYRatio: cg.startOffsetYRatio,
          startScaleX: cg.startScaleX,
          startRotationDeg: cg.startRotation,
          verticalAnchor: cg.verticalAnchor,
          startCenter: cg.startCenter,
          startComp: cg.startComp,
          currentComp,
          timelineWidth: W,
          timelineHeight: H,
          anchorOppositeEdge,
        });
        cg.latestLayout = nextLayout;
        setDragHud(
          tt('文本框宽 {pct}%', 'Box Width {pct}%', {
            pct: Math.round((nextLayout.widthRatio ?? 0.8) * 100),
          }),
        );
        onLiveCaptionLayoutChange?.(cg.trackId, nextLayout);
      }
    },
    [computeSnap, onLiveCaptionLayoutChange, timeline, tt],
  );

  const applyGestureMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const g = gestureRef.current;
      const root = rootRef.current;
      if (!g || !root || g.pointerId !== event.pointerId) return;

      const cssDx = event.clientX - g.startClient.x;
      const cssDy = event.clientY - g.startClient.y;
      if (!g.moved && Math.hypot(cssDx, cssDy) < DRAG_THRESHOLD_PX) return;
      g.moved = true;

      const rect = root.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const currentComp = clientToCompositionPoint(event.clientX, event.clientY, rect, timeline);
      const W = timeline.width;
      const H = timeline.height;

      if (g.mode === 'move') {
        const rawDxComp = (cssDx / rect.width) * W;
        const rawDyComp = (cssDy / rect.height) * H;
        const snapped = event.altKey
          ? { dxComp: rawDxComp, dyComp: rawDyComp, guides: [] }
          : computeSnap(rawDxComp, rawDyComp, g.startCorners, g.otherLayerBoxes, rect);

        const nextX = coerceKeyframeValue('x', g.startTransform.x + (snapped.dxComp / W) * 100);
        const nextY = coerceKeyframeValue('y', g.startTransform.y + (snapped.dyComp / H) * 100);
        const { override, commitPatch } = buildTransformOrKeyframeOverride(g.item, g.localFrame, {
          x: nextX,
          y: nextY,
        });
        g.latestPatch = commitPatch;
        setSnapGuides(snapped.guides);
        setDragHud(`X ${nextX.toFixed(1)}% · Y ${nextY.toFixed(1)}%`);
        onLiveOverrideChange(g.item.id, override);
        return;
      }

      if (g.mode === 'rotate') {
        const a0 = Math.atan2(g.startComp.y - g.startCenter.y, g.startComp.x - g.startCenter.x);
        const a1 = Math.atan2(currentComp.y - g.startCenter.y, currentComp.x - g.startCenter.x);
        let degDelta = ((a1 - a0) * 180) / Math.PI;
        let nextRot = g.startTransform.rotation + degDelta;
        if (event.shiftKey) {
          nextRot = Math.round(nextRot / 15) * 15;
        }
        nextRot = coerceKeyframeValue('rotation', Math.round(nextRot * 10) / 10);
        const { override, commitPatch } = buildTransformOrKeyframeOverride(g.item, g.localFrame, {
          rotation: nextRot,
        });
        g.latestPatch = commitPatch;
        setDragHud(`${Math.round(nextRot)}°`);
        onLiveOverrideChange(g.item.id, override);
        return;
      }

      if (g.mode === 'crop' && g.handle && g.startCrop && g.startLocalComp) {
        const curLocal = inverseMatrixPoint(selectedGeom?.matrix ?? computeItemGeometry(project, timeline, g.item, playheadFrame, false).matrix, currentComp);
        if (!curLocal) return;
        const dxNorm = (curLocal.x - g.startLocalComp.x) / W;
        const dyNorm = (curLocal.y - g.startLocalComp.y) / H;
        const sc = g.startCrop;
        const h = g.handle;
        const minSpan = 0.04;
        const round4 = (n: number) => Math.round(n * 10000) / 10000;

        let nextLeft = sc.left;
        let nextRight = sc.right;
        let nextTop = sc.top;
        let nextBottom = sc.bottom;

        if (h.includes('w')) {
          const cand = Math.max(0, Math.min(1 - minSpan - sc.effRight, sc.effLeft + dxNorm));
          nextLeft = cand <= sc.uLeft + 0.002 ? 0 : round4(cand);
        }
        if (h.includes('e')) {
          const cand = Math.max(0, Math.min(1 - minSpan - nextLeft, sc.effRight - dxNorm));
          nextRight = cand <= sc.uRight + 0.002 ? 0 : round4(cand);
        }
        if (h.includes('n')) {
          const cand = Math.max(0, Math.min(1 - minSpan - sc.effBottom, sc.effTop + dyNorm));
          nextTop = cand <= sc.uTop + 0.002 ? 0 : round4(cand);
        }
        if (h.includes('s')) {
          const cand = Math.max(0, Math.min(1 - minSpan - nextTop, sc.effBottom - dyNorm));
          nextBottom = cand <= sc.uBottom + 0.002 ? 0 : round4(cand);
        }

        const nextCrop: FlexCrop = {
          left: nextLeft,
          right: nextRight,
          top: nextTop,
          bottom: nextBottom,
        };
        g.latestPatch = { transform: { crop: nextCrop } };
        setDragHud(
          `${tt('裁剪', 'Crop')} L${Math.round(nextLeft * 100)}% R${Math.round(nextRight * 100)}% T${Math.round(nextTop * 100)}% B${Math.round(nextBottom * 100)}%`,
        );
        onLiveOverrideChange(g.item.id, { transform: { crop: nextCrop } });
        return;
      }

      if (g.mode === 'scale' && g.handle) {
        const handle = g.handle;
        if (g.item.kind === 'text' && g.startTextBox) {
          const isRightSide = handle === 'e' || handle === 'ne' || handle === 'se';
          const isLeftSide = handle === 'w' || handle === 'nw' || handle === 'sw';
          if (!isRightSide && !isLeftSide) return;
          const resized = computeTextBoxResizeUpdate({
            handle: handle as 'nw' | 'ne' | 'e' | 'se' | 'sw' | 'w',
            boxEdgeMode: g.startTextBox.boxEdgeMode,
            startMaxWidth: g.startTextBox.startMaxWidth,
            maxAllowedWidth: g.startTextBox.maxAllowedWidth,
            startTransform: g.startTransform,
            fitScale: g.startTextBox.fitScale,
            startCenter: g.startCenter,
            startComp: g.startComp,
            currentComp,
            anchorOppositeEdge: event.altKey,
          });
          const propsPatch: Record<string, unknown> = { maxWidth: resized.maxWidth };
          if (resized.shiftTransform) {
            const { override, commitPatch } = buildTransformOrKeyframeOverride(
              g.item,
              g.localFrame,
              resized.shiftTransform,
            );
            g.latestPatch = { ...commitPatch, props: propsPatch };
            onLiveOverrideChange(g.item.id, { ...override, props: propsPatch });
          } else {
            g.latestPatch = { props: propsPatch };
            onLiveOverrideChange(g.item.id, { props: propsPatch });
          }
          const pctVal = Math.round((resized.maxWidth / Math.max(1, g.startTextBox.dw)) * 100);
          setDragHud(tt('文本框宽 {pct}%', 'Box Width {pct}%', { pct: pctVal }));
          return;
        }
        const isCorner =
          handle === 'nw' || handle === 'ne' || handle === 'se' || handle === 'sw';
        const hasScaleKf = Boolean(g.item.keyframes?.scale?.length);
        const hasScaleXKf = Boolean(g.item.keyframes?.scaleX?.length);
        const hasScaleYKf = Boolean(g.item.keyframes?.scaleY?.length);

        if (isCorner) {
          const d0 = Math.hypot(g.startComp.x - g.startCenter.x, g.startComp.y - g.startCenter.y);
          const d1 = Math.hypot(currentComp.x - g.startCenter.x, currentComp.y - g.startCenter.y);
          const factor = d0 > 1e-3 ? Math.max(0.05, d1 / d0) : 1;
          const nextSX = Math.max(0.05, coerceKeyframeValue('scaleX', g.startTransform.scaleX * factor));
          const nextSY = Math.max(0.05, coerceKeyframeValue('scaleY', g.startTransform.scaleY * factor));
          const values =
            hasScaleKf && !hasScaleXKf && !hasScaleYKf
              ? { scale: Math.max(0.05, coerceKeyframeValue('scale', g.startTransform.scaleX * factor)) }
              : !hasScaleKf && !hasScaleXKf && !hasScaleYKf && Math.abs(nextSX - nextSY) < 1e-4
                ? { scale: nextSX, scaleX: nextSX, scaleY: nextSY }
                : { scaleX: nextSX, scaleY: nextSY };
          const { override, commitPatch } = buildTransformOrKeyframeOverride(
            g.item,
            g.localFrame,
            values,
          );
          g.latestPatch = commitPatch;
          setDragHud(`${Math.round((values.scale ?? nextSX) * 100)}%`);
          onLiveOverrideChange(g.item.id, override);
        } else {
          // Edge grip scales along layer's local X (e/w) or Y (n/s) axis
          const rad = (g.startTransform.rotation * Math.PI) / 180;
          const isHoriz = handle === 'e' || handle === 'w';
          const axis = isHoriz
            ? { x: Math.cos(rad), y: Math.sin(rad) }
            : { x: -Math.sin(rad), y: Math.cos(rad) };
          const p0 =
            (g.startComp.x - g.startCenter.x) * axis.x +
            (g.startComp.y - g.startCenter.y) * axis.y;
          const p1 =
            (currentComp.x - g.startCenter.x) * axis.x +
            (currentComp.y - g.startCenter.y) * axis.y;
          const factor = Math.abs(p0) > 1e-3 ? Math.max(0.05, Math.abs(p1) / Math.abs(p0)) : 1;
          const scaleCurve = g.item.keyframes?.scale;
          const targetItem: TimelineItem =
            scaleCurve?.length && (!hasScaleXKf || !hasScaleYKf)
              ? {
                  ...g.item,
                  keyframes: {
                    ...(g.item.keyframes ?? {}),
                    scale: [],
                    scaleX: hasScaleXKf
                      ? g.item.keyframes!.scaleX
                      : scaleCurve.map((k) => ({ ...k, value: coerceKeyframeValue('scaleX', k.value) })),
                    scaleY: hasScaleYKf
                      ? g.item.keyframes!.scaleY
                      : scaleCurve.map((k) => ({ ...k, value: coerceKeyframeValue('scaleY', k.value) })),
                  },
                }
              : g.item;
          const values = isHoriz
            ? {
                scaleX: Math.max(
                  0.05,
                  coerceKeyframeValue('scaleX', g.startTransform.scaleX * factor),
                ),
              }
            : {
                scaleY: Math.max(
                  0.05,
                  coerceKeyframeValue('scaleY', g.startTransform.scaleY * factor),
                ),
              };
          const { override, commitPatch } = buildTransformOrKeyframeOverride(
            targetItem,
            g.localFrame,
            values,
          );
          g.latestPatch = commitPatch;
          const pct = Math.round((isHoriz ? values.scaleX! : values.scaleY!) * 100);
          setDragHud(isHoriz ? `W ${pct}%` : `H ${pct}%`);
          onLiveOverrideChange(g.item.id, override);
        }
      }
    },
    [computeSnap, onLiveOverrideChange, playheadFrame, project, selectedGeom, timeline, tt],
  );

  const tryOpenDoubleClickEditor = useCallback(
    (compPt: PreviewPoint): boolean => {
      if (!onOpenInlineTextEdit || disabled) return false;
      const rawHits = hitTestCompositionItems(project, timeline, playheadFrame, compPt);
      const alphaHits = onRequestAlphaHitTest ? onRequestAlphaHitTest(compPt, rawHits) : rawHits;
      const hits = alphaHits.length > 0 ? alphaHits : rawHits;
      const topEditableHit = hits.find(
        (h) => h.item.kind === 'text' || h.item.kind === 'motion-graphic',
      );
      const fallbackSelectedHit =
        !topEditableHit && selectedGeom &&
        (selectedGeom.item.kind === 'text' || selectedGeom.item.kind === 'motion-graphic') &&
        rawHits.some((h) => h.item.id === selectedGeom.item.id)
          ? selectedGeom
          : undefined;
      const editableHit = topEditableHit ?? fallbackSelectedHit;
      const captionHit = findActiveCaptionAtFrame(project, timeline, playheadFrame, compPt);

      if (captionHit && pointInQuad(compPt, captionHit.corners)) {
        if (!editableHit || (topEditableHit && hits.indexOf(topEditableHit) > 0)) {
          onOpenInlineTextEdit({ kind: 'caption', hit: captionHit });
          return true;
        }
      }
      if (editableHit) {
        onSelectItem(editableHit.item.id);
        if (editableHit.item.kind === 'motion-graphic') {
          onOpenInlineTextEdit({ kind: 'explainer', itemId: editableHit.item.id });
        } else {
          onOpenInlineTextEdit({ kind: 'text', itemId: editableHit.item.id });
        }
        return true;
      }
      return false;
    },
    [
      disabled,
      onOpenInlineTextEdit,
      onRequestAlphaHitTest,
      onSelectItem,
      playheadFrame,
      project,
      selectedGeom,
      timeline,
    ],
  );

  const collectSnapBoxes = useCallback(
    (excludeItemId?: string): PreviewRect[] => {
      const boxes: PreviewRect[] = [];
      for (const other of visibleSelectableItems(timeline, playheadFrame)) {
        if (excludeItemId && other.id === excludeItemId) continue;
        const g = computeItemGeometry(project, timeline, other, playheadFrame, false);
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const c of g.corners) {
          if (c.x < minX) minX = c.x;
          if (c.x > maxX) maxX = c.x;
          if (c.y < minY) minY = c.y;
          if (c.y > maxY) maxY = c.y;
        }
        const box = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
        if (
          Math.abs(box.x) < 1 &&
          Math.abs(box.y) < 1 &&
          Math.abs(box.width - timeline.width) < 1 &&
          Math.abs(box.height - timeline.height) < 1
        ) {
          continue;
        }
        boxes.push(box);
      }
      return boxes;
    },
    [playheadFrame, project, timeline],
  );

  const beginCaptionGesture = (
    event: ReactPointerEvent<HTMLDivElement>,
    compPt: PreviewPoint,
    hit: ActiveCaptionHit,
    mode: CaptionGestureState['mode'],
    handle?: ScaleHandleId,
  ) => {
    if (disabled || !onCommitCaptionLayout) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);

    const existing = hit.captions.layout ?? {};
    const startLayout: CaptionLayout = {
      anchor: existing.anchor ?? hit.anchor,
      offsetXRatio: existing.offsetXRatio ?? hit.offsetXRatio,
      offsetYRatio: existing.offsetYRatio ?? hit.offsetYRatio,
      widthRatio: existing.widthRatio ?? hit.widthRatio,
      scale: existing.scale ?? 1,
      scaleX: existing.scaleX ?? hit.scaleX,
      scaleY: existing.scaleY ?? hit.scaleY,
      rotation: existing.rotation ?? hit.rotationDeg,
      opacity: existing.opacity ?? hit.opacity,
    };

    captionGestureRef.current = {
      pointerId: event.pointerId,
      mode,
      handle,
      trackId: hit.trackId,
      startClient: { x: event.clientX, y: event.clientY },
      startComp: compPt,
      startCenter: hit.center,
      startCorners: hit.corners,
      verticalAnchor: hit.verticalAnchor,
      startLayout,
      startOffsetXRatio: startLayout.offsetXRatio ?? 0,
      startOffsetYRatio: startLayout.offsetYRatio ?? 0,
      startWidthRatio: startLayout.widthRatio ?? hit.widthRatio,
      startScaleX: startLayout.scaleX ?? startLayout.scale ?? 1,
      startScaleY: startLayout.scaleY ?? startLayout.scale ?? 1,
      startRotation: startLayout.rotation ?? 0,
      textAlign: hit.textAlign,
      otherLayerBoxes: mode === 'move' ? collectSnapBoxes() : [],
      moved: false,
      latestLayout: null,
    };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || gestureRef.current || captionGestureRef.current) return;
    onClearSubTarget?.();
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const compPt = clientToCompositionPoint(event.clientX, event.clientY, rect, timeline);
    const uiPt: PreviewPoint = { x: event.clientX - rect.left, y: event.clientY - rect.top };

    const captionHandleAttr =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-preview-caption-handle]')?.dataset
            .previewCaptionHandle
        : undefined;
    if (captionHandleAttr && selectedCaptionHit && !cropMode) {
      if (captionHandleAttr === 'rotate') {
        beginCaptionGesture(event, compPt, selectedCaptionHit, 'rotate');
        return;
      }
      if (CAPTION_HANDLE_KEYS.includes(captionHandleAttr as ScaleHandleId)) {
        beginCaptionGesture(
          event,
          compPt,
          selectedCaptionHit,
          'scale',
          captionHandleAttr as ScaleHandleId,
        );
        return;
      }
    }

    const handleAttr =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-preview-handle]')?.dataset.previewHandle
        : undefined;
    const cropHandleAttr =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-preview-crop-handle]')?.dataset.previewCropHandle
        : undefined;

    let targetGeom: ItemScreenGeometry | null = null;
    let mode: GestureState['mode'] = 'move';
    let handle: ScaleHandleId | undefined;
    let startCropState: GestureState['startCrop'] | undefined;
    let startLocalComp: PreviewPoint | undefined;

    if (cropHandleAttr && cropMode && selectedGeom && cropBoxGeom) {
      if (HANDLE_KEYS.includes(cropHandleAttr as ScaleHandleId)) {
        mode = 'crop';
        handle = cropHandleAttr as ScaleHandleId;
        targetGeom = selectedGeom;
        startCropState = { ...cropBoxGeom.cropState };
        startLocalComp = inverseMatrixPoint(selectedGeom.matrix, compPt) ?? compPt;
      }
    } else if (handleAttr && selectedGeom) {
      if (handleAttr === 'rotate') {
        mode = 'rotate';
        targetGeom = selectedGeom;
      } else if (HANDLE_KEYS.includes(handleAttr as ScaleHandleId)) {
        mode = 'scale';
        handle = handleAttr as ScaleHandleId;
        targetGeom = selectedGeom;
      }
    }

    if (!targetGeom) {
      const rawHits = hitTestCompositionItems(project, timeline, playheadFrame, compPt);
      const hits = onRequestAlphaHitTest ? onRequestAlphaHitTest(compPt, rawHits) : rawHits;
      const hasForegroundOverlayHit = hits.some(
        (h) =>
          h.item.kind === 'text' ||
          h.item.kind === 'shape' ||
          h.item.kind === 'motion-graphic' ||
          h.item.kind === 'svg',
      );
      if (!hasForegroundOverlayHit) {
        const directCaptionHit = findActiveCaptionAtFrame(project, timeline, playheadFrame, compPt);
        const captionHit =
          directCaptionHit ??
          (selectedCaptionHit &&
          !cropMode &&
          !selectedGeom &&
          pointInQuad(compPt, selectedCaptionHit.corners)
            ? selectedCaptionHit
            : null);
        if (captionHit && pointInQuad(compPt, captionHit.corners)) {
          const cueId =
            captionHit.captions.words?.[captionHit.cueIndex]?.id ??
            `cue-idx-${captionHit.cueIndex}`;
          onSelectCue?.(cueId);
          cycleRef.current = null;
          const now = Date.now();
          const prev = lastClickRef.current;
          const capKey = `cap:${captionHit.trackId}:${captionHit.cueIndex}`;
          if (prev && prev.targetKey === capKey && now - prev.at <= DOUBLE_CLICK_MS) {
            lastClickRef.current = null;
            onOpenInlineTextEdit?.({ kind: 'caption', hit: captionHit });
          } else {
            lastClickRef.current = { targetKey: capKey, at: now };
            beginCaptionGesture(event, compPt, captionHit, 'move');
          }
          return;
        }
      }
      if (hits.length === 0) {
        cycleRef.current = null;
        if (selectedItemId !== null) onSelectItem(null);
        if (selectedCueId !== null) onSelectCue?.(null);

        // Check double-click on caption even when no item hit
        const captionHit = findActiveCaptionAtFrame(project, timeline, playheadFrame, compPt);
        if (captionHit && pointInQuad(compPt, captionHit.corners)) {
          const cueId =
            captionHit.captions.words?.[captionHit.cueIndex]?.id ??
            `cue-idx-${captionHit.cueIndex}`;
          onSelectCue?.(cueId);
          const now = Date.now();
          const prev = lastClickRef.current;
          const capKey = `cap:${captionHit.trackId}:${captionHit.cueIndex}`;
          if (prev && prev.targetKey === capKey && now - prev.at <= DOUBLE_CLICK_MS) {
            lastClickRef.current = null;
            onOpenInlineTextEdit?.({ kind: 'caption', hit: captionHit });
          } else {
            lastClickRef.current = { targetKey: capKey, at: now };
            beginCaptionGesture(event, compPt, captionHit, 'move');
          }
        } else {
          lastClickRef.current = null;
        }
        return;
      }

      const prevCycle = cycleRef.current;
      const ids = hits.map((h) => h.item.id);
      const sameStack =
        prevCycle &&
        Math.hypot(uiPt.x - prevCycle.point.x, uiPt.y - prevCycle.point.y) <= 4 &&
        prevCycle.ids.length === ids.length &&
        prevCycle.ids.every((id, idx) => id === ids[idx]);

      const isDoubleClickFollowup =
        sameStack &&
        (event.detail >= 2 ||
          (lastClickRef.current !== null &&
            Date.now() - lastClickRef.current.at <= DOUBLE_CLICK_MS)) &&
        prevCycle !== null &&
        ['text', 'motion-graphic'].includes(hits[prevCycle.index]?.item.kind ?? '');

      if (selectedGeom && hits.some((h) => h.item.id === selectedGeom.item.id) && !sameStack) {
        targetGeom = hits.find((h) => h.item.id === selectedGeom.item.id) ?? hits[0]!;
        cycleRef.current = { point: uiPt, ids, index: hits.findIndex((h) => h.item.id === targetGeom!.item.id) };
      } else {
        const nextIdx = sameStack
          ? isDoubleClickFollowup
            ? prevCycle!.index
            : (prevCycle!.index + 1) % hits.length
          : 0;
        targetGeom = hits[nextIdx]!;
        cycleRef.current = { point: uiPt, ids, index: nextIdx };
      }

      if (selectedItemId !== targetGeom.item.id) {
        onSelectItem(targetGeom.item.id);
      }
    }

    if (disabled) {
      // Allow double-click only when not disabled; still select on click when locked? No, don't mutate.
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);

    const otherLayerBoxes: PreviewRect[] = [];
    for (const other of visibleSelectableItems(timeline, playheadFrame)) {
      if (other.id === targetGeom.item.id) continue;
      const g = computeItemGeometry(project, timeline, other, playheadFrame, false);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const c of g.corners) {
        if (c.x < minX) minX = c.x;
        if (c.x > maxX) maxX = c.x;
        if (c.y < minY) minY = c.y;
        if (c.y > maxY) maxY = c.y;
      }
      const box = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      // Skip boxes that just match the exact full canvas
      if (
        Math.abs(box.x) < 1 &&
        Math.abs(box.y) < 1 &&
        Math.abs(box.width - timeline.width) < 1 &&
        Math.abs(box.height - timeline.height) < 1
      ) {
        continue;
      }
      otherLayerBoxes.push(box);
    }

    let startTextBox: GestureState['startTextBox'];
    if (
      mode === 'scale' &&
      targetGeom.item.kind === 'text' &&
      targetGeom.item.props?.writingMode !== 'vertical-rl'
    ) {
      const style = resolveTextStyle(targetGeom.item.props ?? {});
      const dw = targetGeom.item.width && targetGeom.item.width > 0 ? targetGeom.item.width : 1920;
      const dh = targetGeom.item.height && targetGeom.item.height > 0 ? targetGeom.item.height : 1080;
      const fitScale = Math.min(Math.max(1, timeline.width) / dw, Math.max(1, timeline.height) / dh);
      const accentLeft = style.accentBarPosition === 'left' ? style.accentBarWidth : 0;
      const padXTotal = style.backgroundPaddingX * 2 + accentLeft;
      const measuredW = Math.max(
        80,
        Math.round(targetGeom.baseRect.width / Math.max(1e-3, fitScale) - padXTotal),
      );
      const startMaxWidth = style.maxWidth ?? measuredW;
      const boxEdgeMode: 'left' | 'center' | 'right' =
        style.anchor === 'top-left' || style.anchor === 'middle-left' || style.align === 'left'
          ? 'left'
          : style.align === 'right'
            ? 'right'
            : 'center';
      startTextBox = {
        dw,
        fitScale,
        startMaxWidth,
        maxAllowedWidth: Math.max(dw, startMaxWidth),
        boxEdgeMode,
      };
    }

    gestureRef.current = {
      pointerId: event.pointerId,
      mode,
      handle,
      item: targetGeom.item,
      localFrame: targetGeom.localFrame,
      startClient: { x: event.clientX, y: event.clientY },
      startComp: compPt,
      startLocalComp,
      startCenter: targetGeom.center,
      startTransform: { ...targetGeom.transform },
      startCrop: startCropState,
      startCorners: targetGeom.corners,
      startTextBox,
      otherLayerBoxes,
      moved: false,
      latestPatch: null,
    };
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!onRequestOverlapMenu) return;
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const compPt = clientToCompositionPoint(event.clientX, event.clientY, rect, timeline);
    const hits = hitTestCompositionItems(project, timeline, playheadFrame, compPt);
    if (hits.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    onRequestOverlapMenu(event.clientX, event.clientY, compPt, hits);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const cg = captionGestureRef.current;
    if (cg && cg.pointerId === event.pointerId) {
      applyCaptionGestureMove(event);
      const moved = cg.moved;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      finishCaptionGesture(true);
      if (moved) {
        lastClickRef.current = null;
      }
      return;
    }

    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;
    applyGestureMove(event);
    const moved = g.moved;
    const item = g.item;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    finishGesture(true);

    if (!moved) {
      const root = rootRef.current;
      const rect = root?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const compPt = clientToCompositionPoint(event.clientX, event.clientY, rect, timeline);
        const now = Date.now();
        const prev = lastClickRef.current;
        const captionHit = findActiveCaptionAtFrame(project, timeline, playheadFrame, compPt);
        const key =
          captionHit && pointInQuad(compPt, captionHit.corners) && item.kind !== 'text'
            ? `cap:${captionHit.trackId}:${captionHit.cueIndex}`
            : `item:${item.id}`;
        if (prev && prev.targetKey === key && now - prev.at <= DOUBLE_CLICK_MS) {
          lastClickRef.current = null;
          tryOpenDoubleClickEditor(compPt);
        } else {
          lastClickRef.current = { targetKey: key, at: now };
        }
      }
    } else {
      lastClickRef.current = null;
    }
  };

  const onDoubleClick = (event: ReactPointerEvent<HTMLDivElement>) => {
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const compPt = clientToCompositionPoint(event.clientX, event.clientY, rect, timeline);
    if (tryOpenDoubleClickEditor(compPt)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const pct = (pt: PreviewPoint) => ({
    left: `${(pt.x / Math.max(1, timeline.width)) * 100}%`,
    top: `${(pt.y / Math.max(1, timeline.height)) * 100}%`,
  });

  const handleInvScale = 1 / Math.max(0.25, viewportScale);
  const activeHudGeom = selectedGeom ?? selectedCaptionHit;

  return (
    <div
      ref={rootRef}
      data-preview-transform-overlay="true"
      data-crop-mode-active={!isPlaying && cropMode ? 'true' : 'false'}
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 3,
        outline: 'none',
        touchAction: 'none',
      }}
      onPointerDown={onPointerDown}
      onPointerMove={(e) => {
        if (captionGestureRef.current?.pointerId === e.pointerId) {
          applyCaptionGestureMove(e);
        } else {
          applyGestureMove(e);
        }
      }}
      onPointerUp={onPointerUp}
      onPointerCancel={(e) => {
        if (captionGestureRef.current?.pointerId === e.pointerId) finishCaptionGesture(false);
        if (gestureRef.current?.pointerId === e.pointerId) finishGesture(false);
      }}
      onLostPointerCapture={() => {
        finishCaptionGesture(false);
        finishGesture(false);
      }}
      onDoubleClick={onDoubleClick}
      onContextMenu={handleContextMenu}
    >
      {/* Snap Guide Lines & Selection Outline */}
      <svg
        viewBox={`0 0 ${timeline.width} ${timeline.height}`}
        preserveAspectRatio="none"
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          overflow: 'visible',
          pointerEvents: 'none',
        }}
      >
        {snapGuides.map((g, idx) => {
          const color = g.source === 'canvas' ? '#00e5ff' : '#ff3bd4';
          return g.axis === 'x' ? (
            <line
              key={`sx-${idx}`}
              x1={g.pos}
              y1={0}
              x2={g.pos}
              y2={timeline.height}
              stroke={color}
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ) : (
            <line
              key={`sy-${idx}`}
              x1={0}
              y1={g.pos}
              x2={timeline.width}
              y2={g.pos}
              stroke={color}
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}

        {selectedGeom && rotateHandle && !cropMode && (
          <>
            <polygon
              data-preview-selection={selectedGeom.item.id}
              points={selectedGeom.corners.map((p) => `${p.x},${p.y}`).join(' ')}
              fill="none"
              stroke="var(--cc-accent, #3b9eff)"
              strokeOpacity={hasActiveSubTarget ? 0.35 : 1}
              strokeDasharray={hasActiveSubTarget ? '4 4' : undefined}
              strokeWidth={hasActiveSubTarget ? 1 : 1.5}
              vectorEffect="non-scaling-stroke"
            />
            {!hasActiveSubTarget && (
              <line
                x1={rotateHandle.stem.x}
                y1={rotateHandle.stem.y}
                x2={rotateHandle.handle.x}
                y2={rotateHandle.handle.y}
                stroke="var(--cc-accent, #3b9eff)"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
            )}
          </>
        )}

        {selectedCaptionHit && captionRotateHandle && !cropMode && (
          <>
            <polygon
              data-preview-caption-selection={selectedCueId ?? undefined}
              points={selectedCaptionHit.corners.map((p) => `${p.x},${p.y}`).join(' ')}
              fill="rgba(191, 90, 242, 0.08)"
              stroke="var(--cc-track-caption, #bf5af2)"
              strokeWidth={1.75}
              vectorEffect="non-scaling-stroke"
            />
            <line
              x1={captionRotateHandle.stem.x}
              y1={captionRotateHandle.stem.y}
              x2={captionRotateHandle.handle.x}
              y2={captionRotateHandle.handle.y}
              stroke="var(--cc-track-caption, #bf5af2)"
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
            />
          </>
        )}

        {selectedGeom && cropMode && cropBoxGeom && (
          <>
            <polygon
              points={cropBoxGeom.uncroppedCorners.map((p) => `${p.x},${p.y}`).join(' ')}
              fill="none"
              stroke="rgba(255, 255, 255, 0.35)"
              strokeWidth={1}
              strokeDasharray="4 4"
              vectorEffect="non-scaling-stroke"
            />
            <polygon
              data-preview-selection={selectedGeom.item.id}
              data-preview-crop-box={selectedGeom.item.id}
              points={cropBoxGeom.corners.map((p) => `${p.x},${p.y}`).join(' ')}
              fill="rgba(59, 158, 255, 0.06)"
              stroke="#30d158"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          </>
        )}
      </svg>

      {/* Scale / Text-Box Width Grips & Top Rotation Handle (Transform Mode) */}
      {selectedGeom && rotateHandle && !cropMode && !disabled && !hasActiveSubTarget && (
        <>
          {(() => {
            const isTextItem =
              selectedGeom.item.kind === 'text' &&
              selectedGeom.item.props?.writingMode !== 'vertical-rl';
            return (isTextItem ? CAPTION_HANDLE_KEYS : HANDLE_KEYS).map((key) => {
              const pt = selectedGeom.handles[key];
              const isCorner = key.length === 2;
              const scaleFactor = Math.min(1.6, Math.max(0.75, handleInvScale));
              const width = (isTextItem ? (isCorner ? 10 : 6) : isCorner ? 10 : 8) * scaleFactor;
              const height = (isTextItem ? (isCorner ? 10 : 18) : isCorner ? 10 : 8) * scaleFactor;
              return (
                <button
                  key={key}
                  type="button"
                  data-preview-handle={key}
                  aria-label={
                    isTextItem
                      ? tt('文本框宽度控制点 {handle}', 'Text box width handle {handle}', { handle: key })
                      : tt('缩放控制点 {handle}', 'Resize handle {handle}', { handle: key })
                  }
                  title={
                    isTextItem
                      ? tt(
                          '拖动调整文本框宽度（自动换行，不改变字号）',
                          'Drag to resize text box width (reflows text without scaling font)',
                        )
                      : undefined
                  }
                  style={{
                    position: 'absolute',
                    ...pct(pt),
                    width,
                    height,
                    transform: 'translate(-50%, -50%)',
                    padding: 0,
                    borderRadius: isCorner ? 2 : 999,
                    background: '#ffffff',
                    border: '1.5px solid var(--cc-accent, #3b9eff)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.55)',
                    cursor: isTextItem ? 'ew-resize' : HANDLE_CURSORS[key],
                  }}
                />
              );
            });
          })()}

          <button
            type="button"
            data-preview-handle="rotate"
            aria-label={tt('旋转图层', 'Rotate layer')}
            title={tt('拖动旋转（按住 Shift 以 15° 对齐）', 'Drag to rotate (Hold Shift for 15° snap)')}
            style={{
              position: 'absolute',
              ...pct(rotateHandle.handle),
              width: 12 * Math.min(1.6, Math.max(0.75, handleInvScale)),
              height: 12 * Math.min(1.6, Math.max(0.75, handleInvScale)),
              transform: 'translate(-50%, -50%)',
              padding: 0,
              borderRadius: '50%',
              background: '#ffffff',
              border: '2px solid var(--cc-accent, #3b9eff)',
              boxShadow: '0 1px 4px rgba(0,0,0,0.6)',
              cursor: 'grab',
            }}
          />
        </>
      )}

      {/* 6 Width Grips & Top Rotation Handle (Caption Text Box Selection) */}
      {selectedCaptionHit && captionRotateHandle && !cropMode && !disabled && !selectedGeom && (
        <>
          {CAPTION_HANDLE_KEYS.map((key) => {
            const pt = selectedCaptionHit.handles[key];
            const isCorner = key.length === 2;
            const scaleFactor = Math.min(1.6, Math.max(0.75, handleInvScale));
            const width = (isCorner ? 10 : 6) * scaleFactor;
            const height = (isCorner ? 10 : 18) * scaleFactor;
            return (
              <button
                key={`cap-${key}`}
                type="button"
                data-preview-caption-handle={key}
                aria-label={tt('字幕文本框宽度控制点 {handle}', 'Caption text box width handle {handle}', { handle: key })}
                title={tt(
                  '拖动调整字幕文本框宽度（自动换行，不改变字号）',
                  'Drag to resize caption text box width (reflows text without scaling font)',
                )}
                style={{
                  position: 'absolute',
                  ...pct(pt),
                  width,
                  height,
                  transform: 'translate(-50%, -50%)',
                  padding: 0,
                  borderRadius: isCorner ? 2 : 999,
                  background: '#ffffff',
                  border: '1.5px solid var(--cc-track-caption, #bf5af2)',
                  boxShadow: '0 1px 3px rgba(0,0,0,0.55)',
                  cursor: 'ew-resize',
                }}
              />
            );
          })}

          <button
            type="button"
            data-preview-caption-handle="rotate"
            aria-label={tt('旋转字幕', 'Rotate caption')}
            title={tt('拖动旋转（按住 Shift 以 15° 对齐）', 'Drag to rotate (Hold Shift for 15° snap)')}
            style={{
              position: 'absolute',
              ...pct(captionRotateHandle.handle),
              width: 12 * Math.min(1.6, Math.max(0.75, handleInvScale)),
              height: 12 * Math.min(1.6, Math.max(0.75, handleInvScale)),
              transform: 'translate(-50%, -50%)',
              padding: 0,
              borderRadius: '50%',
              background: '#ffffff',
              border: '2px solid var(--cc-track-caption, #bf5af2)',
              boxShadow: '0 1px 4px rgba(0,0,0,0.6)',
              cursor: 'grab',
            }}
          />
        </>
      )}

      {/* 8 Crop Grips (Crop Mode) */}
      {selectedGeom && cropMode && cropBoxGeom && !disabled && (
        <>
          {HANDLE_KEYS.map((key) => {
            const pt = cropBoxGeom.handles[key];
            const isCorner = key.length === 2;
            const isHorizEdge = key === 'n' || key === 's';
            const scaleFactor = Math.min(1.5, Math.max(0.75, handleInvScale));
            const width = (isCorner ? 12 : isHorizEdge ? 18 : 6) * scaleFactor;
            const height = (isCorner ? 12 : isHorizEdge ? 6 : 18) * scaleFactor;
            return (
              <button
                key={`crop-${key}`}
                type="button"
                data-preview-crop-handle={key}
                aria-label={tt('裁剪控制点 {handle}', 'Crop handle {handle}', { handle: key })}
                title={tt('拖动裁剪边缘', 'Drag to crop edge')}
                style={{
                  position: 'absolute',
                  ...pct(pt),
                  width,
                  height,
                  transform: 'translate(-50%, -50%)',
                  padding: 0,
                  borderRadius: isCorner ? 3 : 999,
                  background: '#30d158',
                  border: '1.5px solid #0b1410',
                  boxShadow: '0 1px 4px rgba(0,0,0,0.65)',
                  cursor: HANDLE_CURSORS[key],
                }}
              />
            );
          })}
        </>
      )}

      {/* Overlapping Layer Indicator Pill */}
      {overlapAtSelection && onRequestOverlapMenu && !dragHud && (
        <button
          type="button"
          data-overlap-indicator="true"
          title={tt('此处有多个重叠图层，点击选择目标图层', 'Multiple overlapping layers here — click to pick')}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onRequestOverlapMenu(
              e.clientX,
              e.clientY,
              overlapAtSelection.point,
              overlapAtSelection.hits,
            );
          }}
          style={{
            position: 'absolute',
            left: `${Math.max(8, Math.min(88, (selectedGeom!.handles.ne.x / Math.max(1, timeline.width)) * 100))}%`,
            top: `${Math.max(6, Math.min(88, (selectedGeom!.handles.ne.y / Math.max(1, timeline.height)) * 100))}%`,
            transform: 'translate(8px, -50%)',
            padding: '2px 7px',
            borderRadius: 999,
            background: 'rgba(18, 20, 26, 0.9)',
            border: '1px solid rgba(255, 255, 255, 0.22)',
            color: '#f2f2f7',
            fontSize: 10.5,
            fontWeight: 600,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.45)',
            zIndex: 4,
          }}
        >
          {tt('重叠选层 ({n})', 'Layers ({n})', { n: overlapAtSelection.hits.length })}
        </button>
      )}

      {/* Live Drag Readout HUD */}
      {dragHud && activeHudGeom && (
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: `${Math.max(10, Math.min(90, (activeHudGeom.center.x / timeline.width) * 100))}%`,
            top: `${Math.max(8, Math.min(92, (Math.max(...activeHudGeom.corners.map((c) => c.y)) / timeline.height) * 100))}%`,
            transform: 'translate(-50%, 10px)',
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
