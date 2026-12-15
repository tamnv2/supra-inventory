#!/usr/bin/env python3
"""E543 exact Agent-only source review and read-only legacy comparison.
No release authority, no provider calls, no conversion of FAIL to PASS.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile

from d173_e541_baseline_failure_review import COMMANDS, signature

REPO = "tamnv2/supra-inventory"
BASE = "e7a91c7d4f00fedbfcadb3e020a0b3936e681263"
BRANCH = "docs/d173-e543-agent195-search-stall-field-intake"
ALLOWED = {
    ".github/workflows/d173-e543-agent197-ota.yml",
    "tools/d173_e543_release_gate.py",
    "tests/d173-e175-unified-network.test.mjs",
    ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    ".github/workflows/d173-e541-agent-lite-native.yml",
    ".github/workflows/d173-e543-agent-search-recovery.yml",
    "tools/d173_e543_source_review.py",
    "docs/OWNER_DECISIONS.md",
    "ops/authority-manifest.json",
    "ops/change-continuity/D173.json",
    "ops/current-context.json",
    "ops/project-state.json",
    "relay-agent/AgentConfig.cs",
    "relay-agent/D160ConfirmPipeline.cs",
    "relay-agent/D173E278ConfirmIncident.cs",
    "relay-agent/SupraConfirmBrowser.cs",
    "relay-agent/SupraInventoryRelayAgent.csproj",
    "relay-agent/VERSION",
    "tests/d173-e278-confirm-incident.test.mjs",
}
ROOT = Path.cwd()

def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()

def require(ok, reason):
    if not ok:
        raise SystemExit("E543_SOURCE_REVIEW_DENIED: " + reason)

def scope():
    head = git("rev-parse", "HEAD")
    pr = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))["pull_request"]
    require(os.environ.get("GITHUB_REPOSITORY") == REPO and
            os.environ.get("GITHUB_EVENT_NAME") == "pull_request" and
            pr["number"] == 1033 and pr["head"]["ref"] == BRANCH and
            pr["head"]["sha"] == head and pr["head"]["repo"]["full_name"] == REPO and
            pr["base"]["ref"] == "main" and pr["base"]["sha"] == BASE and
            pr["base"]["repo"]["full_name"] == REPO, "exact PR/HEAD/base")
    require(git("merge-base", BASE, head) == BASE, "immutable base")
    changed = set(git("diff", "--name-only", BASE, head).splitlines())
    require(changed <= ALLOWED and "relay-agent/VERSION" in changed, "out-of-scope files")
    state = json.loads(Path("ops/project-state.json").read_text(encoding="utf-8"))["d173_e543_agent197"]
    require(state["checkpoint"] == "D173-E543" and state["pr"] == 1033 and
            state["base_sha"] == BASE and state["target_version"] == 197 and
            state["owner_code_approved"] is True and state["owner_release_approved"] is True,
            "Owner scope")
    require(Path("relay-agent/VERSION").read_text(encoding="utf-8").strip() == "197" and
            "AgentBuild = 197;" in Path("relay-agent/AgentConfig.cs").read_text(encoding="utf-8") and
            "0.197.0.0" in Path("relay-agent/SupraInventoryRelayAgent.csproj").read_text(encoding="utf-8") and
            "RequiredHostBuild = 14;" in Path("relay-agent/AgentBrowserBundle.cs").read_text(encoding="utf-8"),
            "Agent197/Host14 version pins")
    print("E543_EXACT_AGENT_ONLY_SOURCE_PASS", head)
    return head

def review():
    head = scope()
    commands = dict(COMMANDS)
    # Match the actual failing commands: E084 fails at its E060 version guard.
    commands["D173 E084 Agent153 Usage/Sidebar safety"] = ["python3", "tools/d173_e060_vps_usage_guard.py"]
    commands["D173 E175 Unified Network, Logs and Agent Overview"] = [
        "node", "--test", "--test-reporter=tap", "tests/d173-e175-unified-network.test.mjs"]
    evidence = {"source_sha": head, "base_sha": BASE, "results": {},
                "purpose": "diagnostic only; mandatory checks and all failures remain visible"}
    with tempfile.TemporaryDirectory() as tmp:
        old_tree = Path(tmp) / "base"
        git("worktree", "add", "--detach", str(old_tree), BASE)
        try:
            require((ROOT/"service/package.json").read_bytes() ==
                    (old_tree/"service/package.json").read_bytes(), "dependency change")
            (old_tree/"service/node_modules").symlink_to(ROOT/"service/node_modules", target_is_directory=True)
            for name, command in commands.items():
                old, new = signature(command, old_tree), signature(command, ROOT)
                matched = bool(old["status"]) and old == new and not old.get("unclassified")
                evidence["results"][name] = {"baseline": old, "candidate": new,
                    "same_failure_signature": matched}
                print("E543_LEGACY_REVIEW", name, "INHERITED_FAIL" if matched else
                      ("BOTH_PASS" if old["status"] == new["status"] == 0 else "REVIEW_REQUIRED"))
        finally:
            git("worktree", "remove", "--force", str(old_tree))
    # E149 rejects both v196 and v197 by its unchanged explicit version allowlist.
    import re
    workflow = ".github/workflows/verify-d173-e149-agent170.yml"
    versions = set(re.findall(r'\[ "\$version" = "(\d+)" \]', (ROOT/workflow).read_text(encoding="utf-8")))
    unchanged = git("rev-parse", BASE+":"+workflow) == git("rev-parse", head+":"+workflow)
    evidence["results"]["D173 E149 Agent170 CODE ONLY Activity Web Tab D172 Guard"] = {
        "same_failure_signature": bool(unchanged and versions and
            "Unapproved version for E149/E152" in (ROOT/workflow).read_text(encoding="utf-8") and
            "196" not in versions and "197" not in versions),
        "historical_version_allowlist": sorted(versions)}
    print("E543_LEGACY_REVIEW D173 E149 Agent170 CODE ONLY Activity Web Tab D172 Guard",
          "INHERITED_FAIL" if evidence["results"]["D173 E149 Agent170 CODE ONLY Activity Web Tab D172 Guard"]["same_failure_signature"] else "REVIEW_REQUIRED")
    Path("e543-baseline-review.json").write_text(json.dumps(evidence, indent=2)+"\n", encoding="utf-8")
    print("E543_DIAGNOSTIC_EVIDENCE_WRITTEN; NOT A RELEASE PASS")

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline-review", action="store_true")
    args = parser.parse_args()
    if args.baseline_review:
        review()
    else:
        scope()
