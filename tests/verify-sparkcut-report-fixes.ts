import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { readProject } from '../src/core/projectStore';
import { createSurfaceCanvas, setCanvasFont } from '../src/layers/canvasBackend';
import {
  computeCaptionOverlayBounds,
  tokenizeForCaptionWrap,
  wrapTextByTokens,
} from '../src/layers/captions';
import { planFrame } from '../src/renderer/planFrame';
import { startHttpMcpServer } from '../src/server/McpServer';
import { SessionEngine } from '../src/server/SessionEngine';
import { cleanDir, REPO_ROOT, runProcess, TEST_DATA_ROOT } from './test-helpers';

async function main(): Promise<void> {
  const dataDir = path.join(TEST_DATA_ROOT, 'verify-sparkcut-report-fixes');
  await cleanDir(dataDir);

  const engine = new SessionEngine({ dataDir });

  // ── 1. Bug #1 & #4: Video tracks stack above V2/V1, list returns id/alias/kind/type
  console.log('=== [1/6] Bug #1 & #4: Video track creation order & edit_track list fields ===');
  const created = (await engine.executeTool(
    'create_project',
    { name: 'SparkCut Report Fixes Test', width: 1920, height: 1080, fps: 30 },
    'mcp',
  )) as { id: string };
  const pid = created.id;

  const sess = (await engine.executeTool('begin_edit_session', { projectId: pid }, 'mcp')) as {
    editSessionId: string;
  };
  const esid = sess.editSessionId;

  await engine.executeTool(
    'edit_track',
    { projectId: pid, editSessionId: esid, action: 'create', trackType: 'video', count: 6 },
    'mcp',
  );
  const trackList = (await engine.executeTool(
    'edit_track',
    { projectId: pid, editSessionId: esid, action: 'list' },
    'mcp',
  )) as {
    ok: boolean;
    tracks: Array<{ id: string; alias?: string; kind: string; type?: string; order: number }>;
  };

  assert.equal(trackList.ok, true);
  assert.deepEqual(
    trackList.tracks.map((t) => t.id),
    ['C1', 'V8', 'V7', 'V6', 'V5', 'V4', 'V3', 'V2', 'V1', 'A1', 'A2'],
    'New video tracks V3..V8 must stack above V2 and V1',
  );
  const c1Entry = trackList.tracks[0]!;
  assert.equal(c1Entry.id, 'C1');
  assert.equal(c1Entry.alias, 'C1');
  assert.equal(c1Entry.kind, 'caption');
  assert.equal(c1Entry.type, 'caption');

  // ── 2. Bug #3: edit_item returns addedItemIds aligned with added entries
  console.log('=== [2/6] Bug #3: edit_item addedItemIds compatibility ===');
  const addRes = (await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      editSessionId: esid,
      adds: [
        { type: 'solid', track: 'V3', fromFrame: 0, durationInFrames: 90, color: '#112233' },
        { type: 'text', track: 'V4', fromFrame: 0, durationInFrames: 90, text: '测试标题' },
      ],
    },
    'mcp',
  )) as {
    ok: boolean;
    added: Array<{ type: string; item?: { id: string } }>;
    addedItemIds?: string[];
  };
  assert.equal(addRes.ok, true);
  assert.equal(addRes.addedItemIds?.length, 2);
  assert.equal(addRes.addedItemIds?.[0], addRes.added[0]?.item?.id);
  assert.equal(addRes.addedItemIds?.[1], addRes.added[1]?.item?.id);

  // ── 3. Bug #2 & #5: import_srt pacing='word', edit_captions layout_policy/maxLines/sizePx, read_captions, planFrame
  console.log('=== [3/6] Bug #2 & #5: SRT import 1-cue-per-page, layout_policy, maxLines, fontSizePx ===');
  const srtContent = [
    '1',
    '00:00:00,000 --> 00:00:02,000',
    '第01期 用唯物史观看共和国历史',
    '',
    '2',
    '00:00:02,500 --> 00:00:04,500',
    '上围绕着中华人民共和国七十多年的历史',
    '',
    '3',
    '00:00:05,000 --> 00:00:08,000',
    '增长率达到12.8%并且持续提升至100.0%非常稳定',
  ].join('\n');

  const impRes = (await engine.executeTool(
    'edit_captions',
    {
      projectId: pid,
      editSessionId: esid,
      action: 'import_srt',
      captionTrackId: 'C1',
      json: { srt: srtContent, mode: 'replace' },
    },
    'mcp',
  )) as { ok: boolean; importedCues: number; pacing?: string };
  assert.equal(impRes.ok, true);
  assert.equal(impRes.importedCues, 3);
  assert.equal(impRes.pacing, 'word');

  const styleRes = (await engine.executeTool(
    'edit_captions',
    {
      projectId: pid,
      editSessionId: esid,
      action: 'style',
      captionTrackId: 'C1',
      json: { sizePx: 66, strokeWidth: 10, fontFamily: 'Noto Sans SC' },
    },
    'mcp',
  )) as { ok: boolean; pacing: string };
  assert.equal(styleRes.ok, true);
  assert.equal(styleRes.pacing, 'word');

  const lpRes = (await engine.executeTool(
    'edit_captions',
    {
      projectId: pid,
      editSessionId: esid,
      action: 'layout_policy',
      captionTrackId: 'C1',
      json: { mode: 'single-lane', maxLines: 1, pacing: 'word' },
    },
    'mcp',
  )) as {
    ok: boolean;
    layoutPolicy: { mode?: string } | null;
    pacing: string;
    styleOverride?: { maxLines?: number };
  };
  assert.equal(lpRes.ok, true);
  assert.equal(lpRes.layoutPolicy?.mode, 'single-lane');
  assert.equal(lpRes.pacing, 'word');
  assert.equal(lpRes.styleOverride?.maxLines, 1);

  const readCaps = (await engine.executeTool(
    'read_captions',
    { projectId: pid, editSessionId: esid, captionTrackId: 'C1' },
    'mcp',
  )) as {
    ok: boolean;
    fontSizePx: number | null;
    style: { fontSizePx?: number; sizePx?: number; maxLines?: number };
    captions: { pacing: string; style?: { fontSizePx?: number } };
  };
  assert.equal(readCaps.ok, true);
  assert.equal(readCaps.captions.pacing, 'word');
  assert.equal(readCaps.fontSizePx, 66);
  assert.equal(readCaps.style.fontSizePx, 66);
  assert.equal(readCaps.style.sizePx, 66);
  assert.equal(readCaps.style.maxLines, 1);
  assert.equal(readCaps.captions.style?.fontSizePx, 66);

  const inspectRes = (await engine.executeTool(
    'read_project',
    { projectId: pid, editSessionId: esid, view: 'inspect' },
    'mcp',
  )) as { captions: { fontSizePx: number | null } };
  assert.equal(inspectRes.captions.fontSizePx, 66);

  await engine.executeTool(
    'review_edit_session',
    { editSessionId: esid, summary: 'commit test project' },
    'mcp',
  );

  // Verify planFrame: 1 cue per page and disappears during inter-cue silence (2.2s = frame 66)
  const doc = await readProject(pid, dataDir);
  const frameAt1s = planFrame(doc, doc.activeTimelineId, 30);
  const active1s = frameAt1s.captionOverlays?.[0]?.activePages ?? [];
  assert.equal(active1s.length, 1);
  assert.equal(active1s[0]?.words.length, 1);
  assert.equal(active1s[0]?.words[0]?.text, '第01期 用唯物史观看共和国历史');

  const frameAtSilence = planFrame(doc, doc.activeTimelineId, 66);
  const activeSilence = frameAtSilence.captionOverlays?.[0]?.activePages ?? [];
  assert.equal(activeSilence.length, 0, 'SRT cue must disappear after its endMs during silence');

  // ── 4. Bug #2 wrapping: decimal numbers stay intact & maxLines=1 stays single-line
  console.log('=== [4/6] Bug #2: Atomic number token wrapping & maxLines=1 bounds ===');
  const tokens = tokenizeForCaptionWrap('增长率达到12.8%，成本为$100.50。');
  assert(tokens.includes('12.8%，') || tokens.includes('12.8%'), `Expected 12.8% kept intact, got ${JSON.stringify(tokens)}`);
  assert(tokens.includes('$100.50。') || tokens.includes('$100.50'), `Expected $100.50 kept intact, got ${JSON.stringify(tokens)}`);

  const surface = createSurfaceCanvas(1920, 1080);
  const ctx = surface.ctx;
  setCanvasFont(ctx, { fontWeight: 700, fontSize: 66, fontFamily: 'Noto Sans SC' });
  const wrapped = wrapTextByTokens(ctx, '第一季度增长率12.8%第二季度增长率34.5%', 420, 0, false);
  assert(wrapped.length >= 2, 'Expected wrapping under narrow maxWidth');
  assert(
    wrapped.every((line) => !line.startsWith('.')),
    `No wrapped line may start with a split decimal dot: ${JSON.stringify(wrapped)}`,
  );
  assert(
    wrapped.some((line) => line.includes('12.8%')) && wrapped.some((line) => line.includes('34.5%')),
    `Numbers 12.8% and 34.5% must remain intact across wraps: ${JSON.stringify(wrapped)}`,
  );

  // Verify computeCaptionOverlayBounds works cleanly with maxLines: 1 on a long line
  const frameAt6s = planFrame(doc, doc.activeTimelineId, 180);
  const longOverlay = frameAt6s.captionOverlays?.[0];
  assert(longOverlay && longOverlay.activePages.length === 1);
  const bounds = computeCaptionOverlayBounds(longOverlay, 1920, 1080);
  assert(bounds && bounds.width > 0 && bounds.height > 0 && bounds.height < 260, `Expected compact single-line bounds, got ${JSON.stringify(bounds)}`);

  // ── 5. Bug #7b: Unknown tool name reports clear tool error before edit session check
  console.log('=== [5/6] Bug #7b: Unknown tool error before begin_edit_session ===');
  await assert.rejects(
    () => engine.executeTool('list_library_assets', {}, 'mcp'),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert(msg.includes('未知或未注册的工具'), `Unexpected message: ${msg}`);
      assert(msg.includes('browse_library'), `Expected browse_library hint: ${msg}`);
      assert(!msg.includes('begin_edit_session'), `Must NOT mislead with begin_edit_session: ${msg}`);
      return true;
    },
  );

  // ── 6. Bug #6 & #7a: HTTP MCP dynamic editorBaseUrl + `scut projects list` text & --json
  console.log('=== [6/6] Bug #6 & #7a: Dynamic editorBaseUrl & scut projects list ===');
  const dynamicUrl = 'http://127.0.0.1:49876';
  const httpHandle = await startHttpMcpServer(engine, {
    port: 0,
    writeDiscovery: true,
    editorBaseUrl: dynamicUrl,
  });
  try {
    engine.setEditorBaseUrl(dynamicUrl);
    const listDirect = (await engine.executeTool('list_projects', {}, 'mcp')) as Array<{
      id: string;
      editorUrl: string;
    }>;
    assert(listDirect.length >= 1);
    assert(
      listDirect[0]!.editorUrl.startsWith(`${dynamicUrl}/#/editor/`),
      `Expected dynamic editorUrl, got ${listDirect[0]!.editorUrl}`,
    );

    const cliEntry = path.join(REPO_ROOT, 'dist-cli', 'scut.mjs');
    const textRun = await runProcess(process.execPath, [
      cliEntry,
      'projects',
      'list',
      '--url',
      httpHandle.endpoint,
      '--token',
      httpHandle.token,
    ]);
    assert.equal(textRun.exitCode, 0, `scut projects list failed: ${textRun.stderr}`);
    assert(!textRun.stdout.includes('暂无工程'), `Text mode must not show 暂无工程: ${textRun.stdout}`);
    assert(textRun.stdout.includes(pid), `Text mode must include project ${pid}: ${textRun.stdout}`);

    const jsonRun = await runProcess(process.execPath, [
      cliEntry,
      'projects',
      'list',
      '--json',
      '--url',
      httpHandle.endpoint,
      '--token',
      httpHandle.token,
    ]);
    assert.equal(jsonRun.exitCode, 0, `scut projects list --json failed: ${jsonRun.stderr}`);
    const parsedJson = JSON.parse(jsonRun.stdout) as {
      ok: boolean;
      count: number;
      projects: Array<{ id: string; editorUrl: string }>;
    };
    assert.equal(parsedJson.ok, true);
    assert(parsedJson.count >= 1);
    assert(Array.isArray(parsedJson.projects) && parsedJson.projects[0]?.id === pid);
    assert(
      parsedJson.projects[0]?.editorUrl.startsWith(`${dynamicUrl}/#/editor/`),
      `Expected dynamic editorUrl in CLI JSON, got ${parsedJson.projects[0]?.editorUrl}`,
    );

    // Also verify a fresh SessionEngine (without explicit editorBaseUrl) picks up discovery.json editorBaseUrl
    const readerEngine = new SessionEngine({ dataDir });
    const readerProjects = (await readerEngine.executeTool('list_projects', {}, 'mcp')) as Array<{
      editorUrl: string;
    }>;
    assert(
      readerProjects[0]!.editorUrl.startsWith(`${dynamicUrl}/#/editor/`),
      `Expected discovery-backed editorUrl, got ${readerProjects[0]!.editorUrl}`,
    );
  } finally {
    await httpHandle.close();
  }

  // ── 7. Bug #7c: export_preview_frames uses isolated headless profile & cleans up
  console.log('=== [7/7] Bug #7c: export_preview_frames isolated headless profile ===');
  const framesDir = path.join(dataDir, 'preview-frames');
  const previewRes = (await engine.executeTool(
    'export_preview_frames',
    { projectId: pid, frames: [30, 180], format: 'png', outputDir: framesDir },
    'mcp',
  )) as {
    ok: boolean;
    files?: Array<{ frame: number; path: string }>;
  };
  assert.equal(previewRes.ok, true);
  assert.equal(previewRes.files?.length, 2);
  for (const f of previewRes.files ?? []) {
    assert(existsSync(f.path), `Expected rendered preview frame at ${f.path}`);
  }

  console.log('ALL SPARKCUT REPORT FIX VERIFICATIONS PASSED.');
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
