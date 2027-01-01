import test from "node:test";
import assert from "node:assert/strict";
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
    body: JSON.stringify(({
      schema: "supra-launcher-log-v1",
      reason: "manual_diagnostic_upload",
      generated_at: "2019-01-01T00:00:00.000Z",
      bundle_id: "b".repeat(32),
      content_sha256: "6".repeat(64),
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
    })),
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
    body: JSON.stringify(({
      schema: "supra-launcher-log-v1",
      reason: "fail otp=778899 NV88776",
      generated_at: "2026-12-24T05:45:00.000Z",
      bundle_id: "d".repeat(32),
      content_sha256: "6".repeat(64),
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
    })),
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


function launcherBody(overrides = {}) {
  const deviceKey = overrides.deviceKey || "a".repeat(64);
  return {
    schema: "supra-launcher-log-v1",
    reason: overrides.reason || "manual_diagnostic_upload",
    generated_at: overrides.generated_at || "2026-12-23T05:30:00.000Z",
    bundle_id: overrides.bundle_id,
    content_sha256: overrides.content_sha256,
    boundary_id: "launcher:" + deviceKey.slice(0, 16) + ":" + (overrides.date || "2026-12-23") + ":s1230",
    device: {
      device_key: deviceKey,
      package: "vn.supra.pdalauncher",
      model: "NLS-MT90",
      version_name: "0.4.23",
      version_code: 423,
    },
    payload: overrides.payload || {
      date: "2026-12-23",
      clock_verified: true,
      upload_window: "auto",
      summary: { event_count_uploaded: 1, dropped_sample_count: 0 },
      events: [{ ts: "2026-12-23T05:30:00.000Z", event: "process_start", data: { ok: true } }],
    },
  };
}

test("Launcher header negotiation accepts real v1 and enforces strict v2 without downgrade", async () => {
  const deviceKey = "7".repeat(64);
  const fileHash = "5".repeat(64);
  const payload = launcherBody().payload;
  const payloadHash = createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
  const upserts = [];
  const env = {
    APP_ENV: "beta",
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url, init) => {
          const path = new URL(url).pathname;
          if (path === "/pda-registry/status") return new Response('{"registered":true}', { status: 200 });
          if (path === "/runtime-logs/upsert") {
            const body = JSON.parse(init.body);
            upserts.push(body);
            return new Response(JSON.stringify({
              file: { log_id: "local_" + "7".repeat(32), received_at: "2027-01-01T00:00:00.000Z", size_bytes: body.content.length },
            }), { status: 200 });
          }
          return new Response('{"ok":true}', { status: 200 });
        },
      }),
    },
  };
  const send = (version, body) => handleLauncherDiagnosticLog(new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
    method: "POST",
    headers: version === null
      ? { "content-type": "application/json" }
      : { "content-type": "application/json", "x-supra-launcher-log-version": version },
    body: JSON.stringify(body),
  }), env);

  // Missing header: no version negotiation, no core upsert.
  const missing = await send(null, launcherBody({ deviceKey, bundle_id: "1".repeat(64), content_sha256: fileHash }));
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error, "LAUNCHER_LOG_HEADER_REQUIRED");

  // v2 without capability must fail closed, never silently downgrade to v1.
  const noCap = await send("2", launcherBody({ deviceKey, bundle_id: "1".repeat(64), content_sha256: payloadHash }));
  assert.equal(noCap.status, 400);
  assert.equal((await noCap.json()).error, "LAUNCHER_LOG_RECEIPT_V2_CAPABILITY_REQUIRED");

  // v2 with the wrong hash is rejected before any buffer write.
  const badHash = await send("2", {
    ...launcherBody({ deviceKey, bundle_id: "1".repeat(64), content_sha256: "0".repeat(64) }),
    receipt_capabilities: ["archive_receipt_v2"],
  });
  assert.equal(badHash.status, 400);
  assert.equal((await badHash.json()).error, "LAUNCHER_LOG_CONTENT_HASH_MISMATCH");

  // v1 claiming the v2 capability is contradictory.
  const conflict = await send("1", {
    ...launcherBody({ deviceKey, bundle_id: "1".repeat(64), content_sha256: fileHash }),
    receipt_capabilities: ["archive_receipt_v2"],
  });
  assert.equal(conflict.status, 400);
  assert.equal((await conflict.json()).error, "LAUNCHER_LOG_VERSION_CAPABILITY_CONFLICT");
  assert.equal(upserts.length, 0);

  // Real v0.4.23 shape: opaque file hash, no capability, v1 header.
  const v1 = await send("1", launcherBody({ deviceKey, bundle_id: "1".repeat(64), content_sha256: fileHash }));
  assert.equal(v1.status, 202);
  const v1Body = await v1.json();
  assert.deepEqual(v1Body, {
    status: "BUFFERED",
    archived: false,
    durable: true,
    archive_status: "CORE_STAGED",
    bundle_id: "1".repeat(64),
    content_sha256: fileHash,
    r2_evidence: "PENDING",
  });
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].client_content_sha256, fileHash);
  assert.equal(upserts[0].client_payload_hash_verified, false);
  const stored = JSON.parse(upserts[0].content);
  assert.equal(stored.payload.content_sha256, fileHash);
  assert.equal(stored.payload.event_time_unverified, false);
});

test("Pack2 B: real DO SQLite keeps v1 legacy rows, upgrades verified v2 by alias, and returns v2 only after R2 archival", async () => {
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
  const fileHash = "4".repeat(64);
  const bundleId = createHash("sha256").update(deviceKey + "|2026-12-23|s1230|" + fileHash).digest("hex");
  const payload = {
    date: "2026-12-23",
    clock_verified: true,
    upload_window: "auto",
    summary: { event_count_uploaded: 1, dropped_sample_count: 0 },
    events: [{ ts: "2026-12-23T05:30:00.000Z", event: "process_start", data: { ok: true } }],
  };
  const payloadHash = createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
  const env = {
    APP_ENV: "beta",
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url, init) => {
          const u = new URL(url);
          if (u.pathname === "/pda-registry/status") {
            return new Response(JSON.stringify({ registered: u.searchParams.get("device_key") === deviceKey }), { status: 200 });
          }
          const handled = await handleRuntimeLogCoreRequest(state, new Request(url, init));
          return handled || new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        },
      }),
    },
  };
  const post = (version, body) => handleLauncherDiagnosticLog(new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
    method: "POST",
    headers: { "content-type": "application/json", "x-supra-launcher-log-version": version },
    body: JSON.stringify(body),
  }), env);
  const status = (version, hash) => handleLauncherDiagnosticLog(new Request(
    "https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=" + deviceKey + "&bundle_id=" + bundleId + "&content_sha256=" + hash,
    { headers: { "x-supra-launcher-log-version": version } },
  ), env);
  const v1Body = { ...launcherBody({ deviceKey, bundle_id: bundleId, content_sha256: fileHash, payload }) };
  const v2Body = {
    ...launcherBody({ deviceKey, bundle_id: bundleId, content_sha256: payloadHash, payload }),
    receipt_capabilities: ["archive_receipt_v2"],
  };

  const realDateNow = Date.now;
  let fakeNow = Date.parse("2026-12-23T05:30:00.000Z");
  Date.now = () => fakeNow;
  try {
    // 1. Legacy v1 upload: durable buffer without Drive.
    const r1 = await post("1", v1Body);
    assert.equal(r1.status, 202);
    const b1 = await r1.json();
    assert.equal(b1.status, "BUFFERED");
    assert.equal(b1.durable, true);
    let row = db.prepare("SELECT * FROM runtime_log_buffer WHERE bundle_id=?").get(bundleId);
    assert.equal(row.r2_client_content_sha256, fileHash);
    assert.equal(Number(row.r2_client_hash_verified), 0);
    assert.equal(row.r2_actor_id, "launcher-system");
    const originalContent = row.content_text;

    // Rate limit within 30s -> 429.
    const limited = await post("1", v1Body);
    assert.equal(limited.status, 429);

    // v1 status is honest: hash not verified, never DRIVE_SYNCED.
    const stV1 = await status("1", fileHash);
    assert.equal(stV1.status, 200);
    assert.deepEqual(await stV1.json(), {
      status: "BUFFERED", archived: false, content_verified: false,
      client_hash_supplied: true, stored_hash_present: true,
      content_hash_state: "UNCHECKED_CLIENT_HASH", r2_evidence: "PENDING",
    });

    // 2. New client replays the same bundle with a server-verifiable v2 hash.
    fakeNow += 31_000;
    const r2 = await post("2", v2Body);
    assert.equal(r2.status, 202);
    const b2 = await r2.json();
    assert.equal(b2.status, "BUFFERED");
    assert.equal(b2.durable, false);
    assert.equal(b2.content_sha256, payloadHash);
    row = db.prepare("SELECT * FROM runtime_log_buffer WHERE bundle_id=?").get(bundleId);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM runtime_log_buffer WHERE bundle_id=?").get(bundleId).n), 1);
    assert.equal(row.content_text, originalContent, "v1 sealed content must never be rewritten");
    assert.equal(row.r2_client_content_sha256, fileHash);
    assert.equal(Number(row.r2_client_hash_verified), 1);
    assert.equal(row.r2_verified_content_sha256, payloadHash);

    // Legacy hash queries still cannot claim verification; v2 queries can.
    assert.equal((await (await status("1", fileHash)).json()).content_verified, false);
    const legacyProbe = await (await status("2", fileHash)).json();
    assert.equal(legacyProbe.status, "BUFFERED");
    assert.equal(legacyProbe.content_verified, false);
    assert.equal(legacyProbe.content_hash_state, "UNCHECKED_CLIENT_HASH");
    const verifiedBuffered = await (await status("2", payloadHash)).json();
    assert.equal(verifiedBuffered.status, "BUFFERED");
    assert.equal(verifiedBuffered.archived, false);
    assert.equal(verifiedBuffered.content_verified, true);
    assert.equal(verifiedBuffered.content_hash_state, "MATCHED");

    // 3. Real collision (different events, same bundle) stays 409.
    fakeNow += 31_000;
    const tampered = { ...payload, events: [{ ts: "2026-12-23T05:30:00.000Z", event: "tampered" }] };
    const tamperedHash = createHash("sha256").update(JSON.stringify(tampered), "utf8").digest("hex");
    const rCol = await post("2", {
      ...launcherBody({ deviceKey, bundle_id: bundleId, content_sha256: tamperedHash, payload: tampered }),
      receipt_capabilities: ["archive_receipt_v2"],
    });
    assert.equal(rCol.status, 409);
    const rColBody = await rCol.json();
    assert.equal(rColBody.error, "LAUNCHER_LOG_BUNDLE_CONFLICT");
    assert.equal(rColBody.message, undefined);

    // 4. R2 mark uses the immutable stored identity hash; receipts bind the verified hash.
    row = db.prepare("SELECT log_id FROM runtime_log_buffer WHERE bundle_id=?").get(bundleId);
    const mark = await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/mark-r2", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        log_id: row.log_id, source: "ANDROID", actor_id: "launcher-system", bundle_id: bundleId,
        client_content_sha256: fileHash, object_key: "v2/ANDROID/" + bundleId + ".json.gz",
        sha256: "3".repeat(64), compressed_sha256: "9".repeat(64),
      }),
    }));
    assert.equal(mark.status, 200);

    const stAfterV1 = await (await status("1", fileHash)).json();
    assert.equal(stAfterV1.status, "BUFFERED");
    assert.equal(stAfterV1.archived, true);
    assert.equal(stAfterV1.content_verified, false);
    assert.equal(stAfterV1.r2_evidence, "ARCHIVE_SYNCED");
    const legacyHashV2 = await (await status("2", fileHash)).json();
    assert.equal(legacyHashV2.status, "BUFFERED");
    assert.equal(legacyHashV2.content_verified, false);

    const terminalRes = await status("2", payloadHash);
    assert.equal(terminalRes.status, 200);
    const terminal = await terminalRes.json();
    assert.deepEqual({ ...terminal, stored_at: "ISO" }, {
      receipt_version: 2, status: "ARCHIVE_SYNCED", durable: true, archived: true,
      content_verified: true, bundle_id: bundleId, content_sha256: payloadHash,
      receipt_id: row.log_id, stored_at: "ISO",
    });
    assert.match(terminal.stored_at, /^\d{4}-\d{2}-\d{2}T.*Z$/);

    const mismatch = await status("2", "b".repeat(64));
    assert.equal(mismatch.status, 409);
    const mismatchBody = await mismatch.json();
    assert.equal(mismatchBody.error, "LAUNCHER_LOG_CONTENT_MISMATCH");
    assert.equal(mismatchBody.archived, false);
    assert.equal(mismatchBody.content_verified, false);

    // 5. Non-Launcher WEB integrity stays strict.
    const webBundle = "9".repeat(32);
    const web1 = { source: "WEB", reason: "manual", actor: { user_id: "admin:1" }, payload: { a: 1 } };
    const webUp1 = await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/upsert", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        filename: "manual_web_admin1_20261224_190000_999999999999.json",
        source: "WEB", severity: "INFO", generated_at: "2026-12-24T12:00:00.000Z",
        received_at: "2026-12-24T12:00:00.000Z", content: JSON.stringify(web1), bundle_id: webBundle,
      }),
    }));
    assert.equal(webUp1.status, 200);
    const web2 = { source: "WEB", reason: "scheduled", actor: { user_id: "admin:1" }, payload: { a: 1 } };
    const webUp2 = await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/upsert", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        filename: "scheduled_web_admin1_20261224_190001_999999999999.json",
        source: "WEB", severity: "INFO", generated_at: "2026-12-24T12:00:00.000Z",
        received_at: "2026-12-24T12:00:01.000Z", content: JSON.stringify(web2), bundle_id: webBundle,
      }),
    }));
    assert.equal(webUp2.status, 409);

    // 6. Core maps the Launcher conflict to 409 (never a 502/raw exception).
    const dev2 = "d".repeat(64);
    const conflictEnv = {
      APP_ENV: "beta",
      INVENTORY_CORE: {
        idFromName: () => "core-id",
        get: () => ({
          fetch: async (url) => {
            const u = new URL(url);
            if (u.pathname === "/pda-registry/status") return new Response('{"registered":true}', { status: 200 });
            if (u.pathname === "/runtime-logs/upsert") return new Response('{"error":"RUNTIME_LOG_BUNDLE_ID_CONFLICT"}', { status: 409 });
            return new Response('{"ok":true}', { status: 200 });
          },
        }),
      },
    };
    const conflictPayload = { date: "2026-12-24", upload_window: "manual", summary: {}, events: [] };
    const conflictHash = createHash("sha256").update(JSON.stringify(conflictPayload), "utf8").digest("hex");
    const rConflict = await handleLauncherDiagnosticLog(new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supra-launcher-log-version": "2" },
      body: JSON.stringify({
        ...launcherBody({
          deviceKey: dev2, bundle_id: "1".repeat(32), content_sha256: conflictHash,
          date: "2026-12-24", reason: "manual_diagnostic_upload",
          generated_at: "2026-12-24T12:00:00.000Z", payload: conflictPayload,
        }),
        receipt_capabilities: ["archive_receipt_v2"],
      }),
    }), conflictEnv);
    assert.equal(rConflict.status, 409);
    const rConflictBody = await rConflict.json();
    assert.equal(rConflictBody.error, "LAUNCHER_LOG_BUNDLE_CONFLICT");
    assert.equal(rConflictBody.message, undefined);
  } finally {
    Date.now = realDateNow;
    db.close();
  }
});

test("Pack2 C: real DO + R2 v2 upload returns a terminal receipt, v1 never writes R2, and lost R2 stays retryable", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { initializeRuntimeLogSchema, handleRuntimeLogCoreRequest } = await import("../src/runtime-logs-core.ts");
  const { uploadRuntimeLog } = await import("../src/runtime-logs.ts");
  const db = new DatabaseSync(":memory:");
  const state = { storage: { sql: { exec(query, ...args) {
    const stmt = db.prepare(query);
    if (/^\s*(SELECT|PRAGMA)/i.test(query) || /\bRETURNING\b/i.test(query)) return { toArray: () => stmt.all(...args) };
    stmt.run(...args); return { toArray: () => [] };
  } } } };
  initializeRuntimeLogSchema(state);

  const objects = new Map();
  let failPut = false;
  const bucket = {
    async head(key) {
      const o = objects.get(key);
      return o ? { customMetadata: o.customMetadata } : null;
    },
    async put(key, value, opts) {
      if (failPut) throw new Error("R2_UNAVAILABLE");
      if (objects.has(key)) return;
      objects.set(key, { value: new Uint8Array(value), customMetadata: opts.customMetadata });
    },
    async get(key) {
      const o = objects.get(key);
      return o ? { body: new Response(o.value).body } : null;
    },
  };
  const deviceKey = createHash("sha256").update("pack2-c-device").digest("hex");
  const lostDeviceKey = createHash("sha256").update("pack2-c-lost-device").digest("hex");
  const v2DeviceKey = createHash("sha256").update("pack2-c-v2-device").digest("hex");
  const registered = new Set([deviceKey, lostDeviceKey, v2DeviceKey]);
  const env = {
    APP_ENV: "beta",
    R2_LOG_ARCHIVE: bucket,
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url, init) => {
          const u = new URL(url);
          if (u.pathname === "/pda-registry/status") {
            return new Response(JSON.stringify({ registered: registered.has(u.searchParams.get("device_key") || "") }), { status: 200 });
          }
          const handled = await handleRuntimeLogCoreRequest(state, new Request(url, init));
          return handled || new Response('{"error":"not_found"}', { status: 404 });
        },
      }),
    },
  };
  const payload = {
    date: "2026-12-23", clock_verified: true, upload_window: "auto",
    summary: { event_count_uploaded: 1 },
    events: [{ ts: "2026-12-23T05:30:00.000Z", event: "process_start", data: { ok: true } }],
  };
  const payloadHash = createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
  const post = (version, body) => handleLauncherDiagnosticLog(new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
    method: "POST",
    headers: { "content-type": "application/json", "x-supra-launcher-log-version": version },
    body: JSON.stringify(body),
  }), env);
  const status = (version, bundleId, hash, dk = deviceKey) => handleLauncherDiagnosticLog(new Request(
    "https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=" + dk + "&bundle_id=" + bundleId + "&content_sha256=" + hash,
    { headers: { "x-supra-launcher-log-version": version } },
  ), env);

  // 1. Legacy v1 upload uses the core buffer only; no R2 object is written directly.
  const v1Bundle = "1".repeat(64);
  const v1 = await post("1", launcherBody({ deviceKey, bundle_id: v1Bundle, content_sha256: "6".repeat(64), payload }));
  assert.equal(v1.status, 202);
  assert.equal((await v1.json()).archive_status, "CORE_STAGED");
  assert.equal(objects.size, 0);
  let row = db.prepare("SELECT r2_state, r2_client_hash_verified FROM runtime_log_buffer WHERE bundle_id=?").get(v1Bundle);
  assert.equal(row.r2_state, "PENDING");
  assert.equal(Number(row.r2_client_hash_verified), 0);

  // 2. Verified v2 upload archives to the exact R2 key and returns a terminal receipt.
  const v2Bundle = "2".repeat(64);
  const v2 = await post("2", {
    ...launcherBody({ deviceKey: v2DeviceKey, bundle_id: v2Bundle, content_sha256: payloadHash, payload }),
    receipt_capabilities: ["archive_receipt_v2"],
  });
  assert.equal(v2.status, 200);
  const receipt = await v2.json();
  assert.equal(receipt.receipt_version, 2);
  assert.equal(receipt.status, "ARCHIVE_SYNCED");
  assert.equal(receipt.durable, true);
  assert.equal(receipt.archived, true);
  assert.equal(receipt.content_verified, true);
  assert.equal(receipt.bundle_id, v2Bundle);
  assert.equal(receipt.content_sha256, payloadHash);
  assert.match(receipt.receipt_id, /^local_[a-f0-9]{32}$/);
  assert.ok(Number.isFinite(Date.parse(receipt.stored_at)));
  const key = "v2/ANDROID/" + v2Bundle + ".json.gz";
  assert.ok(objects.has(key));
  const stored = db.prepare("SELECT content_text, r2_state, r2_object_key, r2_sha256 FROM runtime_log_buffer WHERE bundle_id=?").get(v2Bundle);
  assert.equal(stored.r2_state, "ARCHIVE_SYNCED");
  assert.equal(stored.r2_object_key, key);
  assert.equal(stored.r2_sha256, createHash("sha256").update(stored.content_text, "utf8").digest("hex"));
  const inflated = await new Response(new Response(objects.get(key).value).body.pipeThrough(new DecompressionStream("gzip"))).text();
  assert.equal(inflated, stored.content_text, "R2 archive must contain the exact sealed record");

  // GET with header 2 returns the same durable terminal receipt.
  const terminal = await (await status("2", v2Bundle, payloadHash, v2DeviceKey)).json();
  assert.equal(terminal.status, "ARCHIVE_SYNCED");
  assert.equal(terminal.receipt_id, receipt.receipt_id);
  assert.ok(Number.isFinite(Date.parse(terminal.stored_at)));
  assert.ok(Number.isFinite(Date.parse(receipt.stored_at)));

  // 3. Worker system checkpoint is a receipt-capable v2 upload archived on intake.
  const checkpointPayload = { format: "d171-server-checkpoint-v1", slot_vn: "1315", day_vn: "20261223" };
  const checkpointHash = createHash("sha256").update(JSON.stringify(checkpointPayload), "utf8").digest("hex");
  const checkpointBundle = "3".repeat(32);
  const checkpoint = await uploadRuntimeLog(env, { user_id: "web-server", employee_code: null, display_name: "Inventory Worker Scheduler", role: "SYSTEM" }, {
    source: "WEB", severity: "INFO", reason: "scheduled_20261223-1315", generated_at: "2026-12-23T06:15:00.000Z",
    bundle_id: checkpointBundle, content_sha256: checkpointHash, receipt_capabilities: ["archive_receipt_v2"],
    boundary_id: "server:scheduled:20261223:1315", trace_id: "server:scheduled:20261223:1315",
    device: { device_id: "inventory-worker", platform: "cloudflare-cron" },
    payload: checkpointPayload,
  });
  assert.equal(checkpoint.receipt_version, 2);
  assert.equal(checkpoint.status, "ARCHIVE_SYNCED");
  const checkpointRow = db.prepare("SELECT source, r2_actor_id, r2_state, r2_object_key FROM runtime_log_buffer WHERE bundle_id=?").get(checkpointBundle);
  assert.equal(checkpointRow.source, "WEB");
  assert.equal(checkpointRow.r2_actor_id, "web-server");
  assert.equal(checkpointRow.r2_state, "ARCHIVE_SYNCED");
  assert.equal(checkpointRow.r2_object_key, "v2/WEB/" + checkpointBundle + ".json.gz");

  // 4. R2 failure is never acknowledged as terminal; the core record is retryable.
  failPut = true;
  const lostBundle = "4".repeat(64);
  const lost = await post("2", {
    ...launcherBody({ deviceKey: lostDeviceKey, bundle_id: lostBundle, content_sha256: payloadHash, payload }),
    receipt_capabilities: ["archive_receipt_v2"],
  });
  assert.equal(lost.status, 202);
  const lostBody = await lost.json();
  assert.equal(lostBody.status, "BUFFERED");
  assert.equal(lostBody.durable, false);
  assert.equal(lostBody.archived, false);
  row = db.prepare("SELECT r2_state, r2_error, r2_attempt_count FROM runtime_log_buffer WHERE bundle_id=?").get(lostBundle);
  assert.equal(row.r2_state, "RETRYABLE");
  assert.match(String(row.r2_error), /R2_UNAVAILABLE/);
  assert.equal(Number(row.r2_attempt_count), 1);
  const buffered = await (await status("2", lostBundle, payloadHash, lostDeviceKey)).json();
  assert.equal(buffered.status, "BUFFERED");
  assert.equal(buffered.content_verified, true);
  assert.equal(buffered.r2_evidence, "PENDING");
  db.close();
});

test("Cross-boundary: the real uploadFile request body from v0.4.24 Java client is accepted by the real Worker handler and archived", async () => {
  const fs = await import("node:fs");
  const { DatabaseSync } = await import("node:sqlite");
  const { initializeRuntimeLogSchema, handleRuntimeLogCoreRequest } = await import("../src/runtime-logs-core.ts");
  const raw = fs.readFileSync(new URL("../../tests/fixtures/launcher-log-v2-real-upload.json", import.meta.url), "utf8");
  const parsed = JSON.parse(raw);
  const db = new DatabaseSync(":memory:");
  const state = { storage: { sql: { exec(query, ...args) {
    const stmt = db.prepare(query);
    if (/^\s*(SELECT|PRAGMA)/i.test(query) || /\bRETURNING\b/i.test(query)) return { toArray: () => stmt.all(...args) };
    stmt.run(...args); return { toArray: () => [] };
  } } } };
  initializeRuntimeLogSchema(state);
  const objects = new Map();
  const bucket = {
    async head(key) { const o = objects.get(key); return o ? { customMetadata: o.customMetadata } : null; },
    async put(key, value, opts) {
      if (objects.has(key)) return;
      objects.set(key, { value: new Uint8Array(value), customMetadata: opts.customMetadata });
    },
    async get(key) { const o = objects.get(key); return o ? { body: new Response(o.value).body } : null; },
  };
  const env = {
    APP_ENV: "beta",
    R2_LOG_ARCHIVE: bucket,
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url, init) => {
          const u = new URL(url);
          if (u.pathname === "/pda-registry/status") {
            return new Response(JSON.stringify({ registered: u.searchParams.get("device_key") === parsed.device.device_key }), { status: 200 });
          }
          const handled = await handleRuntimeLogCoreRequest(state, new Request(url, init));
          return handled || new Response('{"error":"not_found"}', { status: 404 });
        },
      }),
    },
  };
  // This real captured request uses the same test device_key as earlier
  // tests in this process; move the rate-limit window forward, then restore.
  const realNow = Date.now;
  Date.now = () => realNow() + 3_600_000;
  let response;
  try {
    response = await handleLauncherDiagnosticLog(new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supra-launcher-log-version": "2" },
      body: raw,
    }), env);
  } finally {
    Date.now = realNow;
  }
  const receipt = await response.json();
  assert.equal(response.status, 200, JSON.stringify(receipt));
  assert.equal(receipt.receipt_version, 2);
  assert.equal(receipt.status, "ARCHIVE_SYNCED");
  assert.equal(receipt.bundle_id, parsed.bundle_id);
  assert.equal(receipt.content_sha256, parsed.content_sha256);
  const key = "v2/ANDROID/" + parsed.bundle_id + ".json.gz";
  assert.ok(objects.has(key), "actual Java uploadFile bundle key must be archived");
  const row = db.prepare("SELECT log_id, source, r2_state, r2_client_hash_verified, r2_verified_content_sha256, r2_sha256, r2_object_key, content_text FROM runtime_log_buffer WHERE bundle_id=?").get(parsed.bundle_id);
  assert.equal(row.r2_state, "ARCHIVE_SYNCED");
  assert.equal(row.source, "ANDROID");
  assert.equal(Number(row.r2_client_hash_verified), 1);
  const inflated = await new Response(new Response(objects.get(key).value).body.pipeThrough(new DecompressionStream("gzip"))).text();
  const stored = JSON.parse(inflated);
  assert.equal(stored.payload.events[0].data.note, parsed.payload.events[0].data.note);
  assert.match(stored.payload.events[0].data.note, /H\u00e0ng \u0111\u1ee3i/);
  assert.equal(stored.payload.events[0].data.note, "H\u00e0ng \u0111\u1ee3i\nqu\u00e9t m\u00e3");
  assert.equal(createHash("sha256").update(JSON.stringify(parsed.payload), "utf8").digest("hex"), parsed.content_sha256,
    "Java org.json payload serialization and Worker JSON.stringify(payload) must hash identically");
  assert.equal(row.r2_verified_content_sha256, parsed.content_sha256);
  assert.equal(row.r2_sha256, createHash("sha256").update(inflated, "utf8").digest("hex"));
  assert.equal(row.r2_object_key, key);
  db.close();
});
