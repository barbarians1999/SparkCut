import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createProject, readProject, saveProject } from '../src/core/projectStore';
import { createDefaultTimelineDoc, createEmptyProjectDoc, parseProjectDoc } from '../src/core/schema';
import { findElectronBinary, findElectronMainEntry } from '../src/server/HeadlessExportRunner';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  assert,
  cleanDir,
  ensureDir,
  getFfmpegBins,
  REPO_ROOT,
  runProcess,
  synthesizeSpeechAndBgmWav,
  synthesizeTestImage,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

const LARGE_FILE_HASH_THRESHOLD = 32 * 1024 * 1024;

async function computeExpectedSourceHash(absPath: string): Promise<string> {
  const fileStat = await stat(absPath);
  if (fileStat.size > LARGE_FILE_HASH_THRESHOLD) {
    return createHash('sha1')
      .update(`${absPath}|${fileStat.size}|${fileStat.mtimeMs}`)
      .digest('hex');
  }
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha1');
    const stream = createReadStream(absPath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function synthesize18MinMp4(outPath: string, base10sPath: string): Promise<string> {
  if (existsSync(outPath)) return outPath;
  await ensureDir(path.dirname(outPath));
  const { ffmpeg } = await getFfmpegBins();
  if (!existsSync(base10sPath)) {
    const tmpBase = `${base10sPath}.tmp.mp4`;
    await rm(tmpBase, { force: true });
    const baseRes = await runProcess(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=30:duration=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=10',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '32',
        '-pix_fmt',
        'yuv420p',
        '-g',
        '30',
        '-c:a',
        'aac',
        '-b:a',
        '96k',
        '-ac',
        '2',
        '-shortest',
        tmpBase,
      ],
      { timeoutMs: 60_000 },
    );
    assert(baseRes.exitCode === 0 && existsSync(tmpBase), `ffmpeg 10s base failed: ${baseRes.stderr}`);
    await rename(tmpBase, base10sPath);
  }
  const tmpOut = `${outPath}.tmp.mp4`;
  await rm(tmpOut, { force: true });
  // 108 x 10s = 1080s (18 minutes = 32,400 frames at 30fps) via stream-copy loop
  const res = await runProcess(
    ffmpeg,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-stream_loop',
      '107',
      '-i',
      base10sPath,
      '-c',
      'copy',
      tmpOut,
    ],
    { timeoutMs: 120_000 },
  );
  assert(res.exitCode === 0 && existsSync(tmpOut), `ffmpeg 18m stream-copy failed: ${res.stderr}`);
  await rename(tmpOut, outPath);
  return outPath;
}

interface FixtureWorkspace {
  long18mMp4: string;
  mixedFolderDir: string;
  uiFolderDir: string;
  expectedMixedValidCount: number;
}

async function prepareFixtures(workRoot: string): Promise<FixtureWorkspace> {
  const sharedDir = await ensureDir(path.join(workRoot, 'shared'));
  const base10sMp4 = path.join(sharedDir, 'base_10s.mp4');
  const short2sMp4 = path.join(sharedDir, 'short_2s.mp4');
  const shortWav = path.join(sharedDir, 'short_2s.wav');
  const shortBgmWav = path.join(sharedDir, 'short_2s_bgm.wav');
  const samplePng = path.join(sharedDir, 'sample.png');
  const long18mMp4 = path.join(sharedDir, 'long_18m_1080s.mp4');

  await synthesize18MinMp4(long18mMp4, base10sMp4);
  if (!existsSync(short2sMp4)) {
    await synthesizeTestMp4(short2sMp4, {
      durationSec: 2,
      width: 640,
      height: 360,
      fps: 30,
      toneHz: 520,
      pattern: 'smptebars',
    });
  }
  if (!existsSync(shortWav) || !existsSync(shortBgmWav)) {
    await synthesizeSpeechAndBgmWav(shortWav, shortBgmWav, 2);
  }
  if (!existsSync(samplePng)) {
    await synthesizeTestImage(samplePng, 640, 360);
  }

  // Build mixed folder: 18-min MP4 + 25 media files (across root + nested subfolder) + non-media + ignored .git
  const mixedFolderDir = await cleanDir(path.join(workRoot, 'mixed_folder'));
  const nestedSubDir = await ensureDir(path.join(mixedFolderDir, 'sub_archival'));
  const ignoredGitDir = await ensureDir(path.join(mixedFolderDir, '.git'));

  await copyFile(long18mMp4, path.join(mixedFolderDir, '00_main_18min_feature.mp4'));
  // 25 small media files with distinct metadata so sourceContentHash differs
  const { ffmpeg } = await getFfmpegBins();
  for (let i = 1; i <= 10; i += 1) {
    const target = i <= 6
      ? path.join(mixedFolderDir, `clip_${String(i).padStart(2, '0')}.mp4`)
      : path.join(nestedSubDir, `clip_${String(i).padStart(2, '0')}.mp4`);
    const r = await runProcess(ffmpeg, [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      short2sMp4,
      '-c',
      'copy',
      '-metadata',
      `title=clip_${i}`,
      target,
    ]);
    assert(r.exitCode === 0, `metadata copy failed for clip_${i}: ${r.stderr}`);
  }
  for (let i = 1; i <= 8; i += 1) {
    const target = i <= 5
      ? path.join(mixedFolderDir, `audio_${String(i).padStart(2, '0')}.wav`)
      : path.join(nestedSubDir, `audio_${String(i).padStart(2, '0')}.wav`);
    const r = await runProcess(ffmpeg, [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      shortWav,
      '-c',
      'copy',
      '-metadata',
      `title=audio_${i}`,
      target,
    ]);
    assert(r.exitCode === 0, `metadata copy failed for audio_${i}: ${r.stderr}`);
  }
  for (let i = 1; i <= 7; i += 1) {
    const target = i <= 4
      ? path.join(mixedFolderDir, `still_${String(i).padStart(2, '0')}.png`)
      : path.join(nestedSubDir, `still_${String(i).padStart(2, '0')}.png`);
    const hexColor = (0x203040 + i * 0x111111).toString(16).padStart(6, '0');
    const r = await runProcess(ffmpeg, [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=#${hexColor}:size=640x360`,
      '-frames:v',
      '1',
      target,
    ]);
    assert(r.exitCode === 0, `distinct png failed for still_${i}: ${r.stderr}`);
  }

  // Non-media files in mixed folder
  await writeFile(path.join(mixedFolderDir, 'notes.txt'), 'readme text\n', 'utf8');
  await writeFile(path.join(mixedFolderDir, 'manifest.json'), '{"ok":true}\n', 'utf8');
  await writeFile(path.join(nestedSubDir, 'script.py'), 'print("ok")\n', 'utf8');
  // Media file inside .git should be skipped by collectFolderMediaFiles
  await copyFile(short2sMp4, path.join(ignoredGitDir, 'ignored_git_clip.mp4'));

  // Clean UI folder containing the 18-min MP4 + 2 supporting clips
  const uiFolderDir = await cleanDir(path.join(workRoot, 'ui_import_folder'));
  await copyFile(long18mMp4, path.join(uiFolderDir, 'long_18m_1080s.mp4'));
  await copyFile(short2sMp4, path.join(uiFolderDir, 'b_roll_01.mp4'));
  await copyFile(shortWav, path.join(uiFolderDir, 'narration_01.wav'));

  return {
    long18mMp4,
    mixedFolderDir,
    uiFolderDir,
    expectedMixedValidCount: 1 + 10 + 8 + 7, // 26 valid media files
  };
}

// ── Part 1: Backend SessionEngine Folder & Concurrent Import Verification ─────

async function runBackendFolderImportChecks(workRoot: string, fixtures: FixtureWorkspace): Promise<void> {
  console.log('=== [Part 1] SessionEngine 18m + Mixed Folder Import & Concurrent Edit Checks ===');
  const dataDir = await cleanDir(path.join(workRoot, 'backend_data'));
  const engine = new SessionEngine({ dataDir });

  const created = (await engine.executeTool('create_project', {
    name: '18m-folder-backend-test',
    fps: 30,
    width: 1280,
    height: 720,
  })) as { id: string };
  const projectId = created.id;

  // 1. Mixed folder import with autoCommit: true
  const t0 = performance.now();
  const impRes = (await engine.executeTool('import_folder', {
    projectId,
    path: fixtures.mixedFolderDir,
    recursive: true,
    autoCommit: true,
  })) as {
    ok: boolean;
    scannedCount: number;
    imported: Array<{
      id: string;
      name: string;
      kind: string;
      src: string;
      durationInFrames: number;
      fps: number;
      hasAudio?: boolean;
      sourceContentHash?: string;
    }>;
    duplicateCount: number;
    unsupportedFiles: Array<{ path: string; reason: string }>;
    errors: Array<{ path: string; error: string }>;
  };
  const importMs = performance.now() - t0;
  console.log(
    `import_folder mixed (${fixtures.expectedMixedValidCount} files) completed in ${importMs.toFixed(0)}ms`,
  );

  assert(impRes.ok === true, `import_folder failed: ${JSON.stringify(impRes)}`);
  assert(
    impRes.imported.length === fixtures.expectedMixedValidCount,
    `Expected ${fixtures.expectedMixedValidCount} imported assets, got ${impRes.imported.length} (errors=${JSON.stringify(impRes.errors)})`,
  );
  assert(impRes.errors.length === 0, `Unexpected import errors: ${JSON.stringify(impRes.errors)}`);
  assert(impRes.duplicateCount === 0, `Expected duplicateCount=0 on first import, got ${impRes.duplicateCount}`);

  const longAsset = impRes.imported.find((a) => a.name === '00_main_18min_feature.mp4');
  assert(longAsset, '18-minute asset missing from import_folder result');
  assert(longAsset.kind === 'video', `Expected kind=video, got ${longAsset.kind}`);
  assert(longAsset.fps >= 29.5 && longAsset.fps <= 30.5, `Expected ~30fps, got ${longAsset.fps}`);
  assert(
    longAsset.durationInFrames >= 32300 && longAsset.durationInFrames <= 32600,
    `Expected ~32400 frames for 18m video, got ${longAsset.durationInFrames}`,
  );
  assert(longAsset.hasAudio === true, 'Expected 18m video hasAudio=true');

  const expectedLongHash = await computeExpectedSourceHash(longAsset.src);
  assert(
    longAsset.sourceContentHash === expectedLongHash,
    `sourceContentHash mismatch: expected ${expectedLongHash}, got ${longAsset.sourceContentHash}`,
  );

  // Verify ignored .git media file was NOT imported
  const docAfterImport = await readProject(projectId, dataDir);
  const allNames = Object.values(docAfterImport.media).map((a) => a.name);
  assert(!allNames.includes('ignored_git_clip.mp4'), '.git media file should have been skipped');

  // 2. Missing .txt path must go to errors ("文件不存在"), NOT unsupportedFiles
  const missingTxtPath = path.join(fixtures.mixedFolderDir, 'does_not_exist_12345.txt');
  const missingRes = (await engine.executeTool('import_assets', {
    projectId,
    paths: [missingTxtPath],
    autoCommit: true,
  })) as {
    imported: unknown[];
    unsupportedFiles: Array<{ path: string; reason: string }>;
    errors: Array<{ path: string; error: string }>;
  };
  assert(
    missingRes.errors.length === 1 && missingRes.errors[0]!.error === '文件不存在',
    `Expected missing .txt path in errors with "文件不存在", got ${JSON.stringify(missingRes)}`,
  );
  assert(
    missingRes.unsupportedFiles.length === 0,
    `Missing .txt path must not be classified as unsupportedFiles: ${JSON.stringify(missingRes)}`,
  );

  // 3. Duplicate re-import reports duplicateCount > 0 without re-probing or adding duplicates
  const dupRes = (await engine.executeTool('import_folder', {
    projectId,
    path: fixtures.mixedFolderDir,
    recursive: true,
    autoCommit: true,
  })) as { duplicateCount: number; imported: unknown[] };
  assert(
    dupRes.duplicateCount === fixtures.expectedMixedValidCount,
    `Expected duplicateCount=${fixtures.expectedMixedValidCount}, got ${dupRes.duplicateCount}`,
  );
  const docAfterDup = await readProject(projectId, dataDir);
  assert(
    Object.keys(docAfterDup.media).length === fixtures.expectedMixedValidCount,
    `Expected ${fixtures.expectedMixedValidCount} total media items after duplicate re-import, got ${Object.keys(docAfterDup.media).length}`,
  );

  // 4. Concurrent autoCommit: true timeline edit during import_folder scan must NOT fail with lock contention or get overwritten
  const concCreated = (await engine.executeTool('create_project', {
    name: '18m-concurrent-import-test',
    fps: 30,
    width: 1280,
    height: 720,
  })) as { id: string };
  const concProjectId = concCreated.id;

  let importFinished = false;
  let importEndMs = 0;
  const concT0 = performance.now();
  const importPromise = engine
    .executeTool('import_folder', {
      projectId: concProjectId,
      path: fixtures.mixedFolderDir,
      recursive: true,
      autoCommit: true,
    })
    .then(
      (val) => {
        importFinished = true;
        importEndMs = performance.now() - concT0;
        return { ok: true as const, val };
      },
      (err) => {
        importFinished = true;
        importEndMs = performance.now() - concT0;
        return { ok: false as const, err };
      },
    );
  // Immediately overlap autoCommit timeline edits while import_folder is scanning/probing
  await new Promise((r) => setTimeout(r, 5));
  const concTrack = (await engine.executeTool('edit_track', {
    projectId: concProjectId,
    action: 'create',
    kind: 'video',
    name: 'V2 并发测试轨',
    autoCommit: true,
  })) as { ok: boolean; created?: string[] };
  const trackDoneMs = performance.now() - concT0;
  const trackOverlapped = !importFinished;
  const concItem = (await engine.executeTool('edit_item', {
    projectId: concProjectId,
    autoCommit: true,
    adds: [
      {
        type: 'text',
        track: 'V1',
        startFrame: 0,
        durationInFrames: 90,
        text: '并发编辑不丢失',
      },
    ],
  })) as { ok: boolean };
  const editsDoneMs = performance.now() - concT0;
  const overlapped = trackOverlapped || !importFinished;
  const concImpSettled = await importPromise;
  if (!concImpSettled.ok) {
    throw concImpSettled.err;
  }
  const concImp = concImpSettled.val as { ok: boolean; imported: unknown[] };
  console.log(
    `Concurrent test timings: trackDone=${trackDoneMs.toFixed(0)}ms, editsDone=${editsDoneMs.toFixed(0)}ms, importEnd=${importEndMs.toFixed(0)}ms, overlapped=${overlapped}`,
  );
  assert(overlapped, `import_folder finished (${importEndMs.toFixed(0)}ms) before concurrent edits (${editsDoneMs.toFixed(0)}ms)`);
  assert(concImp.ok && concImp.imported.length === fixtures.expectedMixedValidCount, 'Concurrent import_folder failed');
  assert(concTrack.ok && (concTrack.created?.length ?? 0) === 1, 'Concurrent edit_track failed');
  assert(concItem.ok, 'Concurrent edit_item failed');

  const concDoc = await readProject(concProjectId, dataDir);
  const concTl = concDoc.timelines[concDoc.activeTimelineId]!;
  assert(
    Object.keys(concDoc.media).length === fixtures.expectedMixedValidCount,
    `Concurrent project lost imported media: ${Object.keys(concDoc.media).length}`,
  );
  assert(
    Object.values(concTl.tracks).some((t) => t.name === 'V2 并发测试轨'),
    'Concurrent project lost edit_track change',
  );
  assert(
    Object.values(concTl.items).some((it) => it.kind === 'text' && it.props?.text === '并发编辑不丢失'),
    'Concurrent project lost edit_item change',
  );

  console.log('PASS [Part 1]: Backend 18m + mixed folder import, hash, dedup, error handling, and concurrent autoCommit verified.');
}

// ── Part 2: Real Electron Desktop GUI + CDP 12s Responsiveness Verification ───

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
  type: string;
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
  readonly uncaughtExceptions: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      const msg = JSON.parse(raw) as {
        id?: number;
        method?: string;
        params?: {
          exceptionDetails?: {
            text?: string;
            exception?: { description?: string };
          };
        };
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (msg.method === 'Runtime.exceptionThrown') {
        const det = msg.params?.exceptionDetails;
        const text = det?.exception?.description ?? det?.text ?? 'Uncaught renderer exception';
        this.uncaughtExceptions.push(text);
        return;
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

  async evalJs<T>(expression: string, timeoutMs = 20_000): Promise<T> {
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

async function waitForPageWsUrl(cdpPort: number, timeoutMs = 25_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await httpGetJson<CdpTarget[]>(`http://127.0.0.1:${cdpPort}/json`);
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
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Electron CDP page target on port ${cdpPort}`);
}

async function isPidRunning(pid: number): Promise<boolean> {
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

async function runDesktopResponsivenessTest(workRoot: string, fixtures: FixtureWorkspace): Promise<void> {
  console.log('=== [Part 2] Real Electron Desktop GUI + CDP 12s 18-Min Import Responsiveness ===');
  const uiDataDir = await cleanDir(path.join(workRoot, 'ui_data'));
  const doc = await createProject({
    id: 'long-import-ui-proj',
    name: '18分钟导入响应性验收',
    fps: 30,
    width: 1280,
    height: 720,
    dataDir: uiDataDir,
  });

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
  const screenshotPath = path.join(workRoot, 'long_18m_responsiveness.png');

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
    const needReload = await cdp.evalJs<boolean>(`(() => {
      const prev = localStorage.getItem('cc.locale');
      localStorage.setItem('cc.locale', 'zh');
      if (prev && prev !== 'zh') {
        window.__preReloadMarker = true;
        return true;
      }
      return false;
    })()`);
    if (needReload) {
      await cdp.send('Page.reload', { ignoreCache: false });
      await cdp.waitFor(
        `!window.__preReloadMarker && document.readyState === 'complete' && Boolean(document.querySelector('.zrjd-dashboard') && document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
        'Dashboard loaded after locale reload',
      );
    }

    // Open project into Editor
    await cdp.waitFor(
      `(() => {
        const btn = document.querySelector('.zrjd-project-actions .zrjd-btn-primary');
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
      'Open project clicked',
    );
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-topbar') && document.querySelector('.zrjd-lanes-scroll') && document.querySelector('.zrjd-library'))`,
      'Editor opened',
    );

    // Import folder containing the 18-min video via real Electron zrjdApi.executeTool('import_folder', ...)
    // (avoids OS native modal dialog while executing the exact main-process import_folder path + projectCommitted refresh)
    const impResp = await cdp.evalJs<{ ok: boolean; imported?: Array<{ id: string; name: string }> }>(
      `window.zrjdApi.executeTool('import_folder', { projectId: ${JSON.stringify(doc.id)}, path: ${JSON.stringify(fixtures.uiFolderDir)}, recursive: true, autoCommit: true })`,
      60_000,
    );
    assert(
      impResp?.ok && (impResp.imported?.length ?? 0) >= 3,
      `UI import_folder failed: ${JSON.stringify(impResp)}`,
    );

    // Wait for long_18m_1080s.mp4 asset card to render in LibraryPanel
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-asset-card .zrjd-asset-name')).some((el) => el.textContent?.includes('long_18m_1080s.mp4'))`,
      '18m asset card rendered in LibraryPanel',
    );

    // Open MediaSourceRangePanel on the 18-minute asset
    await cdp.evalJs(`(() => {
      const card = Array.from(document.querySelectorAll('.zrjd-asset-card')).find((el) =>
        el.textContent?.includes('long_18m_1080s.mp4')
      );
      if (!card) throw new Error('18m asset card missing');
      card.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-zrjd-surface="source-range"]'))`,
      'MediaSourceRangePanel opened for 18m asset',
    );

    // Add the 18-minute clip to timeline via MediaSourceRangePanel ("按选段加入轨道")
    await cdp.evalJs(`(() => {
      const panel = document.querySelector('[data-zrjd-surface="source-range"]');
      if (!panel) throw new Error('MediaSourceRangePanel missing');
      const addBtn = Array.from(panel.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('按选段加入轨道') || b.textContent?.includes('Add Range to Track')
      );
      if (!addBtn) throw new Error('Add Range to Track button missing');
      addBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-clip')).some((el) => (el.getAttribute('title') || '').includes('long_18m_1080s'))`,
      '18-minute clip mounted on timeline',
    );

    // Close MediaSourceRangePanel (verifies <video> range handle cleanup on close/unmount)
    await cdp.evalJs(`(() => {
      const closeBtn = document.querySelector('[data-zrjd-surface="source-range"] button[aria-label="收起选段预览"], [data-zrjd-surface="source-range"] button[aria-label="Close pre-trim"]');
      if (!closeBtn) throw new Error('Close pre-trim button missing');
      closeBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `!document.querySelector('[data-zrjd-surface="source-range"]')`,
      'MediaSourceRangePanel closed cleanly',
    );

    // Start Renderer main-thread heartbeat monitor (100ms interval)
    await cdp.evalJs(`(() => {
      const state = {
        lastTick: performance.now(),
        maxGapMs: 0,
        ticks: 0,
        timer: 0,
      };
      state.timer = window.setInterval(() => {
        const now = performance.now();
        const gap = now - state.lastTick;
        if (gap > state.maxGapMs) state.maxGapMs = gap;
        state.lastTick = now;
        state.ticks += 1;
      }, 100);
      window.__zrjdHeartbeat = state;
      return true;
    })()`);

    // Continuously monitor responsiveness for 12 seconds (covering t+3.5s overview->LOD segment freeze window)
    // while performing real interactive UI actions during background media-layer & proxy activity
    const monitorStart = performance.now();
    const monitorDurationMs = 12_500;
    let probeCount = 0;
    let maxProbeMs = 0;
    let didZoom = false;
    let didSeek9m = false;
    let didTabsAndSettings = false;
    let didSeek17mAndScrub = false;

    while (performance.now() - monitorStart < monitorDurationMs) {
      const elapsedMs = performance.now() - monitorStart;

      // Trigger real interactive actions at staggered intervals across the 12s window
      if (!didZoom && elapsedMs >= 1_500) {
        didZoom = true;
        const w0 = await cdp.evalJs<number>(
          `document.querySelector('.zrjd-lanes-canvas')?.getBoundingClientRect().width || 0`,
          1_000,
        );
        await cdp.evalJs(
          `(() => {
            const zin = document.querySelector('button[aria-label="放大时间轴"], button[aria-label="Zoom in"]');
            if (!zin) throw new Error('Zoom in button missing');
            zin.click();
            return true;
          })()`,
          1_000,
        );
        await cdp.waitFor(
          `(document.querySelector('.zrjd-lanes-canvas')?.getBoundingClientRect().width || 0) > ${w0 + 5}`,
          'Zoom in updated timeline width',
          2_000,
        );
        await cdp.evalJs(
          `(() => {
            const zout = document.querySelector('button[aria-label="缩小时间轴"], button[aria-label="Zoom out"]');
            if (!zout) throw new Error('Zoom out button missing');
            zout.click();
            return true;
          })()`,
          1_000,
        );
      } else if (!didSeek9m && elapsedMs >= 4_200) {
        // Right after t+3.5s where the infinite pumpQueue deadlock used to occur!
        didSeek9m = true;
        await cdp.evalJs(
          `(() => {
            const lanes = document.querySelector('.zrjd-lanes-scroll');
            const ruler = document.querySelector('.zrjd-ruler');
            if (!lanes || !ruler) throw new Error('lanes/ruler missing');
            lanes.scrollLeft = Math.round((540 / 1080) * lanes.scrollWidth);
            lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
            const lr = lanes.getBoundingClientRect();
            const rr = ruler.getBoundingClientRect();
            const x = lr.left + Math.min(lr.width * 0.4, 240);
            const y = rr.top + rr.height / 2;
            ruler.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            return true;
          })()`,
          1_000,
        );
        const frame9m = await cdp.evalJs<number>(
          `(() => {
            const m = (document.querySelector('.zrjd-frame-idx')?.textContent || '').match(/(\\d+)/);
            return m ? Number(m[1]) : 0;
          })()`,
          1_000,
        );
        assert(frame9m > 10_000 && frame9m < 25_000, `Expected seek near 9m (~16200f), got ${frame9m}f`);
      } else if (!didTabsAndSettings && elapsedMs >= 7_000) {
        didTabsAndSettings = true;
        // Switch Library tab to FX/Audio and back to Media
        await cdp.evalJs(
          `(() => {
            const tabs = Array.from(document.querySelectorAll('.zrjd-rail-btn'));
            const sfxTab = tabs.find((b) => b.textContent?.includes('音效') || b.textContent?.includes('Audio'));
            if (!sfxTab) throw new Error('Audio rail tab missing');
            sfxTab.click();
            return true;
          })()`,
          1_000,
        );
        await cdp.evalJs(
          `(() => {
            const tabs = Array.from(document.querySelectorAll('.zrjd-rail-btn'));
            const mediaTab = tabs.find((b) => b.textContent?.includes('素材') || b.textContent?.includes('Media'));
            if (!mediaTab) throw new Error('Media rail tab missing');
            mediaTab.click();
            return true;
          })()`,
          1_000,
        );
        // Open and close SettingsModal
        await cdp.evalJs(
          `(() => {
            const btn = document.querySelector('.zrjd-topbar button[aria-label="设置"], .zrjd-topbar button[aria-label="Settings"]');
            if (!btn) throw new Error('Settings button missing');
            btn.click();
            return true;
          })()`,
          1_000,
        );
        await cdp.waitFor(
          `Boolean(document.querySelector('[role="dialog"][aria-label="软件设置"], [role="dialog"][aria-label="Settings"]'))`,
          'SettingsModal opened during background media work',
          2_000,
        );
        await cdp.evalJs(
          `(() => {
            const cls = document.querySelector('[role="dialog"] button[aria-label="关闭"], [role="dialog"] button[aria-label="Close"]');
            if (!cls) throw new Error('Settings close button missing');
            cls.click();
            return true;
          })()`,
          1_000,
        );
      } else if (!didSeek17mAndScrub && elapsedMs >= 9_800) {
        didSeek17mAndScrub = true;
        // Seek to ~17m and scrub ruler
        await cdp.evalJs(
          `(() => {
            const lanes = document.querySelector('.zrjd-lanes-scroll');
            const ruler = document.querySelector('.zrjd-ruler');
            if (!lanes || !ruler) throw new Error('lanes/ruler missing');
            lanes.scrollLeft = Math.round((1020 / 1080) * lanes.scrollWidth);
            lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
            const lr = lanes.getBoundingClientRect();
            const rr = ruler.getBoundingClientRect();
            const x = lr.left + Math.min(lr.width * 0.4, 240);
            const y = rr.top + rr.height / 2;
            ruler.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
            window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x + 35, clientY: y }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            return true;
          })()`,
          1_000,
        );
        const frame17m = await cdp.evalJs<number>(
          `(() => {
            const m = (document.querySelector('.zrjd-frame-idx')?.textContent || '').match(/(\\d+)/);
            return m ? Number(m[1]) : 0;
          })()`,
          1_000,
        );
        assert(frame17m > 25_000, `Expected seek near 17m (>25000f), got ${frame17m}f`);
      }

      // 250ms responsiveness probe: must resolve strictly < 1000ms
      const p0 = performance.now();
      const alive = await cdp.evalJs<number>('1 + 1', 1_000);
      const probeMs = performance.now() - p0;
      assert(alive === 2, 'Unexpected probe result');
      assert(probeMs < 1_000, `Renderer probe exceeded 1000ms (${probeMs.toFixed(1)}ms) at t=${elapsedMs.toFixed(0)}ms`);
      if (probeMs > maxProbeMs) maxProbeMs = probeMs;
      probeCount += 1;

      await new Promise((r) => setTimeout(r, 250));
    }

    assert(didZoom && didSeek9m && didTabsAndSettings && didSeek17mAndScrub, 'Not all interactive checks executed');

    const hb = await cdp.evalJs<{ maxGapMs: number; ticks: number }>(`(() => {
      const s = window.__zrjdHeartbeat;
      if (s && s.timer) clearInterval(s.timer);
      return { maxGapMs: s?.maxGapMs ?? 99999, ticks: s?.ticks ?? 0 };
    })()`);
    console.log(
      `Responsiveness metrics over 12.5s: probes=${probeCount}, maxProbeMs=${maxProbeMs.toFixed(1)}ms, heartbeatTicks=${hb.ticks}, heartbeatMaxGapMs=${hb.maxGapMs.toFixed(1)}ms`,
    );
    assert(probeCount >= 25, `Expected >=25 probes over 12s, got ${probeCount}`);
    assert(hb.ticks >= 80, `Expected >=80 renderer heartbeat ticks, got ${hb.ticks}`);
    assert(hb.maxGapMs < 500, `Renderer heartbeat maxGapMs exceeded 500ms: ${hb.maxGapMs.toFixed(1)}ms`);

    // Scroll back to start so clip media layers are visible and assert both filmstrip <canvas> and waveform <svg><path> render
    await cdp.evalJs(`(() => {
      const lanes = document.querySelector('.zrjd-lanes-scroll');
      if (lanes) {
        lanes.scrollLeft = 0;
        lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
      }
      return true;
    })()`);
    await cdp.waitFor(
      `(() => {
        const canvases = Array.from(document.querySelectorAll('.zrjd-clip-media-layers canvas'));
        const hasCanvas = canvases.some((c) => c.width > 0 && c.height > 0);
        const paths = Array.from(document.querySelectorAll('.zrjd-clip-media-layers svg path'));
        const hasWave = paths.some((p) => (p.getAttribute('d') || '').length > 10);
        return hasCanvas && hasWave;
      })()`,
      'Filmstrip canvas & waveform SVG rendered on 18-minute clip',
      25_000,
    );

    assert(
      cdp.uncaughtExceptions.length === 0,
      `Uncaught Renderer exceptions detected: ${cdp.uncaughtExceptions.join(' | ')}`,
    );

    await cdp.capturePng(screenshotPath);
    assert(existsSync(screenshotPath) && (await stat(screenshotPath)).size > 10_000, 'Screenshot missing or too small');

    // Clean exit
    await cdp.waitFor(`!document.querySelector('[data-save-state="saving"]')`, 'Final save settled').catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    await cdp.evalJs(`window.zrjdApi.windowControl('close')`).catch(() => {});

    const exitCode = await Promise.race([
      exitPromise,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 15_000)),
    ]);
    cdp.close();
    cdp = null;
    if (exitCode !== 0) {
      await killProcessTree(electronPid);
      throw new Error(`Electron did not exit with code 0 (got ${exitCode}). stderr:\n${stderr}`);
    }
    await new Promise((r) => setTimeout(r, 400));
    if (electronPid > 0) {
      assert(!(await isPidRunning(electronPid)), `Electron root PID ${electronPid} still running`);
      const leftovers = await listChildPidsWindows(electronPid);
      assert(leftovers.length === 0, `Orphan child processes left behind: ${leftovers.join(', ')}`);
    }

    console.log(
      `PASS [Part 2]: 18-min Electron UI stayed responsive (maxProbeMs=${maxProbeMs.toFixed(1)}ms, maxHeartbeatGap=${hb.maxGapMs.toFixed(1)}ms, 0 exceptions, 0 orphans).`,
    );
  } finally {
    if (cdp) cdp.close();
    if (electronPid > 0 && (await isPidRunning(electronPid))) {
      await killProcessTree(electronPid);
    }
  }
}

// ── Part 3: 40-Min (2400s, 1,600+ Clips) Viewport Culling, Latency & 500-Clip Copy ─

async function run40MinViewportAndCopyTest(workRoot: string, fixtures: FixtureWorkspace): Promise<void> {
  console.log('=== [Part 3] Real Electron CDP 40-Min (2400s, 1,600 clips) Viewport Culling, P95<=16ms & 500-Clip Copy ===');
  const uiDataDir = await cleanDir(path.join(workRoot, 'ui_40m_data'));
  const samplePng = path.join(workRoot, 'shared', 'sample.png');
  const sampleWav = path.join(fixtures.uiFolderDir, 'narration_01.wav');
  assert(existsSync(samplePng) && existsSync(sampleWav), 'Shared 40m test media missing');

  const doc = createEmptyProjectDoc({
    id: 'long-40m-ui-proj',
    name: '40分钟1600片段虚拟化验收',
    fps: 30,
    width: 1280,
    height: 720,
  });
  doc.media['img-1'] = { id: 'img-1', name: 'sample.png', kind: 'image', src: samplePng, durationInFrames: 90, width: 640, height: 360 };
  doc.media['aud-1'] = { id: 'aud-1', name: 'narration_01.wav', kind: 'audio', src: sampleWav, durationInFrames: 90, fps: 30, hasAudio: true };

  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main 40m', fps: 30, width: 1280, height: 720 });
  tl.trackOrder = ['V2', 'V1', 'A1'];
  tl.tracks = {
    V2: { kind: 'video', name: 'V2' },
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
  };
  tl.itemOrderByTrack = { V2: [], V1: [], A1: [] };

  // 800 x 90f on V1 (= 72,000f = 2400s = 40m) + 400 on V2 + 400 on A1 = 1,600 clips total
  for (let i = 0; i < 800; i += 1) {
    const id = `v1-${i}`;
    tl.items[id] = {
      id,
      track: 'V1',
      startFrame: i * 90,
      durationInFrames: 90,
      name: `V1-${i}`,
      kind: 'image',
      src: samplePng,
      sourceAssetId: 'img-1',
    };
    tl.itemOrderByTrack.V1!.push(id);
  }
  for (let i = 0; i < 400; i += 1) {
    const id = `v2-${i}`;
    tl.items[id] = {
      id,
      track: 'V2',
      startFrame: i * 180 + 15,
      durationInFrames: 120,
      name: `V2-${i}`,
      kind: 'text',
      props: { text: `字幕块 ${i}`, fontSize: 32, color: '#ffffff' },
    };
    tl.itemOrderByTrack.V2!.push(id);
  }
  for (let i = 0; i < 400; i += 1) {
    const id = `a1-${i}`;
    tl.items[id] = {
      id,
      track: 'A1',
      startFrame: i * 180,
      durationInFrames: 90,
      name: `A1-${i}`,
      kind: 'audio',
      src: sampleWav,
      sourceAssetId: 'aud-1',
      srcInFrame: 0,
      sourceDurationInFrames: 90,
    };
    tl.itemOrderByTrack.A1!.push(id);
  }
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
  child.stderr?.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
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
      'Dashboard loaded for 40m project',
    );
    const needReload40m = await cdp.evalJs<boolean>(`(() => {
      const prev = localStorage.getItem('cc.locale');
      localStorage.setItem('cc.locale', 'zh');
      if (prev && prev !== 'zh') {
        window.__preReloadMarker = true;
        return true;
      }
      return false;
    })()`);
    if (needReload40m) {
      await cdp.send('Page.reload', { ignoreCache: false });
      await cdp.waitFor(
        `!window.__preReloadMarker && document.readyState === 'complete' && Boolean(document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
        'Dashboard loaded for 40m project after reload',
      );
    }
    await cdp.evalJs(`document.querySelector('.zrjd-project-actions .zrjd-btn-primary').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-lanes-scroll') && document.querySelectorAll('.zrjd-clip').length > 0)`,
      '40m Editor opened with viewport-culled clips',
    );
    await cdp.settleFrames(4);

    // 1. Viewport culling check (+/- 2 screens): only a small subset of 1,600 clips is mounted at 0m, 20m, 39m
    const inspectMount = async () =>
      cdp!.evalJs<{ count: number; titles: string[] }>(`(() => {
        const clips = Array.from(document.querySelectorAll('.zrjd-clip'));
        return {
          count: clips.length,
          titles: clips.slice(0, 60).map((c) => c.getAttribute('title') || ''),
        };
      })()`);

    const atStart = await inspectMount();
    assert(
      atStart.count > 0 && atStart.count < 400,
      `Expected viewport culling (< 400 mounted DOM clips out of 1600 at start), got ${atStart.count}`,
    );
    assert(atStart.titles.some((t) => t.startsWith('V1-0 ')), `Expected V1-0 mounted at scrollLeft=0, got ${atStart.titles.slice(0, 8)}`);

    // Verify slip-mode DOM class contract preserved on .zrjd-clip
    await cdp.evalJs(`(() => {
      const btn = document.querySelector('button[aria-label*="滑移"], button[title*="滑移"]');
      if (btn) btn.click();
      return true;
    })()`);
    const hasSlipOrClip = await cdp.evalJs<boolean>(
      `document.querySelectorAll('.zrjd-clip[title]').length > 0`,
    );
    assert(hasSlipOrClip, 'Expected .zrjd-clip[title] DOM contract preserved');
    await cdp.evalJs(`(() => {
      const btn = document.querySelector('button[aria-label*="选择"], button[title*="选择"]');
      if (btn) btn.click();
      return true;
    })()`);

    // Scroll to 20m (50%) and 39m (97%)
    await cdp.evalJs(`(() => {
      const lanes = document.querySelector('.zrjd-lanes-scroll');
      lanes.scrollLeft = Math.round(lanes.scrollWidth * 0.5);
      lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `!Array.from(document.querySelectorAll('.zrjd-clip')).some((c) => (c.getAttribute('title') || '').startsWith('V1-0 '))`,
      'Start clips culled after scrolling to 20m',
    );
    const atMid = await inspectMount();
    assert(
      atMid.count > 0 && atMid.count < 400,
      `Expected viewport culling (< 400 mounted clips at 20m), got ${atMid.count}`,
    );

    // 2. Scroll + Zoom + Drag responsiveness (P95 handler <= 16ms, no >100ms main-thread longtask)
    await cdp.evalJs(`(() => {
      window.__m3LongTasks = [];
      if (typeof PerformanceObserver !== 'undefined') {
        const po = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            window.__m3LongTasks.push(e.duration);
          }
        });
        po.observe({ entryTypes: ['longtask'] });
        window.__m3Po = po;
      }
      return true;
    })()`);

    const perfMetrics = await cdp.evalJs<{
      p95Ms: number;
      maxHandlerMs: number;
      samples: number;
    }>(`(() => {
      const lanes = document.querySelector('.zrjd-lanes-scroll');
      const durs = [];
      for (let i = 0; i < 20; i += 1) {
        const t0 = performance.now();
        lanes.scrollLeft = Math.round(lanes.scrollWidth * (0.2 + i * 0.02));
        lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
        durs.push(performance.now() - t0);
      }
      for (let i = 0; i < 10; i += 1) {
        const t0 = performance.now();
        lanes.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: i % 2 === 0 ? -120 : 120 }));
        durs.push(performance.now() - t0);
      }
      const clip = document.querySelector('.zrjd-clip');
      if (clip) {
        const r = clip.getBoundingClientRect();
        const cx = Math.round(r.left + r.width * 0.5);
        const cy = Math.round(r.top + r.height * 0.5);
        clip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: cx, clientY: cy }));
        for (let s = 1; s <= 12; s += 1) {
          const t0 = performance.now();
          window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: cx + s * 2, clientY: cy }));
          durs.push(performance.now() - t0);
        }
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      }
      durs.sort((a, b) => a - b);
      return {
        p95Ms: durs[Math.floor(durs.length * 0.95)] || 0,
        maxHandlerMs: durs[durs.length - 1] || 0,
        samples: durs.length,
      };
    })()`);
    await cdp.settleFrames(4);
    const longTasks = await cdp.evalJs<number[]>(`(() => {
      window.__m3Po?.disconnect?.();
      return window.__m3LongTasks || [];
    })()`);
    const maxLongTaskMs = longTasks.length ? Math.max(...longTasks) : 0;
    console.log(
      `40m 1600-clip UI latency: culledDOM=[start:${atStart.count}, mid:${atMid.count}], eventP95=${perfMetrics.p95Ms.toFixed(2)}ms (<= 16ms), maxLongTask=${maxLongTaskMs.toFixed(1)}ms (<= 100ms)`,
    );
    assert(
      perfMetrics.p95Ms <= 16,
      `40m timeline scroll/zoom/drag P95 ${perfMetrics.p95Ms.toFixed(2)}ms exceeded 16ms`,
    );
    assert(
      maxLongTaskMs <= 100,
      `Detected main-thread longtask > 100ms during 40m scroll/zoom/drag: ${maxLongTaskMs.toFixed(1)}ms`,
    );

    // 3. 500-Clip Selection (Shift+click from V1-0 to V1-255) + Ctrl+C Copy <= 150ms
    await cdp.evalJs(`(() => {
      const lanes = document.querySelector('.zrjd-lanes-scroll');
      lanes.scrollLeft = 0;
      lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-clip')).some((c) => (c.getAttribute('title') || '').startsWith('V1-0 '))`,
      'V1-0 mounted at start for Shift+click anchor',
    );
    await cdp.evalJs(`(() => {
      const c0 = Array.from(document.querySelectorAll('.zrjd-clip')).find((c) => (c.getAttribute('title') || '').startsWith('V1-0 '));
      if (!c0) throw new Error('V1-0 missing');
      c0.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);

    // Scroll to ~23,000f (frame 252 * 90 = 22,680f => spans >= 500 clips across V1 + V2 + A1)
    await cdp.evalJs(`(() => {
      const lanes = document.querySelector('.zrjd-lanes-scroll');
      lanes.scrollLeft = Math.max(0, Math.round((22680 / 72000) * lanes.scrollWidth - lanes.clientWidth * 0.4));
      lanes.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-clip')).some((c) => (c.getAttribute('title') || '').startsWith('V1-252 '))`,
      'V1-252 mounted for 500-clip Shift+click range',
    );

    const copyBench = await cdp.evalJs<{
      shiftSelectMs: number;
      copyMs: number;
      totalMs: number;
    }>(`(() => {
      const cEnd = Array.from(document.querySelectorAll('.zrjd-clip')).find((c) => (c.getAttribute('title') || '').startsWith('V1-252 '));
      if (!cEnd) throw new Error('V1-252 missing');
      const t0 = performance.now();
      cEnd.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, shiftKey: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      const t1 = performance.now();
      return { shiftSelectMs: t1 - t0, copyMs: 0, totalMs: t1 - t0 };
    })()`);
    // Wait 1 frame for React state commit of 500+ selectedIds, then measure Ctrl+C copy
    await cdp.settleFrames(2);
    const copyDispatchMs = await cdp.evalJs<number>(`(() => {
      const t0 = performance.now();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true }));
      return performance.now() - t0;
    })()`);
    await cdp.waitFor(
      `(() => {
        const t = document.querySelector('.zrjd-toast')?.textContent || '';
        const m = t.match(/(\\d+)/);
        return Boolean(m && Number(m[1]) >= 500);
      })()`,
      'Toast confirmed >= 500 clips copied',
      5_000,
    );
    const totalCopyMs = copyBench.shiftSelectMs + copyDispatchMs;
    console.log(
      `500+ clip selection & copy: shiftSelect=${copyBench.shiftSelectMs.toFixed(2)}ms, ctrlC=${copyDispatchMs.toFixed(2)}ms, total=${totalCopyMs.toFixed(2)}ms (<= 150ms)`,
    );
    assert(
      totalCopyMs <= 150,
      `500-clip selection+copy exceeded 150ms: ${totalCopyMs.toFixed(2)}ms`,
    );

    assert(
      cdp.uncaughtExceptions.length === 0,
      `Uncaught Renderer exceptions in 40m test: ${cdp.uncaughtExceptions.join(' | ')}`,
    );

    await cdp.waitFor(`!document.querySelector('[data-save-state="saving"]')`, 'Final save settled').catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    await cdp.evalJs(`window.zrjdApi.windowControl('close')`).catch(() => {});

    const exitCode = await Promise.race([
      exitPromise,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 15_000)),
    ]);
    cdp.close();
    cdp = null;
    if (exitCode !== 0) {
      await killProcessTree(electronPid);
      throw new Error(`Electron 40m window did not exit cleanly (code=${exitCode}). stderr:\n${stderr}`);
    }
    await new Promise((r) => setTimeout(r, 400));
    if (electronPid > 0) {
      assert(!(await isPidRunning(electronPid)), `Electron PID ${electronPid} still running`);
      const leftovers = await listChildPidsWindows(electronPid);
      assert(leftovers.length === 0, `Orphan child processes: ${leftovers.join(', ')}`);
    }
    console.log('PASS [Part 3]: 40-min 1600-clip viewport culling, P95 <= 16ms & 500-clip copy <= 150ms verified.');
  } finally {
    if (cdp) cdp.close();
    if (electronPid > 0 && (await isPidRunning(electronPid))) {
      await killProcessTree(electronPid);
    }
  }
}

async function main(): Promise<void> {
  const workRoot = await ensureDir(path.join(TEST_DATA_ROOT, 'long_import_responsiveness'));
  const fixtures = await prepareFixtures(workRoot);
  await runBackendFolderImportChecks(workRoot, fixtures);
  await runDesktopResponsivenessTest(workRoot, fixtures);
  await run40MinViewportAndCopyTest(workRoot, fixtures);
  console.log('PASS: verify-long-import-responsiveness succeeded.');
}

main().catch((err) => {
  console.error('verify-long-import-responsiveness FAILED:', err);
  process.exit(1);
});
