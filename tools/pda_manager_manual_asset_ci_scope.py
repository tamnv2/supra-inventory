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

DAMAGED_RUNTIME = "fix/pda-damaged-lifecycle"
DAMAGED_CONTROL = "chore/pda-damaged-lifecycle-ci-scope"
DAMAGED_FLOOR = "8506f0624b9b9f9ac1e1bcf6f22b93b45270fc0f"
DAMAGED_RUNTIME_FILES = (RUNTIME_FILES - {"service/src/index.ts", "docs/PDA_MANAGER_MANUAL_ASSET_COMPAT.md"}) | {"docs/PDA_DAMAGED_LIFECYCLE_COMPAT.md"}
DAMAGED_CONTROL_FILES = (CONTROL_FILES - {"docs/PDA_MANUAL_ASSET_CI_ROUTING.md"}) | {"docs/PDA_DAMAGED_LIFECYCLE_CI_ROUTING.md"}

PACK8_RUNTIME = "feat/pack8-g2-pda-backend"
PACK8_FLOOR = "f71b99293ad4748eb59d4c751548041c00779dd1"
PACK8_FILES = {
    "service/src/core.ts",
    "service/src/launcher-diagnostics.ts",
    "service/src/pda-manager-relay.ts",
    "service/src/runtime-logs-core.ts",
    "service/src/sla-automation.ts",
    "service/tests/launcher-diagnostics-regression.test.mjs",
    "service/tests/pda-v21-backend.test.mjs",
    "service/tests/pack8-g2-backend.test.mjs",
    "docs/PACK8_G2_CONTRACT.md",
    "docs/PACK8_G5_HANDOFF.md",
    "ops/project-state.json",
    "tools/pda_manager_manual_asset_ci_scope.py",
    "tools/pda_manager_generic_release_gate.py",
    "tools/d173_e097_startup_regression.mjs",
    "tests/d173-e032-ui-code-only.test.mjs",
    "tests/d173-e034-release-gate.test.mjs",
    "tests/d173-e036-unified-presentation.test.mjs",
    ".github/workflows/pda-manager-relay-ci.yml",
    ".github/workflows/d173-e055-usage.yml",
    ".github/workflows/d173-e127-source.yml",
    ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    ".github/workflows/d173-e541-agent-lite-native.yml",
}

STATE_REV_HOTFIX_RUNTIME = "fix/pda-notice-unique-state-rev"
STATE_REV_HOTFIX_PR = 1084
STATE_REV_HOTFIX_FLOOR = "53eaa5d612cfc22e5162c756095b093058adf87a"
STATE_REV_HOTFIX_FILES = {
    "service/src/pda-manager-relay.ts",
    "service/tests/pda-manager-relay.test.mjs",
    "ops/project-state.json",
    "tools/pda_manager_manual_asset_ci_scope.py",
    "tools/pda_manager_generic_release_gate.py",
    "tools/d173_e097_startup_regression.mjs",
    ".github/workflows/pda-manager-relay-ci.yml",
    ".github/workflows/d173-e055-usage.yml",
    ".github/workflows/d173-e127-source.yml",
    ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    ".github/workflows/d173-e541-agent-lite-native.yml",
}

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
    elif ref == DAMAGED_RUNTIME:
        require(pr["number"] == 1058, "exact damaged lifecycle runtime PR")
        require(files == DAMAGED_RUNTIME_FILES, "damaged runtime allowlist mismatch: " + repr(sorted(files ^ DAMAGED_RUNTIME_FILES)))
    elif ref == DAMAGED_CONTROL:
        require(files == DAMAGED_CONTROL_FILES, "damaged control-plane allowlist mismatch: " + repr(sorted(files ^ DAMAGED_CONTROL_FILES)))
    elif ref == PACK8_RUNTIME:
        require(pr["number"] == 1077, "exact PACK8 runtime PR")
        require(files == PACK8_FILES, "PACK8 allowlist mismatch: " + repr(sorted(files ^ PACK8_FILES)))
    elif ref == STATE_REV_HOTFIX_RUNTIME:
        require(pr["number"] == STATE_REV_HOTFIX_PR, "exact state_rev hotfix PR")
        require(files == STATE_REV_HOTFIX_FILES, "state_rev hotfix allowlist mismatch: " + repr(sorted(files ^ STATE_REV_HOTFIX_FILES)))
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
    floor = STATE_REV_HOTFIX_FLOOR if ref == STATE_REV_HOTFIX_RUNTIME else (PACK8_FLOOR if ref == PACK8_RUNTIME else (DAMAGED_FLOOR if ref in (DAMAGED_RUNTIME,DAMAGED_CONTROL) else FLOOR))
    require(git("merge-base", floor, base) == floor, "baseline ancestry")
    require(git("merge-base", base, source) == base, "candidate must incorporate exact base")
    checked_out = git("rev-parse", "HEAD")
    parents = git("show", "-s", "--format=%P", checked_out).split()
    require(checked_out == source or parents == [base, source], "checkout is neither exact head nor PR merge")
    files = set(git("diff", "--name-only", base, source).splitlines())
    validate(event, repo, p, ref, files)
    # Candidate cannot alter native Agent source; retain real current baseline
    # version validation rather than the stale Agent196 campaign version.
    project = git("show", base + ":relay-agent/SupraInventoryRelayAgent.csproj")
    expected_version = "<FileVersion>0.200.0.0</FileVersion>" if ref == STATE_REV_HOTFIX_RUNTIME else "<FileVersion>0.197.0.0</FileVersion>"
    require(expected_version in project, "unexpected Agent baseline")
    receipt = {"scope":"PDA_NOTICE_STATE_REV_HOTFIX" if ref == STATE_REV_HOTFIX_RUNTIME else "PACK8_PDA_BACKEND_RUNTIME" if ref == PACK8_RUNTIME else "PDA_MANUAL_ASSET_RUNTIME" if ref == RUNTIME else "PDA_DAMAGED_LIFECYCLE_RUNTIME" if ref == DAMAGED_RUNTIME else "CONTROL_PLANE_ONLY",
               "branch":ref,"pr":p["number"],"base":base,"head":source,"release_authorization":False}
    Path("pda-manager-source-review.json").write_text(json.dumps(receipt, indent=2)+"\n")
    print("PDAM_MANUAL_ASSET_CI_SCOPE_PASS__NO_RELEASE_PERMISSION", source)

def self_test():
    def fake(ref, number):
        return {"number":number,"head":{"ref":ref,"repo":{"full_name":REPO}},"base":{"ref":"main","repo":{"full_name":REPO}}}
    p = fake(RUNTIME,1056)
    validate("pull_request",REPO,p,RUNTIME,RUNTIME_FILES)
    validate("pull_request",REPO,fake(CONTROL,9999),CONTROL,CONTROL_FILES)
    validate("pull_request",REPO,fake(DAMAGED_RUNTIME,1058),DAMAGED_RUNTIME,DAMAGED_RUNTIME_FILES)
    validate("pull_request",REPO,fake(DAMAGED_CONTROL,9999),DAMAGED_CONTROL,DAMAGED_CONTROL_FILES)
    validate("pull_request",REPO,fake(PACK8_RUNTIME,1077),PACK8_RUNTIME,PACK8_FILES)
    validate("pull_request",REPO,fake(STATE_REV_HOTFIX_RUNTIME,STATE_REV_HOTFIX_PR),STATE_REV_HOTFIX_RUNTIME,STATE_REV_HOTFIX_FILES)
    for args in [
        ("pull_request",REPO,fake(STATE_REV_HOTFIX_RUNTIME,1083),STATE_REV_HOTFIX_RUNTIME,STATE_REV_HOTFIX_FILES),
        ("pull_request",REPO,fake(STATE_REV_HOTFIX_RUNTIME,STATE_REV_HOTFIX_PR),STATE_REV_HOTFIX_RUNTIME,STATE_REV_HOTFIX_FILES|{"service/src/obpp1291-core.ts"}),
        ("pull_request",REPO,fake(STATE_REV_HOTFIX_RUNTIME,STATE_REV_HOTFIX_PR),STATE_REV_HOTFIX_RUNTIME,STATE_REV_HOTFIX_FILES|{".github/workflows/deploy-beta.yml"}),
        ("pull_request",REPO,fake(PACK8_RUNTIME,1076),PACK8_RUNTIME,PACK8_FILES),
        ("pull_request",REPO,fake(PACK8_RUNTIME,1077),PACK8_RUNTIME,PACK8_FILES|{"service/src/obpp1291-core.ts"}),
        ("pull_request",REPO,fake(PACK8_RUNTIME,1077),PACK8_RUNTIME,PACK8_FILES|{".github/workflows/deploy-beta.yml"}),
        ("pull_request",REPO,fake(PACK8_RUNTIME,1077),PACK8_RUNTIME,PACK8_FILES|{"tools/d167_release_gate.py"}),
        ("pull_request",REPO,fake(PACK8_RUNTIME,1077),PACK8_RUNTIME,PACK8_FILES|{"web/src/web-version.ts"}),
        ("pull_request",REPO,fake(PACK8_RUNTIME,1077),PACK8_RUNTIME,PACK8_FILES|{"relay-agent/Program.cs"}),
        ("pull_request",REPO,fake(PACK8_RUNTIME,1077),PACK8_RUNTIME,PACK8_FILES-{"tools/pda_manager_generic_release_gate.py"}),
        ("push",REPO,fake(PACK8_RUNTIME,1077),PACK8_RUNTIME,PACK8_FILES),
        ("pull_request",REPO,fake(DAMAGED_RUNTIME,1055),DAMAGED_RUNTIME,DAMAGED_RUNTIME_FILES),
        ("pull_request",REPO,fake(DAMAGED_RUNTIME,1058),DAMAGED_RUNTIME,DAMAGED_RUNTIME_FILES|{"service/src/index.ts"}),
        ("pull_request",REPO,fake(DAMAGED_CONTROL,9999),DAMAGED_CONTROL,DAMAGED_CONTROL_FILES|{"service/src/pda-manager-relay.ts"}),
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
