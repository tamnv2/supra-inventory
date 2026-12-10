"""D173 initial Rust release only; no provider or C# channel mutation."""
import json, os, re, subprocess, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
REPO = "tamnv2/supra-inventory"
RECEIPT = "ops/d173-rust-v2-release-authorization.json"
PR = 1006
HOTFIX_BRANCH = "fix/d173-post-merge-provenance"
GATE_PATH = "relay-agent-rust/tools/check-protected-release.py"
PACKAGE_PATH = "relay-agent-rust/tools/stage-signed-package.ps1"
PACKAGE_BRANCH = "fix/d173-rust-release-package-crlf"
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
def ancestor(old, new):
    # A non-ancestor and a git error both fail closed.
    return bool(sha(old) and sha(new) and subprocess.run(
        ["git", "merge-base", "--is-ancestor", old, new], cwd=ROOT,
        capture_output=True).returncode == 0)
def names(old, new, *paths):
    return set(git("diff", "--no-renames", "--name-only", old, new, "--", *paths).splitlines())
def merged_pr(pr, number, merge, head, base, branch):
    h, b = pr.get("head", {}), pr.get("base", {})
    return (pr.get("number")==number and pr.get("merged") is True
            and pr.get("state")=="closed" and pr.get("merge_commit_sha")==merge
            and h.get("sha")==head and h.get("ref")==branch
            and (h.get("repo") or {}).get("full_name")==REPO
            and b.get("ref")=="main" and b.get("sha")==base
            and (b.get("repo") or {}).get("full_name")==REPO
            and git("rev-list","--parents","-n","1",merge).split()==[merge,base,head]
            and ancestor(base,head) and ancestor(head,merge)
            and not names(head,merge))
def run_provenance(run, pr, base, main):
    h=pr.get("head", {})
    merge=pr.get("merge_commit_sha")
    run_sha=run.get("head_sha")
    # The fallback is only for an explicitly empty array on an already
    # validated merged PR. Nonempty contradictory metadata is never ignored.
    if not (pr.get("merged") is True and run.get("event")=="pull_request"
            and run.get("head_branch")==h.get("ref")
            and (run.get("repository") or {}).get("full_name")==REPO
            and (run.get("head_repository") or {}).get("full_name")==REPO
            and ancestor(base,run_sha) and ancestor(run_sha,h.get("sha"))
            and ancestor(run_sha,merge) and ancestor(merge,main)):
        return False
    links=run.get("pull_requests")
    if not isinstance(links,list):
        return False
    if links:
        return any(p.get("number")==pr.get("number") and p.get("base",{}).get("sha")==base for p in links)
    # GitHub drops association metadata after closure. The exact SHA,
    # same-repo branch, immutable two-parent merge and live PR receipt above
    # replace that association only; never weaken workflow or job checks.
    return True
def check_run_jobs(n, key, workflow, jobs, source, pr, base, main):
    run=api(f"actions/runs/{n}")
    if run.get("id")!=n or not validate_run(run,source,workflow): deny("EXACT_RUN_"+key)
    if not run_provenance(run,pr,base,main): deny("RUN_PR_BASE_"+key)
    actual=api(f"actions/runs/{n}/jobs?per_page=100").get("jobs",[])
    if not actual or (jobs is not None and not validate_jobs(actual,jobs)) or any(j.get("conclusion") not in ("success","skipped") for j in actual): deny("JOB_"+key)
    if jobs is None and not any(j.get("conclusion")=="success" for j in actual): deny("ISOLATION_NOT_EXECUTED_"+key)
def check_final_guards(head, pr, base, main, prefix, pinned=None):
    rows=api(f"actions/runs?head_sha={head}&event=pull_request&per_page=100").get("workflow_runs",[])
    for key in ("authority","continuity","isolation"):
        workflow,jobs=EXPECTED[key]
        candidates=[r for r in rows if validate_run(r,head,workflow)]
        if not candidates: deny(prefix+"_GUARD_"+key)
        n=max(candidates,key=lambda r:r["id"])["id"]
        if pinned is not None and n!=pinned.get(key): deny(prefix+"_GUARD_PIN_"+key)
        check_run_jobs(n,prefix+"_"+key,workflow,jobs,head,pr,base,main)
def check_package_ci(head, pr, base, main):
    # The Windows hosted component acceptance jobs are scoped by the existing
    # workflow to PR1006. Preserve those exact E520 receipts; additionally
    # require exact native 5/5, both regression lanes and all final guards for
    # the release-tool-only E523 repair. Do not change the workflow.
    rows=api(f"actions/runs?head_sha={head}&event=pull_request&per_page=100").get("workflow_runs",[])
    for key, required in (("core",EXPECTED["core"][1]),
                          ("operational",["operational-regression","mixed-fleet-regression"])):
        workflow=EXPECTED[key][0]
        candidates=[r for r in rows if validate_run(r,head,workflow)]
        if not candidates: deny("PACKAGE_CI_"+key)
        check_run_jobs(max(candidates,key=lambda r:r["id"])["id"],
                       "PACKAGE_"+key,workflow,required,head,pr,base,main)
    check_final_guards(head,pr,base,main,"PACKAGE")
def validate_jobs(jobs, required):
    rows={j.get("name"):j for j in jobs}
    return all(name in rows and rows[name].get("conclusion")=="success" for name in required)
def check_201(a,s):
    policy="D173_RUST_201_FULL_PARITY_AND_SIGNED_OTA_V1"
    flags=("release_ready","operational_parity_pass","mixed_fleet_pass","native_visual_parity_pass","ota_200_to_201_pass")
    if any(a.get(k) is not True for k in flags): deny("201_FULL_PARITY_OR_OTA_HELD")
    if any(a.get(k)!=v for k,v in {"change_id":"D173","source_pr":1013,"target_version":"2.0.1",
            "scope":"RUST_AGENT_HOST_SUBSEQUENT_INDEPENDENT_RELEASE_ONLY","owner_release_approved":True,
            "acceptance_policy":policy,"d172_mutation":False,"stable_mutation":False,"legacy_channel_mutation":False}.items()): deny("201_AUTHORITY")
    if any(s.get(k)!=v for k,v in {"target_version":"2.0.1","owner_release_approved":True,
            "release_acceptance_policy":policy,"release_parity_ready":True,"full_operational_parity_verified":True,
            "full_mixed_fleet_verified":True}.items()): deny("201_STATE")
    if not re.search(r"(?m)^const RELEASE_PARITY_READY:bool=true;\s*$",(ROOT/"relay-agent-rust/src/agent_window.rs").read_text(encoding="utf-8")): deny("201_PARITY_HELD")
    main=git("rev-parse","HEAD")
    if main!=os.environ.get("GITHUB_SHA"): deny("201_MAIN_SHA")
    pr=api("pulls/1013");head=pr.get("head",{}).get("sha");merge=pr.get("merge_commit_sha")
    if not sha(head) or merge!=main: deny("201_EXACT_MERGE")
    parents=git("rev-list","--parents","-n","1",main).split()
    if len(parents)!=3: deny("201_TWO_PARENT_MERGE")
    base=parents[1]
    if base!="424a5e258ed60a642fbc1a5b65c3a933073106bb" or not merged_pr(pr,1013,main,head,base,"release/d173-rust-v2.0.1"): deny("201_PR_RECEIPT")
    source=a.get("source_ci_sha")
    if not sha(source) or not ancestor(base,source) or not ancestor(source,head): deny("201_SOURCE_ANCESTRY")
    receipt_only={RECEIPT,"ops/change-continuity/D173.json","ops/project-state.json","ops/current-context.json"}
    if names(source,head)-receipt_only: deny("201_SOURCE_DRIFT")
    allowed=receipt_only|{"ops/authority-manifest.json",".github/workflows/agent-rust-core-ci.yml",
        ".github/workflows/agent-rust-operational-parity.yml",".github/workflows/agent-rust-protected-release.yml"}
    if any(p not in allowed and not p.startswith("relay-agent-rust/") for p in names(base,main)): deny("201_COMPONENT_SCOPE")
    runs=a.get("required_runs")
    if not isinstance(runs,dict) or set(runs)!=set(EXPECTED) or any(type(n) is not int or n<=0 for n in runs.values()) or len(set(runs.values()))!=len(EXPECTED): deny("201_REQUIRED_EVIDENCE")
    for k,(workflow,jobs) in EXPECTED.items():
        check_run_jobs(runs[k],k,workflow,jobs,source,pr,base,main)
    check_final_guards(head,pr,base,main,"201_FINAL")
    print("RUST_201_PROTECTED_RELEASE_GATE_PASS")

def check():
    if os.environ.get("GITHUB_REPOSITORY")!=REPO or os.environ.get("GITHUB_REF")!="refs/heads/main": deny("MAIN_ONLY")
    if os.environ.get("GITHUB_EVENT_NAME") not in ("push","workflow_dispatch"): deny("EVENT")
    a=read(RECEIPT)
    s=read("ops/project-state.json").get("d173_rust_v2",{})
    if a.get("target_version")=="2.0.1": return check_201(a,s)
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
    pr=api(f"pulls/{PR}")
    original=pr.get("merge_commit_sha")
    head=pr.get("head",{}).get("sha")
    if not sha(original) or not sha(head): deny("PR_RECEIPT")
    parents=git("rev-list","--parents","-n","1",original).split()
    if len(parents)!=3 or not merged_pr(pr,PR,original,head,parents[1],pr.get("head",{}).get("ref")): deny("PR_RECEIPT")
    base=parents[1]
    if not (ancestor(base,source) and ancestor(source,head) and ancestor(original,main)): deny("SOURCE_ANCESTRY")
    receipt_only={RECEIPT,"ops/change-continuity/D173.json","ops/project-state.json","ops/current-context.json"}
    if names(source,head)-receipt_only: deny("SOURCE_DRIFT_AFTER_CI")
    recovery=a.get("post_merge_recovery")
    package=a.get("package_recovery")
    hotfix=None
    package_pr=None
    recovery_main=main
    if package is not None:
        # A single additional, explicitly bounded packaging repair following
        # the already verified E522 merge; no arbitrary descendant allowance.
        recovery_main="2d468cfb6af5a98aa83106cba4542c99961196e6"
        if package!={"checkpoint":"D173-E523","previous_merge":recovery_main,
                     "branch":PACKAGE_BRANCH,"failed_run":48478784173,
                     "failed_attempt":2,"failed_job":148926580369}:
            deny("PACKAGE_RECOVERY_AUTHORITY")
        if not ancestor(recovery_main,main) or recovery_main==main:
            deny("PACKAGE_RECOVERY_ANCESTRY")
        prior_receipt=json.loads(git("show",recovery_main+":"+RECEIPT))
        if {k:v for k,v in a.items() if k!="package_recovery"}!=prior_receipt:
            deny("PACKAGE_RECEIPT_DRIFT")
        pp=git("rev-list","--parents","-n","1",main).split()
        if len(pp)!=3 or pp[1]!=recovery_main: deny("PACKAGE_TWO_PARENT_MERGE")
        package_head=pp[2]
        if git("rev-list","--parents","-n","1",package_head).split()!=[package_head,recovery_main]:
            deny("PACKAGE_SINGLE_COMMIT")
        linked=api(f"commits/{main}/pulls")
        matches=[p for p in linked if p.get("merge_commit_sha")==main and p.get("head",{}).get("ref")==PACKAGE_BRANCH]
        if len(matches)!=1: deny("PACKAGE_PR_LINK")
        package_pr=api(f"pulls/{matches[0]['number']}")
        if not merged_pr(package_pr,matches[0]["number"],main,package_head,recovery_main,PACKAGE_BRANCH):
            deny("PACKAGE_PR_RECEIPT")
        if names(recovery_main,main)!=(receipt_only|{GATE_PATH,PACKAGE_PATH}):
            deny("PACKAGE_SCOPE")
    if recovery_main==original:
        if recovery is not None: deny("UNMERGED_RECOVERY")
    else:
        # Only the single Owner-authorized E522 recovery may follow #1006.
        if recovery!={"checkpoint":"D173-E522","original_merge":original,
                     "hotfix_branch":HOTFIX_BRANCH,"final_guard_runs":{
                         "authority":48477840288,"continuity":48477840457,"isolation":48477840360}}:
            deny("RECOVERY_AUTHORITY")
        original_receipt=json.loads(git("show",original+":"+RECEIPT))
        if {k:v for k,v in a.items() if k not in ("post_merge_recovery","package_recovery")}!=original_receipt:
            deny("ORIGINAL_RECEIPT_DRIFT")
        mp=git("rev-list","--parents","-n","1",recovery_main).split()
        if len(mp)!=3 or mp[1]!=original: deny("RECOVERY_TWO_PARENT_MERGE")
        hot_head=mp[2]
        if git("rev-list","--parents","-n","1",hot_head).split()!=[hot_head,original]:
            deny("RECOVERY_SINGLE_COMMIT")
        linked=api(f"commits/{recovery_main}/pulls")
        matches=[p for p in linked if p.get("merge_commit_sha")==recovery_main and p.get("head",{}).get("ref")==HOTFIX_BRANCH]
        if len(matches)!=1: deny("RECOVERY_PR_LINK")
        hotfix=api(f"pulls/{matches[0]['number']}")
        if not merged_pr(hotfix,matches[0]["number"],recovery_main,hot_head,original,HOTFIX_BRANCH):
            deny("RECOVERY_PR_RECEIPT")
        if names(original,recovery_main)!=(receipt_only|{GATE_PATH}): deny("RECOVERY_SCOPE")
    # The only permitted application-tree difference is this gate itself.
    # Packaging, runtime, tests, workflows and all unrelated paths stay exact.
    allowed_tool_drift=({GATE_PATH} if hotfix else set())|({PACKAGE_PATH} if package_pr else set())
    if names(source,main,"relay-agent-rust/")-allowed_tool_drift:
        deny("SOURCE_DRIFT_AFTER_CI")
    allowed={
        ".github/workflows/agent-rust-core-ci.yml",".github/workflows/agent-rust-legacy-baseline.yml",
        ".github/workflows/agent-rust-protected-release.yml",".github/workflows/agent-rust-operational-parity.yml",
        "docs/AI_WORKING_CONTRACT.md","docs/OWNER_DECISIONS.md","ops/authority-manifest.json",
        "ops/change-continuity/D173.json","ops/current-context.json","ops/project-scope.json",
        "ops/project-state.json","ops/resource-registry.json",RECEIPT}
    changed=names(base,original)
    if not changed or any(p not in allowed and not p.startswith("relay-agent-rust/") for p in changed): deny("COMPONENT_SCOPE")
    # E518 replaces the old pre-release full-client/manual evidence criterion
    # with the Owner-approved hosted-runner policy. Other protected gates stay.
    expected=EXPECTED
    # Receipt is committed after source CI; never require a commit to contain its own SHA.
    runs=a.get("required_runs")
    if not isinstance(runs,dict) or set(runs)!=set(expected) or any(type(n) is not int or n<=0 for n in runs.values()) or len(set(runs.values()))!=len(expected): deny("REQUIRED_EVIDENCE")
    for k,(workflow,jobs) in expected.items():
        check_run_jobs(runs[k],k,workflow,jobs,source,pr,base,main)
    check_final_guards(head,pr,base,main,"FINAL",recovery["final_guard_runs"] if recovery else None)
    if hotfix is not None:
        check_final_guards(hotfix["head"]["sha"],hotfix,original,main,"RECOVERY")
    if package_pr is not None:
        check_package_ci(package_pr["head"]["sha"],package_pr,recovery_main,main)
    print("RUST_PROTECTED_RELEASE_GATE_PASS")
if __name__=="__main__":
    check()
