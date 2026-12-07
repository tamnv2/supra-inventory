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
$tag='relay-agent-rust-v2.0.0'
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
Assert-TagAbsent $channel
$work=Join-Path $env:RUNNER_TEMP ('rust-release-readback-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $work
try {
    $assets=@($names | ForEach-Object { Join-Path $dist $_ })
    Run-Gh (@('release','create',$tag)+$assets+@('--repo',$repo,'--target',$SourceSha,'--title','SUPRA Inventory Agent Rust 2.0.0','--notes','Independent initial Rust installation. C# v195 is unchanged. FIELD and OWNER acceptance pending.','--draft','--prerelease'))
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
    Assert-TagAbsent $channel
    Run-Gh @('release','create',$channel,(Join-Path $dist 'agent-rust-latest.json'),'--repo',$repo,'--target',$SourceSha,'--title','SUPRA Agent Rust independent update channel','--notes','Independent Rust 2.x channel only.','--draft','--prerelease')
    $channelReadback=Join-Path $work 'channel'
    Run-Gh @('release','download',$channel,'--repo',$repo,'--pattern','agent-rust-latest.json','--dir',$channelReadback)
    if ((Get-FileHash (Join-Path $channelReadback 'agent-rust-latest.json')).Hash -cne (Get-FileHash (Join-Path $dist 'agent-rust-latest.json')).Hash) { throw 'Channel manifest mismatch' }
    Run-Gh @('release','edit',$channel,'--repo',$repo,'--draft=false','--prerelease')
    $public=Join-Path $work 'public'
    Run-Gh @('release','download',$channel,'--repo',$repo,'--pattern','agent-rust-latest.json','--dir',$public)
    if ((Get-FileHash (Join-Path $public 'agent-rust-latest.json')).Hash -cne (Get-FileHash (Join-Path $dist 'agent-rust-latest.json')).Hash) { throw 'Published channel manifest mismatch' }
    foreach ($name in @('supra-agent-setup.exe','agent-rust-payload.zip')) {
        Run-Gh @('release','download',$tag,'--repo',$repo,'--pattern',$name,'--dir',$public)
    }
    Check-Dist $public
    Write-Host 'RUST_INITIAL_RELEASE_SIGNATURE_AND_ASSET_READBACK_PASS__FIELD_OWNER_PENDING'
} finally { Remove-Item -LiteralPath $work -Recurse -Force }
