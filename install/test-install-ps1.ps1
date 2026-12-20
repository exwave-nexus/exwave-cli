# Runs install.ps1 with PowerShell on Linux or macOS, the way `irm | iex` does, to check its
# output. The Windows binary cannot run there, so Invoke-WebRequest is replaced by one that
# fetches the Linux (or macOS) binary under the Windows name and rewrites SHA256SUMS to
# match. Everything else, including the checksum check, is the real script.
#
#   $env:USERPROFILE = "/tmp/home"; $env:PROCESSOR_ARCHITECTURE = "AMD64"
#   pwsh -NoProfile -File install/test-install-ps1.ps1
#
# The user PATH is not stored outside Windows, so every run there reports adding it.

$native = if ($IsMacOS) { "exwave-darwin-x64" } else { "exwave-linux-x64" }

function Invoke-WebRequest {
  param([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing)
  if ($Uri -like "*/exwave-windows-x64.exe") {
    Microsoft.PowerShell.Utility\Invoke-WebRequest -UseBasicParsing -Uri ($Uri -replace "exwave-windows-x64\.exe$", $native) -OutFile $OutFile
    chmod +x $OutFile
  } elseif ($Uri -like "*/SHA256SUMS") {
    Microsoft.PowerShell.Utility\Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile
    (Get-Content $OutFile) |
      Where-Object { $_ -notmatch "exwave-windows-x64\.exe$" } |
      ForEach-Object { $_ -replace "  $native$", "  exwave-windows-x64.exe" } |
      Set-Content $OutFile
  } else {
    Microsoft.PowerShell.Utility\Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile
  }
}

Get-Content -Raw (Join-Path $PSScriptRoot "install.ps1") | Invoke-Expression
