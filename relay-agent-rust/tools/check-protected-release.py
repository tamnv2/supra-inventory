"""D173 initial Rust release only; no provider or C# channel mutation."""
import json, os, re, subprocess, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
REPO = "tamnv2/supra-inventory"
RECEIPT = "ops/d173-rust-v2-release-authorization.json"
PR = 1006
ACCEPTANCE_POLICY = "D173_E518_HOSTED_RUNNER_INITIAL_RELEASE_V1"
# The exact-source operational run must contain every real hosted evidence job,
# not merely the two summary job names. No skipped required job is accepted.
EXPECTED = {
    "core": (".github/workflows/agent-rust-core-ci.yml", ["core","host","dom-syntax","package-smoke","candidate-evidence"]),
    "authority": (".github/workflows/authority-guard.yml", ["authority"]),
    "continuity": (".github/workflows/project-state-guard.yml", ["continuity"]),
    "isolation": (".github/workflows/d173-d172-isolation.yml", None),
    "operational": (".github/workflows/agent-rust-operational-parity.yml", ["operational-regression","mixed-fleet-regression","resolve-native-evidence","windows-evidence","operational-parity","mixed-fleet"]),
}
def deny(reason):
    raise SystemExit("RUST_PROTECTED_RELEASE_DENIED:" + reason)
def git(*args):
    p = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)
    if p.returncode: deny("GIT_" + args[0])
    return p.stdout.strip()
def api(path):
    p = subprocess.run(["gh", "api", f"repos/{REPO}/{path}"], capture_output=True, text=True)
    if p.returncode: deny("GITHUB_READBACK")
    return json.loads(p.stdout)
def read(path):
    try: return json.loads((ROOT / path).read_text(encoding="utf-8"))
    except (OSError, ValueError): deny("MISSING_OR_INVALID_AUTHORITY")
def sha(x):
    return isinstance(x,str) and re.fullmatch(r"[0-9a-f]{40}",x)
def validate_run(run, source, workflow):
    return (run.get("head_sha")==source and run.get("event")=="pull_request"
            and run.get("conclusion")=="success" and run.get("status")=="completed"
            and run.get("path","").split("@")[0]==workflow)
def validate_jobs(jobs, required):
    rows={j.get("name"):j for j in jobs}
    return all(name in rows and rows[name].get("conclusion")=="success" for name in required)
def check():
    if os.environ.get("GITHUB_REPOSITORY")!=REPO or os.environ.get("GITHUB_REF")!="refs/heads/main": deny("MAIN_ONLY")
    if os.environ.get("GITHUB_EVENT_NAME") not in ("push","workflow_dispatch"): deny("EVENT")
    a=read(RECEIPT)
    s=read("ops/project-state.json").get("d173_rust_v2",{})
    if any(a.get(k)!=v for k,v in {
        "change_id":"D173","source_pr":PR,"target_version":"2.0.0",
        "scope":"RUST_AGENT_HOST_INITIAL_INDEPENDENT_RELEASE_ONLY",
        "owner_release_approved":True,"acceptance_policy":ACCEPTANCE_POLICY,
        "hosted_operational_pass":True,"hosted_mixed_fleet_pass":True,
        "d172_mutation":False,"stable_mutation":False,"legacy_channel_mutation":False}.items()): deny("RELEASE_AUTHORITY")
    if (s.get("owner_release_approved") is not True or s.get("target_version")!="2.0.0"
            or s.get("release_acceptance_policy")!=ACCEPTANCE_POLICY
            or s.get("release_parity_ready") is not True): deny("STATE")
    if not re.search(r"(?m)^const RELEASE_PARITY_READY:bool=true;\s*$",(ROOT/"relay-agent-rust/src/agent_window.rs").read_text(encoding="utf-8")): deny("PARITY_HELD")
    source=a.get("source_ci_sha")
    if not sha(source): deny("SOURCE_PIN")
    main=git("rev-parse","HEAD")
    if main!=os.environ.get("GITHUB_SHA"): deny("MAIN_SHA")
    parents=git("rev-list","--parents","-n","1","HEAD").split()
    if len(parents)!=3: deny("EXACT_TWO_PARENT_MERGE")
    head=parents[2]
    if git("merge-base",source,head)!=source or git("merge-base",parents[1],source)!=parents[1]: deny("SOURCE_ANCESTRY")
    receipt_only={RECEIPT,"ops/change-continuity/D173.json","ops/project-state.json","ops/current-context.json"}
    if set(git("diff","--name-only",source,head).splitlines())-receipt_only: deny("SOURCE_DRIFT_AFTER_CI")
    if git("diff","--name-only",head,main): deny("MERGE_TREE_DRIFT")
    pr=api(f"pulls/{PR}")
    if not pr.get("merged") or pr.get("merge_commit_sha")!=main or pr.get("head",{}).get("sha")!=head or pr.get("base",{}).get("ref")!="main": deny("PR_RECEIPT")
    allowed={
        ".github/workflows/agent-rust-core-ci.yml",".github/workflows/agent-rust-legacy-baseline.yml",
        ".github/workflows/agent-rust-protected-release.yml",".github/workflows/agent-rust-operational-parity.yml",
        "docs/AI_WORKING_CONTRACT.md","docs/OWNER_DECISIONS.md","ops/authority-manifest.json",
        "ops/change-continuity/D173.json","ops/current-context.json","ops/project-scope.json",
        "ops/project-state.json","ops/resource-registry.json",RECEIPT}
    changed=git("diff","--name-only",parents[1],main).splitlines()
    if not changed or any(p not in allowed and not p.startswith("relay-agent-rust/") for p in changed): deny("COMPONENT_SCOPE")
    # E518 replaces the old pre-release full-client/manual evidence criterion
    # with the Owner-approved hosted-runner policy. Other protected gates stay.
    expected=EXPECTED
    # Receipt is committed after source CI; never require a commit to contain its own SHA.
    runs=a.get("required_runs")
    if not isinstance(runs,dict) or set(runs)!=set(expected) or any(type(n) is not int or n<=0 for n in runs.values()) or len(set(runs.values()))!=len(expected): deny("REQUIRED_EVIDENCE")
    final_runs=api(f"actions/runs?head_sha={head}&event=pull_request&per_page=100").get("workflow_runs",[])
    for k,(workflow,jobs) in expected.items():
        n=runs[k]
        run=api(f"actions/runs/{n}")
        if not validate_run(run,source,workflow): deny("EXACT_RUN_"+k)
        if not any(p.get("number")==PR and p.get("base",{}).get("sha")==parents[1] for p in run.get("pull_requests",[])): deny("RUN_PR_BASE_"+k)
        if k in ("authority","continuity","isolation"):
            candidates=[r for r in final_runs if validate_run(r,head,workflow)]
            if not candidates: deny("FINAL_GUARD_"+k)
            n=max(candidates,key=lambda r:r["id"])["id"]
            run=api(f"actions/runs/{n}")
            if not validate_run(run,head,workflow): deny("FINAL_GUARD_RUN_"+k)
            if not any(p.get("number")==PR and p.get("base",{}).get("sha")==parents[1] for p in run.get("pull_requests",[])): deny("FINAL_GUARD_BASE_"+k)
        actual=api(f"actions/runs/{n}/jobs?per_page=100").get("jobs",[])
        if not actual or (jobs is not None and not validate_jobs(actual,jobs)) or any(j.get("conclusion") not in ("success","skipped") for j in actual): deny("JOB_"+k)
        if jobs is None and not any(j.get("conclusion")=="success" for j in actual): deny("ISOLATION_NOT_EXECUTED")
    print("RUST_PROTECTED_RELEASE_GATE_PASS")
if __name__=="__main__":
    check()
