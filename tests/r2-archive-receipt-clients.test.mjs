import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("R2 clients require a complete terminal receipt before pruning", () => {
  const android = read("android/app/src/main/java/cd/cc/supra/inventory/beta/ArchiveReceipt.kt");
  const responder = read("android/app/src/main/java/cd/cc/supra/inventory/beta/AndroidSupportLogResponder.kt");
  const main = read("android/app/src/main/java/cd/cc/supra/inventory/beta/MainActivity.kt");
  const agent = read("relay-agent/AgentLogUploadBridge.cs");
  const web = read("web/src/runtime-logger.ts");
  for (const source of [android, web]) {
    assert.match(source, /receipt_version/);
    assert.match(source, /ARCHIVE_SYNCED/);
    assert.match(source, /content_sha256/);
    assert.match(source, /receipt_id/);
    assert.match(source, /stored_at/);
  }
  assert.match(agent, /archive_receipt_v2/);
  assert.match(agent, /TerminalR2Receipt/);
  assert.match(agent, /ARCHIVE_SYNCED/);
  assert.match(agent, /content_sha256/);
  assert.doesNotMatch(agent, /AppsScript|Firestore.*fallback/);
  assert.match(responder, /ArchiveReceipt\.isTerminal/);
  assert.match(main, /terminalReceipt/);
  assert.match(web, /terminalArchiveReceipt/);
  assert.doesNotMatch(web, /CORE_STAGED\) \{/);
  assert.doesNotMatch(web, /archive_status === "DRIVE_SYNCED"/);
  assert.equal(android.includes('archive_status") == "DRIVE_SYNCED"'), false);
});

test("Manager R2 ingestion authenticates the existing Manager session and fails closed", () => {
  const service = read("service/src/index.ts");
  const logs = read("service/src/runtime-logs.ts");
  const core = read("service/src/runtime-logs-core.ts");
  const start = service.indexOf('url.pathname==="/api/pda-manager/runtime-logs"');
  const end = service.indexOf('url.pathname==="/api/pda-manager/events"', start);
  const handler = service.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes("readBearerToken(request)"));
  for (const required of [
    "pda-manager/v1/auth/check",
    "getUserById(env,String(actor",
    "pdamEligible(operator)",
    'source||"").toUpperCase()!=="MANAGER"',
    "raw.length>192_000",
  ]) assert.ok(handler.includes(required), required);
  assert.ok(handler.includes('json({error:"MANAGER_RUNTIME_LOG_UPLOAD_FAILED"},502)'));
  assert.ok(!handler.includes("error instanceof Error"));
  assert.ok(logs.includes('"MANAGER"'));
  assert.ok(core.includes('["WEB", "ANDROID", "AGENT", "MANAGER"]'));
});

test("Manager terminal receipt proves the verified R2 archive before spool deletion", () => {
  const logs = read("service/src/runtime-logs.ts");
  const terminal = logs.slice(logs.indexOf("if (archiveReceiptV2)"), logs.indexOf("if (buffered.idempotent_replay"));
  for (const field of ["receipt_version: 2", 'status: "ARCHIVE_SYNCED"', "durable: true", "archived: true", "content_verified: true", "bundle_id: bundleId", "content_sha256: clientContentSha256", "receipt_id: localId", "stored_at: sealedReceivedAt"]) assert.ok(terminal.includes(field), field);
});

test("R2 capable clients request receipts and legacy Agent Gateway fails closed", () => {
  const api = read("android/app/src/main/java/cd/cc/supra/inventory/beta/InventoryApi.kt");
  const agent = read("relay-agent/AgentLogUploadBridge.cs");
  const webApi = read("web/src/api.ts");
  const web = read("web/src/runtime-logger.ts");
  const launcher = read("service/src/launcher-diagnostics.ts");
  const gateway = read("ops/apps-script/agent-log-gateway/Code.gs");
  for (const source of [api, web]) assert.match(source, /archive_receipt_v2/);
  assert.match(agent, /api\/agent\/logs\/upload/);
  assert.match(agent, /HttpRequestHeader.Authorization/);
  assert.match(webApi, /receipt_capabilities/);
  assert.match(gateway, /R2_AGENT_LOG_GATEWAY_UPGRADE_REQUIRED/);
  const uploadAction = gateway.slice(gateway.indexOf("if (action !== 'upload_agent_log')"), gateway.indexOf('function resolveDailyLogFolder_'));
  assert.doesNotMatch(uploadAction, /DriveApp|createFile|drive_synced: true/);
  assert.doesNotMatch(gateway, /receipt_version:\s*2/);
  assert.doesNotMatch(gateway, /ARCHIVE_SYNCED/);
  const launcherPost = launcher.slice(launcher.indexOf("if (request.method !== \"POST\""));
  assert.doesNotMatch(launcherPost, /DRIVE_SYNCED|drive_evidence/);
});

test("active runtime maintenance never schedules a Drive archive writer", () => {
  const scheduler = read("service/src/d173-background-worker.ts");
  const index = read("service/src/index.ts");
  assert.match(scheduler, /reconcileR2RuntimeLogArchives/);
  assert.doesNotMatch(scheduler, /retryBufferedRuntimeLogArchives/);
  assert.doesNotMatch(index, /ensureLauncherLogsDestination(env)|drainAgentLogUploads(env)/);
});

test("v2 receipts fail closed when the submitted client payload hash is wrong", () => {
  const service = read("service/src/runtime-logs.ts");
  // #1110 replaced the canonical-JSON-only comparison with a sealed-payload
  // verifier that also accepts the raw member bytes the client actually sealed.
  // The requirement did not change: a wrong hash must still fail closed.
  assert.match(service, /verifySealedPayloadHash\(rawBodyText, body\.payload \?\? null, clientContentSha256\)/);
  assert.match(service, /if \(verdict === "MISMATCH"\) throw new Error\("RUNTIME_LOG_CONTENT_HASH_MISMATCH"\)/);
  assert.match(service, /if \(verdict === "AMBIGUOUS"\) throw new Error\("RUNTIME_LOG_PAYLOAD_MEMBER_AMBIGUOUS"\)/);
  assert.match(service, /payloadHashMatched = verdict === "RAW_MEMBER" \|\| verdict === "CANONICAL_JSON"/);
  assert.match(service, /RUNTIME_LOG_CONTENT_HASH_MISMATCH/);
});

test("admin R2 reads keep the internal object key out of responses", () => {
  const service = read("service/src/runtime-logs.ts");
  const start = service.indexOf("export async function readRuntimeLog");
  const end = service.indexOf("export async function collectD173AgentDriveEvidence", start);
  const reader = service.slice(start, end);
  assert.match(reader, /env\.R2_LOG_ARCHIVE\.get\(objectKey\)/);
  assert.doesNotMatch(reader, /object_key: objectKey/);
});
