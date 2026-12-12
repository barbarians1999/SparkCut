import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readProject } from '../src/core/projectStore';
import { mixAudioToFile } from '../src/media/AudioMixPlanner';
import { extractFilmstripSprite } from '../src/media/FilmstripService';
import { inspectImageCompatibility } from '../src/media/imageCompatibility';
import { probeHwPolicy } from '../src/platform/index';
import { SessionEngine } from '../src/server/SessionEngine';

const execFileAsync = promisify(execFile);

/**
 * Build a minimal 1x1 grayscale TIFF containing Make, Model, Artist, and Software IFD tags.
 */
function buildTiffWithPrivacyIfd(): Buffer {
  const make = Buffer.from('Apple\0', 'ascii');
  const model = Buffer.from('iPhone 15 Pro\0', 'ascii');
  const artist = Buffer.from('SecretAuthorName\0', 'ascii');
  const software = Buffer.from('Adobe Photoshop\0', 'ascii');

  const entries: Array<[number, number, number, number]> = [
    [256, 4, 1, 1], // ImageWidth
    [257, 4, 1, 1], // ImageLength
    [258, 3, 1, 8], // BitsPerSample
    [259, 3, 1, 1], // Compression = none
    [262, 3, 1, 1], // Photometric = BlackIsZero
    [271, 2, make.length, 0], // Make
    [272, 2, model.length, 0], // Model
    [273, 4, 1, 0], // StripOffsets
    [277, 3, 1, 1], // SamplesPerPixel
    [279, 4, 1, 1], // StripByteCounts
    [305, 2, software.length, 0], // Software
    [315, 2, artist.length, 0], // Artist
  ];

  const pixelOff = 8 + 2 + entries.length * 12 + 4;
  const makeOff = pixelOff + 1;
  const modelOff = makeOff + make.length;
  const artistOff = modelOff + model.length;
  const swOff = artistOff + artist.length;

  entries[5]![3] = makeOff;
  entries[6]![3] = modelOff;
  entries[7]![3] = pixelOff;
  entries[10]![3] = swOff;
  entries[11]![3] = artistOff;

  const out = Buffer.alloc(swOff + software.length);
  out.write('II', 0, 'ascii');
  out.writeUInt16LE(42, 2);
  out.writeUInt32LE(8, 4);
  out.writeUInt16LE(entries.length, 8);
  let p = 10;
  for (const [tag, type, count, val] of entries) {
    out.writeUInt16LE(tag, p);
    out.writeUInt16LE(type, p + 2);
    out.writeUInt32LE(count, p + 4);
    out.writeUInt32LE(val, p + 8);
    p += 12;
  }
  out.writeUInt32LE(0, p);
  out[pixelOff] = 128;
  make.copy(out, makeOff);
  model.copy(out, modelOff);
  artist.copy(out, artistOff);
  software.copy(out, swOff);
  return out;
}

async function run(): Promise<void> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'zrjd2-gate2-reg-'));
  const failures: string[] = [];

  try {
    const hw = await probeHwPolicy();

    // 1. R1.4 Regression: Disguised TIFF (.png) transcoded via inspectImageCompatibility must strip eXIf / frame EXIF side data
    {
      const tiffPath = path.join(tempRoot, 'exif-tiff-as-png.png');
      writeFileSync(tiffPath, buildTiffWithPrivacyIfd());
      const compat = await inspectImageCompatibility(tiffPath, {
        cacheRoot: path.join(tempRoot, 'cache1'),
        dataDir: path.join(tempRoot, 'data1'),
        ffmpegPath: hw.ffmpegPath,
      });
      const outPng = readFileSync(compat.normalizedPath);
      const { stdout } = await execFileAsync(
        hw.ffprobePath,
        ['-v', 'quiet', '-print_format', 'json', '-show_frames', compat.normalizedPath],
        { windowsHide: true },
      );
      const frames = (JSON.parse(stdout) as { frames?: Array<{ side_data_list?: unknown[] }> }).frames ?? [];
      const hasExifSideData = frames.some((f) => (f.side_data_list?.length ?? 0) > 0);
      if (
        hasExifSideData ||
        outPng.includes(Buffer.from('SecretAuthorName')) ||
        outPng.includes(Buffer.from('iPhone 15 Pro'))
      ) {
        failures.push(
          'R1.4: inspectImageCompatibility leaked TIFF EXIF metadata (Make/Model/Artist/Software) into output PNG eXIf chunk.',
        );
      }
    }

    // 2. R1.6 Regression: apply_script_rough_cut with explicit empty string targetTrackId="" must reject like other tools
    {
      const engine = new SessionEngine({
        dataDir: path.join(tempRoot, 'data2'),
        cacheDir: path.join(tempRoot, 'cache2'),
      });
      try {
        const proj = (await engine.executeTool('create_project', { name: 'RoughCut Empty Track' }, 'mcp')) as {
          id: string;
        };
        let threw = false;
        try {
          await engine.executeTool(
            'apply_script_rough_cut',
            { projectId: proj.id, autoCommit: true, targetTrackId: '', lines: ['line 1'] },
            'mcp',
          );
        } catch {
          threw = true;
        }
        if (!threw) {
          failures.push(
            'R1.6: apply_script_rough_cut silently fell back to V1 instead of rejecting explicit empty string targetTrackId="".',
          );
        }
      } finally {
        engine.exportRunner.dispose();
      }
    }

    // 3. R3.2 / Import Validation Regression: Truncated corrupt PNGs (4-byte & 16-byte) must be rejected on import
    {
      const engine = new SessionEngine({
        dataDir: path.join(tempRoot, 'data3'),
        cacheDir: path.join(tempRoot, 'cache3'),
      });
      try {
        const proj = (await engine.executeTool('create_project', { name: 'Corrupt PNG Import' }, 'mcp')) as {
          id: string;
        };
        const trunc4 = path.join(tempRoot, 'trunc4.png');
        const trunc16 = path.join(tempRoot, 'trunc16.png');
        writeFileSync(trunc4, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        writeFileSync(
          trunc16,
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
        );
        const res = (await engine.executeTool(
          'import_assets',
          { projectId: proj.id, paths: [trunc4, trunc16], autoCommit: true },
          'mcp',
        )) as { imported?: unknown[]; errors?: unknown[] };
        if ((res.imported?.length ?? 0) > 0 || (res.errors?.length ?? 0) !== 2) {
          failures.push(
            `R3.2: import_assets accepted truncated corrupt PNGs instead of rejecting them (imported=${res.imported?.length ?? 0}, errors=${res.errors?.length ?? 0}).`,
          );
        }
      } finally {
        engine.exportRunner.dispose();
      }
    }

    // 4. Backend Finding 1 (FilmstripService): JPEG sprite extracted from metadata- & chapter-tagged video strips all privacy metadata
    {
      const metaTxtPath = path.join(tempRoot, 'ffmeta.txt');
      writeFileSync(
        metaTxtPath,
        [';FFMETADATA1', '[CHAPTER]', 'TIMEBASE=1/1000', 'START=0', 'END=1200', 'title=SecretChapterName', ''].join(
          '\n',
        ),
        'utf8',
      );
      const taggedMp4 = path.join(tempRoot, 'privacy-tagged.mp4');
      await execFileAsync(
        hw.ffmpegPath,
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=320x180:rate=30:duration=1.5',
          '-i',
          metaTxtPath,
          '-map_metadata',
          '1',
          '-map_chapters',
          '1',
          '-metadata',
          'location=+31.2304+121.4737/',
          '-metadata',
          'make=Canon',
          '-metadata',
          'model=EOS_R5',
          '-metadata',
          'artist=FilmstripSecretAuthor',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          taggedMp4,
        ],
        { windowsHide: true },
      );

      const spriteRes = await extractFilmstripSprite({
        srcPath: taggedMp4,
        count: 3,
        width: 160,
        height: 90,
        cacheDir: path.join(tempRoot, 'cache4'),
        ffmpegPath: hw.ffmpegPath,
        ffprobePath: hw.ffprobePath,
      });
      const { stdout } = await execFileAsync(
        hw.ffprobePath,
        ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', spriteRes.filePath],
        { windowsHide: true },
      );
      const probed = JSON.parse(stdout) as {
        format?: { tags?: Record<string, unknown> };
        streams?: Array<{ tags?: Record<string, unknown> }>;
        chapters?: unknown[];
      };
      const allTagKeys = [
        ...Object.keys(probed.format?.tags ?? {}),
        ...(probed.streams ?? []).flatMap((s) => Object.keys(s.tags ?? {})),
      ].map((k) => k.toLowerCase());
      const spriteBytes = readFileSync(spriteRes.filePath);
      if (
        ['location', 'make', 'model', 'artist'].some((k) => allTagKeys.includes(k)) ||
        (probed.chapters?.length ?? 0) > 0 ||
        spriteBytes.includes(Buffer.from('FilmstripSecretAuthor')) ||
        spriteBytes.includes(Buffer.from('EOS_R5')) ||
        spriteBytes.includes(Buffer.from('31.2304'))
      ) {
        failures.push(
          `FilmstripService: sprite leaked privacy metadata/chapters (keys=${JSON.stringify(allTagKeys)}, chapters=${probed.chapters?.length ?? 0}).`,
        );
      }
    }

    // 5. Backend Finding 2 (AudioMixPlanner): Sampled-PCM mix (eased / 4096+ keyframes) leaves zero zrjd2-mix-*.txt temp files
    {
      const dataDir5 = path.join(tempRoot, 'data5');
      const cacheDir5 = path.join(tempRoot, 'cache5');
      const mixTempDir = path.join(tempRoot, 'mix_tmp5');
      mkdirSync(mixTempDir, { recursive: true });
      const wavPath = path.join(tempRoot, 'tone5.wav');
      await execFileAsync(
        hw.ffmpegPath,
        ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ar', '48000', '-ac', '2', wavPath],
        { windowsHide: true },
      );
      const engine = new SessionEngine({ dataDir: dataDir5, cacheDir: cacheDir5 });
      try {
        const proj = (await engine.executeTool('create_project', { name: 'Mix Temp Check', fps: 30 }, 'ui')) as {
          id: string;
        };
        const imp = (await engine.executeTool(
          'import_assets',
          { projectId: proj.id, paths: [wavPath], autoCommit: true },
          'ui',
        )) as { imported: Array<{ id: string }> };
        await engine.executeTool(
          'edit_item',
          {
            projectId: proj.id,
            autoCommit: true,
            adds: [
              {
                type: 'audio',
                assetId: imp.imported[0]!.id,
                track: 'A1',
                startFrame: 0,
                durationInFrames: 60,
                keyframes: [
                  { frame: 0, prop: 'volume', value: 0.2, easing: 'ease-in-out' },
                  { frame: 30, prop: 'volume', value: 1.0, easing: 'cubic-bezier', bezier: [0.25, 0.1, 0.25, 1] },
                  { frame: 59, prop: 'volume', value: 0.4, easing: 'ease-out' },
                ],
              },
            ],
          },
          'ui',
        );
        const doc = await readProject(proj.id, dataDir5);
        const outWav = path.join(tempRoot, 'mix_out5.wav');
        await mixAudioToFile(doc, outWav, doc.activeTimelineId, {
          ffmpegPath: hw.ffmpegPath,
          tempDir: mixTempDir,
        });
        const leftovers = readdirSync(mixTempDir).filter((name) => name.startsWith('zrjd2-mix-'));
        if (!existsSync(outWav) || leftovers.length > 0) {
          failures.push(`AudioMixPlanner: mix failed or left temp files in tempDir: ${JSON.stringify(leftovers)}`);
        }
      } finally {
        engine.exportRunner.dispose();
      }
    }

    // 6. Frontend Finding M1 (SessionEngine.buildAddedTimelineItem): Non-media items preserve all editing/animation/audio attributes
    {
      const dataDir6 = path.join(tempRoot, 'data6');
      const cacheDir6 = path.join(tempRoot, 'cache6');
      const engine = new SessionEngine({ dataDir: dataDir6, cacheDir: cacheDir6 });
      try {
        const proj = (await engine.executeTool('create_project', { name: 'Non-Media Attrs', fps: 30 }, 'ui')) as {
          id: string;
        };
        const nonMediaPayloads = [
          { type: 'text', track: 'V1', startFrame: 0, durationInFrames: 30, text: 'Attr Keep Text' },
          { type: 'motion-graphic', templateId: 'bar-chart', track: 'V1', startFrame: 30, durationInFrames: 30 },
          { type: 'solid', track: 'V1', startFrame: 60, durationInFrames: 30, color: '#224466' },
          { type: 'shape', shapeKind: 'rect', track: 'V1', startFrame: 90, durationInFrames: 30 },
        ];
        await engine.executeTool(
          'edit_item',
          {
            projectId: proj.id,
            autoCommit: true,
            adds: nonMediaPayloads.map((p) => ({
              ...p,
              effects: [{ assetId: 'builtin:fx-vignette' }],
              fadeInFrames: 5,
              fadeOutFrames: 6,
              zoom: { magnification: 1.25, shape: 'ease-in' },
              volume: 0.75,
              keyframes: { opacity: [{ frame: 0, value: 0.8, easing: 'linear' }] },
              posterizeFps: 12,
              backgroundFill: true,
              duckByTrack: 'A1',
              disabled: true,
            })),
          },
          'ui',
        );
        const doc = await readProject(proj.id, dataDir6);
        const tl = doc.timelines[doc.activeTimelineId]!;
        const items = Object.values(tl.items);
        if (items.length !== 4) {
          failures.push(`Frontend M1: expected 4 non-media items, got ${items.length}`);
        } else {
          for (const it of items) {
            if (
              (it.effects?.length ?? 0) < 1 ||
              it.fadeInFrames !== 5 ||
              it.fadeOutFrames !== 6 ||
              it.zoom?.magnification !== 1.25 ||
              it.zoom?.shape !== 'ease-in' ||
              it.volume !== 0.75 ||
              (it.keyframes?.opacity?.length ?? 0) < 1 ||
              it.posterizeFps !== 12 ||
              it.backgroundFill !== true ||
              it.duckByTrack !== 'A1' ||
              it.disabled !== true
            ) {
              failures.push(`Frontend M1: non-media "${it.kind}" dropped preserved attributes: ${JSON.stringify(it)}`);
            }
          }
        }
      } finally {
        engine.exportRunner.dispose();
      }
    }

    assert.equal(failures.length, 0, `Gate 2 regressions failed -\n- ${failures.join('\n- ')}`);
    console.log('verify-gate2-challenger.regression: ALL PASS');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
