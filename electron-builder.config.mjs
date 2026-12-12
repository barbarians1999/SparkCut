const target = process.env.ZRJD_EB_TARGET ?? `${process.platform}-${process.arch}`;
const isWindowsTarget = target.startsWith('win32-');
const hasMacSigningCertificate = Boolean(process.env.CSC_LINK || process.env.CSC_NAME);

export default {
  appId: 'org.zuoren.jiandao2',
  productName: isWindowsTarget ? '左人剪刀 2.0' : 'ZuorenJiandao 2.0',
  artifactName: isWindowsTarget
    ? 'ZuorenJiandao2-Setup-${version}-${arch}.${ext}'
    : '${productName}-${version}-${arch}.${ext}',
  directories: {
    output: process.env.ZRJD_EB_OUTPUT?.trim() || 'release',
  },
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
    executableName: 'ZuorenJiandao2',
    icon: 'assets/branding/zuoren-jiandao-icon.ico',
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    installerIcon: 'assets/branding/zuoren-jiandao-icon.ico',
    uninstallerIcon: 'assets/branding/zuoren-jiandao-icon.ico',
    installerHeaderIcon: 'assets/branding/zuoren-jiandao-icon.ico',
  },
  mac: {
    target: ['dmg', 'dir'],
    category: 'public.app-category.video',
    icon: 'assets/branding/zuoren-jiandao-icon.icns',
    hardenedRuntime: hasMacSigningCertificate,
    ...(hasMacSigningCertificate ? {} : { identity: '-' }),
  },
  linux: {
    target: ['AppImage', 'deb', 'dir'],
    icon: 'public/zuoren-jiandao-icon.png',
    category: 'AudioVideo',
  },
};
