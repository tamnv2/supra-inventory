#!/usr/bin/env python3
"""D173-E543 protected Agent197 only. Fail closed on any missing CI review."""
import json
import os
from pathlib import Path
from d173_e541_lite_release_gate import api, git, validate_run, valid_sha
from d173_e543_source_review import REPO, BASE, BRANCH, ALLOWED, require

MARKER = "D173-E543_AGENT197_RELEASE:"
REQUIRED = {
    "D173 E543 Agent Search Recovery Source CI": {"incident-regression", "native", "baseline-review"},
    "Repo Authority Guard": {"authority"},
    "Project State Guard": {"continuity"},
    "D173 D172 Business Isolation Guard": set(),
    "D173 E175 Unified Network, Logs and Agent Overview": {"source-and-d172", "agent-native", "android-native", "firestore-rules-emulator"},
    "D173 E541 Agent Lite Windows candidate": {"native-lite", "native-agent196"},
    "D173 E541 Agent Lite scoped authentication": {"scoped-auth", "rtdb-security", "firestore-transaction-integration", "historical-failure-evidence"},
}
def authorize():
    require(os.environ.get("GITHUB_REPOSITORY") == REPO and os.environ.get("GITHUB_REF") == "refs/heads/main" and
            os.environ.get("GITHUB_EVENT_NAME") == "push", "protected main push")
    head = git("rev-parse", "HEAD")
    require(head == os.environ.get("GITHUB_SHA") and git("show", "-s", "--format=%s", head).startswith(MARKER), "exact protected merge marker")
    state = json.loads(Path("ops/project-state.json").read_text(encoding="utf-8"))["d173_e543_agent197"]
    require(state["checkpoint"] == "D173-E543" and state["pr"] == 1033 and state["branch"] == BRANCH and
            state["base_sha"] == BASE and state["target_version"] == 197 and
            state["owner_code_approved"] is True and state["owner_release_approved"] is True and
            state["release_pass"] is False, "Owner Agent-only authority")
    pr = api("pulls/1033")
    source = pr.get("head", {}).get("sha")
    require(valid_sha(source) and pr.get("merged") is True and pr.get("merge_commit_sha") == head and
            pr["base"]["ref"] == "main" and pr["base"]["repo"]["full_name"] == REPO and
            pr["head"]["ref"] == BRANCH and pr["head"]["repo"]["full_name"] == REPO, "exact PR merge")
    require(git("rev-list", "--parents", "-n", "1", head).split() == [head, BASE, source] and
            git("rev-parse", source+"^{tree}") == git("rev-parse", head+"^{tree}"), "two-parent exact source tree")
    require(set(git("diff", "--name-only", BASE, head).splitlines()) <= ALLOWED and
            Path("relay-agent/VERSION").read_text(encoding="utf-8").strip() == "197" and
            "AgentBuild = 197;" in Path("relay-agent/AgentConfig.cs").read_text(encoding="utf-8") and
            "0.197.0.0" in Path("relay-agent/SupraInventoryRelayAgent.csproj").read_text(encoding="utf-8") and
            "RequiredHostBuild = 14;" in Path("relay-agent/AgentBrowserBundle.cs").read_text(encoding="utf-8"), "scope/version pin")
    data = api("actions/runs?head_sha="+source+"&event=pull_request&per_page=100")
    runs = data.get("workflow_runs", [])
    require(0 < len(runs) < 100 and data.get("total_count") == len(runs) and
            all(r.get("status") == "completed" for r in runs), "complete exact CI")
    for name, expected in REQUIRED.items():
        found = [r for r in runs if r.get("name") == name]
        require(len(found) == 1, "missing or ambiguous workflow "+name)
        run = found[0]
        jobs = api("actions/runs/"+str(run["id"])+"/jobs?per_page=100")
        require(jobs.get("total_count") == len(jobs.get("jobs", [])), "job pagination")
        validate_run(run, jobs["jobs"], name, expected, source, {"pull_request"})
    failures = {r["name"]: r["id"] for r in runs if r.get("conclusion") not in ("success", "skipped", "neutral")}
    if failures:
        # Diagnostic comparison alone is not permission. A separate reviewed
        # immutable source receipt must cover every actual failed workflow.
        review = state.get("release_failure_review", {})
        reviewed = review.get("source_sha")
        require(valid_sha(reviewed) and review.get("verified") is True and
                review.get("required_checks_excluded") is False and review.get("base_sha") == BASE,
                "unreviewed exact nonpassing workflows")
        # A receipt may be committed later, but only metadata may differ;
        # never reuse review across changes to test, gate or runtime source.
        metadata = {"ops/project-state.json", "ops/current-context.json", "ops/change-continuity/D173.json"}
        require(git("merge-base", reviewed, source) == reviewed and
                set(git("diff", "--name-only", reviewed, source).splitlines()) <= metadata,
                "review source drift")
        old = api("actions/runs?head_sha="+reviewed+"&event=pull_request&per_page=100")
        rr = old.get("workflow_runs", [])
        require(old.get("total_count") == len(rr) and all(r.get("status") == "completed" for r in rr),
                "review CI incomplete")
        historical = {r["name"]:r["id"] for r in rr if r.get("conclusion") not in ("success","skipped","neutral")}
        require(historical == review.get("nonblocking_run_ids") and set(historical) == set(failures)
                and not (set(failures) & set(REQUIRED)), "review failure set mismatch")
        # Check matching failed job/step identities on the reviewed and exact
        # final HEAD; unexpected failures remain blocking.
        for name, rid in failures.items():
            def failed_jobs(run_id):
                j = api("actions/runs/"+str(run_id)+"/jobs?per_page=100")
                require(j.get("total_count") == len(j.get("jobs", [])), "review job pagination")
                return {x["name"]: [s["name"] for s in x.get("steps", []) if s.get("conclusion") == "failure"]
                        for x in j["jobs"] if x.get("conclusion") not in ("success","skipped","neutral")}
            require(failed_jobs(rid) == failed_jobs(historical[name]) == review.get("failed_jobs", {}).get(name),
                    "review failed step drift "+name)
    print("E543_PROTECTED_AGENT197_GATE_PASS", source, head)

if __name__ == "__main__":
    authorize()
