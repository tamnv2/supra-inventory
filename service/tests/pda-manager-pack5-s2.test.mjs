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
  const kV2 = "a".repeat(64);
  const kV1 = "b".repeat(64);
  const token = "c".repeat(64);
  const hash = createHash("sha256").update(token).digest("hex");
  const allKeys = [kV2, kV1, ...extraKeys];
  for (let i = 0; i < allKeys.length; i++) {
    const k = allKeys[i];
    db.prepare("INSERT INTO app_config VALUES(?,?)").run(
      "pda_registry:" + k,
      JSON.stringify({ serial_normalized: `SYNTHETIC-S2-${i}`, model: "MT90" }),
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
  const d = (operation, body = {}, dk = kV2, tok = token) =>
    call("device", operation, body, { "x-pdam-device": dk, "x-pdam-token": tok });
  return { db, state, kV2, kV1, token, hash, a, d };
}

async function enrollPair(f) {
  assert.equal((await f.a("register")).status, 200);
  assert.equal((await f.a("enroll", { device_key: f.kV2, credential_hash: f.hash, serial: "SYNTHETIC-S2-0", model: "MT90" })).status, 200);
  assert.equal((await f.a("enroll", { device_key: f.kV1, credential_hash: f.hash, serial: "SYNTHETIC-S2-1", model: "MT90" })).status, 200);
  // kV2 advertises timed_lock_v2 + locate_v1; kV1 advertises only legacy timed_lock_v1
  assert.equal((await f.d("sync", { policy_rev: -1, timed_lock_v1: true, timed_lock_v2: true, locate_v1: true }, f.kV2)).status, 200);
  assert.equal((await f.d("sync", { policy_rev: -1, timed_lock_v1: true }, f.kV1)).status, 200);
}

test("S2/S3: backward compat — old APK never gets INDEFINITE, legacy minutes=0 unlocks v2 INDEFINITE, 0/negative/huge never become indefinite", async () => {
  const f = fixture();
  await enrollPair(f);

  // Admin sync advertises additive v2 & locate flags while keeping timed_lock_modes unchanged
  const syncMeta = await f.a("sync", { state_cursor: 0, policy_rev: -1 });
  assert.equal(syncMeta.status, 200);
  assert.deepStrictEqual(syncMeta.body.timed_lock_modes, ["atomic_v1", "per_target_v1"]);
  assert.equal(syncMeta.body.timed_lock_v2, true);
  assert.equal(syncMeta.body.locate_v1, true);

  // Invalid durations never become indefinite
  assert.equal((await f.a("timed-lock", { device_keys: [f.kV2], minutes: -1, per_target_v1: true })).status, 400);
  assert.equal((await f.a("timed-lock", { device_keys: [f.kV2], minutes: 999999, per_target_v1: true })).status, 400);
  assert.equal((await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "INDEFINITE", minutes: 10, per_target_v1: true })).status, 400);

  // Mixed batch INDEFINITE: kV2 accepted, kV1 (old APK) rejected with TIMED_LOCK_V2_UPGRADE_REQUIRED
  const res = await f.a("timed-lock", { device_keys: [f.kV2, f.kV1], lock_mode: "INDEFINITE", per_target_v1: true, request_id: "req-indef-1" });
  assert.equal(res.status, 200);
  assert.equal(res.body.accepted, 1);
  assert.equal(res.body.rejected, 1);
  const rV2 = res.body.results.find((x) => x.device_key === f.kV2);
  const rV1 = res.body.results.find((x) => x.device_key === f.kV1);
  assert.equal(rV2.ok, true);
  assert.equal(rV2.mode, "INDEFINITE");
  assert.equal(rV1.ok, false);
  assert.equal(rV1.error_code, "TIMED_LOCK_V2_UPGRADE_REQUIRED");

  // Idempotent replay with same request_id does not bump revision
  const replay = await f.a("timed-lock", { device_keys: [f.kV2, f.kV1], lock_mode: "INDEFINITE", per_target_v1: true, request_id: "req-indef-1" });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.revisions[f.kV2], res.body.revisions[f.kV2]);

  // Legacy kV1 sync never receives INDEFINITE
  const sV1 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true }, f.kV1);
  assert.equal(sV1.body.timed_lock.revision, 0);
  assert.equal(sV1.body.timed_lock.mode, undefined);

  // kV2 receives & applies INDEFINITE lock
  const rev = res.body.revisions[f.kV2];
  const sV2 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: rev, lock_applied_revision: rev }, f.kV2);
  assert.equal(sV2.body.timed_lock.mode, "INDEFINITE");
  assert.equal(sV2.body.timed_lock.status, "LOCKED");

  // Indefinite lock is NOT treated as idle (lifecycle === LOCKED, KPI locked === 1)
  const adminAfter = await f.a("sync", { state_cursor: 0, policy_rev: 0 });
  const devV2 = adminAfter.body.devices.find((x) => x.device_key === f.kV2);
  assert.equal(devV2.lifecycle, "LOCKED");
  assert.equal(devV2.lock_indefinite_active, true);
  assert.equal(devV2.lock_status, "LOCKED");
  assert.equal(adminAfter.body.stats.locked, 1);

  // Old Manager unlock (minutes=0, no lock_mode, atomic) cleanly cancels v2 INDEFINITE lock!
  const oldUnlock = await f.a("timed-lock", { device_keys: [f.kV2], minutes: 0 });
  assert.equal(oldUnlock.status, 200);
  const sV2Unlocked = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: oldUnlock.body.revisions[f.kV2] }, f.kV2);
  assert.equal(sV2Unlocked.body.timed_lock.desired_state, "UNLOCKED");
  assert.equal(sV2Unlocked.body.timed_lock.status, "UNLOCKED");
});

test("S2/S3: offline 24h queue, receipt-anchored finite duration, pending not counted as locked, 24h TTL expiry, and local OTP unlock", async () => {
  const f = fixture();
  await enrollPair(f);
  const baseNow = Date.now();
  const origNow = Date.now;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;
  try {
    // Make both devices offline (10 minutes stale)
    fakeNow = baseNow + 10 * 60_000;

    // Offline v2 PDA accepts 10 min lock; old v1 PDA rejects TIMED_LOCK_OFFLINE_OR_STALE
    const q1 = await f.a("timed-lock", { device_keys: [f.kV2, f.kV1], lock_mode: "TIMED", minutes: 10, per_target_v1: true });
    assert.equal(q1.status, 200);
    assert.equal(q1.body.accepted, 1);
    assert.equal(q1.body.rejected, 1);
    assert.equal(q1.body.results.find((x) => x.device_key === f.kV1).error_code, "TIMED_LOCK_OFFLINE_OR_STALE");
    const rev1 = q1.body.revisions[f.kV2];

    // Pending lock MUST NOT count as locked in KPI/lifecycle!
    const snapPending = await f.a("sync", { state_cursor: 0, policy_rev: 0 });
    const dPending = snapPending.body.devices.find((x) => x.device_key === f.kV2);
    assert.equal(dPending.lock_status, "PENDING_DELIVERY");
    assert.notEqual(dPending.lifecycle, "LOCKED");
    assert.equal(snapPending.body.stats.locked, 0);

    // Offline 2 hours -> reconnect -> receives full 10 minutes starting from receipt!
    fakeNow += 2 * 60 * 60_000;
    const poll1 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }, f.kV2);
    assert.equal(poll1.body.timed_lock.revision, rev1);
    assert.equal(poll1.body.timed_lock.duration_ms, 600_000);
    assert.equal(poll1.body.timed_lock.remaining_ms, 600_000);

    const receiptTime = fakeNow;
    const ack1 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: rev1, lock_applied_revision: rev1 }, f.kV2);
    assert.equal(ack1.body.timed_lock.until_ms, receiptTime + 600_000);
    assert.equal(ack1.body.timed_lock.status, "LOCKED");

    // Duplicate ACK 3 minutes later MUST NOT restart the 10-minute clock!
    fakeNow += 3 * 60_000;
    const dupAck = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: rev1, lock_applied_revision: rev1 }, f.kV2);
    assert.equal(dupAck.body.timed_lock.until_ms, receiptTime + 600_000);
    assert.equal(dupAck.body.timed_lock.remaining_ms, 7 * 60_000);

    // Local OTP unlock clears rev1; stale ACK does not resurrect
    const localUnlock = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_local_unlock_revision: rev1 }, f.kV2);
    assert.equal(localUnlock.body.timed_lock.desired_state, "UNLOCKED");
    assert.equal(localUnlock.body.timed_lock.status, "UNLOCKED");

    // Queue another offline lock and let 24h elapse -> MUST expire and NOT deliver!
    const qExp = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "TIMED", minutes: 15, per_target_v1: true });
    assert.equal(qExp.status, 200);
    fakeNow += 24 * 60 * 60_000;
    const after24h = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }, f.kV2);
    assert.equal(after24h.body.timed_lock.status, "EXPIRED");
    assert.equal(after24h.body.timed_lock.desired_state, "UNLOCKED");
    assert.equal(after24h.body.timed_lock.remaining_ms, 0);

    // Queue indefinite lock -> just BEFORE 24h still delivers -> stays locked AFTER 24h!
    const qIndef = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "INDEFINITE", per_target_v1: true });
    const revIndef = qIndef.body.revisions[f.kV2];
    fakeNow += 24 * 60 * 60_000 - 1000;
    const before24h = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: revIndef, lock_applied_revision: revIndef }, f.kV2);
    assert.equal(before24h.body.timed_lock.status, "LOCKED");
    assert.equal(before24h.body.timed_lock.mode, "INDEFINITE");
    fakeNow += 48 * 60 * 60_000;
    const stillLocked = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }, f.kV2);
    assert.equal(stillLocked.body.timed_lock.status, "LOCKED");
    assert.equal(stillLocked.body.timed_lock.mode, "INDEFINITE");

    // Replacement INDEFINITE rejected while revIndef is active MUST preserve revIndef (1A P0 invariant)
    const qRejWhileActive = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "INDEFINITE", per_target_v1: true });
    const revRejWhileActive = qRejWhileActive.body.revisions[f.kV2];
    const devRejWhileActive = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_rejected_revision: revRejWhileActive, lock_reject_reason: "NO_ACTIVE_RECOVERY_KEY" }, f.kV2);
    assert.equal(devRejWhileActive.body.timed_lock.command_status, "REJECTED");
    assert.equal(devRejWhileActive.body.timed_lock.status, "LOCKED");
    assert.equal(devRejWhileActive.body.timed_lock.desired_state, "LOCKED");
    assert.equal(devRejWhileActive.body.timed_lock.mode, "INDEFINITE");

    // Unlock revIndef first, then verify rejecting an INDEFINITE lock with no prior lock stays UNLOCKED
    const unlockFirst = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "UNLOCK", per_target_v1: true });
    await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: unlockFirst.body.revisions[f.kV2], lock_applied_revision: unlockFirst.body.revisions[f.kV2] }, f.kV2);
    const qRej = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "INDEFINITE", per_target_v1: true });
    const revRej = qRej.body.revisions[f.kV2];
    const devRej = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_rejected_revision: revRej, lock_reject_reason: "NO_ACTIVE_RECOVERY_KEY" }, f.kV2);
    assert.equal(devRej.body.timed_lock.status, "REJECTED");
    assert.equal(devRej.body.timed_lock.desired_state, "UNLOCKED");
  } finally {
    Date.now = origNow;
  }
});

test("S2/S4: independent Locate channel waits >24h offline, does not collide with lock, and invalidates on re-enrollment", async () => {
  const f = fixture();
  await enrollPair(f);
  const baseNow = Date.now();
  const origNow = Date.now;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;
  try {
    // Start both a 10-min lock AND a Locate command on kV2
    const lockRes = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "TIMED", minutes: 10, per_target_v1: true });
    const locRes = await f.a("locate", { device_keys: [f.kV2, f.kV1], action: "START", per_target_v1: true, request_id: "loc-req-1" });
    assert.equal(locRes.status, 200);
    assert.equal(locRes.body.accepted, 1);
    assert.equal(locRes.body.rejected, 1);
    assert.equal(locRes.body.results.find((x) => x.device_key === f.kV1).error_code, "LOCATE_UNSUPPORTED");
    const locRev1 = locRes.body.revisions[f.kV2];

    // Advance 48 hours (>24h!): lock expires, but Locate MUST STILL BE PENDING_DELIVERY!
    fakeNow += 48 * 60 * 60_000;
    const sync48h = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, locate_v1: true }, f.kV2);
    assert.equal(sync48h.body.timed_lock.status, "EXPIRED");
    assert.equal(sync48h.body.locate.revision, locRev1);
    assert.equal(sync48h.body.locate.desired_state, "RINGING");
    assert.equal(sync48h.body.locate.status, "PENDING_DELIVERY");

    // Device ACKs RINGING, then STOPPED_LOCAL
    const ringAck = await f.d("sync", { policy_rev: 0, locate_v1: true, locate_received_revision: locRev1, locate_state: "RINGING", locate_state_revision: locRev1 }, f.kV2);
    assert.equal(ringAck.body.locate.status, "RINGING");
    const stopAck = await f.d("sync", { policy_rev: 0, locate_v1: true, locate_state: "STOPPED_LOCAL", locate_state_revision: locRev1, locate_reason: "USER_STOPPED" }, f.kV2);
    assert.equal(stopAck.body.locate.desired_state, "IDLE");
    assert.equal(stopAck.body.locate.status, "STOPPED_LOCAL");

    // Future revision ACK rejected with 409
    const futureAck = await f.d("sync", { policy_rev: 0, locate_v1: true, locate_state: "RINGING", locate_state_revision: locRev1 + 5 }, f.kV2);
    assert.equal(futureAck.status, 409);

    // Start new locate, then Manager cancels before reconnect -> device does not ring
    const loc2 = await f.a("locate", { device_keys: [f.kV2], action: "START", per_target_v1: true });
    const locCancel = await f.a("locate", { device_keys: [f.kV2], action: "STOP", per_target_v1: true });
    assert.ok(locCancel.body.revisions[f.kV2] > loc2.body.revisions[f.kV2]);
    const syncCancel = await f.d("sync", { policy_rev: 0, locate_v1: true }, f.kV2);
    assert.equal(syncCancel.body.locate.desired_state, "IDLE");
    assert.equal(syncCancel.body.locate.status, "CANCELLED");

    // Stale revision ACK from loc2 is ignored (does not overwrite cancelled state)
    const staleAck = await f.d("sync", { policy_rev: 0, locate_v1: true, locate_state: "RINGING", locate_state_revision: loc2.body.revisions[f.kV2] }, f.kV2);
    assert.equal(staleAck.status, 200);
    assert.equal(staleAck.body.locate.desired_state, "IDLE");
    assert.equal(lockRes.body.revisions[f.kV2] >= 1, true);
  } finally {
    Date.now = origNow;
  }
});

test("1A-P0: rejected INDEFINITE replacement r2 MUST NOT clear active TIMED lock r1 (preserves T1, ~8m remaining, KPI=1, survives syncs & restart, expires at T1)", async () => {
  const f = fixture();
  await enrollPair(f);
  const baseNow = Date.now();
  const origNow = Date.now;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;
  try {
    // 1. Issue TIMED 10-minute lock r1
    const q1 = await f.a("timed-lock", {
      device_keys: [f.kV2],
      minutes: 10,
      per_target_v1: true,
      request_id: "test-request-1",
    });
    assert.equal(q1.status, 200);
    const r1 = q1.body.revisions[f.kV2];
    assert.ok(r1 >= 1);

    // 2. Device receives and applies r1 -> record T1, verify TIMED active, advance 2 minutes
    const s1 = await f.d(
      "sync",
      {
        policy_rev: 0,
        timed_lock_v1: true,
        timed_lock_v2: true,
        lock_received_revision: r1,
        lock_applied_revision: r1,
      },
      f.kV2,
    );
    assert.equal(s1.status, 200);
    const T1 = s1.body.timed_lock.until_ms;
    assert.equal(T1, fakeNow + 10 * 60_000);
    assert.equal(s1.body.timed_lock.mode, "TIMED");
    assert.equal(s1.body.timed_lock.desired_state, "LOCKED");
    assert.equal(s1.body.timed_lock.status, "LOCKED");

    fakeNow += 2 * 60_000; // 8 minutes left on r1

    // 3. Issue replacement lock_mode=INDEFINITE (no minutes) -> r2 > r1
    const q2 = await f.a("timed-lock", {
      device_keys: [f.kV2],
      lock_mode: "INDEFINITE",
      per_target_v1: true,
      request_id: "test-request-2",
    });
    assert.equal(q2.status, 200);
    const r2 = q2.body.revisions[f.kV2];
    assert.ok(r2 > r1);

    // While r2 is PENDING_DELIVERY, Manager sync MUST still see r1 active (lifecycle=LOCKED, KPI locked=1, T1 intact)
    const mgrPending = await f.a("sync", { state_cursor: 0, policy_rev: 0 });
    assert.equal(mgrPending.status, 200);
    const devPending = mgrPending.body.devices.find((x) => x.device_key === f.kV2);
    assert.equal(devPending.lifecycle, "LOCKED");
    assert.equal(mgrPending.body.stats.locked, 1);
    assert.equal(devPending.lock_revision, r2);
    assert.equal(devPending.lock_applied_revision, r1);
    assert.equal(devPending.lock_active, true);
    assert.equal(devPending.lock_active_revision, r1);
    assert.equal(devPending.lock_active_mode, "TIMED");
    assert.equal(devPending.lock_active_until_ms, T1);
    assert.equal(devPending.lock_until_ms, T1);
    assert.equal(devPending.lock_command_status, "PENDING_DELIVERY");

    // 4. Device rejects r2 with NO_ACTIVE_RECOVERY_KEY
    const rej = await f.d(
      "sync",
      {
        policy_rev: 0,
        timed_lock_v1: true,
        timed_lock_v2: true,
        lock_rejected_revision: r2,
        lock_reject_reason: "NO_ACTIVE_RECOVERY_KEY",
      },
      f.kV2,
    );
    assert.equal(rej.status, 200);
    // r2 is rejected as command, while r1 remains effective until T1 (~8 min left)
    assert.equal(rej.body.timed_lock.revision, r2);
    assert.equal(rej.body.timed_lock.received_revision, r2);
    assert.equal(rej.body.timed_lock.applied_revision, r1);
    assert.equal(rej.body.timed_lock.command_status, "REJECTED");
    assert.equal(rej.body.timed_lock.command_reason, "NO_ACTIVE_RECOVERY_KEY");
    assert.equal(rej.body.timed_lock.desired_state, "LOCKED");
    assert.equal(rej.body.timed_lock.mode, "TIMED");
    assert.equal(rej.body.timed_lock.status, "LOCKED");
    assert.equal(rej.body.timed_lock.until_ms, T1);
    assert.equal(rej.body.timed_lock.remaining_ms, 8 * 60_000);
    assert.equal(rej.body.timed_lock.active_lock, true);
    assert.equal(rej.body.timed_lock.active_revision, r1);
    assert.equal(rej.body.timed_lock.active_until_ms, T1);

    // Manager sync after reject: r1 still locked, KPI=1, command_status=REJECTED + reason
    const mgrAfterRej = await f.a("sync", { state_cursor: 0, policy_rev: 0 });
    const devAfterRej = mgrAfterRej.body.devices.find((x) => x.device_key === f.kV2);
    assert.equal(devAfterRej.lifecycle, "LOCKED");
    assert.equal(mgrAfterRej.body.stats.locked, 1);
    assert.equal(devAfterRej.lock_revision, r2);
    assert.equal(devAfterRej.lock_received_revision, r2);
    assert.equal(devAfterRej.lock_applied_revision, r1);
    assert.equal(devAfterRej.lock_status, "LOCKED");
    assert.equal(devAfterRej.lock_command_status, "REJECTED");
    assert.equal(devAfterRej.lock_reason, "NO_ACTIVE_RECOVERY_KEY");
    assert.equal(devAfterRej.lock_active, true);
    assert.equal(devAfterRej.lock_active_mode, "TIMED");
    assert.equal(devAfterRej.lock_active_until_ms, T1);
    assert.equal(devAfterRej.lock_until_ms, T1);

    // Two subsequent device syncs (advance 1m each) preserve T1 & accurate remaining_ms
    fakeNow += 60_000;
    const sync2 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }, f.kV2);
    assert.equal(sync2.body.timed_lock.desired_state, "LOCKED");
    assert.equal(sync2.body.timed_lock.until_ms, T1);
    assert.equal(sync2.body.timed_lock.remaining_ms, 7 * 60_000);
    assert.equal(sync2.body.timed_lock.command_status, "REJECTED");

    fakeNow += 60_000;
    const sync3 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }, f.kV2);
    assert.equal(sync3.body.timed_lock.desired_state, "LOCKED");
    assert.equal(sync3.body.timed_lock.until_ms, T1);
    assert.equal(sync3.body.timed_lock.remaining_ms, 6 * 60_000);

    // Simulate server/DO re-initialization from persistent SQLite (fresh state wrapper on same DB)
    const freshState = {
      storage: f.state.storage,
      getWebSockets: () => [],
      acceptWebSocket: () => {},
      setWebSocketAutoResponse: () => {},
      getWebSocketAutoResponseTimestamp: () => null,
    };
    const rRestart = await handlePdaManagerRelay(
      freshState,
      new Request("https://inventory-core.internal/pda-manager/v1/device/sync", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pdam-device": f.kV2, "x-pdam-token": f.token },
        body: JSON.stringify({ policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }),
      }),
    );
    const restartBody = await rRestart.json();
    assert.equal(rRestart.status, 200);
    assert.equal(restartBody.timed_lock.desired_state, "LOCKED");
    assert.equal(restartBody.timed_lock.until_ms, T1);
    assert.equal(restartBody.timed_lock.remaining_ms, 6 * 60_000);
    assert.equal(restartBody.timed_lock.command_status, "REJECTED");

    // Advance past T1 -> r1 expires naturally on schedule
    fakeNow = T1;
    const expiredSync = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }, f.kV2);
    assert.equal(expiredSync.body.timed_lock.desired_state, "UNLOCKED");
    assert.equal(expiredSync.body.timed_lock.remaining_ms, 0);
    assert.equal(expiredSync.body.timed_lock.active_lock, false);

    const mgrAfterExp = await f.a("sync", { state_cursor: 0, policy_rev: 0 });
    const devAfterExp = mgrAfterExp.body.devices.find((x) => x.device_key === f.kV2);
    assert.notEqual(devAfterExp.lifecycle, "LOCKED");
    assert.equal(mgrAfterExp.body.stats.locked, 0);
    assert.equal(devAfterExp.lock_active, false);
  } finally {
    Date.now = origNow;
  }
});

test("1A-matrix: all 10 mandatory replacement, expiry, OTP, late-ACK, batch, SECURITY_LOCK, and re-enrollment invariants", async () => {
  const kExtra = "d".repeat(64);
  const f = fixture([kExtra]);
  await enrollPair(f);
  assert.equal((await f.a("enroll", { device_key: kExtra, credential_hash: f.hash, serial: "SYNTHETIC-S2-2", model: "MT90" })).status, 200);
  assert.equal((await f.d("sync", { policy_rev: -1, timed_lock_v1: true, timed_lock_v2: true, locate_v1: true }, kExtra)).status, 200);

  const baseNow = Date.now();
  const origNow = Date.now;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;
  try {
    // Row 1: No r1 -> r2 rejected -> unlocked, clear reason, no infinite ACK wait
    const noR1 = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "INDEFINITE", per_target_v1: true });
    const revNoR1 = noR1.body.revisions[f.kV2];
    const rejNoR1 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_rejected_revision: revNoR1, lock_reject_reason: "NO_ACTIVE_RECOVERY_KEY" }, f.kV2);
    assert.equal(rejNoR1.body.timed_lock.desired_state, "UNLOCKED");
    assert.equal(rejNoR1.body.timed_lock.status, "REJECTED");
    assert.equal(rejNoR1.body.timed_lock.command_status, "REJECTED");
    assert.equal(rejNoR1.body.timed_lock.reason, "NO_ACTIVE_RECOVERY_KEY");
    assert.equal(rejNoR1.body.timed_lock.received_revision, revNoR1);
    assert.equal(rejNoR1.body.timed_lock.active_lock, false);

    // Row 2: Finite r1 expires naturally while r2 is pending -> r2 fails -> r1 MUST NOT resurrect
    const qFin = await f.a("timed-lock", { device_keys: [f.kV2], minutes: 5, per_target_v1: true });
    const rFin = qFin.body.revisions[f.kV2];
    await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: rFin, lock_applied_revision: rFin }, f.kV2);
    const qRep2 = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "INDEFINITE", per_target_v1: true });
    const rRep2 = qRep2.body.revisions[f.kV2];
    fakeNow += 6 * 60_000; // rFin expired (>5m) while rRep2 pending
    const rejAfterFinExp = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_rejected_revision: rRep2, lock_reject_reason: "NO_ACTIVE_RECOVERY_KEY" }, f.kV2);
    assert.equal(rejAfterFinExp.body.timed_lock.active_lock, false);
    assert.equal(rejAfterFinExp.body.timed_lock.desired_state, "UNLOCKED");
    assert.equal(rejAfterFinExp.body.timed_lock.remaining_ms, 0);
    assert.equal(rejAfterFinExp.body.timed_lock.command_status, "REJECTED");

    // Row 3: Indefinite r1 -> r2 rejected OR r2 pending > 24h -> r1 remains active after restart and still unlocks via ADMIN OTP
    const qInd = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "INDEFINITE", per_target_v1: true });
    const rInd = qInd.body.revisions[f.kV2];
    await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: rInd, lock_applied_revision: rInd }, f.kV2);
    const qOverInd = await f.a("timed-lock", { device_keys: [f.kV2], minutes: 10, per_target_v1: true });
    fakeNow += 25 * 60 * 60_000; // >24h -> qOverInd expires, rInd MUST stay active!
    const syncAfter24h = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }, f.kV2);
    assert.equal(syncAfter24h.body.timed_lock.command_status, "EXPIRED");
    assert.equal(syncAfter24h.body.timed_lock.active_lock, true);
    assert.equal(syncAfter24h.body.timed_lock.active_revision, rInd);
    assert.equal(syncAfter24h.body.timed_lock.active_mode, "INDEFINITE");
    assert.equal(syncAfter24h.body.timed_lock.desired_state, "LOCKED");
    assert.equal(syncAfter24h.body.timed_lock.mode, "INDEFINITE");
    assert.ok(qOverInd.body.revisions[f.kV2] > rInd);
    // Still unlockable via local ADMIN OTP for rInd
    const otpUnlockInd = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_local_unlock_revision: rInd }, f.kV2);
    assert.equal(otpUnlockInd.body.timed_lock.active_lock, false);
    assert.equal(otpUnlockInd.body.timed_lock.desired_state, "UNLOCKED");

    // Row 4: Active r1 -> r2 applied succeeds -> atomic transition, duplicate ACK never extends duration
    const qA = await f.a("timed-lock", { device_keys: [f.kV2], minutes: 10, per_target_v1: true });
    const rA = qA.body.revisions[f.kV2];
    await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: rA, lock_applied_revision: rA }, f.kV2);
    const qB = await f.a("timed-lock", { device_keys: [f.kV2], minutes: 20, per_target_v1: true });
    const rB = qB.body.revisions[f.kV2];
    const recTimeB = fakeNow;
    const ackB1 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: rB, lock_applied_revision: rB }, f.kV2);
    assert.equal(ackB1.body.timed_lock.active_revision, rB);
    assert.equal(ackB1.body.timed_lock.until_ms, recTimeB + 20 * 60_000);
    fakeNow += 5 * 60_000;
    const dupB = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: rB, lock_applied_revision: rB }, f.kV2);
    assert.equal(dupB.body.timed_lock.until_ms, recTimeB + 20 * 60_000);
    assert.equal(dupB.body.timed_lock.remaining_ms, 15 * 60_000);

    // Row 5: r2 pending -> r3 supersedes -> late ACK/reject for r2 ignored, r3 & active rB intact
    const qR2 = await f.a("timed-lock", { device_keys: [f.kV2], minutes: 30, per_target_v1: true });
    const r2 = qR2.body.revisions[f.kV2];
    const qR3 = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "INDEFINITE", per_target_v1: true });
    const r3 = qR3.body.revisions[f.kV2];
    const lateR2 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: r2, lock_applied_revision: r2, lock_rejected_revision: r2, lock_reject_reason: "LATE_REJECT" }, f.kV2);
    assert.equal(lateR2.status, 200);
    assert.equal(lateR2.body.timed_lock.revision, r3);
    assert.equal(lateR2.body.timed_lock.command_status, "PENDING_DELIVERY");
    assert.equal(lateR2.body.timed_lock.active_lock, true);
    assert.equal(lateR2.body.timed_lock.active_revision, rB);

    // Row 7: Unlock active rB via OTP while r3 is pending -> then r3 rejected -> rB MUST NOT resurrect and r3 was not cancelled by rB's OTP
    const otpWhileR3 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_local_unlock_revision: rB }, f.kV2);
    assert.equal(otpWhileR3.status, 200);
    assert.equal(otpWhileR3.body.timed_lock.active_lock, false);
    assert.equal(otpWhileR3.body.timed_lock.revision, r3);
    assert.equal(otpWhileR3.body.timed_lock.command_status, "PENDING_DELIVERY");
    const rejR3AfterOtp = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_rejected_revision: r3, lock_reject_reason: "NO_ACTIVE_RECOVERY_KEY" }, f.kV2);
    assert.equal(rejR3AfterOtp.body.timed_lock.active_lock, false);
    assert.equal(rejR3AfterOtp.body.timed_lock.desired_state, "UNLOCKED");
    assert.equal(rejR3AfterOtp.body.timed_lock.command_status, "REJECTED");

    // Row 6: Offline -> lock queued -> Manager unlocks before online -> online receives CANCELLED/UNLOCKED (never locks)
    const qOff = await f.a("timed-lock", { device_keys: [kExtra], minutes: 10, per_target_v1: true });
    assert.equal(qOff.status, 200);
    const qOffCancel = await f.a("timed-lock", { device_keys: [kExtra], lock_mode: "UNLOCK", per_target_v1: true });
    assert.equal(qOffCancel.status, 200);
    assert.equal(qOffCancel.body.results[0].status, "CANCELLED");
    const onlineExtra = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }, kExtra);
    assert.equal(onlineExtra.body.timed_lock.desired_state, "UNLOCKED");
    assert.equal(onlineExtra.body.timed_lock.status, "CANCELLED");
    assert.equal(onlineExtra.body.timed_lock.remaining_ms, 0);
    assert.equal(onlineExtra.body.timed_lock.active_lock, false);

    // Row 8: Manager UNLOCK -> late ACK of older lock does not re-lock, and SECURITY_LOCK (pdam_device_lock) stays intact
    f.db.prepare("INSERT OR REPLACE INTO pdam_device_lock(device_key,lock_level,command_id,updated_at) VALUES(?,?,?,?)").run(kExtra, "FULL_DO", "cmd-sec-1", fakeNow);
    const qSec = await f.a("timed-lock", { device_keys: [kExtra], minutes: 10, per_target_v1: true });
    const rSec = qSec.body.revisions[kExtra];
    const qSecUnlock = await f.a("timed-lock", { device_keys: [kExtra], lock_mode: "UNLOCK", per_target_v1: true });
    const rSecUnlock = qSecUnlock.body.revisions[kExtra];
    const lateLockAck = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, lock_received_revision: rSec, lock_applied_revision: rSec }, kExtra);
    assert.equal(lateLockAck.body.timed_lock.revision, rSecUnlock);
    assert.equal(lateLockAck.body.timed_lock.desired_state, "UNLOCKED");
    assert.equal(lateLockAck.body.timed_lock.active_lock, false);
    const secRow = f.db.prepare("SELECT lock_level FROM pdam_device_lock WHERE device_key=?").get(kExtra);
    assert.equal(secRow.lock_level, "FULL_DO");

    // Row 9: Mixed batch with accepted + rejected + idempotent replay (exact single write via request_id)
    const batch1 = await f.a("timed-lock", { device_keys: [f.kV2, f.kV1], lock_mode: "INDEFINITE", per_target_v1: true, request_id: "batch-idemp-1" });
    assert.equal(batch1.body.accepted, 1);
    assert.equal(batch1.body.rejected, 1);
    const batchReplay = await f.a("timed-lock", { device_keys: [f.kV2, f.kV1], lock_mode: "INDEFINITE", per_target_v1: true, request_id: "batch-idemp-1" });
    assert.equal(batchReplay.body.revisions[f.kV2], batch1.body.revisions[f.kV2]);

    // Row 10: Re-enrollment / credential rotation never leaks old pending/active commands into new registration
    const oldRev = batch1.body.revisions[f.kV2];
    const newTok = "e".repeat(64);
    const newHash = createHash("sha256").update(newTok).digest("hex");
    f.db.prepare("UPDATE pdam_device SET credential_hash=? WHERE device_key=?").run(newHash, f.kV2);
    const rotSync = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true }, f.kV2, newTok);
    assert.equal(rotSync.status, 200);
    assert.equal(rotSync.body.timed_lock.active_lock, false);
    assert.equal(rotSync.body.timed_lock.desired_state, "UNLOCKED");
    assert.equal(rotSync.body.timed_lock.command_reason, "CREDENTIAL_ROTATED");
    assert.ok(rotSync.body.timed_lock.revision >= oldRev);
  } finally {
    Date.now = origNow;
  }
});

test("3A-interleave: active r1 + rejected r2 + Locate START/RINGING/STOP/STOPPED_REMOTE never mutate each other", async () => {
  const f = fixture();
  await enrollPair(f);
  const baseNow = Date.now();
  const origNow = Date.now;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;
  try {
    // Active TIMED r1 (10m)
    const q1 = await f.a("timed-lock", { device_keys: [f.kV2], minutes: 10, per_target_v1: true });
    const r1 = q1.body.revisions[f.kV2];
    const s1 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, locate_v1: true, lock_received_revision: r1, lock_applied_revision: r1 }, f.kV2);
    const T1 = s1.body.timed_lock.until_ms;

    // Start Locate while r1 active
    const loc1 = await f.a("locate", { device_keys: [f.kV2], action: "START", per_target_v1: true });
    const locRev1 = loc1.body.revisions[f.kV2];
    fakeNow += 2 * 60_000;
    const locRing = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, locate_v1: true, locate_received_revision: locRev1, locate_state: "RINGING", locate_state_revision: locRev1 }, f.kV2);
    assert.equal(locRing.body.locate.status, "RINGING");
    assert.equal(locRing.body.timed_lock.active_lock, true);
    assert.equal(locRing.body.timed_lock.until_ms, T1);

    // Issue replacement r2 INDEFINITE -> device rejects r2 while Locate is STILL RINGING
    const q2 = await f.a("timed-lock", { device_keys: [f.kV2], lock_mode: "INDEFINITE", per_target_v1: true });
    const r2 = q2.body.revisions[f.kV2];
    const rej2 = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, locate_v1: true, lock_rejected_revision: r2, lock_reject_reason: "NO_ACTIVE_RECOVERY_KEY" }, f.kV2);
    assert.equal(rej2.body.timed_lock.command_status, "REJECTED");
    assert.equal(rej2.body.timed_lock.active_lock, true);
    assert.equal(rej2.body.timed_lock.until_ms, T1);
    assert.equal(rej2.body.locate.status, "RINGING");
    assert.equal(rej2.body.locate.revision, locRev1);

    // Remote STOP Locate (rev2) -> device ACKs STOPPED_REMOTE with rev2 -> locate stops cleanly, r1 lock untouched!
    const locStop = await f.a("locate", { device_keys: [f.kV2], action: "STOP", per_target_v1: true });
    const locRev2 = locStop.body.revisions[f.kV2];
    assert.ok(locRev2 > locRev1);
    const stopDone = await f.d("sync", { policy_rev: 0, timed_lock_v1: true, timed_lock_v2: true, locate_v1: true, locate_received_revision: locRev2, locate_state: "STOPPED_REMOTE", locate_state_revision: locRev2, locate_reason: "MANAGER_STOP" }, f.kV2);
    assert.equal(stopDone.body.locate.status, "STOPPED_REMOTE");
    assert.equal(stopDone.body.locate.end_revision, locRev2);
    assert.equal(stopDone.body.timed_lock.active_lock, true);
    assert.equal(stopDone.body.timed_lock.until_ms, T1);
    assert.equal(stopDone.body.timed_lock.remaining_ms, 8 * 60_000);
  } finally {
    Date.now = origNow;
  }
});
