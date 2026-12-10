"""D173 E512: resolve successful native PR CI for the exact source/base.
Read-only GitHub API, bounded wait on Linux; no provider requests or builds.
"""
import json
import os
import re
import subprocess
import time

REPO = "tamnv2/supra-inventory"
WORKFLOW = ".github/workflows/agent-rust-core-ci.yml"
REQUIRED = {"core", "host", "dom-syntax", "package-smoke", "candidate-evidence"}


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", f"repos/{REPO}/{path}"], text=True))


def select_run(rows, head, base, pr):
    candidates = [
        r for r in rows if r.get("head_sha") == head
        and r.get("event") == "pull_request"
        and r.get("path", "").split("@")[0] == WORKFLOW
        and any(p.get("number") == pr and p.get("base", {}).get("sha") == base
                for p in r.get("pull_requests", []))
    ]
    return max(candidates, key=lambda r: r["id"], default=None)


def main():
    head, base = os.environ["SOURCE_HEAD"], os.environ["BASE_SHA"]
    pr = int(os.environ["PR_NUMBER"])
    if (os.environ.get("GITHUB_REPOSITORY") != REPO or pr not in (1006, 1013)
            or not all(re.fullmatch(r"[0-9a-f]{40}", x) for x in (head, base))):
        raise SystemExit("EXACT_PR_SCOPE_REQUIRED")
    receipt = api(f"pulls/{pr}")
    if (receipt.get("state") != "open" or receipt.get("head", {}).get("sha") != head
            or receipt.get("base", {}).get("sha") != base or receipt.get("base", {}).get("ref") != "main"
            or (receipt.get("head", {}).get("repo") or {}).get("full_name") != REPO
            or (pr == 1013 and receipt.get("head", {}).get("ref") != "release/d173-rust-v2.0.1")):
        raise SystemExit("EXACT_OPEN_SAME_REPO_PR_REQUIRED")
    deadline = time.monotonic() + 38 * 60
    while time.monotonic() < deadline:
        data = api(f"actions/workflows/agent-rust-core-ci.yml/runs?head_sha={head}&event=pull_request&per_page=100")
        run = select_run(data.get("workflow_runs", []), head, base, pr)
        if run and run.get("status") == "completed":
            if run.get("conclusion") != "success":
                raise SystemExit("EXACT_NATIVE_RUN_NOT_SUCCESS")
            n = run["id"]
            if type(n) is not int or n <= 0:
                raise SystemExit("INVALID_NATIVE_RUN")
            jobs = api(f"actions/runs/{n}/jobs?per_page=100").get("jobs", [])
            passed = {j.get("name") for j in jobs if j.get("conclusion") == "success"}
            if not REQUIRED <= passed or any(j.get("conclusion") not in ("success", "skipped") for j in jobs):
                raise SystemExit("EXACT_NATIVE_JOBS_NOT_SUCCESS")
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
                out.write(f"run_id={n}\n")
            print(f"Exact source/base native run {n}: 5 required jobs PASS")
            return
        time.sleep(60)
    raise SystemExit("EXACT_NATIVE_RUN_WAIT_TIMEOUT")


if __name__ == "__main__":
    main()
