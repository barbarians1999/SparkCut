import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { assert, EDIT_BASELINE_ROOT, REPO_ROOT, runProcess } from './test-helpers';

const TEXT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.json',
  '.css',
  '.html',
  '.frag',
  '.vert',
  '.glsl',
  '.md',
  '.yml',
  '.yaml',
]);

async function collectFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  if (!existsSync(root)) return out;
  const entries = await readdir(root, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name.startsWith('dist')) continue;
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await collectFiles(full)));
    } else if (ent.isFile() && TEXT_EXTS.has(path.extname(ent.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

async function main(): Promise<void> {
  console.log('=== [1/3] Checking 0.7.x EDIT baseline git status (read-only guard) ===');
  const gitRes = await runProcess('git', ['-C', EDIT_BASELINE_ROOT, 'status', '--porcelain']);
  assert(gitRes.exitCode === 0, `git status failed on EDIT: ${gitRes.stderr}`);

  const normalizeLines = (raw: string) =>
    raw
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);

  const actualLines = normalizeLines(gitRes.stdout);
  assert(
    actualLines.length === 0,
    `Unexpected uncommitted changes in read-only EDIT baseline repo (${actualLines.length}):\n${actualLines.join('\n')}`,
  );

  const grepRes = await runProcess('git', [
    '-C',
    EDIT_BASELINE_ROOT,
    'grep',
    '-I',
    '-E',
    'zuoren_jiandao_2|\\.zrjd2|HeadlessExportJob',
  ]);
  assert(
    grepRes.exitCode === 1 && normalizeLines(grepRes.stdout).length === 0,
    `External EDIT repo unexpectedly references 2.0 symbols:\n${grepRes.stdout}`,
  );

  console.log(
    'PASS: Read-only 0.7.x EDIT baseline repo is completely clean (0 uncommitted entries, 0 references to 2.0 symbols).',
  );

  console.log('=== [2/3] Scanning 2.0 repo for forbidden drive letter hardcoding ===');
  const forbiddenDriveRe = new RegExp('(?:^|[^A-Za-z0-9_])' + String.fromCharCode(68) + ':[\\\\/]', 'i');
  const targetsToScan = [
    ...(await collectFiles(path.join(REPO_ROOT, 'src'))),
    ...(await collectFiles(path.join(REPO_ROOT, 'electron'))),
    ...(await collectFiles(path.join(REPO_ROOT, 'tests'))),
    path.join(REPO_ROOT, 'package.json'),
    path.join(REPO_ROOT, 'vite.config.ts'),
    path.join(REPO_ROOT, 'electron-builder.config.mjs'),
  ];

  const driveHits: string[] = [];
  for (const file of targetsToScan) {
    if (!existsSync(file)) continue;
    const text = await readFile(file, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (forbiddenDriveRe.test(lines[i]!)) {
        driveHits.push(`${path.relative(REPO_ROOT, file)}:${i + 1}: ${lines[i]!.trim()}`);
      }
    }
  }
  assert(
    driveHits.length === 0,
    `Forbidden drive references found (${driveHits.length}):\n${driveHits.join('\n')}`,
  );
  console.log(`PASS: Zero forbidden drive references across ${targetsToScan.length} files.`);

  console.log('=== [3/3] Scanning src/ and electron/ for zero export feature-whitelist logic ===');
  const whitelistPatterns = [
    'canFastExport',
    'overlay-hybrid',
    'export-route-plan',
    'compatReasons',
    'planOverlayHybridExport',
    'inspectOverlayHybridExport',
    'direct-cut',
  ];
  const whitelistRe = new RegExp(whitelistPatterns.join('|'));
  const prodFiles = [
    ...(await collectFiles(path.join(REPO_ROOT, 'src'))),
    ...(await collectFiles(path.join(REPO_ROOT, 'electron'))),
  ];

  const whitelistHits: string[] = [];
  for (const file of prodFiles) {
    const text = await readFile(file, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (whitelistRe.test(lines[i]!)) {
        whitelistHits.push(`${path.relative(REPO_ROOT, file)}:${i + 1}: ${lines[i]!.trim()}`);
      }
    }
  }
  assert(
    whitelistHits.length === 0,
    `Export whitelist symbols found in product code:\n${whitelistHits.join('\n')}`,
  );
  console.log(`PASS: Zero export feature-whitelist symbols across ${prodFiles.length} product files.`);
}

main().catch((err) => {
  console.error('verify-isolation FAILED:', err);
  process.exit(1);
});
