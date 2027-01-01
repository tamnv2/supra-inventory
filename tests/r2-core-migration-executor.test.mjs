import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const core = read("service/src/runtime-logs-core.ts");
const worker = read("service/src/index.ts");
const config = read("service/wrangler.beta.toml");

test("R2 Core migration is ROOT-only, separately capability-bound, and bounded", () => {
  assert.match(worker, /api\/root\/r2-log-migration\/runs/);
  assert.match(worker, /requireUser\(request, env, \["ROOT"\]\)/);
  assert.match(worker, /verifyCurrentAuthenticationProof/);
  assert.match(worker, /scope: "r2-logs:migrate"/);
  assert.match(worker, /migrationCoreJson/);
  assert.match(worker, /R2_MIGRATION_CAPABILITY_REQUIRED/);
  assert.match(core, /capability_sha256/);
  assert.match(core, /actor_id=.*actor_uid=.*capability_sha256/s);
  assert.match(core, /canarySize < 25 || canarySize > 100/);
  assert.match(core, /toMs - fromMs > 31 \* 86_400_000/);
  assert.doesNotMatch(worker.slice(worker.indexOf("api/root/r2-log-migration")), /r2-logs:read/);
});

test("migration has durable Core ledger, deterministic idempotency, and no Drive path", () => {
  assert.match(core, /CREATE TABLE IF NOT EXISTS r2_log_migration_run/);
  assert.match(core, /CREATE TABLE IF NOT EXISTS r2_log_migration_item/);
  assert.match(core, /UNIQUE\(actor_id, request_id\)/);
  assert.match(core, /migration\/v1\/\$\{source\}\/\$\{logId\}\/\$\{sourceSha256\}/);
  const migrationStart = core.lastIndexOf("if (url.pathname === \"/runtime-logs/r2-migration/runs\"");
  const executor = core.slice(migrationStart, core.indexOf("if (url.pathname.startsWith(\"/runtime-logs/day-folder\"))", migrationStart));
  assert.doesNotMatch(executor, /drive_file_id|GOOGLE_DRIVE|mark-drive|DELETE FROM runtime_log_buffer/i);
  assert.match(executor, /onlyIf: \{ etagDoesNotMatch: "\*" \}/);
  assert.match(core, /pipeThrough\(new DecompressionStream\("gzip"\)\)/);
  assert.match(executor, /R2_OBJECT_CONFLICT/);
  assert.match(executor, /SOURCE_CHANGED/);
  assert.match(executor, /ALREADY_VERIFIED/);
  assert.match(executor, /PARTIAL_RECEIPT/);
  assert.match(executor, /R2_MIGRATION_EXPIRED/);
  assert.match(executor, /capability_sha256=\?/);
});

test("private R2 binding is deployed to both Worker and Core executor", () => {
  assert.match(config, /binding = "R2_LOG_ARCHIVE"/);
  assert.match(core, /R2_LOG_ARCHIVE\?: R2Bucket/);
  assert.match(read("service/src/core.ts"), /handleRuntimeLogCoreRequest\(this.state, request, this.env\)/);
});
