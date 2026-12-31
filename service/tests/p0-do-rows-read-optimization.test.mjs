import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { handlePdaManagerRelay } from "../src/pda-manager-relay.ts";

let coreModulesPromise;
async function loadCoreModules() {
  if (!coreModulesPromise) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          (specifier.startsWith("./") || specifier.startsWith("../")) &&
          context.parentURL?.startsWith("file:")
        ) {
          const base = dirname(fileURLToPath(context.parentURL));
          for (const ext of [".ts", "/index.ts"]) {
            const target = resolve(base, specifier + ext);
            if (existsSync(target)) {
              return { shortCircuit: true, url: pathToFileURL(target).href };
            }
          }
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.startsWith("file:") && url.endsWith(".ts")) {
          const source = readFileSync(fileURLToPath(url), "utf8");
          return {
            format: "module",
            source: stripTypeScriptTypes(source, { mode: "transform" }),
            shortCircuit: true,
          };
        }
        return nextLoad(url, context);
      },
    });
    coreModulesPromise = (async () => {
      const [opV2, biz] = await Promise.all([
        import("../src/operational-v2-core.ts"),
        import("../src/business-core.ts"),
      ]);
      return { ...opV2, ...biz };
    })();
  }
  return coreModulesPromise;
}

function createSqliteState(db, onExec) {
  return {
    storage: {
      sql: {
        exec(sql, ...args) {
          if (onExec) onExec(sql);
          if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
            const stmt = db.prepare(sql);
            const rows = stmt.all(...args);
            return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
          }
          // Multi-statement DDL/triggers/backfill use db.exec when no bind args exist.
          if (args.length === 0 && (sql.includes(";") || /^\s*(CREATE|DROP|ALTER|PRAGMA|BEGIN|COMMIT|ROLLBACK)\b/i.test(sql))) {
            db.exec(sql);
            return { toArray: () => [], rowsRead: 0, rowsWritten: 0 };
          }
          const stmt = db.prepare(sql);
          const info = stmt.run(...args);
          return { toArray: () => [], rowsRead: 0, rowsWritten: Number(info?.changes || 0) };
        },
      },
      transactionSync(fn) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const out = fn();
          db.exec("COMMIT");
          return out;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    },
    getWebSockets: () => [],
  };
}

function createRelayHarness(deviceCount) {
  const db = new DatabaseSync(":memory:");
  let selectCount = 0;
  const state = createSqliteState(db, (sql) => {
    if (/^\s*SELECT\b/i.test(sql)) selectCount++;
  });
  db.exec(
    "CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT); CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT);",
  );
  db.prepare(
    "INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id) VALUES('OP01','Op','SUPRA','ACTIVE','ADMIN','op-a')",
  ).run();
  for (let i = 1; i <= 5; i++) {
    db.prepare(
      "INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id) VALUES(?,?,'SUPRA','ACTIVE','PICKER',?)",
    ).run(`NV00${i}`, `Picker ${i}`, `picker-${i}`);
  }

  const devToken = "c".repeat(64);
  const devHash = createHash("sha256").update(devToken).digest("hex");
  const clientId = "11111111-1111-4111-8111-111111111111";

  const call = async (path, body = {}, headers = {}) => {
    const res = await handlePdaManagerRelay(
      state,
      new Request("https://inventory-core.internal/pda-manager/v1/" + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: await res.json() };
  };
  const admin = (op, body = {}) =>
    call("admin/" + op, { client_id: clientId, ...body }, { "x-pdam-actor": "op-a" });
  const device = (key, op, body = {}) =>
    call("device/" + op, body, { "x-pdam-device": key, "x-pdam-token": devToken });

  async function seed() {
    await admin("register", { history_cursor: 0 });
    const keys = [];
    for (let i = 0; i < deviceCount; i++) {
      const key = (i + 1).toString(16).padStart(64, "0");
      keys.push(key);
      db.prepare("INSERT INTO app_config VALUES(?,?)").run(
        "pda_registry:" + key,
        JSON.stringify({ serial_normalized: `PDA-${String(i).padStart(3, "0")}`, model: "MT90", launcher_version: i % 2 === 0 ? "0.4.18" : "0.4.17" }),
      );
      const enrolled = await admin("enroll", { device_key: key, credential_hash: devHash });
      assert.equal(enrolled.status, 200);
      await device(key, "sync", { policy_rev: -1, screen_v1: { interactive: i % 2 === 0, seq: 1, session_id: "boot-" + i, age_ms: 0 } });
    }
    // Add mixed states when enough devices exist
    if (deviceCount >= 6) {
      // Borrowed (0)
      assert.equal((await device(keys[0], "borrow", { employee_code: "NV001", expected_revision: 0 })).status, 200);
      // Screen broken (1)
      assert.equal((await admin("condition-review", { device_key: keys[1], condition_state: "SCREEN_BROKEN", review_required: true })).status, 200);
      // Damaged (2)
      assert.equal((await admin("condition-review", { device_key: keys[2], condition_state: "DAMAGED" })).status, 200);
      // Locked via device lock (3)
      db.prepare("INSERT INTO pdam_device_lock(device_key,lock_level,command_id,updated_at) VALUES(?,?,?,?)").run(keys[3], "FULL_DO", "cmd-3", Date.now());
      // Pending reapproval (4)
      db.prepare("INSERT INTO pdam_reapproval(device_key,revision,actor,requested_at,ack_at) VALUES(?,?,?,?,0)").run(keys[4], 99, "op-a", Date.now());
      // Pending repair (5)
      db.prepare("INSERT INTO pdam_owner_maintenance(request_id,device_key,actor,auth_hash,loan_rev,expires_at,status,created_at,updated_at,error_code,target_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("rep-5", keys[5], "op-a", "x", 0, Date.now() + 600_000, "REQUESTED", Date.now(), Date.now(), "", "{}");
      db.prepare("INSERT INTO pdam_repair_intent(request_id,device_key,credential_hash) VALUES(?,?,?)").run("rep-5", keys[5], devHash);
      // Policy exception on device 0
      db.prepare("INSERT INTO pdam_policy(device_key,package_name,cert_hash,allowed) VALUES(?,?,?,?)").run(keys[0], "com.example.app", "", 1);
      // Manual assets (2 unmerged)
      assert.equal((await admin("add-asset", { serial: "MAN-001", model: "MT90", condition_state: "INTACT" })).status, 200);
      assert.equal((await admin("add-asset", { serial: "MAN-002", model: "MT90", condition_state: "DAMAGED" })).status, 200);
    }
    return keys;
  }

  return {
    db,
    state,
    admin,
    seed,
    getSelectCount: () => selectCount,
    resetSelectCount: () => { selectCount = 0; },
    close: () => db.close(),
  };
}

test("Step 3/5 (1): admin/sync fleet summaries are O(1) SQL queries with 20 devices and preserve exact parity", async () => {
  const realNow = Date.now;
  const clock = 1_771_000_000_000;
  Date.now = () => clock;
  const h2 = createRelayHarness(2);
  const h20 = createRelayHarness(20);
  try {
    await h2.seed();
    await h20.seed();

    const first2 = await h2.admin("sync", { state_cursor: 0, policy_rev: -1 });
    const first20 = await h20.admin("sync", { state_cursor: 0, policy_rev: -1 });
    const cur2 = first2.body.state_cursor;
    const cur20 = first20.body.state_cursor;
    const pol2 = first2.body.policy_rev;
    const pol20 = first20.body.policy_rev;

    // Warm steady-state admin/sync (delta empty, policy unchanged): SQL SELECT count must stay constant O(1)
    h2.resetSelectCount();
    const s2 = await h2.admin("sync", { state_cursor: cur2, policy_rev: pol2 }, { "x-pdam-ota-target": JSON.stringify({ status: "verified", version: "0.4.18", version_code: 418, release_tag: "v0.4.18", sha256: "a".repeat(64), fetched_at: clock, stale: false }) });
    const selects2 = h2.getSelectCount();

    h20.resetSelectCount();
    const s20 = await h20.admin("sync", { state_cursor: cur20, policy_rev: pol20 }, { "x-pdam-ota-target": JSON.stringify({ status: "verified", version: "0.4.18", version_code: 418, release_tag: "v0.4.18", sha256: "a".repeat(64), fetched_at: clock, stale: false }) });
    const selects20 = h20.getSelectCount();

    assert.equal(s2.status, 200);
    assert.equal(s20.status, 200);
    console.log(`[ADMIN_SYNC_SQL] selects_n2=${selects2} selects_n20=${selects20}`);
    assert.ok(selects20 <= selects2 + 2, `expected O(1) SQL count: n=2 had ${selects2}, n=20 had ${selects20}`);
    assert.ok(selects20 <= 30, `expected bounded SQL count for n=20, got ${selects20}`);

    // Verify exact parity on 20 enrolled + 2 manual assets + mixed states
    const b = s20.body;
    assert.equal(b.stats.total, 22);
    assert.equal(b.stats.borrowed, 1);
    assert.equal(b.stats.broken, 1);
    assert.equal(b.stats.damaged, 2); // device 2 + MAN-002
    assert.equal(b.stats.locked, 1);
    assert.equal(b.stats.pending_approval, 1);
    assert.equal(b.stats.pending_repair, 1);
    assert.equal(b.stats.available, 15); // 14 enrolled available + MAN-001
    assert.deepEqual(b.kpi_snapshot.values, b.stats);

    assert.equal(b.kpi_v2.total, 19); // 20 - 1 pending_approval
    assert.equal(b.kpi_v2.pending_approval, 1);
    assert.equal(b.kpi_v2.in_use, 1);
    assert.equal(b.kpi_v2.damaged, 1);
    assert.equal(b.kpi_v2.in_repair, 1);
    assert.equal(b.kpi_v2.screen_broken, 1);
    assert.equal(b.kpi_v2.locked, 1);
    assert.equal(b.kpi_v2.available, 16);
    assert.equal(b.kpi_v2.online, 20);
    assert.equal(b.kpi_v2.offline, 0);

    assert.equal(b.connectivity.online, 20);
    assert.equal(b.connectivity.offline, 0);
    assert.equal(b.connectivity.devices.length, 20);
    assert.ok(b.connectivity.devices.every((d) => d.screen_presence && d.screen_presence.supported === true));

    assert.equal(b.policy_exceptions.total_devices, 20);
    assert.equal(b.policy_exceptions.exception_devices, 1);
    assert.equal(b.policy_exceptions.exceptions[0].count, 1);

    assert.equal(b.manual_assets.total, 2);
    assert.equal(b.manual_assets.unmerged, 2);

    assert.equal(b.kpi_v21.total, 22);
    const reviewTruth = Number(h20.db.prepare("SELECT COUNT(*) AS c FROM pdam_asset WHERE review_required=1").get().c);
    assert.equal(b.kpi_v21.review_required, reviewTruth);
    assert.equal(b.kpi_v21.review_required, 1);
  } finally {
    Date.now = realNow;
    h2.close();
    h20.close();
  }
});

test("Step 3/5 (2): batch_summaries.displayed_count migration backfill, triggers, and RECENT_ACK_TOTALS match DISTINCT ground truth", async () => {
  const {
    initializeOperationalV2Schema,
    operationalV2Readiness,
    handleOperationalV2CoreRequest,
  } = await loadCoreModules();
  const db = new DatabaseSync(":memory:");
  const state = createSqliteState(db);
  try {
    // Minimal base tables simulating a pre-displayed_count DO SQLite database
    db.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE app_config (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE users (user_id TEXT PRIMARY KEY, employee_code TEXT, display_name TEXT, role TEXT, status TEXT);
      CREATE TABLE report_batches (
        batch_id TEXT PRIMARY KEY, sku TEXT NOT NULL, product_name TEXT NOT NULL, status TEXT NOT NULL,
        first_report_at TEXT NOT NULL, last_report_at TEXT, resolved_at TEXT, resolved_by_user_id TEXT,
        resolution TEXT, resolution_source TEXT, correction_deadline_at TEXT, version INTEGER NOT NULL DEFAULT 1,
        previous_batch_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE report_tickets (
        ticket_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, picker_user_id TEXT, picker_employee_code TEXT,
        status TEXT NOT NULL, reported_at TEXT NOT NULL, auto_skip_allowed_at TEXT, auto_skip_deadline_at TEXT,
        withdrawn_at TEXT, resolution_source TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE report_events (
        event_id TEXT PRIMARY KEY, batch_id TEXT, ticket_id TEXT, event_type TEXT NOT NULL,
        actor_employee_code TEXT, payload_json TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE batch_summaries (
        batch_id TEXT PRIMARY KEY,
        total_ticket_count INTEGER NOT NULL DEFAULT 0,
        waiting_picker_count INTEGER NOT NULL DEFAULT 0,
        overdue_picker_count INTEGER NOT NULL DEFAULT 0,
        ack_target_count INTEGER NOT NULL DEFAULT 0,
        acknowledged_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE result_acknowledgements (
        result_event_id TEXT NOT NULL, batch_id TEXT NOT NULL, batch_version INTEGER NOT NULL,
        target_user_id TEXT NOT NULL, received_at TEXT, displayed_at TEXT, acknowledged_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (result_event_id, target_user_id)
      );
    `);

    const now = new Date().toISOString();
    db.prepare("INSERT INTO report_batches(batch_id,sku,product_name,status,first_report_at,last_report_at,resolved_at,version,created_at,updated_at) VALUES('b1','SKU1','P1','HAS_STOCK',?,?,?,2,?,?)").run(now, now, now, now, now);
    db.prepare("INSERT INTO report_batches(batch_id,sku,product_name,status,first_report_at,last_report_at,resolved_at,version,created_at,updated_at) VALUES('b2','SKU2','P2','SKIP_ALLOWED',?,?,?,1,?,?)").run(now, now, now, now, now);

    // Pre-migration acks:
    // b1 v2: u1 displayed twice across 2 events (DISTINCT = 1), u2 acknowledged_at only (DISTINCT = 1), u3 neither -> displayed_count = 2
    // b2 v1: u4 untouched -> displayed_count = 0
    const insAck = db.prepare("INSERT INTO result_acknowledgements VALUES(?,?,?,?,?,?,?,?,?)");
    insAck.run("ev1", "b1", 2, "u1", now, now, null, now, now);
    insAck.run("ev2", "b1", 2, "u1", now, now, null, now, now);
    insAck.run("ev1", "b1", 2, "u2", now, null, now, now, now);
    insAck.run("ev1", "b1", 2, "u3", now, null, null, now, now);
    insAck.run("ev3", "b2", 1, "u4", now, null, null, now, now);

    // Readiness must be false before migration
    assert.equal(operationalV2Readiness(state).ready, false);

    // Run 1-time migration + backfill
    initializeOperationalV2Schema(state);
    assert.equal(operationalV2Readiness(state).ready, true);
    assert.equal(db.prepare("SELECT value FROM schema_meta WHERE key='batch_summaries_displayed_count_backfill_v1'").get()?.value, "1");

    const groundTruth = (batchId) =>
      Number(
        db.prepare(`
          SELECT COUNT(DISTINCT a.target_user_id) AS c
            FROM result_acknowledgements a
            JOIN report_batches b ON b.batch_id = a.batch_id AND b.version = a.batch_version
           WHERE a.batch_id = ? AND (a.displayed_at IS NOT NULL OR a.acknowledged_at IS NOT NULL)
        `).get(batchId).c,
      );
    const summaryVal = (batchId) =>
      Number(db.prepare("SELECT displayed_count FROM batch_summaries WHERE batch_id = ?").get(batchId).displayed_count);

    assert.equal(summaryVal("b1"), 2);
    assert.equal(summaryVal("b1"), groundTruth("b1"));
    assert.equal(summaryVal("b2"), 0);
    assert.equal(summaryVal("b2"), groundTruth("b2"));

    // Update b2 u4 displayed_at -> trigger syncs displayed_count to 1
    db.prepare("UPDATE result_acknowledgements SET displayed_at=? WHERE result_event_id='ev3' AND target_user_id='u4'").run(now);
    assert.equal(summaryVal("b2"), groundTruth("b2"));
    assert.equal(summaryVal("b2"), 1);

    // Updating u4 acknowledged_at after displayed_at must NOT double-count
    db.prepare("UPDATE result_acknowledgements SET acknowledged_at=? WHERE result_event_id='ev3' AND target_user_id='u4'").run(now);
    assert.equal(summaryVal("b2"), 1);

    // Insert b1 u3 with displayed_at on another event -> triggers exact DISTINCT = 3
    insAck.run("ev4", "b1", 2, "u3", now, now, null, now, now);
    assert.equal(summaryVal("b1"), groundTruth("b1"));
    assert.equal(summaryVal("b1"), 3);

    // Insert b1 u1 duplicate event with displayed_at -> must stay 3!
    insAck.run("ev5", "b1", 2, "u1", now, now, null, now, now);
    assert.equal(summaryVal("b1"), 3);

    // Verify /operational/reporter/recent totals.displayed_count === 4 (3 + 1)
    const res = await handleOperationalV2CoreRequest(
      state,
      new Request("https://inventory-core.internal/operational/reporter/recent?limit=10&offset=0&include_totals=1"),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.totals.displayed_count, 4);
    assert.equal(body.items.find((x) => x.batch_id === "b1").displayed_count, 3);
    assert.equal(body.items.find((x) => x.batch_id === "b2").displayed_count, 1);

    // Bumping report_batches.version recomputes displayed_count via trg_d165_summary_batch_version
    db.prepare("UPDATE report_batches SET version = 3 WHERE batch_id = 'b1'").run();
    assert.equal(summaryVal("b1"), 0);
    assert.equal(summaryVal("b1"), groundTruth("b1"));
  } finally {
    db.close();
  }
});

test("Step 3/5 (3): searchSkus keeps 3-digit suffix, exact SKU, product name, pagination parity and skips redundant COUNT(*)", async () => {
  const { handleBusinessRequest } = await loadCoreModules();
  const db = new DatabaseSync(":memory:");
  let skuSelects = 0;
  let countSelects = 0;
  const state = createSqliteState(db, (sql) => {
    if (/SELECT\s+sku_master\.sku/i.test(sql)) skuSelects++;
    if (/SELECT\s+COUNT\(\*\)\s+AS\s+total\s+FROM\s+sku_master/i.test(sql)) countSelects++;
  });
  try {
    db.exec(`
      CREATE TABLE sku_master (
        sku TEXT PRIMARY KEY, product_name TEXT NOT NULL, source_hash TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE d167_sku_meta (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, last_full_day TEXT, published_at TEXT, membership_changed_at TEXT);
      CREATE TABLE d167_sku_active (
        sku TEXT PRIMARY KEY, active INTEGER NOT NULL, area TEXT NOT NULL DEFAULT 'UNKNOWN',
        area_verified INTEGER NOT NULL DEFAULT 0, last_wms_name TEXT, last_wms_area TEXT,
        last_wms_observed_at TEXT, last_web_name_at TEXT, last_web_area_at TEXT
      );
      CREATE INDEX idx_d167_sku_active_on ON d167_sku_active(active, sku);
    `);
    const now = new Date().toISOString();
    db.prepare("INSERT INTO d167_sku_meta(id, revision, last_full_day) VALUES(1, 1, '2026-12-31')").run();
    const insSku = db.prepare("INSERT INTO sku_master VALUES(?,?,?,?,?)");
    const insAct = db.prepare("INSERT INTO d167_sku_active(sku,active,area) VALUES(?,?,?)");
    const fixture = [
      ["893001123", "Sua tuoi Vinamilk", 1, "COOLER"],
      ["893002123", "Banh mi Kinh Do", 1, "DRY"],
      ["893003123", "Hang ngung ban 123", 0, "DEAD"],
      ["893004456", "Ca phe Trung Nguyen", 1, "BEV"],
      ["893005789", "Nuoc suoi Aquafina", 1, "BEV"],
      ["893006999", "Tra xanh Khong Do", 1, "BEV"],
    ];
    for (const [sku, name, active, area] of fixture) {
      insSku.run(sku, name, "hash", now, now);
      insAct.run(sku, active, area);
    }

    const search = async (params) => {
      skuSelects = 0;
      countSelects = 0;
      const res = await handleBusinessRequest(
        state,
        new Request("https://inventory-core.internal/business/skus/search?" + params),
      );
      assert.equal(res.status, 200);
      return { body: await res.json(), skuSelects, countSelects };
    };

    // 1. 3-digit suffix search (%123): finds 2 active SKUs, excludes active=0, skips COUNT(*)!
    const suf = await search("query=123&limit=10&offset=0");
    assert.deepEqual(suf.body.items.map((r) => r.sku), ["893001123", "893002123"]);
    assert.equal(suf.body.items[0].area, "COOLER");
    assert.equal(suf.body.total, 2);
    assert.equal(suf.skuSelects, 1);
    assert.equal(suf.countSelects, 0, "suffix search fitting in 1 page must skip COUNT(*)");

    // 2. Exact SKU search
    const exact = await search("query=893004456&limit=10&offset=0");
    assert.deepEqual(exact.body.items.map((r) => r.sku), ["893004456"]);
    assert.equal(exact.body.items[0].area, "BEV");
    assert.equal(exact.body.total, 1);
    assert.equal(exact.countSelects, 0);

    // 3. Product name search
    const byName = await search("query=Ca+phe&limit=10&offset=0");
    assert.deepEqual(byName.body.items.map((r) => r.sku), ["893004456"]);
    assert.equal(byName.body.total, 1);
    assert.equal(byName.countSelects, 0);

    // 4. Pagination with more items than limit -> runs COUNT(*) for exact total (5 active)
    const p1 = await search("limit=2&offset=0");
    assert.equal(p1.body.items.length, 2);
    assert.equal(p1.body.total, 5);
    assert.equal(p1.countSelects, 1);

    // 5. Last partial page -> computes exact total = offset + rows.length without COUNT(*)
    const pLast = await search("limit=2&offset=4");
    assert.deepEqual(pLast.body.items.map((r) => r.sku), ["893006999"]);
    assert.equal(pLast.body.total, 5);
    assert.equal(pLast.countSelects, 0, "partial final page must skip COUNT(*)");

    // 6. When last_full_day IS NULL, inactive SKUs are still returned (LEFT JOIN parity)
    db.prepare("UPDATE d167_sku_meta SET last_full_day = NULL WHERE id = 1").run();
    const fallback = await search("query=123&limit=10&offset=0");
    assert.deepEqual(fallback.body.items.map((r) => r.sku), ["893001123", "893002123", "893003123"]);
    assert.equal(fallback.body.total, 3);
    assert.equal(fallback.countSelects, 0);
  } finally {
    db.close();
  }
});
