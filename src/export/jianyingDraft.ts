import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from '../core/projectStore';
import { timelineDurationFrames, timelineTrackIds, trackKindOf } from '../core/schema';
import type { MediaAsset, ProjectDoc, TimelineDoc, TimelineItem } from '../core/types';
import { extractSubtitleCuesFromTimeline } from './subtitleExport';

export interface JianyingDraftRootInfo {
  kind: 'jianying' | 'capcut';
  label: string;
  path: string;
  exists: boolean;
}

export interface JianyingDraftExportOptions {
  draftRootDir?: string;
  draftName?: string;
}

export interface JianyingDraftExportResult {
  ok: true;
  draftName: string;
  draftPath: string;
  draftContentPath: string;
  draftMetaInfoPath: string;
  addedVideos: number;
  addedAudios: number;
  addedTexts: number;
  addedCaptions: number;
  warnings: string[];
}

function expandHome(dir: string): string {
  const trimmed = dir.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function detectJianyingDraftRoots(): JianyingDraftRootInfo[] {
  const candidates: Array<{ kind: 'jianying' | 'capcut'; label: string; path: string }> = [];

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      {
        kind: 'jianying',
        label: '剪映专业版草稿库 (JianyingPro)',
        path: path.join(localAppData, 'JianyingPro', 'User Data', 'Projects', 'com.lveditor.draft'),
      },
      {
        kind: 'capcut',
        label: 'CapCut 国际版草稿库',
        path: path.join(localAppData, 'CapCut', 'User Data', 'Projects', 'com.lveditor.draft'),
      },
    );
  } else if (process.platform === 'darwin') {
    const home = os.homedir();
    candidates.push(
      {
        kind: 'jianying',
        label: '剪映专业版草稿库 (JianyingPro)',
        path: path.join(home, 'Movies', 'JianyingPro', 'User Data', 'Projects', 'com.lveditor.draft'),
      },
      {
        kind: 'capcut',
        label: 'CapCut 国际版草稿库',
        path: path.join(home, 'Movies', 'CapCut', 'User Data', 'Projects', 'com.lveditor.draft'),
      },
    );
  } else {
    const home = os.homedir();
    const xdgDataHome =
      process.env.XDG_DATA_HOME?.trim() || path.posix.join(home, '.local', 'share');
    candidates.push(
      {
        kind: 'jianying',
        label: 'JianyingPro Drafts',
        path: path.posix.join(xdgDataHome, 'JianyingPro', 'com.lveditor.draft'),
      },
      {
        kind: 'capcut',
        label: 'CapCut Drafts',
        path: path.posix.join(xdgDataHome, 'CapCut', 'com.lveditor.draft'),
      },
    );
  }

  return candidates.map((c) => ({
    ...c,
    exists: existsSync(c.path),
  }));
}

function framesToUs(frames: number, fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  return Math.max(0, Math.round((frames / safeFps) * 1_000_000));
}

function msToUs(ms: number): number {
  return Math.max(0, Math.round(ms * 1000));
}

function resolveItemPath(project: ProjectDoc, item: TimelineItem): { srcPath: string; asset?: MediaAsset } {
  const asset = item.sourceAssetId
    ? project.media[item.sourceAssetId]
    : item.src
      ? Object.values(project.media).find((a) => a.src === item.src)
      : undefined;
  const raw = asset?.originalFilePath || item.originalFilePath || item.src || asset?.src || '';
  return { srcPath: raw, asset };
}

function sanitizeDraftName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\0]/g, '_')
    .trim()
    .slice(0, 80);
  return cleaned || `ZuorenJiandao2-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}`;
}

export async function exportTimelineToJianyingDraft(
  project: ProjectDoc,
  timelineId = project.activeTimelineId,
  opts?: JianyingDraftExportOptions,
): Promise<JianyingDraftExportResult> {
  const timeline: TimelineDoc | undefined = project.timelines[timelineId];
  if (!timeline) {
    throw new Error(`exportTimelineToJianyingDraft: 时间轴 "${timelineId}" 不存在。`);
  }

  const detectedRoots = detectJianyingDraftRoots();
  const rootDirRaw = opts?.draftRootDir?.trim()
    ? expandHome(opts.draftRootDir)
    : detectedRoots.find((r) => r.exists)?.path ?? detectedRoots[0]!.path;
  const draftRootDir = path.resolve(rootDirRaw);

  const draftName = sanitizeDraftName(opts?.draftName?.trim() || `${project.name}-${timeline.name}`);
  const draftDir = path.join(draftRootDir, draftName);
  await mkdir(draftDir, { recursive: true });

  const fps = Math.max(1, timeline.fps);
  const totalDurationUs = framesToUs(timelineDurationFrames(timeline), fps);
  const draftId = randomUUID().toUpperCase();
  const nowUs = Date.now() * 1000;
  const warnings: string[] = [];

  const videoMaterials: Array<Record<string, unknown>> = [];
  const audioMaterials: Array<Record<string, unknown>> = [];
  const textMaterials: Array<Record<string, unknown>> = [];
  const speedMaterials: Array<Record<string, unknown>> = [];
  const metaMaterials: Array<Record<string, unknown>> = [];

  const tracksOut: Array<Record<string, unknown>> = [];
  let addedVideos = 0;
  let addedAudios = 0;
  let addedTexts = 0;
  let addedCaptions = 0;

  const trackIds = timelineTrackIds(timeline);

  // Process video / visual / audio tracks
  for (const tid of trackIds) {
    const cfg = timeline.tracks[tid];
    if (cfg?.hidden) continue;
    const tKind = trackKindOf(timeline, tid);
    if (tKind === 'caption') continue;

    const items = Object.values(timeline.items)
      .filter((it) => it.track === tid && !it.disabled && !it.pictureDisabled && it.kind !== 'camera' && it.kind !== 'mosaic')
      .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
    if (items.length === 0) continue;

    if (tKind === 'audio') {
      if (cfg?.muted) continue;
      const segs: Array<Record<string, unknown>> = [];
      for (const item of items) {
        const { srcPath, asset } = resolveItemPath(project, item);
        if (!srcPath) {
          warnings.push(`音频片段 "${item.name}" 缺少本地文件路径，已跳过。`);
          continue;
        }
        const matId = randomUUID().toUpperCase();
        const speedId = randomUUID().toUpperCase();
        const rate = item.playbackRate && item.playbackRate > 0 ? item.playbackRate : 1;
        const durUs = framesToUs(item.durationInFrames, fps);
        const srcDurUs = framesToUs(item.durationInFrames * rate, fps);
        const totalAssetUs = Math.max(
          srcDurUs,
          framesToUs(asset?.durationInFrames ?? item.sourceDurationInFrames ?? item.durationInFrames, fps),
        );
        audioMaterials.push({
          id: matId,
          name: item.name,
          path: srcPath,
          type: 'extract_music',
          duration: totalAssetUs,
          category_name: 'local',
        });
        metaMaterials.push({
          id: matId,
          create_time: Math.floor(Date.now() / 1000),
          duration: totalAssetUs,
          extra_info: path.basename(srcPath),
          file_Path: srcPath,
          metetype: 'music',
          width: 0,
          height: 0,
        });
        speedMaterials.push({ id: speedId, mode: 0, speed: rate });
        segs.push({
          id: randomUUID().toUpperCase(),
          material_id: matId,
          target_timerange: { start: framesToUs(item.startFrame, fps), duration: durUs },
          source_timerange: { start: framesToUs(item.srcInFrame ?? 0, fps), duration: srcDurUs },
          speed: rate,
          volume: item.volume ?? 1,
          visible: true,
          extra_material_refs: [speedId],
        });
        addedAudios += 1;
      }
      if (segs.length > 0) {
        tracksOut.push({
          id: randomUUID().toUpperCase(),
          type: 'audio',
          attribute: 0,
          flag: 0,
          segments: segs,
        });
      }
      continue;
    }

    // Visual track: split media clips vs text overlays
    const videoSegs: Array<Record<string, unknown>> = [];
    const textSegs: Array<Record<string, unknown>> = [];

    for (const item of items) {
      if (item.kind === 'text') {
        const textContent = String(item.props?.text ?? item.name ?? '').trim();
        if (!textContent) continue;
        const matId = randomUUID().toUpperCase();
        textMaterials.push({
          id: matId,
          type: 'text',
          content: JSON.stringify({ text: textContent, styles: [{ range: [0, textContent.length] }] }),
          font_size: typeof item.props?.fontSize === 'number' ? item.props.fontSize : 66,
          text_color: typeof item.props?.color === 'string' ? item.props.color : '#ffffff',
        });
        textSegs.push({
          id: randomUUID().toUpperCase(),
          material_id: matId,
          target_timerange: {
            start: framesToUs(item.startFrame, fps),
            duration: framesToUs(item.durationInFrames, fps),
          },
          visible: true,
        });
        addedTexts += 1;
        continue;
      }

      if (item.kind === 'video' || item.kind === 'image' || item.kind === 'gif') {
        const { srcPath, asset } = resolveItemPath(project, item);
        if (!srcPath) {
          warnings.push(`画面片段 "${item.name}" 缺少本地文件路径，已跳过。`);
          continue;
        }
        const matId = randomUUID().toUpperCase();
        const speedId = randomUUID().toUpperCase();
        const rate = item.playbackRate && item.playbackRate > 0 ? item.playbackRate : 1;
        const durUs = framesToUs(item.durationInFrames, fps);
        const srcDurUs = framesToUs(item.durationInFrames * rate, fps);
        const totalAssetUs = Math.max(
          srcDurUs,
          framesToUs(asset?.durationInFrames ?? item.sourceDurationInFrames ?? item.durationInFrames, fps),
        );
        const isPhoto = item.kind === 'image';
        const w = item.width ?? asset?.width ?? timeline.width;
        const h = item.height ?? asset?.height ?? timeline.height;
        videoMaterials.push({
          id: matId,
          material_name: item.name,
          path: srcPath,
          type: isPhoto ? 'photo' : 'video',
          duration: isPhoto ? 10_800_000_000 : totalAssetUs,
          width: w,
          height: h,
          has_audio: !isPhoto && !item.audioDetached && asset?.hasAudio !== false,
          category_name: 'local',
        });
        metaMaterials.push({
          id: matId,
          create_time: Math.floor(Date.now() / 1000),
          duration: totalAssetUs,
          extra_info: path.basename(srcPath),
          file_Path: srcPath,
          metetype: isPhoto ? 'photo' : 'video',
          width: w,
          height: h,
        });
        speedMaterials.push({ id: speedId, mode: 0, speed: rate });
        videoSegs.push({
          id: randomUUID().toUpperCase(),
          material_id: matId,
          target_timerange: { start: framesToUs(item.startFrame, fps), duration: durUs },
          source_timerange: { start: framesToUs(item.srcInFrame ?? 0, fps), duration: srcDurUs },
          speed: rate,
          volume: item.audioDetached ? 0 : (item.volume ?? 1),
          visible: true,
          extra_material_refs: [speedId],
          clip: {
            alpha: item.transform?.opacity ?? 1,
            scale: {
              x: item.transform?.scaleX ?? item.transform?.scale ?? 1,
              y: item.transform?.scaleY ?? item.transform?.scale ?? 1,
            },
            transform: {
              x: (item.transform?.x ?? 0) / 100,
              y: (item.transform?.y ?? 0) / 100,
            },
            rotation: item.transform?.rotation ?? 0,
          },
        });
        addedVideos += 1;
      } else {
        warnings.push(`暂不支持直接映射动态/特效组件 "${item.name}" (${item.kind})，可在剪映内补充或先导出透明视频。`);
      }
    }

    if (videoSegs.length > 0) {
      tracksOut.push({
        id: randomUUID().toUpperCase(),
        type: 'video',
        attribute: 0,
        flag: 0,
        segments: videoSegs,
      });
    }
    if (textSegs.length > 0) {
      tracksOut.push({
        id: randomUUID().toUpperCase(),
        type: 'text',
        attribute: 0,
        flag: 0,
        segments: textSegs,
      });
    }
  }

  // Export enabled caption tracks (C1..Cn) as Jianying text/subtitle tracks
  const captionTracks = trackIds.filter((id) => trackKindOf(timeline, id) === 'caption' && !timeline.tracks[id]?.hidden);
  for (const cid of captionTracks) {
    const { cues } = extractSubtitleCuesFromTimeline(timeline, cid);
    if (cues.length === 0) continue;
    const capSegs: Array<Record<string, unknown>> = [];
    for (const cue of cues) {
      const matId = randomUUID().toUpperCase();
      textMaterials.push({
        id: matId,
        type: 'subtitle',
        content: JSON.stringify({ text: cue.text, styles: [{ range: [0, cue.text.length] }] }),
        font_size: 8,
        text_color: '#ffffff',
      });
      capSegs.push({
        id: randomUUID().toUpperCase(),
        material_id: matId,
        target_timerange: {
          start: msToUs(cue.startMs),
          duration: Math.max(10_000, msToUs(cue.endMs - cue.startMs)),
        },
        visible: true,
      });
      addedCaptions += 1;
    }
    if (capSegs.length > 0) {
      tracksOut.push({
        id: randomUUID().toUpperCase(),
        type: 'text',
        attribute: 0,
        flag: 0,
        segments: capSegs,
      });
    }
  }

  const draftContent = {
    id: draftId,
    version: 360000,
    fps,
    duration: totalDurationUs,
    canvas_config: {
      width: timeline.width,
      height: timeline.height,
      ratio: 'original',
    },
    materials: {
      videos: videoMaterials,
      audios: audioMaterials,
      texts: textMaterials,
      speeds: speedMaterials,
      canvases: [],
      sound_channel_mappings: [],
    },
    tracks: tracksOut,
  };

  const draftMetaInfo = {
    draft_id: draftId,
    draft_name: draftName,
    draft_fold_path: draftDir,
    draft_root_path: draftRootDir,
    draft_removable_storage_device: '',
    tm_draft_create: nowUs,
    tm_draft_modified: nowUs,
    tm_duration: totalDurationUs,
    draft_materials: [
      {
        type: 0,
        value: metaMaterials,
      },
    ],
    draft_cover: '',
    draft_type: '',
    cloud_package_completed_time: '',
    draft_cloud_capcut_purchase_info: '',
    draft_cloud_last_action_download: false,
    draft_cloud_purchase_info: '',
    draft_cloud_template_id: '',
    draft_cloud_tutorial_info: '',
    draft_cloud_videocut_purchase_info: '',
    draft_is_ai_shorts: false,
    draft_is_article_video_draft: false,
    draft_is_from_deeplink: 'false',
    draft_is_invisible: false,
    draft_is_web_article_video: false,
    draft_new_version: '',
    draft_timeline_materials_size_: 0,
  };

  const draftContentPath = path.join(draftDir, 'draft_content.json');
  const draftMetaInfoPath = path.join(draftDir, 'draft_meta_info.json');

  await Promise.all([
    atomicWriteFile(draftContentPath, `${JSON.stringify(draftContent, null, 2)}\n`),
    atomicWriteFile(draftMetaInfoPath, `${JSON.stringify(draftMetaInfo, null, 2)}\n`),
  ]);

  return {
    ok: true,
    draftName,
    draftPath: draftDir,
    draftContentPath,
    draftMetaInfoPath,
    addedVideos,
    addedAudios,
    addedTexts,
    addedCaptions,
    warnings,
  };
}
