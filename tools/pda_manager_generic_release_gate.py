#!/usr/bin/env python3
"""Dynamic Owner-gated PDA Manager Worker release (no per-PR hardcoded route).

The historical PDA route pinned PR #1020, one branch and one base commit, so
every new PDA upgrade needed a hand-written workflow edit. This gate authorizes
a generic PDA Worker release from Owner evidence only:

  * workflow_dispatch: PDAM_GENERIC_CONFIRMATION == "CONFIRM OWNER <merge SHA>"
  * protected main push: marker D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: PDA_GENERIC <pr>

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
REPO = "tamnv2/supra-inventory"
MARKER = "D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE:"
GENERIC_KIND = "PDA_GENERIC"
OWNER_CONFIRM_RE = re.compile(r"^CONFIRM OWNER (?P<sha>[0-9a-f]{40})(?: .*)?$")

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


def release_context():
    """Resolve (source_pr, source_sha, baseline_sha, head) from Owner evidence."""
    head = git("rev-parse", "HEAD")
    if head != os.environ.get("GITHUB_SHA"):
        fail("checkout SHA")
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    subject = git("show", "-s", "--format=%s", head)
    pr_number = None
    if event == "workflow_dispatch":
        match = OWNER_CONFIRM_RE.match(os.environ.get("PDAM_GENERIC_CONFIRMATION", "").strip())
        if not match or match.group("sha") != head:
            fail("workflow_dispatch requires an exact Owner confirmation of this SHA")
        resolved = api("commits/" + head + "/pulls")
        merged = [p for p in resolved if p.get("merged_at")]
        if not merged:
            fail("Owner-confirmed SHA is not a merged main commit")
        pr_number = merged[0]["number"]
    elif event == "push" and os.environ.get("GITHUB_REF") == "refs/heads/main":
        if not subject.startswith(MARKER):
            fail("release marker")
        rest = subject[len(MARKER):].strip()
        if not rest.startswith(GENERIC_KIND):
            fail("not a generic PDA release marker")
        found = re.search(r"#?([0-9]{2,})", rest[len(GENERIC_KIND):])
        if not found:
            fail("generic PDA marker requires the source PR number")
        pr_number = int(found.group(1))
    else:
        fail("release runs only from workflow_dispatch or protected main push")
    pr = api("pulls/" + str(pr_number))
    for side in ("head", "base"):
        if pr[side]["repo"]["full_name"] != REPO:
            fail("repository " + side)
    if pr.get("base", {}).get("ref") != "main":
        fail("PDA release must target main")
    if pr.get("merged") is not True or pr.get("draft") is not False:
        fail("PDA release requires a merged, non-draft PR")
    if pr.get("merge_commit_sha") != head:
        fail("exact protected merge commit")
    parents = git("rev-list", "--parents", "-n", "1", head).split()
    if len(parents) != 3:
        fail("merge parents")
    baseline, source = parents[1], parents[2]
    if git("merge-base", baseline, head) != baseline:
        fail("baseline is not an ancestor of the release commit")
    changed = set(git("diff", "--name-only", baseline, source).splitlines())
    if not changed:
        fail("empty PDA source change")
    if changed - {p for p in changed if p.startswith(ALLOWED_PREFIXES)}:
        fail("PDA release touches non-PDA source: " + repr(sorted(changed))[:400])
    if any(p.startswith(FORBIDDEN_PREFIXES) for p in changed):
        fail("D172 OBPP business source must never ship through a D173 PDA release")
    return pr_number, source, baseline, head


def validate_ci(source):
    data = api("actions/runs?head_sha=" + source + "&event=pull_request&per_page=100")
    runs = data.get("workflow_runs", [])
    if not runs or data.get("total_count") != len(runs):
        fail("complete exact PR runs")
    for run in runs:
        if run.get("head_sha") != source or run.get("status") != "completed":
            fail("exact CI incomplete")
        if run.get("conclusion") not in ("success", "skipped", "neutral"):
            fail("required CI failed: " + str(run.get("name")))
    print("PDAM_DYNAMIC_CI_PASS", source, len(runs))


def scope_files():
    return ["ops/pda-manager-relay-release-authorization.json",
            "tools/pda_manager_generic_release_gate.py"]


def main():
    if os.environ.get("GITHUB_REPOSITORY") != REPO:
        fail("exact repository")
    pr_number, source, baseline, head = release_context()
    validate_ci(source)
    print("PDAM_DYNAMIC_SOURCE_GATE_PASS", "pr=" + str(pr_number),
          "source=" + source, "baseline=" + baseline, "merge=" + head)
    print("PDAM_GENERIC_RELEASE_AUTHORIZED: WORKER ONLY / no D172 / no Stable")


if __name__ == "__main__":
    if "--release" not in sys.argv:
        fail("explicit --release required")
    main()
