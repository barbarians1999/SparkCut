import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../core/projectStore';
import { timelineDurationFrames, timelineTrackIds, trackKindOf } from '../core/schema';
import type {
  MediaAsset,
  ProjectDoc,
  TimelineDoc,
  TimelineItem,
  TransitionItem,
} from '../core/types';

export interface FcpxmlExportOptions {
  outputPath: string;
  overlayMovPath?: string;
  nleFormat?: 'fcp_xml' | 'fcp_xml_resolve';
  title?: string;
}

export interface FcpxmlBuildResult {
  xml: string;
  assetCount: number;
  clipCount: number;
  transitionCount: number;
}

export interface FcpxmlExportResult extends FcpxmlBuildResult {
  outputPath: string;
  bytes: number;
}

function stripInvalidXml10(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
}

function escapeXml(raw: string): string {
  return stripInvalidXml10(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeId(raw: string): string {
  return `id_${raw.replace(/[^A-Za-z0-9_.-]/g, '_')}`;
}

export function rationalTime(frames: number, fps: number): string {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const f = Number.isFinite(frames) ? frames : 0;
  if (Math.abs(f) < 1e-9) return '0s';
  if (Number.isInteger(f) && Number.isInteger(safeFps)) {
    return `${f}/${safeFps}s`;
  }
  const scale = 1000;
  return `${Math.round(f * scale)}/${Math.round(safeFps * scale)}s`;
}

export function toFileUrl(absPath: string): string {
  const clean = absPath.trim();
  if (/^(?:https?|file):/i.test(clean)) return clean;
  const slashed = clean.replace(/\\/g, '/');
  if (slashed.startsWith('//')) {
    const encoded = slashed
      .slice(2)
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file://${encoded}`;
  }
  const rooted = /^[A-Za-z]:/.test(slashed) ? `/${slashed}` : slashed.startsWith('/') ? slashed : `/${slashed}`;
  const encoded = rooted
    .split('/')
    .map((seg) => (/^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `file://${encoded}`;
}

interface CollectedAsset {
  id: string;
  src: string;
  name: string;
  hasVideo: boolean;
  hasAudio: boolean;
  durationFrames: number;
}

function findMediaAsset(
  project: ProjectDoc,
  item: Pick<TimelineItem, 'sourceAssetId' | 'src'>,
): MediaAsset | undefined {
  if (item.sourceAssetId && project.media[item.sourceAssetId]) {
    return project.media[item.sourceAssetId];
  }
  if (item.src) {
    return Object.values(project.media).find((a) => a.src === item.src);
  }
  return undefined;
}

function resolveItemMediaSrc(project: ProjectDoc, item: TimelineItem): string | undefined {
  const asset = findMediaAsset(project, item);
  return asset?.originalFilePath || item.originalFilePath || item.src || asset?.src;
}

function collectProjectAssets(
  project: ProjectDoc,
  timeline: TimelineDoc,
  overlayMovPath?: string,
  totalFrames = 1,
): { assetsBySrc: Map<string, CollectedAsset>; overlayAsset?: CollectedAsset } {
  const assetsBySrc = new Map<string, CollectedAsset>();

  for (const item of Object.values(timeline.items)) {
    if (item.disabled || item.pictureDisabled) continue;
    const src = resolveItemMediaSrc(project, item);
    if (!src) continue;
    const asset = findMediaAsset(project, item);
    const rate = item.playbackRate && item.playbackRate > 0 ? item.playbackRate : 1;
    const neededSourceFrames = Math.ceil((item.srcInFrame ?? 0) + item.durationInFrames * rate);
    const durationFrames = Math.max(
      1,
      neededSourceFrames,
      asset?.durationInFrames ?? 0,
      item.sourceDurationInFrames ?? 0,
    );
    const isAudioOnly = item.kind === 'audio';
    const hasVideo = !isAudioOnly;
    const hasAudio =
      isAudioOnly ||
      (item.kind === 'video' && !item.audioDetached && asset?.hasAudio !== false);

    const existing = assetsBySrc.get(src);
    if (existing) {
      existing.durationFrames = Math.max(existing.durationFrames, durationFrames);
      if (hasVideo) existing.hasVideo = true;
      if (hasAudio) existing.hasAudio = true;
    } else {
      const baseName =
        asset?.sourceFilename ||
        item.sourceFilename ||
        asset?.name ||
        item.name ||
        path.basename(src);
      assetsBySrc.set(src, {
        id: sanitizeId(asset?.id ?? `asset_${assetsBySrc.size + 1}_${item.id}`),
        src,
        name: baseName,
        hasVideo,
        hasAudio,
        durationFrames,
      });
    }
  }

  let overlayAsset: CollectedAsset | undefined;
  if (overlayMovPath && overlayMovPath.trim()) {
    const resolvedOverlay = path.resolve(overlayMovPath.trim());
    overlayAsset = {
      id: 'asset_overlay_alpha',
      src: resolvedOverlay,
      name: path.basename(resolvedOverlay),
      hasVideo: true,
      hasAudio: false,
      durationFrames: Math.max(1, totalFrames),
    };
  }

  return { assetsBySrc, overlayAsset };
}

function buildTimeMapXml(item: TimelineItem, fps: number): string {
  const rate = item.playbackRate ?? 1;
  if (!Number.isFinite(rate) || rate <= 0 || Math.abs(rate - 1) < 1e-4) return '';
  const srcFrames = Math.max(1, Math.round(item.durationInFrames * rate));
  return [
    '<timeMap>',
    '  <timept time="0s" value="0s" interp="linear"/>',
    `  <timept time="${rationalTime(item.durationInFrames, fps)}" value="${rationalTime(srcFrames, fps)}" interp="linear"/>`,
    '</timeMap>',
  ].join('\n');
}

function buildVolumeXml(item: TimelineItem): string {
  const vol = item.volume;
  if (typeof vol !== 'number' || !Number.isFinite(vol) || Math.abs(vol - 1) < 1e-3) return '';
  if (vol <= 0) return '<adjust-volume amount="-96dB"/>';
  const db = Math.max(-96, Math.min(12, 20 * Math.log10(vol)));
  return `<adjust-volume amount="${db.toFixed(1)}dB"/>`;
}

interface SpineSegment {
  startFrame: number;
  endFrame: number;
  mediaStartFrame: number;
  kind: 'clip' | 'gap';
  item?: TimelineItem;
  childrenXml: string[];
}

export function buildFcpxmlDocument(
  project: ProjectDoc,
  timelineId = project.activeTimelineId,
  opts?: Omit<FcpxmlExportOptions, 'outputPath'>,
): FcpxmlBuildResult {
  const timeline = project.timelines[timelineId];
  if (!timeline) {
    throw new Error(`exportTimelineToFcpxml: 时间轴 "${timelineId}" 不存在。`);
  }

  const fps = Math.max(1, timeline.fps);
  const totalFrames = Math.max(1, timelineDurationFrames(timeline));
  const nle = opts?.nleFormat === 'fcp_xml_resolve' ? 'fcp_xml_resolve' : 'fcp_xml';
  const title = escapeXml((opts?.title ?? `${project.name} - ${timeline.name}`).trim() || 'ZuorenJiandao2 Timeline');

  const trackIds = timelineTrackIds(timeline);
  const videoTracks = trackIds.filter((id) => trackKindOf(timeline, id) === 'video' && !timeline.tracks[id]?.hidden);
  const audioTracks = trackIds.filter((id) => trackKindOf(timeline, id) === 'audio' && !timeline.tracks[id]?.hidden && !timeline.tracks[id]?.muted);

  const mainTrackId =
    timeline.interaction?.mainTrackId && videoTracks.includes(timeline.interaction.mainTrackId)
      ? timeline.interaction.mainTrackId
      : videoTracks.includes('V1')
        ? 'V1'
        : videoTracks[videoTracks.length - 1];

  const brollTracks = videoTracks.filter((id) => id !== mainTrackId);
  // trackOrder is top-to-bottom, so reverse brollTracks so bottom-most B-roll gets lane 1
  const laneByTrack = new Map<string, number>();
  if (mainTrackId) laneByTrack.set(mainTrackId, 0);
  const brollBottomUp = [...brollTracks].reverse();
  brollBottomUp.forEach((tid, idx) => laneByTrack.set(tid, idx + 1));
  audioTracks.forEach((tid, idx) => laneByTrack.set(tid, -(idx + 1)));

  const { assetsBySrc, overlayAsset } = collectProjectAssets(
    project,
    timeline,
    opts?.overlayMovPath,
    totalFrames,
  );

  const formatId = 'r1';
  const formatXml =
    nle === 'fcp_xml_resolve'
      ? `<format id="${formatId}" name="FFVideoFormatCustom${timeline.width}x${timeline.height}p${fps}" frameDuration="${rationalTime(1, fps)}" width="${timeline.width}" height="${timeline.height}" colorSpace="1-1-1 (Rec. 709)"/>`
      : `<format id="${formatId}" name="FFVideoFormatCustom${timeline.width}x${timeline.height}p${fps}" frameDuration="${rationalTime(1, fps)}" width="${timeline.width}" height="${timeline.height}"/>`;

  const allAssets = [...assetsBySrc.values(), ...(overlayAsset ? [overlayAsset] : [])];
  const assetXmls = allAssets.map((a) => {
    const formatAttr = a.hasVideo ? ` format="${formatId}"` : '';
    const href = toFileUrl(a.src);
    return (
      `<asset id="${a.id}" name="${escapeXml(a.name)}" start="0s" duration="${rationalTime(a.durationFrames, fps)}" hasVideo="${a.hasVideo ? 1 : 0}" hasAudio="${a.hasAudio ? 1 : 0}"${formatAttr}>\n` +
      `      <media-rep kind="original-media" src="${escapeXml(href)}"/>\n` +
      `    </asset>`
    );
  });

  const activeTransitions = Object.values(timeline.transitions).filter(
    (t) => t.enabled !== false && t.type !== 'audio-cross-fade',
  );
  const transitionEffectId = 'fx_cross_dissolve';
  const effectXmls =
    activeTransitions.length > 0
      ? [
          `<effect id="${transitionEffectId}" name="Cross Dissolve" uid=".../Transitions.localized/Dissolves.localized/Cross Dissolve.localized/Cross Dissolve.motr"/>`,
        ]
      : [];

  const resourcesXml = [formatXml, ...assetXmls, ...effectXmls].join('\n    ');

  // Build contiguous primary spine from mainTrackId
  const mainItems = mainTrackId
    ? Object.values(timeline.items)
        .filter((it) => it.track === mainTrackId && !it.disabled && !it.pictureDisabled && it.kind !== 'camera')
        .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id))
    : [];

  const spineSegments: SpineSegment[] = [];
  let cursor = 0;
  for (const item of mainItems) {
    const start = Math.max(cursor, item.startFrame);
    if (start > cursor) {
      spineSegments.push({
        startFrame: cursor,
        endFrame: start,
        mediaStartFrame: 0,
        kind: 'gap',
        childrenXml: [],
      });
    }
    const end = Math.max(start + 1, item.startFrame + item.durationInFrames);
    spineSegments.push({
      startFrame: start,
      endFrame: end,
      mediaStartFrame: item.srcInFrame ?? 0,
      kind: 'clip',
      item,
      childrenXml: [],
    });
    cursor = end;
  }
  if (cursor < totalFrames || spineSegments.length === 0) {
    spineSegments.push({
      startFrame: cursor,
      endFrame: Math.max(cursor + 1, totalFrames),
      mediaStartFrame: 0,
      kind: 'gap',
      childrenXml: [],
    });
  }

  const findHostSegment = (startFrame: number): SpineSegment => {
    for (const seg of spineSegments) {
      if (startFrame >= seg.startFrame && startFrame < seg.endFrame) {
        return seg;
      }
    }
    return spineSegments[spineSegments.length - 1]!;
  };

  let clipCount = mainItems.length;

  // Attach connected B-roll and audio items to their covering primary spine segment
  const connectedItems = Object.values(timeline.items)
    .filter((it) => {
      if (it.disabled || it.pictureDisabled) return false;
      if (it.track === mainTrackId) return false;
      if (it.kind === 'camera' || it.kind === 'captions' || it.kind === 'mosaic') return false;
      return laneByTrack.has(it.track);
    })
    .sort((a, b) => {
      const la = laneByTrack.get(a.track) ?? 0;
      const lb = laneByTrack.get(b.track) ?? 0;
      return lb - la || a.startFrame - b.startFrame;
    });

  for (const item of connectedItems) {
    const lane = laneByTrack.get(item.track) ?? 1;
    const host = findHostSegment(item.startFrame);
    const localOffset = host.mediaStartFrame + (item.startFrame - host.startFrame);
    const dur = rationalTime(item.durationInFrames, fps);
    const offsetAttr = rationalTime(localOffset, fps);
    const src = resolveItemMediaSrc(project, item);
    const asset = src ? assetsBySrc.get(src) : undefined;
    clipCount += 1;

    if (asset) {
      const srcIn = rationalTime(item.srcInFrame ?? 0, fps);
      const timeMap = buildTimeMapXml(item, fps);
      const vol = buildVolumeXml(item);
      const inner = [timeMap, vol].filter(Boolean).join('\n          ');
      const attrs = `ref="${asset.id}" lane="${lane}" offset="${offsetAttr}" duration="${dur}" start="${srcIn}" name="${escapeXml(item.name)}"`;
      host.childrenXml.push(
        inner
          ? `<asset-clip ${attrs}>\n          ${inner}\n        </asset-clip>`
          : `<asset-clip ${attrs}/>`,
      );
    } else {
      host.childrenXml.push(
        `<gap name="${escapeXml(item.name)}" lane="${lane}" offset="${offsetAttr}" duration="${dur}" start="0s"/>`,
      );
    }
  }

  // Attach optional linked ProRes 4444 transparent overlay MOV across full timeline
  if (overlayAsset) {
    const host = spineSegments[0]!;
    const overlayLane = brollBottomUp.length + 1;
    const offsetAttr = rationalTime(host.mediaStartFrame, fps);
    host.childrenXml.push(
      `<asset-clip ref="${overlayAsset.id}" lane="${overlayLane}" offset="${offsetAttr}" duration="${rationalTime(totalFrames, fps)}" start="0s" name="${escapeXml(overlayAsset.name)}"/>`,
    );
    clipCount += 1;
  }

  // Lookup primary-track transitions between adjacent mainItems
  const transitionAfterItemId = new Map<string, TransitionItem>();
  for (let i = 0; i < mainItems.length - 1; i += 1) {
    const outItem = mainItems[i]!;
    const inItem = mainItems[i + 1]!;
    const hit = activeTransitions.find(
      (t) => t.outgoingItemId === outItem.id && t.incomingItemId === inItem.id,
    );
    if (hit) transitionAfterItemId.set(outItem.id, hit);
  }

  const spineElements: string[] = [];
  let transitionCount = 0;
  for (const seg of spineSegments) {
    const segOffset = rationalTime(seg.startFrame, fps);
    const segDur = rationalTime(seg.endFrame - seg.startFrame, fps);
    const childrenBlock = seg.childrenXml.length
      ? `\n        ${seg.childrenXml.join('\n        ')}`
      : '';

    if (seg.kind === 'clip' && seg.item) {
      const item = seg.item;
      const src = resolveItemMediaSrc(project, item);
      const asset = src ? assetsBySrc.get(src) : undefined;
      if (asset) {
        const srcIn = rationalTime(seg.mediaStartFrame, fps);
        const timeMap = buildTimeMapXml(item, fps);
        const vol = buildVolumeXml(item);
        const innerParts = [timeMap, vol, ...seg.childrenXml].filter(Boolean);
        const attrs = `ref="${asset.id}" offset="${segOffset}" duration="${segDur}" start="${srcIn}" name="${escapeXml(item.name)}"`;
        spineElements.push(
          innerParts.length
            ? `<asset-clip ${attrs}>\n        ${innerParts.join('\n        ')}\n      </asset-clip>`
            : `<asset-clip ${attrs}/>`,
        );
      } else {
        const attrs = `name="${escapeXml(item.name)}" offset="${segOffset}" duration="${segDur}" start="0s"`;
        spineElements.push(
          childrenBlock ? `<gap ${attrs}>${childrenBlock}\n      </gap>` : `<gap ${attrs}/>`,
        );
      }

      const tr = transitionAfterItemId.get(item.id);
      if (tr) {
        const trDur = Math.max(1, Math.round(tr.durationInFrames));
        const half = Math.floor(trDur / 2);
        const trOffset = Math.max(0, seg.endFrame - half);
        spineElements.push(
          `<transition name="${escapeXml(tr.type)}" offset="${rationalTime(trOffset, fps)}" duration="${rationalTime(trDur, fps)}">\n        <filter-video ref="${transitionEffectId}" name="Cross Dissolve"/>\n      </transition>`,
        );
        transitionCount += 1;
      }
    } else {
      const attrs = `name="Gap" offset="${segOffset}" duration="${segDur}" start="0s"`;
      spineElements.push(
        childrenBlock ? `<gap ${attrs}>${childrenBlock}\n      </gap>` : `<gap ${attrs}/>`,
      );
    }
  }

  const eventName =
    nle === 'fcp_xml_resolve' ? 'ZuorenJiandao2 Export (Resolve)' : 'ZuorenJiandao2 Export';

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.9">',
    '  <resources>',
    `    ${resourcesXml}`,
    '  </resources>',
    '  <library>',
    `    <event name="${escapeXml(eventName)}">`,
    `      <project name="${title}">`,
    `        <sequence format="${formatId}" duration="${rationalTime(totalFrames, fps)}" tcStart="0s" tcFormat="NDF">`,
    '          <spine>',
    `            ${spineElements.join('\n            ')}`,
    '          </spine>',
    '        </sequence>',
    '      </project>',
    '    </event>',
    '  </library>',
    '</fcpxml>',
    '',
  ].join('\n');

  return {
    xml,
    assetCount: allAssets.length,
    clipCount,
    transitionCount,
  };
}

export async function exportTimelineToFcpxml(
  project: ProjectDoc,
  timelineId: string,
  opts: FcpxmlExportOptions,
): Promise<FcpxmlExportResult> {
  if (!opts.outputPath || !opts.outputPath.trim()) {
    throw new Error('exportTimelineToFcpxml 需要有效的 outputPath。');
  }
  const resolvedPath = path.resolve(opts.outputPath.trim());
  const built = buildFcpxmlDocument(project, timelineId, {
    overlayMovPath: opts.overlayMovPath,
    nleFormat: opts.nleFormat,
    title: opts.title,
  });

  await mkdir(path.dirname(resolvedPath), { recursive: true });
  await atomicWriteFile(resolvedPath, built.xml);

  return {
    ...built,
    outputPath: resolvedPath,
    bytes: Buffer.byteLength(built.xml, 'utf8'),
  };
}
