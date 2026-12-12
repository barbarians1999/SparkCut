import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { probeMedia } from '../src/media/ffprobe';
import { HeadlessExportRunner } from '../src/server/HeadlessExportRunner';
import {
  assert,
  cleanDir,
  computePixelStats,
  decodeImageToRgba,
  ensureDir,
  extractVideoFrameToPng,
  getFfmpegBins,
  runProcess,
  synthesizeTestMp4,
  TEST_DATA_ROOT,
} from './test-helpers';

type BenchmarkMode = 'short' | 'full';
type SourceKind = 'real' | 'synthetic';

const BENCH_ROOT = path.join(TEST_DATA_ROOT, 'export-benchmark');
const DATA_DIR = path.join(BENCH_ROOT, 'data');
const OUT_DIR = path.join(BENCH_ROOT, 'out');
const FALLBACK_FIXTURE_DIR = path.join(BENCH_ROOT, 'fallback-fixture');
const TMP_FRAMES_DIR = path.join(BENCH_ROOT, 'tmp-frames');
const HISTORY_PATH = path.join(BENCH_ROOT, 'benchmark-history.json');
const REAL_SOURCE_PATH = 'C:\\Users\\User\\Videos\\斯大林为什么要推进农业集体化v2.mp4';

interface PerfSample {
  cpuPct: number;
  gpu3dPct: number;
  gpuVideoDecodePct: number;
  gpuVideoEncodePct: number;
  gpuVideoCodecPct: number;
}

interface PerfSummary {
  sampleCount: number;
  cpuAvgPct: number;
  cpuPeakPct: number;
  gpu3dAvgPct: number;
  gpu3dPeakPct: number;
  gpuVideoDecodeAvgPct: number;
  gpuVideoDecodePeakPct: number;
  gpuVideoEncodeAvgPct: number;
  gpuVideoEncodePeakPct: number;
  gpuVideoCodecAvgPct: number;
  gpuVideoCodecPeakPct: number;
}

export interface BenchmarkHistoryEntry {
  timestamp: string;
  mode: BenchmarkMode;
  label: string;
  sourceKind: SourceKind;
  sourcePath: string;
  durationMs: number;
  durationSec: number;
  frameCount: number;
  avgFps: number;
  realtimeFactor: number;
  renderBackend: string;
  videoCodecUsed: string;
  hwEncodeUsed: boolean;
  decodeMethodUsed: string;
  hwDecodeUsed: boolean;
  decodePixelFormat: string;
  encodeInputPixelFormat: string;
  cpuAvgPct: number;
  cpuPeakPct: number;
  gpu3dAvgPct: number;
  gpu3dPeakPct: number;
  gpuVideoDecodeAvgPct: number;
  gpuVideoDecodePeakPct: number;
  gpuVideoEncodeAvgPct: number;
  gpuVideoEncodePeakPct: number;
  gpuVideoCodecAvgPct: number;
  gpuVideoCodecPeakPct: number;
  outputBytes: number;
  avSyncDiffSec: number;
}

interface CliArgs {
  mode: BenchmarkMode;
  label: string;
  requireSource: boolean;
  noRegressionFail: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let mode: BenchmarkMode = 'short';
  let label = 'run';
  let requireSource = false;
  let noRegressionFail = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--mode') {
      const next = argv[i + 1];
      if (next !== 'short' && next !== 'full') {
        throw new Error(`Invalid --mode value: ${String(next)} (expected "short" or "full")`);
      }
      mode = next;
      i += 1;
    } else if (arg.startsWith('--mode=')) {
      const next = arg.slice('--mode='.length);
      if (next !== 'short' && next !== 'full') {
        throw new Error(`Invalid --mode value: ${next} (expected "short" or "full")`);
      }
      mode = next;
    } else if (arg === '--label') {
      const next = argv[i + 1];
      if (!next) throw new Error('--label requires a value');
      label = next;
      i += 1;
    } else if (arg.startsWith('--label=')) {
      label = arg.slice('--label='.length) || 'run';
    } else if (arg === '--require-source') {
      requireSource = true;
    } else if (arg === '--no-regression-fail') {
      noRegressionFail = true;
    }
  }

  return { mode, label, requireSource, noRegressionFail };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function summarizePerfSamples(samples: readonly PerfSample[]): PerfSummary {
  if (samples.length === 0) {
    return {
      sampleCount: 0,
      cpuAvgPct: 0,
      cpuPeakPct: 0,
      gpu3dAvgPct: 0,
      gpu3dPeakPct: 0,
      gpuVideoDecodeAvgPct: 0,
      gpuVideoDecodePeakPct: 0,
      gpuVideoEncodeAvgPct: 0,
      gpuVideoEncodePeakPct: 0,
      gpuVideoCodecAvgPct: 0,
      gpuVideoCodecPeakPct: 0,
    };
  }
  const agg = (pick: (s: PerfSample) => number): { avg: number; peak: number } => {
    let sum = 0;
    let peak = 0;
    for (const s of samples) {
      const v = pick(s);
      sum += v;
      if (v > peak) peak = v;
    }
    return { avg: round2(sum / samples.length), peak: round2(peak) };
  };
  const cpu = agg((s) => s.cpuPct);
  const g3d = agg((s) => s.gpu3dPct);
  const gDec = agg((s) => s.gpuVideoDecodePct);
  const gEnc = agg((s) => s.gpuVideoEncodePct);
  const gCodec = agg((s) => s.gpuVideoCodecPct);
  return {
    sampleCount: samples.length,
    cpuAvgPct: cpu.avg,
    cpuPeakPct: cpu.peak,
    gpu3dAvgPct: g3d.avg,
    gpu3dPeakPct: g3d.peak,
    gpuVideoDecodeAvgPct: gDec.avg,
    gpuVideoDecodePeakPct: gDec.peak,
    gpuVideoEncodeAvgPct: gEnc.avg,
    gpuVideoEncodePeakPct: gEnc.peak,
    gpuVideoCodecAvgPct: gCodec.avg,
    gpuVideoCodecPeakPct: gCodec.peak,
  };
}

interface PerfSamplerHandle {
  stop: () => Promise<PerfSummary>;
}

function startWindowsPerfSampler(): PerfSamplerHandle {
  if (process.platform !== 'win32') {
    return {
      stop: async () => summarizePerfSamples([]),
    };
  }

  // Get-Counter already samples over a ~1s interval per call; do not add Start-Sleep 1 on success.
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  try {
    $res = Get-Counter -Counter @('\\Processor(_Total)\\% Processor Time','\\GPU Engine(*)\\Utilization Percentage') -ErrorAction SilentlyContinue
    if ($res -and $res.CounterSamples) {
      $cpu = 0.0
      $g3d = 0.0
      $gDec = 0.0
      $gEnc = 0.0
      $gCodec = 0.0
      foreach ($s in $res.CounterSamples) {
        $p = $s.Path.ToLowerInvariant()
        $v = [double]$s.CookedValue
        if ([double]::IsNaN($v) -or [double]::IsInfinity($v)) { continue }
        if ($p -like '*\\processor(_total)\\% processor time') {
          $cpu = $v
        } elseif ($p -match 'engtype_high priority 3d|engtype_3d') {
          $g3d += $v
        } elseif ($p -match 'engtype_video decode') {
          $gDec += $v
        } elseif ($p -match 'engtype_video encode') {
          $gEnc += $v
        } elseif ($p -match 'engtype_video codec') {
          $gCodec += $v
        }
      }
      $obj = [ordered]@{
        cpuPct = [Math]::Min(100.0, [Math]::Max(0.0, $cpu))
        gpu3dPct = [Math]::Min(100.0, [Math]::Max(0.0, $g3d))
        gpuVideoDecodePct = [Math]::Min(100.0, [Math]::Max(0.0, $gDec))
        gpuVideoEncodePct = [Math]::Min(100.0, [Math]::Max(0.0, $gEnc))
        gpuVideoCodecPct = [Math]::Min(100.0, [Math]::Max(0.0, $gCodec))
      }
      Write-Output ($obj | ConvertTo-Json -Compress)
    } else {
      Start-Sleep -Milliseconds 500
    }
  } catch {
    Start-Sleep -Milliseconds 250
  }
}
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const samples: PerfSample[] = [];
  let lineBuf = '';
  let stopped = false;

  const child: ChildProcess = spawn(
    'pwsh',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  child.stdout?.on('data', (chunk: Buffer) => {
    lineBuf += chunk.toString('utf8');
    let nl = lineBuf.indexOf('\n');
    while (nl !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (line.startsWith('{')) {
        try {
          const parsed = JSON.parse(line) as Partial<PerfSample>;
          samples.push({
            cpuPct: Math.min(100, Math.max(0, Number(parsed.cpuPct) || 0)),
            gpu3dPct: Math.min(100, Math.max(0, Number(parsed.gpu3dPct) || 0)),
            gpuVideoDecodePct: Math.min(100, Math.max(0, Number(parsed.gpuVideoDecodePct) || 0)),
            gpuVideoEncodePct: Math.min(100, Math.max(0, Number(parsed.gpuVideoEncodePct) || 0)),
            gpuVideoCodecPct: Math.min(100, Math.max(0, Number(parsed.gpuVideoCodecPct) || 0)),
          });
        } catch {
          // ignore malformed line
        }
      }
      nl = lineBuf.indexOf('\n');
    }
  });

  child.stderr?.on('data', () => {
    // ignore transient Get-Counter churn warnings
  });

  const killSampler = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    const pid = child.pid;
    if (child.exitCode === null && !child.killed) {
      await new Promise<void>((resolve) => {
        if (process.platform === 'win32' && pid) {
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
        } else {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }
      });
    }
  };

  return {
    stop: async () => {
      await killSampler();
      return summarizePerfSamples(samples);
    },
  };
}

function buildBenchmarkCaptions(totalDurationMs: number): Array<{ id: string; text: string; start: number; end: number }> {
  const candidates: Array<{ id: string; text: string; start: number; end: number }> = [
    { id: 'c01', text: '出口测速基准启动：画面与字幕同步', start: 0, end: 10_000 },
    { id: 'c02', text: '第一段测试：标准十秒语段字幕渲染', start: 12_000, end: 25_000 },
    { id: 'c03', text: '第二段测试：三十秒节点动态字幕校验', start: 30_000, end: 48_000 },
    { id: 'c04', text: '第三段测试：一分钟基准中段画面检查', start: 52_000, end: 72_000 },
    { id: 'c05', text: '第四段测试：九十秒持续解码与合成输出', start: 78_000, end: 98_000 },
    { id: 'c06', text: '第五段测试：两分钟短版基准收尾片段', start: 104_000, end: 120_000 },
    { id: 'c07', text: '长片中前段校验：五分钟位置音画同步', start: 295_000, end: 315_000 },
    { id: 'c08', text: '长片中段校验：九分钟位置色彩与字幕', start: 550_000, end: 575_000 },
    { id: 'c09', text: '长片后段校验：十四分钟位置连续编码', start: 840_000, end: 865_000 },
    { id: 'c10', text: '长片尾段校验：十八分钟收尾音画一致', start: 1_090_000, end: 1_115_000 },
  ];
  return candidates
    .filter((w) => w.start < totalDurationMs)
    .map((w) => ({
      ...w,
      end: Math.min(w.end, totalDurationMs),
    }))
    .filter((w) => w.end > w.start);
}

interface ProbedOutputStreams {
  videoCodec: string;
  width: number;
  height: number;
  frameCount: number;
  videoDuration: number;
  audioCodec: string;
  audioSampleRate: number;
  audioChannels: number;
  audioDuration: number;
}

async function probeOutputMp4(ffprobe: string, mp4Path: string): Promise<ProbedOutputStreams> {
  const res = await runProcess(
    ffprobe,
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', mp4Path],
    { timeoutMs: 60_000 },
  );
  assert(res.exitCode === 0, `ffprobe failed on ${mp4Path}: ${res.stderr}`);

  const parsed = JSON.parse(res.stdout) as {
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      nb_frames?: string;
      nb_read_frames?: string;
      duration?: string;
      sample_rate?: string;
      channels?: number;
    }>;
  };
  const v = parsed.streams?.find((s) => s.codec_type === 'video');
  const a = parsed.streams?.find((s) => s.codec_type === 'audio');
  assert(v, `Missing video stream in ${mp4Path}`);
  assert(a, `Missing audio stream in ${mp4Path}`);

  let frameCount = Number(v.nb_frames ?? 0);
  if (!Number.isFinite(frameCount) || frameCount <= 0) {
    const countRes = await runProcess(
      ffprobe,
      ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'default=nokey=1:noprint_wrappers=1', mp4Path],
      { timeoutMs: 120_000 },
    );
    assert(countRes.exitCode === 0, `ffprobe -count_frames failed: ${countRes.stderr}`);
    frameCount = Number(countRes.stdout.trim());
  }

  return {
    videoCodec: v.codec_name ?? '',
    width: Number(v.width ?? 0),
    height: Number(v.height ?? 0),
    frameCount,
    videoDuration: Number(v.duration ?? 0),
    audioCodec: a.codec_name ?? '',
    audioSampleRate: Number(a.sample_rate ?? 0),
    audioChannels: Number(a.channels ?? 0),
    audioDuration: Number(a.duration ?? 0),
  };
}

async function loadBenchmarkHistory(): Promise<BenchmarkHistoryEntry[]> {
  if (!existsSync(HISTORY_PATH)) return [];
  const raw = await readFile(HISTORY_PATH, 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid benchmark history JSON (expected array): ${HISTORY_PATH}`);
  }
  return parsed as BenchmarkHistoryEntry[];
}

async function saveBenchmarkHistory(entries: readonly BenchmarkHistoryEntry[]): Promise<void> {
  await ensureDir(path.dirname(HISTORY_PATH));
  const tmpPath = `${HISTORY_PATH}.tmp.${process.pid}`;
  await writeFile(tmpPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  await rename(tmpPath, HISTORY_PATH);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  await ensureDir(BENCH_ROOT);
  await ensureDir(OUT_DIR);
  await cleanDir(DATA_DIR);
  await cleanDir(TMP_FRAMES_DIR);

  let activeSampler: PerfSamplerHandle | null = null;
  let activeRunner: HeadlessExportRunner | null = null;
  let cleaningUpSignal = false;

  const handleSignal = (sig: NodeJS.Signals): void => {
    if (cleaningUpSignal) return;
    cleaningUpSignal = true;
    console.error(`\n[benchmark] Caught ${sig}, cleaning up runner & sampler...`);
    void (async () => {
      try {
        if (activeRunner) {
          activeRunner.dispose();
          activeRunner = null;
        }
      } catch {
        // ignore
      }
      try {
        if (activeSampler) {
          await activeSampler.stop();
          activeSampler = null;
        }
      } catch {
        // ignore
      }
      // Give fire-and-forget Windows taskkill from runner.dispose() a brief moment to execute.
      await new Promise((r) => setTimeout(r, 250));
      process.exit(130);
    })();
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  try {
    let sourceKind: SourceKind = 'real';
    let sourcePath = REAL_SOURCE_PATH;

    if (!existsSync(REAL_SOURCE_PATH)) {
      if (args.requireSource) {
        throw new Error(`Required benchmark source video not found: ${REAL_SOURCE_PATH}`);
      }
      sourceKind = 'synthetic';
      await ensureDir(FALLBACK_FIXTURE_DIR);
      sourcePath = path.join(FALLBACK_FIXTURE_DIR, 'synthetic_120s_1080p30.mp4');
      console.log(`[benchmark] Real source absent; synthesizing 120s 1080p30 fallback fixture at ${sourcePath}`);
      await synthesizeTestMp4(sourcePath, {
        durationSec: 120,
        width: 1920,
        height: 1080,
        fps: 30,
        toneHz: 440,
        pattern: 'testsrc2',
      });
    }

    const { ffprobe } = await getFfmpegBins();
    const probed = await probeMedia(sourcePath, 30, ffprobe);
    assert(probed.kind === 'video', `Expected video source, got ${probed.kind}`);
    assert(probed.width === 1920 && probed.height === 1080, `Expected 1920x1080 source, got ${probed.width}x${probed.height}`);
    assert(probed.durationInFrames >= 3600, `Expected >= 3600 frames, got ${probed.durationInFrames}`);

    const targetFps = 30;
    const endFrameExclusive = args.mode === 'short' ? Math.min(3600, probed.durationInFrames) : probed.durationInFrames;
    const expectedFrames = endFrameExclusive;
    const outputPath = path.join(
      OUT_DIR,
      args.mode === 'full' ? 'benchmark_full_latest.mp4' : 'benchmark_short_latest.mp4',
    );

    const doc = createEmptyProjectDoc({
      id: `export-benchmark-${args.mode}`,
      name: `Export Benchmark (${args.mode})`,
      fps: targetFps,
      width: 1920,
      height: 1080,
    });
    doc.media['bench-vid'] = {
      id: 'bench-vid',
      name: path.basename(sourcePath),
      kind: 'video',
      src: sourcePath,
      durationInFrames: probed.durationInFrames,
      fps: targetFps,
      width: 1920,
      height: 1080,
      hasAudio: probed.hasAudio,
    };

    const tl = createDefaultTimelineDoc({
      id: 'main',
      name: 'Benchmark Main',
      fps: targetFps,
      width: 1920,
      height: 1080,
    });
    tl.items['v1-main'] = {
      id: 'v1-main',
      track: 'V1',
      startFrame: 0,
      durationInFrames: probed.durationInFrames,
      srcInFrame: 0,
      sourceDurationInFrames: probed.durationInFrames,
      name: 'Benchmark Source V1',
      kind: 'video',
      sourceAssetId: 'bench-vid',
      src: sourcePath,
      width: 1920,
      height: 1080,
    };
    tl.itemOrderByTrack.V1 = ['v1-main'];

    const captionWords = buildBenchmarkCaptions(Math.round(probed.durationSec * 1000));
    const captionsConfig = {
      enabled: true,
      template: 'black-bar' as const,
      pacing: 'phrase' as const,
      motionPreset: 'none' as const,
      words: captionWords,
    };
    tl.tracks.C1 = {
      kind: 'caption',
      name: 'C1',
      captions: captionsConfig,
    };
    tl.captions = structuredClone(captionsConfig);
    doc.timelines.main = tl;

    console.log(
      `=== Running Export Benchmark [mode=${args.mode}, label=${args.label}, sourceKind=${sourceKind}, frames=${expectedFrames}] ===`,
    );
    console.log(`Source: ${sourcePath}`);
    console.log(`Output: ${outputPath}`);

    activeRunner = new HeadlessExportRunner(DATA_DIR);
    activeSampler = startWindowsPerfSampler();

    const t0 = performance.now();
    let res: Awaited<ReturnType<HeadlessExportRunner['prepareAndRunExport']>>;
    let perfSummary: PerfSummary;
    try {
      res = await activeRunner.prepareAndRunExport({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: 'main',
        format: 'video',
        codec: 'h264',
        hw: 'auto',
        startFrame: 0,
        endFrameExclusive,
        outputPath,
        includeAudio: true,
        timeoutMs: args.mode === 'short' ? 900_000 : 3_600_000,
      });
    } finally {
      perfSummary = await activeSampler.stop();
      activeSampler = null;
    }
    const wallDurationMs = Math.round(performance.now() - t0);
    const durationMs = res.durationMs > 0 ? res.durationMs : wallDurationMs;
    const durationSec = round2(durationMs / 1000);

    assert(res.ok === true, `Export failed: ${res.error ?? 'unknown error'}`);
    assert(res.renderBackend === 'webgl2', `Expected renderBackend=webgl2, got ${res.renderBackend}`);
    assert(existsSync(outputPath), `Exported MP4 missing at ${outputPath}`);

    const probedOut = await probeOutputMp4(ffprobe, outputPath);
    assert(probedOut.width === 1920 && probedOut.height === 1080, `Unexpected resolution: ${probedOut.width}x${probedOut.height}`);
    assert(probedOut.videoCodec === 'h264', `Expected h264 video codec, got ${probedOut.videoCodec}`);
    assert(probedOut.audioCodec === 'aac', `Expected aac audio codec, got ${probedOut.audioCodec}`);
    assert(probedOut.audioSampleRate === 48_000, `Expected 48000 Hz audio, got ${probedOut.audioSampleRate}`);
    assert(probedOut.audioChannels === 2, `Expected 2 audio channels, got ${probedOut.audioChannels}`);
    assert(
      Math.abs(probedOut.frameCount - expectedFrames) <= 1,
      `Frame count mismatch: expected ${expectedFrames} ±1, got ${probedOut.frameCount}`,
    );

    const avSyncDiffSec = round4(Math.abs(probedOut.videoDuration - probedOut.audioDuration));
    assert(avSyncDiffSec < 0.1, `A/V duration drift too large: ${avSyncDiffSec}s (>= 0.1s)`);

    // Extract 3 sample frames (start, middle, end) and verify non-blank
    const sampleIndices = [
      Math.min(15, Math.max(0, probedOut.frameCount - 1)),
      Math.floor(probedOut.frameCount / 2),
      Math.max(0, probedOut.frameCount - 15),
    ];
    for (const frameIdx of sampleIndices) {
      const pngPath = path.join(TMP_FRAMES_DIR, `sample_${args.mode}_${frameIdx}.png`);
      await extractVideoFrameToPng(outputPath, frameIdx, pngPath);
      const rgba = await decodeImageToRgba(pngPath, 1920, 1080);
      const stats = computePixelStats(rgba);
      assert(
        stats.meanLuma > 5 && stats.stdDevLuma > 5,
        `Sample frame ${frameIdx} appears blank (meanLuma=${stats.meanLuma.toFixed(2)}, stdDevLuma=${stats.stdDevLuma.toFixed(2)})`,
      );
    }

    const outStat = await stat(outputPath);
    const resExt = res as unknown as {
      decodeMethodUsed?: string;
      hwDecodeUsed?: boolean;
      decodePixelFormat?: string;
      encodeInputPixelFormat?: string;
    };

    const avgFps = round2(probedOut.frameCount / Math.max(0.001, durationMs / 1000));
    const timelineDurationSec = expectedFrames / targetFps;
    const realtimeFactor = round2(timelineDurationSec / Math.max(0.001, durationMs / 1000));

    const entry: BenchmarkHistoryEntry = {
      timestamp: new Date().toISOString(),
      mode: args.mode,
      label: args.label,
      sourceKind,
      sourcePath,
      durationMs,
      durationSec,
      frameCount: probedOut.frameCount,
      avgFps,
      realtimeFactor,
      renderBackend: res.renderBackend,
      videoCodecUsed: res.videoCodecUsed ?? 'unknown',
      hwEncodeUsed: Boolean(res.hwEncodeUsed),
      decodeMethodUsed: resExt.decodeMethodUsed ?? 'unknown',
      hwDecodeUsed: Boolean(resExt.hwDecodeUsed),
      decodePixelFormat: resExt.decodePixelFormat ?? 'rgba',
      encodeInputPixelFormat: resExt.encodeInputPixelFormat ?? 'rgba',
      cpuAvgPct: perfSummary.cpuAvgPct,
      cpuPeakPct: perfSummary.cpuPeakPct,
      gpu3dAvgPct: perfSummary.gpu3dAvgPct,
      gpu3dPeakPct: perfSummary.gpu3dPeakPct,
      gpuVideoDecodeAvgPct: perfSummary.gpuVideoDecodeAvgPct,
      gpuVideoDecodePeakPct: perfSummary.gpuVideoDecodePeakPct,
      gpuVideoEncodeAvgPct: perfSummary.gpuVideoEncodeAvgPct,
      gpuVideoEncodePeakPct: perfSummary.gpuVideoEncodePeakPct,
      gpuVideoCodecAvgPct: perfSummary.gpuVideoCodecAvgPct,
      gpuVideoCodecPeakPct: perfSummary.gpuVideoCodecPeakPct,
      outputBytes: outStat.size,
      avSyncDiffSec,
    };

    console.log('\n--- Benchmark Result ---');
    console.log(JSON.stringify(entry, null, 2));

    const history = await loadBenchmarkHistory();
    let previous: BenchmarkHistoryEntry | undefined;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const cand = history[i]!;
      if (cand.mode === entry.mode && cand.sourceKind === entry.sourceKind) {
        previous = cand;
        break;
      }
    }

    if (previous) {
      const ratio = entry.durationMs / previous.durationMs;
      const deltaPct = round2((ratio - 1) * 100);
      console.log(
        `Comparison vs previous [${previous.label} @ ${previous.timestamp}]: ${previous.durationSec}s -> ${entry.durationSec}s (${deltaPct >= 0 ? '+' : ''}${deltaPct}%)`,
      );
      if (!args.noRegressionFail && entry.durationMs > previous.durationMs * 1.15) {
        throw new Error(
          `Export speed regression detected: current ${entry.durationMs}ms > previous ${previous.durationMs}ms * 1.15 (+${deltaPct}%)`,
        );
      }
    } else {
      console.log(`No previous entry for mode=${entry.mode}, sourceKind=${entry.sourceKind}; recording initial baseline.`);
    }

    history.push(entry);
    await saveBenchmarkHistory(history);
    console.log(`Saved benchmark entry to ${HISTORY_PATH} (total entries: ${history.length})`);
  } finally {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
    if (activeSampler) {
      await activeSampler.stop().catch(() => {});
      activeSampler = null;
    }
    if (activeRunner) {
      activeRunner.dispose();
      activeRunner = null;
    }
    await rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
    await rm(TMP_FRAMES_DIR, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('verify-export-benchmark FAILED:', err);
  process.exit(1);
});
