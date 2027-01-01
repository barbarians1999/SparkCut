import { createElement, type ReactNode } from 'react';
import { timelineDurationFrames } from '../../../core/schema';
import type { TimelineDoc } from '../../../core/types';
import type { HwPolicy } from '../../../platform/types';
import type {
  ExportJobRecord,
  ExportPreflightEstimate,
  ExportResolution,
  ExportStage,
} from '../../../server/HeadlessExportRunner';
import { formatBytes } from '../../utils/format';

export type ExportTabId =
  | 'video'
  | 'audio'
  | 'alpha'
  | 'subtitles'
  | 'fcpxml'
  | 'jianying'
  | 'package';

export type VideoCodecOption = 'h264' | 'hevc' | 'vp8' | 'prores';
export type AudioCodecOption = 'mp3' | 'wav';
export type BitrateMode = 'auto' | 'custom';
export type HwAccelMode = 'auto' | 'off';
export type AlphaScope = 'all' | 'selected';
export type SubtitleExportFormat = 'srt' | 'txt';
export type NleFormatOption = 'fcp_xml' | 'fcp_xml_resolve';

export type TranslateFn = (
  zh: string,
  en: string,
  params?: Record<string, string | number>,
) => string;

export interface JianyingRootCandidate {
  kind: 'jianying' | 'capcut';
  label: string;
  path: string;
  exists: boolean;
}

export interface SelectOptionItem {
  value: string;
  label: string;
}

export interface ExportStageStep {
  idx: number;
  key: ExportStage;
  label: string;
}

export const FPS_OPTIONS = [24, 25, 30, 50, 60] as const;

export const EXPORT_TAB_ORDER: readonly ExportTabId[] = [
  'video',
  'audio',
  'alpha',
  'subtitles',
  'fcpxml',
  'jianying',
  'package',
];

export function defaultJianyingCandidates(platform: string): JianyingRootCandidate[] {
  if (platform === 'darwin') {
    return [
      {
        kind: 'jianying',
        label: '剪映专业版草稿库 (JianyingPro)',
        path: '~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft',
        exists: false,
      },
      {
        kind: 'capcut',
        label: 'CapCut 国际版草稿库',
        path: '~/Movies/CapCut/User Data/Projects/com.lveditor.draft',
        exists: false,
      },
    ];
  }
  return [
    {
      kind: 'jianying',
      label: '剪映专业版草稿库 (JianyingPro)',
      path: '%LOCALAPPDATA%\\JianyingPro\\User Data\\Projects\\com.lveditor.draft',
      exists: false,
    },
    {
      kind: 'capcut',
      label: 'CapCut 国际版草稿库',
      path: '%LOCALAPPDATA%\\CapCut\\User Data\\Projects\\com.lveditor.draft',
      exists: false,
    },
  ];
}

export function syncOutputPathExtension(currentPath: string, nextExt: string): string {
  const trimmed = currentPath.trim();
  if (!trimmed) return currentPath;
  const normalizedExt = nextExt.replace(/^\./, '').toLowerCase();
  if (!normalizedExt) return currentPath;
  return trimmed.replace(/\.(mp4|webm|mov|mp3|wav|srt|txt|fcpxml|xml|sparkcut)$/i, `.${normalizedExt}`);
}

export function resolveExportOutputExtension(params: {
  tab: ExportTabId;
  videoCodec: VideoCodecOption;
  audioCodec: AudioCodecOption;
  subFormat: SubtitleExportFormat;
}): string {
  const { tab, videoCodec, audioCodec, subFormat } = params;
  if (tab === 'audio') return audioCodec;
  if (tab === 'alpha') return 'mov';
  if (tab === 'subtitles') return subFormat;
  if (tab === 'fcpxml') return 'fcpxml';
  if (tab === 'package') return 'sparkcut';
  if (tab === 'video') {
    if (videoCodec === 'vp8') return 'webm';
    if (videoCodec === 'prores') return 'mov';
    return 'mp4';
  }
  return '';
}

export function buildVideoCodecOptions(tt: TranslateFn): SelectOptionItem[] {
  return [
    { value: 'h264', label: tt('通用高清 MP4 (H.264)', 'Standard MP4 (H.264)') },
    { value: 'hevc', label: tt('高画质小体积 MP4 (H.265)', 'Compact High Quality MP4 (H.265)') },
    { value: 'vp8', label: tt('网页视频 WebM (VP8)', 'Web Video WebM (VP8)') },
    { value: 'prores', label: tt('专业母带 MOV (ProRes 422 HQ)', 'Master MOV (ProRes 422 HQ)') },
  ];
}

export function buildResolutionOptions(
  tt: TranslateFn,
  includeSd = true,
): SelectOptionItem[] {
  const base: SelectOptionItem[] = [
    { value: '4k', label: tt('超高清 4K (2160p)', 'Ultra HD 4K (2160p)') },
    { value: '1080p', label: tt('超清 1080p（推荐）', 'Full HD (1080p)') },
    {
      value: '720p',
      label: includeSd ? tt('高清 720p（适合分享）', 'HD (720p)') : tt('高清 720p', 'HD (720p)'),
    },
  ];
  if (includeSd) {
    base.push({ value: '480p', label: tt('标清 480p（快速预览）', 'SD Preview (480p)') });
  }
  return base;
}

export function buildFpsOptions(): SelectOptionItem[] {
  return FPS_OPTIONS.map((v) => ({
    value: String(v),
    label: `${v} fps`,
  }));
}

export function buildHwAccelOptions(
  tt: TranslateFn,
  hwPolicy: HwPolicy | null,
  hasHwEncode: boolean,
): SelectOptionItem[] {
  return [
    {
      value: 'auto',
      label: !hwPolicy
        ? tt('自动硬件加速（检测中）', 'Auto Hardware Acceleration (Detecting)')
        : hasHwEncode
          ? tt('自动硬件加速（显卡加速就绪）', 'Auto Hardware Acceleration (Ready)')
          : tt('自动（处理器兼容模式）', 'Auto (Compatibility Mode)'),
    },
    { value: 'off', label: tt('仅处理器兼容模式（最稳妥）', 'Compatibility Mode Only (Most Stable)') },
  ];
}

export function buildBitrateModeOptions(tt: TranslateFn): SelectOptionItem[] {
  return [
    { value: 'auto', label: tt('智能自动（推荐）', 'Auto (Recommended)') },
    { value: 'custom', label: tt('自定义码率 (Mbps)', 'Custom (Mbps)') },
  ];
}

export function countTrackCues(timeline: TimelineDoc, trackId: string): number {
  const cfg = timeline.tracks[trackId];
  const caps = cfg?.captions ?? (trackId === 'C1' ? timeline.captions : null);
  if (!caps) return 0;
  if (caps.sourceEntries?.length) {
    return caps.sourceEntries.reduce((sum, e) => sum + (e.words?.length ?? 0), 0);
  }
  if (caps.words?.length) return caps.words.filter((w) => !w.deleted).length;
  if (caps.sourceItemId) {
    return timeline.items[caps.sourceItemId]?.transcript?.length ?? 0;
  }
  if (caps.sourceMode === 'timeline') {
    return Object.values(timeline.items).reduce((sum, it) => sum + (it.transcript?.length ?? 0), 0);
  }
  return 0;
}

export function formatElapsedText(elapsedMs: number, tt: TranslateFn): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSec < 60) {
    return tt('{s} 秒', '{s}s', { s: String(totalSec).padStart(2, '0') });
  }
  const totalMins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, '0');
  if (totalMins < 60) {
    return tt('{m} 分 {s} 秒', '{m}m {s}s', { m: totalMins, s: secs });
  }
  const hrs = Math.floor(totalMins / 60);
  const remMins = String(totalMins % 60).padStart(2, '0');
  return tt('{h} 小时 {m} 分 {s} 秒', '{h}h {m}m {s}s', { h: hrs, m: remMins, s: secs });
}

export function renderTabularNums(text: string): ReactNode {
  return text.split(/(\d+(?:[.:/]\d+)*)/g).map((part, idx) =>
    part && /^\d/.test(part)
      ? createElement('span', { key: idx, className: 'zrjd-exp-num' }, part)
      : part,
  );
}

export function computeLocalFallbackPreflight(params: {
  tab: ExportTabId;
  timeline: TimelineDoc;
  fps: number;
  resolution: ExportResolution;
  hw: HwAccelMode;
  hwPolicy: HwPolicy | null;
  videoCodec: VideoCodecOption;
  audioCodec: AudioCodecOption;
  bitrateMode: BitrateMode;
  customBitrateMbps: number;
}): ExportPreflightEstimate | null {
  const {
    tab,
    timeline,
    fps,
    resolution,
    hw,
    hwPolicy,
    videoCodec,
    audioCodec,
    bitrateMode,
    customBitrateMbps,
  } = params;

  if (tab !== 'video' && tab !== 'audio' && tab !== 'alpha') return null;
  const totalFrames = Math.max(1, timelineDurationFrames(timeline));
  const durSec = totalFrames / Math.max(1, fps || timeline.fps || 30);
  const items = Object.values(timeline.items);
  let fxCount = 0;
  let has25d = false;
  for (const it of items) {
    if (it.effects?.length) fxCount += it.effects.length;
    if (it.kind === 'camera') has25d = true;
    const tr = it.transform as Record<string, unknown> | undefined;
    if (tr && (tr.perspective || tr.rotateX || tr.rotateY || tr.skewX || tr.skewY)) has25d = true;
  }
  const resMult =
    resolution === '4k' ? 2.8 : resolution === '1080p' ? 1 : resolution === '720p' ? 0.55 : 0.35;
  const hwReady = Boolean(hwPolicy && hwPolicy.hwEncodeH264 !== 'libx264') && hw !== 'off';
  const estSec =
    tab === 'audio'
      ? Math.max(2, Math.round(durSec * 0.08 + items.length * 0.15))
      : Math.max(
          3,
          Math.round(
            durSec *
              0.45 *
              resMult *
              (1 + Math.min(1.5, fxCount * 0.06 + (has25d ? 0.35 : 0))) *
              (hwReady ? 0.55 : 1) +
              2,
          ),
        );
  const bps =
    tab === 'audio'
      ? audioCodec === 'wav'
        ? 1_536_000
        : 192_000
      : tab === 'alpha'
        ? 180_000_000
        : videoCodec === 'prores'
          ? 120_000_000
          : bitrateMode === 'custom'
            ? customBitrateMbps * 1_000_000
            : resolution === '4k'
              ? 35_000_000
              : resolution === '720p'
                ? 8_000_000
                : resolution === '480p'
                  ? 4_000_000
                  : 14_000_000;
  const estBytes = Math.max(64 * 1024, Math.round((bps / 8) * Math.max(0.5, durSec) * 1.08));
  const estDurText =
    estSec < 60 ? `约 ${estSec} 秒` : `约 ${Math.floor(estSec / 60)} 分 ${estSec % 60} 秒`;
  return {
    estimatedSeconds: estSec,
    estimatedDurationTextZh: estDurText,
    timelineDurationSec: durSec,
    estimatedSizeBytes: estBytes,
    estimatedSizeTextZh: `约 ${formatBytes(estBytes)}`,
    diskSpaceOk: true,
    summaryTextZh: `预计耗时 ${estDurText} · 预计文件 ${formatBytes(estBytes)}`,
    warningsZh: [],
  };
}

export function isAudioOnlyExportJob(jobState: ExportJobRecord): boolean {
  return (
    jobState.format === 'audio' ||
    jobState.codec === 'mp3' ||
    jobState.codec === 'wav' ||
    /\.(mp3|wav|aac|m4a|flac)$/i.test(jobState.outputPath ?? '')
  );
}

export function buildExportStageSteps(
  isAudioOnlyExport: boolean,
  tt: TranslateFn,
): readonly ExportStageStep[] {
  if (isAudioOnlyExport) {
    return [
      { idx: 2, key: 'audio-mix', label: tt('1. 音轨提取与混音', '1. Audio Mix') },
      { idx: 3, key: 'mux-qc', label: tt('2. 音频编码与保存', '2. Audio Encode & Save') },
    ];
  }
  return [
    { idx: 1, key: 'video-encode', label: tt('1. 画面渲染编码', '1. Video Render') },
    { idx: 2, key: 'audio-mix', label: tt('2. 音轨提取与混音', '2. Audio Mix') },
    { idx: 3, key: 'mux-qc', label: tt('3. 最终封装与质检', '3. Final Mux & QC') },
  ];
}
