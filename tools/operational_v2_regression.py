#!/usr/bin/env python3
"""Regression fixtures for Operational V2 result/event/privacy/count invariants."""

from __future__ import annotations

import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def fail(message: str) -> None:
    raise SystemExit(f"OPERATIONAL_V2_REGRESSION_FAIL: {message}")


def require_source_markers() -> None:
    operational = (ROOT / "service/src/operational-v2-core.ts").read_text(encoding="utf-8")
    read_model = (ROOT / "service/src/read-model-core.ts").read_text(encoding="utf-8")
    notifications = (ROOT / "service/src/notifications-core.ts").read_text(encoding="utf-8")
    business = (ROOT / "service/src/business-core.ts").read_text(encoding="utf-8")
    sla_auto = (ROOT / "service/src/sla-automation.ts").read_text(encoding="utf-8")
    core = (ROOT / "service/src/core.ts").read_text(encoding="utf-8")
    business_api = (ROOT / "service/src/business-api.ts").read_text(encoding="utf-8")
    read_api = (ROOT / "service/src/read-api.ts").read_text(encoding="utf-8")

    markers = {
        "immutable result snapshot table": "CREATE TABLE IF NOT EXISTS result_event_snapshots",
        "pending result reads snapshot": "JOIN result_event_snapshots s ON s.result_event_id = a.result_event_id",
        "event snapshot written at mutation": "INSERT OR IGNORE INTO result_event_snapshots",
        "picker delta ticket ownership": "WHERE t.ticket_id = ${ticket} AND t.picker_user_id = ?",
        "picker delta result targeting": "WHERE a.result_event_id = ${event} AND a.target_user_id = ?",
        "event version stays historical": "batch_version: Number(row.batch_version || 0)",
        "D070 strict threshold ordering": "autoSkip <= escalation",
        "D070 first-report mode": 'auto_skip_mode === "FIRST_REPORT"',
        "D070 per-Picker mode": 'auto_skip_mode !== "PER_PICKER"',
        "D070 timeout source": "SYSTEM_TIMEOUT",
        "D070 durable alarm": "async alarm(): Promise<void>",
        "D070 no retroactive deadline": "only new reports get deadlines",
        "D070 overdue warning tombstone": 'recordDeadlineOnce(state, batchId, "WARNING", null, now)',
        "D070 bounded alarm catch-up": "const MAX_DUE_PER_ALARM = 50",
        "D070 alarm minimum delay": "const MIN_ALARM_DELAY_MS = 1_000",
        "D070 alarm delivery failure isolation": "Provider failure must not throw the alarm and cause platform retry storms.",
        "D141 SLA SQLite readback": "const persisted = readSlaConfig(state);",
        "D141 SLA persistence mismatch fail closed": "SLA_PERSISTENCE_VERIFY_FAILED",
        "D141 SLA readback proof": 'sqlite_readback: "PASS"',
        "D141 SLA requested mode audit": "requested_auto_skip_mode: value.auto_skip_mode",
    }
    haystacks = {
        "immutable result snapshot table": operational,
        "pending result reads snapshot": operational,
        "event snapshot written at mutation": business,
        "picker delta ticket ownership": operational,
        "picker delta result targeting": operational,
        "event version stays historical": operational,
        "D070 strict threshold ordering": sla_auto,
        "D070 first-report mode": sla_auto,
        "D070 per-Picker mode": sla_auto,
        "D070 timeout source": sla_auto,
        "D070 durable alarm": core,
        "D070 no retroactive deadline": operational,
        "D070 overdue warning tombstone": sla_auto,
        "D070 bounded alarm catch-up": sla_auto,
        "D070 alarm minimum delay": sla_auto,
        "D070 alarm delivery failure isolation": core,
        "D141 SLA SQLite readback": operational,
        "D141 SLA persistence mismatch fail closed": operational,
        "D141 SLA readback proof": operational,
        "D141 SLA requested mode audit": operational,
    }
    for name, marker in markers.items():
        if marker not in haystacks[name]:
            fail(f"source invariant missing: {name}")

    # E109 shares the exact eligibility predicate between one-event delivery,
    # delta projection and a bounded filtered-gap proof. Keep every privacy gate
    # in that helper; moving SQL must not silently widen the Picker audience.
    eligibility = operational[operational.index("function pickerRealtimeEligibilitySql("):
                              operational.index("export function pickerCanReceiveRealtimeEvent(")]
    for marker in (
        "u.user_id = ?", "u.role = 'PICKER'", "u.status = 'ACTIVE'",
        "COALESCE(u.shortage_reporting_enabled, 0) = 1",
        "WHERE t.ticket_id = ${ticket} AND t.picker_user_id = ?",
        "WHERE a.result_event_id = ${event} AND a.target_user_id = ?",
        "e.event_type = 'SLA_ESCALATED'", "t.picker_user_id = ?",
        "t.status = 'OPEN'", "t.auto_skip_allowed_at IS NULL",
        "WHERE e.event_id = ${event} AND e.actor_user_id = ?",
    ):
        if marker not in eligibility:
            fail(f"E109 shared Picker eligibility guard missing: {marker}")
    for marker in (
        'pickerRealtimeEligibilitySql("candidate.event_id", "candidate.ticket_id")',
        "count > 100", "rows.length === count", "Number(row.seq) === fromSeq + index",
        "Number(row.allowed) === 0",
    ):
        if marker not in operational:
            fail(f"E109 bounded gap proof missing: {marker}")

    # D166 per-query SQL cursor measurements: existing statement results only,
    # bounded/aggregated in memory. No second query, network call or PII.
    metrics = (ROOT / "service/src/d166-sql-usage.ts").read_text(encoding="utf-8")
    system_metrics = (ROOT / "service/src/system-metrics-core.ts").read_text(encoding="utf-8")
    for marker in (
        '"BATCH_SNAPSHOT"',
        '"RECENT_RESULTS_COUNT"',
        '"RECENT_RESULTS_PAGE"',
        '"RECENT_STATUS_TOTALS"',
        '"RECENT_ACK_TOTALS"',
        'const allBuckets = new WeakMap<DurableObjectState, Map<string, Sample>>()',
        'recordD166SqlUsage(state, queryId, cursor, start);',
        'const cursor = state.storage.sql.exec<T>(sql, ...bindings);',
        'const rows = cursor.toArray();',
        'recordD166SqlUsage(state, queryId, cursor, start);',
        'SQLITE_DURABLE_D166_SQL_CURSOR_ROWS_READ_WRITTEN_AFTER_EXECUTION',
        'const MAX_BUCKET_HOURS = 36',
    ):
        if marker not in metrics:
            fail(f"D166 SQL cursor measurement contract missing: {marker}")
    for marker in (
        'd166MeasuredSqlRows<SqlRow>(state, "BATCH_SNAPSHOT"',
        'd166MeasuredSqlRows<SqlRow>(state, "RECENT_RESULTS_PAGE"',
        'd166MeasuredSqlRows<SqlRow>(state, "RECENT_STATUS_TOTALS"',
        'd166MeasuredSqlRows<SqlRow>(state, "RECENT_ACK_TOTALS"',
    ):
        if marker not in operational:
            fail(f"D166 expensive Inventory SQL lacks cursor instrumentation: {marker}")
    # E209 permits one exact count for suffix search / expanded Picker rows.
    # E055 still forbids an extra count on ordinary unfiltered pages.
    count_marker = 'd166MeasuredSqlRows<SqlRow>(state, "RECENT_RESULTS_COUNT"'
    start_marker = 'const filteredTotal = (suffix || pickerRows) ? Number(first('
    if operational.count(count_marker) != 1 or start_marker not in operational:
        fail("E055/E209 count must be conditional and unique")
    filtered = operational.split(start_marker, 1)[1].split("const summaryWhere =", 1)[0]
    for marker in (
        count_marker,
        'SELECT COUNT(*) AS total FROM report_batches b WHERE ${clause}',
        "GROUP BY b.batch_id, t.picker_employee_code",
        "t.status = 'WITHDRAWN'",
        ')?.total || 0) : null;',
    ):
        if marker not in filtered:
            fail(f"E055/E209 filtered count contract missing: {marker}")
    if 'total: filteredTotal !== null ? filteredTotal : status === "HAS_STOCK"' not in operational:
        fail("E055 unfiltered pagination must reuse per-status aggregate")
    if 'd166_sql_diagnostics: d166SqlUsageSnapshot(state)' not in system_metrics:
        fail("D166 SQL diagnostics missing from existing on-demand metrics endpoint")

    # D166: exactly one InventoryCore daily-folder authority across Worker
    # and Apps Script. No independent Apps Script create/list fallback, no
    # per-log SQL/Drive folder creation and no deletion of existing folders.
    folder_core = (ROOT / "service/src/runtime-logs-core.ts").read_text(encoding="utf-8")
    folder_worker = (ROOT / "service/src/runtime-logs.ts").read_text(encoding="utf-8")
    folder_agent = (ROOT / "ops/apps-script/agent-log-gateway/Code.gs").read_text(encoding="utf-8")
    service_index = (ROOT / "service/src/index.ts").read_text(encoding="utf-8")
    for marker in (
        "CREATE TABLE IF NOT EXISTS runtime_log_daily_folders",
        '"/runtime-logs/day-folder/lease"',
        '"/runtime-logs/day-folder/commit"',
        '"/runtime-logs/day-folder/release"',
        "lease_until_ms <= ?",
    ):
        if marker not in folder_core:
            fail(f"D166 shared daily-log authority missing: {marker}")
    for marker in (
        'runtime-logs/day-folder?parent_id=',
        'LOG_DAY_PROVISIONING_IN_PROGRESS',
        'LOG_DAY_COMMIT_VERIFY_FAILED',
        'resolveRuntimeLogDayForAgent(',
    ):
        if marker not in folder_worker:
            fail(f"D166 Worker canonical folder adoption missing: {marker}")
    for marker in (
        "function resolveDailyLogFolder_(rootFolder, when, idToken)",
        "/api/agent/log-day-folder",
        "LOG_DAY_CANONICAL_AUTHORITY_MISMATCH",
    ):
        if marker not in folder_agent:
            fail(f"D166 Apps Script canonical folder adoption missing: {marker}")
    if "rootFolder.createFolder(dateKey)" in folder_agent or "createAndConvergeDailyFolder_" in folder_agent:
        fail("D166 Apps Script independent Drive folder creation must be retired")
    if 'request.method === "GET" && url.pathname === "/api/agent/log-day-folder"' not in service_index:
        fail("D166 authenticated canonical log folder Worker endpoint missing")

    if "pickerCanReceiveRealtimeEvent" not in read_model or "pickerRealtimeSnapshot" not in read_model:
        fail("broadcast is not using Picker-authorized projection")
    if "status = 'RESOLVED'" not in notifications or "result_event_id" not in notifications:
        fail("notification target projection does not enforce result targets")
    for required in (
        "TICKET_AUTO_SKIP_ALLOWED",
        "BATCH_AUTO_SKIP_ALLOWED",
        "SLA_WARNING",
        "SLA_ESCALATED",
        "trg_v2_ticket_auto_skip_ack_target",
    ):
        if required not in operational:
            fail(f"D070 event/target invariant missing: {required}")
    if "auto_skip_allowed_at IS NULL" not in operational or "auto_skip_allowed_at IS NULL" not in business:
        fail("D070 active Picker projection/dedupe invariant missing")

    # D162: Operational V2 schema is initialized at DO activation. Ordinary API
    # traffic must not pay an extra /operational/init Durable Object invocation.
    if "initializeOperationalV2Schema(this.state);" not in core:
        fail("D162 InventoryCore activation schema initialization missing")
    if "ensureOperationalV2" in business_api or "ensureOperationalV2" in read_api:
        fail("D162 per-request operational readiness amplification returned")
    for marker in (
        "/authorized/operational/picker/reports",
        "/authorized/operational/picker/results",
        "/authorized/operational/picker/result-stage",
        "/authorized/operational/reporter/queue",
        "/authorized/operational/reporter/counters",
        "/authorized/operational/reporter/recent",
        "/authorized/operational/realtime/delta",
        "/authorized/realtime/ticket",
        "authorizeInteractiveIdentity",
        "x-supra-session-generation",
    ):
        if marker not in core:
            fail(f"D162 single-DO authorization marker missing: {marker}")

    # D162/D165: queue and recent workspace counters piggyback on existing business events; PER_PICKER timeout keeps the batch pending.
    for marker in (
        "queue_delta: existingBatch ? 0 : 1",
        "queue_delta: queueDelta",
        "recent_counter:",
    ):
        if marker not in business:
            fail(f"D162 reporter counter business metadata missing: {marker}")
    for marker in (
        "queue_delta: -1",
        "queue_delta: finalWaitingTicket ? -1 : 0",
        "recent_counter:",
        'after_status: "SKIP_ALLOWED"',
    ):
        if marker not in sla_auto:
            fail(f"D162 reporter counter SLA metadata missing: {marker}")

    # D166 supersedes the D165 first-report correction timer: both resolved
    # states share the published-result deadline with optimistic version fences.
    # The FIRST_REPORT/PER_PICKER SLA auto-skip clock remains separate.
    for marker in (
        '["PENDING", "SKIP_ALLOWED", "HAS_STOCK"].includes(target)',
        'from === "HAS_STOCK" && batch.resolution === "HAS_STOCK"',
        'from === "SKIP_ALLOWED" && batch.resolution === "SKIP_ALLOWED"',
        'RESULT_CORRECTION_EXPIRED',
        'RESULT_CORRECTION_DISABLED',
        'const deadline = batch.correction_deadline_at;',
        'batch.correction_deadline_at || correctionDeadlineFromResult(state, at)',
        'Number(batch.version || 0) !== expectedVersion',
        'recentCounter',
        '"BATCH_CORRECTED"',
        'resolution_source = \'REPORTER_CORRECTION\'',
        'target === "PENDING" ? 1 : 0',
    ):
        if marker not in business:
            fail(f"D165 cross-direction correction invariant missing: {marker}")
    if 'correctionDeadlineFromFirstReport' in business:
        fail("D166 correction must not use the first-report SLA timestamp")
    for marker in ('correctionEnabled &&', 'correction_deadline_at: correctionDeadline', 'readSlaConfig(state)?.skip_to_stock_enabled'):
        if marker not in operational:
            fail(f"D166 one SLA read per result page and shared deadline missing: {marker}")

    # D166 delta parity: currentBatchSnapshot formerly returned a resolved
    # row before adding correction_allowed. A passing initial list test did
    # not catch the missing realtime privilege. Assert the resolved branch
    # itself includes eligibility BEFORE its return (not only PENDING rows).
    snap_start = operational.find("export function currentBatchSnapshot(")
    snap_end = operational.find("function backfillResultEventSnapshots(", snap_start)
    snap = operational[snap_start:snap_end]
    resolved = snap.split('if (resolvedStatus !== "PENDING") {', 1)
    if len(resolved) != 2:
        fail("D166 snapshot lacks explicit resolved-state branch")
    resolved_body = resolved[1].split("const sla = slaState(", 1)[0]
    for token in (
        "correction_allowed: correctionAllowed",
        'resolvedStatus === "HAS_STOCK"',
        'resolvedStatus === "SKIP_ALLOWED"',
        "correctionExpiryMs > Date.now()",
        "config?.skip_to_stock_enabled",
    ):
        if token not in resolved_body:
            fail(f"D166 realtime result correction eligibility omitted: {token}")
    android_api = (ROOT / "android/app/src/main/java/cd/cc/supra/inventory/beta/InventoryApi.kt").read_text(encoding="utf-8")
    android_reporter = (ROOT / "android/app/src/main/java/cd/cc/supra/inventory/beta/ReporterController.kt").read_text(encoding="utf-8")
    web = (ROOT / "web/src/operational-app.ts").read_text(encoding="utf-8")
    for marker in ('"PENDING", "Đang xử lý"', '"HAS_STOCK", "Đã có hàng"', 'row.version'):
        if marker not in android_reporter:
            fail(f"D165 Android Skip correction action missing: {marker}")
    if 'fun correctBatch(batchId: String)' in android_api:
        fail("D165 old no-target/no-version Android correction helper returned")
    for marker in ('row.correction_allowed === true', 'data-correct-target="PENDING"', 'data-correct-target="${row.status === "SKIP_ALLOWED" ? "HAS_STOCK" : "SKIP_ALLOWED"}"'):
        if marker not in web:
            fail(f"D165 Web resolved Skip correction missing: {marker}")
    for marker in ('correction_from_status: fromStatus', 'result_event_id: resultEventId || null', 'target: { batchId }', 'Báo hàng {sku}'):
        if marker not in business_api:
            fail(f"D165 Picker FCM correction metadata/target missing: {marker}")
    if 'WHERE a.result_event_id = ${event} AND a.target_user_id = ?' not in eligibility:
        fail("D165 Picker realtime authorization must remain exact-event targeted")
    if 'scopes: ["sla_settings", "reporter_queue", "reporter_overdue", "reporter_recent"]' not in business_api:
        fail("D166 correction setting toggles must invalidate result eligibility over existing realtime")
    if 'counted from first published result' not in operational:
        fail("D166 service config validation still advertises obsolete first-report correction clock")

    # D165 PER_PICKER keeps the batch pending after timeout, so the business
    # resolver may compute queue_delta from remaining waiting tickets instead of
    # carrying the legacy unconditional -1 literal. FIRST_REPORT still closes.
    for marker in (
        'auto_skip_mode !== "PER_PICKER"',
        "final_batch_resolution: false",
        "overdue_delta:",
        'scopes: ["reporter_queue", "reporter_overdue", "picker_reports"]',
    ):
        if marker not in sla_auto:
            fail(f"D165 PER_PICKER timeout invariant missing: {marker}")

    # One exact counter endpoint is allowed for login/F5/reconnect/gap reconciliation.
    # Normal realtime events must not perform a count/read call.
    for marker in (
        "function reporterCounters",
        "queue_total:",
        "recent_total:",
        '"/operational/reporter/counters"',
    ):
        if marker not in operational:
            fail(f"D162 lightweight reporter counters endpoint missing: {marker}")

    # Live websocket broadcasts must carry the same queue/recent transition metadata
    # without a new provider or InventoryCore read.
    for marker in (
        "queue_delta?: unknown",
        "recent_counter?: unknown",
        "metadata.queue_delta = queueDelta",
        "metadata.recent_counter = payload.recent_counter",
        "GET /api/reporter/counters",
    ):
        if marker not in business_api:
            fail(f"D162 live reporter counter broadcast/route missing: {marker}")
    for marker in (
        "queue_delta?: -1 | 0 | 1",
        "recent_counter?:",
        "queue_delta: finalWaitingTicket ? -1 : 0",
    ):
        if marker not in sla_auto:
            fail(f"D162 live deadline reporter counter missing: {marker}")
    for marker in (
        "effect.queue_delta",
        "queue_delta: effect.queue_delta",
        "effect.recent_counter",
        "recent_counter: effect.recent_counter",
    ):
        if marker not in core:
            fail(f"D162 live deadline broadcast counter metadata missing: {marker}")

    schedule_pos = core.find("await scheduleNextOperationalAlarm(this.state);")
    broadcast_pos = core.find("for (const effect of effects) {", core.find("async alarm(): Promise<void>"))
    if schedule_pos < 0 or broadcast_pos < 0 or schedule_pos > broadcast_pos:
        fail("D070 alarm must reschedule authoritative work before best-effort delivery")


def fixture_connection() -> sqlite3.Connection:
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(
        """
        CREATE TABLE report_batches (
          batch_id TEXT PRIMARY KEY, sku TEXT, product_name TEXT, status TEXT,
          version INTEGER, resolution TEXT, resolved_at TEXT, updated_at TEXT
        );
        CREATE TABLE report_tickets (
          ticket_id TEXT PRIMARY KEY, batch_id TEXT, picker_user_id TEXT,
          picker_employee_code TEXT, status TEXT, reported_at TEXT
        );
        CREATE TABLE result_acknowledgements (
          result_event_id TEXT, batch_id TEXT, batch_version INTEGER,
          target_user_id TEXT, acknowledged_at TEXT, created_at TEXT
        );
        CREATE TABLE result_event_snapshots (
          result_event_id TEXT PRIMARY KEY, batch_id TEXT, batch_version INTEGER,
          event_type TEXT, sku TEXT, product_name TEXT, resolution TEXT,
          result_at TEXT, created_at TEXT
        );
        CREATE TABLE realtime_events (
          seq INTEGER PRIMARY KEY, event_id TEXT, event_type TEXT, batch_id TEXT,
          ticket_id TEXT, batch_version INTEGER, scopes_json TEXT, payload_json TEXT,
          created_at TEXT
        );
        CREATE TABLE report_events (
          event_id TEXT PRIMARY KEY, batch_id TEXT, ticket_id TEXT,
          event_type TEXT, actor_user_id TEXT, payload_json TEXT, created_at TEXT
        );
        """
    )
    db.execute(
        "INSERT INTO report_batches VALUES (?,?,?,?,?,?,?,?)",
        ("b1", "00123", "SP A", "HAS_STOCK", 6, "HAS_STOCK", "2026-09-18T00:06:00Z", "2026-09-18T00:06:00Z"),
    )
    db.executemany(
        "INSERT INTO report_tickets VALUES (?,?,?,?,?,?)",
        [
            ("t1", "b1", "p1", "101", "RESOLVED", "2026-09-18T00:00:00Z"),
            ("t2", "b1", "p2", "102", "RESOLVED", "2026-09-18T00:01:00Z"),
            ("t3", "b1", "p3", "103", "WITHDRAWN", "2026-09-18T00:02:00Z"),
        ],
    )
    db.executemany(
        "INSERT INTO result_event_snapshots VALUES (?,?,?,?,?,?,?,?,?)",
        [
            ("ev-skip", "b1", 5, "BATCH_RESOLVED", "00123", "SP A", "SKIP_ALLOWED", "2026-09-18T00:05:00Z", "2026-09-18T00:05:00Z"),
            ("ev-stock", "b1", 6, "BATCH_CORRECTED", "00123", "SP A", "HAS_STOCK", "2026-09-18T00:06:00Z", "2026-09-18T00:06:00Z"),
        ],
    )
    db.executemany(
        "INSERT INTO result_acknowledgements VALUES (?,?,?,?,?,?)",
        [
            ("ev-skip", "b1", 5, "p1", None, "2026-09-18T00:05:00Z"),
            ("ev-skip", "b1", 5, "p2", None, "2026-09-18T00:05:00Z"),
            ("ev-stock", "b1", 6, "p1", "2026-09-18T00:07:00Z", "2026-09-18T00:06:00Z"),
            ("ev-stock", "b1", 6, "p2", None, "2026-09-18T00:06:00Z"),
        ],
    )
    db.executemany(
        "INSERT INTO report_events VALUES (?,?,?,?,?,?,?)",
        [
            ("ev-other-ticket", "b1", "t2", "REPORT_CREATED", "p2", "{}", "2026-09-18T00:01:00Z"),
            ("ev-stock", "b1", None, "BATCH_CORRECTED", "reporter1", '{"to":"HAS_STOCK"}', "2026-09-18T00:06:00Z"),
            ("ev-own-ticket", "b1", "t1", "REPORT_CREATED", "p1", "{}", "2026-09-18T00:00:00Z"),
        ],
    )
    db.executemany(
        "INSERT INTO realtime_events VALUES (?,?,?,?,?,?,?,?,?)",
        [
            (1, "ev-other-ticket", "REPORT_CREATED", "b1", "t2", 2, '["reporter_queue","picker_reports"]', "{}", "2026-09-18T00:01:00Z"),
            (2, "ev-stock", "BATCH_CORRECTED", "b1", None, 6, '["reporter_recent","picker_reports"]', '{"to":"HAS_STOCK"}', "2026-09-18T00:06:00Z"),
            (3, "ev-own-ticket", "REPORT_CREATED", "b1", "t1", 1, '["reporter_queue","picker_reports"]', "{}", "2026-09-18T00:00:00Z"),
        ],
    )
    return db


def test_immutable_results(db: sqlite3.Connection) -> None:
    rows = db.execute(
        """
        SELECT a.result_event_id, a.batch_version, s.resolution, s.result_at,
               b.resolution AS current_resolution, b.version AS current_batch_version
          FROM result_acknowledgements a
          JOIN result_event_snapshots s ON s.result_event_id = a.result_event_id
          JOIN report_batches b ON b.batch_id = a.batch_id
         WHERE a.target_user_id = 'p1'
         ORDER BY a.created_at, a.result_event_id
        """
    ).fetchall()
    got = [(r["result_event_id"], r["batch_version"], r["resolution"]) for r in rows]
    if got != [("ev-skip", 5, "SKIP_ALLOWED"), ("ev-stock", 6, "HAS_STOCK")]:
        fail(f"immutable result snapshot mismatch: {got}")


def test_counts(db: sqlite3.Connection) -> None:
    row = db.execute(
        """
        SELECT
          (SELECT COUNT(*) FROM report_tickets t WHERE t.batch_id = b.batch_id) AS total_ticket_count,
          (SELECT COUNT(*) FROM report_tickets t WHERE t.batch_id = b.batch_id AND t.status = 'WITHDRAWN') AS withdrawn_ticket_count,
          (SELECT COUNT(DISTINCT a.target_user_id)
             FROM result_acknowledgements a
            WHERE a.batch_id = b.batch_id AND a.batch_version = b.version) AS ack_target_count,
          (SELECT COUNT(DISTINCT a.target_user_id)
             FROM result_acknowledgements a
            WHERE a.batch_id = b.batch_id AND a.batch_version = b.version
              AND a.acknowledged_at IS NOT NULL) AS acknowledged_count,
          (SELECT COUNT(DISTINCT COALESCE(t.picker_user_id, t.picker_employee_code))
             FROM report_tickets t
            WHERE t.batch_id = b.batch_id AND t.status = 'RESOLVED') AS affected_picker_count
        FROM report_batches b WHERE b.batch_id = 'b1'
        """
    ).fetchone()
    got = tuple(row[k] for k in ("total_ticket_count", "ack_target_count", "acknowledged_count", "affected_picker_count", "withdrawn_ticket_count"))
    if got != (3, 2, 1, 2, 1):
        fail(f"count integrity mismatch: {got}")


def test_picker_delta_privacy(db: sqlite3.Connection) -> None:
    rows = db.execute(
        """
        SELECT e.seq, e.event_id
          FROM realtime_events e
         WHERE e.seq > 0
           AND (
             (e.ticket_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM report_tickets t
                WHERE t.ticket_id = e.ticket_id AND t.picker_user_id = ?
             ))
             OR EXISTS (
               SELECT 1 FROM result_acknowledgements a
                WHERE a.result_event_id = e.event_id AND a.target_user_id = ?
             )
             OR EXISTS (
               SELECT 1 FROM report_events r
                WHERE r.event_id = e.event_id AND r.actor_user_id = ?
             )
           )
         ORDER BY e.seq
        """,
        ("p1", "p1", "p1"),
    ).fetchall()
    got = [r["event_id"] for r in rows]
    if got != ["ev-stock", "ev-own-ticket"]:
        fail(f"Picker privacy projection mismatch: {got}")


def test_result_targets(db: sqlite3.Connection) -> None:
    targets = [r[0] for r in db.execute(
        "SELECT DISTINCT target_user_id FROM result_acknowledgements WHERE result_event_id = 'ev-stock' ORDER BY target_user_id"
    ).fetchall()]
    if targets != ["p1", "p2"] or "p3" in targets:
        fail(f"result target mismatch: {targets}")


def main() -> None:
    require_source_markers()
    db = fixture_connection()
    test_immutable_results(db)
    test_counts(db)
    test_picker_delta_privacy(db)
    test_result_targets(db)
    print("OPERATIONAL_V2_REGRESSION_PASS")


if __name__ == "__main__":
    main()
