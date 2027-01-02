param(
  [Parameter(Mandatory = $true)][ValidateSet('list', 'read', 'export', 'revoke', 'bounds')][string]$Action,
  [Parameter(Mandatory = $true)][string]$BaseUrl,
  # Short-lived, Worker-issued r2-logs:read capability. Never pass a ROOT, Firebase, or R2 token.
  [Parameter(Mandatory = $false)][string]$Capability,
  # Read through a separately granted AI log-read key instead of a ROOT capability.
  # The key is never taken from the command line: set it in the environment or
  # enter it at a secure prompt so it cannot land in history, logs or a report.
  [switch]$UseAiGrant,
  [string]$AiTokenEnvVar = "SUPRA_AI_LOG_TOKEN",
  [string]$From, [string]$To, [string]$Source, [string]$Severity, [string]$RecordId, [string]$ExportId, [string]$Reason, [string]$OutFile,
  [string]$DeviceAlias, [string]$AppVersion, [string]$Shift, [int]$Limit = 200,
  # -AsOf freezes received_at <= AsOf across pages/exports so late arrivals do
  # not mix into an already-started walk. -Cursor continues a list or partial
  # export (complete=false) without re-reading earlier records. -AllPages walks
  # list pages until the service has no next cursor or the AI budget is reached.
  [string]$AsOf, [string]$Cursor, [switch]$AllPages, [int]$MaxPages = 5000
)
$ErrorActionPreference = 'Stop'
if ($BaseUrl -notmatch '^https://') { throw 'BaseUrl must use HTTPS.' }
if ($AllPages -and $MaxPages -lt 1) { throw 'MaxPages must be at least 1.' }
if ($AllPages -and ($Limit -lt 1 -or $Limit -gt 200)) { throw 'Limit must be between 1 and 200 when -AllPages is used.' }
$root = $BaseUrl.TrimEnd("/")
function Read-AiGrantToken {
  $value = [Environment]::GetEnvironmentVariable($AiTokenEnvVar, "Process")
  if (-not $value) { $value = [Environment]::GetEnvironmentVariable($AiTokenEnvVar, "User") }
  if (-not $value) {
    $secure = Read-Host -AsSecureString "SUPRA AI log token"
    $value = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
      [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  }
  if (-not $value -or $value -notmatch '^[a-f0-9]{64}$') { throw 'AI log token missing or malformed; set the environment variable named by -AiTokenEnvVar.' }
  return $value
}
if ($UseAiGrant) {
  if ($Action -eq "revoke") { throw "An AI grant cannot revoke exports; ROOT revokes the grant instead." }
  $headers = @{ "X-Supra-Ai-Log-Token" = (Read-AiGrantToken); Accept = "application/json" }
  $scope = "$root/api/ai/r2-logs"
} else {
  if (-not $Capability) { throw 'Capability is required unless -UseAiGrant is set.' }
  if ($Capability.Length -gt 8192) { throw 'Capability exceeds the Worker contract limit.' }
  $headers = @{ 'X-Supra-Log-Capability' = $Capability; Accept = 'application/json' }
  $scope = "$root/api/root/r2-logs"
}
function Write-Utf8JsonFile([string]$Path, $Value) {
  # UTF-8 without BOM works in Windows PowerShell 5.1 as well as PowerShell 7.
  $encoding = New-Object System.Text.UTF8Encoding($false)
  $fullPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
  [System.IO.File]::WriteAllText($fullPath, ($Value | ConvertTo-Json -Depth 20), $encoding)
}
function Get-JournalBoundsUri([string]$asOfValue) {
  $parts = New-Object 'System.Collections.Generic.List[string]'
  if ($Source) { [void]$parts.Add("source=$([uri]::EscapeDataString($Source))") }
  if ($Severity) { [void]$parts.Add("severity=$([uri]::EscapeDataString($Severity))") }
  if ($DeviceAlias) { [void]$parts.Add("device_alias=$([uri]::EscapeDataString($DeviceAlias))") }
  if ($AppVersion) { [void]$parts.Add("app_version=$([uri]::EscapeDataString($AppVersion))") }
  if ($Shift) { [void]$parts.Add("shift_code=$([uri]::EscapeDataString($Shift))") }
  if ($asOfValue) { [void]$parts.Add("as_of=$([uri]::EscapeDataString($asOfValue))") }
  if ($parts.Count -gt 0) { return "$scope/bounds?$($parts -join '&')" }
  return "$scope/bounds"
}
function Get-JournalListUri([string]$cursorValue, [int]$pageLimit, [string]$asOfValue) {
  $uri = "$scope`?from=$([uri]::EscapeDataString($From))&to=$([uri]::EscapeDataString($To))"
  if ($Source) { $uri += "&source=$([uri]::EscapeDataString($Source))" }
  if ($Severity) { $uri += "&severity=$([uri]::EscapeDataString($Severity))" }
  if ($DeviceAlias) { $uri += "&device_alias=$([uri]::EscapeDataString($DeviceAlias))" }
  if ($AppVersion) { $uri += "&app_version=$([uri]::EscapeDataString($AppVersion))" }
  if ($Shift) { $uri += "&shift_code=$([uri]::EscapeDataString($Shift))" }
  if ($asOfValue) { $uri += "&as_of=$([uri]::EscapeDataString($asOfValue))" }
  if ($pageLimit -gt 0) { $uri += "&limit=$pageLimit" }
  if ($cursorValue) { $uri += "&cursor=$([uri]::EscapeDataString($cursorValue))" }
  return $uri
}
function Get-JournalListAllPages([string]$startCursor) {
  $records = New-Object 'System.Collections.Generic.List[object]'
  $seen = New-Object 'System.Collections.Generic.HashSet[string]'
  if ($startCursor) { [void]$seen.Add($startCursor) }
  $nextCursor = $startCursor
  $snapshotAsOf = $AsOf
  $pageLimit = $Limit
  $pageCount = 0
  $complete = $false
  $budgetExhausted = $false
  $pageInfo = [ordered]@{}
  while ($true) {
    $uri = Get-JournalListUri $nextCursor $pageLimit $snapshotAsOf
    $page = $null
    $retried = $false
    while ($true) {
      try {
        $page = Invoke-RestMethod -Method Get -Uri $uri -Headers $headers
        break
      } catch {
        # A scoped grant may allow less than the requested page. Retry once at
        # the remaining grant budget; never request more than the grant allows.
        $payload = $null
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
          try { $payload = $_.ErrorDetails.Message | ConvertFrom-Json } catch { $payload = $null }
        }
        if ($UseAiGrant -and -not $retried -and $payload -and $payload.error -eq 'AI_GRANT_BUDGET_EXHAUSTED' -and $null -ne $payload.max_records -and $null -ne $payload.used_records) {
          $remaining = [int]$payload.max_records - [int]$payload.used_records
          if ($remaining -gt 0 -and $remaining -lt $pageLimit) {
            $pageLimit = $remaining
            $uri = Get-JournalListUri $nextCursor $pageLimit $snapshotAsOf
            $retried = $true
            continue
          }
        }
        throw
      }
    }
    $pageCount++
    if (-not $snapshotAsOf -and $null -ne $page.snapshot_at -and [string]$page.snapshot_at) {
      $snapshotAsOf = [string]$page.snapshot_at
    }
    if ($null -ne $page.records) { foreach ($record in @($page.records)) { [void]$records.Add($record) } }
    $pageInfo = [ordered]@{}
    foreach ($property in $page.PSObject.Properties) {
      if ($property.Name -ne 'records' -and $property.Name -ne 'cursor') { $pageInfo[$property.Name] = $property.Value }
    }
    $following = ''
    if ($null -ne $page.cursor) { $following = [string]$page.cursor }
    if (-not $following) { $complete = $true; $nextCursor = ''; break }
    if ($seen.Contains($following)) { throw 'The service returned a cursor that was already seen; stopping instead of looping forever.' }
    [void]$seen.Add($following)
    $nextCursor = $following
    if ($UseAiGrant -and $null -ne $page.max_records -and $null -ne $page.used_records) {
      $remaining = [int]$page.max_records - [int]$page.used_records
      if ($remaining -le 0) { $budgetExhausted = $true; break }
      if ($remaining -lt $pageLimit) { $pageLimit = $remaining }
    }
    if ($pageCount -ge $MaxPages) { throw "Reached MaxPages ($MaxPages) with a next cursor still returned; increase -MaxPages to continue." }
  }
  $pageInfo['records'] = $records.ToArray()
  if ($complete) { $pageInfo['cursor'] = $null } else { $pageInfo['cursor'] = $nextCursor }
  if ($snapshotAsOf) { $pageInfo['snapshot_at'] = $snapshotAsOf }
  $pageInfo['pages'] = $pageCount
  $pageInfo['complete'] = $complete
  if ($UseAiGrant) { $pageInfo['budget_exhausted'] = $budgetExhausted }
  return [pscustomobject]$pageInfo
}
switch ($Action) {
  'bounds' {
    Invoke-RestMethod -Method Get -Uri (Get-JournalBoundsUri $AsOf) -Headers $headers
  }
  'list' {
    if (-not $From -or -not $To) { throw 'From and To are required.' }
    if ($AllPages) { Get-JournalListAllPages $Cursor } else { Invoke-RestMethod -Method Get -Uri (Get-JournalListUri $Cursor $Limit $AsOf) -Headers $headers }
  }
  'read' { if (-not $RecordId) { throw 'RecordId is required.' }; Invoke-RestMethod -Method Get -Uri "$scope/$([uri]::EscapeDataString($RecordId))" -Headers $headers }
  'export' {
    if (-not $From -or -not $To -or -not $OutFile) { throw 'From, To and OutFile are required.' }
    $payload = @{ from = $From; to = $To }
    if ($Source) { $payload.source = $Source }
    if ($Severity) { $payload.severity = $Severity }
    if ($DeviceAlias) { $payload.device_alias = $DeviceAlias }
    if ($AppVersion) { $payload.app_version = $AppVersion }
    if ($Shift) { $payload.shift_code = $Shift }
    if ($AsOf) { $payload.as_of = $AsOf }
    if ($Cursor) { $payload.cursor = $Cursor }
    $plan = Invoke-RestMethod -Method Post -Uri "$scope/export" -Headers $headers -ContentType 'application/json' -Body ($payload | ConvertTo-Json -Compress)
    Write-Utf8JsonFile $OutFile $plan
    for ($index = 0; $index -lt [int]$plan.chunk_count; $index++) {
      $chunk = Invoke-RestMethod -Method Get -Uri "$scope/export/$($plan.export_id)/chunk/$index" -Headers $headers
      Write-Utf8JsonFile "$OutFile.chunk-$index.json" $chunk
    }
    if ($null -ne $plan.complete -and $plan.complete -eq $false) {
      throw "Export is incomplete (complete=false). Saved plan and chunks are only this segment; rerun with -Cursor '$($plan.next_cursor)' to continue."
    }
    Get-Item -LiteralPath $OutFile
  }
  'revoke' { if (-not $ExportId -or -not $Reason) { throw 'ExportId and Reason are required.' }; Invoke-RestMethod -Method Post -Uri "$scope/export/$([uri]::EscapeDataString($ExportId))/revoke" -Headers $headers -ContentType 'application/json' -Body (@{ reason = $Reason } | ConvertTo-Json) }
}