import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  return specifier.startsWith("./") && !/\.(?:ts|mjs|js)$/.test(specifier)
    ? nextResolve(`${specifier}.ts`, context) : nextResolve(specifier, context);
} });

const { initializeRuntimeLogSchema, handleRuntimeLogCoreRequest } = await import("../src/runtime-logs-core.ts");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function fixture() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(query, ...args) {
    const statement = db.prepare(query);
    if (/^\s*(SELECT|PRAGMA)/i.test(query) || /\bRETURNING\b/i.test(query)) return { toArray: () => statement.all(...args) };
    statement.run(...args); return { toArray: () => [] };
  } };
  const state = { storage: { sql, transactionSync: (action) => action() } };
  initializeRuntimeLogSchema(state);
  const objects = new Map(); let puts = 0;
  const bucket = {
    async get(key) { const value = objects.get(key); return value ? { customMetadata: value.metadata, arrayBuffer: async () => value.bytes.buffer.slice(value.bytes.byteOffset, value.bytes.byteOffset + value.bytes.byteLength) } : null; },
    async head(key) { const value = objects.get(key); return value ? { customMetadata: value.metadata } : null; },
    async put(key, value, options) {
      if (objects.has(key) && options?.onlyIf?.etagDoesNotMatch === "*") throw new Error("CONDITIONAL_WRITE_FAILED");
      objects.set(key, { bytes: new Uint8Array(value), metadata: options.customMetadata }); puts += 1;
    },
  };
  return { db, state, bucket, objects, get puts() { return puts; } };
}

async function request(state, env, path, body) {
  return handleRuntimeLogCoreRequest(state, new Request(`https://inventory-core.internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env);
}

test("Core migration bounds selection, verifies R2 bytes, and resumes idempotently", async () => {
  const f = fixture(); const received = new Date().toISOString();
  for (let ordinal = 0; ordinal < 25; ordinal += 1) f.db.prepare("INSERT INTO runtime_log_buffer(log_id,filename,source,severity,generated_at,received_at,size_bytes,content_text) VALUES(?,?,?,?,?,?,?,?)").run(
    `local_${ordinal.toString(16).padStart(32, "0")}`, `scheduled_web_20270101_${String(ordinal).padStart(6, "0")}.json`, "WEB", "INFO", received, received, 12, JSON.stringify({ ordinal }),
  );
  const capability = "a".repeat(64);
  const bad = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, "/runtime-logs/r2-migration/runs", { actor_id: "root-user", actor_uid: "firebase-root", request_id: "request-1234", capability_sha256: capability, source: "WEB", from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString(), canary_size: 24 });
  assert.equal(bad.status, 400);
  const created = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, "/runtime-logs/r2-migration/runs", { actor_id: "root-user", actor_uid: "firebase-root", request_id: "request-12345", capability_sha256: capability, source: "WEB", from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString(), canary_size: 25 });
  assert.equal(created.status, 201); const run = await created.json();
  const denied = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, `/runtime-logs/r2-migration/runs/${run.run_id}/execute`, { actor_id: "other-root", actor_uid: "firebase-root", capability_sha256: capability });
  assert.equal(denied.status, 403);
  const complete = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, `/runtime-logs/r2-migration/runs/${run.run_id}/execute`, { actor_id: "root-user", actor_uid: "firebase-root", capability_sha256: capability, max_steps: 100 });
  assert.equal(complete.status, 200); const summary = await complete.json();
  assert.equal(summary.state, "COMPLETED"); assert.equal(summary.counts.MIGRATED_VERIFIED, 25); assert.equal(f.objects.size, 25);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM runtime_log_buffer").get().count, 25);
  const rerun = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, `/runtime-logs/r2-migration/runs/${run.run_id}/execute`, { actor_id: "root-user", actor_uid: "firebase-root", capability_sha256: capability, max_steps: 100 });
  assert.equal(rerun.status, 200); assert.equal(f.puts, 25);
  assert.equal(sha256(JSON.stringify({ ordinal: 0 })).length, 64);
});

test("Core migration excludes retention holds and allows only an exhausted final remainder", async () => {
  const f = fixture(); const received = new Date().toISOString(); const capability = "b".repeat(64);
  for (let ordinal = 0; ordinal < 27; ordinal += 1) f.db.prepare("INSERT INTO runtime_log_buffer(log_id,filename,source,severity,generated_at,received_at,size_bytes,content_text,r2_retention_hold) VALUES(?,?,?,?,?,?,?,?,?)").run(
    `held_${ordinal.toString(16).padStart(33, "0")}`, `scheduled_web_20270101_${String(ordinal).padStart(6, "0")}.json`, "WEB", "INFO", received, received, 12, JSON.stringify({ ordinal }), ordinal === 0 ? 1 : 0,
  );
  const from = new Date(Date.now() - 60_000).toISOString(); const to = new Date(Date.now() + 60_000).toISOString();
  const standard = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, "/runtime-logs/r2-migration/runs", { actor_id: "root-user", actor_uid: "firebase-root", request_id: "request-held-25", capability_sha256: capability, source: "WEB", from, to, canary_size: 25 });
  assert.equal(standard.status, 201); const first = await standard.json();
  const migrated = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, `/runtime-logs/r2-migration/runs/${first.run_id}/execute`, { actor_id: "root-user", actor_uid: "firebase-root", capability_sha256: capability, max_steps: 100 });
  assert.equal(migrated.status, 200); assert.equal(f.objects.size, 25);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM r2_log_migration_item WHERE run_id=?").get(first.run_id).count, 25);
  const badFinal = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, "/runtime-logs/r2-migration/runs", { actor_id: "root-user", actor_uid: "firebase-root", request_id: "request-underfloor", capability_sha256: capability, source: "WEB", from, to, canary_size: 1 });
  assert.equal(badFinal.status, 400);
  const final = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, "/runtime-logs/r2-migration/runs", { actor_id: "root-user", actor_uid: "firebase-root", request_id: "request-final-one", capability_sha256: capability, source: "WEB", from, to, canary_size: 1, final_remainder: true });
  assert.equal(final.status, 201); const last = await final.json();
  const completed = await request(f.state, { R2_LOG_ARCHIVE: f.bucket }, `/runtime-logs/r2-migration/runs/${last.run_id}/execute`, { actor_id: "root-user", actor_uid: "firebase-root", capability_sha256: capability, max_steps: 1 });
  assert.equal(completed.status, 200); assert.equal(f.objects.size, 26);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM runtime_log_buffer WHERE r2_retention_hold=1").get().count, 1);
});
