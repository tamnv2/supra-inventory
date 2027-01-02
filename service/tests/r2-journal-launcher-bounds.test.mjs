import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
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

const NOW = "2027-01-01T05:00:00.000Z";

function upsertPayload(filename, source, at = NOW) {
  return { filename, source, severity: "INFO", generated_at: at, received_at: at,
    content: JSON.stringify({ format: "supra-inventory-runtime-log-v2", source, received_at: at, payload: { marker: filename } }) };
}

function core(state, path, init) {
  return handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal" + path, init));
}

async function seeded() {
  const db = new DatabaseSync(":memory:");
  const state = stateFor(db);
  initializeRuntimeLogSchema(state);
  db.exec("CREATE TABLE IF NOT EXISTS audit_log (audit_id TEXT PRIMARY KEY, actor_user_id TEXT, actor_employee_code TEXT, actor_role TEXT, actor_display_name TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  for (const [filename, source] of [
    ["manual_web_dev-1_20270101_120000_aaaaaaaaaaaa.json", "WEB"],
    ["manual_android_dev-1_20270101_120000_bbbbbbbbbbbb.json", "ANDROID"],
    ["manual_android_launcher-dev-1_20270101_120000_cccccccccccc.json", "ANDROID"],
    ["manual_agent_dev-1_20270101_120000_dddddddddddd.json", "AGENT"],
    ["manual_manager_dev-1_20270101_120000_eeeeeeeeeeee.json", "MANAGER"],
  ]) {
    const response = await core(state, "/runtime-logs/upsert", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(upsertPayload(filename, source)) });
    assert.equal(response.status, 200, filename);
  }
  db.prepare("UPDATE runtime_log_buffer SET r2_state='ARCHIVE_SYNCED', r2_object_key='v2/LAUNCHER/'||log_id||'.json.gz', r2_sha256=? WHERE source IN ('WEB','ANDROID','AGENT','MANAGER')").run("a".repeat(64));
  return { db, state };
}

async function page(state, query) {
  const response = await core(state, "/runtime-logs/root-r2/records?" + query);
  assert.equal(response.status, 200, query);
  return response.json();
}

test("Launcher tab reads launcher rows only; Android tab excludes them; other tabs keep their own source", async () => {
  const { state } = await seeded();
  const window = "from=2027-01-01T00:00:00.000Z&to=2027-01-02T00:00:00.000Z";
  const launcher = await page(state, `${window}&source=LAUNCHER`);
  assert.equal(launcher.records.length, 1);
  assert.equal(launcher.records[0].source, "LAUNCHER");
  assert.match(launcher.records[0].name, /android_launcher/);
  const android = await page(state, `${window}&source=ANDROID`);
  assert.equal(android.records.length, 1);
  assert.equal(android.records[0].source, "ANDROID");
  assert.doesNotMatch(android.records[0].name, /android_launcher/);
  for (const [source, wanted] of [["WEB", 1], ["AGENT", 1], ["MANAGER", 1]]) {
    const listed = await page(state, `${window}&source=${source}`);
    assert.equal(listed.records.length, wanted, source);
    assert.equal(listed.records[0].source, source);
  }
  const all = await page(state, window);
  assert.equal(all.records.length, 5);
  assert.deepEqual(all.records.map((record) => record.source).sort(), ["AGENT", "ANDROID", "LAUNCHER", "MANAGER", "WEB"]);
});

test("bounds resolve the real first/last record from the index for the selected source and filters", async () => {
  const { state } = await seeded();
  const launcher = await core(state, "/runtime-logs/root-r2/bounds?source=LAUNCHER");
  assert.equal(launcher.status, 200);
  const launcherBody = await launcher.json();
  assert.equal(launcherBody.earliest, NOW);
  assert.equal(launcherBody.latest, NOW);
  assert.equal(launcherBody.anomalous_time_count, 0);
  assert.ok(Number.isFinite(Date.parse(launcherBody.snapshot_at)));
  const android = await core(state, "/runtime-logs/root-r2/bounds?source=ANDROID");
  const androidBody = await android.json();
  assert.equal(androidBody.earliest, NOW);
  assert.equal(androidBody.latest, NOW);
  assert.equal(androidBody.anomalous_time_count, 0);
  const empty = await core(state, "/runtime-logs/root-r2/bounds?source=MANAGER&app_version=9.9.9");
  const emptyBody = await empty.json();
  assert.equal(emptyBody.earliest, null);
  assert.equal(emptyBody.latest, null);
  assert.equal(emptyBody.anomalous_time_count, 0);
  const invalid = await core(state, "/runtime-logs/root-r2/bounds?source=NOPE");
  assert.equal(invalid.status, 400);
});

test("an AI grant scoped to Launcher reads, details and exports only launcher rows", async () => {
  const { db, state } = await seeded();
  const tokenHash = "b".repeat(64);
  const created = await core(state, "/runtime-logs/root-r2/ai-grant", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_id: "grant-launcher-1", label: "Launcher reader", token_sha256: tokenHash, actor_id: "root-1",
      sources: ["LAUNCHER"], data_from: "2027-01-01T00:00:00.000Z", data_to: "2027-01-02T00:00:00.000Z",
      max_records: 100, max_downloads: 2, expires_at: new Date(Date.now() + 3_600_000).toISOString() }),
  });
  assert.equal(created.status, 201);
  const readBody = { token_sha256: tokenHash, source: "LAUNCHER", from: "2027-01-01T00:00:00.000Z", to: "2027-01-02T00:00:00.000Z", limit: 50 };
  const read = await core(state, "/runtime-logs/root-r2/ai-read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(readBody) });
  assert.equal(read.status, 200);
  const pageBody = await read.json();
  assert.equal(pageBody.records.length, 1);
  assert.equal(pageBody.records[0].source, "LAUNCHER");
  const launcherId = pageBody.records[0].id;
  const androidRead = await core(state, "/runtime-logs/root-r2/ai-read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...readBody, source: "ANDROID" }) });
  assert.equal(androidRead.status, 403, "a source outside the grant is refused");
  const detail = await core(state, "/runtime-logs/root-r2/ai-record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token_sha256: tokenHash, record_id: launcherId }) });
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).record.source, "LAUNCHER");
  const androidId = db.prepare("SELECT log_id FROM runtime_log_buffer WHERE source='ANDROID' AND filename LIKE 'manual_android_%' AND filename NOT LIKE '%_launcher-%' LIMIT 1").get().log_id;
  const outOfScope = await core(state, "/runtime-logs/root-r2/ai-record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token_sha256: tokenHash, record_id: androidId }) });
  assert.equal(outOfScope.status, 404, "another source's id is indistinguishable from missing");
});
