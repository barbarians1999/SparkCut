import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createProject, saveProject } from '../src/core/projectStore';
import { isNv12Surface } from '../src/core/contracts';
import { FontRegistry } from '../src/layers/FontRegistry';
import { mapColorRangeTag, mapColorSpaceTag, probeMedia } from '../src/media/ffprobe';
import { extractFilmstripSprite } from '../src/media/FilmstripService';
import { ProxyManager, type ProxyUpdateEvent } from '../src/media/ProxyManager';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { extractWaveformPeaks } from '../src/media/WaveformService';
import { findElectronBinary, findElectronMainEntry } from '../src/server/HeadlessExportRunner';
import { ImportedFontStore, standaloneFontFace } from '../src/server/ImportedFontStore';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  assert,
  cleanDir,
  getFfmpegBins,
  REPO_ROOT,
  runProcess,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

// ── Synthetic Multi-Face TTC / TTF Font Builder ───────────────────────────────

function sfntChecksum(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const word =
      (((bytes[i] ?? 0) << 24) |
        ((bytes[i + 1] ?? 0) << 16) |
        ((bytes[i + 2] ?? 0) << 8) |
        (bytes[i + 3] ?? 0)) >>>
      0;
    sum = (sum + word) >>> 0;
  }
  return sum;
}

function encodeUtf16Be(text: string): Uint8Array {
  const buf = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    buf[i * 2] = (code >> 8) & 0xff;
    buf[i * 2 + 1] = code & 0xff;
  }
  return buf;
}

function buildNameTable(entries: Array<{ language: number; nameId: number; text: string }>): Uint8Array {
  const stringChunks = entries.map((e) => encodeUtf16Be(e.text));
  const headerLen = 6 + entries.length * 12;
  const strLen = stringChunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(headerLen + strLen);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0); // format 0
  view.setUint16(2, entries.length);
  view.setUint16(4, headerLen);

  let strOffset = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    const bytes = stringChunks[i]!;
    const recAt = 6 + i * 12;
    view.setUint16(recAt, 3); // Windows platform
    view.setUint16(recAt + 2, 1); // Unicode BMP
    view.setUint16(recAt + 4, e.language);
    view.setUint16(recAt + 6, e.nameId);
    view.setUint16(recAt + 8, bytes.length);
    view.setUint16(recAt + 10, strOffset);
    out.set(bytes, headerLen + strOffset);
    strOffset += bytes.length;
  }
  return out;
}

function buildHeadTable(unitsPerEm = 1000): Uint8Array {
  const out = new Uint8Array(54);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x00010000); // major.minor
  view.setUint32(4, 0x00010000); // fontRevision
  view.setUint32(12, 0x5f0f3cf5); // magicNumber
  view.setUint16(18, unitsPerEm);
  view.setInt16(40, 1000); // xMax
  view.setInt16(42, 1000); // yMax
  view.setUint16(46, 8); // lowestRecPPEM
  return out;
}

function buildCmapTable(): Uint8Array {
  // Minimal valid format 0 cmap
  const out = new Uint8Array(12 + 262);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0); // version
  view.setUint16(2, 1); // numTables
  view.setUint16(4, 3); // platformID
  view.setUint16(6, 1); // encodingID
  view.setUint32(8, 12); // offset
  view.setUint16(12, 0); // format 0
  view.setUint16(14, 262); // length
  return out;
}

function buildOs2Table(weight: number): Uint8Array {
  const out = new Uint8Array(78);
  const view = new DataView(out.buffer);
  view.setUint16(0, 1); // version
  view.setUint16(4, weight); // usWeightClass
  view.setUint16(6, 5); // usWidthClass
  return out;
}

interface SyntheticFaceSpec {
  familyEn: string;
  familyZh: string;
  subfamily: string;
  fullName: string;
  postscriptName: string;
  weight: number;
}

function buildTwoFaceTtc(faceA: SyntheticFaceSpec, faceB: SyntheticFaceSpec): Uint8Array {
  const makeTables = (spec: SyntheticFaceSpec): Array<{ tag: string; data: Uint8Array }> => {
    const nameData = buildNameTable([
      { language: 0x0804, nameId: 1, text: spec.familyZh },
      { language: 0x0409, nameId: 1, text: spec.familyEn },
      { language: 0x0409, nameId: 2, text: spec.subfamily },
      { language: 0x0804, nameId: 4, text: spec.familyZh },
      { language: 0x0409, nameId: 4, text: spec.fullName },
      { language: 0x0409, nameId: 6, text: spec.postscriptName },
      { language: 0x0409, nameId: 16, text: spec.familyEn },
    ]);
    return [
      { tag: 'OS/2', data: buildOs2Table(spec.weight) },
      { tag: 'cmap', data: buildCmapTable() },
      { tag: 'head', data: buildHeadTable() },
      { tag: 'name', data: nameData },
    ];
  };

  const faces = [makeTables(faceA), makeTables(faceB)];
  const pad4 = (len: number) => Math.ceil(len / 4) * 4;

  const ttcfHeaderSize = 12 + faces.length * 4;
  const sfntHeadersSize = faces.map((t) => 12 + t.length * 16);
  const faceOffsets: number[] = [];
  let cursor = ttcfHeaderSize;
  for (let i = 0; i < faces.length; i += 1) {
    faceOffsets.push(cursor);
    cursor += sfntHeadersSize[i]!;
  }

  const tablePlacements: Array<Array<{ tag: string; data: Uint8Array; offset: number }>> = [];
  for (const tables of faces) {
    const placed: Array<{ tag: string; data: Uint8Array; offset: number }> = [];
    for (const t of tables) {
      placed.push({ tag: t.tag, data: t.data, offset: cursor });
      cursor += pad4(t.data.length);
    }
    tablePlacements.push(placed);
  }

  const out = new Uint8Array(cursor);
  const view = new DataView(out.buffer);
  out.set([0x74, 0x74, 0x63, 0x66], 0); // 'ttcf'
  view.setUint32(4, 0x00010000);
  view.setUint32(8, faces.length);
  for (let i = 0; i < faces.length; i += 1) {
    view.setUint32(12 + i * 4, faceOffsets[i]!);
  }

  for (let f = 0; f < faces.length; f += 1) {
    const fOff = faceOffsets[f]!;
    const placed = tablePlacements[f]!;
    view.setUint32(fOff, 0x00010000); // TTF sfntVersion
    view.setUint16(fOff + 4, placed.length);
    const maxPow2 = 2 ** Math.floor(Math.log2(placed.length));
    view.setUint16(fOff + 6, maxPow2 * 16);
    view.setUint16(fOff + 8, Math.log2(maxPow2));
    view.setUint16(fOff + 10, placed.length * 16 - maxPow2 * 16);

    for (let i = 0; i < placed.length; i += 1) {
      const t = placed[i]!;
      out.set(t.data, t.offset);
      const dirAt = fOff + 12 + i * 16;
      for (let c = 0; c < 4; c += 1) {
        out[dirAt + c] = t.tag.charCodeAt(c);
      }
      view.setUint32(dirAt + 4, sfntChecksum(t.data));
      view.setUint32(dirAt + 8, t.offset);
      view.setUint32(dirAt + 12, t.data.length);
    }
  }

  return out;
}

// ── Fixture Helpers ───────────────────────────────────────────────────────────

async function synthesizeWav(outPath: string, durationSec = 6, freq = 523): Promise<string> {
  if (existsSync(outPath)) return outPath;
  await mkdir(path.dirname(outPath), { recursive: true });
  const { ffmpeg } = await getFfmpegBins();
  const res = await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${freq}:sample_rate=48000:duration=${durationSec}`,
    '-c:a',
    'pcm_s16le',
    outPath,
  ]);
  assert(res.exitCode === 0 && existsSync(outPath), `Failed to synthesize WAV: ${res.stderr}`);
  return outPath;
}

async function synthesizePng(outPath: string): Promise<string> {
  if (existsSync(outPath)) return outPath;
  await mkdir(path.dirname(outPath), { recursive: true });
  const { ffmpeg } = await getFfmpegBins();
  const res = await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=#3b82f6:size=320x180',
    '-frames:v',
    '1',
    outPath,
  ]);
  assert(res.exitCode === 0 && existsSync(outPath), `Failed to synthesize PNG: ${res.stderr}`);
  return outPath;
}

// ── Part 1: Backend & Media Pipeline Verification ─────────────────────────────

async function runBackendAndMediaTests(): Promise<{
  mp4Path: string;
  wavPath: string;
  pngPath: string;
  ttcPath: string;
}> {
  const fixturesDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block3_fixtures'));
  const cacheDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block3_cache'));

  const mp4Path = path.join(fixturesDir, 'sample_6s.mp4');
  const mp4CopyPath = path.join(fixturesDir, 'sample_6s_alt.mp4');
  const mp4UnusedPath = path.join(fixturesDir, 'sample_6s_unused.mp4');
  const wavPath = path.join(fixturesDir, 'sample_6s.wav');
  const pngPath = path.join(fixturesDir, 'unused_still.png');

  await synthesizeTestMp4(mp4Path, {
    durationSec: 6,
    width: 1280,
    height: 720,
    fps: 30,
    toneHz: 440,
    pattern: 'testsrc2',
  });
  await copyFile(mp4Path, mp4CopyPath);
  await copyFile(mp4Path, mp4UnusedPath);
  await synthesizeWav(wavPath, 6, 523);
  await synthesizePng(pngPath);

  console.log('=== [1/7] FilmstripService sprite & abort cleanup ===');
  const sprite = await extractFilmstripSprite({
    srcPath: mp4Path,
    cacheDir,
    count: 6,
    width: 160,
    height: 90,
  });
  assert(existsSync(sprite.filePath), `Filmstrip JPEG missing: ${sprite.filePath}`);
  const jpgBuf = await readFile(sprite.filePath);
  assert(
    jpgBuf.length > 2000 && jpgBuf[0] === 0xff && jpgBuf[1] === 0xd8,
    `Invalid filmstrip JPEG (${jpgBuf.length} bytes)`,
  );
  assert(sprite.frameCount === 6, `Expected frameCount=6, got ${sprite.frameCount}`);

  // Abort test on uncached extract range
  const ac = new AbortController();
  const abortTimer = setTimeout(() => ac.abort(), 5);
  let aborted = false;
  try {
    await extractFilmstripSprite({
      srcPath: mp4CopyPath,
      cacheDir,
      startMs: 120,
      endMs: 5800,
      count: 16,
      width: 160,
      height: 90,
      signal: ac.signal,
    });
  } catch (err) {
    aborted = (err as { name?: string })?.name === 'AbortError' || /abort/i.test(String(err));
  } finally {
    clearTimeout(abortTimer);
  }
  assert(aborted, 'Expected extractFilmstripSprite to abort cleanly via AbortController');
  await new Promise((r) => setTimeout(r, 150));
  const filmstripFiles = await readdir(path.join(cacheDir, 'filmstrips'));
  assert(
    filmstripFiles.every((f) => !f.includes('.tmp-')),
    `Orphan .tmp-* filmstrip files left after abort: ${filmstripFiles.join(', ')}`,
  );
  console.log('PASS: Filmstrip sprite JPEG & abort .tmp-* cleanup verified.');

  console.log('=== [2/7] WaveformService integer peaks (0..255) ===');
  const peaks = await extractWaveformPeaks({
    srcPath: wavPath,
    cacheDir,
    samples: 120,
  });
  assert(peaks.samples.length === 120, `Expected 120 waveform samples, got ${peaks.samples.length}`);
  assert(peaks.durationSec > 5.5, `Expected durationSec > 5.5, got ${peaks.durationSec}`);
  assert(
    peaks.samples.every((v) => Number.isInteger(v) && v >= 0 && v <= 255),
    'Waveform peaks must all be integers in [0, 255]',
  );
  assert(Math.max(...peaks.samples) > 0, 'Expected non-zero waveform peaks for 523Hz sine');
  console.log('PASS: WaveformService 0..255 integer peaks verified.');

  console.log('=== [3/7] ProxyManager transcode, path routing, Windows pause & cache protection ===');
  const proxyCacheDir = path.join(cacheDir, 'proxy_pool');
  const pm = new ProxyManager({
    cacheDir: proxyCacheDir,
    proxyResolution: '540p',
    concurrency: 1,
  });
  try {
    await pm.enqueueProxy('vid-1', mp4Path, { force: true });
    await pm.waitForIdle();
    assert(pm.hasProxy('vid-1'), 'Expected proxy ready for vid-1');

    const previewSmooth = pm.resolvePlaybackPath('vid-1', mp4Path, 'preview', 'smooth');
    const previewOrig = pm.resolvePlaybackPath('vid-1', mp4Path, 'preview', 'original');
    const exportSmooth = pm.resolvePlaybackPath('vid-1', mp4Path, 'export', 'smooth');
    assert(previewSmooth !== mp4Path && existsSync(previewSmooth), `Expected smooth preview proxy path, got ${previewSmooth}`);
    assert(previewOrig === mp4Path, `Original quality mode must return original path, got ${previewOrig}`);
    assert(exportSmooth === mp4Path, `Export mode must ALWAYS return original path, got ${exportSmooth}`);

    // Enqueue unused proxy too so we can verify cleanupCaches activePaths protection
    await pm.enqueueProxy('vid-unused', mp4UnusedPath, { force: true });
    await pm.waitForIdle();
    assert(pm.hasProxy('vid-unused'), 'Expected proxy ready for vid-unused');

    // Test setPausedByPlayback(true) aborting active transcode cleanly with zero .tmp-*.mp4 leftovers
    await pm.enqueueProxy('vid-2', mp4CopyPath, { force: true });
    await new Promise((r) => setTimeout(r, 40));
    pm.setPausedByPlayback(true);
    await new Promise((r) => setTimeout(r, 450));
    const proxyDirFiles = await readdir(path.join(proxyCacheDir, 'proxies'));
    assert(
      proxyDirFiles.every((f) => !f.includes('.tmp-')),
      `Proxy .tmp-*.mp4 leftovers after pause: ${proxyDirFiles.join(', ')}`,
    );

    const cleanupRes = await pm.cleanupCaches('inactive', [mp4Path]);
    assert(cleanupRes.removed >= 1, `Expected inactive proxy cleanup to remove >= 1 file, got ${cleanupRes.removed}`);
    assert(existsSync(previewSmooth), 'cleanupCaches must protect activePaths proxy!');
  } finally {
    pm.dispose();
  }

  // Test ProxyManager HW -> libx264 fallback cleanly using bogus hwEncoderOverride
  const fallbackProxyCacheDir = path.join(cacheDir, 'proxy_hw_fallback_pool');
  const pmFallback = new ProxyManager({
    cacheDir: fallbackProxyCacheDir,
    proxyResolution: '540p',
    concurrency: 1,
    hwPolicy: 'auto',
    hwEncoderOverride: 'h264_nonexistent_hw',
  });
  let fallbackReadyEvent: ProxyUpdateEvent | null = null;
  pmFallback.on('updated', (ev: ProxyUpdateEvent) => {
    if (ev.assetId === 'vid-hw-fallback' && ev.status === 'ready') {
      fallbackReadyEvent = ev;
    }
  });
  try {
    await pmFallback.enqueueProxy('vid-hw-fallback', mp4Path, { force: true });
    await pmFallback.waitForIdle();
    assert(pmFallback.hasProxy('vid-hw-fallback'), 'Expected ProxyManager HW fallback to produce ready proxy');
    const fallbackProxyPath = pmFallback.resolvePlaybackPath('vid-hw-fallback', mp4Path, 'preview', 'smooth');
    assert(
      fallbackProxyPath !== mp4Path && existsSync(fallbackProxyPath),
      `Expected fallback proxy path on disk, got ${fallbackProxyPath}`,
    );
    assert(
      fallbackReadyEvent !== null && (fallbackReadyEvent as ProxyUpdateEvent).encoderUsed === 'libx264',
      `Expected fallback encoderUsed=libx264, got ${JSON.stringify(fallbackReadyEvent)}`,
    );
    const probedProxy = await probeMedia(fallbackProxyPath);
    assert(
      probedProxy.kind === 'video' &&
        probedProxy.codec === 'h264' &&
        (probedProxy.width ?? 0) > 0 &&
        (probedProxy.height ?? 0) > 0 &&
        probedProxy.durationInFrames > 0,
      `Fallback proxy failed ffprobe validation: ${JSON.stringify(probedProxy)}`,
    );
    const fallbackFiles = await readdir(path.join(fallbackProxyCacheDir, 'proxies'));
    assert(
      fallbackFiles.every((f) => !f.includes('.tmp-')),
      `Proxy .tmp-*.mp4 leftovers after HW fallback: ${fallbackFiles.join(', ')}`,
    );
  } finally {
    pmFallback.dispose();
  }
  console.log('PASS: ProxyManager routing, Windows pause yield, active-path cleanup, and HW->libx264 fallback verified.');

  console.log('=== [4/7] DualModeVideoDecodePool srcPath cache isolation, NV12 surface & evictAsset ===');
  assert(
    mapColorSpaceTag('bt709') === 'bt709' &&
      mapColorSpaceTag('bt2020nc') === 'bt2020' &&
      mapColorSpaceTag(undefined) === 'bt601',
    'mapColorSpaceTag mismatch',
  );
  assert(
    mapColorRangeTag('pc') === 'pc' &&
      mapColorRangeTag('jpeg') === 'pc' &&
      mapColorRangeTag('tv') === 'tv' &&
      mapColorRangeTag(undefined) === 'tv',
    'mapColorRangeTag mismatch',
  );
  const decodePool = new DualModeVideoDecodePool({
    mode: 'preview',
    cacheDir: path.join(cacheDir, 'decode_pool'),
  });
  try {
    const f1 = await decodePool.getFrame('shared-id', mp4Path, 10, 30);
    const f2 = await decodePool.getFrame('shared-id', mp4CopyPath, 10, 30);
    const f1Nv12 = await decodePool.getFrameSurface('shared-id', mp4Path, 10, 30, 'nv12');
    assert(f1.width > 0 && f2.width > 0, 'Decoded frames invalid');
    assert(
      isNv12Surface(f1Nv12) &&
        f1Nv12.data.byteLength === Math.floor((f1Nv12.width * f1Nv12.height * 3) / 2),
      `Expected valid NV12 surface, got byteLength=${f1Nv12.data.byteLength}`,
    );
    const statsBefore = decodePool.getStats();
    assert(
      statsBefore.cachedFrames >= 3 &&
        statsBefore.observedDecodeMethods.length >= 1 &&
        statsBefore.decodePixelFormat === 'nv12',
      `Expected isolated RGBA+NV12 caches and telemetry, got ${JSON.stringify(statsBefore)}`,
    );
    decodePool.evictAsset('shared-id');
    const statsAfter = decodePool.getStats();
    assert(
      statsAfter.cachedFrames === 0 && statsAfter.cacheBytesUsed === 0,
      `Expected evictAsset to clear cache, got ${JSON.stringify(statsAfter)}`,
    );
  } finally {
    await decodePool.dispose();
  }
  console.log('PASS: DualModeVideoDecodePool srcPath/format cache isolation, NV12 decode & evictAsset verified.');

  console.log('=== [5/7] ImportedFontStore (.ttc splitting, SHA-256 dedup, persistence) & FontRegistry ===');
  const ttcBytes = buildTwoFaceTtc(
    {
      familyEn: 'TestFaceAlpha',
      familyZh: '测试字面甲',
      subfamily: 'Regular',
      fullName: 'TestFaceAlpha Regular',
      postscriptName: 'TestFaceAlpha-Regular',
      weight: 400,
    },
    {
      familyEn: 'TestFaceBeta',
      familyZh: '测试字面乙',
      subfamily: 'Bold',
      fullName: 'TestFaceBeta Bold',
      postscriptName: 'TestFaceBeta-Bold',
      weight: 700,
    },
  );
  const ttcPath = path.join(fixturesDir, 'test_two_faces.ttc');
  await writeFile(ttcPath, ttcBytes);

  // Extract face 0 as a standalone .ttf duplicate to test SHA-256 deduplication across TTC + TTF
  const face0Standalone = standaloneFontFace(ttcBytes, 0);
  const dupTtfPath = path.join(fixturesDir, 'test_face_alpha_dup.ttf');
  await writeFile(dupTtfPath, face0Standalone.bytes);

  const fontDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block3_fonts_data'));
  const fontStore = new ImportedFontStore({ dataDir: fontDataDir });
  const importRes = await fontStore.importFontFiles([ttcPath, dupTtfPath]);
  assert(importRes.errors.length === 0, `Unexpected font import errors: ${JSON.stringify(importRes.errors)}`);
  assert(importRes.imported.length === 2, `Expected 2 faces imported from .ttc, got ${importRes.imported.length}`);
  assert(importRes.skippedDuplicates === 1, `Expected 1 SHA-256 duplicate skipped, got ${importRes.skippedDuplicates}`);

  // Verify cross-project persistence via fresh store instance reading fonts/.imported-fonts.json
  const manifestPath = fontStore.manifestPath;
  assert(
    manifestPath.endsWith('.imported-fonts.json') && existsSync(manifestPath),
    `Expected .imported-fonts.json at ${manifestPath}`,
  );
  const fontStore2 = new ImportedFontStore({ dataDir: fontDataDir });
  const persisted = await fontStore2.listFonts();
  assert(persisted.length === 2, `Expected 2 persisted imported fonts, got ${persisted.length}`);

  const registry = new FontRegistry();
  registry.registerBundledFonts();
  registry.registerImportedFonts(persisted);
  const zhAliasHits = registry.searchFonts('测试字面甲', 'imported');
  assert(zhAliasHits.length === 1, `Expected Chinese alias match in imported fonts, got ${zhAliasHits.length}`);
  const builtinZhHits = registry.searchFonts('思源黑体', 'builtin');
  assert(builtinZhHits.length >= 1, `Expected Chinese alias match for 思源黑体, got ${builtinZhHits.length}`);
  console.log('PASS: ImportedFontStore .ttc split, SHA-256 dedup, persistence & FontRegistry Chinese search verified.');

  console.log('=== [6/7] SessionEngine manage_media_pool scan_unused & clean_unused ===');
  const poolDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block3_pool_data'));
  const engine = new SessionEngine({ dataDir: poolDataDir });
  const projRes = (await engine.executeTool(
    'create_project',
    { name: 'Media Pool Cleanup Test', fps: 30, width: 1280, height: 720 },
    'ui',
  )) as { id: string };
  const pid = projRes.id;
  await engine.executeTool('target_project', { projectId: pid }, 'ui');

  const impRes = (await engine.executeTool(
    'import_assets',
    { projectId: pid, autoCommit: true, paths: [mp4Path, wavPath, pngPath] },
    'ui',
  )) as { imported: Array<{ id: string; kind: string; name: string }> };
  assert(impRes.imported.length === 3, `Expected 3 imported assets, got ${impRes.imported.length}`);
  const vidAsset = impRes.imported.find((a) => a.kind === 'video')!;
  const audAsset = impRes.imported.find((a) => a.kind === 'audio')!;
  const imgAsset = impRes.imported.find((a) => a.kind === 'image')!;

  await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      adds: [
        { type: 'video', assetId: vidAsset.id, track: 'V1', startFrame: 0, durationInFrames: 120 },
        { type: 'audio', assetId: audAsset.id, track: 'A1', startFrame: 0, durationInFrames: 120 },
      ],
    },
    'ui',
  );

  const scanRes = (await engine.executeTool(
    'manage_media_pool',
    { projectId: pid, action: 'scan_unused' },
    'ui',
  )) as { unusedCount: number; usedCount: number; assets: Array<{ id: string }> };
  assert(scanRes.usedCount === 2 && scanRes.unusedCount === 1, `Unexpected scan_unused: ${JSON.stringify(scanRes)}`);
  assert(scanRes.assets[0]!.id === imgAsset.id, 'Expected unused_still.png reported as unused');

  const cleanRes = (await engine.executeTool(
    'manage_media_pool',
    { projectId: pid, autoCommit: true, action: 'clean_unused' },
    'ui',
  )) as { removedAssetIds: string[]; remainingCount: number };
  assert(
    cleanRes.removedAssetIds.length === 1 &&
      cleanRes.removedAssetIds[0] === imgAsset.id &&
      cleanRes.remainingCount === 2,
    `Unexpected clean_unused result: ${JSON.stringify(cleanRes)}`,
  );
  console.log('PASS: SessionEngine scan_unused & clean_unused protected used assets and removed unused ones.');

  return { mp4Path, wavPath, pngPath, ttcPath };
}

// ── Part 2: CDP Helpers & Real Desktop Electron GUI Verification ──────────────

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
  id: string;
  type: string;
  title: string;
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

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      const msg = JSON.parse(raw) as {
        id?: number;
        result?: unknown;
        error?: { code?: number; message?: string };
      };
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

  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP call timed out: ${method}`));
        }
      }, 20_000);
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

  async evalJs<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'unknown'}`,
      );
    }
    return res.result?.value as T;
  }

  async waitFor<T>(fnExpr: string, desc: string, timeoutMs = 20_000): Promise<T> {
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
    await this.settleFrames(4);
    const { data } = await this.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
    });
    const buf = Buffer.from(data, 'base64');
    assert(buf.length > 10_000, `Screenshot ${outPath} unexpectedly small (${buf.length} bytes)`);
    assert(
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
      `Screenshot ${outPath} missing PNG signature`,
    );
    await writeFile(outPath, buf);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForPageWsUrl(port: number, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await httpGetJson<CdpTarget[]>(`http://127.0.0.1:${port}/json/list`);
      const page = targets.find(
        (t) =>
          t.type === 'page' &&
          Boolean(t.webSocketDebuggerUrl) &&
          !t.url.startsWith('devtools://'),
      );
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`CDP page target did not appear on port ${port}`);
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

async function seedBlock3UiProject(
  dataDir: string,
  fixtures: { mp4Path: string; wavPath: string; pngPath: string },
): Promise<string> {
  const doc = await createProject({
    id: 'block3-ui-verify',
    name: 'Block 3 媒体与字体验收',
    fps: 30,
    width: 1280,
    height: 720,
    dataDir,
  });

  doc.media['asset-vid'] = {
    id: 'asset-vid',
    name: 'sample_6s.mp4',
    kind: 'video',
    src: fixtures.mp4Path,
    durationInFrames: 180,
    fps: 30,
    width: 1280,
    height: 720,
    hasAudio: true,
  };
  doc.media['asset-aud'] = {
    id: 'asset-aud',
    name: 'sample_6s.wav',
    kind: 'audio',
    src: fixtures.wavPath,
    durationInFrames: 180,
    fps: 30,
    hasAudio: true,
  };
  doc.media['asset-unused'] = {
    id: 'asset-unused',
    name: 'unused_still.png',
    kind: 'image',
    src: fixtures.pngPath,
    durationInFrames: 150,
    fps: 30,
    width: 320,
    height: 180,
    hasAudio: false,
  };

  const tl = doc.timelines[doc.activeTimelineId]!;
  tl.items['v1-video'] = {
    id: 'v1-video',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 180,
    srcInFrame: 0,
    sourceDurationInFrames: 180,
    name: '示例视频片段',
    kind: 'video',
    sourceAssetId: 'asset-vid',
    src: fixtures.mp4Path,
    width: 1280,
    height: 720,
  };
  tl.items['a1-audio'] = {
    id: 'a1-audio',
    track: 'A1',
    startFrame: 0,
    durationInFrames: 180,
    srcInFrame: 0,
    sourceDurationInFrames: 180,
    name: '示例音频片段',
    kind: 'audio',
    sourceAssetId: 'asset-aud',
    src: fixtures.wavPath,
    volume: 0.9,
  };
  tl.items['v2-text'] = {
    id: 'v2-text',
    track: 'V2',
    startFrame: 0,
    durationInFrames: 150,
    name: '字体标题测试',
    kind: 'text',
    props: {
      text: '左人剪刀 2.0 媒体与字体',
      fontSize: 66,
      color: '#f4ecda',
      entrance: 'none',
    },
  };
  tl.itemOrderByTrack.V1 = ['v1-video'];
  tl.itemOrderByTrack.A1 = ['a1-audio'];
  tl.itemOrderByTrack.V2 = ['v2-text'];

  await saveProject(doc, dataDir);
  return doc.id;
}

async function runDesktopGuiTests(fixtures: {
  mp4Path: string;
  wavPath: string;
  pngPath: string;
  ttcPath: string;
}): Promise<string[]> {
  console.log('=== [7/7] Real Desktop Electron GUI, Media Layers, Modals & Screenshots ===');
  const uiDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block3_ui_data'));
  const screenshotsDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block3_screenshots'));
  await seedBlock3UiProject(uiDataDir, fixtures);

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
  const savedScreenshots: string[] = [];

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
      `Boolean(document.querySelector('.zrjd-dashboard') && document.querySelector('.zrjd-project-card'))`,
      'Dashboard loaded',
    );
    // Import test_two_faces.ttc via real Electron IPC bridge before reload so App bootstrap registers it
    const fontImportResp = await cdp.evalJs<{ imported: Array<{ id: string }> }>(
      `window.zrjdApi.importFontFiles(${JSON.stringify([fixtures.ttcPath])})`,
    );
    assert(
      (fontImportResp.imported?.length ?? 0) === 2,
      `Expected 2 faces imported via zrjdApi.importFontFiles, got ${JSON.stringify(fontImportResp)}`,
    );

    await cdp.evalJs(`(() => {
      window.__preReloadMarker = true;
      localStorage.setItem('cc.skin', 'liquid-glass');
      localStorage.setItem('cc.skin.modePref', 'dark');
      localStorage.setItem('cc.locale', 'zh');
      return true;
    })()`);
    await cdp.send('Page.reload', { ignoreCache: false });
    await cdp.waitFor(
      `!window.__preReloadMarker && document.readyState === 'complete' && Boolean(document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
      'Dashboard ready after reload',
    );

    // Open project into Editor (retry inside waitFor in case initial bootstrap re-fetches projects)
    await cdp.waitFor(
      `(() => {
        const btn = document.querySelector('.zrjd-project-actions .zrjd-btn-primary');
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
      'Open project button clicked',
    );
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-topbar') && document.querySelectorAll('.zrjd-clip').length >= 3)`,
      'Editor opened with 3 clips',
    );

    // 1. Wait for Filmstrip sprite canvas + Waveform SVG path, verify .zrjd-topbar-meta single-line
    await cdp.waitFor(
      `(() => {
        const canvases = Array.from(document.querySelectorAll('.zrjd-clip-media-layers canvas'));
        const hasPaintedCanvas = canvases.some((c) => c.width > 0 && c.height > 0);
        const paths = Array.from(document.querySelectorAll('.zrjd-clip-media-layers svg path'));
        const hasWavePath = paths.some((p) => (p.getAttribute('d') || '').length > 10);
        return hasPaintedCanvas && hasWavePath;
      })()`,
      'Filmstrip canvas & waveform SVG rendered in timeline clips',
      25_000,
    );
    const metaHeight = await cdp.evalJs<number>(
      `document.querySelector('.zrjd-topbar-meta')?.clientHeight ?? 999`,
    );
    assert(metaHeight < 28, `Expected single-line .zrjd-topbar-meta (clientHeight < 28), got ${metaHeight}`);
    const shot1 = path.join(screenshotsDir, '01_block3_filmstrip_waveform.png');
    await cdp.capturePng(shot1);
    savedScreenshots.push(shot1);

    // 2. Click 音效配乐 (sfx) tab, verify bundled SFX load, switch back to 媒体 & open MediaSourceRangePanel
    await cdp.evalJs(`(() => {
      const sfxBtn = Array.from(document.querySelectorAll('.zrjd-rail-btn')).find((el) =>
        el.textContent?.includes('音效') || el.getAttribute('title')?.includes('音效配乐')
      );
      if (!sfxBtn) throw new Error('音效 rail button not found');
      sfxBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `document.querySelectorAll('.zrjd-library-scroll .zrjd-asset-card').length > 0`,
      'Bundled SFX entries rendered',
    );
    await cdp.evalJs(`(() => {
      const mediaBtn = Array.from(document.querySelectorAll('.zrjd-rail-btn')).find((el) =>
        el.textContent?.includes('素材') || el.getAttribute('title')?.includes('素材') || el.textContent?.includes('媒体')
      );
      if (!mediaBtn) throw new Error('素材/媒体 rail button not found');
      mediaBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-asset-card .zrjd-asset-name')).some((el) => el.textContent?.includes('sample_6s.mp4'))`,
      'Media assets visible',
    );
    await cdp.evalJs(`(() => {
      const card = Array.from(document.querySelectorAll('.zrjd-asset-card')).find((el) =>
        el.textContent?.includes('sample_6s.mp4')
      );
      if (!card) throw new Error('sample_6s.mp4 asset card missing');
      card.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-zrjd-surface="source-range"]'))`,
      'MediaSourceRangePanel pre-trim UI open',
    );
    const shot2 = path.join(screenshotsDir, '02_block3_pretrim_and_sfx.png');
    await cdp.capturePng(shot2);
    savedScreenshots.push(shot2);

    // 3. Toggle 流畅模式 / 原片画质 on PreviewCanvas, select V2 text clip, verify Inspector + ScalarControl + open FontPickerModal (已导入)
    await cdp.evalJs(`(() => {
      const grp = document.querySelector('[aria-label="预览画质模式"]');
      if (!grp) throw new Error('Preview quality toggle group missing');
      const btns = Array.from(grp.querySelectorAll('button'));
      const origBtn = btns.find((b) => b.textContent?.includes('原片画质'));
      const smoothBtn = btns.find((b) => b.textContent?.includes('流畅模式'));
      if (!origBtn || !smoothBtn) throw new Error('Quality buttons missing');
      origBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('[aria-label="预览画质模式"] button')).find((b) => b.textContent?.includes('原片画质'))?.getAttribute('aria-pressed') === 'true'`,
      'Preview quality switched to 原片画质',
    );
    await cdp.evalJs(`(() => {
      const grp = document.querySelector('[aria-label="预览画质模式"]');
      const smoothBtn = Array.from(grp.querySelectorAll('button')).find((b) => b.textContent?.includes('流畅模式'));
      smoothBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('[aria-label="预览画质模式"] button')).find((b) => b.textContent?.includes('流畅模式'))?.getAttribute('aria-pressed') === 'true'`,
      'Preview quality switched back to 流畅模式',
    );

    // Select text clip on V2
    await cdp.evalJs(`(() => {
      const textClip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('字体标题测试')
      );
      if (!textClip) throw new Error('v2-text clip missing');
      textClip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-inspector button[aria-expanded]') && document.querySelector('.zrjd-inspector input[type="range"]'))`,
      'Collapsible Inspector & ScalarControl rendered',
    );

    // Open FontPickerModal and switch to 已导入 tab
    await cdp.evalJs(`(() => {
      const btns = Array.from(document.querySelectorAll('.zrjd-inspector .zrjd-field button'));
      const fontBtn = btns.find((b) => b.textContent?.includes('默认字体') || b.closest('.zrjd-field')?.textContent?.includes('字体样式'));
      if (!fontBtn) throw new Error('Font picker trigger button missing in Inspector');
      fontBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="选择字体"]'))`,
      'FontPickerModal opened',
    );
    await cdp.evalJs(`(() => {
      const tabs = Array.from(document.querySelectorAll('[role="dialog"][aria-label="选择字体"] [role="tab"]'));
      const importedTab = tabs.find((t) => t.textContent?.includes('已导入'));
      if (!importedTab) throw new Error('已导入 tab missing');
      importedTab.click();
      return true;
    })()`);
    await cdp.waitFor(
      `document.querySelector('[role="dialog"][aria-label="选择字体"]')?.textContent?.includes('TestFaceAlpha')`,
      'Imported font TestFaceAlpha visible in 已导入 tab',
    );
    const shot3 = path.join(screenshotsDir, '03_block3_fontpicker_and_inspector.png');
    await cdp.capturePng(shot3);
    savedScreenshots.push(shot3);

    // Close FontPickerModal
    await cdp.evalJs(`document.querySelector('[role="dialog"][aria-label="选择字体"] button[aria-label="关闭"]').click()`);
    await cdp.waitFor(`!document.querySelector('[role="dialog"][aria-label="选择字体"]')`, 'FontPickerModal closed');

    // 4. Open SettingsModal -> 流畅代理与缓存 tab
    await cdp.evalJs(`document.querySelector('.zrjd-topbar button[aria-label="设置"]').click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[role="dialog"][aria-label="软件设置"]'))`, 'SettingsModal open');
    await cdp.evalJs(`(() => {
      const btns = Array.from(document.querySelectorAll('[role="dialog"][aria-label="软件设置"] button'));
      const proxyTab = btns.find((b) => b.textContent?.includes('流畅代理与缓存'));
      if (!proxyTab) throw new Error('流畅代理与缓存 tab missing');
      proxyTab.click();
      return true;
    })()`);
    await cdp.waitFor(
      `(() => {
        const dlg = document.querySelector('[role="dialog"][aria-label="软件设置"]');
        return Boolean(dlg && dlg.textContent?.includes('清理非当前工程缓存') && dlg.textContent?.includes('清空全部缓存'));
      })()`,
      'Proxy & cache tab rendered with cleanup buttons',
    );
    const shot4 = path.join(screenshotsDir, '04_block3_settings_proxy.png');
    await cdp.capturePng(shot4);
    savedScreenshots.push(shot4);

    // Close SettingsModal
    await cdp.evalJs(`document.querySelector('[role="dialog"][aria-label="软件设置"] button[aria-label="关闭"]').click()`);
    await cdp.waitFor(`!document.querySelector('[role="dialog"][aria-label="软件设置"]')`, 'SettingsModal closed');

    // 5. Open McpGuideModal -> verify dynamic http://127.0.0.1:<port>/mcp & 4 clients
    await cdp.evalJs(`document.querySelector('.zrjd-topbar button[aria-label="智能助手连接"]').click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[role="dialog"][aria-label="外部助手连接指引"]'))`, 'McpGuideModal open');
    await cdp.waitFor(
      `(() => {
        const dlg = document.querySelector('[role="dialog"][aria-label="外部助手连接指引"]');
        if (!dlg) return false;
        const codeTxt = dlg.querySelector('code')?.textContent ?? '';
        const hasEndpoint = /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/mcp$/.test(codeTxt.trim());
        const txt = dlg.textContent ?? '';
        return hasEndpoint && txt.includes('Claude Code') && txt.includes('Codex') && txt.includes('Cursor') && txt.includes('Antigravity');
      })()`,
      'McpGuideModal dynamic endpoint and 4 client rows verified',
    );
    const shot5 = path.join(screenshotsDir, '05_block3_mcp_guide.png');
    await cdp.capturePng(shot5);
    savedScreenshots.push(shot5);

    // Close McpGuideModal
    await cdp.evalJs(`document.querySelector('[role="dialog"][aria-label="外部助手连接指引"] button[aria-label="关闭"]').click()`);
    await cdp.waitFor(`!document.querySelector('[role="dialog"][aria-label="外部助手连接指引"]')`, 'McpGuideModal closed');

    // 6. Open VersionHistoryModal -> create named snapshot & verify it renders in list
    await cdp.evalJs(`document.querySelector('.zrjd-topbar button[aria-label="版本历史"]').click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[role="dialog"][aria-label="历史版本快照"]'))`, 'VersionHistoryModal open');
    await cdp.evalJs(`(() => {
      const dlg = document.querySelector('[role="dialog"][aria-label="历史版本快照"]');
      const input = dlg.querySelector('input[type="text"]');
      if (!input) throw new Error('Snapshot name input missing');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Block 3 验收里程碑');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await cdp.evalJs(`(() => {
      const dlg = document.querySelector('[role="dialog"][aria-label="历史版本快照"]');
      const saveBtn = Array.from(dlg.querySelectorAll('button')).find((b) => b.textContent?.includes('保存当前快照'));
      if (!saveBtn) throw new Error('Save snapshot button missing');
      saveBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `document.querySelector('[role="dialog"][aria-label="历史版本快照"]')?.textContent?.includes('Block 3 验收里程碑')`,
      'Created snapshot visible in VersionHistoryModal list',
    );
    const shot6 = path.join(screenshotsDir, '06_block3_version_history.png');
    await cdp.capturePng(shot6);
    savedScreenshots.push(shot6);

    // Close modal & Electron cleanly
    await cdp.evalJs(`document.querySelector('[role="dialog"][aria-label="历史版本快照"] button[aria-label="关闭"]').click()`).catch(() => {});
    await cdp.evalJs(`window.zrjdApi.windowControl('close')`).catch(() => {});
    cdp.close();
    cdp = null;

    const exitCode = await Promise.race([
      exitPromise,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 8_000)),
    ]);
    if (exitCode !== 0) {
      await killProcessTree(electronPid);
      throw new Error(`Electron did not exit cleanly with code 0 (got ${exitCode}). stderr:\n${stderr}`);
    }

    await new Promise((r) => setTimeout(r, 400));
    if (electronPid > 0) {
      assert(!(await isPidRunning(electronPid)), `Electron root PID ${electronPid} still alive`);
      const leftovers = await listChildPidsWindows(electronPid);
      assert(leftovers.length === 0, `Orphan child processes left behind: ${leftovers.join(', ')}`);
    }

    console.log('PASS: All 6 Block 3 screenshots captured and verified with 0 orphan processes.');
    for (const s of savedScreenshots) {
      console.log(`  SCREENSHOT: ${s}`);
    }
    return savedScreenshots;
  } finally {
    if (cdp) cdp.close();
    if (electronPid > 0 && (await isPidRunning(electronPid))) {
      await killProcessTree(electronPid);
    }
  }
}

async function main(): Promise<void> {
  const fixtures = await runBackendAndMediaTests();
  await runDesktopGuiTests(fixtures);
}

main().catch((err) => {
  console.error('verify-block3-media-fonts FAILED:', err);
  process.exit(1);
});
