import { randomUUID } from 'node:crypto';
import { EXPLAINER_TEMPLATE_CATALOG, FX_CATALOG, LUT_CATALOG } from '../../core/catalogs';
import { normalizeTimelineDoc } from '../../core/schema';
import type { Marker, MediaAsset, ProjectDoc, TimelineDoc, TimelineItem } from '../../core/types';
import {
  applyCaptionsAction,
  buildAndValidateCustomShader,
  buildEffectInstance,
  createMarkerFromArgs,
  isRecord,
  listBundledAudioFiles,
  normalizeWatermarkPatch,
  resolveAssetByIdOrPrefix,
  resolveItemByIdOrPrefix,
  resolveTrackId,
  trackAppendFrame,
} from '../authoringHelpers';
import { importLocalPathsIntoDoc, type MediaPoolImportContext } from './mediaPoolHandlers';
import { applyTrackRippleWithLinkage, assertTrackUnlocked, syncTimelineInPlace } from './trackHandlers';

export function handleManageEffects(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const action = String(args.action ?? '').trim();
  if (action === 'list') {
    return {
      ok: true,
      effects: Object.values(FX_CATALOG),
      luts: Object.values(LUT_CATALOG),
      customShaders: Object.values(doc.customShaders ?? {}),
    };
  }

  const item = resolveItemByIdOrPrefix(
    timeline,
    typeof args.targetItemId === 'string' ? args.targetItemId : undefined,
  );
  assertTrackUnlocked(timeline, item.track);

  if (action === 'add') {
    if (item.kind === 'audio') {
      throw new Error('音频片段不支持添加画面特效或调色，请选中视频或图片片段。');
    }
    const assetId = String(args.assetId ?? '').trim();
    const fx = buildEffectInstance(
      doc,
      assetId,
      isRecord(args.propertyOverrides) ? args.propertyOverrides : undefined,
    );
    item.effects = [...(item.effects ?? []), fx];
    return { ok: true, itemId: item.id, effect: fx };
  }

  if (action === 'update') {
    const effects = [...(item.effects ?? [])];
    if (!effects.length) throw new Error(`片段 "${item.id}" 没有特效实例。`);
    const idx =
      typeof args.effectId === 'string'
        ? effects.findIndex((e) => e.id === args.effectId || e.id.startsWith(args.effectId as string))
        : 0;
    if (idx < 0) throw new Error(`找不到特效实例 "${String(args.effectId)}"。`);
    const cur = effects[idx]!;
    const patch = isRecord(args.propertyOverrides) ? args.propertyOverrides : {};
    const nextOverrides: Record<string, number | number[]> = { ...(cur.overrides ?? {}) };
    for (const [k, v] of Object.entries(patch)) {
      if (typeof v === 'number' || (Array.isArray(v) && v.every((n) => typeof n === 'number'))) {
        nextOverrides[k] = v as number | number[];
      }
    }
    effects[idx] = { ...cur, overrides: nextOverrides };
    item.effects = effects;
    return { ok: true, itemId: item.id, effect: effects[idx] };
  }

  if (action === 'remove') {
    const effects = [...(item.effects ?? [])];
    if (!effects.length) return { ok: true, itemId: item.id, removed: 0 };
    if (typeof args.effectId === 'string') {
      item.effects = effects.filter((e) => e.id !== args.effectId && !e.id.startsWith(args.effectId as string));
    } else {
      item.effects = effects.slice(1);
    }
    return { ok: true, itemId: item.id, remainingEffects: item.effects };
  }

  throw new Error(`未知 manage_effects action "${action}"。`);
}

export function handleAddMotionGraphic(
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const rawName = String(args.templateId ?? args.templateName ?? '').trim().toLowerCase();
  const tpl = EXPLAINER_TEMPLATE_CATALOG.find(
    (t) =>
      t.id.toLowerCase() === rawName ||
      t.id.toLowerCase().endsWith(rawName) ||
      t.name.toLowerCase().includes(rawName),
  );
  if (!tpl) {
    throw new Error(`找不到科普/动效模板 "${String(args.templateId ?? args.templateName ?? '')}"。`);
  }
  const rawTrackRef = args.track ?? args.trackId;
  const trackId = resolveTrackId(timeline, typeof rawTrackRef === 'string' ? rawTrackRef : undefined, 'video');
  assertTrackUnlocked(timeline, trackId);
  const startFrame =
    typeof args.startFrame === 'number'
      ? Math.max(0, Math.round(args.startFrame))
      : trackAppendFrame(timeline, trackId);
  const dur =
    typeof args.durationInFrames === 'number'
      ? Math.max(1, Math.round(args.durationInFrames))
      : tpl.durationInFrames;

  if (args.ripple === true) {
    applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
  }

  const item: TimelineItem = {
    id: `mg-${randomUUID().slice(0, 8)}`,
    track: trackId,
    startFrame,
    durationInFrames: dur,
    name: tpl.name,
    kind: 'motion-graphic',
    templateId: tpl.id,
    width: tpl.width,
    height: tpl.height,
    props: {
      ...structuredClone(tpl.defaultProps),
      ...(isRecord(args.props) ? args.props : {}),
    },
  };
  timeline.items[item.id] = item;
  syncTimelineInPlace(timeline);
  return { ok: true, item };
}

export async function handleAddAudio(
  ctx: MediaPoolImportContext,
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const rawTrackRef = args.track ?? args.trackId;
  const trackId = resolveTrackId(timeline, typeof rawTrackRef === 'string' ? rawTrackRef : undefined, 'audio');
  assertTrackUnlocked(timeline, trackId);
  let asset: MediaAsset | undefined;

  if (typeof args.assetId === 'string' && args.assetId.trim()) {
    asset = resolveAssetByIdOrPrefix(doc, args.assetId);
  } else {
    const q = String(args.audioName ?? '').trim().toLowerCase();
    asset = Object.values(doc.media).find(
      (a) => (a.kind === 'audio' || a.hasAudio) && a.name.toLowerCase().includes(q),
    );
    if (!asset) {
      const bundled = listBundledAudioFiles();
      const found = bundled.find(
        (b) => b.name.toLowerCase().includes(q) || b.id.toLowerCase() === q,
      ) ?? bundled[0];
      if (!found) throw new Error(`找不到音频素材 "${String(args.audioName ?? '')}"。`);
      const res = await importLocalPathsIntoDoc(ctx, doc, [found.path]);
      asset = res.imported[0];
    }
  }
  if (!asset) throw new Error('未能解析音频素材。');

  const startFrame =
    typeof args.startFrame === 'number'
      ? Math.max(0, Math.round(args.startFrame))
      : trackAppendFrame(timeline, trackId);
  const dur =
    typeof args.durationInFrames === 'number'
      ? Math.max(1, Math.round(args.durationInFrames))
      : asset.durationInFrames;

  if (args.ripple === true) {
    applyTrackRippleWithLinkage(timeline, trackId, startFrame, dur);
  }

  const item: TimelineItem = {
    id: `aud-${randomUUID().slice(0, 8)}`,
    track: trackId,
    startFrame,
    durationInFrames: dur,
    name: asset.name,
    kind: 'audio',
    src: asset.src,
    sourceAssetId: asset.id,
    srcInFrame: 0,
    sourceDurationInFrames: asset.durationInFrames,
    volume: typeof args.volume === 'number' ? Math.max(0, Math.min(2, args.volume)) : 1,
    ...(typeof args.duckByTrack === 'string'
      ? { duckByTrack: resolveTrackId(timeline, args.duckByTrack) }
      : {}),
    ...(typeof args.duckDb === 'number' ? { duckDb: args.duckDb } : {}),
    ...(typeof args.duckAttackMs === 'number' ? { duckAttackMs: args.duckAttackMs } : {}),
    ...(typeof args.duckReleaseMs === 'number' ? { duckReleaseMs: args.duckReleaseMs } : {}),
  };
  timeline.items[item.id] = item;
  syncTimelineInPlace(timeline);
  return { ok: true, item };
}

export function handleManageMarkers(
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const action = String(args.action ?? '').trim();
  if (action === 'list') {
    return { ok: true, markers: timeline.markers };
  }
  if (action === 'create') {
    const inputs = Array.isArray(args.markers) ? args.markers : [args];
    const created = inputs.filter(isRecord).map((m) => createMarkerFromArgs(m, timeline));
    timeline.markers.push(...created);
    return { ok: true, created };
  }
  if (action === 'update') {
    const updates = Array.isArray(args.updates)
      ? args.updates
      : [{ ...args, id: args.markerId }];
    let updatedCount = 0;
    for (const u of updates) {
      if (!isRecord(u) || typeof u.id !== 'string') continue;
      const m = timeline.markers.find((x) => x.id === u.id || x.id.startsWith(String(u.id)));
      if (!m) continue;
      if (typeof u.note === 'string') m.note = u.note;
      if (typeof u.fromFrame === 'number') m.fromFrame = Math.max(0, Math.round(u.fromFrame));
      if (typeof u.durationFrames === 'number') m.durationFrames = Math.max(0, Math.round(u.durationFrames));
      if (typeof u.color === 'string') m.color = u.color as Marker['color'];
      updatedCount += 1;
    }
    return { ok: true, updatedCount };
  }
  if (action === 'delete') {
    const id = String(args.markerId ?? '').trim();
    const before = timeline.markers.length;
    timeline.markers = timeline.markers.filter((m) => m.id !== id && !m.id.startsWith(id));
    return { ok: true, deletedCount: before - timeline.markers.length };
  }
  throw new Error(`未知 manage_markers action "${action}"。`);
}

export function handleUpdateWatermark(
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  timeline.watermark = normalizeWatermarkPatch(timeline.watermark, args);
  return { ok: true, watermark: timeline.watermark };
}

export function handleSubmitShader(
  doc: ProjectDoc,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const shaderDef = buildAndValidateCustomShader({
    type: args.type === 'transition' ? 'transition' : 'effect',
    prompt: typeof args.prompt === 'string' ? args.prompt : typeof args.description === 'string' ? args.description : undefined,
    name: typeof args.name === 'string' ? args.name : undefined,
    frag: typeof args.frag === 'string' ? args.frag : undefined,
    properties: Array.isArray(args.properties)
      ? (args.properties as Array<{ key: string; label?: string; default?: number; min?: number; max?: number; step?: number }>)
      : undefined,
  });
  if (!doc.customShaders) doc.customShaders = {};
  doc.customShaders[shaderDef.id] = shaderDef;
  return {
    ok: true,
    id: shaderDef.id,
    assetId: shaderDef.id,
    type: args.type === 'transition' ? 'transition' : 'effect',
    shader: shaderDef,
  };
}

export function handleEditCaptions(
  doc: ProjectDoc,
  timeline: TimelineDoc,
  args: Record<string, unknown>,
  isReadOnly: boolean,
): Record<string, unknown> {
  if (isReadOnly) {
    return applyCaptionsAction(timeline, args).result;
  }
  const { timeline: updatedTl, result } = applyCaptionsAction(timeline, args);
  doc.timelines[timeline.id] = normalizeTimelineDoc(updatedTl);
  return result;
}
