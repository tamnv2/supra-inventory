"""CI-only isolation. Never grants release, field or Owner acceptance."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BASE = "ee191ae56bc876d82b8215bace10a9b1ff0e3e4c"
REPO = "tamnv2/supra-inventory"
CI = set([".github/workflows/deploy-beta.yml",".github/workflows/verify-relay-agent.yml",".github/workflows/verify-d171-agent-code-only.yml",".github/workflows/ui-design-guard.yml",".github/workflows/d170-official-client-guards.yml",".github/workflows/verify-d167-product.yml",".github/workflows/pda-manager-relay-ci.yml",".github/workflows/d173-e278-agent194-confirm.yml",".github/workflows/d173-e019-source-ci.yml",".github/workflows/ci-scope-v1.yml","tools/ci_scope_v1.py","tests/test_ci_scope_v1.py","ops/project-state.json",".github/workflows/d173-e055-usage.yml",".github/workflows/d173-e175-source.yml",".github/workflows/d173-e126-badge-ci.yml"])
PDA = {"service/src/pda-manager-relay.ts", "service/tests/pda-manager-relay.test.mjs"}
STATE = {"baseline": BASE, "scope": "CI_ONLY_NO_RELEASE_GRANT", "web": "3.3.23",
         "android_version_code": 128, "agent": 197, "owner_attested_stable": True,
         "ci": "PENDING", "field_pass": False, "owner_pass": False,
         "production_deployed": False, "ota": "UNCHANGED_OPTIONAL", "d172": "INDEPENDENT_HOLD"}

def git(*args, cwd=ROOT):
    return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()

def require(ok, msg):
    if not ok:
        raise SystemExit("CI_V1_DENIED: " + msg)

def allowed_delta(paths, previous, current, allow_pda=True):
    return (bool(paths) and paths <= CI | (PDA if allow_pda else set())
            and current.pop("ci_scope_v1", None) == STATE
            and previous == current)

def scope():
    # PR merge checkout or exact head; push must be protected main. No dispatch.
    event = os.environ.get("GITHUB_EVENT_NAME")
    if os.environ.get("GITHUB_REPOSITORY") != REPO or event not in ("pull_request", "push"):
        return False
    data = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    head = git("rev-parse", "HEAD")
    if event == "pull_request":
        pr = data["pull_request"]
        if pr["base"]["ref"] != "main" or any(pr[k]["repo"]["full_name"] != REPO for k in ("head", "base")):
            return False
        if head != pr["head"]["sha"]:
            if git("rev-parse", "HEAD^1") != pr["base"]["sha"] or git("rev-parse", "HEAD^2") != pr["head"]["sha"]:
                return False
    elif data["ref"] != "refs/heads/main" or data["after"] != head:
        return False
    if git("merge-base", BASE, head) != BASE:
        return False
    paths = set(git("diff", "--no-renames", "--name-only", BASE, head).splitlines())
    return allowed_delta(paths, json.loads(git("show", BASE+":ops/project-state.json")),
                         json.loads((ROOT/"ops/project-state.json").read_text()))

COMMANDS = {
    "UI Design": (["python3", "tools/ui_design_guard.py"], "UI_DESIGN_GUARD_FAIL: agent_d137_weighted_left_regions, agent_d130_live_resource_clock, web_d122_shift_operations, web_d059_corporate_header, web_legacy_dashboard_composition, web_d063_merged_workspaces, web_d068_clean_log_summary, web_d107_richer_reporting"),
    "Web operational": (["python3", "tools/web_operational_regression.py"], "WEB_OPERATIONAL_REGRESSION_FAIL: missing trend surface: dashboardData?.timeline"),
    "Android operational": (["python3", "tools/android_operational_regression.py"], "ANDROID_OPERATIONAL_REGRESSION_FAIL: missing E179 upper half: overview.RowStyles[0].Height = 50F"),
    "D167": (["node", "--test", "--test-reporter=tap", "tests/d167-web-ux-consistency.test.mjs"], "Owner NOT PASS: SLA three compact steps and two policy columns"),
    "D170": (["node", "--test", "--test-reporter=tap", "tests/d170-official-client-hosts.test.mjs", "tests/d170-public-identity.test.mjs", "tests/d170-d171-release-parity.test.mjs"], "v139 release compares Firestore Rules to the actual pre-Phase3A source, never to stale D169"),
    "E019": (["node", "--test", "--test-reporter=tap", "tests/d173-e019-host-sunset.test.mjs", "tests/d170-domain-cutover.test.mjs", "tests/d170-oauth-single-production.test.mjs", "tests/d170-official-client-hosts.test.mjs", "tests/d170-d171-release-parity.test.mjs"], "v139 release compares Firestore Rules to the actual pre-Phase3A source, never to stale D169"),
}
def normalize(raw, cwd):
    raw = raw.replace(str(cwd), "<TREE>")
    raw = re.sub(r"(?m)^[ \t]*(?:duration_ms:|# duration_ms) .*\n?", "", raw)
    return re.sub(r"(?m)^\(node:\d+\)", "(node:<PID>)", raw)

def inherited(old, new, marker, node):
    if old != new or new[0] != 1:
        return False
    if node:
        failures = re.findall(r"^not ok \d+ - (.+)$", new[1], re.M)
        # Exactly one known failing test, not an execution/import error.
        return len(failures) == 1 and marker in failures[0] and "# fail 1" in new[1]
    return [line for line in new[1].splitlines() if "_FAIL:" in line] == [marker]

def run(command, cwd):
    p = subprocess.run(command, cwd=cwd, text=True, stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT, timeout=180)
    print(p.stdout, flush=True)
    return p.returncode, normalize(p.stdout, cwd)

def compare(name):
    command, marker = COMMANDS[name]
    new = run(command, ROOT)
    if new[0] == 0:
        return
    require(scope(), "historical comparison outside isolated source scope")
    with tempfile.TemporaryDirectory() as temp:
        base = Path(temp)/"base"
        git("worktree", "add", "--detach", str(base), BASE)
        try:
            old = run(command, base)
        finally:
            git("worktree", "remove", "--force", str(base))
    require(inherited(old, new, marker, command[0] == "node"), "new or changed failure: "+name)
    print("CI_V1_INHERITED_FAILURE_NOT_PRODUCT_PASS:", name)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["scope", "compare", "push-route", "evidence"])
    parser.add_argument("name", nargs="?")
    args = parser.parse_args()
    if args.mode == "compare":
        compare(args.name)
    elif args.mode == "push-route":
        require(os.environ.get("GITHUB_EVENT_NAME") == "push", "push only")
        # A negative scope decision must not bypass the existing release gate.
        result = scope()
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            output.write("code_only="+str(result).lower()+"\n")
        print("CI_V1_SOURCE_ONLY_NO_DEPLOY" if result else "CI_V1_ORIGINAL_RELEASE_GATE_REQUIRED")
    else:
        require(scope(), "unreviewed paths, state or checkout")
        if args.mode == "evidence":
            Path("pda-manager-source-review.json").write_text(json.dumps({
                "baseline": BASE, "head": git("rev-parse", "HEAD"),
                "source_scope_only": True, "production_authorized": False,
                "field_pass": False, "owner_pass": False}, indent=2)+"\n")
        print("CI_V1_ISOLATION_ONLY_NO_RELEASE_PERMISSION")

if __name__ == "__main__":
    main()
