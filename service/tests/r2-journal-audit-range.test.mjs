import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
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

function seeded() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE users(user_id TEXT PRIMARY KEY, role TEXT, display_name TEXT, employee_code TEXT);
    CREATE TABLE audit_log(audit_id TEXT PRIMARY KEY, actor_user_id TEXT, actor_employee_code TEXT, actor_role TEXT, actor_display_name TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE INDEX idx_audit_log_time ON audit_log(created_at);
  `);
  db.prepare("INSERT INTO users(user_id, role, display_name) VALUES(?,?,?)").run("u-rep", "REPORTER", "Reporter A");
  const insert = db.prepare("INSERT INTO audit_log(audit_id, actor_user_id, actor_role, actor_display_name, action, target_type, target_id, metadata_json, created_at) VALUES(?,?,?,?,?,?,?,?,?)");
  insert.run("a-old", "u-rep", "REPORTER", "Reporter A", "LOGIN", "session", "s-1", "{}", "2024-05-01T00:00:00.000Z");
  insert.run("a-vn-start", "u-rep", "ADMIN", "Admin A", "APPROVE", "report", "r-2", "{}", "2026-12-31T17:00:00.000Z"); // 2027-01-01 00:00 +07
  insert.run("a-vn-end", "u-rep", "ROOT", "Root A", "EXPORT", "report", "r-3", "{}", "2027-01-01T16:59:59.999Z"); // before 2027-01-02 +07
  insert.run("a-next-day", "u-rep", "ADMIN", "Admin A", "APPROVE", "report", "r-4", "{}", "2027-01-01T17:00:00.000Z"); // 2027-01-02 00:00 +07
  insert.run("a-empty-role", "u-rep", "", "", "LOGIN", "session", "s-2", "{}", "2027-01-01T03:00:00.000Z"); // role falls back to users.role
  return { db, state: stateFor(db) };
}

async function history(state, query) {
  const response = await handleBusinessRequest(state, new Request("https://inventory-core.internal/business/admin/audit-history?" + query));
  assert.ok(response, "route handled for " + query);
  return { status: response.status, body: await response.json() };
}

test("exact VN day range filters before paging and ignores the legacy days fallback", async () => {
  const { state } = seeded();
  const { status, body } = await history(state, "from=2026-12-31T17:00:00.000Z&to=2027-01-01T17:00:00.000Z&days=30&limit=10&offset=0");
  assert.equal(status, 200);
  assert.deepEqual(body.items.map((row) => row.audit_id), ["a-vn-end", "a-empty-role", "a-vn-start"]);
  assert.equal(body.total, 3);
  const second = await history(state, "from=2026-12-31T17:00:00.000Z&to=2027-01-01T17:00:00.000Z&limit=1&offset=1");
  assert.deepEqual(second.body.items.map((row) => row.audit_id), ["a-empty-role"]);
  assert.equal(second.body.total, 3, "total counts the filtered set, not the whole table");
});

test("a range older than 366 days and an all-history query are served, not rejected", async () => {
  const { state } = seeded();
  const old = await history(state, "from=2024-01-01T00:00:00.000Z&to=2027-01-02T00:00:00.000Z&limit=10");
  assert.equal(old.status, 200);
  assert.ok(old.body.items.some((row) => row.audit_id === "a-old"), "2024 history is reachable");
  const all = await history(state, "from=1970-01-01T00:00:00.000Z&to=2027-01-03T00:00:00.000Z&role=ADMIN&limit=10");
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.items.map((row) => row.audit_id), ["a-next-day", "a-vn-start"]);
});

test("an invalid or inverted range is still refused", async () => {
  const { state } = seeded();
  assert.equal((await history(state, "from=2027-01-02T00:00:00.000Z&to=2027-01-01T00:00:00.000Z")).status, 400);
  assert.equal((await history(state, "from=2027-01-01T00:00:00.000Z")).status, 400);
  assert.equal((await history(state, "to=2027-01-01T00:00:00.000Z")).status, 400);
});

test("the audit range is forwarded through every API layer", () => {
  const api = readFileSync(new URL("../src/business-api.ts", import.meta.url), "utf8");
  const core = readFileSync(new URL("../src/core.ts", import.meta.url), "utf8");
  assert.ok(api.includes('"audit-history": ["role", "query", "from", "to", "limit", "offset", "cursor"]'));
  assert.ok(api.includes('for (const name of ["role", "query", "from", "to", "limit", "offset", "cursor"])'));
  assert.ok(core.includes('params: ["role", "query", "from", "to", "limit", "offset", "cursor"]'));
});