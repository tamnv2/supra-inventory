#!/usr/bin/env python3
"""Compare historical failing contracts with immutable main. Never calls a provider.
A matching failure remains FAIL, not a product or release PASS.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

BASE = "38c75cba7821271f0526685e893653c4acc0dd19"
ROOT = Path.cwd()
COMMANDS = {
    "D173 E192 Agent187 protected release": ["python3", "tools/d173_e192_agent187_release_gate.py", "--preflight"],
    "D173 E278 Agent194 Confirm HA Owner Alert": ["python3", "tools/d173_e278_release_gate.py", "--preflight"],
    "D173 E084 Agent153 Usage/Sidebar safety": ["python3", "tools/d173_e060_vps_usage_guard.py"],
    "D173-E060 VPS Usage Agent Isolation & Regression": ["python3", "tools/d173_e060_vps_usage_guard.py"],
    "D173-E052 Zero-New-Usage and Agent Layout Guard": ["python3", "tools/d173_e052_instrumentation_guard.py"],
    "D169 Agent Web Tab Canary Guard": ["node", "--test", "--test-reporter=tap", "tests/d169-agent-web-tab-canary.test.mjs"],
    "D173 E032 UI Code Only Guard": ["node", "--test", "--test-reporter=tap", "tests/d173-e032-ui-code-only.test.mjs"],
    "D173 E019 official-only source and D172 regression": ["node", "--test", "--test-reporter=tap", "tests/d173-e019-host-sunset.test.mjs", "tests/d170-domain-cutover.test.mjs", "tests/d170-oauth-single-production.test.mjs", "tests/d170-official-client-hosts.test.mjs", "tests/d170-d171-release-parity.test.mjs"],
    "D167 predeploy product verify (no deployment)": ["node", "--test", "--test-reporter=tap", "tests/d167-web-ux-consistency.test.mjs"],
    "D173 E190 Agent native Web Confirm CODE ONLY": ["node", "--test", "--test-reporter=tap", "tests/d173-e190-native-tab-browser.test.mjs", "tests/d173-e192-agent187-roster-overlap.test.mjs"],
    "UI Design Guard": ["python3", "tools/ui_design_guard.py"],
    "D170 Official Client Host Compatibility": ["node", "--test", "--test-reporter=tap", "tests/d170-official-client-hosts.test.mjs", "tests/d170-public-identity.test.mjs", "tests/d170-d171-release-parity.test.mjs"],
}
IMMUTABLE_USAGE = (
    "relay-agent/D173VpsUsage.cs", "relay-agent/D160UiHistory.cs",
    "relay-agent/D173E036Theme.cs", "relay-agent/D173E038Sidebar.cs",
    "relay-agent/D173E069ApprovedUsageUi.cs", "relay-agent/D173DesktopResources.cs",
    "service/src/d173-vps-usage.ts", "web/src/runtime-logger.ts",
    "android/app/src/main/java/cd/cc/supra/inventory/beta/D166UsageAudit.kt",
    "android/app/src/main/java/cd/cc/supra/inventory/beta/InventoryApi.kt",
)
def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()
def signature(command, cwd):
    # No network and no runtime credentials; only the existing source tests.
    env = {k: v for k, v in os.environ.items() if k in
           ("PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TEMP", "TMP", "LANG", "TZ")}
    env["GITHUB_EVENT_NAME"] = "pull_request"
    env["GITHUB_HEAD_REF"] = os.environ.get("GITHUB_HEAD_REF", "feat/d173-e541-agent-lite")
    # Candidate-only source guard requires the real PR event and exact tree.
    # Do not synthesize an event, and never copy credentials into diagnostics.
    if cwd == ROOT:
        for key in ("GITHUB_EVENT_PATH", "GITHUB_REPOSITORY"):
            if key in os.environ:
                env[key] = os.environ[key]
    p = subprocess.run(command, cwd=cwd, env=env, text=True,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=90)
    output = p.stdout.replace(str(cwd), "<TREE>")
    # Compare exact test names, assertion locations and expected denial codes.
    # Do not emit raw source diffs or exception payloads into the public log.
    if command[0] == "node":
        names = re.findall(r"^not ok \d+ - (.+)$", output, re.M)
        locations = re.findall(r"^\s*location: ['\"](?:<TREE>/)?([^'\"]+)['\"]", output, re.M)
        assertion = re.findall(r"^\s*at (?:.*?\()?((?:file://)?<TREE>/tests/[^\s)]+)", output, re.M)
        missing = re.findall(r"ENOENT: no such file or directory, open '([^']+)'", output)
        totals = re.findall(r"^# (?:tests|pass|fail|skipped|todo) \d+$", output, re.M)
        result = {"status": p.returncode, "failed_tests": names, "locations": locations,
                  "assertions": assertion, "missing": missing, "totals": totals}
        if p.returncode and not names:
            result["unclassified"] = True
    else:
        denied = re.findall(r"^(D173_[A-Z0-9_]+_DENIED:[A-Z0-9_]+|UI_DESIGN_GUARD_FAIL: .+)$", output, re.M)
        locations = re.findall(r'File "<TREE>/([^"]+)", line (\d+)', output)
        errors = re.findall(r"^(?:AssertionError|[A-Za-z]+Error)(?::[^\n]*)?$", output, re.M)
        result = {"status": p.returncode, "denials": denied, "locations": locations, "errors": errors}
        if p.returncode and not (denied or (locations and errors)):
            result["unclassified"] = True
    return result

def main():
    head = git("rev-parse", "HEAD")
    base_sha = BASE
    if os.environ.get("GITHUB_HEAD_REF") == "feat/d173-e541-lite-field-ui":
        pr = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))["pull_request"]
        base_sha = "f6a140d0721da32dacb706f88d04a9a03bbfccb8"
        if (pr["number"] != 1018 or pr["base"]["sha"] != base_sha
                or pr["head"]["sha"] != head
                or pr["head"]["repo"]["full_name"] != "tamnv2/supra-inventory"):
            raise SystemExit("E542 exact baseline review denied")
    if git("merge-base", base_sha, head) != base_sha:
        raise SystemExit("E541 immutable base mismatch")
    evidence = {"source_sha": head, "base_sha": base_sha, "results": {}, "usage_source_unchanged": False}
    with tempfile.TemporaryDirectory() as d:
        base = Path(d) / "base"
        git("worktree", "add", "--detach", str(base), base_sha)
        try:
            # Dependencies are only reused when the source package is identical.
            if (ROOT / "service/node_modules").is_dir():
                for name in ("service/package.json",):
                    if (ROOT/name).read_bytes() != (base/name).read_bytes():
                        raise SystemExit("E541 service dependency definition changed")
                (base/"service/node_modules").symlink_to(ROOT/"service/node_modules", target_is_directory=True)
            for name, command in COMMANDS.items():
                old, new = signature(command, base), signature(command, ROOT)
                matched = bool(old["status"]) and old == new and not old.get("unclassified")
                evidence["results"][name] = {"baseline": old, "candidate": new, "same_failure_signature": matched}
                print("E541_LEGACY_REVIEW", name, "INHERITED_FAIL" if matched else
                      ("BOTH_PASS" if old["status"] == new["status"] == 0 else "REVIEW_REQUIRED"))
            # E086/E055 prior exact source/test evidence: no duplicate test run.
            paths = ("service/src/operational-v2-core.ts", "tools/d173_e055_usage_regression.py")
            same = all((ROOT/p).read_bytes() == (base/p).read_bytes() for p in paths)
            evidence["results"]["D173 E086 Worker Hibernation Regression / D172"] = {
                "same_failure_signature": same, "prior_exact_failure": "E055 RECENT_RESULTS_COUNT assertion",
                "source_hashes": {p: hashlib.sha256((ROOT/p).read_bytes()).hexdigest() for p in paths}}
            if base_sha != BASE:
                # E542 changed release workflow paths can re-trigger E086.
                # Repeat its actual failing command on the current immutable base,
                # rather than reuse an E541-era source-only classification.
                command = ["python3", "tools/d173_e055_usage_regression.py"]
                old, new = signature(command, base), signature(command, ROOT)
                result = evidence["results"]["D173 E086 Worker Hibernation Regression / D172"]
                result.update({"baseline": old, "candidate": new,
                               "same_failure_signature": same and bool(old["status"])
                               and old == new and not old.get("unclassified")})
                print("E542_E086_EXACT_BASE_REVIEW", "INHERITED_FAIL" if result["same_failure_signature"] else "REVIEW_REQUIRED")
            # E149 contains an explicit finite historical version allowlist.
            workflow = ".github/workflows/verify-d173-e149-agent170.yml"
            source = (ROOT/workflow).read_text()
            versions = set(re.findall(r'\[ "\$version" = "(\d+)" \]', source))
            same = ((ROOT/workflow).read_bytes() == (base/workflow).read_bytes()
                    and "Unapproved version for E149/E152" in source
                    and versions and all((t/"relay-agent/VERSION").read_text().strip() not in versions
                                         for t in (ROOT,base)))
            evidence["results"]["D173 E149 Agent170 CODE ONLY Activity Web Tab D172 Guard"] = {
                "same_failure_signature": bool(same), "historical_version_allowlist": sorted(versions)}
            same_usage = all((ROOT/p).read_bytes() == (base/p).read_bytes() for p in IMMUTABLE_USAGE)
            def usage_route(t):
                text = (t/"service/src/index.ts").read_text()
                start = text.index('if (request.method === "GET" && url.pathname === "/api/agent/vps-usage")')
                end = text.index('if (request.method === "POST" && url.pathname === "/api/agent/d166/usage")', start)
                return text[start:end]
            evidence["usage_source_unchanged"] = same_usage and usage_route(ROOT) == usage_route(base)
        finally:
            git("worktree", "remove", "--force", str(base))
    # This is evidence only. A separate release review must reconcile actual CI
    # failed job/step results, and required checks cannot be excluded.
    Path("e541-baseline-review.json").write_text(json.dumps(evidence, indent=2)+"\n")
    print("E541_BASELINE_REVIEW_EVIDENCE_WRITTEN", sum(
        item["same_failure_signature"] for item in evidence["results"].values()), "/", len(evidence["results"]))
if __name__ == "__main__":
    main()
