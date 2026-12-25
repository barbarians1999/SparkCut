import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { readProject } from '../../core/projectStore';
import { timelineDurationFrames } from '../../core/schema';
import type { ProjectDoc } from '../../core/types';
import { probeHwPolicy } from '../../platform/index';
import {
  getExportsRoot,
  type ExportCodec,
  type ExportFormat,
  type ExportHwPolicy,
  type ExportResolution,
} from './exportHistory';

export interface ExportPreflightParams {
  readonly projectId?: string;
  readonly projectDoc?: ProjectDoc;
  readonly timelineId?: string;
  readonly format?: ExportFormat;
  readonly codec?: ExportCodec;
  readonly resolution?: ExportResolution;
  readonly fps?: number;
  readonly hw?: ExportHwPolicy;
  readonly outputPath?: string;
  readonly videoBitrate?: number;
}

export interface ExportPreflightEstimate {
  readonly estimatedSeconds: number;
  readonly estimatedDurationTextZh: string;
  readonly timelineDurationSec: number;
  readonly estimatedSizeBytes: number;
  readonly estimatedSizeTextZh: string;
  readonly freeDiskBytes?: number;
  readonly freeDiskTextZh?: string;
  readonly diskSpaceOk: boolean;
  readonly summaryTextZh: string;
  readonly warningsZh: string[];
}

export function resolveScaledDimensions(
  srcW: number,
  srcH: number,
  resolution?: ExportResolution,
  scaleRatio = 1,
): { width: number; height: number } {
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  if (!resolution) {
    return { width: even(srcW * scaleRatio), height: even(srcH * scaleRatio) };
  }
  const targetShort =
    resolution === '480p'
      ? 480
      : resolution === '720p'
        ? 720
        : resolution === '4k' || resolution === '2160p'
          ? 2160
          : 1080;
  const shortSide = Math.min(srcW, srcH);
  if (shortSide <= 0) return { width: 1920, height: 1080 };
  const factor = (targetShort / shortSide) * scaleRatio;
  return { width: even(srcW * factor), height: even(srcH * factor) };
}

export function formatEtaTextZh(remainingSec: number): string {
  if (!Number.isFinite(remainingSec) || remainingSec <= 0) return '即将完成';
  const s = Math.ceil(remainingSec);
  if (s < 60) return `预计剩余约 ${String(s).padStart(2, '0')} 秒`;
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  if (mins < 60) return `预计剩余约 ${mins} 分 ${String(secs).padStart(2, '0')} 秒`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `预计剩余约 ${hrs} 小时 ${String(remMins).padStart(2, '0')} 分钟`;
}

export function formatByteSizeZh(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export async function resolveFreeDiskBytes(targetPath: string): Promise<number | undefined> {
  let probePath = path.resolve(targetPath);
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(probePath)) {
      try {
        const st = await statfs(probePath);
        const avail = Number(st.bavail) * Number(st.bsize);
        if (Number.isFinite(avail) && avail >= 0) return avail;
      } catch {
        return undefined;
      }
      break;
    }
    const parent = path.dirname(probePath);
    if (parent === probePath) break;
    probePath = parent;
  }
  return undefined;
}

export async function estimateExportPreflight(
  dataDir: string,
  params: ExportPreflightParams,
): Promise<ExportPreflightEstimate> {
  let doc = params.projectDoc;
  if (!doc && params.projectId) {
    try {
      doc = await readProject(params.projectId, dataDir);
    } catch {
      doc = undefined;
    }
  }
  const timelineId = params.timelineId ?? doc?.activeTimelineId;
  const timeline = doc && timelineId ? doc.timelines[timelineId] : undefined;
  const fps = params.fps && params.fps > 0 ? params.fps : timeline?.fps ?? 30;
  const totalFrames = timeline ? Math.max(1, timelineDurationFrames(timeline)) : 1;
  const timelineDurationSec = totalFrames / Math.max(1, fps);

  const format: ExportFormat =
    params.format ?? (params.codec === 'mp3' || params.codec === 'wav' ? 'audio' : 'video');
  const codec: ExportCodec = params.codec ?? (format === 'audio' ? 'mp3' : 'h264');
  const { width, height } = resolveScaledDimensions(
    timeline?.width ?? 1920,
    timeline?.height ?? 1080,
    params.resolution,
    1,
  );

  const items = timeline ? Object.values(timeline.items) : [];
  const clipCount = items.length;
  let fxCount = 0;
  let has25dOrCamera = false;
  for (const it of items) {
    if (it.effects?.length) fxCount += it.effects.length;
    if (it.kind === 'camera') has25dOrCamera = true;
    const t = it.transform as Record<string, unknown> | undefined;
    if (t && (t.perspective || t.rotateX || t.rotateY || t.skewX || t.skewY)) {
      has25dOrCamera = true;
    }
  }

  const hwPolicy = await probeHwPolicy().catch(() => null);
  const useHw =
    format === 'video' &&
    params.hw !== 'off' &&
    codec !== 'prores' &&
    codec !== 'prores4444' &&
    codec !== 'vp8' &&
    Boolean(hwPolicy && hwPolicy.hwEncodeH264 !== 'libx264');

  let estimatedSeconds: number;
  if (format === 'audio') {
    estimatedSeconds = Math.max(2, Math.round(timelineDurationSec * 0.08 + clipCount * 0.15));
  } else {
    const pixelFactor = (width * height) / (1920 * 1080);
    const complexityFactor =
      1 + Math.min(1.5, fxCount * 0.06 + (has25dOrCamera ? 0.35 : 0) + Math.max(0, clipCount - 10) * 0.01);
    const codecFactor =
      codec === 'prores' || codec === 'prores4444'
        ? 0.9
        : codec === 'hevc'
          ? 1.25
          : codec === 'vp8'
            ? 1.4
            : 1.0;
    const hwSpeedup = useHw ? 0.55 : 1.0;
    estimatedSeconds = Math.max(
      3,
      Math.round(
        timelineDurationSec * 0.45 * Math.max(0.45, pixelFactor) * complexityFactor * codecFactor * hwSpeedup + 2,
      ),
    );
  }

  const defaultBps =
    format === 'audio'
      ? codec === 'wav'
        ? 1_536_000
        : 192_000
      : codec === 'prores4444'
        ? 180_000_000
        : codec === 'prores'
          ? 120_000_000
          : (params.videoBitrate ??
            (params.resolution === '4k' || params.resolution === '2160p'
              ? 35_000_000
              : params.resolution === '720p'
                ? 8_000_000
                : params.resolution === '480p'
                  ? 4_000_000
                  : 14_000_000));
  const estimatedSizeBytes = Math.max(
    64 * 1024,
    Math.round((defaultBps / 8) * Math.max(0.5, timelineDurationSec) * 1.08),
  );

  const targetDir = params.outputPath?.trim()
    ? path.dirname(path.resolve(params.outputPath.trim()))
    : getExportsRoot(dataDir);
  const freeDiskBytes = await resolveFreeDiskBytes(targetDir);
  const requiredBytes = estimatedSizeBytes * 1.25 + 64 * 1024 * 1024;
  const diskSpaceOk = freeDiskBytes === undefined ? true : freeDiskBytes >= requiredBytes;

  const warningsZh: string[] = [];
  if (!diskSpaceOk && freeDiskBytes !== undefined) {
    warningsZh.push(
      `目标磁盘可用空间偏紧（剩余 ${formatByteSizeZh(freeDiskBytes)}，建议至少保留 ${formatByteSizeZh(requiredBytes)}）。`,
    );
  }
  if (timelineDurationSec >= 600) {
    warningsZh.push('当前时间轴超过 10 分钟，导出期间请保持电脑接通电源且不要休眠。');
  }

  const estimatedDurationTextZh =
    estimatedSeconds < 60
      ? `约 ${estimatedSeconds} 秒`
      : `约 ${Math.floor(estimatedSeconds / 60)} 分 ${estimatedSeconds % 60} 秒`;
  const estimatedSizeTextZh = `约 ${formatByteSizeZh(estimatedSizeBytes)}`;
  const freeDiskTextZh = freeDiskBytes !== undefined ? formatByteSizeZh(freeDiskBytes) : undefined;
  const summaryTextZh = freeDiskTextZh
    ? `预计耗时 ${estimatedDurationTextZh} · 预计成片 ${estimatedSizeTextZh} · 目标磁盘剩余 ${freeDiskTextZh}`
    : `预计耗时 ${estimatedDurationTextZh} · 预计成片 ${estimatedSizeTextZh}`;

  return {
    estimatedSeconds,
    estimatedDurationTextZh,
    timelineDurationSec,
    estimatedSizeBytes,
    estimatedSizeTextZh,
    ...(freeDiskBytes !== undefined ? { freeDiskBytes, freeDiskTextZh } : {}),
    diskSpaceOk,
    summaryTextZh,
    warningsZh,
  };
}
