import { useEffect, useRef, useState } from 'react';
import type { FramePlan, PlannedLayer, ReadbackPixelFormat, ReadbackTicket } from '../../core/contracts';
import type { ClipEffect, TransitionDirection, TransitionType } from '../../core/types';
import { sharedFontRegistry } from '../../layers/FontRegistry';
import { planFrame } from '../../renderer/planFrame';
import { createUnifiedCompositor } from '../../renderer/UnifiedCompositor';
import { BrowserLayerTextureProvider } from '../renderer/BrowserLayerTextureProvider';
import { RendererVideoPool } from '../renderer/RendererVideoPool';

function collectPlanMediaRefs(
  plan: FramePlan,
  outAssets: Set<string>,
  prefetchPool?: RendererVideoPool,
  acceptNv12 = false,
): void {
  const handleLayer = (layer: PlannedLayer) => {
    const aid = layer.sourceAssetId ?? layer.itemId;
    if (aid) outAssets.add(aid);
    if (
      prefetchPool &&
      layer.src &&
      (layer.kind === 'video' || layer.kind === 'gif' || layer.kind === 'image')
    ) {
      prefetchPool.prefetch(
        aid,
        layer.src,
        layer.sourceFrame ?? 0,
        plan.fps,
        acceptNv12 ? { acceptNv12: true } : undefined,
      );
    }
  };
  for (const l of plan.layers) {
    handleLayer(l);
  }
  for (const tr of plan.transitions) {
    handleLayer(tr.outgoingLayer);
    handleLayer(tr.incomingLayer);
  }
}

function rgbaToNv12Bt709Tv(
  rgba: Uint8Array,
  width: number,
  height: number,
  out: Uint8Array,
): Uint8Array {
  const yPlaneSize = width * height;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    let rgbaOff = rowOff * 4;
    for (let x = 0; x < width; x += 1) {
      const r = rgba[rgbaOff]! / 255;
      const g = rgba[rgbaOff + 1]! / 255;
      const b = rgba[rgbaOff + 2]! / 255;
      rgbaOff += 4;
      const yVal = Math.round(16 + 219 * (0.2126 * r + 0.7152 * g + 0.0722 * b));
      out[rowOff + x] = yVal < 16 ? 16 : yVal > 235 ? 235 : yVal;
    }
  }
  const halfH = height >> 1;
  const halfW = width >> 1;
  const inv1020 = 1 / 1020;
  for (let uvY = 0; uvY < halfH; uvY += 1) {
    const srcRow0 = uvY * 2 * width * 4;
    const srcRow1 = (uvY * 2 + 1) * width * 4;
    const dstRow = yPlaneSize + uvY * width;
    for (let uvX = 0; uvX < halfW; uvX += 1) {
      const i00 = srcRow0 + uvX * 8;
      const i10 = i00 + 4;
      const i01 = srcRow1 + uvX * 8;
      const i11 = i01 + 4;
      const rAvg = (rgba[i00]! + rgba[i10]! + rgba[i01]! + rgba[i11]!) * inv1020;
      const gAvg = (rgba[i00 + 1]! + rgba[i10 + 1]! + rgba[i01 + 1]! + rgba[i11 + 1]!) * inv1020;
      const bAvg = (rgba[i00 + 2]! + rgba[i10 + 2]! + rgba[i01 + 2]! + rgba[i11 + 2]!) * inv1020;
      const cb = Math.round(128 + 224 * (-0.114572 * rAvg - 0.385428 * gAvg + 0.5 * bAvg));
      const cr = Math.round(128 + 224 * (0.5 * rAvg - 0.454153 * gAvg - 0.045847 * bAvg));
      const uvIdx = dstRow + uvX * 2;
      out[uvIdx] = cb < 16 ? 16 : cb > 240 ? 240 : cb;
      out[uvIdx + 1] = cr < 16 ? 16 : cr > 240 ? 240 : cr;
    }
  }
  return out.subarray(0, yPlaneSize + (yPlaneSize >> 1));
}

export function HeadlessExportView() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [status, setStatus] = useState('Initializing headless GPU compositor...');

  useEffect(() => {
    let cancelled = false;
    const bridge = window.zrjdExport;
    if (!bridge) {
      setStatus('Missing zrjdExport preload bridge');
      return;
    }

    const run = async () => {
      try {
        const initPayload = await bridge.getJob();
        if (cancelled) return;
        const { job, projectDoc, decodeBaseUrl, decodeToken, pipePort, pipeToken, importedFonts } = initPayload;
        if (Array.isArray(importedFonts) && importedFonts.length > 0) {
          sharedFontRegistry.registerImportedFonts(importedFonts, decodeBaseUrl, decodeToken);
        }
        const timeline = projectDoc.timelines[job.timelineId];
        if (!timeline) {
          throw new Error(`Timeline "${job.timelineId}" not found in snapshot`);
        }

        const canvas = canvasRef.current;
        if (!canvas) throw new Error('Headless canvas element unavailable');
        canvas.width = job.width;
        canvas.height = job.height;

        const forceCpu = Boolean(job.forceCpuRender || job.simulateGpuFailure);
        const compositor = createUnifiedCompositor({
          forceCpu,
          allowOffscreenReinit: job.kind === 'export',
          simulateLayerFailureKinds: job.simulateGpuLayerFailureKinds,
          simulateFrameFailureRange: job.simulateGpuFrameFailureRange,
        });
        const initTel = await compositor.init(canvas);
        let warmupStats: { compiledPrograms: number; warnings: string[] } | null = null;
        if (initTel.backend === 'webgl2') {
          const fxItems: ClipEffect[] = [];
          const transitions: Array<{
            type: TransitionType;
            direction?: TransitionDirection;
            customFrag?: string;
            customUniforms?: Record<string, number>;
          }> = [];
          let hasMosaic = false;
          let hasMask = false;
          for (const item of Object.values(timeline.items)) {
            if (item.disabled) continue;
            if (Array.isArray(item.effects) && item.effects.length > 0) {
              fxItems.push(...item.effects);
            }
            if (item.kind === 'mosaic' || item.mosaic) hasMosaic = true;
            if (item.mask) hasMask = true;
          }
          for (const tr of Object.values(timeline.transitions)) {
            if (tr.enabled === false) continue;
            transitions.push({
              type: tr.type,
              direction: tr.direction,
              customFrag: tr.customFrag,
              customUniforms: tr.customUniforms,
            });
          }
          const warmRes = await compositor.warmup({
            fxItems,
            transitions,
            customShaders: projectDoc.customShaders,
            hasMosaic,
            hasMask,
          });
          warmupStats = {
            compiledPrograms: warmRes.compiledPrograms,
            warnings: warmRes.warnings,
          };
        }
        const textures = new BrowserLayerTextureProvider(
          job.kind === 'export' ? job.fps : timeline.fps,
          decodeBaseUrl,
          decodeToken,
        );
        const videoPool = new RendererVideoPool('export', decodeBaseUrl, decodeToken);
        let rgbaBuffer: Uint8Array | null = null;
        const getRgbaBuffer = () => {
          if (!rgbaBuffer) {
            rgbaBuffer = new Uint8Array(job.width * job.height * 4);
          }
          return rgbaBuffer;
        };

        const encodePixelFormat: ReadbackPixelFormat =
          job.kind === 'export' &&
          initTel.backend === 'webgl2' &&
          !job.transparentBackground &&
          job.codec !== 'prores' &&
          job.codec !== 'prores4444' &&
          job.codec !== 'vp8' &&
          job.width % 4 === 0 &&
          job.height % 2 === 0 &&
          Boolean(compositor.supportsAsyncReadback?.())
            ? 'nv12'
            : 'rgba';

        const streamFramesPass = async (useFallbackEncoder: boolean) => {
          let lastBackend = initTel.backend;
          let fallbackReason = job.simulateGpuFailure
            ? 'ZRJD_SIMULATE_GPU_FAILURE'
            : initTel.fallbackReason;
          let assistFrames = 0;
          const assistReasons = new Set<string>();
          const recordAssistTel = (tel: {
            cpuAssistedFrame?: boolean;
            cpuAssistedLayers?: number;
            cpuAssistReasons?: string[];
          }): void => {
            if (tel.cpuAssistedFrame || (tel.cpuAssistedLayers ?? 0) > 0) {
              assistFrames += 1;
              for (const r of tel.cpuAssistReasons ?? []) {
                if (assistReasons.size >= 5) break;
                if (r) assistReasons.add(r);
              }
            }
          };

          const useAsyncPipeline =
            job.kind === 'export' && Boolean(compositor.supportsAsyncReadback?.());
          const passPixelFormat: ReadbackPixelFormat = useAsyncPipeline
            ? encodePixelFormat
            : 'rgba';

          await bridge.startStream({
            useFallbackEncoder,
            renderBackend: lastBackend,
            pixelFormat: passPixelFormat,
          });
          await bridge.connectStream(pipePort, pipeToken);

          if (job.kind === 'export') {
            const total = Math.max(1, job.endFrameExclusive - job.startFrame);
            let prevActive = new Set<string>();
            const planCache = new Map<number, FramePlan>();
            const planOpts = (
              job.transparentBackground || job.isolatedItemId
                ? {
                    ...(job.transparentBackground ? { transparentBackground: true } : {}),
                    ...(job.isolatedItemId ? { isolatedItemId: job.isolatedItemId } : {}),
                  }
                : undefined
            ) as Parameters<typeof planFrame>[3];
            const getPlan = (frameIdx: number): FramePlan => {
              let p = planCache.get(frameIdx);
              if (!p) {
                const rawPlan = planFrame(projectDoc, job.timelineId, frameIdx, planOpts);
                const withAlpha =
                  job.transparentBackground &&
                  !(rawPlan as { transparentBackground?: boolean }).transparentBackground
                    ? ({ ...rawPlan, transparentBackground: true } as FramePlan)
                    : rawPlan;
                p =
                  withAlpha.width === job.width && withAlpha.height === job.height
                    ? withAlpha
                    : { ...withAlpha, width: job.width, height: job.height };
                planCache.set(frameIdx, p);
              }
              return p;
            };

            let inWriteFrame = false;
            const writeErrors = new Set<unknown>();
            let firstWriteErr: unknown = null;
            if (useAsyncPipeline) {
              const PBO_RING_SIZE = 3;
              const frameByteLen =
                passPixelFormat === 'nv12'
                  ? Math.floor((job.width * job.height * 3) / 2)
                  : job.width * job.height * 4;
              const writeBufs = Array.from(
                { length: PBO_RING_SIZE },
                () => new Uint8Array(frameByteLen),
              );
              const writeSlots: Array<Promise<void> | null> = [null, null, null];
              let pendingTicket: ReadbackTicket | null = null;
              let pendingFrameIdx = -1;
              let fallbackSlotCursor = 0;

              const readSyncIntoSlot = (slotIdx: number): Uint8Array => {
                const pixels = compositor.readPixelsTopDown(getRgbaBuffer());
                if (passPixelFormat === 'nv12') {
                  return rgbaToNv12Bt709Tv(pixels, job.width, job.height, writeBufs[slotIdx]!);
                }
                writeBufs[slotIdx]!.set(pixels.subarray(0, frameByteLen));
                return writeBufs[slotIdx]!;
              };

              try {
                try {
                  for (let f = job.startFrame; f < job.endFrameExclusive; f += 1) {
                    if (cancelled) throw new Error('Headless export cancelled');
                    if (firstWriteErr !== null) throw firstWriteErr;

                    const plan = getPlan(f);
                    const activeWindowAssets = new Set<string>();
                    const wantNv12Prefetch = lastBackend === 'webgl2';
                    for (let look = 0; look <= 4; look += 1) {
                      if (f + look < job.endFrameExclusive) {
                        collectPlanMediaRefs(
                          getPlan(f + look),
                          activeWindowAssets,
                          videoPool,
                          wantNv12Prefetch,
                        );
                      }
                    }

                    const tel = await compositor.renderFrame(plan, textures, videoPool);
                    lastBackend = tel.backend;
                    if (tel.fallbackReason) fallbackReason = tel.fallbackReason;
                    recordAssistTel(tel);

                    if (tel.backend === 'cpu-fallback' || tel.invalidatedPendingReadbacks === true) {
                      if (pendingTicket !== null) {
                        compositor.discardPendingReadbacks?.();
                        const prevSlot = pendingTicket.slot;
                        const prevFrame = pendingFrameIdx;
                        pendingTicket = null;
                        pendingFrameIdx = -1;
                        if (writeSlots[prevSlot]) {
                          await writeSlots[prevSlot];
                          writeSlots[prevSlot] = null;
                        }
                        if (firstWriteErr !== null) throw firstWriteErr;
                        const prevPlan = getPlan(prevFrame);
                        await compositor.renderFrame(prevPlan, textures, videoPool);
                        const prevOut = readSyncIntoSlot(prevSlot);
                        inWriteFrame = true;
                        await bridge.writeRawFrame(prevFrame, prevOut);
                        inWriteFrame = false;
                        planCache.delete(prevFrame);
                        await compositor.renderFrame(plan, textures, videoPool);
                      }

                      let hasExited = false;
                      for (const prevId of prevActive) {
                        if (!activeWindowAssets.has(prevId)) {
                          hasExited = true;
                          break;
                        }
                      }
                      if (hasExited) {
                        await videoPool.releaseInactiveCursors(activeWindowAssets);
                      }
                      prevActive = activeWindowAssets;

                      const slot = fallbackSlotCursor % PBO_RING_SIZE;
                      fallbackSlotCursor += 1;
                      if (writeSlots[slot]) {
                        await writeSlots[slot];
                        writeSlots[slot] = null;
                      }
                      if (firstWriteErr !== null) throw firstWriteErr;
                      const outBuf = readSyncIntoSlot(slot);
                      inWriteFrame = true;
                      await bridge.writeRawFrame(f, outBuf);
                      inWriteFrame = false;
                      planCache.delete(f);
                    } else {
                      if (pendingTicket !== null) {
                        const ticket = pendingTicket;
                        const prevFrame = pendingFrameIdx;
                        pendingTicket = null;
                        pendingFrameIdx = -1;
                        if (writeSlots[ticket.slot]) {
                          await writeSlots[ticket.slot];
                          writeSlots[ticket.slot] = null;
                        }
                        if (firstWriteErr !== null) throw firstWriteErr;
                        const readBuf = await compositor.finishAsyncReadback!(
                          ticket,
                          writeBufs[ticket.slot],
                        );
                        writeSlots[ticket.slot] = bridge
                          .writeRawFrame(prevFrame, readBuf)
                          .catch((err) => {
                            writeErrors.add(err);
                            if (firstWriteErr === null) firstWriteErr = err;
                          });
                        planCache.delete(prevFrame);
                      }

                      let hasExited = false;
                      for (const prevId of prevActive) {
                        if (!activeWindowAssets.has(prevId)) {
                          hasExited = true;
                          break;
                        }
                      }
                      if (hasExited) {
                        await videoPool.releaseInactiveCursors(activeWindowAssets);
                      }
                      prevActive = activeWindowAssets;

                      const nextTicket = compositor.beginAsyncReadback?.(passPixelFormat) ?? null;
                      if (nextTicket) {
                        pendingTicket = nextTicket;
                        pendingFrameIdx = f;
                      } else {
                        const slot = fallbackSlotCursor % PBO_RING_SIZE;
                        fallbackSlotCursor += 1;
                        if (writeSlots[slot]) {
                          await writeSlots[slot];
                          writeSlots[slot] = null;
                        }
                        if (firstWriteErr !== null) throw firstWriteErr;
                        const outBuf = readSyncIntoSlot(slot);
                        inWriteFrame = true;
                        await bridge.writeRawFrame(f, outBuf);
                        inWriteFrame = false;
                        planCache.delete(f);
                      }
                    }

                    if (firstWriteErr !== null) throw firstWriteErr;

                    if ((f - job.startFrame) % 10 === 0) {
                      setStatus(`Rendering ${f - job.startFrame + 1}/${total} (${lastBackend})`);
                    }
                  }

                  if (firstWriteErr === null && pendingTicket !== null) {
                    const ticket = pendingTicket;
                    const prevFrame = pendingFrameIdx;
                    pendingTicket = null;
                    pendingFrameIdx = -1;
                    if (writeSlots[ticket.slot]) {
                      await writeSlots[ticket.slot];
                      writeSlots[ticket.slot] = null;
                    }
                    if (firstWriteErr !== null) throw firstWriteErr;
                    const readBuf = await compositor.finishAsyncReadback!(
                      ticket,
                      writeBufs[ticket.slot],
                    );
                    writeSlots[ticket.slot] = bridge
                      .writeRawFrame(prevFrame, readBuf)
                      .catch((err) => {
                        writeErrors.add(err);
                        if (firstWriteErr === null) firstWriteErr = err;
                      });
                    planCache.delete(prevFrame);
                  }
                  await Promise.all(writeSlots.map((p) => p ?? Promise.resolve()));
                  if (firstWriteErr !== null) throw firstWriteErr;
                  await videoPool.releaseInactiveCursors(new Set<string>());
                } finally {
                  await Promise.allSettled(
                    writeSlots.filter((p): p is Promise<void> => p !== null),
                  );
                  compositor.discardPendingReadbacks?.();
                }
              } catch (streamErr) {
                if (cancelled || (!inWriteFrame && !writeErrors.has(streamErr))) throw streamErr;
                // Pipe/encoder closed early (e.g. HW encoder exited) -> let finishStream report retryFallback cleanly
              }
            } else {
              try {
                for (let f = job.startFrame; f < job.endFrameExclusive; f += 1) {
                  if (cancelled) throw new Error('Headless export cancelled');
                  const plan = getPlan(f);
                  planCache.delete(f);

                  // 2-frame lookahead decode pipelining before GPU render / readback / IPC frame write
                  const activeWindowAssets = new Set<string>();
                  collectPlanMediaRefs(plan, activeWindowAssets, videoPool);
                  if (f + 1 < job.endFrameExclusive) {
                    collectPlanMediaRefs(getPlan(f + 1), activeWindowAssets, videoPool);
                  }
                  if (f + 2 < job.endFrameExclusive) {
                    collectPlanMediaRefs(getPlan(f + 2), activeWindowAssets, videoPool);
                  }

                  const tel = await compositor.renderFrame(plan, textures, videoPool);
                  lastBackend = tel.backend;
                  if (tel.fallbackReason) fallbackReason = tel.fallbackReason;
                  recordAssistTel(tel);

                  let hasExited = false;
                  for (const prevId of prevActive) {
                    if (!activeWindowAssets.has(prevId)) {
                      hasExited = true;
                      break;
                    }
                  }
                  if (hasExited) {
                    await videoPool.releaseInactiveCursors(activeWindowAssets);
                  }
                  prevActive = activeWindowAssets;

                  const pixels = compositor.readPixelsTopDown(getRgbaBuffer());
                  inWriteFrame = true;
                  await bridge.writeRawFrame(f, pixels);
                  inWriteFrame = false;

                  if ((f - job.startFrame) % 10 === 0) {
                    setStatus(`Rendering ${f - job.startFrame + 1}/${total} (${lastBackend})`);
                  }
                }
                await videoPool.releaseInactiveCursors(new Set<string>());
              } catch (streamErr) {
                if (cancelled || !inWriteFrame) throw streamErr;
                // Pipe/encoder closed early (e.g. HW encoder exited) -> let finishStream report retryFallback cleanly
              }
            }
          } else {
            for (let i = 0; i < job.frames.length; i += 1) {
              if (cancelled) throw new Error('Headless export cancelled');
              const f = job.frames[i]!;
              const rawPlan = planFrame(projectDoc, job.timelineId, f);
              const plan =
                rawPlan.width === job.width && rawPlan.height === job.height
                  ? rawPlan
                  : { ...rawPlan, width: job.width, height: job.height };

              const tel = await compositor.renderFrame(plan, textures, videoPool);
              lastBackend = tel.backend;
              if (tel.fallbackReason) fallbackReason = tel.fallbackReason;
              recordAssistTel(tel);

              const pixels = compositor.readPixelsTopDown(getRgbaBuffer());
              await bridge.writeRawFrame(f, pixels);
              setStatus(`Extracting frame ${i + 1}/${job.frames.length} (${lastBackend})`);
            }
          }

          const effectiveFallbackReason =
            lastBackend === 'webgl2' && assistFrames > 0
              ? `cpu-assist: ${assistFrames} frames${assistReasons.size > 0 ? `; ${[...assistReasons].join(' | ')}` : ''}`
              : fallbackReason;
          return bridge.finishStream({
            renderBackend: lastBackend,
            ...(effectiveFallbackReason ? { fallbackReason: effectiveFallbackReason } : {}),
            ...(warmupStats ? { warmupCompiledPrograms: warmupStats.compiledPrograms } : {}),
            ...(warmupStats && warmupStats.warnings.length > 0
              ? { warmupWarnings: warmupStats.warnings }
              : {}),
          });
        };

        try {
          let fin = await streamFramesPass(false);
          if (!fin.ok && fin.retryFallback) {
            setStatus(`HW encoder failed (${fin.error}), retrying software encoder...`);
            fin = await streamFramesPass(true);
          }
          if (!fin.ok) {
            throw new Error(fin.error);
          }
          setStatus('Headless render completed');
        } finally {
          bridge.disconnectStream();
          compositor.dispose();
          await videoPool.dispose();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus(`Headless export error: ${msg}`);
        await bridge.reportError(msg).catch(() => {});
      }
    };

    void run();
    return () => {
      cancelled = true;
      bridge.disconnectStream();
    };
  }, []);

  return (
    <div style={{ width: '100vw', height: '100vh', background: '#000', overflow: 'hidden', position: 'relative' }}>
      <canvas ref={canvasRef} style={{ display: 'block', width: '100%', height: '100%' }} />
      <div
        style={{
          position: 'absolute',
          left: 12,
          bottom: 12,
          fontSize: 12,
          color: '#9ca3af',
          fontFamily: 'monospace',
        }}
      >
        {status}
      </div>
    </div>
  );
}
