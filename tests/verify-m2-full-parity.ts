import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, readFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { DirectoryWatchController } from '../electron/directoryWatch';
import {
  EXPLAINER_TEMPLATE_CATALOG,
  FX_CATALOG,
  FX_ORDER,
  LUT_ORDER,
  PAPER_PRESET_IDS,
  TRANSITION_ORDER,
  VECTOR_SHAPE_DEFAULTS,
} from '../src/core/catalogs';
import type { WatchImportEvent } from '../src/core/contracts';
import { readProject, saveProject } from '../src/core/projectStore';
import { createDefaultTimelineDoc, createEmptyProjectDoc, parseProjectDoc } from '../src/core/schema';
import {
  inspectImageCompatibility,
  inspectImageHeaderBytes,
} from '../src/media/imageCompatibility';
import {
  findElectronBinary,
  findElectronMainEntry,
  HeadlessExportRunner,
} from '../src/server/HeadlessExportRunner';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  assert,
  assertNonBlankSurface,
  cleanDir,
  computePixelParityMetrics,
  decodeImageToRgba,
  ensureDir,
  getFfmpegBins,
  REPO_ROOT,
  runProcess,
  synthesizeTestImage,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

// ── CDP & Process Helpers ─────────────────────────────────────────────────────

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpGetJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        if ((res.statusCode ?? 500) >= 400) {
          reject(new Error(`HTTP ${res.statusCode}: ${body}`));
          return;
        }
        try {
          resolve(JSON.parse(body) as T);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
  });
}

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      const msg = JSON.parse(raw) as {
        id?: number;
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${String((ev as { message?: string }).message ?? ev)}`));
      });
    });
    const client = new CdpClient(ws);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    return client;
  }

  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP call timed out: ${method}`));
        }
      }, 20_000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'unknown'}`,
      );
    }
    return res.result?.value as T;
  }

  async waitFor<T>(fnExpr: string, desc: string, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.evalJs<T>(fnExpr);
        if (val) return val;
      } catch {
        // ignore transient eval errors
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out waiting for: ${desc}`);
  }

  async dispatchMouseDrag(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    steps = 5,
  ): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(x0),
      y: Math.round(y0),
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: Math.round(x0),
      y: Math.round(y0),
      button: 'left',
      clickCount: 1,
    });
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(x0 + (x1 - x0) * t),
        y: Math.round(y0 + (y1 - y0) * t),
        buttons: 1,
      });
    }
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: Math.round(x1),
      y: Math.round(y1),
      button: 'left',
      clickCount: 1,
    });
  }

  async dispatchClick(x: number, y: number, clickCount = 1): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(x),
      y: Math.round(y),
    });
    for (let c = 1; c <= clickCount; c += 1) {
      await this.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: Math.round(x),
        y: Math.round(y),
        button: 'left',
        clickCount: c,
      });
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: Math.round(x),
        y: Math.round(y),
        button: 'left',
        clickCount: c,
      });
    }
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForPageWsUrl(port: number, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await httpGetJson<CdpTarget[]>(`http://127.0.0.1:${port}/json/list`);
      const page = targets.find(
        (t) =>
          t.type === 'page' &&
          Boolean(t.webSocketDebuggerUrl) &&
          !t.url.startsWith('devtools://'),
      );
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`CDP page target did not appear on port ${port}`);
}

async function listChildPidsWindows(parentPid: number): Promise<number[]> {
  if (process.platform !== 'win32') return [];
  const res = await runProcess('pwsh', [
    '-NoProfile',
    '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${parentPid}" | Select-Object -ExpandProperty ProcessId`,
  ]).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
  return res.stdout
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

async function isPidRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function killProcessTree(pid: number): Promise<void> {
  if (pid <= 0) return;
  if (process.platform === 'win32') {
    await runProcess('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => {});
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}

// ── [1/5] Full Visual Frame-by-Frame Parity (WebGL2 vs CPU vs High-Quality Export) ─

async function testFullVisualParity(workDir: string): Promise<void> {
  console.log('=== [1/5] Testing full visual parity (WebGL2 vs CPU vs HQ Export, MAE <= 2.5/255) ===');

  const dataDir = await cleanDir(path.join(workDir, 'm2_visual_parity_data'));
  const imgPath = path.join(workDir, 'parity_base.png');
  const vidPath = path.join(workDir, 'parity_vid.mp4');
  await synthesizeTestImage(imgPath, 640, 360);
  await synthesizeTestMp4(vidPath, {
    durationSec: 4,
    width: 640,
    height: 360,
    fps: 30,
    pattern: 'smptebars',
  });

  const width = 640;
  const height = 360;
  const fps = 30;
  const doc = createEmptyProjectDoc({
    id: 'm2-full-parity',
    name: 'M2 Full Visual Parity',
    fps,
    width,
    height,
  });
  doc.media['vid-src'] = {
    id: 'vid-src',
    name: 'parity_vid.mp4',
    kind: 'video',
    src: vidPath,
    durationInFrames: 120,
    fps,
    width,
    height,
    hasAudio: true,
  };
  doc.media['img-src'] = {
    id: 'img-src',
    name: 'parity_base.png',
    kind: 'image',
    src: imgPath,
    durationInFrames: 120,
    width,
    height,
  };

  // Nested compound sequence featuring torn-paper outline + mask
  const childSeq = createDefaultTimelineDoc({
    id: 'sub-torn',
    name: 'TornPaperSeq',
    fps,
    width,
    height,
  });
  childSeq.items['sub-bg'] = {
    id: 'sub-bg',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 60,
    name: 'SubBG',
    kind: 'solid',
    props: { paperPreset: 'crimson-archive' },
  };
  childSeq.items['sub-fg'] = {
    id: 'sub-fg',
    track: 'V2',
    startFrame: 0,
    durationInFrames: 60,
    name: 'SubFG',
    kind: 'image',
    src: imgPath,
    sourceAssetId: 'img-src',
    transform: { scale: 0.7 },
    props: {
      layerOutlineEnabled: true,
      layerOutlineStyle: 'torn-paper',
      layerOutlineWidth: 8,
      layerOutlineColor: '#f8f5ee',
      layerOutlineOpacity: 100,
    },
  };
  childSeq.itemOrderByTrack.V1 = ['sub-bg'];
  childSeq.itemOrderByTrack.V2 = ['sub-fg'];
  doc.timelines['sub-torn'] = childSeq;

  const tl = createDefaultTimelineDoc({ id: 'main', name: 'M2 Main', fps, width, height });
  tl.trackOrder = ['C1', 'V3', 'V2', 'V1', 'A1'];
  tl.tracks = {
    C1: { kind: 'caption', name: 'C1', captions: { enabled: false, template: 'bili', pacing: 'phrase', words: [] } },
    V3: { kind: 'video', name: 'V3' },
    V2: { kind: 'video', name: 'V2' },
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
  };
  tl.itemOrderByTrack = { C1: [], V3: [], V2: [], V1: [], A1: [] };

  const sampleFrames: number[] = [];
  let cursor = 0;
  const slotLen = 10;

  // All 37 FX + 16 LUTs
  for (const fxOrLut of [...FX_ORDER, ...LUT_ORDER]) {
    const id = `fxslot-${cursor}`;
    const cat = FX_CATALOG[fxOrLut];
    const overrides: Record<string, number> = {};
    for (const p of cat?.props ?? []) {
      if (typeof p.default === 'number') overrides[p.key] = p.default;
    }
    if (fxOrLut === 'builtin:fx-ascii-rain') {
      const bgId = `fxbg-${cursor}`;
      tl.items[bgId] = {
        id: bgId,
        track: 'V1',
        startFrame: cursor,
        durationInFrames: slotLen,
        name: 'ascii-rain-bg',
        kind: 'solid',
        props: { paperPreset: 'none', color: '#000000' },
      };
      tl.itemOrderByTrack.V1!.push(bgId);
      tl.items[id] = {
        id,
        track: 'V2',
        startFrame: cursor,
        durationInFrames: slotLen,
        name: fxOrLut,
        kind: 'image',
        src: imgPath,
        sourceAssetId: 'img-src',
        effects: [{ id: `eff-${cursor}`, assetId: fxOrLut, overrides }],
      };
      tl.itemOrderByTrack.V2!.push(id);
    } else {
      tl.items[id] = {
        id,
        track: 'V1',
        startFrame: cursor,
        durationInFrames: slotLen,
        name: fxOrLut,
        kind: 'image',
        src: imgPath,
        sourceAssetId: 'img-src',
        effects: [{ id: `eff-${cursor}`, assetId: fxOrLut, overrides }],
      };
      tl.itemOrderByTrack.V1!.push(id);
    }
    sampleFrames.push(cursor + 5);
    cursor += slotLen;
  }

  // All 21 visual transitions
  let prevId = tl.itemOrderByTrack.V1![tl.itemOrderByTrack.V1!.length - 1]!;
  for (const trType of TRANSITION_ORDER) {
    const id = `trslot-${cursor}`;
    tl.items[id] = {
      id,
      track: 'V1',
      startFrame: cursor,
      durationInFrames: slotLen,
      name: trType,
      kind: 'solid',
      props: { paperPreset: 'crimson-archive' },
    };
    tl.itemOrderByTrack.V1!.push(id);
    tl.transitions[`tr-${cursor}`] = {
      id: `tr-${cursor}`,
      type: trType,
      durationInFrames: 8,
      outgoingItemId: prevId,
      incomingItemId: id,
      trackId: 'V1',
      enabled: true,
    };
    sampleFrames.push(cursor + 1);
    prevId = id;
    cursor += slotLen;
  }

  // 5 paper presets (warm-xuan, crimson-archive, ink-blueprint, slate-grid, custom)
  for (const paperId of PAPER_PRESET_IDS.filter((p) => p !== 'none')) {
    const id = `paperslot-${cursor}`;
    tl.items[id] = {
      id,
      track: 'V1',
      startFrame: cursor,
      durationInFrames: slotLen,
      name: paperId,
      kind: 'solid',
      props: {
        paperPreset: paperId,
        ...(paperId === 'custom'
          ? {
              paperCenterColor: '#2d3748',
              paperMidColor: '#1a202c',
              paperEdgeColor: '#0d1117',
              paperLineColor: '#d4af37',
              paperGrain: 20,
              paperVignette: 30,
              paperAccentLine: true,
            }
          : {}),
      },
    };
    tl.itemOrderByTrack.V1!.push(id);
    sampleFrames.push(cursor + 4);
    cursor += slotLen;
  }

  // 10 explainers (testing batch unified palette too)
  for (const kit of EXPLAINER_TEMPLATE_CATALOG) {
    const id = `expslot-${cursor}`;
    tl.items[id] = {
      id,
      track: 'V1',
      startFrame: cursor,
      durationInFrames: slotLen,
      name: kit.id,
      kind: 'motion-graphic',
      templateId: kit.id,
      width,
      height,
      props: {
        ...kit.defaultProps,
        themePreset: 'crimson-archive',
        visualStyle: 'classic',
        ...(kit.id === 'zuoren-explainer-map-route' ? { mapImageSrc: imgPath, mapBgOpacity: 60 } : {}),
      },
    };
    tl.itemOrderByTrack.V1!.push(id);
    sampleFrames.push(cursor + 8);
    cursor += slotLen;
  }

  // Rich text 4 animations + per-line-baseline underline
  for (const richAnim of ['typewriter', 'baseline-up', 'stagger-up', 'word-stagger'] as const) {
    const id = `richslot-${cursor}`;
    tl.items[id] = {
      id,
      track: 'V1',
      startFrame: cursor,
      durationInFrames: slotLen,
      name: richAnim,
      kind: 'text',
      props: {
        text: '逐行基线红底杠\n富文本四动效',
        fontSize: 32,
        color: '#f4ecda',
        entrance: richAnim,
        entranceFrames: 8,
        underlineMode: 'per-line-baseline',
        underlineColor: '#c83228',
        underlineThickness: 4,
      },
    };
    tl.itemOrderByTrack.V1!.push(id);
    sampleFrames.push(cursor + 5);
    cursor += slotLen;
  }

  // Vector path growth
  {
    const id = `vecslot-${cursor}`;
    tl.items[id] = {
      id,
      track: 'V1',
      startFrame: cursor,
      durationInFrames: slotLen,
      name: 'path-growth',
      kind: 'shape',
      props: { shapeKind: 'path', ...VECTOR_SHAPE_DEFAULTS.path, drawStartSec: 0, drawDurationSec: 0.3 },
    };
    tl.itemOrderByTrack.V1!.push(id);
    sampleFrames.push(cursor + 5);
    cursor += slotLen;
  }

  // 2.5D perspective/skew + camera parallax + posterizeFps
  {
    const slotStart = cursor;
    tl.items['cam-m2'] = {
      id: 'cam-m2',
      track: 'V3',
      startFrame: slotStart,
      durationInFrames: slotLen,
      name: 'CamParallax',
      kind: 'camera',
      props: { cameraScope: 'all-below' },
      keyframes: {
        x: [{ frame: 0, value: -16 }, { frame: 9, value: 16 }],
        scale: [{ frame: 0, value: 1.0 }, { frame: 9, value: 1.15 }],
      },
    };
    tl.items['bg-25d'] = {
      id: 'bg-25d',
      track: 'V1',
      startFrame: slotStart,
      durationInFrames: slotLen,
      name: '2.5D+Posterize',
      kind: 'video',
      src: vidPath,
      sourceAssetId: 'vid-src',
      srcInFrame: 0,
      sourceDurationInFrames: 120,
      posterizeFps: 10,
      transform: { perspective: 800, rotateX: 12, rotateY: -14, skewX: 6, scale: 0.78, parallax: 0.6 },
    };
    tl.itemOrderByTrack.V3!.push('cam-m2');
    tl.itemOrderByTrack.V1!.push('bg-25d');
    sampleFrames.push(slotStart + 5);
    cursor += slotLen;
  }

  // Compound sequence with torn-paper outline
  {
    const id = `seqslot-${cursor}`;
    tl.items[id] = {
      id,
      track: 'V1',
      startFrame: cursor,
      durationInFrames: slotLen,
      name: 'SeqTornPaper',
      kind: 'sequence',
      timelineId: 'sub-torn',
      transform: { scale: 0.88 },
      props: {
        layerOutlineEnabled: true,
        layerOutlineStyle: 'torn-paper',
        layerOutlineWidth: 6,
        layerOutlineColor: '#f8f5ee',
        layerOutlineOpacity: 100,
      },
    };
    tl.itemOrderByTrack.V1!.push(id);
    sampleFrames.push(cursor + 5);
    cursor += slotLen;
  }

  // Missing image mask graceful render (must fail closed without throwing; V1 backdrop stays intact)
  {
    const bgId = `missmask-bg-${cursor}`;
    const id = `missmask-${cursor}`;
    tl.items[bgId] = {
      id: bgId,
      track: 'V1',
      startFrame: cursor,
      durationInFrames: slotLen,
      name: 'MissingImageMaskBg',
      kind: 'solid',
      props: { paperPreset: 'warm-paper' },
    };
    tl.items[id] = {
      id,
      track: 'V2',
      startFrame: cursor,
      durationInFrames: slotLen,
      name: 'MissingImageMask',
      kind: 'image',
      src: imgPath,
      sourceAssetId: 'img-src',
      mask: {
        type: 'image',
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        maskSrc: path.join(workDir, 'does_not_exist_mask.png'),
        maskChannel: 'alpha',
      },
    };
    tl.itemOrderByTrack.V1!.push(bgId);
    tl.itemOrderByTrack.V2!.push(id);
    sampleFrames.push(cursor + 5);
    cursor += slotLen;
  }

  doc.timelines.main = tl;
  await saveProject(parseProjectDoc(doc), dataDir);

  const runner = new HeadlessExportRunner(dataDir);
  try {
    // 1. Render all sampled frames via WebGL2 GPU and CPU fallback
    const gpuFrames: Array<{ frame: number; path: string }> = [];
    const cpuFrames: Array<{ frame: number; path: string }> = [];
    for (let i = 0; i < sampleFrames.length; i += 45) {
      const batch = sampleFrames.slice(i, i + 45);
      const bIdx = Math.floor(i / 45) + 1;
      const gRes = await runner.renderFrames({
        projectId: doc.id,
        timelineId: 'main',
        frames: batch,
        format: 'png',
        fullResolution: true,
        outputDir: path.join(workDir, `parity_gpu_b${bIdx}`),
        timeoutMs: 90_000,
      });
      assert(gRes.ok && gRes.renderBackend === 'webgl2', `WebGL2 renderFrames batch ${bIdx} failed: ${gRes.renderBackend}`);
      gpuFrames.push(...(gRes.files ?? []));

      const cRes = await runner.renderFrames({
        projectId: doc.id,
        timelineId: 'main',
        frames: batch,
        format: 'png',
        fullResolution: true,
        forceCpu: true,
        simulateGpuFailure: true,
        outputDir: path.join(workDir, `parity_cpu_b${bIdx}`),
        timeoutMs: 90_000,
      });
      assert(cRes.ok && cRes.renderBackend === 'cpu-fallback', `CPU fallback batch ${bIdx} failed: ${cRes.renderBackend}`);
      cpuFrames.push(...(cRes.files ?? []));
    }
    assert(gpuFrames.length === sampleFrames.length && cpuFrames.length === sampleFrames.length, 'Missing GPU/CPU frame outputs');

    // 2. High-quality export (ProRes 4444 MOV for 4:4:4 chroma fidelity on 1px FX; composite straight alpha over black on extract to match opaque renderFrames)
    const exportMov = path.join(workDir, 'm2_hq_export.mov');
    const expRes = await runner.prepareAndRunExport({
      projectId: doc.id,
      timelineId: 'main',
      format: 'video',
      codec: 'prores4444',
      hw: 'auto',
      outputPath: exportMov,
      timeoutMs: 180_000,
    });
    assert(expRes.ok && expRes.renderBackend === 'webgl2' && existsSync(exportMov), `HQ ProRes export failed: ${JSON.stringify(expRes)}`);

    // Extract all sampled frames in one FFmpeg invocation (compositing straight alpha over black)
    const extractedDir = await cleanDir(path.join(workDir, 'parity_export_extracted'));
    const { ffmpeg } = await getFfmpegBins();
    const selectExpr = sampleFrames.map((f) => `eq(n\\,${f})`).join('+');
    const extRes = await runProcess(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        `color=c=black:s=${width}x${height}:r=30`,
        '-i',
        exportMov,
        '-filter_complex',
        `[1:v]select='${selectExpr}',setpts=N/(30*TB)[fg];[0:v][fg]overlay=shortest=1:format=rgb,format=rgb24`,
        '-frames:v',
        String(sampleFrames.length),
        '-fps_mode',
        'passthrough',
        path.join(extractedDir, 'exp_%04d.png'),
      ],
      { timeoutMs: 120_000 },
    );
    assert(extRes.exitCode === 0, `Batch FFmpeg extract failed: ${extRes.stderr}`);

    let maxGpuCpuMae = 0;
    let maxGpuExpMae = 0;
    const failures: string[] = [];
    const describeFrame = (frameIdx: number): string => {
      const activeItems = Object.values(tl.items)
        .filter((it) => frameIdx >= it.startFrame && frameIdx < it.startFrame + it.durationInFrames)
        .map((it) => it.name || it.id);
      const activeTr = Object.values(tl.transitions).filter((tr) => {
        const inc = tl.items[tr.incomingItemId];
        return inc && frameIdx >= inc.startFrame - Math.floor(tr.durationInFrames / 2) && frameIdx < inc.startFrame + Math.ceil(tr.durationInFrames / 2);
      });
      const trNames = activeTr.map((tr) => `tr:${tr.type}`);
      return [...activeItems, ...trNames].join(' + ') || `frame-${frameIdx}`;
    };

    for (let i = 0; i < sampleFrames.length; i += 1) {
      const f = sampleFrames[i]!;
      const label = describeFrame(f);
      const gpuPng = gpuFrames[i]!.path;
      const cpuPng = cpuFrames[i]!.path;
      const expPng = path.join(extractedDir, `exp_${String(i + 1).padStart(4, '0')}.png`);
      assert(existsSync(expPng), `Missing extracted export frame ${i + 1} (frame ${f})`);

      const gpuRgba = await decodeImageToRgba(gpuPng, width, height);
      const cpuRgba = await decodeImageToRgba(cpuPng, width, height);
      const expRgba = await decodeImageToRgba(expPng, width, height);

      try {
        assertNonBlankSurface({ width, height, data: gpuRgba, premultiplied: false }, `WebGL2 frame ${f} (${label})`);
        assertNonBlankSurface({ width, height, data: cpuRgba, premultiplied: false }, `CPU frame ${f} (${label})`);
        assertNonBlankSurface({ width, height, data: expRgba, premultiplied: false }, `Export frame ${f} (${label})`);
      } catch (blankErr) {
        failures.push(blankErr instanceof Error ? blankErr.message : String(blankErr));
        continue;
      }

      const mGpuCpu = computePixelParityMetrics(gpuRgba, cpuRgba, width, height);
      const mGpuExp = computePixelParityMetrics(gpuRgba, expRgba, width, height);
      maxGpuCpuMae = Math.max(maxGpuCpuMae, mGpuCpu.meanPerChannelDelta);
      maxGpuExpMae = Math.max(maxGpuExpMae, mGpuExp.meanPerChannelDelta);

      if (mGpuCpu.meanPerChannelDelta > 2.5) {
        failures.push(`Frame ${f} [${label}] WebGL2-vs-CPU MAE=${mGpuCpu.meanPerChannelDelta.toFixed(3)}/255 (maxDelta=${mGpuCpu.maxChannelDelta}, ssim=${mGpuCpu.ssim.toFixed(4)})`);
      }
      if (mGpuExp.meanPerChannelDelta > 2.5) {
        failures.push(`Frame ${f} [${label}] WebGL2-vs-Export MAE=${mGpuExp.meanPerChannelDelta.toFixed(3)}/255 (maxDelta=${mGpuExp.maxChannelDelta}, ssim=${mGpuExp.ssim.toFixed(4)})`);
      }
    }

    if (failures.length > 0) {
      console.error(`PARITY FAILURES (${failures.length}):\n  - ${failures.join('\n  - ')}`);
      throw new Error(`${failures.length} frame parity assertions exceeded 2.5/255 (maxGpuCpu=${maxGpuCpuMae.toFixed(3)}, maxGpuExp=${maxGpuExpMae.toFixed(3)})`);
    }

    console.log(
      `PASS: All ${sampleFrames.length} frames verified (max WebGL2-vs-CPU MAE=${maxGpuCpuMae.toFixed(3)}/255, max WebGL2-vs-Export MAE=${maxGpuExpMae.toFixed(3)}/255, 0 blank frames).`,
    );
  } finally {
    runner.dispose();
  }
}

// ── [2/5] Magic-Byte Anti-Disguise (imageCompatibility) ───────────────────────

async function testMagicByteAntiDisguise(workDir: string): Promise<void> {
  console.log('=== [2/5] Testing magic-byte anti-disguise (TIFF/CMYK disguised as .jpg) ===');

  const { ffmpeg, ffprobe } = await getFfmpegBins();
  const realTiff = path.join(workDir, 'real_source.tif');
  const disguisedJpg = path.join(workDir, 'disguised_tiff.jpg');
  const compatCache = await cleanDir(path.join(workDir, 'compat_cache'));

  // Synthesize a real TIFF image with metadata tag and save copy with .jpg extension
  const tiffRes = await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=160x90:rate=1:duration=1',
    '-frames:v',
    '1',
    '-metadata',
    'artist=DisguisedCameraOwner',
    realTiff,
  ]);
  assert(tiffRes.exitCode === 0 && existsSync(realTiff), `Failed to create TIFF fixture: ${tiffRes.stderr}`);
  await copyFile(realTiff, disguisedJpg);
  const origBytes = await readFile(disguisedJpg);
  const origSha = createHash('sha256').update(origBytes).digest('hex');

  // Verify CMYK JPEG magic-byte detection
  const fakeCmykJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xee, 0x00, 0x0e,
    0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x02,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x04,
    0xff, 0xd9,
  ]);
  const cmykInspect = inspectImageHeaderBytes(fakeCmykJpeg, '.jpg');
  assert(
    cmykInspect.detectedFormat === 'jpeg' && cmykInspect.isCmykOrTiff && cmykInspect.needsTranscode,
    `CMYK JPEG magic bytes not detected: ${JSON.stringify(cmykInspect)}`,
  );

  // Verify inspectImageCompatibility on disguised TIFF .jpg
  const compat = await inspectImageCompatibility(disguisedJpg, {
    cacheRoot: compatCache,
    ffmpegPath: ffmpeg,
  });
  assert(compat.detectedFormat === 'tiff', `Expected tiff, got ${compat.detectedFormat}`);
  assert(compat.isDisguised === true && compat.isCmykOrTiff === true, `Expected disguised+cmykOrTiff: ${JSON.stringify(compat)}`);
  assert(compat.normalizedPath !== disguisedJpg && compat.normalizedPath.endsWith('.png'), `Expected cached PNG path, got ${compat.normalizedPath}`);
  assert(existsSync(compat.normalizedPath), 'Cached normalized PNG missing');

  // Original file must remain untouched
  const afterSha = createHash('sha256').update(await readFile(disguisedJpg)).digest('hex');
  assert(afterSha === origSha, 'Original disguised file was altered!');

  // Cached PNG must have stripped privacy metadata
  const probeRes = await runProcess(ffprobe, [
    '-v',
    'error',
    '-show_format',
    '-show_streams',
    '-of',
    'json',
    compat.normalizedPath,
  ]);
  assert(probeRes.exitCode === 0, `ffprobe failed on cached PNG: ${probeRes.stderr}`);
  const parsedTags = JSON.stringify(JSON.parse(probeRes.stdout)).toLowerCase();
  assert(!parsedTags.includes('disguisedcameraowner'), 'Cached compat PNG retained artist metadata');

  // Import disguised_tiff.jpg into SessionEngine & verify non-blank WebGL2 render
  const dataDir = await cleanDir(path.join(workDir, 'compat_proj_data'));
  const engine = new SessionEngine({ dataDir });
  try {
    const created = (await engine.executeTool(
      'create_project',
      { name: 'Anti-Disguise Render', fps: 30, width: 320, height: 180 },
      'ui',
    )) as { id: string };
    const imp = (await engine.executeTool(
      'import_assets',
      { projectId: created.id, autoCommit: true, paths: [disguisedJpg] },
      'ui',
    )) as { imported: Array<{ id: string; src: string }> };
    assert(imp.imported.length === 1 && imp.imported[0]!.src.endsWith('.png'), `Expected normalized PNG asset src, got ${JSON.stringify(imp)}`);

    await engine.executeTool(
      'edit_item',
      {
        projectId: created.id,
        autoCommit: true,
        adds: [{ type: 'image', assetId: imp.imported[0]!.id, track: 'V1', startFrame: 0, durationInFrames: 30 }],
      },
      'ui',
    );
    const frameRes = await engine.exportRunner.renderFrames({
      projectId: created.id,
      frames: [10],
      format: 'png',
      outputDir: path.join(workDir, 'compat_render'),
    });
    assert(frameRes.ok && frameRes.files?.[0]?.path, 'Compat renderFrames failed');
    const rgba = await decodeImageToRgba(frameRes.files![0]!.path, 320, 180);
    assertNonBlankSurface({ width: 320, height: 180, data: rgba, premultiplied: false }, 'Anti-disguise rendered frame');
  } finally {
    engine.exportRunner.dispose();
  }

  console.log('PASS: Magic-byte anti-disguise verified.');
}

// ── [3/5] Directory Watch Controller ──────────────────────────────────────────

async function testDirectoryWatch(workDir: string): Promise<void> {
  console.log('=== [3/5] Testing DirectoryWatchController auto-import & deduplication ===');

  const dataDir = await cleanDir(path.join(workDir, 'watch_data'));
  const watchDir = await cleanDir(path.join(workDir, 'watched_drop_folder'));
  const engine = new SessionEngine({ dataDir });
  const events: WatchImportEvent[] = [];

  const controller = new DirectoryWatchController({
    dataDir,
    sessionEngine: engine,
    debounceMs: 120,
    onWatchEvent: (ev) => events.push(ev),
  });

  try {
    const created = (await engine.executeTool(
      'create_project',
      { name: 'Directory Watch Test', fps: 30, width: 640, height: 360 },
      'ui',
    )) as { id: string };
    const projectId = created.id;

    await controller.init();
    const rules = await controller.setRules([
      {
        projectId,
        dirPath: watchDir,
        folderName: 'WatchIngest',
        enabled: true,
        recursive: true,
      },
    ]);
    assert(rules.length === 1, 'Expected 1 active watch rule');
    const ruleId = rules[0]!.id;

    // Drop a valid PNG file into watched directory
    const droppedImg = path.join(watchDir, 'auto_ingest_card.png');
    await synthesizeTestImage(droppedImg, 320, 180);

    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const doc = await readProject(projectId, dataDir);
      if (Object.keys(doc.media).length >= 1) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    const afterFirst = await readProject(projectId, dataDir);
    assert(
      Object.keys(afterFirst.media).length === 1,
      `Expected 1 auto-imported asset, got ${Object.keys(afterFirst.media).length}`,
    );

    // Trigger repeated scan -> must deduplicate and NOT create duplicate media entries
    await controller.scanRule(ruleId);
    await new Promise((r) => setTimeout(r, 350));
    const afterRescan = await readProject(projectId, dataDir);
    assert(
      Object.keys(afterRescan.media).length === 1,
      `Repeated watch scan must deduplicate, got ${Object.keys(afterRescan.media).length} assets`,
    );
    assert(events.some((e) => e.status === 'imported'), 'Expected imported WatchImportEvent');
  } finally {
    controller.dispose();
    engine.exportRunner.dispose();
  }

  console.log('PASS: DirectoryWatchController auto-import & deduplication verified.');
}

// ── [4/5] Workflows: replace_clip_slot, sync_multicam, apply_script_rough_cut ─

async function synthesizeChirpWav(
  outPath: string,
  chirpStartSec: number,
  durationSec = 4,
): Promise<string> {
  await ensureDir(path.dirname(outPath));
  const { ffmpeg } = await getFfmpegBins();
  const cEnd = (chirpStartSec + 0.45).toFixed(3);
  const cStart = chirpStartSec.toFixed(3);
  const expr = `if(between(t,${cStart},${cEnd}),0.85*sin(2*PI*(600+900*(t-${cStart}))*(t-${cStart})),0)+0.005*sin(2*PI*90*(t-${cStart}))`;
  const res = await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `aevalsrc='${expr}':s=48000:d=${durationSec}`,
    '-c:a',
    'pcm_s16le',
    '-ac',
    '2',
    outPath,
  ]);
  assert(res.exitCode === 0 && existsSync(outPath), `Failed to synthesize chirp wav: ${res.stderr}`);
  return outPath;
}

async function testWorkflows(workDir: string): Promise<void> {
  console.log('=== [4/5] Testing workflows: replace_clip_slot, sync_multicam, apply_script_rough_cut ===');

  const dataDir = await cleanDir(path.join(workDir, 'workflows_data'));
  const imgA = path.join(workDir, 'wf_a.png');
  const imgB = path.join(workDir, 'wf_b.png');
  const cam1Wav = path.join(workDir, 'cam1_sync.wav');
  const cam2Wav = path.join(workDir, 'cam2_sync.wav');
  await synthesizeTestImage(imgA, 640, 360);
  await synthesizeTestImage(imgB, 320, 180);
  await synthesizeChirpWav(cam1Wav, 1.0, 4);
  await synthesizeChirpWav(cam2Wav, 1.5, 4); // delayed by +0.5s (+15 frames @ 30fps)

  const engine = new SessionEngine({ dataDir });
  try {
    const created = (await engine.executeTool(
      'create_project',
      { name: 'M2 Workflows', fps: 30, width: 1280, height: 720 },
      'ui',
    )) as { id: string };
    const projectId = created.id;

    const imp = (await engine.executeTool(
      'import_assets',
      { projectId, autoCommit: true, paths: [imgA, imgB, cam1Wav, cam2Wav] },
      'ui',
    )) as { imported: Array<{ id: string; name: string }> };
    const assetA = imp.imported.find((a) => a.name.includes('wf_a'))!;
    const assetB = imp.imported.find((a) => a.name.includes('wf_b'))!;
    const cam1Asset = imp.imported.find((a) => a.name.includes('cam1_sync'))!;
    const cam2Asset = imp.imported.find((a) => a.name.includes('cam2_sync'))!;

    // 4a: replace_clip_slot preserves startFrame, durationInFrames, transitions, effects, keyframes
    const addSlotRes = (await engine.executeTool(
      'edit_item',
      {
        projectId,
        autoCommit: true,
        adds: [
          {
            type: 'image',
            assetId: assetA.id,
            track: 'V1',
            startFrame: 0,
            durationInFrames: 30,
          },
          {
            type: 'image',
            assetId: assetA.id,
            track: 'V1',
            startFrame: 30,
            durationInFrames: 60,
            effects: [{ assetId: 'builtin:fx-sepia', propertyOverrides: { intensity: 0.6 } }],
            keyframes: {
              opacity: [{ frame: 0, value: 0.4 }, { frame: 59, value: 1.0 }],
            },
          },
        ],
      },
      'ui',
    )) as { added: Array<{ item: { id: string } }> };
    const preId = addSlotRes.added[0]!.item.id;
    const slotId = addSlotRes.added[1]!.item.id;
    await engine.executeTool(
      'edit_item',
      {
        projectId,
        autoCommit: true,
        adds: [
          {
            type: 'transition',
            outgoingItemId: preId,
            incomingItemId: slotId,
            assetId: 'builtin:tr-cross-dissolve',
            durationInFrames: 12,
          },
        ],
      },
      'ui',
    );

    await engine.executeTool(
      'edit_item',
      {
        projectId,
        autoCommit: true,
        updates: [{ itemId: slotId, operation: 'replace_clip_slot', assetId: assetB.id }],
      },
      'ui',
    );

    const afterReplace = await readProject(projectId, dataDir);
    const repTl = afterReplace.timelines[afterReplace.activeTimelineId]!;
    const repItem = repTl.items[slotId]!;
    assert(repItem.sourceAssetId === assetB.id, 'replace_clip_slot did not swap sourceAssetId');
    assert(repItem.startFrame === 30 && repItem.durationInFrames === 60, 'replace_clip_slot altered slot timing');
    assert((repItem.effects?.length ?? 0) === 1 && repItem.effects![0]!.assetId === 'builtin:fx-sepia', 'replace_clip_slot lost effects');
    assert((repItem.keyframes?.opacity?.length ?? 0) === 2, 'replace_clip_slot lost keyframes');
    assert(Object.values(repTl.transitions).some((tr) => tr.incomingItemId === slotId), 'replace_clip_slot lost transition');

    // 4b: sync_multicam audio cross-correlation lag alignment (+0.5s => 15f)
    const addCamRes = (await engine.executeTool(
      'edit_item',
      {
        projectId,
        autoCommit: true,
        adds: [
          { type: 'audio', assetId: cam1Asset.id, track: 'A1', startFrame: 0, durationInFrames: 120 },
          { type: 'audio', assetId: cam2Asset.id, track: 'A2', startFrame: 0, durationInFrames: 120 },
        ],
      },
      'ui',
    )) as { added: Array<{ item: { id: string } }> };
    const cam1Id = addCamRes.added[0]!.item.id;
    const cam2Id = addCamRes.added[1]!.item.id;

    const syncRes = (await engine.executeTool(
      'sync_multicam',
      {
        projectId,
        autoCommit: true,
        itemIds: [cam1Id, cam2Id],
        referenceItemId: cam1Id,
        method: 'audio',
        applyOffsets: true,
      },
      'ui',
    )) as {
      ok: boolean;
      alignedItems: Array<{ itemId: string; alignedStartFrame: number }>;
    };
    assert(syncRes.ok, 'sync_multicam failed');
    const c1 = syncRes.alignedItems.find((a) => a.itemId === cam1Id)!;
    const c2 = syncRes.alignedItems.find((a) => a.itemId === cam2Id)!;
    const deltaFrames = c1.alignedStartFrame - c2.alignedStartFrame;
    assert(
      Math.abs(deltaFrames - 15) <= 2,
      `Expected ~15 frame offset between cam1 and cam2, got delta=${deltaFrames} (c1=${c1.alignedStartFrame}, c2=${c2.alignedStartFrame})`,
    );

    // 4c: apply_script_rough_cut matching + R1.6 track lock/missing guard
    await engine.executeTool(
      'edit_item',
      {
        projectId,
        autoCommit: true,
        updates: [
          {
            itemId: slotId,
            transcript: [
              { text: '第一段开场解说重点', start: 0, end: 1500 },
              { text: '第二段实证对比分析', start: 1600, end: 3200 },
            ],
          },
        ],
      },
      'ui',
    );

    const roughRes = (await engine.executeTool(
      'apply_script_rough_cut',
      {
        projectId,
        autoCommit: true,
        targetTrackId: 'V2',
        scriptText: '第一段开场解说重点\n完全不存在的无关台词XYZ',
      },
      'ui',
    )) as {
      ok: boolean;
      createdItemIds?: string[];
      plan: { segments: unknown[]; unmatchedLines: string[] };
    };
    assert(
      roughRes.ok &&
        (roughRes.createdItemIds?.length ?? 0) >= 1 &&
        roughRes.plan.unmatchedLines.some((l) => l.includes('完全不存在')),
      `Unexpected apply_script_rough_cut result: ${JSON.stringify(roughRes)}`,
    );

    // R1.6 guards: missing track V99 & locked track V2
    let errMissing = '';
    try {
      await engine.executeTool(
        'apply_script_rough_cut',
        { projectId, autoCommit: true, targetTrackId: 'V99', scriptText: '第一段开场解说重点' },
        'mcp',
      );
    } catch (e) {
      errMissing = e instanceof Error ? e.message : String(e);
    }
    assert(errMissing.includes('Track not found'), `Expected Track not found for V99, got "${errMissing}"`);

    await engine.executeTool('edit_track', { projectId, autoCommit: true, action: 'update', trackId: 'V2', locked: true }, 'ui');
    let errLocked = '';
    try {
      await engine.executeTool(
        'apply_script_rough_cut',
        { projectId, autoCommit: true, targetTrackId: 'V2', scriptText: '第一段开场解说重点' },
        'ui',
      );
    } catch (e) {
      errLocked = e instanceof Error ? e.message : String(e);
    }
    assert(errLocked.includes('锁定') || errLocked.toLowerCase().includes('locked'), `Expected locked track error, got "${errLocked}"`);
    await engine.executeTool('edit_track', { projectId, autoCommit: true, action: 'update', trackId: 'V2', locked: false }, 'ui');
  } finally {
    engine.exportRunner.dispose();
  }

  console.log('PASS: Workflows (replace_clip_slot, sync_multicam, apply_script_rough_cut) verified.');
}

// ── [5/5] Electron CDP Canvas WYSIWYG & Selective Paste ───────────────────────

async function testElectronCanvasWysiwygAndSelectivePaste(workDir: string): Promise<void> {
  console.log('=== [5/5] Testing Electron CDP Canvas WYSIWYG, Selective Paste & Batch Explainer ===');

  const uiDataDir = await cleanDir(path.join(workDir, 'm2_ui_data'));
  const { ffmpeg } = await getFfmpegBins();
  const alphaHalfPng = path.join(workDir, 'alpha_half.png');
  const solidImg = path.join(workDir, 'solid_box.png');
  const wavPath = path.join(workDir, 'ui_audio.wav');
  await synthesizeTestImage(solidImg, 320, 180);

  // Create 320x180 PNG with transparent left half (alpha=0) and opaque red right half (alpha=255)
  const alphaCmd = await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'nullsrc=s=320x180,format=rgba',
    '-vf',
    "geq=r='if(lt(X,160),0,255)':g=0:b=0:a='if(lt(X,160),0,255)'",
    '-frames:v',
    '1',
    '-pix_fmt',
    'rgba',
    alphaHalfPng,
  ]);
  assert(alphaCmd.exitCode === 0 && existsSync(alphaHalfPng), `Failed to create alpha_half.png: ${alphaCmd.stderr}`);
  const alphaBuf = await decodeImageToRgba(alphaHalfPng, 320, 180);
  assert(alphaBuf[(90 * 320 + 40) * 4 + 3] === 0, 'Left half of alpha_half.png must have alpha=0');
  assert(alphaBuf[(90 * 320 + 240) * 4 + 3] === 255, 'Right half of alpha_half.png must have alpha=255');

  await synthesizeChirpWav(wavPath, 0.5, 3);

  const doc = createEmptyProjectDoc({
    id: 'm2-wysiwyg-ui',
    name: 'M2 WYSIWYG Verification',
    fps: 30,
    width: 1280,
    height: 720,
  });
  doc.media['alpha-img'] = { id: 'alpha-img', name: 'alpha_half.png', kind: 'image', src: alphaHalfPng, durationInFrames: 120, width: 320, height: 180 };
  doc.media['solid-img'] = { id: 'solid-img', name: 'solid_box.png', kind: 'image', src: solidImg, durationInFrames: 120, width: 320, height: 180 };
  doc.media['aud-1'] = { id: 'aud-1', name: 'ui_audio.wav', kind: 'audio', src: wavPath, durationInFrames: 90, fps: 30, hasAudio: true };

  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
  tl.trackOrder = ['C1', 'V5', 'V4', 'V3', 'V2', 'V1', 'A1'];
  tl.tracks = {
    C1: { kind: 'caption', name: 'C1', captions: { enabled: false, template: 'bili', pacing: 'phrase', words: [] } },
    V5: { kind: 'video', name: 'V5' },
    V4: { kind: 'video', name: 'V4' },
    V3: { kind: 'video', name: 'V3' },
    V2: { kind: 'video', name: 'V2' },
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
  };

  // Frame 15 items: under-box (V1) + alpha-overlay (V2)
  tl.items['under-box'] = {
    id: 'under-box',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 60,
    name: 'UnderBox',
    kind: 'image',
    src: solidImg,
    sourceAssetId: 'solid-img',
    transform: { x: 0, y: 0, scale: 0.75 },
  };
  tl.items['alpha-overlay'] = {
    id: 'alpha-overlay',
    track: 'V2',
    startFrame: 0,
    durationInFrames: 60,
    name: 'AlphaOverlay',
    kind: 'image',
    src: alphaHalfPng,
    sourceAssetId: 'alpha-img',
    transform: { x: 0, y: 0, scale: 0.85 },
  };

  // Frame 75 items: region-clip (mask with feather + cornerRadius)
  tl.items['region-clip'] = {
    id: 'region-clip',
    track: 'V1',
    startFrame: 60,
    durationInFrames: 60,
    name: 'RegionClip',
    kind: 'image',
    src: solidImg,
    sourceAssetId: 'solid-img',
    mask: { type: 'rectangle', x: 0.15, y: 0.15, width: 0.7, height: 0.7, feather: 0.04, cornerRadius: 0.08 },
  };

  // Frame 135 items: two explainer cards (table + bar chart)
  tl.items['exp-table'] = {
    id: 'exp-table',
    track: 'V3',
    startFrame: 120,
    durationInFrames: 60,
    name: 'ExplainerTable',
    kind: 'motion-graphic',
    templateId: 'zuoren-explainer-table',
    width: 1280,
    height: 720,
    props: {
      ...EXPLAINER_TEMPLATE_CATALOG.find((k) => k.id === 'zuoren-explainer-table')!.defaultProps,
      themePreset: 'warm-paper',
      visualStyle: 'classic',
    },
  };
  tl.items['exp-bar'] = {
    id: 'exp-bar',
    track: 'V4',
    startFrame: 120,
    durationInFrames: 60,
    name: 'ExplainerBar',
    kind: 'motion-graphic',
    templateId: 'zuoren-explainer-bar-chart',
    width: 1280,
    height: 720,
    transform: { x: 260, y: 120, scale: 0.45 },
    props: {
      ...EXPLAINER_TEMPLATE_CATALOG.find((k) => k.id === 'zuoren-explainer-bar-chart')!.defaultProps,
      themePreset: 'warm-paper',
      visualStyle: 'classic',
    },
  };

  // Frame 195 items: paste-src and paste-dst for PasteAttributesModal
  tl.items['paste-src'] = {
    id: 'paste-src',
    track: 'V1',
    startFrame: 180,
    durationInFrames: 60,
    name: 'PasteSource',
    kind: 'video',
    src: solidImg,
    sourceAssetId: 'solid-img',
    transform: { x: 111, y: 22, scale: 0.65 },
    effects: [{ id: 'src-fx', assetId: 'builtin:fx-sepia', overrides: { intensity: 0.7 } }],
    mask: { type: 'circle', x: 0.2, y: 0.2, width: 0.6, height: 0.6, feather: 0.06 },
    volume: 0.42,
  };
  tl.items['paste-dst'] = {
    id: 'paste-dst',
    track: 'V2',
    startFrame: 180,
    durationInFrames: 60,
    name: 'PasteTarget',
    kind: 'video',
    src: solidImg,
    sourceAssetId: 'solid-img',
    transform: { x: -120, y: -10, scale: 0.5 },
    volume: 1.0,
  };

  tl.itemOrderByTrack = {
    C1: [],
    V5: [],
    V4: ['exp-bar'],
    V3: ['exp-table'],
    V2: ['alpha-overlay', 'paste-dst'],
    V1: ['under-box', 'region-clip', 'paste-src'],
    A1: [],
  };
  doc.timelines.main = tl;
  await saveProject(parseProjectDoc(doc), uiDataDir);

  const electronBin = findElectronBinary(REPO_ROOT);
  const mainEntry = findElectronMainEntry(REPO_ROOT);
  const cdpPort = await getFreePort();
  const env: NodeJS.ProcessEnv = { ...process.env, ZRJD2_DATA_DIR: uiDataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ZRJD_SMOKE;

  const child = spawn(
    electronBin,
    [mainEntry, `--remote-debugging-port=${cdpPort}`, '--remote-allow-origins=*'],
    { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const electronPid = child.pid ?? 0;
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString('utf8');
  });
  const exitPromise = new Promise<number>((resolve) => {
    child.on('close', (code) => resolve(code ?? 1));
  });

  let cdp: CdpClient | null = null;
  try {
    const wsUrl = await waitForPageWsUrl(cdpPort, 25_000);
    cdp = await CdpClient.connect(wsUrl);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-dashboard') && document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
      'Dashboard ready',
    );
    const needsReload = await cdp.evalJs<boolean>(`(() => {
      const prev = localStorage.getItem('cc.shortcuts.preset');
      const prevLoc = localStorage.getItem('cc.locale');
      localStorage.setItem('cc.shortcuts.preset', 'jianying');
      localStorage.setItem('cc.locale', 'zh');
      if ((prev && prev !== 'jianying') || (prevLoc && prevLoc !== 'zh')) {
        window.__preReloadMarker = true;
        return true;
      }
      return false;
    })()`);
    if (needsReload) {
      await cdp.send('Page.reload', { ignoreCache: false });
      await cdp.waitFor(
        `!window.__preReloadMarker && document.readyState === 'complete' && Boolean(document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
        'Dashboard ready after reload',
      );
    }
    await cdp.evalJs(`document.querySelector('.zrjd-project-actions .zrjd-btn-primary').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-topbar') && document.querySelectorAll('.zrjd-clip').length >= 2)`,
      'Editor opened',
    );

    // Seek to frame 15 (via ruler click or clip click) and ensure AlphaOverlay + UnderBox rendered
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-preview-stage="true"] canvas'))`,
      'Preview canvas mounted',
    );
    await new Promise((r) => setTimeout(r, 400));

    // (1) Canvas Zoom 25%..400% + Space+Drag Pan + Fit reset
    for (const z of ['0.25', '2', '4', '1.5'] as const) {
      await cdp.evalJs(`(() => {
        const sel = document.querySelector('[data-canvas-zoom-select="true"]');
        if (!sel) throw new Error('Canvas zoom select missing');
        sel.click();
        return true;
      })()`);
      await cdp.waitFor(
        `Boolean(document.querySelector('[role="listbox"] [role="option"][data-value="${z}"]'))`,
        `Canvas zoom option ${z} visible`,
      );
      await cdp.evalJs(`document.querySelector('[role="listbox"] [role="option"][data-value="${z}"]').click()`);
      await cdp.waitFor(
        `Number(document.querySelector('[data-preview-stage="true"]')?.getAttribute('data-canvas-zoom')) === ${Number(z)}`,
        `Canvas zoom changed to ${z}`,
      );
    }

    // Space+Drag Pan
    const stageCenter = await cdp.evalJs<{ x: number; y: number }>(`(() => {
      const st = document.querySelector('[data-preview-stage="true"]');
      const r = st.getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.5), y: Math.round(r.top + r.height * 0.5) };
    })()`);
    // Hover over preview stage first so Space enters pan-ready mode instead of playback toggle
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: stageCenter.x,
      y: stageCenter.y,
    });
    await new Promise((r) => setTimeout(r, 80));
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: ' ',
      code: 'Space',
      windowsVirtualKeyCode: 32,
      nativeVirtualKeyCode: 32,
    });
    await cdp.waitFor(
      `document.querySelector('[data-preview-stage="true"]')?.classList.contains('is-pan-ready')`,
      'Space held puts stage in pan-ready mode',
    );
    await cdp.dispatchMouseDrag(stageCenter.x, stageCenter.y, stageCenter.x + 48, stageCenter.y - 32, 4);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: ' ',
      code: 'Space',
      windowsVirtualKeyCode: 32,
      nativeVirtualKeyCode: 32,
    });
    await cdp.waitFor(
      `Math.abs(Number(document.querySelector('[data-preview-stage="true"]')?.getAttribute('data-canvas-pan-x') || 0)) >= 20`,
      'Space+drag panned canvas stage',
    );
    // Reset via Fit button
    await cdp.evalJs(`document.querySelector('[data-canvas-zoom-fit="true"]').click()`);
    await cdp.waitFor(
      `Number(document.querySelector('[data-preview-stage="true"]')?.getAttribute('data-canvas-zoom')) === 1 && Number(document.querySelector('[data-preview-stage="true"]')?.getAttribute('data-canvas-pan-x')) === 0`,
      'Fit button reset zoom & pan',
    );

    // (2) Alpha hit-test pass-through & overlap layer menu
    // Left side of stage = transparent half of AlphaOverlay -> should select UnderBox
    const boxPts = await cdp.evalJs<{
      leftX: number;
      rightX: number;
      midY: number;
    }>(`(() => {
      const ov = document.querySelector('[data-preview-transform-overlay="true"]');
      if (!ov) throw new Error('Transform overlay missing');
      const r = ov.getBoundingClientRect();
      return {
        leftX: Math.round(r.left + r.width * 0.35),
        rightX: Math.round(r.left + r.width * 0.65),
        midY: Math.round(r.top + r.height * 0.5),
      };
    })()`);
    await cdp.dispatchClick(boxPts.leftX, boxPts.midY);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-preview-selection="under-box"]'))`,
      'Alpha pass-through click on transparent half selected UnderBox',
    );

    // Clear selection at outer stage margin, then click opaque right half of AlphaOverlay -> selects AlphaOverlay & shows overlap indicator pill
    const clearPt = await cdp.evalJs<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('[data-preview-transform-overlay="true"]').getBoundingClientRect();
      return { x: Math.round(r.left + 4), y: Math.round(r.top + 4) };
    })()`);
    await cdp.dispatchClick(clearPt.x, clearPt.y);
    await cdp.waitFor(
      `!document.querySelector('[data-preview-selection]')`,
      'Selection cleared before testing opaque hit',
    );
    await cdp.dispatchClick(boxPts.rightX, boxPts.midY);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-preview-selection="alpha-overlay"]') && document.querySelector('[data-overlap-indicator="true"]'))`,
      'Opaque right half selected AlphaOverlay with overlap indicator pill',
    );
    await cdp.evalJs(`document.querySelector('[data-overlap-indicator="true"]').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-overlap-layer-menu="true"]') && document.querySelector('[data-overlap-pick-item="under-box"]'))`,
      'Overlap layer menu opened',
    );
    await cdp.evalJs(`document.querySelector('[data-overlap-pick-item="under-box"]').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-preview-selection="under-box"]') && !document.querySelector('[data-overlap-layer-menu="true"]'))`,
      'Picked UnderBox from overlap layer menu',
    );

    // (3) Crop mode handles (drag right crop handle inward -> commits transform.crop.right > 0)
    await cdp.evalJs(`document.querySelector('[data-crop-mode-toggle="true"]').click()`);
    await cdp.waitFor(
      `document.querySelector('[data-preview-transform-overlay="true"]')?.getAttribute('data-crop-mode-active') === 'true' && Boolean(document.querySelector('[data-preview-crop-handle="e"]'))`,
      'Crop mode activated with crop handles',
    );
    const cropHandleE = await cdp.evalJs<{ x: number; y: number }>(`(() => {
      const h = document.querySelector('[data-preview-crop-handle="e"]');
      const r = h.getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.5), y: Math.round(r.top + r.height * 0.5) };
    })()`);
    await cdp.dispatchMouseDrag(cropHandleE.x, cropHandleE.y, cropHandleE.x - 36, cropHandleE.y, 4);
    await cdp.waitFor(
      `!document.querySelector('[data-save-state="saving"]')`,
      'Crop commit settled',
    );
    const croppedRight = await cdp.evalJs<number>(`(async () => {
      const tl = await window.zrjdApi.executeTool('read_timeline', { projectId: 'm2-wysiwyg-ui' });
      const it = (tl.items || []).find((i) => i.id === 'under-box');
      return it?.transform?.crop?.right ?? 0;
    })()`);
    assert(croppedRight > 0.01, `Expected under-box transform.crop.right > 0.01, got ${croppedRight}`);
    // Exit crop mode
    await cdp.evalJs(`document.querySelector('[data-crop-mode-toggle="true"]').click()`);

    // (4) Feather & cornerRadius handles in PreviewRegionOverlay (seek to frame 75 -> select RegionClip)
    await cdp.evalJs(`(() => {
      const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('RegionClip'));
      if (!clip) throw new Error('RegionClip missing');
      const r = clip.getBoundingClientRect();
      clip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      const ruler = document.querySelector('.zrjd-ruler');
      const rr = ruler.getBoundingClientRect();
      ruler.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: Math.round(r.left + r.width * 0.5), clientY: Math.round(rr.top + 8) }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-region-handle="feather"]') && document.querySelector('[data-region-handle="corner-radius"]'))`,
      'PreviewRegionOverlay feather and corner-radius handles visible for RegionClip',
    );
    const regionPts = await cdp.evalJs<{
      fx: number;
      fy: number;
      rx: number;
      ry: number;
    }>(`(() => {
      const fh = document.querySelector('[data-region-handle="feather"]').getBoundingClientRect();
      const rh = document.querySelector('[data-region-handle="corner-radius"]').getBoundingClientRect();
      return {
        fx: Math.round(fh.left + fh.width * 0.5),
        fy: Math.round(fh.top + fh.height * 0.5),
        rx: Math.round(rh.left + rh.width * 0.5),
        ry: Math.round(rh.top + rh.height * 0.5),
      };
    })()`);
    await cdp.dispatchMouseDrag(regionPts.fx, regionPts.fy, regionPts.fx, regionPts.fy - 22, 4);
    await cdp.dispatchMouseDrag(regionPts.rx, regionPts.ry, regionPts.rx + 18, regionPts.ry + 18, 4);
    await cdp.waitFor(`!document.querySelector('[data-save-state="saving"]')`, 'Region handles saved');
    const maskAfterDrag = await cdp.evalJs<{ feather: number; cornerRadius: number }>(`(async () => {
      const tl = await window.zrjdApi.executeTool('read_timeline', { projectId: 'm2-wysiwyg-ui' });
      const it = (tl.items || []).find((i) => i.id === 'region-clip');
      return { feather: it?.mask?.feather ?? 0, cornerRadius: it?.mask?.cornerRadius ?? 0 };
    })()`);
    assert(
      maskAfterDrag.feather !== 0.04 || maskAfterDrag.cornerRadius !== 0.08,
      `Expected feather/cornerRadius drag to mutate mask, got ${JSON.stringify(maskAfterDrag)}`,
    );

    // (5) Double-click inline edit on ExplainerTable & Batch explainer theme unification
    await cdp.evalJs(`(() => {
      const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('ExplainerTable'));
      if (!clip) throw new Error('ExplainerTable clip missing');
      const r = clip.getBoundingClientRect();
      clip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      const ruler = document.querySelector('.zrjd-ruler');
      const rr = ruler.getBoundingClientRect();
      ruler.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: Math.round(r.left + r.width * 0.5), clientY: Math.round(rr.top + 8) }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-preview-selection="exp-table"]'))`,
      'ExplainerTable selected on canvas',
    );
    const tblCenter = await cdp.evalJs<{ x: number; y: number }>(`(() => {
      const box = document.querySelector('[data-preview-selection="exp-table"]').getBoundingClientRect();
      return { x: Math.round(box.left + box.width * 0.5), y: Math.round(box.top + box.height * 0.5) };
    })()`);
    await cdp.dispatchClick(tblCenter.x, tblCenter.y, 2);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-inline-explainer-editor="zuoren-explainer-table"]') && document.querySelector('[data-inline-explainer-field="tableTitle"]'))`,
      'ExplainerTable inline editor opened on double-click',
    );
    await cdp.evalJs(`(() => {
      const inp = document.querySelector('[data-inline-explainer-field="tableTitle"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'M2 画布原地改表');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const doneBtn = Array.from(document.querySelectorAll('[data-inline-text-stylebar="true"] button')).find((b) => b.textContent?.includes('完成'));
      doneBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `!document.querySelector('[data-preview-inline-editor="true"]') && !document.querySelector('[data-save-state="saving"]')`,
      'Explainer inline edit committed',
    );
    const updatedTableTitle = await cdp.evalJs<string>(`(async () => {
      const tl = await window.zrjdApi.executeTool('read_timeline', { projectId: 'm2-wysiwyg-ui' });
      const it = (tl.items || []).find((i) => i.id === 'exp-table');
      return it?.props?.tableTitle ?? '';
    })()`);
    assert(updatedTableTitle === 'M2 画布原地改表', `Expected updated tableTitle, got "${updatedTableTitle}"`);

    // Multi-select ExplainerTable + ExplainerBar (Ctrl+click) -> Batch Explainer Unification
    await cdp.evalJs(`(() => {
      const bar = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('ExplainerBar'));
      if (!bar) throw new Error('ExplainerBar clip missing');
      bar.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-batch-explainer-styling="true"]') && document.querySelector('[data-batch-explainer-theme="true"]'))`,
      'Batch explainer styling panel visible in Inspector',
    );
    await cdp.evalJs(`(() => {
      const sel = document.querySelector('[data-batch-explainer-theme="true"]');
      if (!sel) throw new Error('Batch explainer theme select missing');
      sel.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="listbox"] [role="option"][data-value="crimson-archive"]'))`,
      'Batch explainer theme options opened',
    );
    await cdp.evalJs(`document.querySelector('[role="listbox"] [role="option"][data-value="crimson-archive"]').click()`);
    await cdp.waitFor(`!document.querySelector('[data-save-state="saving"]')`, 'Batch theme applied');
    const unifiedThemes = await cdp.evalJs<string[]>(`(async () => {
      const tl = await window.zrjdApi.executeTool('read_timeline', { projectId: 'm2-wysiwyg-ui' });
      return ['exp-table', 'exp-bar'].map((id) => tl.items.find((i) => i.id === id)?.props?.themePreset ?? '');
    })()`);
    assert(
      unifiedThemes[0] === 'crimson-archive' && unifiedThemes[1] === 'crimson-archive',
      `Batch explainer unification failed: ${JSON.stringify(unifiedThemes)}`,
    );

    // (6) PasteAttributesModal selective paste (copy PasteSource, paste ONLY effects/mask/volume onto PasteTarget without overwriting transform)
    await cdp.evalJs(`(() => {
      const src = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('PasteSource'));
      if (!src) throw new Error('PasteSource missing');
      const r = src.getBoundingClientRect();
      src.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.left + 20), clientY: Math.round(r.top + 10) }));
      return true;
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('.zrjd-context-menu.zrjd-tl-menu'))`, 'Context menu on PasteSource');
    await cdp.evalJs(`(() => {
      const btn = Array.from(document.querySelectorAll('.zrjd-tl-menu-item')).find((b) => b.textContent?.includes('复制效果属性'));
      if (!btn) throw new Error('Copy attributes menu item missing');
      btn.click();
      return true;
    })()`);
    await cdp.waitFor(`!document.querySelector('.zrjd-context-menu.zrjd-tl-menu')`, 'Context menu closed after copy');

    await cdp.evalJs(`(() => {
      const dst = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('PasteTarget'));
      if (!dst) throw new Error('PasteTarget missing');
      const r = dst.getBoundingClientRect();
      dst.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      dst.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.left + 20), clientY: Math.round(r.top + 10) }));
      return true;
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('.zrjd-context-menu.zrjd-tl-menu'))`, 'Context menu on PasteTarget');
    await cdp.evalJs(`(() => {
      const btn = Array.from(document.querySelectorAll('.zrjd-tl-menu-item')).find((b) => b.textContent?.includes('粘贴效果属性'));
      if (!btn) throw new Error('Paste attributes menu item missing');
      btn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-paste-attributes-modal="true"]'))`,
      'PasteAttributesModal opened',
    );
    await cdp.evalJs(`(() => {
      document.querySelector('[data-paste-select-none="true"]').click();
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('[data-paste-attr-key] input[type="checkbox"]')).every((c) => !c.checked)`,
      'All selective paste checkboxes cleared',
    );
    await cdp.evalJs(`(() => {
      for (const k of ['effects', 'mask', 'volume']) {
        const cb = document.querySelector('[data-paste-attr-key="' + k + '"] input[type="checkbox"]');
        if (!cb) throw new Error('Missing checkbox for ' + k);
        if (!cb.checked) cb.click();
      }
      return true;
    })()`);
    await cdp.waitFor(
      `['effects', 'mask', 'volume'].every((k) => document.querySelector('[data-paste-attr-key="' + k + '"] input')?.checked === true) && document.querySelector('[data-paste-attr-key="transform"] input')?.checked === false`,
      'Selective paste checkboxes configured (effects+mask+volume only)',
    );
    await cdp.evalJs(`document.querySelector('[data-paste-attrs-confirm="true"]').click()`);
    await cdp.waitFor(
      `!document.querySelector('[data-paste-attributes-modal="true"]') && !document.querySelector('[data-save-state="saving"]')`,
      'PasteAttributesModal applied and saved',
    );

    const pastedTarget = await cdp.evalJs<{
      x: number;
      effectsCount: number;
      maskType: string | null;
      volume: number;
    }>(`(async () => {
      const tl = await window.zrjdApi.executeTool('read_timeline', { projectId: 'm2-wysiwyg-ui' });
      const it = (tl.items || []).find((i) => i.id === 'paste-dst');
      return {
        x: it?.transform?.x ?? 0,
        effectsCount: it?.effects?.length ?? 0,
        maskType: it?.mask?.type ?? null,
        volume: it?.volume ?? -1,
      };
    })()`);
    assert(
      pastedTarget.x === -120 &&
        pastedTarget.effectsCount === 1 &&
        pastedTarget.maskType === 'circle' &&
        Math.abs(pastedTarget.volume - 0.42) < 0.01,
      `Selective paste corrupted or missed attributes: ${JSON.stringify(pastedTarget)}`,
    );

    // Clean close & verify 0 orphan processes
    await cdp.waitFor(`!document.querySelector('[data-save-state="saving"]')`, 'Final save settled');
    await new Promise((r) => setTimeout(r, 250));
    await cdp.evalJs(`window.zrjdApi.windowControl('close')`).catch(() => {});
    const closeRace = await Promise.race([
      exitPromise.then((code) => ({ kind: 'exit' as const, code })),
      new Promise<{ kind: 'timeout' }>((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 10_000)),
    ]);
    if (closeRace.kind === 'timeout' || closeRace.code !== 0) {
      await killProcessTree(electronPid);
      throw new Error(`Electron did not exit cleanly (race=${JSON.stringify(closeRace)}). stderr:\n${stderr}`);
    }
    cdp.close();
    cdp = null;
    await new Promise((r) => setTimeout(r, 350));
    if (electronPid > 0) {
      assert(!(await isPidRunning(electronPid)), `Electron PID ${electronPid} still running`);
      const leftovers = await listChildPidsWindows(electronPid);
      assert(leftovers.length === 0, `Orphan child processes: ${leftovers.join(', ')}`);
    }
  } finally {
    if (cdp) cdp.close();
    if (electronPid > 0 && (await isPidRunning(electronPid))) {
      await killProcessTree(electronPid);
    }
  }

  console.log('PASS: Electron CDP Canvas WYSIWYG, Selective Paste & Batch Explainer verified.');
}

async function main(): Promise<void> {
  const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length);
  const steps = onlyArg
    ? new Set(onlyArg.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n)))
    : new Set([1, 2, 3, 4, 5]);
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'm2_full_parity'));
  if (steps.has(1)) await testFullVisualParity(workDir);
  if (steps.has(2)) await testMagicByteAntiDisguise(workDir);
  if (steps.has(3)) await testDirectoryWatch(workDir);
  if (steps.has(4)) await testWorkflows(workDir);
  if (steps.has(5)) await testElectronCanvasWysiwygAndSelectivePaste(workDir);
  console.log('PASS: ALL Milestone M2 full parity & workflow gates verified.');
}

main().catch((err) => {
  console.error('verify-m2-full-parity FAILED:', err);
  process.exit(1);
});
