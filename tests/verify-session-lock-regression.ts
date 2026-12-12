import { existsSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { EXPORT_REQUIRES_USER_CONFIRM } from '../src/core/contracts';
import {
  getProjectJsonPath,
  getProjectLockPath,
  readProject,
} from '../src/core/projectStore';
import { probeMedia } from '../src/media/ffprobe';
import { getDiscoveryPath, startHttpMcpServer } from '../src/server/McpServer';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  assert,
  cleanDir,
  REPO_ROOT,
  runProcess,
  synthesizeSpeechAndBgmWav,
  TEST_DATA_ROOT,
} from './test-helpers';

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'session_lock_regression'));
  const cliEntry = path.join(REPO_ROOT, 'dist-cli', 'zrjd.mjs');
  assert(existsSync(cliEntry), `Built CLI missing at ${cliEntry}`);

  // ── 1. Stale PID recovery & concurrent edit.lock contention ─────────────────
  {
    const dataDir = path.join(workDir, 'lock_data');
    await cleanDir(dataDir);
    const engine = new SessionEngine({ dataDir });
    const created = (await engine.executeTool('create_project', {
      name: 'lock-regression',
      fps: 30,
      width: 1280,
      height: 720,
    })) as { id: string };
    const projectId = created.id;
    const lockPath = getProjectLockPath(projectId, dataDir);
    const jsonPath = getProjectJsonPath(projectId, dataDir);
    const initialJson = await readFile(jsonPath, 'utf8');

    // Stale dead-PID (999999) lock must reject begin_edit_session before explicit recovery
    await writeFile(
      lockPath,
      JSON.stringify(
        {
          owner: 'mcp',
          sessionId: 'sess-stale-999999',
          pid: 999999,
          acquiredAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );

    let rejectedBeforeRecovery = false;
    try {
      const res = (await engine.executeTool('begin_edit_session', {
        projectId,
        owner: 'mcp',
      })) as { editSessionId: string };
      await engine.executeTool('discard_edit_session', { editSessionId: res.editSessionId }).catch(() => {});
    } catch {
      rejectedBeforeRecovery = true;
    }
    assert(
      rejectedBeforeRecovery,
      'begin_edit_session must reject stale dead-PID edit.lock before recover_edit_session is called',
    );

    const rec = (await engine.executeTool('recover_edit_session', { projectId })) as {
      recovered?: boolean;
      reason?: string;
    };
    assert(rec.recovered === true && rec.reason === 'stale-pid', `Expected stale-pid recovery, got ${JSON.stringify(rec)}`);
    assert(!existsSync(lockPath), 'edit.lock must be removed after recover_edit_session');

    // Live-PID lock contention & force recovery
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    try {
      assert(sleeper.pid && sleeper.pid > 0, 'Failed to spawn sleeper');
      await writeFile(
        lockPath,
        JSON.stringify(
          {
            owner: 'cli',
            sessionId: 'sess-live-sleeper',
            pid: sleeper.pid,
            acquiredAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      );
      let liveRejected = false;
      try {
        await engine.executeTool('begin_edit_session', { projectId, owner: 'mcp' });
      } catch {
        liveRejected = true;
      }
      assert(liveRejected, 'begin_edit_session must reject live-PID edit.lock');
      const noForce = (await engine.executeTool('recover_edit_session', { projectId })) as {
        recovered?: boolean;
        reason?: string;
      };
      assert(noForce.recovered === false && noForce.reason === 'pid-alive', 'Expected pid-alive refusal');
      const forced = (await engine.executeTool('recover_edit_session', {
        projectId,
        force: true,
      })) as { recovered?: boolean; reason?: string };
      assert(forced.recovered === true && forced.reason === 'forced', 'Expected forced recovery');
    } finally {
      try {
        sleeper.kill();
      } catch {
        // ignore
      }
    }

    // Concurrent begin_edit_session across two separate SessionEngine instances
    const engineA = new SessionEngine({ dataDir });
    const engineB = new SessionEngine({ dataDir });
    const crossSettled = await Promise.allSettled([
      engineA.executeTool('begin_edit_session', { projectId, owner: 'mcp', summary: 'A' }),
      engineB.executeTool('begin_edit_session', { projectId, owner: 'cli', summary: 'B' }),
    ]);
    const crossWins = crossSettled.filter((s) => s.status === 'fulfilled');
    const crossFails = crossSettled.filter((s) => s.status === 'rejected');
    assert(
      crossWins.length === 1 && crossFails.length === 1,
      `Cross-engine concurrent begin_edit_session must have 1 win and 1 reject, got wins=${crossWins.length}, rejects=${crossFails.length}`,
    );
    const winEngine = crossSettled[0].status === 'fulfilled' ? engineA : engineB;
    const winSessId = (crossWins[0] as PromiseFulfilledResult<{ editSessionId: string }>).value.editSessionId;
    await winEngine.executeTool('edit_item', {
      editSessionId: winSessId,
      adds: [{ type: 'text', track: 'V1', startFrame: 0, durationInFrames: 30, text: 'DraftOnly' }],
    });
    await winEngine.executeTool('discard_edit_session', { editSessionId: winSessId });
    assert(!existsSync(lockPath), 'edit.lock must be released after discard');
    assert((await readFile(jsonPath, 'utf8')) === initialJson, 'project.zrjd2.json mutated on discard');

    // Concurrent begin_edit_session on same SessionEngine instance
    const engineC = new SessionEngine({ dataDir });
    const sameSettled = await Promise.allSettled([
      engineC.executeTool('begin_edit_session', { projectId, owner: 'mcp', summary: 'S1' }),
      engineC.executeTool('begin_edit_session', { projectId, owner: 'mcp', summary: 'S2' }),
    ]);
    const sameWins = sameSettled.filter((s) => s.status === 'fulfilled');
    const sameFails = sameSettled.filter((s) => s.status === 'rejected');
    assert(
      sameWins.length === 1 && sameFails.length === 1,
      `Same-engine concurrent begin_edit_session must have 1 win and 1 reject, got wins=${sameWins.length}, rejects=${sameFails.length}`,
    );
    const sameWinId = (sameWins[0] as PromiseFulfilledResult<{ editSessionId: string }>).value.editSessionId;
    await engineC.executeTool('discard_edit_session', { editSessionId: sameWinId });
    assert(!existsSync(lockPath), 'edit.lock must be released after same-engine winner discard');
    assert((await readFile(jsonPath, 'utf8')) === initialJson, 'project.zrjd2.json mutated');
  }

  // ── 2. Multi-step undo/redo & manage_versions draft isolation ───────────────
  {
    const dataDir = path.join(workDir, 'undo_versions_data');
    await cleanDir(dataDir);
    const engine = new SessionEngine({ dataDir });
    const created = (await engine.executeTool('create_project', { name: 'undo-versions', fps: 30 })) as { id: string };
    const projectId = created.id;
    const jsonPath = getProjectJsonPath(projectId, dataDir);
    const initialBytes = await readFile(jsonPath, 'utf8');
    const initialStat = await stat(jsonPath);

    const begun = (await engine.executeTool('begin_edit_session', { projectId, owner: 'mcp' })) as { editSessionId: string };
    const sid = begun.editSessionId;

    const m1 = (await engine.executeTool('edit_item', {
      editSessionId: sid,
      adds: [{ type: 'text', track: 'V1', startFrame: 0, durationInFrames: 60, text: 'M1-Alpha' }],
    })) as { added: Array<{ item: { id: string } }> };
    const itemAId = m1.added[0].item.id;
    await engine.executeTool('move_item', { editSessionId: sid, itemId: itemAId, startFrame: 30 });
    const m3 = (await engine.executeTool('edit_item', {
      editSessionId: sid,
      adds: [{ type: 'text', track: 'V1', startFrame: 90, durationInFrames: 45, text: 'M3-Beta' }],
    })) as { added: Array<{ item: { id: string } }> };
    const itemBId = m3.added[0].item.id;
    await engine.executeTool('update_item_props', {
      editSessionId: sid,
      itemId: itemAId,
      props: { text: 'M4-AlphaUpdated' },
    });
    await engine.executeTool('manage_markers', {
      editSessionId: sid,
      action: 'create',
      fromFrame: 15,
      note: 'M5-Marker',
    });

    await engine.executeTool('undo_last_change', { editSessionId: sid });
    await engine.executeTool('undo_last_change', { editSessionId: sid });
    await engine.executeTool('undo_last_change', { editSessionId: sid });
    const u3 = (await engine.executeTool('read_timeline', { projectId, editSessionId: sid })) as {
      items: Array<{ id: string; startFrame: number; props?: { text?: string } }>;
      markers: unknown[];
    };
    assert(u3.items.length === 1 && u3.items[0].id === itemAId && u3.items[0].startFrame === 30, 'Undo x3 mismatch');
    assert(u3.items[0].props?.text === 'M1-Alpha' && u3.markers.length === 0, 'Undo x3 props/markers mismatch');

    await engine.executeTool('redo_last_change', { editSessionId: sid });
    await engine.executeTool('redo_last_change', { editSessionId: sid });
    const r2 = (await engine.executeTool('read_timeline', { projectId, editSessionId: sid })) as {
      items: Array<{ id: string; startFrame: number; props?: { text?: string } }>;
      markers: unknown[];
    };
    assert(r2.items.length === 2 && r2.markers.length === 0, 'Redo x2 item/marker count mismatch');
    assert(r2.items.find((i) => i.id === itemAId)?.props?.text === 'M4-AlphaUpdated', 'Redo x2 itemA mismatch');
    assert(r2.items.find((i) => i.id === itemBId)?.startFrame === 90, 'Redo x2 itemB mismatch');

    const saved = (await engine.executeTool('manage_versions', {
      editSessionId: sid,
      action: 'save',
      name: 'snap-m4',
    })) as { version: { id: string } };
    await engine.executeTool('clear_timeline', { editSessionId: sid });
    await engine.executeTool('manage_versions', {
      editSessionId: sid,
      action: 'restore',
      versionId: saved.version.id,
      confirm: true,
    });
    const afterRestore = (await engine.executeTool('read_timeline', { projectId, editSessionId: sid })) as {
      items: Array<{ id: string }>;
    };
    assert(afterRestore.items.length === 2, 'manage_versions restore draft mismatch');

    await engine.executeTool('discard_edit_session', { editSessionId: sid });
    assert((await readFile(jsonPath, 'utf8')) === initialBytes, 'Disk project modified after discard');
    assert((await stat(jsonPath)).mtimeMs === initialStat.mtimeMs, 'Disk project mtime changed after discard');
  }

  // ── 3. CLI batch error rollback & HTTP discovery vs --offline ───────────────
  {
    const dataDir = path.join(workDir, 'cli_http_data');
    await cleanDir(dataDir);
    const engine = new SessionEngine({ dataDir });
    const created = (await engine.executeTool('create_project', { name: 'cli-http', fps: 30 })) as { id: string };
    const projectId = created.id;
    const planPath = path.join(workDir, 'failing_batch.json');
    await writeFile(
      planPath,
      JSON.stringify({
        projectId,
        steps: [
          { tool: 'edit_item', args: { adds: [{ type: 'text', track: 'V1', startFrame: 0, durationInFrames: 30, text: 'X' }] } },
          { tool: 'remove_item', args: { itemId: 'does-not-exist' } },
        ],
      }),
      'utf8',
    );
    const batchRes = await runProcess(process.execPath, [
      cliEntry,
      'batch',
      planPath,
      '--data-dir',
      dataDir,
      '--offline',
      '--json',
    ]);
    assert(batchRes.exitCode !== 0, 'Failing batch must exit non-zero');
    assert(!existsSync(getProjectLockPath(projectId, dataDir)), 'Failing batch left dangling edit.lock');

    const httpHandle = await startHttpMcpServer(engine, { writeDiscovery: true });
    try {
      assert(existsSync(getDiscoveryPath(dataDir)), 'discovery.json missing');
      const sOn = await runProcess(process.execPath, [cliEntry, 'status', '--data-dir', dataDir, '--json']);
      assert(sOn.exitCode === 0 && JSON.parse(sOn.stdout).mode === 'online-http', 'Expected online-http status');
      const sOff = await runProcess(process.execPath, [cliEntry, 'status', '--offline', '--data-dir', dataDir, '--json']);
      assert(sOff.exitCode === 0 && JSON.parse(sOff.stdout).mode === 'offline-local', 'Expected offline-local status');
    } finally {
      await httpHandle.close();
    }
  }

  // ── 4. Ranged audio export & saveToMediaPool ────────────────────────────────
  {
    const dataDir = path.join(workDir, 'audio_export_data');
    await cleanDir(dataDir);
    const wavPath = path.join(workDir, 'tone_5s.wav');
    const bgmPath = path.join(workDir, 'bgm_5s.wav');
    await rm(wavPath, { force: true });
    await rm(bgmPath, { force: true });
    await synthesizeSpeechAndBgmWav(wavPath, bgmPath, 5);

    const engine = new SessionEngine({ dataDir });
    const created = (await engine.executeTool('create_project', { name: 'ranged-audio', fps: 30 })) as { id: string };
    const projectId = created.id;
    const begun = (await engine.executeTool('begin_edit_session', { projectId, owner: 'mcp' })) as { editSessionId: string };
    const imp = (await engine.executeTool('import_asset', { editSessionId: begun.editSessionId, path: wavPath })) as {
      imported: Array<{ id: string }>;
    };
    await engine.executeTool('add_audio', {
      editSessionId: begun.editSessionId,
      assetId: imp.imported[0].id,
      track: 'A1',
      startFrame: 0,
      durationInFrames: 150,
    });
    await engine.executeTool('review_edit_session', { editSessionId: begun.editSessionId });

    const outMp3 = path.join(workDir, 'range_1_3.mp3');
    // R1.5: unconfirmed MCP submit_export / submit_render_job must be rejected even with forged flags
    for (const toolName of ['submit_export', 'submit_render_job'] as const) {
      let blockedErr = '';
      try {
        await engine.executeTool(
          toolName,
          {
            projectId,
            format: 'audio',
            codec: 'mp3',
            startSeconds: 1,
            endSeconds: 3,
            outputPath: outMp3,
            userConfirmedExport: true,
            confirm: true,
          },
          'mcp',
        );
      } catch (err) {
        blockedErr = err instanceof Error ? err.message : String(err);
      }
      assert(
        blockedErr.includes(EXPORT_REQUIRES_USER_CONFIRM),
        `Expected ${toolName} over MCP without approval token to fail with ${EXPORT_REQUIRES_USER_CONFIRM}, got "${blockedErr}"`,
      );
    }

    const exp = (await engine.executeTool(
      'submit_export',
      {
        projectId,
        format: 'audio',
        codec: 'mp3',
        startSeconds: 1,
        endSeconds: 3,
        outputPath: outMp3,
        saveToMediaPool: true,
      },
      'ui',
    )) as { ok: boolean; mediaPoolAssetId?: string };
    assert(exp.ok && exp.mediaPoolAssetId, 'Ranged audio export failed');
    const probe = await probeMedia(outMp3, 30);
    assert(probe.durationSec >= 1.9 && probe.durationSec <= 2.15, `Expected ~2.0s duration, got ${probe.durationSec}`);
    const doc = await readProject(projectId, dataDir);
    assert(Boolean(doc.media[exp.mediaPoolAssetId]), 'Saved asset missing from doc.media');
  }

  console.log('PASS: verify-session-lock-regression succeeded.');
}

main().catch((err) => {
  console.error('verify-session-lock-regression FAILED:', err);
  process.exit(1);
});
