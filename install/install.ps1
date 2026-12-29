# Installs the exwave command line on Windows, from PowerShell:
#
#   irm https://exwave.net/install.ps1 | iex
#
# It downloads the binary for this CPU from the GitHub release, checks it against the
# release's SHA256SUMS, puts it in %USERPROFILE%\.exwave\bin and adds that folder to your
# user PATH. Run it again to update.
#
# Settings, as environment variables:
#   $env:EXWAVE_VERSION = "0.5.0"       install that release instead of the latest
#   $env:EXWAVE_INSTALL = "D:\tools\exwave"  install into that folder's bin instead
#   $env:EXWAVE_NO_MODIFY_PATH = "1"    do not change your user PATH
#   $env:EXWAVE_QUIET = "1"             print nothing but errors
#   $env:EXWAVE_ASCII = "1"             plain ASCII symbols ("0" forces Unicode)
#   $env:NO_COLOR = "1"                 no colours
#
# This file is ASCII only: `irm | iex` may not decode it as UTF-8, so the symbols are built
# from their code points.

& {
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue"
  $repo = "exwave-nexus/exwave-cli"

  # ---- Output ---------------------------------------------------------------------------

  $quiet = $env:EXWAVE_QUIET -eq "1"
  $onWindows = ($PSVersionTable.PSEdition -ne "Core") -or $IsWindows

  # Unicode symbols only where they render: Windows Terminal, VS Code and ConEmu, not the old
  # console host. Elsewhere (PowerShell on macOS or Linux), a UTF-8 locale.
  $unicode = switch ($env:EXWAVE_ASCII) {
    "1" { $false }
    "0" { $true }
    default {
      if ($onWindows) {
        [bool]($env:WT_SESSION -or $env:TERM_PROGRAM -or $env:ConEmuTask)
      } else {
        $locale = @($env:LC_ALL, $env:LC_CTYPE, $env:LANG) | Where-Object { $_ } | Select-Object -First 1
        ($locale -match "utf-?8") -and ($env:TERM -ne "linux")
      }
    }
  }
  if ($unicode) {
    $sOk = [string][char]0x2713; $sErr = [string][char]0x2717
    $sWarn = [string][char]0x25B2; $sArrow = [string][char]0x2192
  } else {
    $sOk = "+"; $sErr = "x"; $sWarn = "!"; $sArrow = "->"
  }

  # Colour only on a terminal, and never with NO_COLOR or TERM=dumb.
  $noColor = [bool]$env:NO_COLOR -or ($env:TERM -eq "dumb")
  $color = -not $noColor -and -not [Console]::IsOutputRedirected
  $errColor = -not $noColor -and -not [Console]::IsErrorRedirected

  function Say([string]$text = "", [string]$fg = "") {
    if ($quiet) { return }
    if ($color -and $fg) { Write-Host $text -ForegroundColor $fg } else { Write-Host $text }
  }
  function Mark([string]$symbol, [string]$fg, [string]$text) {
    if ($quiet) { return }
    Write-Host "  " -NoNewline
    if ($color) { Write-Host $symbol -ForegroundColor $fg -NoNewline } else { Write-Host $symbol -NoNewline }
    Write-Host " $text"
  }
  function Ok([string]$text) { Mark $sOk "Green" $text }
  function Warn([string]$text) { Mark $sWarn "Yellow" $text }
  function Next([string]$cmd, [string]$note = "") {
    if ($quiet) { return }
    Write-Host "  $cmd" -NoNewline
    if ($note) {
      if ($color) { Write-Host "     $note" -ForegroundColor DarkGray } else { Write-Host "     $note" }
    } else { Write-Host "" }
  }
  function Fail([string]$text) {
    if ($errColor) {
      $old = [Console]::ForegroundColor
      [Console]::ForegroundColor = "Red"; [Console]::Error.Write($sErr); [Console]::ForegroundColor = $old
      [Console]::Error.WriteLine(" $text")
    } else {
      [Console]::Error.WriteLine("$sErr $text")
    }
  }

  # ~\... for paths in your profile folder, so the output stays short.
  $homeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
  function Pretty([string]$path) {
    if ($homeDir -and $path.StartsWith($homeDir + [IO.Path]::DirectorySeparatorChar)) {
      return "~" + $path.Substring($homeDir.Length)
    }
    return $path
  }

  # Errors are thrown with an "exwave:" prefix and printed as one line at the bottom. Nothing
  # here calls exit, which would close the window that ran `irm | iex`.

  try {
    Say "exwave installer" "White"
    Say

    # ---- Platform -----------------------------------------------------------------------

    $arch = switch ($env:PROCESSOR_ARCHITECTURE) {
      "AMD64" { "x64" }
      "ARM64" { "arm64" }
      default {
        # A 32-bit PowerShell on 64-bit Windows.
        if ($env:PROCESSOR_ARCHITEW6432 -eq "AMD64") { "x64" }
        elseif ($env:PROCESSOR_ARCHITEW6432 -eq "ARM64") { "arm64" }
        else { throw ("exwave:" + "No exwave binary for $($env:PROCESSOR_ARCHITECTURE). Install it with npm instead: npm install -g exwave") }
      }
    }
    $platform = if ($arch -eq "arm64") { "Windows (ARM64)" } else { "Windows (x64)" }

    # ---- Download and check -------------------------------------------------------------

    $asset = "exwave-windows-$arch.exe"
    if ($env:EXWAVE_VERSION) {
      $v = $env:EXWAVE_VERSION.TrimStart("v")
      $base = "https://github.com/$repo/releases/download/v$v"
      $wanted = "exwave $v"
    } else {
      $base = "https://github.com/$repo/releases/latest/download"
      $wanted = "the latest exwave"
    }

    $installDir = if ($env:EXWAVE_INSTALL) { $env:EXWAVE_INSTALL } else { Join-Path $homeDir ".exwave" }
    $binDir = Join-Path $installDir "bin"
    $target = Join-Path $binDir "exwave.exe"
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("exwave-" + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $tmp | Out-Null
    $download = Join-Path $tmp $asset

    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
      try {
        Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile $download
      } catch {
        throw ("exwave:" + "Could not download $wanted for $platform. Check the version and your connection, then run this again.")
      }
      try {
        Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile (Join-Path $tmp "SHA256SUMS")
      } catch {
        throw ("exwave:" + "Could not download the checksums for $wanted. Check your connection, then run this again.")
      }

      $expected = $null
      foreach ($line in Get-Content (Join-Path $tmp "SHA256SUMS")) {
        $parts = $line -split "\s+"
        if ($parts.Length -ge 2 -and $parts[1] -eq $asset) { $expected = $parts[0].ToLower() }
      }
      if (-not $expected) {
        throw ("exwave:" + "The release has no checksum for $asset, so nothing was installed. Report it at https://github.com/$repo/issues")
      }
      $actual = (Get-FileHash -Algorithm SHA256 $download).Hash.ToLower()
      if ($expected -ne $actual) {
        throw ("exwave:" + "The download does not match its checksum, so nothing was installed. Run this again.")
      }

      $newVersion = $null
      try { $newVersion = "$(& $download --version 2>$null)".Trim() } catch {}
      if ($LASTEXITCODE -ne 0 -or -not $newVersion) {
        throw ("exwave:" + "The downloaded exwave does not run on this machine. Install it with npm instead: npm install -g exwave")
      }

      Ok "Downloaded exwave $newVersion for $platform"
      Ok "Checksum verified"

      # ---- Install ----------------------------------------------------------------------

      $oldVersion = $null
      if (Test-Path -LiteralPath $target) {
        try { $oldVersion = "$(& $target --version 2>$null)".Trim() } catch {}
      }

      if ($oldVersion -and $oldVersion -eq $newVersion) {
        Ok "Already up to date in $(Pretty $binDir)"
      } else {
        try {
          New-Item -ItemType Directory -Force -Path $binDir | Out-Null
        } catch {
          throw ("exwave:" + "Could not create $(Pretty $binDir). Set EXWAVE_INSTALL to a folder you can write to.")
        }
        # Windows can hold the file for a moment after the --version call above.
        for ($attempt = 1; ; $attempt++) {
          try {
            Move-Item -Force -LiteralPath $download -Destination $target
            break
          } catch {
            if ($attempt -ge 10) {
              throw ("exwave:" + "Could not replace $(Pretty $target). Close any running exwave, then run this again.")
            }
            Start-Sleep -Milliseconds 500
          }
        }
        if ($oldVersion) {
          Ok "Updated $oldVersion $sArrow $newVersion in $(Pretty $binDir)"
        } else {
          Ok "Installed in $(Pretty $binDir)"
        }
      }
    } finally {
      Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    }

    # ---- PATH ---------------------------------------------------------------------------

    $hint = $null
    $sep = [IO.Path]::PathSeparator
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = if ($userPath) { $userPath -split $sep } else { @() }
    $sessionEntries = if ($env:Path) { $env:Path -split $sep } else { @() }
    if ($entries -contains $binDir) {
      if (-not ($sessionEntries -contains $binDir)) {
        $env:Path = "$binDir$sep$env:Path"
      }
    } elseif ($env:EXWAVE_NO_MODIFY_PATH -eq "1") {
      if (-not ($sessionEntries -contains $binDir)) {
        Warn "Left your PATH alone (EXWAVE_NO_MODIFY_PATH=1)"
        $hint = "Add $(Pretty $binDir) to your PATH to run exwave from any folder."
      }
    } else {
      $newPath = if ($userPath) { "$binDir$sep$userPath" } else { $binDir }
      [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
      if (-not ($sessionEntries -contains $binDir)) { $env:Path = "$binDir$sep$env:Path" }
      Ok "Added $(Pretty $binDir) to your user PATH"
      $hint = "Terminals that were already open need a restart to see it."
    }

    Say
    Say "Next:" "White"
    Next "exwave login"
    Next "exwave init" "in your game folder"
    if ($hint) {
      Say
      Say $hint
    }
  } catch {
    $message = $_.Exception.Message
    if ($message.StartsWith("exwave:")) { Fail $message.Substring(7) }
    else { Fail "The install stopped: $message" }
    # A non-zero exit code for scripts, without exit (see above).
    $global:LASTEXITCODE = 1
  }
}
