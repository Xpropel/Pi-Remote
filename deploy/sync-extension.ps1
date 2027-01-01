# Sync Pi-Remote after updating a checkout. macOS and Linux use sync-extension.sh.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if ($args.Count -eq 1 -and $args[0] -in @("-Help", "--help")) {
  Write-Host "Usage: .\deploy\sync-extension.ps1 [-ReplaceExtension]"
  Write-Host "Local edits are kept by default. Stop Pi and use -ReplaceExtension in a full checkout to back them up and replace the extension."
  exit 0
}
if ($args.Count -gt 1 -or ($args.Count -eq 1 -and $args[0] -notin @("-ReplaceExtension", "--replace-extension"))) {
  throw "Unknown option. Run .\deploy\sync-extension.ps1 -Help."
}
$syncModule = Join-Path $PSScriptRoot "lib/sync-profile.cjs"
if (Test-Path -LiteralPath $syncModule -PathType Leaf) {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Install Node.js to sync the extension." }
  if ($args.Count -eq 1) { & node $syncModule --replace-extension }
  else { & node $syncModule }
  exit $LASTEXITCODE
}
# Standalone bundles may install a new copy, never replace local files.
$src = Join-Path $root "extension\pi-remote-sync.ts"
# Honor PI_CODING_AGENT_DIR just like pi itself and sync-extension.sh, otherwise pi will not read the synced directory.
$agentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $env:USERPROFILE ".pi\agent" }
$dstDir = Join-Path $agentDir "extensions"
$dst = Join-Path $dstDir "pi-remote-sync.ts"

if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw "Extension source not found: $src" }

if ((Get-Item -LiteralPath $src -Force).Length -eq 0) { throw "Extension source is empty." }
if ((Test-Path -LiteralPath $dstDir) -and ((Get-Item -LiteralPath $dstDir -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
  throw "Check the selected Pi extensions directory link before syncing."
}
foreach ($marker in @("pi-remote.json", ".pi-remote-extension.pending", ".pi-remote-extension.json")) {
  if (Test-Path -LiteralPath (Join-Path $agentDir $marker)) {
    throw "Existing Pi profile detected. Use the full checkout to sync the extension."
  }
}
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
function Get-SyncHash([string]$filePath) {
  $hash = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($filePath)
  try { return [System.BitConverter]::ToString($hash.ComputeHash($stream)) }
  finally { $stream.Dispose(); $hash.Dispose() }
}
if ($same) {
  Write-Host "OK extension is already linked to source; no sync needed -> $dst" -ForegroundColor Green
} elseif (Test-Path -LiteralPath $dst) {
  if ((Get-Item -LiteralPath $dst -Force).LinkType -or
      -not (Test-Path -LiteralPath $dst -PathType Leaf) -or
      (Get-SyncHash $src) -ne (Get-SyncHash $dst)) {
    throw "Existing extension kept. Review it, then run .\deploy\sync-extension.ps1 -ReplaceExtension in the full checkout to back it up and replace it."
  }
  Write-Host "OK extension is already current -> $dst" -ForegroundColor Green
} else {
  [System.IO.Directory]::CreateDirectory($dstDir) | Out-Null
  $tmp = "$dst.tmp.$([Guid]::NewGuid().ToString('N'))"
  try {
    [System.IO.File]::Copy($src, $tmp, $false)
    if ((Get-SyncHash $src) -ne (Get-SyncHash $tmp)) { throw "Extension copy could not be verified." }
    [System.IO.File]::Move($tmp, $dst)
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
  Write-Host "OK extension synced -> $dst" -ForegroundColor Green
}
Write-Host "Standalone copy only. Restart Pi to load it. Run npm run personal in the full checkout for auto-attach."
