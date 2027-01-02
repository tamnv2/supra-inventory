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

const SAME_TIME = "2027-01-01T05:00:00.000Z";
function logId(index) {
  return "local_" + index.toString(16).padStart(32, "0");
}
function core(state, path, init) {
  return handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal" + path, init));
}
function seedMany(db, count, { receivedAt = SAME_TIME, prefix = 0 } = {}) {
  const insert = db.prepare("INSERT INTO runtime_log_buffer(log_id, filename, source, severity, generated_at, received_at, size_bytes, content_text, r2_state, r2_object_key, r2_sha256, device_alias, app_version, shift_code, r2_archived_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let index = 0; index < count; index += 1) {
      const id = logId(prefix + index);
      insert.run(id, `manual_web_${prefix + index}_20270101_120000_${(prefix + index).toString(16).padStart(12, "0")}.json`, "WEB", "INFO", receivedAt, receivedAt, 128, "{}", "ARCHIVE_SYNCED", `v2/WEB/${id}.json.gz`, "a".repeat(64), "dev-1", "vc129", "CA_1", "2027-01-01T05:00:00.000Z");
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
function fresh(count = 2350) {
  const db = new DatabaseSync(":memory:");
  const state = stateFor(db);
  initializeRuntimeLogSchema(state);
  db.exec("CREATE TABLE IF NOT EXISTS audit_log (audit_id TEXT PRIMARY KEY, actor_user_id TEXT, actor_employee_code TEXT, actor_role TEXT, actor_display_name TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  if (count > 0) seedMany(db, count);
  return { db, state };
}
async function page(state, query) {
  const response = await core(state, "/runtime-logs/root-r2/records?" + query);
  return { status: response.status, body: await response.json() };
}
const WINDOW = "from=2027-01-01T00:00:00.000Z&to=2027-01-02T00:00:00.000Z&source=WEB";

test("stable time+ID cursor walks every equal-timestamp row without dropping or repeating any record", async () => {
  const { state } = fresh(2350);
  const seen = [];
  const cursors = new Set();
  let cursor = "";
  let pages = 0;
  for (;;) {
    const query = `${WINDOW}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const { status, body } = await page(state, query);
    assert.equal(status, 200);
    assert.ok(body.records.length > 0);
    seen.push(...body.records.map((record) => record.id));
    pages += 1;
    if (!body.cursor) break;
    assert.match(body.cursor, /^k1:\d+:local_[a-f0-9]{32}$/, "the next position is a stable keyset cursor");
    assert.equal(cursors.has(body.cursor), false, "a cursor never repeats inside one walk");
    cursors.add(body.cursor);
    cursor = body.cursor;
  }
  assert.equal(pages, 12);
  assert.equal(seen.length, 2350, "every seeded row is returned");
  assert.equal(new Set(seen).size, seen.length, "no duplicates across equal-timestamp pages");
  const expected = Array.from({ length: 2350 }, (_, index) => logId(index)).sort().reverse();
  assert.deepEqual(seen, expected, "newest-first by log_id DESC when timestamps are identical");
});

test("numeric offsets keep working and the 2,000 offset ceiling is unchanged", async () => {
  const { state } = fresh(2350);
  const first = await page(state, `${WINDOW}&limit=200&cursor=0`);
  assert.equal(first.status, 200);
  assert.equal(first.body.records.length, 200);
  const offset = await page(state, `${WINDOW}&limit=100&cursor=2000`);
  assert.equal(offset.status, 200);
  assert.equal(offset.body.records.length, 100);
  assert.match(offset.body.cursor, /^k1:/, "offset 2000 continues with the stable cursor when rows remain");
  assert.equal((await page(state, `${WINDOW}&limit=100&cursor=2001`)).status, 400);
  assert.equal((await page(state, `${WINDOW}&limit=100&cursor=k1:abc:local_zz`)).status, 400);
  assert.equal((await page(state, `${WINDOW}&limit=100&cursor=k1:0:local_${"g".repeat(32)}`)).status, 400);
});

test("new rows arriving mid-walk are not mixed into the already-started page sequence", async () => {
  const { db, state } = fresh(450);
  const first = await page(state, `${WINDOW}&limit=100`);
  assert.equal(first.status, 200);
  assert.match(first.body.cursor, /^k1:/);
  const expectedRetained = Array.from({ length: 450 }, (_, index) => logId(index)).sort().reverse().slice(100);
  // Two newer rows: one at a newer timestamp, one at the same timestamp with a
  // lexicographically larger ID (so it would sort before the page cursor).
  seedMany(db, 1, { receivedAt: "2027-01-01T06:00:00.000Z", prefix: 1000 });
  seedMany(db, 1, { prefix: 9999 });
  const seen = [];
  let cursor = first.body.cursor;
  for (;;) {
    const { status, body } = await page(state, `${WINDOW}&limit=100&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(status, 200);
    seen.push(...body.records.map((record) => record.id));
    if (!body.cursor) break;
    cursor = body.cursor;
  }
  assert.deepEqual(seen, expectedRetained, "the rest of the original snapshot is delivered exactly once");
  assert.equal(seen.includes(logId(1000)), false, "a newer arriving row is not silently inserted into page 2+");
  assert.equal(seen.includes(logId(9999)), false, "a same-timestamp newer ID is not inserted either");
  assert.equal(new Set(seen).size, seen.length);
});

test("AI reads continue over the same stable cursor and count each returned record once", async () => {
  const { state } = fresh(2350);
  const tokenHash = "c".repeat(64);
  const created = await core(state, "/runtime-logs/root-r2/ai-grant", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_id: "grant-cursor-1", label: "Cursor reader", token_sha256: tokenHash, actor_id: "root-1",
      sources: ["WEB"], data_from: "2027-01-01T00:00:00.000Z", data_to: "2027-01-02T00:00:00.000Z",
      max_records: 3000, max_downloads: 2, expires_at: "2027-01-10T00:00:00.000Z" }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const seen = [];
  let cursor = "";
  let finalUsed = 0;
  for (;;) {
    const response = await core(state, "/runtime-logs/root-r2/ai-read", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token_sha256: tokenHash, source: "WEB", from: "2027-01-01T00:00:00.000Z", to: "2027-01-02T00:00:00.000Z", limit: 200, cursor: cursor || undefined }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    seen.push(...body.records.map((record) => record.id));
    finalUsed = body.used_records;
    if (!body.cursor) break;
    assert.match(body.cursor, /^k1:/);
    cursor = body.cursor;
  }
  assert.equal(seen.length, 2350);
  assert.equal(new Set(seen).size, 2350);
  assert.equal(finalUsed, 2350, "the cumulative budget counts each returned record once");
});
