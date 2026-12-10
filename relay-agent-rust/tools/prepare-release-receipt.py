"""Prepare an initial Rust release receipt from live CI; never publish or override.
Run from a clean exact PR source checkout after the full technical jobs pass.
Print JSON only on success. The protected main gate remains authoritative.
"""
import json
import re
import runpy
from pathlib import Path

EXPECTED = {
    "core": (".github/workflows/agent-rust-core-ci.yml", ["core", "host", "dom-syntax", "package-smoke", "candidate-evidence"]),
    "authority": (".github/workflows/authority-guard.yml", ["authority"]),
    "continuity": (".github/workflows/project-state-guard.yml", ["continuity"]),
    "isolation": (".github/workflows/d173-d172-isolation.yml", None),
    "operational": (".github/workflows/agent-rust-operational-parity.yml", ["operational-parity", "mixed-fleet"]),
}


def deny(reason):
    raise SystemExit("RUST_RECEIPT_NOT_READY:" + reason)


def prepare(gate):
    git, api = gate["git"], gate["api"]
    source = git("rev-parse", "HEAD")
    if not gate["sha"](source) or git("status", "--porcelain"):
        deny("CLEAN_EXACT_SOURCE_REQUIRED")
    pr = api("pulls/1006")
    base = pr.get("base", {}).get("sha")
    if (pr.get("state") != "open" or pr.get("merged") or pr.get("head", {}).get("sha") != source
            or pr.get("base", {}).get("ref") != "main" or not gate["sha"](base)):
        deny("EXACT_OPEN_PR_REQUIRED")
    if git("merge-base", base, source) != base:
        deny("SOURCE_NOT_CURRENT_BASE")
    state = gate["read"]("ops/project-state.json").get("d173_rust_v2", {})
    if state.get("owner_release_approved") is not True or state.get("target_version") != "2.0.0":
        deny("OWNER_RELEASE_AUTHORITY")
    flag = git("show", source + ":relay-agent-rust/src/agent_window.rs")
    if not re.search(r"(?m)^const RELEASE_PARITY_READY:bool=true;\s*$", flag):
        deny("PARITY_HELD")
    rows = api(f"actions/runs?head_sha={source}&event=pull_request&per_page=100").get("workflow_runs", [])
    runs = {}
    for key, (workflow, jobs) in EXPECTED.items():
        candidates = [r for r in rows if r.get("path", "").split("@")[0] == workflow]
        if not candidates:
            deny("MISSING_RUN_" + key)
        n = max(candidates, key=lambda r: r["id"])["id"]
        run = api(f"actions/runs/{n}")
        if not gate["validate_run"](run, source, workflow):
            deny("EXACT_RUN_" + key)
        if not any(p.get("number") == 1006 and p.get("base", {}).get("sha") == base for p in run.get("pull_requests", [])):
            deny("RUN_PR_BASE_" + key)
        actual = api(f"actions/runs/{n}/jobs?per_page=100").get("jobs", [])
        if (not actual or any(j.get("conclusion") not in ("success", "skipped") for j in actual)
                or (jobs is not None and not gate["validate_jobs"](actual, jobs))
                or (jobs is None and not any(j.get("conclusion") == "success" for j in actual))):
            deny("JOB_" + key)
        runs[key] = n
    if any(type(n) is not int or n <= 0 for n in runs.values()) or len(set(runs.values())) != len(EXPECTED):
        deny("REQUIRED_EVIDENCE")
    return {
        "change_id": "D173", "source_pr": 1006, "target_version": "2.0.0",
        "scope": "RUST_AGENT_HOST_INITIAL_INDEPENDENT_RELEASE_ONLY",
        "owner_release_approved": True, "operational_parity_pass": True, "mixed_fleet_pass": True,
        "d172_mutation": False, "stable_mutation": False, "legacy_channel_mutation": False,
        "source_ci_sha": source, "required_runs": runs,
    }


if __name__ == "__main__":
    gate = runpy.run_path(str(Path(__file__).with_name("check-protected-release.py")))
    print(json.dumps(prepare(gate), indent=2))
