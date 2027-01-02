param(
  [Parameter(Mandatory = $true)][ValidateSet('list', 'read', 'export', 'revoke')][string]$Action,
  [Parameter(Mandatory = $true)][string]$BaseUrl,
  # Short-lived, Worker-issued r2-logs:read capability. Never pass a ROOT, Firebase, or R2 token.
  [Parameter(Mandatory = $false)][string]$Capability,
  # Read through a separately granted AI log-read key instead of a ROOT capability.
  # The key is never taken from the command line: set it in the environment or
  # enter it at a secure prompt so it cannot land in history, logs or a report.
  [switch]$UseAiGrant,
  [string]$AiTokenEnvVar = "SUPRA_AI_LOG_TOKEN",
  [string]$From, [string]$To, [string]$Source, [string]$Severity, [string]$RecordId, [string]$ExportId, [string]$Reason, [string]$OutFile,
  [string]$DeviceAlias, [string]$AppVersion, [string]$Shift, [int]$Limit = 200
)
$ErrorActionPreference = 'Stop'
if ($BaseUrl -notmatch '^https://') { throw 'BaseUrl must use HTTPS.' }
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
switch ($Action) {
  'list' { if (-not $From -or -not $To) { throw 'From and To are required.' }; $uri = "$scope`?from=$([uri]::EscapeDataString($From))&to=$([uri]::EscapeDataString($To))"; if ($Source) { $uri += "&source=$([uri]::EscapeDataString($Source))" }; if ($Severity) { $uri += "&severity=$([uri]::EscapeDataString($Severity))" }; if ($DeviceAlias) { $uri += "&device_alias=$([uri]::EscapeDataString($DeviceAlias))" }; if ($AppVersion) { $uri += "&app_version=$([uri]::EscapeDataString($AppVersion))" }; if ($Shift) { $uri += "&shift_code=$([uri]::EscapeDataString($Shift))" }; if ($Limit -gt 0) { $uri += "&limit=$Limit" }; Invoke-RestMethod -Method Get -Uri $uri -Headers $headers }
  'read' { if (-not $RecordId) { throw 'RecordId is required.' }; Invoke-RestMethod -Method Get -Uri "$scope/$([uri]::EscapeDataString($RecordId))" -Headers $headers }
  'export' { if (-not $From -or -not $To -or -not $OutFile) { throw 'From, To and OutFile are required.' }; $payload = @{ from = $From; to = $To }; if ($Source) { $payload.source = $Source }; if ($Severity) { $payload.severity = $Severity }; if ($DeviceAlias) { $payload.device_alias = $DeviceAlias }; if ($AppVersion) { $payload.app_version = $AppVersion }; if ($Shift) { $payload.shift_code = $Shift }; $plan = Invoke-RestMethod -Method Post -Uri "$scope/export" -Headers $headers -ContentType 'application/json' -Body ($payload | ConvertTo-Json -Compress); $plan | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $OutFile -Encoding utf8NoBOM; for ($index = 0; $index -lt [int]$plan.chunk_count; $index++) { $chunk = Invoke-RestMethod -Method Get -Uri "$scope/export/$($plan.export_id)/chunk/$index" -Headers $headers; $chunk | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath "$OutFile.chunk-$index.json" -Encoding utf8NoBOM }; Get-Item -LiteralPath $OutFile }
  'revoke' { if (-not $ExportId -or -not $Reason) { throw 'ExportId and Reason are required.' }; Invoke-RestMethod -Method Post -Uri "$scope/export/$([uri]::EscapeDataString($ExportId))/revoke" -Headers $headers -ContentType 'application/json' -Body (@{ reason = $Reason } | ConvertTo-Json) }
}