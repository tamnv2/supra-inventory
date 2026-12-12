#!/usr/bin/env python3
"""E542 Core-only release checks. No authority for Agent196, RTDB or legacy D171 deployment."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
from d173_e541_lite_release_gate import (
    REPO, REQUIRED, RUNTIME, require, git, api, ancestor, same_tree,
    valid_sha, validate_run, check_run,
)
BASE = "f6a140d0721da32dacb706f88d04a9a03bbfccb8"
ORIGINAL = "834a5328234369ea0d60e2e6735c0c4e07dc52a7"
BRANCH = "feat/d173-e541-lite-field-ui"
MARKER = "D173-E542_LITE_CORE_RUNTIME_RELEASE:"
LEGACY = {
    "D173-E060 VPS Usage Agent Isolation & Regression",
    "UI Design Guard",
    "D167 predeploy product verify (no deployment)",
    "D173 E190 Agent native Web Confirm CODE ONLY",
    "D173 E086 Worker Hibernation Regression / D172",
}
EXTRA = {
    "D173 E127 Log Archive Source and D172 Guard": {"code-only"},
    "D173 E126 Reporter Badge Sequence Fence and D172 Guard": {"badge-contract"},
    "D173 E109 DO optimization code only": {"code-only-contracts", "android-debug-contracts"},
    "D173 E278 Agent194 Confirm HA Owner Alert": {"source", "native"},
    "D170 Official Client Host Compatibility": set(),
    "D173 E019 official-only source and D172 regression": set(),
    "Deploy Beta Firestore Relay": {"beta-firestore-relay"},
    "Deploy Beta RTDB Rules": {"beta-rtdb-rules"},
}
IMMUTABLE = ("relay-agent/", "relay-agent-webview2-host/", "web/", "android/",
             "obpp1291/", "functions/", "pda-management/", "ops/apps-script/",
             "service/wrangler.beta.toml", "service/wrangler.stable.toml",
             "firebase/database.rules.json", "firebase/firestore.indexes.json",
             "firebase.json", "ops/project-scope.json", "ops/resource-registry.json",
             ".github/workflows/d173-e541-agent196-ota.yml")

def followup(lite):
    f = lite.get("field_followup", {})
    require(f.get("checkpoint") == "D173-E542" and f.get("pr") == 1018
            and f.get("working_branch") == BRANCH and f.get("base_sha") == BASE
            and f.get("owner_code_approved") is True and f.get("owner_release_approved") is True
            and f.get("owner_core_release_scope_split", {}).get("remote_deferred") is True
            and f.get("release_pass") is False and f.get("owner_pass") is False,
            "E542 Core-only Owner scope")
    return f

def merged_source(merge):
    pr = api("pulls/1018")
    source = pr.get("head", {}).get("sha")
    require(pr.get("merged") is True and pr.get("merge_commit_sha") == merge
            and pr.get("head", {}).get("ref") == BRANCH
            and pr.get("head", {}).get("repo", {}).get("full_name") == REPO
            and pr.get("base", {}).get("ref") == "main"
            and pr.get("base", {}).get("repo", {}).get("full_name") == REPO
            and valid_sha(source) and valid_sha(merge), "E542 protected PR")
    require(git("rev-list", "--parents", "-n", "1", merge).split() == [merge, BASE, source]
            and git("show", "-s", "--format=%s", merge).startswith(MARKER)
            and same_tree(source, merge), "E542 exact merge and tree")
    require(subprocess.run(["git", "diff", "--quiet", BASE, merge, "--", *IMMUTABLE]).returncode == 0,
            "E542 immutable operational Agent/Host/D172/provider/Gateway/RTDB")
    require(Path("relay-agent/VERSION").read_text(encoding="utf-8").strip() == "196", "E542 Agent196")
    return source

def runs(source):
    data = api("actions/runs?head_sha=" + source + "&event=pull_request&per_page=100")
    items = data.get("workflow_runs", [])
    require(data.get("total_count") == len(items) and 0 < len(items) < 100, "E542 CI pagination")
    require(all(x.get("status") == "completed" for x in items), "E542 CI incomplete")
    expected = {name: jobs for name, jobs in REQUIRED.values()}
    expected.update(EXTRA)
    for name, required_jobs in expected.items():
        matches = [x for x in items if x.get("name") == name]
        require(len(matches) == 1, "E542 mandatory workflow " + name)
        run = matches[0]
        data = api("actions/runs/" + str(run["id"]) + "/jobs?per_page=100")
        jobs = data.get("jobs", [])
        require(data.get("total_count") == len(jobs), "E542 job pagination")
        validate_run(run, jobs, name, required_jobs, source, {"pull_request"})
    failed = [x for x in items if x.get("conclusion") not in ("success", "skipped", "neutral")]
    require(all(x.get("conclusion") == "failure" for x in failed)
            and len({x["name"] for x in failed}) == len(failed), "E542 unknown CI failure")
    return {x["name"]: x["id"] for x in failed}

def verify_review(source, f):
    failures = runs(source)
    if not failures:
        return
    require(set(failures) <= LEGACY, "E542 unexpected nonpassing workflow")
    review = f.get("runtime_failure_review", {})
    reviewed = review.get("source_sha")
    require(valid_sha(reviewed) and ancestor(reviewed, source) and same_tree(reviewed, source)
            and review.get("verified") is True and review.get("required_checks_excluded") is False,
            "E542 missing exact failure review")
    old = runs(reviewed)
    require(old == review.get("nonblocking_run_ids") and set(old) == set(failures),
            "E542 failure review mismatch")
    rid = check_run(review, "evidence_run_id", REQUIRED["scoped_run_id"], reviewed, {"pull_request"})
    arts = api("actions/runs/" + str(rid) + "/artifacts?per_page=100")
    matches = [x for x in arts.get("artifacts", []) if x.get("name") == "e541-historical-failure-evidence"]
    require(len(matches) == 1 and not matches[0].get("expired")
            and matches[0].get("id") == review.get("evidence_artifact_id")
            and matches[0].get("digest") == review.get("evidence_artifact_digest"),
            "E542 historical evidence artifact")
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["gh", "run", "download", str(rid), "--repo", REPO,
                        "--name", "e541-historical-failure-evidence", "--dir", tmp], check=True)
        evidence = json.loads((Path(tmp) / "e541-baseline-review.json").read_text(encoding="utf-8"))
    require(evidence.get("source_sha") == reviewed and evidence.get("base_sha") == BASE
            and evidence.get("usage_source_unchanged") is True
            and all(evidence.get("results", {}).get(n, {}).get("same_failure_signature") is True
                    for n in failures), "E542 current baseline evidence mismatch")

def internet_only_scope(f):
    scope = f.get("network_release_scope", {})
    return (scope.get("owner_approved") is True
            and scope.get("mode") == "APPROVED_DIRECT_INTERNET_ONLY"
            and scope.get("office_support") == "EXCLUDED_NOT_VERIFIED"
            and scope.get("office_fallback_forbidden") is True)

# Explicit one-version Owner scheduling decision; never represents a field PASS.
# Automated CI, security, immutable scope, runtime readback and exact package gates
# remain mandatory. A malformed or contradictory decision cannot authorize release.
FIELD_DEFERRED = "POST_RELEASE_FIELD_ONLY"
FIELD_DECISION = {
    "checkpoint": "D173-E542",
    "pr": 1018,
    "version": "1.0.0",
    "owner_approved": True,
    "mode": FIELD_DEFERRED,
    "field_pass": False,
    "internet_transport_verified": False,
    "mixed_fleet_verified": False,
    "usage_verified": False,
    "automated_ci_retained": True,
    "security_gates_retained": True,
    "runtime_readback_required": True,
    "candidate_publication_forbidden": True,
}

def field_deferred(f):
    if "field_acceptance_deferral" not in f:
        return False
    decision = f["field_acceptance_deferral"]
    require(isinstance(decision, dict)
            and all(type(decision.get(k)) is type(v) and decision[k] == v
                    for k, v in FIELD_DECISION.items())
            and f.get("checkpoint") == "D173-E542" and f.get("pr") == 1018
            and f.get("official_version") == "1.0.0"
            and f.get("field_pass") is False and f.get("owner_pass") is False
            and f.get("network_release_scope", {}).get("internet_transport_verified") is False,
            "E542 invalid Owner field deferral")
    return True

def runtime_ready(f, source):
    receipt = f.get("runtime_authorization", {})
    require(f.get("picker_only_roster", {}).get("owner_approved") is True
            and receipt.get("owner_release_approved") is True and receipt.get("source_reviewed") is True
            and internet_only_scope(f)
            and receipt.get("office_excluded") is True
            and receipt.get("office_fallback_used") is False
            and receipt.get("native_visual_verified") is True
            and receipt.get("remote_excluded") is True, "E542 Core source readiness receipt missing")
    if field_deferred(f):
        require(receipt.get("field_acceptance") == FIELD_DEFERRED
                and receipt.get("picker_roster_source_verified") is True
                and receipt.get("direct_policy_ci_verified") is True
                and receipt.get("internet_transport_ready") is False
                and receipt.get("field_pass") is False
                and receipt.get("picker_roster_ready") is not True,
                "E542 deferred field readiness is not field PASS")
    else:
        require(receipt.get("picker_roster_ready") is True
                and receipt.get("internet_transport_ready") is True,
                "E542 actual field readiness missing")
    reviewed = receipt.get("source_sha")
    require(valid_sha(reviewed) and ancestor(reviewed, source) and same_tree(reviewed, source),
            "E542 readiness source drift")

def authorize_runtime(component):
    require(component in {"worker", "firestore"}, "E542 only Worker/Firestore")
    require(os.environ.get("GITHUB_REPOSITORY") == REPO
            and os.environ.get("GITHUB_REF") == "refs/heads/main"
            and os.environ.get("GITHUB_EVENT_NAME") == "push", "E542 protected main push only")
    head = git("rev-parse", "HEAD")
    require(head == os.environ.get("GITHUB_SHA"), "E542 checkout SHA")
    lite = json.loads(Path("ops/project-state.json").read_text(encoding="utf-8"))["d173_agent_lite"]
    f = followup(lite)
    source = merged_source(head)
    runtime_ready(f, source)
    verify_review(source, f)
    print("E542_CORE_RUNTIME_GATE_PASS", component, source, head)

def authorize_distribution(lite, receipt, source, runtime, head):
    f = followup(lite)
    require(receipt.get("source_pr") == 1018 and merged_source(runtime) == source
            and ancestor(runtime, head) and same_tree(runtime, head),
            "E542 exact new runtime and publication tree")
    runtime_ready(f, source)
    verify_review(source, f)
    for key, spec in REQUIRED.items():
        check_run(receipt, key, spec, source, {"pull_request"})
    deferred = field_deferred(f)
    if deferred:
        require(receipt.get("field_acceptance") == FIELD_DEFERRED
                and receipt.get("field_pass") is False
                and receipt.get("mixed_fleet_run_id") is None,
                "E542 no fabricated mixed-fleet receipt")
    for key, spec in RUNTIME.items():
        if key == "mixed_fleet_run_id" and deferred:
            # Owner explicitly moved only the physical acceptance/usage to
            # post-release. No invented CI run or reduction of other checks.
            continue
        expected = ORIGINAL if key == "rtdb_deploy_run_id" else BASE if key == "stable_compat_run_id" else runtime
        check_run(receipt, key, spec, expected, {"push", "workflow_dispatch"})
    require(receipt.get("stable_compat_run_id") == 48850589165
            and receipt.get("rtdb_deploy_run_id") == 48848737313
            and receipt.get("stable_compat_sha256") == "c41be441c41155d9c85e5154d541e1bfdd15bd173635d3dec30ff1e916627b53",
            "E542 immutable Agent196 and RTDB receipts")

def self_test():
    scope = {"owner_approved": True, "mode": "APPROVED_DIRECT_INTERNET_ONLY",
             "office_support": "EXCLUDED_NOT_VERIFIED", "office_fallback_forbidden": True}
    assert internet_only_scope({"network_release_scope": scope})
    for key in scope:
        assert not internet_only_scope({"network_release_scope": {k: v for k, v in scope.items() if k != key}})
    ready = {"owner_release_approved": True, "source_reviewed": True,
             "picker_roster_ready": True, "internet_transport_ready": True,
             "office_excluded": True, "office_fallback_used": False,
             "native_visual_verified": True, "remote_excluded": True, "source_sha": "invalid"}
    base = {"picker_only_roster": {"owner_approved": True}, "network_release_scope": scope}
    for f in ({}, {"runtime_authorization": {"owner_release_approved": True}},
              {**base, "runtime_authorization": ready},
              {**base, "runtime_authorization": {**ready, "office_fallback_used": True}},
              {**base, "runtime_authorization": {k: v for k, v in ready.items() if k != "internet_transport_ready"}},
              {"picker_only_roster": {"owner_approved": True}, "runtime_authorization": ready}):
        try:
            runtime_ready(f, "a" * 40)
        except SystemExit:
            pass
        else:
            raise AssertionError("incomplete readiness accepted")
    deferred_base = {**base, "checkpoint": "D173-E542", "pr": 1018,
                     "official_version": "1.0.0", "field_pass": False, "owner_pass": False,
                     "network_release_scope": {**scope, "internet_transport_verified": False}}
    assert not field_deferred(deferred_base)
    assert field_deferred({**deferred_base, "field_acceptance_deferral": dict(FIELD_DECISION)})
    for key in FIELD_DECISION:
        try:
            field_deferred({**deferred_base, "field_acceptance_deferral":
                            {k: v for k, v in FIELD_DECISION.items() if k != key}})
        except SystemExit:
            pass
        else:
            raise AssertionError("incomplete field deferral accepted: " + key)
    for changed in ({"pr": 1016}, {"official_version": "1.0.1"},
                    {"field_pass": True}, {"owner_pass": True},
                    {"network_release_scope": {**scope, "internet_transport_verified": True}}):
        try:
            field_deferred({**deferred_base, "field_acceptance_deferral": dict(FIELD_DECISION), **changed})
        except SystemExit:
            pass
        else:
            raise AssertionError("field deferral scope drift accepted")
    for component in ("agent", "rtdb"):
        try:
            authorize_runtime(component)
        except SystemExit:
            pass
        else:
            raise AssertionError("outside Core scope accepted")
    print("E542_GATE_NEGATIVE_FIXTURES_PASS")
