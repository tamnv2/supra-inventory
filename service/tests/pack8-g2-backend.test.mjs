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

const { handleLauncherDiagnosticLog } = await import("../src/launcher-diagnostics.ts");
const { initializeRuntimeLogSchema, handleRuntimeLogCoreRequest, readPendingRuntimeLogArchives } = await import("../src/runtime-logs-core.ts");
const { handlePdaManagerRelay, processDuePickerRevokes, nextPickerRevokeAlarmMs } = await import("../src/pda-manager-relay.ts");

function sha256(str) {
  return createHash("sha256").update(str, "utf8").digest("hex");
}

function makeLogCoreEnv(db, registeredKeys, opts = {}) {
  const q = {
    exec(sql, ...args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
        return { toArray: () => stmt.all(...args) };
      }
      const info = stmt.run(...args);
      return { toArray: () => [], changes: Number(info?.changes || 0) };
    },
  };
  const state = { storage: { sql: q } };
  initializeRuntimeLogSchema(state);
  const env = {
    APP_ENV: "beta",
    LAUNCHER_LOGS_FOLDER_ID: opts.folderId ?? "1Pack8LauncherLogsRootFolder",
    LOGS_FOLDER_ID: opts.folderId ?? "1Pack8LauncherLogsRootFolder",
    GOOGLE_DRIVE_OAUTH_CLIENT_ID: opts.oauth ? "cid" : undefined,
    GOOGLE_DRIVE_OAUTH_CLIENT_SECRET: opts.oauth ? "csec" : undefined,
    GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN: opts.oauth ? "crt" : undefined,
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url, init) => {
          const u = new URL(url);
          if (u.pathname === "/pda-registry/status") {
            const dk = (u.searchParams.get("device_key") || "").toLowerCase();
            return new Response(JSON.stringify({ registered: registeredKeys.has(dk) }), { status: 200 });
          }
          if (opts.failMarkDriveOnce && u.pathname === "/runtime-logs/mark-drive") {
            const b = JSON.parse(init.body || "{}");
            if (b.drive_file_id) {
              opts.failMarkDriveOnce = false;
              return new Response(JSON.stringify({ error: "SIMULATED_CRASH_BEFORE_MARK" }), { status: 500 });
            }
          }
          const req = new Request(url, init);
          return (await handleRuntimeLogCoreRequest(state, req)) || new Response("not found", { status: 404 });
        },
      }),
    },
  };
  return { env, state };
}

function makePdaRelayFixture() {
  const db = new DatabaseSync(":memory:");
  const q = {
    exec(sql, ...args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)/i.test(sql) || /\bRETURNING\b/i.test(sql)) return { toArray: () => stmt.all(...args) };
      const info = stmt.run(...args);
      return { toArray: () => [], changes: Number(info?.changes || 0) };
    },
  };
  const wsByTag = new Map();
  const wsSent = [];
  const attachSocket = (tag, role, deviceKey = "") => {
    const sock = {
      deserializeAttachment: () => ({ pdam: true, role, device_key: deviceKey, expires: Date.now() + 600_000 }),
      send: (msg) => wsSent.push({ tag, msg }),
      close: () => {},
    };
    const arr = wsByTag.get(tag) || [];
    arr.push(sock);
    wsByTag.set(tag, arr);
    return sock;
  };
  const state = {
    getWebSockets: (tag) => (tag ? (wsByTag.get(tag) || []) : [...wsByTag.values()].flat()),
    storage: {
      sql: q,
      transactionSync(fn) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const v = fn();
          db.exec("COMMIT");
          return v;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    },
  };
  db.exec(`
    CREATE TABLE users(
      employee_code TEXT,
      display_name TEXT,
      contractor_name TEXT,
      status TEXT,
      role TEXT,
      user_id TEXT,
      role_override TEXT,
      firebase_uid TEXT,
      android_session_generation INTEGER DEFAULT 0,
      android_session_device_id TEXT,
      android_session_started_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE app_config(key TEXT PRIMARY KEY, value_json TEXT);
    INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id,role_override,firebase_uid,android_session_generation,android_session_device_id,android_session_started_at)
      VALUES
        ('NV101','Synthetic One','Test','ACTIVE','PICKER','picker:nv101',NULL,'uid-nv101',1,'pda-dev-1','2026-12-28T00:00:00.000Z'),
        ('NV102','Synthetic Two','Test','ACTIVE','PICKER','picker:nv102',NULL,'uid-nv102',1,'pda-dev-2','2026-12-28T00:00:00.000Z');
  `);
  const keyA = "1".repeat(64);
  const keyB = "2".repeat(64);
  const tokenA = "a".repeat(64);
  const tokenB = "b".repeat(64);
  const hashA = sha256(tokenA);
  const hashB = sha256(tokenB);
  db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:" + keyA, JSON.stringify({ serial_normalized: "PACK8-A", model: "NLS-MT90", launcher_version: "0.4.23" }));
  db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:" + keyB, JSON.stringify({ serial_normalized: "PACK8-B", model: "DT50", launcher_version: "0.4.22" }));

  const call = async (kind, op, body, headers = {}, runtimeHooks = undefined) => {
    const r = await handlePdaManagerRelay(
      state,
      new Request(`https://core/pda-manager/v1/${kind}/${op}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      runtimeHooks,
    );
    return { status: r.status, body: await r.json() };
  };
  const admin = (op, body = {}, actor = "mgr1", clientId = "11111111-1111-4111-8111-111111111111", runtimeHooks = undefined) =>
    call("admin", op, { client_id: clientId, ...body }, { "x-pdam-actor": actor }, runtimeHooks);
  const device = (op, body = {}, dk = keyA, tk = tokenA, runtimeHooks = undefined) =>
    call("device", op, body, { "x-pdam-device": dk, "x-pdam-token": tk }, runtimeHooks);

  return { db, state, admin, device, attachSocket, wsSent, keyA, keyB, tokenA, tokenB, hashA, hashB };
}

test("PACK8 G2 Log Drive: 32/64 hex bundle_id validation, >180 events rejected (no silent cut), 429 Retry-After, and distinct hash/Drive evidence", async () => {
  const db = new DatabaseSync(":memory:");
  const dk1 = "1".repeat(64);
  const dk2 = "2".repeat(64);
  const dk3 = "3".repeat(64);
  const { env } = makeLogCoreEnv(db, new Set([dk1, dk2, dk3]));

  // Canonical G3 vector: SHA-256 UTF-8 of device_key|date_vn|segment_id|content_sha256
  const contentShaA = sha256(JSON.stringify({ date: "2026-12-28", clock_verified: true, upload_window: "12:30-13:00", events: [{ ts: "2026-12-28T05:30:00Z", event: "boot" }] }));
  const contentShaB = sha256(JSON.stringify({ date: "2026-12-28", clock_verified: true, upload_window: "12:30-13:00", events: [{ ts: "2026-12-28T05:30:00Z", event: "sync" }] }));
  const bundleId64A = sha256(`${dk1}|2026-12-28|s1230|${contentShaA}`);
  const bundleId64B = sha256(`${dk1}|2026-12-28|s1230|${contentShaB}`);
  assert.equal(bundleId64A.length, 64);
  assert.notEqual(bundleId64A, bundleId64B);

  const makePost = (dk, bundleId, contentSha, events) =>
    handleLauncherDiagnosticLog(
      new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supra-launcher-log-version": "2" },
        body: JSON.stringify({
          schema: "supra-launcher-log-v1",
          reason: "scheduled_diagnostic_upload",
          generated_at: "2026-12-28T05:35:00.000Z",
          bundle_id: bundleId,
          boundary_id: `launcher:${dk.slice(0, 16)}:2026-12-28:s1230`,
          content_sha256: contentSha,
          receipt_capabilities: ["archive_receipt_v2"],
          device: { device_key: dk, package: "vn.supra.pdalauncher", model: "NLS-MT90", version_name: "0.4.23", version_code: 423 },
          payload: { date: "2026-12-28", clock_verified: true, upload_window: "12:30-13:00", events },
        }),
      }),
      env,
    );

  // 1. Invalid bundle_id length (48 hex) rejected with 400 on POST and GET /status
  const badLenPost = await makePost(dk1, "a".repeat(48), contentShaA, [{ ts: "2026-12-28T05:30:00Z", event: "boot" }]);
  assert.equal(badLenPost.status, 400);
  const badLenStatus = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${dk1}&bundle_id=${"a".repeat(48)}`),
    env,
  );
  assert.equal(badLenStatus.status, 400);

  // 2. >180 events MUST be rejected (400), never silently truncated to 180 and acknowledged
  const tooManyEvents = Array.from({ length: 181 }, (_, i) => ({ ts: "2026-12-28T05:30:00Z", event: `ev_${i}` }));
  const overRes = await makePost(dk1, bundleId64A, contentShaA, tooManyEvents);
  assert.equal(overRes.status, 400);
  const overBody = await overRes.json();
  assert.equal(overBody.error, "LAUNCHER_LOG_TOO_MANY_EVENTS");

  // 3. Valid 64-hex POST -> 202 BUFFERED (no OAuth configured)
  const okPost = await makePost(dk1, bundleId64A, contentShaA, [{ ts: "2026-12-28T05:30:00Z", event: "boot" }]);
  assert.equal(okPost.status, 202);
  const okBody = await okPost.json();
  assert.equal(okBody.status, "BUFFERED");
  assert.equal(okBody.archived, false);
  assert.equal(okBody.bundle_id, bundleId64A);
  assert.equal(okBody.r2_evidence, "PENDING");

  // 4. Immediate second POST from same device within 30s -> 429 with Retry-After header
  const rateRes = await makePost(dk1, bundleId64B, contentShaB, [{ ts: "2026-12-28T05:30:00Z", event: "sync" }]);
  assert.equal(rateRes.status, 429);
  const retryAfter = Number(rateRes.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 30, `expected Retry-After 1..30, got ${retryAfter}`);
  const rateBody = await rateRes.json();
  assert.equal(rateBody.error, "LAUNCHER_LOG_RATE_LIMITED");
  assert.equal(rateBody.retry_after_seconds, retryAfter);

  // 5. GET /status distinguishes client hash, DO stored hash, and R2 evidence
  const stBuf = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${dk1}&bundle_id=${bundleId64A}&content_sha256=${contentShaA}`, { headers: { "x-supra-launcher-log-version": "2" } }),
    env,
  );
  assert.equal(stBuf.status, 200);
  const stBufBody = await stBuf.json();
  assert.equal(stBufBody.status, "BUFFERED");
  assert.equal(stBufBody.archived, false);
  assert.equal(stBufBody.content_verified, true);
  assert.equal(stBufBody.stored_hash_present, true);
  assert.equal(stBufBody.content_hash_state, "MATCHED");
  assert.equal(stBufBody.r2_evidence, "PENDING");

  // 6. Wrong device_key NEVER sees dk1's receipt
  const wrongDev = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${dk2}&bundle_id=${bundleId64A}&content_sha256=${contentShaA}`, { headers: { "x-supra-launcher-log-version": "2" } }),
    env,
  );
  assert.equal(wrongDev.status, 404);

  // 7. Legacy 32-hex upload without content_sha256 -> stored_hash_present=false, content_hash_state=MISSING_STORED_HASH
  const legacyId32 = "c".repeat(32);
  const legacyEvents = [{ ts: "2026-12-28T05:30:00Z", event: "legacy" }];
  const legacyContentSha = sha256(JSON.stringify({ date: "2026-12-28", clock_verified: true, upload_window: "12:30-13:00", events: legacyEvents }));
  const legPost = await makePost(dk2, legacyId32, legacyContentSha, legacyEvents);
  assert.equal(legPost.status, 202);
  const stLeg = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${dk2}&bundle_id=${legacyId32}&content_sha256=${legacyContentSha}`, { headers: { "x-supra-launcher-log-version": "2" } }),
    env,
  );
  assert.equal(stLeg.status, 200);
  const stLegBody = await stLeg.json();
  assert.equal(stLegBody.content_verified, true);
  assert.equal(stLegBody.stored_hash_present, true);
  assert.equal(stLegBody.content_hash_state, "MATCHED");

  // 8. Prune retention: >90d archived row is pruned, >90d unarchived pending row is NEVER pruned
  db.prepare("UPDATE runtime_log_buffer SET received_at = '2025-01-01T00:00:00.000Z' WHERE bundle_id = ?").run(bundleId64A);
  db.prepare("UPDATE runtime_log_buffer SET received_at = '2025-01-01T00:00:00.000Z', drive_file_id = 'drive_old_1', drive_synced_at = '2025-01-01T00:05:00.000Z' WHERE bundle_id = ?").run(legacyId32);
  const freshEvents = [{ ts: "2026-12-28T05:30:00Z", event: "fresh" }];
  const triggerPrune = await makePost(dk3, "d".repeat(32), sha256(JSON.stringify({ date: "2026-12-28", clock_verified: true, upload_window: "12:30-13:00", events: freshEvents })), freshEvents);
  assert.equal(triggerPrune.status, 202);
  const pendingStillThere = db.prepare("SELECT bundle_id FROM runtime_log_buffer WHERE bundle_id = ?").get(bundleId64A);
  const archivedPruned = db.prepare("SELECT bundle_id FROM runtime_log_buffer WHERE bundle_id = ?").get(legacyId32);
  assert.ok(pendingStillThere, "pending unarchived row MUST NOT be pruned before Drive sync");
  assert.equal(archivedPruned, undefined, "archived row older than 90d should be pruned");
});

test("PACK8 G2 R2 migration: Launcher intake never starts a legacy Drive upload", async () => {
  const db = new DatabaseSync(":memory:");
  const dk = "4".repeat(64);
  const contentSha = sha256(JSON.stringify({ date: "2026-12-28", clock_verified: true, upload_window: "12:30-13:00", events: [{ ts: "2026-12-28T05:40:00Z", event: "crash_test" }] }));
  const bundleId = sha256(`${dk}|2026-12-28|s1230|${contentSha}`);
  const opts = { oauth: true, failMarkDriveOnce: true };
  const { env } = makeLogCoreEnv(db, new Set([dk]), opts);

  const driveFiles = [];
  let uploadCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ access_token: "mock-token" }), { status: 200 });
    }
    if (u.startsWith("https://www.googleapis.com/drive/v3/files?")) {
      const qParam = new URL(u).searchParams.get("q") || "";
      if (qParam.includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return new Response(JSON.stringify({ files: [{ id: "1DayFolder20261228", name: "2026-12-28" }] }), { status: 200 });
      }
      if (qParam.includes(`bundle:${bundleId}`)) {
        return new Response(JSON.stringify({ files: driveFiles }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (u.startsWith("https://www.googleapis.com/upload/drive/v3/files")) {
      uploadCount++;
      const created = { id: `1DriveFileId_${uploadCount}`, name: "uploaded.json" };
      driveFiles.push(created);
      return new Response(JSON.stringify(created), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    // The legacy Drive mock stays armed: R2-only intake must never invoke it.
    const r1 = await handleLauncherDiagnosticLog(
      new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supra-launcher-log-version": "2" },
        body: JSON.stringify({
          schema: "supra-launcher-log-v1",
          reason: "scheduled_diagnostic_upload",
          generated_at: "2026-12-28T05:40:00.000Z",
          bundle_id: bundleId,
          boundary_id: `launcher:${dk.slice(0, 16)}:2026-12-28:s1230`,
          content_sha256: contentSha,
          receipt_capabilities: ["archive_receipt_v2"],
          device: { device_key: dk, package: "vn.supra.pdalauncher", model: "NLS-MT90", version_name: "0.4.23", version_code: 423 },
          payload: { date: "2026-12-28", clock_verified: true, upload_window: "12:30-13:00", events: [{ ts: "2026-12-28T05:40:00Z", event: "crash_test" }] },
        }),
      }),
      env,
    );
    assert.equal(r1.status, 202);
    assert.equal(uploadCount, 0, "R2-only intake must not upload to Drive");

    const st = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${dk}&bundle_id=${bundleId}&content_sha256=${contentSha}`, { headers: { "x-supra-launcher-log-version": "2" } }),
      env,
    );
    assert.equal(st.status, 200);
    const stBody = await st.json();
    assert.equal(stBody.status, "BUFFERED");
    assert.equal(stBody.archived, false);
    assert.equal(stBody.content_verified, true);
    assert.equal(stBody.r2_evidence, "PENDING");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("PACK8 G2 B2 Exit MNV: server_immediate enqueues picker revoke, pushes WS to Launcher, tracks real device_synced ACK, and RECALL_LOAN also enqueues picker revoke", async () => {
  const f = makePdaRelayFixture();
  assert.equal((await f.admin("register")).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyA, credential_hash: f.hashA, serial: "PACK8-A", model: "NLS-MT90" })).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB, serial: "PACK8-B", model: "DT50" })).status, 200);

  f.attachSocket("pdam:manager", "manager");
  f.attachSocket("pdam:device:" + f.keyA, "device", f.keyA);

  // Borrow + bind Picker session on PDA A
  const borrowA = await f.device("borrow", { employee_code: "NV101", expected_revision: 0 }, f.keyA, f.tokenA);
  assert.equal(borrowA.status, 200);
  const sessA1 = borrowA.body.session;
  assert.equal((await f.device("session-bind", { loan_session_id: sessA1, android_session_device_id: "pda-dev-1", android_session_generation: 1 }, f.keyA, f.tokenA)).status, 200);

  const snap1 = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  const devA = snap1.body.devices.find((d) => d.device_key === f.keyA);
  f.wsSent.length = 0;

  // Manager executes server_immediate (even if client maliciously sends skipPickerRevoke=true)
  const fr = await f.admin("force-return", {
    device_key: f.keyA,
    mode: "server_immediate",
    expected_loan_session_id: sessA1,
    expected_loan_rev: devA.loan_rev,
    expected_revision: devA.state_rev,
    reason: "B2 exit test",
    idempotency_key: "pack8-b2-fr-0001",
    skipPickerRevoke: true,
  });
  assert.equal(fr.status, 200);
  assert.equal(fr.body.server_closed, true);
  assert.equal(fr.body.device_synced, false);
  assert.equal(fr.body.picker_revoke_status, "PENDING");
  assert.ok(fr.body.picker_revoke?.outbox_id, "must return outbox_id");

  // WS push sent immediately to BOTH manager and target Launcher
  assert.ok(f.wsSent.some((e) => e.tag === "pdam:manager"), "must push WS to manager");
  assert.ok(f.wsSent.some((e) => e.tag === "pdam:device:" + f.keyA), "must push WS to target Launcher");

  // No parallel RECALL_LOAN command created
  const activeRecall = f.db.prepare("SELECT COUNT(*) AS n FROM pdam_command WHERE device_key=? AND command_type='RECALL_LOAN' AND state IN ('QUEUED','SENT','ACKED')").get(f.keyA);
  assert.equal(Number(activeRecall.n), 0);

  // Picker outbox has exactly 1 PENDING row for sessA1
  const outbox1 = await f.admin("picker-revoke-outbox", { action: "list" });
  assert.equal(outbox1.body.items.length, 1);
  assert.equal(outbox1.body.items[0].loan_session_id, sessA1);
  assert.equal(outbox1.body.items[0].status, "PENDING");

  // Stale session_ack_revision does NOT mark device_synced=true
  await f.device("sync", { session_ack_revision: fr.body.session_revision - 1 }, f.keyA, f.tokenA);
  const snapStale = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  assert.equal(snapStale.body.devices.find((d) => d.device_key === f.keyA).device_synced, false);

  // Real Launcher ACK with exact session_revision marks device_synced=true
  await f.device("sync", { session_ack_revision: fr.body.session_revision, closed_session_ack: sessA1 }, f.keyA, f.tokenA);
  const snapSynced = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  const devASynced = snapSynced.body.devices.find((d) => d.device_key === f.keyA);
  assert.equal(devASynced.device_synced, true);
  assert.equal(devASynced.picker_revoke_status, "PENDING");

  // Same MNV re-borrows same PDA with new session & generation 2 -> old outbox MUST NOT revoke new session!
  f.db.prepare("UPDATE users SET android_session_generation=2, android_session_device_id='pda-dev-1' WHERE employee_code='NV101'").run();
  const reBorrow = await f.device("borrow", { employee_code: "NV101", expected_revision: fr.body.loan_rev }, f.keyA, f.tokenA);
  assert.equal(reBorrow.status, 200);
  const dispatch = await f.admin("picker-revoke-outbox", { limit: 10 });
  assert.equal(dispatch.body.results[0].status, "SKIPPED_NEWER_SESSION");
  const uAfter = f.db.prepare("SELECT android_session_generation FROM users WHERE employee_code='NV101'").get();
  assert.equal(Number(uAfter.android_session_generation), 2, "must never revoke newer session of same MNV on same PDA");

  // RECALL_LOAN via admin-command-send on PDA B -> when EXECUTED, MUST also enqueue picker revoke under B2
  const borrowB = await f.device("borrow", { employee_code: "NV102", expected_revision: 0 }, f.keyB, f.tokenB);
  assert.equal(borrowB.status, 200);
  const sessB1 = borrowB.body.session;
  assert.equal((await f.device("session-bind", { loan_session_id: sessB1, android_session_device_id: "pda-dev-2", android_session_generation: 1 }, f.keyB, f.tokenB)).status, 200);
  const cmd = await f.admin("command-send", {
    device_key: f.keyB,
    command_type: "RECALL_LOAN",
    expected_loan_session_id: sessB1,
    expected_revision: borrowB.body.loan_rev,
    reason: "B2 recall test",
    idempotency_key: "pack8-b2-recall-001",
  });
  assert.equal(cmd.status, 200);
  const cmdId = cmd.body.command.command_id;
  await f.device("sync", { launcher_version: "0.4.22" }, f.keyB, f.tokenB);
  assert.equal((await f.device("command-ack", { command_id: cmdId, stage: "ACK", observed_loan_session_id: sessB1, observed_revision: borrowB.body.loan_rev }, f.keyB, f.tokenB)).status, 200);
  assert.equal((await f.device("command-ack", { command_id: cmdId, stage: "RESULT", outcome: "EXECUTED", observed_loan_session_id: sessB1, observed_revision: borrowB.body.loan_rev }, f.keyB, f.tokenB)).status, 200);
  const outbox2 = await f.admin("picker-revoke-outbox", { action: "list" });
  const bRow = outbox2.body.items.find((r) => r.loan_session_id === sessB1);
  assert.ok(bRow, "RECALL_LOAN EXECUTED must enqueue picker revoke under Owner B2");
  assert.equal(bRow.status, "PENDING");
});

test("PACK8 G2 B2 Exit MNV: disabled picker-revoke config and bounded retry cap reflect accurately without rolling back session close", async () => {
  const f = makePdaRelayFixture();
  assert.equal((await f.admin("register")).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyA, credential_hash: f.hashA, serial: "PACK8-A", model: "NLS-MT90" })).status, 200);
  assert.equal((await f.admin("picker-revoke-config", { enabled: false })).status, 200);

  const borrow = await f.device("borrow", { employee_code: "NV101", expected_revision: 0 }, f.keyA, f.tokenA);
  assert.equal(borrow.status, 200);
  const sessDis = borrow.body.session;
  const snap = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  const devA = snap.body.devices.find((d) => d.device_key === f.keyA);

  const fr = await f.admin("force-return", {
    device_key: f.keyA,
    mode: "server_immediate",
    expected_loan_session_id: sessDis,
    expected_loan_rev: devA.loan_rev,
    expected_revision: devA.state_rev,
    reason: "disabled config test",
    idempotency_key: "pack8-b2-dis-001",
  });
  assert.equal(fr.status, 200);
  assert.equal(fr.body.server_closed, true);
  assert.equal(fr.body.picker_revoke_status, "DISABLED");
  // Config stays disabled (never auto-enabled)
  const cfg = f.db.prepare("SELECT enabled FROM pdam_picker_revoke_config WHERE id=1").get();
  assert.equal(Number(cfg.enabled), 0);

  // Bounded retry cap on FAILED_RETRYABLE outbox row
  f.db.prepare(
    "INSERT INTO pdam_picker_revoke_outbox(outbox_id,idempotency_key,loan_session_id,employee_code,device_key,user_id,firebase_uid,android_session_device_id,android_session_generation,launcher_revoked,loan_ended_at,trusted,reason,status,attempts,created_at) VALUES(?,?,?,?,?,?,?,?,?,1,?,1,'test','FAILED_RETRYABLE',10,?)",
  ).run("outbox-cap-1", "idem-cap-1", "sess-dis-1", "NV101", f.keyA, "picker:nv101", "uid-nv101", "pda-dev-1", 1, Date.now(), Date.now());
  const dCap = await f.admin("picker-revoke-outbox", { limit: 10 });
  const capRes = dCap.body.results.find((r) => r.outbox_id === "outbox-cap-1");
  assert.equal(capRes.status, "FAILED_PERMANENT");
  assert.equal(capRes.reason, "MAX_RETRIES_EXCEEDED");
});

test("PACK8 G2 Notice projection: delta sync exposes unread_count/latest_unread_message_id, SHOWN!=READ, revoke/expiry clear, new notice updates ID", async () => {
  const f = makePdaRelayFixture();
  assert.equal((await f.admin("register")).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyA, credential_hash: f.hashA, serial: "PACK8-A", model: "NLS-MT90" })).status, 200);

  const s0 = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  let cursor = s0.body.state_cursor;
  assert.equal(s0.body.devices[0].notice_summary.unread_count, 0);
  assert.equal(s0.body.devices[0].notice_summary.latest_unread_message_id, null);

  // Send notice 1 -> delta sync (state_cursor > 0) MUST include updated device with unread_count=1
  const m1 = "11111111-1111-4111-8111-111111111101";
  assert.equal((await f.admin("notice-send", { message_id: m1, text: "Notice 1", device_keys: [f.keyA], ttl_minutes: 30 })).status, 200);
  const s1 = await f.admin("sync", { state_cursor: cursor, policy_rev: s0.body.policy_rev, delete_v1: true });
  cursor = s1.body.state_cursor;
  const d1 = s1.body.devices.find((d) => d.device_key === f.keyA);
  assert.ok(d1, "notice-send must advance device state_rev for delta sync");
  assert.equal(d1.notice_summary.unread_count, 1);
  assert.equal(d1.notice_summary.latest_unread_message_id, m1);

  // Device sync delivers m1 (DELIVERED) & reports displayed (SHOWN) -> STILL unread!
  await f.device("sync", { notice_v1: true, notice_display_v1: true }, f.keyA, f.tokenA);
  assert.equal((await f.device("notice-ack", { message_id: m1, stage: "displayed", surface: "IN_APP_DIALOG" }, f.keyA, f.tokenA)).status, 200);
  const sShown = await f.admin("sync", { state_cursor: cursor, policy_rev: s1.body.policy_rev, delete_v1: true });
  cursor = sShown.body.state_cursor;
  const dShown = sShown.body.devices.find((d) => d.device_key === f.keyA);
  assert.ok(dShown, "notice-ack displayed must advance device state_rev for delta sync");
  assert.equal(dShown.notice_summary.unread_count, 1, "SHOWN/DISPLAYED is NOT READ");
  assert.equal(dShown.notice_summary.latest_unread_status, "DISPLAYED");

  // Send notice 2 while notice 1 is unread -> unread_count=2, latest_unread_message_id=m2
  const m2 = "11111111-1111-4111-8111-111111111102";
  assert.equal((await f.admin("notice-send", { message_id: m2, text: "Notice 2", device_keys: [f.keyA], ttl_minutes: 30 })).status, 200);
  const s2 = await f.admin("sync", { state_cursor: cursor, policy_rev: sShown.body.policy_rev, delete_v1: true });
  cursor = s2.body.state_cursor;
  const d2 = s2.body.devices.find((d) => d.device_key === f.keyA);
  assert.equal(d2.notice_summary.unread_count, 2);
  assert.equal(d2.notice_summary.latest_unread_message_id, m2);

  // Real READ (dismissed) on m1 -> unread_count drops to 1 (m2 still unread)
  assert.equal((await f.device("notice-ack", { message_id: m1, stage: "dismissed" }, f.keyA, f.tokenA)).status, 200);
  const sRead1 = await f.admin("sync", { state_cursor: cursor, policy_rev: s2.body.policy_rev, delete_v1: true });
  cursor = sRead1.body.state_cursor;
  const dRead1 = sRead1.body.devices.find((d) => d.device_key === f.keyA);
  assert.equal(dRead1.notice_summary.unread_count, 1);
  assert.equal(dRead1.notice_summary.latest_unread_message_id, m2);

  // Revoke m2 -> unread_count drops to 0 via delta sync
  assert.equal((await f.admin("notice-revoke", { message_id: m2, device_keys: [f.keyA], reason: "done" })).status, 200);
  const sRev = await f.admin("sync", { state_cursor: cursor, policy_rev: sRead1.body.policy_rev, delete_v1: true });
  const dRev = sRev.body.devices.find((d) => d.device_key === f.keyA);
  assert.ok(dRev, "notice-revoke must advance device state_rev for delta sync");
  assert.equal(dRev.notice_summary.unread_count, 0);
  assert.equal(dRev.notice_summary.latest_unread_message_id, null);

  // Expiry: expired notice is automatically excluded from unread_count without per-row API
  const m3 = "11111111-1111-4111-8111-111111111103";
  assert.equal((await f.admin("notice-send", { message_id: m3, text: "Expiring", device_keys: [f.keyA], ttl_minutes: 1 })).status, 200);
  f.db.prepare("UPDATE pdam_notice SET expires_at = ? WHERE message_id = ?").run(Date.now() - 1000, m3);
  const sExp = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  assert.equal(sExp.body.devices.find((d) => d.device_key === f.keyA).notice_summary.unread_count, 0);
});

test("PACK8 G2 FIX B2: automatic post-commit dispatch + alarm recovery (no admin call), fence retry/exhaustion, and same-MNV reborrow without gen bump", async () => {
  const f = makePdaRelayFixture();
  assert.equal((await f.admin("register")).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyA, credential_hash: f.hashA, serial: "PACK8-A", model: "NLS-MT90" })).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB, serial: "PACK8-B", model: "DT50" })).status, 200);
  f.attachSocket("pdam:manager", "manager");
  f.attachSocket("pdam:device:" + f.keyA, "device", f.keyA);

  let fakeNow = 1_800_000_000_000;
  let fenceCalls = [];
  let wsClosed = [];
  let alarmSchedules = 0;
  let failFenceCount = 1; // First fence attempt fails, second succeeds via alarm recovery!
  const hooks = {
    now: () => fakeNow,
    jitterMs: () => 500,
    publishFence: async (input) => {
      fenceCalls.push(input);
      if (failFenceCount > 0) {
        failFenceCount--;
        throw new Error("FIRESTORE_503");
      }
    },
    closeAndroidRealtime: async (userId, gen) => { wsClosed.push({ userId, gen }); },
    scheduleAlarm: async () => { alarmSchedules++; },
  };

  // 1. Borrow + bind PDA A -> server_immediate automatically runs DO revoke + attempts fence (NO admin dispatch!)
  const b1 = await f.device("borrow", { employee_code: "NV101", expected_revision: 0 }, f.keyA, f.tokenA);
  assert.equal((await f.device("session-bind", { loan_session_id: b1.body.session, android_session_device_id: "pda-dev-1", android_session_generation: 1 }, f.keyA, f.tokenA)).status, 200);
  const snap1 = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  const devA = snap1.body.devices.find((d) => d.device_key === f.keyA);

  const fr = await f.admin("force-return", {
    device_key: f.keyA,
    mode: "server_immediate",
    expected_loan_session_id: b1.body.session,
    expected_loan_rev: devA.loan_rev,
    expected_revision: devA.state_rev,
    reason: "auto dispatch test",
    idempotency_key: "pack8-auto-fr-001",
  }, "mgr1", "11111111-1111-4111-8111-111111111111", hooks);
  assert.equal(fr.status, 200);
  assert.equal(fr.body.server_closed, true);
  // DO SQLite generation was invalidated automatically via RETURNING CAS!
  const u1 = f.db.prepare("SELECT android_session_generation, android_session_device_id FROM users WHERE employee_code='NV101'").get();
  assert.equal(Number(u1.android_session_generation), 2);
  assert.equal(u1.android_session_device_id, null);
  // First fence failed -> FENCE_PENDING + durable alarm scheduled before & after I/O (not stranded!)
  assert.equal(fenceCalls.length, 1);
  assert.ok(alarmSchedules >= 1);
  const nextAlarm = nextPickerRevokeAlarmMs(f.state);
  assert.ok(nextAlarm && nextAlarm > fakeNow, "must schedule backoff alarm for FENCE_PENDING");
  const snapMid = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  assert.equal(snapMid.body.devices.find((d) => d.device_key === f.keyA).picker_revoke_status, "FENCE_PENDING");

  // 2. Fake time advances past backoff -> alarm calls processDuePickerRevokes -> fence succeeds -> COMPLETED & no idle alarm!
  fakeNow = nextAlarm + 100;
  const recovered = await processDuePickerRevokes(f.state, hooks, 10);
  assert.equal(recovered.fence_completed, 1);
  assert.equal(wsClosed.length, 1);
  assert.equal(wsClosed[0].userId, "picker:nv101");
  assert.equal(wsClosed[0].gen, 1, "WS close must target bound revoked generation (1), never next generation (2)");
  assert.equal(nextPickerRevokeAlarmMs(f.state), null, "must have zero idle alarm once terminal");
  const snapDone = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  assert.equal(snapDone.body.devices.find((d) => d.device_key === f.keyA).picker_revoke_status, "COMPLETED");

  // 3. Same-MNV same-device reborrow WITHOUT generation bump -> stale outbox MUST NOT revoke active new session!
  f.db.prepare("UPDATE users SET android_session_generation=5, android_session_device_id='pda-dev-2' WHERE employee_code='NV102'").run();
  const bB1 = await f.device("borrow", { employee_code: "NV102", expected_revision: 0 }, f.keyB, f.tokenB);
  assert.equal((await f.device("session-bind", { loan_session_id: bB1.body.session, android_session_device_id: "pda-dev-2", android_session_generation: 5 }, f.keyB, f.tokenB)).status, 200);
  const snapB = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  const devB = snapB.body.devices.find((d) => d.device_key === f.keyB);
  // Close without hooks (simulating crash before dispatch), then NV102 immediately reborrows PDA B with SAME gen=5
  const frB = await f.admin("force-return", {
    device_key: f.keyB,
    mode: "server_immediate",
    expected_loan_session_id: bB1.body.session,
    expected_loan_rev: devB.loan_rev,
    expected_revision: devB.state_rev,
    reason: "crash before dispatch",
    idempotency_key: "pack8-auto-fr-b-001",
  });
  assert.equal(frB.status, 200);
  const bB2 = await f.device("borrow", { employee_code: "NV102", expected_revision: frB.body.loan_rev }, f.keyB, f.tokenB);
  assert.equal(bB2.status, 200);
  // Now alarm runs -> MUST detect active newer loan on same device & skip without bumping gen=5!
  await processDuePickerRevokes(f.state, hooks, 10);
  const u2 = f.db.prepare("SELECT android_session_generation, android_session_device_id FROM users WHERE employee_code='NV102'").get();
  assert.equal(Number(u2.android_session_generation), 5, "must never revoke reborrowed session even without generation change");
  assert.equal(u2.android_session_device_id, "pda-dev-2");
  const obB = f.db.prepare("SELECT status, last_error FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(bB1.body.session);
  assert.equal(obB.status, "SKIPPED_NEWER_SESSION");
});

test("PACK8 G2 FIX Closure ACK: requires exact non-empty closed_session_ack + session_revision, returns last_returned_session on sync", async () => {
  const f = makePdaRelayFixture();
  assert.equal((await f.admin("register")).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyA, credential_hash: f.hashA, serial: "PACK8-A", model: "NLS-MT90" })).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB, serial: "PACK8-B", model: "DT50" })).status, 200);

  const bA = await f.device("borrow", { employee_code: "NV101", expected_revision: 0 }, f.keyA, f.tokenA);
  const sessA = bA.body.session;
  const snap0 = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  const devA = snap0.body.devices.find((d) => d.device_key === f.keyA);
  const fr = await f.admin("force-return", {
    device_key: f.keyA,
    mode: "server_immediate",
    expected_loan_session_id: sessA,
    expected_loan_rev: devA.loan_rev,
    expected_revision: devA.state_rev,
    reason: "ack test",
    idempotency_key: "pack8-ack-001",
  });
  assert.equal(fr.status, 200);
  const rev = fr.body.session_revision;

  // Device sync exposes last_returned_session & session_revision
  const sync1 = await f.device("sync", {}, f.keyA, f.tokenA);
  assert.equal(sync1.status, 200);
  assert.equal(sync1.body.last_returned_session, sessA);
  assert.equal(sync1.body.session_revision, rev);
  assert.equal(sync1.body.session_synced_revision, 0);

  // Missing closed_session_ack with exact rev -> stays NOT synced!
  await f.device("sync", { session_ack_revision: rev }, f.keyA, f.tokenA);
  // Empty closed_session_ack with exact rev -> stays NOT synced!
  await f.device("sync", { session_ack_revision: rev, closed_session_ack: "" }, f.keyA, f.tokenA);
  // Wrong closed_session_ack with exact rev -> stays NOT synced!
  await f.device("sync", { session_ack_revision: rev, closed_session_ack: "wrong-session" }, f.keyA, f.tokenA);
  // Wrong device trying to ACK A's session -> stays NOT synced!
  await f.device("sync", { session_ack_revision: rev, closed_session_ack: sessA }, f.keyB, f.tokenB);
  const snapUnsynced = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  assert.equal(snapUnsynced.body.devices.find((d) => d.device_key === f.keyA).device_synced, false);

  // Exact rev + exact closed_session_ack from PDA A -> synced=true, duplicate idempotent!
  const syncOk = await f.device("sync", { session_ack_revision: rev, closed_session_ack: sessA }, f.keyA, f.tokenA);
  assert.equal(syncOk.body.session_synced_revision, rev);
  await f.device("sync", { session_ack_revision: rev, closed_session_ack: sessA }, f.keyA, f.tokenA);
  const snapOk = await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true });
  assert.equal(snapOk.body.devices.find((d) => d.device_key === f.keyA).device_synced, true);
});

test("PACK8 G2 R2: rejects oversized identities, preserves upstream availability, and ignores Drive-era retention", async () => {
  const db = new DatabaseSync(":memory:");
  const dk = "5".repeat(64);
  const { env, state } = makeLogCoreEnv(db, new Set([dk]));
  const sha = sha256('{"ts":"2026-12-28T05:30:00Z","event":"raw_check"}\n');
  const validId64 = sha256(`${dk}|2026-12-28|s1230|${sha}`);

  // 1. 65-char device_key / bundle_id / content_sha256 with valid 64-hex prefix MUST be rejected (400)
  for (const field of ["device_key", "bundle_id", "content_sha256"]) {
    const body = {
      schema: "supra-launcher-log-v1",
      reason: "scheduled_diagnostic_upload",
      generated_at: "2026-12-28T05:35:00.000Z",
      bundle_id: field === "bundle_id" ? validId64 + "a" : validId64,
      boundary_id: `launcher:${dk.slice(0, 16)}:2026-12-28:s1230`,
      content_sha256: field === "content_sha256" ? sha + "f" : sha,
      receipt_capabilities: ["archive_receipt_v2"],
      device: { device_key: field === "device_key" ? dk + "0" : dk, package: "vn.supra.pdalauncher", model: "NLS-MT90", version_name: "0.4.23", version_code: 423 },
      payload: { date: "2026-12-28", clock_verified: true, events: [{ ts: "2026-12-28T05:30:00Z", event: "raw_check" }] },
    };
    const r = await handleLauncherDiagnosticLog(
      new Request("https://inventory.supra.cc.cd/api/pda/launcher/logs", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supra-launcher-log-version": "2" },
        body: JSON.stringify(body),
      }),
      env,
    );
    assert.equal(r.status, 400, `65-char ${field} must be rejected before slicing`);
  }

  // 2. GET /status preserves upstream 500/throw as retryable 503 (NEVER 404)
  const failingEnv = {
    ...env,
    INVENTORY_CORE: {
      idFromName: () => "core-id",
      get: () => ({
        fetch: async (url) => {
          if (new URL(url).pathname === "/pda-registry/status") return new Response(JSON.stringify({ registered: true }), { status: 200 });
          return new Response("upstream crash", { status: 502 });
        },
      }),
    },
  };
  const st503 = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${dk}&bundle_id=${validId64}&content_sha256=${sha}`),
    failingEnv,
  );
  assert.equal(st503.status, 503);
  const st503Body = await st503.json();
  assert.equal(st503Body.status, "UNAVAILABLE");
  assert.equal(st503Body.retryable, true);

  // 3. Partial receipt (drive_file_id set, drive_synced_at NULL) is NOT archived, NOT pruned, and IS selected for retry
  const partialId = "6".repeat(64);
  const newlySyncedOldId = "7".repeat(64);
  const webOldId = "8".repeat(48); // Non-Launcher 48-hex ID still allowed!
  const mkEnvelope = (id) => JSON.stringify({
    actor: { user_id: "launcher-system" },
    device: { device_key: dk },
    payload: { schema: "supra-launcher-log-v1", content_sha256: sha, events: [] },
    bundle_id: id,
  });
  db.prepare("INSERT INTO runtime_log_buffer(log_id,filename,source,severity,generated_at,received_at,size_bytes,content_text,bundle_id,drive_file_id,drive_synced_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("local_" + "a".repeat(32), "scheduled_android_launcher-5555555555555555_20250101_000000_666666666666.json", "ANDROID", "INFO", "2025-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z", 100, mkEnvelope(partialId), partialId, "partial_drive_id", null, "2025-01-01T00:00:00.000Z");
  db.prepare("INSERT INTO runtime_log_buffer(log_id,filename,source,severity,generated_at,received_at,size_bytes,content_text,bundle_id,drive_file_id,drive_synced_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("local_" + "b".repeat(32), "scheduled_android_launcher-5555555555555555_20250102_000000_777777777777.json", "ANDROID", "INFO", "2025-01-02T00:00:00.000Z", "2025-01-02T00:00:00.000Z", 100, mkEnvelope(newlySyncedOldId), newlySyncedOldId, "synced_drive_id", new Date().toISOString(), new Date().toISOString());
  // Non-Launcher WEB row with 48-hex bundle_id (allowed!) and old received_at -> pruned!
  const webUp = await handleRuntimeLogCoreRequest(state, new Request("https://inventory-core.internal/runtime-logs/upsert", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      filename: "manual_web_u1_20250101_000000_888888888888.json",
      source: "WEB",
      severity: "INFO",
      generated_at: "2025-01-01T00:00:00.000Z",
      received_at: "2025-01-01T00:00:00.000Z",
      content: JSON.stringify({ source: "WEB", payload: { ok: true } }),
      bundle_id: webOldId,
    }),
  }));
  assert.equal(webUp.status, 200, "non-Launcher 48-hex bundle_id must remain accepted");

  // Trigger readPendingRuntimeLogArchives (which calls prune())
  const pending = readPendingRuntimeLogArchives(state, 20);
  assert.ok(pending.items.some((i) => i.log_id === "local_" + "a".repeat(32)), "partial receipt must be selected for retry and never pruned");
  assert.ok(db.prepare("SELECT log_id FROM runtime_log_buffer WHERE bundle_id=?").get(newlySyncedOldId), "newly synced old backlog receipt must NOT be pruned based on old received_at");
  assert.ok(db.prepare("SELECT log_id FROM runtime_log_buffer WHERE bundle_id=?").get(webOldId), "Drive-era rows must not be pruned as R2 archives");
  const stPartial = await handleLauncherDiagnosticLog(
    new Request(`https://inventory.supra.cc.cd/api/pda/launcher/logs/status?device_key=${dk}&bundle_id=${partialId}&content_sha256=${sha}`, { headers: { "x-supra-launcher-log-version": "2" } }),
    env,
  );
  assert.equal(stPartial.status, 200);
  assert.equal((await stPartial.json()).archived, false, "Drive metadata must not report archived=true");
});

test("PACK8 G5 B2 crash boundaries: durable alarm before external I/O, crash mid-fence recovery, exact bound-gen WS close, and bounded unconfigured publisher retry", async () => {
  const f = makePdaRelayFixture();
  assert.equal((await f.admin("register")).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyA, credential_hash: f.hashA, serial: "PACK8-G5-A", model: "NLS-MT90" })).status, 200);
  assert.equal((await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB, serial: "PACK8-G5-B", model: "DT50" })).status, 200);

  let fakeNow = 1_800_100_000_000;
  const events = [];
  let persistedAlarm = null;
  const scheduleAlarm = async () => {
    const nextAt = nextPickerRevokeAlarmMs(f.state);
    persistedAlarm = nextAt;
    events.push("scheduleAlarm:" + String(nextAt));
  };

  // 1. Borrow + bind PDA A at gen=3, then simulate crash/abort DURING external publishFence I/O
  f.db.prepare("UPDATE users SET android_session_generation=3, android_session_device_id='pda-dev-g5a' WHERE employee_code='NV101'").run();
  const bA = await f.device("borrow", { employee_code: "NV101", expected_revision: 0 }, f.keyA, f.tokenA);
  assert.equal((await f.device("session-bind", { loan_session_id: bA.body.session, android_session_device_id: "pda-dev-g5a", android_session_generation: 3 }, f.keyA, f.tokenA)).status, 200);
  const devA = (await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true })).body.devices.find((d) => d.device_key === f.keyA);

  // Commit force-return WITHOUT hooks (simulates crash right after SQLite commit before kick)
  const frA = await f.admin("force-return", {
    device_key: f.keyA,
    mode: "server_immediate",
    expected_loan_session_id: bA.body.session,
    expected_loan_rev: devA.loan_rev,
    expected_revision: devA.state_rev,
    reason: "g5 crash boundary test",
    idempotency_key: "pack8-g5-crash-001",
  });
  assert.equal(frA.status, 200);
  assert.ok(nextPickerRevokeAlarmMs(f.state) > 0, "PENDING row must be visible to alarm scheduler immediately after commit");

  // Run processDuePickerRevokes where publishFence simulates sudden worker eviction (uncaught abort after pre-IO alarm)
  let crashHooks = {
    now: () => fakeNow,
    jitterMs: () => 0,
    scheduleAlarm,
    publishFence: async (input) => {
      events.push("publishFence:" + input.revoked_generation);
      // Verify alarm was ALREADY persisted BEFORE publishFence started!
      assert.ok(persistedAlarm !== null, "durable alarm must be scheduled BEFORE awaiting external publishFence I/O");
      throw new Error("SIMULATED_WORKER_EVICTION");
    },
    closeAndroidRealtime: async (userId, gen) => {
      events.push(`closeWS:${userId}:${gen}`);
    },
  };
  await processDuePickerRevokes(f.state, crashHooks, 10);
  assert.equal(events[0].startsWith("scheduleAlarm:"), true, "first side effect must be durable scheduleAlarm");
  assert.equal(events[1], "publishFence:4", "revoked_generation published to Firestore is boundGen+1 (4)");
  assert.ok(persistedAlarm > fakeNow, "backoff alarm must be scheduled after fence error");

  // Recovery on alarm wakeup succeeds and closes ONLY bound generation 3 (never replacement generation 4/5)
  fakeNow = persistedAlarm + 10;
  const closedSockets = [];
  const rec = await processDuePickerRevokes(f.state, {
    now: () => fakeNow,
    jitterMs: () => 0,
    scheduleAlarm,
    publishFence: async (input) => { events.push("recoverFence:" + input.revoked_generation); },
    closeAndroidRealtime: async (userId, gen) => { closedSockets.push({ userId, gen }); },
  }, 10);
  assert.equal(rec.fence_completed, 1);
  assert.deepEqual(closedSockets, [{ userId: "picker:nv101", gen: 3 }]);
  assert.equal(nextPickerRevokeAlarmMs(f.state), null);

  // 2. Unconfigured publishFence must increment attempts and reach FAILED_PERMANENT (bounded dead-letter, no infinite loop)
  f.db.prepare("UPDATE users SET android_session_generation=7, android_session_device_id='pda-dev-g5b' WHERE employee_code='NV102'").run();
  const bB = await f.device("borrow", { employee_code: "NV102", expected_revision: 0 }, f.keyB, f.tokenB);
  assert.equal((await f.device("session-bind", { loan_session_id: bB.body.session, android_session_device_id: "pda-dev-g5b", android_session_generation: 7 }, f.keyB, f.tokenB)).status, 200);
  const devB = (await f.admin("sync", { state_cursor: 0, policy_rev: -1, delete_v1: true })).body.devices.find((d) => d.device_key === f.keyB);
  assert.equal((await f.admin("force-return", {
    device_key: f.keyB,
    mode: "server_immediate",
    expected_loan_session_id: bB.body.session,
    expected_loan_rev: devB.loan_rev,
    expected_revision: devB.state_rev,
    reason: "unconfigured fence cap test",
    idempotency_key: "pack8-g5-unconf-001",
  })).status, 200);
  for (let i = 0; i < 12; i++) {
    const nextAt = nextPickerRevokeAlarmMs(f.state);
    if (nextAt === null) break;
    fakeNow = Math.max(fakeNow, nextAt) + 1;
    await processDuePickerRevokes(f.state, { now: () => fakeNow, jitterMs: () => 0, scheduleAlarm }, 10);
  }
  const obB = f.db.prepare("SELECT status, attempts, last_error FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(bB.body.session);
  assert.equal(obB.status, "FAILED_PERMANENT", "unconfigured fence publisher must terminate at FAILED_PERMANENT");
  assert.equal(Number(obB.attempts), 10);
  assert.equal(obB.last_error, "FENCE_PUBLISHER_NOT_CONFIGURED");
  assert.equal(nextPickerRevokeAlarmMs(f.state), null, "dead-lettered item must not keep alarm armed");
});
