#!/usr/bin/env python3
"""Independent, exact successor grant. Historical PR1020 grant stays unchanged."""
import argparse, json, os, re
from pathlib import Path
from pda_manager_source_review import BASE_042, git, verify_042_scope
from pda_manager_release_gate import api, require, validate_ci, REPO

EXPECTED = json.loads("{\"schema_version\":1,\"change_id\":\"D173\",\"scope\":\"PDA_MANAGER_042_DISCOVERY_EXISTING_WORKER_ONLY\",\"source_pr\":1024,\"source_branch\":\"feat/pda-relay-simple-enrollment-042\",\"base_main_sha\":\"d0d23cd6dd42f2316f8c1ace653741816d4730b8\",\"previous_verified_worker_sha\":\"b5678e66065f07bbd00c2446f3f0843cfc1bfacb\",\"previous_readback_run\":49053255011,\"owner_production_release_approved\":true,\"owner_instruction_date\":\"2026-12-13\",\"release_marker\":\"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 042 \",\"approved_components\":[\"worker\"],\"worker\":\"supra-inventory-beta\",\"hostname\":\"inventory.supra.cc.cd\",\"provider_resource_creation\":false,\"d172_business_mutation\":false,\"stable_mutation\":false,\"firebase_rules_mutation\":false,\"gateway_mutation\":false,\"field_pass\":false,\"owner_pass\":false}")
PR=1024
BRANCH="feat/pda-relay-simple-enrollment-042"
MARKER="D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 042 "
def authorize():
    actual=json.loads(Path("ops/pda-manager-042-release-authorization.json").read_text())
    require(actual==EXPECTED,"042 independent Owner grant")
    require(set(git("diff","--name-only",actual["previous_verified_worker_sha"],BASE_042).splitlines()) <= {
        "ops/project-state.json","ops/change-continuity/D173.json","docs/PDA_MANAGER_RELAY_040_CHECKPOINT.md",
        ".github/workflows/pda-manager-production-readback.yml"
    },"042 previously deployed base scope")
def exact_pr(p):
    require(p.get("number")==PR and p["head"]["ref"]==BRANCH and p["base"]["ref"]=="main","042 exact PR/branch")
    require(all(p[k]["repo"]["full_name"]==REPO for k in ("head","base")),"042 repository")
    sha=p["head"]["sha"]
    require(re.fullmatch("[0-9a-f]{40}",sha),"042 source SHA")
    return sha
def preflight():
    require(os.environ.get("GITHUB_REPOSITORY")==REPO and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","042 PR only")
    p=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    source=exact_pr(p)
    require(p["base"]["sha"]==BASE_042,"042 exact base")
    authorize()
    verify_042_scope(source)
    print("PDAM_042_INDEPENDENT_SOURCE_SCOPE_PASS__NO_DEPLOY_PERMISSION",source)
def release():
    require(os.environ.get("GITHUB_REPOSITORY")==REPO and os.environ.get("GITHUB_REF")=="refs/heads/main" and os.environ.get("GITHUB_EVENT_NAME")=="push","042 protected main push only")
    head=git("rev-parse","HEAD")
    require(head==os.environ.get("GITHUB_SHA") and git("show","-s","--format=%s",head).startswith(MARKER),"042 exact checkout/marker")
    authorize()
    p=api("pulls/"+str(PR))
    source=exact_pr(p)
    require(p.get("merged") is True and p.get("draft") is False and p.get("merge_commit_sha")==head,"042 exact protected merge")
    require(git("rev-list","--parents","-n","1",head).split()==[head,BASE_042,source],"042 merge parents")
    verify_042_scope(source)
    validate_ci(source)
    print("PDAM_042_PRODUCTION_SOURCE_GATE_PASS",source,head)
if __name__=="__main__":
    parser=argparse.ArgumentParser()
    mode=parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight",action="store_true")
    mode.add_argument("--release",action="store_true")
    args=parser.parse_args()
    preflight() if args.preflight else release()
