"""Scope-only verification for Agent v198. No release authority."""
import json, os, pathlib, subprocess

def read(p):
    return pathlib.Path(p).read_text(encoding="utf-8")

def require(cond, message):
    if not cond:
        raise SystemExit("E551_SOURCE_DENIED: " + message)

def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()

event = json.loads(read(os.environ["GITHUB_EVENT_PATH"]))
pr = event["pull_request"]
require(pr["number"] == 1078 and pr["head"]["ref"] == "feat/d173-e551-vps-hy1-confirm" and
        pr["head"]["repo"]["full_name"] == "tamnv2/supra-inventory" and pr["base"]["ref"] == "main", "PR")
require(pr["base"]["sha"] == "65b69296664f59d43230a152a513e2b15ca83c92" and git("rev-parse", "HEAD") == pr["head"]["sha"], "base/head")
allowed = set([
    "ops/change-continuity/D173.json",
    "ops/project-state.json",
    "ops/authority-manifest.json",
    "ops/current-context.json",
    "docs/OWNER_DECISIONS.md",
    "docs/specs/ROLE_WORKFLOWS.md",
    "ops/project-scope.json",
    "ops/resource-registry.json",
    "tests/Hy1Offline.cs",
    "relay-agent/Program.cs",
    "relay-agent/D160ConfirmPipeline.cs",
    "relay-agent/D157AgentFeatures.cs",
    "relay-agent/FirestorePickerRateLimiter.cs",
    "relay-agent/AgentConfig.cs",
    "relay-agent/VERSION",
    "relay-agent/SupraInventoryRelayAgent.csproj",
    "relay-agent/Hy1PicklistClient.cs",
    "relay-agent/D173E551Hy1Mode.cs",
    "relay-agent/D173E551Hy1Queue.cs",
    ".github/workflows/d173-e551-hy1.yml",
    "tools/d173_e551_source_review.py",
    ".github/workflows/d173-e541-agent-lite-native.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    "tests/d173-e175-unified-network.test.mjs"
])
changed = set(git("diff", "--no-renames", "--name-only", pr["base"]["sha"], "HEAD").splitlines())
require(changed == allowed, "scope: " + str(sorted(changed ^ allowed)))
state = json.loads(read("ops/project-state.json"))["d173_e551_hy1"]
require(state["pr"] == 1078 and state["owner_code_approved"] is True and
        state["owner_release_approved"] is False and state["target_version"] == 198, "authorization")
require(read("relay-agent/VERSION").strip()=="198" and "AgentBuild = 198;" in read("relay-agent/AgentConfig.cs"), "version")
require("VerifyPrimaryBeforeMutation" in read("relay-agent/D173E551Hy1Queue.cs") and
        "FirestoreVpsReclaim.IsVps" in read("relay-agent/D173E551Hy1Mode.cs"), "identity/fence")
print("E551_SOURCE_SCOPE_PASS_NO_RELEASE")
