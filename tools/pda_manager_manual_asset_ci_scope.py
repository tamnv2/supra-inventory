#!/usr/bin/env python3
"""Read-only CI scope for Owner-authorized PDA manual asset compatibility.
Only exact upstream PR metadata and allowlisted changes; no deploy permission.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

REPO = "tamnv2/supra-inventory"
FLOOR = "620f454456f3c1e2bbfe6dde2783c7a50d1ab4dd"
RUNTIME = "fix/pda-manual-asset-manager-compat"
CONTROL = "chore/pda-manual-asset-ci-scope"
RUNTIME_FILES = set(["service/src/index.ts","service/src/pda-manager-relay.ts","service/tests/pda-manager-relay.test.mjs","ops/project-state.json","ops/change-continuity/D173.json","docs/OWNER_DECISIONS.md","docs/PDA_MANAGER_MANUAL_ASSET_COMPAT.md"])
CONTROL_FILES = set([".github/workflows/d173-e127-source.yml",".github/workflows/d173-e175-source.yml",".github/workflows/d173-e055-usage.yml",".github/workflows/d173-e541-agent-lite-native.yml",".github/workflows/d173-e541-agent-lite.yml",".github/workflows/pda-manager-relay-ci.yml","tools/d173_e097_startup_regression.mjs","tools/pda_manager_manual_asset_ci_scope.py","ops/project-state.json","ops/change-continuity/D173.json","docs/OWNER_DECISIONS.md","docs/PDA_MANUAL_ASSET_CI_ROUTING.md"])

def require(ok, why):
    if not ok:
        raise SystemExit("PDAM_MANUAL_ASSET_CI_DENIED: " + why)

def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()

def validate(event, repository, pr, ref, files):
    require(event == "pull_request" and repository == REPO, "exact PR repository/event")
    require(pr["base"]["ref"] == "main", "main target")
    require(pr["head"]["repo"]["full_name"] == REPO and pr["base"]["repo"]["full_name"] == REPO, "same repo")
    require(ref == pr["head"]["ref"], "head ref mismatch")
    if ref == RUNTIME:
        require(pr["number"] == 1056, "exact runtime PR")
        require(files == RUNTIME_FILES, "runtime allowlist mismatch: " + repr(sorted(files ^ RUNTIME_FILES)))
    elif ref == CONTROL:
        require(files == CONTROL_FILES, "control-plane allowlist mismatch: " + repr(sorted(files ^ CONTROL_FILES)))
    else:
        require(False, "unapproved candidate")

def preflight():
    event = os.environ.get("GITHUB_EVENT_NAME")
    repo = os.environ.get("GITHUB_REPOSITORY")
    ref = os.environ.get("GITHUB_HEAD_REF")
    require(event == "pull_request" and repo == REPO, "exact PR repository/event")
    p = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    base, source = p["base"]["sha"], p["head"]["sha"]
    require(all(re.fullmatch(r"[0-9a-f]{40}", x) for x in (base, source)), "exact SHAs")
    require(git("merge-base", FLOOR, base) == FLOOR, "baseline ancestry")
    require(git("merge-base", base, source) == base, "candidate must incorporate exact base")
    checked_out = git("rev-parse", "HEAD")
    parents = git("show", "-s", "--format=%P", checked_out).split()
    require(checked_out == source or parents == [base, source], "checkout is neither exact head nor PR merge")
    files = set(git("diff", "--name-only", base, source).splitlines())
    validate(event, repo, p, ref, files)
    # Candidate cannot alter native Agent source; retain real current baseline
    # version validation rather than the stale Agent196 campaign version.
    project = git("show", base + ":relay-agent/SupraInventoryRelayAgent.csproj")
    require("<FileVersion>0.197.0.0</FileVersion>" in project, "unexpected Agent baseline")
    receipt = {"scope":"PDA_MANUAL_ASSET_RUNTIME" if ref == RUNTIME else "CONTROL_PLANE_ONLY",
               "branch":ref,"pr":p["number"],"base":base,"head":source,"release_authorization":False}
    Path("pda-manager-source-review.json").write_text(json.dumps(receipt, indent=2)+"\n")
    print("PDAM_MANUAL_ASSET_CI_SCOPE_PASS__NO_RELEASE_PERMISSION", source)

def self_test():
    def fake(ref, number):
        return {"number":number,"head":{"ref":ref,"repo":{"full_name":REPO}},"base":{"ref":"main","repo":{"full_name":REPO}}}
    p = fake(RUNTIME,1056)
    validate("pull_request",REPO,p,RUNTIME,RUNTIME_FILES)
    validate("pull_request",REPO,fake(CONTROL,9999),CONTROL,CONTROL_FILES)
    for args in [
        ("push",REPO,p,RUNTIME,RUNTIME_FILES),
        ("pull_request","other/repo",p,RUNTIME,RUNTIME_FILES),
        ("pull_request",REPO,fake(RUNTIME,1055),RUNTIME,RUNTIME_FILES),
        ("pull_request",REPO,p,RUNTIME,RUNTIME_FILES|{"service/src/obpp1291-core.ts"}),
        ("pull_request",REPO,p,RUNTIME,RUNTIME_FILES|{".github/workflows/deploy-beta.yml"}),
        ("pull_request",REPO,fake(CONTROL,9999),CONTROL,CONTROL_FILES|{"service/src/index.ts"}),
        ("pull_request",REPO,p,"wrong",RUNTIME_FILES),
    ]:
        try:
            validate(*args)
        except SystemExit:
            continue
        raise AssertionError("unexpected scope grant")
    print("PDAM_MANUAL_ASSET_CI_SCOPE_SELF_TEST_PASS")

if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        self_test()
    elif sys.argv[1:] == ["--preflight"]:
        preflight()
    else:
        require(False,"explicit source-only mode required")
