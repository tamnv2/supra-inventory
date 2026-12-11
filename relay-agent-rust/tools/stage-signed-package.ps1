# Prepare a signed independent v2 package on an authorized Windows signing runner.
# No publication, certificate provisioning or legacy channel modification.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$SourceSha,
    [Parameter(Mandatory)][string]$RuntimeArchive,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$RuntimeSha256,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ReleasePublicKey,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$PreviousDistribution
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$privateKey = $env:SUPRA_RUST_RELEASE_PRIVATE_PKCS8_HEX
Remove-Item Env:SUPRA_RUST_RELEASE_PRIVATE_PKCS8_HEX -ErrorAction SilentlyContinue
if ([string]::IsNullOrWhiteSpace($privateKey)) { throw 'Protected Rust release key unavailable' }
if (-not $IsWindows) { throw 'Windows signing runner required' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$repo = (Resolve-Path (Join-Path $root '..')).Path
$actualSource = (& git -C $repo rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $actualSource -cne $SourceSha) { throw 'Exact source mismatch' }
$dirty = @(& git -C $repo status --porcelain)
if ($LASTEXITCODE -ne 0 -or $dirty.Count -ne 0) { throw 'Clean exact checkout required' }
$pinSource = Get-Content -Raw -LiteralPath (Join-Path $root 'src/release_signing.rs')
$pin = [regex]::Match($pinSource,'(?m)^pub const RELEASE_PUBLIC_KEY:&str="([0-9a-f]{64})";\s*$')
if (-not $pin.Success -or $ReleasePublicKey -cne $pin.Groups[1].Value) { throw 'Unapproved Rust release public key' }
$window = Get-Content -Raw -LiteralPath (Join-Path $root 'src/agent_window.rs')
if ($window -notmatch '(?m)^const RELEASE_PARITY_READY:bool=true;\s*$') { throw 'RUST_RELEASE_PARITY_HELD' }
# Reuse only the existing Host14 archive at its observed digest; do not copy C# Host.
$approvedRuntimeSha = 'f7f758131e025eb367b4e97bda59d4bf7f5506fcc703bf862d000daf25d45af2'
if ($RuntimeSha256 -cne $approvedRuntimeSha) { throw 'Unapproved fixed runtime digest' }
$runtimeZip = (Resolve-Path -LiteralPath $RuntimeArchive).Path
if ((Get-FileHash -LiteralPath $runtimeZip -Algorithm SHA256).Hash.ToLowerInvariant() -cne $RuntimeSha256) { throw 'Fixed runtime digest mismatch' }
if ([string]::IsNullOrWhiteSpace($env:FIREBASE_API_KEY_BETA) -or $env:FIREBASE_API_KEY_BETA.Contains('__')) { throw 'Existing Firebase configuration required' }
$gateway = $null
if (-not [uri]::TryCreate($env:AGENT_LOG_GATEWAY_URL_BETA,[UriKind]::Absolute,[ref]$gateway) -or
    $gateway.Scheme -ne 'https' -or $gateway.Host -ne 'script.google.com' -or
    $gateway.AbsolutePath -notmatch '^/macros/s/[A-Za-z0-9_-]+/exec$' -or
    $gateway.Query -or $gateway.Fragment -or $gateway.UserInfo) { throw 'Existing protected gateway configuration required' }
# Protected key is provided via stdin to the signer, not inherited by Cargo.
function Sign-Statement([string]$kind,[string]$statement) {
    $file = Join-Path $work "$kind-statement.json"
    [IO.File]::WriteAllText($file,$statement,[Text.UTF8Encoding]::new($false))
    $signature = @($privateKey | & $signTool $kind $file $ReleasePublicKey)
    if ($LASTEXITCODE -ne 0 -or $signature.Count -ne 1 -or $signature[0] -cnotmatch '^[0-9a-f]{128}$') { throw 'Release signature verification failed' }
    return $signature[0]
}
function Build-Binary([string]$dir,[string]$target,[string]$bin) {
    Push-Location $dir
    try {
        & cargo build --locked --release --target-dir $target --bin $bin | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'Pinned native build failed' }
    } finally { Pop-Location }
    $file = Join-Path $target "release/$bin.exe"
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Expected native executable missing' }
    $file
}
function Test-PayloadPath([string]$name) {
    $parts = $name.Split('/')
    if ($name.Length -gt 512 -or $parts.Count -gt 12) { throw 'Runtime path outside installer policy' }
    foreach ($part in $parts) {
        if ($part.Length -gt 180 -or $part -cnotmatch '^[A-Za-z0-9_. -]+$' -or
            $part.EndsWith('.') -or $part.EndsWith(' ') -or
            $part.Split('.')[0] -match '^(|CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$') { throw 'Runtime path outside installer policy' }
    }
}
# Windows checkout may convert LF to CRLF. Match the exact version line
# in either representation, without accepting prerelease/suffix text.
$versionPattern = '(?m)^version = "(2\.[0-9]+\.[0-9]+)"\r?$'
foreach ($lineEnding in @([string][char]10, ([string][char]13 + [string][char]10))) {
    $sample = [regex]::Match(('version = "2.0.0"' + $lineEnding), $versionPattern)
    if (-not $sample.Success -or $sample.Groups[1].Value -cne '2.0.0') { throw 'Rust version line ending regression' }
    if ([regex]::IsMatch(('version = "2.0.0-beta"' + $lineEnding), $versionPattern)) { throw 'Rust prerelease version rejected' }
}
$match = [regex]::Match((Get-Content -Raw -LiteralPath (Join-Path $root 'Cargo.toml')), $versionPattern)
if (-not $match.Success) { throw 'Rust v2 version unavailable' }
$version = $match.Groups[1].Value
$v = $version.Split('.')
if (-not (Get-Content -Raw -LiteralPath (Join-Path $root 'src/update_channel.rs')).Contains("major:$($v[0]),minor:$($v[1]),patch:$($v[2])")) { throw 'OTA version mismatch' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $output) { throw 'Output already exists; never overwrite' }
$work = Join-Path ([IO.Path]::GetTempPath()) ("supra-rust-sign-" + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $work
$priorSigner = $env:SUPRA_RUST_RELEASE_PUBLIC_KEY
$priorStatement = $env:SUPRA_RUST_PAYLOAD_STATEMENT
$priorSignature = $env:SUPRA_RUST_PAYLOAD_SIGNATURE
try {
    $env:SUPRA_RUST_RELEASE_PUBLIC_KEY = $ReleasePublicKey
    Remove-Item Env:SUPRA_RUST_PAYLOAD_STATEMENT,Env:SUPRA_RUST_PAYLOAD_SIGNATURE -ErrorAction SilentlyContinue
    $signTool = Build-Binary $root (Join-Path $work 'agent-target') 'supra-release-sign'
    # Verify protected identity before building the distributed pair or setup.
    $keyCheck = @($privateKey | & $signTool 'check-key' $ReleasePublicKey)
    if ($LASTEXITCODE -ne 0 -or $keyCheck.Count -ne 0) { throw 'Protected Rust release key mismatch' }
    Write-Host 'RUST_RELEASE_KEY_MATCH_PASS'
    $agent = Build-Binary $root (Join-Path $work 'agent-target') 'supra-agent-rust'
    $hostExe = Build-Binary (Join-Path $root 'host') (Join-Path $work 'host-target') 'supra-agent-webview2-host-rust'
    $tree = Join-Path $work 'payload'
    $app = Join-Path $tree 'App'
    $null = New-Item -ItemType Directory -Path $app
    $stagedAgent = Join-Path $app 'SUPRA.Inventory.Agent.Rust.exe'
    $stagedHost = Join-Path $app 'SUPRA.Inventory.WebView2Host.Rust.exe'
    Copy-Item -LiteralPath $agent -Destination $stagedAgent
    Copy-Item -LiteralPath $hostExe -Destination $stagedHost
    $legacy = Join-Path $work 'verified-runtime-source'
    [IO.Compression.ZipFile]::ExtractToDirectory($runtimeZip,$legacy)
    $runtime = Join-Path $legacy 'runtime'
    $runtimeExe = Join-Path $runtime 'msedgewebview2.exe'
    if (-not (Test-Path -LiteralPath $runtimeExe -PathType Leaf) -or
        (Get-AuthenticodeSignature -LiteralPath $runtimeExe).Status -ne 'Valid') { throw 'Genuine signed fixed runtime required' }
    $all = @(Get-ChildItem -LiteralPath $runtime -Recurse -Force)
    if ($all.Count -eq 0 -or $all.Count -gt 19996) { throw 'Runtime entry bound exceeded' }
    $total = [int64]((Get-Item -LiteralPath $stagedAgent).Length + (Get-Item -LiteralPath $stagedHost).Length)
    foreach ($entry in $all) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Runtime reparse point rejected' }
        $relative = [IO.Path]::GetRelativePath($runtime,$entry.FullName).Replace('\','/')
        Test-PayloadPath ("Runtime/" + $relative)
        if (-not $entry.PSIsContainer) { $total += $entry.Length }
        if ($total -gt 2147483648) { throw 'Expanded payload bound exceeded' }
    }
    Move-Item -LiteralPath $runtime -Destination (Join-Path $tree 'Runtime')
    $dist = Join-Path $work 'dist'
    $null = New-Item -ItemType Directory -Path $dist
    $payload = Join-Path $dist 'agent-rust-payload.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($tree,$payload,[IO.Compression.CompressionLevel]::Optimal,$false)
    $payloadLength = (Get-Item -LiteralPath $payload).Length
    if ($payloadLength -le 0 -or $payloadLength -gt 1073741824) { throw 'Payload size outside OTA policy' }
    $payloadHash = (Get-FileHash -LiteralPath $payload -Algorithm SHA256).Hash.ToLowerInvariant()
    $payloadStatement = [ordered]@{
        schema_version=1; channel='agent-rust-v2'; tag="relay-agent-rust-v$version"; version=$version; source=$SourceSha
        payload_sha256=$payloadHash
        agent_sha256=(Get-FileHash -LiteralPath $stagedAgent -Algorithm SHA256).Hash.ToLowerInvariant()
        host_sha256=(Get-FileHash -LiteralPath $stagedHost -Algorithm SHA256).Hash.ToLowerInvariant()
    } | ConvertTo-Json -Compress
    $env:SUPRA_RUST_PAYLOAD_STATEMENT = $payloadStatement
    $env:SUPRA_RUST_PAYLOAD_SIGNATURE = Sign-Statement 'payload' $payloadStatement
    $setup = Build-Binary $root (Join-Path $work 'agent-target') 'supra-agent-setup'
    $stagedSetup = Join-Path $dist 'supra-agent-setup.exe'
    Copy-Item -LiteralPath $setup -Destination $stagedSetup
    $setupLength = (Get-Item -LiteralPath $stagedSetup).Length
    if ($setupLength -le 0 -or $setupLength -gt 67108864) { throw 'Setup size outside OTA policy' }
    $manifest = [ordered]@{
        schema_version=1; channel='agent-rust-v2'; tag="relay-agent-rust-v$version"; version=$version
        source=$SourceSha
        setup_sha256=(Get-FileHash -LiteralPath $stagedSetup -Algorithm SHA256).Hash.ToLowerInvariant()
        setup_size_bytes=$setupLength; payload_sha256=$payloadHash; payload_size_bytes=$payloadLength
    }
    $statement = $manifest | ConvertTo-Json -Compress
    $signature = Sign-Statement 'manifest' $statement
    [ordered]@{statement=$statement;signature=$signature} | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $dist 'agent-rust-latest.json') -Encoding utf8NoBOM
    # Read back the exact signed manifest and actual distribution bytes.
    & $signTool 'verify-dist' $dist $SourceSha
    if ($LASTEXITCODE -ne 0) { throw 'Signed distribution readback failed' }
    $isolated = Join-Path $work ('supra-rust-host-smoke-'+[guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $isolated
    $priorLocal = $env:LOCALAPPDATA
    try {
        $env:LOCALAPPDATA = $isolated
        $rustRoot = Join-Path $isolated 'SUPRA Inventory Agent Rust v2'
        $legacy = Join-Path $isolated 'SUPRA Inventory'
        $null = New-Item -ItemType Directory -Path $legacy
        [IO.File]::WriteAllText((Join-Path $legacy 'keep.txt'),'legacy sentinel')
        function Invoke-SignedSetup([string]$SetupPath=$stagedSetup) {
            $proc = Start-Process -FilePath $SetupPath -ArgumentList '--quiet' -PassThru
            if (-not $proc.WaitForExit(120000)) { try {$proc.Kill()} catch {}; throw 'Signed setup timed out' }
            if ($proc.ExitCode -ne 0) { throw 'Signed setup failed' }
        }
        if ($version -ceq '2.0.1') {
            if ([string]::IsNullOrWhiteSpace($PreviousDistribution)) { throw 'Verified previous distribution required' }
            $previous = (Resolve-Path -LiteralPath $PreviousDistribution).Path
            & $signTool 'verify-dist-version' $previous '424a5e258ed60a642fbc1a5b65c3a933073106bb' 'relay-agent-rust-v2.0.0'
            if ($LASTEXITCODE -ne 0) { throw 'Previous release signature/hash mismatch' }
            Invoke-SignedSetup (Join-Path $previous 'supra-agent-setup.exe')
            if ((Get-Item -LiteralPath (Join-Path $rustRoot 'App/SUPRA.Inventory.Agent.Rust.exe')).VersionInfo.FileVersion -notmatch '^2\.0\.0(?:\.0)?$') { throw 'Actual previous installed PE version mismatch' }
        } else { Invoke-SignedSetup }
        $data = Join-Path $rustRoot 'Data'
        $null = New-Item -ItemType Directory -Force -Path $data
        # Same JSON schema and CurrentUser/no-entropy DPAPI format used by
        # both immutable 2.0.0 and current windows_session.rs. Never use a
        # real account token or load this fixture into the live Agent.
        $session = [ordered]@{
            refresh_token='fixture-not-a-real-token';firebase_uid='fixture-uid';app_user_id='fixture-user'
            login_name='fixture-login';role='INVENTORY';base_role='INVENTORY'
        } | ConvertTo-Json -Compress
        $plain = [Text.Encoding]::UTF8.GetBytes($session)
        $cipher = [Security.Cryptography.ProtectedData]::Protect($plain,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
        [IO.File]::WriteAllBytes((Join-Path $data 'session.bin'),$cipher)
        $profile = Join-Path $rustRoot 'ConfirmBrowser/webview2-fixed-profile'
        $logs = Join-Path $rustRoot 'Logs'
        $null = New-Item -ItemType Directory -Force -Path $profile,$logs
        $fixture = [ordered]@{
            'Data/agent-instance-id.txt'='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
            'Data/theme-choice.txt'='DARK'
            'Data/agent-role-hints.json'='{"fixture":true}'
            'Data/exit-verifier.bin'='synthetic-fixture-not-a-verifier'
            'Data/agent-log-upload-checkpoint.txt'='synthetic-log-checkpoint'
            'Data/browser-storage-root.txt'='synthetic-storage-setting'
            'ConfirmBrowser/webview2-fixed-profile/fixture-profile.txt'='synthetic-profile'
            'Logs/fixture.log'='synthetic-log'
        }
        foreach ($name in $fixture.Keys) { [IO.File]::WriteAllText((Join-Path $rustRoot $name),$fixture[$name]) }
        $before=@{}
        foreach ($name in @('Data/session.bin')+@($fixture.Keys)) { $before[$name]=(Get-FileHash -LiteralPath (Join-Path $rustRoot $name) -Algorithm SHA256).Hash }
        Invoke-SignedSetup
        foreach ($name in $before.Keys) {
            if ((Get-FileHash -LiteralPath (Join-Path $rustRoot $name) -Algorithm SHA256).Hash -cne $before[$name]) { throw 'Independent local data preservation failed' }
        }
        $decoded=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes((Join-Path $data 'session.bin')),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
        if ([Text.Encoding]::UTF8.GetString($decoded) -cne $session) { throw 'DPAPI upgrade preservation failed' }
        # The separate Host smoke requires an empty isolated profile and no
        # storage override. Remove only these two synthetic fixtures AFTER
        # verifying their exact preservation, never from a real installation.
        Remove-Item -LiteralPath (Join-Path $profile 'fixture-profile.txt')
        Remove-Item -LiteralPath $profile
        Remove-Item -LiteralPath (Join-Path $data 'browser-storage-root.txt')
        if ($version -ceq '2.0.1') { Write-Host 'SIGNED_200_TO_201_INSTALL_AND_DPAPI_FIXTURE_PASS__NOT_LIVE_OTA' }
        $proof = $payloadStatement | ConvertFrom-Json
        $expected = @{
            'App/SUPRA.Inventory.Agent.Rust.exe' = $proof.agent_sha256
            'App/SUPRA.Inventory.WebView2Host.Rust.exe' = $proof.host_sha256
        }
        foreach ($name in $expected.Keys) {
            if ((Get-FileHash -LiteralPath (Join-Path $rustRoot $name) -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected[$name]) { throw 'Installed native pair hash mismatch' }
        }
        if ((Get-Content -Raw (Join-Path $legacy 'keep.txt')) -cne 'legacy sentinel') { throw 'Install isolation failed' }
        $installedRuntime = Join-Path $rustRoot 'Runtime/msedgewebview2.exe'
        if ((Get-AuthenticodeSignature -LiteralPath $installedRuntime).Status -ne 'Valid') { throw 'Installed runtime signature mismatch' }
        $installedAgent = Join-Path $rustRoot 'App/SUPRA.Inventory.Agent.Rust.exe'
        $hostSmoke = Start-Process -FilePath $installedAgent -ArgumentList '--offline-host-smoke' -PassThru
        if (-not $hostSmoke.WaitForExit(150000)) { try {$hostSmoke.Kill()} catch {}; throw 'Signed native Host migration smoke timed out' }
        if ($hostSmoke.ExitCode -ne 0) { throw ('Signed native Host runtime smoke failed; stage=' + $hostSmoke.ExitCode) }
        Write-Host 'SIGNED_SETUP_INSTALL_REINSTALL_AND_REAL_FIXED_HOST_SMOKE_PASS'
    } finally { $env:LOCALAPPDATA = $priorLocal }
    # No publication; mixed-fleet and release gates remain.
    Move-Item -LiteralPath $dist -Destination $output
    Write-Host 'SIGNED_RUST_PACKAGE_STAGED__INSTALL_OTA_RELEASE_GATES_REMAIN'
} finally {
    $env:SUPRA_RUST_RELEASE_PUBLIC_KEY = $priorSigner
    $env:SUPRA_RUST_PAYLOAD_STATEMENT = $priorStatement
    $env:SUPRA_RUST_PAYLOAD_SIGNATURE = $priorSignature
    $privateKey = $null
    Remove-Item -LiteralPath $work -Recurse -Force
}
