param(
  [switch]$PrepareOnly
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$runtimeRoot = Join-Path $repoRoot '.cache\desktop-runtime'
$stampFile = Join-Path $runtimeRoot '.build-stamp'
$buildLog = Join-Path $runtimeRoot 'last-build.log'
$runtimeMain = Join-Path $runtimeRoot 'dist-electron\main.mjs'
$electronExe = Join-Path $repoRoot 'node_modules\electron\dist\electron.exe'

function Show-Notice([string]$text, [string]$title, [bool]$isError = $false) {
  if ($PrepareOnly) {
    Write-Output "$title`: $text"
    return
  }
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $icon = if ($isError) {
      [System.Windows.Forms.MessageBoxIcon]::Error
    } else {
      [System.Windows.Forms.MessageBoxIcon]::Warning
    }
    [System.Windows.Forms.MessageBox]::Show(
      $text,
      $title,
      [System.Windows.Forms.MessageBoxButtons]::OK,
      $icon
    ) | Out-Null
  } catch {
    Write-Output "$title`: $text"
  }
}

function Test-HasReparsePoint([string]$dirPath) {
  if (-not (Test-Path -LiteralPath $dirPath)) { return $false }
  $rootItem = Get-Item -LiteralPath $dirPath -Force
  if ($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return $true }
  $found = Get-ChildItem -LiteralPath $dirPath -Recurse -Force -Attributes ReparsePoint -ErrorAction SilentlyContinue | Select-Object -First 1
  return [bool]$found
}

function Sync-BuildDir([string]$src, [string]$dst) {
  if (-not (Test-Path -LiteralPath $src)) { return }
  if (Test-HasReparsePoint $src) {
    throw "Refusing to mirror directory containing ReparsePoint: $src"
  }
  if (Test-HasReparsePoint $dst) {
    throw "Refusing to mirror into directory containing ReparsePoint: $dst"
  }
  New-Item -ItemType Directory -Force -Path $dst | Out-Null
  & robocopy $src $dst /MIR /XJ /SL /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) {
    throw "robocopy failed ($LASTEXITCODE): $src -> $dst"
  }
}

function Get-LatestSourceUtc([string]$root) {
  $latest = [DateTime]::MinValue
  foreach ($rel in @('index.html', 'package.json', 'vite.config.ts')) {
    $p = Join-Path $root $rel
    if (Test-Path -LiteralPath $p) {
      $t = (Get-Item -LiteralPath $p).LastWriteTimeUtc
      if ($t -gt $latest) { $latest = $t }
    }
  }
  foreach ($dir in @('src', 'electron')) {
    $dp = Join-Path $root $dir
    if (Test-Path -LiteralPath $dp) {
      $f = Get-ChildItem -LiteralPath $dp -Recurse -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
      if ($f -and $f.LastWriteTimeUtc -gt $latest) {
        $latest = $f.LastWriteTimeUtc
      }
    }
  }
  return $latest
}

function Start-SparkCutSnapshot() {
  if (-not (Test-Path -LiteralPath $electronExe)) {
    Show-Notice "未找到 Electron 运行环境（node_modules\electron），请先在项目目录执行 npm install。" "星火剪直启失败" $true
    exit 1
  }
  if (-not (Test-Path -LiteralPath $runtimeMain)) {
    Show-Notice "未找到可启动的运行快照，请先完成一次编译。" "星火剪直启失败" $true
    exit 1
  }
  $env:ZRJD_APP_ROOT = $repoRoot
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  Start-Process -FilePath $electronExe -ArgumentList @($runtimeMain) -WorkingDirectory $repoRoot | Out-Null
}

if (-not $PrepareOnly) {
  # If a direct-runtime instance is already open, simply trigger Electron's single-instance focus
  # without rebuilding or touching running snapshot files.
  $running = Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'desktop-runtime[\\/]dist-electron[\\/]main\.mjs' } |
    Select-Object -First 1
  if ($running -and (Test-Path -LiteralPath $runtimeMain)) {
    Start-SparkCutSnapshot
    exit 0
  }
}

New-Item -ItemType Directory -Force -Path $runtimeRoot | Out-Null

$distIndex = Join-Path $repoRoot 'dist\index.html'
$distMain = Join-Path $repoRoot 'dist-electron\main.mjs'
$distCli = Join-Path $repoRoot 'dist-cli\scut.mjs'

$needBuild = $false
if (-not (Test-Path -LiteralPath $distIndex) -or -not (Test-Path -LiteralPath $distMain) -or -not (Test-Path -LiteralPath $distCli)) {
  $needBuild = $true
} else {
  $oldestOut = @(
    (Get-Item -LiteralPath $distIndex).LastWriteTimeUtc,
    (Get-Item -LiteralPath $distMain).LastWriteTimeUtc,
    (Get-Item -LiteralPath $distCli).LastWriteTimeUtc
  ) | Sort-Object | Select-Object -First 1
  $latestSrc = Get-LatestSourceUtc $repoRoot
  if ($latestSrc -gt $oldestOut) {
    $needBuild = $true
  }
}

$buildFailed = $false
if ($needBuild) {
  Push-Location -LiteralPath $repoRoot
  try {
    & npm.cmd run build *> $buildLog
    if ($LASTEXITCODE -ne 0) {
      $buildFailed = $true
    }
  } catch {
    $buildFailed = $true
  } finally {
    Pop-Location
  }
}

if ($buildFailed) {
  if (Test-Path -LiteralPath $runtimeMain) {
    Show-Notice "检测到代码正在修改中，最新改动暂未编译完成，已先为您打开上一次稳定版本（修改完成后关闭重开即可看到新效果）。" "星火剪直启提示" $false
    if (-not $PrepareOnly) {
      Start-SparkCutSnapshot
    }
    exit 0
  }
  Show-Notice "编译失败，且没有可用的历史稳定版本。请查看日志：$buildLog" "星火剪直启失败" $true
  exit 1
}

$needSync = -not (Test-Path -LiteralPath $runtimeMain) -or -not (Test-Path -LiteralPath $stampFile)
if (-not $needSync) {
  $stampUtc = (Get-Item -LiteralPath $stampFile).LastWriteTimeUtc
  $newestOut = @(
    (Get-Item -LiteralPath $distIndex).LastWriteTimeUtc,
    (Get-Item -LiteralPath $distMain).LastWriteTimeUtc,
    (Get-Item -LiteralPath $distCli).LastWriteTimeUtc,
    (Get-Item -LiteralPath (Join-Path $repoRoot 'package.json')).LastWriteTimeUtc
  ) | Sort-Object -Descending | Select-Object -First 1
  if ($newestOut -gt $stampUtc) {
    $needSync = $true
  }
}

if ($needSync) {
  Sync-BuildDir (Join-Path $repoRoot 'dist') (Join-Path $runtimeRoot 'dist')
  Sync-BuildDir (Join-Path $repoRoot 'dist-electron') (Join-Path $runtimeRoot 'dist-electron')
  Sync-BuildDir (Join-Path $repoRoot 'dist-cli') (Join-Path $runtimeRoot 'dist-cli')
  Copy-Item -LiteralPath (Join-Path $repoRoot 'package.json') -Destination (Join-Path $runtimeRoot 'package.json') -Force
  Set-Content -LiteralPath $stampFile -Value ([DateTime]::UtcNow.ToString('o')) -Encoding UTF8
}

if (-not $PrepareOnly) {
  Start-SparkCutSnapshot
}
Write-Output "READY: $runtimeMain"
