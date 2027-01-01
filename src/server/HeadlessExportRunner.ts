import { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FFMPEG_PRIVACY_STRIP_ARGS } from '../core/contracts';
import { resolveDataRoot } from '../core/paths';
import { atomicWriteFile, getProjectCacheDir, readProject } from '../core/projectStore';
import { timelineDurationFrames } from '../core/schema';
import type { MediaAsset, ProjectDoc, TimelineDoc } from '../core/types';
import { exportTimelineToFcpxml, type FcpxmlExportResult } from '../export/fcpxml';
import {
  detectJianyingDraftRoots,
  exportTimelineToJianyingDraft,
  type JianyingDraftExportResult,
  type JianyingDraftRootInfo,
} from '../export/jianyingDraft';
import {
  estimateProjectPackage as estimateProjectPackageCore,
  exportProjectPackage as exportProjectPackageCore,
  PROJECT_PACKAGE_EXT,
  type ExportProjectPackageResult,
  type ProjectPackageEstimate,
  type ProjectPackageProgressEvent,
  type ProjectPackageScope,
} from '../export/projectPackage';
import { exportSubtitlesFromTimeline, type SubtitleExportResult } from '../export/subtitleExport';
import {
  buildFfmpegAudioFilterScript,
  mixAudioToFile,
  planAudioMix,
  resolveFilterComplexFileFlag,
  type AudioMixPlan,
} from '../media/AudioMixPlanner';
import { probeMedia } from '../media/ffprobe';
import { probeHwPolicy } from '../platform/index';
import { execFileText, killProcessTree } from '../platform/processUtils';
import {
  findElectronBinary,
  findElectronMainEntry,
  isPackagedElectronBinary,
  parseSimulatedLayerFailureKinds,
  spawnElectronHeadless,
  type ExportedFrameFileInfo,
  type HeadlessExportJob,
  type HeadlessExportJobBase,
  type HeadlessExportJobFrames,
  type HeadlessExportJobVideo,
  type HeadlessExportProgress,
  type HeadlessExportResult,
} from './export/electronProcess';
import {
  emitExportProgress,
  getExportsRoot,
  readExportHistoryFromStore,
  saveHistoryRecord,
  saveOutputToMediaPool,
  syncExportJobToIndex,
  type ExportAudioCodec,
  type ExportCodec,
  type ExportFormat,
  type ExportHistoryCodec,
  type ExportHistoryFormat,
  type ExportHwPolicy,
  type ExportJobRecord,
  type ExportProgressEvent,
  type ExportResolution,
  type ExportStage,
  type ExportVideoCodec,
} from './export/exportHistory';
import {
  estimateExportPreflight,
  formatEtaTextZh,
  resolveScaledDimensions,
  type ExportPreflightEstimate,
  type ExportPreflightParams,
} from './export/exportPreflight';
import {
  extractAssetFramesFromMedia,
  renderTimelineFrames,
  resolveFrameIndices,
  verifyExportedFile,
  type RenderFramesParams,
  type VerifyExportResult,
} from './export/frameExtractor';

export type {
  ExportAudioCodec,
  ExportCodec,
  ExportedFrameFileInfo,
  ExportFormat,
  ExportHistoryCodec,
  ExportHistoryFormat,
  ExportHwPolicy,
  ExportJobRecord,
  ExportPreflightEstimate,
  ExportPreflightParams,
  ExportProgressEvent,
  ExportResolution,
  ExportStage,
  ExportVideoCodec,
  HeadlessExportJob,
  HeadlessExportJobBase,
  HeadlessExportJobFrames,
  HeadlessExportJobVideo,
  HeadlessExportProgress,
  HeadlessExportResult,
  RenderFramesParams,
  VerifyExportResult,
};

export {
  findElectronBinary,
  findElectronMainEntry,
  isPackagedElectronBinary,
  resolveFrameIndices,
};

export interface SubmitExportParams {
  readonly projectId: string;
  readonly projectDoc?: ProjectDoc;
  readonly timelineId?: string;
  readonly format?: ExportFormat;
  readonly codec?: ExportCodec;
  readonly hw?: ExportHwPolicy;
  readonly forceCpu?: boolean;
  readonly simulateGpuFailure?: boolean;
  readonly simulateGpuLayerFailureKinds?: readonly string[];
  readonly simulateGpuFrameFailureRange?: { readonly startFrame: number; readonly endFrame: number };
  readonly resolution?: ExportResolution;
  readonly fps?: number;
  readonly videoBitrate?: number;
  readonly audioBitrate?: number;
  readonly outputPath?: string;
  readonly name?: string;
  readonly startFrame?: number;
  readonly endFrameExclusive?: number;
  readonly startSeconds?: number;
  readonly endSeconds?: number;
  readonly saveToMediaPool?: boolean;
  readonly transparentBackground?: boolean;
  readonly isolatedItemId?: string;
  readonly stripPrivacyMetadata?: boolean;
  readonly includeAudio?: boolean;
  readonly dataDir?: string;
  readonly timeoutMs?: number;
}

export class HeadlessExportRunner {
  private readonly dataDir: string;
  private readonly jobs = new Map<string, ExportJobRecord>();
  private readonly activeProcs = new Map<string, ChildProcess>();
  private readonly cancelledJobIds = new Set<string>();
  private readonly progressListeners = new Set<(event: ExportProgressEvent) => void>();

  constructor(dataDir?: string) {
    this.dataDir = resolveDataRoot(dataDir);
  }

  onProgress(listener: (event: ExportProgressEvent) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  private emitProgress(
    record: ExportJobRecord,
    override?: Partial<Pick<ExportProgressEvent, 'stage' | 'stageIndex' | 'etaTextZh'>>,
  ): ExportJobRecord {
    return emitExportProgress(this.jobs, this.progressListeners, record, override);
  }

  getActiveExportJobs(projectId?: string): ExportJobRecord[] {
    return [...this.jobs.values()]
      .filter((j) => {
        if (projectId && j.projectId !== projectId) return false;
        return j.status === 'queued' || j.status === 'rendering';
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async cancelRenderJob(
    renderId: string,
  ): Promise<{ ok: boolean; status?: string; message?: string }> {
    const id = renderId.trim();
    if (!id) return { ok: false, message: '缺少任务编号' };
    const rec = this.jobs.get(id);
    if (!rec) {
      return { ok: false, message: '找不到导出任务' };
    }
    if (rec.status !== 'queued' && rec.status !== 'rendering') {
      return { ok: false, status: rec.status, message: '该导出任务已结束' };
    }
    this.cancelledJobIds.add(id);
    const child = this.activeProcs.get(id);
    if (child) {
      this.activeProcs.delete(id);
      killProcessTree(child);
    }
    const cancelledRec: ExportJobRecord = {
      ...rec,
      status: 'cancelled',
      etaTextZh: '已取消导出',
      error: '已由用户取消导出',
      finishedAt: new Date().toISOString(),
    };
    this.emitProgress(cancelledRec);
    await saveHistoryRecord(this.dataDir, cancelledRec);
    return { ok: true, status: 'cancelled' };
  }

  async estimateExportPreflight(params: ExportPreflightParams): Promise<ExportPreflightEstimate> {
    return estimateExportPreflight(this.dataDir, params);
  }

  readExportHistory(opts?: { limit?: number; projectId?: string }): ExportJobRecord[] {
    return readExportHistoryFromStore(this.dataDir, this.jobs, opts);
  }

  private async runRangedAudioMixToFile(
    plan: AudioMixPlan,
    outputPath: string,
    ffmpegPath: string,
    audioCodec: string,
    stripPrivacyMetadata = true,
  ): Promise<void> {
    const spec = buildFfmpegAudioFilterScript(plan);
    const scriptPath = path.join(tmpdir(), `zrjd2-audio-range-${randomUUID().slice(0, 8)}.txt`);
    await atomicWriteFile(scriptPath, spec.filterComplexScript);
    try {
      const filterFlag = await resolveFilterComplexFileFlag(ffmpegPath);
      const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
      if (spec.inputs.length === 0) {
        const lavfiGraph = spec.filterComplexScript.replace(/\[[^\]]+\]\s*$/, '');
        args.push('-f', 'lavfi', '-i', lavfiGraph);
      } else {
        for (const inp of spec.inputs) {
          args.push('-i', inp);
        }
        args.push(filterFlag, scriptPath, '-map', spec.outputLabel);
      }
      if (stripPrivacyMetadata) {
        args.push(...FFMPEG_PRIVACY_STRIP_ARGS);
      }
      args.push('-c:a', audioCodec, '-ar', String(plan.sampleRate), '-ac', '2', outputPath);

      const res = await execFileText(ffmpegPath, args, 300_000);
      if (res.exitCode !== 0 || !existsSync(outputPath)) {
        throw new Error(`混音范围导出失败 (${res.exitCode}): ${res.stderr}`);
      }
    } finally {
      await unlink(scriptPath).catch(() => {});
    }
  }

  async prepareAndRunExport(
    params: SubmitExportParams,
    existingRenderId?: string,
  ): Promise<HeadlessExportResult> {
    const renderId = existingRenderId ?? `exp-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const doc = params.projectDoc ?? (await readProject(params.projectId, this.dataDir));
    const timelineId = params.timelineId ?? doc.activeTimelineId;
    const timeline: TimelineDoc | undefined = doc.timelines[timelineId];
    if (!timeline) {
      throw new Error(`时间轴 "${timelineId}" 不存在。`);
    }

    const format: ExportFormat =
      params.format ?? (params.codec === 'mp3' || params.codec === 'wav' ? 'audio' : 'video');
    const codec: ExportCodec = params.codec ?? (format === 'audio' ? 'mp3' : 'h264');
    const hwPolicy: ExportHwPolicy = params.hw ?? 'auto';
    const forceCpuRender = Boolean(params.forceCpu || process.env.ZRJD_FORCE_CPU_RENDER === '1');
    const simulateGpuFailure = Boolean(
      params.simulateGpuFailure || process.env.ZRJD_SIMULATE_GPU_FAILURE === '1',
    );
    const simulateGpuLayerFailureKinds = parseSimulatedLayerFailureKinds(
      params.simulateGpuLayerFailureKinds ?? process.env.ZRJD_SIMULATE_GPU_LAYER_FAILURE,
    );
    const transparentBackground = Boolean(params.transparentBackground || codec === 'prores4444');
    const isolatedItemId = params.isolatedItemId?.trim() || undefined;
    const stripPrivacyMetadata = params.stripPrivacyMetadata !== false;
    const includeAudio = params.includeAudio !== false;

    const fps = params.fps && params.fps > 0 ? params.fps : timeline.fps;
    const timelineTotal = timelineDurationFrames(timeline);
    const startFrame = Math.max(
      0,
      Math.round(
        params.startFrame ??
          (typeof params.startSeconds === 'number' ? params.startSeconds * fps : 0),
      ),
    );
    const endFrameExclusive = Math.max(
      startFrame + 1,
      Math.round(
        params.endFrameExclusive ??
          (typeof params.endSeconds === 'number' ? params.endSeconds * fps : timelineTotal),
      ),
    );
    const totalFrames = Math.max(1, endFrameExclusive - startFrame);

    const { width, height } = resolveScaledDimensions(
      timeline.width,
      timeline.height,
      params.resolution,
      1,
    );

    const exportsRoot = getExportsRoot(this.dataDir);
    await mkdir(exportsRoot, { recursive: true });
    const ext =
      format === 'audio'
        ? codec
        : codec === 'vp8'
          ? 'webm'
          : codec === 'prores' || codec === 'prores4444'
            ? 'mov'
            : 'mp4';
    const safeName = (params.name?.trim() || `${doc.name}-${timelineId}-${renderId}`).replace(
      /[\\/:*?"<>|]/g,
      '_',
    );
    const outputPath = path.resolve(
      params.outputPath?.trim() || path.join(exportsRoot, `${safeName}.${ext}`),
    );
    await mkdir(path.dirname(outputPath), { recursive: true });

    const jobDir = path.join(getProjectCacheDir(doc.id, this.dataDir), 'headless-jobs', renderId);
    await mkdir(jobDir, { recursive: true });
    try {
      const createdAt = new Date().toISOString();
      const initialStage: ExportStage = format === 'audio' ? 'audio-mix' : 'video-encode';
      const initialStageIndex: 1 | 2 = format === 'audio' ? 2 : 1;
      let currentRecord: ExportJobRecord = {
        renderId,
        projectId: doc.id,
        timelineId,
        format,
        codec,
        status: 'rendering',
        stage: initialStage,
        stageIndex: initialStageIndex,
        etaTextZh: format === 'audio' ? '正在混音并生成音频文件…' : '正在准备画面与音轨数据…',
        progress: 0,
        currentFrame: 0,
        totalFrames,
        startFrame,
        endFrameExclusive,
        width,
        height,
        fps,
        outputPath,
        transparentBackground,
        stripPrivacyMetadata,
        createdAt,
        saveToMediaPool: params.saveToMediaPool,
      };
      currentRecord = this.emitProgress(currentRecord);
      syncExportJobToIndex(this.dataDir, currentRecord);

      const hw = await probeHwPolicy();
      const audioMixPlan = includeAudio
        ? planAudioMix(doc, timelineId, {
            rangeStartFrame: startFrame,
            rangeEndFrame: endFrameExclusive,
            sampleRate: 48_000,
          })
        : {
            timelineId,
            fps,
            rangeStartFrame: startFrame,
            rangeEndFrame: endFrameExclusive,
            durationSec: totalFrames / Math.max(1, fps),
            sampleRate: 48_000,
            segments: [],
          };

      // Audio-only fast path via AudioMixPlanner
      if (format === 'audio') {
        const t0 = Date.now();
        try {
          currentRecord = this.emitProgress(
            { ...currentRecord, progress: 0.25 },
            { stage: 'audio-mix', stageIndex: 2, etaTextZh: '正在提取与混合时间轴音轨…' },
          );
          const audioCodec = codec === 'wav' ? 'pcm_s16le' : 'libmp3lame';
          if (startFrame === 0 && endFrameExclusive >= timelineTotal) {
            await mixAudioToFile(doc, outputPath, timelineId, {
              ffmpegPath: hw.ffmpegPath,
              audioCodec,
              stripPrivacyMetadata,
            });
          } else {
            await this.runRangedAudioMixToFile(
              audioMixPlan,
              outputPath,
              hw.ffmpegPath,
              audioCodec,
              stripPrivacyMetadata,
            );
          }
          currentRecord = this.emitProgress(
            { ...currentRecord, progress: 0.9 },
            { stage: 'mux-qc', stageIndex: 3, etaTextZh: '正在封装音频并校验完整性…' },
          );
          const st = await stat(outputPath);
          const probe = await probeMedia(outputPath, fps, hw.ffprobePath).catch(() => undefined);
          let mediaPoolInfo: { asset: MediaAsset; status: 'added' | 'duplicate' } | undefined;
          if (params.saveToMediaPool === true) {
            mediaPoolInfo = await saveOutputToMediaPool(
              this.dataDir,
              doc.id,
              outputPath,
              fps,
              hw.ffprobePath,
              probe,
            );
          }
          const finishedAt = new Date().toISOString();
          const durationMs = Date.now() - t0;
          const result: HeadlessExportResult = {
            ok: true,
            jobId: renderId,
            kind: 'export',
            renderBackend: 'cpu-fallback',
            startedAt: createdAt,
            finishedAt,
            durationMs,
            outputPath,
            bytes: st.size,
            fps,
            frameCount: totalFrames,
            audioCodecUsed: codec,
            hwEncodeUsed: false,
            probe,
            ...(mediaPoolInfo
              ? {
                  mediaPoolAssetId: mediaPoolInfo.asset.id,
                  mediaPoolStatus: mediaPoolInfo.status,
                  mediaPoolAsset: mediaPoolInfo.asset,
                }
              : {}),
          };
          const completedRec: ExportJobRecord = {
            ...currentRecord,
            status: 'completed',
            stage: 'mux-qc',
            stageIndex: 3,
            etaTextZh: '导出已完成',
            progress: 1,
            currentFrame: totalFrames,
            bytes: st.size,
            durationMs,
            renderBackend: 'cpu-fallback',
            hwEncodeUsed: false,
            finishedAt,
            ...(mediaPoolInfo
              ? {
                  mediaPoolAssetId: mediaPoolInfo.asset.id,
                  mediaPoolStatus: mediaPoolInfo.status,
                }
              : {}),
          };
          this.emitProgress(completedRec);
          await saveHistoryRecord(this.dataDir, completedRec);
          return result;
        } catch (err) {
          if (this.cancelledJobIds.has(renderId)) {
            return {
              ok: false,
              jobId: renderId,
              kind: 'export',
              renderBackend: 'cpu-fallback',
              startedAt: createdAt,
              finishedAt: new Date().toISOString(),
              durationMs: 0,
              outputPath,
              bytes: 0,
              fps,
              frameCount: totalFrames,
              error: '已由用户取消导出',
            };
          }
          const message = err instanceof Error ? err.message : String(err);
          const failedRec: ExportJobRecord = {
            ...currentRecord,
            status: 'failed',
            etaTextZh: '导出失败',
            error: message,
            finishedAt: new Date().toISOString(),
          };
          this.emitProgress(failedRec);
          await saveHistoryRecord(this.dataDir, failedRec);
          throw err;
        }
      }

      // Write draft-aware project snapshot for Electron headless worker
      const projectFilePath = path.join(jobDir, 'project.snapshot.json');
      await atomicWriteFile(projectFilePath, JSON.stringify(doc, null, 2));

      let audioFilterScriptPath: string | undefined;
      let audioInputPaths: string[] | undefined;
      let audioOutputPad: string | undefined;
      let audioPremixPath: string | undefined;
      if (includeAudio && audioMixPlan.segments.length > 0) {
        const spec = buildFfmpegAudioFilterScript(audioMixPlan);
        audioFilterScriptPath = path.join(jobDir, 'audio-filter.txt');
        await atomicWriteFile(audioFilterScriptPath, spec.filterComplexScript);
        audioInputPaths = spec.inputs;
        audioOutputPad = spec.outputLabel;

        // Pre-mix timeline audio into a single lossless WAV before spawning the video encoder,
        // preventing multi-input `amix` filtergraphs from stalling while waiting on video `pipe:0`.
        const premixTarget = path.join(jobDir, 'audio-premix.wav');
        const filterFlag = await resolveFilterComplexFileFlag(hw.ffmpegPath);
        const premixArgs: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
        if (spec.inputs.length === 0) {
          const lavfiGraph = spec.filterComplexScript.replace(/\[[^\]]+\]\s*$/, '');
          premixArgs.push('-f', 'lavfi', '-i', lavfiGraph);
        } else {
          for (const inp of spec.inputs) {
            premixArgs.push('-i', inp);
          }
          premixArgs.push(filterFlag, audioFilterScriptPath, '-map', spec.outputLabel);
        }
        if (stripPrivacyMetadata) {
          premixArgs.push(...FFMPEG_PRIVACY_STRIP_ARGS);
        }
        premixArgs.push(
          '-c:a',
          'pcm_s16le',
          '-ar',
          String(audioMixPlan.sampleRate),
          '-ac',
          '2',
          premixTarget,
        );
        const premixRes = await execFileText(hw.ffmpegPath, premixArgs, 300_000);
        if (premixRes.exitCode !== 0 || !existsSync(premixTarget)) {
          throw new Error(`预混音导出失败 (${premixRes.exitCode}): ${premixRes.stderr}`);
        }
        audioPremixPath = premixTarget;
      }

      const isProRes = codec === 'prores' || codec === 'prores4444';
      const fallbackVideoEncoder = isProRes
        ? 'prores_ks'
        : codec === 'hevc'
          ? 'libx265'
          : codec === 'vp8'
            ? 'libvpx'
            : 'libx264';
      const selectedVideoEncoder = isProRes
        ? 'prores_ks'
        : hwPolicy === 'off'
          ? fallbackVideoEncoder
          : codec === 'hevc'
            ? hw.hwEncodeHevc
            : codec === 'vp8'
              ? 'libvpx'
              : hw.hwEncodeH264;

      const resultPath = path.join(jobDir, 'result.json');
      const progressPath = path.join(jobDir, 'progress.json');
      const jobPath = path.join(jobDir, 'job.json');

      const job: HeadlessExportJobVideo = {
        schemaVersion: '2.0.0',
        jobId: renderId,
        kind: 'export',
        projectId: doc.id,
        projectFilePath,
        timelineId,
        dataDir: this.dataDir,
        resultPath,
        progressPath,
        forceCpuRender,
        simulateGpuFailure,
        ...(simulateGpuLayerFailureKinds ? { simulateGpuLayerFailureKinds } : {}),
        ...(params.simulateGpuFrameFailureRange
          ? { simulateGpuFrameFailureRange: params.simulateGpuFrameFailureRange }
          : {}),
        createdAt,
        outputPath,
        format,
        codec,
        hwPolicy,
        width,
        height,
        fps,
        startFrame,
        endFrameExclusive,
        ...(params.videoBitrate ? { videoBitrate: params.videoBitrate } : {}),
        ...(params.audioBitrate ? { audioBitrate: params.audioBitrate } : {}),
        ffmpegPath: hw.ffmpegPath,
        ffprobePath: hw.ffprobePath,
        selectedVideoEncoder,
        fallbackVideoEncoder,
        selectedAudioEncoder: hw.audioEncoder,
        hwDecodeMethods: hw.hwDecode,
        audioMixPlan,
        ...(audioFilterScriptPath ? { audioFilterScriptPath } : {}),
        ...(audioInputPaths ? { audioInputPaths } : {}),
        ...(audioOutputPad ? { audioOutputPad } : {}),
        ...(audioPremixPath ? { audioPremixPath } : {}),
        transparentBackground,
        ...(isolatedItemId ? { isolatedItemId } : {}),
        stripPrivacyMetadata,
        includeAudio,
      };
      await atomicWriteFile(jobPath, JSON.stringify(job, null, 2));

      const defaultTimeout = Math.max(120_000, totalFrames * 250);
      const encodeStartedAt = Date.now();
      try {
        const res = await spawnElectronHeadless({
          dataDir: this.dataDir,
          jobPath,
          job,
          timeoutMs: params.timeoutMs ?? defaultTimeout,
          activeProcs: this.activeProcs,
          cancelledJobIds: this.cancelledJobIds,
          onProgress: (prog) => {
            const cur = this.jobs.get(renderId);
            if (cur && cur.status === 'rendering') {
              const elapsedSec = (Date.now() - encodeStartedAt) / 1000;
              const doneFrames = Math.max(0, prog.frame);
              const etaSec =
                doneFrames >= 2 && elapsedSec > 0.2
                  ? (elapsedSec / doneFrames) * Math.max(0, totalFrames - doneFrames)
                  : Math.max(1, (totalFrames / Math.max(1, fps)) * 0.6);
              const scaledProgress = Math.min(0.9, Math.max(0.02, prog.progress * 0.9));
              this.emitProgress(
                {
                  ...cur,
                  progress: scaledProgress,
                  currentFrame: prog.frame,
                  ...(prog.renderBackend ? { renderBackend: prog.renderBackend } : {}),
                },
                {
                  stage: 'video-encode',
                  stageIndex: 1,
                  etaTextZh: formatEtaTextZh(etaSec),
                },
              );
            }
          },
        });

        const curAfterEncode = this.jobs.get(renderId) ?? currentRecord;
        this.emitProgress(
          {
            ...curAfterEncode,
            progress: 0.93,
            currentFrame: totalFrames,
            renderBackend: res.renderBackend,
          },
          {
            stage: 'audio-mix',
            stageIndex: 2,
            etaTextZh: '正在核对音轨混音与同步参数…',
          },
        );

        this.emitProgress(
          {
            ...curAfterEncode,
            progress: 0.97,
            currentFrame: totalFrames,
            renderBackend: res.renderBackend,
          },
          {
            stage: 'mux-qc',
            stageIndex: 3,
            etaTextZh: '正在完成封装与文件完整性校验…',
          },
        );

        const probe =
          res.probe ??
          (existsSync(outputPath)
            ? await probeMedia(outputPath, fps, hw.ffprobePath).catch(() => undefined)
            : undefined);
        const bytes = res.bytes ?? (existsSync(outputPath) ? (await stat(outputPath)).size : 0);
        let mediaPoolInfo: { asset: MediaAsset; status: 'added' | 'duplicate' } | undefined;
        if (params.saveToMediaPool === true && existsSync(outputPath)) {
          mediaPoolInfo = await saveOutputToMediaPool(
            this.dataDir,
            doc.id,
            outputPath,
            fps,
            hw.ffprobePath,
            probe,
          );
        }
        const enriched: HeadlessExportResult = {
          ...res,
          bytes,
          ...(probe ? { probe } : {}),
          ...(mediaPoolInfo
            ? {
                mediaPoolAssetId: mediaPoolInfo.asset.id,
                mediaPoolStatus: mediaPoolInfo.status,
                mediaPoolAsset: mediaPoolInfo.asset,
              }
            : {}),
        };
        const completedRec: ExportJobRecord = {
          ...currentRecord,
          status: 'completed',
          stage: 'mux-qc',
          stageIndex: 3,
          etaTextZh: '导出已完成',
          progress: 1,
          currentFrame: totalFrames,
          bytes,
          durationMs: res.durationMs,
          renderBackend: res.renderBackend,
          fallbackReason: res.fallbackReason,
          videoCodecUsed: res.videoCodecUsed ?? selectedVideoEncoder,
          hwEncodeUsed: res.hwEncodeUsed ?? selectedVideoEncoder !== fallbackVideoEncoder,
          finishedAt: res.finishedAt,
          ...(mediaPoolInfo
            ? {
                mediaPoolAssetId: mediaPoolInfo.asset.id,
                mediaPoolStatus: mediaPoolInfo.status,
              }
            : {}),
        };
        this.emitProgress(completedRec);
        await saveHistoryRecord(this.dataDir, completedRec);
        return enriched;
      } catch (err) {
        if (this.cancelledJobIds.has(renderId)) {
          return {
            ok: false,
            jobId: renderId,
            kind: 'export',
            renderBackend: 'webgl2',
            startedAt: createdAt,
            finishedAt: new Date().toISOString(),
            durationMs: 0,
            outputPath,
            bytes: 0,
            fps,
            frameCount: totalFrames,
            error: '已由用户取消导出',
          };
        }
        const message = err instanceof Error ? err.message : String(err);
        const failedRec: ExportJobRecord = {
          ...currentRecord,
          status: 'failed',
          etaTextZh: '导出失败',
          error: message,
          finishedAt: new Date().toISOString(),
        };
        this.emitProgress(failedRec);
        await saveHistoryRecord(this.dataDir, failedRec);
        throw err;
      } finally {
        if (audioPremixPath) {
          await unlink(audioPremixPath).catch(() => {});
        }
      }
    } finally {
      if (process.env.ZRJD2_KEEP_HEADLESS_JOB_DIR !== '1') {
        await rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  submitRenderJob(params: SubmitExportParams): ExportJobRecord {
    const renderId = `exp-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const format: ExportFormat =
      params.format ?? (params.codec === 'mp3' || params.codec === 'wav' ? 'audio' : 'video');
    const stub: ExportJobRecord = {
      renderId,
      projectId: params.projectId,
      timelineId: params.timelineId ?? 'main',
      format,
      codec: params.codec ?? (format === 'audio' ? 'mp3' : 'h264'),
      status: 'queued',
      stage: format === 'audio' ? 'audio-mix' : 'video-encode',
      stageIndex: format === 'audio' ? 2 : 1,
      etaTextZh: '任务已提交，正在排队启动…',
      progress: 0,
      currentFrame: 0,
      totalFrames: 0,
      startFrame: params.startFrame ?? 0,
      endFrameExclusive: params.endFrameExclusive ?? 0,
      width: 1920,
      height: 1080,
      fps: params.fps ?? 30,
      outputPath: params.outputPath ?? '',
      createdAt: new Date().toISOString(),
      saveToMediaPool: params.saveToMediaPool,
    };
    const emitted = this.emitProgress(stub);
    syncExportJobToIndex(this.dataDir, emitted);

    void this.prepareAndRunExport(params, renderId).catch(() => {
      // recorded into this.jobs by prepareAndRunExport
    });
    return emitted;
  }

  async trackExport(opts: {
    action: 'status' | 'wait';
    renderIds?: string;
    latest?: boolean;
    onlyActive?: boolean;
    timelineId?: string;
    timeoutSeconds?: number;
  }): Promise<{ jobs: ExportJobRecord[]; waitExpired?: boolean }> {
    const pickJobs = (): ExportJobRecord[] => {
      const all = this.readExportHistory({ limit: 100 });
      if (opts.renderIds?.trim()) {
        const prefixes = opts.renderIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        return all.filter((j) =>
          prefixes.some((p) => j.renderId === p || j.renderId.startsWith(p)),
        );
      }
      const filtered = all.filter((j) => {
        if (opts.timelineId && !j.timelineId.startsWith(opts.timelineId)) return false;
        if (opts.onlyActive && j.status !== 'queued' && j.status !== 'rendering') return false;
        return true;
      });
      if (opts.latest !== false) {
        return filtered.length ? [filtered[0]!] : [];
      }
      return filtered;
    };

    if (opts.action === 'status') {
      return { jobs: pickJobs() };
    }

    const timeoutMs = Math.max(0, Math.min(3600, opts.timeoutSeconds ?? 20)) * 1000;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const jobs = pickJobs();
      if (
        !jobs.length ||
        jobs.every((j) => j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled')
      ) {
        return { jobs, waitExpired: false };
      }
      if (Date.now() >= deadline) {
        return { jobs, waitExpired: true };
      }
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  async renderFrames(params: RenderFramesParams): Promise<HeadlessExportResult> {
    return renderTimelineFrames({
      dataDir: this.dataDir,
      params,
      spawnHeadless: (jobPath, job, timeoutMs) =>
        spawnElectronHeadless({
          dataDir: this.dataDir,
          jobPath,
          job,
          timeoutMs,
          activeProcs: this.activeProcs,
          cancelledJobIds: this.cancelledJobIds,
        }),
    });
  }

  async extractAssetFrames(opts: {
    srcPath: string;
    fps?: number;
    durationInFrames?: number;
    sourceStartFrame?: number;
    sourceDurationInFrames?: number;
    sourceTimesMs?: readonly number[];
    frames?: readonly number[];
    seconds?: readonly number[];
    fromSeconds?: number;
    toSeconds?: number;
    count?: number;
    outputDir?: string;
  }): Promise<{
    ok: true;
    srcPath: string;
    outputDir: string;
    files: ExportedFrameFileInfo[];
    gridPath?: string;
  }> {
    return extractAssetFramesFromMedia(opts);
  }

  async verifyExport(opts: {
    renderId?: string;
    src?: string;
    outputPath?: string;
    projectId?: string;
    timelineId?: string;
    contactSheetPath?: string;
  }): Promise<VerifyExportResult> {
    return verifyExportedFile({
      dataDir: this.dataDir,
      history: this.readExportHistory({ limit: 200 }),
      ...opts,
    });
  }

  detectJianyingDraftRoots(): JianyingDraftRootInfo[] {
    return detectJianyingDraftRoots();
  }

  async exportSubtitles(opts: {
    projectId: string;
    projectDoc?: ProjectDoc;
    timelineId?: string;
    trackId?: string;
    format?: 'srt' | 'txt';
    outputPath?: string;
    name?: string;
  }): Promise<SubtitleExportResult & { renderId: string }> {
    const t0 = Date.now();
    const doc = opts.projectDoc ?? (await readProject(opts.projectId, this.dataDir));
    const timelineId = opts.timelineId ?? doc.activeTimelineId;
    const timeline = doc.timelines[timelineId];
    if (!timeline) {
      throw new Error(`时间轴 "${timelineId}" 不存在。`);
    }
    const format: 'srt' | 'txt' = opts.format === 'txt' ? 'txt' : 'srt';
    const renderId = `sub-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const exportsRoot = getExportsRoot(this.dataDir);
    await mkdir(exportsRoot, { recursive: true });
    const safeName = (opts.name?.trim() || `${doc.name}-${timelineId}-subtitles`).replace(
      /[\\/:*?"<>|]/g,
      '_',
    );
    const outputPath = path.resolve(
      opts.outputPath?.trim() || path.join(exportsRoot, `${safeName}.${format}`),
    );
    const res = await exportSubtitlesFromTimeline(timeline, {
      trackId: opts.trackId,
      format,
      outputPath,
    });
    const now = new Date().toISOString();
    const totalFrames = timelineDurationFrames(timeline);
    await saveHistoryRecord(this.dataDir, {
      renderId,
      projectId: doc.id,
      timelineId,
      format: 'subtitle',
      codec: format,
      status: 'completed',
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      startFrame: 0,
      endFrameExclusive: totalFrames,
      width: timeline.width,
      height: timeline.height,
      fps: timeline.fps,
      outputPath: res.outputPath,
      bytes: res.bytes,
      durationMs: Date.now() - t0,
      createdAt: now,
      finishedAt: now,
    });
    return { ...res, renderId };
  }

  async exportFcpxml(opts: {
    projectId: string;
    projectDoc?: ProjectDoc;
    timelineId?: string;
    outputPath?: string;
    overlayMovPath?: string;
    nleFormat?: 'fcp_xml' | 'fcp_xml_resolve';
    title?: string;
    name?: string;
  }): Promise<FcpxmlExportResult & { renderId: string }> {
    const t0 = Date.now();
    const doc = opts.projectDoc ?? (await readProject(opts.projectId, this.dataDir));
    const timelineId = opts.timelineId ?? doc.activeTimelineId;
    const timeline = doc.timelines[timelineId];
    if (!timeline) {
      throw new Error(`时间轴 "${timelineId}" 不存在。`);
    }
    const renderId = `xml-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const exportsRoot = getExportsRoot(this.dataDir);
    await mkdir(exportsRoot, { recursive: true });
    const safeName = (opts.name?.trim() || `${doc.name}-${timelineId}`).replace(
      /[\\/:*?"<>|]/g,
      '_',
    );
    const outputPath = path.resolve(
      opts.outputPath?.trim() || path.join(exportsRoot, `${safeName}.fcpxml`),
    );
    const res = await exportTimelineToFcpxml(doc, timelineId, {
      outputPath,
      overlayMovPath: opts.overlayMovPath,
      nleFormat: opts.nleFormat,
      title: opts.title,
    });
    const now = new Date().toISOString();
    const totalFrames = timelineDurationFrames(timeline);
    await saveHistoryRecord(this.dataDir, {
      renderId,
      projectId: doc.id,
      timelineId,
      format: 'fcpxml',
      codec: 'fcpxml',
      status: 'completed',
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      startFrame: 0,
      endFrameExclusive: totalFrames,
      width: timeline.width,
      height: timeline.height,
      fps: timeline.fps,
      outputPath: res.outputPath,
      bytes: res.bytes,
      durationMs: Date.now() - t0,
      createdAt: now,
      finishedAt: now,
    });
    return { ...res, renderId };
  }

  async exportJianyingDraft(opts: {
    projectId: string;
    projectDoc?: ProjectDoc;
    timelineId?: string;
    draftRootDir?: string;
    draftName?: string;
  }): Promise<JianyingDraftExportResult & { renderId: string }> {
    const t0 = Date.now();
    const doc = opts.projectDoc ?? (await readProject(opts.projectId, this.dataDir));
    const timelineId = opts.timelineId ?? doc.activeTimelineId;
    const timeline = doc.timelines[timelineId];
    if (!timeline) {
      throw new Error(`时间轴 "${timelineId}" 不存在。`);
    }
    const renderId = `jy-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const res = await exportTimelineToJianyingDraft(doc, timelineId, {
      draftRootDir: opts.draftRootDir,
      draftName: opts.draftName,
    });
    const now = new Date().toISOString();
    const totalFrames = timelineDurationFrames(timeline);
    const contentStat = await stat(res.draftContentPath).catch(() => null);
    await saveHistoryRecord(this.dataDir, {
      renderId,
      projectId: doc.id,
      timelineId,
      format: 'jianying',
      codec: 'jianying',
      status: 'completed',
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      startFrame: 0,
      endFrameExclusive: totalFrames,
      width: timeline.width,
      height: timeline.height,
      fps: timeline.fps,
      outputPath: res.draftPath,
      bytes: contentStat?.size ?? 0,
      durationMs: Date.now() - t0,
      createdAt: now,
      finishedAt: now,
    });
    return { ...res, renderId };
  }

  async estimateProjectPackage(opts: {
    projectId: string;
    projectDoc?: ProjectDoc;
    scope?: ProjectPackageScope;
    includeVersions?: boolean;
  }): Promise<ProjectPackageEstimate> {
    return estimateProjectPackageCore({
      projectId: opts.projectId,
      projectDoc: opts.projectDoc,
      dataDir: this.dataDir,
      scope: opts.scope,
      includeVersions: opts.includeVersions,
    });
  }

  async exportProjectPackage(opts: {
    projectId: string;
    projectDoc?: ProjectDoc;
    outputPath?: string;
    scope?: ProjectPackageScope;
    includeVersions?: boolean;
    appVersion?: string;
    name?: string;
    onProgress?: (ev: ProjectPackageProgressEvent) => void;
  }): Promise<ExportProjectPackageResult & { renderId: string }> {
    const t0 = Date.now();
    const doc = opts.projectDoc ?? (await readProject(opts.projectId, this.dataDir));
    const renderId = `pkg-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const exportsRoot = getExportsRoot(this.dataDir);
    await mkdir(exportsRoot, { recursive: true });
    const safeName = (opts.name?.trim() || doc.name).replace(/[\\/:*?"<>|]/g, '_');
    let outputPath = path.resolve(
      opts.outputPath?.trim() || path.join(exportsRoot, `${safeName}.${PROJECT_PACKAGE_EXT}`),
    );
    if (!outputPath.toLowerCase().endsWith(`.${PROJECT_PACKAGE_EXT}`)) {
      outputPath = `${outputPath}.${PROJECT_PACKAGE_EXT}`;
    }

    const res = await exportProjectPackageCore({
      projectId: doc.id,
      projectDoc: doc,
      outputPath,
      dataDir: this.dataDir,
      scope: opts.scope,
      includeVersions: opts.includeVersions,
      appVersion: opts.appVersion,
      onProgress: opts.onProgress,
    });

    const now = new Date().toISOString();
    const timeline = doc.timelines[doc.activeTimelineId] ?? Object.values(doc.timelines)[0];
    const totalFrames = timeline ? timelineDurationFrames(timeline) : 0;
    await saveHistoryRecord(this.dataDir, {
      renderId,
      projectId: doc.id,
      timelineId: timeline?.id ?? doc.activeTimelineId,
      format: 'project_package',
      codec: 'sparkcut',
      status: 'completed',
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      startFrame: 0,
      endFrameExclusive: totalFrames,
      width: timeline?.width ?? 0,
      height: timeline?.height ?? 0,
      fps: timeline?.fps ?? 30,
      outputPath: res.outputPath,
      bytes: res.bytes,
      durationMs: Date.now() - t0,
      createdAt: now,
      finishedAt: now,
    });
    return { ...res, renderId };
  }

  dispose(): void {
    for (const [id, proc] of this.activeProcs) {
      killProcessTree(proc);
      this.activeProcs.delete(id);
    }
  }
}
