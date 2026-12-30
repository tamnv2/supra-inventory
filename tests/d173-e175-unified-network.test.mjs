import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8");
const agent = read("relay-agent/Program.cs");
const layout = read("relay-agent/D173DesktopResources.cs");
const network = read("relay-agent/D173E175NetworkCapability.cs");
const route = read("relay-agent/D168NetworkRoute.cs");
const ha = read("relay-agent/FirestoreAgentLeaderCoordinator.cs");
const main = read("android/app/src/main/java/cd/cc/supra/inventory/beta/MainActivity.kt");
const responder = read("android/app/src/main/java/cd/cc/supra/inventory/beta/AndroidSupportLogResponder.kt");
const daily = read("android/app/src/main/java/cd/cc/supra/inventory/beta/D171DailyLogWorker.kt");
const api = read("android/app/src/main/java/cd/cc/supra/inventory/beta/InventoryApi.kt");
const service = read("service/src/runtime-logs.ts");
const core = read("service/src/runtime-logs-core.ts");

test("exit action uses existing protected exit, not an unguarded close", () => {
  assert.match(agent, /_agentExit\.Text = "Tắt Agent";/);
  assert.match(agent, /_agentExit\.Click \+= \(sender, args\) => RequestProtectedExit\(\);/);
  assert.match(agent, /VerifyCurrentAgentPasswordForAction\(/);
  for (const action of ["_logout", "_manualUpdate", "_background", "_agentExit"]) {
    assert.ok(layout.includes(action), action);
  }
});

test("overview remains balanced with network status and refresh on Agent card", () => {
  const version = read("relay-agent/VERSION").trim();
  const final = JSON.parse(read("ops/project-state.json")).d173_agent_final;
  const owner195 = version === "195" && final?.owner_final_version === true && final?.version === 195 && final?.tag === "relay-agent-v195" && final?.host_build === 14 && final?.source_main_sha === "1ad55bb30f65d2e4e374692401f9ae102e0769d8";
  const lite = JSON.parse(read("ops/project-state.json")).d173_agent_lite;
  const compat196 = version === "196" && final?.owner_final_version === true && final?.version === 195 && final?.tag === "relay-agent-v195" && lite?.checkpoint === "D173-E541" && lite?.owner_code_approved === true && lite?.owner_scoped_rollout_approved === true && lite?.stable_compatibility?.target_version === 196;
  if (version === "195") assert.ok(owner195, "v195 must match the explicit final Owner baseline, not a new release grant");
  if (version === "196") assert.ok(compat196, "v196 is E541 compatibility source only");
  const candidate197 = JSON.parse(read("ops/project-state.json")).d173_e543_agent197;
  const scoped197 = version === "197" && candidate197?.checkpoint === "D173-E543" &&
    candidate197?.pr === 1033 && candidate197?.target_version === 197 &&
    candidate197?.owner_code_approved === true && candidate197?.owner_release_approved === true &&
    candidate197?.live_prior_release?.tag === "relay-agent-v196" &&
    candidate197?.live_prior_release?.host_build === 14;
  if (version === "197") assert.ok(scoped197, "v197 requires separate E543 Owner source scope");
  const hy1 = JSON.parse(read("ops/project-state.json")).d173_e551_hy1;
  const scoped202 = version === "202" && hy1?.pr === 1087 && hy1?.target_version === 202 &&
    hy1?.owner_code_approved === true && hy1?.owner_release_approved === true && hy1?.field_pass === false && hy1?.owner_pass === false &&
    hy1?.base === "2d3af674b068e5c821040ca2be428817688111fe";
  if (version === "202") assert.ok(scoped202, "E551 requires bounded source approval");
  if (owner195 || compat196 || scoped197 || scoped202) {
    const top = read("relay-agent/D173E179OverviewNoScroll.cs");
    assert.ok(agent.includes("InstallD173E179NoScrollTop("));
    assert.ok(agent.includes("RowStyle(SizeType.Percent, 40F)") && agent.includes("RowStyle(SizeType.Percent, 60F)"));
    assert.match(top, /overview\.RowStyles\[0\]\.Height = 40F/);
    assert.match(top, /overview\.RowStyles\[1\]\.Height = 60F/);
    assert.match(top, /new ColumnStyle\(SizeType\.Percent, 70F\)/);
    assert.match(top, /new ColumnStyle\(SizeType\.Percent, 30F\)/);
    assert.match(top, /compactTabs\.TabPages\.AddRange/);
  } else {
  assert.ok(/RowStyle\\(SizeType\\.Percent, 60F\\)/.test(agent) ||
    (agent.includes('InstallD173E179NoScrollTop(') &&
      (agent.includes('RowStyle(SizeType.Percent, 50F)') ||
       (['179','180','181','182','183','184','185','186'].includes(read('relay-agent/VERSION').trim()) &&
        agent.includes('RowStyle(SizeType.Percent, 40F)') &&
        agent.includes('RowStyle(SizeType.Percent, 60F)')))));
  assert.ok(/RowStyle\\(SizeType\\.Percent, 40F\\)/.test(agent) ||
    agent.includes('InstallD173E179NoScrollTop('));
  const owner182 = ['182','183','184','185','186'].includes(version);
  const topSource = read('relay-agent/D173E179OverviewNoScroll.cs');
  if (owner182) {
    const receipt = JSON.parse(read(version === '186' ? 'ops/d173-e188-agent186-release-authorization.json' : version === '185' ? 'ops/d173-e187-agent185-release-authorization.json' : version === '184' ? 'ops/d173-e185-release-authorization.json' : version === '183' ? 'ops/d173-e183-agent183-release-authorization.json' : 'ops/d173-e182-agent182-release-authorization.json'));
    assert.equal(receipt.owner_protected_release_approved, true);
    assert.equal(receipt.agent_target_version, Number(version));
    assert.ok(topSource.includes('threeColumns.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 34F));'));
    assert.equal(topSource.split('threeColumns.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33F));').length - 1, 2);
  } else {
    assert.ok(/d173TopLayout\\.ColumnStyles\\.Add\\(new ColumnStyle\\(SizeType\\.Percent, 37F\\)\\)/.test(agent) ||
      topSource.includes('new ColumnStyle(SizeType.Percent, 37F)'));
  }
  }
  assert.match(network, /Làm mới phân loại mạng/);
  assert.match(network, /LayoutD173E175NetworkCapability\(Control host\)/);
  assert.match(layout, /LayoutD173E175NetworkCapability\(host\)/);
  assert.match(layout, /const int fleetTop = 166/);
});

test("probes are read-only, change-triggered and cache is display-only", () => {
  assert.match(network, /NetworkChange\.NetworkAddressChanged/);
  assert.match(network, /D168NetworkRoute\.ProbeWorker\(session\.IdToken\)/);
  assert.match(network, /FirestoreHttpTransport\.SendJson\("GET"/);
  assert.match(network, /ProtectedData\.Protect/);
  assert.match(network, /ProtectedData\.Unprotect/);
  assert.match(network, /if \(!cached\) D168NetworkRoute\.ObserveNetworkCapability\(mode\)/);
  assert.match(agent, /var verifiedBlocked = _d173E175ClassificationVerified && !_d173E175WorkerVerified;/);
  assert.doesNotMatch(route, /string\.Equals\(profile, "\.Office@MSN"/);
});

test("one Firestore lease for HA, no RTDB write/SSE/probe business path", () => {
  assert.match(ha, /PrimaryLeaseHeartbeatMs = 10000/);
  assert.match(ha, /NEXT_A_LIVENESS", "COMMON_FIRESTORE"/);
  assert.match(ha, /waitMs = CheckPrimaryLease\(session\)/);
  assert.doesNotMatch(ha, /_rtdbLiveness\.(?:WriteHeartbeat|EnsureObserver|ProbePrimary)\(/);
  assert.match(ha, /commonProtocolProof/);
  assert.match(ha, /LEGACY_LEASE_NO_COMMON_PROOF/);
});

test("Android sealed logout and scheduled records survive account changes", () => {
  assert.doesNotMatch(main, /owner != session\.userId \|\| networkFailed/);
  assert.doesNotMatch(responder, /item\.optString\("owner"\) != session\.userId/);
  assert.match(responder, /retryPendingScheduled\(appContext, session, api, deviceId\)/);
  assert.match(api, /originUserId: String = ""/);
  assert.match(main, /originUserId = if \(reason == "session_end_logout"\)/);
  assert.match(daily, /runAttemptCount < 3\) Result\.retry\(\) else Result\.success\(\)/);
  // Bounded WorkManager delivery; sealed outbox is retained for next login/slot.
  assert.match(daily, /runAttemptCount < 3\) Result\.retry\(\) else Result\.success\(\)/);
});

test("Service keeps authenticated submitter and only relaxes identical immutable Android bundle replay", () => {
  assert.match(service, /origin_user_id\?: string/);
  assert.match(service, /log_origin:/);
  assert.match(service, /verified: body\.origin_user_id === actor\.user_id/);
  assert.match(core, /forwarded = previous\.source === "ANDROID"/);
  assert.match(core, /originalUserUnchanged = Boolean\(priorOwner\) && priorOwner === replayOwner/);
  assert.match(core, /oldOrigin\?\.user_id_claim \|\| oldActor\?\.user_id/);
  assert.match(core, /newOrigin\?\.user_id_claim/);
  assert.match(core, /sameImmutablePayload = originalUserUnchanged &&/);
  assert.match(core, /logout\|support/);
});
