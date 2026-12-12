import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createProject, saveProject } from '../src/core/projectStore';
import type { ProjectDoc } from '../src/core/types';
import {
  findElectronBinary,
  findElectronMainEntry,
  HeadlessExportRunner,
} from '../src/server/HeadlessExportRunner';
import {
  assert,
  cleanDir,
  ensureDir,
  getFfmpegBins,
  REPO_ROOT,
  runProcess,
  synthesizeSpeechAndBgmWav,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

interface LongFixtureSet {
  seg0Mp4: string;
  seg1Mp4: string;
  speechWav: string;
  bgmWav: string;
}

async function ensureLongFixtures(): Promise<LongFixtureSet> {
  const sharedLongDir = path.join(TEST_DATA_ROOT, 'long_fixture');
  const localLongUiDir = await ensureDir(path.join(TEST_DATA_ROOT, 'long_ui_fixture', 'media'));

  const sharedSeg0 = path.join(sharedLongDir, 'seg_0.mp4');
  const sharedSeg1 = path.join(sharedLongDir, 'seg_1.mp4');
  const sharedSpeech = path.join(sharedLongDir, 'long_speech.wav');
  const sharedBgm = path.join(sharedLongDir, 'long_bgm.wav');

  const seg0Mp4 = existsSync(sharedSeg0)
    ? sharedSeg0
    : path.join(localLongUiDir, 'seg_0.mp4');
  const seg1Mp4 = existsSync(sharedSeg1)
    ? sharedSeg1
    : path.join(localLongUiDir, 'seg_1.mp4');
  const speechWav = existsSync(sharedSpeech)
    ? sharedSpeech
    : path.join(localLongUiDir, 'long_speech.wav');
  const bgmWav = existsSync(sharedBgm)
    ? sharedBgm
    : path.join(localLongUiDir, 'long_bgm.wav');

  if (!existsSync(seg0Mp4)) {
    await synthesizeTestMp4(seg0Mp4, {
      durationSec: 30,
      width: 1280,
      height: 720,
      fps: 30,
      toneHz: 330,
      pattern: 'testsrc2',
    });
  }
  if (!existsSync(seg1Mp4)) {
    await synthesizeTestMp4(seg1Mp4, {
      durationSec: 30,
      width: 1280,
      height: 720,
      fps: 30,
      toneHz: 440,
      pattern: 'smptebars',
    });
  }
  if (!existsSync(speechWav) || !existsSync(bgmWav)) {
    await synthesizeSpeechAndBgmWav(speechWav, bgmWav, 60);
  }

  return { seg0Mp4, seg1Mp4, speechWav, bgmWav };
}

async function seedLongUiProject(dataDir: string, fixtures: LongFixtureSet): Promise<ProjectDoc> {
  const fps = 30;
  const totalFrames = 18_300; // 610 seconds = 10m10s (> 10 minutes)
  const doc = await createProject({
    id: 'long-ui-multiformat-proj',
    name: '10分钟长视频与多格式回归',
    fps,
    width: 1280,
    height: 720,
    dataDir,
  });

  doc.media['vid-0'] = {
    id: 'vid-0',
    name: 'seg_0.mp4',
    kind: 'video',
    src: fixtures.seg0Mp4,
    durationInFrames: 900,
    fps,
    width: 1280,
    height: 720,
    hasAudio: true,
  };
  doc.media['vid-1'] = {
    id: 'vid-1',
    name: 'seg_1.mp4',
    kind: 'video',
    src: fixtures.seg1Mp4,
    durationInFrames: 900,
    fps,
    width: 1280,
    height: 720,
    hasAudio: true,
  };
  doc.media['aud-speech'] = {
    id: 'aud-speech',
    name: 'long_speech.wav',
    kind: 'audio',
    src: fixtures.speechWav,
    durationInFrames: 1800,
    fps,
    hasAudio: true,
  };

  const tl = doc.timelines[doc.activeTimelineId]!;
  tl.tracks['V2'] = {
    name: 'V2 文字贴片',
    kind: 'video',
    visualRole: 'text',
    muted: false,
    locked: false,
    hidden: false,
  };
  tl.tracks['C1'] = {
    name: 'C1 字幕',
    kind: 'caption',
    muted: false,
    locked: false,
    hidden: false,
    captions: {
      enabled: true,
      template: 'bili',
      pacing: 'phrase',
      motionPreset: 'none',
      words: [],
    },
  };
  if (Array.isArray(tl.trackOrder)) {
    tl.trackOrder = ['C1', 'V2', 'V1', 'A1'];
  }
  tl.itemOrderByTrack.V1 = [];
  tl.itemOrderByTrack.V2 = [];
  tl.itemOrderByTrack.A1 = [];

  // Tile 21 video clips (20 x 30s + 1 x 10s = 610s / 18,300 frames)
  for (let i = 0; i < 21; i += 1) {
    const startFrame = i * 900;
    const dur = Math.min(900, totalFrames - startFrame);
    const id = `v1-${i}`;
    const assetId = i % 2 === 0 ? 'vid-0' : 'vid-1';
    const src = i % 2 === 0 ? fixtures.seg0Mp4 : fixtures.seg1Mp4;
    tl.items[id] = {
      id,
      track: 'V1',
      startFrame,
      durationInFrames: dur,
      srcInFrame: 0,
      sourceDurationInFrames: 900,
      name: `长片镜头 ${i + 1}`,
      kind: 'video',
      sourceAssetId: assetId,
      src,
      width: 1280,
      height: 720,
      volume: 0.4,
    };
    tl.itemOrderByTrack.V1.push(id);
  }

  // Tile 11 speech audio clips (10 x 60s + 1 x 10s = 610s)
  for (let i = 0; i < 11; i += 1) {
    const startFrame = i * 1800;
    const dur = Math.min(1800, totalFrames - startFrame);
    const id = `a1-${i}`;
    tl.items[id] = {
      id,
      track: 'A1',
      startFrame,
      durationInFrames: dur,
      srcInFrame: 0,
      sourceDurationInFrames: 1800,
      name: `口播分段 ${i + 1}`,
      kind: 'audio',
      sourceAssetId: 'aud-speech',
      src: fixtures.speechWav,
      volume: 1.0,
    };
    tl.itemOrderByTrack.A1.push(id);
  }

  // Tile 10 title overlays across 0..610s (first at frame 0..120 for alpha export test)
  for (let i = 0; i < 10; i += 1) {
    const startFrame = i * 1800;
    const id = `v2-txt-${i}`;
    tl.items[id] = {
      id,
      track: 'V2',
      startFrame,
      durationInFrames: 120,
      name: i === 0 ? '片头透明标题' : `章节标题 ${i + 1}`,
      kind: 'text',
      transform: { x: 0, y: 0, scale: 1 },
      props: {
        text: i === 0 ? '十年长片回归' : `第 ${i + 1} 节`,
        fontSize: 88,
        color: '#ffffff',
        fontWeight: '700',
        bgColor: 'rgba(180, 20, 20, 0.92)',
      },
    };
    tl.itemOrderByTrack.V2.push(id);
  }

  const cues = [
    { id: 'c0', text: '十分钟长片时间轴开始测试', start: 0, end: 2500 },
    { id: 'c1', text: '五分钟中段拖动与缩放正常', start: 300_000, end: 303_000 },
    { id: 'c2', text: '九分半末尾片段依然流畅', start: 570_000, end: 573_000 },
  ];
  tl.captions = {
    enabled: true,
    template: 'bili',
    pacing: 'phrase',
    motionPreset: 'none',
    words: cues,
  };
  tl.tracks['C1']!.captions = structuredClone(tl.captions);

  await saveProject(doc, dataDir);
  return doc;
}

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

async function waitForPageWsUrl(cdpPort: number, timeoutMs = 25_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await httpGetJson<
        Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>
      >(`http://127.0.0.1:${cdpPort}/json`);
      const page = targets.find(
        (t) =>
          t.type === 'page' &&
          t.webSocketDebuggerUrl &&
          t.url &&
          !t.url.startsWith('devtools://'),
      );
      if (page?.webSocketDebuggerUrl) {
        return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Electron CDP page target on port ${cdpPort}`);
}

class CdpClient {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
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

  async waitFor<T>(fnExpr: string, desc: string, timeoutMs = 25_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.evalJs<T>(fnExpr);
        if (val) return val;
      } catch {
        // ignore transient reload errors
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Timed out waiting for: ${desc}`);
  }

  async settleFrames(count = 3): Promise<void> {
    await this.evalJs(
      `new Promise((resolve) => {
        let n = ${count};
        const fallback = setTimeout(() => resolve(true), 250);
        const tick = () => {
          if (--n <= 0) {
            clearTimeout(fallback);
            resolve(true);
          } else {
            requestAnimationFrame(tick);
          }
        };
        requestAnimationFrame(tick);
      })`,
    );
  }

  async capturePng(outPath: string): Promise<void> {
    await this.settleFrames(3);
    const { data } = await this.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
    });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(outPath, Buffer.from(data, 'base64'));
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function isPidRunning(pid: number): Promise<boolean> {
  if (pid <= 0) return false;
  if (process.platform === 'win32') {
    const res = await runProcess('tasklist', ['/FI', `PID eq ${pid}`, '/NH']);
    return res.stdout.includes(String(pid));
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function listChildPidsWindows(parentPid: number): Promise<number[]> {
  if (process.platform !== 'win32' || parentPid <= 0) return [];
  const res = await runProcess('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${parentPid}" | Select-Object -ExpandProperty ProcessId`,
  ]);
  return res.stdout
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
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

async function runPartADesktopGui(fixtures: LongFixtureSet): Promise<void> {
  console.log('=== [Part A] 10-Minute Long Timeline Real Electron UI Regression ===');
  const uiDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'long_ui_fixture', 'ui_data'));
  await seedLongUiProject(uiDataDir, fixtures);

  const electronBin = findElectronBinary(REPO_ROOT);
  const mainEntry = findElectronMainEntry(REPO_ROOT);
  assert(existsSync(electronBin), `Electron binary missing: ${electronBin}`);
  assert(existsSync(mainEntry), `Electron main entry missing: ${mainEntry}`);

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
  child.stderr?.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });
  const exitPromise = new Promise<number>((resolve) => {
    child.on('close', (code) => resolve(code ?? 1));
  });

  let cdp: CdpClient | null = null;
  const screenshotPath = path.join(TEST_DATA_ROOT, 'long_ui_regression.png');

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
      'Dashboard loaded',
    );
    await cdp.waitFor(
      `(() => {
        const btn = document.querySelector('.zrjd-project-actions .zrjd-btn-primary');
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
      'Open 10m+ project',
    );
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-topbar') && document.querySelector('.zrjd-lanes-scroll') && document.querySelectorAll('.zrjd-clip').length > 0)`,
      'Editor opened on 10m+ project',
    );
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-transport-right .zrjd-status-pill'))`,
      'Preview telemetry status pill ready',
    );

    // 1. Verify DOM virtualization at start (42 total clips across V1/V2/A1 -> mounted < 30)
    const initialMount = await cdp.evalJs<{ mounted: number; titles: string[] }>(`(() => {
      const els = Array.from(document.querySelectorAll('.zrjd-clip'));
      return {
        mounted: els.length,
        titles: els.map((e) => e.getAttribute('title') || ''),
      };
    })()`);
    assert(
      initialMount.mounted > 0 && initialMount.mounted < 30,
      `Expected virtualized mounted clips < 30 (out of 42), got ${initialMount.mounted}`,
    );

    // Verify filmstrip canvas + waveform SVG inside visible clips
    await cdp.waitFor(
      `(() => {
        const canvases = Array.from(document.querySelectorAll('.zrjd-clip-media-layers canvas'));
        const hasCanvas = canvases.some((c) => c.width > 0 && c.height > 0);
        const paths = Array.from(document.querySelectorAll('.zrjd-clip-media-layers svg path'));
        const hasWave = paths.some((p) => (p.getAttribute('d') || '').length > 10);
        return hasCanvas && hasWave;
      })()`,
      'Filmstrip canvas & waveform SVG rendered in visible clips',
    );

    // 2. Scroll to ~5min (300s) and ~9.5min (570s), verify virtualized clip window tracks & stays < 30
    await cdp.evalJs(`(() => {
      const lanes = document.querySelector('.zrjd-lanes-scroll');
      if (!lanes) throw new Error('lanes missing');
      lanes.scrollLeft = Math.round((300 / 610) * lanes.scrollWidth);
      lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`);
    const midMount = await cdp.waitFor<{ mounted: number; hasMid: boolean }>(
      `(() => {
        const els = Array.from(document.querySelectorAll('.zrjd-clip'));
        const hasMid = els.some((e) => (e.getAttribute('title') || '').includes('长片镜头 11') || (e.getAttribute('title') || '').includes('长片镜头 10'));
        return hasMid ? { mounted: els.length, hasMid } : null;
      })()`,
      'Virtualized clips updated around 5min mark',
    );
    assert(
      midMount.mounted < 30,
      `Expected virtualized mounted clips < 30 at 5min, got ${midMount.mounted}`,
    );

    await cdp.evalJs(`(() => {
      const lanes = document.querySelector('.zrjd-lanes-scroll');
      if (!lanes) throw new Error('lanes missing');
      lanes.scrollLeft = Math.round((570 / 610) * lanes.scrollWidth);
      lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`);
    const endMount = await cdp.waitFor<{ mounted: number; hasEnd: boolean }>(
      `(() => {
        const els = Array.from(document.querySelectorAll('.zrjd-clip'));
        const hasEnd = els.some((e) => (e.getAttribute('title') || '').includes('长片镜头 20') || (e.getAttribute('title') || '').includes('长片镜头 21'));
        return hasEnd ? { mounted: els.length, hasEnd } : null;
      })()`,
      'Virtualized clips updated around 9.5min mark',
    );
    assert(
      endMount.mounted < 30,
      `Expected virtualized mounted clips < 30 at 9.5min, got ${endMount.mounted}`,
    );

    // Scroll back to 0 for zoom + playback test
    await cdp.evalJs(`(() => {
      const lanes = document.querySelector('.zrjd-lanes-scroll');
      if (lanes) {
        lanes.scrollLeft = 0;
        lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
      }
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-clip')).some((e) => (e.getAttribute('title') || '').includes('长片镜头 1'))`,
      'Returned to frame 0 clips',
    );

    // 3. Zoom in & out
    const beforeZoom = await cdp.evalJs<{ label: string; width: number }>(`(() => {
      return {
        label: document.querySelector('.zrjd-zoom-label')?.textContent?.trim() || '',
        width: document.querySelector('.zrjd-lanes-canvas')?.getBoundingClientRect().width || 0,
      };
    })()`);
    await cdp.evalJs(`(() => {
      const zin = document.querySelector('button[aria-label="放大时间轴"]');
      zin.click();
      zin.click();
      return true;
    })()`);
    const afterZoomIn = await cdp.waitFor<{ label: string; width: number }>(
      `(() => {
        const label = document.querySelector('.zrjd-zoom-label')?.textContent?.trim() || '';
        const width = document.querySelector('.zrjd-lanes-canvas')?.getBoundingClientRect().width || 0;
        return width > ${beforeZoom.width + 10} ? { label, width } : null;
      })()`,
      'Timeline zoomed in',
    );
    await cdp.evalJs(`(() => {
      const zout = document.querySelector('button[aria-label="缩小时间轴"]');
      zout.click();
      zout.click();
      return true;
    })()`);
    await cdp.waitFor(
      `(document.querySelector('.zrjd-lanes-canvas')?.getBoundingClientRect().width || 9e9) < ${afterZoomIn.width - 10}`,
      'Timeline zoomed out',
    );

    // 4. Toggle 流畅模式 / 原片画质
    await cdp.evalJs(`(() => {
      const btns = Array.from(document.querySelectorAll('[aria-label="预览画质模式"] button'));
      const origBtn = btns.find((b) => b.textContent?.includes('原片画质'));
      if (!origBtn) throw new Error('原片画质 button missing');
      origBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('[aria-label="预览画质模式"] button')).find((b) => b.textContent?.includes('原片画质'))?.getAttribute('aria-pressed') === 'true'`,
      'Switched to 原片画质',
    );
    await cdp.evalJs(`(() => {
      const btns = Array.from(document.querySelectorAll('[aria-label="预览画质模式"] button'));
      const smoothBtn = btns.find((b) => b.textContent?.includes('流畅模式'));
      if (!smoothBtn) throw new Error('流畅模式 button missing');
      smoothBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('[aria-label="预览画质模式"] button')).find((b) => b.textContent?.includes('流畅模式'))?.getAttribute('aria-pressed') === 'true'`,
      'Switched back to 流畅模式',
    );

    // 5. Playback + AudioLevelMeter + Pause
    await cdp.evalJs(`document.querySelector('.zrjd-play-btn').click()`);
    const playStats = await cdp.waitFor<{ frameNum: number; meterSeen: boolean; meterLabel: string }>(
      `(() => {
        const frameTxt = document.querySelector('.zrjd-frame-idx')?.textContent || '';
        const m = frameTxt.match(/(\\d+)/);
        const frameNum = m ? Number(m[1]) : 0;
        const meter = document.querySelector('aside[aria-label="立体声音量电平表"]');
        const span = meter?.querySelector('span');
        return frameNum >= 8 ? { frameNum, meterSeen: Boolean(meter), meterLabel: span?.textContent?.trim() || '' } : null;
      })()`,
      'Playhead advanced during playback',
      10_000,
    );
    assert(playStats.meterSeen && playStats.frameNum >= 8, `Playback/meter check failed: ${JSON.stringify(playStats)}`);

    // Pause playback
    await cdp.evalJs(`document.querySelector('.zrjd-play-btn').click()`);
    await cdp.waitFor(
      `document.querySelector('.zrjd-play-btn')?.getAttribute('title')?.includes('播放')`,
      'Playback paused',
    );

    // 6. Capture screenshot & exit cleanly
    await cdp.capturePng(screenshotPath);
    assert(existsSync(screenshotPath), `Missing screenshot ${screenshotPath}`);
    const shotStat = await stat(screenshotPath);
    assert(shotStat.size > 10_000, `Screenshot too small: ${shotStat.size}`);

    await cdp.evalJs(`window.zrjdApi.windowControl('close')`).catch(() => {});
    cdp.close();
    cdp = null;

    const exitCode = await Promise.race([
      exitPromise,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 8_000)),
    ]);
    if (exitCode !== 0) {
      await killProcessTree(electronPid);
      throw new Error(`Electron did not exit with code 0 (got ${exitCode}). stderr:\n${stderr}`);
    }
    await new Promise((r) => setTimeout(r, 400));
    if (electronPid > 0) {
      assert(!(await isPidRunning(electronPid)), `Electron PID ${electronPid} still running`);
      const leftovers = await listChildPidsWindows(electronPid);
      assert(leftovers.length === 0, `Orphan child processes: ${leftovers.join(', ')}`);
    }

    console.log(
      `PASS [Part A]: 10m+ UI verified (initial mounted=${initialMount.mounted}, 5min=${midMount.mounted}, 9.5min=${endMount.mounted}, playhead=${playStats.frameNum}f, screenshot=${screenshotPath})`,
    );
  } finally {
    if (cdp) cdp.close();
    if (electronPid > 0 && (await isPidRunning(electronPid))) {
      await killProcessTree(electronPid);
    }
  }
}

async function ffprobeJson(
  ffprobe: string,
  filePath: string,
): Promise<{
  streams: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string; duration?: string }>;
  format: { duration?: string; tags?: Record<string, string> };
}> {
  const res = await runProcess(ffprobe, [
    '-v',
    'error',
    '-show_streams',
    '-show_format',
    '-of',
    'json',
    filePath,
  ]);
  assert(res.exitCode === 0, `ffprobe failed on ${filePath}: ${res.stderr}`);
  return JSON.parse(res.stdout) as {
    streams: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string; duration?: string }>;
    format: { duration?: string; tags?: Record<string, string> };
  };
}

async function runPartBMultiFormatExports(fixtures: LongFixtureSet): Promise<void> {
  console.log('=== [Part B] Unified GPU Multi-Format Export Verification on 10m+ Timeline ===');
  const exportDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'long_ui_fixture', 'export_data'));
  const exportOutDir = await cleanDir(path.join(TEST_DATA_ROOT, 'long_ui_fixture', 'exports'));
  const doc = await seedLongUiProject(exportDataDir, fixtures);
  const { ffmpeg, ffprobe } = await getFfmpegBins();
  const runner = new HeadlessExportRunner(exportDataDir);

  try {
    // 1. MP4 (h264, WebGL2 + HW encode)
    const mp4Out = path.join(exportOutDir, 'out_h264.mp4');
    const mp4Job = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'video',
      codec: 'h264',
      hw: 'auto',
      startFrame: 0,
      endFrameExclusive: 60,
      outputPath: mp4Out,
    });
    assert(mp4Job.ok && mp4Job.renderBackend === 'webgl2', `MP4 job failed: ${JSON.stringify(mp4Job)}`);
    const mp4Probe = await ffprobeJson(ffprobe, mp4Out);
    assert(mp4Probe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'), 'MP4 missing h264 stream');
    assert(mp4Probe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'), 'MP4 missing aac stream');

    // 2. WebM (vp8)
    const webmOut = path.join(exportOutDir, 'out_vp8.webm');
    const webmJob = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'video',
      codec: 'vp8',
      hw: 'off',
      startFrame: 0,
      endFrameExclusive: 60,
      outputPath: webmOut,
    });
    assert(webmJob.ok, `WebM job failed: ${JSON.stringify(webmJob)}`);
    const webmProbe = await ffprobeJson(ffprobe, webmOut);
    assert(webmProbe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'vp8'), 'WebM missing vp8 stream');

    // 3. MOV (prores 422 HQ)
    const movOut = path.join(exportOutDir, 'out_prores422.mov');
    const movJob = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'video',
      codec: 'prores',
      hw: 'off',
      startFrame: 0,
      endFrameExclusive: 60,
      outputPath: movOut,
    });
    assert(movJob.ok, `MOV ProRes job failed: ${JSON.stringify(movJob)}`);
    const movProbe = await ffprobeJson(ffprobe, movOut);
    assert(
      movProbe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'prores' && s.pix_fmt === 'yuv422p10le'),
      `MOV missing prores yuv422p10le: ${JSON.stringify(movProbe.streams)}`,
    );

    // 4. MOV Alpha (prores4444 transparent isolated overlay)
    const alphaOut = path.join(exportOutDir, 'out_alpha4444.mov');
    const alphaJob = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'video',
      codec: 'prores4444',
      hw: 'off',
      transparentBackground: true,
      isolatedItemId: 'v2-txt-0',
      includeAudio: false,
      startFrame: 0,
      endFrameExclusive: 60,
      outputPath: alphaOut,
    });
    assert(alphaJob.ok, `Alpha MOV job failed: ${JSON.stringify(alphaJob)}`);
    const alphaProbe = await ffprobeJson(ffprobe, alphaOut);
    const alphaV = alphaProbe.streams.find((s) => s.codec_type === 'video');
    assert(
      alphaV?.codec_name === 'prores' &&
        (alphaV?.pix_fmt === 'yuva444p10le' || alphaV?.pix_fmt === 'yuva444p12le'),
      `Expected prores alpha pix_fmt, got ${JSON.stringify(alphaV)}`,
    );
    const rawRgba = path.join(exportOutDir, 'alpha_frame15.rgba');
    const decRes = await runProcess(ffmpeg, [
      '-y',
      '-i',
      alphaOut,
      '-vf',
      'select=eq(n\\,15)',
      '-vframes',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      rawRgba,
    ]);
    assert(decRes.exitCode === 0, `Alpha rgba decode failed: ${decRes.stderr}`);
    const rgbaBuf = await readFile(rawRgba);
    assert(rgbaBuf.length === 1280 * 720 * 4, `Unexpected rgba size: ${rgbaBuf.length}`);
    assert(rgbaBuf[3] === 0, `Corner (0,0) expected alpha=0, got ${rgbaBuf[3]}`);
    let opaqueFg = 0;
    for (let y = 260; y < 460; y += 2) {
      for (let x = 400; x < 880; x += 2) {
        if (rgbaBuf[(y * 1280 + x) * 4 + 3]! > 200) opaqueFg += 1;
      }
    }
    assert(opaqueFg > 150, `Expected opaque isolated text pixels, got ${opaqueFg}`);

    // 5. Audio (mp3 & wav)
    const wavOut = path.join(exportOutDir, 'out_audio.wav');
    const mp3Out = path.join(exportOutDir, 'out_audio.mp3');
    const wavJob = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'audio',
      codec: 'wav',
      startFrame: 0,
      endFrameExclusive: 60,
      outputPath: wavOut,
    });
    const mp3Job = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'audio',
      codec: 'mp3',
      startFrame: 0,
      endFrameExclusive: 60,
      outputPath: mp3Out,
    });
    assert(wavJob.ok && mp3Job.ok, 'Audio export job failed');
    const wavProbe = await ffprobeJson(ffprobe, wavOut);
    const mp3Probe = await ffprobeJson(ffprobe, mp3Out);
    assert(wavProbe.streams.some((s) => s.codec_name === 'pcm_s16le'), 'WAV missing pcm_s16le');
    assert(mp3Probe.streams.some((s) => s.codec_name === 'mp3'), 'MP3 missing mp3');

    // 6. Subtitles (.srt & .txt)
    const srtOut = path.join(exportOutDir, 'captions.srt');
    const txtOut = path.join(exportOutDir, 'captions.txt');
    await runner.exportSubtitles({ projectId: doc.id, projectDoc: doc, format: 'srt', outputPath: srtOut });
    await runner.exportSubtitles({ projectId: doc.id, projectDoc: doc, format: 'txt', outputPath: txtOut });
    const srtText = await readFile(srtOut, 'utf8');
    const txtText = await readFile(txtOut, 'utf8');
    assert(srtText.includes('十分钟长片时间轴开始测试') && txtText.includes('十分钟长片时间轴开始测试'), 'Subtitles missing cue text');

    // 7. FCPXML (.fcpxml)
    const fcpxmlOut = path.join(exportOutDir, 'long_project.fcpxml');
    await runner.exportFcpxml({
      projectId: doc.id,
      projectDoc: doc,
      overlayMovPath: alphaOut,
      outputPath: fcpxmlOut,
    });
    const fcpxmlText = await readFile(fcpxmlOut, 'utf8');
    assert(fcpxmlText.includes('<fcpxml') && fcpxmlText.includes('out_alpha4444.mov'), 'FCPXML invalid');

    // 8. Jianying Draft
    const jyRoot = path.join(exportOutDir, 'jianying_drafts');
    const jyRes = await runner.exportJianyingDraft({
      projectId: doc.id,
      projectDoc: doc,
      draftRootDir: jyRoot,
      draftName: 'LongUiRegressionDraft',
    });
    assert(existsSync(jyRes.draftContentPath) && existsSync(jyRes.draftMetaInfoPath), 'Jianying draft files missing');
    const draftContent = JSON.parse(await readFile(jyRes.draftContentPath, 'utf8')) as { tracks?: unknown[] };
    const draftMeta = JSON.parse(await readFile(jyRes.draftMetaInfoPath, 'utf8')) as { draft_name?: string };
    assert(Array.isArray(draftContent.tracks) && draftContent.tracks.length >= 2 && Boolean(draftMeta.draft_name), 'Jianying draft JSON invalid');

    console.log(
      `PASS [Part B]: All 8 export families verified (MP4 hw=${mp4Job.hwEncodeUsed}, WebM vp8, MOV ProRes422, MOV Alpha ProRes4444 fg=${opaqueFg}, WAV/MP3, SRT/TXT, FCPXML, Jianying draft).`,
    );
  } finally {
    runner.dispose();
  }
}

async function main(): Promise<void> {
  const fixtures = await ensureLongFixtures();
  await runPartADesktopGui(fixtures);
  await runPartBMultiFormatExports(fixtures);
  console.log('=== verify-long-ui-multiformat COMPLETE ===');
}

main().catch((err) => {
  console.error('verify-long-ui-multiformat FAILED:', err);
  process.exit(1);
});
