import path from 'node:path';
import { REPO_ROOT, runStreamingCommand } from './test-helpers';

interface StepResult {
  name: string;
  cmd: string;
  exitCode: number;
  durationSec: number;
}

async function runStep(name: string, bin: string, args: string[], timeoutMs = 600_000): Promise<StepResult> {
  console.log(`\n============================================================`);
  console.log(`RUNNING: ${name} -> ${bin} ${args.join(' ')}`);
  console.log(`============================================================`);
  const t0 = performance.now();
  const res = await runStreamingCommand(bin, args, { cwd: REPO_ROOT, timeoutMs });
  const durationSec = (performance.now() - t0) / 1000;
  console.log(`FINISHED: ${name} (exit=${res.exitCode}, ${durationSec.toFixed(1)}s)`);
  return { name, cmd: `${bin} ${args.join(' ')}`, exitCode: res.exitCode, durationSec };
}

async function main(): Promise<void> {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

  const steps: Array<{ name: string; bin: string; args: string[]; timeoutMs?: number }> = [
    { name: 'typecheck', bin: npmBin, args: ['run', 'typecheck'], timeoutMs: 120_000 },
    { name: 'build', bin: npmBin, args: ['run', 'build'], timeoutMs: 180_000 },
    { name: 'verify-isolation', bin: process.execPath, args: [tsxCli, 'tests/verify-isolation.ts'], timeoutMs: 60_000 },
    { name: 'verify-audio-startup-clock', bin: process.execPath, args: [tsxCli, 'tests/verify-audio-startup-clock.ts'], timeoutMs: 60_000 },
    { name: 'verify-project-playhead-memory', bin: process.execPath, args: [tsxCli, 'tests/verify-project-playhead-memory.ts'], timeoutMs: 60_000 },
    { name: 'verify-trash-delete', bin: process.execPath, args: [tsxCli, 'tests/verify-trash-delete.regression.ts'], timeoutMs: 60_000 },
    { name: 'verify-timeline-zoom-anchor', bin: process.execPath, args: [tsxCli, 'tests/verify-timeline-zoom-anchor.regression.ts'], timeoutMs: 60_000 },
    { name: 'verify-subtitle-list', bin: process.execPath, args: [tsxCli, 'tests/verify-subtitle-list.ts'], timeoutMs: 60_000 },
    { name: 'verify-shard1-backend-regression', bin: process.execPath, args: [tsxCli, 'tests/verify-shard1-backend-regression.ts'], timeoutMs: 120_000 },
    { name: 'verify-shard2-slip', bin: process.execPath, args: [tsxCli, 'tests/verify-shard2-slip.regression.ts'], timeoutMs: 120_000 },
    { name: 'verify-desktop-smoke', bin: process.execPath, args: [tsxCli, 'tests/verify-desktop-smoke.ts'], timeoutMs: 180_000 },
    { name: 'verify-wcag-contrast', bin: process.execPath, args: [tsxCli, 'tests/verify-wcag-contrast.ts'], timeoutMs: 180_000 },
    { name: 'verify-github-updater', bin: process.execPath, args: [tsxCli, 'tests/verify-github-updater.ts'], timeoutMs: 120_000 },
    { name: 'verify-m1-redlines', bin: process.execPath, args: [tsxCli, 'tests/verify-m1-redlines.ts'], timeoutMs: 300_000 },
    { name: 'verify-m2-full-parity', bin: process.execPath, args: [tsxCli, 'tests/verify-m2-full-parity.ts'], timeoutMs: 600_000 },
    { name: 'verify-m3-audio-ai', bin: process.execPath, args: [tsxCli, 'tests/verify-m3-audio-ai.ts'], timeoutMs: 300_000 },
    { name: 'verify-m4-concurrency-qc', bin: process.execPath, args: [tsxCli, 'tests/verify-m4-concurrency-qc.ts'], timeoutMs: 300_000 },
    { name: 'verify-renderer-parity', bin: process.execPath, args: [tsxCli, 'tests/verify-renderer-parity.ts'], timeoutMs: 300_000 },
    { name: 'verify-07x-parity', bin: process.execPath, args: [tsxCli, 'tests/verify-07x-parity.ts'], timeoutMs: 420_000 },
    { name: 'verify-ai-e2e', bin: process.execPath, args: [tsxCli, 'tests/verify-ai-e2e.ts'], timeoutMs: 240_000 },
    { name: 'verify-hw-encode-fallback', bin: process.execPath, args: [tsxCli, 'tests/verify-hw-encode-fallback.regression.ts'], timeoutMs: 120_000 },
    { name: 'verify-session-lock-regression', bin: process.execPath, args: [tsxCli, 'tests/verify-session-lock-regression.ts'], timeoutMs: 180_000 },
    { name: 'verify-gate2-challenger', bin: process.execPath, args: [tsxCli, 'tests/verify-gate2-challenger.regression.ts'], timeoutMs: 180_000 },
    { name: 'verify-sparkcut-feedback-4fixes', bin: process.execPath, args: [tsxCli, 'tests/verify-sparkcut-feedback-4fixes.ts'], timeoutMs: 180_000 },
    { name: 'verify-sparkcut-report-fixes', bin: process.execPath, args: [tsxCli, 'tests/verify-sparkcut-report-fixes.ts'], timeoutMs: 180_000 },
    { name: 'verify-audio-playback-races', bin: process.execPath, args: [tsxCli, 'tests/verify-audio-playback-races.regression.ts'], timeoutMs: 180_000 },
    { name: 'verify-audio-realtime-parity', bin: process.execPath, args: [tsxCli, 'tests/verify-audio-realtime-parity.ts'], timeoutMs: 240_000 },
    { name: 'verify-block1-ui', bin: process.execPath, args: [tsxCli, 'tests/verify-block1-ui.ts'], timeoutMs: 300_000 },
    { name: 'verify-block2-editing', bin: process.execPath, args: [tsxCli, 'tests/verify-block2-editing.ts'], timeoutMs: 300_000 },
    { name: 'verify-block3-media-fonts', bin: process.execPath, args: [tsxCli, 'tests/verify-block3-media-fonts.ts'], timeoutMs: 300_000 },
    { name: 'verify-block4-workflows-export', bin: process.execPath, args: [tsxCli, 'tests/verify-block4-workflows-export.ts'], timeoutMs: 300_000 },
    { name: 'verify-long-ui-multiformat', bin: process.execPath, args: [tsxCli, 'tests/verify-long-ui-multiformat.ts'], timeoutMs: 300_000 },
    { name: 'verify-long-timeline', bin: process.execPath, args: [tsxCli, 'tests/verify-long-timeline.ts'], timeoutMs: 1_800_000 },
    { name: 'verify-long-import-responsiveness', bin: process.execPath, args: [tsxCli, 'tests/verify-long-import-responsiveness.ts'], timeoutMs: 300_000 },
    { name: 'verify-fast-playback', bin: process.execPath, args: [tsxCli, 'tests/verify-fast-playback.regression.ts'], timeoutMs: 300_000 },
    { name: 'verify-video-preview-perf', bin: process.execPath, args: [tsxCli, 'tests/verify-video-preview-perf.ts'], timeoutMs: 240_000 },
    { name: 'verify-export-nv12-pbo-edgecases', bin: process.execPath, args: [tsxCli, 'tests/verify-export-nv12-pbo-edgecases.regression.ts'], timeoutMs: 240_000 },
    { name: 'verify-export-benchmark-short', bin: process.execPath, args: [tsxCli, 'tests/verify-export-benchmark.ts', '--mode', 'short'], timeoutMs: 900_000 },
    { name: 'verify-gpu-partial-cpu-assist', bin: process.execPath, args: [tsxCli, 'tests/verify-gpu-partial-cpu-assist.regression.ts'], timeoutMs: 300_000 },
    { name: 'verify-layer-animation-hold', bin: process.execPath, args: [tsxCli, 'tests/verify-layer-animation-hold.regression.ts'], timeoutMs: 120_000 },
    { name: 'verify-v026-parity-fixes', bin: process.execPath, args: [tsxCli, 'tests/verify-v026-parity-fixes.regression.ts'], timeoutMs: 180_000 },
  ];

  const results: StepResult[] = [];
  for (const s of steps) {
    try {
      const r = await runStep(s.name, s.bin, s.args, s.timeoutMs);
      results.push(r);
      if (r.exitCode !== 0) {
        console.error(`Step "${s.name}" failed with exitCode=${r.exitCode}`);
      }
    } catch (err) {
      console.error(`Step "${s.name}" threw error:`, err);
      results.push({ name: s.name, cmd: `${s.bin} ${s.args.join(' ')}`, exitCode: 1, durationSec: 0 });
    }
  }

  console.log('\n==================== VERIFY-ALL SUMMARY ====================');
  console.log('| Suite | Status | Duration |');
  console.log('| :--- | :--- | ---: |');
  for (const r of results) {
    console.log(`| ${r.name} | ${r.exitCode === 0 ? 'PASS' : `FAIL (${r.exitCode})`} | ${r.durationSec.toFixed(1)}s |`);
  }

  const failed = results.filter((r) => r.exitCode !== 0);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('verify-all FAILED:', err);
  process.exit(1);
});
