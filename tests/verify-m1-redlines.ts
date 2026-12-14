import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  EXPORT_REQUIRES_USER_CONFIRM,
  issueExportApprovalToken,
} from '../src/core/contracts';
import { MetadataIndex } from '../src/core/metadataIndex';
import {
  createProject,
  getMetadataIndex,
  getProjectJsonPath,
  listProjects,
  readProject,
  resolveManagedTestRoot,
  resolveRebuildableCacheRoot,
  resolveUserDataRoot,
  saveProject,
} from '../src/core/projectStore';
import { createDefaultTimelineDoc, createEmptyProjectDoc, parseProjectDoc } from '../src/core/schema';
import { ProxyManager } from '../src/media/ProxyManager';
import { getPlatformAdapter } from '../src/platform/index';
import {
  findElectronBinary,
  findElectronMainEntry,
  HeadlessExportRunner,
} from '../src/server/HeadlessExportRunner';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  assert,
  cleanDir,
  computePixelParityMetrics,
  computePixelStats,
  decodeImageToRgba,
  extractVideoFrameToPng,
  getFfmpegBins,
  REPO_ROOT,
  runProcess,
  synthesizeSpeechAndBgmWav,
  synthesizeTestImage,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

// ── Lightweight CDP & Process Helpers ─────────────────────────────────────────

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
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (msg.method === 'Runtime.exceptionThrown') {
        console.error('  [CDP Page Exception]', JSON.stringify(msg.params));
      }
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
        // ignore transient errors during reload
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out waiting for: ${desc}`);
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

// ── [1/6] Offline Core + 3-Zone Physical Isolation ────────────────────────────

async function testOfflineCoreAndThreeZoneIsolation(workDir: string): Promise<void> {
  console.log('=== [1/6] Testing offline core editing + 3-zone physical isolation ===');

  const userZone = await cleanDir(path.join(workDir, 'zone_user_data'));
  const cacheZone = await cleanDir(path.join(workDir, 'zone_rebuildable_cache'));
  const testZone = await cleanDir(path.join(workDir, 'zone_managed_test'));

  const prevDataEnv = process.env.ZUOREN_DATA_DIR;
  const prevCacheEnv = process.env.ZUOREN_CACHE_DIR;
  const prevTestEnv = process.env.ZUOREN_TEST_ROOT;

  process.env.ZUOREN_DATA_DIR = userZone;
  process.env.ZUOREN_CACHE_DIR = cacheZone;
  process.env.ZUOREN_TEST_ROOT = testZone;

  try {
    const resolvedUser = resolveUserDataRoot();
    const resolvedCache = resolveRebuildableCacheRoot();
    const resolvedTest = resolveManagedTestRoot('m1');
    assert(resolvedUser === path.resolve(userZone), `Expected user zone ${userZone}, got ${resolvedUser}`);
    assert(resolvedCache === path.resolve(cacheZone), `Expected cache zone ${cacheZone}, got ${resolvedCache}`);
    assert(
      resolvedTest.startsWith(path.resolve(testZone)),
      `Expected test zone under ${testZone}, got ${resolvedTest}`,
    );
    assert(
      resolvedUser !== resolvedCache && !resolvedCache.startsWith(resolvedUser + path.sep),
      'Cache zone must be physically separate from user data zone when explicitly configured',
    );

    const vid10s = path.join(workDir, 'offline_10s.mp4');
    const imgPath = path.join(workDir, 'offline_overlay.png');
    const speechWav = path.join(workDir, 'offline_speech.wav');
    const bgmWav = path.join(workDir, 'offline_bgm.wav');
    await synthesizeTestMp4(vid10s, { durationSec: 10, width: 1280, height: 720, fps: 30, pattern: 'smptebars' });
    await synthesizeTestImage(imgPath, 640, 360);
    await synthesizeSpeechAndBgmWav(speechWav, bgmWav, 10);

    const engine = new SessionEngine({ dataDir: resolvedUser });
    try {
      const created = (await engine.executeTool(
        'create_project',
        { name: 'M1 Offline Core', fps: 30, width: 1280, height: 720 },
        'ui',
      )) as { id: string };
      const projectId = created.id;

      const imp = (await engine.executeTool(
        'import_assets',
        { projectId, autoCommit: true, paths: [vid10s, imgPath, speechWav, bgmWav] },
        'ui',
      )) as { imported: Array<{ id: string; kind: string; name: string }> };
      assert(imp.imported.length === 4, 'Expected 4 imported assets');
      const vidAsset = imp.imported.find((a) => a.kind === 'video')!;
      const imgAsset = imp.imported.find((a) => a.kind === 'image')!;
      const speechAsset = imp.imported.find((a) => a.name.includes('speech'))!;
      const bgmAsset = imp.imported.find((a) => a.name.includes('bgm'))!;

      const added = (await engine.executeTool(
        'edit_item',
        {
          projectId,
          autoCommit: true,
          adds: [
            {
              type: 'video',
              assetId: vidAsset.id,
              track: 'V1',
              startFrame: 0,
              durationInFrames: 300,
            },
            {
              type: 'image',
              assetId: imgAsset.id,
              track: 'V2',
              startFrame: 30,
              durationInFrames: 240,
              transform: { x: 24, y: -12, scaleX: 0.45, scaleY: 0.45, perspective: 900, rotateY: 12 },
            },
            {
              type: 'audio',
              assetId: speechAsset.id,
              track: 'A1',
              startFrame: 0,
              durationInFrames: 300,
              volume: 0.9,
            },
            {
              type: 'audio',
              assetId: bgmAsset.id,
              track: 'A2',
              startFrame: 0,
              durationInFrames: 300,
              volume: 0.45,
            },
          ],
        },
        'ui',
      )) as { added: Array<{ item: { id: string } }> };

      const v1ClipId = added.added[0]!.item.id;
      const v2ClipId = added.added[1]!.item.id;

      // Save version snapshot before split/trim
      const verSaved = (await engine.executeTool(
        'manage_versions',
        { projectId, autoCommit: true, action: 'save', label: 'Before Split & Trim' },
        'ui',
      )) as { version?: { versionId?: string } };
      const savedVersionId = verSaved.version?.versionId;
      assert(Boolean(savedVersionId), 'Version snapshot save failed');

      // Split V1 clip at frame 150 (Ctrl+B semantics)
      const splitRes = (await engine.executeTool(
        'split_item',
        { projectId, autoCommit: true, itemId: v1ClipId, atFrame: 150 },
        'ui',
      )) as { rightItem?: { id?: string } };
      assert(Boolean(splitRes.rightItem?.id), 'split_item did not return rightItem');

      // Ripple trim left & right (Q / W semantics)
      await engine.executeTool(
        'edit_timeline_ops',
        { projectId, autoCommit: true, action: 'trim_left', itemId: v2ClipId, atFrame: 60, ripple: true },
        'ui',
      );
      await engine.executeTool(
        'edit_timeline_ops',
        { projectId, autoCommit: true, action: 'trim_right', itemId: v2ClipId, atFrame: 240, ripple: true },
        'ui',
      );

      // Export 10s multi-track video offline with UI owner
      const outMp4 = path.join(resolvedTest, 'offline_10s_export.mp4');
      const expRes = (await engine.executeTool(
        'submit_export',
        { projectId, format: 'video', codec: 'h264', hw: 'auto', outputPath: outMp4 },
        'ui',
      )) as { ok: boolean };
      assert(expRes.ok && existsSync(outMp4), '10s offline multi-track export failed');

      // Rollback version snapshot and assert pre-split state restored
      await engine.executeTool(
        'manage_versions',
        { projectId, autoCommit: true, action: 'restore', versionId: savedVersionId, confirm: true },
        'ui',
      );
      const restoredDoc = await readProject(projectId, resolvedUser);
      const restoredTl = restoredDoc.timelines[restoredDoc.activeTimelineId]!;
      assert(
        restoredTl.itemOrderByTrack.V1?.length === 1 && restoredTl.items[v2ClipId]?.durationInFrames === 240,
        'Version rollback did not restore pre-split/pre-trim timeline state',
      );

      // Verify metadata-index.sqlite lives in cache zone, delete cache zone completely, and verify .zrjd2 project survives untouched
      const sqlitePath = path.join(resolvedCache, 'metadata-index.sqlite');
      assert(existsSync(sqlitePath), `Expected SQLite index in cache zone at ${sqlitePath}`);
      const projectJsonPath = getProjectJsonPath(projectId, resolvedUser);
      const beforeBytes = await readFile(projectJsonPath, 'utf8');

      await rm(resolvedCache, { recursive: true, force: true });
      assert(!existsSync(sqlitePath), 'Cache zone deletion failed');
      assert(existsSync(projectJsonPath), '.zrjd2 project file missing after cache deletion!');
      assert((await readFile(projectJsonPath, 'utf8')) === beforeBytes, '.zrjd2 bytes altered by cache deletion!');
      const reread = await readProject(projectId, resolvedUser);
      assert(reread.id === projectId, 'readProject failed after cache deletion');
    } finally {
      engine.exportRunner.dispose();
    }
  } finally {
    if (prevDataEnv === undefined) delete process.env.ZUOREN_DATA_DIR;
    else process.env.ZUOREN_DATA_DIR = prevDataEnv;
    if (prevCacheEnv === undefined) delete process.env.ZUOREN_CACHE_DIR;
    else process.env.ZUOREN_CACHE_DIR = prevCacheEnv;
    if (prevTestEnv === undefined) delete process.env.ZUOREN_TEST_ROOT;
    else process.env.ZUOREN_TEST_ROOT = prevTestEnv;
  }

  console.log('PASS: Offline core + 3-zone physical isolation verified.');
}

// ── [2/6] 10s Multi-Track GPU Preview vs Export Pixel Parity (MAE <= 2.0/255) ─

async function testTenSecondPreviewExportParity(workDir: string): Promise<void> {
  console.log('=== [2/6] Testing 10s multi-track GPU preview vs export parity (MAE <= 2.0/255) ===');

  const dataDir = await cleanDir(path.join(workDir, 'parity_10s_data'));
  const clipPath = path.join(workDir, 'parity_10s_src.mp4');
  const imgPath = path.join(workDir, 'parity_10s_img.png');
  const speechPath = path.join(workDir, 'parity_10s_speech.wav');
  const bgmPath = path.join(workDir, 'parity_10s_bgm.wav');

  await synthesizeTestMp4(clipPath, {
    durationSec: 10,
    width: 1280,
    height: 720,
    fps: 30,
    pattern: 'smptebars',
  });
  await synthesizeTestImage(imgPath, 640, 360);
  await synthesizeSpeechAndBgmWav(speechPath, bgmPath, 10);

  const width = 1280;
  const height = 720;
  const fps = 30;
  const doc = createEmptyProjectDoc({
    id: 'm1-10s-parity',
    name: 'M1 10s GPU Parity',
    fps,
    width,
    height,
  });
  doc.media['vid-src'] = {
    id: 'vid-src',
    name: 'parity_10s_src.mp4',
    kind: 'video',
    src: clipPath,
    durationInFrames: 300,
    fps,
    width,
    height,
    hasAudio: true,
  };
  doc.media['img-src'] = {
    id: 'img-src',
    name: 'parity_10s_img.png',
    kind: 'image',
    src: imgPath,
    durationInFrames: 300,
    width: 640,
    height: 360,
  };
  doc.media['aud-src'] = {
    id: 'aud-src',
    name: 'parity_10s_speech.wav',
    kind: 'audio',
    src: speechPath,
    durationInFrames: 300,
    fps,
    hasAudio: true,
  };

  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps, width, height });
  tl.trackOrder = ['C1', 'V2', 'V1', 'A1'];
  tl.tracks = {
    C1: {
      kind: 'caption',
      name: 'C1',
      captions: {
        enabled: true,
        template: 'bili',
        pacing: 'word',
        words: [
          { id: 'cw1', text: '同源像素一致性校验', start: 200, end: 4800 },
          { id: 'cw2', text: '十秒多轨实测', start: 5000, end: 9800 },
        ],
      },
    },
    V2: { kind: 'video', name: 'V2' },
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
  };
  tl.captions = tl.tracks.C1!.captions!;
  tl.items['v1-clip'] = {
    id: 'v1-clip',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 300,
    name: 'Main 10s Video',
    kind: 'video',
    src: clipPath,
    sourceAssetId: 'vid-src',
    srcInFrame: 0,
    sourceDurationInFrames: 300,
    effects: [{ id: 'fx-vignette', assetId: 'builtin:fx-vignette', overrides: { intensity: 0.4 } }],
  };
  tl.items['v2-img'] = {
    id: 'v2-img',
    track: 'V2',
    startFrame: 30,
    durationInFrames: 240,
    name: '2.5D Overlay',
    kind: 'image',
    src: imgPath,
    sourceAssetId: 'img-src',
    transform: { x: 180, y: -60, scaleX: 0.42, scaleY: 0.42, perspective: 900, rotateY: -15 },
    effects: [{ id: 'fx-sepia', assetId: 'builtin:fx-sepia', overrides: { intensity: 0.35 } }],
  };
  tl.items['a1-speech'] = {
    id: 'a1-speech',
    track: 'A1',
    startFrame: 0,
    durationInFrames: 300,
    name: 'Speech',
    kind: 'audio',
    src: speechPath,
    sourceAssetId: 'aud-src',
    srcInFrame: 0,
    sourceDurationInFrames: 300,
  };
  tl.itemOrderByTrack = { C1: [], V2: ['v2-img'], V1: ['v1-clip'], A1: ['a1-speech'] };
  doc.timelines.main = tl;
  await saveProject(parseProjectDoc(doc), dataDir);

  const sampleFrames = [15, 75, 150, 225, 285];
  const runner = new HeadlessExportRunner(dataDir);
  try {
    const previewDir = path.join(workDir, 'parity_10s_preview');
    const previewRes = await runner.renderFrames({
      projectId: doc.id,
      timelineId: 'main',
      frames: sampleFrames,
      format: 'png',
      fullResolution: true,
      outputDir: previewDir,
    });
    assert(
      previewRes.ok && previewRes.renderBackend === 'webgl2' && previewRes.files?.length === sampleFrames.length,
      `10s preview renderFrames failed: ${JSON.stringify(previewRes)}`,
    );

    const outMp4 = path.join(workDir, 'parity_10s_export.mp4');
    const exportRes = await runner.prepareAndRunExport({
      projectId: doc.id,
      timelineId: 'main',
      codec: 'h264',
      hw: 'auto',
      videoBitrate: 30_000_000,
      outputPath: outMp4,
      timeoutMs: 180_000,
    });
    assert(
      exportRes.ok && exportRes.renderBackend === 'webgl2' && existsSync(outMp4),
      `10s MP4 export failed: ${JSON.stringify(exportRes)}`,
    );

    const extractDir = path.join(workDir, 'parity_10s_extracted');
    for (let i = 0; i < sampleFrames.length; i += 1) {
      const f = sampleFrames[i]!;
      const previewPng = previewRes.files![i]!.path;
      const exportPng = path.join(extractDir, `frame_${f}.png`);
      await extractVideoFrameToPng(outMp4, f, exportPng);

      const previewRgba = await decodeImageToRgba(previewPng, width, height);
      const exportRgba = await decodeImageToRgba(exportPng, width, height);
      const stats = computePixelStats(previewRgba);
      assert(stats.meanLuma > 10 && stats.stdDevLuma > 10, `Frame ${f} looks blank`);
      const metrics = computePixelParityMetrics(previewRgba, exportRgba, width, height);
      console.log(
        `  Frame ${f}: MAE=${metrics.meanPerChannelDelta.toFixed(3)}/255, PSNR=${metrics.psnrDb.toFixed(2)}dB, SSIM=${metrics.ssim.toFixed(4)}`,
      );
      assert(
        metrics.meanPerChannelDelta <= 2.0,
        `Frame ${f} MAE ${metrics.meanPerChannelDelta.toFixed(3)}/255 exceeded 2.0/255`,
      );
    }
  } finally {
    runner.dispose();
  }

  console.log('PASS: 10s multi-track GPU preview vs export parity verified (MAE <= 2.0/255).');
}

// ── [3/6] R1.4 Privacy Metadata Zero-Residue ──────────────────────────────────

async function probeRawMetadata(
  ffprobePath: string,
  filePath: string,
): Promise<{ tags: Record<string, string>; chapterCount: number }> {
  const res = await runProcess(ffprobePath, [
    '-v',
    'error',
    '-show_format',
    '-show_streams',
    '-show_chapters',
    '-of',
    'json',
    filePath,
  ]);
  assert(res.exitCode === 0, `ffprobe failed on ${filePath}: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout) as {
    format?: { tags?: Record<string, string> };
    streams?: Array<{ tags?: Record<string, string> }>;
    chapters?: unknown[];
  };
  const mergedTags: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.format?.tags ?? {})) {
    mergedTags[k.toLowerCase()] = String(v);
  }
  for (const s of parsed.streams ?? []) {
    for (const [k, v] of Object.entries(s.tags ?? {})) {
      mergedTags[`stream:${k.toLowerCase()}`] = String(v);
    }
  }
  return {
    tags: mergedTags,
    chapterCount: Array.isArray(parsed.chapters) ? parsed.chapters.length : 0,
  };
}

function assertZeroPrivacyMetadata(
  probe: { tags: Record<string, string>; chapterCount: number },
  label: string,
): void {
  const forbiddenKeys = [
    'location',
    'location-eng',
    'com.apple.quicktime.location.iso6709',
    'make',
    'model',
    'artist',
    'comment',
  ];
  for (const [key, val] of Object.entries(probe.tags)) {
    const baseKey = key.startsWith('stream:') ? key.slice(7) : key;
    assert(
      !forbiddenKeys.includes(baseKey),
      `${label} leaked forbidden metadata tag "${key}=${val}"`,
    );
  }
  assert(probe.chapterCount === 0, `${label} leaked ${probe.chapterCount} chapter(s)`);
}

async function testPrivacyMetadataZeroResidue(workDir: string): Promise<void> {
  console.log('=== [3/6] Testing R1.4 privacy metadata zero-residue (MP4 export, 720p proxy, JPG/PNG still) ===');

  const { ffmpeg, ffprobe } = await getFfmpegBins();
  const rawClip = path.join(workDir, 'raw_untagged.mp4');
  const taggedClip = path.join(workDir, 'tagged_privacy_source.mp4');
  const ffmetaPath = path.join(workDir, 'chapters_meta.txt');

  await synthesizeTestMp4(rawClip, { durationSec: 2, width: 1280, height: 720, fps: 30, pattern: 'testsrc2' });
  await writeFile(
    ffmetaPath,
    [
      ';FFMETADATA1',
      'artist=SensitivePhotographer',
      'comment=PrivateGPSNote',
      'make=Canon',
      'model=EOS R5',
      'location=+39.9042+116.4074/',
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      'START=0',
      'END=1500',
      'title=SecretLocationChapter',
      '',
    ].join('\n'),
    'utf8',
  );

  const injectRes = await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    rawClip,
    '-f',
    'ffmetadata',
    '-i',
    ffmetaPath,
    '-map',
    '0',
    '-map_metadata',
    '1',
    '-map_chapters',
    '1',
    '-c',
    'copy',
    '-movflags',
    'use_metadata_tags',
    taggedClip,
  ]);
  assert(injectRes.exitCode === 0 && existsSync(taggedClip), `Failed to inject metadata: ${injectRes.stderr}`);

  const srcProbe = await probeRawMetadata(ffprobe, taggedClip);
  assert(srcProbe.chapterCount >= 1, `Expected tagged source to contain chapters, got ${srcProbe.chapterCount}`);
  assert(
    Object.keys(srcProbe.tags).some((k) => k.includes('artist') || k.includes('location') || k.includes('make')),
    `Expected tagged source to contain privacy tags, got ${JSON.stringify(srcProbe.tags)}`,
  );

  // 1) 720p proxy MP4 via ProxyManager
  const proxyCacheDir = await cleanDir(path.join(workDir, 'privacy_proxy_cache'));
  const pm = new ProxyManager({
    cacheDir: proxyCacheDir,
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    proxyResolution: '720p',
  });
  try {
    await pm.enqueueProxy('tagged-asset', taggedClip, { force: true });
    await pm.waitForIdle();
    const proxyPath = pm.resolvePlaybackPath('tagged-asset', taggedClip);
    assert(proxyPath !== taggedClip && existsSync(proxyPath), `Proxy file was not generated: ${proxyPath}`);
    assertZeroPrivacyMetadata(await probeRawMetadata(ffprobe, proxyPath), '720p Proxy MP4');
  } finally {
    await pm.dispose();
  }

  // 2) Exported MP4 + Still JPG + Still PNG via HeadlessExportRunner
  const dataDir = await cleanDir(path.join(workDir, 'privacy_data'));
  const doc = createEmptyProjectDoc({ id: 'privacy-test', name: 'Privacy Test', fps: 30, width: 1280, height: 720 });
  doc.media['tagged-asset'] = {
    id: 'tagged-asset',
    name: 'tagged_privacy_source.mp4',
    kind: 'video',
    src: taggedClip,
    durationInFrames: 60,
    fps: 30,
    width: 1280,
    height: 720,
    hasAudio: true,
  };
  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
  tl.items['clip-1'] = {
    id: 'clip-1',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 60,
    name: 'Tagged Clip',
    kind: 'video',
    src: taggedClip,
    sourceAssetId: 'tagged-asset',
    srcInFrame: 0,
    sourceDurationInFrames: 60,
  };
  tl.itemOrderByTrack.V1 = ['clip-1'];
  doc.timelines.main = tl;
  await saveProject(parseProjectDoc(doc), dataDir);

  const runner = new HeadlessExportRunner(dataDir);
  try {
    const outMp4 = path.join(workDir, 'privacy_clean_export.mp4');
    const expRes = await runner.prepareAndRunExport({
      projectId: doc.id,
      timelineId: 'main',
      codec: 'h264',
      hw: 'auto',
      outputPath: outMp4,
    });
    assert(expRes.ok && existsSync(outMp4), 'Privacy export MP4 failed');
    assertZeroPrivacyMetadata(await probeRawMetadata(ffprobe, outMp4), 'Exported MP4');

    const jpgRes = await runner.renderFrames({
      projectId: doc.id,
      frames: [15],
      format: 'jpeg',
      outputDir: path.join(workDir, 'privacy_jpg'),
    });
    assert(jpgRes.ok && jpgRes.files?.[0]?.path, 'Still JPG capture failed');
    assertZeroPrivacyMetadata(await probeRawMetadata(ffprobe, jpgRes.files![0]!.path), 'Still JPG');

    const pngRes = await runner.renderFrames({
      projectId: doc.id,
      frames: [15],
      format: 'png',
      outputDir: path.join(workDir, 'privacy_png'),
    });
    assert(pngRes.ok && pngRes.files?.[0]?.path, 'Still PNG capture failed');
    assertZeroPrivacyMetadata(await probeRawMetadata(ffprobe, pngRes.files![0]!.path), 'Still PNG');
  } finally {
    runner.dispose();
  }

  console.log('PASS: R1.4 privacy metadata zero-residue verified across export, proxy, JPG, and PNG.');
}

// ── [4/6] R1.5 Unforgeable Export Guard ───────────────────────────────────────

async function testUnforgeableExportGuard(workDir: string): Promise<void> {
  console.log('=== [4/6] Testing R1.5 unforgeable export guard (MCP, one-time token, CLI --confirm-export) ===');

  const dataDir = await cleanDir(path.join(workDir, 'r15_data'));
  const imgPath = path.join(workDir, 'r15_sample.png');
  await synthesizeTestImage(imgPath, 320, 180);

  const engine = new SessionEngine({ dataDir });
  let projectId = '';
  try {
    const created = (await engine.executeTool(
      'create_project',
      { name: 'R15 Guard', fps: 30, width: 320, height: 180 },
      'ui',
    )) as { id: string };
    projectId = created.id;
    const imp = (await engine.executeTool(
      'import_assets',
      { projectId, autoCommit: true, paths: [imgPath] },
      'ui',
    )) as { imported: Array<{ id: string }> };
    await engine.executeTool(
      'edit_item',
      {
        projectId,
        autoCommit: true,
        adds: [
          {
            type: 'image',
            assetId: imp.imported[0]!.id,
            track: 'V1',
            startFrame: 0,
            durationInFrames: 30,
          },
        ],
      },
      'ui',
    );

    const forgedOut = path.join(workDir, 'r15_forged.mp4');
    for (const toolName of ['submit_export', 'submit_render_job'] as const) {
      let msg = '';
      try {
        await engine.executeTool(
          toolName,
          {
            projectId,
            format: 'video',
            codec: 'h264',
            outputPath: forgedOut,
            userConfirmedExport: true,
            allowUnattendedExport: true,
            confirm: true,
          },
          'mcp',
        );
      } catch (err) {
        msg = err instanceof Error ? err.message : String(err);
      }
      assert(
        msg.includes(EXPORT_REQUIRES_USER_CONFIRM),
        `Expected ${toolName} over MCP with forged flags to reject with ${EXPORT_REQUIRES_USER_CONFIRM}, got "${msg}"`,
      );
    }
    assert(!existsSync(forgedOut), 'Forged MCP export must not produce output file');

    // Real single-use token issued by trusted host works once, then rejects replay
    const tokenOut1 = path.join(workDir, 'r15_token_once.mp4');
    const tokenOut2 = path.join(workDir, 'r15_token_replay.mp4');
    const approvalToken = issueExportApprovalToken({ projectId });
    const okRes = (await engine.executeTool(
      'submit_export',
      { projectId, format: 'video', codec: 'h264', outputPath: tokenOut1 },
      'mcp',
      { exportApprovalToken: approvalToken },
    )) as { ok: boolean };
    assert(okRes.ok && existsSync(tokenOut1), 'Valid single-use exportApprovalToken failed');

    let replayErr = '';
    try {
      await engine.executeTool(
        'submit_export',
        { projectId, format: 'video', codec: 'h264', outputPath: tokenOut2 },
        'mcp',
        { exportApprovalToken: approvalToken },
      );
    } catch (err) {
      replayErr = err instanceof Error ? err.message : String(err);
    }
    assert(
      replayErr.includes(EXPORT_REQUIRES_USER_CONFIRM),
      `Replayed exportApprovalToken must reject with ${EXPORT_REQUIRES_USER_CONFIRM}, got "${replayErr}"`,
    );
    assert(!existsSync(tokenOut2), 'Replayed token must not produce output');
  } finally {
    engine.exportRunner.dispose();
  }

  // Real MCP stdio + CLI --confirm-export checks
  const cliEntry = path.join(REPO_ROOT, 'dist-cli', 'scut.mjs');
  assert(existsSync(cliEntry), `Missing built CLI at ${cliEntry}`);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntry, 'mcp', '--stdio', '--data-dir', dataDir],
    cwd: REPO_ROOT,
    env: { ...process.env, ZRJD2_DATA_DIR: dataDir } as Record<string, string>,
  });
  const client = new Client({ name: 'm1-r15-check', version: '2.0.0' }, { capabilities: {} });
  await client.connect(transport);
  try {
    const mcpForgedRes = await client.callTool({
      name: 'submit_export',
      arguments: {
        projectId,
        outputPath: path.join(workDir, 'r15_mcp_stdio_forged.mp4'),
        userConfirmedExport: true,
      },
    });
    assert(
      mcpForgedRes.isError === true && JSON.stringify(mcpForgedRes.content).includes(EXPORT_REQUIRES_USER_CONFIRM),
      `Expected MCP stdio submit_export to reject with ${EXPORT_REQUIRES_USER_CONFIRM}`,
    );

    const mcpFramesRes = await client.callTool({
      name: 'export_preview_frames',
      arguments: {
        projectId,
        count: 2,
        outDir: path.join(workDir, 'r15_mcp_preview_frames'),
      },
    });
    assert(!mcpFramesRes.isError, `export_preview_frames should succeed without token: ${JSON.stringify(mcpFramesRes)}`);
  } finally {
    await client.close().catch(() => {});
  }

  const cliBlockedOut = path.join(workDir, 'r15_cli_blocked.mp4');
  const cliBlocked = await runProcess(process.execPath, [
    cliEntry,
    'export',
    '-p',
    projectId,
    '--data-dir',
    dataDir,
    '--out',
    cliBlockedOut,
    '--json',
  ]);
  assert(
    cliBlocked.exitCode !== 0 &&
      `${cliBlocked.stdout}\n${cliBlocked.stderr}`.includes(EXPORT_REQUIRES_USER_CONFIRM),
    `CLI export without --confirm-export must fail with ${EXPORT_REQUIRES_USER_CONFIRM}`,
  );
  assert(!existsSync(cliBlockedOut), 'Blocked CLI export must not write file');

  const cliAllowedOut = path.join(workDir, 'r15_cli_allowed.mp4');
  const cliAllowed = await runProcess(
    process.execPath,
    [
      cliEntry,
      'export',
      '-p',
      projectId,
      '--data-dir',
      dataDir,
      '--out',
      cliAllowedOut,
      '--confirm-export',
      '--json',
    ],
    { timeoutMs: 90_000 },
  );
  assert(cliAllowed.exitCode === 0 && existsSync(cliAllowedOut), `CLI --confirm-export failed: ${cliAllowed.stderr}`);

  console.log('PASS: R1.5 unforgeable export guard verified.');
}

// ── [5/6] R1.6 Explicit Track Control & R4 UI Interactions ────────────────────

async function testExplicitTracksAndR4Ui(workDir: string): Promise<void> {
  console.log('=== [5/6] Testing R1.6 explicit track control & R4 UI interactions ===');

  // 5A. Backend/MCP strict track rejection & clear-all track retention
  const backendData = await cleanDir(path.join(workDir, 'r16_backend_data'));
  const imgPath = path.join(workDir, 'r16_sample.png');
  const wavPath = path.join(workDir, 'r16_audio.wav');
  const bgmPath = path.join(workDir, 'r16_bgm.wav');
  await synthesizeTestImage(imgPath, 640, 360);
  await synthesizeSpeechAndBgmWav(wavPath, bgmPath, 4);

  const engine = new SessionEngine({ dataDir: backendData });
  let uiProjectId = '';
  try {
    const created = (await engine.executeTool(
      'create_project',
      { name: 'R16 Explicit Tracks', fps: 30, width: 1280, height: 720 },
      'ui',
    )) as { id: string };
    const pid = created.id;
    const beforeDoc = await readProject(pid, backendData);
    const initialOrder = [...beforeDoc.timelines[beforeDoc.activeTimelineId]!.trackOrder];

    const imp = (await engine.executeTool(
      'import_assets',
      { projectId: pid, autoCommit: true, paths: [imgPath, wavPath] },
      'ui',
    )) as { imported: Array<{ id: string; kind: string }> };
    const imgId = imp.imported.find((a) => a.kind === 'image')!.id;
    const wavId = imp.imported.find((a) => a.kind === 'audio')!.id;

    // Writing to non-existent track "V99" must throw Track not found and keep trackOrder unchanged
    for (const attempt of [
      () =>
        engine.executeTool(
          'edit_item',
          {
            projectId: pid,
            autoCommit: true,
            adds: [{ type: 'image', assetId: imgId, track: 'V99', startFrame: 0, durationInFrames: 30 }],
          },
          'mcp',
        ),
      () =>
        engine.executeTool(
          'add_motion_graphic',
          { projectId: pid, autoCommit: true, templateId: 'zuoren-explainer-bar-chart', track: 'V99', startFrame: 0, durationInFrames: 60 },
          'mcp',
        ),
      () =>
        engine.executeTool(
          'add_audio',
          { projectId: pid, autoCommit: true, assetId: wavId, track: 'V99', startFrame: 0, durationInFrames: 60 },
          'mcp',
        ),
    ]) {
      let msg = '';
      try {
        await attempt();
      } catch (err) {
        msg = err instanceof Error ? err.message : String(err);
      }
      assert(msg.includes('Track not found'), `Expected Track not found for "V99", got "${msg}"`);
    }
    const afterBadDoc = await readProject(pid, backendData);
    assert(
      JSON.stringify(afterBadDoc.timelines[afterBadDoc.activeTimelineId]!.trackOrder) === JSON.stringify(initialOrder),
      'trackOrder mutated after rejected V99 writes',
    );

    // Add item on V2, remove it, and assert V2 remains in trackOrder even when empty
    const addV2 = (await engine.executeTool(
      'edit_item',
      {
        projectId: pid,
        autoCommit: true,
        adds: [{ type: 'image', assetId: imgId, track: 'V2', startFrame: 0, durationInFrames: 60 }],
      },
      'mcp',
    )) as { added: Array<{ item: { id: string } }> };
    await engine.executeTool(
      'remove_item',
      { projectId: pid, autoCommit: true, itemId: addV2.added[0]!.item.id },
      'mcp',
    );
    const afterClearDoc = await readProject(pid, backendData);
    assert(
      JSON.stringify(afterClearDoc.timelines[afterClearDoc.activeTimelineId]!.trackOrder) === JSON.stringify(initialOrder),
      'Clearing all clips must NOT auto-delete empty tracks',
    );

    // Seed an Electron UI project in a separate data dir for R4 CDP interactions
    const uiDataDir = await cleanDir(path.join(workDir, 'r4_ui_data'));
    const uiDoc = createEmptyProjectDoc({
      id: 'm1-r4-ui',
      name: 'M1 R4 UI Verification',
      fps: 30,
      width: 1280,
      height: 720,
    });
    uiDoc.media['img-1'] = {
      id: 'img-1',
      name: 'SampleCard.png',
      kind: 'image',
      src: imgPath,
      durationInFrames: 300,
      width: 640,
      height: 360,
    };
    uiDoc.media['aud-1'] = {
      id: 'aud-1',
      name: 'Voiceover.wav',
      kind: 'audio',
      src: wavPath,
      durationInFrames: 120,
      fps: 30,
      hasAudio: true,
    };
    const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
    tl.trackOrder = ['C1', 'V2', 'V1', 'A1'];
    tl.tracks = {
      C1: { kind: 'caption', name: 'C1', captions: { enabled: false, template: 'bili', pacing: 'phrase', words: [] } },
      V2: { kind: 'video', name: 'V2' },
      V1: { kind: 'video', name: 'V1' },
      A1: { kind: 'audio', name: 'A1', role: 'anchor' },
    };
    tl.items['v1-clip-1'] = {
      id: 'v1-clip-1',
      track: 'V1',
      startFrame: 0,
      durationInFrames: 120,
      name: 'V1 Main A',
      kind: 'image',
      src: imgPath,
      sourceAssetId: 'img-1',
      fadeInFrames: 0,
      fadeOutFrames: 0,
    };
    tl.items['v1-clip-2'] = {
      id: 'v1-clip-2',
      track: 'V1',
      startFrame: 120,
      durationInFrames: 120,
      name: 'V1 Main B',
      kind: 'image',
      src: imgPath,
      sourceAssetId: 'img-1',
    };
    tl.items['v2-clip-1'] = {
      id: 'v2-clip-1',
      track: 'V2',
      startFrame: 30,
      durationInFrames: 150,
      name: 'V2 Overlay',
      kind: 'image',
      src: imgPath,
      sourceAssetId: 'img-1',
    };
    tl.items['a1-clip-1'] = {
      id: 'a1-clip-1',
      track: 'A1',
      startFrame: 0,
      durationInFrames: 120,
      name: 'Voiceover',
      kind: 'audio',
      src: wavPath,
      sourceAssetId: 'aud-1',
      srcInFrame: 0,
      sourceDurationInFrames: 120,
      volume: 1.0,
    };
    tl.itemOrderByTrack = {
      C1: [],
      V2: ['v2-clip-1'],
      V1: ['v1-clip-1', 'v1-clip-2'],
      A1: ['a1-clip-1'],
    };
    uiDoc.timelines.main = tl;
    await saveProject(parseProjectDoc(uiDoc), uiDataDir);
    uiProjectId = uiDoc.id;

    // 5B. Launch real Electron GUI + CDP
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
        if (prev && prev !== 'jianying' || prevLoc && prevLoc !== 'zh') {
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
          20_000,
        );
      }
      await cdp.evalJs(`document.querySelector('.zrjd-project-actions .zrjd-btn-primary').click()`);
      await cdp.waitFor(
        `Boolean(document.querySelector('.zrjd-topbar') && document.querySelectorAll('.zrjd-clip').length >= 4)`,
        'Editor opened with 4 seeded clips',
      );

      // (1) NewTrackDropZone rejects drop (track count unchanged)
      const beforeLanes = await cdp.evalJs<number>(`document.querySelectorAll('.zrjd-track-lane').length`);
      await cdp.evalJs(`(() => {
        const bar = document.querySelector('[data-explicit-track-bar="true"]') ?? document.querySelector('.zrjd-lanes-canvas');
        if (!bar) throw new Error('Timeline lanes canvas missing');
        const dt = new DataTransfer();
        dt.setData('application/x-zrjd-asset', JSON.stringify({ assetId: 'img-1', kind: 'image' }));
        bar.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        bar.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      const afterDropBarLanes = await cdp.evalJs<number>(`document.querySelectorAll('.zrjd-track-lane').length`);
      assert(afterDropBarLanes === beforeLanes, 'NewTrackDropZone drop must not create a new track');

      // (2) Collision mode (forbid / overwrite / ripple) keeps track count unchanged + shows forbidden indicator in forbid mode
      await cdp.evalJs(`(() => {
        const laneV1 = document.querySelector('.zrjd-track-lane[data-track-id="V1"]');
        const clipA = Array.from(document.querySelectorAll('.zrjd-clip')).find((c) => (c.getAttribute('title') || '').includes('V1 Main A'));
        if (!laneV1 || !clipA) throw new Error('V1 lane or clip missing');
        const r = clipA.getBoundingClientRect();
        const dt = new DataTransfer();
        dt.setData('application/x-zrjd-asset', JSON.stringify({ assetId: 'img-1', kind: 'image' }));
        laneV1.dispatchEvent(new DragEvent('dragover', {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(r.left + r.width * 0.5),
          clientY: Math.round(r.top + r.height * 0.5),
          dataTransfer: dt,
        }));
        return true;
      })()`);
      await cdp.waitFor(
        `Boolean(document.querySelector('.zrjd-drop-forbidden-indicator[data-forbidden-reason="collision"]'))`,
        'Red collision forbidden indicator shown on dragover in forbid mode',
      );
      await cdp.evalJs(`(() => {
        const laneV1 = document.querySelector('.zrjd-track-lane[data-track-id="V1"]');
        laneV1.dispatchEvent(new DragEvent('dragleave', { bubbles: true }));
        return true;
      })()`);

      for (const mode of ['overwrite', 'ripple', 'forbid'] as const) {
        await cdp.evalJs(`(() => {
          const sel = document.querySelector('button[aria-label="拖拽碰撞模式"]');
          if (!sel) throw new Error('Collision mode select missing');
          sel.click();
          return true;
        })()`);
        await cdp.waitFor(
          `Boolean(document.querySelector('[role="listbox"] [role="option"][data-value="${mode}"]'))`,
          `Collision mode option ${mode} visible`,
        );
        await cdp.evalJs(`document.querySelector('[role="listbox"] [role="option"][data-value="${mode}"]').click()`);
        await cdp.waitFor(
          `document.querySelector('button[aria-label="拖拽碰撞模式"]')?.getAttribute('data-value') === '${mode}'`,
          `Collision mode switched to ${mode}`,
        );
      }
      assert(
        (await cdp.evalJs<number>(`document.querySelectorAll('.zrjd-track-lane').length`)) === beforeLanes,
        'Switching collision modes must not alter track count',
      );

      // (3) Top 4 toggles (snapping, mainTrackMagnet, linkage, previewAxis)
      for (const key of ['snapping', 'mainTrackMagnet', 'linkage'] as const) {
        const prevPressed = await cdp.evalJs<string>(
          `document.querySelector('[data-interaction-toggle="${key}"]')?.getAttribute('aria-pressed') ?? ''`,
        );
        await cdp.evalJs(`document.querySelector('[data-interaction-toggle="${key}"]')?.click()`);
        await cdp.waitFor(
          `document.querySelector('[data-interaction-toggle="${key}"]')?.getAttribute('aria-pressed') !== '${prevPressed}'`,
          `Toggle ${key} flipped`,
        );
        // Restore
        await cdp.evalJs(`document.querySelector('[data-interaction-toggle="${key}"]')?.click()`);
        await cdp.waitFor(
          `document.querySelector('[data-interaction-toggle="${key}"]')?.getAttribute('aria-pressed') === '${prevPressed}'`,
          `Toggle ${key} restored`,
        );
      }

      // (4) previewAxis hover scrub + leave restore (playhead stays at 0)
      await cdp.evalJs(`(() => {
        const btn = document.querySelector('[data-interaction-toggle="previewAxis"]');
        if (!btn) throw new Error('previewAxis toggle missing');
        if (btn.getAttribute('aria-pressed') !== 'true') btn.click();
        return true;
      })()`);
      await cdp.waitFor(
        `document.querySelector('[data-interaction-toggle="previewAxis"]')?.getAttribute('aria-pressed') === 'true'`,
        'previewAxis enabled',
      );
      const playheadLeftBefore = await cdp.evalJs<string>(
        `document.querySelector('.zrjd-playhead')?.style.left ?? ''`,
      );
      const hoverPos = await cdp.evalJs<{ x: number; y: number }>(`(() => {
        const lane = document.querySelector('.zrjd-track-lane[data-track-id="V1"]');
        const r = lane.getBoundingClientRect();
        return { x: Math.round(r.left + 260), y: Math.round(r.top + r.height * 0.5) };
      })()`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverPos.x, y: hoverPos.y });
      await cdp.waitFor(
        `Boolean(document.querySelector('[data-preview-axis-guide="true"]'))`,
        'previewAxis guide appeared on hover',
      );
      const playheadLeftDuring = await cdp.evalJs<string>(
        `document.querySelector('.zrjd-playhead')?.style.left ?? ''`,
      );
      assert(
        playheadLeftDuring === playheadLeftBefore,
        `previewAxis hover must NOT move playhead (${playheadLeftBefore} vs ${playheadLeftDuring})`,
      );
      // Move mouse outside lanes via real CDP pointer move -> guide clears
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 20, y: 20 });
      await cdp.waitFor(
        `!document.querySelector('[data-preview-axis-guide="true"]')`,
        'previewAxis guide cleared on mouseleave',
      );
      // Turn off previewAxis so drag tests aren't affected
      await cdp.evalJs(`document.querySelector('[data-interaction-toggle="previewAxis"]')?.click()`);

      // (5) Ctrl+Wheel zoom & Shift+Wheel horizontal scroll
      const zoomBefore = await cdp.evalJs<number>(
        `document.querySelector('.zrjd-track-lane')?.getBoundingClientRect().width ?? 0`,
      );
      await cdp.evalJs(`(() => {
        const scroller = document.querySelector('.zrjd-lanes-scroll');
        const r = scroller.getBoundingClientRect();
        scroller.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          deltaY: -120,
          clientX: Math.round(r.left + 180),
          clientY: Math.round(r.top + 40),
        }));
        return true;
      })()`);
      await cdp.waitFor(
        `(document.querySelector('.zrjd-track-lane')?.getBoundingClientRect().width ?? 0) > ${zoomBefore}`,
        'Ctrl+Wheel zoomed timeline lanes',
      );

      const scrollBefore = await cdp.evalJs<number>(
        `document.querySelector('.zrjd-lanes-scroll')?.scrollLeft ?? 0`,
      );
      await cdp.evalJs(`(() => {
        const scroller = document.querySelector('.zrjd-lanes-scroll');
        scroller.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          shiftKey: true,
          deltaY: 160,
        }));
        return true;
      })()`);
      await cdp.waitFor(
        `(document.querySelector('.zrjd-lanes-scroll')?.scrollLeft ?? 0) > ${scrollBefore}`,
        'Shift+Wheel scrolled timeline horizontally',
      );
      // Reset scrollLeft back to 0 for clip interactions
      await cdp.evalJs(`(() => {
        const scroller = document.querySelector('.zrjd-lanes-scroll');
        scroller.scrollLeft = 0;
        scroller.dispatchEvent(new Event('scroll'));
        return true;
      })()`);

      // (6) Edge-trim bubble (.zrjd-clip-handle.right -> [data-trim-tooltip="true"])
      const handlePt = await cdp.evalJs<{ x: number; y: number }>(`(() => {
        const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('V2 Overlay'));
        if (!clip) throw new Error('V2 Overlay clip missing');
        const h = clip.querySelector('.zrjd-clip-handle.right');
        const r = h.getBoundingClientRect();
        return { x: Math.round(r.left + r.width * 0.5), y: Math.round(r.top + r.height * 0.5) };
      })()`);
      await cdp.evalJs(`(() => {
        const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('V2 Overlay'));
        const h = clip.querySelector('.zrjd-clip-handle.right');
        h.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: ${handlePt.x}, clientY: ${handlePt.y} }));
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: ${handlePt.x - 24}, clientY: ${handlePt.y} }));
        return true;
      })()`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-trim-tooltip="true"]'))`, 'Edge-trim bubble visible');
      await cdp.evalJs(`window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))`);
      await cdp.waitFor(`!document.querySelector('[data-trim-tooltip="true"]')`, 'Edge-trim bubble cleared');

      // (7) Fade dots (.zrjd-clip-fade-dot.is-in -> [data-fade-tooltip="true"])
      const fadePt = await cdp.evalJs<{ x: number; y: number }>(`(() => {
        const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('V1 Main A'));
        const dot = clip?.querySelector('.zrjd-clip-fade-dot.is-in');
        if (!dot) throw new Error('Fade-in dot missing on V1 Main A');
        const r = dot.getBoundingClientRect();
        return { x: Math.round(r.left + r.width * 0.5), y: Math.round(r.top + r.height * 0.5) };
      })()`);
      await cdp.evalJs(`(() => {
        const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('V1 Main A'));
        const dot = clip.querySelector('.zrjd-clip-fade-dot.is-in');
        dot.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: ${fadePt.x}, clientY: ${fadePt.y} }));
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: ${fadePt.x + 25}, clientY: ${fadePt.y} }));
        return true;
      })()`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-fade-tooltip="true"]'))`, 'Fade dot tooltip visible');
      await cdp.evalJs(`window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))`);
      await cdp.waitFor(`!document.querySelector('[data-fade-tooltip="true"]')`, 'Fade dot tooltip cleared');

      // (8) In-track volume line (.zrjd-clip-volume-line -> [data-volume-tooltip="true"])
      const volPt = await cdp.evalJs<{ x: number; y: number }>(`(() => {
        const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('Voiceover'));
        const line = clip?.querySelector('.zrjd-clip-volume-line');
        if (!line) throw new Error('Volume line missing on Voiceover audio clip');
        const r = line.getBoundingClientRect();
        return { x: Math.round(r.left + r.width * 0.5), y: Math.round(r.top + r.height * 0.5) };
      })()`);
      await cdp.evalJs(`(() => {
        const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('Voiceover'));
        const line = clip.querySelector('.zrjd-clip-volume-line');
        line.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: ${volPt.x}, clientY: ${volPt.y} }));
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: ${volPt.x}, clientY: ${volPt.y - 10} }));
        return true;
      })()`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-volume-tooltip="true"]'))`, 'Volume line tooltip visible');
      await cdp.evalJs(`window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))`);
      await cdp.waitFor(`!document.querySelector('[data-volume-tooltip="true"]')`, 'Volume line tooltip cleared');

      // (9) Ctrl+B split & Q / W ripple trim shortcuts
      await cdp.waitFor(`!document.querySelector('[data-save-state="saving"]')`, 'Previous edits settled before Ctrl+B', 60_000);
      const clipsBeforeSplit = await cdp.evalJs<number>(`document.querySelectorAll('.zrjd-clip').length`);
      // Click ruler inside V1 Main A (~60px from left) and select V1 Main A
      await cdp.evalJs(`(() => {
        const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('V1 Main A'));
        clip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        const ruler = document.querySelector('.zrjd-ruler');
        const rr = ruler.getBoundingClientRect();
        const rClip = clip.getBoundingClientRect();
        const targetX = Math.round(rClip.left + rClip.width * 0.5);
        ruler.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: targetX, clientY: Math.round(rr.top + 8) }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return true;
      })()`);
      await cdp.waitFor(
        `parseFloat(document.querySelector('.zrjd-playhead')?.style.left || '0') > 10`,
        'Playhead moved into V1 Main A',
      );
      await cdp.evalJs(`(document.activeElement instanceof HTMLElement) && document.activeElement.blur()`);
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'b',
        code: 'KeyB',
        windowsVirtualKeyCode: 66,
        nativeVirtualKeyCode: 66,
        modifiers: 2,
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'b',
        code: 'KeyB',
        windowsVirtualKeyCode: 66,
        nativeVirtualKeyCode: 66,
        modifiers: 2,
      });
      await cdp.waitFor(
        `document.querySelectorAll('.zrjd-clip').length > ${clipsBeforeSplit}`,
        'Ctrl+B split increased clip count',
        30_000,
      );

      // Select V2 Overlay and seek inside it, then test Q (trimLeft) and W (trimRight)
      const v2WidthBefore = await cdp.evalJs<number>(`(() => {
        const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('V2 Overlay'));
        clip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        const r = clip.getBoundingClientRect();
        const ruler = document.querySelector('.zrjd-ruler');
        const rr = ruler.getBoundingClientRect();
        ruler.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: Math.round(r.left + r.width * 0.25), clientY: Math.round(rr.top + 8) }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return r.width;
      })()`);
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'q',
        code: 'KeyQ',
        windowsVirtualKeyCode: 81,
        nativeVirtualKeyCode: 81,
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'q',
        code: 'KeyQ',
        windowsVirtualKeyCode: 81,
        nativeVirtualKeyCode: 81,
      });
      await cdp.waitFor(
        `(() => {
          const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('V2 Overlay'));
          return Boolean(clip && clip.getBoundingClientRect().width < ${v2WidthBefore - 2});
        })()`,
        'Q trimmed left edge of V2 Overlay',
      );

      const v2WidthAfterQ = await cdp.evalJs<number>(`(() => {
        const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('V2 Overlay'));
        const r = clip.getBoundingClientRect();
        const ruler = document.querySelector('.zrjd-ruler');
        const rr = ruler.getBoundingClientRect();
        ruler.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: Math.round(r.left + r.width * 0.7), clientY: Math.round(rr.top + 8) }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return r.width;
      })()`);
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'w',
        code: 'KeyW',
        windowsVirtualKeyCode: 87,
        nativeVirtualKeyCode: 87,
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'w',
        code: 'KeyW',
        windowsVirtualKeyCode: 87,
        nativeVirtualKeyCode: 87,
      });
      await cdp.waitFor(
        `(() => {
          const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) => (el.getAttribute('title') || '').includes('V2 Overlay'));
          return Boolean(clip && clip.getBoundingClientRect().width < ${v2WidthAfterQ - 2});
        })()`,
        'W trimmed right edge of V2 Overlay',
      );

      // Settle save and close Electron cleanly
      await cdp.waitFor(`!document.querySelector('[data-save-state="saving"]')`, 'Save settled');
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
    assert(uiProjectId.length > 0, 'uiProjectId missing');
  } finally {
    engine.exportRunner.dispose();
  }

  console.log('PASS: R1.6 explicit track control & R4 UI interactions verified.');
}

// ── [6/6] Linux PlatformAdapter + SQLite WAL + Clean CLI status --json ────────

async function testLinuxPlatformSqliteWalAndCleanCli(workDir: string): Promise<void> {
  console.log('=== [6/6] Testing Linux PlatformAdapter mock, SQLite WAL + corrupt fallback, and clean CLI ===');

  // 6A. Mock process.platform === 'linux' for getPlatformAdapter()
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  const prevXdgData = process.env.XDG_DATA_HOME;
  const prevXdgCache = process.env.XDG_CACHE_HOME;
  const prevFfmpegEnv = process.env.ZRJD2_FFMPEG_PATH;
  const fakeFfmpeg = path.join(workDir, 'fake_linux_ffmpeg');
  await writeFile(fakeFfmpeg, '#!/bin/sh\necho ffmpeg\n', 'utf8');

  try {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    process.env.XDG_DATA_HOME = '/tmp/zrjd2-xdg-data';
    process.env.XDG_CACHE_HOME = '/tmp/zrjd2-xdg-cache';
    process.env.ZRJD2_FFMPEG_PATH = fakeFfmpeg;

    const adapter = getPlatformAdapter();
    assert(adapter.platform === 'linux', `Expected linux adapter, got ${adapter.platform}`);
    assert(
      adapter.getDataDir() === '/tmp/zrjd2-xdg-data/ZuorenJiandao2',
      `Unexpected Linux XDG data dir: ${adapter.getDataDir()}`,
    );
    const fontDirs = adapter.getFontSearchDirs();
    assert(
      fontDirs.includes('/usr/share/fonts') && fontDirs.some((d) => d.includes('/tmp/zrjd2-xdg-data/fonts')),
      `Unexpected Linux font dirs: ${JSON.stringify(fontDirs)}`,
    );
    assert(
      adapter.normalizePath('foo\\bar\\baz.mp4') === 'foo/bar/baz.mp4',
      `Linux normalizePath failed: ${adapter.normalizePath('foo\\bar\\baz.mp4')}`,
    );
    const foundFfmpeg = await adapter.findFfmpeg();
    assert(foundFfmpeg.includes('fake_linux_ffmpeg'), `Linux findFfmpeg override failed: ${foundFfmpeg}`);
  } finally {
    if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgData;
    if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdgCache;
    if (prevFfmpegEnv === undefined) delete process.env.ZRJD2_FFMPEG_PATH;
    else process.env.ZRJD2_FFMPEG_PATH = prevFfmpegEnv;
  }

  // 6B. SQLite WAL + busy_timeout=5000 + lockless read-only corrupt fallback
  const sqlUserDir = await cleanDir(path.join(workDir, 'sqlite_user'));
  const sqlCacheDir = await cleanDir(path.join(workDir, 'sqlite_cache'));
  const prevD = process.env.ZUOREN_DATA_DIR;
  const prevC = process.env.ZUOREN_CACHE_DIR;
  process.env.ZUOREN_DATA_DIR = sqlUserDir;
  process.env.ZUOREN_CACHE_DIR = sqlCacheDir;

  try {
    const proj = await createProject({ name: 'SQLite Fallback Project', fps: 30, dataDir: sqlUserDir });
    const idx: MetadataIndex = getMetadataIndex({ cacheDir: sqlCacheDir, dataDir: sqlUserDir });
    const wDb = idx.openWritable();
    try {
      const jm = (wDb.prepare('PRAGMA journal_mode').get() as { journal_mode?: string })?.journal_mode;
      const bt = (wDb.prepare('PRAGMA busy_timeout').get() as { timeout?: number })?.timeout;
      assert(String(jm).toLowerCase() === 'wal', `Expected SQLite WAL mode, got ${jm}`);
      assert(bt === 5000, `Expected busy_timeout=5000, got ${bt}`);
    } finally {
      wDb.close();
    }

    // Corrupt SQLite file on disk and verify lockless openReadOnly returns null + listProjects falls back cleanly
    await writeFile(idx.dbPath, Buffer.from('CORRUPTED_NOT_SQLITE_HEADER_0000', 'utf8'));
    const roDb = idx.openReadOnly();
    assert(roDb === null, 'Corrupt SQLite must cause openReadOnly() to return null without throwing');
    const listed = await listProjects({ dataDir: sqlUserDir });
    assert(listed.some((p) => p.id === proj.id), 'listProjects failed disk fallback when SQLite was corrupt');
    const bytesAfterFallback = await stat(idx.dbPath);
    assert(
      bytesAfterFallback.size === Buffer.from('CORRUPTED_NOT_SQLITE_HEADER_0000', 'utf8').length,
      'Read-only fallback must NOT acquire write lock or rewrite corrupt DB during listProjects',
    );
  } finally {
    if (prevD === undefined) delete process.env.ZUOREN_DATA_DIR;
    else process.env.ZUOREN_DATA_DIR = prevD;
    if (prevC === undefined) delete process.env.ZUOREN_CACHE_DIR;
    else process.env.ZUOREN_CACHE_DIR = prevC;
  }

  // 6C. Clean CLI output (`node dist-cli/scut.mjs status --json` -> valid JSON + empty stderr)
  const cliEntry = path.join(REPO_ROOT, 'dist-cli', 'scut.mjs');
  const cliDataDir = await cleanDir(path.join(workDir, 'cli_clean_data'));
  const statusRes = await runProcess(process.execPath, [
    cliEntry,
    'status',
    '--offline',
    '--data-dir',
    cliDataDir,
    '--json',
  ]);
  assert(statusRes.exitCode === 0, `scut status --json exited ${statusRes.exitCode}: ${statusRes.stderr}`);
  assert(
    statusRes.stderr.trim() === '',
    `Expected empty stderr on scut status --json (no ExperimentalWarning), got: ${statusRes.stderr}`,
  );
  const parsedStatus = JSON.parse(statusRes.stdout) as { ok?: boolean; mode?: string };
  assert(parsedStatus.ok === true && parsedStatus.mode === 'offline-local', `Unexpected CLI status: ${statusRes.stdout}`);

  console.log('PASS: Linux PlatformAdapter, SQLite WAL/corrupt fallback, and clean CLI verified.');
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'm1_redlines'));
  await testOfflineCoreAndThreeZoneIsolation(workDir);
  await testTenSecondPreviewExportParity(workDir);
  await testPrivacyMetadataZeroResidue(workDir);
  await testUnforgeableExportGuard(workDir);
  await testExplicitTracksAndR4Ui(workDir);
  await testLinuxPlatformSqliteWalAndCleanCli(workDir);
  console.log('PASS: ALL M1 redline gates verified.');
}

main().catch((err) => {
  console.error('verify-m1-redlines FAILED:', err);
  process.exit(1);
});
