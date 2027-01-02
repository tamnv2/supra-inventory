import {
  AI_GRANT_FULL_HISTORY_MODE,
  AI_GRANT_MAX_TTL_MS,
  AI_GRANT_READ_WINDOW_MS,
  aiGrantCanDownload,
  aiGrantCanReadRecords,
  aiGrantInput,
  aiGrantPublic,
  aiGrantReadQuery,
  aiGrantRecordAllowed,
  aiGrantScope,
  parseStrictTimestampMs,
  resolveEffectiveTimestamp,
} from "./r2-ai-grant";
type SqlRow = Record<string, SqlStorageValue>;

// Deterministic SHA-256 of "WEB|inventory-worker" (the Worker cron checkpoint
// device_id) so WEB records can be distinguished reliably without reading content.
const WEB_WORKER_CHECKPOINT_ALIAS = "d08e7db698d3000a56afb4125b3f0f8f0b6894e9b83f3dee3dca5eed2784c1c0";

type RuntimeLogMigrationEnv = { R2_LOG_ARCHIVE?: R2Bucket };

const ERROR_RETENTION_DAYS = 90;
const INFO_RETENTION_DAYS = 30;
const MAX_CONTENT_CHARS = 192_000;
const MAX_AGENT_CONTENT_CHARS = 4_000_000;
const ROOT_R2_MAX_RECORDS = 2_000;
const ROOT_R2_MAX_TTL_MS = 15 * 60_000;
// ROOT read filters are intentionally broader than the current ingestion set so an
// approved AGENT/LAUNCHER route can use the same immutable archive contract later.
const ROOT_R2_SOURCE = new Set(["WEB", "ANDROID", "AGENT", "LAUNCHER", "MANAGER"]);
const VALID_SOURCE = new Set(["WEB", "ANDROID", "AGENT", "MANAGER"]);
const VALID_SEVERITY = new Set(["INFO", "ERROR"]);
const LOCAL_ID_RE = /^local_[a-f0-9]{32}$/;
const LAUNCHER_BUNDLE_ID_RE = /^(?:[a-f0-9]{32}|[a-f0-9]{64})$/;
const GENERIC_BUNDLE_ID_RE = /^[a-f0-9]{32,64}$/;
const LAUNCHER_FILENAME_RE = /^(?:scheduled|manual|error|crash)_android_launcher-/i;
const LAUNCHER_ROW_SQL = "(source = 'ANDROID' AND (filename LIKE 'scheduled_android_launcher-%' OR filename LIKE 'error_android_launcher-%' OR filename LIKE 'crash_android_launcher-%' OR filename LIKE 'manual_android_launcher-%'))";
const FILENAME_RE = /^(scheduled|manual|error|crash|logout|support|agent)_(web|android|agent|manager)_[A-Za-z0-9._-]+_[0-9]{8}_[0-9]{6}(?:_[a-f0-9]{12})?\.json$/;

function response(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function auditAiGrant(state: DurableObjectState, actorId: string, action: "AI_GRANT_CREATE" | "AI_GRANT_ROTATE" | "AI_GRANT_REVOKE", grantId: string, metadata: Record<string, unknown>): void {
  // Grant lifecycle is a ROOT administration event and belongs with the existing
  // admin audit trail. The one-way token hash is never part of this metadata.
  state.storage.sql.exec(
    "INSERT INTO audit_log (audit_id,actor_user_id,actor_employee_code,actor_role,actor_display_name,action,target_type,target_id,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    crypto.randomUUID(), actorId, null, "ROOT", null, action, "R2_AI_LOG_GRANT", grantId, JSON.stringify(metadata), new Date().toISOString(),
  );
}

async function sha256Text(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Bytes(value: Uint8Array): Promise<string> {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const R2_MIGRATION_STATES = ["MIGRATED_VERIFIED", "ALREADY_VERIFIED", "DUPLICATE_SAME_ID_HASH", "MISSING_PAYLOAD", "PARTIAL_RECEIPT", "CONFLICT", "QUARANTINED", "PENDING"] as const;

function migrationCapability(value: unknown): string {
  const hash = String(value || "").toLowerCase();
  return /^[a-f0-9]{64}$/.test(hash) ? hash : "";
}

function sourceOf(value: unknown): "WEB" | "ANDROID" | "AGENT" | "MANAGER" | null {
  const source = String(value || "").trim().toUpperCase();
  return VALID_SOURCE.has(source) ? source as "WEB" | "ANDROID" | "AGENT" | "MANAGER" : null;
}

function severityOf(value: unknown): "INFO" | "ERROR" | null {
  const severity = String(value || "").trim().toUpperCase();
  return VALID_SEVERITY.has(severity) ? severity as "INFO" | "ERROR" : null;
}

function actorIdFromContent(content: string): string {
  try {
    const envelope = JSON.parse(content) as { actor?: { user_id?: unknown } };
    return String(envelope.actor?.user_id || "").trim().slice(0, 128);
  } catch {
    return "";
  }
}

const RUNTIME_LOG_METADATA_UNKNOWN = "UNKNOWN";
const RUNTIME_LOG_VERSION_RE = /^[A-Za-z0-9._+~-]{1,80}$/;
const RUNTIME_LOG_SHIFT_RE = /^[A-Za-z0-9._:-]{1,32}$/;

function metadataRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function metadataField(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text && pattern.test(text) ? text : "";
}

function metadataVersionCode(value: unknown): string {
  const code = Number(value);
  return Number.isSafeInteger(code) && code > 0 && code <= 4_294_967_295 ? `vc${code}` : "";
}

// These fields are an index for ROOT filtering only. Capture only explicit sender
// metadata: never parse free-form events, and never store the raw device identifier.
// Existing rows and senders that omit a field remain UNKNOWN.
async function runtimeLogMetadata(content: string, source: "WEB" | "ANDROID" | "AGENT" | "MANAGER"): Promise<{ deviceAlias: string; appVersion: string; shiftCode: string }> {
  let envelope: Record<string, unknown> = {};
  try { envelope = metadataRecord(JSON.parse(content)); } catch { /* sealed content is still valid text */ }
  const device = metadataRecord(envelope.device);
  const payload = metadataRecord(envelope.payload);
  const agent = metadataRecord(envelope.agent);
  const rawDevice = [device.device_key, device.device_id, device.id, device.deviceId]
    .find((value) => typeof value === "string" && value.trim()) as string | undefined;
  const deviceAlias = rawDevice
    ? await sha256Text(`${source}|${rawDevice.trim()}`)
    : RUNTIME_LOG_METADATA_UNKNOWN;
  const appVersion = metadataField(envelope.app_version, RUNTIME_LOG_VERSION_RE)
    || metadataField(envelope.client_version, RUNTIME_LOG_VERSION_RE)
    || metadataField(device.app_version, RUNTIME_LOG_VERSION_RE)
    || metadataField(device.version_name, RUNTIME_LOG_VERSION_RE)
    || metadataField(device.version, RUNTIME_LOG_VERSION_RE)
    || (source === "WEB" ? metadataField(payload.web_version, RUNTIME_LOG_VERSION_RE) : "")
    || (source === "AGENT" ? metadataField(agent.app_version, RUNTIME_LOG_VERSION_RE) : "")
    || metadataVersionCode(device.version_code)
    || metadataVersionCode(envelope.version_code)
    || RUNTIME_LOG_METADATA_UNKNOWN;
  const shiftCode = (metadataField(envelope.shift_code, RUNTIME_LOG_SHIFT_RE)
    || metadataField(envelope.shift, RUNTIME_LOG_SHIFT_RE)
    || metadataField(device.shift_code, RUNTIME_LOG_SHIFT_RE)
    || metadataField(device.shift, RUNTIME_LOG_SHIFT_RE)
    || metadataField(payload.shift_code, RUNTIME_LOG_SHIFT_RE)
    || metadataField(payload.shift, RUNTIME_LOG_SHIFT_RE)
    || RUNTIME_LOG_METADATA_UNKNOWN)
    .toUpperCase();
  return { deviceAlias, appVersion, shiftCode };
}

type RootR2Filters = { source: string; severity: string; deviceAlias: string; appVersion: string; shiftCode: string; asOf: string };

// Journal pages are ordered newest first by (effective_at, log_id), where
// effective_at is valid generated_at or (only when missing/invalid) received_at.
// Numeric cursor values keep the original offset contract. k1 cursors carry the
// exact last row so a page can continue after it even when thousands of rows
// share one timestamp or the offset ceiling has been reached. A separate as_of
// (received_at <= as_of) snapshot cutoff excludes newly arriving records mid-walk.
type RootR2Cursor = { offset: number; after: { effectiveAt: string; logId: string } | null };
const ROOT_R2_KEY_CURSOR_RE = /^k1:(\d{1,16}):(local_[a-f0-9]{32})$/;
function parseRootR2Cursor(raw: string, maxOffset = ROOT_R2_MAX_RECORDS): RootR2Cursor | null {
  const value = String(raw || "").trim();
  if (!value) return { offset: 0, after: null };
  if (/^\d{1,12}$/.test(value)) {
    const offset = Number(value);
    return Number.isInteger(offset) && offset >= 0 && offset <= maxOffset ? { offset, after: null } : null;
  }
  const match = ROOT_R2_KEY_CURSOR_RE.exec(value);
  if (!match) return null;
  const ms = Number(match[1]);
  if (!Number.isFinite(ms) || ms < 0 || ms > 8_640_000_000_000_000) return null;
  return { offset: 0, after: { effectiveAt: new Date(ms).toISOString(), logId: match[2] } };
}
function rootR2KeysetSql(cursor: RootR2Cursor): { sql: string; args: string[] } {
  if (!cursor.after) return { sql: "", args: [] };
  return { sql: " AND (effective_at < ? OR (effective_at = ? AND log_id < ?))", args: [cursor.after.effectiveAt, cursor.after.effectiveAt, cursor.after.logId] };
}
function rootR2AsOfSql(asOf: string): { sql: string; args: string[] } {
  if (!asOf) return { sql: "", args: [] };
  return { sql: " AND received_at <= ?", args: [asOf] };
}
function rootR2NextCursor(row: SqlRow | undefined): string | null {
  if (!row) return null;
  const ms = parseStrictTimestampMs(row.effective_at) ?? resolveEffectiveTimestamp(row.generated_at, row.received_at).effectiveMs;
  const logId = String(row.log_id || "");
  return ms !== null && /^local_[a-f0-9]{32}$/.test(logId) ? `k1:${ms}:${logId}` : null;
}

function rootR2Filters(url: URL): RootR2Filters | null {
  const source = String(url.searchParams.get("source") || "").trim().toUpperCase();
  const severity = String(url.searchParams.get("severity") || "").trim().toUpperCase();
  const deviceAliasRaw = String(url.searchParams.get("device_alias") || "").trim();
  const appVersionRaw = String(url.searchParams.get("app_version") || "").trim();
  const deviceAlias = deviceAliasRaw.toUpperCase() === "UNKNOWN" ? "UNKNOWN" : deviceAliasRaw.toLowerCase();
  const appVersion = appVersionRaw.toUpperCase() === "UNKNOWN" ? "UNKNOWN" : appVersionRaw;
  const shiftCode = String(url.searchParams.get("shift_code") || "").trim().toUpperCase();
  const asOfRaw = String(url.searchParams.get("as_of") || "").trim();
  let asOf = "";
  if (asOfRaw) {
    const asOfMs = parseStrictTimestampMs(asOfRaw);
    if (asOfMs === null) return null;
    asOf = new Date(asOfMs).toISOString();
  }
  if ((source && !ROOT_R2_SOURCE.has(source)) || (severity && !VALID_SEVERITY.has(severity)) ||
      (appVersion && !RUNTIME_LOG_VERSION_RE.test(appVersion)) || (shiftCode && !RUNTIME_LOG_SHIFT_RE.test(shiftCode)) ||
      (deviceAlias && !/^[A-Za-z0-9._:+-]{1,160}$/.test(deviceAlias))) return null;
  return { source, severity, deviceAlias, appVersion, shiftCode, asOf };
}

function rootR2Query(url: URL): (RootR2Filters & { from: string; to: string; limit: number; cursor: RootR2Cursor }) | null {
  const fromMs = parseStrictTimestampMs(url.searchParams.get("from"));
  const toMs = parseStrictTimestampMs(url.searchParams.get("to"));
  const filters = rootR2Filters(url);
  const limitRaw = Number(url.searchParams.get("limit") || 200);
  const cursor = parseRootR2Cursor(String(url.searchParams.get("cursor") || ""));
  if (!filters || fromMs === null || toMs === null || toMs < fromMs || toMs - fromMs > 31 * 86_400_000 ||
      !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 200 || !cursor) return null;
  return { ...filters, from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), limit: limitRaw, cursor };
}

// Launcher uploads keep source ANDROID (the existing buffer CHECK only allows
// WEB/ANDROID/AGENT/MANAGER) and are identified by their launcher filename. The
// journal has a separate Launcher tab, so each tab reads only its own rows and
// a launcher row is labelled with the tab's source.
function rootR2SourceScope(source: string): { sql: string; args: string[] } | null {
  if (!source) return { sql: "", args: [] };
  if (source === "LAUNCHER") return { sql: ` AND ${LAUNCHER_ROW_SQL}`, args: [] };
  if (source === "ANDROID") return { sql: ` AND source='ANDROID' AND NOT ${LAUNCHER_ROW_SQL}`, args: [] };
  return ROOT_R2_SOURCE.has(source) ? { sql: " AND source=?", args: [source] } : null;
}

function rootR2SourcesListScope(sources: string[]): { sql: string; args: string[] } {
  const clauses: string[] = [];
  const args: string[] = [];
  for (const s of sources) {
    if (s === "LAUNCHER") clauses.push(LAUNCHER_ROW_SQL);
    else if (s === "ANDROID") clauses.push(`(source='ANDROID' AND NOT ${LAUNCHER_ROW_SQL})`);
    else if (ROOT_R2_SOURCE.has(s)) { clauses.push("source=?"); args.push(s); }
  }
  if (!clauses.length) return { sql: " AND 1=0", args: [] };
  return { sql: ` AND (${clauses.join(" OR ")})`, args };
}

function rootR2RecordSource(row: SqlRow): string {
  return String(row.source) === "ANDROID" && LAUNCHER_FILENAME_RE.test(String(row.filename || "")) ? "LAUNCHER" : String(row.source);
}

function rootR2WebOrigin(row: SqlRow, logicalSource: string): "WORKER_CHECKPOINT" | "BROWSER" | "WEB" | null {
  if (logicalSource !== "WEB") return null;
  const actorId = String(row.r2_actor_id || "").trim();
  const filename = String(row.filename || "");
  const alias = String(row.device_alias || "").trim().toLowerCase();
  if (actorId === "web-server" || alias === WEB_WORKER_CHECKPOINT_ALIAS || /^scheduled_web_inventory-worker_/i.test(filename)) {
    return "WORKER_CHECKPOINT";
  }
  if ((alias && alias !== "unknown") || (actorId && actorId !== "web-server")) {
    return "BROWSER";
  }
  return "WEB";
}

function rootR2FormatRecord(row: SqlRow): Record<string, unknown> {
  const logicalSource = rootR2RecordSource(row);
  const webOrigin = rootR2WebOrigin(row, logicalSource);
  const resolved = resolveEffectiveTimestamp(row.generated_at, row.received_at);
  return {
    id: row.log_id,
    name: row.filename,
    source: logicalSource,
    ...(webOrigin ? { web_origin: webOrigin } : {}),
    severity: row.severity,
    generated_at: row.generated_at,
    received_at: row.received_at,
    effective_at: resolved.effectiveAt,
    effective_time_source: resolved.effectiveTimeSource,
    time_fallback_reason: resolved.timeFallbackReason,
    time_anomaly: resolved.timeAnomaly,
    content_size_bytes: Number(row.size_bytes || 0),
    content_sha256: row.r2_sha256,
    object_key: row.r2_object_key,
    device_alias: row.device_alias,
    app_version: row.app_version,
    shift_code: row.shift_code,
  };
}

// Populates effective_at and effective_time_source for any legacy or directly
// inserted rows whose effective_time_source is still empty. Steady-state queries
// hit the empty partial index with zero writes.
function backfillRuntimeLogEffectiveTime(state: DurableObjectState): void {
  const storage = state.storage as DurableObjectStorage & { transactionSync?: (callback: () => void) => void };
  for (let batch = 0; batch < 200; batch += 1) {
    const pending = state.storage.sql.exec<SqlRow>(
      "SELECT log_id, generated_at, received_at FROM runtime_log_buffer WHERE effective_time_source = '' LIMIT 500",
    ).toArray();
    if (!pending.length) return;
    const apply = () => {
      for (const row of pending) {
        const resolved = resolveEffectiveTimestamp(row.generated_at, row.received_at);
        state.storage.sql.exec(
          "UPDATE runtime_log_buffer SET effective_at = ?, effective_time_source = ? WHERE log_id = ?",
          resolved.effectiveAt, resolved.effectiveTimeSource, String(row.log_id || ""),
        );
      }
    };
    if (typeof storage.transactionSync === "function") storage.transactionSync(apply);
    else apply();
    if (pending.length < 500) return;
  }
}

function countAnomalousTimeRows(
  state: DurableObjectState,
  sourceSql: string,
  sourceArgs: string[],
  filters: { severity: string; deviceAlias: string; appVersion: string; shiftCode: string },
  asOfSql: string,
  asOfArgs: string[],
): number {
  const row = state.storage.sql.exec<SqlRow>(
    `SELECT COUNT(*) AS count FROM runtime_log_buffer WHERE r2_state='ARCHIVE_SYNCED' AND effective_time_source='INVALID_BOTH'${sourceSql}${asOfSql} AND (?='' OR severity=?) AND (?='' OR COALESCE(device_alias,'UNKNOWN')=?) AND (?='' OR COALESCE(app_version,'UNKNOWN')=?) AND (?='' OR COALESCE(shift_code,'UNKNOWN')=?)`,
    ...sourceArgs, ...asOfArgs, filters.severity, filters.severity, filters.deviceAlias, filters.deviceAlias, filters.appVersion, filters.appVersion, filters.shiftCode, filters.shiftCode,
  ).toArray()[0];
  return Number(row?.count || 0);
}

function aiGrantRow(state: DurableObjectState, tokenHash: string): SqlRow | undefined {
  return state.storage.sql.exec<SqlRow>(
    "SELECT * FROM r2_log_ai_grant WHERE token_sha256=? AND revoked_at IS NULL AND expires_at > ? LIMIT 1",
    tokenHash, new Date().toISOString(),
  ).toArray()[0];
}



function prune(state: DurableObjectState): void {
  // R2 retention is a two-phase Worker operation: verify and delete the object
  // first, then remove this row. InventoryCore never drops the only R2 index,
  // nor any held, R2-archived/retryable, or quarantined migration row.
  const errorCutoff = new Date(Date.now() - ERROR_RETENTION_DAYS * 86_400_000).toISOString();
  state.storage.sql.exec(
    `DELETE FROM runtime_log_buffer
      WHERE ${LAUNCHER_ROW_SQL}
        AND drive_file_id IS NOT NULL AND drive_file_id <> ''
        AND drive_synced_at IS NOT NULL AND drive_synced_at <> ''
        AND drive_synced_at < ?
        AND r2_retention_hold = 0
        AND (r2_object_key IS NULL OR r2_object_key = '')
        AND r2_state <> 'ARCHIVE_SYNCED'
        AND NOT EXISTS (
          SELECT 1 FROM r2_log_migration_item AS m
           WHERE m.log_id = runtime_log_buffer.log_id
             AND m.state IN ('QUARANTINED', 'PENDING', 'PARTIAL_RECEIPT', 'CONFLICT')
        )`,
    errorCutoff,
  );
}

export function initializeRuntimeLogSchema(state: DurableObjectState): void {
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS runtime_log_buffer (
      log_id TEXT PRIMARY KEY,
      filename TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK (source IN ('WEB','ANDROID','AGENT','MANAGER')),
      severity TEXT NOT NULL CHECK (severity IN ('INFO','ERROR')),
      generated_at TEXT NOT NULL,
      received_at TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      content_text TEXT NOT NULL,
      drive_file_id TEXT,
      drive_synced_at TEXT,
      last_drive_error TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_log_buffer_source_received
      ON runtime_log_buffer(source, received_at DESC, log_id DESC);
    CREATE INDEX IF NOT EXISTS idx_runtime_log_buffer_drive_pending
      ON runtime_log_buffer(drive_synced_at, received_at);
  `);
  // D166: one atomic parent+VN-day authority shared by Worker and Apps Script.
  // Unlike two independent Drive list/create/cache paths, only this DO lease
  // holder may create the day's folder. Stored values never enter diagnostics.
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS runtime_log_daily_folders (
      parent_id TEXT NOT NULL,
      day_vn TEXT NOT NULL,
      folder_id TEXT NOT NULL DEFAULT '',
      lease_token TEXT NOT NULL DEFAULT '',
      lease_until_ms INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(parent_id, day_vn)
    );
  `);
  // Separate single-row authority for OAuth-created Launcher archive folder.
  // This is not part of the general Inventory logs parent or retention.
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS launcher_log_folder (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      folder_id TEXT NOT NULL DEFAULT '',
      lease_token TEXT NOT NULL DEFAULT '',
      lease_until_ms INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  state.storage.sql.exec(
    "INSERT OR IGNORE INTO launcher_log_folder(singleton) VALUES (1)",
  );
  const folderColumns = state.storage.sql.exec<{ name: string }>("PRAGMA table_info(launcher_log_folder)").toArray();
  if (!folderColumns.some(row => row.name === "last_error")) {
    state.storage.sql.exec("ALTER TABLE launcher_log_folder ADD COLUMN last_error TEXT NOT NULL DEFAULT ''");
  }
  // Only per-day status counts; no device keys, IP, request bodies or tokens.
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS launcher_log_ingress_counter (
      day_vn TEXT NOT NULL,
      http_status INTEGER NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 0,
      last_received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(day_vn, http_status)
    )
  `);
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS launcher_log_ingress_monitor (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  state.storage.sql.exec("INSERT OR IGNORE INTO launcher_log_ingress_monitor(id) VALUES (1)");
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS r2_log_read_capability (
      capability_id TEXT PRIMARY KEY, token_sha256 TEXT NOT NULL UNIQUE, actor_id TEXT NOT NULL,
      expires_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  );
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS r2_log_read_audit (
      audit_id TEXT PRIMARY KEY, export_id TEXT NOT NULL, capability_id TEXT NOT NULL, actor_id TEXT NOT NULL,
      action TEXT NOT NULL, query_fingerprint TEXT NOT NULL, record_count INTEGER NOT NULL, byte_count INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )`,
  );
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS r2_log_read_export (
      export_id TEXT PRIMARY KEY, capability_id TEXT NOT NULL, actor_id TEXT NOT NULL, manifest_json TEXT NOT NULL,
      expires_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  );
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS r2_log_read_export_chunk (
      export_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, records_json TEXT NOT NULL,
      PRIMARY KEY(export_id, chunk_index)
    )`,
  );
  // One row per named AI reader. Separate from r2_log_read_capability because an
  // AI grant lives for days and carries its own mode/source/window/budget scope;
  // only a one-way token hash is stored and plaintext is never persisted here.
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS r2_log_ai_grant (
      grant_id TEXT PRIMARY KEY, label TEXT NOT NULL, token_sha256 TEXT NOT NULL UNIQUE,
      actor_id TEXT NOT NULL, grant_mode TEXT NOT NULL DEFAULT 'SCOPED',
      sources_json TEXT NOT NULL, data_from TEXT, data_to TEXT,
      max_records INTEGER, max_downloads INTEGER,
      record_count INTEGER NOT NULL DEFAULT 0, download_count INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT, rotated_at TEXT,
      last_used_at TEXT, use_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  );
  migrateAiGrantSchema(state);
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS r2_log_migration_run (
      run_id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, actor_uid TEXT NOT NULL, request_id TEXT NOT NULL,
      capability_sha256 TEXT NOT NULL, source TEXT NOT NULL, from_at TEXT NOT NULL, to_at TEXT NOT NULL,
      requested_count INTEGER NOT NULL, selected_count INTEGER NOT NULL, selection_sha256 TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'PREPARED', expires_at TEXT NOT NULL, next_ordinal INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at TEXT,
      UNIQUE(actor_id, request_id)
    )
  `);
  state.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS r2_log_migration_item (
      run_id TEXT NOT NULL, ordinal INTEGER NOT NULL, log_id TEXT NOT NULL, source_sha256 TEXT NOT NULL,
      r2_key TEXT NOT NULL, gzip_sha256 TEXT, state TEXT NOT NULL DEFAULT 'PENDING', attempts INTEGER NOT NULL DEFAULT 0,
      error_code TEXT, verified_at TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(run_id, ordinal), UNIQUE(run_id, log_id)
    )
  `);
  const columns = state.storage.sql.exec<{ name: string }>("PRAGMA table_info(runtime_log_buffer)").toArray();
  if (!columns.some((row) => row.name === "bundle_id")) {
    state.storage.sql.exec("ALTER TABLE runtime_log_buffer ADD COLUMN bundle_id TEXT");
  }
  const r2Columns: Array<[string, string]> = [
    ["r2_object_key", "TEXT"],
    ["r2_sha256", "TEXT"],
    ["r2_archived_at", "TEXT"],
    ["r2_compressed_sha256", "TEXT"],
    ["r2_state", "TEXT NOT NULL DEFAULT 'PENDING'"],
    ["r2_error", "TEXT"],
    ["r2_client_content_sha256", "TEXT"],
    ["r2_client_hash_verified", "INTEGER NOT NULL DEFAULT 0"],
    ["r2_verified_content_sha256", "TEXT"],
    ["r2_actor_id", "TEXT"],
    ["r2_attempt_count", "INTEGER NOT NULL DEFAULT 0"],
    ["r2_next_retry_at", "TEXT"],
    ["r2_last_attempt_at", "TEXT"],
    // Explicit hold is the default-safe legal/incident override. Only a future
    // audited Core operation may set it; candidate selection always excludes it.
    ["r2_retention_hold", "INTEGER NOT NULL DEFAULT 0"],
    // ROOT-side metadata index. Values are explicit sender facts or UNKNOWN;
    // old rows and older senders adopt UNKNOWN without rewriting sealed content.
    ["device_alias", "TEXT NOT NULL DEFAULT 'UNKNOWN'"],
    ["app_version", "TEXT NOT NULL DEFAULT 'UNKNOWN'"],
    ["shift_code", "TEXT NOT NULL DEFAULT 'UNKNOWN'"],
    // Indexed business-time projection: valid generated_at, or received_at only
    // when generated_at is missing/invalid; NULL when both are invalid.
    ["effective_at", "TEXT"],
    ["effective_time_source", "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [name, definition] of r2Columns) {
    if (!columns.some((row) => row.name === name)) {
      state.storage.sql.exec(`ALTER TABLE runtime_log_buffer ADD COLUMN ${name} ${definition}`);
    }
  }
  // The original source CHECK only allowed WEB/ANDROID. AGENT and MANAGER
  // uploads therefore threw SQLITE_CONSTRAINT_CHECK before they could be
  // archived. SQLite cannot alter a CHECK constraint, so rebuild the table
  // once, preserving every row and index. New databases already use the
  // widened constraint and skip this path.
  widenRuntimeLogSourceConstraint(state);
  state.storage.sql.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_log_buffer_bundle_id
      ON runtime_log_buffer(bundle_id) WHERE bundle_id IS NOT NULL AND bundle_id <> '';
    CREATE INDEX IF NOT EXISTS idx_runtime_log_buffer_r2_effective_source
      ON runtime_log_buffer(r2_state, source, effective_at DESC, log_id DESC);
    CREATE INDEX IF NOT EXISTS idx_runtime_log_buffer_r2_effective
      ON runtime_log_buffer(r2_state, effective_at DESC, log_id DESC);
    CREATE INDEX IF NOT EXISTS idx_runtime_log_buffer_effective_pending
      ON runtime_log_buffer(log_id) WHERE effective_time_source = '';
    CREATE INDEX IF NOT EXISTS idx_runtime_log_buffer_anomalous_time
      ON runtime_log_buffer(r2_state, source, log_id) WHERE effective_time_source = 'INVALID_BOTH';
  `);
  backfillRuntimeLogEffectiveTime(state);
}

// Upgrades legacy r2_log_ai_grant tables (which had NOT NULL on data_from/data_to/
// max_records/max_downloads and no grant_mode column) in-place, preserving every
// existing row as SCOPED without altering its bounds or quotas.
function migrateAiGrantSchema(state: DurableObjectState): void {
  const cols = state.storage.sql.exec<{ name: string; notnull: number }>("PRAGMA table_info(r2_log_ai_grant)").toArray();
  const hasMode = cols.some((c) => c.name === "grant_mode");
  const hasNotNullBounds = cols.some((c) => (c.name === "data_from" || c.name === "max_records") && Number(c.notnull) === 1);
  if (hasMode && !hasNotNullBounds) return;
  const migrate = () => {
    state.storage.sql.exec("DROP TABLE IF EXISTS r2_log_ai_grant_v2_tmp");
    state.storage.sql.exec(`
      CREATE TABLE r2_log_ai_grant_v2_tmp (
        grant_id TEXT PRIMARY KEY, label TEXT NOT NULL, token_sha256 TEXT NOT NULL UNIQUE,
        actor_id TEXT NOT NULL, grant_mode TEXT NOT NULL DEFAULT 'SCOPED',
        sources_json TEXT NOT NULL, data_from TEXT, data_to TEXT,
        max_records INTEGER, max_downloads INTEGER,
        record_count INTEGER NOT NULL DEFAULT 0, download_count INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT, rotated_at TEXT,
        last_used_at TEXT, use_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const modeExpr = hasMode ? "COALESCE(NULLIF(grant_mode,''),'SCOPED')" : "'SCOPED'";
    state.storage.sql.exec(`
      INSERT INTO r2_log_ai_grant_v2_tmp (
        grant_id, label, token_sha256, actor_id, grant_mode, sources_json, data_from, data_to,
        max_records, max_downloads, record_count, download_count, expires_at, revoked_at,
        revoke_reason, rotated_at, last_used_at, use_count, created_at
      )
      SELECT
        grant_id, label, token_sha256, actor_id, ${modeExpr}, sources_json, data_from, data_to,
        max_records, max_downloads, record_count, download_count, expires_at, revoked_at,
        revoke_reason, rotated_at, last_used_at, use_count, created_at
      FROM r2_log_ai_grant
    `);
    state.storage.sql.exec("DROP TABLE r2_log_ai_grant");
    state.storage.sql.exec("ALTER TABLE r2_log_ai_grant_v2_tmp RENAME TO r2_log_ai_grant");
  };
  const storage = state.storage as DurableObjectStorage & { transactionSync?: (callback: () => void) => void };
  if (typeof storage.transactionSync === "function") storage.transactionSync(migrate);
  else migrate();
}

function widenRuntimeLogSourceConstraint(state: DurableObjectState): void {
  const tableSql = String(state.storage.sql.exec<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='runtime_log_buffer' LIMIT 1",
  ).toArray()[0]?.sql || "");
  const legacyCheck = /\bsource\s+IN\s*\(\s*'WEB'\s*,\s*'ANDROID'\s*\)/i;
  if (!legacyCheck.test(tableSql)) return;
  const newTableSql = tableSql
    .replace(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`\[]?)runtime_log_buffer(?:["`\]]?)/i, "CREATE TABLE runtime_log_buffer_source_tmp")
    .replace(legacyCheck, "source IN ('WEB','ANDROID','AGENT','MANAGER')");
  if (newTableSql === tableSql || !/source\s+IN\s*\(\s*'WEB'\s*,\s*'ANDROID'\s*,\s*'AGENT'\s*,\s*'MANAGER'\s*\)/i.test(newTableSql)) {
    throw new Error("RUNTIME_LOG_SOURCE_MIGRATION_UNSUPPORTED");
  }
  const indexSql = state.storage.sql.exec<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='runtime_log_buffer' AND sql IS NOT NULL",
  ).toArray().map((row) => row.sql);
  const migrate = () => {
    state.storage.sql.exec("DROP TABLE IF EXISTS runtime_log_buffer_source_tmp");
    state.storage.sql.exec("ALTER TABLE runtime_log_buffer RENAME TO runtime_log_buffer_legacy_source");
    state.storage.sql.exec(newTableSql);
    const columns = state.storage.sql.exec<{ name: string }>(
      "PRAGMA table_info(runtime_log_buffer_source_tmp)",
    ).toArray().map((row) => row.name);
    if (!columns.includes("log_id") || !columns.includes("source") || !columns.includes("content_text")) {
      throw new Error("RUNTIME_LOG_SOURCE_MIGRATION_INVALID");
    }
    const quoted = columns.map((name) => `"${name.replaceAll('"', '""')}"`).join(",");
    state.storage.sql.exec(`INSERT INTO runtime_log_buffer_source_tmp (${quoted}) SELECT ${quoted} FROM runtime_log_buffer_legacy_source`);
    state.storage.sql.exec("DROP TABLE runtime_log_buffer_legacy_source");
    state.storage.sql.exec("ALTER TABLE runtime_log_buffer_source_tmp RENAME TO runtime_log_buffer");
    for (const sql of indexSql) state.storage.sql.exec(sql);
  };
  const storage = state.storage as DurableObjectStorage & { transactionSync?: (callback: () => void) => void };
  if (typeof storage.transactionSync === "function") storage.transactionSync(migrate);
  else migrate();
}

/** Same bounded pending selection for legacy reads and a combined maintenance turn.
 * Return data directly so the combined path does not stringify/parse log contents twice. */
export function readPendingRuntimeLogArchives(state: DurableObjectState, limitRaw = 20): Record<string, unknown> {
  prune(state);
  const limit = Math.max(1, Math.min(50, Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 20));
  const retryBefore = new Date(Date.now() - 2 * 60_000).toISOString();
  const rows = state.storage.sql.exec<SqlRow>(
    `SELECT log_id, filename, source, severity, generated_at, received_at,
            size_bytes, content_text, drive_file_id, drive_synced_at, last_drive_error, updated_at
       FROM runtime_log_buffer
      WHERE (drive_file_id IS NULL OR drive_file_id = '' OR drive_synced_at IS NULL OR drive_synced_at = '')
        -- A v2 receipt client must be reconciled through R2 only, never silently
        -- downgraded to the legacy Drive/OAuth maintenance path.
        AND (r2_client_content_sha256 IS NULL OR r2_client_content_sha256 = '')
        AND (last_drive_error IS NULL OR updated_at <= ?)
      ORDER BY CASE WHEN last_drive_error IS NULL THEN 0 ELSE 1 END ASC,
               updated_at ASC, received_at ASC, log_id ASC
      LIMIT ?`,
    retryBefore,
    limit,
  ).toArray();
  return {
    items: rows.map((row) => ({
      log_id: row.log_id,
      filename: row.filename,
      source: row.source,
      severity: row.severity,
      generated_at: row.generated_at,
      received_at: row.received_at,
      size_bytes: Number(row.size_bytes || 0),
      content: row.content_text,
      last_drive_error: row.last_drive_error || null,
    })),
    count: rows.length,
    authority: "INVENTORY_CORE_BUFFER",
  };
}

function migrationSummary(state: DurableObjectState, runId: string): Record<string, unknown> {
  const run = state.storage.sql.exec<SqlRow>(
    "SELECT run_id,state,selected_count,next_ordinal,expires_at FROM r2_log_migration_run WHERE run_id=? LIMIT 1", runId,
  ).toArray()[0];
  if (!run) return { error: "MIGRATION_RUN_NOT_FOUND" };
  const counts: Record<string, number> = Object.fromEntries(R2_MIGRATION_STATES.map((name) => [name, 0]));
  for (const row of state.storage.sql.exec<SqlRow>("SELECT state,COUNT(*) AS count FROM r2_log_migration_item WHERE run_id=? GROUP BY state", runId).toArray()) {
    const count = Number(row.count || 0); const name = String(row.state || "");
    if (name === "VERIFIED") counts.MIGRATED_VERIFIED += count;
    else if (name === "ALREADY_VERIFIED") counts.ALREADY_VERIFIED += count;
    else if (name === "CONFLICT") counts.CONFLICT += count;
    else if (name === "QUARANTINED") counts.QUARANTINED += count;
    else if (name === "MISSING_PAYLOAD") counts.MISSING_PAYLOAD += count;
    else counts.PENDING += count;
  }
  return { run_id: run.run_id, state: run.state, selected_count: Number(run.selected_count), next_ordinal: Number(run.next_ordinal), expires_at: run.expires_at, counts };
}

async function verifyMigrationObject(bucket: R2Bucket, key: string, sourceSha256: string, expectedGzip?: string): Promise<{ gzip_sha256: string } | null> {
  const object = await bucket.get(key);
  if (!object || object.customMetadata?.source_sha256 !== sourceSha256) return null;
  try {
    const compressed = new Uint8Array(await object.arrayBuffer());
    const gzipSha256 = await sha256Bytes(compressed);
    if ((expectedGzip && gzipSha256 !== expectedGzip) || object.customMetadata?.gzip_sha256 !== gzipSha256) return null;
    const body = new Uint8Array(await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    return (await sha256Bytes(body)) === sourceSha256 ? { gzip_sha256: gzipSha256 } : null;
  } catch { return null; }
}

export async function handleRuntimeLogCoreRequest(
  state: DurableObjectState,
  request: Request,
  env: RuntimeLogMigrationEnv = {},
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/runtime-logs/")) return null;

  // D166: only same InventoryCore executes these atomically. Caller
  // authorization is enforced by Worker; do not expose this internal path.
  if (url.pathname === "/runtime-logs/r2-migration/runs" && request.method === "POST") {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const actorId = String(body.actor_id || "").trim(); const actorUid = String(body.actor_uid || "").trim();
    const requestId = String(body.request_id || "").trim(); const source = String(body.source || "").trim().toUpperCase();
    const fromMs = Date.parse(String(body.from || "")); const toMs = Date.parse(String(body.to || ""));
    const canarySize = Number(body.canary_size); const finalRemainder = body.final_remainder === true; const capabilitySha256 = migrationCapability(body.capability_sha256);
    if (!actorId || !actorUid || actorId.length > 128 || actorUid.length > 256 || !/^[A-Za-z0-9-]{8,128}$/.test(requestId) ||
        !["WEB", "ANDROID"].includes(source) || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || toMs - fromMs > 31 * 86_400_000 ||
        !Number.isInteger(canarySize) || canarySize < 1 || canarySize > 100 || (!finalRemainder && canarySize < 25) || !capabilitySha256) return response({ error: "INVALID_R2_MIGRATION_REQUEST" }, 400);
    const duplicate = state.storage.sql.exec<SqlRow>(
      "SELECT run_id FROM r2_log_migration_run WHERE actor_id=? AND request_id=? LIMIT 1", actorId, requestId,
    ).toArray()[0];
    if (duplicate) return response({ error: "MIGRATION_REQUEST_REPLAY", run_id: duplicate.run_id }, 409);
    // Retention-held and previously verified records are never eligible. A sub-25
    // batch must prove there is no additional eligible record in the selected window.
    const rows = state.storage.sql.exec<SqlRow>(
      `SELECT buffer.log_id,buffer.content_text FROM runtime_log_buffer AS buffer
        WHERE buffer.source=? AND buffer.received_at>=? AND buffer.received_at<?
          AND buffer.r2_retention_hold=0 AND buffer.content_text IS NOT NULL AND buffer.content_text<>''
          AND NOT EXISTS (SELECT 1 FROM r2_log_migration_item AS prior WHERE prior.log_id=buffer.log_id)
        ORDER BY buffer.received_at,buffer.log_id LIMIT ?`,
      source, new Date(fromMs).toISOString(), new Date(toMs).toISOString(), canarySize + 1,
    ).toArray();
    const hasMore = rows.length > canarySize; const selected = rows.slice(0, canarySize);
    if (selected.length !== canarySize || (finalRemainder && (hasMore || canarySize >= 25))) return response({ error: finalRemainder ? "MIGRATION_FINAL_REMAINDER_UNAVAILABLE" : "MIGRATION_CANARY_UNAVAILABLE", available: selected.length, has_more: hasMore }, 409);
    const runId = crypto.randomUUID(); const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const prepared = await Promise.all(selected.map(async (row, ordinal) => {
      const logId = String(row.log_id); const sourceSha256 = await sha256Text(String(row.content_text));
      return { ordinal, logId, sourceSha256, r2Key: `migration/v1/${source}/${logId}/${sourceSha256}.json.gz` };
    }));
    const selectionSha256 = await sha256Text(prepared.map((item) => `${item.logId}:${item.sourceSha256}`).join("\n"));
    state.storage.transactionSync(() => {
      state.storage.sql.exec(
        "INSERT INTO r2_log_migration_run(run_id,actor_id,actor_uid,request_id,capability_sha256,source,from_at,to_at,requested_count,selected_count,selection_sha256,state,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        runId, actorId, actorUid, requestId, capabilitySha256, source, new Date(fromMs).toISOString(), new Date(toMs).toISOString(), canarySize, prepared.length, selectionSha256, "PREPARED", expiresAt,
      );
      for (const item of prepared) state.storage.sql.exec(
        "INSERT INTO r2_log_migration_item(run_id,ordinal,log_id,source_sha256,r2_key) VALUES(?,?,?,?,?)",
        runId, item.ordinal, item.logId, item.sourceSha256, item.r2Key,
      );
    });
    return response({ run_id: runId, selected_count: prepared.length, selection_sha256: selectionSha256, expires_at: expiresAt, state: "PREPARED" }, 201);
  }

  if (/^\/runtime-logs\/r2-migration\/runs\/[a-f0-9-]{36}$/.test(url.pathname) && request.method === "GET") {
    const runId = url.pathname.split("/").pop() || ""; const actorId = String(url.searchParams.get("actor_id") || "");
    const actorUid = String(url.searchParams.get("actor_uid") || ""); const capabilitySha256 = migrationCapability(url.searchParams.get("capability_sha256"));
    const run = state.storage.sql.exec<SqlRow>(
      "SELECT run_id,expires_at FROM r2_log_migration_run WHERE run_id=? AND actor_id=? AND actor_uid=? AND capability_sha256=? AND state<>'REVOKED' LIMIT 1",
      runId, actorId, actorUid, capabilitySha256,
    ).toArray()[0];
    if (run && Date.parse(String(run.expires_at)) <= Date.now()) {
      state.storage.sql.exec("UPDATE r2_log_migration_run SET state='EXPIRED',updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND state<>'COMPLETED'", runId);
      return response({ error: "R2_MIGRATION_EXPIRED" }, 410);
    }
    return run ? response(migrationSummary(state, runId)) : response({ error: "R2_MIGRATION_FORBIDDEN" }, 403);
  }

  if (/^\/runtime-logs\/r2-migration\/runs\/[a-f0-9-]{36}\/revoke$/.test(url.pathname) && request.method === "POST") {
    const runId = url.pathname.split("/")[4]; const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const changed = state.storage.sql.exec<SqlRow>(
      "UPDATE r2_log_migration_run SET state='REVOKED',updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND actor_id=? AND actor_uid=? AND capability_sha256=? AND state NOT IN ('COMPLETED','REVOKED') RETURNING run_id",
      runId, String(body.actor_id || ""), String(body.actor_uid || ""), migrationCapability(body.capability_sha256),
    ).toArray();
    return response({ revoked: changed.length === 1 }, changed.length === 1 ? 200 : 404);
  }

  if (/^\/runtime-logs\/r2-migration\/runs\/[a-f0-9-]{36}\/execute$/.test(url.pathname) && request.method === "POST") {
    const runId = url.pathname.split("/")[4]; const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const actorId = String(body.actor_id || ""); const actorUid = String(body.actor_uid || ""); const capabilitySha256 = migrationCapability(body.capability_sha256);
    const requestedSteps = Number(body.max_steps); const maxSteps = Number.isInteger(requestedSteps) ? Math.max(1, Math.min(100, requestedSteps)) : 25;
    const run = state.storage.sql.exec<SqlRow>(
      "SELECT source,state,selected_count,expires_at FROM r2_log_migration_run WHERE run_id=? AND actor_id=? AND actor_uid=? AND capability_sha256=? AND state<>'REVOKED' LIMIT 1",
      runId, actorId, actorUid, capabilitySha256,
    ).toArray()[0];
    if (!run) return response({ error: "R2_MIGRATION_FORBIDDEN" }, 403);
    if (Date.parse(String(run.expires_at)) <= Date.now()) {
      state.storage.sql.exec("UPDATE r2_log_migration_run SET state='EXPIRED',updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND state<>'COMPLETED'", runId);
      return response({ error: "R2_MIGRATION_EXPIRED" }, 410);
    }
    if (!env.R2_LOG_ARCHIVE) return response({ error: "R2_MIGRATION_UNAVAILABLE" }, 503);
    const items = state.storage.sql.exec<SqlRow>(
      "SELECT ordinal,log_id,source_sha256,r2_key,gzip_sha256,state FROM r2_log_migration_item WHERE run_id=? AND state IN ('PENDING','PARTIAL_RECEIPT') ORDER BY ordinal LIMIT ?", runId, maxSteps,
    ).toArray();
    let processed = 0;
    for (const item of items) {
      processed += 1; const logId = String(item.log_id); const sourceSha256 = String(item.source_sha256); const key = String(item.r2_key);
      const source = state.storage.sql.exec<SqlRow>("SELECT content_text FROM runtime_log_buffer WHERE log_id=? LIMIT 1", logId).toArray()[0];
      const content = String(source?.content_text || "");
      if (!content) { state.storage.sql.exec("UPDATE r2_log_migration_item SET state='MISSING_PAYLOAD',error_code='MISSING_PAYLOAD',attempts=attempts+1,updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND ordinal=?", runId, item.ordinal); continue; }
      if (await sha256Text(content) !== sourceSha256) { state.storage.sql.exec("UPDATE r2_log_migration_item SET state='QUARANTINED',error_code='SOURCE_CHANGED',attempts=attempts+1,updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND ordinal=?", runId, item.ordinal); continue; }
      const prior = await verifyMigrationObject(env.R2_LOG_ARCHIVE, key, sourceSha256, String(item.gzip_sha256 || "") || undefined);
      if (prior) { state.storage.sql.exec("UPDATE r2_log_migration_item SET state='ALREADY_VERIFIED',gzip_sha256=?,error_code=NULL,verified_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND ordinal=?", prior.gzip_sha256, runId, item.ordinal); continue; }
      if (await env.R2_LOG_ARCHIVE.head(key)) { state.storage.sql.exec("UPDATE r2_log_migration_item SET state='CONFLICT',error_code='R2_OBJECT_CONFLICT',attempts=attempts+1,updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND ordinal=?", runId, item.ordinal); continue; }
      try {
        const compressed = new Uint8Array(await new Response(new Blob([content]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
        const gzipSha256 = await sha256Bytes(compressed);
        await env.R2_LOG_ARCHIVE.put(key, compressed, { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json", contentEncoding: "gzip" }, customMetadata: { source_sha256: sourceSha256, gzip_sha256: gzipSha256, log_id: logId, run_id: runId } });
        const verified = await verifyMigrationObject(env.R2_LOG_ARCHIVE, key, sourceSha256, gzipSha256);
        if (!verified) throw new Error("R2_READBACK_MISMATCH");
        state.storage.sql.exec("UPDATE r2_log_migration_item SET state='VERIFIED',gzip_sha256=?,error_code=NULL,attempts=attempts+1,verified_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND ordinal=?", verified.gzip_sha256, runId, item.ordinal);
      } catch {
        const recovered = await verifyMigrationObject(env.R2_LOG_ARCHIVE, key, sourceSha256);
        if (recovered) state.storage.sql.exec("UPDATE r2_log_migration_item SET state='ALREADY_VERIFIED',gzip_sha256=?,error_code=NULL,attempts=attempts+1,verified_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND ordinal=?", recovered.gzip_sha256, runId, item.ordinal);
        else state.storage.sql.exec("UPDATE r2_log_migration_item SET state='PARTIAL_RECEIPT',error_code='PARTIAL_RECEIPT',attempts=attempts+1,updated_at=CURRENT_TIMESTAMP WHERE run_id=? AND ordinal=?", runId, item.ordinal);
      }
    }
    const remaining = state.storage.sql.exec<SqlRow>("SELECT COUNT(*) AS count FROM r2_log_migration_item WHERE run_id=? AND state NOT IN ('VERIFIED','ALREADY_VERIFIED')", runId).toArray()[0];
    const terminal = Number(remaining?.count || 0) === 0;
    state.storage.sql.exec("UPDATE r2_log_migration_run SET state=?,next_ordinal=COALESCE((SELECT MIN(ordinal) FROM r2_log_migration_item WHERE run_id=? AND state NOT IN ('VERIFIED','ALREADY_VERIFIED')), selected_count),updated_at=CURRENT_TIMESTAMP,completed_at=CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE NULL END WHERE run_id=?", terminal ? "COMPLETED" : "PARTIAL", runId, terminal ? 1 : 0, runId);
    return response({ ...migrationSummary(state, runId), processed });
  }

  if (url.pathname.startsWith("/runtime-logs/day-folder")) {
    const body = request.method === "POST"
      ? await request.json().catch(() => ({})) as Record<string, unknown>
      : {};
    const parent = String(request.method === "GET" ? url.searchParams.get("parent_id") : body.parent_id || "");
    const day = String(request.method === "GET" ? url.searchParams.get("day_vn") : body.day_vn || "");
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(parent) || !/^\d{4}-\d{2}-\d{2}$/.test(day))
      return response({ error: "LOG_DAY_SCOPE_INVALID" }, 400);
    if (request.method === "GET" && url.pathname === "/runtime-logs/day-folder") {
      const existing = state.storage.sql.exec<SqlRow>(
        "SELECT folder_id, lease_until_ms FROM runtime_log_daily_folders WHERE parent_id = ? AND day_vn = ?",
        parent, day,
      ).toArray()[0];
      return response({
        folder_id: String(existing?.folder_id || ""),
        provisioning_in_progress: Number(existing?.lease_until_ms || 0) > Date.now(),
      });
    }
    if (request.method === "POST" && url.pathname === "/runtime-logs/day-folder/lease") {
      // Folder lookups are read-only. Reserve a canonical row only on an
      // authorized provisioning lease, avoiding write usage for Agent checks.
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO runtime_log_daily_folders(parent_id, day_vn) VALUES (?, ?)",
        parent, day,
      );
      const token = crypto.randomUUID();
      const now = Date.now();
      state.storage.sql.exec(
        `UPDATE runtime_log_daily_folders SET lease_token = ?, lease_until_ms = ?, updated_at = CURRENT_TIMESTAMP
          WHERE parent_id = ? AND day_vn = ? AND folder_id = '' AND lease_until_ms <= ?`,
        token, now + 90000, parent, day, now,
      );
      const current = state.storage.sql.exec<SqlRow>(
        "SELECT folder_id, lease_token FROM runtime_log_daily_folders WHERE parent_id = ? AND day_vn = ?",
        parent, day,
      ).toArray()[0];
      const acquired = String(current?.lease_token || "") === token;
      return response({ acquired, nonce: acquired ? token : "", folder_id: String(current?.folder_id || "") });
    }
    if (request.method === "POST" && url.pathname === "/runtime-logs/day-folder/commit") {
      const nonce = String(body.nonce || "");
      const folderId = String(body.folder_id || "");
      if (!/^[a-f0-9-]{36}$/.test(nonce) || !/^[A-Za-z0-9_-]{10,200}$/.test(folderId))
        return response({ error: "LOG_DAY_COMMIT_INVALID" }, 400);
      state.storage.sql.exec(
        `UPDATE runtime_log_daily_folders SET folder_id = ?, lease_token = '', lease_until_ms = 0,
          updated_at = CURRENT_TIMESTAMP
          WHERE parent_id = ? AND day_vn = ? AND folder_id = '' AND lease_token = ?`,
        folderId, parent, day, nonce,
      );
      const current = state.storage.sql.exec<SqlRow>(
        "SELECT folder_id FROM runtime_log_daily_folders WHERE parent_id = ? AND day_vn = ?",
        parent, day,
      ).toArray()[0];
      const selected = String(current?.folder_id || "");
      return response({ committed: selected === folderId, folder_id: selected }, selected === folderId ? 200 : 409);
    }
    if (request.method === "POST" && url.pathname === "/runtime-logs/day-folder/release") {
      const nonce = String(body.nonce || "");
      if (!/^[a-f0-9-]{36}$/.test(nonce)) return response({ error: "LOG_DAY_RELEASE_INVALID" }, 400);
      state.storage.sql.exec(
        `UPDATE runtime_log_daily_folders SET lease_token = '', lease_until_ms = 0, updated_at = CURRENT_TIMESTAMP
          WHERE parent_id = ? AND day_vn = ? AND folder_id = '' AND lease_token = ?`,
        parent, day, nonce,
      );
      return response({ released: true });
    }
    return response({ error: "LOG_DAY_ACTION_INVALID" }, 405);
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/launcher-folder") {
    const row = state.storage.sql.exec<SqlRow>(
      "SELECT folder_id, lease_until_ms, last_error, updated_at FROM launcher_log_folder WHERE singleton = 1",
    ).toArray()[0];
    return response({
      folder_id: String(row?.folder_id || ""),
      provisioning_in_progress: Number(row?.lease_until_ms || 0) > Date.now(),
      last_error: String(row?.last_error || ""),
      updated_at: String(row?.updated_at || ""),
    });
  }
  if (request.method === "POST" && url.pathname === "/runtime-logs/launcher-folder/lease") {
    const now = Date.now();
    const nonce = crypto.randomUUID();
    // Atomic compare-and-claim in the existing single InventoryCore object.
    state.storage.sql.exec(
      `UPDATE launcher_log_folder SET lease_token = ?, lease_until_ms = ?,
         updated_at = CURRENT_TIMESTAMP
         WHERE singleton = 1 AND folder_id = '' AND lease_until_ms <= ?`,
      nonce, now + 90_000, now,
    );
    const row = state.storage.sql.exec<SqlRow>(
      "SELECT folder_id, lease_token FROM launcher_log_folder WHERE singleton = 1",
    ).toArray()[0];
    return response({
      acquired: String(row?.lease_token || "") === nonce,
      folder_id: String(row?.folder_id || ""),
      nonce: String(row?.lease_token || "") === nonce ? nonce : "",
    });
  }
  if (request.method === "POST" && url.pathname === "/runtime-logs/launcher-folder/failure") {
    const body = await request.json().catch(() => ({})) as { nonce?: unknown; error?: unknown };
    const nonce = String(body.nonce || "");
    const error = String(body.error || "");
    if (!/^[a-f0-9-]{36}$/.test(nonce) || !/^LAUNCHER_FOLDER_[A-Z_]+(?:_HTTP_[0-9]{3})?$/.test(error)) {
      return response({ error: "INVALID_LAUNCHER_FOLDER_FAILURE" }, 400);
    }
    state.storage.sql.exec(
      `UPDATE launcher_log_folder SET last_error = ?, lease_token = '',
          lease_until_ms = 0, updated_at = CURRENT_TIMESTAMP
          WHERE singleton = 1 AND folder_id = '' AND lease_token = ?`,
      error, nonce,
    );
    return response({ recorded: true });
  }
  if (request.method === "POST" && url.pathname === "/runtime-logs/launcher-folder/commit") {
    const body = await request.json().catch(() => ({})) as { nonce?: unknown; folder_id?: unknown };
    const folderId = String(body.folder_id || "").trim();
    const nonce = String(body.nonce || "").trim();
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(folderId) || !/^[a-f0-9-]{36}$/.test(nonce)) {
      return response({ error: "INVALID_LAUNCHER_FOLDER_COMMIT" }, 400);
    }
    state.storage.sql.exec(
      `UPDATE launcher_log_folder SET folder_id = ?, lease_token = '',
         lease_until_ms = 0, last_error = '', updated_at = CURRENT_TIMESTAMP
         WHERE singleton = 1 AND folder_id = '' AND lease_token = ?`,
      folderId, nonce,
    );
    const row = state.storage.sql.exec<SqlRow>(
      "SELECT folder_id FROM launcher_log_folder WHERE singleton = 1",
    ).toArray()[0];
    const committed = String(row?.folder_id || "") === folderId;
    return response({ committed, folder_id: String(row?.folder_id || "") }, committed ? 200 : 409);
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/upsert") {
    let body: {
      filename?: unknown;
      source?: unknown;
      severity?: unknown;
      generated_at?: unknown;
      received_at?: unknown;
      content?: unknown;
      bundle_id?: unknown;
      client_content_sha256?: unknown;
      client_payload_hash_verified?: unknown;
    } = {};
    try {
      body = await request.json() as typeof body;
    } catch {
      return response({ error: "INVALID_JSON" }, 400);
    }

    const filename = String(body.filename || "").trim();
    const source = sourceOf(body.source);
    const severity = severityOf(body.severity);
    const generatedAt = String(body.generated_at || "").trim();
    const receivedAt = String(body.received_at || "").trim();
    const content = String(body.content || "");
    const bundleId = String(body.bundle_id || "").trim().toLowerCase();
    const clientContentSha256 = String(body.client_content_sha256 || "").trim().toLowerCase();
    const incomingHashVerified = body.client_payload_hash_verified === true;
    const actorId = actorIdFromContent(content);

    const isLauncherUpload = source === "ANDROID" && LAUNCHER_FILENAME_RE.test(filename);
    const bundleRe = isLauncherUpload ? LAUNCHER_BUNDLE_ID_RE : GENERIC_BUNDLE_ID_RE;
    const parsedGeneratedMs = generatedAt ? parseStrictTimestampMs(generatedAt) : null;
    const parsedReceivedMs = parseStrictTimestampMs(receivedAt);
    if (
      !FILENAME_RE.test(filename) ||
      !source ||
      !severity ||
      (generatedAt && parsedGeneratedMs === null) ||
      parsedReceivedMs === null ||
      !content ||
      content.length > (source === "AGENT" ? MAX_AGENT_CONTENT_CHARS : MAX_CONTENT_CHARS) ||
      (clientContentSha256 && !/^[a-f0-9]{64}$/.test(clientContentSha256)) ||
      (bundleId && !bundleRe.test(bundleId))
    ) {
      return response({ error: "INVALID_RUNTIME_LOG" }, 400);
    }

    prune(state);
    if (bundleId) {
      const existing = state.storage.sql.exec<SqlRow>(
        "SELECT log_id, filename, source, severity, generated_at, received_at, size_bytes, drive_file_id, drive_synced_at, content_text, r2_client_content_sha256, r2_actor_id, r2_client_hash_verified, r2_verified_content_sha256 FROM runtime_log_buffer WHERE bundle_id = ? LIMIT 1",
        bundleId,
      ).toArray()[0];
      if (existing) {
        const storedClientHash = String(existing.r2_client_content_sha256 || "");
        const storedVerified = Number(existing.r2_client_hash_verified || 0) === 1;
        const verifiedAlias = String(existing.r2_verified_content_sha256 || "");
        if (String(existing.r2_actor_id || "") !== actorId) {
          return response({ error: "RUNTIME_LOG_BUNDLE_IDENTITY_CONFLICT" }, 409);
        }
        // A legacy v1 upload cannot prove its client hash. The first
        // server-verified v2 payload for the same immutable bundle may bind a
        // verified hash alias without rewriting the sealed record. Once a hash
        // is verified, any other declared hash stays a conflict.
        const hashAccepted = storedClientHash === clientContentSha256
          || (verifiedAlias !== "" && verifiedAlias === clientContentSha256)
          || (incomingHashVerified && !storedVerified);
        if (!hashAccepted) {
          return response({ error: "RUNTIME_LOG_BUNDLE_IDENTITY_CONFLICT" }, 409);
        }
        if (String(existing.content_text || "") !== content) {
          // The envelope's received_at is regenerated on a retry. Compare
          // the actual log contents and immutable identity without that
          // server-generated timestamp before declaring a bundle conflict.
          let sameImmutablePayload = false;
          try {
            const previous = JSON.parse(String(existing.content_text || "")) as Record<string, unknown>;
            const incoming = JSON.parse(content) as Record<string, unknown>;
            delete previous.received_at;
            delete incoming.received_at;
            // Launcher retry adapter: the same sealed local JSONL may be retried
            // across auto/manual mode, unverified-clock timestamp regeneration,
            // or post-OTA app version metadata changes. Never overwrite stored
            // records and never relax integrity for Web or Inventory Android logs.
            const prevActor = previous.actor as Record<string, unknown> | null;
            const incActor = incoming.actor as Record<string, unknown> | null;
            const prevDev = previous.device as Record<string, unknown> | null;
            const incDev = incoming.device as Record<string, unknown> | null;
            const prevPayload = previous.payload as Record<string, unknown> | null;
            const incPayload = incoming.payload as Record<string, unknown> | null;
            const isLauncherRetry =
              previous.source === "ANDROID" &&
              incoming.source === "ANDROID" &&
              prevActor?.user_id === "launcher-system" &&
              incActor?.user_id === "launcher-system" &&
              prevPayload?.schema === "supra-launcher-log-v1" &&
              incPayload?.schema === "supra-launcher-log-v1";
            if (isLauncherRetry) {
              const sameIdentity =
                String(prevDev?.device_key || "").toLowerCase() !== "" &&
                String(prevDev?.device_key || "").toLowerCase() === String(incDev?.device_key || "").toLowerCase() &&
                String(prevDev?.package || "") === String(incDev?.package || "") &&
                String(previous.boundary_id || "") === String(incoming.boundary_id || "") &&
                String(previous.bundle_id || "") === String(incoming.bundle_id || "") &&
                String(prevPayload?.date || "") === String(incPayload?.date || "");
              const prevContentHash = String(prevPayload?.content_sha256 || "").toLowerCase();
              const incContentHash = String(incPayload?.content_sha256 || "").toLowerCase();
              const contentHashOk = !prevContentHash || !incContentHash || prevContentHash === incContentHash
                || incomingHashVerified;
              sameImmutablePayload =
                sameIdentity &&
                contentHashOk &&
                Array.isArray(prevPayload?.events) &&
                Array.isArray(incPayload?.events) &&
                JSON.stringify(prevPayload.events) === JSON.stringify(incPayload.events);
            } else {
              // E175: a later authenticated same-device user may relay the same
              // sealed log with fresh authentication. The archived first receipt
              // remains authoritative: ignore only sender identity and volatile
              // app-version metadata (which can change after an OTA), never payload,
              // reason, origin, bundle identity, boundary or generated_at.
              const forwarded = previous.source === "ANDROID" && incoming.source === "ANDROID" &&
                (previous.reason === "session_end_logout" ||
                  (typeof previous.reason === "string" && previous.reason.startsWith("scheduled_"))) &&
                previous.reason === incoming.reason;
              let originalUserUnchanged = true;
              if (forwarded) {
                // Authentication for the forwarding user never proves ownership
                // of a previous session. Preserve the original sealed user claim
                // (or old vc127 first submitter) across idempotent retries.
                const oldOrigin = previous.log_origin as Record<string, unknown> | null;
                const newOrigin = incoming.log_origin as Record<string, unknown> | null;
                const oldActor = previous.actor as Record<string, unknown> | null;
                const newActor = incoming.actor as Record<string, unknown> | null;
                const priorOwner = String(oldOrigin?.user_id_claim || oldActor?.user_id || "").trim();
                const replayOwner = String(newOrigin?.user_id_claim ||
                  (oldActor?.user_id === newActor?.user_id ? newActor?.user_id : "") || "").trim();
                originalUserUnchanged = Boolean(priorOwner) && priorOwner === replayOwner;
                delete previous.actor;
                delete incoming.actor;
                delete previous.log_origin;
                delete incoming.log_origin;
                const aDevice = previous.device as Record<string, unknown> | undefined;
                const bDevice = incoming.device as Record<string, unknown> | undefined;
                if (!aDevice || !bDevice ||
                    aDevice.device_id !== bDevice.device_id ||
                    aDevice.package !== bDevice.package) {
                  sameImmutablePayload = false;
                } else {
                  // Metadata describing the same physical device and APK build
                  // may be absent in vc127 or updated in vc128. Preserve the
                  // initial archived version; do not mutate stored records.
                  delete previous.device;
                  delete incoming.device;
                }
              }
              sameImmutablePayload = originalUserUnchanged &&
                JSON.stringify(previous) === JSON.stringify(incoming);
            }
          } catch { /* Fail closed on malformed envelopes. */ }
          if (!sameImmutablePayload) {
            return response({ error: "RUNTIME_LOG_BUNDLE_ID_CONFLICT" }, 409);
          }
        }
        if (incomingHashVerified && !storedVerified) {
          state.storage.sql.exec(
            "UPDATE runtime_log_buffer SET r2_client_hash_verified = 1, r2_verified_content_sha256 = ?, updated_at = CURRENT_TIMESTAMP WHERE log_id = ? AND (r2_client_hash_verified IS NULL OR r2_client_hash_verified = 0)",
            clientContentSha256,
            String(existing.log_id || ""),
          );
        }
        const { content_text: sealedContent, ...file } = existing;
        return response({
          status: "buffered",
          idempotent_replay: true,
          file,
          content: String(sealedContent || ""),
          r2_client_content_sha256: storedClientHash || clientContentSha256,
        });
      }
    }
    const metadata = await runtimeLogMetadata(content, source);
    const normalizedGeneratedAt = parsedGeneratedMs !== null ? new Date(parsedGeneratedMs).toISOString() : "";
    const normalizedReceivedAt = new Date(parsedReceivedMs).toISOString();
    const resolvedEffective = resolveEffectiveTimestamp(normalizedGeneratedAt, normalizedReceivedAt);
    const logId = "local_" + crypto.randomUUID().replaceAll("-", "");
    state.storage.sql.exec(
      `INSERT INTO runtime_log_buffer (
         log_id, filename, source, severity, generated_at, received_at,
         effective_at, effective_time_source,
         size_bytes, content_text, bundle_id, r2_client_content_sha256, r2_actor_id,
         r2_client_hash_verified, r2_verified_content_sha256, device_alias, app_version, shift_code,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT(filename) DO UPDATE SET
         source = excluded.source,
         severity = excluded.severity,
         generated_at = excluded.generated_at,
         received_at = excluded.received_at,
         effective_at = excluded.effective_at,
         effective_time_source = excluded.effective_time_source,
         size_bytes = excluded.size_bytes,
         content_text = excluded.content_text,
         device_alias = excluded.device_alias,
         app_version = excluded.app_version,
         shift_code = excluded.shift_code,
         updated_at = CURRENT_TIMESTAMP`,
      logId,
      filename,
      source,
      severity,
      normalizedGeneratedAt,
      normalizedReceivedAt,
      resolvedEffective.effectiveAt,
      resolvedEffective.effectiveTimeSource,
      new TextEncoder().encode(content).byteLength,
      content,
      bundleId || null,
      clientContentSha256 || null,
      actorId || null,
      incomingHashVerified && clientContentSha256 ? 1 : 0,
      incomingHashVerified && clientContentSha256 ? clientContentSha256 : null,
      metadata.deviceAlias,
      metadata.appVersion,
      metadata.shiftCode,
    );
    const row = state.storage.sql.exec<SqlRow>(
      `SELECT log_id, filename, source, severity, generated_at, received_at,
              size_bytes, drive_file_id, drive_synced_at, r2_object_key, r2_sha256, r2_archived_at, r2_state
         FROM runtime_log_buffer WHERE filename = ? LIMIT 1`,
      filename,
    ).toArray()[0];
    return response({
      status: "buffered",
      file: row || null,
      content,
      r2_client_content_sha256: clientContentSha256 || null,
    });
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/mark-r2") {
    const body = await request.json().catch(() => ({})) as { log_id?: unknown; object_key?: unknown; sha256?: unknown; compressed_sha256?: unknown; source?: unknown; actor_id?: unknown; bundle_id?: unknown; client_content_sha256?: unknown };
    const logId = String(body.log_id || "").trim();
    const objectKey = String(body.object_key || "").trim();
    const sha256 = String(body.sha256 || "").trim().toLowerCase();
    const compressedSha256 = String(body.compressed_sha256 || "").trim().toLowerCase();
    const source = sourceOf(body.source);
    const actorId = String(body.actor_id || "").trim();
    const bundleId = String(body.bundle_id || "").trim().toLowerCase();
    const clientContentSha256 = String(body.client_content_sha256 || "").trim().toLowerCase();
    const expectedKey = source && bundleId ? `v2/${source}/${bundleId}.json.gz` : "";
    if (!LOCAL_ID_RE.test(logId) || !source || !actorId || actorId.length > 128 || !GENERIC_BUNDLE_ID_RE.test(bundleId) || !/^[a-f0-9]{64}$/.test(clientContentSha256) || objectKey !== expectedKey || !/^[a-f0-9]{64}$/.test(sha256) || !/^[a-f0-9]{64}$/.test(compressedSha256)) {
      return response({ error: "INVALID_R2_ARCHIVE_RECEIPT" }, 400);
    }
    const row = state.storage.sql.exec<SqlRow>(`SELECT source, bundle_id, r2_actor_id, r2_client_content_sha256, r2_object_key, r2_sha256, r2_compressed_sha256, r2_state FROM runtime_log_buffer WHERE log_id = ? LIMIT 1`, logId).toArray()[0];
    if (!row) return response({ error: "R2_LOG_NOT_FOUND" }, 404);
    if (String(row.source) !== source || String(row.bundle_id || "") !== bundleId || String(row.r2_actor_id || "") !== actorId || String(row.r2_client_content_sha256 || "") !== clientContentSha256) {
      return response({ error: "R2_ARCHIVE_IDENTITY_CONFLICT" }, 409);
    }
    if (String(row.r2_state) === "ARCHIVE_SYNCED") {
      const exact = String(row.r2_object_key || "") === objectKey && String(row.r2_sha256 || "") === sha256 && String(row.r2_compressed_sha256 || "") === compressedSha256;
      return response({ status: exact ? "archived" : "conflict", committed: exact, idempotent_replay: exact }, exact ? 200 : 409);
    }
    state.storage.sql.exec(`UPDATE runtime_log_buffer SET r2_object_key = ?, r2_sha256 = ?, r2_compressed_sha256 = ?, r2_state = 'ARCHIVE_SYNCED', r2_error = NULL, r2_archived_at = CURRENT_TIMESTAMP, r2_last_attempt_at = CURRENT_TIMESTAMP, r2_next_retry_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE log_id = ?`, objectKey, sha256, compressedSha256, logId);
    return response({ status: "archived", committed: true, idempotent_replay: false });
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/mark-r2-failed") {
    const body = await request.json().catch(() => ({})) as { log_id?: unknown; error?: unknown };
    const logId = String(body.log_id || "").trim();
    const error = String(body.error || "R2_ARCHIVE_FAILED").slice(0, 160);
    if (!LOCAL_ID_RE.test(logId)) return response({ error: "INVALID_RUNTIME_LOG_ID" }, 400);
    const row = state.storage.sql.exec<SqlRow>("SELECT r2_attempt_count FROM runtime_log_buffer WHERE log_id = ? LIMIT 1", logId).toArray()[0];
    if (!row) return response({ error: "R2_LOG_NOT_FOUND" }, 404);
    const attempts = Math.min(12, Number(row.r2_attempt_count || 0) + 1);
    const delayMs = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(6, attempts - 1));
    const retryAt = new Date(Date.now() + delayMs).toISOString();
    state.storage.sql.exec(`UPDATE runtime_log_buffer SET r2_state = 'RETRYABLE', r2_error = ?, r2_attempt_count = ?, r2_last_attempt_at = CURRENT_TIMESTAMP, r2_next_retry_at = ?, updated_at = CURRENT_TIMESTAMP WHERE log_id = ?`, error, attempts, retryAt, logId);
    return response({ status: "retryable", attempt_count: attempts, next_retry_at: retryAt });
  }

  // Internal Worker reconciler input only. It never invokes Drive/OAuth and includes
  // the original sealed content plus every immutable receipt identity field.
  if (request.method === "GET" && url.pathname === "/runtime-logs/r2-retry-candidates") {
    const limitRaw = Number(url.searchParams.get("limit") || 20);
    const limit = Math.max(1, Math.min(50, Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 20));
    const now = new Date().toISOString();
    const rows = state.storage.sql.exec<SqlRow>(
      `SELECT log_id, content_text, source, r2_actor_id, bundle_id, r2_client_content_sha256, r2_attempt_count, r2_next_retry_at
         FROM runtime_log_buffer
        WHERE (r2_state = 'PENDING' OR r2_state = 'RETRYABLE')
          AND (r2_next_retry_at IS NULL OR r2_next_retry_at = '' OR r2_next_retry_at <= ?)
          AND r2_actor_id IS NOT NULL AND r2_actor_id <> ''
          AND bundle_id IS NOT NULL AND bundle_id <> ''
          AND r2_client_content_sha256 IS NOT NULL AND r2_client_content_sha256 <> ''
        ORDER BY CASE WHEN r2_state = 'PENDING' THEN 0 ELSE 1 END ASC,
                 r2_next_retry_at ASC, received_at ASC, log_id ASC
        LIMIT ?`,
      now, limit,
    ).toArray();
    return response({
      items: rows.map((row) => ({
        log_id: row.log_id, content: row.content_text, source: row.source,
        actor_id: row.r2_actor_id, bundle_id: row.bundle_id,
        client_content_sha256: row.r2_client_content_sha256,
        attempt_count: Number(row.r2_attempt_count || 0), next_retry_at: row.r2_next_retry_at || null,
      })),
      count: rows.length, authority: "INVENTORY_CORE_R2_RETRY",
    });
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/r2-retention-candidates") {
    const nowRaw = String(url.searchParams.get("now") || new Date().toISOString());
    const nowMs = Date.parse(nowRaw);
    if (!Number.isFinite(nowMs)) return response({ error: "INVALID_R2_RETENTION_NOW" }, 400);
    const infoCutoff = new Date(nowMs - INFO_RETENTION_DAYS * 86_400_000).toISOString();
    const errorCutoff = new Date(nowMs - ERROR_RETENTION_DAYS * 86_400_000).toISOString();
    const rows = state.storage.sql.exec<SqlRow>(
      `SELECT log_id, source, severity, r2_object_key, r2_sha256, r2_archived_at
         FROM runtime_log_buffer
        WHERE r2_state = 'ARCHIVE_SYNCED' AND r2_retention_hold = 0
          AND ((severity = 'INFO' AND r2_archived_at < ?) OR (severity = 'ERROR' AND r2_archived_at < ?))
          AND NOT EXISTS (
            SELECT 1 FROM r2_log_migration_item AS m
             WHERE m.log_id = runtime_log_buffer.log_id
               AND m.state IN ('QUARANTINED', 'PENDING', 'PARTIAL_RECEIPT', 'CONFLICT')
          )
        ORDER BY r2_archived_at ASC, log_id ASC LIMIT 50`,
      infoCutoff, errorCutoff,
    ).toArray();
    return response({ items: rows.map((row) => ({
      log_id: row.log_id, source: row.source, severity: row.severity,
      object_key: row.r2_object_key, sha256: row.r2_sha256, archived_at: row.r2_archived_at,
      retention_days: String(row.severity) === 'ERROR' ? ERROR_RETENTION_DAYS : INFO_RETENTION_DAYS,
    })), policy: { info_days: INFO_RETENTION_DAYS, error_days: ERROR_RETENTION_DAYS }, });
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/r2-retention-deleted") {
    const body = await request.json().catch(() => ({})) as { log_id?: unknown; object_key?: unknown; sha256?: unknown };
    const logId = String(body.log_id || "").trim();
    const objectKey = String(body.object_key || "").trim();
    const sha256 = String(body.sha256 || "").trim().toLowerCase();
    if (!LOCAL_ID_RE.test(logId) || !/^v2\/[A-Z]+\/[a-f0-9]{32,64}\.json\.gz$/.test(objectKey) || !/^[a-f0-9]{64}$/.test(sha256)) return response({ error: "INVALID_R2_RETENTION_RECEIPT" }, 400);
    const affected = state.storage.sql.exec<{ log_id: string }>(`DELETE FROM runtime_log_buffer WHERE log_id = ? AND r2_state = 'ARCHIVE_SYNCED' AND r2_retention_hold = 0 AND r2_object_key = ? AND r2_sha256 = ? RETURNING log_id`, logId, objectKey, sha256).toArray();
    return response({ deleted: affected.length === 1 }, affected.length === 1 ? 200 : 409);
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/r2-export") {
    const source = String(url.searchParams.get("source") || "").trim().toUpperCase();
    const from = String(url.searchParams.get("from") || "");
    const to = String(url.searchParams.get("to") || "");
    const start = Date.parse(from), end = Date.parse(to);
    if (!VALID_SOURCE.has(source) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 31 * 86_400_000) return response({ error: "INVALID_R2_EXPORT_RANGE" }, 400);
    const rows = state.storage.sql.exec<SqlRow>(`SELECT filename, r2_object_key, r2_sha256, size_bytes FROM runtime_log_buffer WHERE source = ? AND received_at >= ? AND received_at < ? AND r2_state = 'ARCHIVE_SYNCED' ORDER BY received_at ASC LIMIT 100`, source, new Date(start).toISOString(), new Date(end).toISOString()).toArray();
    return response({ items: rows.map((row) => ({ filename: row.filename, object_key: row.r2_object_key, sha256: row.r2_sha256, size_bytes: Number(row.size_bytes || 0) })), limited: rows.length === 100 });
  }

  // D166: manual, ROOT-gated Worker diagnostics. Only aggregated Launcher
  // metadata; the API never exports filenames, DeviceKeys, payloads or Drive IDs.
  if (request.method === "POST" && url.pathname === "/runtime-logs/launcher-ingress-metric") {
    const body = await request.json().catch(() => ({})) as { http_status?: unknown };
    const status = Number(body.http_status);
    if (!Number.isInteger(status) || status < 200 || status > 599) {
      return response({ error: "INVALID_LAUNCHER_INGRESS_STATUS" }, 400);
    }
    const dayVn = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
    state.storage.sql.exec(
      `INSERT INTO launcher_log_ingress_counter(day_vn,http_status,hit_count)
       VALUES (?,?,1)
       ON CONFLICT(day_vn,http_status) DO UPDATE SET
          hit_count=hit_count+1,last_received_at=CURRENT_TIMESTAMP`,
      dayVn, status,
    );
    return response({ recorded: true });
  }

  // D173-E170: aggregate receipt coverage by original log event time.
  // Invoked only by the Worker owner-HMAC daily collector; never used on upload.
  if (request.method === "GET" && url.pathname === "/runtime-logs/d173-daily-coverage") {
    const start = String(url.searchParams.get("start") || "");
    const end = String(url.searchParams.get("end") || "");
    const startMs = Date.parse(start), endMs = Date.parse(end);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(start) ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(end) ||
        !Number.isFinite(startMs) || endMs - startMs !== 86_400_000 ||
        startMs < Date.now() - 35 * 86_400_000 || endMs > Date.now() + 60_000)
      return response({error:"INVALID_DIAGNOSTIC_WINDOW"},400);
    const rows = state.storage.sql.exec<SqlRow>(
      `SELECT source, substr(generated_at,1,13) AS hour_utc,
              COUNT(*) AS staged,
              SUM(CASE WHEN drive_file_id IS NOT NULL AND drive_synced_at IS NOT NULL THEN 1 ELSE 0 END) AS drive_synced,
              SUM(CASE WHEN drive_file_id IS NULL THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN last_drive_error IS NOT NULL AND drive_file_id IS NULL THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN (julianday(received_at)-julianday(generated_at))*1440 > 30 THEN 1 ELSE 0 END) AS late_over_30min
         FROM runtime_log_buffer
        WHERE received_at >= ? AND generated_at >= ? AND generated_at < ?
        GROUP BY source, substr(generated_at,1,13)
        ORDER BY hour_utc, source LIMIT 72`,
      start, start, end).toArray();
    return response({
      status:"RECORDED_ONLY", source:"CORE_BUFFER_WEB_ANDROID_ONLY",
      window:{start,end},
      by_hour:rows.map(row=>({
        source:String(row.source), hour_utc:String(row.hour_utc)+":00:00Z",
        staged:Number(row.staged||0),drive_synced:Number(row.drive_synced||0),
        pending:Number(row.pending||0),failed:Number(row.failed||0),
        late_over_30min:Number(row.late_over_30min||0),
      })),
      agent_coverage:"UNAVAILABLE_IN_CORE__SEPARATE_APPS_SCRIPT_DRIVE",
      complete_fleet:false,
    });
  }

  // D173-E127: manual admin-only archive diagnosis. All raw errors and row
  // identifiers stay inside InventoryCore; only bounded aggregate codes leave.
  if (request.method === "GET" && url.pathname === "/runtime-logs/archive-diagnostics") {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const bySource = state.storage.sql.exec<SqlRow>(
      `SELECT source, COUNT(*) AS buffered,
              SUM(CASE WHEN drive_file_id IS NOT NULL AND drive_synced_at IS NOT NULL THEN 1 ELSE 0 END) AS drive_synced,
              SUM(CASE WHEN drive_file_id IS NULL THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN drive_file_id IS NULL AND last_drive_error IS NOT NULL THEN 1 ELSE 0 END) AS failed,
              MAX(received_at) AS last_received_at,
              MAX(drive_synced_at) AS last_drive_synced_at
         FROM runtime_log_buffer WHERE received_at >= ?
        GROUP BY source ORDER BY source`, since,
    ).toArray();
    const failures = state.storage.sql.exec<SqlRow>(
      `SELECT last_drive_error, COUNT(*) AS hits
         FROM runtime_log_buffer
        WHERE received_at >= ? AND drive_file_id IS NULL AND last_drive_error IS NOT NULL
        GROUP BY last_drive_error ORDER BY hits DESC LIMIT 100`, since,
    ).toArray();
    const byCode: Record<string, number> = {};
    for (const failure of failures) {
      const raw = String(failure.last_drive_error || "");
      const oauth = /^LOGS_OAUTH_FAILED:(invalid_grant|invalid_client|unauthorized_client|invalid_scope|access_denied|temporarily_unavailable)$/.exec(raw);
      const matched = /^(LOGS_[A-Z_]+|LOG_DAY_[A-Z_]+|LAUNCHER_LOG_[A-Z_]+)(?::(\d{3}))?/.exec(raw);
      const code = oauth ? "LOGS_OAUTH_" + oauth[1].toUpperCase()
        : matched ? matched[1] + (matched[2] ? "_HTTP_" + matched[2] : "") : "OTHER_ARCHIVE_FAILURE";
      byCode[code] = (byCode[code] || 0) + Number(failure.hits || 0);
    }
    return response({
      status: "OK",
      window_days: 7,
      by_source: bySource.map(row => ({
        source: String(row.source || "UNKNOWN"),
        buffered: Number(row.buffered || 0),
        drive_synced: Number(row.drive_synced || 0),
        pending: Number(row.pending || 0),
        failed: Number(row.failed || 0),
        last_received_at: row.last_received_at || null,
        last_drive_synced_at: row.last_drive_synced_at || null,
      })),
      error_codes: byCode,
      agent_gateway: "SEPARATE_APPS_SCRIPT_TRANSPORT",
    });
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/launcher-diagnostics") {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const selector = `source = 'ANDROID'
        AND (filename LIKE 'scheduled_android_launcher-%'
          OR filename LIKE 'error_android_launcher-%'
          OR filename LIKE 'crash_android_launcher-%'
          OR filename LIKE 'manual_android_launcher-%')
        AND received_at >= ?`;
    const totals = state.storage.sql.exec<SqlRow>(
      `SELECT COUNT(*) AS received,
              SUM(CASE WHEN drive_file_id IS NOT NULL AND drive_synced_at IS NOT NULL THEN 1 ELSE 0 END) AS synced,
              SUM(CASE WHEN drive_file_id IS NULL THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN drive_file_id IS NULL AND last_drive_error IS NOT NULL THEN 1 ELSE 0 END) AS failed,
              MIN(received_at) AS first_received_at, MAX(received_at) AS last_received_at
         FROM runtime_log_buffer WHERE ${selector}`, since,
    ).toArray()[0] || {};
    const failedRows = state.storage.sql.exec<SqlRow>(
      `SELECT last_drive_error FROM runtime_log_buffer
        WHERE ${selector} AND drive_file_id IS NULL AND last_drive_error IS NOT NULL
        ORDER BY received_at DESC LIMIT 30`, since,
    ).toArray();
    const errorCounts: Record<string, number> = {};
    for (const row of failedRows) {
      const raw = String(row.last_drive_error || "");
      const match = /^(LOGS_[A-Z_]+|LAUNCHER_LOG_[A-Z_]+)(?::(\d{3}))?/.exec(raw);
      const safe = match ? match[1] + (match[2] ? "_HTTP_" + match[2] : "") : "OTHER_ARCHIVE_FAILURE";
      errorCounts[safe] = (errorCounts[safe] || 0) + 1;
    }
    const ingressSince = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
    const ingressRows = state.storage.sql.exec<SqlRow>(
      `SELECT http_status, SUM(hit_count) AS hits, MAX(last_received_at) AS latest
       FROM launcher_log_ingress_counter WHERE day_vn >= ?
       GROUP BY http_status ORDER BY http_status`, ingressSince,
    ).toArray();
    const ingressMonitor = state.storage.sql.exec<SqlRow>(
      "SELECT started_at FROM launcher_log_ingress_monitor WHERE id = 1",
    ).toArray()[0];
    const ingressCodes: Record<string, number> = {};
    let ingressTotal = 0;
    let ingressLatest: string | null = null;
    for (const row of ingressRows) {
      const status = Number(row.http_status);
      const count = Number(row.hits || 0);
      ingressCodes[String(status)] = count;
      ingressTotal += count;
      const latest = String(row.latest || "");
      if (latest && (!ingressLatest || latest > ingressLatest)) ingressLatest = latest;
    }
    return response({
      ingress_monitor_started_at: ingressMonitor?.started_at || null,
      ingress_http_attempts: ingressTotal,
      ingress_http_statuses: ingressCodes,
      ingress_last_at: ingressLatest,
      window_days: 7,
      authority: "INVENTORY_CORE_BUFFER",
      received: Number(totals.received || 0),
      drive_synced: Number(totals.synced || 0),
      pending_drive: Number(totals.pending || 0),
      pending_with_error: Number(totals.failed || 0),
      first_received_at: totals.first_received_at || null,
      last_received_at: totals.last_received_at || null,
      recent_failure_sample_count: failedRows.length,
      recent_failure_classes: errorCounts,
      checked_at: new Date().toISOString(),
    });
  }

  // Minimal receipt lookup for the PDA client. Never return log contents,
  // Drive IDs or employee/device details to an unauthenticated caller.
  // A receipt is only valid for the registered DeviceKey that uploaded it.
  if (request.method === "GET" && url.pathname === "/runtime-logs/launcher-archive-status") {
    const bundleId = String(url.searchParams.get("bundle_id") || "").trim().toLowerCase();
    const deviceKey = String(url.searchParams.get("device_key") || "").trim().toLowerCase();
    const contentSha256 = String(url.searchParams.get("content_sha256") || "").trim().toLowerCase();
    if (!LAUNCHER_BUNDLE_ID_RE.test(bundleId) || !/^[a-f0-9]{64}$/.test(deviceKey)
        || (contentSha256 && !/^[a-f0-9]{64}$/.test(contentSha256))) {
      return response({ error: "INVALID_LAUNCHER_ARCHIVE_RECEIPT" }, 400);
    }
    const row = state.storage.sql.exec<SqlRow>(
      "SELECT log_id, content_text, r2_client_content_sha256, r2_client_hash_verified, r2_verified_content_sha256, r2_object_key, r2_sha256, r2_archived_at, r2_state FROM runtime_log_buffer WHERE bundle_id = ? LIMIT 1",
      bundleId,
    ).toArray()[0];
    if (!row) return response({ status: "NOT_FOUND", archived: false, content_verified: false, client_hash_supplied: Boolean(contentSha256), stored_hash_present: false, content_hash_state: "NOT_FOUND", r2_evidence: "NOT_FOUND" }, 404);
    let storedHash = "";
    try {
      const log = JSON.parse(String(row.content_text || "")) as Record<string, unknown>;
      const device = log.device && typeof log.device === "object"
        ? log.device as Record<string, unknown> : {};
      if (String(log.actor && typeof log.actor === "object"
          ? (log.actor as Record<string, unknown>).user_id : "") !== "launcher-system"
          || String(device.device_key || "").toLowerCase() !== deviceKey) {
        return response({ status: "NOT_FOUND", archived: false, content_verified: false, client_hash_supplied: Boolean(contentSha256), stored_hash_present: false, content_hash_state: "NOT_FOUND", r2_evidence: "NOT_FOUND" }, 404);
      }
      const payload = log.payload && typeof log.payload === "object"
        ? log.payload as Record<string, unknown> : {};
      storedHash = String(row.r2_client_content_sha256 || payload.content_sha256 || "").trim().toLowerCase();
    } catch {
      return response({ status: "NOT_FOUND", archived: false, content_verified: false, client_hash_supplied: Boolean(contentSha256), stored_hash_present: false, content_hash_state: "NOT_FOUND", r2_evidence: "NOT_FOUND" }, 404);
    }
    const archived = String(row.r2_state || "") === "ARCHIVE_SYNCED" && Boolean(
      String(row.r2_object_key || "").trim() && /^[a-f0-9]{64}$/.test(String(row.r2_sha256 || ""))
        && String(row.r2_archived_at || "").trim(),
    );
    const clientHashSupplied = Boolean(contentSha256);
    const storedHashPresent = Boolean(storedHash);
    const storedVerified = Number(row.r2_client_hash_verified || 0) === 1;
    const verifiedAlias = String(row.r2_verified_content_sha256 || "").trim().toLowerCase();
    const hashMatches = contentSha256 !== "" && (storedHash === contentSha256
      || (storedVerified && verifiedAlias !== "" && verifiedAlias === contentSha256));
    const r2Evidence = archived ? "ARCHIVE_SYNCED" : "PENDING";
    if (clientHashSupplied && storedHashPresent && !hashMatches) {
      return response({
        status: "CONFLICT",
        archived: false,
        content_verified: false,
        client_hash_supplied: true,
        stored_hash_present: true,
        content_hash_state: "MISMATCH",
        r2_evidence: r2Evidence,
        error: "LAUNCHER_LOG_CONTENT_MISMATCH",
      }, 409);
    }
    // content_verified means the server itself verified the v2 client payload
    // hash. A legacy v1 hash is only a client declaration and must never be
    // reported as verified merely because it equals the stored declaration.
    const verificationHash = storedVerified ? (verifiedAlias || storedHash) : "";
    const contentVerified = contentSha256 !== "" && verificationHash !== ""
      && contentSha256 === verificationHash;
    const contentHashState = !storedHashPresent
      ? "MISSING_STORED_HASH"
      : !clientHashSupplied
        ? "UNCHECKED_CLIENT_HASH"
        : contentVerified
          ? "MATCHED"
          : hashMatches
            ? "UNCHECKED_CLIENT_HASH"
          : "MISMATCH";
    const rawStoredAt = String(row.r2_archived_at || "").trim();
    const storedAt = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(rawStoredAt)
      ? `${rawStoredAt.replace(" ", "T")}Z`
      : Number.isFinite(Date.parse(rawStoredAt)) ? new Date(rawStoredAt).toISOString() : "";
    if (archived && contentVerified && storedAt) {
      return response({
        receipt_version: 2, status: "ARCHIVE_SYNCED", durable: true, archived: true, content_verified: true,
        bundle_id: bundleId, content_sha256: contentSha256, receipt_id: String(row.log_id),
        stored_at: storedAt, r2_evidence: "ARCHIVE_SYNCED",
      });
    }
    return response({
      status: "BUFFERED",
      archived,
      content_verified: contentVerified,
      client_hash_supplied: clientHashSupplied,
      stored_hash_present: storedHashPresent,
      content_hash_state: contentHashState,
      r2_evidence: r2Evidence,
    });
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/pending-drive") {
    return response(readPendingRuntimeLogArchives(state, Number(url.searchParams.get("limit") || 20)));
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/list") {
    prune(state);
    const source = sourceOf(url.searchParams.get("source"));
    if (!source) return response({ error: "INVALID_RUNTIME_LOG_SOURCE" }, 400);
    const daysRaw = Number(url.searchParams.get("days") || 30);
    const days = [30, 60, 90].includes(daysRaw) ? daysRaw : 30;
    const limitRaw = Number(url.searchParams.get("limit") || 50);
    const limit = Math.max(1, Math.min(500, Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 50));
    const token = String(url.searchParams.get("page_token") || "").trim();
    let offset = 0;
    if (token) {
      const match = /^local:(\d{1,8})$/.exec(token);
      if (!match) return response({ error: "INVALID_LOG_PAGE_TOKEN" }, 400);
      offset = Math.max(0, Math.min(10_000_000, Number(match[1])));
    }
    const fromValue = String(url.searchParams.get("from") || "");
    const toValue = String(url.searchParams.get("to") || "");
    const parsedFrom = Date.parse(fromValue), parsedTo = Date.parse(toValue);
    if ((fromValue || toValue) &&
        (!fromValue || !toValue || !Number.isFinite(parsedFrom) || !Number.isFinite(parsedTo) ||
          parsedTo <= parsedFrom || parsedTo - parsedFrom > 366 * 86_400_000)) {
      return response({ error: "INVALID_RUNTIME_LOG_DATE_RANGE" }, 400);
    }
    const from = fromValue ? new Date(parsedFrom).toISOString() : new Date(Date.now() - days * 86_400_000).toISOString();
    const to = toValue ? new Date(parsedTo).toISOString() : new Date(Date.now() + 86_400_000).toISOString();
    const rows = state.storage.sql.exec<SqlRow>(
      `SELECT log_id, filename, source, severity, generated_at, received_at,
              size_bytes, drive_file_id, drive_synced_at, r2_object_key, r2_sha256, r2_archived_at, r2_state
         FROM runtime_log_buffer
        WHERE source = ? AND received_at >= ? AND received_at < ?
        ORDER BY received_at DESC, log_id DESC
        LIMIT ? OFFSET ?`,
      source, from, to, limit + 1, offset,
    ).toArray();
    const hasMore = rows.length > limit;
    const visible = rows.slice(0, limit);
    return response({
      source,
      days,
      items: visible.map((row) => ({
        id: row.log_id,
        name: row.filename,
        created_at: row.received_at,
        modified_at: row.r2_archived_at || row.drive_synced_at || row.received_at,
        size: Number(row.size_bytes || 0),
        severity: row.severity,
        source: row.source,
        archive_status: row.r2_archived_at ? "ARCHIVE_SYNCED" : row.drive_file_id ? "DRIVE_SYNCED" : "LOCAL_BUFFER",
      })),
      count: visible.length,
      next_page_token: hasMore ? `local:${offset + limit}` : null,
      authority: "INVENTORY_CORE_BUFFER",
    });
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/file") {
    const logId = String(url.searchParams.get("log_id") || "").trim();
    if (!LOCAL_ID_RE.test(logId)) return response({ error: "INVALID_RUNTIME_LOG_ID" }, 400);
    const row = state.storage.sql.exec<SqlRow>(
      `SELECT log_id, filename, source, severity, generated_at, received_at,
              size_bytes, content_text, drive_file_id, drive_synced_at, r2_object_key, r2_sha256, r2_archived_at, r2_state
         FROM runtime_log_buffer WHERE log_id = ? LIMIT 1`,
      logId,
    ).toArray()[0];
    if (!row) return response({ error: "RUNTIME_LOG_NOT_FOUND" }, 404);
    let content: unknown;
    try {
      content = JSON.parse(String(row.content_text || ""));
    } catch {
      content = { raw: String(row.content_text || "").slice(0, MAX_CONTENT_CHARS) };
    }
    return response({
      file: {
        id: row.log_id,
        name: row.filename,
        created_at: row.received_at,
        size: Number(row.size_bytes || 0),
      },
      content,
      archive_status: row.r2_archived_at ? "ARCHIVE_SYNCED" : row.drive_file_id ? "DRIVE_SYNCED" : "LOCAL_BUFFER",
      r2: row.r2_archived_at ? { object_key: row.r2_object_key, sha256: row.r2_sha256, stored_at: row.r2_archived_at, state: row.r2_state } : null,
    });
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/mark-drive") {
    let body: { log_id?: unknown; drive_file_id?: unknown; error?: unknown } = {};
    try {
      body = await request.json() as typeof body;
    } catch {
      return response({ error: "INVALID_JSON" }, 400);
    }
    const logId = String(body.log_id || "").trim();
    if (!LOCAL_ID_RE.test(logId)) return response({ error: "INVALID_RUNTIME_LOG_ID" }, 400);
    const driveFileId = String(body.drive_file_id || "").trim().slice(0, 220);
    const error = String(body.error || "").trim().slice(0, 300);
    let affected: Array<{ log_id: string }> = [];
    if (driveFileId) {
      affected = state.storage.sql.exec<{ log_id: string }>(
        `UPDATE runtime_log_buffer
            SET drive_file_id = ?, drive_synced_at = CURRENT_TIMESTAMP,
                last_drive_error = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE log_id = ? RETURNING log_id`,
        driveFileId,
        logId,
      ).toArray();
    } else {
      affected = state.storage.sql.exec<{ log_id: string }>(
        `UPDATE runtime_log_buffer
            SET last_drive_error = ?, updated_at = CURRENT_TIMESTAMP
          WHERE log_id = ? RETURNING log_id`,
        error || "drive_sync_failed",
        logId,
      ).toArray();
    }
    return response({ status: "marked", committed: affected.length === 1 }, affected.length === 1 ? 200 : 404);
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/root-r2/capability") {
    const body = await request.json().catch(() => ({})) as { capability_id?: unknown; token_sha256?: unknown; actor_id?: unknown; expires_at?: unknown };
    const capabilityId = String(body.capability_id || "").trim();
    const tokenHash = String(body.token_sha256 || "").trim().toLowerCase();
    const actorId = String(body.actor_id || "").trim();
    const expiresMs = Date.parse(String(body.expires_at || ""));
    if (!/^[A-Za-z0-9-]{8,128}$/.test(capabilityId) || !/^[a-f0-9]{64}$/.test(tokenHash) || !actorId || actorId.length > 128 || !Number.isFinite(expiresMs) || expiresMs <= Date.now() || expiresMs > Date.now() + 15 * 60_000) return response({ error: "INVALID_R2_CAPABILITY" }, 400);
    state.storage.sql.exec("INSERT INTO r2_log_read_capability(capability_id,token_sha256,actor_id,expires_at) VALUES(?,?,?,?)", capabilityId, tokenHash, actorId, new Date(expiresMs).toISOString());
    return response({ capability_id: capabilityId, expires_at: new Date(expiresMs).toISOString() }, 201);
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/root-r2/validate") {
    const body = await request.json().catch(() => ({})) as { token_sha256?: unknown };
    const tokenHash = String(body.token_sha256 || "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return response({ error: "R2_CAPABILITY_FORBIDDEN" }, 403);
    const row = state.storage.sql.exec<SqlRow>("SELECT capability_id,actor_id,expires_at FROM r2_log_read_capability WHERE token_sha256=? AND revoked_at IS NULL AND expires_at > ? LIMIT 1", tokenHash, new Date().toISOString()).toArray()[0];
    if (!row) return response({ error: "R2_CAPABILITY_FORBIDDEN" }, 403);
    return response({ capability_id: row.capability_id, actor_id: row.actor_id, expires_at: row.expires_at });
  }

  if (request.method === "POST" && /^\/runtime-logs\/root-r2\/capability\/[A-Za-z0-9-]{8,128}\/revoke$/.test(url.pathname)) {
    const capabilityId = url.pathname.split("/")[4]; const body = await request.json().catch(() => ({})) as { actor_id?: unknown; reason?: unknown }; const actorId = String(body.actor_id || ""); const reason = String(body.reason || "").trim();
    if (!actorId || !reason || reason.length > 240) return response({ error: "INVALID_R2_REVOKE" }, 400);
    const changed = state.storage.sql.exec<SqlRow>("UPDATE r2_log_read_capability SET revoked_at=CURRENT_TIMESTAMP,revoke_reason=? WHERE capability_id=? AND actor_id=? AND revoked_at IS NULL RETURNING capability_id", reason, capabilityId, actorId).toArray();
    return response({ revoked: changed.length === 1 }, changed.length === 1 ? 200 : 404);
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/root-r2/ai-grant") {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const grant = aiGrantInput(body);
    if (!grant) return response({ error: "INVALID_AI_GRANT" }, 400);
    const duplicate = state.storage.sql.exec<SqlRow>("SELECT grant_id FROM r2_log_ai_grant WHERE token_sha256=? OR grant_id=? LIMIT 1", grant.tokenHash, grant.grantId).toArray()[0];
    if (duplicate) return response({ error: "AI_GRANT_CONFLICT" }, 409);
    state.storage.transactionSync(() => {
      state.storage.sql.exec(
        "INSERT INTO r2_log_ai_grant(grant_id,label,token_sha256,actor_id,grant_mode,sources_json,data_from,data_to,max_records,max_downloads,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        grant.grantId, grant.label, grant.tokenHash, grant.actorId, grant.grantMode, JSON.stringify(grant.sources), grant.dataFrom, grant.dataTo, grant.maxRecords, grant.maxDownloads, grant.expiresAt,
      );
      auditAiGrant(state, grant.actorId, "AI_GRANT_CREATE", grant.grantId, {
        label: grant.label, grant_mode: grant.grantMode, sources: grant.sources, data_from: grant.dataFrom, data_to: grant.dataTo,
        max_records: grant.maxRecords, max_downloads: grant.maxDownloads, expires_at: grant.expiresAt,
      });
    });
    const created = state.storage.sql.exec<SqlRow>("SELECT * FROM r2_log_ai_grant WHERE grant_id=? LIMIT 1", grant.grantId).toArray()[0];
    return response(aiGrantPublic(aiGrantScope(created)), 201);
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/root-r2/ai-grants") {
    const rows = state.storage.sql.exec<SqlRow>("SELECT * FROM r2_log_ai_grant ORDER BY created_at DESC LIMIT 200").toArray();
    return response({ grants: rows.map((row) => aiGrantPublic(aiGrantScope(row))) });
  }

  if (request.method === "POST" && /^\/runtime-logs\/root-r2\/ai-grant\/[A-Za-z0-9-]{8,128}\/(revoke|rotate)$/.test(url.pathname)) {
    const parts = url.pathname.split("/"); const grantId = parts[4]; const action = parts[5];
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const actorId = String(body.actor_id || "").trim();
    if (!actorId || actorId.length > 128) return response({ error: "INVALID_AI_GRANT_REQUEST" }, 403);
    if (action === "revoke") {
      const reason = String(body.reason || "").trim();
      if (!reason || reason.length > 240) return response({ error: "INVALID_AI_GRANT_REVOKE" }, 400);
      let revoked = false;
      state.storage.transactionSync(() => {
        const changed = state.storage.sql.exec<SqlRow>("UPDATE r2_log_ai_grant SET revoked_at=CURRENT_TIMESTAMP,revoke_reason=? WHERE grant_id=? AND revoked_at IS NULL RETURNING grant_id", reason, grantId).toArray();
        // An already-created export must stop working the moment its grant is revoked.
        state.storage.sql.exec("UPDATE r2_log_read_export SET revoked_at=CURRENT_TIMESTAMP,revoke_reason=? WHERE capability_id=? AND revoked_at IS NULL", reason, grantId);
        revoked = changed.length === 1;
        if (revoked) auditAiGrant(state, actorId, "AI_GRANT_REVOKE", grantId, { reason });
      });
      return response({ revoked, grant_id: grantId }, revoked ? 200 : 404);
    }
    const tokenHash = String(body.token_sha256 || "").trim().toLowerCase();
    const expiresMs = parseStrictTimestampMs(body.expires_at);
    if (!/^[a-f0-9]{64}$/.test(tokenHash) || expiresMs === null || expiresMs <= Date.now() || expiresMs > Date.now() + AI_GRANT_MAX_TTL_MS) return response({ error: "INVALID_AI_GRANT_ROTATE" }, 400);
    const holder = state.storage.sql.exec<SqlRow>("SELECT token_sha256 FROM r2_log_ai_grant WHERE token_sha256=? AND grant_id<>? LIMIT 1", tokenHash, grantId).toArray()[0];
    if (holder) return response({ error: "AI_GRANT_TOKEN_CONFLICT" }, 409);
    let rotated = false;
    state.storage.transactionSync(() => {
      const changed = state.storage.sql.exec<SqlRow>(
        "UPDATE r2_log_ai_grant SET token_sha256=?,expires_at=?,rotated_at=CURRENT_TIMESTAMP WHERE grant_id=? AND revoked_at IS NULL RETURNING grant_id",
        tokenHash, new Date(expiresMs).toISOString(), grantId,
      ).toArray();
      rotated = changed.length === 1;
      if (!rotated) return;
      // Rotating the key also kills exports issued under the previous key, while
      // preserving grant_mode, sources, data bounds and budgets unchanged.
      state.storage.sql.exec("UPDATE r2_log_read_export SET revoked_at=CURRENT_TIMESTAMP,revoke_reason=? WHERE capability_id=? AND revoked_at IS NULL", "AI_GRANT_ROTATED", grantId);
      auditAiGrant(state, actorId, "AI_GRANT_ROTATE", grantId, { expires_at: new Date(expiresMs).toISOString() });
    });
    if (!rotated) return response({ revoked: false, grant_id: grantId }, 404);
    const row = state.storage.sql.exec<SqlRow>("SELECT * FROM r2_log_ai_grant WHERE grant_id=? LIMIT 1", grantId).toArray()[0];
    return response(aiGrantPublic(aiGrantScope(row)));
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/root-r2/ai-bounds") {
    backfillRuntimeLogEffectiveTime(state);
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const tokenHash = String(body.token_sha256 || "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    const row = aiGrantRow(state, tokenHash);
    if (!row) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    const scope = aiGrantScope(row);
    const full = scope.grantMode === AI_GRANT_FULL_HISTORY_MODE;
    const requestedSource = String(body.source || "").trim().toUpperCase();
    if (requestedSource && !scope.sources.includes(requestedSource)) {
      return response({ error: "AI_GRANT_SOURCE_FORBIDDEN", sources: scope.sources }, 403);
    }
    const sourceScope = requestedSource ? rootR2SourceScope(requestedSource) : rootR2SourcesListScope(scope.sources);
    if (!sourceScope) return response({ error: "INVALID_R2_QUERY" }, 400);
    const severity = String(body.severity || "").trim().toUpperCase();
    if (severity && !VALID_SEVERITY.has(severity)) return response({ error: "INVALID_AI_READ_QUERY" }, 400);
    const deviceAliasRaw = String(body.device_alias || "").trim();
    const deviceAlias = deviceAliasRaw.toUpperCase() === "UNKNOWN" ? "UNKNOWN" : deviceAliasRaw.toLowerCase();
    if (deviceAlias && !/^[A-Za-z0-9._:+-]{1,160}$/.test(deviceAlias)) return response({ error: "INVALID_AI_READ_QUERY" }, 400);
    const appVersion = String(body.app_version || "").trim();
    const shiftCode = String(body.shift_code || "").trim().toUpperCase();
    if ((appVersion && !RUNTIME_LOG_VERSION_RE.test(appVersion)) || (shiftCode && !RUNTIME_LOG_SHIFT_RE.test(shiftCode))) return response({ error: "INVALID_AI_READ_QUERY" }, 400);
    const asOfRaw = String(body.as_of ?? "").trim();
    let asOf = "";
    if (asOfRaw) {
      const asOfMs = parseStrictTimestampMs(asOfRaw);
      if (asOfMs === null) return response({ error: "INVALID_AI_READ_QUERY" }, 400);
      asOf = new Date(asOfMs).toISOString();
    }
    const asOfSql = rootR2AsOfSql(asOf);
    let legacyWindowSql = "";
    let legacyWindowArgs: string[] = [];
    if (!full) {
      if (!scope.dataFrom || !scope.dataTo) return response({ error: "AI_GRANT_WINDOW_FORBIDDEN" }, 403);
      legacyWindowSql = " AND effective_at >= ? AND effective_at < ? AND received_at >= ? AND received_at < ?";
      legacyWindowArgs = [scope.dataFrom, scope.dataTo, scope.dataFrom, scope.dataTo];
    }
    const bounds = state.storage.sql.exec<SqlRow>(
      `SELECT MIN(CASE WHEN effective_at IS NOT NULL THEN effective_at END) AS earliest,
              MAX(CASE WHEN effective_at IS NOT NULL THEN effective_at END) AS latest,
              MAX(received_at) AS max_received_at,
              SUM(CASE WHEN effective_time_source='INVALID_BOTH' THEN 1 ELSE 0 END) AS anomalous_time_count
         FROM runtime_log_buffer
        WHERE r2_state='ARCHIVE_SYNCED'${sourceScope.sql}${legacyWindowSql}${asOfSql.sql}
          AND (?='' OR severity=?) AND (?='' OR COALESCE(device_alias,'UNKNOWN')=?)
          AND (?='' OR COALESCE(app_version,'UNKNOWN')=?) AND (?='' OR COALESCE(shift_code,'UNKNOWN')=?)`,
      ...sourceScope.args, ...legacyWindowArgs, ...asOfSql.args,
      severity, severity, deviceAlias, deviceAlias, appVersion, appVersion, shiftCode, shiftCode,
    ).toArray()[0];
    const nowIso = new Date().toISOString();
    const maxRec = bounds?.max_received_at ? String(bounds.max_received_at) : "";
    const snapshotAt = asOf || (maxRec && maxRec > nowIso ? maxRec : nowIso);
    return response({
      grant_id: scope.grantId,
      label: scope.label,
      grant_mode: scope.grantMode,
      sources: scope.sources,
      earliest: bounds?.earliest || null,
      latest: bounds?.latest || null,
      snapshot_at: snapshotAt,
      anomalous_time_count: Number(bounds?.anomalous_time_count || 0),
    });
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/root-r2/ai-read") {
    backfillRuntimeLogEffectiveTime(state);
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const tokenHash = String(body.token_sha256 || "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    const row = aiGrantRow(state, tokenHash);
    if (!row) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    const scope = aiGrantScope(row);
    const full = scope.grantMode === AI_GRANT_FULL_HISTORY_MODE;
    const clamped = aiGrantReadQuery(scope, body, { version: RUNTIME_LOG_VERSION_RE, shift: RUNTIME_LOG_SHIFT_RE });
    if ("error" in clamped) return response({ error: clamped.error, grant_mode: scope.grantMode, data_from: scope.dataFrom, data_to: scope.dataTo, sources: scope.sources }, clamped.error.startsWith("AI_GRANT") ? 403 : 400);
    const query = clamped.query;
    // Scoped grants enforce cumulative budgets; full-history grants count usage
    // without a total record ceiling while keeping per-request page limits.
    if (!aiGrantCanReadRecords(scope, query.limit)) return response({ error: "AI_GRANT_BUDGET_EXHAUSTED", used_records: scope.recordCount, max_records: scope.maxRecords }, 403);
    const sourceScope = query.source ? rootR2SourceScope(query.source) : rootR2SourcesListScope(scope.sources);
    if (!sourceScope) return response({ error: "INVALID_R2_QUERY" }, 400);
    const aiCursor = query.cursor ? parseRootR2Cursor(query.cursor) : { offset: query.offset, after: null };
    if (!aiCursor) return response({ error: "INVALID_AI_READ_QUERY" }, 400);
    const aiKeyset = rootR2KeysetSql(aiCursor);
    const asOfSql = rootR2AsOfSql(query.asOf);
    let legacyReceivedSql = "";
    let legacyReceivedArgs: string[] = [];
    if (!full) {
      if (!scope.dataFrom || !scope.dataTo) return response({ error: "AI_GRANT_WINDOW_FORBIDDEN" }, 403);
      legacyReceivedSql = " AND received_at >= ? AND received_at < ?";
      legacyReceivedArgs = [scope.dataFrom, scope.dataTo];
    }
    const rows = state.storage.sql.exec<SqlRow>(
      `SELECT log_id,filename,source,severity,generated_at,received_at,effective_at,effective_time_source,size_bytes,r2_object_key,r2_sha256,r2_actor_id,device_alias,app_version,shift_code FROM runtime_log_buffer WHERE r2_state='ARCHIVE_SYNCED' AND effective_at >= ? AND effective_at < ?${legacyReceivedSql}${sourceScope.sql}${asOfSql.sql}${aiKeyset.sql} AND (?='' OR severity=?) AND (?='' OR COALESCE(device_alias,'UNKNOWN')=?) AND (?='' OR COALESCE(app_version,'UNKNOWN')=?) AND (?='' OR COALESCE(shift_code,'UNKNOWN')=?) ORDER BY effective_at DESC,log_id DESC LIMIT ? OFFSET ?`,
      query.from, query.to, ...legacyReceivedArgs, ...sourceScope.args, ...asOfSql.args, ...aiKeyset.args, query.severity, query.severity, query.deviceAlias, query.deviceAlias, query.appVersion, query.appVersion, query.shiftCode, query.shiftCode, query.limit + 1, aiCursor.offset,
    ).toArray();
    const visible = rows.slice(0, query.limit);
    const nowIso = new Date().toISOString();
    state.storage.sql.exec("UPDATE r2_log_ai_grant SET record_count=record_count+?,use_count=use_count+1,last_used_at=? WHERE grant_id=?", visible.length, nowIso, scope.grantId);
    const anomalousCount = countAnomalousTimeRows(state, sourceScope.sql, sourceScope.args, query, asOfSql.sql, asOfSql.args);
    return response({
      grant_id: scope.grantId, label: scope.label, grant_mode: scope.grantMode,
      unlimited_history: full, unlimited_records: full,
      data_from: scope.dataFrom, data_to: scope.dataTo,
      used_records: scope.recordCount + visible.length, max_records: scope.maxRecords,
      snapshot_at: query.asOf || nowIso,
      anomalous_time_count: anomalousCount,
      records: visible.map(rootR2FormatRecord),
      cursor: rows.length > query.limit ? rootR2NextCursor(visible[visible.length - 1]) : null,
    });
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/root-r2/ai-record") {
    backfillRuntimeLogEffectiveTime(state);
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const tokenHash = String(body.token_sha256 || "").trim().toLowerCase();
    const logId = String(body.record_id || "").trim();
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    if (!LOCAL_ID_RE.test(logId)) return response({ error: "INVALID_RUNTIME_LOG_ID" }, 400);
    const row = aiGrantRow(state, tokenHash);
    if (!row) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    const scope = aiGrantScope(row);
    const record = state.storage.sql.exec<SqlRow>("SELECT log_id,filename,source,severity,generated_at,received_at,effective_at,effective_time_source,size_bytes,r2_object_key,r2_sha256,r2_actor_id,device_alias,app_version,shift_code FROM runtime_log_buffer WHERE log_id=? AND r2_state='ARCHIVE_SYNCED' LIMIT 1", logId).toArray()[0];
    // An out-of-scope id is indistinguishable from a missing one, so a reader
    // cannot probe the archive by swapping ids.
    if (!record || !aiGrantRecordAllowed(scope, { ...record, source: rootR2RecordSource(record) })) return response({ error: "R2_LOG_NOT_FOUND" }, 404);
    if (!aiGrantCanReadRecords(scope, 1)) return response({ error: "AI_GRANT_BUDGET_EXHAUSTED", used_records: scope.recordCount, max_records: scope.maxRecords }, 403);
    state.storage.sql.exec("UPDATE r2_log_ai_grant SET record_count=record_count+1,use_count=use_count+1,last_used_at=? WHERE grant_id=?", new Date().toISOString(), scope.grantId);
    return response({ grant_id: scope.grantId, grant_mode: scope.grantMode, used_records: scope.recordCount + 1, max_records: scope.maxRecords, record: rootR2FormatRecord(record) });
  }


  if (request.method === "POST" && url.pathname === "/runtime-logs/root-r2/ai-export") {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const tokenHash = String(body.token_sha256 || "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    const row = aiGrantRow(state, tokenHash);
    if (!row) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    const scope = aiGrantScope(row);
    const full = scope.grantMode === AI_GRANT_FULL_HISTORY_MODE;
    const source = String(body.source || "").trim().toUpperCase();
    if (source ? !scope.sources.includes(source) : (!full || !scope.sources.length)) {
      return response({ error: "AI_GRANT_SOURCE_FORBIDDEN", sources: scope.sources }, 403);
    }
    if (!aiGrantCanDownload(scope)) return response({ error: "AI_GRANT_DOWNLOAD_QUOTA_EXHAUSTED", used_downloads: scope.downloadCount, max_downloads: scope.maxDownloads }, 403);
    const exportId = String(body.export_id || ""); const expiresMs = parseStrictTimestampMs(body.expires_at);
    const chunks = Array.isArray(body.chunks) ? body.chunks : [];
    const reqFromMs = parseStrictTimestampMs(body.from);
    const reqToMs = parseStrictTimestampMs(body.to);
    if (reqFromMs === null || reqToMs === null || reqToMs <= reqFromMs || reqToMs - reqFromMs > AI_GRANT_READ_WINDOW_MS) {
      return response({ error: "INVALID_R2_EXPORT" }, 400);
    }
    let fromMs = reqFromMs;
    let toMs = reqToMs;
    if (!full) {
      const gFrom = parseStrictTimestampMs(scope.dataFrom);
      const gTo = parseStrictTimestampMs(scope.dataTo);
      if (gFrom === null || gTo === null) return response({ error: "AI_GRANT_WINDOW_FORBIDDEN" }, 403);
      fromMs = Math.max(reqFromMs, gFrom);
      toMs = Math.min(reqToMs, gTo);
    }
    if (!/^[A-Za-z0-9-]{8,128}$/.test(exportId) || expiresMs === null || expiresMs <= Date.now() || toMs <= fromMs || chunks.length > 64) return response({ error: "INVALID_R2_EXPORT" }, 400);
    state.storage.transactionSync(() => {
      state.storage.sql.exec("INSERT INTO r2_log_read_export(export_id,capability_id,actor_id,manifest_json,expires_at) VALUES(?,?,?,?,?)", exportId, scope.grantId, scope.grantId, JSON.stringify(body.manifest || {}), new Date(expiresMs).toISOString());
      for (let index = 0; index < chunks.length; index += 1) state.storage.sql.exec("INSERT INTO r2_log_read_export_chunk(export_id,chunk_index,records_json) VALUES(?,?,?)", exportId, index, JSON.stringify(chunks[index]));
      state.storage.sql.exec("UPDATE r2_log_ai_grant SET download_count=download_count+1,use_count=use_count+1,last_used_at=? WHERE grant_id=?", new Date().toISOString(), scope.grantId);
    });
    return response({ grant_id: scope.grantId, grant_mode: scope.grantMode, export_id: exportId, chunks: chunks.length, used_downloads: scope.downloadCount + 1, max_downloads: scope.maxDownloads }, 201);
  }

  if (request.method === "GET" && /^\/runtime-logs\/root-r2\/ai-export\/[A-Za-z0-9-]{8,128}(?:\/chunk\/\d+)?$/.test(url.pathname)) {
    const parts = url.pathname.split("/"); const exportId = parts[4];
    const tokenHash = String(url.searchParams.get("token_sha256") || "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    const row = aiGrantRow(state, tokenHash);
    if (!row) return response({ error: "AI_GRANT_FORBIDDEN" }, 403);
    const scope = aiGrantScope(row);
    const exportRow = state.storage.sql.exec<SqlRow>("SELECT manifest_json FROM r2_log_read_export WHERE export_id=? AND capability_id=? AND actor_id=? AND revoked_at IS NULL AND expires_at > ? LIMIT 1", exportId, scope.grantId, scope.grantId, new Date().toISOString()).toArray()[0];
    if (!exportRow) return response({ error: "R2_EXPORT_FORBIDDEN" }, 403);
    if (parts.length === 5) return response({ export_id: exportId, manifest: JSON.parse(String(exportRow.manifest_json)) });
    const index = Number(parts[6]); if (!Number.isInteger(index) || index < 0) return response({ error: "INVALID_R2_EXPORT_CHUNK" }, 400);
    const chunk = state.storage.sql.exec<SqlRow>("SELECT records_json FROM r2_log_read_export_chunk WHERE export_id=? AND chunk_index=? LIMIT 1", exportId, index).toArray()[0];
    return chunk ? response({ export_id: exportId, chunk_index: index, records: JSON.parse(String(chunk.records_json)) }) : response({ error: "R2_EXPORT_CHUNK_NOT_FOUND" }, 404);
  }


  if (request.method === "POST" && url.pathname === "/runtime-logs/root-r2/audit") {
    const body = await request.json().catch(() => ({})) as { export_id?: unknown; capability_id?: unknown; actor_id?: unknown; action?: unknown; query_fingerprint?: unknown; record_count?: unknown; byte_count?: unknown };
    const action = String(body.action || ""); const capabilityId = String(body.capability_id || ""); const actorId = String(body.actor_id || ""); const exportId = String(body.export_id || ""); const records = Number(body.record_count || 0); const bytes = Number(body.byte_count || 0);
    if (!/^(LIST|READ|EXPORT|EXPORT_BLOCKED|REVOKE|GRANT|ROTATE)$/.test(action) || !/^[A-Za-z0-9-]{8,128}$/.test(capabilityId) || !actorId || !/^[A-Za-z0-9-]{8,128}$/.test(exportId) || !Number.isInteger(records) || records < 0 || records > ROOT_R2_MAX_RECORDS || !Number.isSafeInteger(bytes) || bytes < 0) return response({ error: "INVALID_R2_AUDIT" }, 400);
    state.storage.sql.exec("INSERT INTO r2_log_read_audit(audit_id,export_id,capability_id,actor_id,action,query_fingerprint,record_count,byte_count,created_at) VALUES(?,?,?,?,?,?,?,?,?)", crypto.randomUUID(), exportId, capabilityId, actorId, action, String(body.query_fingerprint || "").slice(0, 2048), records, bytes, new Date().toISOString());
    return response({ recorded: true }, 201);
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/root-r2/bounds") {
    backfillRuntimeLogEffectiveTime(state);
    const filters = rootR2Filters(url); const scope = filters ? rootR2SourceScope(filters.source) : null;
    if (!filters || !scope) return response({ error: "INVALID_R2_QUERY" }, 400);
    const asOfSql = rootR2AsOfSql(filters.asOf);
    const row = state.storage.sql.exec<SqlRow>(
      `SELECT MIN(CASE WHEN effective_at IS NOT NULL THEN effective_at END) AS earliest,
              MAX(CASE WHEN effective_at IS NOT NULL THEN effective_at END) AS latest,
              MAX(received_at) AS max_received_at,
              SUM(CASE WHEN effective_time_source='INVALID_BOTH' THEN 1 ELSE 0 END) AS anomalous_time_count
         FROM runtime_log_buffer
        WHERE r2_state='ARCHIVE_SYNCED'${scope.sql}${asOfSql.sql}
          AND (?='' OR severity=?) AND (?='' OR COALESCE(device_alias,'UNKNOWN')=?)
          AND (?='' OR COALESCE(app_version,'UNKNOWN')=?) AND (?='' OR COALESCE(shift_code,'UNKNOWN')=?)`,
      ...scope.args, ...asOfSql.args, filters.severity, filters.severity, filters.deviceAlias, filters.deviceAlias, filters.appVersion, filters.appVersion, filters.shiftCode, filters.shiftCode,
    ).toArray()[0];
    const nowIso = new Date().toISOString();
    const maxRec = row?.max_received_at ? String(row.max_received_at) : "";
    return response({
      earliest: row?.earliest || null,
      latest: row?.latest || null,
      snapshot_at: filters.asOf || (maxRec && maxRec > nowIso ? maxRec : nowIso),
      anomalous_time_count: Number(row?.anomalous_time_count || 0),
    });
  }

  if (request.method === "GET" && url.pathname === "/runtime-logs/root-r2/records") {
    backfillRuntimeLogEffectiveTime(state);
    const query = rootR2Query(url); if (!query) return response({ error: "INVALID_R2_QUERY" }, 400);
    const scope = rootR2SourceScope(query.source); if (!scope) return response({ error: "INVALID_R2_QUERY" }, 400);
    const keyset = rootR2KeysetSql(query.cursor);
    const asOfSql = rootR2AsOfSql(query.asOf);
    const rows = state.storage.sql.exec<SqlRow>(`SELECT log_id,filename,source,severity,generated_at,received_at,effective_at,effective_time_source,size_bytes,r2_object_key,r2_sha256,r2_actor_id,device_alias,app_version,shift_code FROM runtime_log_buffer WHERE r2_state='ARCHIVE_SYNCED' AND effective_at >= ? AND effective_at < ?${scope.sql}${asOfSql.sql}${keyset.sql} AND (?='' OR severity=?) AND (?='' OR COALESCE(device_alias,'UNKNOWN')=?) AND (?='' OR COALESCE(app_version,'UNKNOWN')=?) AND (?='' OR COALESCE(shift_code,'UNKNOWN')=?) ORDER BY effective_at DESC,log_id DESC LIMIT ? OFFSET ?`, query.from, query.to, ...scope.args, ...asOfSql.args, ...keyset.args, query.severity, query.severity, query.deviceAlias, query.deviceAlias, query.appVersion, query.appVersion, query.shiftCode, query.shiftCode, query.limit + 1, query.cursor.offset).toArray();
    const visible = rows.slice(0, query.limit);
    const anomalousCount = countAnomalousTimeRows(state, scope.sql, scope.args, query, asOfSql.sql, asOfSql.args);
    return response({
      records: visible.map(rootR2FormatRecord),
      cursor: rows.length > query.limit ? rootR2NextCursor(visible[visible.length - 1]) : null,
      snapshot_at: query.asOf || new Date().toISOString(),
      anomalous_time_count: anomalousCount,
    });
  }

  if (request.method === "GET" && /^\/runtime-logs\/root-r2\/records\/[a-z0-9_]+$/.test(url.pathname)) {
    backfillRuntimeLogEffectiveTime(state);
    const logId = url.pathname.split("/").pop() || ""; if (!LOCAL_ID_RE.test(logId)) return response({ error: "INVALID_RUNTIME_LOG_ID" }, 400);
    const row = state.storage.sql.exec<SqlRow>("SELECT log_id,filename,source,severity,generated_at,received_at,effective_at,effective_time_source,size_bytes,r2_object_key,r2_sha256,r2_actor_id,device_alias,app_version,shift_code FROM runtime_log_buffer WHERE log_id=? AND r2_state='ARCHIVE_SYNCED' LIMIT 1", logId).toArray()[0];
    return row ? response({ record: rootR2FormatRecord(row) }) : response({ error: "R2_LOG_NOT_FOUND" }, 404);
  }

  if (request.method === "POST" && url.pathname === "/runtime-logs/root-r2/export") {
    const body = await request.json().catch(() => ({})) as { export_id?: unknown; capability_id?: unknown; actor_id?: unknown; expires_at?: unknown; manifest?: unknown; chunks?: unknown };
    const exportId = String(body.export_id || ""); const capabilityId = String(body.capability_id || ""); const actorId = String(body.actor_id || ""); const expiresMs = Date.parse(String(body.expires_at || "")); const chunks = Array.isArray(body.chunks) ? body.chunks : [];
    if (!/^[A-Za-z0-9-]{8,128}$/.test(exportId) || !/^[A-Za-z0-9-]{8,128}$/.test(capabilityId) || !actorId || !Number.isFinite(expiresMs) || expiresMs <= Date.now() || chunks.length > 64) return response({ error: "INVALID_R2_EXPORT" }, 400);
    state.storage.transactionSync(() => { state.storage.sql.exec("INSERT INTO r2_log_read_export(export_id,capability_id,actor_id,manifest_json,expires_at) VALUES(?,?,?,?,?)", exportId, capabilityId, actorId, JSON.stringify(body.manifest || {}), new Date(expiresMs).toISOString()); for (let index = 0; index < chunks.length; index += 1) state.storage.sql.exec("INSERT INTO r2_log_read_export_chunk(export_id,chunk_index,records_json) VALUES(?,?,?)", exportId, index, JSON.stringify(chunks[index])); });
    return response({ export_id: exportId, chunks: chunks.length }, 201);
  }

  if (request.method === "POST" && /^\/runtime-logs\/root-r2\/export\/[A-Za-z0-9-]{8,128}\/revoke$/.test(url.pathname)) {
    const exportId = url.pathname.split("/")[4]; const body = await request.json().catch(() => ({})) as { actor_id?: unknown; reason?: unknown }; const actorId = String(body.actor_id || ""); const reason = String(body.reason || "").trim();
    if (!actorId || !reason || reason.length > 240) return response({ error: "INVALID_R2_REVOKE" }, 400);
    const changed = state.storage.sql.exec<SqlRow>("UPDATE r2_log_read_export SET revoked_at=CURRENT_TIMESTAMP,revoke_reason=? WHERE export_id=? AND actor_id=? AND revoked_at IS NULL RETURNING export_id", reason, exportId, actorId).toArray();
    return response({ revoked: changed.length === 1 }, changed.length === 1 ? 200 : 404);
  }

  if (request.method === "GET" && /^\/runtime-logs\/root-r2\/export\/[A-Za-z0-9-]{8,128}(?:\/chunk\/\d+)?$/.test(url.pathname)) {
    const parts = url.pathname.split("/"); const exportId = parts[4]; const capabilityId = String(url.searchParams.get("capability_id") || ""); const actorId = String(url.searchParams.get("actor_id") || "");
    const exportRow = state.storage.sql.exec<SqlRow>("SELECT manifest_json FROM r2_log_read_export WHERE export_id=? AND capability_id=? AND actor_id=? AND revoked_at IS NULL AND expires_at > ? LIMIT 1", exportId, capabilityId, actorId, new Date().toISOString()).toArray()[0];
    if (!exportRow) return response({ error: "R2_EXPORT_FORBIDDEN" }, 403);
    if (parts.length === 5) return response({ export_id: exportId, manifest: JSON.parse(String(exportRow.manifest_json)) });
    const index = Number(parts[6]); if (!Number.isInteger(index) || index < 0) return response({ error: "INVALID_R2_EXPORT_CHUNK" }, 400);
    const chunk = state.storage.sql.exec<SqlRow>("SELECT records_json FROM r2_log_read_export_chunk WHERE export_id=? AND chunk_index=? LIMIT 1", exportId, index).toArray()[0];
    return chunk ? response({ export_id: exportId, chunk_index: index, records: JSON.parse(String(chunk.records_json)) }) : response({ error: "R2_EXPORT_CHUNK_NOT_FOUND" }, 404);
  }

  return response({ error: "not_found" }, 404);
}
