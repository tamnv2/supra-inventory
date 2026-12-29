"""Scope-only verification for Agent v199. No release authority."""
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
require(pr["number"] == 1080 and pr["head"]["ref"] == "fix/d173-e551-hy1-session-199" and
        pr["head"]["repo"]["full_name"] == "tamnv2/supra-inventory" and pr["base"]["ref"] == "main", "PR")
require(pr["base"]["sha"] == "d672837f16e87efd8a31d0dc078b86b1ae1b12f4" and git("rev-parse", "HEAD") == pr["head"]["sha"], "base/head")
allowed = set([
    ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite-native.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    ".github/workflows/d173-e551-hy1.yml",
    ".github/workflows/verify-relay-agent.yml",
    "docs/OWNER_DECISIONS.md",
    "docs/specs/ROLE_WORKFLOWS.md",
    "ops/authority-manifest.json",
    "ops/change-continuity/D173.json",
    "ops/current-context.json",
    "ops/project-scope.json",
    "ops/project-state.json",
    "ops/resource-registry.json",
    "relay-agent/AgentConfig.cs",
    "relay-agent/D173E551Hy1Mode.cs",
    "relay-agent/D173E551Hy1Queue.cs",
    "relay-agent/Hy1PicklistClient.cs",
    "relay-agent/SupraInventoryRelayAgent.csproj",
    "relay-agent/VERSION",
    "tests/Hy1Offline.cs",
    "tests/d173-e175-unified-network.test.mjs",
    "tools/d173_e551_source_review.py"
])
changed = set(git("diff", "--no-renames", "--name-only", pr["base"]["sha"], "HEAD").splitlines())
require(changed == allowed, "scope: " + str(sorted(changed ^ allowed)))
state = json.loads(read("ops/project-state.json"))["d173_e551_hy1"]
require(state["pr"] == 1080 and state["owner_code_approved"] is True and
        state["owner_release_approved"] is True and state["owner_pass"] is False and state["field_pass"] is False and state["target_version"] == 199, "authorization")
require(read("relay-agent/VERSION").strip()=="199" and "AgentBuild = 199;" in read("relay-agent/AgentConfig.cs"), "version")
require("VerifyPrimaryBeforeMutation" in read("relay-agent/D173E551Hy1Queue.cs") and
        "FirestoreVpsReclaim.IsVps" in read("relay-agent/D173E551Hy1Mode.cs"), "identity/fence")
print("E551_SOURCE_SCOPE_PASS_NO_RELEASE")

if "--compare" in __import__("sys").argv:
    import tempfile
    from d173_e541_baseline_failure_review import COMMANDS, signature
    base = pr["base"]["sha"]
    with tempfile.TemporaryDirectory() as temp:
        tree = pathlib.Path(temp) / "base"
        git("worktree", "add", "--detach", str(tree), base)
        try:
            for name in ("D169 Agent Web Tab Canary Guard", "D173 E084 Agent153 Usage/Sidebar safety",
                         "D173 E192 Agent187 protected release"):
                command = COMMANDS[name]
                old, new = signature(command, tree), signature(command, pathlib.Path.cwd())
                require(old == new and not old.get("unclassified"), "changed failure: " + name)
                print(name, "INHERITED_FAIL" if old["status"] else "BOTH_PASS")
            p = ".github/workflows/verify-d173-e149-agent170.yml"
            require(read(p) == (tree / p).read_text(encoding="utf-8"), "E149 changed")
            require("Unapproved version for E149/E152" in read(p) and
                    all(('"$version" = "' + v + '"') not in read(p) for v in ["198","199"]), "E149 scope")
            print("E149 historical allowlist excludes v198 and v199. No release.")
        finally:
            git("worktree","remove","--force",str(tree))
