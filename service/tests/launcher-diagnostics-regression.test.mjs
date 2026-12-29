import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("./") && !specifier.endsWith(".ts") && !specifier.endsWith(".mjs") && !specifier.endsWith(".js")) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { resolveLauncherArchiveTimestamp } = await import("../src/runtime-logs.ts");
const { handleLauncherDiagnosticLog } = await import("../src/launcher-diagnostics.ts");

test("L2: Launcher archive date matches between initial upload and backfill, and falls back to server VN date on unverified/wrong clock", () => {
  const receivedAt = "2026-12-24T05:45:00.000Z"; // 2026-12-24 12:45 VN
  // 1. Valid trusted date within window
  const d1 = resolveLauncherArchiveTimestamp(
    { date: "2026-12-24", archive_date_vn: "2026-12-24", event_time_unverified: false },
    "2026-12-24T05:40:00.000Z",
    receivedAt,
  );
  assert.equal(d1.toISOString(), "2026-12-24T05:00:00.000Z");

  // 2. Wrong device clock (year 2020) without archive_date_vn -> uses server received VN date
  const d2 = resolveLauncherArchiveTimestamp(
    { date: "2020-01-01", event_time_unverified: false },
    "2020-01-01T00:00:00.000Z",
    receivedAt,
  );
  assert.equal(d2.toISOString(), "2026-12-24T05:00:00.000Z");

  // 3. Explicitly unverified clock -> uses server received VN date
  const d3 = resolveLauncherArchiveTimestamp(
    { date: "2026-12-23", clock_verified: false },
    "2026-12-23T05:00:00.000Z",
    receivedAt,
  );
  assert.equal(d3.toISOString(), "2026-12-24T05:00:00.000Z");

  // 4. First upload and backfill with persisted archive_date_vn always pick the exact same VN day
  const dInitial = resolveLauncherArchiveTimestamp(
    { date: "2020-05-05", archive_date_vn: "2026-12-24", event_time_unverified: true },
    receivedAt,
    receivedAt,
  );
  const dBackfill = resolveLauncherArchiveTimestamp(
    { date: "2020-05-05", archive_date_vn: "2026-12-24", event_time_unverified: true },
    "2026-12-26T00:00:00.000Z",
    "2026-12-26T00:00:00.000Z",
  );
  assert.equal(dInitial.toISOString(), dBackfill.toISOString());
});

test("L2/L3: Launcher diagnostic ingest redacts secrets/PII and marks wrong-clock bundles unverified", async () => {
  const deviceKey = "a".repeat(64);
  const captured = [];
  const fakeEnv = {
    APP_ENV: "beta",
    LAUNCHER_LOGS_FOLDER_ID: "1AbCdEfGhIjKlMnOpQrStUvWxYz",
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url, init) => {
          const u = new URL(url);
          if (u.pathname === "/pda-registry/status") {
            return new Response(JSON.stringify({ registered: true }), { status: 200 });
          }
          if (u.pathname === "/runtime-logs/upsert") {
            const body = JSON.parse(init.body);
            captured.push(body);
            return new Response(JSON.stringify({
              file: { log_id: "local_" + "1".repeat(32), size_bytes: body.content.length },
            }), { status: 200 });
          }
          if (u.pathname === "/runtime-logs/mark-drive") {
            return new Response(JSON.stringify({ status: "marked", committed: true }), { status: 200 });
          }
          if (u.pathname === "/runtime-logs/launcher-folder") {
            return new Response(JSON.stringify({ folder_id: "1AbCdEfGhIjKlMnOpQrStUvWxYz" }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }),
    },
  };

  const req = new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-supra-launcher-log-version": "1",
    },
    body: JSON.stringify({
      schema: "supra-launcher-log-v1",
      reason: "manual_diagnostic_upload",
      generated_at: "2019-01-01T00:00:00.000Z",
      bundle_id: "b".repeat(32),
      boundary_id: `launcher:${deviceKey.slice(0, 16)}:2019-01-01:manual`,
      device: {
        device_key: deviceKey,
        package: "vn.supra.pdalauncher",
        model: "NLS-MT90",
        version_name: "0.4.15",
        version_code: 415,
      },
      payload: {
        date: "2019-01-01",
        clock_verified: false,
        upload_window: "manual",
        summary: {
          password: "secret-password-123",
          otp: "654321",
          employee_code: "NV999",
          full_name: "Nguyen Van A",
          authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
          ok_metric: 42,
        },
        events: [
          {
            type: "operational_event",
            action: "sync",
            token: "tok-secret-999",
            detail: "Bearer abcdefghijklmnop12345678",
          },
        ],
      },
    }),
  });

  const res = await handleLauncherDiagnosticLog(req, fakeEnv);
  const resText = res ? await res.text() : "null";
  assert.ok(res && (res.status === 200 || res.status === 202), `unexpected status=${res?.status} body=${resText}`);
  assert.equal(captured.length, 1);
  const stored = JSON.parse(captured[0].content);
  assert.equal(stored.payload.event_time_unverified, true);
  assert.match(stored.payload.archive_date_vn, /^20\d{2}-\d{2}-\d{2}$/);
  assert.notEqual(stored.payload.archive_date_vn, "2019-01-01");
  const rawStored = captured[0].content;
  assert.ok(!rawStored.includes("secret-password-123"), "password leaked");
  assert.ok(!rawStored.includes("654321"), "otp leaked");
  assert.ok(!rawStored.includes("NV999"), "employee_code leaked");
  assert.ok(!rawStored.includes("Nguyen Van A"), "full_name leaked");
  assert.ok(!rawStored.includes("tok-secret-999"), "token leaked");
  assert.ok(!rawStored.includes("abcdefghijklmnop12345678"), "bearer token leaked");
  assert.equal(stored.payload.summary.ok_metric, 42);
});

test("L2/L3: delayed verified log keeps original VN day, future/legacy unverified falls back to server VN day, and free-text detail/reason secrets are redacted", async () => {
  // 1. Delayed verified past log (3 days old, clock_verified=true) keeps its verified VN date
  const receivedAt = "2026-12-24T05:45:00.000Z";
  const delayedVerified = resolveLauncherArchiveTimestamp(
    { date: "2026-12-21", clock_verified: true, event_time_unverified: false },
    "2026-12-21T05:00:00.000Z",
    receivedAt,
  );
  assert.equal(delayedVerified.toISOString(), "2026-12-21T05:00:00.000Z");

  // 2. Future-skewed date even with clock_verified=true falls back to server VN receive date
  const futureSkew = resolveLauncherArchiveTimestamp(
    { date: "2027-01-10", clock_verified: true, event_time_unverified: false },
    "2027-01-10T05:00:00.000Z",
    receivedAt,
  );
  assert.equal(futureSkew.toISOString(), "2026-12-24T05:00:00.000Z");

  // 3. Legacy bundle missing clock_verified falls back to server VN receive date
  const legacyNoProof = resolveLauncherArchiveTimestamp(
    { date: "2026-12-22" },
    "2026-12-22T05:00:00.000Z",
    receivedAt,
  );
  assert.equal(legacyNoProof.toISOString(), "2026-12-24T05:00:00.000Z");

  // 4. Free-text detail & envelope reason with inline OTP/password/MNV/name/hex are redacted
  const deviceKey = "c".repeat(64);
  const captured = [];
  const fakeEnv = {
    APP_ENV: "beta",
    LAUNCHER_LOGS_FOLDER_ID: "1AbCdEfGhIjKlMnOpQrStUvWxYz",
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url, init) => {
          const u = new URL(url);
          if (u.pathname === "/pda-registry/status") return new Response(JSON.stringify({ registered: true }), { status: 200 });
          if (u.pathname === "/runtime-logs/upsert") {
            const body = JSON.parse(init.body);
            captured.push(body);
            return new Response(JSON.stringify({ file: { log_id: "local_" + "2".repeat(32), size_bytes: body.content.length } }), { status: 200 });
          }
          if (u.pathname === "/runtime-logs/mark-drive") return new Response(JSON.stringify({ status: "marked", committed: true }), { status: 200 });
          if (u.pathname === "/runtime-logs/launcher-folder") return new Response(JSON.stringify({ folder_id: "1AbCdEfGhIjKlMnOpQrStUvWxYz" }), { status: 200 });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }),
    },
  };
  const req = new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
    method: "POST",
    headers: { "content-type": "application/json", "x-supra-launcher-log-version": "1" },
    body: JSON.stringify({
      schema: "supra-launcher-log-v1",
      reason: "fail otp=778899 NV88776",
      generated_at: "2026-12-24T05:45:00.000Z",
      bundle_id: "d".repeat(32),
      boundary_id: `launcher:${deviceKey.slice(0, 16)}:2026-12-24:manual`,
      device: { device_key: deviceKey, package: "vn.supra.pdalauncher", model: "DT50", version_name: "0.4.15", version_code: 415 },
      payload: {
        date: "2026-12-24",
        upload_window: "manual",
        summary: { count: 1 },
        events: [{
          ts: "2026-12-24T05:40:00.000Z",
          event: "op_err",
          data: {
            detail: "mật khẩu=MySecret99 otp 445566 mnv=NV12345 full_name=TranVanB token=abc1234567890",
          },
        }],
      },
    }),
  });
  const res = await handleLauncherDiagnosticLog(req, fakeEnv);
  assert.ok(res && (res.status === 200 || res.status === 202));
  const rawStored = captured[0].content;
  const stored = JSON.parse(rawStored);
  // Missing clock_verified -> treated as unverified
  assert.equal(stored.payload.event_time_unverified, true);
  assert.ok(!rawStored.includes("778899"), "reason otp leaked");
  assert.ok(!rawStored.includes("NV88776"), "reason MNV leaked");
  assert.ok(!rawStored.includes("MySecret99"), "detail password leaked");
  assert.ok(!rawStored.includes("445566"), "detail otp leaked");
  assert.ok(!rawStored.includes("NV12345"), "detail MNV leaked");
  assert.ok(!rawStored.includes("TranVanB"), "detail name leaked");
  assert.ok(!rawStored.includes("abc1234567890"), "detail token leaked");
});

test("Pack2 B: real DO SQLite buffer handles auto->manual/post-OTA/unverified-clock retries idempotently, rejects real collisions with 409 (not 502), preserves Web/Inventory integrity, and returns DRIVE_SYNCED receipt", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { initializeRuntimeLogSchema, handleRuntimeLogCoreRequest } = await import("../src/runtime-logs-core.ts");

  const db = new DatabaseSync(":memory:");
  const state = {
    storage: {
      sql: {
        exec(query, ...args) {
          const stmt = db.prepare(query);
          const trimmed = query.trim().toUpperCase();
          if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA") || /\bRETURNING\b/i.test(query)) {
            const rows = stmt.all(...args);
            return { toArray: () => rows };
          }
          stmt.run(...args);
          return { toArray: () => [] };
        },
      },
    },
  };
  initializeRuntimeLogSchema(state);

  const deviceKey = "e".repeat(64);
  const bundleId = "f".repeat(32);
  const env = {
    APP_ENV: "beta",
    LAUNCHER_LOGS_FOLDER_ID: "1AbCdEfGhIjKlMnOpQrStUvWxYz",
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url, init) => {
          const u = new URL(url);
          if (u.pathname === "/pda-registry/status") {
            return new Response(JSON.stringify({ registered: u.searchParams.get("device_key") === deviceKey }), { status: 200 });
          }
          const req = new Request(url, init);
          const handled = await handleRuntimeLogCoreRequest(state, req);
          return handled || new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        },
      }),
    },
  };

  const makeReq = (overrides = {}) => new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
    method: "POST",
    headers: { "content-type": "application/json", "x-supra-launcher-log-version": "1" },
    body: JSON.stringify({
      schema: "supra-launcher-log-v1",
      reason: overrides.reason || "launcher_daily_diagnostic",
      generated_at: overrides.generated_at || "2026-12-23T05:30:00.000Z",
      bundle_id: overrides.bundle_id || bundleId,
      boundary_id: `launcher:${deviceKey.slice(0, 16)}:2026-12-23:s1230`,
      device: {
        device_key: deviceKey,
        package: "vn.supra.pdalauncher",
        model: "NLS-MT90",
        version_name: overrides.version_name || "0.4.14",
        version_code: overrides.version_code || 414,
      },
      payload: {
        date: "2026-12-23",
        upload_window: overrides.upload_window || "12:42 Asia/Ho_Chi_Minh",
        summary: { event_count_uploaded: 1, dropped_sample_count: overrides.dropped || 0 },
        events: overrides.events || [{ ts: "2026-12-23T05:30:00.000Z", event: "process_start", data: { ok: true } }],
      },
    }),
  });

  // 1. First upload (auto, pre-OTA 0.4.14, missing clock_verified -> Drive OAuth unconfigured -> 202 BUFFERED)
  const r1 = await handleLauncherDiagnosticLog(makeReq(), env);
  assert.equal(r1.status, 202);
  const b1 = await r1.json();
  assert.equal(b1.status, "BUFFERED");
  assert.equal(b1.archived, false);

  // Rate limit within 30s -> 429
  const rLimit = await handleLauncherDiagnosticLog(makeReq(), env);
  assert.equal(rLimit.status, 429);

  // Check status receipt -> BUFFERED
  const st1 = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${deviceKey}&bundle_id=${bundleId}`),
    env,
  );
  assert.equal(st1.status, 200);
  assert.deepEqual(await st1.json(), {
    status: "BUFFERED",
    archived: false,
    content_verified: false,
    client_hash_supplied: false,
    stored_hash_present: false,
    content_hash_state: "MISSING_STORED_HASH",
    drive_evidence: "PENDING",
  });

  // 2. Direct upsert replay with manual reason, manual window, post-OTA 0.4.15, different generated_at -> idempotent 200 (NOT 409!)
  const replayEnvelope = {
    format: "supra-inventory-runtime-log-v2",
    schema_version: 2,
    bundle_id: bundleId,
    boundary_id: `launcher:${deviceKey.slice(0, 16)}:2026-12-23:s1230`,
    generated_at: "2026-12-24T12:00:00.000Z",
    received_at: "2026-12-24T12:00:01.000Z",
    source: "ANDROID",
    severity: "INFO",
    reason: "manual_diagnostic_upload",
    actor: { user_id: "launcher-system", employee_code: null, display_name: "SUPRA PDA Launcher", role: "LAUNCHER" },
    device: { device_key: deviceKey, package: "vn.supra.pdalauncher", version_name: "0.4.15", version_code: 415 },
    payload: {
      schema: "supra-launcher-log-v1",
      date: "2026-12-23",
      archive_date_vn: "2026-12-24",
      event_time_unverified: true,
      upload_window: "manual",
      summary: { event_count_uploaded: 1, dropped_sample_count: 5 },
      events: [{ ts: "2026-12-23T05:30:00.000Z", event: "process_start", data: { ok: true } }],
    },
  };
  const replayRes = await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/upsert", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      filename: "manual_android_launcher-eeeeeeeeeeeeeeee_20261224_190000_ffffffffffff.json",
      source: "ANDROID",
      severity: "INFO",
      generated_at: replayEnvelope.generated_at,
      received_at: replayEnvelope.received_at,
      content: JSON.stringify(replayEnvelope, null, 2),
      bundle_id: bundleId,
    }),
  }));
  assert.equal(replayRes.status, 200);
  const replayJson = await replayRes.json();
  assert.equal(replayJson.idempotent_replay, true);

  // 3. Real collision (different events with same bundle_id) -> 409 RUNTIME_LOG_BUNDLE_ID_CONFLICT (never overwrites!)
  const collisionEnvelope = { ...replayEnvelope, payload: { ...replayEnvelope.payload, events: [{ ts: "2026-12-23T05:30:00.000Z", event: "tampered" }] } };
  const colRes = await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/upsert", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      filename: "manual_android_launcher-eeeeeeeeeeeeeeee_20261224_190001_ffffffffffff.json",
      source: "ANDROID",
      severity: "INFO",
      generated_at: collisionEnvelope.generated_at,
      received_at: collisionEnvelope.received_at,
      content: JSON.stringify(collisionEnvelope, null, 2),
      bundle_id: bundleId,
    }),
  }));
  assert.equal(colRes.status, 409);
  assert.equal((await colRes.json()).error, "RUNTIME_LOG_BUNDLE_ID_CONFLICT");

  // 4. Mark Drive synced -> receipt returns DRIVE_SYNCED
  const row = db.prepare("SELECT log_id FROM runtime_log_buffer WHERE bundle_id=?").get(bundleId);
  await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/mark-drive", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ log_id: row.log_id, drive_file_id: "drive-file-123456" }),
  }));
  const st2 = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${deviceKey}&bundle_id=${bundleId}`),
    env,
  );
  assert.equal(st2.status, 200);
  assert.deepEqual(await st2.json(), {
    status: "DRIVE_SYNCED",
    archived: true,
    content_verified: false,
    client_hash_supplied: false,
    stored_hash_present: false,
    content_hash_state: "MISSING_STORED_HASH",
    drive_evidence: "DRIVE_SYNCED",
  });

  // 5. Non-Launcher WEB log integrity is NOT relaxed
  const webBundle = "9".repeat(32);
  const web1 = { source: "WEB", reason: "manual", actor: { user_id: "admin:1" }, payload: { a: 1 } };
  const webUp1 = await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/upsert", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      filename: "manual_web_admin1_20261224_190000_999999999999.json",
      source: "WEB",
      severity: "INFO",
      generated_at: "2026-12-24T12:00:00.000Z",
      received_at: "2026-12-24T12:00:00.000Z",
      content: JSON.stringify(web1),
      bundle_id: webBundle,
    }),
  }));
  assert.equal(webUp1.status, 200);
  const web2 = { source: "WEB", reason: "scheduled", actor: { user_id: "admin:1" }, payload: { a: 1 } };
  const webUp2 = await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/upsert", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      filename: "scheduled_web_admin1_20261224_190001_999999999999.json",
      source: "WEB",
      severity: "INFO",
      generated_at: "2026-12-24T12:00:00.000Z",
      received_at: "2026-12-24T12:00:01.000Z",
      content: JSON.stringify(web2),
      bundle_id: webBundle,
    }),
  }));
  assert.equal(webUp2.status, 409);

  // 6. Launcher endpoint maps buffer conflict to 409 LAUNCHER_LOG_BUNDLE_CONFLICT (never 502 or raw exception)
  const dev2 = "d".repeat(64);
  const conflictEnv = {
    APP_ENV: "beta",
    LAUNCHER_LOGS_FOLDER_ID: "1AbCdEfGhIjKlMnOpQrStUvWxYz",
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url) => {
          const u = new URL(url);
          if (u.pathname === "/pda-registry/status") return new Response(JSON.stringify({ registered: true }), { status: 200 });
          if (u.pathname === "/runtime-logs/upsert") return new Response(JSON.stringify({ error: "RUNTIME_LOG_BUNDLE_ID_CONFLICT" }), { status: 409 });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }),
    },
  };
  const rCol = await handleLauncherDiagnosticLog(new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
    method: "POST",
    headers: { "content-type": "application/json", "x-supra-launcher-log-version": "1" },
    body: JSON.stringify({
      schema: "supra-launcher-log-v1",
      reason: "manual_diagnostic_upload",
      generated_at: "2026-12-24T12:00:00.000Z",
      bundle_id: "1".repeat(32),
      boundary_id: `launcher:${dev2.slice(0, 16)}:2026-12-24:s1230`,
      device: { device_key: dev2, package: "vn.supra.pdalauncher", version_name: "0.4.15", version_code: 415 },
      payload: { date: "2026-12-24", upload_window: "manual", summary: {}, events: [] },
    }),
  }), conflictEnv);
  assert.equal(rCol.status, 409);
  const rColBody = await rCol.json();
  assert.equal(rColBody.error, "LAUNCHER_LOG_BUNDLE_CONFLICT");
  assert.equal(rColBody.message, undefined, "must not expose raw internal exception message");

  // 7. Content-verified receipt: A with content_sha256 stored; matching hash verifies true,
  //    colliding file B (same bundle_id, different content_sha256) gets 409 LAUNCHER_LOG_CONTENT_MISMATCH.
  const dev3 = "8".repeat(64);
  const bundle3 = "a".repeat(32);
  const hashA = "1".repeat(64);
  const hashB = "2".repeat(64);
  const env3 = {
    ...env,
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url, init) => {
          const u = new URL(url);
          if (u.pathname === "/pda-registry/status") {
            return new Response(JSON.stringify({ registered: u.searchParams.get("device_key") === dev3 }), { status: 200 });
          }
          const handled = await handleRuntimeLogCoreRequest(state, new Request(url, init));
          return handled || new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        },
      }),
    },
  };
  const upA = await handleLauncherDiagnosticLog(new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
    method: "POST",
    headers: { "content-type": "application/json", "x-supra-launcher-log-version": "1" },
    body: JSON.stringify({
      schema: "supra-launcher-log-v1",
      reason: "manual_diagnostic_upload",
      generated_at: "2026-12-24T12:00:00.000Z",
      bundle_id: bundle3,
      content_sha256: hashA,
      boundary_id: `launcher:${dev3.slice(0, 16)}:2026-12-24:s1230`,
      device: { device_key: dev3, package: "vn.supra.pdalauncher", version_name: "0.4.15", version_code: 415 },
      payload: { date: "2026-12-24", upload_window: "manual", summary: {}, events: [{ ts: "2026-12-24T05:30:00.000Z", event: "alpha" }] },
    }),
  }), env3);
  assert.equal(upA.status, 202);
  const row3 = db.prepare("SELECT log_id FROM runtime_log_buffer WHERE bundle_id=?").get(bundle3);
  await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/mark-drive", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ log_id: row3.log_id, drive_file_id: "drive-file-a" }),
  }));
  const stMatch = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${dev3}&bundle_id=${bundle3}&content_sha256=${hashA}`),
    env3,
  );
  assert.equal(stMatch.status, 200);
  assert.deepEqual(await stMatch.json(), {
    status: "DRIVE_SYNCED",
    archived: true,
    content_verified: true,
    client_hash_supplied: true,
    stored_hash_present: true,
    content_hash_state: "MATCHED",
    drive_evidence: "DRIVE_SYNCED",
  });

  const stMismatch = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${dev3}&bundle_id=${bundle3}&content_sha256=${hashB}`),
    env3,
  );
  assert.equal(stMismatch.status, 409);
  const stMismatchBody = await stMismatch.json();
  assert.equal(stMismatchBody.error, "LAUNCHER_LOG_CONTENT_MISMATCH");
  assert.equal(stMismatchBody.archived, false);
  assert.equal(stMismatchBody.content_verified, false);

  db.close();
});
