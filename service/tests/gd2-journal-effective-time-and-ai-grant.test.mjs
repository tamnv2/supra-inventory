// Behavioral Worker + Core tests for SUPRA 02 GD2 Group A:
// - Effective business time (generated_at -> Asia/Ho_Chi_Minh, fallback received_at, anomaly when both invalid)
// - Snapshot cutoff (as_of on received_at) & stable (effective_at, log_id) keyset cursor (>2000 equal timestamps, >10MB export)
// - Reliable WEB origin classification (Worker checkpoint vs Browser vs Web) and 5-source isolation
// - New FULL_R2_HISTORY AI grants (all 5 R2 sources, full history + post-grant arrivals, unlimited records/downloads, no AUDIT)
// - Legacy SCOPED AI grants (schema migration, fail-closed null/omitted mode, original received_at preserved, rotate preserves scope)
// Run: node --experimental-transform-types --test service/tests/gd2-journal-effective-time-and-ai-grant.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";

const TRANSFORM = process.execArgv.includes("--experimental-transform-types")
  || String(process.env.NODE_OPTIONS || "").includes("--experimental-transform-types");

if (!TRANSFORM) {
  test("GD2 Group A behavioral tests require --experimental-transform-types", { skip: "run with --experimental-transform-types" }, () => {});
} else {
  await run();
}

async function run() {
  globalThis.DurableObject = class DurableObject {};
  const authStub = [
    "export function readBearerToken(request) {",
    "  const value = String(request.headers.get('authorization') || '');",
    "  const match = /^Bearer (.+)$/i.exec(value);",
    "  return match ? match[1].trim() : null;",
    "}",
    "export async function verifyFirebaseIdToken(token) {",
    "  if (!token.startsWith('stub:')) throw new Error('bad token');",
    "  return JSON.parse(Buffer.from(token.slice(5), 'base64url').toString('utf8'));",
    "}",
    "export async function createFirebaseCustomToken() { throw new Error('unused'); }",
    "export async function hashPassword() { throw new Error('unused'); }",
    "export async function verifyPassword() { throw new Error('unused'); }",
  ].join("\n");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = String(context.parentURL || "");
      if (specifier === "./auth" && parent.endsWith("/service/src/index.ts")) {
        return { url: "data:text/javascript," + encodeURIComponent(authStub), shortCircuit: true };
      }
      if (specifier === "./core" && parent.endsWith("/service/src/index.ts")) {
        return { url: "data:text/javascript," + encodeURIComponent("export class InventoryCore {}"), shortCircuit: true };
      }
      if (specifier.startsWith("./") && !/\.(ts|mjs|js|json)$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
      return nextResolve(specifier, context);
    },
  });

  const worker = (await import("../src/index.ts")).default;
  const { initializeRuntimeLogSchema, handleRuntimeLogCoreRequest } = await import("../src/runtime-logs-core.ts");
  const { parseStrictTimestampMs, resolveEffectiveTimestamp } = await import("../src/r2-ai-grant.ts");

  const USERS = {
    "uid-root": { user_id: "root-1", firebase_uid: "uid-root", employee_code: "root-1", display_name: "Root", role: "ROOT", base_role: "ROOT", status: "ACTIVE", web_session_generation: 1 },
    "uid-admin": { user_id: "admin-1", firebase_uid: "uid-admin", employee_code: "admin-1", display_name: "Admin", role: "ADMIN", base_role: "ADMIN", status: "ACTIVE", web_session_generation: 1 },
    "uid-fake": { user_id: "fake-root", firebase_uid: "uid-fake", employee_code: "fake-root", display_name: "Fake Root", role: "ROOT", base_role: "ADMIN", status: "ACTIVE", web_session_generation: 1 },
  };
  const ID_ROOT = { uid: "uid-root", sessionChannel: "WEB", sessionGeneration: 1 };
  const ID_ADMIN = { uid: "uid-admin", sessionChannel: "WEB", sessionGeneration: 1 };
  const ID_FAKE = { uid: "uid-fake", sessionChannel: "WEB", sessionGeneration: 1 };

  const sha256 = (text) => createHash("sha256").update(text).digest("hex");
  const auth = (id, extra = {}) => ({ authorization: "Bearer stub:" + Buffer.from(JSON.stringify(id)).toString("base64url"), ...extra });
  const logId = (n) => "local_" + n.toString(16).padStart(32, "0");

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
          try { callback(); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
        },
      },
    };
  }

  function harness() {
    const db = new DatabaseSync(":memory:");
    const state = stateFor(db);
    initializeRuntimeLogSchema(state);
    db.exec("CREATE TABLE IF NOT EXISTS audit_log (audit_id TEXT PRIMARY KEY, actor_user_id TEXT, actor_employee_code TEXT, actor_role TEXT, actor_display_name TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const objects = new Map();
    const insert = db.prepare(
      "INSERT INTO runtime_log_buffer(log_id, filename, source, severity, generated_at, received_at, size_bytes, content_text, r2_state, r2_object_key, r2_sha256, r2_actor_id, device_alias, app_version, shift_code, r2_archived_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    function seed({
      id, source = "WEB", filename, severity = "INFO", generatedAt, receivedAt,
      actorId = "user-1", deviceAlias = "dev-alias-1", payloadText, archivedAt = "2027-01-02T05:00:00.000Z",
    }) {
      const raw = payloadText ?? JSON.stringify({ id, source, generated_at: generatedAt, received_at: receivedAt });
      const body = Buffer.from(raw, "utf8");
      const key = `v2/${source}/${id.slice(6)}.json.gz`;
      objects.set(key, gzipSync(body));
      const fname = filename || `manual_${source.toLowerCase()}_dev_20270101_120000_${id.slice(-12)}.json`;
      insert.run(id, fname, source, severity, generatedAt, receivedAt, body.byteLength, raw, "ARCHIVE_SYNCED", key, sha256(raw), actorId, deviceAlias, "vc129", "CA_1", archivedAt);
      return { id, key, size: body.byteLength, sha256: sha256(raw) };
    }
    const env = {
      FIREBASE_PROJECT_ID: "test-project",
      R2_LOG_ARCHIVE: { get: async (key) => { const gz = objects.get(key); return gz ? { body: new Response(gz).body } : null; } },
      INVENTORY_CORE: {
        idFromName: (name) => name,
        get: () => ({
          fetch: async (input, init) => {
            const url = new URL(String(input));
            if (url.pathname === "/auth/user-by-firebase-uid") {
              return new Response(JSON.stringify({ user: USERS[url.searchParams.get("uid") || ""] || null }), { headers: { "content-type": "application/json" } });
            }
            return handleRuntimeLogCoreRequest(state, new Request(url.toString(), init));
          },
        }),
      },
    };
    async function call(path, init = {}) {
      const res = await worker.fetch(new Request("https://inventory.test" + path, init), env, { waitUntil() {}, passThroughOnException() {} });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch {}
      return { status: res.status, text, body, headers: res.headers };
    }
    async function rootCap() {
      const res = await call("/api/root/r2-logs/capability", { method: "POST", headers: auth(ID_ROOT, { "content-type": "application/json" }), body: "{}" });
      assert.equal(res.status, 201, res.text);
      return res.body.capability;
    }
    return { db, state, env, objects, seed, call, rootCap };
  }

  test("strict timestamp parser rejects rollover dates and resolves effective_at / fallback / anomaly accurately", () => {
    assert.equal(parseStrictTimestampMs("2026-02-31T00:00:00Z"), null, "impossible calendar date is rejected");
    assert.equal(parseStrictTimestampMs("not-a-date"), null);
    assert.equal(parseStrictTimestampMs(""), null);
    assert.ok(parseStrictTimestampMs("2026-12-25T23:30:00+07:00") === Date.parse("2026-12-25T16:30:00.000Z"));
    const gen = resolveEffectiveTimestamp("2026-12-25T16:30:00.000Z", "2027-01-02T03:00:00.000Z");
    assert.equal(gen.effectiveAt, "2026-12-25T16:30:00.000Z");
    assert.equal(gen.effectiveTimeSource, "GENERATED_AT");
    assert.equal(gen.timeAnomaly, false);
    const fb = resolveEffectiveTimestamp("2026-02-31T00:00:00Z", "2027-01-02T03:00:00.000Z");
    assert.equal(fb.effectiveAt, "2027-01-02T03:00:00.000Z");
    assert.equal(fb.effectiveTimeSource, "RECEIVED_AT_FALLBACK");
    assert.equal(fb.timeFallbackReason, "MISSING_OR_INVALID_GENERATED_AT");
    const bad = resolveEffectiveTimestamp("", "garbage");
    assert.equal(bad.effectiveAt, null);
    assert.equal(bad.effectiveTimeSource, "INVALID_BOTH");
    assert.equal(bad.timeAnomaly, true);
  });

  test("late-arriving log belongs strictly to generated_at VN day, fallback and anomaly are surfaced consistently", async () => {
    const h = harness();
    const cap = await h.rootCap();
    const headers = auth(ID_ROOT, { "x-supra-log-capability": cap });
    // Created 2026-12-25 23:30 VN (= 16:30 UTC), uploaded late on 2027-01-02 10:00 VN (= 03:00 UTC)
    const lateId = logId(1);
    h.seed({ id: lateId, source: "ANDROID", generatedAt: "2026-12-25T16:30:00.000Z", receivedAt: "2027-01-02T03:00:00.000Z" });
    // Midnight VN boundary: 2026-12-26 00:00:00 VN (= 2026-12-25T17:00:00.000Z)
    const dec26Id = logId(2);
    h.seed({ id: dec26Id, source: "ANDROID", generatedAt: "2026-12-25T17:00:00.000Z", receivedAt: "2026-12-25T17:00:05.000Z" });
    // Missing generated_at -> falls back to received_at on 2027-01-02 VN
    const fbId = logId(3);
    h.seed({ id: fbId, source: "ANDROID", generatedAt: "", receivedAt: "2027-01-02T04:00:00.000Z" });
    // Both invalid -> anomaly, never filled with Date.now()
    const badId = logId(4);
    h.seed({ id: badId, source: "ANDROID", generatedAt: "invalid", receivedAt: "2026-02-31T00:00:00Z" });

    // VN Day 2026-12-25: [2026-12-24T17:00:00.000Z, 2026-12-25T17:00:00.000Z)
    const dec25 = await h.call("/api/root/r2-logs?source=ANDROID&from=2026-12-24T17:00:00.000Z&to=2026-12-25T17:00:00.000Z", { headers });
    assert.equal(dec25.status, 200, dec25.text);
    assert.deepEqual(dec25.body.records.map((r) => r.id), [lateId]);
    assert.equal(dec25.body.records[0].effective_time_source, "GENERATED_AT");
    assert.equal(dec25.body.records[0].generated_at, "2026-12-25T16:30:00.000Z");
    assert.equal(dec25.body.records[0].received_at, "2027-01-02T03:00:00.000Z");
    assert.equal(dec25.body.anomalous_time_count, 1);

    // VN Day 2026-12-26: [2026-12-25T17:00:00.000Z, 2026-12-26T17:00:00.000Z)
    const dec26 = await h.call("/api/root/r2-logs?source=ANDROID&from=2026-12-25T17:00:00.000Z&to=2026-12-26T17:00:00.000Z", { headers });
    assert.deepEqual(dec26.body.records.map((r) => r.id), [dec26Id]);

    // VN Day 2027-01-02: [2027-01-01T17:00:00.000Z, 2027-01-02T17:00:00.000Z) -> must NOT include lateId; MUST include fbId with fallback marker
    const jan02 = await h.call("/api/root/r2-logs?source=ANDROID&from=2027-01-01T17:00:00.000Z&to=2027-01-02T17:00:00.000Z", { headers });
    assert.deepEqual(jan02.body.records.map((r) => r.id), [fbId]);
    assert.equal(jan02.body.records[0].effective_time_source, "RECEIVED_AT_FALLBACK");
    assert.equal(jan02.body.records[0].time_fallback_reason, "MISSING_OR_INVALID_GENERATED_AT");

    // Bounds reflect effective_at (earliest Dec 25, latest Jan 02) and report anomalous_time_count = 1
    const bounds = await h.call("/api/root/r2-logs/bounds?source=ANDROID", { headers });
    assert.equal(bounds.status, 200);
    assert.equal(bounds.body.earliest, "2026-12-25T16:30:00.000Z");
    assert.equal(bounds.body.latest, "2027-01-02T04:00:00.000Z");
    assert.equal(bounds.body.anomalous_time_count, 1);

    // Detail response header exposes fallback source
    const detailFb = await h.call(`/api/root/r2-logs/${fbId}`, { headers });
    assert.equal(detailFb.status, 200);
    assert.equal(detailFb.headers.get("x-supra-effective-time-source"), "RECEIVED_AT_FALLBACK");

    // Export manifest reflects fallback_received_at_count and anomalous_time_count
    const exp = await h.call("/api/root/r2-logs/export", {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ source: "ANDROID", from: "2027-01-01T17:00:00.000Z", to: "2027-01-02T17:00:00.000Z" }),
    });
    assert.equal(exp.status, 201, exp.text);
    assert.deepEqual(exp.body.selected_records.map((r) => r.id), [fbId]);
    assert.equal(exp.body.fallback_received_at_count, 1);
    assert.equal(exp.body.anomalous_time_count, 1);
  });

  test("as_of snapshot cutoff excludes late-arriving backdated logs mid-pagination and mid-export", async () => {
    const h = harness();
    const cap = await h.rootCap();
    const headers = auth(ID_ROOT, { "x-supra-log-capability": cap });
    // Seed 3 records on 2026-12-25 received before T0 = 2027-01-02T05:00:00.000Z
    const ids = [logId(10), logId(11), logId(12)];
    h.seed({ id: ids[0], source: "WEB", generatedAt: "2026-12-25T10:00:00.000Z", receivedAt: "2027-01-02T04:00:00.000Z" });
    h.seed({ id: ids[1], source: "WEB", generatedAt: "2026-12-25T09:00:00.000Z", receivedAt: "2027-01-02T04:00:00.000Z" });
    h.seed({ id: ids[2], source: "WEB", generatedAt: "2026-12-25T08:00:00.000Z", receivedAt: "2027-01-02T04:00:00.000Z" });

    const asOf = "2027-01-02T05:00:00.000Z";
    const p1 = await h.call(`/api/root/r2-logs?source=WEB&from=2026-12-24T17:00:00.000Z&to=2026-12-25T17:00:00.000Z&limit=1&as_of=${encodeURIComponent(asOf)}`, { headers });
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.body.records.map((r) => r.id), [ids[0]]);
    assert.ok(p1.body.cursor);

    // Now a late-arriving log for 2026-12-25T07:00:00Z (OLDER than cursor!) arrives AFTER asOf!
    const lateArriver = logId(99);
    h.seed({ id: lateArriver, source: "WEB", generatedAt: "2026-12-25T07:00:00.000Z", receivedAt: "2027-01-02T05:00:01.000Z" });

    // Walking remaining pages with the same as_of MUST NOT include lateArriver
    const rest = [];
    let cursor = p1.body.cursor;
    while (cursor) {
      const next = await h.call(`/api/root/r2-logs?source=WEB&from=2026-12-24T17:00:00.000Z&to=2026-12-25T17:00:00.000Z&limit=1&as_of=${encodeURIComponent(asOf)}&cursor=${encodeURIComponent(cursor)}`, { headers });
      assert.equal(next.status, 200);
      rest.push(...next.body.records.map((r) => r.id));
      cursor = next.body.cursor;
    }
    assert.deepEqual(rest, [ids[1], ids[2]]);
    assert.equal(rest.includes(lateArriver), false, "late-arriving backdated log is excluded by as_of snapshot");

    // Export with same as_of matches exact 3-record snapshot
    const exp = await h.call("/api/root/r2-logs/export", {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ source: "WEB", from: "2026-12-24T17:00:00.000Z", to: "2026-12-25T17:00:00.000Z", as_of: asOf }),
    });
    assert.equal(exp.status, 201);
    assert.deepEqual(exp.body.selected_records.map((r) => r.id), ids);
  });

  test("WEB classifies hashed Worker checkpoint reliably without labeling it Browser", async () => {
    const h = harness();
    const cap = await h.rootCap();
    const headers = auth(ID_ROOT, { "x-supra-log-capability": cap });
    const workerAlias = sha256("WEB|inventory-worker");
    const workerId = logId(201);
    const browserId = logId(202);
    const legacyWebId = logId(203);
    h.seed({ id: workerId, source: "WEB", filename: "scheduled_web_inventory-worker_20270101_060000_0000000000c9.json", generatedAt: "2027-01-01T06:00:00.000Z", receivedAt: "2027-01-01T06:00:01.000Z", actorId: "web-server", deviceAlias: workerAlias });
    h.seed({ id: browserId, source: "WEB", filename: "manual_web_browser_20270101_050000_0000000000ca.json", generatedAt: "2027-01-01T05:00:00.000Z", receivedAt: "2027-01-01T05:00:01.000Z", actorId: "u-browser", deviceAlias: sha256("WEB|browser-1") });
    h.seed({ id: legacyWebId, source: "WEB", filename: "manual_web_old_20270101_040000_0000000000cb.json", generatedAt: "2027-01-01T04:00:00.000Z", receivedAt: "2027-01-01T04:00:01.000Z", actorId: "", deviceAlias: "UNKNOWN" });

    const res = await h.call("/api/root/r2-logs?source=WEB&from=2027-01-01T00:00:00.000Z&to=2027-01-02T00:00:00.000Z", { headers });
    assert.equal(res.status, 200);
    const byId = Object.fromEntries(res.body.records.map((r) => [r.id, r]));
    assert.equal(byId[workerId].web_origin, "WORKER_CHECKPOINT");
    assert.equal(byId[browserId].web_origin, "BROWSER");
    assert.equal(byId[legacyWebId].web_origin, "WEB");
  });

  test("export >10MB continues via effective_at k1 cursor with zero missing or duplicate records", async () => {
    const h = harness();
    const cap = await h.rootCap();
    const headers = auth(ID_ROOT, { "x-supra-log-capability": cap });
    // 7 records * ~1.9MB = ~13.3MB (>10MB single-export cap), with distinct generated_at vs same received_at
    const big = "x".repeat(1_900_000);
    const expectedIds = [];
    for (let i = 1; i <= 7; i += 1) {
      const id = logId(300 + i);
      expectedIds.push(id);
      h.seed({
        id, source: "AGENT",
        generatedAt: `2026-12-25T0${i}:00:00.000Z`,
        receivedAt: "2027-01-02T04:00:00.000Z",
        payloadText: JSON.stringify({ id, pad: big }),
      });
    }
    const collected = [];
    let cursor = "";
    let segments = 0;
    for (;;) {
      segments += 1;
      const res = await h.call("/api/root/r2-logs/export", {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ source: "AGENT", from: "2026-12-24T17:00:00.000Z", to: "2026-12-25T17:00:00.000Z", ...(cursor ? { cursor } : {}) }),
      });
      assert.equal(res.status, 201, res.text);
      collected.push(...res.body.selected_records.map((r) => r.id));
      if (res.body.complete) {
        assert.equal(res.body.next_cursor, null);
        break;
      }
      assert.ok(res.body.next_cursor);
      cursor = res.body.next_cursor;
    }
    assert.ok(segments >= 2, "must split into >= 2 bounded segments over 10MB");
    assert.deepEqual(collected, [...expectedIds].reverse(), "newest effective_at first with zero missing or dupes");
  });

  test("FULL_R2_HISTORY AI key reads all 5 sources, history + post-grant logs, past old quotas, denies AUDIT, and respects revoke/rotate/expiry", async () => {
    const h = harness();
    // Seed 5 R2 sources including old history (2026-10-10)
    const oldWeb = logId(401);
    const androidId = logId(402);
    const launcherId = logId(403);
    const agentId = logId(404);
    const managerId = logId(405);
    h.seed({ id: oldWeb, source: "WEB", generatedAt: "2026-10-10T05:00:00.000Z", receivedAt: "2026-10-10T05:00:01.000Z" });
    h.seed({ id: androidId, source: "ANDROID", generatedAt: "2026-12-25T05:00:00.000Z", receivedAt: "2026-12-25T05:00:01.000Z" });
    h.seed({ id: launcherId, source: "ANDROID", filename: "scheduled_android_launcher-dev_20261225_120000_000000000193.json", generatedAt: "2026-12-25T05:00:00.000Z", receivedAt: "2026-12-25T05:00:01.000Z" });
    h.seed({ id: agentId, source: "AGENT", generatedAt: "2026-12-25T05:00:00.000Z", receivedAt: "2026-12-25T05:00:01.000Z" });
    h.seed({ id: managerId, source: "MANAGER", generatedAt: "2026-12-25T05:00:00.000Z", receivedAt: "2026-12-25T05:00:01.000Z" });

    // Non-ROOT and fake ROOT cannot create FULL_R2_HISTORY
    assert.equal((await h.call("/api/root/r2-logs/ai-grant", {
      method: "POST", headers: auth(ID_ADMIN, { "content-type": "application/json" }),
      body: JSON.stringify({ label: "No admin", grant_mode: "FULL_R2_HISTORY", expires_in_days: 7 }),
    })).status, 403);
    assert.equal((await h.call("/api/root/r2-logs/ai-grant", {
      method: "POST", headers: auth(ID_FAKE, { "content-type": "application/json" }),
      body: JSON.stringify({ label: "No fake", grant_mode: "FULL_R2_HISTORY", expires_in_days: 7 }),
    })).status, 403);

    // Omitted/null grant_mode with missing bounds/quotas MUST fail closed (400), never escalate
    assert.equal((await h.call("/api/root/r2-logs/ai-grant", {
      method: "POST", headers: auth(ID_ROOT, { "content-type": "application/json" }),
      body: JSON.stringify({ label: "Old client missing fields", sources: ["WEB"], expires_in_days: 7 }),
    })).status, 400);
    assert.equal((await h.call("/api/root/r2-logs/ai-grant", {
      method: "POST", headers: auth(ID_ROOT, { "content-type": "application/json" }),
      body: JSON.stringify({ label: "Null mode", grant_mode: null, sources: ["WEB"], expires_in_days: 7 }),
    })).status, 400);
    // Reject AUDIT source even in FULL_R2_HISTORY
    assert.equal((await h.call("/api/root/r2-logs/ai-grant", {
      method: "POST", headers: auth(ID_ROOT, { "content-type": "application/json" }),
      body: JSON.stringify({ label: "With audit", grant_mode: "FULL_R2_HISTORY", sources: ["WEB", "AUDIT"], expires_in_days: 7 }),
    })).status, 400);

    // Genuine ROOT issues FULL_R2_HISTORY grant
    const created = await h.call("/api/root/r2-logs/ai-grant", {
      method: "POST", headers: auth(ID_ROOT, { "content-type": "application/json" }),
      body: JSON.stringify({ label: "GD2 Full R2 AI", grant_mode: "FULL_R2_HISTORY", expires_in_days: 7 }),
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.grant_mode, "FULL_R2_HISTORY");
    assert.equal(created.body.unlimited_history, true);
    assert.equal(created.body.unlimited_records, true);
    assert.equal(created.body.unlimited_downloads, true);
    assert.equal(created.body.data_from, null);
    assert.equal(created.body.data_to, null);
    assert.equal(created.body.max_records, null);
    assert.equal(created.body.max_downloads, null);
    assert.deepEqual(created.body.sources, ["AGENT", "ANDROID", "LAUNCHER", "MANAGER", "WEB"]);
    const token = created.body.token;
    const grantId = created.body.grant_id;
    const aiHdr = { "x-supra-ai-log-token": token };

    // Post-grant log arrives AFTER grant creation -> must be readable!
    const postGrantId = logId(406);
    h.seed({ id: postGrantId, source: "WEB", generatedAt: "2027-01-03T12:00:00.000Z", receivedAt: "2027-01-03T12:00:05.000Z" });

    // AI bounds spans full history (Oct 2026 to Jan 2027)
    const aiBounds = await h.call("/api/ai/r2-logs/bounds", { headers: aiHdr });
    assert.equal(aiBounds.status, 200, aiBounds.text);
    assert.equal(aiBounds.body.earliest, "2026-10-10T05:00:00.000Z");
    assert.equal(aiBounds.body.latest, "2027-01-03T12:00:00.000Z");

    // Reads old history, post-grant arrival, and all 5 sources; rejects AUDIT & >31d single call
    const oldRead = await h.call("/api/ai/r2-logs?source=WEB&from=2026-10-01T00:00:00.000Z&to=2026-10-20T00:00:00.000Z", { headers: aiHdr });
    assert.equal(oldRead.status, 200);
    assert.deepEqual(oldRead.body.records.map((r) => r.id), [oldWeb]);
    const postRead = await h.call("/api/ai/r2-logs?source=WEB&from=2027-01-03T00:00:00.000Z&to=2027-01-04T00:00:00.000Z", { headers: aiHdr });
    assert.equal(postRead.status, 200);
    assert.deepEqual(postRead.body.records.map((r) => r.id), [postGrantId]);
    const allFiveDec25 = await h.call("/api/ai/r2-logs?from=2026-12-25T00:00:00.000Z&to=2026-12-26T00:00:00.000Z", { headers: aiHdr });
    assert.equal(allFiveDec25.status, 200);
    assert.deepEqual(allFiveDec25.body.records.map((r) => r.source).sort(), ["AGENT", "ANDROID", "LAUNCHER", "MANAGER"]);
    const auditDenied = await h.call("/api/ai/r2-logs?source=AUDIT&from=2026-12-25T00:00:00.000Z&to=2026-12-26T00:00:00.000Z", { headers: aiHdr });
    assert.equal(auditDenied.status, 403);
    assert.equal(auditDenied.body.error, "AI_GRANT_SOURCE_FORBIDDEN");
    const over31d = await h.call("/api/ai/r2-logs?source=WEB&from=2026-10-01T00:00:00.000Z&to=2026-12-01T00:00:00.000Z", { headers: aiHdr });
    assert.equal(over31d.status, 403);
    assert.equal(over31d.body.error, "AI_GRANT_WINDOW_FORBIDDEN");

    // Passes past legacy 20-download cap (22 exports) while counting usage accurately
    let lastExportId = "";
    for (let n = 1; n <= 22; n += 1) {
      const exp = await h.call("/api/ai/r2-logs/export", {
        method: "POST", headers: { ...aiHdr, "content-type": "application/json" },
        body: JSON.stringify({ source: "WEB", from: "2027-01-03T00:00:00.000Z", to: "2027-01-04T00:00:00.000Z" }),
      });
      assert.equal(exp.status, 201, `export #${n} failed: ${exp.text}`);
      lastExportId = exp.body.export_id;
    }
    const rowAfterDownloads = h.db.prepare("SELECT download_count, record_count, use_count FROM r2_log_ai_grant WHERE grant_id=?").get(grantId);
    assert.equal(Number(rowAfterDownloads.download_count), 22);
    assert.ok(Number(rowAfterDownloads.record_count) >= 28);

    // Rotate invalidates old token & old export, preserves FULL_R2_HISTORY
    const rot = await h.call(`/api/root/r2-logs/ai-grant/${grantId}/rotate`, {
      method: "POST", headers: auth(ID_ROOT, { "content-type": "application/json" }), body: JSON.stringify({ expires_in_days: 7 }),
    });
    assert.equal(rot.status, 200);
    assert.equal(rot.body.grant_mode, "FULL_R2_HISTORY");
    const newToken = rot.body.token;
    assert.equal((await h.call("/api/ai/r2-logs/bounds", { headers: aiHdr })).status, 403);
    assert.equal((await h.call(`/api/ai/r2-logs/export/${lastExportId}`, { headers: { "x-supra-ai-log-token": newToken } })).status, 403);
    assert.equal((await h.call("/api/ai/r2-logs/bounds", { headers: { "x-supra-ai-log-token": newToken } })).status, 200);

    // Revoke blocks new token immediately
    const rev = await h.call(`/api/root/r2-logs/ai-grant/${grantId}/revoke`, {
      method: "POST", headers: auth(ID_ROOT, { "content-type": "application/json" }), body: JSON.stringify({ reason: "gd2 test" }),
    });
    assert.equal(rev.status, 200);
    assert.equal((await h.call("/api/ai/r2-logs/bounds", { headers: { "x-supra-ai-log-token": newToken } })).status, 403);
  });

  test("legacy SCOPED AI key preserves original received_at & effective_at bounds, quotas, migration and rotation without widening", async () => {
    const h = harness();
    // Simulate legacy SCOPED grant for [2027-01-01, 2027-01-02) on WEB, max 2 records, max 1 download
    const created = await h.call("/api/root/r2-logs/ai-grant", {
      method: "POST", headers: auth(ID_ROOT, { "content-type": "application/json" }),
      body: JSON.stringify({
        label: "Legacy Scoped Key", sources: ["WEB"],
        data_from: "2027-01-01T00:00:00.000Z", data_to: "2027-01-02T00:00:00.000Z",
        max_records: 2, max_downloads: 1, expires_in_days: 7,
      }),
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.grant_mode, "SCOPED");
    const token = created.body.token;
    const grantId = created.body.grant_id;

    // 1. In-scope both generated_at & received_at
    const okId = logId(501);
    h.seed({ id: okId, source: "WEB", generatedAt: "2027-01-01T05:00:00.000Z", receivedAt: "2027-01-01T05:01:00.000Z" });
    // 2. generated_at inside window, received_at AFTER grant window -> must NOT widen legacy key!
    const lateArrivedId = logId(502);
    h.seed({ id: lateArrivedId, source: "WEB", generatedAt: "2027-01-01T06:00:00.000Z", receivedAt: "2027-01-05T06:00:00.000Z" });
    // 3. received_at inside window, generated_at BEFORE grant window -> must NOT appear under effective_at window!
    const backdatedId = logId(503);
    h.seed({ id: backdatedId, source: "WEB", generatedAt: "2026-12-20T06:00:00.000Z", receivedAt: "2027-01-01T06:00:00.000Z" });

    const listed = await h.call("/api/ai/r2-logs?source=WEB&from=2027-01-01T00:00:00.000Z&to=2027-01-02T00:00:00.000Z&limit=2", { headers: { "x-supra-ai-log-token": token } });
    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(listed.body.records.map((r) => r.id), [okId]);

    // Detail lookup for lateArrivedId and backdatedId must be 404 (not leaked)
    assert.equal((await h.call(`/api/ai/r2-logs/${lateArrivedId}`, { headers: { "x-supra-ai-log-token": token } })).status, 404);
    assert.equal((await h.call(`/api/ai/r2-logs/${backdatedId}`, { headers: { "x-supra-ai-log-token": token } })).status, 404);

    // Rotate legacy key: MUST stay SCOPED with exact original bounds and budgets!
    const rot = await h.call(`/api/root/r2-logs/ai-grant/${grantId}/rotate`, {
      method: "POST", headers: auth(ID_ROOT, { "content-type": "application/json" }), body: JSON.stringify({ expires_in_days: 7 }),
    });
    assert.equal(rot.status, 200);
    assert.equal(rot.body.grant_mode, "SCOPED");
    assert.equal(rot.body.data_from, "2027-01-01T00:00:00.000Z");
    assert.equal(rot.body.data_to, "2027-01-02T00:00:00.000Z");
    assert.equal(rot.body.max_records, 2);
    assert.equal(rot.body.max_downloads, 1);
    const rotatedToken = rot.body.token;
    assert.equal((await h.call(`/api/ai/r2-logs/${lateArrivedId}`, { headers: { "x-supra-ai-log-token": rotatedToken } })).status, 404);

    // Legacy table migration preserves old rows as SCOPED
    const oldDb = new DatabaseSync(":memory:");
    oldDb.exec(`
      CREATE TABLE r2_log_ai_grant (
        grant_id TEXT PRIMARY KEY, label TEXT NOT NULL, token_sha256 TEXT NOT NULL UNIQUE,
        actor_id TEXT NOT NULL, sources_json TEXT NOT NULL, data_from TEXT NOT NULL, data_to TEXT NOT NULL,
        max_records INTEGER NOT NULL, max_downloads INTEGER NOT NULL,
        record_count INTEGER NOT NULL DEFAULT 0, download_count INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT, rotated_at TEXT,
        last_used_at TEXT, use_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    oldDb.prepare("INSERT INTO r2_log_ai_grant(grant_id,label,token_sha256,actor_id,sources_json,data_from,data_to,max_records,max_downloads,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run("legacy-grant-1", "Pre-GD2", "e".repeat(64), "root-1", '["WEB"]', "2027-01-01T00:00:00.000Z", "2027-01-02T00:00:00.000Z", 500, 2, "2027-01-20T00:00:00.000Z");
    initializeRuntimeLogSchema(stateFor(oldDb));
    const migrated = oldDb.prepare("SELECT grant_mode, data_from, max_records, max_downloads FROM r2_log_ai_grant WHERE grant_id='legacy-grant-1'").get();
    assert.equal(migrated.grant_mode, "SCOPED");
    assert.equal(migrated.data_from, "2027-01-01T00:00:00.000Z");
    assert.equal(Number(migrated.max_records), 500);
    assert.equal(Number(migrated.max_downloads), 2);
  });

  test("Group D core protection: retention and legacy prune never drop hold, R2-indexed, pending or quarantined rows", async () => {
    const h = harness();
    const veryOld = "2026-01-01T00:00:00.000Z";
    const infoOld = logId(601);
    const errOld = logId(602);
    const heldOld = logId(603);
    const quarantinedOld = logId(604);
    const r2LauncherOld = logId(605);
    const pendingOld = logId(606);
    h.seed({ id: infoOld, source: "WEB", severity: "INFO", generatedAt: veryOld, receivedAt: veryOld, archivedAt: "2026-11-15T00:00:00.000Z" });
    h.seed({ id: errOld, source: "WEB", severity: "ERROR", generatedAt: veryOld, receivedAt: veryOld, archivedAt: "2026-11-15T00:00:00.000Z" });
    h.seed({ id: heldOld, source: "WEB", severity: "INFO", generatedAt: veryOld, receivedAt: veryOld, archivedAt: veryOld });
    h.seed({ id: quarantinedOld, source: "WEB", severity: "INFO", generatedAt: veryOld, receivedAt: veryOld, archivedAt: veryOld });
    h.seed({ id: r2LauncherOld, source: "ANDROID", filename: "scheduled_android_launcher-dev_20260101_000000_00000000025d.json", severity: "INFO", generatedAt: veryOld, receivedAt: veryOld, archivedAt: veryOld });
    h.seed({ id: pendingOld, source: "WEB", severity: "INFO", generatedAt: veryOld, receivedAt: veryOld, archivedAt: veryOld });
    h.db.prepare("UPDATE runtime_log_buffer SET r2_retention_hold=1 WHERE log_id=?").run(heldOld);
    h.db.prepare("UPDATE runtime_log_buffer SET r2_state='PENDING' WHERE log_id=?").run(pendingOld);
    h.db.prepare("UPDATE runtime_log_buffer SET drive_file_id='drv-1', drive_synced_at=? WHERE log_id=?").run(veryOld, r2LauncherOld);
    h.db.prepare("INSERT INTO r2_log_migration_item(run_id,ordinal,log_id,source_sha256,r2_key,state) VALUES('run-q',0,?,?,?,'QUARANTINED')").run(quarantinedOld, "a".repeat(64), "migration/v1/WEB/q.json.gz");

    // Trigger prune via /runtime-logs/list: R2-archived Launcher row MUST survive prune!
    const listRes = await handleRuntimeLogCoreRequest(h.state, new Request("https://inventory-core.internal/runtime-logs/list?source=ANDROID"));
    assert.equal(listRes.status, 200);
    assert.ok(h.db.prepare("SELECT log_id FROM runtime_log_buffer WHERE log_id=?").get(r2LauncherOld), "prune must never drop an R2-indexed Launcher row");

    // Retention at 2027-01-02 (48 days after 2026-11-15): INFO (>30d) eligible, ERROR (<90d) kept, held/quarantined/pending excluded!
    const retRes = await handleRuntimeLogCoreRequest(h.state, new Request("https://inventory-core.internal/runtime-logs/r2-retention-candidates?now=2027-01-02T00:00:00.000Z"));
    assert.equal(retRes.status, 200);
    const retBody = await retRes.json();
    const eligibleIds = retBody.items.map((item) => item.log_id);
    assert.equal(eligibleIds.includes(infoOld), true, "INFO > 30d is eligible");
    assert.equal(eligibleIds.includes(errOld), false, "ERROR < 90d is retained");
    assert.equal(eligibleIds.includes(heldOld), false, "retention_hold=1 is protected");
    assert.equal(eligibleIds.includes(quarantinedOld), false, "QUARANTINED migration item is protected");
    assert.equal(eligibleIds.includes(pendingOld), false, "PENDING row is protected");
  });
}
