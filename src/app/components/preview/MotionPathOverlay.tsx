import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  coerceKeyframeValue,
  sampleKeyframes,
  upsertKeyframe,
} from '../../../core/keyframes';
import type {
  ItemKeyframes,
  Keyframe,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
} from '../../../core/types';
import { useT } from '../../i18n/locale';
import {
  clientToCompositionPoint,
  computeItemGeometry,
  type LiveItemOverride,
  type PreviewPoint,
} from './liveTransformPreview';

interface DragNodeState {
  pointerId: number;
  nodeFrame: number;
  startClient: PreviewPoint;
  startX: number;
  startY: number;
  moved: boolean;
  latestKeyframes: ItemKeyframes | null;
}

export interface MotionPathOverlayProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  item: TimelineItem;
  playheadFrame: number;
  isPlaying: boolean;
  disabled?: boolean;
  selectedKeyframeFrame?: number | null;
  onSelectKeyframe?: (frame: number | null) => void;
  onLiveOverrideChange: (itemId: string, override: LiveItemOverride | null) => void;
  onCommitItemPatch?: (itemId: string, patch: Record<string, unknown>) => Promise<void>;
  onSeekFrame: (frame: number) => void;
}

function collectPositionKeyframeFrames(item: TimelineItem): number[] {
  const frames = new Set<number>();
  for (const kf of item.keyframes?.x ?? []) {
    if (Number.isFinite(kf.frame)) frames.add(Math.round(kf.frame));
  }
  for (const kf of item.keyframes?.y ?? []) {
    if (Number.isFinite(kf.frame)) frames.add(Math.round(kf.frame));
  }
  return [...frames].sort((a, b) => a - b);
}

function positionAtLocalFrame(item: TimelineItem, localFrame: number): { x: number; y: number } {
  const x = item.keyframes?.x?.length
    ? sampleKeyframes(item.keyframes.x, localFrame)
    : (item.transform?.x ?? 0);
  const y = item.keyframes?.y?.length
    ? sampleKeyframes(item.keyframes.y, localFrame)
    : (item.transform?.y ?? 0);
  return { x, y };
}

export function MotionPathOverlay({
  project,
  timeline,
  item,
  playheadFrame,
  isPlaying,
  disabled = false,
  selectedKeyframeFrame,
  onSelectKeyframe,
  onLiveOverrideChange,
  onCommitItemPatch,
  onSeekFrame,
}: MotionPathOverlayProps) {
  const { tt } = useT();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragNodeState | null>(null);
  const [internalSelectedNodeFrame, setInternalSelectedNodeFrame] = useState<number | null>(null);
  const selectedNodeFrame =
    selectedKeyframeFrame !== undefined ? selectedKeyframeFrame : internalSelectedNodeFrame;

  useEffect(() => {
    setInternalSelectedNodeFrame(null);
  }, [item.id]);

  const keyframeFrames = useMemo(() => collectPositionKeyframeFrames(item), [item]);
  const hasPositionKeyframes = keyframeFrames.length > 0;

  // Sample smooth curve across [minFrame..maxFrame]
  const sampledCenters = useMemo(() => {
    if (!hasPositionKeyframes) return { pathPoints: [] as PreviewPoint[], nodeCenters: new Map<number, PreviewPoint>() };

    const nodeCenters = new Map<number, PreviewPoint>();
    for (const nf of keyframeFrames) {
      const g = computeItemGeometry(project, timeline, item, item.startFrame + nf, false);
      nodeCenters.set(nf, g.center);
    }

    const pathPoints: PreviewPoint[] = [];
    if (keyframeFrames.length >= 2) {
      const minF = keyframeFrames[0]!;
      const maxF = keyframeFrames[keyframeFrames.length - 1]!;
      const span = Math.max(1, maxF - minF);
      const steps = Math.min(120, Math.max(16, span));
      const frameSet = new Set<number>(keyframeFrames);
      for (let i = 0; i <= steps; i += 1) {
        frameSet.add(Math.round(minF + (span * i) / steps));
      }
      const sorted = [...frameSet].sort((a, b) => a - b);
      for (const sf of sorted) {
        const cached = nodeCenters.get(sf);
        if (cached) {
          pathPoints.push(cached);
        } else {
          const g = computeItemGeometry(project, timeline, item, item.startFrame + sf, false);
          pathPoints.push(g.center);
        }
      }
    }
    return { pathPoints, nodeCenters };
  }, [hasPositionKeyframes, item, keyframeFrames, project, timeline]);

  const localFrame = Math.round(playheadFrame - item.startFrame);
  const inClip = localFrame >= 0 && localFrame < item.durationInFrames;
  const hasAtPlayhead =
    Boolean(item.keyframes?.x?.some((k) => k.frame === localFrame)) &&
    Boolean(item.keyframes?.y?.some((k) => k.frame === localFrame));

  const togglePlayheadKeyframe = useCallback(() => {
    if (disabled || !inClip || !onCommitItemPatch) return;
    const nextKf: ItemKeyframes = { ...(item.keyframes ?? {}) };
    if (hasAtPlayhead) {
      nextKf.x = (nextKf.x ?? []).filter((k) => k.frame !== localFrame);
      nextKf.y = (nextKf.y ?? []).filter((k) => k.frame !== localFrame);
    } else {
      const pos = positionAtLocalFrame(item, localFrame);
      nextKf.x = upsertKeyframe(nextKf.x, localFrame, pos.x);
      nextKf.y = upsertKeyframe(nextKf.y, localFrame, pos.y);
      setInternalSelectedNodeFrame(localFrame);
      onSelectKeyframe?.(localFrame);
    }
    void onCommitItemPatch(item.id, { keyframes: nextKf });
  }, [disabled, hasAtPlayhead, inClip, item, localFrame, onCommitItemPatch]);

  const finishDrag = useCallback(
    (commit: boolean) => {
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      if (!d.moved) {
        onLiveOverrideChange(item.id, null);
        onSeekFrame(item.startFrame + d.nodeFrame);
        return;
      }
      if (commit && d.latestKeyframes && onCommitItemPatch) {
        const patchKf = d.latestKeyframes;
        void onCommitItemPatch(item.id, { keyframes: patchKf }).finally(() => {
          onLiveOverrideChange(item.id, null);
        });
      } else {
        onLiveOverrideChange(item.id, null);
      }
    },
    [item.id, item.startFrame, onCommitItemPatch, onLiveOverrideChange, onSeekFrame],
  );

  useEffect(() => {
    return () => {
      if (dragRef.current) {
        onLiveOverrideChange(item.id, null);
        dragRef.current = null;
      }
    };
  }, [item.id, onLiveOverrideChange]);

  const onNodePointerDown = (event: ReactPointerEvent<HTMLButtonElement>, nodeFrame: number) => {
    if (event.button !== 0 || dragRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    setInternalSelectedNodeFrame(nodeFrame);
    onSelectKeyframe?.(nodeFrame);
    if (disabled) {
      onSeekFrame(item.startFrame + nodeFrame);
      return;
    }
    const pos = positionAtLocalFrame(item, nodeFrame);
    dragRef.current = {
      pointerId: event.pointerId,
      nodeFrame,
      startClient: { x: event.clientX, y: event.clientY },
      startX: pos.x,
      startY: pos.y,
      moved: false,
      latestKeyframes: null,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onNodePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    const root = rootRef.current;
    if (!d || !root || d.pointerId !== event.pointerId) return;
    const cssDx = event.clientX - d.startClient.x;
    const cssDy = event.clientY - d.startClient.y;
    if (!d.moved && Math.hypot(cssDx, cssDy) < 3) return;
    d.moved = true;

    const rect = root.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const p0 = clientToCompositionPoint(d.startClient.x, d.startClient.y, rect, timeline);
    const p1 = clientToCompositionPoint(event.clientX, event.clientY, rect, timeline);
    const dxPct = ((p1.x - p0.x) / timeline.width) * 100;
    const dyPct = ((p1.y - p0.y) / timeline.height) * 100;

    const nextX = coerceKeyframeValue('x', d.startX + dxPct);
    const nextY = coerceKeyframeValue('y', d.startY + dyPct);
    const xEasing = item.keyframes?.x?.find((k: Keyframe) => k.frame === d.nodeFrame)?.easing;
    const yEasing = item.keyframes?.y?.find((k: Keyframe) => k.frame === d.nodeFrame)?.easing;

    const nextKeyframes: ItemKeyframes = {
      ...(item.keyframes ?? {}),
      x: upsertKeyframe(item.keyframes?.x, d.nodeFrame, nextX, xEasing),
      y: upsertKeyframe(item.keyframes?.y, d.nodeFrame, nextY, yEasing),
    };
    d.latestKeyframes = nextKeyframes;
    onLiveOverrideChange(item.id, { keyframes: nextKeyframes });
  };

  const onNodePointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    finishDrag(true);
  };

  if (isPlaying || !hasPositionKeyframes) return null;

  const pathD =
    sampledCenters.pathPoints.length > 1
      ? sampledCenters.pathPoints
          .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`)
          .join(' ')
      : '';

  return (
    <div
      ref={rootRef}
      data-motion-path-overlay="true"
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 5,
        pointerEvents: 'none',
      }}
    >
      {/* Tiny floating keyframe add/remove button at top-left */}
      {inClip && !disabled && (
        <button
          type="button"
          data-motion-path-toggle="true"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={togglePlayheadKeyframe}
          title={
            hasAtPlayhead
              ? tt('移除当前帧位置关键帧', 'Remove position keyframe at playhead')
              : tt('在当前帧添加位置关键帧', 'Add position keyframe at playhead')
          }
          style={{
            position: 'absolute',
            left: 10,
            top: 10,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 26,
            padding: '0 10px',
            borderRadius: 999,
            border: '1px solid rgba(255, 255, 255, 0.18)',
            background: 'rgba(18, 20, 25, 0.86)',
            backdropFilter: 'blur(12px)',
            color: hasAtPlayhead ? 'var(--cc-gold, #e6b84c)' : '#f2f2f7',
            fontSize: 11,
            fontWeight: 500,
            cursor: 'pointer',
            pointerEvents: 'auto',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.4)',
          }}
        >
          <span>◆</span>
          <span>
            {hasAtPlayhead
              ? tt('移除当前位置关键帧', 'Remove Position Keyframe')
              : tt('添加位置关键帧', 'Add Position Keyframe')}
          </span>
        </button>
      )}

      {/* Trajectory Line */}
      {pathD && (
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
          <path
            d={pathD}
            fill="none"
            stroke="var(--cc-accent, #3b9eff)"
            strokeWidth={1.75}
            strokeDasharray="5 4"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      )}

      {/* Diamond Keyframe Nodes */}
      {keyframeFrames.map((nf) => {
        const center = sampledCenters.nodeCenters.get(nf);
        if (!center) return null;
        const isCurrent = nf === localFrame;
        const isSelected = nf === selectedNodeFrame;
        return (
          <button
            key={nf}
            type="button"
            data-motion-path-node={nf}
            aria-label={tt('位置关键帧，第 {frame} 帧', 'Position keyframe at frame {frame}', {
              frame: item.startFrame + nf,
            })}
            title={tt('第 {frame} 帧 · 点击跳转，拖动改位置', 'Frame {frame} · Click to seek, drag to move', {
              frame: item.startFrame + nf,
            })}
            onPointerDown={(e) => onNodePointerDown(e, nf)}
            onPointerMove={onNodePointerMove}
            onPointerUp={onNodePointerUp}
            onPointerCancel={() => finishDrag(false)}
            onLostPointerCapture={() => finishDrag(false)}
            style={{
              position: 'absolute',
              left: `${(center.x / Math.max(1, timeline.width)) * 100}%`,
              top: `${(center.y / Math.max(1, timeline.height)) * 100}%`,
              width: isCurrent || isSelected ? 12 : 10,
              height: isCurrent || isSelected ? 12 : 10,
              padding: 0,
              transform: 'translate(-50%, -50%) rotate(45deg)',
              borderRadius: 2,
              border: '1.5px solid #ffffff',
              background: isCurrent
                ? 'var(--cc-gold, #e6b84c)'
                : isSelected
                  ? '#ffffff'
                  : 'var(--cc-accent, #3b9eff)',
              boxShadow: '0 1px 4px rgba(0, 0, 0, 0.65)',
              cursor: disabled ? 'pointer' : 'grab',
              pointerEvents: 'auto',
            }}
          />
        );
      })}
    </div>
  );
}
