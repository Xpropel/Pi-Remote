# deploy-web.ps1 -- build the frontend and deploy it to the server (served on the same port as the relay)
# Usage: powershell -ExecutionPolicy Bypass -File deploy\deploy-web.ps1 [-Server root@<your-server-ip>] [-ViewerBase http://<your-server-ip>:7002]
# Replaces only web/ (moves the initial legacy site to web-legacy-backup). Never deletes data/accounts or data/rooms, never writes tokens.
# Snapshots the current web/ to web.prev/ before deploying: any failure in extract, perms, or verify restores automatically and exits non-zero; web.prev/ is also kept on success for manual rollback.
# Remote scripts executed on the server are byte-for-byte identical to the SNAPSHOT/RESTORE/PERMS/WEB bodies in deploy-web.sh (verified by test/deploy-scripts.test.js).
# Stops before building or connecting if -Server is still a placeholder.
# If -ViewerBase is still a placeholder, uses http://<Server host>:7002 instead of connecting to the placeholder host.
param([string]$Server = "root@<your-server-ip>", [string]$ViewerBase = "http://<your-server-ip>:7002")
$ErrorActionPreference = "Stop"
$sshTarget = $Server
$root = Split-Path -Parent $PSScriptRoot

if ([string]::IsNullOrWhiteSpace($sshTarget) -or $sshTarget -notmatch '^[^@\s]+@[^@\s]+$' -or $sshTarget -match '[<>]' -or $sshTarget -match 'your-server-ip') {
  throw "Replace -Server with a real user@host. The placeholder default never initiates a connection and contains no token."
}
if ([string]::IsNullOrWhiteSpace($ViewerBase) -or $ViewerBase -match '[<>]' -or $ViewerBase -match 'your-server-ip') {
  $viewerHost = $sshTarget -replace '^.*@', ''
  $ViewerBase = "http://${viewerHost}:7002"
}
if ($ViewerBase -notmatch '^https?://\S+$' -or $ViewerBase -match 'token=') {
  throw "-ViewerBase must be http://host:7002. Do not put a token in the argument."
}
$ViewerBase = $ViewerBase -replace '/$', ''

Set-Location $root

Write-Host "==> 1/4 Building frontend (ui -> web)" -ForegroundColor Cyan
Push-Location ui
try {
  & cmd /c "npm run build"
  if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }
} finally {
  # Always pop directory even if the build throws, otherwise later relative paths break.
  Pop-Location
}
# Deploy the smoke-test verification page alongside the site: it reads relay responses and must be served same-origin (file:// blocks cross-origin reads).
Copy-Item (Join-Path $PSScriptRoot "verify.html") (Join-Path $root "web\verify.html") -Force

foreach ($rel in @("web\index.html", "web\favicon.svg", "web\verify.html")) {
  $built = Join-Path $root $rel
  if (-not (Test-Path -LiteralPath $built)) { throw "Build output missing $rel. Stopped without uploading." }
}

Write-Host "==> 2/4 Packing web/" -ForegroundColor Cyan
$tar = Join-Path $env:TEMP "pi-web-dist.tar"
if (Test-Path $tar) { Remove-Item $tar -Force }
& tar -cf $tar -C web .
if ($LASTEXITCODE -ne 0) { throw "Packing web failed" }
if (-not (Test-Path -LiteralPath $tar) -or (Get-Item -LiteralPath $tar).Length -lt 1) { throw "Archive is empty. Stopped without uploading." }

Write-Host "==> 3/4 Uploading, snapshotting previous version, extracting (auto-restores on failure)" -ForegroundColor Cyan
scp -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$PSScriptRoot\known_hosts" $tar "${sshTarget}:/tmp/pi-web-dist.tar"
if ($LASTEXITCODE -ne 0) { throw "Upload failed" }

# The four remote scripts below are byte-for-byte identical to SNAPSHOT/RESTORE/PERMS/WEB in deploy-web.sh; keep both sides in sync.
# Snapshot the full current web/ first so any extract/perms/verify failure can roll back; keep it on success for manual rollback.
$snapshotBody = @'
set -eu
app=${PI_REMOTE_APP_DIR:-/opt/pi-remote/app}
cd "$app"
if [ -L web ] || [ -L web.prev ]; then echo "FAIL web_symlink"; exit 1; fi
rm -rf web.prev web.failed web.next
if [ -d web ]; then
  cp -a web web.prev
  echo "OK web_prev_kept"
else
  echo "OK web_prev_absent"
fi
'@

# Restore on failure: prefer web.prev; fall back to web.old on first deploy or mid-swap failure.
$restoreBody = @'
set -eu
app=${PI_REMOTE_APP_DIR:-/opt/pi-remote/app}
cd "$app"
src=web.prev
if [ ! -d "$src" ]; then
  if [ -d web.old ]; then
    src=web.old
  else
    echo "FAIL web_prev_missing"
    exit 1
  fi
fi
rm -rf web.failed
if [ -d web ]; then mv web web.failed; fi
mv "$src" web
rm -rf web.next
echo "OK web_restored"
'@

# Normalize permissions: dirs 755, files 644 (a+rX adds exec bit on dirs); verify lazy chunks under web/assets are world-readable.
$permsBody = @'
set -eu
app=${PI_REMOTE_APP_DIR:-/opt/pi-remote/app}
cd "$app"
if [ -L web ]; then echo "FAIL web_symlink"; exit 1; fi
chown -R root:root web || { echo "FAIL perms_web_owner"; exit 1; }
chmod -R a+rX,go-w web || { echo "FAIL perms_web_mode"; exit 1; }
# Lazy chunks under web/assets must be world-readable like entry assets, and all directories must be traversable.
bad=$(find web -type f -not -perm -004 -print)
if [ -n "$bad" ]; then
  echo "FAIL perms_web_unreadable"
  printf '%s\n' "$bad"
  exit 1
fi
bad=$(find web -type d -not -perm -001 -print)
if [ -n "$bad" ]; then
  echo "FAIL perms_web_untraversable"
  printf '%s\n' "$bad"
  exit 1
fi
echo "OK web_perms"
'@

# Remote script executed on the server: byte-for-byte identical to WEB_BODY in deploy-web.sh; keep both sides in sync.
$webBody = @'
set -eu
cd /opt/pi-remote/app
if [ -L web ] || [ -L web-legacy-backup ] || [ -L data ] || [ -L data/accounts ] || [ -L data/rooms ]; then echo "FAIL web_symlink refusing to follow a symlink into web or data; nothing deleted"; exit 1; fi
mkdir -p data/accounts
if [ -d web ] && [ ! -d web-legacy-backup ]; then mv web web-legacy-backup; fi
# Extract into web.next and swap atomically so visitors never see mixed versions and stale assets do not pile up.
rm -rf web.next
mkdir -p web.next
tar -xf /tmp/pi-web-dist.tar -C web.next
rm -f /tmp/pi-web-dist.tar
# Already-open pages may still lazy-load hashed chunks from the previous index: carry over assets modified within the last 7 days (never overwriting new files).
# cp -p preserves original mtime so carried files naturally age out after 7 days instead of accumulating forever.
if [ -d web/assets ]; then mkdir -p web.next/assets; find web/assets -maxdepth 1 -type f -mtime -7 -exec sh -c 'for f do b=$(basename "$f"); [ -e "web.next/assets/$b" ] || cp -p "$f" "web.next/assets/$b"; done' sh {} +; fi
if [ -d web ]; then rm -rf web.old; mv web web.old; fi
mv web.next web
rm -rf web.old
# Match relay: code is owned by root and read-only to the service user; do not chown the whole app tree to pi-remote.
chown -R root:root web
echo "web files ready"
'@

function Invoke-WebRemote([string]$Body) {
  $normalized = $Body -replace "`r`n", "`n" -replace "`r", "`n"
  if (-not $normalized.EndsWith("`n")) { $normalized += "`n" }
  $sh = Join-Path $env:TEMP "pi-deploy-web.sh"
  $utf8 = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($sh, $normalized, $utf8)
  & scp -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$PSScriptRoot\known_hosts" $sh "${sshTarget}:/tmp/pi-deploy-web.sh" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to upload deploy script" }
  $output = & ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$PSScriptRoot\known_hosts" $sshTarget "bash /tmp/pi-deploy-web.sh"
  [pscustomobject]@{ Exit = $LASTEXITCODE; Output = @($output) }
}

function Write-WebOutput($Result) {
  foreach ($line in @($Result.Output)) {
    if ($null -eq $line) { continue }
    $text = "$line".TrimEnd()
    if ($text -eq "") { continue }
    Write-Host $text
  }
}

function Restore-Web {
  $restoreResult = Invoke-WebRemote $restoreBody
  Write-WebOutput $restoreResult
  if ($restoreResult.Exit -ne 0) {
    Write-Host "  Automatic restore failed (no web.prev/ or web.old/, or restore command failed)." -ForegroundColor Red
    Write-Host "  SSH into $sshTarget immediately and inspect /opt/pi-remote/app/web*; restore from web-legacy-backup/ if needed." -ForegroundColor Red
    return $false
  }
  Write-Host "  Automatically restored previous web/" -ForegroundColor Green
  # The previous version may have been deployed before the perms fix: re-apply readable permissions after restoring.
  $permsResult = Invoke-WebRemote $permsBody
  Write-WebOutput $permsResult
  if ($permsResult.Exit -ne 0) {
    Write-Host "  Warning: permission normalization failed after restore; inspect web/ on the server manually." -ForegroundColor Red
  }
  return $true
}

$snapshotResult = Invoke-WebRemote $snapshotBody
Write-WebOutput $snapshotResult
if ($snapshotResult.Exit -ne 0) { throw "Snapshot of previous version failed; web/ untouched, stopped." }

$webResult = Invoke-WebRemote $webBody
Write-WebOutput $webResult
if ($webResult.Exit -ne 0) {
  Write-Host "Remote extract/swap failed" -ForegroundColor Red
  Restore-Web | Out-Null
  throw "Deploy failed: attempted to restore previous version (see output above)"
}
$permsResult = Invoke-WebRemote $permsBody
Write-WebOutput $permsResult
if ($permsResult.Exit -ne 0) {
  Write-Host "web/ permission normalization failed" -ForegroundColor Red
  Restore-Web | Out-Null
  throw "Deploy failed: attempted to restore previous version (see output above)"
}
Write-Host "  Permissions normalized: directories traversable, files (including lazy chunks) readable by service user" -ForegroundColor Green

Write-Host "==> 4/4 Verifying" -ForegroundColor Cyan
# Main JS/CSS filenames are content-hashed: pull them from the freshly built index.html to verify the new version is live.
$index = Get-Content (Join-Path $root "web\index.html") -Raw
$paths = @("/", "/favicon.svg", "/verify.html")
foreach ($m in [regex]::Matches($index, '(?:src|href)="(/assets/index-[^"]+\.(?:js|css))"')) { $paths += $m.Groups[1].Value }
# Also sample one non-entry lazy chunk to verify hashed on-demand assets are readable by the service user.
$lazy = ""
$assetsDir = Join-Path $root "web\assets"
if (Test-Path -LiteralPath $assetsDir -PathType Container) {
  $lazyFile = Get-ChildItem -LiteralPath $assetsDir -File | Sort-Object Name | Where-Object { $_.Name -like "*.js" -and $_.Name -notlike "index-*" } | Select-Object -First 1
  if ($null -ne $lazyFile) {
    $lazy = $lazyFile.Name
    $paths += "/assets/$lazy"
  }
}
$failed = 0
if ($paths.Count -lt 5) { $failed++; Write-Host "  Main JS/CSS not found in web\index.html (incomplete build output?)" -ForegroundColor Red }
foreach ($p in $paths) {
  $code = 0
  # Match curl --retry 2 in deploy-web.sh: retry transient failures twice before marking the URL failed.
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 -Uri ($ViewerBase + $p)
      $code = [int]$r.StatusCode
      break
    } catch {
      if ($attempt -lt 2) { Start-Sleep -Seconds 1 }
    }
  }
  if ($code -eq 200) {
    Write-Host "  $p -> $code" -ForegroundColor Green
  } else {
    $failed++
    $codeText = if ($code -gt 0) { "$code" } else { "no response" }
    Write-Host "  $p -> $codeText" -ForegroundColor Red
  }
}
if ($failed -ne 0) {
  Write-Host "$failed URL(s) failed verification: starting automatic restore of previous version" -ForegroundColor Red
  Restore-Web | Out-Null
  throw "$failed URL(s) failed verification; attempted to restore previous version (see output above)"
}
Write-Host ""
Write-Host "DONE. Open $ViewerBase/" -ForegroundColor Green
Write-Host "Smoke verification page: $ViewerBase/verify.html"
Write-Host "Previous version is kept on the server at /opt/pi-remote/app/web.prev/; to roll back manually:"
Write-Host "  ssh $sshTarget 'cd /opt/pi-remote/app && rm -rf web.failed && mv web web.failed && mv web.prev web && systemctl restart pi-remote.service'"
Write-Host "The viewer token lives in /etc/pi-remote.env on the server. Do not put it in the repo, arguments, or output of this command."