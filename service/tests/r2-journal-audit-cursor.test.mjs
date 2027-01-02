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

const { handleBusinessRequest } = await import("../src/business-core.ts");

function stateFor(db) {
  const sql = {
    exec(sqlText, ...args) {
      const statement = db.prepare(sqlText);
      if (/^\s*(SELECT|PRAGMA|WITH)/i.test(sqlText) || /\bRETURNING\b/i.test(sqlText)) {
        return { toArray: () => statement.all(...args) };
      }
      const info = statement.run(...args);
      return { toArray: () => [], changes: Number(info?.changes || 0) };
    },
  };
  return { storage: { sql, transactionSync(callback) { callback(); } } };
}

const AT = "2027-01-01T05:00:00.000Z";
function auditId(index) {
  return "00000000-0000-4000-8000-" + index.toString(16).padStart(12, "0");
}
function fresh(count = 1200) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE users(user_id TEXT PRIMARY KEY, role TEXT, display_name TEXT, employee_code TEXT);
    CREATE TABLE audit_log(audit_id TEXT PRIMARY KEY, actor_user_id TEXT, actor_employee_code TEXT, actor_role TEXT, actor_display_name TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE INDEX idx_audit_log_time ON audit_log(created_at);
  `);
  const insert = db.prepare("INSERT INTO audit_log(audit_id, actor_user_id, actor_role, actor_display_name, action, target_type, target_id, metadata_json, created_at) VALUES(?,?,?,?,?,?,?,?,?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let index = 0; index < count; index += 1) insert.run(auditId(index), "u-rep", "REPORTER", "Reporter A", "LOGIN", "session", `s-${index}`, "{}", AT);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return { db, state: stateFor(db) };
}
async function history(state, query) {
  const response = await handleBusinessRequest(state, new Request("https://inventory-core.internal/business/admin/audit-history?" + query));
  assert.ok(response, "route handled for " + query);
  return { status: response.status, body: await response.json() };
}
const RANGE = "from=2027-01-01T00:00:00.000Z&to=2027-01-02T00:00:00.000Z";

test("audit export cursor walks equal-timestamp rows without loss or duplication", async () => {
  const { state } = fresh(1200);
  const seen = [];
  const cursors = new Set();
  let cursor = "";
  let total = -1;
  for (;;) {
    const { status, body } = await history(state, `${RANGE}&limit=500&offset=0${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    assert.equal(status, 200);
    if (total < 0) total = body.total;
    seen.push(...body.items.map((row) => row.audit_id));
    if (!body.cursor) break;
    assert.match(body.cursor, /^k1:\d+:[0-9a-f-]{36}$/);
    assert.equal(cursors.has(body.cursor), false);
    cursors.add(body.cursor);
    cursor = body.cursor;
  }
  assert.equal(total, 1200);
  assert.equal(seen.length, 1200);
  assert.equal(new Set(seen).size, 1200);
  const expected = Array.from({ length: 1200 }, (_, index) => auditId(index)).sort().reverse();
  assert.deepEqual(seen, expected, "newest first, audit_id DESC for equal timestamps");
});

test("audit paging is stable when new rows arrive, and an invalid cursor fails closed", async () => {
  const { db, state } = fresh(650);
  const first = await history(state, `${RANGE}&limit=500&offset=0`);
  assert.equal(first.status, 200);
  assert.match(first.body.cursor, /^k1:/);
  db.prepare("INSERT INTO audit_log(audit_id, actor_user_id, actor_role, actor_display_name, action, target_type, target_id, metadata_json, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run("ffffffff-ffff-4fff-8fff-ffffffffffff", "u-rep", "REPORTER", "Reporter A", "LOGIN", "session", "s-new", "{}", "2027-01-01T06:00:00.000Z");
  const second = await history(state, `${RANGE}&limit=500&offset=0&cursor=${encodeURIComponent(first.body.cursor)}`);
  assert.equal(second.status, 200);
  assert.equal(second.body.items.length, 150);
  assert.equal(second.body.items.some((row) => row.audit_id === "ffffffff-ffff-4fff-8fff-ffffffffffff"), false, "a new newer row is not inserted into the started walk");
  assert.equal(second.body.cursor, null);
  assert.equal((await history(state, `${RANGE}&limit=10&cursor=k1:1:not-a-uuid`)).status, 400);
  const clamped = await history(state, `${RANGE}&limit=10&offset=200000`);
  assert.equal(clamped.status, 200);
  assert.equal(clamped.body.offset, 100000, "the existing offset ceiling is not raised");
});
