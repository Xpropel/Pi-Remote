# Update only the viewer on an existing private Linux relay.
# .\deploy-web.ps1 -Server private-relay [-ViewerBase https://viewer.example/]
# .\deploy-web.ps1 -Server private-relay -Rollback
# .\deploy-web.ps1 -Plan
[CmdletBinding()]
param(
    [string]$Server,
    [string]$ViewerBase,
    [switch]$Plan,
    [switch]$Rollback,
    [switch]$Recover,
    [switch]$Help
)
$ErrorActionPreference = 'Stop'
$client = Join-Path $PSScriptRoot 'lib/web-deploy.cjs'
$options = @()
if ($PSBoundParameters.ContainsKey('Server')) { $options += "--server=$Server" }
if ($PSBoundParameters.ContainsKey('ViewerBase')) { $options += "--viewer-base=$ViewerBase" }
if ($Plan) { $options += '--plan' }
if ($Rollback) { $options += '--rollback' }
if ($Recover) { $options += '--recover' }
if ($Help) { $options += '--help' }
& node $client @options
if ($LASTEXITCODE -ne 0) { throw "Viewer operation failed (exit $LASTEXITCODE)." }
