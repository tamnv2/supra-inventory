import { handlePickfaceSkuCore } from "./d173-pickface-sku";
import { handleBusinessRequest, initializeBusinessSchema } from "./business-core";
import { d173PickerShiftLogoutAtMs, d173PickerShiftIsExpired } from "./d173-picker-shift";
import { initializeObppSchema, handleObppCoreRequest } from "./obpp1291-core";
import { handleSkuImportCoreRequest } from "./sku-import-core";
import { handleD167WebFullReplace } from "./d167-web-full-replace";
import { initializeD167SkuSyncSchema, initializeD173SkuBaseUnitsSchema, handleD167SkuCoreRequest } from "./d167-sku-sync-core";
import { handleD167AreaReportCoreRequest } from "./d167-area-report-core";
import { handleReadModelCoreRequest } from "./read-model-core";
import { d173LocalNamespace, handleD173WebSocketFrame } from "./d173-command-protocol";
import { scheduleD173ShortageFcm } from "./business-api";
import { handleNotificationCoreRequest } from "./notifications-core";
import { handleUserManagementCoreRequest } from "./user-management-core";
import { handleArchiveCoreRequest } from "./archive-core";
import { handleSystemMetricsCoreRequest } from "./system-metrics-core";
import { recordD167DoRequest, snapshotD167DoRequests } from "./d167-route-usage";
import { d166SqlUsageSnapshot } from "./d166-sql-usage";
import { flushD173PendingMetrics, initializeD173MetricsTable } from "./d173-persistent-usage";
import { handleSystemResetCoreRequest } from "./system-reset-core";
import { handleAuthRecoveryCoreRequest } from "./auth-recovery-core";
import { handleRuntimeLogCoreRequest, initializeRuntimeLogSchema } from "./runtime-logs-core";
import { handlePdaRegistryCoreRequest } from "./pda-registry-core";
import { handlePdaManagerRelay, handlePdaManagerSocketClose, handlePdaManagerSocketMessage, processDuePickerRevokes, resolveManagerLogin, type PickerRevokeRuntimeHooks } from "./pda-manager-relay";
import { publishPickerShiftCutoffRevocation } from "./firestore-projection";
import { handleLauncherPasswordCoreRequest } from "./launcher-password-core";
import { handlePrivilegedAuthCoreRequest } from "./privileged-auth-core";
import { handleOperationalV2CoreRequest, initializeOperationalV2Schema, operationalV2Readiness } from "./operational-v2-core";
import {
  processOperationalDeadlines,
  scheduleNextOperationalAlarm,
  type OperationalDeadlineEffect,
} from "./sla-automation";
import { sendFcmNotifications } from "./fcm";
import { mirrorAndroidOperatingSchedule, readAndroidAlertWindow } from "./alert-window-core";
import { readD167ShiftHistory } from "./d167-shift-history";
import { initializeMealSchema, getMealChoiceState, confirmMealChoice, editMealChoice, recalculateMealAdjustedDeadlines } from "./meal-break-core";
import { initializeD167OverdueSchema } from "./d167-overdue-core";
import { readOperatingScheduleProjectionExact } from "./firestore-projection";
import { readD173Snapshot, d173SnapshotParams, type D173SnapshotKind } from "./d173-snapshot-core";
import { handleD173BackgroundCoreRequest } from "./d173-background-core";
import { handleD173ConfirmIncidentCore } from "./d173-confirm-incident";

// D173-E128: restore the pre-E110 single HTTP business-request path.
// Realtime WebSocket push, E123 shift/session enforcement and SQL projections stay live.
// Existing socket attachments remain valid until reconnect; new tickets use HTTP-only.
const D173_E128_LEGACY_HTTP_OPERATIONS = true;
const SCHEMA_VERSION = 17;

interface CoreEnv {
  D173_PICKFACE_SKU_KEY_SHA256?: string;
  APP_ENV: string;
  PROJECT_KEY: string;
  FIREBASE_PROJECT_ID: string;
  GOOGLE_RUNTIME_SA_JSON?: string;
  R2_LOG_ARCHIVE?: R2Bucket;
  D173_COMMAND_TRANSPORT_DISABLED?: string;
}

type AppRole = "PICKER" | "REPORTER" | "ADMIN" | "PICKPACK_ADMIN" | "OBPP_COORDINATOR" | "ROOT";

interface InternalUser extends Record<string, SqlStorageValue> {
  user_id: string;
  firebase_uid: string | null;
  employee_code: string | null;
  display_name: string;
  contractor_name: string | null;
  shortage_reporting_enabled: number;
  shortage_reporting_revision: number;
  role: AppRole;
  base_role: AppRole;
  role_override: AppRole | null;
  status: "ACTIVE" | "DISABLED";
  password_salt: string | null;
  password_hash: string | null;
  password_changed_at: string | null;
  auth_email: string | null;
  firebase_password_ready: number;
  firebase_agent_ready: number;
  session_generation: number;
  session_started_at: string | null;
  web_session_generation: number;
  web_session_device_id: string | null;
  web_session_started_at: string | null;
  android_session_generation: number;
  android_session_device_id: string | null;
  android_session_started_at: string | null;
}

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

export class InventoryCore {
  private readonly state: DurableObjectState;
  private readonly env: CoreEnv;
  private nextAuditRetentionSweepAt = 0;
  private scheduleRecoveryInFlight: Promise<void> | null = null;
  private nextScheduleRecoveryAt = 0;
  private startupPhase = "constructor";

  constructor(state: DurableObjectState, env: CoreEnv) {
    this.state = state;
    this.env = env;
    this.state.blockConcurrencyWhile(async () => {
      try {
        this.initializeSchema();
      } catch (error) {
        // Static codes only; never log SQL, request bodies, auth or user data.
        const message = error instanceof Error ? error.message : "";
        const code = message.includes("SQLITE_NOMEM") ? "SQLITE_NOMEM" :
          message.includes("SQLITE_FULL") ? "SQLITE_FULL" :
          message.includes("SQLITE_CORRUPT") ? "SQLITE_CORRUPT" :
          message.includes("SQLITE_IOERR") ? "SQLITE_IOERR" : "OTHER";
        console.error(`inventorycore_bootstrap_failed phase=${this.startupPhase} code=${code}`);
        throw error;
      }
    });
  }

  private hasColumn(tableName: string, columnName: string): boolean {
    return this.state.storage.sql
      .exec<{ name: string }>(`PRAGMA table_info(${tableName})`)
      .toArray()
      .some((column) => column.name === columnName);
  }

  // D173-E097: skip expensive legacy DDL/backfill on a fully migrated SQLite
  // instance. A missing table, column, index, D172 migration or V2 readiness
  // always falls through to the original complete initializer.
  private isExistingSchemaReady(): boolean {
    const sql = this.state.storage.sql;
    try {
      const stamp = sql.exec<{ value: string }>(
        "SELECT value FROM schema_meta WHERE key='schema_version' LIMIT 1",
      ).toArray()[0];
      if (String(stamp?.value || "") !== String(SCHEMA_VERSION)) return false;

      const requiredObjects: Array<[string, string]> = [
        ["table", "users"], ["table", "contractor_catalog"], ["table", "sku_master"],
        ["table", "report_batches"], ["table", "report_tickets"],
        ["table", "idempotency_keys"], ["table", "realtime_events"],
        ["table", "result_acknowledgements"], ["table", "result_event_snapshots"],
        ["table", "notification_delivery_attempts"], ["table", "batch_summaries"],
        ["table", "obpp_sessions"], ["table", "obpp_records"],
        // D172-E059: E057 introduced a change journal. A pre-v10 DO must not
        // pass the E097 fast-path before initializeObppSchema creates it.
        ["table", "obpp_record_changes"],
        ["table", "obpp_locations"], ["table", "obpp_outbox"],
        ["table", "obpp_migrations"], ["table", "d167_sku_jobs"],
        ["table", "d167_sku_active"], ["table", "d167_sku_stage"], ["table", "runtime_log_buffer"],
        ["table", "launcher_log_folder"], ["table", "d173_usage_counters"],
        ["index", "idx_d167_pending_sku_day"],
        ["index", "idx_d167_open_picker_sku_day"],
        ["index", "obpp_pending_idx"],
        ["index", "obpp_records_page_idx"],
      ];
      const objects = new Set(sql.exec<{ type: string; name: string }>(
        "SELECT type,name FROM sqlite_master WHERE type IN ('table','index')",
      ).toArray().map((row) => `${row.type}:${row.name}`));
      if (requiredObjects.some(([type, name]) => !objects.has(`${type}:${name}`))) return false;

      const requiredColumns: Array<[string, string]> = [
        ["users", "web_session_generation"], ["users", "android_session_generation"],
        ["users", "shortage_reporting_enabled"], ["users", "last_login_at"],
        ["report_batches", "business_day_vn"], ["report_batches", "d167_first_overdue_at"],
        ["report_tickets", "business_day_vn"], ["report_tickets", "d167_auto_skip_minutes"],
        ["obpp_sessions", "token_hash"], ["obpp_sessions", "issued_at_ms"],
        ["obpp_records", "actor_name"], ["obpp_records", "note"],
        ["obpp_locations", "sheet_key"], ["obpp_locations", "actor_name"],
        ["d167_sku_jobs", "operator_id"], ["d167_sku_jobs", "grant_hash"],
        ["runtime_log_buffer", "bundle_id"], ["launcher_log_folder", "last_error"],
      ];
      if (requiredColumns.some(([table, column]) => !this.hasColumn(table, column))) return false;

      // These three historical D172 migrations must remain independently complete.
      const d172 = new Set(sql.exec<{ key: string }>(
        "SELECT key FROM obpp_migrations WHERE key IN ('ACTOR_DISPLAY_V1','HARD_DELETE_LEGACY_V1','LOCATION_SHEET_KEY_V1')",
      ).toArray().map((row) => row.key));
      if (d172.size !== 3) return false;
      return operationalV2Readiness(this.state).ready;
    } catch (error) {
      // Do not turn a real storage failure into another expensive migration attempt.
      if (error instanceof Error && /SQLITE_(?:NOMEM|CORRUPT|IOERR|FULL)/.test(error.message)) throw error;
      return false;
    }
  }

  private seedContractorCatalog(): void {
    const sql = this.state.storage.sql;
    // One-time migration: pre-existing Picker contractors become selectable without changing users.
    const contractorSeed = sql.exec<{ value: string }>(
      "SELECT value FROM schema_meta WHERE key='d173_contractor_catalog_seed_v1' LIMIT 1",
    ).toArray()[0];
    if (!contractorSeed) {
      this.state.storage.transactionSync(() => {
        sql.exec(`INSERT OR IGNORE INTO contractor_catalog (name)
          SELECT DISTINCT trim(contractor_name) FROM users
          WHERE role = 'PICKER' AND contractor_name IS NOT NULL AND trim(contractor_name) <> ''`);
        sql.exec(`INSERT OR IGNORE INTO schema_meta (key, value, updated_at)
          VALUES ('d173_contractor_catalog_seed_v1', '1', CURRENT_TIMESTAMP)`);
      });
    }
  }

  private initializeSchema(): void {
    const sql = this.state.storage.sql;
    // Additive, aggregate-only diagnostic table; failures cannot prevent InventoryCore startup.
    try { initializeD173MetricsTable(this.state); } catch { /* optional telemetry, business always wins */ }
    // D173-only additive table: do not rerun the entire D172/operational migration on existing SQLite.
    sql.exec(`CREATE TABLE IF NOT EXISTS contractor_catalog (
      name TEXT PRIMARY KEY COLLATE NOCASE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    // Seed existing Picker contractors before the fast-path return, without rerunning D172 DDL.
    const seedReady = sql.exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('schema_meta','users')",
    ).toArray().length === 2;
    if (seedReady) this.seedContractorCatalog();
    // Runtime-log schema evolves independently of the base schema version. Existing
    // InventoryCore instances must receive additive R2 capability/audit tables before
    // the E097 fast path returns; this initializer is idempotent and never drops rows.
    if (this.hasColumn("runtime_log_buffer", "log_id")) initializeRuntimeLogSchema(this.state);
    this.startupPhase = "schema_readiness";
    // E305: upgrade an existing D173 stage before the unchanged E097 fast-path.
    // A fresh database (or missing stage) continues through the complete initializer.
    if (this.hasColumn("d167_sku_stage", "sku")) {
      this.startupPhase = "d173_sku_base_units_additive";
      initializeD173SkuBaseUnitsSchema(this.state);
      this.startupPhase = "schema_readiness";
    }
    if (this.isExistingSchemaReady()) return;
    this.startupPhase = "base_schema_migration";
    sql.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS app_config (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_by TEXT
      );

      CREATE TABLE IF NOT EXISTS hr_source_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sheet_id TEXT NOT NULL,
        sheet_url TEXT NOT NULL,
        tab_name TEXT NOT NULL,
        mnv_header TEXT NOT NULL,
        full_name_header TEXT NOT NULL,
        contractor_header TEXT NOT NULL DEFAULT '',
        header_row INTEGER NOT NULL,
        data_row_count INTEGER NOT NULL DEFAULT 0,
        verified_at TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_by TEXT
      );

      CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        firebase_uid TEXT UNIQUE,
        employee_code TEXT,
        display_name TEXT NOT NULL,
        contractor_name TEXT,
        shortage_reporting_enabled INTEGER NOT NULL DEFAULT 0 CHECK (shortage_reporting_enabled IN (0,1)),
        shortage_reporting_revision INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL CHECK (role IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN','OBPP_COORDINATOR','ROOT')),
        role_override TEXT CHECK (role_override IS NULL OR role_override IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN')),
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_employee_code
        ON users(employee_code)
        WHERE employee_code IS NOT NULL AND employee_code <> '';
      CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, status);

      CREATE TABLE IF NOT EXISTS contractor_catalog (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sku_master (
        sku TEXT PRIMARY KEY,
        product_name TEXT NOT NULL,
        source_hash TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_sku_master_product_name ON sku_master(product_name);
      CREATE INDEX IF NOT EXISTS idx_sku_master_updated_at_sku ON sku_master(updated_at, sku);

      CREATE TABLE IF NOT EXISTS sku_catalog_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        item_count INTEGER NOT NULL DEFAULT 0,
        max_updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS report_batches (
        batch_id TEXT PRIMARY KEY,
        sku TEXT NOT NULL,
        product_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','HAS_STOCK','SKIP_ALLOWED','CLOSED')),
        first_report_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by_user_id TEXT,
        resolution TEXT CHECK (resolution IS NULL OR resolution IN ('HAS_STOCK','SKIP_ALLOWED')),
        correction_deadline_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_report_batches_priority ON report_batches(status, first_report_at);
      CREATE INDEX IF NOT EXISTS idx_report_batches_sku_status ON report_batches(sku, status);
      CREATE INDEX IF NOT EXISTS idx_report_batches_first_report_at_status ON report_batches(first_report_at, status);
      CREATE INDEX IF NOT EXISTS idx_report_batches_resolved_at_status ON report_batches(resolved_at, status);

      CREATE TABLE IF NOT EXISTS report_tickets (
        ticket_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        picker_user_id TEXT,
        picker_employee_code TEXT NOT NULL,
        sku TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','WITHDRAWN','RESOLVED')),
        reported_at TEXT NOT NULL,
        withdraw_deadline_at TEXT NOT NULL,
        withdrawn_at TEXT,
        resolved_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (batch_id) REFERENCES report_batches(batch_id)
      );
      CREATE INDEX IF NOT EXISTS idx_report_tickets_batch ON report_tickets(batch_id, status, reported_at);
      CREATE INDEX IF NOT EXISTS idx_report_tickets_reported_at_batch ON report_tickets(reported_at, batch_id, picker_employee_code);

      CREATE TABLE IF NOT EXISTS report_events (
        event_id TEXT PRIMARY KEY,
        batch_id TEXT,
        ticket_id TEXT,
        event_type TEXT NOT NULL,
        actor_user_id TEXT,
        actor_employee_code TEXT,
        payload_json TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (batch_id) REFERENCES report_batches(batch_id),
        FOREIGN KEY (ticket_id) REFERENCES report_tickets(ticket_id)
      );
      CREATE INDEX IF NOT EXISTS idx_report_events_batch_time ON report_events(batch_id, created_at);

      CREATE TABLE IF NOT EXISTS fcm_devices (
        device_id TEXT PRIMARY KEY,
        user_id TEXT,
        platform TEXT NOT NULL CHECK (platform IN ('ANDROID','WEB')),
        token TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        app_version TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_fcm_devices_user_enabled ON fcm_devices(user_id, enabled);

      CREATE TABLE IF NOT EXISTS presence_sessions (
        connection_id TEXT PRIMARY KEY,
        user_id TEXT,
        employee_code TEXT,
        role TEXT,
        client_type TEXT NOT NULL CHECK (client_type IN ('WEB','ANDROID')),
        connected_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_presence_last_seen ON presence_sessions(last_seen_at);

      CREATE TABLE IF NOT EXISTS archive_checkpoints (
        stream_name TEXT PRIMARY KEY,
        cursor_value TEXT,
        last_exported_at TEXT,
        last_success_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS archive_exports (
        batch_id TEXT PRIMARY KEY,
        archive_run_id TEXT NOT NULL,
        manifest_id TEXT NOT NULL,
        archived_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_archive_exports_archived_at ON archive_exports(archived_at);

      CREATE TABLE IF NOT EXISTS audit_log (
        audit_id TEXT PRIMARY KEY,
        actor_user_id TEXT,
        actor_employee_code TEXT,
        actor_role TEXT,
        actor_display_name TEXT,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_audit_log_time ON audit_log(created_at);
    `);

    this.startupPhase = "catalog_and_legacy_columns";
    const catalogMeta = sql.exec<{ id: number }>("SELECT id FROM sku_catalog_meta WHERE id = 1 LIMIT 1").toArray()[0];
    if (!catalogMeta) {
      sql.exec(
        `INSERT INTO sku_catalog_meta (id, item_count, max_updated_at)
         SELECT 1, COUNT(*), MAX(updated_at) FROM sku_master`,
      );
    }

    if (!this.hasColumn("users", "password_salt")) sql.exec("ALTER TABLE users ADD COLUMN password_salt TEXT");
    if (!this.hasColumn("users", "password_hash")) sql.exec("ALTER TABLE users ADD COLUMN password_hash TEXT");
    if (!this.hasColumn("users", "password_changed_at")) sql.exec("ALTER TABLE users ADD COLUMN password_changed_at TEXT");
    if (!this.hasColumn("users", "role_override")) sql.exec("ALTER TABLE users ADD COLUMN role_override TEXT");
    if (!this.hasColumn("users", "session_generation")) sql.exec("ALTER TABLE users ADD COLUMN session_generation INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("users", "session_started_at")) sql.exec("ALTER TABLE users ADD COLUMN session_started_at TEXT");
    if (!this.hasColumn("users", "auth_email")) sql.exec("ALTER TABLE users ADD COLUMN auth_email TEXT");
    if (!this.hasColumn("users", "firebase_password_ready")) sql.exec("ALTER TABLE users ADD COLUMN firebase_password_ready INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("users", "firebase_agent_ready")) sql.exec("ALTER TABLE users ADD COLUMN firebase_agent_ready INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("users", "web_session_generation")) sql.exec("ALTER TABLE users ADD COLUMN web_session_generation INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("users", "web_session_device_id")) sql.exec("ALTER TABLE users ADD COLUMN web_session_device_id TEXT");
    if (!this.hasColumn("users", "web_session_started_at")) sql.exec("ALTER TABLE users ADD COLUMN web_session_started_at TEXT");
    if (!this.hasColumn("users", "android_session_generation")) sql.exec("ALTER TABLE users ADD COLUMN android_session_generation INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("users", "android_session_device_id")) sql.exec("ALTER TABLE users ADD COLUMN android_session_device_id TEXT");
    if (!this.hasColumn("users", "android_session_started_at")) sql.exec("ALTER TABLE users ADD COLUMN android_session_started_at TEXT");
    if (!this.hasColumn("users", "last_login_at")) sql.exec("ALTER TABLE users ADD COLUMN last_login_at TEXT");
    if (!this.hasColumn("users", "last_login_channel")) sql.exec("ALTER TABLE users ADD COLUMN last_login_channel TEXT");
    if (!this.hasColumn("users", "contractor_name")) sql.exec("ALTER TABLE users ADD COLUMN contractor_name TEXT");
    if (!this.hasColumn("users", "shortage_reporting_enabled")) sql.exec("ALTER TABLE users ADD COLUMN shortage_reporting_enabled INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("users", "shortage_reporting_revision")) sql.exec("ALTER TABLE users ADD COLUMN shortage_reporting_revision INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("hr_source_config", "contractor_header")) sql.exec("ALTER TABLE hr_source_config ADD COLUMN contractor_header TEXT NOT NULL DEFAULT ''");
    if (!this.hasColumn("audit_log", "actor_role")) sql.exec("ALTER TABLE audit_log ADD COLUMN actor_role TEXT");
    if (!this.hasColumn("audit_log", "actor_display_name")) sql.exec("ALTER TABLE audit_log ADD COLUMN actor_display_name TEXT");

    // D161: D156 is a structural one-time migration. Keep its marker in schema_meta,
    // not mutable app_config, so RUNTIME_SETTINGS reset can never re-disable Picker reporting.
    const d156Structural = sql.exec<{ value: string }>(
      "SELECT value FROM schema_meta WHERE key = 'd156_reporting_default_off_applied' LIMIT 1",
    ).toArray()[0];
    if (!d156Structural) {
      const legacyMarker = sql.exec<{ value_json: string }>(
        "SELECT value_json FROM app_config WHERE key = 'd156_reporting_default_off_applied' LIMIT 1",
      ).toArray()[0];
      this.state.storage.transactionSync(() => {
        if (!legacyMarker) {
          sql.exec(
            "UPDATE users SET shortage_reporting_enabled = 0, shortage_reporting_revision = shortage_reporting_revision + 1, updated_at = CURRENT_TIMESTAMP WHERE role = 'PICKER'",
          );
        }
        sql.exec(
          `INSERT INTO schema_meta (key, value, updated_at)
           VALUES ('d156_reporting_default_off_applied', ?, CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          JSON.stringify({
            applied: true,
            policy: "EXISTING_AND_NEW_PICKERS_DEFAULT_DISABLED",
            migrated_from_legacy_marker: Boolean(legacyMarker),
          }),
        );
      });
    }

    // D143 extends ROOT acceptance-review role_override to PICKPACK_ADMIN.
    // Rebuild only the users table CHECK constraint; business rows/identities are preserved.
    const usersTableSql = String(
      sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users' LIMIT 1").toArray()[0]?.sql || "",
    );
    if (!usersTableSql.includes("role_override IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN')")) {
      this.state.storage.transactionSync(() => {
        sql.exec(`
          CREATE TABLE users_d119 (
            user_id TEXT PRIMARY KEY,
            firebase_uid TEXT UNIQUE,
            employee_code TEXT,
            display_name TEXT NOT NULL,
            contractor_name TEXT,
            shortage_reporting_enabled INTEGER NOT NULL DEFAULT 0 CHECK (shortage_reporting_enabled IN (0,1)),
            shortage_reporting_revision INTEGER NOT NULL DEFAULT 0,
            role TEXT NOT NULL CHECK (role IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN','OBPP_COORDINATOR','ROOT')),
            role_override TEXT CHECK (role_override IS NULL OR role_override IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN')),
            status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            password_salt TEXT,
            password_hash TEXT,
            password_changed_at TEXT,
            session_generation INTEGER NOT NULL DEFAULT 0,
            session_started_at TEXT,
            auth_email TEXT,
            firebase_password_ready INTEGER NOT NULL DEFAULT 0,
            firebase_agent_ready INTEGER NOT NULL DEFAULT 0,
            web_session_generation INTEGER NOT NULL DEFAULT 0,
            web_session_device_id TEXT,
            web_session_started_at TEXT,
            android_session_generation INTEGER NOT NULL DEFAULT 0,
            android_session_device_id TEXT,
            android_session_started_at TEXT
          );
          INSERT INTO users_d119 (
            user_id, firebase_uid, employee_code, display_name, contractor_name, shortage_reporting_enabled, shortage_reporting_revision, role, role_override, status,
            created_at, updated_at, password_salt, password_hash, password_changed_at,
            session_generation, session_started_at, auth_email, firebase_password_ready, firebase_agent_ready,
            web_session_generation, web_session_device_id, web_session_started_at,
            android_session_generation, android_session_device_id, android_session_started_at
          )
          SELECT
            user_id, firebase_uid, employee_code, display_name, contractor_name, shortage_reporting_enabled, shortage_reporting_revision, role, role_override, status,
            created_at, updated_at, password_salt, password_hash, password_changed_at,
            session_generation, session_started_at, auth_email, firebase_password_ready, firebase_agent_ready,
            web_session_generation, web_session_device_id, web_session_started_at,
            android_session_generation, android_session_device_id, android_session_started_at
          FROM users;
          DROP TABLE users;
          ALTER TABLE users_d119 RENAME TO users;
          CREATE UNIQUE INDEX idx_users_employee_code
            ON users(employee_code)
            WHERE employee_code IS NOT NULL AND employee_code <> '';
          CREATE INDEX idx_users_role_status ON users(role, status);
        `);
      });
    }

    // D172-E018: one-time constrained-role extension. Preserve every existing user
    // column/value, including session generations and last-login metadata.
    const obppUsersSql = String(
      sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='users' LIMIT 1").toArray()[0]?.sql || "",
    );
    if (!obppUsersSql.includes("'OBPP_COORDINATOR'")) {
      const expanded = obppUsersSql
        .replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["\`]?users["\`]?/i, "CREATE TABLE users_d172")
        .replace("role IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN','ROOT')",
          "role IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN','OBPP_COORDINATOR','ROOT')");
      if (!expanded.startsWith("CREATE TABLE users_d172") || !expanded.includes("'OBPP_COORDINATOR'")) {
        throw new Error("D172_ROLE_SCHEMA_MIGRATION_UNSAFE");
      }
      this.state.storage.transactionSync(() => {
        sql.exec(expanded);
        sql.exec("INSERT INTO users_d172 SELECT * FROM users");
        sql.exec("DROP TABLE users");
        sql.exec("ALTER TABLE users_d172 RENAME TO users");
        sql.exec("CREATE UNIQUE INDEX idx_users_employee_code ON users(employee_code) WHERE employee_code IS NOT NULL AND employee_code <> ''");
        sql.exec("CREATE INDEX idx_users_role_status ON users(role, status)");
      });
    }

    this.startupPhase = "module_schemas_including_d172";
    initializeBusinessSchema(this.state);
    initializeObppSchema(this.state);
    initializeD167SkuSyncSchema(this.state);
    if (!this.hasColumn("fcm_devices", "app_version"))
      sql.exec("ALTER TABLE fcm_devices ADD COLUMN app_version TEXT NOT NULL DEFAULT ''");
    if (!this.hasColumn("report_batches", "business_day_vn")) sql.exec("ALTER TABLE report_batches ADD COLUMN business_day_vn TEXT");
    if (!this.hasColumn("report_tickets", "business_day_vn")) sql.exec("ALTER TABLE report_tickets ADD COLUMN business_day_vn TEXT");
    sql.exec("UPDATE report_batches SET business_day_vn = date(first_report_at, '+7 hours') WHERE business_day_vn IS NULL");
    sql.exec("UPDATE report_tickets SET business_day_vn = date(reported_at, '+7 hours') WHERE business_day_vn IS NULL");
    sql.exec("DROP INDEX IF EXISTS idx_pending_batch_sku");
    sql.exec("DROP INDEX IF EXISTS idx_open_ticket_picker_sku");
    sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_d167_pending_sku_day ON report_batches(sku, business_day_vn) WHERE status = 'PENDING'");
    sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_d167_open_picker_sku_day ON report_tickets(picker_employee_code, sku, business_day_vn) WHERE status = 'OPEN'");
    sql.exec("CREATE INDEX IF NOT EXISTS idx_d167_pending_day ON report_batches(status, business_day_vn, first_report_at)");
    initializeMealSchema(this.state);
    if (!this.hasColumn("report_batches", "d167_auto_skip_minutes")) sql.exec("ALTER TABLE report_batches ADD COLUMN d167_auto_skip_minutes INTEGER");
    if (!this.hasColumn("report_tickets", "d167_auto_skip_minutes")) sql.exec("ALTER TABLE report_tickets ADD COLUMN d167_auto_skip_minutes INTEGER");
    this.startupPhase = "operational_v2_schema";
    initializeOperationalV2Schema(this.state);
    if (!this.hasColumn("report_batches", "d167_first_overdue_at")) sql.exec("ALTER TABLE report_batches ADD COLUMN d167_first_overdue_at TEXT");
    initializeD167OverdueSchema(this.state);
    initializeRuntimeLogSchema(this.state);

    this.startupPhase = "schema_finalization";
    this.seedContractorCatalog();
    sql.exec(
      `INSERT OR IGNORE INTO users (user_id, firebase_uid, employee_code, display_name, role, status)
       VALUES ('root', NULL, 'root', 'Root', 'ROOT', 'ACTIVE')`,
    );

    sql.exec(
      `INSERT INTO schema_meta (key, value, updated_at)
       VALUES ('schema_version', ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      String(SCHEMA_VERSION),
    );
  }

  private async notificationTokens(roles: string[], userIds: string[]): Promise<string[]> {
    const result = await handleNotificationCoreRequest(
      this.state,
      new Request("https://inventory-core.internal/notifications/targets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roles, user_ids: userIds }),
      }),
    );
    if (!result?.ok) return [];
    const payload = (await result.json()) as { tokens?: string[] };
    return Array.isArray(payload.tokens) ? payload.tokens : [];
  }

  private async recordNotificationDelivery(
    eventId: string | null,
    event: string,
    attempts: Array<{ token: string; status: string; error_code: string | null }>,
    invalidTokens: string[],
  ): Promise<void> {
    if (attempts.length) {
      await handleNotificationCoreRequest(
        this.state,
        new Request("https://inventory-core.internal/notifications/delivery-attempts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event_id: eventId, event, attempts }),
        }),
      );
    }
    if (invalidTokens.length) {
      await handleNotificationCoreRequest(
        this.state,
        new Request("https://inventory-core.internal/notifications/disable-tokens", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tokens: invalidTokens }),
        }),
      );
    }
  }

  private async sendDeadlineFcm(
    effect: OperationalDeadlineEffect,
    roles: string[],
    userIds: string[],
    title = effect.title,
    body = effect.body,
    eventName: string = effect.event,
    correlateResult = true,
  ): Promise<void> {
    if (!this.env.GOOGLE_RUNTIME_SA_JSON || !this.env.FIREBASE_PROJECT_ID) return;
    if (!readAndroidAlertWindow(this.state).is_open) return;
    const tokens = await this.notificationTokens(roles, userIds);
    if (!tokens.length) return;
    const eventRow = this.state.storage.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT seq, batch_version FROM realtime_events WHERE event_id = ? LIMIT 1",
      effect.event_id,
    ).toArray()[0];
    const delivery = await sendFcmNotifications(
      this.env.GOOGLE_RUNTIME_SA_JSON,
      this.env.FIREBASE_PROJECT_ID,
      tokens,
      {
        title,
        body,
        data: {
          event: eventName,
          batch_id: effect.batch_id,
          result_event_id: effect.result_event && correlateResult ? effect.event_id : "",
          event_seq: eventRow?.seq == null ? "" : String(eventRow.seq),
          batch_version: eventRow?.batch_version == null ? "" : String(eventRow.batch_version),
          sku: effect.sku,
          product_name: effect.product_name,
          resolution: effect.result_event ? "SKIP_ALLOWED" : "",
          source: "SYSTEM_DEADLINE",
        },
      },
    );
    await this.recordNotificationDelivery(
      effect.result_event && correlateResult ? effect.event_id : null,
      eventName,
      delivery.attempts.map((attempt) => ({
        token: attempt.token,
        status: attempt.status,
        error_code: attempt.error_code,
      })),
      delivery.invalidTokens,
    );
  }

  private async broadcastDeadlineEffect(effect: OperationalDeadlineEffect): Promise<void> {
    const tags = [
      ...effect.reporter_roles.map((role) => `role:${role}`),
      ...effect.picker_user_ids.map((userId) => `user:${userId}`),
    ];
    await handleReadModelCoreRequest(
      this.state,
      new Request("https://inventory-core.internal/realtime/broadcast", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          event: effect.event,
          event_id: effect.event_id,
          scopes: effect.scopes,
          tags,
          batch_id: effect.batch_id,
          include_batch_picker_users: false,
          metadata: {
            source: "SYSTEM_DEADLINE",
            ...(effect.queue_delta == null ? {} : { queue_delta: effect.queue_delta }),
            ...(effect.overdue_delta == null ? {} : { overdue_delta: effect.overdue_delta }),
            ...(effect.recent_counter == null ? {} : { recent_counter: effect.recent_counter }),
          },
        }),
      }),
    );
  }

  private reporterSummary(effect: OperationalDeadlineEffect, count: number): { title: string; body: string; event: string } {
    if (count <= 1) return { title: effect.title, body: effect.body, event: effect.event };
    if (effect.event === "d167_overdue_reminder_30" || effect.event === "d167_overdue_reminder_60") {
      return { title: "SUPRA Inventory · Cảnh báo quá hạn nghiêm trọng",
        body: `${count} SKU vẫn chưa được chốt; mở Quá hạn để xử lý.`, event: effect.event };
    }
    if (effect.event === "batch_day_end_auto_skip") {
      return { title: "SUPRA Inventory · Chốt tồn cuối ngày", body: `${count} SKU chưa được Inventory xử lý đã được hệ thống tự chốt Skip lúc 03:00.`,
        event: effect.event };
    }
    if (effect.event === "sla_warning") {
      return {
        title: "SUPRA Inventory · SKU sắp quá hạn",
        body: `${count} SKU vừa chuyển sang mức cảnh báo.`,
        event: "sla_warning_summary",
      };
    }
    if (effect.event === "sla_escalated") {
      return {
        title: "SUPRA Inventory · SKU quá hạn",
        body: `${count} SKU vừa chuyển sang quá hạn.`,
        event: "sla_escalated_summary",
      };
    }
    return {
      title: "SUPRA Inventory · Hệ thống cho phép bỏ qua",
      body: `${count} SKU vừa được hệ thống cho phép bỏ qua do quá thời gian phản hồi.`,
      event: "auto_skip_summary",
    };
  }

  async alarm(): Promise<void> {
    this.pruneAuditRetentionIfDue();
    recordD167DoRequest(this.state, "OTHER", "/__system_alarm");
    // Authoritative state transitions and the next alarm schedule must not depend
    // on downstream realtime/FCM availability. Delivery is best-effort after the
    // committed transition, matching the notification contract.
    const effects = processOperationalDeadlines(this.state);
    try {
      await processDuePickerRevokes(this.state, this.pickerRevokeHooks(), 10);
    } catch {
      // Picker revoke failure must never abort operational deadline delivery or alarm rescheduling.
    }
    await scheduleNextOperationalAlarm(this.state);

    for (const effect of effects) {
      try {
        await this.broadcastDeadlineEffect(effect);
      } catch {
        // Authoritative database state remains the source of truth; connected
        // clients recover through the normal cursor/reconcile path.
      }
    }

    // Critical Picker result and overdue notices preserve exact event identity.
    // Provider failure must not throw the alarm and cause platform retry storms.
    for (const effect of effects) {
      if (!effect.picker_user_ids.length) continue;
      try {
        await this.sendDeadlineFcm(effect, [], effect.picker_user_ids);
      } catch {
        // Best-effort background delivery; authoritative result remains queryable.
      }
    }

    // Reporter/Admin/Root background notifications are grouped per deadline level
    // to avoid alert storms when many SKU cross a threshold together.
    const grouped = new Map<string, OperationalDeadlineEffect[]>();
    for (const effect of effects) {
      const list = grouped.get(effect.event) || [];
      list.push(effect);
      grouped.set(effect.event, list);
    }
    for (const list of grouped.values()) {
      const firstEffect = list[0];
      if (!firstEffect?.reporter_roles.length) continue;
      const uniqueBatchCount = new Set(list.map((item) => item.batch_id)).size;
      const summary = this.reporterSummary(firstEffect, uniqueBatchCount);
      try {
        await this.sendDeadlineFcm(
          firstEffect,
          firstEffect.reporter_roles,
          [],
          summary.title,
          summary.body,
          summary.event,
          false,
        );
      } catch {
        // Background provider failure must not retry an already-committed alarm.
      }
    }
  }

  private pickerRevokeHooks(): PickerRevokeRuntimeHooks {
    const canPublishFence = Boolean(this.env.GOOGLE_RUNTIME_SA_JSON && this.env.FIREBASE_PROJECT_ID);
    return {
      publishFence: canPublishFence
        ? (input) => publishPickerShiftCutoffRevocation(this.env, {
          user_id: input.user_id,
          firebase_uid: input.firebase_uid,
          revoked_generation: input.revoked_generation,
          kicked_at_ms: input.kicked_at_ms,
        })
        : undefined,
      closeAndroidRealtime: async (userId, sessionGeneration) => {
        await handleReadModelCoreRequest(
          this.state,
          new Request("https://inventory-core.internal/realtime/close-user", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              user_id: userId,
              client_type: "ANDROID",
              reason: "session-kicked",
              session_generation: sessionGeneration,
            }),
          }),
          async () => {},
        );
      },
      scheduleAlarm: () => scheduleNextOperationalAlarm(this.state),
    };
  }

  private pruneAuditRetentionIfDue(): void {
    const now = Date.now();
    if (now < this.nextAuditRetentionSweepAt) return;
    this.nextAuditRetentionSweepAt = now + 6 * 60 * 60_000;
    const cutoff = new Date(now - 90 * 86_400_000).toISOString();
    this.state.storage.sql.exec("DELETE FROM audit_log WHERE created_at < ?", cutoff);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // PDA sockets never enter the unrelated D173 command transport. B2 keeps
    // hints notification-only, while device sockets may report battery state
    // and keepalive frames for hibernation flush/sweep.
    if(typeof ws.deserializeAttachment==="function"&&(ws.deserializeAttachment() as {pdam?:boolean}|null)?.pdam){try{await handlePdaManagerSocketMessage(this.state,ws,message);}catch{}return;}
    const execute = (request: Request) => this.handleRequest(request);
    await handleD173WebSocketFrame(this.state, ws, message, execute,
      (action, args, raw) => scheduleD173ShortageFcm(
        { ...this.env, INVENTORY_CORE: d173LocalNamespace(execute) },
        { waitUntil: promise => this.state.waitUntil(promise) }, action, args, raw,
      ), this.env.D173_COMMAND_TRANSPORT_DISABLED !== "1");
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    // D134: socket lifecycle is not Picker presence authority.
    // Login/logout/session generation and valid PickList activity are authoritative.
    // PDA device_disconnecting and battery flush are scoped to the relay socket.
    if(typeof ws.deserializeAttachment==="function"&&(ws.deserializeAttachment() as {pdam?:boolean}|null)?.pdam){try{await handlePdaManagerSocketClose(this.state,ws,code,reason,wasClean);}catch{}return;}
  }

  async webSocketError(_ws: WebSocket, _error: unknown): Promise<void> {
    // D134: transient realtime transport errors must not remove or rewrite Picker presence.
  }

  private getSchemaVersion(): number {
    const row = this.state.storage.sql
      .exec<{ value: string }>("SELECT value FROM schema_meta WHERE key = 'schema_version' LIMIT 1")
      .one();
    return Number(row?.value || 0);
  }

  private getUserByUsername(username: string): InternalUser | null {
    const rows = this.state.storage.sql.exec<InternalUser>(
      `SELECT user_id, firebase_uid, employee_code, display_name, contractor_name, shortage_reporting_enabled, shortage_reporting_revision,
              CASE
                WHEN role = 'ROOT' AND role_override IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN') THEN role_override
                ELSE role
              END AS role,
              role AS base_role,
              role_override,
              status,
              password_salt, password_hash, password_changed_at,
              auth_email, firebase_password_ready, firebase_agent_ready,
              session_generation, session_started_at,
              web_session_generation, web_session_device_id, web_session_started_at,
              android_session_generation, android_session_device_id, android_session_started_at
         FROM users
        WHERE lower(employee_code) = lower(?) OR lower(user_id) = lower(?)
        LIMIT 1`,
      username,
      username,
    ).toArray();
    return rows[0] ?? null;
  }

  private getUserByManagerLogin(username: string): InternalUser | null {
    return resolveManagerLogin<InternalUser>(this.state.storage.sql, username);
  }

  private getUserById(userId: string): InternalUser | null {
    const rows = this.state.storage.sql.exec<InternalUser>(
      `SELECT user_id, firebase_uid, employee_code, display_name, contractor_name, shortage_reporting_enabled, shortage_reporting_revision,
              CASE
                WHEN role = 'ROOT' AND role_override IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN') THEN role_override
                ELSE role
              END AS role,
              role AS base_role,
              role_override,
              status, password_salt, password_hash, password_changed_at,
              auth_email, firebase_password_ready, firebase_agent_ready,
              session_generation, session_started_at,
              web_session_generation, web_session_device_id, web_session_started_at,
              android_session_generation, android_session_device_id, android_session_started_at,
              created_at, updated_at
         FROM users
        WHERE user_id = ?
        LIMIT 1`,
      userId,
    ).toArray();
    return rows[0] ?? null;
  }

  private getUserByFirebaseUid(uid: string): InternalUser | null {
    const rows = this.state.storage.sql.exec<InternalUser>(
      `SELECT user_id, firebase_uid, employee_code, display_name, contractor_name, shortage_reporting_enabled, shortage_reporting_revision,
              CASE
                WHEN role = 'ROOT' AND role_override IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN') THEN role_override
                ELSE role
              END AS role,
              role AS base_role,
              role_override,
              status,
              password_salt, password_hash, password_changed_at,
              auth_email, firebase_password_ready, firebase_agent_ready,
              session_generation, session_started_at,
              web_session_generation, web_session_device_id, web_session_started_at,
              android_session_generation, android_session_device_id, android_session_started_at
         FROM users WHERE firebase_uid = ? LIMIT 1`,
      uid,
    ).toArray();
    return rows[0] ?? null;
  }

  private authorizeInteractiveIdentity(
    request: Request,
    roles: AppRole[],
  ): InternalUser | Response {
    const uid = String(request.headers.get("x-supra-auth-uid") || "").trim();
    const channel = String(request.headers.get("x-supra-session-channel") || "").trim().toUpperCase();
    const generation = Math.trunc(Number(request.headers.get("x-supra-session-generation") || 0));
    if (!uid) return response({ error: "INVALID_AUTH_TOKEN" }, 401);
    const user = this.getUserByFirebaseUid(uid);
    if (!user || user.status !== "ACTIVE") return response({ error: "USER_NOT_ACTIVE" }, 403);
    if (channel !== "WEB" && channel !== "ANDROID") {
      return response({ error: "SESSION_UPGRADE_REQUIRED" }, 401);
    }
    const expected = channel === "WEB"
      ? Number(user.web_session_generation || 0)
      : Number(user.android_session_generation || 0);
    if (!generation || generation !== expected) return response({ error: "SESSION_REPLACED" }, 401);
    if (channel === "ANDROID" && user.base_role === "PICKER" &&
        d173PickerShiftIsExpired(user.android_session_started_at, Date.now()))
      return response({ error: "PICKER_SHIFT_ENDED" }, 401);
    if (!roles.includes(user.role)) return response({ error: "FORBIDDEN" }, 403);
    return user;
  }


  // D171 E047: Worker verifies Firebase JWT; this DO verifies the live
  // session-generation, effective role and account status in the SAME invocation.
  private async d171ShortageMutation(request: Request, action: string): Promise<Response> {
    const picker = action === "create" || action === "withdraw";
    let user = this.authorizeInteractiveIdentity(request,
      picker ? ["PICKER"] : ["REPORTER", "ADMIN", "ROOT"]);
    if (user instanceof Response) {
      // Keep business auth errors inside the private {result, prepared} contract.
      return response({ result: await user.json() }, user.status);
    }
    if (picker && Number(user.shortage_reporting_enabled || 0) !== 1) {
      return response({ result: { error: "PICKER_SHORTAGE_REPORTING_DISABLED", message: "Chức năng Báo hàng đang tắt cho tài khoản này." } }, 403);
    }
    if (String(request.headers.get("x-supra-session-channel") || "").toUpperCase() === "ANDROID") {
      await this.reconcileOperatingScheduleExactIfClosed();
      if (readAndroidAlertWindow(this.state).is_open !== true) {
        return response({ result: {
          error: "ANDROID_WINDOW_CLOSED",
          message: "Ngoài cửa sổ kỹ thuật Replay 05:45–22:15 và chưa có lệnh tăng ca/bật sớm hiện hành.",
          server_now_ms: Date.now(),
        } }, 403);
      }
    }
    let body: Record<string, unknown> = {};
    try {
      const value: unknown = await request.json();
      if (value && typeof value === "object" && !Array.isArray(value)) body = value as Record<string, unknown>;
    } catch { /* Legacy parseObjectBody turns invalid JSON into an empty object. */ }
    // Schedule recovery and JSON parsing may yield. Re-read authority before
    // preparing the actor, then bind it again inside the SQL transaction.
    user = this.authorizeInteractiveIdentity(request, picker ? ["PICKER"] : ["REPORTER", "ADMIN", "ROOT"]);
    if (user instanceof Response) return response({ result: await user.json() }, user.status);
    if (picker && Number(user.shortage_reporting_enabled || 0) !== 1) {
      return response({ result: { error: "PICKER_SHORTAGE_REPORTING_DISABLED", message: "Chức năng Báo hàng đang tắt cho tài khoản này." } }, 403);
    }
    const businessPath = action === "create" ? "/business/reports/create"
      : action === "withdraw" ? "/business/reports/withdraw"
      : action === "resolve" ? "/business/reporter/resolve"
      : "/business/reporter/correct";
    const transaction = await handleBusinessRequest(this.state, new Request("https://inventory-core.internal" + businessPath, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, __d173_auth: {
        uid: String(request.headers.get("x-supra-auth-uid") || ""),
        channel: String(request.headers.get("x-supra-session-channel") || ""),
        generation: Number(request.headers.get("x-supra-session-generation") || 0),
        role: user.role, user_id: user.user_id,
      }, actor: {
        user_id: user.user_id, employee_code: user.employee_code, role: user.role, display_name: user.display_name,
      } }),
    }));
    if (!transaction) return response({ result: { error: "NOT_FOUND" } }, 404);
    const result = await transaction.json() as Record<string, unknown>;
    // Only the internal Worker receives this envelope; it MUST strip 'prepared'.
    if (!transaction.ok) return response({ result }, transaction.status);
    const eventId = String(result.event_id || "");
    const batchId = String(result.batch_id || (result.ticket as { batch_id?: string } | undefined)?.batch_id || body.batch_id || "");
    const details: Record<string, { event: string; scopes: string[] }> = {
      create: { event: "report_created", scopes: ["reporter_queue", "picker_reports"] },
      withdraw: { event: "report_withdrawn", scopes: ["reporter_queue", "reporter_overdue", "reporter_recent", "picker_reports"] },
      resolve: { event: "batch_resolved", scopes: ["reporter_queue", "reporter_overdue", "reporter_recent", "picker_reports"] },
      correct: { event: "batch_corrected", scopes: ["reporter_queue", "reporter_overdue", "reporter_recent", "picker_reports"] },
    };
    const event = details[action];
    const metadata: Record<string, unknown> = {};
    for (const name of ["queue_delta", "overdue_delta"]) {
      const n = Number(result[name]);
      if (Number.isInteger(n) && n >= -1 && n <= 1) metadata[name] = n;
    }
    if (result.recent_counter && typeof result.recent_counter === "object" && !Array.isArray(result.recent_counter)) {
      metadata.recent_counter = result.recent_counter;
    }
    const tags = picker
      ? ["role:REPORTER", "role:ADMIN", "role:ROOT", "user:" + user.user_id]
      : ["role:REPORTER", "role:ADMIN", "role:ROOT"];
    // B: dispatch to existing hibernating sockets in the same object, with
    // exact event ID/sequence and role filtering; no extra DO compute request.
    try {
      await handleReadModelCoreRequest(this.state, new Request("https://inventory-core.internal/realtime/broadcast", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          event: event.event, event_id: eventId || null, scopes: event.scopes,
          tags, batch_id: batchId || null, include_batch_picker_users: !picker, metadata,
        }),
      }));
    } catch { /* Existing cursor/delta recovery remains authoritative. */ }

    // C: on the healthy active window, resolve FCM event metadata and device
    // targets through in-object SQL. Google network send remains Worker waitUntil.
    // Closed-window/exception falls back to the previous async Worker lookup,
    // never blocking the business response on a Google schedule recovery call.
    let prepared: {
      tokens?: string[]; batch?: { sku?: string; product_name?: string } | null;
      event_seq?: string; batch_version?: string;
    } | null = null;
    // Prepare only the bounded Reporter-facing creation notification on the
    // request path. Resolution/correction can fan out to hundreds of Pickers;
    // keep their FCM token lookup on the prior Worker waitUntil path so the
    // Picker's critical result is not delayed by serial device-token SQL.
    if (action === "create" && readAndroidAlertWindow(this.state).is_open === true) {
      try {
        const targetResponse = await handleNotificationCoreRequest(this.state, new Request(
          "https://inventory-core.internal/notifications/targets", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({
              roles: action === "create" ? ["REPORTER", "ADMIN", "ROOT"] : [],
              user_ids: [], batch_id: batchId || null,
              result_event_id: eventId || null,
            }),
          },
        ));
        if (targetResponse?.ok) {
          const targets = await targetResponse.json() as {
            tokens?: string[]; batch?: { sku?: string; product_name?: string } | null;
          };
          let eventSeq = "";
          let batchVersion = "";
          if (eventId) {
            const eventResponse = await handleOperationalV2CoreRequest(this.state, new Request(
              "https://inventory-core.internal/operational/realtime/event?event_id=" + encodeURIComponent(eventId),
            ));
            if (eventResponse?.ok) {
              const payload = await eventResponse.json() as { event?: { seq?: number; batch_version?: number } };
              if (payload.event?.seq != null) eventSeq = String(payload.event.seq);
              if (payload.event?.batch_version != null) batchVersion = String(payload.event.batch_version);
            }
          }
          prepared = {
            tokens: Array.isArray(targets.tokens) ? targets.tokens : [],
            batch: targets.batch || null, event_seq: eventSeq, batch_version: batchVersion,
          };
        }
      } catch { /* Best effort: Worker retains its original FCM lookup path. */ }
    }
    // A post-commit read model is an explicitly versioned CURRENT observation,
    // separate from the canonical idempotent business result. Invalid optional
    // view arguments or projection failures never undo a successful mutation.
    const requestedView = body.read_model;
    if (requestedView && typeof requestedView === "object" && !Array.isArray(requestedView)) {
      const view = requestedView as { kind?: unknown; params?: unknown };
      const kind = String(view.kind || "").toUpperCase();
      const params = d173SnapshotParams(view.params);
      if ((kind === "PICKER" && picker) || (kind === "REPORTER" && !picker)) {
        if (params) {
          try {
            const currentUser = this.authorizeInteractiveIdentity(request, picker ? ["PICKER"] : ["REPORTER", "ADMIN", "ROOT"]);
            if (!(currentUser instanceof Response) && currentUser.user_id === user.user_id && currentUser.role === user.role) {
              const snapshot = await readD173Snapshot(this.state, kind as D173SnapshotKind, currentUser, params);
              if (!(snapshot instanceof Response)) result.read_model = snapshot;
            }
          } catch { /* Client retains its existing reconciliation path. */ }
        }
      }
    }
    return response({ result, prepared }, transaction.status);
  }

  private authorizedOperationalResponse(
    request: Request,
    user: InternalUser,
    pathname: string,
    searchParams?: URLSearchParams,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    const target = new URL(request.url);
    target.pathname = pathname;
    target.search = searchParams ? searchParams.toString() : "";
    const init: RequestInit = { method: body ? "POST" : "GET" };
    if (body) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(body);
    }
    return handleOperationalV2CoreRequest(this.state, new Request(target.toString(), init))
      .then((result) => {
        if (!result) return response({ error: "not_found" }, 404);
        const headers = new Headers(result.headers);
        headers.set("x-supra-internal-user-id", user.user_id);
        return new Response(result.body, { status: result.status, statusText: result.statusText, headers });
      });
  }

  private async reconcileOperatingScheduleExactIfClosed(): Promise<void> {
    if (readAndroidAlertWindow(this.state).is_open) return;
    if (this.scheduleRecoveryInFlight) {
      await this.scheduleRecoveryInFlight;
      return;
    }
    const now = Date.now();
    if (now < this.nextScheduleRecoveryAt) return;
    this.nextScheduleRecoveryAt = now + 10_000;
    const task = (async () => {
      try {
        const before = readAndroidAlertWindow(this.state);
        const projection = await readOperatingScheduleProjectionExact(this.env);
        if (!projection) return;
        const after = mirrorAndroidOperatingSchedule(this.state, projection, Date.now());
        if (after.schedule_version > before.schedule_version) {
          await handleReadModelCoreRequest(
            this.state,
            new Request("https://inventory-core.internal/realtime/broadcast", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                event: "operating_schedule_changed",
                scopes: ["operating_schedule"],
                tags: ["role:ADMIN", "role:PICKPACK_ADMIN", "role:ROOT"],
                metadata: { schedule_key: after.schedule_key, version: after.schedule_version, source: "D156_EXACT_RECOVERY" },
              }),
            }),
            async () => { /* Schedule recovery does not mutate Picker presence. */ },
          );
        }
      } catch (error) {
        console.warn("d156_schedule_recovery_deferred", error instanceof Error ? error.message : "unknown");
      }
    })();
    this.scheduleRecoveryInFlight = task;
    try {
      await task;
    } finally {
      if (this.scheduleRecoveryInFlight === task) this.scheduleRecoveryInFlight = null;
    }
  }

  async fetch(request: Request): Promise<Response> {
    const pickfaceSku = await handlePickfaceSkuCore(request, this.state, this.env);
    if (pickfaceSku) return pickfaceSku;
    return this.handleRequest(request);
  }

  private async handleRequest(request: Request): Promise<Response> {
    const startedAtMs = Date.now();
    this.pruneAuditRetentionIfDue();
    const url = new URL(request.url);
    try {
    const background = await handleD173BackgroundCoreRequest(this.state, request, {
      reconcileOperatingSchedule: () => this.reconcileOperatingScheduleExactIfClosed(),
    });
    if (background) return background;
    const confirmIncident = await handleD173ConfirmIncidentCore(this.state, request);
    if (confirmIncident) return confirmIncident;

    if (request.method === "GET" && url.pathname === "/authorized/read/realtime/presence") {
      const user = this.authorizeInteractiveIdentity(request, ["ADMIN", "ROOT"]);
      if (user instanceof Response) return user;
      if (request.headers.get("x-supra-session-channel")?.toUpperCase() !== "WEB") return response({ error: "MANAGEMENT_WEB_ONLY" }, 403);
      return (await handleReadModelCoreRequest(this.state, new Request("https://inventory-core.internal/read/realtime/presence")))
        || response({ error: "not_found" }, 404);
    }

    // Separate internal read-only Lite capability. Worker has already verified
    // the signed actor and current shared claim in the roster transaction.
    if(request.method==="GET"&&url.pathname==="/authorized/agent/lite-roster"){
      const uid=String(request.headers.get("x-supra-auth-uid")||"").trim();
      if(!uid||request.headers.get("x-supra-session-channel")!=="AGENT_LITE")
        return response({error:"LITE_SESSION_REQUIRED"},401);
      const user=this.getUserByFirebaseUid(uid);
      if(!user||user.status!=="ACTIVE"||Number(user.firebase_agent_ready||0)!==1||
         user.base_role!==user.role||!["ADMIN","PICKPACK_ADMIN"].includes(user.role))
        return response({error:"LITE_OPERATOR_REQUIRED"},403);
      return (await handleReadModelCoreRequest(this.state,
        new Request("https://inventory-core.internal/read/realtime/agent-reporters")))||response({error:"not_found"},404);
    }

    if (request.method === "GET" && url.pathname === "/authorized/agent/read") {
      const uid = String(request.headers.get("x-supra-auth-uid") || "").trim();
      const channel = String(request.headers.get("x-supra-session-channel") || "").toUpperCase();
      if (!uid) return response({ error: "INVALID_AUTH_TOKEN" }, 401);
      const user = this.getUserByFirebaseUid(uid);
      if (!user || user.status !== "ACTIVE") return response({ error: "USER_NOT_ACTIVE" }, 403);
      if (user.base_role === "OBPP_COORDINATOR" || user.role === "OBPP_COORDINATOR") return response({ error: "CLIENT_ROLE_NOT_ALLOWED" }, 403);
      if (channel !== "" && channel !== "AGENT") return response({ error: "AGENT_SESSION_REQUIRED" }, 401);
      if (Number(user.firebase_agent_ready || 0) !== 1 || user.base_role !== user.role || !["ADMIN", "PICKPACK_ADMIN"].includes(user.role)) return response({ error: "AGENT_OPERATOR_REQUIRED" }, 403);
      const operation = url.searchParams.get("operation");
      if (operation === "usage-diagnostics") {
        if (!["admin", "tamnv2"].includes(String(user.employee_code || "").trim().toLowerCase())) return response({ error: "D166_PRIVILEGED_AGENT_REQUIRED" }, 403);
        return response({ status: "OK", generated_at: new Date().toISOString(),
          d166_sql_diagnostics: d166SqlUsageSnapshot(this.state), d167_do_request_diagnostics: snapshotD167DoRequests(this.state),
          scope: "EXISTING_INVENTORYCORE_DO_PROCESS_LOCAL_ESTIMATE_NOT_BILLING" });
      }
      if (operation === "reporter-online") return (await handleReadModelCoreRequest(this.state,
        new Request("https://inventory-core.internal/read/realtime/agent-reporters"))) || response({ error: "not_found" }, 404);
      if (operation === "sku-schedule" || operation === "sku-status") {
        const target = new URL(request.url);
        target.pathname = operation === "sku-schedule" ? "/d167/skus/schedule" : "/d167/skus/status";
        target.searchParams.delete("operation");
        return (await handleD167SkuCoreRequest(this.state, new Request(target))) || response({ error: "not_found" }, 404);
      }
      return response({ error: "NOT_FOUND" }, 404);
    }

    if (request.method === "GET" && (url.pathname === "/authorized/operational/reporter/snapshot" || url.pathname === "/authorized/operational/picker/snapshot")) {
      const kind = url.pathname.includes("/picker/") ? "PICKER" : "REPORTER";
      const user = this.authorizeInteractiveIdentity(request, kind === "PICKER" ? ["PICKER"] : ["REPORTER", "ADMIN", "PICKPACK_ADMIN", "ROOT"]);
      if (user instanceof Response) return user;
      const snapshot = await readD173Snapshot(this.state, kind, user, url.searchParams);
      return snapshot instanceof Response ? snapshot : response(snapshot);
    }

    if (request.method === "GET" && url.pathname.startsWith("/authorized/business/admin/")) {
      const operation = url.pathname.slice("/authorized/business/admin/".length);
      const operations: Record<string, { path: string; manager?: boolean; params: string[] }> = {
        dashboard: { path: "/business/admin/dashboard", params: ["from", "to", "status", "query", "limit", "offset", "batch_id"] },
        overview: { path: "/business/admin/overview", params: ["from", "to", "day_from", "day_to"] },
        reporting: { path: "/business/admin/reporting", params: ["from", "to", "status", "query", "limit", "offset", "batch_id"] },
        "reporting-detail": { path: "/business/admin/reporting-detail", params: ["from", "to", "status", "query", "limit", "offset", "batch_id"] },
        reports: { path: "/business/admin/reports", params: ["limit", "status"] },
        "dashboard-preference": { path: "/business/admin/dashboard-preference", params: [] },
        "audit-history": { path: "/business/admin/audit-history", manager: true, params: ["role", "query", "from", "to", "limit", "offset", "cursor"] },
        "operational-insights": { path: "/operational/admin/insights", params: ["from", "to"] },
        sla: { path: "/operational/sla", manager: true, params: [] },
        "alert-window": { path: "/notifications/alert-window/reconcile", params: [] },
      };
      const selected = operations[operation];
      if (!selected) return response({ error: "NOT_FOUND" }, 404);
      const user = this.authorizeInteractiveIdentity(request, selected.manager ? ["ADMIN", "ROOT"] : ["ADMIN", "PICKPACK_ADMIN", "ROOT"]);
      if (user instanceof Response) return user;
      if (request.headers.get("x-supra-session-channel")?.toUpperCase() !== "WEB") return response({ error: "MANAGEMENT_WEB_ONLY" }, 403);
      const target = new URL("https://inventory-core.internal" + selected.path);
      for (const key of selected.params) if (url.searchParams.has(key)) target.searchParams.set(key, url.searchParams.get(key) || "");
      if (operation === "overview") {
        // D173-E252: one authorized DO invocation for three existing read-only
        // query contracts; preserve D167 as-of-first-report semantics and role checks.
        const days = [target.searchParams.get("day_from"), target.searchParams.get("day_to")];
        if (days.some(day => !day || !/^\d{4}-\d{2}-\d{2}$/.test(day))) {
          return response({ error: "INVALID_OVERVIEW_DAYS" }, 400);
        }
        const fromTo = new URLSearchParams();
        for (const key of ["from", "to"]) {
          if (target.searchParams.has(key)) fromTo.set(key, target.searchParams.get(key) || "");
        }
        const dashboardResponse = await handleBusinessRequest(this.state,
          new Request("https://inventory-core.internal/business/admin/dashboard?" + fromTo.toString()));
        if (!dashboardResponse) return response({ error: "DASHBOARD_UNAVAILABLE" }, 503);
        if (!dashboardResponse.ok) return dashboardResponse;
        const insightsResponse = await handleOperationalV2CoreRequest(this.state,
          new Request("https://inventory-core.internal/operational/admin/insights?" + fromTo.toString()));
        if (!insightsResponse) return response({ error: "INSIGHTS_UNAVAILABLE" }, 503);
        if (!insightsResponse.ok) return insightsResponse;
        const areaRange = new URLSearchParams({ from: days[0]!, to: days[1]! });
        const areasResponse = await handleD167AreaReportCoreRequest(this.state,
          new Request("https://inventory-core.internal/d167/report/summary?" + areaRange.toString()));
        const areas = areasResponse?.ok ? await areasResponse.json() : null;
  // A bounded D173-only view inside the already authorized overview DO call.
  const todayVn = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
  const sevenDayStartVn = new Date(Date.parse(todayVn + "T00:00:00Z") - 6 * 86_400_000).toISOString().slice(0, 10);
  const startUtc = new Date(Date.parse(sevenDayStartVn + "T00:00:00Z") - 7 * 3600_000).toISOString();
  const endUtc = new Date(Date.parse(todayVn + "T00:00:00Z") + 17 * 3600_000).toISOString();
  const pendingItems = this.state.storage.sql.exec(
    `SELECT p.batch_id,p.sku,p.product_name,p.first_report_at,p.last_report_at,
            (SELECT COUNT(*) FROM report_tickets t
              WHERE t.batch_id=p.batch_id AND t.status='OPEN') AS open_picker_count,
            COALESCE((SELECT h.area FROM d167_sku_area_history h
              WHERE h.sku=p.sku AND h.effective_from<=p.first_report_at
                AND (h.effective_to IS NULL OR h.effective_to>p.first_report_at)
              ORDER BY h.effective_from DESC LIMIT 1),'UNKNOWN') AS area_at_first_report
       FROM (SELECT batch_id,sku,product_name,first_report_at,last_report_at
               FROM report_batches WHERE status='PENDING'
              ORDER BY first_report_at ASC,batch_id ASC LIMIT 6) p
      ORDER BY p.first_report_at ASC,p.batch_id ASC`,
  ).toArray().map(row => ({
    batch_id: String(row.batch_id || ""),
    sku: String(row.sku || ""),
    product_name: String(row.product_name || ""),
    first_report_at: String(row.first_report_at || ""),
    last_report_at: String(row.last_report_at || ""),
    open_picker_count: Number(row.open_picker_count || 0),
    area_at_first_report: String(row.area_at_first_report || "UNKNOWN"),
  }));
  const reportedHours = this.state.storage.sql.exec(
    `SELECT strftime('%Y-%m-%dT%H:00',reported_at,'+7 hours') AS bucket,COUNT(*) AS count
       FROM report_tickets WHERE reported_at>=? AND reported_at<?
      GROUP BY bucket ORDER BY bucket`,
    startUtc,endUtc,
  ).toArray();
  const completedHours = this.state.storage.sql.exec(
    `SELECT strftime('%Y-%m-%dT%H:00',resolved_at,'+7 hours') AS bucket,COUNT(*) AS count
       FROM report_batches WHERE resolved_at>=? AND resolved_at<?
         AND status IN ('HAS_STOCK','SKIP_ALLOWED')
      GROUP BY bucket ORDER BY bucket`,
    startUtc,endUtc,
  ).toArray();
  const hourly = new Map();
  for (const row of reportedHours) {
    const bucket = String(row.bucket || "");
    if (bucket) hourly.set(bucket,{bucket,reports:Number(row.count || 0),resolved:0});
  }
  for (const row of completedHours) {
    const bucket = String(row.bucket || "");
    if (!bucket) continue;
    const item = hourly.get(bucket) || {bucket,reports:0,resolved:0};
    item.resolved = Number(row.count || 0);
    hourly.set(bucket,item);
  }
  const trend7dHours = [...hourly.values()].sort((a,b) => a.bucket.localeCompare(b.bucket));
        return response({
          dashboard: await dashboardResponse.json(),
          insights: await insightsResponse.json(),
          areas,
          pending_items: pendingItems,
          trend_7d_hours: trend7dHours,
          generated_at: new Date().toISOString(),
        });
      }
      if (operation === "dashboard-preference") target.searchParams.set("user_id", user.user_id);
      if (operation === "alert-window") {
        await this.reconcileOperatingScheduleExactIfClosed();
        return response(readAndroidAlertWindow(this.state));
      }
      const inner = new Request(target);
      return (selected.path.startsWith("/operational/")
        ? await handleOperationalV2CoreRequest(this.state, inner)
        : await handleBusinessRequest(this.state, inner)) || response({ error: "not_found" }, 404);
    }
    // E049: capture route latency through the operation; SQL upsert runs in
    // finally. The fixed category never records URL path, query, user or body.

    if (request.method === "GET" && url.pathname === "/diagnostics/d167/usage") {
      // Only the privileged Worker bridge may route here. No SQL, provider
      // API, alarm, listener or durable storage write is performed.
      return response({
        status: "OK",
        generated_at: new Date().toISOString(),
        d166_sql_diagnostics: d166SqlUsageSnapshot(this.state),
        d167_do_request_diagnostics: snapshotD167DoRequests(this.state),
        scope: "EXISTING_INVENTORYCORE_DO_PROCESS_LOCAL_ESTIMATE_NOT_BILLING",
      });
    }

    // D173-E170: one owner-HMAC Worker-only read per daily report.
    // Existing hourly aggregates only. No extra DO invocation on business paths.
    if (request.method === "GET" && url.pathname === "/diagnostics/d173/daily-attribution") {
      const start = String(url.searchParams.get("start") || "");
      const end = String(url.searchParams.get("end") || "");
      const startMs = Date.parse(start), endMs = Date.parse(end);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(start) ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(end) ||
          !Number.isFinite(startMs) || endMs - startMs !== 86_400_000 ||
          startMs < Date.now() - 35 * 86_400_000 || endMs > Date.now() + 60_000)
        return response({error:"INVALID_DIAGNOSTIC_WINDOW"},400);
      flushD173PendingMetrics(this.state);
      const hourly = this.state.storage.sql.exec<{
        hour_utc:string; metric_kind:string; metric_id:string; method:string;
        executions:number; rows_read:number; rows_written:number; latency_ms:number;
        max_rows_read:number; max_latency_ms:number; unavailable_cursor_samples:number;
      }>(`SELECT hour_utc, metric_kind, metric_id, method, executions, rows_read,
                  rows_written, latency_ms, max_rows_read, max_latency_ms,
                  unavailable_cursor_samples
             FROM d173_usage_counters
            WHERE hour_utc >= ? AND hour_utc < ?
            ORDER BY hour_utc, metric_kind, metric_id, method LIMIT 2401`,
         start.slice(0,13) + ":00:00Z", end.slice(0,13) + ":00:00Z").toArray();
      return response({
        status: hourly.length > 2400 ? "PARTIAL_CAP" : "RECORDED_ONLY",
        source: "INVENTORYCORE_HOURLY_METRICS_NOT_CLOUDFLARE_BILLING",
        window: {start,end},
        hourly: hourly.slice(0,2400),
        cap: 2400, truncated: hourly.length > 2400,
      });
    }

    if (request.method === "GET" && url.pathname === "/d167/shift/history") {
      return response(readD167ShiftHistory(this.state, Number(url.searchParams.get("days") || 7)));
    }
    if (request.method === "GET" && url.pathname === "/d167/meal/state") {
      return response(getMealChoiceState(this.state));
    }
    if (request.method === "POST" && url.pathname === "/d167/meal/confirm") {
      const body = await request.json() as { period?: string; choice?: string; actor_id?: string; actor_name?: string };
      const result = confirmMealChoice(this.state, body);
      if (result.changed) {
        // Deadline recalculation and rearming are separate from confirming
        // the durable one-winner choice. A failed projection cannot overwrite it.
        const adjusted = recalculateMealAdjustedDeadlines(this.state);
        await scheduleNextOperationalAlarm(this.state);
        return response({ ...result.payload, deadlines_adjusted: adjusted }, result.status);
      }
      return response(result.payload, result.status);
    }

    if (request.method === "POST" && url.pathname === "/d167/meal/edit") {
      const body = await request.json() as Parameters<typeof editMealChoice>[1];
      const result = editMealChoice(this.state, body);
      if (result.changed) await scheduleNextOperationalAlarm(this.state);
      return response(result.payload, result.status);
    }

    if (request.method === "POST" && url.pathname === "/d167/meal/edit") {
      const body = await request.json() as Parameters<typeof editMealChoice>[1];
      const result = editMealChoice(this.state, body);
      if (result.changed) await scheduleNextOperationalAlarm(this.state);
      return response(result.payload, result.status);
    }

    if (request.method === "GET" && url.pathname === "/notifications/alert-window/reconcile") {
      await this.reconcileOperatingScheduleExactIfClosed();
      return response(readAndroidAlertWindow(this.state));
    }

    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/health/routine")) {
      const root = this.getUserByUsername("root");
      const operationalV2 = operationalV2Readiness(this.state);
      return response({
        status: operationalV2.ready ? "ok" : "degraded",
        component: "durable-object-sqlite",
        environment: this.env.APP_ENV,
        schema_version: this.getSchemaVersion(),
        expected_schema_version: SCHEMA_VERSION,
        operational_v2: operationalV2,
        root_password_initialized: Boolean(root?.password_hash && root?.password_salt),
      }, operationalV2.ready ? 200 : 503);
    }

    if (request.method === "POST" && url.pathname === "/authorized/realtime/ticket") {
      const user = this.authorizeInteractiveIdentity(request, ["PICKER", "REPORTER", "ADMIN", "PICKPACK_ADMIN", "ROOT"]);
      if (user instanceof Response) return user;
      let body: { client_type?: string; app_version?: string } = {};
      try { body = (await request.json()) as { client_type?: string; app_version?: string }; } catch { body = {}; }
      const clientType = String(body.client_type || "").trim().toUpperCase();
      if (clientType !== "WEB" && clientType !== "ANDROID") {
        return response({ error: "INVALID_CLIENT_TYPE" }, 400);
      }
      const target = new URL(request.url);
      target.pathname = "/realtime/ticket";
      target.search = "";
      const ticketRequest = new Request(target.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user_id: user.user_id,
          employee_code: user.employee_code || null,
          display_name: user.display_name || "",
          role: user.role,
          client_type: clientType,
          app_version: String(body.app_version || "").slice(0, 24),
          firebase_uid: String(request.headers.get("x-supra-auth-uid") || ""),
          session_channel: String(request.headers.get("x-supra-session-channel") || ""),
          session_generation: Number(request.headers.get("x-supra-session-generation") || 0),
          auth_expires_at_ms: Number(request.headers.get("x-supra-auth-expires-at-ms") || 0),
          command_protocol_disabled: D173_E128_LEGACY_HTTP_OPERATIONS || this.env.D173_COMMAND_TRANSPORT_DISABLED === "1",
        }),
      });
      const result = await handleReadModelCoreRequest(
        this.state,
        ticketRequest,
        async () => { /* D162: ticket creation does not mutate Picker presence. */ },
      );
      return result || response({ error: "not_found" }, 404);
    }

    // D171 E047 A/B/C: one internal Durable Object invocation per shortage write.
    if (request.method === "POST" && url.pathname.startsWith("/authorized/business/shortage/")) {
      const action = url.pathname.slice("/authorized/business/shortage/".length);
      if (["create", "withdraw", "resolve", "correct"].includes(action)) {
        return this.d171ShortageMutation(request, action);
      }
    }
    // D171 E047 D: keep live session/role authority while eliminating the
    // separate user-lookup DO request for SKU catalog/search reads.
    if (request.method === "GET" && url.pathname.startsWith("/authorized/read/skus/")) {
      const action = url.pathname.slice("/authorized/read/".length);
      const manager = action === "skus/catalog-provenance";
      const user = this.authorizeInteractiveIdentity(request,
        manager ? ["ROOT", "ADMIN", "PICKPACK_ADMIN"] : ["PICKER", "REPORTER", "ADMIN", "PICKPACK_ADMIN", "ROOT"]);
      if (user instanceof Response) return user;
      if (manager && String(request.headers.get("x-supra-session-channel") || "").toUpperCase() === "ANDROID") {
        return response({ error: "MANAGEMENT_WEB_ONLY" }, 403);
      }
      if (!["skus/catalog-info", "skus/catalog-provenance", "skus/catalog", "skus/catalog-delta"].includes(action)) {
        return response({ error: "NOT_FOUND" }, 404);
      }
      const direct = await handleReadModelCoreRequest(this.state, new Request(
        "https://inventory-core.internal/read/" + action + url.search,
      ));
      return direct || response({ error: "NOT_FOUND" }, 404);
    }
    if (request.method === "GET" && url.pathname === "/authorized/business/skus/search") {
      const user = this.authorizeInteractiveIdentity(request,
        ["PICKER", "REPORTER", "ADMIN", "PICKPACK_ADMIN", "ROOT"]);
      if (user instanceof Response) return user;
      const direct = await handleBusinessRequest(this.state, new Request(
        "https://inventory-core.internal/business/skus/search" + url.search,
      ));
      return direct || response({ error: "NOT_FOUND" }, 404);
    }

    // D162: high-volume authenticated operational routes validate Firebase identity,
    // session generation and role inside InventoryCore, then execute the read/mutation
    // in the same Durable Object invocation. The Worker still verifies the Firebase
    // signature before calling these internal-only paths.
    if (url.pathname.startsWith("/authorized/operational/")) {
      const pickerRoles: AppRole[] = ["PICKER"];
      const reporterRoles: AppRole[] = ["REPORTER", "ADMIN", "PICKPACK_ADMIN", "ROOT"];

      if (request.method === "GET" && url.pathname === "/authorized/operational/picker/reports") {
        const user = this.authorizeInteractiveIdentity(request, pickerRoles);
        if (user instanceof Response) return user;
        if (!user.employee_code) return response({ error: "PICKER_EMPLOYEE_CODE_REQUIRED" }, 409);
        const params = new URLSearchParams({ user_id: user.user_id, employee_code: user.employee_code });
        for (const name of ["limit", "offset", "scope"]) {
          if (url.searchParams.has(name)) params.set(name, url.searchParams.get(name) || "");
        }
        return this.authorizedOperationalResponse(request, user, "/operational/picker/reports", params);
      }

      if (request.method === "GET" && url.pathname === "/authorized/operational/picker/results") {
        const user = this.authorizeInteractiveIdentity(request, pickerRoles);
        if (user instanceof Response) return user;
        const enabled = Number(user.shortage_reporting_enabled || 0) === 1;
        if (!enabled) {
          const result = response({ items: [], count: 0, total: 0, reporting_enabled: false });
          const headers = new Headers(result.headers);
          headers.set("x-supra-internal-user-id", user.user_id);
          return new Response(result.body, { status: result.status, headers });
        }
        const params = new URLSearchParams({ user_id: user.user_id });
        if (url.searchParams.has("limit")) params.set("limit", url.searchParams.get("limit") || "");
        if (url.searchParams.get("display_only") === "1") params.set("display_only", "1");
        return this.authorizedOperationalResponse(request, user, "/operational/picker/results", params);
      }

      if (request.method === "POST" && url.pathname === "/authorized/operational/picker/result-stage") {
        const user = this.authorizeInteractiveIdentity(request, pickerRoles);
        if (user instanceof Response) return user;
        if (String(request.headers.get("x-supra-session-channel") || "").toUpperCase() === "ANDROID") {
          await this.reconcileOperatingScheduleExactIfClosed();
          const windowState = readAndroidAlertWindow(this.state);
          if (windowState.is_open !== true) {
            return response({
              error: "ANDROID_WINDOW_CLOSED",
              message: "Ngoài cửa sổ kỹ thuật Replay 05:45–22:15 và chưa có lệnh tăng ca/bật sớm hiện hành.",
              server_now_ms: Number(windowState.server_now_ms || 0),
            }, 403);
          }
        }
        let body: Record<string, unknown> = {};
        try {
          const parsed = await request.json();
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
        } catch {}
        const receipt = await this.authorizedOperationalResponse(request, user, "/operational/picker/result-stage", undefined, {
          ...body,
          actor: {
            user_id: user.user_id,
            employee_code: user.employee_code,
            role: user.role,
            display_name: user.display_name,
          },
        });
        // D171 E047-B: the previous Worker issued an extra DO compute request
        // to broadcast each terminal Picker ACK. Reuse this invocation and
        // the exact committed event ID; keep transaction/ACK response unchanged.
        const recordedStage = String(body.stage || "").toUpperCase();
        if (receipt.ok && (recordedStage === "ACKNOWLEDGED" || recordedStage === "DISPLAYED")) {
          try {
            const data = await receipt.clone().json() as {
              event_id?: string; batch_id?: string;
              acknowledgement?: { batch_id?: string }; displayed_new?: boolean;
              queue_delta?: number; recent_counter?: unknown; overdue_delta?: number;
            };
            if (recordedStage === "DISPLAYED" && data.displayed_new !== true) return receipt;
            const metadata: Record<string, unknown> = {};
            for (const [name, value] of [
              ["queue_delta", data.queue_delta],
              ["overdue_delta", data.overdue_delta],
            ] as const) {
              if (Number.isInteger(value) && Number(value) >= -1 && Number(value) <= 1) metadata[name] = value;
            }
            if (data.recent_counter && typeof data.recent_counter === "object") metadata.recent_counter = data.recent_counter;
            await handleReadModelCoreRequest(this.state, new Request("https://inventory-core.internal/realtime/broadcast", {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({
                event: recordedStage === "DISPLAYED" ? "result_displayed" : "result_acknowledged",
                event_id: recordedStage === "DISPLAYED" ? null : (data.event_id || null),
                scopes: recordedStage === "DISPLAYED" ? ["reporter_recent"] : ["reporter_recent", "picker_reports"],
                tags: recordedStage === "DISPLAYED" ? ["role:REPORTER", "role:ADMIN", "role:ROOT"] : ["role:REPORTER", "role:ADMIN", "role:ROOT", "user:" + user.user_id],
                batch_id: data.batch_id || data.acknowledgement?.batch_id || null,
                include_batch_picker_users: false, metadata,
              }),
            }));
          } catch { /* Durable ACK is authoritative; delta recovery handles WS failure. */ }
        }
        return receipt;
      }

      if (request.method === "GET" && url.pathname === "/authorized/operational/reporter/counters") {
        const user = this.authorizeInteractiveIdentity(request, reporterRoles);
        if (user instanceof Response) return user;
        const params = new URLSearchParams();
        for (const name of ["status", "from", "to"]) {
          if (url.searchParams.has(name)) params.set(name, url.searchParams.get(name) || "");
        }
        return this.authorizedOperationalResponse(request, user, "/operational/reporter/counters", params);
      }

      if (request.method === "GET" && url.pathname === "/authorized/operational/reporter/queue") {
        const user = this.authorizeInteractiveIdentity(request, reporterRoles);
        if (user instanceof Response) return user;
        const params = new URLSearchParams();
        for (const name of ["limit", "offset"]) {
          if (url.searchParams.has(name)) params.set(name, url.searchParams.get(name) || "");
        }
        return this.authorizedOperationalResponse(request, user, "/operational/reporter/queue", params);
      }

      if (request.method === "GET" && url.pathname === "/authorized/operational/reporter/overdue") {
        const user = this.authorizeInteractiveIdentity(request, reporterRoles);
        if (user instanceof Response) return user;
        const params = new URLSearchParams();
        for (const name of ["limit", "offset", "sku_suffix"]) {
          if (url.searchParams.has(name)) params.set(name, url.searchParams.get(name) || "");
        }
        return this.authorizedOperationalResponse(request, user, "/operational/reporter/overdue", params);
      }

      if (request.method === "GET" && url.pathname === "/authorized/operational/reporter/recent") {
        const user = this.authorizeInteractiveIdentity(request, reporterRoles);
        if (user instanceof Response) return user;
        const params = new URLSearchParams();
        for (const name of ["limit", "offset", "status", "scope", "from", "to", "sku_suffix", "picker_rows", "include_totals"]) {
          if (url.searchParams.has(name)) params.set(name, url.searchParams.get(name) || "");
        }
        return this.authorizedOperationalResponse(request, user, "/operational/reporter/recent", params);
      }

      if (request.method === "GET" && url.pathname === "/authorized/operational/reporter/batch-tickets") {
        const user = this.authorizeInteractiveIdentity(request, reporterRoles);
        if (user instanceof Response) return user;
        const params = new URLSearchParams({ batch_id: url.searchParams.get("batch_id") || "" });
        return this.authorizedOperationalResponse(request, user, "/operational/reporter/batch-tickets", params);
      }

      if (request.method === "GET" && url.pathname === "/authorized/operational/realtime/delta") {
        const user = this.authorizeInteractiveIdentity(request, ["PICKER", "REPORTER", "ADMIN", "PICKPACK_ADMIN", "ROOT"]);
        if (user instanceof Response) return user;
        const params = new URLSearchParams({
          user_id: user.user_id,
          role: user.role,
          after_seq: url.searchParams.get("after_seq") || "0",
        });
        for (const name of ["limit", "stream_epoch"]) {
          if (url.searchParams.has(name)) params.set(name, url.searchParams.get(name) || "");
        }
        return this.authorizedOperationalResponse(request, user, "/operational/realtime/delta", params);
      }
    }

    if (request.method === "GET" && url.pathname === "/auth/user-by-username") {
      const username = (url.searchParams.get("username") || "").trim();
      return response({ user: username ? this.getUserByUsername(username) : null });
    }

    if (request.method === "GET" && url.pathname === "/auth/user-by-manager-login") {
      const username = (url.searchParams.get("username") || "").trim();
      return response({ user: username ? this.getUserByManagerLogin(username) : null });
    }

    if (request.method === "GET" && url.pathname === "/auth/user-by-id") {
      const userId = (url.searchParams.get("user_id") || "").trim();
      return response({ user: userId ? this.getUserById(userId) : null });
    }

    if (request.method === "GET" && url.pathname === "/auth/user-by-firebase-uid") {
      const uid = (url.searchParams.get("uid") || "").trim();
      return response({ user: uid ? this.getUserByFirebaseUid(uid) : null });
    }

    if (request.method === "GET" && url.pathname === "/auth/firebase-migration-candidates") {
      const role = String(url.searchParams.get("role") || "").trim().toUpperCase();
      const channel = String(url.searchParams.get("channel") || "").trim().toUpperCase();
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 20)));
      if (!["ADMIN", "PICKPACK_ADMIN", "ROOT", "REPORTER", "PICKER"].includes(role)) {
        return response({ error: "invalid_role" }, 400);
      }
      if (channel && channel !== "AGENT") return response({ error: "invalid_channel" }, 400);
      const readinessColumn = channel === "AGENT" ? "firebase_agent_ready" : "firebase_password_ready";
      if (channel === "AGENT" && !["ADMIN", "PICKPACK_ADMIN"].includes(role)) return response({ error: "agent_operator_only" }, 400);
      const rows = this.state.storage.sql.exec<InternalUser>(
        `SELECT user_id, firebase_uid, employee_code, display_name, contractor_name, shortage_reporting_enabled, shortage_reporting_revision,
                role AS role, role AS base_role, role_override, status,
                password_salt, password_hash, password_changed_at,
                auth_email, firebase_password_ready, firebase_agent_ready,
                session_generation, session_started_at,
                web_session_generation, web_session_device_id, web_session_started_at,
                android_session_generation, android_session_device_id, android_session_started_at
           FROM users
          WHERE role = ? AND status = 'ACTIVE'
            AND COALESCE(${readinessColumn}, 0) = 0
          ORDER BY user_id ASC
          LIMIT ?`,
        role,
        limit,
      ).toArray();
      return response({ items: rows, count: rows.length });
    }

    if (request.method === "PUT" && url.pathname === "/auth/firebase-agent-ready") {
      const body = (await request.json()) as { user_id?: string };
      const userId = String(body.user_id || "").trim();
      if (!userId) return response({ error: "invalid_input" }, 400);
      this.state.storage.sql.exec(
        `UPDATE users SET firebase_agent_ready = 1, updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ? AND role IN ('ADMIN','PICKPACK_ADMIN')`,
        userId,
      );
      return response({ status: "firebase_agent_ready" });
    }

    // D167: Record a successful token exchange, never a password attempt or a
    // refresh/heartbeat. Internal Durable Object route only; no public API.
    if (request.method === "PUT" && url.pathname === "/auth/record-successful-login") {
      const body = (await request.json()) as { user_id?: string; channel?: string };
      const userId = String(body.user_id || "").trim();
      const channel = String(body.channel || "").trim().toUpperCase();
      if (!userId || !["WEB", "ANDROID", "AGENT"].includes(channel)) {
        return response({ error: "INVALID_LOGIN_EVENT" }, 400);
      }
      this.state.storage.sql.exec(
        "UPDATE users SET last_login_at = CURRENT_TIMESTAMP, last_login_channel = ? WHERE user_id = ? AND status = 'ACTIVE'",
        channel, userId,
      );
      return response({ status: "recorded" });
    }

    if (request.method === "PUT" && url.pathname === "/auth/activate-session") {
      const body = (await request.json()) as {
        user_id?: string;
        channel?: string;
        device_id?: string;
        force?: boolean;
      };
      const userId = String(body.user_id || "").trim();
      const channel = String(body.channel || "").trim().toUpperCase();
      const deviceId = String(body.device_id || "").trim().slice(0, 160);
      if (!userId || !["WEB", "ANDROID"].includes(channel) || !deviceId) {
        return response({ error: "invalid_input" }, 400);
      }
      const columnPrefix = channel === "WEB" ? "web" : "android";
      const current = this.state.storage.sql.exec<{
        generation: number;
        device_id: string | null;
        started_at: string | null;
        base_role: string;
      }>(
        `SELECT ${columnPrefix}_session_generation AS generation,
                ${columnPrefix}_session_device_id AS device_id,
                ${columnPrefix}_session_started_at AS started_at,
                role AS base_role
           FROM users WHERE user_id = ? LIMIT 1`,
        userId,
      ).toArray()[0];
      if (!current) return response({ error: "user_not_found" }, 404);
      const priorPickerShiftExpired = channel === "ANDROID" && current.base_role === "PICKER" &&
        d173PickerShiftIsExpired(current.started_at, Date.now());
      if (
        current.device_id &&
        current.device_id !== deviceId &&
        !body.force && !priorPickerShiftExpired
      ) {
        return response({
          error: "SESSION_ACTIVE_OTHER_DEVICE",
          channel,
          started_at: current.started_at,
        }, 409);
      }
      this.state.storage.sql.exec(
        `UPDATE users
            SET ${columnPrefix}_session_generation = COALESCE(${columnPrefix}_session_generation, 0) + 1,
                ${columnPrefix}_session_device_id = ?,
                ${columnPrefix}_session_started_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ?`,
        deviceId,
        userId,
      );
      const row = this.state.storage.sql.exec<{ generation: number; started_at: string | null }>(
        `SELECT ${columnPrefix}_session_generation AS generation,
                ${columnPrefix}_session_started_at AS started_at
           FROM users WHERE user_id = ? LIMIT 1`,
        userId,
      ).toArray()[0];
      return response({
        session_generation: Number(row?.generation || 0),
        channel,
        replaced_other_device: Boolean(current.device_id && current.device_id !== deviceId),
        ...(channel === "ANDROID" && current.base_role === "PICKER"
          ? { picker_shift_logout_at_ms: d173PickerShiftLogoutAtMs(row?.started_at) } : {}),
      });
    }

    if (request.method === "POST" && url.pathname === "/support-log-request/claim") {
      let body: { request_id?: string; issued_by_user_id?: string; expires_at_ms?: number; trace_id?: string } = {};
      try {
        body = (await request.json()) as typeof body;
      } catch {
        body = {};
      }
      const requestId = String(body.request_id || "").trim();
      const issuedByUserId = String(body.issued_by_user_id || "").trim();
      const traceId = String(body.trace_id || "").trim();
      const expiresAtMs = Math.trunc(Number(body.expires_at_ms || 0));
      const now = Date.now();
      if (
        !/^support-[A-Za-z0-9]{16,80}$/.test(requestId) ||
        !/^[A-Za-z0-9._:-]{1,180}$/.test(issuedByUserId) ||
        !/^[A-Za-z0-9._:-]{1,180}$/.test(traceId) ||
        expiresAtMs <= now ||
        expiresAtMs > now + 5 * 60_000
      ) {
        return response({ error: "invalid_support_log_request" }, 400);
      }
      const key = `d161_support_log_request:${requestId}`;
      const existing = this.state.storage.sql.exec<{ value_json: string | null }>(
        "SELECT value_json FROM app_config WHERE key = ? LIMIT 1",
        key,
      ).toArray()[0];
      if (existing?.value_json) {
        try {
          return response({
            ...(JSON.parse(String(existing.value_json)) as Record<string, unknown>),
            claimed: false,
            idempotent_replay: true,
          });
        } catch {
          return response({ error: "support_log_request_state_corrupt" }, 500);
        }
      }
      const claimedAt = new Date(now).toISOString();
      const payload = {
        status: "support_log_request_claimed",
        request_id: requestId,
        trace_id: traceId,
        issued_by_user_id: issuedByUserId,
        issued_at_ms: now,
        expires_at_ms: expiresAtMs,
        claimed_at: claimedAt,
      };
      this.state.storage.sql.exec(
        `INSERT INTO app_config (key, value_json, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO NOTHING`,
        key,
        JSON.stringify(payload),
        claimedAt,
        issuedByUserId,
      );
      return response({ ...payload, claimed: true, idempotent_replay: false });
    }

    if (request.method === "GET" && url.pathname === "/auth/picker-android-session-count") {
      const row = this.state.storage.sql.exec<{ count: number }>(
        `SELECT COUNT(*) AS count
           FROM users
          WHERE role = 'PICKER'
            AND status = 'ACTIVE'
            AND firebase_uid IS NOT NULL
            AND firebase_uid <> ''
            AND android_session_generation > 0
            AND android_session_device_id IS NOT NULL
            AND android_session_device_id <> ''`,
      ).toArray()[0];
      return response({
        status: "ok",
        authenticated_picker_android_sessions: Math.max(0, Number(row?.count || 0)),
      });
    }


    // E146: Worker Cron uses the existing five-minute schedule to revoke
    // only Picker sessions whose own server-issued login deadline elapsed.
    // A durable outbox preserves Firebase delivery after provider failures.
    if (request.method === "POST" && url.pathname === "/auth/revoke-expired-picker-android-sessions") {
      let body: { cutoff_key?: string } = {};
      try { body = (await request.json()) as typeof body; }
      catch { return response({ error: "invalid_json" }, 400); }
      const cutoffKey = String(body.cutoff_key || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}:(14|22)$/.test(cutoffKey)) {
        return response({ error: "invalid_shift_cutoff" }, 400);
      }
      const cutoffMs = Date.parse(cutoffKey.slice(0, 10) + "T" +
        cutoffKey.slice(-2) + ":00:00+07:00");
      const nowMs = Date.now();
      if (!Number.isFinite(cutoffMs) || nowMs < cutoffMs || nowMs > cutoffMs + 45 * 60_000 ||
          new Date(cutoffMs + 7 * 60 * 60_000).toISOString().slice(0, 10) !== cutoffKey.slice(0, 10)) {
        return response({ error: "shift_cutoff_not_current" }, 409);
      }
      const key = "d173_picker_shift:" + cutoffKey;
      type ShiftTarget = { user_id: string; firebase_uid: string; revoked_generation: number };
      type ShiftOutbox = { cutoff_key: string; applied_at_ms: number; targets: ShiftTarget[]; affected: number };
      const saved = this.state.storage.sql.exec<{ value_json: string | null }>(
        "SELECT value_json FROM app_config WHERE key = ? LIMIT 1", key,
      ).toArray()[0];
      if (!saved?.value_json) {
        this.state.storage.transactionSync(() => {
          const duplicate = this.state.storage.sql.exec<{ value_json: string | null }>(
            "SELECT value_json FROM app_config WHERE key = ? LIMIT 1", key,
          ).toArray()[0];
          if (duplicate?.value_json) return;
          const all = this.state.storage.sql.exec<{
            user_id: string; firebase_uid: string | null;
            android_session_generation: number; android_session_started_at: string | null;
          }>(`
            SELECT user_id, firebase_uid, android_session_generation, android_session_started_at
              FROM users
             WHERE role = 'PICKER' AND status = 'ACTIVE'
               AND android_session_generation > 0
               AND android_session_device_id IS NOT NULL
               AND android_session_device_id <> ''
             ORDER BY user_id ASC LIMIT 2001
          `).toArray();
          if (all.length > 2000) throw new Error("PICKER_SHIFT_SESSION_CAP_EXCEEDED");
          const targets: ShiftTarget[] = [];
          let affected = 0;
          for (const row of all) {
            if (!d173PickerShiftIsExpired(row.android_session_started_at, nowMs)) continue;
            const previous = Math.max(1, Number(row.android_session_generation || 0));
            const next = previous + 1;
            const oldStartedAt = row.android_session_started_at;
            // Guard both generation and start time; a newer overtime login is safe.
            const updated = this.state.storage.sql.exec(
              `UPDATE users SET android_session_generation = ?,
                     android_session_device_id = NULL, android_session_started_at = NULL,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE user_id = ? AND role = 'PICKER'
                   AND android_session_generation = ?
                   AND android_session_started_at IS ?`,
              next, row.user_id, previous, oldStartedAt,
            );
            if (updated.rowsWritten !== 1) continue;
            affected += 1;
            this.state.storage.sql.exec(
              "UPDATE fcm_devices SET enabled = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND platform = 'ANDROID'",
              row.user_id,
            );
            this.state.storage.sql.exec("DELETE FROM presence_sessions WHERE user_id = ?", row.user_id);
            if (row.firebase_uid) {
              targets.push({ user_id: row.user_id, firebase_uid: String(row.firebase_uid), revoked_generation: next });
            }
          }
          const result: ShiftOutbox = { cutoff_key: cutoffKey, applied_at_ms: nowMs, targets, affected };
          this.state.storage.sql.exec(
            `INSERT INTO app_config (key, value_json, updated_at, updated_by)
             VALUES (?, ?, CURRENT_TIMESTAMP, 'SYSTEM_SHIFT_CUTOFF')`,
            key, JSON.stringify(result),
          );
          this.state.storage.sql.exec(
            "DELETE FROM app_config WHERE key LIKE 'd173_picker_shift:%' AND updated_at < datetime('now', '-7 days')",
          );
        });
      }
      const item = this.state.storage.sql.exec<{ value_json: string }>(
        "SELECT value_json FROM app_config WHERE key = ? LIMIT 1", key,
      ).toArray()[0];
      if (!item?.value_json) return response({ error: "shift_cutoff_outbox_unavailable" }, 503);
      const outbox = JSON.parse(item.value_json) as ShiftOutbox;
      return response({ status: "ok", ...outbox, done: outbox.targets.length === 0 });
    }

    if (request.method === "POST" && url.pathname === "/auth/ack-expired-picker-android-sessions") {
      let body: { cutoff_key?: string; delivered_user_ids?: string[] } = {};
      try { body = (await request.json()) as typeof body; }
      catch { return response({ error: "invalid_json" }, 400); }
      const cutoffKey = String(body.cutoff_key || "").trim();
      const delivered = new Set(Array.isArray(body.delivered_user_ids)
        ? body.delivered_user_ids.filter(x => typeof x === "string" && x.length <= 180).slice(0, 2000)
        : []);
      if (!/^\d{4}-\d{2}-\d{2}:(14|22)$/.test(cutoffKey) || delivered.size === 0) {
        return response({ error: "invalid_shift_cutoff_ack" }, 400);
      }
      const key = "d173_picker_shift:" + cutoffKey;
      let remaining = 0;
      this.state.storage.transactionSync(() => {
        const item = this.state.storage.sql.exec<{ value_json: string | null }>(
          "SELECT value_json FROM app_config WHERE key = ? LIMIT 1", key,
        ).toArray()[0];
        if (!item?.value_json) throw new Error("PICKER_SHIFT_OUTBOX_NOT_FOUND");
        const outbox = JSON.parse(item.value_json) as {
          cutoff_key: string; applied_at_ms: number; affected: number;
          targets: Array<{ user_id: string; firebase_uid: string; revoked_generation: number }>;
        };
        outbox.targets = outbox.targets.filter(target => !delivered.has(target.user_id));
        remaining = outbox.targets.length;
        this.state.storage.sql.exec(
          "UPDATE app_config SET value_json = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?",
          JSON.stringify(outbox), key,
        );
      });
      return response({ status: "acknowledged", remaining });
    }

    if (request.method === "PUT" && url.pathname === "/auth/revoke-all-picker-android-sessions") {
      let body: { request_id?: string; issued_by_user_id?: string } = {};
      try {
        body = (await request.json()) as { request_id?: string; issued_by_user_id?: string };
      } catch {
        body = {};
      }
      const requestId = String(body.request_id || "").trim();
      const issuedByUserId = String(body.issued_by_user_id || "").trim();
      if (!/^[A-Za-z0-9._:-]{8,160}$/.test(requestId) || !/^[A-Za-z0-9._:-]{1,180}$/.test(issuedByUserId)) {
        return response({ error: "invalid_bulk_revoke_request" }, 400);
      }

      const configKey = `d161_bulk_picker_revoke:${requestId}`;
      const existing = this.state.storage.sql.exec<{ value_json: string | null }>(
        "SELECT value_json FROM app_config WHERE key = ? LIMIT 1",
        configKey,
      ).toArray()[0];
      if (existing?.value_json) {
        try {
          const replay = JSON.parse(String(existing.value_json)) as Record<string, unknown>;
          return response({ ...replay, idempotent_replay: true });
        } catch {
          return response({ error: "bulk_revoke_state_corrupt" }, 500);
        }
      }

      type BulkTarget = {
        user_id: string;
        firebase_uid: string;
        previous_generation: number;
        revoked_generation: number;
      };
      const targets: BulkTarget[] = [];
      const at = new Date().toISOString();
      this.state.storage.transactionSync(() => {
        const rows = this.state.storage.sql.exec<{
          user_id: string;
          firebase_uid: string | null;
          android_session_generation: number;
        }>(
          `SELECT user_id, firebase_uid, android_session_generation
             FROM users
            WHERE role = 'PICKER'
              AND status = 'ACTIVE'
              AND firebase_uid IS NOT NULL
              AND firebase_uid <> ''
              AND android_session_generation > 0
              AND android_session_device_id IS NOT NULL
              AND android_session_device_id <> ''
            ORDER BY user_id ASC
            LIMIT 2000`,
        ).toArray();

        for (const row of rows) {
          const previousGeneration = Math.max(1, Number(row.android_session_generation || 0));
          const nextGeneration = previousGeneration + 1;
          this.state.storage.sql.exec(
            `UPDATE users
                SET android_session_generation = ?,
                    android_session_device_id = NULL,
                    android_session_started_at = NULL,
                    updated_at = CURRENT_TIMESTAMP
              WHERE user_id = ? AND android_session_generation = ?`,
            nextGeneration,
            row.user_id,
            previousGeneration,
          );
          this.state.storage.sql.exec(
            "UPDATE fcm_devices SET enabled = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND platform = 'ANDROID'",
            row.user_id,
          );
          this.state.storage.sql.exec("DELETE FROM presence_sessions WHERE user_id = ?", row.user_id);
          targets.push({
            user_id: row.user_id,
            firebase_uid: String(row.firebase_uid || ""),
            previous_generation: previousGeneration,
            revoked_generation: nextGeneration,
          });
        }

        const result = {
          status: "bulk_picker_android_sessions_revoked",
          request_id: requestId,
          issued_by_user_id: issuedByUserId,
          affected: targets.length,
          targets,
          applied_at: at,
        };
        this.state.storage.sql.exec(
          `INSERT INTO app_config (key, value_json, updated_at, updated_by)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(key) DO NOTHING`,
          configKey,
          JSON.stringify(result),
          at,
          issuedByUserId,
        );
      });

      return response({
        status: "bulk_picker_android_sessions_revoked",
        request_id: requestId,
        issued_by_user_id: issuedByUserId,
        affected: targets.length,
        targets,
        applied_at: at,
        idempotent_replay: false,
      });
    }

    if (request.method === "PUT" && url.pathname === "/auth/revoke-android-session") {
      const body = (await request.json()) as {
        user_id?: string;
        firebase_uid?: string;
        revoked_generation?: number;
        force_current?: boolean;
        strict_generation?: boolean;
        request_id?: string;
        issued_by_user_id?: string;
      };
      const userId = String(body.user_id || "").trim();
      const firebaseUid = String(body.firebase_uid || "").trim();
      const requestedGeneration = Math.max(0, Math.trunc(Number(body.revoked_generation || 0)));
      const forceCurrent = body.force_current === true;
      const strictGeneration = body.strict_generation === true;
      const requestId = String(body.request_id || "").trim();
      const issuedByUserId = String(body.issued_by_user_id || "").trim();
      if (!userId || !firebaseUid || requestedGeneration <= 0) {
        return response({ error: "invalid_input" }, 400);
      }
      if (requestId && !/^[A-Za-z0-9._:-]{8,160}$/.test(requestId)) {
        return response({ error: "invalid_single_revoke_request" }, 400);
      }
      if (requestId && !/^[A-Za-z0-9._:-]{1,180}$/.test(issuedByUserId)) {
        return response({ error: "invalid_single_revoke_actor" }, 400);
      }

      if (strictGeneration && (forceCurrent || !requestId || !Number.isSafeInteger(body.revoked_generation) ||
          requestedGeneration >= Number.MAX_SAFE_INTEGER)) return response({ error: "invalid_strict_revoke" }, 400);
      const commandKey = requestId ? `d161_single_picker_revoke:${requestId}` : "";
      if (commandKey) {
        const existing = this.state.storage.sql.exec<{ value_json: string | null }>(
          "SELECT value_json FROM app_config WHERE key = ? LIMIT 1",
          commandKey,
        ).toArray()[0];
        if (existing?.value_json) {
          try {
            const replay = JSON.parse(String(existing.value_json)) as Record<string, unknown>;
            if (
              String(replay.user_id || "") !== userId ||
              String(replay.firebase_uid || "") !== firebaseUid ||
              (strictGeneration && (Number(replay.previous_generation) !== requestedGeneration ||
                String(replay.issued_by_user_id || "") !== issuedByUserId))
            ) {
              return response({ error: "single_revoke_request_conflict" }, 409);
            }
            return response({ ...replay, idempotent_replay: true });
          } catch {
            return response({ error: "single_revoke_state_corrupt" }, 500);
          }
        }
      }

      const current = this.state.storage.sql.exec<{
        firebase_uid: string | null;
        android_session_generation: number;
        android_session_started_at: string | null;
        role: string;
        base_role: string;
        status: string;
      }>(
        "SELECT firebase_uid, android_session_generation, android_session_started_at, role, base_role, status FROM users WHERE user_id = ? LIMIT 1",
        userId,
      ).toArray()[0];
      if (!current || String(current.firebase_uid || "") !== firebaseUid) {
        return response({ error: "picker_session_not_found" }, 404);
      }

      const currentGeneration = Number(current.android_session_generation || 0);
      if (strictGeneration && (currentGeneration !== requestedGeneration || !current.android_session_started_at ||
          current.role !== "PICKER" || current.base_role !== "PICKER" || current.status !== "ACTIVE"))
        return response({ error: "strict_picker_session_changed" }, 409);
      if (!forceCurrent && currentGeneration > requestedGeneration) {
        return response({
          status: "android_session_already_superseded",
          user_id: userId,
          firebase_uid: firebaseUid,
          previous_generation: currentGeneration,
          revoked_generation: currentGeneration,
          ...(requestId ? { request_id: requestId, issued_by_user_id: issuedByUserId, idempotent_replay: false } : {}),
        });
      }

      // D161 single-kick repair: server session generation is authoritative.
      // Do not send the former D144 compatibility picker_command/CALL_SPECIALIST
      // push here: vc97 interprets that command as a locked specialist overlay.
      // Current clients are converged by the existing picker_session_controls
      // generation fence only after this authoritative mutation succeeds.
      const nextGeneration = Math.max(currentGeneration, requestedGeneration) + 1;
      const appliedAt = new Date().toISOString();
      const result = {
        status: "android_session_revoked",
        user_id: userId,
        firebase_uid: firebaseUid,
        previous_generation: currentGeneration,
        revoked_generation: nextGeneration,
        ...(requestId
          ? {
              request_id: requestId,
              issued_by_user_id: issuedByUserId,
              applied_at: appliedAt,
              idempotent_replay: false,
            }
          : {}),
      };

      this.state.storage.transactionSync(() => {
        this.state.storage.sql.exec(
          `UPDATE users
              SET android_session_generation = ?,
                  android_session_device_id = NULL,
                  android_session_started_at = NULL,
                  updated_at = CURRENT_TIMESTAMP
            WHERE user_id = ? AND firebase_uid = ?`,
          nextGeneration,
          userId,
          firebaseUid,
        );
        this.state.storage.sql.exec(
          "UPDATE fcm_devices SET enabled = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND platform = 'ANDROID'",
          userId,
        );
        if (strictGeneration) {
          this.state.storage.sql.exec("DELETE FROM presence_sessions WHERE user_id = ? AND client_type = 'ANDROID'", userId);
        } else {
          this.state.storage.sql.exec("DELETE FROM presence_sessions WHERE user_id = ?", userId);
        }
        if (commandKey) {
          this.state.storage.sql.exec(
            `INSERT INTO app_config (key, value_json, updated_at, updated_by)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(key) DO NOTHING`,
            commandKey,
            JSON.stringify(result),
            appliedAt,
            issuedByUserId,
          );
        }
      });
      return response(result);
    }

    // E185: short-lived server-stored command authority. Firestore notification
    // is only a wake-up hint; recipients must claim this one-time record.
    if (request.method === "PUT" && url.pathname === "/agent-remote/issue") {
      const body = (await request.json()) as {
        command_id?: string; target_agent_id?: string; action?: string;
        target_agent_user_id?: string; issued_by_user_id?: string;
      };
      const commandId = String(body.command_id || "").trim();
      const target = String(body.target_agent_id || "").trim();
      const actor = String(body.issued_by_user_id || "").trim();
      const targetUser = String(body.target_agent_user_id || "").trim();
      const action = String(body.action || "");
      if (!/^[a-f0-9-]{36}$/.test(commandId) ||
          !/^[A-Za-z0-9._:-]{8,160}$/.test(target) ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(actor) ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(targetUser) ||
          !["LOGOUT_USER", "EXIT_AGENT"].includes(action))
        return response({ error: "INVALID_AGENT_CONTROL" }, 400);
      const now = Date.now();
      const record = {
        command_id: commandId, target_agent_id: target, target_agent_user_id: targetUser, action,
        issued_by_user_id: actor, expires_at_ms: now + 90_000,
        status: "ISSUED",
      };
      this.state.storage.sql.exec(
        "INSERT INTO app_config(key, value_json, updated_by) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING",
        "d173_agent_remote:" + commandId, JSON.stringify(record), actor,
      );
      return response({ status: "issued", command_id: commandId, expires_at_ms: record.expires_at_ms });
    }

    if (request.method === "PUT" && url.pathname === "/agent-remote/claim") {
      const body = (await request.json()) as {
        command_id?: string; agent_instance_id?: string; claimant_user_id?: string;
      };
      const commandId = String(body.command_id || "").trim();
      const agentId = String(body.agent_instance_id || "").trim();
      const claimant = String(body.claimant_user_id || "").trim();
      if (!/^[a-f0-9-]{36}$/.test(commandId) ||
          !/^[A-Za-z0-9._:-]{8,160}$/.test(agentId) ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(claimant))
        return response({ error: "INVALID_AGENT_CLAIM" }, 400);
      const key = "d173_agent_remote:" + commandId;
      const stored = this.state.storage.sql.exec<{ value_json: string }>(
        "SELECT value_json FROM app_config WHERE key = ? LIMIT 1", key,
      ).toArray()[0];
      if (!stored) return response({ error: "AGENT_COMMAND_NOT_FOUND" }, 404);
      let command: {
        command_id: string; target_agent_id: string; action: string;
        issued_by_user_id: string; target_agent_user_id: string;
        expires_at_ms: number; status: string;
      };
      try { command = JSON.parse(stored.value_json) as typeof command; }
      catch { return response({ error: "AGENT_COMMAND_CORRUPT" }, 500); }
      if (command.target_agent_id !== agentId || command.command_id !== commandId ||
          command.target_agent_user_id.toLowerCase() !== claimant.toLowerCase())
        return response({ error: "AGENT_COMMAND_WRONG_TARGET" }, 403);
      if (command.expires_at_ms <= Date.now() || command.status !== "ISSUED")
        return response({ error: "AGENT_COMMAND_EXPIRED_OR_CONSUMED" }, 409);
      command.status = "CLAIMED";
      this.state.storage.sql.exec(
        "UPDATE app_config SET value_json = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?",
        JSON.stringify(command), key,
      );
      return response({ status: "authorized", action: command.action, command_id: commandId });
    }

    // E185: server-authoritative, generation-fenced logout of one Web session.
    // Only the Worker may invoke this private DO route after Agent reauthentication.
    if (request.method === "PUT" && url.pathname === "/auth/revoke-web-session") {
      const body = (await request.json()) as {
        user_id?: string; expected_generation?: number; issued_by_user_id?: string;
      };
      const userId = String(body.user_id || "").trim();
      const actor = String(body.issued_by_user_id || "").trim();
      const expected = Math.trunc(Number(body.expected_generation || 0));
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(userId) ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(actor) || expected < 1) {
        return response({ error: "INVALID_WEB_KICK_REQUEST" }, 400);
      }
      const current = this.state.storage.sql.exec<{
        generation: number; device_id: string | null;
      }>("SELECT web_session_generation AS generation, web_session_device_id AS device_id FROM users WHERE user_id = ? AND status = 'ACTIVE' LIMIT 1",
        userId).toArray()[0];
      if (!current || !current.device_id || Number(current.generation) !== expected) {
        return response({ error: "WEB_SESSION_CHANGED_OR_ENDED" }, 409);
      }
      this.state.storage.sql.exec(
        `UPDATE users SET web_session_generation = web_session_generation + 1,
            web_session_device_id = NULL, web_session_started_at = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ? AND web_session_generation = ? AND web_session_device_id = ?`,
        userId, expected, current.device_id,
      );
      return response({ status: "web_session_revoked", revoked_generation: expected, user_id: userId });
    }

    if (request.method === "PUT" && url.pathname === "/auth/end-session") {
      const body = (await request.json()) as {
        user_id?: string;
        channel?: string;
        generation?: number;
        device_id?: string;
      };
      const userId = String(body.user_id || "").trim();
      const channel = String(body.channel || "").trim().toUpperCase();
      const deviceId = String(body.device_id || "").trim().slice(0, 160);
      const generation = Number(body.generation || 0);
      if (!userId || !["WEB", "ANDROID"].includes(channel) || !deviceId || !Number.isFinite(generation) || generation <= 0) {
        return response({ error: "invalid_input" }, 400);
      }
      const prefix = channel === "WEB" ? "web" : "android";
      this.state.storage.sql.exec(
        `UPDATE users
            SET ${prefix}_session_device_id = NULL,
                ${prefix}_session_started_at = NULL,
                updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ?
            AND ${prefix}_session_generation = ?
            AND ${prefix}_session_device_id = ?`,
        userId,
        Math.trunc(generation),
        deviceId,
      );
      return response({ status: "ended", channel });
    }

    if (request.method === "PUT" && url.pathname === "/auth/firebase-password-ready") {
      const body = (await request.json()) as { user_id?: string; firebase_uid?: string };
      const userId = String(body.user_id || "").trim();
      const uid = String(body.firebase_uid || "").trim();
      if (!userId || !uid) return response({ error: "invalid_input" }, 400);
      this.state.storage.sql.exec(
        `UPDATE users
            SET firebase_uid = ?,
                firebase_password_ready = 1,
                updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ?`,
        uid,
        userId,
      );
      return response({ status: "firebase_password_ready" });
    }

    if (request.method === "PUT" && url.pathname === "/auth/set-email") {
      const body = (await request.json()) as { user_id?: string; auth_email?: string };
      const userId = String(body.user_id || "").trim();
      const email = String(body.auth_email || "").trim().toLowerCase();
      if (!userId || !email) return response({ error: "invalid_input" }, 400);
      this.state.storage.sql.exec(
        "UPDATE users SET auth_email = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?",
        email,
        userId,
      );
      return response({ status: "email_saved", user: this.getUserById(userId) });
    }

    if (request.method === "PUT" && url.pathname === "/auth/link-firebase-uid") {
      const body = (await request.json()) as { user_id?: string; firebase_uid?: string };
      if (!body.user_id || !body.firebase_uid) return response({ error: "invalid_input" }, 400);
      this.state.storage.sql.exec(
        `UPDATE users SET firebase_uid = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`,
        body.firebase_uid,
        body.user_id,
      );
      return response({ status: "linked" });
    }

    if (request.method === "PUT" && url.pathname === "/auth/root-role-override") {
      const body = (await request.json()) as { user_id?: string; role?: string };
      const userId = String(body.user_id || "").trim();
      const nextRole = String(body.role || "").trim().toUpperCase();
      if (!userId || !["ROOT", "ADMIN", "PICKPACK_ADMIN", "REPORTER", "PICKER"].includes(nextRole)) {
        return response({ error: "invalid_input" }, 400);
      }
      const base = this.state.storage.sql.exec<{ role: string }>(
        "SELECT role FROM users WHERE user_id = ? LIMIT 1",
        userId,
      ).toArray()[0];
      if (!base || String(base.role) !== "ROOT") return response({ error: "root_only" }, 403);
      this.state.storage.sql.exec(
        "UPDATE users SET role_override = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?",
        nextRole === "ROOT" ? null : nextRole,
        userId,
      );
      return response({ user: this.getUserByUsername(userId) });
    }

    if (request.method === "PUT" && url.pathname === "/auth/retire-static-password") {
      const body = (await request.json()) as { user_id?: string };
      const userId = String(body.user_id || "").trim();
      if (!userId) return response({ error: "invalid_input" }, 400);
      const user = this.getUserById(userId);
      if (!user) return response({ error: "user_not_found" }, 404);
      const employee = String(user.employee_code || "").trim().toLowerCase();
      const id = String(user.user_id || "").trim().toLowerCase();
      const tail = id.includes(":") ? id.split(":").pop() || "" : "";
      const login = [employee, id, tail].find((value) =>
        value === "root" || value === "admin" || value === "tamnv2" || value === "vps") || "";
      const vpsRoleAllowed = (user.role === "ADMIN" && user.base_role === "ADMIN") ||
        (user.role === "PICKPACK_ADMIN" && user.base_role === "PICKPACK_ADMIN");
      if (!login || (login === "vps" && !vpsRoleAllowed)) {
        return response({ error: "privileged_one_time_account_required" }, 403);
      }
      this.state.storage.sql.exec(
        `UPDATE users
            SET password_salt = NULL,
                password_hash = NULL,
                password_changed_at = CURRENT_TIMESTAMP,
                firebase_password_ready = 1,
                firebase_agent_ready = CASE WHEN role = 'ADMIN' THEN 1 ELSE firebase_agent_ready END,
                updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ?`,
        userId,
      );
      return response({ status: "static_password_retired", user: this.getUserById(userId) });
    }

    if (request.method === "PUT" && url.pathname === "/auth/set-password") {
      const body = (await request.json()) as { user_id?: string; password_salt?: string; password_hash?: string };
      if (!body.user_id || !body.password_salt || !body.password_hash) return response({ error: "invalid_input" }, 400);
      this.state.storage.sql.exec(
        `UPDATE users
            SET password_salt = ?,
                password_hash = ?,
                password_changed_at = CURRENT_TIMESTAMP,
                session_generation = COALESCE(session_generation, 0) + 1,
                session_started_at = CURRENT_TIMESTAMP,
                web_session_generation = COALESCE(web_session_generation, 0) + 1,
                web_session_device_id = NULL,
                web_session_started_at = NULL,
                android_session_generation = COALESCE(android_session_generation, 0) + 1,
                android_session_device_id = NULL,
                android_session_started_at = NULL,
                firebase_password_ready = 0,
                firebase_agent_ready = CASE WHEN role = 'ADMIN' THEN 0 ELSE firebase_agent_ready END,
                updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ?`,
        body.password_salt,
        body.password_hash,
        body.user_id,
      );
      return response({ status: "password_saved" });
    }

    if (request.method === "GET" && url.pathname === "/config/hr-source") {
      const rows = this.state.storage.sql.exec<{
        sheet_id: string; sheet_url: string; tab_name: string; mnv_header: string; full_name_header: string; contractor_header: string;
        header_row: number; data_row_count: number; verified_at: string; updated_at: string;
      }>(
        `SELECT sheet_id, sheet_url, tab_name, mnv_header, full_name_header, contractor_header,
                header_row, data_row_count, verified_at, updated_at
           FROM hr_source_config WHERE id = 1`,
      ).toArray();
      return response({ configured: rows.length === 1, source: rows[0] ?? null });
    }

    if (request.method === "PUT" && url.pathname === "/config/hr-source") {
      const body = (await request.json()) as {
        sheet_id: string; sheet_url: string; tab_name: string; mnv_header: string; full_name_header: string; contractor_header: string;
        header_row: number; data_row_count: number; verified_at: string; updated_by?: string;
      };
      this.state.storage.sql.exec(
        `INSERT INTO hr_source_config (
           id, sheet_id, sheet_url, tab_name, mnv_header, full_name_header, contractor_header,
           header_row, data_row_count, verified_at, updated_at, updated_by
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
         ON CONFLICT(id) DO UPDATE SET
           sheet_id = excluded.sheet_id,
           sheet_url = excluded.sheet_url,
           tab_name = excluded.tab_name,
           mnv_header = excluded.mnv_header,
           full_name_header = excluded.full_name_header,
           contractor_header = excluded.contractor_header,
           header_row = excluded.header_row,
           data_row_count = excluded.data_row_count,
           verified_at = excluded.verified_at,
           updated_at = CURRENT_TIMESTAMP,
           updated_by = excluded.updated_by`,
        body.sheet_id, body.sheet_url, body.tab_name, body.mnv_header, body.full_name_header, body.contractor_header,
        body.header_row, body.data_row_count, body.verified_at, body.updated_by ?? null,
      );
      return response({ status: "saved" });
    }

    if (request.method === "GET" && url.pathname === "/config/d161-hr-watch") {
      const row = this.state.storage.sql.exec<{ value_json: string }>(
        "SELECT value_json FROM app_config WHERE key = 'd161_hr_drive_watch' LIMIT 1",
      ).toArray()[0];
      let watch: Record<string, unknown> | null = null;
      try { watch = row?.value_json ? JSON.parse(row.value_json) as Record<string, unknown> : null; } catch { watch = null; }
      return response({ configured: Boolean(watch), watch });
    }

    if (request.method === "PUT" && url.pathname === "/config/d161-hr-watch") {
      let body: Record<string, unknown> = {};
      try { body = (await request.json()) as Record<string, unknown>; } catch { return response({ error: "INVALID_JSON" }, 400); }
      const sheetId = String(body.sheet_id || "").trim();
      const channelId = String(body.channel_id || "").trim();
      const resourceId = String(body.resource_id || "").trim();
      const channelToken = String(body.channel_token || "").trim();
      const expiresAtMs = Math.trunc(Number(body.expires_at_ms || 0));
      if (
        !/^[A-Za-z0-9_-]{10,200}$/.test(sheetId) ||
        !/^[A-Za-z0-9-]{16,100}$/.test(channelId) ||
        !/^[A-Za-z0-9_-]{8,220}$/.test(resourceId) ||
        !/^[a-f0-9]{32,128}$/.test(channelToken) ||
        expiresAtMs <= Date.now()
      ) return response({ error: "INVALID_HR_WATCH_STATE" }, 400);
      const payload = {
        sheet_id: sheetId,
        channel_id: channelId,
        resource_id: resourceId,
        channel_token: channelToken,
        expires_at_ms: expiresAtMs,
        registered_at: String(body.registered_at || new Date().toISOString()).slice(0, 40),
      };
      this.state.storage.sql.exec(
        `INSERT INTO app_config (key, value_json, updated_at, updated_by)
         VALUES ('d161_hr_drive_watch', ?, CURRENT_TIMESTAMP, 'system:d161-hr-watch')
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP, updated_by = excluded.updated_by`,
        JSON.stringify(payload),
      );
      return response({ status: "saved", watch: payload });
    }

    if (request.method === "GET" && url.pathname === "/config/d161-hr-sync") {
      const row = this.state.storage.sql.exec<{ value_json: string }>(
        "SELECT value_json FROM app_config WHERE key = 'd161_hr_sync_state' LIMIT 1",
      ).toArray()[0];
      let sync: Record<string, unknown> | null = null;
      try { sync = row?.value_json ? JSON.parse(row.value_json) as Record<string, unknown> : null; } catch { sync = null; }
      return response({ configured: Boolean(sync), sync });
    }

    if (request.method === "PUT" && url.pathname === "/config/d161-hr-sync") {
      let body: Record<string, unknown> = {};
      try { body = (await request.json()) as Record<string, unknown>; } catch { return response({ error: "INVALID_JSON" }, 400); }
      const encoded = JSON.stringify(body);
      if (!encoded || encoded.length > 24_000) return response({ error: "INVALID_HR_SYNC_STATE" }, 400);
      this.state.storage.sql.exec(
        `INSERT INTO app_config (key, value_json, updated_at, updated_by)
         VALUES ('d161_hr_sync_state', ?, CURRENT_TIMESTAMP, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP, updated_by = excluded.updated_by`,
        encoded,
        String(body.updated_by || "system:d161-hr-watch").slice(0, 180),
      );
      return response({ status: "saved" });
    }

    if (request.method === "POST" && url.pathname === "/config/d161-hr-snapshot-claim") {
      let body: { fingerprint?: string } = {};
      try { body = (await request.json()) as { fingerprint?: string }; } catch { return response({ error: "INVALID_JSON" }, 400); }
      const fingerprint = String(body.fingerprint || "").trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(fingerprint)) return response({ error: "INVALID_HR_SOURCE_FINGERPRINT" }, 400);
      const key = `d161_hr_snapshot:${fingerprint}`;
      const existing = this.state.storage.sql.exec<{ value_json: string }>(
        "SELECT value_json FROM app_config WHERE key = ? LIMIT 1",
        key,
      ).toArray()[0];
      if (existing) return response({ claimed: false, fingerprint, idempotent_replay: true });
      const at = new Date().toISOString();
      this.state.storage.sql.exec(
        `INSERT INTO app_config (key, value_json, updated_at, updated_by)
         VALUES (?, ?, ?, 'system:d161-hr-watch') ON CONFLICT(key) DO NOTHING`,
        key,
        JSON.stringify({ fingerprint, claimed_at: at }),
        at,
      );
      return response({ claimed: true, fingerprint, claimed_at: at, idempotent_replay: false });
    }

    const operationalV2 = await handleOperationalV2CoreRequest(this.state, request);
    if (operationalV2) return operationalV2;

    const d167Report = await handleD167AreaReportCoreRequest(this.state, request);
    if (d167Report) return d167Report;

    const d167Sku = await handleD167SkuCoreRequest(this.state, request);
    if (d167Sku) return d167Sku;

    const skuImport = await handleSkuImportCoreRequest(this.state, request);
    if (skuImport) return skuImport;
    const fullReplace = await handleD167WebFullReplace(this.state, request);
    if (fullReplace) return fullReplace;

    const archive = await handleArchiveCoreRequest(this.state, request);
    if (archive) return archive;

    const userManagement = await handleUserManagementCoreRequest(this.state, request);
    if (userManagement) return userManagement;

    const notifications = await handleNotificationCoreRequest(this.state, request);
    if (notifications) return notifications;

    const systemReset = await handleSystemResetCoreRequest(this.state, request);
    if (systemReset) return systemReset;

    const authRecovery = await handleAuthRecoveryCoreRequest(this.state, request);
    if (authRecovery) return authRecovery;

    const systemMetrics = await handleSystemMetricsCoreRequest(this.state, request);
    if (systemMetrics) return systemMetrics;

    const runtimeLogs = await handleRuntimeLogCoreRequest(this.state, request, this.env);
    if (runtimeLogs) return runtimeLogs;

    const privilegedAuth = await handlePrivilegedAuthCoreRequest(this.state, request);
    if (privilegedAuth) return privilegedAuth;

    const launcherPassword = await handleLauncherPasswordCoreRequest(this.state, request);
    if (launcherPassword) return launcherPassword;

    const obppResponse = await handleObppCoreRequest(this.state, request);
    if (obppResponse) return obppResponse;

    const pdaManagerRelay = await handlePdaManagerRelay(this.state, request, this.pickerRevokeHooks());
    if (pdaManagerRelay) return pdaManagerRelay;

    const pdaRegistry = await handlePdaRegistryCoreRequest(this.state, request);
    if (pdaRegistry) return pdaRegistry;

    const readModel = await handleReadModelCoreRequest(
      this.state,
      request,
      async () => { /* D134: socket connect does not mutate Picker presence. */ },
    );
    if (readModel) return readModel;

    const business = await handleBusinessRequest(this.state, request);
    if (business) return business;

    return response({ error: "not_found" }, 404);
    } finally {
      // One durable event per completed DO operation, even on handled errors.
      // Diagnostic exceptions must not replace the original business response.
      try {
        recordD167DoRequest(this.state, request.method, url.pathname,
          Math.max(0, Date.now() - startedAtMs));
      } catch { /* telemetry never interrupts a Picker/Reporter/D172 action */ }
    }
  }
}
