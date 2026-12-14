import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_GITHUB_RELEASE_REPO, resolveGithubReleaseRepo } from '../src/core/contracts';
import {
  buildLinuxSwapScript,
  buildMacSwapScript,
  checkForReleaseUpdate,
  downloadVerifiedUpdate,
  parseLatestYml,
  selectAssetFromLatestYml,
  stageAndApplyUpdate,
  verifySha512Stream,
} from '../src/platform/githubUpdater';
import { assert, cleanDir, REPO_ROOT, TEST_DATA_ROOT } from './test-helpers';

function sha512Base64(buf: Buffer): string {
  return createHash('sha512').update(buf).digest('base64');
}

function buildLatestYml(opts: {
  version: string;
  fileName: string;
  sha512: string;
  size: number;
}): string {
  return [
    `version: ${opts.version}`,
    'files:',
    `  - url: ${opts.fileName}`,
    `    sha512: ${opts.sha512}`,
    `    size: ${opts.size}`,
    `path: ${opts.fileName}`,
    `sha512: ${opts.sha512}`,
    "releaseDate: '2026-12-11T12:00:00.000Z'",
    '',
  ].join('\n');
}

async function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address() as AddressInfo;
      const port = addr.port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on('error', reject);
  });
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'github_updater_test'));
  const downloadsDir = await cleanDir(path.join(workDir, 'downloads'));

  const winPayload = Buffer.from('MZ_FAKE_NSIS_INSTALLER_V0.2.0_' + 'A'.repeat(4096), 'utf8');
  const macPayload = Buffer.from('PK_FAKE_MAC_ZIP_V0.2.0_' + 'B'.repeat(4096), 'utf8');
  const linuxPayload = Buffer.from('#!/bin/sh\necho V0.2.0\n' + 'C'.repeat(4096), 'utf8');
  const tamperedPayload = Buffer.from('TAMPERED_MALICIOUS_BINARY_' + 'X'.repeat(4096), 'utf8');

  const winSha = sha512Base64(winPayload);
  const macSha = sha512Base64(macPayload);
  const linuxSha = sha512Base64(linuxPayload);

  const routes = new Map<string, { contentType: string; body: Buffer }>([
    [
      '/latest.yml',
      {
        contentType: 'text/yaml; charset=utf-8',
        body: Buffer.from(
          buildLatestYml({
            version: '0.2.0',
            fileName: 'ZuorenJiandao2-Setup-0.2.0-x64.exe',
            sha512: winSha,
            size: winPayload.length,
          }),
          'utf8',
        ),
      },
    ],
    [
      '/latest-mac.yml',
      {
        contentType: 'text/yaml; charset=utf-8',
        body: Buffer.from(
          buildLatestYml({
            version: '0.2.0',
            fileName: 'ZuorenJiandao 2.0-0.2.0-arm64.zip',
            sha512: macSha,
            size: macPayload.length,
          }),
          'utf8',
        ),
      },
    ],
    [
      '/latest-linux.yml',
      {
        contentType: 'text/yaml; charset=utf-8',
        body: Buffer.from(
          buildLatestYml({
            version: '0.2.0',
            fileName: 'ZuorenJiandao 2.0-0.2.0-x86_64.AppImage',
            sha512: linuxSha,
            size: linuxPayload.length,
          }),
          'utf8',
        ),
      },
    ],
    [
      '/ZuorenJiandao2-Setup-0.2.0-x64.exe',
      { contentType: 'application/octet-stream', body: winPayload },
    ],
    [
      '/ZuorenJiandao%202.0-0.2.0-arm64.zip',
      { contentType: 'application/octet-stream', body: macPayload },
    ],
    [
      '/ZuorenJiandao%202.0-0.2.0-x86_64.AppImage',
      { contentType: 'application/octet-stream', body: linuxPayload },
    ],
    [
      '/tampered.exe',
      { contentType: 'application/octet-stream', body: tamperedPayload },
    ],
  ]);

  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0]!;
    const hit = routes.get(urlPath);
    if (!hit) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': hit.contentType,
      'Content-Length': String(hit.body.length),
    });
    res.end(hit.body);
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    console.log('=== [1/7] Verifying repo override contract & latest*.yml checks ===');
    assert(
      resolveGithubReleaseRepo() === DEFAULT_GITHUB_RELEASE_REPO,
      `Unexpected default repo: ${resolveGithubReleaseRepo()}`,
    );
    assert(
      resolveGithubReleaseRepo('custom-org/custom-repo') === 'custom-org/custom-repo',
      'repoOverride resolution failed',
    );

    const winInfo = await checkForReleaseUpdate({
      currentVersion: '0.1.0',
      platform: 'win32',
      arch: 'x64',
      baseUrl,
    });
    assert(winInfo.hasUpdate && winInfo.latestVersion === '0.2.0' && winInfo.sha512 === winSha, 'win32 update check failed');

    const macInfo = await checkForReleaseUpdate({
      currentVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      baseUrl,
    });
    assert(macInfo.hasUpdate && Boolean(macInfo.fileName?.endsWith('.zip')) && macInfo.sha512 === macSha, 'darwin update check failed');

    const linuxInfo = await checkForReleaseUpdate({
      currentVersion: '0.1.0',
      platform: 'linux',
      arch: 'x64',
      baseUrl,
    });
    assert(linuxInfo.hasUpdate && Boolean(linuxInfo.fileName?.endsWith('.AppImage')) && linuxInfo.sha512 === linuxSha, 'linux update check failed');

    const parsedSelf = parseLatestYml(routes.get('/latest-linux.yml')!.body.toString('utf8'));
    assert(parsedSelf.version === '0.2.0' && parsedSelf.files.length === 1, 'parseLatestYml sanity check failed');
    console.log('PASS [1/7]: Mock GitHub Releases latest.yml / latest-mac.yml / latest-linux.yml verified.');

    console.log('=== [2/7] Verifying valid SHA-512 download ===');
    const progressEvents: number[] = [];
    const dlWin = await downloadVerifiedUpdate({
      updateInfo: winInfo,
      destDir: downloadsDir,
      onProgress: (ev) => progressEvents.push(ev.percent),
    });
    assert(dlWin.ok && dlWin.sha512Verified && existsSync(dlWin.filePath), 'Valid SHA-512 download failed');
    const verifiedDisk = await verifySha512Stream(dlWin.filePath, winSha);
    assert(verifiedDisk.size === winPayload.length && progressEvents.at(-1) === 100, 'Downloaded file integrity/progress mismatch');
    console.log('PASS [2/7]: Valid SHA-512 streaming download verified.');

    console.log('=== [3/7] Verifying tampered binary SHA-512 rejection & cleanup ===');
    const badTargetPath = path.join(downloadsDir, '0.2.0', 'tampered-update.exe');
    let tamperRejected = false;
    try {
      await downloadVerifiedUpdate({
        downloadUrl: `${baseUrl}/tampered.exe`,
        expectedSha512: winSha,
        expectedSize: winPayload.length,
        fileName: 'tampered-update.exe',
        version: '0.2.0',
        destDir: downloadsDir,
      });
    } catch (err) {
      tamperRejected = err instanceof Error && /SHA-512|校验|mismatch|不匹配/i.test(err.message);
    }
    assert(tamperRejected, 'Tampered binary was NOT rejected on SHA-512 mismatch');
    assert(!existsSync(badTargetPath) && !existsSync(`${badTargetPath}.part`), 'Tampered update file was NOT deleted');
    console.log('PASS [3/7]: Tampered binary rejected and deleted cleanly.');

    console.log('=== [4/7] Verifying Windows NSIS staged launch hook ===');
    let launchedArgs: readonly string[] = [];
    let winQuitCalled = false;
    const winApply = await stageAndApplyUpdate({
      platform: 'win32',
      artifactPath: dlWin.filePath,
      expectedSha512: winSha,
      exePath: path.join(workDir, 'install_win', 'ZuorenJiandao2.exe'),
      launchInstaller: async (_installerPath, args) => {
        launchedArgs = args;
      },
      quitApp: () => {
        winQuitCalled = true;
      },
    });
    assert(
      winApply.ok && winApply.applied && winQuitCalled && launchedArgs.includes('/S'),
      `Windows NSIS launch hook failed: ${JSON.stringify({ winApply, launchedArgs, winQuitCalled })}`,
    );
    console.log('PASS [4/7]: Windows NSIS staged launch verified.');

    console.log('=== [5/7] Verifying macOS quarantine removal + .app.bak swap rollback ===');
    const macSwapScript = buildMacSwapScript();
    assert(
      macSwapScript.includes('/usr/bin/xattr -dr com.apple.quarantine') && macSwapScript.includes('BACKUP_APP'),
      'buildMacSwapScript missing xattr quarantine removal or backup rollback',
    );
    const macRoot = await cleanDir(path.join(workDir, 'mac_rollback'));
    const macTargetApp = path.join(macRoot, 'ZuorenJiandao 2.0.app');
    const macStagedApp = path.join(macRoot, 'staged', 'ZuorenJiandao 2.0.app');
    await mkdir(path.join(macTargetApp, 'Contents', 'MacOS'), { recursive: true });
    await writeFile(path.join(macTargetApp, 'Contents', 'MacOS', 'orig-marker.txt'), 'MAC_ORIG_V0.1.0', 'utf8');
    await mkdir(path.join(macStagedApp, 'Contents', 'MacOS'), { recursive: true });
    await writeFile(path.join(macStagedApp, 'Contents', 'MacOS', 'new-marker.txt'), 'MAC_NEW_V0.2.0', 'utf8');

    const quarantineCalls: string[] = [];
    let macRollbackErr: (Error & { rolledBack?: boolean }) | null = null;
    try {
      await stageAndApplyUpdate({
        platform: 'darwin',
        artifactPath: macStagedApp,
        targetAppPath: macTargetApp,
        stagedAppPath: macStagedApp,
        canWriteDir: () => true,
        stripMacQuarantine: async (p) => {
          quarantineCalls.push(p);
        },
        swapTarget: async () => {
          throw new Error('Simulated macOS copy failure (ENOSPC)');
        },
      });
    } catch (err) {
      macRollbackErr = err as Error & { rolledBack?: boolean };
    }
    assert(macRollbackErr !== null && macRollbackErr.rolledBack === true, `macOS rollback flag missing: ${macRollbackErr}`);
    assert(quarantineCalls.includes(macStagedApp), 'macOS stripMacQuarantine was not invoked');
    const restoredMacContent = await readFile(path.join(macTargetApp, 'Contents', 'MacOS', 'orig-marker.txt'), 'utf8');
    assert(restoredMacContent === 'MAC_ORIG_V0.1.0', 'Original .app contents corrupted after rollback');
    assert(!existsSync(`${macTargetApp}.bak`), 'macOS .app.bak leftover remained after rollback');
    console.log('PASS [5/7]: macOS xattr quarantine hook & .app.bak -> .app 100% rollback verified.');

    console.log('=== [6/7] Verifying Linux AppImage swap failure rollback ===');
    const linuxSwapScript = buildLinuxSwapScript();
    assert(
      linuxSwapScript.includes('chmod 0755') && linuxSwapScript.includes('BACKUP_APP'),
      'buildLinuxSwapScript missing chmod 0755 or backup rollback',
    );
    const linuxRoot = await cleanDir(path.join(workDir, 'linux_rollback'));
    const targetAppImage = path.join(linuxRoot, 'ZuorenJiandao2.AppImage');
    const stagedAppImage = path.join(linuxRoot, 'ZuorenJiandao2-0.2.0.AppImage');
    await writeFile(targetAppImage, 'ORIG_APPIMAGE_V0.1.0', 'utf8');
    await writeFile(stagedAppImage, linuxPayload);

    let linuxRollbackErr: (Error & { rolledBack?: boolean }) | null = null;
    try {
      await stageAndApplyUpdate({
        platform: 'linux',
        artifactPath: stagedAppImage,
        expectedSha512: linuxSha,
        targetAppImagePath: targetAppImage,
        canWriteDir: () => true,
        validateInstalled: async () => {
          throw new Error('Simulated Linux AppImage exec smoke failure');
        },
      });
    } catch (err) {
      linuxRollbackErr = err as Error & { rolledBack?: boolean };
    }
    assert(linuxRollbackErr !== null && linuxRollbackErr.rolledBack === true, `Linux rollback flag missing: ${linuxRollbackErr}`);
    const restoredLinuxBytes = await readFile(targetAppImage, 'utf8');
    assert(restoredLinuxBytes === 'ORIG_APPIMAGE_V0.1.0', `Linux AppImage not restored: ${restoredLinuxBytes}`);
    assert(!existsSync(`${targetAppImage}.bak`), 'Linux .AppImage.bak leftover remained after rollback');
    console.log('PASS [6/7]: Linux .AppImage.bak -> .AppImage 100% rollback verified.');

    console.log('=== [7/7] Verifying offline error handling & packaging config (read-only) ===');
    const closedPort = await getUnusedPort();
    let offlineHandled = false;
    try {
      await checkForReleaseUpdate({
        currentVersion: '0.1.0',
        platform: 'win32',
        arch: 'x64',
        baseUrl: `http://127.0.0.1:${closedPort}`,
        timeoutMs: 2500,
      });
    } catch (err) {
      offlineHandled = err instanceof Error && err.message.trim().length > 0;
    }
    assert(offlineHandled, 'Offline connection failure was not handled cleanly');

    const ebConfigUrl = pathToFileURL(path.join(REPO_ROOT, 'electron-builder.config.mjs')).href;
    const ebConfigMod = ((await import(ebConfigUrl)) as {
      default: {
        win?: { target?: string[] };
        mac?: { target?: string[] };
        linux?: { target?: string[]; category?: string };
      };
    }).default;
    assert(ebConfigMod.win?.target?.includes('nsis'), 'electron-builder win.target missing nsis');
    assert(ebConfigMod.mac?.target?.includes('dmg'), 'electron-builder mac.target missing dmg');
    assert(ebConfigMod.mac?.target?.includes('zip'), 'electron-builder mac.target missing zip');
    assert(
      ebConfigMod.linux?.target?.includes('AppImage') && ebConfigMod.linux?.target?.includes('deb'),
      `electron-builder linux.target invalid: ${JSON.stringify(ebConfigMod.linux)}`,
    );

    const multiArchMacYml = [
      'version: 0.2.1',
      'files:',
      '  - url: SparkCut-0.2.1-x64.zip',
      `    sha512: ${sha512Base64(Buffer.from('mac-x64-zip'))}`,
      '    size: 1234',
      '  - url: SparkCut-0.2.1-arm64.zip',
      `    sha512: ${sha512Base64(Buffer.from('mac-arm64-zip'))}`,
      '    size: 2345',
      'path: SparkCut-0.2.1-x64.zip',
      `sha512: ${sha512Base64(Buffer.from('mac-x64-zip'))}`,
      "releaseDate: '2026-12-14T12:00:00.000Z'",
      '',
    ].join('\n');
    const parsedMultiMac = parseLatestYml(multiArchMacYml);
    assert(
      selectAssetFromLatestYml(parsedMultiMac, 'darwin', 'arm64').fileName === 'SparkCut-0.2.1-arm64.zip',
      'darwin arm64 should select arm64 zip from multi-arch latest-mac.yml',
    );
    assert(
      selectAssetFromLatestYml(parsedMultiMac, 'darwin', 'x64').fileName === 'SparkCut-0.2.1-x64.zip',
      'darwin x64 should select x64 zip from multi-arch latest-mac.yml',
    );

    const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert(
      typeof pkg.scripts?.['desktop:dist:linux'] === 'string' &&
        pkg.scripts['desktop:dist:linux'].includes('--linux'),
      'package.json missing desktop:dist:linux script',
    );
    console.log('PASS [7/7]: Offline handling & win/mac/linux packaging config verified (0 build commands run).');
    console.log('PASS: ALL GitHub updater, SHA-512, rollback, offline, and config checks passed.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('verify-github-updater FAILED:', err);
  process.exit(1);
});
