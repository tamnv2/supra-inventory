#!/usr/bin/env python3
"""Fail-closed gate for the spec-locked PDA backend Worker release.

Historical branch, commit-marker, diff-allowlist and static source-fence
pins are retired.  A release now requires an immutable Owner receipt linking
an exact approved_merge commit, an explicit workflow_dispatch confirmation,
and a live Worker health readback whose source commit is a real git ancestor
of the approved source and the current HEAD.
"""
import argparse
import json
import os
import shutil
import subprocess
import urllib.request
from pathlib import Path

REPO = "tamnv2/supra-inventory"
AUTH = Path(__file__).resolve().parents[1] / "ops/pda-manager-spec-locked-release-authorization.json"
CONFIRMATION = "DUYET PDA BACKEND V1 WORKER ONLY "
HEX40 = set("0123456789abcdef")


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


def commit_exists(sha, cwd):
    return subprocess.run(
        ["git", "cat-file", "-e", sha + "^{commit}"],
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
    require(data.get("scope") == "PDA_MANAGER_SPEC_LOCKED_BACKEND_V1", "wrong scope")
    require(data.get("reuse_existing_grants") is False, "existing grants may not be reused")
    require(data.get("owner_release_approved") is True, "Owner approval is not present")
    approved = data.get("approved_merge")
    require(isinstance(approved, str) and len(approved) == 40
            and all(c in HEX40 for c in approved),
            "approved_merge is not an exact commit SHA")
    return approved


def verify_release(data, cwd, env):
    approved = validate_authorization(data)
    head = git("rev-parse", "HEAD", cwd=cwd)
    require(is_ancestor(approved, head, cwd), "approved_merge is not an ancestor of HEAD")
    require(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "explicit workflow_dispatch required")
    require(env.get("GITHUB_REF") == "refs/heads/main", "main ref required")
    require(env.get("PDAM_PDA_BACKEND_V1_CONFIRMATION") == CONFIRMATION + approved,
            "dispatch confirmation missing or mismatched")
    return head, approved


def verify_health(health, cwd, head, approved):
    require(isinstance(health, dict), "live Worker health readback failed")
    require(health.get("status") == "ok" and health.get("environment") == "beta",
            "live Worker health is not beta/ok")
    require((health.get("storage") or {}).get("ok") is True, "live Worker storage is not healthy")
    require(health.get("missing_bindings") == [], "live Worker has missing bindings")
    live = health.get("source_commit")
    require(isinstance(live, str) and len(live) == 40 and all(c in HEX40 for c in live),
            "live Worker source_commit is not an exact 40-hex SHA")
    require(commit_exists(live, cwd), "live Worker source_commit is not in git history")
    require(is_ancestor(live, head, cwd), "live Worker source_commit is not an ancestor of HEAD")
    require(is_ancestor(live, approved, cwd),
            "live Worker source_commit is not an ancestor of approved_merge")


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
    cwd = Path.cwd()
    head, approved = verify_release(data, cwd, os.environ)
    verify_health(fetch_health(), cwd, head, approved)
    print("PDAM_SPEC_LOCKED_RELEASE_EXACT_AUTHORITY_PASS")


def _expect_pass(label, data, cwd, env):
    try:
        verify_release(data, cwd, env)
    except SystemExit as exc:
        raise SystemExit("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_FAIL: " + label + ": " + str(exc))
    print("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_PASS", label)


def _expect_deny(label, reason, data, cwd, env):
    try:
        verify_release(data, cwd, env)
    except SystemExit as exc:
        require(reason in str(exc), "self-test wrong denial reason for " + label + ": " + str(exc))
        print("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_DENY_PASS", label)
        return
    raise SystemExit("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_FAIL: expected denial: " + label)


def _expect_health_deny(label, reason, health, cwd, head, approved):
    try:
        verify_health(health, cwd, head, approved)
    except SystemExit as exc:
        require(reason in str(exc), "self-test wrong health denial reason for " + label + ": " + str(exc))
        print("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_DENY_PASS", label)
        return
    raise SystemExit("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_FAIL: expected health denial: " + label)


def _selftest_repo(root):
    repo = Path(root)
    repo.mkdir(parents=True, exist_ok=True)
    git("init", "-q", "-b", "main", cwd=repo)
    git("config", "user.email", "selftest@example.invalid", cwd=repo)
    git("config", "user.name", "selftest", cwd=repo)
    (repo / "base.txt").write_text("base\n", encoding="utf-8")
    git("add", ".", cwd=repo)
    git("commit", "-q", "-m", "live base", cwd=repo)
    live = git("rev-parse", "HEAD", cwd=repo)
    (repo / "approved.txt").write_text("approved\n", encoding="utf-8")
    git("add", ".", cwd=repo)
    git("commit", "-q", "-m", "approved base", cwd=repo)
    approved = git("rev-parse", "HEAD", cwd=repo)
    (repo / "candidate.txt").write_text("candidate\n", encoding="utf-8")
    git("add", ".", cwd=repo)
    git("commit", "-q", "-m", "candidate head", cwd=repo)
    head = git("rev-parse", "HEAD", cwd=repo)
    return repo, live, approved, head


def _selftest_data(approved):
    return {
        "scope": "PDA_MANAGER_SPEC_LOCKED_BACKEND_V1",
        "reuse_existing_grants": False,
        "approved_merge": approved,
        "owner_release_approved": True,
    }


def _selftest_env(approved):
    return {
        "PDAM_PDA_BACKEND_V1_CONFIRMATION": CONFIRMATION + approved,
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_REF": "refs/heads/main",
    }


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
        repo, live, approved, head = _selftest_repo(root / "pass")
        data = _selftest_data(approved)
        env = _selftest_env(approved)
        (repo / "arbitrary-new-source.txt").write_text("not allowlisted\n", encoding="utf-8")
        git("add", "arbitrary-new-source.txt", cwd=repo)
        git("commit", "-q", "-m", "no allowlist candidate", cwd=repo)
        _expect_pass("no-allowlist-exact-source", data, repo, env)
        head = git("rev-parse", "HEAD", cwd=repo)
        healthy = {"status": "ok", "environment": "beta", "storage": {"ok": True},
                   "missing_bindings": [], "source_commit": live}
        verify_health(healthy, repo, head, approved)
        print("PDAM_SPEC_LOCKED_RELEASE_SELF_TEST_PASS", "healthy-live-source")

        _expect_deny("wrong-confirmation", "confirmation", data, repo,
                     {**env, "PDAM_PDA_BACKEND_V1_CONFIRMATION": CONFIRMATION + "0" * 40})
        no_owner = dict(data)
        no_owner["owner_release_approved"] = False
        _expect_deny("owner-not-approved", "Owner approval", no_owner, repo, env)
        _expect_deny("push-not-dispatch", "workflow_dispatch", data, repo,
                     {**env, "GITHUB_EVENT_NAME": "push"})
        _expect_deny("wrong-ref", "main ref", data, repo,
                     {**env, "GITHUB_REF": "refs/heads/feature"})

        repo_side = Path(root / "side")
        repo_side.mkdir(parents=True, exist_ok=True)
        git("init", "-q", "-b", "main", cwd=repo_side)
        git("config", "user.email", "selftest@example.invalid", cwd=repo_side)
        git("config", "user.name", "selftest", cwd=repo_side)
        (repo_side / "a.txt").write_text("a\n", encoding="utf-8")
        git("add", ".", cwd=repo_side)
        git("commit", "-q", "-m", "base", cwd=repo_side)
        base_side = git("rev-parse", "HEAD", cwd=repo_side)
        git("checkout", "-q", "-b", "side", cwd=repo_side)
        (repo_side / "b.txt").write_text("b\n", encoding="utf-8")
        git("add", ".", cwd=repo_side)
        git("commit", "-q", "-m", "side", cwd=repo_side)
        side = git("rev-parse", "HEAD", cwd=repo_side)
        git("checkout", "-q", "main", cwd=repo_side)
        _expect_deny("approved-not-ancestor", "ancestor", _selftest_data(side),
                     repo_side, _selftest_env(side))
        _ = base_side

        _expect_health_deny("unhealthy-live", "beta/ok",
                            {**healthy, "status": "error"}, repo, head, approved)
        _expect_health_deny("missing-bindings", "missing bindings",
                            {**healthy, "missing_bindings": ["BINDING"]}, repo, head, approved)
        _expect_health_deny("bad-source-sha", "40-hex",
                            {**healthy, "source_commit": "not-a-sha"}, repo, head, approved)
        _expect_health_deny("unknown-source-commit", "not in git history",
                            {**healthy, "source_commit": "0" * 40}, repo, head, approved)
        _expect_health_deny("source-not-ancestor-of-approved", "ancestor of approved_merge",
                            {**healthy, "source_commit": head}, repo, head, approved)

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
