import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const root = fileURLToPath(new URL("..", import.meta.url));
const SHA = "0".repeat(39) + "1";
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
  assert.match(deploy, /RELEASE_AUTHORIZATION_DENIED: generic Web\/Worker release requires workflow_dispatch/);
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
  assert.match(deploy, /PDAM_GENERIC_PRODUCTION_DENIED: workflow_dispatch required; push marker is forbidden/);
  assert.match(pdaGeneric, /event != "workflow_dispatch"/);
});

test("Android vc129+ is dynamic (>=128) and no longer pinned to vc128", () => {
  assert.match(apps, /android_release_confirmation:/);
  assert.match(apps, /tools\/release_authorization\.py --component android --version "\$APP_VERSION_CODE"/);
  assert.match(apps, /if \[ "\$APP_VERSION_CODE" = "128" \]; then/);
  assert.ok(apps.includes("ANDROID_DYNAMIC_OWNER_GATED_RELEASE_PASS"));
  assert.match(apps, /OWNER_CONFIRMATION: \$\{\{ inputs\.android_release_confirmation \}\}/);
  assert.match(apps, /Android generic release requires workflow_dispatch with exact 40-char Owner SHA confirmation; push marker is forbidden/);
  const appsPublishIf = apps.slice(apps.lastIndexOf("- name: Publish signed Beta auto-update release")).split("\n").find((l) => l.trim().startsWith("if:"));
  assert.ok(appsPublishIf.includes("github.event_name == 'workflow_dispatch'"));
  assert.ok(appsPublishIf.includes("steps.android_owner_release_gate.outputs.owner_sha_confirmed == 'true'"));
  assert.ok(!appsPublishIf.includes("'push'"));
});

test("Agent v198+ publish path is dynamic and never falls back to E153/D167", () => {
  assert.match(agent, /AGENT_DYNAMIC_OWNER_GATED_RELEASE_PASS/);
  assert.match(agent, /AGENT_DYNAMIC_OWNER_GATED_PUBLISH_PASS/);
  assert.match(agent, /tools\/release_authorization\.py --component agent --version \$agentVersion/);
  assert.match(agent, /tools\/release_authorization\.py --component agent --version \$publishVersion/);
  assert.match(authority, /AGENT_DYNAMIC_FLOOR = 197/);
  assert.match(authority, /agent_release_proof_ok/);
  assert.match(agent, /agent_release_confirmation:/);
  assert.match(agent, /OWNER_CONFIRMATION: \$\{\{ inputs\.agent_release_confirmation \}\}/);
  assert.match(agent, /push commit marker cannot authorize generic Agent release/);
  const agentPublishIf = agent.slice(agent.lastIndexOf("- name: Publish dedicated Agent prerelease")).split("\n").find((l) => l.trim().startsWith("if:"));
  assert.ok(agentPublishIf.includes("github.event_name == 'workflow_dispatch'"));
  assert.ok(agentPublishIf.includes("steps.agent_owner_release_gate.outputs.owner_sha_confirmed == 'true'"));
  assert.ok(!agentPublishIf.includes("'push'"));
  const agentBundleIf = agent.slice(agent.lastIndexOf("- name: Publish Agent-owned Fixed WebView2 browser bundle")).split("\n").find((l) => l.trim().startsWith("if:"));
  assert.ok(agentBundleIf.includes("github.event_name == 'workflow_dispatch'"));
  assert.ok(agentBundleIf.includes("steps.agent_owner_release_gate.outputs.owner_sha_confirmed == 'true'"));
  assert.ok(!agentBundleIf.includes("'push'"));
});

test("mandatory simulation: push markers DENY, exact Owner dispatch ALLOW, wrong/empty SHA DENY", () => {
  const simulation = [
    'import sys',
    'sys.path.insert(0, "tools")',
    'from release_authorization import allowed_clean_route, android_version_ok, agent_version_ok',
    'from pda_manager_generic_release_gate import owner_dispatch_confirmed',
    'SHA = "' + SHA + '"',
    'def allowed(component, **kw):',
    '    return allowed_clean_route(component, **kw)[0]',
    '# push markers, including D174+, PDA_GENERIC, vc129, v198, are DENIED.',
    'assert not allowed("web", event_name="push", subject="D174-E001_WEB3324_PRODUCTION_RELEASE: 3.3.24", sha=SHA, marker="D174-E001_WEB3324_PRODUCTION_RELEASE:")',
    'assert not allowed("worker", event_name="push", subject="D174-E002_WORKER_PRODUCTION_RELEASE: 3.3.24", sha=SHA, marker="D174-E002_WORKER_PRODUCTION_RELEASE:")',
    'assert not owner_dispatch_confirmed("push", "CONFIRM OWNER " + SHA, SHA)',
    'assert not allowed("android", event_name="push", subject="D174-E010_ANDROID_ONLY_RELEASE: vc129", sha=SHA, marker="D174-E010_ANDROID_ONLY_RELEASE:")',
    'assert not allowed("agent", event_name="push", subject="D174-E011_AGENT_ONLY_RELEASE: v198", sha=SHA, marker="D174-E011_AGENT_ONLY_RELEASE:")',
    '# workflow_dispatch with the exact 40-char Owner SHA is ALLOWED.',
    'assert allowed("web", event_name="workflow_dispatch", subject="Merge pull request #2000", sha=SHA, marker="D174-E003_WEB_PRODUCTION_RELEASE:", owner_confirmation="CONFIRM OWNER " + SHA)',
    'assert allowed("worker", event_name="workflow_dispatch", subject="Merge pull request #2000", sha=SHA, marker="D174-E004_WORKER_PRODUCTION_RELEASE:", owner_confirmation="CONFIRM OWNER " + SHA)',
    'assert owner_dispatch_confirmed("workflow_dispatch", "CONFIRM OWNER " + SHA, SHA)',
    'assert allowed("android", event_name="workflow_dispatch", subject="Merge pull request #2001", sha=SHA, marker="D174-E010_ANDROID_ONLY_RELEASE:", owner_confirmation="CONFIRM OWNER " + SHA) and android_version_ok("129")',
    'assert allowed("agent", event_name="workflow_dispatch", subject="Merge pull request #2002", sha=SHA, marker="D174-E011_AGENT_ONLY_RELEASE:", owner_confirmation="CONFIRM OWNER " + SHA) and agent_version_ok("198")',
    '# wrong or empty SHA is DENIED for every route.',
    'for component, marker in (("web", "D174-E003_WEB_PRODUCTION_RELEASE:"), ("worker", "D174-E004_WORKER_PRODUCTION_RELEASE:"), ("android", "D174-E010_ANDROID_ONLY_RELEASE:"), ("agent", "D174-E011_AGENT_ONLY_RELEASE:")):',
    '    assert not allowed(component, event_name="workflow_dispatch", subject="Merge pull request #2003", sha=SHA, marker=marker, owner_confirmation="CONFIRM OWNER " + "f" * 40)',
    '    assert not allowed(component, event_name="workflow_dispatch", subject="Merge pull request #2003", sha=SHA, marker=marker, owner_confirmation="")',
    'assert not owner_dispatch_confirmed("workflow_dispatch", "CONFIRM OWNER " + "f" * 40, SHA)',
    'assert not owner_dispatch_confirmed("workflow_dispatch", "", SHA)',
    'print("D173_RELEASE_ROUTE_SIMULATION_PASS")',
  ].join("\n");
  const out = execFileSync("python3", ["-c", simulation], { cwd: root, encoding: "utf8" });
  assert.match(out, /D173_RELEASE_ROUTE_SIMULATION_PASS/);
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
