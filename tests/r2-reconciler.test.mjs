import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("R2 reconciler retries only through R2 and retains with delete-before-Core receipt", () => {
  const logs = read("service/src/runtime-logs.ts");
  const worker = read("service/src/d173-background-worker.ts");
  const retryStart = logs.indexOf("export async function reconcileR2RuntimeLogArchives");
  const retentionStart = logs.indexOf("export async function reconcileR2RuntimeLogRetention");
  const retention = logs.slice(retentionStart);
  const retry = logs.slice(retryStart, retentionStart);
  assert.ok(retryStart >= 0 && retentionStart > retryStart);
  assert.match(retry, /r2-retry-candidates/);
  assert.doesNotMatch(retry, /Google|Drive|refreshGoogle/);
  assert.match(retry, /markR2Retryable/);
  assert.match(retention, /r2-retention-candidates/);
  assert.match(retention, /R2_RETENTION_IDENTITY_CONFLICT/);
  assert.ok(retention.indexOf("R2_LOG_ARCHIVE.delete") < retention.indexOf("r2-retention-deleted"));
  assert.match(worker, /reconcileR2RuntimeLogArchives/);
  assert.match(worker, /reconcileR2RuntimeLogRetention/);
});
