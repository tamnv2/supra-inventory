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
if pr["number"] == 1019 and pr["head"]["ref"] == "docs/d173-e541-lite-field-fail-20261212":
    base = "f6a140d0721da32dacb706f88d04a9a03bbfccb8"
    head = pr["head"]["sha"]
    require(pr["head"]["repo"]["full_name"] == repo and pr["base"]["repo"]["full_name"] == repo, "field repair repository")
    require(pr["base"]["sha"] == base and pr["base"]["ref"] == "main" and git("merge-base",base,head)==base, "field repair exact base")
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"), "field repair checkout tree")
    allowed=set("""relay-agent-lite/Program.cs
service/src/d173-agent-lite-auth.ts
service/src/index.ts
service/src/core.ts
tests/d173-e541-agent-lite-core.test.mjs
tools/d173_e541_source_guard.py
ops/change-continuity/D173.json
ops/project-state.json
ops/authority-manifest.json
ops/current-context.json
docs/D173_E541_AGENT_LITE_SCOPE_2026-12-11.md
service/src/d173-agent-lite-roster-stream.ts
.github/workflows/d173-e127-source.yml
.github/workflows/d173-e175-source.yml
tools/d173_e097_startup_regression.mjs
tests/d170-official-client-hosts.test.mjs
tests/d173-e541-agent-lite-auth.test.mjs
service/src/d173-background-core.ts
service/src/d173-background-worker.ts
docs/OWNER_DECISIONS.md""".splitlines())
    changed=set(git("diff","--name-only",base,head).splitlines())
    require(bool(changed) and changed<=allowed,"field repair unexpected paths: "+repr(sorted(changed-allowed)))
    state=json.loads(Path("ops/project-state.json").read_text())["d173_agent_lite"]
    journal=json.loads(Path("ops/change-continuity/D173.json").read_text())
    require(state["pr"]==1019 and state["working_branch"]==pr["head"]["ref"] and state["owner_code_approved"] is True and not state["release_pass"] and not state["field_pass"] and not state["owner_pass"],"field repair scope")
    require(journal["accepted_base"]=="D171_LIMITED_OWNER_PASS" and journal["rust_v2"]["status"]=="CANCELLED","accepted base/Rust")
    require(git("diff","--name-only",base,head,"--","firebase/","relay-agent/","android/","web/","obpp1291/")== "","no shared Rules, Agent, Android, Web or D172 mutation")
    print("E541_FIELD_REPAIR_SOURCE_SCOPE_PASS (not release authorization)")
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
