import { existsSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { probeMedia } from '../src/media/ffprobe';
import {
  assert,
  cleanDir,
  decodeImageToRgba,
  extractVideoFrameToPng,
  computePixelStats,
  REPO_ROOT,
  runProcess,
  synthesizeSpeechAndBgmWav,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

function parseToolJson(res: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  assert(!res.isError, `MCP tool returned error: ${JSON.stringify(res.content)}`);
  if (res.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent as Record<string, unknown>;
  }
  const textItem = Array.isArray(res.content)
    ? (res.content as Array<{ type?: string; text?: string }>).find((c) => c.type === 'text')
    : undefined;
  assert(textItem?.text, 'Empty MCP tool response');
  return JSON.parse(textItem.text) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'ai_e2e'));
  const dataDir = path.join(workDir, 'data');
  const clipPath = path.join(workDir, 'source_clip.mp4');
  const speechPath = path.join(workDir, 'voice.wav');
  const bgmPath = path.join(workDir, 'bgm.wav');

  await synthesizeTestMp4(clipPath, { durationSec: 5, width: 1280, height: 720, fps: 30, toneHz: 440 });
  await synthesizeSpeechAndBgmWav(speechPath, bgmPath, 5);

  const cliEntry = path.join(REPO_ROOT, 'dist-cli', 'zrjd.mjs');
  assert(existsSync(cliEntry), `Built CLI missing at ${cliEntry}. Run npm run build first.`);

  console.log('=== [1/4] Connecting to `zrjd mcp --stdio` via @modelcontextprotocol/sdk ===');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntry, 'mcp', '--stdio', '--data-dir', dataDir],
    cwd: REPO_ROOT,
    env: { ...process.env, ZRJD2_DATA_DIR: dataDir } as Record<string, string>,
  });
  const client = new Client({ name: 'zrjd-e2e-verifier', version: '2.0.0' }, { capabilities: {} });
  await client.connect(transport);

  let projectId = '';
  const exportedMp4 = path.join(workDir, 'ai_e2e_out.mp4');

  try {
    const listed = await client.listTools();
    assert(listed.tools.length >= 45, `Expected >=45 MCP tools, got ${listed.tools.length}`);
    console.log(`MCP tools discovered: ${listed.tools.length}`);

    const status = parseToolJson(await client.callTool({ name: 'zrjd_status', arguments: {} }));
    assert(status.ok === true, 'zrjd_status failed');

    const created = parseToolJson(
      await client.callTool({
        name: 'create_project',
        arguments: { name: 'ai-e2e-demo', fps: 30, width: 1280, height: 720 },
      }),
    );
    projectId = String(created.id ?? (created.project as { id?: string } | undefined)?.id ?? created.projectId ?? '');
    assert(projectId.length > 0, `create_project missing projectId: ${JSON.stringify(created)}`);
    console.log(`Created project: ${projectId}`);

    const sessionRes = parseToolJson(
      await client.callTool({
        name: 'begin_edit_session',
        arguments: { projectId, owner: 'mcp', summary: 'Build multi-track AI demo' },
      }),
    );
    const editSessionId = String(sessionRes.editSessionId ?? '');
    assert(editSessionId.length > 0, 'begin_edit_session missing editSessionId');

    const imported = parseToolJson(
      await client.callTool({
        name: 'import_assets',
        arguments: { projectId, paths: [clipPath, speechPath, bgmPath], editSessionId },
      }),
    );
    const assets = imported.imported as Array<{ id: string; name: string; kind: string }>;
    assert(Array.isArray(assets) && assets.length === 3, `Expected 3 imported assets, got ${JSON.stringify(imported)}`);
    const videoAsset = assets.find((a) => a.kind === 'video')!;
    const speechAsset = assets.find((a) => a.name.includes('voice'))!;
    const bgmAsset = assets.find((a) => a.name.includes('bgm'))!;

    // Add V3 track for explainer overlay
    parseToolJson(
      await client.callTool({
        name: 'edit_track',
        arguments: { action: 'create', trackType: 'video', name: 'V3', editSessionId },
      }),
    );
    // Add A3 track for BGM
    parseToolJson(
      await client.callTool({
        name: 'edit_track',
        arguments: { action: 'create', trackType: 'audio', name: 'A3', editSessionId },
      }),
    );

    // Add two video clips on V1 + cross-dissolve transition + title text on V2
    const addRes = parseToolJson(
      await client.callTool({
        name: 'edit_item',
        arguments: {
          editSessionId,
          adds: [
            {
              type: 'video',
              assetId: videoAsset.id,
              track: 'V1',
              startFrame: 0,
              durationInFrames: 75,
            },
            {
              type: 'video',
              assetId: videoAsset.id,
              track: 'V1',
              startFrame: 75,
              durationInFrames: 75,
              sourceStartFrame: 30,
              transform: { perspective: 1000, rotateY: -8, scale: 0.9 },
            },
            {
              type: 'text',
              track: 'V2',
              startFrame: 0,
              durationInFrames: 70,
              text: '左人剪刀 2.0 AI 编排实测',
              fontSize: 52,
              color: '#f4ecda',
              textStylePreset: 'archival-tag',
              underlineMode: 'per-line-baseline',
            },
          ],
        },
      }),
    );
    const addedArr = addRes.added as Array<{ type: string; item?: { id: string } }>;
    const v1FirstId = addedArr[0]!.item!.id;
    const v1SecondId = addedArr[1]!.item!.id;

    // Add transition between v1FirstId and v1SecondId
    parseToolJson(
      await client.callTool({
        name: 'edit_item',
        arguments: {
          editSessionId,
          adds: [
            {
              type: 'transition',
              outgoingItemId: v1FirstId,
              incomingItemId: v1SecondId,
              assetId: 'builtin:tr-archival-line-wipe',
              durationInFrames: 18,
            },
          ],
        },
      }),
    );

    // Add FX via manage_effects
    parseToolJson(
      await client.callTool({
        name: 'manage_effects',
        arguments: {
          action: 'add',
          targetItemId: v1FirstId,
          assetId: 'builtin:fx-film-grain',
          propertyOverrides: { amount: 0.14 },
          editSessionId,
        },
      }),
    );

    // Add zuoren-explainer-map-route motion graphic
    parseToolJson(
      await client.callTool({
        name: 'add_motion_graphic',
        arguments: {
          templateId: 'zuoren-explainer-map-route',
          track: 'V3',
          startFrame: 45,
          durationInFrames: 90,
          props: {
            themePreset: 'crimson-archive',
            title: 'AI 自动化路线验证',
          },
          editSessionId,
        },
      }),
    );

    // Add speech on A1 and ducked BGM on A3
    parseToolJson(
      await client.callTool({
        name: 'add_audio',
        arguments: {
          assetId: speechAsset.id,
          track: 'A1',
          startFrame: 0,
          durationInFrames: 150,
          volume: 0.9,
          editSessionId,
        },
      }),
    );
    parseToolJson(
      await client.callTool({
        name: 'add_audio',
        arguments: {
          assetId: bgmAsset.id,
          track: 'A3',
          startFrame: 0,
          durationInFrames: 150,
          volume: 0.6,
          duckByTrack: 'A1',
          duckDb: -12,
          editSessionId,
        },
      }),
    );

    // Configure captions + watermark
    parseToolJson(
      await client.callTool({
        name: 'edit_captions',
        arguments: {
          action: 'enable',
          templatePreset: 'bili',
          editSessionId,
        },
      }),
    );
    parseToolJson(
      await client.callTool({
        name: 'edit_captions',
        arguments: {
          action: 'cue_add',
          json: {
            cues: [
              { text: '通过 MCP 协议新建并编排多轨工程', startMs: 100, endMs: 2400 },
              { text: '统一 GPU 渲染导出成片', startMs: 2500, endMs: 4800 },
            ],
          },
          editSessionId,
        },
      }),
    );
    parseToolJson(
      await client.callTool({
        name: 'update_watermark',
        arguments: {
          enabled: true,
          text: 'ZRJD2-AI-E2E',
          position: 'br',
          opacity: 0.7,
          editSessionId,
        },
      }),
    );

    // Verify undo_last_change / redo_last_change inside edit session
    parseToolJson(await client.callTool({ name: 'undo_last_change', arguments: { editSessionId } }));
    parseToolJson(await client.callTool({ name: 'redo_last_change', arguments: { editSessionId } }));

    // Commit edit session
    const committed = parseToolJson(
      await client.callTool({
        name: 'review_edit_session',
        arguments: { editSessionId, summary: 'Complete AI E2E timeline' },
      }),
    );
    assert(committed.ok === true, 'review_edit_session failed');

    const tlRead = parseToolJson(
      await client.callTool({
        name: 'read_timeline',
        arguments: { projectId },
      }),
    );
    assert(tlRead.ok === true, 'read_timeline failed');

    // R1.5: MCP submit_export & submit_render_job must be blocked even if userConfirmedExport: true is passed
    for (const blockedTool of ['submit_export', 'submit_render_job'] as const) {
      const blockedRes = await client.callTool({
        name: blockedTool,
        arguments: {
          projectId,
          format: 'video',
          codec: 'h264',
          outputPath: exportedMp4,
          userConfirmedExport: true,
          confirm: true,
        },
      });
      const blockedText = JSON.stringify(blockedRes.content ?? blockedRes);
      assert(
        blockedRes.isError === true && blockedText.includes('EXPORT_REQUIRES_USER_CONFIRM'),
        `Expected MCP ${blockedTool} with forged userConfirmedExport to fail with EXPORT_REQUIRES_USER_CONFIRM, got ${blockedText}`,
      );
    }
    assert(!existsSync(exportedMp4), 'Blocked MCP submit_export must not create output file');

    // R1.5: Silent preview frame extraction via MCP must still succeed
    const mcpPreviewDir = path.join(workDir, 'mcp_preview_frames');
    const previewFramesRes = parseToolJson(
      await client.callTool({
        name: 'export_preview_frames',
        arguments: {
          projectId,
          count: 4,
          outDir: mcpPreviewDir,
        },
      }),
    );
    const mcpFrames = previewFramesRes.files as Array<{ path: string }> | undefined;
    assert(
      previewFramesRes.ok === true && Array.isArray(mcpFrames) && mcpFrames.length === 4,
      `export_preview_frames failed: ${JSON.stringify(previewFramesRes)}`,
    );
    assert(existsSync(mcpFrames[0]!.path), `Missing MCP preview frame: ${mcpFrames[0]!.path}`);

    console.log('=== [2/4] Exercising `zrjd` CLI: inspect, frames --grid, export ===');
    const inspectRes = await runProcess(process.execPath, [
      cliEntry,
      'inspect',
      '-p',
      projectId,
      '--data-dir',
      dataDir,
      '--json',
    ]);
    assert(inspectRes.exitCode === 0, `zrjd inspect failed: ${inspectRes.stderr}`);
    const inspectJson = JSON.parse(inspectRes.stdout) as {
      view?: string;
      projectId?: string;
      timeline?: { totalItemCount?: number; totalFrames?: number };
      captions?: { enabled?: boolean; cueCount?: number };
    };
    assert(
      inspectJson.view === 'inspect' &&
        inspectJson.projectId === projectId &&
        (inspectJson.timeline?.totalItemCount ?? 0) >= 6 &&
        inspectJson.captions?.enabled === true &&
        inspectJson.captions?.cueCount === 2,
      `Unexpected zrjd inspect output: ${inspectRes.stdout}`,
    );

    const framesDir = path.join(workDir, 'cli_frames');
    const framesRes = await runProcess(process.execPath, [
      cliEntry,
      'frames',
      '-p',
      projectId,
      '--data-dir',
      dataDir,
      '--count',
      '4',
      '--grid',
      '--out',
      framesDir,
      '--json',
    ]);
    assert(framesRes.exitCode === 0, `zrjd frames failed: ${framesRes.stderr}`);
    const framesJson = JSON.parse(framesRes.stdout) as {
      ok?: boolean;
      files?: Array<{ path: string }>;
      gridPath?: string;
    };
    assert(framesJson.ok === true && (framesJson.files?.length ?? 0) === 4, 'zrjd frames count mismatch');
    assert(framesJson.gridPath && existsSync(framesJson.gridPath), 'zrjd frames --grid contact sheet missing');

    const blockedCliExport = await runProcess(
      process.execPath,
      [
        cliEntry,
        'export',
        '-p',
        projectId,
        '--data-dir',
        dataDir,
        '--out',
        exportedMp4,
        '--json',
      ],
      { timeoutMs: 30_000 },
    );
    assert(
      blockedCliExport.exitCode !== 0 &&
        `${blockedCliExport.stdout}\n${blockedCliExport.stderr}`.includes('EXPORT_REQUIRES_USER_CONFIRM'),
      `Expected zrjd export without --confirm-export to fail with EXPORT_REQUIRES_USER_CONFIRM, got exit=${blockedCliExport.exitCode} stdout=${blockedCliExport.stdout} stderr=${blockedCliExport.stderr}`,
    );
    assert(!existsSync(exportedMp4), 'Blocked CLI export must not create output MP4');

    const exportRes = await runProcess(
      process.execPath,
      [
        cliEntry,
        'export',
        '-p',
        projectId,
        '--data-dir',
        dataDir,
        '--out',
        exportedMp4,
        '--confirm-export',
        '--json',
      ],
      { timeoutMs: 180_000 },
    );
    assert(exportRes.exitCode === 0, `zrjd export failed: ${exportRes.stderr}`);
    const exportJson = JSON.parse(exportRes.stdout) as {
      ok?: boolean;
      renderBackend?: string;
      outputPath?: string;
    };
    assert(exportJson.ok === true && existsSync(exportedMp4), `zrjd export missing MP4: ${exportRes.stdout}`);
    assert(exportJson.renderBackend === 'webgl2', `Expected webgl2 export, got ${exportJson.renderBackend}`);

    console.log('=== [3/4] Running MCP `verify_export` & ffprobe check ===');
    const verifyRes = parseToolJson(
      await client.callTool({
        name: 'verify_export',
        arguments: { outputPath: exportedMp4 },
      }),
    );
    assert(verifyRes.ok === true, `verify_export failed: ${JSON.stringify(verifyRes)}`);

    const probe = await probeMedia(exportedMp4, 30);
    assert(probe.kind === 'video' && probe.hasAudio === true, `Expected video+audio streams: ${JSON.stringify(probe)}`);
    assert(probe.durationSec >= 4.8 && probe.durationSec <= 5.5, `Unexpected durationSec: ${probe.durationSec}`);

    console.log('=== [4/4] Verifying sampled exported frames are non-black ===');
    for (const f of [10, 60, 110]) {
      const png = path.join(workDir, `verify_${f}.png`);
      await extractVideoFrameToPng(exportedMp4, f, png);
      const rgba = await decodeImageToRgba(png, 1280, 720);
      const stats = computePixelStats(rgba);
      assert(stats.meanLuma > 5 && stats.stdDevLuma > 5, `Exported frame ${f} looks blank/black`);
    }

    console.log('PASS: verify-ai-e2e completed MCP stdio + zrjd CLI + verify_export + ffprobe checks.');
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error('verify-ai-e2e FAILED:', err);
  process.exit(1);
});
