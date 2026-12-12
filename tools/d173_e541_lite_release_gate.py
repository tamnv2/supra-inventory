#!/usr/bin/env python3
"""E541 official portable distribution gate. No provider deployment or historical grant."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

REPO = "tamnv2/supra-inventory"
BASE = "38c75cba7821271f0526685e893653c4acc0dd19"
VERSION = "1.0.0"
TAG = "agent-lite-v" + VERSION
ASSET = "SUPRA.Agent.Lite." + VERSION + ".exe"
CHANNEL = "agent-lite-channel"
MARKER = "D173-E541_LITE_OFFICIAL_RELEASE:"
HEX40 = re.compile(r"[0-9a-f]{40}")
HEX64 = re.compile(r"[0-9a-f]{64}")
PINNED = ("relay-agent-lite/", "relay-agent/", "service/", "firebase/",
          "tests/", "tools/", ".github/workflows/", "ops/project-scope.json",
          "ops/resource-registry.json", "web/", "android/",
          "relay-agent-webview2-host/", "obpp1291/", "functions/", "pda-management/")
REQUIRED = {
    "native_run_id": ("D173 E541 Agent Lite Windows candidate", {"native-lite", "native-agent196"}),
    "scoped_run_id": ("D173 E541 Agent Lite scoped authentication",
                      {"scoped-auth", "rtdb-security", "firestore-transaction-integration", "historical-failure-evidence"}),
    "e175_run_id": ("D173 E175 Unified Network, Logs and Agent Overview",
                    {"source-and-d172", "agent-native", "android-native", "firestore-rules-emulator"}),
    "authority_run_id": ("Repo Authority Guard", {"authority"}),
    "state_run_id": ("Project State Guard", {"continuity"}),
    "isolation_run_id": ("D173 D172 Business Isolation Guard", set()),
    "firestore_security_run_id": ("D171 Isolated Firestore Security Emulator", set()),
    "rules_scope_run_id": ("D171 Scoped Test-Only Firestore Rules", set()),
}
RUNTIME = {
    "worker_deploy_run_id": ("Deploy Beta Worker", set()),
    "firestore_deploy_run_id": ("Deploy Beta Firestore Relay", set()),
    "rtdb_deploy_run_id": ("Deploy Beta RTDB Rules", set()),
    "stable_compat_run_id": ("D173 E541 Agent196 protected OTA", {"agent196-ota"}),
    "mixed_fleet_run_id": ("D173 E541 authenticated mixed fleet acceptance",
                         {"authenticated-mixed-fleet", "authenticated-usage"}),
}

def require(ok, reason):
    if not ok:
        raise SystemExit("E541_LITE_RELEASE_DENIED: " + reason)

def cmd(*args):
    return subprocess.check_output(args, encoding="utf-8").strip()

def git(*args):
    return cmd("git", *args)

def api(path):
    return json.loads(cmd("gh", "api", "repos/" + REPO + "/" + path))

def ancestor(a, b):
    return subprocess.run(["git", "merge-base", "--is-ancestor", a, b]).returncode == 0

def same_tree(a, b):
    return subprocess.run(["git", "diff", "--quiet", a, b, "--", *PINNED]).returncode == 0

def valid_sha(s):
    return isinstance(s, str) and bool(HEX40.fullmatch(s))

def validate_run(run, jobs, name, required_jobs, sha, events):
    require(run.get("name") == name and run.get("head_sha") == sha
            and run.get("event") in events and run.get("status") == "completed"
            and run.get("conclusion") == "success", "workflow " + name)
    require(run.get("head_repository", {}).get("full_name") == REPO, "run repository")
    require(bool(jobs) and len(jobs) < 100, "missing/truncated jobs " + name)
    passed = {j.get("name") for j in jobs if j.get("conclusion") == "success"}
    require(bool(passed) and required_jobs <= passed, "required jobs " + name)
    require(all(j.get("conclusion") in ("success", "skipped") for j in jobs),
            "nonpassing job " + name)

def check_run(receipt, key, spec, sha, events):
    rid = receipt.get(key)
    require(type(rid) is int and rid > 0, "receipt " + key)
    run = api("actions/runs/" + str(rid))
    jobs = api("actions/runs/" + str(rid) + "/jobs?per_page=100")
    require(jobs.get("total_count") == len(jobs.get("jobs", [])), "job pagination " + key)
    validate_run(run, jobs["jobs"], *spec, sha, events)
    return rid

def auth():
    require(os.environ.get("GITHUB_REPOSITORY") == REPO and
            os.environ.get("GITHUB_REF") == "refs/heads/main", "protected main only")
    event = os.environ.get("GITHUB_EVENT_NAME")
    require(event in ("push", "workflow_dispatch"), "event")
    head = git("rev-parse", "HEAD")
    require(head == os.environ.get("GITHUB_SHA"), "checkout SHA")
    if event == "push":
        require(git("log", "-1", "--format=%s").startswith(MARKER), "release marker")
    state = json.loads(Path("ops/project-state.json").read_text(encoding="utf-8"))
    lite = state.get("d173_agent_lite", {})
    r = lite.get("release_authorization")
    require(isinstance(r, dict), "no verified release authorization receipt")
    require(lite.get("checkpoint") == "D173-E541" and lite.get("pr") == 1016
            and lite.get("owner_code_approved") is True
            and lite.get("owner_scoped_rollout_approved") is True, "Owner scope")
    require(r.get("version") == VERSION and r.get("tag") == TAG
            and r.get("asset_name") == ASSET and r.get("channel") == CHANNEL
            and r.get("owner_release_approved") is True, "official Lite release scope")
    require(r.get("d172_unchanged") is True and r.get("stable_environment_unchanged") is True
            and r.get("new_cloud_resources") is False, "scope fence")
    require(lite.get("release_pass") is False, "already released or wrong state")
    source, runtime = r.get("source_ci_sha"), r.get("runtime_main_sha")
    require(valid_sha(source) and valid_sha(runtime), "source/runtime SHA")
    require(ancestor(BASE, source) and ancestor(source, runtime) and ancestor(runtime, head),
            "protected source ancestry")
    require(same_tree(runtime, head), "source drift after runtime")
    require(git("rev-parse", "HEAD:relay-agent/VERSION") == git("rev-parse", source + ":relay-agent/VERSION")
            and Path("relay-agent/VERSION").read_text(encoding="utf-8").strip() == "196", "compatible version")
    if r.get("source_pr") == 1018:
        from d173_e542_release_gate import authorize_distribution
        authorize_distribution(lite, r, source, runtime, head)
    else:
        require(r.get("source_pr", 1016) == 1016, "unknown Lite source PR")
        pr = api("pulls/1016")
        require(pr.get("merged") is True and pr.get("base", {}).get("ref") == "main"
                and valid_sha(pr.get("merge_commit_sha")) and ancestor(pr["merge_commit_sha"], runtime)
                and source == pr.get("head", {}).get("sha"), "protected PR merge")
        original = pr["merge_commit_sha"]
        require(same_tree(source, original), "original exact source tree")
        if runtime != original:
            from d173_e541_recovery import ORIGINAL_MERGE, verify_recovery_merge
            require(original == ORIGINAL_MERGE, "recovery original merge pin")
            verify_recovery_merge(runtime, api, validate_run)
        for key, spec in REQUIRED.items():
            check_run(r, key, spec, source, {"pull_request"})
        for key, spec in RUNTIME.items():
            deployed_sha = original if key in ("worker_deploy_run_id", "rtdb_deploy_run_id") else runtime
            check_run(r, key, spec, deployed_sha, {"push", "workflow_dispatch"})
    require(r.get("stable_compat_tag") == "relay-agent-v196"
            and isinstance(r.get("stable_compat_sha256"), str)
            and HEX64.fullmatch(r["stable_compat_sha256"]), "compatibility release receipt")
    expected = "sha256:" + r["stable_compat_sha256"]
    for tag in ("relay-agent-v196", "inventory-channel"):
        release = api("releases/tags/" + tag)
        require(release.get("draft") is False and release.get("tag_name") == tag, "compatibility tag")
        assets = [a for a in release.get("assets", []) if a.get("name") == "Agent.Auto.Confirm.Pick.Pack.exe"]
        require(len(assets) == 1 and assets[0].get("digest") == expected, "compatibility digest " + tag)
    # Pin the successful candidate artifact and its manifest; never rebuild an
    # untested payload or reuse a differently scoped Windows binary.
    rid = r["native_run_id"]
    arts = api("actions/runs/" + str(rid) + "/artifacts?per_page=100")
    matches = [a for a in arts.get("artifacts", []) if a.get("name") == "agent-lite-windows-candidate"]
    require(len(matches) == 1 and not matches[0].get("expired")
            and matches[0].get("id") == r.get("native_artifact_id")
            and matches[0].get("digest") == r.get("native_artifact_digest"), "candidate artifact")
    require(isinstance(r.get("exe_sha256"), str) and HEX64.fullmatch(r["exe_sha256"])
            and type(r.get("exe_size")) is int and 0 < r["exe_size"] <= 200*1024*1024, "EXE receipt")
    return r

def verify_package(root, r):
    names = {p.name for p in root.iterdir()}
    require(names == {ASSET, ASSET + ".sha256", "agent-lite-candidate.json"}, "single EXE package")
    exe = root / ASSET
    digest = hashlib.sha256(exe.read_bytes()).hexdigest()
    text = (root / (ASSET + ".sha256")).read_text(encoding="utf-8-sig").strip()
    m = json.loads((root / "agent-lite-candidate.json").read_text(encoding="utf-8-sig"))
    require(digest == text == r["exe_sha256"] == m.get("sha256"), "EXE SHA256")
    require(exe.stat().st_size == r["exe_size"] == m.get("size_bytes"), "EXE size")
    require(m.get("schema_version") == 1 and m.get("channel") == "agent-lite"
            and m.get("version") == VERSION and m.get("tag") == TAG
            and m.get("source") == r["source_ci_sha"] and m.get("asset_name") == ASSET
            and m.get("candidate") is True, "candidate manifest provenance")
    with exe.open("rb") as f:
        require(f.read(2) == b"MZ", "Windows EXE")
    m["candidate"] = False
    (root / "agent-lite-latest.json").write_text(json.dumps(m, separators=(",", ":")) + "\n", encoding="utf-8")
    print("E541_EXACT_PORTABLE_PACKAGE_PASS", digest)

def self_test():
    name = "fixture"
    sha = "a" * 40
    run = {"name": name, "head_sha": sha, "event": "pull_request",
           "status": "completed", "conclusion": "success", "head_repository": {"full_name": REPO}}
    jobs = [{"name": "required", "conclusion": "success"}]
    validate_run(run, jobs, name, {"required"}, sha, {"pull_request"})
    for changed in ({**run, "head_sha": "b"*40}, {**run, "conclusion": "failure"},
                    {**run, "event": "push"}):
        try:
            validate_run(changed, jobs, name, {"required"}, sha, {"pull_request"})
        except SystemExit:
            pass
        else:
            raise AssertionError("wrong source/run accepted")
    try:
        validate_run(run, [{"name": "required", "conclusion": "skipped"}], name,
                     {"required"}, sha, {"pull_request"})
    except SystemExit:
        pass
    else:
        raise AssertionError("skipped required check accepted")
    print("E541_RELEASE_GATE_NEGATIVE_FIXTURES_PASS")
    from d173_e542_release_gate import self_test as e542_self_test
    e542_self_test()

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--package", type=Path)
    args = parser.parse_args()
    if args.self_test:
        self_test()
    else:
        receipt = auth()
        if args.package:
            verify_package(args.package, receipt)
        else:
            print("E541_RELEASE_AUTHORIZATION_PASS")
