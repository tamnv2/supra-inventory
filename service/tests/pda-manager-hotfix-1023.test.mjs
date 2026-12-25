import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { handlePdaManagerRelay } from "../src/pda-manager-relay.ts";

function createFixture() {
  const db = new DatabaseSync(":memory:");
  const q = {
    exec(sql, ...args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)/i.test(sql)) return { toArray: () => stmt.all(...args) };
      const info = stmt.run(...args);
      return { toArray: () => [], changes: Number(info?.changes || 0) };
    },
  };
  const state = {
    storage: {
      sql: q,
      transactionSync(fn) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const v = fn();
          db.exec("COMMIT");
          return v;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    },
  };
  db.exec(`
    CREATE TABLE users(
      employee_code TEXT,
      display_name TEXT,
      contractor_name TEXT,
      status TEXT,
      role TEXT,
      user_id TEXT,
      role_override TEXT,
      firebase_uid TEXT,
      android_session_generation INTEGER DEFAULT 0,
      android_session_device_id TEXT,
      android_session_started_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE app_config(key TEXT PRIMARY KEY, value_json TEXT);
    INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id,role_override,firebase_uid,android_session_generation,android_session_device_id,android_session_started_at)
      VALUES ('ADM01','Admin One','Test','ACTIVE','ADMIN','admin:adm01',NULL,'uid-adm01',0,NULL,NULL);
  `);

  function registerDevice(key, serial, model = "NLS-MT90", launcherVersion = "") {
    db.prepare("INSERT OR REPLACE INTO app_config(key,value_json) VALUES(?,?)").run(
      `pda_registry:${key}`,
      JSON.stringify({
        serial_normalized: serial,
        model,
        android_version: "11",
        launcher_version: launcherVersion,
      }),
    );
  }

  async function admin(op, body = {}, extraHeaders = {}) {
    const req = new Request(`https://inventory-core.internal/pda-manager/v1/admin/${op}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pdam-actor": "operator",
        ...extraHeaders,
      },
      body: JSON.stringify({ client_id: "11111111-1111-4111-8111-111111111111", ...body }),
    });
    const res = await handlePdaManagerRelay(state, req);
    assert.ok(res, `admin(${op}) returned null`);
    return { status: res.status, body: await res.json() };
  }

  return { db, state, registerDevice, admin };
}

function sha256Hex(s) {
  return createHash("sha256").update(s).digest("hex");
}

test("2A: safeDevice uses canonical pdam_asset.review_required, never letting legacy pdam_condition override false", async () => {
  const f = createFixture();
  assert.equal((await f.admin("register")).status, 200);
  const key = "1".repeat(64);
  const hash = sha256Hex("tok-1");
  f.registerDevice(key, "SN-REV-01", "NLS-MT90", "0.4.18");
  assert.equal((await f.admin("enroll", { device_key: key, credential_hash: hash })).status, 200);

  // Set legacy pdam_condition.review_required = 1 while canonical pdam_asset.review_required = 0 and exterior = SCREEN_BROKEN
  f.db.prepare(
    "INSERT OR REPLACE INTO pdam_condition(device_key,broken,damaged,condition_state,review_required,updated_at) VALUES(?,1,0,'SCREEN_BROKEN',1,1000)",
  ).run(key);
  f.db.prepare(
    "UPDATE pdam_asset SET exterior='SCREEN_BROKEN', review_required=0, asset_revision=2 WHERE device_key=?",
  ).run(key);
  f.db.prepare("UPDATE pdam_device SET state_rev=state_rev+1 WHERE device_key=?").run(key);

  const sync = await f.admin("sync", { state_cursor: 0, delete_v1: true });
  assert.equal(sync.status, 200);
  const row = sync.body.devices.find((d) => d.device_key === key);
  assert.ok(row);
  assert.equal(row.exterior, "SCREEN_BROKEN");
  assert.equal(row.review_required, false, "canonical false must not be overridden by legacy pdam_condition=1");
  assert.equal(row.canonical_review_required, false);
  assert.equal(row.legacy_review_required, true);
  assert.equal(row.review_source_mismatch, true);

  // Updating only exterior via asset/update must preserve canonical review_required=true without wiping it
  f.db.prepare("UPDATE pdam_asset SET review_required=1, asset_revision=3 WHERE device_key=?").run(key);
  const upd = await f.admin("asset/update", {
    serial: "SN-REV-01",
    request_id: "req-keep-review-1",
    expected_asset_revision: 3,
    exterior: "GOOD",
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.exterior, "GOOD");
  assert.equal(upd.body.review_required, true);
});

test("1B: sync propagates ota_target even on empty delta and canonicalKpi counts strict semver mismatches excluding manual", async () => {
  const f = createFixture();
  assert.equal((await f.admin("register")).status, 200);
  const keys = [
    ["a".repeat(64), "SN-414", "0.4.14"],
    ["b".repeat(64), "SN-417", "0.4.17"],
    ["c".repeat(64), "SN-418", "0.4.18"],
    ["d".repeat(64), "SN-419", "0.4.19"],
    ["e".repeat(64), "SN-MISS", ""],
    ["f".repeat(64), "SN-TEST", "0.4.18-field-test"],
  ];
  for (const [k, serial, ver] of keys) {
    f.registerDevice(k, serial, "NLS-MT90", ver);
    assert.equal((await f.admin("enroll", { device_key: k, credential_hash: sha256Hex(k) })).status, 200);
    if (ver) {
      f.db.prepare("UPDATE pdam_device SET launcher_version=? WHERE device_key=?").run(ver, k);
    }
  }
  // Add manual asset (must never count toward ota_outdated)
  assert.equal((await f.admin("add-asset", { serial: "MANUAL-OTA-1", model: "DT50", condition_state: "INTACT" })).status, 200);

  const target418 = JSON.stringify({
    status: "verified",
    version: "0.4.18",
    version_code: 418,
    release_tag: "v0.4.18",
    sha256: "a".repeat(64),
    fetched_at: 1700000000000,
    stale: false,
  });

  const sync1 = await f.admin("sync", { state_cursor: 0, delete_v1: true }, { "x-pdam-ota-target": target418 });
  assert.equal(sync1.status, 200);
  assert.equal(sync1.body.ota_target.status, "verified");
  assert.equal(sync1.body.ota_target.version, "0.4.18");
  // Out of 6 enrolled: only SN-418 is up to date; 5 are outdated (414, 417, 419, missing, test-suffix). Manual excluded.
  assert.equal(sync1.body.kpi_v21.ota_outdated, 5);

  // Target changes to 0.4.19 with empty device delta (state_cursor = current)
  const target419 = JSON.stringify({
    status: "verified",
    version: "0.4.19",
    version_code: 419,
    release_tag: "v0.4.19",
    sha256: "b".repeat(64),
    fetched_at: 1700000060000,
    stale: false,
  });
  const sync2 = await f.admin("sync", { state_cursor: sync1.body.state_cursor, delete_v1: true }, { "x-pdam-ota-target": target419 });
  assert.equal(sync2.status, 200);
  assert.equal(sync2.body.devices.length, 0);
  assert.equal(sync2.body.ota_target.version, "0.4.19");
  // Now only SN-419 is up to date -> 5 outdated
  assert.equal(sync2.body.kpi_v21.ota_outdated, 5);
});

test("1B: launcher-ota-target resolver handles pagination, filters junk/manager/prerelease, caches, coalesces, and falls back safely", async () => {
  const mod = await import("../src/pda-manager-ota-target.ts");
  mod.resetOfficialLauncherOtaCacheForTests();

  const ROOT = "https://github.com/tamnv2/supra-pda-launcher/releases/download/";
  const sha418 = "c".repeat(64);
  const sha417 = "d".repeat(64);
  let apiCalls = 0;
  let apkDownloaded = false;

  const mkRelease = (tag, extra = {}) => ({
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [
      { name: `SUPRA-PDA-Launcher-${tag}.apk`, size: 428256, state: "uploaded", browser_download_url: `${ROOT}${tag}/SUPRA-PDA-Launcher-${tag}.apk`, digest: `sha256:${extra.sha || sha418}` },
      { name: `SUPRA-PDA-Launcher-${tag}.apk.sha256`, size: 96, state: "uploaded", browser_download_url: `${ROOT}${tag}/SUPRA-PDA-Launcher-${tag}.apk.sha256` },
      { name: "launcher-rollout-receipt.json", size: 512, state: "uploaded", browser_download_url: `${ROOT}${tag}/launcher-rollout-receipt.json` },
    ],
    ...extra.override,
  });

  // Page 1 has 100 junk/manager/prerelease items so pagination continues to page 2 where v0.4.18 lives
  const page1 = [
    mkRelease("v0.4.19-field-test"),
    mkRelease("v0.4.20", { override: { prerelease: true } }),
    mkRelease("v0.4.21", { override: { draft: true } }),
    { tag_name: "manager-v1.0.23", draft: false, prerelease: false, assets: [] },
    mkRelease("v0.4.17", { sha: sha417 }),
    ...Array.from({ length: 95 }, (_, i) => ({ tag_name: `junk-${i}`, draft: false, prerelease: false, assets: [] })),
  ];
  const page2 = [
    mkRelease("v0.4.18", { sha: sha418 }),
  ];

  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.endsWith(".apk")) {
      apkDownloaded = true;
      return new Response("apk", { status: 200 });
    }
    if (u.includes("releases?per_page=100&page=1")) {
      apiCalls++;
      return new Response(JSON.stringify(page1), { status: 200 });
    }
    if (u.includes("releases?per_page=100&page=2")) {
      apiCalls++;
      return new Response(JSON.stringify(page2), { status: 200 });
    }
    if (u === `${ROOT}v0.4.18/launcher-rollout-receipt.json`) {
      return new Response(JSON.stringify({
        schema: "supra.launcher.owner_receipt.v1",
        approved_by: "tamnv2",
        version: "0.4.18",
        version_code: 418,
        scope: "MODEL",
        required: false,
        field_status: "FIELD_PENDING",
        sha256: sha418,
      }), { status: 200 });
    }
    if (u === `${ROOT}v0.4.18/SUPRA-PDA-Launcher-v0.4.18.apk.sha256`) {
      return new Response(`${sha418}  SUPRA-PDA-Launcher-v0.4.18.apk\n`, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  let nowMs = 1_000_000;
  // Concurrent calls coalesce to 1 fetch cycle
  const [r1, r2] = await Promise.all([
    mod.resolveOfficialLauncherOtaTarget({ fetchImpl: fakeFetch, now: () => nowMs }),
    mod.resolveOfficialLauncherOtaTarget({ fetchImpl: fakeFetch, now: () => nowMs }),
  ]);
  assert.equal(r1.status, "verified");
  assert.equal(r1.version, "0.4.18");
  assert.equal(r1.version_code, 418);
  assert.equal(r1.release_tag, "v0.4.18");
  assert.equal(r1.stale, false);
  assert.deepEqual(r1, r2);
  assert.equal(apiCalls, 2, "2 pages fetched once for both concurrent callers");
  assert.equal(apkDownloaded, false, "must never download APK bytes");

  // Cached within TTL
  const r3 = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl: fakeFetch, now: () => nowMs + 60_000 });
  assert.equal(apiCalls, 2);
  assert.equal(r3.stale, false);

  // After TTL expires, network error retains last verified with stale=true
  nowMs += 600_000;
  const r4 = await mod.resolveOfficialLauncherOtaTarget({
    fetchImpl: async () => { throw new Error("network down"); },
    now: () => nowMs,
  });
  assert.equal(r4.status, "verified");
  assert.equal(r4.version, "0.4.18");
  assert.equal(r4.stale, true);

  // Fresh cache + network error -> unverified, never fabricates version
  mod.resetOfficialLauncherOtaCacheForTests();
  const r5 = await mod.resolveOfficialLauncherOtaTarget({
    fetchImpl: async () => { throw new Error("network down"); },
    now: () => nowMs,
  });
  assert.equal(r5.status, "unverified");
  assert.equal(r5.version, null);
  assert.equal(r5.stale, true);
});
