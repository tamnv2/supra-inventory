#!/usr/bin/env python3
"""Exact PR1037 Owner grant for the existing Worker only; R3 remains independent."""
import os
import subprocess
import tempfile
from pathlib import Path

import pda_manager_release_gate as existing
from pda_manager_source_review import git

REPO = "tamnv2/supra-inventory"
MERGE = "9d9fe3faa349098006bc3caed59b21ae7de24b3c"
SOURCE = "66b487c8f9c1a92ae7212e65d3f47e0fd3d7919d"
LIVE_BASE = "840c02b7ff7870e9a90dd3ff7a342b099093ce34"
MARKER = "D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1037 9d9fe3faa349098006bc3caed59b21ae7de24b3c"
CONFIRMATION = "DUYET PDA 1037 WORKER ONLY " + MERGE
AUTH_FILES = {".github/workflows/deploy-beta.yml", "tools/pda_manager_1037_release_gate.py"}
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

def release():
    env = os.environ
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_REF") == "refs/heads/main", "exact protected repository/ref")
    require(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "manual Owner dispatch only")
    require(env.get("GITHUB_ACTOR") == env.get("GITHUB_TRIGGERING_ACTOR") == "tamnv2", "exact Owner actor")
    require(env.get("PDAM_1037_CONFIRMATION") == CONFIRMATION, "exact independent Owner confirmation")
    require(not any(env.get("PDAM_" + n + "_" + k) for n in ("044", "1030", "1031", "1032", "1036") for k in ("SOURCE", "CONFIRMATION")), "no mixed historical grant")
    head = git("rev-parse", "HEAD")
    require(head == env.get("GITHUB_SHA") and git("show", "-s", "--format=%s", head) == MARKER, "exact release checkout/marker")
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
    # Replay original PDA-only source guard on the immutable reviewed checkout.
    # No R3/D172 release code, provider config or shared business runtime is repinned.
    with tempfile.TemporaryDirectory() as tmp:
        checkout = str(Path(tmp) / "source")
        subprocess.run(["git", "worktree", "add", "--detach", checkout, MERGE], check=True)
        try:
            subprocess.run(["python3", "-c", "from pda_manager_source_review import verify_1037_scope; verify_1037_scope('"+SOURCE+"')"], cwd=Path(checkout)/"tools", check=True)
        finally:
            subprocess.run(["git", "worktree", "remove", "--force", checkout], check=True)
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
    release()
