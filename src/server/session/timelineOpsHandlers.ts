import { randomUUID } from 'node:crypto';
import { EXPLAINER_TEMPLATE_CATALOG, parseBuiltinTransitionId } from '../../core/catalogs';
import {
  formatTextClipName,
  normalizeTimelineDoc,
  timelineDurationFrames,
  trackKindOf,
} from '../../core/schema';
import type {
  ClipEffect,
  MediaAsset,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
  TimelineItemKind,
  TrackKind,
  ZoomEffect,
  ZoomShape,
} from '../../core/types';
import {
  ASPECT_PRESETS,
  CAMERA_PRESETS,
  applyItemBackgroundAndTranscriptFields,
  buildEffectInstance,
  buildTransitionRecord,
  detectTimelineCycle,
  expandItemProps,
  isRecord,
  listBundledAudioFiles,
  resolveAssetByIdOrPrefix,
  resolveItemByIdOrPrefix,
  resolveTimelineByIdOrPrefix,
  resolveTrackId,
  sanitizeFiltersInput,
  sanitizeKeyframesInput,
  sanitizeMaskInput,
  sanitizeTranscriptWords,
  sanitizeTransformInput,
  scaleItemKeyframes,
  splitItemKeyframes,
  splitPictureAnimationProps,
  trackAppendFrame,
} from '../authoringHelpers';
import { importLocalPathsIntoDoc, type MediaPoolImportContext } from './mediaPoolHandlers';
import {
  applyTrackRippleWithLinkage,
  assertTrackKindCompatible,
  assertTrackUnlocked,
  deleteLinkedFollowers,
  shiftKeyframesForLeftTrim,
  shiftLinkedFollowers,
} from './trackHandlers';

export type TransitionItemKindDirection = 'left' | 'right' | 'up' | 'down';

export function handleUpdateItemProps(
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
  assertTrackUnlocked(timeline, item.track);
  const rawProps = isRecord(args.props) ? args.props : {};
  item.props = expandItemProps(item.kind, rawProps, item.props);
  if (
    item.kind === 'text' &&
    Object.prototype.hasOwnProperty.call(rawProps, 'text') &&
    rawProps.text !== undefined
  ) {
    item.name = formatTextClipName(item.props.text);
  }
  return { ok: true, itemId: item.id, name: item.name, props: item.props };
}

export function handleMoveItem(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
  assertTrackUnlocked(timeline, item.track);
  const oldTrack = item.track;
  const oldStart = item.startFrame;
  const rawTrackRef = args.track ?? args.trackId;
  if (typeof rawTrackRef === 'string') {
    const nextTrack = resolveTrackId(timeline, rawTrackRef);
    assertTrackUnlocked(timeline, nextTrack);
    assertTrackKindCompatible(timeline, nextTrack, item.kind);
    item.track = nextTrack;
  }
  if (typeof args.startFrame === 'number' && Number.isFinite(args.startFrame)) {
    item.startFrame = Math.max(0, Math.round(args.startFrame));
  }
  const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
  if (
    timeline.interaction?.linkage === true &&
    oldTrack === mainTrackId &&
    item.track === mainTrackId &&
    item.startFrame !== oldStart
  ) {
    shiftLinkedFollowers(timeline, item.id, item.startFrame - oldStart);
  }
  doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
  return { ok: true, item };
}

export function handleSetItemTiming(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
  assertTrackUnlocked(timeline, item.track);
  const oldTrack = item.track;
  const oldStart = item.startFrame;
  const oldEnd = item.startFrame + item.durationInFrames;
  const rawTrackRef = args.track ?? args.trackId;
  if (typeof rawTrackRef === 'string') {
    const nextTrack = resolveTrackId(timeline, rawTrackRef);
    assertTrackUnlocked(timeline, nextTrack);
    assertTrackKindCompatible(timeline, nextTrack, item.kind);
    item.track = nextTrack;
  }
  if (typeof args.startFrame === 'number' && Number.isFinite(args.startFrame)) {
    item.startFrame = Math.max(0, Math.round(args.startFrame));
  }
  if (typeof args.durationInFrames === 'number' && Number.isFinite(args.durationInFrames)) {
    item.durationInFrames = Math.max(1, Math.round(args.durationInFrames));
  }
  const isLeftTrim = args.trimEdge === 'left' && item.startFrame !== oldStart;
  const leftDelta = item.startFrame - oldStart;
  const isFiniteMedia =
    item.kind === 'video' ||
    item.kind === 'audio' ||
    item.kind === 'gif' ||
    item.kind === 'sequence';
  if (typeof args.srcInFrame === 'number' && Number.isFinite(args.srcInFrame)) {
    item.srcInFrame = Math.max(0, Math.round(args.srcInFrame));
  } else if (isLeftTrim && isFiniteMedia) {
    item.srcInFrame = Math.max(
      0,
      (item.srcInFrame ?? 0) + Math.round(leftDelta * (item.playbackRate ?? 1)),
    );
  }
  if (isLeftTrim && item.keyframes) {
    const nextKfs = shiftKeyframesForLeftTrim(item.keyframes, leftDelta);
    if (nextKfs) item.keyframes = nextKfs;
    else delete item.keyframes;
  }
  if (typeof args.fadeInSeconds === 'number') {
    item.fadeInFrames = Math.max(0, Math.round(args.fadeInSeconds * timeline.fps));
  }
  if (typeof args.fadeOutSeconds === 'number') {
    item.fadeOutFrames = Math.max(0, Math.round(args.fadeOutSeconds * timeline.fps));
  }
  if (typeof args.audioFadeInSeconds === 'number') {
    item.audioFadeInFrames = Math.max(0, Math.round(args.audioFadeInSeconds * timeline.fps));
  }
  if (typeof args.audioFadeOutSeconds === 'number') {
    item.audioFadeOutFrames = Math.max(0, Math.round(args.audioFadeOutSeconds * timeline.fps));
  }
  const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
  if (
    !isLeftTrim &&
    timeline.interaction?.linkage === true &&
    oldTrack === mainTrackId &&
    item.track === mainTrackId &&
    item.startFrame !== oldStart
  ) {
    shiftLinkedFollowers(timeline, item.id, item.startFrame - oldStart);
  }
  if (isLeftTrim && args.ripple === true) {
    item.startFrame = oldStart;
    applyTrackRippleWithLinkage(timeline, item.track, oldEnd, -leftDelta, item.id);
  } else {
    const newEnd = item.startFrame + item.durationInFrames;
    if (args.ripple === true && newEnd !== oldEnd) {
      applyTrackRippleWithLinkage(timeline, item.track, oldEnd, newEnd - oldEnd, item.id);
    }
  }
  doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
  return { ok: true, item };
}

export function handleDuplicateItem(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
  assertTrackUnlocked(timeline, item.track);
  const copy: TimelineItem = {
    ...structuredClone(item),
    id: `item-${randomUUID().slice(0, 8)}`,
    startFrame: trackAppendFrame(timeline, item.track),
  };
  timeline.items[copy.id] = copy;
  doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
  return { ok: true, item: copy };
}

export function handleRemoveItem(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const rawIds = Array.isArray(args.itemIds) && args.itemIds.length > 0
    ? args.itemIds.map(String)
    : [typeof args.itemId === 'string' ? args.itemId : ''];
  const targets = rawIds
    .map((id) => resolveItemByIdOrPrefix(timeline, id || undefined))
    .filter((item, idx, arr) => arr.findIndex((x) => x.id === item.id) === idx);
  for (const t of targets) {
    assertTrackUnlocked(timeline, t.track);
  }
  const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
  const linkageOn = timeline.interaction?.linkage === true;
  const sortedForRipple = [...targets].sort((a, b) => b.startFrame - a.startFrame);
  for (const target of sortedForRipple) {
    const len = target.durationInFrames;
    const start = target.startFrame;
    const track = target.track;
    delete timeline.items[target.id];
    for (const [tid, tr] of Object.entries(timeline.transitions)) {
      if (tr.incomingItemId === target.id || tr.outgoingItemId === target.id) {
        delete timeline.transitions[tid];
      }
    }
    if (args.ripple === true) {
      if (linkageOn && track === mainTrackId) {
        deleteLinkedFollowers(timeline, target.id);
      }
      applyTrackRippleWithLinkage(timeline, track, start + len, -len);
    }
  }
  doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
  return {
    ok: true,
    removedId: targets[0]?.id,
    removedIds: targets.map((t) => t.id),
  };
}

export function handleSplitItem(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
  assertTrackUnlocked(timeline, item.track);
  const atFrame = Math.round(Number(args.atFrame));
  if (!Number.isFinite(atFrame) || atFrame <= item.startFrame || atFrame >= item.startFrame + item.durationInFrames) {
    throw new Error(`切分帧 ${atFrame} 必须严格位于片段 [${item.startFrame}, ${item.startFrame + item.durationInFrames}) 内部。`);
  }
  const leftDur = atFrame - item.startFrame;
  const rightDur = item.durationInFrames - leftDur;
  const rate = item.playbackRate ?? 1;
  const [leftKf, rightKf] = item.keyframes
    ? splitItemKeyframes(item.keyframes, leftDur)
    : [undefined, undefined];
  const leftAnim = splitPictureAnimationProps(item, 0);
  const rightAnim = splitPictureAnimationProps(item, leftDur);

  const rightId = `item-${randomUUID().slice(0, 8)}`;
  const rightItem: TimelineItem = {
    ...structuredClone(item),
    id: rightId,
    startFrame: atFrame,
    durationInFrames: rightDur,
    ...(typeof item.srcInFrame === 'number'
      ? { srcInFrame: item.srcInFrame + Math.round(leftDur * rate) }
      : { srcInFrame: Math.round(leftDur * rate) }),
    ...(rightKf ? { keyframes: rightKf } : { keyframes: undefined }),
    ...(rightAnim ? { props: rightAnim } : {}),
  };
  item.durationInFrames = leftDur;
  if (leftKf) item.keyframes = leftKf;
  else delete item.keyframes;
  if (leftAnim) item.props = leftAnim;

  timeline.items[rightId] = rightItem;
  for (const [trId, tr] of Object.entries(timeline.transitions)) {
    if (tr.outgoingItemId === item.id) {
      const incoming = timeline.items[tr.incomingItemId];
      if (
        incoming &&
        incoming.track === rightItem.track &&
        Math.abs(rightItem.startFrame + rightItem.durationInFrames - incoming.startFrame) <= 2
      ) {
        tr.outgoingItemId = rightId;
        tr.durationInFrames = Math.max(
          1,
          Math.min(tr.durationInFrames, rightItem.durationInFrames, incoming.durationInFrames),
        );
      } else {
        delete timeline.transitions[trId];
      }
    }
  }
  doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
  return { ok: true, leftItem: item, rightItem };
}

export function handleClearTimeline(
  doc: ProjectDoc,
  timeline: TimelineDoc,
): Record<string, unknown> {
  for (const item of Object.values(timeline.items)) {
    assertTrackUnlocked(timeline, item.track);
  }
  for (const tr of Object.values(timeline.transitions)) {
    assertTrackUnlocked(timeline, tr.trackId);
  }
  timeline.items = {};
  timeline.transitions = {};
  timeline.markers = [];
  for (const tid of timeline.trackOrder) {
    timeline.itemOrderByTrack[tid] = [];
  }
  doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
  return { ok: true, timelineId: timeline.id };
}

export function handleSetAspectRatio(
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const ratio = String(args.ratio ?? '').trim();
  const preset = ASPECT_PRESETS.find((p) => p.label === ratio);
  if (!preset) throw new Error(`不支持的画幅比例 "${ratio}"。`);
  timeline.width = preset.width;
  timeline.height = preset.height;
  if (args.fit === 'contain' || args.fit === 'cover') {
    timeline.fit = args.fit;
  }
  return { ok: true, width: timeline.width, height: timeline.height, fit: timeline.fit ?? 'contain' };
}

export function handleEditTimelineOps(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const action = String(args.action ?? '').trim();
  const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';

  switch (action) {
    case 'group': {
      const rawIds = Array.isArray(args.itemIds) ? args.itemIds.map(String) : [];
      const targets = rawIds.map((id) => resolveItemByIdOrPrefix(timeline, id));
      const uniqueIds = [...new Set(targets.map((t) => t.id))];
      if (uniqueIds.length < 2) {
        throw new Error('成组至少需要 2 个片段。');
      }
      for (const t of targets) {
        assertTrackUnlocked(timeline, t.track);
      }
      const groupId = `grp-${randomUUID().slice(0, 8)}`;
      const group = {
        id: groupId,
        itemIds: uniqueIds,
        anchorItemId: uniqueIds[0]!,
        mode: 'group' as const,
      };
      timeline.linkGroups = [...(timeline.linkGroups ?? []), group];
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, group };
    }
    case 'ungroup': {
      const rawIds = Array.isArray(args.itemIds) && args.itemIds.length > 0
        ? args.itemIds.map(String)
        : typeof args.itemId === 'string'
          ? [args.itemId]
          : [];
      if (rawIds.length === 0) throw new Error('ungroup 需要提供 itemIds 或 itemId。');
      const resolved = rawIds.map((id) => resolveItemByIdOrPrefix(timeline, id));
      for (const t of resolved) {
        assertTrackUnlocked(timeline, t.track);
      }
      const dropSet = new Set(resolved.map((t) => t.id));
      const before = timeline.linkGroups?.length ?? 0;
      timeline.linkGroups = (timeline.linkGroups ?? []).filter(
        (g) => !(g.mode === 'group' && g.itemIds.some((id) => dropSet.has(id))),
      );
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, removedGroups: before - (timeline.linkGroups?.length ?? 0) };
    }
    case 'set_interaction': {
      const next = { ...(timeline.interaction ?? {}) };
      if (typeof args.magnet === 'boolean') next.magnet = args.magnet;
      if (typeof args.mainTrackMagnet === 'boolean') {
        next.mainTrackMagnet = args.mainTrackMagnet;
        if (typeof args.magnet !== 'boolean') next.magnet = args.mainTrackMagnet;
      } else if (typeof args.magnet === 'boolean' && next.mainTrackMagnet === undefined) {
        next.mainTrackMagnet = args.magnet;
      }
      if (typeof args.linkage === 'boolean') next.linkage = args.linkage;
      if (typeof args.snapping === 'boolean') next.snapping = args.snapping;
      if (typeof args.previewAxis === 'boolean') next.previewAxis = args.previewAxis;
      if (args.dragCollisionMode !== undefined) {
        if (
          args.dragCollisionMode === 'forbid' ||
          args.dragCollisionMode === 'overwrite' ||
          args.dragCollisionMode === 'ripple'
        ) {
          next.dragCollisionMode = args.dragCollisionMode;
        } else {
          throw new Error(
            `无效的 dragCollisionMode "${String(args.dragCollisionMode)}"（可选: forbid, overwrite, ripple）。`,
          );
        }
      }
      if (typeof args.mainTrackId === 'string') {
        next.mainTrackId = resolveTrackId(timeline, args.mainTrackId, 'video');
      }
      if (isRecord(args.defaultImportTracks)) {
        const mergedDefaults = { ...(next.defaultImportTracks ?? {}) };
        for (const kind of ['video', 'audio', 'caption'] as const) {
          const val = args.defaultImportTracks[kind];
          if (val === null || val === '') {
            delete mergedDefaults[kind];
          } else if (typeof val === 'string') {
            const resolvedTid = resolveTrackId(timeline, val, kind);
            if (trackKindOf(timeline, resolvedTid) !== kind) {
              throw new Error(`轨道 "${resolvedTid}" 类型与默认导入类别 (${kind}) 不匹配。`);
            }
            mergedDefaults[kind] = resolvedTid;
          }
        }
        next.defaultImportTracks = mergedDefaults;
      }
      timeline.interaction = next;

      const autoBound: Array<{ itemId: string; mainClipId: string }> = [];
      if (args.linkage === true) {
        const mainClips = Object.values(timeline.items).filter((it) => it.track === mainTrackId);
        for (const item of Object.values(timeline.items)) {
          if (item.track === mainTrackId) continue;
          if (timeline.tracks[item.track]?.locked) continue;
          if (item.mainClipId && timeline.items[item.mainClipId]?.track === mainTrackId) continue;
          const itemEnd = item.startFrame + item.durationInFrames;
          let bestMain: TimelineItem | null = null;
          let bestOverlap = 0;
          for (const m of mainClips) {
            const overlap = Math.min(itemEnd, m.startFrame + m.durationInFrames) - Math.max(item.startFrame, m.startFrame);
            if (
              overlap > bestOverlap ||
              (overlap > 0 && overlap === bestOverlap && bestMain && m.startFrame < bestMain.startFrame)
            ) {
              bestOverlap = overlap;
              bestMain = m;
            }
          }
          if (bestMain) {
            item.mainClipId = bestMain.id;
            autoBound.push({ itemId: item.id, mainClipId: bestMain.id });
          }
        }
      }
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, interaction: timeline.interaction, autoBound };
    }
    case 'bind_to_main': {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      assertTrackUnlocked(timeline, item.track);
      if (item.track === mainTrackId) {
        throw new Error('主轨片段无需绑定到主轨。');
      }
      let mainClip: TimelineItem | undefined;
      if (typeof args.mainClipId === 'string' && args.mainClipId.trim()) {
        mainClip = resolveItemByIdOrPrefix(timeline, args.mainClipId);
      } else {
        const itemEnd = item.startFrame + item.durationInFrames;
        let bestOverlap = 0;
        for (const m of Object.values(timeline.items)) {
          if (m.track !== mainTrackId) continue;
          const overlap = Math.min(itemEnd, m.startFrame + m.durationInFrames) - Math.max(item.startFrame, m.startFrame);
          if (overlap > bestOverlap) {
            bestOverlap = overlap;
            mainClip = m;
          }
        }
      }
      if (!mainClip) {
        throw new Error('未找到与该片段重叠的主轨片段，无法绑定。');
      }
      item.mainClipId = mainClip.id;
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, itemId: item.id, mainClipId: mainClip.id };
    }
    case 'unbind_from_main': {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      assertTrackUnlocked(timeline, item.track);
      delete item.mainClipId;
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, itemId: item.id };
    }
    case 'trim_left': {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      assertTrackUnlocked(timeline, item.track);
      const atFrame = Math.round(Number(args.atFrame));
      const oldStart = item.startFrame;
      const oldEnd = oldStart + item.durationInFrames;
      if (!Number.isFinite(atFrame) || atFrame <= oldStart || atFrame >= oldEnd) {
        throw new Error(`trim_left 帧 ${atFrame} 必须严格位于片段 [${oldStart}, ${oldEnd}) 内部。`);
      }
      const delta = atFrame - oldStart;
      const rate = item.playbackRate ?? 1;
      item.srcInFrame = (item.srcInFrame ?? 0) + Math.round(delta * rate);
      item.durationInFrames = oldEnd - atFrame;
      if (item.keyframes) {
        const [, rightKf] = splitItemKeyframes(item.keyframes, delta);
        if (rightKf) item.keyframes = rightKf;
        else delete item.keyframes;
      }
      if (args.ripple === true) {
        item.startFrame = oldStart;
        applyTrackRippleWithLinkage(timeline, item.track, atFrame, -delta, item.id);
      } else {
        item.startFrame = atFrame;
      }
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, item };
    }
    case 'trim_right': {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      assertTrackUnlocked(timeline, item.track);
      const atFrame = Math.round(Number(args.atFrame));
      if (!Number.isFinite(atFrame) || atFrame <= item.startFrame) {
        throw new Error(`trim_right 帧 ${atFrame} 必须大于片段起始帧 ${item.startFrame}。`);
      }
      const oldEnd = item.startFrame + item.durationInFrames;
      item.durationInFrames = atFrame - item.startFrame;
      if (args.ripple === true && atFrame !== oldEnd) {
        applyTrackRippleWithLinkage(timeline, item.track, oldEnd, atFrame - oldEnd, item.id);
      }
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, item };
    }
    case 'slip': {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      assertTrackUnlocked(timeline, item.track);
      const rawSrcIn = Math.round(Number(args.srcInFrame ?? 0));
      const rate = item.playbackRate ?? 1;
      const span = rate === 1 ? item.durationInFrames : Math.max(1, Math.round(item.durationInFrames * rate));
      const maxDur = item.sourceDurationInFrames ?? Math.max((item.srcInFrame ?? 0) + span, span);
      const maxIn = Math.max(0, maxDur - span);
      const clamped = Math.max(0, Math.min(maxIn, rawSrcIn));
      item.srcInFrame = clamped;
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, item, srcInFrame: clamped };
    }
    case 'detach_audio': {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      assertTrackUnlocked(timeline, item.track);
      if (item.kind === 'audio') {
        throw new Error('音频片段无需分离音频。');
      }
      if (!item.src) {
        throw new Error('该片段没有可分离的音频源。');
      }
      const defaultAudio = timeline.interaction?.defaultImportTracks?.audio;
      const audioTrackId =
        defaultAudio &&
        timeline.tracks[defaultAudio] &&
        trackKindOf(timeline, defaultAudio) === 'audio' &&
        !timeline.tracks[defaultAudio]?.locked
          ? defaultAudio
          : timeline.trackOrder.find(
              (id) => trackKindOf(timeline, id) === 'audio' && !timeline.tracks[id]?.locked,
            );
      if (!audioTrackId) {
        throw new Error('没有可用的未锁定音频轨道。');
      }
      const audioItem: TimelineItem = {
        id: `aud-${randomUUID().slice(0, 8)}`,
        track: audioTrackId,
        startFrame: item.startFrame,
        durationInFrames: item.durationInFrames,
        name: `${item.name} (音频)`,
        kind: 'audio',
        src: item.src,
        ...(item.sourceAssetId ? { sourceAssetId: item.sourceAssetId } : {}),
        srcInFrame: item.srcInFrame ?? 0,
        ...(item.sourceDurationInFrames ? { sourceDurationInFrames: item.sourceDurationInFrames } : {}),
        ...(item.playbackRate ? { playbackRate: item.playbackRate } : {}),
        volume: item.volume ?? 1,
        ...(item.track === mainTrackId
          ? { mainClipId: item.id }
          : item.mainClipId
            ? { mainClipId: item.mainClipId }
            : {}),
      };
      item.audioDetached = true;
      item.volume = 0;
      timeline.items[audioItem.id] = audioItem;
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, videoItem: item, audioItem };
    }
    case 'replace_clip': {
      const item = resolveItemByIdOrPrefix(timeline, typeof args.itemId === 'string' ? args.itemId : undefined);
      assertTrackUnlocked(timeline, item.track);
      const asset = resolveAssetByIdOrPrefix(doc, String(args.assetId ?? ''));
      item.sourceAssetId = asset.id;
      item.src = asset.src;
      item.name = asset.name;
      item.srcInFrame = 0;
      item.sourceDurationInFrames = asset.durationInFrames;
      if (asset.width) item.width = asset.width;
      if (asset.height) item.height = asset.height;
      Object.assign(item, {
        ...(asset.sourceFilename ? { sourceFilename: asset.sourceFilename } : {}),
        ...(asset.originalFilePath ? { originalFilePath: asset.originalFilePath } : {}),
      });
      doc.timelines[timeline.id] = normalizeTimelineDoc(timeline);
      return { ok: true, item };
    }
    default:
      throw new Error(`未知 edit_timeline_ops action "${action}"。`);
  }
}

export async function handleEditItem(
  ctx: MediaPoolImportContext,
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // Stage on a cloned timeline so validateOnly or any failure leaves zero partial mutations
  const draftTl: TimelineDoc = structuredClone(timeline);
  const added: Array<Record<string, unknown>> = [];
  const updated: Array<Record<string, unknown>> = [];
  const deleted: Array<Record<string, unknown>> = [];

  const adds = Array.isArray(args.adds) ? args.adds : [];
  const updates = Array.isArray(args.updates) ? args.updates : [];
  const deletes = Array.isArray(args.deletes) ? args.deletes : [];

  // 1. ADDS
  for (const rawEntry of adds) {
    if (!isRecord(rawEntry)) throw new Error('adds 项必须是对象。');
    const kind = String(rawEntry.type ?? '').trim();

    if (kind === 'effect') {
      const target = resolveItemByIdOrPrefix(
        draftTl,
        typeof rawEntry.targetItemId === 'string' ? rawEntry.targetItemId : undefined,
      );
      assertTrackUnlocked(draftTl, target.track);
      if (target.kind === 'audio') {
        throw new Error('音频片段不支持添加画面特效或调色，请选中视频或图片片段。');
      }
      const fx = buildEffectInstance(
        doc,
        String(rawEntry.assetId ?? ''),
        isRecord(rawEntry.propertyOverrides) ? rawEntry.propertyOverrides : undefined,
      );
      target.effects = [...(target.effects ?? []), fx];
      added.push({ type: 'effect', targetItemId: target.id, effect: fx });
      continue;
    }

    if (kind === 'transition') {
      const tr = buildTransitionRecord(doc, draftTl, rawEntry);
      assertTrackUnlocked(draftTl, tr.trackId);
      draftTl.transitions[tr.id] = tr;
      added.push({ type: 'transition', transition: tr });
      continue;
    }

    if (kind === 'zoom') {
      const target = resolveItemByIdOrPrefix(
        draftTl,
        typeof rawEntry.targetItemId === 'string' ? rawEntry.targetItemId : undefined,
      );
      assertTrackUnlocked(draftTl, target.track);
      const zoom: ZoomEffect = {
        magnification: typeof rawEntry.magnification === 'number' ? rawEntry.magnification : 1.35,
        focalPointX: typeof rawEntry.focalPointX === 'number' ? rawEntry.focalPointX : 0.5,
        focalPointY: typeof rawEntry.focalPointY === 'number' ? rawEntry.focalPointY : 0.5,
        shape: typeof rawEntry.shape === 'string' ? (rawEntry.shape as ZoomShape) : 'ease-in',
        ...(typeof rawEntry.easeInFrames === 'number' ? { easeInFrames: rawEntry.easeInFrames } : {}),
        ...(typeof rawEntry.easeOutFrames === 'number' ? { easeOutFrames: rawEntry.easeOutFrames } : {}),
        ...(Array.isArray(rawEntry.envelope) ? { envelope: rawEntry.envelope.map(Number) } : {}),
        ...(isRecord(rawEntry.reframeCurve) ? { reframeCurve: rawEntry.reframeCurve as unknown as ZoomEffect['reframeCurve'] } : {}),
      };
      target.zoom = zoom;
      added.push({ type: 'zoom', targetItemId: target.id, zoom });
      continue;
    }

    const item = await buildAddedTimelineItem(ctx, doc, draftTl, rawEntry, args.ripple === true);
    assertTrackUnlocked(draftTl, item.track);
    draftTl.items[item.id] = item;
    added.push({ type: item.kind, item });
  }

  const mainTrackId = draftTl.interaction?.mainTrackId ?? 'V1';
  const linkageOn = draftTl.interaction?.linkage === true;

  // 2. UPDATES
  for (const rawEntry of updates) {
    if (!isRecord(rawEntry)) throw new Error('updates 项必须是对象。');
    const updType = typeof rawEntry.type === 'string' ? rawEntry.type.trim() : '';
    if (updType === 'generic' || updType === 'clip') {
      throw new Error(`update type "${updType}" not supported: 请填写片段真实类型 (video/image/audio/text/solid/shape/motion-graphic/gif/svg/sequence/camera/mosaic) 或 effect/transition。`);
    }

    if (updType === 'transition') {
      const trId = String(rawEntry.id ?? rawEntry.transitionId ?? '').trim();
      const tr = draftTl.transitions[trId] ?? Object.values(draftTl.transitions).find((t) => t.id.startsWith(trId));
      if (!tr) throw new Error(`找不到转场 "${trId}"。`);
      assertTrackUnlocked(draftTl, tr.trackId);
      if (typeof rawEntry.durationInFrames === 'number') tr.durationInFrames = Math.max(1, Math.round(rawEntry.durationInFrames));
      if (rawEntry.direction !== undefined && rawEntry.direction !== null) {
        if (typeof rawEntry.direction !== 'string') {
          throw new Error('转场方向 direction 必须是 left、right、up 或 down。');
        }
        const trimmedDir = rawEntry.direction.trim();
        if (trimmedDir.length > 0) {
          if (trimmedDir !== 'left' && trimmedDir !== 'right' && trimmedDir !== 'up' && trimmedDir !== 'down') {
            throw new Error(`不支持的转场方向 "${trimmedDir}"，仅支持 left、right、up、down。`);
          }
          tr.direction = trimmedDir as TransitionItemKindDirection;
        }
      }
      if (typeof rawEntry.assetId === 'string' || typeof rawEntry.transitionType === 'string') {
        const parsed = parseBuiltinTransitionId(String(rawEntry.assetId ?? rawEntry.transitionType));
        if (parsed) tr.type = parsed;
      }
      if (typeof rawEntry.originX === 'number') tr.originX = rawEntry.originX;
      if (typeof rawEntry.originY === 'number') tr.originY = rawEntry.originY;
      if (typeof rawEntry.lineColor === 'string') tr.lineColor = rawEntry.lineColor;
      if (typeof rawEntry.lineWidthPx === 'number') tr.lineWidthPx = rawEntry.lineWidthPx;
      updated.push({ type: 'transition', transition: tr });
      continue;
    }

    if (updType === 'effect') {
      const target = resolveItemByIdOrPrefix(
        draftTl,
        typeof rawEntry.targetItemId === 'string' ? rawEntry.targetItemId : undefined,
      );
      assertTrackUnlocked(draftTl, target.track);
      const effects = [...(target.effects ?? [])];
      const fxId = typeof rawEntry.id === 'string' ? rawEntry.id : typeof rawEntry.effectId === 'string' ? rawEntry.effectId : '';
      const idx = fxId ? effects.findIndex((e) => e.id === fxId || e.id.startsWith(fxId)) : 0;
      if (idx < 0 || !effects[idx]) throw new Error(`找不到特效 "${fxId}"。`);
      const cur = effects[idx]!;
      const patch = isRecord(rawEntry.propertyOverrides) ? rawEntry.propertyOverrides : {};
      effects[idx] = {
        ...cur,
        ...(typeof rawEntry.assetId === 'string' ? { assetId: rawEntry.assetId } : {}),
        overrides: { ...(cur.overrides ?? {}), ...(patch as Record<string, number | number[]>) },
      };
      target.effects = effects;
      updated.push({ type: 'effect', targetItemId: target.id, effect: effects[idx] });
      continue;
    }

    const item = resolveItemByIdOrPrefix(
      draftTl,
      typeof (rawEntry.itemId ?? rawEntry.id) === 'string' ? String(rawEntry.itemId ?? rawEntry.id) : undefined,
    );
    assertTrackUnlocked(draftTl, item.track);
    const oldTrack = item.track;
    const oldStart = item.startFrame;

    // Slip operation
    if (rawEntry.operation === 'slip') {
      const delta = Math.round(Number(rawEntry.deltaInFrames ?? 0));
      const curIn = item.srcInFrame ?? 0;
      const srcSpan = Math.max(1, Math.round(item.durationInFrames * (item.playbackRate ?? 1)));
      const maxDur = item.sourceDurationInFrames ?? Math.max(curIn + srcSpan, 1_000_000);
      const nextIn = Math.max(0, Math.min(Math.max(0, maxDur - srcSpan), curIn + delta));
      const appliedDelta = nextIn - curIn;
      item.srcInFrame = nextIn;
      updated.push({
        type: item.kind,
        itemId: item.id,
        operation: 'slip',
        appliedDeltaInFrames: appliedDelta,
        srcInFrame: nextIn,
        clamped: appliedDelta !== delta,
      });
      continue;
    }

    // Non-ripple in-place clip slot replacement (preserves startFrame, durationInFrames, transitions, effects, filters, keyframes, transform, fades)
    if (rawEntry.operation === 'replace_clip_slot') {
      const assetRef = typeof rawEntry.assetId === 'string' ? rawEntry.assetId.trim() : '';
      const rawSrc = typeof rawEntry.src === 'string' ? rawEntry.src.trim() : '';
      if (!assetRef && !rawSrc) {
        throw new Error('replace_clip_slot 需要提供 assetId 或 src。');
      }
      const asset = assetRef ? resolveAssetByIdOrPrefix(doc, assetRef) : undefined;
      if (asset) {
        const itemIsAudio = item.kind === 'audio';
        const assetIsAudio = asset.kind === 'audio';
        const itemIsReplaceable = ['video', 'image', 'gif', 'svg', 'audio'].includes(item.kind);
        if (!itemIsReplaceable || itemIsAudio !== assetIsAudio) {
          throw new Error(
            itemIsAudio !== assetIsAudio
              ? '不支持跨类型原地替换：视频/图片片段只能替换为视觉素材，音频片段只能替换为音频素材。'
              : `片段类型 "${item.kind}" 不支持原地素材替换。`,
          );
        }
      }
      const nextSrc = asset?.src ?? rawSrc;
      if (!nextSrc) {
        throw new Error('replace_clip_slot 无法解析有效媒体源路径。');
      }

      if (asset) {
        item.sourceAssetId = asset.id;
        item.src = asset.src;
        Object.assign(item, {
          sourceFilename: asset.sourceFilename ?? asset.name,
          originalFilePath: asset.originalFilePath ?? asset.src,
          ...(asset.sourceContentHash ? { sourceContentHash: asset.sourceContentHash } : {}),
          ...(asset.sourceRevision ? { sourceRevision: asset.sourceRevision } : {}),
        });
        if (rawEntry.preserveName !== true) {
          item.name = typeof rawEntry.name === 'string' ? rawEntry.name : asset.name;
        }
        if (asset.width) item.width = asset.width;
        if (asset.height) item.height = asset.height;
        if (
          (asset.kind === 'video' || asset.kind === 'image' || asset.kind === 'gif' || asset.kind === 'svg') &&
          item.kind !== 'audio' &&
          item.kind !== 'sequence'
        ) {
          item.kind = asset.kind;
        }
      } else {
        item.src = nextSrc;
        if (typeof rawEntry.name === 'string') item.name = rawEntry.name;
        if (typeof rawEntry.width === 'number') item.width = rawEntry.width;
        if (typeof rawEntry.height === 'number') item.height = rawEntry.height;
      }

      const newSrcDur =
        typeof rawEntry.sourceDurationInFrames === 'number' && Number.isFinite(rawEntry.sourceDurationInFrames)
          ? Math.max(1, Math.round(rawEntry.sourceDurationInFrames))
          : (asset?.durationInFrames ?? item.sourceDurationInFrames ?? Math.max(1, item.durationInFrames));
      const isStatic = item.kind === 'image' || item.kind === 'svg';
      const rate = item.playbackRate ?? 1;
      const neededSrcSpan = Math.max(1, Math.round(item.durationInFrames * rate));
      const requestedInRaw = rawEntry.srcInFrame ?? rawEntry.sourceStartFrame;
      const requestedIn =
        typeof requestedInRaw === 'number' && Number.isFinite(requestedInRaw)
          ? Math.max(0, Math.round(requestedInRaw))
          : (item.srcInFrame ?? 0);
      const requestedOutRaw = rawEntry.srcOutFrame ?? rawEntry.sourceEndFrame;
      let maxInBound = Math.max(0, newSrcDur - neededSrcSpan);
      if (typeof requestedOutRaw === 'number' && Number.isFinite(requestedOutRaw)) {
        const clampedOut = Math.max(1, Math.min(newSrcDur, Math.round(requestedOutRaw)));
        maxInBound = Math.max(0, Math.min(maxInBound, clampedOut - 1));
      }
      const clampedSrcIn = isStatic ? 0 : Math.max(0, Math.min(maxInBound, requestedIn));
      item.srcInFrame = clampedSrcIn;
      item.sourceDurationInFrames = newSrcDur;
      const effectiveSrcOut = isStatic ? newSrcDur : Math.min(newSrcDur, clampedSrcIn + neededSrcSpan);

      updated.push({
        type: item.kind,
        itemId: item.id,
        operation: 'replace_clip_slot',
        item,
        srcInFrame: clampedSrcIn,
        srcOutFrame: effectiveSrcOut,
      });
      continue;
    }

    // Replace media / relink media
    if (rawEntry.operation === 'replace_media' || rawEntry.operation === 'relink_media') {
      const newSrc = String(rawEntry.src ?? '').trim();
      if (!newSrc) throw new Error(`${String(rawEntry.operation)} 需要 src。`);
      item.src = newSrc;
      if (typeof rawEntry.name === 'string') item.name = rawEntry.name;
      if (typeof rawEntry.durationInFrames === 'number') item.durationInFrames = Math.max(1, Math.round(rawEntry.durationInFrames));
      if (typeof rawEntry.width === 'number') item.width = rawEntry.width;
      if (typeof rawEntry.height === 'number') item.height = rawEntry.height;
      if (rawEntry.operation === 'relink_media') delete item.sourceAssetId;
      updated.push({ type: item.kind, item });
      continue;
    }

    // Pool asset replacement
    if (typeof rawEntry.assetId === 'string' && rawEntry.assetId.trim()) {
      const asset = resolveAssetByIdOrPrefix(doc, rawEntry.assetId);
      item.sourceAssetId = asset.id;
      item.src = asset.src;
      const repSrcIn = rawEntry.srcInFrame ?? rawEntry.sourceStartFrame;
      item.srcInFrame = typeof repSrcIn === 'number' && Number.isFinite(repSrcIn)
        ? Math.max(0, Math.round(repSrcIn))
        : 0;
      if (typeof rawEntry.sourceDurationInFrames === 'number') {
        item.sourceDurationInFrames = Math.max(1, Math.round(rawEntry.sourceDurationInFrames));
      } else {
        item.sourceDurationInFrames = asset.durationInFrames;
      }
    }

    const trackVal = rawEntry.track ?? rawEntry.trackId;
    if (typeof trackVal === 'string') {
      const nextTrack = resolveTrackId(draftTl, trackVal);
      assertTrackUnlocked(draftTl, nextTrack);
      assertTrackKindCompatible(draftTl, nextTrack, item.kind);
      item.track = nextTrack;
    }
    const prevStartBeforeEdit = item.startFrame;
    const startVal = rawEntry.fromFrame ?? rawEntry.startFrame;
    if (typeof startVal === 'number' && Number.isFinite(startVal)) {
      item.startFrame = Math.max(0, Math.round(startVal));
    }
    if (typeof rawEntry.durationInFrames === 'number' && Number.isFinite(rawEntry.durationInFrames)) {
      const newDur = Math.max(1, Math.round(rawEntry.durationInFrames));
      if (item.keyframes && newDur !== item.durationInFrames && rawEntry.scaleKeyframes === true) {
        item.keyframes = scaleItemKeyframes(item.keyframes, newDur / Math.max(1, item.durationInFrames));
      }
      item.durationInFrames = newDur;
    }
    const srcInVal = rawEntry.srcInFrame ?? rawEntry.sourceStartFrame;
    const isLeftTrimUpdate = rawEntry.trimEdge === 'left' && item.startFrame !== prevStartBeforeEdit;
    const editLeftDelta = item.startFrame - prevStartBeforeEdit;
    const isEditFiniteMedia =
      item.kind === 'video' ||
      item.kind === 'audio' ||
      item.kind === 'gif' ||
      item.kind === 'sequence';
    if (typeof srcInVal === 'number' && Number.isFinite(srcInVal)) {
      item.srcInFrame = Math.max(0, Math.round(srcInVal));
    } else if (isLeftTrimUpdate && isEditFiniteMedia) {
      item.srcInFrame = Math.max(
        0,
        (item.srcInFrame ?? 0) + Math.round(editLeftDelta * (item.playbackRate ?? 1)),
      );
    }
    if (isLeftTrimUpdate && item.keyframes && rawEntry.keyframes === undefined) {
      const nextKfs = shiftKeyframesForLeftTrim(item.keyframes, editLeftDelta);
      if (nextKfs) item.keyframes = nextKfs;
      else delete item.keyframes;
    }
    if (typeof rawEntry.sourceDurationInFrames === 'number') {
      item.sourceDurationInFrames = Math.max(1, Math.round(rawEntry.sourceDurationInFrames));
    }
    if (rawEntry.mainClipId === null) {
      delete item.mainClipId;
    } else if (typeof rawEntry.mainClipId === 'string' && rawEntry.mainClipId.trim()) {
      item.mainClipId = rawEntry.mainClipId;
    }
    if (typeof rawEntry.name === 'string') item.name = rawEntry.name;
    if (typeof rawEntry.volume === 'number') item.volume = Math.max(0, Math.min(2, rawEntry.volume));
    if (typeof rawEntry.fadeInSeconds === 'number') item.fadeInFrames = Math.max(0, Math.round(rawEntry.fadeInSeconds * draftTl.fps));
    if (typeof rawEntry.fadeOutSeconds === 'number') item.fadeOutFrames = Math.max(0, Math.round(rawEntry.fadeOutSeconds * draftTl.fps));
    if (typeof rawEntry.fadeInFrames === 'number') item.fadeInFrames = Math.max(0, Math.round(rawEntry.fadeInFrames));
    if (typeof rawEntry.fadeOutFrames === 'number') item.fadeOutFrames = Math.max(0, Math.round(rawEntry.fadeOutFrames));
    if (typeof rawEntry.audioFadeInSeconds === 'number') item.audioFadeInFrames = Math.max(0, Math.round(rawEntry.audioFadeInSeconds * draftTl.fps));
    if (typeof rawEntry.audioFadeOutSeconds === 'number') item.audioFadeOutFrames = Math.max(0, Math.round(rawEntry.audioFadeOutSeconds * draftTl.fps));
    if (typeof rawEntry.audioFadeInFrames === 'number') item.audioFadeInFrames = Math.max(0, Math.round(rawEntry.audioFadeInFrames));
    if (typeof rawEntry.audioFadeOutFrames === 'number') item.audioFadeOutFrames = Math.max(0, Math.round(rawEntry.audioFadeOutFrames));
    if (typeof (rawEntry.speed ?? rawEntry.playbackRate) === 'number') {
      item.playbackRate = Math.max(0.1, Math.min(8, Number(rawEntry.speed ?? rawEntry.playbackRate)));
    }
    if (typeof (rawEntry.disabled ?? rawEntry.pictureDisabled) === 'boolean') {
      const dis = Boolean(rawEntry.disabled ?? rawEntry.pictureDisabled);
      item.disabled = dis;
      item.pictureDisabled = dis;
    }
    if (rawEntry.posterizeFps !== undefined) {
      item.posterizeFps =
        rawEntry.posterizeFps === null || rawEntry.posterizeFps === 0
          ? undefined
          : Math.max(1, Math.min(30, Math.round(Number(rawEntry.posterizeFps))));
    }
    applyItemBackgroundAndTranscriptFields(item, rawEntry);
    if (rawEntry.duckByTrack === null) {
      delete item.duckByTrack;
    } else if (typeof rawEntry.duckByTrack === 'string') {
      item.duckByTrack = resolveTrackId(draftTl, rawEntry.duckByTrack);
    }
    if (typeof rawEntry.duckDb === 'number') item.duckDb = rawEntry.duckDb;
    if (typeof rawEntry.duckAttackMs === 'number') item.duckAttackMs = rawEntry.duckAttackMs;
    if (typeof rawEntry.duckReleaseMs === 'number') item.duckReleaseMs = rawEntry.duckReleaseMs;

    if (rawEntry.transform !== undefined) {
      item.transform = sanitizeTransformInput(rawEntry.transform, item.transform);
    }
    if (rawEntry.filters !== undefined) {
      item.filters = sanitizeFiltersInput(rawEntry.filters, item.filters);
    }
    if (rawEntry.mask !== undefined) {
      item.mask = sanitizeMaskInput(rawEntry.mask);
    }
    if (rawEntry.keyframes !== undefined || rawEntry.clearKeyframes !== undefined) {
      item.keyframes = sanitizeKeyframesInput(
        rawEntry.keyframes,
        item.keyframes,
        rawEntry.clearKeyframes as boolean | string | undefined,
      );
    }
    if (isRecord(rawEntry.props)) {
      item.props = expandItemProps(item.kind, rawEntry.props, item.props);
      if (
        item.kind === 'text' &&
        typeof rawEntry.name !== 'string' &&
        Object.prototype.hasOwnProperty.call(rawEntry.props, 'text') &&
        rawEntry.props.text !== undefined
      ) {
        item.name = formatTextClipName(item.props.text);
      }
    }
    if (linkageOn && oldTrack === mainTrackId && item.track === mainTrackId && item.startFrame !== oldStart) {
      shiftLinkedFollowers(draftTl, item.id, item.startFrame - oldStart);
    }
    updated.push({ type: item.kind, item });
  }

  // 3. DELETES
  for (const rawEntry of deletes) {
    if (!isRecord(rawEntry)) throw new Error('deletes 项必须是对象。');
    const delType = String(rawEntry.type ?? '').trim();
    if (delType === 'transition') {
      const tid = String(rawEntry.id ?? rawEntry.transitionId ?? '');
      const existingTr = draftTl.transitions[tid];
      if (existingTr) assertTrackUnlocked(draftTl, existingTr.trackId);
      delete draftTl.transitions[tid];
      deleted.push({ type: 'transition', id: tid });
      continue;
    }
    if (delType === 'effect') {
      const target = resolveItemByIdOrPrefix(
        draftTl,
        typeof rawEntry.targetItemId === 'string' ? rawEntry.targetItemId : undefined,
      );
      assertTrackUnlocked(draftTl, target.track);
      if (rawEntry.assetId === 'builtin:zoom') {
        delete target.zoom;
        deleted.push({ type: 'zoom', targetItemId: target.id });
      } else if (typeof (rawEntry.id ?? rawEntry.effectId) === 'string') {
        const eid = String(rawEntry.id ?? rawEntry.effectId);
        target.effects = (target.effects ?? []).filter((e) => e.id !== eid && !e.id.startsWith(eid));
        deleted.push({ type: 'effect', targetItemId: target.id, effectId: eid });
      } else {
        target.effects = [];
        deleted.push({ type: 'effect', targetItemId: target.id, clearedAll: true });
      }
      continue;
    }
    const target = resolveItemByIdOrPrefix(
      draftTl,
      typeof (rawEntry.itemId ?? rawEntry.id) === 'string' ? String(rawEntry.itemId ?? rawEntry.id) : undefined,
    );
    assertTrackUnlocked(draftTl, target.track);
    const len = target.durationInFrames;
    const start = target.startFrame;
    const track = target.track;
    delete draftTl.items[target.id];
    for (const [trId, tr] of Object.entries(draftTl.transitions)) {
      if (tr.incomingItemId === target.id || tr.outgoingItemId === target.id) {
        delete draftTl.transitions[trId];
      }
    }
    if (rawEntry.ripple === true) {
      if (linkageOn && track === mainTrackId) {
        deleteLinkedFollowers(draftTl, target.id);
      }
      applyTrackRippleWithLinkage(draftTl, track, start + len, -len);
    }
    deleted.push({ type: target.kind, itemId: target.id });
  }

  const addedItemIds = added.map((entry) => {
    if (isRecord(entry.item) && typeof entry.item.id === 'string') return entry.item.id;
    if (isRecord(entry.transition) && typeof entry.transition.id === 'string') return entry.transition.id;
    if (isRecord(entry.effect) && typeof entry.effect.id === 'string') return entry.effect.id;
    if (typeof entry.targetItemId === 'string') return entry.targetItemId;
    return '';
  });
  const normalized = normalizeTimelineDoc(draftTl);
  if (args.validateOnly === true) {
    return { ok: true, validateOnly: true, added, addedItemIds, updated, deleted };
  }
  doc.timelines[timeline.id] = normalized;
  return { ok: true, added, addedItemIds, updated, deleted };
}

export async function buildAddedTimelineItem(
  ctx: MediaPoolImportContext,
  doc: ProjectDoc,
  timeline: TimelineDoc,
  raw: Record<string, unknown>,
  ripple: boolean,
): Promise<TimelineItem> {
  const typeStr = String(raw.type ?? '').trim() as TimelineItemKind;
  const preferredTrackKind: TrackKind =
    typeStr === 'audio' ? 'audio' : typeStr === 'captions' ? 'caption' : 'video';
  const rawTrack = raw.track ?? raw.trackId;
  const trackRef = typeof rawTrack === 'string' ? rawTrack : undefined;
  const trackId = resolveTrackId(timeline, trackRef, preferredTrackKind);
  assertTrackUnlocked(timeline, trackId);
  assertTrackKindCompatible(timeline, trackId, typeStr);
  const startFrameRaw = raw.fromFrame ?? raw.startFrame;
  const startFrame =
    typeof startFrameRaw === 'number' && Number.isFinite(startFrameRaw)
      ? Math.max(0, Math.round(startFrameRaw))
      : trackAppendFrame(timeline, trackId);

  const fadeInFrames =
    typeof raw.fadeInFrames === 'number' && Number.isFinite(raw.fadeInFrames)
      ? Math.max(0, Math.round(raw.fadeInFrames))
      : typeof raw.fadeInSeconds === 'number' && Number.isFinite(raw.fadeInSeconds)
        ? Math.max(0, Math.round(raw.fadeInSeconds * timeline.fps))
        : undefined;
  const fadeOutFrames =
    typeof raw.fadeOutFrames === 'number' && Number.isFinite(raw.fadeOutFrames)
      ? Math.max(0, Math.round(raw.fadeOutFrames))
      : typeof raw.fadeOutSeconds === 'number' && Number.isFinite(raw.fadeOutSeconds)
        ? Math.max(0, Math.round(raw.fadeOutSeconds * timeline.fps))
        : undefined;
  const parsedZoom: ZoomEffect | undefined = isRecord(raw.zoom)
    ? {
        ...(typeof raw.zoom.magnification === 'number' && Number.isFinite(raw.zoom.magnification)
          ? { magnification: Math.max(0.05, Math.min(16, raw.zoom.magnification)) }
          : {}),
        ...(typeof raw.zoom.focalPointX === 'number' && Number.isFinite(raw.zoom.focalPointX)
          ? { focalPointX: Math.max(0, Math.min(1, raw.zoom.focalPointX)) }
          : {}),
        ...(typeof raw.zoom.focalPointY === 'number' && Number.isFinite(raw.zoom.focalPointY)
          ? { focalPointY: Math.max(0, Math.min(1, raw.zoom.focalPointY)) }
          : {}),
        ...(typeof raw.zoom.shape === 'string' ? { shape: raw.zoom.shape as ZoomShape } : {}),
        ...(typeof raw.zoom.easeInFrames === 'number' && Number.isFinite(raw.zoom.easeInFrames)
          ? { easeInFrames: Math.max(0, Math.round(raw.zoom.easeInFrames)) }
          : {}),
        ...(typeof raw.zoom.easeOutFrames === 'number' && Number.isFinite(raw.zoom.easeOutFrames)
          ? { easeOutFrames: Math.max(0, Math.round(raw.zoom.easeOutFrames)) }
          : {}),
        ...(Array.isArray(raw.zoom.envelope)
          ? { envelope: raw.zoom.envelope.map(Number).filter(Number.isFinite) }
          : {}),
        ...(isRecord(raw.zoom.reframeCurve)
          ? { reframeCurve: raw.zoom.reframeCurve as unknown as ZoomEffect['reframeCurve'] }
          : {}),
        ...(typeof raw.zoom.label === 'string' ? { label: raw.zoom.label } : {}),
      }
    : undefined;
  const effects: ClipEffect[] = Array.isArray(raw.effects)
    ? raw.effects
        .filter(isRecord)
        .map((e) => {
          const fx = buildEffectInstance(
            doc,
            String(e.assetId ?? ''),
            isRecord(e.overrides ?? e.propertyOverrides)
              ? ((e.overrides ?? e.propertyOverrides) as Record<string, unknown>)
              : undefined,
          );
          if (isRecord(e.mosaicTrack)) {
            fx.mosaicTrack = e.mosaicTrack as unknown as ClipEffect['mosaicTrack'];
          }
          return fx;
        })
    : [];

  const id = `item-${randomUUID().slice(0, 8)}`;
  const baseCommon = {
    id,
    track: trackId,
    startFrame,
    ...(typeof raw.mainClipId === 'string' ? { mainClipId: raw.mainClipId } : {}),
    ...(typeof (raw.disabled ?? raw.pictureDisabled) === 'boolean'
      ? {
          disabled: typeof raw.disabled === 'boolean' ? raw.disabled : Boolean(raw.pictureDisabled),
          pictureDisabled:
            typeof raw.pictureDisabled === 'boolean' ? raw.pictureDisabled : Boolean(raw.disabled),
        }
      : {}),
    ...(fadeInFrames !== undefined ? { fadeInFrames } : {}),
    ...(fadeOutFrames !== undefined ? { fadeOutFrames } : {}),
    ...(parsedZoom ? { zoom: parsedZoom } : {}),
    ...(typeof raw.volume === 'number' && Number.isFinite(raw.volume)
      ? { volume: Math.max(0, Math.min(2, raw.volume)) }
      : {}),
    ...(typeof raw.duckByTrack === 'string' ? { duckByTrack: resolveTrackId(timeline, raw.duckByTrack) } : {}),
    ...(typeof raw.duckDb === 'number' && Number.isFinite(raw.duckDb) ? { duckDb: raw.duckDb } : {}),
    ...(typeof raw.duckAttackMs === 'number' && Number.isFinite(raw.duckAttackMs)
      ? { duckAttackMs: raw.duckAttackMs }
      : {}),
    ...(typeof raw.duckReleaseMs === 'number' && Number.isFinite(raw.duckReleaseMs)
      ? { duckReleaseMs: raw.duckReleaseMs }
      : {}),
    ...(effects.length ? { effects } : {}),
    ...(raw.transform !== undefined ? { transform: sanitizeTransformInput(raw.transform) } : {}),
    ...(raw.filters !== undefined ? { filters: sanitizeFiltersInput(raw.filters) } : {}),
    ...(raw.mask !== undefined ? { mask: sanitizeMaskInput(raw.mask) } : {}),
    ...(raw.keyframes !== undefined ? { keyframes: sanitizeKeyframesInput(raw.keyframes) } : {}),
    ...(typeof raw.posterizeFps === 'number' && raw.posterizeFps > 0
      ? { posterizeFps: Math.max(1, Math.min(30, Math.round(raw.posterizeFps))) }
      : {}),
    ...(typeof raw.backgroundFill === 'boolean' ? { backgroundFill: raw.backgroundFill } : {}),
    ...(raw.backgroundFillMode === 'blur' || raw.backgroundFillMode === 'solid'
      ? { backgroundFillMode: raw.backgroundFillMode as 'blur' | 'solid' }
      : {}),
    ...(typeof raw.backgroundFillColor === 'string' && raw.backgroundFillColor.trim()
      ? { backgroundFillColor: raw.backgroundFillColor.trim() }
      : {}),
    ...(typeof raw.backgroundFillStrength === 'number'
      ? { backgroundFillStrength: Math.max(0, Math.min(100, raw.backgroundFillStrength)) }
      : {}),
    ...(Array.isArray(raw.transcript) && sanitizeTranscriptWords(raw.transcript)
      ? { transcript: sanitizeTranscriptWords(raw.transcript) }
      : {}),
    ...(typeof raw.transcriptStale === 'boolean' ? { transcriptStale: raw.transcriptStale } : {}),
    ...(typeof raw.transcriptGenerationId === 'string'
      ? { transcriptGenerationId: raw.transcriptGenerationId }
      : {}),
  };

  // Motion Graphic (explainer kit)
  if (typeStr === 'motion-graphic') {
    const tplRef = String(raw.templateId ?? raw.assetId ?? '').replace(/^library:motion-graphic:/, '');
    const tpl = EXPLAINER_TEMPLATE_CATALOG.find(
      (t) => t.id === tplRef || t.id.endsWith(tplRef) || t.name === tplRef,
    );
    const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : tpl?.durationInFrames ?? 150;
    if (ripple) applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
    return {
      ...baseCommon,
      name: typeof raw.name === 'string' ? raw.name : tpl?.name ?? '动效卡片',
      kind: 'motion-graphic',
      durationInFrames: dur,
      templateId: tpl?.id ?? tplRef,
      width: tpl?.width ?? timeline.width,
      height: tpl?.height ?? timeline.height,
      props: {
        ...(tpl ? structuredClone(tpl.defaultProps) : {}),
        ...(isRecord(raw.props) ? raw.props : {}),
      },
    };
  }

  // Authored Text
  if (typeStr === 'text') {
    const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 4);
    const propKeys = [
      'text', 'fontFamily', 'fontAssetId', 'fontSize', 'color', 'fontWeight', 'fontStyle',
      'textDecoration', 'align', 'anchor', 'writingMode', 'maxWidth', 'letterSpacing', 'lineHeight',
      'textStylePreset', 'entrance', 'entranceFrames', 'exit', 'exitFrames',
      'typewriterCursor', 'typewriterCursorColor',
      'backgroundColor', 'backgroundOpacity',
      'backgroundPaddingX', 'backgroundPaddingY', 'backgroundRadius',
      'accentBarPosition', 'accentBarColor', 'accentBarWidth',
      'shadowEnabled', 'shadowColor', 'shadowOpacity', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY',
      'strokeColor', 'strokeWidth', 'strikeAnimated', 'strikeColor', 'strikeThickness', 'strikeStartSec', 'strikeDurationSec',
      'highlightAnimated', 'highlightColor', 'highlightOpacity', 'highlightHeightPct', 'highlightStartSec', 'highlightDurationSec',
      'underlineMode', 'underlineColor', 'underlineThickness', 'underlineOffsetPx', 'underlineLineTimesSec', 'underlineDurationSec',
      'layerShadowEnabled', 'layerShadowColor', 'layerShadowOpacity', 'layerShadowBlur', 'layerShadowOffsetX', 'layerShadowOffsetY',
      'layerOutlineEnabled', 'layerOutlineStyle', 'layerOutlineColor', 'layerOutlineWidth', 'layerOutlineOpacity',
    ];
    const inlineProps: Record<string, unknown> = {};
    for (const k of propKeys) {
      if (raw[k] !== undefined) inlineProps[k] = raw[k];
    }
    const props = expandItemProps('text', { ...inlineProps, ...(isRecord(raw.props) ? raw.props : {}) });
    if (ripple) applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
    return {
      ...baseCommon,
      name: typeof raw.name === 'string' ? raw.name : formatTextClipName(props.text),
      kind: 'text',
      durationInFrames: dur,
      props,
    };
  }

  // Authored Solid / Paper Background
  if (typeStr === 'solid') {
    const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 5);
    const propKeys = [
      'color', 'paperPreset', 'paperCenterColor', 'paperMidColor', 'paperEdgeColor',
      'paperLineColor', 'paperGrain', 'paperVignette', 'paperAccentLine',
      'gradientColors', 'gradientAngle',
    ];
    const inlineProps: Record<string, unknown> = {};
    for (const k of propKeys) {
      if (raw[k] !== undefined) inlineProps[k] = raw[k];
    }
    const props = expandItemProps('solid', { ...inlineProps, ...(isRecord(raw.props) ? raw.props : {}) });
    if (ripple) applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
    return {
      ...baseCommon,
      name: typeof raw.name === 'string' ? raw.name : String(props.paperPreset ?? '纯色/纸张底板'),
      kind: 'solid',
      durationInFrames: dur,
      props,
    };
  }

  // Authored Vector Shape
  if (typeStr === 'shape') {
    const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 4);
    const inlineProps: Record<string, unknown> = {};
    for (const k of [
      'shapeKind', 'x1', 'y1', 'x2', 'y2', 'x', 'y', 'width', 'height', 'color', 'strokeWidth',
      'dashPattern', 'opacity', 'cornerRadius', 'fillColor', 'fillOpacity', 'arrowHeadSize',
      'bidirectional', 'direction', 'branchCount', 'branchStyle', 'pathPoints', 'pathSmooth',
      'showEndArrow', 'showHeadDot', 'drawDurationSec', 'drawStartSec',
      'entrance', 'entranceFrames', 'exit', 'exitFrames',
    ]) {
      if (raw[k] !== undefined) inlineProps[k] = raw[k];
    }
    const props = expandItemProps('shape', { shapeKind: 'arrow', ...inlineProps, ...(isRecord(raw.props) ? raw.props : {}) });
    if (ripple) applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
    return {
      ...baseCommon,
      name: typeof raw.name === 'string' ? raw.name : `矢量图形 (${String(props.shapeKind ?? 'shape')})`,
      kind: 'shape',
      durationInFrames: dur,
      props,
    };
  }

  // Virtual Camera Rig
  if (typeStr === 'camera') {
    const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 5);
    const presetId = typeof raw.cameraPreset === 'string' ? raw.cameraPreset : 'static';
    const preset = CAMERA_PRESETS[presetId] ?? CAMERA_PRESETS.static!;
    const presetKf = preset.buildKeyframes(dur);
    const kf = raw.keyframes !== undefined ? sanitizeKeyframesInput(raw.keyframes) : presetKf;
    const scope = raw.cameraScope === 'all-below' || raw.cameraScope === 'bound' ? raw.cameraScope : preset.defaultScope;
    if (ripple) applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
    return {
      ...baseCommon,
      name: typeof raw.name === 'string' ? raw.name : preset.label,
      kind: 'camera',
      durationInFrames: dur,
      ...(kf ? { keyframes: kf } : {}),
      props: {
        cameraPreset: preset.id,
        cameraScope: scope,
        ...(isRecord(raw.props) ? raw.props : {}),
      },
    };
  }

  // Mosaic Region
  if (typeStr === 'mosaic') {
    const dur = typeof raw.durationInFrames === 'number' ? Math.max(1, Math.round(raw.durationInFrames)) : Math.round(timeline.fps * 3);
    return {
      ...baseCommon,
      name: typeof raw.name === 'string' ? raw.name : '马赛克遮挡',
      kind: 'mosaic',
      durationInFrames: dur,
      mosaic: {
        shape: raw.shape === 'ellipse' ? 'ellipse' : 'rectangle',
        centerX: typeof raw.centerX === 'number' ? raw.centerX : 0.5,
        centerY: typeof raw.centerY === 'number' ? raw.centerY : 0.5,
        width: typeof raw.width === 'number' ? raw.width : 0.25,
        height: typeof raw.height === 'number' ? raw.height : 0.25,
        strength: typeof raw.strength === 'number' ? raw.strength : 20,
        feather: typeof raw.feather === 'number' ? raw.feather : 4,
        opacity: typeof raw.opacity === 'number' ? raw.opacity : 1,
      },
    };
  }

  // Nested Sequence / Compound Clip
  if (typeStr === 'sequence') {
    const refTlId = typeof raw.timelineId === 'string' ? raw.timelineId.trim() : '';
    if (!refTlId) {
      throw new Error('添加 "sequence" 片段需要提供有效的 timelineId。');
    }
    const childTl = resolveTimelineByIdOrPrefix(doc, refTlId);
    if (detectTimelineCycle(doc, timeline.id, childTl.id)) {
      throw new Error(`循环嵌套错误：不能将 "${childTl.id}" 插入 "${timeline.id}"。`);
    }
    const rawSrcIn = raw.srcInFrame ?? raw.sourceStartFrame;
    const srcInFrame =
      typeof rawSrcIn === 'number' && Number.isFinite(rawSrcIn)
        ? Math.max(0, Math.round(rawSrcIn))
        : 0;
    const childDur = timelineDurationFrames(childTl);
    const srcDur =
      typeof raw.sourceDurationInFrames === 'number' && Number.isFinite(raw.sourceDurationInFrames)
        ? Math.max(1, Math.round(raw.sourceDurationInFrames))
        : Math.max(1, childDur - srcInFrame);
    const rate = typeof (raw.speed ?? raw.playbackRate) === 'number'
      ? Math.max(0.1, Math.min(8, Number(raw.speed ?? raw.playbackRate)))
      : 1;
    const dur =
      typeof raw.durationInFrames === 'number' && Number.isFinite(raw.durationInFrames)
        ? Math.max(1, Math.round(raw.durationInFrames))
        : Math.max(1, Math.round(srcDur / rate));
    if (ripple) applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
    return {
      ...baseCommon,
      name: typeof raw.name === 'string' ? raw.name : childTl.name,
      kind: 'sequence',
      durationInFrames: dur,
      timelineId: childTl.id,
      srcInFrame,
      sourceDurationInFrames: srcDur,
      playbackRate: rate,
      ...(isRecord(raw.props) ? { props: expandItemProps('sequence', raw.props) } : {}),
    };
  }

  // Pool Media or Bundled Sound (video/image/gif/svg/audio)
  const assetRef = String(raw.assetId ?? '');
  let asset: MediaAsset | undefined;
  if (/^library:(?:sound|bgm|sfx):/.test(assetRef)) {
    const sndName = assetRef.replace(/^library:(?:sound|bgm|sfx):/, '');
    const bundled = listBundledAudioFiles().find((b) => b.name === sndName || b.id === assetRef);
    if (!bundled) throw new Error(`找不到内置音效 "${assetRef}"。`);
    asset = Object.values(doc.media).find(
      (a) => a.kind === 'audio' && a.src === bundled.path,
    );
    if (!asset) {
      const importedRes = await importLocalPathsIntoDoc(ctx, doc, [bundled.path]).catch(() => null);
      asset = importedRes?.imported?.[0];
    }
    if (!asset) {
      const aid = `asset-${randomUUID().slice(0, 8)}`;
      asset = {
        id: aid,
        name: bundled.name,
        kind: 'audio',
        src: bundled.path,
        durationInFrames: Math.round(timeline.fps * 10),
        hasAudio: true,
      };
      doc.media[aid] = asset;
    }
  } else if (assetRef) {
    asset = resolveAssetByIdOrPrefix(doc, assetRef);
  }

  const src = asset?.src ?? (typeof raw.src === 'string' ? raw.src : undefined);
  if (!src) throw new Error(`添加 "${typeStr}" 片段需要提供有效的 assetId 或 src。`);

  const assetFps = asset?.fps ?? timeline.fps;
  const rawSrcIn = raw.srcInFrame ?? raw.sourceStartFrame;
  const srcInFrame =
    typeof rawSrcIn === 'number' && Number.isFinite(rawSrcIn)
      ? Math.max(0, Math.round(rawSrcIn))
      : typeof raw.sourceStartMs === 'number'
        ? Math.max(0, Math.round((raw.sourceStartMs / 1000) * assetFps))
        : 0;
  const srcDur =
    typeof raw.sourceDurationInFrames === 'number'
      ? Math.max(1, Math.round(raw.sourceDurationInFrames))
      : typeof raw.sourceEndMs === 'number' && typeof raw.sourceStartMs === 'number'
        ? Math.max(1, Math.round(((raw.sourceEndMs - raw.sourceStartMs) / 1000) * assetFps))
        : asset?.durationInFrames ?? Math.round(timeline.fps * 5);
  const rate = typeof (raw.speed ?? raw.playbackRate) === 'number'
    ? Math.max(0.1, Math.min(8, Number(raw.speed ?? raw.playbackRate)))
    : 1;
  const dur =
    typeof raw.durationInFrames === 'number'
      ? Math.max(1, Math.round(raw.durationInFrames))
      : Math.max(1, Math.round(srcDur / rate));

  if (ripple) applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);

  const resolvedKind: TimelineItemKind =
    typeStr ||
    (asset?.kind === 'video' || asset?.kind === 'image' || asset?.kind === 'gif' || asset?.kind === 'svg' || asset?.kind === 'audio'
      ? asset.kind
      : 'video');

  return {
    ...baseCommon,
    name: typeof raw.name === 'string' ? raw.name : asset?.name ?? resolvedKind,
    kind: resolvedKind,
    durationInFrames: dur,
    src,
    ...(asset ? { sourceAssetId: asset.id, sourceFilename: asset.sourceFilename, originalFilePath: asset.originalFilePath } : {}),
    srcInFrame,
    sourceDurationInFrames: srcDur,
    playbackRate: rate,
    ...(asset?.width ? { width: asset.width } : {}),
    ...(asset?.height ? { height: asset.height } : {}),
    ...(isRecord(raw.props) ? { props: expandItemProps(resolvedKind, raw.props) } : {}),
  };
}
