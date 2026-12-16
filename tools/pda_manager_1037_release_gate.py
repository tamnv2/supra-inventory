#!/usr/bin/env python3
"""Exact PR1037 Owner grant for the existing Worker only; R3 remains independent."""
import os
import json
import sys
import subprocess
import tempfile
from pathlib import Path

import pda_manager_release_gate as existing
from pda_manager_source_review import git, COMMANDS, signature

REPO = "tamnv2/supra-inventory"
MERGE = "9d9fe3faa349098006bc3caed59b21ae7de24b3c"
SOURCE = "66b487c8f9c1a92ae7212e65d3f47e0fd3d7919d"
LIVE_BASE = "840c02b7ff7870e9a90dd3ff7a342b099093ce34"
MARKER = "D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1037 9d9fe3faa349098006bc3caed59b21ae7de24b3c"
CONFIRMATION = "DUYET PDA 1037 WORKER ONLY " + MERGE
AUTH_FILES = {".github/workflows/deploy-beta.yml","tools/pda_manager_1037_release_gate.py","ops/project-state.json",".github/workflows/pda-manager-relay-ci.yml",".github/workflows/d173-e126-badge-ci.yml","tools/d173_e097_startup_regression.mjs",".github/workflows/d173-d172-isolation.yml"}
AUTH_BRANCH = "chore/pda-1037-release-auth"
AUTH_STATE = json.loads("{\"date_vn\":\"2026-12-16\",\"pr\":1038,\"branch\":\"chore/pda-1037-release-auth\",\"approved_merge\":\"9d9fe3faa349098006bc3caed59b21ae7de24b3c\",\"reviewed_pr\":1037,\"owner_release_approved\":true,\"scope\":\"EXISTING_WORKER_ONLY_PDA_AUTHENTICATOR\",\"release\":\"OWNER_AUTHORIZED__PROTECTED_PR_CI_AND_MANUAL_DISPATCH_PENDING\",\"production_deployed\":false,\"field_pass\":false,\"owner_pass\":false,\"d172\":\"INDEPENDENT_HOLD\",\"stable\":\"OWNER_GATED\",\"prior_failed_candidate\":\"89401e9e1412318300ce2a642a933bdf0cbf7eaa\",\"ci_repair\":\"STATE_COUPLING__EXACT_AUTHORIZATION_PR_TEST_ROUTING__NO_RUNTIME_DELTA\",\"legacy_failures\":\"EXACT_ORIGINAL_1037_BASELINE_EVIDENCE_RETAINED\"}")
FAILURES = {
    49786322425: "D170 Official Client Host Compatibility",
    49786322575: "D167 predeploy product verify (no deployment)",
    49786322607: "D173 E019 official-only source and D172 regression",
    49786322645: "UI Design Guard",
    49786322662: "D173 E278 Agent194 Confirm HA Owner Alert",
    49786323469: "D173-E060 VPS Usage Agent Isolation & Regression",
    49786322707: "D173 E541 Agent Lite Windows candidate",
}

def require(ok, reason):
    if not ok:
        raise SystemExit("PDAM_1037_PRODUCTION_DENIED: " + reason)

def verify_authorization_scope(head):
    require(git("rev-parse", "HEAD^{tree}") == git("rev-parse", head+"^{tree}"), "exact authorization checkout tree")
    require(git("merge-base", MERGE, head) == MERGE, "exact approved merge ancestor")
    require(set(git("diff", "--name-only", MERGE, head).splitlines()) == AUTH_FILES, "authorization-only delta")
    baseline = json.loads(git("show", MERGE+":ops/project-state.json"))
    current = json.loads(Path("ops/project-state.json").read_text(encoding="utf-8"))
    require(current.pop("parallel_pda_1038_release_authorization", None) == AUTH_STATE and current == baseline, "exact independent release state; original state unchanged")

def verify_original_source():
    require(git("rev-list", "--parents", "-n", "1", MERGE).split() == [MERGE, LIVE_BASE, SOURCE], "exact original merge parents")
    require(git("rev-parse", MERGE+"^{tree}") == git("rev-parse", SOURCE+"^{tree}"), "merge identical to reviewed source")
    with tempfile.TemporaryDirectory() as tmp:
        checkout = str(Path(tmp) / "source")
        subprocess.run(["git", "worktree", "add", "--detach", checkout, MERGE], check=True)
        try:
            subprocess.run(["python3", "-c", "import sys; sys.path.insert(0, 'tools'); from pda_manager_source_review import verify_1037_scope; verify_1037_scope('"+SOURCE+"')"], cwd=checkout, check=True)
        finally:
            subprocess.run(["git", "worktree", "remove", "--force", checkout], check=True)

def preflight(review=False):
    env = os.environ
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_EVENT_NAME") == "pull_request", "PR-only test context")
    pr = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(pr["number"] == 1038 and pr["head"]["ref"] == AUTH_BRANCH and pr["base"]["ref"] == "main" and pr["base"]["sha"] == MERGE, "exact authorization PR")
    require(all(pr[k]["repo"]["full_name"] == REPO for k in ("head", "base")), "exact repository")
    head = pr["head"]["sha"]
    verify_authorization_scope(head)
    verify_original_source()
    if review:
        evidence = {"base": MERGE, "head": head, "unchanged_runtime": True, "historical": {}}
        with tempfile.TemporaryDirectory() as tmp:
            baseline = Path(tmp)/"base"
            git("worktree", "add", "--detach", str(baseline), MERGE)
            try:
                for name, command in COMMANDS.items():
                    before, after = signature(command, baseline), signature(command, Path.cwd())
                    inherited = before == after and before["exit"] != 0 and bool(before["tests"] or before["denials"] or before["errors"])
                    status = "INHERITED_FAIL" if inherited else ("BOTH_PASS" if before["exit"] == after["exit"] == 0 else "REVIEW_REQUIRED")
                    evidence["historical"][name] = {"result":status, "baseline":before, "candidate":after}
                    print("PDAM_1038_HISTORICAL_REVIEW", name, status)
            finally:
                git("worktree", "remove", "--force", str(baseline))
        Path("pda-manager-source-review.json").write_text(json.dumps(evidence, indent=2)+"\n")
        require(all(v["result"] != "REVIEW_REQUIRED" for v in evidence["historical"].values()), "new or unclassified historical regression")
    print("PDAM_1038_AUTHORIZATION_SOURCE_PASS__NO_DEPLOY_PERMISSION")

def verify_authorization_ci(head):
    pr = existing.api("pulls/1038")
    require(pr.get("merged") is True and pr.get("draft") is False and pr.get("merge_commit_sha") == head, "exact merged authorization PR")
    require(pr["head"]["ref"] == AUTH_BRANCH and pr["base"]["ref"] == "main" and all(pr[k]["repo"]["full_name"] == REPO for k in ("head", "base")), "exact authorization PR scope")
    source = pr["head"]["sha"]
    require(existing.api("git/commits/"+source)["tree"]["sha"] == git("rev-parse", head+"^{tree}"), "authorization merge tree identical to CI source")
    data = existing.api("actions/runs?head_sha="+source+"&event=pull_request&per_page=100")
    runs = data["workflow_runs"]
    require(data["total_count"] == len(runs) and 0 < len(runs) < 100 and all(r["head_sha"] == source and r["event"] == "pull_request" and r["status"] == "completed" for r in runs), "exact authorization CI complete")
    mandatory = {"Repo Authority Guard":"authority", "Project State Guard":"continuity", "PDA Manager Relay CI":"relay", "D173 E086 Worker Hibernation Regression / D172":"hibernation-worker-and-d172", "D173 E126 Reporter Badge Sequence Fence and D172 Guard":"badge-contract", "D173 D172 Business Isolation Guard":"d173-boundary"}
    for name, job in mandatory.items():
        matches = [r for r in runs if r["name"] == name]
        require(len(matches) == 1 and matches[0]["conclusion"] == "success", "authorization required workflow "+name)
        require(any(j["name"] == job and j["conclusion"] == "success" for j in existing.checked_jobs(matches[0])), "authorization required job "+job)
    for run in runs:
        if run["conclusion"] in ("success", "skipped", "neutral"):
            continue
        name = run["name"]
        require(run["conclusion"] == "failure" and name in FAILURES.values() and name in existing.LEGACY, "new authorization CI failure "+name)
        failed = [s["name"] for j in existing.checked_jobs(run) for s in j.get("steps", []) if s.get("conclusion") == "failure"]
        require(failed == [existing.LEGACY[name]], "historical authorization failure step drift "+name)
    print("PDAM_1038_EXACT_AUTHORIZATION_CI_PASS", source)

def release():
    env = os.environ
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_REF") == "refs/heads/main", "exact protected repository/ref")
    require(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "manual Owner dispatch only")
    require(env.get("GITHUB_ACTOR") == env.get("GITHUB_TRIGGERING_ACTOR") == "tamnv2", "exact Owner actor")
    require(env.get("PDAM_1037_CONFIRMATION") == CONFIRMATION, "exact independent Owner confirmation")
    require(not any(env.get("PDAM_" + n + "_" + k) for n in ("044", "1030", "1031", "1032", "1036") for k in ("SOURCE", "CONFIRMATION")), "no mixed historical grant")
    head = git("rev-parse", "HEAD")
    require(head == env.get("GITHUB_SHA") and git("show", "-s", "--format=%s", head) in (MARKER, MARKER+" (#1038)"), "exact release checkout/marker")
    require(git("rev-list", "--parents", "-n", "1", head).split() == [head, MERGE], "one authorization commit over approved merge")
    require(set(git("diff", "--name-only", MERGE, head).splitlines()) == AUTH_FILES, "authorization-only delta")
    main = existing.api("branches/main")
    require(main.get("protected") is True and main["commit"]["sha"] == head, "current protected main")
    pr = existing.api("pulls/1037")
    require(pr.get("merged") is True and pr.get("draft") is False and pr.get("merge_commit_sha") == MERGE, "exact merged PR")
    require(pr["head"]["sha"] == SOURCE and pr["head"]["ref"] == "feature/pda-manager-authenticator-20261216" and pr["base"]["ref"] == "main", "exact PR source")
    require(all(pr[k]["repo"]["full_name"] == REPO for k in ("head", "base")), "exact PR repositories")
    require(git("rev-list", "--parents", "-n", "1", MERGE).split() == [MERGE, LIVE_BASE, SOURCE], "exact merge parents")
    require(git("rev-parse", MERGE+"^{tree}") == git("rev-parse", SOURCE+"^{tree}"), "merge identical to reviewed source")
    verify_authorization_scope(head)
    verify_original_source()
    verify_authorization_ci(head)
    existing.REQUIRED = {**existing.REQUIRED,
        "PDA timed lock candidate CI": ["isolated-candidate"],
        "D173 D172 Business Isolation Guard": ["d173-boundary"]}
    existing.LEGACY = {**existing.LEGACY,
        "D173 E541 Agent Lite Windows candidate": "Build v196 native and run preserved v195 plus Lite transport smoke"}
    existing.validate_ci(SOURCE)
    data = existing.api("actions/runs?head_sha="+SOURCE+"&event=pull_request&per_page=100")
    runs = data["workflow_runs"]
    require({r["id"]: r["name"] for r in runs if r["conclusion"] == "failure"} == FAILURES, "exact seven Owner-accepted unrelated CI failures")
    native = next(r for r in runs if r["id"] == 49786322707)
    jobs = existing.checked_jobs(native)
    require(any(j["name"] == "native-lite" and j["conclusion"] == "success" for j in jobs), "independent Lite native pass")
    failed = [j for j in jobs if j["conclusion"] == "failure"]
    require(len(failed)==1 and failed[0]["name"]=="native-agent196", "exact historical Agent failure")
    require(git("show", LIVE_BASE+":relay-agent/VERSION").strip()=="197" and git("diff","--name-only",LIVE_BASE,SOURCE,"--","relay-agent/",".github/workflows/d173-e541-agent-lite-native.yml")=="", "unchanged legacy native source")
    logs = subprocess.check_output(["gh","run","view",str(native["id"]),"--job",str(failed[0]["id"]),"--log-failed","--repo",REPO],text=True)
    require("Agent file version mismatch" in logs and "Build succeeded." in logs, "confirmed baseline version assertion")
    # Previous protected production deployment is exact base of PR1037.
    run = existing.api("actions/runs/49680592696")
    require(run.get("head_sha")==LIVE_BASE and run.get("event")=="workflow_dispatch" and run.get("status")=="completed" and run.get("conclusion")=="success", "previous protected production run")
    previous = [j for j in existing.checked_jobs(run) if j.get("id")==153028527089 and j.get("name")=="deploy-beta" and j.get("conclusion")=="success"]
    require(len(previous)==1, "previous exact deployment job")
    passing = {s["name"] for s in previous[0]["steps"] if s.get("conclusion")=="success"}
    require({"D167 Owner release authorization for worker", "PDA Manager live production source fence before mutation", "Deploy Beta Worker, Web assets and Durable Object", "Verify Beta health, Root secret and SQLite schema", "E541 read back existing D166 secret name without mutation", "PDA Manager production public route and unauthenticated boundary readback"} <= passing, "previous exact production receipts")
    print("PDAM_1037_EXACT_MANUAL_WORKER_ONLY_GATE_PASS", MERGE, head)

if __name__ == "__main__":
    if sys.argv[1:] == ["--preflight"]:
        preflight()
    elif sys.argv[1:] == ["--review"]:
        preflight(review=True)
    elif not sys.argv[1:]:
        release()
    else:
        raise SystemExit("unsupported mode")
