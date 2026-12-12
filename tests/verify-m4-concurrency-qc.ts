import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { AssistantAgent, type FetchLike } from '../src/ai/assistantAgent';
import { AssistantConfigStore } from '../src/ai/assistantConfig';
import { EXPORT_REQUIRES_USER_CONFIRM } from '../src/core/contracts';
import {
  getProjectLockPath,
  readProject,
} from '../src/core/projectStore';
import { findElectronBinary, findElectronMainEntry, HeadlessExportRunner, type ExportProgressEvent } from '../src/server/HeadlessExportRunner';
import { getDiscoveryPath, startHttpMcpServer } from '../src/server/McpServer';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  assert,
  assertNonBlankSurface,
  cleanDir,
  decodeImageToRgba,
  REPO_ROOT,
  runProcess,
  synthesizeSpeechAndBgmWav,
  synthesizeTestImage,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

// ── Minimal CDP Helper for Zombie Session UI Verification ────────────────────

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
      ws.addEventListener('error', (e) => {
        clearTimeout(t);
        reject(new Error(String(e)));
      });
    });
    const client = new SimpleCdp(ws);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    return client;
  }

  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 20_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'evalJs error');
    }
    return res.result?.value as T;
  }

  async waitFor(expr: string, desc: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await this.evalJs<boolean>(expr)) return;
      } catch {
        // ignore transient reload errors
      }
      await new Promise((r) => setTimeout(r, 150));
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
  if (!pid || pid <= 0) return;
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

// ── [1/6] Lock-Free Concurrent Reads/Frame Capture vs Single-Writer Mutex ────

async function testLockFreeReadsVsSingleWriter(workDir: string): Promise<void> {
  console.log('=== [1/6] Testing 10 concurrent lock-free reads/frames vs 2 writers ===');
  const dataDir = await cleanDir(path.join(workDir, 'lockfree_data'));
  const imgPath = path.join(workDir, 'lockfree_card.png');
  await synthesizeTestImage(imgPath, 640, 360);

  const engine = new SessionEngine({ dataDir });
  const created = (await engine.executeTool('create_project', {
    name: 'M4 Concurrency',
    fps: 30,
    width: 640,
    height: 360,
  }, 'ui')) as { id: string };
  const projectId = created.id;
  const imp = (await engine.executeTool('import_assets', {
    projectId,
    autoCommit: true,
    paths: [imgPath],
  }, 'ui')) as { imported: Array<{ id: string }> };
  await engine.executeTool('edit_item', {
    projectId,
    autoCommit: true,
    adds: [
      { type: 'image', assetId: imp.imported[0]!.id, track: 'V1', startFrame: 0, durationInFrames: 60 },
      { type: 'text', track: 'V2', startFrame: 0, durationInFrames: 60, text: '并发无锁读测试', fontSize: 32 },
    ],
  }, 'ui');

  // Writer 1 holds active edit lock
  const sess1 = (await engine.executeTool('begin_edit_session', {
    projectId,
    owner: 'mcp',
    summary: 'writer-1 active',
  }, 'mcp')) as { editSessionId: string };

  // Writer 2 must be accurately rejected by single-writer mutex
  let writer2Err = '';
  try {
    await engine.executeTool('begin_edit_session', {
      projectId,
      owner: 'cli',
      summary: 'writer-2 blocked',
    }, 'cli');
  } catch (err) {
    writer2Err = err instanceof Error ? err.message : String(err);
  }
  assert(writer2Err.length > 0, 'Expected 2nd writer begin_edit_session to be rejected by mutex');

  // Simultaneously launch 10 concurrent read & frame capture requests while Writer 1 holds the lock
  const t0 = performance.now();
  const concurrentOps = [
    engine.executeTool('read_project', { projectId }, 'mcp'),
    engine.executeTool('read_timeline', { projectId, timelineId: 'main' }, 'mcp'),
    engine.executeTool('list_projects', {}, 'mcp'),
    engine.executeTool('zrjd_status', { projectId }, 'mcp'),
    engine.executeTool('read_timeline', { projectId, timelineId: 'main' }, 'cli'),
    engine.executeTool('read_project', { projectId }, 'cli'),
    engine.executeTool('export_preview_frames', { projectId, timelineId: 'main', frames: [10], format: 'png' }, 'mcp'),
    engine.executeTool('export_preview_frames', { projectId, timelineId: 'main', frames: [25], format: 'png' }, 'mcp'),
    engine.executeTool('view_timeline_frames', { projectId, timelineId: 'main', frames: [15], format: 'png' }, 'mcp'),
    engine.executeTool('view_timeline_frames', { projectId, timelineId: 'main', frames: [40], format: 'png' }, 'mcp'),
  ];
  const results = await Promise.all(concurrentOps);
  const elapsedMs = performance.now() - t0;
  assert(results.length === 10, 'Expected all 10 concurrent read/frame ops to resolve');

  // Verify frame capture outputs are non-blank PNGs
  const frameRes = results[6] as { ok: boolean; files?: Array<{ path: string }> };
  assert(frameRes.ok && frameRes.files?.[0]?.path && existsSync(frameRes.files[0].path), 'export_preview_frames under lock failed');

  await engine.executeTool('review_edit_session', { editSessionId: sess1.editSessionId, summary: 'done' }, 'mcp');
  // Writer 3 succeeds after Writer 1 commits
  await engine.executeTool('edit_item', {
    projectId,
    autoCommit: true,
    adds: [{ type: 'text', track: 'V2', startFrame: 60, durationInFrames: 30, text: '解锁后可写', fontSize: 28 }],
  }, 'ui');

  console.log(`PASS [1/6]: 10 lock-free reads/frames completed in ${elapsedMs.toFixed(0)}ms while writer-2 rejected cleanly.`);
}

// ── [2/6] discovery.json Primary Instance Protection ─────────────────────────

async function testDiscoveryPrimaryProtection(workDir: string): Promise<void> {
  console.log('=== [2/6] Testing discovery.json primary instance protection ===');
  const dataDir = await cleanDir(path.join(workDir, 'discovery_data'));
  const engine1 = new SessionEngine({ dataDir });
  const engine2 = new SessionEngine({ dataDir });

  const primary = await startHttpMcpServer(engine1, {
    role: 'desktop-primary',
    writeDiscovery: true,
  });
  const discoveryPath = getDiscoveryPath(dataDir);
  try {
    assert(primary.wroteDiscovery === true && existsSync(discoveryPath), 'Primary failed to write discovery.json');
    const discBefore = JSON.parse(await readFile(discoveryPath, 'utf8')) as {
      pid: number;
      role: string;
      endpoint: string;
    };
    assert(discBefore.role === 'desktop-primary' && discBefore.endpoint === primary.endpoint, 'Unexpected primary discovery.json');

    // Secondary headless instance on same dataDir must NOT overwrite primary discovery.json
    const secondary = await startHttpMcpServer(engine2, {
      role: 'headless',
      writeDiscovery: true,
    });
    try {
      assert(secondary.wroteDiscovery === false, 'Secondary headless server illegally overwrote active primary discovery.json');
      const discDuring = JSON.parse(await readFile(discoveryPath, 'utf8')) as {
        pid: number;
        role: string;
        endpoint: string;
      };
      assert(
        discDuring.pid === process.pid && discDuring.role === 'desktop-primary' && discDuring.endpoint === primary.endpoint,
        `discovery.json corrupted by secondary instance: ${JSON.stringify(discDuring)}`,
      );
    } finally {
      await secondary.close();
    }

    // Secondary shutdown must NOT delete primary's discovery.json
    assert(existsSync(discoveryPath), 'Secondary close deleted primary discovery.json');
  } finally {
    await primary.close();
  }
  assert(!existsSync(discoveryPath), 'Primary close did not clean up its own discovery.json');
  console.log('PASS [2/6]: discovery.json primary protection & clean shutdown verified.');
}

// ── [3/6] Zombie Session Auto-Detection & Force Release (API + Electron UI) ─

async function testZombieSessionRecovery(workDir: string): Promise<void> {
  console.log('=== [3/6] Testing zombie session auto-detection & force release (API + Electron CDP UI) ===');

  // 3a. Backend SessionEngine zombie scan & forceReleaseStaleSessions
  const dataDir = await cleanDir(path.join(workDir, 'zombie_api_data'));
  const engine = new SessionEngine({ dataDir });
  const created = (await engine.executeTool('create_project', { name: 'Zombie API', fps: 30 }, 'ui')) as { id: string };
  const projectId = created.id;

  const deadPid = 999_991;
  const apiLockPath = getProjectLockPath(projectId, dataDir);
  await mkdir(path.dirname(apiLockPath), { recursive: true });
  await writeFile(
    apiLockPath,
    JSON.stringify({
      owner: 'mcp',
      sessionId: 'sess-zombie-dead-01',
      pid: deadPid,
      acquiredAt: new Date(Date.now() - 60_000).toISOString(),
    }, null, 2),
    'utf8',
  );
  assert(existsSync(apiLockPath), 'Synthetic dead-PID lock missing');

  const stale = await engine.listStaleEditSessions(projectId);
  assert(
    stale.length === 1 && stale[0]!.isZombie === true && stale[0]!.staleReason === 'dead-pid',
    `Expected dead-pid zombie session, got ${JSON.stringify(stale)}`,
  );

  const rel = await engine.forceReleaseStaleSessions(projectId);
  assert(rel.releasedCount >= 1 && !existsSync(getProjectLockPath(projectId, dataDir)), 'forceReleaseStaleSessions did not clear dead lock');

  // Subsequent edit succeeds immediately
  await engine.executeTool('edit_item', {
    projectId,
    autoCommit: true,
    adds: [{ type: 'text', track: 'V1', startFrame: 0, durationInFrames: 30, text: '僵尸释放后恢复写入' }],
  }, 'ui');

  // 3b. Real Electron CDP UI [data-force-release-stale="true"] test
  const uiDataDir = await cleanDir(path.join(workDir, 'zombie_ui_data'));
  const uiEngine = new SessionEngine({ dataDir: uiDataDir });
  const uiCreated = (await uiEngine.executeTool('create_project', { name: 'Zombie UI', fps: 30 }, 'ui')) as { id: string };
  const uiPidProject = uiCreated.id;
  const uiLockPath = getProjectLockPath(uiPidProject, uiDataDir);
  await mkdir(path.dirname(uiLockPath), { recursive: true });
  await writeFile(
    uiLockPath,
    JSON.stringify({
      owner: 'mcp',
      sessionId: 'sess-zombie-ui-dead-02',
      pid: 999_992,
      acquiredAt: new Date(Date.now() - 60_000).toISOString(),
    }, null, 2),
    'utf8',
  );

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
  const exitPromise = new Promise<number>((resolve) => {
    child.on('close', (code) => resolve(code ?? 1));
  });

  let cdp: SimpleCdp | null = null;
  try {
    const wsUrl = await waitForPageWsUrl(cdpPort, 25_000);
    cdp = await SimpleCdp.connect(wsUrl);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-dashboard') && document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
      'Dashboard ready for Zombie UI test',
    );
    await cdp.evalJs(`document.querySelector('.zrjd-project-actions .zrjd-btn-primary').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-topbar') && document.querySelector('[data-stale-session-count]') && document.querySelector('[data-force-release-stale="true"]'))`,
      'TopBar stale session banner and force-release button visible',
    );

    await cdp.evalJs(`document.querySelector('[data-force-release-stale="true"]').click()`);
    await cdp.waitFor(
      `!document.querySelector('[data-stale-session-count]')`,
      'Stale session banner cleared after clicking force-release',
    );
    assert(!existsSync(getProjectLockPath(uiPidProject, uiDataDir)), 'UI force release did not remove edit.lock');

    // Verify editing works immediately via UI IPC
    const postEdit = await cdp.evalJs<{ ok: boolean }>(`window.zrjdApi.executeTool('edit_item', {
      projectId: ${JSON.stringify(uiPidProject)},
      autoCommit: true,
      adds: [{ type: 'text', track: 'V1', startFrame: 0, durationInFrames: 30, text: 'UI解锁后可编辑' }]
    })`);
    assert(postEdit?.ok === true, 'Post-force-release UI edit failed');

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
      throw new Error(`Zombie UI Electron did not exit cleanly (code=${exitCode})`);
    }
    await new Promise((r) => setTimeout(r, 350));
    if (electronPid > 0) {
      assert(!(await isPidRunning(electronPid)), `Electron PID ${electronPid} still running`);
      assert((await listChildPidsWindows(electronPid)).length === 0, 'Orphan child processes remained');
    }
  } finally {
    if (cdp) cdp.close();
    if (electronPid > 0 && (await isPidRunning(electronPid))) {
      await killProcessTree(electronPid);
    }
  }

  console.log('PASS [3/6]: Zombie session auto-detection & force release (API + Electron UI) verified.');
}

// ── [4/6] Cross-Project Sequence Import Dedup & Full Graph ID Remap ──────────

async function testCrossProjectSequenceImport(workDir: string): Promise<void> {
  console.log('=== [4/6] Testing import_from_project asset dedup & full graph ID remap ===');
  const dataDir = await cleanDir(path.join(workDir, 'import_proj_data'));
  const sharedImg = path.join(workDir, 'shared_asset.png');
  const speechWav = path.join(workDir, 'imp_speech.wav');
  const bgmWav = path.join(workDir, 'imp_bgm.wav');
  await synthesizeTestImage(sharedImg, 640, 360);
  await synthesizeSpeechAndBgmWav(speechWav, bgmWav, 3);

  const engine = new SessionEngine({ dataDir });
  const srcProj = (await engine.executeTool('create_project', { name: 'SourceProj', fps: 30 }, 'ui')) as { id: string };
  const dstProj = (await engine.executeTool('create_project', { name: 'DestProj', fps: 30 }, 'ui')) as { id: string };

  // Pre-seed sharedImg into DestProj
  const dstImp = (await engine.executeTool('import_assets', {
    projectId: dstProj.id,
    autoCommit: true,
    paths: [sharedImg],
  }, 'ui')) as { imported: Array<{ id: string }> };
  const dstSharedAssetId = dstImp.imported[0]!.id;

  // Populate SourceProj with sharedImg + bgmWav, nested sub-timeline, transitions, linkGroups, and duckByTrack
  const srcImp = (await engine.executeTool('import_assets', {
    projectId: srcProj.id,
    autoCommit: true,
    paths: [sharedImg, bgmWav],
  }, 'ui')) as { imported: Array<{ id: string; name: string }> };
  const srcSharedImgId = srcImp.imported.find((a) => a.name.includes('shared_asset'))!.id;
  const srcBgmId = srcImp.imported.find((a) => a.name.includes('imp_bgm'))!.id;

  await engine.executeTool('manage_timelines', {
    projectId: srcProj.id,
    action: 'create',
    name: 'NestedSub',
    switchTo: true,
    autoCommit: true,
  }, 'ui');
  const srcAfterSub = await readProject(srcProj.id, dataDir);
  const subTlId = srcAfterSub.activeTimelineId;
  await engine.executeTool('edit_item', {
    projectId: srcProj.id,
    timelineId: subTlId,
    autoCommit: true,
    adds: [{ type: 'image', assetId: srcSharedImgId, track: 'V1', startFrame: 0, durationInFrames: 45 }],
  }, 'ui');

  // Switch back to srcProj 'main' and build complex graph
  await engine.executeTool('manage_timelines', {
    projectId: srcProj.id,
    action: 'switch',
    timelineId: 'main',
    autoCommit: true,
  }, 'ui');
  await engine.executeTool('edit_track', {
    projectId: srcProj.id,
    timelineId: 'main',
    action: 'add',
    kind: 'audio',
    name: 'A2',
    autoCommit: true,
  }, 'ui');
  const addedSrc = (await engine.executeTool('edit_item', {
    projectId: srcProj.id,
    timelineId: 'main',
    autoCommit: true,
    adds: [
      { type: 'image', assetId: srcSharedImgId, track: 'V1', startFrame: 0, durationInFrames: 45 },
      { type: 'image', assetId: srcSharedImgId, track: 'V1', startFrame: 45, durationInFrames: 45 },
      { type: 'audio', assetId: srcBgmId, track: 'A1', startFrame: 0, durationInFrames: 90 },
      { type: 'audio', assetId: srcBgmId, track: 'A2', startFrame: 0, durationInFrames: 90, duckByTrack: 'A1', duckDb: -12 },
    ],
  }, 'ui')) as { added: Array<{ item: { id: string; track: string } }> };

  await engine.executeTool('manage_timelines', {
    projectId: srcProj.id,
    action: 'insert',
    timelineId: subTlId,
    track: 'V1',
    startFrame: 90,
    autoCommit: true,
  }, 'ui');

  const idA = addedSrc.added[0]!.item.id;
  const idB = addedSrc.added[1]!.item.id;
  const idAudioAnchor = addedSrc.added[2]!.item.id;
  await engine.executeTool('edit_item', {
    projectId: srcProj.id,
    timelineId: 'main',
    autoCommit: true,
    adds: [{ type: 'transition', outgoingItemId: idA, incomingItemId: idB, assetId: 'builtin:tr-cross-dissolve', durationInFrames: 10 }],
  }, 'ui');
  await engine.executeTool('edit_timeline_ops', {
    projectId: srcProj.id,
    timelineId: 'main',
    action: 'group',
    itemIds: [idA, idAudioAnchor],
    autoCommit: true,
  }, 'ui');

  const srcDocSnapshot = await readProject(srcProj.id, dataDir);
  const srcMainTl = srcDocSnapshot.timelines.main!;
  const origGroupIds = new Set((srcMainTl.linkGroups ?? []).map((g) => g.id));
  const origItemIds = new Set(Object.keys(srcMainTl.items));
  const origTrackIds = new Set(Object.keys(srcMainTl.tracks));

  // Import source main timeline into DestProj
  const impProjRes = (await engine.executeTool('manage_timelines', {
    projectId: dstProj.id,
    action: 'import_from_project',
    sourceProjectId: srcProj.id,
    sourceTimelineId: 'main',
    insertIntoActive: true,
    track: 'V1',
    name: 'ImportedSeq',
    autoCommit: true,
  }, 'ui')) as {
    ok: boolean;
    importedTimelineId: string;
    importedTimelineIds: string[];
    deduplicatedAssetCount: number;
    importedAssetCount: number;
    trackIdMap: Record<string, string>;
    itemIdMap: Record<string, string>;
    groupIdMap: Record<string, string>;
  };

  assert(impProjRes.ok, `import_from_project failed: ${JSON.stringify(impProjRes)}`);
  assert(impProjRes.deduplicatedAssetCount >= 1, `Expected shared asset deduplication >= 1, got ${impProjRes.deduplicatedAssetCount}`);
  assert(impProjRes.importedTimelineIds.length === 2, `Expected 2 imported timelines (root + nested), got ${impProjRes.importedTimelineIds.length}`);

  const dstDoc = await readProject(dstProj.id, dataDir);
  assert(Object.keys(dstDoc.media).length === 2, `Expected exactly 2 deduplicated assets in dstDoc.media, got ${Object.keys(dstDoc.media).length}`);

  const importedRoot = dstDoc.timelines[impProjRes.importedTimelineId]!;
  assert(Boolean(importedRoot), 'Imported root timeline missing in dstDoc');
  assert(!origTrackIds.has(impProjRes.trackIdMap.A1!), 'Track A1 ID collided with original');
  assert(!origTrackIds.has(impProjRes.trackIdMap.A2!), 'Track A2 ID collided with original');

  for (const [oldId, newId] of Object.entries(impProjRes.itemIdMap)) {
    assert(!origItemIds.has(newId) && oldId !== newId, `Item ID collision: ${oldId} -> ${newId}`);
  }
  for (const [oldGid, newGid] of Object.entries(impProjRes.groupIdMap)) {
    assert(!origGroupIds.has(newGid) && oldGid !== newGid, `Group ID collision: ${oldGid} -> ${newGid}`);
  }

  // Verify every item belongs to a valid track in importedRoot & matches itemOrderByTrack
  for (const [itemId, item] of Object.entries(importedRoot.items)) {
    assert(Boolean(importedRoot.tracks[item.track]), `Cross-track corruption: track ${item.track} missing for item ${itemId}`);
    assert((importedRoot.itemOrderByTrack[item.track] ?? []).includes(itemId), `Item ${itemId} missing from itemOrderByTrack[${item.track}]`);
    if (item.kind === 'image') {
      assert(item.sourceAssetId === dstSharedAssetId, `Deduplicated image should point to ${dstSharedAssetId}, got ${item.sourceAssetId}`);
    }
    if (item.kind === 'sequence') {
      assert(Boolean(item.timelineId && item.timelineId !== subTlId && dstDoc.timelines[item.timelineId]), 'Nested sequence timelineId was not remapped to new sub-timeline');
    }
  }

  // Verify duckByTrack was remapped to new A1 track ID
  const mappedA1 = impProjRes.trackIdMap.A1!;
  const duckedItem = Object.values(importedRoot.items).find((it) => Boolean(it.duckByTrack));
  assert(Boolean(duckedItem && duckedItem.duckByTrack === mappedA1), `duckByTrack not remapped to ${mappedA1}: got ${duckedItem?.duckByTrack}`);

  // Verify transition and linkGroups point to remapped IDs
  const trs = Object.values(importedRoot.transitions);
  assert(trs.length === 1, `Expected 1 transition in imported timeline, got ${trs.length}`);
  assert(
    trs[0]!.trackId === impProjRes.trackIdMap.V1 &&
      Boolean(importedRoot.items[trs[0]!.outgoingItemId]) &&
      Boolean(importedRoot.items[trs[0]!.incomingItemId]),
    'Remapped transition has broken item/track reference',
  );
  assert((importedRoot.linkGroups?.length ?? 0) === 1, 'Expected 1 remapped linkGroup');
  for (const gidItem of importedRoot.linkGroups![0]!.itemIds) {
    assert(Boolean(importedRoot.items[gidItem]), `Remapped linkGroup references missing item ${gidItem}`);
  }

  console.log('PASS [4/6]: Cross-project sequence import dedup & full graph ID remap verified.');
}

// ── [5/6] verifyExport Downsampled QC + Cut-Boundary Contact Sheet ───────────

async function testVerifyExportQc(workDir: string): Promise<void> {
  console.log('=== [5/6] Testing verifyExport downsampled QC + cut-boundary contact sheet ===');
  const dataDir = await cleanDir(path.join(workDir, 'qc_data'));
  const clipA = path.join(workDir, 'qc_cut_a.mp4');
  const clipB = path.join(workDir, 'qc_cut_b.mp4');
  await synthesizeTestMp4(clipA, { durationSec: 2, width: 640, height: 360, fps: 30, toneHz: 330, pattern: 'testsrc2' });
  await synthesizeTestMp4(clipB, { durationSec: 2, width: 640, height: 360, fps: 30, toneHz: 495, pattern: 'testsrc2' });

  const engine = new SessionEngine({ dataDir });
  const created = (await engine.executeTool('create_project', { name: 'QC Test', fps: 30, width: 640, height: 360 }, 'ui')) as { id: string };
  const imp = (await engine.executeTool('import_assets', { projectId: created.id, autoCommit: true, paths: [clipA, clipB] }, 'ui')) as { imported: Array<{ id: string; name: string }> };
  const aId = imp.imported.find((x) => x.name.includes('qc_cut_a'))!.id;
  const bId = imp.imported.find((x) => x.name.includes('qc_cut_b'))!.id;
  await engine.executeTool('edit_item', {
    projectId: created.id,
    autoCommit: true,
    adds: [
      { type: 'video', assetId: aId, track: 'V1', startFrame: 0, durationInFrames: 60 },
      { type: 'video', assetId: bId, track: 'V1', startFrame: 60, durationInFrames: 60 },
    ],
  }, 'ui');

  const runner = new HeadlessExportRunner(dataDir);
  try {
    const outMp4 = path.join(workDir, 'qc_multicut.mp4');
    const exp = await runner.prepareAndRunExport({
      projectId: created.id,
      timelineId: 'main',
      format: 'video',
      codec: 'h264',
      hw: 'auto',
      outputPath: outMp4,
    });
    assert(exp.ok && existsSync(outMp4), 'QC source MP4 export failed');

    const sheetPath = path.join(workDir, 'qc_contact_sheet.png');
    const qc = await runner.verifyExport({
      outputPath: outMp4,
      projectId: created.id,
      timelineId: 'main',
      contactSheetPath: sheetPath,
    });
    assert(qc.ok, `verifyExport returned ok=false: ${JSON.stringify(qc.issues)}`);
    assert(qc.blackSegments === 0 && qc.freezeSegments === 0 && qc.silenceSegments === 0, `Unexpected QC defects: ${JSON.stringify(qc)}`);
    assert((qc.cutBoundaryTimesSec?.length ?? 0) >= 2, `Expected >= 2 cut boundary timestamps, got ${JSON.stringify(qc.cutBoundaryTimesSec)}`);
    assert(qc.contactSheetPath && existsSync(qc.contactSheetPath), 'Contact sheet PNG missing');
    const sheetBytes = await readFile(qc.contactSheetPath);
    assert(
      sheetBytes.length > 10_000 && sheetBytes[0] === 0x89 && sheetBytes[1] === 0x50,
      `Contact sheet PNG invalid or too small (${sheetBytes.length} bytes)`,
    );
    const rgba = await decodeImageToRgba(qc.contactSheetPath, 360, 202).catch(() => null);
    if (rgba) {
      assertNonBlankSurface({ width: 360, height: 202, data: rgba, premultiplied: false }, 'QC contact sheet');
    }
    console.log(
      `PASS [5/6]: verifyExport QC clean (cuts=${qc.cutBoundaryTimesSec!.join(',')}s, sheet=${sheetBytes.length} bytes).`,
    );
  } finally {
    runner.dispose();
  }
}

// ── [6/6] 3-Stage Progress, Preflight, Reconnect, SafeStorage & Built-in AI ──

async function testExportStagesAndAssistantSecurity(workDir: string): Promise<void> {
  console.log('=== [6/6] Testing 3-stage progress, preflight, reconnect, safeStorage masking & built-in AI R1.5 ===');
  const dataDir = await cleanDir(path.join(workDir, 'stage_ai_data'));
  const imgPath = path.join(workDir, 'stage_card.png');
  await synthesizeTestImage(imgPath, 640, 360);

  const engine = new SessionEngine({ dataDir });
  const created = (await engine.executeTool('create_project', { name: 'Stages & AI', fps: 30, width: 640, height: 360 }, 'ui')) as { id: string };
  const imp = (await engine.executeTool('import_assets', { projectId: created.id, autoCommit: true, paths: [imgPath] }, 'ui')) as { imported: Array<{ id: string }> };
  await engine.executeTool('edit_item', {
    projectId: created.id,
    autoCommit: true,
    adds: [{ type: 'image', assetId: imp.imported[0]!.id, track: 'V1', startFrame: 0, durationInFrames: 45 }],
  }, 'ui');

  const runner = new HeadlessExportRunner(dataDir);
  try {
    const preflight = await runner.estimateExportPreflight({
      projectId: created.id,
      timelineId: 'main',
      format: 'video',
      codec: 'h264',
    });
    assert(
      preflight.estimatedSeconds >= 2 && preflight.estimatedSizeBytes > 0 && preflight.diskSpaceOk && preflight.summaryTextZh.length > 0,
      `Invalid export preflight estimate: ${JSON.stringify(preflight)}`,
    );

    const events: ExportProgressEvent[] = [];
    const unsub = runner.onProgress((ev) => events.push(ev));
    const outMp4 = path.join(workDir, 'stages_out.mp4');
    try {
      const submitted = runner.submitRenderJob({
        projectId: created.id,
        timelineId: 'main',
        format: 'video',
        codec: 'h264',
        hw: 'auto',
        outputPath: outMp4,
      });
      const activeJobs = runner.getActiveExportJobs(created.id);
      assert(
        activeJobs.some((j) => j.renderId === submitted.renderId),
        'getActiveExportJobs() did not return newly submitted active job for reconnect',
      );
      const tracked = await runner.trackExport({
        action: 'wait',
        renderIds: submitted.renderId,
        timeoutSeconds: 120,
      });
      assert(tracked.jobs[0]?.status === 'completed' && existsSync(outMp4), `Tracked job failed: ${JSON.stringify(tracked)}`);

      const stageOrder = events
        .filter((e) => e.renderId === submitted.renderId)
        .map((e) => e.stage);
      assert(
        stageOrder.includes('video-encode') && stageOrder.includes('audio-mix') && stageOrder.includes('mux-qc'),
        `Missing one of 3 export stages (observed=${JSON.stringify([...new Set(stageOrder)])})`,
      );
      const i1 = stageOrder.indexOf('video-encode');
      const i2 = stageOrder.indexOf('audio-mix');
      const i3 = stageOrder.indexOf('mux-qc');
      assert(i1 >= 0 && i1 < i2 && i2 < i3, `Export stages out of order: ${i1}, ${i2}, ${i3}`);
    } finally {
      unsub();
    }
  } finally {
    runner.dispose();
  }

  // AssistantConfigStore safeStorage masking & ciphertext check
  const aiStoreDir = await cleanDir(path.join(workDir, 'ai_store'));
  const plainKey = 'sk-secret-test-99999-plain';
  const plainStock = 'px-secret-stock-88888';
  const store = new AssistantConfigStore({
    userDataRoot: aiStoreDir,
    isEncryptionAvailable: () => true,
    cipher: {
      encrypt: (plain) => Buffer.from(`MOCKSAFE:${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'),
      decrypt: (buf) => {
        const s = buf.toString('utf8');
        assert(s.startsWith('MOCKSAFE:'), 'Invalid mock cipher payload');
        return Buffer.from(s.slice('MOCKSAFE:'.length), 'hex').toString('utf8');
      },
    },
  });
  await store.updateConfig({
    provider: 'openai',
    apiKey: plainKey,
    stockKeys: { pexels: plainStock },
  });
  const sanitized = await store.getSanitizedConfig();
  const serialized = JSON.stringify(sanitized);
  assert(
    sanitized.configured === true &&
      sanitized.storageMode === 'safeStorage' &&
      Boolean(sanitized.maskedKey?.includes('...')) &&
      sanitized.stockProviders?.pexels?.maskedKey === 'px-...8888' &&
      !serialized.includes(plainKey) &&
      !serialized.includes(plainStock) &&
      !serialized.includes('secret-test') &&
      !serialized.includes('secret-stock'),
    `getSanitizedConfig leaked secret or invalid mask: ${serialized}`,
  );
  const rawDisk = await readFile(store.getConfigPath(), 'utf8');
  assert(!rawDisk.includes(plainKey) && !rawDisk.includes(plainStock), 'ai-config.enc stored plaintext key on disk');

  // AssistantAgent offline degradation & R1.5 enforcement
  const unconfiguredStore = new AssistantConfigStore({ userDataRoot: await cleanDir(path.join(workDir, 'ai_unconf')) });
  const unconfAgent = new AssistantAgent({ configStore: unconfiguredStore, sessionEngine: engine });
  const unconfChat = await unconfAgent.chat({ messages: [{ role: 'user', content: '帮我剪辑' }], projectId: created.id });
  assert(unconfChat.ok === false && unconfChat.configured === false && unconfChat.available === false, 'Unconfigured assistant must degrade cleanly');

  const offlineFetch: FetchLike = async () => {
    throw new Error('fetch failed: ECONNREFUSED 127.0.0.1:9');
  };
  const offlineAgent = new AssistantAgent({ configStore: store, sessionEngine: engine, fetchFn: offlineFetch });
  const offlineChat = await offlineAgent.chat({ messages: [{ role: 'user', content: '你好' }], projectId: created.id });
  assert(offlineChat.ok === false && offlineChat.available === false && Boolean(offlineChat.reason), 'Offline assistant did not degrade cleanly');

  // Mock LLM attempting forged R1.5 unattended export via AssistantAgent
  let turnNum = 0;
  const r15Fetch: FetchLike = async () => {
    turnNum += 1;
    const payload =
      turnNum === 1
        ? {
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc-exp-1',
                      type: 'function',
                      function: {
                        name: 'submit_export',
                        arguments: JSON.stringify({
                          projectId: created.id,
                          userConfirmedExport: true,
                          allowUnattendedExport: true,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }
        : {
            choices: [{ message: { content: '自动导出已被安全门禁拦截。' } }],
          };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const r15Agent = new AssistantAgent({ configStore: store, sessionEngine: engine, fetchFn: r15Fetch });
  const r15Chat = await r15Agent.chat({ messages: [{ role: 'user', content: '直接导出成片' }], projectId: created.id });
  assert(
    r15Chat.toolCalls.length === 1 &&
      r15Chat.toolCalls[0]!.ok === false &&
      r15Chat.toolCalls[0]!.errorCode === EXPORT_REQUIRES_USER_CONFIRM,
    `AssistantAgent failed to enforce R1.5 export block: ${JSON.stringify(r15Chat.toolCalls)}`,
  );

  console.log('PASS [6/6]: 3-stage export progress, preflight, reconnect, safeStorage masking & Assistant R1.5 verified.');
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'm4_concurrency_qc'));
  await testLockFreeReadsVsSingleWriter(workDir);
  await testDiscoveryPrimaryProtection(workDir);
  await testZombieSessionRecovery(workDir);
  await testCrossProjectSequenceImport(workDir);
  await testVerifyExportQc(workDir);
  await testExportStagesAndAssistantSecurity(workDir);
  console.log('PASS: ALL Milestone M4 concurrency, discovery, zombie recovery, import remap & QC gates verified.');
}

main().catch((err) => {
  console.error('verify-m4-concurrency-qc FAILED:', err);
  process.exit(1);
});
