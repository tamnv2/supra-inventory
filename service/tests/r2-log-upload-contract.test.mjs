import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("./") && !specifier.endsWith(".ts") && !specifier.endsWith(".mjs") && !specifier.endsWith(".js")) {
      return nextResolve(specifier + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
});

const { initializeRuntimeLogSchema, handleRuntimeLogCoreRequest } = await import("../src/runtime-logs-core.ts");
const { uploadRuntimeLog, uploadAgentRuntimeLog } = await import("../src/runtime-logs.ts");
const { readBoundedJsonBody, rawJsonMemberText, verifySealedPayloadHash } = await import("../src/runtime-log-payload.ts");

const sha256 = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const ACTOR = { user_id: "pda-user-1", employee_code: "VC129", display_name: "PDA vc129", role: "REPORTER" };
const AGENT_ACTOR = { user_id: "agent-vps-1", employee_code: "AG01", display_name: "Agent v204", role: "ADMIN" };

function stateFor(db) {
  const sql = {
    exec(sqlText, ...args) {
      const statement = db.prepare(sqlText);
      if (/^\s*(SELECT|PRAGMA)/i.test(sqlText) || /\bRETURNING\b/i.test(sqlText)) {
        return { toArray: () => statement.all(...args) };
      }
      const info = statement.run(...args);
      return { toArray: () => [], changes: Number(info?.changes || 0) };
    },
  };
  return {
    storage: {
      sql,
      transactionSync(callback) {
        db.exec("BEGIN IMMEDIATE");
        try { callback(); db.exec("COMMIT"); }
        catch (error) { db.exec("ROLLBACK"); throw error; }
      },
    },
  };
}

/** In-memory R2 with the conditional PUT and readback the archive path relies on. */
function fakeR2() {
  const objects = new Map();
  return {
    objects,
    async head(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return { key, size: entry.bytes.byteLength, customMetadata: entry.customMetadata };
    },
    async put(key, value, options = {}) {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
      const bytes = value instanceof Uint8Array
        ? new Uint8Array(value)
        : new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, { bytes, customMetadata: options?.customMetadata || {} });
      return { key, size: bytes.byteLength };
    },
    async get(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return { key, body: new Response(entry.bytes).body, customMetadata: entry.customMetadata };
    },
  };
}

function makeEnv() {
  const db = new DatabaseSync(":memory:");
  const state = stateFor(db);
  initializeRuntimeLogSchema(state);
  const bucket = fakeR2();
  // A DurableObjectStub accepts (url, init) as well as a Request; normalise it
  // so the real Core router sees the same Request the Worker would send.
  const coreStub = {
    fetch: (input, init) => handleRuntimeLogCoreRequest(state, input instanceof Request ? input : new Request(input, init)),
  };
  const env = {
    INVENTORY_CORE: { idFromName: (name) => name, get: () => coreStub },
    R2_LOG_ARCHIVE: bucket,
  };
  return {
    env,
    db,
    bucket,
    rows: () => db.prepare("SELECT log_id, source, r2_state, r2_client_content_sha256, r2_object_key, content_text FROM runtime_log_buffer ORDER BY rowid").all(),
  };
}

/**
 * Báo hàng vc129 (org.json) request bytes. The client seals
 * sha256(payload.toString()) and then embeds that exact text in the envelope,
 * so the escaped slash survives into the request and must be what the Worker
 * verifies. Real captured payloads differ from JavaScript output by that byte.
 */
const ANDROID_PAYLOAD_TEXT = '{"journal":"tăng ca\\/bật sớm","note":"a/b","shift":"ca 3"}';
const ANDROID_BUNDLE_ID = "a".repeat(32);

function androidRequestBody(payloadText = ANDROID_PAYLOAD_TEXT, overrides = {}) {
  const contentSha256 = overrides.content_sha256 || sha256(payloadText);
  const envelope = {
    source: "ANDROID",
    severity: "INFO",
    reason: "scheduled_d171",
    generated_at: "2027-01-01T16:51:34.000Z",
    bundle_id: overrides.bundle_id || ANDROID_BUNDLE_ID,
    boundary_id: "",
    trace_id: "",
    content_sha256: contentSha256,
    receipt_capabilities: ["archive_receipt_v2"],
    device: { device_id: "pda-vc129", model: "PDA" },
  };
  const head = Object.entries(envelope)
    .map((entry) => JSON.stringify(entry[0]) + ":" + JSON.stringify(entry[1]))
    .join(",");
  return "{" + head + ',"payload":' + payloadText + "}";
}

test("Android org.json slash escape breaks the canonical-only hash (reproduces RUNTIME_LOG_CONTENT_HASH_MISMATCH)", async () => {
  const parsed = JSON.parse(ANDROID_PAYLOAD_TEXT);
  assert.equal(ANDROID_PAYLOAD_TEXT.includes("\\/"), true, "fixture must carry the escaped slash byte");
  // Two real representations of one value: this byte difference is the defect.
  assert.notEqual(sha256(ANDROID_PAYLOAD_TEXT), sha256(JSON.stringify(parsed)));
  assert.equal(rawJsonMemberText(androidRequestBody(), "payload").raw, ANDROID_PAYLOAD_TEXT);

  const { env } = makeEnv();
  const body = JSON.parse(androidRequestBody());
  // Old behaviour: only JSON.stringify(body.payload) was compared, so a valid
  // Android upload failed closed and the Worker answered 502 LOG_UPLOAD_FAILED.
  await assert.rejects(
    () => uploadRuntimeLog(env, ACTOR, body, false, null),
    /RUNTIME_LOG_CONTENT_HASH_MISMATCH/,
  );
  // The raw member is the representation the client actually sealed.
  assert.equal(await verifySealedPayloadHash(androidRequestBody(), body.payload, body.content_sha256), "RAW_MEMBER");
});

test("Android vc129 upload through a real Request archives to R2 with a v2 receipt", async () => {
  const { env, bucket, rows } = makeEnv();
  const requestBytes = androidRequestBody();
  const request = new Request("https://inventory.supra.cc.cd/api/logs/upload", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: requestBytes,
  });
  const read = await readBoundedJsonBody(request);
  assert.equal(read.tooLarge, false);
  assert.equal(read.rawBodyText, requestBytes);

  const receipt = await uploadRuntimeLog(env, ACTOR, read.body, false, read.rawBodyText);
  assert.equal(receipt.receipt_version, 2);
  assert.equal(receipt.status, "ARCHIVE_SYNCED");
  assert.equal(receipt.durable, true);
  assert.equal(receipt.archived, true);
  assert.equal(receipt.content_verified, true);
  assert.equal(receipt.bundle_id, ANDROID_BUNDLE_ID);
  assert.equal(receipt.content_sha256, sha256(ANDROID_PAYLOAD_TEXT));
  assert.match(receipt.receipt_id, /^local_[a-f0-9]{32}$/);
  assert.equal(Number.isFinite(Date.parse(receipt.stored_at)), true);

  const stored = rows();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].source, "ANDROID");
  assert.equal(stored[0].r2_state, "ARCHIVE_SYNCED");
  assert.equal(stored[0].r2_object_key, "v2/ANDROID/" + ANDROID_BUNDLE_ID + ".json.gz");
  assert.equal(bucket.objects.size, 1);
});

test("hash comparison accepts both real client representations and rejects everything else", async () => {
  const cases = [
    { name: "vietnamese plus slash", payload: '{"text":"tăng ca/bật sớm"}' },
    { name: "escaped slash", payload: '{"text":"tăng ca\\/bật sớm"}' },
    { name: "emoji astral", payload: '{"text":"ca 3 🚚"}' },
    { name: "backslash and quote", payload: '{"text":"C:\\\\logs\\\\a \\"q\\""}' },
    { name: "CRLF and tab", payload: '{"text":"line1\\r\\nline2\\ttab"}' },
    { name: "numbers null bool", payload: '{"n":1.5,"e":1e21,"i":-7,"z":null,"b":true}' },
    { name: "nested object and array", payload: '{"a":{"b":{"c":[1,{"d":"/x/"}]}}}' },
    { name: "key order kept as sent", payload: '{"z":1,"a":2,"m":3}' },
    { name: "empty payload", payload: "{}" },
  ];
  for (const item of cases) {
    const { env } = makeEnv();
    const body = JSON.parse(androidRequestBody(item.payload));
    assert.equal(
      await verifySealedPayloadHash(androidRequestBody(item.payload), body.payload, sha256(item.payload)),
      "RAW_MEMBER",
      "raw member must verify: " + item.name,
    );
    const receipt = await uploadRuntimeLog(env, ACTOR, body, false, androidRequestBody(item.payload));
    assert.equal(receipt.status, "ARCHIVE_SYNCED", "archive must succeed: " + item.name);
  }

  const { env, rows } = makeEnv();
  const wrongHash = "b".repeat(64);
  const badText = androidRequestBody(ANDROID_PAYLOAD_TEXT, { content_sha256: wrongHash });
  await assert.rejects(
    () => uploadRuntimeLog(env, ACTOR, JSON.parse(badText), false, badText),
    /RUNTIME_LOG_CONTENT_HASH_MISMATCH/,
  );
  // Fail closed: a rejected upload leaves no durable row.
  assert.equal(rows().length, 0);
});

test("a malformed or duplicated payload member is refused instead of guessed", async () => {
  const { env, rows } = makeEnv();
  const text = '{"source":"ANDROID","content_sha256":"' + sha256(ANDROID_PAYLOAD_TEXT) +
    '","receipt_capabilities":["archive_receipt_v2"],"payload":' + ANDROID_PAYLOAD_TEXT + ',"payload":{"other":1}}';
  const request = new Request("https://inventory.supra.cc.cd/api/logs/upload", { method: "POST", body: text });
  const read = await readBoundedJsonBody(request);
  const verdict = await verifySealedPayloadHash(read.rawBodyText, read.body.payload, sha256(ANDROID_PAYLOAD_TEXT));
  assert.equal(verdict, "AMBIGUOUS");
  await assert.rejects(
    () => uploadRuntimeLog(env, ACTOR, read.body, false, read.rawBodyText),
    /RUNTIME_LOG_PAYLOAD_MEMBER_AMBIGUOUS/,
  );
  assert.equal(rows().length, 0);
  // A declared hash that is not 64 hex is never accepted as unverifiable.
  assert.equal(await verifySealedPayloadHash(text, {}, "abc123"), "MISMATCH");
});

test("the bounded reader keeps the body byte-exact and refuses oversized or non-object bodies", async () => {
  const bodyText = androidRequestBody();
  const ok = await readBoundedJsonBody(new Request("https://x/api/logs/upload", { method: "POST", body: bodyText }));
  assert.equal(ok.rawBodyText, bodyText);
  assert.equal(ok.tooLarge, false);

  const tooLarge = await readBoundedJsonBody(
    new Request("https://x/api/logs/upload", { method: "POST", body: bodyText }),
    16,
  );
  assert.equal(tooLarge.tooLarge, true);
  assert.equal(tooLarge.rawBodyText, null);
  assert.deepEqual(tooLarge.body, {});

  const declaredTooLarge = await readBoundedJsonBody(
    new Request("https://x/api/logs/upload", {
      method: "POST",
      headers: { "content-length": "999999999" },
      body: bodyText,
    }),
    1024,
  );
  assert.equal(declaredTooLarge.tooLarge, true);

  for (const raw of ["not json", "[1,2,3]", "null", '"text"']) {
    const read = await readBoundedJsonBody(new Request("https://x/api/logs/upload", { method: "POST", body: raw }));
    assert.deepEqual(read.body, {}, "non-object body stays empty: " + raw);
    assert.equal(read.rawBodyText, null);
  }
});

test("a retry of the same sealed payload converges on one row and one receipt", async () => {
  const { env, bucket, rows } = makeEnv();
  const requestBytes = androidRequestBody();
  const first = await uploadRuntimeLog(env, ACTOR, JSON.parse(requestBytes), false, requestBytes);
  const second = await uploadRuntimeLog(env, ACTOR, JSON.parse(requestBytes), false, requestBytes);
  assert.equal(first.receipt_id, second.receipt_id);
  assert.equal(second.status, "ARCHIVE_SYNCED");
  assert.equal(rows().length, 1);
  assert.equal(bucket.objects.size, 1);
});

test("web and server-sealed payloads keep their canonical representation", async () => {
  const payload = { marker: "web", text: "tăng ca/bật sớm" };
  const canonical = JSON.stringify(payload);
  const { env } = makeEnv();
  const body = {
    source: "WEB", severity: "INFO", reason: "scheduled_2027-01-01-06",
    generated_at: "2027-01-01T06:00:00.000Z", bundle_id: "c".repeat(32),
    content_sha256: sha256(canonical), receipt_capabilities: ["archive_receipt_v2"],
    device: { device_id: "inventory-worker" }, payload,
  };
  // Web embeds JSON.stringify(payload) verbatim, so both paths agree.
  const webRequest = JSON.stringify({ ...body, payload });
  assert.equal(await verifySealedPayloadHash(webRequest, payload, sha256(canonical)), "RAW_MEMBER");
  // The Worker checkpoint sealer passes no raw body and seals canonically.
  assert.equal(await verifySealedPayloadHash(null, payload, sha256(canonical)), "CANONICAL_JSON");
  assert.equal((await uploadRuntimeLog(env, ACTOR, body, false, null)).status, "ARCHIVE_SYNCED");
});

function agentBody(kind, bundleSeed, overrides = {}) {
  const content = "AGENT LOG " + kind + "\nSCHEDULE_BOUNDARY=06:00\n";
  return {
    bundle_id: (overrides.bundle_id || sha256("AGENT|" + bundleSeed + "|" + kind)).slice(0, 32),
    source: "AGENT",
    kind,
    filename: kind + "_agent_vps01_20270101_060000.log",
    content,
    content_sha256: overrides.content_sha256 || sha256(content),
    first_at_ms: overrides.first_at_ms === undefined ? 1798761600000 : overrides.first_at_ms,
    last_at_ms: overrides.last_at_ms === undefined ? 1798762200000 : overrides.last_at_ms,
    receipt_capabilities: ["archive_receipt_v2"],
  };
}

test("Agent v204 checkpoint and recovery bundles are accepted instead of HTTP 400", async () => {
  const { env, rows } = makeEnv();
  const checkpoint = await uploadAgentRuntimeLog(env, AGENT_ACTOR, agentBody("checkpoint", "run-1"));
  assert.equal(checkpoint.status, "ARCHIVE_SYNCED");
  assert.equal(checkpoint.receipt_version, 2);

  const recovery = await uploadAgentRuntimeLog(env, AGENT_ACTOR, agentBody("recovery", "run-1"));
  assert.equal(recovery.status, "ARCHIVE_SYNCED");

  const stored = rows();
  assert.equal(stored.length, 2);
  const envelopes = stored.map((row) => JSON.parse(row.content_text));
  assert.deepEqual(envelopes.map((item) => item.reason), ["agent_checkpoint", "agent_recovery"]);
  assert.deepEqual(envelopes.map((item) => item.severity), ["INFO", "INFO"]);
  // Agent intakes stay AGENT, never confused with the Worker WEB checkpoint source.
  assert.deepEqual(envelopes.map((item) => item.source), ["AGENT", "AGENT"]);
});

test("the Agent spool head no longer blocks the bundles queued behind it", async () => {
  const { env, rows } = makeEnv();
  const sequence = ["checkpoint", "recovery", "manual", "scheduled", "session", "crash", "error"];
  for (let index = 0; index < sequence.length; index += 1) {
    const receipt = await uploadAgentRuntimeLog(env, AGENT_ACTOR, agentBody(sequence[index], "seq-" + index));
    assert.equal(receipt.status, "ARCHIVE_SYNCED", "kind must upload: " + sequence[index]);
  }
  const severities = rows().map((row) => {
    const envelope = JSON.parse(row.content_text);
    return [envelope.reason, envelope.severity];
  });
  assert.deepEqual(severities, [
    ["agent_checkpoint", "INFO"],
    ["agent_recovery", "INFO"],
    ["agent_manual", "INFO"],
    ["agent_scheduled", "INFO"],
    ["agent_session", "INFO"],
    ["agent_crash", "ERROR"],
    ["agent_error", "ERROR"],
  ]);
});

test("Agent intake still fails closed on unknown kinds, bad hashes and bad identity", async () => {
  const { env, rows } = makeEnv();
  const unknown = await uploadAgentRuntimeLog(env, AGENT_ACTOR, agentBody("heartbeat", "bad-1")).then(
    () => "ACCEPTED",
    (error) => error.message,
  );
  assert.equal(unknown, "INVALID_AGENT_RUNTIME_LOG");

  const wrongHash = agentBody("checkpoint", "bad-2", { content_sha256: "d".repeat(64) });
  await assert.rejects(
    () => uploadAgentRuntimeLog(env, AGENT_ACTOR, wrongHash),
    /AGENT_RUNTIME_LOG_CONTENT_HASH_MISMATCH/,
  );

  const wrongSource = { ...agentBody("checkpoint", "bad-3"), source: "MANAGER" };
  await assert.rejects(() => uploadAgentRuntimeLog(env, AGENT_ACTOR, wrongSource), /INVALID_AGENT_RUNTIME_LOG/);

  const badTimestamps = { ...agentBody("checkpoint", "bad-4"), last_at_ms: 1 };
  await assert.rejects(() => uploadAgentRuntimeLog(env, AGENT_ACTOR, badTimestamps), /INVALID_AGENT_RUNTIME_LOG/);

  // No legacy receipt capability means the v2 contract is not in force.
  const noCapability = { ...agentBody("checkpoint", "bad-5"), receipt_capabilities: [] };
  await assert.rejects(() => uploadAgentRuntimeLog(env, AGENT_ACTOR, noCapability), /INVALID_AGENT_RUNTIME_LOG/);

  assert.equal(rows().length, 0);
});

