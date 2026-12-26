param([Parameter(Mandatory)][string]$Installer)
$ErrorActionPreference = 'Stop'

# Only /S: don't override the install location or request elevation. Silent
# one-click installs don't auto-launch, so we can attach to the first run.
$setup = Start-Process -FilePath (Resolve-Path -LiteralPath $Installer).Path -ArgumentList '/S' -WindowStyle Hidden -PassThru
if (!$setup.WaitForExit(300000)) {
  $setup.Kill($true)
  throw 'The silent install did not finish within five minutes.'
}
if ($setup.ExitCode -ne 0) { throw "The installer exited with code $($setup.ExitCode)." }

$dir = Join-Path $env:LOCALAPPDATA 'Programs' 'chadgpt'
$exe = Join-Path $dir 'ChadGPT.exe'
if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Missing per-user install: $exe" }
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in 'DesktopDirectory', 'Programs') {
  $link = Join-Path ([Environment]::GetFolderPath($folder)) 'ChadGPT.lnk'
  if (!(Test-Path -LiteralPath $link) -or $shell.CreateShortcut($link).TargetPath -ne $exe) {
    throw "Missing or incorrect shortcut: $link"
  }
}
node scripts/dev-tools/probe-packaged.mjs $exe
if ($LASTEXITCODE -ne 0) { throw 'The installed ChadGPT app failed its launch check.' }

# Run the real synthesis probe against the NSIS payload, never the source tree.
node voice-engine/build.mjs --smoke (Join-Path $dir 'resources' 'voice')
if ($LASTEXITCODE -ne 0) { throw 'The installed engine could not speak with Bray.' }
