#!/usr/bin/env python3
"""Fail-closed gate for the spec-locked PDA backend Worker release.

The approved_merge in the authorization file is the pinned base; HEAD may be
that base, a reviewed commit on top of it, or GitHub's merge commit. Every
change since approved_merge must stay inside the release allowlist.
"""
import argparse
import json
import os
import shutil
import subprocess
import urllib.request
from pathlib import Path

REPO = "tamnv2/supra-inventory"
BRANCH = "feat/pda-backend-spec-locked"
AUTH = Path(__file__).resolve().parents[1] / "ops/pda-manager-spec-locked-release-authorization.json"
MARKER = "D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: PDA_BACKEND_V1 "
CONFIRMATION = "DUYET PDA BACKEND V1 WORKER ONLY "
FENCE = "eb1bce108ae48e761d23f2f6a62405be3d82f459"
ALLOWED_RELEASE_DIFF = {
    "ops/pda-manager-spec-locked-release-authorization.json",
    "tools/pda_manager_spec_locked_release_gate.py",
    ".github/workflows/deploy-beta.yml",
    ".github/workflows/pda-manager-relay-ci.yml",
    "tools/pda_manager_source_review.py",
    "ops/project-state.json",
}


def deny(reason):
    raise SystemExit("PDA_MANAGER_SPEC_LOCKED_RELEASE_NOT_APPROVED: " + reason)


def require(ok, reason):
    if not ok:
        deny(reason)


def git(*args, cwd=None):
    return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()


def is_ancestor(ancestor, head, cwd):
    return subprocess.run(
        ["git", "merge-base", "--is-ancestor", ancestor, head],
        cwd=cwd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ).returncode == 0


def load_authorization():
    try:
        data = json.loads(AUTH.read_text(encoding="utf-8"))
    except Exception:
        deny("authorization file missing or invalid")
    require(isinstance(data, dict), "authorization file must be an object")
    return data


def validate_authorization(data):
    require(isinstance(data, dict), "authorization file must be an object")
    require(data.get("branch") == BRANCH, "wrong branch")
    require(data.get("scope") == "PDA_MANAGER_SPEC_LOCKED_BACKEND_V1", "wrong scope")
    require(data.get("reuse_existing_grants") is False, "existing grants may not be reused")
    require(data.get("owner_release_approved") is True, "Owner approval is not present")
    approved = str(data.get("approved_merge"))
    require(len(approved) == 40 and all(c in "0123456789abcdef" for c in approved), "approved_merge is not an exact commit SHA")
    return approved


def verify_release(data, cwd, env, fence=FENCE):
    approved = validate_authorization(data)
    require(data.get("live_worker_fence") == fence, "live worker fence changed")
    head = git("rev-parse", "HEAD", cwd=cwd)
    require(is_ancestor(approved, head, cwd), "approved_merge is not an ancestor of HEAD")
    require(is_ancestor(fence, head, cwd), "approved source does not contain the live worker fence")
    changed = set(git("diff", "--name-only", approved, head, cwd=cwd).splitlines())
    unexpected = changed - ALLOWED_RELEASE_DIFF
    require(not unexpected, "release diff escapes allowlist: " + ", ".join(sorted(unexpected)))
    marker = MARKER + approved
    subjects = set(git("log", "--format=%s", approved + ".." + head, cwd=cwd).splitlines())
    if not subjects:
        subjects.add(git("log", "-1", "--format=%s", head, cwd=cwd))
    require(marker in subjects, "release marker missing or mismatched")
    require(env.get("PDAM_PDA_BACKEND_V1_CONFIRMATION") == CONFIRMATION + approved, "dispatch confirmation missing or mismatched")


def verify_health(health, fence=FENCE):
    require(isinstance(health, dict), "live Worker health readback failed")
    require(health.get("status") == "ok" and health.get("environment") == "beta", "live Worker health is not beta/ok")
    require(health.get("source_commit") == fence, "live Worker source fence is not the approved base")
    require((health.get("storage") or {}).get("ok") is True, "live Worker storage is not healthy")


def fetch_health():
    request = urllib.request.Request(
        "https://inventory.supra.cc.cd/health",
        headers={"User-Agent": "supra-inventory-release-gate/1.0"},
    )
    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            return json.loads(response.read().decode("utf-8"))
    except Exception:
        deny("live Worker health readback failed")


def preflight():
    data = load_authorization()
    validate_authorization(data)
    print("PDAM_SPEC_LOCKED_RELEASE_CONTROL_PLANE_ONLY")


def release():
    data = load_authorization()
    verify_release(data, Path.cwd(), os.environ)
    verify_health(fetch_health())
    print("PDAM_SPEC_LOCKED_RELEASE_EXACT_AUTHORITY_PASS")


def _expect_pass(label, data, cwd, env, fence):
    try:
        verify_release(data, cwd, env, fence)
    except SystemExit as exc:
        raise SystemExit("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_FAIL: " + label + ": " + str(exc))
    print("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_PASS", label)


def _expect_deny(label, reason, data, cwd, env, fence):
    try:
        verify_release(data, cwd, env, fence)
    except SystemExit as exc:
        require(reason in str(exc), "self-test wrong denial reason for " + label + ": " + str(exc))
        print("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_DENY_PASS", label)
        return
    raise SystemExit("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_FAIL: expected denial: " + label)


def _selftest_repo(root, marker=True):
    repo = Path(root)
    repo.mkdir(parents=True, exist_ok=True)
    git("init", "-q", cwd=repo)
    git("config", "user.email", "selftest@example.invalid", cwd=repo)
    git("config", "user.name", "selftest", cwd=repo)
    (repo / "service/src").mkdir(parents=True)
    (repo / "service/src/index.ts").write_text("// base\n", encoding="utf-8")
    (repo / "allowed.txt").write_text("base\n", encoding="utf-8")
    git("add", ".", cwd=repo)
    git("commit", "-q", "-m", "base", cwd=repo)
    fence = git("rev-parse", "HEAD", cwd=repo)
    (repo / "ops").mkdir()
    (repo / "ops/project-state.json").write_text("{}\n", encoding="utf-8")
    git("add", ".", cwd=repo)
    git("commit", "-q", "-m", "approved base", cwd=repo)
    approved = git("rev-parse", "HEAD", cwd=repo)
    (repo / "tools").mkdir()
    (repo / "tools/pda_manager_spec_locked_release_gate.py").write_text("# candidate\n", encoding="utf-8")
    git("add", "tools/pda_manager_spec_locked_release_gate.py", cwd=repo)
    git("commit", "-q", "-m", MARKER + approved if marker else "candidate without marker", cwd=repo)
    git("branch", "candidate", cwd=repo)
    git("reset", "--hard", approved, cwd=repo)
    git("merge", "--no-ff", "candidate", "-m", "Merge pull request #9999 from tamnv2/fix/pda-backend-v1-release-gate", cwd=repo)
    return repo, fence, approved


def _selftest_data(fence, approved):
    return {
        "branch": BRANCH,
        "scope": "PDA_MANAGER_SPEC_LOCKED_BACKEND_V1",
        "reuse_existing_grants": False,
        "approved_merge": approved,
        "owner_release_approved": True,
        "live_worker_fence": fence,
    }


def _selftest_env(approved):
    return {"PDAM_PDA_BACKEND_V1_CONFIRMATION": CONFIRMATION + approved}


def _remove_tree(path):
    def on_error(func, target, exc_info):
        try:
            os.chmod(target, 0o700)
            func(target)
        except OSError:
            pass

    shutil.rmtree(path, onerror=on_error)


def self_test():
    root = Path.cwd() / (".pda-spec-locked-selftest-" + str(os.getpid()))
    try:
        repo, fence, approved = _selftest_repo(root / "pass")
        data = _selftest_data(fence, approved)
        env = _selftest_env(approved)
        _expect_pass("github-merge-commit-allowlist", data, repo, env, fence)
        verify_health({"status": "ok", "environment": "beta", "source_commit": fence, "storage": {"ok": True}}, fence)

        repo_leak, fence_leak, approved_leak = _selftest_repo(root / "leak")
        (repo_leak / "service/src/index.ts").write_text("// leaked\n", encoding="utf-8")
        git("add", "service/src/index.ts", cwd=repo_leak)
        git("commit", "-q", "-m", "leak service source", cwd=repo_leak)
        _expect_deny("service-file-diff", "allowlist", _selftest_data(fence_leak, approved_leak), repo_leak, _selftest_env(approved_leak), fence_leak)

        _expect_deny("wrong-confirmation", "confirmation", data, repo, {"PDAM_PDA_BACKEND_V1_CONFIRMATION": CONFIRMATION + "0" * 40}, fence)

        repo_marker, fence_marker, approved_marker = _selftest_repo(root / "marker", marker=False)
        _expect_deny("missing-marker", "marker", _selftest_data(fence_marker, approved_marker), repo_marker, _selftest_env(approved_marker), fence_marker)

        no_owner = dict(data)
        no_owner["owner_release_approved"] = False
        _expect_deny("owner-not-approved", "Owner approval", no_owner, repo, env, fence)

        repo_ancestor, fence_ancestor, approved_ancestor = _selftest_repo(root / "ancestor")
        main_branch = git("rev-parse", "--abbrev-ref", "HEAD", cwd=repo_ancestor)
        git("checkout", "-q", "-b", "side", approved_ancestor, cwd=repo_ancestor)
        (repo_ancestor / "allowed.txt").write_text("side\n", encoding="utf-8")
        git("add", "allowed.txt", cwd=repo_ancestor)
        git("commit", "-q", "-m", "side commit", cwd=repo_ancestor)
        side = git("rev-parse", "HEAD", cwd=repo_ancestor)
        git("checkout", "-q", main_branch, cwd=repo_ancestor)
        _expect_deny("approved-not-ancestor", "ancestor", _selftest_data(fence_ancestor, side), repo_ancestor, _selftest_env(side), fence_ancestor)

        print("PDAM_SPEC_LOCKED_RELEASE_GATE_SELF_TEST_PASS")
    finally:
        _remove_tree(root)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--release", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return
    if args.preflight:
        preflight()
        return
    if args.release:
        release()
        return
    preflight()
    deny("no production release authorization")


if __name__ == "__main__":
    main()
