import { dialog, ipcMain } from 'electron';
import type {
  BeatAnalysisOptions,
  ObjectTrackingOptions,
  SemanticSearchOptions,
} from '../../src/app/types';
import { aiWorkerSupervisor } from '../../src/ai/workerSupervisor';
import {
  cancelAsrJob,
  discoverLocalAsrEnvironment,
  transcribeLocalAsr,
  type LocalAsrOptions,
} from '../../src/media/LocalAsrService';
import { analyzeAudioLoudness, type LoudnessAnalysisOptions } from '../../src/media/LoudnessNormalizer';
import { detectVideoScenes, type SceneDetectorOptions } from '../../src/media/SceneDetector';
import { detectAudioSilence, type SilenceDetectorOptions } from '../../src/media/SilenceDetector';
import type { MainIpcContext } from './types';

export function registerAiIpc(ctx: MainIpcContext): void {
  const { getMainWindow, getOwnerWindow, activeMediaAbortControllers } = ctx;

  ipcMain.handle(
    'zrjd:discover-asr-environment',
    (_ev, opts?: { customModelDir?: string; cliPath?: string }) =>
      discoverLocalAsrEnvironment(opts),
  );

  ipcMain.handle('zrjd:transcribe-local-asr', (_ev, opts: LocalAsrOptions) =>
    transcribeLocalAsr({
      ...opts,
      onProgress: (ev) => {
        const mainWindow = getMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('zrjd:asr-progress', ev);
        }
      },
    }),
  );

  ipcMain.handle('zrjd:cancel-asr-job', (_ev, requestId: string) => ({
    ok: true,
    canceled: cancelAsrJob(String(requestId ?? '')),
  }));

  ipcMain.handle('zrjd:select-asr-model-dir', async () => {
    const ownerWin = getOwnerWindow();
    const openOpts: Electron.OpenDialogOptions = {
      title: '选择离线语音模型目录 (ggml-*.bin)',
      properties: ['openDirectory'],
    };
    const res = ownerWin
      ? await dialog.showOpenDialog(ownerWin, openOpts)
      : await dialog.showOpenDialog(openOpts);
    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true };
    }
    return { canceled: false, dirPath: res.filePaths[0] };
  });

  ipcMain.handle('zrjd:detect-audio-silence', async (_ev, opts: SilenceDetectorOptions) => {
    const ctrl = new AbortController();
    activeMediaAbortControllers.add(ctrl);
    try {
      return await detectAudioSilence({ ...opts, signal: ctrl.signal });
    } finally {
      activeMediaAbortControllers.delete(ctrl);
    }
  });

  ipcMain.handle('zrjd:detect-video-scenes', async (_ev, opts: SceneDetectorOptions) => {
    const ctrl = new AbortController();
    activeMediaAbortControllers.add(ctrl);
    try {
      return await detectVideoScenes({ ...opts, signal: ctrl.signal });
    } finally {
      activeMediaAbortControllers.delete(ctrl);
    }
  });

  ipcMain.handle('zrjd:normalize-audio-loudness', async (_ev, opts: LoudnessAnalysisOptions) => {
    const ctrl = new AbortController();
    activeMediaAbortControllers.add(ctrl);
    try {
      return await analyzeAudioLoudness({ ...opts, signal: ctrl.signal });
    } finally {
      activeMediaAbortControllers.delete(ctrl);
    }
  });

  // Isolated Local AI Capabilities
  ipcMain.handle('zrjd:get-ai-capabilities', () =>
    aiWorkerSupervisor.getAllCapabilityStatuses(),
  );

  ipcMain.handle('zrjd:analyze-beats', (_ev, opts: BeatAnalysisOptions) =>
    aiWorkerSupervisor.analyzeBeats(opts),
  );

  ipcMain.handle('zrjd:semantic-search', (_ev, opts: SemanticSearchOptions) =>
    aiWorkerSupervisor.semanticSearch(opts),
  );

  ipcMain.handle('zrjd:track-object', (_ev, opts: ObjectTrackingOptions) =>
    aiWorkerSupervisor.trackObject(opts),
  );
}
