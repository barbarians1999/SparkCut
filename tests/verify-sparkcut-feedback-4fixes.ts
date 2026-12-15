import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildWindowsCliShims } from '../src/cli/windowsShims';
import type { PlannedLayer } from '../src/core/contracts';
import { readProject } from '../src/core/projectStore';
import { createSurfaceCanvas } from '../src/layers/canvasBackend';
import {
  computeBarChartAxisMax,
  renderBarChartToContext,
} from '../src/layers/explainers/barChart';
import { planFrame } from '../src/renderer/planFrame';
import { SessionEngine } from '../src/server/SessionEngine';
import { cleanDir, REPO_ROOT, runProcess, TEST_DATA_ROOT } from './test-helpers';

async function writeSineWav(filePath: string, durationSec: number, freqHz = 440): Promise<void> {
  const sampleRate = 48_000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.round(durationSec * sampleRate);
  const dataBytes = numSamples * numChannels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 12_000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  await writeFile(filePath, buf);
}

function makeBarLayer(props: Record<string, unknown>): PlannedLayer {
  return {
    itemId: 'test-bar-chart',
    trackId: 'V2',
    kind: 'motion-graphic',
    templateId: 'zuoren-explainer-bar-chart',
    zIndex: 1,
    localFrame: 90,
    quantizedLocalFrame: 90,
    effects: [],
    transform: {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      opacity: 1,
      borderRadius: 0,
      perspective: 0,
      rotateX: 0,
      rotateY: 0,
      skewX: 0,
      skewY: 0,
      blendMode: 'normal',
      parallax: 1,
    },
    filters: { brightness: 1, contrast: 1, saturate: 1, blur: 0 },
    props,
  };
}

function countNonTransparentPixelsLeftOf(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  maxXExclusive: number,
): number {
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < maxXExclusive; x += 1) {
      const a = rgba[(y * width + x) * 4 + 3] ?? 0;
      if (a > 0) count += 1;
    }
  }
  return count;
}

async function main(): Promise<void> {
  const workDir = path.join(TEST_DATA_ROOT, 'verify-sparkcut-feedback-4fixes');
  const dataDir = path.join(workDir, 'data');
  const mediaDir = path.join(workDir, 'media');
  const shimDir = path.join(workDir, 'shims');
  await cleanDir(workDir);
  await cleanDir(dataDir);
  await cleanDir(mediaDir);
  await cleanDir(shimDir);

  const engine = new SessionEngine({ dataDir });
  const cliEntry = path.join(REPO_ROOT, 'dist-cli', 'scut.mjs');

  // ── 1. Issue #1: Subtitle default pacing & inspect rendered/linger diagnostics
  console.log('=== [1/4] Issue #1: Subtitle pacing & scut inspect rendered-page / black-screen linger checks ===');
  const created1 = (await engine.executeTool(
    'create_project',
    { name: 'Issue1 Captions Inspect', width: 1920, height: 1080, fps: 30 },
    'mcp',
  )) as { id: string };
  const pid1 = created1.id;

  const sess1 = (await engine.executeTool('begin_edit_session', { projectId: pid1 }, 'mcp')) as {
    editSessionId: string;
  };
  const esid1 = sess1.editSessionId;

  // Visual clip on V1: frames 0..180 (0s..6s), followed by a pure black gap/solid at 6s..8s
  await engine.executeTool(
    'edit_item',
    {
      projectId: pid1,
      editSessionId: esid1,
      adds: [
        { type: 'solid', track: 'V1', fromFrame: 0, durationInFrames: 180, color: '#224466' },
        { type: 'solid', track: 'V1', fromFrame: 180, durationInFrames: 60, color: '#000000' },
      ],
    },
    'mcp',
  );

  // Call enable before import_srt (should NOT shadow imported SRT via sourceMode='timeline')
  await engine.executeTool(
    'edit_captions',
    { projectId: pid1, editSessionId: esid1, action: 'enable', captionTrackId: 'C1' },
    'mcp',
  );

  const srtText = [
    '1',
    '00:00:00,000 --> 00:00:01,800',
    '第一句本来是已经切好的单行字幕',
    '',
    '2',
    '00:00:02,000 --> 00:00:03,800',
    '第二句在短语模式下会被拼成超长单行',
    '',
    '3',
    '00:00:04,000 --> 00:00:05,900',
    '第三句结束之后刚好进入黑场转场区间',
  ].join('\n');

  const srtRes = (await engine.executeTool(
    'edit_captions',
    {
      projectId: pid1,
      editSessionId: esid1,
      action: 'import_srt',
      captionTrackId: 'C1',
      json: { srt: srtText, mode: 'replace' },
    },
    'mcp',
  )) as { ok: boolean; pacing: string; importedCues: number };
  assert.equal(srtRes.ok, true);
  assert.equal(srtRes.pacing, 'word', 'import_srt must default to word pacing');
  assert.equal(srtRes.importedCues, 3);

  // Verify word pacing inspect passes cleanly
  const inspectWord = (await engine.executeTool(
    'read_project',
    { projectId: pid1, editSessionId: esid1, view: 'inspect', maxCaptionWidth: 22 },
    'mcp',
  )) as {
    captions: {
      pacing: string;
      overWidthCount: number;
      renderedOverWidthCount: number;
      lingerOverGapCount: number;
      warnings: string[];
    };
  };
  assert.equal(inspectWord.captions.pacing, 'word');
  assert.equal(inspectWord.captions.overWidthCount, 0);
  assert.equal(inspectWord.captions.renderedOverWidthCount, 0);
  assert.equal(inspectWord.captions.lingerOverGapCount, 0);
  assert.equal(inspectWord.captions.warnings.length, 0);

  // Verify cue_add on an empty caption track defaults to 'word' too
  await engine.executeTool(
    'edit_captions',
    { projectId: pid1, editSessionId: esid1, action: 'cue_remove', captionTrackId: 'C1', json: { clearAll: true } },
    'mcp',
  );
  // Force phrase on empty track first, then cue_add without explicit pacing -> flips to word
  await engine.executeTool(
    'edit_captions',
    { projectId: pid1, editSessionId: esid1, action: 'layout_policy', captionTrackId: 'C1', json: { pacing: 'phrase' } },
    'mcp',
  );
  const cueAddRes = (await engine.executeTool(
    'edit_captions',
    {
      projectId: pid1,
      editSessionId: esid1,
      action: 'cue_add',
      captionTrackId: 'C1',
      json: { text: '手动新增一条字幕', startMs: 0, endMs: 1500 },
    },
    'mcp',
  )) as { ok: boolean; pacing: string };
  assert.equal(cueAddRes.pacing, 'word', 'cue_add on empty track must default to word pacing');

  // Re-import SRT and explicitly force phrase pacing to verify inspect catches merged overflow & black-screen linger
  await engine.executeTool(
    'edit_captions',
    {
      projectId: pid1,
      editSessionId: esid1,
      action: 'import_srt',
      captionTrackId: 'C1',
      json: { srt: srtText, mode: 'replace', pacing: 'phrase' },
    },
    'mcp',
  );
  const inspectPhrase = (await engine.executeTool(
    'read_project',
    { projectId: pid1, editSessionId: esid1, view: 'inspect', maxCaptionWidth: 22 },
    'mcp',
  )) as {
    captions: {
      pacing: string;
      mergedPageCount: number;
      rawOverWidthCount: number;
      renderedOverWidthCount: number;
      overWidthCount: number;
      lingerOverGapCount: number;
      warnings: string[];
      issues: Array<{ reasons: string[] }>;
    };
  };
  assert.equal(inspectPhrase.captions.pacing, 'phrase');
  assert.equal(inspectPhrase.captions.rawOverWidthCount, 0, 'Each individual cue is <= 22 chars');
  assert(inspectPhrase.captions.mergedPageCount >= 1, 'phrase mode merged multiple SRT cues');
  assert(inspectPhrase.captions.renderedOverWidthCount >= 1, 'Merged page exceeds 22 chars');
  assert(inspectPhrase.captions.overWidthCount >= 1, 'overWidthCount must surface rendered overflow');
  assert(inspectPhrase.captions.lingerOverGapCount >= 1, 'phrase mode lingers into black solid/gap at 6s');
  assert(inspectPhrase.captions.warnings.length >= 2, 'inspect must emit warnings for merge + linger');

  await engine.executeTool('review_edit_session', { editSessionId: esid1, summary: 'issue1 done' }, 'mcp');

  // Verify planFrame with import_srt after enable renders imported cues (not shadowed by sourceMode='timeline')
  const doc1 = await readProject(pid1, dataDir);
  const frame0 = planFrame(doc1, doc1.activeTimelineId, 15);
  assert((frame0.captionOverlays?.[0]?.activePages.length ?? 0) === 1, 'Imported SRT cues must render after enable');

  // ── 2. Issue #2: Bar chart adaptive left label & percentage axis ceiling <= 100%
  console.log('=== [2/4] Issue #2: Bar chart adaptive left labels & percentage axis ceiling ===');
  assert.equal(
    computeBarChartAxisMax(
      [
        { value: 92, unit: '%' },
        { value: 8, unit: '%' },
      ],
      '',
    ),
    100,
    '8% vs 92% must cap axis ceiling at 100 (not 120)',
  );
  assert.equal(
    computeBarChartAxisMax(
      [
        { value: 100, unit: '%' },
        { value: 25, unit: '%' },
      ],
      '',
    ),
    100,
    '100% must cap axis ceiling at 100',
  );
  assert.equal(
    computeBarChartAxisMax(
      [
        { value: 140, unit: '%' },
        { value: 40, unit: '%' },
      ],
      '',
    ),
    200,
    '>100% percentage series must still expand naturally',
  );
  assert.equal(
    computeBarChartAxisMax(
      [
        { value: 92, unit: 'ms' },
        { value: 8, unit: 'ms' },
      ],
      '',
    ),
    120,
    'Non-percentage series keeps niceCeiling behavior',
  );

  // Render on 1920x1080 editorial style (left edge of card = 960 - 560 * 1.32 = 220.8px, zero left drop-shadow)
  const surfA = createSurfaceCanvas(1920, 1080);
  renderBarChartToContext(
    surfA.ctx,
    makeBarLayer({
      chartTitle: '社区发帖人群占比',
      orientation: 'horizontal',
      itemsText: '*沉默大多数（不看社区） | 92 | %\n活跃发帖群体 | 8 | %',
      themePreset: 'obsidian-gold',
      visualStyle: 'editorial',
      posY: 50,
    }),
    1920,
    1080,
    30,
  );
  const rgbaA = surfA.toRgbaSurface().data;
  const overflowA = countNonTransparentPixelsLeftOf(rgbaA, 1920, 1080, 219);
  assert.equal(overflowA, 0, `Expected 0 pixels left of card edge (x<219) for 沉默大多数（不看社区）, got ${overflowA}`);

  const surfB = createSurfaceCanvas(1920, 1080);
  renderBarChartToContext(
    surfB.ctx,
    makeBarLayer({
      chartTitle: '超长标签自适应验证',
      orientation: 'horizontal',
      itemsText: '*超长超长类别标签一二三四五六七八九十甲乙丙丁戊己 | 92 | %\n短标签 | 8 | %',
      themePreset: 'obsidian-gold',
      visualStyle: 'editorial',
      posY: 50,
    }),
    1920,
    1080,
    30,
  );
  const rgbaB = surfB.toRgbaSurface().data;
  const overflowB = countNonTransparentPixelsLeftOf(rgbaB, 1920, 1080, 219);
  assert.equal(overflowB, 0, `Expected 0 pixels left of card edge (x<219) for 24-char label, got ${overflowB}`);

  // Also check default classic style has zero pixels far outside card/shadow (x < 150)
  const surfC = createSurfaceCanvas(1920, 1080);
  renderBarChartToContext(
    surfC.ctx,
    makeBarLayer({
      chartTitle: '默认经典风格对比',
      orientation: 'horizontal',
      itemsText: '*沉默大多数（不看社区） | 92 | %\n活跃发帖群体 | 8 | %',
      themePreset: 'obsidian-gold',
      visualStyle: 'classic',
      posY: 50,
    }),
    1920,
    1080,
    30,
  );
  const rgbaC = surfC.toRgbaSurface().data;
  const overflowC = countNonTransparentPixelsLeftOf(rgbaC, 1920, 1080, 150);
  assert.equal(overflowC, 0, `Expected 0 pixels left of x=150 for classic style, got ${overflowC}`);

  // ── 3. Issue #3: Windows CLI shims (scut.ps1 & scut.cmd) + complete scut batch receipt
  console.log('=== [3/4] Issue #3: Windows CLI shims & complete scut batch receipt ===');
  const shims = buildWindowsCliShims(cliEntry, process.execPath);
  assert(!shims.cmdBody.includes('if %errorlevel%==0 ('), 'scut.cmd must NOT use parenthesized if (...) block');
  assert(shims.cmdBody.includes('goto :run_node'), 'scut.cmd must use goto label');
  assert(shims.ps1Body.startsWith('\uFEFF'), 'scut.ps1 must have UTF-8 BOM');
  assert(shims.ps1Body.includes('@args'), 'scut.ps1 must forward @args');

  const cmdShimPath = path.join(shimDir, 'scut.cmd');
  const ps1ShimPath = path.join(shimDir, 'scut.ps1');
  await writeFile(cmdShimPath, shims.cmdBody, 'utf8');
  await writeFile(ps1ShimPath, shims.ps1Body, 'utf8');

  const projBatch = (await engine.executeTool(
    'create_project',
    { name: 'Issue3 Batch Shim', width: 1920, height: 1080, fps: 30 },
    'mcp',
  )) as { id: string };

  const batchPlanPath = path.join(workDir, 'batch_plan.json');
  await writeFile(
    batchPlanPath,
    JSON.stringify(
      {
        projectId: projBatch.id,
        summary: '验证批量回执与中文参数',
        steps: [
          {
            id: 'add_txt',
            tool: 'edit_item',
            args: {
              adds: [
                {
                  type: 'text',
                  track: 'V2',
                  fromFrame: 0,
                  durationInFrames: 90,
                  text: '沉默大多数（不看社区）',
                },
              ],
            },
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  // Execute via generated scut.ps1 in pwsh with Chinese + parentheses in --summary / --data-dir
  const ps1Run = await runProcess('pwsh', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    ps1ShimPath,
    'batch',
    batchPlanPath,
    '--offline',
    '--data-dir',
    dataDir,
    '--snapshot',
    '快照-括号(测试)',
    '--json',
  ]);
  assert.equal(ps1Run.exitCode, 0, `scut.ps1 batch failed: ${ps1Run.stderr}\n${ps1Run.stdout}`);
  const ps1Json = JSON.parse(ps1Run.stdout) as {
    ok: boolean;
    committed: boolean;
    revision: number | null;
    snapshotName: string | null;
    snapshotId: string | null;
    snapshot?: { version?: { name?: string } };
  };
  assert.equal(ps1Json.ok, true);
  assert.equal(ps1Json.committed, true);
  assert(typeof ps1Json.revision === 'number' && ps1Json.revision >= 1, `Expected numeric revision >= 1, got ${String(ps1Json.revision)}`);
  assert.equal(ps1Json.snapshotName, '快照-括号(测试)');
  assert(typeof ps1Json.snapshotId === 'string' && ps1Json.snapshotId.length > 0, 'Expected non-empty snapshotId');
  assert.equal(ps1Json.snapshot?.version?.name, '快照-括号(测试)');

  // Execute via generated scut.cmd in cmd.exe with parentheses and JSON string argument
  const cmdInspectRun = await runProcess('cmd.exe', [
    '/c',
    cmdShimPath,
    'call',
    'read_project',
    '{"view":"inspect"}',
    '--project',
    projBatch.id,
    '--offline',
    '--data-dir',
    dataDir,
    '--json',
  ]);
  assert.equal(cmdInspectRun.exitCode, 0, `scut.cmd call failed: ${cmdInspectRun.stderr}\n${cmdInspectRun.stdout}`);
  const cmdInspectJson = JSON.parse(cmdInspectRun.stdout) as { ok?: boolean; view?: string; revision?: number };
  assert.equal(cmdInspectJson.view, 'inspect');
  assert.equal(cmdInspectJson.revision, ps1Json.revision);

  // ── 4. Issue #4: Direct in-place asset replacement (`replace_asset` + `scut replace`)
  console.log('=== [4/4] Issue #4: In-place media replacement (`replace_asset` & `scut replace`) ===');
  const wavV1 = path.join(mediaDir, 'vo_v1.wav');
  const wavV2 = path.join(mediaDir, 'vo_v2.wav');
  await writeSineWav(wavV1, 2.0, 440); // 60 frames @ 30fps
  await writeSineWav(wavV2, 2.5, 660); // 75 frames @ 30fps

  const projRep = (await engine.executeTool(
    'create_project',
    { name: 'Issue4 Inplace Replace', width: 1920, height: 1080, fps: 30 },
    'mcp',
  )) as { id: string };
  const pidRep = projRep.id;
  const sessRep = (await engine.executeTool('begin_edit_session', { projectId: pidRep }, 'mcp')) as {
    editSessionId: string;
  };
  const esidRep = sessRep.editSessionId;

  const impV1 = (await engine.executeTool(
    'import_asset',
    { projectId: pidRep, editSessionId: esidRep, path: wavV1 },
    'mcp',
  )) as { imported: Array<{ id: string }> };
  const assetV1Id = impV1.imported[0]!.id;

  const addedRep = (await engine.executeTool(
    'edit_item',
    {
      projectId: pidRep,
      editSessionId: esidRep,
      adds: [
        {
          type: 'audio',
          track: 'A1',
          assetId: assetV1Id,
          fromFrame: 30,
          durationInFrames: 60,
          volume: 1.35,
          audioFadeInSeconds: 0.2,
          audioFadeOutSeconds: 0.3,
        },
        {
          type: 'solid',
          track: 'V1',
          fromFrame: 0,
          durationInFrames: 120,
          color: '#335577',
        },
      ],
    },
    'mcp',
  )) as { addedItemIds: string[] };
  const audioClipId = addedRep.addedItemIds[0]!;
  const videoClipId = addedRep.addedItemIds[1]!;

  await engine.executeTool(
    'edit_item',
    {
      projectId: pidRep,
      editSessionId: esidRep,
      updates: [
        {
          id: audioClipId,
          audioFadeInSeconds: 0.2,
          audioFadeOutSeconds: 0.3,
        },
      ],
    },
    'mcp',
  );

  // Add user-edited subtitles on C1 that must NEVER be touched when replacing voiceover
  await engine.executeTool(
    'edit_captions',
    {
      projectId: pidRep,
      editSessionId: esidRep,
      action: 'cue_add',
      captionTrackId: 'C1',
      json: {
        cues: [
          { text: '用户在界面里手工精修的字幕一', startMs: 1000, endMs: 2000 },
          { text: '用户在界面里手工精修的字幕二', startMs: 2200, endMs: 3400 },
        ],
      },
    },
    'mcp',
  );
  await engine.executeTool('review_edit_session', { editSessionId: esidRep, summary: 'setup v1' }, 'mcp');

  const replaceCliRun = await runProcess(process.execPath, [
    cliEntry,
    'replace',
    wavV2,
    '--project',
    pidRep,
    '--track',
    'A1',
    '--snapshot',
    'before-v2',
    '--offline',
    '--data-dir',
    dataDir,
    '--json',
  ]);
  assert.equal(replaceCliRun.exitCode, 0, `scut replace failed: ${replaceCliRun.stderr}\n${replaceCliRun.stdout}`);
  const replaceJson = JSON.parse(replaceCliRun.stdout) as {
    ok: boolean;
    revision: number | null;
    snapshotName: string | null;
    snapshotId: string | null;
    updatedClipCount: number;
    durationDeltaFrames: number;
    newSrc: string;
  };
  assert.equal(replaceJson.ok, true);
  assert.equal(replaceJson.snapshotName, 'before-v2');
  assert(typeof replaceJson.snapshotId === 'string' && replaceJson.snapshotId.length > 0);
  assert(typeof replaceJson.revision === 'number' && replaceJson.revision >= 2);
  assert.equal(replaceJson.updatedClipCount, 1);
  assert.equal(replaceJson.durationDeltaFrames, 15, '2.0s -> 2.5s @ 30fps should be +15 frames');

  const docAfterReplace = await readProject(pidRep, dataDir);
  const tlAfter = docAfterReplace.timelines[docAfterReplace.activeTimelineId]!;
  const audioClipAfter = tlAfter.items[audioClipId]!;
  const videoClipAfter = tlAfter.items[videoClipId]!;

  assert.equal(path.resolve(audioClipAfter.src ?? ''), path.resolve(wavV2));
  assert.equal(audioClipAfter.startFrame, 30, 'startFrame must stay preserved');
  assert.equal(audioClipAfter.durationInFrames, 75, 'untrimmed full audio clip updates to new 2.5s duration');
  assert.equal(audioClipAfter.volume, 1.35, 'volume must stay preserved');
  assert.equal(audioClipAfter.audioFadeInFrames, 6, 'audioFadeInFrames must stay preserved');
  assert.equal(audioClipAfter.audioFadeOutFrames, 9, 'audioFadeOutFrames must stay preserved');
  assert(typeof audioClipAfter.sourceRevision === 'string' && audioClipAfter.sourceRevision.length > 0);

  // V1 and C1 must be completely untouched
  assert.equal(videoClipAfter.startFrame, 0);
  assert.equal(videoClipAfter.durationInFrames, 120);
  const c1WordsAfter = tlAfter.tracks.C1?.captions?.words ?? [];
  assert.equal(c1WordsAfter.length, 2);
  assert.equal(c1WordsAfter[0]?.text, '用户在界面里手工精修的字幕一');
  assert.equal(c1WordsAfter[1]?.text, '用户在界面里手工精修的字幕二');

  // Verify --sync-duration keep preserves custom clip duration
  const replaceKeepRun = await runProcess(process.execPath, [
    cliEntry,
    'replace',
    wavV1,
    '--project',
    pidRep,
    '--clip',
    audioClipId,
    '--sync-duration',
    'keep',
    '--offline',
    '--data-dir',
    dataDir,
    '--json',
  ]);
  assert.equal(replaceKeepRun.exitCode, 0, `scut replace --sync-duration keep failed: ${replaceKeepRun.stderr}`);
  const docAfterKeep = await readProject(pidRep, dataDir);
  const audioClipKeep = docAfterKeep.timelines[docAfterKeep.activeTimelineId]!.items[audioClipId]!;
  assert.equal(path.resolve(audioClipKeep.src ?? ''), path.resolve(wavV1));
  assert.equal(audioClipKeep.durationInFrames, 75, '--sync-duration keep must preserve clip durationInFrames');

  console.log('ALL 4 FEEDBACK FIXES VERIFIED PASS.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
