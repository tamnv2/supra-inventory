import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { handlePdaManagerRelay } from "../src/pda-manager-relay.ts";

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
  // Leading-zero MNV + second employee + manager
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
  // Each case tests a fresh isolated DB with fixed clock through borrow -> return -> employee-preview/borrow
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
        // Borrow on PDA A with leading-zero MNV 00123
        const b1 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: tc.firstShift }, f.kA);
        assert.equal(b1.status, 200, `${tc.name}: first borrow`);
        assert.equal(b1.body.employee_code, "00123");

        // Return on PDA A at firstLogout
        setNow(vnMs(tc.firstLogout));
        assert.equal((await f.a("return", { device_key: f.kA, session: b1.body.session, expected_revision: b1.body.loan_rev })).status, 200);
        assert.equal((await f.d("return-ack", { session: b1.body.session, expected_revision: b1.body.loan_rev }, f.kA)).status, 200);

        // Preview on PDA B (cross-PDA!) at secondLogin
        setNow(vnMs(tc.secondLogin));
        const prev = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kB);
        assert.equal(prev.status, 200, `${tc.name}: preview`);
        assert.equal(prev.body.shift_preview.business_date, tc.expectDate, `${tc.name}: business_date`);
        assert.equal(prev.body.shift_preview.continued_from_previous_day, tc.expectContinued, `${tc.name}: continued`);
        assert.equal(prev.body.shift_preview.shift_code, tc.expectShift, `${tc.name}: shift_code`);
        assert.equal(prev.body.shift_preview.selection_required, tc.expectShift === null, `${tc.name}: selection_required`);

        // When connected to D-1, borrowing on PDA B uses D-1 shift and MUST NOT create a D row in pdam_employee_shift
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
      // 00123 borrows on D-1 (CA_2), returns at 23:45
      const b1 = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kA);
      assert.equal(b1.status, 200);
      setNow(vnMs("2026-12-27T23:45:00.000"));
      await f.a("return", { device_key: f.kA, session: b1.body.session, expected_revision: b1.body.loan_rev });
      await f.d("return-ack", { session: b1.body.session, expected_revision: b1.body.loan_rev }, f.kA);

      // Different MNV 00456 at 00:10 on D MUST NOT inherit 00123's D-1 session
      setNow(vnMs("2026-12-28T00:10:00.000"));
      const prevOther = await f.d("employee-preview", { employee_code: "00456", shift_v1: true }, f.kB);
      assert.equal(prevOther.body.shift_preview.business_date, "2026-12-28");
      assert.equal(prevOther.body.shift_preview.continued_from_previous_day, false);

      // 00456 borrows on D-1? No, borrows on 2026-12-27 on kC and stays open across 00:00 and 05:00
      setNow(vnMs("2026-12-27T23:55:00.000"));
      const bStay = await f.d("borrow", { employee_code: "00456", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kC);
      assert.equal(bStay.status, 200);
      assert.equal(bStay.body.shift_business_date, "2026-12-27");

      // Advance past 00:00 and 05:00: active session stays open on 2026-12-27!
      setNow(vnMs("2026-12-28T05:30:00.000"));
      const syncStay = await f.d("sync", { policy_rev: -1 }, f.kC);
      assert.equal(syncStay.status, 200);
      assert.equal(syncStay.body.session, bStay.body.session);
      assert.equal(syncStay.body.shift_business_date, "2026-12-27");
      assert.equal(syncStay.body.shift_code, "CA_2");

      // Now test newer session on D blocking fallback to older D-1:
      // 00123 borrows at 05:05 on D (gets day D, CA_1), returns at 05:10 on D.
      // Wait: to test before 05:00, create a D session at 00:05 (using explicit day D after 60m gap? Let's test on a fresh MNV or day 29):
      // On 2026-12-28 at 05:05, 00123 borrows (day 2026-12-28, CA_1) and returns at 05:10.
      const bD = await f.d("borrow", { employee_code: "00123", expected_revision: 2, shift_v1: true, shift_code: "CA_1" }, f.kA);
      assert.equal(bD.status, 200);
      assert.equal(bD.body.shift_business_date, "2026-12-28");
      setNow(vnMs("2026-12-28T05:10:00.000"));
      await f.a("return", { device_key: f.kA, session: bD.body.session, expected_revision: bD.body.loan_rev });
      await f.d("return-ack", { session: bD.body.session, expected_revision: bD.body.loan_rev }, f.kA);
      // Even if a closed D-1 session exists, querying at 05:15 uses D (and at 00:20 if a D session already closed at 00:15, it must not skip back to D-1):
      // Verify directly by inserting a closed D session at 00:15 for 00123 on 2026-12-28? Better: use real flow on 2026-12-29:
      // 00123 has D-1 (2026-12-28) logout at 23:10, then 2026-12-29 00:15 borrow (65m gap -> gets 2026-12-29), logout 00:20, then 00:25 preview -> must be 2026-12-29 (not 2026-12-28).
      setNow(vnMs("2026-12-28T23:00:00.000"));
      const b28 = await f.d("borrow", { employee_code: "00123", expected_revision: 4, shift_v1: true }, f.kA);
      assert.equal(b28.status, 200);
      setNow(vnMs("2026-12-28T23:10:00.000"));
      await f.a("return", { device_key: f.kA, session: b28.body.session, expected_revision: b28.body.loan_rev });
      await f.d("return-ack", { session: b28.body.session, expected_revision: b28.body.loan_rev }, f.kA);

      setNow(vnMs("2026-12-29T00:15:00.000"));
      const b29 = await f.d("borrow", { employee_code: "00123", expected_revision: 6, shift_v1: true, shift_code: "CA_HC" }, f.kA);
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
      // Grant multi-device limit = 2 for 00123
      assert.equal((await f.a("multi-device-grant", { employee_code: "00123", max_devices: 2, reason: "G3 test", ttl_minutes: 120 })).status, 200);

      // Preview is read-only
      const p1 = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kA);
      assert.equal(p1.status, 200);
      assert.equal(p1.body.shift_preview.selection_required, true);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift").get().n, 0);

      // Missing shift on shift_v1 borrow -> 409 SHIFT_REQUIRED, no shift, no loan
      const noShift = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true }, f.kA);
      assert.equal(noShift.status, 409);
      assert.equal(noShift.body.error_code, "SHIFT_REQUIRED");
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift").get().n, 0);

      // Failed borrow due to wrong expected_revision -> no shift created!
      const badRev = await f.d("borrow", { employee_code: "00123", expected_revision: 99, shift_v1: true, shift_code: "CA_1" }, f.kA);
      assert.equal(badRev.status, 409);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift").get().n, 0);

      // Previewed on 2026-12-27, submitted on 2026-12-28 -> 409 SHIFT_BUSINESS_DATE_CHANGED, no shift!
      const staleDay = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_1", preview_business_date: "2026-12-27" }, f.kA);
      assert.equal(staleDay.status, 409);
      assert.equal(staleDay.body.error_code, "SHIFT_BUSINESS_DATE_CHANGED");
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift").get().n, 0);

      // PDA A succeeds with CA_1; interleaved PDA B trying CA_2 gets 409 SHIFT_ALREADY_ASSIGNED
      const bA = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_1" }, f.kA);
      assert.equal(bA.status, 200);
      assert.equal(bA.body.shift_code, "CA_1");

      const bBConflict = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_2" }, f.kB);
      assert.equal(bBConflict.status, 409);
      assert.equal(bBConflict.body.error_code, "SHIFT_ALREADY_ASSIGNED");
      assert.equal(bBConflict.body.shift_code, "CA_1");
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift WHERE employee_code='00123' AND business_date='2026-12-28'").get().n, 1);

      // PDA B retries without conflicting shift (or with CA_1) -> succeeds with CA_1
      const bBOk = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true }, f.kB);
      assert.equal(bBOk.status, 200);
      assert.equal(bBOk.body.shift_code, "CA_1");

      // Launcher cannot modify already-assigned shift via shift-select
      const tryEdit = await f.d("shift-select", { session: bA.body.session, shift_code: "CA_2" }, f.kA);
      assert.equal(tryEdit.status, 409);
      assert.equal(tryEdit.body.error_code, "SHIFT_ALREADY_ASSIGNED");
      assert.equal(tryEdit.body.shift_code, "CA_1");

      // Legacy client (0.4.20 without shift_v1) on 00456 borrows without shift_code and no default shift is invented
      const bLegacy = await f.d("borrow", { employee_code: "00456", expected_revision: 0 }, f.kC);
      assert.equal(bLegacy.status, 200);
      assert.equal(bLegacy.body.shift_code, null);
      assert.equal(bLegacy.body.shift_status, "PENDING_SELECTION");
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_employee_shift WHERE employee_code='00456'").get().n, 0);

      // Still respects multi-device limit (00123 already has 2/2)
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

test("G3-A4: offline borrow (untrusted vs trusted time), one-time shift-select, replay after Manager edit", async () => {
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-28T10:00:00.000"), async (setNow) => {
      await f.setup();
      // 1. Offline borrow WITHOUT trusted time: admitted, PENDING_SHIFT_VERIFICATION ("Chờ xác minh Ca"), never guesses receipt date
      const offUntrusted = await f.d("offline-borrow", {
        employee_code: "00123",
        session: "offline:1000000000000001",
        expected_revision: 0,
        shift_v1: true,
        borrowed_at: vnMs("2026-12-28T09:00:00.000"),
        time_trusted: false,
      }, f.kA);
      assert.equal(offUntrusted.status, 200);
      assert.equal(offUntrusted.body.shift_status, "PENDING_SHIFT_VERIFICATION");
      assert.equal(offUntrusted.body.shift_business_date, null);
      assert.equal(offUntrusted.body.shift_code, null);

      // Launcher cannot self-select when time is unverified
      const selBlocked = await f.d("shift-select", { session: "offline:1000000000000001", shift_code: "CA_1" }, f.kA);
      assert.equal(selBlocked.status, 409);
      assert.equal(selBlocked.body.error_code, "SHIFT_TIME_UNVERIFIED");

      // Manager resolves unverified offline session with explicit resolve_business_date
      const prevUnres = await f.a("shift-preview", { device_keys: [f.kA] });
      assert.equal(prevUnres.status, 200);
      assert.equal(prevUnres.body.unresolved_time_devices.length, 1);
      const resMgr = await f.a("shift-change", {
        device_keys: [f.kA],
        shift_code: "CA_1",
        resolve_business_date: "2026-12-28",
        reason: "Xac minh ca cho may offline",
        idempotency_key: "g3-res-1",
      });
      assert.equal(resMgr.status, 200);
      assert.equal(resMgr.body.updated_groups.length, 1);

      // 2. Offline borrow WITH trusted time from yesterday (received today): uses borrowed_at (2026-12-27), not receipt time (2026-12-28)
      const offTrusted = await f.d("offline-borrow", {
        employee_code: "00456",
        session: "offline:1000000000000002",
        expected_revision: 0,
        shift_v1: true,
        borrowed_at: vnMs("2026-12-27T14:30:00.000"),
        time_trusted: true,
      }, f.kB);
      assert.equal(offTrusted.status, 200);
      assert.equal(offTrusted.body.shift_business_date, "2026-12-27");
      assert.equal(offTrusted.body.shift_status, "PENDING_SELECTION");
      assert.equal(offTrusted.body.shift_can_select, true);

      // One-time first shift-select succeeds, second attempt rejected
      const firstSel = await f.d("shift-select", { session: "offline:1000000000000002", shift_code: "CA_2" }, f.kB);
      assert.equal(firstSel.status, 200);
      assert.equal(firstSel.body.shift_code, "CA_2");
      assert.equal(firstSel.body.business_date, "2026-12-27");
      const secondSel = await f.d("shift-select", { session: "offline:1000000000000002", shift_code: "CA_HC" }, f.kB);
      assert.equal(secondSel.status, 409);
      assert.equal(secondSel.body.error_code, "SHIFT_ALREADY_ASSIGNED");

      // Manager edits 00456 on 2026-12-27 -> CA_HC; replaying offline-borrow with old shift_code MUST NOT overwrite Manager!
      const mgrEdit = await f.a("shift-change", {
        device_keys: [f.kB],
        shift_code: "CA_HC",
        reason: "Dieu chuyen ca",
        idempotency_key: "g3-mgr-edit-1",
      });
      assert.equal(mgrEdit.status, 200);
      const replayOff = await f.d("offline-borrow", {
        employee_code: "00456",
        session: "offline:1000000000000002",
        expected_revision: 0,
        shift_v1: true,
        shift_code: "CA_1",
        borrowed_at: vnMs("2026-12-27T14:30:00.000"),
        time_trusted: true,
      }, f.kB);
      assert.equal(replayOff.status, 200);
      assert.equal(replayOff.body.shift_code, "CA_HC");

      // Untrusted offline-journal EXIT must NOT corrupt overnight continuation anchor
      setNow(vnMs("2026-12-28T23:50:00.000"));
      const jExit = await f.d("offline-journal", {
        entries: [
          {
            entry_id: "j-untrusted-1",
            sequence: 1,
            entry_type: "EXIT",
            at: vnMs("2026-12-28T23:45:00.000"),
            session: "offline:1000000000000001",
            employee_code: "00123",
            time_trusted: false,
          },
        ],
      }, f.kA);
      assert.equal(jExit.status, 200);
      setNow(vnMs("2026-12-29T00:10:00.000"));
      const prevAfterUntrusted = await f.d("employee-preview", { employee_code: "00123", shift_v1: true }, f.kA);
      assert.equal(prevAfterUntrusted.body.shift_preview.business_date, "2026-12-29");
      assert.equal(prevAfterUntrusted.body.shift_preview.continued_from_previous_day, false);
    });
  } finally {
    f.close();
  }
});

test("G3-A5: Manager batch shift-preview/change, extra devices outside selection, stale rev, borrower swap, idempotency, loan_rev unchanged, delta sync", async () => {
  const f = createDirectFixture();
  try {
    await withFakeClock(vnMs("2026-12-28T09:00:00.000"), async () => {
      await f.setup();
      await f.a("multi-device-grant", { employee_code: "00123", max_devices: 2, reason: "Batch test", ttl_minutes: 120 });

      const bA = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true, shift_code: "CA_1" }, f.kA);
      const bB = await f.d("borrow", { employee_code: "00123", expected_revision: 0, shift_v1: true }, f.kB);
      const bC = await f.d("borrow", { employee_code: "00456", expected_revision: 0, shift_v1: true, shift_code: "CA_1" }, f.kC);
      assert.equal(bA.status, 200);
      assert.equal(bB.status, 200);
      assert.equal(bC.status, 200);

      // Record loan_rev and manager sync cursor before shift change
      const snapBefore = await f.a("sync", { state_cursor: 0, policy_rev: -1 });
      assert.equal(snapBefore.body.shift_v1, true);
      const cursorBefore = snapBefore.body.state_cursor;
      const loanRevA = snapBefore.body.devices.find((x) => x.device_key === f.kA).loan_rev;
      const loanRevB = snapBefore.body.devices.find((x) => x.device_key === f.kB).loan_rev;

      // Preview selecting ONLY kA and kC: must reveal kB as extra_device_key in 00123's group!
      const prev = await f.a("shift-preview", { device_keys: [f.kA, f.kC] });
      assert.equal(prev.status, 200);
      assert.equal(prev.body.summary.group_count, 2);
      assert.equal(prev.body.summary.affected_employee_count, 2);
      assert.equal(prev.body.summary.total_affected_device_count, 3);
      assert.equal(prev.body.summary.extra_affected_device_count, 1);
      const grp123 = prev.body.groups.find((g) => g.employee_code === "00123");
      assert.deepEqual(grp123.extra_device_keys, [f.kB]);
      assert.equal(grp123.current_shift_revision, 1);

      // Stale revision rejected cleanly for that group
      const stale = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [{ employee_code: "00123", business_date: "2026-12-28", expected_shift_revision: 99 }],
        reason: "Stale rev test",
      });
      assert.equal(stale.status, 200);
      assert.equal(stale.body.updated_groups.length, 0);
      assert.equal(stale.body.skipped_groups.length, 1);
      assert.equal(stale.body.skipped_groups[0].reason, "SHIFT_REVISION_CONFLICT");

      // Apply batch change for 00123 (pinned to revision 1 and sessions) -> CA_2
      const chg = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [
          {
            employee_code: "00123",
            business_date: "2026-12-28",
            expected_shift_revision: 1,
            expected_sessions: { [f.kA]: bA.body.session, [f.kB]: bB.body.session },
          },
        ],
        reason: "Doi sang Ca 2",
        idempotency_key: "idem-shift-batch-1",
      });
      assert.equal(chg.status, 200);
      assert.equal(chg.body.updated_groups.length, 1);
      assert.equal(chg.body.updated_groups[0].new_shift_revision, 2);
      assert.equal(chg.body.idempotent_replay, false);

      // Idempotent retry -> no revision bump, no duplicate audit
      const auditCountBefore = f.db.prepare("SELECT COUNT(*) AS n FROM pdam_shift_audit").get().n;
      const retry = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [
          {
            employee_code: "00123",
            business_date: "2026-12-28",
            expected_shift_revision: 1,
            expected_sessions: { [f.kA]: bA.body.session, [f.kB]: bB.body.session },
          },
        ],
        reason: "Doi sang Ca 2",
        idempotency_key: "idem-shift-batch-1",
      });
      assert.equal(retry.status, 200);
      assert.equal(retry.body.idempotent_replay, true);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_shift_audit").get().n, auditCountBefore);

      // No-op change (already CA_2) -> no revision bump, no new audit
      const noop = await f.a("shift-change", {
        shift_code: "CA_2",
        groups: [{ employee_code: "00123", business_date: "2026-12-28", expected_shift_revision: 2 }],
        reason: "No-op test",
      });
      assert.equal(noop.status, 200);
      assert.equal(noop.body.noop_groups.length, 1);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_shift_audit").get().n, auditCountBefore);

      // Delta sync from cursorBefore MUST deliver BOTH kA and kB with shift_code=CA_2 and UNCHANGED loan_rev!
      const delta = await f.a("sync", { state_cursor: cursorBefore, policy_rev: -1 });
      assert.equal(delta.status, 200);
      const dA = delta.body.devices.find((x) => x.device_key === f.kA);
      const dB = delta.body.devices.find((x) => x.device_key === f.kB);
      assert.ok(dA && dB, "both devices in delta");
      assert.equal(dA.shift_code, "CA_2");
      assert.equal(dB.shift_code, "CA_2");
      assert.equal(dA.shift_revision, 2);
      assert.equal(dA.loan_rev, loanRevA, "loan_rev must NOT change on shift update");
      assert.equal(dB.loan_rev, loanRevB, "loan_rev must NOT change on shift update");

      // Offline PDA B reconnects via device/sync -> receives updated CA_2
      const devSyncB = await f.d("sync", { policy_rev: -1 }, f.kB);
      assert.equal(devSyncB.status, 200);
      assert.equal(devSyncB.body.shift_code, "CA_2");
      assert.equal(devSyncB.body.shift_revision, 2);

      // Borrower swap between preview and submit -> skipped with DEVICE_SESSION_CHANGED
      const prevC = await f.a("shift-preview", { device_keys: [f.kC] });
      const oldSessionC = prevC.body.groups[0].selected_sessions[f.kC];
      await f.a("return", { device_key: f.kC, session: oldSessionC, expected_revision: bC.body.loan_rev });
      await f.d("return-ack", { session: oldSessionC, expected_revision: bC.body.loan_rev }, f.kC);
      const swapped = await f.a("shift-change", {
        shift_code: "CA_HC",
        groups: [
          {
            employee_code: "00456",
            business_date: "2026-12-28",
            expected_shift_revision: 1,
            expected_sessions: { [f.kC]: oldSessionC },
          },
        ],
        reason: "Swap race test",
      });
      assert.equal(swapped.status, 200);
      assert.equal(swapped.body.updated_groups.length, 0);
      assert.equal(swapped.body.skipped_groups[0].reason, "DEVICE_SESSION_CHANGED");
    });
  } finally {
    f.close();
  }
});

test("G3-B1: permission report validation, dedup (no redundant state_rev bump), unreported legacy device, and notice display lifecycle", async () => {
  const f = createDirectFixture();
  try {
    await f.setup();

    // Unreported legacy device shows reported=false (never infers granted)
    const snap0 = await f.a("sync", { state_cursor: 0, policy_rev: -1 });
    assert.equal(snap0.body.permission_report_v1, true);
    assert.equal(snap0.body.notice_display_v1, true);
    assert.equal(snap0.body.devices.find((x) => x.device_key === f.kA).permission_report.reported, false);

    // Invalid permission report payloads rejected with 400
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

    // Valid permission report matching Launcher G2 PermissionChecklist.statusSummaryJson + DeviceSettingsEnforcer.exceptionsJson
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

    // Identical heartbeat -> changed=false, NO DB write, NO state_rev bump, NO report_revision bump!
    const r2 = await f.d("permission-report", validReport, f.kA);
    assert.equal(r2.status, 200);
    assert.equal(r2.body.changed, false);
    assert.equal(r2.body.report_revision, 1);
    assert.equal(f.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev, revAfterR1);

    // Manager sync sees exact permission_report on kA while kB remains unreported
    const snap1 = await f.a("sync", { state_cursor: 0, policy_rev: -1 });
    const repA = snap1.body.devices.find((x) => x.device_key === f.kA).permission_report;
    assert.equal(repA.reported, true);
    assert.equal(repA.mode, "STANDARD");
    assert.equal(repA.missing_badge_count, 1);
    assert.equal(repA.items.length, 2);
    assert.equal(repA.exceptions.ringer, "VIBRATE");
    assert.equal(snap1.body.devices.find((x) => x.device_key === f.kB).permission_report.reported, false);

    // Notice display status lifecycle: sent -> deferred (blocked) -> displayed -> dismissed
    const mid = "11111111-bbbb-4ccc-8ddd-111111111111";
    assert.equal((await f.a("notice-send", { message_id: mid, text: "Hop thong bao G3", ttl_minutes: 30, device_keys: [f.kA] })).status, 200);

    // Wrong device cannot ACK or defer
    assert.equal((await f.d("notice-ack", { message_id: mid, stage: "deferred", reason: "overlay_permission_missing" }, f.kB)).status, 409);

    // Device fetches notice
    const ds1 = await f.d("sync", { notice_v1: true }, f.kA);
    assert.equal(ds1.body.notices.length, 1);

    // Device reports deferred (blocked by missing overlay permission)
    const def1 = await f.d("notice-ack", {
      message_id: mid,
      stage: "deferred",
      reason: "overlay_permission_missing",
      surface: "DEFERRED_NO_PERMISSION",
    }, f.kA);
    assert.equal(def1.status, 200);
    assert.equal(def1.body.display_status, "DEFERRED_BLOCKED");

    // Deferred notice MUST NOT be auto-marked read, and cannot jump straight to dismissed without displayed!
    assert.equal((await f.d("notice-ack", { message_id: mid, stage: "dismissed" }, f.kA)).status, 409);
    const nsDef = await f.a("notice-status", { message_id: mid });
    assert.equal(nsDef.body.targets[0].display_status, "DEFERRED_BLOCKED");
    assert.equal(nsDef.body.targets[0].display_reason, "overlay_permission_missing");
    assert.equal(nsDef.body.targets[0].displayed_at, 0);
    assert.equal(nsDef.body.targets[0].dismissed_at, 0);

    // Device later displays box -> displayed (still not read)
    const disp = await f.d("notice-ack", { message_id: mid, stage: "displayed", surface: "OVERLAY", reason: "overlay" }, f.kA);
    assert.equal(disp.status, 200);
    assert.equal(disp.body.status, "displayed");

    // Replay of old deferred after displayed MUST NOT regress status!
    const staleDef = await f.d("notice-ack", { message_id: mid, stage: "deferred", reason: "overlay_permission_missing" }, f.kA);
    assert.equal(staleDef.status, 200);
    assert.equal(staleDef.body.status, "displayed");

    // User taps "Đã đọc" -> dismissed; replay of deferred/displayed MUST NOT regress!
    const dism = await f.d("notice-ack", { message_id: mid, stage: "dismissed" }, f.kA);
    assert.equal(dism.status, 200);
    assert.equal(dism.body.status, "dismissed");
    const afterDism = await f.d("notice-ack", { message_id: mid, stage: "deferred", reason: "locked" }, f.kA);
    assert.equal(afterDism.status, 200);
    assert.equal(afterDism.body.status, "dismissed");

    // Revoked notice: replay of deferred MUST NOT resurrect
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

test("G3-C1: Worker index.ts public routes reach shift-preview, shift-change, shift-select, and permission-report through real auth guards", async () => {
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

    // Auth boundaries on new routes
    assert.equal((await http("/api/agent/pda-manager/v1/shift-preview", { body: { device_keys: [keyA] } })).status, 401);
    assert.equal((await http("/api/agent/pda-manager/v1/shift-change", { body: { device_keys: [keyA], shift_code: "CA_1" } })).status, 401);
    assert.equal((await adm("shift-preview", { device_keys: [keyA] }, tokPicker)).status, 403);
    assert.equal((await adm("shift-change", { device_keys: [keyA], shift_code: "CA_1" }, tokPicker)).status, 403);
    assert.equal((await http("/api/pda/manager/v1/shift-select", { body: { session: "x", shift_code: "CA_1" } })).status, 401);
    assert.equal((await http("/api/pda/manager/v1/permission-report", { body: { mode: "STANDARD", missing_badge_count: 0, items: [] } })).status, 401);

    // End-to-end through Worker public routes
    const b = await dev("borrow", { employee_code: "00123", expected_revision: 0 }); // legacy without shift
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

    const sc = await adm("shift-change", { device_keys: [keyA], shift_code: "CA_HC", reason: "Worker route test" });
    assert.equal(sc.status, 200);
    assert.equal(sc.body.updated_groups[0].new_shift_code, "CA_HC");
  } finally {
    db.close();
  }
});
