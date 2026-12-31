import { d166MeasuredSqlRows, recordD173AckShape } from "./d166-sql-usage";
import {
  initializeSlaAutomationSchema,
  readOperationalSlaConfig,
  scheduleNextOperationalAlarm,
  slaAutomationReadiness,
  validateOperationalSlaConfig,
  type OperationalSlaConfig,
} from "./sla-automation";

type SqlRow = Record<string, SqlStorageValue>;

type Actor = {
  user_id: string;
  employee_code: string | null;
  role?: "PICKER" | "REPORTER" | "ADMIN" | "PICKPACK_ADMIN" | "ROOT";
  display_name?: string;
};

type SlaConfig = OperationalSlaConfig;

type RealtimeRole = "PICKER" | "REPORTER" | "ADMIN" | "PICKPACK_ADMIN" | "ROOT";

const SLA_CONFIG_KEY = "operational_sla_v1";
const OPERATIONAL_SCHEMA_KEY = "operational_v2_schema_version";
const REALTIME_STREAM_EPOCH_KEY = "realtime_stream_epoch_v1";
export const OPERATIONAL_V2_SCHEMA_VERSION = 7;
const MAX_DELTA_LIMIT = 200;
const APP_TODAY_OPEN_SCOPE = "APP_TODAY_OPEN";
const BUSINESS_TIMEZONE_OFFSET_MS = 7 * 60 * 60 * 1000;

function appTodayStartIso(nowMs = Date.now()): string {
  const local = new Date(nowMs + BUSINESS_TIMEZONE_OFFSET_MS);
  const localMidnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return new Date(localMidnightAsUtc - BUSINESS_TIMEZONE_OFFSET_MS).toISOString();
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

type D173ViewPayload = Record<string, unknown>;
type D173ViewCapture = (payload: D173ViewPayload) => void;
type D173CounterReuse = {
  queue_total?: number;
  overdue_total?: number;
  recent?: { from: string; to: string; has_stock: number; skip_allowed: number; withdrawn: number; automatic_skipped?: number };
};

function capturedView(payload: D173ViewPayload, capture?: D173ViewCapture, status = 200): Response {
  capture?.(payload);
  return json(payload, status);
}

function hasColumn(state: DurableObjectState, tableName: string, columnName: string): boolean {
  return state.storage.sql
    .exec<{ name: string }>(`PRAGMA table_info(${tableName})`)
    .toArray()
    .some((row) => row.name === columnName);
}

function hasSqlObject(state: DurableObjectState, type: "table" | "trigger" | "index", name: string): boolean {
  return Boolean(first(
    state.storage.sql
      .exec<SqlRow>("SELECT name FROM sqlite_master WHERE type = ? AND name = ? LIMIT 1", type, name)
      .toArray(),
  ));
}

function storedOperationalSchemaVersion(state: DurableObjectState): number {
  const row = first(
    state.storage.sql
      .exec<SqlRow>("SELECT value FROM schema_meta WHERE key = ? LIMIT 1", OPERATIONAL_SCHEMA_KEY)
      .toArray(),
  );
  const value = Number(row?.value || 0);
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function readRealtimeStreamEpoch(state: DurableObjectState): string {
  const row = first(
    state.storage.sql
      .exec<SqlRow>("SELECT value_json FROM app_config WHERE key = ? LIMIT 1", REALTIME_STREAM_EPOCH_KEY)
      .toArray(),
  );
  if (!row?.value_json) return "";
  try {
    const parsed = JSON.parse(String(row.value_json)) as { epoch?: unknown };
    return String(parsed.epoch || "").trim();
  } catch {
    return "";
  }
}

function ensureRealtimeStreamEpoch(state: DurableObjectState): string {
  const existing = readRealtimeStreamEpoch(state);
  if (existing) return existing;
  const epoch = crypto.randomUUID();
  const at = new Date().toISOString();
  state.storage.sql.exec(
    `INSERT INTO app_config (key, value_json, updated_at, updated_by)
     VALUES (?, ?, ?, NULL)
     ON CONFLICT(key) DO UPDATE SET
       value_json = CASE
         WHEN app_config.value_json IS NULL OR app_config.value_json = '' THEN excluded.value_json
         ELSE app_config.value_json
       END,
       updated_at = CASE
         WHEN app_config.value_json IS NULL OR app_config.value_json = '' THEN excluded.updated_at
         ELSE app_config.updated_at
       END`,
    REALTIME_STREAM_EPOCH_KEY,
    JSON.stringify({ epoch }),
    at,
  );
  return readRealtimeStreamEpoch(state) || epoch;
}

export function realtimeStreamMetadata(state: DurableObjectState): {
  stream_epoch: string;
  latest_seq: number;
  retained_from_seq: number;
} {
  const row = first(
    state.storage.sql
      .exec<SqlRow>(
        "SELECT COALESCE((SELECT MIN(seq) FROM realtime_events),0) AS retained_from_seq, COALESCE((SELECT MAX(seq) FROM realtime_events),0) AS latest_seq",
      )
      .toArray(),
  ) || {};
  return {
    stream_epoch: readRealtimeStreamEpoch(state),
    latest_seq: Number(row.latest_seq || 0),
    retained_from_seq: Number(row.retained_from_seq || 0),
  };
}

const DISPLAYED_COUNT_BACKFILL_KEY = "batch_summaries_displayed_count_backfill_v1";

export function operationalV2Readiness(state: DurableObjectState): {
  ready: boolean;
  schema_version: number;
  expected_schema_version: number;
} {
  const schemaVersion = storedOperationalSchemaVersion(state);
  const displayedBackfilled = Boolean(
    first(
      state.storage.sql
        .exec<SqlRow>("SELECT value FROM schema_meta WHERE key = ? LIMIT 1", DISPLAYED_COUNT_BACKFILL_KEY)
        .toArray(),
    )?.value,
  );
  const ready =
    schemaVersion >= OPERATIONAL_V2_SCHEMA_VERSION &&
    displayedBackfilled &&
    hasColumn(state, "report_batches", "version") &&
    hasColumn(state, "report_batches", "previous_batch_id") &&
    hasColumn(state, "report_batches", "last_report_at") &&
    hasColumn(state, "batch_summaries", "displayed_count") &&
    hasSqlObject(state, "table", "realtime_events") &&
    hasSqlObject(state, "table", "result_acknowledgements") &&
    hasSqlObject(state, "table", "result_event_snapshots") &&
    hasSqlObject(state, "table", "notification_delivery_attempts") &&
    hasSqlObject(state, "table", "batch_summaries") &&
    hasSqlObject(state, "trigger", "trg_d165_summary_ticket_insert") &&
    hasSqlObject(state, "trigger", "trg_d165_summary_ticket_update") &&
    hasSqlObject(state, "trigger", "trg_d165_summary_ack_insert") &&
    hasSqlObject(state, "trigger", "trg_d165_summary_acknowledged") &&
    hasSqlObject(state, "trigger", "trg_d165_summary_displayed") &&
    slaAutomationReadiness(state) &&
    Boolean(readRealtimeStreamEpoch(state)) &&
    hasSqlObject(state, "trigger", "trg_v2_report_event_stream") &&
    hasSqlObject(state, "trigger", "trg_v2_result_ack_targets") &&
    hasSqlObject(state, "trigger", "trg_v2_ticket_auto_skip_ack_target") &&
    hasSqlObject(state, "trigger", "trg_v2_ticket_auto_skip_version");
  return {
    ready,
    schema_version: schemaVersion,
    expected_schema_version: OPERATIONAL_V2_SCHEMA_VERSION,
  };
}

function first<T extends SqlRow>(rows: T[]): T | null {
  return rows[0] ?? null;
}

function readSlaConfig(state: DurableObjectState): SlaConfig | null {
  return readOperationalSlaConfig(state);
}

function slaState(firstReportAt: string, config: SlaConfig | null, nowMs = Date.now()): { state: string; waiting_minutes: number } {
  const firstMs = Date.parse(firstReportAt);
  const waitingMinutes = Number.isFinite(firstMs) ? Math.max(0, Math.floor((nowMs - firstMs) / 60_000)) : 0;
  if (!config) return { state: "UNCONFIGURED", waiting_minutes: waitingMinutes };
  if (config.escalation_enabled && waitingMinutes >= config.escalation_minutes) return { state: "ESCALATED", waiting_minutes: waitingMinutes };
  if (config.warning_enabled && waitingMinutes >= config.warning_minutes) return { state: "WARNING", waiting_minutes: waitingMinutes };
  return { state: "NORMAL", waiting_minutes: waitingMinutes };
}

function slaDeadlines(firstReportAt: string, config: SlaConfig | null): { warning_at: string | null; escalation_at: string | null } {
  const firstMs = Date.parse(firstReportAt);
  if (!config || !Number.isFinite(firstMs)) return { warning_at: null, escalation_at: null };
  return {
    warning_at: config.warning_enabled ? new Date(firstMs + config.warning_minutes * 60_000).toISOString() : null,
    escalation_at: config.escalation_enabled ? new Date(firstMs + config.escalation_minutes * 60_000).toISOString() : null,
  };
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(value || "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseJsonArray(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return Array.isArray(parsed) ? parsed.map((item) => String(item)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function currentBatchSnapshot(state: DurableObjectState, batchId: string): Record<string, unknown> | null {
  if (!batchId) return null;
  const row = first(
    d166MeasuredSqlRows<SqlRow>(state, "BATCH_SNAPSHOT",
      `SELECT b.batch_id, b.sku, b.product_name, b.status, b.first_report_at, b.last_report_at,
              b.resolved_at, b.updated_at, b.resolved_by_user_id, b.resolution, b.resolution_source, b.correction_deadline_at,
              b.auto_skip_deadline_at, b.version, p.batch_id AS previous_batch_id,
              p.resolved_at AS previous_resolved_at,
              COALESCE(resolver.display_name, '') AS resolved_by_display_name,
              COALESCE(resolver.employee_code, '') AS resolved_by_employee_code,
              COALESCE(s.total_ticket_count,
                (SELECT COUNT(*) FROM report_tickets t WHERE t.batch_id = b.batch_id)) AS total_ticket_count,
              COALESCE(s.waiting_picker_count,
                (SELECT COUNT(*) FROM report_tickets t WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NULL)) AS waiting_picker_count,
              COALESCE(s.overdue_picker_count,
                (SELECT COUNT(*) FROM report_tickets t WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NOT NULL)) AS overdue_picker_count,
              (SELECT COUNT(DISTINCT COALESCE(t.picker_user_id, t.picker_employee_code))
                 FROM report_tickets t WHERE t.batch_id = b.batch_id AND t.status = 'RESOLVED') AS resolved_picker_count,
              (SELECT COUNT(*) FROM report_tickets t WHERE t.batch_id = b.batch_id AND t.status = 'WITHDRAWN') AS withdrawn_ticket_count,
              (SELECT MIN(t.reported_at) FROM report_tickets t
                 WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NULL) AS earliest_ticket_at,
              (SELECT MIN(t.auto_skip_deadline_at) FROM report_tickets t
                 WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NULL) AS next_picker_auto_skip_at,
              (SELECT MIN(t.auto_skip_allowed_at) FROM report_tickets t
                 WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NOT NULL) AS first_overdue_at,
              (SELECT MAX(t.auto_skip_allowed_at) FROM report_tickets t
                 WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NOT NULL) AS latest_overdue_at,
              COALESCE(s.ack_target_count,
                (SELECT COUNT(DISTINCT a.target_user_id)
                   FROM result_acknowledgements a
                  WHERE a.batch_id = b.batch_id AND a.batch_version = b.version)) AS ack_target_count,
              COALESCE(s.acknowledged_count,
                (SELECT COUNT(DISTINCT a.target_user_id)
                   FROM result_acknowledgements a
                  WHERE a.batch_id = b.batch_id AND a.batch_version = b.version
                    AND a.acknowledged_at IS NOT NULL)) AS acknowledged_count,
              COALESCE(s.displayed_count,
                (SELECT COUNT(DISTINCT a.target_user_id) FROM result_acknowledgements a
                  WHERE a.batch_id = b.batch_id AND a.batch_version = b.version
                    AND (a.displayed_at IS NOT NULL OR a.acknowledged_at IS NOT NULL))) AS displayed_count
         FROM report_batches b
         LEFT JOIN batch_summaries s ON s.batch_id = b.batch_id
         LEFT JOIN report_batches p ON p.batch_id = b.previous_batch_id
          AND date(p.resolved_at, '+7 hours') = date(b.first_report_at, '+7 hours')
         LEFT JOIN users resolver ON resolver.user_id = b.resolved_by_user_id
        WHERE b.batch_id = ?
        LIMIT 1`,
      batchId,
    ),
  );
  if (!row) return null;

  const config = readSlaConfig(state);
  const firstReportAt = String(row.first_report_at || "");
  const previousResolvedAt = String(row.previous_resolved_at || "");
  const previousResolvedMs = Date.parse(previousResolvedAt);
  const firstReportMs = Date.parse(firstReportAt);
  const recurrenceMinutes =
    Number.isFinite(previousResolvedMs) && Number.isFinite(firstReportMs)
      ? Math.max(0, Math.round((firstReportMs - previousResolvedMs) / 60_000))
      : null;

  const resolvedStatus = String(row.status || "");
  if (resolvedStatus !== "PENDING") {
    // Result snapshots must carry the SAME server-authoritative edit eligibility
    // as the initial result list. This path feeds both Android and Web deltas.
    const correctionExpiryMs = Date.parse(String(row.correction_deadline_at || ""));
    const correctionAllowed = Boolean(
      config?.skip_to_stock_enabled &&
      (resolvedStatus === "HAS_STOCK" || resolvedStatus === "SKIP_ALLOWED") &&
      Number.isFinite(correctionExpiryMs) &&
      correctionExpiryMs > Date.now()
    );
    return {
      ...row,
      correction_allowed: correctionAllowed,
      affected_picker_count: resolvedStatus === "CLOSED"
        ? Number(row.withdrawn_ticket_count || 0)
        : Number(row.resolved_picker_count || 0),
      recurrence_minutes: recurrenceMinutes,
    };
  }

  const sla = slaState(firstReportAt, config);
  const deadlines = slaDeadlines(firstReportAt, config);
  return {
    ...row,
    correction_allowed: false,
    open_ticket_count: Number(row.waiting_picker_count || 0),
    affected_picker_count: Number(row.waiting_picker_count || 0),
    sla_state: sla.state,
    waiting_minutes: sla.waiting_minutes,
    warning_at: deadlines.warning_at,
    escalation_at: deadlines.escalation_at,
    auto_skip_enabled: Boolean(config?.auto_skip_enabled),
    auto_skip_mode: config?.auto_skip_mode || null,
    auto_skip_at: config?.auto_skip_enabled
      ? (config.auto_skip_mode === "FIRST_REPORT" ? (row.auto_skip_deadline_at || null) : (row.next_picker_auto_skip_at || null))
      : null,
    recurrence_minutes: recurrenceMinutes,
  };
}

function backfillResultEventSnapshots(state: DurableObjectState): void {
  const rows = state.storage.sql.exec<SqlRow>(
    `SELECT e.event_id, e.event_type, e.batch_id, e.payload_json, e.created_at,
            b.sku, b.product_name,
            COALESCE(
              (SELECT r.batch_version FROM realtime_events r WHERE r.event_id = e.event_id LIMIT 1),
              (SELECT MAX(a.batch_version) FROM result_acknowledgements a WHERE a.result_event_id = e.event_id),
              b.version,
              1
            ) AS batch_version
       FROM report_events e
       JOIN report_batches b ON b.batch_id = e.batch_id
       LEFT JOIN result_event_snapshots s ON s.result_event_id = e.event_id
      WHERE e.event_type IN ('BATCH_RESOLVED','BATCH_CORRECTED')
        AND s.result_event_id IS NULL
      ORDER BY e.created_at ASC, e.event_id ASC`,
  ).toArray();

  for (const row of rows) {
    const payload = parseJsonObject(row.payload_json);
    const resolution = row.event_type === "BATCH_CORRECTED"
      ? String(payload.to || "")
      : String(payload.resolution || "");
    if (!["HAS_STOCK", "SKIP_ALLOWED", "PENDING"].includes(resolution)) continue;
    state.storage.sql.exec(
      `INSERT OR IGNORE INTO result_event_snapshots (
         result_event_id, batch_id, batch_version, event_type, sku, product_name, resolution, result_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      String(row.event_id || ""),
      String(row.batch_id || ""),
      Number(row.batch_version || 1),
      String(row.event_type || ""),
      String(row.sku || ""),
      String(row.product_name || ""),
      resolution,
      String(row.created_at || ""),
      String(row.created_at || ""),
    );
  }
}

export function initializeOperationalV2Schema(state: DurableObjectState): void {
  if (operationalV2Readiness(state).ready) return;
  const sql = state.storage.sql;

  if (!hasColumn(state, "report_batches", "version")) {
    sql.exec("ALTER TABLE report_batches ADD COLUMN version INTEGER NOT NULL DEFAULT 1");
  }
  if (!hasColumn(state, "report_batches", "previous_batch_id")) {
    sql.exec("ALTER TABLE report_batches ADD COLUMN previous_batch_id TEXT");
  }
  if (!hasColumn(state, "report_batches", "last_report_at")) {
    sql.exec("ALTER TABLE report_batches ADD COLUMN last_report_at TEXT");
  }
  initializeSlaAutomationSchema(state);

  sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_report_batches_previous_batch ON report_batches(previous_batch_id);
    CREATE INDEX IF NOT EXISTS idx_report_batches_sku_resolved ON report_batches(sku, resolved_at);
    CREATE INDEX IF NOT EXISTS idx_report_batches_effective_recent
      ON report_batches(status, COALESCE(resolved_at, updated_at) DESC, batch_id DESC);
    CREATE INDEX IF NOT EXISTS idx_report_tickets_picker_user_reported
      ON report_tickets(picker_user_id, reported_at DESC);
    CREATE INDEX IF NOT EXISTS idx_report_tickets_picker_employee_reported
      ON report_tickets(picker_employee_code, reported_at DESC);
    CREATE INDEX IF NOT EXISTS idx_report_tickets_overdue_open
      ON report_tickets(batch_id, auto_skip_allowed_at, reported_at)
      WHERE status = 'OPEN' AND auto_skip_allowed_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS batch_summaries (
      batch_id TEXT PRIMARY KEY,
      total_ticket_count INTEGER NOT NULL DEFAULT 0,
      waiting_picker_count INTEGER NOT NULL DEFAULT 0,
      overdue_picker_count INTEGER NOT NULL DEFAULT 0,
      ack_target_count INTEGER NOT NULL DEFAULT 0,
      acknowledged_count INTEGER NOT NULL DEFAULT 0,
      displayed_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (batch_id) REFERENCES report_batches(batch_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_batch_summaries_waiting
      ON batch_summaries(waiting_picker_count, batch_id);
    CREATE INDEX IF NOT EXISTS idx_batch_summaries_overdue
      ON batch_summaries(overdue_picker_count, batch_id);

    CREATE TABLE IF NOT EXISTS realtime_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      batch_id TEXT,
      ticket_id TEXT,
      batch_version INTEGER,
      scopes_json TEXT NOT NULL,
      payload_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_realtime_events_created_at ON realtime_events(created_at);
    CREATE INDEX IF NOT EXISTS idx_realtime_events_batch_seq ON realtime_events(batch_id, seq);

    CREATE TABLE IF NOT EXISTS result_acknowledgements (
      result_event_id TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      batch_version INTEGER NOT NULL,
      target_user_id TEXT NOT NULL,
      received_at TEXT,
      displayed_at TEXT,
      acknowledged_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (result_event_id, target_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_result_ack_batch_version ON result_acknowledgements(batch_id, batch_version);
    CREATE INDEX IF NOT EXISTS idx_result_ack_target_open ON result_acknowledgements(target_user_id, acknowledged_at, created_at);
    CREATE INDEX IF NOT EXISTS idx_result_ack_batch_target_created
      ON result_acknowledgements(batch_id, target_user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS result_event_snapshots (
      result_event_id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      batch_version INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      sku TEXT NOT NULL,
      product_name TEXT NOT NULL,
      resolution TEXT NOT NULL CHECK (resolution IN ('HAS_STOCK','SKIP_ALLOWED','PENDING')),
      result_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_result_event_snapshots_batch_version
      ON result_event_snapshots(batch_id, batch_version);

    CREATE TABLE IF NOT EXISTS notification_delivery_attempts (
      attempt_id TEXT PRIMARY KEY,
      event_id TEXT,
      event_type TEXT NOT NULL,
      device_id TEXT,
      user_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('SENT','FAILED')),
      error_code TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notification_delivery_event
      ON notification_delivery_attempts(event_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_notification_delivery_device
      ON notification_delivery_attempts(device_id, created_at);
  `);

  // Ensure displayed_count exists on legacy batch_summaries before triggers reference it.
  if (!hasColumn(state, "batch_summaries", "displayed_count")) {
    sql.exec("ALTER TABLE batch_summaries ADD COLUMN displayed_count INTEGER NOT NULL DEFAULT 0");
  }

  sql.exec(`
    DROP TRIGGER IF EXISTS trg_d165_summary_batch_seed;
    CREATE TRIGGER trg_d165_summary_batch_seed
      AFTER INSERT ON report_batches
    BEGIN
      INSERT OR IGNORE INTO batch_summaries (batch_id, updated_at)
      VALUES (NEW.batch_id, NEW.updated_at);
    END;

    DROP TRIGGER IF EXISTS trg_d165_summary_ticket_insert;
    CREATE TRIGGER trg_d165_summary_ticket_insert
      AFTER INSERT ON report_tickets
    BEGIN
      INSERT OR IGNORE INTO batch_summaries (batch_id, updated_at)
      VALUES (NEW.batch_id, NEW.updated_at);
      UPDATE batch_summaries
         SET total_ticket_count = total_ticket_count + 1,
             waiting_picker_count = waiting_picker_count +
               CASE WHEN NEW.status = 'OPEN' AND NEW.auto_skip_allowed_at IS NULL THEN 1 ELSE 0 END,
             overdue_picker_count = overdue_picker_count +
               CASE WHEN NEW.status = 'OPEN' AND NEW.auto_skip_allowed_at IS NOT NULL THEN 1 ELSE 0 END,
             updated_at = NEW.updated_at
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_d165_summary_ticket_update;
    CREATE TRIGGER trg_d165_summary_ticket_update
      AFTER UPDATE OF status, auto_skip_allowed_at ON report_tickets
    BEGIN
      UPDATE batch_summaries
         SET waiting_picker_count = MAX(
               0,
               waiting_picker_count
               - CASE WHEN OLD.status = 'OPEN' AND OLD.auto_skip_allowed_at IS NULL THEN 1 ELSE 0 END
               + CASE WHEN NEW.status = 'OPEN' AND NEW.auto_skip_allowed_at IS NULL THEN 1 ELSE 0 END
             ),
             overdue_picker_count = MAX(
               0,
               overdue_picker_count
               - CASE WHEN OLD.status = 'OPEN' AND OLD.auto_skip_allowed_at IS NOT NULL THEN 1 ELSE 0 END
               + CASE WHEN NEW.status = 'OPEN' AND NEW.auto_skip_allowed_at IS NOT NULL THEN 1 ELSE 0 END
             ),
             updated_at = NEW.updated_at
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_d165_summary_ticket_delete;
    CREATE TRIGGER trg_d165_summary_ticket_delete
      AFTER DELETE ON report_tickets
    BEGIN
      UPDATE batch_summaries
         SET total_ticket_count = MAX(0, total_ticket_count - 1),
             waiting_picker_count = MAX(
               0,
               waiting_picker_count - CASE WHEN OLD.status = 'OPEN' AND OLD.auto_skip_allowed_at IS NULL THEN 1 ELSE 0 END
             ),
             overdue_picker_count = MAX(
               0,
               overdue_picker_count - CASE WHEN OLD.status = 'OPEN' AND OLD.auto_skip_allowed_at IS NOT NULL THEN 1 ELSE 0 END
             ),
             updated_at = CURRENT_TIMESTAMP
       WHERE batch_id = OLD.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_d165_summary_batch_version;
    CREATE TRIGGER trg_d165_summary_batch_version
      AFTER UPDATE OF version ON report_batches
      WHEN OLD.version <> NEW.version
    BEGIN
      UPDATE batch_summaries
         SET ack_target_count = (
               SELECT COUNT(DISTINCT a.target_user_id)
                 FROM result_acknowledgements a
                WHERE a.batch_id = NEW.batch_id AND a.batch_version = NEW.version
             ),
             acknowledged_count = (
               SELECT COUNT(DISTINCT a.target_user_id)
                 FROM result_acknowledgements a
                WHERE a.batch_id = NEW.batch_id AND a.batch_version = NEW.version
                  AND a.acknowledged_at IS NOT NULL
             ),
             displayed_count = (
               SELECT COUNT(DISTINCT a.target_user_id)
                 FROM result_acknowledgements a
                WHERE a.batch_id = NEW.batch_id AND a.batch_version = NEW.version
                  AND (a.displayed_at IS NOT NULL OR a.acknowledged_at IS NOT NULL)
             ),
             updated_at = NEW.updated_at
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_d165_summary_ack_insert;
    CREATE TRIGGER trg_d165_summary_ack_insert
      AFTER INSERT ON result_acknowledgements
      WHEN NEW.batch_version = (SELECT version FROM report_batches WHERE batch_id = NEW.batch_id)
    BEGIN
      INSERT OR IGNORE INTO batch_summaries (batch_id, updated_at)
      VALUES (NEW.batch_id, NEW.updated_at);
      UPDATE batch_summaries
         SET ack_target_count = ack_target_count + 1,
             acknowledged_count = acknowledged_count +
               CASE WHEN NEW.acknowledged_at IS NOT NULL THEN 1 ELSE 0 END,
             displayed_count = CASE
               WHEN NEW.displayed_at IS NOT NULL OR NEW.acknowledged_at IS NOT NULL THEN (
                 SELECT COUNT(DISTINCT a.target_user_id)
                   FROM result_acknowledgements a
                  WHERE a.batch_id = NEW.batch_id AND a.batch_version = NEW.batch_version
                    AND (a.displayed_at IS NOT NULL OR a.acknowledged_at IS NOT NULL)
               )
               ELSE displayed_count
             END,
             updated_at = NEW.updated_at
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_d165_summary_acknowledged;
    CREATE TRIGGER trg_d165_summary_acknowledged
      AFTER UPDATE OF acknowledged_at ON result_acknowledgements
      WHEN OLD.acknowledged_at IS NULL
       AND NEW.acknowledged_at IS NOT NULL
       AND NEW.batch_version = (SELECT version FROM report_batches WHERE batch_id = NEW.batch_id)
    BEGIN
      UPDATE batch_summaries
         SET acknowledged_count = MIN(ack_target_count, acknowledged_count + 1),
             updated_at = NEW.updated_at
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_d165_summary_displayed;
    CREATE TRIGGER trg_d165_summary_displayed
      AFTER UPDATE OF displayed_at, acknowledged_at ON result_acknowledgements
      WHEN OLD.displayed_at IS NULL
       AND OLD.acknowledged_at IS NULL
       AND (NEW.displayed_at IS NOT NULL OR NEW.acknowledged_at IS NOT NULL)
       AND NEW.batch_version = (SELECT version FROM report_batches WHERE batch_id = NEW.batch_id)
    BEGIN
      UPDATE batch_summaries
         SET displayed_count = (
               SELECT COUNT(DISTINCT a.target_user_id)
                 FROM result_acknowledgements a
                WHERE a.batch_id = NEW.batch_id AND a.batch_version = NEW.batch_version
                  AND (a.displayed_at IS NOT NULL OR a.acknowledged_at IS NOT NULL)
             ),
             updated_at = NEW.updated_at
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_v2_batch_recurrence;
    CREATE TRIGGER trg_v2_batch_recurrence
      AFTER INSERT ON report_batches
      WHEN NEW.previous_batch_id IS NULL
    BEGIN
      UPDATE report_batches
         SET previous_batch_id = (
           SELECT prior.batch_id
             FROM report_batches prior
            WHERE prior.sku = NEW.sku
              AND prior.batch_id <> NEW.batch_id
              AND prior.status IN ('HAS_STOCK','SKIP_ALLOWED')
              AND prior.resolved_at IS NOT NULL
              AND date(prior.resolved_at, '+7 hours') = date(NEW.first_report_at, '+7 hours')
            ORDER BY prior.resolved_at DESC, prior.created_at DESC
            LIMIT 1
         )
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_v2_ticket_insert_version;
    CREATE TRIGGER trg_v2_ticket_insert_version
      AFTER INSERT ON report_tickets
    BEGIN
      UPDATE report_batches
         SET last_report_at = NEW.reported_at,
             version = CASE
               WHEN (SELECT COUNT(*) FROM report_tickets WHERE batch_id = NEW.batch_id) > 1
               THEN version + 1 ELSE version END,
             updated_at = NEW.reported_at
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_v2_ticket_withdraw_version;
    CREATE TRIGGER trg_v2_ticket_withdraw_version
      AFTER UPDATE OF status ON report_tickets
      WHEN OLD.status = 'OPEN' AND NEW.status = 'WITHDRAWN'
    BEGIN
      UPDATE report_batches
         SET version = version + 1,
             updated_at = NEW.updated_at
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_v2_ticket_auto_skip_version;
    CREATE TRIGGER trg_v2_ticket_auto_skip_version
      AFTER UPDATE OF auto_skip_allowed_at ON report_tickets
      WHEN OLD.auto_skip_allowed_at IS NULL AND NEW.auto_skip_allowed_at IS NOT NULL
    BEGIN
      UPDATE report_batches
         SET version = version + 1,
             updated_at = NEW.updated_at
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_v2_batch_resolution_version;
    CREATE TRIGGER trg_v2_batch_resolution_version
      AFTER UPDATE OF status, resolution ON report_batches
      WHEN OLD.status <> NEW.status
        AND NEW.status IN ('HAS_STOCK','SKIP_ALLOWED')
    BEGIN
      UPDATE report_batches
         SET version = version + 1
       WHERE batch_id = NEW.batch_id;
    END;

    DROP TRIGGER IF EXISTS trg_v2_report_event_stream;
    CREATE TRIGGER trg_v2_report_event_stream
      AFTER INSERT ON report_events
    BEGIN
      INSERT OR IGNORE INTO realtime_events (
        event_id, event_type, batch_id, ticket_id, batch_version, scopes_json, payload_json, created_at
      ) VALUES (
        NEW.event_id,
        NEW.event_type,
        NEW.batch_id,
        NEW.ticket_id,
        (SELECT version FROM report_batches WHERE batch_id = NEW.batch_id),
        CASE NEW.event_type
          WHEN 'REPORT_CREATED' THEN '["reporter_queue","picker_reports"]'
          WHEN 'REPORT_WITHDRAWN' THEN '["reporter_queue","reporter_overdue","reporter_recent","picker_reports"]'
          WHEN 'BATCH_RESOLVED' THEN '["reporter_queue","reporter_overdue","reporter_recent","picker_reports"]'
          WHEN 'BATCH_CORRECTED' THEN '["reporter_queue","reporter_overdue","reporter_recent","picker_reports"]'
          WHEN 'SLA_WARNING' THEN '["reporter_queue"]'
          WHEN 'SLA_ESCALATED' THEN '["reporter_queue","picker_reports"]'
          WHEN 'TICKET_AUTO_SKIP_ALLOWED' THEN '["reporter_queue","reporter_overdue","picker_reports"]'
          WHEN 'BATCH_AUTO_SKIP_ALLOWED' THEN '["reporter_queue","reporter_recent","picker_reports"]'
          WHEN 'BATCH_DAY_END_AUTO_SKIP' THEN '["reporter_queue","reporter_overdue","reporter_recent","picker_reports"]'
          WHEN 'D167_OVERDUE_REMINDER_30' THEN '["reporter_overdue"]'
          WHEN 'D167_OVERDUE_REMINDER_60' THEN '["reporter_overdue"]'
          WHEN 'RESULT_ACKNOWLEDGED' THEN '["reporter_recent","picker_reports"]'
          ELSE '["operations"]'
        END,
        NEW.payload_json,
        NEW.created_at
      );
    END;

    DROP TRIGGER IF EXISTS trg_v2_result_ack_targets;
    CREATE TRIGGER trg_v2_result_ack_targets
      AFTER INSERT ON report_events
      WHEN NEW.event_type IN ('BATCH_RESOLVED','BATCH_CORRECTED','BATCH_AUTO_SKIP_ALLOWED','BATCH_DAY_END_AUTO_SKIP')
        AND NEW.batch_id IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO result_acknowledgements (
        result_event_id, batch_id, batch_version, target_user_id,
        received_at, displayed_at, acknowledged_at, created_at, updated_at
      )
      SELECT NEW.event_id,
             NEW.batch_id,
             COALESCE((SELECT version FROM report_batches WHERE batch_id = NEW.batch_id), 1),
             t.picker_user_id,
             NULL, NULL, NULL,
             NEW.created_at,
             NEW.created_at
        FROM report_tickets t
       WHERE t.batch_id = NEW.batch_id
         AND t.picker_user_id IS NOT NULL
         AND t.picker_user_id <> ''
         AND (
           NEW.event_type = 'BATCH_CORRECTED'
           OR (
             t.status = 'RESOLVED'
             AND (
               (NEW.event_type = 'BATCH_AUTO_SKIP_ALLOWED' AND t.resolution_source = 'SYSTEM_TIMEOUT')
               OR (NEW.event_type = 'BATCH_DAY_END_AUTO_SKIP' AND t.resolution_source = 'SYSTEM_DAY_END')
               OR (NEW.event_type = 'BATCH_RESOLVED' AND t.resolution_source = 'REPORTER')
             )
           )
         )
       GROUP BY t.picker_user_id;
    END;

    DROP TRIGGER IF EXISTS trg_v2_ticket_auto_skip_ack_target;
    CREATE TRIGGER trg_v2_ticket_auto_skip_ack_target
      AFTER INSERT ON report_events
      WHEN NEW.event_type = 'TICKET_AUTO_SKIP_ALLOWED'
        AND NEW.ticket_id IS NOT NULL
        AND NEW.batch_id IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO result_acknowledgements (
        result_event_id, batch_id, batch_version, target_user_id,
        received_at, displayed_at, acknowledged_at, created_at, updated_at
      )
      SELECT NEW.event_id,
             NEW.batch_id,
             COALESCE((SELECT version FROM report_batches WHERE batch_id = NEW.batch_id), 1),
             t.picker_user_id,
             NULL, NULL, NULL,
             NEW.created_at,
             NEW.created_at
        FROM report_tickets t
       WHERE t.ticket_id = NEW.ticket_id
         AND t.batch_id = NEW.batch_id
         AND t.picker_user_id IS NOT NULL
         AND t.picker_user_id <> '';
    END;
  `);

  // D165: deterministic one-time/backstop rebuild. Runtime mutations after
  // initialization are maintained by the triggers above in the same SQLite transaction.
  sql.exec(`
    INSERT INTO batch_summaries (
      batch_id, total_ticket_count, waiting_picker_count, overdue_picker_count,
      ack_target_count, acknowledged_count, displayed_count, updated_at
    )
    SELECT b.batch_id,
           (SELECT COUNT(*) FROM report_tickets t WHERE t.batch_id = b.batch_id),
           (SELECT COUNT(*) FROM report_tickets t
             WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NULL),
           (SELECT COUNT(*) FROM report_tickets t
             WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NOT NULL),
           (SELECT COUNT(DISTINCT a.target_user_id) FROM result_acknowledgements a
             WHERE a.batch_id = b.batch_id AND a.batch_version = b.version),
           (SELECT COUNT(DISTINCT a.target_user_id) FROM result_acknowledgements a
             WHERE a.batch_id = b.batch_id AND a.batch_version = b.version AND a.acknowledged_at IS NOT NULL),
           (SELECT COUNT(DISTINCT a.target_user_id) FROM result_acknowledgements a
             WHERE a.batch_id = b.batch_id AND a.batch_version = b.version
               AND (a.displayed_at IS NOT NULL OR a.acknowledged_at IS NOT NULL)),
           b.updated_at
      FROM report_batches b
     WHERE 1
    ON CONFLICT(batch_id) DO UPDATE SET
      total_ticket_count = excluded.total_ticket_count,
      waiting_picker_count = excluded.waiting_picker_count,
      overdue_picker_count = excluded.overdue_picker_count,
      ack_target_count = excluded.ack_target_count,
      acknowledged_count = excluded.acknowledged_count,
      displayed_count = excluded.displayed_count,
      updated_at = excluded.updated_at;
    DELETE FROM batch_summaries
     WHERE batch_id NOT IN (SELECT batch_id FROM report_batches);
  `);
  sql.exec(
    `INSERT INTO schema_meta (key, value, updated_at)
     VALUES (?, '1', CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = CURRENT_TIMESTAMP`,
    DISPLAYED_COUNT_BACKFILL_KEY,
  );

  backfillResultEventSnapshots(state);
  ensureRealtimeStreamEpoch(state);

  sql.exec(
    `INSERT INTO schema_meta (key, value, updated_at)
     VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    OPERATIONAL_SCHEMA_KEY,
    String(OPERATIONAL_V2_SCHEMA_VERSION),
  );
}

function reporterCounters(state: DurableObjectState, url: URL, capture?: D173ViewCapture,
  nowMs = Date.now(), reuse: D173CounterReuse = {}): Response {
  const statusValue = String(url.searchParams.get("status") || "").trim().toUpperCase();
  const status = ["HAS_STOCK", "SKIP_ALLOWED", "CLOSED"].includes(statusValue) ? statusValue : "";
  const from = String(url.searchParams.get("from") || "").trim();
  const to = String(url.searchParams.get("to") || "").trim();
  const fromMs = from ? Date.parse(from) : NaN;
  const toMs = to ? Date.parse(to) : NaN;
  if (!from || !to || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return capturedView({ error: "INVALID_COUNTER_RANGE" }, capture, 400);
  }
  if (toMs - fromMs > 60 * 86_400_000) {
    return capturedView({ error: "COUNTER_RANGE_TOO_LARGE", max_range_days: 60 }, capture, 400);
  }

  const queueTotalRow = reuse.queue_total !== undefined ? { total: reuse.queue_total } : first(
    d166MeasuredSqlRows<SqlRow>(state, "COUNTER_QUEUE_TOTAL", 
      `SELECT COUNT(*) AS total
         FROM report_batches b
         JOIN batch_summaries s ON s.batch_id = b.batch_id
        WHERE b.status = 'PENDING'
          AND s.waiting_picker_count > 0`,
    ),
  ) || {};

  const recentWhere = [
    "b.status IN ('HAS_STOCK','SKIP_ALLOWED','CLOSED')",
    "b.first_report_at >= ?",
    "b.first_report_at < ?",
  ];
  const recentArgs: SqlStorageValue[] = [from, to];
  // D166: one already-required counter query supplies all three outcome-tab
  // badges, even while inactive. No extra DO invocation or independent poll.
  const recentReuse = reuse.recent?.from === from && reuse.recent.to === to ? reuse.recent : null;
  const recentTotalRow = recentReuse ? {
    total: recentReuse.has_stock + recentReuse.skip_allowed + recentReuse.withdrawn,
    has_stock_total: recentReuse.has_stock, skip_allowed_total: recentReuse.skip_allowed,
    automatic_skipped_total: recentReuse.automatic_skipped || 0,
    withdrawn_total: recentReuse.withdrawn,
  } : first(
    d166MeasuredSqlRows<SqlRow>(state, "COUNTER_RECENT_TOTAL", 
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN b.status = 'HAS_STOCK' THEN 1 ELSE 0 END) AS has_stock_total,
              SUM(CASE WHEN b.status = 'SKIP_ALLOWED' THEN 1 ELSE 0 END) AS skip_allowed_total,
              SUM(CASE WHEN b.status = 'SKIP_ALLOWED' AND b.resolution_source IN ('SYSTEM_TIMEOUT','SYSTEM_DAY_END') THEN 1 ELSE 0 END) AS automatic_skipped_total,
              SUM(CASE WHEN b.status = 'CLOSED' THEN 1 ELSE 0 END) AS withdrawn_total
         FROM report_batches b WHERE ${recentWhere.join(" AND ")}`,
      ...recentArgs,
    ),
  ) || {};
  const filteredRecentTotal = status === "HAS_STOCK" ? Number(recentTotalRow.has_stock_total || 0)
    : status === "SKIP_ALLOWED" ? Number(recentTotalRow.skip_allowed_total || 0)
    : status === "CLOSED" ? Number(recentTotalRow.withdrawn_total || 0)
    : Number(recentTotalRow.total || 0);

  const overdueTotalRow = reuse.overdue_total !== undefined ? { total: reuse.overdue_total } : first(
    d166MeasuredSqlRows<SqlRow>(state, "COUNTER_OVERDUE_TOTAL", 
      `SELECT COUNT(*) AS total
         FROM report_batches b
         JOIN batch_summaries s ON s.batch_id = b.batch_id
        WHERE b.status = 'PENDING'
          AND s.overdue_picker_count > 0`,
    ),
  ) || {};

  const config = readSlaConfig(state);
  return capturedView({
    queue_total: Number(queueTotalRow.total || 0),
    overdue_total: Number(overdueTotalRow.total || 0),
    recent_total: filteredRecentTotal,
    has_stock_total: Number(recentTotalRow.has_stock_total || 0),
    skip_allowed_total: Number(recentTotalRow.skip_allowed_total || 0),
    automatic_skipped_total: Number(recentTotalRow.automatic_skipped_total || 0),
    withdrawn_total: Number(recentTotalRow.withdrawn_total || 0),
    auto_skip_enabled: Boolean(config?.auto_skip_enabled),
    auto_skip_mode: config?.auto_skip_mode || null,
    filter_status: status,
    from,
    to,
    server_now: new Date(nowMs).toISOString(),
  }, capture);
}

function reporterQueue(state: DurableObjectState, url: URL, capture?: D173ViewCapture, nowMs = Date.now()): Response {
  const parsed = Number(url.searchParams.get("limit") || 100);
  const parsedOffset = Number(url.searchParams.get("offset") || 0);
  const limit = Math.max(1, Math.min(200, Number.isFinite(parsed) ? Math.trunc(parsed) : 100));
  const offset = Math.max(0, Number.isFinite(parsedOffset) ? Math.trunc(parsedOffset) : 0);
  const config = readSlaConfig(state);
  const serverNowMs = nowMs;
  const serverNow = new Date(serverNowMs).toISOString();
  const totalRow = first(
    d166MeasuredSqlRows<SqlRow>(state, "REPORTER_QUEUE_COUNT", 
      `SELECT COUNT(*) AS total
         FROM report_batches b
         JOIN batch_summaries s ON s.batch_id = b.batch_id
        WHERE b.status = 'PENDING'
          AND s.waiting_picker_count > 0`,
    ),
  );
  const total = Number(totalRow?.total || 0);
  const rows = d166MeasuredSqlRows<SqlRow>(state, "REPORTER_QUEUE_PAGE", 
    `SELECT b.batch_id, b.sku, b.product_name, b.status, b.first_report_at, b.last_report_at,
            b.version, p.batch_id AS previous_batch_id, b.auto_skip_deadline_at AS batch_auto_skip_at,
            p.resolved_at AS previous_resolved_at,
            s.waiting_picker_count AS affected_picker_count,
            (SELECT MIN(t.reported_at) FROM report_tickets t
              WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NULL) AS earliest_ticket_at,
            (SELECT MIN(t.auto_skip_deadline_at) FROM report_tickets t
              WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NULL) AS next_picker_auto_skip_at
       FROM report_batches b
       JOIN batch_summaries s ON s.batch_id = b.batch_id
       LEFT JOIN report_batches p ON p.batch_id = b.previous_batch_id
          AND date(p.resolved_at, '+7 hours') = date(b.first_report_at, '+7 hours')
      WHERE b.status = 'PENDING'
        AND s.waiting_picker_count > 0
      ORDER BY b.first_report_at ASC, b.batch_id ASC
      LIMIT ? OFFSET ?`,
    limit,
    offset,
  ).map((row) => {
    const firstReportAt = String(row.first_report_at || "");
    const sla = slaState(firstReportAt, config, serverNowMs);
    const deadlines = slaDeadlines(firstReportAt, config);
    const previousResolvedAt = String(row.previous_resolved_at || "");
    const recurrenceMinutes = previousResolvedAt && row.first_report_at
      ? Math.max(0, Math.round((Date.parse(String(row.first_report_at)) - Date.parse(previousResolvedAt)) / 60_000))
      : null;
    return {
      ...row,
      sla_state: sla.state,
      waiting_minutes: sla.waiting_minutes,
      warning_at: deadlines.warning_at,
      escalation_at: deadlines.escalation_at,
      auto_skip_enabled: Boolean(config?.auto_skip_enabled),
      auto_skip_mode: config?.auto_skip_mode || null,
      auto_skip_at: config?.auto_skip_enabled
        ? (config.auto_skip_mode === "FIRST_REPORT" ? (row.batch_auto_skip_at || null) : (row.next_picker_auto_skip_at || null))
        : null,
      recurrence_minutes: Number.isFinite(recurrenceMinutes as number) ? recurrenceMinutes : null,
    };
  });
  return capturedView({ items: rows, count: rows.length, total, limit, offset, server_now: serverNow, sla_configured: Boolean(config), sla: config }, capture);
}

function reporterOverdue(state: DurableObjectState, url: URL, capture?: D173ViewCapture, nowMs = Date.now()): Response {
  const parsed = Number(url.searchParams.get("limit") || 100);
  const parsedOffset = Number(url.searchParams.get("offset") || 0);
  const limit = Math.max(1, Math.min(200, Number.isFinite(parsed) ? Math.trunc(parsed) : 100));
  const offset = Math.max(0, Number.isFinite(parsedOffset) ? Math.trunc(parsedOffset) : 0);
  const suffix = String(url.searchParams.get("sku_suffix") || "").trim();
  if (suffix && !/^[0-9]{3,32}$/.test(suffix)) return capturedView({ error: "INVALID_SKU_SUFFIX" }, capture, 400);
  const skuPredicate = suffix ? " AND b.sku LIKE ?" : "";
  const skuArgs = suffix ? [`%${suffix}`] : [];
  const config = readSlaConfig(state);
  const serverNow = new Date(nowMs).toISOString();
  if (!config?.auto_skip_enabled || config.auto_skip_mode !== "PER_PICKER") {
    return capturedView({ items: [], count: 0, total: 0, limit, offset, server_now: serverNow, enabled: false, auto_skip_mode: config?.auto_skip_mode || null }, capture);
  }

  const totalRow = first(d166MeasuredSqlRows<SqlRow>(state, "REPORTER_OVERDUE_COUNT", 
    `SELECT COUNT(*) AS total
       FROM report_batches b
       JOIN batch_summaries s ON s.batch_id = b.batch_id
      WHERE b.status = 'PENDING'
        AND s.overdue_picker_count > 0${skuPredicate}`,
    ...skuArgs,
  )) || {};

  const rows = d166MeasuredSqlRows<SqlRow>(state, "REPORTER_OVERDUE_PAGE", 
    `SELECT b.batch_id, b.sku, b.product_name, b.status, b.first_report_at, b.last_report_at,
            b.version, b.previous_batch_id,
            s.overdue_picker_count,
            b.d167_first_overdue_at,
            (SELECT CASE WHEN EXISTS(
              SELECT 1 FROM d167_overdue_reminder_events r WHERE r.batch_id = b.batch_id AND r.level = 60
            ) THEN 60 WHEN EXISTS(
              SELECT 1 FROM d167_overdue_reminder_events r WHERE r.batch_id = b.batch_id AND r.level = 30
            ) THEN 30 ELSE 0 END) AS reminder_level,
            (SELECT MIN(t.auto_skip_allowed_at) FROM report_tickets t
              WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NOT NULL) AS first_overdue_at,
            (SELECT MAX(t.auto_skip_allowed_at) FROM report_tickets t
              WHERE t.batch_id = b.batch_id AND t.status = 'OPEN' AND t.auto_skip_allowed_at IS NOT NULL) AS latest_overdue_at,
            s.waiting_picker_count
       FROM report_batches b
       JOIN batch_summaries s ON s.batch_id = b.batch_id
      WHERE b.status = 'PENDING'
        AND s.overdue_picker_count > 0${skuPredicate}
      ORDER BY first_overdue_at ASC, b.batch_id ASC
      LIMIT ? OFFSET ?`,
    ...skuArgs,
    limit,
    offset,
  );

  return capturedView({
    items: rows,
    count: rows.length,
    total: Number(totalRow.total || 0),
    limit,
    offset,
    server_now: serverNow,
    enabled: true,
    auto_skip_mode: "PER_PICKER",
  }, capture);
}

function reporterRecent(state: DurableObjectState, url: URL, capture?: D173ViewCapture, nowMs = Date.now()): Response {
  const parsed = Number(url.searchParams.get("limit") || 50);
  const parsedOffset = Number(url.searchParams.get("offset") || 0);
  const limit = Math.max(1, Math.min(200, Number.isFinite(parsed) ? Math.trunc(parsed) : 50));
  const offset = Math.max(0, Number.isFinite(parsedOffset) ? Math.trunc(parsedOffset) : 0);
  const statusValue = String(url.searchParams.get("status") || "").trim().toUpperCase();
  const status = ["HAS_STOCK", "SKIP_ALLOWED", "CLOSED"].includes(statusValue) ? statusValue : "";
  const suffix = String(url.searchParams.get("sku_suffix") || "").trim();
  if (suffix && !/^[0-9]{3,32}$/.test(suffix)) return capturedView({ error: "INVALID_SKU_SUFFIX" }, capture, 400);
  const pickerRows = status === "CLOSED" && url.searchParams.get("picker_rows") === "1";
  // A realtime reconcile must refresh KPI/ACK exactly, but each keystroke
  // must not rescan aggregate ACK tables.
  const includeTotals = !suffix || url.searchParams.get("include_totals") === "1";
  const appTodayOpen = String(url.searchParams.get("scope") || "").toUpperCase() === APP_TODAY_OPEN_SCOPE;
  const todayStart = appTodayOpen ? appTodayStartIso(nowMs) : "";
  const from = String(url.searchParams.get("from") || "").trim();
  const to = String(url.searchParams.get("to") || "").trim();
  const fromMs = from ? Date.parse(from) : NaN;
  const toMs = to ? Date.parse(to) : NaN;
  if ((from || to) && (!from || !to || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs)) {
    return capturedView({ error: "INVALID_RECENT_RANGE" }, capture, 400);
  }
  if (from && to && toMs - fromMs > 60 * 86_400_000) {
    return capturedView({ error: "RECENT_RANGE_TOO_LARGE", max_range_days: 60 }, capture, 400);
  }

  const where = ["b.status IN ('HAS_STOCK','SKIP_ALLOWED','CLOSED')"];
  const args: SqlStorageValue[] = [];
  if (appTodayOpen) { where.push("b.first_report_at >= ?"); args.push(todayStart); }
  if (from && to) {
    where.push("b.first_report_at >= ?");
    args.push(from);
    where.push("b.first_report_at < ?");
    args.push(to);
  }
  if (status) { where.push("b.status = ?"); args.push(status); }
  if (suffix) { where.push("b.sku LIKE ?"); args.push(`%${suffix}`); }
  const clause = where.join(" AND ");

  // The CLOSED view has one row per distinct picker *inside* each batch.
  // Page AFTER expanding pickers: never truncate to 50 batches first.
  const pageSql = pickerRows
    ? `WITH withdrawn AS MATERIALIZED (
         SELECT b.batch_id, t.picker_employee_code, MAX(t.withdrawn_at) AS withdrawn_at
           FROM report_batches b JOIN report_tickets t ON t.batch_id = b.batch_id
          WHERE ${clause} AND t.status = 'WITHDRAWN'
          GROUP BY b.batch_id, t.picker_employee_code
       ), page_ids AS MATERIALIZED (
         SELECT w.batch_id, w.picker_employee_code, w.withdrawn_at
           FROM withdrawn w JOIN report_batches b ON b.batch_id = w.batch_id
          ORDER BY COALESCE(b.resolved_at, b.updated_at) DESC, b.batch_id DESC, w.picker_employee_code ASC
          LIMIT ? OFFSET ?
       )`
    : `WITH page_ids AS MATERIALIZED (
         SELECT b.batch_id FROM report_batches b
          WHERE ${clause}
          ORDER BY COALESCE(b.resolved_at, b.updated_at) DESC, b.batch_id DESC
          LIMIT ? OFFSET ?
       )`;


  // A CLOSED picker row is already an individual WITHDRAWN ticket owner.
  // Avoid repeating multiple ACK and ticket-count subqueries per picker row.
  const rowCountsSql = pickerRows
    ? "1 AS affected_picker_count, 1 AS total_ticket_count, 1 AS withdrawn_ticket_count, 0 AS ack_target_count, 0 AS acknowledged_count, 0 AS displayed_count"
    : `            CASE
              WHEN b.status = 'CLOSED' THEN
                (SELECT COUNT(DISTINCT COALESCE(t.picker_user_id, t.picker_employee_code))
                   FROM report_tickets t
                  WHERE t.batch_id = b.batch_id AND t.status = 'WITHDRAWN')
              ELSE
                (SELECT COUNT(DISTINCT COALESCE(t.picker_user_id, t.picker_employee_code))
                   FROM report_tickets t
                  WHERE t.batch_id = b.batch_id AND t.status = 'RESOLVED')
            END AS affected_picker_count,
            COALESCE(s.total_ticket_count,
              (SELECT COUNT(*) FROM report_tickets t WHERE t.batch_id = b.batch_id)) AS total_ticket_count,
            (SELECT COUNT(*) FROM report_tickets t WHERE t.batch_id = b.batch_id AND t.status = 'WITHDRAWN') AS withdrawn_ticket_count,
            COALESCE(s.ack_target_count,
              (SELECT COUNT(DISTINCT a.target_user_id)
                 FROM result_acknowledgements a
                WHERE a.batch_id = b.batch_id AND a.batch_version = b.version)) AS ack_target_count,
            COALESCE(s.acknowledged_count,
              (SELECT COUNT(DISTINCT a.target_user_id)
                 FROM result_acknowledgements a
                WHERE a.batch_id = b.batch_id AND a.batch_version = b.version
                  AND a.acknowledged_at IS NOT NULL)) AS acknowledged_count,
            COALESCE(s.displayed_count,
              (SELECT COUNT(DISTINCT a.target_user_id) FROM result_acknowledgements a
                WHERE a.batch_id = b.batch_id AND a.batch_version = b.version
                  AND (a.displayed_at IS NOT NULL OR a.acknowledged_at IS NOT NULL))) AS displayed_count`;

  const rows = d166MeasuredSqlRows<SqlRow>(state, "RECENT_RESULTS_PAGE",
    `${pageSql}
     SELECT b.batch_id, b.sku, b.product_name, b.status, b.first_report_at, b.last_report_at,
            b.resolved_at, b.resolved_by_user_id, b.resolution, b.resolution_source, b.correction_deadline_at,
            COALESCE(resolver.display_name, '') AS resolved_by_display_name,
            COALESCE(
              NULLIF(resolver.employee_code, ''),
              (SELECT e.actor_employee_code
                 FROM report_events e
                WHERE e.batch_id = b.batch_id
                  AND e.event_type IN ('BATCH_RESOLVED','BATCH_CORRECTED')
                  AND e.actor_employee_code IS NOT NULL
                ORDER BY e.created_at DESC
                LIMIT 1),
              ''
            ) AS resolved_by_employee_code,
            b.version, p.batch_id AS previous_batch_id, p.resolved_at AS previous_resolved_at,
            ${pickerRows ? "COALESCE(NULLIF(page.picker_employee_code, ''), NULLIF(withdrawn_user.employee_code, ''), '') AS withdrawn_picker_employee_code, COALESCE(NULLIF(withdrawn_user.display_name, ''), NULLIF(code_user.display_name, ''), '') AS withdrawn_picker_display_name, page.withdrawn_at AS withdrawn_picker_withdrawn_at," : ""}
            ${rowCountsSql}
       FROM page_ids page
       JOIN report_batches b ON b.batch_id = page.batch_id
       LEFT JOIN batch_summaries s ON s.batch_id = b.batch_id
       LEFT JOIN report_batches p ON p.batch_id = b.previous_batch_id
          AND date(p.resolved_at, '+7 hours') = date(b.first_report_at, '+7 hours')
       LEFT JOIN users resolver ON resolver.user_id = b.resolved_by_user_id
       ${pickerRows ? `LEFT JOIN report_tickets latest_withdrawal ON latest_withdrawal.ticket_id = (
           SELECT t.ticket_id FROM report_tickets t
            WHERE t.batch_id = page.batch_id AND t.picker_employee_code = page.picker_employee_code
              AND t.status = 'WITHDRAWN'
            ORDER BY t.withdrawn_at DESC, t.ticket_id DESC LIMIT 1
         )
         LEFT JOIN users withdrawn_user ON withdrawn_user.user_id = latest_withdrawal.picker_user_id
         LEFT JOIN users code_user ON code_user.employee_code = page.picker_employee_code` : ""}
      ORDER BY COALESCE(b.resolved_at, b.updated_at) DESC, b.batch_id DESC${pickerRows ? ", page.picker_employee_code ASC" : ""}`,
    ...args,
    limit,
    offset,
  );

  const serverNowMs = nowMs;
  const serverNow = new Date(serverNowMs).toISOString();
  // Read SLA configuration ONCE per list request, not once per result row.
  // The deadline is persisted when the outcome is published and never
  // recomputed from the first out-of-stock report.
  const correctionEnabled = readSlaConfig(state)?.skip_to_stock_enabled === true;
  const projectedRows = rows.map((row) => {
    const correctionDeadline = String(row.correction_deadline_at || "").trim() || null;
    const correctionDeadlineMs = correctionDeadline ? Date.parse(correctionDeadline) : NaN;
    return {
      ...row,
      correction_deadline_at: correctionDeadline,
      correction_allowed: Boolean(
        correctionEnabled &&
        ["HAS_STOCK", "SKIP_ALLOWED"].includes(String(row.status || "")) &&
        Number.isFinite(correctionDeadlineMs) &&
        correctionDeadlineMs > serverNowMs
      ),
      correction_remaining_ms: Number.isFinite(correctionDeadlineMs)
        ? Math.max(0, correctionDeadlineMs - serverNowMs)
        : 0,
    };
  });

  // Search requests must not re-run the expensive account-wide result ACK
  // and status aggregates. The unfiltered, realtime-updated view owns those.
  const filteredTotal = (suffix || pickerRows) ? Number(first(
    d166MeasuredSqlRows<SqlRow>(state, "RECENT_RESULTS_COUNT",
      pickerRows
        ? `SELECT COUNT(*) AS total FROM (
             SELECT b.batch_id, t.picker_employee_code FROM report_batches b
             JOIN report_tickets t ON t.batch_id = b.batch_id
             WHERE ${clause} AND t.status = 'WITHDRAWN'
             GROUP BY b.batch_id, t.picker_employee_code
           )`
        : `SELECT COUNT(*) AS total FROM report_batches b WHERE ${clause}`,
      ...args,
    ),
  )?.total || 0) : null;

  const summaryWhere = ["b.status IN ('HAS_STOCK','SKIP_ALLOWED','CLOSED')"];
  const summaryArgs: SqlStorageValue[] = [];
  if (appTodayOpen) { summaryWhere.push("b.first_report_at >= ?"); summaryArgs.push(todayStart); }
  if (from && to) {
    summaryWhere.push("b.first_report_at >= ?");
    summaryArgs.push(from);
    summaryWhere.push("b.first_report_at < ?");
    summaryArgs.push(to);
  }
  const summaryClause = summaryWhere.join(" AND ");
  const totalsRow = !includeTotals ? {} : first(
    d166MeasuredSqlRows<SqlRow>(state, "RECENT_STATUS_TOTALS",
      `SELECT
         COALESCE(SUM(CASE WHEN b.status = 'HAS_STOCK' THEN 1 ELSE 0 END), 0) AS has_stock,
         COALESCE(SUM(CASE WHEN b.status = 'SKIP_ALLOWED' THEN 1 ELSE 0 END), 0) AS skip_allowed,
         COALESCE(SUM(CASE WHEN b.status = 'SKIP_ALLOWED' AND b.resolution_source IN ('SYSTEM_TIMEOUT','SYSTEM_DAY_END') THEN 1 ELSE 0 END), 0) AS automatic_skipped,
         COALESCE(SUM(CASE WHEN b.status = 'CLOSED' THEN 1 ELSE 0 END), 0) AS withdrawn
       FROM report_batches b
      WHERE ${summaryClause}`,
      ...summaryArgs,
    ),
  ) || {};
  // E123: summary counters are already transaction-maintained per batch/version.
  // Avoid materializing and grouping the entire ACK table three times per query.
  // DISPLAYED remains an exact per-batch DISTINCT lookup because summary rows
  // do not carry displayed_count. Missing summaries retain SQL fallback parity.
  const ackTotals = !includeTotals ? {} : first(
    d166MeasuredSqlRows<SqlRow>(state, "RECENT_ACK_TOTALS",
      `SELECT
         COUNT(*) AS candidate_batches,
         COALESCE(SUM(CASE WHEN s.batch_id IS NULL THEN 1 ELSE 0 END), 0) AS missing_summaries,
         COALESCE(SUM(COALESCE(s.ack_target_count,
           (SELECT COUNT(DISTINCT x.target_user_id)
              FROM result_acknowledgements x
             WHERE x.batch_id = b.batch_id AND x.batch_version = b.version)
         )), 0) AS ack_target_count,
         COALESCE(SUM(COALESCE(s.acknowledged_count,
           (SELECT COUNT(DISTINCT x.target_user_id)
              FROM result_acknowledgements x
             WHERE x.batch_id = b.batch_id AND x.batch_version = b.version
               AND x.acknowledged_at IS NOT NULL)
         )), 0) AS acknowledged_count,
         COALESCE(SUM(COALESCE(s.displayed_count,
           (SELECT COUNT(DISTINCT x.target_user_id)
              FROM result_acknowledgements x
             WHERE x.batch_id = b.batch_id AND x.batch_version = b.version
               AND (x.displayed_at IS NOT NULL OR x.acknowledged_at IS NOT NULL))
         )), 0) AS displayed_count
       FROM report_batches b
       LEFT JOIN batch_summaries s ON s.batch_id = b.batch_id
       WHERE ${summaryClause}`,
      ...summaryArgs,
    ),
  ) || {};
  // Existing SQL aggregate doubles as low-cardinality diagnosis; no second SQL read.
  if (includeTotals) recordD173AckShape(state, Number(ackTotals.candidate_batches || 0),
    Number(ackTotals.missing_summaries || 0));

  return capturedView({
    items: projectedRows,
    count: projectedRows.length,
    server_now: serverNow,
    server_now_ms: serverNowMs,
    // One aggregate already covers all outcome statuses, including when the
    // current page is empty. Do not re-scan report_batches solely for COUNT.
    total: filteredTotal !== null ? filteredTotal : status === "HAS_STOCK" ? Number(totalsRow.has_stock || 0)
      : status === "SKIP_ALLOWED" ? Number(totalsRow.skip_allowed || 0)
      : status === "CLOSED" ? Number(totalsRow.withdrawn || 0)
      : Number(totalsRow.has_stock || 0) + Number(totalsRow.skip_allowed || 0)
        + Number(totalsRow.withdrawn || 0),
    limit,
    offset,
    filter_status: status,
    totals_included: includeTotals,
    totals: {
      has_stock: Number(totalsRow.has_stock || 0),
      skip_allowed: Number(totalsRow.skip_allowed || 0),
      automatic_skipped: Number(totalsRow.automatic_skipped || 0),
      withdrawn: Number(totalsRow.withdrawn || 0),
      ack_target_count: Number(ackTotals.ack_target_count || 0),
      acknowledged_count: Number(ackTotals.acknowledged_count || 0),
      displayed_count: Number(ackTotals.displayed_count || 0),
    },
    scope: appTodayOpen ? APP_TODAY_OPEN_SCOPE : "ALL",
    today_start: appTodayOpen ? todayStart : null,
  }, capture);
}

function reporterBatchTickets(state: DurableObjectState, url: URL): Response {
  const batchId = String(url.searchParams.get("batch_id") || "").trim();
  if (!batchId) return json({ error: "BATCH_ID_REQUIRED" }, 400);
  const rows = state.storage.sql.exec<SqlRow>(
    `SELECT t.ticket_id, t.picker_user_id, t.picker_employee_code,
            COALESCE(u.display_name, '') AS picker_display_name,
            t.status, t.reported_at, t.withdraw_deadline_at, t.withdrawn_at, t.resolved_at,
            t.auto_skip_deadline_at, t.auto_skip_allowed_at, t.resolution, t.resolution_source,
            (
              SELECT a.result_event_id
                FROM result_acknowledgements a
               WHERE a.batch_id = b.batch_id
                 AND a.target_user_id = t.picker_user_id
               ORDER BY a.created_at DESC
               LIMIT 1
            ) AS result_event_id,
            (
              SELECT a.acknowledged_at
                FROM result_acknowledgements a
               WHERE a.batch_id = b.batch_id
                 AND a.target_user_id = t.picker_user_id
               ORDER BY a.created_at DESC
               LIMIT 1
            ) AS acknowledged_at
       FROM report_tickets t
       JOIN report_batches b ON b.batch_id = t.batch_id
       LEFT JOIN users u ON u.employee_code = t.picker_employee_code
      WHERE t.batch_id = ?
      ORDER BY t.reported_at ASC`,
    batchId,
  ).toArray();
  return json({ batch_id: batchId, items: rows, count: rows.length });
}

function pickerReports(state: DurableObjectState, url: URL, capture?: D173ViewCapture, nowMs = Date.now()): Response {
  const userId = String(url.searchParams.get("user_id") || "").trim();
  const employeeCode = String(url.searchParams.get("employee_code") || "").trim();
  const parsed = Number(url.searchParams.get("limit") || 50);
  const parsedOffset = Number(url.searchParams.get("offset") || 0);
  const limit = Math.max(1, Math.min(200, Number.isFinite(parsed) ? Math.trunc(parsed) : 50));
  const offset = Math.max(0, Number.isFinite(parsedOffset) ? Math.trunc(parsedOffset) : 0);
  const appTodayOpen = String(url.searchParams.get("scope") || "").toUpperCase() === APP_TODAY_OPEN_SCOPE;
  const todayStart = appTodayOpen ? appTodayStartIso(nowMs) : "";
  const scopeFilter = appTodayOpen
    ? " AND (t.reported_at >= ? OR (t.status = 'OPEN' AND t.auto_skip_allowed_at IS NULL AND b.status = 'PENDING'))"
    : "";
  if (!userId || !employeeCode) return capturedView({ error: "INVALID_INPUT" }, capture, 400);
  const args: SqlStorageValue[] = [userId, userId, userId, employeeCode];
  if (appTodayOpen) args.push(todayStart);
  const totalRow = first(
    d166MeasuredSqlRows<SqlRow>(state, "PICKER_REPORTS_COUNT", 
      `SELECT COUNT(*) AS total
         FROM report_tickets t
         JOIN report_batches b ON b.batch_id = t.batch_id
        WHERE (t.picker_user_id = ? OR t.picker_employee_code = ?)${scopeFilter}`,
      ...(appTodayOpen ? [userId, employeeCode, todayStart] : [userId, employeeCode]),
    ),
  );
  args.push(limit, offset);
  const rows = d166MeasuredSqlRows<SqlRow>(state, "PICKER_REPORTS_PAGE", 
    `SELECT t.ticket_id, t.batch_id, t.sku, b.product_name, t.status,
            t.reported_at, t.withdraw_deadline_at, t.withdrawn_at, t.resolved_at,
            t.auto_skip_deadline_at, t.auto_skip_allowed_at,
            b.status AS batch_status,
            COALESCE(t.resolution, b.resolution) AS resolution,
            COALESCE(t.resolution_source, b.resolution_source) AS resolution_source,
            CASE WHEN COALESCE(t.resolution_source, b.resolution_source) = 'SYSTEM_TIMEOUT'
              THEN '' ELSE COALESCE(resolver.display_name, '') END AS resolved_by_display_name,
            CASE WHEN COALESCE(t.resolution_source, b.resolution_source) = 'SYSTEM_TIMEOUT'
              THEN '' ELSE COALESCE(NULLIF(resolver.employee_code, ''), e.actor_employee_code, '') END AS resolved_by_employee_code,
            b.correction_deadline_at,
            b.version AS batch_version,
            CASE WHEN EXISTS (SELECT 1 FROM report_batches prior
                WHERE prior.batch_id = b.previous_batch_id
                  AND date(prior.resolved_at, '+7 hours') = date(b.first_report_at, '+7 hours'))
              THEN b.previous_batch_id ELSE NULL END AS previous_batch_id,
            a.result_event_id AS result_event_id,
            a.received_at AS received_at,
            a.displayed_at AS displayed_at,
            a.acknowledged_at AS acknowledged_at
       FROM report_tickets t
       JOIN report_batches b ON b.batch_id = t.batch_id
       LEFT JOIN result_acknowledgements a
         ON a.result_event_id = (
           SELECT latest.result_event_id FROM result_acknowledgements latest
           WHERE latest.batch_id = b.batch_id AND latest.target_user_id = ?
           ORDER BY latest.created_at DESC
           LIMIT 1
         ) AND a.target_user_id = ?
       LEFT JOIN report_events e ON e.event_id = a.result_event_id
       LEFT JOIN users resolver ON resolver.user_id = COALESCE(e.actor_user_id, b.resolved_by_user_id)
      WHERE (t.picker_user_id = ? OR t.picker_employee_code = ?)${scopeFilter}
      ORDER BY CASE
        WHEN t.status = 'OPEN' AND t.auto_skip_allowed_at IS NULL AND b.status = 'PENDING' THEN 0
        ELSE 1
      END ASC, t.reported_at DESC
      LIMIT ? OFFSET ?`,
    ...args,
  );
  return capturedView({
    items: rows,
    count: rows.length,
    total: Number(totalRow?.total || 0),
    limit,
    offset,
    scope: appTodayOpen ? APP_TODAY_OPEN_SCOPE : "ALL",
    today_start: appTodayOpen ? todayStart : null,
  }, capture);
}

function pendingResults(state: DurableObjectState, url: URL, capture?: D173ViewCapture): Response {
  const userId = String(url.searchParams.get("user_id") || "").trim();
  const parsed = Number(url.searchParams.get("limit") || 20);
  const limit = Math.max(1, Math.min(100, Number.isFinite(parsed) ? Math.trunc(parsed) : 20));
  const displayOnly = url.searchParams.get("display_only") === "1";
  if (!userId) return capturedView({ error: "USER_ID_REQUIRED" }, capture, 400);
  const rows = d166MeasuredSqlRows<SqlRow>(state, "PICKER_RESULTS_PENDING", 
    `SELECT a.result_event_id, a.batch_id, a.batch_version, a.received_at, a.displayed_at, a.acknowledged_at,
            a.created_at,
            s.sku, s.product_name, s.resolution AS status, s.resolution, s.result_at AS resolved_at,
            b.status AS current_batch_status, b.resolution AS current_resolution, b.version AS current_batch_version,
            CASE
              WHEN e.event_type IN ('BATCH_AUTO_SKIP_ALLOWED','TICKET_AUTO_SKIP_ALLOWED') THEN 'SYSTEM_TIMEOUT'
              WHEN e.event_type = 'BATCH_CORRECTED' THEN 'REPORTER_CORRECTION'
              ELSE COALESCE(NULLIF(b.resolution_source, ''), 'REPORTER')
            END AS resolution_source,
            CASE WHEN e.event_type = 'BATCH_CORRECTED'
              THEN json_extract(e.payload_json, '$.from') ELSE NULL END AS correction_from_status,
            COALESCE(resolver.display_name, '') AS resolved_by_display_name,
            COALESCE(resolver.employee_code, e.actor_employee_code, '') AS resolved_by_employee_code,
            COALESCE(resolver.role, '') AS resolved_by_role
       FROM result_acknowledgements a
       JOIN result_event_snapshots s ON s.result_event_id = a.result_event_id
       JOIN report_batches b ON b.batch_id = a.batch_id
       LEFT JOIN report_events e ON e.event_id = a.result_event_id
       LEFT JOIN users resolver ON resolver.user_id = e.actor_user_id
      WHERE a.target_user_id = ? AND a.acknowledged_at IS NULL
        ${displayOnly ? "AND a.displayed_at IS NULL" : ""}
      ORDER BY a.created_at ASC, a.result_event_id ASC
      LIMIT ?`,
    userId,
    limit,
  );
  return capturedView({ items: rows, count: rows.length }, capture);
}

async function updateResultStage(state: DurableObjectState, request: Request): Promise<Response> {
  const body = (await request.json()) as {
    actor?: Actor;
    result_event_id?: string;
    stage?: string;
  };
  const actor = body.actor;
  const resultEventId = String(body.result_event_id || "").trim();
  const stage = String(body.stage || "").trim().toUpperCase();
  if (!actor?.user_id || !resultEventId || !["RECEIVED", "DISPLAYED", "ACKNOWLEDGED"].includes(stage)) {
    return json({ error: "INVALID_INPUT" }, 400);
  }

  const outcome = state.storage.transactionSync(() => {
    const row = first(state.storage.sql.exec<SqlRow>(
      `SELECT result_event_id, batch_id, batch_version, target_user_id,
              received_at, displayed_at, acknowledged_at, created_at
         FROM result_acknowledgements
        WHERE result_event_id = ? AND target_user_id = ?
        LIMIT 1`,
      resultEventId,
      actor.user_id,
    ).toArray());
    if (!row) return { status: 404, payload: { error: "RESULT_ACK_NOT_FOUND" } };

    const at = new Date().toISOString();
    if (stage === "RECEIVED") {
      state.storage.sql.exec(
        `UPDATE result_acknowledgements
            SET received_at = COALESCE(received_at, ?), updated_at = ?
          WHERE result_event_id = ? AND target_user_id = ?`,
        at, at, resultEventId, actor.user_id,
      );
    } else if (stage === "DISPLAYED") {
      state.storage.sql.exec(
        `UPDATE result_acknowledgements
            SET received_at = COALESCE(received_at, ?),
                displayed_at = COALESCE(displayed_at, ?),
                updated_at = ?
          WHERE result_event_id = ? AND target_user_id = ? AND displayed_at IS NULL`,
        at, at, at, resultEventId, actor.user_id,
      );
    } else {
      state.storage.sql.exec(
        `UPDATE result_acknowledgements
            SET received_at = COALESCE(received_at, ?),
                displayed_at = COALESCE(displayed_at, ?),
                acknowledged_at = COALESCE(acknowledged_at, ?),
                updated_at = ?
          WHERE result_event_id = ? AND target_user_id = ?`,
        at, at, at, at, resultEventId, actor.user_id,
      );
    }

    let ackEventId: string | null = null;
    if (stage === "ACKNOWLEDGED" && !row.acknowledged_at) {
      const counts = first(state.storage.sql.exec<SqlRow>(
        `SELECT COUNT(*) AS target_count,
                SUM(CASE WHEN acknowledged_at IS NOT NULL THEN 1 ELSE 0 END) AS acknowledged_count
           FROM result_acknowledgements
          WHERE batch_id = ? AND batch_version = ?`,
        row.batch_id,
        row.batch_version,
      ).toArray()) || {};
      ackEventId = crypto.randomUUID();
      state.storage.sql.exec(
        `INSERT INTO report_events (
           event_id, batch_id, ticket_id, event_type, actor_user_id, actor_employee_code, payload_json, created_at
         ) VALUES (?, ?, NULL, 'RESULT_ACKNOWLEDGED', ?, ?, ?, ?)`,
        ackEventId,
        row.batch_id,
        actor.user_id,
        actor.employee_code,
        JSON.stringify({
          result_event_id: resultEventId,
          batch_version: Number(row.batch_version || 1),
          acknowledged_count: Number(counts.acknowledged_count || 0),
          target_count: Number(counts.target_count || 0),
        }),
        at,
      );
      state.storage.sql.exec(
        `INSERT INTO audit_log (
           audit_id, actor_user_id, actor_employee_code, actor_role, actor_display_name,
           action, target_type, target_id, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, 'RESULT_ACKNOWLEDGE', 'RESULT_EVENT', ?, ?, ?)`,
        crypto.randomUUID(),
        actor.user_id,
        actor.employee_code,
        actor.role || null,
        actor.display_name || null,
        resultEventId,
        JSON.stringify({ batch_id: row.batch_id, batch_version: Number(row.batch_version || 1) }),
        at,
      );
    }

    const updated = first(state.storage.sql.exec<SqlRow>(
      `SELECT result_event_id, batch_id, batch_version, target_user_id,
              received_at, displayed_at, acknowledged_at, created_at, updated_at
         FROM result_acknowledgements
        WHERE result_event_id = ? AND target_user_id = ?`,
      resultEventId,
      actor.user_id,
    ).toArray()) || {};
    return { status: 200, payload: { status: stage.toLowerCase(), acknowledgement: updated, event_id: ackEventId, displayed_new: stage === "DISPLAYED" && !row.displayed_at } };
  });

  return json(outcome.payload, outcome.status);
}

function getSla(state: DurableObjectState): Response {
  const config = readSlaConfig(state);
  return json({ configured: Boolean(config), sla: config });
}

async function putSla(state: DurableObjectState, request: Request): Promise<Response> {
  const body = (await request.json()) as {
    warning_minutes?: unknown;
    warning_enabled?: unknown;
    escalation_minutes?: unknown;
    escalation_enabled?: unknown;
    auto_skip_minutes?: unknown;
    auto_skip_enabled?: unknown;
    auto_skip_mode?: unknown;
    skip_to_stock_enabled?: unknown;
    skip_to_stock_minutes?: unknown;
    expected_policy_version?: unknown;
    request_id?: unknown;
    actor?: Actor;
  };
  const actor = body.actor;
  const requestedRequestId = String(body.request_id || "").trim();
  const requestId = /^[A-Za-z0-9._:-]{8,128}$/.test(requestedRequestId) ? requestedRequestId : crypto.randomUUID();
  const previous = readSlaConfig(state);
  const currentPolicyVersion = Math.max(0, Number(previous?.policy_version || 0));
  const expectedPolicyVersion = body.expected_policy_version == null || body.expected_policy_version === ""
    ? currentPolicyVersion
    : Number(body.expected_policy_version);
  if (!Number.isInteger(expectedPolicyVersion) || expectedPolicyVersion !== currentPolicyVersion) {
    return json({
      error: "SLA_CONFIG_STALE",
      message: "Cấu hình thời gian xử lý đã được cập nhật ở phiên khác. Hệ thống đã giữ bản mới nhất.",
      configured: Boolean(previous),
      sla: previous,
    }, 409);
  }
  const validated = validateOperationalSlaConfig(body);
  if (!actor?.user_id || !validated.ok) {
    return json({
      error: "INVALID_SLA_CONFIG",
      rules: {
        warning_minutes: "1..1440",
        warning_enabled: "boolean; default true",
        escalation_minutes: "> warning and <= 2880",
        escalation_enabled: "boolean; default true",
        auto_skip_minutes: "> escalation and <= 10080",
        auto_skip_enabled: "boolean",
        auto_skip_mode: "FIRST_REPORT|PER_PICKER",
        skip_to_stock_enabled: "boolean; default true",
        skip_to_stock_minutes: "1..10080; counted from first published result",
      },
    }, 400);
  }

  const at = new Date().toISOString();
  const value: OperationalSlaConfig = {
    ...validated.value,
    policy_version: Math.max(3, currentPolicyVersion + 1),
    effective_at: Number(previous?.policy_version || 0) >= 2 && previous?.effective_at ? previous.effective_at : at,
  };
  state.storage.transactionSync(() => {
    state.storage.sql.exec(
      `INSERT INTO app_config (key, value_json, updated_at, updated_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      SLA_CONFIG_KEY,
      JSON.stringify(value),
      at,
      actor.user_id,
    );

    // Fail-safe policy change: disabling auto-skip or changing timing mode cancels
    // all not-yet-fired automatic deadlines. Re-enabling never retroactively
    // schedules old batches/tickets; only new reports get deadlines.
    if (!value.auto_skip_enabled || (previous?.auto_skip_mode && previous.auto_skip_mode !== value.auto_skip_mode)) {
      state.storage.sql.exec(
        "UPDATE report_batches SET auto_skip_deadline_at = NULL WHERE status = 'PENDING' AND auto_skip_deadline_at IS NOT NULL",
      );
      state.storage.sql.exec(
        `UPDATE report_tickets
            SET auto_skip_deadline_at = NULL
          WHERE status = 'OPEN'
            AND auto_skip_allowed_at IS NULL
            AND auto_skip_deadline_at IS NOT NULL`,
      );
    }

    state.storage.sql.exec(
      `INSERT INTO audit_log (
         audit_id, actor_user_id, actor_employee_code, actor_role, actor_display_name,
         action, target_type, target_id, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, ?, 'SLA_CONFIG_UPDATE', 'APP_CONFIG', ?, ?, ?)`,
      crypto.randomUUID(),
      actor.user_id,
      actor.employee_code,
      actor.role || null,
      actor.display_name || null,
      SLA_CONFIG_KEY,
      JSON.stringify({
        ...value,
        request_id: requestId,
        requested_auto_skip_mode: value.auto_skip_mode,
        previous_auto_skip_enabled: previous?.auto_skip_enabled ?? false,
        previous_auto_skip_mode: previous?.auto_skip_mode ?? null,
      }),
      at,
    );
  });

  // D141: do not trust the value just written in memory. Read the SQLite authority
  // back through the same parser used by GET /operational/sla and verify the entire
  // policy before reporting success to the Web client.
  const persisted = readSlaConfig(state);
  const persistedMatches = Boolean(
    persisted &&
    persisted.warning_minutes === value.warning_minutes &&
    persisted.warning_enabled === value.warning_enabled &&
    persisted.escalation_minutes === value.escalation_minutes &&
    persisted.escalation_enabled === value.escalation_enabled &&
    persisted.auto_skip_minutes === value.auto_skip_minutes &&
    persisted.auto_skip_enabled === value.auto_skip_enabled &&
    persisted.auto_skip_mode === value.auto_skip_mode &&
    persisted.skip_to_stock_enabled === value.skip_to_stock_enabled &&
    persisted.skip_to_stock_minutes === value.skip_to_stock_minutes &&
    Number(persisted.policy_version || 0) === Number(value.policy_version || 0) &&
    String(persisted.effective_at || "") === String(value.effective_at || "")
  );

  // The policy row may already be committed even if verification fails, so keep
  // deadline scheduling consistent with the database before returning fail-closed.
  await scheduleNextOperationalAlarm(state);

  if (!persistedMatches || !persisted) {
    return json({
      error: "SLA_PERSISTENCE_VERIFY_FAILED",
      message: "Máy chủ đã ghi cấu hình nhưng đọc xác minh từ SQLite không khớp. Không xác nhận lưu thành công.",
      request_id: requestId,
      requested_mode: value.auto_skip_mode,
      persisted_mode: persisted?.auto_skip_mode ?? null,
      base_policy_version: currentPolicyVersion,
      persisted_policy_version: Number(persisted?.policy_version || 0),
      configured: Boolean(persisted),
      sla: persisted,
    }, 500);
  }

  return json({
    status: "saved",
    configured: true,
    sla: persisted,
    verification: {
      request_id: requestId,
      requested_mode: value.auto_skip_mode,
      previous_mode: previous?.auto_skip_mode ?? null,
      persisted_mode: persisted.auto_skip_mode,
      base_policy_version: currentPolicyVersion,
      persisted_policy_version: Number(persisted.policy_version || 0),
      sqlite_readback: "PASS",
    },
  });
}

function pickerRealtimeEligibilitySql(event: string, ticket: string): string {
  // Only fixed internal aliases are supplied. Both single-event delivery and
  // bounded coverage scans share this predicate, so audience rules cannot drift.
  return `EXISTS (
         SELECT 1 FROM users u
          WHERE u.user_id = ?
            AND u.role = 'PICKER'
            AND u.status = 'ACTIVE'
            AND COALESCE(u.shortage_reporting_enabled, 0) = 1
       )
       AND (
         (${ticket} IS NOT NULL AND EXISTS (
           SELECT 1 FROM report_tickets t
            WHERE t.ticket_id = ${ticket} AND t.picker_user_id = ?
         ))
         OR EXISTS (
           SELECT 1 FROM result_acknowledgements a
            WHERE a.result_event_id = ${event} AND a.target_user_id = ?
         )
         OR EXISTS (
           SELECT 1
             FROM report_events e
             JOIN report_tickets t ON t.batch_id = e.batch_id
            WHERE e.event_id = ${event}
              AND e.event_type = 'SLA_ESCALATED'
              AND t.picker_user_id = ?
              AND t.status = 'OPEN'
              AND t.auto_skip_allowed_at IS NULL
         )
         OR EXISTS (
           SELECT 1 FROM report_events e
            WHERE e.event_id = ${event} AND e.actor_user_id = ?
         )
       )`;
}

export function pickerCanReceiveRealtimeEvent(
  state: DurableObjectState, eventId: string, ticketId: string | null, userId: string,
): boolean {
  if (!eventId || !userId) return false;
  const row = first(state.storage.sql.exec<SqlRow>(
    `SELECT 1 AS allowed FROM (SELECT ? AS event_id, ? AS ticket_id) candidate
      WHERE ${pickerRealtimeEligibilitySql("candidate.event_id", "candidate.ticket_id")} LIMIT 1`,
    eventId, ticketId, userId, userId, userId, userId, userId,
  ).toArray());
  return Boolean(row);
}

/** Prove every global sequence in a SMALL interval exists and is ineligible.
 * Missing/retained-away rows are not evidence of another audience. One indexed
 * range query reuses the exact delivery predicate instead of N object reads. */
export function pickerRealtimeGapIsIneligible(
  state: DurableObjectState, userId: string, fromSeq: number, throughSeq: number,
): boolean {
  const count = throughSeq - fromSeq + 1;
  if (!userId || !Number.isSafeInteger(fromSeq) || fromSeq < 1 || !Number.isSafeInteger(throughSeq) || count < 1 || count > 100) return false;
  const rows = state.storage.sql.exec<SqlRow>(
    `SELECT candidate.seq,
       CASE WHEN ${pickerRealtimeEligibilitySql("candidate.event_id", "candidate.ticket_id")} THEN 1 ELSE 0 END AS allowed
       FROM realtime_events candidate WHERE candidate.seq >= ? AND candidate.seq <= ?
       ORDER BY candidate.seq ASC LIMIT 101`,
    userId, userId, userId, userId, userId, fromSeq, throughSeq,
  ).toArray();
  return rows.length === count && rows.every((row, index) => Number(row.seq) === fromSeq + index && Number(row.allowed) === 0);
}

export function pickerRealtimeSnapshot(
  state: DurableObjectState,
  batchId: string,
  eventId: string,
  ticketId: string | null,
  userId: string,
): Record<string, unknown> | null {
  if (!batchId || !userId) return null;
  const batch = first(state.storage.sql.exec<SqlRow>(
    `SELECT batch_id, sku, product_name, status AS batch_status,
            resolution AS current_resolution, resolution_source AS current_resolution_source,
            resolved_at AS current_resolved_at, version AS current_batch_version,
            CASE WHEN EXISTS (SELECT 1 FROM report_batches prior
                 WHERE prior.batch_id = report_batches.previous_batch_id
                   AND date(prior.resolved_at, '+7 hours') = date(report_batches.first_report_at, '+7 hours'))
              THEN previous_batch_id ELSE NULL END AS previous_batch_id
       FROM report_batches
      WHERE batch_id = ?
      LIMIT 1`,
    batchId,
  ).toArray());
  if (!batch) return null;

  const ticket = first(state.storage.sql.exec<SqlRow>(
    `SELECT ticket_id, status AS ticket_status, reported_at, withdraw_deadline_at, withdrawn_at, resolved_at,
             auto_skip_deadline_at, auto_skip_allowed_at, resolution, resolution_source
       FROM report_tickets
      WHERE batch_id = ? AND picker_user_id = ?
        AND (? IS NULL OR ticket_id = ?)
      ORDER BY reported_at DESC
      LIMIT 1`,
    batchId,
    userId,
    ticketId,
    ticketId,
  ).toArray());

  const result = first(state.storage.sql.exec<SqlRow>(
    `SELECT s.result_event_id, s.batch_version, s.event_type, s.resolution, s.result_at,
            a.received_at, a.displayed_at, a.acknowledged_at,
            CASE
              WHEN s.event_type IN ('BATCH_AUTO_SKIP_ALLOWED','TICKET_AUTO_SKIP_ALLOWED') THEN 'SYSTEM_TIMEOUT'
              WHEN s.event_type = 'BATCH_CORRECTED' THEN 'REPORTER_CORRECTION'
              ELSE COALESCE(NULLIF(b.resolution_source, ''), 'REPORTER')
            END AS resolution_source,
            CASE WHEN e.event_type = 'BATCH_CORRECTED'
              THEN json_extract(e.payload_json, '$.from') ELSE NULL END AS correction_from_status,
            COALESCE(resolver.display_name, '') AS resolved_by_display_name,
            COALESCE(resolver.employee_code, e.actor_employee_code, '') AS resolved_by_employee_code,
            COALESCE(resolver.role, '') AS resolved_by_role
       FROM result_event_snapshots s
       JOIN result_acknowledgements a
         ON a.result_event_id = s.result_event_id
        AND a.target_user_id = ?
       JOIN report_batches b ON b.batch_id = s.batch_id
       LEFT JOIN report_events e ON e.event_id = s.result_event_id
       LEFT JOIN users resolver ON resolver.user_id = e.actor_user_id
      WHERE s.result_event_id = ?
      LIMIT 1`,
    userId,
    eventId,
  ).toArray());

  return {
    ...batch,
    ticket: ticket ? { ...ticket } : null,
    result_event: result ? { ...result } : null,
  };
}

function pickerRealtimeMetadata(
  state: DurableObjectState,
  eventId: string,
  eventType: string,
  payloadValue: unknown,
  userId: string,
): Record<string, unknown> {
  const payload = parseJsonObject(payloadValue);
  if (["BATCH_RESOLVED", "BATCH_CORRECTED", "BATCH_AUTO_SKIP_ALLOWED", "TICKET_AUTO_SKIP_ALLOWED"].includes(eventType)) {
    const result = first(state.storage.sql.exec<SqlRow>(
      `SELECT resolution, result_at, batch_version
         FROM result_event_snapshots
        WHERE result_event_id = ?
        LIMIT 1`,
      eventId,
    ).toArray());
    return result
      ? {
          resolution: String(result.resolution || ""),
          result_at: String(result.result_at || ""),
          batch_version: Number(result.batch_version || 0),
        }
      : {};
  }
  if (eventType === "RESULT_ACKNOWLEDGED") {
    return {
      result_event_id: String(payload.result_event_id || ""),
      batch_version: Number(payload.batch_version || 0),
      acknowledged_by_current_user: true,
    };
  }
  if (eventType === "REPORT_CREATED" || eventType === "REPORT_WITHDRAWN") {
    return { sku: String(payload.sku || "") };
  }
  const actorOwnsEvent = Boolean(first(state.storage.sql.exec<SqlRow>(
    "SELECT 1 AS owned FROM report_events WHERE event_id = ? AND actor_user_id = ? LIMIT 1",
    eventId,
    userId,
  ).toArray()));
  return actorOwnsEvent ? {} : {};
}

function delta(state: DurableObjectState, url: URL): Response {
  const afterSeqRaw = Number(url.searchParams.get("after_seq") || 0);
  const afterSeq = Math.max(0, Number.isFinite(afterSeqRaw) ? Math.trunc(afterSeqRaw) : 0);
  const limitRaw = Number(url.searchParams.get("limit") || 100);
  const limit = Math.max(1, Math.min(MAX_DELTA_LIMIT, Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 100));
  const role = String(url.searchParams.get("role") || "") as RealtimeRole;
  const userId = String(url.searchParams.get("user_id") || "").trim();
  const clientEpoch = String(url.searchParams.get("stream_epoch") || "").trim();
  if (!["PICKER", "REPORTER", "ADMIN", "PICKPACK_ADMIN", "ROOT"].includes(role) || !userId) {
    return json({ error: "INVALID_REALTIME_IDENTITY" }, 400);
  }

  const stream = realtimeStreamMetadata(state);
  const epochMismatch = Boolean(clientEpoch && clientEpoch !== stream.stream_epoch);
  const cursorAhead = afterSeq > stream.latest_seq;
  const retentionGap = stream.retained_from_seq > 0 && afterSeq < stream.retained_from_seq - 1;
  if (epochMismatch || cursorAhead || retentionGap) {
    return json({
      after_seq: afterSeq,
      events: [],
      count: 0,
      latest_seq: stream.latest_seq,
      cursor_seq: stream.latest_seq,
      retained_from_seq: stream.retained_from_seq,
      stream_epoch: stream.stream_epoch,
      has_more: false,
      resync_required: true,
      resync_reason: epochMismatch
        ? "STREAM_EPOCH_CHANGED"
        : (cursorAhead ? "CURSOR_AHEAD_OF_STREAM" : "CURSOR_BEFORE_RETENTION"),
      complete: false,
      limit,
      scanned_count: 0,
    });
  }

  // Scan a bounded global window, then project only events authorized for this principal.
  // cursor_seq therefore advances across other users' global sequence numbers without
  // pretending that an authorized Picker stream must be numerically contiguous.
  const scanned = state.storage.sql.exec<SqlRow>(
    `SELECT e.seq, e.event_id, e.event_type, e.batch_id, e.ticket_id,
            e.batch_version, e.scopes_json, e.payload_json, e.created_at
       FROM realtime_events e
      WHERE e.seq > ?
      ORDER BY e.seq ASC
      LIMIT ?`,
    afterSeq,
    limit,
  ).toArray();

  const selected = role === "PICKER"
    ? scanned.filter((row) => pickerCanReceiveRealtimeEvent(
        state,
        String(row.event_id || ""),
        row.ticket_id == null ? null : String(row.ticket_id),
        userId,
      ))
    : scanned;

  const events = selected.map((row) => {
    const eventId = String(row.event_id || "");
    const eventType = String(row.event_type || "");
    const batchId = String(row.batch_id || "");
    const ticketId = row.ticket_id == null ? null : String(row.ticket_id);
    const snapshot = role === "PICKER"
      ? pickerRealtimeSnapshot(state, batchId, eventId, ticketId, userId)
      : (batchId ? currentBatchSnapshot(state, batchId) : null);
    return {
      seq: Number(row.seq || 0),
      event_id: eventId,
      event: eventType,
      batch_id: batchId || null,
      ticket_id: ticketId,
      batch_version: Number(row.batch_version || 0),
      scopes: role === "PICKER"
        ? parseJsonArray(row.scopes_json).filter((scope) => scope === "picker_reports")
        : parseJsonArray(row.scopes_json),
      metadata: role === "PICKER"
        ? pickerRealtimeMetadata(state, eventId, eventType, row.payload_json, userId)
        : parseJsonObject(row.payload_json),
      snapshot,
      server_time: String(row.created_at || ""),
    };
  });

  const cursorSeq = scanned.length
    ? Number(scanned[scanned.length - 1]?.seq || afterSeq)
    : Math.min(afterSeq, stream.latest_seq);
  const hasMore = cursorSeq < stream.latest_seq;
  return json({
    after_seq: afterSeq,
    events,
    count: events.length,
    latest_seq: stream.latest_seq,
    cursor_seq: cursorSeq,
    retained_from_seq: stream.retained_from_seq,
    stream_epoch: stream.stream_epoch,
    has_more: hasMore,
    resync_required: false,
    resync_reason: null,
    // Compatibility marker for older clients. New clients use has_more/resync_required.
    complete: !hasMore,
    limit,
    scanned_count: scanned.length,
    // This proof covers the global rows actually scanned BEFORE audience
    // filtering. A numeric hole in Picker events need not be a lost event.
    // A snapshot/mutation response alone never grants this cursor coverage.
    audience_coverage: {
      from_seq: afterSeq + 1, through_seq: cursorSeq,
      stream_epoch: stream.stream_epoch, user_id: userId, role,
      scope: "AUTHORIZED_GLOBAL_SCAN", complete: true,
    },
  });
}

export type D173OperationalSnapshotPart = "queue" | "recent" | "overdue" | "counters" | "reports" | "results";

/** Execute the SAME bounded public projection synchronously. Capturing its
 * payload before creating the Response avoids an await between snapshot parts.
 * Reuse is scoped to this invocation and only replaces equal aggregate queries. */
export function readD173OperationalSnapshotPart(
  state: DurableObjectState, part: D173OperationalSnapshotPart, url: URL,
  nowMs: number, reuse: D173CounterReuse = {},
): { status: number; payload: Record<string, unknown> } {
  let payload: Record<string, unknown> = {};
  const capture = (value: Record<string, unknown>) => { payload = value; };
  const result = part === "queue" ? reporterQueue(state, url, capture, nowMs)
    : part === "recent" ? reporterRecent(state, url, capture, nowMs)
    : part === "overdue" ? reporterOverdue(state, url, capture, nowMs)
    : part === "counters" ? reporterCounters(state, url, capture, nowMs, reuse)
    : part === "reports" ? pickerReports(state, url, capture, nowMs)
    : pendingResults(state, url, capture);
  return { status: result.status, payload };
}

function realtimeEventById(state: DurableObjectState, url: URL): Response {
  const eventId = String(url.searchParams.get("event_id") || "").trim();
  if (!eventId) return json({ error: "EVENT_ID_REQUIRED" }, 400);
  const row = first(state.storage.sql.exec<SqlRow>(
    `SELECT seq, event_id, event_type, batch_id, ticket_id, batch_version, scopes_json, payload_json, created_at
       FROM realtime_events WHERE event_id = ? LIMIT 1`,
    eventId,
  ).toArray());
  if (!row) return json({ error: "EVENT_NOT_FOUND" }, 404);
  const batchId = String(row.batch_id || "");
  const snapshot = batchId ? currentBatchSnapshot(state, batchId) : null;
  return json({
    event: {
      seq: Number(row.seq || 0),
      event_id: String(row.event_id || ""),
      event: String(row.event_type || ""),
      batch_id: batchId || null,
      batch_version: Number(row.batch_version || 0),
      scopes: parseJsonArray(row.scopes_json),
      metadata: parseJsonObject(row.payload_json),
      snapshot,
      server_time: String(row.created_at || ""),
    },
  });
}

function adminInsights(state: DurableObjectState, url: URL): Response {
  const from = String(url.searchParams.get("from") || "").trim();
  const to = String(url.searchParams.get("to") || "").trim();
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (!from || !to || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return json({ error: "INVALID_REPORTING_RANGE" }, 400);
  }
  if (toMs - fromMs > 60 * 86_400_000) {
    return json({ error: "REPORTING_RANGE_TOO_LARGE", max_range_days: 60 }, 400);
  }

  const config = readSlaConfig(state);
  let warning = 0;
  let escalated = 0;
  if (config) {
    const now = Date.now();
    const warningCutoff = new Date(now - config.warning_minutes * 60_000).toISOString();
    const escalationCutoff = new Date(now - config.escalation_minutes * 60_000).toISOString();
    const slaCounts = first(
      state.storage.sql.exec<SqlRow>(
        `SELECT
           COALESCE(SUM(CASE WHEN first_report_at <= ? THEN 1 ELSE 0 END),0) AS escalated_count,
           COALESCE(SUM(CASE WHEN first_report_at <= ? AND first_report_at > ? THEN 1 ELSE 0 END),0) AS warning_count
         FROM report_batches
        WHERE status = 'PENDING'`,
        escalationCutoff,
        warningCutoff,
        escalationCutoff,
      ).toArray(),
    ) || {};
    warning = Number(slaCounts.warning_count || 0);
    escalated = Number(slaCounts.escalated_count || 0);
  }

  const recurrence = state.storage.sql.exec<SqlRow>(
    `SELECT b.sku, b.product_name, COUNT(*) AS recurrence_count,
            MAX(b.first_report_at) AS latest_first_report_at
       FROM report_batches b
      WHERE b.previous_batch_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM report_batches prior
           WHERE prior.batch_id = b.previous_batch_id
             AND date(prior.resolved_at, '+7 hours') = date(b.first_report_at, '+7 hours'))
        AND b.first_report_at >= ? AND b.first_report_at < ?
      GROUP BY b.sku, b.product_name
      ORDER BY recurrence_count DESC, latest_first_report_at DESC
      LIMIT 10`,
    from,
    to,
  ).toArray();
  return json({
    period: { from, to, max_range_days: 60 },
    server_now: new Date().toISOString(),
    sla: { configured: Boolean(config), config, warning_count: warning, escalated_count: escalated },
    recurrence: { top_skus: recurrence },
  });
}

export async function handleOperationalV2CoreRequest(state: DurableObjectState, request: Request): Promise<Response | null> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/operational/init") {
    initializeOperationalV2Schema(state);
    const readiness = operationalV2Readiness(state);
    return json({
      status: readiness.ready ? "ready" : "not_ready",
      ...readiness,
    }, readiness.ready ? 200 : 503);
  }

  if (request.method === "GET" && url.pathname === "/operational/reporter/counters") return reporterCounters(state, url);
  if (request.method === "GET" && url.pathname === "/operational/reporter/queue") return reporterQueue(state, url);
  if (request.method === "GET" && url.pathname === "/operational/reporter/overdue") return reporterOverdue(state, url);
  if (request.method === "GET" && url.pathname === "/operational/reporter/recent") return reporterRecent(state, url);
  if (request.method === "GET" && url.pathname === "/operational/reporter/batch-tickets") return reporterBatchTickets(state, url);
  if (request.method === "GET" && url.pathname === "/operational/picker/reports") return pickerReports(state, url);
  if (request.method === "GET" && url.pathname === "/operational/picker/results") return pendingResults(state, url);
  if (request.method === "POST" && url.pathname === "/operational/picker/result-stage") return updateResultStage(state, request);
  if (request.method === "GET" && url.pathname === "/operational/sla") return getSla(state);
  if (request.method === "PUT" && url.pathname === "/operational/sla") return putSla(state, request);
  if (request.method === "GET" && url.pathname === "/operational/realtime/delta") return delta(state, url);
  if (request.method === "GET" && url.pathname === "/operational/realtime/event") return realtimeEventById(state, url);
  if (request.method === "GET" && url.pathname === "/operational/admin/insights") return adminInsights(state, url);

  return null;
}
