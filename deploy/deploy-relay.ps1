# Update a private Pi Remote relay over SSH using the same installer as Bash.
# powershell -ExecutionPolicy Bypass -File deploy\deploy-relay.ps1 -Server user@host
# Add -Rollback to restore the last confirmed code and service definition.
param(
  [string]$Server = "",
  [switch]$Rollback
)
$ErrorActionPreference = "Stop"
if ($Server -notmatch '^([a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$' -or $Server -match 'your-server-ip|[\r\n]') {
  throw "Provide -Server user@host or a configured SSH alias."
}
$root = [IO.Path]::GetDirectoryName($PSScriptRoot)
$relay = [IO.Path]::Combine($root, "relay")
$sshOptions = @("-o", "StrictHostKeyChecking=yes", "-o", "UserKnownHostsFile=./known_hosts")
function Read-ReleaseItem([string]$Path) {
  $item = [IO.FileInfo]::new($Path)
  if (-not $item.Exists -or $item.Length -eq 0 -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Expected an ordinary, non-empty file in the release."
  }
  return $item.FullName
}
$runner = Read-ReleaseItem ([IO.Path]::Combine($PSScriptRoot, "lib/relay-release.sh"))
$scriptText = [IO.File]::ReadAllText($runner) -replace "`r", ""
function Invoke-RelayPhase([string]$Command) {
  # Windows PowerShell adds CRLF to stdin. Normalize it before Bash reads
  # the script. Only fixed verbs, a random file name and hex digest enter
  # the command. Private settings stay on the server.
  $scriptText | & ssh @sshOptions $Server "tr -d '\r' | bash -s -- $Command"
  if ($LASTEXITCODE -ne 0) { throw "Relay deployment failed. Check the preceding server diagnostics." }
}
function Invoke-RelayTransport([scriptblock]$Action) {
  # OpenSSH separates trust files at spaces. Resolve ./known_hosts from
  # one fixed directory throughout preflight, transfer and installation.
  Push-Location -LiteralPath $PSScriptRoot
  try { & $Action } finally { Pop-Location }
}
if ($Rollback) {
  Invoke-RelayTransport { Invoke-RelayPhase "rollback" }
  Write-Host "DONE. Restored the previous relay and service definition."
  exit 0
}

$unitPath = Read-ReleaseItem ([IO.Path]::Combine($PSScriptRoot, "pi-remote.service"))
$unit = [IO.File]::ReadAllText($unitPath) -replace "`r", ""
# A quoted assignment may follow a systemd line continuation. Check
# every assignment in the bytes we are about to package.
if ($unit -match 'PI_REMOTE_((ADMIN|LOCAL|VIEWER)_TOKEN|PERSIST_TRANSCRIPTS)[ \t]*=') {
  throw "Refusing to upload a service with embedded credentials or a persistence override."
}
$manifest = Read-ReleaseItem ([IO.Path]::Combine($PSScriptRoot, "relay-files.txt"))
$files = [IO.File]::ReadAllLines($manifest)
$nonce = [guid]::NewGuid().ToString("N")
$tmp = [IO.Path]::Combine([IO.Path]::GetTempPath(), "pi-relay-$nonce")
$stage = [IO.Path]::Combine($tmp, "relay")
[void][IO.Directory]::CreateDirectory($stage)
try {
  foreach ($name in $files) {
    if ($name -cnotmatch '^([A-Za-z0-9_-]+/)*[A-Za-z0-9_][-A-Za-z0-9._]*\.(js|mjs|cjs)$' -and $name -cne "protocol.json") {
      throw "Invalid release path in deploy/relay-files.txt"
    }
    $source = Read-ReleaseItem ([IO.Path]::Combine($relay, $name))
    $parent = [IO.FileInfo]::new($source).Directory
    while ($parent -and $parent.FullName -ne $root) {
      if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked directory in the release." }
      $parent = $parent.Parent
    }
    if (-not $parent) { throw "Source outside the release tree." }
    $dest = [IO.Path]::Combine($stage, $name)
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
    [IO.File]::Copy($source, $dest, $false)
  }
  foreach ($name in @("server.js", "store.js", "index.js", "protocol.json", "api/contract.mjs", "catalogWorker.js", "store/codec.js")) {
    [void](Read-ReleaseItem ([IO.Path]::Combine($stage, $name)))
  }
  if (-not $unit.EndsWith("`n")) { $unit += "`n" }
  [IO.File]::WriteAllText([IO.Path]::Combine($tmp, "pi-remote.service"), $unit, [Text.UTF8Encoding]::new($false))
  $archive = [IO.Path]::Combine($tmp, "release.tgz")
  & tar -czf $archive -C $tmp relay pi-remote.service
  if ($LASTEXITCODE -ne 0) { throw "Could not create the relay archive." }
  $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
  $upload = ".pi-remote-$nonce.tgz"
  Invoke-RelayTransport {
    Invoke-RelayPhase "preflight"
    Write-Host "Uploading $($files.Length) relay files and the service definition in one archive"
    try {
      & scp -q @sshOptions $archive "${Server}:$upload"
      if ($LASTEXITCODE -ne 0) { throw "Transfer failed." }
    } catch {
      try {
        Invoke-RelayPhase "discard $upload"
      } catch {
        Write-Warning "Check for a partial upload named $upload in the remote home directory."
      }
      throw "Upload failed. The installation is unchanged."
    }
    Invoke-RelayPhase "install $upload $hash"
  }
  Write-Host "DONE. Relay updated and verified."
  Write-Host "Rollback with deploy\deploy-relay.ps1 -Server $Server -Rollback"
} finally {
  # Delete the private staging tree without walking every file through
  # the PowerShell provider. Windows may need -Force for read-only copies.
  try {
    [IO.Directory]::Delete($tmp, $true)
  } catch {
    Remove-Item -LiteralPath $tmp -Recurse -Force
  }
}
