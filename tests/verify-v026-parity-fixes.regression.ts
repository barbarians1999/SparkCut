import { existsSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { TITLE_ANIMATIONS } from '../src/core/catalogs';
import type { PlannedLayer, ResolvedFilters, ResolvedTransform } from '../src/core/contracts';
import { readProject } from '../src/core/projectStore';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { createSurfaceCanvas } from '../src/layers/canvasBackend';
import { FontRegistry, sharedFontRegistry } from '../src/layers/FontRegistry';
import { DefaultLayerTextureProvider } from '../src/layers/LayerTextureProvider';
import {
  computeTextLayoutBox,
  renderTextLayerToContext,
  renderVectorShapeToContext,
  resolveTextStyle,
  resolveVectorShape,
} from '../src/layers/textAndShapes';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { planFrame } from '../src/renderer/planFrame';
import { UnifiedCompositor } from '../src/renderer/UnifiedCompositor';
import {
  applyCaptionsAction,
  buildTransitionRecord,
  listBundledAudioFiles,
  queryBuiltinLibrary,
  resolveAppAssetRoot,
  searchAvailableFonts,
} from '../src/server/authoringHelpers';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  assert,
  assertNonBlankSurface,
  cleanDir,
  computePixelParityMetrics,
  ensureDir,
  getFfmpegBins,
  REPO_ROOT,
  runProcess,
  synthesizeTestImage,
  TEST_DATA_ROOT,
} from './test-helpers';

const DEFAULT_TRANSFORM: ResolvedTransform = {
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
};

const DEFAULT_FILTERS: ResolvedFilters = {
  brightness: 1,
  contrast: 1,
  saturate: 1,
  blur: 0,
};

function makePlannedLayer(
  id: string,
  kind: PlannedLayer['kind'],
  props: Record<string, unknown>,
  frame: number,
  width = 640,
  height = 360,
): PlannedLayer {
  return {
    itemId: id,
    trackId: 'V1',
    kind,
    zIndex: 1,
    localFrame: frame,
    quantizedLocalFrame: frame,
    width,
    height,
    transform: DEFAULT_TRANSFORM,
    filters: DEFAULT_FILTERS,
    effects: [],
    props,
  };
}

function analyzeRgbaBounds(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  alphaThreshold = 8,
): {
  count: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  centroidX: number;
  centroidY: number;
} {
  let count = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  let sumX = 0;
  let sumY = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const a = data[(y * width + x) * 4 + 3]!;
      if (a > alphaThreshold) {
        count += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        sumX += x;
        sumY += y;
      }
    }
  }
  return {
    count,
    minX,
    maxX,
    minY,
    maxY,
    centroidX: count > 0 ? sumX / count : 0,
    centroidY: count > 0 ? sumY / count : 0,
  };
}

function findRedCursorPixels(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): { count: number; minX: number; maxX: number; centroidX: number } {
  let count = 0;
  let minX = width;
  let maxX = -1;
  let sumX = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const r = data[idx]!;
      const g = data[idx + 1]!;
      const b = data[idx + 2]!;
      const a = data[idx + 3]!;
      if (a > 120 && r > 200 && g < 80 && b < 80) {
        count += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        sumX += x;
      }
    }
  }
  return { count, minX, maxX, centroidX: count > 0 ? sumX / count : 0 };
}

async function synthesizeMp3(outPath: string, freqHz = 440): Promise<void> {
  await ensureDir(path.dirname(outPath));
  const { ffmpeg } = await getFfmpegBins();
  const res = await runProcess(
    ffmpeg,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${freqHz}:sample_rate=44100:duration=0.4`,
      '-c:a',
      'libmp3lame',
      '-b:a',
      '96k',
      outPath,
    ],
    { timeoutMs: 30_000 },
  );
  assert(res.exitCode === 0 && existsSync(outPath), `Failed to synth MP3 ${outPath}: ${res.stderr}`);
}

async function testResolveAppAssetRootAndLibrarySound(workDir: string): Promise<void> {
  console.log('=== [1/8] Testing resolveAppAssetRoot() & library:sound:... (Electron + CLI) ===');

  const neutralDir = await cleanDir(path.join(workDir, 'neutral_cwd'));
  const electronResDir = await cleanDir(path.join(workDir, 'electron_sim', 'resources'));
  const sfxPath = path.join(electronResDir, 'assets', 'sound-effects', 'test-whoosh.mp3');
  const bgmPath = path.join(electronResDir, 'assets', 'audio', 'track-1.mp3');
  await synthesizeMp3(sfxPath, 660);
  await synthesizeMp3(bgmPath, 220);

  const prevCwd = process.cwd();
  const prevEnvRoot = process.env.ZRJD_APP_ROOT;
  const origDesc = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

  try {
    delete process.env.ZRJD_APP_ROOT;
    Object.defineProperty(process, 'resourcesPath', {
      value: electronResDir,
      configurable: true,
      writable: true,
    });
    process.chdir(neutralDir);

    const resolved = resolveAppAssetRoot();
    assert(
      path.resolve(resolved) === path.resolve(electronResDir),
      `Expected resolveAppAssetRoot() === ${electronResDir}, got ${resolved}`,
    );

    const bundledAudio = listBundledAudioFiles();
    const whoosh = bundledAudio.find((b) => b.id === 'library:sound:test-whoosh');
    const track1 = bundledAudio.find((b) => b.id === 'library:sound:track-1');
    assert(
      whoosh && whoosh.category === 'sound-effects' && path.resolve(whoosh.path) === path.resolve(sfxPath),
      `Expected library:sound:test-whoosh in listBundledAudioFiles: ${JSON.stringify(bundledAudio)}`,
    );
    assert(
      track1 && track1.category === 'bgm' && path.resolve(track1.path) === path.resolve(bgmPath),
      `Expected library:sound:track-1 in listBundledAudioFiles: ${JSON.stringify(bundledAudio)}`,
    );

    const libRes = queryBuiltinLibrary({ category: 'sound-effects' }) as {
      items: Array<{ id: string; category: string; meta?: { path?: string } }>;
    };
    assert(
      libRes.items.some((it) => it.id === 'library:sound:test-whoosh'),
      `browse_library(category="sound-effects") missed library:sound:test-whoosh`,
    );

    const dataDir = await cleanDir(path.join(workDir, 'electron_sim_data'));
    const engine = new SessionEngine({ dataDir });
    try {
      const created = (await engine.executeTool(
        'create_project',
        { name: 'LibrarySoundTest', fps: 30, width: 640, height: 360 },
        'ui',
      )) as { id: string };
      const addedRes = (await engine.executeTool(
        'edit_item',
        {
          projectId: created.id,
          autoCommit: true,
          adds: [
            {
              type: 'audio',
              assetId: 'library:sound:test-whoosh',
              track: 'A1',
              startFrame: 0,
              durationInFrames: 12,
            },
          ],
        },
        'ui',
      )) as { added: Array<{ item: { id: string; src?: string } }> };
      assert(
        addedRes.added.length === 1 &&
          path.resolve(addedRes.added[0]!.item.src ?? '') === path.resolve(sfxPath),
        `edit_item with library:sound:test-whoosh did not resolve path: ${JSON.stringify(addedRes)}`,
      );
    } finally {
      engine.exportRunner.dispose();
    }
  } finally {
    process.chdir(prevCwd);
    if (prevEnvRoot === undefined) delete process.env.ZRJD_APP_ROOT;
    else process.env.ZRJD_APP_ROOT = prevEnvRoot;
    if (origDesc) Object.defineProperty(process, 'resourcesPath', origDesc);
    else delete (process as { resourcesPath?: string }).resourcesPath;
  }

  // CLI simulation: <tmp>/resources/cli/scut.mjs with <tmp>/resources/assets/sound-effects/cli-whoosh.mp3
  const distCliPath = path.join(REPO_ROOT, 'dist-cli', 'scut.mjs');
  assert(existsSync(distCliPath), `dist-cli/scut.mjs missing at ${distCliPath}; run npm run build first`);

  const cliResourcesDir = await cleanDir(path.join(workDir, 'cli_sim', 'resources'));
  const cliSubdir = await ensureDir(path.join(cliResourcesDir, 'cli'));
  const copiedScut = path.join(cliSubdir, 'scut.mjs');
  await copyFile(distCliPath, copiedScut);

  const cliSfxPath = path.join(cliResourcesDir, 'assets', 'sound-effects', 'cli-whoosh.mp3');
  await synthesizeMp3(cliSfxPath, 880);
  const cliDataDir = await cleanDir(path.join(workDir, 'cli_sim_data'));

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.ZRJD_APP_ROOT;
  delete childEnv.ZRJD_URL;

  const cliRes = await runProcess(
    process.execPath,
    [
      copiedScut,
      'call',
      'browse_library',
      '{"category":"sound-effects"}',
      '--offline',
      '--data-dir',
      cliDataDir,
      '--json',
    ],
    { cwd: neutralDir, env: childEnv, timeoutMs: 30_000 },
  );
  assert(
    cliRes.exitCode === 0,
    `Simulated packaged CLI failed (exit=${cliRes.exitCode}): ${cliRes.stderr}\nstdout=${cliRes.stdout}`,
  );
  const parsedCli = JSON.parse(cliRes.stdout) as {
    items?: Array<{ id: string; meta?: { path?: string } }>;
  };
  const cliItem = parsedCli.items?.find((it) => it.id === 'library:sound:cli-whoosh');
  assert(
    cliItem && path.resolve(cliItem.meta?.path ?? '') === path.resolve(cliSfxPath),
    `CLI at resources/cli/scut.mjs did not resolve resources/assets/sound-effects: ${cliRes.stdout}`,
  );

  console.log('PASS: resolveAppAssetRoot() & library:sound:... verified for Electron resourcesPath and packaged CLI.');
}

async function testBundledFontsAndSearch(workDir: string): Promise<void> {
  console.log('=== [2/8] Testing searchAvailableFonts & FontRegistry.searchFonts (Qingsong + subdir/flat) ===');

  const prevEnvRoot = process.env.ZRJD_APP_ROOT;
  try {
    delete process.env.ZRJD_APP_ROOT;

    for (const q of ['Qingsong Shouxie Ti Yi', 'Qingsong Shouxie Ti San P', '轻松手写体']) {
      const mcpHits = searchAvailableFonts(q);
      const regHits = sharedFontRegistry.searchFonts(q);
      assert(mcpHits.length >= 1, `searchAvailableFonts("${q}") returned 0 matches`);
      assert(regHits.length >= 1, `sharedFontRegistry.searchFonts("${q}") returned 0 matches`);

      const qingsongMcp = mcpHits.filter((f) => /qingsong/i.test(f.family));
      assert(
        qingsongMcp.length >= 1 && qingsongMcp.every((f) => f.source === 'bundled'),
        `searchAvailableFonts("${q}") emitted non-bundled duplicate row: ${JSON.stringify(qingsongMcp)}`,
      );
      const qingsongRegSys = regHits.filter(
        (f) => f.category === 'system' && /qingsong/i.test(f.family),
      );
      assert(
        qingsongRegSys.length === 0,
        `sharedFontRegistry.searchFonts("${q}") emitted duplicate system row: ${JSON.stringify(qingsongRegSys)}`,
      );
    }

    // Subdir layout verification
    const subdirYi = searchAvailableFonts('Qingsong Shouxie Ti Yi').find(
      (f) => f.family === 'Qingsong Shouxie Ti Yi',
    );
    assert(
      subdirYi?.path && subdirYi.path.endsWith('QingsongShouxietiYi-Regular.woff2') && existsSync(subdirYi.path),
      `Expected subdir path for Qingsong Shouxie Ti Yi, got ${JSON.stringify(subdirYi)}`,
    );

    // Flat layout verification in temp ZRJD_APP_ROOT: resources/assets/fonts/QingsongShouxietiYi-Regular.woff2
    const flatRoot = await cleanDir(path.join(workDir, 'flat_fonts_resources'));
    const flatFontsDir = await ensureDir(path.join(flatRoot, 'assets', 'fonts'));
    const srcWoff2 = path.join(REPO_ROOT, 'assets', 'fonts', 'qingsong-shouxieti-yi', 'QingsongShouxietiYi-Regular.woff2');
    const dstWoff2 = path.join(flatFontsDir, 'QingsongShouxietiYi-Regular.woff2');
    await copyFile(srcWoff2, dstWoff2);

    process.env.ZRJD_APP_ROOT = flatRoot;
    const flatMcpHits = searchAvailableFonts('轻松手写体');
    const flatYi = flatMcpHits.find((f) => f.family === 'Qingsong Shouxie Ti Yi');
    assert(
      flatYi &&
        flatYi.source === 'bundled' &&
        flatYi.path &&
        path.resolve(flatYi.path) === path.resolve(dstWoff2),
      `Flat font layout not resolved in searchAvailableFonts: ${JSON.stringify(flatMcpHits)}`,
    );
    assert(
      !flatMcpHits.some((f) => f.source === 'system' && /qingsong/i.test(f.family)),
      `Flat font layout emitted duplicate system row: ${JSON.stringify(flatMcpHits)}`,
    );

    const freshRegistry = new FontRegistry();
    const sysMap = await freshRegistry.discoverSystemFonts();
    assert(
      sysMap.has('qingsongshouxietiyiregular'),
      `FontRegistry.discoverSystemFonts() did not discover flat QingsongShouxietiYi-Regular.woff2`,
    );
    const freshHits = freshRegistry.searchFonts('轻松手写体');
    assert(
      freshHits.some((f) => f.family === 'Qingsong Shouxie Ti Yi' && f.category === 'builtin'),
      `Fresh FontRegistry.searchFonts("轻松手写体") missed builtin entry`,
    );
  } finally {
    if (prevEnvRoot === undefined) delete process.env.ZRJD_APP_ROOT;
    else process.env.ZRJD_APP_ROOT = prevEnvRoot;
    // Refresh cache back to repo root
    searchAvailableFonts('Qingsong');
  }

  console.log('PASS: Fonts search and subdir/flat layout discovery verified.');
}

async function testCueUpdateAndReplaceClipSlot(workDir: string): Promise<void> {
  console.log('=== [3/8] Testing edit_captions(cue_update) & [4/8] replace_clip_slot ===');

  // 3a: cue_update outer params, clamping, and miss message
  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
  tl.tracks.C1!.captions = {
    enabled: true,
    template: 'bili',
    pacing: 'word',
    words: [
      { id: 'c1', text: '原始一', start: 0, end: 1000 },
      { id: 'c2', text: '原始二', start: 1200, end: 2200 },
    ],
  };
  tl.captions = structuredClone(tl.tracks.C1!.captions);

  const updRes = applyCaptionsAction(tl, {
    action: 'cue_update',
    captionTrackId: 'C1',
    cueId: 'c1',
    text: '已更新',
    startMs: 500,
    endMs: 1800,
  });
  assert(updRes.result.updatedCount === 1, `Expected updatedCount === 1, got ${JSON.stringify(updRes.result)}`);
  const c1After = updRes.timeline.tracks.C1!.captions!.words!.find((w) => w.id === 'c1')!;
  assert(
    c1After.text === '已更新' && c1After.start === 500 && c1After.end === 1800,
    `cue_update outer-param mismatch: ${JSON.stringify(c1After)}`,
  );

  // Clamp when only startMs moves past existing end
  const minDurMs = Math.max(40, Math.round((2 / 30) * 1000));
  applyCaptionsAction(tl, {
    action: 'cue_update',
    captionTrackId: 'C1',
    cueId: 'c1',
    startMs: 2500,
  });
  const c1Clamped = tl.tracks.C1!.captions!.words!.find((w) => w.id === 'c1')!;
  assert(
    c1Clamped.start === 2500 && c1Clamped.end >= 2500 + minDurMs,
    `Expected clamped end >= ${2500 + minDurMs}, got ${JSON.stringify(c1Clamped)}`,
  );

  // Clamp when endMs < startMs
  applyCaptionsAction(tl, {
    action: 'cue_update',
    captionTrackId: 'C1',
    cueId: 'c2',
    startMs: 900,
    endMs: 400,
  });
  const c2Clamped = tl.tracks.C1!.captions!.words!.find((w) => w.id === 'c2')!;
  assert(
    c2Clamped.start === 900 && c2Clamped.end >= 900 + minDurMs,
    `Expected inverted endMs clamped >= ${900 + minDurMs}, got ${JSON.stringify(c2Clamped)}`,
  );

  // Miss case
  const missRes = applyCaptionsAction(tl, {
    action: 'cue_update',
    captionTrackId: 'C1',
    cueId: 'cue-missing',
    text: '不会命中',
  });
  assert(missRes.result.updatedCount === 0, `Expected updatedCount === 0 on miss`);
  assert(
    typeof missRes.result.message === 'string' &&
      missRes.result.message.trim().length > 0 &&
      typeof missRes.result.warning === 'string' &&
      missRes.result.warning.trim().length > 0,
    `Expected clear non-empty message & warning on cue_update miss: ${JSON.stringify(missRes.result)}`,
  );

  // 4: replace_clip_slot metadata update & attribute preservation
  const dataDir = await cleanDir(path.join(workDir, 'replace_slot_data'));
  const imgA = path.join(workDir, 'slot_src_a.png');
  const imgB = path.join(workDir, 'slot_src_b.png');
  await synthesizeTestImage(imgA, 640, 360);
  await synthesizeTestImage(imgB, 320, 180);

  const engine = new SessionEngine({ dataDir });
  try {
    const created = (await engine.executeTool(
      'create_project',
      { name: 'ReplaceSlotRegression', fps: 30, width: 1280, height: 720 },
      'ui',
    )) as { id: string };
    const projectId = created.id;
    const imp = (await engine.executeTool(
      'import_assets',
      { projectId, autoCommit: true, paths: [imgA, imgB] },
      'ui',
    )) as { imported: Array<{ id: string; name: string }> };
    const assetA = imp.imported.find((a) => a.name.includes('slot_src_a'))!;
    const assetB = imp.imported.find((a) => a.name.includes('slot_src_b'))!;

    const adds = (await engine.executeTool(
      'edit_item',
      {
        projectId,
        autoCommit: true,
        adds: [
          { type: 'image', assetId: assetA.id, track: 'V1', startFrame: 0, durationInFrames: 30 },
          {
            type: 'image',
            assetId: assetA.id,
            track: 'V1',
            startFrame: 30,
            durationInFrames: 45,
            transform: { x: 100, y: -50, scale: 0.75, rotation: 12, opacity: 0.85 },
            filters: { brightness: 1.15, contrast: 1.05, saturate: 0.9, blur: 2 },
            fadeInFrames: 5,
            fadeOutFrames: 7,
            effects: [{ assetId: 'builtin:fx-sepia', propertyOverrides: { intensity: 0.5 } }],
            keyframes: { opacity: [{ frame: 0, value: 0.5 }, { frame: 44, value: 1.0 }] },
          },
        ],
      },
      'ui',
    )) as { added: Array<{ item: { id: string } }> };
    const preId = adds.added[0]!.item.id;
    const slotId = adds.added[1]!.item.id;

    await engine.executeTool(
      'edit_item',
      {
        projectId,
        autoCommit: true,
        adds: [
          {
            type: 'transition',
            outgoingItemId: preId,
            incomingItemId: slotId,
            assetId: 'builtin:tr-cross-dissolve',
            durationInFrames: 10,
          },
        ],
      },
      'ui',
    );

    await engine.executeTool(
      'edit_item',
      {
        projectId,
        autoCommit: true,
        updates: [{ itemId: slotId, operation: 'replace_clip_slot', assetId: assetB.id }],
      },
      'ui',
    );

    const doc = await readProject(projectId, dataDir);
    const repTl = doc.timelines[doc.activeTimelineId]!;
    const item = repTl.items[slotId]!;
    const fullB = doc.media[assetB.id]!;
    assert(item.sourceAssetId === assetB.id, 'sourceAssetId not updated');
    assert(item.src === fullB.src, 'src not updated');
    assert(item.name === fullB.name, `name not updated: ${item.name} vs ${fullB.name}`);
    assert(
      item.sourceFilename === (fullB.sourceFilename ?? fullB.name),
      `sourceFilename not updated: ${String(item.sourceFilename)}`,
    );
    assert(
      item.originalFilePath === (fullB.originalFilePath ?? fullB.src),
      `originalFilePath not updated: ${String(item.originalFilePath)}`,
    );
    assert(item.startFrame === 30 && item.durationInFrames === 45, 'timing changed');
    assert(item.effects?.length === 1 && item.effects[0]!.assetId === 'builtin:fx-sepia', 'effects lost');
    assert(
      item.filters?.brightness === 1.15 &&
        item.filters?.contrast === 1.05 &&
        item.filters?.saturate === 0.9 &&
        item.filters?.blur === 2,
      `filters lost: ${JSON.stringify(item.filters)}`,
    );
    assert(item.keyframes?.opacity?.length === 2, 'keyframes lost');
    assert(
      item.transform?.x === 100 &&
        item.transform?.y === -50 &&
        item.transform?.scale === 0.75 &&
        item.transform?.rotation === 12 &&
        item.transform?.opacity === 0.85,
      `transform lost: ${JSON.stringify(item.transform)}`,
    );
    assert(item.fadeInFrames === 5 && item.fadeOutFrames === 7, 'fades lost');
    assert(Object.values(repTl.transitions).some((t) => t.incomingItemId === slotId), 'transition lost');
  } finally {
    engine.exportRunner.dispose();
  }

  console.log('PASS: cue_update & replace_clip_slot verified.');
}

async function testRectStrokeZeroAndWipe(): Promise<void> {
  console.log('=== [5/8] Testing rect strokeWidth=0 & entrance="wipe" (with drawStartSec/drawDurationSec preservation) ===');

  const W = 320;
  const H = 180;
  const FPS = 30;

  // 5a: strokeWidth=0, fillOpacity=0 -> zero non-transparent pixels
  {
    const s = resolveVectorShape({
      shapeKind: 'rect',
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
      strokeWidth: 0,
      fillOpacity: 0,
      color: '#ff0000',
    })!;
    assert(s.strokeWidth === 0, `Expected strokeWidth === 0, got ${s.strokeWidth}`);
    const c = createSurfaceCanvas(W, H);
    renderVectorShapeToContext(c.ctx, s, W, H, 10, FPS);
    const bounds = analyzeRgbaBounds(c.toRgbaSurface().data, W, H, 0);
    assert(bounds.count === 0, `rect strokeWidth=0 & fillOpacity=0 drew ${bounds.count} pixels`);
  }

  // 5b: strokeWidth=0, fillOpacity=100 -> fill only, zero border pixels outside fill box
  {
    const s = resolveVectorShape({
      shapeKind: 'rect',
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
      strokeWidth: 0,
      fillOpacity: 100,
      fillColor: '#22aa44',
      color: '#ff0000',
    })!;
    const c = createSurfaceCanvas(W, H);
    renderVectorShapeToContext(c.ctx, s, W, H, 10, FPS);
    const px = c.toRgbaSurface().data;
    const bounds = analyzeRgbaBounds(px, W, H, 8);
    assert(bounds.count > 10_000, `Expected filled rect pixels, got ${bounds.count}`);
    // Fill box is [80..240, 45..135]; verify zero stray border outside [79..241, 44..136] and no stroke color (#ff0000)
    assert(
      bounds.minX >= 79 && bounds.maxX <= 241 && bounds.minY >= 44 && bounds.maxY <= 136,
      `Found border pixels outside fill box: ${JSON.stringify(bounds)}`,
    );
    const centerIdx = (90 * W + 160) * 4;
    assert(px[centerIdx + 1]! > 140 && px[centerIdx]! < 60, 'Rect fill color unexpected');
  }

  // 5c: entrance="wipe", entranceFrames=20 -> monotonic left-to-right reveal at frames 5, 15, 25
  {
    const s = resolveVectorShape({
      shapeKind: 'rect',
      x: 0.05,
      y: 0.2,
      width: 0.945,
      height: 0.6,
      strokeWidth: 0,
      fillOpacity: 100,
      fillColor: '#d4af37',
      entrance: 'wipe',
      entranceFrames: 20,
    })!;
    assert(s.wipeEntranceFrames === 20, `Expected wipeEntranceFrames=20, got ${s.wipeEntranceFrames}`);

    const renderAt = (f: number) => {
      const c = createSurfaceCanvas(W, H);
      renderVectorShapeToContext(c.ctx, s, W, H, f, FPS);
      return analyzeRgbaBounds(c.toRgbaSurface().data, W, H, 8);
    };
    const b5 = renderAt(5);
    const b15 = renderAt(15);
    const b25 = renderAt(25);
    assert(
      b5.count > 0 && b5.count < b15.count && b15.count < b25.count,
      `Wipe pixel count did not grow monotonically: f5=${b5.count}, f15=${b15.count}, f25=${b25.count}`,
    );
    assert(
      b5.maxX < b15.maxX && b15.maxX <= b25.maxX,
      `Wipe right edge did not expand left-to-right: f5=${b5.maxX}, f15=${b15.maxX}, f25=${b25.maxX}`,
    );
  }

  // 5d: existing drawStartSec=0.5, drawDurationSec=1.0 takes precedence over entrance="wipe"
  {
    const s = resolveVectorShape({
      shapeKind: 'rect',
      x: 0.1,
      y: 0.2,
      width: 0.8,
      height: 0.6,
      strokeWidth: 0,
      fillOpacity: 100,
      fillColor: '#d4af37',
      entrance: 'wipe',
      entranceFrames: 10,
      drawStartSec: 0.5,
      drawDurationSec: 1.0,
    })!;
    assert(s.wipeEntranceFrames === 0, 'drawDurationSec > 0 must take precedence over wipeEntranceFrames');

    const c10 = createSurfaceCanvas(W, H);
    renderVectorShapeToContext(c10.ctx, s, W, H, 10, FPS); // 0.33s < 0.5s
    const b10 = analyzeRgbaBounds(c10.toRgbaSurface().data, W, H, 8);
    assert(b10.count === 0, `Expected frame 10 (before drawStartSec=0.5s) unrevealed, got ${b10.count}px`);

    const c30 = createSurfaceCanvas(W, H);
    renderVectorShapeToContext(c30.ctx, s, W, H, 30, FPS); // 1.0s = 50% of drawDurationSec
    const b30 = analyzeRgbaBounds(c30.toRgbaSurface().data, W, H, 8);

    const c60 = createSurfaceCanvas(W, H);
    renderVectorShapeToContext(c60.ctx, s, W, H, 60, FPS); // settled
    const b60 = analyzeRgbaBounds(c60.toRgbaSurface().data, W, H, 8);

    assert(
      b30.count > 0 && b30.maxX < b60.maxX,
      `Expected frame 30 partially revealed: f30=${JSON.stringify(b30)}, f60=${JSON.stringify(b60)}`,
    );
  }

  console.log('PASS: rect strokeWidth=0 & entrance="wipe" verified.');
}

async function testTypewriterCursor(): Promise<void> {
  console.log('=== [6/8] Testing text typewriterCursor & typewriterCursorColor ===');

  const W = 640;
  const H = 360;
  const FPS = 30;

  const baseProps = {
    text: '打字机光标测试',
    fontSize: 48,
    color: '#ffffff',
    entrance: 'typewriter',
    entranceFrames: 24,
    exit: 'none',
    durationInFrames: 120,
    typewriterCursorColor: '#ff3300',
  };

  // Frame 0 with cursor=true -> red cursor visible
  const c0 = createSurfaceCanvas(W, H);
  renderTextLayerToContext(
    c0.ctx,
    makePlannedLayer('tw-0', 'text', { ...baseProps, typewriterCursor: true }, 0, W, H),
    W,
    H,
    FPS,
  );
  const red0 = findRedCursorPixels(c0.toRgbaSurface().data, W, H);
  assert(red0.count > 20, `Expected red cursor at frame 0, got ${red0.count} pixels`);

  // Frame 12 (mid-typing) with cursor=true -> red cursor visible
  const c12 = createSurfaceCanvas(W, H);
  renderTextLayerToContext(
    c12.ctx,
    makePlannedLayer('tw-12', 'text', { ...baseProps, typewriterCursor: true }, 12, W, H),
    W,
    H,
    FPS,
  );
  const red12 = findRedCursorPixels(c12.toRgbaSurface().data, W, H);
  assert(red12.count > 20, `Expected red cursor at mid-typing frame 12, got ${red12.count} pixels`);
  assert(red12.minX > red0.minX, `Expected cursor to advance rightwards during typing: f0=${red0.minX}, f12=${red12.minX}`);

  // Post-typing 2 Hz blink: frame 30 (1.0s -> floor(2)%2===0 -> ON), frame 45 (1.5s -> floor(3)%2===1 -> OFF)
  const c30 = createSurfaceCanvas(W, H);
  renderTextLayerToContext(
    c30.ctx,
    makePlannedLayer('tw-30', 'text', { ...baseProps, typewriterCursor: true }, 30, W, H),
    W,
    H,
    FPS,
  );
  const red30 = findRedCursorPixels(c30.toRgbaSurface().data, W, H);
  assert(red30.count > 20, `Expected post-typing blink ON at frame 30, got ${red30.count}`);

  const c45 = createSurfaceCanvas(W, H);
  renderTextLayerToContext(
    c45.ctx,
    makePlannedLayer('tw-45', 'text', { ...baseProps, typewriterCursor: true }, 45, W, H),
    W,
    H,
    FPS,
  );
  const red45 = findRedCursorPixels(c45.toRgbaSurface().data, W, H);
  assert(red45.count === 0, `Expected post-typing blink OFF at frame 45, got ${red45.count}`);

  // Default typewriterCursor=false -> zero red cursor pixels at frame 0, 12, 30
  for (const f of [0, 12, 30]) {
    const cOff = createSurfaceCanvas(W, H);
    renderTextLayerToContext(
      cOff.ctx,
      makePlannedLayer(`tw-off-${f}`, 'text', { ...baseProps, typewriterCursor: false }, f, W, H),
      W,
      H,
      FPS,
    );
    const redOff = findRedCursorPixels(cOff.toRgbaSurface().data, W, H);
    assert(redOff.count === 0, `typewriterCursor=false drew ${redOff.count} red cursor pixels at frame ${f}`);
  }

  // LayerTextureProvider must NOT cache-freeze post-typing blink frames when typewriterCursor=true
  const provider = new DefaultLayerTextureProvider({ fps: FPS });
  const surf30 = await provider.getLayerSurface(
    makePlannedLayer('tw-prov', 'text', { ...baseProps, typewriterCursor: true }, 30, W, H),
    W,
    H,
  );
  const surf45 = await provider.getLayerSurface(
    makePlannedLayer('tw-prov', 'text', { ...baseProps, typewriterCursor: true }, 45, W, H),
    W,
    H,
  );
  assert(surf30 !== surf45, 'LayerTextureProvider froze post-typing cursor blink frames into same cached surface');

  console.log('PASS: typewriterCursor & typewriterCursorColor verified.');
}

async function testVerticalRlWritingMode(): Promise<void> {
  console.log('=== [7/8] Testing text writingMode: "vertical-rl" ===');

  const W = 640;
  const H = 360;
  const FPS = 30;
  const propsV = {
    text: '甲乙丙丁\n戊己',
    fontSize: 36,
    lineHeight: 1.3,
    color: '#f4ecda',
    writingMode: 'vertical-rl',
    strokeWidth: 2,
    strokeColor: '#1c1816',
    shadowEnabled: true,
    shadowColor: 'rgba(0,0,0,0.6)',
    shadowBlur: 6,
    entrance: 'none',
    exit: 'none',
  };
  const propsH = {
    ...propsV,
    writingMode: 'horizontal',
  };

  const styleV = resolveTextStyle(propsV);
  const layoutV = computeTextLayoutBox(null, styleV, W, H);
  assert(layoutV.writingMode === 'vertical-rl', 'computeTextLayoutBox did not return vertical-rl');
  assert(layoutV.lines.length === 2 && layoutV.lines[0] === '甲乙丙丁' && layoutV.lines[1] === '戊己', `Unexpected vertical columns: ${JSON.stringify(layoutV.lines)}`);

  const cV = createSurfaceCanvas(W, H);
  renderTextLayerToContext(cV.ctx, makePlannedLayer('vrl', 'text', propsV, 10, W, H), W, H, FPS);
  const surfV = cV.toRgbaSurface();
  assertNonBlankSurface(surfV, 'vertical-rl text');

  const cH = createSurfaceCanvas(W, H);
  renderTextLayerToContext(cH.ctx, makePlannedLayer('hrz', 'text', propsH, 10, W, H), W, H, FPS);
  const surfH = cH.toRgbaSurface();

  const parityVH = computePixelParityMetrics(surfV.data, surfH.data, W, H);
  assert(parityVH.meanPerChannelDelta > 0.5, 'vertical-rl rendered identically to horizontal');

  // Column 0 (4 chars '甲乙丙丁') is on the right half of the box; Column 1 (2 chars '戊己') is on the left half.
  // Verify rendered pixel bounds match computeTextLayoutBox and right column has taller Y-span than left column.
  const boundsAll = analyzeRgbaBounds(surfV.data, W, H, 12);
  assert(
    Math.abs(boundsAll.minX - layoutV.boxX) <= 32 &&
      Math.abs(boundsAll.maxX - (layoutV.boxX + layoutV.boxW)) <= 32 &&
      Math.abs(boundsAll.minY - layoutV.boxY) <= 32 &&
      Math.abs(boundsAll.maxY - (layoutV.boxY + layoutV.boxH)) <= 32,
    `Rendered vertical-rl bounds ${JSON.stringify(boundsAll)} diverged from computeTextLayoutBox ${JSON.stringify({ boxX: layoutV.boxX, boxY: layoutV.boxY, boxW: layoutV.boxW, boxH: layoutV.boxH })}`,
  );

  // Split horizontally at layoutV.boxX + layoutV.boxW / 2
  const midX = Math.round(layoutV.boxX + layoutV.boxW / 2);
  let rightMinY = H;
  let rightMaxY = -1;
  let leftMinY = H;
  let leftMaxY = -1;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (surfV.data[(y * W + x) * 4 + 3]! > 20) {
        if (x >= midX) {
          if (y < rightMinY) rightMinY = y;
          if (y > rightMaxY) rightMaxY = y;
        } else {
          if (y < leftMinY) leftMinY = y;
          if (y > leftMaxY) leftMaxY = y;
        }
      }
    }
  }
  const rightYSpan = rightMaxY - rightMinY;
  const leftYSpan = leftMaxY - leftMinY;
  assert(
    rightYSpan > styleV.fontSize * 3 && leftYSpan > styleV.fontSize && rightYSpan > leftYSpan * 1.35,
    `Expected column 0 (right, 4 chars) vertically stacked and taller than column 1 (left, 2 chars): rightSpan=${rightYSpan}, leftSpan=${leftYSpan}`,
  );

  console.log('PASS: writingMode="vertical-rl" verified.');
}

async function testWhipAnimationsAndTransitionDirection(workDir: string): Promise<void> {
  console.log('=== [8/8] Testing TITLE_ANIMATIONS whip-left/right & builtin:tr-whip-pan direction ===');

  assert(
    TITLE_ANIMATIONS.some((a) => a.id === 'whip-left') && TITLE_ANIMATIONS.some((a) => a.id === 'whip-right'),
    'TITLE_ANIMATIONS missing whip-left or whip-right',
  );

  const W = 640;
  const H = 360;
  const FPS = 30;
  const renderWhip = (kind: 'whip-left' | 'whip-right' | 'none', frame: number) => {
    const c = createSurfaceCanvas(W, H);
    renderTextLayerToContext(
      c.ctx,
      makePlannedLayer(
        `whip-${kind}-${frame}`,
        'text',
        {
          text: '甩入标题',
          fontSize: 48,
          color: '#f4ecda',
          entrance: kind,
          entranceFrames: 20,
          exit: 'none',
        },
        frame,
        W,
        H,
      ),
      W,
      H,
      FPS,
    );
    return analyzeRgbaBounds(c.toRgbaSurface().data, W, H, 8);
  };

  // Early entrance frame (frame 3, p = 0.15): whip-left centroid X < center < whip-right centroid X
  const leftEarly = renderWhip('whip-left', 3);
  const rightEarly = renderWhip('whip-right', 3);
  const centerSettled = renderWhip('none', 25);
  assert(
    leftEarly.count > 0 && rightEarly.count > 0,
    `Whip entrance rendered blank at frame 3: left=${leftEarly.count}, right=${rightEarly.count}`,
  );
  assert(
    leftEarly.centroidX < centerSettled.centroidX - 30 && rightEarly.centroidX > centerSettled.centroidX + 30,
    `Expected whip-left (${leftEarly.centroidX.toFixed(1)}) < center (${centerSettled.centroidX.toFixed(1)}) < whip-right (${rightEarly.centroidX.toFixed(1)})`,
  );

  // Spring overshoot around p = 0.65 (frame 13 of 20): whip-left overshoots past center to the right
  const leftOvershoot = renderWhip('whip-left', 13);
  assert(
    leftOvershoot.centroidX > centerSettled.centroidX + 2,
    `Expected whip-left spring overshoot past center (${centerSettled.centroidX.toFixed(1)}) at frame 13, got ${leftOvershoot.centroidX.toFixed(1)}`,
  );

  // Settled at frame 25
  const leftSettled = renderWhip('whip-left', 25);
  assert(
    Math.abs(leftSettled.centroidX - centerSettled.centroidX) < 1.5,
    `whip-left did not settle at center: ${leftSettled.centroidX.toFixed(1)} vs ${centerSettled.centroidX.toFixed(1)}`,
  );

  // builtin:tr-whip-pan direction='left' vs 'right' vs omitted on UnifiedCompositor (CPU path)
  const textures = new DefaultLayerTextureProvider({ fps: FPS });
  const decodePool = new DualModeVideoDecodePool({ mode: 'preview' });
  const compositor = new UnifiedCompositor({ forceCpu: true });
  await compositor.init(undefined);

  const renderWhipPan = async (direction?: 'left' | 'right'): Promise<Uint8Array> => {
    const doc = createEmptyProjectDoc({ id: `wp-${direction ?? 'default'}`, name: 'WhipPan', fps: FPS, width: 320, height: 180 });
    const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: FPS, width: 320, height: 180 });
    tl.items.c1 = { id: 'c1', track: 'V1', startFrame: 0, durationInFrames: 30, name: 'c1', kind: 'solid', props: { paperPreset: 'none', color: '#1e64c8' } };
    tl.items.c2 = { id: 'c2', track: 'V1', startFrame: 30, durationInFrames: 30, name: 'c2', kind: 'solid', props: { paperPreset: 'none', color: '#d4af37' } };
    tl.itemOrderByTrack.V1 = ['c1', 'c2'];
    tl.transitions.tr = {
      id: 'tr',
      type: 'whip-pan',
      durationInFrames: 20,
      outgoingItemId: 'c1',
      incomingItemId: 'c2',
      trackId: 'V1',
      enabled: true,
      ...(direction ? { direction } : {}),
    };
    doc.timelines.main = tl;
    const plan = planFrame(doc, 'main', 27); // progress = (27 - 20) / 20 = 0.35
    await compositor.renderFrame(plan, textures, decodePool);
    return new Uint8Array(compositor.readPixelsTopDown());
  };

  try {
    const pxLeft = await renderWhipPan('left');
    const pxRight = await renderWhipPan('right');
    const pxOmitted = await renderWhipPan(undefined);

    const diffLR = computePixelParityMetrics(pxLeft, pxRight, 320, 180);
    assert(
      diffLR.meanPerChannelDelta > 2.0,
      `Expected whip-pan left vs right at progress=0.35 to differ significantly, got MAE=${diffLR.meanPerChannelDelta.toFixed(3)}`,
    );
    const diffDefault = computePixelParityMetrics(pxLeft, pxOmitted, 320, 180);
    assert(
      diffDefault.meanPerChannelDelta === 0,
      `Expected omitted whip-pan direction to match 'left', got MAE=${diffDefault.meanPerChannelDelta}`,
    );
  } finally {
    compositor.dispose();
    await decodePool.dispose();
  }

  // Invalid direction throws a clear validation error in buildTransitionRecord & edit_item
  const badDoc = createEmptyProjectDoc({ id: 'bad-tr', name: 'BadTr', fps: FPS, width: 320, height: 180 });
  const badTl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: FPS, width: 320, height: 180 });
  badTl.items.c1 = { id: 'c1', track: 'V1', startFrame: 0, durationInFrames: 30, name: 'c1', kind: 'solid' };
  badTl.items.c2 = { id: 'c2', track: 'V1', startFrame: 30, durationInFrames: 30, name: 'c2', kind: 'solid' };
  badTl.itemOrderByTrack.V1 = ['c1', 'c2'];
  badDoc.timelines.main = badTl;

  let threwBuild = false;
  try {
    buildTransitionRecord(badDoc, badTl, {
      assetId: 'builtin:tr-whip-pan',
      outgoingItemId: 'c1',
      incomingItemId: 'c2',
      durationInFrames: 12,
      direction: 'diagonal',
    });
  } catch (err) {
    threwBuild = err instanceof Error && /direction|方向|diagonal/i.test(err.message);
  }
  assert(threwBuild, 'buildTransitionRecord did not reject invalid direction="diagonal"');

  const errDataDir = await cleanDir(path.join(workDir, 'tr_dir_err_data'));
  const engine = new SessionEngine({ dataDir: errDataDir });
  try {
    const created = (await engine.executeTool('create_project', { name: 'BadTrDir' }, 'ui')) as { id: string };
    const adds = (await engine.executeTool(
      'edit_item',
      {
        projectId: created.id,
        autoCommit: true,
        adds: [
          { type: 'solid', track: 'V1', startFrame: 0, durationInFrames: 30 },
          { type: 'solid', track: 'V1', startFrame: 30, durationInFrames: 30 },
        ],
      },
      'ui',
    )) as { added: Array<{ item: { id: string } }> };
    let threwTool = false;
    try {
      await engine.executeTool(
        'edit_item',
        {
          projectId: created.id,
          autoCommit: true,
          adds: [
            {
              type: 'transition',
              assetId: 'builtin:tr-whip-pan',
              outgoingItemId: adds.added[0]!.item.id,
              incomingItemId: adds.added[1]!.item.id,
              durationInFrames: 10,
              direction: 'diagonal',
            },
          ],
        },
        'ui',
      );
    } catch (err) {
      threwTool = err instanceof Error && /direction|方向|diagonal/i.test(err.message);
    }
    assert(threwTool, 'edit_item did not reject invalid transition direction="diagonal"');
  } finally {
    engine.exportRunner.dispose();
  }

  console.log('PASS: whip-left/whip-right & builtin:tr-whip-pan direction verified.');
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'v026_parity_fixes'));
  await testResolveAppAssetRootAndLibrarySound(workDir);
  await testBundledFontsAndSearch(workDir);
  await testCueUpdateAndReplaceClipSlot(workDir);
  await testRectStrokeZeroAndWipe();
  await testTypewriterCursor();
  await testVerticalRlWritingMode();
  await testWhipAnimationsAndTransitionDirection(workDir);
  console.log('PASS: verify-v026-parity-fixes.regression succeeded (all 8 sections passed).');
}

main().catch((err) => {
  console.error('verify-v026-parity-fixes.regression FAILED:', err);
  process.exit(1);
});
