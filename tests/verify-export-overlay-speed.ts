// Overlay-feature export speed probe.
// Exports 600 frames of the real benchmark source with 5 overlay groups and records
// fps / CPU / GPU usage per group so "added feature => slow CPU path" regressions are visible.
//
// Usage: npx tsx tests/verify-export-overlay-speed.ts --label before
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EXPLAINER_TEMPLATE_CATALOG, FX_CATALOG } from '../src/core/catalogs';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { probeMedia } from '../src/media/ffprobe';
import { HeadlessExportRunner } from '../src/server/HeadlessExportRunner';
import { assert, cleanDir, ensureDir, getFfmpegBins, TEST_DATA_ROOT } from './test-helpers';

type GroupId = 'a-video-only' | 'b-animated-text' | 'c-explainers' | 'd-word-captions' | 'e-mosaic-fx-lut';

const ROOT = path.join(TEST_DATA_ROOT, 'overlay-speed');
const DATA_DIR = path.join(ROOT, 'data');
const OUT_DIR = path.join(ROOT, 'out');
const HISTORY_PATH = path.join(ROOT, 'overlay-speed-history.json');
const REAL_SOURCE_PATH = 'C:\\Users\\User\\Videos\\斯大林为什么要推进农业集体化v2.mp4';
const FRAMES = 600;
const FPS = 30;
const W = 1920;
const H = 1080;

interface PerfSample {
  cpuPct: number;
  gpu3dPct: number;
  gpuVideoCodecPct: number;
}

interface PerfSummary {
  sampleCount: number;
  cpuAvgPct: number;
  cpuPeakPct: number;
  gpu3dAvgPct: number;
  gpu3dPeakPct: number;
  gpuVideoCodecAvgPct: number;
}

interface GroupResult {
  timestamp: string;
  label: string;
  group: GroupId;
  frames: number;
  durationMs: number;
  fps: number;
  ratioVsVideoOnly: number | null;
  cpuAvgPct: number;
  cpuPeakPct: number;
  gpu3dAvgPct: number;
  gpu3dPeakPct: number;
  gpuVideoCodecAvgPct: number;
  renderBackend: string;
  fallbackReason: string | null;
  videoCodecUsed: string;
  encodeInputPixelFormat: string;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseLabel(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === '--label' && argv[i + 1]) return argv[i + 1]!;
    if (a.startsWith('--label=')) return a.slice('--label='.length) || 'run';
  }
  return 'run';
}

function startWindowsPerfSampler(): { stop: () => Promise<PerfSummary> } {
  const empty: PerfSummary = {
    sampleCount: 0,
    cpuAvgPct: 0,
    cpuPeakPct: 0,
    gpu3dAvgPct: 0,
    gpu3dPeakPct: 0,
    gpuVideoCodecAvgPct: 0,
  };
  if (process.platform !== 'win32') return { stop: async () => empty };

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  try {
    $res = Get-Counter -Counter @('\\Processor(_Total)\\% Processor Time','\\GPU Engine(*)\\Utilization Percentage') -ErrorAction SilentlyContinue
    if ($res -and $res.CounterSamples) {
      $cpu = 0.0; $g3d = 0.0; $gCodec = 0.0
      foreach ($s in $res.CounterSamples) {
        $p = $s.Path.ToLowerInvariant()
        $v = [double]$s.CookedValue
        if ([double]::IsNaN($v) -or [double]::IsInfinity($v)) { continue }
        if ($p -like '*\\processor(_total)\\% processor time') { $cpu = $v }
        elseif ($p -match 'engtype_high priority 3d|engtype_3d') { $g3d += $v }
        elseif ($p -match 'engtype_video codec|engtype_video decode|engtype_video encode') { $gCodec += $v }
      }
      $obj = [ordered]@{
        cpuPct = [Math]::Min(100.0, [Math]::Max(0.0, $cpu))
        gpu3dPct = [Math]::Min(100.0, [Math]::Max(0.0, $g3d))
        gpuVideoCodecPct = [Math]::Min(100.0, [Math]::Max(0.0, $gCodec))
      }
      Write-Output ($obj | ConvertTo-Json -Compress)
    } else { Start-Sleep -Milliseconds 500 }
  } catch { Start-Sleep -Milliseconds 250 }
}
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const samples: PerfSample[] = [];
  let lineBuf = '';
  let stopped = false;
  const child: ChildProcess = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    lineBuf += chunk.toString('utf8');
    let nl = lineBuf.indexOf('\n');
    while (nl !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (line.startsWith('{')) {
        try {
          const p = JSON.parse(line) as Partial<PerfSample>;
          samples.push({
            cpuPct: Number(p.cpuPct) || 0,
            gpu3dPct: Number(p.gpu3dPct) || 0,
            gpuVideoCodecPct: Number(p.gpuVideoCodecPct) || 0,
          });
        } catch {
          // ignore malformed line
        }
      }
      nl = lineBuf.indexOf('\n');
    }
  });
  child.stderr?.on('data', () => {});

  return {
    stop: async () => {
      if (!stopped) {
        stopped = true;
        const pid = child.pid;
        if (child.exitCode === null && !child.killed && pid) {
          await new Promise<void>((resolve) => {
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
          });
        }
      }
      if (samples.length === 0) return empty;
      const avg = (pick: (s: PerfSample) => number) =>
        round2(samples.reduce((acc, s) => acc + pick(s), 0) / samples.length);
      const peak = (pick: (s: PerfSample) => number) =>
        round2(samples.reduce((acc, s) => Math.max(acc, pick(s)), 0));
      return {
        sampleCount: samples.length,
        cpuAvgPct: avg((s) => s.cpuPct),
        cpuPeakPct: peak((s) => s.cpuPct),
        gpu3dAvgPct: avg((s) => s.gpu3dPct),
        gpu3dPeakPct: peak((s) => s.gpu3dPct),
        gpuVideoCodecAvgPct: avg((s) => s.gpuVideoCodecPct),
      };
    },
  };
}

function fxOverrides(assetId: string): Record<string, number> {
  const cat = FX_CATALOG[assetId];
  const out: Record<string, number> = {};
  for (const p of cat?.props ?? []) {
    if (typeof p.default === 'number') out[p.key] = p.default;
  }
  return out;
}

function buildDoc(group: GroupId, sourcePath: string, sourceFrames: number, hasAudio: boolean) {
  const doc = createEmptyProjectDoc({ id: `overlay-speed-${group}`, name: `Overlay Speed ${group}`, fps: FPS, width: W, height: H });
  doc.media['src-vid'] = {
    id: 'src-vid',
    name: path.basename(sourcePath),
    kind: 'video',
    src: sourcePath,
    durationInFrames: sourceFrames,
    fps: FPS,
    width: W,
    height: H,
    hasAudio,
  };

  const tl = createDefaultTimelineDoc({ id: 'main', name: 'Overlay Speed Main', fps: FPS, width: W, height: H });
  tl.trackOrder = ['C1', 'V3', 'V2', 'V1', 'A1'];
  tl.tracks = {
    C1: { kind: 'caption', name: 'C1', captions: { enabled: false, template: 'bili', pacing: 'phrase', words: [] } },
    V3: { kind: 'video', name: 'V3' },
    V2: { kind: 'video', name: 'V2' },
    V1: { kind: 'video', name: 'V1' },
    A1: { kind: 'audio', name: 'A1', role: 'anchor' },
  } as typeof tl.tracks;
  tl.itemOrderByTrack = { C1: [], V3: [], V2: [], V1: [], A1: [] };

  const v1: Record<string, unknown> = {
    id: 'v1-main',
    track: 'V1',
    startFrame: 0,
    durationInFrames: FRAMES,
    srcInFrame: 0,
    sourceDurationInFrames: sourceFrames,
    name: 'Source V1',
    kind: 'video',
    sourceAssetId: 'src-vid',
    src: sourcePath,
    width: W,
    height: H,
  };

  if (group === 'e-mosaic-fx-lut') {
    const fxIds = ['builtin:fx-local-gaussian-blur', 'builtin:fx-magnify', 'builtin:fx-tilt-shift', 'builtin:look-fuji-chrome'];
    v1.effects = fxIds.map((assetId, i) => ({ id: `eff-${i}`, assetId, overrides: fxOverrides(assetId) }));
    tl.items['mosaic-1'] = {
      id: 'mosaic-1',
      track: 'V2',
      startFrame: 0,
      durationInFrames: FRAMES,
      name: 'Mosaic',
      kind: 'mosaic',
      mosaic: {
        shape: 'rectangle',
        centerX: 0.5,
        centerY: 0.4,
        width: 0.3,
        height: 0.25,
        strength: 40,
        feather: 12,
        opacity: 1,
      },
    } as unknown as (typeof tl.items)[string];
    tl.itemOrderByTrack.V2!.push('mosaic-1');
  }

  tl.items['v1-main'] = v1 as unknown as (typeof tl.items)[string];
  tl.itemOrderByTrack.V1 = ['v1-main'];

  if (group === 'b-animated-text') {
    const entrances = ['typewriter', 'slide-up', 'scale', 'fade'] as const;
    let n = 0;
    for (const track of ['V2', 'V3'] as const) {
      for (let start = 0; start < FRAMES; start += 60) {
        const id = `txt-${track}-${start}`;
        tl.items[id] = {
          id,
          track,
          startFrame: start,
          durationInFrames: 60,
          name: id,
          kind: 'text',
          transform: track === 'V2' ? { y: -260 } : { y: 260 },
          props: {
            text: track === 'V2' ? '动态标题文字测试' : '第二行动态说明文字',
            fontSize: 72,
            color: '#f4ecda',
            entrance: entrances[n % entrances.length],
            exit: 'fade',
            entranceFrames: 24,
            exitFrames: 18,
          },
        } as unknown as (typeof tl.items)[string];
        tl.itemOrderByTrack[track]!.push(id);
        n += 1;
      }
    }
  }

  if (group === 'c-explainers') {
    const pick = (id: string) => EXPLAINER_TEMPLATE_CATALOG.find((k) => k.id === id);
    const bar = pick('zuoren-explainer-bar-chart');
    const table = pick('zuoren-explainer-table');
    assert(bar && table, 'bar-chart / table explainer templates missing from catalog');
    for (const [track, kit] of [['V2', bar], ['V3', table]] as const) {
      const id = `exp-${track}`;
      tl.items[id] = {
        id,
        track,
        startFrame: 0,
        durationInFrames: FRAMES,
        name: kit.id,
        kind: 'motion-graphic',
        templateId: kit.id,
        width: W,
        height: H,
        transform: { scale: 0.48, x: track === 'V2' ? -470 : 470 },
        props: { ...kit.defaultProps, themePreset: 'crimson-archive', visualStyle: 'classic' },
      } as unknown as (typeof tl.items)[string];
      tl.itemOrderByTrack[track]!.push(id);
    }
  }

  if (group === 'd-word-captions') {
    const words: Array<{ id: string; text: string; start: number; end: number }> = [];
    const vocab = ['这是', '逐词', '跳动', '字幕', '导出', '速度', '测试', '画面'];
    for (let i = 0, t = 0; t < (FRAMES / FPS) * 1000; i += 1, t += 320) {
      words.push({ id: `w${i}`, text: vocab[i % vocab.length]!, start: t, end: t + 300 });
    }
    const captions = {
      enabled: true,
      template: 'bili' as const,
      pacing: 'phrase' as const,
      motionPreset: 'word-pop' as const,
      words,
    };
    tl.tracks.C1 = { kind: 'caption', name: 'C1', captions } as (typeof tl.tracks)['C1'];
    tl.captions = structuredClone(captions);
  }

  doc.timelines.main = tl;
  return doc;
}

async function loadHistory(): Promise<GroupResult[]> {
  if (!existsSync(HISTORY_PATH)) return [];
  const parsed = JSON.parse(await readFile(HISTORY_PATH, 'utf8')) as unknown;
  return Array.isArray(parsed) ? (parsed as GroupResult[]) : [];
}

async function saveHistory(entries: readonly GroupResult[]): Promise<void> {
  await ensureDir(ROOT);
  const tmp = `${HISTORY_PATH}.tmp.${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  await rename(tmp, HISTORY_PATH);
}

async function main(): Promise<void> {
  const label = parseLabel(process.argv.slice(2));
  assert(existsSync(REAL_SOURCE_PATH), `Benchmark source missing: ${REAL_SOURCE_PATH}`);
  await ensureDir(ROOT);
  await cleanDir(OUT_DIR);

  const { ffprobe } = await getFfmpegBins();
  const probed = await probeMedia(REAL_SOURCE_PATH, FPS, ffprobe);
  assert(probed.kind === 'video' && probed.durationInFrames >= FRAMES, 'Source must be a video with >= 600 frames');

  const groups: GroupId[] = ['a-video-only', 'b-animated-text', 'c-explainers', 'd-word-captions', 'e-mosaic-fx-lut'];
  const results: GroupResult[] = [];
  let baseFps: number | null = null;

  for (const group of groups) {
    await cleanDir(DATA_DIR);
    const doc = buildDoc(group, REAL_SOURCE_PATH, probed.durationInFrames, probed.hasAudio);
    const outputPath = path.join(OUT_DIR, `${group}.mp4`);
    const runner = new HeadlessExportRunner(DATA_DIR);
    const sampler = startWindowsPerfSampler();
    const t0 = performance.now();
    let res: Awaited<ReturnType<HeadlessExportRunner['prepareAndRunExport']>>;
    let perf: PerfSummary;
    try {
      res = await runner.prepareAndRunExport({
        projectId: doc.id,
        projectDoc: doc,
        timelineId: 'main',
        format: 'video',
        codec: 'h264',
        hw: 'auto',
        startFrame: 0,
        endFrameExclusive: FRAMES,
        outputPath,
        includeAudio: true,
        timeoutMs: 900_000,
      });
    } finally {
      perf = await sampler.stop();
      runner.dispose();
    }
    const wallMs = Math.round(performance.now() - t0);
    assert(res.ok === true, `[${group}] export failed: ${res.error ?? 'unknown'}`);
    const durationMs = res.durationMs > 0 ? res.durationMs : wallMs;
    const fps = round2(FRAMES / Math.max(0.001, durationMs / 1000));
    if (group === 'a-video-only') baseFps = fps;
    const resExt = res as unknown as { fallbackReason?: string; encodeInputPixelFormat?: string };
    const entry: GroupResult = {
      timestamp: new Date().toISOString(),
      label,
      group,
      frames: FRAMES,
      durationMs,
      fps,
      ratioVsVideoOnly: baseFps ? round2(fps / baseFps) : null,
      cpuAvgPct: perf.cpuAvgPct,
      cpuPeakPct: perf.cpuPeakPct,
      gpu3dAvgPct: perf.gpu3dAvgPct,
      gpu3dPeakPct: perf.gpu3dPeakPct,
      gpuVideoCodecAvgPct: perf.gpuVideoCodecAvgPct,
      renderBackend: res.renderBackend ?? 'unknown',
      fallbackReason: resExt.fallbackReason ?? null,
      videoCodecUsed: res.videoCodecUsed ?? 'unknown',
      encodeInputPixelFormat: resExt.encodeInputPixelFormat ?? 'unknown',
    };
    results.push(entry);
    console.log(
      `[${label}] ${group}: ${fps} fps (${entry.ratioVsVideoOnly ?? '-'}x of video-only), CPU ${perf.cpuAvgPct}%, GPU3D ${perf.gpu3dAvgPct}%, backend=${entry.renderBackend}, enc=${entry.videoCodecUsed}/${entry.encodeInputPixelFormat}${entry.fallbackReason ? `, reason=${entry.fallbackReason}` : ''}`,
    );
    await rm(outputPath, { force: true }).catch(() => {});
  }

  const history = await loadHistory();
  history.push(...results);
  await saveHistory(history);
  await rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
  console.log('\n--- Overlay speed summary ---');
  console.table(
    results.map((r) => ({
      group: r.group,
      fps: r.fps,
      ratio: r.ratioVsVideoOnly,
      cpu: r.cpuAvgPct,
      gpu3d: r.gpu3dAvgPct,
      backend: r.renderBackend,
      encIn: r.encodeInputPixelFormat,
    })),
  );
  console.log(`Saved ${results.length} entries to ${HISTORY_PATH}`);
}

main().catch((err) => {
  console.error('verify-export-overlay-speed FAILED:', err);
  process.exit(1);
});
