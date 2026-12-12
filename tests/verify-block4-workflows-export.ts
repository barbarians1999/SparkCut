import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createProject, saveProject } from '../src/core/projectStore';
import { DefaultLayerTextureProvider } from '../src/layers/LayerTextureProvider';
import { localAsrService } from '../src/media/LocalAsrService';
import { analyzeAudioLoudness } from '../src/media/LoudnessNormalizer';
import { detectVideoScenes } from '../src/media/SceneDetector';
import { detectAudioSilence } from '../src/media/SilenceDetector';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { UnifiedCompositor } from '../src/renderer/UnifiedCompositor';
import { planFrame } from '../src/renderer/planFrame';
import {
  findElectronBinary,
  findElectronMainEntry,
  HeadlessExportRunner,
} from '../src/server/HeadlessExportRunner';
import {
  assert,
  assertNonBlankSurface,
  cleanDir,
  getFfmpegBins,
  REPO_ROOT,
  runProcess,
  TEST_DATA_ROOT,
} from './test-helpers';

// ── Synthetic Fixture Generators ──────────────────────────────────────────────

async function createTwoSceneMp4WithMetadata(outPath: string): Promise<string> {
  if (existsSync(outPath)) return outPath;
  await mkdir(path.dirname(outPath), { recursive: true });
  const { ffmpeg } = await getFfmpegBins();
  // 3s testsrc2 + 3s smptebars = 6s two-scene MP4 with injected privacy metadata tags
  const res = await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=1280x720:rate=30:duration=3',
    '-f',
    'lavfi',
    '-i',
    'smptebars=size=1280x720:rate=30:duration=3',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-metadata',
    'title=SECRET_TEST_TITLE',
    '-metadata',
    'comment=SECRET_CAMERA_TAG',
    '-metadata',
    'location=+31.2304+121.4737/',
    outPath,
  ]);
  assert(res.exitCode === 0 && existsSync(outPath), `Failed to build two-scene MP4: ${res.stderr}`);
  return outPath;
}

async function createSpeechPauseSpeechWav(outPath: string): Promise<string> {
  if (existsSync(outPath)) return outPath;
  await mkdir(path.dirname(outPath), { recursive: true });
  const { ffmpeg } = await getFfmpegBins();
  // 1.0s 440Hz tone + 1.5s silence + 1.5s 440Hz tone = 4.0s WAV
  const res = await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=1',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=mono:d=1.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=1.5',
    '-filter_complex',
    '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]',
    '-map',
    '[a]',
    '-c:a',
    'pcm_s16le',
    '-metadata',
    'title=SECRET_AUDIO_TITLE',
    '-metadata',
    'artist=SECRET_SPEAKER',
    outPath,
  ]);
  assert(res.exitCode === 0 && existsSync(outPath), `Failed to build speech-pause-speech WAV: ${res.stderr}`);
  return outPath;
}

async function createOverlayPng(outPath: string): Promise<string> {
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
    'testsrc2=size=480x360:rate=1:duration=1',
    '-frames:v',
    '1',
    outPath,
  ]);
  assert(res.exitCode === 0 && existsSync(outPath), `Failed to build overlay PNG: ${res.stderr}`);
  return outPath;
}

async function ffprobeJson(filePath: string): Promise<{
  streams: Array<{ codec_name?: string; codec_type?: string; pix_fmt?: string; width?: number; height?: number }>;
  format: { tags?: Record<string, string>; duration?: string };
}> {
  const { ffprobe } = await getFfmpegBins();
  const res = await runProcess(ffprobe, [
    '-v',
    'error',
    '-show_streams',
    '-show_format',
    '-of',
    'json',
    filePath,
  ]);
  assert(res.exitCode === 0, `ffprobe failed for ${filePath}: ${res.stderr}`);
  return JSON.parse(res.stdout) as {
    streams: Array<{ codec_name?: string; codec_type?: string; pix_fmt?: string; width?: number; height?: number }>;
    format: { tags?: Record<string, string>; duration?: string };
  };
}

function assertPrivacyTagsStripped(tags: Record<string, string> | undefined, label: string): void {
  if (!tags) return;
  const lowerKeys = Object.keys(tags).map((k) => k.toLowerCase());
  const forbidden = ['title', 'artist', 'comment', 'location', 'make', 'model', 'creation_time'];
  for (const bad of forbidden) {
    assert(
      !lowerKeys.includes(bad),
      `${label}: privacy tag "${bad}" was not stripped (${JSON.stringify(tags)})`,
    );
  }
}

// ── Part 1 & 2: Multi-Format Export, Alpha, Sidecars & Offline Workflows ──────

async function runExportAndWorkflowTests(): Promise<{
  twoSceneMp4: string;
  speechWav: string;
  overlayPng: string;
}> {
  const fixturesDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block4_fixtures'));
  const exportDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block4_export_data'));
  const exportOutDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block4_exports'));

  const twoSceneMp4 = await createTwoSceneMp4WithMetadata(path.join(fixturesDir, 'two_scene_6s.mp4'));
  const speechWav = await createSpeechPauseSpeechWav(path.join(fixturesDir, 'speech_pause_speech_4s.wav'));
  const overlayPng = await createOverlayPng(path.join(fixturesDir, 'overlay_still.png'));

  console.log('=== [1/4] Unified GPU Multi-Format Exports & Straight-Alpha / Metadata Checks ===');
  const doc = await createProject({
    id: 'block4-export-proj',
    name: 'Block 4 导出验收',
    fps: 30,
    width: 1280,
    height: 720,
    dataDir: exportDataDir,
  });
  doc.media['vid-1'] = {
    id: 'vid-1',
    name: 'two_scene_6s.mp4',
    kind: 'video',
    src: twoSceneMp4,
    durationInFrames: 180,
    fps: 30,
    width: 1280,
    height: 720,
    hasAudio: false,
  };
  doc.media['aud-1'] = {
    id: 'aud-1',
    name: 'speech_pause_speech_4s.wav',
    kind: 'audio',
    src: speechWav,
    durationInFrames: 120,
    fps: 30,
    hasAudio: true,
  };

  const tl = doc.timelines[doc.activeTimelineId]!;
  tl.items['v1-clip'] = {
    id: 'v1-clip',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 90,
    srcInFrame: 0,
    sourceDurationInFrames: 180,
    name: '双场景底片',
    kind: 'video',
    sourceAssetId: 'vid-1',
    src: twoSceneMp4,
    width: 1280,
    height: 720,
  };
  tl.items['v2-text'] = {
    id: 'v2-text',
    track: 'V2',
    startFrame: 0,
    durationInFrames: 90,
    name: '透明层标题',
    kind: 'text',
    props: {
      text: '左人剪刀 2.0\n透明通道校验',
      fontSize: 72,
      color: '#ffffff',
      entrance: 'none',
    },
  };
  tl.items['a1-clip'] = {
    id: 'a1-clip',
    track: 'A1',
    startFrame: 0,
    durationInFrames: 90,
    srcInFrame: 0,
    sourceDurationInFrames: 120,
    name: '口播测试音轨',
    kind: 'audio',
    sourceAssetId: 'aud-1',
    src: speechWav,
    volume: 0.9,
  };
  tl.itemOrderByTrack.V1 = ['v1-clip'];
  tl.itemOrderByTrack.V2 = ['v2-text'];
  tl.itemOrderByTrack.A1 = ['a1-clip'];
  tl.captions = {
    enabled: true,
    template: 'bili',
    pacing: 'phrase',
    motionPreset: 'none',
    words: [
      { id: 'c1', text: 'Block 4 字幕导出校验', start: 0, end: 2500 },
    ],
  };
  tl.tracks['C1']!.captions = structuredClone(tl.captions);
  await saveProject(doc, exportDataDir);

  const runner = new HeadlessExportRunner(exportDataDir);
  try {
    // 1a. MP4 (H.264) with privacy metadata stripped
    const mp4Out = path.join(exportOutDir, 'out_h264.mp4');
    const mp4Res = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'video',
      codec: 'h264',
      resolution: '720p',
      fps: 30,
      startFrame: 0,
      endFrameExclusive: 30,
      stripPrivacyMetadata: true,
      outputPath: mp4Out,
    });
    assert(mp4Res.ok && existsSync(mp4Out), 'MP4 H.264 export failed');
    const mp4Probe = await ffprobeJson(mp4Out);
    const mp4V = mp4Probe.streams.find((s) => s.codec_type === 'video');
    assert(mp4V?.codec_name === 'h264', `Expected h264 stream, got ${mp4V?.codec_name}`);
    assertPrivacyTagsStripped(mp4Probe.format.tags, 'MP4 H.264');

    // 1b. MOV (ProRes 422 HQ)
    const proresOut = path.join(exportOutDir, 'out_prores422.mov');
    const proresRes = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'video',
      codec: 'prores',
      hw: 'off',
      resolution: '720p',
      fps: 30,
      startFrame: 0,
      endFrameExclusive: 24,
      stripPrivacyMetadata: true,
      outputPath: proresOut,
    });
    assert(proresRes.ok && existsSync(proresOut), 'ProRes 422 HQ export failed');
    const proresProbe = await ffprobeJson(proresOut);
    const proresV = proresProbe.streams.find((s) => s.codec_type === 'video');
    assert(
      proresV?.codec_name === 'prores' && proresV?.pix_fmt === 'yuv422p10le',
      `Expected prores yuv422p10le, got ${JSON.stringify(proresV)}`,
    );
    assertPrivacyTagsStripped(proresProbe.format.tags, 'MOV ProRes 422');

    // 1c. Transparent MOV (ProRes 4444, yuva444p10le, isolatedItemId: 'v2-text') + Straight Alpha pixel verify
    const alphaOut = path.join(exportOutDir, 'out_alpha_4444.mov');
    const alphaRes = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'video',
      codec: 'prores4444',
      hw: 'off',
      resolution: '720p',
      fps: 30,
      startFrame: 0,
      endFrameExclusive: 24,
      transparentBackground: true,
      isolatedItemId: 'v2-text',
      includeAudio: false,
      stripPrivacyMetadata: true,
      outputPath: alphaOut,
    });
    assert(alphaRes.ok && existsSync(alphaOut), 'Transparent ProRes 4444 export failed');
    const alphaProbe = await ffprobeJson(alphaOut);
    const alphaV = alphaProbe.streams.find((s) => s.codec_type === 'video');
    assert(
      alphaV?.codec_name === 'prores' &&
        (alphaV?.pix_fmt === 'yuva444p10le' || alphaV?.pix_fmt === 'yuva444p12le'),
      `Expected prores yuva444p10le/yuva444p12le, got ${JSON.stringify(alphaV)}`,
    );

    const { ffmpeg } = await getFfmpegBins();
    const rawRgbaPath = path.join(exportOutDir, 'alpha_frame15.rgba');
    const decRes = await runProcess(ffmpeg, [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      alphaOut,
      '-vf',
      'select=eq(n\\,15)',
      '-vframes',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      rawRgbaPath,
    ]);
    assert(decRes.exitCode === 0 && existsSync(rawRgbaPath), `Failed to decode alpha frame 15: ${decRes.stderr}`);
    const rgbaBuf = await readFile(rawRgbaPath);
    const expectedLen = (alphaV!.width ?? 1280) * (alphaV!.height ?? 720) * 4;
    assert(rgbaBuf.length === expectedLen, `Unexpected rgba buffer length: ${rgbaBuf.length} vs ${expectedLen}`);
    // Corner (0,0) must have alpha === 0 (clean transparent background)
    assert(
      rgbaBuf[3] === 0,
      `Expected corner pixel (0,0) alpha === 0 in transparent ProRes 4444, got ${rgbaBuf[3]}`,
    );
    let opaqueForegroundPixels = 0;
    for (let i = 3; i < rgbaBuf.length; i += 4) {
      if (rgbaBuf[i]! > 200) opaqueForegroundPixels += 1;
    }
    assert(
      opaqueForegroundPixels > 200,
      `Expected foreground isolated text pixels with alpha > 200, got ${opaqueForegroundPixels}`,
    );

    // 1d. Audio exports (WAV & MP3) with stripPrivacyMetadata: true
    const wavOut = path.join(exportOutDir, 'out_audio.wav');
    const mp3Out = path.join(exportOutDir, 'out_audio.mp3');
    const wavRes = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'audio',
      codec: 'wav',
      startFrame: 0,
      endFrameExclusive: 60,
      stripPrivacyMetadata: true,
      outputPath: wavOut,
    });
    const mp3Res = await runner.prepareAndRunExport({
      projectId: doc.id,
      projectDoc: doc,
      format: 'audio',
      codec: 'mp3',
      startFrame: 0,
      endFrameExclusive: 60,
      stripPrivacyMetadata: true,
      outputPath: mp3Out,
    });
    assert(wavRes.ok && existsSync(wavOut) && mp3Res.ok && existsSync(mp3Out), 'Audio WAV/MP3 export failed');
    const wavProbe = await ffprobeJson(wavOut);
    const mp3Probe = await ffprobeJson(mp3Out);
    assert(wavProbe.streams[0]?.codec_type === 'audio', 'WAV missing audio stream');
    assert(mp3Probe.streams[0]?.codec_name === 'mp3', `Expected mp3 codec, got ${mp3Probe.streams[0]?.codec_name}`);
    assertPrivacyTagsStripped(wavProbe.format.tags, 'WAV audio');
    assertPrivacyTagsStripped(mp3Probe.format.tags, 'MP3 audio');

    // 1e. Sidecar exports (.srt, .txt, .fcpxml, Jianying draft)
    const srtOut = path.join(exportOutDir, 'subtitles.srt');
    const txtOut = path.join(exportOutDir, 'subtitles.txt');
    await runner.exportSubtitles({ projectId: doc.id, projectDoc: doc, format: 'srt', outputPath: srtOut });
    await runner.exportSubtitles({ projectId: doc.id, projectDoc: doc, format: 'txt', outputPath: txtOut });
    const srtText = await readFile(srtOut, 'utf8');
    const txtText = await readFile(txtOut, 'utf8');
    assert(srtText.includes('Block 4 字幕导出校验') && txtText.includes('Block 4 字幕导出校验'), 'Subtitle sidecars missing cue text');

    const fcpxmlOut = path.join(exportOutDir, 'project.fcpxml');
    await runner.exportFcpxml({
      projectId: doc.id,
      projectDoc: doc,
      overlayMovPath: alphaOut,
      outputPath: fcpxmlOut,
    });
    const fcpxmlText = await readFile(fcpxmlOut, 'utf8');
    assert(fcpxmlText.includes('<fcpxml') && fcpxmlText.includes('out_alpha_4444.mov'), 'FCPXML missing overlay .mov reference');

    const jianyingRoot = path.join(exportOutDir, 'jianying_drafts');
    const jyRes = await runner.exportJianyingDraft({
      projectId: doc.id,
      projectDoc: doc,
      draftRootDir: jianyingRoot,
      draftName: 'Block4TestDraft',
    });
    assert(existsSync(jyRes.draftContentPath) && existsSync(jyRes.draftMetaInfoPath), 'Jianying draft JSON files missing');
    const draftContent = JSON.parse(await readFile(jyRes.draftContentPath, 'utf8')) as { tracks?: unknown[] };
    const draftMeta = JSON.parse(await readFile(jyRes.draftMetaInfoPath, 'utf8')) as { draft_name?: string };
    assert(Array.isArray(draftContent.tracks) && Boolean(draftMeta.draft_name), 'Invalid Jianying draft JSON content');
    console.log('PASS: MP4, ProRes 422, Transparent ProRes 4444 (straight alpha), WAV/MP3 & sidecars verified.');
  } finally {
    runner.dispose();
  }

  console.log('=== [2/4] Offline Workflows (Silence, Scene, Loudness, ASR) & Compositor Extensions ===');
  const silenceRes = await detectAudioSilence({
    srcPath: speechWav,
    minSilenceMs: 600,
    padMs: 120,
  });
  assert(
    silenceRes.silenceSegments.length >= 1,
    `Expected >= 1 silence segment, got ${JSON.stringify(silenceRes)}`,
  );
  const midSilence = silenceRes.silenceSegments.find(
    (s) => s.startMs >= 800 && s.endMs <= 2800 && s.endMs - s.startMs >= 800,
  );
  assert(midSilence, `Expected ~1.5s middle silence segment, got ${JSON.stringify(silenceRes.silenceSegments)}`);

  const sceneRes = await detectVideoScenes({
    srcPath: twoSceneMp4,
    threshold: 0.3,
    minClipSec: 0.75,
  });
  assert(
    sceneRes.cutsMs.some((ms) => ms >= 2600 && ms <= 3400),
    `Expected scene cut near 3000ms, got ${JSON.stringify(sceneRes.cutsMs)}`,
  );

  const loudRes = await analyzeAudioLoudness({
    srcPath: speechWav,
    targetLufs: -16,
  });
  assert(
    Number.isFinite(loudRes.integratedLufs) &&
      loudRes.suggestedVolumeMultiplier >= 0.1 &&
      loudRes.suggestedVolumeMultiplier <= 2.0,
    `Unexpected loudness result: ${JSON.stringify(loudRes)}`,
  );

  const emptyAsrDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block4_empty_asr'));
  const asrEnv = await localAsrService.discoverEnvironment({ customModelDir: emptyAsrDir });
  assert(
    asrEnv.ready === false && asrEnv.missingModel === true && asrEnv.message.length > 10,
    `Expected structured missing-model guidance from ASR discovery, got ${JSON.stringify(asrEnv)}`,
  );
  assert(localAsrService.cancel('nonexistent-asr-job') === false, 'ASR cancel should return false cleanly');

  // planFrame + UnifiedCompositor: backgroundFillMode: 'solid' & props.visualCombo: 'float'
  const compDoc = await createProject({
    id: 'block4-comp-ext',
    name: 'Block 4 Compositor Extensions',
    fps: 30,
    width: 1280,
    height: 720,
    dataDir: exportDataDir,
  });
  compDoc.media['img-1'] = {
    id: 'img-1',
    name: 'overlay_still.png',
    kind: 'image',
    src: overlayPng,
    durationInFrames: 90,
    fps: 30,
    width: 480,
    height: 360,
    hasAudio: false,
  };
  const compTl = compDoc.timelines[compDoc.activeTimelineId]!;
  compTl.items['v1-img'] = {
    id: 'v1-img',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 90,
    name: '背景补齐测试图',
    kind: 'image',
    sourceAssetId: 'img-1',
    src: overlayPng,
    width: 480,
    height: 360,
    backgroundFill: true,
    backgroundFillMode: 'solid',
    backgroundFillColor: '#4b0a0e',
    backgroundFillStrength: 100,
    transform: { scale: 0.6 },
    props: {
      visualCombo: 'float',
    },
  };
  compTl.itemOrderByTrack.V1 = ['v1-img'];

  const compPlan = planFrame(compDoc, compTl.id, 15);
  const compositor = new UnifiedCompositor({ forceCpu: true });
  await compositor.init();
  const textures = new DefaultLayerTextureProvider({ fps: 30 });
  const decodePool = new DualModeVideoDecodePool({
    mode: 'preview',
    cacheDir: path.join(exportDataDir, 'cache'),
  });
  try {
    await compositor.renderFrame(compPlan, textures, decodePool);
    const pixels = compositor.readPixelsTopDown();
    assertNonBlankSurface({ width: 1280, height: 720, data: pixels }, 'Solid backgroundFill + float combo frame');
    // Corner pixel (0,0) should reflect solid #4b0a0e fill (R ~ 75, G ~ 10, B ~ 14, A === 255)
    assert(
      pixels[0]! > 50 && pixels[1]! < 30 && pixels[2]! < 30 && pixels[3] === 255,
      `Expected solid #4b0a0e background fill at corner (0,0), got rgba(${pixels[0]},${pixels[1]},${pixels[2]},${pixels[3]})`,
    );
  } finally {
    await decodePool.dispose();
    compositor.dispose();
  }
  console.log('PASS: SilenceDetector, SceneDetector, LoudnessNormalizer, LocalAsrService & Compositor extensions verified.');

  return { twoSceneMp4, speechWav, overlayPng };
}

// ── Part 3: CDP Helpers & Real Desktop Electron GUI Verification ──────────────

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

async function seedBlock4UiProject(
  dataDir: string,
  fixtures: { twoSceneMp4: string; speechWav: string; overlayPng: string },
): Promise<string> {
  const doc = await createProject({
    id: 'block4-ui-verify',
    name: 'Block 4 全工作流与导出验收',
    fps: 30,
    width: 1280,
    height: 720,
    dataDir,
  });

  doc.media['vid-1'] = {
    id: 'vid-1',
    name: 'two_scene_6s.mp4',
    kind: 'video',
    src: fixtures.twoSceneMp4,
    durationInFrames: 180,
    fps: 30,
    width: 1280,
    height: 720,
    hasAudio: false,
  };
  doc.media['img-1'] = {
    id: 'img-1',
    name: 'overlay_still.png',
    kind: 'image',
    src: fixtures.overlayPng,
    durationInFrames: 150,
    fps: 30,
    width: 480,
    height: 360,
    hasAudio: false,
  };
  doc.media['aud-1'] = {
    id: 'aud-1',
    name: 'speech_pause_speech_4s.wav',
    kind: 'audio',
    src: fixtures.speechWav,
    durationInFrames: 120,
    fps: 30,
    hasAudio: true,
  };

  const tl = doc.timelines[doc.activeTimelineId]!;
  tl.items['v1-video'] = {
    id: 'v1-video',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 180,
    srcInFrame: 0,
    sourceDurationInFrames: 180,
    name: '双场景主视频',
    kind: 'video',
    sourceAssetId: 'vid-1',
    src: fixtures.twoSceneMp4,
    width: 1280,
    height: 720,
  };
  tl.items['v2-img'] = {
    id: 'v2-img',
    track: 'V2',
    startFrame: 0,
    durationInFrames: 150,
    name: '关键帧动画图层',
    kind: 'image',
    sourceAssetId: 'img-1',
    src: fixtures.overlayPng,
    width: 480,
    height: 360,
    backgroundFill: true,
    backgroundFillMode: 'solid',
    backgroundFillColor: '#4b0a0e',
    backgroundFillStrength: 80,
    transform: { scale: 0.65 },
    keyframes: {
      x: [
        { frame: 0, value: -10, easing: 'easeOut' },
        { frame: 60, value: 10 },
      ],
      y: [
        { frame: 0, value: -5, easing: 'easeInOut' },
        { frame: 60, value: 5 },
      ],
    },
    props: {
      visualCombo: 'float',
    },
  };
  tl.items['a1-speech'] = {
    id: 'a1-speech',
    track: 'A1',
    startFrame: 0,
    durationInFrames: 120,
    srcInFrame: 0,
    sourceDurationInFrames: 120,
    name: '气口测试音频',
    kind: 'audio',
    sourceAssetId: 'aud-1',
    src: fixtures.speechWav,
    volume: 0.9,
  };
  tl.itemOrderByTrack.V1 = ['v1-video'];
  tl.itemOrderByTrack.V2 = ['v2-img'];
  tl.itemOrderByTrack.A1 = ['a1-speech'];
  tl.captions = {
    enabled: true,
    template: 'bili',
    pacing: 'phrase',
    motionPreset: 'none',
    words: [
      { id: 'c1', text: 'Block 4 界面与导出验证', start: 0, end: 3000 },
    ],
  };
  tl.tracks['C1']!.captions = structuredClone(tl.captions);

  await saveProject(doc, dataDir);
  return doc.id;
}

async function runDesktopGuiTests(fixtures: {
  twoSceneMp4: string;
  speechWav: string;
  overlayPng: string;
}): Promise<string[]> {
  console.log('=== [3/4] Real Desktop Electron GUI, Inspector, Smart Tools & Export Modals ===');
  const uiDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block4_ui_data'));
  const screenshotsDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block4_screenshots'));
  await seedBlock4UiProject(uiDataDir, fixtures);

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
      `Boolean(document.querySelector('.zrjd-dashboard') && document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
      'Dashboard loaded',
    );
    const needsReload = await cdp.evalJs<boolean>(`(() => {
      const s = localStorage.getItem('cc.skin');
      const m = localStorage.getItem('cc.skin.modePref');
      const l = localStorage.getItem('cc.locale');
      if (s === 'liquid-glass' && m === 'dark' && l === 'zh') return false;
      window.__preReloadMarker = true;
      localStorage.setItem('cc.skin', 'liquid-glass');
      localStorage.setItem('cc.skin.modePref', 'dark');
      localStorage.setItem('cc.locale', 'zh');
      return true;
    })()`);
    if (needsReload) {
      await cdp.send('Page.reload', { ignoreCache: false });
      await cdp.waitFor(
        `!window.__preReloadMarker && document.readyState === 'complete' && Boolean(document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
        'Dashboard ready after reload',
        30_000,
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
      'Open project button clicked',
    );
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-topbar') && document.querySelectorAll('.zrjd-clip').length >= 3)`,
      'Editor opened with 3 clips',
    );
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-transport-right .zrjd-status-pill'))`,
      'Preview telemetry status pill ready',
    );

    // 1. Verify .zrjd-transport-bar single-line layout & AudioLevelMeter next to volume button
    const transportInfo = await cdp.evalJs<{
      tcH: number;
      frameH: number;
      statusH: number;
      hasMeter: boolean;
      meterBeforeMute: boolean;
    }>(`(() => {
      const bar = document.querySelector('.zrjd-transport-bar');
      const tc = bar?.querySelector('.zrjd-tc-current');
      const fr = bar?.querySelector('.zrjd-frame-idx');
      const st = bar?.querySelector('.zrjd-transport-right .zrjd-status-pill');
      const meter = bar?.querySelector('aside[aria-label="立体声音量电平表"]');
      const muteBtn = bar?.querySelector('button[title*="静音"]');
      const meterRect = meter?.getBoundingClientRect();
      const muteRect = muteBtn?.getBoundingClientRect();
      return {
        tcH: tc ? Math.round(tc.getBoundingClientRect().height) : 999,
        frameH: fr ? Math.round(fr.getBoundingClientRect().height) : 999,
        statusH: st ? Math.round(st.getBoundingClientRect().height) : 999,
        hasMeter: Boolean(meter),
        meterBeforeMute: Boolean(meterRect && muteRect && meterRect.right <= muteRect.left + 8),
      };
    })()`);
    assert(
      transportInfo.tcH <= 26 && transportInfo.frameH <= 28 && transportInfo.statusH <= 32,
      `Expected single-line transport bar badges (no wrapping), got ${JSON.stringify(transportInfo)}`,
    );
    assert(
      transportInfo.hasMeter && transportInfo.meterBeforeMute,
      `Expected AudioLevelMeter next to mute button, got ${JSON.stringify(transportInfo)}`,
    );
    const shot1 = path.join(screenshotsDir, '01_block4_transport_meter_inspector.png');
    await cdp.capturePng(shot1);
    savedScreenshots.push(shot1);

    // 2. Select V2 image clip: open KeyframeCurveEditor, switch PictureAnimationControl to 组合动画, verify BackgroundFillControl expanded
    await cdp.evalJs(`(() => {
      const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('关键帧动画图层')
      );
      if (!clip) throw new Error('v2-img clip missing');
      clip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('button[aria-label="调节动画曲线"]'))`,
      'Keyframe curve toggle button visible in Inspector',
    );
    await cdp.evalJs(`document.querySelector('button[aria-label="调节动画曲线"]').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[aria-label="关键帧动画曲线"]'))`,
      'KeyframeCurveEditor open',
    );
    await cdp.evalJs(`(() => {
      const animTab = Array.from(document.querySelectorAll('.zrjd-insp-tabs [role="tab"]')).find((t) =>
        t.textContent?.includes('动画')
      );
      if (!animTab) throw new Error('Inspector 动画 tab missing');
      animTab.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[aria-label="画面动画类型"] [role="tab"]'))`,
      'PictureAnimationControl visible on 动画 tab',
    );
    await cdp.evalJs(`(() => {
      const tabs = Array.from(document.querySelectorAll('[aria-label="画面动画类型"] [role="tab"]'));
      const comboTab = tabs.find((t) => t.textContent?.includes('组合动画'));
      if (!comboTab) throw new Error('组合动画 tab missing');
      comboTab.click();
      return true;
    })()`);
    await cdp.evalJs(`(() => {
      const adjTab = Array.from(document.querySelectorAll('.zrjd-insp-tabs [role="tab"]')).find((t) =>
        t.textContent?.includes('调整')
      );
      if (!adjTab) throw new Error('Inspector 调整 tab missing');
      adjTab.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-bg-fill-control [aria-label="背景填充方式"]'))`,
      'BackgroundFillControl expanded on 调整 tab',
    );
    const shot2 = path.join(screenshotsDir, '02_block4_keyframe_curve_anim.png');
    await cdp.capturePng(shot2);
    savedScreenshots.push(shot2);

    // 3. Select V1 video clip and open TimelineSpeedPopover ("变速成 ... 秒")
    await cdp.evalJs(`(() => {
      const clip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('双场景主视频')
      );
      if (!clip) throw new Error('v1-video clip missing');
      clip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-timeline-toolbar button[aria-label="变速"]:not(:disabled)'))`,
      'Speed button enabled for V1 video clip',
    );
    await cdp.evalJs(`document.querySelector('.zrjd-timeline-toolbar button[aria-label="变速"]').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="timeline-speed-popover"]'))`,
      'TimelineSpeedPopover open',
    );
    const shot3 = path.join(screenshotsDir, '03_block4_speed_popover.png');
    await cdp.capturePng(shot3);
    savedScreenshots.push(shot3);

    // Close speed popover by clicking timeline empty area / button toggle
    await cdp.evalJs(`document.querySelector('.zrjd-timeline-toolbar button[aria-label="变速"]').click()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="timeline-speed-popover"]')`, 'Speed popover closed');

    // 4. Open TranscriptWorkspace (ASR tab + 气口与静音清理 tab)
    await cdp.evalJs(`(() => {
      const btn = Array.from(document.querySelectorAll('.zrjd-timeline-toolbar button')).find((b) =>
        b.textContent?.includes('文稿/静音')
      );
      if (!btn) throw new Error('文稿/静音 button missing');
      btn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="文字稿与声音智能工作台"]'))`,
      'TranscriptWorkspace open',
    );
    await cdp.evalJs(`(() => {
      const dlg = document.querySelector('[role="dialog"][aria-label="文字稿与声音智能工作台"]');
      const silenceTab = Array.from(dlg.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('气口与静音清理')
      );
      if (!silenceTab) throw new Error('气口与静音清理 tab missing');
      silenceTab.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="文字稿与声音智能工作台"]')?.textContent?.includes('扫描气口与静音'))`,
      'Silence cleanup tab visible in TranscriptWorkspace',
    );
    const shot4 = path.join(screenshotsDir, '04_block4_transcript_silence.png');
    await cdp.capturePng(shot4);
    savedScreenshots.push(shot4);

    // Close TranscriptWorkspace
    await cdp.evalJs(`document.querySelector('[role="dialog"][aria-label="文字稿与声音智能工作台"] button[aria-label="关闭"]').click()`);
    await cdp.waitFor(`!document.querySelector('[role="dialog"][aria-label="文字稿与声音智能工作台"]')`, 'TranscriptWorkspace closed');

    // 5. Open SceneDetectModal
    await cdp.evalJs(`(() => {
      const btn = Array.from(document.querySelectorAll('.zrjd-timeline-toolbar button')).find((b) =>
        b.textContent?.includes('镜头切分')
      );
      if (!btn) throw new Error('镜头切分 button missing');
      btn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="智能检测镜头切点"]'))`,
      'SceneDetectModal open',
    );
    const shot5 = path.join(screenshotsDir, '05_block4_scene_detect.png');
    await cdp.capturePng(shot5);
    savedScreenshots.push(shot5);

    // Close SceneDetectModal
    await cdp.evalJs(`document.querySelector('[role="dialog"][aria-label="智能检测镜头切点"] button[aria-label="关闭"]').click()`);
    await cdp.waitFor(`!document.querySelector('[role="dialog"][aria-label="智能检测镜头切点"]')`, 'SceneDetectModal closed');

    // 6. Open ExportModal: verify all 6 tabs, switch to 透明动态图层 tab
    await cdp.evalJs(`document.querySelector('.zrjd-topbar-export').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-modal-header h3')?.textContent?.includes('导出'))`,
      'ExportModal open',
    );
    const tabLabels = await cdp.evalJs<string[]>(`(() => {
      const modal = document.querySelector('.zrjd-modal');
      return Array.from(modal.querySelectorAll('.zrjd-chip')).map((c) => c.textContent?.trim() ?? '');
    })()`);
    for (const expected of ['成片视频', '纯音轨', '透明动态图层', '字幕稿', '剪辑工程', '剪映草稿']) {
      assert(
        tabLabels.some((t) => t.includes(expected)),
        `ExportModal missing expected tab "${expected}" (found: ${tabLabels.join(', ')})`,
      );
    }
    await cdp.evalJs(`(() => {
      const alphaTab = Array.from(document.querySelectorAll('.zrjd-modal .zrjd-chip')).find((c) =>
        c.textContent?.includes('透明动态图层')
      );
      if (!alphaTab) throw new Error('透明动态图层 tab missing');
      alphaTab.click();
      return true;
    })()`);
    await cdp.waitFor(
      `document.querySelector('.zrjd-modal')?.textContent?.includes('ProRes 4444')`,
      'Alpha layer ProRes 4444 options visible',
    );
    const shot6 = path.join(screenshotsDir, '06_block4_export_6tabs_alpha.png');
    await cdp.capturePng(shot6);
    savedScreenshots.push(shot6);

    // 7. Trigger non-dialog .srt export (字幕稿 tab) + open ExportHistoryModal
    await cdp.evalJs(`(() => {
      const subTab = Array.from(document.querySelectorAll('.zrjd-modal .zrjd-chip')).find((c) =>
        c.textContent?.includes('字幕稿')
      );
      if (!subTab) throw new Error('字幕稿 tab missing');
      subTab.click();
      return true;
    })()`);
    await cdp.waitFor(
      `document.querySelector('.zrjd-modal')?.textContent?.includes('.srt')`,
      'Subtitles export tab active',
    );
    await cdp.evalJs(`(() => {
      const startBtn = Array.from(document.querySelectorAll('.zrjd-modal-footer button')).find((b) =>
        b.textContent?.includes('开始导出')
      );
      if (!startBtn) throw new Error('Start export button missing');
      startBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `document.querySelector('.zrjd-modal')?.textContent?.includes('字幕导出完成')`,
      'Subtitles .srt export completed without dialog',
    );

    await cdp.evalJs(`(() => {
      const histBtn = Array.from(document.querySelectorAll('.zrjd-modal-header button')).find((b) =>
        b.textContent?.includes('导出历史')
      );
      if (!histBtn) throw new Error('Export history button missing');
      histBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `(() => {
        const dlg = document.querySelector('[role="dialog"][aria-label="导出历史记录"]');
        return Boolean(dlg && dlg.textContent?.includes('.srt'));
      })()`,
      'ExportHistoryModal shows completed .srt export',
    );
    const shot7 = path.join(screenshotsDir, '07_block4_export_history.png');
    await cdp.capturePng(shot7);
    savedScreenshots.push(shot7);

    // Close modals & Electron cleanly
    await cdp.evalJs(`document.querySelector('[role="dialog"][aria-label="导出历史记录"] button[aria-label="关闭"]')?.click()`).catch(() => {});
    await cdp.evalJs(`window.zrjdApi.windowControl('close')`).catch(() => {});
    cdp.close();
    cdp = null;

    const exitCode = await Promise.race([
      exitPromise,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 8_000)),
    ]);
    if (exitCode !== 0) {
      await killProcessTree(electronPid);
      throw new Error(`Electron did not exit with code 0 (got ${exitCode}). stderr:\n${stderr}`);
    }

    await new Promise((r) => setTimeout(r, 400));
    if (electronPid > 0) {
      assert(!(await isPidRunning(electronPid)), `Electron root PID ${electronPid} still alive`);
      const leftovers = await listChildPidsWindows(electronPid);
      assert(leftovers.length === 0, `Orphan child processes left behind: ${leftovers.join(', ')}`);
    }

    console.log('PASS: All 7 Block 4 screenshots captured and verified with 0 orphan processes.');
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
  const fixtures = await runExportAndWorkflowTests();
  await runDesktopGuiTests(fixtures);
  console.log('=== [4/4] Block 4 end-to-end verification COMPLETE ===');
}

main().catch((err) => {
  console.error('verify-block4-workflows-export FAILED:', err);
  process.exit(1);
});
