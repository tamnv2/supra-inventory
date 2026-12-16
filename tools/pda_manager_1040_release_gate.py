#!/usr/bin/env python3
"""Exact PR1040 Owner grant for the existing Worker only; R3 remains independent."""
import os
import json
import sys
import subprocess
import tempfile
from pathlib import Path

import pda_manager_release_gate as existing
from pda_manager_source_review import git, COMMANDS, signature

REPO = "tamnv2/supra-inventory"
MERGE = "a95a51b090e04693d61774a4393bbc6318ad01d7"
SOURCE = "e5d97074867c87e9e1db41b9ff7b154430fc99d8"
LIVE_BASE = "228f8c8df65e0da378c4eb263bdb7b51554f0d78"
MARKER = "D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1040 a95a51b090e04693d61774a4393bbc6318ad01d7"
CONFIRMATION = "DUYET PDA 1040 WORKER ONLY " + MERGE
AUTH_FILES = set([".github/workflows/d173-e055-usage.yml",".github/workflows/d173-e127-source.yml",".github/workflows/d173-e175-source.yml",".github/workflows/d173-e541-agent-lite.yml",".github/workflows/d173-e126-badge-ci.yml",".github/workflows/d173-e109-do-optimization.yml",".github/workflows/d173-d172-isolation.yml","tools/d173_e097_startup_regression.mjs",".github/workflows/pda-manager-relay-ci.yml",".github/workflows/deploy-beta.yml","ops/project-state.json","tools/pda_manager_1040_release_gate.py"])
AUTH_BRANCH = "chore/pda-1040-release-auth"
AUTH_MERGE = "7a471f684e625429e17c87ceeeb3929551faf579"
AUTH_SOURCE = "4f9b58d1d3d7d529a0146aeb14a524ccbea08076"
REPAIR_BRANCH = "chore/pda-1040-release-repair"
REPAIR_MARKER = MARKER + " ROUTING REPAIR"
EXPR_BASE = "d1180b8b8b06c7f3374bf5b434f59e12c6852e45"
EXPR_PREVIOUS_SOURCE = "8368f0f0896e91438528bca320e1abfd7026e0be"
EXPR_BRANCH = "chore/pda-1040-expression-repair"
EXPR_MARKER = MARKER + " WORKFLOW EXPRESSION REPAIR"
EXPR_STATE = json.loads("{\"date_vn\":\"2026-12-17\",\"reviewed_pr\":1040,\"routing_repair_pr\":1042,\"routing_merge\":\"d1180b8b8b06c7f3374bf5b434f59e12c6852e45\",\"branch\":\"chore/pda-1040-expression-repair\",\"scope\":\"PDA_WORKER_WORKFLOW_EXPRESSION_ONLY\",\"release\":\"PROTECTED_PR_CI_AND_MANUAL_OWNER_DISPATCH_PENDING\",\"production_deployed\":false,\"field_pass\":false,\"owner_pass\":false,\"d172\":\"INDEPENDENT_HOLD\",\"stable\":\"OWNER_GATED\",\"ota\":\"OPTIONAL\"}")
REPAIR_STATE = json.loads("{\"date_vn\":\"2026-12-17\",\"repair_pr\":1042,\"authorization_pr\":1041,\"reviewed_pr\":1040,\"authorization_merge\":\"7a471f684e625429e17c87ceeeb3929551faf579\",\"scope\":\"PDA_WORKER_RELEASE_ROUTING_ONLY\",\"release\":\"PROTECTED_PR_CI_AND_MANUAL_OWNER_DISPATCH_PENDING\",\"production_deployed\":false,\"field_pass\":false,\"owner_pass\":false,\"d172\":\"INDEPENDENT_HOLD\",\"stable\":\"OWNER_GATED\",\"ota\":\"OPTIONAL\"}")
REPAIR_FILES = set(["ops/project-state.json",".github/workflows/d173-e055-usage.yml",".github/workflows/d173-e127-source.yml",".github/workflows/d173-e175-source.yml",".github/workflows/d173-e541-agent-lite.yml",".github/workflows/d173-e126-badge-ci.yml",".github/workflows/d173-d172-isolation.yml","tools/d173_e097_startup_regression.mjs",".github/workflows/pda-manager-relay-ci.yml",".github/workflows/deploy-beta.yml","tools/pda_manager_1040_release_gate.py"])
AUTH_STATE = json.loads("{\"date_vn\":\"2026-12-16\",\"reviewed_pr\":1040,\"branch\":\"chore/pda-1040-release-auth\",\"approved_merge\":\"a95a51b090e04693d61774a4393bbc6318ad01d7\",\"owner_release_approved\":true,\"scope\":\"EXISTING_WORKER_ONLY_PDA_CONDITION_JOURNAL\",\"release\":\"OWNER_AUTHORIZED__PROTECTED_PR_CI_AND_MANUAL_DISPATCH_PENDING\",\"production_deployed\":false,\"field_pass\":false,\"owner_pass\":false,\"d172\":\"INDEPENDENT_HOLD\",\"stable\":\"OWNER_GATED\",\"ota\":\"OPTIONAL\"}")
ORIGINAL_FAILURES = json.loads("[{\"name\":\"D173-E055 Usage SQL Equivalence and D172 Isolation\",\"id\":49836257612,\"job\":\"usage-sql-and-d172\",\"step\":\"Fail-closed Owner Worker release preflight\"},{\"name\":\"D170 Official Client Host Compatibility\",\"id\":49836258704,\"job\":\"compatibility\",\"step\":\"Validate official API, trusted OTA and retained legacy bridge\"},{\"name\":\"D173 E541 Agent Lite Windows candidate\",\"id\":49836258779,\"job\":\"native-agent196\",\"step\":\"Build v196 native and run preserved v195 plus Lite transport smoke\"},{\"name\":\"D173 E086 Worker Hibernation Regression / D172\",\"id\":49836257526,\"job\":\"hibernation-worker-and-d172\",\"step\":\"Exercise WebSocket handler text/binary/closing (not only static grep)\"},{\"name\":\"D173-E060 VPS Usage Agent Isolation & Regression\",\"id\":49836258449,\"job\":\"vps-usage-scope\",\"step\":\"Provider read-only security, VPS auth and existing Agent theme contract\"},{\"name\":\"D173 E019 official-only source and D172 regression\",\"id\":49836258737,\"job\":\"source\",\"step\":\"Shell and exact source domain tests (no provider mutation)\"},{\"name\":\"D173 E127 Log Archive Source and D172 Guard\",\"id\":49836258744,\"job\":\"code-only\",\"step\":\"Source exact scope and release fail closed until CI receipt\"},{\"name\":\"D173 E109 DO optimization code only\",\"id\":49836258327,\"job\":\"code-only-contracts\",\"step\":\"Actual SQLite, WebSocket and background contracts (no provider)\"},{\"name\":\"D173 E541 Agent Lite scoped authentication\",\"id\":49836258134,\"job\":\"scoped-auth\",\"step\":\"Exact E541 source scope only (no release authorization)\"},{\"name\":\"UI Design Guard\",\"id\":49836258594,\"job\":\"legacy-operational-v2\",\"step\":\"Validate Legacy Operational UI V2 source invariants\"},{\"name\":\"D167 predeploy product verify (no deployment)\",\"id\":49836258538,\"job\":\"web-service\",\"step\":\"D167 Web Owner-NOT-PASS cross-screen UX consistency\"},{\"name\":\"D173 E278 Agent194 Confirm HA Owner Alert\",\"id\":49836257391,\"job\":\"source\",\"step\":\"Owner scope, authority and branch continuity\"},{\"name\":\"D173 E175 Unified Network, Logs and Agent Overview\",\"id\":49836257313,\"job\":\"source-and-d172\",\"step\":\"E175 Owner scope preflight for each shipping component\"}]")

def require(ok, reason):
    if not ok:
        raise SystemExit("PDAM_1040_PRODUCTION_DENIED: " + reason)

def verify_authorization_scope(head):
    require(git("rev-parse", "HEAD^{tree}") == git("rev-parse", head+"^{tree}"), "exact authorization checkout tree")
    require(git("merge-base", MERGE, head) == MERGE, "exact approved merge ancestor")
    require(set(git("diff", "--name-only", MERGE, head).splitlines()) == AUTH_FILES, "authorization-only delta")
    baseline = json.loads(git("show", MERGE+":ops/project-state.json"))
    current = json.loads(Path("ops/project-state.json").read_text(encoding="utf-8"))
    if git("merge-base", AUTH_MERGE, head) == AUTH_MERGE:
        require(current.pop("parallel_pda_1040_release_routing_repair", None) == REPAIR_STATE, "exact PDA routing repair state")
    if git("merge-base", EXPR_BASE, head) == EXPR_BASE:
        require(current.pop("parallel_pda_1040_release_expression_repair", None) == EXPR_STATE, "exact PDA expression repair state")
    require(current.pop("parallel_pda_1040_release_authorization", None) == AUTH_STATE and current == baseline, "exact independent release state; original state unchanged")

def verify_original_source():
    require(git("rev-list", "--parents", "-n", "1", MERGE).split() == [MERGE, LIVE_BASE, SOURCE], "exact original merge parents")
    require(git("rev-parse", MERGE+"^{tree}") == git("rev-parse", SOURCE+"^{tree}"), "merge identical to reviewed source")
    with tempfile.TemporaryDirectory() as tmp:
        checkout = str(Path(tmp) / "source")
        subprocess.run(["git", "worktree", "add", "--detach", checkout, MERGE], check=True)
        try:
            subprocess.run(["python3", "-c", "import sys; sys.path.insert(0, 'tools'); from pda_manager_source_review import verify_1040_scope; verify_1040_scope('"+SOURCE+"')"], cwd=checkout, check=True)
        finally:
            subprocess.run(["git", "worktree", "remove", "--force", checkout], check=True)

def verify_repair_scope(head):
    require(git("merge-base", AUTH_MERGE, head) == AUTH_MERGE, "pinned authorization ancestor")
    require(set(git("diff", "--name-only", AUTH_MERGE, head).splitlines()) == REPAIR_FILES, "exact PDA routing repair delta")

def verify_expression_scope(head):
    require(git("merge-base", EXPR_BASE, head) == EXPR_BASE, "pinned routing repair ancestor")
    require(set(git("diff", "--name-only", EXPR_BASE, head).splitlines()) == REPAIR_FILES, "exact workflow expression repair delta")
    verify_workflow_expression_bounds()

def verify_workflow_expression_bounds():
    # Actions turns a run block with interpolation into an expression. Keep
    # the long existing D171 shell block literal; never put inputs in it.
    lines = Path(".github/workflows/deploy-beta.yml").read_text(encoding="utf-8").splitlines()
    require(sum("PDAM_1040_ROUTE: ${{ inputs.pda_1040_confirmation != '' }}" in line for line in lines) == 1, "one boolean route environment mapping")
    require(not any('"${{ inputs.pda_1040_confirmation' in line for line in lines), "no inline PDA route expressions")
    for i, line in enumerate(lines):
        if line.strip() != "run: |":
            continue
        indent = len(line) - len(line.lstrip())
        body = []
        for child in lines[i+1:]:
            if child.strip() and len(child) - len(child.lstrip()) <= indent:
                break
            body.append(child)
        script = "\n".join(body)
        require("${{" not in script or len(script) < 18000, "interpolated run block exceeds safe expression budget")

def preflight(review=False):
    env = os.environ
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_EVENT_NAME") == "pull_request", "PR-only test context")
    pr = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    expression = pr["head"]["ref"] == EXPR_BRANCH
    repair = pr["head"]["ref"] == REPAIR_BRANCH
    base = EXPR_BASE if expression else (AUTH_MERGE if repair else MERGE)
    require(pr["number"] > (1042 if expression else (1041 if repair else 1040)) and pr["head"]["ref"] in (AUTH_BRANCH, REPAIR_BRANCH, EXPR_BRANCH) and pr["base"]["ref"] == "main" and pr["base"]["sha"] == base, "exact authorization PR")
    if expression:
        require(pr["title"] == EXPR_MARKER, "exact expression repair PR/title")
    if repair:
        require(pr["number"] == 1042 and pr["title"] == REPAIR_MARKER, "exact routing repair PR/title")
    require(all(pr[k]["repo"]["full_name"] == REPO for k in ("head", "base")), "exact repository")
    head = pr["head"]["sha"]
    require(git("rev-list", "--parents", "-n", "1", head).split()==[head, base], "one exact authorization commit")
    if repair or expression:
        verify_repair_scope(head)
    if expression:
        verify_expression_scope(head)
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
                    print("PDAM_1040_HISTORICAL_REVIEW", name, status)
            finally:
                git("worktree", "remove", "--force", str(baseline))
        Path("pda-manager-source-review.json").write_text(json.dumps(evidence, indent=2)+"\n")
        require(all(v["result"] != "REVIEW_REQUIRED" for v in evidence["historical"].values()), "new or unclassified historical regression")
    print("PDAM_1040_AUTHORIZATION_SOURCE_PASS__NO_DEPLOY_PERMISSION")

# The failed scope preflights on the original source are not waivers.
# Require independent exact-tree authorization CI to pass all of them.
RERUN = {
    "Repo Authority Guard": ["authority"],
    "Project State Guard": ["continuity"],
    "PDA Manager Relay CI": ["relay"],
    "D173 E086 Worker Hibernation Regression / D172": ["hibernation-worker-and-d172"],
    "D173 E109 DO optimization code only": ["code-only-contracts", "android-debug-contracts"],
    "D173 E127 Log Archive Source and D172 Guard": ["code-only"],
    "D173 E175 Unified Network, Logs and Agent Overview": ["source-and-d172", "firestore-rules-emulator", "agent-native", "android-native"],
    "D173 E541 Agent Lite scoped authentication": ["scoped-auth", "rtdb-security", "firestore-transaction-integration", "historical-failure-evidence"],
    "D173 E126 Reporter Badge Sequence Fence and D172 Guard": ["badge-contract"],
    "D173-E055 Usage SQL Equivalence and D172 Isolation": ["usage-sql-and-d172"],
    "D173 D172 Business Isolation Guard": ["d173-boundary"],
}
HISTORICAL = {**existing.LEGACY, "D173 E541 Agent Lite Windows candidate": "Build v196 native and run preserved v195 plus Lite transport smoke"}
HISTORICAL = {n: s for n, s in HISTORICAL.items() if any(f["name"]==n for f in ORIGINAL_FAILURES)}

def runs_at(source):
    data = existing.api("actions/runs?head_sha="+source+"&event=pull_request&per_page=100")
    runs = data["workflow_runs"]
    require(data["total_count"] == len(runs) and 0 < len(runs) < 100 and all(r["head_sha"] == source and r["event"] == "pull_request" and r["status"] == "completed" for r in runs), "complete exact source CI")
    return runs

def require_pass(runs, name, jobs):
    matches = [r for r in runs if r["name"]==name]
    require(len(matches)==1 and matches[0]["conclusion"]=="success", "required workflow "+name)
    results = existing.checked_jobs(matches[0])
    passing = {j["name"] for j in results if j["conclusion"]=="success"}
    require(bool(passing) and set(jobs)<=passing and all(j["conclusion"] in ("success","skipped","neutral") for j in results), "required jobs "+name)

def failure_steps(run):
    return [(j["name"],s["name"]) for j in existing.checked_jobs(run) for s in j.get("steps",[]) if s.get("conclusion")=="failure"]

def verify_original_ci():
    runs = runs_at(SOURCE)
    failures = {r["id"]:r for r in runs if r["conclusion"]=="failure"}
    require(set(failures)=={f["id"] for f in ORIGINAL_FAILURES}, "exact original failure IDs")
    for f in ORIGINAL_FAILURES:
        run=failures[f["id"]]
        require(run["name"]==f["name"] and failure_steps(run)==[(f["job"],f["step"])], "exact original failure signature "+f["name"])
        require(f["name"] in HISTORICAL or f["name"] in RERUN, "unclassified original failure")
    require(all(r["conclusion"] in ("success","failure","skipped","neutral") for r in runs), "original CI incomplete")
    for name, jobs in existing.REQUIRED.items():
        if name not in RERUN or name in ("Repo Authority Guard","Project State Guard","PDA Manager Relay CI"):
            require_pass(runs,name,jobs)
    native=next(r for r in runs if r["name"]=="D173 E541 Agent Lite Windows candidate")
    jobs=existing.checked_jobs(native)
    require(any(j["name"]=="native-lite" and j["conclusion"]=="success" for j in jobs), "independent Lite native pass")
    failed=[j for j in jobs if j["conclusion"]=="failure"]
    require(len(failed)==1 and failed[0]["name"]=="native-agent196", "exact legacy Agent failure")
    require(git("show",LIVE_BASE+":relay-agent/VERSION").strip()=="197" and git("diff","--name-only",LIVE_BASE,SOURCE,"--","relay-agent/",".github/workflows/d173-e541-agent-lite-native.yml")=="", "unchanged legacy native source")
    logs=subprocess.check_output(["gh","run","view",str(native["id"]),"--job",str(failed[0]["id"]),"--log-failed","--repo",REPO],text=True)
    require("Agent file version mismatch" in logs and "Build succeeded." in logs, "confirmed legacy version assertion")

def verify_authorization_ci(head):
    matches = [p for p in existing.api("commits/"+head+"/pulls") if p.get("head",{}).get("ref")==AUTH_BRANCH and p.get("base",{}).get("ref")=="main"]
    require(len(matches)==1, "exact authorization PR association")
    pr=existing.api("pulls/"+str(matches[0]["number"]))
    require(pr["number"]>1040 and pr.get("merged") is True and pr.get("draft") is False and pr.get("merge_commit_sha")==head, "exact merged authorization PR")
    require(all(pr[k]["repo"]["full_name"]==REPO for k in ("head","base")) and pr["head"]["ref"]==AUTH_BRANCH and pr["base"]["ref"]=="main", "authorization PR identity")
    source=pr["head"]["sha"]
    require(git("rev-list","--parents","-n","1",source).split()==[source,MERGE], "single authorization source commit")
    require(existing.api("git/commits/"+source)["tree"]["sha"]==git("rev-parse",head+"^{tree}"), "authorization tree identical to CI source")
    require(git("show","-s","--format=%s",head) in (MARKER,MARKER+" (#"+str(pr["number"])+")"), "exact authorization marker")
    require(git("rev-list","--parents","-n","1",head).split() in ([head,MERGE],[head,MERGE,source]), "exact authorization history")
    verify_ci_source(source)

def verify_ci_source(source):
    runs=runs_at(source)
    for name,jobs in RERUN.items():
        require_pass(runs,name,jobs)
    for run in runs:
        if run["conclusion"] in ("success","skipped","neutral"):
            continue
        name=run["name"]
        require(run["conclusion"]=="failure" and name in HISTORICAL and name not in RERUN, "new authorization CI failure "+name)
        original=next(f for f in ORIGINAL_FAILURES if f["name"]==name)
        require(failure_steps(run)==[(original["job"],HISTORICAL[name])], "historical authorization failure step drift "+name)
    print("PDAM_1040_EXACT_AUTHORIZATION_CI_PASS",source)

def verify_repair_ci(head):
    original = existing.api("pulls/1041")
    require(original.get("merged") is True and original.get("draft") is False and original.get("merge_commit_sha") == AUTH_MERGE, "pinned authorization PR 1041")
    require(original["head"]["sha"] == AUTH_SOURCE and original["head"]["ref"] == AUTH_BRANCH and original["base"]["ref"] == "main" and all(original[k]["repo"]["full_name"] == REPO for k in ("head","base")), "pinned authorization PR identity")
    require(git("rev-list", "--parents", "-n", "1", AUTH_MERGE).split() == [AUTH_MERGE, MERGE, AUTH_SOURCE], "pinned authorization merge parents")
    require(git("rev-parse", AUTH_MERGE+"^{tree}") == git("rev-parse", AUTH_SOURCE+"^{tree}"), "pinned authorization tree")
    require(git("show", "-s", "--format=%s", AUTH_MERGE) == "Merge pull request #1041 from tamnv2/"+AUTH_BRANCH and git("show", "-s", "--format=%b", AUTH_MERGE).strip() == MARKER, "pinned authorization merge marker")
    verify_ci_source(AUTH_SOURCE)
    matches = [p for p in existing.api("commits/"+head+"/pulls") if p.get("head",{}).get("ref")==REPAIR_BRANCH and p.get("base",{}).get("ref")=="main"]
    require(len(matches)==1, "exact repair PR association")
    pr=existing.api("pulls/"+str(matches[0]["number"]))
    require(pr["number"]==1042 and pr.get("merged") is True and pr.get("draft") is False and pr.get("merge_commit_sha")==head and pr["title"]==REPAIR_MARKER, "exact merged repair PR")
    require(all(pr[k]["repo"]["full_name"]==REPO for k in ("head","base")) and pr["head"]["ref"]==REPAIR_BRANCH and pr["base"]["ref"]=="main", "repair PR identity")
    source=pr["head"]["sha"]
    require(git("rev-list","--parents","-n","1",source).split()==[source,AUTH_MERGE], "single repair source commit")
    require(existing.api("git/commits/"+source)["tree"]["sha"]==git("rev-parse",head+"^{tree}"), "repair tree identical to CI source")
    require(git("show","-s","--format=%s",head) in (REPAIR_MARKER,REPAIR_MARKER+" (#"+str(pr["number"])+")","Merge pull request #"+str(pr["number"])+" from tamnv2/"+REPAIR_BRANCH), "exact repair marker")
    require(git("rev-list","--parents","-n","1",head).split() in ([head,AUTH_MERGE],[head,AUTH_MERGE,source]), "exact repair history")
    verify_repair_scope(head)
    verify_ci_source(source)

def verify_expression_ci(head):
    # Preserve both historical exact CI grants and the actual merged routing source.
    verify_repair_ci(EXPR_BASE)
    require(git("rev-list", "--parents", "-n", "1", EXPR_BASE).split() == [EXPR_BASE, AUTH_MERGE, EXPR_PREVIOUS_SOURCE], "pinned routing merge parents")
    require(git("rev-parse", EXPR_BASE+"^{tree}") == git("rev-parse", EXPR_PREVIOUS_SOURCE+"^{tree}"), "pinned routing merge tree")
    matches = [p for p in existing.api("commits/"+head+"/pulls") if p.get("head",{}).get("ref")==EXPR_BRANCH and p.get("base",{}).get("ref")=="main"]
    require(len(matches)==1, "exact expression repair PR association")
    pr=existing.api("pulls/"+str(matches[0]["number"]))
    require(pr["number"]>1042 and pr.get("merged") is True and pr.get("draft") is False and pr.get("merge_commit_sha")==head and pr["title"]==EXPR_MARKER, "exact merged expression repair PR")
    require(all(pr[k]["repo"]["full_name"]==REPO for k in ("head","base")) and pr["head"]["ref"]==EXPR_BRANCH and pr["base"]["ref"]=="main", "expression repair PR identity")
    source=pr["head"]["sha"]
    require(git("rev-list","--parents","-n","1",source).split()==[source,EXPR_BASE], "single expression repair source commit")
    require(existing.api("git/commits/"+source)["tree"]["sha"]==git("rev-parse",head+"^{tree}"), "expression repair tree identical to CI source")
    require(git("show","-s","--format=%s",head) in (EXPR_MARKER,EXPR_MARKER+" (#"+str(pr["number"])+")","Merge pull request #"+str(pr["number"])+" from tamnv2/"+EXPR_BRANCH), "exact expression repair marker")
    require(git("rev-list","--parents","-n","1",head).split() in ([head,EXPR_BASE],[head,EXPR_BASE,source]), "exact expression repair history")
    verify_repair_scope(head)
    verify_expression_scope(head)
    verify_ci_source(source)

def release():
    env=os.environ
    require(env.get("GITHUB_REPOSITORY")==REPO and env.get("GITHUB_REF")=="refs/heads/main", "protected repository/ref")
    require(env.get("GITHUB_EVENT_NAME")=="workflow_dispatch", "manual Owner dispatch only")
    require(env.get("GITHUB_ACTOR")==env.get("GITHUB_TRIGGERING_ACTOR")=="tamnv2", "exact Owner actor")
    require(env.get("PDAM_1040_CONFIRMATION")==CONFIRMATION, "exact independent Owner confirmation")
    require(not any(env.get("PDAM_"+n+"_"+k) for n in ("044","1030","1031","1032","1036","1037") for k in ("SOURCE","CONFIRMATION")), "no mixed historical grant")
    head=git("rev-parse","HEAD")
    require(head==env.get("GITHUB_SHA"), "exact release checkout")
    main=existing.api("branches/main")
    require(main.get("protected") is True and main["commit"]["sha"]==head, "current protected main")
    pr=existing.api("pulls/1040")
    require(pr.get("merged") is True and pr.get("draft") is False and pr.get("merge_commit_sha")==MERGE, "exact merged PDA PR")
    require(pr["head"]["sha"]==SOURCE and pr["head"]["ref"]=="feat/pda-1013-condition-journal" and pr["base"]["ref"]=="main" and all(pr[k]["repo"]["full_name"]==REPO for k in ("head","base")), "exact reviewed PDA source")
    verify_authorization_scope(head)
    verify_original_source()
    verify_original_ci()
    if git("merge-base", EXPR_BASE, head) == EXPR_BASE:
        verify_expression_ci(head)
    elif git("merge-base", AUTH_MERGE, head) == AUTH_MERGE:
        verify_repair_ci(head)
    else:
        verify_authorization_ci(head)
    run=existing.api("actions/runs/49791629172")
    require(run.get("head_sha")==LIVE_BASE and run.get("event")=="workflow_dispatch" and run.get("status")=="completed" and run.get("conclusion")=="success", "previous protected production run")
    previous=[j for j in existing.checked_jobs(run) if j.get("id")==153400464254 and j.get("name")=="deploy-beta" and j.get("conclusion")=="success"]
    require(len(previous)==1, "previous exact deployment job")
    passing={s["name"] for s in previous[0]["steps"] if s.get("conclusion")=="success"}
    require({"D167 Owner release authorization for worker","PDA Manager live production source fence before mutation","Deploy Beta Worker, Web assets and Durable Object","Verify Beta health, Root secret and SQLite schema","E541 read back existing D166 secret name without mutation","PDA Manager production public route and unauthenticated boundary readback"}<=passing, "previous exact production receipts")
    print("PDAM_1040_EXACT_MANUAL_WORKER_ONLY_GATE_PASS",MERGE,head)

if __name__=="__main__":
    if sys.argv[1:]==["--preflight"]:
        preflight()
    elif sys.argv[1:]==["--review"]:
        preflight(review=True)
    elif not sys.argv[1:]:
        release()
    else:
        raise SystemExit("unsupported mode")
