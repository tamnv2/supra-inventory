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
  // Concurrent calls use data-only refresh lease (never share cross-request I/O Promises)
  // while still preventing duplicate GitHub fetches.
  const [r1, r2] = await Promise.all([
    mod.resolveOfficialLauncherOtaTarget({ fetchImpl: fakeFetch, now: () => nowMs }),
    mod.resolveOfficialLauncherOtaTarget({ fetchImpl: fakeFetch, now: () => nowMs }),
  ]);
  assert.equal(r1.status, "verified");
  assert.equal(r1.version, "0.4.18");
  assert.equal(r1.version_code, 418);
  assert.equal(r1.release_tag, "v0.4.18");
  assert.equal(r1.stale, false);
  assert.equal(r2.status, "unverified");
  assert.equal(r2.stale, true);
  assert.equal(r2.error, "OTA_META_REFRESH_IN_PROGRESS");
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

test("1B regression: never falls back to 417 when 418 fails any asset/HTTP/receipt/checksum/pagination check (cold & warm cache)", async () => {
  const mod = await import("../src/pda-manager-ota-target.ts");
  const ROOT = "https://github.com/tamnv2/supra-pda-launcher/releases/download/";
  const sha418 = "c6ad5233aa5a5065d990e6c54d07d51c38e3e92dbe9deffc712d80d71c7b7c7f";
  const sha417 = "d".repeat(64);

  const mkValidRelease = (tag, sha, extraAssets = []) => ({
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [
      { name: `SUPRA-PDA-Launcher-${tag}.apk`, size: 428256, state: "uploaded", browser_download_url: `${ROOT}${tag}/SUPRA-PDA-Launcher-${tag}.apk`, digest: `sha256:${sha}` },
      { name: `SUPRA-PDA-Launcher-${tag}.apk.sha256`, size: 102, state: "uploaded", browser_download_url: `${ROOT}${tag}/SUPRA-PDA-Launcher-${tag}.apk.sha256` },
      { name: "launcher-rollout-receipt.json", size: 585, state: "uploaded", browser_download_url: `${ROOT}${tag}/launcher-rollout-receipt.json` },
      ...extraAssets,
    ],
  });
  const receiptJson = (ver, code, sha, overrides = {}) => JSON.stringify({
    schema: "supra.launcher.owner_receipt.v1",
    approved_by: "tamnv2",
    version: ver,
    version_code: code,
    scope: "ALL",
    required: false,
    field_status: "FIELD_PENDING",
    sha256: sha,
    ...overrides,
  });

  const makeGoodFetch = () => async (url) => {
    const u = String(url);
    if (u.includes("releases?per_page=100&page=1")) {
      return new Response(JSON.stringify([
        { tag_name: "manager-v1.0.23", draft: false, prerelease: false, assets: [] },
        mkValidRelease("v0.4.18", sha418),
        mkValidRelease("v0.4.17", sha417),
      ]), { status: 200 });
    }
    if (u === `${ROOT}v0.4.18/launcher-rollout-receipt.json`) return new Response(receiptJson("0.4.18", 418, sha418), { status: 200 });
    if (u === `${ROOT}v0.4.18/SUPRA-PDA-Launcher-v0.4.18.apk.sha256`) return new Response(`${sha418}  dist/SUPRA-PDA-Launcher-v0.4.18.apk\n`, { status: 200 });
    if (u === `${ROOT}v0.4.17/launcher-rollout-receipt.json`) return new Response(receiptJson("0.4.17", 417, sha417), { status: 200 });
    if (u === `${ROOT}v0.4.17/SUPRA-PDA-Launcher-v0.4.17.apk.sha256`) return new Response(`${sha417}  dist/SUPRA-PDA-Launcher-v0.4.17.apk\n`, { status: 200 });
    return new Response("not found", { status: 404 });
  };

  const failureScenarios = [
    {
      name: "418 missing receipt asset",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("releases?per_page=100&page=1")) {
          const bad418 = mkValidRelease("v0.4.18", sha418);
          bad418.assets = bad418.assets.filter((a) => a.name !== "launcher-rollout-receipt.json");
          return new Response(JSON.stringify([bad418, mkValidRelease("v0.4.17", sha417)]), { status: 200 });
        }
        return makeGoodFetch()(url);
      },
    },
    {
      name: "418 duplicate apk asset",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("releases?per_page=100&page=1")) {
          const dup = { name: "SUPRA-PDA-Launcher-v0.4.18.apk", size: 428256, state: "uploaded", browser_download_url: `${ROOT}v0.4.18/SUPRA-PDA-Launcher-v0.4.18.apk`, digest: `sha256:${sha418}` };
          return new Response(JSON.stringify([mkValidRelease("v0.4.18", sha418, [dup]), mkValidRelease("v0.4.17", sha417)]), { status: 200 });
        }
        return makeGoodFetch()(url);
      },
    },
    {
      name: "418 receipt HTTP 403",
      fetchImpl: async (url) => {
        if (String(url).includes("v0.4.18/launcher-rollout-receipt.json")) return new Response("rate limit", { status: 403 });
        return makeGoodFetch()(url);
      },
    },
    {
      name: "418 receipt HTTP 429",
      fetchImpl: async (url) => {
        if (String(url).includes("v0.4.18/launcher-rollout-receipt.json")) return new Response("too many", { status: 429 });
        return makeGoodFetch()(url);
      },
    },
    {
      name: "418 receipt HTTP 502",
      fetchImpl: async (url) => {
        if (String(url).includes("v0.4.18/launcher-rollout-receipt.json")) return new Response("bad gateway", { status: 502 });
        return makeGoodFetch()(url);
      },
    },
    {
      name: "418 receipt invalid JSON",
      fetchImpl: async (url) => {
        if (String(url).includes("v0.4.18/launcher-rollout-receipt.json")) return new Response("{broken", { status: 200 });
        return makeGoodFetch()(url);
      },
    },
    {
      name: "418 receipt wrong approver",
      fetchImpl: async (url) => {
        if (String(url).includes("v0.4.18/launcher-rollout-receipt.json")) return new Response(receiptJson("0.4.18", 418, sha418, { approved_by: "other" }), { status: 200 });
        return makeGoodFetch()(url);
      },
    },
    {
      name: "418 digest mismatch",
      fetchImpl: async (url) => {
        if (String(url).includes("v0.4.18/launcher-rollout-receipt.json")) return new Response(receiptJson("0.4.18", 418, "e".repeat(64)), { status: 200 });
        return makeGoodFetch()(url);
      },
    },
    {
      name: "418 checksum mismatch",
      fetchImpl: async (url) => {
        if (String(url).includes("v0.4.18/SUPRA-PDA-Launcher-v0.4.18.apk.sha256")) return new Response(`${"f".repeat(64)}  dist/SUPRA-PDA-Launcher-v0.4.18.apk\n`, { status: 200 });
        return makeGoodFetch()(url);
      },
    },
    {
      name: "418 checksum unexpected path",
      fetchImpl: async (url) => {
        if (String(url).includes("v0.4.18/SUPRA-PDA-Launcher-v0.4.18.apk.sha256")) return new Response(`${sha418}  other/SUPRA-PDA-Launcher-v0.4.18.apk\n`, { status: 200 });
        return makeGoodFetch()(url);
      },
    },
    {
      name: "pagination truncated at maxPages",
      fetchImpl: async (url) => {
        if (String(url).includes("releases?per_page=100&page=1")) {
          const fullPage = [
            mkValidRelease("v0.4.17", sha417),
            ...Array.from({ length: 99 }, (_, i) => ({ tag_name: `junk-${i}`, draft: false, prerelease: false, assets: [] })),
          ];
          return new Response(JSON.stringify(fullPage), { status: 200 });
        }
        return makeGoodFetch()(url);
      },
      maxPages: 1,
    },
  ];

  for (const sc of failureScenarios) {
    // Cold start (no cache) -> must be unverified, NEVER 0.4.17
    mod.resetOfficialLauncherOtaCacheForTests();
    const cold = await mod.resolveOfficialLauncherOtaTarget({
      fetchImpl: sc.fetchImpl,
      now: () => 2_000_000,
      maxPages: sc.maxPages ?? 10,
    });
    assert.equal(cold.status, "unverified", `[cold] ${sc.name}: must stay unverified, got ${cold.version}`);
    assert.equal(cold.version, null, `[cold] ${sc.name}: version must be null`);
    assert.equal(cold.stale, true, `[cold] ${sc.name}: must be stale`);

    // Warm cache with 0.4.18 -> after TTL expires, must keep 0.4.18 stale=true with original fetched_at, NEVER 0.4.17
    mod.resetOfficialLauncherOtaCacheForTests();
    let t = 3_000_000;
    const warm0 = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl: makeGoodFetch(), now: () => t });
    assert.equal(warm0.status, "verified");
    assert.equal(warm0.version, "0.4.18");
    assert.equal(warm0.stale, false);
    assert.equal(warm0.fetched_at, 3_000_000);

    t += 600_000;
    const warmFail = await mod.resolveOfficialLauncherOtaTarget({
      fetchImpl: sc.fetchImpl,
      now: () => t,
      maxPages: sc.maxPages ?? 10,
    });
    assert.equal(warmFail.status, "verified", `[warm] ${sc.name}: must retain last verified`);
    assert.equal(warmFail.version, "0.4.18", `[warm] ${sc.name}: must NOT fall back to 0.4.17`);
    assert.equal(warmFail.stale, true, `[warm] ${sc.name}: must be marked stale`);
    assert.equal(warmFail.fetched_at, 3_000_000, `[warm] ${sc.name}: must preserve original verified fetched_at`);
  }
});

test("1B regression: bounded backoff prevents GitHub hammering, preserves stale across syncs, and recovers cleanly", async () => {
  const mod = await import("../src/pda-manager-ota-target.ts");
  mod.resetOfficialLauncherOtaCacheForTests();
  const ROOT = "https://github.com/tamnv2/supra-pda-launcher/releases/download/";
  const sha418 = "c6ad5233aa5a5065d990e6c54d07d51c38e3e92dbe9deffc712d80d71c7b7c7f";
  let listCalls = 0;
  let failNow = false;

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("releases?per_page=100&page=1")) {
      listCalls++;
      if (failNow) return new Response("down", { status: 503 });
      return new Response(JSON.stringify([{
        tag_name: "v0.4.18",
        draft: false,
        prerelease: false,
        assets: [
          { name: "SUPRA-PDA-Launcher-v0.4.18.apk", size: 428256, state: "uploaded", browser_download_url: `${ROOT}v0.4.18/SUPRA-PDA-Launcher-v0.4.18.apk`, digest: `sha256:${sha418}` },
          { name: "SUPRA-PDA-Launcher-v0.4.18.apk.sha256", size: 102, state: "uploaded", browser_download_url: `${ROOT}v0.4.18/SUPRA-PDA-Launcher-v0.4.18.apk.sha256` },
          { name: "launcher-rollout-receipt.json", size: 585, state: "uploaded", browser_download_url: `${ROOT}v0.4.18/launcher-rollout-receipt.json` },
        ],
      }]), { status: 200 });
    }
    if (u.endsWith("launcher-rollout-receipt.json")) {
      return new Response(JSON.stringify({
        schema: "supra.launcher.owner_receipt.v1",
        approved_by: "tamnv2",
        version: "0.4.18",
        version_code: 418,
        field_status: "FIELD_PENDING",
        sha256: sha418,
      }), { status: 200 });
    }
    if (u.endsWith(".sha256")) {
      return new Response(`${sha418}  dist/SUPRA-PDA-Launcher-v0.4.18.apk\n`, { status: 200 });
    }
    return new Response("404", { status: 404 });
  };

  let nowMs = 10_000_000;
  const r0 = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl, now: () => nowMs, ttlMs: 300_000 });
  assert.equal(r0.status, "verified");
  assert.equal(r0.stale, false);
  assert.equal(listCalls, 1);

  // Expire TTL and fail
  nowMs += 301_000;
  failNow = true;
  const r1 = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl, now: () => nowMs, ttlMs: 300_000 });
  assert.equal(r1.status, "verified");
  assert.equal(r1.version, "0.4.18");
  assert.equal(r1.stale, true);
  assert.equal(r1.fetched_at, 10_000_000);
  assert.equal(listCalls, 2);

  // Immediate subsequent syncs within backoff window must NOT hammer GitHub AND must remain stale=true
  nowMs += 1_000;
  const r2 = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl, now: () => nowMs, ttlMs: 300_000 });
  const r3 = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl, now: () => nowMs + 2_000, ttlMs: 300_000 });
  assert.equal(listCalls, 2, "must not re-fetch during backoff window");
  assert.equal(r2.stale, true, "must never turn stale into fresh on backoff cache hit");
  assert.equal(r3.stale, true);
  assert.equal(r2.fetched_at, 10_000_000);

  // After backoff expires and network recovers -> fresh verified again
  nowMs += 60_000;
  failNow = false;
  const r4 = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl, now: () => nowMs, ttlMs: 300_000 });
  assert.equal(listCalls, 3);
  assert.equal(r4.status, "verified");
  assert.equal(r4.version, "0.4.18");
  assert.equal(r4.stale, false);
  assert.equal(r4.fetched_at, nowMs);
});

test("1B regression: blocks version downgrade (418->417) and same-version hash conflict", async () => {
  const mod = await import("../src/pda-manager-ota-target.ts");
  mod.resetOfficialLauncherOtaCacheForTests();
  const ROOT = "https://github.com/tamnv2/supra-pda-launcher/releases/download/";
  const sha418 = "c6ad5233aa5a5065d990e6c54d07d51c38e3e92dbe9deffc712d80d71c7b7c7f";
  const sha418Alt = "9".repeat(64);
  const sha417 = "d".repeat(64);

  const mkFetch = (tag, ver, code, sha) => async (url) => {
    const u = String(url);
    if (u.includes("releases?per_page=100&page=1")) {
      return new Response(JSON.stringify([{
        tag_name: tag,
        draft: false,
        prerelease: false,
        assets: [
          { name: `SUPRA-PDA-Launcher-${tag}.apk`, size: 428256, state: "uploaded", browser_download_url: `${ROOT}${tag}/SUPRA-PDA-Launcher-${tag}.apk`, digest: `sha256:${sha}` },
          { name: `SUPRA-PDA-Launcher-${tag}.apk.sha256`, size: 102, state: "uploaded", browser_download_url: `${ROOT}${tag}/SUPRA-PDA-Launcher-${tag}.apk.sha256` },
          { name: "launcher-rollout-receipt.json", size: 585, state: "uploaded", browser_download_url: `${ROOT}${tag}/launcher-rollout-receipt.json` },
        ],
      }]), { status: 200 });
    }
    if (u.endsWith("launcher-rollout-receipt.json")) {
      return new Response(JSON.stringify({
        schema: "supra.launcher.owner_receipt.v1",
        approved_by: "tamnv2",
        version: ver,
        version_code: code,
        field_status: "FIELD_PENDING",
        sha256: sha,
      }), { status: 200 });
    }
    if (u.endsWith(".sha256")) {
      return new Response(`${sha}  dist/SUPRA-PDA-Launcher-${tag}.apk\n`, { status: 200 });
    }
    return new Response("404", { status: 404 });
  };

  let nowMs = 20_000_000;
  const r0 = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl: mkFetch("v0.4.18", "0.4.18", 418, sha418), now: () => nowMs });
  assert.equal(r0.version, "0.4.18");
  assert.equal(r0.stale, false);

  // List drops to 0.4.17 -> must block downgrade and retain 0.4.18 stale=true
  nowMs += 400_000;
  const rDown = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl: mkFetch("v0.4.17", "0.4.17", 417, sha417), now: () => nowMs, forceRefresh: true });
  assert.equal(rDown.status, "verified");
  assert.equal(rDown.version, "0.4.18");
  assert.equal(rDown.sha256, sha418);
  assert.equal(rDown.stale, true);
  assert.match(String(rDown.error || ""), /REGRESSION/i);

  // Same version 0.4.18 with different sha256 -> must block overwrite
  nowMs += 400_000;
  const rHash = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl: mkFetch("v0.4.18", "0.4.18", 418, sha418Alt), now: () => nowMs, forceRefresh: true });
  assert.equal(rHash.status, "verified");
  assert.equal(rHash.version, "0.4.18");
  assert.equal(rHash.sha256, sha418);
  assert.equal(rHash.stale, true);
  assert.match(String(rHash.error || ""), /HASH_CONFLICT/i);
});

test("1B regression: timeout does not hang sync and late valid response populates cache cleanly", async () => {
  const mod = await import("../src/pda-manager-ota-target.ts");
  mod.resetOfficialLauncherOtaCacheForTests();
  const ROOT = "https://github.com/tamnv2/supra-pda-launcher/releases/download/";
  const sha418 = "c6ad5233aa5a5065d990e6c54d07d51c38e3e92dbe9deffc712d80d71c7b7c7f";
  let releaseResolve;
  const slowGate = new Promise((res) => { releaseResolve = res; });

  const slowFetch = async (url) => {
    const u = String(url);
    if (u.includes("releases?per_page=100&page=1")) {
      await slowGate;
      return new Response(JSON.stringify([{
        tag_name: "v0.4.18",
        draft: false,
        prerelease: false,
        assets: [
          { name: "SUPRA-PDA-Launcher-v0.4.18.apk", size: 428256, state: "uploaded", browser_download_url: `${ROOT}v0.4.18/SUPRA-PDA-Launcher-v0.4.18.apk`, digest: `sha256:${sha418}` },
          { name: "SUPRA-PDA-Launcher-v0.4.18.apk.sha256", size: 102, state: "uploaded", browser_download_url: `${ROOT}v0.4.18/SUPRA-PDA-Launcher-v0.4.18.apk.sha256` },
          { name: "launcher-rollout-receipt.json", size: 585, state: "uploaded", browser_download_url: `${ROOT}v0.4.18/launcher-rollout-receipt.json` },
        ],
      }]), { status: 200 });
    }
    if (u.endsWith("launcher-rollout-receipt.json")) {
      return new Response(JSON.stringify({
        schema: "supra.launcher.owner_receipt.v1",
        approved_by: "tamnv2",
        version: "0.4.18",
        version_code: 418,
        field_status: "FIELD_PENDING",
        sha256: sha418,
      }), { status: 200 });
    }
    if (u.endsWith(".sha256")) {
      return new Response(`${sha418}  dist/SUPRA-PDA-Launcher-v0.4.18.apk\n`, { status: 200 });
    }
    return new Response("404", { status: 404 });
  };

  let nowMs = 30_000_000;
  const timedOut = await mod.resolveOfficialLauncherOtaTargetWithTimeout(25, { fetchImpl: slowFetch, now: () => nowMs });
  assert.equal(timedOut.status, "unverified");
  assert.equal(timedOut.stale, true);
  assert.equal(timedOut.error, "OTA_META_REFRESH_TIMEOUT");

  // Unblock upstream and advance past backoff window -> next sync recovers cleanly
  releaseResolve();
  nowMs += 60_000;

  const afterRecovery = await mod.resolveOfficialLauncherOtaTargetWithTimeout(200, { fetchImpl: slowFetch, now: () => nowMs });
  assert.equal(afterRecovery.status, "verified");
  assert.equal(afterRecovery.version, "0.4.18");
  assert.equal(afterRecovery.stale, false);
});

test("1B regression: DO persists last verified ota_target across Worker cold start without bumping state_rev, blocks downgrade, and scores 63-PDA fixture (62 outdated)", async () => {
  const f = createFixture();
  assert.equal((await f.admin("register")).status, 200);

  // Enroll 63 PDAs: exactly 1 on 0.4.18, 62 outdated (mix of 0.4.17, 0.4.14, 0.4.19, empty, test suffix)
  const expectedOutdatedIds = new Set();
  for (let i = 0; i < 63; i++) {
    const k = i.toString(16).padStart(64, "0");
    const serial = `SN-FLEET-${String(i + 1).padStart(2, "0")}`;
    const ver = i === 0 ? "0.4.18" : i % 5 === 0 ? "0.4.14" : i % 5 === 1 ? "0.4.17" : i % 5 === 2 ? "0.4.19" : i % 5 === 3 ? "" : "0.4.18-beta";
    f.registerDevice(k, serial, "NLS-MT90", ver);
    assert.equal((await f.admin("enroll", { device_key: k, credential_hash: sha256Hex(k) })).status, 200);
    if (ver) f.db.prepare("UPDATE pdam_device SET launcher_version=? WHERE device_key=?").run(ver, k);
    if (i !== 0) expectedOutdatedIds.add(k);
  }
  // Add manual asset (excluded)
  assert.equal((await f.admin("add-asset", { serial: "MANUAL-64", model: "DT50", condition_state: "INTACT" })).status, 200);

  const sha418 = "c6ad5233aa5a5065d990e6c54d07d51c38e3e92dbe9deffc712d80d71c7b7c7f";
  const target418 = JSON.stringify({
    status: "verified",
    version: "0.4.18",
    version_code: 418,
    release_tag: "v0.4.18",
    sha256: sha418,
    fetched_at: 1700000000000,
    stale: false,
  });

  const revBefore = Number(f.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev);
  const sync1 = await f.admin("sync", { state_cursor: 0, delete_v1: true }, { "x-pdam-ota-target": target418 });
  const revAfter1 = Number(f.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev);
  assert.equal(revAfter1, revBefore, "sync ota_target persistence must NEVER bump state_rev");
  assert.equal(sync1.body.ota_target.status, "verified");
  assert.equal(sync1.body.ota_target.version, "0.4.18");
  assert.equal(sync1.body.ota_target.stale, false);
  assert.equal(sync1.body.kpi_v21.ota_outdated, 62);
  const actualOutdatedIds = new Set(sync1.body.devices.filter((d) => d.ota_outdated === true).map((d) => d.device_key));
  assert.deepEqual(actualOutdatedIds, expectedOutdatedIds);

  // Simulate Worker cold start sending unverified -> DO serves persisted 0.4.18 with stale=true and original fetched_at
  const unverified = JSON.stringify({
    status: "unverified",
    version: null,
    version_code: null,
    release_tag: null,
    sha256: null,
    fetched_at: 1700000500000,
    stale: true,
    error: "HTTP_503",
  });
  const syncCold = await f.admin("sync", { state_cursor: sync1.body.state_cursor, delete_v1: true }, { "x-pdam-ota-target": unverified });
  assert.equal(syncCold.body.ota_target.status, "verified");
  assert.equal(syncCold.body.ota_target.version, "0.4.18");
  assert.equal(syncCold.body.ota_target.stale, true);
  assert.equal(syncCold.body.ota_target.fetched_at, 1700000000000);
  assert.equal(syncCold.body.kpi_v21.ota_outdated, 62);
  assert.equal(Number(f.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get().state_rev), revBefore);

  // Simulate Worker isolate sending downgraded 0.4.17 -> DO blocks downgrade, keeps 0.4.18 stale=true
  const downgrade417 = JSON.stringify({
    status: "verified",
    version: "0.4.17",
    version_code: 417,
    release_tag: "v0.4.17",
    sha256: "d".repeat(64),
    fetched_at: 1700000600000,
    stale: false,
  });
  const syncDown = await f.admin("sync", { state_cursor: sync1.body.state_cursor, delete_v1: true }, { "x-pdam-ota-target": downgrade417 });
  assert.equal(syncDown.body.ota_target.status, "verified");
  assert.equal(syncDown.body.ota_target.version, "0.4.18");
  assert.equal(syncDown.body.ota_target.stale, true);
  assert.match(String(syncDown.body.ota_target.error || ""), /REGRESSION/i);
  assert.equal(syncDown.body.kpi_v21.ota_outdated, 62);
});

test("P0 regression: Cloudflare workerd per-request I/O isolation — timeout never wedges isolate and concurrent sync never shares I/O promises", async () => {
  const mod = await import("../src/pda-manager-ota-target.ts");
  mod.resetOfficialLauncherOtaCacheForTests();
  const ROOT = "https://github.com/tamnv2/supra-pda-launcher/releases/download/";
  const sha419 = "a".repeat(64);

  // Simulate Cloudflare Workers (workerd) strict per-request I/O context:
  // A Promise created during request N throws if awaited from request M != N,
  // and if request N exits without aborting its fetch, the fetch never settles.
  let activeRequestId = 0;
  let abortedCount = 0;
  let upstreamHealthy = false;
  let releaseCalls = 0;

  function makeWorkerdGuardedFetch(reqId) {
    return (url, init = {}) => {
      const u = String(url);
      if (u.includes("releases?per_page=100&page=1")) releaseCalls++;
      const signal = init?.signal;
      if (signal) {
        signal.addEventListener("abort", () => { abortedCount++; }, { once: true });
      }
      const rawPromise = (async () => {
        if (!upstreamHealthy) {
          // Hang until aborted (simulates hung GitHub fetch cancelled by workerd on timeout)
          return await new Promise((_, reject) => {
            if (signal?.aborted) {
              reject(new Error("ABORTED"));
              return;
            }
            signal?.addEventListener("abort", () => reject(new Error("ABORTED")), { once: true });
          });
        }
        if (u.includes("releases?per_page=100&page=1")) {
          return new Response(JSON.stringify([{
            tag_name: "v0.4.19",
            draft: false,
            prerelease: false,
            assets: [
              { name: "SUPRA-PDA-Launcher-v0.4.19.apk", size: 428256, state: "uploaded", browser_download_url: `${ROOT}v0.4.19/SUPRA-PDA-Launcher-v0.4.19.apk`, digest: `sha256:${sha419}` },
              { name: "SUPRA-PDA-Launcher-v0.4.19.apk.sha256", size: 102, state: "uploaded", browser_download_url: `${ROOT}v0.4.19/SUPRA-PDA-Launcher-v0.4.19.apk.sha256` },
              { name: "launcher-rollout-receipt.json", size: 585, state: "uploaded", browser_download_url: `${ROOT}v0.4.19/launcher-rollout-receipt.json` },
            ],
          }]), { status: 200 });
        }
        if (u.endsWith("launcher-rollout-receipt.json")) {
          return new Response(JSON.stringify({
            schema: "supra.launcher.owner_receipt.v1",
            approved_by: "tamnv2",
            version: "0.4.19",
            version_code: 419,
            field_status: "FIELD_PENDING",
            sha256: sha419,
          }), { status: 200 });
        }
        if (u.endsWith(".sha256")) {
          return new Response(`${sha419}  dist/SUPRA-PDA-Launcher-v0.4.19.apk\n`, { status: 200 });
        }
        return new Response("404", { status: 404 });
      })();

      // Wrap in a workerd-style request-bound thenable
      return {
        then(onFulfilled, onRejected) {
          if (activeRequestId !== reqId) {
            throw new Error("Cannot perform I/O on behalf of a different request.");
          }
          return rawPromise.then(onFulfilled, onRejected);
        },
        catch(onRejected) {
          if (activeRequestId !== reqId) {
            throw new Error("Cannot perform I/O on behalf of a different request.");
          }
          return rawPromise.catch(onRejected);
        },
      };
    };
  }

  let nowMs = 50_000_000;

  // Request 1 times out on hung upstream fetch
  activeRequestId = 1;
  const r1 = await mod.resolveOfficialLauncherOtaTargetWithTimeout(25, {
    fetchImpl: makeWorkerdGuardedFetch(1),
    now: () => nowMs,
  });
  assert.equal(r1.status, "unverified");
  assert.equal(r1.stale, true);
  assert.equal(r1.error, "OTA_META_REFRESH_TIMEOUT");
  assert.equal(abortedCount, 1, "timeout must abort in-request fetch so no dangling I/O survives");

  // Request 2 arrives shortly after from a DIFFERENT request context — MUST NOT throw or wedge!
  nowMs += 1_000;
  activeRequestId = 2;
  const r2 = await mod.resolveOfficialLauncherOtaTargetWithTimeout(25, {
    fetchImpl: makeWorkerdGuardedFetch(2),
    now: () => nowMs,
  });
  assert.equal(r2.status, "unverified");
  assert.equal(r2.stale, true);
  assert.equal(releaseCalls, 1, "backoff must prevent immediate GitHub hammering after timeout");

  // After backoff expires and upstream recovers, Request 3 succeeds cleanly
  nowMs += 60_000;
  upstreamHealthy = true;
  activeRequestId = 3;
  const r3 = await mod.resolveOfficialLauncherOtaTargetWithTimeout(500, {
    fetchImpl: makeWorkerdGuardedFetch(3),
    now: () => nowMs,
  });
  assert.equal(r3.status, "verified");
  assert.equal(r3.version, "0.4.19");
  assert.equal(r3.stale, false);

  // Non-ASCII error messages must be sanitized to printable ASCII so Headers.set never throws
  nowMs += 600_000;
  activeRequestId = 4;
  const r4 = await mod.resolveOfficialLauncherOtaTargetWithTimeout(500, {
    fetchImpl: async () => { throw new Error("Lỗi kết nối — không phản hồi\r\n"); },
    now: () => nowMs,
  });
  assert.equal(r4.status, "verified");
  assert.equal(r4.version, "0.4.19");
  assert.equal(r4.stale, true);
  const serialized = JSON.stringify(r4);
  assert.ok(serialized.length <= 1024);
  assert.match(serialized, /^[\x20-\x7e]+$/, "header value must be strictly printable ASCII");
  const h = new Headers();
  assert.doesNotThrow(() => h.set("x-pdam-ota-target", serialized));

  // Concurrent cross-request overlap: Request 5 starts slow refresh; Request 6 arrives while
  // Request 5 is still in-flight and MUST NOT await Request 5's I/O promise or start duplicate fetch.
  mod.resetOfficialLauncherOtaCacheForTests();
  let req5GateResolve;
  const req5Gate = new Promise((res) => { req5GateResolve = res; });
  let concurrentCalls = 0;
  const req5Fetch = (url) => {
    const u = String(url);
    if (u.includes("releases?per_page=100&page=1")) concurrentCalls++;
    const p = (async () => {
      if (u.includes("releases?per_page=100&page=1")) await req5Gate;
      return makeWorkerdGuardedFetch(5)(url);
    })();
    return {
      then(onF, onR) {
        if (activeRequestId !== 5) throw new Error("Cannot perform I/O on behalf of a different request.");
        return p.then(onF, onR);
      },
      catch(onR) {
        if (activeRequestId !== 5) throw new Error("Cannot perform I/O on behalf of a different request.");
        return p.catch(onR);
      },
    };
  };
  upstreamHealthy = true;
  nowMs += 600_000;
  activeRequestId = 5;
  const p5 = mod.resolveOfficialLauncherOtaTargetWithTimeout(1000, { fetchImpl: req5Fetch, now: () => nowMs });
  // Let Request 5 attach its own I/O promise before Request 6 arrives
  await Promise.resolve();
  // Switch to Request 6 while Request 5 is mid-flight
  activeRequestId = 6;
  const r6 = await mod.resolveOfficialLauncherOtaTargetWithTimeout(1000, { fetchImpl: makeWorkerdGuardedFetch(6), now: () => nowMs });
  assert.equal(r6.status, "unverified");
  assert.equal(r6.stale, true);
  assert.equal(r6.error, "OTA_META_REFRESH_IN_PROGRESS");
  assert.equal(concurrentCalls, 1, "concurrent request must not trigger duplicate GitHub fetch");
  // Complete Request 5
  activeRequestId = 5;
  req5GateResolve();
  const r5 = await p5;
  assert.equal(r5.status, "verified");
  assert.equal(r5.version, "0.4.19");
  assert.equal(r5.stale, false);
});

test("D173-E564: launcher receipt FIELD_PENDING_OWNER is served, unknown statuses are not", async () => {
  const mod = await import("../src/pda-manager-ota-target.ts");
  const ROOT = "https://github.com/tamnv2/supra-pda-launcher/releases/download/";
  const sha = "e".repeat(64);
  const tag = "v0.4.24";
  const release = () => ({
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [
      { name: `SUPRA-PDA-Launcher-${tag}.apk`, size: 428256, state: "uploaded", browser_download_url: `${ROOT}${tag}/SUPRA-PDA-Launcher-${tag}.apk`, digest: `sha256:${sha}` },
      { name: `SUPRA-PDA-Launcher-${tag}.apk.sha256`, size: 102, state: "uploaded", browser_download_url: `${ROOT}${tag}/SUPRA-PDA-Launcher-${tag}.apk.sha256` },
      { name: "launcher-rollout-receipt.json", size: 585, state: "uploaded", browser_download_url: `${ROOT}${tag}/launcher-rollout-receipt.json` },
    ],
  });
  const fetchFor = (fieldStatus, required) => async (url) => {
    const u = String(url);
    if (u.includes("releases?per_page=100&page=1")) return new Response(JSON.stringify([release()]), { status: 200 });
    if (u === `${ROOT}${tag}/launcher-rollout-receipt.json`) {
      return new Response(JSON.stringify({
        schema: "supra.launcher.owner_receipt.v1",
        approved_by: "tamnv2",
        version: "0.4.24",
        version_code: 424,
        scope: "ALL",
        required,
        field_status: fieldStatus,
        sha256: sha,
      }), { status: 200 });
    }
    if (u === `${ROOT}${tag}/SUPRA-PDA-Launcher-${tag}.apk.sha256`) return new Response(`${sha}  SUPRA-PDA-Launcher-${tag}.apk\n`, { status: 200 });
    return new Response("not found", { status: 404 });
  };

  mod.resetOfficialLauncherOtaCacheForTests();
  const accepted = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl: fetchFor("FIELD_PENDING_OWNER", true), now: () => 2_000_000 });
  assert.equal(accepted.status, "verified", "post-release Owner acceptance must be served");
  assert.equal(accepted.version, "0.4.24");
  assert.equal(accepted.version_code, 424);
  assert.equal(accepted.release_tag, tag);

  for (const bad of ["FIELD PASS", "field_pending_owner", "FIELD_TEST", "", "FIELD_PENDING_OWNERS"]) {
    mod.resetOfficialLauncherOtaCacheForTests();
    const rejected = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl: fetchFor(bad, true), now: () => 2_000_001 });
    assert.equal(rejected.status, "unverified", `status ${JSON.stringify(bad)} must be rejected`);
    assert.equal(rejected.version, null);
  }

  // Legacy OPTIONAL FIELD_PENDING keeps working unchanged.
  mod.resetOfficialLauncherOtaCacheForTests();
  const legacy = await mod.resolveOfficialLauncherOtaTarget({ fetchImpl: fetchFor("FIELD_PENDING", false), now: () => 2_000_002 });
  assert.equal(legacy.status, "verified");
  assert.equal(legacy.version, "0.4.24");
});

