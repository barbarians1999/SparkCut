import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { findElectronBinary, findElectronMainEntry } from '../src/server/HeadlessExportRunner';
import { assert, cleanDir, REPO_ROOT, runProcess, TEST_DATA_ROOT } from './test-helpers';

interface SmokeTelemetry {
  ok: boolean;
  appVersion?: string;
  platform?: string;
  backend?: string;
  fallbackReason?: string | null;
  frame0Ms?: number;
  frame15Ms?: number;
  nonBlackLumaSum?: number;
  scrubDiffSamples?: number;
  width?: number;
  height?: number;
  error?: string;
}

async function listChildPidsWindows(parentPid: number): Promise<number[]> {
  if (process.platform !== 'win32' || parentPid <= 0) return [];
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

async function assertProcessCleanExit(pid: number, label: string): Promise<void> {
  await new Promise((r) => setTimeout(r, 400));
  if (pid <= 0) return;
  assert(!(await isPidRunning(pid)), `${label}: Electron root PID ${pid} still alive`);
  const leftovers = await listChildPidsWindows(pid);
  assert(leftovers.length === 0, `${label}: Orphan child processes left behind: ${leftovers.join(', ')}`);
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to get free port')));
        return;
      }
      const p = addr.port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitForPageWsUrl(port: number, timeoutMs = 25_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = (await res.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
        const target = list.find(
          (t) => t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url ?? '').startsWith('devtools://'),
        );
        if (target?.webSocketDebuggerUrl) return target.webSocketDebuggerUrl;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`CDP target did not appear on port ${port}`);
}

class SimpleCdp {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? 'CDP error'));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdp> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP connect timeout')), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(t);
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(t);
        reject(new Error(`CDP WebSocket error: ${String(err)}`));
      });
    });
    return new SimpleCdp(ws);
  }

  async send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params: params ?? {} });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 30_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(payload);
    });
  }

  async evalJs<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `CDP JS exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'unknown'}`,
      );
    }
    return res.result?.value as T;
  }

  async waitFor(predicateJs: string, label: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evalJs<boolean>(predicateJs).catch(() => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function runFastWebglSmoke(electronBin: string, mainEntry: string): Promise<void> {
  console.log('=== [1/2] Running fast ZRJD_SMOKE=1 WebGL2 render & scrub check ===');
  const smokeDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'desktop_smoke_data'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ZRJD_SMOKE: '1',
    ZRJD2_DATA_DIR: smokeDataDir,
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const result = await new Promise<{ exitCode: number; stdout: string; stderr: string; pid: number }>(
    (resolve, reject) => {
      const child = spawn(electronBin, [mainEntry], {
        cwd: REPO_ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
      });
      child.stderr?.on('data', (c: Buffer) => {
        stderr += c.toString('utf8');
      });
      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        reject(new Error(`Desktop smoke timed out after 45s.\nstdout: ${stdout}\nstderr: ${stderr}`));
      }, 45_000);
      timer.unref?.();

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout, stderr, pid: child.pid ?? 0 });
      });
    },
  );

  assert(
    result.exitCode === 0,
    `Electron smoke exited with code ${result.exitCode}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  );

  const match = /ZRJD_SMOKE_RESULT:\s*(\{.*\})/.exec(result.stdout);
  assert(match !== null, `Missing ZRJD_SMOKE_RESULT in stdout:\n${result.stdout}`);
  const telemetry = JSON.parse(match[1]!) as SmokeTelemetry;
  assert(telemetry.ok === true, `Smoke telemetry reported ok=false: ${telemetry.error ?? 'unknown'}`);
  assert(telemetry.backend === 'webgl2', `Expected backend=webgl2, got ${telemetry.backend}`);
  assert((telemetry.nonBlackLumaSum ?? 0) > 0, `Expected nonBlackLumaSum > 0, got ${telemetry.nonBlackLumaSum}`);
  assert((telemetry.scrubDiffSamples ?? 0) > 0, `Expected scrubDiffSamples > 0, got ${telemetry.scrubDiffSamples}`);

  await assertProcessCleanExit(result.pid, 'Smoke1');
  console.log(`PASS [1/2]: WebGL2 smoke verified (frame0=${telemetry.frame0Ms}ms, diffSamples=${telemetry.scrubDiffSamples}).`);
}

async function launchInteractiveElectron(
  electronBin: string,
  mainEntry: string,
  dataDir: string,
  cacheDir: string,
  userDataDir: string,
): Promise<{
  child: ReturnType<typeof spawn>;
  cdp: SimpleCdp;
  pid: number;
  closeAndVerify: (label: string) => Promise<void>;
}> {
  const cdpPort = await getFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ZRJD2_DATA_DIR: dataDir,
    ZRJD2_CACHE_DIR: cacheDir,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ZRJD_SMOKE;

  const child = spawn(
    electronBin,
    [
      mainEntry,
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${cdpPort}`,
      '--remote-allow-origins=*',
    ],
    { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const pid = child.pid ?? 0;
  const exitPromise = new Promise<number>((resolve) => {
    child.on('close', (code) => resolve(code ?? 1));
  });

  const wsUrl = await waitForPageWsUrl(cdpPort, 25_000);
  const cdp = await SimpleCdp.connect(wsUrl);

  const closeAndVerify = async (label: string) => {
    try {
      await cdp.send('Browser.close');
    } catch {
      // ignore
    }
    cdp.close();
    const code = await Promise.race([
      exitPromise,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 6000)),
    ]);
    if (code === -1) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      await exitPromise;
    }
    await assertProcessCleanExit(pid, label);
  };

  return { child, cdp, pid, closeAndVerify };
}

async function runIsolatedPersistenceSmoke(electronBin: string, mainEntry: string): Promise<void> {
  console.log('=== [2/2] Running isolated create/edit/frame-capture/export & restart persistence smoke ===');
  const root = await cleanDir(path.join(TEST_DATA_ROOT, 'desktop_smoke_persist'));
  const dataDir = await cleanDir(path.join(root, 'data'));
  const cacheDir = await cleanDir(path.join(root, 'cache'));
  const userDataDir = await cleanDir(path.join(root, 'electron_userdata'));
  const framesDir = await cleanDir(path.join(root, 'preview_frames'));
  const exportMp4 = path.join(root, 'smoke_export.mp4');

  // Session 1: Create project, edit clip, verify GlassOverlayHost in liquid-glass, capture frames, export MP4, change skin & proxy
  const s1 = await launchInteractiveElectron(electronBin, mainEntry, dataDir, cacheDir, userDataDir);
  let createdProjectId = '';
  try {
    await s1.cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-dashboard'))`,
      'Session 1 Dashboard loaded',
    );
    const initialSkin = await s1.cdp.evalJs<string>(`document.documentElement.getAttribute('data-skin')`);
    assert(initialSkin === 'liquid-glass', `Expected fresh default skin 'liquid-glass', got ${initialSkin}`);

    // Create project via UI modal
    await s1.cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('.zrjd-dashboard button')].find((b) =>
        (b.textContent || '').includes('新建作品') || (b.textContent || '').includes('New Project')
      );
      if (!btn) throw new Error('New Project button missing');
      btn.click();
    })()`);
    await s1.cdp.waitFor(`Boolean(document.querySelector('.zrjd-modal input[type="text"]'))`, 'Create modal visible');
    await s1.cdp.evalJs(`(() => {
      const input = document.querySelector('.zrjd-modal input[type="text"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Smoke Persist Project');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const submit = document.querySelector('.zrjd-modal .zrjd-modal-footer .zrjd-btn-primary');
      if (!submit) throw new Error('Create submit button missing');
      submit.click();
    })()`);

    await s1.cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-workspace') && document.querySelector('.zrjd-inspector'))`,
      'Session 1 Editor Workspace loaded',
    );

    // Resolve active project ID and add a text clip so GlassOverlayHost enhances Inspector controls too
    const projects = await s1.cdp.evalJs<Array<{ id: string; name: string }>>(
      `window.zrjdApi.listProjects(false)`,
    );
    const created = projects.find((p) => p.name === 'Smoke Persist Project');
    assert(Boolean(created?.id), `Created project missing from listProjects: ${JSON.stringify(projects)}`);
    createdProjectId = created!.id;

    await s1.cdp.evalJs(`window.zrjdApi.executeTool('edit_item', {
      projectId: ${JSON.stringify(createdProjectId)},
      autoCommit: true,
      adds: [{ type: 'text', track: 'V1', startFrame: 0, durationInFrames: 60, text: 'Smoke Restart Persistence' }]
    })`);

    await s1.cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-clip'))`,
      'Added clip rendered on timeline',
    );
    await s1.cdp.evalJs(`(() => {
      const c = document.querySelector('.zrjd-clip');
      if (!c) throw new Error('Clip missing');
      c.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 200));

    // Verify WebGL2 liquid-glass overlay is disabled and frosted-glass pure-text rail fits cleanly
    await s1.cdp.waitFor(
      `(() => {
        const hasGl = Boolean(document.querySelector('[data-cc-gl]') || document.querySelector('canvas[data-gl-for]'));
        const rail = document.querySelector('.zrjd-library-rail');
        const railBtns = [...document.querySelectorAll('.zrjd-rail-btn')];
        const inspTabs = document.querySelector('.zrjd-insp-tabs');
        const noSvgInRail = railBtns.every((b) => !b.querySelector('svg'));
        const fits = Boolean(rail && rail.scrollWidth <= rail.clientWidth + 1);
        return !hasGl && railBtns.length === 7 && noSvgInRail && fits && Boolean(inspTabs);
      })()`,
      'Frosted-glass pure-text library rail & inspector tabs verified without WebGL2 overlay',
    );

    // Silent frame capture via zrjdApi.exportPreviewFrames
    const frameRes = await s1.cdp.evalJs<{ ok?: boolean; files?: Array<{ path: string; bytes: number }> }>(
      `window.zrjdApi.exportPreviewFrames({
        projectId: ${JSON.stringify(createdProjectId)},
        timelineId: 'main',
        frameIndices: [15, 30],
        outputDir: ${JSON.stringify(framesDir)}
      })`,
    );
    assert(
      frameRes?.ok === true &&
        Array.isArray(frameRes.files) &&
        frameRes.files.length >= 2 &&
        existsSync(frameRes.files[0]!.path) &&
        frameRes.files[0]!.bytes > 1000,
      `Silent preview frame capture failed: ${JSON.stringify(frameRes)}`,
    );

    // Export MP4 via zrjdApi.submitExport (confirming user action in UI context)
    const expRes = await s1.cdp.evalJs<{ ok?: boolean; outputPath?: string }>(
      `window.zrjdApi.submitExport({
        projectId: ${JSON.stringify(createdProjectId)},
        timelineId: 'main',
        format: 'video',
        codec: 'h264',
        hw: 'auto',
        outputPath: ${JSON.stringify(exportMp4)}
      })`,
    );
    assert(expRes?.ok === true && existsSync(exportMp4), `Smoke export MP4 failed: ${JSON.stringify(expRes)}`);

    // Switch skin to 'studio' (light mode) via SkinPicker UI (separated ticks so React state updates)
    await s1.cdp.evalJs(`document.querySelector('.zrjd-skin-picker-trigger').click()`);
    await s1.cdp.waitFor(`Boolean(document.querySelector('[data-skin-choice="studio"]'))`, 'SkinPicker popover opened');
    await s1.cdp.evalJs(`document.querySelector('[data-skin-choice="studio"]').click()`);
    await s1.cdp.waitFor(
      `document.documentElement.getAttribute('data-skin') === 'studio' && document.querySelector('[data-skin-choice="studio"]')?.classList.contains('is-active')`,
      'Switched skin family to studio',
    );
    await new Promise((r) => setTimeout(r, 100));
    await s1.cdp.evalJs(`(() => {
      const lightBtn = [...document.querySelectorAll('.zrjd-skin-picker-mode-btn')].find((b) =>
        (b.textContent || '').includes('浅色') || (b.textContent || '').includes('Light')
      );
      if (!lightBtn) throw new Error('Light mode button missing');
      lightBtn.click();
      document.querySelector('.zrjd-skin-picker-backdrop')?.click();
    })()`);
    await s1.cdp.waitFor(
      `document.documentElement.getAttribute('data-skin') === 'studio' && document.documentElement.getAttribute('data-theme') === 'light'`,
      'Switched skin to studio/light',
    );

    // Toggle proxy setting via SettingsModal UI (Proxy & Cache tab -> Original Quality + 540p)
    await s1.cdp.evalJs(`document.querySelector('button[aria-label="设置"], button[aria-label="Settings"]').click()`);
    await s1.cdp.waitFor(`Boolean(document.querySelector('.zrjd-modal-lg'))`, 'SettingsModal opened');
    await s1.cdp.evalJs(`(() => {
      const tabBtn = [...document.querySelectorAll('.zrjd-modal-lg .zrjd-chip')].find((b) =>
        (b.textContent || '').includes('流畅代理') || (b.textContent || '').includes('Proxy')
      );
      if (!tabBtn) throw new Error('Proxy & Cache tab missing');
      tabBtn.click();
    })()`);
    await s1.cdp.waitFor(
      `document.querySelectorAll('.zrjd-modal-lg button.zrjd-pill-select').length >= 2`,
      'Proxy selects visible in SettingsModal',
    );
    await s1.cdp.evalJs(`(() => {
      const selects = [...document.querySelectorAll('.zrjd-modal-lg button.zrjd-pill-select')];
      selects[0].click();
    })()`);
    await s1.cdp.waitFor(
      `Boolean(document.querySelector('[role="listbox"] [role="option"][data-value="original"]'))`,
      'Proxy quality option list opened',
    );
    await s1.cdp.evalJs(`document.querySelector('[role="listbox"] [role="option"][data-value="original"]').click()`);
    await s1.cdp.waitFor(
      `document.querySelectorAll('.zrjd-modal-lg button.zrjd-pill-select')[0]?.getAttribute('data-value') === 'original'`,
      'Proxy previewQualityMode switched to original',
    );
    await new Promise((r) => setTimeout(r, 120));
    await s1.cdp.evalJs(`(() => {
      const selects = [...document.querySelectorAll('.zrjd-modal-lg button.zrjd-pill-select')];
      selects[1].click();
    })()`);
    await s1.cdp.waitFor(
      `Boolean(document.querySelector('[role="listbox"] [role="option"][data-value="540p"]'))`,
      'Proxy resolution option list opened',
    );
    await s1.cdp.evalJs(`(() => {
      document.querySelector('[role="listbox"] [role="option"][data-value="540p"]').click();
    })()`);
    await s1.cdp.waitFor(
      `document.querySelectorAll('.zrjd-modal-lg button.zrjd-pill-select')[1]?.getAttribute('data-value') === '540p'`,
      'Proxy resolution switched to 540p',
    );
    await s1.cdp.evalJs(`document.querySelector('.zrjd-modal-lg button[aria-label="关闭"], .zrjd-modal-lg button[aria-label="Close"]')?.click()`);

    const settingsDiskPath = path.join(dataDir, 'app-settings.json');
    let savedCfg: Record<string, unknown> = {};
    const saveDeadline = Date.now() + 5_000;
    while (Date.now() < saveDeadline) {
      if (existsSync(settingsDiskPath)) {
        try {
          const parsed = JSON.parse(await readFile(settingsDiskPath, 'utf8')) as Record<string, unknown>;
          savedCfg = parsed;
          if (
            parsed.skinFamily === 'studio' &&
            parsed.skinModePref === 'light' &&
            parsed.previewQualityMode === 'original' &&
            parsed.proxyResolution === '540p'
          ) {
            break;
          }
        } catch {
          // retry if mid-write
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(existsSync(settingsDiskPath), `app-settings.json missing at ${settingsDiskPath}`);
    assert(
      savedCfg.skinFamily === 'studio' &&
        savedCfg.skinModePref === 'light' &&
        savedCfg.previewQualityMode === 'original' &&
        savedCfg.proxyResolution === '540p',
      `Unexpected persisted app-settings.json before restart: ${JSON.stringify(savedCfg)}`,
    );
  } finally {
    await s1.closeAndVerify('Smoke2-Session1');
  }

  // Session 2: Restart Electron in same isolated data/cache/userdata dirs and verify persistence
  const s2 = await launchInteractiveElectron(electronBin, mainEntry, dataDir, cacheDir, userDataDir);
  try {
    await s2.cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-dashboard') && document.querySelector('.zrjd-project-card'))`,
      'Session 2 Dashboard loaded with persisted project',
    );

    const persistedAttrs = await s2.cdp.evalJs<{ skin: string | null; theme: string | null }>(
      `({ skin: document.documentElement.getAttribute('data-skin'), theme: document.documentElement.getAttribute('data-theme') })`,
    );
    assert(
      persistedAttrs.skin === 'studio' && persistedAttrs.theme === 'light',
      `Skin/theme did not persist across restart: ${JSON.stringify(persistedAttrs)}`,
    );

    const appSettingsAfter = await s2.cdp.evalJs<Record<string, unknown>>(`window.zrjdApi.getAppSettings()`);
    assert(
      appSettingsAfter.skinFamily === 'studio' &&
        appSettingsAfter.skinModePref === 'light' &&
        appSettingsAfter.previewQualityMode === 'original' &&
        appSettingsAfter.proxyResolution === '540p',
      `Proxy/skin settings lost after restart: ${JSON.stringify(appSettingsAfter)}`,
    );

    const projectsAfter = await s2.cdp.evalJs<Array<{ id: string; name: string }>>(
      `window.zrjdApi.listProjects(false)`,
    );
    assert(
      projectsAfter.some((p) => p.id === createdProjectId && p.name === 'Smoke Persist Project'),
      `Created project missing after restart: ${JSON.stringify(projectsAfter)}`,
    );
  } finally {
    await s2.closeAndVerify('Smoke2-Session2');
  }

  console.log('PASS [2/2]: Isolated create, edit, frame-capture, export, studio skin & proxy persistence verified across restart.');
}

async function main(): Promise<void> {
  const electronBin = findElectronBinary(REPO_ROOT);
  const mainEntry = findElectronMainEntry(REPO_ROOT);
  assert(existsSync(electronBin), `Electron binary missing: ${electronBin}`);
  assert(existsSync(mainEntry), `Electron main entry missing: ${mainEntry}`);

  await runFastWebglSmoke(electronBin, mainEntry);
  await runIsolatedPersistenceSmoke(electronBin, mainEntry);

  console.log('PASS: ALL Desktop Smoke checks verified (WebGL2 render, frosted-glass UI, isolated workflow, restart persistence, 0 orphan processes).');
}

main().catch((err) => {
  console.error('verify-desktop-smoke FAILED:', err);
  process.exit(1);
});
