"""E541 source-only PR guard. Never authorizes production or a historical release."""
import json, os, subprocess
from pathlib import Path
def require(value, message):
    if not value:
        raise SystemExit("E541_SOURCE_DENIED: " + message)
def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()
require(os.environ.get("GITHUB_EVENT_NAME") == "pull_request", "PR event required")
event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
pr = event["pull_request"]
if pr["head"]["ref"] == "fix/d173-e541-release-recovery":
    from d173_e541_recovery import pr_scope
    pr_scope()
    raise SystemExit(0)
repo = "tamnv2/supra-inventory"
if pr["head"]["ref"] == "feat/d173-e541-lite-field-ui":
    base = "f6a140d0721da32dacb706f88d04a9a03bbfccb8"
    head = pr["head"]["sha"]
    require(pr["number"] == 1018 and pr["base"]["ref"] == "main" and pr["base"]["sha"] == base, "E542 exact PR/base")
    require(pr["head"]["repo"]["full_name"] == repo and pr["base"]["repo"]["full_name"] == repo, "E542 repository")
    require(git("merge-base", base, head) == base and git("rev-parse", "HEAD^{tree}") == git("rev-parse", head+"^{tree}"), "E542 exact tree")
    allowed = set([".github/workflows/d171-deploy-isolated-test-rules.yml",".github/workflows/d173-e541-agent-lite-native.yml","relay-agent-lite/Program.cs","relay-agent-lite/FinalLayout.cs","service/src/firestore-projection.ts","service/src/d173-agent-lite-auth.ts","service/src/index.ts","firebase/firestore.rules","tools/d169-peer-test/test.cjs","tests/d173-e541-agent-lite-auth.test.mjs","ops/project-state.json","ops/change-continuity/D173.json","ops/authority-manifest.json","ops/current-context.json","docs/OWNER_DECISIONS.md","docs/D173_E541_LITE_FIELD_FOLLOWUP_2026-12-12.md","tools/d173_e541_source_guard.py","tests/d170-official-client-hosts.test.mjs",".github/workflows/d173-e175-source.yml",".github/workflows/d173-e126-badge-ci.yml",".github/workflows/d173-e127-source.yml","relay-agent-lite/RosterSync.cs","relay-agent-lite/SupraAgentLite.csproj","relay-agent-lite/GenerateLiteIcon.ps1","tests/d173-e541-agent-lite-firestore-integration.test.mjs"])
    # E542 Owner-approved synthetic-only test scope; no runtime or provider path added.
    allowed.update({"tests/d173-e542-secure-remote-fixture.py", ".github/workflows/d173-e542-secure-remote-fixture.yml"})
    # E542 local diagnostic core: no remote endpoint or operational browser target.
    allowed.update(["remote-diagnostics/RemoteDiagnostics.csproj","remote-diagnostics/EphemeralSessionToken.cs","remote-diagnostics/DiagnosticTransportPolicy.cs","remote-diagnostics/LocalDiagnosticExchange.cs","relay-agent-webview2-host/ImmutableWmsExclusionGuard.cs","tests/e542-remote-core/RemoteCoreTests.csproj","tests/e542-remote-core/Program.cs",".github/workflows/d173-e542-remote-diagnostic-core.yml","ops/resource-registry.json","relay-agent-webview2-host/Program.cs"])
    allowed.update(["remote-diagnostics/NetworkAllowlistGuard.cs","remote-diagnostics/AuthGuard.cs","remote-diagnostics/DiagnosticSessionController.cs","remote-diagnostics/DiagnosticSignal.cs","remote-diagnostics/WssDiagnosticTransport.cs","relay-agent/Program.cs","relay-agent/SupraInventoryRelayAgent.csproj"])
    registry_before = json.loads(subprocess.check_output(["git","show",base+":ops/resource-registry.json"],text=True))
    registry_now = json.loads(Path("ops/resource-registry.json").read_text(encoding="utf-8"))
    wss_contract = registry_now.pop("d173_e542_wss_diagnostic_contract", None)
    require(wss_contract == {"transport_id":"d173-e542-wss-diagnostic-v1","scope":"non_wms_diagnostic_only","wms_access":False,"default_enabled":False,"requires_explicit_endpoint":True,"endpoint":None,"status":"CODE_ONLY_WSS_IMPLEMENTATION_NO_REGISTERED_ENDPOINT_OR_PEER_ROUTE_AUTHORIZATION"}, "E542 WSS contract only, no endpoint or activation")
    diagnostic = registry_now.pop("d173_e542_local_diagnostic_transport", None)
    require(diagnostic == {"transport_id":"d173-e542-local-diagnostic-inproc-v1","scope":"non_wms_diagnostic_only","wms_access":False,"default_enabled":False,"kind":"in_process_only","external_network":False,"endpoint":None,"status":"CODE_ONLY_NO_PROVIDER_OR_CROSS_DEVICE_ACTIVATION"} and registry_now == registry_before, "E542 exact local diagnostic registration")
    protected_host = subprocess.check_output(["git","show",base+":relay-agent-webview2-host/Program.cs"],text=True)
    protected_anchor = "                var options = HostOptions.Parse(args);"
    require(protected_host.count(protected_anchor)==1 and Path("relay-agent-webview2-host/Program.cs").read_text(encoding="utf-8")==protected_host.replace(protected_anchor,"                ImmutableWmsExclusionGuard.RejectRemoteMode(args);\n"+protected_anchor), "E542 managed host exclusion only")
    # Exact Agent196 additions only; preserve operational UI, HA and WMS source.
    agent_before = subprocess.check_output(["git","show",base+":relay-agent/Program.cs"],text=True)
    for old,new in [["using System.Windows.Forms;\n","using System.Windows.Forms;\nusing SupraInventoryRemoteDiagnostics;\n"],["            AgentDiagnostics.Initialize();\n","            if (args != null && Array.Exists(args, item => string.Equals(item, \"--e542-remote-idle-self-test\", StringComparison.OrdinalIgnoreCase)))\n            {\n                try { Environment.ExitCode = DiagnosticSessionController.SelfTest() ? 0 : 63; }\n                catch { Environment.ExitCode = 64; }\n                return;\n            }\n            AgentDiagnostics.Initialize();\n"],["        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();\n","        private readonly DiagnosticSessionController _remoteDiagnostics = new DiagnosticSessionController();\n        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();\n"],["            menu.Items.Add(\"Mở log\", null, (s, e) => AgentDiagnostics.OpenLog());","            menu.Items.Add(\"Mở log\", null, (s, e) => AgentDiagnostics.OpenLog());\n            var remoteStatus = new ToolStripMenuItem(\"Chẩn đoán Remote: Tắt\") { Enabled = false };\n            menu.Items.Add(remoteStatus);\n            menu.Items.Add(\"Dừng chẩn đoán Remote\", null, (s, e) => _remoteDiagnostics.KillSwitch());\n            menu.Opening += (s, e) => remoteStatus.Text = \"Chẩn đoán Remote: \" + _remoteDiagnostics.Status;"],["                D173E123WindowAudit.StopOwnedHelperVisibilityGuard();","                _remoteDiagnostics.KillSwitch();\n                D173E123WindowAudit.StopOwnedHelperVisibilityGuard();"],["        private void SetAgentAuthUi(bool authenticated)\n        {","        private void SetAgentAuthUi(bool authenticated)\n        {\n            if (!authenticated) _remoteDiagnostics.Close();"],["        private void LogoutAgent()\n        {","        private void LogoutAgent()\n        {\n            _remoteDiagnostics.Close();"]]:
        require(agent_before.count(old)==1, "E542 exact Agent196 diagnostic anchor")
        agent_before=agent_before.replace(old,new)
    require(Path("relay-agent/Program.cs").read_text(encoding="utf-8")==agent_before, "E542 exact default-off Agent196 integration")
    agent_project = subprocess.check_output(["git","show",base+":relay-agent/SupraInventoryRelayAgent.csproj"],text=True)
    project_anchor = "  <ItemGroup>\n    <Reference Include=\"System.Web.Extensions\" />"
    require(agent_project.count(project_anchor)==1 and Path("relay-agent/SupraInventoryRelayAgent.csproj").read_text(encoding="utf-8")==agent_project.replace(project_anchor, "  <ItemGroup>\n    <ProjectReference Include=\"../remote-diagnostics/RemoteDiagnostics.csproj\" />\n    <Reference Include=\"System.Web.Extensions\" />"), "E542 exact Agent196 diagnostic project reference")
    require(git("rev-parse",base+":ops/project-scope.json")==git("rev-parse",head+":ops/project-scope.json"), "E542 immutable project scope")
    changed = set(git("diff","--name-only",base,head).splitlines())
    require(bool(changed) and changed <= allowed, "E542 unexpected paths: "+repr(sorted(changed-allowed)))
    original = subprocess.check_output(["git","show",base+":firebase/firestore.rules"],text=True)
    old = "    match /relay_poc_coordination/{docId} {\n      allow get, create, update, delete: if isAgentOperator()\n        && docId != 'vps_ready' && docId != 'vps_reclaim';\n      allow list: if false;\n    }"
    new = "    // E542: exact data-free roster invalidation; no Agent sync, HA, or\n    // Picker projection fields are exposed to Lite. Service account writes only.\n    match /relay_poc_coordination/lite_roster_signal {\n      allow get: if currentLiteSession();\n      allow list, create, update, delete: if false;\n    }\n\n    match /relay_poc_coordination/{docId} {\n      allow get, create, update, delete: if isAgentOperator()\n        && docId != 'vps_ready' && docId != 'vps_reclaim'\n        && docId != 'lite_roster_signal';\n      allow list: if false;\n    }"
    require(original.count(old)==1 and Path("firebase/firestore.rules").read_text(encoding="utf-8")==original.replace(old,new), "E542 exact signal-only Rules addition")
    # Shared Worker change is narrowly pinned to the existing Lite kick callback.
    # No other route, D172 business, legacy auth or provider behavior may change.
    worker_base = subprocess.check_output(["git","show",base+":service/src/index.ts"],text=True)
    kick_old = "            try{\n              // Existing monotonic maximum transform prevents a late signal\n              // from lowering a newer generation fence.\n              await publishPickerShiftCutoffRevocation(env,{user_id:target.user_id,firebase_uid:target.firebase_uid,\n                revoked_generation:generation,kicked_at_ms:Date.now()});\n            }catch{return json({error:\"PICKER_SESSION_SIGNAL_FAILED\",authority_revoked:true},502);}\n            await closeUserRealtime(env,target.user_id,\"ANDROID\",\"session-kicked\",target.generation);\n            await deleteLiteNotificationTargetIfUnchanged(env,target.user_id,target.notification_update_time).catch(()=>undefined);\n            await refreshPickerProjectionBestEffort(env,\"AGENT_KICK\",[{user_id:target.user_id,session_generation:generation}]).catch(()=>undefined);\n            return json({status:\"OK\",revoked_generation:generation});"
    kick_new = "            let signalPublished=false;\n            try{\n              // Existing monotonic maximum transform prevents a late signal\n              // from lowering a newer generation fence.\n              await publishPickerShiftCutoffRevocation(env,{user_id:target.user_id,firebase_uid:target.firebase_uid,\n                revoked_generation:generation,kicked_at_ms:Date.now()});\n              signalPublished=true;\n            }catch{/* Core revoke is already committed; still converge other paths. */}\n            await closeUserRealtime(env,target.user_id,\"ANDROID\",\"session-kicked\",target.generation);\n            await deleteLiteNotificationTargetIfUnchanged(env,target.user_id,target.notification_update_time).catch(()=>undefined);\n            await refreshPickerProjectionBestEffort(env,\"AGENT_KICK\",[{user_id:target.user_id,session_generation:generation}]).catch(()=>undefined);\n            if(!signalPublished)return json({error:\"PICKER_SESSION_SIGNAL_FAILED\",authority_revoked:true,revoked_generation:generation},502);\n            return json({status:\"OK\",revoked_generation:generation});"
    require(worker_base.count(kick_old)==1, "E542 exact Lite kick base")
    worker_expected = worker_base.replace(kick_old,kick_new)
    for old,new in [
        ("publishAgentRemoteCommand, publishPickerSessionRevocation,", "publishAgentRemoteCommand, publishLiteRosterSignal, publishPickerSessionRevocation,"),
        ("async function activateInteractiveSession(", "// Data-free invalidation only; never change session authority or retry provider writes.\nfunction signalLiteInteractiveRoster(ctx: ExecutionContext, env: Env, channel: \"WEB\" | \"ANDROID\", baseRole: AppRole): void {\n  if (env.APP_ENV !== \"beta\") return;\n  const eligible = channel === \"WEB\" ? [\"REPORTER\", \"ADMIN\", \"PICKPACK_ADMIN\", \"ROOT\"].includes(baseRole)\n    : channel === \"ANDROID\" && [\"REPORTER\", \"ADMIN\"].includes(baseRole);\n  if (eligible) ctx.waitUntil(publishLiteRosterSignal(env).catch(() => undefined));\n}\n\nasync function activateInteractiveSession("),
        ("async function login(request: Request, env: Env): Promise<Response> {", "async function login(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {"),
        ("  const customToken = await createFirebaseCustomToken(env.GOOGLE_RUNTIME_SA_JSON, uid, {\n    app_role: user.role,\n    app_base_role: user.base_role,\n    app_user_id: user.user_id,\n    employee_code: user.employee_code || \"\",\n    app_session_channel: channel,\n    app_session_generation: activated.generation,", "  signalLiteInteractiveRoster(ctx, env, channel, user.base_role);\n  const customToken = await createFirebaseCustomToken(env.GOOGLE_RUNTIME_SA_JSON, uid, {\n    app_role: user.role,\n    app_base_role: user.base_role,\n    app_user_id: user.user_id,\n    employee_code: user.employee_code || \"\",\n    app_session_channel: channel,\n    app_session_generation: activated.generation,"),
        ("async function logoutInteractiveSession(request: Request, env: Env): Promise<Response> {", "async function logoutInteractiveSession(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {"),
        ("    await coreStub(env).fetch(\"https://inventory-core.internal/auth/end-session\", {", "    const ended = await coreStub(env).fetch(\"https://inventory-core.internal/auth/end-session\", {"),
        ("    await closeUserRealtime(env, user.user_id, identity.sessionChannel);\n    if (identity.sessionChannel === \"ANDROID\" && user.base_role === \"PICKER\") {", "    await closeUserRealtime(env, user.user_id, identity.sessionChannel);\n    const currentGeneration = identity.sessionChannel === \"WEB\" ? user.web_session_generation : user.android_session_generation;\n    const currentDevice = identity.sessionChannel === \"WEB\" ? user.web_session_device_id : user.android_session_device_id;\n    if (ended.ok && currentGeneration === identity.sessionGeneration && currentDevice === deviceId)\n      signalLiteInteractiveRoster(ctx, env, identity.sessionChannel, user.base_role);\n    if (identity.sessionChannel === \"ANDROID\" && user.base_role === \"PICKER\") {"),
        ("return login(request, env);", "return login(request, env, ctx);"),
        ("return logoutInteractiveSession(request, env);", "return logoutInteractiveSession(request, env, ctx);"),
        ("        await closeUserRealtime(env, target, \"WEB\", \"session-kicked\", generation);\n        return json({ status: \"web_session_revoked\",", "        await closeUserRealtime(env, target, \"WEB\", \"session-kicked\", generation);\n        if (env.APP_ENV === \"beta\" && payload.status === \"web_session_revoked\")\n          ctx.waitUntil(publishLiteRosterSignal(env).catch(() => undefined));\n        return json({ status: \"web_session_revoked\","),
    ]:
        require(worker_expected.count(old)==1, "E542 exact interactive event base")
        worker_expected=worker_expected.replace(old,new)
    require(Path("service/src/index.ts").read_text(encoding="utf-8")==worker_expected, "E542 exact Lite kick and interactive session signal changes")
    state = json.loads(Path("ops/project-state.json").read_text())["d173_agent_lite"]["field_followup"]
    journal = json.loads(Path("ops/change-continuity/D173.json").read_text())
    entry = next(x for x in journal["entries"] if x["id"] == "D173-E542")
    require(state["checkpoint"] == "D173-E542" and state["pr"] == 1018 and state["working_branch"] == "feat/d173-e541-lite-field-ui" and state["base_sha"] == base, "E542 state")
    require(state["owner_code_approved"] is True and state["owner_release_approved"] is True and entry["owner_approval"] is True, "E542 Owner scope")
    require(not state["release_pass"] and not state["field_pass"] and not state["owner_pass"] and not entry["field_pass"] and not entry["owner_pass"], "E542 no false receipts")
    require(journal["accepted_base"] == "D171_LIMITED_OWNER_PASS" and journal["rust_v2"]["status"] == "CANCELLED" and Path("relay-agent/VERSION").read_text().strip() == "196", "E542 baseline")
    # Owner requires common Agent/Lite changes to exercise both native editions.
    # Retain both existing jobs and their exact self-tests; extend triggers only.
    native = Path(".github/workflows/d173-e541-agent-lite-native.yml").read_text(encoding="utf-8")
    for required in ('"relay-agent/**"', '"relay-agent-lite/**"', '"service/src/auth.ts"', '"service/src/core.ts"', '"service/src/index.ts"', '"service/src/firestore-projection.ts"', '"service/src/read-model-core.ts"', '"firebase/firestore.rules"', '"firebase/database.rules.json"', '"relay-agent-webview2-host/**"', '"remote-diagnostics/**"', "--e542-remote-idle-self-test", "  native-lite:", "  native-agent196:", "--e541-lite-transport-self-test", "--self-test", "agent-lite-native-ui-evidence"):
        require(required in native, "E542 common edition/native visual contract: "+required)
    print("E542_SOURCE_SCOPE_PASS (not release authorization)")
    raise SystemExit(0)
base = "38c75cba7821271f0526685e893653c4acc0dd19"
branch = "feat/d173-e541-agent-lite"
require(pr["number"] == 1016 and pr["head"]["ref"] == branch, "PR/branch")
require(pr["head"]["repo"]["full_name"] == repo and pr["base"]["repo"]["full_name"] == repo, "repository")
require(pr["base"]["sha"] == base and pr["base"]["ref"] == "main", "reconciled main")
head = pr["head"]["sha"]
require(git("merge-base", base, head) == base, "base ancestry")
require(git("rev-parse", "HEAD^{tree}") == git("rev-parse", head + "^{tree}"), "checkout tree")
allowed = set(""".github/workflows/d171-deploy-isolated-test-rules.yml
.github/workflows/d173-e175-source.yml
.github/workflows/d173-e541-agent-lite-native.yml
.github/workflows/d173-e541-agent-lite.yml
.github/workflows/d173-e541-lite-official-release.yml
.github/workflows/d173-e541-agent196-ota.yml
.github/workflows/deploy-beta.yml
.github/workflows/deploy-beta-firestore.yml
.github/workflows/deploy-beta-rtdb-rules.yml
.github/workflows/d173-e127-source.yml
.github/workflows/d173-e126-badge-ci.yml
docs/D173_E541_AGENT_LITE_SCOPE_2026-12-11.md
docs/OWNER_DECISIONS.md
firebase/database.rules.json
firebase/firestore.rules
ops/authority-manifest.json
ops/change-continuity/D173.json
ops/current-context.json
ops/project-state.json
relay-agent-lite/FodyWeavers.xml
relay-agent-lite/LiteUpdater.cs
relay-agent-lite/PortableStartup.cs
relay-agent-lite/PortableUpdate.cs
relay-agent-lite/Program.cs
relay-agent-lite/SupraAgentLite.csproj
relay-agent-lite/UpdateProtocol.cs
relay-agent/AgentConfig.cs
relay-agent/VERSION
relay-agent/SupraInventoryRelayAgent.csproj
relay-agent/D119AgentFeatures.cs
relay-agent/D160ConfirmPipeline.cs
relay-agent/D173ReporterPresence.cs
relay-agent/FirestoreAgentLeaderCoordinator.cs
relay-agent/FirestoreConfirmationTransport.cs
relay-agent/Program.cs
service/src/auth.ts
service/src/business-api.ts
service/src/core.ts
service/src/d173-agent-lite-auth.ts
service/src/firestore-projection.ts
service/src/index.ts
service/src/read-api.ts
service/src/relay-audit.ts
tests/d170-official-client-hosts.test.mjs
tests/d173-e175-unified-network.test.mjs
tests/d173-e541-agent-lite-auth.test.mjs
tests/d173-e541-agent-lite-firestore-integration.test.mjs
tests/d173-e541-agent-lite-relay.test.mjs
tests/d173-e541-agent-lite-core.test.mjs
tools/d169-peer-test/e541-rtdb.cjs
tools/d169-peer-test/test.cjs
tools/d173_e097_startup_regression.mjs
tools/d173_e541_source_guard.py
tools/d173_e541_lite_release_gate.py
tools/d173_e541_runtime_release_gate.py
tools/d173_e541_baseline_failure_review.py
""".splitlines())
changed = set(git("diff", "--name-only", base, head).splitlines())
require(bool(changed) and changed <= allowed, "unexpected paths: " + repr(sorted(changed - allowed)))
state = json.loads(Path("ops/project-state.json").read_text())["d173_agent_lite"]
journal = json.loads(Path("ops/change-continuity/D173.json").read_text())
entry = next(x for x in journal["entries"] if x["id"] == "D173-E541")
require(state["checkpoint"] == "D173-E541" and state["pr"] == 1016 and state["working_branch"] == branch, "checkpoint")
require(state["reconciled_main_sha"] == base and state["owner_code_approved"] is True and state["owner_scoped_rollout_approved"] is True, "owner scope")
require(state.get("stable_compatibility", {}).get("target_version") == 196 and Path("relay-agent/VERSION").read_text().strip() == "196", "distinct compatibility candidate version")
require(state.get("stable_compatibility", {}).get("owner_v196_release_approved") is True, "v196 explicit Owner approval")
require(state["release_pass"] is False and state["field_pass"] is False and state["owner_pass"] is False, "source-only evidence")
require(entry["owner_approval"] and not entry["field_pass"] and not entry["owner_pass"], "journal scope")
require(journal["accepted_base"] == "D171_LIMITED_OWNER_PASS" and journal["rust_v2"]["status"] == "CANCELLED", "accepted base or Rust")
# Preserve the D171 independently emulator-verified exact Rules candidate.
# Historical host/Rules checks may invoke this source-only guard, but it
# never grants any old release permission or accepts arbitrary Rules edits.
rules_source = "dd46874a36cab6795519a8576f72a0d1869f78be"
require(subprocess.run(["git", "diff", "--quiet", rules_source, head, "--",
                        "firebase/firestore.rules", "firebase/database.rules.json"]).returncode == 0,
        "exact E541 Rules source pin")
require(subprocess.run(["git", "diff", "--quiet", base, head, "--",
                        "firebase/firestore.indexes.json", "firebase.json", "obpp1291/"]).returncode == 0,
        "immutable Rules configuration and D172")
print("E541_SOURCE_SCOPE_PASS (not release authorization)")
