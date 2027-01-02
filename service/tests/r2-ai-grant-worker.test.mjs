// Behavioral Worker + Core tests for the R2 journal AI-grant lifecycle.
// Worker auth is isolated: ./auth is replaced with a deterministic verifier and the
// Durable Object binding is a real runtime-logs-core handler over node:sqlite.
// Run: node --experimental-transform-types --test service/tests/r2-ai-grant-worker.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";

const TRANSFORM = process.execArgv.includes("--experimental-transform-types")
  || String(process.env.NODE_OPTIONS || "").includes("--experimental-transform-types");

const FROM = "2027-01-01T00:00:00.000Z";
const TO = "2027-01-02T00:00:00.000Z";
const INSIDE = "2027-01-01T05:00:00.000Z";
const OUTSIDE = "2026-12-20T05:00:00.000Z";
const WEB_IDS = [1, 2, 3, 4, 5].map((n) => `local_${n.toString(16).padStart(32, "0")}`);
const ANDROID_ID = `local_${"a".repeat(32)}`;
const OLD_WEB_ID = `local_${"b".repeat(32)}`;
const ALL_IDS = [...WEB_IDS, ANDROID_ID, OLD_WEB_ID];

if (!TRANSFORM) {
  test("R2 AI grant Worker lifecycle tests require --experimental-transform-types", { skip: "run with node --experimental-transform-types --test service/tests/r2-ai-grant-worker.test.mjs" }, () => {});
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

  const USERS = {
    "uid-root-a": { user_id: "root-a", firebase_uid: "uid-root-a", employee_code: "root-a", display_name: "Root A", role: "ROOT", base_role: "ROOT", status: "ACTIVE", web_session_generation: 1 },
    "uid-root-b": { user_id: "root-b", firebase_uid: "uid-root-b", employee_code: "root-b", display_name: "Root B", role: "ROOT", base_role: "ROOT", status: "ACTIVE", web_session_generation: 1 },
    "uid-admin": { user_id: "admin-1", firebase_uid: "uid-admin", employee_code: "admin-1", display_name: "Admin", role: "ADMIN", base_role: "ADMIN", status: "ACTIVE", web_session_generation: 1 },
    "uid-fake-root": { user_id: "fake-root", firebase_uid: "uid-fake-root", employee_code: "fake-root", display_name: "Fake Root", role: "ROOT", base_role: "ADMIN", status: "ACTIVE", web_session_generation: 1 },
  };
  const identities = {
    rootA: { uid: "uid-root-a", sessionChannel: "WEB", sessionGeneration: 1 },
    rootB: { uid: "uid-root-b", sessionChannel: "WEB", sessionGeneration: 1 },
    admin: { uid: "uid-admin", sessionChannel: "WEB", sessionGeneration: 1 },
    fakeRoot: { uid: "uid-fake-root", sessionChannel: "WEB", sessionGeneration: 1 },
  };
  function authHeader(identity) {
    return { authorization: "Bearer stub:" + Buffer.from(JSON.stringify(identity)).toString("base64url") };
  }

  function sha256(text) { return createHash("sha256").update(text).digest("hex"); }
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
  function fresh() {
    const db = new DatabaseSync(":memory:");
    const state = stateFor(db);
    initializeRuntimeLogSchema(state);
    db.exec("CREATE TABLE IF NOT EXISTS audit_log (audit_id TEXT PRIMARY KEY, actor_user_id TEXT, actor_employee_code TEXT, actor_role TEXT, actor_display_name TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const objects = new Map();
    const insert = db.prepare("INSERT INTO runtime_log_buffer(log_id, filename, source, severity, generated_at, received_at, size_bytes, content_text, r2_state, r2_object_key, r2_sha256, device_alias, app_version, shift_code, r2_archived_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    function seed(id, source, receivedAt, marker) {
      const raw = JSON.stringify({ marker, source, id, message: "redacted log body for AI scope test" });
      const body = Buffer.from(raw, "utf8");
      const key = `v2/${source}/${id.slice(6)}.json.gz`;
      objects.set(key, gzipSync(body));
      insert.run(id, `manual_${source.toLowerCase()}_${marker}_20270101_050000_${id.slice(-12)}.json`, source, "INFO", receivedAt, receivedAt, body.byteLength, raw, "ARCHIVE_SYNCED", key, sha256(raw), "dev-1", "vc129", "CA_1", INSIDE);
    }
    WEB_IDS.forEach((id, index) => seed(id, "WEB", INSIDE, `web-${index + 1}`));
    seed(ANDROID_ID, "ANDROID", INSIDE, "android-1");
    seed(OLD_WEB_ID, "WEB", OUTSIDE, "old-web-1");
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
            const request = new Request(url.toString(), init);
            return handleRuntimeLogCoreRequest(state, request);
          },
        }),
      },
    };
    return { db, state, env, objects };
  }

  async function call(env, path, init = {}) {
    const response = await worker.fetch(new Request("https://inventory.test" + path, init), env, { waitUntil() {}, passThroughOnException() {} });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    return { status: response.status, text, body, headers: response.headers };
  }
  function auth(identity, extra = {}) { return { ...authHeader(identity), ...extra }; }
  function jsonHeaders(identity) { return auth(identity, { "content-type": "application/json" }); }
  function grantBody(overrides = {}) {
    return JSON.stringify({ label: "AI reader", sources: ["WEB"], data_from: FROM, data_to: TO, max_records: 50, max_downloads: 2, expires_in_days: 7, ...overrides });
  }
  async function createGrant(env, identity, overrides = {}) {
    return call(env, "/api/root/r2-logs/ai-grant", { method: "POST", headers: jsonHeaders(identity), body: grantBody(overrides) });
  }
  function aiHeaders(token) { return { "x-supra-ai-log-token": token }; }
  function query(params) { return new URLSearchParams(params).toString(); }
  function noSecrets(text, secrets, label) {
    for (const secret of secrets) {
      assert.equal(text.includes(secret), false, `${label} must not expose ${secret.slice(0, 12)}...`);
    }
  }
  function grantAudit(db, grantId) {
    return db.prepare("SELECT * FROM audit_log WHERE target_type=? AND target_id=? ORDER BY created_at, rowid").all("R2_AI_LOG_GRANT", grantId);
  }
  function readAudit(db, grantId) {
    return db.prepare("SELECT * FROM r2_log_read_audit WHERE capability_id=? ORDER BY rowid").all(grantId);
  }

  test("the runtime schema initializer creates the AI grant table idempotently", () => {
    const db = new DatabaseSync(":memory:");
    const state = stateFor(db);
    initializeRuntimeLogSchema(state);
    initializeRuntimeLogSchema(state);
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='r2_log_ai_grant'").get();
    assert.ok(table, "r2_log_ai_grant is created by initializeRuntimeLogSchema");
    const columns = db.prepare("PRAGMA table_info(r2_log_ai_grant)").all().map((row) => row.name);
    for (const name of ["grant_id", "label", "token_sha256", "actor_id", "sources_json", "data_from", "data_to", "max_records", "max_downloads", "record_count", "download_count", "expires_at", "revoked_at", "rotated_at", "last_used_at", "use_count", "created_at"]) {
      assert.ok(columns.includes(name), `grant column ${name}`);
    }
  });

  test("AI grant admin and R2 reads reject missing session, ADMIN, impersonated ROOT and a mismatched actor", async () => {
    const { env, db } = fresh();
    const noSession = await call(env, "/api/root/r2-logs/ai-grants");
    assert.equal(noSession.status, 401);
    assert.equal(noSession.body.error, "AUTH_REQUIRED");
    const admin = await call(env, "/api/root/r2-logs/ai-grants", { headers: authHeader(identities.admin) });
    assert.equal(admin.status, 403);
    assert.equal(admin.body.error, "FORBIDDEN");
    const fakeRoot = await call(env, "/api/root/r2-logs/ai-grants", { headers: authHeader(identities.fakeRoot) });
    assert.equal(fakeRoot.status, 403);
    assert.equal(fakeRoot.body.error, "ROOT_REQUIRED");
    assert.equal((await createGrant(env, identities.admin)).status, 403);
    assert.equal((await createGrant(env, identities.fakeRoot)).status, 403);
    const rootA = await call(env, "/api/root/r2-logs/ai-grants", { headers: authHeader(identities.rootA) });
    assert.equal(rootA.status, 200);
    const issued = await call(env, "/api/root/r2-logs/capability", { method: "POST", headers: jsonHeaders(identities.rootA), body: "{}" });
    assert.equal(issued.status, 201, issued.text);
    const capability = issued.body.capability;
    assert.match(capability, /^[a-f0-9]{64}$/);
    const listQuery = query({ from: FROM, to: TO, source: "WEB" });
    const wrongActor = await call(env, "/api/root/r2-logs?" + listQuery, { headers: auth(identities.rootB, { "x-supra-log-capability": capability }) });
    assert.equal(wrongActor.status, 403);
    assert.equal(wrongActor.body.error, "CAPABILITY_ACTOR_MISMATCH");
    const adminCapability = await call(env, "/api/root/r2-logs?" + listQuery, { headers: auth(identities.admin, { "x-supra-log-capability": capability }) });
    assert.equal(adminCapability.status, 403);
    const fakeCapability = await call(env, "/api/root/r2-logs?" + listQuery, { headers: auth(identities.fakeRoot, { "x-supra-log-capability": capability }) });
    assert.equal(fakeCapability.status, 403);
    assert.equal(fakeCapability.body.error, "ROOT_REQUIRED");
    const ownerRead = await call(env, "/api/root/r2-logs?" + listQuery, { headers: auth(identities.rootA, { "x-supra-log-capability": capability }) });
    assert.equal(ownerRead.status, 200, ownerRead.text);
    assert.equal(ownerRead.body.records.length, 5);
    const missingToken = await call(env, "/api/ai/r2-logs?" + query({ from: FROM, to: TO, source: "WEB" }));
    assert.equal(missingToken.status, 401);
    assert.equal(missingToken.body.error, "AI_LOG_TOKEN_REQUIRED");
  });

  test("create, list, detail, export, rotate and revoke enforce one-time token, scope and audit without leaking secrets", async () => {
    const { env, db } = fresh();
    const created = await createGrant(env, identities.rootA, { max_records: 80, max_downloads: 3 });
    assert.equal(created.status, 201, created.text);
    const grantId = created.body.grant_id;
    const token = created.body.token;
    assert.match(grantId, /^[a-f0-9-]{36}$/);
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal(created.body.token_once, true);
    assert.equal(created.body.token_header, "x-supra-ai-log-token");
    assert.equal("token_sha256" in created.body, false);
    const tokenHash = sha256(token);
    const secrets = [token, tokenHash, `v2/WEB/${WEB_IDS[0].slice(6)}.json.gz`];
    const rowBefore = db.prepare("SELECT * FROM r2_log_ai_grant WHERE grant_id=?").get(grantId);
    assert.equal(rowBefore.token_sha256, tokenHash);
    assert.equal(JSON.stringify(rowBefore).includes(token), false, "the plaintext token is never stored");
    const createAudit = grantAudit(db, grantId);
    assert.deepEqual(createAudit.map((row) => row.action), ["AI_GRANT_CREATE"]);
    assert.equal(createAudit[0].actor_user_id, "root-a");
    assert.equal(createAudit[0].metadata_json.includes(tokenHash), false);
    assert.equal(createAudit[0].metadata_json.includes(token), false);
    await call(env, "/api/root/r2-logs/ai-grants", { headers: authHeader(identities.rootA) }).then((listed) => {
      assert.equal(listed.status, 200);
      assert.equal(listed.body.grants.length, 1);
      assert.equal(listed.body.grants[0].grant_id, grantId);
      assert.equal("token_sha256" in listed.body.grants[0], false);
      noSecrets(listed.text, secrets, "grant list");
    });
    const listPath = "/api/ai/r2-logs?";
    const seen = [];
    let cursor = "";
    let lastUsed = 0;
    for (;;) {
      const params = { from: FROM, to: TO, source: "WEB", limit: "2" };
      if (cursor) params.cursor = cursor;
      const page = await call(env, listPath + query(params), { headers: aiHeaders(token) });
      assert.equal(page.status, 200, page.text);
      noSecrets(page.text, secrets, "AI list page");
      for (const record of page.body.records) {
        assert.equal("object_key" in record, false, "AI list never returns the bucket key");
        seen.push(record.id);
      }
      lastUsed = page.body.used_records;
      if (!page.body.cursor) break;
      assert.match(page.body.cursor, /^k1:/);
      cursor = page.body.cursor;
    }
    const expectedOrder = [...WEB_IDS].sort().reverse();
    assert.deepEqual(seen, expectedOrder, "every in-scope record is listed once, newest first");
    assert.equal(lastUsed, 5);
    const listAudits = readAudit(db, grantId).filter((row) => row.action === "LIST");
    assert.equal(listAudits.length, 3);
    assert.equal(listAudits.reduce((sum, row) => sum + Number(row.record_count), 0), 5);
    const detailId = expectedOrder[1];
    const detail = await call(env, `/api/ai/r2-logs/${detailId}`, { headers: aiHeaders(token) });
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.body.id, detailId);
    assert.equal("object_key" in detail.body, false);
    assert.equal(typeof detail.body.marker, "string");
    assert.equal((await call(env, `/api/ai/r2-logs/${ANDROID_ID}`, { headers: aiHeaders(token) })).status, 404);
    assert.equal((await call(env, `/api/ai/r2-logs/${OLD_WEB_ID}`, { headers: aiHeaders(token) })).status, 404);
    const readAudits = readAudit(db, grantId).filter((row) => row.action === "READ");
    assert.equal(readAudits.length, 1);
    assert.equal(readAudits[0].actor_id, grantId);
    const exportBody = JSON.stringify({ from: FROM, to: TO, source: "WEB" });
    const exported = await call(env, "/api/ai/r2-logs/export", { method: "POST", headers: { ...aiHeaders(token), "content-type": "application/json" }, body: exportBody });
    assert.equal(exported.status, 201, exported.text);
    const exportId = exported.body.export_id;
    assert.equal(exported.body.complete, true);
    assert.equal(exported.body.selected_records.length, 5);
    assert.equal(exported.body.manifest_url.includes(exportId), true);
    noSecrets(exported.text, secrets, "AI export manifest");
    for (const record of exported.body.selected_records) assert.equal("object_key" in record, false);
    const manifest = await call(env, `/api/ai/r2-logs/export/${exportId}`, { headers: aiHeaders(token) });
    assert.equal(manifest.status, 200, manifest.text);
    assert.equal(manifest.body.manifest.export_id, exportId);
    noSecrets(manifest.text, secrets, "AI stored manifest");
    for (let index = 0; index < exported.body.chunk_count; index += 1) {
      const chunk = await call(env, `/api/ai/r2-logs/export/${exportId}/chunk/${index}`, { headers: aiHeaders(token) });
      assert.equal(chunk.status, 200, chunk.text);
      assert.equal(chunk.body.records.length, 5);
      noSecrets(chunk.text, secrets, "AI export chunk");
      for (const record of chunk.body.records) {
        assert.equal("object_key" in record, false);
        assert.equal(typeof record.body, "string");
        assert.equal(record.body.includes("redacted log body"), true);
      }
    }
    const exportAudits = readAudit(db, grantId).filter((row) => row.action === "EXPORT");
    assert.equal(exportAudits.length, 1);
    assert.equal(exportAudits[0].export_id, exportId);
    assert.equal(Number(exportAudits[0].record_count), 5);
    const rotated = await call(env, `/api/root/r2-logs/ai-grant/${grantId}/rotate`, { method: "POST", headers: jsonHeaders(identities.rootA), body: JSON.stringify({ expires_in_days: 7 }) });
    assert.equal(rotated.status, 200, rotated.text);
    const newToken = rotated.body.token;
    assert.notEqual(newToken, token);
    assert.equal(rotated.body.token_once, true);
    assert.equal("token_sha256" in rotated.body, false);
    assert.equal((await call(env, listPath + query({ from: FROM, to: TO, source: "WEB" }), { headers: aiHeaders(token) })).status, 403);
    assert.equal((await call(env, `/api/ai/r2-logs/export/${exportId}`, { headers: aiHeaders(newToken) })).status, 403, "rotation revokes the old export");
    assert.equal((await call(env, listPath + query({ from: FROM, to: TO, source: "WEB", limit: "2" }), { headers: aiHeaders(newToken) })).status, 200);
    const rowAfterRotate = db.prepare("SELECT * FROM r2_log_ai_grant WHERE grant_id=?").get(grantId);
    assert.equal(rowAfterRotate.token_sha256, sha256(newToken));
    assert.equal(db.prepare("SELECT * FROM r2_log_ai_grant WHERE grant_id=?").get(grantId).token_sha256.includes(token), false);
    const revoked = await call(env, `/api/root/r2-logs/ai-grant/${grantId}/revoke`, { method: "POST", headers: jsonHeaders(identities.rootA), body: JSON.stringify({ reason: "owner test revoke" }) });
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal(revoked.body.revoked, true);
    assert.equal((await call(env, listPath + query({ from: FROM, to: TO, source: "WEB" }), { headers: aiHeaders(newToken) })).status, 403);
    assert.equal((await call(env, `/api/ai/r2-logs/export/${exportId}`, { headers: aiHeaders(newToken) })).status, 403, "revocation blocks the old export");
    assert.equal((await call(env, `/api/ai/r2-logs/export/${exportId}/chunk/0`, { headers: aiHeaders(newToken) })).status, 403);
    const again = await call(env, `/api/root/r2-logs/ai-grant/${grantId}/revoke`, { method: "POST", headers: jsonHeaders(identities.rootA), body: JSON.stringify({ reason: "again" }) });
    assert.equal(again.status, 404);
    const listedAfter = await call(env, "/api/root/r2-logs/ai-grants", { headers: authHeader(identities.rootA) });
    assert.equal(listedAfter.body.grants[0].status, "REVOKED");
    const lifecycle = grantAudit(db, grantId).map((row) => row.action);
    assert.deepEqual(lifecycle, ["AI_GRANT_CREATE", "AI_GRANT_ROTATE", "AI_GRANT_REVOKE"], "create, rotate and revoke each have one audit row");
    for (const row of grantAudit(db, grantId)) {
      assert.equal(row.actor_user_id, "root-a");
      assert.equal(row.target_type, "R2_AI_LOG_GRANT");
      assert.equal(row.metadata_json.includes(tokenHash), false);
      assert.equal(row.metadata_json.includes(sha256(newToken)), false);
    }
    assert.equal(readAudit(db, grantId).filter((row) => ["LIST", "READ", "EXPORT"].includes(row.action)).length, 6);
    noSecrets(JSON.stringify(grantAudit(db, grantId)), secrets, "grant audit rows");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM r2_log_read_audit WHERE capability_id=?").get(grantId).n, 6);
  });

  test("sources, data window, record budget, concurrent reads, download quota and expiry deny only what the grant forbids", async () => {
    const { env, db } = fresh();
    const scoped = await createGrant(env, identities.rootA, { sources: ["ANDROID"], max_records: 20, max_downloads: 2 });
    assert.equal(scoped.status, 201, scoped.text);
    const scopedToken = scoped.body.token;
    const wrongSource = await call(env, "/api/ai/r2-logs?" + query({ from: FROM, to: TO, source: "WEB" }), { headers: aiHeaders(scopedToken) });
    assert.equal(wrongSource.status, 403);
    assert.equal(wrongSource.body.error, "AI_GRANT_SOURCE_FORBIDDEN");
    const wrongWindow = await call(env, "/api/ai/r2-logs?" + query({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z", source: "ANDROID" }), { headers: aiHeaders(scopedToken) });
    assert.equal(wrongWindow.status, 403);
    assert.equal(wrongWindow.body.error, "AI_GRANT_WINDOW_FORBIDDEN");
    const tooLong = await call(env, "/api/ai/r2-logs?" + query({ from: "2026-12-01T00:00:00.000Z", to: "2027-01-10T00:00:00.000Z", source: "ANDROID" }), { headers: aiHeaders(scopedToken) });
    assert.equal(tooLong.status, 403);
    assert.equal(tooLong.body.error, "AI_GRANT_WINDOW_FORBIDDEN");
    const androidPage = await call(env, "/api/ai/r2-logs?" + query({ from: FROM, to: TO, source: "ANDROID", limit: "1" }), { headers: aiHeaders(scopedToken) });
    assert.equal(androidPage.status, 200, androidPage.text);
    assert.deepEqual(androidPage.body.records.map((record) => record.id), [ANDROID_ID]);
    assert.equal((await call(env, `/api/ai/r2-logs/${WEB_IDS[0]}`, { headers: aiHeaders(scopedToken) })).status, 404);
    const budgetGrant = await createGrant(env, identities.rootA, { label: "Budget reader", max_records: 3, max_downloads: 2 });
    assert.equal(budgetGrant.status, 201, budgetGrant.text);
    const budgetToken = budgetGrant.body.token;
    const budgetPath = "/api/ai/r2-logs?" + query({ from: FROM, to: TO, source: "WEB", limit: "2" });
    const parallel = await Promise.all([
      call(env, budgetPath, { headers: aiHeaders(budgetToken) }),
      call(env, budgetPath, { headers: aiHeaders(budgetToken) }),
    ]);
    const statuses = parallel.map((result) => result.status).sort();
    assert.deepEqual(statuses, [200, 403], "two concurrent requests cannot both spend past the cumulative record budget");
    const accepted = parallel.find((result) => result.status === 200);
    assert.equal(accepted.body.records.length, 2);
    assert.equal(parallel.find((result) => result.status === 403).body.error, "AI_GRANT_BUDGET_EXHAUSTED");
    assert.equal(db.prepare("SELECT record_count FROM r2_log_ai_grant WHERE grant_id=?").get(budgetGrant.body.grant_id).record_count, 2);
    const quotaGrant = await createGrant(env, identities.rootA, { label: "Quota reader", max_records: 60, max_downloads: 1 });
    assert.equal(quotaGrant.status, 201, quotaGrant.text);
    const quotaToken = quotaGrant.body.token;
    const firstExport = await call(env, "/api/ai/r2-logs/export", { method: "POST", headers: { ...aiHeaders(quotaToken), "content-type": "application/json" }, body: JSON.stringify({ from: FROM, to: TO, source: "WEB" }) });
    assert.equal(firstExport.status, 201, firstExport.text);
    const secondExport = await call(env, "/api/ai/r2-logs/export", { method: "POST", headers: { ...aiHeaders(quotaToken), "content-type": "application/json" }, body: JSON.stringify({ from: FROM, to: TO, source: "WEB" }) });
    assert.equal(secondExport.status, 403, secondExport.text);
    assert.equal(secondExport.body.error, "AI_GRANT_DOWNLOAD_QUOTA_EXHAUSTED");
    const expiring = await createGrant(env, identities.rootA, { label: "Expiring reader", max_records: 40, max_downloads: 2 });
    assert.equal(expiring.status, 201, expiring.text);
    const expiringToken = expiring.body.token;
    const expiringExport = await call(env, "/api/ai/r2-logs/export", { method: "POST", headers: { ...aiHeaders(expiringToken), "content-type": "application/json" }, body: JSON.stringify({ from: FROM, to: TO, source: "WEB" }) });
    assert.equal(expiringExport.status, 201, expiringExport.text);
    db.prepare("UPDATE r2_log_ai_grant SET expires_at=? WHERE grant_id=?").run("2020-01-01T00:00:00.000Z", expiring.body.grant_id);
    assert.equal((await call(env, "/api/ai/r2-logs?" + query({ from: FROM, to: TO, source: "WEB" }), { headers: aiHeaders(expiringToken) })).status, 403);
    assert.equal((await call(env, `/api/ai/r2-logs/export/${expiringExport.body.export_id}`, { headers: aiHeaders(expiringToken) })).status, 403);
  });
}
