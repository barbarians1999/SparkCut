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
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import { timelineDurationFrames, timelineTrackIds, trackKindOf } from '../../core/schema';
import type { ProjectDoc, TimelineDoc, TimelineItem } from '../../core/types';
import type { HwPolicy } from '../../platform/types';
import type {
  ExportJobRecord,
  ExportPreflightEstimate,
  ExportProgressEvent,
  ExportResolution,
  ExportStage,
} from '../../server/HeadlessExportRunner';
import { useT } from '../i18n/locale';
import type { VerifyExportResult } from '../types';
import { PillSelect } from './ui/PillSelect';
import { SegmentedTabsContainer, SlideTabPanel } from './ui/SegmentedTabs';
import { formatExportFallbackReason } from '../utils/fallbackCopy';
import { formatBytes } from '../utils/format';
import { ExportHistoryModal } from './ExportHistoryModal';

interface ExportModalProps {
  project: ProjectDoc;
  timeline: TimelineDoc;
  hwPolicy: HwPolicy | null;
  selectedItemId?: string | null;
  onClose: () => void;
}

type ExportTabId = 'video' | 'audio' | 'alpha' | 'subtitles' | 'fcpxml' | 'jianying';

interface JianyingRootCandidate {
  kind: 'jianying' | 'capcut';
  label: string;
  path: string;
  exists: boolean;
}

const FPS_OPTIONS = [24, 25, 30, 50, 60] as const;

function defaultJianyingCandidates(platform: string): JianyingRootCandidate[] {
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

function syncOutputPathExtension(currentPath: string, nextExt: string): string {
  const trimmed = currentPath.trim();
  if (!trimmed) return currentPath;
  const normalizedExt = nextExt.replace(/^\./, '').toLowerCase();
  if (!normalizedExt) return currentPath;
  return trimmed.replace(/\.(mp4|webm|mov|mp3|wav|srt|txt|fcpxml|xml)$/i, `.${normalizedExt}`);
}

function countTrackCues(timeline: TimelineDoc, trackId: string): number {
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

function formatElapsedText(
  elapsedMs: number,
  tt: (zh: string, en: string, vars?: Record<string, string | number>) => string,
): string {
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

function renderTabularNums(text: string) {
  return text.split(/(\d+(?:[.:/]\d+)*)/g).map((part, idx) =>
    part && /^\d/.test(part) ? (
      <span key={idx} className="zrjd-exp-num">
        {part}
      </span>
    ) : (
      part
    ),
  );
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
  const [videoCodec, setVideoCodec] = useState<'h264' | 'hevc' | 'vp8' | 'prores'>('h264');
  const [resolution, setResolution] = useState<ExportResolution>('1080p');
  const [fps, setFps] = useState<number>(timeline.fps || 30);
  const [bitrateMode, setBitrateMode] = useState<'auto' | 'custom'>('auto');
  const [customBitrateMbps, setCustomBitrateMbps] = useState<number>(16);
  const [hw, setHw] = useState<'auto' | 'off'>('auto');

  // Tab 2: Audio
  const [audioCodec, setAudioCodec] = useState<'mp3' | 'wav'>('mp3');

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

  const [alphaScope, setAlphaScope] = useState<'all' | 'selected'>(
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
  const [subFormat, setSubFormat] = useState<'srt' | 'txt'>('srt');

  // Tab 5: FCPXML
  const [nleFormat, setNleFormat] = useState<'fcp_xml' | 'fcp_xml_resolve'>('fcp_xml');
  const [fcpxmlIncludeAlpha, setFcpxmlIncludeAlpha] = useState(false);

  // Tab 6: Jianying Draft
  const [jyDraftName, setJyDraftName] = useState(`${project.name}-${timeline.name}`);
  const [jyRoots, setJyRoots] = useState<JianyingRootCandidate[]>(() =>
    defaultJianyingCandidates(window.zrjdApi.platform),
  );
  const [jyRootChoice, setJyRootChoice] = useState<string>('auto');
  const [jyCustomDir, setJyCustomDir] = useState<string>('');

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

    const api = window.zrjdApi as unknown as Record<string, unknown>;
    const detectFn = api.detectJianyingDraftRoots as
      | (() => Promise<{ roots?: JianyingRootCandidate[] } | JianyingRootCandidate[]>)
      | undefined;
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
    const api = window.zrjdApi as unknown as Record<string, unknown>;

    const getActiveFn = api.getActiveExportJobs as
      | ((projectId?: string) => Promise<ExportJobRecord[]>)
      | undefined;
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

    const onProgFn = api.onExportProgress as
      | ((cb: (ev: ExportProgressEvent) => void) => () => void)
      | undefined;
    const unsubProgress =
      typeof onProgFn === 'function'
        ? onProgFn((ev) => {
            if (cancelled || !ev) return;
            const curId = renderIdRef.current;
            const matchesCurrent = curId ? ev.renderId === curId : ev.projectId === project.id && (ev.status === 'queued' || ev.status === 'rendering');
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
    const api = window.zrjdApi as unknown as Record<string, unknown>;
    const estFn = api.estimateExportPreflight as
      | ((params: Record<string, unknown>) => Promise<ExportPreflightEstimate>)
      | undefined;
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

  const localFallbackPreflight = useMemo<ExportPreflightEstimate | null>(() => {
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
    const resMult = resolution === '4k' ? 2.8 : resolution === '1080p' ? 1 : resolution === '720p' ? 0.55 : 0.35;
    const hwReady = Boolean(hwPolicy && hwPolicy.hwEncodeH264 !== 'libx264') && hw !== 'off';
    const estSec =
      tab === 'audio'
        ? Math.max(2, Math.round(durSec * 0.08 + items.length * 0.15))
        : Math.max(
            3,
            Math.round(
              durSec * 0.45 * resMult * (1 + Math.min(1.5, fxCount * 0.06 + (has25d ? 0.35 : 0))) * (hwReady ? 0.55 : 1) + 2,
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
  }, [tab, timeline, fps, resolution, hw, hwPolicy, videoCodec, audioCodec, bitrateMode, customBitrateMbps]);

  const effectivePreflight = preflight ?? localFallbackPreflight;

  const currentExt = useMemo(() => {
    if (tab === 'audio') return audioCodec;
    if (tab === 'alpha') return 'mov';
    if (tab === 'subtitles') return subFormat;
    if (tab === 'fcpxml') return 'fcpxml';
    if (tab === 'video') {
      if (videoCodec === 'vp8') return 'webm';
      if (videoCodec === 'prores') return 'mov';
      return 'mp4';
    }
    return 'mp4';
  }, [tab, audioCodec, subFormat, videoCodec]);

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

  const invokeExportHelper = async (
    apiMethod: string,
    toolName: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const api = window.zrjdApi as unknown as Record<string, unknown>;
    const fn = api[apiMethod] as ((args: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
    if (typeof fn === 'function') {
      return fn(payload);
    }
    return window.zrjdApi.executeTool(toolName, payload);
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
        const res = await invokeExportHelper('exportSubtitles', 'export_subtitles', {
          projectId: project.id,
          timelineId: timeline.id,
          trackId: subTrackId,
          format: subFormat,
          ...(customOut ? { outputPath: customOut } : {}),
        });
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
        const res = await invokeExportHelper('exportFcpxml', 'export_fcpxml', {
          projectId: project.id,
          timelineId: timeline.id,
          nleFormat,
          ...(overlayMovPath ? { overlayMovPath } : {}),
          ...(customOut ? { outputPath: customOut } : {}),
        });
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
        const res = await invokeExportHelper('exportJianyingDraft', 'export_jianying_draft', {
          projectId: project.id,
          timelineId: timeline.id,
          draftName: jyDraftName.trim() || `${project.name}-${timeline.name}`,
          ...(chosenRoot ? { draftRootDir: chosenRoot } : {}),
        });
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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [submitting, onClose]);

  const tabs: Array<{ id: ExportTabId; label: string; icon: typeof Film }> = [
    { id: 'video', label: tt('成片视频', 'Video'), icon: Film },
    { id: 'audio', label: tt('纯音轨', 'Audio'), icon: Music },
    { id: 'alpha', label: tt('透明动态图层', 'Alpha Layer'), icon: Layers },
    { id: 'subtitles', label: tt('字幕稿', 'Subtitles'), icon: Captions },
    { id: 'fcpxml', label: tt('剪辑工程', 'NLE XML'), icon: FileCode2 },
    { id: 'jianying', label: tt('剪映草稿', 'Jianying Draft'), icon: Clapperboard },
  ];

  const activeOutPath = jobState?.status === 'completed' ? jobState.outputPath : completedFilePath;
  const subCueCount = countTrackCues(timeline, subTrackId);

  return (
    <>
      <div className="zrjd-modal-backdrop" onClick={onClose}>
        <div
          className="zrjd-modal zrjd-modal-lg zrjd-export-modal"
          role="dialog"
          aria-modal="true"
          aria-label={tt('导出 — {name}', 'Export — {name}', { name: project.name })}
          onClick={(e) => e.stopPropagation()}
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
                    const targetExt =
                      tItem.id === 'video'
                        ? videoCodec === 'vp8'
                          ? 'webm'
                          : videoCodec === 'prores'
                            ? 'mov'
                            : 'mp4'
                        : tItem.id === 'audio'
                          ? audioCodec
                          : tItem.id === 'alpha'
                            ? 'mov'
                            : tItem.id === 'subtitles'
                              ? subFormat
                              : tItem.id === 'fcpxml'
                                ? 'fcpxml'
                                : '';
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
              <>
                <div className="zrjd-export-grid-3">
                  <label className="zrjd-field">
                    <span>{tt('视频格式', 'Format')}</span>
                    <PillSelect
                      disabled={isRunning}
                      value={videoCodec}
                      aria-label={tt('视频格式', 'Format')}
                      onChange={(val) => {
                        const nextCodec = val as typeof videoCodec;
                        setVideoCodec(nextCodec);
                        const nextExt =
                          nextCodec === 'vp8' ? 'webm' : nextCodec === 'prores' ? 'mov' : 'mp4';
                        setOutputPath((p) => syncOutputPathExtension(p, nextExt));
                      }}
                      options={[
                        { value: 'h264', label: tt('通用高清 MP4 (H.264)', 'Standard MP4 (H.264)') },
                        { value: 'hevc', label: tt('高画质小体积 MP4 (H.265)', 'Compact High Quality MP4 (H.265)') },
                        { value: 'vp8', label: tt('网页视频 WebM (VP8)', 'Web Video WebM (VP8)') },
                        { value: 'prores', label: tt('专业母带 MOV (ProRes 422 HQ)', 'Master MOV (ProRes 422 HQ)') },
                      ]}
                    />
                  </label>

                  <label className="zrjd-field">
                    <span>{tt('画面清晰度', 'Resolution')}</span>
                    <PillSelect
                      disabled={isRunning}
                      value={resolution}
                      aria-label={tt('画面清晰度', 'Resolution')}
                      onChange={(val) => setResolution(val as ExportResolution)}
                      options={[
                        { value: '4k', label: tt('超高清 4K (2160p)', 'Ultra HD 4K (2160p)') },
                        { value: '1080p', label: tt('超清 1080p（推荐）', 'Full HD (1080p)') },
                        { value: '720p', label: tt('高清 720p（适合分享）', 'HD (720p)') },
                        { value: '480p', label: tt('标清 480p（快速预览）', 'SD Preview (480p)') },
                      ]}
                    />
                  </label>

                  <label className="zrjd-field">
                    <span>{tt('导出帧率', 'Frame Rate')}</span>
                    <PillSelect
                      disabled={isRunning}
                      value={String(fps)}
                      aria-label={tt('导出帧率', 'Frame Rate')}
                      onChange={(val) => setFps(Number(val))}
                      options={FPS_OPTIONS.map((v) => ({
                        value: String(v),
                        label: `${v} fps`,
                      }))}
                    />
                  </label>
                </div>

                {videoCodec === 'prores' ? (
                  <label className="zrjd-field">
                    <span>{tt('导出加速方式', 'Acceleration')}</span>
                    <PillSelect
                      disabled
                      value={hw}
                      aria-label={tt('导出加速方式', 'Acceleration')}
                      onChange={(val) => setHw(val as 'auto' | 'off')}
                      options={[
                        {
                          value: 'auto',
                          label: !hwPolicy
                            ? tt('自动硬件加速（检测中）', 'Auto Hardware Acceleration (Detecting)')
                            : hasHwEncode
                              ? tt('自动硬件加速（显卡加速就绪）', 'Auto Hardware Acceleration (Ready)')
                              : tt('自动（处理器兼容模式）', 'Auto (Compatibility Mode)'),
                        },
                        { value: 'off', label: tt('仅处理器兼容模式（最稳妥）', 'Compatibility Mode Only (Most Stable)') },
                      ]}
                    />
                  </label>
                ) : (
                  <div className={`zrjd-export-grid-accel ${bitrateMode === 'custom' ? 'has-custom' : ''}`}>
                    <label className="zrjd-field">
                      <span>{tt('导出加速方式', 'Acceleration')}</span>
                      <PillSelect
                        disabled={isRunning}
                        value={hw}
                        aria-label={tt('导出加速方式', 'Acceleration')}
                        onChange={(val) => setHw(val as 'auto' | 'off')}
                        options={[
                          {
                            value: 'auto',
                            label: !hwPolicy
                              ? tt('自动硬件加速（检测中）', 'Auto Hardware Acceleration (Detecting)')
                              : hasHwEncode
                                ? tt('自动硬件加速（显卡加速就绪）', 'Auto Hardware Acceleration (Ready)')
                                : tt('自动（处理器兼容模式）', 'Auto (Compatibility Mode)'),
                          },
                          { value: 'off', label: tt('仅处理器兼容模式（最稳妥）', 'Compatibility Mode Only (Most Stable)') },
                        ]}
                      />
                    </label>

                    <label className="zrjd-field">
                      <span>{tt('码率设置', 'Bitrate Mode')}</span>
                      <PillSelect
                        disabled={isRunning}
                        value={bitrateMode}
                        aria-label={tt('码率设置', 'Bitrate Mode')}
                        onChange={(val) => setBitrateMode(val as 'auto' | 'custom')}
                        options={[
                          { value: 'auto', label: tt('智能自动（推荐）', 'Auto (Recommended)') },
                          { value: 'custom', label: tt('自定义码率 (Mbps)', 'Custom (Mbps)') },
                        ]}
                      />
                    </label>

                    {bitrateMode === 'custom' && (
                      <label className="zrjd-field">
                        <span>{tt('目标码率 (Mbps)', 'Target Bitrate (Mbps)')}</span>
                        <input
                          type="number"
                          className="zrjd-input"
                          min={1}
                          max={120}
                          step={1}
                          disabled={isRunning}
                          value={customBitrateMbps}
                          onChange={(e) =>
                            setCustomBitrateMbps(
                              Math.max(1, Math.min(120, Number(e.target.value) || 16)),
                            )
                          }
                        />
                      </label>
                    )}
                  </div>
                )}
              </>
            )}

            {tab === 'audio' && (
              <>
                <label className="zrjd-field">
                  <span>{tt('音频格式', 'Audio Format')}</span>
                  <SegmentedTabsContainer activeKey={audioCodec} className="zrjd-chip-group zrjd-seg-chip-group">
                    <button
                      type="button"
                      disabled={isRunning}
                      className={`zrjd-chip ${audioCodec === 'mp3' ? 'active' : ''}`}
                      onClick={() => {
                        setAudioCodec('mp3');
                        setOutputPath((p) => syncOutputPathExtension(p, 'mp3'));
                      }}
                    >
                      {tt('MP3 音轨（体积小 · 通用）', 'MP3 Audio (Compact)')}
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      className={`zrjd-chip ${audioCodec === 'wav' ? 'active' : ''}`}
                      onClick={() => {
                        setAudioCodec('wav');
                        setOutputPath((p) => syncOutputPathExtension(p, 'wav'));
                      }}
                    >
                      {tt('WAV 无损音轨（高音质母带）', 'Lossless WAV')}
                    </button>
                  </SegmentedTabsContainer>
                </label>
              </>
            )}

            {tab === 'alpha' && (
              <>
                <label className="zrjd-field">
                  <span>{tt('导出范围', 'Layer Scope')}</span>
                  <SegmentedTabsContainer activeKey={alphaScope === 'selected' && selectedVisualItem ? 'selected' : 'all'} className="zrjd-chip-group zrjd-seg-chip-group">
                    <button
                      type="button"
                      disabled={isRunning || !selectedVisualItem}
                      className={`zrjd-chip ${alphaScope === 'selected' && selectedVisualItem ? 'active' : ''}`}
                      onClick={() => setAlphaScope('selected')}
                    >
                      {selectedVisualItem
                        ? tt('仅选中动效/文字片段：{name}', 'Selected Item Only: {name}', {
                            name: selectedVisualItem.name,
                          })
                        : tt('仅选中动效/文字片段（当前未选中）', 'Selected Item Only (None Selected)')}
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      className={`zrjd-chip ${alphaScope === 'all' || !selectedVisualItem ? 'active' : ''}`}
                      onClick={() => setAlphaScope('all')}
                    >
                      {tt('全部透明合成层', 'All Transparent Composite Layers')}
                    </button>
                  </SegmentedTabsContainer>
                </label>

                <div className="zrjd-two-col">
                  <label className="zrjd-field">
                    <span>{tt('画面清晰度', 'Resolution')}</span>
                    <PillSelect
                      disabled={isRunning}
                      value={resolution}
                      aria-label={tt('画面清晰度', 'Resolution')}
                      onChange={(val) => setResolution(val as ExportResolution)}
                      options={[
                        { value: '4k', label: tt('超高清 4K (2160p)', 'Ultra HD 4K (2160p)') },
                        { value: '1080p', label: tt('超清 1080p（推荐）', 'Full HD (1080p)') },
                        { value: '720p', label: tt('高清 720p', 'HD (720p)') },
                      ]}
                    />
                  </label>

                  <label className="zrjd-field">
                    <span>{tt('导出帧率', 'Frame Rate')}</span>
                    <PillSelect
                      disabled={isRunning}
                      value={String(fps)}
                      aria-label={tt('导出帧率', 'Frame Rate')}
                      onChange={(val) => setFps(Number(val))}
                      options={FPS_OPTIONS.map((v) => ({
                        value: String(v),
                        label: `${v} fps`,
                      }))}
                    />
                  </label>
                </div>

                <label
                  className="zrjd-check-row"
                  title={tt('纯透明贴纸通常无需声音', 'Transparent stickers usually do not need audio')}
                >
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={alphaIncludeAudio}
                    onChange={(e) => setAlphaIncludeAudio(e.target.checked)}
                  />
                  <span>{tt('同时保留声音轨道', 'Include audio track')}</span>
                </label>
              </>
            )}

            {tab === 'subtitles' && (
              <>
                <div className="zrjd-two-col">
                  <label className="zrjd-field">
                    <span>{tt('选择字幕轨道', 'Caption Track')}</span>
                    <PillSelect
                      disabled={isRunning || captionTracks.length === 0}
                      value={subTrackId}
                      aria-label={tt('选择字幕轨道', 'Caption Track')}
                      onChange={(val) => setSubTrackId(val)}
                      options={captionTracks.map((tid) => ({
                        value: tid,
                        label: `${timeline.tracks[tid]?.name || tid} (${tid})`,
                      }))}
                    />
                  </label>

                  <label className="zrjd-field">
                    <span>{tt('文件格式', 'File Format')}</span>
                    <PillSelect
                      disabled={isRunning}
                      value={subFormat}
                      aria-label={tt('文件格式', 'File Format')}
                      onChange={(val) => {
                        const nextFmt = val as 'srt' | 'txt';
                        setSubFormat(nextFmt);
                        setOutputPath((p) => syncOutputPathExtension(p, nextFmt));
                      }}
                      options={[
                        { value: 'srt', label: tt('标准字幕 (SubRip .srt)', 'SubRip (.srt)') },
                        { value: 'txt', label: tt('纯文本稿 (.txt)', 'Plain Text (.txt)') },
                      ]}
                    />
                  </label>
                </div>

                {subCueCount === 0 && (
                  <div className="zrjd-warn-hint">
                    {tt(
                      '当前选中的字幕轨还没有内容，导出文件将为空；请先生成或导入字幕。',
                      'The selected caption track currently has no cues.',
                    )}
                  </div>
                )}
              </>
            )}

            {tab === 'fcpxml' && (
              <>
                <label className="zrjd-field">
                  <span>{tt('目标剪辑软件', 'Target Software')}</span>
                  <SegmentedTabsContainer activeKey={nleFormat} className="zrjd-chip-group zrjd-seg-chip-group">
                    <button
                      type="button"
                      disabled={isRunning}
                      className={`zrjd-chip ${nleFormat === 'fcp_xml' ? 'active' : ''}`}
                      onClick={() => setNleFormat('fcp_xml')}
                    >
                      Premiere Pro / Final Cut Pro
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      className={`zrjd-chip ${nleFormat === 'fcp_xml_resolve' ? 'active' : ''}`}
                      onClick={() => setNleFormat('fcp_xml_resolve')}
                    >
                      DaVinci Resolve（达芬奇）
                    </button>
                  </SegmentedTabsContainer>
                </label>

                <label className="zrjd-check-row">
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={fcpxmlIncludeAlpha}
                    onChange={(e) => setFcpxmlIncludeAlpha(e.target.checked)}
                  />
                  <span>
                    {tt(
                      '同时导出并自动关联透明动态图层 (ProRes 4444 .mov)',
                      'Also export & link transparent overlay (ProRes 4444 .mov)',
                    )}
                  </span>
                </label>
              </>
            )}

            {tab === 'jianying' && (
              <>
                <div className="zrjd-two-col">
                  <label className="zrjd-field">
                    <span>{tt('草稿名称', 'Draft Name')}</span>
                    <input
                      type="text"
                      className="zrjd-input"
                      disabled={isRunning}
                      value={jyDraftName}
                      onChange={(e) => setJyDraftName(e.target.value)}
                      placeholder={tt('输入草稿显示名称', 'Draft name')}
                    />
                  </label>

                  <label className="zrjd-field">
                    <span>{tt('草稿库目录', 'Draft Library Location')}</span>
                    <PillSelect
                      disabled={isRunning}
                      value={jyRootChoice}
                      aria-label={tt('草稿库目录', 'Draft Library Location')}
                      onChange={(val) => setJyRootChoice(val)}
                      options={[
                        {
                          value: 'auto',
                          label: tt('自动选择本机检测到的草稿库', 'Auto-detect Local Draft Folder'),
                        },
                        ...jyRoots.map((r) => ({
                          value: r.path,
                          label: `${r.label} ${r.exists ? tt('（已检测到）', '(Found)') : tt('（默认路径）', '(Default)')}`,
                        })),
                        { value: 'custom', label: tt('手动输入自定义目录…', 'Custom Folder Path…') },
                      ]}
                    />
                  </label>
                </div>

                {jyRootChoice === 'custom' && (
                  <label className="zrjd-field">
                    <span>{tt('自定义草稿根目录', 'Custom Draft Root Directory')}</span>
                    <input
                      type="text"
                      className="zrjd-input"
                      disabled={isRunning}
                      value={jyCustomDir}
                      onChange={(e) => setJyCustomDir(e.target.value)}
                      placeholder={
                        window.zrjdApi.platform === 'darwin'
                          ? '~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft'
                          : 'C:\\Users\\...\\JianyingPro\\User Data\\Projects\\com.lveditor.draft'
                      }
                    />
                  </label>
                )}

                <div className="zrjd-warn-hint" title={tt('建议用剪映 5.9 及更早版本或 CapCut 国际版打开', 'Use Jianying <= 5.9 or CapCut international')}>
                  {tt('兼容：剪映 6.0+ 草稿已加密', 'Jianying 6.0+ drafts are encrypted')}
                </div>
              </>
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
              const isAudioOnlyExport =
                jobState.format === 'audio' ||
                jobState.codec === 'mp3' ||
                jobState.codec === 'wav' ||
                /\.(mp3|wav|aac|m4a|flac)$/i.test(jobState.outputPath ?? '');
              const steps = isAudioOnlyExport
                ? ([
                    { idx: 2, key: 'audio-mix' as ExportStage, label: tt('1. 音轨提取与混音', '1. Audio Mix') },
                    { idx: 3, key: 'mux-qc' as ExportStage, label: tt('2. 音频编码与保存', '2. Audio Encode & Save') },
                  ] as const)
                : ([
                    { idx: 1, key: 'video-encode' as ExportStage, label: tt('1. 画面渲染编码', '1. Video Render') },
                    { idx: 2, key: 'audio-mix' as ExportStage, label: tt('2. 音轨提取与混音', '2. Audio Mix') },
                    { idx: 3, key: 'mux-qc' as ExportStage, label: tt('3. 最终封装与质检', '3. Final Mux & QC') },
                  ] as const);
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
        </div>
      </div>

      <ExportHistoryModal
        open={showHistory}
        projectId={project.id}
        onClose={() => setShowHistory(false)}
      />
    </>
  );
}
