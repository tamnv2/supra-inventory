import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = fileURLToPath(new URL("../tools/r2-core-migration-plan.ps1", import.meta.url));
const powershell = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "pwsh";
const hash = (letter) => letter.repeat(64);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const id = (letter) => `local_${letter.repeat(32)}`;
const parseJson = (text) => JSON.parse(text.replace(/^\uFEFF/, ""));
const run = (input, options = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "r2-core-migration-"));
  const inputFile = join(dir, "core.json"); const manifest = join(dir, "manifest.json"); const checkpoint = join(dir, "checkpoint.json");
  writeFileSync(inputFile, JSON.stringify({ records: input }));
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-InputFile", inputFile, "-ManifestFile", manifest, "-CheckpointFile", checkpoint, "-Limit", String(options.limit ?? 100)];
  if (options.cursor) args.push("-Cursor", options.cursor); if (options.prior) { const prior = join(dir, "prior.json"); writeFileSync(prior, JSON.stringify(options.prior)); args.push("-PriorCheckpointFile", prior); }
  const output = parseJson(execFileSync(powershell, args, { encoding: "utf8" }));
  return { output, manifest: parseJson(readFileSync(manifest, "utf8")), checkpoint: parseJson(readFileSync(checkpoint, "utf8")), dir, inputFile };
};

test("Core-only planner classifies every migration state without cloud access", () => {
  const body = "sealed payload"; const bodyHash = sha256(body);
  const verified = { log_id: id("a"), received_at: "2027-01-01T00:00:00.000Z", content_text: body, source: "WEB", bundle_id: hash("b"), r2_client_content_sha256: bodyHash, r2_state: "ARCHIVE_SYNCED", r2_object_key: `v2/WEB/${hash("b")}.json.gz`, r2_sha256: hash("c"), r2_compressed_sha256: hash("d"), r2_archived_at: "2027-01-01T01:00:00.000Z" };
  const rows = [verified, { log_id: id("e"), received_at: "2027-01-01T00:01:00.000Z", content_text: body, source: "WEB", bundle_id: hash("e"), r2_client_content_sha256: bodyHash, r2_state: "PENDING" }, { log_id: id("f"), received_at: "2027-01-01T00:02:00.000Z", content_text: "", source: "WEB" }, { ...verified, log_id: id("1"), received_at: "2027-01-01T00:03:00.000Z", r2_state: "PENDING", r2_object_key: "v2/WEB/x" }, { ...verified, log_id: id("2"), received_at: "2027-01-01T00:04:00.000Z", r2_object_key: "v2/WEB/wrong.json.gz" }, { ...verified, log_id: id("3"), received_at: "2027-01-01T00:05:00.000Z", quarantined: true }, { log_id: id("4"), received_at: "2027-01-01T00:06:00.000Z", content_text: "legacy", source: "WEB", r2_state: "PENDING" }];
  const result = run(rows);
  assert.deepEqual(result.manifest.entries.map((entry) => entry.status), ["ALREADY_VERIFIED", "PENDING", "MISSING_PAYLOAD", "PARTIAL_RECEIPT", "CONFLICT", "QUARANTINED", "PENDING"]);
  assert.equal(result.manifest.safeguards.includes("No Drive inspection"), true);
});

test("planner detects duplicate identity and resumes with an exclusive stable cursor", () => {
  const duplicate = { log_id: id("a"), received_at: "2027-01-01T00:00:00.000Z", content_text: "same", source: "WEB" };
  const later = { log_id: id("b"), received_at: "2027-01-01T00:01:00.000Z", content_text: "later", source: "WEB" };
  const first = run([duplicate, { ...duplicate }, later], { limit: 2 });
  assert.deepEqual(first.manifest.entries.map((entry) => entry.status), ["DUPLICATE_SAME_ID_HASH", "DUPLICATE_SAME_ID_HASH"]);
  const second = run([duplicate, { ...duplicate }, later], { cursor: first.output.next_cursor });
  assert.deepEqual(second.manifest.entries.map((entry) => entry.log_id), [id("b")]);
});

test("verified ledger entry is classified as migrated only with exact payload fingerprint", () => {
  const row = { log_id: id("a"), received_at: "2027-01-01T00:00:00.000Z", content_text: "sealed", source: "WEB" };
  const sha = sha256("sealed");
  const result = run([row], { prior: { entries: [{ fingerprint: `${id("a")}:${sha}`, status: "MIGRATED_VERIFIED" }] } });
  assert.equal(result.manifest.entries[0].status, "MIGRATED_VERIFIED");
});

test("planner source contains no network or mutation client", () => {
  const source = readFileSync(join(root, "tools", "r2-core-migration-plan.ps1"), "utf8");
  assert.doesNotMatch(source, /Invoke-(RestMethod|WebRequest)|wrangler|R2\.put|fetch\(/i);
  assert.match(source, /OUTPUT_EXISTS_REFUSING_TO_OVERWRITE/);
});
