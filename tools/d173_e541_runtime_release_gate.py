#!/usr/bin/env python3
"""E541 protected v196/runtime release; no inherited release permission."""
import argparse
import json
import os
from pathlib import Path
import subprocess
from d173_e541_lite_release_gate import (
    REPO, BASE, REQUIRED, require, git, api, ancestor, same_tree,
    valid_sha, validate_run,
)
from d173_e541_recovery import ORIGINAL_MERGE, verify_recovery_merge
MARKER = "D173-E541_AGENT196_RUNTIME_RELEASE:"
COMPONENTS = {"worker", "firestore", "rtdb", "agent"}
EXTRA = {
    "D173 E127 Log Archive Source and D172 Guard": set(),
    "D173 E126 Reporter Badge Sequence Fence and D172 Guard": {"badge-contract"},
    "D173 E109 DO optimization code only": set(),
    "Deploy Beta Firestore Relay": {"beta-firestore-relay"},
    "Deploy Beta RTDB Rules": {"beta-rtdb-rules"},
}
IMMUTABLE = ("web/", "android/", "relay-agent-webview2-host/", "obpp1291/",
             "functions/", "pda-management/", "ops/apps-script/",
             "service/wrangler.beta.toml", "service/wrangler.stable.toml",
             "firebase.json", "firebase/firestore.indexes.json",
             "ops/project-scope.json", "ops/resource-registry.json")
def ci_runs(source):
    data = api("actions/runs?head_sha=" + source + "&event=pull_request&per_page=100")
    runs = data.get("workflow_runs", [])
    require(data.get("total_count") == len(runs) and 0 < len(runs) < 100,
            "exact PR CI list unavailable or truncated")
    require(all(r.get("status") == "completed" for r in runs), "PR CI incomplete")
    names = {name: jobs for name, jobs in REQUIRED.values()}
    names.update(EXTRA)
    for name, expected in names.items():
        found = [r for r in runs if r.get("name") == name]
        require(len(found) == 1, "missing or ambiguous workflow " + name)
        run = found[0]
        data = api("actions/runs/" + str(run["id"]) + "/jobs?per_page=100")
        jobs = data.get("jobs", [])
        require(data.get("total_count") == len(jobs), "job list incomplete " + name)
        validate_run(run, jobs, name, expected, source, {"pull_request"})
    return {r["name"]: r["id"] for r in runs if r.get("conclusion") not in
            ("success", "skipped", "neutral")}
def check_agent_version():
    require(Path("relay-agent/VERSION").read_text(encoding="utf-8").strip() == "196"
            and "AgentBuild = 196;" in Path("relay-agent/AgentConfig.cs").read_text(encoding="utf-8")
            and "0.196.0.0" in Path("relay-agent/SupraInventoryRelayAgent.csproj").read_text(encoding="utf-8")
            and "RequiredHostBuild = 14;" in Path("relay-agent/AgentBrowserBundle.cs").read_text(encoding="utf-8"),
            "v196/Host14 pin")

def authorize(component):
    require(component in COMPONENTS, "component")
    require(os.environ.get("GITHUB_REPOSITORY") == REPO and
            os.environ.get("GITHUB_REF") == "refs/heads/main" and
            os.environ.get("GITHUB_EVENT_NAME") in ("push", "workflow_dispatch"),
            "protected main only")
    head = git("rev-parse", "HEAD")
    require(head == os.environ.get("GITHUB_SHA"), "checkout SHA")
    if git("show", "-s", "--format=%s", head).startswith("D173-E542_LITE_CORE_RUNTIME_RELEASE:"):
        from d173_e542_release_gate import authorize_runtime
        authorize_runtime(component)
        return
    lite = json.loads(Path("ops/project-state.json").read_text(encoding="utf-8")).get("d173_agent_lite", {})
    compat = lite.get("stable_compatibility", {})
    require(lite.get("checkpoint") == "D173-E541" and lite.get("pr") == 1016
            and lite.get("owner_code_approved") is True
            and lite.get("owner_scoped_rollout_approved") is True
            and compat.get("owner_v196_release_approved") is True
            and compat.get("target_version") == 196 and compat.get("host_build") == 14,
            "explicit v196 Owner authority")
    pr = api("pulls/1016")
    source, merge = pr.get("head", {}).get("sha"), pr.get("merge_commit_sha")
    require(pr.get("merged") is True and pr.get("base", {}).get("ref") == "main"
            and valid_sha(source) and valid_sha(merge), "protected PR merge")
    require(git("rev-list", "--parents", "-n", "1", merge).split() == [merge, BASE, source]
            and ancestor(merge, head) and git("show", "-s", "--format=%s", merge).startswith(MARKER)
            and same_tree(source, merge), "exact original protected merge / source drift")
    if head != merge:
        require(merge == ORIGINAL_MERGE and component in {"firestore", "agent"}, "recovery component scope")
        verify_recovery_merge(head, api, validate_run)
    require(subprocess.run(["git", "diff", "--quiet", BASE, head, "--", *IMMUTABLE]).returncode == 0,
            "D172/provider/Host14/PDA/Web immutable")
    check_agent_version()
    failures = ci_runs(source)
    if failures:
        review = lite.get("runtime_failure_review", {})
        reviewed = review.get("source_sha")
        require(valid_sha(reviewed) and ancestor(reviewed, source) and same_tree(reviewed, source)
                and review.get("verified") is True and review.get("required_checks_excluded") is False,
                "unreviewed nonpassing exact PR workflows")
        old = ci_runs(reviewed)
        require(old == review.get("nonblocking_run_ids") and set(old) == set(failures),
                "nonpassing workflow review differs")
    print("E541_RUNTIME_GATE_PASS", component, source, head)
if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--component", choices=sorted(COMPONENTS))
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        check_agent_version()
        print("E541_WINDOWS_UTF8_VERSION_PIN_PASS")
    elif args.component:
        authorize(args.component)
    else:
        parser.error("component required")
