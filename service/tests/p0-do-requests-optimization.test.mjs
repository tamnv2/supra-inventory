import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { handlePdaManagerRelay } from "../src/pda-manager-relay.ts";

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
        if (
          (specifier.startsWith("./") || specifier.startsWith("../")) &&
          context.parentURL?.startsWith("file:")
        ) {
          const base = dirname(fileURLToPath(context.parentURL));
          for (const ext of [".ts", "/index.ts"]) {
            const target = resolve(base, specifier + ext);
            if (existsSync(target)) {
              return { shortCircuit: true, url: pathToFileURL(target).href };
            }
          }
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.startsWith("file:") && url.endsWith(".ts")) {
          const source = readFileSync(fileURLToPath(url), "utf8");
          return {
            format: "module",
            source: stripTypeScriptTypes(source, { mode: "transform" }),
            shortCircuit: true,
          };
        }
        return nextLoad(url, context);
      },
    });
    workerPromise = (async () => (await import("../src/index.ts")).default)();
  }
  return workerPromise;
}

function fakeSocket(attachment = {}, tags = [], autoResponseTimestamp = null) {
  const closed = [];
  const sent = [];
  const ws = {
    attachment,
    __tags: tags,
    __autoResponseTimestamp: autoResponseTimestamp,
    closed,
    sent,
    deserializeAttachment() {
      return ws.attachment;
    },
    serializeAttachment(value) {
      ws.attachment = value;
    },
    send(raw) {
      sent.push(raw);
    },
    close(code, reason) {
      closed.push({ code, reason });
    },
  };
  return ws;
}

function jsonResp(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function createHarness() {
  const worker = await loadWorker();
  const db = new DatabaseSync(":memory:");
  const sockets = [];
  let doCalls = [];
  const state = {
    storage: {
      sql: {
        exec(sql, ...args) {
          const stmt = db.prepare(sql);
          if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
            return { toArray: () => stmt.all(...args) };
          }
          stmt.run(...args);
          return { toArray: () => [] };
        },
      },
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
    getWebSockets(tag) {
      if (!tag) return sockets.slice();
      return sockets.filter((w) => w.__tags.includes(tag));
    },
    getWebSocketAutoResponseTimestamp(ws) {
      return ws.__autoResponseTimestamp ?? null;
    },
    acceptWebSocket(ws, tags) {
      ws.__tags = tags;
      sockets.push(ws);
    },
    setWebSocketAutoResponse(pair) {
      state.autoResponse = pair;
    },
  };
  db.exec(
    "CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT); CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT);",
  );
  const users = [
    { user_id: "op-a", employee_code: "OP01", status: "ACTIVE", role: "ADMIN" },
    { user_id: "picker-1", employee_code: "PK01", status: "ACTIVE", role: "PICKER" },
    { user_id: "disabled-1", employee_code: "DS01", status: "DISABLED", role: "ADMIN" },
    { user_id: "root:tamnv2", employee_code: "tamnv2", status: "ACTIVE", role: "ROOT" },
  ];
  for (const u of users) {
    db.prepare(
      "INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id) VALUES(?,'Name','SUPRA',?,?,?)",
    ).run(u.employee_code, u.status, u.role, u.user_id);
  }

  const devKey = "a".repeat(64);
  const devToken = "c".repeat(64);
  const devHash = createHash("sha256").update(devToken).digest("hex");
  db.prepare("INSERT INTO app_config VALUES(?,?)").run(
    "pda_registry:" + devKey,
    JSON.stringify({ serial_normalized: "PDA-P03", model: "MT90" }),
  );

  const coreFetch = async (input, init = {}) => {
    const raw = typeof input === "string" ? input : input.url;
    const url = new URL(raw);
    const method = String(init.method || (typeof input === "object" && input.method) || "GET").toUpperCase();
    doCalls.push(method + " " + url.pathname);
    if (url.pathname === "/auth/user-by-id") {
      const uid = url.searchParams.get("user_id") || "";
      const row = db.prepare("SELECT * FROM users WHERE user_id=?").get(uid);
      return jsonResp({ user: row ? { ...row, base_role: row.role } : null });
    }
    if (url.pathname.startsWith("/pda-manager/v1/")) {
      const req = new Request(raw, {
        method,
        headers: new Headers(init.headers || {}),
        ...(method === "GET" ? {} : { body: init.body ?? "{}" }),
      });
      const res = await handlePdaManagerRelay(state, req);
      if (res) return res;
    }
    return jsonResp({ error: "not_found" }, 404);
  };

  const env = {
    APP_ENV: "beta",
    FIREBASE_PROJECT_ID: "test-project",
    INVENTORY_CORE: { idFromName: (n) => n, get: () => ({ fetch: coreFetch }) },
  };

  async function issueToken(actor) {
    const res = await handlePdaManagerRelay(
      state,
      new Request("https://inventory-core.internal/pda-manager/v1/auth/create", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pdam-actor": actor },
        body: JSON.stringify({ remember: false }),
      }),
    );
    return (await res.json()).token;
  }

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
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  const device = (op, body = {}) =>
    http("/api/pda/manager/v1/" + op, {
      body,
      headers: { "x-pda-device-key": devKey, "x-pda-device-token": devToken },
    });

  return {
    db,
    state,
    sockets,
    env,
    devKey,
    devToken,
    devHash,
    issueToken,
    http,
    device,
    getDoCalls: () => doCalls.slice(),
    resetDoCalls: () => {
      doCalls = [];
    },
    close: () => db.close(),
  };
}

test("P0-2: PDA Manager Admin routes use exactly 1 DO call and preserve 401/403/200 auth contracts", async () => {
  const h = await createHarness();
  try {
    const tokAdmin = await h.issueToken("op-a");
    const tokPicker = await h.issueToken("picker-1");
    const tokDisabled = await h.issueToken("disabled-1");
    const tokOwner = await h.issueToken("root:tamnv2");
    const clientId = "11111111-1111-4111-8111-111111111111";

    // Missing/malformed bearer -> 0 DO calls, 401
    h.resetDoCalls();
    const missing = await h.http("/api/agent/pda-manager/v1/sweep", { body: {} });
    assert.equal(missing.status, 401);
    assert.equal(missing.body.error, "PDA_MANAGER_AUTH_REQUIRED");
    assert.equal(h.getDoCalls().length, 0);

    // Unknown/expired token -> 1 DO call, 401
    h.resetDoCalls();
    const invalid = await h.http("/api/agent/pda-manager/v1/sweep", {
      body: {},
      headers: { authorization: "Bearer " + "d".repeat(64) },
    });
    assert.equal(invalid.status, 401);
    assert.equal(invalid.body.error, "PDA_MANAGER_SESSION_EXPIRED");
    assert.deepEqual(h.getDoCalls(), ["POST /pda-manager/v1/admin/sweep"]);

    // Wrong role (PICKER) -> 1 DO call, 403 PDA_MANAGER_OPERATOR_REQUIRED
    h.resetDoCalls();
    const picker = await h.http("/api/agent/pda-manager/v1/sweep", {
      body: {},
      headers: { authorization: "Bearer " + tokPicker },
    });
    assert.equal(picker.status, 403);
    assert.equal(picker.body.error, "PDA_MANAGER_OPERATOR_REQUIRED");
    assert.equal(h.getDoCalls().length, 1);

    // Disabled user -> 1 DO call, 403 PDA_MANAGER_OPERATOR_REQUIRED
    h.resetDoCalls();
    const disabled = await h.http("/api/agent/pda-manager/v1/sweep", {
      body: {},
      headers: { authorization: "Bearer " + tokDisabled },
    });
    assert.equal(disabled.status, 403);
    assert.equal(disabled.body.error, "PDA_MANAGER_OPERATOR_REQUIRED");
    assert.equal(h.getDoCalls().length, 1);

    // Non-owner admin on owner-only op (spoofed x-pdam-actor ignored) -> 1 DO call, 403 OWNER_REQUIRED
    h.resetDoCalls();
    const nonOwner = await h.http("/api/agent/pda-manager/v1/rotate-fleet-key", {
      body: { client_id: clientId },
      headers: { authorization: "Bearer " + tokAdmin, "x-pdam-actor": "root:tamnv2" },
    });
    assert.equal(nonOwner.status, 403);
    assert.equal(nonOwner.body.error, "OWNER_REQUIRED");
    assert.equal(h.getDoCalls().length, 1);

    const ownerClientId = "22222222-2222-4222-8222-222222222222";
    // Register separate clients for op-a and root:tamnv2 before calling sweep/rotate-fleet-key.
    for (const [actor, cid] of [["op-a", clientId], ["root:tamnv2", ownerClientId]]) {
      const reg = await handlePdaManagerRelay(
        h.state,
        new Request("https://inventory-core.internal/pda-manager/v1/admin/register", {
          method: "POST",
          headers: { "content-type": "application/json", "x-pdam-actor": actor },
          body: JSON.stringify({ client_id: cid, history_cursor: 0 }),
        }),
      );
      assert.equal(reg.status, 200);
    }

    // Valid admin sweep -> 1 DO call, 200
    h.resetDoCalls();
    const sweepRes = await h.http("/api/agent/pda-manager/v1/sweep", {
      body: { client_id: clientId },
      headers: { authorization: "Bearer " + tokAdmin },
    });
    assert.equal(sweepRes.status, 200);
    assert.deepEqual(h.getDoCalls(), ["POST /pda-manager/v1/admin/sweep"]);

    // Valid owner rotate-fleet-key -> 1 DO call, 200
    h.resetDoCalls();
    const ownerRes = await h.http("/api/agent/pda-manager/v1/rotate-fleet-key", {
      body: { client_id: ownerClientId },
      headers: { authorization: "Bearer " + tokOwner },
    });
    assert.equal(ownerRes.status, 200);
    assert.deepEqual(h.getDoCalls(), ["POST /pda-manager/v1/admin/rotate-fleet-key"]);

    // Legacy internal /auth/check remains intact
    const chk = await handlePdaManagerRelay(
      h.state,
      new Request("https://inventory-core.internal/pda-manager/v1/auth/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tokAdmin }),
      }),
    );
    assert.equal(chk.status, 200);
    assert.equal((await chk.json()).actor, "op-a");
  } finally {
    h.close();
  }
});

test("P0-2 & P0-3: WS upgrade uses 1 DO call and raises expires to 30m (1_800_000ms)", async () => {
  const realNow = Date.now;
  const oldResponse = globalThis.Response;
  const oldPair = globalThis.WebSocketPair;
  const oldRequestResponsePair = globalThis.WebSocketRequestResponsePair;
  const clock = 1_770_000_000_000;
  Date.now = () => clock;
  const h = await createHarness();
  try {
    const socketPairs = [];
    globalThis.WebSocketPair = class {
      constructor() {
        this[0] = fakeSocket();
        this[1] = fakeSocket();
        socketPairs.push(this[1]);
      }
    };
    globalThis.WebSocketRequestResponsePair = class {
      constructor(request, response) {
        this.request = request;
        this.response = response;
      }
    };
    globalThis.Response = class extends oldResponse {
      constructor(body, init) {
        if (init?.status === 101) {
          super(null, { status: 200 });
          Object.defineProperty(this, "status", { value: 101 });
          this.webSocket = init.webSocket;
        } else {
          super(body, init);
        }
      }
    };

    const tokAdmin = await h.issueToken("op-a");
    const tokPicker = await h.issueToken("picker-1");
    await handlePdaManagerRelay(
      h.state,
      new Request("https://inventory-core.internal/pda-manager/v1/admin/register", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pdam-actor": "op-a" },
        body: JSON.stringify({ client_id: "11111111-1111-4111-8111-111111111111", history_cursor: 0 }),
      }),
    );
    await handlePdaManagerRelay(
      h.state,
      new Request("https://inventory-core.internal/pda-manager/v1/admin/enroll", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pdam-actor": "op-a" },
        body: JSON.stringify({
          client_id: "11111111-1111-4111-8111-111111111111",
          device_key: h.devKey,
          credential_hash: h.devHash,
        }),
      }),
    );

    // Non-websocket -> 0 DO calls, 426
    h.resetDoCalls();
    const notWs = await h.http("/api/pda-manager/events", { method: "GET" });
    assert.equal(notWs.status, 426);
    assert.equal(h.getDoCalls().length, 0);

    // Picker WS -> 1 DO call, 403
    h.resetDoCalls();
    const pickerWs = await h.http("/api/pda-manager/events", {
      method: "GET",
      headers: { Upgrade: "websocket", authorization: "Bearer " + tokPicker },
    });
    assert.equal(pickerWs.status, 403);
    assert.equal(pickerWs.body.error, "PDA_MANAGER_OPERATOR_REQUIRED");
    assert.equal(h.getDoCalls().length, 1);

    // Admin WS -> 1 DO call, 101, expires = now + 30m
    h.resetDoCalls();
    const adminWsRes = await h.http("/api/pda-manager/events", {
      method: "GET",
      headers: { Upgrade: "websocket", authorization: "Bearer " + tokAdmin },
    });
    assert.equal(adminWsRes.status, 101);
    assert.deepEqual(h.getDoCalls(), ["GET /pda-manager/v1/admin/events"]);
    assert.equal(socketPairs.at(-1).attachment.expires, clock + 1_800_000);

    // Device WS -> 101, expires = now + 30m
    const devWsRes = await handlePdaManagerRelay(
      h.state,
      new Request("https://inventory-core.internal/pda-manager/v1/device/events", {
        method: "GET",
        headers: { Upgrade: "websocket", "x-pdam-device": h.devKey, "x-pdam-token": h.devToken },
      }),
    );
    assert.equal(devWsRes.status, 101);
    assert.equal(socketPairs.at(-1).attachment.expires, clock + 1_800_000);
  } finally {
    globalThis.Response = oldResponse;
    globalThis.WebSocketPair = oldPair;
    globalThis.WebSocketRequestResponsePair = oldRequestResponsePair;
    Date.now = realNow;
    h.close();
  }
});

test("P0-3: sweepSockets keeps old APK (auto===0) alive <300s or with recent HTTP sync, closes >300s, and keeps 120s for auto>0 and manager", async () => {
  const realNow = Date.now;
  let clock = 1_770_100_000_000;
  Date.now = () => clock;
  const h = await createHarness();
  try {
    const clientId = "11111111-1111-4111-8111-111111111111";
    const keySync = "b".repeat(64);
    h.db.prepare("INSERT INTO app_config VALUES(?,?)").run(
      "pda_registry:" + keySync,
      JSON.stringify({ serial_normalized: "PDA-SYNC", model: "MT90" }),
    );
    await handlePdaManagerRelay(
      h.state,
      new Request("https://inventory-core.internal/pda-manager/v1/admin/register", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pdam-actor": "op-a" },
        body: JSON.stringify({ client_id: clientId, history_cursor: 0 }),
      }),
    );
    for (const k of [h.devKey, keySync]) {
      await handlePdaManagerRelay(
        h.state,
        new Request("https://inventory-core.internal/pda-manager/v1/admin/enroll", {
          method: "POST",
          headers: { "content-type": "application/json", "x-pdam-actor": "op-a" },
          body: JSON.stringify({ client_id: clientId, device_key: k, credential_hash: h.devHash }),
        }),
      );
    }

    const base = clock;
    // Record an HTTP sync for keySync at base + 100s (so at sweep time base+350s it is only 250s old -> NOT closed!)
    clock = base + 100_000;
    await handlePdaManagerRelay(
      h.state,
      new Request("https://inventory-core.internal/pda-manager/v1/device/sync", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pdam-device": keySync, "x-pdam-token": h.devToken },
        body: JSON.stringify({ policy_rev: -1 }),
      }),
    );
    // Advance 50s and do another HTTP sync (throttled in lastSyncCache, DB still base+100s!)
    clock = base + 150_000;
    await handlePdaManagerRelay(
      h.state,
      new Request("https://inventory-core.internal/pda-manager/v1/device/sync", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pdam-device": keySync, "x-pdam-token": h.devToken },
        body: JSON.stringify({ policy_rev: -1 }),
      }),
    );

    // Move clock to base + 420s:
    // - DB last_sync_at for keySync is base+100s (320s ago > 300s),
    //   RAM lastSyncCache observedAt is base+150s (270s ago < 300s)!
    clock = base + 420_000;

    // (a) Old APK (auto===0) idle 150s (<300s) -> stays open
    const oldApk150 = fakeSocket(
      { pdam: true, expires: clock + 1_800_000, role: "device", device_key: h.devKey, connected_at: clock - 150_000, last_message_at: clock - 150_000 },
      ["pdam:device"],
      null,
    );
    // (b) Old APK (auto===0) idle 301s (>300s, no HTTP sync) -> CLOSED
    const oldApk301 = fakeSocket(
      { pdam: true, expires: clock + 1_800_000, role: "device", device_key: h.devKey, connected_at: clock - 301_000, last_message_at: clock - 301_000 },
      ["pdam:device"],
      null,
    );
    // (c) Old APK (auto===0) socket idle 420s, but throttled HTTP sync observed 270s ago -> stays open!
    const oldApkSynced = fakeSocket(
      { pdam: true, expires: clock + 1_800_000, role: "device", device_key: keySync, connected_at: base, last_message_at: base },
      ["pdam:device"],
      null,
    );
    // (d) New APK (auto>0) idle 121s (>120s) -> CLOSED
    const newApk121 = fakeSocket(
      { pdam: true, expires: clock + 1_800_000, role: "device", device_key: h.devKey, connected_at: clock - 121_000, last_message_at: clock - 121_000 },
      ["pdam:device"],
      new Date(clock - 121_000),
    );
    // (e) Manager socket (auto>0) idle 121s (>120s) -> CLOSED
    const mgrAuto121 = fakeSocket(
      { pdam: true, expires: clock + 1_800_000, role: "manager", connected_at: clock - 121_000, last_message_at: clock - 121_000 },
      ["pdam:manager"],
      new Date(clock - 121_000),
    );
    // (f) Manager socket (auto===0) idle 121s (>120s) -> CLOSED (unchanged admin behavior)
    const mgrNoAuto121 = fakeSocket(
      { pdam: true, expires: clock + 1_800_000, role: "manager", connected_at: clock - 121_000, last_message_at: clock - 121_000 },
      ["pdam:manager"],
      null,
    );
    h.sockets.push(oldApk150, oldApk301, oldApkSynced, newApk121, mgrAuto121, mgrNoAuto121);

    h.db.prepare("DELETE FROM pdam_ws_meta WHERE key='sweep_at'").run();
    const res = await handlePdaManagerRelay(
      h.state,
      new Request("https://inventory-core.internal/pda-manager/v1/admin/sweep", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pdam-actor": "op-a" },
        body: JSON.stringify({ client_id: clientId }),
      }),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.checked, 6);
    assert.equal(body.closed, 4);

    assert.deepEqual(oldApk150.closed, [], "auto===0 device at 150s must stay open");
    assert.deepEqual(oldApk301.closed, [{ code: 1001, reason: "zombie" }], "auto===0 device at 301s must close");
    assert.deepEqual(oldApkSynced.closed, [], "auto===0 device with recent throttled HTTP sync must stay open");
    assert.deepEqual(newApk121.closed, [{ code: 1001, reason: "zombie" }], "auto>0 device at 121s must close");
    assert.deepEqual(mgrAuto121.closed, [{ code: 1001, reason: "zombie" }], "manager auto>0 at 121s must close");
    assert.deepEqual(mgrNoAuto121.closed, [{ code: 1001, reason: "zombie" }], "manager auto===0 at 121s must close");
  } finally {
    Date.now = realNow;
    h.close();
  }
});
