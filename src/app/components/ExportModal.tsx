import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Captions,
  CheckCircle2,
  Clapperboard,
  Clock,
  FileCode2,
  Film,
  FolderOpen,
  HardDrive,
  History,
  Layers,
  Music,
  Package,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import { timelineTrackIds, trackKindOf } from '../../core/schema';
import type { ProjectDoc, TimelineDoc, TimelineItem } from '../../core/types';
import type { HwPolicy } from '../../platform/types';
import type {
  ExportJobRecord,
  ExportPreflightEstimate,
  ExportProgressEvent,
  ExportResolution,
} from '../../server/HeadlessExportRunner';
import { useT } from '../i18n/locale';
import type { VerifyExportResult } from '../types';
import { ModalShell } from './ui/ModalShell';
import { SegmentedTabsContainer, SlideTabPanel } from './ui/SegmentedTabs';
import { formatExportFallbackReason } from '../utils/fallbackCopy';
import { formatBytes } from '../utils/format';
import { ExportHistoryModal } from './ExportHistoryModal';
import { VideoExportTab } from './export/VideoExportTab';
import { AudioExportTab } from './export/AudioExportTab';
import { AlphaExportTab } from './export/AlphaExportTab';
import { SubtitlesExportTab } from './export/SubtitlesExportTab';
import { FcpxmlExportTab } from './export/FcpxmlExportTab';
import { JianyingExportTab } from './export/JianyingExportTab';
import { ProjectPackageExportTab } from './export/ProjectPackageExportTab';
import type {
  ProjectPackageEstimate,
  ProjectPackageProgressEvent,
  ProjectPackageScope,
} from '../../export/projectPackage';
import {
  buildExportStageSteps,
  computeLocalFallbackPreflight,
  countTrackCues,
  defaultJianyingCandidates,
  formatElapsedText,
  isAudioOnlyExportJob,
  renderTabularNums,
  resolveExportOutputExtension,
  syncOutputPathExtension,
  type AlphaScope,
  type AudioCodecOption,
  type BitrateMode,
  type ExportTabId,
  type HwAccelMode,
  type JianyingRootCandidate,
  type NleFormatOption,
  type SubtitleExportFormat,
  type VideoCodecOption,
} from './export/exportModalUtils';

interface ExportModalProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  hwPolicy: HwPolicy | null;
  selectedItemId?: string | null;
  onClose: () => void;
}

export function ExportModal({
  project,
  timeline,
  hwPolicy,
  selectedItemId,
  onClose,
}: ExportModalProps) {
  const { tt } = useT();
  const [tab, setTab] = useState<ExportTabId>('video');
  const [showHistory, setShowHistory] = useState(false);

  // Tab 1: Video
  const [videoCodec, setVideoCodec] = useState<VideoCodecOption>('h264');
  const [resolution, setResolution] = useState<ExportResolution>('1080p');
  const [fps, setFps] = useState<number>(timeline.fps || 30);
  const [bitrateMode, setBitrateMode] = useState<BitrateMode>('auto');
  const [customBitrateMbps, setCustomBitrateMbps] = useState<number>(16);
  const [hw, setHw] = useState<HwAccelMode>('auto');

  // Tab 2: Audio
  const [audioCodec, setAudioCodec] = useState<AudioCodecOption>('mp3');

  // Tab 3: Transparent Alpha (ProRes 4444)
  const effectiveSelectedId =
    selectedItemId ?? timeline.selectedId ?? timeline.selectedIds?.[0] ?? null;
  const selectedVisualItem: TimelineItem | null = useMemo(() => {
    if (!effectiveSelectedId) return null;
    const it = timeline.items[effectiveSelectedId];
    if (!it) return null;
    if (it.kind === 'audio' || it.kind === 'captions' || it.kind === 'camera' || it.kind === 'mosaic') {
      return null;
    }
    return it;
  }, [timeline, effectiveSelectedId]);

  const [alphaScope, setAlphaScope] = useState<AlphaScope>(
    selectedVisualItem ? 'selected' : 'all',
  );
  const [alphaIncludeAudio, setAlphaIncludeAudio] = useState(false);

  // Tab 4: Subtitles
  const captionTracks = useMemo(() => {
    const ids = timelineTrackIds(timeline).filter((id) => trackKindOf(timeline, id) === 'caption');
    if (ids.length === 0 && timeline.captions) return ['C1'];
    return ids;
  }, [timeline]);
  const [subTrackId, setSubTrackId] = useState<string>(captionTracks[0] ?? 'C1');
  const [subFormat, setSubFormat] = useState<SubtitleExportFormat>('srt');

  // Tab 5: FCPXML
  const [nleFormat, setNleFormat] = useState<NleFormatOption>('fcp_xml');
  const [fcpxmlIncludeAlpha, setFcpxmlIncludeAlpha] = useState(false);

  // Tab 6: Jianying Draft
  const [jyDraftName, setJyDraftName] = useState(`${project.name}-${timeline.name}`);
  const [jyRoots, setJyRoots] = useState<JianyingRootCandidate[]>(() =>
    defaultJianyingCandidates(window.zrjdApi.platform),
  );
  const [jyRootChoice, setJyRootChoice] = useState<string>('auto');
  const [jyCustomDir, setJyCustomDir] = useState<string>('');

  // Tab 7: SparkCut Project Package (.sparkcut)
  const [pkgScope, setPkgScope] = useState<ProjectPackageScope>('all');
  const [pkgIncludeVersions, setPkgIncludeVersions] = useState(false);
  const [pkgEstimate, setPkgEstimate] = useState<ProjectPackageEstimate | null>(null);
  const [pkgEstimating, setPkgEstimating] = useState(false);
  const [pkgProgress, setPkgProgress] = useState<ProjectPackageProgressEvent | null>(null);

  // Shared settings & output path
  const [outputPath, setOutputPath] = useState('');
  const [stripPrivacyMetadata, setStripPrivacyMetadata] = useState(true);
  const [autoQaAfterExport, setAutoQaAfterExport] = useState(false);

  // Execution state
  const [renderId, setRenderId] = useState<string | null>(null);
  const [jobState, setJobState] = useState<ExportJobRecord | null>(null);
  const [progressEvent, setProgressEvent] = useState<ExportProgressEvent | null>(null);
  const [reconnectedMidExport, setReconnectedMidExport] = useState(false);
  const [preflight, setPreflight] = useState<ExportPreflightEstimate | null>(null);
  const [completedFilePath, setCompletedFilePath] = useState<string | null>(null);
  const [completedSummary, setCompletedSummary] = useState<string | null>(null);
  const [verifyResult, setVerifyResult] = useState<VerifyExportResult | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const autoQaTriggeredRef = useRef<string | null>(null);
  const renderIdRef = useRef<string | null>(null);
  const progressCardRef = useRef<HTMLDivElement | null>(null);
  renderIdRef.current = renderId;

  useEffect(() => {
    let cancelled = false;
    void window.zrjdApi
      .getAppSettings?.()
      .then((cfg) => {
        if (cancelled || !cfg) return;
        if (typeof cfg.stripPrivacyMetadata === 'boolean') {
          setStripPrivacyMetadata(cfg.stripPrivacyMetadata);
        }
        if (typeof cfg.autoQaAfterExport === 'boolean') {
          setAutoQaAfterExport(cfg.autoQaAfterExport);
        }
      })
      .catch(() => {});

    const detectFn = window.zrjdApi?.detectJianyingDraftRoots;
    if (typeof detectFn === 'function') {
      void detectFn()
        .then((res) => {
          if (cancelled || !res) return;
          const list = Array.isArray(res) ? res : res.roots;
          if (Array.isArray(list) && list.length > 0) {
            setJyRoots(list);
          }
        })
        .catch(() => {});
    } else {
      void window.zrjdApi
        .executeTool('detect_jianying_draft_roots', {})
        .then((res) => {
          if (cancelled) return;
          const list = (res as { roots?: JianyingRootCandidate[] }).roots;
          if (Array.isArray(list) && list.length > 0) {
            setJyRoots(list);
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!captionTracks.includes(subTrackId)) {
      setSubTrackId(captionTracks[0] ?? 'C1');
    }
  }, [captionTracks, subTrackId]);

  useEffect(() => {
    let cancelled = false;
    const getActiveFn = window.zrjdApi?.getActiveExportJobs;
    if (typeof getActiveFn === 'function') {
      void getActiveFn(project.id)
        .then((jobs) => {
          if (cancelled || !Array.isArray(jobs) || jobs.length === 0) return;
          const active = jobs[0]!;
          setRenderId(active.renderId);
          setJobState(active);
          setReconnectedMidExport(true);
          if (active.format === 'audio') {
            setTab('audio');
          } else if (active.transparentBackground) {
            setTab('alpha');
          } else {
            setTab('video');
          }
        })
        .catch(() => {});
    }

    const onProgFn = window.zrjdApi?.onExportProgress;
    const unsubProgress =
      typeof onProgFn === 'function'
        ? onProgFn((ev) => {
            if (cancelled || !ev) return;
            const curId = renderIdRef.current;
            const matchesCurrent = curId
              ? ev.renderId === curId
              : ev.projectId === project.id && (ev.status === 'queued' || ev.status === 'rendering');
            if (!matchesCurrent) return;
            if (!curId) {
              setRenderId(ev.renderId);
              setReconnectedMidExport(true);
            }
            setProgressEvent(ev);
            setJobState((prev) => ({
              renderId: ev.renderId,
              projectId: ev.projectId,
              timelineId: ev.timelineId,
              format: prev?.format ?? (tab === 'audio' ? 'audio' : 'video'),
              codec: prev?.codec ?? (tab === 'audio' ? audioCodec : tab === 'alpha' ? 'prores4444' : videoCodec),
              status: ev.status,
              stage: ev.stage,
              stageIndex: ev.stageIndex,
              etaTextZh: ev.etaTextZh,
              progress: ev.progress,
              currentFrame: ev.currentFrame,
              totalFrames: ev.totalFrames,
              startFrame: prev?.startFrame ?? 0,
              endFrameExclusive: prev?.endFrameExclusive ?? ev.totalFrames,
              width: prev?.width ?? timeline.width,
              height: prev?.height ?? timeline.height,
              fps: prev?.fps ?? fps,
              outputPath: ev.outputPath ?? prev?.outputPath ?? '',
              renderBackend: ev.renderBackend ?? prev?.renderBackend,
              fallbackReason: ev.fallbackReason ?? prev?.fallbackReason,
              bytes: ev.bytes ?? prev?.bytes,
              error: ev.error ?? prev?.error,
              videoCodecUsed: prev?.videoCodecUsed,
              hwEncodeUsed: prev?.hwEncodeUsed,
              createdAt: ev.createdAt ?? prev?.createdAt ?? ev.updatedAt,
              finishedAt:
                prev?.finishedAt ??
                (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'cancelled'
                  ? ev.updatedAt
                  : undefined),
            }));
          })
        : undefined;

    return () => {
      cancelled = true;
      unsubProgress?.();
    };
  }, [project.id]);

  useEffect(() => {
    if (tab !== 'video' && tab !== 'audio' && tab !== 'alpha') {
      setPreflight(null);
      return;
    }
    let cancelled = false;
    const estFn = window.zrjdApi?.estimateExportPreflight;
    if (typeof estFn !== 'function') return;

    const timer = setTimeout(() => {
      void estFn({
        projectId: project.id,
        timelineId: timeline.id,
        format: tab === 'audio' ? 'audio' : 'video',
        codec: tab === 'audio' ? audioCodec : tab === 'alpha' ? 'prores4444' : videoCodec,
        resolution,
        fps,
        hw: tab === 'alpha' ? 'off' : hw,
        ...(tab === 'video' && videoCodec !== 'prores' && bitrateMode === 'custom'
          ? { videoBitrate: Math.round(customBitrateMbps * 1_000_000) }
          : {}),
        ...(outputPath.trim() ? { outputPath: outputPath.trim() } : {}),
      })
        .then((res) => {
          if (!cancelled && res) setPreflight(res);
        })
        .catch(() => {});
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    project.id,
    timeline.id,
    tab,
    videoCodec,
    audioCodec,
    resolution,
    fps,
    hw,
    bitrateMode,
    customBitrateMbps,
    outputPath,
  ]);

  useEffect(() => {
    if (tab !== 'package') return;
    let cancelled = false;
    const estFn = window.zrjdApi?.estimateProjectPackage;
    if (typeof estFn !== 'function') return;
    setPkgEstimating(true);
    void estFn({
      projectId: project.id,
      scope: pkgScope,
      includeVersions: pkgIncludeVersions,
    })
      .then((res) => {
        if (!cancelled && res) setPkgEstimate(res);
      })
      .catch(() => {
        if (!cancelled) setPkgEstimate(null);
      })
      .finally(() => {
        if (!cancelled) setPkgEstimating(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, project.id, pkgScope, pkgIncludeVersions]);

  useEffect(() => {
    const onPkgProg = window.zrjdApi?.onProjectPackageProgress;
    if (typeof onPkgProg !== 'function') return;
    const unsub = onPkgProg((ev) => {
      setPkgProgress(ev);
    });
    return () => {
      unsub?.();
    };
  }, []);

  const localFallbackPreflight = useMemo<ExportPreflightEstimate | null>(
    () =>
      computeLocalFallbackPreflight({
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
      }),
    [tab, timeline, fps, resolution, hw, hwPolicy, videoCodec, audioCodec, bitrateMode, customBitrateMbps],
  );

  const effectivePreflight = preflight ?? localFallbackPreflight;

  const currentExt = useMemo(
    () =>
      resolveExportOutputExtension({
        tab,
        videoCodec,
        audioCodec,
        subFormat,
      }) || 'mp4',
    [tab, audioCodec, subFormat, videoCodec],
  );

  const hasHwEncode = hwPolicy ? hwPolicy.hwEncodeH264 !== 'libx264' : false;

  const persistPrivacy = (val: boolean) => {
    setStripPrivacyMetadata(val);
    void window.zrjdApi.updateAppSettings?.({ stripPrivacyMetadata: val }).catch(() => {});
  };

  const persistAutoQa = (val: boolean) => {
    setAutoQaAfterExport(val);
    void window.zrjdApi.updateAppSettings?.({ autoQaAfterExport: val }).catch(() => {});
  };

  const handleBrowsePath = async () => {
    const safeName = project.name.replace(/[\\/:*?"<>|]/g, '_');
    const res = await window.zrjdApi.saveExportDialog(safeName, currentExt);
    if (!res.canceled && res.filePath) {
      setOutputPath(res.filePath);
    }
  };

  const handleVerify = async (targetPath?: string, targetRenderId?: string) => {
    const outPath = targetPath ?? jobState?.outputPath ?? completedFilePath;
    if (!outPath) return;
    setVerifying(true);
    try {
      const res = await window.zrjdApi.verifyExport({
        ...(targetRenderId ?? jobState?.renderId
          ? { renderId: targetRenderId ?? jobState?.renderId }
          : {}),
        outputPath: outPath,
      });
      setVerifyResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifying(false);
    }
  };

  const handleStartExport = async () => {
    setError(null);
    setVerifyResult(null);
    setCompletedFilePath(null);
    setCompletedSummary(null);
    setProgressEvent(null);
    setReconnectedMidExport(false);
    setJobState(null);
    setRenderId(null);
    autoQaTriggeredRef.current = null;
    setSubmitting(true);

    const customOut = outputPath.trim() ? outputPath.trim() : undefined;

    try {
      if (tab === 'video') {
        const res = await window.zrjdApi.submitRenderJob({
          projectId: project.id,
          timelineId: timeline.id,
          format: 'video',
          codec: videoCodec,
          hw,
          forceCpu: hw === 'off',
          resolution,
          fps,
          ...(videoCodec !== 'prores' && bitrateMode === 'custom'
            ? { videoBitrate: Math.round(customBitrateMbps * 1_000_000) }
            : {}),
          stripPrivacyMetadata,
          ...(customOut ? { outputPath: customOut } : {}),
        });
        setRenderId(res.renderId);
        setJobState(res.job);
      } else if (tab === 'audio') {
        const res = await window.zrjdApi.submitRenderJob({
          projectId: project.id,
          timelineId: timeline.id,
          format: 'audio',
          codec: audioCodec,
          stripPrivacyMetadata,
          ...(customOut ? { outputPath: customOut } : {}),
        });
        setRenderId(res.renderId);
        setJobState(res.job);
      } else if (tab === 'alpha') {
        const isolatedId = alphaScope === 'selected' ? selectedVisualItem?.id : undefined;
        const res = await window.zrjdApi.submitRenderJob({
          projectId: project.id,
          timelineId: timeline.id,
          format: 'video',
          codec: 'prores4444',
          hw: 'off',
          resolution,
          fps,
          transparentBackground: true,
          ...(isolatedId ? { isolatedItemId: isolatedId } : {}),
          includeAudio: alphaIncludeAudio,
          stripPrivacyMetadata,
          ...(customOut ? { outputPath: customOut } : {}),
        });
        setRenderId(res.renderId);
        setJobState(res.job);
      } else if (tab === 'subtitles') {
        const payload = {
          projectId: project.id,
          timelineId: timeline.id,
          trackId: subTrackId,
          format: subFormat,
          ...(customOut ? { outputPath: customOut } : {}),
        };
        const res =
          typeof window.zrjdApi?.exportSubtitles === 'function'
            ? await window.zrjdApi.exportSubtitles(payload)
            : await window.zrjdApi.executeTool('export_subtitles', payload);
        const out = String(res.outputPath ?? '');
        setCompletedFilePath(out);
        setCompletedSummary(
          tt('字幕导出完成 · 共 {n} 条字幕', 'Subtitles exported · {n} cue(s)', {
            n: Number(res.cueCount ?? 0),
          }),
        );
      } else if (tab === 'fcpxml') {
        let overlayMovPath: string | undefined;
        if (fcpxmlIncludeAlpha) {
          const baseOut = customOut
            ? customOut.replace(/\.fcpxml$/i, '-alpha.mov')
            : undefined;
          const alphaRes = await window.zrjdApi.submitExport({
            projectId: project.id,
            timelineId: timeline.id,
            format: 'video',
            codec: 'prores4444',
            hw: 'off',
            resolution,
            fps,
            transparentBackground: true,
            includeAudio: false,
            stripPrivacyMetadata,
            ...(baseOut ? { outputPath: baseOut } : {}),
          });
          overlayMovPath = alphaRes.outputPath;
        }
        const payload = {
          projectId: project.id,
          timelineId: timeline.id,
          nleFormat,
          ...(overlayMovPath ? { overlayMovPath } : {}),
          ...(customOut ? { outputPath: customOut } : {}),
        };
        const res =
          typeof window.zrjdApi?.exportFcpxml === 'function'
            ? await window.zrjdApi.exportFcpxml(payload)
            : await window.zrjdApi.executeTool('export_fcpxml', payload);
        const out = String(res.outputPath ?? '');
        setCompletedFilePath(out);
        setCompletedSummary(
          overlayMovPath
            ? tt(
                '剪辑工程与透明动态图层已同时生成（{clips} 个片段）',
                'NLE project & alpha overlay exported ({clips} clips)',
                { clips: Number(res.clipCount ?? 0) },
              )
            : tt('剪辑工程导出完成（{clips} 个片段）', 'NLE project exported ({clips} clips)', {
                clips: Number(res.clipCount ?? 0),
              }),
        );
      } else if (tab === 'jianying') {
        const chosenRoot =
          jyRootChoice === 'custom'
            ? jyCustomDir.trim()
            : jyRootChoice === 'auto'
              ? jyRoots.find((r) => r.exists)?.path ?? jyRoots[0]?.path
              : jyRootChoice;
        const payload = {
          projectId: project.id,
          timelineId: timeline.id,
          draftName: jyDraftName.trim() || `${project.name}-${timeline.name}`,
          ...(chosenRoot ? { draftRootDir: chosenRoot } : {}),
        };
        const res =
          typeof window.zrjdApi?.exportJianyingDraft === 'function'
            ? await window.zrjdApi.exportJianyingDraft(payload)
            : await window.zrjdApi.executeTool('export_jianying_draft', payload);
        const draftPath = String(res.draftPath ?? '');
        setCompletedFilePath(draftPath);
        setCompletedSummary(
          tt(
            '剪映草稿已生成 · {v} 个视频 / {a} 个音频 / {c} 条字幕',
            'Draft created · {v} video / {a} audio / {c} captions',
            {
              v: Number(res.addedVideos ?? 0),
              a: Number(res.addedAudios ?? 0),
              c: Number(res.addedCaptions ?? 0),
            },
          ),
        );
      } else if (tab === 'package') {
        setPkgProgress({
          phase: 'scanning',
          current: 0,
          total: 0,
          bytesDone: 0,
          bytesTotal: 0,
          progress: 0,
        });
        const payload = {
          projectId: project.id,
          scope: pkgScope,
          includeVersions: pkgIncludeVersions,
          ...(customOut ? { outputPath: customOut } : {}),
        };
        const res =
          typeof window.zrjdApi?.exportProjectPackage === 'function'
            ? await window.zrjdApi.exportProjectPackage(payload)
            : ((await window.zrjdApi.executeTool('export_project_package', payload)) as unknown as {
                outputPath: string;
                bytes: number;
                mediaFileCount: number;
                fontFileCount: number;
                versionCount: number;
                missingFiles?: Array<{ label: string }>;
              });
        setCompletedFilePath(String(res.outputPath ?? ''));
        const missingCount = res.missingFiles?.length ?? 0;
        const baseMsg = tt(
          '工程包导出完成 · {m} 个素材 · {s}',
          'Package exported · {m} media · {s}',
          { m: Number(res.mediaFileCount ?? 0), s: formatBytes(Number(res.bytes ?? 0)) },
        );
        const fontSuffix =
          Number(res.fontFileCount ?? 0) > 0
            ? tt(' · {f} 个字体', ' · {f} fonts', { f: Number(res.fontFileCount ?? 0) })
            : '';
        const missingSuffix =
          missingCount > 0
            ? tt(' · 缺失 {n} 个', ' · {n} missing', { n: missingCount })
            : '';
        setCompletedSummary(`${baseMsg}${fontSuffix}${missingSuffix}`);
        setPkgProgress(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  useEffect(() => {
    if (!renderId) return;
    if (
      jobState &&
      (jobState.status === 'completed' ||
        jobState.status === 'failed' ||
        jobState.status === 'cancelled')
    ) {
      if (
        jobState.status === 'completed' &&
        autoQaAfterExport &&
        autoQaTriggeredRef.current !== jobState.renderId &&
        jobState.outputPath
      ) {
        autoQaTriggeredRef.current = jobState.renderId;
        void handleVerify(jobState.outputPath, jobState.renderId);
      }
      return;
    }

    const timer = setInterval(() => {
      void window.zrjdApi
        .trackExport({ action: 'status', renderIds: renderId })
        .then((res) => {
          if (res.jobs[0]) {
            setJobState(res.jobs[0]);
          }
        })
        .catch(() => {});
    }, 350);

    return () => clearInterval(timer);
  }, [renderId, jobState?.status, jobState?.renderId, jobState?.outputPath, autoQaAfterExport]);

  const isRunning =
    submitting || jobState?.status === 'queued' || jobState?.status === 'rendering';

  useEffect(() => {
    if (!renderId) return;
    progressCardRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [renderId]);

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning]);

  const tabs: Array<{ id: ExportTabId; label: string; icon: typeof Film }> = [
    { id: 'video', label: tt('成片视频', 'Video'), icon: Film },
    { id: 'audio', label: tt('纯音轨', 'Audio'), icon: Music },
    { id: 'alpha', label: tt('透明动态图层', 'Alpha Layer'), icon: Layers },
    { id: 'subtitles', label: tt('字幕稿', 'Subtitles'), icon: Captions },
    { id: 'fcpxml', label: tt('剪辑工程', 'NLE XML'), icon: FileCode2 },
    { id: 'jianying', label: tt('剪映草稿', 'Jianying Draft'), icon: Clapperboard },
    { id: 'package', label: tt('工程包', 'Package'), icon: Package },
  ];

  const activeOutPath = jobState?.status === 'completed' ? jobState.outputPath : completedFilePath;
  const subCueCount = countTrackCues(timeline, subTrackId);

  return (
    <>
      <ModalShell
        ariaLabel={tt('导出 — {name}', 'Export — {name}', { name: project.name })}
        onClose={onClose}
        escapeDisabled={submitting}
        closeOnBackdrop={!submitting}
        modalClassName="zrjd-modal-lg zrjd-export-modal"
      >
          <div className="zrjd-modal-header">
            <h3>{tt('导出 — {name}', 'Export — {name}', { name: project.name })}</h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                onClick={() => setShowHistory(true)}
                title={tt('查看历史导出记录', 'View Export History')}
              >
                <History size={13} />
                {tt('导出历史', 'History')}
              </button>
              <button
                type="button"
                className="zrjd-icon-btn zrjd-btn-sm"
                onClick={onClose}
                title={tt('关闭', 'Close')}
                aria-label={tt('关闭', 'Close')}
              >
                <X size={15} />
              </button>
            </div>
          </div>

          <SegmentedTabsContainer
            activeKey={tab}
            className="zrjd-export-tabs"
          >
            {tabs.map((tItem) => {
              const Icon = tItem.icon;
              const active = tab === tItem.id;
              return (
                <button
                  key={tItem.id}
                  type="button"
                  disabled={isRunning}
                  className={`zrjd-chip ${active ? 'active' : ''}`}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 12,
                    padding: '5px 10px',
                  }}
                  onClick={() => {
                    setTab(tItem.id);
                    const targetExt = resolveExportOutputExtension({
                      tab: tItem.id,
                      videoCodec,
                      audioCodec,
                      subFormat,
                    });
                    if (targetExt) {
                      setOutputPath((p) => syncOutputPathExtension(p, targetExt));
                    }
                    setError(null);
                    setCompletedSummary(null);
                    setCompletedFilePath(null);
                  }}
                >
                  <Icon size={13} />
                  <span>{tItem.label}</span>
                </button>
              );
            })}
          </SegmentedTabsContainer>

          <div className="zrjd-modal-body">
            <SlideTabPanel
              tabKey={tab}
              tabOrder={tabs.map((t) => t.id)}
              style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
            >
            {tab === 'video' && (
              <VideoExportTab
                videoCodec={videoCodec}
                onVideoCodecChange={(nextCodec) => {
                  setVideoCodec(nextCodec);
                  const nextExt =
                    nextCodec === 'vp8' ? 'webm' : nextCodec === 'prores' ? 'mov' : 'mp4';
                  setOutputPath((p) => syncOutputPathExtension(p, nextExt));
                }}
                resolution={resolution}
                onResolutionChange={setResolution}
                fps={fps}
                onFpsChange={setFps}
                hw={hw}
                onHwChange={setHw}
                hwPolicy={hwPolicy}
                hasHwEncode={hasHwEncode}
                bitrateMode={bitrateMode}
                onBitrateModeChange={setBitrateMode}
                customBitrateMbps={customBitrateMbps}
                onCustomBitrateMbpsChange={setCustomBitrateMbps}
                isRunning={isRunning}
                tt={tt}
              />
            )}

            {tab === 'audio' && (
              <AudioExportTab
                audioCodec={audioCodec}
                onAudioCodecChange={(nextCodec) => {
                  setAudioCodec(nextCodec);
                  setOutputPath((p) => syncOutputPathExtension(p, nextCodec));
                }}
                isRunning={isRunning}
                tt={tt}
              />
            )}

            {tab === 'alpha' && (
              <AlphaExportTab
                alphaScope={alphaScope}
                onAlphaScopeChange={setAlphaScope}
                selectedVisualItem={selectedVisualItem}
                resolution={resolution}
                onResolutionChange={setResolution}
                fps={fps}
                onFpsChange={setFps}
                alphaIncludeAudio={alphaIncludeAudio}
                onAlphaIncludeAudioChange={setAlphaIncludeAudio}
                isRunning={isRunning}
                tt={tt}
              />
            )}

            {tab === 'subtitles' && (
              <SubtitlesExportTab
                timeline={timeline}
                captionTracks={captionTracks}
                subTrackId={subTrackId}
                onSubTrackIdChange={setSubTrackId}
                subFormat={subFormat}
                onSubFormatChange={(nextFmt) => {
                  setSubFormat(nextFmt);
                  setOutputPath((p) => syncOutputPathExtension(p, nextFmt));
                }}
                subCueCount={subCueCount}
                isRunning={isRunning}
                tt={tt}
              />
            )}

            {tab === 'fcpxml' && (
              <FcpxmlExportTab
                nleFormat={nleFormat}
                onNleFormatChange={setNleFormat}
                fcpxmlIncludeAlpha={fcpxmlIncludeAlpha}
                onFcpxmlIncludeAlphaChange={setFcpxmlIncludeAlpha}
                isRunning={isRunning}
                tt={tt}
              />
            )}

            {tab === 'jianying' && (
              <JianyingExportTab
                jyDraftName={jyDraftName}
                onJyDraftNameChange={setJyDraftName}
                jyRoots={jyRoots}
                jyRootChoice={jyRootChoice}
                onJyRootChoiceChange={setJyRootChoice}
                jyCustomDir={jyCustomDir}
                onJyCustomDirChange={setJyCustomDir}
                platform={window.zrjdApi.platform}
                isRunning={isRunning}
                tt={tt}
              />
            )}

            {tab === 'package' && (
              <ProjectPackageExportTab
                scope={pkgScope}
                onScopeChange={setPkgScope}
                includeVersions={pkgIncludeVersions}
                onIncludeVersionsChange={setPkgIncludeVersions}
                estimate={pkgEstimate}
                estimating={pkgEstimating}
                progress={pkgProgress}
                isRunning={isRunning}
                tt={tt}
              />
            )}

            {tab !== 'jianying' && (
              <label
                className="zrjd-field"
                title={tt(
                  '留空则自动存入默认导出文件夹',
                  'Leave blank to save into the default exports folder',
                )}
              >
                <span>
                  {tt('保存位置', 'Save Location')}
                </span>
                <div className="zrjd-path-row">
                  <input
                    type="text"
                    className="zrjd-input"
                    disabled={isRunning}
                    value={outputPath}
                    onChange={(e) => setOutputPath(e.target.value)}
                    placeholder={tt(`自动命名 .${currentExt}`, `Auto-named .${currentExt}`)}
                  />
                  <button
                    type="button"
                    className="zrjd-btn"
                    disabled={isRunning}
                    onClick={() => void handleBrowsePath()}
                  >
                    <FolderOpen size={14} />
                    {tt('更改保存位置', 'Browse')}
                  </button>
                </div>
              </label>
            )}
            </SlideTabPanel>

            {(tab === 'video' || tab === 'audio' || tab === 'alpha' || tab === 'fcpxml') && (
              <div className="zrjd-export-options-row">
                <label
                  className="zrjd-check-row"
                  style={{ alignItems: 'center' }}
                  title={tt(
                    '自动剔除拍摄设备型号、GPS 定位等隐私信息后再保存成片（自动记住为默认）。',
                    'Automatically remove camera model, GPS location, and device info before saving (remembered as default).',
                  )}
                >
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={stripPrivacyMetadata}
                    onChange={(e) => persistPrivacy(e.target.checked)}
                  />
                  <span style={{ fontWeight: 600 }}>
                    {tt(
                      '导出时清除隐私元数据',
                      'Strip Privacy Metadata on Export',
                    )}
                  </span>
                </label>

                {(tab === 'video' || tab === 'audio' || tab === 'alpha') && (
                  <label
                    className="zrjd-check-row"
                    style={{ alignItems: 'center' }}
                    title={tt(
                      '自动检查成片是否存在意外黑屏、冻结帧或静音片段（自动记住为默认）。',
                      'Automatically inspect exported files for unexpected black frames, freezes, or silent gaps (remembered as default).',
                    )}
                  >
                    <input
                      type="checkbox"
                      disabled={isRunning}
                      checked={autoQaAfterExport}
                      onChange={(e) => persistAutoQa(e.target.checked)}
                    />
                    <span style={{ fontWeight: 600 }}>
                      {tt(
                        '导出完成后自动运行成片体检',
                        'Auto-Run Quality Check After Export',
                      )}
                    </span>
                  </label>
                )}
              </div>
            )}

            {effectivePreflight && (
              <div
                data-export-preflight="true"
                className={`zrjd-export-preflight ${effectivePreflight.diskSpaceOk ? '' : 'is-danger'}`}
              >
                <div className="zrjd-export-preflight-row">
                  <strong className="zrjd-export-preflight-title">
                    <Clock size={12.5} color="var(--accent)" />
                    {tt('导出预检', 'Pre-Export')}
                  </strong>
                  <span>
                    {renderTabularNums(
                      tt('时长约 {sec} 秒', 'Duration ~{sec}s', {
                        sec: Math.max(1, Math.round(effectivePreflight.timelineDurationSec)),
                      }),
                    )}
                  </span>
                  <span>
                    {tt('预计耗时 ', 'Est. Time ')}
                    <strong style={{ color: 'var(--text-primary)' }}>
                      {renderTabularNums(effectivePreflight.estimatedDurationTextZh)}
                    </strong>
                  </span>
                  <span>
                    {tt('预计文件 ', 'Est. Size ')}
                    <strong style={{ color: 'var(--text-primary)' }}>
                      {renderTabularNums(effectivePreflight.estimatedSizeTextZh)}
                    </strong>
                  </span>
                  {effectivePreflight.freeDiskTextZh && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <HardDrive size={12} />
                      {tt('可用空间 ', 'Free ')}
                      <strong
                        style={{
                          color: effectivePreflight.diskSpaceOk ? 'var(--text-primary)' : 'var(--danger)',
                        }}
                      >
                        {renderTabularNums(effectivePreflight.freeDiskTextZh)}
                      </strong>
                    </span>
                  )}
                </div>
                {effectivePreflight.warningsZh.map((w, idx) => (
                  <div
                    key={idx}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 11.5,
                      color: effectivePreflight.diskSpaceOk ? 'var(--warn)' : 'var(--danger)',
                    }}
                  >
                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}

            {error && <div className="zrjd-error-box">{error}</div>}

            {jobState && (() => {
              const isAudioOnlyExport = isAudioOnlyExportJob(jobState);
              const steps = buildExportStageSteps(isAudioOnlyExport, tt);
              const rawStageIndex = progressEvent?.stageIndex ?? jobState.stageIndex ?? 1;
              const activeStageIndex =
                jobState.status === 'completed'
                  ? 4
                  : isAudioOnlyExport
                    ? Math.max(2, rawStageIndex)
                    : rawStageIndex;
              const createdAtMs = jobState.createdAt ? Date.parse(jobState.createdAt) : Number.NaN;
              const isTerminalJob =
                jobState.status === 'completed' ||
                jobState.status === 'failed' ||
                jobState.status === 'cancelled';
              const finishedAtMs = jobState.finishedAt ? Date.parse(jobState.finishedAt) : Number.NaN;
              const elapsedMs = Number.isFinite(createdAtMs)
                ? Math.max(0, (isTerminalJob && Number.isFinite(finishedAtMs) ? finishedAtMs : nowMs) - createdAtMs)
                : null;
              const elapsedLabel =
                elapsedMs !== null
                  ? jobState.status === 'completed'
                    ? tt('总耗时 {t}', 'Elapsed {t}', { t: formatElapsedText(elapsedMs, tt) })
                    : tt('已用 {t}', 'Elapsed {t}', { t: formatElapsedText(elapsedMs, tt) })
                  : null;
              return (
              <div
                ref={progressCardRef}
                className="zrjd-export-progress-card"
                data-export-stage={progressEvent?.stage ?? jobState.stage ?? (isAudioOnlyExport ? 'audio-mix' : 'video-encode')}
              >
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isAudioOnlyExport ? 'repeat(2, 1fr)' : 'repeat(3, 1fr)',
                    gap: 6,
                  }}
                >
                  {steps.map((step) => {
                    const isDone = activeStageIndex > step.idx;
                    const isActive =
                      activeStageIndex === step.idx &&
                      jobState.status !== 'failed' &&
                      jobState.status !== 'cancelled';
                    return (
                      <div
                        key={step.key}
                        data-stage-index={step.idx}
                        data-stage-active={isActive ? 'true' : 'false'}
                        style={{
                          padding: '4px 8px',
                          borderRadius: 6,
                          fontSize: 11,
                          fontWeight: isActive || isDone ? 600 : 400,
                          border: isActive
                            ? '1px solid var(--accent)'
                            : isDone
                              ? '1px solid color-mix(in srgb, var(--success) 45%, transparent)'
                              : '1px solid var(--border-subtle)',
                          background: isActive
                            ? 'var(--accent-soft)'
                            : isDone
                              ? 'color-mix(in srgb, var(--success) 12%, transparent)'
                              : 'var(--bg-elevated)',
                          color: isActive
                            ? 'var(--accent)'
                            : isDone
                              ? 'var(--success)'
                              : 'var(--text-muted)',
                          textAlign: 'center',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {isDone ? `✓ ${step.label}` : step.label}
                      </div>
                    );
                  })}
                </div>

                <div className="zrjd-exp-row">
                  <span>
                    {renderTabularNums(
                      `${tt('状态：', 'Status: ')}${
                        jobState.status === 'completed'
                          ? tt('导出完成', 'Export Complete')
                          : jobState.status === 'failed'
                            ? tt('导出失败', 'Export Failed')
                            : jobState.status === 'cancelled'
                              ? tt('已取消', 'Cancelled')
                              : isAudioOnlyExport
                                ? tt('正在导出音频…', 'Exporting audio…')
                                : tt('正在导出（第 {cur}/{total} 帧）', 'Exporting ({cur}/{total})', {
                                    cur: jobState.currentFrame,
                                    total: jobState.totalFrames || '?',
                                  })
                      }${elapsedLabel ? ` · ${elapsedLabel}` : ''}${
                        (progressEvent?.etaTextZh ?? jobState.etaTextZh) &&
                        jobState.status !== 'completed' &&
                        jobState.status !== 'failed' &&
                        jobState.status !== 'cancelled'
                          ? ` · ${progressEvent?.etaTextZh ?? jobState.etaTextZh}`
                          : ''
                      }`,
                    )}
                    {reconnectedMidExport && isRunning && (
                      <span
                        className="zrjd-export-reconnected-badge"
                        title={tt('已自动恢复连接进行中的导出任务', 'Reconnected to active export job')}
                      >
                        {tt('已恢复连接', 'Reconnected')}
                      </span>
                    )}
                  </span>
                  <span className="zrjd-mono-val">
                    {Math.round(jobState.progress * 100)}%
                  </span>
                </div>
                <div className="zrjd-progress-track">
                  <div
                    className={`zrjd-progress-fill ${jobState.status === 'failed' ? 'fail' : ''}`}
                    style={{ width: `${Math.round(jobState.progress * 100)}%` }}
                  />
                </div>
                <div className="zrjd-exp-telemetry">
                  {!isAudioOnlyExport && jobState.renderBackend && (
                    <span>
                      {jobState.renderBackend === 'cpu-fallback'
                        ? tt('画面合成: 处理器兼容模式', 'Renderer: Compatibility Mode')
                        : tt('画面合成: 显卡加速就绪', 'Renderer: Graphics Ready')}
                    </span>
                  )}
                  {!isAudioOnlyExport && jobState.videoCodecUsed && (
                    <span>
                      {jobState.hwEncodeUsed
                        ? tt('输出加速: 硬件加速已开启', 'Acceleration: Hardware Enabled')
                        : tt('输出加速: 处理器兼容模式', 'Acceleration: Compatibility Mode')}
                    </span>
                  )}
                  {jobState.bytes ? (
                    <span>
                      {renderTabularNums(
                        tt('文件大小: {size}', 'File Size: {size}', {
                          size: formatBytes(jobState.bytes),
                        }),
                      )}
                    </span>
                  ) : null}
                </div>
                {!isAudioOnlyExport && jobState.renderBackend === 'cpu-fallback' && (
                  <div
                    role="alert"
                    style={{
                      marginTop: 8,
                      padding: '8px 10px',
                      borderRadius: 6,
                      border: '1px solid rgba(245, 158, 11, 0.55)',
                      background: 'rgba(245, 158, 11, 0.14)',
                      color: 'var(--text-primary)',
                      fontSize: 12,
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 8,
                    }}
                  >
                    <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2, color: '#f59e0b' }} />
                    <div>
                      <div style={{ fontWeight: 600 }}>
                        {tt('已降级为处理器兼容模式（导出速度会变慢）', 'Degraded to processor compatibility mode (export will be slower)')}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        {tt('降级原因：', 'Reason: ')}
                        {tt(
                          formatExportFallbackReason(jobState.fallbackReason, 'zh'),
                          formatExportFallbackReason(jobState.fallbackReason, 'en'),
                        )}
                      </div>
                    </div>
                  </div>
                )}
                {!isAudioOnlyExport && jobState.renderBackend !== 'cpu-fallback' && jobState.fallbackReason?.startsWith('cpu-assist') && (
                  <div
                    role="status"
                    style={{
                      marginTop: 8,
                      padding: '7px 10px',
                      borderRadius: 6,
                      border: '1px solid rgba(245, 158, 11, 0.42)',
                      background: 'rgba(245, 158, 11, 0.1)',
                      color: 'var(--text-primary)',
                      fontSize: 12,
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 8,
                    }}
                  >
                    <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2, color: '#f59e0b' }} />
                    <div>
                      <div style={{ fontWeight: 600 }}>
                        {tt('部分画面由处理器补算，其余全程保持显卡加速', 'Some layers assisted by processor; the rest stayed on graphics hardware')}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        {tt(
                          formatExportFallbackReason(jobState.fallbackReason, 'zh'),
                          formatExportFallbackReason(jobState.fallbackReason, 'en'),
                        )}
                      </div>
                    </div>
                  </div>
                )}
                {!isAudioOnlyExport &&
                  jobState.videoCodecUsed &&
                  jobState.hwEncodeUsed === false &&
                  (jobState.videoCodecUsed.includes('264') ||
                    jobState.videoCodecUsed.includes('265') ||
                    jobState.videoCodecUsed.includes('hevc')) && (
                    <div
                      style={{
                        marginTop: 6,
                        padding: '6px 10px',
                        borderRadius: 6,
                        border: '1px solid rgba(245, 158, 11, 0.35)',
                        background: 'rgba(245, 158, 11, 0.08)',
                        fontSize: 11.5,
                        color: 'var(--text-secondary)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <AlertTriangle size={13} style={{ flexShrink: 0, color: '#f59e0b' }} />
                      <span>
                        {tt(
                          '视频压缩已回退到处理器编码，导出耗时会略微增加',
                          'Video compression fell back to software encoder; export may take longer',
                        )}
                      </span>
                    </div>
                  )}
                {jobState.outputPath && (
                  <div className="zrjd-exp-path" title={jobState.outputPath}>
                    {jobState.outputPath}
                  </div>
                )}
                {jobState.error && <div className="zrjd-error-box">{jobState.error}</div>}
              </div>
              );
            })()}

            {completedSummary && (
              <div className="zrjd-verify-box ok">
                <div className="zrjd-verify-head">
                  <CheckCircle2 size={16} />
                  <span>{completedSummary}</span>
                </div>
                {completedFilePath && (
                  <div className="zrjd-exp-path" title={completedFilePath}>
                    {completedFilePath}
                  </div>
                )}
              </div>
            )}

            {verifyResult && (
              <div className={`zrjd-verify-box ${verifyResult.ok ? 'ok' : 'fail'}`}>
                <div className="zrjd-verify-head">
                  {verifyResult.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
                  <span>
                    {verifyResult.ok
                      ? tt('成片质检通过', 'Quality Check Passed')
                      : tt('成片存在异常', 'Quality Issues Found')}
                  </span>
                </div>
                <div className="zrjd-verify-stats">
                  <span>
                    {tt('黑屏片段: {count}', 'Black Segments: {count}', {
                      count: verifyResult.blackSegments,
                    })}
                  </span>
                  <span>
                    {tt('卡顿静止片段: {count}', 'Frozen Segments: {count}', {
                      count: verifyResult.freezeSegments,
                    })}
                  </span>
                  <span>
                    {tt('静音片段: {count}', 'Silent Segments: {count}', {
                      count: verifyResult.silenceSegments,
                    })}
                  </span>
                </div>
                {verifyResult.issues.map((iss, idx) => (
                  <div key={idx} className="zrjd-verify-issue">
                    [{iss.severity === 'error' ? tt('严重', 'Error') : tt('提示', 'Notice')}] {iss.message}
                  </div>
                ))}
                {verifyResult.contactSheetPath && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4 }}>
                    <span
                      style={{ fontSize: 11, color: 'var(--text-secondary)' }}
                      title={tt('已生成关键剪辑接缝抽帧拼图，方便快速抽查画面衔接。', 'Cut-boundary contact sheet saved for visual inspection.')}
                    >
                      {tt('关键接缝抽帧拼图', 'Cut-boundary contact sheet')}
                    </span>
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-sm"
                      onClick={() => void window.zrjdApi.revealInExplorer(verifyResult.contactSheetPath!)}
                    >
                      <FolderOpen size={12} />
                      {tt('打开抽帧拼图', 'Open Contact Sheet')}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="zrjd-modal-footer">
            {activeOutPath && (
              <button
                type="button"
                className="zrjd-btn"
                onClick={() => void window.zrjdApi.revealInExplorer(activeOutPath)}
              >
                <FolderOpen size={14} />
                {tt('打开所在文件夹', 'Open Folder')}
              </button>
            )}
            {jobState?.status === 'completed' && (
              <button
                type="button"
                className="zrjd-btn"
                onClick={() => void handleVerify()}
                disabled={verifying}
              >
                <ShieldCheck size={14} />
                {verifying ? tt('检查中...', 'Checking...') : tt('检查成片质量', 'Check Quality')}
              </button>
            )}
            <button type="button" className="zrjd-btn" onClick={onClose}>
              {isRunning ? tt('后台导出（关闭窗口）', 'Hide (Continue in Background)') : tt('关闭', 'Close')}
            </button>
            {isRunning && renderId && (
              <button
                type="button"
                className="zrjd-btn zrjd-btn-danger"
                disabled={cancelling}
                onClick={() => {
                  if (!renderId || cancelling) return;
                  setCancelling(true);
                  void window.zrjdApi
                    .cancelExport?.(renderId)
                    .then((res) => {
                      if (res?.ok) {
                        setJobState((prev) =>
                          prev
                            ? {
                                ...prev,
                                status: 'cancelled',
                                etaTextZh: '已取消导出',
                                finishedAt: prev.finishedAt ?? new Date().toISOString(),
                              }
                            : prev,
                        );
                      } else if (res?.message) {
                        setError(res.message);
                      }
                    })
                    .catch((err) => {
                      setError(err instanceof Error ? err.message : String(err));
                    })
                    .finally(() => {
                      setCancelling(false);
                    });
                }}
              >
                {cancelling ? tt('正在取消...', 'Cancelling...') : tt('取消导出', 'Cancel Export')}
              </button>
            )}
            <button
              type="button"
              className="zrjd-btn zrjd-btn-primary"
              onClick={() => void handleStartExport()}
              disabled={isRunning}
            >
              {isRunning ? tt('正在导出...', 'Exporting...') : tt('开始导出', 'Start Export')}
            </button>
          </div>
      </ModalShell>

      <ExportHistoryModal
        open={showHistory}
        projectId={project.id}
        onClose={() => setShowHistory(false)}
      />
    </>
  );
}
