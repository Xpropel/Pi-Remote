# sync-extension.ps1 -- sync the pi-remote extension to pi's personal extensions directory (local machine)
# Usage: powershell -ExecutionPolicy Bypass -File deploy\sync-extension.ps1
# When to run: after every edit to extension/pi-remote-sync.ts; restart pi for changes to take effect.
# Matches sync-extension.sh: leaves an existing symlink/hardlink to source untouched; writes to a temp file
# before renaming so failures never leave a partial file; verifies MD5 after syncing.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root "extension\pi-remote-sync.ts"
# Honor PI_CODING_AGENT_DIR just like pi itself and sync-extension.sh, otherwise pi will not read the synced directory.
$agentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $env:USERPROFILE ".pi\agent" }
$dstDir = Join-Path $agentDir "extensions"
$dst = Join-Path $dstDir "pi-remote-sync.ts"

if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw "Extension source not found: $src" }

# Same file (during development the extension is often symlinked to source): copying would replace the link with a stale copy.
$srcFull = [System.IO.Path]::GetFullPath($src)
$dstFull = [System.IO.Path]::GetFullPath($dst)
$same = $dstFull -eq $srcFull
if (-not $same -and (Test-Path -LiteralPath $dst)) {
  $dstItem = $null
  try { $dstItem = Get-Item -LiteralPath $dst -Force } catch { }
  if ($dstItem -and $dstItem.LinkType) {
    try {
      $target = @($dstItem.Target)[0]
      if ($target) {
        $targetPath = [string]$target
        if ([System.IO.Path]::IsPathRooted($targetPath)) {
          $resolved = $targetPath
        } else {
          $resolved = Join-Path $dstDir $targetPath
        }
        $same = ([System.IO.Path]::GetFullPath($resolved)) -eq $srcFull
      }
    } catch { }
  }
  # Hardlinks may not expose LinkType/Target in Windows PowerShell 5.1: compare all link names returned by fsutil.
  # For a regular copy (not a hardlink), fsutil lists only itself, so it will not false-positive.
  if (-not $same -and (Test-Path -LiteralPath $dst -PathType Leaf)) {
    try {
      $links = & fsutil.exe hardlink list $dst 2>$null
      foreach ($link in @($links)) {
        $normalized = ([string]$link).Trim().TrimStart("\") -replace "/", "\"
        $sourceNormalized = $srcFull.TrimStart("\") -replace "/", "\"
        if ($normalized -ieq $sourceNormalized) { $same = $true; break }
      }
    } catch { }
  }
}
if ($same) {
  Write-Host "OK extension is already linked to source; no sync needed -> $dst" -ForegroundColor Green
} else {
  if (Test-Path -LiteralPath $dst -PathType Container) { throw "Destination is a directory, cannot overwrite: $dst" }

  New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
  # Write to a temp file and rename atomically so a starting pi never reads a half-written extension and failures leave no partial temp file.
  $tmp = "$dst.tmp.$PID"
  try {
    Copy-Item -LiteralPath $src -Destination $tmp -Force
    try {
      Move-Item -LiteralPath $tmp -Destination $dst -Force
    } catch {
      # Move-Item -Force in Windows PowerShell 5.1 may refuse to overwrite a symlink target: remove the link first, then rename.
      if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }
      Move-Item -LiteralPath $tmp -Destination $dst -Force
    }
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }

  function Get-Md5Hex([string]$filePath) {
    # Use .NET MD5 directly instead of Get-FileHash so it works even when PS 7 pollutes PSModulePath for powershell.exe 5.1.
    $md5 = [System.Security.Cryptography.MD5]::Create()
    $stream = [System.IO.File]::OpenRead($filePath)
    try {
      return ([System.BitConverter]::ToString($md5.ComputeHash($stream))).Replace("-", "").ToUpperInvariant()
    } finally {
      $stream.Dispose()
      $md5.Dispose()
    }
  }
  $h1 = Get-Md5Hex $src
  $h2 = Get-Md5Hex $dst
  if ($h1 -ne $h2) { throw "MD5 mismatch, sync failed: $h1 vs $h2" }

  Write-Host "OK extension synced -> $dst" -ForegroundColor Green
  Write-Host "  md5 = $h1"
}

# Write/update the auto-attach config pointer (~/.pi/agent/pi-remote.json) so running pi directly loads .env and attaches in the background.
$profilePath = Join-Path $agentDir "pi-remote.json"
$autoAttach = $true
if (Test-Path -LiteralPath $profilePath -PathType Leaf) {
  try {
    $prev = Get-Content -LiteralPath $profilePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $prev -and $prev.PSObject.Properties.Name -contains "autoAttach" -and $prev.autoAttach -is [bool]) {
      $autoAttach = [bool]$prev.autoAttach
    }
  } catch { }
}
$profileObj = [ordered]@{
  version      = 1
  rootDir      = [System.IO.Path]::GetFullPath($root)
  envFile      = [System.IO.Path]::GetFullPath((Join-Path $root ".env"))
  attachScript = [System.IO.Path]::GetFullPath((Join-Path $root "deploy\attach.cjs"))
  autoAttach   = $autoAttach
}
New-Item -ItemType Directory -Path $agentDir -Force | Out-Null
$profileTmp = "$profilePath.tmp.$PID"
try {
  $jsonText = ($profileObj | ConvertTo-Json -Depth 4) + "`n"
  [System.IO.File]::WriteAllText($profileTmp, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $profileTmp -Destination $profilePath -Force
} finally {
  if (Test-Path -LiteralPath $profileTmp) { Remove-Item -LiteralPath $profileTmp -Force -ErrorAction SilentlyContinue }
}
Write-Host "OK auto-attach config updated -> $profilePath" -ForegroundColor Green
Write-Host "  You can now run pi in any terminal to attach automatically (no need to run start-pi.cmd / attach.cmd manually)."
Write-Host "  Check or stop the background window: deploy\attach.cmd --status / deploy\attach.cmd --stop"
