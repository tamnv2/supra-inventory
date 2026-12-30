#!/usr/bin/env python3
"""Dynamic Owner-gated PDA Manager Worker release (no per-PR hardcoded route).

The historical PDA route pinned PR #1020, one branch and one base commit, so
every new PDA upgrade needed a hand-written workflow edit. This gate authorizes
a generic PDA Worker release from Owner dispatch evidence only:

  * workflow_dispatch: PDAM_GENERIC_CONFIRMATION == "CONFIRM OWNER <exact 40-char merge SHA>"
  * push commit markers (D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: PDA_GENERIC)
    are always rejected, even on protected main.

and it still fails closed on the real invariants: exact repository, merge into
main, valid baseline ancestry, exact PR CI success, no D172/Stable/provider
mutation and no secrets. Read-only except for GitHub API GET calls.
"""
import json
import os
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from pda_manager_manual_asset_ci_scope import PACK8_FILES, PACK8_FLOOR, PACK8_RUNTIME, STATE_REV_HOTFIX_FILES, STATE_REV_HOTFIX_FLOOR, STATE_REV_HOTFIX_PR, STATE_REV_HOTFIX_RUNTIME  # noqa: E402

REPO = "tamnv2/supra-inventory"
MARKER = "D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE:"
GENERIC_KIND = "PDA_GENERIC"
OWNER_CONFIRM_RE = re.compile(r"^CONFIRM OWNER (?P<sha>[0-9a-f]{40})(?: .*)?$")

# Narrow Owner-authorized PACK8-only exception (PR #1077, exact enumerated allowlist).
# Shares the exact allowlist with pda_manager_manual_asset_ci_scope without granting it release authority.
PACK8_PR = 1077
PACK8_BRANCH = PACK8_RUNTIME
PACK8_EXACT_FILES = frozenset(PACK8_FILES)
STATE_REV_HOTFIX_EXACT_FILES = frozenset(STATE_REV_HOTFIX_FILES)

# A PDA upgrade may touch the relay sources, its tests and control-plane state
# only. Anything else needs its own reviewed change, so it is refused here.
ALLOWED_PREFIXES = (
    "service/src/pda-manager",
    "service/src/index.ts",
    "service/src/core.ts",
    "service/tests/pda-manager",
    "tools/pda_manager_",
    "ops/",
    "docs/",
    "pda-management/",
    "android/",
)
FORBIDDEN_PREFIXES = ("obpp1291/", "service/src/obpp1291-")
FORBIDDEN_NON_PDA_PREFIXES = ("relay-agent/", "web/", "stable/")


def fail(reason):
    print("PDAM_PRODUCTION_DENIED: " + reason, file=sys.stderr)
    raise SystemExit(1)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def api(path):
    token = os.environ.get("GH_TOKEN")
    if not token:
        fail("Actions read token unavailable")
    req = urllib.request.Request(
        "https://api.github.com/repos/" + REPO + "/" + path,
        headers={"Authorization": "Bearer " + token,
                 "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28",
                 "User-Agent": "pdam-generic-release-gate"})
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.load(response)


def owner_dispatch_confirmed(event_name, confirmation, head):
    """True only for workflow_dispatch with the exact Owner-confirmed 40-char SHA."""
    if event_name != "workflow_dispatch":
        return False
    if not re.fullmatch(r"[0-9a-f]{40}", head or ""):
        return False
    match = OWNER_CONFIRM_RE.match((confirmation or "").strip())
    return bool(match) and match.group("sha") == head


def validate_changed_files(pr_number, head_ref, changed):
    changed_set = set(changed)
    if not changed_set:
        fail("empty PDA source change")
    if any(p.startswith(FORBIDDEN_PREFIXES) for p in changed_set):
        fail("D172 OBPP business source must never ship through a D173 PDA release")
    if any(p.startswith(FORBIDDEN_NON_PDA_PREFIXES) for p in changed_set):
        fail("Agent/Web/Stable source must never ship through a D173 PDA release")
    if pr_number == PACK8_PR:
        if head_ref != PACK8_BRANCH:
            fail("PACK8 release exception requires exact branch " + PACK8_BRANCH)
        extra = sorted(changed_set - PACK8_EXACT_FILES)
        missing = sorted(PACK8_EXACT_FILES - changed_set)
        if extra or missing:
            fail("PACK8 release exact file set mismatch: extra=" + repr(extra)[:200] + " missing=" + repr(missing)[:200])
        return
    if pr_number == STATE_REV_HOTFIX_PR:
        if head_ref != STATE_REV_HOTFIX_RUNTIME:
            fail("state_rev hotfix release exception requires exact branch " + STATE_REV_HOTFIX_RUNTIME)
        extra = sorted(changed_set - STATE_REV_HOTFIX_EXACT_FILES)
        missing = sorted(STATE_REV_HOTFIX_EXACT_FILES - changed_set)
        if extra or missing:
            fail("state_rev hotfix exact file set mismatch: extra=" + repr(extra)[:200] + " missing=" + repr(missing)[:200])
        return
    if changed_set - {p for p in changed_set if p.startswith(ALLOWED_PREFIXES)}:
        fail("PDA release touches non-PDA source: " + repr(sorted(changed_set))[:400])


def validate_pr_release(repo, event, confirmation, pr, head, parents, changed,
                        baseline_is_ancestor=True, pack8_floor_is_ancestor=True):
    if repo != REPO:
        fail("exact repository")
    if event != "workflow_dispatch":
        fail("PDA_GENERIC release requires workflow_dispatch with exact Owner SHA confirmation; "
             "push commit markers are forbidden")
    if not owner_dispatch_confirmed(event, confirmation, head):
        fail("workflow_dispatch requires an exact Owner confirmation of this 40-char SHA")
    for side in ("head", "base"):
        if pr[side]["repo"]["full_name"] != REPO:
            fail("repository " + side)
    if pr.get("base", {}).get("ref") != "main":
        fail("PDA release must target main")
    if pr.get("merged") is not True or pr.get("draft") is not False:
        fail("PDA release requires a merged, non-draft PR")
    if pr.get("merge_commit_sha") != head:
        fail("exact protected merge commit")
    if len(parents) != 3 or parents[0] != head:
        fail("merge parents")
    baseline, source = parents[1], parents[2]
    if pr.get("head", {}).get("sha") != source:
        fail("PR source head SHA mismatch")
    if not baseline_is_ancestor:
        fail("baseline is not an ancestor of the release commit")
    pr_number = pr["number"]
    head_ref = pr.get("head", {}).get("ref", "")
    if pr_number == PACK8_PR and not pack8_floor_is_ancestor:
        fail("PACK8 baseline floor is not an ancestor of baseline")
    if pr_number == STATE_REV_HOTFIX_PR and not pack8_floor_is_ancestor:
        fail("state_rev hotfix baseline floor is not an ancestor of baseline")
    validate_changed_files(pr_number, head_ref, changed)
    return pr_number, source, baseline, head


def release_context():
    """Resolve (source_pr, source_sha, baseline_sha, head) from Owner evidence."""
    head = git("rev-parse", "HEAD")
    if head != os.environ.get("GITHUB_SHA"):
        fail("checkout SHA")
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    confirmation = os.environ.get("PDAM_GENERIC_CONFIRMATION", "")
    if event != "workflow_dispatch":
        fail("PDA_GENERIC release requires workflow_dispatch with exact Owner SHA confirmation; "
             "push commit markers are forbidden")
    if not owner_dispatch_confirmed(event, confirmation, head):
        fail("workflow_dispatch requires an exact Owner confirmation of this 40-char SHA")
    resolved = api("commits/" + head + "/pulls")
    merged = [p for p in resolved if p.get("merged_at")]
    if not merged:
        fail("Owner-confirmed SHA is not a merged main commit")
    pr_number = merged[0]["number"]
    pr = api("pulls/" + str(pr_number))
    parents = git("rev-list", "--parents", "-n", "1", head).split()
    if len(parents) != 3:
        fail("merge parents")
    baseline, source = parents[1], parents[2]
    baseline_is_ancestor = git("merge-base", baseline, head) == baseline
    pack8_floor_is_ancestor = (git("merge-base", PACK8_FLOOR, baseline) == PACK8_FLOOR) if pr_number == PACK8_PR else ((git("merge-base", STATE_REV_HOTFIX_FLOOR, baseline) == STATE_REV_HOTFIX_FLOOR) if pr_number == STATE_REV_HOTFIX_PR else True)
    changed = set(git("diff", "--name-only", baseline, source).splitlines())
    return validate_pr_release(
        os.environ.get("GITHUB_REPOSITORY"),
        event,
        confirmation,
        pr,
        head,
        parents,
        changed,
        baseline_is_ancestor=baseline_is_ancestor,
        pack8_floor_is_ancestor=pack8_floor_is_ancestor,
    )


def validate_ci_runs(data, source):
    runs = data.get("workflow_runs", [])
    if not runs or data.get("total_count") != len(runs):
        fail("complete exact PR runs")
    for run in runs:
        if run.get("head_sha") != source or run.get("status") != "completed":
            fail("exact CI incomplete")
        if run.get("event") not in (None, "pull_request"):
            fail("wrong CI event")
        if run.get("conclusion") not in ("success", "skipped", "neutral"):
            fail("required CI failed: " + str(run.get("name")))
    return len(runs)


def validate_ci(source):
    data = api("actions/runs?head_sha=" + source + "&event=pull_request&per_page=100")
    count = validate_ci_runs(data, source)
    print("PDAM_DYNAMIC_CI_PASS", source, count)


def scope_files():
    return ["ops/pda-manager-relay-release-authorization.json",
            "tools/pda_manager_generic_release_gate.py"]


def self_test():
    base_sha = "1" * 40
    source_sha = "2" * 40
    merge_sha = "3" * 40
    other_sha = "4" * 40
    confirm = "CONFIRM OWNER " + merge_sha

    def make_pr(number=PACK8_PR, ref=PACK8_BRANCH, head_sha=source_sha, merge=merge_sha,
                head_repo=REPO, base_repo=REPO, base_ref="main", merged=True, draft=False):
        return {
            "number": number,
            "merged": merged,
            "draft": draft,
            "merge_commit_sha": merge,
            "head": {"ref": ref, "sha": head_sha, "repo": {"full_name": head_repo}},
            "base": {"ref": base_ref, "repo": {"full_name": base_repo}},
        }

    # Positive: narrow PACK8 PR #1077 with exact PACK8_FILES + Worker-only invariants
    res = validate_pr_release(REPO, "workflow_dispatch", confirm, make_pr(), merge_sha,
                              [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES)
    assert res == (PACK8_PR, source_sha, base_sha, merge_sha)

    # Positive: non-PACK8 PR continues using ALLOWED_PREFIXES unchanged
    generic_files = {"service/src/pda-manager-relay.ts", "ops/project-state.json"}
    res_gen = validate_pr_release(REPO, "workflow_dispatch", confirm,
                                  make_pr(number=1080, ref="fix/pda-other"), merge_sha,
                                  [merge_sha, base_sha, source_sha], generic_files)
    assert res_gen == (1080, source_sha, base_sha, merge_sha)

    # Positive: exact completed CI runs
    good_ci = {"total_count": 2, "workflow_runs": [
        {"head_sha": source_sha, "event": "pull_request", "status": "completed", "conclusion": "success", "name": "PDA Manager Relay CI"},
        {"head_sha": source_sha, "event": "pull_request", "status": "completed", "conclusion": "skipped", "name": "Other"},
    ]}
    assert validate_ci_runs(good_ci, source_sha) == 2

    # Negative release cases
    bad_cases = [
        # Wrong PR number trying to use PACK8 files
        (REPO, "workflow_dispatch", confirm, make_pr(number=1076), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, True),
        # Right PR #1077 with wrong branch
        (REPO, "workflow_dispatch", confirm, make_pr(ref="feat/other"), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, True),
        # Wrong repository (env, head, base)
        ("other/repo", "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, True),
        (REPO, "workflow_dispatch", confirm, make_pr(head_repo="other/repo"), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, True),
        (REPO, "workflow_dispatch", confirm, make_pr(base_repo="other/repo"), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, True),
        # Wrong source SHA / merge SHA / non-two-parent merge
        (REPO, "workflow_dispatch", confirm, make_pr(head_sha=other_sha), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, True),
        (REPO, "workflow_dispatch", confirm, make_pr(merge=other_sha), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, True),
        (REPO, "workflow_dispatch", "CONFIRM OWNER " + other_sha, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, True),
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha], PACK8_EXACT_FILES, True, True),
        # Push event forbidden
        (REPO, "push", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, True),
        # Missing ancestry
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, False, True),
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES, True, False),
        # Unauthorized extra path on PR #1077
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES | {"service/src/index.ts"}, True, True),
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES | {".github/workflows/deploy-beta.yml"}, True, True),
        # Missing mandatory file on PR #1077
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES - {"service/src/pda-manager-relay.ts"}, True, True),
        # D172 / Agent / Web / Stable forbidden
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES | {"service/src/obpp1291-core.ts"}, True, True),
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES | {"obpp1291/app.ts"}, True, True),
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES | {"relay-agent/Program.cs"}, True, True),
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES | {"web/src/web-version.ts"}, True, True),
        (REPO, "workflow_dispatch", confirm, make_pr(), merge_sha, [merge_sha, base_sha, source_sha], PACK8_EXACT_FILES | {"stable/release.json"}, True, True),
    ]
    for args in bad_cases:
        try:
            validate_pr_release(*args[:7], baseline_is_ancestor=args[7], pack8_floor_is_ancestor=args[8])
        except SystemExit:
            continue
        raise AssertionError("unexpected PACK8 release gate allow: " + repr(args[:4]))

    # Negative CI cases (stale SHA, failed CI, pending CI, truncated count)
    for bad_ci in [
        {"total_count": 1, "workflow_runs": [{"head_sha": other_sha, "event": "pull_request", "status": "completed", "conclusion": "success", "name": "CI"}]},
        {"total_count": 1, "workflow_runs": [{"head_sha": source_sha, "event": "pull_request", "status": "completed", "conclusion": "failure", "name": "CI"}]},
        {"total_count": 1, "workflow_runs": [{"head_sha": source_sha, "event": "pull_request", "status": "in_progress", "conclusion": None, "name": "CI"}]},
        {"total_count": 2, "workflow_runs": [{"head_sha": source_sha, "event": "pull_request", "status": "completed", "conclusion": "success", "name": "CI"}]},
    ]:
        try:
            validate_ci_runs(bad_ci, source_sha)
        except SystemExit:
            continue
        raise AssertionError("unexpected CI allow: " + repr(bad_ci))

    print("PDAM_GENERIC_RELEASE_GATE_SELF_TEST_PASS")


def main():
    if os.environ.get("GITHUB_REPOSITORY") != REPO:
        fail("exact repository")
    pr_number, source, baseline, head = release_context()
    validate_ci(source)
    print("PDAM_DYNAMIC_SOURCE_GATE_PASS", "pr=" + str(pr_number),
          "source=" + source, "baseline=" + baseline, "merge=" + head)
    print("PDAM_GENERIC_RELEASE_AUTHORIZED: WORKER ONLY / no D172 / no Stable")


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        self_test()
    elif "--release" in sys.argv:
        main()
    else:
        fail("explicit --release required")
