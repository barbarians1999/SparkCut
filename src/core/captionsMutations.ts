// Pure browser-safe caption mutation helpers shared by renderer optimistic edits and main-process commits.
// Zero Node imports.

import { CAPTION_MOTION_OPTIONS, CAPTION_STYLES } from './catalogs';
import { DEFAULT_CAPTIONS_DATA, timelineDurationFrames, trackKindOf } from './schema';
import { parseSrt } from './srt';
import type {
  CaptionAnchor,
  CaptionLayout,
  CaptionMotionPreset,
  CaptionsData,
  CaptionSourceEntry,
  CaptionStyleOverride,
  CaptionTemplate,
  TimelineDoc,
  TrackKind,
  TranscriptWord,
} from './types';

function generateCueId(): string {
  const rand = globalThis.crypto?.randomUUID?.();
  if (rand) return `cue-${rand.slice(0, 8)}`;
  return `cue-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function sanitizeTranscriptWords(raw: unknown): TranscriptWord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TranscriptWord[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.text !== 'string') continue;
    const start = Number(entry.start);
    const end = Number(entry.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const clampedStart = Math.max(0, start);
    const clampedEnd = Math.max(clampedStart, end);
    out.push({
      ...(typeof entry.id === 'string' && entry.id.trim() ? { id: entry.id.trim() } : {}),
      text: entry.text,
      start: clampedStart,
      end: clampedEnd,
      ...(entry.speaker !== undefined
        ? { speaker: typeof entry.speaker === 'string' ? entry.speaker : null }
        : {}),
      ...(typeof entry.deleted === 'boolean' ? { deleted: entry.deleted } : {}),
    });
  }
  return out;
}

export function roundSeconds(frames: number, fps: number): number {
  const safeFps = fps > 0 ? fps : 30;
  return Math.round((frames / safeFps) * 1000) / 1000;
}

export function resolveTrackId(
  timeline: TimelineDoc,
  trackRef: string | undefined,
  preferredKind?: TrackKind,
): string {
  if (trackRef === undefined) {
    const defaultTid = preferredKind ? timeline.interaction?.defaultImportTracks?.[preferredKind] : undefined;
    if (
      defaultTid &&
      timeline.tracks[defaultTid] &&
      timeline.trackOrder.includes(defaultTid) &&
      trackKindOf(timeline, defaultTid) === preferredKind
    ) {
      return defaultTid;
    }
    if (preferredKind === 'audio') {
      const a = timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'audio');
      if (!a) {
        throw new Error(`Track not found: 找不到可用的音频轨道（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
      }
      return a;
    }
    if (preferredKind === 'caption') {
      const c = timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'caption');
      if (!c) {
        throw new Error(`Track not found: 找不到可用的字幕轨道（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
      }
      return c;
    }
    const mainId = timeline.interaction?.mainTrackId;
    const v1 =
      (mainId &&
      timeline.tracks[mainId] &&
      timeline.trackOrder.includes(mainId) &&
      trackKindOf(timeline, mainId) === 'video'
        ? mainId
        : undefined) ??
      (timeline.trackOrder.includes('V1') && timeline.tracks['V1'] ? 'V1' : undefined) ??
      timeline.trackOrder.find((id) => trackKindOf(timeline, id) === 'video');
    if (!v1) {
      throw new Error(`Track not found: 找不到可用的视频轨道（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
    }
    return v1;
  }
  const raw = trackRef.trim();
  if (!raw) {
    throw new Error(`Track not found: 轨道标识不能为空（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
  }
  if (timeline.tracks[raw] && timeline.trackOrder.includes(raw)) return raw;
  const upper = raw.toUpperCase();
  if (timeline.tracks[upper] && timeline.trackOrder.includes(upper)) return upper;

  // Alias V1/V2 bottom-up or An/Cn top-down ONLY when tracks of that kind do not use canonical Vn/An/Cn IDs
  const match = /^([VAC])(\d+)$/i.exec(upper);
  if (match) {
    const prefix = match[1]!;
    const idx = Number(match[2]!);
    const kind: TrackKind = prefix === 'A' ? 'audio' : prefix === 'C' ? 'caption' : 'video';
    const matching = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === kind);
    const usesCanonicalIds = matching.some((id) => new RegExp(`^${prefix}\\d+$`, 'i').test(id));
    if (!usesCanonicalIds) {
      if (kind === 'video') {
        const bottomUp = [...matching].reverse();
        if (idx >= 1 && idx <= bottomUp.length) return bottomUp[idx - 1]!;
      } else {
        if (idx >= 1 && idx <= matching.length) return matching[idx - 1]!;
      }
    }
  }

  for (const [id, cfg] of Object.entries(timeline.tracks)) {
    if (timeline.trackOrder.includes(id) && cfg.name && cfg.name.toLowerCase() === raw.toLowerCase()) {
      return id;
    }
  }
  throw new Error(`Track not found: 找不到轨道 "${trackRef}"（可用轨道: ${timeline.trackOrder.join(', ')}）。`);
}

function parseCaptionsPayload(args: Record<string, unknown>): Record<string, unknown> {
  if (typeof args.json === 'string') {
    const parsed: unknown = JSON.parse(args.json);
    if (!isRecord(parsed)) {
      throw new Error('edit_captions 参数 json 必须是 JSON 对象。');
    }
    return parsed;
  }
  if (isRecord(args.json)) {
    return args.json;
  }
  return {};
}

export function applyCaptionsAction(
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): { timeline: TimelineDoc; result: Record<string, unknown> } {
  const action = String(args.action ?? '').trim();
  const payload = parseCaptionsPayload(args);

  const capTrackRef = (args.captionTrackId ?? args.captionsItemId) as string | undefined;
  const capTrackId = resolveTrackId(timeline, capTrackRef, 'caption');
  const shouldMirrorLegacyCaptions = capTrackId === 'C1' || !timeline.tracks['C1'];

  const isReadOnlyCaptionAction =
    action === 'source_list' ||
    (action === 'template' && !args.templatePreset && !args.preset) ||
    (action === 'track' && args.list === true);
  if (!isReadOnlyCaptionAction && timeline.tracks[capTrackId]?.locked === true) {
    throw new Error('该轨道已锁定，无法修改或放置片段');
  }

  const ensureTrack = (tl: TimelineDoc, tid: string) => {
    if (!tl.tracks[tid] || !tl.trackOrder.includes(tid)) {
      throw new Error(`Track not found: 找不到字幕轨道 "${tid}"。`);
    }
    if (!tl.tracks[tid]!.captions) {
      tl.tracks[tid]!.captions =
        tid === 'C1' && tl.captions ? structuredClone(tl.captions) : { ...DEFAULT_CAPTIONS_DATA };
    }
    return tl.tracks[tid]!.captions!;
  };

  if (action === 'hide_overlay') {
    timeline.captionsHidden = true;
    return { timeline, result: { ok: true, captionsHidden: true } };
  }
  if (action === 'show_overlay') {
    timeline.captionsHidden = false;
    return { timeline, result: { ok: true, captionsHidden: false } };
  }
  if (action === 'template' && !args.templatePreset && !args.preset) {
    return {
      timeline,
      result: {
        ok: true,
        templates: CAPTION_STYLES.map((s) => ({ id: s.id, label: s.label, labelZh: s.labelZh, hint: s.hint })),
      },
    };
  }

  const caps = ensureTrack(timeline, capTrackId);
  const rawPacing = payload.pacing ?? args.pacing;
  const requestedPacing: 'word' | 'phrase' | undefined =
    rawPacing === 'word' || rawPacing === 'phrase' ? rawPacing : undefined;
  const rawMaxLines = payload.maxLines ?? args.maxLines;
  const requestedMaxLines =
    typeof rawMaxLines === 'number' && Number.isFinite(rawMaxLines) && rawMaxLines >= 1
      ? Math.round(rawMaxLines)
      : undefined;
  const applyCommonCaptionPolicy = (targetCaps: CaptionsData): void => {
    if (requestedPacing) {
      targetCaps.pacing = requestedPacing;
    }
    if (requestedMaxLines !== undefined) {
      targetCaps.styleOverride = {
        ...(targetCaps.styleOverride ?? {}),
        maxLines: requestedMaxLines,
      };
    }
  };

  switch (action) {
    case 'enable': {
      caps.enabled = true;
      const preset = (args.preset ?? args.templatePreset) as string | undefined;
      if (preset && preset !== 'auto' && CAPTION_STYLES.some((s) => s.id === preset)) {
        caps.template = preset as CaptionTemplate;
      }
      if (!caps.sourceMode && !caps.sourceItemId && !caps.words?.length) {
        caps.sourceMode = 'timeline';
      }
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captionTrackId: capTrackId, captions: caps } };
    }
    case 'disable': {
      caps.enabled = false;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captionTrackId: capTrackId, enabled: false } };
    }
    case 'template': {
      const preset = String(args.templatePreset ?? args.preset ?? '').trim();
      if (!CAPTION_STYLES.some((s) => s.id === preset)) {
        throw new Error(`未知字幕模板 "${preset}"。`);
      }
      caps.template = preset as CaptionTemplate;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, template: caps.template, pacing: caps.pacing } };
    }
    case 'animation': {
      const motion = String(args.motionPreset ?? payload.motionPreset ?? 'none') as CaptionMotionPreset;
      if (!CAPTION_MOTION_OPTIONS.some((m) => m.id === motion)) {
        throw new Error(`未知字幕动效 "${motion}"。`);
      }
      caps.motionPreset = motion;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, motionPreset: motion, pacing: caps.pacing } };
    }
    case 'style': {
      const override: CaptionStyleOverride = { ...(caps.styleOverride ?? {}) };
      const mapFields: Array<[string, keyof CaptionStyleOverride]> = [
        ['font', 'fontFamily'],
        ['fontFamily', 'fontFamily'],
        ['fontAssetId', 'fontAssetId'],
        ['color', 'color'],
        ['weight', 'fontWeight'],
        ['fontWeight', 'fontWeight'],
        ['fontStyle', 'fontStyle'],
        ['textAlign', 'textAlign'],
        ['align', 'textAlign'],
        ['underline', 'underline'],
        ['strike', 'strike'],
        ['letterSpacing', 'letterSpacing'],
        ['lineHeight', 'lineHeight'],
        ['strokeColor', 'strokeColor'],
        ['strokeWidth', 'strokeWidth'],
        ['strokeOpacity', 'strokeOpacity'],
        ['highlightColor', 'highlightColor'],
        ['highlightBackground', 'highlightBackground'],
        ['background', 'background'],
        ['backgroundColor', 'background'],
        ['backgroundOpacity', 'backgroundOpacity'],
        ['borderRadius', 'boxBorderRadius'],
        ['boxBorderRadius', 'boxBorderRadius'],
        ['textTransform', 'textTransform'],
        ['displayMode', 'displayMode'],
        ['wordsPerPage', 'wordsPerPage'],
        ['maxLines', 'maxLines'],
        ['wholeLine', 'wholeLine'],
      ];
      for (const [srcK, dstK] of mapFields) {
        if (payload[srcK] !== undefined) {
          (override as Record<string, unknown>)[dstK] = payload[srcK];
        }
      }
      if (override.fontWeight !== undefined) {
        const rawWeight = override.fontWeight as unknown;
        let resolvedWeight: number | null = null;
        if (typeof rawWeight === 'number' && Number.isFinite(rawWeight)) {
          resolvedWeight = Math.max(100, Math.min(900, Math.round(rawWeight)));
        } else if (typeof rawWeight === 'string') {
          const wLower = rawWeight.trim().toLowerCase();
          if (wLower === 'normal' || wLower === 'regular') resolvedWeight = 400;
          else if (wLower === 'bold' || wLower === 'bolder') resolvedWeight = 700;
          else if (wLower === 'lighter') resolvedWeight = 300;
          else if (wLower) {
            const parsed = Number(wLower);
            if (Number.isFinite(parsed)) {
              resolvedWeight = Math.max(100, Math.min(900, Math.round(parsed)));
            }
          }
        }
        if (resolvedWeight !== null) {
          override.fontWeight = resolvedWeight;
        } else {
          delete override.fontWeight;
        }
      }
      const rawSize = payload.sizePx ?? payload.fontSize ?? payload.fontSizeRatio;
      if (typeof rawSize === 'number' && Number.isFinite(rawSize)) {
        override.fontSize = rawSize > 2 ? rawSize / Math.max(1, timeline.height) : rawSize;
      }
      caps.styleOverride = override;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, styleOverride: caps.styleOverride, pacing: caps.pacing } };
    }
    case 'layout': {
      const layout: CaptionLayout = { ...(caps.layout ?? {}) };
      if (typeof payload.preset === 'string') layout.anchor = payload.preset as CaptionLayout['anchor'];
      if (typeof payload.anchor === 'string') layout.anchor = payload.anchor as CaptionLayout['anchor'];
      for (const k of ['offsetXRatio', 'offsetYRatio', 'widthRatio', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity'] as const) {
        if (typeof payload[k] === 'number') layout[k] = payload[k] as number;
      }
      if (isRecord(payload.transforms)) {
        for (const k of ['scale', 'scaleX', 'scaleY', 'rotation', 'opacity'] as const) {
          if (typeof payload.transforms[k] === 'number') layout[k] = payload.transforms[k] as number;
        }
      }
      caps.layout = layout;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, layout, pacing: caps.pacing } };
    }
    case 'positions': {
      const patchEntryPosition = (
        entry: CaptionSourceEntry,
        src: Record<string, unknown>,
      ): CaptionSourceEntry => {
        const next: CaptionSourceEntry = { ...entry };
        const rawAnchor = src.anchor ?? src.preset;
        if (typeof rawAnchor === 'string' && rawAnchor.trim()) {
          next.anchor = rawAnchor.trim() as CaptionAnchor;
        }
        for (const k of [
          'offsetXRatio',
          'offsetYRatio',
          'widthRatio',
          'heightRatio',
          'scale',
          'rotation',
          'opacity',
        ] as const) {
          if (typeof src[k] === 'number' && Number.isFinite(src[k])) {
            next[k] = src[k] as number;
          }
        }
        if (typeof src.slotId === 'string') {
          next.slotId = src.slotId.trim() || undefined;
        } else if (src.slotId === null) {
          delete next.slotId;
        }
        return next;
      };

      const singleSourceId =
        typeof (payload.sourceId ?? args.sourceId) === 'string'
          ? String(payload.sourceId ?? args.sourceId).trim()
          : '';
      const entryUpdates = Array.isArray(payload.positions)
        ? payload.positions
        : Array.isArray(payload.entries)
          ? payload.entries
          : singleSourceId
            ? [payload]
            : [];

      const updatedSourceIds: string[] = [];
      if (entryUpdates.length > 0 && Array.isArray(caps.sourceEntries)) {
        const nextEntries = [...caps.sourceEntries];
        for (const rawUpd of entryUpdates) {
          if (!isRecord(rawUpd)) continue;
          const targetId = String(
            rawUpd.sourceId ?? rawUpd.id ?? rawUpd.itemId ?? singleSourceId,
          ).trim();
          if (!targetId) continue;
          for (let i = 0; i < nextEntries.length; i += 1) {
            const ent = nextEntries[i]!;
            if (ent.id === targetId || ent.itemId === targetId) {
              nextEntries[i] = patchEntryPosition(ent, rawUpd);
              updatedSourceIds.push(ent.id);
            }
          }
        }
        caps.sourceEntries = nextEntries;
      }

      const hasTopLevelLayoutField =
        typeof payload.preset === 'string' ||
        typeof payload.anchor === 'string' ||
        isRecord(payload.transforms) ||
        ['offsetXRatio', 'offsetYRatio', 'widthRatio', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity'].some(
          (k) => typeof payload[k] === 'number',
        );
      if (hasTopLevelLayoutField && !singleSourceId) {
        const layout: CaptionLayout = { ...(caps.layout ?? {}) };
        if (typeof payload.preset === 'string') layout.anchor = payload.preset as CaptionLayout['anchor'];
        if (typeof payload.anchor === 'string') layout.anchor = payload.anchor as CaptionLayout['anchor'];
        for (const k of ['offsetXRatio', 'offsetYRatio', 'widthRatio', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity'] as const) {
          if (typeof payload[k] === 'number' && Number.isFinite(payload[k])) layout[k] = payload[k] as number;
        }
        if (isRecord(payload.transforms)) {
          for (const k of ['scale', 'scaleX', 'scaleY', 'rotation', 'opacity'] as const) {
            if (typeof payload.transforms[k] === 'number' && Number.isFinite(payload.transforms[k])) {
              layout[k] = payload.transforms[k] as number;
            }
          }
        }
        caps.layout = layout;
      }

      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: {
          ok: true,
          captionTrackId: capTrackId,
          layout: caps.layout,
          sourceEntries: caps.sourceEntries ?? [],
          updatedSourceIds,
          pacing: caps.pacing,
        },
      };
    }
    case 'layout_policy': {
      const rawMode = payload.mode ?? args.mode;
      const rawPolicy = isRecord(payload.layoutPolicy) ? payload.layoutPolicy : payload;
      if (rawMode === null) {
        caps.layoutPolicy = null;
      } else if (rawPolicy.mode === 'single-lane' || rawPolicy.mode === 'auto-stack') {
        const maxVisible =
          typeof rawPolicy.maxVisibleSources === 'number' &&
          Number.isFinite(rawPolicy.maxVisibleSources) &&
          rawPolicy.maxVisibleSources >= 1
            ? Math.round(rawPolicy.maxVisibleSources)
            : undefined;
        caps.layoutPolicy = {
          mode: rawPolicy.mode,
          ...(maxVisible !== undefined ? { maxVisibleSources: maxVisible } : {}),
        };
      } else if (rawPolicy.mode === 'manual-slots' && Array.isArray(rawPolicy.slots)) {
        caps.layoutPolicy = {
          mode: 'manual-slots',
          slots: rawPolicy.slots as NonNullable<Extract<CaptionsData['layoutPolicy'], { mode: 'manual-slots' }>>['slots'],
        };
      }
      const override: CaptionStyleOverride = { ...(caps.styleOverride ?? {}) };
      if (typeof payload.wordsPerPage === 'number' && Number.isFinite(payload.wordsPerPage) && payload.wordsPerPage >= 1) {
        override.wordsPerPage = Math.round(payload.wordsPerPage);
      }
      if (typeof payload.wholeLine === 'boolean') {
        override.wholeLine = payload.wholeLine;
      }
      if (Object.keys(override).length > 0) {
        caps.styleOverride = override;
      }
      applyCommonCaptionPolicy(caps);
      const sourceId = typeof (payload.sourceId ?? args.sourceId) === 'string'
        ? String(payload.sourceId ?? args.sourceId).trim()
        : '';
      if (sourceId && requestedMaxLines !== undefined) {
        caps.perSource = {
          ...(caps.perSource ?? {}),
          [sourceId]: {
            ...(caps.perSource?.[sourceId] ?? {}),
            maxLines: requestedMaxLines,
          },
        };
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: {
          ok: true,
          layoutPolicy: caps.layoutPolicy ?? null,
          pacing: caps.pacing,
          styleOverride: caps.styleOverride,
        },
      };
    }
    case 'cue_add': {
      caps.enabled = true;
      const hadNoWords = (caps.words?.length ?? 0) === 0;
      const list = Array.isArray(payload.cues) ? payload.cues : [payload];
      const words = [...(caps.words ?? [])];
      const added: TranscriptWord[] = [];
      for (const entry of list) {
        if (!isRecord(entry) || typeof entry.text !== 'string') continue;
        const start = Math.max(0, Math.round(Number(entry.startMs ?? 0)));
        const end = Math.max(start + 100, Math.round(Number(entry.endMs ?? start + 2000)));
        const assignedId =
          typeof entry.id === 'string' && entry.id.trim().length > 0
            ? entry.id.trim()
            : generateCueId();
        const cue: TranscriptWord = {
          id: assignedId,
          text: entry.text,
          start,
          end,
        };
        words.push(cue);
        added.push(cue);
      }
      words.sort((a, b) => a.start - b.start || a.end - b.end);
      caps.words = words;
      if (requestedPacing) {
        caps.pacing = requestedPacing;
      } else if (hadNoWords && caps.pacing === 'phrase') {
        caps.pacing = 'word';
      }
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: { ok: true, captionTrackId: capTrackId, addedCount: added.length, totalCues: words.length, pacing: caps.pacing, added },
      };
    }
    case 'cue_update': {
      const updates = Array.isArray(payload.cues) ? payload.cues : [{ ...args, ...payload }];
      const words = [...(caps.words ?? [])];
      const minDurMs = Math.max(40, Math.round((2 / Math.max(1, timeline.fps)) * 1000));
      let updatedCount = 0;
      for (const upd of updates) {
        if (!isRecord(upd)) continue;
        let idx = typeof upd.cueId === 'string' ? words.findIndex((w) => w.id === upd.cueId) : -1;
        if (idx < 0 && typeof upd.index === 'number') {
          idx = upd.index;
        }
        if (!Number.isInteger(idx) || idx < 0 || idx >= words.length) continue;
        const cur = words[idx]!;
        const rawStart = upd.startMs ?? upd.start;
        const rawEnd = upd.endMs ?? upd.end;
        const hasStart = typeof rawStart === 'number' && Number.isFinite(rawStart);
        const hasEnd = typeof rawEnd === 'number' && Number.isFinite(rawEnd);
        const nextStart = hasStart ? Math.max(0, Math.round(rawStart)) : cur.start;
        const nextEnd = hasEnd
          ? Math.max(nextStart + minDurMs, Math.round(rawEnd))
          : hasStart
            ? Math.max(nextStart + minDurMs, cur.end)
            : cur.end;
        words[idx] = {
          ...cur,
          ...(typeof upd.text === 'string' ? { text: upd.text } : {}),
          ...(hasStart || hasEnd ? { start: nextStart, end: nextEnd } : {}),
        };
        updatedCount += 1;
      }
      words.sort((a, b) => a.start - b.start || a.end - b.end);
      caps.words = words;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: {
          ok: true,
          captionTrackId: capTrackId,
          updatedCount,
          totalCues: words.length,
          ...(updatedCount === 0
            ? {
                warning: '未命中任何字幕块，请检查 cueId 或 index 是否有效。',
                message: '未命中任何字幕块，请检查 cueId 或 index 是否有效。',
              }
            : {}),
        },
      };
    }
    case 'cue_timing': {
      const updates = Array.isArray(payload.cues) ? payload.cues : [{ ...args, ...payload }];
      const words = [...(caps.words ?? [])];
      const minDurMs = Math.max(40, Math.round((2 / Math.max(1, timeline.fps)) * 1000));
      let updatedCount = 0;
      for (const upd of updates) {
        if (!isRecord(upd)) continue;
        const cueId = typeof upd.cueId === 'string' ? upd.cueId : undefined;
        const index = typeof upd.index === 'number' ? upd.index : -1;
        const idx = cueId ? words.findIndex((w) => w.id === cueId) : index;
        if (idx < 0 || idx >= words.length) continue;
        const cur = words[idx]!;
        const rawStart = upd.startMs ?? upd.start;
        const rawEnd = upd.endMs ?? upd.end;
        const nextStart = typeof rawStart === 'number' && Number.isFinite(rawStart) ? Math.max(0, Math.round(rawStart)) : cur.start;
        const nextEnd =
          typeof rawEnd === 'number' && Number.isFinite(rawEnd)
            ? Math.max(nextStart + minDurMs, Math.round(rawEnd))
            : Math.max(nextStart + minDurMs, cur.end);
        words[idx] = { ...cur, start: nextStart, end: nextEnd };
        updatedCount += 1;
      }
      words.sort((a, b) => a.start - b.start || a.end - b.end);
      caps.words = words;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captionTrackId: capTrackId, updatedCount, totalCues: words.length, cues: words } };
    }
    case 'cue_split': {
      const words = [...(caps.words ?? [])];
      const cueId = typeof (payload.cueId ?? args.cueId) === 'string' ? String(payload.cueId ?? args.cueId) : undefined;
      const index = typeof (payload.index ?? args.index) === 'number' ? Number(payload.index ?? args.index) : -1;
      const idx = cueId ? words.findIndex((w) => w.id === cueId) : index;
      if (idx < 0 || idx >= words.length) {
        throw new Error('找不到要切分的字幕块。');
      }
      const cur = words[idx]!;
      const minHalfMs = Math.max(20, Math.round((1 / Math.max(1, timeline.fps)) * 1000));
      if (cur.end - cur.start < minHalfMs * 2) {
        throw new Error('字幕块时长太短，无法切分。');
      }
      const rawSplitMs = payload.splitMs ?? args.splitMs;
      const splitMs =
        typeof rawSplitMs === 'number' && Number.isFinite(rawSplitMs)
          ? Math.max(cur.start + minHalfMs, Math.min(cur.end - minHalfMs, Math.round(rawSplitMs)))
          : Math.round((cur.start + cur.end) / 2);

      const rawLeftText = payload.leftText ?? args.leftText;
      const rawRightText = payload.rightText ?? args.rightText;
      const explicitLeft = typeof rawLeftText === 'string' ? rawLeftText.trim() : '';
      const explicitRight = typeof rawRightText === 'string' ? rawRightText.trim() : '';

      let leftText = cur.text;
      let rightText = cur.text;
      if (explicitLeft && explicitRight) {
        leftText = explicitLeft;
        rightText = explicitRight;
      } else if (cur.text.length >= 2) {
        const rawCharIdx = payload.splitCharIndex ?? args.splitCharIndex;
        const ratio = (splitMs - cur.start) / Math.max(1, cur.end - cur.start);
        const charIdx =
          typeof rawCharIdx === 'number' && Number.isFinite(rawCharIdx)
            ? Math.max(1, Math.min(cur.text.length - 1, Math.round(rawCharIdx)))
            : Math.max(1, Math.min(cur.text.length - 1, Math.round(cur.text.length * ratio)));
        leftText = cur.text.slice(0, charIdx).trim() || cur.text;
        rightText = cur.text.slice(charIdx).trim() || cur.text;
      }

      const rawRightCueId = payload.rightCueId ?? args.rightCueId;
      const rightCueId =
        typeof rawRightCueId === 'string' && rawRightCueId.trim().length > 0
          ? rawRightCueId.trim()
          : generateCueId();

      const leftCue: TranscriptWord = { ...cur, text: leftText, end: splitMs };
      const rightCue: TranscriptWord = {
        ...cur,
        id: rightCueId,
        text: rightText,
        start: splitMs,
        end: cur.end,
      };
      words.splice(idx, 1, leftCue, rightCue);
      caps.words = words;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: { ok: true, captionTrackId: capTrackId, leftCue, rightCue, totalCues: words.length },
      };
    }
    case 'cue_merge': {
      const words = [...(caps.words ?? [])];
      const rawIds = Array.isArray(payload.cueIds)
        ? payload.cueIds.map(String)
        : Array.isArray(args.cueIds)
          ? args.cueIds.map(String)
          : null;
      let indices: number[] = [];
      if (rawIds && rawIds.length > 0) {
        const idSet = new Set(rawIds);
        indices = words
          .map((w, i) => (w.id && idSet.has(w.id) ? i : -1))
          .filter((i) => i >= 0);
      } else {
        const cueId = typeof (payload.cueId ?? args.cueId) === 'string' ? String(payload.cueId ?? args.cueId) : undefined;
        const baseIdx = cueId
          ? words.findIndex((w) => w.id === cueId)
          : typeof (payload.index ?? args.index) === 'number'
            ? Number(payload.index ?? args.index)
            : -1;
        if (baseIdx >= 0 && baseIdx + 1 < words.length) {
          indices = [baseIdx, baseIdx + 1];
        }
      }
      indices = [...new Set(indices)].sort((a, b) => a - b);
      if (indices.length < 2) {
        throw new Error('至少需要两条字幕块才能合并。');
      }
      const selected = indices.map((i) => words[i]!);
      const rawMergedText = payload.mergedText ?? args.mergedText;
      let mergedText =
        typeof rawMergedText === 'string' && rawMergedText.trim().length > 0
          ? rawMergedText.trim()
          : '';
      if (!mergedText) {
        for (const part of selected) {
          const t = part.text.trim();
          if (!t) continue;
          if (!mergedText) {
            mergedText = t;
          } else if (
            /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]$/.test(mergedText) ||
            /^[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(t)
          ) {
            mergedText += t;
          } else {
            mergedText += ` ${t}`;
          }
        }
      }
      const rawMergedCueId = payload.mergedCueId ?? args.mergedCueId;
      const fallbackMergedId =
        typeof rawMergedCueId === 'string' && rawMergedCueId.trim().length > 0
          ? rawMergedCueId.trim()
          : generateCueId();
      const mergedCue: TranscriptWord = {
        ...selected[0]!,
        id: selected[0]!.id ?? fallbackMergedId,
        text: mergedText,
        start: Math.min(...selected.map((c) => c.start)),
        end: Math.max(...selected.map((c) => c.end)),
      };
      const dropSet = new Set(indices);
      const nextWords: TranscriptWord[] = [];
      for (let i = 0; i < words.length; i += 1) {
        if (i === indices[0]) {
          nextWords.push(mergedCue);
        } else if (!dropSet.has(i)) {
          nextWords.push(words[i]!);
        }
      }
      nextWords.sort((a, b) => a.start - b.start || a.end - b.end);
      caps.words = nextWords;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: { ok: true, captionTrackId: capTrackId, mergedCue, totalCues: nextWords.length },
      };
    }
    case 'cue_remove': {
      let words = [...(caps.words ?? [])];
      if (payload.clearAll === true) {
        words = [];
      } else if (Array.isArray(payload.cueIds)) {
        const drop = new Set(payload.cueIds.map(String));
        words = words.filter((w) => !w.id || !drop.has(w.id));
      } else if (typeof payload.cueId === 'string') {
        const beforeLen = words.length;
        words = words.filter((w) => w.id !== payload.cueId);
        if (
          words.length === beforeLen &&
          typeof payload.index === 'number' &&
          payload.index >= 0 &&
          payload.index < words.length
        ) {
          words.splice(payload.index, 1);
        }
      } else if (typeof payload.index === 'number' && payload.index >= 0 && payload.index < words.length) {
        words.splice(payload.index, 1);
      }
      caps.words = words;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captionTrackId: capTrackId, remainingCues: words.length } };
    }
    case 'import_srt': {
      const srtText = String(payload.srt ?? payload.content ?? args.srtContent ?? args.srt ?? args.content ?? '');
      const assignedIds = Array.isArray(payload.assignedCueIds)
        ? payload.assignedCueIds
        : null;
      const cues = parseSrt(srtText).map((c, idx) => {
        const preId =
          assignedIds && typeof assignedIds[idx] === 'string' && assignedIds[idx].trim().length > 0
            ? (assignedIds[idx] as string).trim()
            : generateCueId();
        return { ...c, id: preId };
      });
      const mode = String(payload.mode ?? (payload.createTrack ? 'create_track' : 'replace'));
      const srtPacing: 'word' | 'phrase' = requestedPacing === 'phrase' ? 'phrase' : 'word';
      let targetTrack = capTrackId;
      if (mode === 'create_track') {
        let num = timeline.trackOrder.filter((id) => trackKindOf(timeline, id) === 'caption').length + 1;
        while (timeline.tracks[`C${num}`]) num += 1;
        targetTrack = `C${num}`;
        timeline.trackOrder.unshift(targetTrack);
        timeline.itemOrderByTrack[targetTrack] = [];
        const newCaps: CaptionsData = { ...DEFAULT_CAPTIONS_DATA, enabled: true, pacing: srtPacing, words: cues };
        if (requestedMaxLines !== undefined) {
          newCaps.styleOverride = { maxLines: requestedMaxLines };
        }
        timeline.tracks[targetTrack] = {
          kind: 'caption',
          name: String(payload.name ?? targetTrack),
          captions: newCaps,
        };
      } else {
        const targetCaps = ensureTrack(timeline, targetTrack);
        targetCaps.enabled = true;
        targetCaps.pacing = srtPacing;
        delete targetCaps.sourceMode;
        delete targetCaps.sourceItemId;
        delete targetCaps.sources;
        if (requestedMaxLines !== undefined) {
          targetCaps.styleOverride = { ...(targetCaps.styleOverride ?? {}), maxLines: requestedMaxLines };
        }
        targetCaps.words = mode === 'append_lane' ? [...(targetCaps.words ?? []), ...cues] : cues;
        if (targetTrack === 'C1' || !timeline.tracks['C1']) {
          timeline.captions = structuredClone(targetCaps);
        }
      }
      return {
        timeline,
        result: {
          ok: true,
          captionTrackId: targetTrack,
          importedCues: cues.length,
          pacing: srtPacing,
          assignedCueIds: cues.map((c) => c.id!),
        },
      };
    }
    case 'paste_transcript': {
      const script = String(payload.script ?? payload.text ?? '').trim();
      const lines = script
        .split(/\r?\n+/)
        .map((l) => l.trim())
        .filter(Boolean);
      const totalMs = Math.max(1000, roundSeconds(timelineDurationFrames(timeline), timeline.fps) * 1000);
      const stepMs = lines.length ? totalMs / lines.length : 1000;
      const assignedIds = Array.isArray(payload.assignedCueIds)
        ? payload.assignedCueIds
        : null;
      const cues: TranscriptWord[] = lines.map((text, idx) => {
        const preId =
          assignedIds && typeof assignedIds[idx] === 'string' && assignedIds[idx].trim().length > 0
            ? (assignedIds[idx] as string).trim()
            : generateCueId();
        return {
          id: preId,
          text,
          start: Math.round(idx * stepMs),
          end: Math.round((idx + 0.92) * stepMs),
        };
      });
      caps.enabled = true;
      caps.pacing = requestedPacing === 'phrase' ? 'phrase' : 'word';
      delete caps.sourceMode;
      delete caps.sourceItemId;
      delete caps.sources;
      caps.words = cues;
      if (requestedMaxLines !== undefined) {
        caps.styleOverride = { ...(caps.styleOverride ?? {}), maxLines: requestedMaxLines };
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: {
          ok: true,
          captionTrackId: capTrackId,
          cueCount: cues.length,
          pacing: caps.pacing,
          assignedCueIds: cues.map((c) => c.id!),
        },
      };
    }
    case 'source_set':
    case 'source_add':
    case 'source_remove':
    case 'source_list': {
      if (action === 'source_list') {
        return { timeline, result: { ok: true, sourceMode: caps.sourceMode, sources: caps.sources ?? [], sourceEntries: caps.sourceEntries ?? [] } };
      }
      if (payload.mode === 'timeline') {
        caps.sourceMode = 'timeline';
        caps.sources = undefined;
      } else if (Array.isArray(payload.sources)) {
        const ids = payload.sources
          .map((s) => (typeof s === 'string' ? s : isRecord(s) ? String(s.itemId ?? s.trackId ?? '') : ''))
          .filter(Boolean);
        if (action === 'source_add') {
          caps.sources = [...new Set([...(caps.sources ?? []), ...ids])];
        } else if (action === 'source_remove') {
          const drop = new Set(ids);
          caps.sources = (caps.sources ?? []).filter((id) => !drop.has(id));
        } else {
          caps.sources = ids;
        }
        caps.sourceMode = 'item';
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, captions: caps } };
    }
    case 'source_update': {
      const updates = Array.isArray(payload.updates)
        ? payload.updates
        : [{ ...args, ...payload }];
      const entries = [...(caps.sourceEntries ?? [])];
      const updatedEntries: CaptionSourceEntry[] = [];

      for (const rawUpd of updates) {
        if (!isRecord(rawUpd)) continue;
        const targetId = String(rawUpd.sourceId ?? rawUpd.id ?? '').trim();
        const targetItemId = typeof rawUpd.itemId === 'string' ? rawUpd.itemId.trim() : '';
        if (!targetId && !targetItemId) {
          throw new Error('edit_captions source_update 需要提供 sourceId、id 或 itemId。');
        }
        let idx = targetId
          ? entries.findIndex((e) => e.id === targetId || e.itemId === targetId)
          : -1;
        if (idx < 0 && targetItemId) {
          idx = entries.findIndex((e) => e.itemId === targetItemId || e.id === targetItemId);
        }
        if (idx < 0) {
          throw new Error(
            `edit_captions source_update 未找到匹配的字幕来源 "${targetId || targetItemId}"。`,
          );
        }

        const cur = entries[idx]!;
        const next: CaptionSourceEntry = { ...cur };
        if (typeof rawUpd.visible === 'boolean') next.visible = rawUpd.visible;
        if (typeof rawUpd.priority === 'number' && Number.isFinite(rawUpd.priority)) {
          next.priority = rawUpd.priority;
        }
        if (typeof rawUpd.slotId === 'string') {
          next.slotId = rawUpd.slotId.trim() || undefined;
        } else if (rawUpd.slotId === null) {
          delete next.slotId;
        }
        if (typeof rawUpd.label === 'string') next.label = rawUpd.label;
        if (typeof rawUpd.trackOrder === 'number' && Number.isFinite(rawUpd.trackOrder)) {
          next.trackOrder = Math.round(rawUpd.trackOrder);
        } else if (typeof rawUpd.trackOrder === 'string' && rawUpd.trackOrder.trim()) {
          const parsedOrder = Number(rawUpd.trackOrder.trim());
          if (Number.isFinite(parsedOrder)) next.trackOrder = Math.round(parsedOrder);
        }
        if (typeof rawUpd.anchor === 'string' && rawUpd.anchor.trim()) {
          next.anchor = rawUpd.anchor.trim() as CaptionAnchor;
        }
        for (const k of [
          'offsetXRatio',
          'offsetYRatio',
          'scale',
          'rotation',
          'opacity',
          'widthRatio',
          'heightRatio',
        ] as const) {
          if (typeof rawUpd[k] === 'number' && Number.isFinite(rawUpd[k])) {
            next[k] = rawUpd[k] as number;
          }
        }
        if (isRecord(rawUpd.style)) {
          next.style = { ...(cur.style ?? {}), ...(rawUpd.style as CaptionStyleOverride) };
        } else if (rawUpd.style === null) {
          delete next.style;
        }
        if (Array.isArray(rawUpd.words)) {
          const sanitized = sanitizeTranscriptWords(rawUpd.words);
          if (sanitized) next.words = sanitized;
        }
        if (typeof rawUpd.maxLines === 'number' && Number.isFinite(rawUpd.maxLines) && rawUpd.maxLines >= 1) {
          caps.perSource = {
            ...(caps.perSource ?? {}),
            [next.id]: {
              ...(caps.perSource?.[next.id] ?? {}),
              maxLines: Math.round(rawUpd.maxLines),
            },
          };
        }
        entries[idx] = next;
        updatedEntries.push(next);
      }

      caps.sourceEntries = entries;
      applyCommonCaptionPolicy(caps);
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return {
        timeline,
        result: {
          ok: true,
          captionTrackId: capTrackId,
          updatedCount: updatedEntries.length,
          sourceEntries: caps.sourceEntries,
          perSource: caps.perSource ?? {},
          pacing: caps.pacing,
        },
      };
    }
    case 'display_text': {
      const overrides = { ...(caps.wordOverrides ?? {}) };
      if (payload.clearOverrides) {
        caps.wordOverrides = {};
      } else if (Array.isArray(payload.overrides)) {
        for (const entry of payload.overrides) {
          if (!isRecord(entry)) continue;
          const idx = typeof entry.wordIndex === 'number' ? entry.wordIndex : 0;
          if (entry.clear) {
            delete overrides[idx];
          } else {
            overrides[idx] = {
              ...(typeof entry.wordRef === 'string' ? { wordRef: entry.wordRef } : {}),
              ...(typeof entry.text === 'string' ? { text: entry.text } : {}),
              ...(typeof entry.hidden === 'boolean' ? { hidden: entry.hidden } : {}),
              ...(typeof entry.forcePageBreak === 'boolean' ? { forceBreak: entry.forcePageBreak } : {}),
            };
          }
        }
        caps.wordOverrides = overrides;
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, wordOverrides: caps.wordOverrides } };
    }
    case 'bilingual':
    case 'language_mode': {
      const mode = String(payload.mode ?? 'original');
      caps.bilingual = mode === 'bilingual';
      if (typeof payload.languageCode === 'string') caps.translationLang = payload.languageCode;
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, bilingual: caps.bilingual, translationLang: caps.translationLang } };
    }
    case 'track': {
      if (args.list === true) {
        return {
          timeline,
          result: {
            ok: true,
            tracks: timeline.trackOrder.map((id, order) => ({ id, order, kind: trackKindOf(timeline, id) })),
          },
        };
      }
      const tid = resolveTrackId(timeline, typeof args.trackId === 'string' ? args.trackId : undefined);
      const firstItem = Object.values(timeline.items).find((it) => it.track === tid);
      if (firstItem) {
        caps.sourceItemId = firstItem.id;
        caps.sourceMode = 'item';
      }
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, sourceItemId: caps.sourceItemId ?? null } };
    }
    default: {
      if (shouldMirrorLegacyCaptions) timeline.captions = structuredClone(caps);
      return { timeline, result: { ok: true, action, captions: caps } };
    }
  }
}

/**
 * Shallowly clones ONLY the TimelineDoc shell and caption-track metadata/data,
 * preserving === object references for timeline.items, non-caption tracks,
 * itemOrderByTrack arrays, transitions, markers, and linkGroups.
 * Returns `deterministicArgs` with generated cue IDs injected so replaying
 * the mutation in SessionEngine yields bit-for-bit identical cue IDs.
 */
export function applyCaptionsActionImmutable(
  timeline: TimelineDoc,
  args: Record<string, unknown>,
): {
  timeline: TimelineDoc;
  result: Record<string, unknown>;
  deterministicArgs: Record<string, unknown>;
} {
  const nextTracks: TimelineDoc['tracks'] = { ...timeline.tracks };
  for (const tid of Object.keys(timeline.tracks)) {
    if (trackKindOf(timeline, tid) === 'caption') {
      const cfg = timeline.tracks[tid];
      if (cfg) {
        nextTracks[tid] = {
          ...cfg,
          captions: cfg.captions ? structuredClone(cfg.captions) : cfg.captions,
        };
      }
    }
  }

  const shell: TimelineDoc = {
    ...timeline,
    trackOrder: [...timeline.trackOrder],
    tracks: nextTracks,
    itemOrderByTrack: { ...timeline.itemOrderByTrack },
    captions: timeline.captions ? structuredClone(timeline.captions) : timeline.captions,
  };

  const action = String(args.action ?? '').trim();
  const payload = parseCaptionsPayload(args);
  const res = applyCaptionsAction(shell, args);

  let deterministicArgs: Record<string, unknown> = args;
  const withJsonPatch = (patch: Record<string, unknown>): Record<string, unknown> => {
    const nextPayload = { ...payload, ...patch };
    return {
      ...args,
      json: typeof args.json === 'string' ? JSON.stringify(nextPayload) : nextPayload,
    };
  };

  if (action === 'cue_add' && Array.isArray(res.result.added)) {
    const added = res.result.added as TranscriptWord[];
    const origList = Array.isArray(payload.cues) ? payload.cues : [payload];
    let addIdx = 0;
    const patchedList = origList.map((entry) => {
      if (!isRecord(entry) || typeof entry.text !== 'string') return entry;
      const created = added[addIdx++];
      return created?.id ? { ...entry, id: created.id } : entry;
    });
    deterministicArgs = withJsonPatch({ cues: patchedList });
  } else if (action === 'cue_split' && isRecord(res.result.rightCue)) {
    const rightCueId = res.result.rightCue.id;
    if (typeof rightCueId === 'string' && rightCueId) {
      deterministicArgs = withJsonPatch({ rightCueId });
    }
  } else if (action === 'cue_merge' && isRecord(res.result.mergedCue)) {
    const mergedCueId = res.result.mergedCue.id;
    if (typeof mergedCueId === 'string' && mergedCueId) {
      deterministicArgs = withJsonPatch({ mergedCueId });
    }
  } else if (
    (action === 'import_srt' || action === 'paste_transcript') &&
    Array.isArray(res.result.assignedCueIds)
  ) {
    deterministicArgs = withJsonPatch({ assignedCueIds: res.result.assignedCueIds });
  }

  return {
    timeline: res.timeline,
    result: res.result,
    deterministicArgs,
  };
}
