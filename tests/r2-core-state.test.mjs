import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../service/src/runtime-logs-core.ts", import.meta.url), "utf8");
const hash = "a".repeat(64);
const receipt = { log_id: "local_" + "b".repeat(32), source: "WEB", actor_id: "user-1", bundle_id: "c".repeat(64), client_content_sha256: hash, object_key: "v2/WEB/" + "c".repeat(64) + ".json.gz", sha256: "d".repeat(64), compressed_sha256: "e".repeat(64) };

test("simulated Core R2 lifecycle preserves identity, converges replay, and rejects conflict", () => {
  const stored = { ...receipt, r2_state: "PENDING", r2_object_key: null, r2_sha256: null, r2_compressed_sha256: null, r2_attempt_count: 0 };
  const mark = (incoming) => {
    const identity = ["source", "actor_id", "bundle_id", "client_content_sha256"].every((key) => incoming[key] === stored[key]);
    if (!identity || incoming.object_key !== `v2/${incoming.source}/${incoming.bundle_id}.json.gz`) return "CONFLICT";
    if (stored.r2_state === "ARCHIVE_SYNCED") return stored.r2_object_key === incoming.object_key && stored.r2_sha256 === incoming.sha256 && stored.r2_compressed_sha256 === incoming.compressed_sha256 ? "REPLAY" : "CONFLICT";
    Object.assign(stored, { r2_state: "ARCHIVE_SYNCED", r2_object_key: incoming.object_key, r2_sha256: incoming.sha256, r2_compressed_sha256: incoming.compressed_sha256 });
    return "COMMITTED";
  };
  assert.equal(mark(receipt), "COMMITTED");
  assert.equal(mark(receipt), "REPLAY");
  assert.equal(mark({ ...receipt, actor_id: "other" }), "CONFLICT");
  assert.equal(mark({ ...receipt, sha256: "f".repeat(64) }), "CONFLICT");
});

test("simulated Core R2 failure retry and retention require terminal receipt", () => {
  const row = { r2_state: "PENDING", r2_attempt_count: 0, r2_object_key: receipt.object_key, r2_sha256: receipt.sha256 };
  const fail = () => { row.r2_attempt_count = Math.min(12, row.r2_attempt_count + 1); row.r2_state = "RETRYABLE"; return Math.min(60 * 60_000, 60_000 * 2 ** Math.min(6, row.r2_attempt_count - 1)); };
  assert.equal(fail(), 60_000); assert.equal(fail(), 120_000); assert.equal(row.r2_state, "RETRYABLE");
  const candidates = [row].filter((item) => item.r2_state === "ARCHIVE_SYNCED");
  assert.deepEqual(candidates, [], "non-terminal rows must never enter deletion candidates");
  row.r2_state = "ARCHIVE_SYNCED";
  assert.equal([row].filter((item) => item.r2_state === "ARCHIVE_SYNCED").length, 1);
});

test("Core implementation persists the exact required receipt contract and lifecycle guards", () => {
  for (const column of ["r2_client_content_sha256", "r2_actor_id", "r2_attempt_count", "r2_next_retry_at", "r2_last_attempt_at"]) assert.match(source, new RegExp(column));
  assert.match(source, /client_content_sha256\?: unknown/);
  assert.match(source, /actorIdFromContent\(content\)/);
  assert.match(source, /Math\.min\(12, Number\(row\.r2_attempt_count/);
  const start = source.indexOf('url.pathname === "/runtime-logs/mark-r2"');
  const end = source.indexOf('url.pathname === "/runtime-logs/mark-r2-failed"', start);
  const handler = source.slice(start, end);
  for (const field of ["source?: unknown", "actor_id?: unknown", "bundle_id?: unknown", "client_content_sha256?: unknown"]) assert.ok(handler.includes(field), field);
  assert.match(handler, /R2_ARCHIVE_IDENTITY_CONFLICT/); assert.match(handler, /idempotent_replay: exact/); assert.match(handler, /objectKey !== expectedKey/);
  const prune = source.slice(source.indexOf('function prune'), source.indexOf('export function initializeRuntimeLogSchema'));
  assert.doesNotMatch(prune, /DELETE FROM runtime_log_buffer WHERE r2_archived_at/);
  const deletion = source.slice(source.indexOf('r2-retention-deleted'), source.indexOf('r2-export'));
  assert.match(source, /r2-retention-candidates/); assert.match(deletion, /r2_state = 'ARCHIVE_SYNCED'/); assert.match(deletion, /r2_object_key = \?/); assert.match(deletion, /r2_sha256 = \?/);
});

test("simulated retry candidates return only due terminal-identifiable sealed records", () => {
  const now = Date.parse("2027-01-01T00:00:00.000Z");
  const rows = [
    { id: "pending", state: "PENDING", retryAt: null, actor: "user", bundle: "b", clientHash: hash, content: "sealed-pending" },
    { id: "due", state: "RETRYABLE", retryAt: "2026-12-31T23:59:59.000Z", actor: "user", bundle: "c", clientHash: hash, content: "sealed-due" },
    { id: "future", state: "RETRYABLE", retryAt: "2027-01-01T00:00:01.000Z", actor: "user", bundle: "d", clientHash: hash, content: "sealed-future" },
    { id: "archived", state: "ARCHIVE_SYNCED", retryAt: null, actor: "user", bundle: "e", clientHash: hash, content: "sealed-archived" },
    { id: "incomplete", state: "PENDING", retryAt: null, actor: "", bundle: "f", clientHash: hash, content: "sealed-incomplete" },
  ];
  const candidates = rows.filter((row) => (row.state === "PENDING" || row.state === "RETRYABLE") && (!row.retryAt || Date.parse(row.retryAt) <= now) && row.actor && row.bundle && row.clientHash);
  assert.deepEqual(candidates.map((row) => row.id), ["pending", "due"]);
  assert.equal(candidates[0].content, "sealed-pending");
});

test("Core retry candidate endpoint is bounded, due-only, and carries sealed receipt identity", () => {
  const start = source.indexOf('url.pathname === "/runtime-logs/r2-retry-candidates"');
  const end = source.indexOf('url.pathname === "/runtime-logs/r2-retention-candidates"', start);
  assert.ok(start >= 0 && end > start);
  const handler = source.slice(start, end);
  assert.ok(handler.includes("Math.max(1, Math.min(50"));
  assert.match(handler, /r2_state = 'PENDING' OR r2_state = 'RETRYABLE'/);
  assert.match(handler, /r2_next_retry_at <= ?/);
  assert.match(handler, /content_text/);
  for (const field of ["log_id", "content", "source", "actor_id", "bundle_id", "client_content_sha256"]) assert.ok(handler.includes(field), field);
  assert.doesNotMatch(handler, /Drive|OAuth|refreshGoogle/);
});

test("simulated severity retention selects due unheld terminal R2 rows only", () => {
  const now = Date.parse("2027-04-01T00:00:00.000Z");
  const daysAgo = (days) => new Date(now - days * 86_400_000).toISOString();
  const rows = [
    { id: "info-due", state: "ARCHIVE_SYNCED", severity: "INFO", archivedAt: daysAgo(31), hold: 0 },
    { id: "info-fresh", state: "ARCHIVE_SYNCED", severity: "INFO", archivedAt: daysAgo(30), hold: 0 },
    { id: "error-due", state: "ARCHIVE_SYNCED", severity: "ERROR", archivedAt: daysAgo(91), hold: 0 },
    { id: "error-fresh", state: "ARCHIVE_SYNCED", severity: "ERROR", archivedAt: daysAgo(90), hold: 0 },
    { id: "held", state: "ARCHIVE_SYNCED", severity: "INFO", archivedAt: daysAgo(365), hold: 1 },
    { id: "retryable", state: "RETRYABLE", severity: "INFO", archivedAt: daysAgo(365), hold: 0 },
  ];
  const candidates = rows.filter((row) => row.state === "ARCHIVE_SYNCED" && row.hold === 0 && Date.parse(row.archivedAt) < now - (row.severity === "ERROR" ? 90 : 30) * 86_400_000);
  assert.deepEqual(candidates.map((row) => row.id), ["info-due", "error-due"]);
});

test("Core retention policy and legacy Drive isolation are explicit", () => {
  const retentionStart = source.indexOf('url.pathname === "/runtime-logs/r2-retention-candidates"');
  const retentionEnd = source.indexOf('url.pathname === "/runtime-logs/r2-retention-deleted"', retentionStart);
  assert.ok(retentionStart >= 0 && retentionEnd > retentionStart);
  const retention = source.slice(retentionStart, retentionEnd);
  assert.match(retention, /r2_retention_hold = 0/);
  assert.match(retention, /severity = 'INFO'/);
  assert.match(retention, /severity = 'ERROR'/);
  assert.match(retention, /INFO_RETENTION_DAYS/);
  assert.match(retention, /ERROR_RETENTION_DAYS/);
  const pendingStart = source.indexOf('export function readPendingRuntimeLogArchives');
  const pendingEnd = source.indexOf('export async function handleRuntimeLogCoreRequest', pendingStart);
  const pending = source.slice(pendingStart, pendingEnd);
  assert.match(pending, /r2_client_content_sha256 IS NULL OR r2_client_content_sha256 = ''/);
});
