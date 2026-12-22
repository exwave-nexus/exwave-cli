# Runs install.ps1 on Windows the way `irm | iex` does, with the latest release, and checks
# what it did. It changes the user PATH, so it is meant for CI machines.
#
#   ./install/test-install-windows.ps1          # first install
#   ./install/test-install-windows.ps1 -Again   # exwave is already installed
param([switch]$Again)
$ErrorActionPreference = "Stop"

$log = Join-Path ([IO.Path]::GetTempPath()) "exwave-install.txt"
Get-Content -Raw (Join-Path $PSScriptRoot "install.ps1") | Invoke-Expression *>&1 | Tee-Object -FilePath $log
$text = Get-Content -Raw $log

$exe = Join-Path $env:USERPROFILE ".exwave\bin\exwave.exe"
if (-not (Test-Path $exe)) { throw "No $exe" }
& $exe --version
if ($LASTEXITCODE -ne 0) { throw "exwave --version failed ($LASTEXITCODE)" }

$expected = if ($Again) { "Already up to date" } else { "Installed in" }
if ($text -notmatch $expected) { throw "The output has no line with: $expected" }

$bin = Join-Path $env:USERPROFILE ".exwave\bin"
$entries = @([Environment]::GetEnvironmentVariable("Path", "User") -split ";" | Where-Object { $_ -eq $bin })
if ($entries.Count -ne 1) { throw "The user PATH has $bin $($entries.Count) times, expected once" }
if (-not (($env:Path -split ";") -contains $bin) -and -not $Again) { throw "This session's PATH misses $bin" }
