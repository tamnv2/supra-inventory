#!/usr/bin/env python3
"""PR1036 exact manual Owner gate. Source preflight does not authorize deployment."""
import argparse
import os
import re
import json
import subprocess
from pathlib import Path

import pda_manager_release_gate as existing
from pda_manager_source_review import (
    BASE_1036, BRANCH_1036, git,
    verify_1036_scope, session_link_preflight,
)

REPO = "tamnv2/supra-inventory"
PR = 1036
MARKER = "D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1036 "
LIVE_BASE = "e7a91c7d4f00fedbfcadb3e020a0b3936e681263"
PREVIOUS_RUN = 49510370195
PREVIOUS_JOB = 152423251680
REQUIRED = {
    **existing.REQUIRED,
    "PDA timed lock candidate CI": ["isolated-candidate"],
    "D173 D172 Business Isolation Guard": ["d173-boundary"],
    "PDA Session Link QA build": ["auth-foundation"],
}

def require(ok, reason):
    if not ok:
        raise SystemExit("PDAM_1036_PRODUCTION_DENIED: " + reason)

def actor_gate(env, source):
    require(env.get("GITHUB_REPOSITORY") == REPO, "exact repository")
    require(env.get("GITHUB_REF") == "refs/heads/main", "protected main")
    require(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "manual dispatch only")
    require(env.get("GITHUB_ACTOR") == "tamnv2" and env.get("GITHUB_TRIGGERING_ACTOR") == "tamnv2", "exact Owner actor")
    require(re.fullmatch(r"[0-9a-f]{40}", source or "") is not None, "full source SHA")
    require(env.get("PDAM_1036_SOURCE") == source, "exact source")
    require(env.get("PDAM_1036_CONFIRMATION") == "DUYET PDA 1036 WORKER ONLY " + source, "exact Owner confirmation")
    require(not any(env.get(k) for k in ("PDAM_044_SOURCE","PDAM_044_CONFIRMATION","PDAM_1030_SOURCE","PDAM_1030_CONFIRMATION","PDAM_1031_SOURCE","PDAM_1031_CONFIRMATION","PDAM_1032_SOURCE","PDAM_1032_CONFIRMATION")), "no mixed historical grant")

def verify_pr(pr, source):
    require(pr.get("number") == PR, "exact PR")
    require(pr["head"]["ref"] == BRANCH_1036 and pr["base"]["ref"] == "main", "exact branch")
    require(all(pr[k]["repo"]["full_name"] == REPO for k in ("head", "base")), "exact repositories")
    require(pr["head"]["sha"] == source, "exact PR source")

def verify_previous_production():
    run = existing.api("actions/runs/" + str(PREVIOUS_RUN))
    require(run.get("head_sha") == LIVE_BASE and run.get("event") == "workflow_dispatch"
            and run.get("status") == "completed" and run.get("conclusion") == "success",
            "previous exact protected production run")
    jobs = existing.checked_jobs(run)
    matches = [j for j in jobs if j.get("id") == PREVIOUS_JOB and j.get("name") == "deploy-beta"
               and j.get("conclusion") == "success"]
    require(len(matches) == 1, "previous exact production job")
    passing = {s.get("name") for s in matches[0].get("steps", []) if s.get("conclusion") == "success"}
    require({
        "D167 Owner release authorization for worker",
        "PDA Manager live production source fence before mutation",
        "Deploy Beta Worker, Web assets and Durable Object",
        "Verify Beta health, Root secret and SQLite schema",
        "E541 read back existing D166 secret name without mutation",
        "PDA Manager production public route and unauthenticated boundary readback",
    } <= passing, "previous exact production evidence")
    # deploy-beta separately reads the LIVE health source immediately before mutation.
    # The latest successful Worker deploy predates Agent-only/main metadata commits.
    # Permit ONLY the independently inspected exact non-Worker diff, never an
    # unrelated unpublished service, Web, provider, Android or D172 change.
    allowed_since_live = set([".github/workflows/d173-e175-source.yml",".github/workflows/d173-e541-agent-lite-native.yml",".github/workflows/d173-e541-agent-lite.yml",".github/workflows/d173-e543-agent-search-recovery.yml",".github/workflows/d173-e543-agent197-ota.yml","docs/OWNER_DECISIONS.md","ops/authority-manifest.json","ops/change-continuity/D173.json","ops/current-context.json","ops/project-state.json","relay-agent/AgentConfig.cs","relay-agent/D160ConfirmPipeline.cs","relay-agent/D173E278ConfirmIncident.cs","relay-agent/SupraConfirmBrowser.cs","relay-agent/SupraInventoryRelayAgent.csproj","relay-agent/VERSION","tests/d173-e175-unified-network.test.mjs","tests/d173-e278-confirm-incident.test.mjs","tools/d173_e543_release_gate.py","tools/d173_e543_source_review.py"])
    require(set(git("diff", "--name-only", LIVE_BASE, BASE_1036).splitlines()) == allowed_since_live,
            "verified live-to-main delta changed")
    print("PDAM_1036_PREVIOUS_PRODUCTION_RECEIPT_PASS", LIVE_BASE)

def preflight():
    require(os.environ.get("GITHUB_REPOSITORY") == REPO and
            os.environ.get("GITHUB_EVENT_NAME") == "pull_request", "PR source preflight only")
    p = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    source = p["head"]["sha"]
    verify_pr(p, source)
    require(p["base"]["sha"] == BASE_1036, "exact PR base")
    session_link_preflight()
    print("PDAM_1036_SOURCE_PREFLIGHT_PASS__NO_DEPLOY_PERMISSION", source)

def release():
    source = os.environ.get("PDAM_1036_SOURCE", "")
    actor_gate(os.environ, source)
    head = git("rev-parse", "HEAD")
    require(head == os.environ.get("GITHUB_SHA"), "exact checkout")
    require(git("show", "-s", "--format=%s", head) == MARKER + source, "exact merge marker")
    p = existing.api("pulls/" + str(PR))
    verify_pr(p, source)
    require(p.get("merged") is True and p.get("draft") is False and p.get("merge_commit_sha") == head, "exact protected merge")
    require(git("rev-list", "--parents", "-n", "1", head).split() == [head, BASE_1036, source], "exact base and merge parents")
    main = existing.api("branches/main")
    require(main.get("protected") is True and main["commit"]["sha"] == head, "current protected main")
    verify_1036_scope(source)
    # Same official required jobs and retained failure-step policy as previous gates.
    # No new failure, skipped mandatory job or unclassified baseline is accepted.
    existing.REQUIRED = REQUIRED
    # This old Windows Agent workflow expects 196 by default on non-E543
    # branches, while this fixed main baseline already contains Agent197.
    # No Agent or native CI source changed in PR1036. Leave this failure visible,
    # accept only the exact known step; the independent Lite job must still pass.
    require(git("show", BASE_1036+":relay-agent/VERSION").strip() == "197", "legacy Agent baseline")
    native_path = ".github/workflows/d173-e541-agent-lite-native.yml"
    native = git("show", BASE_1036+":"+native_path)
    require("$expected = 196" in native and "Agent file version mismatch" in native and
            git("rev-parse", source+":"+native_path) == git("rev-parse", BASE_1036+":"+native_path) and
            git("diff", "--name-only", BASE_1036, source, "--", "relay-agent/") == "",
            "unrelated native Agent diagnostic source changed")
    existing.LEGACY = {**existing.LEGACY, "D173 E541 Agent Lite Windows candidate":
        "Build v196 native and run preserved v195 plus Lite transport smoke"}
    existing.validate_ci(source)
    runs = existing.api("actions/runs?head_sha="+source+"&event=pull_request&per_page=100")["workflow_runs"]
    native_runs = [r for r in runs if r["name"] == "D173 E541 Agent Lite Windows candidate"]
    require(len(native_runs) == 1, "exact native diagnostic run")
    native_jobs = existing.checked_jobs(native_runs[0])
    require(any(j["name"] == "native-lite" and j["conclusion"] == "success" for j in native_jobs),
            "independent Lite native job")
    failures = [j for j in native_jobs if j["conclusion"] == "failure"]
    if failures:
        require(len(failures) == 1 and failures[0]["name"] == "native-agent196", "unexpected Agent diagnostic failure")
        logs = subprocess.check_output(["gh", "run", "view", str(native_runs[0]["id"]),
            "--job", str(failures[0]["id"]), "--log-failed", "--repo", REPO], text=True)
        require("Agent file version mismatch" in logs and "Build succeeded." in logs,
                "legacy Agent failure must match confirmed version assertion")
    verify_previous_production()
    print("PDAM_1036_EXACT_MANUAL_WORKER_ONLY_GATE_PASS", source, head)

def self_test():
    src = "a" * 40
    env = {
        "GITHUB_REPOSITORY": REPO, "GITHUB_REF": "refs/heads/main",
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_ACTOR": "tamnv2", "GITHUB_TRIGGERING_ACTOR": "tamnv2",
        "PDAM_1036_SOURCE": src,
        "PDAM_1036_CONFIRMATION": "DUYET PDA 1036 WORKER ONLY " + src,
    }
    actor_gate(env, src)
    for key, value in (
        ("GITHUB_REPOSITORY", "other/repo"),
        ("GITHUB_EVENT_NAME", "pull_request"), ("GITHUB_EVENT_NAME", "push"),
        ("GITHUB_ACTOR", "other"), ("GITHUB_TRIGGERING_ACTOR", "other"),
        ("GITHUB_REF", "refs/heads/feature"),
        ("PDAM_1036_SOURCE", "b" * 40),
        ("PDAM_1036_CONFIRMATION", "DUYET PDA 044 WORKER ONLY " + src),
        ("PDAM_044_CONFIRMATION", "old"), ("PDAM_044_SOURCE", "b" * 40),
        ("PDAM_1030_CONFIRMATION", "old"), ("PDAM_1030_SOURCE", "b" * 40),
        ("PDAM_1031_CONFIRMATION", "old"), ("PDAM_1031_SOURCE", "b" * 40),
        ("PDAM_1032_CONFIRMATION", "old"), ("PDAM_1032_SOURCE", "b" * 40),
    ):
        try:
            actor_gate({**env, key: value}, src)
        except SystemExit:
            continue
        raise AssertionError("unexpected acceptance " + key)
    print("PDAM_1036_MANUAL_GATE_NEGATIVE_TESTS_PASS")

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight", action="store_true")
    mode.add_argument("--release", action="store_true")
    mode.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test()
    elif args.preflight:
        preflight()
    else:
        release()
