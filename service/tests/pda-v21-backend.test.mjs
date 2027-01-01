import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { handlePdaManagerRelay } from "../src/pda-manager-relay.ts";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const CONTRACT_DIR = resolve(__dirname, "../../contracts/pda-v21");

function createFixture(options = {}) {
  const db = new DatabaseSync(":memory:");
  const q = {
    exec(sql, ...args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)/i.test(sql) || /\bRETURNING\b/i.test(sql)) return { toArray: () => stmt.all(...args) };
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
      VALUES
        ('NV001','Synthetic A','Test','ACTIVE','PICKER','picker:nv001',NULL,'uid-nv001',1,'pda-dev-a','2026-01-01T00:00:00.000Z'),
        ('NV002','Synthetic B','Test','ACTIVE','PICKER','picker:nv002',NULL,'uid-nv002',1,'pda-dev-b','2026-01-01T00:00:00.000Z'),
        ('ADM01','Admin One','Test','ACTIVE','ADMIN','admin:adm01',NULL,'uid-adm01',0,NULL,NULL);
  `);
  const key = "a".repeat(64);
  const keyB = "b".repeat(64);
  const keyC = "d".repeat(64);
  const token = "c".repeat(64);
  const tokenB = "e".repeat(64);
  const tokenC = "f".repeat(64);
  const hash = createHash("sha256").update(token).digest("hex");
  const hashB = createHash("sha256").update(tokenB).digest("hex");
  const hashC = createHash("sha256").update(tokenC).digest("hex");
  if (!options.skipDefaultRegistry) {
    db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:" + key, JSON.stringify({ serial_normalized: "SYNTHETIC-A", model: "NLS-MT90", launcher_version: options.launcherVersionA ?? "0.4.14" }));
    db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:" + keyB, JSON.stringify({ serial_normalized: "SYNTHETIC-B", model: "NLS-MT90", launcher_version: options.launcherVersionB ?? "0.4.13" }));
    db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:" + keyC, JSON.stringify({ serial_normalized: "SYNTHETIC-C", model: "DT50", launcher_version: options.launcherVersionC ?? "0.4.14" }));
  }
  const call = async (kind, op, body, headers = {}) => {
    const r = await handlePdaManagerRelay(
      state,
      new Request(`https://core/pda-manager/v1/${kind}/${op}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: r.status, headers: r.headers, body: await r.json() };
  };
  const admin = (op, body = {}, actor = "operator") =>
    call("admin", op, { client_id: "11111111-1111-4111-8111-111111111111", ...body }, { "x-pdam-actor": actor });
  const device = (op, body = {}, devKey = key, devToken = token) =>
    call("device", op, body, { "x-pdam-device": devKey, "x-pdam-token": devToken });
  return { db, state, admin, device, call, key, keyB, keyC, token, tokenB, tokenC, hash, hashB, hashC };
}

// ---- RFC 4226 & OTP algorithm helpers for contract vector verification ----
function rfc4226Truncate(mac, digits = 6) {
  const offset = mac[mac.length - 1] & 0x0f;
  const binCode =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  return String(binCode % 10 ** digits).padStart(digits, "0");
}
function uint64Be(step) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(step));
  return buf;
}
function first8BytesMod(mac, digits) {
  const val = mac.readBigUInt64BE(0) % BigInt(10 ** digits);
  return val.toString().padStart(digits, "0");
}

// ---- Minimal JSON Schema 2020-12 structural validator for contract fixtures ----
function validateNode(value, schema, defs, path = "$") {
  if (!schema || typeof schema !== "object") return;
  if (schema.$ref) {
    const refName = schema.$ref.split("/").pop();
    const target = defs[refName];
    assert.ok(target, `Missing $ref definition ${schema.$ref} at ${path}`);
    return validateNode(value, target, defs, path);
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" && Number.isInteger(value) ? "integer" : typeof value;
    const okType = types.includes(actual) || (types.includes("number") && actual === "integer");
    assert.ok(okType, `${path}: expected type ${types.join("|")}, got ${actual}`);
  }
  if (schema.const !== undefined) assert.deepEqual(value, schema.const, `${path}: const mismatch`);
  if (schema.enum) assert.ok(schema.enum.includes(value), `${path}: ${value} not in enum ${JSON.stringify(schema.enum)}`);
  if (typeof value === "string" && schema.pattern) assert.match(value, new RegExp(schema.pattern), `${path}: pattern mismatch`);
  if (typeof value === "number") {
    if (schema.minimum !== undefined) assert.ok(value >= schema.minimum, `${path}: ${value} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined) assert.ok(value <= schema.maximum, `${path}: ${value} > maximum ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.maxItems !== undefined) assert.ok(value.length <= schema.maxItems, `${path}: array length > ${schema.maxItems}`);
    if (schema.items) value.forEach((item, i) => validateNode(item, schema.items, defs, `${path}[${i}]`));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        assert.ok(Object.prototype.hasOwnProperty.call(value, req), `${path}: missing required key "${req}"`);
      }
    }
    if (schema.properties) {
      for (const [k, propSchema] of Object.entries(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(value, k)) validateNode(value[k], propSchema, defs, `${path}.${k}`);
      }
    }
  }
}

// ============================================================================
// CONTRACT FIXTURES & OTP VECTORS (100% match against contracts/pda-v21/)
// ============================================================================

function matchManifestTextFixture(rawBuf, entry) {
  const lfText = rawBuf.toString("utf8").replace(/\r\n/g, "\n");
  const candidates = [
    rawBuf,
    Buffer.from(lfText, "utf8"),
    Buffer.from(lfText.replace(/\n/g, "\r\n"), "utf8"),
  ];
  return candidates.some(
    (buf) =>
      buf.byteLength === entry.size_bytes &&
      createHash("sha256").update(buf).digest("hex") === entry.sha256,
  );
}

test("Contract manifest SHA-256 and all fixtures in contracts/pda-v21/ validate 100%", () => {
  const manifest = JSON.parse(readFileSync(join(CONTRACT_DIR, "contract-manifest.json"), "utf8"));
  const common = JSON.parse(readFileSync(join(CONTRACT_DIR, "schemas/common.json"), "utf8"));
  const defs = common.$defs || {};

  for (const [relPath, entry] of Object.entries(manifest.files)) {
    const rawBuf = readFileSync(join(CONTRACT_DIR, relPath));
    assert.ok(
      matchManifestTextFixture(rawBuf, entry),
      `SHA-256/size mismatch for ${relPath} across raw/LF/CRLF representations`,
    );
  }

  // Deterministic EOL-equivalence and altered-content / cross-candidate rejection check
  const sampleLf = Buffer.from("{\"k\":1}\n{\"v\":2}\n", "utf8");
  const sampleCrlf = Buffer.from("{\"k\":1}\r\n{\"v\":2}\r\n", "utf8");
  const lfEntry = { sha256: createHash("sha256").update(sampleLf).digest("hex"), size_bytes: sampleLf.byteLength };
  const crlfEntry = { sha256: createHash("sha256").update(sampleCrlf).digest("hex"), size_bytes: sampleCrlf.byteLength };
  assert.equal(matchManifestTextFixture(sampleLf, crlfEntry), true, "LF checkout must match CRLF manifest entry");
  assert.equal(matchManifestTextFixture(sampleCrlf, lfEntry), true, "CRLF checkout must match LF manifest entry");
  assert.equal(
    matchManifestTextFixture(sampleLf, { sha256: crlfEntry.sha256, size_bytes: lfEntry.size_bytes }),
    false,
    "SHA-256 and size must match the SAME candidate",
  );
  const altered = Buffer.from("{\"k\":1}\n{\"v\":3}\n", "utf8");
  assert.equal(matchManifestTextFixture(altered, lfEntry), false, "Altered content must be rejected against LF entry");
  assert.equal(matchManifestTextFixture(altered, crlfEntry), false, "Altered content must be rejected against CRLF entry");

  const fixtureFiles = readdirSync(join(CONTRACT_DIR, "fixtures")).filter(f => f.endsWith(".json"));
  assert.ok(fixtureFiles.length >= 20, "Expected complete fixture set");
  for (const file of fixtureFiles) {
    const data = JSON.parse(readFileSync(join(CONTRACT_DIR, "fixtures", file), "utf8"));
    if (file === "device-keys.json") {
      assert.ok(Array.isArray(data.devices) || typeof data === "object");
      continue;
    }
    const [endpoint, variant] = file.replace(/\.json$/, "").split(".");
    const schema = JSON.parse(readFileSync(join(CONTRACT_DIR, "schemas", `${endpoint}.json`), "utf8"));
    if (variant === "request") {
      validateNode(data, schema.request, defs, `${file}`);
    } else if (variant === "success" || variant === "apply_success" || variant === "replay" || variant === "buffered") {
      validateNode(data, schema.response, defs, `${file}`);
    } else {
      assert.equal(data.ok, false, `${file}: error fixture must have ok=false`);
      assert.equal(typeof data.error_code, "string", `${file}: error_code must be string`);
      assert.equal(typeof data.http_status, "number", `${file}: http_status must be number`);
    }
  }
});

test("OTP vectors match 100% across all 5 arrays including leading-zero padding", () => {
  const vectors = JSON.parse(readFileSync(join(CONTRACT_DIR, "otp-vectors.json"), "utf8"));
  const requiredArrays = ["totp", "offline_exit", "legacy_admin_recovery", "v21_device_totp", "v21_recovery_4to6"];
  for (const name of requiredArrays) {
    assert.ok(Array.isArray(vectors[name]) && vectors[name].length > 0, `Missing vector array ${name}`);
  }

  let leadingZeroChecked = 0;

  // 1. totp (legacy HMAC-SHA256 + authenticator HMAC-SHA1)
  for (const v of vectors.totp) {
    const key = Buffer.from(v.secret_hex, "hex");
    assert.equal(Math.floor(v.trusted_time_ms / (v.period_seconds * 1000)), v.step);
    const counter = uint64Be(v.step);
    const legacy = rfc4226Truncate(createHmac("sha256", key).update(counter).digest(), v.digits);
    const authSeed = createHmac("sha256", key).update("SUPRA-PDA-AUTHENTICATOR-FLEET-V1", "ascii").digest();
    const auth = rfc4226Truncate(createHmac("sha1", authSeed).update(counter).digest(), v.digits);
    assert.equal(legacy, v.expected_legacy, `${v.id} legacy mismatch`);
    assert.equal(auth, v.expected_authenticator, `${v.id} authenticator mismatch`);
    if (legacy.startsWith("0") || auth.startsWith("0")) leadingZeroChecked++;
  }

  // 2. offline_exit (8-digit HMAC-SHA256 — strict match on all 3 contract vectors + canonical Java/Rust 00370867)
  for (const v of vectors.offline_exit) {
    const key = Buffer.from(v.secret_hex, "hex");
    assert.equal(key.byteLength, 32, `${v.id} key length`);
    assert.match(v.device_key, /^[a-f0-9]{64}$/, `${v.id} device_key`);
    assert.match(v.challenge, /^\d{16}$/, `${v.id} challenge`);
    const msg = `SUPRA-PDA-UNLOCK-V1\n${v.device_key}\n${v.challenge}\n${v.employee_code}`;
    const code = first8BytesMod(createHmac("sha256", key).update(msg, "utf8").digest(), v.digits);
    assert.equal(code, v.expected_code, `${v.id} mismatch`);
    assert.equal(code.length, 8);
  }
  const canonicalExitKey = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
  const canonicalExitMsg = `SUPRA-PDA-UNLOCK-V1\n${"a".repeat(64)}\n0123456789012345\nNV001`;
  const canonicalExitCode = first8BytesMod(createHmac("sha256", canonicalExitKey).update(canonicalExitMsg, "utf8").digest(), 8);
  assert.equal(canonicalExitCode, "00370867", "OfflineUnlockCode Java/Rust canonical vector mismatch (leading-zero %08d)");
  leadingZeroChecked++;

  // 3. legacy_admin_recovery (6-digit HMAC-SHA256)
  for (const v of vectors.legacy_admin_recovery) {
    const key = Buffer.from(v.fleet_key_hex, "hex");
    const msg = `SUPRA-PDA-ADMIN-RECOVERY-V2\n${v.device_key}\n${v.challenge_4_digits}`;
    const code = first8BytesMod(createHmac("sha256", key).update(msg, "utf8").digest(), v.digits);
    assert.equal(code, v.expected_code, `${v.id} mismatch`);
    assert.equal(code.length, 6);
    if (code.startsWith("0")) leadingZeroChecked++;
  }

  // 4. v21_device_totp (6-digit per-device HMAC-SHA256 RFC4226)
  for (const v of vectors.v21_device_totp) {
    const key = Buffer.from(v.device_otp_key_hex, "hex");
    assert.equal(key.byteLength, 32);
    assert.equal(Math.floor(v.trusted_time_ms / (v.period_seconds * 1000)), v.step);
    const prefix = Buffer.from(`SUPRA-PDA-OTP-V21-TOTP\n${v.device_key}\n${v.otp_key_version}\n`, "utf8");
    const mac = createHmac("sha256", key).update(Buffer.concat([prefix, uint64Be(v.step)])).digest();
    const code = rfc4226Truncate(mac, v.digits);
    assert.equal(code, v.expected_code, `${v.id} mismatch`);
    assert.equal(code.length, 6);
    if (code.startsWith("0")) leadingZeroChecked++;
  }

  // 5. v21_recovery_4to6 (6-digit per-device HMAC-SHA256 RFC4226, CLOCK_UNTRUSTED)
  for (const v of vectors.v21_recovery_4to6) {
    const key = Buffer.from(v.device_otp_key_hex, "hex");
    assert.equal(key.byteLength, 32);
    const msg = `SUPRA-PDA-OTP-V21-REC4\n${v.device_key}\n${v.serial}\n${v.otp_key_version}\n${v.challenge_4_digits}`;
    const code = rfc4226Truncate(createHmac("sha256", key).update(msg, "utf8").digest(), v.digits);
    assert.equal(code, v.expected_code, `${v.id} mismatch`);
    assert.equal(code.length, 6);
    if (code.startsWith("0")) leadingZeroChecked++;
  }

  // 6. v22_recovery_4to6_purpose (6-digit purpose-bound EXIT_SESSION vs ADMIN)
  assert.ok(Array.isArray(vectors.v22_recovery_4to6_purpose) && vectors.v22_recovery_4to6_purpose.length >= 4);
  for (const v of vectors.v22_recovery_4to6_purpose) {
    const key = Buffer.from(v.device_otp_key_hex, "hex");
    assert.equal(key.byteLength, 32);
    assert.ok(["EXIT_SESSION", "ADMIN"].includes(v.purpose));
    const msg = `SUPRA-PDA-OTP-V22-REC4P\n${v.purpose}\n${v.device_key}\n${v.serial}\n${v.otp_key_version}\n${v.challenge_4_digits}`;
    const code = rfc4226Truncate(createHmac("sha256", key).update(msg, "utf8").digest(), v.digits);
    assert.equal(code, v.expected_code, `${v.id} mismatch`);
    assert.equal(code.length, 6);
  }
  assert.notEqual(vectors.v22_recovery_4to6_purpose[0].expected_code, vectors.v22_recovery_4to6_purpose[1].expected_code, "EXIT_SESSION and ADMIN codes must differ for same challenge");

  assert.ok(leadingZeroChecked >= 5, `Expected leading-zero padding vectors verified, got ${leadingZeroChecked}`);
});

// ============================================================================
// GROUP 1 — M2: Additive backfill, dual projection, CAS conflict, KPI hard equalities
// ============================================================================

test("M2: additive backfill preserves legacy precedence and starts at asset_revision=1", async () => {
  const f = createFixture();
  try {
    // Seed legacy tables BEFORE relay init runs
    f.db.exec(`
      CREATE TABLE pdam_device(device_key TEXT PRIMARY KEY, credential_hash TEXT NOT NULL, serial TEXT NOT NULL, model TEXT NOT NULL, state_rev INTEGER NOT NULL, loan_rev INTEGER NOT NULL DEFAULT 0, session TEXT NOT NULL DEFAULT '', employee TEXT NOT NULL DEFAULT '', full_name TEXT NOT NULL DEFAULT '', contractor TEXT NOT NULL DEFAULT '', borrowed_at INTEGER NOT NULL DEFAULT 0, return_pending INTEGER NOT NULL DEFAULT 0, last_returned_session TEXT NOT NULL DEFAULT '', conflict_session TEXT NOT NULL DEFAULT '', conflict_employee TEXT NOT NULL DEFAULT '', conflict_reason TEXT NOT NULL DEFAULT '', conflict_discard INTEGER NOT NULL DEFAULT 0, last_discarded_session TEXT NOT NULL DEFAULT '', app_hash TEXT NOT NULL DEFAULT '', apps_json TEXT NOT NULL DEFAULT '[]', policy_sent_rev INTEGER NOT NULL DEFAULT -1, policy_received_rev INTEGER NOT NULL DEFAULT -1, policy_applied_rev INTEGER NOT NULL DEFAULT -1);
      CREATE TABLE pdam_condition(device_key TEXT PRIMARY KEY, broken INTEGER NOT NULL DEFAULT 0, damaged INTEGER NOT NULL DEFAULT 0, condition_state TEXT NOT NULL DEFAULT 'INTACT', review_required INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT NOT NULL DEFAULT '');
      CREATE TABLE pdam_manual_asset(serial TEXT PRIMARY KEY, model TEXT NOT NULL DEFAULT '', condition_state TEXT NOT NULL DEFAULT 'INTACT', broken INTEGER NOT NULL DEFAULT 0, damaged INTEGER NOT NULL DEFAULT 0, review_required INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', device_key TEXT NOT NULL DEFAULT '', merged_at INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
    `);
    f.db.prepare("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev,loan_rev,session,employee,full_name,contractor,borrowed_at) VALUES(?,?,?,?,1,1,'sess-1','NV001','Synthetic A','Test',1000)").run(f.key, f.hash, "SYNTHETIC-A", "NLS-MT90");
    f.db.prepare("INSERT INTO pdam_condition VALUES(?,1,0,'SCREEN_BROKEN',0,1000,'op')").run(f.key);
    f.db.prepare("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev,loan_rev) VALUES(?,?,?,?,2,0)").run(f.keyB, f.hashB, "SYNTHETIC-B", "NLS-MT90");
    f.db.prepare("INSERT INTO pdam_condition VALUES(?,0,1,'DAMAGED',1,1000,'op')").run(f.keyB);
    f.db.prepare("INSERT INTO pdam_manual_asset(serial,model,condition_state,broken,damaged,merged_at,created_at,updated_at) VALUES('MANUAL-01','DT50','DAMAGED',0,1,0,1000,1000)").run();

    assert.equal((await f.admin("register")).status, 200);
    const rows = f.db.prepare("SELECT * FROM pdam_asset ORDER BY serial").all();
    const bySerial = Object.fromEntries(rows.map(r => [r.serial, r]));
    // Active loan + SCREEN_BROKEN => LENT_OUT + SCREEN_BROKEN, rev=1
    assert.equal(bySerial["SYNTHETIC-A"].asset_state, "LENT_OUT");
    assert.equal(bySerial["SYNTHETIC-A"].exterior, "SCREEN_BROKEN");
    assert.equal(bySerial["SYNTHETIC-A"].asset_revision, 1);
    // Idle DAMAGED => DAMAGED_AT_DC + GOOD, rev=1
    assert.equal(bySerial["SYNTHETIC-B"].asset_state, "DAMAGED_AT_DC");
    assert.equal(bySerial["SYNTHETIC-B"].exterior, "GOOD");
    assert.equal(bySerial["SYNTHETIC-B"].asset_revision, 1);
    // Manual asset => DAMAGED_AT_DC, empty device_key, rev=1
    assert.equal(bySerial["MANUAL-01"].asset_state, "DAMAGED_AT_DC");
    assert.equal(bySerial["MANUAL-01"].device_key, "");
    assert.equal(bySerial["MANUAL-01"].asset_revision, 1);

    // Manual asset must NOT be counted in launcher_locked or ota_outdated
    const sync = await f.admin("sync", { state_cursor: 0 });
    const kpi = sync.body.kpi_v21;
    assert.equal(kpi.total, 3);
    assert.equal(kpi.total, kpi.available + kpi.in_use + kpi.damaged_at_dc + kpi.sent_for_repair);
    assert.ok(kpi.idle <= kpi.available);
    // Only 2 enrolled devices are non-AVAILABLE (SYNTHETIC-A LENT_OUT, SYNTHETIC-B DAMAGED_AT_DC); MANUAL-01 excluded
    assert.equal(kpi.launcher_locked, 2);
    assert.equal(kpi.ota_outdated, 0);
  } finally {
    f.db.close();
  }
});

test("M2: dual projection (legacy condition-review + V2.1 asset/update), CAS conflict, and 5 KPI hard equalities", async () => {
  const f = createFixture();
  try {
    assert.equal((await f.admin("register")).status, 200);
    assert.equal((await f.admin("enroll", { device_key: f.key, credential_hash: f.hash })).status, 200);
    assert.equal((await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB })).status, 200);
    assert.equal((await f.admin("add-asset", { serial: "MANUAL-02", model: "DT50", condition_state: "DAMAGED" })).status, 200);

    // V2.1 canonical asset/update increments asset_revision
    const u1 = await f.admin("asset/update", { serial: "SYNTHETIC-A", request_id: "m2-req-1", expected_asset_revision: 1, physical_state: "SCREEN_BROKEN" });
    assert.equal(u1.status, 200);
    assert.equal(u1.body.asset_revision, 2);
    assert.equal(u1.body.exterior, "SCREEN_BROKEN");

    // CAS conflict on stale expected_asset_revision
    const conflict = await f.admin("asset/update", { serial: "SYNTHETIC-A", request_id: "m2-req-2", expected_asset_revision: 1, physical_state: "INTACT" });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error_code, "CAS_CONFLICT");

    // Legacy condition-review also updates canonical projection & increments asset_revision
    const legacy = await f.admin("condition-review", { device_key: f.key, condition_state: "DAMAGED", reason: "drop test" });
    assert.equal(legacy.status, 200);
    const assetRow = f.db.prepare("SELECT * FROM pdam_asset WHERE serial='SYNTHETIC-A'").get();
    assert.equal(assetRow.asset_state, "DAMAGED_AT_DC");
    assert.equal(assetRow.asset_revision, 3);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_asset_audit").get().n, 2);

    // Verify manual asset materialized and verify 5 hard KPI equalities
    const sync = await f.admin("sync", { state_cursor: 0 });
    const kpi = sync.body.kpi_v21;
    // 1. Exact partition sum
    assert.equal(kpi.total, kpi.available + kpi.in_use + kpi.damaged_at_dc + kpi.sent_for_repair);
    // 2. Non-negative buckets
    assert.ok(kpi.available >= 0 && kpi.in_use >= 0 && kpi.damaged_at_dc >= 0 && kpi.sent_for_repair >= 0);
    // 3. idle <= available
    assert.ok(kpi.idle >= 0 && kpi.idle <= kpi.available);
    // 4. launcher_locked <= total - available (only enrolled non-available devices)
    assert.ok(kpi.launcher_locked >= 0 && kpi.launcher_locked <= kpi.total - kpi.available);
    // 5. ota_outdated >= 0 and never includes manual assets
    assert.equal(kpi.ota_outdated, 0);
    assert.equal(kpi.launcher_locked, 1);
  } finally {
    f.db.close();
  }
});

// ============================================================================
// GROUP 2 — L1/L4: command-ack, REASSIGN_REVOKE_LOCK, notice terminal/remaining_ms, <0.4.14 compat
// ============================================================================

test("L1/L4: command-ack fields, REASSIGN_REVOKE_LOCK, terminal notice dismissed, remaining_ms > 0, 0.4.13 compat", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB });

    // Notice: remaining_ms > 0, displayed -> dismissed is terminal, dismissed before displayed rejected
    const noticeId = "11111111-aaaa-4bbb-8ccc-222222222222";
    assert.equal((await f.admin("notice-send", { message_id: noticeId, text: "Shift check", ttl_minutes: 5, device_keys: [f.keyB] })).status, 200);
    const snap0413 = await f.device("sync", { notice_v1: true, client_version: "0.4.13" }, f.keyB, f.tokenB);
    assert.equal(snap0413.status, 200);
    assert.equal(Array.isArray(snap0413.body.notices), true);
    assert.equal(snap0413.body.notices.length, 1);
    assert.ok(snap0413.body.notices[0].remaining_ms > 0);
    assert.equal(snap0413.body.notices[0].dismissed, false);

    // Dismiss before display rejected
    const earlyDismiss = await f.device("notice-ack", { message_id: noticeId, stage: "dismissed" }, f.keyB, f.tokenB);
    assert.equal(earlyDismiss.status, 409);
    // Display then dismiss -> terminal
    assert.equal((await f.device("notice-ack", { message_id: noticeId, stage: "displayed" }, f.keyB, f.tokenB)).status, 200);
    assert.equal((await f.device("notice-ack", { message_id: noticeId, stage: "dismissed" }, f.keyB, f.tokenB)).status, 200);
    const afterDismiss = await f.device("sync", { notice_v1: true, client_version: "0.4.13" }, f.keyB, f.tokenB);
    assert.equal(afterDismiss.body.notices.length, 0);

    // L1: command-ack condition_matched, execute_allowed, duplicate
    const loan = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.key, f.token);
    assert.equal(loan.status, 200);
    const sent = await f.admin("command-send", {
      device_key: f.key,
      command_type: "RECALL_LOAN",
      expected_loan_session_id: loan.body.session,
      expected_revision: loan.body.loan_rev,
      reason: "recall test",
      idempotency_key: "cmd-l1-001",
    });
    assert.equal(sent.status, 200);
    const cmd = (await f.device("commands", {}, f.key, f.token)).body.commands[0];

    // First ACK matching condition
    const ack1 = await f.device("command-ack", {
      command_id: cmd.command_id,
      stage: "ACK",
      observed_loan_session_id: loan.body.session,
      observed_revision: loan.body.loan_rev,
    }, f.key, f.token);
    assert.equal(ack1.status, 200);
    assert.equal(ack1.body.condition_matched, true);
    assert.equal(ack1.body.execute_allowed, true);
    assert.equal(ack1.body.duplicate, false);

    // Duplicate ACK
    const ackDup = await f.device("command-ack", {
      command_id: cmd.command_id,
      stage: "ACK",
      observed_loan_session_id: loan.body.session,
      observed_revision: loan.body.loan_rev,
    }, f.key, f.token);
    assert.equal(ackDup.status, 200);
    assert.equal(ackDup.body.duplicate, true);

    // Direct command-send of REASSIGN_REVOKE_LOCK is forbidden
    const directRevoke = await f.admin("command-send", {
      device_key: f.key,
      command_type: "REASSIGN_REVOKE_LOCK",
      reason: "direct forbidden",
      idempotency_key: "cmd-l1-002",
    });
    assert.equal(directRevoke.status, 400);

    // Reassign from PDA A -> PDA B emits REASSIGN_REVOKE_LOCK on PDA A
    const reassigned = await f.admin("reassign", {
      from_device_key: f.key,
      to_device_key: f.keyB,
      employee_code: "NV001",
      expected_from_revision: loan.body.loan_rev,
      expected_to_revision: 0,
      reason: "swap broken battery",
      idempotency_key: "reassign-l1-001",
    });
    assert.equal(reassigned.status, 200);
    const cmdsA = (await f.device("commands", {}, f.key, f.token)).body.commands;
    assert.ok(cmdsA.some(c => c.command_type === "REASSIGN_REVOKE_LOCK"));
  } finally {
    f.db.close();
  }
});

// ============================================================================
// GROUP 3 — L8: Hard Session Binding, leading-zero MNV, AMBIGUOUS_IDENTITY,
//             NO_VERIFIED_BINDING, PDA B safety (SKIPPED_NEWER_SESSION),
//             idempotency key, FENCE_PENDING -> COMPLETED, kill-switch
// ============================================================================

test("L8: hard Session Binding, PDA B safety, NO_VERIFIED_BINDING, AMBIGUOUS_IDENTITY, leading-zero MNV, idempotency key & kill-switch", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB });

    // 1. Verified Session Binding + exact 4-tuple CAS -> COMPLETED & bumps generation
    const loan1 = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(loan1.status, 200);
    const bind1 = await f.device("session-bind", {
      loan_session_id: loan1.body.session,
      android_session_device_id: "pda-dev-a",
      android_session_generation: 1,
    });
    assert.equal(bind1.status, 200);
    assert.equal(bind1.body.bound, true);
    assert.equal(bind1.body.user_id, "picker:nv001");
    assert.equal(bind1.body.firebase_uid, "uid-nv001");

    await f.admin("return", { device_key: f.key, session: loan1.body.session, expected_revision: loan1.body.loan_rev });
    await f.device("return-ack", { session: loan1.body.session, expected_revision: loan1.body.loan_rev });
    const row1 = f.db.prepare("SELECT status, idempotency_key FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(loan1.body.session);
    assert.equal(row1.status, "PENDING");
    assert.match(row1.idempotency_key, /^pdam-exit:v1:[a-f0-9]{64}$/);

    const dispatched = await f.admin("picker-revoke-outbox", { limit: 10 });
    assert.equal(dispatched.status, 200);
    assert.equal(dispatched.body.results[0].status, "COMPLETED");
    assert.equal(dispatched.body.results[0].idempotency_key, row1.idempotency_key);
    const uAfter = f.db.prepare("SELECT android_session_generation, android_session_device_id FROM users WHERE user_id='picker:nv001'").get();
    assert.equal(uAfter.android_session_generation, 2);
    assert.equal(uAfter.android_session_device_id, null);

    // 2. No verified binding -> NO_VERIFIED_BINDING (Launcher still exits normally; no kick by MNV)
    f.db.prepare("UPDATE users SET android_session_generation=2, android_session_device_id='pda-dev-a' WHERE user_id='picker:nv001'").run();
    const loan2 = await f.device("borrow", { employee_code: "NV001", expected_revision: loan1.body.loan_rev + 1 });
    assert.equal(loan2.status, 200);
    assert.equal((await f.admin("return", { device_key: f.key, session: loan2.body.session, expected_revision: loan2.body.loan_rev })).status, 200);
    assert.equal((await f.device("return-ack", { session: loan2.body.session, expected_revision: loan2.body.loan_rev })).status, 200);
    assert.equal(f.db.prepare("SELECT status FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(loan2.body.session).status, "NO_VERIFIED_BINDING");
    // Session untouched because binding was not verified
    assert.equal(f.db.prepare("SELECT android_session_device_id FROM users WHERE user_id='picker:nv001'").get().android_session_device_id, "pda-dev-a");

    // 3. Protect PDA B even if offline PDA clock is wrong: binding was (gen=3, pda-dev-a),
    //    then user logs into PDA B (gen=4, pda-dev-b) BEFORE late EXIT dispatch -> SKIPPED_NEWER_SESSION
    f.db.prepare("UPDATE users SET android_session_generation=3, android_session_device_id='pda-dev-a', android_session_started_at='2026-01-01T00:00:00.000Z' WHERE user_id='picker:nv001'").run();
    const loan3 = await f.device("borrow", { employee_code: "NV001", expected_revision: loan2.body.loan_rev + 1 });
    assert.equal(loan3.status, 200);
    assert.equal((await f.device("session-bind", { loan_session_id: loan3.body.session, android_session_device_id: "pda-dev-a", android_session_generation: 3 })).status, 200);
    await f.admin("force-return", {
      device_key: f.key,
      expected_revision: f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev,
      reason: "force return test",
      idempotency_key: "force-ret-l8-001",
    });
    // User logs into PDA B with an older/skewed timestamp — binding check must STILL protect PDA B!
    f.db.prepare("UPDATE users SET android_session_generation=4, android_session_device_id='pda-dev-b', android_session_started_at='2025-01-01T00:00:00.000Z' WHERE user_id='picker:nv001'").run();
    const dispB = await f.admin("picker-revoke-outbox", { limit: 10 });
    assert.equal(dispB.body.results[0].status, "SKIPPED_NEWER_SESSION");
    assert.equal(f.db.prepare("SELECT android_session_device_id, android_session_generation FROM users WHERE user_id='picker:nv001'").get().android_session_device_id, "pda-dev-b");
    assert.equal(f.db.prepare("SELECT android_session_generation FROM users WHERE user_id='picker:nv001'").get().android_session_generation, 4);

    // 4. NO_ACTIVE_SESSION when Android session already cleared before dispatch
    f.db.prepare("UPDATE users SET android_session_generation=5, android_session_device_id='pda-dev-b' WHERE user_id='picker:nv002'").run();
    const loan4 = await f.device("borrow", { employee_code: "NV002", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(loan4.status, 200);
    assert.equal((await f.device("session-bind", { loan_session_id: loan4.body.session, android_session_device_id: "pda-dev-b", android_session_generation: 5 }, f.keyB, f.tokenB)).status, 200);
    assert.equal((await f.admin("return", { device_key: f.keyB, session: loan4.body.session, expected_revision: loan4.body.loan_rev })).status, 200);
    assert.equal((await f.device("return-ack", { session: loan4.body.session, expected_revision: loan4.body.loan_rev }, f.keyB, f.tokenB)).status, 200);
    f.db.prepare("UPDATE users SET android_session_device_id=NULL WHERE user_id='picker:nv002'").run();
    const dispNoActive = await f.admin("picker-revoke-outbox", { limit: 10 });
    assert.equal(dispNoActive.body.results[0].status, "NO_ACTIVE_SESSION");

    // 5. Leading-zero MNV preserved as string ('00123') + FENCE_PENDING -> COMPLETED
    f.db.prepare("INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id,role_override,firebase_uid,android_session_generation,android_session_device_id,android_session_started_at) VALUES('00123','Leading Zero','Test','ACTIVE','PICKER','picker:00123',NULL,'uid-00123',7,'pda-dev-00123','2026-01-01T00:00:00.000Z')").run();
    const loanZero = await f.device("borrow", { employee_code: "00123", expected_revision: loan3.body.loan_rev + 1 });
    assert.equal(loanZero.status, 200);
    assert.equal(loanZero.body.employee_code, "00123");
    assert.equal((await f.device("session-bind", { loan_session_id: loanZero.body.session, android_session_device_id: "pda-dev-00123", android_session_generation: 7 })).status, 200);
    await f.admin("return", { device_key: f.key, session: loanZero.body.session, expected_revision: loanZero.body.loan_rev });
    await f.device("return-ack", { session: loanZero.body.session, expected_revision: loanZero.body.loan_rev });
    const dispFence = await f.admin("picker-revoke-outbox", { limit: 10, fence_deferred: true });
    assert.equal(dispFence.body.results[0].status, "FENCE_PENDING");
    const acked = await f.admin("picker-revoke-outbox", { action: "fence-ack", outbox_id: dispFence.body.results[0].outbox_id, outcome: "COMPLETED" });
    assert.equal(acked.body.updated, true);
    assert.equal(acked.body.status, "COMPLETED");
    assert.equal(f.db.prepare("SELECT android_session_generation FROM users WHERE user_id='picker:00123'").get().android_session_generation, 8);

    // 6. AMBIGUOUS_IDENTITY: duplicate active accounts with same MNV -> NEVER LIMIT 1, skip revoke
    f.db.prepare("INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id,role_override,firebase_uid,android_session_generation,android_session_device_id) VALUES('00123','Duplicate Zero','Test','ACTIVE','PICKER','picker:00123-dup',NULL,'uid-00123-dup',2,'pda-dev-dup')").run();
    // Simulate a loan whose employee becomes ambiguous before exit
    f.db.prepare("UPDATE pdam_device SET session='sess-ambig', employee='00123', return_pending=1, loan_rev=loan_rev+1 WHERE device_key=?").run(f.key);
    const curRev = f.db.prepare("SELECT loan_rev FROM pdam_device WHERE device_key=?").get(f.key).loan_rev;
    assert.equal((await f.device("return-ack", { session: "sess-ambig", expected_revision: curRev })).status, 200);
    assert.equal(f.db.prepare("SELECT status FROM pdam_picker_revoke_outbox WHERE loan_session_id='sess-ambig'").get().status, "AMBIGUOUS_IDENTITY");
    assert.equal(f.db.prepare("SELECT android_session_device_id FROM users WHERE user_id='picker:00123-dup'").get().android_session_device_id, "pda-dev-dup");

    // 7. Kill-switch durable: disable -> no new outbox row created on loan end
    const countBefore = f.db.prepare("SELECT COUNT(*) AS n FROM pdam_picker_revoke_outbox").get().n;
    assert.equal((await f.admin("picker-revoke-config", { enabled: false })).body.enabled, false);
    const loan5 = await f.device("borrow", { employee_code: "NV002", expected_revision: loan4.body.loan_rev + 1 }, f.keyB, f.tokenB);
    assert.equal(loan5.status, 200);
    assert.equal((await f.admin("return", { device_key: f.keyB, session: loan5.body.session, expected_revision: loan5.body.loan_rev })).status, 200);
    assert.equal((await f.device("return-ack", { session: loan5.body.session, expected_revision: loan5.body.loan_rev }, f.keyB, f.tokenB)).status, 200);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_picker_revoke_outbox").get().n, countBefore);
  } finally {
    f.db.close();
  }
});

// ============================================================================
// GROUP 4 — L6: Zero-touch Offline OTP Provisioning lifecycle, no-store, no-leak, 0.4.13 compat
// ============================================================================

test("L6: per-device OTP lifecycle (PENDING->PROVISIONED->ACTIVE->RETIRING->REVOKED), Cache-Control: no-store, no-leak, 0.4.13 compat", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("register", { client_id: "22222222-2222-4222-8222-222222222222" }, "admin:adm01");
    await f.admin("register", { client_id: "33333333-3333-4333-8333-333333333333" }, "picker:nv001");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB });

    // Legacy 0.4.13 fleet-key path still works independently
    const fleet = await f.admin("fleet-key");
    assert.equal(fleet.status, 200);
    assert.match(fleet.body.secret, /^[a-f0-9]{64}$/);
    const sync0413 = await f.device("sync", { fleet_version: 0, client_version: "0.4.13" }, f.keyB, f.tokenB);
    assert.equal(sync0413.status, 200);
    assert.equal(sync0413.body.fleet_secret, fleet.body.secret);

    // Non-operator (PICKER) rejected from admin otp/provision
    const denied = await f.admin("otp/provision", { client_id: "33333333-3333-4333-8333-333333333333", device_key: f.key }, "picker:nv001");
    assert.equal(denied.status, 403);

    const admCid = { client_id: "22222222-2222-4222-8222-222222222222" };
    // Admin prepare -> PENDING (no secret returned)
    const prep = await f.admin("otp/provision", { ...admCid, device_key: f.key, action: "prepare", reason: "init v21 otp" }, "admin:adm01");
    assert.equal(prep.status, 200);
    assert.equal(prep.body.state, "PENDING");
    assert.equal(prep.body.otp_key_version, 1);
    assert.equal(prep.body.device_otp_key_hex, undefined);

    // Admin fetch before device ack -> 409 OTP_KEY_NOT_ACKED
    const notAcked = await f.admin("otp/provision", { ...admCid, device_key: f.key }, "admin:adm01");
    assert.equal(notAcked.status, 409);
    assert.equal(notAcked.body.error_code, "OTP_KEY_NOT_ACKED");
    assert.equal(notAcked.body.device_otp_key_hex, undefined);

    // Device otp-provision -> PROVISIONED with 32-byte (64-hex) key distinct from fleet_key
    const prov = await f.device("otp-provision", {}, f.key, f.token);
    assert.equal(prov.status, 200);
    assert.equal(prov.headers.get("cache-control"), "no-store");
    assert.equal(prov.body.state, "PROVISIONED");
    assert.equal(prov.body.otp_key_version, 1);
    assert.match(prov.body.device_otp_key_hex, /^[a-f0-9]{64}$/);
    assert.notEqual(prov.body.device_otp_key_hex, fleet.body.secret);
    const v1Secret = prov.body.device_otp_key_hex;

    // Still not acked -> Manager still cannot fetch
    assert.equal((await f.admin("otp/provision", { ...admCid, device_key: f.key }, "admin:adm01")).status, 409);

    // Wrong version ack -> 409 KEY_VERSION_MISMATCH
    const badAck = await f.device("otp-provision-ack", { otp_key_version: 99 }, f.key, f.token);
    assert.equal(badAck.status, 409);
    assert.equal(badAck.body.error_code, "KEY_VERSION_MISMATCH");

    // Device acks version 1 -> ACTIVE
    const ack1 = await f.device("otp-provision-ack", { otp_key_version: 1 }, f.key, f.token);
    assert.equal(ack1.status, 200);
    assert.equal(ack1.body.state, "ACTIVE");
    assert.equal(ack1.body.duplicate, false);

    // Duplicate ack is idempotent
    const ackDup = await f.device("otp-provision-ack", { otp_key_version: 1 }, f.key, f.token);
    assert.equal(ackDup.status, 200);
    assert.equal(ackDup.body.duplicate, true);

    // Now Manager can fetch acked version 1 with Cache-Control: no-store and audit recorded
    const mgrFetch = await f.admin("otp/provision", { ...admCid, device_key: f.key, reason: "offline recovery" }, "admin:adm01");
    assert.equal(mgrFetch.status, 200);
    assert.equal(mgrFetch.headers.get("cache-control"), "no-store");
    assert.equal(mgrFetch.body.otp_key_version, 1);
    assert.equal(mgrFetch.body.device_otp_key_hex, v1Secret);

    // No secret leak in admin sync (dashboard), device sync, or audit-list
    const adminSync = await f.admin("sync", { state_cursor: 0 });
    const deviceSync = await f.device("sync", { fleet_version: fleet.body.key_version }, f.key, f.token);
    const auditList = await f.admin("audit-list");
    assert.equal(JSON.stringify(adminSync.body).includes(v1Secret), false, "Secret leaked in admin/sync!");
    assert.equal(JSON.stringify(deviceSync.body).includes(v1Secret), false, "Secret leaked in device/sync!");
    assert.equal(JSON.stringify(auditList.body).includes(v1Secret), false, "Secret leaked in audit-list!");
    assert.ok(auditList.body.audit.some(a => a.action === "otp-provision" && a.device_key === f.key));

    // Rotate: v1 -> RETIRING, v2 -> PROVISIONED, then ack v2 -> v1 REVOKED, v2 ACTIVE
    const rot = await f.device("otp-provision", { rotate: true }, f.key, f.token);
    assert.equal(rot.status, 200);
    assert.equal(rot.body.otp_key_version, 2);
    assert.equal(rot.body.state, "PROVISIONED");
    assert.equal(f.db.prepare("SELECT state FROM pdam_device_otp_key WHERE device_key=? AND otp_key_version=1").get(f.key).state, "RETIRING");

    assert.equal((await f.device("otp-provision-ack", { otp_key_version: 2 }, f.key, f.token)).body.state, "ACTIVE");
    assert.equal(f.db.prepare("SELECT state FROM pdam_device_otp_key WHERE device_key=? AND otp_key_version=1").get(f.key).state, "REVOKED");

    // Admin revoke -> REVOKED and subsequent fetch fails
    assert.equal((await f.admin("otp/provision", { ...admCid, device_key: f.key, action: "revoke" }, "admin:adm01")).body.revoked, true);
    assert.equal((await f.admin("otp/provision", { ...admCid, device_key: f.key }, "admin:adm01")).status, 409);
  } finally {
    f.db.close();
  }
});

// ============================================================================
// GROUP 5 — M5: Two-phase Batch Policy (PREVIEW->APPLY), idempotency, conflict,
//             protected package deny forbidden, partial success + UNSUPPORTED <0.4.14,
//             deny wins over allow, legacy policy preserves package_deny
// ============================================================================

test("M5: PREVIEW/APPLY, idempotency, conflict, protected packages, partial success + UNSUPPORTED <0.4.14, legacy preserves package_deny", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });   // 0.4.14
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB }); // 0.4.13
    await f.admin("enroll", { device_key: f.keyC, credential_hash: f.hashC }); // 0.4.14

    const cert = "1".repeat(64);

    // 1. Forbidden protected package deny rejected in both PREVIEW and APPLY
    const badPreview = await f.admin("policy/batch", {
      phase: "PREVIEW",
      targets: [{ device_key: f.key, package_deny: ["vn.supra.pdalauncher"] }],
    });
    assert.equal(badPreview.status, 400);
    assert.equal(badPreview.body.error_code, "PROTECTED_PACKAGE_DENY_FORBIDDEN");

    // 2. PREVIEW stores canonical preview_id on DO, does not mutate DB
    const preview = await f.admin("policy/batch", {
      phase: "PREVIEW",
      site: "DC-HCM",
      targets: [
        { device_key: f.key, expected_device_policy_revision: 0, rules: [{ package_name: "com.example.game", cert_hash: cert, allowed: true }], package_deny: ["com.example.game"] },
        { device_key: f.keyB, expected_device_policy_revision: 0, package_deny: ["com.example.game"] },
        { device_key: f.keyC, expected_device_policy_revision: 99, package_deny: ["com.example.game"] },
      ],
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.phase, "PREVIEW");
    assert.match(preview.body.preview_id, /^[a-f0-9-]{36}$/i);
    assert.match(preview.body.preview_digest, /^[a-f0-9]{64}$/);
    assert.equal(preview.body.summary.ready, 1);
    assert.equal(preview.body.summary.unsupported, 1);
    assert.equal(preview.body.summary.conflict, 1);
    assert.equal(preview.body.policy_rev, 0);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_package_deny").get().n, 0);

    // 3. APPLY partial success across devices (key=UPDATED, keyB=UNSUPPORTED, keyC=CONFLICT)
    const applyPayload = {
      phase: "APPLY",
      preview_id: preview.body.preview_id,
      site: "DC-HCM",
      request_id: "pb-apply-001",
      targets: [
        { device_key: f.key, expected_device_policy_revision: 0, rules: [{ package_name: "com.example.game", cert_hash: cert, allowed: true }], package_deny: ["com.example.game"] },
        { device_key: f.keyB, expected_device_policy_revision: 0, package_deny: ["com.example.game"] },
        { device_key: f.keyC, expected_device_policy_revision: 99, package_deny: ["com.example.game"] },
      ],
    };
    const applied = await f.admin("policy/batch", applyPayload);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.summary.selected, 3);
    assert.equal(applied.body.summary.selected, applied.body.summary.updated + applied.body.summary.unchanged + applied.body.summary.skipped + applied.body.summary.failed);
    assert.equal(applied.body.summary.updated, 1);
    assert.equal(applied.body.summary.skipped, 1);
    assert.equal(applied.body.summary.failed, 1);
    assert.equal(applied.body.summary.unsupported, 1);
    assert.equal(applied.body.summary.conflict, 1);
    const resA = applied.body.results.find(r => r.device_key === f.key);
    const resB = applied.body.results.find(r => r.device_key === f.keyB);
    const resC = applied.body.results.find(r => r.device_key === f.keyC);
    assert.equal(resA.status, "UPDATED");
    assert.equal(resA.policy_delivery.state, "PENDING_DELIVERY");
    assert.equal(resA.policy_applied_rev, -1);
    assert.equal(resA.device_policy_revision, 1);
    assert.equal(resB.status, "UNSUPPORTED");
    assert.equal(resC.status, "CONFLICT");
    assert.equal(applied.body.policy_rev, 1);

    // 4. Idempotent replay with same request_id returns cached result without bumping revisions
    const replay = await f.admin("policy/batch", applyPayload);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotent_replay, true);
    assert.equal(replay.body.policy_rev, 1);

    // Different payload with same request_id -> 409 IDEMPOTENCY_CONFLICT
    const idemConflict = await f.admin("policy/batch", { ...applyPayload, targets: [{ device_key: f.key, package_deny: ["com.other.app"] }] });
    assert.equal(idemConflict.status, 409);
    assert.equal(idemConflict.body.error_code, "IDEMPOTENCY_CONFLICT");

    // 5. Deny wins over allow in device("sync")
    const devSync = await f.device("sync", { policy_rev: 0 }, f.key, f.token);
    assert.equal(devSync.status, 200);
    assert.equal(devSync.body.device_policy_revision, 1);
    assert.deepEqual(devSync.body.package_deny, ["com.example.game"]);
    const gameRule = devSync.body.policy.find(r => r.package_name === "com.example.game");
    assert.equal(gameRule.allowed, 0, "package_deny must win over allow");

    // 6. Legacy admin("policy") increments BOTH policy_rev and device_policy_revision AND preserves package_deny
    const legAdmin = await f.admin("policy", {
      device_key: f.key,
      package_name: "com.example.tool",
      cert_hash: cert,
      allowed: true,
      expected_revision: 1,
    });
    assert.equal(legAdmin.status, 200);
    assert.equal(legAdmin.body.policy_rev, 2);
    assert.equal(legAdmin.body.device_policy_revision, 2);

    // Legacy device("local-policy") increments BOTH policy_rev and device_policy_revision AND preserves package_deny
    const legLocal = await f.device("local-policy", {
      package_name: "com.example.local",
      cert_hash: cert,
      allowed: true,
      expected: -1,
    }, f.key, f.token);
    assert.equal(legLocal.status, 200);
    assert.equal(legLocal.body.policy_rev, 3);
    assert.equal(legLocal.body.device_policy_revision, 3);

    // package_deny is still preserved after legacy policy writes!
    const devSyncAfter = await f.device("sync", { policy_rev: 0 }, f.key, f.token);
    assert.deepEqual(devSyncAfter.body.package_deny, ["com.example.game"]);
    assert.equal(devSyncAfter.body.device_policy_revision, 3);
  } finally {
    f.db.close();
  }
});

// ============================================================================
// GROUP 6 — Step 2D Hardening: M2 DAMAGED review_required & atomic snapshot,
//             M5 PREVIEW_EXPIRED / tamper / SKIPPED_SCOPE_CHANGED,
//             L7 Launcher capabilities + 0.4.13 fallback
// ============================================================================

test("M2 (2D): legacy DAMAGED backfill flags review_required, cross-checks audit, review-list, and atomic snapshot/KPI", async () => {
  const f = createFixture();
  try {
    f.db.exec(`
      CREATE TABLE pdam_device(device_key TEXT PRIMARY KEY, credential_hash TEXT NOT NULL, serial TEXT NOT NULL, model TEXT NOT NULL, state_rev INTEGER NOT NULL, loan_rev INTEGER NOT NULL DEFAULT 0, session TEXT NOT NULL DEFAULT '', employee TEXT NOT NULL DEFAULT '', full_name TEXT NOT NULL DEFAULT '', contractor TEXT NOT NULL DEFAULT '', borrowed_at INTEGER NOT NULL DEFAULT 0, return_pending INTEGER NOT NULL DEFAULT 0, last_returned_session TEXT NOT NULL DEFAULT '', conflict_session TEXT NOT NULL DEFAULT '', conflict_employee TEXT NOT NULL DEFAULT '', conflict_reason TEXT NOT NULL DEFAULT '', conflict_discard INTEGER NOT NULL DEFAULT 0, last_discarded_session TEXT NOT NULL DEFAULT '', app_hash TEXT NOT NULL DEFAULT '', apps_json TEXT NOT NULL DEFAULT '[]', policy_sent_rev INTEGER NOT NULL DEFAULT -1, policy_received_rev INTEGER NOT NULL DEFAULT -1, policy_applied_rev INTEGER NOT NULL DEFAULT -1);
      CREATE TABLE pdam_condition(device_key TEXT PRIMARY KEY, broken INTEGER NOT NULL DEFAULT 0, damaged INTEGER NOT NULL DEFAULT 0, condition_state TEXT NOT NULL DEFAULT 'INTACT', review_required INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE pdam_condition_audit(revision INTEGER PRIMARY KEY, device_key TEXT NOT NULL, serial TEXT NOT NULL, actor TEXT NOT NULL, previous INTEGER NOT NULL, broken INTEGER NOT NULL, damaged INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, condition_state TEXT NOT NULL DEFAULT '');
      CREATE TABLE pdam_manual_asset(serial TEXT PRIMARY KEY, model TEXT NOT NULL DEFAULT '', condition_state TEXT NOT NULL DEFAULT 'INTACT', broken INTEGER NOT NULL DEFAULT 0, damaged INTEGER NOT NULL DEFAULT 0, review_required INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', device_key TEXT NOT NULL DEFAULT '', merged_at INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
    `);
    // Device A: legacy DAMAGED with broken=0 and no prior audit -> review_required=1, exterior=GOOD
    f.db.prepare("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev,loan_rev) VALUES(?,?,?,?,1,0)").run(f.key, f.hash, "SYNTHETIC-A", "NLS-MT90");
    f.db.prepare("INSERT INTO pdam_condition VALUES(?,0,1,'DAMAGED',0,1000)").run(f.key);

    // Device B: legacy DAMAGED with broken=0, but audit shows prior SCREEN_BROKEN -> exterior=SCREEN_BROKEN, review_required=1
    f.db.prepare("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev,loan_rev) VALUES(?,?,?,?,2,0)").run(f.keyB, f.hashB, "SYNTHETIC-B", "NLS-MT90");
    f.db.prepare("INSERT INTO pdam_condition VALUES(?,0,1,'DAMAGED',0,2000)").run(f.keyB);
    f.db.prepare("INSERT INTO pdam_condition_audit VALUES(1,?,'SYNTHETIC-B','op',0,1,0,1500,'SCREEN_BROKEN')").run(f.keyB);

    // Manual asset: AVAILABLE INTACT -> counts in total, available, idle; NOT in launcher_locked or ota_outdated
    f.db.prepare("INSERT INTO pdam_manual_asset(serial,model,condition_state,broken,damaged,review_required,merged_at,created_at,updated_at) VALUES('MANUAL-AVAIL','DT50','INTACT',0,0,0,0,1000,1000)").run();

    assert.equal((await f.admin("register")).status, 200);
    const reviewList = await f.admin("asset/review-list");
    assert.equal(reviewList.status, 200);
    assert.equal(reviewList.body.count, 2);
    const revA = reviewList.body.assets.find(a => a.serial === "SYNTHETIC-A");
    const revB = reviewList.body.assets.find(a => a.serial === "SYNTHETIC-B");
    assert.equal(revA.review_required, true);
    assert.equal(revA.exterior, "GOOD");
    assert.equal(revB.review_required, true);
    assert.equal(revB.exterior, "SCREEN_BROKEN");

    // Atomic snapshot_revision and server_now_ms match between sync and kpi_v21
    const sync = await f.admin("sync", { state_cursor: 0 });
    assert.equal(sync.status, 200);
    assert.equal(sync.body.snapshot_revision, sync.body.kpi_v21.snapshot_revision);
    assert.equal(sync.body.server_now_ms, sync.body.kpi_v21.server_now_ms);
    assert.equal(sync.body.kpi_v21.total, 3);
    assert.equal(sync.body.kpi_v21.available, 1);
    assert.equal(sync.body.kpi_v21.idle, 1);
    assert.equal(sync.body.kpi_v21.damaged_at_dc, 2);
    assert.equal(sync.body.kpi_v21.launcher_locked, 2);
    assert.equal(sync.body.kpi_v21.ota_outdated, 0);
  } finally {
    f.db.close();
  }
});

test("M5 (2D): PREVIEW_EXPIRED, actor/site mismatch, payload/cert_hash tamper rejection, SKIPPED_SCOPE_CHANGED, UNCHANGED accounting", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("register", { client_id: "22222222-2222-4222-8222-222222222222" }, "other-actor");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });   // NLS-MT90, 0.4.14
    await f.admin("enroll", { device_key: f.keyC, credential_hash: f.hashC }); // DT50, 0.4.14

    const cert1 = "1".repeat(64);
    const certTampered = "2".repeat(64);

    // 1. Missing preview_id on APPLY -> 400 PREVIEW_REQUIRED
    const noPreview = await f.admin("policy/batch", {
      phase: "APPLY",
      request_id: "pb-no-preview",
      targets: [{ device_key: f.key, package_deny: ["com.example.a"] }],
    });
    assert.equal(noPreview.status, 400);
    assert.equal(noPreview.body.error_code, "PREVIEW_REQUIRED");

    // 2. Preview with site + scope, test wrong actor/site, tampered cert_hash, tampered device list
    const prev = await f.admin("policy/batch", {
      phase: "PREVIEW",
      site: "DC-HN",
      scope: { asset_state: "AVAILABLE" },
      targets: [
        { device_key: f.key, expected_device_policy_revision: 0, rules: [{ package_name: "com.example.app", cert_hash: cert1, allowed: true }], package_deny: ["com.example.bad"] },
        { device_key: f.keyC, expected_device_policy_revision: 0, package_deny: [] },
      ],
    });
    assert.equal(prev.status, 200);

    // Wrong actor
    const wrongActor = await f.admin("policy/batch", {
      client_id: "22222222-2222-4222-8222-222222222222",
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      site: "DC-HN",
      request_id: "pb-wrong-actor",
    }, "other-actor");
    assert.equal(wrongActor.status, 403);
    assert.equal(wrongActor.body.error_code, "PREVIEW_ACTOR_OR_SITE_MISMATCH");

    // Wrong site
    const wrongSite = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      site: "DC-OTHER",
      request_id: "pb-wrong-site",
    });
    assert.equal(wrongSite.status, 403);
    assert.equal(wrongSite.body.error_code, "PREVIEW_ACTOR_OR_SITE_MISMATCH");

    // Tampered cert_hash outside preview -> 409 PREVIEW_PAYLOAD_MISMATCH
    const tamperedCert = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      site: "DC-HN",
      request_id: "pb-tamper-cert",
      targets: [
        { device_key: f.key, expected_device_policy_revision: 0, rules: [{ package_name: "com.example.app", cert_hash: certTampered, allowed: true }], package_deny: ["com.example.bad"] },
        { device_key: f.keyC, expected_device_policy_revision: 0, package_deny: [] },
      ],
    });
    assert.equal(tamperedCert.status, 409);
    assert.equal(tamperedCert.body.error_code, "PREVIEW_PAYLOAD_MISMATCH");

    // Tampered target list (injecting keyB) -> 409 PREVIEW_PAYLOAD_MISMATCH
    const tamperedTarget = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      site: "DC-HN",
      request_id: "pb-tamper-target",
      targets: [
        { device_key: f.key, expected_device_policy_revision: 0, rules: [{ package_name: "com.example.app", cert_hash: cert1, allowed: true }], package_deny: ["com.example.bad"] },
        { device_key: f.keyB, expected_device_policy_revision: 0, package_deny: [] },
        { device_key: f.keyC, expected_device_policy_revision: 0, package_deny: [] },
      ],
    });
    assert.equal(tamperedTarget.status, 409);
    assert.equal(tamperedTarget.body.error_code, "PREVIEW_PAYLOAD_MISMATCH");

    // 3. Scope changes between PREVIEW and APPLY: key becomes LENT_OUT (or DAMAGED_AT_DC) -> SKIPPED_SCOPE_CHANGED; keyC is UNCHANGED
    const upd = await f.admin("asset/update", { serial: "SYNTHETIC-A", request_id: "scope-chg-1", expected_asset_revision: 1, physical_state: "DAMAGED", asset_state: "DAMAGED_AT_DC" });
    assert.equal(upd.status, 200);

    const applyScope = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      site: "DC-HN",
      request_id: "pb-scope-recheck",
    });
    assert.equal(applyScope.status, 200);
    assert.equal(applyScope.body.summary.selected, 2);
    assert.equal(applyScope.body.summary.selected, applyScope.body.summary.updated + applyScope.body.summary.unchanged + applyScope.body.summary.skipped + applyScope.body.summary.failed);
    assert.equal(applyScope.body.summary.skipped, 1);
    assert.equal(applyScope.body.summary.unchanged, 1);
    assert.equal(applyScope.body.results.find(r => r.device_key === f.key).status, "SKIPPED_SCOPE_CHANGED");
    assert.equal(applyScope.body.results.find(r => r.device_key === f.keyC).status, "UNCHANGED");

    // 4. PREVIEW_EXPIRED rejected
    const prevExp = await f.admin("policy/batch", {
      phase: "PREVIEW",
      targets: [{ device_key: f.keyC, package_deny: ["com.example.exp"] }],
    });
    assert.equal(prevExp.status, 200);
    f.db.prepare("UPDATE pdam_policy_batch_preview SET expires_at=? WHERE preview_id=?").run(Date.now() - 1000, prevExp.body.preview_id);
    const expiredApply = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prevExp.body.preview_id,
      request_id: "pb-expired-1",
    });
    assert.equal(expiredApply.status, 409);
    assert.equal(expiredApply.body.error_code, "PREVIEW_EXPIRED");
  } finally {
    f.db.close();
  }
});

test("L7 (2D): stores and returns Launcher capabilities in Manager dashboard snapshot with 0.4.13 fallback", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });   // 0.4.14
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB }); // 0.4.13

    // 0.4.14 reports capabilities on device sync
    const syncA = await f.device("sync", {
      client_version: "0.4.14",
      launcher_mode: "DEVICE_OWNER",
      enforcement_health: "HEALTHY",
      lock_level: "FULL_DO",
      home_verified: true,
      guard_connected: true,
    }, f.key, f.token);
    assert.equal(syncA.status, 200);

    // 0.4.13 syncs WITHOUT any capability fields (backwards compatible)
    const syncB = await f.device("sync", { client_version: "0.4.13" }, f.keyB, f.tokenB);
    assert.equal(syncB.status, 200);

    // Manager dashboard snapshot exposes accurate capabilities for A and clean null fallback for B
    const dash = await f.admin("sync", { state_cursor: 0 });
    assert.equal(dash.status, 200);
    const devA = dash.body.devices.find(d => d.device_key === f.key);
    const devB = dash.body.devices.find(d => d.device_key === f.keyB);

    assert.equal(devA.launcher_mode, "DEVICE_OWNER");
    assert.equal(devA.enforcement_health, "HEALTHY");
    assert.equal(devA.lock_level, "FULL_DO");
    assert.equal(devA.home_verified, true);
    assert.equal(devA.guard_connected, true);
    assert.equal(devA.launcher_capabilities.reported, true);

    assert.equal(devB.launcher_mode, null);
    assert.equal(devB.enforcement_health, null);
    assert.equal(devB.home_verified, null);
    assert.equal(devB.guard_connected, null);
    assert.equal(devB.launcher_capabilities.reported, false);
    assert.equal(devB.launcher_capabilities.lock_level, null);
  } finally {
    f.db.close();
  }
});
// ============================================================================
// GROUP 7 - Step 2E: atomic add-asset asset fields, manual-merge model backfill,
// and normalized borrow 409 contracts (RCA 4E-2).
// ============================================================================

test("2E add-asset stores asset_state/exterior atomically and fails closed on unknown values", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });

    // No model + explicit damaged state: one call, one canonical asset, rev=1.
    const damaged = await f.admin("add-asset", { serial: "ATOMICDMG01", asset_state: "DAMAGED_AT_DC" });
    assert.equal(damaged.status, 200);
    assert.equal(damaged.body.asset.model, "");
    assert.equal(damaged.body.asset.condition_state, "DAMAGED");
    const row = f.db.prepare("SELECT * FROM pdam_asset WHERE serial='ATOMICDMG01'").get();
    assert.equal(row.asset_state, "DAMAGED_AT_DC");
    assert.equal(row.exterior, "GOOD");
    assert.equal(row.physical_state, "DAMAGED");
    assert.equal(row.asset_revision, 1);
    assert.equal(row.model, "");
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_asset WHERE serial='ATOMICDMG01'").get().n, 1);
    // The unit never exists transiently as AVAILABLE: no corrective write needed.
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_asset_audit WHERE asset_id='manual:ATOMICDMG01'").get().n, 0);

    // exterior/physical_exterior + the DAMAGED_SENT_REPAIR alias for repair.
    const repair = await f.admin("add-asset", { serial: "ATOMICREP01", physical_exterior: "BROKEN_SCREEN", asset_state: "DAMAGED_SENT_REPAIR" });
    assert.equal(repair.status, 200);
    assert.equal(repair.body.asset.condition_state, "SCREEN_BROKEN");
    const repairRow = f.db.prepare("SELECT * FROM pdam_asset WHERE serial='ATOMICREP01'").get();
    assert.equal(repairRow.asset_state, "SENT_FOR_REPAIR");
    assert.equal(repairRow.exterior, "SCREEN_BROKEN");
    // This one needed a canonical correction, so exactly one additive audit row exists.
    const repairAudit = f.db.prepare("SELECT rule,detail_json FROM pdam_asset_audit WHERE asset_id='manual:ATOMICREP01'").all();
    assert.equal(repairAudit.length, 1);
    assert.equal(repairAudit[0].rule, "ASSET_ADD");
    assert.equal(JSON.parse(repairAudit[0].detail_json).asset_state, "SENT_FOR_REPAIR");

    const ok1 = await f.admin("add-asset", { serial: "ATOMICOK01", asset_state: "AVAILABLE", exterior: "INTACT" });
    assert.equal(ok1.status, 200);
    const okRow = f.db.prepare("SELECT * FROM pdam_asset WHERE serial='ATOMICOK01'").get();
    assert.equal(okRow.asset_state, "AVAILABLE");
    assert.equal(okRow.exterior, "GOOD");

    // Exact KPI equality: 1 enrolled idle device + 3 manual assets.
    const kpi = (await f.admin("sync", { state_cursor: 0 })).body.kpi_v21;
    assert.equal(kpi.total, 4);
    assert.equal(kpi.total, kpi.available + kpi.in_use + kpi.damaged_at_dc + kpi.sent_for_repair);
    assert.equal(kpi.damaged_at_dc, 1);
    assert.equal(kpi.sent_for_repair, 1);
    assert.equal(kpi.available, 2);
    assert.equal(kpi.in_use, 0);
    assert.equal(kpi.unavailable, 2);
    // Manual assets never enter launcher_locked / ota_outdated.
    assert.equal(kpi.launcher_locked, 0);
    assert.equal(kpi.ota_outdated, 0);

    // Fail closed on unknown values with nothing persisted.
    const badState = await f.admin("add-asset", { serial: "ATOMICBAD01", asset_state: "LOST_IN_SPACE" });
    assert.equal(badState.status, 400);
    assert.equal(badState.body.error_code, "INVALID_ASSET_STATE");
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_manual_asset WHERE serial='ATOMICBAD01'").get().n, 0);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_asset WHERE serial='ATOMICBAD01'").get().n, 0);

    const badExterior = await f.admin("add-asset", { serial: "ATOMICBAD02", exterior: "MELTED" });
    assert.equal(badExterior.status, 400);
    assert.equal(badExterior.body.error_code, "INVALID_EXTERIOR");
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_manual_asset WHERE serial='ATOMICBAD02'").get().n, 0);

    // Contradictory physical combination is rejected before any write.
    const contradiction = await f.admin("add-asset", { serial: "ATOMICBAD03", condition_state: "INTACT", exterior: "BROKEN_SCREEN" });
    assert.equal(contradiction.status, 400);
    assert.equal(contradiction.body.error_code, "INVALID_EXTERIOR");
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_manual_asset WHERE serial='ATOMICBAD03'").get().n, 0);

    // Legacy clients that omit asset_state keep working unchanged.
    const legacy = await f.admin("add-asset", { serial: "ATOMICLEGACY01", model: "DT50", condition_state: "DAMAGED" });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.asset.model, "DT50");
    assert.equal(f.db.prepare("SELECT asset_state FROM pdam_asset WHERE serial='ATOMICLEGACY01'").get().asset_state, "DAMAGED_AT_DC");
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_asset_audit WHERE asset_id='manual:ATOMICLEGACY01'").get().n, 0);
  } finally {
    f.db.close();
  }
});

test("2E setup/redeem merge backfills a missing manual model, keeps one asset_id and preserves a valid field state", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    // The PDA registry carries the setup/redeem identity for the manual serial.
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(
      JSON.stringify({ serial_normalized: "SYNTHETICD", model: "DT50", launcher_version: "0.4.14" }),
      "pda_registry:" + f.keyC,
    );

    // Manual asset created WITHOUT a model, then the same serial is enrolled.
    const added = await f.admin("add-asset", { serial: "SYNTHETICD", condition_state: "INTACT" });
    assert.equal(added.status, 200);
    assert.equal(added.body.asset.model, "");
    assert.equal(added.body.asset.merged, false);
    assert.equal((await f.admin("sync", { state_cursor: 0 })).body.kpi_v21.total, 2);

    // A real field observation already recorded on this unit must survive the merge.
    f.db.prepare("INSERT INTO pdam_condition(device_key,broken,damaged,condition_state,review_required,updated_at) VALUES(?,0,1,'DAMAGED',0,?)").run(f.keyC, Date.now());

    const ticket = "a".repeat(64);
    const ticketHash = createHash("sha256").update(ticket).digest("hex");
    assert.equal((await f.admin("setup-ticket", { serial: "SYNTHETICD", ticket_hash: ticketHash })).status, 200);
    const redeem = await f.call("setup", "redeem", { ticket, device_key: f.keyC, credential_hash: f.hashC }, {});
    assert.equal(redeem.status, 200);
    assert.equal(redeem.body.enrolled, true);

    // The manual row merges into the existing device and keeps its asset_id.
    const manual = f.db.prepare("SELECT * FROM pdam_manual_asset WHERE serial='SYNTHETICD'").get();
    assert.equal(manual.model, "DT50");
    assert.equal(manual.device_key, f.keyC);
    assert.ok(Number(manual.merged_at) > 0);
    const assetRows = f.db.prepare("SELECT * FROM pdam_asset WHERE serial='SYNTHETICD'").all();
    assert.equal(assetRows.length, 1);
    assert.equal(assetRows[0].asset_id, "manual:SYNTHETICD");
    assert.equal(assetRows[0].model, "DT50");
    assert.equal(assetRows[0].asset_state, "AVAILABLE");
    // The merge never downgrades the device to the stale INTACT manual state.
    assert.equal(f.db.prepare("SELECT condition_state FROM pdam_condition WHERE device_key=?").get(f.keyC).condition_state, "DAMAGED");
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_admin_audit WHERE action='manual-asset-merge'").get().n, 1);

    // One device, one canonical asset: no duplicate counting across the KPIs.
    const kpi = (await f.admin("sync", { state_cursor: 0 })).body.kpi_v21;
    assert.equal(kpi.total, 2);
    assert.equal(kpi.total, kpi.available + kpi.in_use + kpi.damaged_at_dc + kpi.sent_for_repair);
    assert.equal(kpi.available, 2);
    assert.equal(kpi.idle, 2);
    assert.equal(kpi.launcher_locked, 0);
    assert.equal(kpi.ota_outdated, 0);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_device WHERE serial='SYNTHETICD'").get().n, 1);
  } finally {
    f.db.close();
  }
});

test("2E borrow 409 exposes a distinct error_code per branch with revision diagnostics and redacted audit", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB });
    await f.admin("enroll", { device_key: f.keyC, credential_hash: f.hashC });

    // LOAN_REVISION_CONFLICT carries both revisions so a Launcher can resync.
    const stale = await f.device("borrow", { employee_code: "NV001", expected_revision: 5 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error_code, "LOAN_REVISION_CONFLICT");
    assert.equal(stale.body.error, "LOAN_REVISION_CONFLICT");
    assert.equal(stale.body.current_loan_revision, 0);
    assert.equal(stale.body.expected_loan_revision, 5);

    // EMPLOYEE_LIMIT_REACHED carries an operational summary only.
    const first = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(first.status, 200);
    const limit = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(limit.status, 409);
    assert.equal(limit.body.error_code, "EMPLOYEE_LIMIT_REACHED");
    assert.equal(limit.body.active_device_count, 1);
    assert.equal(limit.body.multi_device_limit, 1);

    // PDA_ALREADY_BORROWED on the same device, with a non-sensitive count.
    const already = await f.device("borrow", { employee_code: "NV002", expected_revision: 0 });
    assert.equal(already.status, 409);
    assert.equal(already.body.error_code, "PDA_ALREADY_BORROWED");
    assert.equal(already.body.active_device_count, 1);

    // PDA_DAMAGED keeps the legacy body plus a condition hint.
    await f.admin("return", { device_key: f.key, session: first.body.session, expected_revision: first.body.loan_rev });
    await f.device("return-ack", { session: first.body.session, expected_revision: first.body.loan_rev });
    await f.admin("condition-review", { device_key: f.key, condition_state: "DAMAGED", reason: "screen failure" });
    const damaged = await f.device("borrow", { employee_code: "NV001", expected_revision: 2 });
    assert.equal(damaged.status, 409);
    assert.equal(damaged.body.error_code, "PDA_DAMAGED");
    assert.equal(damaged.body.condition_state, "DAMAGED");

    // APK_REMOVE_IN_PROGRESS is fenced before any other borrow precondition.
    const jobId = "1".repeat(64);
    f.db.prepare("INSERT INTO pdam_apk VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
      jobId, "operator", "com.example.app", 2, "a".repeat(64), "b".repeat(64), 0, Date.now() + 600000, 1, 0, "[]",
    );
    f.db.prepare("INSERT INTO pdam_apk_target(job_id,device_key,status) VALUES(?,?,'installing')").run(jobId, f.keyB);
    f.db.prepare("INSERT INTO pdam_apk_remove_target(job_id,device_key,credential_hash) VALUES(?,?,?)").run(jobId, f.keyB, f.hashB);
    const apk = await f.device("borrow", { employee_code: "NV002", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(apk.status, 409);
    assert.equal(apk.body.error_code, "APK_REMOVE_IN_PROGRESS");

    // MAINTENANCE_IN_PROGRESS keeps its own code on an idle, undamaged unit.
    f.db.prepare("INSERT INTO pdam_owner_maintenance(request_id,device_key,actor,auth_hash,loan_rev,expires_at,status,created_at,updated_at,error_code,target_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
      "req-2e", f.keyC, "owner", "h".repeat(64), 0, Date.now() + 600000, "CLAIMED", Date.now(), Date.now(), "", "{}",
    );
    const maintenance = await f.device("borrow", { employee_code: "NV002", expected_revision: 0 }, f.keyC, f.tokenC);
    assert.equal(maintenance.status, 409);
    assert.equal(maintenance.body.error_code, "MAINTENANCE_IN_PROGRESS");

    // Each 409 wrote one redacted audit row: device_key, error_code, revision.
    const audits = f.db.prepare("SELECT device_key,reason,detail_json FROM pdam_admin_audit WHERE action='borrow-rejected' ORDER BY at").all();
    assert.equal(audits.length, 6);
    for (const audit of audits) {
      const detail = JSON.parse(audit.detail_json);
      assert.equal(detail.error_code, audit.reason);
      assert.equal(detail.device_key, audit.device_key);
      assert.equal(typeof detail.loan_revision, "number");
      assert.equal(detail.employee_code, undefined);
      assert.equal(detail.token, undefined);
      assert.doesNotMatch(audit.detail_json, /NV00|credential|secret/i);
    }
    assert.deepEqual(
      [...new Set(audits.map((a) => a.reason))].sort(),
      ["APK_REMOVE_IN_PROGRESS", "EMPLOYEE_LIMIT_REACHED", "LOAN_REVISION_CONFLICT", "MAINTENANCE_IN_PROGRESS", "PDA_ALREADY_BORROWED", "PDA_DAMAGED"],
    );
  } finally {
    f.db.close();
  }
});

test("Regression: manual add-asset with DAMAGED_AT_DC publishes projection to sync, increments total/damaged_at_dc, and never double-counts", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });

    const before = await f.admin("sync", { state_cursor: 0, delete_v1: true });
    assert.equal(before.status, 200);
    assert.equal(before.body.kpi_v21.total, 1);
    assert.equal(before.body.kpi_v21.damaged_at_dc, 0);
    assert.equal(before.body.stats.total, 1);
    assert.equal(before.body.stats.damaged, 0);

    // Exact Manager payload: exterior GOOD -> condition_state INTACT, asset_state DAMAGED_AT_DC.
    const added = await f.admin("add-asset", {
      serial: "MANUAL-DMG-01",
      model: "",
      condition_state: "INTACT",
      asset_state: "DAMAGED_AT_DC",
      exterior: "GOOD",
      note: "broken trigger",
    });
    assert.equal(added.status, 200);
    assert.equal(added.body.created, true);
    assert.equal(added.body.asset.asset_state, "DAMAGED_AT_DC");
    assert.equal(added.body.asset.exterior, "GOOD");
    assert.ok(added.body.asset.asset_revision >= 1);

    // Incremental sync must deliver the manual asset row with canonical V2.1 fields.
    const afterAdd = await f.admin("sync", { state_cursor: before.body.state_cursor, delete_v1: true });
    assert.equal(afterAdd.status, 200);
    const projected = afterAdd.body.devices.find((d) => d.serial === "MANUALDMG01");
    assert.ok(projected, "manual asset must be projected in sync.devices");
    assert.equal(projected.manual_asset_only, true);
    assert.equal(projected.asset_id, "manual:MANUALDMG01");
    assert.equal(projected.asset_state, "DAMAGED_AT_DC");
    assert.equal(projected.exterior, "GOOD");
    assert.equal(projected.note, "broken trigger");

    // Verify 5 M2 KPI identities and +1 on total & damaged_at_dc.
    const kpi = afterAdd.body.kpi_v21;
    assert.equal(kpi.total, 2);
    assert.equal(kpi.damaged_at_dc, 1);
    assert.equal(kpi.available, 1);
    assert.equal(kpi.idle, 1);
    assert.equal(kpi.in_use, 0);
    assert.equal(kpi.sent_for_repair, 0);
    assert.equal(kpi.unavailable, 1);
    assert.equal(kpi.total, kpi.available + kpi.in_use + kpi.damaged_at_dc + kpi.sent_for_repair);
    assert.equal(kpi.launcher_locked, 0);
    assert.equal(kpi.ota_outdated, 0);
    assert.equal(afterAdd.body.stats.total, 2);
    assert.equal(afterAdd.body.stats.damaged, 1);

    // Updating manual asset via asset/update must also propagate to incremental sync.
    const upd = await f.admin("asset/update", {
      serial: "MANUALDMG01",
      request_id: "manual-upd-1",
      expected_asset_revision: projected.asset_revision,
      asset_state: "SENT_FOR_REPAIR",
      exterior: "SCREEN_BROKEN",
    });
    assert.equal(upd.status, 200);
    const afterUpd = await f.admin("sync", { state_cursor: afterAdd.body.state_cursor, delete_v1: true });
    const projectedUpd = afterUpd.body.devices.find((d) => d.serial === "MANUALDMG01");
    assert.ok(projectedUpd, "updated manual asset must be re-emitted in incremental sync");
    assert.equal(projectedUpd.asset_state, "SENT_FOR_REPAIR");
    assert.equal(projectedUpd.exterior, "SCREEN_BROKEN");
    assert.equal(afterUpd.body.kpi_v21.total, 2);
    assert.equal(afterUpd.body.kpi_v21.sent_for_repair, 1);
    assert.equal(afterUpd.body.kpi_v21.damaged_at_dc, 0);

    // Enrolling the same serial retires the manual projection and never double-counts.
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(
      JSON.stringify({ serial_normalized: "MANUALDMG01", model: "DT50", launcher_version: "0.4.14" }),
      "pda_registry:" + f.keyC,
    );
    const ticket = "9".repeat(64);
    const ticketHash = createHash("sha256").update(ticket).digest("hex");
    assert.equal((await f.admin("setup-ticket", { serial: "MANUALDMG01", ticket_hash: ticketHash })).status, 200);
    assert.equal((await f.call("setup", "redeem", { ticket, device_key: f.keyC, credential_hash: f.hashC }, {})).status, 200);
    const afterMerge = await f.admin("sync", { state_cursor: afterUpd.body.state_cursor, delete_v1: true });
    assert.equal(afterMerge.status, 200);
    assert.ok(afterMerge.body.devices.some((d) => d.device_key === projected.device_key && d.deleted === true));
    assert.ok(afterMerge.body.devices.some((d) => d.device_key === f.keyC && d.serial === "MANUALDMG01"));
    assert.equal(afterMerge.body.kpi_v21.total, 2);
    assert.equal(afterMerge.body.stats.total, 2);
  } finally {
    f.db.close();
  }
});

test("Pack1 M2: returned_by flows through events, history_archive, and admin sync for manager commands, OTP exit, and empty/unproven paths", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });

    // 1. Manager RECALL_LOAN -> "<actor> kích Launcher"
    const b1 = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(b1.status, 200);
    const cmd = await f.admin("command-send", {
      device_key: f.key,
      command_type: "RECALL_LOAN",
      reason: "recall test",
      expected_loan_session_id: b1.body.session,
      expected_revision: b1.body.loan_rev,
    });
    assert.equal(cmd.status, 200);
    const cid = cmd.body.command.command_id;
    await f.device("sync", { launcher_version: "0.4.15" });
    const ack1 = await f.device("command-ack", {
      command_id: cid,
      stage: "ACK",
      observed_loan_session_id: b1.body.session,
      observed_revision: b1.body.loan_rev,
    });
    assert.equal(ack1.status, 200);
    assert.equal(ack1.body.execute_allowed, true);
    const res1 = await f.device("command-ack", {
      command_id: cid,
      stage: "RESULT",
      outcome: "EXECUTED",
      observed_loan_session_id: b1.body.session,
      observed_revision: b1.body.loan_rev,
    });
    assert.equal(res1.status, 200);

    // 2. Launcher OTP exit with otp_verified=true -> "Picker nhập OTP"
    const b2 = await f.device("borrow", { employee_code: "NV001", expected_revision: b1.body.loan_rev + 1 });
    assert.equal(b2.status, 200);
    const j2 = await f.device("offline-journal", {
      entries: [{
        entry_id: "exit-otp-1",
        sequence: 1,
        entry_type: "EXIT",
        at: Date.now(),
        session: b2.body.session,
        employee_code: "NV001",
        otp_verified: true,
        auth_method: "OTP",
      }],
    });
    assert.equal(j2.status, 200);
    // Replaying same entry_id with altered otp_verified must fail with OFFLINE_JOURNAL_IDEMPOTENCY_CONFLICT
    const j2Tamper = await f.device("offline-journal", {
      entries: [{
        entry_id: "exit-otp-1",
        sequence: 1,
        entry_type: "EXIT",
        at: j2.body.entries[0].at,
        session: b2.body.session,
        employee_code: "NV001",
        otp_verified: false,
      }],
    });
    assert.equal(j2Tamper.status, 409);
    assert.equal(j2Tamper.body.error, "JOURNAL_ENTRY_CONFLICT");

    // 3. Offline exit WITHOUT OTP proof -> empty returned_by
    const b3 = await f.device("borrow", { employee_code: "NV001", expected_revision: b2.body.loan_rev + 1 });
    assert.equal(b3.status, 200);
    const j3 = await f.device("offline-journal", {
      entries: [{
        entry_id: "exit-no-proof-1",
        sequence: 2,
        entry_type: "EXIT",
        at: Date.now(),
        session: b3.body.session,
        employee_code: "NV001",
      }],
    });
    assert.equal(j3.status, 200);

    // 4. Open loan -> empty returned_by
    const b4 = await f.device("borrow", { employee_code: "NV001", expected_revision: b3.body.loan_rev + 1 });
    assert.equal(b4.status, 200);

    const sync = await f.admin("sync", { state_cursor: 0, archive_cursor: 0, archive_after_session: "" });
    assert.equal(sync.status, 200);
    const bySession = new Map(sync.body.archive.map((r) => [r.session, r]));
    assert.equal(bySession.get(b1.body.session).returned_by, "operator kích Launcher");
    assert.equal(bySession.get(b2.body.session).returned_by, "Picker nhập OTP");
    assert.equal(bySession.get(b3.body.session).returned_by, "");
    assert.equal(bySession.get(b4.body.session).returned_by, "");

    const returnEvents = sync.body.events.map((e) => e.event).filter((e) => e.returned === true);
    assert.equal(returnEvents.find((e) => e.session === b1.body.session).returned_by, "operator kích Launcher");
    assert.equal(returnEvents.find((e) => e.session === b2.body.session).returned_by, "Picker nhập OTP");
    assert.equal(returnEvents.find((e) => e.session === b3.body.session).returned_by, undefined);
  } finally {
    f.db.close();
  }
});

test("Pack1 M6: cd.cc.supra.inventory.beta is protected, policy/batch APPLY runs without DO-forbidden SAVEPOINT, and SFT preview/apply returns PDA x app status", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.device("sync", { launcher_version: "0.4.15" });
    const sftCert = "A".repeat(64); // uppercase to verify normalization
    const appsRes = await f.device("apps", {
      app_hash: "1".repeat(64),
      apps: [{ package_name: "com.supra.sft", label: "SFT", cert_hash: sftCert.toLowerCase(), version_name: "1.0", version_code: 1, system: false }],
    });
    assert.equal(appsRes.status, 200);

    // 1. cd.cc.supra.inventory.beta must be protected in both policy/batch and legacy policy
    const badBatch = await f.admin("policy/batch", {
      phase: "PREVIEW",
      targets: [{ device_key: f.key, rules: [], package_deny: ["cd.cc.supra.inventory.beta"] }],
    });
    assert.equal(badBatch.status, 400);
    assert.equal(badBatch.body.error_code, "PROTECTED_PACKAGE_DENY_FORBIDDEN");

    const badLegacy = await f.admin("policy", {
      device_key: f.key,
      package_name: "cd.cc.supra.inventory.beta",
      cert_hash: "b".repeat(64),
      allowed: false,
      expected_revision: 0,
    });
    assert.equal(badLegacy.status, 400);
    assert.equal(badLegacy.body.error_code, "PROTECTED_PACKAGE_DENY_FORBIDDEN");

    // 2. Enforce Cloudflare DO SQLite restriction: forbid raw SAVEPOINT/RELEASE/ROLLBACK SQL
    const origExec = f.state.storage.sql.exec.bind(f.state.storage.sql);
    f.state.storage.sql.exec = (query, ...args) => {
      if (/^\s*(SAVEPOINT|RELEASE|ROLLBACK\s+TO)\b/i.test(query)) {
        throw new Error("DO_SQLITE_FORBIDS_TRANSACTION_SQL");
      }
      return origExec(query, ...args);
    };

    // 3. SFT batch preview -> apply succeeds with app_results and idempotent retry
    const prev = await f.admin("policy/batch", {
      phase: "PREVIEW",
      targets: [{
        device_key: f.key,
        rules: [{ package_name: "com.supra.sft", cert_hash: sftCert, allowed: true }],
        package_deny: [],
        package_deny_remove: ["com.supra.sft"],
      }],
    });
    assert.equal(prev.status, 200);
    assert.equal(prev.body.results[0].status, "READY");
    assert.equal(prev.body.results[0].will_change, true);
    assert.equal(prev.body.results[0].app_results[0].package_name, "com.supra.sft");
    assert.equal(prev.body.results[0].app_results[0].status, "WILL_CHANGE");

    const apply = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      request_id: "sft-apply-1",
    });
    assert.equal(apply.status, 200);
    assert.equal(apply.body.results[0].status, "UPDATED");
    assert.equal(apply.body.summary.updated, 1);

    const retry = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      request_id: "sft-apply-1",
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.idempotent_replay, true);

    // Readback from device/sync and admin/sync confirms SFT rule is persisted and delivered
    const devReadback = await f.device("sync", { launcher_version: "0.4.15", policy_rev: -1 }, f.key, f.token);
    assert.equal(devReadback.status, 200);
    assert.ok(devReadback.body.policy.some((r) => r.package_name === "com.supra.sft" && r.cert_hash === sftCert.toLowerCase() && r.allowed === 1));
    const adminReadback = await f.admin("sync", { state_cursor: 0, policy_rev: -1 });
    assert.equal(adminReadback.status, 200);
    assert.equal(adminReadback.body.devices.find((d) => d.device_key === f.key).device_policy_revision, 1);
  } finally {
    f.db.close();
  }
});

test("Pack1 M6 rollback + app_results: fault after first write rolls back per-PDA completely, and app_results covers missing app, global/device deny, inherited allow, and protected package", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyC, credential_hash: f.hashC });
    await f.device("sync", { launcher_version: "0.4.15" }, f.key, f.token);
    await f.device("sync", { launcher_version: "0.4.15" }, f.keyC, f.tokenC);

    const cert = "a".repeat(64);
    await f.device("apps", {
      app_hash: "1".repeat(64),
      apps: [
        { package_name: "com.supra.sft", label: "SFT", cert_hash: cert, version_name: "1.0", version_code: 1, system: false },
        { package_name: "com.supra.inherited", label: "Inh", cert_hash: cert, version_name: "1.0", version_code: 1, system: false },
        { package_name: "com.supra.globalblocked", label: "Blk", cert_hash: cert, version_name: "1.0", version_code: 1, system: false },
        { package_name: "cd.cc.supra.inventory.beta", label: "Inv", cert_hash: cert, version_name: "1.0", version_code: 1, system: false },
      ],
    }, f.key, f.token);
    await f.device("apps", {
      app_hash: "2".repeat(64),
      apps: [{ package_name: "com.supra.sft", label: "SFT", cert_hash: cert, version_name: "1.0", version_code: 1, system: false }],
    }, f.keyC, f.tokenC);

    // Seed global inherited allow and global deny
    f.db.prepare("INSERT INTO pdam_policy VALUES('',?,?,1)").run("com.supra.inherited", cert);
    f.db.prepare("INSERT INTO pdam_package_deny VALUES('',?,?,?)").run("com.supra.globalblocked", Date.now(), "operator");

    // 1. Verify app_results matrix in PREVIEW
    const matrixPrev = await f.admin("policy/batch", {
      phase: "PREVIEW",
      targets: [{
        device_key: f.key,
        rules: [
          { package_name: "com.supra.inherited", cert_hash: cert, allowed: true },
          { package_name: "com.supra.globalblocked", cert_hash: cert, allowed: true },
          { package_name: "com.supra.missing", cert_hash: cert, allowed: true },
          { package_name: "cd.cc.supra.inventory.beta", cert_hash: cert, allowed: true },
        ],
        package_deny: ["com.supra.sft", "com.supra.notinstalled"],
      }],
    });
    assert.equal(matrixPrev.status, 200);
    const byPkg = new Map(matrixPrev.body.results[0].app_results.map((r) => [r.package_name, r]));
    assert.equal(byPkg.get("com.supra.inherited").status, "ALREADY_MATCHED");
    assert.equal(byPkg.get("com.supra.inherited").reason, "INHERITED_POLICY_MATCHED");
    assert.equal(byPkg.get("com.supra.inherited").rule_write, true);
    assert.equal(byPkg.get("com.supra.inherited").effective_changed, false);
    assert.equal(byPkg.get("com.supra.inherited").will_change, false);
    assert.equal(byPkg.get("com.supra.globalblocked").status, "CONFLICT");
    assert.equal(byPkg.get("com.supra.globalblocked").reason, "GLOBAL_PACKAGE_DENY");
    assert.equal(byPkg.get("com.supra.missing").status, "MISSING_APP");
    assert.equal(byPkg.get("cd.cc.supra.inventory.beta").status, "ALREADY_MATCHED");
    assert.equal(byPkg.get("cd.cc.supra.inventory.beta").reason, "PROTECTED_PACKAGE_ALWAYS_ALLOWED");
    // package_deny-only distinguishes missing app vs already-not-allowed
    assert.equal(byPkg.get("com.supra.notinstalled").status, "MISSING_APP");
    assert.equal(byPkg.get("com.supra.sft").status, "ALREADY_MATCHED");
    assert.equal(byPkg.get("com.supra.sft").reason, "ALREADY_NOT_ALLOWED");
    assert.equal(byPkg.get("com.supra.sft").rule_write, true);
    assert.equal(byPkg.get("com.supra.sft").effective_changed, false);

    // 2. Fault injection AFTER first write on key, while keyC succeeds
    const prev = await f.admin("policy/batch", {
      phase: "PREVIEW",
      targets: [
        { device_key: f.key, rules: [{ package_name: "com.supra.sft", cert_hash: cert, allowed: true }], package_deny: ["com.supra.bad"] },
        { device_key: f.keyC, rules: [{ package_name: "com.supra.sft", cert_hash: cert, allowed: true }] },
      ],
    });
    assert.equal(prev.status, 200);

    const origExec = f.state.storage.sql.exec.bind(f.state.storage.sql);
    let injected = false;
    f.state.storage.sql.exec = (query, ...args) => {
      if (/^\s*(SAVEPOINT|RELEASE|ROLLBACK\s+TO)\b/i.test(query)) {
        throw new Error("DO_SQLITE_FORBIDS_TRANSACTION_SQL");
      }
      // Fail AFTER pdam_policy & pdam_package_deny writes, during UPDATE pdam_device for f.key
      if (!injected && /UPDATE\s+pdam_device\s+SET\s+device_policy_revision/i.test(query) && args[2] === f.key) {
        injected = true;
        throw new Error("SIMULATED_MID_TARGET_FAILURE");
      }
      return origExec(query, ...args);
    };

    const applied = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      request_id: "m6-rollback-test-1",
    });
    f.state.storage.sql.exec = origExec;

    assert.equal(applied.status, 200);
    assert.equal(injected, true);
    assert.equal(applied.body.summary.failed, 1);
    assert.equal(applied.body.summary.updated, 1);
    assert.equal(applied.body.results.find((r) => r.device_key === f.key).status, "FAILED");
    assert.equal(applied.body.results.find((r) => r.device_key === f.keyC).status, "UPDATED");

    // Verify ZERO partial writes for failed f.key
    assert.equal(f.db.prepare("SELECT * FROM pdam_policy WHERE device_key=?").all(f.key).length, 0);
    assert.equal(f.db.prepare("SELECT * FROM pdam_package_deny WHERE device_key=?").all(f.key).length, 0);
    assert.equal(f.db.prepare("SELECT device_policy_revision FROM pdam_device WHERE device_key=?").get(f.key).device_policy_revision, 0);
    assert.equal(f.db.prepare("SELECT * FROM pdam_admin_audit WHERE device_key=? AND action='policy-batch'").all(f.key).length, 0);

    // Verify keyC succeeded cleanly
    assert.equal(f.db.prepare("SELECT * FROM pdam_policy WHERE device_key=?").all(f.keyC).length, 1);
    assert.equal(f.db.prepare("SELECT device_policy_revision FROM pdam_device WHERE device_key=?").get(f.keyC).device_policy_revision, 1);
    assert.equal(f.db.prepare("SELECT * FROM pdam_admin_audit WHERE device_key=? AND action='policy-batch'").all(f.keyC).length, 1);

    // Retry with same request_id returns exact cached response without re-running
    const retry = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      request_id: "m6-rollback-test-1",
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.idempotent_replay, true);
    assert.equal(retry.body.summary.failed, 1);
    assert.equal(retry.body.summary.updated, 1);
  } finally {
    f.db.close();
  }
});

test("Pack1 L10/L11: timed-lock returns target revisions, RECALL_LOAN ACK retry keeps execute_allowed=true, and RECALL_LOAN never enqueues Picker revoke", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB });
    await f.device("sync", { launcher_version: "0.4.15", timed_lock_v1: true });

    // L10: timed-lock returns exact revisions map
    const tl = await f.admin("timed-lock", { device_keys: [f.key], minutes: 15 });
    assert.equal(tl.status, 200);
    assert.equal(tl.body.revisions[f.key], 1);
    const unlock = await f.admin("timed-lock", { device_keys: [f.key], minutes: 0 });
    assert.equal(unlock.status, 200);
    assert.equal(unlock.body.revisions[f.key], 2);

    // L11: RECALL_LOAN lost-ACK retry + no Picker revoke + immediate re-borrow on PDA B
    const b1 = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(b1.status, 200);
    await f.device("session-bind", {
      loan_session_id: b1.body.session,
      android_session_device_id: "pda-dev-a",
      android_session_generation: 1,
    });
    const cmd = await f.admin("command-send", {
      device_key: f.key,
      command_type: "RECALL_LOAN",
      reason: "recall without picker logout",
      expected_loan_session_id: b1.body.session,
      expected_revision: b1.body.loan_rev,
    });
    const cid = cmd.body.command.command_id;
    await f.device("sync", { launcher_version: "0.4.15" });

    // First ACK succeeds -> state=ACKED
    const ack1 = await f.device("command-ack", {
      command_id: cid,
      stage: "ACK",
      observed_loan_session_id: b1.body.session,
      observed_revision: b1.body.loan_rev,
    });
    assert.equal(ack1.status, 200);
    assert.equal(ack1.body.execute_allowed, true);

    // Retry ACK after lost network response -> still execute_allowed=true!
    const ackRetry = await f.device("command-ack", {
      command_id: cid,
      stage: "ACK",
      observed_loan_session_id: b1.body.session,
      observed_revision: b1.body.loan_rev,
    });
    assert.equal(ackRetry.status, 200);
    assert.equal(ackRetry.body.duplicate, true);
    assert.equal(ackRetry.body.execute_allowed, true);

    // RESULT closes loan
    const res = await f.device("command-ack", {
      command_id: cid,
      stage: "RESULT",
      outcome: "EXECUTED",
      observed_loan_session_id: b1.body.session,
      observed_revision: b1.body.loan_rev,
    });
    assert.equal(res.status, 200);

    // PACK8 Owner B2 supersedes Pack1 L11: RECALL_LOAN EXECUTED now enqueues Picker revoke in pdam_picker_revoke_outbox.
    const outbox = f.db.prepare("SELECT * FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(b1.body.session);
    assert.ok(outbox, "RECALL_LOAN EXECUTED must enqueue Picker revoke under PACK8 Owner B2");
    assert.equal(outbox.status, "PENDING");

    // NV001 can immediately borrow PDA B
    const bOther = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(bOther.status, 200);
  } finally {
    f.db.close();
  }
});

test("Pack1 L7: notice fallback_notified stays distinct from overlay displayed, supports fallback->overlay->dismiss and fallback->dismiss", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB });

    const msgId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const sent = await f.admin("notice-send", {
      message_id: msgId,
      device_keys: [f.key, f.keyB],
      text: "Kiểm tra thông báo L7",
      ttl_minutes: 30,
    });
    assert.equal(sent.status, 200);

    // Deliver via sync to both devices
    const syncA = await f.device("sync", { notice_v1: true }, f.key, f.token);
    const syncB = await f.device("sync", { notice_v1: true }, f.keyB, f.tokenB);
    assert.equal(syncA.body.notices.length, 1);
    assert.equal(syncB.body.notices.length, 1);

    // Device A: fallback_notified first -> status is fallback_notified (NOT displayed!)
    const fbA = await f.device("notice-ack", { message_id: msgId, stage: "fallback_notified" }, f.key, f.token);
    assert.equal(fbA.status, 200);
    assert.equal(fbA.body.status, "fallback_notified");

    // Device B: fallback_notified then directly dismissed (from notification action)
    const fbB = await f.device("notice-ack", { message_id: msgId, stage: "fallback_notified" }, f.keyB, f.tokenB);
    assert.equal(fbB.status, 200);
    assert.equal(fbB.body.status, "fallback_notified");

    let status = await f.admin("notice-status", { message_id: msgId });
    assert.equal(status.body.targets.find((t) => t.device_key === f.key).status, "fallback_notified");
    assert.equal(status.body.targets.find((t) => t.device_key === f.key).displayed_at, 0);
    assert.ok(status.body.targets.find((t) => t.device_key === f.key).fallback_notified_at > 0);

    // Device A: later overlay shown -> transitions to displayed; late fallback_notified stays displayed
    const dispA = await f.device("notice-ack", { message_id: msgId, stage: "displayed" }, f.key, f.token);
    assert.equal(dispA.status, 200);
    assert.equal(dispA.body.status, "displayed");
    const lateFbA = await f.device("notice-ack", { message_id: msgId, stage: "fallback_notified" }, f.key, f.token);
    assert.equal(lateFbA.status, 200);
    assert.equal(lateFbA.body.status, "displayed");

    // Device B: dismiss directly from fallback notification without ever showing overlay
    const dismB = await f.device("notice-ack", { message_id: msgId, stage: "dismissed" }, f.keyB, f.tokenB);
    assert.equal(dismB.status, 200);
    assert.equal(dismB.body.status, "dismissed");

    // Device A: dismiss from overlay
    const dismA = await f.device("notice-ack", { message_id: msgId, stage: "dismissed" }, f.key, f.token);
    assert.equal(dismA.status, 200);
    assert.equal(dismA.body.status, "dismissed");

    status = await f.admin("notice-status", { message_id: msgId });
    const tA = status.body.targets.find((t) => t.device_key === f.key);
    const tB = status.body.targets.find((t) => t.device_key === f.keyB);
    assert.equal(tA.status, "dismissed");
    assert.ok(tA.displayed_at > 0 && tA.fallback_notified_at > 0 && tA.dismissed_at > 0);
    assert.equal(tB.status, "dismissed");
    assert.equal(tB.displayed_at, 0, "dismissing from fallback notification must not fabricate displayed_at");
    assert.ok(tB.fallback_notified_at > 0 && tB.dismissed_at > 0);
  } finally {
    f.db.close();
  }
});

test("Pack1 L10/L11 compat: EXE 1.0.18 SECURITY_LOCK rejected before APK 0.4.14, lost-RESULT replay is idempotent, and asset/update RECALL_LOAN still enqueues Picker revoke", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyC, credential_hash: f.hashC });

    // 1. L10 trio: EXE 1.0.18 sends SECURITY_LOCK or LOCK_DEVICE (single or batch) targeting APK 0.4.14 -> rejected with 409 PERMANENT_LOCK_DISABLED
    for (const body of [
      { device_key: f.key, command_type: "SECURITY_LOCK", reason: "legacy EXE 1.0.18 sec", idempotency_key: "exe1018-sec-1" },
      { device_key: f.key, command_type: "LOCK_DEVICE", reason: "legacy EXE 1.0.18 lock", idempotency_key: "exe1018-lock-1" },
      { device_key: f.key, reason: "legacy EXE 1.0.18 default", idempotency_key: "exe1018-def-1" },
    ]) {
      const singleLock = await f.admin("command-send", body);
      assert.equal(singleLock.status, 409);
      assert.equal(singleLock.body.error, "PERMANENT_LOCK_DISABLED");
    }

    for (const lockMode of ["SECURITY_LOCK", "CONDITIONAL", ""]) {
      const batchLock = await f.admin("batch", {
        operation: "lock",
        device_keys: [f.key],
        ...(lockMode ? { lock_mode: lockMode } : {}),
        reason: "legacy EXE 1.0.18 batch",
      });
      assert.equal(batchLock.status, 200);
      assert.equal(batchLock.body.success_count, 0);
      assert.equal(batchLock.body.failure_count, 1);
      assert.equal(batchLock.body.results[0].error, "PERMANENT_LOCK_DISABLED");
    }

    // Pre-existing pending LOCK_DEVICE / SECURITY_LOCK rows from older backend are settled to SUPERSEDED/PERMANENT_LOCK_DISABLED, audited, never delivered to APK 0.4.14, and stale ACK/RESULT returns execute_allowed=false.
    const legacyQueued = "44444444-4444-4444-8444-444444444441";
    const legacySent = "44444444-4444-4444-8444-444444444442";
    const legacyAcked = "44444444-4444-4444-8444-444444444443";
    const ins = f.db.prepare("INSERT INTO pdam_command(command_id,device_key,command_type,state,actor,reason,expected_loan_session_id,expected_revision,lock_mode,payload_json,created_at,expires_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
    ins.run(legacyQueued, f.key, "LOCK_DEVICE", "QUEUED", "legacy-op", "old queued lock", "", 0, "CONDITIONAL", "{}", Date.now(), Date.now() + 3600_000, "old-q-1");
    ins.run(legacySent, f.key, "SECURITY_LOCK", "SENT", "legacy-op", "old sent sec lock", "", -1, "SECURITY_LOCK", "{}", Date.now(), Date.now() + 3600_000, "old-s-1");
    ins.run(legacyAcked, f.key, "LOCK_DEVICE", "ACKED", "legacy-op", "old acked lock", "", 0, "CONDITIONAL", "{}", Date.now(), Date.now() + 3600_000, "old-a-1");

    // APK 0.4.14 sees zero permanent lock commands on sync and commands
    const devSync0414 = await f.device("sync", { launcher_version: "0.4.14", timed_lock_v1: true }, f.key, f.token);
    assert.equal(devSync0414.body.commands.length, 0);
    const devCmds0414 = await f.device("commands", {}, f.key, f.token);
    assert.equal(devCmds0414.body.commands.length, 0);
    for (const cid of [legacyQueued, legacySent, legacyAcked]) {
      const st = await f.admin("command-status", { command_id: cid });
      assert.equal(st.body.command.state, "SUPERSEDED");
      assert.equal(st.body.command.error_code, "PERMANENT_LOCK_DISABLED");
    }
    const auditDisable = f.db.prepare("SELECT count(*) n FROM pdam_admin_audit WHERE action='permanent-lock-disabled' AND device_key=?").get(f.key).n;
    assert.equal(auditDisable, 3);
    // Stale APK 0.4.14 ACK/RESULT on disabled command is denied execution without locking
    const staleAck = await f.device("command-ack", { command_id: legacySent, stage: "ACK" }, f.key, f.token);
    assert.equal(staleAck.status, 200);
    assert.equal(staleAck.body.execute_allowed, false);
    assert.equal(staleAck.body.error_code, "PERMANENT_LOCK_DISABLED");
    const staleRes = await f.device("command-ack", { command_id: legacyAcked, stage: "RESULT", outcome: "EXECUTED", lock_level: "FULL_DO", observed_loan_session_id: "", observed_revision: 0 }, f.key, f.token);
    assert.equal(staleRes.status, 200);
    assert.equal(staleRes.body.execute_allowed, false);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device_lock WHERE device_key=?").get(f.key).n, 0);

    // Timed lock 1..60m and unlock (0m) still work cleanly on 0.4.14
    const tl = await f.admin("timed-lock", { device_keys: [f.key], minutes: 20 });
    assert.equal(tl.status, 200);
    assert.equal(tl.body.revisions[f.key], 1);
    const tlSync = await f.device("sync", { launcher_version: "0.4.14", timed_lock_v1: true, timed_lock_received: 1, timed_lock_applied: 1 }, f.key, f.token);
    assert.equal(tlSync.body.timed_lock.revision, 1);
    const ul = await f.admin("timed-lock", { device_keys: [f.key], minutes: 0 });
    assert.equal(ul.status, 200);
    assert.equal(ul.body.revisions[f.key], 2);

    // 2. L11: server committed RESULT but client lost response -> replay RESULT returns duplicate=true, state=EXECUTED; NV002 can borrow PDA A
    const b1 = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.key, f.token);
    assert.equal(b1.status, 200);
    const cmd = await f.admin("command-send", {
      device_key: f.key,
      command_type: "RECALL_LOAN",
      reason: "exit test",
      expected_loan_session_id: b1.body.session,
      expected_revision: b1.body.loan_rev,
    });
    const cid = cmd.body.command.command_id;
    await f.device("sync", { launcher_version: "0.4.15" }, f.key, f.token);
    await f.device("command-ack", { command_id: cid, stage: "ACK", observed_loan_session_id: b1.body.session, observed_revision: b1.body.loan_rev }, f.key, f.token);
    const res1 = await f.device("command-ack", { command_id: cid, stage: "RESULT", outcome: "EXECUTED", observed_loan_session_id: b1.body.session, observed_revision: b1.body.loan_rev }, f.key, f.token);
    assert.equal(res1.status, 200);
    assert.equal(res1.body.state, "EXECUTED");
    // Client lost response, replays exact RESULT after reconnect (even though command is no longer in pending commands!)
    const afterSync = await f.device("sync", { launcher_version: "0.4.15" }, f.key, f.token);
    assert.equal(afterSync.body.commands.length, 0);
    const resReplay = await f.device("command-ack", { command_id: cid, stage: "RESULT", outcome: "EXECUTED", observed_loan_session_id: b1.body.session, observed_revision: b1.body.loan_rev }, f.key, f.token);
    assert.equal(resReplay.status, 200);
    assert.equal(resReplay.body.duplicate, true);
    assert.equal(resReplay.body.state, "EXECUTED");
    // MNV B (NV002) borrows old PDA A without interference
    const b2 = await f.device("borrow", { employee_code: "NV002", expected_revision: b1.body.loan_rev + 1 }, f.key, f.token);
    assert.equal(b2.status, 200);

    // 3. L11 scope: asset/update marking a borrowed PDA as DAMAGED_AT_DC STILL enqueues Picker revoke!
    const bC = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.keyC, f.tokenC);
    assert.equal(bC.status, 200);
    await f.device("session-bind", {
      loan_session_id: bC.body.session,
      android_session_device_id: "pda-dev-a",
      android_session_generation: 1,
    }, f.keyC, f.tokenC);
    const dmg = await f.admin("asset/update", {
      serial: "SYNTHETIC-C",
      request_id: "asset-dmg-revoke-1",
      expected_asset_revision: 1,
      asset_state: "DAMAGED_AT_DC",
      physical_state: "DAMAGED",
    });
    assert.equal(dmg.status, 200);
    const outboxC = f.db.prepare("SELECT * FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(bC.body.session);
    assert.ok(outboxC, "asset/update DAMAGED_AT_DC must still enqueue Picker revoke");
  } finally {
    f.db.close();
  }
});

test("Pack2 A: dotted/role-prefixed employee codes, multi-MNV same PDA, same MNV two PDAs, revision retry, and redacted 400 audit", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB });

    // Add active user with a dot in employee_code (valid per hr-sync.ts)
    f.db.prepare("INSERT INTO users(user_id,employee_code,display_name,contractor_name,role,status) VALUES(?,?,?,?,?,?)")
      .run("picker:nv.100", "nv.100", "Nguyen Van Dot", "SUPRA", "PICKER", "ACTIVE");

    // Directory sync includes dotted employee_code
    const dirSync = await f.device("sync", { employee_directory: true });
    assert.equal(dirSync.status, 200);
    assert.ok(dirSync.body.employee_codes.includes("nv.100"), "employee_codes must include dotted code nv.100");

    // 1. Invalid code returns 400 with structured error_code and redacted audit (no raw employee code)
    const bad = await f.device("borrow", { employee_code: "bad code!", expected_revision: 0 });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error_code, "INVALID_EMPLOYEE_CODE");
    assert.equal(bad.body.current_loan_revision, 0);
    const badAudit = f.db.prepare("SELECT detail_json, reason FROM pdam_admin_audit WHERE device_key=? AND action='borrow-rejected' ORDER BY at DESC LIMIT 1").get(f.key);
    assert.equal(badAudit.reason, "INVALID_EMPLOYEE_CODE");
    assert.ok(!badAudit.detail_json.includes("bad code!"), "audit must not store raw employee input");

    // 2. Dotted MNV borrow succeeds on PDA A
    const bDot = await f.device("borrow", { employee_code: "nv.100", expected_revision: 0 });
    assert.equal(bDot.status, 200);
    assert.equal(bDot.body.employee_code, "nv.100");

    // 3. Same MNV on PDA B blocked with EMPLOYEE_LIMIT_REACHED (limit=1)
    const limitHit = await f.device("borrow", { employee_code: "nv.100", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(limitHit.status, 409);
    assert.equal(limitHit.body.error_code, "EMPLOYEE_LIMIT_REACHED");

    // 4. Return PDA A, then borrow with role-prefixed lookup picker:nv.100 after stale expected_revision -> 409 LOAN_REVISION_CONFLICT -> retry once succeeds
    const stateRev = f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev;
    const ret = await f.admin("force-return", { device_key: f.key, reason: "test return", idempotency_key: "pack2a-ret-1", expected_revision: stateRev });
    assert.equal(ret.status, 200);
    const stale = await f.device("borrow", { employee_code: "picker:nv.100", expected_revision: 0 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error_code, "LOAN_REVISION_CONFLICT");
    assert.equal(stale.body.current_loan_revision, ret.body.loan_rev);
    const retryOk = await f.device("borrow", { employee_code: "picker:nv.100", expected_revision: stale.body.current_loan_revision });
    assert.equal(retryOk.status, 200);
    assert.equal(retryOk.body.employee_code, "nv.100");
    assert.equal(retryOk.body.loan_rev, ret.body.loan_rev + 1);

    // 5. Multiple numeric MNVs (e.g. 100, 200) on same PDA + lost response reconciliation -> no duplicate loan
    f.db.prepare("INSERT INTO users(user_id,employee_code,display_name,contractor_name,role,status) VALUES(?,?,?,?,?,?)")
      .run("picker:100", "100", "Numeric 100", "SUPRA", "PICKER", "ACTIVE");
    f.db.prepare("INSERT INTO users(user_id,employee_code,display_name,contractor_name,role,status) VALUES(?,?,?,?,?,?)")
      .run("picker:200", "200", "Numeric 200", "SUPRA", "PICKER", "ACTIVE");
    const stRev2 = f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev;
    const ret2 = await f.admin("force-return", { device_key: f.key, reason: "clear before numeric", idempotency_key: "pack2a-ret-2", expected_revision: stRev2 });
    assert.equal(ret2.status, 200);
    const b100 = await f.device("borrow", { employee_code: "100", expected_revision: ret2.body.loan_rev });
    assert.equal(b100.status, 200);
    assert.equal(b100.body.employee_code, "100");
    // Simulated lost response: second borrow attempt with old expected_revision must NOT create a duplicate loan
    const dup100 = await f.device("borrow", { employee_code: "100", expected_revision: ret2.body.loan_rev });
    assert.equal(dup100.status, 409);
    const afterSync = await f.device("sync", {});
    assert.equal(afterSync.body.session, b100.body.session);
    assert.equal(afterSync.body.employee_code, "100");
    // Another valid numeric MNV (200) cannot overwrite active loan of 100 on same PDA
    const b200WhileBusy = await f.device("borrow", { employee_code: "200", expected_revision: b100.body.loan_rev });
    assert.equal(b200WhileBusy.status, 409);
    assert.equal(b200WhileBusy.body.error_code, "PDA_ALREADY_BORROWED");
  } finally {
    f.db.close();
  }
});

test("Pack2 C: normal delete vs emergency revoke, manual tombstone/re-add/CAS/post-merge replay, journal preservation, and two-Manager sync", async () => {
  const f = createFixture();
  try {
    // Register OWNER + two Managers (M1 & M2)
    f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Owner Test','ACTIVE','ROOT','owner-c')");
    const baseAuth = await f.call("auth", "create", {}, { "x-pdam-actor": "owner-c" });
    await f.call("admin", "register", { client_id: "11111111-1111-4111-8111-111111111111", history_cursor: 0 }, { "x-pdam-actor": "owner-c" });
    const fkC = await f.call("admin", "fleet-key", { client_id: "11111111-1111-4111-8111-111111111111" }, { "x-pdam-actor": "owner-c" });
    const seedC = createHmac("sha256", Buffer.from(fkC.body.secret, "hex")).update("SUPRA-PDA-AUTHENTICATOR-FLEET-V1").digest();
    const bufC = Buffer.alloc(8); bufC.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
    const macC = createHmac("sha1", seedC).update(bufC).digest();
    const oC = macC[macC.length - 1] & 15;
    const codeC = String((((macC[oC] & 127) << 24) | ((macC[oC + 1] & 255) << 16) | ((macC[oC + 2] & 255) << 8) | (macC[oC + 3] & 255)) % 1000000).padStart(6, "0");
    const authRes = await f.call("auth", "business-proof", { token: baseAuth.body.token, code: codeC }, { "x-pdam-actor": "owner-c" });
    const ownerHash = createHash("sha256").update(authRes.body.token).digest("hex");
    const m1Id = "11111111-1111-4111-8111-111111111111";
    const m1 = (op, body = {}, h = ownerHash) => f.call("admin", op, { client_id: m1Id, ...body }, { "x-pdam-actor": "owner-c", "x-pdam-maintenance-auth": h });
    const m2Id = "22222222-2222-4222-8222-222222222222";
    const m2 = (op, body = {}) => f.call("admin", op, { client_id: m2Id, ...body }, { "x-pdam-actor": "owner-c", "x-pdam-maintenance-auth": ownerHash });
    await m1("register");
    await m2("register");

    // --- 1. Manual asset: add -> sync M1 & M2 -> stale CAS rejected -> delete -> M2 gets tombstone -> re-add same serial ---
    const add1 = await m1("add-asset", { serial: "MANC001", condition_state: "DAMAGED", asset_state: "DAMAGED_AT_DC", exterior: "GOOD", model: "DT50", note: "broken" });
    assert.equal(add1.status, 200);
    const s1 = await m1("sync", { state_cursor: 0, delete_v1: true });
    const s2Before = await m2("sync", { state_cursor: 0, delete_v1: true });
    const manRow = s1.body.devices.find((d) => d.serial === "MANC001");
    assert.ok(manRow && manRow.manual_asset_only === true);
    assert.ok(s2Before.body.devices.some((d) => d.device_key === manRow.device_key));

    // Stale expected_revision on manual delete -> 409 PDA_STATE_CHANGED
    const badCas = await m1("delete-device", { device_key: manRow.device_key, serial: "MANC001", expected_revision: manRow.state_rev - 1 });
    assert.equal(badCas.status, 409);
    assert.equal(badCas.body.error, "PDA_STATE_CHANGED");

    // Non-OWNER -> 403 AUTH_DENIED
    const noOwner = await m1("delete-device", { device_key: manRow.device_key, serial: "MANC001", expected_revision: manRow.state_rev }, "");
    assert.equal(noOwner.status, 403);

    // Valid manual delete with idempotency_key
    const delMan = await m1("delete-device", {
      device_key: manRow.device_key,
      serial: "MANC001",
      expected_revision: manRow.state_rev,
      idempotency_key: "pack2c-del-man-1",
    });
    assert.equal(delMan.status, 200);
    assert.equal(delMan.body.deleted, true);
    assert.equal(delMan.body.manual_asset, true);
    assert.ok(delMan.body.delete_revision > manRow.state_rev);

    // Idempotent retry after lost response returns exact same delete_revision
    const delManRetry = await m1("delete-device", {
      device_key: manRow.device_key,
      serial: "MANC001",
      expected_revision: manRow.state_rev,
      idempotency_key: "pack2c-del-man-1",
    });
    assert.equal(delManRetry.status, 200);
    assert.equal(delManRetry.body.delete_revision, delMan.body.delete_revision);

    // D2: Manager #2 incremental sync MUST receive exact 3-key tombstone for deleted manual asset!
    const s2After = await m2("sync", { state_cursor: s2Before.body.state_cursor, delete_v1: true });
    const tomb = s2After.body.devices.find((d) => d.device_key === manRow.device_key);
    assert.deepEqual(tomb, { device_key: manRow.device_key, state_rev: delMan.body.delete_revision, deleted: true });

    // D3: Re-add same serial MANC001 -> gets fresh snapshot_key, active again!
    const reAdd = await m1("add-asset", { serial: "MANC001", condition_state: "INTACT", asset_state: "AVAILABLE", exterior: "GOOD", model: "DT50", note: "re-added" });
    assert.equal(reAdd.status, 200);
    const s2ReAdd = await m2("sync", { state_cursor: s2After.body.state_cursor, delete_v1: true });
    const reAddedRow = s2ReAdd.body.devices.find((d) => d.serial === "MANC001");
    assert.ok(reAddedRow && reAddedRow.manual_asset_only === true);
    assert.notEqual(reAddedRow.device_key, manRow.device_key, "re-added manual asset must get fresh snapshot_key");

    // Replay of OLD delete targeting old snapshot_key fails cleanly (never deletes re-added asset!)
    const oldReplay = await m1("delete-device", { device_key: manRow.device_key, serial: "MANC001", expected_revision: manRow.state_rev });
    assert.equal(oldReplay.status, 404);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_manual_asset WHERE serial='MANC001'").get().n, 1);

    // --- 2. Manual -> enrolled merge -> replay old manual delete rejected ---
    await m1("enroll", { device_key: f.key, credential_hash: f.hash }); // serial SYNTHETIC-A
    const addMerge = await m1("add-asset", { serial: "SYNTHETIC-B", condition_state: "INTACT", asset_state: "AVAILABLE", exterior: "GOOD", model: "DT50", note: "" });
    assert.equal(addMerge.status, 200);
    const mergeSerial = addMerge.body.asset.serial;
    const beforeMergeSync = await m1("sync", { state_cursor: 0, delete_v1: true });
    const projB = beforeMergeSync.body.devices.find((d) => d.serial === mergeSerial);
    assert.ok(projB, "manual projection for SYNTHETIC-B should exist before merge");
    await m1("enroll", { device_key: f.keyB, credential_hash: f.hashB }); // merges SYNTHETIC-B
    // pdam_asset now bound to f.keyB
    assert.equal(f.db.prepare("SELECT device_key FROM pdam_asset WHERE serial=?").get(mergeSerial).device_key, f.keyB);
    // Replay old manual delete after merge -> 409 PDA_STATE_CHANGED
    const mergeReplay = await m1("delete-device", { device_key: projB.device_key, serial: mergeSerial, expected_revision: projB.state_rev });
    assert.equal(mergeReplay.status, 409);
    assert.equal(mergeReplay.body.error, "PDA_STATE_CHANGED");

    // --- 3. Enrolled PDA: offline normal delete rejected -> online safe normal delete succeeds -> physical asset retained ---
    const revA1 = f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev;
    // Device A has not synced yet -> offline / no delete_cap -> normal delete rejected
    const offDel = await m1("delete-device", { device_key: f.key, serial: "SYNTHETIC-A", expected_revision: revA1 });
    assert.equal(offDel.status, 409);
    assert.equal(offDel.body.error, "PDA_OFFLINE_REQUIRES_EMERGENCY");

    // Device A syncs with delete_v1=true -> normal delete issues safe-delete request (never deletes on Online flag alone)
    await f.device("sync", { delete_v1: true });
    const revA2 = f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev;
    // soft-delete without recall/emergency intent is blocked
    const softNoIntent = await m1("soft-delete", { device_key: f.key, expected_revision: revA2, reason: "bypass try", idempotency_key: "pack2c-soft-noid-1" });
    assert.equal(softNoIntent.status, 409);
    assert.equal(softNoIntent.body.error, "EMERGENCY_INTENT_REQUIRED");

    const normDel = await m1("delete-device", { device_key: f.key, serial: "SYNTHETIC-A", expected_revision: revA2, idempotency_key: "pack2c-norm-a-1" });
    assert.equal(normDel.status, 200);
    assert.equal(normDel.body.deleted, false);
    assert.equal(normDel.body.pending, true);
    assert.equal(normDel.body.delete_pending, true);
    assert.equal(normDel.body.mode, "normal");
    assert.equal(normDel.body.server_revoked, false);
    assert.equal(normDel.body.device_acknowledged, false);
    // Device A still registered while waiting for PDA ACK (e.g. if PDA went offline right after heartbeat)
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device WHERE device_key=?").get(f.key).n, 1);

    // If PDA reports unsent local journal/offline loan (reapproval_local_idle=false), delete request is cancelled safely
    const cancelSync = await f.device("sync", { reapproval_v1: true, delete_v1: true, reapproval_local_idle: false });
    assert.equal(cancelSync.status, 200);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_delete_request WHERE device_key=?").get(f.key).n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device WHERE device_key=?").get(f.key).n, 1);

    // Re-issue normal delete and confirm from PDA with exact revision + local idle ACK -> finalized with device_acknowledged=true
    const revA3 = f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev;
    const normDel2 = await m1("delete-device", { device_key: f.key, serial: "SYNTHETIC-A", expected_revision: revA3, idempotency_key: "pack2c-norm-a-2" });
    assert.equal(normDel2.status, 200);
    assert.equal(normDel2.body.pending, true);
    const ackDel = await f.device("sync", {
      reapproval_v1: true,
      delete_v1: true,
      reapproval_ack: normDel2.body.revision,
      reapproval_local_idle: true,
      delete_local_idle: true,
    });
    assert.equal(ackDel.status, 200);
    assert.equal(ackDel.body.deleted, true);
    assert.equal(ackDel.body.server_revoked, true);
    assert.equal(ackDel.body.device_acknowledged, true);
    // Physical asset retained with device_key cleared
    const retainedA = f.db.prepare("SELECT device_key, asset_state FROM pdam_asset WHERE serial='SYNTHETIC-A'").get();
    assert.equal(retainedA.device_key, "");
    assert.equal(retainedA.asset_state, "AVAILABLE");

    // --- 4. Enrolled PDA with active loan: normal delete & soft-delete rejected, emergency revoke succeeds, replay across new client_id succeeds ---
    await f.device("sync", { delete_v1: true }, f.keyB, f.tokenB);
    const loanB = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(loanB.status, 200);
    const revB = f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.keyB).state_rev;
    const normBorrowed = await m1("delete-device", { device_key: f.keyB, serial: "SYNTHETIC-B", expected_revision: revB });
    assert.equal(normBorrowed.status, 409);
    assert.equal(normBorrowed.body.error, "ACTIVE_LOAN");
    const softBorrowed = await m1("soft-delete", { device_key: f.keyB, expected_revision: revB, reason: "try bypass", idempotency_key: "pack2c-soft-loan-1" });
    assert.equal(softBorrowed.status, 409);
    assert.equal(softBorrowed.body.error, "ACTIVE_LOAN");

    const emergPayload = {
      device_key: f.keyB,
      serial: "SYNTHETIC-B",
      expected_revision: revB,
      mode: "emergency",
      reason: "PDA thất lạc ngoài kho",
      idempotency_key: "pack2c-emerg-b-1",
    };
    const emergB = await m1("delete-device", emergPayload);
    assert.equal(emergB.status, 200);
    assert.equal(emergB.body.deleted, true);
    assert.equal(emergB.body.mode, "emergency");
    assert.equal(emergB.body.server_revoked, true);
    assert.equal(emergB.body.device_acknowledged, false);
    // Replay from a different client_id (simulated Manager crash/restart) succeeds idempotently
    const emergBReplayNewClient = await m2("delete-device", emergPayload);
    assert.equal(emergBReplayNewClient.status, 200);
    assert.equal(emergBReplayNewClient.body.delete_revision, emergB.body.delete_revision);
    // Old credential revoked, no Picker revoke enqueued by MNV
    assert.equal((await f.device("sync", { delete_v1: true }, f.keyB, f.tokenB)).body.error, "PDA_CREDENTIAL_REVOKED");
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox").get().n, 0);
  } finally {
    f.db.close();
  }
});

test("Pack2 D: mixed batch delete (manual + enrolled + emergency), mid-batch failure, crash retry idempotency, re-added serial safety, expired auth, and 101+ sync", async () => {
  const f = createFixture();
  try {
    f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Owner Batch','ACTIVE','ROOT','owner-d')");
    const baseAuthD = await f.call("auth", "create", {}, { "x-pdam-actor": "owner-d" });
    await f.call("admin", "register", { client_id: "11111111-1111-4111-8111-111111111111", history_cursor: 0 }, { "x-pdam-actor": "owner-d" });
    const fkD = await f.call("admin", "fleet-key", { client_id: "11111111-1111-4111-8111-111111111111" }, { "x-pdam-actor": "owner-d" });
    const seedD = createHmac("sha256", Buffer.from(fkD.body.secret, "hex")).update("SUPRA-PDA-AUTHENTICATOR-FLEET-V1").digest();
    const bufD = Buffer.alloc(8); bufD.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
    const macD = createHmac("sha1", seedD).update(bufD).digest();
    const oD = macD[macD.length - 1] & 15;
    const codeD = String((((macD[oD] & 127) << 24) | ((macD[oD + 1] & 255) << 16) | ((macD[oD + 2] & 255) << 8) | (macD[oD + 3] & 255)) % 1000000).padStart(6, "0");
    const authRes = await f.call("auth", "business-proof", { token: baseAuthD.body.token, code: codeD }, { "x-pdam-actor": "owner-d" });
    const ownerHash = createHash("sha256").update(authRes.body.token).digest("hex");
    const m1Id = "11111111-1111-4111-8111-111111111111";
    const m2Id = "22222222-2222-4222-8222-222222222222";
    const m1 = (op, body = {}, h = ownerHash) => f.call("admin", op, { client_id: m1Id, ...body }, { "x-pdam-actor": "owner-d", "x-pdam-maintenance-auth": h });
    const m2 = (op, body = {}) => f.call("admin", op, { client_id: m2Id, ...body }, { "x-pdam-actor": "owner-d", "x-pdam-maintenance-auth": ownerHash });
    await m1("register");
    await m2("register");

    // Seed mixed batch targets:
    // Item 1: Manual asset (eligible normal)
    await m1("add-asset", { serial: "BATCHM01", condition_state: "INTACT", asset_state: "AVAILABLE", exterior: "GOOD", model: "DT50", note: "" });
    // Item 2: Enrolled PDA A (online & idle -> eligible normal, but we will send stale revision mid-batch!)
    await m1("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.device("sync", { delete_v1: true });
    // Item 3: Enrolled PDA B (active loan -> requires emergency)
    await m1("enroll", { device_key: f.keyB, credential_hash: f.hashB });
    await f.device("sync", { delete_v1: true }, f.keyB, f.tokenB);
    await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.keyB, f.tokenB);

    const beforeM2 = await m2("sync", { state_cursor: 0, delete_v1: true });
    const manItem = beforeM2.body.devices.find((d) => d.serial === "BATCHM01");
    const pdaA = beforeM2.body.devices.find((d) => d.device_key === f.key);
    const pdaB = beforeM2.body.devices.find((d) => d.device_key === f.keyB);

    const batchId = "pack2d-batch-0001";
    const batchPlan = [
      { device_key: manItem.device_key, serial: "BATCHM01", expected_revision: manItem.state_rev, mode: "normal", reason: "" },
      { device_key: pdaA.device_key, serial: pdaA.serial, expected_revision: pdaA.state_rev - 1, mode: "normal", reason: "" }, // intentional stale CAS mid-batch
      { device_key: pdaB.device_key, serial: pdaB.serial, expected_revision: pdaB.state_rev, mode: "emergency", reason: "Thu hồi lô máy hỏng" },
    ];

    // Execute batch using single OWNER auth session and deterministic per-item idempotency keys
    const runBatch = async (authH = ownerHash) => {
      const results = [];
      for (const item of batchPlan) {
        const res = await m1("delete-device", {
          ...item,
          idempotency_key: `delbatch:${batchId}:${item.device_key}`.slice(0, 128),
        }, authH);
        results.push(res);
      }
      return results;
    };

    const run1 = await runBatch();
    assert.equal(run1[0].status, 200);
    assert.equal(run1[0].body.deleted, true);
    assert.equal(run1[1].status, 409); // Mid-batch CAS failure does NOT abort item #3!
    assert.equal(run1[1].body.error, "PDA_STATE_CHANGED");
    assert.equal(run1[2].status, 200);
    assert.equal(run1[2].body.deleted, true);
    assert.equal(run1[2].body.mode, "emergency");

    // Audit count is strictly 1 for item 1 and 1 for item 3 (0 for failed item 2)
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_admin_audit WHERE action='delete-device'").get().n, 2);

    // Re-add BATCHM01 before retrying the crashed batch -> retry must NOT delete the re-added serial!
    await m1("add-asset", { serial: "BATCHM01", condition_state: "INTACT", asset_state: "AVAILABLE", exterior: "GOOD", model: "DT50", note: "re-added" });
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_manual_asset WHERE serial='BATCHM01'").get().n, 1);

    // Retry exact same batchId after simulated crash -> items 1 & 3 replay idempotently, ZERO duplicate audit, re-added BATCHM01 untouched!
    const run2 = await runBatch();
    assert.equal(run2[0].status, 200);
    assert.equal(run2[0].body.delete_revision, run1[0].body.delete_revision);
    assert.equal(run2[1].status, 409);
    assert.equal(run2[2].status, 200);
    assert.equal(run2[2].body.delete_revision, run1[2].body.delete_revision);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_admin_audit WHERE action='delete-device'").get().n, 2);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_manual_asset WHERE serial='BATCHM01'").get().n, 1);

    // Expired OWNER auth session -> 403 AUTH_DENIED
    f.db.prepare("UPDATE pdam_auth_session SET expires_at=? WHERE token_hash=?").run(Date.now() - 1000, ownerHash);
    const expiredRes = await m1("delete-device", {
      device_key: pdaA.device_key,
      serial: pdaA.serial,
      expected_revision: pdaA.state_rev,
      mode: "normal",
      idempotency_key: "delbatch:expired-check-1",
    });
    assert.equal(expiredRes.status, 403);
    assert.equal(expiredRes.body.error, "AUTH_DENIED");

    // Manager #2 sync receives tombstones for both deleted manual and emergency-revoked PDA B
    const afterM2 = await m2("sync", { state_cursor: beforeM2.body.state_cursor, delete_v1: true });
    assert.ok(afterM2.body.devices.some((d) => d.device_key === manItem.device_key && d.deleted === true));
    assert.ok(afterM2.body.devices.some((d) => d.device_key === pdaB.device_key && d.deleted === true));
  } finally {
    f.db.close();
  }
});

test("Pack2 R1 01B: server_immediate force-return frees offline MNV for PDA B before any A ACK/sync, without Picker revoke, and survives stale recall/journal/replay", async () => {
  const f = createFixture();
  try {
    const m1 = (op, body = {}) => f.admin(op, body, "mgr1");
    const m2Id = "22222222-2222-4222-8222-222222222222";
    const m2 = (op, body = {}) => f.admin(op, { ...body, client_id: m2Id }, "mgr2");
    await m1("register");
    await m2("register");

    // Enroll PDA A and PDA B
    await m1("enroll", { device_key: f.key, credential_hash: f.hash });
    await m1("enroll", { device_key: f.keyB, credential_hash: f.hashB });

    // Sync advertises force_return_modes capability
    const initSync = await m1("sync", { state_cursor: 0, delete_v1: true });
    assert.equal(initSync.status, 200);
    assert.deepEqual(initSync.body.force_return_modes, ["launcher_recall", "server_immediate"]);

    // PDA A borrows MNV NV001 (limit = 1). A then goes offline (no further requests from A).
    const borrowA = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(borrowA.status, 200);
    const sessionX = borrowA.body.session;
    const loanRevX = borrowA.body.loan_rev;

    // Seed a Picker session binding so any accidental Picker revoke would be visible in pdam_picker_revoke_outbox
    f.db.prepare("UPDATE users SET android_session_generation=3, android_session_device_id='dev-a' WHERE employee_code='NV001'").run();

    // Manager sends RECALL_LOAN to offline PDA A -> command is QUEUED, loan X stays active, PDA B still blocked!
    const recallCmd = await m1("command-send", {
      device_key: f.key,
      command_type: "RECALL_LOAN",
      reason: "Thu hồi qua Launcher trước",
      expected_loan_session_id: sessionX,
      expected_revision: loanRevX,
      idempotency_key: "r1-01b-recall-a-1",
    });
    assert.equal(recallCmd.status, 200);
    const recallCmdId = recallCmd.body.command.command_id;

    // Simulate A had ACKED recall before losing network (so command is ACKED)
    f.db.prepare("UPDATE pdam_command SET state='ACKED', sent_at=?, acked_at=? WHERE command_id=?").run(Date.now(), Date.now(), recallCmdId);

    // Proof of reproduction: B borrowing NV001 is rejected with EMPLOYEE_LIMIT_REACHED
    const blockedB = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(blockedB.status, 409);
    assert.equal(blockedB.body.error_code, "EMPLOYEE_LIMIT_REACHED");

    // Capture preview state for Manager 1 & Manager 2
    const snap1 = await m1("sync", { state_cursor: 0, delete_v1: true });
    const snap2 = await m2("sync", { state_cursor: 0, delete_v1: true });
    const rowA = snap1.body.devices.find((d) => d.device_key === f.key);
    assert.equal(rowA.session, sessionX);

    // Invalid mode rejected fail-closed
    const badMode = await m1("force-return", {
      device_key: f.key,
      mode: "unknown_mode",
      expected_revision: rowA.state_rev,
      expected_loan_session_id: sessionX,
      expected_loan_rev: loanRevX,
      reason: "test",
      idempotency_key: "r1-01b-bad-mode-1",
    });
    assert.equal(badMode.status, 400);
    assert.equal(badMode.body.error, "INVALID_FORCE_RETURN_MODE");

    // Missing expected_loan_session_id / wrong CAS rejected
    const wrongCas = await m1("force-return", {
      device_key: f.key,
      mode: "server_immediate",
      expected_revision: rowA.state_rev,
      expected_loan_session_id: "wrong-session",
      expected_loan_rev: loanRevX,
      reason: "Máy mất mạng",
      idempotency_key: "r1-01b-wrong-cas-1",
    });
    assert.equal(wrongCas.status, 409);
    assert.equal(wrongCas.body.error, "PDA_STATE_CHANGED");

    // Manager executes server_immediate force-return on offline PDA A
    const frBody = {
      device_key: f.key,
      mode: "server_immediate",
      expected_revision: rowA.state_rev,
      expected_loan_session_id: sessionX,
      expected_loan_rev: loanRevX,
      reason: "PDA A đã trả vật lý nhưng mất mạng",
      idempotency_key: "r1-01b-fr-a-0001",
    };
    const frRes = await m1("force-return", frBody);
    assert.equal(frRes.status, 200);
    assert.equal(frRes.body.returned, true);
    assert.equal(frRes.body.server_closed, true);
    assert.equal(frRes.body.device_synced, false);
    assert.equal(frRes.body.mode, "server_immediate");
    assert.equal(frRes.body.closed_session, sessionX);
    assert.equal(frRes.body.loan_rev, loanRevX + 1);
    assert.ok(frRes.body.session_revision > rowA.session_revision);

    // PACK8 Owner B2 supersedes Pack2 R1 01B: server_immediate now enqueues Picker revoke (NO_VERIFIED_BINDING when unbound, PENDING when bound).
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox").get().n, 1);

    // Old ACKED RECALL_LOAN command for sessionX must now be SUPERSEDED / LOAN_CLOSED
    const cmdAfter = f.db.prepare("SELECT state, error_code FROM pdam_command WHERE command_id=?").get(recallCmdId);
    assert.equal(cmdAfter.state, "SUPERSEDED");
    assert.equal(cmdAfter.error_code, "LOAN_CLOSED");

    // Replay with exact same idempotency_key returns identical 200 receipt (even from different client_id)
    const frReplay = await m1("force-return", { ...frBody, client_id: "33333333-3333-4333-8333-333333333333" });
    // Register client_id 3333... or replay with same client_id
    const frReplaySame = await m1("force-return", frBody);
    assert.equal(frReplaySame.status, 200);
    assert.deepEqual(frReplaySame.body, frRes.body);
    assert.equal(frReplay.status, 403); // unregistered manager id still blocked

    // Same idempotency_key with different payload -> 409 IDEMPOTENCY_CONFLICT
    const frTamper = await m1("force-return", { ...frBody, reason: "Khác lý do" });
    assert.equal(frTamper.status, 409);
    assert.equal(frTamper.body.error, "IDEMPOTENCY_CONFLICT");

    // Different actor with same idempotency_key -> 409 IDEMPOTENCY_CONFLICT
    const frOtherActor = await m2("force-return", frBody);
    assert.equal(frOtherActor.status, 409);
    assert.equal(frOtherActor.body.error, "IDEMPOTENCY_CONFLICT");

    // CRITICAL PROOF: PDA B borrows NV001 IMMEDIATELY before ANY ACK/sync from PDA A!
    const borrowB = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(borrowB.status, 200);
    assert.equal(borrowB.body.employee_code, "NV001");
    const sessionB = borrowB.body.session;

    // Both Manager 1 and Manager 2 sync see PDA A idle and PDA B borrowed by NV001
    const afterM1 = await m1("sync", { state_cursor: snap1.body.state_cursor, delete_v1: true });
    const afterM2 = await m2("sync", { state_cursor: snap2.body.state_cursor, delete_v1: true });
    for (const snap of [afterM1, afterM2]) {
      const devA = snap.body.devices.find((d) => d.device_key === f.key);
      const devB = snap.body.devices.find((d) => d.device_key === f.keyB);
      assert.equal(devA.session, "");
      assert.equal(devA.employee, "");
      assert.equal(devB.session, sessionB);
      assert.equal(devB.employee, "NV001");
    }

    // PDA A reconnects and sends stale RECALL_LOAN RESULT -> server returns terminal SUPERSEDED/LOAN_CLOSED, B keeps loan, A stays idle, history for X has exactly 1 return, 0 Picker revokes
    const staleResult = await f.device("command-ack", {
      command_id: recallCmdId,
      stage: "RESULT",
      outcome: "EXECUTED",
      observed_loan_session_id: sessionX,
      observed_revision: loanRevX,
      lock_level: "NONE",
    });
    assert.equal(staleResult.status, 200);
    assert.equal(staleResult.body.state, "SUPERSEDED");
    assert.equal(staleResult.body.error_code, "LOAN_CLOSED");
    assert.equal(staleResult.body.execute_allowed, false);

    // PDA A syncs and receives empty session + bumped session_revision + bumped loan_rev
    const syncA = await f.device("sync", { policy_rev: -1 });
    assert.equal(syncA.status, 200);
    assert.equal(syncA.body.session, "");
    assert.equal(syncA.body.loan_rev, loanRevX + 1);
    assert.equal(syncA.body.session_revision, frRes.body.session_revision);

    // Verify B still holds loan, A history for sessionX has exactly 1 returned_at, returned_by = "mgr1 kích Launcher", 0 Picker revokes
    const devBRow = f.db.prepare("SELECT session, employee FROM pdam_device WHERE device_key=?").get(f.keyB);
    assert.equal(devBRow.session, sessionB);
    assert.equal(devBRow.employee, "NV001");
    const histRows = f.db.prepare("SELECT * FROM pdam_history_archive WHERE session=?").all(sessionX);
    assert.equal(histRows.length, 1);
    assert.ok(histRows[0].returned_at > 0);
    assert.equal(histRows[0].returned_by, "mgr1 kích Launcher");
    // PACK8 Owner B2: server_immediate enqueues 1 picker revoke row for sessionX (without touching PDA B's session).
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox").get().n, 1);
  } finally {
    f.db.close();
  }
});

test("Pack2 R1 01B edge cases: without prior recall, return_pending, new session Y safety, idle rejection, offline handover preservation, legacy force-return unchanged, multi-device grant isolation", async () => {
  const f = createFixture();
  try {
    const m1 = (op, body = {}) => f.admin(op, body, "mgr1");
    await m1("register");
    await m1("enroll", { device_key: f.key, credential_hash: f.hash });
    await m1("enroll", { device_key: f.keyB, credential_hash: f.hashB });
    f.db.prepare("UPDATE users SET android_session_generation=5, android_session_device_id='dev-a' WHERE employee_code='NV001'").run();

    // 1. Works WITHOUT any prior RECALL_LOAN + even while return_pending=1
    const b1 = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(b1.status, 200);
    const sess1 = b1.body.session;
    const retReq = await m1("return", { device_key: f.key, session: sess1, expected_revision: b1.body.loan_rev });
    assert.equal(retReq.status, 200);
    const snap1 = await m1("sync", { state_cursor: 0, delete_v1: true });
    const rowA1 = snap1.body.devices.find((d) => d.device_key === f.key);
    assert.equal(rowA1.return_pending, 1);

    const fr1 = await m1("force-return", {
      device_key: f.key,
      mode: "server_immediate",
      expected_revision: rowA1.state_rev,
      expected_loan_session_id: sess1,
      expected_loan_rev: rowA1.loan_rev,
      reason: "Thoát ngay không cần recall trước",
      idempotency_key: "r1-01b-no-recall-1",
    });
    assert.equal(fr1.status, 200);
    assert.equal(fr1.body.returned, true);
    // PACK8 Owner B2 supersedes Pack2 R1 01B: server_immediate enqueues 1 picker revoke row for sess1.
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(sess1).n, 1);

    // B borrows NV001 immediately
    const bOnB = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(bOnB.status, 200);

    // 2. Idle device rejected with NO_ACTIVE_LOAN for server_immediate
    const snapIdle = await m1("sync", { state_cursor: 0, delete_v1: true });
    const rowAIdle = snapIdle.body.devices.find((d) => d.device_key === f.key);
    const frIdle = await m1("force-return", {
      device_key: f.key,
      mode: "server_immediate",
      expected_revision: rowAIdle.state_rev,
      expected_loan_session_id: sess1,
      expected_loan_rev: rowAIdle.loan_rev,
      reason: "Đã idle",
      idempotency_key: "r1-01b-idle-check-1",
    });
    assert.equal(frIdle.status, 409);
    assert.equal(frIdle.body.error, "NO_ACTIVE_LOAN");

    // 3. Offline HANDOVER(sess1 -> NV002) arriving late after server_immediate force-return is preserved as PENDING_RECONCILIATION (never resurrects sess1, never auto-borrows NV002)
    const lateHandover = await f.device("offline-journal", {
      entries: [{
        entry_id: "ho-late-0001",
        sequence: 1,
        entry_type: "HANDOVER",
        at: Date.now(),
        session: sess1,
        employee_code: "NV001",
        next_employee_code: "NV002",
        next_session: "offline-sess-nv002",
      }],
    });
    assert.equal(lateHandover.status, 200);
    assert.equal(lateHandover.body.entries[0].status, "PENDING_RECONCILIATION");
    assert.equal(lateHandover.body.entries[0].reason, "SESSION_ALREADY_CLOSED");
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session, "");
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_offline_journal WHERE entry_id='ho-late-0001' AND pending_reconciliation=1").get().n, 1);

    // 4. New session Y on PDA A: replay of old fr1 idempotency_key returns old receipt without touching Y; new request with old session fails 409 PDA_STATE_CHANGED
    const bY = await f.device("borrow", { employee_code: "NV002", expected_revision: fr1.body.loan_rev });
    assert.equal(bY.status, 200);
    const sessY = bY.body.session;

    const replayOld = await m1("force-return", {
      device_key: f.key,
      mode: "server_immediate",
      expected_revision: rowA1.state_rev,
      expected_loan_session_id: sess1,
      expected_loan_rev: rowA1.loan_rev,
      reason: "Thoát ngay không cần recall trước",
      idempotency_key: "r1-01b-no-recall-1",
    });
    assert.equal(replayOld.status, 200);
    assert.equal(replayOld.body.closed_session, sess1);
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session, sessY);

    const staleNewKey = await m1("force-return", {
      device_key: f.key,
      mode: "server_immediate",
      expected_revision: rowA1.state_rev,
      expected_loan_session_id: sess1,
      expected_loan_rev: rowA1.loan_rev,
      reason: "Stale retry with new key",
      idempotency_key: "r1-01b-stale-new-key-1",
    });
    assert.equal(staleNewKey.status, 409);
    assert.equal(staleNewKey.body.error, "PDA_STATE_CHANGED");
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session, sessY);

    // 5. Multi-device grant: closing A does NOT release B's valid loan for the same MNV
    // Grant NV001 max_devices=2, borrow A with NV001 too (first close Y via legacy force-return to verify legacy still enqueues Picker revoke!)
    const snapY = await m1("sync", { state_cursor: 0, delete_v1: true });
    const rowAY = snapY.body.devices.find((d) => d.device_key === f.key);
    // Legacy force-return (no mode) ignores any client skipPickerRevoke=true flag and preserves legacy behavior
    const legacyFr = await m1("force-return", {
      device_key: f.key,
      expected_revision: rowAY.state_rev,
      reason: "Legacy force return",
      idempotency_key: "r1-01b-legacy-fr-1",
      skipPickerRevoke: true,
    });
    assert.equal(legacyFr.status, 200);
    assert.equal(legacyFr.body.returned, true);
    // Legacy path enqueues picker revoke for sessY even if client tried to pass skipPickerRevoke=true
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(sessY).n, 1);

    // Multi-device isolation: NV001 has loan on B; grant limit=2, borrow A as NV001, then server_immediate force-return A -> B stays borrowed!
    await m1("multi-device-grant", { employee_code: "NV001", max_devices: 2, reason: "Test multi" });
    const bA2 = await f.device("borrow", { employee_code: "NV001", expected_revision: legacyFr.body.loan_rev });
    assert.equal(bA2.status, 200);
    const snapA2 = await m1("sync", { state_cursor: 0, delete_v1: true });
    const rowA2 = snapA2.body.devices.find((d) => d.device_key === f.key);
    const frA2 = await m1("force-return", {
      device_key: f.key,
      mode: "server_immediate",
      expected_revision: rowA2.state_rev,
      expected_loan_session_id: bA2.body.session,
      expected_loan_rev: bA2.body.loan_rev,
      reason: "Chỉ thoát máy A",
      idempotency_key: "r1-01b-multi-a-1",
    });
    assert.equal(frA2.status, 200);
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session, "");
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.keyB).session, bOnB.body.session);
    // PACK8 Owner B2: fr1 + legacyFr + frA2 each enqueue 1 picker revoke row (3 total); PDA B stays untouched.
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox").get().n, 3);
  } finally {
    f.db.close();
  }
});

test("Pack2 R2 A: policy/batch multi-app, same-label different-pkg, missing APK, protected, global deny conflict, unsupported <0.4.14, live ACK & superseded revision", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB });
    await f.admin("enroll", { device_key: f.keyC, credential_hash: f.hashC });
    const certA = "1".repeat(64);
    const certB = "2".repeat(64);
    // Register apps on PDA A (same label "Scanner", two distinct packages) and PDA B (missing com.ext.scan2)
    await f.device("apps", {
      app_hash: "a".repeat(64),
      apps: [
        { package_name: "com.ext.scan1", label: "Scanner", cert_hash: certA },
        { package_name: "com.ext.scan2", label: "Scanner", cert_hash: certB },
      ],
    }, f.key, f.token);
    await f.device("apps", {
      app_hash: "b".repeat(64),
      apps: [
        { package_name: "com.ext.scan1", label: "Scanner", cert_hash: certA },
      ],
    }, f.keyB, f.tokenB);
    // Set PDA C to old launcher 0.4.12
    await f.device("sync", { launcher_version: "0.4.12" }, f.keyC, f.tokenC);
    await f.device("sync", { launcher_version: "0.4.15", launcher_mode: "DEVICE_OWNER", enforcement_health: "FULL", guard_connected: true }, f.key, f.token);
    await f.device("sync", { launcher_version: "0.4.15", launcher_mode: "NORMAL", enforcement_health: "LIMITED", guard_connected: true }, f.keyB, f.tokenB);

    // Protected package deny is forbidden
    const protRes = await f.admin("policy/batch", {
      phase: "PREVIEW",
      targets: [{ device_key: f.key, package_deny: ["cd.cc.supra.inventory.beta"] }],
    });
    assert.equal(protRes.status, 400);
    assert.equal(protRes.body.error_code, "PROTECTED_PACKAGE_DENY_FORBIDDEN");

    // Preview multi-app across 3 PDAs (A has both, B misses scan2, C is 0.4.12 unsupported)
    const prev = await f.admin("policy/batch", {
      phase: "PREVIEW",
      targets: [
        { device_key: f.key, expected_device_policy_revision: 0, rules: [{ package_name: "com.ext.scan1", cert_hash: certA, allowed: true }, { package_name: "com.ext.scan2", cert_hash: certB, allowed: false }], package_deny: ["com.ext.scan2"] },
        { device_key: f.keyB, expected_device_policy_revision: 0, rules: [{ package_name: "com.ext.scan1", cert_hash: certA, allowed: true }], package_deny: ["com.ext.scan2"] },
        { device_key: f.keyC, expected_device_policy_revision: 0, package_deny: ["com.ext.scan2"] },
      ],
    });
    assert.equal(prev.status, 200);
    assert.equal(prev.body.summary.ready, 2);
    assert.equal(prev.body.summary.unsupported, 1);
    const oldRowPrev = prev.body.results.find((r) => r.device_key === f.keyC);
    assert.equal(oldRowPrev.status, "UNSUPPORTED");
    assert.equal(oldRowPrev.launcher_version, "0.4.12");
    assert.ok(oldRowPrev.serial);
    const bRowPrev = prev.body.results.find((r) => r.device_key === f.keyB);
    assert.equal(bRowPrev.app_results.find((a) => a.package_name === "com.ext.scan2").status, "MISSING_APP");

    // APPLY with request_id; replay preserves exact result
    const app1 = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      request_id: "r2-a-batch-1",
      targets: [
        { device_key: f.key, expected_device_policy_revision: 0, rules: [{ package_name: "com.ext.scan1", cert_hash: certA, allowed: true }, { package_name: "com.ext.scan2", cert_hash: certB, allowed: false }], package_deny: ["com.ext.scan2"] },
        { device_key: f.keyB, expected_device_policy_revision: 0, rules: [{ package_name: "com.ext.scan1", cert_hash: certA, allowed: true }], package_deny: ["com.ext.scan2"] },
        { device_key: f.keyC, expected_device_policy_revision: 0, package_deny: ["com.ext.scan2"] },
      ],
    });
    assert.equal(app1.status, 200);
    assert.equal(app1.body.summary.updated, 2);
    assert.equal(app1.body.summary.unsupported, 1);
    const targetRev = app1.body.policy_rev;
    const replay = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prev.body.preview_id,
      request_id: "r2-a-batch-1",
      targets: [
        { device_key: f.key, expected_device_policy_revision: 0, rules: [{ package_name: "com.ext.scan1", cert_hash: certA, allowed: true }, { package_name: "com.ext.scan2", cert_hash: certB, allowed: false }], package_deny: ["com.ext.scan2"] },
        { device_key: f.keyB, expected_device_policy_revision: 0, rules: [{ package_name: "com.ext.scan1", cert_hash: certA, allowed: true }], package_deny: ["com.ext.scan2"] },
        { device_key: f.keyC, expected_device_policy_revision: 0, package_deny: ["com.ext.scan2"] },
      ],
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotent_replay, true);

    // PDA A syncs and sends received + applied receipt; admin/sync reflects live policy_applied_rev without re-APPLY
    const devSync1 = await f.device("sync", { launcher_version: "0.4.15", policy_rev: 0 }, f.key, f.token);
    assert.equal(devSync1.body.policy_rev, targetRev);
    const devReceipt = await f.device("sync", { launcher_version: "0.4.15", policy_rev: targetRev, received_policy_rev: targetRev, applied_policy_rev: targetRev }, f.key, f.token);
    assert.equal(devReceipt.status, 200);
    const admSnap = await f.admin("sync", { state_cursor: 0 });
    const liveA = admSnap.body.devices.find((d) => d.device_key === f.key);
    assert.equal(liveA.policy_applied_rev, targetRev);
    assert.equal(liveA.device_policy_revision, 1);

    // Global package_deny blocks re-enabling via batch -> returns CONFLICT instead of UPDATED
    f.db.prepare("INSERT OR REPLACE INTO pdam_package_deny(device_key,package_name,updated_at,actor) VALUES('',?,?,'tamnv2')").run("com.ext.scan2", Date.now());
    const prevConf = await f.admin("policy/batch", {
      phase: "PREVIEW",
      targets: [{ device_key: f.key, expected_device_policy_revision: 1, rules: [{ package_name: "com.ext.scan2", cert_hash: certB, allowed: true }], package_deny_remove: [] }],
    });
    assert.equal(prevConf.status, 200);
    assert.equal(prevConf.body.results[0].app_results[0].status, "CONFLICT");
    const appConf = await f.admin("policy/batch", {
      phase: "APPLY",
      preview_id: prevConf.body.preview_id,
      request_id: "r2-a-conflict-1",
      targets: [{ device_key: f.key, expected_device_policy_revision: 1, rules: [{ package_name: "com.ext.scan2", cert_hash: certB, allowed: true }], package_deny_remove: [] }],
    });
    assert.equal(appConf.status, 200);
    assert.equal(appConf.body.results[0].status, "CONFLICT");
    assert.equal(appConf.body.results[0].error_code, "GLOBAL_PACKAGE_DENY");
  } finally {
    f.db.close();
  }
});

test("Pack2 R2 D: remote notice-revoke RBAC, partial/full, duplicate-text isolation, out-of-order read proof, offline/stale protection, old client flag, and idempotency", async () => {
  const f = createFixture();
  try {
    const owner = (op, body = {}) => f.admin(op, body, "tamnv2");
    const mgr1 = (op, body = {}) => f.admin(op, { ...body, client_id: "22222222-2222-4222-8222-222222222222" }, "mgr1");
    const mgr2 = (op, body = {}) => f.admin(op, { ...body, client_id: "33333333-3333-4333-8333-333333333333" }, "mgr2");
    await owner("register");
    await mgr1("register");
    await mgr2("register");
    await owner("enroll", { device_key: f.key, credential_hash: f.hash });
    await owner("enroll", { device_key: f.keyB, credential_hash: f.hashB });
    await owner("enroll", { device_key: f.keyC, credential_hash: f.hashC });

    // Advertise notice_revoke_v1 capability in admin/sync
    const syncCap = await owner("sync", { state_cursor: 0 });
    assert.equal(syncCap.body.notice_revoke_v1, true);

    // Borrow loan on PDA A to verify notice-revoke NEVER touches loan/Picker/credential
    const bA = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, f.key, f.token);
    assert.equal(bA.status, 200);

    // Set PDA C to older launcher 0.4.14
    await f.device("sync", { launcher_version: "0.4.15", notice_v1: true }, f.key, f.token);
    await f.device("sync", { launcher_version: "0.4.15", notice_v1: true }, f.keyB, f.tokenB);
    await f.device("sync", { launcher_version: "0.4.14", notice_v1: true }, f.keyC, f.tokenC);

    // mgr1 sends two notices with IDENTICAL text but DIFFERENT message_ids
    const msg1 = "11111111-1111-4111-8111-111111111111";
    const msg2 = "22222222-2222-4222-8222-222222222222";
    const s1 = await mgr1("notice-send", { message_id: msg1, device_keys: [f.key, f.keyB, f.keyC], text: "Kiểm kê khu A ngay", ttl_minutes: 30 });
    assert.equal(s1.status, 200);
    const s2 = await mgr1("notice-send", { message_id: msg2, device_keys: [f.key], text: "Kiểm kê khu A ngay", ttl_minutes: 30 });
    assert.equal(s2.status, 200);

    // PDA A and PDA B sync and receive msg1; PDA A displays msg1, PDA B does NOT display yet
    const devA1 = await f.device("sync", { launcher_version: "0.4.15", notice_v1: true }, f.key, f.token);
    assert.equal(devA1.body.notices.length, 2);
    await f.device("notice-ack", { message_id: msg1, stage: "displayed" }, f.key, f.token);
    const devB1 = await f.device("sync", { launcher_version: "0.4.15", notice_v1: true }, f.keyB, f.tokenB);
    assert.equal(devB1.body.notices.length, 1);

    // RBAC: mgr2 cannot revoke mgr1's notice (403)
    const forbid = await mgr2("notice-revoke", { message_id: msg1, reason: "unauthorized" });
    assert.equal(forbid.status, 403);
    assert.equal(forbid.body.error, "NOTICE_REVOKE_FORBIDDEN");

    // Partial batch revoke by sender mgr1: revoke msg1 ONLY on PDA B (before display)
    const revPartial = await mgr1("notice-revoke", { message_id: msg1, device_keys: [f.keyB], reason: "Nhầm máy B", idempotency_key: "rev-b-1" });
    assert.equal(revPartial.status, 200);
    assert.equal(revPartial.body.revoked_count, 1);
    assert.equal(revPartial.body.pending_ack_count, 1);
    // Replay with same idempotency_key returns idempotent_replay=true
    const revReplay = await mgr1("notice-revoke", { message_id: msg1, device_keys: [f.keyB], reason: "Nhầm máy B", idempotency_key: "rev-b-1" });
    assert.equal(revReplay.status, 200);
    assert.equal(revReplay.body.idempotent_replay, true);

    // PDA B syncs -> msg1 is GONE from notices AND appears in revoked_notices!
    const devB2 = await f.device("sync", { launcher_version: "0.4.15", notice_v1: true }, f.keyB, f.tokenB);
    assert.equal(devB2.body.notices.length, 0);
    assert.equal(devB2.body.revoked_notices.length, 1);
    assert.equal(devB2.body.revoked_notices[0].message_id, msg1);
    // PDA B sends revoked_ack -> server records revoked_ack_at, NEVER sets dismissed_at!
    const ackB = await f.device("notice-ack", { message_id: msg1, stage: "revoked_ack" }, f.keyB, f.tokenB);
    assert.equal(ackB.status, 200);
    assert.equal(ackB.body.status, "revoked_ack");
    assert.equal(ackB.body.dismissed, false);
    const rowB = f.db.prepare("SELECT dismissed_at, revoked_at, revoked_ack_at FROM pdam_notice_target WHERE message_id=? AND device_key=?").get(msg1, f.keyB);
    assert.equal(rowB.dismissed_at, 0);
    assert.ok(rowB.revoked_at > 0);
    assert.ok(rowB.revoked_ack_at > 0);

    // OWNER revokes msg1 on ALL remaining targets (PDA A while displayed, PDA C old launcher 0.4.14)
    const revAll = await owner("notice-revoke", { message_id: msg1, reason: "OWNER thu hồi toàn bộ", idempotency_key: "rev-all-1" });
    assert.equal(revAll.status, 200);
    assert.equal(revAll.body.revoked_count, 2); // A and C newly revoked, B already revoked
    assert.equal(revAll.body.already_revoked_count, 1);
    const targetC = revAll.body.targets.find((t) => t.device_key === f.keyC);
    assert.equal(targetC.revoke_supported, false); // 0.4.14 reported as limited support

    // Out-of-order concurrent read on PDA A: user tapped "Đã đọc" right as OWNER revoked -> genuine read proof preserved!
    const readA = await f.device("notice-ack", { message_id: msg1, stage: "dismissed" }, f.key, f.token);
    assert.equal(readA.status, 200);
    assert.equal(readA.body.status, "dismissed");
    assert.equal(readA.body.revoked, true);
    const rowA = f.db.prepare("SELECT dismissed_at, revoked_at, revoked_ack_at FROM pdam_notice_target WHERE message_id=? AND device_key=?").get(msg1, f.key);
    assert.ok(rowA.dismissed_at > 0);
    assert.ok(rowA.revoked_ack_at > 0);

    // Duplicate-text msg2 on PDA A is STILL active and untouched!
    const devA2 = await f.device("sync", { launcher_version: "0.4.15", notice_v1: true }, f.key, f.token);
    assert.equal(devA2.body.notices.length, 1);
    assert.equal(devA2.body.notices[0].message_id, msg2);

    // Loan on PDA A is completely untouched and Picker outbox is empty
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session, bA.body.session);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox").get().n, 0);

    // notice-list RBAC: OWNER sees all, mgr2 sees 0, mgr1 sees 2
    const listOwner = await owner("notice-list", {});
    assert.equal(listOwner.status, 200);
    assert.equal(listOwner.body.notices.length, 2);
    const listMgr2 = await mgr2("notice-list", {});
    assert.equal(listMgr2.body.notices.length, 0);
    // Read count for msg1 is 1 (only PDA A genuinely read it; PDA B's revoke_ack did NOT inflate read count!)
    const msg1Summary = listOwner.body.notices.find((n) => n.message_id === msg1).summary;
    assert.equal(msg1Summary.read, 1);
    assert.equal(msg1Summary.revoke_confirmed, 2); // A and B confirmed
    assert.equal(msg1Summary.revoke_pending, 1); // C still pending
  } finally {
    f.db.close();
  }
});

test("PACK3 R2 C: asset/update preserves employee_code and review_required, allows SCREEN_BROKEN->GOOD, supports idempotent replay and scope guard", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });

    // Borrow device so employee_code is populated on canonical asset
    const b = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(b.status, 200);
    f.db.prepare("UPDATE pdam_asset SET employee_code=?, loan_session_id=?, asset_state='LENT_OUT', review_required=1 WHERE serial='SYNTHETIC-A'")
      .run("NV001", b.body.session);

    // 1. Exterior-only update (SCREEN_BROKEN) must preserve employee_code and review_required=1
    const u1 = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2-ext-1",
      expected_asset_revision: 1,
      exterior: "SCREEN_BROKEN",
    });
    assert.equal(u1.status, 200);
    assert.equal(u1.body.exterior, "SCREEN_BROKEN");
    assert.equal(u1.body.review_required, true);
    const after1 = f.db.prepare("SELECT employee_code, review_required, exterior, asset_revision FROM pdam_asset WHERE serial='SYNTHETIC-A'").get();
    assert.equal(after1.employee_code, "NV001");
    assert.equal(after1.review_required, 1);
    assert.equal(after1.exterior, "SCREEN_BROKEN");
    assert.equal(after1.asset_revision, 2);

    // 2. Idempotent replay with same request_id + payload returns 200 idempotent_replay=true
    const replay = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2-ext-1",
      expected_asset_revision: 1,
      exterior: "SCREEN_BROKEN",
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.ok, true);
    assert.equal(replay.body.idempotent_replay, true);
    assert.equal(replay.body.asset_revision, 2);

    // 3. Conflicting payload with reused request_id returns 409 IDEMPOTENCY_CONFLICT
    const idemConflict = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2-ext-1",
      expected_asset_revision: 1,
      exterior: "GOOD",
    });
    assert.equal(idemConflict.status, 409);
    assert.equal(idemConflict.body.error_code, "IDEMPOTENCY_CONFLICT");

    // 4. SCREEN_BROKEN -> GOOD works and explicit review_required:false clears flag
    const u2 = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2-ext-2",
      expected_asset_revision: 2,
      exterior: "GOOD",
      review_required: false,
    });
    assert.equal(u2.status, 200);
    assert.equal(u2.body.exterior, "GOOD");
    assert.equal(u2.body.review_required, false);

    // 5. expected_manual_only:true against an enrolled device returns 409 CAS_CONFLICT / SCOPE_CHANGED
    const scopeErr = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2-scope-1",
      expected_asset_revision: 3,
      expected_manual_only: true,
      exterior: "SCREEN_BROKEN",
    });
    assert.equal(scopeErr.status, 409);
    assert.equal(scopeErr.body.error_code, "CAS_CONFLICT");
    assert.equal(scopeErr.body.reason, "SCOPE_CHANGED");

    // 6. Invalid exterior value returns 400
    const badExt = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2-bad-ext",
      expected_asset_revision: 3,
      exterior: "CRACKED_INVALID",
    });
    assert.equal(badExt.status, 400);
    assert.equal(badExt.body.error_code, "INVALID_ASSET_STATE");
  } finally {
    f.db.close();
  }
});

test("PACK3 R2A B: asset/update strict idempotency intent hash, null rejection, legacy audit conflict, actor isolation, replay after CAS advance", async () => {
  const f = createFixture();
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });

    // Null on schema-disallowed fields must return 400
    for (const bad of [
      { expected_asset_revision: null },
      { asset_state: null },
      { exterior: null },
      { physical_state: null },
      { review_required: null },
      { expected_manual_only: null },
    ]) {
      const r = await f.admin("asset/update", {
        serial: "SYNTHETIC-A",
        request_id: "r2a-null-" + Object.keys(bad)[0],
        expected_asset_revision: 1,
        ...bad,
      });
      assert.equal(r.status, 400, `null field ${Object.keys(bad)[0]} must return 400`);
    }

    // Commit u1 with review_required explicitly false
    const u1 = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2a-idem-1",
      expected_asset_revision: 1,
      exterior: "SCREEN_BROKEN",
      review_required: false,
    });
    assert.equal(u1.status, 200);
    assert.equal(u1.body.asset_revision, 2);
    const auditCountBefore = f.db.prepare("SELECT count(*) n FROM pdam_asset_audit WHERE asset_id=?").get(f.key).n;

    // Advance CAS with a different update u2 (rev 2 -> 3)
    const u2 = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2a-idem-2",
      expected_asset_revision: 2,
      exterior: "GOOD",
      review_required: true,
    });
    assert.equal(u2.status, 200);
    assert.equal(u2.body.asset_revision, 3);
    const auditCountAfterU2 = f.db.prepare("SELECT count(*) n FROM pdam_asset_audit WHERE asset_id=?").get(f.key).n;

    // Exact replay of u1 after CAS advanced MUST return u1's original response (rev 2, SCREEN_BROKEN, review_required:false) with idempotent_replay=true
    const replay1 = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2a-idem-1",
      expected_asset_revision: 1,
      exterior: "SCREEN_BROKEN",
      review_required: false,
    });
    assert.equal(replay1.status, 200);
    assert.equal(replay1.body.idempotent_replay, true);
    assert.equal(replay1.body.asset_revision, 2);
    assert.equal(replay1.body.exterior, "SCREEN_BROKEN");
    assert.equal(replay1.body.review_required, false);
    assert.equal(replay1.body.server_now_ms, u1.body.server_now_ms);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_asset_audit WHERE asset_id=?").get(f.key).n, auditCountAfterU2);

    // Omitting review_required differs from review_required:false -> 409 IDEMPOTENCY_CONFLICT
    const diffAbsent = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2a-idem-1",
      expected_asset_revision: 1,
      exterior: "SCREEN_BROKEN",
    });
    assert.equal(diffAbsent.status, 409);
    assert.equal(diffAbsent.body.error_code, "IDEMPOTENCY_CONFLICT");

    // Different expected_asset_revision -> 409 IDEMPOTENCY_CONFLICT
    const diffRev = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2a-idem-1",
      expected_asset_revision: 2,
      exterior: "SCREEN_BROKEN",
      review_required: false,
    });
    assert.equal(diffRev.status, 409);
    assert.equal(diffRev.body.error_code, "IDEMPOTENCY_CONFLICT");

    // Different employee_code (absent vs null) -> 409 IDEMPOTENCY_CONFLICT
    const diffEmpNull = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2a-idem-1",
      expected_asset_revision: 1,
      exterior: "SCREEN_BROKEN",
      review_required: false,
      employee_code: null,
    });
    assert.equal(diffEmpNull.status, 409);
    assert.equal(diffEmpNull.body.error_code, "IDEMPOTENCY_CONFLICT");

    // Different actor with same request_id -> 409 IDEMPOTENCY_CONFLICT (no data leak)
    const otherManager = "22222222-2222-4222-8222-222222222222";
    f.db.prepare("INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id,firebase_uid,android_session_device_id,android_session_generation) VALUES('mgr2','Other Mgr','Test','ACTIVE','MANAGER','mgr-2','uid-mgr2','',0)").run();
    const otherAuth = await f.call("auth", "create", {}, { "x-pdam-actor": "mgr-2" });
    assert.equal(otherAuth.status, 200, JSON.stringify(otherAuth.body));
    const otherHeaders = {
      "x-pdam-actor": "mgr-2",
      "x-pdam-maintenance-auth": createHash("sha256").update(otherAuth.body.token).digest("hex"),
    };
    const otherReg = await f.call("admin", "register", { client_id: otherManager }, otherHeaders);
    assert.equal(otherReg.status, 200, JSON.stringify(otherReg.body));
    const otherRes = await f.call("admin", "asset/update", {
      client_id: otherManager,
      serial: "SYNTHETIC-A",
      request_id: "r2a-idem-1",
      expected_asset_revision: 1,
      exterior: "SCREEN_BROKEN",
      review_required: false,
    }, otherHeaders);
    assert.equal(otherRes.status, 409, JSON.stringify(otherRes.body));
    assert.equal(otherRes.body.error_code, "IDEMPOTENCY_CONFLICT");
    assert.equal(otherRes.body.asset_revision, undefined);

    // Unauthenticated call with reused request_id must fail auth BEFORE replay
    const unauth = await f.call("admin", "asset/update", {
      client_id: f.manager,
      serial: "SYNTHETIC-A",
      request_id: "r2a-idem-1",
      expected_asset_revision: 1,
      exterior: "SCREEN_BROKEN",
      review_required: false,
    }, {});
    assert.ok(unauth.status === 401 || unauth.status === 403, `expected 401/403, got ${unauth.status}`);

    // Legacy audit row without pdam_idempotency evidence -> safe 409 IDEMPOTENCY_CONFLICT
    f.db.prepare("INSERT INTO pdam_asset_audit(audit_id,asset_id,request_id,actor,rule,previous_revision,new_revision,at,detail_json) VALUES(?,?,?,?,?,?,?,?,?)")
      .run("legacy-aud-1", f.key, "r2a-legacy-1", "owner-test", "ASSET_UPDATE", 0, 1, 1733300000000, JSON.stringify({ asset_state: "AVAILABLE", exterior: "GOOD", physical_state: "INTACT", review_required: false }));
    const legacyReplay = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "r2a-legacy-1",
      expected_asset_revision: 0,
      exterior: "GOOD",
    });
    assert.equal(legacyReplay.status, 409);
    assert.equal(legacyReplay.body.error_code, "IDEMPOTENCY_CONFLICT");
    assert.ok(auditCountBefore >= 1);
  } finally {
    f.db.close();
  }
});

test("PACK3 R2 Final S1: asset/update atomicity, dual-ID strictness, rollback on mid/late fault, R2 allow_loan_recall=false, and L11 single-revoke", async () => {
  const f = createFixture();
  const snapAll = () => ({
    asset: f.db.prepare("SELECT * FROM pdam_asset ORDER BY asset_id").all(),
    device: f.db.prepare("SELECT device_key,serial,session,employee,loan_rev,session_revision,state_rev FROM pdam_device ORDER BY device_key").all(),
    commands: f.db.prepare("SELECT * FROM pdam_command ORDER BY command_id").all(),
    events: f.db.prepare("SELECT * FROM pdam_events ORDER BY seq").all(),
    audit: f.db.prepare("SELECT * FROM pdam_asset_audit ORDER BY audit_id").all(),
    outbox: f.db.prepare("SELECT * FROM pdam_picker_revoke_outbox ORDER BY outbox_id").all(),
    idem: f.db.prepare("SELECT * FROM pdam_idempotency ORDER BY key").all(),
    meta: f.db.prepare("SELECT state_rev FROM pdam_meta WHERE id=1").get(),
  });
  try {
    await f.admin("register");
    await f.admin("enroll", { device_key: f.key, credential_hash: f.hash });
    await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB });

    // Capability advertisement in sync
    const sync0 = await f.admin("sync", { state_cursor: 0 });
    assert.equal(sync0.status, 200);
    assert.ok(Array.isArray(sync0.body.asset_update_modes) && sync0.body.asset_update_modes.includes("safe_no_recall"),
      "sync must advertise asset_update_modes including safe_no_recall");

    // Borrow PDA A with Picker session binding
    const bA = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(bA.status, 200);
    await f.device("session-bind", {
      loan_session_id: bA.body.session,
      android_session_device_id: "pda-dev-a",
      android_session_generation: 1,
    });
    f.db.prepare("UPDATE pdam_asset SET employee_code=?, loan_session_id=?, asset_state='LENT_OUT', asset_revision=2 WHERE serial='SYNTHETIC-A'")
      .run("NV001", bA.body.session);

    // 1. Lent-out PDA + DAMAGED_AT_DC with stale expected_asset_revision (1 instead of 2):
    // MUST return 409 AND leave ZERO side effects (no RECALL_LOAN, no loan close, no Picker revoke, no audit/idem)
    const beforeStale = snapAll();
    const staleRev = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "s1-stale-rev",
      expected_asset_revision: 1,
      asset_state: "DAMAGED_AT_DC",
      physical_state: "DAMAGED",
    });
    assert.equal(staleRev.status, 409);
    assert.deepEqual(snapAll(), beforeStale, "stale expected_asset_revision on DAMAGED_AT_DC must leave zero side effects");

    // 1b. Wrong expected_loan_session_id or wrong expected_revision (loan_rev) -> 409 and zero side effects
    const badSess = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "s1-bad-sess",
      expected_asset_revision: 2,
      asset_state: "DAMAGED_AT_DC",
      expected_loan_session_id: "wrong-session",
    });
    assert.equal(badSess.status, 409);
    assert.deepEqual(snapAll(), beforeStale, "wrong expected_loan_session_id must leave zero side effects");

    const badLoanRev = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "s1-bad-lrev",
      expected_asset_revision: 2,
      asset_state: "DAMAGED_AT_DC",
      expected_revision: bA.body.loan_rev + 99,
    });
    assert.equal(badLoanRev.status, 409);
    assert.deepEqual(snapAll(), beforeStale, "wrong expected_revision (loan_rev) must leave zero side effects");

    // 2. Dual-ID strictness: both serial and device_key provided -> both must exist and match same asset
    const missingKey = "9".repeat(64);
    for (const badPair of [
      { serial: "SYNTHETIC-A", device_key: f.keyB, request_id: "s1-dual-diff" },
      { serial: "SYNTHETIC-A", device_key: missingKey, request_id: "s1-dual-nokey" },
      { serial: "NONEXISTENT-999", device_key: f.key, request_id: "s1-dual-noserial" },
    ]) {
      const r = await f.admin("asset/update", {
        ...badPair,
        expected_asset_revision: 2,
        exterior: "SCREEN_BROKEN",
      });
      assert.equal(r.status, 409, `dual-ID mismatch ${badPair.request_id} must return 409`);
      assert.deepEqual(snapAll(), beforeStale, `dual-ID mismatch ${badPair.request_id} must leave zero side effects`);
    }

    // 3. R2 safe-update separation (allow_loan_recall: false)
    // 3a. Changing asset_state to DAMAGED_AT_DC / AVAILABLE / SENT_FOR_REPAIR while lent out -> 409 LOAN_ACTIVE, zero side effects
    for (const st of ["DAMAGED_AT_DC", "AVAILABLE", "SENT_FOR_REPAIR"]) {
      const r = await f.admin("asset/update", {
        serial: "SYNTHETIC-A",
        device_key: f.key,
        request_id: "s1-r2-block-" + st,
        expected_asset_revision: 2,
        asset_state: st,
        allow_loan_recall: false,
      });
      assert.equal(r.status, 409, `allow_loan_recall:false + ${st} on lent PDA must be rejected`);
      assert.equal(r.body.error_code, "CAS_CONFLICT");
      assert.equal(r.body.reason, "LOAN_ACTIVE");
      assert.deepEqual(snapAll(), beforeStale, `allow_loan_recall:false + ${st} must leave zero side effects`);
    }
    // 3b. allow_loan_recall: null must return 400
    const badAllow = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "s1-r2-null-allow",
      expected_asset_revision: 2,
      exterior: "SCREEN_BROKEN",
      allow_loan_recall: null,
    });
    assert.equal(badAllow.status, 400);

    // 3c. Exterior-only + review_required with allow_loan_recall: false on lent PDA -> 200 OK, preserves loan & MNV, 0 outbox/commands
    const extOnly = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      device_key: f.key,
      request_id: "s1-r2-ext-ok",
      expected_asset_revision: 2,
      exterior: "SCREEN_BROKEN",
      review_required: false,
      allow_loan_recall: false,
    });
    assert.equal(extOnly.status, 200);
    assert.equal(extOnly.body.asset_revision, 3);
    assert.equal(extOnly.body.loan_session_revoked, false);
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session, bA.body.session);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox").get().n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_command").get().n, 0);

    // 3d. Reusing request_id with different allow_loan_recall (absent vs false) -> 409 IDEMPOTENCY_CONFLICT
    const allowDiff = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      device_key: f.key,
      request_id: "s1-r2-ext-ok",
      expected_asset_revision: 2,
      exterior: "SCREEN_BROKEN",
      review_required: false,
    });
    assert.equal(allowDiff.status, 409);
    assert.equal(allowDiff.body.error_code, "IDEMPOTENCY_CONFLICT");

    // 3e. PACK3 R3 (1A/2A): Setting LENT_OUT on idle PDA B with legacy launcher (<0.4.17) is safely refused
    // with 409 LAUNCHER_UPGRADE_REQUIRED and zero writes; setting LENT_OUT on borrowed PDA A is rejected (1A LOAN_ACTIVE).
    const beforeIdleB = snapAll();
    const idleLentOldLauncher = await f.admin("asset/update", {
      device_key: f.keyB,
      request_id: "s1-r2-idle-lent",
      expected_asset_revision: 1,
      asset_state: "LENT_OUT",
      allow_loan_recall: false,
    });
    assert.equal(idleLentOldLauncher.status, 409);
    assert.equal(idleLentOldLauncher.body.error_code, "LAUNCHER_UPGRADE_REQUIRED");
    assert.deepEqual(snapAll(), beforeIdleB);

    const beforeBorrowedLent = snapAll();
    const borrowedLent = await f.admin("asset/update", {
      device_key: f.key,
      request_id: "s1-r3-1a-borrowed-lent",
      expected_asset_revision: 3,
      asset_state: "LENT_OUT",
    });
    assert.equal(borrowedLent.status, 409);
    assert.equal(borrowedLent.body.reason, "LOAN_ACTIVE");
    assert.deepEqual(snapAll(), beforeBorrowedLent);

    // 4. Controlled fault injection mid-transaction (on UPDATE pdam_asset) and late-transaction (on INSERT INTO pdam_idempotency):
    // Verify real SQLite ROLLBACK restores exact pre-call snapshot!
    const origExec = f.state.storage.sql.exec;
    for (const [label, pattern] of [
      ["mid-tx-asset-write", /^UPDATE pdam_asset\b/i],
      ["late-tx-idempotency-write", /^INSERT INTO pdam_idempotency\b/i],
    ]) {
      const beforeFault = snapAll();
      f.state.storage.sql.exec = (sql, ...args) => {
        if (pattern.test(sql)) throw new Error(`SIMULATED_FAULT_${label}`);
        return origExec(sql, ...args);
      };
      let threw = false;
      try {
        await f.admin("asset/update", {
          serial: "SYNTHETIC-A",
          request_id: `s1-fault-${label}`,
          expected_asset_revision: 3,
          asset_state: "DAMAGED_AT_DC",
          physical_state: "DAMAGED",
        });
      } catch (e) {
        threw = String(e?.message || e).includes(`SIMULATED_FAULT_${label}`);
      } finally {
        f.state.storage.sql.exec = origExec;
      }
      assert.equal(threw, true, `expected simulated fault ${label} to throw`);
      assert.deepEqual(snapAll(), beforeFault, `fault ${label} must roll back entire SQLite transaction atomically`);
    }

    // 5. Legacy L11 recall (without allow_loan_recall:false) succeeds, revokes Picker ONCE, and replay does not duplicate
    const l11 = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "s1-l11-recall",
      expected_asset_revision: 3,
      asset_state: "DAMAGED_AT_DC",
      physical_state: "DAMAGED",
    });
    assert.equal(l11.status, 200);
    assert.equal(l11.body.loan_session_revoked, true);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(bA.body.session).n, 1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_command WHERE device_key=? AND command_type='RECALL_LOAN'").get(f.key).n, 1);

    const l11Replay = await f.admin("asset/update", {
      serial: "SYNTHETIC-A",
      request_id: "s1-l11-recall",
      expected_asset_revision: 3,
      asset_state: "DAMAGED_AT_DC",
      physical_state: "DAMAGED",
    });
    assert.equal(l11Replay.status, 200);
    assert.equal(l11Replay.body.idempotent_replay, true);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox WHERE loan_session_id=?").get(bA.body.session).n, 1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_command WHERE device_key=? AND command_type='RECALL_LOAN'").get(f.key).n, 1);

    // 6. Borrowed AFTER preview (asset_revision unchanged at 1) + R2 allow_loan_recall:false -> rejected with zero side effects!
    const bB = await f.device("borrow", { employee_code: "NV002", expected_revision: 0 }, f.keyB, f.tokenB);
    assert.equal(bB.status, 200);
    assert.equal(f.db.prepare("SELECT asset_revision FROM pdam_asset WHERE serial='SYNTHETIC-B'").get().asset_revision, 1);
    const beforeAfterPreview = snapAll();
    const afterPreview = await f.admin("asset/update", {
      serial: "SYNTHETIC-B",
      device_key: f.keyB,
      request_id: "s1-borrowed-after-preview",
      expected_asset_revision: 1,
      asset_state: "DAMAGED_AT_DC",
      allow_loan_recall: false,
    });
    assert.equal(afterPreview.status, 409);
    assert.equal(afterPreview.body.error_code, "CAS_CONFLICT");
    assert.equal(afterPreview.body.reason, "LOAN_ACTIVE");
    assert.deepEqual(snapAll(), beforeAfterPreview, "borrowed-after-preview R2 update must not recall or modify loan");

    // 7. Manual asset merged -> enrolled: expected_manual_only:true returns 409 SCOPE_CHANGED with zero writes
    const addMan = await f.admin("add-asset", { serial: "MANS1MERGE", condition_state: "INTACT", asset_state: "AVAILABLE", exterior: "GOOD" });
    assert.equal(addMan.status, 200);
    const keyM = "7".repeat(64);
    const tokM = "8".repeat(64);
    const hashM = createHash("sha256").update(tokM).digest("hex");
    f.db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:" + keyM, JSON.stringify({ serial_normalized: "MANS1MERGE", model: "DT50", launcher_version: "0.4.15" }));
    const enrM = await f.admin("enroll", { device_key: keyM, credential_hash: hashM });
    assert.equal(enrM.status, 200);
    const manAssetRev = f.db.prepare("SELECT asset_revision FROM pdam_asset WHERE serial='MANS1MERGE'").get().asset_revision;
    const beforeMergeScope = snapAll();
    const mergeScope = await f.admin("asset/update", {
      serial: "MANS1MERGE",
      request_id: "s1-merge-scope",
      expected_asset_revision: manAssetRev,
      expected_manual_only: true,
      exterior: "SCREEN_BROKEN",
      allow_loan_recall: false,
    });
    assert.equal(mergeScope.status, 409);
    assert.equal(mergeScope.body.error_code, "CAS_CONFLICT");
    assert.equal(mergeScope.body.reason, "SCOPE_CHANGED");
    assert.deepEqual(snapAll(), beforeMergeScope);
  } finally {
    f.db.close();
  }
});

test("PACK3 R3 Part A: 1A/2A department loan separation, ACK lifecycle, stale ACK, manual merge, legacy migration, and borrow blocking", async () => {
  const f = createFixture();
  try {
    assert.equal((await f.admin("register")).status, 200);
    // Enroll PDA A with 0.4.17 (capable) and PDA B with 0.4.16 (legacy)
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(
      JSON.stringify({ serial_normalized: "SYNTHETIC-A", model: "NLS-MT90", launcher_version: "0.4.17" }),
      "pda_registry:" + f.key,
    );
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(
      JSON.stringify({ serial_normalized: "SYNTHETIC-B", model: "NLS-MT90", launcher_version: "0.4.16" }),
      "pda_registry:" + f.keyB,
    );
    assert.equal((await f.admin("enroll", { device_key: f.key, credential_hash: f.hash })).status, 200);
    assert.equal((await f.admin("enroll", { device_key: f.keyB, credential_hash: f.hashB })).status, 200);

    // Server advertises department_loan_v1 in asset_update_modes
    const syncCap = await f.admin("sync", { state_cursor: 0, delete_v1: true });
    assert.ok(syncCap.body.asset_update_modes.includes("safe_no_recall"));
    assert.ok(syncCap.body.asset_update_modes.includes("department_loan_v1"));

    // 1. 2A: Manual asset transitions AVAILABLE <-> LENT_OUT immediately without waiting for PDA ACK
    assert.equal((await f.admin("add-asset", { serial: "MANR3A", condition_state: "INTACT", asset_state: "AVAILABLE", exterior: "GOOD" })).status, 200);
    const manLent = await f.admin("asset/update", {
      serial: "MANR3A",
      request_id: "r3a-man-lent",
      expected_asset_revision: 1,
      asset_state: "LENT_OUT",
      allow_loan_recall: false,
    });
    assert.equal(manLent.status, 200);
    assert.equal(manLent.body.asset_state, "LENT_OUT");
    assert.equal(manLent.body.department_loan_state, "ACTIVE");
    assert.equal(manLent.body.department_loan_rev, 1);
    const manAudit = f.db.prepare("SELECT * FROM pdam_asset_audit WHERE request_id='r3a-man-lent'").get();
    const manDetail = JSON.parse(manAudit.detail_json);
    assert.equal(manDetail.actor, "operator");
    assert.equal(manDetail.before.asset_state, "AVAILABLE");
    assert.equal(manDetail.after.asset_state, "LENT_OUT");
    assert.equal(manDetail.after.department_loan_state, "ACTIVE");

    // Merging LENT_OUT manual asset into a newly enrolled PDA preserves LENT_OUT as PENDING_SYNC and blocks borrow
    const keyM = "9".repeat(64);
    const tokM = "a".repeat(64);
    const hashM = createHash("sha256").update(tokM).digest("hex");
    f.db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:" + keyM, JSON.stringify({ serial_normalized: "MANR3A", model: "DT50", launcher_version: "0.4.17" }));
    assert.equal((await f.admin("enroll", { device_key: keyM, credential_hash: hashM })).status, 200);
    const mergedBorrow = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 }, keyM, tokM);
    assert.equal(mergedBorrow.status, 409);
    assert.equal(mergedBorrow.body.error_code, "PDA_DEPARTMENT_LENT_OUT");

    // 2. 2A: Enrolled idle 0.4.17 PDA A -> LENT_OUT enters PENDING_SYNC, immediately blocks online & offline borrow
    const lentA = await f.admin("asset/update", {
      device_key: f.key,
      serial: "SYNTHETIC-A",
      request_id: "r3a-pda-lent",
      expected_asset_revision: 1,
      asset_state: "LENT_OUT",
      allow_loan_recall: false,
    });
    assert.equal(lentA.status, 200);
    assert.equal(lentA.body.asset_state, "LENT_OUT");
    assert.equal(lentA.body.department_loan_state, "PENDING_SYNC");
    assert.equal(lentA.body.department_loan_rev, 1);

    // Online borrow blocked immediately while PENDING_SYNC
    const blockedOnline = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(blockedOnline.status, 409);
    assert.equal(blockedOnline.body.error_code, "PDA_DEPARTMENT_LENT_OUT");

    // PDA A syncs and receives borrow_blocked=true, department_loan_state=PENDING_SYNC, rev=1
    const dSync1 = await f.device("sync", { policy_rev: 0, department_loan_v1: true });
    assert.equal(dSync1.status, 200);
    assert.equal(dSync1.body.asset_state, "LENT_OUT");
    assert.equal(dSync1.body.department_loan_state, "PENDING_SYNC");
    assert.equal(dSync1.body.department_loan_rev, 1);
    assert.equal(dSync1.body.borrow_blocked, true);

    // PDA A ACKs rev=1 with journal_pending=false -> promotes to ACTIVE
    const dSyncAck = await f.device("sync", { policy_rev: 0, department_loan_v1: true, department_loan_ack_rev: 1, journal_pending: false });
    assert.equal(dSyncAck.status, 200);
    assert.equal(dSyncAck.body.department_loan_state, "ACTIVE");
    assert.equal(dSyncAck.body.borrow_blocked, true);

    // 3. 2A: Manager returns PDA A to AVAILABLE -> rev=2, NONE, online borrow allowed again
    const retA = await f.admin("asset/update", {
      device_key: f.key,
      serial: "SYNTHETIC-A",
      request_id: "r3a-pda-return",
      expected_asset_revision: 2,
      asset_state: "AVAILABLE",
      allow_loan_recall: false,
    });
    assert.equal(retA.status, 200);
    assert.equal(retA.body.asset_state, "AVAILABLE");
    assert.equal(retA.body.department_loan_state, "NONE");
    assert.equal(retA.body.department_loan_rev, 2);

    // Stale ACK with old rev=1 after returning to AVAILABLE must NOT resurrect LENT_OUT
    const staleAck = await f.device("sync", { policy_rev: 0, department_loan_v1: true, department_loan_ack_rev: 1, journal_pending: false });
    assert.equal(staleAck.status, 200);
    assert.equal(staleAck.body.asset_state, "AVAILABLE");
    assert.equal(staleAck.body.department_loan_state, "NONE");
    assert.equal(staleAck.body.department_loan_rev, 2);
    assert.equal(staleAck.body.borrow_blocked, false);

    // Borrow now succeeds cleanly
    const borrowOk = await f.device("borrow", { employee_code: "NV001", expected_revision: 0 });
    assert.equal(borrowOk.status, 200);

    // 4. 1A: With active MNV session (even after preview), LENT_OUT is strictly rejected even without allow_loan_recall
    const revBefore1A = f.db.prepare("SELECT asset_revision FROM pdam_asset WHERE device_key=?").get(f.key).asset_revision;
    const reject1A = await f.admin("asset/update", {
      device_key: f.key,
      request_id: "r3a-1a-reject",
      expected_asset_revision: revBefore1A,
      asset_state: "LENT_OUT",
    });
    assert.equal(reject1A.status, 409);
    assert.equal(reject1A.body.reason, "LOAN_ACTIVE");
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session, borrowOk.body.session);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_picker_revoke_outbox").get().n, 0);

    // 5. Legacy Launcher (<0.4.17) on PDA B cannot be set to LENT_OUT
    const legacyRefused = await f.admin("asset/update", {
      device_key: f.keyB,
      request_id: "r3a-legacy-refuse",
      expected_asset_revision: 1,
      asset_state: "LENT_OUT",
      allow_loan_recall: false,
    });
    assert.equal(legacyRefused.status, 409);
    assert.equal(legacyRefused.body.error_code, "LAUNCHER_UPGRADE_REQUIRED");
  } finally {
    f.db.close();
  }
});

test("PACK3 R3 Part B.1: OWNER business operations reject email/login sessions and accept only SUPRA OTP PDA or OTP EXE business-proof with anti-replay", async () => {
  const f = createFixture();
  try {
    f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Owner B1','ACTIVE','ROOT','owner-b1')");
    const b1Client = "11111111-1111-4111-8111-111111111111";
    await f.call("admin", "register", { client_id: b1Client, history_cursor: 0 }, { "x-pdam-actor": "owner-b1" });
    assert.equal((await f.call("admin", "add-asset", { client_id: b1Client, serial: "MANB1TEST", condition_state: "INTACT", asset_state: "AVAILABLE", exterior: "GOOD" }, { "x-pdam-actor": "owner-b1" })).status, 200);

    // 1. Direct email_otp login session MUST be rejected on delete-device (even via direct API call)
    const emailLogin = await f.call("auth", "create", { auth_channel: "email_otp" }, { "x-pdam-actor": "owner-b1" });
    assert.equal(emailLogin.status, 200);
    const emailHash = createHash("sha256").update(emailLogin.body.token).digest("hex");
    const delWithEmail = await f.call("admin", "delete-device", { client_id: b1Client, serial: "MANB1TEST", expected_revision: 1, mode: "normal", idempotency_key: "b1-email-del" }, { "x-pdam-actor": "owner-b1", "x-pdam-maintenance-auth": emailHash });
    assert.equal(delWithEmail.status, 403);
    assert.equal(delWithEmail.body.error, "AUTH_DENIED");

    // 2. Obtain business-proof via SUPRA OTP PDA (fleet key) -> succeeds and allows delete-device
    const fk = await f.call("admin", "fleet-key", { client_id: b1Client }, { "x-pdam-actor": "owner-b1" });
    const seed = createHmac("sha256", Buffer.from(fk.body.secret, "hex")).update("SUPRA-PDA-AUTHENTICATOR-FLEET-V1").digest();
    const stepNow = Math.floor(Date.now() / 30000);
    const makeTotp = (keyBuf, step) => {
      const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(step));
      const mac = createHmac("sha1", keyBuf).update(buf).digest();
      const o = mac[mac.length - 1] & 15;
      return String((((mac[o] & 127) << 24) | ((mac[o + 1] & 255) << 16) | ((mac[o + 2] & 255) << 8) | (mac[o + 3] & 255)) % 1000000).padStart(6, "0");
    };
    const fleetCode = makeTotp(seed, stepNow);
    const bp1 = await f.call("auth", "business-proof", { token: emailLogin.body.token, code: fleetCode }, { "x-pdam-actor": "owner-b1" });
    assert.equal(bp1.status, 200);

    // Replay of same SUPRA OTP PDA code -> rejected 401
    const bpReplay = await f.call("auth", "business-proof", { token: emailLogin.body.token, code: fleetCode }, { "x-pdam-actor": "owner-b1" });
    assert.equal(bpReplay.status, 401);

    // Business-proof token succeeds on delete-device
    const bp1Hash = createHash("sha256").update(bp1.body.token).digest("hex");
    const syncB1 = await f.call("admin", "sync", { client_id: b1Client, state_cursor: 0, delete_v1: true }, { "x-pdam-actor": "owner-b1" });
    const manB1 = syncB1.body.devices.find((d) => d.serial === "MANB1TEST");
    assert.ok(manB1);
    const delWithFleet = await f.call("admin", "delete-device", { client_id: b1Client, device_key: manB1.device_key, serial: "MANB1TEST", expected_revision: manB1.state_rev, mode: "normal", idempotency_key: "b1-fleet-del" }, { "x-pdam-actor": "owner-b1", "x-pdam-maintenance-auth": bp1Hash });
    assert.equal(delWithFleet.status, 200);
    assert.equal(delWithFleet.body.deleted, true);

    // 3. Personal OTP EXE (pdam_totp) also accepted by business-proof, with replay protection
    const begin = await f.call("auth", "totp-begin", { token: emailLogin.body.token }, { "x-pdam-actor": "owner-b1" });
    assert.equal(begin.status, 200);
    const personalKey = Buffer.from(begin.body.secret, "hex");
    const confirmCode = makeTotp(personalKey, stepNow - 1);
    assert.equal((await f.call("auth", "totp-confirm", { token: emailLogin.body.token, code: confirmCode }, { "x-pdam-actor": "owner-b1" })).status, 200);
    const exeCode = makeTotp(personalKey, stepNow);
    const bpExe = await f.call("auth", "business-proof", { token: emailLogin.body.token, code: exeCode }, { "x-pdam-actor": "owner-b1" });
    assert.equal(bpExe.status, 200);
    // Replay of personal OTP EXE rejected
    assert.equal((await f.call("auth", "business-proof", { token: emailLogin.body.token, code: exeCode }, { "x-pdam-actor": "owner-b1" })).status, 401);

    // Revoked session cannot mint business-proof
    assert.equal((await f.call("auth", "revoke", { token: emailLogin.body.token }, { "x-pdam-actor": "owner-b1" })).status, 200);
    const nextExeCode = makeTotp(personalKey, stepNow + 1);
    assert.equal((await f.call("auth", "business-proof", { token: emailLogin.body.token, code: nextExeCode }, { "x-pdam-actor": "owner-b1" })).status, 401);
  } finally {
    f.db.close();
  }
});
