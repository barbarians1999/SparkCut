const target = process.env.ZRJD_EB_TARGET ?? `${process.platform}-${process.arch}`;
const isWindowsTarget = target.startsWith('win32-');
const hasMacSigningCertificate = Boolean(process.env.CSC_LINK || process.env.CSC_NAME);

export default {
  appId: 'org.sparkcut.app',
  productName: isWindowsTarget ? '星火剪' : 'SparkCut',
  artifactName: isWindowsTarget
    ? 'SparkCut-Setup-${version}-${arch}.${ext}'
    : '${productName}-${version}-${arch}.${ext}',
  directories: {
    output: process.env.ZRJD_EB_OUTPUT?.trim() || 'release',
  },
  publish: [
    {
      provider: 'github',
      owner: 'barbarians1999',
      repo: 'SparkCut',
    },
  ],
  compression: 'maximum',
  asar: true,
  npmRebuild: false,
  files: [
    'dist/**',
    'dist-electron/**',
    'dist-cli/**',
    'package.json',
    '!node_modules/**/*.map',
    '!node_modules/**/*.d.ts',
    '!node_modules/**/*.d.mts',
    '!node_modules/**/*.d.cts',
  ],
  extraResources: [
    { from: 'assets', to: 'assets' },
    { from: 'public', to: 'public' },
    { from: 'dist-cli', to: 'cli' },
  ],
  win: {
    target: ['nsis'],
    executableName: 'SparkCut',
    icon: 'assets/branding/sparkcut-icon.ico',
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    installerIcon: 'assets/branding/sparkcut-icon.ico',
    uninstallerIcon: 'assets/branding/sparkcut-icon.ico',
    installerHeaderIcon: 'assets/branding/sparkcut-icon.ico',
  },
  mac: {
    target: ['dmg', 'zip'],
    category: 'public.app-category.video',
    icon: 'assets/branding/sparkcut-icon.icns',
    hardenedRuntime: hasMacSigningCertificate,
    ...(hasMacSigningCertificate ? {} : { identity: '-' }),
  },
  linux: {
    target: ['AppImage', 'deb', 'dir'],
    icon: 'public/sparkcut-icon.png',
    category: 'AudioVideo',
    maintainer: 'SparkCut <barbarians1999@users.noreply.github.com>',
  },
};
