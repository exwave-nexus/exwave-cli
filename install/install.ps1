# Installs the exwave command line on Windows, from PowerShell:
#
#   irm https://github.com/exwave-nexus/exwave-cli/releases/latest/download/install.ps1 | iex
#
# It downloads the binary for this CPU from the GitHub release, checks it against the
# release's SHA256SUMS, puts it in %USERPROFILE%\.exwave\bin and adds that folder to your
# user PATH. Run it again to update.
#
# Settings, as environment variables:
#   $env:EXWAVE_VERSION = "0.5.0"       install that release instead of the latest
#   $env:EXWAVE_INSTALL = "D:\tools\exwave"  install into that folder's bin instead
#   $env:EXWAVE_NO_MODIFY_PATH = "1"    do not change your user PATH

& {
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue"
  $repo = "exwave-nexus/exwave-cli"

  $arch = switch ($env:PROCESSOR_ARCHITECTURE) {
    "AMD64" { "x64" }
    "ARM64" { "arm64" }
    default {
      # A 32-bit PowerShell on 64-bit Windows.
      if ($env:PROCESSOR_ARCHITEW6432 -eq "AMD64") { "x64" }
      elseif ($env:PROCESSOR_ARCHITEW6432 -eq "ARM64") { "arm64" }
      else { throw "exwave install: no exwave binary for $($env:PROCESSOR_ARCHITECTURE). Install it with npm instead: npm install -g exwave" }
    }
  }

  $asset = "exwave-windows-$arch.exe"
  if ($env:EXWAVE_VERSION) {
    $base = "https://github.com/$repo/releases/download/v$($env:EXWAVE_VERSION.TrimStart('v'))"
  } else {
    $base = "https://github.com/$repo/releases/latest/download"
  }

  $installDir = if ($env:EXWAVE_INSTALL) { $env:EXWAVE_INSTALL } else { Join-Path $env:USERPROFILE ".exwave" }
  $binDir = Join-Path $installDir "bin"
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("exwave-" + [System.Guid]::NewGuid())
  New-Item -ItemType Directory -Path $tmp | Out-Null

  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Write-Host "Downloading $asset $($env:EXWAVE_VERSION)..."
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile (Join-Path $tmp $asset)
    Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile (Join-Path $tmp "SHA256SUMS")

    $expected = $null
    foreach ($line in Get-Content (Join-Path $tmp "SHA256SUMS")) {
      $parts = $line -split "\s+"
      if ($parts.Length -ge 2 -and $parts[1] -eq $asset) { $expected = $parts[0].ToLower() }
    }
    if (-not $expected) { throw "exwave install: SHA256SUMS has no line for $asset." }
    $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $asset)).Hash.ToLower()
    if ($expected -ne $actual) {
      throw "exwave install: checksum mismatch for $asset (expected $expected, got $actual). Nothing was installed."
    }

    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    $target = Join-Path $binDir "exwave.exe"
    try {
      Move-Item -Force (Join-Path $tmp $asset) $target
    } catch {
      throw "exwave install: could not replace $target. Close any running exwave and try again."
    }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }

  $version = & $target --version
  if ($LASTEXITCODE -ne 0) { throw "exwave install: the installed binary does not run: $target --version" }
  Write-Host "Installed exwave $version to $target"

  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $entries = if ($userPath) { $userPath -split ";" } else { @() }
  if ($entries -contains $binDir) {
    Write-Host "Run: exwave --help"
  } elseif ($env:EXWAVE_NO_MODIFY_PATH -eq "1") {
    Write-Host "Add $binDir to your PATH to run exwave."
  } else {
    $newPath = if ($userPath) { "$binDir;$userPath" } else { $binDir }
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    $env:Path = "$binDir;$env:Path"
    Write-Host "Added $binDir to your user PATH. Open a new terminal, then: exwave --help"
  }
}
