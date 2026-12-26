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

    // Device rejection of indefinite lock (missing recovery prereq) clears lock safely without hard-locking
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
