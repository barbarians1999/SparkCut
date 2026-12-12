import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AiWorkerSupervisor,
  type AiWorkerName,
  type LocalAiCapability,
} from '../src/ai/workerSupervisor';
import { renderPitchPreservedShuttlePcm } from '../src/app/audio/AudioPlaybackEngine';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import type { Keyframe } from '../src/core/types';
import {
  compileBalancedVolumeExpr,
  extractPcmWindow,
  mixAudioToFile,
} from '../src/media/AudioMixPlanner';
import { probeMedia } from '../src/media/ffprobe';
import { findElectronBinary, HeadlessExportRunner } from '../src/server/HeadlessExportRunner';
import { SessionEngine } from '../src/server/SessionEngine';
import {
  assert,
  assertNonBlankSurface,
  cleanDir,
  decodeImageToRgba,
  getFfmpegBins,
  REPO_ROOT,
  runProcess,
  synthesizeTestImage,
  TEST_DATA_ROOT,
} from './test-helpers';

// ── Helpers ──────────────────────────────────────────────────────────────────

function measureIfNestingDepth(expr: string): number {
  let depth = 0;
  let maxDepth = 0;
  const stack: boolean[] = [];
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!;
    if (ch === '(') {
      const isIf = i >= 2 && expr.slice(i - 2, i) === 'if' && (i === 2 || !/[a-zA-Z0-9_]/.test(expr[i - 3]!));
      stack.push(isIf);
      if (isIf) {
        depth += 1;
        if (depth > maxDepth) maxDepth = depth;
      }
    } else if (ch === ')') {
      const wasIf = stack.pop();
      if (wasIf) depth = Math.max(0, depth - 1);
    }
  }
  return maxDepth;
}

function readWavFloatSamples(buf: Buffer): { sampleRate: number; channels: number; samples: Float32Array } {
  assert(buf.subarray(0, 4).toString('ascii') === 'RIFF', 'Expected RIFF WAV header');
  let offset = 12;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      audioFormat = buf.readUInt16LE(offset + 8);
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      dataStart = offset + 8;
      dataSize = Math.min(size, buf.length - dataStart);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  assert(dataStart >= 0 && dataSize > 0, 'WAV missing data chunk');
  if (audioFormat === 3 && bitsPerSample === 32) {
    const count = Math.floor(dataSize / 4);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      out[i] = buf.readFloatLE(dataStart + i * 4);
    }
    return { sampleRate, channels, samples: out };
  }
  assert(bitsPerSample === 16, `Unsupported WAV bitsPerSample=${bitsPerSample}`);
  const count = Math.floor(dataSize / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = buf.readInt16LE(dataStart + i * 2) / 32768;
  }
  return { sampleRate, channels, samples: out };
}

function computeRmsEnvelopeBins(
  interleaved: Float32Array,
  channels: number,
  sampleRate: number,
  binDurationSec: number,
  maxDurationSec: number,
): number[] {
  const framesPerBin = Math.max(1, Math.round(sampleRate * binDurationSec));
  const totalFrames = Math.min(
    Math.floor(interleaved.length / channels),
    Math.floor(maxDurationSec * sampleRate),
  );
  const bins: number[] = [];
  for (let start = 0; start + framesPerBin <= totalFrames; start += framesPerBin) {
    let sumSq = 0;
    const end = start + framesPerBin;
    for (let f = start; f < end; f += 1) {
      let mono = 0;
      const base = f * channels;
      for (let c = 0; c < channels; c += 1) {
        mono += interleaved[base + c]!;
      }
      mono /= channels;
      sumSq += mono * mono;
    }
    bins.push(Math.sqrt(sumSq / framesPerBin));
  }
  return bins;
}

function pearsonCorrelation(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i += 1) {
    sumA += a[i]!;
    sumB += b[i]!;
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i += 1) {
    const da = a[i]! - meanA;
    const db = b[i]! - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const denom = Math.sqrt(denA * denB);
  return denom > 1e-12 ? num / denom : 0;
}

function estimateFundamentalHz(mono: Float32Array, sampleRate: number, minHz = 200, maxHz = 900): number {
  const start = Math.floor(mono.length * 0.2);
  const len = Math.min(4096, Math.floor(mono.length * 0.6));
  const slice = mono.subarray(start, start + len);
  const n = slice.length;
  assert(n >= 512, 'Signal too short for pitch estimation');

  // Coarse DFT scan + fine parabolic refinement around peak
  let bestHz = minHz;
  let bestPower = -1;
  for (let hz = minHz; hz <= maxHz; hz += 2) {
    const w = (2 * Math.PI * hz) / sampleRate;
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i += 1) {
      const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
      const s = slice[i]! * hann;
      re += s * Math.cos(w * i);
      im -= s * Math.sin(w * i);
    }
    const p = re * re + im * im;
    if (p > bestPower) {
      bestPower = p;
      bestHz = hz;
    }
  }

  let fineBestHz = bestHz;
  let fineBestPower = -1;
  for (let hz = Math.max(minHz, bestHz - 4); hz <= Math.min(maxHz, bestHz + 4); hz += 0.25) {
    const w = (2 * Math.PI * hz) / sampleRate;
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i += 1) {
      const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
      const s = slice[i]! * hann;
      re += s * Math.cos(w * i);
      im -= s * Math.sin(w * i);
    }
    const p = re * re + im * im;
    if (p > fineBestPower) {
      fineBestPower = p;
      fineBestHz = hz;
    }
  }
  return fineBestHz;
}

// ── [1/5] Built Isolated AI Workers (zero tsx) ───────────────────────────────

async function testBuiltIsolatedWorkers(): Promise<void> {
  console.log('=== [1/5] Testing built dist-electron/workers/*.mjs via ELECTRON_RUN_AS_NODE=1 (zero tsx) ===');
  const electronBin = findElectronBinary(REPO_ROOT);
  assert(existsSync(electronBin), `Electron binary missing: ${electronBin}`);

  const workers: AiWorkerName[] = ['asrWorker', 'rhythmWorker', 'semanticWorker', 'visionWorker'];
  for (const name of workers) {
    const mjsPath = path.join(REPO_ROOT, 'dist-electron', 'workers', `${name}.mjs`);
    assert(existsSync(mjsPath), `Built worker missing: ${mjsPath}`);

    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    env.ELECTRON_RUN_AS_NODE = '1';

    const pong = await new Promise<{ kind: string; id: string; capabilities: Record<string, unknown> }>(
      (resolve, reject) => {
        const child = spawn(electronBin, [mjsPath], {
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        let stderr = '';
        child.stderr?.on('data', (c: Buffer) => {
          stderr += c.toString('utf8');
        });
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          reject(new Error(`${name}.mjs ping timed out. stderr=${stderr}`));
        }, 8_000);

        const pingId = `ping-${name}`;
        let gotReady = false;
        child.on('message', (raw: unknown) => {
          const msg = raw as { kind?: string; id?: string; capabilities?: Record<string, unknown> };
          if (msg.kind === 'ready' && !gotReady) {
            gotReady = true;
            child.send({ kind: 'ping', id: pingId });
            return;
          }
          if (msg.kind === 'pong' && msg.id === pingId) {
            clearTimeout(timer);
            child.send({ kind: 'shutdown' });
            child.once('exit', () => {
              resolve({ kind: msg.kind!, id: msg.id!, capabilities: msg.capabilities ?? {} });
            });
          }
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('exit', (code) => {
          if (!gotReady) {
            clearTimeout(timer);
            reject(new Error(`${name}.mjs exited early (${code}). stderr=${stderr}`));
          }
        });
      },
    );
    assert(
      pong.kind === 'pong' && Object.keys(pong.capabilities).length > 0,
      `${name}.mjs returned invalid pong: ${JSON.stringify(pong)}`,
    );
    console.log(`  ${name}.mjs: ready -> ping -> pong OK (caps=${Object.keys(pong.capabilities).join(',')})`);
  }
  console.log('PASS [1/5]: All 4 built AI workers booted under ELECTRON_RUN_AS_NODE=1 without tsx.');
}

// ── [2/5] 4096+ Eased Volume Keyframes & DuckByTrack Envelope Parity ─────────

async function testHighDensityAudioAndDucking(workDir: string): Promise<void> {
  console.log('=== [2/5] Testing 4096+ eased volume keyframes & duckByTrack export vs preview parity ===');
  const { ffmpeg } = await getFfmpegBins();
  const dir = await cleanDir(path.join(workDir, 'audio_mix'));

  // 2a. Verify compileBalancedVolumeExpr tree depth <= 12 for 4096 & 4200 eased keyframes
  const kfsLinear4096: Keyframe[] = [];
  const kfsEased4200: Keyframe[] = [];
  for (let i = 0; i <= 4096; i += 1) {
    kfsLinear4096.push({
      frame: i * 0.05,
      value: 0.35 + 0.65 * Math.abs(Math.sin(i * 0.04)),
    });
  }
  for (let i = 0; i < 4200; i += 1) {
    kfsEased4200.push({
      frame: i * 0.042,
      value: 0.2 + 0.8 * (0.5 - 0.5 * Math.cos(i * 0.05)),
      easing: i % 2 === 0 ? 'easeInOut' : [0.42, 0, 0.58, 1],
    });
  }
  const linearExpr = compileBalancedVolumeExpr(kfsLinear4096, 0, 30);
  const easedExpr = compileBalancedVolumeExpr(kfsEased4200, 0, 30);
  const linearDepth = measureIfNestingDepth(linearExpr);
  const easedDepth = measureIfNestingDepth(easedExpr);
  assert(linearDepth <= 12, `compileBalancedVolumeExpr linear depth ${linearDepth} > 12`);
  assert(easedDepth <= 12, `compileBalancedVolumeExpr eased depth ${easedDepth} > 12`);
  console.log(`  Balanced expr depth: 4096 linear=${linearDepth}, 4200 eased=${easedDepth} (<= 12 OK)`);

  // Synthesize deterministic 6s audio sources:
  // - speechWav: active 220Hz bursts during [0.5, 2.0) and [3.2, 4.7), silent gaps elsewhere
  // - silentAnchorWav: silent 6s WAV so A1 transcript drives duckByTrack purely on A2 for correlation check
  // - bgmWav: steady 440Hz tone for 6s
  const speechWav = path.join(dir, 'speech_6s.wav');
  const silentAnchorWav = path.join(dir, 'silent_6s.wav');
  const bgmWav = path.join(dir, 'bgm_6s.wav');

  const mkWav = async (expr: string, outPath: string) => {
    const res = await runProcess(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `aevalsrc='${expr}':s=48000:d=6`,
      '-c:a', 'pcm_s16le', '-ac', '2', outPath,
    ]);
    assert(res.exitCode === 0 && existsSync(outPath), `Failed to synthesize ${outPath}: ${res.stderr}`);
  };

  await mkWav(
    'if(between(t,0.5,2.0)+between(t,3.2,4.7),0.55*sin(2*PI*220*t),0)',
    speechWav,
  );
  await mkWav('0', silentAnchorWav);
  await mkWav('0.65*sin(2*PI*440*t)', bgmWav);

  // 2b. Test 4200 eased keyframes + duckByTrack mixAudioToFile vs extractPcmWindow (AudioPlaybackEngine preview source)
  const doc = createEmptyProjectDoc({ id: 'm3-audio-mix', name: 'M3 Audio Mix', fps: 30, width: 1280, height: 720 });
  doc.media['a-speech'] = { id: 'a-speech', name: 'speech.wav', kind: 'audio', src: speechWav, durationInFrames: 180, fps: 30, hasAudio: true };
  doc.media['a-bgm'] = { id: 'a-bgm', name: 'bgm.wav', kind: 'audio', src: bgmWav, durationInFrames: 180, fps: 30, hasAudio: true };

  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
  tl.trackOrder = ['V1', 'A1', 'A2'];
  tl.tracks = {
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
    A2: { kind: 'audio', name: 'A2', role: 'follower' },
  };
  tl.items['sp-1'] = {
    id: 'sp-1',
    track: 'A1',
    startFrame: 0,
    durationInFrames: 180,
    name: 'Speech',
    kind: 'audio',
    src: speechWav,
    sourceAssetId: 'a-speech',
    volume: 0.9,
    transcript: [
      { text: '第一句口播测试', start: 500, end: 2000 },
      { text: '第二句词间隙恢复', start: 3200, end: 4700 },
    ],
  };
  tl.items['bgm-1'] = {
    id: 'bgm-1',
    track: 'A2',
    startFrame: 0,
    durationInFrames: 180,
    name: 'BGM 4200kf',
    kind: 'audio',
    src: bgmWav,
    sourceAssetId: 'a-bgm',
    volume: 1.0,
    duckByTrack: 'A1',
    duckDb: -12,
    duckAttackMs: 120,
    duckReleaseMs: 220,
    keyframes: { volume: kfsEased4200 },
  };
  tl.itemOrderByTrack = { V1: [], A1: ['sp-1'], A2: ['bgm-1'] };
  doc.timelines.main = tl;

  const mixedWav = path.join(dir, 'mixed_4200kf.wav');
  const tMix0 = performance.now();
  const mixRes = await mixAudioToFile(doc, mixedWav, 'main', {
    audioCodec: 'pcm_s16le',
    tempDir: path.join(dir, 'tmp'),
  });
  const mixMs = performance.now() - tMix0;
  assert(existsSync(mixedWav) && mixRes.segmentCount === 2, '4200kf mixAudioToFile failed');

  const previewPcm = await extractPcmWindow(doc, 'main', 0, 6, { tempDir: path.join(dir, 'tmp') });
  const exportWav = readWavFloatSamples(await readFile(mixedWav));
  const expBins = computeRmsEnvelopeBins(exportWav.samples, exportWav.channels, exportWav.sampleRate, 0.1, 6.0);
  const prvBins = computeRmsEnvelopeBins(previewPcm.data, previewPcm.channels, previewPcm.sampleRate, 0.1, 6.0);

  const nBins = Math.min(expBins.length, prvBins.length);
  assert(nBins >= 50, `Expected >= 50 100ms RMS bins, got ${nBins}`);
  let maxEnvErr = 0;
  for (let i = 0; i < nBins; i += 1) {
    maxEnvErr = Math.max(maxEnvErr, Math.abs(expBins[i]! - prvBins[i]!));
  }
  console.log(`  4200 eased keyframes + duckByTrack: mixTime=${mixMs.toFixed(0)}ms, maxRMSDiff=${maxEnvErr.toFixed(5)} (<= 0.02)`);
  assert(maxEnvErr <= 0.02, `Export vs preview RMS envelope diff ${maxEnvErr.toFixed(5)} > 0.02`);

  // 2c. Verify 4096 linear keyframes directly through FFmpeg filter_complex_script (non-PCM path)
  const docLinear = createEmptyProjectDoc({ id: 'm3-lin4096', name: 'M3 Lin4096', fps: 30, width: 1280, height: 720 });
  docLinear.media['a-bgm'] = { id: 'a-bgm', name: 'bgm.wav', kind: 'audio', src: bgmWav, durationInFrames: 180, fps: 30, hasAudio: true };
  const tlLin = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
  tlLin.trackOrder = ['V1', 'A1'];
  tlLin.tracks = { V1: { kind: 'video', name: 'V1' }, A1: { kind: 'audio', name: 'A1' } };
  tlLin.items['bgm-lin'] = {
    id: 'bgm-lin',
    track: 'A1',
    startFrame: 0,
    durationInFrames: 180,
    name: 'BGM 4096 linear',
    kind: 'audio',
    src: bgmWav,
    sourceAssetId: 'a-bgm',
    keyframes: { volume: kfsLinear4096 },
  };
  tlLin.itemOrderByTrack = { V1: [], A1: ['bgm-lin'] };
  docLinear.timelines.main = tlLin;
  const linWav = path.join(dir, 'mixed_4096_linear.wav');
  await mixAudioToFile(docLinear, linWav, 'main', { audioCodec: 'pcm_s16le', tempDir: path.join(dir, 'tmp') });
  assert(existsSync(linWav), '4096 linear keyframe FFmpeg mix failed');

  // 2d. Verify pure duckByTrack speech attenuation + word-gap recovery correlation >= 0.98
  const docDuck = createEmptyProjectDoc({ id: 'm3-duck', name: 'M3 Duck', fps: 30, width: 1280, height: 720 });
  docDuck.media['a-silent'] = { id: 'a-silent', name: 'silent.wav', kind: 'audio', src: silentAnchorWav, durationInFrames: 180, fps: 30, hasAudio: true };
  docDuck.media['a-bgm'] = { id: 'a-bgm', name: 'bgm.wav', kind: 'audio', src: bgmWav, durationInFrames: 180, fps: 30, hasAudio: true };
  const tlDuck = createDefaultTimelineDoc({ id: 'main', name: 'Main', fps: 30, width: 1280, height: 720 });
  tlDuck.trackOrder = ['V1', 'A1', 'A2'];
  tlDuck.tracks = {
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
    A2: { kind: 'audio', name: 'A2', role: 'follower' },
  };
  tlDuck.items['sp-anchor'] = {
    id: 'sp-anchor',
    track: 'A1',
    startFrame: 0,
    durationInFrames: 180,
    name: 'Anchor',
    kind: 'audio',
    src: silentAnchorWav,
    sourceAssetId: 'a-silent',
    volume: 1.0,
    transcript: [
      { text: '句一', start: 500, end: 2000 },
      { text: '句二', start: 3200, end: 4700 },
    ],
  };
  tlDuck.items['bgm-duck'] = {
    id: 'bgm-duck',
    track: 'A2',
    startFrame: 0,
    durationInFrames: 180,
    name: 'BGM Duck',
    kind: 'audio',
    src: bgmWav,
    sourceAssetId: 'a-bgm',
    volume: 1.0,
    duckByTrack: 'A1',
    duckDb: -12,
    duckAttackMs: 120,
    duckReleaseMs: 220,
  };
  tlDuck.itemOrderByTrack = { V1: [], A1: ['sp-anchor'], A2: ['bgm-duck'] };
  docDuck.timelines.main = tlDuck;

  const duckWavPath = path.join(dir, 'duck_only.wav');
  await mixAudioToFile(docDuck, duckWavPath, 'main', { audioCodec: 'pcm_s16le', tempDir: path.join(dir, 'tmp') });
  const duckExport = readWavFloatSamples(await readFile(duckWavPath));
  const duckPreview = await extractPcmWindow(docDuck, 'main', 0, 6, { tempDir: path.join(dir, 'tmp') });

  const duckExpBins = computeRmsEnvelopeBins(duckExport.samples, duckExport.channels, duckExport.sampleRate, 0.05, 6.0);
  const duckPrvBins = computeRmsEnvelopeBins(duckPreview.data, duckPreview.channels, duckPreview.sampleRate, 0.05, 6.0);
  const corr = pearsonCorrelation(duckExpBins, duckPrvBins);

  // Measure speech bin ([0.8s..1.7s], bin 16..34) vs word-gap recovery bin ([2.4s..2.9s], bin 48..58)
  const avgRange = (arr: number[], lo: number, hi: number) =>
    arr.slice(lo, hi).reduce((s, x) => s + x, 0) / Math.max(1, hi - lo);
  const speechRms = avgRange(duckExpBins, 16, 34);
  const gapRms = avgRange(duckExpBins, 48, 58);
  const attenDb = 20 * Math.log10(Math.max(1e-6, speechRms) / Math.max(1e-6, gapRms));
  console.log(`  duckByTrack envelope: corr=${corr.toFixed(5)} (>= 0.98), speech/gap atten=${attenDb.toFixed(2)} dB (target -12dB)`);
  assert(corr >= 0.98, `duckByTrack export vs preview envelope correlation ${corr.toFixed(5)} < 0.98`);
  assert(attenDb < -10.0 && attenDb > -14.0, `Expected ~-12dB attenuation during speech vs word gap, got ${attenDb.toFixed(2)} dB`);

  console.log('PASS [2/5]: 4096+ eased volume keyframes & duckByTrack parity verified.');
}

// ── [3/5] Pitch-Preserving J/K/L Shuttle (2x, 4x, -2x) ───────────────────────

async function testPitchPreservingShuttle(): Promise<void> {
  console.log('=== [3/5] Testing pitch-preserving J/K/L shuttle at 2x, 4x, -2x (pitch dev <= 5%) ===');
  const sr = 48_000;
  const durationSec = 2.0;
  const totalFrames = Math.round(sr * durationSec);
  const baseHz = 440;
  const inputPcm = new Float32Array(totalFrames);
  for (let i = 0; i < totalFrames; i += 1) {
    inputPcm[i] = 0.7 * Math.sin((2 * Math.PI * baseHz * i) / sr);
  }

  for (const speed of [2, 4, -2] as const) {
    const out = renderPitchPreservedShuttlePcm(inputPcm, sr, speed, 1);
    const expectedFrames = Math.round(totalFrames / Math.abs(speed));
    assert(
      Math.abs(out.length - expectedFrames) <= 4,
      `Shuttle speed=${speed} output length mismatch: got ${out.length}, expected ~${expectedFrames}`,
    );
    const measuredHz = estimateFundamentalHz(out, sr, 250, 750);
    const devPct = (Math.abs(measuredHz - baseHz) / baseHz) * 100;
    console.log(`  speed=${speed}x: outSamples=${out.length}, measuredPitch=${measuredHz.toFixed(2)}Hz, dev=${devPct.toFixed(2)}% (<= 5%)`);
    assert(devPct <= 5.0, `Shuttle speed=${speed} pitch deviation ${devPct.toFixed(2)}% > 5%`);
  }

  console.log('PASS [3/5]: J/K/L shuttle pitch preservation verified.');
}

// ── [4/5] AI Worker Crash Self-Heal (<= 3s) ─────────────────────────────────

async function testWorkerCrashSelfHeal(): Promise<void> {
  console.log('=== [4/5] Testing AiWorkerSupervisor crash self-heal (SIGKILL -> respawn <= 3s) ===');
  const prevDisable = process.env.ZUOREN_DISABLE_LOCAL_AI;
  delete process.env.ZUOREN_DISABLE_LOCAL_AI;

  const sup = new AiWorkerSupervisor();
  try {
    const pid1 = await sup.ensureWorkerStarted('rhythmWorker');
    assert(pid1 > 0, `Expected live rhythmWorker pid, got ${pid1}`);
    assert(sup.getWorkerRestartCount('rhythmWorker') === 0, 'Expected restarts=0 initially');

    const killed = sup.killWorker('rhythmWorker', 'SIGKILL');
    assert(killed, 'Failed to SIGKILL rhythmWorker');

    const t0 = performance.now();
    let pid2: number | undefined;
    while (performance.now() - t0 <= 3_000) {
      const curPid = sup.getWorkerPid('rhythmWorker');
      const restarts = sup.getWorkerRestartCount('rhythmWorker');
      if (curPid && curPid !== pid1 && restarts >= 1) {
        pid2 = curPid;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const elapsedMs = performance.now() - t0;
    assert(
      Boolean(pid2 && pid2 !== pid1 && sup.getWorkerRestartCount('rhythmWorker') >= 1),
      `rhythmWorker did not self-heal within 3s (pid1=${pid1}, pid2=${pid2}, restarts=${sup.getWorkerRestartCount('rhythmWorker')})`,
    );

    const statusAfter = await sup.getCapabilityStatus('beat');
    assert(statusAfter.restarts >= 1, `Expected capability restarts >= 1, got ${JSON.stringify(statusAfter)}`);
    console.log(
      `  rhythmWorker killed (pid=${pid1}) -> respawned (pid=${pid2}) in ${elapsedMs.toFixed(0)}ms, restarts=${statusAfter.restarts}`,
    );
  } finally {
    await sup.disposeAll();
    if (prevDisable !== undefined) process.env.ZUOREN_DISABLE_LOCAL_AI = prevDisable;
  }

  console.log('PASS [4/5]: AI worker crash self-heal <= 3s verified.');
}

// ── [5/5] Zero-Model Offline Degradation (Core Edit + Render + MP4 Pass) ─────

async function testZeroModelOfflineDegradation(workDir: string): Promise<void> {
  console.log('=== [5/5] Testing zero-model offline degradation (AI unavailable + core edit/render/export pass) ===');
  const prevDisable = process.env.ZUOREN_DISABLE_LOCAL_AI;
  const prevWhisper = process.env.ZUOREN_WHISPER_BIN;
  const prevSemantic = process.env.ZUOREN_SEMANTIC_MODEL_DIR;

  const emptyModelsDir = await cleanDir(path.join(workDir, 'empty_models'));
  process.env.ZUOREN_DISABLE_LOCAL_AI = '1';
  process.env.ZUOREN_WHISPER_BIN = path.join(emptyModelsDir, 'missing-whisper.exe');
  process.env.ZUOREN_SEMANTIC_MODEL_DIR = emptyModelsDir;

  const sup = new AiWorkerSupervisor();
  const dataDir = await cleanDir(path.join(workDir, 'offline_data'));
  const imgPath = path.join(workDir, 'offline_card.png');
  await synthesizeTestImage(imgPath, 640, 360);

  try {
    const caps = await sup.getAllCapabilityStatuses();
    const expectedCaps: LocalAiCapability[] = ['asr', 'beat', 'semantic', 'tracking', 'scene', 'silence'];
    for (const cap of expectedCaps) {
      const st = caps[cap];
      assert(st.available === false, `Expected ${cap} available=false under zero-model offline, got ${JSON.stringify(st)}`);
      assert(typeof st.reason === 'string' && st.reason.length > 0, `Missing unavailable reason for ${cap}`);
    }
    console.log(`  All 6 AI capabilities cleanly reported available=false: reason="${caps.asr.reason}"`);

    // Full core workflow (create -> import -> multi-track edit -> split -> undo -> GPU preview -> MP4 export)
    const engine = new SessionEngine({ dataDir });
    const created = (await engine.executeTool('create_project', { name: 'Zero-Model Core', fps: 30, width: 640, height: 360 }, 'ui')) as { id: string };
    const imp = (await engine.executeTool('import_assets', { projectId: created.id, autoCommit: true, paths: [imgPath] }, 'ui')) as { imported: Array<{ id: string }> };
    const added = (await engine.executeTool('edit_item', {
      projectId: created.id,
      autoCommit: true,
      adds: [
        { type: 'image', assetId: imp.imported[0]!.id, track: 'V1', startFrame: 0, durationInFrames: 60 },
        { type: 'text', track: 'V2', startFrame: 0, durationInFrames: 60, text: '无AI模型离线可用', fontSize: 36 },
      ],
    }, 'ui')) as { added: Array<{ item: { id: string } }> };
    await engine.executeTool('split_item', { projectId: created.id, autoCommit: true, itemId: added.added[0]!.item.id, atFrame: 30 }, 'ui');
    await engine.executeTool('undo_last_change', { projectId: created.id, autoCommit: true }, 'ui');

    const runner = new HeadlessExportRunner(dataDir);
    try {
      const preview = await runner.renderFrames({
        projectId: created.id,
        timelineId: 'main',
        frames: [15],
        format: 'png',
        fullResolution: true,
        outputDir: path.join(workDir, 'offline_preview'),
      });
      assert(preview.ok && preview.files?.length === 1, 'Offline preview render failed');
      const rgba = await decodeImageToRgba(preview.files[0]!.path, 640, 360);
      assertNonBlankSurface({ width: 640, height: 360, data: rgba, premultiplied: false }, 'Zero-model preview frame');

      const outMp4 = path.join(workDir, 'offline_export.mp4');
      const exp = await runner.prepareAndRunExport({
        projectId: created.id,
        timelineId: 'main',
        format: 'video',
        codec: 'h264',
        hw: 'auto',
        outputPath: outMp4,
      });
      assert(exp.ok && existsSync(outMp4), `Offline export failed: ${JSON.stringify(exp)}`);
      const { ffprobe } = await getFfmpegBins();
      const probed = await probeMedia(outMp4, 30, ffprobe);
      assert(probed.durationSec >= 1.8, `Offline export too short: ${probed.durationSec}s`);
    } finally {
      runner.dispose();
    }
  } finally {
    await sup.disposeAll();
    if (prevDisable === undefined) delete process.env.ZUOREN_DISABLE_LOCAL_AI;
    else process.env.ZUOREN_DISABLE_LOCAL_AI = prevDisable;
    if (prevWhisper === undefined) delete process.env.ZUOREN_WHISPER_BIN;
    else process.env.ZUOREN_WHISPER_BIN = prevWhisper;
    if (prevSemantic === undefined) delete process.env.ZUOREN_SEMANTIC_MODEL_DIR;
    else process.env.ZUOREN_SEMANTIC_MODEL_DIR = prevSemantic;
  }

  console.log('PASS [5/5]: Zero-model offline core editing, preview & export verified.');
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'm3_audio_ai'));
  await testBuiltIsolatedWorkers();
  await testHighDensityAudioAndDucking(workDir);
  await testPitchPreservingShuttle();
  await testWorkerCrashSelfHeal();
  await testZeroModelOfflineDegradation(workDir);
  console.log('PASS: ALL Milestone M3 audio & AI worker isolation checks verified.');
}

main().catch((err) => {
  console.error('verify-m3-audio-ai FAILED:', err);
  process.exit(1);
});
