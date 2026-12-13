#!/usr/bin/env python3
"""PDA 044 protected-main manual Owner gate. No automatic rollout or inherited grant."""
import argparse
import os
import re
import json
from pathlib import Path
import pda_manager_release_gate as existing
from pda_manager_source_review import BASE_043, BRANCH_044, git, verify_044_scope, realtime_preflight

PR=1028
MARKER="D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 "
REPO="tamnv2/supra-inventory"
def require(ok,reason):
    if not ok: raise SystemExit("PDAM_044_PRODUCTION_DENIED: "+reason)
def actor_gate(env, source):
    require(env.get("GITHUB_REPOSITORY")==REPO and env.get("GITHUB_REF")=="refs/heads/main","exact repository/protected main")
    require(env.get("GITHUB_EVENT_NAME")=="workflow_dispatch","manual workflow dispatch only")
    require(env.get("GITHUB_ACTOR")=="tamnv2" and env.get("GITHUB_TRIGGERING_ACTOR")=="tamnv2","exact Owner actor")
    require(re.fullmatch("[0-9a-f]{40}",source or "") is not None,"full source commit")
    require(env.get("PDAM_044_SOURCE")==source,"exact approved source SHA")
    require(env.get("PDAM_044_CONFIRMATION")=="DUYET PDA 044 WORKER ONLY "+source,"exact Owner confirmation")
def release():
    source=os.environ.get("PDAM_044_SOURCE","")
    actor_gate(os.environ,source)
    head=git("rev-parse","HEAD")
    require(head==os.environ.get("GITHUB_SHA"),"exact checkout")
    require(git("show","-s","--format=%s",head)==MARKER+source,"exact merge marker")
    p=existing.api("pulls/"+str(PR))
    require(p.get("number")==PR and p["head"]["ref"]==BRANCH_044 and p["base"]["ref"]=="main","exact consolidated PR")
    require(all(p[k]["repo"]["full_name"]==REPO for k in ("head","base")),"PR repositories")
    require(p["head"]["sha"]==source and p.get("merged") is True and p.get("draft") is False and p.get("merge_commit_sha")==head,"exact protected merge")
    require(git("rev-list","--parents","-n","1",head).split()==[head,BASE_043,source],"exact base and merge parents")
    require(existing.api("branches/main")["commit"]["sha"]==head,"main changed since workflow dispatch")
    verify_044_scope(source)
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
    print("PDAM_044_MANUAL_GATE_NEGATIVE_TESTS_PASS")
if __name__=="__main__":
    parser=argparse.ArgumentParser()
    mode=parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight",action="store_true")
    mode.add_argument("--release",action="store_true")
    mode.add_argument("--self-test",action="store_true")
    args=parser.parse_args()
    if args.self_test:self_test()
    elif args.preflight:realtime_preflight()
    else:release()
