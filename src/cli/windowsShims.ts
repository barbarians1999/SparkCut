export interface WindowsCliShims {
  readonly cmdBody: string;
  readonly ps1Body: string;
}

/**
 * Build Windows CLI shims for `scut`:
 * - `scut.cmd` avoids parenthesized `if (...) ( ... %* )` blocks, which break in cmd.exe
 *   when arguments contain parentheses (e.g. "沉默大多数（不看社区）") or quotes.
 * - `scut.ps1` runs natively in PowerShell (which prefers `.ps1` over `.cmd` via PATHEXT/command
 *   precedence) and passes `@args` directly to node/Electron without cmd.exe re-parsing.
 */
export function buildWindowsCliShims(cliEntry: string, electronExecPath: string): WindowsCliShims {
  const escapedCliPs = cliEntry.replace(/'/g, "''");
  const escapedExecPs = electronExecPath.replace(/'/g, "''");

  const cmdBody = [
    '@echo off',
    'setlocal',
    'where node >nul 2>nul',
    'if %errorlevel%==0 goto :run_node',
    'set ELECTRON_RUN_AS_NODE=1',
    `"${electronExecPath}" "${cliEntry}" %*`,
    'exit /b %errorlevel%',
    ':run_node',
    `node "${cliEntry}" %*`,
    'exit /b %errorlevel%',
    '',
  ].join('\r\n');

  const ps1Body =
    '\uFEFF' +
    [
      `$cliEntry = '${escapedCliPs}'`,
      `$electronExe = '${escapedExecPs}'`,
      '$nodeCmd = Get-Command node -ErrorAction SilentlyContinue',
      'if ($nodeCmd) {',
      '  & $nodeCmd.Source $cliEntry @args',
      '  exit $LASTEXITCODE',
      '}',
      "$env:ELECTRON_RUN_AS_NODE = '1'",
      '& $electronExe $cliEntry @args',
      'exit $LASTEXITCODE',
      '',
    ].join('\r\n');

  return { cmdBody, ps1Body };
}
