import test from "node:test";
import assert from "node:assert/strict";
import {
  AI_GRANT_MAX_PAGE,
  aiGrantCanDownload,
  aiGrantCanReadRecords,
  aiGrantInput,
  aiGrantPublic,
  aiGrantReadQuery,
  aiGrantRecordAllowed,
  aiGrantScope,
} from "../service/src/r2-ai-grant.ts";

const now = Date.parse("2027-01-02T00:00:00.000Z");
const hash = "a".repeat(64);
const patterns = { version: /^[A-Za-z0-9._+~-]{1,80}$/, shift: /^[A-Za-z0-9._:-]{1,32}$/ };

function body(overrides = {}) {
  return {
    grant_id: "11111111-2222-3333-4444-555555555555",
    label: "AI phân tích log Beta",
    token_sha256: hash,
    actor_id: "root-user",
    sources: ["WEB", "ANDROID"],
    data_from: "2026-12-01T00:00:00.000Z",
    data_to: "2026-12-31T00:00:00.000Z",
    max_records: 5_000,
    max_downloads: 2,
    expires_at: "2027-01-09T00:00:00.000Z",
    ...overrides,
  };
}

function scopeRow(overrides = {}) {
  return {
    grant_id: "11111111-2222-3333-4444-555555555555",
    label: "AI phân tích log Beta",
    sources_json: JSON.stringify(["ANDROID", "WEB"]),
    data_from: "2026-12-01T00:00:00.000Z",
    data_to: "2026-12-31T00:00:00.000Z",
    max_records: 5_000,
    max_downloads: 2,
    record_count: 0,
    download_count: 0,
    expires_at: "2027-01-09T00:00:00.000Z",
    last_used_at: null,
    use_count: 0,
    created_at: "2027-01-02T00:00:00.000Z",
    actor_id: "root-user",
    revoked_at: null,
    ...overrides,
  };
}

test("a valid grant is normalised and the token is only ever a hash", () => {
  const input = aiGrantInput(body(), now);
  assert.ok(input);
  assert.deepEqual(input.sources, ["ANDROID", "WEB"], "sources are sorted");
  assert.equal(input.tokenHash, hash);
  assert.equal(input.expiresAt, "2027-01-09T00:00:00.000Z");
});

test("unsafe or unbounded grants are refused", () => {
  assert.equal(aiGrantInput(body({ sources: [] }), now), null, "no source");
  assert.equal(aiGrantInput(body({ sources: ["WEB", "WEB"] }), now), null, "duplicate source");
  assert.equal(aiGrantInput(body({ sources: ["WEB", "AUDIT"] }), now), null, "unknown source");
  assert.equal(aiGrantInput(body({ sources: ["WEB", "WEB", "AUDIT"] }), now), null);
  assert.equal(aiGrantInput(body({ token_sha256: "short" }), now), null);
  assert.equal(aiGrantInput(body({ label: "ab" }), now), null, "label too short");
  assert.equal(aiGrantInput(body({ max_records: 0 }), now), null);
  assert.equal(aiGrantInput(body({ max_downloads: 0 }), now), null);
  assert.equal(aiGrantInput(body({ data_to: "2026-11-01T00:00:00.000Z" }), now), null, "inverted window");
  assert.equal(aiGrantInput(body({ expires_at: "2027-01-01T00:00:00.000Z" }), now), null, "already expired");
  assert.equal(aiGrantInput(body({ expires_at: "2027-03-01T00:00:00.000Z" }), now), null, "longer than 30 days");
});

test("status follows revocation first, then expiry", () => {
  assert.equal(aiGrantScope(scopeRow(), now).status, "ACTIVE");
  assert.equal(aiGrantScope(scopeRow({ revoked_at: "2027-01-02T01:00:00.000Z" }), now).status, "REVOKED");
  assert.equal(aiGrantScope(scopeRow({ revoked_at: "2027-01-02T01:00:00.000Z", expires_at: "2027-01-01T00:00:00.000Z" }), now).status, "REVOKED");
  assert.equal(aiGrantScope(scopeRow({ expires_at: "2027-01-01T00:00:00.000Z" }), now).status, "EXPIRED");
  assert.equal(aiGrantScope(scopeRow({ expires_at: "not-a-date" }), now).status, "EXPIRED", "unparsable expiry fails closed");
});

test("reads are clamped to the granted window and refused outside its sources", () => {
  const scope = aiGrantScope(scopeRow(), now);
  const wide = aiGrantReadQuery(scope, { source: "WEB", from: "2026-11-20T00:00:00.000Z", to: "2026-12-20T00:00:00.000Z" }, patterns);
  assert.ok("query" in wide);
  assert.equal(wide.query.from, "2026-12-01T00:00:00.000Z", "clamped up to the grant start");
  assert.equal(wide.query.to, "2026-12-20T00:00:00.000Z", "a narrower request is never widened");
  const past = aiGrantReadQuery(scope, { source: "WEB", from: "2026-12-20T00:00:00.000Z", to: "2027-01-15T00:00:00.000Z" }, patterns);
  assert.ok("query" in past);
  assert.equal(past.query.to, "2026-12-31T00:00:00.000Z", "clamped down to the grant end");
  assert.deepEqual(aiGrantReadQuery(scope, { source: "MANAGER", from: scope.dataFrom, to: scope.dataTo }, patterns), { error: "AI_GRANT_SOURCE_FORBIDDEN" });
  assert.deepEqual(aiGrantReadQuery(scope, { source: "WEB", from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z" }, patterns), { error: "AI_GRANT_WINDOW_FORBIDDEN" });
  assert.deepEqual(aiGrantReadQuery(scope, { source: "WEB", from: scope.dataFrom, to: scope.dataTo, limit: AI_GRANT_MAX_PAGE + 1 }, patterns), { error: "INVALID_AI_READ_QUERY" });
  assert.deepEqual(aiGrantReadQuery(scope, { source: "WEB", from: scope.dataFrom, to: scope.dataTo, cursor: 2_001 }, patterns), { error: "INVALID_AI_READ_QUERY" });
  assert.deepEqual(aiGrantReadQuery(scope, { source: "WEB", from: scope.dataFrom, to: scope.dataTo, severity: "CRASH" }, patterns), { error: "INVALID_AI_READ_QUERY" });
  const longWindow = aiGrantReadQuery(scope, { source: "WEB", from: "2026-11-01T00:00:00.000Z", to: "2026-12-31T00:00:00.000Z" }, patterns);
  assert.deepEqual(longWindow, { error: "AI_GRANT_WINDOW_FORBIDDEN" }, "a single read stays inside 31 days");
});

test("record and download budgets are cumulative, not per request", () => {
  const scope = aiGrantScope(scopeRow(), now);
  assert.equal(aiGrantCanReadRecords(scope, 200), true);
  assert.equal(aiGrantCanReadRecords({ ...scope, recordCount: 4_900 }, 200), false);
  assert.equal(aiGrantCanReadRecords({ ...scope, recordCount: 4_900 }, 100), true);
  assert.equal(aiGrantCanDownload(scope), true);
  assert.equal(aiGrantCanDownload({ ...scope, downloadCount: 2 }), false);
});

test("a record outside the granted source or window is never readable", () => {
  const scope = aiGrantScope(scopeRow(), now);
  assert.equal(aiGrantRecordAllowed(scope, { source: "WEB", received_at: "2026-12-05T00:00:00.000Z" }), true);
  assert.equal(aiGrantRecordAllowed(scope, { source: "ANDROID", received_at: "2026-12-05T00:00:00.000Z" }), true);
  assert.equal(aiGrantRecordAllowed(scope, { source: "LAUNCHER", received_at: "2026-12-05T00:00:00.000Z" }), false);
  assert.equal(aiGrantRecordAllowed(scope, { source: "WEB", received_at: "2026-11-30T23:59:59.999Z" }), false);
  assert.equal(aiGrantRecordAllowed(scope, { source: "WEB", received_at: "2026-12-31T00:00:00.000Z" }), false, "grant end is exclusive");
  assert.equal(aiGrantRecordAllowed(scope, { source: "WEB", received_at: "2027-01-05T00:00:00.000Z" }), false);
});

test("the public grant shape never carries the token hash or a bucket key", () => {
  const scope = aiGrantScope(scopeRow(), now);
  const published = aiGrantPublic(scope);
  assert.equal(published.token_sha256, undefined);
  assert.equal(published.token, undefined);
  assert.equal(JSON.stringify(published).includes(hash), false);
  assert.equal(JSON.stringify(published).includes("object_key"), false);
  assert.equal(published.status, "ACTIVE");
  assert.equal(published.used_records, 0);
});
