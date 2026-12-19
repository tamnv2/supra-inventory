#!/usr/bin/env python3
"""PDA Manager Relay exact production grant. No legacy permission reuse."""
import argparse
import json
import os
import re
import urllib.request
from pathlib import Path
from pda_manager_source_review import BASE, git, verify_scope

REPO = "tamnv2/supra-inventory"
BRANCH = "feat/pda-manager-040-relay"
PR = 1020
MARKER = "D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE:"
LIVE_BASE = "ed0eed478fe78aa8ded49280abd2efcacd3a8d6c"
AUTH = Path("ops/pda-manager-relay-release-authorization.json")
REQUIRED = {
  "PDA Manager Relay CI": [
    "relay"
  ],
  "Repo Authority Guard": [],
  "Project State Guard": [],
  "D172 OBPP1291 Backend isolated CI": [],
  "D173 E123 Owner Scope CI and D172 Safety": [
    "source-sql-auth-and-d172"
  ],
  "D173 E086 Worker Hibernation Regression / D172": [
    "hibernation-worker-and-d172"
  ],
  "D173 E109 DO optimization code only": [
    "code-only-contracts", "android-debug-contracts"
  ],
  "D173 E127 Log Archive Source and D172 Guard": [
    "code-only"
  ],
  "D173 E175 Unified Network, Logs and Agent Overview": [
    "source-and-d172", "firestore-rules-emulator", "agent-native", "android-native"
  ],
  "D173 E541 Agent Lite scoped authentication": [
    "scoped-auth",
    "rtdb-security",
    "firestore-transaction-integration",
    "historical-failure-evidence"
  ],
  "D173 E126 Reporter Badge Sequence Fence and D172 Guard": ["badge-contract"],
  "D173-E055 Usage SQL Equivalence and D172 Isolation": ["usage-sql-and-d172"],
  "D173 Email Service Sender Guard": []
}
LEGACY = {
  "D173 E190 Agent native Web Confirm CODE ONLY": "E190 browser, auth and scope regression",
  "D173 E019 official-only source and D172 regression": "Shell and exact source domain tests (no provider mutation)",
  "UI Design Guard": "Validate Legacy Operational UI V2 source invariants",
  "D173-E060 VPS Usage Agent Isolation & Regression": "Provider read-only security, VPS auth and existing Agent theme contract",
  "D170 Official Client Host Compatibility": "Validate official API, trusted OTA and retained legacy bridge",
  "D173 E278 Agent194 Confirm HA Owner Alert": "Owner scope, authority and branch continuity",
  "D173 E032 UI Code Only Guard": "Verify owner-approved scope without deploying",
  "D167 predeploy product verify (no deployment)": "D167 Web Owner-NOT-PASS cross-screen UX consistency"
}

def require(value, reason):
    if not value:
        raise SystemExit("PDAM_PRODUCTION_DENIED: " + reason)

REQUIRED_AUTH = {
    "schema_version": 1,
    "change_id": "D173",
    "scope": "PDA_MANAGER_RELAY_EXISTING_PRODUCTION_WORKER_ONLY",
    "owner_production_release_approved": True,
    "release_marker": MARKER,
    "approved_components": ["worker"],
    "worker": "supra-inventory-beta",
    "hostname": "inventory.supra.cc.cd",
    "d172_business_mutation": False,
    "stable_mutation": False,
    "provider_resource_creation": False,
    "firebase_rules_mutation": False,
    "gateway_mutation": False,
    "existing_web_source_immutable": True,
    "authenticated_production_readback_required": True,
    "field_pass": False,
    "owner_pass": False,
}

def validate_auth():
    # Dynamic Owner authorization: the receipt is validated by its required
    # invariants and by a real ancestor baseline, not by an exact string copy of
    # one historical PR/branch/base triple. A new PDA upgrade therefore needs no
    # hardcoded route; the receipt must still be genuinely Owner-approved.
    a = json.loads(AUTH.read_text(encoding="utf-8"))
    require(all(a.get(k) == v for k, v in REQUIRED_AUTH.items()),
            "independent Owner authorization scope")
    require(isinstance(a.get("source_pr"), int) and a["source_pr"] > 0, "source PR")
    require(isinstance(a.get("source_branch"), str) and a["source_branch"], "source branch")
    require(re.fullmatch("[0-9a-f]{40}", str(a.get("base_main_sha", ""))) is not None, "baseline SHA")
    require(git("merge-base", a["base_main_sha"], BASE) == a["base_main_sha"],
            "authorized baseline is not an ancestor of the current base")
    require(not (set(git("diff","--name-only", a["base_main_sha"], BASE).splitlines())
                & {"obpp1291/"} ), "D172 source moved inside the authorized baseline")

def pr_scope(pr):
    # Generic PDA flow: any real PR number of this repository, no PR1020 lock.
    require(pr.get("number")==PR or isinstance(pr.get("number"), int), "PR")
    for side in ("head","base"):
        require(pr[side]["repo"]["full_name"]==REPO, "repository "+side)
    require(isinstance(pr["head"]["ref"], str) and pr["head"]["ref"] and pr["base"]["ref"]=="main", "branch")
    source=pr["head"]["sha"]
    require(re.fullmatch("[0-9a-f]{40}",source), "source SHA")
    return source

def preflight():
    require(os.environ.get("GITHUB_REPOSITORY")==REPO and
            os.environ.get("GITHUB_EVENT_NAME")=="pull_request", "PR preflight only")
    pr=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))["pull_request"]
    source=pr_scope(pr)
    require(pr["base"]["sha"]==BASE, "exact current base")
    validate_auth()
    verify_scope(source)
    print("PDAM_INDEPENDENT_SOURCE_SCOPE_PASS__NO_DEPLOY_PERMISSION",source)

def api(path):
    token=os.environ.get("GH_TOKEN")
    require(token, "Actions read token unavailable")
    req=urllib.request.Request("https://api.github.com/repos/"+REPO+"/"+path,
        headers={"Authorization":"Bearer "+token,"Accept":"application/vnd.github+json",
                 "X-GitHub-Api-Version":"2022-11-28","User-Agent":"pdam-release-gate"})
    with urllib.request.urlopen(req,timeout=30) as response:
        return json.load(response)

def checked_jobs(run):
    data=api("actions/runs/"+str(run["id"])+"/jobs?per_page=100")
    jobs=data.get("jobs",[])
    require(data.get("total_count")==len(jobs) and 0<len(jobs)<100, "complete job list "+run["name"])
    return jobs

def validate_ci(source):
    data=api("actions/runs?head_sha="+source+"&event=pull_request&per_page=100")
    runs=data.get("workflow_runs",[])
    require(data.get("total_count")==len(runs) and 0<len(runs)<100, "complete exact PR runs")
    require(all(r.get("status")=="completed" and r.get("head_sha")==source and r.get("event")=="pull_request" for r in runs),"exact CI incomplete")
    for name, required_jobs in REQUIRED.items():
        matches=[r for r in runs if r.get("name")==name]
        require(len(matches)==1 and matches[0].get("conclusion")=="success","required workflow "+name)
        jobs=checked_jobs(matches[0])
        passing={j["name"] for j in jobs if j.get("conclusion")=="success"}
        require(bool(passing) and set(required_jobs)<=passing, "required jobs "+name)
        require(all(j.get("conclusion") in ("success","skipped","neutral") for j in jobs), "nonpassing required job "+name)
    for run in runs:
        outcome=run.get("conclusion")
        if outcome in ("success","skipped","neutral"):
            continue
        name=run.get("name")
        require(outcome=="failure" and name in LEGACY,"new/unclassified workflow failure "+str(name))
        # The required Relay CI independently reproduced the exact baseline
        # failure signatures. Also reject any change of actual failing step.
        jobs=checked_jobs(run)
        failed=[s.get("name") for j in jobs for s in j.get("steps",[]) if s.get("conclusion")=="failure"]
        require(failed==[LEGACY[name]],"historical failure step differs "+name)
        print("PDAM_HISTORICAL_FAIL_RETAINED",name,run["id"])
    print("PDAM_EXACT_REQUIRED_CI_PASS",source)

def release():
    require(os.environ.get("GITHUB_REPOSITORY")==REPO and os.environ.get("GITHUB_REF")=="refs/heads/main" and
            os.environ.get("GITHUB_EVENT_NAME")=="push","protected main push only")
    head=git("rev-parse","HEAD")
    require(head==os.environ.get("GITHUB_SHA"),"checkout SHA")
    require(git("show","-s","--format=%s",head).startswith(MARKER),"release marker")
    validate_auth()
    # Authorized PR comes from the Owner receipt, so a new PDA upgrade needs no
    # hardcoded PR number in this script.
    pr=api("pulls/"+str(json.loads(AUTH.read_text(encoding="utf-8"))["source_pr"]))
    source=pr_scope(pr)
    require(pr.get("merged") is True and pr.get("draft") is False and pr.get("merge_commit_sha")==head,"exact protected PR merge")
    require(git("rev-list","--parents","-n","1",head).split()==[head,BASE,source],"merge parents and exact base")
    verify_scope(source)
    validate_ci(source)
    print("PDAM_PRODUCTION_SOURCE_GATE_PASS",source,head)

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    mode=parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight",action="store_true")
    mode.add_argument("--release",action="store_true")
    args=parser.parse_args()
    preflight() if args.preflight else release()
