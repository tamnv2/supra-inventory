#!/usr/bin/env python3
"""PDA 044 protected-main manual Owner gate. No automatic rollout or inherited grant."""
import argparse
import os
import re
import json
import subprocess
import tempfile
from pathlib import Path
import pda_manager_release_gate as existing
from pda_manager_source_review import BASE_043, BRANCH_044, git, verify_044_scope, realtime_preflight

PR=1028
MARKER="D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 "
REPO="tamnv2/supra-inventory"
ORIGINAL_SOURCE="c6598acab33498fff63210bda418d94d9e3c91be"
ORIGINAL_MERGE="55e72180e753a6f7143861659999d811db2e36e7"
REPAIR_PR=1029
REPAIR_BRANCH="fix/pda-044-deploy-yaml-gate"
DEPLOY=".github/workflows/deploy-beta.yml"
REPAIR_FILES={DEPLOY,"tools/pda_manager_044_release_gate.py",".github/workflows/pda-044-release-repair-ci.yml"}
def require(ok,reason):
    if not ok: raise SystemExit("PDAM_044_PRODUCTION_DENIED: "+reason)
def actor_gate(env, source, repair=None):
    require(env.get("GITHUB_REPOSITORY")==REPO and env.get("GITHUB_REF")=="refs/heads/main","exact repository/protected main")
    require(env.get("GITHUB_EVENT_NAME")=="workflow_dispatch","manual workflow dispatch only")
    require(env.get("GITHUB_ACTOR")=="tamnv2" and env.get("GITHUB_TRIGGERING_ACTOR")=="tamnv2","exact Owner actor")
    require(re.fullmatch("[0-9a-f]{40}",source or "") is not None,"full source commit")
    require(env.get("PDAM_044_SOURCE")==source,"exact approved source SHA")
    require(repair is None or re.fullmatch("[0-9a-f]{40}",repair) is not None,"full repair commit")
    confirmation="DUYET PDA 044 WORKER ONLY "+source+(" REPAIR "+repair if repair else "")
    require(env.get("PDAM_044_CONFIRMATION")==confirmation,"exact Owner confirmation")
def expected_workflow(original):
    lines=original.splitlines(keepends=True)
    candidates=[i for i,line in enumerate(lines) if line.startswith("    if: ${{") and MARKER in line]
    require(len(candidates)==1,"one exact malformed YAML condition")
    i=candidates[0]
    lines[i]="    if: >-\n      "+lines[i][len("    if: "):]
    workflow="".join(lines)
    before="description: 'DUYET PDA 044 WORKER ONLY <exact source SHA>'"
    after="description: 'DUYET PDA 044 WORKER ONLY <source SHA> REPAIR <repair SHA> for the YAML repair'"
    require(workflow.count(before)==1,"exact input description")
    return workflow.replace(before,after,1)

def verify_repair_tree(repair):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",repair+"^{tree}"),"exact repair checkout tree")
    require(git("merge-base",ORIGINAL_MERGE,repair)==ORIGINAL_MERGE,"exact repair base")
    changed=set(git("diff","--name-only",ORIGINAL_MERGE,repair).splitlines())
    require(changed==REPAIR_FILES,"repair scope: YAML, gate and dedicated CI only")
    original=subprocess.check_output(["git","show",ORIGINAL_MERGE+":"+DEPLOY]).decode()
    require(Path(DEPLOY).read_text()==expected_workflow(original),"deploy expression changed beyond YAML repair and confirmation description")
    require(git("rev-list","--parents","-n","1",ORIGINAL_MERGE).split()==[ORIGINAL_MERGE,BASE_043,ORIGINAL_SOURCE],"original exact merge parents")
    # Re-run the unmodified original source-isolation check on its own tree.
    with tempfile.TemporaryDirectory() as directory:
        worktree=Path(directory)/"original"
        git("worktree","add","--detach",str(worktree),ORIGINAL_MERGE)
        try:
            subprocess.run(["python3","-c","import sys; sys.path.insert(0,'tools'); from pda_manager_source_review import verify_044_scope; verify_044_scope(sys.argv[1])",ORIGINAL_SOURCE],cwd=worktree,check=True)
        finally:
            git("worktree","remove","--force",str(worktree))
    print("PDAM_044_EXACT_YAML_REPAIR_SCOPE_PASS",repair)

def verify_repair_pr(p,repair):
    require(p.get("number")==REPAIR_PR and p["head"]["ref"]==REPAIR_BRANCH and p["base"]["ref"]=="main","exact repair PR and branch")
    require(all(p[k]["repo"]["full_name"]==REPO for k in ("head","base")),"repair PR repositories")
    require(p["head"]["sha"]==repair and p["base"]["sha"]==ORIGINAL_MERGE,"exact repair PR source/base")

def repair_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")==REPO and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","repair PR preflight only")
    p=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    repair=p["head"]["sha"]
    verify_repair_pr(p,repair)
    verify_repair_tree(repair)
    print("PDAM_044_REPAIR_PREFLIGHT_PASS__NO_DEPLOY_PERMISSION")

def validate_repair_ci(repair):
    data=existing.api("actions/runs?head_sha="+repair+"&event=pull_request&per_page=100")
    runs=data.get("workflow_runs",[])
    require(data.get("total_count")==len(runs) and 0<len(runs)<100,"complete repair PR runs")
    matches=[r for r in runs if r.get("name")=="PDA 044 release YAML repair CI"]
    require(len(matches)==1,"one dedicated repair CI")
    run=matches[0]
    require(run.get("head_sha")==repair and run.get("event")=="pull_request" and run.get("status")=="completed" and run.get("conclusion")=="success","exact repair CI success")
    jobs=existing.checked_jobs(run)
    require(len(jobs)==1 and jobs[0].get("name")=="yaml-and-provenance" and jobs[0].get("conclusion")=="success","exact repair job success")
    print("PDAM_044_EXACT_REPAIR_CI_PASS",repair)

def release():
    source=os.environ.get("PDAM_044_SOURCE","")
    head=git("rev-parse","HEAD")
    parents=git("rev-list","--parents","-n","1",head).split()
    repair=parents[2] if len(parents)==3 and parents[1]==ORIGINAL_MERGE else None
    actor_gate(os.environ,source,repair)
    require(source==ORIGINAL_SOURCE,"exact original approved source")
    require(head==os.environ.get("GITHUB_SHA"),"exact checkout")
    require(git("show","-s","--format=%s",head)==MARKER+source,"exact merge marker")
    p=existing.api("pulls/"+str(PR))
    require(p.get("number")==PR and p["head"]["ref"]==BRANCH_044 and p["base"]["ref"]=="main","exact consolidated PR")
    require(all(p[k]["repo"]["full_name"]==REPO for k in ("head","base")),"PR repositories")
    require(p["head"]["sha"]==source and p.get("merged") is True and p.get("draft") is False and p.get("merge_commit_sha")==ORIGINAL_MERGE,"exact original protected merge")
    require(existing.api("branches/main")["commit"]["sha"]==head,"main changed since workflow dispatch")
    if head==ORIGINAL_MERGE:
        require(parents==[head,BASE_043,source],"exact base and merge parents")
        verify_044_scope(source)
    else:
        require(repair is not None and parents==[head,ORIGINAL_MERGE,repair],"exact repair merge parents")
        rp=existing.api("pulls/"+str(REPAIR_PR))
        verify_repair_pr(rp,repair)
        require(rp.get("merged") is True and rp.get("draft") is False and rp.get("merge_commit_sha")==head,"exact protected repair merge")
        verify_repair_tree(repair)
        validate_repair_ci(repair)
    existing.REQUIRED={**existing.REQUIRED,"PDA timed lock candidate CI":["isolated-candidate"],"D173 D172 Business Isolation Guard":[]}
    existing.validate_ci(source)
    print("PDAM_044_EXACT_MANUAL_WORKER_ONLY_GATE_PASS",source,head)
def self_test():
    src="a"*40
    env={"GITHUB_REPOSITORY":REPO,"GITHUB_REF":"refs/heads/main","GITHUB_EVENT_NAME":"workflow_dispatch","GITHUB_ACTOR":"tamnv2","GITHUB_TRIGGERING_ACTOR":"tamnv2","PDAM_044_SOURCE":src,"PDAM_044_CONFIRMATION":"DUYET PDA 044 WORKER ONLY "+src}
    actor_gate(env,src)
    for key,bad in (("GITHUB_EVENT_NAME","push"),("GITHUB_ACTOR","other"),("GITHUB_TRIGGERING_ACTOR","other"),("GITHUB_REF","refs/heads/other"),("PDAM_044_SOURCE","b"*40),("PDAM_044_CONFIRMATION","DUYET")):
        try: actor_gate({**env,key:bad},src)
        except SystemExit: continue
        raise AssertionError("unexpected acceptance "+key)
    repair="c"*40
    actor_gate({**env,"PDAM_044_CONFIRMATION":env["PDAM_044_CONFIRMATION"]+" REPAIR "+repair},src,repair)
    for confirmation in (env["PDAM_044_CONFIRMATION"],env["PDAM_044_CONFIRMATION"]+" REPAIR "+"d"*40):
        try: actor_gate({**env,"PDAM_044_CONFIRMATION":confirmation},src,repair)
        except SystemExit: continue
        raise AssertionError("unexpected repair acceptance")
    print("PDAM_044_MANUAL_GATE_NEGATIVE_TESTS_PASS")
if __name__=="__main__":
    parser=argparse.ArgumentParser()
    mode=parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight",action="store_true")
    mode.add_argument("--release",action="store_true")
    mode.add_argument("--self-test",action="store_true")
    mode.add_argument("--repair-preflight",action="store_true")
    args=parser.parse_args()
    if args.self_test:self_test()
    elif args.preflight:realtime_preflight()
    elif args.repair_preflight:repair_preflight()
    else:release()
