import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";

const requireFromService = createRequire(new URL("../service/package.json", import.meta.url));
const ts = requireFromService("typescript");

function loadTs(relPath, mocks = {}, globals = {}) {
  const src = readFileSync(new URL("../" + relPath, import.meta.url), "utf8")
    .replace(/\bimport\.meta\.env\b/g, "({ VITE_API_BASE_URL: '' })");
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
    Uint8Array, URL, URLSearchParams, Headers, Response, CustomEvent, WeakMap, Promise,
    atob, btoa, Element: class Element {},
    console, crypto, TextEncoder, setTimeout, clearTimeout,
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

function createRealWebStack({
  nowRef,
  localBacking = new Map(),
  sessionBacking = new Map(),
  fetchImpl,
  cryptoOverride = null,
}) {
  const SESSION_KEY = "supra_inventory_interactive_session_v2";
  if (!localBacking.has(SESSION_KEY)) {
    const tokenPayload = Buffer.from(JSON.stringify({
      app_session_channel: "WEB",
      app_session_generation: 7,
    })).toString("base64url");
    localBacking.set(SESSION_KEY, JSON.stringify({
      id_token: `hdr.${tokenPayload}.sig`,
      refresh_token: "rt_test_token",
      expires_at: nowRef.ms + 3_600_000,
      session_generation: 7,
      session_channel: "WEB",
      user: {
        user_id: "user_root_1",
        firebase_uid: "fb_1",
        employee_code: "ROOT",
        display_name: "Root",
        role: "ROOT",
        base_role: "ROOT",
        status: "ACTIVE",
        password_changed_at: null,
      },
    }));
  }

  class FixedDate extends Date {
    constructor(...args) { super(args.length ? args[0] : nowRef.ms); }
    static now() { return nowRef.ms; }
  }

  const dispatchedEvents = [];
  const localStorage = new FakeStorage(localBacking);
  const sessionStorage = new FakeStorage(sessionBacking);
  const win = {
    innerWidth: 1366,
    innerHeight: 768,
    devicePixelRatio: 1,
    location: { origin: "https://inventory.supra.cc.cd", pathname: "/", hash: "" },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    addEventListener: () => {},
    dispatchEvent(evt) { dispatchedEvents.push(evt); return true; },
  };
  const globals = {
    Date: FixedDate,
    localStorage,
    sessionStorage,
    window: win,
    document: {
      title: "Supra",
      referrer: "",
      addEventListener: () => {},
      visibilityState: "visible",
      querySelectorAll: () => [],
      activeElement: null,
    },
    location: win.location,
    navigator: {
      userAgent: "Mozilla/5.0 test",
      platform: "Win32",
      language: "vi",
      languages: ["vi"],
      onLine: true,
    },
    performance: {
      now: () => nowRef.ms,
      getEntriesByType: () => [],
    },
    screen: { width: 1366, height: 768, availWidth: 1366, availHeight: 768, colorDepth: 24 },
    fetch: fetchImpl,
    crypto: cryptoOverride || crypto,
  };

  const quietHours = loadTs("web/src/log-quiet-hours.ts", {}, globals);
  const transport = loadTs("web/src/d173-command-transport.ts", {}, globals);
  const intentJournal = loadTs("web/src/d173-intent-journal.ts", {}, globals);
  const api = loadTs("web/src/api.ts", {
    "./d173-command-transport": transport,
    "./d173-intent-journal": intentJournal,
  }, globals);
  const logger = loadTs("web/src/runtime-logger.ts", {
    "./api": api,
    "./log-quiet-hours": quietHours,
    "./web-version": { WEB_VERSION: "3.3.23-test" },
  }, globals);

  return { api, logger, localStorage, localBacking, dispatchedEvents };
}

function readPersistedRateLimit(localBacking) {
  for (const [k, v] of localBacking.entries()) {
    if (k.startsWith("supra_inventory_web_log_rate_limit_v1:")) {
      return JSON.parse(v);
    }
  }
  return null;
}

function makeArchiveAckResponse(reqBody, nowMs) {
  return new Response(JSON.stringify({
    status: "ARCHIVE_SYNCED",
    receipt_version: 2,
    durable: true,
    bundle_id: reqBody.bundle_id,
    content_sha256: reqBody.content_sha256,
    receipt_id: "rcpt_test_1",
    stored_at: new Date(nowMs).toISOString(),
  }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("Real stack: 429 with Retry-After 7200 preserves header across HTML, text, empty, JSON null, primitive, array, and unreadable body without leaking raw body", async () => {
  const cases = [
    {
      name: "html",
      makeResponse: () => new Response("<html><body>429 SECRET_RAW_HTML_TOKEN</body></html>", {
        status: 429,
        headers: { "content-type": "text/html", "retry-after": "7200" },
      }),
      rawSecret: "SECRET_RAW_HTML_TOKEN",
    },
    {
      name: "plain_text",
      makeResponse: () => new Response("Too Many Requests SECRET_RAW_TEXT_BODY", {
        status: 429,
        headers: { "content-type": "text/plain", "retry-after": "7200" },
      }),
      rawSecret: "SECRET_RAW_TEXT_BODY",
    },
    {
      name: "empty_body",
      makeResponse: () => new Response("", {
        status: 429,
        headers: { "retry-after": "7200" },
      }),
      rawSecret: null,
    },
    {
      name: "json_null",
      makeResponse: () => new Response("null", {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "7200" },
      }),
      rawSecret: null,
    },
    {
      name: "json_string",
      makeResponse: () => new Response(JSON.stringify("SECRET_RAW_JSON_STRING"), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "7200" },
      }),
      rawSecret: "SECRET_RAW_JSON_STRING",
    },
    {
      name: "json_array",
      makeResponse: () => new Response(JSON.stringify(["SECRET_RAW_JSON_ARRAY"]), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "7200" },
      }),
      rawSecret: "SECRET_RAW_JSON_ARRAY",
    },
    {
      name: "unreadable_body",
      makeResponse: () => ({
        status: 429,
        ok: false,
        headers: new Headers({ "content-type": "text/html", "retry-after": "7200" }),
        async text() { throw new Error("SECRET_STREAM_ABORT_DETAIL"); },
      }),
      rawSecret: "SECRET_STREAM_ABORT_DETAIL",
    },
  ];

  for (const c of cases) {
    const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") }; // 10:00 VN
    const localBacking = new Map();
    let fetchCalls = 0;

    // 1. Direct readJson check
    const directStack = createRealWebStack({ nowRef, localBacking: new Map(), fetchImpl: async () => c.makeResponse() });
    await assert.rejects(
      async () => directStack.api.readJson(c.makeResponse()),
      (err) => {
        assert.equal(err instanceof directStack.api.ApiError, true, `${c.name}: must throw ApiError`);
        assert.equal(err.status, 429, `${c.name}: status must be 429`);
        assert.equal(err.retryAfterHeader, "7200", `${c.name}: retryAfterHeader must be 7200`);
        if (c.rawSecret) {
          assert.equal(err.message.includes(c.rawSecret), false, `${c.name}: must not leak raw body`);
        }
        return true;
      },
    );

    // 2. End-to-end uploadRuntimeLog -> authorizedFetch -> readJson -> send
    const stack1 = createRealWebStack({
      nowRef,
      localBacking,
      fetchImpl: async () => {
        fetchCalls++;
        return c.makeResponse();
      },
    });
    const ok = await stack1.logger.sendWebRuntimeLog(`case_${c.name}`);
    assert.equal(ok, false, `${c.name}: 429 send must return false`);
    assert.equal(fetchCalls, 1, `${c.name}: first attempt must hit fetch once`);

    const state = readPersistedRateLimit(localBacking);
    assert.ok(state, `${c.name}: rate limit state must be persisted`);
    assert.equal(state.next_attempt_at_ms, nowRef.ms + 7_200_000, `${c.name}: must honor Retry-After 7200`);

    // Verify no raw secret leaked into diagnostic snapshot / upload_failed event
    if (c.rawSecret) {
      const snap = JSON.stringify(stack1.logger.getWebRuntimeDiagnosticSnapshot("check"));
      assert.equal(snap.includes(c.rawSecret), false, `${c.name}: diagnostic snapshot must not leak raw body`);
    }

    // 3. Before deadline (even after reload = fresh module instances sharing localStorage), 0 uploads allowed
    nowRef.ms += 7_199_000;
    const reloaded = createRealWebStack({
      nowRef,
      localBacking,
      fetchImpl: async () => {
        fetchCalls++;
        return makeArchiveAckResponse({ bundle_id: "x", content_sha256: "y" }, nowRef.ms);
      },
    });
    assert.equal(await reloaded.logger.sendWebRuntimeLog("before_deadline"), false, `${c.name}: reload before deadline must block`);
    await reloaded.logger.maybeSendScheduledWebLog();
    assert.equal(fetchCalls, 1, `${c.name}: zero network calls before deadline across reload`);
  }
});

test("Real stack: 429 honors HTTP-date, JSON 120 vs 240 both ways, existing further cooldown, and invalid/missing header backoff+jitter", async () => {
  // (a) HTTP-date in future
  {
    const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") }; // 10:00 VN
    const localBacking = new Map();
    const httpDate = "Sun, 03 Jan 2027 05:00:00 GMT";
    const stack = createRealWebStack({
      nowRef,
      localBacking,
      fetchImpl: async () => new Response("rate limited", {
        status: 429,
        headers: { "content-type": "text/plain", "retry-after": httpDate },
      }),
    });
    assert.equal(await stack.logger.sendWebRuntimeLog("http_date"), false);
    assert.equal(readPersistedRateLimit(localBacking).next_attempt_at_ms, Date.parse(httpDate));
  }

  // (b) JSON 120 vs 240 both ways
  for (const [hdr, bodySec] of [["120", 240], ["240", 120]]) {
    const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") };
    const localBacking = new Map();
    const stack = createRealWebStack({
      nowRef,
      localBacking,
      fetchImpl: async () => new Response(JSON.stringify({
        error: "RATE_LIMITED",
        message: "Too many requests",
        retry_after_seconds: bodySec,
      }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": hdr },
      }),
    });
    assert.equal(await stack.logger.sendWebRuntimeLog("both_ways"), false);
    assert.equal(readPersistedRateLimit(localBacking).next_attempt_at_ms, nowRef.ms + 240_000);
  }

  // (c) Existing further cooldown is preserved (not shortened by a smaller 429)
  {
    const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") };
    const localBacking = new Map();
    const further = nowRef.ms + 3_600_000;
    const stack = createRealWebStack({ nowRef, localBacking, fetchImpl: async () => new Response("", { status: 429 }) });
    const computed = stack.logger.parseRateLimitRetryAtMs("120", 240, further, 2, nowRef.ms, "dev");
    assert.equal(computed, further);
  }

  // (d) Invalid / missing headers fall back to backoff + jitter (including V8 Date.parse trap "invalid 2099")
  for (const badHeader of [null, "", "abc", "-60", "0", "120.5", "invalid 2099", "Sat, 01 Jan 2000 00:00:00 GMT"]) {
    const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") };
    const localBacking = new Map();
    const headers = { "content-type": "application/json" };
    if (badHeader !== null) headers["retry-after"] = badHeader;
    const stack = createRealWebStack({
      nowRef,
      localBacking,
      fetchImpl: async () => new Response(JSON.stringify({ error: "RATE_LIMITED" }), { status: 429, headers }),
    });
    assert.equal(await stack.logger.sendWebRuntimeLog("bad_header"), false);
    const nextAt = readPersistedRateLimit(localBacking).next_attempt_at_ms;
    const delta = nextAt - nowRef.ms;
    assert.ok(
      delta >= 12 * 60_000 && delta <= 18 * 60_000,
      `badHeader=${JSON.stringify(badHeader)} expected 15m +/-20% backoff+jitter, got ${delta}ms`,
    );
  }
});

test("Real stack: out-of-order completion of 2 concurrent requests after expired cooldown must NOT clear new 429 deadline", async () => {
  const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") }; // 10:00 VN
  const localBacking = new Map();
  // Seed a previously expired cooldown with failure_streak=1
  localBacking.set(
    "supra_inventory_web_log_rate_limit_v1:user_root_1:7",
    JSON.stringify({ next_attempt_at_ms: nowRef.ms - 1_000, failure_streak: 1 }),
  );

  const pendingFetches = [];
  const stack = createRealWebStack({
    nowRef,
    localBacking,
    fetchImpl: async (_url, init) => new Promise((resolve) => {
      pendingFetches.push({ body: JSON.parse(init.body), resolve });
    }),
  });

  // Launch Req A and Req B concurrently in the same group
  const reqA = stack.logger.sendWebRuntimeLog("req_a");
  const reqB = stack.logger.sendWebRuntimeLog("req_b");
  // Wait microtasks until both hit fetch
  for (let i = 0; i < 20 && pendingFetches.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(pendingFetches.length, 2, "both concurrent requests should reach fetch");

  // Req B finishes FIRST with 429 Retry-After: 7200
  pendingFetches[1].resolve(new Response("<html>429</html>", {
    status: 429,
    headers: { "content-type": "text/html", "retry-after": "7200" },
  }));
  assert.equal(await reqB, false);
  const expectedDeadline = nowRef.ms + 7_200_000;
  assert.equal(readPersistedRateLimit(localBacking).next_attempt_at_ms, expectedDeadline);

  // Req A finishes SECOND with valid 200 ACK v2
  pendingFetches[0].resolve(makeArchiveAckResponse(pendingFetches[0].body, nowRef.ms));
  assert.equal(await reqA, true);

  // New 429 deadline from Req B MUST still be intact!
  const afterState = readPersistedRateLimit(localBacking);
  assert.equal(afterState.next_attempt_at_ms, expectedDeadline, "stale ACK must not clear newer 429 deadline");

  // Subsequent upload before deadline must be blocked (no 3rd fetch)
  nowRef.ms += 60_000;
  assert.equal(await stack.logger.sendWebRuntimeLog("req_c"), false);
  assert.equal(pendingFetches.length, 2, "no upload may start while newer 429 deadline is active");
});

test("Real stack: re-checks quiet hours [00:00,05:00) VN and new 429 deadline right before request after awaits", async () => {
  // (a) Starts at 23:59:59.500 VN, crosses midnight during sha256Hex await -> must abort before fetch
  {
    const nowRef = { ms: Date.parse("2027-01-02T16:59:59.500Z") }; // 23:59:59.500 VN
    const localBacking = new Map();
    let fetchCalls = 0;
    let digestCalls = 0;
    const cryptoOverride = {
      randomUUID: () => crypto.randomUUID(),
      subtle: {
        async digest(alg, data) {
          digestCalls++;
          if (digestCalls === 2) {
            nowRef.ms = Date.parse("2027-01-02T17:00:00.500Z"); // 00:00:00.500 VN (quiet hours!)
          }
          return crypto.subtle.digest(alg, data);
        },
      },
    };
    const stack = createRealWebStack({
      nowRef,
      localBacking,
      cryptoOverride,
      fetchImpl: async () => { fetchCalls++; return new Response("{}", { status: 200 }); },
    });
    assert.equal(await stack.logger.sendWebRuntimeLog("cross_midnight"), false);
    assert.equal(fetchCalls, 0, "must not start HTTP upload after crossing into 00:00-05:00 VN");
  }

  // (b) New 429 deadline appears in localStorage during sha256Hex await -> must abort before fetch
  {
    const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") }; // 10:00 VN
    const localBacking = new Map();
    let fetchCalls = 0;
    let digestCalls = 0;
    const cryptoOverride = {
      randomUUID: () => crypto.randomUUID(),
      subtle: {
        async digest(alg, data) {
          digestCalls++;
          if (digestCalls === 2) {
            localBacking.set(
              "supra_inventory_web_log_rate_limit_v1:user_root_1:7",
              JSON.stringify({ next_attempt_at_ms: nowRef.ms + 3_600_000, failure_streak: 1 }),
            );
          }
          return crypto.subtle.digest(alg, data);
        },
      },
    };
    const stack = createRealWebStack({
      nowRef,
      localBacking,
      cryptoOverride,
      fetchImpl: async () => { fetchCalls++; return new Response("{}", { status: 200 }); },
    });
    assert.equal(await stack.logger.sendWebRuntimeLog("new_limit_during_await"), false);
    assert.equal(fetchCalls, 0, "must not start HTTP upload when new 429 deadline appeared during awaits");
  }

  // (c) Direct quiet hours [00:00,05:00) VN never initiates upload
  {
    const nowRef = { ms: Date.parse("2027-01-02T19:30:00Z") }; // 02:30 VN
    const localBacking = new Map();
    let fetchCalls = 0;
    const stack = createRealWebStack({
      nowRef,
      localBacking,
      fetchImpl: async () => { fetchCalls++; return new Response("{}", { status: 200 }); },
    });
    assert.equal(await stack.logger.sendWebRuntimeLog("quiet_manual"), false);
    await stack.logger.maybeSendScheduledWebLog();
    assert.equal(fetchCalls, 0);
  }
});

test("Real stack: retains logs without valid ACK and drains + clears expired cooldown on valid ACK v2 after deadline", async () => {
  const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") }; // 10:00 VN
  const localBacking = new Map();
  localBacking.set("supra_inventory_web_pending_error_v1", JSON.stringify({ at: "2027-01-02T02:59:00Z", reason: "err" }));
  let step = 0;

  const stack = createRealWebStack({
    nowRef,
    localBacking,
    fetchImpl: async (_url, init) => {
      step++;
      const reqBody = JSON.parse(init.body);
      if (step === 1) {
        return new Response("<html>429</html>", {
          status: 429,
          headers: { "content-type": "text/html", "retry-after": "120" },
        });
      }
      if (step === 2) {
        // Non-durable / invalid ACK (missing durable:true) -> must keep logs
        return new Response(JSON.stringify({
          status: "ARCHIVE_SYNCED",
          receipt_version: 2,
          durable: false,
          bundle_id: reqBody.bundle_id,
          content_sha256: reqBody.content_sha256,
          receipt_id: "rcpt_bad",
          stored_at: new Date(nowRef.ms).toISOString(),
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      // Step 3: valid terminal ACK v2
      return makeArchiveAckResponse(reqBody, nowRef.ms);
    },
  });

  stack.logger.runtimeLogEvent("keep_me_until_ack", "ERROR", { tag: "important" });
  // Step 1: 429 -> returns false, preserves journal and pending error
  assert.equal(await stack.logger.sendWebRuntimeLog("try_1"), false);
  assert.equal(step, 1);
  assert.ok(localBacking.has("supra_inventory_web_pending_error_v1"));
  assert.ok(stack.logger.getWebRuntimeDiagnosticSnapshot("s1").journal.recent_events.some((e) => e.name === "keep_me_until_ack"));

  // Still before deadline -> blocked
  nowRef.ms += 60_000;
  assert.equal(await stack.logger.sendWebRuntimeLog("try_blocked"), false);
  assert.equal(step, 1);

  // After deadline -> invalid ACK -> returns false, STILL preserves journal and pending error
  nowRef.ms += 61_000;
  assert.equal(await stack.logger.sendWebRuntimeLog("try_invalid_ack"), false);
  assert.equal(step, 2);
  assert.ok(localBacking.has("supra_inventory_web_pending_error_v1"), "pending error must remain without valid ACK");
  assert.ok(stack.logger.getWebRuntimeDiagnosticSnapshot("s2").journal.recent_events.some((e) => e.name === "keep_me_until_ack"));

  // Valid ACK v2 -> returns true, clears archived journal events, pending error, and expired cooldown
  assert.equal(await stack.logger.sendWebRuntimeLog("try_valid_ack"), true);
  assert.equal(step, 3);
  assert.equal(localBacking.has("supra_inventory_web_pending_error_v1"), false);
  assert.equal(
    stack.logger.getWebRuntimeDiagnosticSnapshot("s3").journal.recent_events.some((e) => e.name === "keep_me_until_ack"),
    false,
    "archived event should be drained after valid ACK v2",
  );
  const finalRateState = readPersistedRateLimit(localBacking);
  assert.equal(finalRateState.next_attempt_at_ms, 0);
  assert.equal(finalRateState.failure_streak, 0);
});

test("Real stack: preserves UNKNOWN_MUTATION_OUTCOME, intent idempotency, 401 session handling, and non-429 errors", async () => {
  const nowRef = { ms: Date.parse("2027-01-02T03:00:00Z") };

  // (a) Intent-bearing mutation getting 429 HTML & JSON null keeps UNKNOWN_MUTATION_OUTCOME + retryAfterHeader + same request_id on retry
  {
    const requestIds = [];
    let attempt = 0;
    const stack = createRealWebStack({
      nowRef,
      localBacking: new Map(),
      fetchImpl: async (_url, init) => {
        attempt++;
        requestIds.push(JSON.parse(init.body).request_id);
        if (attempt === 1) {
          return new Response("<html>429</html>", {
            status: 429,
            headers: { "content-type": "text/html", "retry-after": "7200" },
          });
        }
        if (attempt === 2) {
          return new Response("null", {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "7200" },
          });
        }
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await assert.rejects(
      () => stack.api.resolveReporterBatch("batch_1", "HAS_STOCK"),
      (err) => err instanceof stack.api.ApiError && err.status === 429 && err.code === "UNKNOWN_MUTATION_OUTCOME" && err.retryAfterHeader === "7200",
    );
    await assert.rejects(
      () => stack.api.resolveReporterBatch("batch_1", "HAS_STOCK"),
      (err) => err instanceof stack.api.ApiError && err.status === 429 && err.code === "UNKNOWN_MUTATION_OUTCOME" && err.retryAfterHeader === "7200",
    );
    const res = await stack.api.resolveReporterBatch("batch_1", "HAS_STOCK");
    assert.deepEqual(res, { status: "ok" });
    assert.equal(requestIds[0], requestIds[1], "intent must not settle on 429 HTML");
    assert.equal(requestIds[1], requestIds[2], "intent must not settle on 429 JSON null");
  }

  // (b) 401 SESSION_REPLACED clears session and emits supra:session-changed
  {
    const localBacking = new Map();
    const stack = createRealWebStack({
      nowRef,
      localBacking,
      fetchImpl: async () => new Response(JSON.stringify({ error: "SESSION_REPLACED", message: "Replaced" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    });
    await assert.rejects(
      () => stack.api.getMyProfile(),
      (err) => err instanceof stack.api.ApiError && err.status === 401 && err.code === "SESSION_REPLACED",
    );
    assert.equal(stack.api.hasSession(), false);
    assert.ok(stack.dispatchedEvents.some((e) => e.type === "supra:session-changed"));
  }

  // (c) Non-429 500 JSON error keeps exact ApiError behavior
  {
    const stack = createRealWebStack({
      nowRef,
      localBacking: new Map(),
      fetchImpl: async () => new Response(JSON.stringify({ error: "INTERNAL_ERR", message: "Backend failed" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    });
    await assert.rejects(
      () => stack.api.getMyProfile(),
      (err) => err instanceof stack.api.ApiError && err.status === 500 && err.code === "INTERNAL_ERR" && err.message === "Backend failed",
    );
  }
});
