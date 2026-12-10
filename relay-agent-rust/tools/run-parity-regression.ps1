# D173 E508: run exact-source isolated regression lanes, not a release gate.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][ValidateSet('operational','mixed')][string]$Lane)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    function Assert-Source([string]$Path,[string]$Blob) {
        $actual = (git hash-object -- $Path).Trim()
        if ($LASTEXITCODE -ne 0 -or $actual -cne $Blob) { throw "Pinned v195 source mismatch: $Path" }
    }
    function Invoke-Cargo([string[]]$Arguments) {
        & cargo @Arguments
        if ($LASTEXITCODE -ne 0) { throw "Cargo regression failed" }
    }
    function Build-Fixture([string]$Source,[string]$Adapter,[string]$Name) {
        $csc = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
        if (-not (Test-Path -LiteralPath $csc -PathType Leaf)) { throw 'Legacy compiler unavailable' }
        $dir = New-Item -ItemType Directory -Force -Path 'target/ci-e508-fixtures'
        $exe = Join-Path $dir.FullName $Name
        & $csc /nologo /target:exe /reference:System.Web.Extensions.dll "/out:$exe" (Resolve-Path $Source).Path (Resolve-Path $Adapter).Path
        if ($LASTEXITCODE -ne 0) { throw 'Exact v195 fixture build failed' }
        return $exe
    }
    if ($Lane -eq 'operational') {
        Assert-Source '../relay-agent/FirestoreAgentLeaderCoordinator.cs' 'b643a6b4ecb982b3c45b009c306c852bb3c584d0'
        Assert-Source '../relay-agent/FirestoreConfirmationTransport.cs' 'acb8192c72f0212599565d4a834f03430df0bb6a'
        Assert-Source '../relay-agent/FirestoreD157Realtime.cs' '04d9d5990f7d1f1f0c853165bb3a935c47aaf5c3'
        Assert-Source '../relay-agent/FirestoreQuotaGuard.cs' '519e497d692768a64f46bfaa269df967132d2ea6'
        Assert-Source '../relay-agent/FirestoreHttpTransport.cs' 'e4f4c5503ffcd2232e42b94d773ce50558721a27'
        Invoke-Cargo @('test','--locked','--test','operational_contract')
        # Existing actual runtime regressions, not substitute transport implementations.
        foreach ($filter in @('windows_http::tests','windows_realtime::tests','windows_cdp::tests','confirm_authority::tests','session_lifecycle::tests','usage_guard::tests')) {
            Invoke-Cargo @('test','--locked','--lib',$filter)
        }
        $env:SUPRA_CI_LEGACY_QUOTA_FIXTURE = Build-Fixture '../relay-agent/FirestoreQuotaGuard.cs' 'tests/legacy-quota-fixture.cs' 'legacy-quota.exe'
        try { Invoke-Cargo @('test','--locked','--test','mixed_usage_audit','--','--ignored','--exact','actual_v195_rust_quota_audit') }
        finally { Remove-Item Env:SUPRA_CI_LEGACY_QUOTA_FIXTURE -ErrorAction SilentlyContinue }
    } else {
        Assert-Source '../relay-agent/FirestoreAgentSessionGate.cs' 'b9dbbe956928bf2f9fbce846a6ddcafdd3aa7269'
        Assert-Source '../relay-agent/FirestoreAgentLeaderCoordinator.cs' 'b643a6b4ecb982b3c45b009c306c852bb3c584d0'
        Assert-Source '../relay-agent/FirestoreAgentSync.cs' '9b44df79f3a8be42013c2a8e9253907c6da8c9ff'
        Assert-Source '../relay-agent/D167SkuCoordinator.cs' 'f4658c155c7bc28d2e3e111c7944ccda205d16be'
        Invoke-Cargo @('test','--locked','--test','mixed_generation')
        foreach ($filter in @('ha_runtime::tests','windows_runtime::picker_convergence_tests','confirm_queue::tests','sku_coordinator::transaction_tests')) {
            Invoke-Cargo @('test','--locked','--lib',$filter)
        }
        $env:SUPRA_CI_LEGACY_SESSION_FIXTURE = Build-Fixture '../relay-agent/FirestoreAgentSessionGate.cs' 'tests/legacy-session-fixture.cs' 'legacy-session.exe'
        try { Invoke-Cargo @('test','--locked','--test','mixed_session','--','--ignored','--exact','actual_v195_rust_shared_session_cas') }
        finally { Remove-Item Env:SUPRA_CI_LEGACY_SESSION_FIXTURE -ErrorAction SilentlyContinue }
    }
    Write-Host "E508 $Lane isolated regression completed; NOT full operational/mixed-fleet release evidence."
} finally { Pop-Location }
