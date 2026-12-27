import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  handlePdaManagerRelay,
  resolveBusinessDayForLogin,
  closeSessionShiftRecord,
} from "../src/pda-manager-relay.ts";

// Helper: parse Vietnam local wall-clock time (Asia/Ho_Chi_Minh = UTC+7, no DST) into epoch ms.
function vnMs(isoLocal) {
  return Date.parse(`${isoLocal}+07:00`);
}

let workerPromise;
async function loadWorker() {
  if (!workerPromise) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "cloudflare:workers") {
          return {
            shortCircuit: true,
            url: "data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env;}}",
          };
        }
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const base = dirname(fileURLToPath(context.parentURL));
          for (const ext of [".ts", "/index.ts"]) {
            const target = resolve(base, specifier + ext);
            if (existsSync(target)) return { shortCircuit: true, url: "file:///" + target.replace(/\\/g, "/") };
          }
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.startsWith("file:") && url.endsWith(".ts")) {
          const source = readFileSync(fileURLToPath(url), "utf8");
          return { format: "module", source: stripTypeScriptTypes(source, { mode: "transform" }), shortCircuit: true };
        }
        return nextLoad(url, context);
      },
    });
    workerPromise = (async () => (await import("../src/index.ts")).default)();
  }
  return workerPromise;
}

function createDirectFixture() {
  const db = new DatabaseSync(":memory:");
  const q = {
    exec(sql, ...args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return { toArray: () => stmt.all(...args) };
      stmt.run(...args);
      return { toArray: () => [] };
    },
  };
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
  };
  db.exec(
    "CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT);" +
      "CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT);",
  );
  db.exec(
    "INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id) VALUES" +
      "('00123','Nguyen Van A','SUPRA','ACTIVE','PICKER','picker:00123')," +
      "('00456','Tran Thi B','SUPRA','ACTIVE','PICKER','picker:00456')," +
      "('OP01','Operator 1','SUPRA','ACTIVE','ADMIN','admin:op01');",
  );
  const kA = "a".repeat(64);
  const kB = "b".repeat(64);
  const kC = "c".repeat(64);
  const tok = "d".repeat(64);
  const hash = createHash("sha256").update(tok).digest("hex");
  for (const [k, serial] of [
    [kA, "PDA-G3-A"],
    [kB, "PDA-G3-B"],
    [kC, "PDA-G3-C"],
  ]) {
    db.prepare("INSERT INTO app_config VALUES(?,?)").run(
      "pda_registry:" + k,
      JSON.stringify({ serial_normalized: serial, model: "MT90" }),
    );
  }
  const clientId = "11111111-1111-4111-8111-111111111111";
  async function call(kind, op, body, headers) {
    const res = await handlePdaManagerRelay(
      state,
      new Request("https://inventory-core.internal/pda-manager/v1/" + kind + "/" + op, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: await res.json() };
  }
  const a = (op, body = {}, actor = "admin:op01") =>
    call("admin", op, { client_id: clientId, ...(op === "register" ? { history_cursor: 0 } : {}), ...body }, { "x-pdam-actor": actor });
  const d = (op, body = {}, dk = kA) =>
    call("device", op, body, { "x-pdam-device": dk, "x-pdam-token": tok });

  async function setup() {
    assert.equal((await a("register")).status, 200);
    for (const k of [kA, kB, kC]) {
      assert.equal((await a("enroll", { device_key: k, credential_hash: hash })).status, 200);
    }
  }
  return { db, state, kA, kB, kC, tok, hash, a, d, setup, close: () => db.close() };
}

function toSubmitGroup(previewGroup) {
  return {
    employee_code: previewGroup.employee_code,
    business_date: previewGroup.business_date,
    expected_shift_revision: previewGroup.current_shift_revision,
    expected_device_keys: previewGroup.all_device_keys,
    expected_sessions: previewGroup.all_sessions,
    ...(Array.isArray(previewGroup.unresolved_device_keys) && previewGroup.unresolved_device_keys.length > 0
      ? { resolve_device_keys: previewGroup.unresolved_device_keys }
      : {}),
  };
}

async function withFakeClock(initialMs, fn) {
  const origNow = Date.now;
  let nowMs = initialMs;
  Date.now = () => nowMs;
  const setNow = (ms) => {
    nowMs = ms;
  };
  try {
    return await fn(setNow);
  } finally {
    Date.now = origNow;
  }
}

test("G3-A1: overnight continuation & Vietnam business-day boundary matrix (through real handlers)", async () => {
  const cases = [
    {
      name: "23:45 (D-1) -> 00:15 (D): connects D-1 (30 min < 60 min)",
      firstBorrow: "2026-12-27T22:00:00.000",
      firstLogout: "2026-12-27T23:45:00.000",
      secondLogin: "2026-12-28T00:15:00.000",
      firstShift: "CA_2",
      expectDate: "2026-12-27",
      expectContinued: true,
      expectShift: "CA_2",
    },
    {
      name: "23:15 (D-1) -> 00:15 (D): exact 60 min -> new day D",
      firstBorrow: "2026-12-27T22:00:00.000",
      firstLogout: "2026-12-27T23:15:00.000",
      secondLogin: "2026-12-28T00:15:00.000",
      firstShift: "CA_2",
      expectDate: "2026-12-28",
      expectContinued: false,
      expectShift: null,
    },
    {
      name: "23:15:00.001 (D-1) -> 00:15:00.000 (D): 59m59.999s -> connects D-1",
      firstBorrow: "2026-12-27T22:00:00.000",
      firstLogout: "2026-12-27T23:15:00.001",
      secondLogin: "2026-12-28T00:15:00.000",
      firstShift: "CA_1",
      expectDate: "2026-12-27",
      expectContinued: true,
      expectShift: "CA_1",
    },
    {
      name: "logout 04:20 (of D-1 session) -> 04:59:59 (D): connects D-1 (all shifts including CA_HC)",
      firstBorrow: "2026-12-27T23:00:00.000",
      firstLogout: "2026-12-28T04:20:00.000",
      secondLogin: "2026-12-28T04:59:59.000",
      firstShift: "CA_HC",
      expectDate: "2026-12-27",
      expectContinued: true,
      expectShift: "CA_HC",
    },
    {
      name: "logout 04:20 (of D-1 session) -> 05:00:00 (D): >= 05:00 -> new day D",
      firstBorrow: "2026-12-27T23:00:00.000",
      firstLogout: "2026-12-28T04:20:00.000",
      secondLogin: "2026-12-28T05:00:00.000",
      firstShift: "CA_2",
      expectDate: "2026-12-28",
      expectContinued: false,
      expectShift: null,
    },
    {
      name: "diff === 0 ms (00:15 -> 00:15): valid -> connects D-1",
      firstBorrow: "2026-12-27T23:30:00.000",
      firstLogout: "2026-12-28T00:15:00.000",
      secondLogin: "2026-12-28T00:15:00.000",
      firstShift: "CA_2",
      expectDate: "2026-12-27",
      expectContinued: true,
      expectShift: "CA_2",
    },
    {
      name: "diff < 0 (login earlier than logout): does NOT connect",
      firstBorrow: "2026-12-27T23:30:00.000",
      firstLogout: "2026-12-28T00:20:00.000",
      secondLogin: "2026-12-28T00:15:00.000",
      firstShift: "CA_2",
      expectDate: "2026-12-28",
      expectContinued: false,
      expectShift: null,
    },
    {
      name: "month rollover: 2026-02-28 23:45 -> 2026-03-01 00:15 connects 2026-02-28",
      firstBorrow: "2026-02-28T22:00:00.000",
      firstLogout: "2026-02-28T23:45:00.000",
      secondLogin: "2026-03-01T00:15:00.000",
      firstShift: "CA_2",
      expectDate: "2026-02-28",
      expectContinued: true,
      expectShift: "CA_2",
    },
    {
      name: "year rollover: 2025-12-31 23:50 -> 2026-01-01 00:10 connects 2025-12-31",
      firstBorrow: "2025-12-31T22:00:00.000",
      firstLogout: "2025-12-31T23:50:00.000",
      secondLogin: "2026-01-01T00:10:00.000",
      firstShift: "CA_1",
      expectDate: "2025-12-31",
      expectContinued: true,
      expectShift: "CA_1",
    },
    {
      name: "D-2 does NOT carry over to D even if logout at 00:10 on D",
      firstBorrow: "2026-12-26T22:00:00.000",
      firstLogout: "2026-12-28T00:10:00.000",
      secondLogin: "2026-12-28T00:15:00.000",
      firstShift: "CA_2",
      expectDate: "2026-12-28",
      expectContinued: false,
      expectShift: null,
    },
  ];

  for (const tc of cases) {
    const f = createDirectFixture();
    try {
      await withFakeClock(vnMs(tc.firstBorrow), async (setNow) => {
        await f.setup();
        const b1 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: tc.firstShift }, f.kA);
        assert.equal(b1.status, 200, `${tc.name}: first borrow`);
        assert.equal(b1.body.employee_code, "00123");

        setNow(vnMs(tc.firstLogout));
        assert.equal((await f.a("return", { device_key: f.kA, session: b1.body.session, expected_revision: b1.body.loan_rev })).status, 200);
        assert.equal((await f.d("return-ack", { session: b1.body.session, expected_revision: b1.body.loan_rev }, f.kA)).status, 200);

        setNow(vnMs(tc.secondLogin));
        const prev = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kB);
        assert.equal(prev.status, 200, `${tc.name}: preview`);
        assert.equal(prev.body.shift_preview.business_date, tc.expectDate, `${tc.name}: business_date`);
        assert.equal(prev.body.shift_preview.continued_from_previous_day, tc.expectContinued, `${tc.name}: continued`);
        assert.equal(prev.body.shift_preview.shift_code, tc.expectShift, `${tc.name}: shift_code`);
        assert.equal(prev.body.shift_preview.selection_required, tc.expectShift === null, `${tc.name}: selection_required`);

        if (tc.expectContinued) {
          const b2 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true }, f.kB);
          assert.equal(b2.status, 200, `${tc.name}: second borrow`);
          assert.equal(b2.body.shift_business_date, tc.expectDate);
          assert.equal(b2.body.shift_code, tc.expectShift);
          const rows = f.db.prepare("SELECT business_date, shift_code FROM pdam_employee_shift WHERE employee_code='00123'").all();
          assert.equal(rows.length, 1, `${tc.name}: must not create day D shift row`);
        }
      });
    } finally {
      f.close();
    }
  }
});

test("G3-A2: newer D session blocks D-1 fallback, different MNV isolated, active session survives 00:00 and 05:00", async () => {
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-27T22:00:00.000"), async (setNow) => {
      await f.setup();
      const b1 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kA);
      assert.equal(b1.status, 200);
      setNow(vnMs("2026-12-27T23:45:00.000"));
      await f.a("return", { device_key: f.kA, session: b1.body.session, expected_revision: b1.body.loan_rev });
      await f.d("return-ack", { session: b1.body.session, expected_revision: b1.body.loan_rev }, f.kA);

      // Different MNV 00456 at 00:10 on D MUST NOT inherit 00123's D-1 session (and shows NO_HISTORY)
      setNow(vnMs("2026-12-28T00:10:00.000"));
      const prevOther = await f.d("employee-preview", { employee_code: "00456", shift_v1: true }, f.kB);
      assert.equal(prevOther.body.shift_preview.business_date, "2026-12-28");
      assert.equal(prevOther.body.shift_preview.continued_from_previous_day, false);
      assert.equal(prevOther.body.shift_preview.history_status, "NO_HISTORY");

      // Active session crossing 00:00 and 05:00 stays open on original business_date
      setNow(vnMs("2026-12-27T23:55:00.000"));
      const bStay = await f.d("borrow", { employee_code: "00456", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kC);
      assert.equal(bStay.status, 200);
      setNow(vnMs("2026-12-28T05:30:00.000"));
      const syncStay = await f.d("sync", { policy_rev: -1 }, f.kC);
      assert.equal(syncStay.status, 200);
      assert.equal(syncStay.body.session, bStay.body.session);
      assert.equal(syncStay.body.shift_business_date, "2026-12-27");
      assert.equal(syncStay.body.shift_code, "CA_2");

      // Newer D session blocks fallback to older D-1 session
      setNow(vnMs("2026-12-28T23:00:00.000"));
      const b28 = await f.d("borrow", { employee_code: "00123", expected_revision: 2, shift_v1: true, shift_code: "CA_1" }, f.kA);
      assert.equal(b28.status, 200);
      setNow(vnMs("2026-12-28T23:10:00.000"));
      await f.a("return", { device_key: f.kA, session: b28.body.session, expected_revision: b28.body.loan_rev });
      await f.d("return-ack", { session: b28.body.session, expected_revision: b28.body.loan_rev }, f.kA);

      setNow(vnMs("2026-12-29T00:15:00.000"));
      const b29 = await f.d("borrow", { employee_code: "00123", expected_revision: 4, shift_v1: true, shift_code: "CA_HC" }, f.kA);
      assert.equal(b29.status, 200);
      assert.equal(b29.body.shift_business_date, "2026-12-29");
      setNow(vnMs("2026-12-29T00:20:00.000"));
      await f.a("return", { device_key: f.kA, session: b29.body.session, expected_revision: b29.body.loan_rev });
      await f.d("return-ack", { session: b29.body.session, expected_revision: b29.body.loan_rev }, f.kA);

      setNow(vnMs("2026-12-29T00:25:00.000"));
      const p29 = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kB);
      assert.equal(p29.body.shift_preview.business_date, "2026-12-29");
      assert.equal(p29.body.shift_preview.continued_from_previous_day, false);
      assert.equal(p29.body.shift_preview.shift_code, "CA_HC");
    });
  } finally {
    f.close();
  }
});

test("G3-A3: preview/cancel/failure creates no shift, multi-device conflict yields single shift, launcher read-only after selection, midnight boundary check", async () => {
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-28T08:00:00.000"), async (setNow) => {
      await f.setup();
      assert.equal((await f.a("multi-device-grant", { employee_code: "00123", max_devices: 2, reason: "G3 test", ttl_minutes: 120 })).status, 200);

      const p1 = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kA);
      assert.equal(p1.status, 200);
      assert.equal(p1.body.shift_preview.selection_required, true);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift").get().n, 0);

      const noShift = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true }, f.kA);
      assert.equal(noShift.status, 409);
      assert.equal(noShift.body.error_code, "SHIFT_REQUIRED");
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift").get().n, 0);

      const badRev = await f.d("borrow", { employee_code: "00123", expected_revision: 99, shift_v1: true, shift_code: "CA_1" }, f.kA);
      assert.equal(badRev.status, 409);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift").get().n, 0);

      const staleDay = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_1", preview_business_date: "2026-12-27" }, f.kA);
      assert.equal(staleDay.status, 409);
      assert.equal(staleDay.body.error_code, "SHIFT_BUSINESS_DATE_CHANGED");
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift").get().n, 0);

      const bA = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_1" }, f.kA);
      assert.equal(bA.status, 200);
      assert.equal(bA.body.shift_code, "CA_1");

      const bBConflict = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kB);
      assert.equal(bBConflict.status, 409);
      assert.equal(bBConflict.body.error_code, "SHIFT_ALREADY_ASSIGNED");
      assert.equal(bBConflict.body.shift_code, "CA_1");
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift WHERE employee_code='00123' AND business_date='2026-12-28'").get().n, 1);

      const bBOk = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true }, f.kB);
      assert.equal(bBOk.status, 200);
      assert.equal(bBOk.body.shift_code, "CA_1");

      const tryEdit = await f.d("shift-select", { session: bA.body.session, shift_code: "CA_2" }, f.kA);
      assert.equal(tryEdit.status, 409);
      assert.equal(tryEdit.body.error_code, "SHIFT_ALREADY_ASSIGNED");

      // Legacy client 0.4.20 without shift_v1 borrows without shift_code; no default shift invented
      const bLegacy = await f.d("borrow", { employee_code: "00456", expected_revision: 0 }, f.kC);
      assert.equal(bLegacy.status, 200);
      assert.equal(bLegacy.body.shift_code, null);
      assert.equal(bLegacy.body.shift_status, "PENDING_SELECTION");
      assert.equal(bLegacy.body.shift_can_select, true);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift WHERE employee_code='00456'").get().n, 0);

      // Online legacy session has server-verified time -> one-time shift-select works once, then locked
      const selOnce = await f.d("shift-select", { session: bLegacy.body.session, shift_code: "CA_2" }, f.kC);
      assert.equal(selOnce.status, 200);
      assert.equal(selOnce.body.shift_code, "CA_2");
      assert.equal((await f.d("shift-select", { session: bLegacy.body.session, shift_code: "CA_HC" }, f.kC)).status, 409);

      setNow(vnMs("2026-12-28T08:05:00.000"));
      assert.equal((await f.a("return", { device_key: f.kC, session: bLegacy.body.session, expected_revision: bLegacy.body.loan_rev })).status, 200);
      assert.equal((await f.d("return-ack", { session: bLegacy.body.session, expected_revision: bLegacy.body.loan_rev }, f.kC)).status, 200);
      const bLimit = await f.d("borrow", { employee_code: "00123", expected_revision: 2, shift_v1: true }, f.kC);
      assert.equal(bLimit.status, 409);
      assert.equal(bLimit.body.error_code, "EMPLOYEE_LIMIT_REACHED");
    });
  } finally {
    f.close();
  }
});

test("G3B-1 (G3-A4): client time_trusted=true is NEVER treated as verified (offline-borrow, EXIT, HANDOVER); Manager confirms date without verifying client clock; replay safe", async () => {
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-28T10:00:00.000"), async (setNow) => {
      await f.setup();

      // 1. offline-borrow with time_trusted=true + reasonable borrowed_at + shift_code:
      //    MUST still admit borrow, stay PENDING_SHIFT_VERIFICATION, NEVER mint shift, NEVER allow shift-select!
      const offClaimed = await f.d("offline-borrow", {
        employee_code: "00123",
        session: "offline:1000000000000001",
        expected_revision: 0,
        shift_v1: true,
        shift_code: "CA_2",
        borrowed_at: vnMs("2026-12-27T14:30:00.000"),
        time_trusted: true,
      }, f.kA);
      assert.equal(offClaimed.status, 200);
      assert.equal(offClaimed.body.shift_status, "PENDING_SHIFT_VERIFICATION");
      assert.equal(offClaimed.body.shift_status_label, "Chờ xác minh Ca");
      assert.equal(offClaimed.body.shift_business_date, null);
      assert.equal(offClaimed.body.shift_code, null);
      assert.equal(offClaimed.body.shift_can_select, false);
      assert.equal(offClaimed.body.shift_time_verified, false);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift").get().n, 0);

      // Cannot bypass via shift-select
      const selBlocked = await f.d("shift-select", { session: "offline:1000000000000001", shift_code: "CA_2" }, f.kA);
      assert.equal(selBlocked.status, 409);
      assert.equal(selBlocked.body.error_code, "SHIFT_TIME_UNVERIFIED");

      // Manager previews with resolve_business_date then confirms date -> business_date_source='MANAGER_CONFIRMED', time_verified STAYS 0!
      const prev1 = await f.a("shift-preview", { device_keys: [f.kA] });
      assert.equal(prev1.status, 200);
      assert.equal(prev1.body.unresolved_time_devices.length, 1);

      const prevResolve = await f.a("shift-preview", { device_keys: [f.kA], resolve_business_date: "2026-12-28" });
      assert.equal(prevResolve.status, 200);
      assert.equal(prevResolve.body.groups.length, 1);
      assert.deepEqual(prevResolve.body.groups[0].unresolved_device_keys, [f.kA]);

      const resMgr = await f.a("shift-change", {
        shift_code: "CA_1",
        groups: [toSubmitGroup(prevResolve.body.groups[0])],
        reason: "Manager xac nhan ngay ca offline",
        idempotency_key: "g3b-res-1",
      });
      assert.equal(resMgr.status, 200);
      assert.equal(resMgr.body.updated_groups.length, 1);
      const lssRow = f.db.prepare("SELECT business_date, business_date_source, time_verified, started_at FROM pdam_loan_session_shift WHERE session_id=?").get("offline:1000000000000001");
      assert.equal(lssRow.business_date, "2026-12-28");
      assert.equal(lssRow.business_date_source, "MANAGER_CONFIRMED");
      assert.equal(lssRow.time_verified, 0, "Manager date confirmation must NOT retroactively verify client clock");
      assert.equal(lssRow.started_at, 0);

      // Replay of offline-borrow with different shift_code MUST NOT overwrite Manager's shift or row
      const replayOff = await f.d("offline-borrow", {
        employee_code: "00123",
        session: "offline:1000000000000001",
        expected_revision: 0,
        shift_v1: true,
        shift_code: "CA_HC",
        borrowed_at: vnMs("2026-12-27T14:30:00.000"),
        time_trusted: true,
      }, f.kA);
      assert.equal(replayOff.status, 200);
      assert.equal(replayOff.body.shift_code, "CA_1");
      assert.equal(replayOff.body.shift_business_date, "2026-12-28");

      // 2. offline-journal HANDOVER + EXIT with time_trusted=true and next_shift_code:
      //    Valid transitions succeed, NEVER mint shift for 00456, NEVER create verified logout anchor!
      setNow(vnMs("2026-12-28T23:50:00.000"));
      const jHandoverAndExit = await f.d("offline-journal", {
        entries: [
          {
            entry_id: "j-g3b-ho-1",
            sequence: 1,
            entry_type: "HANDOVER",
            at: vnMs("2026-12-28T23:40:00.000"),
            session: "offline:1000000000000001",
            employee_code: "00123",
            next_employee_code: "00456",
            next_session: "offline:2000000000000002",
            time_trusted: true,
            next_shift_code: "CA_2",
          },
          {
            entry_id: "j-g3b-ex-2",
            sequence: 2,
            entry_type: "EXIT",
            at: vnMs("2026-12-28T23:45:00.000"),
            session: "offline:2000000000000002",
            employee_code: "00456",
            time_trusted: true,
          },
        ],
      }, f.kA);
      assert.equal(jHandoverAndExit.status, 200);
      assert.equal(jHandoverAndExit.body.applied_count, 2);
      // 00456 must NOT have a shift minted from next_shift_code
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift WHERE employee_code='00456'").get().n, 0);
      // Both closed sessions must have end_time_verified=0
      const closed123 = f.db.prepare("SELECT end_time_verified FROM pdam_loan_session_shift WHERE session_id=?").get("offline:1000000000000001");
      const closed456 = f.db.prepare("SELECT end_time_verified, time_verified, business_date FROM pdam_loan_session_shift WHERE session_id=?").get("offline:2000000000000002");
      assert.equal(closed123.end_time_verified, 0);
      assert.equal(closed456.end_time_verified, 0);
      assert.equal(closed456.time_verified, 0);
      assert.equal(closed456.business_date, "");

      // At 00:10 next day, 00123 has an unverified offline exit received at 23:50 (20 min < 60 min):
      // MUST NOT guess 2026-12-29 OR connect 2026-12-28; must return PENDING_SHIFT_VERIFICATION with business_date=null!
      setNow(vnMs("2026-12-29T00:10:00.000"));
      const prev123 = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kB);
      assert.equal(prev123.body.shift_preview.business_date, null);
      assert.equal(prev123.body.shift_preview.continued_from_previous_day, false);
      assert.equal(prev123.body.shift_preview.history_status, "UNVERIFIED_RECENT_EXIT");
      assert.equal(prev123.body.shift_preview.shift_code, null);
      assert.equal(prev123.body.shift_preview.shift_label, null);
      assert.equal(prev123.body.shift_preview.selection_required, false);
      assert.equal(prev123.body.shift_preview.shift_status, "PENDING_SHIFT_VERIFICATION");
      assert.equal(prev123.body.shift_preview.shift_status_label, "Chờ xác minh Ca");
      assert.equal(prev123.body.shift_preview.shift_can_select, false);
      assert.equal(prev123.body.shift_preview.shift_needs_manager_resolution, true);
    });
  } finally {
    f.close();
  }
});

test("G3C-1: unverified offline exit -> online preview 00:10 & borrow 00:15 on another PDA stays PENDING_SHIFT_VERIFICATION, keeps server started_at, Manager resolves without loan_rev bump", async () => {
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-28T22:00:00.000"), async (setNow) => {
      await f.setup();
      // 00123 borrows online on 2026-12-28 (CA_2) on PDA A, then exits offline via journal received at 23:50
      const b1 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kA);
      assert.equal(b1.status, 200);
      setNow(vnMs("2026-12-28T23:50:00.000"));
      const jExit = await f.d("offline-journal", {
        entries: [
          {
            entry_id: "g3c-exit-1",
            sequence: 1,
            entry_type: "EXIT",
            at: vnMs("2026-12-28T23:45:00.000"),
            session: b1.body.session,
            employee_code: "00123",
            time_trusted: true,
          },
        ],
      }, f.kA);
      assert.equal(jExit.status, 200);

      // 00:10 on 2026-12-29: preview on PDA B -> PENDING_SHIFT_VERIFICATION, no Ca leaked
      setNow(vnMs("2026-12-29T00:10:00.000"));
      const prev = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kB);
      assert.equal(prev.status, 200);
      assert.equal(prev.body.shift_preview.history_status, "UNVERIFIED_RECENT_EXIT");
      assert.equal(prev.body.shift_preview.business_date, null);
      assert.equal(prev.body.shift_preview.shift_code, null);
      assert.equal(prev.body.shift_preview.shift_label, null);
      assert.equal(prev.body.shift_preview.selection_required, false);
      assert.equal(prev.body.shift_preview.shift_status, "PENDING_SHIFT_VERIFICATION");
      assert.equal(prev.body.shift_preview.shift_status_label, "Chờ xác minh Ca");
      assert.equal(prev.body.shift_preview.shift_needs_manager_resolution, true);

      // 00:15 on 2026-12-29: online borrow on PDA B WITHOUT shift_code -> succeeds (NOT SHIFT_REQUIRED!)
      const loginAt = vnMs("2026-12-29T00:15:00.000");
      setNow(loginAt);
      const b2 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true }, f.kB);
      assert.equal(b2.status, 200);
      assert.equal(b2.body.shift_status, "PENDING_SHIFT_VERIFICATION");
      assert.equal(b2.body.shift_status_label, "Chờ xác minh Ca");
      assert.equal(b2.body.shift_business_date, null);
      assert.equal(b2.body.shift_code, null);
      assert.equal(b2.body.shift_can_select, false);
      assert.equal(b2.body.shift_needs_manager_resolution, true);

      // DB must keep real server login started_at, empty business_date, UNVERIFIED source, and NO day-D shift created
      const lss = f.db.prepare("SELECT business_date, business_date_source, shift_status, time_verified, started_at FROM pdam_loan_session_shift WHERE session_id=?").get(b2.body.session);
      assert.equal(lss.business_date, "");
      assert.equal(lss.business_date_source, "UNVERIFIED");
      assert.equal(lss.shift_status, "PENDING_SHIFT_VERIFICATION");
      assert.equal(lss.time_verified, 0);
      assert.equal(lss.started_at, loginAt, "must preserve real server started_at for online login");
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift WHERE employee_code='00123' AND business_date='2026-12-29'").get().n, 0);

      // Launcher sync & shift-select still hold pending; even after 05:00 active session stays pending!
      setNow(vnMs("2026-12-29T05:10:00.000"));
      const devSync = await f.d("sync", { policy_rev: -1 }, f.kB);
      assert.equal(devSync.body.shift_status, "PENDING_SHIFT_VERIFICATION");
      assert.equal(devSync.body.shift_business_date, null);
      assert.equal((await f.d("shift-select", { session: b2.body.session, shift_code: "CA_1" }, f.kB)).status, 409);

      // Manager confirms via G3B preview(resolve_business_date) -> shift-change; loan_rev unchanged!
      const loanRevBefore = b2.body.loan_rev;
      const mPrev = await f.a("shift-preview", { device_keys: [f.kB], resolve_business_date: "2026-12-28" });
      assert.equal(mPrev.status, 200);
      assert.deepEqual(mPrev.body.groups[0].unresolved_device_keys, [f.kB]);
      const mChg = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [toSubmitGroup(mPrev.body.groups[0])],
        reason: "Xac minh ca cho phien online sau thoat offline",
        idempotency_key: "g3c-resolve-1",
      });
      assert.equal(mChg.status, 200);
      assert.equal(mChg.body.updated_groups.length, 1);

      const syncAfter = await f.d("sync", { policy_rev: -1 }, f.kB);
      assert.equal(syncAfter.body.shift_business_date, "2026-12-28");
      assert.equal(syncAfter.body.shift_code, "CA_2");
      assert.equal(syncAfter.body.loan_rev, loanRevBefore, "loan_rev must NOT change on Manager confirmation");
    });
  } finally {
    f.close();
  }
});

test("G3C-2: pre-existing day-D shift or stale preview_business_date + shift_code never bypassed or auto-assigned when unverified exit is in window", async () => {
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-28T22:00:00.000"), async (setNow) => {
      await f.setup();
      // Pre-seed a shift on 2026-12-29 (day D) for 00123 to prove neither preview nor borrow leaks/attaches it!
      f.db.prepare("INSERT INTO pdam_employee_shift(employee_key,employee_code,business_date,shift_code,shift_revision,source,updated_by,updated_at,created_at) VALUES('00123','00123','2026-12-29','CA_HC',1,'MANAGER','admin:op01',?,?)").run(vnMs("2026-12-28T22:00:00.000"), vnMs("2026-12-28T22:00:00.000"));

      const b1 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kA);
      assert.equal(b1.status, 200);
      setNow(vnMs("2026-12-28T23:50:00.000"));
      assert.equal((await f.d("offline-journal", {
        entries: [{ entry_id: "g3c2-exit", sequence: 1, entry_type: "EXIT", at: vnMs("2026-12-28T23:45:00.000"), session: b1.body.session, employee_code: "00123" }],
      }, f.kA)).status, 200);

      // 00:15: preview must NOT return CA_HC (day D) or CA_2 (day D-1)
      setNow(vnMs("2026-12-29T00:15:00.000"));
      const prev = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kB);
      assert.equal(prev.body.shift_preview.business_date, null);
      assert.equal(prev.body.shift_preview.shift_code, null);
      assert.equal(prev.body.shift_preview.shift_status, "PENDING_SHIFT_VERIFICATION");

      // Direct borrow WITHOUT preview, passing stale preview_business_date + shift_code -> MUST still succeed in PENDING_SHIFT_VERIFICATION without modifying 2026-12-29 shift!
      const b2 = await f.d("borrow", {
        employee_code: "00123",
        expected_revision: 0,
        shift_v1: true,
        shift_code: "CA_1",
        preview_business_date: "2026-12-29",
      }, f.kB);
      assert.equal(b2.status, 200);
      assert.equal(b2.body.shift_status, "PENDING_SHIFT_VERIFICATION");
      assert.equal(b2.body.shift_business_date, null);
      assert.equal(b2.body.shift_code, null);
      const dayD = f.db.prepare("SELECT shift_code, shift_revision FROM pdam_employee_shift WHERE employee_code='00123' AND business_date='2026-12-29'").get();
      assert.equal(dayD.shift_code, "CA_HC");
      assert.equal(dayD.shift_revision, 1);
    });
  } finally {
    f.close();
  }
});

test("G3C-3: pending window ends at 05:00 and when unverified exit upper-bound is >= 60 minutes before login", async () => {
  const cases = [
    {
      name: "same unverified exit at 23:50, login at 05:00 -> uses day D (not stuck pending)",
      exitReceipt: "2026-12-28T23:50:00.000",
      nextLogin: "2026-12-29T05:00:00.000",
      expectDate: "2026-12-29",
    },
    {
      name: "unverified exit received at 23:00 (>= 60 min before 00:15) -> uses day D",
      exitReceipt: "2026-12-28T23:00:00.000",
      nextLogin: "2026-12-29T00:15:00.000",
      expectDate: "2026-12-29",
    },
    {
      name: "unverified exit received at 23:15 (exact 60 min before 00:15) -> uses day D",
      exitReceipt: "2026-12-28T23:15:00.000",
      nextLogin: "2026-12-29T00:15:00.000",
      expectDate: "2026-12-29",
    },
  ];
  for (const tc of cases) {
    const f = createDirectFixture();
    try {
      await withFakeClock(vnMs("2026-12-28T22:00:00.000"), async (setNow) => {
        await f.setup();
        const b1 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kA);
        assert.equal(b1.status, 200);
        setNow(vnMs(tc.exitReceipt));
        assert.equal((await f.d("offline-journal", {
          entries: [{ entry_id: "g3c3-exit", sequence: 1, entry_type: "EXIT", at: vnMs("2026-12-28T22:30:00.000"), session: b1.body.session, employee_code: "00123" }],
        }, f.kA)).status, 200);

        setNow(vnMs(tc.nextLogin));
        const prev = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kB);
        assert.equal(prev.status, 200, tc.name);
        assert.equal(prev.body.shift_preview.business_date, tc.expectDate, tc.name);
        assert.equal(prev.body.shift_preview.selection_required, true, tc.name);
        assert.equal(prev.body.shift_preview.shift_status, "PENDING_SELECTION", tc.name);
      });
    } finally {
      f.close();
    }
  }
});

test("G3B-2: event-time vs sync-receipt separation (shared production helpers on DB-fixture verified timestamps + reversed/replay/wrong-device protection)", async () => {
  // NOTE: Uses explicit SQLite fixture rows representing independently verified event timestamps
  // to test shared production functions (closeSessionShiftRecord, resolveBusinessDayForLogin).
  // HTTP offline API itself does NOT trust client-declared timestamps (proved in G3B-1).
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-28T01:30:00.000"), async () => {
      await f.setup();
      // Simulate late sync at 01:30 of a verified session borrowed 23:30 day N (2026-12-27) and exited 23:45 day N
      const tBorrow = vnMs("2026-12-27T23:30:00.000");
      const tExit = vnMs("2026-12-27T23:45:00.000");
      const tSyncLate = vnMs("2026-12-28T01:30:00.000");
      f.db.prepare(
        "INSERT INTO pdam_loan_session_shift(session_id,device_key,employee_key,employee_code,business_date,business_date_source,shift_status,time_verified,continued_from_previous_day,started_at,ended_at,end_time_verified,source,created_at,updated_at) VALUES(?,?,?,?,?,'VERIFIED_OFFLINE','ASSIGNED',1,0,?,0,0,'FIXTURE_VERIFIED',?,?)",
      ).run("sess-verified-1", f.kA, "00123", "00123", "2026-12-27", tBorrow, tSyncLate, tSyncLate);

      // Wrong device/employee cannot close sess-verified-1
      assert.equal(closeSessionShiftRecord(f.state, "sess-verified-1", tExit, true, f.kB, "00123"), false);
      assert.equal(closeSessionShiftRecord(f.state, "sess-verified-1", tExit, true, f.kA, "00456"), false);

      // Close with verified tExit (23:45 >= 23:30) despite late sync at 01:30 (tExit < tSyncLate!)
      assert.equal(closeSessionShiftRecord(f.state, "sess-verified-1", tExit, true, f.kA, "00123"), true);
      // Replay of close on already-closed session is a no-op (never reopens or overwrites)
      assert.equal(closeSessionShiftRecord(f.state, "sess-verified-1", tSyncLate, true, f.kA, "00123"), false);
      const row1 = f.db.prepare("SELECT ended_at, end_time_verified FROM pdam_loan_session_shift WHERE session_id='sess-verified-1'").get();
      assert.equal(row1.ended_at, tExit);
      assert.equal(row1.end_time_verified, 1);

      // Historical login at 00:15 day N+1 connects to day N (2026-12-27) using event time, NOT 01:30 receipt time!
      const resolved = resolveBusinessDayForLogin(f.state, "00123", vnMs("2026-12-28T00:15:00.000"));
      assert.equal(resolved.business_date, "2026-12-27");
      assert.equal(resolved.continued_from_previous_day, true);
      assert.equal(resolved.history_status, "VERIFIED");

      // Same-timestamp HANDOVER -> EXIT (ended_at === started_at) is allowed when verified
      f.db.prepare(
        "INSERT INTO pdam_loan_session_shift(session_id,device_key,employee_key,employee_code,business_date,business_date_source,shift_status,time_verified,continued_from_previous_day,started_at,ended_at,end_time_verified,source,created_at,updated_at) VALUES(?,?,?,?,?,'VERIFIED_OFFLINE','ASSIGNED',1,0,?,0,0,'FIXTURE_VERIFIED',?,?)",
      ).run("sess-same-ts", f.kA, "00456", "00456", "2026-12-27", tExit, tSyncLate, tSyncLate);
      assert.equal(closeSessionShiftRecord(f.state, "sess-same-ts", tExit, true, f.kA, "00456"), true);
      assert.equal(f.db.prepare("SELECT end_time_verified FROM pdam_loan_session_shift WHERE session_id='sess-same-ts'").get().end_time_verified, 1);

      // Reversed timestamp (endMs < started_at) MUST NOT be marked end_time_verified=1
      f.db.prepare(
        "INSERT INTO pdam_loan_session_shift(session_id,device_key,employee_key,employee_code,business_date,business_date_source,shift_status,time_verified,continued_from_previous_day,started_at,ended_at,end_time_verified,source,created_at,updated_at) VALUES(?,?,?,?,?,'VERIFIED_OFFLINE','ASSIGNED',1,0,?,0,0,'FIXTURE_VERIFIED',?,?)",
      ).run("sess-reversed", f.kB, "00456", "00456", "2026-12-27", tExit, tSyncLate, tSyncLate);
      assert.equal(closeSessionShiftRecord(f.state, "sess-reversed", tBorrow, true, f.kB, "00456"), true);
      assert.equal(f.db.prepare("SELECT end_time_verified FROM pdam_loan_session_shift WHERE session_id='sess-reversed'").get().end_time_verified, 0);
    });
  } finally {
    f.close();
  }
});

test("G3B-4: latestClosedSessionAnchor filters ended_at <= loginMs (historical 00:15 uses 23:45 despite later 00:40 logout; newer D logout blocks D-1 fallback)", async () => {
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-27T22:00:00.000"), async (setNow) => {
      await f.setup();
      // Session 1: day N (2026-12-27), borrow 22:00, logout 23:45
      const b1 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kA);
      assert.equal(b1.status, 200);
      setNow(vnMs("2026-12-27T23:45:00.000"));
      await f.a("return", { device_key: f.kA, session: b1.body.session, expected_revision: b1.body.loan_rev });
      await f.d("return-ack", { session: b1.body.session, expected_revision: b1.body.loan_rev }, f.kA);

      // Session 2: day N+1 (2026-12-28), borrow 00:30 (connects to 2026-12-27? Wait: 23:45 -> 00:30 is 45m -> connects D-1;
      // use 00:50 -> 65m -> day N+1, logout 01:00) OR test 00:40 logout directly:
      setNow(vnMs("2026-12-28T00:50:00.000"));
      const b2 = await f.d("borrow", { employee_code: "00123", expected_revision: 2, shift_v1: true, shift_code: "CA_1" }, f.kA);
      assert.equal(b2.status, 200);
      assert.equal(b2.body.shift_business_date, "2026-12-28");
      setNow(vnMs("2026-12-28T01:00:00.000"));
      await f.a("return", { device_key: f.kA, session: b2.body.session, expected_revision: b2.body.loan_rev });
      await f.d("return-ack", { session: b2.body.session, expected_revision: b2.body.loan_rev }, f.kA);

      // Now DB has BOTH logout 23:45 (2026-12-27) AND logout 01:00 (2026-12-28).
      // Historical login at 00:15 on 2026-12-28 MUST pick 23:45 (ended_at <= 00:15) -> connects 2026-12-27!
      const hist = resolveBusinessDayForLogin(f.state, "00123", vnMs("2026-12-28T00:15:00.000"));
      assert.equal(hist.business_date, "2026-12-27");
      assert.equal(hist.continued_from_previous_day, true);

      // Login at 01:10 on 2026-12-28 MUST pick 01:00 (day 2026-12-28) -> MUST NOT skip back to 23:45!
      const afterD = resolveBusinessDayForLogin(f.state, "00123", vnMs("2026-12-28T01:10:00.000"));
      assert.equal(afterD.business_date, "2026-12-28");
      assert.equal(afterD.continued_from_previous_day, false);
    });
  } finally {
    f.close();
  }
});

test("G3B-3 (G3-A5): strict preview-pinned shift-change, validation before write, partial stale batch, same-MNV re-login, resolve-date same-shift no fake rev bump, idempotency, delta sync", async () => {
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-28T09:00:00.000"), async () => {
      await f.setup();
      await f.a("multi-device-grant", { employee_code: "00123", max_devices: 3, reason: "Batch test", ttl_minutes: 120 });

      const bA = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_1" }, f.kA);
      const bB = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true }, f.kB);
      const bC = await f.d("borrow", { employee_code: "00456", expected_revision: 0, shift_v1: true, shift_code: "CA_1" }, f.kC);
      assert.equal(bA.status, 200);
      assert.equal(bB.status, 200);
      assert.equal(bC.status, 200);

      const snapBefore = await f.a("sync", { state_cursor: 0, policy_rev: -1 });
      const cursorBefore = snapBefore.body.state_cursor;
      const loanRevA = snapBefore.body.devices.find((x) => x.device_key === f.kA).loan_rev;
      const loanRevB = snapBefore.body.devices.find((x) => x.device_key === f.kB).loan_rev;

      // Preview selecting ONLY kA and kC reveals kB as extra_device_key in 00123's group
      const prev = await f.a("shift-preview", { device_keys: [f.kA, f.kC] });
      assert.equal(prev.status, 200);
      assert.equal(prev.body.summary.total_affected_device_count, 3);
      assert.equal(prev.body.summary.extra_affected_device_count, 1);
      const grp123 = prev.body.groups.find((g) => g.employee_code === "00123");
      const grp456 = prev.body.groups.find((g) => g.employee_code === "00456");
      assert.deepEqual(grp123.extra_device_keys, [f.kB]);

      // --- Negative validation matrix: ALL must fail 400 with ZERO DB writes ---
      const badPayloads = [
        { name: "missing idempotency_key", body: { shift_code: "CA_2", groups: [toSubmitGroup(grp123)] }, expectErr: "IDEMPOTENCY_KEY_REQUIRED" },
        { name: "direct device_keys without groups", body: { shift_code: "CA_2", device_keys: [f.kA], idempotency_key: "bad-1" }, expectErr: "SHIFT_PREVIEW_REQUIRED" },
        { name: "missing expected_shift_revision", body: { shift_code: "CA_2", groups: [{ employee_code: "00123", business_date: "2026-12-28", expected_device_keys: [f.kA, f.kB], expected_sessions: grp123.all_sessions }], idempotency_key: "bad-2" }, expectErr: "EXPECTED_SHIFT_REVISION_REQUIRED" },
        { name: "missing expected_device_keys", body: { shift_code: "CA_2", groups: [{ employee_code: "00123", business_date: "2026-12-28", expected_shift_revision: 1, expected_sessions: grp123.all_sessions }], idempotency_key: "bad-3" }, expectErr: "EXPECTED_DEVICE_KEYS_REQUIRED" },
        { name: "missing expected_sessions", body: { shift_code: "CA_2", groups: [{ employee_code: "00123", business_date: "2026-12-28", expected_shift_revision: 1, expected_device_keys: [f.kA, f.kB] }], idempotency_key: "bad-4" }, expectErr: "EXPECTED_SESSIONS_REQUIRED" },
        { name: "expected_sessions missing kB", body: { shift_code: "CA_2", groups: [{ employee_code: "00123", business_date: "2026-12-28", expected_shift_revision: 1, expected_device_keys: [f.kA, f.kB], expected_sessions: { [f.kA]: bA.body.session } }], idempotency_key: "bad-5" }, expectErr: "EXPECTED_SESSIONS_MISMATCH" },
        { name: "structural error in LAST group aborts whole request before group 1 write", body: { shift_code: "CA_2", groups: [toSubmitGroup(grp123), { employee_code: "00456", business_date: "bad-date", expected_shift_revision: 1, expected_device_keys: [f.kC], expected_sessions: { [f.kC]: bC.body.session } }], idempotency_key: "bad-6" }, expectErr: "INVALID_SHIFT_CHANGE" },
      ];
      for (const tc of badPayloads) {
        const res = await f.a("shift-change", tc.body);
        assert.equal(res.status, 400, `${tc.name}: expected 400`);
        assert.equal(res.body.error, tc.expectErr, `${tc.name}: expected ${tc.expectErr}`);
      }
      // Verify group 1 (00123) is STILL CA_1 rev 1 after structural error on group 2
      assert.equal(f.db.prepare("SELECT shift_code, shift_revision FROM pdam_employee_shift WHERE employee_code='00123' AND business_date='2026-12-28'").get().shift_code, "CA_1");

      // Missing extra device kB in BOTH expected_device_keys and expected_sessions -> skipped with GROUP_MEMBERSHIP_CHANGED
      const missExtra = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [{ employee_code: "00123", business_date: "2026-12-28", expected_shift_revision: 1, expected_device_keys: [f.kA], expected_sessions: { [f.kA]: bA.body.session } }],
        idempotency_key: "g3b-miss-extra",
      });
      assert.equal(missExtra.status, 200);
      assert.equal(missExtra.body.updated_groups.length, 0);
      assert.equal(missExtra.body.skipped_groups[0].reason, "GROUP_MEMBERSHIP_CHANGED");

      // Two-group batch: grp456 stale revision (99), grp123 valid -> grp456 skipped, grp123 updated atomically!
      const mixed = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [
          toSubmitGroup(grp123),
          { ...toSubmitGroup(grp456), expected_shift_revision: 99 },
        ],
        reason: "Mixed stale+valid batch",
        idempotency_key: "g3b-mixed-1",
      });
      assert.equal(mixed.status, 200);
      assert.equal(mixed.body.updated_groups.length, 1);
      assert.equal(mixed.body.updated_groups[0].employee_code, "00123");
      assert.equal(mixed.body.updated_groups[0].new_shift_revision, 2);
      assert.equal(mixed.body.skipped_groups.length, 1);
      assert.equal(mixed.body.skipped_groups[0].reason, "SHIFT_REVISION_CONFLICT");

      // Replay same idempotency_key AFTER revision bumped to 2 -> returns cached 200 idempotent_replay=true (NOT conflict!), no extra audit!
      const auditCountBefore = f.db.prepare("SELECT COUNT(*) AS n FROM pdam_shift_audit").get().n;
      const replay = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [
          toSubmitGroup(grp123),
          { ...toSubmitGroup(grp456), expected_shift_revision: 99 },
        ],
        reason: "Mixed stale+valid batch",
        idempotency_key: "g3b-mixed-1",
      });
      assert.equal(replay.status, 200);
      assert.equal(replay.body.idempotent_replay, true);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_shift_audit").get().n, auditCountBefore);

      // Same idempotency_key with different payload -> 409 IDEMPOTENCY_CONFLICT
      const keyConflict = await f.a("shift-change", {
        shift_code: "CA_HC",
        groups: [toSubmitGroup(grp123)],
        idempotency_key: "g3b-mixed-1",
      });
      assert.equal(keyConflict.status, 409);
      assert.equal(keyConflict.body.error, "IDEMPOTENCY_CONFLICT");

      // No-op (already CA_2 at rev 2) -> noop_groups, no revision bump, no new audit
      const noop = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [{ ...toSubmitGroup(grp123), expected_shift_revision: 2 }],
        idempotency_key: "g3b-noop-1",
      });
      assert.equal(noop.status, 200);
      assert.equal(noop.body.noop_groups.length, 1);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_shift_audit").get().n, auditCountBefore);

      // Delta sync delivers both kA & kB with CA_2 and UNCHANGED loan_rev
      const delta = await f.a("sync", { state_cursor: cursorBefore, policy_rev: -1 });
      const dA = delta.body.devices.find((x) => x.device_key === f.kA);
      const dB = delta.body.devices.find((x) => x.device_key === f.kB);
      assert.equal(dA.shift_code, "CA_2");
      assert.equal(dB.shift_code, "CA_2");
      assert.equal(dA.loan_rev, loanRevA);
      assert.equal(dB.loan_rev, loanRevB);

      // Same MNV (00456) on same PDA (kC) returns and re-borrows with a NEW session -> stale preview MUST conflict with DEVICE_SESSION_CHANGED!
      await f.a("return", { device_key: f.kC, session: bC.body.session, expected_revision: bC.body.loan_rev });
      await f.d("return-ack", { session: bC.body.session, expected_revision: bC.body.loan_rev }, f.kC);
      const bC2 = await f.d("borrow", { employee_code: "00456", expected_revision: 2, shift_v1: true }, f.kC);
      assert.equal(bC2.status, 200);
      const staleSessionSameMnv = await f.a("shift-change", {
        shift_code: "CA_HC",
        groups: [toSubmitGroup(grp456)],
        idempotency_key: "g3b-relogin-conflict",
      });
      assert.equal(staleSessionSameMnv.status, 200);
      assert.equal(staleSessionSameMnv.body.updated_groups.length, 0);
      assert.equal(staleSessionSameMnv.body.skipped_groups[0].reason, "DEVICE_SESSION_CHANGED");

      // Resolve unresolved offline PDA kC (for 00123) into existing CA_2 group (rev 2) -> binds WITHOUT fake shift_revision bump!
      await f.a("return", { device_key: f.kC, session: bC2.body.session, expected_revision: bC2.body.loan_rev });
      await f.d("return-ack", { session: bC2.body.session, expected_revision: bC2.body.loan_rev }, f.kC);
      const offC = await f.d("offline-borrow", {
        employee_code: "00123",
        session: "offline:3000000000000003",
        expected_revision: 4,
        shift_v1: true,
        time_trusted: true,
        borrowed_at: vnMs("2026-12-28T09:10:00.000"),
      }, f.kC);
      assert.equal(offC.status, 200);
      assert.equal(offC.body.shift_status, "PENDING_SHIFT_VERIFICATION");

      const prevResolve = await f.a("shift-preview", { device_keys: [f.kC], resolve_business_date: "2026-12-28" });
      assert.equal(prevResolve.status, 200);
      assert.equal(prevResolve.body.groups.length, 1);
      assert.deepEqual(prevResolve.body.groups[0].all_device_keys, [f.kA, f.kB, f.kC]);
      assert.deepEqual(prevResolve.body.groups[0].unresolved_device_keys, [f.kC]);

      const bindSameShift = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [toSubmitGroup(prevResolve.body.groups[0])],
        reason: "Gan may offline vao Ca 2 hien co",
        idempotency_key: "g3b-bind-same-shift",
      });
      assert.equal(bindSameShift.status, 200);
      assert.equal(bindSameShift.body.updated_groups.length, 1);
      assert.equal(bindSameShift.body.updated_groups[0].new_shift_revision, 2, "must NOT fake-bump shift_revision when shift_code unchanged");
      assert.equal(bindSameShift.body.updated_groups[0].shift_revision_unchanged, true);

      // Re-submitting with new idempotency_key claiming kC is still unresolved -> UNRESOLVED_DEVICE_ALREADY_RESOLVED
      const alreadyRes = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [toSubmitGroup(prevResolve.body.groups[0])],
        idempotency_key: "g3b-already-resolved",
      });
      assert.equal(alreadyRes.status, 200);
      assert.equal(alreadyRes.body.skipped_groups[0].reason, "UNRESOLVED_DEVICE_ALREADY_RESOLVED");
    });
  } finally {
    f.close();
  }
});

test("G3-B1: permission report validation, dedup (no redundant state_rev bump), unreported legacy device, and notice display lifecycle", async () => {
  const f = createDirectFixture();
  try {
    await f.setup();

    const snap0 = await f.a("sync", { state_cursor: 0, policy_rev: -1 });
    assert.equal(snap0.body.permission_report_v1, true);
    assert.equal(snap0.body.notice_display_v1, true);
    assert.equal(snap0.body.devices.find((x) => x.device_key === f.kA).permission_report.reported, false);

    assert.equal((await f.d("permission-report", { mode: "ROOT_HACK", missing_badge_count: 0, items: [] }, f.kA)).status, 400);
    assert.equal((await f.d("permission-report", { mode: "STANDARD", missing_badge_count: -1, items: [] }, f.kA)).status, 400);
    assert.equal(
      (
        await f.d(
          "permission-report",
          {
            mode: "STANDARD",
            missing_badge_count: 1,
            items: [{ key: "overlay", category: "UNKNOWN_CAT", granted: false, badge: true, reason: "overlay_permission_missing" }],
          },
          f.kA,
        )
      ).status,
      400,
    );

    const validReport = {
      mode: "STANDARD",
      missing_badge_count: 1,
      notice_last_reason: "deferred_no_permission",
      items: [
        { key: "overlay", category: "SPECIAL_ACCESS", granted: false, badge: true, reason: "overlay_permission_missing" },
        { key: "battery_saver", category: "OS_OR_ROM_LIMITED", granted: true, badge: false, reason: "os_restricted_write_secure_settings" },
      ],
      exceptions: {
        ringer: "VIBRATE",
        volumes: { RING: 80, MUSIC: 60 },
        toggles: { BLUETOOTH: true },
      },
    };
    const r1 = await f.d("permission-report", validReport, f.kA);
    assert.equal(r1.status, 200);
    assert.equal(r1.body.changed, true);
    assert.equal(r1.body.report_revision, 1);

    const revAfterR1 = f.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev;
    const r2 = await f.d("permission-report", validReport, f.kA);
    assert.equal(r2.status, 200);
    assert.equal(r2.body.changed, false);
    assert.equal(r2.body.report_revision, 1);
    assert.equal(f.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev, revAfterR1);

    const snap1 = await f.a("sync", { state_cursor: 0, policy_rev: -1 });
    const repA = snap1.body.devices.find((x) => x.device_key === f.kA).permission_report;
    assert.equal(repA.reported, true);
    assert.equal(repA.mode, "STANDARD");
    assert.equal(repA.missing_badge_count, 1);
    assert.equal(repA.items.length, 2);
    assert.equal(repA.exceptions.ringer, "VIBRATE");
    assert.equal(snap1.body.devices.find((x) => x.device_key === f.kB).permission_report.reported, false);

    const mid = "11111111-bbbb-4ccc-8ddd-111111111111";
    assert.equal((await f.a("notice-send", { message_id: mid, text: "Hop thong bao G3", ttl_minutes: 30, device_keys: [f.kA] })).status, 200);
    assert.equal((await f.d("notice-ack", { message_id: mid, stage: "deferred", reason: "overlay_permission_missing" }, f.kB)).status, 409);

    const ds1 = await f.d("sync", { notice_v1: true }, f.kA);
    assert.equal(ds1.body.notices.length, 1);

    const def1 = await f.d("notice-ack", {
      message_id: mid,
      stage: "deferred",
      reason: "overlay_permission_missing",
      surface: "DEFERRED_NO_PERMISSION",
    }, f.kA);
    assert.equal(def1.status, 200);
    assert.equal(def1.body.display_status, "DEFERRED_BLOCKED");

    assert.equal((await f.d("notice-ack", { message_id: mid, stage: "dismissed" }, f.kA)).status, 409);
    const nsDef = await f.a("notice-status", { message_id: mid });
    assert.equal(nsDef.body.targets[0].display_status, "DEFERRED_BLOCKED");
    assert.equal(nsDef.body.targets[0].display_reason, "overlay_permission_missing");
    assert.equal(nsDef.body.targets[0].displayed_at, 0);
    assert.equal(nsDef.body.targets[0].dismissed_at, 0);

    const disp = await f.d("notice-ack", { message_id: mid, stage: "displayed", surface: "OVERLAY", reason: "overlay" }, f.kA);
    assert.equal(disp.status, 200);
    assert.equal(disp.body.status, "displayed");

    const staleDef = await f.d("notice-ack", { message_id: mid, stage: "deferred", reason: "overlay_permission_missing" }, f.kA);
    assert.equal(staleDef.status, 200);
    assert.equal(staleDef.body.status, "displayed");

    const dism = await f.d("notice-ack", { message_id: mid, stage: "dismissed" }, f.kA);
    assert.equal(dism.status, 200);
    assert.equal(dism.body.status, "dismissed");
    const afterDism = await f.d("notice-ack", { message_id: mid, stage: "deferred", reason: "locked" }, f.kA);
    assert.equal(afterDism.status, 200);
    assert.equal(afterDism.body.status, "dismissed");

    const midRev = "22222222-bbbb-4ccc-8ddd-222222222222";
    assert.equal((await f.a("notice-send", { message_id: midRev, text: "Revoke test", ttl_minutes: 30, device_keys: [f.kA] })).status, 200);
    await f.d("sync", { notice_v1: true }, f.kA);
    assert.equal((await f.a("notice-revoke", { message_id: midRev, reason: "Cancel" })).status, 200);
    const afterRev = await f.d("notice-ack", { message_id: midRev, stage: "deferred", reason: "locked" }, f.kA);
    assert.equal(afterRev.status, 200);
    assert.equal(afterRev.body.status, "revoked");
  } finally {
    f.close();
  }
});

test("G3-C1: Worker index.ts public routes reach shift-preview, strict shift-change, shift-select, and permission-report through real auth guards", async () => {
  const worker = await loadWorker();
  const db = new DatabaseSync(":memory:");
  const q = {
    exec(sql, ...args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return { toArray: () => stmt.all(...args) };
      stmt.run(...args);
      return { toArray: () => [] };
    },
  };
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
  };
  db.exec(
    "CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT);" +
      "CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT);",
  );
  const users = new Map([
    ["op-a", { user_id: "op-a", employee_code: "OP01", display_name: "Op A", role: "ADMIN", base_role: "ADMIN", role_override: null, status: "ACTIVE" }],
    ["picker-1", { user_id: "picker-1", employee_code: "00123", display_name: "Picker 1", role: "PICKER", base_role: "PICKER", role_override: null, status: "ACTIVE" }],
  ]);
  for (const u of users.values()) {
    db.prepare("INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id) VALUES(?,?,'SUPRA',?,?,?)").run(
      u.employee_code,
      u.display_name,
      u.status,
      u.role,
      u.user_id,
    );
  }
  const keyA = "a".repeat(64);
  const devToken = "c".repeat(64);
  const devHash = createHash("sha256").update(devToken).digest("hex");
  db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:" + keyA, JSON.stringify({ serial_normalized: "PDA-W-01", model: "MT90" }));

  const coreFetch = async (input, init = {}) => {
    const raw = typeof input === "string" ? input : input.url;
    const url = new URL(raw);
    const method = String(init.method || (typeof input === "object" && input.method) || "GET").toUpperCase();
    if (url.pathname === "/auth/user-by-id") {
      return new Response(JSON.stringify({ user: users.get(url.searchParams.get("user_id") || "") || null }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname.startsWith("/pda-manager/v1/")) {
      const req = new Request(raw, { method, headers: new Headers(init.headers || {}), ...(method === "GET" ? {} : { body: init.body ?? "{}" }) });
      const res = await handlePdaManagerRelay(state, req);
      if (res) return res;
    }
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const env = { APP_ENV: "beta", FIREBASE_PROJECT_ID: "test-project", INVENTORY_CORE: { idFromName: (n) => n, get: () => ({ fetch: coreFetch }) } };

  async function http(path, { method = "POST", body, headers = {} } = {}) {
    const res = await worker.fetch(
      new Request("https://inventory.supra.cc.cd" + path, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} },
    );
    const txt = await res.text();
    let parsed = null;
    try {
      parsed = txt ? JSON.parse(txt) : null;
    } catch {
      parsed = txt;
    }
    return { status: res.status, body: parsed };
  }
  async function issueTok(actor) {
    const r = await handlePdaManagerRelay(
      state,
      new Request("https://inventory-core.internal/pda-manager/v1/auth/create", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pdam-actor": actor },
        body: JSON.stringify({ remember: false }),
      }),
    );
    return (await r.json()).token;
  }

  try {
    const tokAdmin = await issueTok("op-a");
    const tokPicker = await issueTok("picker-1");
    const cid = "11111111-1111-4111-8111-111111111111";
    const adm = (op, body = {}, tok = tokAdmin) =>
      http("/api/agent/pda-manager/v1/" + op, { body: { client_id: cid, ...body }, headers: { authorization: "Bearer " + tok } });
    const dev = (op, body = {}) =>
      http("/api/pda/manager/v1/" + op, { body, headers: { "x-pda-device-key": keyA, "x-pda-device-token": devToken } });

    await adm("register", { history_cursor: 0 });
    await adm("enroll", { device_key: keyA, credential_hash: devHash });

    assert.equal((await http("/api/agent/pda-manager/v1/shift-preview", { body: { device_keys: [keyA] } })).status, 401);
    assert.equal((await http("/api/agent/pda-manager/v1/shift-change", { body: { groups: [], shift_code: "CA_1", idempotency_key: "x" } })).status, 401);
    assert.equal((await adm("shift-preview", { device_keys: [keyA] }, tokPicker)).status, 403);
    assert.equal((await adm("shift-change", { groups: [], shift_code: "CA_1", idempotency_key: "x" }, tokPicker)).status, 403);
    assert.equal((await http("/api/pda/manager/v1/shift-select", { body: { session: "x", shift_code: "CA_1" } })).status, 401);
    assert.equal((await http("/api/pda/manager/v1/permission-report", { body: { mode: "STANDARD", missing_badge_count: 0, items: [] } })).status, 401);

    const b = await dev("borrow", { employee_code: "00123", expected_revision: 0 });
    assert.equal(b.status, 200);
    const sel = await dev("shift-select", { session: b.body.session, shift_code: "CA_1" });
    assert.equal(sel.status, 200);
    assert.equal(sel.body.shift_code, "CA_1");

    const pr = await dev("permission-report", {
      mode: "DEVICE_OWNER",
      missing_badge_count: 0,
      notice_last_reason: "idle",
      items: [{ key: "overlay", category: "SPECIAL_ACCESS", granted: true, badge: false, reason: "granted" }],
    });
    assert.equal(pr.status, 200);
    assert.equal(pr.body.changed, true);

    const sp = await adm("shift-preview", { device_keys: [keyA] });
    assert.equal(sp.status, 200);
    assert.equal(sp.body.groups[0].current_shift_code, "CA_1");

    const sc = await adm("shift-change", {
      shift_code: "CA_HC",
      groups: [toSubmitGroup(sp.body.groups[0])],
      reason: "Worker route test",
      idempotency_key: "g3b-worker-route-1",
    });
    assert.equal(sc.status, 200);
    assert.equal(sc.body.updated_groups[0].new_shift_code, "CA_HC");
  } finally {
    db.close();
  }
});
