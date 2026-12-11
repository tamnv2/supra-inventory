#!/usr/bin/env python3
"""E541 release-only recovery: exact existing provider and protected source; no business writes."""
import argparse
import copy
import json
import os
from pathlib import Path
import subprocess

REPO = "tamnv2/supra-inventory"
ORIGINAL_MERGE = "834a5328234369ea0d60e2e6735c0c4e07dc52a7"
ORIGINAL_SOURCE = "137649d0b3010f44d306d54ce692f4e3f399f74b"
BRANCH = "fix/d173-e541-release-recovery"
MARKER = "D173-E541_AGENT196_RUNTIME_RELEASE:"
PROJECT = "supra-inventory-beta"
DATABASE = f"projects/{PROJECT}/databases/(default)"
INDEX_PREFIX = DATABASE + "/collectionGroups/relay_poc_jobs/indexes/"
ALLOWED = set(["tools/d173_e541_runtime_release_gate.py","tools/d173_e541_lite_release_gate.py","tools/d173_e541_source_guard.py",".github/workflows/deploy-beta-firestore.yml",".github/workflows/d173-e541-agent196-ota.yml","ops/project-state.json","ops/change-continuity/D173.json","ops/authority-manifest.json","ops/current-context.json","docs/D173_E541_AGENT_LITE_SCOPE_2026-12-11.md","tools/d173_e541_recovery.py",".github/workflows/d173-e541-release-recovery.yml"])
def require(ok, reason):
    if not ok:
        raise SystemExit("E541_RECOVERY_DENIED: " + reason)
def git(*args):
    return subprocess.check_output(["git", *args], encoding="utf-8").strip()
def scope(head):
    changed = set(git("diff", "--name-only", ORIGINAL_MERGE, head).splitlines())
    require(bool(changed) and changed <= ALLOWED, "recovery-only paths")
    require(git("merge-base", ORIGINAL_MERGE, head) == ORIGINAL_MERGE, "original merge ancestry")
    state = json.loads(Path("ops/project-state.json").read_text(encoding="utf-8"))
    lite = state["d173_agent_lite"]
    r = lite.get("runtime_recovery", {})
    require(lite.get("owner_code_approved") is True
            and lite.get("owner_scoped_rollout_approved") is True
            and lite.get("stable_compatibility", {}).get("owner_v196_release_approved") is True
            and r.get("original_merge") == ORIGINAL_MERGE
            and r.get("original_source") == ORIGINAL_SOURCE
            and r.get("worker_run") == 48848737730
            and r.get("rtdb_run") == 48848737313
            and lite.get("release_pass") is False, "existing E541 authorization/receipt")
def pr_scope():
    require(os.environ.get("GITHUB_EVENT_NAME") == "pull_request", "PR only")
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    p = event["pull_request"]
    require(p["head"]["ref"] == BRANCH and p["head"]["repo"]["full_name"] == REPO
            and p["base"]["repo"]["full_name"] == REPO and p["base"]["ref"] == "main"
            and p["base"]["sha"] == ORIGINAL_MERGE, "exact recovery PR/base")
    head = p["head"]["sha"]
    require(git("rev-parse", "HEAD^{tree}") == git("rev-parse", head + "^{tree}"), "exact checkout tree")
    scope(head)
    print("E541_RECOVERY_SOURCE_SCOPE_PASS_NO_PROVIDER_PERMISSION")
def validate_metadata(database, indexes):
    require(database.get("name") == DATABASE and database.get("locationId") == "asia-southeast1",
            "registered default database identity/location")
    require(isinstance(indexes, list), "index response list")
    expected = [{"fieldPath": "status", "order": "ASCENDING"},
                {"fieldPath": "created_at", "order": "ASCENDING"}]
    for item in indexes:
        if not isinstance(item, dict): continue
        name = item.get("name", "")
        # Firestore Admin API returns the collection group in the canonical
        # resource name. Some gcloud versions also emit collectionGroup.
        if name:
            if not isinstance(name, str) or not name.startswith(INDEX_PREFIX): continue
            if not name[len(INDEX_PREFIX):] or "/" in name[len(INDEX_PREFIX):]: continue
            if item.get("collectionGroup", "relay_poc_jobs") != "relay_poc_jobs": continue
        elif item.get("collectionGroup") != "relay_poc_jobs":
            continue
        if item.get("state") != "READY" or item.get("queryScope") != "COLLECTION": continue
        fields = item.get("fields")
        if not isinstance(fields, list): continue
        fields = list(fields)
        if fields and fields[-1] == {"fieldPath": "__name__", "order": "ASCENDING"}:
            fields.pop()
        if fields == expected:
            print("E541_EXISTING_DEFAULT_DB_AND_READY_QUEUE_INDEX_PASS")
            return
    require(False, "existing exact status/created_at queue index not READY")
def verify_recovery_merge(head, api, validate_run):
    require(head != ORIGINAL_MERGE, "recovery merge required")
    scope(head)
    parents = git("rev-list", "--parents", "-n", "1", head).split()
    require(len(parents) == 3 and parents[:2] == [head, ORIGINAL_MERGE]
            and git("show", "-s", "--format=%s", head).startswith(MARKER), "protected recovery merge")
    source = parents[2]
    require(git("rev-parse", head + "^{tree}") == git("rev-parse", source + "^{tree}"), "recovery exact tree")
    prs = api("pulls?state=closed&head=tamnv2%3Afix%2Fd173-e541-release-recovery&base=main&per_page=10")
    found = [p for p in prs if p.get("merge_commit_sha") == head]
    require(len(found) == 1, "unique recovery PR")
    pr = api("pulls/" + str(found[0]["number"]))
    require(pr.get("merged") is True and pr.get("head", {}).get("sha") == source
            and pr.get("head", {}).get("ref") == BRANCH
            and pr.get("head", {}).get("repo", {}).get("full_name") == REPO
            and pr.get("base", {}).get("ref") == "main", "recovery PR provenance")
    data = api("actions/runs?head_sha=" + source + "&event=pull_request&per_page=100")
    runs = data.get("workflow_runs", [])
    require(data.get("total_count") == len(runs) and 0 < len(runs) < 100, "recovery CI pagination")
    expected = {
        "Repo Authority Guard": {"authority"},
        "Project State Guard": {"continuity"},
        "D173 E541 release recovery validation": {"recovery-linux", "recovery-windows"},
        "Deploy Beta Firestore Relay": {"beta-firestore-relay"},
        "D173 E541 Agent Lite scoped authentication": {
            "scoped-auth", "rtdb-security", "firestore-transaction-integration", "historical-failure-evidence"},
    }
    for name, required in expected.items():
        matches = [r for r in runs if r.get("name") == name]
        require(len(matches) == 1, "missing recovery check " + name)
        run = matches[0]
        jobs = api("actions/runs/" + str(run["id"]) + "/jobs?per_page=100")
        require(jobs.get("total_count") == len(jobs.get("jobs", [])), "recovery job pagination")
        validate_run(run, jobs["jobs"], name, required, source, {"pull_request"})
    for rid, name, job in [(48848737730, "Deploy Beta Worker", "deploy-beta"),
                           (48848737313, "Deploy Beta RTDB Rules", "beta-rtdb-rules")]:
        run = api("actions/runs/" + str(rid))
        jobs = api("actions/runs/" + str(rid) + "/jobs?per_page=100")
        require(jobs.get("total_count") == len(jobs.get("jobs", [])), "prior provider job pagination")
        validate_run(run, jobs["jobs"], name, {job}, ORIGINAL_MERGE, {"push"})
    print("E541_RECOVERY_PROVENANCE_PASS", source, head)
def self_test():
    db = {"name": DATABASE, "locationId": "asia-southeast1"}
    idx = {"name": INDEX_PREFIX + "fixture", "state": "READY", "queryScope": "COLLECTION",
           "fields": [{"fieldPath": "status", "order": "ASCENDING"},
                      {"fieldPath": "created_at", "order": "ASCENDING"},
                      {"fieldPath": "__name__", "order": "ASCENDING"}]}
    validate_metadata(db, [idx])
    legacy = copy.deepcopy(idx); legacy.pop("name"); legacy["collectionGroup"] = "relay_poc_jobs"
    validate_metadata(db, [legacy])
    wrong = [
        ({**db, "locationId": "us-central1"}, [idx]),
        ({**db, "name": DATABASE.replace(PROJECT, "unregistered")}, [idx]),
        (db, [{**idx, "name": idx["name"].replace(PROJECT, "unregistered")}]),
        (db, [{**idx, "state": "CREATING"}]),
        (db, [{**idx, "queryScope": "COLLECTION_GROUP"}]),
        (db, [{**idx, "fields": list(reversed(idx["fields"]))}]),
        (db, [{**idx, "fields": idx["fields"][:1]}]),
        (db, [{**idx, "fields": idx["fields"][:2] + [{"fieldPath": "other", "order": "ASCENDING"}]}]),
    ]
    for d, i in wrong:
        try: validate_metadata(d, i)
        except SystemExit: pass
        else: raise AssertionError("invalid metadata accepted")
    print("E541_RECOVERY_METADATA_NEGATIVE_FIXTURES_PASS")
if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--metadata", nargs=2, metavar=("DATABASE_JSON", "INDEXES_JSON"))
    p.add_argument("--pr", action="store_true")
    p.add_argument("--self-test", action="store_true")
    a = p.parse_args()
    if a.self_test: self_test()
    elif a.pr: pr_scope()
    elif a.metadata:
        validate_metadata(*(json.loads(Path(f).read_text(encoding="utf-8")) for f in a.metadata))
    else: p.error("choose validation mode")
