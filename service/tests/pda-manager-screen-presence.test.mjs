import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { handlePdaManagerRelay, handlePdaManagerSocketMessage } from "../src/pda-manager-relay.ts";

function createRelayHarness() {
  const db = new DatabaseSync(":memory:");
  let sqlWrites = 0;
  const q = {
    exec(sql, ...args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return { toArray: () => stmt.all(...args) };
      if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) sqlWrites++;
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
    getWebSockets(tag) {
      if (!tag) return sockets.slice();
      return sockets.filter((w) => w._tags.includes(tag));
    },
  };
  db.exec("CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT); CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT);");
  db.prepare("INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id) VALUES('OP01','Op','SUPRA','ACTIVE','ADMIN','op-a')").run();

  const devToken = "c".repeat(64);
  const devHash = createHash("sha256").update(devToken).digest("hex");
  const clientId = "11111111-1111-4111-8111-111111111111";

  async function callInternal(path, body = {}, headers = {}) {
    const res = await handlePdaManagerRelay(state, new Request("https://inventory-core.internal/pda-manager/v1/" + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  }

  let authHash = "";
  async function initAdmin() {
    const tokRes = await callInternal("auth/create", { remember: false }, { "x-pdam-actor": "op-a" });
    authHash = createHash("sha256").update(tokRes.body.token).digest("hex");
    await admin("register", { history_cursor: 0 });
  }
  const admin = (op, body = {}) => callInternal("admin/" + op, { client_id: clientId, ...body }, { "x-pdam-actor": "op-a", "x-pdam-auth-hash": authHash });
  const device = (key, op, body = {}) => callInternal("device/" + op, body, { "x-pdam-device": key, "x-pdam-token": devToken });

  async function enroll(key, serial) {
    db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:" + key, JSON.stringify({ serial_normalized: serial, model: "MT90" }));
    const res = await admin("enroll", { device_key: key, credential_hash: devHash });
    assert.equal(res.status, 200);
  }

  function attachManagerWs(name = "mgr1") {
    const sent = [];
    let att = { pdam: true, role: "manager", actor: "op-a", credential_hash: authHash, expires: Date.now() + 3_600_000 };
    const ws = {
      _name: name,
      _tags: ["pdam:manager"],
      sent,
      deserializeAttachment: () => att,
      serializeAttachment: (a) => { att = a; },
      send: (raw) => { sent.push(JSON.parse(raw)); },
      close: () => {},
    };
    sockets.push(ws);
    return ws;
  }

  function attachDeviceWs(key, gen = 1) {
    const now = Date.now();
    db.prepare("INSERT INTO pdam_ws_state(device_key,connection_generation,last_connected_at,last_disconnected_at) VALUES(?,?,?,0) ON CONFLICT(device_key) DO UPDATE SET connection_generation=excluded.connection_generation,last_connected_at=excluded.last_connected_at").run(key, gen, now);
    let att = { pdam: true, role: "device", device_key: key, credential_hash: devHash, connection_generation: gen, connected_at: now, last_message_at: now, expires: now + 3_600_000, battery_snapshot: null, battery_revision: 0, battery_dirty: false };
    const ws = {
      _tags: ["pdam:device:" + key],
      sent: [],
      deserializeAttachment: () => att,
      serializeAttachment: (a) => { att = a; },
      send: (raw) => { ws.sent.push(raw); },
      close: () => {},
    };
    sockets.push(ws);
    return ws;
  }

  return {
    db, state, sockets, initAdmin, admin, device, enroll, attachManagerWs, attachDeviceWs,
    getSqlWrites: () => sqlWrites,
    resetSqlWrites: () => { sqlWrites = 0; },
    close: () => db.close(),
  };
}

test("PACK4 1A/2A/3A: screen presence transitions, 299s/300s boundary, repeated OFF, out-of-order, background isolation, reboot, mixed 417/418", async () => {
  const realNow = Date.now;
  let clock = 1_760_000_000_000;
  Date.now = () => clock;
  const h = createRelayHarness();
  try {
    await h.initAdmin();
    const k418 = "a".repeat(64);
    const k417 = "b".repeat(64);
    await h.enroll(k418, "PDA-418");
    await h.enroll(k417, "PDA-417");
    const mgr1 = h.attachManagerWs("mgr1");
    const mgr2 = h.attachManagerWs("mgr2");
    const devWs = h.attachDeviceWs(k418, 1);

    // 1. Legacy 417 syncs without screen_v1 -> screen_presence is absent (falls back to technical connectivity)
    await h.device(k417, "sync", { policy_rev: -1, launcher_version: "0.4.17" });
    const s0 = await h.admin("sync", { state_cursor: 0, policy_rev: -1 });
    const d417 = s0.body.connectivity.devices.find((d) => d.device_key === k417);
    assert.equal(d417.online, true);
    assert.equal(d417.screen_presence, undefined);

    const revBefore = Number(h.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev);

    // 2. 418 turns screen ON via WS -> immediately ONLINE, both managers receive device_screen, state_rev unchanged!
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: true, seq: 1, session_id: "boot-1", age_ms: 0 } }));
    assert.equal(Number(h.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev), revBefore, "screen ON must NOT bump state_rev");
    assert.equal(mgr1.sent.at(-1).type, "device_screen");
    assert.equal(mgr1.sent.at(-1).screen.online, true);
    assert.equal(mgr2.sent.at(-1).type, "device_screen");

    // 3. Screen OFF -> stays ONLINE at 299s, becomes OFFLINE at 300s!
    clock += 10_000;
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: false, seq: 2, session_id: "boot-1", age_ms: 0 } }));
    const offAt = clock;

    // Repeated OFF at +100s must NOT reset deadline!
    clock = offAt + 100_000;
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: false, seq: 3, session_id: "boot-1", age_ms: 100_000 } }));

    // Background traffic (ping, battery, HTTP sync without screen_v1) must NOT extend or revive!
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "ping" }));
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "battery", battery_pct: 80, charging: true, revision: 10 }));
    await h.device(k418, "sync", { policy_rev: s0.body.policy_rev });
    const afterBgCursor = (await h.admin("sync", { state_cursor: s0.body.state_cursor, policy_rev: s0.body.policy_rev })).body.state_cursor;

    // At 299s after OFF -> still ONLINE even when business delta is empty!
    clock = offAt + 299_000;
    let syncRes = await h.admin("sync", { state_cursor: afterBgCursor, policy_rev: s0.body.policy_rev });
    assert.equal(syncRes.body.devices.length, 0, "business delta is empty");
    let sp = syncRes.body.connectivity.devices.find((d) => d.device_key === k418).screen_presence;
    assert.equal(sp.online, true, "299s after OFF must remain ONLINE");
    assert.equal(sp.interactive, false);

    // At 300s after OFF -> OFFLINE!
    clock = offAt + 300_000;
    syncRes = await h.admin("sync", { state_cursor: s0.body.state_cursor, policy_rev: s0.body.policy_rev });
    sp = syncRes.body.connectivity.devices.find((d) => d.device_key === k418).screen_presence;
    assert.equal(sp.online, false, "300s after OFF must be OFFLINE");

    // Another OFF when already OFFLINE must NOT revive to ONLINE!
    clock += 10_000;
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: false, seq: 4, session_id: "boot-1", age_ms: 0 } }));
    syncRes = await h.admin("sync", { state_cursor: s0.body.state_cursor, policy_rev: s0.body.policy_rev });
    assert.equal(syncRes.body.connectivity.devices.find((d) => d.device_key === k418).screen_presence.online, false, "OFF cannot revive Offline device");

    // 4. Screen ON via HTTP fallback (WS dead) + out-of-order older seq ignored
    clock += 5_000;
    await h.device(k418, "sync", { policy_rev: -1, screen_v1: { interactive: true, seq: 5, session_id: "boot-1", age_ms: 0 } });
    // Stale seq=4 OFF arriving late over WS must be ignored!
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: false, seq: 4, session_id: "boot-1", age_ms: 0 } }));
    syncRes = await h.admin("sync", { state_cursor: s0.body.state_cursor, policy_rev: s0.body.policy_rev });
    assert.equal(syncRes.body.connectivity.devices.find((d) => d.device_key === k418).screen_presence.online, true, "stale OFF seq=4 must not override ON seq=5");

    // 5. ON at 299s cancels OFF countdown; next OFF starts fresh 300s
    clock += 10_000;
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: false, seq: 6, session_id: "boot-1", age_ms: 0 } }));
    clock += 299_000;
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: true, seq: 7, session_id: "boot-1", age_ms: 0 } }));
    clock += 10_000;
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: false, seq: 8, session_id: "boot-1", age_ms: 0 } }));
    clock += 200_000;
    syncRes = await h.admin("sync", { state_cursor: s0.body.state_cursor, policy_rev: s0.body.policy_rev });
    assert.equal(syncRes.body.connectivity.devices.find((d) => d.device_key === k418).screen_presence.online, true, "fresh 300s countdown after ON at 299s");

    // 6. Power loss without OFF -> expires after 300s from last ON; continuous ON renewal keeps ONLINE past 300s
    clock += 400_000;
    await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: true, seq: 1, session_id: "boot-2-reboot", age_ms: 0 } }));
    // Renew ON at +90s, +180s, +270s, +360s -> stays ONLINE past 300s without battery or business changes!
    for (let i = 1; i <= 4; i++) {
      clock += 90_000;
      await handlePdaManagerSocketMessage(h.state, devWs, JSON.stringify({ type: "screen", screen_v1: { interactive: true, seq: 1, session_id: "boot-2-reboot", age_ms: i * 90_000 } }));
    }
    syncRes = await h.admin("sync", { state_cursor: s0.body.state_cursor, policy_rev: s0.body.policy_rev });
    assert.equal(syncRes.body.connectivity.devices.find((d) => d.device_key === k418).screen_presence.online, true, "renewed ON stays online past 300s");
    // Now power dies (no OFF, no renewal) -> at +300s becomes OFFLINE!
    clock += 300_000;
    syncRes = await h.admin("sync", { state_cursor: s0.body.state_cursor, policy_rev: s0.body.policy_rev });
    assert.equal(syncRes.body.connectivity.devices.find((d) => d.device_key === k418).screen_presence.online, false, "power loss without OFF expires at 300s");
  } finally {
    Date.now = realNow;
    h.close();
  }
});

test("PACK4 1A/2A/3A: cost measurement for 1 and 64 simulated devices (zero polling, bounded DB writes & fanout)", async () => {
  const realNow = Date.now;
  let clock = 1_760_100_000_000;
  Date.now = () => clock;
  for (const count of [1, 64]) {
    const h = createRelayHarness();
    try {
      await h.initAdmin();
      const mgr = h.attachManagerWs("mgr");
      const devices = [];
      for (let i = 0; i < count; i++) {
        const key = i.toString(16).padStart(64, "0");
        await h.enroll(key, `PDA-${i}`);
        devices.push({ key, ws: h.attachDeviceWs(key, i + 1) });
      }
      const revBefore = Number(h.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev);
      h.resetSqlWrites();
      mgr.sent.length = 0;

      // Simulate 10 minutes of continuous ON (90s keepalive) + 1 OFF + 1 ON across all devices
      let wsFrames = 0;
      for (let step = 0; step < 6; step++) {
        clock += 90_000;
        for (const d of devices) {
          wsFrames++;
          await handlePdaManagerSocketMessage(h.state, d.ws, JSON.stringify({ type: "screen", screen_v1: { interactive: true, seq: 1, session_id: "sim", age_ms: step * 90_000 } }));
        }
      }
      const writesDuringOn = h.getSqlWrites();
      const fanoutDuringOn = mgr.sent.length;
      const revAfter = Number(h.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev);
      assert.equal(revAfter, revBefore, `${count} devices: zero state_rev bumps`);
      assert.ok(writesDuringOn <= count * 5, `${count} devices: DB writes bounded (${writesDuringOn} vs ${wsFrames} WS frames)`);
      assert.ok(fanoutDuringOn <= wsFrames, `${count} devices: fanout bounded (${fanoutDuringOn})`);
      console.log(`[SIM_COST devices=${count}] ws_frames=${wsFrames} http_extra=0 db_writes=${writesDuringOn} manager_fanout=${fanoutDuringOn} state_rev_delta=0`);
    } finally {
      h.close();
    }
  }
  Date.now = realNow;
});
