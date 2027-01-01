import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("./") && !specifier.endsWith(".ts") && !specifier.endsWith(".mjs") && !specifier.endsWith(".js")) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { initializeRuntimeLogSchema, handleRuntimeLogCoreRequest } = await import("../src/runtime-logs-core.ts");

function stateFor(db) {
  const sql = {
    exec(sqlText, ...args) {
      const statement = db.prepare(sqlText);
      if (/^\s*(SELECT|PRAGMA)/i.test(sqlText) || /\bRETURNING\b/i.test(sqlText)) {
        return { toArray: () => statement.all(...args) };
      }
      const info = statement.run(...args);
      return { toArray: () => [], changes: Number(info?.changes || 0) };
    },
  };
  return {
    storage: {
      sql,
      transactionSync(callback) {
        db.exec("BEGIN IMMEDIATE");
        try { callback(); db.exec("COMMIT"); }
        catch (error) { db.exec("ROLLBACK"); throw error; }
      },
    },
  };
}

function upsertRequest(source, filename) {
  const now = "2027-01-01T05:00:00.000Z";
  const content = JSON.stringify({
    format: "supra-inventory-runtime-log-v2",
    source,
    received_at: now,
    actor: { user_id: "user-1" },
    device: { device_id: "dev-1" },
    payload: { marker: source },
  });
  return new Request("https://inventory-core.internal/runtime-logs/upsert", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename, source, severity: "INFO", generated_at: now, received_at: now, content }),
  });
}

function metadataUpsertRequest(source, filename, envelope) {
  const now = "2027-01-01T05:00:00.000Z";
  const content = JSON.stringify({
    format: "supra-inventory-runtime-log-v2",
    source,
    received_at: now,
    actor: { user_id: "user-1" },
    ...envelope,
  });
  return new Request("https://inventory-core.internal/runtime-logs/upsert", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename, source, severity: "INFO", generated_at: now, received_at: now, content }),
  });
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

test("runtime log buffer accepts all four active sources on a fresh database", async () => {
  const db = new DatabaseSync(":memory:");
  const state = stateFor(db);
  initializeRuntimeLogSchema(state);
  for (const [source, filename] of [
    ["WEB", "manual_web_dev-1_20270101_120000_aaaaaaaaaaaa.json"],
    ["ANDROID", "manual_android_dev-1_20270101_120000_bbbbbbbbbbbb.json"],
    ["AGENT", "manual_agent_dev-1_20270101_120000_cccccccccccc.json"],
    ["MANAGER", "manual_manager_dev-1_20270101_120000_dddddddddddd.json"],
  ]) {
    const response = await handleRuntimeLogCoreRequest(state, upsertRequest(source, filename));
    assert.equal(response.status, 200, `${source} upload must be buffered`);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM runtime_log_buffer").get().count, 4);
});

test("legacy WEB/ANDROID source CHECK is rebuilt without losing rows or indexes", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE runtime_log_buffer (
      log_id TEXT PRIMARY KEY,
      filename TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK (source IN ('WEB','ANDROID')),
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
    CREATE INDEX idx_runtime_log_buffer_source_received
      ON runtime_log_buffer(source, received_at DESC, log_id DESC);
    CREATE INDEX idx_runtime_log_buffer_drive_pending
      ON runtime_log_buffer(drive_synced_at, received_at);
  `);
  const oldContent = JSON.stringify({ source: "WEB", actor: { user_id: "user-1" } });
  db.prepare("INSERT INTO runtime_log_buffer(log_id,filename,source,severity,generated_at,received_at,size_bytes,content_text) VALUES(?,?,?,?,?,?,?,?)")
    .run("local_00000000000000000000000000000001", "manual_web_dev-1_20270101_110000_aaaaaaaaaaaa.json", "WEB", "INFO", "2027-01-01T04:00:00.000Z", "2027-01-01T04:00:01.000Z", 42, oldContent);
  const state = stateFor(db);
  // This used to throw SQLITE_CONSTRAINT_CHECK for AGENT/MANAGER because the
  // original table only allowed WEB/ANDROID.
  initializeRuntimeLogSchema(state);
  initializeRuntimeLogSchema(state);
  const preserved = db.prepare("SELECT log_id, source, size_bytes, content_text FROM runtime_log_buffer").all();
  assert.equal(preserved.length, 1);
  assert.equal(preserved[0].source, "WEB");
  assert.equal(Number(preserved[0].size_bytes), 42);
  assert.equal(preserved[0].content_text, oldContent);
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='runtime_log_buffer' AND name LIKE 'idx_%' ORDER BY name").all().map((row) => row.name);
  assert.deepEqual(indexes, ["idx_runtime_log_buffer_bundle_id", "idx_runtime_log_buffer_drive_pending", "idx_runtime_log_buffer_source_received"]);
  for (const [source, filename] of [
    ["AGENT", "manual_agent_dev-1_20270101_120000_eeeeeeeeeeee.json"],
    ["MANAGER", "manual_manager_dev-1_20270101_120000_ffffffffffff.json"],
  ]) {
    const response = await handleRuntimeLogCoreRequest(state, upsertRequest(source, filename));
    assert.equal(response.status, 200, `${source} must be accepted after the rebuild`);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM runtime_log_buffer").get().count, 3);
});

test("metadata is indexed from explicit sender facts, filtered by ROOT R2, and old rows stay UNKNOWN", async () => {
  const db = new DatabaseSync(":memory:");
  const state = stateFor(db);
  initializeRuntimeLogSchema(state);
  const rows = [
    ["WEB", "manual_web_dev-1_20270101_120000_111111111111.json", { device: { device_id: "dev-1" }, payload: { web_version: "3.4.5", shift: "ca_1" } }],
    ["ANDROID", "manual_android_dev-2_20270101_120000_222222222222.json", { device: { device_id: "dev-2", version_name: "0.2.0-beta.129", version_code: 129 }, payload: { marker: "android" } }],
    ["AGENT", "manual_agent_dev-1_20270101_120000_333333333333.json", { agent: { app_version: "195" }, payload: { text: "agent" } }],
    ["MANAGER", "manual_manager_dev-1_20270101_120000_444444444444.json", { app_version: "1.0.29", shift_code: "CA_2", payload: { events: [] } }],
  ];
  for (const [source, filename, envelope] of rows) {
    const response = await handleRuntimeLogCoreRequest(state, metadataUpsertRequest(source, filename, envelope));
    assert.equal(response.status, 200, `${source} metadata upload`);
  }
  const stored = db.prepare("SELECT filename, device_alias, app_version, shift_code, content_text FROM runtime_log_buffer ORDER BY filename").all();
  const byFilename = new Map(stored.map((row) => [row.filename, row]));
  const web = byFilename.get(rows[0][1]);
  assert.equal(web.device_alias, sha256("WEB|dev-1"));
  assert.ok(!String(web.device_alias).includes("dev-1"), "raw device id must not be indexed");
  assert.equal(web.app_version, "3.4.5");
  assert.equal(web.shift_code, "CA_1");
  const android = byFilename.get(rows[1][1]);
  assert.equal(android.device_alias, sha256("ANDROID|dev-2"));
  assert.equal(android.app_version, "0.2.0-beta.129");
  assert.equal(android.shift_code, "UNKNOWN");
  const agent = byFilename.get(rows[2][1]);
  assert.equal(agent.device_alias, "UNKNOWN");
  assert.equal(agent.app_version, "195");
  const manager = byFilename.get(rows[3][1]);
  assert.equal(manager.device_alias, "UNKNOWN");
  assert.equal(manager.app_version, "1.0.29");
  assert.equal(manager.shift_code, "CA_2");

  db.prepare("UPDATE runtime_log_buffer SET r2_state='ARCHIVE_SYNCED', r2_object_key='v2/test/'||log_id||'.json.gz', r2_sha256=? WHERE source IN ('WEB','ANDROID','AGENT','MANAGER')").run("a".repeat(64));
  const list = await handleRuntimeLogCoreRequest(state, new Request(
    `https://inventory-core.internal/runtime-logs/root-r2/records?from=2027-01-01T00:00:00.000Z&to=2027-01-02T00:00:00.000Z&device_alias=${web.device_alias.toUpperCase()}&app_version=3.4.5&shift_code=ca_1`,
  ));
  assert.equal(list.status, 200);
  const page = await list.json();
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].name, rows[0][1]);
  assert.equal(page.records[0].device_alias, web.device_alias);
  assert.equal(page.records[0].app_version, "3.4.5");
  assert.equal(page.records[0].shift_code, "CA_1");
  const unknown = await handleRuntimeLogCoreRequest(state, new Request(
    "https://inventory-core.internal/runtime-logs/root-r2/records?from=2027-01-01T00:00:00.000Z&to=2027-01-02T00:00:00.000Z&device_alias=UNKNOWN",
  ));
  assert.equal((await unknown.json()).records.length, 2);

  const oldDb = new DatabaseSync(":memory:");
  oldDb.exec(`
    CREATE TABLE runtime_log_buffer (
      log_id TEXT PRIMARY KEY, filename TEXT NOT NULL UNIQUE, source TEXT NOT NULL CHECK (source IN ('WEB','ANDROID')),
      severity TEXT NOT NULL CHECK (severity IN ('INFO','ERROR')), generated_at TEXT NOT NULL, received_at TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, content_text TEXT NOT NULL, drive_file_id TEXT, drive_synced_at TEXT,
      last_drive_error TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  oldDb.prepare("INSERT INTO runtime_log_buffer(log_id,filename,source,severity,generated_at,received_at,size_bytes,content_text) VALUES(?,?,?,?,?,?,?,?)")
    .run("local_00000000000000000000000000000009", "manual_web_old_device_20270101_010000_999999999999.json", "WEB", "INFO", "2027-01-01T00:00:00.000Z", "2027-01-01T00:00:01.000Z", 2, "{}");
  initializeRuntimeLogSchema(stateFor(oldDb));
  const oldRow = oldDb.prepare("SELECT device_alias, app_version, shift_code, content_text FROM runtime_log_buffer").get();
  assert.deepEqual({ ...oldRow }, { device_alias: "UNKNOWN", app_version: "UNKNOWN", shift_code: "UNKNOWN", content_text: "{}" });
});
