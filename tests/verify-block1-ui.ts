import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  CAMERA_PRESETS,
  CAPTION_STYLES,
  EXPLAINER_TEMPLATE_CATALOG,
  FX_CATALOG,
  FX_IDS,
  LUT_CATALOG,
  LUT_IDS,
  PAPER_BACKGROUND_PRESETS,
  TEXT_STYLE_PRESETS,
  TRANSITION_LABELS,
  VECTOR_SHAPE_KINDS,
} from '../src/core/catalogs';
import { createProject, saveProject } from '../src/core/projectStore';
import { CATALOG_EN_MAP, tCatalog } from '../src/app/i18n/dict';
import {
  CAPTION_SCALE_MAX,
  CAPTION_SCALE_MIN,
  TEXT_DESIGN_PX_DEFAULT,
  TEXT_SCALE_MAX,
  TEXT_SCALE_MIN,
  captionRatioToScale,
  captionScaleToRatio,
  formatFontSizeScale,
  textPxToScale,
  textScaleToPx,
} from '../src/app/utils/fontSizeScale';
import { findElectronBinary, findElectronMainEntry } from '../src/server/HeadlessExportRunner';
import { assert, cleanDir, REPO_ROOT, runProcess, TEST_DATA_ROOT } from './test-helpers';

const FORBIDDEN_UI_JARGON = [
  'WebGL2 GPU',
  'CPU Fallback',
  'PlaybackRate',
  'Posterize FPS',
  'duckByTrack',
  'Rev.',
] as const;

async function collectUiSourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await collectUiSourceFiles(full)));
    } else if (ent.isFile() && (ent.name.endsWith('.tsx') || ent.name.endsWith('.ts'))) {
      out.push(full);
    }
  }
  return out;
}

function stripNonDisplayCodeForJargonScan(source: string): string {
  // Remove comments and identifier property/type occurrences of `duckByTrack`
  // so we only inspect actual UI display strings / JSX text / copy.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, ' ')
    .replace(/\.\s*duckByTrack\b/g, '.<prop>')
    .replace(/\bduckByTrack\s*\??:/g, '<prop>:')
    .replace(/\bduckByTrack\b(?=\s*[,}])/g, '<prop>');
}

async function runUnitAndContractAssertions(): Promise<void> {
  console.log('=== [1/4] Font-size scale unit & round-trip assertions ===');
  assert(textPxToScale(66) === 12, `Expected textPxToScale(66) === 12, got ${textPxToScale(66)}`);
  assert(textScaleToPx(12) === 66, `Expected textScaleToPx(12) === 66, got ${textScaleToPx(12)}`);
  assert(
    textPxToScale(TEXT_DESIGN_PX_DEFAULT) === 12,
    `Expected default text scale 12, got ${textPxToScale(TEXT_DESIGN_PX_DEFAULT)}`,
  );
  assert(formatFontSizeScale(12) === '12', `Expected '12', got ${formatFontSizeScale(12)}`);
  assert(formatFontSizeScale(12.5) === '12.5', `Expected '12.5', got ${formatFontSizeScale(12.5)}`);

  for (let s = TEXT_SCALE_MIN; s <= TEXT_SCALE_MAX; s += 0.5) {
    const px = textScaleToPx(s);
    const back = textPxToScale(px);
    assert(
      Math.abs(back - s) <= 0.1,
      `Text scale round-trip drift for ${s}: px=${px}, back=${back}`,
    );
  }
  for (const exact of [4, 8, 12, 16, 20, 24, 32, 48, 56]) {
    assert(
      textPxToScale(textScaleToPx(exact)) === exact,
      `Exact text scale round-trip failed for ${exact}`,
    );
  }

  for (let s = CAPTION_SCALE_MIN; s <= 27.5; s += 0.5) {
    const ratio = captionScaleToRatio(s);
    const back = captionRatioToScale(ratio);
    assert(
      Math.abs(back - s) <= 0.1,
      `Caption scale round-trip drift for ${s}: ratio=${ratio}, back=${back}`,
    );
  }
  assert(captionScaleToRatio(CAPTION_SCALE_MAX) === 0.14, 'Expected caption max scale to clamp at ratio 0.14');
  assert(captionRatioToScale(0.14) === 27.5, `Expected captionRatioToScale(0.14) === 27.5, got ${captionRatioToScale(0.14)}`);
  for (const exact of [4, 8, 12, 16, 20, 24]) {
    assert(
      captionRatioToScale(captionScaleToRatio(exact)) === exact,
      `Exact caption scale round-trip failed for ${exact}`,
    );
  }
  console.log('PASS: Font-size scale conversions and round-trips verified.');

  console.log('=== [2/4] CATALOG_EN_MAP & plain-Chinese UI copy invariants ===');
  for (const fxId of FX_IDS) {
    const fx = FX_CATALOG[fxId]!;
    assert(fx.name in CATALOG_EN_MAP, `Missing CATALOG_EN_MAP entry for FX name: ${fx.name}`);
    assert(
      fx.desc in CATALOG_EN_MAP,
      `Missing CATALOG_EN_MAP entry for FX desc: ${fx.name}`,
    );
    assert(tCatalog(fx.name, 'zh') === fx.name, `tCatalog zh identity failed for ${fx.name}`);
    assert(tCatalog(fx.name, 'en').length > 0, `Empty EN translation for ${fx.name}`);
  }
  for (const lutId of LUT_IDS) {
    const lut = LUT_CATALOG[lutId]!;
    assert(lut.name in CATALOG_EN_MAP, `Missing CATALOG_EN_MAP entry for LUT name: ${lut.name}`);
    assert(
      lut.desc in CATALOG_EN_MAP,
      `Missing CATALOG_EN_MAP entry for LUT desc: ${lut.name}`,
    );
  }
  for (const label of Object.values(TRANSITION_LABELS)) {
    assert(label in CATALOG_EN_MAP, `Missing CATALOG_EN_MAP entry for transition: ${label}`);
  }
  for (const preset of TEXT_STYLE_PRESETS) {
    assert(
      preset.label in CATALOG_EN_MAP,
      `Missing CATALOG_EN_MAP entry for text preset: ${preset.label}`,
    );
  }
  for (const paper of PAPER_BACKGROUND_PRESETS) {
    assert(
      paper.label in CATALOG_EN_MAP,
      `Missing CATALOG_EN_MAP entry for paper preset: ${paper.label}`,
    );
  }
  for (const shape of VECTOR_SHAPE_KINDS) {
    assert(
      shape.label in CATALOG_EN_MAP,
      `Missing CATALOG_EN_MAP entry for vector shape: ${shape.label}`,
    );
  }
  for (const cam of Object.values(CAMERA_PRESETS)) {
    assert(cam.label in CATALOG_EN_MAP, `Missing CATALOG_EN_MAP entry for camera: ${cam.label}`);
    assert(
      cam.description in CATALOG_EN_MAP,
      `Missing CATALOG_EN_MAP entry for camera desc: ${cam.label}`,
    );
  }
  for (const exp of EXPLAINER_TEMPLATE_CATALOG) {
    assert(exp.name in CATALOG_EN_MAP, `Missing CATALOG_EN_MAP entry for explainer: ${exp.name}`);
    assert(
      exp.description in CATALOG_EN_MAP,
      `Missing CATALOG_EN_MAP entry for explainer desc: ${exp.name}`,
    );
  }
  for (const cap of CAPTION_STYLES) {
    assert(
      cap.hint in CATALOG_EN_MAP,
      `Missing CATALOG_EN_MAP entry for caption hint: ${cap.hint}`,
    );
  }

  const uiFiles = [
    path.join(REPO_ROOT, 'src', 'app', 'App.tsx'),
    ...(await collectUiSourceFiles(path.join(REPO_ROOT, 'src', 'app', 'components'))),
  ];
  const jargonHits: string[] = [];
  for (const file of uiFiles) {
    const raw = await readFile(file, 'utf8');
    const stripped = stripNonDisplayCodeForJargonScan(raw);
    for (const term of FORBIDDEN_UI_JARGON) {
      const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      if (re.test(stripped)) {
        jargonHits.push(`${path.relative(REPO_ROOT, file)} matched "${term}"`);
      }
    }
  }
  assert(
    jargonHits.length === 0,
    `Forbidden raw developer jargon found in UI components:\n${jargonHits.join('\n')}`,
  );
  console.log(
    `PASS: Verified ${Object.keys(CATALOG_EN_MAP).length} CATALOG_EN_MAP keys and zero raw jargon across ${uiFiles.length} UI files.`,
  );
}

async function seedBlock1Project(dataDir: string): Promise<string> {
  const projectId = 'block1-ui-verify';
  const doc = await createProject({
    id: projectId,
    name: 'Block 1 UI 验收工程',
    fps: 30,
    width: 1920,
    height: 1080,
    dataDir,
  });

  const tl = doc.timelines[doc.activeTimelineId]!;
  // V1: adjacent clips + compact (<24px at 40px/s -> 12f=16px) + narrow (<10px -> 4f=5.33px)
  tl.items['v1-left'] = {
    id: 'v1-left',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 90,
    name: '深红档案底板',
    kind: 'solid',
    props: {
      paperPreset: 'crimson-archive',
      paperGrain: 20,
      paperVignette: 32,
      paperAccentLine: true,
    },
  };
  tl.items['v1-mid'] = {
    id: 'v1-mid',
    track: 'V1',
    startFrame: 90,
    durationInFrames: 90,
    name: '暖黄宣纸底板',
    kind: 'solid',
    props: {
      paperPreset: 'warm-xuan',
      paperGrain: 18,
      paperVignette: 26,
      paperAccentLine: true,
    },
  };
  tl.items['v1-compact'] = {
    id: 'v1-compact',
    track: 'V1',
    startFrame: 180,
    durationInFrames: 12,
    name: '紧凑短片',
    kind: 'solid',
    props: {
      paperPreset: 'charcoal-dossier',
    },
  };
  tl.items['v1-narrow'] = {
    id: 'v1-narrow',
    track: 'V1',
    startFrame: 210,
    durationInFrames: 4,
    name: '极窄闪切',
    kind: 'solid',
    props: {
      paperPreset: 'ink-blueprint',
    },
  };
  tl.itemOrderByTrack.V1 = ['v1-left', 'v1-mid', 'v1-compact', 'v1-narrow'];

  // V2: text item with fontSize: 66 (maps to unitless scale 12)
  tl.items['v2-text'] = {
    id: 'v2-text',
    track: 'V2',
    startFrame: 0,
    durationInFrames: 150,
    name: '主标题文字',
    kind: 'text',
    props: {
      text: '左人剪刀 2.0 视觉验证',
      fontSize: 66,
      color: '#f4ecda',
      entrance: 'baseline-up',
    },
  };
  tl.itemOrderByTrack.V2 = ['v2-text'];

  await saveProject(doc, dataDir);
  return projectId;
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
        // Ignore transient execution context errors during page navigation/reload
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
    await this.settleFrames(4);
    const { data } = await this.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
    });
    const buf = Buffer.from(data, 'base64');
    assert(buf.length > 10_000, `Screenshot ${outPath} unexpectedly small (${buf.length} bytes)`);
    assert(
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
      `Screenshot ${outPath} does not have PNG header`,
    );
    await writeFile(outPath, buf);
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
      if (page?.webSocketDebuggerUrl) {
        return page.webSocketDebuggerUrl;
      }
    } catch {
      // CDP endpoint not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`CDP page target did not appear on port ${port} within ${timeoutMs}ms`);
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

async function main(): Promise<void> {
  await runUnitAndContractAssertions();

  console.log('=== [3/4] Seeding isolated ZRJD2_DATA_DIR and launching real Electron ===');
  const uiDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block1_ui_data'));
  const screenshotsDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block1_screenshots'));
  await seedBlock1Project(uiDataDir);

  const electronBin = findElectronBinary(REPO_ROOT);
  const mainEntry = findElectronMainEntry(REPO_ROOT);
  assert(existsSync(electronBin), `Electron binary missing: ${electronBin}`);
  assert(existsSync(mainEntry), `Electron main entry missing: ${mainEntry}`);

  const cdpPort = await getFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ZRJD2_DATA_DIR: uiDataDir,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ZRJD_SMOKE;

  const child = spawn(
    electronBin,
    [mainEntry, `--remote-debugging-port=${cdpPort}`, '--remote-allow-origins=*'],
    {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  const electronPid = child.pid ?? 0;
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (c: Buffer) => {
    stdout += c.toString('utf8');
  });
  child.stderr?.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });

  const exitPromise = new Promise<number>((resolve) => {
    child.on('close', (code) => resolve(code ?? 1));
  });

  let cdp: CdpClient | null = null;
  const savedScreenshots: string[] = [];

  try {
    console.log(`Waiting for CDP on port ${cdpPort}...`);
    const wsUrl = await waitForPageWsUrl(cdpPort, 25_000);
    console.log(`Connecting CDP: ${wsUrl}`);
    cdp = await CdpClient.connect(wsUrl);

    console.log('Setting 1440x900 device metrics...');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    console.log('Waiting for Dashboard initial load...');
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-dashboard') && document.querySelector('.zrjd-project-card'))`,
      'Dashboard with seeded project card',
    );
    // Reset localStorage skin/theme/locale cleanly so baseline starts at liquid-glass + dark + zh
    console.log('Resetting localStorage skin/theme/locale and reloading...');
    await cdp.evalJs(`(() => {
      localStorage.setItem('cc.skin', 'liquid-glass');
      localStorage.setItem('cc.skin.modePref', 'dark');
      localStorage.setItem('cc.locale', 'zh');
      return true;
    })()`);
    await cdp.send('Page.reload', { ignoreCache: false });
    await new Promise((r) => setTimeout(r, 600));
    console.log('Waiting for Dashboard after reload...');
    const dashState = await cdp.waitFor<{
      w: number;
      h: number;
      skin: string | null;
      theme: string | null;
      projectName: string;
    }>(
      `(() => {
        const name = document.querySelector('.zrjd-project-name')?.textContent?.trim() ?? '';
        const btn = document.querySelector('.zrjd-project-actions .zrjd-btn-primary');
        if (document.readyState !== 'complete' || !name || !btn) return null;
        return {
          w: window.innerWidth,
          h: window.innerHeight,
          skin: document.documentElement.getAttribute('data-skin'),
          theme: document.documentElement.getAttribute('data-theme'),
          projectName: name,
        };
      })()`,
      'Dashboard after clean skin/locale init',
    );
    console.log('Dashboard loaded.');
    assert(dashState.w === 1440 && dashState.h === 900, `Expected 1440x900, got ${dashState.w}x${dashState.h}`);
    assert(dashState.skin === 'liquid-glass' && dashState.theme === 'dark', `Unexpected initial skin/theme: ${JSON.stringify(dashState)}`);
    assert(dashState.projectName === 'Block 1 UI 验收工程', `Expected seeded project name, got ${dashState.projectName}`);

    const shot1 = path.join(screenshotsDir, '01_dashboard_liquid_glass_dark.png');
    await cdp.capturePng(shot1);
    savedScreenshots.push(shot1);

    // Click to open the seeded project into the Editor
    await cdp.waitFor(
      `(() => {
        const btn = document.querySelector('.zrjd-project-actions .zrjd-btn-primary');
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
      'Open project button clicked',
    );

    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-topbar') && document.querySelector('.zrjd-timeline-pane') && document.querySelectorAll('.zrjd-clip').length >= 5)`,
      'Editor workspace with 5 clips',
    );

    // Select the V2 text clip ("主标题文字")
    await cdp.evalJs(`(() => {
      const clips = Array.from(document.querySelectorAll('.zrjd-clip'));
      const textClip = clips.find((el) => (el.getAttribute('title') || '').includes('主标题文字'));
      if (!textClip) throw new Error('Text clip not found on timeline');
      textClip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);

    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-slider-row .zrjd-slider-head span')).some((s) => s.textContent?.trim() === '字号')`,
      'Inspector showing 字号 slider for selected text clip',
    );

    console.log('=== [4/4] Live DOM, CSS layout, skin matrix & screenshot checks ===');
    const editorCheck = await cdp.evalJs<{
      fontSizeText: string;
      v1ClipInfo: Array<{
        title: string;
        width: number;
        adjLeft: string | null;
        adjRight: string | null;
        compact: string | null;
        narrow: string | null;
      }>;
      topBarControlHeights: Array<{ cls: string; h: number }>;
      topBarGaps: number[];
      tlToolbarControlHeights: Array<{ cls: string; h: number }>;
      tlToolbarGaps: number[];
      panelBackdrops: Record<string, { bf: string; wbf: string }>;
      adjacentClipRadius: { outer: string; surface: string };
    }>(`(() => {
      // 1. Font size scale value in Inspector (ScalarControl pill in Block 3+ or legacy slider row)
      const scalarPill = document.querySelector('button.zrjd-scalar-pill[aria-label="字号"]');
      const rows = Array.from(document.querySelectorAll('.zrjd-slider-row'));
      const fontRow = rows.find((r) => r.querySelector('.zrjd-slider-head span')?.textContent?.trim() === '字号');
      const fontSizeText =
        scalarPill?.textContent?.trim() ??
        fontRow?.querySelector('.zrjd-mono-val')?.textContent?.trim() ??
        '';

      // 2. Clips adjacency + compact/narrow attributes
      const v1ClipInfo = Array.from(document.querySelectorAll('.zrjd-clip')).map((el) => ({
        title: el.getAttribute('title') ?? '',
        width: Math.round(el.getBoundingClientRect().width * 100) / 100,
        adjLeft: el.getAttribute('data-adjacent-left'),
        adjRight: el.getAttribute('data-adjacent-right'),
        compact: el.getAttribute('data-compact-clip'),
        narrow: el.getAttribute('data-narrow-clip'),
      }));

      // 3. TopBar 40px controls & >=8px gaps between standalone controls
      const topBarControlHeights = Array.from(
        document.querySelectorAll('.zrjd-topbar-left > .zrjd-icon-btn, .zrjd-topbar-left > .zrjd-btn-group, .zrjd-topbar-right > .zrjd-skin-picker-wrap > .zrjd-skin-picker-trigger, .zrjd-topbar-right > .zrjd-topbar-export')
      ).map((el) => ({
        cls: el.className,
        h: Math.round(el.getBoundingClientRect().height * 10) / 10,
      }));

      const measureGaps = (parentSelector, ignoreSelector) => {
        const parent = document.querySelector(parentSelector);
        if (!parent) return [];
        const children = Array.from(parent.children).filter((el) => {
          if (ignoreSelector && el.matches(ignoreSelector)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const gaps = [];
        for (let i = 1; i < children.length; i++) {
          const prev = children[i - 1].getBoundingClientRect();
          const cur = children[i].getBoundingClientRect();
          gaps.push(Math.round((cur.left - prev.right) * 10) / 10);
        }
        return gaps;
      };
      const topBarGaps = [
        ...measureGaps('.zrjd-topbar-left', null),
        ...measureGaps('.zrjd-topbar-right', '.zrjd-win-controls'),
      ];

      // 4. Timeline toolbar 32px visible controls & >=8px gaps
      const tlToolbarControlHeights = Array.from(
        document.querySelectorAll('.zrjd-timeline-toolbar .zrjd-btn-group, .zrjd-timeline-toolbar .zrjd-tl-zoom > .zrjd-icon-btn')
      )
        .filter((el) => !el.closest('.is-collapsed') && getComputedStyle(el).display !== 'none')
        .map((el) => ({
          cls: el.className,
          h: Math.round(el.getBoundingClientRect().height * 10) / 10,
        }));
      const tlToolbarGaps = [
        ...measureGaps('.zrjd-tl-core-groups', null),
        ...measureGaps('.zrjd-tl-actions', null),
        ...measureGaps('.zrjd-tl-zoom', null),
      ];

      // 5. Zero backdrop-filter on content panes
      const panelBackdrops = {};
      for (const sel of ['.zrjd-library', '.zrjd-inspector', '.zrjd-timeline-pane']) {
        const el = document.querySelector(sel);
        const st = el ? getComputedStyle(el) : null;
        panelBackdrops[sel] = {
          bf: st ? st.backdropFilter : 'missing',
          wbf: st && typeof st.webkitBackdropFilter === 'string' ? st.webkitBackdropFilter : 'none',
        };
      }

      // 6. Adjacent non-compact clip border-radius
      const adjClip = v1ClipInfo.find((c) => c.title.includes('暖黄宣纸底板'));
      const adjEl = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('暖黄宣纸底板')
      );
      const adjSurf = adjEl?.querySelector('.zrjd-clip-surface');
      const adjacentClipRadius = {
        outer: adjEl ? getComputedStyle(adjEl).borderRadius : '',
        surface: adjSurf ? getComputedStyle(adjSurf).borderRadius : '',
      };

      return {
        fontSizeText,
        v1ClipInfo,
        topBarControlHeights,
        topBarGaps,
        tlToolbarControlHeights,
        tlToolbarGaps,
        panelBackdrops,
        adjacentClipRadius,
      };
    })()`);

    assert(
      editorCheck.fontSizeText === '12',
      `Expected Inspector unitless font size '12', got '${editorCheck.fontSizeText}'`,
    );

    const byName = (name: string) => {
      const hit = editorCheck.v1ClipInfo.find((c) => c.title.includes(name));
      assert(hit, `Missing clip matching "${name}"`);
      return hit;
    };
    const leftClip = byName('深红档案底板');
    const midClip = byName('暖黄宣纸底板');
    const compactClip = byName('紧凑短片');
    const narrowClip = byName('极窄闪切');

    assert(leftClip.adjLeft === null && leftClip.adjRight === 'true', `Unexpected leftClip adjacency: ${JSON.stringify(leftClip)}`);
    assert(midClip.adjLeft === 'true' && midClip.adjRight === 'true', `Unexpected midClip adjacency: ${JSON.stringify(midClip)}`);
    assert(
      compactClip.width < 24 && compactClip.width >= 10 && compactClip.compact === 'true' && compactClip.narrow === null,
      `Unexpected compactClip state: ${JSON.stringify(compactClip)}`,
    );
    assert(
      narrowClip.width < 10 && narrowClip.narrow === 'true' && narrowClip.compact === 'true',
      `Unexpected narrowClip state: ${JSON.stringify(narrowClip)}`,
    );

    for (const c of editorCheck.topBarControlHeights) {
      assert(Math.abs(c.h - 40) <= 0.5, `Expected TopBar control height 40px for ${c.cls}, got ${c.h}`);
    }
    for (const g of editorCheck.topBarGaps) {
      assert(g >= 7.5, `Expected TopBar gap >= 8px, got ${g}`);
    }
    for (const c of editorCheck.tlToolbarControlHeights) {
      assert(Math.abs(c.h - 32) <= 0.5, `Expected Timeline toolbar control height 32px for ${c.cls}, got ${c.h}`);
    }
    for (const g of editorCheck.tlToolbarGaps) {
      assert(g >= 7.5, `Expected Timeline toolbar gap >= 8px, got ${g}`);
    }
    for (const [sel, val] of Object.entries(editorCheck.panelBackdrops)) {
      assert(
        val.bf === 'none' && (val.wbf === 'none' || val.wbf === ''),
        `Expected zero backdrop-filter on ${sel}, got ${JSON.stringify(val)}`,
      );
    }
    assert(
      editorCheck.adjacentClipRadius.outer === '10px' &&
        editorCheck.adjacentClipRadius.surface === '9px',
      `Expected Liquid Glass adjacent clip border-radius 10px/9px, got ${JSON.stringify(editorCheck.adjacentClipRadius)}`,
    );

    const shot2 = path.join(screenshotsDir, '02_editor_liquid_glass_dark.png');
    await cdp.capturePng(shot2);
    savedScreenshots.push(shot2);

    const setSkinViaUi = async (opts: {
      family?: 'liquid-glass' | 'constructivism' | 'minimalism' | 'prism';
      mode?: 'dark' | 'light';
      locale?: 'zh' | 'en';
      keepOpen?: boolean;
    }) => {
      await cdp!.evalJs(`(() => {
        if (!document.querySelector('.zrjd-skin-picker-popover')) {
          const trigger = document.querySelector('.zrjd-skin-picker-trigger');
          if (!trigger) throw new Error('SkinPicker trigger missing');
          trigger.click();
        }
        return true;
      })()`);
      await cdp!.waitFor(`Boolean(document.querySelector('.zrjd-skin-picker-popover'))`, 'SkinPicker popover open');

      await cdp!.evalJs(`(() => {
        const opts = ${JSON.stringify(opts)};
        if (opts.family) {
          const btn = document.querySelector('[data-skin-choice="' + opts.family + '"]');
          if (!btn) throw new Error('Missing skin choice ' + opts.family);
          btn.click();
        }
        if (opts.mode) {
          const btns = Array.from(document.querySelectorAll('.zrjd-skin-picker-mode-btn'));
          const idx = opts.mode === 'dark' ? 1 : 2;
          if (!btns[idx]) throw new Error('Missing mode button ' + opts.mode);
          btns[idx].click();
        }
        if (opts.locale) {
          const langBtns = Array.from(document.querySelectorAll('.zrjd-skin-picker-lang-btn'));
          const idx = opts.locale === 'en' ? 1 : 0;
          if (!langBtns[idx]) throw new Error('Missing lang button ' + opts.locale);
          langBtns[idx].click();
        }
        if (!opts.keepOpen) {
          const backdrop = document.querySelector('.zrjd-skin-picker-backdrop');
          if (backdrop) backdrop.click();
        }
        return true;
      })()`);

      if (!opts.keepOpen) {
        await cdp!.waitFor(`!document.querySelector('.zrjd-skin-picker-popover')`, 'SkinPicker popover closed');
      }
      await cdp!.settleFrames(3);
    };

    // 3. Liquid Glass Light
    await setSkinViaUi({ family: 'liquid-glass', mode: 'light' });
    const lgLightAttrs = await cdp.evalJs<{ skin: string | null; theme: string | null }>(
      `({ skin: document.documentElement.getAttribute('data-skin'), theme: document.documentElement.getAttribute('data-theme') })`,
    );
    assert(lgLightAttrs.skin === 'liquid-glass' && lgLightAttrs.theme === 'light', `Expected liquid-glass light, got ${JSON.stringify(lgLightAttrs)}`);
    const shot3 = path.join(screenshotsDir, '03_editor_liquid_glass_light.png');
    await cdp.capturePng(shot3);
    savedScreenshots.push(shot3);

    // 4. Constructivism Dark + 0px border-radius verification
    await setSkinViaUi({ family: 'constructivism', mode: 'dark' });
    const conDarkCheck = await cdp.evalJs<{
      skin: string | null;
      theme: string | null;
      radii: Record<string, string>;
    }>(`(() => {
      const pick = (sel) => {
        const el = document.querySelector(sel);
        return el ? getComputedStyle(el).borderRadius : 'missing';
      };
      return {
        skin: document.documentElement.getAttribute('data-skin'),
        theme: document.documentElement.getAttribute('data-theme'),
        radii: {
          clip: pick('.zrjd-clip'),
          clipSurface: pick('.zrjd-clip-surface'),
          library: pick('.zrjd-library'),
          inspector: pick('.zrjd-inspector'),
          previewPane: pick('.zrjd-preview-pane'),
          timelinePane: pick('.zrjd-timeline-pane'),
        },
      };
    })()`);
    assert(conDarkCheck.skin === 'constructivism' && conDarkCheck.theme === 'dark', `Expected constructivism dark, got ${JSON.stringify(conDarkCheck)}`);
    for (const [k, r] of Object.entries(conDarkCheck.radii)) {
      assert(r === '0px', `Expected 0px border-radius for ${k} in constructivism, got ${r}`);
    }
    const shot4 = path.join(screenshotsDir, '04_editor_constructivism_dark.png');
    await cdp.capturePng(shot4);
    savedScreenshots.push(shot4);

    // 5. Constructivism Light
    await setSkinViaUi({ family: 'constructivism', mode: 'light' });
    const conLightAttrs = await cdp.evalJs<{ skin: string | null; theme: string | null }>(
      `({ skin: document.documentElement.getAttribute('data-skin'), theme: document.documentElement.getAttribute('data-theme') })`,
    );
    assert(conLightAttrs.skin === 'constructivism' && conLightAttrs.theme === 'light', `Expected constructivism light, got ${JSON.stringify(conLightAttrs)}`);
    const shot5 = path.join(screenshotsDir, '05_editor_constructivism_light.png');
    await cdp.capturePng(shot5);
    savedScreenshots.push(shot5);

    // 6. Minimalism Dark
    await setSkinViaUi({ family: 'minimalism', mode: 'dark' });
    const minDarkAttrs = await cdp.evalJs<{ skin: string | null; theme: string | null }>(
      `({ skin: document.documentElement.getAttribute('data-skin'), theme: document.documentElement.getAttribute('data-theme') })`,
    );
    assert(minDarkAttrs.skin === 'minimalism' && minDarkAttrs.theme === 'dark', `Expected minimalism dark, got ${JSON.stringify(minDarkAttrs)}`);
    const shot6 = path.join(screenshotsDir, '06_editor_minimalism_dark.png');
    await cdp.capturePng(shot6);
    savedScreenshots.push(shot6);

    // 7. Minimalism Light
    await setSkinViaUi({ family: 'minimalism', mode: 'light' });
    const minLightAttrs = await cdp.evalJs<{ skin: string | null; theme: string | null }>(
      `({ skin: document.documentElement.getAttribute('data-skin'), theme: document.documentElement.getAttribute('data-theme') })`,
    );
    assert(minLightAttrs.skin === 'minimalism' && minLightAttrs.theme === 'light', `Expected minimalism light, got ${JSON.stringify(minLightAttrs)}`);
    const shot7 = path.join(screenshotsDir, '07_editor_minimalism_light.png');
    await cdp.capturePng(shot7);
    savedScreenshots.push(shot7);

    // 8. SkinPicker Popover Open + English Locale
    await setSkinViaUi({ locale: 'en', keepOpen: true });
    const enCheck = await cdp.evalJs<{
      lang: string;
      popoverOpen: boolean;
      hasFontSizeEn: boolean;
    }>(`(() => ({
      lang: document.documentElement.lang,
      popoverOpen: Boolean(document.querySelector('.zrjd-skin-picker-popover')),
      hasFontSizeEn: Array.from(document.querySelectorAll('.zrjd-slider-row .zrjd-slider-head span')).some(
        (s) => s.textContent?.trim() === 'Font Size'
      ),
    }))()`);
    assert(enCheck.lang === 'en', `Expected document.documentElement.lang === 'en', got ${enCheck.lang}`);
    assert(enCheck.popoverOpen, 'Expected SkinPicker popover to be open');
    assert(enCheck.hasFontSizeEn, 'Expected Inspector label "Font Size" in English locale');
    const shot8 = path.join(screenshotsDir, '08_editor_skinpicker_en.png');
    await cdp.capturePng(shot8);
    savedScreenshots.push(shot8);

    // 9. Prism Dark (FlClash-inspired) + 20px superellipse check
    await setSkinViaUi({ family: 'prism', mode: 'dark', locale: 'zh' });
    const prismDarkCheck = await cdp.evalJs<{
      skin: string | null;
      theme: string | null;
      libraryRadius: string;
    }>(`(() => {
      const lib = document.querySelector('.zrjd-library');
      return {
        skin: document.documentElement.getAttribute('data-skin'),
        theme: document.documentElement.getAttribute('data-theme'),
        libraryRadius: lib ? getComputedStyle(lib).borderRadius : 'missing',
      };
    })()`);
    assert(
      prismDarkCheck.skin === 'prism' && prismDarkCheck.theme === 'dark',
      `Expected prism dark, got ${JSON.stringify(prismDarkCheck)}`,
    );
    assert(
      prismDarkCheck.libraryRadius === '20px',
      `Expected 20px border-radius on .zrjd-library in prism, got ${prismDarkCheck.libraryRadius}`,
    );
    const shot9 = path.join(screenshotsDir, '09_editor_prism_dark.png');
    await cdp.capturePng(shot9);
    savedScreenshots.push(shot9);

    // 10. Prism Light (FlClash-inspired)
    await setSkinViaUi({ family: 'prism', mode: 'light' });
    const prismLightAttrs = await cdp.evalJs<{ skin: string | null; theme: string | null }>(
      `({ skin: document.documentElement.getAttribute('data-skin'), theme: document.documentElement.getAttribute('data-theme') })`,
    );
    assert(
      prismLightAttrs.skin === 'prism' && prismLightAttrs.theme === 'light',
      `Expected prism light, got ${JSON.stringify(prismLightAttrs)}`,
    );
    const shot10 = path.join(screenshotsDir, '10_editor_prism_light.png');
    await cdp.capturePng(shot10);
    savedScreenshots.push(shot10);

    // Close Electron cleanly via IPC window control
    await cdp.evalJs(`window.zrjdApi.windowControl('close')`).catch(() => {});
    cdp.close();
    cdp = null;

    const exitCode = await Promise.race([
      exitPromise,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 8_000)),
    ]);
    if (exitCode !== 0) {
      await killProcessTree(electronPid);
      throw new Error(`Electron did not exit cleanly with code 0 (got ${exitCode}). stderr:\n${stderr}`);
    }

    await new Promise((r) => setTimeout(r, 400));
    if (electronPid > 0) {
      assert(!(await isPidRunning(electronPid)), `Electron root PID ${electronPid} still alive`);
      const leftovers = await listChildPidsWindows(electronPid);
      assert(leftovers.length === 0, `Orphan child processes left behind: ${leftovers.join(', ')}`);
    }

    console.log(`PASS: All ${savedScreenshots.length} screenshots captured and verified with 0 orphan processes.`);
    for (const s of savedScreenshots) {
      console.log(`  SCREENSHOT: ${s}`);
    }
  } finally {
    if (cdp) {
      cdp.close();
    }
    if (electronPid > 0 && (await isPidRunning(electronPid))) {
      await killProcessTree(electronPid);
    }
  }
}

main().catch((err) => {
  console.error('verify-block1-ui FAILED:', err);
  process.exit(1);
});
