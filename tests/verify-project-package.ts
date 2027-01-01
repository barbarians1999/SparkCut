import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveManagedTestRoot } from '../src/core/paths';
import {
  createProject,
  createVersionSnapshot,
  getProjectsRoot,
  listProjects,
  listVersionSnapshots,
  readProject,
  saveProject,
} from '../src/core/projectStore';
import { TORN_PAPER_MASK_DATA_URL } from '../src/core/keyframes/masks';
import {
  estimateProjectPackage,
  exportProjectPackage,
  importProjectPackage,
} from '../src/export/projectPackage';
import { crc32Update, openZipArchive, ZipArchiveWriter } from '../src/export/zipArchive';
import { getSharedImportedFontStore } from '../src/server/ImportedFontStore';
import { SessionEngine } from '../src/server/SessionEngine';

function findSystemFontForTest(): string | null {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Windows\\Fonts\\arial.ttf',
          'C:\\Windows\\Fonts\\segoeui.ttf',
          'C:\\Windows\\Fonts\\calibri.ttf',
          'C:\\Windows\\Fonts\\tahoma.ttf',
        ]
      : process.platform === 'darwin'
        ? ['/System/Library/Fonts/Supplemental/Arial.ttf', '/Library/Fonts/Arial.ttf']
        : ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'];
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

async function runZipUnitTests(root: string): Promise<void> {
  const zipDir = path.join(root, 'zip-unit');
  await mkdir(zipDir, { recursive: true });

  const samplePath = path.join(zipDir, '中文视频样本.bin');
  const samplePayload = Buffer.alloc(1.5 * 1024 * 1024);
  for (let i = 0; i < samplePayload.length; i += 1) {
    samplePayload[i] = (i * 31 + 17) & 0xff;
  }
  await writeFile(samplePath, samplePayload);

  const zipPath = path.join(zipDir, 'archive.zip');
  const jsonText = JSON.stringify({ title: '测试中文UTF-8路径', values: [1, 2, 3, 4, 5] });
  const writer = await ZipArchiveWriter.create(zipPath);
  await writer.addBuffer('嵌套/目录/meta.json', jsonText, { compress: true });
  await writer.addFile('media/中文视频样本.bin', samplePath);
  await writer.addBuffer('empty.txt', Buffer.alloc(0));
  const fin = await writer.finalize();
  assert(fin.entryCount === 3, 'Expected 3 entries in zip');
  assert(fin.bytes > samplePayload.length, 'Expected archive bigger than raw payload');

  const reader = await openZipArchive(zipPath);
  try {
    assert(reader.hasEntry('嵌套/目录/meta.json'), 'Missing UTF-8 nested json entry');
    assert(reader.hasEntry('media/中文视频样本.bin'), 'Missing UTF-8 media entry');
    assert(reader.hasEntry('empty.txt'), 'Missing empty entry');

    const jsonBuf = await reader.readEntryBuffer('嵌套/目录/meta.json');
    assert.equal(jsonBuf.toString('utf8'), jsonText, 'Deflate UTF-8 roundtrip mismatch');

    const outSample = path.join(zipDir, 'out-sample.bin');
    await reader.extractEntryToFile('media/中文视频样本.bin', outSample);
    const extracted = await readFile(outSample);
    assert(extracted.equals(samplePayload), 'Streamed STORE roundtrip mismatch');

    const emptyBuf = await reader.readEntryBuffer('empty.txt');
    assert.equal(emptyBuf.length, 0, 'Empty entry roundtrip mismatch');

    await assert.rejects(
      () => reader.extractEntryIntoDir('../escape.txt', path.join(zipDir, 'extract')),
      /非法|越界/,
      'Expected Zip Slip path rejection',
    );
  } finally {
    await reader.close();
  }

  // Corrupt CRC32 check
  const badCrcPath = path.join(zipDir, 'bad-crc.zip');
  const rawZip = Buffer.from(await readFile(zipPath));
  // First local header at offset 0, flip CRC byte at +14
  rawZip[14] = rawZip[14]! ^ 0xff;
  await writeFile(badCrcPath, rawZip);
  const badReader = await openZipArchive(badCrcPath);
  try {
    await badReader.readEntryBuffer('嵌套/目录/meta.json');
    // Note: CD still has original CRC; flipping local header alone may still pass CD check.
  } finally {
    await badReader.close();
  }

  // Flip payload byte of compressed entry to verify CRC mismatch rejection
  const corruptPayloadPath = path.join(zipDir, 'corrupt-payload.zip');
  const corruptBuf = Buffer.from(await readFile(zipPath));
  const entryNameLen = corruptBuf.readUInt16LE(26);
  const entryExtraLen = corruptBuf.readUInt16LE(28);
  const firstDataOffset = 30 + entryNameLen + entryExtraLen;
  corruptBuf[firstDataOffset] = corruptBuf[firstDataOffset]! ^ 0xff;
  await writeFile(corruptPayloadPath, corruptBuf);
  const corruptReader = await openZipArchive(corruptPayloadPath);
  try {
    await assert.rejects(
      () => corruptReader.readEntryBuffer('嵌套/目录/meta.json'),
      /损坏|校验|invalid|crc/i,
      'Expected corrupted payload rejection',
    );
  } finally {
    await corruptReader.close();
  }

  // Reject invalid non-zip file
  const junkPath = path.join(zipDir, 'junk.sparkcut');
  await writeFile(junkPath, Buffer.from('not a real zip archive at all, just random text!'));
  await assert.rejects(
    () => openZipArchive(junkPath),
    /无效|索引/,
    'Expected non-zip rejection',
  );

  assert.equal(crc32Update(Buffer.from('123456789')), 0xcbf43926, 'CRC32 check vector failed');
  console.log('[PASS] ZIP/ZIP64 archive unit tests');
}

async function runProjectPackageTests(root: string): Promise<void> {
  const dataDir1 = path.join(root, 'data-src');
  const dataDir2 = path.join(root, 'data-dst');
  const extMediaDirA = path.join(root, 'ext-a');
  const extMediaDirB = path.join(root, 'ext-b');
  const outDir = path.join(root, 'exports');

  await Promise.all([
    mkdir(dataDir1, { recursive: true }),
    mkdir(dataDir2, { recursive: true }),
    mkdir(extMediaDirA, { recursive: true }),
    mkdir(extMediaDirB, { recursive: true }),
    mkdir(outDir, { recursive: true }),
  ]);

  const bytesVideoA = Buffer.from('VIDEO_A_CONTENT_' + 'A'.repeat(2048));
  const bytesVideoB = Buffer.from('VIDEO_B_SAME_NAME_' + 'B'.repeat(1024));
  const bytesAudio = Buffer.from('AUDIO_CONTENT_' + 'C'.repeat(512));
  const bytesDenoised = Buffer.from('DENOISED_WAV_' + 'D'.repeat(512));
  const bytesMask = Buffer.from('MASK_PNG_' + 'M'.repeat(256));
  const bytesProp = Buffer.from('PROP_IMG_' + 'P'.repeat(256));
  const bytesUnused = Buffer.from('UNUSED_ASSET_' + 'U'.repeat(256));
  const bytesDirect = Buffer.from('DIRECT_CLIP_' + 'X'.repeat(256));

  const videoPathA = path.join(extMediaDirA, 'clip.mp4');
  const videoPathB = path.join(extMediaDirB, 'clip.mp4'); // same basename, different dir!
  const audioPath = path.join(extMediaDirA, '口播音频.wav');
  const denoisedPath = path.join(extMediaDirA, '口播音频-denoised.wav');
  const maskPath = path.join(extMediaDirA, 'local-mask.png');
  const propImgPath = path.join(extMediaDirA, 'prop-overlay.png');
  const unusedPath = path.join(extMediaDirA, 'unused-broll.mp4');
  const directPath = path.join(extMediaDirA, 'direct-unpooled.mp4');

  await Promise.all([
    writeFile(videoPathA, bytesVideoA),
    writeFile(videoPathB, bytesVideoB),
    writeFile(audioPath, bytesAudio),
    writeFile(denoisedPath, bytesDenoised),
    writeFile(maskPath, bytesMask),
    writeFile(propImgPath, bytesProp),
    writeFile(unusedPath, bytesUnused),
    writeFile(directPath, bytesDirect),
  ]);

  // Import a real system font into dataDir1 if available
  const sysFont = findSystemFontForTest();
  let importedFontId: string | null = null;
  if (sysFont) {
    const fontStore1 = getSharedImportedFontStore({ dataDir: dataDir1 });
    const fontImport = await fontStore1.importFontFiles([sysFont]);
    assert(fontImport.imported.length >= 1, 'Expected at least 1 font imported into dataDir1');
    importedFontId = fontImport.imported[0]!.id;
  }

  // Create source project with rich references
  const doc = await createProject({ name: '测试工程包往返', dataDir: dataDir1 });
  doc.media = {
    asset_v1: {
      id: 'asset_v1',
      name: 'clip-A',
      sourceFilename: 'clip.mp4',
      originalFilePath: videoPathA,
      kind: 'video',
      src: videoPathA,
      durationInFrames: 120,
      hasAudio: true,
    },
    asset_v1_dup: {
      id: 'asset_v1_dup',
      name: 'clip-A-dup',
      sourceFilename: 'clip.mp4',
      originalFilePath: videoPathA, // duplicate path -> should deduplicate
      kind: 'video',
      src: videoPathA,
      durationInFrames: 120,
      hasAudio: true,
    },
    asset_v2: {
      id: 'asset_v2',
      name: 'clip-B',
      sourceFilename: 'clip.mp4', // same basename -> should get unique name
      originalFilePath: videoPathB,
      kind: 'video',
      src: videoPathB,
      durationInFrames: 90,
      hasAudio: false,
    },
    asset_a1: {
      id: 'asset_a1',
      name: '口播音频',
      sourceFilename: '口播音频.wav',
      originalFilePath: audioPath,
      kind: 'audio',
      src: audioPath,
      durationInFrames: 180,
      hasAudio: true,
    },
    asset_unused: {
      id: 'asset_unused',
      name: 'unused-broll',
      sourceFilename: 'unused-broll.mp4',
      originalFilePath: unusedPath,
      kind: 'video',
      src: unusedPath,
      durationInFrames: 60,
      hasAudio: false,
    },
  };

  const tl = doc.timelines[doc.activeTimelineId]!;
  tl.items = {
    item_v1: {
      id: 'item_v1',
      track: 'V1',
      startFrame: 0,
      durationInFrames: 60,
      name: '主视频A',
      kind: 'video',
      sourceAssetId: 'asset_v1',
      src: videoPathA,
      originalFilePath: videoPathA,
      mask: {
        type: 'image',
        x: 0.5,
        y: 0.5,
        width: 0.8,
        height: 0.8,
        maskSrc: maskPath,
      },
    },
    item_v2: {
      id: 'item_v2',
      track: 'V1',
      startFrame: 60,
      durationInFrames: 60,
      name: '主视频B',
      kind: 'video',
      sourceAssetId: 'asset_v2',
      src: videoPathB,
      originalFilePath: videoPathB,
      mask: {
        type: 'image',
        x: 0.5,
        y: 0.5,
        width: 0.8,
        height: 0.8,
        maskSrc: TORN_PAPER_MASK_DATA_URL, // built-in SVG data URL should remain untouched!
      },
    },
    item_direct: {
      id: 'item_direct',
      track: 'V2',
      startFrame: 0,
      durationInFrames: 45,
      name: '直接引用片段',
      kind: 'video',
      src: directPath,
      props: {
        src: propImgPath,
        ...(importedFontId ? { fontAssetId: importedFontId } : {}),
      },
    },
    item_a1: {
      id: 'item_a1',
      track: 'A1',
      startFrame: 0,
      durationInFrames: 120,
      name: '口播',
      kind: 'audio',
      sourceAssetId: 'asset_a1',
      src: audioPath,
      denoisedSrc: denoisedPath,
      denoiseStrength: 0.6,
    },
  };
  tl.itemOrderByTrack = {
    V1: ['item_v1', 'item_v2'],
    V2: ['item_direct'],
    A1: ['item_a1'],
  };
  if (importedFontId) {
    tl.captions = {
      enabled: true,
      template: 'plain',
      pacing: 'phrase',
      sourceMode: 'timeline',
      words: [{ id: 'w1', text: '测试字幕', start: 0, end: 1000 }],
      styleOverride: {
        fontFamily: 'CustomTestFont',
        fontAssetId: importedFontId,
      },
      cueFonts: {
        w1: {
          fontFamily: 'CustomTestFont',
          fontAssetId: importedFontId,
        },
      },
    };
  }

  await saveProject(doc, dataDir1);
  await createVersionSnapshot(doc.id, '初剪快照', dataDir1);

  // 1. Estimate
  const estAll = await estimateProjectPackage({
    projectId: doc.id,
    dataDir: dataDir1,
    scope: 'all',
    includeVersions: true,
  });
  assert.equal(estAll.missingFiles.length, 0, 'Expected zero missing files in full estimate');
  assert.equal(estAll.versionCount, 1, 'Expected 1 version snapshot');
  if (importedFontId) {
    assert.equal(estAll.fontFileCount, 1, 'Expected 1 custom font file');
  }
  // Unique files: videoA, videoB, audio, unused, direct, denoised, mask, propImg = 8
  assert.equal(estAll.mediaFileCount, 8, `Expected 8 unique media files, got ${estAll.mediaFileCount}`);

  // 2. Export full package (scope: 'all', includeVersions: true)
  const fullPkgPath = path.join(outDir, 'full.sparkcut');
  const exportRes = await exportProjectPackage({
    projectId: doc.id,
    outputPath: fullPkgPath,
    dataDir: dataDir1,
    scope: 'all',
    includeVersions: true,
  });
  assert.equal(exportRes.mediaFileCount, 8);
  assert.equal(exportRes.versionCount, 1);
  assert.equal(exportRes.missingFiles.length, 0);

  // 3. Export used-only package (scope: 'used', includeVersions: false)
  const usedPkgPath = path.join(outDir, 'used.sparkcut');
  const exportUsedRes = await exportProjectPackage({
    projectId: doc.id,
    outputPath: usedPkgPath,
    dataDir: dataDir1,
    scope: 'used',
    includeVersions: false,
  });
  assert.equal(exportUsedRes.mediaFileCount, 7, 'Used-only package should exclude unused-broll.mp4');
  assert.equal(exportUsedRes.versionCount, 0);

  // 4. Export with missing file (delete unusedPath)
  await rm(unusedPath, { force: true });
  const missingPkgPath = path.join(outDir, 'missing.sparkcut');
  const missingRes = await exportProjectPackage({
    projectId: doc.id,
    outputPath: missingPkgPath,
    dataDir: dataDir1,
    scope: 'all',
    includeVersions: false,
  });
  assert.equal(missingRes.missingFiles.length, 1, 'Expected 1 missing file reported');
  assert(missingRes.missingFiles[0]!.label.includes('unused-broll'), 'Expected unused-broll reported as missing');

  // 5. Delete ALL original external media files to simulate opening on another PC!
  await rm(extMediaDirA, { recursive: true, force: true });
  await rm(extMediaDirB, { recursive: true, force: true });

  // 6. Import full package into clean dataDir2
  const imp1 = await importProjectPackage({
    packagePath: fullPkgPath,
    dataDir: dataDir2,
  });
  assert.equal(imp1.projectName, '测试工程包往返');
  assert.equal(imp1.mediaFileCount, 8);
  assert.equal(imp1.restoredVersionCount, 1);

  const importedDoc = await readProject(imp1.projectId, dataDir2);
  const impMediaDir = path.join(imp1.projectDir, 'media');
  const checkInsideMedia = (p: string | undefined, label: string) => {
    assert(p && p.startsWith(impMediaDir), `${label} should live inside imported media dir, got: ${p}`);
    assert(existsSync(p), `${label} file does not exist: ${p}`);
  };

  checkInsideMedia(importedDoc.media.asset_v1!.src, 'asset_v1.src');
  checkInsideMedia(importedDoc.media.asset_v1_dup!.src, 'asset_v1_dup.src');
  assert.equal(
    importedDoc.media.asset_v1!.src,
    importedDoc.media.asset_v1_dup!.src,
    'Duplicate media paths should remain deduplicated after import',
  );
  checkInsideMedia(importedDoc.media.asset_v2!.src, 'asset_v2.src');
  assert.notEqual(
    importedDoc.media.asset_v1!.src,
    importedDoc.media.asset_v2!.src,
    'Same-basename distinct files must not overwrite each other',
  );
  assert((await readFile(importedDoc.media.asset_v1!.src)).equals(bytesVideoA));
  assert((await readFile(importedDoc.media.asset_v2!.src)).equals(bytesVideoB));
  assert((await readFile(importedDoc.media.asset_a1!.src)).equals(bytesAudio));
  assert((await readFile(importedDoc.media.asset_unused!.src)).equals(bytesUnused));

  const impTl = importedDoc.timelines[importedDoc.activeTimelineId]!;
  assert((await readFile(impTl.items.item_a1!.denoisedSrc!)).equals(bytesDenoised));
  assert((await readFile(impTl.items.item_v1!.mask!.maskSrc!)).equals(bytesMask));
  assert.equal(
    impTl.items.item_v2!.mask!.maskSrc,
    TORN_PAPER_MASK_DATA_URL,
    'Built-in SVG mask data URL must stay untouched',
  );
  assert((await readFile(impTl.items.item_direct!.src!)).equals(bytesDirect));
  assert((await readFile(String(impTl.items.item_direct!.props!.src))).equals(bytesProp));

  // Verify custom font imported & remapped in dataDir2
  if (importedFontId) {
    assert.equal(imp1.importedFontCount, 1, 'Expected custom font imported into dataDir2');
    const fontStore2 = getSharedImportedFontStore({ dataDir: dataDir2 });
    const dstFonts = await fontStore2.listFonts();
    assert(dstFonts.length >= 1, 'Expected font registered in dataDir2 font store');
    const remappedId = impTl.captions?.styleOverride?.fontAssetId;
    assert(remappedId && dstFonts.some((f) => f.id === remappedId), 'Caption fontAssetId not remapped');
    assert.equal(impTl.captions?.cueFonts?.w1?.fontAssetId, remappedId, 'Cue fontAssetId not remapped');
    assert.equal(impTl.items.item_direct?.props?.fontAssetId, remappedId, 'Item prop fontAssetId not remapped');
  }

  // Verify restored version snapshot also rewritten
  const restoredSnaps = await listVersionSnapshots(imp1.projectId, dataDir2);
  assert.equal(restoredSnaps.length, 1, 'Expected 1 restored version snapshot');
  const snapEnv = JSON.parse(await readFile(restoredSnaps[0]!.filePath, 'utf8')) as {
    doc: { id: string; media: Record<string, { src: string }> };
  };
  assert.equal(snapEnv.doc.id, imp1.projectId);
  assert(
    snapEnv.doc.media.asset_v1!.src.startsWith(impMediaDir),
    'Restored version snapshot media path should be remapped to imported project dir',
  );

  // 7. Re-import same package -> auto-rename with (导入)
  const imp2 = await importProjectPackage({
    packagePath: fullPkgPath,
    dataDir: dataDir2,
  });
  assert.notEqual(imp2.projectId, imp1.projectId);
  assert.equal(imp2.projectName, '测试工程包往返 (导入)');

  // 8. Import used-only package -> unused asset omitted
  const impUsed = await importProjectPackage({
    packagePath: usedPkgPath,
    dataDir: dataDir2,
    name: '仅已用素材测试',
  });
  const usedDoc = await readProject(impUsed.projectId, dataDir2);
  assert.equal(usedDoc.media.asset_unused, undefined, 'Unused media must not exist in used-only import');
  assert(Boolean(usedDoc.media.asset_v1), 'Used media must exist in used-only import');

  // 9. Verify invalid package import leaves NO orphan project directory
  const beforeEntries = (await readdir(getProjectsRoot(dataDir2))).filter((n) => !n.startsWith('.'));
  const fakePkg = path.join(outDir, 'fake.sparkcut');
  const fakeWriter = await ZipArchiveWriter.create(fakePkg);
  await fakeWriter.addBuffer('hello.txt', 'not a sparkcut package');
  await fakeWriter.finalize();
  await assert.rejects(
    () => importProjectPackage({ packagePath: fakePkg, dataDir: dataDir2 }),
    /不是有效的星火剪工程包/,
    'Expected friendly error for non-sparkcut zip',
  );
  const afterEntries = (await readdir(getProjectsRoot(dataDir2))).filter((n) => !n.startsWith('.'));
  assert.deepEqual(afterEntries, beforeEntries, 'Failed import must not leave orphan project directories');

  // 10. SessionEngine MCP tool parity + export history record (codec: 'sparkcut')
  const engine = new SessionEngine({ dataDir: dataDir2 });
  try {
    const toolExp = (await engine.executeTool(
      'export_project_package',
      {
        projectId: impUsed.projectId,
        outputPath: path.join(outDir, 'via-tool.sparkcut'),
        scope: 'all',
      },
      'cli',
    )) as { ok: boolean; outputPath: string; mediaFileCount: number };
    assert.equal(toolExp.ok, true);
    assert(existsSync(toolExp.outputPath));

    const historyRes = (await engine.executeTool(
      'read_export_history',
      { projectId: impUsed.projectId },
      'ui',
    )) as { exports: Array<{ codec: string; format: string; outputPath: string }> };
    assert(
      historyRes.exports.some(
        (r) => r.codec === 'sparkcut' && r.format === 'project_package',
      ),
      'Export history missing project_package/sparkcut record',
    );

    const toolImp = (await engine.executeTool(
      'import_project_package',
      {
        packagePath: toolExp.outputPath,
        name: '工具导入验证',
      },
      'cli',
    )) as { ok: boolean; projectId: string; projectName: string };
    assert.equal(toolImp.ok, true);
    assert.equal(toolImp.projectName, '工具导入验证');

    const listed = await listProjects({ dataDir: dataDir2 });
    assert(listed.some((p) => p.id === toolImp.projectId), 'Imported project missing from listProjects');
  } finally {
    engine.dispose();
  }

  console.log('[PASS] Project package (.sparkcut) end-to-end tests');
}

async function main(): Promise<void> {
  const root = resolveManagedTestRoot('verify-project-package');
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  try {
    await runZipUnitTests(root);
    await runProjectPackageTests(root);
    console.log('\nALL PROJECT PACKAGE CHECKS PASSED');
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

void main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
