import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { findElectronBinary, findElectronMainEntry } from '../src/server/HeadlessExportRunner';
import { assert, REPO_ROOT, runProcess } from './test-helpers';

export interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export async function getFreePort(): Promise<number> {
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
      srv.close((err) => (err ? reject(err) : resolve(p)));
    });
  });
}

export function httpGetJson<T>(url: string): Promise<T> {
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

export async function waitForPageWsUrl(port: number, timeoutMs = 25_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await httpGetJson<CdpTarget[]>(`http://127.0.0.1:${port}/json/list`);
      const page = targets.find(
        (t) =>
          t.type === 'page' &&
          Boolean(t.webSocketDebuggerUrl) &&
          Boolean(t.url) &&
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
  throw new Error(`Timed out waiting for Electron CDP page target on port ${port} within ${timeoutMs}ms`);
}

export async function listChildPidsWindows(parentPid: number): Promise<number[]> {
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

export async function isPidRunning(pid: number): Promise<boolean> {
  if (pid <= 0) return false;
  if (process.platform === 'win32') {
    const res = await runProcess('tasklist', ['/FI', `PID eq ${pid}`, '/NH']).catch(() => ({
      stdout: '',
      stderr: '',
      exitCode: 1,
    }));
    return res.stdout.includes(String(pid));
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function killProcessTree(pid: number): Promise<void> {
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

export async function assertProcessCleanExit(pid: number, label: string, settleMs = 400): Promise<void> {
  if (settleMs > 0) {
    await new Promise((r) => setTimeout(r, settleMs));
  }
  if (pid <= 0) return;
  assert(!(await isPidRunning(pid)), `${label}: Electron root PID ${pid} still alive`);
  const leftovers = await listChildPidsWindows(pid);
  assert(leftovers.length === 0, `${label}: Orphan child processes left behind: ${leftovers.join(', ')}`);
}

export interface CdpConnectOptions {
  enablePage?: boolean;
  enableRuntime?: boolean;
  logExceptions?: boolean;
}

export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
  private eventListeners = new Map<string, Array<() => void>>();
  public readonly uncaughtExceptions: string[] = [];
  private readonly logExceptions: boolean;

  private constructor(ws: WebSocket, logExceptions: boolean) {
    this.ws = ws;
    this.logExceptions = logExceptions;
    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      const msg = JSON.parse(raw) as {
        id?: number;
        method?: string;
        params?: { exceptionDetails?: { text?: string; exception?: { description?: string } } };
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (msg.method === 'Runtime.exceptionThrown') {
        const det = msg.params?.exceptionDetails;
        const text = det?.exception?.description ?? det?.text ?? 'Uncaught renderer exception';
        this.uncaughtExceptions.push(text);
        if (this.logExceptions) {
          console.error('  [CDP Page Exception]', JSON.stringify(msg.params));
        }
      }
      if (typeof msg.method === 'string') {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners && listeners.length > 0) {
          this.eventListeners.delete(msg.method);
          for (const cb of listeners) cb();
        }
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

  static async connect(wsUrl: string, opts?: CdpConnectOptions): Promise<CdpClient> {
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
    const client = new CdpClient(ws, opts?.logExceptions ?? false);
    if (opts?.enablePage !== false) {
      await client.send('Page.enable');
    }
    if (opts?.enableRuntime !== false) {
      await client.send('Runtime.enable');
    }
    return client;
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP call timed out after ${timeoutMs}ms: ${method}`));
        }
      }, timeoutMs);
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

  waitForEvent(method: string, timeoutMs = 15_000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const cur = this.eventListeners.get(method) ?? [];
        this.eventListeners.set(
          method,
          cur.filter((fn) => fn !== onEvent),
        );
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const onEvent = () => {
        clearTimeout(timer);
        resolve();
      };
      const arr = this.eventListeners.get(method) ?? [];
      arr.push(onEvent);
      this.eventListeners.set(method, arr);
    });
  }

  async evalJs<T = unknown>(expression: string, timeoutMs = 20_000): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs,
    );
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'unknown'}`,
      );
    }
    return res.result?.value as T;
  }

  async waitFor<T = unknown>(
    fnExpr: string,
    desc: string,
    timeoutMs = 20_000,
    pollMs = 150,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.evalJs<T>(fnExpr);
        if (val) return val;
      } catch {
        // Ignore transient execution context errors during page navigation/reload
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error(`Timed out waiting for: ${desc}`);
  }

  async setViewport(width: number, height: number, settleMs = 180): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }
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

  async capturePng(
    outPath: string,
    opts?: { settleFrames?: number; minBytes?: number; fromSurface?: boolean },
  ): Promise<void> {
    await this.settleFrames(opts?.settleFrames ?? 4);
    const params: Record<string, unknown> = { format: 'png' };
    if (opts?.fromSurface) {
      params.fromSurface = true;
    }
    const { data } = await this.send<{ data: string }>('Page.captureScreenshot', params);
    const buf = Buffer.from(data, 'base64');
    const minBytes = opts?.minBytes ?? 10_000;
    assert(buf.length > minBytes, `Screenshot ${outPath} unexpectedly small (${buf.length} bytes)`);
    assert(
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
      `Screenshot ${outPath} does not have PNG header`,
    );
    await writeFile(outPath, buf);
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

export interface ElectronCdpLaunchOptions {
  dataDir?: string;
  cacheDir?: string;
  userDataDir?: string;
  env?: NodeJS.ProcessEnv;
  extraArgs?: readonly string[];
  viewport?: { width: number; height: number } | false;
  timeoutMs?: number;
  logExceptions?: boolean;
  electronBin?: string;
  mainEntry?: string;
}

export interface ElectronCdpCloseOptions {
  method?: 'ipc' | 'browser' | 'kill';
  timeoutMs?: number;
  settleSave?: boolean;
  requireZeroExit?: boolean;
  verifyNoOrphans?: boolean;
  label?: string;
}

export class ElectronCdpSession {
  public readonly child: ChildProcess;
  public readonly pid: number;
  public readonly port: number;
  public readonly cdp: CdpClient;
  private readonly exitPromise: Promise<number>;
  private readonly getStdoutFn: () => string;
  private readonly getStderrFn: () => string;
  private closed = false;

  private constructor(
    child: ChildProcess,
    port: number,
    cdp: CdpClient,
    exitPromise: Promise<number>,
    getStdout: () => string,
    getStderr: () => string,
  ) {
    this.child = child;
    this.pid = child.pid ?? 0;
    this.port = port;
    this.cdp = cdp;
    this.exitPromise = exitPromise;
    this.getStdoutFn = getStdout;
    this.getStderrFn = getStderr;
  }

  get stdout(): string {
    return this.getStdoutFn();
  }

  get stderr(): string {
    return this.getStderrFn();
  }

  static async launch(opts: ElectronCdpLaunchOptions = {}): Promise<ElectronCdpSession> {
    const electronBin = opts.electronBin ?? findElectronBinary(REPO_ROOT);
    const mainEntry = opts.mainEntry ?? findElectronMainEntry(REPO_ROOT);
    assert(existsSync(electronBin), `Electron binary missing: ${electronBin}`);
    assert(existsSync(mainEntry), `Electron main entry missing: ${mainEntry}`);

    const port = await getFreePort();
    const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
    if (opts.dataDir) env.ZRJD2_DATA_DIR = opts.dataDir;
    if (opts.cacheDir) env.ZRJD2_CACHE_DIR = opts.cacheDir;
    if (!opts.env || !('ELECTRON_RUN_AS_NODE' in opts.env)) {
      delete env.ELECTRON_RUN_AS_NODE;
    }
    if (!opts.env || !('ZRJD_SMOKE' in opts.env)) {
      delete env.ZRJD_SMOKE;
    }

    const args = [mainEntry];
    if (opts.userDataDir) {
      args.push(`--user-data-dir=${opts.userDataDir}`);
    }
    args.push(`--remote-debugging-port=${port}`, '--remote-allow-origins=*');
    if (opts.extraArgs) {
      args.push(...opts.extraArgs);
    }

    const child = spawn(electronBin, args, {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pid = child.pid ?? 0;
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
    try {
      const wsUrl = await waitForPageWsUrl(port, opts.timeoutMs ?? 25_000);
      cdp = await CdpClient.connect(wsUrl, { logExceptions: opts.logExceptions });
      if (opts.viewport !== false) {
        const vp = opts.viewport ?? { width: 1440, height: 900 };
        await cdp.setViewport(vp.width, vp.height, 0);
      }
      return new ElectronCdpSession(
        child,
        port,
        cdp,
        exitPromise,
        () => stdout,
        () => stderr,
      );
    } catch (err) {
      cdp?.close();
      await killProcessTree(pid);
      throw err;
    }
  }

  evalJs<T = unknown>(expression: string, timeoutMs = 20_000): Promise<T> {
    return this.cdp.evalJs<T>(expression, timeoutMs);
  }

  waitFor<T = unknown>(fnExpr: string, desc: string, timeoutMs = 20_000, pollMs = 150): Promise<T> {
    return this.cdp.waitFor<T>(fnExpr, desc, timeoutMs, pollMs);
  }

  setViewport(width: number, height: number, settleMs = 180): Promise<void> {
    return this.cdp.setViewport(width, height, settleMs);
  }

  capturePng(
    outPath: string,
    opts?: { settleFrames?: number; minBytes?: number; fromSurface?: boolean },
  ): Promise<void> {
    return this.cdp.capturePng(outPath, opts);
  }

  async close(opts: ElectronCdpCloseOptions = {}): Promise<number> {
    if (this.closed) return 0;
    this.closed = true;

    const method = opts.method ?? 'ipc';
    const timeoutMs = opts.timeoutMs ?? 10_000;
    const label = opts.label ?? 'ElectronCdpSession';
    const requireZeroExit = opts.requireZeroExit ?? true;
    const verifyNoOrphans = opts.verifyNoOrphans ?? true;

    try {
      if (method === 'ipc') {
        if (opts.settleSave) {
          await this.cdp
            .waitFor(`!document.querySelector('[data-save-state="saving"]')`, 'Final save settled', 8_000)
            .catch(() => {});
          await new Promise((r) => setTimeout(r, 250));
        }
        await this.cdp.evalJs(`window.zrjdApi.windowControl('close')`).catch(() => {});
      } else if (method === 'browser') {
        await this.cdp.send('Browser.close').catch(() => {});
      } else {
        this.cdp.close();
        await killProcessTree(this.pid);
        return await Promise.race([
          this.exitPromise,
          new Promise<number>((resolve) => setTimeout(() => resolve(-1), 3_000)),
        ]);
      }

      const closeRace = await Promise.race([
        this.exitPromise.then((code) => ({ kind: 'exit' as const, code })),
        new Promise<{ kind: 'timeout' }>((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)),
      ]);

      if (closeRace.kind === 'timeout') {
        let dialogTitle: string | null = null;
        if (method === 'ipc') {
          dialogTitle = await this.cdp
            .evalJs<string | null>(`document.querySelector('[role="dialog"]')?.getAttribute('aria-label') ?? null`)
            .catch(() => null);
        }
        this.cdp.close();
        await killProcessTree(this.pid);
        await Promise.race([
          this.exitPromise,
          new Promise<number>((resolve) => setTimeout(() => resolve(-1), 3_000)),
        ]);
        if (requireZeroExit) {
          const dlgInfo = dialogTitle ? `; activeDialog=${dialogTitle}` : '';
          throw new Error(`${label}: Electron did not exit within ${timeoutMs}ms (got -1${dlgInfo}). stderr:\n${this.stderr}`);
        }
        return -1;
      }

      this.cdp.close();
      if (requireZeroExit && closeRace.code !== 0) {
        await killProcessTree(this.pid);
        throw new Error(`${label}: Electron did not exit cleanly with code 0 (got ${closeRace.code}). stderr:\n${this.stderr}`);
      }

      if (verifyNoOrphans) {
        await assertProcessCleanExit(this.pid, label, 400);
      }
      return closeRace.code;
    } finally {
      this.cdp.close();
      if (this.pid > 0 && (await isPidRunning(this.pid))) {
        await killProcessTree(this.pid);
      }
    }
  }
}
