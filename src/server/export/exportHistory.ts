import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, getMetadataIndex, readProject, saveProject } from '../../core/projectStore';
import type { MediaAsset, MediaAssetKind } from '../../core/types';
import { probeMedia, type MediaProbeResult } from '../../media/ffprobe';

export type ExportFormat = 'video' | 'audio';
export type ExportHistoryFormat = ExportFormat | 'subtitle' | 'fcpxml' | 'jianying' | 'project_package';
export type ExportVideoCodec = 'h264' | 'hevc' | 'vp8' | 'prores' | 'prores4444';
export type ExportAudioCodec = 'mp3' | 'wav';
export type ExportCodec = ExportVideoCodec | ExportAudioCodec;
export type ExportHistoryCodec = ExportCodec | 'srt' | 'txt' | 'fcpxml' | 'jianying' | 'sparkcut';
export type ExportResolution = '480p' | '720p' | '1080p' | '4k' | '2160p';
export type ExportHwPolicy = 'auto' | 'off';

export type ExportStage = 'video-encode' | 'audio-mix' | 'mux-qc';

export interface ExportJobRecord {
  readonly renderId: string;
  readonly projectId: string;
  readonly timelineId: string;
  readonly format: ExportHistoryFormat;
  readonly codec: ExportHistoryCodec;
  readonly status: 'queued' | 'rendering' | 'completed' | 'failed' | 'cancelled';
  readonly stage?: ExportStage;
  readonly stageIndex?: 1 | 2 | 3;
  readonly etaTextZh?: string;
  readonly progress: number;
  readonly currentFrame: number;
  readonly totalFrames: number;
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly outputPath: string;
  readonly renderBackend?: 'webgl2' | 'cpu-fallback';
  readonly fallbackReason?: string;
  readonly videoCodecUsed?: string;
  readonly hwEncodeUsed?: boolean;
  readonly bytes?: number;
  readonly durationMs?: number;
  readonly transparentBackground?: boolean;
  readonly stripPrivacyMetadata?: boolean;
  readonly error?: string;
  readonly createdAt: string;
  readonly finishedAt?: string;
  readonly saveToMediaPool?: boolean;
  readonly mediaPoolAssetId?: string;
  readonly mediaPoolStatus?: 'added' | 'duplicate';
}

export interface ExportProgressEvent {
  readonly renderId: string;
  readonly projectId: string;
  readonly timelineId: string;
  readonly status: ExportJobRecord['status'];
  readonly stage: ExportStage;
  readonly stageIndex: 1 | 2 | 3;
  readonly progress: number;
  readonly currentFrame: number;
  readonly totalFrames: number;
  readonly etaTextZh: string;
  readonly renderBackend?: 'webgl2' | 'cpu-fallback';
  readonly fallbackReason?: string;
  readonly outputPath?: string;
  readonly bytes?: number;
  readonly error?: string;
  readonly createdAt?: string;
  readonly updatedAt: string;
}

export function getExportsRoot(dataDir: string): string {
  return path.join(dataDir, 'exports');
}

export function getHistoryPath(dataDir: string): string {
  return path.join(getExportsRoot(dataDir), 'history.json');
}

export function loadHistorySync(dataDir: string): ExportJobRecord[] {
  const p = getHistoryPath(dataDir);
  if (!existsSync(p)) return [];
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as ExportJobRecord[]) : [];
  } catch {
    return [];
  }
}

export function syncExportJobToIndex(dataDir: string, record: ExportJobRecord): void {
  try {
    getMetadataIndex({ dataDir }).upsertExportJob({
      jobId: record.renderId,
      projectId: record.projectId,
      timelineId: record.timelineId,
      status: record.status,
      outputPath: record.outputPath,
      format: record.format,
      progress: record.progress,
      ...(record.error ? { error: record.error } : {}),
      createdAt: record.createdAt,
      updatedAt: record.finishedAt ?? new Date().toISOString(),
    });
  } catch {
    // Non-fatal if cache/SQLite unavailable
  }
}

export async function saveHistoryRecord(dataDir: string, record: ExportJobRecord): Promise<void> {
  const existing = loadHistorySync(dataDir).filter((r) => r.renderId !== record.renderId);
  const updated = [record, ...existing].slice(0, 200);
  await atomicWriteFile(getHistoryPath(dataDir), JSON.stringify(updated, null, 2));
  syncExportJobToIndex(dataDir, record);
}

export function readExportHistoryFromStore(
  dataDir: string,
  inMemoryJobs: ReadonlyMap<string, ExportJobRecord>,
  opts?: { limit?: number; projectId?: string },
): ExportJobRecord[] {
  const limit = Math.max(1, Math.min(100, Math.round(opts?.limit ?? 20)));
  const persisted = loadHistorySync(dataDir);
  const byId = new Map<string, ExportJobRecord>();
  for (const r of persisted) byId.set(r.renderId, r);
  for (const r of inMemoryJobs.values()) byId.set(r.renderId, r);
  return [...byId.values()]
    .filter((r) => !opts?.projectId || r.projectId === opts.projectId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

export function emitExportProgress(
  jobs: Map<string, ExportJobRecord>,
  progressListeners: ReadonlySet<(event: ExportProgressEvent) => void>,
  record: ExportJobRecord,
  override?: Partial<Pick<ExportProgressEvent, 'stage' | 'stageIndex' | 'etaTextZh'>>,
): ExportJobRecord {
  const stage: ExportStage = override?.stage ?? record.stage ?? 'video-encode';
  const stageIndex: 1 | 2 | 3 =
    override?.stageIndex ?? record.stageIndex ?? (stage === 'audio-mix' ? 2 : stage === 'mux-qc' ? 3 : 1);
  const etaTextZh = override?.etaTextZh ?? record.etaTextZh ?? '正在处理中…';
  const nextRecord: ExportJobRecord = {
    ...record,
    stage,
    stageIndex,
    etaTextZh,
  };
  jobs.set(record.renderId, nextRecord);
  const event: ExportProgressEvent = {
    renderId: nextRecord.renderId,
    projectId: nextRecord.projectId,
    timelineId: nextRecord.timelineId,
    status: nextRecord.status,
    stage,
    stageIndex,
    progress: nextRecord.progress,
    currentFrame: nextRecord.currentFrame,
    totalFrames: nextRecord.totalFrames,
    etaTextZh,
    ...(nextRecord.renderBackend ? { renderBackend: nextRecord.renderBackend } : {}),
    ...(nextRecord.fallbackReason ? { fallbackReason: nextRecord.fallbackReason } : {}),
    ...(nextRecord.outputPath ? { outputPath: nextRecord.outputPath } : {}),
    ...(typeof nextRecord.bytes === 'number' ? { bytes: nextRecord.bytes } : {}),
    ...(nextRecord.error ? { error: nextRecord.error } : {}),
    createdAt: nextRecord.createdAt,
    updatedAt: new Date().toISOString(),
  };
  for (const cb of progressListeners) {
    try {
      cb(event);
    } catch {
      // ignore listener failure
    }
  }
  return nextRecord;
}

export async function saveOutputToMediaPool(
  dataDir: string,
  projectId: string,
  outputPath: string,
  fps: number,
  ffprobePath: string,
  precomputedProbe?: MediaProbeResult,
): Promise<{ asset: MediaAsset; status: 'added' | 'duplicate' }> {
  const probe = precomputedProbe ?? (await probeMedia(outputPath, fps, ffprobePath));
  const st = await stat(outputPath);
  const bytes =
    st.size <= 32 * 1024 * 1024
      ? await readFile(outputPath)
      : Buffer.from(`${outputPath}|${st.size}|${st.mtimeMs}`);
  const contentHash = createHash('sha1').update(bytes).digest('hex');

  const latestDoc = await readProject(projectId, dataDir);
  const existing = Object.values(latestDoc.media).find(
    (a) => a.sourceContentHash === contentHash || a.src === outputPath,
  );
  if (existing) {
    return { asset: existing, status: 'duplicate' };
  }

  const kind: MediaAssetKind =
    probe.kind === 'audio' ? 'audio' : probe.kind === 'video' ? 'video' : 'file';
  const assetId = `asset-${randomUUID().slice(0, 8)}`;
  const asset: MediaAsset = {
    id: assetId,
    name: path.basename(outputPath),
    sourceFilename: path.basename(outputPath),
    originalFilePath: outputPath,
    kind,
    src: outputPath,
    durationInFrames: Math.max(1, probe.durationInFrames),
    fps: probe.fps,
    hasAudio: probe.hasAudio,
    sourceContentHash: contentHash,
    sourceSize: st.size,
    sourceModifiedAt: st.mtimeMs,
    ...(probe.width ? { width: probe.width } : {}),
    ...(probe.height ? { height: probe.height } : {}),
  };
  latestDoc.media[assetId] = asset;
  await saveProject(latestDoc, dataDir, { bumpRevision: true });
  return { asset, status: 'added' };
}
