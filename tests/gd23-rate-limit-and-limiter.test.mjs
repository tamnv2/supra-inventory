import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";

const requireFromService = createRequire(new URL("../service/package.json", import.meta.url));
const ts = requireFromService("typescript");

function loadTs(relPath, mocks = {}, globals = {}) {
  const src = readFileSync(new URL("../" + relPath, import.meta.url), "utf8");
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(out, {
    exports,
    require(name) {
      if (name in mocks) return mocks[name];
      throw new Error("unexpected import: " + name);
    },
    Date, Math, Number, String, JSON, Map, Set, Array, Object, Error, RegExp, Intl,
    Uint8Array, URL, Element: class Element {},
    console, crypto, TextEncoder, setTimeout,
    ...globals,
  });
  return exports;
}

class FakeStorage {
  constructor(backing = new Map()) { this.map = backing; }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
  key(i) { return [...this.map.keys()][i] ?? null; }
  get length() { return this.map.size; }
}

test("log-upload-limiter begin/complete/abort never 429s honest retry after abort", () => {
  const { createUploadLimiter } = loadTs("service/src/log-upload-limiter.ts");
  const limiter = createUploadLimiter(10_000, 10, 60_000);
  // First attempt reserves in-flight
  const a1 = limiter.begin("dev1", 1000);
  assert.equal(a1.allowed, true);
  // Concurrent duplicate blocked while in-flight
  const dup = limiter.begin("dev1", 1500);
  assert.equal(dup.allowed, false);
  assert.ok(dup.retryAfterSeconds >= 1);
  // Aborting failed attempt frees reservation immediately
  limiter.abort(a1.ticket);
  const a2 = limiter.begin("dev1", 2000);
  assert.equal(a2.allowed, true);
  // Completing arms the window
  limiter.complete(a2.ticket, 2500);
  const a3 = limiter.begin("dev1", 5000);
  assert.equal(a3.allowed, false);
  assert.equal(a3.retryAfterSeconds, 8);
  // After window expires, allowed again
  const a4 = limiter.begin("dev1", 12_500);
  assert.equal(a4.allowed, true);
});

test("Web parseRateLimitRetryAtMs honors max(header, body, existing) without 6h/7d cap", () => {
  const quietHours = loadTs("web/src/log-quiet-hours.ts");
  const storage = new FakeStorage();
  const logger = loadTs("web/src/runtime-logger.ts", {
    "./api": { ApiError: class ApiError extends Error {}, getSessionDiagnosticIdentity: () => ({ user_id: "u1", session_generation: 1, session_channel: "WEB" }), hasSession: () => true, uploadRuntimeLog: async () => ({}) },
    "./log-quiet-hours": quietHours,
    "./web-version": { WEB_VERSION: "test" },
  }, { localStorage: storage, window: { setTimeout, clearTimeout, setInterval: () => 0, addEventListener: () => {} }, document: { addEventListener: () => {}, visibilityState: "visible" }, location: { origin: "https://example.test", pathname: "/", hash: "" }, navigator: { userAgent: "test", platform: "win", language: "vi", languages: ["vi"], onLine: true }, performance: { getEntriesByType: () => [] }, screen: { width: 1366, height: 768, availWidth: 1366, availHeight: 768, colorDepth: 24 } });

  const now = Date.parse("2027-01-02T03:00:00Z"); // 10:00 VN
  // 120s header vs 240s body
  assert.equal(logger.parseRateLimitRetryAtMs("120", 240, 0, 1, now, "d1"), now + 240_000);
  // 240s header vs 120s body
  assert.equal(logger.parseRateLimitRetryAtMs("240", 120, 0, 1, now, "d1"), now + 240_000);
  // >7 days (8d = 691200s) NOT capped
  assert.equal(logger.parseRateLimitRetryAtMs("691200", null, 0, 1, now, "d1"), now + 691_200_000);
  // HTTP-date in future
  const futureDate = "Sun, 10 Jan 2027 03:00:00 GMT";
  assert.equal(logger.parseRateLimitRetryAtMs(futureDate, null, 0, 1, now, "d1"), Date.parse(futureDate));
  // Existing further deadline NOT shortened
  const further = now + 3_600_000;
  assert.equal(logger.parseRateLimitRetryAtMs("60", 120, further, 1, now, "d1"), further);
  // Past / invalid falls back to jittered backoff > now
  const fallback = logger.parseRateLimitRetryAtMs("Sat, 01 Jan 2000 00:00:00 GMT", -5, 0, 1, now, "d1");
  assert.ok(fallback > now + 10 * 60_000 && fallback < now + 20 * 60_000);
  // Quiet-hours clamp: 02:00 VN clamped to 05:00 VN
  const night = Date.parse("2027-01-02T18:55:00Z"); // 01:55 VN
  const clamped = logger.parseRateLimitRetryAtMs("300", null, 0, 1, night, "d1");
  assert.equal(clamped, Date.parse("2027-01-02T22:00:00Z")); // 05:00 VN
});

test("Web 429 durable localStorage blocks subsequent send/manual across tabs until deadline", async () => {
  const quietHours = loadTs("web/src/log-quiet-hours.ts");
  const sharedBacking = new Map();
  let calls = 0;
  class FakeApiError extends Error {
    constructor(status, code, msg, retryAfterHeader = null, retryAfterSeconds = null) {
      super(msg);
      this.status = status;
      this.code = code;
      this.retryAfterHeader = retryAfterHeader;
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }
  const makeTab = (nowRef) => {
    class FixedDate extends Date {
      constructor(...a) { super(a.length ? a[0] : nowRef.ms); }
      static now() { return nowRef.ms; }
    }
    return loadTs("web/src/runtime-logger.ts", {
      "./api": {
        ApiError: FakeApiError,
        getSessionDiagnosticIdentity: () => ({ user_id: "u1", session_generation: 1, session_channel: "WEB" }),
        hasSession: () => true,
        uploadRuntimeLog: async () => {
          calls++;
          if (calls === 1) throw new FakeApiError(429, "RATE_LIMITED", "slow down", "120", 240);
          return { receipt_version: 2, status: "ARCHIVE_SYNCED", durable: true, bundle_id: "x", content_sha256: "y", receipt_id: "r1", stored_at: new Date(nowRef.ms).toISOString() };
        },
      },
      "./log-quiet-hours": quietHours,
      "./web-version": { WEB_VERSION: "test" },
    }, {
      Date: FixedDate,
      localStorage: new FakeStorage(sharedBacking),
      window: { innerWidth: 1366, innerHeight: 768, devicePixelRatio: 1, setTimeout, clearTimeout, setInterval: () => 0, addEventListener: () => {} },
      document: { title: "t", referrer: "", addEventListener: () => {}, visibilityState: "visible", querySelectorAll: () => [], activeElement: null },
      location: { origin: "https://example.test", pathname: "/", hash: "" },
      navigator: { userAgent: "test", platform: "win", language: "vi", languages: ["vi"], onLine: true },
      performance: { getEntriesByType: () => [] },
      screen: { width: 1366, height: 768, availWidth: 1366, availHeight: 768, colorDepth: 24 },
    });
  };
  const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") }; // 10:00 VN
  const tab1 = makeTab(nowRef);
  const tab2 = makeTab(nowRef);
  // First call hits 429 (max(120,240) = 240s)
  assert.equal(await tab1.sendWebRuntimeLog("manual"), false);
  assert.equal(calls, 1);
  // Second tab before deadline is blocked without hitting network
  nowRef.ms += 60_000;
  assert.equal(await tab2.sendWebRuntimeLog("manual"), false);
  assert.equal(calls, 1);
  // After 240s, request is allowed again
  nowRef.ms += 181_000;
  await tab2.sendWebRuntimeLog("manual");
  assert.equal(calls, 2);
});
