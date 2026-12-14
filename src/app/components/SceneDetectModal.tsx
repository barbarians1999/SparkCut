import { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, CheckSquare, Film, Scissors, Sparkles, Square, X } from 'lucide-react';
import type { ProjectDoc, TimelineDoc, TimelineItem } from '../../core/types';
import { useT } from '../i18n/locale';
import { PillSelect } from './ui/PillSelect';

export interface SceneDetectModalProps {
  open: boolean;
  project: ProjectDoc;
  timeline: TimelineDoc;
  selectedItem: TimelineItem | null;
  onRunTool: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  onClose: () => void;
  onToast?: (msg: string) => void;
  onSeekFrame?: (frame: number) => void;
}

interface DetectedCutPreview {
  id: string;
  sourceTimeMs: number;
  timelineFrame: number;
  score: number;
  kind: 'cut' | 'transition';
  checked: boolean;
}

interface OptionalSceneBridge {
  detectVideoScenes?: (opts: Record<string, unknown>) => Promise<{
    cutsMs?: number[];
    cutsFrames?: number[];
    cuts?: Array<{ timeMs: number; frame?: number; score?: number; kind?: 'cut' | 'transition' }>;
  }>;
  detectScenes?: (opts: Record<string, unknown>) => Promise<{
    cutsMs?: number[];
    cutsFrames?: number[];
    cuts?: Array<{ timeMs: number; frame?: number; score?: number; kind?: 'cut' | 'transition' }>;
  }>;
}

const SENSITIVITY_PRESETS = [
  { id: 'few', zh: '较少切点', en: 'Fewer Cuts', threshold: 0.45 },
  { id: 'normal', zh: '标准推荐', en: 'Balanced', threshold: 0.3 },
  { id: 'more', zh: '更多细节', en: 'More Cuts', threshold: 0.18 },
] as const;

function formatTimelineTime(frame: number, fps: number): string {
  const safeFps = Math.max(1, fps);
  const totalSec = Math.max(0, frame / safeFps);
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  const remFrames = Math.round(frame % safeFps);
  return `${mins}:${String(secs).padStart(2, '0')}.${String(remFrames).padStart(2, '0')}`;
}

function sourceMsToTimelineFrame(item: TimelineItem, sourceMs: number, fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const rate =
    Number.isFinite(item.playbackRate) && (item.playbackRate ?? 1) > 0
      ? (item.playbackRate ?? 1)
      : 1;
  const srcIn = item.srcInFrame ?? 0;
  const sourceFrame = (sourceMs / 1000) * safeFps;
  return item.startFrame + Math.round((sourceFrame - srcIn) / rate);
}

function itemSourceRangeSec(item: TimelineItem, fps: number): { startSec: number; endSec: number } {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const rate =
    Number.isFinite(item.playbackRate) && (item.playbackRate ?? 1) > 0
      ? (item.playbackRate ?? 1)
      : 1;
  const srcIn = item.srcInFrame ?? 0;
  const startSec = Math.max(0, srcIn / safeFps);
  const endSec = Math.max(startSec + 0.1, (srcIn + item.durationInFrames * rate) / safeFps);
  return { startSec, endSec };
}

async function browserFallbackDetectScenes(
  item: TimelineItem,
  fps: number,
  threshold01: number,
  minClipSec: number,
  signal: AbortSignal,
  onProgress: (pct: number) => void,
): Promise<Array<{ timeMs: number; score: number; kind: 'cut' | 'transition' }>> {
  const cfg = await window.zrjdApi?.getRuntimeConfig?.().catch(() => null);
  if (!cfg?.decodeBaseUrl || !item.src) {
    throw new Error('本地视频解析通道尚未就绪，请先打开工程。');
  }
  const url = `${cfg.decodeBaseUrl}/api/local-file?src=${encodeURIComponent(item.src)}&token=${encodeURIComponent(cfg.decodeToken ?? '')}`;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = url;

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener('loadeddata', onLoad);
      video.removeEventListener('error', onErr);
      signal.removeEventListener('abort', onAbort);
    };
    const onLoad = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error('无法加载该视频文件进行镜头分析。'));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    video.addEventListener('loadeddata', onLoad, { once: true });
    video.addEventListener('error', onErr, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 36;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('画布采样初始化失败');

  const { startSec, endSec } = itemSourceRangeSec(item, fps);
  const stepSec = 0.2;
  const totalSteps = Math.max(1, Math.floor((endSec - startSec) / stepSec));
  let prevData: Uint8ClampedArray | null = null;
  const candidates: Array<{ timeMs: number; score: number }> = [];

  for (let i = 0; i <= totalSteps; i += 1) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const t = Math.min(endSec, startSec + i * stepSec);
    video.currentTime = t;
    await new Promise<void>((resolve) => {
      const onSeeked = () => resolve();
      video.addEventListener('seeked', onSeeked, { once: true });
    });
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const frameData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    if (prevData) {
      let diffSum = 0;
      const pixels = canvas.width * canvas.height;
      for (let p = 0; p < frameData.length; p += 4) {
        const dr = Math.abs(frameData[p]! - prevData[p]!);
        const dg = Math.abs(frameData[p + 1]! - prevData[p + 1]!);
        const db = Math.abs(frameData[p + 2]! - prevData[p + 2]!);
        diffSum += (dr + dg + db) / (3 * 255);
      }
      const score = diffSum / pixels;
      if (score >= threshold01 * 0.85) {
        candidates.push({ timeMs: Math.round(t * 1000), score });
      }
    }
    prevData = new Uint8ClampedArray(frameData);
    onProgress(Math.min(98, Math.round((i / totalSteps) * 100)));
  }

  const minGapMs = Math.max(200, Math.round(minClipSec * 1000));
  const startMs = Math.round(startSec * 1000);
  const endMs = Math.round(endSec * 1000);
  const filtered = candidates
    .filter((c) => c.timeMs >= startMs + minGapMs && c.timeMs <= endMs - minGapMs)
    .sort((a, b) => a.timeMs - b.timeMs || b.score - a.score);
  const debounced: Array<{ timeMs: number; score: number }> = [];
  for (const c of filtered) {
    const prev = debounced[debounced.length - 1];
    if (!prev || c.timeMs - prev.timeMs >= minGapMs) debounced.push(c);
    else if (c.score > prev.score) debounced[debounced.length - 1] = c;
  }
  return debounced.map((c) => ({
    timeMs: c.timeMs,
    score: Math.round(c.score * 1000) / 1000,
    kind: c.score >= Math.max(0.35, threshold01 * 1.2) ? 'cut' : 'transition',
  }));
}

export function SceneDetectModal({
  open,
  timeline,
  selectedItem,
  onRunTool,
  onClose,
  onToast,
  onSeekFrame,
}: SceneDetectModalProps) {
  const { tt } = useT();
  const [pickedItemId, setPickedItemId] = useState<string>('');
  const [threshold, setThreshold] = useState<number>(0.3);
  const [minClipSec, setMinClipSec] = useState<number>(0.75);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cuts, setCuts] = useState<DetectedCutPreview[]>([]);
  const abortRef = useRef<AbortController | null>(null);

  const fps = Math.max(1, timeline.fps || 30);

  const videoItems = useMemo(() => {
    const orderMap = new Map(timeline.trackOrder.map((id, idx) => [id, idx]));
    return Object.values(timeline.items)
      .filter((it) => it.kind === 'video' && Boolean(it.src))
      .sort((a, b) => {
        const ta = orderMap.get(a.track) ?? 999;
        const tb = orderMap.get(b.track) ?? 999;
        return ta - tb || a.startFrame - b.startFrame;
      });
  }, [timeline]);

  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (justOpened && selectedItem && selectedItem.kind === 'video' && selectedItem.src) {
      setPickedItemId(selectedItem.id);
      return;
    }
    if (!justOpened && pickedItemId && timeline.items[pickedItemId]?.kind === 'video') return;
    if (selectedItem && selectedItem.kind === 'video' && selectedItem.src) {
      setPickedItemId(selectedItem.id);
      return;
    }
    const mainTrackId = timeline.interaction?.mainTrackId ?? 'V1';
    const preferred = videoItems.find((it) => it.track === mainTrackId) ?? videoItems[0];
    setPickedItemId(preferred?.id ?? '');
  }, [open, selectedItem, pickedItemId, timeline.items, timeline.interaction?.mainTrackId, videoItems]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !scanning && !applying) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, scanning, applying, onClose]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const targetItem = useMemo(
    () => (pickedItemId ? timeline.items[pickedItemId] ?? null : null),
    [pickedItemId, timeline.items],
  );

  const handleScan = async () => {
    if (!targetItem || !targetItem.src || scanning) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setScanning(true);
    setProgress(5);
    setError(null);
    setCuts([]);

    try {
      const range = itemSourceRangeSec(targetItem, fps);
      const bridge = (window.zrjdApi ?? {}) as unknown as OptionalSceneBridge;
      const detectFn = bridge.detectVideoScenes ?? bridge.detectScenes;

      let rawCuts: Array<{ timeMs: number; score: number; kind: 'cut' | 'transition' }>;
      if (typeof detectFn === 'function') {
        const res = await detectFn({
          srcPath: targetItem.src,
          startSec: range.startSec,
          endSec: range.endSec,
          threshold,
          minClipSec,
          fps,
        });
        if (Array.isArray(res?.cuts)) {
          rawCuts = res.cuts.map((c) => ({
            timeMs: c.timeMs,
            score: Number(c.score ?? 15),
            kind: c.kind === 'transition' ? 'transition' : 'cut',
          }));
        } else {
          rawCuts = (res?.cutsMs ?? []).map((ms) => ({
            timeMs: ms,
            score: 15,
            kind: 'cut' as const,
          }));
        }
      } else {
        rawCuts = await browserFallbackDetectScenes(
          targetItem,
          fps,
          threshold,
          minClipSec,
          ctrl.signal,
          setProgress,
        );
      }

      const clipStart = targetItem.startFrame;
      const clipEnd = targetItem.startFrame + targetItem.durationInFrames;
      const seenFrames = new Set<number>();
      const mapped: DetectedCutPreview[] = [];

      for (const c of rawCuts) {
        const tlFrame = sourceMsToTimelineFrame(targetItem, c.timeMs, fps);
        if (tlFrame <= clipStart + 1 || tlFrame >= clipEnd - 1) continue;
        if (seenFrames.has(tlFrame)) continue;
        seenFrames.add(tlFrame);
        mapped.push({
          id: `cut-${tlFrame}`,
          sourceTimeMs: c.timeMs,
          timelineFrame: tlFrame,
          score: c.score,
          kind: c.kind,
          checked: true,
        });
      }
      mapped.sort((a, b) => a.timelineFrame - b.timelineFrame);
      setCuts(mapped);
      setProgress(100);
      if (mapped.length === 0) {
        onToast?.(tt('未发现明显的镜头切换点，可调高灵敏度后重试。', 'No scene cuts detected.'));
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      abortRef.current = null;
      setScanning(false);
    }
  };

  const handleCancelScan = () => {
    abortRef.current?.abort();
    setScanning(false);
  };

  const selectedCuts = useMemo(() => cuts.filter((c) => c.checked), [cuts]);

  const handleAddMarkers = async () => {
    if (!targetItem || selectedCuts.length === 0 || applying) return;
    setApplying(true);
    try {
      const res = await onRunTool('manage_markers', {
        action: 'create',
        markers: selectedCuts.map((c, idx) => ({
          scope: 'item',
          itemId: targetItem.id,
          fromFrame: c.timelineFrame,
          durationFrames: 0,
          color: c.kind === 'cut' ? 'yellow' : 'purple',
          note: tt('镜头切点 #{n}', 'Scene Cut #{n}', { n: idx + 1 }),
        })),
      });
      if (!res) return;
      onToast?.(
        tt('已在 {n} 个镜头切点添加标记', 'Added {n} scene cut marker(s)', {
          n: selectedCuts.length,
        }),
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  const handleSplitAtCuts = async () => {
    if (!targetItem || selectedCuts.length === 0 || applying) return;
    if (timeline.tracks[targetItem.track]?.locked) {
      setError(tt('该视频所在轨道已锁定，请先解锁再切分。', 'Target track is locked.'));
      return;
    }

    setApplying(true);
    setError(null);
    try {
      // Collect linked audio items if linkage is enabled or explicitly bound via mainClipId
      const linkedFollowers = Object.values(timeline.items).filter(
        (it) =>
          it.id !== targetItem.id &&
          it.kind === 'audio' &&
          !timeline.tracks[it.track]?.locked &&
          it.mainClipId === targetItem.id,
      );

      // Split strictly from right to left so targetItem.id remains the left-most segment!
      const descCuts = [...selectedCuts].sort((a, b) => b.timelineFrame - a.timelineFrame);
      let splitCount = 0;

      for (const c of descCuts) {
        if (c.timelineFrame > targetItem.startFrame && c.timelineFrame < targetItem.startFrame + targetItem.durationInFrames) {
          const splitRes = await onRunTool('split_item', {
            itemId: targetItem.id,
            atFrame: c.timelineFrame,
          });
          if (!splitRes) {
            return;
          }
          splitCount += 1;
        }
        for (const follower of linkedFollowers) {
          if (c.timelineFrame > follower.startFrame && c.timelineFrame < follower.startFrame + follower.durationInFrames) {
            await onRunTool('split_item', {
              itemId: follower.id,
              atFrame: c.timelineFrame,
            });
          }
        }
      }

      if (splitCount === 0) return;
      onToast?.(
        tt('已在 {n} 个切点自动切分片段（共分成 {shots} 段镜头）', 'Split clip at {n} cut(s) into {shots} shots', {
          n: splitCount,
          shots: splitCount + 1,
        }),
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  if (!open) return null;

  const allChecked = cuts.length > 0 && selectedCuts.length === cuts.length;

  return (
    <div
      className="zrjd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tt('智能检测镜头切点', 'Scene Cut Detection')}
      onClick={() => {
        if (!scanning && !applying) onClose();
      }}
    >
      <div
        className="zrjd-modal zrjd-modal-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zrjd-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Film size={16} color="var(--cc-accent, #3b9eff)" />
            <h3>{tt('智能镜头切分检测', 'Scene Cut Detection')}</h3>
          </div>
          <button
            type="button"
            className="zrjd-icon-btn zrjd-btn-sm"
            disabled={scanning || applying}
            onClick={onClose}
            aria-label={tt('关闭', 'Close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="zrjd-modal-body">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
              {tt('目标视频片段：', 'Video Clip:')}
            </span>
            <PillSelect
              size="sm"
              style={{ flex: 1, height: 32, fontSize: 12 }}
              value={pickedItemId}
              disabled={scanning || applying}
              aria-label={tt('目标视频片段', 'Video Clip')}
              onChange={(val) => {
                setPickedItemId(val);
                setCuts([]);
              }}
              options={
                videoItems.length === 0
                  ? [{ value: '', label: tt('时间轴暂无视频片段', 'No video clips on timeline') }]
                  : videoItems.map((it) => ({
                      value: it.id,
                      label: `[${it.track}] ${it.name} (${(it.durationInFrames / fps).toFixed(1)}s)`,
                    }))
              }
            />
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12 }}>{tt('镜头切换灵敏度：', 'Cut Sensitivity:')}</span>
              <div className="zrjd-chip-group">
                {SENSITIVITY_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    disabled={scanning || applying}
                    className={`zrjd-chip${Math.abs(threshold - p.threshold) < 0.01 ? ' active' : ''}`}
                    onClick={() => setThreshold(p.threshold)}
                  >
                    {tt(p.zh, p.en)}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>{tt('检测阈值', 'Threshold')}</span>
                  <strong>{threshold.toFixed(2)}</strong>
                </div>
                <input
                  type="range"
                  min={0.05}
                  max={0.95}
                  step={0.01}
                  value={threshold}
                  disabled={scanning || applying}
                  onChange={(e) => setThreshold(Number(e.target.value))}
                />
                <small style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>
                  {tt('数值越小越敏感，检测出的切点越多', 'Lower = more sensitive')}
                </small>
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>{tt('最短镜头时长', 'Min Shot Duration')}</span>
                  <strong>{minClipSec.toFixed(2)}s</strong>
                </div>
                <input
                  type="range"
                  min={0.2}
                  max={10}
                  step={0.05}
                  value={minClipSec}
                  disabled={scanning || applying}
                  onChange={(e) => setMinClipSec(Number(e.target.value))}
                />
                <small style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>
                  {tt('防止闪烁或渐变产生过碎片段', 'Avoids ultra-short accidental cuts')}
                </small>
              </label>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            {scanning ? (
              <button type="button" className="zrjd-btn zrjd-btn-danger zrjd-btn-sm" onClick={handleCancelScan}>
                {tt('取消扫描', 'Cancel Scan')}
              </button>
            ) : (
              <button
                type="button"
                className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                disabled={!targetItem || applying}
                onClick={() => void handleScan()}
              >
                <Sparkles size={13} />
                {cuts.length > 0 ? tt('重新扫描切点', 'Re-scan Cuts') : tt('开始扫描切点', 'Scan Scene Cuts')}
              </button>
            )}

            {cuts.length > 0 && (
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                onClick={() =>
                  setCuts((prev) => prev.map((c) => ({ ...c, checked: !allChecked })))
                }
              >
                {allChecked ? <CheckSquare size={13} /> : <Square size={13} />}
                {allChecked ? tt('取消全选', 'Deselect All') : tt('全选切点', 'Select All')}
              </button>
            )}
          </div>

          {scanning && (
            <div className="zrjd-export-progress-card">
              <div className="zrjd-exp-row">
                <span>{tt('正在分析视频画面变化…', 'Analyzing scene changes…')}</span>
                <strong>{progress}%</strong>
              </div>
              <div className="zrjd-progress-track">
                <div className="zrjd-progress-fill" style={{ width: `${progress}%` }} />
              </div>
            </div>
          )}

          {error && <div className="zrjd-error-box">{error}</div>}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 240, overflowY: 'auto' }}>
            {cuts.length === 0 ? (
              <div className="zrjd-empty-hint">
                {scanning
                  ? tt('正在扫描镜头切点…', 'Scanning video frames…')
                  : tt('点击「开始扫描切点」，自动找出画面切换位置。', 'Click "Scan Scene Cuts" to detect shot transitions.')}
              </div>
            ) : (
              cuts.map((c, idx) => (
                <label
                  key={c.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '7px 10px',
                    borderRadius: 7,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    cursor: 'pointer',
                    fontSize: 12,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={c.checked}
                    disabled={applying}
                    onChange={() =>
                      setCuts((prev) =>
                        prev.map((item) => (item.id === c.id ? { ...item, checked: !item.checked } : item)),
                      )
                    }
                  />
                  <strong style={{ minWidth: 28 }}>#{idx + 1}</strong>
                  <span style={{ fontFamily: 'var(--font-mono)', flex: 1 }}>
                    {formatTimelineTime(c.timelineFrame, fps)}
                  </span>
                  <span className="zrjd-badge">
                    {c.kind === 'cut' ? tt('硬切', 'Cut') : tt('渐变', 'Transition')}
                  </span>
                  {onSeekFrame && (
                    <button
                      type="button"
                      className="zrjd-btn zrjd-btn-sm"
                      onClick={(e) => {
                        e.preventDefault();
                        onSeekFrame(c.timelineFrame);
                      }}
                    >
                      {tt('查看画面', 'Preview')}
                    </button>
                  )}
                </label>
              ))
            )}
          </div>
        </div>

        <div className="zrjd-modal-footer" style={{ alignItems: 'center' }}>
          <span style={{ marginRight: 'auto', fontSize: 12, color: 'var(--text-secondary)' }}>
            {tt('已选 {n} 个切点', 'Selected {n} cut(s)', { n: selectedCuts.length })}
          </span>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            disabled={scanning || applying}
            onClick={onClose}
          >
            {tt('关闭', 'Close')}
          </button>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            disabled={selectedCuts.length === 0 || scanning || applying}
            onClick={() => void handleAddMarkers()}
          >
            <Bookmark size={13} />
            {tt('在切点添加标记', 'Add Markers')}
          </button>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
            disabled={selectedCuts.length === 0 || scanning || applying}
            onClick={() => void handleSplitAtCuts()}
          >
            <Scissors size={13} />
            {tt('在切点自动切分片段', 'Split Clip at Cuts')}
          </button>
        </div>
      </div>
    </div>
  );
}
