# D173 E511: record only actual offline Windows smoke observations.
# No provider access, login, production installation, or release authorization.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{40}$')][string]$SourceSha,
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{40}$')][string]$BaseSha,
    [Parameter(Mandatory=$true)][long]$NativeRun,
    [Parameter(Mandatory=$true)][long]$OperationalRegressionRun,
    [Parameter(Mandatory=$true)][string]$AgentArtifactDirectory,
    [Parameter(Mandatory=$true)][string]$HostArtifactDirectory,
    [Parameter(Mandatory=$true)][string]$RuntimeArchive,
    [switch]$DisposableVm
)
$ErrorActionPreference = 'Stop'
if (-not $DisposableVm -or $NativeRun -le 0 -or $OperationalRegressionRun -le 0) {
    throw 'Approved disposable Windows VM and exact run IDs required'
}
$repo = Join-Path $PSScriptRoot '../..'
$head = (git -C $repo rev-parse HEAD)
if ($LASTEXITCODE -ne 0 -or $head -cne $SourceSha) { throw 'Exact checkout required' }
$dirty = (git -C $repo status --porcelain --untracked-files=no)
if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Clean tracked checkout required' }
$record = Get-Content -Raw (Join-Path $PSScriptRoot '../WINDOWS_PARITY_EVIDENCE.example.json') | ConvertFrom-Json
$record.source_head = $SourceSha
$record.base_sha = $BaseSha
$record.native_run = $NativeRun
$record.operational_regression_run = $OperationalRegressionRun
$record.provenance = 'CALLER_RECORDED_RUN_IDS__LOCAL_MANIFEST_AND_PIN_VALIDATION_ONLY'
$record.windows_version = [Environment]::OSVersion.Version.ToString()

function Get-VerifiedHash([string]$Directory,[string]$Name) {
    $manifest = (Get-Content -Raw -LiteralPath (Join-Path $Directory 'SHA256SUMS.txt')).Trim()
    $pattern = '^([0-9a-fA-F]{64})\s+\*?' + [regex]::Escape($Name) + '$'
    if ($manifest -notmatch $pattern) { throw 'Artifact manifest mismatch' }
    $expected = $Matches[1].ToLowerInvariant()
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Directory $Name)).Hash.ToLowerInvariant()
    if ($actual -cne $expected) { throw 'Artifact digest mismatch' }
    return $actual
}
function Invoke-Smoke([string]$Exe,[string]$Argument,[int]$TimeoutMs,$Observation) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $process = $null
    try {
        $process = Start-Process -FilePath $Exe -ArgumentList $Argument -WorkingDirectory (Split-Path -Parent $Exe) -PassThru
        if (-not $process.WaitForExit($TimeoutMs)) {
            try { $process.Kill() } catch {}
            $Observation.actual = 'TIMEOUT'
            throw 'Smoke timeout'
        }
        $Observation.exit_code = $process.ExitCode
        $Observation.actual = 'EXIT_' + $process.ExitCode
        if ($process.ExitCode -ne 0) { throw 'Smoke failed' }
        $Observation.status = 'PASS'
    } finally {
        $timer.Stop()
        $Observation.elapsed_ms = $timer.ElapsedMilliseconds
        if ($null -ne $process) { $process.Dispose() }
    }
}
$phase = 'artifact_checksum'
$failed = $false
# Match the existing Rust offline_host_smoke admission boundary; do not weaken it.
$base = Join-Path ([IO.Path]::GetTempPath()) ('supra-rust-host-smoke-' + [guid]::NewGuid().ToString('N'))
$prior = $env:LOCALAPPDATA
try {
    $agentName = 'supra-agent-rust.exe'
    $hostName = 'supra-agent-webview2-host-rust.exe'
    $record.artifact_sha256.agent = Get-VerifiedHash $AgentArtifactDirectory $agentName
    $record.artifact_sha256.host = Get-VerifiedHash $HostArtifactDirectory $hostName
    $zip = (Resolve-Path -LiteralPath $RuntimeArchive).Path
    $record.artifact_sha256.fixed_runtime_archive = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
    if ($record.artifact_sha256.fixed_runtime_archive -cne 'f7f758131e025eb367b4e97bda59d4bf7f5506fcc703bf862d000daf25d45af2') { throw 'Unapproved fixed runtime archive' }
    $null = New-Item -ItemType Directory -Path $base
    $unpack = Join-Path $base 'unpack'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip,$unpack)
    $root = Join-Path $base 'SUPRA Inventory Agent Rust v2'
    $app = Join-Path $root 'App'
    $null = New-Item -ItemType Directory -Path $app -Force
    Move-Item -LiteralPath (Join-Path $unpack 'runtime') -Destination (Join-Path $root 'Runtime')
    if ((Get-AuthenticodeSignature -LiteralPath (Join-Path $root 'Runtime/msedgewebview2.exe')).Status -ne 'Valid') { throw 'Genuine fixed runtime required' }
    $installedAgent = Join-Path $app 'SUPRA.Inventory.Agent.Rust.exe'
    Copy-Item -LiteralPath (Join-Path $AgentArtifactDirectory $agentName) -Destination $installedAgent
    Copy-Item -LiteralPath (Join-Path $HostArtifactDirectory $hostName) -Destination (Join-Path $app 'SUPRA.Inventory.WebView2Host.Rust.exe')
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $installedAgent).Hash.ToLowerInvariant() -cne $record.artifact_sha256.agent -or
        (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $app 'SUPRA.Inventory.WebView2Host.Rust.exe')).Hash.ToLowerInvariant() -cne $record.artifact_sha256.host) { throw 'Staged artifact mismatch' }
    $record.scenarios.artifact_checksum.actual = 'LOCAL_MANIFESTS_AND_APPROVED_RUNTIME_MATCH'
    $record.scenarios.artifact_checksum.status = 'PASS'
    $env:LOCALAPPDATA = $base
    $phase = 'startup_smoke'
    Invoke-Smoke $installedAgent '--startup-smoke' 20000 $record.scenarios.startup_smoke
    $phase = 'offline_host_smoke'
    Invoke-Smoke $installedAgent '--offline-host-smoke' 150000 $record.scenarios.offline_host_smoke
} catch {
    $failed = $true
    $observation = $record.scenarios.$phase
    $observation.status = 'FAIL'
    if ($null -eq $observation.actual) { $observation.actual = 'EXECUTION_OR_VALIDATION_FAILED' }
    $record.blockers += ('LOCAL_' + $phase.ToUpperInvariant() + '_FAILED')
} finally {
    $env:LOCALAPPDATA = $prior
    if (Test-Path -LiteralPath $base) {
        Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $base) {
            $failed = $true
            $record.blockers += 'ISOLATED_TEMP_CLEANUP_FAILED'
        }
    }
}
$record.blockers += 'FULL_CLIENT_OPERATIONAL_AND_MIXED_FLEET_NOT_ESTABLISHED_BY_THIS_COLLECTOR'
$record | ConvertTo-Json -Depth 12
if ($failed) { exit 1 }
