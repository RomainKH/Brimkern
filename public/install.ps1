# ==============================================================================
#  Brimkern CLI installer for Windows (PowerShell 5.1 or 7)
#    irm https://brimkern.com/install.ps1 | iex
#
#  Same steps as install.sh: clone or update into ~\.brimkern, install the
#  dependencies, build the engine, and put a `brimkern` command on the PATH.
#
#  Overrides (tests, forks):
#    BRIMKERN_REPO     git URL or local path   (default: GitHub repository)
#    BRIMKERN_REF      branch or tag           (default: main)
#    BRIMKERN_HOME     install directory       (default: ~\.brimkern)
#    BRIMKERN_BIN_DIR  where the command goes  (default: ~\.local\bin)
# ==============================================================================

# Everything runs inside one script block, invoked on the last line: a download cut halfway
# through runs nothing. Errors `throw` instead of `exit`, which would close the user's window
# when the script is piped into iex.
& {
  $ErrorActionPreference = 'Stop'
  $Repo    = if ($env:BRIMKERN_REPO)    { $env:BRIMKERN_REPO }    else { 'https://github.com/RomainKH/Brimkern.git' }
  $Ref     = if ($env:BRIMKERN_REF)     { $env:BRIMKERN_REF }     else { 'main' }
  $HomeDir = if ($env:BRIMKERN_HOME)    { $env:BRIMKERN_HOME }    else { Join-Path $HOME '.brimkern' }
  $BinDir  = if ($env:BRIMKERN_BIN_DIR) { $env:BRIMKERN_BIN_DIR } else { Join-Path $HOME '.local\bin' }

  # ASCII only: Windows PowerShell 5.1 in the old console prints other symbols as '?'.
  function Step($m) { Write-Host '> ' -ForegroundColor Red -NoNewline; Write-Host $m }
  function Ok($m)   { Write-Host 'ok ' -ForegroundColor Green -NoNewline; Write-Host $m }
  function Fail($m, $hint) {
    Write-Host ''
    Write-Host "x $m" -ForegroundColor Red
    if ($hint) { Write-Host $hint -ForegroundColor DarkGray }
    throw 'Brimkern installation stopped.'
  }
  # Native commands: only their exit code decides. A failing one does not stop PowerShell 5.1,
  # and when the output is redirected (CI, logs) a mere warning on stderr ("npm warn ...") becomes
  # an error record that 'Stop' would turn into a crash: the preference is lowered around them.
  function Native($exe, [string[]]$argv) {
    $ErrorActionPreference = 'Continue'
    & $exe @argv
  }
  function Run($what, $exe, [string[]]$argv) {
    Native $exe $argv
    if ($LASTEXITCODE -ne 0) { Fail "$what failed (exit code $LASTEXITCODE)." }
  }

  Write-Host ''
  Write-Host 'Brimkern CLI' -ForegroundColor Red -NoNewline
  Write-Host ' - a coding assistant on your own GPU' -ForegroundColor DarkGray
  Write-Host ''

  # 1. Prerequisites
  if ($env:OS -ne 'Windows_NT') { Fail 'This installer is for Windows.' 'macOS and Linux: curl -fsSL https://brimkern.com/install.sh | bash' }
  Ok "System: Windows ($env:PROCESSOR_ARCHITECTURE)"
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'git is not installed.' 'Install it with: winget install Git.Git   (then open a new terminal)' }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js is not installed.' 'Install Node.js 24 or newer: winget install OpenJS.NodeJS.LTS   (then open a new terminal)' }
  # npm.cmd, not npm: under the default execution policy, PowerShell refuses npm.ps1.
  if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { Fail 'npm is not installed.' 'It ships with Node.js: https://nodejs.org' }
  $nodeVersion = Native node @('-v')
  # No quotes inside: Windows PowerShell 5.1 strips embedded double quotes from native arguments
  # (node received `split(.)` and the check failed on Node 22).
  $nodeMajor = [int](Native node @('-p', 'parseInt(process.versions.node)'))
  if ($nodeMajor -lt 24) { Fail "Node.js $nodeVersion is too old." 'Brimkern needs Node.js 24 or newer (older versions cannot compile the tokenizer of Qwen and LFM models): winget install OpenJS.NodeJS.LTS' }
  Ok "Node.js $nodeVersion, npm $(Native npm.cmd @('-v'))"

  # 2. Source: fresh clone, or update of an existing install.
  # core.autocrlf=false: Git for Windows turns LF into CRLF on checkout by default, and the engine
  # build compares the frozen bundle public/sdk-<version>.js byte for byte, so it would refuse.
  if (Test-Path (Join-Path $HomeDir '.git')) {
    Step "Updating $HomeDir"
    Run 'git config' git @('-C', $HomeDir, 'config', 'core.autocrlf', 'false')
    Run 'git fetch' git @('-C', $HomeDir, 'fetch', '--quiet', '--depth', '1', 'origin', $Ref)
    Run 'git checkout' git @('-C', $HomeDir, 'checkout', '--quiet', '--force', 'FETCH_HEAD')
  } else {
    if (Test-Path $HomeDir) { Fail "$HomeDir exists and is not a Brimkern install." 'Move it away or set BRIMKERN_HOME.' }
    Step "Downloading Brimkern into $HomeDir"
    Run 'git clone' git @('-c', 'core.autocrlf=false', 'clone', '--quiet', '--depth', '1', '--branch', $Ref, $Repo, $HomeDir)
  }
  Ok "Source ready ($(Native git @('-C', $HomeDir, 'rev-parse', '--short', 'HEAD')))"

  # 3. Dependencies and engine build (the SDK bundle the CLI runs)
  Push-Location $HomeDir
  try {
    Step 'Installing dependencies (a few minutes the first time)'
    Run 'npm install' npm.cmd @('install', '--no-audit', '--no-fund', '--loglevel=error')
    Step 'Building the engine'
    Run 'Engine build' npm.cmd @('run', '--silent', 'build:sdk')
    Ok 'Engine built'
  } finally {
    Pop-Location
  }

  # 4. A Chromium browser: only GGUF models outside the presets need it (coder, super-coder and
  # coder-max run on the native engine). Nothing is downloaded any more: `npx playwright install`
  # fetched the full playwright package on top of our playwright-core, which printed a warning about
  # uninstalled dependencies, for a browser most people already have (Chrome, or Edge).
  $browsers = @('PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA') | ForEach-Object {
    $base = [Environment]::GetEnvironmentVariable($_)
    if ($base) {
      Join-Path $base 'Google\Chrome\Application\chrome.exe'
      Join-Path $base 'Microsoft\Edge\Application\msedge.exe'
    }
  } | Where-Object { Test-Path $_ }
  if ($browsers) {
    Ok "Browser found for GGUF models ($(Split-Path -Leaf ($browsers | Select-Object -First 1)))"
  } else {
    Write-Host '  No Chrome or Edge found: the presets do not need one; other GGUF models will (install Chrome or Edge).' -ForegroundColor DarkGray
  }

  # 5. The `brimkern` command: a .cmd shim, which cmd.exe and PowerShell both run.
  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  $shim = Join-Path $BinDir 'brimkern.cmd'
  $cli = Join-Path $HomeDir 'bin\brimkern.mjs'
  Set-Content -Path $shim -Encoding ASCII -Value "@echo off`r`nnode `"$cli`" %*"
  Ok "Command installed: $shim"

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $inPath = @($userPath -split ';') | Where-Object { $_ -and ($_.TrimEnd('\') -ieq $BinDir.TrimEnd('\')) }
  if (-not $inPath) {
    $newPath = if ($userPath) { "$userPath;$BinDir" } else { $BinDir }
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
    Ok "$BinDir added to your PATH (new terminals pick it up)"
  }
  if (-not (@($env:Path -split ';') | Where-Object { $_ -and ($_.TrimEnd('\') -ieq $BinDir.TrimEnd('\')) })) { $env:Path = "$env:Path;$BinDir" }

  Write-Host ''
  Write-Host 'Done.' -NoNewline
  Write-Host ' Check which GPU the engine sees, then start it in any project folder:'
  Write-Host ''
  Write-Host '  brimkern gpu'
  Write-Host '  brimkern chat'
  Write-Host ''
  Write-Host 'The first launch downloads the default model once (2.53 GB), then it is read from ~\.cache\brimkern.' -ForegroundColor DarkGray
  Write-Host "Update: run the same command again - Uninstall: Remove-Item -Recurse -Force $HomeDir, $shim" -ForegroundColor DarkGray
  Write-Host ''
}
