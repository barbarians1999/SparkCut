import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, getProjectMediaDir, readProject } from '../../core/projectStore';
import {
  createDefaultTimelineDoc,
  isTrackKindCompatibleWithItemKind,
  normalizeTimelineDoc,
  timelineDurationFrames,
  trackKindOf,
} from '../../core/schema';
import type {
  MediaAsset,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
  TrackKind,
} from '../../core/types';
import {
  ASPECT_PRESETS,
  detectTimelineCycle,
  isRecord,
  resolveItemByIdOrPrefix,
  resolveTimelineByIdOrPrefix,
  resolveTrackId,
  splitItemKeyframes,
  trackAppendFrame,
  updateTrackConfig,
} from '../authoringHelpers';

export function shiftKeyframesForLeftTrim(
  ik: TimelineItem['keyframes'] | undefined,
  delta: number,
): TimelineItem['keyframes'] | undefined {
  if (!ik || delta === 0) return ik;
  if (delta > 0) {
    return splitItemKeyframes(ik, delta)[1];
  }
  const shift = -delta;
  const out: NonNullable<TimelineItem['keyframes']> = {};
  for (const [prop, kfs] of Object.entries(ik) as Array<[keyof NonNullable<TimelineItem['keyframes']>, Array<{ frame: number; value: number; easing?: unknown }>]>) {
    if (!kfs?.length) continue;
    out[prop] = kfs.map((k) => ({ ...k, frame: Math.max(0, k.frame + shift) })) as never;
  }
  return Object.keys(out).length ? out : undefined;
}

export function assertTrackUnlocked(timeline: TimelineDoc, trackId: string): void {
  if (timeline.tracks[trackId]?.locked === true) {
    throw new Error('该轨道已锁定，无法修改或放置片段');
  }
}

export function syncTimelineInPlace(timeline: TimelineDoc): void {
  const norm = normalizeTimelineDoc(timeline);
  timeline.trackOrder = norm.trackOrder;
  timeline.tracks = norm.tracks;
  timeline.itemOrderByTrack = norm.itemOrderByTrack;
}

export function assertTrackKindCompatible(
  timeline: TimelineDoc,
  trackId: string,
  itemKind: string,
): void {
  const tKind = trackKindOf(timeline, trackId);
  if (!isTrackKindCompatibleWithItemKind(tKind, itemKind)) {
    if (tKind === 'audio') {
      throw new Error(
        `轨道类型不匹配：无法将视频或画面片段放入音频轨 "${trackId}"，请选择视频轨。`,
      );
    }
    if (tKind === 'caption') {
      throw new Error(`轨道类型不匹配：字幕轨 "${trackId}" 仅支持字幕片段。`);
    }
    throw new Error(
      `轨道类型不匹配：无法将${itemKind === 'audio' ? '音频' : '字幕'}片段放入视频轨 "${trackId}"。`,
    );
  }
}

export function shiftLinkedFollowers(timeline: TimelineDoc, mainClipId: string, deltaFrames: number): void {
  if (deltaFrames === 0) return;
  for (const item of Object.values(timeline.items)) {
    if (item.mainClipId !== mainClipId) continue;
    if (timeline.tracks[item.track]?.locked) continue;
    item.startFrame = Math.max(0, item.startFrame + deltaFrames);
  }
}

export function deleteLinkedFollowers(timeline: TimelineDoc, mainClipId: string): void {
  const toRemove = Object.values(timeline.items).filter(
    (it) => it.mainClipId === mainClipId && !timeline.tracks[it.track]?.locked,
  );
  for (const follower of toRemove) {
    delete timeline.items[follower.id];
    for (const [trId, tr] of Object.entries(timeline.transitions)) {
      if (tr.incomingItemId === follower.id || tr.outgoingItemId === follower.id) {
        delete timeline.transitions[trId];
      }
    }
  }
}

export function applyTrackRippleWithLinkage(
  timeline: TimelineDoc,
  trackId: string,
  fromFrame: number,
  deltaFrames: number,
  excludeItemId?: string,
): void {
  if (deltaFrames === 0) return;
  const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
  const linkageOn = timeline.interaction?.linkage === true && trackId === mainTrackId;
  const shiftedMainIds: string[] = [];
  for (const item of Object.values(timeline.items)) {
    if (item.track !== trackId || item.id === excludeItemId) continue;
    if (item.startFrame >= fromFrame) {
      item.startFrame = Math.max(0, item.startFrame + deltaFrames);
      if (linkageOn) shiftedMainIds.push(item.id);
    }
  }
  for (const mid of shiftedMainIds) {
    shiftLinkedFollowers(timeline, mid, deltaFrames);
  }
}

export interface TimelineManagementContext {
  readonly dataDir: string;
  readonly resolveProjectIdByRef: (rawRef?: string) => Promise<string>;
}

export async function handleManageTimelines(
  ctx: TimelineManagementContext,
  doc: ProjectDoc,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const action = String(args.action ?? '').trim();

  switch (action) {
    case 'list': {
      const list = Object.values(doc.timelines)
        .sort((a, b) => a.order - b.order)
        .map((t) => ({
          id: t.id,
          name: t.name,
          active: t.id === doc.activeTimelineId,
          fps: t.fps,
          width: t.width,
          height: t.height,
          totalFrames: timelineDurationFrames(t),
          itemCount: Object.keys(t.items).length,
          hidden: t.hidden === true,
        }));
      return { ok: true, activeTimelineId: doc.activeTimelineId, timelines: list };
    }
    case 'create': {
      const specs = Array.isArray(args.timelines) && args.timelines.length
        ? args.timelines
        : [{ name: args.name, ratio: args.ratio, width: args.width, height: args.height, fps: args.fps }];
      const created: TimelineDoc[] = [];
      for (const s of specs) {
        if (!isRecord(s)) continue;
        const preset = typeof s.ratio === 'string' ? ASPECT_PRESETS.find((p) => p.label === s.ratio) : undefined;
        const id = `tl-${randomUUID().slice(0, 6)}`;
        const order = Object.keys(doc.timelines).length;
        const tl = createDefaultTimelineDoc({
          id,
          name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : `时间轴 ${order + 1}`,
          order,
          fps: typeof s.fps === 'number' ? s.fps : doc.timelines[doc.activeTimelineId]?.fps ?? 30,
          width: preset?.width ?? (typeof s.width === 'number' ? s.width : 1920),
          height: preset?.height ?? (typeof s.height === 'number' ? s.height : 1080),
        });
        doc.timelines[id] = tl;
        created.push(tl);
      }
      if (args.activate !== false && created.length) {
        doc.activeTimelineId = created[created.length - 1]!.id;
      }
      return { ok: true, activeTimelineId: doc.activeTimelineId, created };
    }
    case 'duplicate': {
      const src = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      const newId = `tl-${randomUUID().slice(0, 6)}`;
      const copy: TimelineDoc = {
        ...structuredClone(src),
        id: newId,
        name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : `${src.name} (副本)`,
        order: Object.keys(doc.timelines).length,
      };
      doc.timelines[newId] = copy;
      if (args.activate !== false) doc.activeTimelineId = newId;
      return { ok: true, timeline: copy, activeTimelineId: doc.activeTimelineId };
    }
    case 'switch': {
      const target = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      doc.activeTimelineId = target.id;
      return { ok: true, activeTimelineId: target.id };
    }
    case 'update': {
      const target = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      if (typeof args.name === 'string' && args.name.trim()) target.name = args.name.trim();
      if (typeof args.ratio === 'string') {
        const preset = ASPECT_PRESETS.find((p) => p.label === args.ratio);
        if (!preset) throw new Error(`未知画幅比例 "${args.ratio}"。`);
        target.width = preset.width;
        target.height = preset.height;
      } else {
        if (typeof args.width === 'number') target.width = Math.max(64, Math.round(args.width));
        if (typeof args.height === 'number') target.height = Math.max(64, Math.round(args.height));
      }
      if (args.fit === 'contain' || args.fit === 'cover') target.fit = args.fit;
      if (typeof args.hidden === 'boolean') {
        if (args.hidden && Object.values(doc.timelines).filter((t) => !t.hidden).length <= 1 && !target.hidden) {
          throw new Error('不能隐藏最后一个可见时间轴。');
        }
        target.hidden = args.hidden;
      }
      return { ok: true, timeline: target };
    }
    case 'delete': {
      const ids = Array.isArray(args.timelineIds)
        ? args.timelineIds.map(String)
        : [String(args.timelineId ?? '')];
      const deleted: string[] = [];
      for (const ref of ids) {
        if (!ref) continue;
        const target = resolveTimelineByIdOrPrefix(doc, ref);
        if (Object.keys(doc.timelines).length <= 1) {
          throw new Error('不能删除工程中唯一的时间轴。');
        }
        for (const [otherId, otherTl] of Object.entries(doc.timelines)) {
          if (otherId === target.id) continue;
          const referenced = Object.values(otherTl.items).some(
            (it) => it.kind === 'sequence' && it.timelineId === target.id,
          );
          if (referenced) {
            throw new Error('该子草稿正被其他时间轴引用，请先删除对应复合片段');
          }
        }
        delete doc.timelines[target.id];
        deleted.push(target.id);
        if (doc.activeTimelineId === target.id) {
          doc.activeTimelineId = Object.keys(doc.timelines)[0]!;
        }
      }
      return { ok: true, deleted, activeTimelineId: doc.activeTimelineId };
    }
    case 'insert': {
      const active = resolveTimelineByIdOrPrefix(doc);
      const child = resolveTimelineByIdOrPrefix(doc, typeof args.timelineId === 'string' ? args.timelineId : undefined);
      if (detectTimelineCycle(doc, active.id, child.id)) {
        throw new Error(`循环嵌套错误：不能将 "${child.id}" 插入 "${active.id}"。`);
      }
      const trackId = resolveTrackId(active, typeof args.track === 'string' ? args.track : undefined, 'video');
      assertTrackUnlocked(active, trackId);
      const childDur = timelineDurationFrames(child);
      const srcIn = Math.max(0, Math.round(Number(args.sourceStartFrame ?? 0)));
      const srcDur = Math.max(1, Math.round(Number(args.sourceDurationInFrames ?? Math.max(1, childDur - srcIn))));
      const rate = typeof args.playbackRate === 'number' ? Math.max(0.1, Math.min(8, args.playbackRate)) : 1;
      const dur = Math.max(1, Math.round(srcDur / rate));
      const startFrame =
        typeof args.startFrame === 'number' ? Math.max(0, Math.round(args.startFrame)) : trackAppendFrame(active, trackId);

      const seqItem: TimelineItem = {
        id: `seq-${randomUUID().slice(0, 8)}`,
        track: trackId,
        startFrame,
        durationInFrames: dur,
        name: child.name,
        kind: 'sequence',
        timelineId: child.id,
        srcInFrame: srcIn,
        sourceDurationInFrames: srcDur,
        playbackRate: rate,
      };
      active.items[seqItem.id] = seqItem;
      doc.timelines[active.id] = normalizeTimelineDoc(active);
      return { ok: true, item: seqItem };
    }
    case 'pack_compound': {
      const active = resolveTimelineByIdOrPrefix(doc);
      const rawIds = Array.isArray(args.itemIds) ? args.itemIds.map(String) : [];
      if (!rawIds.length) throw new Error('pack_compound 需要提供至少一个 itemId。');
      const targets = rawIds.map((id) => resolveItemByIdOrPrefix(active, id));
      const hostTrack = targets[0]!.track;
      for (const t of targets) {
        assertTrackUnlocked(active, t.track);
      }
      assertTrackUnlocked(active, hostTrack);
      const packedIds = new Set(targets.map((t) => t.id));
      const minStart = Math.min(...targets.map((t) => t.startFrame));
      const maxEnd = Math.max(...targets.map((t) => t.startFrame + t.durationInFrames));
      const childId = `tl-cmp-${randomUUID().slice(0, 6)}`;
      const child = createDefaultTimelineDoc({
        id: childId,
        name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : '复合片段',
        order: Object.keys(doc.timelines).length,
        fps: active.fps,
        width: active.width,
        height: active.height,
      });
      child.trackOrder = [...active.trackOrder];
      child.tracks = structuredClone(active.tracks);
      for (const t of targets) {
        const cloned = structuredClone(t);
        cloned.startFrame = Math.max(0, t.startFrame - minStart);
        child.items[cloned.id] = cloned;
        delete active.items[t.id];
      }
      for (const [trId, tr] of Object.entries(active.transitions)) {
        const hasOut = packedIds.has(tr.outgoingItemId);
        const hasIn = packedIds.has(tr.incomingItemId);
        if (hasOut && hasIn) {
          child.transitions[trId] = structuredClone(tr);
          delete active.transitions[trId];
        } else if (hasOut || hasIn) {
          delete active.transitions[trId];
        }
      }
      doc.timelines[childId] = normalizeTimelineDoc(child);

      const seqItem: TimelineItem = {
        id: `seq-${randomUUID().slice(0, 8)}`,
        track: hostTrack,
        startFrame: minStart,
        durationInFrames: Math.max(1, maxEnd - minStart),
        name: child.name,
        kind: 'sequence',
        timelineId: childId,
        srcInFrame: 0,
        sourceDurationInFrames: Math.max(1, maxEnd - minStart),
        playbackRate: 1,
      };
      active.items[seqItem.id] = seqItem;
      doc.timelines[active.id] = normalizeTimelineDoc(active);
      return { ok: true, compoundTimelineId: childId, sequenceItem: seqItem };
    }
    case 'unpack_compound': {
      const active = resolveTimelineByIdOrPrefix(doc);
      const seqItem = resolveItemByIdOrPrefix(active, typeof args.itemId === 'string' ? args.itemId : undefined);
      if (seqItem.kind !== 'sequence' || !seqItem.timelineId) {
        throw new Error(`片段 "${seqItem.id}" 不是复合序列片段。`);
      }
      const child = doc.timelines[seqItem.timelineId];
      if (!child) throw new Error(`复合片段引用的时间轴 "${seqItem.timelineId}" 不存在。`);
      assertTrackUnlocked(active, seqItem.track);
      const srcIn = seqItem.srcInFrame ?? 0;
      const rate = seqItem.playbackRate ?? 1;
      const windowEnd = srcIn + (seqItem.sourceDurationInFrames ?? Math.round(seqItem.durationInFrames * rate));
      const plannedUnpacked: TimelineItem[] = [];

      for (const childItem of Object.values(child.items)) {
        const itemEnd = childItem.startFrame + childItem.durationInFrames;
        if (itemEnd <= srcIn || childItem.startFrame >= windowEnd) continue;

        const clippedStart = Math.max(srcIn, childItem.startFrame);
        const clippedEnd = Math.min(windowEnd, itemEnd);
        const newId = `item-${randomUUID().slice(0, 8)}`;
        let dstTrack =
          active.tracks[childItem.track] &&
          isTrackKindCompatibleWithItemKind(trackKindOf(active, childItem.track), childItem.kind)
            ? childItem.track
            : active.trackOrder.find((tid) =>
                isTrackKindCompatibleWithItemKind(trackKindOf(active, tid), childItem.kind),
              );
        if (!dstTrack) {
          const neededKind: TrackKind =
            childItem.kind === 'audio' ? 'audio' : childItem.kind === 'captions' ? 'caption' : 'video';
          const prefix = neededKind === 'audio' ? 'A' : neededKind === 'caption' ? 'C' : 'V';
          let idx = 1;
          while (active.tracks[`${prefix}${idx}`]) idx += 1;
          dstTrack = `${prefix}${idx}`;
          active.tracks[dstTrack] = { kind: neededKind, name: dstTrack };
          active.trackOrder.push(dstTrack);
        }
        assertTrackUnlocked(active, dstTrack);
        plannedUnpacked.push({
          ...structuredClone(childItem),
          id: newId,
          track: dstTrack,
          startFrame: seqItem.startFrame + Math.round((clippedStart - srcIn) / rate),
          durationInFrames: Math.max(1, Math.round((clippedEnd - clippedStart) / rate)),
        });
      }
      const unpackedIds: string[] = [];
      for (const unpacked of plannedUnpacked) {
        active.items[unpacked.id] = unpacked;
        unpackedIds.push(unpacked.id);
      }
      delete active.items[seqItem.id];
      doc.timelines[active.id] = normalizeTimelineDoc(active);
      return { ok: true, removedSequenceId: seqItem.id, unpackedItemIds: unpackedIds };
    }
    case 'import_from_project': {
      const shouldInsertIntoActive = args.insertIntoActive !== false;
      const activeForInsert = shouldInsertIntoActive ? resolveTimelineByIdOrPrefix(doc) : null;
      const insertTrackId = activeForInsert
        ? resolveTrackId(activeForInsert, typeof args.track === 'string' ? args.track : undefined, 'video')
        : null;
      if (activeForInsert && insertTrackId) {
        assertTrackUnlocked(activeForInsert, insertTrackId);
      }
      const srcProjId = await ctx.resolveProjectIdByRef(typeof args.sourceProjectId === 'string' ? args.sourceProjectId : undefined);
      const srcDoc = await readProject(srcProjId, ctx.dataDir);
      const srcTl = resolveTimelineByIdOrPrefix(
        srcDoc,
        typeof args.sourceTimelineId === 'string' ? args.sourceTimelineId : undefined,
      );

      // 1. Recursively collect nested sequence timelines with cycle detection (children-first post-order)
      const visiting = new Set<string>();
      const visited = new Set<string>();
      const stackTrace: string[] = [];
      const closureTimelines: TimelineDoc[] = [];

      const collectClosure = (tlId: string): void => {
        if (visiting.has(tlId)) {
          const cyclePath = [...stackTrace, tlId].join(' -> ');
          throw new Error(`循环嵌套错误：源工程时间轴存在循环引用 (${cyclePath})。`);
        }
        if (visited.has(tlId)) return;
        const tl = srcDoc.timelines[tlId];
        if (!tl) return;
        visiting.add(tlId);
        stackTrace.push(tlId);
        for (const item of Object.values(tl.items)) {
          if (item.kind === 'sequence' && item.timelineId) {
            collectClosure(item.timelineId);
          }
        }
        stackTrace.pop();
        visiting.delete(tlId);
        visited.add(tlId);
        closureTimelines.push(tl);
      };
      collectClosure(srcTl.id);

      // 2. Collect referenced media assets (and custom shaders) across the entire closure
      const referencedAssetIds = new Set<string>();
      const srcPathToAssetId = new Map<string, string>();
      const normalizePathKey = (p: string): string => {
        const resolved = path.resolve(p);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      for (const [aid, a] of Object.entries(srcDoc.media)) {
        if (a.src) srcPathToAssetId.set(normalizePathKey(a.src), aid);
        if (a.originalFilePath) srcPathToAssetId.set(normalizePathKey(a.originalFilePath), aid);
      }
      const trackFontRefs = (caps?: TimelineDoc['captions']): void => {
        if (!caps) return;
        if (caps.styleOverride?.fontAssetId) referencedAssetIds.add(caps.styleOverride.fontAssetId);
        if (caps.cueFonts) {
          for (const cf of Object.values(caps.cueFonts)) {
            if (cf?.fontAssetId) referencedAssetIds.add(cf.fontAssetId);
          }
        }
        if (Array.isArray(caps.sourceEntries)) {
          for (const se of caps.sourceEntries) {
            if (se?.style?.fontAssetId) referencedAssetIds.add(se.style.fontAssetId);
          }
        }
      };

      for (const tl of closureTimelines) {
        trackFontRefs(tl.captions);
        for (const cfg of Object.values(tl.tracks)) {
          trackFontRefs(cfg?.captions);
        }
        for (const item of Object.values(tl.items)) {
          if (item.sourceAssetId && srcDoc.media[item.sourceAssetId]) {
            referencedAssetIds.add(item.sourceAssetId);
          } else if (item.src) {
            const matchedAid = srcPathToAssetId.get(normalizePathKey(item.src));
            if (matchedAid) referencedAssetIds.add(matchedAid);
          }
          if (item.mask?.maskAssetId && srcDoc.media[item.mask.maskAssetId]) {
            referencedAssetIds.add(item.mask.maskAssetId);
          }
          if (Array.isArray(item.effects) && srcDoc.customShaders) {
            for (const fx of item.effects) {
              if (fx.assetId && srcDoc.customShaders[fx.assetId]) {
                doc.customShaders = doc.customShaders ?? {};
                if (!doc.customShaders[fx.assetId]) {
                  doc.customShaders[fx.assetId] = structuredClone(srcDoc.customShaders[fx.assetId]!);
                }
              }
            }
          }
        }
      }

      // 3. Deduplicate media assets by sourceContentHash (falling back cleanly to byteSize+path)
      const getByteSize = (asset: MediaAsset): number | undefined => {
        if (typeof asset.sourceSize === 'number' && Number.isFinite(asset.sourceSize) && asset.sourceSize >= 0) {
          return asset.sourceSize;
        }
        for (const candidate of [asset.originalFilePath, asset.src]) {
          if (candidate && existsSync(candidate)) {
            try {
              const st = statSync(candidate);
              if (st.isFile()) return st.size;
            } catch {
              // ignore
            }
          }
        }
        return undefined;
      };

      const hashToDst = new Map<string, string>();
      const sizePathToDst = new Map<string, string>();
      const pathOnlyToDst = new Map<string, string>();

      const registerDstAsset = (asset: MediaAsset): void => {
        const hash = asset.sourceContentHash?.trim();
        if (hash && !hashToDst.has(hash)) {
          hashToDst.set(hash, asset.id);
        }
        const byteSize = getByteSize(asset);
        for (const p of [asset.originalFilePath, asset.src]) {
          if (!p) continue;
          const norm = normalizePathKey(p);
          if (byteSize !== undefined) {
            const key = `${byteSize}|${norm}`;
            if (!sizePathToDst.has(key)) sizePathToDst.set(key, asset.id);
          }
          if (!pathOnlyToDst.has(norm)) pathOnlyToDst.set(norm, asset.id);
        }
      };

      for (const a of Object.values(doc.media)) {
        registerDstAsset(a);
      }

      const assetIdMap = new Map<string, string>();
      let deduplicatedAssetCount = 0;
      let importedAssetCount = 0;

      for (const oldId of referencedAssetIds) {
        const asset = srcDoc.media[oldId];
        if (!asset) continue;
        const hash = asset.sourceContentHash?.trim();
        let existingId = hash ? hashToDst.get(hash) : undefined;

        if (!existingId && !hash) {
          const byteSize = getByteSize(asset);
          for (const p of [asset.originalFilePath, asset.src]) {
            if (!p) continue;
            const norm = normalizePathKey(p);
            if (byteSize !== undefined) {
              existingId = sizePathToDst.get(`${byteSize}|${norm}`);
              if (existingId) break;
            } else {
              existingId = pathOnlyToDst.get(norm);
              if (existingId) break;
            }
          }
        } else if (!existingId && hash) {
          // Also check if an existing dst asset lacks a hash but has identical byteSize+path
          const byteSize = getByteSize(asset);
          if (byteSize !== undefined) {
            for (const p of [asset.originalFilePath, asset.src]) {
              if (!p) continue;
              const candId = sizePathToDst.get(`${byteSize}|${normalizePathKey(p)}`);
              const candAsset = candId ? doc.media[candId] : undefined;
              if (candAsset && !candAsset.sourceContentHash?.trim()) {
                existingId = candId;
                break;
              }
            }
          }
        }

        if (existingId && doc.media[existingId]) {
          assetIdMap.set(oldId, existingId);
          deduplicatedAssetCount += 1;
          continue;
        }

        let newAssetId = `asset-${randomUUID().slice(0, 8)}`;
        while (doc.media[newAssetId]) {
          newAssetId = `asset-${randomUUID().slice(0, 8)}`;
        }
        const srcMediaDir = getProjectMediaDir(srcDoc.id, ctx.dataDir);
        let finalSrc = asset.src;
        const normSrcMediaDir = normalizePathKey(srcMediaDir);
        const normAssetSrc = normalizePathKey(asset.src);
        if (
          (normAssetSrc === normSrcMediaDir || normAssetSrc.startsWith(normSrcMediaDir + path.sep)) &&
          existsSync(asset.src)
        ) {
          const dstMediaDir = getProjectMediaDir(doc.id, ctx.dataDir);
          await mkdir(dstMediaDir, { recursive: true });
          const dstPath = path.join(dstMediaDir, `${newAssetId}-${path.basename(asset.src)}`);
          await atomicWriteFile(dstPath, await readFile(asset.src));
          finalSrc = dstPath;
        }
        const clonedAsset: MediaAsset = {
          ...structuredClone(asset),
          id: newAssetId,
          src: finalSrc,
        };
        if (clonedAsset.folderId && !doc.mediaFolders[clonedAsset.folderId]) {
          delete clonedAsset.folderId;
        }
        doc.media[newAssetId] = clonedAsset;
        registerDstAsset(clonedAsset);
        assetIdMap.set(oldId, newAssetId);
        importedAssetCount += 1;
      }

      // 4. Pre-allocate unique timelineIdMap for every timeline in the closure
      const timelineIdMap = new Map<string, string>();
      const allocatedTlIds = new Set<string>(Object.keys(doc.timelines));
      for (const tl of closureTimelines) {
        let newTlId = `tl-imp-${randomUUID().slice(0, 6)}`;
        while (allocatedTlIds.has(newTlId)) {
          newTlId = `tl-imp-${randomUUID().slice(0, 6)}`;
        }
        allocatedTlIds.add(newTlId);
        timelineIdMap.set(tl.id, newTlId);
      }

      // 5. Deeply remap all graph IDs on every imported timeline (root + nested sub-timelines)
      const remapCaptionsData = (
        caps: TimelineDoc['captions'],
        itemIdMap: Map<string, string>,
      ): TimelineDoc['captions'] => {
        if (!caps) return caps;
        const next = structuredClone(caps);
        if (typeof next.sourceItemId === 'string' && itemIdMap.has(next.sourceItemId)) {
          next.sourceItemId = itemIdMap.get(next.sourceItemId)!;
        }
        if (Array.isArray(next.sources)) {
          next.sources = next.sources.map((s) => itemIdMap.get(s) ?? s);
        }
        if (Array.isArray(next.sourceEntries)) {
          next.sourceEntries = next.sourceEntries.map((entry) => ({
            ...entry,
            itemId: itemIdMap.get(entry.itemId) ?? entry.itemId,
            ...(entry.style?.fontAssetId && assetIdMap.has(entry.style.fontAssetId)
              ? {
                  style: {
                    ...entry.style,
                    fontAssetId: assetIdMap.get(entry.style.fontAssetId)!,
                  },
                }
              : {}),
          }));
        }
        if (next.styleOverride?.fontAssetId && assetIdMap.has(next.styleOverride.fontAssetId)) {
          next.styleOverride.fontAssetId = assetIdMap.get(next.styleOverride.fontAssetId)!;
        }
        if (next.cueFonts) {
          for (const cf of Object.values(next.cueFonts)) {
            if (cf?.fontAssetId && assetIdMap.has(cf.fontAssetId)) {
              cf.fontAssetId = assetIdMap.get(cf.fontAssetId)!;
            }
          }
        }
        return next;
      };

      const importedTimelineIds: string[] = [];
      let rootTrackIdMapObj: Record<string, string> = {};
      let rootItemIdMapObj: Record<string, string> = {};
      let rootGroupIdMapObj: Record<string, string> = {};

      for (const sourceTl of closureTimelines) {
        const newTlId = timelineIdMap.get(sourceTl.id)!;
        const trackIdMap = new Map<string, string>();
        const itemIdMap = new Map<string, string>();
        const groupIdMap = new Map<string, string>();
        const multicamGroupIdMap = new Map<string, string>();
        const allocatedTrackIds = new Set<string>();
        const allocatedItemIds = new Set<string>();
        const allocatedGroupIds = new Set<string>();

        const allocTrackId = (oldTrackId: string): string => {
          const existing = trackIdMap.get(oldTrackId);
          if (existing) return existing;
          const kind = trackKindOf(sourceTl, oldTrackId);
          const prefix = kind === 'audio' ? 'A' : kind === 'caption' ? 'C' : 'V';
          let cand = `${prefix}_imp_${randomUUID().slice(0, 6)}`;
          while (allocatedTrackIds.has(cand) || cand === oldTrackId) {
            cand = `${prefix}_imp_${randomUUID().slice(0, 6)}`;
          }
          allocatedTrackIds.add(cand);
          trackIdMap.set(oldTrackId, cand);
          return cand;
        };

        const allocItemId = (oldItemId: string, kind: TimelineItem['kind']): string => {
          const existing = itemIdMap.get(oldItemId);
          if (existing) return existing;
          const prefix = kind === 'sequence' ? 'seq-imp' : 'item-imp';
          let cand = `${prefix}-${randomUUID().slice(0, 8)}`;
          while (allocatedItemIds.has(cand) || cand === oldItemId) {
            cand = `${prefix}-${randomUUID().slice(0, 8)}`;
          }
          allocatedItemIds.add(cand);
          itemIdMap.set(oldItemId, cand);
          return cand;
        };

        const allocGroupId = (oldGroupId: string): string => {
          const existing = groupIdMap.get(oldGroupId);
          if (existing) return existing;
          let cand = `grp-imp-${randomUUID().slice(0, 8)}`;
          while (allocatedGroupIds.has(cand) || cand === oldGroupId) {
            cand = `grp-imp-${randomUUID().slice(0, 8)}`;
          }
          allocatedGroupIds.add(cand);
          groupIdMap.set(oldGroupId, cand);
          return cand;
        };

        for (const tid of sourceTl.trackOrder) allocTrackId(tid);
        for (const tid of Object.keys(sourceTl.tracks)) allocTrackId(tid);
        for (const it of Object.values(sourceTl.items)) {
          allocTrackId(it.track);
          const rawTrackId = (it as unknown as Record<string, unknown>).trackId;
          if (typeof rawTrackId === 'string' && rawTrackId) allocTrackId(rawTrackId);
          allocItemId(it.id, it.kind);
          const rawGroupId = (it as unknown as Record<string, unknown>).groupId;
          if (typeof rawGroupId === 'string' && rawGroupId) allocGroupId(rawGroupId);
          if (it.multicamGroupId && !multicamGroupIdMap.has(it.multicamGroupId)) {
            multicamGroupIdMap.set(it.multicamGroupId, `mc-imp-${randomUUID().slice(0, 8)}`);
          }
        }
        if (Array.isArray(sourceTl.linkGroups)) {
          for (const g of sourceTl.linkGroups) {
            allocGroupId(g.id);
          }
        } else if (isRecord(sourceTl.linkGroups)) {
          for (const gKey of Object.keys(sourceTl.linkGroups)) {
            allocGroupId(gKey);
          }
        }
        if (Array.isArray(sourceTl.multicamGroups)) {
          for (const mg of sourceTl.multicamGroups) {
            if (mg?.id && !multicamGroupIdMap.has(mg.id)) {
              multicamGroupIdMap.set(mg.id, `mc-imp-${randomUUID().slice(0, 8)}`);
            }
          }
        }

        // Remap tracks & track-level audioRouting.duckByTrack + captions
        const newTrackOrder = sourceTl.trackOrder.map((tid) => trackIdMap.get(tid) ?? allocTrackId(tid));
        const newTracks: TimelineDoc['tracks'] = {};
        for (const [oldTid, cfg] of Object.entries(sourceTl.tracks)) {
          const newTid = trackIdMap.get(oldTid) ?? allocTrackId(oldTid);
          const clonedCfg = structuredClone(cfg);
          if (!clonedCfg.kind) {
            clonedCfg.kind = trackKindOf(sourceTl, oldTid);
          }
          if (clonedCfg.audioRouting?.duckByTrack && trackIdMap.has(clonedCfg.audioRouting.duckByTrack)) {
            clonedCfg.audioRouting = {
              ...clonedCfg.audioRouting,
              duckByTrack: trackIdMap.get(clonedCfg.audioRouting.duckByTrack)!,
            };
          }
          if (clonedCfg.captions) {
            clonedCfg.captions = remapCaptionsData(clonedCfg.captions, itemIdMap);
          }
          newTracks[newTid] = clonedCfg;
        }

        // Remap items
        const newItems: Record<string, TimelineItem> = {};
        for (const [oldItemId, rawItem] of Object.entries(sourceTl.items)) {
          const newItemId = itemIdMap.get(oldItemId) ?? allocItemId(oldItemId, rawItem.kind);
          const cloned = structuredClone(rawItem);
          cloned.id = newItemId;
          const rawItemRecord = cloned as unknown as Record<string, unknown>;
          const sourceTrackRef =
            typeof rawItemRecord.trackId === 'string' && rawItemRecord.trackId
              ? rawItemRecord.trackId
              : cloned.track;
          const newTrackId = trackIdMap.get(sourceTrackRef) ?? trackIdMap.get(cloned.track) ?? cloned.track;
          cloned.track = newTrackId;
          if (typeof rawItemRecord.trackId === 'string') {
            rawItemRecord.trackId = newTrackId;
          }
          if (typeof rawItemRecord.groupId === 'string' && groupIdMap.has(rawItemRecord.groupId)) {
            rawItemRecord.groupId = groupIdMap.get(rawItemRecord.groupId)!;
          }
          if (cloned.mainClipId && itemIdMap.has(cloned.mainClipId)) {
            cloned.mainClipId = itemIdMap.get(cloned.mainClipId)!;
          }
          if (cloned.duckByTrack && trackIdMap.has(cloned.duckByTrack)) {
            cloned.duckByTrack = trackIdMap.get(cloned.duckByTrack)!;
          }
          if (cloned.transform?.parentId && itemIdMap.has(cloned.transform.parentId)) {
            cloned.transform = {
              ...cloned.transform,
              parentId: itemIdMap.get(cloned.transform.parentId)!,
            };
          }
          if (cloned.multicamGroupId && multicamGroupIdMap.has(cloned.multicamGroupId)) {
            cloned.multicamGroupId = multicamGroupIdMap.get(cloned.multicamGroupId)!;
          }

          const srcAssetRef =
            (cloned.sourceAssetId && assetIdMap.has(cloned.sourceAssetId) ? cloned.sourceAssetId : undefined) ??
            (cloned.src ? srcPathToAssetId.get(normalizePathKey(cloned.src)) : undefined);
          if (srcAssetRef && assetIdMap.has(srcAssetRef)) {
            const mappedId = assetIdMap.get(srcAssetRef)!;
            if (doc.media[mappedId]) {
              cloned.sourceAssetId = mappedId;
              cloned.src = doc.media[mappedId]!.src;
            }
          }
          if (cloned.mask?.maskAssetId && assetIdMap.has(cloned.mask.maskAssetId)) {
            const mappedMaskAssetId = assetIdMap.get(cloned.mask.maskAssetId)!;
            cloned.mask.maskAssetId = mappedMaskAssetId;
            if (doc.media[mappedMaskAssetId]) {
              cloned.mask.maskSrc = doc.media[mappedMaskAssetId]!.src;
            }
          }
          if (cloned.kind === 'sequence' && cloned.timelineId && timelineIdMap.has(cloned.timelineId)) {
            cloned.timelineId = timelineIdMap.get(cloned.timelineId)!;
          }

          newItems[newItemId] = cloned;
        }

        // Remap transitions (new keys + new id + remapped trackId, outgoingItemId, incomingItemId)
        const newTransitions: TimelineDoc['transitions'] = {};
        const allocatedTrIds = new Set<string>();
        for (const tr of Object.values(sourceTl.transitions)) {
          const newOut = itemIdMap.get(tr.outgoingItemId);
          const newIn = itemIdMap.get(tr.incomingItemId);
          if (!newOut || !newIn || !newItems[newOut] || !newItems[newIn]) continue;
          let newTrId = `tr-imp-${randomUUID().slice(0, 8)}`;
          while (allocatedTrIds.has(newTrId)) {
            newTrId = `tr-imp-${randomUUID().slice(0, 8)}`;
          }
          allocatedTrIds.add(newTrId);
          newTransitions[newTrId] = {
            ...structuredClone(tr),
            id: newTrId,
            trackId: trackIdMap.get(tr.trackId) ?? tr.trackId,
            outgoingItemId: newOut,
            incomingItemId: newIn,
          };
        }

        // Remap linkGroups
        let newLinkGroups: TimelineDoc['linkGroups'];
        if (Array.isArray(sourceTl.linkGroups)) {
          newLinkGroups = sourceTl.linkGroups
            .map((g) => {
              const mappedItems = g.itemIds
                .map((id) => itemIdMap.get(id))
                .filter((id): id is string => Boolean(id && newItems[id]));
              if (mappedItems.length === 0) return null;
              const mappedAnchor =
                (itemIdMap.get(g.anchorItemId) && newItems[itemIdMap.get(g.anchorItemId)!]
                  ? itemIdMap.get(g.anchorItemId)!
                  : mappedItems[0]!);
              return {
                ...structuredClone(g),
                id: groupIdMap.get(g.id) ?? allocGroupId(g.id),
                itemIds: mappedItems,
                anchorItemId: mappedAnchor,
              };
            })
            .filter((g): g is NonNullable<typeof g> => g !== null);
        }

        // Remap foldGroups
        const newFoldGroups = Array.isArray(sourceTl.foldGroups)
          ? sourceTl.foldGroups.map((fg) => ({
              ...structuredClone(fg),
              id: `fold-imp-${randomUUID().slice(0, 8)}`,
              track: trackIdMap.get(fg.track) ?? fg.track,
              itemIds: fg.itemIds
                .map((id) => itemIdMap.get(id))
                .filter((id): id is string => Boolean(id && newItems[id])),
            }))
          : undefined;

        // Remap multicamGroups
        const newMulticamGroups = Array.isArray(sourceTl.multicamGroups)
          ? sourceTl.multicamGroups.map((mg) => ({
              ...structuredClone(mg),
              id: (mg?.id && multicamGroupIdMap.get(mg.id)) || `mc-imp-${randomUUID().slice(0, 8)}`,
              angles: Array.isArray(mg.angles)
                ? mg.angles.map((ang) => ({
                    ...structuredClone(ang),
                    itemId: itemIdMap.get(ang.itemId) ?? ang.itemId,
                    source: ang.source
                      ? {
                          ...structuredClone(ang.source),
                          id: itemIdMap.get(ang.source.id) ?? ang.source.id,
                          track: trackIdMap.get(ang.source.track) ?? ang.source.track,
                          ...(ang.source.sourceAssetId && assetIdMap.has(ang.source.sourceAssetId)
                            ? {
                                sourceAssetId: assetIdMap.get(ang.source.sourceAssetId)!,
                                src: doc.media[assetIdMap.get(ang.source.sourceAssetId)!]?.src ?? ang.source.src,
                              }
                            : {}),
                          ...(ang.source.multicamGroupId && multicamGroupIdMap.has(ang.source.multicamGroupId)
                            ? { multicamGroupId: multicamGroupIdMap.get(ang.source.multicamGroupId)! }
                            : {}),
                        }
                      : ang.source,
                  }))
                : [],
            }))
          : undefined;

        // Remap markers
        const newMarkers = sourceTl.markers.map((m) => ({
          ...structuredClone(m),
          id: `mk-imp-${randomUUID().slice(0, 8)}`,
          ...(m.scope === 'item' && m.itemId && itemIdMap.has(m.itemId)
            ? { itemId: itemIdMap.get(m.itemId)! }
            : {}),
        }));

        // Remap interaction track references
        const newInteraction = sourceTl.interaction ? structuredClone(sourceTl.interaction) : undefined;
        if (newInteraction) {
          if (newInteraction.mainTrackId && trackIdMap.has(newInteraction.mainTrackId)) {
            newInteraction.mainTrackId = trackIdMap.get(newInteraction.mainTrackId)!;
          }
          if (newInteraction.selectedTrackId && trackIdMap.has(newInteraction.selectedTrackId)) {
            newInteraction.selectedTrackId = trackIdMap.get(newInteraction.selectedTrackId)!;
          }
          if (newInteraction.defaultImportTracks) {
            for (const k of ['video', 'audio', 'caption'] as const) {
              const ref = newInteraction.defaultImportTracks[k];
              if (ref && trackIdMap.has(ref)) {
                newInteraction.defaultImportTracks[k] = trackIdMap.get(ref)!;
              }
            }
          }
        }

        const remappedTl: TimelineDoc = {
          ...structuredClone(sourceTl),
          id: newTlId,
          name:
            sourceTl.id === srcTl.id && typeof args.name === 'string' && args.name.trim()
              ? args.name.trim()
              : sourceTl.name,
          order: Object.keys(doc.timelines).length,
          trackOrder: newTrackOrder,
          tracks: newTracks,
          items: newItems,
          itemOrderByTrack: {},
          transitions: newTransitions,
          captions: remapCaptionsData(sourceTl.captions, itemIdMap),
          markers: newMarkers,
          ...(newInteraction ? { interaction: newInteraction } : {}),
          ...(newLinkGroups !== undefined ? { linkGroups: newLinkGroups } : {}),
          ...(newFoldGroups !== undefined ? { foldGroups: newFoldGroups } : {}),
          ...(newMulticamGroups !== undefined ? { multicamGroups: newMulticamGroups } : {}),
          selectedId:
            sourceTl.selectedId && itemIdMap.has(sourceTl.selectedId)
              ? itemIdMap.get(sourceTl.selectedId)!
              : null,
          selectedIds: Array.isArray(sourceTl.selectedIds)
            ? sourceTl.selectedIds
                .map((id) => itemIdMap.get(id))
                .filter((id): id is string => Boolean(id))
            : [],
        };

        doc.timelines[newTlId] = normalizeTimelineDoc(remappedTl);
        importedTimelineIds.push(newTlId);

        if (sourceTl.id === srcTl.id) {
          rootTrackIdMapObj = Object.fromEntries(trackIdMap);
          rootItemIdMapObj = Object.fromEntries(itemIdMap);
          rootGroupIdMapObj = Object.fromEntries(groupIdMap);
        }
      }

      const rootImportedTlId = timelineIdMap.get(srcTl.id)!;
      const rootImportedTl = doc.timelines[rootImportedTlId]!;

      let insertedItem: TimelineItem | undefined;
      if (activeForInsert && insertTrackId) {
        const dur = timelineDurationFrames(rootImportedTl);
        insertedItem = {
          id: `seq-${randomUUID().slice(0, 8)}`,
          track: insertTrackId,
          startFrame: trackAppendFrame(activeForInsert, insertTrackId),
          durationInFrames: dur,
          name: rootImportedTl.name,
          kind: 'sequence',
          timelineId: rootImportedTlId,
          srcInFrame: 0,
          sourceDurationInFrames: dur,
          playbackRate: 1,
        };
        activeForInsert.items[insertedItem.id] = insertedItem;
        doc.timelines[activeForInsert.id] = normalizeTimelineDoc(activeForInsert);
      }

      return {
        ok: true,
        importedTimelineId: rootImportedTlId,
        importedTimelineIds,
        insertedItem,
        importedAssetCount,
        deduplicatedAssetCount,
        assetIdMap: Object.fromEntries(assetIdMap),
        timelineIdMap: Object.fromEntries(timelineIdMap),
        trackIdMap: rootTrackIdMapObj,
        itemIdMap: rootItemIdMapObj,
        groupIdMap: rootGroupIdMapObj,
      };
    }
    default:
      throw new Error(`未知 manage_timelines action "${action}"。`);
  }
}

export function handleEditTrack(timeline: TimelineDoc, args: Record<string, unknown>): Record<string, unknown> {
  const rawAction = String(args.action ?? '').trim();
  const action = rawAction === 'add' ? 'create' : rawAction === 'rename' ? 'update' : rawAction;
  let payload: Record<string, unknown> = {};
  if (typeof args.json === 'string') {
    const parsed: unknown = JSON.parse(args.json);
    if (!isRecord(parsed)) {
      throw new Error('edit_track 参数 json 必须是 JSON 对象。');
    }
    payload = parsed;
  } else if (isRecord(args.json)) {
    payload = args.json;
  }

  switch (action) {
    case 'list': {
      return {
        ok: true,
        tracks: timeline.trackOrder.map((id, order) => {
          const kind = trackKindOf(timeline, id);
          return {
            id,
            alias: id,
            order,
            kind,
            type: kind,
            ...timeline.tracks[id],
            itemCount: Object.values(timeline.items).filter((it) => it.track === id).length,
          };
        }),
      };
    }
    case 'create': {
      const kind = (payload.trackType ?? payload.kind ?? args.trackType ?? args.kind ?? 'video') as TrackKind;
      const rawVisualRole = payload.visualRole ?? args.visualRole;
      const visualRole = rawVisualRole === 'text' || rawVisualRole === 'effect' ? rawVisualRole : undefined;
      const rawHeight = payload.heightPx ?? args.heightPx;
      const heightPx =
        typeof rawHeight === 'number' && Number.isFinite(rawHeight) && rawHeight > 0
          ? Math.max(20, Math.min(400, Math.round(rawHeight)))
          : undefined;
      const isMain = (payload.isMain ?? args.isMain) === true && kind === 'video';
      const count = Math.max(1, Math.min(20, Math.round(Number(payload.count ?? args.count ?? 1))));
      const prefix = kind === 'audio' ? 'A' : kind === 'caption' ? 'C' : 'V';
      const created: string[] = [];
      for (let i = 0; i < count; i += 1) {
        let num = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === kind).length + 1;
        while (timeline.tracks[`${prefix}${num}`]) num += 1;
        const id = `${prefix}${num}`;
        timeline.tracks[id] = {
          kind,
          name: String(payload.name ?? args.name ?? id),
          ...(kind === 'video' && visualRole ? { visualRole } : {}),
          ...(heightPx !== undefined ? { heightPx } : {}),
          ...(isMain ? { isMain: true } : {}),
          ...(payload.role === 'anchor' || payload.role === 'follower' ? { role: payload.role } : {}),
        };
        if (isMain) {
          for (const [otherId, cfg] of Object.entries(timeline.tracks)) {
            if (otherId !== id && cfg?.isMain) cfg.isMain = false;
          }
          timeline.interaction = { ...(timeline.interaction ?? {}), mainTrackId: id };
        }
        if (kind === 'video') {
          const firstVideoIdx = timeline.trackOrder.findIndex((tid) => trackKindOf(timeline, tid) === 'video');
          if (firstVideoIdx >= 0) {
            timeline.trackOrder.splice(firstVideoIdx, 0, id);
          } else {
            let lastCapIdx = -1;
            for (let idx = timeline.trackOrder.length - 1; idx >= 0; idx -= 1) {
              if (trackKindOf(timeline, timeline.trackOrder[idx]!) === 'caption') {
                lastCapIdx = idx;
                break;
              }
            }
            const firstAudioIdx = timeline.trackOrder.findIndex((tid) => trackKindOf(timeline, tid) === 'audio');
            if (lastCapIdx >= 0) timeline.trackOrder.splice(lastCapIdx + 1, 0, id);
            else if (firstAudioIdx >= 0) timeline.trackOrder.splice(firstAudioIdx, 0, id);
            else timeline.trackOrder.unshift(id);
          }
        } else if (kind === 'caption') {
          timeline.trackOrder.unshift(id);
        } else {
          timeline.trackOrder.push(id);
        }
        timeline.itemOrderByTrack[id] = [];
        created.push(id);
      }
      return { ok: true, created, trackOrder: timeline.trackOrder };
    }
    case 'update': {
      const tid = resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined);
      const mergedPatch: Record<string, unknown> = {
        ...payload,
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.hidden !== undefined ? { hidden: args.hidden } : {}),
        ...(args.muted !== undefined ? { muted: args.muted } : {}),
        ...(args.soloed !== undefined ? { soloed: args.soloed } : {}),
        ...(args.locked !== undefined ? { locked: args.locked } : {}),
        ...(args.visualRole !== undefined ? { visualRole: args.visualRole } : {}),
        ...(args.heightPx !== undefined ? { heightPx: args.heightPx } : {}),
        ...(args.isMain !== undefined ? { isMain: args.isMain } : {}),
        ...(args.role !== undefined ? { role: args.role } : {}),
        ...(args.audioRouting !== undefined ? { audioRouting: args.audioRouting } : {}),
      };
      const cfg = updateTrackConfig(timeline, tid, mergedPatch);
      return { ok: true, trackId: tid, config: cfg };
    }
    case 'delete': {
      const cascade = Boolean(args.cascade ?? payload.cascade);
      const ids = Array.isArray(args.trackIds)
        ? args.trackIds.map(String)
        : [resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined)];
      const deleted: string[] = [];
      for (const rawId of ids) {
        const tid = resolveTrackId(timeline, rawId);
        const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
        if (tid === mainTrackId || timeline.tracks[tid]?.isMain === true) {
          throw new Error('主视频轨（或最后一条视频轨）受保护，无法删除');
        }
        if (
          trackKindOf(timeline, tid) === 'video' &&
          timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'video').length <= 1
        ) {
          throw new Error('主视频轨（或最后一条视频轨）受保护，无法删除');
        }
        if (timeline.tracks[tid]?.locked === true) {
          throw new Error('轨道已锁定，请先解锁再删除');
        }
        const itemsOnTrack = Object.values(timeline.items).filter((it) => it.track === tid);
        const transitionsOnTrack = Object.values(timeline.transitions).filter((tr) => tr.trackId === tid);
        const captionWordsCount =
          trackKindOf(timeline, tid) === 'caption' ? (timeline.tracks[tid]?.captions?.words?.length ?? 0) : 0;
        if ((itemsOnTrack.length > 0 || transitionsOnTrack.length > 0 || captionWordsCount > 0) && !cascade) {
          throw new Error(`轨道 "${tid}" 上仍有片段，不能删除非空轨道。`);
        }
        if (cascade) {
          const removedItemIds = new Set(itemsOnTrack.map((it) => it.id));
          for (const it of itemsOnTrack) {
            delete timeline.items[it.id];
          }
          for (const [trId, tr] of Object.entries(timeline.transitions)) {
            if (
              tr.trackId === tid ||
              removedItemIds.has(tr.incomingItemId) ||
              removedItemIds.has(tr.outgoingItemId)
            ) {
              delete timeline.transitions[trId];
            }
          }
        }
        delete timeline.tracks[tid];
        delete timeline.itemOrderByTrack[tid];
        timeline.trackOrder = timeline.trackOrder.filter((x) => x !== tid);
        if (timeline.interaction?.selectedTrackId === tid) {
          delete timeline.interaction.selectedTrackId;
        }
        if (timeline.interaction?.defaultImportTracks) {
          for (const k of ['video', 'audio', 'caption'] as const) {
            if (timeline.interaction.defaultImportTracks[k] === tid) {
              delete timeline.interaction.defaultImportTracks[k];
            }
          }
        }
        deleted.push(tid);
      }
      return { ok: true, deleted };
    }
    case 'reorder': {
      const rawOrder = (args.trackOrder ?? payload.trackOrder) as unknown;
      if (Array.isArray(rawOrder) && rawOrder.length > 0) {
        const nextOrder = rawOrder.map(String);
        if (
          nextOrder.length !== timeline.trackOrder.length ||
          new Set(nextOrder).size !== timeline.trackOrder.length ||
          nextOrder.some((id) => !timeline.trackOrder.includes(id))
        ) {
          throw new Error('trackOrder 必须包含当前时间轴的全部轨道且不能重复。');
        }
        const sectionRank = (k: TrackKind) => (k === 'caption' ? 0 : k === 'video' ? 1 : 2);
        let maxRank = -1;
        for (const id of nextOrder) {
          const r = sectionRank(trackKindOf(timeline, id));
          if (r < maxRank) {
            throw new Error('轨道排序必须保持字幕区在视频区上方、视频区在音频区上方。');
          }
          maxRank = r;
        }
        timeline.trackOrder = nextOrder;
        return { ok: true, trackOrder: timeline.trackOrder };
      }

      const tid = resolveTrackId(
        timeline,
        typeof (args.trackId ?? payload.trackId) === 'string' ? String(args.trackId ?? payload.trackId) : undefined,
      );
      const kind = trackKindOf(timeline, tid);
      const captions = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'caption');
      const videos = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'video');
      const audios = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'audio');
      const section = kind === 'caption' ? captions : kind === 'audio' ? audios : videos;
      const curIdx = section.indexOf(tid);
      const dir = args.direction ?? payload.direction;
      const rawToIdx = args.toIndex ?? args.targetIndex ?? payload.toIndex ?? payload.targetIndex;

      let targetIdx = curIdx;
      if (dir === 'up') {
        targetIdx = Math.max(0, curIdx - 1);
      } else if (dir === 'down') {
        targetIdx = Math.min(section.length - 1, curIdx + 1);
      } else if (typeof rawToIdx === 'number' && Number.isFinite(rawToIdx)) {
        targetIdx = Math.max(0, Math.min(section.length - 1, Math.round(rawToIdx)));
      } else {
        throw new Error('reorder 需要提供 direction ("up" | "down")、toIndex 或 trackOrder。');
      }
      if (targetIdx !== curIdx) {
        section.splice(curIdx, 1);
        section.splice(targetIdx, 0, tid);
        timeline.trackOrder = [...captions, ...videos, ...audios];
      }
      return { ok: true, trackId: tid, trackOrder: timeline.trackOrder };
    }
    case 'set_default_import': {
      const tid = resolveTrackId(
        timeline,
        typeof (args.trackId ?? payload.trackId) === 'string' ? String(args.trackId ?? payload.trackId) : undefined,
      );
      const tKind = trackKindOf(timeline, tid);
      const defaultFor = String(args.defaultFor ?? payload.defaultFor ?? tKind) as TrackKind;
      if (defaultFor !== 'video' && defaultFor !== 'audio' && defaultFor !== 'caption') {
        throw new Error('defaultFor 必须是 video、audio 或 caption。');
      }
      if (tKind !== defaultFor) {
        throw new Error(`轨道 "${tid}" 类型 (${tKind}) 与默认导入类别 (${defaultFor}) 不匹配。`);
      }
      timeline.interaction = {
        ...(timeline.interaction ?? {}),
        defaultImportTracks: {
          ...(timeline.interaction?.defaultImportTracks ?? {}),
          [defaultFor]: tid,
        },
      };
      return { ok: true, defaultImportTracks: timeline.interaction.defaultImportTracks };
    }
    case 'select': {
      const rawTid = args.trackId ?? payload.trackId;
      if (rawTid === null || rawTid === '') {
        if (timeline.interaction) delete timeline.interaction.selectedTrackId;
        return { ok: true, selectedTrackId: null };
      }
      const tid = resolveTrackId(timeline, typeof rawTid === 'string' ? rawTid : undefined);
      timeline.interaction = {
        ...(timeline.interaction ?? {}),
        selectedTrackId: tid,
      };
      return { ok: true, selectedTrackId: tid };
    }
    case 'tighten': {
      const tid = resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined);
      assertTrackUnlocked(timeline, tid);
      const list = Object.values(timeline.items)
        .filter((it) => it.track === tid)
        .sort((a, b) => a.startFrame - b.startFrame);
      let cursor = 0;
      for (const it of list) {
        it.startFrame = cursor;
        cursor += it.durationInFrames;
      }
      syncTimelineInPlace(timeline);
      return { ok: true, trackId: tid, itemCount: list.length, totalFrames: cursor };
    }
    case 'reorder_items': {
      const tid = resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined);
      assertTrackUnlocked(timeline, tid);
      const rawOrder = (payload.itemIds ?? payload.orderedIds) as unknown;
      if (!Array.isArray(rawOrder) || !rawOrder.length) {
        throw new Error('reorder_items 需要 json.itemIds 数组。');
      }
      const items: TimelineItem[] = [];
      const seenIds = new Set<string>();
      for (const rawId of rawOrder) {
        const it = resolveItemByIdOrPrefix(timeline, String(rawId));
        if (seenIds.has(it.id)) continue;
        seenIds.add(it.id);
        assertTrackUnlocked(timeline, it.track);
        assertTrackKindCompatible(timeline, tid, it.kind);
        items.push(it);
      }
      let cursor = Math.min(...items.map((it) => it.startFrame));
      for (const it of items) {
        it.track = tid;
        it.startFrame = cursor;
        cursor += it.durationInFrames;
      }
      syncTimelineInPlace(timeline);
      return { ok: true, trackId: tid, orderedIds: items.map((i) => i.id) };
    }
    default:
      throw new Error(`未知 edit_track action "${rawAction}"。`);
  }
}
