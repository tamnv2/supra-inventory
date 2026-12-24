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
