# Initial versioned Rust release and independent manifest channel only.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$SourceSha,
    [Parameter(Mandatory)][string]$Distribution,
    [Parameter(Mandatory)][string]$Verifier
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if ($env:GITHUB_REPOSITORY -cne 'tamnv2/supra-inventory' -or $env:GITHUB_REF -cne 'refs/heads/main' -or $env:GITHUB_SHA -cne $SourceSha) { throw 'Protected main identity required' }
$root=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
& python (Join-Path $PSScriptRoot 'check-protected-release.py')
if ($LASTEXITCODE -ne 0) { throw 'Release gate denied' }
$dist=(Resolve-Path -LiteralPath $Distribution).Path
$verify=(Resolve-Path -LiteralPath $Verifier).Path
$repo='tamnv2/supra-inventory'
$receipt=Get-Content -Raw (Join-Path $root 'ops/d173-rust-v2-release-authorization.json') | ConvertFrom-Json
$version=[string]$receipt.target_version
if ($version -notin @('2.0.0','2.0.1')) { throw 'Unexpected Rust release version' }
$tag="relay-agent-rust-v$version"
$channel='agent-rust-v2'
$names=@('supra-agent-setup.exe','agent-rust-payload.zip','agent-rust-latest.json')
function Run-Gh([string[]]$arguments) {
    & gh @arguments
    if ($LASTEXITCODE -ne 0) { throw 'GitHub release operation failed; no automatic overwrite or deletion' }
}
function Assert-TagAbsent([string]$name) {
    # A failure other than a verified 404 is never treated as absence.
    $response=Invoke-WebRequest -Uri "https://api.github.com/repos/$repo/releases/tags/$name" -Headers @{
        Authorization="Bearer $env:GH_TOKEN"; Accept='application/vnd.github+json'
    } -SkipHttpErrorCheck -MaximumRedirection 0
    if ([int]$response.StatusCode -ne 404) { throw 'Release tag exists or cannot prove absence' }
    & git -C $root ls-remote --exit-code --tags origin "refs/tags/$name" | Out-Null
    if ($LASTEXITCODE -ne 2) { throw 'Git tag exists or cannot prove absence' }
}
function Check-Dist([string]$dir) {
    & $verify 'verify-dist' $dir $SourceSha
    if ($LASTEXITCODE -ne 0) { throw 'Signed distribution mismatch' }
}
Check-Dist $dist
Assert-TagAbsent $tag
if ($version -ceq '2.0.0') { Assert-TagAbsent $channel }
$work=Join-Path $env:RUNNER_TEMP ('rust-release-readback-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $work
try {
    # Before creating any 201 release, verify the immutable prior signed release
    # and the exact currently advertised manifest. No overwrite/delete.
    $priorSource='424a5e258ed60a642fbc1a5b65c3a933073106bb'
    $manifestName='agent-rust-latest.json'
    $backupName='agent-rust-latest.2.0.0.backup.json'
    $pendingName='agent-rust-latest.2.0.1.pending.json'
    function Read-Channel {
        $raw=& gh api "repos/$repo/releases/tags/$channel"
        if ($LASTEXITCODE -ne 0) { throw 'Cannot read Rust channel' }
        $c=$raw | ConvertFrom-Json
        if ($c.tag_name -cne $channel -or $c.draft -or $c.target_commitish -cne $priorSource) { throw 'Unexpected Rust channel identity' }
        return $c
    }
    function Rename-ChannelAsset([long]$assetId,[string]$name) {
        if ($assetId -le 0 -or $name -cnotin @($manifestName,$backupName,$pendingName)) { throw 'Invalid asset rename' }
        & gh api --method PATCH "repos/$repo/releases/assets/$assetId" -f "name=$name" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Rust channel rename failed' }
    }
    $priorId=0L
    if ($version -ceq '2.0.1') {
        $prior=Join-Path $env:RUNNER_TEMP 'rust-previous-dist'
        & $verify 'verify-dist-version' $prior $priorSource 'relay-agent-rust-v2.0.0'
        if ($LASTEXITCODE -ne 0) { throw 'Prior signed distribution mismatch' }
        $c=Read-Channel
        $old=@($c.assets | Where-Object { $_.name -ceq $manifestName })
        if ($old.Count -ne 1 -or @($c.assets | Where-Object { $_.name -cin @($backupName,$pendingName) }).Count -ne 0) { throw 'Rust channel requires explicit recovery; no overwrite' }
        $priorId=[long]$old[0].id
        $priorChannel=Join-Path $work 'prior-channel'
        Run-Gh @('release','download',$channel,'--repo',$repo,'--pattern',$manifestName,'--dir',$priorChannel)
        if ((Get-FileHash (Join-Path $priorChannel $manifestName)).Hash -cne (Get-FileHash (Join-Path $prior $manifestName)).Hash) { throw 'Current channel is not verified 200 manifest' }
    }
    $assets=@($names | ForEach-Object { Join-Path $dist $_ })
    Run-Gh (@('release','create',$tag)+$assets+@('--repo',$repo,'--target',$SourceSha,'--title',"SUPRA Inventory Agent Rust $version",'--notes','Independent Rust installation. C# v195 is unchanged. FIELD and OWNER acceptance pending.','--draft','--prerelease'))
    $readback=Join-Path $work 'version'
    Run-Gh @('release','download',$tag,'--repo',$repo,'--pattern','supra-agent-setup.exe','--pattern','agent-rust-payload.zip','--pattern','agent-rust-latest.json','--dir',$readback)
    Check-Dist $readback
    foreach ($name in $names) {
        if ((Get-FileHash (Join-Path $readback $name)).Hash -cne (Get-FileHash (Join-Path $dist $name)).Hash) { throw 'Versioned asset drift' }
    }
    Run-Gh @('release','edit',$tag,'--repo',$repo,'--draft=false','--prerelease')
    # The version release must be verified before advertising it in OTA.
    $meta=(& gh release view $tag --repo $repo --json tagName,targetCommitish,isDraft) | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $meta.tagName -cne $tag -or $meta.targetCommitish -cne $SourceSha -or $meta.isDraft) { throw 'Version release identity mismatch' }
    if ($version -ceq '2.0.0') {
        Assert-TagAbsent $channel
        Run-Gh @('release','create',$channel,(Join-Path $dist 'agent-rust-latest.json'),'--repo',$repo,'--target',$SourceSha,'--title','SUPRA Agent Rust independent update channel','--notes','Independent Rust 2.x channel only.','--draft','--prerelease')
        $channelReadback=Join-Path $work 'channel'
        Run-Gh @('release','download',$channel,'--repo',$repo,'--pattern','agent-rust-latest.json','--dir',$channelReadback)
        if ((Get-FileHash (Join-Path $channelReadback 'agent-rust-latest.json')).Hash -cne (Get-FileHash (Join-Path $dist 'agent-rust-latest.json')).Hash) { throw 'Channel manifest mismatch' }
        Run-Gh @('release','edit',$channel,'--repo',$repo,'--draft=false','--prerelease')
    } else {
        $pendingFile=Join-Path $work $pendingName
        Copy-Item -LiteralPath (Join-Path $dist $manifestName) -Destination $pendingFile
        Run-Gh @('release','upload',$channel,$pendingFile,'--repo',$repo)
        $pendingReadback=Join-Path $work 'pending'
        Run-Gh @('release','download',$channel,'--repo',$repo,'--pattern',$pendingName,'--dir',$pendingReadback)
        if ((Get-FileHash (Join-Path $pendingReadback $pendingName)).Hash -cne (Get-FileHash (Join-Path $dist $manifestName)).Hash) { throw 'Pending manifest readback mismatch; old channel unchanged' }
        $c=Read-Channel
        $old=@($c.assets | Where-Object { $_.name -ceq $manifestName })
        $pending=@($c.assets | Where-Object { $_.name -ceq $pendingName })
        if ($old.Count -ne 1 -or [long]$old[0].id -ne $priorId -or $pending.Count -ne 1 -or @($c.assets | Where-Object { $_.name -ceq $backupName }).Count -ne 0) { throw 'Channel changed concurrently; no rename' }
        $pendingId=[long]$pending[0].id
        try {
            # GitHub does not offer an atomic same-name asset swap. Keep the
            # old signed bytes as backup; clients fail closed during the short gap.
            Rename-ChannelAsset $priorId $backupName
            Rename-ChannelAsset $pendingId $manifestName
            $check=Read-Channel
            $current=@($check.assets | Where-Object { $_.name -ceq $manifestName })
            $backup=@($check.assets | Where-Object { $_.name -ceq $backupName })
            if ($current.Count -ne 1 -or [long]$current[0].id -ne $pendingId -or $backup.Count -ne 1 -or [long]$backup[0].id -ne $priorId) { throw 'Channel switch identity mismatch' }
            $switchReadback=Join-Path $work 'switch'
            Run-Gh @('release','download',$channel,'--repo',$repo,'--pattern',$manifestName,'--dir',$switchReadback)
            if ((Get-FileHash (Join-Path $switchReadback $manifestName)).Hash -cne (Get-FileHash (Join-Path $dist $manifestName)).Hash) { throw 'New channel manifest mismatch' }
        } catch {
            # Compensate only for the two known asset IDs, never delete data
            # or overwrite an unknown asset. A failed compensation is a HOLD.
            $c=Read-Channel
            $old=@($c.assets | Where-Object { [long]$_.id -eq $priorId })
            $new=@($c.assets | Where-Object { [long]$_.id -eq $pendingId })
            if ($old.Count -ne 1 -or $new.Count -ne 1) { throw 'Channel recovery requires manual verified asset reconciliation' }
            if ($new[0].name -ceq $manifestName) { Rename-ChannelAsset $pendingId $pendingName }
            if ($old[0].name -ceq $backupName) { Rename-ChannelAsset $priorId $manifestName }
            $restored=Read-Channel
            $restoredOld=@($restored.assets | Where-Object { $_.name -ceq $manifestName })
            if ($restoredOld.Count -ne 1 -or [long]$restoredOld[0].id -ne $priorId) { throw 'Rust channel rollback not verified' }
            throw 'Rust 201 publication failed; prior channel asset identity restored'
        }
    }
    $public=Join-Path $work 'public'
    Run-Gh @('release','download',$channel,'--repo',$repo,'--pattern','agent-rust-latest.json','--dir',$public)
    if ((Get-FileHash (Join-Path $public 'agent-rust-latest.json')).Hash -cne (Get-FileHash (Join-Path $dist 'agent-rust-latest.json')).Hash) { throw 'Published channel manifest mismatch' }
    foreach ($name in @('supra-agent-setup.exe','agent-rust-payload.zip')) {
        Run-Gh @('release','download',$tag,'--repo',$repo,'--pattern',$name,'--dir',$public)
    }
    Check-Dist $public
    Write-Host "RUST_RELEASE_$version SIGNATURE_AND_ASSET_READBACK_PASS__FIELD_OWNER_PENDING"
} finally { Remove-Item -LiteralPath $work -Recurse -Force }
