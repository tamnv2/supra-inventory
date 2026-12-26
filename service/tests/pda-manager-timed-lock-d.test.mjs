import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { handlePdaManagerRelay } from "../src/pda-manager-relay.ts";

function fixture(extraKeys = []) {
  const db = new DatabaseSync(":memory:");
  const q = {
    exec(sql, ...args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return { toArray: () => stmt.all(...args) };
      stmt.run(...args);
      return { toArray: () => [] };
    },
  };
  const sockets = [];
  const state = {
    storage: {
      sql: q,
      transactionSync(fn) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const out = fn();
          db.exec("COMMIT");
          return out;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    },
    __sockets: sockets,
    getWebSockets(tag) {
      return tag ? sockets.filter((ws) => Array.isArray(ws.__tags) && ws.__tags.includes(tag)) : [...sockets];
    },
    acceptWebSocket(ws, tags = []) {
      ws.__tags = [...tags];
      sockets.push(ws);
    },
    setWebSocketAutoResponse(pair) {
      state.autoResponse = pair;
    },
    getWebSocketAutoResponseTimestamp(ws) {
      return ws.__autoResponseTimestamp || null;
    },
  };
  db.exec(
    "CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT);" +
      "CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT);",
  );
  db.exec(
    "INSERT INTO users(employee_code,display_name,contractor_name,status,role) VALUES('NV001','Synthetic A','Test','ACTIVE','PICKER');",
  );
  const key = "a".repeat(64);
  const other = "b".repeat(64);
  const token = "c".repeat(64);
  const hash = createHash("sha256").update(token).digest("hex");
  const allKeys = [key, other, ...extraKeys];
  for (let i = 0; i < allKeys.length; i++) {
    const k = allKeys[i];
    db.prepare("INSERT INTO app_config VALUES(?,?)").run(
      "pda_registry:" + k,
      JSON.stringify({ serial_normalized: i === 0 ? "ID:DEADBEEF01" : `SYNTHETIC-${i}`, model: "MT90" }),
    );
  }
  const admin1 = "11111111-1111-4111-8111-111111111111";
  async function call(kind, operation, body, headers) {
    const r = await handlePdaManagerRelay(
      state,
      new Request("https://inventory-core.internal/pda-manager/v1/" + kind + "/" + operation, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: r.status, body: await r.json() };
  }
  const a = (operation, body = {}, client = admin1, actor = "operator-a") =>
    call("admin", operation, { client_id: client, ...(operation === "register" ? { history_cursor: 0 } : {}), ...body }, { "x-pdam-actor": actor });
  const d = (operation, body = {}, k = key, t = token) =>
    call("device", operation, body, { "x-pdam-device": k, "x-pdam-token": t });
  return { db, a, d, key, other, hash, token, admin1, call, state, sockets };
}

function attachDeviceSocket(f, deviceKey, { connectedAt = Date.now(), expires = Date.now() + 600_000, generation = 1, credHash = f.hash } = {}) {
  f.db
    .prepare(
      "INSERT INTO pdam_ws_state(device_key,connection_generation,last_connected_at,last_disconnected_at) VALUES(?,?,?,0) ON CONFLICT(device_key) DO UPDATE SET connection_generation=excluded.connection_generation,last_connected_at=excluded.last_connected_at,last_disconnected_at=0",
    )
    .run(deviceKey, generation, connectedAt);
  const sent = [];
  const ws = {
    __tags: ["pdam:device", "pdam:device:" + deviceKey],
    __autoResponseTimestamp: connectedAt,
    sent,
    deserializeAttachment: () => ({
      pdam: true,
      role: "device",
      device_key: deviceKey,
      credential_hash: credHash,
      connected_at: connectedAt,
      last_message_at: connectedAt,
      expires,
      connection_generation: generation,
    }),
    send: (msg) => sent.push(msg),
    close() {},
  };
  f.sockets.push(ws);
  return ws;
}

test("Part D boundary: seen_at/last_sync_at 119s, 120s, 121s, 300s pass; 301s without WS rejects TIMED_LOCK_OFFLINE_OR_STALE", async () => {
  const f = fixture();
  await f.a("register");
  await f.a("enroll", { device_key: f.key, credential_hash: f.hash });
  await f.d("sync", { timed_lock_v1: true });

  for (const ageSec of [119, 120, 121, 300]) {
    const ts = Date.now() - ageSec * 1000 + (ageSec === 300 ? 500 : 0);
    f.db.prepare("UPDATE pdam_timed_lock SET seen_at=? WHERE device_key=?").run(ts, f.key);
    f.db.prepare("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?").run(ts, f.key);
    const res = await f.a("timed-lock", { device_keys: [f.key], minutes: 5 });
    assert.equal(res.status, 200, `expected age ${ageSec}s to succeed, got ${JSON.stringify(res.body)}`);
    assert.equal(res.body.accepted, 1);
  }

  // 301s stale and no WebSocket -> rejected
  const staleTs = Date.now() - 301_000;
  f.db.prepare("UPDATE pdam_timed_lock SET seen_at=? WHERE device_key=?").run(staleTs, f.key);
  f.db.prepare("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?").run(staleTs, f.key);
  const staleLegacy = await f.a("timed-lock", { device_keys: [f.key], minutes: 5 });
  assert.equal(staleLegacy.status, 409);
  assert.equal(staleLegacy.body.error_code, "TIMED_LOCK_UNSUPPORTED_OR_STALE");
  assert.equal(staleLegacy.body.reason_code, "TIMED_LOCK_OFFLINE_OR_STALE");
  assert.deepEqual(staleLegacy.body.failed_targets, [{ device_key: f.key, error_code: "TIMED_LOCK_OFFLINE_OR_STALE" }]);

  // minutes=0 unlock is still permitted while offline so PDA unlocks on reconnect
  const unlockOffline = await f.a("timed-lock", { device_keys: [f.key], minutes: 0 });
  assert.equal(unlockOffline.status, 200);
  f.db.close();
});

test("Part D WebSocket live connectivity: stale HTTP sync (>300s) passes while WS is live and fails after WS drops", async () => {
  const f = fixture();
  await f.a("register");
  await f.a("enroll", { device_key: f.key, credential_hash: f.hash });
  await f.d("sync", { timed_lock_v1: true });
  const staleTs = Date.now() - 600_000;
  f.db.prepare("UPDATE pdam_timed_lock SET seen_at=? WHERE device_key=?").run(staleTs, f.key);
  f.db.prepare("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?").run(staleTs, f.key);

  // Live WS -> online -> lock succeeds
  const ws = attachDeviceSocket(f, f.key);
  const liveRes = await f.a("timed-lock", { device_keys: [f.key], minutes: 10 });
  assert.equal(liveRes.status, 200);
  assert.equal(liveRes.body.accepted, 1);
  assert.equal(ws.sent.length, 1);

  // Drop WS -> offline -> lock rejected
  f.sockets.length = 0;
  const droppedRes = await f.a("timed-lock", { device_keys: [f.key], minutes: 10 });
  assert.equal(droppedRes.status, 409);
  assert.equal(droppedRes.body.reason_code, "TIMED_LOCK_OFFLINE_OR_STALE");
  f.db.close();
});

test("Part D per_target_v1 mixed batch: partial success, distinct error codes, preserves loan, notifies only accepted", async () => {
  const kIdle = "a".repeat(64);
  const kBorrowedWs = "b".repeat(64);
  const kOffline = "1".repeat(64);
  const kUnsupported = "2".repeat(64);
  const kMaint = "3".repeat(64);
  const kReapproval = "4".repeat(64);
  const kUnregistered = "9".repeat(64);

  const f = fixture([kOffline, kUnsupported, kMaint, kReapproval]);
  await f.a("register");
  for (const k of [kIdle, kBorrowedWs, kOffline, kUnsupported, kMaint, kReapproval]) {
    await f.a("enroll", { device_key: k, credential_hash: f.hash });
  }

  // Idle device synced with timed_lock_v1
  await f.d("sync", { timed_lock_v1: true }, kIdle);

  // Borrowed device with stale HTTP (>300s) but live WS
  const loan = await f.d("borrow", { employee_code: "NV001", expected_revision: 0 }, kBorrowedWs);
  assert.equal(loan.status, 200);
  await f.d("sync", { timed_lock_v1: true }, kBorrowedWs);
  const oldTs = Date.now() - 450_000;
  f.db.prepare("UPDATE pdam_timed_lock SET seen_at=? WHERE device_key=?").run(oldTs, kBorrowedWs);
  f.db.prepare("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?").run(oldTs, kBorrowedWs);
  const wsBorrowed = attachDeviceSocket(f, kBorrowedWs);

  // Offline device (>300s, no WS)
  await f.d("sync", { timed_lock_v1: true }, kOffline);
  f.db.prepare("UPDATE pdam_timed_lock SET seen_at=? WHERE device_key=?").run(oldTs, kOffline);
  f.db.prepare("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?").run(oldTs, kOffline);

  // Unsupported device: synced WITHOUT timed_lock_v1
  await f.d("sync", {}, kUnsupported);

  // Maintenance active device
  await f.d("sync", { timed_lock_v1: true }, kMaint);
  f.db
    .prepare(
      "INSERT INTO pdam_owner_maintenance(request_id,device_key,actor,auth_hash,loan_rev,expires_at,status,created_at,updated_at,error_code,target_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run("req-maint-1", kMaint, "owner", f.hash, 0, Date.now() + 600_000, "REQUESTED", Date.now(), Date.now(), "", "{}");

  // Reapproval pending device
  await f.d("sync", { timed_lock_v1: true }, kReapproval);
  f.db
    .prepare("INSERT INTO pdam_reapproval(device_key,revision,actor,requested_at,ack_at) VALUES(?,?,?,?,0)")
    .run(kReapproval, 1, "operator-a", Date.now());

  // Manual-only asset projection
  const added = await f.a("add-asset", { serial: "MANUALONLY01", model: "MT90", condition_state: "INTACT" });
  assert.equal(added.status, 200);
  const syncSnap = await f.a("sync", { state_cursor: 0, delete_v1: true });
  assert.equal(syncSnap.status, 200);
  const kManual = syncSnap.body.devices.find((x) => x.serial === "MANUALONLY01").device_key;

  // Attach device sockets to verify notification filtering
  const wsIdle = attachDeviceSocket(f, kIdle);
  const wsUnsupported = attachDeviceSocket(f, kUnsupported);
  wsIdle.sent.length = 0;
  wsBorrowed.sent.length = 0;
  wsUnsupported.sent.length = 0;

  const allTargets = [kIdle, kBorrowedWs, kOffline, kUnsupported, kMaint, kReapproval, kManual, kUnregistered];
  const res = await f.a("timed-lock", { device_keys: allTargets, minutes: 15, per_target_v1: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.accepted, 2);
  assert.equal(res.body.rejected, 6);
  assert.deepEqual(Object.keys(res.body.revisions).sort(), [kIdle, kBorrowedWs].sort());

  const byKey = Object.fromEntries(res.body.results.map((r) => [r.device_key, r]));
  assert.equal(byKey[kIdle].ok, true);
  assert.equal(byKey[kIdle].status, "PENDING_DELIVERY");
  assert.equal(byKey[kIdle].revision, 1);

  assert.equal(byKey[kBorrowedWs].ok, true);
  assert.equal(byKey[kBorrowedWs].status, "PENDING_DELIVERY");
  assert.equal(byKey[kBorrowedWs].revision, 1);

  assert.equal(byKey[kOffline].error_code, "TIMED_LOCK_OFFLINE_OR_STALE");
  assert.equal(byKey[kUnsupported].error_code, "TIMED_LOCK_UNSUPPORTED");
  assert.equal(byKey[kMaint].error_code, "PDA_MAINTENANCE_ACTIVE");
  assert.equal(byKey[kReapproval].error_code, "PDA_REAPPROVAL_PENDING");
  assert.equal(byKey[kManual].error_code, "MANUAL_ASSET_NOT_ENROLLED");
  assert.equal(byKey[kUnregistered].error_code, "PDA_NOT_REGISTERED");

  // Only accepted devices receive WS push; unsupported/rejected do not
  assert.equal(wsIdle.sent.length, 1);
  assert.equal(wsBorrowed.sent.length, 1);
  assert.equal(wsUnsupported.sent.length, 0);

  // Borrowed PDA loan is preserved intact
  const borrowedSync = await f.d("sync", { timed_lock_v1: true }, kBorrowedWs);
  assert.equal(borrowedSync.body.session, loan.body.session);
  assert.equal(borrowedSync.body.timed_lock.revision, 1);
  assert.ok(borrowedSync.body.timed_lock.remaining_ms > 0);

  // Local OTP unlock receipt clears exact revision; stale receipt cannot clear newer lock
  await f.d("sync", { timed_lock_v1: true, lock_received_revision: 1, lock_applied_revision: 1 }, kBorrowedWs);
  const localUnlocked = await f.d("sync", { timed_lock_v1: true, lock_local_unlock_revision: 1 }, kBorrowedWs);
  assert.equal(localUnlocked.status, 200);
  assert.equal(localUnlocked.body.timed_lock.until_ms, 0);
  assert.equal(localUnlocked.body.session, loan.body.session);

  // Issue lock rev 2, receive rev 2, then send stale local unlock rev 1 -> must NOT unlock rev 2
  const lock2 = await f.a("timed-lock", { device_keys: [kBorrowedWs], minutes: 10, per_target_v1: true });
  assert.equal(lock2.body.revisions[kBorrowedWs], 2);
  await f.d("sync", { timed_lock_v1: true, lock_received_revision: 2 }, kBorrowedWs);
  const staleLocal = await f.d("sync", { timed_lock_v1: true, lock_local_unlock_revision: 1 }, kBorrowedWs);
  assert.equal(staleLocal.status, 200);
  assert.ok(staleLocal.body.timed_lock.until_ms > 0, "stale local unlock rev 1 must not clear rev 2");

  // Legacy atomic mode still aborts entire batch without mutating valid device
  const atomicFail = await f.a("timed-lock", { device_keys: [kIdle, kUnsupported], minutes: 10 });
  assert.equal(atomicFail.status, 409);
  assert.equal(atomicFail.body.error_code, "TIMED_LOCK_UNSUPPORTED_OR_STALE");
  const idleAfterAtomicFail = await f.d("sync", { timed_lock_v1: true }, kIdle);
  assert.equal(idleAfterAtomicFail.body.timed_lock.revision, 1, "legacy atomic failure must not bump kIdle revision");

  f.db.close();
});

test("Part B/C/D sync metadata: admin sync advertises timed_lock_modes & asset_update_modes; device sync & otp-provision include authoritative serial", async () => {
  const f = fixture();
  await f.a("register");
  await f.a("enroll", { device_key: f.key, credential_hash: f.hash });

  const adminSync = await f.a("sync", { state_cursor: 0 });
  assert.equal(adminSync.status, 200);
  assert.deepEqual(adminSync.body.asset_update_modes, ["safe_no_recall", "department_loan_v1"]);
  assert.deepEqual(adminSync.body.timed_lock_modes, ["atomic_v1", "per_target_v1"]);

  const devSync = await f.d("sync", { timed_lock_v1: true });
  assert.equal(devSync.status, 200);
  assert.equal(devSync.body.serial, "ID:DEADBEEF01");

  const prov = await f.d("otp-provision", {});
  assert.equal(prov.status, 200);
  assert.equal(prov.body.serial, "ID:DEADBEEF01");

  const ack = await f.d("otp-provision-ack", { otp_key_version: prov.body.otp_key_version });
  assert.equal(ack.status, 200);

  const provAgain = await f.d("otp-provision", { current_version: prov.body.otp_key_version });
  assert.equal(provAgain.status, 200);
  assert.equal(provAgain.body.serial, "ID:DEADBEEF01");
  f.db.close();
});
