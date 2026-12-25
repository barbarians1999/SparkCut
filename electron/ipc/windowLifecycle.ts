import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, nativeImage, Tray } from 'electron';
import { aiWorkerSupervisor } from '../../src/ai/workerSupervisor';
import { disposeAudioMixPlannerProcs } from '../../src/media/AudioMixPlanner';
import { disposeFilmstripService } from '../../src/media/FilmstripService';
import { listActiveAsrJobs, cancelAsrJob } from '../../src/media/LocalAsrService';
import { disposeWaveformService } from '../../src/media/WaveformService';
import type { MainIpcContext } from './types';

export function appendMainDiagnosticLog(dataDir: string, event: string, detail?: string): void {
  try {
    const logsDir = path.join(dataDir, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const line = `[${new Date().toISOString()}] pid=${process.pid} ${event}${detail ? ` | ${detail}` : ''}\n`;
    appendFileSync(path.join(logsDir, 'desktop-main.log'), line, 'utf8');
  } catch {
    // best-effort logging only
  }
}

export interface WindowLifecycleDeps {
  getContext: () => MainIpcContext;
  setMainWindow: (win: BrowserWindow | null) => void;
  disposeRuntimeResources: () => Promise<void>;
  flushSettingsWrites: () => Promise<void>;
}

export interface WindowLifecycleController {
  hasActiveExportJob: () => boolean;
  showMainWindow: () => void;
  refreshTrayMenu: () => void;
  cleanupResources: () => Promise<void>;
  registerWindowIpc: () => void;
  createMainWindow: (startUrl: string) => Promise<BrowserWindow>;
  registerAppLifecycle: () => void;
}

export function createWindowLifecycleController(
  deps: WindowLifecycleDeps,
): WindowLifecycleController {
  let tray: Tray | null = null;
  let cleaningUp = false;
  let cleanupFinished = false;
  let cleanupPromise: Promise<void> | null = null;
  let appQuitting = false;
  let forceAllowClose = false;
  let quitRequestedFromTray = false;
  let rendererHasPendingSave = false;
  let activeClosePromptId: string | null = null;
  let pendingCloseResolve:
    | ((resp: { action: 'cancel' | 'hide' | 'quit'; remember?: boolean }) => void)
    | null = null;
  let activeCloseAckId: string | null = null;
  let pendingCloseAckResolve: (() => void) | null = null;
  let smokeResolved = false;
  let smokeTimer: ReturnType<typeof setTimeout> | null = null;

  const resolveAppIconPath = (): string => {
    const { dirs } = deps.getContext();
    const iconCandidates =
      process.platform === 'win32'
        ? [
            path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.ico'),
            path.join(dirs.publicDir, 'sparkcut-icon.png'),
          ]
        : process.platform === 'darwin'
          ? [
              path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.icns'),
              path.join(dirs.publicDir, 'sparkcut-icon.png'),
            ]
          : [
              path.join(dirs.publicDir, 'sparkcut-icon.png'),
              path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.png'),
              path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.ico'),
            ];
    return iconCandidates.find((p) => existsSync(p)) ?? '';
  };

  const hasActiveExportJob = (): boolean =>
    deps.getContext().sessionEngine.exportRunner.getActiveExportJobs().length > 0;

  const showMainWindow = (): void => {
    const mainWindow = deps.getContext().getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  };

  const requestRealQuitFromTray = (): void => {
    const mainWindow = deps.getContext().getMainWindow();
    if (rendererHasPendingSave || hasActiveExportJob()) {
      quitRequestedFromTray = true;
      showMainWindow();
      mainWindow?.close();
      return;
    }
    appQuitting = true;
    forceAllowClose = true;
    app.quit();
  };

  const buildTrayMenu = () => {
    const isEn = deps.getContext().getAppSettings().locale === 'en';
    return Menu.buildFromTemplate([
      {
        label: isEn ? 'Show SparkCut' : '显示星火剪',
        click: () => showMainWindow(),
      },
      { type: 'separator' },
      {
        label: isEn ? 'Quit SparkCut' : '彻底退出',
        click: () => requestRealQuitFromTray(),
      },
    ]);
  };

  const refreshTrayMenu = (): void => {
    if (tray && !tray.isDestroyed()) {
      const appSettings = deps.getContext().getAppSettings();
      tray.setToolTip(appSettings.locale === 'en' ? 'SparkCut' : '星火剪');
      tray.setContextMenu(buildTrayMenu());
    }
  };

  const ensureTray = (): void => {
    const { dirs, getAppSettings } = deps.getContext();
    const tooltip = getAppSettings().locale === 'en' ? 'SparkCut' : '星火剪';
    if (tray && !tray.isDestroyed()) {
      tray.setToolTip(tooltip);
      tray.setContextMenu(buildTrayMenu());
      return;
    }
    const trayCandidates =
      process.platform === 'darwin'
        ? [
            path.join(dirs.publicDir, 'sparkcut-icon.png'),
            path.join(dirs.assetsDir, 'branding', 'sparkcut-icon.png'),
            resolveAppIconPath(),
          ]
        : [resolveAppIconPath()];
    const iconFile = trayCandidates.find((p) => p && existsSync(p)) ?? '';
    let img = iconFile ? nativeImage.createFromPath(iconFile) : nativeImage.createEmpty();
    if (!img.isEmpty() && process.platform !== 'win32') {
      img = img.resize({ width: 18, height: 18 });
    }
    tray = new Tray(img);
    tray.setToolTip(tooltip);
    tray.setContextMenu(buildTrayMenu());
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
  };

  const hideMainWindowToTray = (): void => {
    const mainWindow = deps.getContext().getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    ensureTray();
    mainWindow.webContents.send('zrjd:window-hidden');
    mainWindow.hide();
  };

  const cleanupResources = async (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleaningUp = true;
    appQuitting = true;
    cleanupPromise = (async () => {
      if (pendingCloseAckResolve) {
        const resolveAck = pendingCloseAckResolve;
        pendingCloseAckResolve = null;
        activeCloseAckId = null;
        resolveAck();
      }
      if (pendingCloseResolve) {
        const resolve = pendingCloseResolve;
        pendingCloseResolve = null;
        activeClosePromptId = null;
        resolve({ action: 'quit' });
      }
      if (tray) {
        try {
          tray.destroy();
        } catch {
          // ignore
        }
        tray = null;
      }
      for (const id of listActiveAsrJobs()) {
        cancelAsrJob(id);
      }
      const ctx = deps.getContext();
      for (const ctrl of ctx.activeMediaAbortControllers) {
        try {
          ctrl.abort();
        } catch {
          // ignore
        }
      }
      ctx.activeMediaAbortControllers.clear();
      await aiWorkerSupervisor.disposeAll().catch(() => {});
      disposeFilmstripService();
      disposeWaveformService();
      disposeAudioMixPlannerProcs();
      await ctx.sessionEngine.dispose().catch(() => {});
      await deps.disposeRuntimeResources().catch(() => {});
    })().finally(() => {
      cleanupFinished = true;
    });
    return cleanupPromise;
  };

  const registerWindowIpc = (): void => {
    ipcMain.handle(
      'zrjd:window-control',
      (_ev, action: 'minimize' | 'maximize' | 'close' | 'isMaximized') => {
        const mainWindow = deps.getContext().getMainWindow();
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        if (action === 'minimize') {
          mainWindow.minimize();
          return true;
        }
        if (action === 'maximize') {
          if (mainWindow.isMaximized()) mainWindow.unmaximize();
          else mainWindow.maximize();
          return mainWindow.isMaximized();
        }
        if (action === 'isMaximized') {
          return mainWindow.isMaximized();
        }
        if (action === 'close') {
          mainWindow.close();
          return true;
        }
        return false;
      },
    );

    ipcMain.handle('zrjd:set-renderer-busy', (_ev, busy: boolean) => {
      rendererHasPendingSave = Boolean(busy);
      return { ok: true };
    });

    ipcMain.on('zrjd:close-prompt-ack', (_ev, requestId: string) => {
      if (typeof requestId === 'string' && requestId === activeCloseAckId && pendingCloseAckResolve) {
        const resolveAck = pendingCloseAckResolve;
        pendingCloseAckResolve = null;
        activeCloseAckId = null;
        resolveAck();
      }
    });

    ipcMain.handle(
      'zrjd:respond-close-prompt',
      (_ev, resp: { requestId: string; action: 'cancel' | 'hide' | 'quit'; remember?: boolean }) => {
        if (resp?.requestId && resp.requestId === activeCloseAckId && pendingCloseAckResolve) {
          const resolveAck = pendingCloseAckResolve;
          pendingCloseAckResolve = null;
          activeCloseAckId = null;
          resolveAck();
        }
        if (resp?.requestId && resp.requestId === activeClosePromptId && pendingCloseResolve) {
          const resolve = pendingCloseResolve;
          pendingCloseResolve = null;
          activeClosePromptId = null;
          const action =
            resp.action === 'quit' ? 'quit' : resp.action === 'hide' ? 'hide' : 'cancel';
          resolve({ action, remember: Boolean(resp.remember) });
        }
        return { ok: true };
      },
    );

    ipcMain.handle('zrjd:smoke-report', async (_ev, telemetry: Record<string, unknown>) => {
      const { isSmokeMode, dirs, adapter } = deps.getContext();
      if (!isSmokeMode || smokeResolved) return { ok: true };
      smokeResolved = true;
      if (smokeTimer) clearTimeout(smokeTimer);
      const out = {
        ok: Boolean(telemetry.ok),
        appVersion: dirs.appVersion,
        platform: adapter.platform,
        ...telemetry,
      };
      process.stdout.write(`ZRJD_SMOKE_RESULT: ${JSON.stringify(out)}\n`);
      setTimeout(async () => {
        await cleanupResources();
        app.exit(out.ok ? 0 : 1);
      }, 80);
      return { ok: true };
    });
  };

  const createMainWindow = async (startUrl: string): Promise<BrowserWindow> => {
    const ctx = deps.getContext();
    const { dirs, adapter, dataDir, isSmokeMode, isAutomatedCdpMode } = ctx;

    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          { role: 'appMenu' },
          {
            label: 'Edit',
            submenu: [
              { role: 'cut' },
              { role: 'copy' },
              { role: 'paste' },
              { role: 'selectAll' },
            ],
          },
        ]),
      );
    } else {
      Menu.setApplicationMenu(null);
    }

    const chrome = adapter.getWindowChrome();
    const iconPath = resolveAppIconPath();
    const mainWindow = new BrowserWindow({
      width: 1480,
      height: 920,
      minWidth: 1120,
      minHeight: 720,
      show: !isSmokeMode || process.env.ZRJD_SMOKE_VISIBLE === '1',
      backgroundColor: chrome.backgroundColor,
      frame: chrome.frame,
      titleBarStyle: chrome.titleBarStyle,
      ...(chrome.trafficLightPosition ? { trafficLightPosition: chrome.trafficLightPosition } : {}),
      ...(iconPath ? { icon: iconPath } : {}),
      webPreferences: {
        preload: dirs.preloadPath,
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
    deps.setMainWindow(mainWindow);

    mainWindow.on('maximize', () => {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send('zrjd:window-maximized-changed', true);
      }
    });
    mainWindow.on('unmaximize', () => {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send('zrjd:window-maximized-changed', false);
      }
    });

    if (isSmokeMode) {
      smokeTimer = setTimeout(async () => {
        if (smokeResolved) return;
        smokeResolved = true;
        process.stdout.write(
          `ZRJD_SMOKE_RESULT: ${JSON.stringify({ ok: false, error: 'Smoke test timed out after 30s' })}\n`,
        );
        await cleanupResources();
        app.exit(1);
      }, 30_000);
      smokeTimer.unref?.();
    }

    mainWindow.on('close', (event) => {
      if (isSmokeMode || cleaningUp || appQuitting || forceAllowClose) {
        return;
      }
      const hasActiveExport = hasActiveExportJob();
      const busyReason: 'idle' | 'saving' | 'exporting' | 'both' =
        rendererHasPendingSave && hasActiveExport
          ? 'both'
          : hasActiveExport
            ? 'exporting'
            : rendererHasPendingSave
              ? 'saving'
              : 'idle';

      if (isAutomatedCdpMode && process.env.ZRJD_TEST_CLOSE_PROMPT !== '1') {
        if (busyReason === 'idle') {
          return;
        }
      } else {
        const closePref = ctx.getAppSettings().closeBehavior ?? 'ask';
        if (closePref === 'hide' && !quitRequestedFromTray) {
          event.preventDefault();
          hideMainWindowToTray();
          return;
        }
        if (closePref === 'quit' && busyReason === 'idle') {
          if (process.platform === 'darwin') {
            appQuitting = true;
            forceAllowClose = true;
            app.quit();
          }
          return;
        }
      }

      event.preventDefault();
      if (pendingCloseResolve || mainWindow.isDestroyed()) {
        return;
      }

      const requestId = randomUUID();
      activeClosePromptId = requestId;
      activeCloseAckId = requestId;

      const promptPromise = new Promise<{
        action: 'cancel' | 'hide' | 'quit';
        remember?: boolean;
      }>((resolve) => {
        pendingCloseResolve = resolve;
      });
      const ackPromise = new Promise<'acked'>((resolve) => {
        pendingCloseAckResolve = () => resolve('acked');
      });
      let ackTimer: ReturnType<typeof setTimeout> | null = null;
      const ackTimeoutPromise = new Promise<'ack-timeout'>((resolve) => {
        ackTimer = setTimeout(() => resolve('ack-timeout'), 2000);
        ackTimer.unref?.();
      });

      mainWindow.webContents.send('zrjd:close-prompt', { requestId, reason: busyReason });

      void Promise.race([ackPromise, ackTimeoutPromise]).then(async (ackStatus) => {
        if (ackTimer) {
          clearTimeout(ackTimer);
          ackTimer = null;
        }
        if (activeCloseAckId === requestId) {
          pendingCloseAckResolve = null;
          activeCloseAckId = null;
        }
        if (ackStatus === 'ack-timeout') {
          if (activeClosePromptId === requestId) {
            pendingCloseResolve = null;
            activeClosePromptId = null;
          }
          if (!cleaningUp && !mainWindow.isDestroyed()) {
            forceAllowClose = true;
            mainWindow.close();
          }
          return;
        }

        const resp = await promptPromise;
        if (activeClosePromptId === requestId) {
          pendingCloseResolve = null;
          activeClosePromptId = null;
        }
        if (busyReason === 'idle' && resp.remember && (resp.action === 'hide' || resp.action === 'quit')) {
          const persistedAction = resp.action;
          void ctx.updateAppSettings({ closeBehavior: persistedAction }).catch(() => {});
        }
        if (resp.action === 'hide') {
          quitRequestedFromTray = false;
          forceAllowClose = false;
          hideMainWindowToTray();
          return;
        }
        if (resp.action === 'cancel') {
          quitRequestedFromTray = false;
          forceAllowClose = false;
          return;
        }
        if (resp.action === 'quit' && !cleaningUp && !mainWindow.isDestroyed()) {
          await deps.flushSettingsWrites();
          quitRequestedFromTray = false;
          forceAllowClose = true;
          appQuitting = true;
          if (process.platform === 'darwin') {
            app.quit();
          } else {
            mainWindow.close();
          }
        }
      });
    });

    mainWindow.webContents.on('render-process-gone', (_ev, details) => {
      appendMainDiagnosticLog(
        dataDir,
        'render-process-gone',
        `reason=${details.reason} exitCode=${details.exitCode}`,
      );
      if (pendingCloseAckResolve) {
        const resolveAck = pendingCloseAckResolve;
        pendingCloseAckResolve = null;
        activeCloseAckId = null;
        resolveAck();
      }
      if (pendingCloseResolve) {
        const resolve = pendingCloseResolve;
        pendingCloseResolve = null;
        activeClosePromptId = null;
        resolve({ action: 'quit' });
      }
    });

    mainWindow.on('closed', () => {
      forceAllowClose = false;
      if (pendingCloseAckResolve) {
        const resolveAck = pendingCloseAckResolve;
        pendingCloseAckResolve = null;
        activeCloseAckId = null;
        resolveAck();
      }
      if (pendingCloseResolve) {
        const resolve = pendingCloseResolve;
        pendingCloseResolve = null;
        activeClosePromptId = null;
        resolve({ action: 'cancel' });
      }
      deps.setMainWindow(null);
    });

    await mainWindow.loadURL(startUrl);
    return mainWindow;
  };

  const registerAppLifecycle = (): void => {
    const { dataDir, isSmokeMode } = deps.getContext();

    process.on('uncaughtException', (err) => {
      appendMainDiagnosticLog(
        dataDir,
        'uncaughtException',
        err instanceof Error ? err.stack ?? err.message : String(err),
      );
    });
    process.on('unhandledRejection', (reason) => {
      appendMainDiagnosticLog(
        dataDir,
        'unhandledRejection',
        reason instanceof Error ? reason.stack ?? reason.message : String(reason),
      );
    });
    app.on('child-process-gone', (_ev, details) => {
      appendMainDiagnosticLog(
        dataDir,
        'child-process-gone',
        `type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`,
      );
    });

    app.on('before-quit', () => {
      appendMainDiagnosticLog(dataDir, 'before-quit');
      appQuitting = true;
    });

    app.on('will-quit', (event) => {
      appQuitting = true;
      if (!cleanupFinished) {
        event.preventDefault();
        void cleanupResources().finally(() => {
          app.exit(0);
        });
      }
    });

    app.on('window-all-closed', () => {
      appendMainDiagnosticLog(dataDir, 'window-all-closed');
      if (process.platform === 'darwin' && !isSmokeMode) {
        return;
      }
      void cleanupResources().finally(() => {
        app.quit();
      });
    });

    const onSig = () => {
      void cleanupResources().finally(() => app.exit(0));
    };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
  };

  return {
    hasActiveExportJob,
    showMainWindow,
    refreshTrayMenu,
    cleanupResources,
    registerWindowIpc,
    createMainWindow,
    registerAppLifecycle,
  };
}
