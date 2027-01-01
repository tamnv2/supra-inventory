import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const source = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const slots = ["0000","0600","0800","1000","1200","1400","1600","1800","2000","2200"];

test("Agent seals durable two-hour VN slots with stable stagger and independent manual support", () => {
  const agent = source("relay-agent/AgentLogUploadBridge.cs");
  assert.match(agent,/DeliverySlots\s*=/);
  for(const slot of slots) assert.match(agent,new RegExp("(?<![0-9])"+Number(slot)+"(?![0-9])"));
  assert.doesNotMatch(agent,/new TimeSpan\(21, 15, 0\)/);
  assert.match(agent,/hash%601/);
  assert.match(agent,/TryQueueManualSnapshot/);
  assert.match(agent,/TryQueueGlobalSupportSnapshot/);
  assert.match(agent,/File\.Move\(temp, pendingPath\)/);
  assert.match(agent,/File\.Delete\(path\)/);
});

test("Android schedule and immutable bundle responder share ten VN slots", () => {
  const work = source("android/app/src/main/java/cd/cc/supra/inventory/beta/D171DailyLogWorker.kt");
  const reply = source("android/app/src/main/java/cd/cc/supra/inventory/beta/AndroidSupportLogResponder.kt");
  for(const slot of slots){
    assert.ok(work.includes('"'+slot+'"'),"WorkManager "+slot);
    assert.ok(reply.includes(slot),"Android responder "+slot);
  }
  assert.match(reply,/if \(!slot\.matches\(Regex/);
  assert.match(work,/10L \* 60_000L/);
  assert.match(work,/WorkManager/);
  assert.match(reply,/ArchiveReceipt\.isTerminal/);
  assert.match(source("android/app/src/main/java/cd/cc/supra/inventory/beta/ArchiveReceipt.kt"),/ARCHIVE_SYNCED/);
  assert.match(reply,/savedPayload/);
});

test("Web acknowledges scheduled logs only after durable Service/Core write, not merely network success", () => {
  const web = source("web/src/runtime-logger.ts");
  const service = source("service/src/runtime-logs.ts");
  for(const slot of [0,360,480,600,720,840,960,1080,1200,1320]) assert.ok(web.includes(String(slot)));
  assert.match(web,/SLOT_PREFIX\s*=\s*"supra_inventory_web_log_slot_v3/);
  assert.match(web,/10 \* 60_000/);
  assert.match(web,/terminalArchiveReceipt\(result, bundleId, contentSha256\)/);
  const persist = service.indexOf('runtime-logs/upsert');
  const r2Receipt = service.indexOf('receipt_version: 2');
  assert.ok(persist >= 0 && r2Receipt > persist);
  assert.match(service,/reconcileR2RuntimeLogArchives/);
  assert.doesNotMatch(service,/archive_status: "DRIVE_SYNCED"/);
});

test("Service log archive piggybacks existing five-minute cron at thirty-minute boundaries", () => {
  const worker = source("service/src/index.ts");
  const scheduler = source("service/src/d173-background-worker.ts");
  assert.match(worker,/controller.cron === "\*\/5 \* \* \* \*"/);
  assert.match(worker,/ctx\.waitUntil\(runD173ScheduledMaintenance\(env\)\)/);
  assert.doesNotMatch(worker,/logDrainTime/);
  assert.match(worker,/vnTime\.getUTCMinutes\(\) === 0/);
  assert.match(worker,/vnTime\.getUTCHours\(\) >= 6/);
  assert.match(worker,/drainObppSheets\(env\)/); // D172 independent cron remains intact
  assert.match(scheduler,/reconcileR2RuntimeLogArchives\(env, 20\)/);
  assert.doesNotMatch(scheduler,/retryBufferedRuntimeLogArchives|drainLogArchive/);
});

test("daily report runs 05:30 VN and retains explicit missing-logs uncertainty", () => {
  const workflow = source(".github/workflows/d173-daily-usage-2200.yml");
  const script = source("tools/d173_daily_usage_2200.py");
  assert.match(workflow,/cron: "30 22 \* \* \*"/);
  assert.match(script,/dt\.time\(22, 0\)/);
  assert.match(script,/PENDING_VERIFIED_DRIVE_LOG_COVERAGE/);
  assert.match(script,/repository_source_sha/);
  assert.match(script,/production_deployment_sha/);
  assert.match(script,/root_cause_status/);
});

test("Production D146 gate verifies the Owner-approved ten Web log slots on every path", () => {
  const workflow = source(".github/workflows/deploy-beta.yml");
  const start = workflow.indexOf("- name: D146 source contract guard");
  const end = workflow.indexOf("- name: Cloudflare token preflight", start);
  assert.ok(start >= 0 && end > start, "D146 source guard required before cloud deploy");
  const guard = workflow.slice(start, end);
  assert.ok(guard.includes("D173-E165_FULL_PRODUCTION_RELEASE:"));
  assert.ok(guard.includes("const candidates = [0, 360, 480, 600, 720, 840, 960, 1080, 1200, 1320];"));
  assert.ok(guard.includes('result.archive_status === "CORE_STAGED"'));
  assert.ok(guard.includes("D173_E165_WEB_LOG_10_SLOTS_DURABLE_SERVICE_CONTRACT_PASS"));
  const other = guard.split("          else")[1];
  assert.ok(other, "non-marker release path remains mandatory");
  // The obsolete 13:15/21:15 literals no longer exist in runtime-logger.ts, so no
  // branch may grep them; every path validates the current 10-slot contract.
  assert.ok(!other.includes("minuteOfDay < 13 * 60 + 15"));
  assert.ok(!other.includes('slot = minuteOfDay >= 21 * 60 + 15 ? "2115" : "1315"'));
  assert.ok(other.includes("slot_contract_ok"));
  assert.ok(guard.includes('runtimeLogEvent(reason, "ERROR", detail);'));
});

test("E165 Owner receipt triggers all three existing main Production workflows including vc127 OTA", () => {
  const android = source(".github/workflows/verify-apps.yml");
  const worker = source(".github/workflows/deploy-beta.yml");
  const agent = source(".github/workflows/verify-relay-agent.yml");
  const trigger = '"ops/d173-e165-agent174-release-authorization.json"';
  assert.ok(android.includes("  push:") && android.includes(trigger), "E165 receipt must trigger Android signing");
  assert.ok(worker.includes('".github/workflows/verify-apps.yml"'), "Android workflow mutation must trigger Worker same SHA");
  assert.ok(agent.includes('".github/workflows/verify-apps.yml"'), "Android workflow mutation must trigger Agent same SHA");
  assert.ok(android.includes("D173 E165 verify Worker and signed Agent174 before Android vc127"));
  assert.ok(android.includes("D173-E165_FULL_PRODUCTION_RELEASE:"));
});
