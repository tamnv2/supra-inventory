import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { handlePdaManagerRelay } from "../src/pda-manager-relay.ts";

let usageModulesPromise;
async function loadUsageModules() {
  if (!usageModulesPromise) {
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
    });
    usageModulesPromise = (async () => {
      const [d173, d166, d167] = await Promise.all([
        import("../src/d173-persistent-usage.ts"),
        import("../src/d166-sql-usage.ts"),
        import("../src/d167-route-usage.ts"),
      ]);
      return { ...d173, ...d166, ...d167 };
    })();
  }
  return usageModulesPromise;
}

async function createUsageState() {
  const { initializeD173MetricsTable } = await loadUsageModules();
  const db = new DatabaseSync(":memory:");
  let upsertCount = 0;
  let txCount = 0;
  let failUpsert = false;
  const state = {
    storage: {
      sql: {
        exec(sql, ...args) {
          if (/INSERT INTO d173_usage_counters/i.test(sql)) {
            if (failUpsert) throw new Error("simulated sqlite write failure");
            upsertCount++;
          }
          const stmt = db.prepare(sql);
          if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
            return { toArray: () => stmt.all(...args) };
          }
          stmt.run(...args);
          return { toArray: () => [] };
        },
      },
      transactionSync(fn) {
        txCount++;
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
  };
  initializeD173MetricsTable(state);
  return {
    db,
    state,
    getUpsertCount: () => upsertCount,
    getTxCount: () => txCount,
    resetCounters: () => {
      upsertCount = 0;
      txCount = 0;
    },
    setFailUpsert: (v) => {
      failUpsert = v;
    },
    close: () => db.close(),
  };
}

function createRelayHarness() {
  const db = new DatabaseSync(":memory:");
  let lastSyncWrites = 0;
  let screenStateWrites = 0;
  const state = {
    storage: {
      sql: {
        exec(sql, ...args) {
          if (/^\s*UPDATE pdam_device SET last_sync_at=/i.test(sql)) {
            lastSyncWrites++;
          }
          if (/^\s*INSERT INTO pdam_screen_state\b/i.test(sql)) {
            screenStateWrites++;
          }
          const stmt = db.prepare(sql);
          if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
            return { toArray: () => stmt.all(...args) };
          }
          stmt.run(...args);
          return { toArray: () => [] };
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
  db.exec(
    "CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT); CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT);",
  );
  db.prepare(
    "INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id) VALUES('OP01','Op','SUPRA','ACTIVE','ADMIN','op-a')",
  ).run();

  const devToken = "c".repeat(64);
  const devHash = createHash("sha256").update(devToken).digest("hex");
  const clientId = "11111111-1111-4111-8111-111111111111";

  async function callInternal(path, body = {}, headers = {}) {
    const res = await handlePdaManagerRelay(
      state,
      new Request("https://inventory-core.internal/pda-manager/v1/" + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: await res.json() };
  }

  let authHash = "";
  async function initAdmin() {
    const tokRes = await callInternal("auth/create", { remember: false }, { "x-pdam-actor": "op-a" });
    authHash = createHash("sha256").update(tokRes.body.token).digest("hex");
    await admin("register", { history_cursor: 0 });
  }
  const admin = (op, body = {}) =>
    callInternal("admin/" + op, { client_id: clientId, ...body }, { "x-pdam-actor": "op-a", "x-pdam-auth-hash": authHash });
  const device = (key, op, body = {}) =>
    callInternal("device/" + op, body, { "x-pdam-device": key, "x-pdam-token": devToken });

  async function enroll(key, serial) {
    db.prepare("INSERT INTO app_config VALUES(?,?)").run(
      "pda_registry:" + key,
      JSON.stringify({ serial_normalized: serial, model: "MT90" }),
    );
    const res = await admin("enroll", { device_key: key, credential_hash: devHash });
    assert.equal(res.status, 200);
  }

  return {
    db,
    state,
    initAdmin,
    admin,
    device,
    enroll,
    getLastSyncWrites: () => lastSyncWrites,
    getScreenStateWrites: () => screenStateWrites,
    resetWriteCounts: () => {
      lastSyncWrites = 0;
      screenStateWrites = 0;
    },
    close: () => db.close(),
  };
}

test("P0-1: 50 counter increments buffer in memory and flush in one batched UPSERT on snapshot read", async () => {
  const { recordD173PersistedMetric, snapshotD173PersistentMetrics } = await loadUsageModules();
  const realNow = Date.now;
  let clock = Date.parse("2026-12-31T10:00:00.000Z");
  Date.now = () => clock;
  const h = await createUsageState();
  try {
    assert.equal(recordD173PersistedMetric(h.state, "ROUTE", "bad-id!", "GET", 0, 0, 1, 0), false);
    assert.equal(recordD173PersistedMetric(h.state, "ROUTE", "REPORTER_QUEUE", "TRACE", 0, 0, 1, 0), false);

    for (let i = 1; i <= 50; i++) {
      const ok = recordD173PersistedMetric(h.state, "SQL", "REPORTER_QUEUE_PAGE", "", i, i % 3, i * 2, i === 50 ? 1 : 0);
      assert.equal(ok, true);
    }
    assert.equal(h.getUpsertCount(), 0, "50 increments below threshold must not upsert yet");

    // Snapshot forces synchronous batched flush inside transactionSync.
    const snap = snapshotD173PersistentMetrics(h.state, "SQL");
    assert.equal(snap.durable, true);
    assert.equal(h.getUpsertCount(), 1, "expected 1 batched SQL UPSERT for 50 increments of same key");
    assert.equal(h.getTxCount(), 1, "expected flush wrapped in transactionSync");
    assert.equal(snap.rows.length, 1);
    const row = snap.rows[0];
    assert.equal(row.executions, 50);
    assert.equal(row.rows_read, (50 * 51) / 2);
    assert.equal(row.max_rows_read, 50);
    assert.equal(row.rows_written, 51);
    assert.equal(row.max_rows_written, 2);
    assert.equal(row.latency_ms, 50 * 51);
    assert.equal(row.max_latency_ms, 100);
    assert.equal(row.unavailable_cursor_samples, 1);
    assert.equal(snap.telemetry_row_writes_estimate, 50);

    // Calling snapshot again with no new events executes 0 writes.
    h.resetCounters();
    const snap2 = snapshotD173PersistentMetrics(h.state, "SQL");
    assert.equal(h.getUpsertCount(), 0);
    assert.equal(snap2.rows[0].executions, 50);
  } finally {
    Date.now = realNow;
    h.close();
  }
});

test("P0-1: flushes on 64-increment threshold, 30s interval, and handles D166/D167 snapshots and write errors safely", async () => {
  const {
    flushD173PendingMetrics,
    recordD173PersistedMetric,
    snapshotD173PersistentMetrics,
    recordD166SqlUsage,
    d166SqlUsageSnapshot,
    recordD167DoRequest,
    snapshotD167DoRequests,
  } = await loadUsageModules();
  const realNow = Date.now;
  let clock = Date.parse("2026-12-31T10:15:00.000Z");
  Date.now = () => clock;
  const h = await createUsageState();
  const hOther = await createUsageState();
  try {
    // 1. Threshold flush at 64 increments
    for (let i = 0; i < 63; i++) {
      recordD167DoRequest(h.state, "GET", "/operational/reporter/queue", 5);
    }
    assert.equal(h.getUpsertCount(), 0);
    recordD167DoRequest(h.state, "GET", "/operational/reporter/queue", 12);
    assert.equal(h.getUpsertCount(), 1, "64th increment must trigger automatic flush");
    assert.equal(hOther.getUpsertCount(), 0, "buffer must be isolated per DO state");

    const routeSnap = snapshotD167DoRequests(h.state);
    assert.equal(routeSnap.durable, true);
    assert.equal(routeSnap.rows.length, 1);
    assert.equal(routeSnap.rows[0].requests, 64);
    assert.equal(routeSnap.rows[0].latency_ms, 63 * 5 + 12);
    assert.equal(routeSnap.rows[0].max_latency_ms, 12);

    // 2. Time-based flush after >= 30_000ms
    h.resetCounters();
    recordD166SqlUsage(h.state, "BATCH_SNAPSHOT", { rowsRead: 10, rowsWritten: 0 }, clock - 7);
    assert.equal(h.getUpsertCount(), 0);
    clock += 29_999;
    recordD166SqlUsage(h.state, "BATCH_SNAPSHOT", { rowsRead: 20, rowsWritten: 2 }, clock - 9);
    assert.equal(h.getUpsertCount(), 0, "29.999s must not trigger time flush");
    clock += 1;
    recordD166SqlUsage(h.state, "BATCH_SNAPSHOT", { rowsRead: 30, rowsWritten: 1 }, clock - 15);
    assert.equal(h.getUpsertCount(), 1, "30.000s must trigger time flush");

    const sqlSnap = d166SqlUsageSnapshot(h.state);
    assert.equal(sqlSnap.durable, true);
    assert.equal(sqlSnap.rows[0].executions, 3);
    assert.equal(sqlSnap.rows[0].rows_read, 60);
    assert.equal(sqlSnap.rows[0].rows_written, 3);
    assert.equal(sqlSnap.rows[0].max_rows_read, 30);
    assert.equal(sqlSnap.rows[0].max_latency_ms, 15);

    // 3. Flush error must not throw and must bump persistence_failures_current_isolate
    h.setFailUpsert(true);
    recordD173PersistedMetric(h.state, "ROUTE", "HEALTH_PROBE", "GET", 0, 0, 1, 0);
    assert.equal(flushD173PendingMetrics(h.state), false);
    h.setFailUpsert(false);
    const afterErr = snapshotD173PersistentMetrics(h.state, "ROUTE");
    assert.equal(afterErr.persistence_failures_current_isolate, 1);
  } finally {
    Date.now = realNow;
    h.close();
    hOther.close();
  }
});

test("P0-4: touchLastSync throttles SQLite writes to 120s while preserving exact effective timestamp and staleness checks", async () => {
  const realNow = Date.now;
  let clock = 1_765_000_000_000;
  Date.now = () => clock;
  const h = createRelayHarness();
  try {
    await h.initAdmin();
    const key = "a".repeat(64);
    await h.enroll(key, "PDA-P04-SYNC");
    h.resetWriteCounts();

    // First sync writes last_sync_at once.
    const t0 = clock;
    assert.equal((await h.device(key, "sync", { policy_rev: -1 })).status, 200);
    assert.equal(h.getLastSyncWrites(), 1);

    // Multiple syncs within 60s perform 0 additional SQLite writes.
    let latest = t0;
    for (const delta of [15_000, 15_000, 30_000]) {
      clock += delta;
      latest = clock;
      assert.equal((await h.device(key, "sync", { policy_rev: -1 })).status, 200);
    }
    assert.equal(h.getLastSyncWrites(), 1, "repeated syncs within 120s must not rewrite last_sync_at");
    assert.equal(
      Number(h.db.prepare("SELECT last_sync_at FROM pdam_device WHERE device_key=?").get(key).last_sync_at),
      t0,
      "SQLite column keeps persisted baseline until 120s",
    );

    // Effective last_sync_at reported to admin is exact latest (t0 + 60s).
    let fleet = await h.admin("sync", { state_cursor: 0, policy_rev: -1 });
    let dev = fleet.body.connectivity.devices.find((d) => d.device_key === key);
    assert.equal(dev.last_sync_at, latest);
    assert.equal(dev.online, true);

    // At t0 + 350s (past t0+300s, still within latest+300s=t0+360s) -> still ONLINE!
    clock = latest + 299_000;
    fleet = await h.admin("sync", { state_cursor: 0, policy_rev: -1 });
    dev = fleet.body.connectivity.devices.find((d) => d.device_key === key);
    assert.equal(dev.online, true, "effective last_sync_at must prevent premature offline");

    // At latest + 301s -> OFFLINE!
    clock = latest + 301_000;
    fleet = await h.admin("sync", { state_cursor: 0, policy_rev: -1 });
    dev = fleet.body.connectivity.devices.find((d) => d.device_key === key);
    assert.equal(dev.online, false);

    // After >= 120s from persisted baseline, sync writes to SQLite again.
    clock = t0 + 120_000;
    assert.equal((await h.device(key, "sync", { policy_rev: -1 })).status, 200);
    assert.equal(h.getLastSyncWrites(), 2, "sync at >= 120s must persist new last_sync_at");
    assert.equal(
      Number(h.db.prepare("SELECT last_sync_at FROM pdam_device WHERE device_key=?").get(key).last_sync_at),
      clock,
    );

    // External DB update to stale timestamp must not be masked by RAM cache.
    const t2 = clock;
    clock = t2 + 10_000;
    assert.equal((await h.device(key, "sync", { policy_rev: -1 })).status, 200);
    assert.equal(h.getLastSyncWrites(), 2);
    h.db.prepare("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?").run(clock - 301_000, key);
    fleet = await h.admin("sync", { state_cursor: 0, policy_rev: -1 });
    dev = fleet.body.connectivity.devices.find((d) => d.device_key === key);
    assert.equal(dev.online, false, "external stale DB timestamp must override RAM cache");
  } finally {
    Date.now = realNow;
    h.close();
  }
});

test("P0-4: applyScreenSignal on HTTP sync skips duplicate writes within 120s and writes immediately on ON<->OFF transitions", async () => {
  const realNow = Date.now;
  let clock = 1_765_100_000_000;
  Date.now = () => clock;
  const h = createRelayHarness();
  try {
    await h.initAdmin();
    const key = "b".repeat(64);
    await h.enroll(key, "PDA-P04-SCR");
    h.resetWriteCounts();

    // 1. First ON -> writes immediately (1)
    assert.equal(
      (await h.device(key, "sync", { policy_rev: -1, screen_v1: { interactive: true, seq: 1, session_id: "boot-1", age_ms: 0 } })).status,
      200,
    );
    assert.equal(h.getScreenStateWrites(), 1);

    // 2. Repeated ON at +30s, +60s, +90s over HTTP -> 0 extra writes
    for (let i = 1; i <= 3; i++) {
      clock += 30_000;
      assert.equal(
        (await h.device(key, "sync", { policy_rev: -1, screen_v1: { interactive: true, seq: 1, session_id: "boot-1", age_ms: i * 30_000 } })).status,
        200,
      );
    }
    assert.equal(h.getScreenStateWrites(), 1, "unchanged HTTP screen ON within 120s must not write DB");

    // 3. Transition ON -> OFF within < 120s -> writes immediately (2)
    clock += 10_000;
    assert.equal(
      (await h.device(key, "sync", { policy_rev: -1, screen_v1: { interactive: false, seq: 2, session_id: "boot-1", age_ms: 0 } })).status,
      200,
    );
    assert.equal(h.getScreenStateWrites(), 2, "ON->OFF transition must persist immediately");

    // 4. Repeated OFF within < 120s -> 0 extra writes
    clock += 20_000;
    assert.equal(
      (await h.device(key, "sync", { policy_rev: -1, screen_v1: { interactive: false, seq: 3, session_id: "boot-1", age_ms: 20_000 } })).status,
      200,
    );
    assert.equal(h.getScreenStateWrites(), 2, "unchanged HTTP screen OFF within 120s must not write DB");

    // 5. Transition OFF -> ON within < 120s -> writes immediately (3)
    clock += 10_000;
    assert.equal(
      (await h.device(key, "sync", { policy_rev: -1, screen_v1: { interactive: true, seq: 4, session_id: "boot-1", age_ms: 0 } })).status,
      200,
    );
    assert.equal(h.getScreenStateWrites(), 3, "OFF->ON transition must persist immediately");

    // 6. Steady-state ON reaching >= 120s refresh -> writes (4)
    clock += 120_000;
    assert.equal(
      (await h.device(key, "sync", { policy_rev: -1, screen_v1: { interactive: true, seq: 4, session_id: "boot-1", age_ms: 120_000 } })).status,
      200,
    );
    assert.equal(h.getScreenStateWrites(), 4, "screen refresh at >= 120s must persist");
  } finally {
    Date.now = realNow;
    h.close();
  }
});
