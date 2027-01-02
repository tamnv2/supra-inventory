import { commandOperation, negotiatedCommandFetch } from "./d173-command-transport";
import type { D173ReadModelRequest } from "./d173-read-model";
import { beginIntent, settleIntent, clearIntents, interactiveIntentOwner } from "./d173-intent-journal";
const responseIntents = new WeakMap<Response, ReturnType<typeof beginIntent>>();
const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/$/, "");
const SESSION_KEY = "supra_inventory_interactive_session_v2";
const LEGACY_SESSION_KEY = "supra_inventory_beta_session_v1";
const WEB_DEVICE_KEY = "supra_inventory_web_device_v1";

export interface AppProfile {
  user_id: string;
  firebase_uid: string | null;
  employee_code: string | null;
  display_name: string;
  role: "PICKER" | "REPORTER" | "ADMIN" | "PICKPACK_ADMIN" | "OBPP_COORDINATOR" | "ROOT";
  base_role: "PICKER" | "REPORTER" | "ADMIN" | "PICKPACK_ADMIN" | "OBPP_COORDINATOR" | "ROOT";
  status: "ACTIVE" | "DISABLED";
  password_changed_at: string | null;
  auth_email?: string | null;
}

export interface SkuItem {
  sku: string;
  product_name: string;
  area?: "LTA" | "SHELVING";
  source_hash?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface SkuCatalogInfo {
  count: number;
  sku_day_ready: boolean;
  sku_day_vn: string;
  sku_day_last_full: string | null;
  sku_day_warning: string | null;
  max_updated_at: string | null;
  version: string;
  last_sync_at?: string | null;
  last_sync_by?: string | null;
  last_sync_total?: number;
  last_sync_inserted?: number;
  last_sync_updated?: number;
  last_sync_unchanged?: number;
}

export interface SkuCatalogProvenanceEvent {
  source: "WEB" | "AGENT";
  mode: "FULL" | "PATCH" | "DELTA";
  at: string;
  actor: string;
  slot: string | null;
  day_vn: string | null;
  total: number;
  created: number;
  updated: number;
  activated: number;
  hidden: number;
  unchanged: number;
  note: string;
}

export interface SkuCatalogProvenance {
  latest_web: SkuCatalogProvenanceEvent | null;
  latest_agent_full: SkuCatalogProvenanceEvent | null;
  latest_agent_delta: SkuCatalogProvenanceEvent | null;
  recent: SkuCatalogProvenanceEvent[];
  source_verified: boolean;
}

export interface SkuCatalogPage {
  items: SkuItem[];
  count: number;
  next_after: string | null;
  limit: number;
}

export interface SkuSearchPage {
  items: SkuItem[];
  count: number;
  total: number;
  query: string;
  limit: number;
  offset: number;
}

export interface SkuNameChangeConflict {
  sku: string;
  current_product_name: string;
  incoming_product_name: string;
}

export interface SkuImportChunkResult {
  status: string;
  total: number;
  inserted: number;
  updated: number;
  unchanged: number;
  source_hash: string | null;
  imported_at?: string;
  conflict_count?: number;
  requires_confirmation?: boolean;
  conflicts?: SkuNameChangeConflict[];
  idempotent_replay?: boolean;
  catalog_revision?: number;
}

export type SlaState = "UNCONFIGURED" | "NORMAL" | "WARNING" | "ESCALATED";

export interface ReporterBatch {
  batch_id: string;
  sku: string;
  product_name: string;
  status: "PENDING";
  first_report_at: string;
  last_report_at?: string | null;
  affected_picker_count: number;
  earliest_ticket_at: string;
  version: number;
  previous_batch_id: string | null;
  previous_resolved_at?: string | null;
  recurrence_minutes?: number | null;
  sla_state: SlaState;
  waiting_minutes: number;
  warning_at?: string | null;
  escalation_at?: string | null;
  auto_skip_enabled?: boolean;
  auto_skip_mode?: AutoSkipMode | null;
  auto_skip_at?: string | null;
}

export interface ReporterOverdueBatch {
  batch_id: string;
  sku: string;
  product_name: string;
  status: "PENDING";
  first_report_at: string;
  last_report_at?: string | null;
  version: number;
  previous_batch_id: string | null;
  overdue_picker_count: number;
  waiting_picker_count: number;
  first_overdue_at: string;
  reminder_level?: number;
  latest_overdue_at: string;
}

export interface ReporterRecentBatch {
  batch_id: string;
  sku: string;
  product_name: string;
  status: "HAS_STOCK" | "SKIP_ALLOWED" | "CLOSED";
  first_report_at: string;
  last_report_at?: string | null;
  resolved_at: string | null;
  resolved_by_user_id: string | null;
  resolved_by_display_name?: string | null;
  resolved_by_employee_code?: string | null;
  resolution: "HAS_STOCK" | "SKIP_ALLOWED" | null;
  resolution_source?: string | null;
  correction_deadline_at: string | null;
  correction_allowed?: boolean;
  correction_remaining_ms?: number;
  affected_picker_count: number;
  version: number;
  previous_batch_id: string | null;
  previous_resolved_at?: string | null;
  ack_target_count: number;
  acknowledged_count: number;
  displayed_count: number;
  withdrawn_picker_employee_code?: string | null;
  withdrawn_picker_display_name?: string | null;
  withdrawn_picker_withdrawn_at?: string | null;
}

export interface BatchPickerTicket {
  ticket_id: string;
  picker_user_id: string | null;
  picker_employee_code: string;
  picker_display_name: string;
  status: "OPEN" | "WITHDRAWN" | "RESOLVED";
  reported_at: string;
  withdraw_deadline_at: string;
  withdrawn_at: string | null;
  resolved_at: string | null;
  auto_skip_deadline_at?: string | null;
  auto_skip_allowed_at?: string | null;
  resolution?: "HAS_STOCK" | "SKIP_ALLOWED" | null;
  resolution_source?: string | null;
  result_event_id?: string | null;
  received_at?: string | null;
  displayed_at?: string | null;
  acknowledged_at?: string | null;
}

export interface ManagedUser {
  user_id: string;
  firebase_uid: string | null;
  employee_code: string | null;
  display_name: string;
  contractor_name?: string | null;
  shortage_reporting_enabled?: boolean | null;
  shortage_reporting_revision?: number;
  role: "PICKER" | "REPORTER" | "ADMIN" | "PICKPACK_ADMIN" | "OBPP_COORDINATOR" | "ROOT";
  status: "ACTIVE" | "DISABLED";
  password_initialized: boolean;
  password_changed_at: string | null;
  auth_email?: string | null;
  firebase_password_ready?: boolean;
  created_at: string;
  updated_at: string;
  last_login_at?: string | null;
  last_login_channel?: "WEB" | "ANDROID" | "AGENT" | null;
}

export interface HrSyncPreview {
  status: "preview";
  total_source: number;
  create: number;
  reactivate: number;
  rename: number;
  contractor_update: number;
  disable: number;
  unchanged: number;
  inactive_existing: number;
  not_in_source: number;
  collisions: Array<{ employee_code: string; role: string; user_id: string }>;
}

export interface HrEventSyncState {
  watch?: {
    configured?: boolean;
    sheet_id?: string;
    expires_at_ms?: number;
    registered_at?: string | null;
  };
  sync?: {
    status?: string;
    decision?: string;
    fingerprint?: string;
    pending_fingerprint?: string;
    source_row_count?: number;
    last_accepted_row_count?: number;
    last_accepted_fingerprint?: string;
    hard_block_code?: string | null;
    invalid_row_details?: Array<{ row: number; reasons: string[] }>;
    duplicate_employee_codes?: string[];
    updated_at?: string;
    updated_by?: string;
    trigger?: string;
    plan?: {
      total_source?: number;
      create?: number;
      rename?: number;
      contractor_update?: number;
      existing_info_updates?: number;
      existing_picker_count?: number;
      unchanged?: number;
      inactive_existing?: number;
      not_in_source?: number;
      collisions?: Array<{ employee_code?: string; role?: string; user_id?: string }>;
    };
  };
}

export interface HrEventConfirmResponse {
  status: "APPLIED" | "NO_MATCHING_PENDING_SNAPSHOT" | "STALE_SNAPSHOT_RECOMPUTED" | "SOURCE_BLOCKED" | string;
  state: NonNullable<HrEventSyncState["sync"]>;
}

export interface HrSourceConfig {
  sheet_id: string;
  sheet_url: string;
  tab_name: string;
  mnv_header: string;
  full_name_header: string;
  contractor_header: string;
  header_row: number;
  data_row_count: number;
  verified_at: string;
  updated_at?: string;
  runtime_service_account?: string;
}

export interface HrSourceResponse {
  configured: boolean;
  source: HrSourceConfig | null;
}

export interface HrSourceSaveResponse {
  status: "saved";
  source: HrSourceConfig;
}

export type AutoSkipMode = "FIRST_REPORT" | "PER_PICKER";

export interface SlaConfig {
  warning_minutes: number;
  warning_enabled: boolean;
  escalation_minutes: number;
  escalation_enabled: boolean;
  auto_skip_minutes: number;
  auto_skip_enabled: boolean;
  auto_skip_mode: AutoSkipMode;
  skip_to_stock_enabled: boolean;
  skip_to_stock_minutes: number;
  policy_version?: number;
  effective_at?: string;
  updated_at?: string;
  updated_by?: string | null;
}

export interface SlaPersistenceVerification {
  request_id: string;
  requested_mode: AutoSkipMode;
  previous_mode: AutoSkipMode | null;
  persisted_mode: AutoSkipMode;
  base_policy_version: number;
  persisted_policy_version: number;
  sqlite_readback: "PASS";
}

export interface SlaResponse {
  status?: string;
  configured: boolean;
  sla: SlaConfig | null;
  verification?: SlaPersistenceVerification;
}

export interface OperationalInsights {
  sla: {
    configured: boolean;
    config: SlaConfig | null;
    warning_count: number;
    escalated_count: number;
  };
  recurrence: {
    top_skus: Array<{ sku: string; product_name: string; recurrence_count: number; latest_first_report_at: string }>;
  };
}

export interface AdminDashboard {
  period: { from: string; to: string; bucket: "hour" | "day" };
  kpis: {
    reports_count: number;
    unique_sku_count: number;
    affected_picker_count: number;
    pending_batch_count: number;
    pending_picker_count: number;
    resolved_batch_count: number;
    avg_resolution_minutes: number | null;
  };
  timeline: Array<{ bucket: string; reports: number; resolved: number }>;
  outcomes: Array<{ status: "PENDING" | "HAS_STOCK" | "SKIP_ALLOWED" | "CLOSED"; count: number }>;
  resolution_sources: Array<{ status: "HAS_STOCK" | "SKIP_ALLOWED"; resolution_source: string; count: number }>;
  recent_resolutions: Array<{
    batch_id: string;
    sku: string;
    product_name: string;
    status: "HAS_STOCK" | "SKIP_ALLOWED";
    resolution_source: string;
    resolved_at: string;
    resolved_by_user_id: string | null;
    resolved_by_display_name?: string | null;
    resolved_by_employee_code?: string | null;
  }>;
  top_skus: Array<{ sku: string; product_name: string; report_count: number; picker_count: number }>;
}

export interface AdminOverview {
  dashboard: AdminDashboard;
  insights: OperationalInsights;
  areas: D167AreaSummary | null;
  generated_at: string;
  pending_items: Array<{
    batch_id: string;
    sku: string;
    product_name: string;
    first_report_at: string;
    last_report_at: string;
    open_picker_count: number;
    area_at_first_report: "LTA" | "SHELVING" | "UNKNOWN";
  }>;
  trend_7d_hours: Array<{ bucket: string; reports: number; resolved: number }>;
}

export interface D167AreaSummary {
  from_vn: string;
  to_vn: string;
  generated_at: string;
  area_evidence: string;
  areas: Array<{
    area: "LTA" | "SHELVING" | "UNKNOWN";
    batches: number;
    distinct_skus: number;
    picker_reports: number;
    has_stock: number;
    skip_allowed: number;
    closed: number;
    pending: number;
  }>;
  totals: { batches: number; picker_reports: number };
}

export interface AdminReportingRow {
  batch_id: string;
  sku: string;
  area_at_first_report?: "LTA" | "SHELVING" | "UNKNOWN";
  product_name: string;
  status: "PENDING" | "HAS_STOCK" | "SKIP_ALLOWED" | "CLOSED";
  first_report_at: string;
  resolved_at: string | null;
  resolved_by_user_id: string | null;
  resolved_by_display_name?: string | null;
  resolved_by_employee_code?: string | null;
  resolution: "HAS_STOCK" | "SKIP_ALLOWED" | null;
  resolution_source?: string | null;
  correction_deadline_at: string | null;
  open_ticket_count: number;
  total_ticket_count: number;
  duration_minutes: number | null;
}

export interface AdminReportingPage {
  items: AdminReportingRow[];
  count: number;
  total: number;
  limit: number;
  offset: number;
  from: string;
  to: string;
  status: string;
  query: string;
}

export interface AdminReportingDetailRow {
  batch_id: string;
  sku: string;
  area_at_first_report?: "LTA" | "SHELVING" | "UNKNOWN";
  area_at_picker_report?: "LTA" | "SHELVING" | "UNKNOWN";
  product_name: string;
  batch_status: "PENDING" | "HAS_STOCK" | "SKIP_ALLOWED" | "CLOSED";
  first_report_at: string;
  last_report_at: string | null;
  batch_resolved_at: string | null;
  batch_resolution: "HAS_STOCK" | "SKIP_ALLOWED" | null;
  batch_resolution_source: string | null;
  correction_deadline_at: string | null;
  previous_batch_id: string | null;
  previous_resolved_at: string | null;
  resolved_by_employee_code: string | null;
  resolved_by_display_name: string | null;
  ticket_id: string;
  picker_user_id: string | null;
  picker_employee_code: string;
  picker_display_name: string;
  ticket_status: "OPEN" | "WITHDRAWN" | "RESOLVED";
  reported_at: string;
  withdraw_deadline_at: string | null;
  withdrawn_at: string | null;
  ticket_resolved_at: string | null;
  auto_skip_deadline_at: string | null;
  auto_skip_allowed_at: string | null;
  ticket_resolution: "HAS_STOCK" | "SKIP_ALLOWED" | null;
  ticket_resolution_source: string | null;
  result_received_at: string | null;
  result_displayed_at: string | null;
  result_acknowledged_at: string | null;
  batch_duration_minutes: number | null;
  picker_wait_minutes: number | null;
}

export interface AdminReportingDetailPage {
  items: AdminReportingDetailRow[];
  count: number;
  total: number;
  limit: number;
  offset: number;
  from: string;
  to: string;
  status: string;
  query: string;
}

export interface RealtimePresence {
  online_users: number;
  online_sessions: number;
  online_users_by_role: Record<"PICKER" | "REPORTER" | "ADMIN" | "PICKPACK_ADMIN" | "OBPP_COORDINATOR" | "ROOT", number>;
  online_users_by_client: Record<"WEB" | "ANDROID", number>;
  server_time: string;
}

export interface DashboardPreference {
  from: string;
  to: string;
  updated_at?: string;
  updated_by?: string | null;
}

export interface DashboardPreferenceResponse {
  configured: boolean;
  preference: DashboardPreference | null;
}

export interface AdminAuditItem {
  audit_id: string;
  actor_user_id: string;
  actor_employee_code: string | null;
  actor_role: "REPORTER" | "ADMIN" | "ROOT";
  actor_display_name: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface AdminAuditPage {
  items: AdminAuditItem[];
  count: number;
  total: number;
  limit: number;
  offset: number;
  cursor?: string | null;
  role: string;
  query: string;
}

export interface PdaAppRelease {
  tag: string;
  name: string;
  published_at: string | null;
  source: string | null;
  release_url: string | null;
  asset_name: string;
  size_bytes: number;
  digest: string | null;
  stable_download_path: string;
}

export interface AgentAppRelease extends PdaAppRelease {}

export interface AndroidAlertWindowState {
  start_minutes: number;
  end_minutes: number;
  overtime_cutoff_minutes: number;
  schedule_key: string;
  schedule_version: number;
  decision: string | null;
  projection_open_until_ms: number | null;
  overtime_until_ms: number | null;
  is_open: boolean;
  normal_window_open: boolean;
  overtime_open: boolean;
  early_start_open: boolean;
  server_now: string;
  server_now_ms: number;
  business_date: string;
  closes_at_ms: number | null;
  updated_at: string | null;
  updated_by: string | null;
}

// Manual ROOT-only 7-day Launcher service-buffer diagnostics. No raw device IDs.
export interface LauncherLogDiagnostics {
  ingress_monitor_started_at?: string | null;
  ingress_http_attempts?: number;
  ingress_http_statuses?: Record<string, number>;
  ingress_last_at?: string | null;
  window_days: number;
  authority: string;
  received: number;
  drive_synced: number;
  pending_drive: number;
  pending_with_error: number;
  first_received_at: string | null;
  last_received_at: string | null;
  recent_failure_sample_count: number;
  recent_failure_classes: Record<string, number>;
  checked_at: string;
  drive_folder_check?: { status: string; can_add_children: boolean | null; folder_url?: string };
}

export async function getLauncherLogDiagnostics(): Promise<LauncherLogDiagnostics> {
  return readJson(await authorizedFetch("/api/admin/launcher/logs/diagnostics", { cache: "no-store" }));
}

export interface RuntimeLogItem {
  id: string;
  name: string;
  created_at: string;
  modified_at?: string;
  size: number;
  severity: "INFO" | "ERROR";
  source: "WEB" | "ANDROID";
}

export interface RuntimeLogList {
  source: "WEB" | "ANDROID";
  items: RuntimeLogItem[];
  count: number;
  next_page_token?: string | null;
}

export interface RuntimeLogDetail {
  file: { id: string; name: string; created_at: string; size: number };
  content: unknown;
}

export interface RootR2LogRecord {
  id: string;
  name: string;
  source: "WEB" | "ANDROID" | "AGENT" | "LAUNCHER" | "MANAGER";
  web_origin?: "WORKER_CHECKPOINT" | "BROWSER" | "WEB" | null;
  severity: "INFO" | "ERROR";
  generated_at: string;
  received_at: string;
  effective_at?: string | null;
  effective_time_source?: "GENERATED_AT" | "RECEIVED_AT_FALLBACK" | "INVALID_BOTH";
  time_fallback_reason?: string | null;
  time_anomaly?: boolean;
  content_size_bytes: number;
  content_sha256: string;
  device_alias: string;
  app_version: string;
  shift_code: string;
}

export interface RootR2LogList {
  records: RootR2LogRecord[];
  cursor: string | null;
  snapshot_at?: string;
  anomalous_time_count?: number;
}

let rootR2Capability: { token: string; expiresAt: number } | null = null;

async function rootR2AuthorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  if (!rootR2Capability || rootR2Capability.expiresAt <= Date.now() + 30_000) {
    const issued = await readJson<{ capability: string; expires_at: string }>(await authorizedFetch("/api/root/r2-logs/capability", { method: "POST" }));
    const expiresAt = Date.parse(issued.expires_at);
    if (!/^[a-f0-9]{64}$/i.test(issued.capability) || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error("R2_CAPABILITY_INVALID");
    rootR2Capability = { token: issued.capability, expiresAt };
  }
  const headers = new Headers(init.headers);
  headers.set("x-supra-log-capability", rootR2Capability.token);
  return authorizedFetch(path, { ...init, headers });
}

export async function getRootR2Logs(from: string, to: string, source = "", severity = "", deviceAlias = "", appVersion = "", shiftCode = "", cursor = "", limit = 100, asOf = ""): Promise<RootR2LogList> {
  const params = new URLSearchParams({ from, to, limit: String(limit) });
  if (cursor) params.set("cursor", cursor);
  if (source) params.set("source", source);
  if (severity) params.set("severity", severity);
  if (deviceAlias) params.set("device_alias", deviceAlias);
  if (appVersion) params.set("app_version", appVersion);
  if (shiftCode) params.set("shift_code", shiftCode);
  if (asOf) params.set("as_of", asOf);
  return readJson(await rootR2AuthorizedFetch(`/api/root/r2-logs?${params.toString()}`, { cache: "no-store" }));
}

export interface RootR2LogBounds {
  earliest: string | null;
  latest: string | null;
  snapshot_at?: string;
  anomalous_time_count?: number;
}

// Earliest/latest stored record (by effective_at) for the selected filters,
// plus server snapshot_at cutoff and anomalous_time_count.
export async function getRootR2LogBounds(source = "", severity = "", deviceAlias = "", appVersion = "", shiftCode = "", asOf = ""): Promise<RootR2LogBounds> {
  const params = new URLSearchParams();
  if (source) params.set("source", source);
  if (severity) params.set("severity", severity);
  if (deviceAlias) params.set("device_alias", deviceAlias);
  if (appVersion) params.set("app_version", appVersion);
  if (shiftCode) params.set("shift_code", shiftCode);
  if (asOf) params.set("as_of", asOf);
  return readJson(await rootR2AuthorizedFetch(`/api/root/r2-logs/bounds?${params.toString()}`, { cache: "no-store" }));
}

export async function getRootR2LogRecord(logId: string): Promise<unknown> {
  if (!/^local_[a-f0-9]{32}$/.test(logId)) throw new Error("INVALID_R2_LOG_ID");
  return readJson(await rootR2AuthorizedFetch(`/api/root/r2-logs/${encodeURIComponent(logId)}`, { cache: "no-store" }));
}

export interface RootR2LogExportQuery {
  from: string;
  to: string;
  source?: string;
  severity?: string;
  device_alias?: string;
  app_version?: string;
  shift_code?: string;
  cursor?: string;
  as_of?: string;
}

export interface RootR2LogExportManifest {
  version: 2;
  export_id: string;
  generated_at?: string;
  timezone?: string;
  effective_time_rule?: string;
  snapshot_at?: string;
  fallback_received_at_count?: number;
  anomalous_time_count?: number;
  query?: RootR2LogExportQuery;
  expires_at: string;
  selected_records: RootR2LogRecord[];
  chunk_count: number;
  content_bytes: number;
  complete?: boolean;
  next_cursor?: string | null;
  failures?: string[];
  manifest_url: string;
  chunk_url_template: string;
}

export interface RootR2LogExportChunk {
  records: Array<{ id: string; body: string }>;
}

function rootR2ExportId(exportId: string): string {
  if (!/^[A-Za-z0-9-]{8,128}$/.test(exportId)) throw new Error("INVALID_R2_EXPORT_ID");
  return encodeURIComponent(exportId);
}

export async function createRootR2LogExport(input: RootR2LogExportQuery): Promise<RootR2LogExportManifest> {
  return readJson(await rootR2AuthorizedFetch("/api/root/r2-logs/export", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  }));
}

export async function getRootR2LogExportChunk(exportId: string, index: number): Promise<RootR2LogExportChunk> {
  if (!Number.isInteger(index) || index < 0 || index > 64) throw new Error("INVALID_R2_EXPORT_CHUNK");
  return readJson(await rootR2AuthorizedFetch(`/api/root/r2-logs/export/${rootR2ExportId(exportId)}/chunk/${index}`, { cache: "no-store" }));
}

export async function revokeRootR2LogExport(exportId: string, reason: string): Promise<{ revoked?: boolean }> {
  const cleanReason = reason.trim().slice(0, 240);
  if (!cleanReason) throw new Error("INVALID_R2_REVOKE");
  return readJson(await rootR2AuthorizedFetch(`/api/root/r2-logs/export/${rootR2ExportId(exportId)}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: cleanReason }),
    cache: "no-store",
  }));
}


export type RootR2AiGrant = {
  grant_id: string;
  label: string;
  grant_mode?: "SCOPED" | "FULL_R2_HISTORY";
  unlimited_history?: boolean;
  unlimited_records?: boolean;
  unlimited_downloads?: boolean;
  sources: Array<"WEB" | "ANDROID" | "LAUNCHER" | "AGENT" | "MANAGER">;
  data_from: string | null;
  data_to: string | null;
  max_records: number | null;
  used_records: number;
  max_downloads: number | null;
  used_downloads: number;
  expires_at: string;
  status: "ACTIVE" | "EXPIRED" | "REVOKED";
  last_used_at: string | null;
  use_count: number;
  created_at: string;
  rotated_at?: string | null;
  revoked_at?: string | null;
  /** Present exactly once, on create and on rotate. The Web app never stores it. */
  token?: string;
  token_header?: string;
  token_once?: boolean;
};

const AI_GRANT_ID = /^[A-Za-z0-9-]{8,128}$/;

export async function createRootR2AiGrant(input: {
  label: string;
  grant_mode?: "SCOPED" | "FULL_R2_HISTORY";
  sources?: Array<"WEB" | "ANDROID" | "LAUNCHER" | "AGENT" | "MANAGER">;
  data_from?: string | null;
  data_to?: string | null;
  max_records?: number | null;
  max_downloads?: number | null;
  expires_in_days: number;
}): Promise<RootR2AiGrant> {
  return readJson(await authorizedFetch("/api/root/r2-logs/ai-grant", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  }));
}

export async function listRootR2AiGrants(): Promise<{ grants: RootR2AiGrant[] }> {
  return readJson(await authorizedFetch("/api/root/r2-logs/ai-grants", { cache: "no-store" }));
}

export async function revokeRootR2AiGrant(grantId: string, reason: string): Promise<{ revoked?: boolean }> {
  if (!AI_GRANT_ID.test(grantId)) throw new Error("INVALID_AI_GRANT_ID");
  const cleanReason = reason.trim().slice(0, 240);
  if (!cleanReason) throw new Error("INVALID_AI_GRANT_REVOKE");
  return readJson(await authorizedFetch("/api/root/r2-logs/ai-grant/" + encodeURIComponent(grantId) + "/revoke", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: cleanReason }),
    cache: "no-store",
  }));
}

export async function rotateRootR2AiGrant(grantId: string, expiresInDays: number): Promise<RootR2AiGrant> {
  if (!AI_GRANT_ID.test(grantId)) throw new Error("INVALID_AI_GRANT_ID");
  return readJson(await authorizedFetch("/api/root/r2-logs/ai-grant/" + encodeURIComponent(grantId) + "/rotate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expires_in_days: expiresInDays }),
    cache: "no-store",
  }));
}

export type SystemResetScope =
  | "PICKER_ACCOUNTS"
  | "REPORTER_ACCOUNTS"
  | "ADMIN_ACCOUNTS"
  | "SKU_MASTER"
  | "OPEN_REPORTS"
  | "BUSINESS_HISTORY"
  | "SERVICE_LOGS"
  | "SESSIONS_DEVICES"
  | "RUNTIME_SETTINGS"
  | "CONFIRMATION_RELAY";

export interface SystemResetPreview {
  counts: Record<string, number>;
  confirmation_relay: { counts: Record<string, number>; pending_jobs: number; status: string };
  root_preserved: boolean;
}

export interface SystemResetChallenge {
  status: string;
  challenge_id: string;
  expires_at: string;
  email_hint: string;
}

export interface SystemResetResult {
  status: string;
  scopes: SystemResetScope[];
  firebase_accounts_deleted: number;
  firestore_documents_deleted: number;
  root_preserved: boolean;
  external_google_sheet_drive_untouched: boolean;
  before?: Record<string, number>;
  after?: Record<string, number>;
}

export interface SystemStatusSnapshot {
  generated_at: string;
  environment: string;
  source_commit: string | null;
  core: Record<string, unknown>;
  providers: Record<string, unknown>;
  limits: Record<string, unknown>;
  refresh_policy: Record<string, unknown>;
}

export interface AdminReportBatch {
  batch_id: string;
  sku: string;
  product_name: string;
  status: "PENDING" | "HAS_STOCK" | "SKIP_ALLOWED" | "CLOSED";
  first_report_at: string;
  resolved_at: string | null;
  resolved_by_user_id: string | null;
  resolved_by_display_name?: string | null;
  resolved_by_employee_code?: string | null;
  resolution: "HAS_STOCK" | "SKIP_ALLOWED" | null;
  resolution_source?: string | null;
  correction_deadline_at: string | null;
  open_ticket_count: number;
  total_ticket_count: number;
}

export interface StoredSession {
  id_token: string;
  refresh_token: string;
  expires_at: number;
  user: AppProfile;
  session_generation?: number;
  session_channel?: "WEB" | "ANDROID";
}

interface LoginResponse {
  id_token: string;
  refresh_token: string;
  expires_in: number;
  session_generation?: number;
  session_channel?: "WEB" | "ANDROID";
  user: AppProfile;
}

let session: StoredSession | null = loadSession();
let commandSessionOwner: object = {};
let refreshPromise: Promise<void> | null = null;

function webDeviceId(): string {
  try {
    const existing = localStorage.getItem(WEB_DEVICE_KEY);
    if (existing && /^[A-Za-z0-9._:-]{8,160}$/.test(existing)) return existing;
    const created = `web:${crypto.randomUUID()}`;
    localStorage.setItem(WEB_DEVICE_KEY, created);
    return created;
  } catch {
    return "web:browser";
  }
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryAfterHeader: string | null = null,
    public readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function loadSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredSession;
    if (!parsed.id_token || !parsed.refresh_token || !parsed.user) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveSession(next: StoredSession | null): void {
  if (!next || !session || interactiveIntentOwner(next.id_token, next.user.user_id) !== interactiveIntentOwner(session.id_token, session.user.user_id)) clearIntents();
  if (!next || !session || next.id_token !== session.id_token || next.user.user_id !== session.user.user_id ||
      next.user.role !== session.user.role || next.user.base_role !== session.user.base_role || next.user.status !== session.user.status) commandSessionOwner = {};
  session = next;
  sessionStorage.removeItem(LEGACY_SESSION_KEY);
  if (!next) localStorage.removeItem(SESSION_KEY);
  else localStorage.setItem(SESSION_KEY, JSON.stringify(next));
}

export async function readJson<T>(response: Response): Promise<T> {
  const retryAfterHeader = response.status === 429 ? response.headers.get("retry-after") : null;
  const intent = responseIntents.get(response);
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (intent) {
      throw new ApiError(
        response.status,
        "UNKNOWN_MUTATION_OUTCOME",
        "Chưa xác minh kết quả thao tác. Vui lòng thử lại chính thao tác vừa gửi.",
        retryAfterHeader,
      );
    }
    if (response.status === 429) {
      throw new ApiError(429, "HTTP_429", "HTTP 429", retryAfterHeader, null);
    }
    throw error;
  }
  let payload: unknown = null;
  try {
    payload = JSON.parse(text);
  } catch {
    const type = response.headers.get("content-type") || "unknown";
    if (intent) {
      throw new ApiError(
        response.status,
        "UNKNOWN_MUTATION_OUTCOME",
        "Chưa xác minh kết quả thao tác. Vui lòng thử lại chính thao tác vừa gửi.",
        retryAfterHeader,
      );
    }
    throw new ApiError(
      response.status,
      "INVALID_API_RESPONSE",
      `API trả dữ liệu không hợp lệ (HTTP ${response.status}, ${type}).`,
      retryAfterHeader,
    );
  }
  const record = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : null;
  if (intent && (!record || Object.keys(record).length === 0)) {
    throw new ApiError(
      response.status,
      "UNKNOWN_MUTATION_OUTCOME",
      "Chưa xác minh kết quả thao tác. Vui lòng thử lại chính thao tác vừa gửi.",
      retryAfterHeader,
    );
  }
  if (intent && record) settleIntent(intent, response.status);
  if (!response.ok) {
    const rawRetryAfterSeconds = record ? record.retry_after_seconds : undefined;
    const retryAfterSeconds = typeof rawRetryAfterSeconds === "number" && Number.isFinite(rawRetryAfterSeconds)
      ? rawRetryAfterSeconds
      : null;
    const errorCode = record && typeof record.error === "string" && record.error.trim().length > 0
      ? record.error
      : `HTTP_${response.status}`;
    const errorMessage = record && typeof record.message === "string" && record.message.trim().length > 0
      ? record.message
      : record && typeof record.error === "string" && record.error.trim().length > 0
        ? record.error
        : `HTTP ${response.status}`;
    throw new ApiError(
      response.status,
      errorCode,
      errorMessage,
      retryAfterHeader ?? response.headers.get("retry-after"),
      retryAfterSeconds,
    );
  }
  return payload as T;
}

export function hasSession(): boolean {
  return Boolean(session?.id_token && session?.refresh_token && session?.user);
}

export function getStoredProfile(): AppProfile | null {
  return session?.user || null;
}

export function getSessionDiagnosticIdentity(): {
  user_id: string;
  session_generation: number;
  session_channel: "WEB" | "ANDROID";
} | null {
  if (!session?.user?.user_id || !session.session_generation) return null;
  return {
    user_id: session.user.user_id,
    session_generation: Math.max(1, Math.trunc(Number(session.session_generation))),
    session_channel: session.session_channel || "WEB",
  };
}

export function clearSession(): void {
  saveSession(null);
}

function apiRouteSummary(path: string): { path: string; query_keys: string[] } {
  try {
    const url = new URL(path, window.location.origin);
    return { path: url.pathname.slice(0, 240), query_keys: [...url.searchParams.keys()].slice(0, 20) };
  } catch {
    return { path: String(path || "").split("?")[0].slice(0, 240), query_keys: [] };
  }
}

function emitApiTelemetry(detail: Record<string, unknown>): void {
  window.dispatchEvent(new CustomEvent("supra:api-telemetry", { detail }));
}

export async function loginWithPassword(username: string, password: string, force = false): Promise<AppProfile> {
  const started = performance.now();
  try {
    const response = await fetch(`${API_BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        username,
        password,
        client_type: "WEB",
        device_id: webDeviceId(),
        force,
      }),
    });
    emitApiTelemetry({
      name: "auth_login",
      method: "POST",
      route: "/api/auth/login",
      status: response.status,
      duration_ms: performance.now() - started,
    });
    const result = await readJson<LoginResponse>(response);
    saveSession({
      id_token: result.id_token,
      refresh_token: result.refresh_token,
      expires_at: Date.now() + Math.max(60, Number(result.expires_in || 3600)) * 1000,
      user: result.user,
      session_generation: result.session_generation,
      session_channel: result.session_channel || "WEB",
    });
    return result.user;
  } catch (error) {
    emitApiTelemetry({
      name: "auth_login",
      method: "POST",
      route: "/api/auth/login",
      duration_ms: performance.now() - started,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export function getAuthSessionSnapshot(): StoredSession | null {
  return session ? { ...session, user: { ...session.user } } : null;
}

// Opaque RAM identity for in-flight ownership; never serialized or used as auth.
export function getCommandSessionOwner(): object | null { return session ? commandSessionOwner : null; }

export async function logoutInteractiveSession(): Promise<void> {
  if (!session?.id_token) return;
  try {
    await fetch(`${API_BASE_URL}/api/auth/logout`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${session.id_token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ device_id: webDeviceId() }),
    });
  } catch {
    // Best-effort server release; local logout still wins.
  }
}

export async function requestPrivilegedOneTimeCode(username: string): Promise<string> {
  const response = await fetch(`${API_BASE_URL}/api/auth/privileged-code`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ username: username.trim() }),
  });
  const result = await readJson<{ status: string; message?: string }>(response);
  return result.message || "Đã gửi mật khẩu một lần tới email quản trị.";
}

export async function requestPasswordReset(username: string, email: string): Promise<string> {
  const response = await fetch(`${API_BASE_URL}/api/auth/password-reset`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ username: username.trim(), email: email.trim() }),
  });
  const result = await readJson<{ status: string; message?: string }>(response);
  return result.message || "Nếu thông tin tài khoản và email khớp, hệ thống đã gửi liên kết đặt lại mật khẩu.";
}

export async function confirmPasswordReset(token: string, newPassword: string): Promise<string> {
  const response = await fetch(`${API_BASE_URL}/api/auth/password-reset/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ token: token.trim(), new_password: newPassword }),
  });
  const result = await readJson<{ status: string; message?: string }>(response);
  return result.message || "Đã đặt lại mật khẩu. Hãy đăng nhập lại.";
}

export async function updateMyAuthEmail(email: string): Promise<AppProfile> {
  const result = await readJson<{ user: AppProfile }>(await authorizedFetch("/api/auth/email", {
    method: "PUT",
    body: JSON.stringify({ email }),
  }));
  if (session) saveSession({ ...session, user: result.user });
  return result.user;
}

async function refreshSession(): Promise<void> {
  if (!session?.refresh_token) throw new Error("Phiên đăng nhập đã hết hạn.");
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const started = performance.now();
    try {
      const response = await fetch(`${API_BASE_URL}/api/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ refresh_token: session!.refresh_token }),
      });
      emitApiTelemetry({
        name: "auth_refresh",
        method: "POST",
        route: "/api/auth/refresh",
        status: response.status,
        duration_ms: performance.now() - started,
      });
      const result = await readJson<{ id_token: string; refresh_token: string; expires_in: number }>(response);
      saveSession({
        ...session!,
        id_token: result.id_token,
        refresh_token: result.refresh_token,
        expires_at: Date.now() + Math.max(60, Number(result.expires_in || 3600)) * 1000,
      });
    } catch (error) {
      emitApiTelemetry({
        name: "auth_refresh",
        method: "POST",
        route: "/api/auth/refresh",
        duration_ms: performance.now() - started,
        error: error instanceof Error ? error.message : String(error),
      });
      clearSession();
      throw error;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

export async function authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  if (!session) throw new Error("Chưa đăng nhập.");
  const started = performance.now();
  const method = String(init.method || "GET").toUpperCase();
  let intent: ReturnType<typeof beginIntent> | null = null;
  // One key survives a lost WS response, HTTP hedge and token retry. Never queue offline.
  if (method === "POST" && commandOperation(path, method) && typeof init.body === "string") {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (navigator.onLine === false) throw new Error("Cần kết nối dịch vụ để thực hiện thao tác.");
    intent = beginIntent(interactiveIntentOwner(session.id_token, session.user.user_id), commandOperation(path, method)!, body,
      String(body.d173_request_id || body.request_id || crypto.randomUUID()));
    body.request_id = body.d173_request_id = intent.requestId;
    init = { ...init, body: JSON.stringify(body) };
  }
  const route = apiRouteSummary(path);
  let refreshedBeforeRequest = false;
  let retriedAfter401 = false;
  let httpAttempts = 0;
  let websocketFramesSent = 0;
  try {
    if (session.expires_at <= Date.now() + 60_000) {
      refreshedBeforeRequest = true;
      await refreshSession();
    }
    if (!session) throw new Error("Phiên đăng nhập đã hết hạn.");
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${session.id_token}`);
    headers.set("accept", "application/json");
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const owner = commandSessionOwner;
    let response = await negotiatedCommandFetch(path, init, owner, () => Boolean(session) && commandSessionOwner === owner,
      () => { httpAttempts++; return fetch(`${API_BASE_URL}${path}`, { ...init, headers }); },
      () => { websocketFramesSent++; });
    if (!session || commandSessionOwner !== owner) throw new Error("SESSION_CHANGED");
    if (response.status === 401) {
      const authFailure = await response.clone().json().catch(() => null) as { error?: string } | null;
      const terminalSessionError = ["SESSION_REPLACED", "AUTH_REQUIRED", "INVALID_AUTH_TOKEN", "USER_NOT_ACTIVE"].includes(
        String(authFailure?.error || "").toUpperCase(),
      );
      if (terminalSessionError) {
        clearSession();
        window.dispatchEvent(new CustomEvent("supra:session-changed", { detail: { reason: authFailure?.error || "AUTH_REQUIRED" } }));
      } else if (session?.refresh_token) {
        retriedAfter401 = true;
        await refreshSession();
        if (!session) return response;
        const retryHeaders = new Headers(init.headers);
        retryHeaders.set("authorization", `Bearer ${session.id_token}`);
        retryHeaders.set("accept", "application/json");
        if (init.body && !retryHeaders.has("content-type")) retryHeaders.set("content-type", "application/json");
        const retryOwner = commandSessionOwner;
        httpAttempts++;
        response = await fetch(`${API_BASE_URL}${path}`, { ...init, headers: retryHeaders });
        if (!session || commandSessionOwner !== retryOwner) throw new Error("SESSION_CHANGED");
      }
    }
    emitApiTelemetry({
      name: "authorized_request",
      method,
      route: route.path,
      query_keys: route.query_keys,
      status: response.status,
      ok: response.ok,
      refreshed_before_request: refreshedBeforeRequest,
      retried_after_401: retriedAfter401,
      transport: websocketFramesSent > 0 ? (httpAttempts > 0 ? "WS_HTTP_HEDGE" : "WEBSOCKET") : "HTTP",
      http_attempts: httpAttempts,
      websocket_frames_sent: websocketFramesSent,
      duration_ms: performance.now() - started,
    });
    if (intent) responseIntents.set(response, intent);
    return response;
  } catch (error) {
    emitApiTelemetry({
      name: "authorized_request",
      method,
      route: route.path,
      query_keys: route.query_keys,
      refreshed_before_request: refreshedBeforeRequest,
      retried_after_401: retriedAfter401,
      transport: websocketFramesSent > 0 ? (httpAttempts > 0 ? "WS_HTTP_HEDGE" : "WEBSOCKET") : "HTTP",
      http_attempts: httpAttempts,
      websocket_frames_sent: websocketFramesSent,
      duration_ms: performance.now() - started,
      error: error instanceof Error ? error.message : String(error),
    });
    if (intent && !(error instanceof ApiError) && (!(error instanceof Error) || error.message !== "SESSION_CHANGED")) {
      throw new ApiError(0, "UNKNOWN_MUTATION_OUTCOME", "Chưa xác minh kết quả thao tác. Vui lòng thử lại chính thao tác vừa gửi.");
    }
    throw error;
  }
}

export async function getMyProfile(): Promise<AppProfile> {
  const result = (await readJson<{ user: AppProfile }>(await authorizedFetch("/api/auth/me"))).user;
  if (session) saveSession({ ...session, user: result });
  return result;
}

export async function setRootEffectiveRole(role: "PICKER" | "REPORTER" | "ADMIN" | "PICKPACK_ADMIN" | "OBPP_COORDINATOR" | "ROOT"): Promise<AppProfile> {
  const result = await readJson<{ user: AppProfile }>(await authorizedFetch("/api/auth/root-role", {
    method: "PUT",
    body: JSON.stringify({ role }),
  }));
  if (session) saveSession({ ...session, user: result.user });
  return result.user;
}

export async function changeMyPassword(currentPassword: string, newPassword: string): Promise<void> {
  await readJson(await authorizedFetch("/api/auth/change-password", {
    method: "PUT",
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
  }));
}

export async function getHrSource(): Promise<HrSourceResponse> {
  return readJson(await authorizedFetch("/api/admin/hr-source"));
}

export async function saveHrSource(sheetUrl: string, tabName: string, employeeCodeHeader: string, fullNameHeader: string, contractorHeader: string): Promise<HrSourceSaveResponse> {
  return readJson(await authorizedFetch("/api/admin/hr-source-v2", {
    method: "PUT",
    body: JSON.stringify({
      sheet_url: sheetUrl,
      tab_name: tabName,
      employee_code_header: employeeCodeHeader,
      full_name_header: fullNameHeader,
      contractor_header: contractorHeader,
    }),
  }));
}

export async function importSkuChunk(
  items: SkuItem[],
  options: { requestId: string; sourceHash: string; dryRun?: boolean; confirmNameChanges?: boolean; expectedCatalogRevision?: number },
): Promise<SkuImportChunkResult> {
  return readJson(await authorizedFetch("/api/admin/skus/import", {
    method: "POST",
    body: JSON.stringify({
      request_id: options.requestId,
      source_hash: options.sourceHash,
      dry_run: Boolean(options.dryRun),
      confirm_name_changes: Boolean(options.confirmNameChanges),
      expected_catalog_revision: options.expectedCatalogRevision,
      items,
    }),
  }));
}

export type SkuFullReplaceResult = {
  status: "PREVIEW" | "DONE";
  source_hash: string;
  catalog_revision: number;
  source_rows: number;
  previous_active: number;
  created: number;
  renamed: number;
  area_updated: number;
  reactivated: number;
  hidden: number;
  unchanged: number;
  name_conflicts: Array<{ sku:string; current:string; incoming:string }>;
  area_conflicts: Array<{ sku:string; current:string; incoming:string }>;
  completed_at?: string;
};

export async function importSkuFullReplace(
  items: SkuItem[],
  options: { requestId:string; dryRun?:boolean; expectedCatalogRevision?:number;
    expectedSourceHash?:string; confirmFullReplace?:boolean; confirmNameChanges?:boolean },
): Promise<SkuFullReplaceResult> {
  return readJson(await authorizedFetch("/api/admin/skus/full-replace", {
    method: "POST",
    body: JSON.stringify({
      request_id:options.requestId,
      dry_run:options.dryRun===true,
      expected_catalog_revision:options.expectedCatalogRevision,
      expected_source_hash:options.expectedSourceHash,
      confirm_full_replace:options.confirmFullReplace===true,
      confirm_name_changes:options.confirmNameChanges===true,
      items:items.map(({sku,product_name,area})=>({sku,product_name,...(area?{area}:{})})),
    }),
  }));
}

export async function searchSkus(query = "", limit = 100, offset = 0): Promise<SkuSearchPage> {
  const params = new URLSearchParams({ query, limit: String(limit), offset: String(Math.max(0, offset)) });
  return readJson(await authorizedFetch(`/api/skus?${params.toString()}`));
}

export async function getSkuCatalogInfo(): Promise<SkuCatalogInfo> {
  return readJson(await authorizedFetch("/api/skus/catalog-info"));
}

export async function getSkuCatalogProvenance(): Promise<SkuCatalogProvenance> {
  return readJson(await authorizedFetch("/api/admin/skus/catalog-provenance"));
}

export async function getSkuCatalogPage(after = "", limit = 2000): Promise<SkuCatalogPage> {
  const params = new URLSearchParams({ after, limit: String(limit) });
  return readJson(await authorizedFetch(`/api/skus/catalog?${params.toString()}`));
}

export async function getReporterQueue(limit = 100, offset = 0): Promise<{ items: ReporterBatch[]; count: number; total: number; limit: number; offset: number; server_now?: string; sla_configured?: boolean; sla?: SlaConfig | null }> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  return readJson(await authorizedFetch(`/api/reporter/queue?${params.toString()}`));
}

export async function getReporterOverdue(limit = 100, offset = 0, suffix = ""): Promise<{ items: ReporterOverdueBatch[]; count: number; total: number; limit: number; offset: number; server_now?: string; enabled?: boolean; auto_skip_mode?: AutoSkipMode | null }> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(Math.max(0, offset)) });
  if (suffix) params.set("sku_suffix", suffix);
  return readJson(await authorizedFetch(`/api/reporter/overdue?${params.toString()}`));
}


type ReporterCountersResponse = {
  queue_total: number;
  overdue_total: number;
  recent_total: number;
  has_stock_total?: number;
  skip_allowed_total?: number;
  automatic_skipped_total?: number;
  withdrawn_total?: number;
  auto_skip_enabled?: boolean;
  auto_skip_mode?: AutoSkipMode | null;
  filter_status: string;
  from: string;
  to: string;
  server_now?: string;
};
let reporterCountersInFlight: {
  owner: StoredSession;
  path: string;
  promise: Promise<ReporterCountersResponse>;
} | null = null;

// D171 H: coalesce only identical simultaneous counter reads in the SAME
// authenticated session. No TTL/cache, no polling or new endpoint; session
// replacement/revocation never shares an in-flight result with the next user.
export async function getReporterCounters(
  status = "",
  from = "",
  to = "",
): Promise<ReporterCountersResponse> {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const path = `/api/reporter/counters?${params.toString()}`;
  const owner = session;
  if (!owner) throw new Error("Chưa đăng nhập.");
  const existing = reporterCountersInFlight;
  if (existing && existing.owner === owner && existing.path === path) {
    return existing.promise;
  }
  const pending = (async () => readJson<ReporterCountersResponse>(await authorizedFetch(path)))();
  reporterCountersInFlight = { owner, path, promise: pending };
  try {
    return await pending;
  } finally {
    if (reporterCountersInFlight?.promise === pending) reporterCountersInFlight = null;
  }
}

export async function getReporterRecent(
  limit = 50,
  offset = 0,
  status = "",
  from = "",
  to = "",
  suffix = "",
  pickerRows = false,
  includeTotals = false,
): Promise<{
  items: ReporterRecentBatch[];
  count: number;
  total: number;
  limit: number;
  offset: number;
  filter_status: string;
  server_now?: string;
  server_now_ms?: number;
  totals_included?: boolean;
  totals: {
    has_stock: number;
    skip_allowed: number;
    automatic_skipped: number;
    withdrawn: number;
    ack_target_count: number;
    acknowledged_count: number;
    displayed_count: number;
  };
}> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(Math.max(0, offset)) });
  if (status) params.set("status", status);
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (suffix) params.set("sku_suffix", suffix);
  if (pickerRows) params.set("picker_rows", "1");
  if (includeTotals) params.set("include_totals", "1");
  return readJson(await authorizedFetch(`/api/reporter/recent?${params.toString()}`));
}

export async function getReporterBatchTickets(batchId: string): Promise<{ batch_id: string; items: BatchPickerTicket[]; count: number }> {
  return readJson(await authorizedFetch(`/api/reporter/batch-tickets?batch_id=${encodeURIComponent(batchId)}`));
}

export async function resolveReporterBatch(batchId: string, resolution: "HAS_STOCK" | "SKIP_ALLOWED", readModel?: D173ReadModelRequest): Promise<unknown> {
  return readJson(await authorizedFetch("/api/reporter/batches/resolve", {
    method: "POST",
    body: JSON.stringify({ request_id: crypto.randomUUID(), batch_id: batchId, resolution, ...(readModel ? { read_model: readModel } : {}) }),
  }));
}

export async function correctReporterBatch(
  batchId: string,
  target: "PENDING" | "SKIP_ALLOWED" | "HAS_STOCK",
  expectedVersion: number,
  readModel?: D173ReadModelRequest,
): Promise<unknown> {
  return readJson(await authorizedFetch("/api/reporter/batches/correct", {
    method: "POST",
    body: JSON.stringify({
      request_id: crypto.randomUUID(),
      batch_id: batchId,
      target,
      expected_version: expectedVersion,
      ...(readModel ? { read_model: readModel } : {}),
    }),
  }));
}

export async function getAdminSla(): Promise<SlaResponse> {
  // D141: management authority reads must bypass browser HTTP cache. The service
  // already returns no-store, but Request.cache makes the client intent explicit.
  return readJson(await authorizedFetch("/api/admin/sla", { cache: "no-store" }));
}

export async function saveAdminSla(input: {
  warning_minutes: number;
  warning_enabled: boolean;
  escalation_minutes: number;
  escalation_enabled: boolean;
  auto_skip_minutes: number;
  auto_skip_enabled: boolean;
  auto_skip_mode: AutoSkipMode;
  skip_to_stock_enabled: boolean;
  skip_to_stock_minutes: number;
  expected_policy_version: number;
  request_id: string;
  current_password: string;
}): Promise<SlaResponse> {
  return readJson(await authorizedFetch("/api/admin/sla", {
    method: "PUT",
    cache: "no-store",
    body: JSON.stringify(input),
  }));
}

export async function getAdminOperationalInsights(from: string, to: string): Promise<OperationalInsights> {
  const params = new URLSearchParams({ from, to });
  return readJson(await authorizedFetch(`/api/admin/operational-insights?${params.toString()}`));
}

export async function getD167AreaSummary(fromVn: string, toVn: string): Promise<D167AreaSummary> {
  const params = new URLSearchParams({ from: fromVn, to: toVn });
  return readJson(await authorizedFetch(`/api/admin/d167/report/summary?${params.toString()}`));
}

export async function getAdminOverview(from: string, to: string, fromVn: string, toVn: string): Promise<AdminOverview> {
  const params = new URLSearchParams({ from, to, day_from: fromVn, day_to: toVn });
  return readJson(await authorizedFetch(`/api/admin/overview?${params.toString()}`));
}

export async function getAdminDashboard(from: string, to: string): Promise<AdminDashboard> {
  const params = new URLSearchParams({ from, to });
  return readJson(await authorizedFetch(`/api/admin/dashboard?${params.toString()}`));
}

export async function getAdminReporting(options: {
  from: string;
  to: string;
  status?: string;
  area?: "LTA" | "SHELVING" | "UNKNOWN";
  query?: string;
  limit?: number;
  offset?: number;
}): Promise<AdminReportingPage> {
  const params = new URLSearchParams({
    from: options.from,
    to: options.to,
    limit: String(options.limit || 100),
    offset: String(options.offset || 0),
  });
  if (options.status) params.set("status", options.status);
  if (options.area) params.set("area", options.area);
  if (options.query) params.set("query", options.query);
  return readJson(await authorizedFetch(`/api/admin/reporting?${params.toString()}`));
}

export async function getAdminReportingDetail(options: {
  from: string;
  to: string;
  status?: string;
  area?: "LTA" | "SHELVING" | "UNKNOWN";
  query?: string;
  batchId?: string;
  limit?: number;
  offset?: number;
}): Promise<AdminReportingDetailPage> {
  const params = new URLSearchParams({
    from: options.from,
    to: options.to,
    limit: String(options.limit || 500),
    offset: String(options.offset || 0),
  });
  if (options.status) params.set("status", options.status);
  if (options.area) params.set("area", options.area);
  if (options.query) params.set("query", options.query);
  if (options.batchId) params.set("batch_id", options.batchId);
  return readJson(await authorizedFetch(`/api/admin/reporting-detail?${params.toString()}`));
}

export async function getAdminReports(limit = 100, status = ""): Promise<{ items: AdminReportBatch[]; count: number }> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (status) params.set("status", status);
  return readJson(await authorizedFetch(`/api/admin/reports?${params.toString()}`));
}

let presenceInFlight: { owner: StoredSession; promise: Promise<RealtimePresence> } | null = null;
export async function getRealtimePresence(): Promise<RealtimePresence> {
  const owner = session;
  if (!owner) throw new Error("Chưa đăng nhập.");
  if (presenceInFlight?.owner === owner) return presenceInFlight.promise;
  const promise = (async () => readJson<RealtimePresence>(await authorizedFetch("/api/realtime/presence")))();
  presenceInFlight = { owner, promise };
  try { return await promise; }
  finally { if (presenceInFlight?.promise === promise) presenceInFlight = null; }
}

export async function uploadRuntimeLog(payload: {
  source: "WEB" | "ANDROID";
  severity: "INFO" | "ERROR";
  reason: string;
  generated_at: string;
  device: Record<string, unknown>;
  payload: unknown;
  bundle_id?: string;
  content_sha256?: string;
  receipt_capabilities?: string[];
  boundary_id?: string;
  trace_id?: string;
}): Promise<{
  status: string;
  archive_status?: "DRIVE_SYNCED" | "CORE_STAGED" | "DEFERRED";
  receipt_version?: number;
  durable?: boolean;
  bundle_id?: string;
  content_sha256?: string;
  receipt_id?: string;
  stored_at?: string;
  file?: { id?: string; name?: string; created_at?: string; size?: number };
}> {
  return readJson(await authorizedFetch("/api/logs/upload", {
    method: "POST",
    body: JSON.stringify(payload),
  }));
}

export async function getDashboardPreference(): Promise<DashboardPreferenceResponse> {
  return readJson(await authorizedFetch("/api/admin/dashboard-preference"));
}

export async function saveDashboardPreference(from: string, to: string): Promise<DashboardPreferenceResponse> {
  return readJson(await authorizedFetch("/api/admin/dashboard-preference", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ from, to }),
  }));
}

export async function getAdminAuditHistory(options: {
  role?: string;
  query?: string;
  limit?: number;
  offset?: number;
  cursor?: string;
  days?: number;
  from?: string;
  to?: string;
} = {}): Promise<AdminAuditPage> {
  const params = new URLSearchParams({
    limit: String(options.limit || 100),
    offset: String(options.offset || 0),
  });
  if (options.role) params.set("role", options.role);
  if (options.query) params.set("query", options.query);
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.from && options.to) { params.set("from", options.from); params.set("to", options.to); }
  else params.set("days", String([30, 60, 90].includes(Number(options.days)) ? Number(options.days) : 30));
  return readJson(await authorizedFetch(`/api/admin/audit-history?${params.toString()}`));
}

export async function getPdaAppRelease(): Promise<{ status: string; release: PdaAppRelease }> {
  return readJson(await authorizedFetch("/api/admin/pda-app"));
}

export async function getAgentAppRelease(): Promise<{ status: string; release: AgentAppRelease }> {
  return readJson(await authorizedFetch("/api/admin/agent-app"));
}

export interface D167MealState {
  day_vn: string;
  server_now: string;
  lunch: { choice: "EARLY" | "LATE"; start_ms: number; end_ms: number; confirmed_at: string; confirmed_by: string; confirmed_name: string } | null;
  dinner: { choice: "EARLY" | "LATE"; start_ms: number; end_ms: number; confirmed_at: string; confirmed_by: string; confirmed_name: string } | null;
  lunch_prompt_due: boolean;
  dinner_prompt_due: boolean;
  unconfirmed_fallback: string;
}

export interface D167ShiftHistory {
  from_vn: string; to_vn: string; days: number;
  meals: Array<{ day_vn: string; period: "LUNCH" | "DINNER"; choice: "EARLY" | "LATE"; confirmed_at: string; confirmed_by: string; confirmed_name: string }>;
  events: Array<{ action: string; at: string; actor: string; target: string; day_vn: string; details: { period: string; before_choice: string; choice: string; decision: string; open_until_ms: number; version: number } }>;
}
export async function getD167ShiftHistory(days = 7): Promise<D167ShiftHistory> {
  return readJson(await authorizedFetch("/api/reporter/shift-history?days=" + Math.min(60, Math.max(1, days)), { cache: "no-store" }));
}

export async function getD167MealState(): Promise<D167MealState> {
  return readJson(await authorizedFetch("/api/reporter/meal-break"));
}

export async function confirmD167Meal(
  period: "LUNCH" | "DINNER",
  choice: "EARLY" | "LATE",
): Promise<{ status: string; day_vn: string; period: string; choice: string; confirmed_at: string }> {
  return readJson(await authorizedFetch("/api/reporter/meal-break", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ period, choice }),
  }));
}

export async function editD167Meal(
  period: "LUNCH" | "DINNER",
  choice: "EARLY" | "LATE",
  password: string,
  dayVn: string,
  expectedConfirmedAt: string,
): Promise<{ status: string; day_vn: string; period: string; choice: string; confirmed_at: string }> {
  return readJson(await authorizedFetch("/api/reporter/meal-break/edit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      period, choice, current_password: password,
      expected_day_vn: dayVn, expected_confirmed_at: expectedConfirmedAt,
    }),
  }));
}

export async function getAndroidAlertWindow(): Promise<AndroidAlertWindowState> {
  return readJson(await authorizedFetch("/api/admin/alert-window"));
}

export async function updateAndroidAlertWindow(
  action: "EXTEND_ONE_HOUR" | "STOP_OVERTIME",
): Promise<AndroidAlertWindowState> {
  return readJson(await authorizedFetch("/api/admin/alert-window", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action }),
  }));
}

export async function getRuntimeLogs(
  source: "WEB" | "ANDROID",
  limit = 50,
  days = 30,
  pageToken = "",
  from = "",
  to = "",
): Promise<RuntimeLogList> {
  const params = new URLSearchParams({
    source,
    limit: String(Math.max(1, Math.min(200, limit))),
    days: String([30, 60, 90].includes(Number(days)) ? Number(days) : 30),
  });
  if (from && to) { params.set("from", from); params.set("to", to); }
  if (pageToken) params.set("page_token", pageToken);
  return readJson(await authorizedFetch(`/api/admin/logs?${params.toString()}`));
}

export async function getRuntimeLogDetail(fileId: string): Promise<RuntimeLogDetail> {
  const params = new URLSearchParams({ file_id: fileId });
  return readJson(await authorizedFetch(`/api/admin/logs/file?${params.toString()}`));
}

export async function getSystemResetPreview(includeRelay = false): Promise<SystemResetPreview> {
  const suffix = includeRelay ? "?relay=1" : "";
  return readJson(await authorizedFetch(`/api/root/system-reset/preview${suffix}`));
}

export async function requestSystemResetChallenge(
  scopes: SystemResetScope[],
  password: string,
): Promise<SystemResetChallenge> {
  return readJson(await authorizedFetch("/api/root/system-reset/challenge", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopes, password }),
  }));
}

export async function executeSystemReset(
  challengeId: string,
  code: string,
): Promise<SystemResetResult> {
  return readJson(await authorizedFetch("/api/root/system-reset/execute", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ challenge_id: challengeId, code }),
  }));
}

export async function getSystemStatus(fresh = false): Promise<SystemStatusSnapshot> {
  const suffix = fresh ? "?fresh=1" : "";
  return readJson(await authorizedFetch(`/api/admin/system-status${suffix}`));
}

export type ContractorItem = { name: string; picker_count: number };
export async function listContractors(): Promise<{ items: ContractorItem[]; total: number }> {
  return readJson(await authorizedFetch("/api/admin/contractors"));
}
export async function changeContractor(
  action: "CREATE" | "RENAME" | "DELETE",
  name: string,
  previousName = "",
): Promise<{ status: string }> {
  return readJson(await authorizedFetch("/api/admin/contractors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, name, previous_name: previousName }),
  }));
}

export async function listManagedUsers(options: {
  query?: string;
  role?: string;
  status?: string;
  shortageReporting?: string;
  limit?: number;
  offset?: number;
} = {}): Promise<{ items: ManagedUser[]; count: number; total: number; limit: number; offset: number }> {
  const params = new URLSearchParams({
    limit: String(options.limit || 100),
    offset: String(options.offset || 0),
  });
  if (options.query) params.set("query", options.query);
  if (options.role) params.set("role", options.role);
  if (options.status) params.set("status", options.status);
  if (options.shortageReporting) params.set("shortage_reporting", options.shortageReporting);
  return readJson(await authorizedFetch(`/api/admin/users?${params.toString()}`));
}

export async function createManagedUser(
  username: string,
  displayName: string,
  role: "ADMIN" | "PICKPACK_ADMIN" | "REPORTER" | "OBPP_COORDINATOR",
  password: string,
  authEmail = "",
): Promise<ManagedUser> {
  const result = await readJson<{ user: ManagedUser }>(await authorizedFetch("/api/admin/users", {
    method: "POST",
    body: JSON.stringify({ request_id: crypto.randomUUID(), username, display_name: displayName, role, password, auth_email: authEmail }),
  }));
  return result.user;
}

export async function updateManagedUser(
  userId: string,
  displayName: string,
  status: "ACTIVE" | "DISABLED",
  authEmail?: string,
  role?: "ADMIN" | "PICKPACK_ADMIN" | "REPORTER" | "OBPP_COORDINATOR",
): Promise<ManagedUser> {
  const result = await readJson<{ user: ManagedUser }>(await authorizedFetch("/api/admin/users", {
    method: "PATCH",
    body: JSON.stringify({
      request_id: crypto.randomUUID(),
      user_id: userId,
      display_name: displayName,
      status,
      ...(authEmail == null ? {} : { auth_email: authEmail }),
      ...(role == null ? {} : { role }),
    }),
  }));
  return result.user;
}

export async function setManagedUserPassword(userId: string, password: string): Promise<void> {
  await readJson(await authorizedFetch("/api/admin/users/password", {
    method: "PUT",
    body: JSON.stringify({ request_id: crypto.randomUUID(), user_id: userId, password }),
  }));
}

export async function deleteManagedUsers(userIds: string[]): Promise<{ status: string; affected: number; firebase_cleanup: string }> {
  return readJson(await authorizedFetch("/api/admin/users/delete", {
    method: "POST",
    body: JSON.stringify({
      request_id: crypto.randomUUID(),
      user_ids: userIds,
    }),
  }));
}

export async function updatePickerAccounts(
  action: "ENABLE" | "DISABLE" | "DELETE" | "REPORTING_ENABLE" | "REPORTING_DISABLE",
  userIds: string[] = [],
  all = false,
  excludedUserIds: string[] = [],
  expectedTargetCount?: number,
): Promise<{ status: string; action: string; affected: number; affected_user_ids?: string[] }> {
  return readJson(await authorizedFetch("/api/admin/pickers/bulk", {
    method: "POST",
    body: JSON.stringify({
      request_id: crypto.randomUUID(),
      action,
      all,
      user_ids: all ? [] : userIds,
      excluded_user_ids: all ? excludedUserIds : [],
      ...(expectedTargetCount == null ? {} : { expected_target_count: expectedTargetCount }),
    }),
  }));
}

export async function previewHrPickerSync(): Promise<HrSyncPreview> {
  return readJson(await authorizedFetch("/api/admin/hr-sync/preview", { method: "POST", body: "{}" }));
}

export async function applyHrPickerSync(): Promise<unknown> {
  return readJson(await authorizedFetch("/api/admin/hr-sync/apply", {
    method: "POST",
    body: JSON.stringify({ request_id: crypto.randomUUID(), confirm: true }),
  }));
}

export type HrWebEmployee = { employee_code: string; display_name: string; contractor_name: string };

export async function previewHrWebInput(employees: HrWebEmployee[]): Promise<HrSyncPreview> {
  return readJson(await authorizedFetch("/api/admin/hr-web/preview", {
    method: "POST", body: JSON.stringify({ employees }),
  }));
}

export async function applyHrWebInput(employees: HrWebEmployee[], preview: HrSyncPreview, confirmChanged: boolean): Promise<unknown> {
  return readJson(await authorizedFetch("/api/admin/hr-web/apply", {
    method: "POST",
    body: JSON.stringify({ employees, request_id: crypto.randomUUID(), confirm: true,
      confirm_changed: confirmChanged,
      expected_plan: {create: preview.create, rename: preview.rename, contractor_update: preview.contractor_update},
      source_row_count: employees.length,
    }),
  }));
}

export async function getHrEventSyncState(): Promise<HrEventSyncState> {
  return readJson(await authorizedFetch("/api/admin/hr-sync/event-state"));
}

export async function confirmHrEventSync(fingerprint: string): Promise<HrEventConfirmResponse> {
  return readJson(await authorizedFetch("/api/admin/hr-sync/confirm", {
    method: "POST",
    body: JSON.stringify({ fingerprint }),
  }));
}

export async function recheckHrEventSync(): Promise<HrEventConfirmResponse> {
  return readJson(await authorizedFetch("/api/admin/hr-sync/recheck", {
    method: "POST",
    body: "{}",
  }));
}
