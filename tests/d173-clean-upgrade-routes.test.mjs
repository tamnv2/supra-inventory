import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const deploy = read(".github/workflows/deploy-beta.yml");
const apps = read(".github/workflows/verify-apps.yml");
const agent = read(".github/workflows/verify-relay-agent.yml");
const authority = read("tools/authority_guard.py");
const pdaGate = read("tools/pda_manager_release_gate.py");
const pdaGeneric = read("tools/pda_manager_generic_release_gate.py");

test("clean Web/Worker 3.3.24+ path: dynamic marker and Owner dispatch, no D167 fallback", () => {
  assert.match(deploy, /release_marker:/);
  assert.match(deploy, /owner_confirmation:/);
  assert.match(deploy, /tools\/release_authorization\.py --component worker/);
  assert.match(deploy, /PRODUCTION_RELEASE\|RELEASE\|WORKER_ONLY\|WEB_ONLY\|ONLY_RELEASE/);
  assert.doesNotMatch(deploy, /^\s+python3 tools\/d167_release_gate\.py --component worker$/m);
  assert.match(deploy, /no D167 fallback/);
});

test("D146 slot guard verifies the current 10-slot model instead of obsolete 13:15 literals", () => {
  assert.doesNotMatch(deploy, /minuteOfDay < 13 \* 60 \+ 15/);
  assert.doesNotMatch(deploy, /2115" : "1315"/);
  assert.match(deploy, /slot_contract_ok/);
});

test("generic PDA route is Owner-gated without pinned PR/branch/base hardcode", () => {
  assert.match(deploy, /pda_generic_confirmation:/);
  assert.match(deploy, /PDAM_GENERIC_CONFIRMATION/);
  assert.match(deploy, /pda_manager_generic_release_gate\.py --release/);
  assert.match(pdaGeneric, /CONFIRM OWNER/);
  assert.match(pdaGeneric, /PDA_GENERIC/);
  assert.match(pdaGeneric, /obpp1291/);
  assert.doesNotMatch(pdaGate, /expected = json\.loads\("/);
  assert.match(pdaGate, /is not an ancestor of the current base/);
});

test("Android vc129+ is dynamic (>=128) and no longer pinned to vc128", () => {
  assert.match(apps, /android_release_confirmation:/);
  assert.match(apps, /tools\/release_authorization\.py --component android --version "\$APP_VERSION_CODE"/);
  assert.match(apps, /if \[ "\$APP_VERSION_CODE" = "128" \]; then/);
  assert.ok(apps.includes("ANDROID_DYNAMIC_OWNER_GATED_RELEASE_PASS"));
});

test("Agent v198+ publish path is dynamic and never falls back to E153/D167", () => {
  assert.match(agent, /AGENT_DYNAMIC_OWNER_GATED_RELEASE_PASS/);
  assert.match(agent, /AGENT_DYNAMIC_OWNER_GATED_PUBLISH_PASS/);
  assert.match(agent, /tools\/release_authorization\.py --component agent --version \$agentVersion/);
  assert.match(agent, /tools\/release_authorization\.py --component agent --version \$publishVersion/);
  assert.match(authority, /AGENT_DYNAMIC_FLOOR = 197/);
  assert.match(authority, /agent_release_proof_ok/);
});

test("removed campaign workflows stay removed and the seven core workflows stay present", () => {
  const removed = [
    "d160-consolidate-agent-gateway.yml", "d161-hr-tranche-e.yml", "d161-phase0-safety.yml",
    "d161-phase0a-preflight.yml", "d170-domain-preflight.yml", "d127-dashboard-probe.yml",
    "d171-delete-archived-test-session.yml", "d173-e019-source-ci.yml",
    "d173-e022-a-c-telemetry-source.yml", "d173-e052-instrumentation.yml",
    "d173-e087-worker-health-readonly.yml", "d173-e127-readback-ci.yml",
    "probe-apps-script-automation.yml", "build-dnd-diagnostic.yml",
    "d173-e140-source.yml", "d173-e259-web3319-readback.yml",
    "d161-runtime-readiness.yml", "d161-phase0a-continuation.yml",
  ];
  for (const name of removed) {
    assert.throws(() => read(".github/workflows/" + name), /ENOENT/, name + " must stay deleted");
  }
  for (const name of [
    "authority-guard.yml", "project-state-guard.yml", "d172-obpp1291-android.yml",
    "deploy-pda-management-beta.yml", "verify-firebase-auth-beta.yml",
    "verify-pda-management.yml", "verify-pda-management-service.yml",
  ]) {
    assert.ok(read(".github/workflows/" + name).length > 0, name + " must be kept");
  }
  assert.equal(removed.length, 18);
});

test("no clean-up change can trigger a live deploy on PR merge", () => {
  for (const workflow of [deploy, apps, agent]) {
    assert.doesNotMatch(workflow, /wrangler (deploy|publish)/);
  }
  assert.match(deploy, /workflow_dispatch/);
});
