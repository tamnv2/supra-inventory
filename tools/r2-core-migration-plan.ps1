param(
  [Parameter(Mandatory = $true)][string]$InputFile,
  [Parameter(Mandatory = $true)][string]$ManifestFile,
  [Parameter(Mandatory = $true)][string]$CheckpointFile,
  [ValidateRange(1, 1000)][int]$Limit = 100,
  [string]$Cursor = '',
  [string]$PriorCheckpointFile = ''
)

$ErrorActionPreference = 'Stop'

# Local planner only. Its input is an explicitly exported InventoryCore payload snapshot.
# It never calls Drive, R2, Cloudflare, or any network endpoint and never changes Core data.
function Get-TextHash([string]$Value) {
  $bytes = [Text.Encoding]::UTF8.GetBytes($Value)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}
function Get-String($Object, [string]$Name) {
  if ($null -eq $Object -or $null -eq $Object.PSObject.Properties[$Name]) { return '' }
  return [string]$Object.$Name
}
function Is-Hash([string]$Value) { return $Value -match '^[a-f0-9]{64}$' }
function Is-CoreId([string]$Value) { return $Value -match '^local_[a-f0-9]{32}$' }
function Get-Cursor($Row) {
  $value = @{ received_at = (Get-String $Row 'received_at'); log_id = (Get-String $Row 'log_id'); payload_sha256 = (Get-String $Row 'payload_sha256') } | ConvertTo-Json -Compress
  return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}
function Read-Cursor([string]$Value) {
  if (-not $Value) { return $null }
  try {
    $padded = $Value.Replace('-', '+').Replace('_', '/'); while ($padded.Length % 4) { $padded += '=' }
    $decoded = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($padded)) | ConvertFrom-Json
    if (-not (Get-String $decoded 'received_at') -or -not (Get-String $decoded 'log_id') -or -not (Get-String $decoded 'payload_sha256')) { throw 'invalid cursor fields' }
    return $decoded
  } catch { throw 'INVALID_CURSOR' }
}
function Compare-Key($Left, $Right) {
  foreach ($name in @('received_at', 'log_id', 'payload_sha256')) {
    $comparison = [string]::CompareOrdinal((Get-String $Left $name), (Get-String $Right $name))
    if ($comparison -ne 0) { return $comparison }
  }
  return 0
}
function Get-CheckpointStatus($Prior, [string]$Fingerprint) {
  if ($null -eq $Prior) { return '' }
  foreach ($entry in @($Prior.entries)) {
    if ((Get-String $entry 'fingerprint') -eq $Fingerprint -and (Get-String $entry 'status') -eq 'MIGRATED_VERIFIED') { return 'MIGRATED_VERIFIED' }
  }
  return ''
}
function Get-Status($Row, $Duplicates, $Prior) {
  if ([bool]$Row.quarantined -or (Get-String $Row 'r2_state') -eq 'QUARANTINED') { return 'QUARANTINED' }
  $content = Get-String $Row 'content_text'; if (-not $content) { return 'MISSING_PAYLOAD' }
  $logId = Get-String $Row 'log_id'; $source = Get-String $Row 'source'; $bundle = Get-String $Row 'bundle_id'; $clientHash = (Get-String $Row 'r2_client_content_sha256').ToLowerInvariant()
  $hash = Get-TextHash $content; $fingerprint = "$logId`:$hash"
  if ((Get-CheckpointStatus $Prior $fingerprint) -eq 'MIGRATED_VERIFIED') { return 'MIGRATED_VERIFIED' }
  if ($Duplicates.conflictIds.Contains($logId)) { return 'CONFLICT' }
  if ($Duplicates.duplicateIds.Contains($logId)) { return 'DUPLICATE_SAME_ID_HASH' }
  $receiptFields = @((Get-String $Row 'r2_object_key'), (Get-String $Row 'r2_sha256'), (Get-String $Row 'r2_compressed_sha256'), (Get-String $Row 'r2_archived_at'))
  $hasReceiptPart = @($receiptFields | Where-Object { $_ }).Count -gt 0
  $validIdentity = (Is-CoreId $logId) -and $source -in @('WEB', 'ANDROID') -and $bundle -match '^[a-f0-9]{32,64}$' -and (Is-Hash $clientHash)
  if ($hasReceiptPart -and -not $validIdentity) { return 'CONFLICT' }
  if ($hasReceiptPart -and ((Get-String $Row 'r2_state') -ne 'ARCHIVE_SYNCED' -or @($receiptFields | Where-Object { -not $_ }).Count)) { return 'PARTIAL_RECEIPT' }
  if ((Get-String $Row 'r2_state') -eq 'ARCHIVE_SYNCED') {
    $expectedKey = "v2/$source/$bundle.json.gz"
    if ((Get-String $Row 'r2_object_key') -ne $expectedKey -or -not (Is-Hash (Get-String $Row 'r2_sha256')) -or -not (Is-Hash (Get-String $Row 'r2_compressed_sha256')) -or $clientHash -ne $hash) { return 'CONFLICT' }
    return 'ALREADY_VERIFIED'
  }
  if ($hasReceiptPart) { return 'PARTIAL_RECEIPT' }
  return 'PENDING'
}

if (-not (Test-Path -LiteralPath $InputFile -PathType Leaf)) { throw 'INPUT_FILE_NOT_FOUND' }
if ((Test-Path -LiteralPath $ManifestFile) -or (Test-Path -LiteralPath $CheckpointFile)) { throw 'OUTPUT_EXISTS_REFUSING_TO_OVERWRITE' }
$raw = Get-Content -LiteralPath $InputFile -Raw -Encoding UTF8
$input = $raw | ConvertFrom-Json
$records = @($input.records); if (-not $records.Count) { $records = @($input.items) }
if ($null -eq $records) { throw 'INPUT_RECORDS_REQUIRED' }
$prior = $null; if ($PriorCheckpointFile) { if (-not (Test-Path -LiteralPath $PriorCheckpointFile -PathType Leaf)) { throw 'PRIOR_CHECKPOINT_NOT_FOUND' }; $prior = (Get-Content -LiteralPath $PriorCheckpointFile -Raw -Encoding UTF8 | ConvertFrom-Json) }
$prepared = foreach ($record in $records) {
  $content = Get-String $record 'content_text'; if (-not $content -and $null -ne $record.content) { $content = [string]$record.content }
  $copy = [ordered]@{}; foreach ($property in $record.PSObject.Properties) { $copy[$property.Name] = $property.Value }; $copy['content_text'] = $content; $copy['payload_sha256'] = if ($content) { Get-TextHash $content } else { '' }; [pscustomobject]$copy
}
$duplicateIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal); $conflictIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
foreach ($group in $prepared | Group-Object { Get-String $_ 'log_id' }) { if ($group.Count -gt 1) { $hashes = @($group.Group | ForEach-Object { Get-String $_ 'payload_sha256' } | Select-Object -Unique); if ($hashes.Count -eq 1 -and $hashes[0]) { [void]$duplicateIds.Add($group.Name) } else { [void]$conflictIds.Add($group.Name) } } }
$duplicates = @{ duplicateIds = $duplicateIds; conflictIds = $conflictIds }; $after = Read-Cursor $Cursor
$ordered = @($prepared | Sort-Object @{ Expression = { Get-String $_ 'received_at' } }, @{ Expression = { Get-String $_ 'log_id' } }, @{ Expression = { Get-String $_ 'payload_sha256' } })
$selected = @($ordered | Where-Object { $null -eq $after -or (Compare-Key $_ $after) -gt 0 } | Select-Object -First $Limit)
$entries = foreach ($row in $selected) { $status = Get-Status $row $duplicates $prior; $fingerprint = "$(Get-String $row 'log_id'):$(Get-String $row 'payload_sha256')"; [ordered]@{ log_id = Get-String $row 'log_id'; received_at = Get-String $row 'received_at'; payload_sha256 = Get-String $row 'payload_sha256'; fingerprint = $fingerprint; status = $status; source = Get-String $row 'source'; r2_state = Get-String $row 'r2_state' } }
$nextCursor = if ($selected.Count) { Get-Cursor $selected[-1] } else { $Cursor }
$counts = [ordered]@{}; foreach ($status in @('MIGRATED_VERIFIED', 'ALREADY_VERIFIED', 'DUPLICATE_SAME_ID_HASH', 'MISSING_PAYLOAD', 'PARTIAL_RECEIPT', 'CONFLICT', 'QUARANTINED', 'PENDING')) { $counts[$status] = @($entries | Where-Object { $_.status -eq $status }).Count }
$entries = @($entries)
$snapshotHash = Get-TextHash $raw; $manifest = [ordered]@{ schema_version = 1; mode = 'OFFLINE_CORE_ONLY'; input_sha256 = $snapshotHash; cursor = $Cursor; next_cursor = $nextCursor; limit = $Limit; record_count = $entries.Count; counts = $counts; entries = @($entries); safeguards = @('No Drive inspection', 'No cloud mutation', 'No Core mutation', 'No generated legacy v2 receipt or object key', 'No original payload deletion') }
$checkpoint = [ordered]@{ schema_version = 1; mode = 'OFFLINE_CORE_ONLY'; input_sha256 = $snapshotHash; last_cursor = $nextCursor; entries = @($entries) }
$manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $ManifestFile -Encoding UTF8 -NoNewline
$checkpoint | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $CheckpointFile -Encoding UTF8 -NoNewline
[pscustomobject]@{ status = 'PLANNED'; manifest = $ManifestFile; checkpoint = $CheckpointFile; next_cursor = $nextCursor; counts = $counts } | ConvertTo-Json -Depth 4
