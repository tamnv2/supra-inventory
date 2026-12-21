#!/usr/bin/env python3
"""Exact PDA Manager source isolation and independent historical CI comparison.
No provider calls, deployment permission or waiver of existing checks.
"""
import json
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile

BASE = "ed4233d24f37021034b2c64ade46974b64f3ebe8"
ROOT = Path.cwd()
ALLOWED = {
    ".github/workflows/pda-manager-relay-ci.yml",
    "docs/PDA_MANAGER_RELAY_040_CHECKPOINT.md",
    "ops/change-continuity/D173.json",
    "ops/project-state.json",
    "service/src/core.ts",
    "service/src/index.ts",
    "service/src/pda-manager-relay.ts",
    "service/tests/pda-manager-relay.test.mjs",
    "tools/pda_manager_source_review.py",
    "tools/d173_e097_startup_regression.mjs",
    ".github/workflows/d173-e127-source.yml",
    ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    ".github/workflows/deploy-beta.yml",
    "docs/OWNER_DECISIONS.md",
    "ops/pda-manager-relay-release-authorization.json",
    "tools/pda_manager_release_gate.py",
    "tools/d173_e055_usage_regression.py",
    ".github/workflows/d173-e126-badge-ci.yml",
    ".github/workflows/d173-e055-usage.yml",
}
COMMANDS = {
    "E032": ["node","--test","--test-reporter=tap","tests/d173-e032-ui-code-only.test.mjs"],
    "E278": ["python3","tools/d173_e278_release_gate.py","--preflight"],
    "E019": ["node","--test","--test-reporter=tap","tests/d173-e019-host-sunset.test.mjs","tests/d170-domain-cutover.test.mjs","tests/d170-oauth-single-production.test.mjs","tests/d170-official-client-hosts.test.mjs","tests/d170-d171-release-parity.test.mjs"],
    "E190": ["node","--test","--test-reporter=tap","tests/d173-e190-native-tab-browser.test.mjs","tests/d173-e192-agent187-roster-overlap.test.mjs"],
    "UI Design": ["python3","tools/ui_design_guard.py"],
    "D170": ["node","--test","--test-reporter=tap","tests/d170-official-client-hosts.test.mjs","tests/d170-public-identity.test.mjs","tests/d170-d171-release-parity.test.mjs"],
    "E060": ["python3","tools/d173_e060_vps_usage_guard.py"],
    "D167": ["node","--test","--test-reporter=tap","tests/d167-web-ux-consistency.test.mjs"],
}
def git(*args):
    return subprocess.check_output(["git",*args],cwd=ROOT,text=True).strip()
def require(ok,why):
    if not ok: raise SystemExit("PDAM_SOURCE_DENIED: "+why)
def signature(command,cwd):
    env={k:v for k,v in os.environ.items() if k in ("PATH","HOME","LANG","TZ","TMPDIR")}
    env["GITHUB_EVENT_NAME"]="pull_request"
    env["GITHUB_HEAD_REF"]="feat/pda-manager-040-relay"
    p=subprocess.run(command,cwd=cwd,env=env,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=100)
    raw=p.stdout.replace(str(cwd),"<TREE>")
    return {
        "exit":p.returncode,
        "tests":re.findall(r"^not ok \d+ - (.+)$",raw,re.M),
        "totals":re.findall(r"^# (?:tests|pass|fail|skipped|todo) \d+$",raw,re.M),
        "denials":re.findall(r"^(?:D173_[A-Z0-9_]+_DENIED:[A-Z0-9_]+|UI_DESIGN_GUARD_FAIL: .+)$",raw,re.M),
        "assertions":re.findall(r"^\s*at (?:.*?\()?((?:file://)?<TREE>/tests/[^\s)]+)",raw,re.M),
        "errors":re.findall(r"^(?:AssertionError|[A-Za-z]+Error)(?::[^\n]*)?$",raw,re.M),
    }
def verify_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"checkout tree")
    require(git("merge-base",BASE,head)==BASE,"candidate does not contain exact base")
    changed=set(git("diff","--name-only",BASE,head).splitlines())
    require(bool(changed) and changed<=ALLOWED,"unexpected source paths "+repr(sorted(changed-ALLOWED)))
    def old(path):
        return subprocess.check_output(["git","show",BASE+":"+path],cwd=ROOT).decode()
    index=Path("service/src/index.ts").read_text()
    start=index.index("      // PDA Manager has its own narrow authenticated boundary.")
    end=index.index("      const pdaRegistryResponse = await handlePdaRegistryApi",start)
    require(index[:start]+index[end:]==old("service/src/index.ts"),"shared Worker route drift")
    core=Path("service/src/core.ts").read_text().replace('import { handlePdaManagerRelay } from "./pda-manager-relay";\n','',1).replace(
        "    const pdaManagerRelay = await handlePdaManagerRelay(this.state, request);\n    if (pdaManagerRelay) return pdaManagerRelay;\n\n","",1)
    require(core==old("service/src/core.ts"),"shared Core drift")

BASE_042 = "d0d23cd6dd42f2316f8c1ace653741816d4730b8"
ALLOWED_042 = {
    "service/src/index.ts","service/src/pda-manager-relay.ts","service/tests/pda-manager-relay.test.mjs",
    "tools/pda_manager_source_review.py",".github/workflows/pda-manager-relay-ci.yml",
    "ops/project-state.json","ops/change-continuity/D173.json","docs/PDA_MANAGER_RELAY_040_CHECKPOINT.md",
    "tools/d173_e097_startup_regression.mjs",
    ".github/workflows/d173-e127-source.yml",
    ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    ".github/workflows/d173-e126-badge-ci.yml",
    ".github/workflows/d173-e055-usage.yml",
    ".github/workflows/deploy-beta.yml",
    "tools/pda_manager_042_release_gate.py",
    "ops/pda-manager-042-release-authorization.json",
}
def verify_042_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"checkout tree")
    require(git("merge-base",BASE_042,head)==BASE_042,"exact 042 base")
    changed=set(git("diff","--name-only",BASE_042,head).splitlines())
    require(bool(changed) and changed<=ALLOWED_042,"042 scope "+repr(sorted(changed-ALLOWED_042)))
    old=subprocess.check_output(["git","show",BASE_042+":service/src/index.ts"],cwd=ROOT).decode()
    expected=old.replace('if(url.pathname==="/api/pda-manager/setup/redeem"){','if(url.pathname==="/api/pda-manager/setup/redeem"||url.pathname==="/api/pda-manager/setup/request"){',1).replace(
        'return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/setup/redeem",',
        'return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/setup/"+(url.pathname.endsWith("/request")?"request":"redeem"),',1).replace(
        '(employee|register|enroll|sync|ack|limit|policy|return|resolve-conflict|fleet-key|rotate-fleet-key|setup-ticket)',
        '(employee|register|enroll|sync|ack|limit|policy|return|resolve-conflict|fleet-key|rotate-fleet-key|setup-ticket|pending-devices|approve-device)',1)
    require(Path("service/src/index.ts").read_text()==expected,"042 Worker route drift")
    # Exact historical authorization remains denied for the new PR.
    print("PDAM_042_EXACT_SOURCE_PASS (no production authorization)")
BASE_043 = "790c67bab685d3a408ff11710449a212f91f55f3"
BRANCH_043 = "feat/pda-owner-maintenance-contract"
ALLOWED_043 = {
    "service/src/index.ts", "service/src/pda-manager-relay.ts",
    "service/tests/pda-manager-relay.test.mjs",
    ".github/workflows/pda-owner-maintenance-ci.yml",
    ".github/workflows/pda-manager-relay-ci.yml",
    "tools/pda_manager_source_review.py",
    ".github/workflows/d173-e127-source.yml",
    ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    "tools/d173_e097_startup_regression.mjs",
    "docs/PDA_OWNER_MAINTENANCE_CANDIDATE.md",
    "ops/project-state.json", "ops/change-continuity/D173.json",
}
def verify_043_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"043 checkout tree")
    require(git("merge-base",BASE_043,head)==BASE_043,"043 exact base")
    changed=set(git("diff","--name-only",BASE_043,head).splitlines())
    require(bool(changed) and changed<=ALLOWED_043,"043 scope "+repr(sorted(changed-ALLOWED_043)))
    expected=subprocess.check_output(["git","show",BASE_043+":service/src/index.ts"],cwd=ROOT).decode()
    replacements = [
        ("|pending-devices|approve-device)", "|pending-devices|approve-device|maintenance-request|maintenance-status)"),
        ("|conflict-ack|local-policy)", "|conflict-ack|local-policy|maintenance-claim|maintenance-result|maintenance-device-status)"),
        ('          headers.set("x-pdam-actor",operator.user_id);',
         '          if(pdamAdmin[1].startsWith("maintenance-")){\n'
         '            if(privilegedLoginName(operator)!=="tamnv2")return json({error:"OWNER_REQUIRED"},403);\n'
         '            const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token))),x=>x.toString(16).padStart(2,"0")).join("");\n'
         '            headers.set("x-pdam-maintenance-auth",hash);\n'
         '          }\n'
         '          headers.set("x-pdam-actor",operator.user_id);'),
    ]
    for before, after in replacements:
        require(expected.count(before)==1,"043 exact route anchor")
        expected=expected.replace(before,after,1)
    require(Path("service/src/index.ts").read_text()==expected,"043 Worker route drift")
    print("PDAM_043_EXACT_SOURCE_PASS (no production authorization)")

def maintenance_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and
            os.environ.get("GITHUB_EVENT_NAME")=="pull_request","043 PR preflight only")
    p=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(p["number"]==1027 and p["head"]["ref"]==BRANCH_043,"043 exact PR/branch")
    require(p["base"]["ref"]=="main" and p["base"]["sha"]==BASE_043,"043 exact PR base")
    require(all(p[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"043 repository")
    verify_043_scope(p["head"]["sha"])
    print("PDAM_043_PREFLIGHT_PASS__NO_DEPLOY_PERMISSION")

BASE_044 = "d6939bb8f01850f6b85beaf77d07dcecdca99249"
BRANCH_044 = "feat/pda-realtime-lock-contract"
ALLOWED_044 = {
    "service/src/core.ts", "service/src/index.ts", "service/src/pda-manager-relay.ts",
    "service/tests/pda-manager-relay.test.mjs", ".github/workflows/pda-timed-lock-ci.yml",
    ".github/workflows/deploy-beta.yml", "tools/pda_manager_044_release_gate.py",
    ".github/workflows/d173-e126-badge-ci.yml", ".github/workflows/d173-e055-usage.yml", ".github/workflows/d173-d172-isolation.yml",
    "tools/pda_manager_source_review.py", ".github/workflows/pda-manager-relay-ci.yml",
    ".github/workflows/d173-e127-source.yml", ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml", "tools/d173_e097_startup_regression.mjs",
}
def verify_044_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"044 checkout tree")
    require(git("merge-base",BASE_044,head)==BASE_044,"044 exact parent")
    require(git("merge-base",BASE_043,BASE_044)==BASE_043,"043 exact original production base")
    inherited=set(git("diff","--name-only",BASE_043,BASE_044).splitlines())
    require(inherited<=ALLOWED_043,"044 inherited scope "+repr(sorted(inherited-ALLOWED_043)))
    changed=set(git("diff","--name-only",BASE_044,head).splitlines())
    require(bool(changed) and changed<=ALLOWED_044,"044 scope "+repr(sorted(changed-ALLOWED_044)))
    def old(path):
        return subprocess.check_output(["git","show",BASE_044+":"+path],cwd=ROOT).decode()
    index=Path("service/src/index.ts").read_text()
    start=index.index('      if(url.pathname==="/api/pda-manager/events"||url.pathname==="/api/pda/manager/v1/events"){')
    end=index.index('      if(url.pathname==="/api/pda-manager/setup/redeem"||url.pathname==="/api/pda-manager/setup/request"){',start)
    index=index[:start]+index[end:]
    rs=index.index('        if(pdamAuth[1]==="restore"||pdamAuth[1]==="forget"){')
    re=index.index('        if(pdamAuth[1]==="logout"){',rs)
    index=index[:rs]+index[re:]
    index=index.replace("(login|code|logout|restore|forget)","(login|code|logout)",1)
    index=index.replace("let body:{username?:string;password?:string;remember?:boolean}={};","let body:{username?:string;password?:string}={};",1)
    index=index.replace("body:JSON.stringify({remember:body.remember===true})});","body:\"{}\"});",1)
    require(index.replace("|maintenance-status|timed-lock)","|maintenance-status)",1)==old("service/src/index.ts"),"044 shared Worker drift")
    core=Path("service/src/core.ts").read_text()
    hook='    // PDA sockets are notification-only, never enter the unrelated D173 command transport.\n    if(typeof ws.deserializeAttachment==="function"&&(ws.deserializeAttachment() as {pdam?:boolean}|null)?.pdam){try{ws.close(1008,"notification-only");}catch{}return;}\n'
    require(core.count(hook)==1 and core.replace(hook,"",1)==old("service/src/core.ts"),"044 shared Core drift")
    print("PDAM_044_EXACT_STACKED_SOURCE_PASS (no production authorization)")
def realtime_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","044 PR preflight only")
    pr=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(pr["number"]==1028 and pr["head"]["ref"]==BRANCH_044,"044 exact PR/branch")
    require((pr["base"]["ref"],pr["base"]["sha"]) in ((BRANCH_043,BASE_044),("main",BASE_043)),"044 exact stacked or consolidated base")
    require(all(pr[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"044 repository")
    verify_044_scope(pr["head"]["sha"])
    print("PDAM_044_PREFLIGHT_PASS__NO_DEPLOY_PERMISSION")

BASE_UNIFIED_LOCK = "e2d63c59542e8783a6751554d47f0f2496eda949"
BRANCH_UNIFIED_LOCK = "feature/pdam-unified-lock-receipt"
ALLOWED_UNIFIED_LOCK = {
    "service/src/index.ts", "service/src/pda-manager-relay.ts", "service/tests/pda-manager-relay.test.mjs",
    "ops/project-state.json", "tools/pda_manager_source_review.py",
    ".github/workflows/pda-manager-relay-ci.yml",
    ".github/workflows/d173-e127-source.yml",
    ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    "tools/d173_e097_startup_regression.mjs",
    ".github/workflows/d173-e055-usage.yml",
    ".github/workflows/d173-e086-worker.yml",
    ".github/workflows/d173-d172-isolation.yml",
    ".github/workflows/pda-timed-lock-ci.yml",
    ".github/workflows/deploy-beta.yml",
    "tools/pda_manager_1030_release_gate.py",
    ".github/workflows/d173-e126-badge-ci.yml",
}
def verify_unified_lock_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"unified lock checkout tree")
    require(git("merge-base",BASE_UNIFIED_LOCK,head)==BASE_UNIFIED_LOCK,"unified lock exact base")
    changed=set(git("diff","--name-only",BASE_UNIFIED_LOCK,head).splitlines())
    require(bool(changed) and changed<=ALLOWED_UNIFIED_LOCK,"unified lock scope "+repr(sorted(changed-ALLOWED_UNIFIED_LOCK)))
    require({"service/src/pda-manager-relay.ts","service/tests/pda-manager-relay.test.mjs"}<=changed,"unified lock source and test required")
    # Owner-approved notice routes reuse the exact existing authenticated PDA
    # boundary. Permit only these three literal route additions; every other
    # byte of the Worker (including authentication and limits) must match.
    expected=subprocess.check_output(["git","show",BASE_UNIFIED_LOCK+":service/src/index.ts"],cwd=ROOT).decode()
    for before,after in (
        ("|maintenance-status|timed-lock)$/.exec(url.pathname);","|maintenance-status|timed-lock|notice-send|notice-status|apk-create|apk-upload|apk-dispatch|apk-status|apk-cancel)$/.exec(url.pathname);"),
        ("|maintenance-result|maintenance-device-status)$/.exec(url.pathname);","|maintenance-result|maintenance-device-status|notice-ack|apk-chunk|apk-result)$/.exec(url.pathname);"),
    ):
        require(expected.count(before)==1,"unified notice exact route anchor")
        expected=expected.replace(before,after,1)
    anchor='if(pdamAdmin[1].startsWith("maintenance-")){'
    require(expected.count(anchor)==1,"unified APK owner anchor")
    expected=expected.replace(anchor,'if(pdamAdmin[1].startsWith("maintenance-")||pdamAdmin[1].startsWith("apk-")){',1)
    require(Path("service/src/index.ts").read_text()==expected,"unified notice/APK Worker drift")
    # Shared Core, auth, Web, Agent, D172 and provider remain protected.
    # No release grants may be inherited.
    for path in ("service/src/core.ts","service/src/privileged-auth.ts","ops/project-scope.json"):
        require(git("rev-parse",head+":"+path)==git("rev-parse",BASE_UNIFIED_LOCK+":"+path),"unified lock protected "+path)
    # Only exact branch routing is permitted for the four historical CI
    # callers. Their denial assertions, runtime tests and release gates must
    # remain byte-identical to main outside these literal substitutions.
    legacy_condition = '[ "$GITHUB_HEAD_REF" = "feat/pda-realtime-lock-contract" ]; }; then'
    unified_condition = '[ "$GITHUB_HEAD_REF" = "feat/pda-realtime-lock-contract" ] || [ "$GITHUB_HEAD_REF" = "' + BRANCH_UNIFIED_LOCK + '" ]; }; then'
    legacy_dispatch = '            if [ "$GITHUB_HEAD_REF" = "feat/pda-realtime-lock-contract" ]; then\n              python3 tools/pda_manager_source_review.py --044-preflight'
    unified_dispatch = ('            if [ "$GITHUB_HEAD_REF" = "' + BRANCH_UNIFIED_LOCK + '" ]; then\n'
                        '              python3 tools/pda_manager_source_review.py --unified-lock-preflight\n'
                        '            elif [ "$GITHUB_HEAD_REF" = "feat/pda-realtime-lock-contract" ]; then\n'
                        '              python3 tools/pda_manager_source_review.py --044-preflight')
    def exact_caller(path, substitutions):
        expected = subprocess.check_output(["git","show",BASE_UNIFIED_LOCK+":"+path],cwd=ROOT).decode()
        for before, after in substitutions:
            require(expected.count(before)==1,"unified legacy caller anchor "+path)
            expected=expected.replace(before,after,1)
        require(Path(path).read_text()==expected,"unified legacy caller drift "+path)
    for path in (".github/workflows/d173-e127-source.yml",
                 ".github/workflows/d173-e175-source.yml",
                 ".github/workflows/d173-e541-agent-lite.yml"):
        exact_caller(path,((legacy_condition,unified_condition),(legacy_dispatch,unified_dispatch)))
    exact_caller("tools/d173_e097_startup_regression.mjs",(
        ('"fix/pda-044-deploy-yaml-gate"].includes(process.env.GITHUB_HEAD_REF)',
         '"fix/pda-044-deploy-yaml-gate","'+BRANCH_UNIFIED_LOCK+'"].includes(process.env.GITHUB_HEAD_REF)'),
        ('  if(process.env.GITHUB_HEAD_REF==="fix/pda-044-deploy-yaml-gate"){\n'
         '    execFileSync("python3",["tools/pda_manager_044_release_gate.py","--repair-preflight"],{stdio:"pipe"});',
         '  if(process.env.GITHUB_HEAD_REF==="'+BRANCH_UNIFIED_LOCK+'"){\n'
         '    execFileSync("python3",["tools/pda_manager_source_review.py","--unified-lock-preflight"],{stdio:"pipe"});\n'
         '  }else if(process.env.GITHUB_HEAD_REF==="fix/pda-044-deploy-yaml-gate"){\n'
         '    execFileSync("python3",["tools/pda_manager_044_release_gate.py","--repair-preflight"],{stdio:"pipe"});'),
    ))
    # Restore only exact test routing for the four mandatory CI workflows.
    # Their existing regression bodies and historical denial checks are unchanged.
    exact_caller(".github/workflows/d173-e055-usage.yml",(
        ("      - \"service/src/operational-v2-core.ts\"","      - \"service/src/operational-v2-core.ts\"\n      - \"service/src/pda-manager-relay.ts\""),
        ("[ \"$GITHUB_HEAD_REF\" = \"feat/pda-realtime-lock-contract\" ]; }; then","[ \"$GITHUB_HEAD_REF\" = \"feat/pda-realtime-lock-contract\" ] || [ \"$GITHUB_HEAD_REF\" = \"feature/pdam-unified-lock-receipt\" ]; }; then"),
        ("            if [ \"$GITHUB_HEAD_REF\" = \"feat/pda-realtime-lock-contract\" ]; then\n              python3 tools/pda_manager_source_review.py --044-preflight","            if [ \"$GITHUB_HEAD_REF\" = \"feature/pdam-unified-lock-receipt\" ]; then\n              python3 tools/pda_manager_source_review.py --unified-lock-preflight\n            elif [ \"$GITHUB_HEAD_REF\" = \"feat/pda-realtime-lock-contract\" ]; then\n              python3 tools/pda_manager_source_review.py --044-preflight"),
    ))
    exact_caller(".github/workflows/d173-e086-worker.yml",(
        ("      - \"service/src/core.ts\"","      - \"service/src/core.ts\"\n      - \"service/src/pda-manager-relay.ts\""),
        ("          fetch-depth: 0\n      - uses: actions/setup-node@v4","          fetch-depth: 0\n          ref: ${{ github.head_ref == 'feature/pdam-unified-lock-receipt' && github.event.pull_request.head.sha || github.sha }}\n      - uses: actions/setup-node@v4"),
        ("      - name: Install existing Worker dependencies only","      - name: Verify unified PDA source scope (no release permission)\n        if: github.head_ref == 'feature/pdam-unified-lock-receipt'\n        run: python3 tools/pda_manager_source_review.py --unified-lock-preflight\n      - name: Install existing Worker dependencies only"),
    ))
    exact_caller(".github/workflows/d173-d172-isolation.yml",(
        ("if: contains(github.head_ref, 'd173') || github.head_ref == 'feat/pda-realtime-lock-contract'","if: contains(github.head_ref, 'd173') || github.head_ref == 'feat/pda-realtime-lock-contract' || github.head_ref == 'feature/pdam-unified-lock-receipt'"),
    ))
    exact_caller(".github/workflows/pda-timed-lock-ci.yml",(
        ("if: github.head_ref == 'feat/pda-realtime-lock-contract'","if: github.head_ref == 'feat/pda-realtime-lock-contract' || github.head_ref == 'feature/pdam-unified-lock-receipt'"),
        ("          ref: ${{ github.event.pull_request.head.sha }}","          ref: ${{ github.event.pull_request.head.sha }}\n          fetch-depth: 0"),
        ("      - run: python3 tools/pda_manager_044_release_gate.py --self-test","      - name: Verify unified PDA source scope (no release permission)\n        if: github.head_ref == 'feature/pdam-unified-lock-receipt'\n        run: python3 tools/pda_manager_source_review.py --unified-lock-preflight\n      - run: python3 tools/pda_manager_044_release_gate.py --self-test"),
    ))
    # The new production route is manual/Owner-only and must not alter the
    # existing provider steps, prior grants or old release branches.
    deploy_path = ".github/workflows/deploy-beta.yml"
    expected_deploy = subprocess.check_output(["git","show",BASE_UNIFIED_LOCK+":"+deploy_path],cwd=ROOT).decode()
    for before, after, count in (
        ("      pda_044_source:","      pda_1030_source:\n        description: 'Exact merged PR #1030 source SHA (leave empty for other workflows)'\n        required: false\n        type: string\n      pda_1030_confirmation:\n        description: 'DUYET PDA 1030 WORKER ONLY <exact source SHA>'\n        required: false\n        type: string\n      pda_044_source:",1),
        ("&& !(github.event_name == 'push' && startsWith(github.event.head_commit.message, 'D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 ')) }}","&& !(github.event_name == 'push' && startsWith(github.event.head_commit.message, 'D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 ')) && !(github.event_name == 'push' && startsWith(github.event.head_commit.message, 'D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1030 ')) }}",1),
        ("          PDAM_044_SOURCE: ${{ inputs.pda_044_source }}","          PDAM_1030_SOURCE: ${{ inputs.pda_1030_source }}\n          PDAM_1030_CONFIRMATION: ${{ inputs.pda_1030_confirmation }}\n          PDAM_044_SOURCE: ${{ inputs.pda_044_source }}",1),
        ("          if [[ \"$subject\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 \"* ]]; then","          if [[ -n \"${PDAM_1030_SOURCE:-}${PDAM_1030_CONFIRMATION:-}\" && \"$subject\" != \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1030 \"* ]]; then\n            echo 'PDAM_1030_PRODUCTION_DENIED: wrong release marker'; exit 1\n          fi\n          if [[ \"$subject\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1030 \"* ]]; then\n            GH_TOKEN=\"${{ github.token }}\" python3 tools/pda_manager_1030_release_gate.py --release\n          elif [[ \"$subject\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 \"* ]]; then",1),
        ("github.event_name == 'workflow_dispatch' && inputs.pda_044_confirmation != ''","github.event_name == 'workflow_dispatch' && (inputs.pda_044_confirmation != '' || inputs.pda_1030_confirmation != '')",5),
        ("          if [[ \"$(git log -1 --format=%s)\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 \"* ]]; then\n            expected=\"790c67bab685d3a408ff11710449a212f91f55f3\"","          if [[ \"$(git log -1 --format=%s)\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1030 \"* ]]; then\n            expected=\"e2d63c59542e8783a6751554d47f0f2496eda949\"\n          elif [[ \"$(git log -1 --format=%s)\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 \"* ]]; then\n            expected=\"790c67bab685d3a408ff11710449a212f91f55f3\"",1),
        ("          if [[ \"$(git log -1 --format=%s)\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 \"* ]]; then\n            check /api/agent/pda-manager/v1/timed-lock","          if [[ \"$(git log -1 --format=%s)\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 044 \"* || \"$(git log -1 --format=%s)\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1030 \"* ]]; then\n            check /api/agent/pda-manager/v1/timed-lock",1),
        ("          echo 'PDAM_PRODUCTION_ROUTE_AND_UNAUTHENTICATED_BOUNDARY_PASS'","          if [[ \"$(git log -1 --format=%s)\" == \"D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: 1030 \"* ]]; then\n            check /api/agent/pda-manager/v1/notice-send 401 PDA_MANAGER_AUTH_REQUIRED '{}'\n            check /api/pda/manager/v1/notice-ack 401 DEVICE_CREDENTIAL_REQUIRED '{}'\n          fi\n          echo 'PDAM_PRODUCTION_ROUTE_AND_UNAUTHENTICATED_BOUNDARY_PASS'",1),
    ):
        require(expected_deploy.count(before)==count,"unified release workflow anchor")
        expected_deploy=expected_deploy.replace(before,after)
    require(Path(deploy_path).read_text()==expected_deploy,"unified release workflow changed beyond exact manual route")
    exact_caller(".github/workflows/d173-e126-badge-ci.yml",(
        ("[ \"$GITHUB_HEAD_REF\" = \"fix/pda-044-deploy-yaml-gate\" ]; }; then","[ \"$GITHUB_HEAD_REF\" = \"fix/pda-044-deploy-yaml-gate\" ] || [ \"$GITHUB_HEAD_REF\" = \"feature/pdam-unified-lock-receipt\" ]; }; then"),
        ("            if [ \"$GITHUB_HEAD_REF\" = \"fix/pda-044-deploy-yaml-gate\" ]; then\n              python3 tools/pda_manager_044_release_gate.py --repair-preflight","            if [ \"$GITHUB_HEAD_REF\" = \"feature/pdam-unified-lock-receipt\" ]; then\n              python3 tools/pda_manager_source_review.py --unified-lock-preflight\n            elif [ \"$GITHUB_HEAD_REF\" = \"fix/pda-044-deploy-yaml-gate\" ]; then\n              python3 tools/pda_manager_044_release_gate.py --repair-preflight"),
    ))
    print("PDAM_UNIFIED_LOCK_EXACT_SOURCE_PASS__NO_DEPLOY_PERMISSION")

def unified_lock_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and
            os.environ.get("GITHUB_EVENT_NAME")=="pull_request","unified lock PR preflight only")
    pr=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(pr["number"]==1030 and pr["head"]["ref"]==BRANCH_UNIFIED_LOCK,"unified lock exact PR/branch")
    require(pr["base"]["ref"]=="main" and pr["base"]["sha"]==BASE_UNIFIED_LOCK,"unified lock exact PR base")
    require(all(pr[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"unified lock repository")
    verify_unified_lock_scope(pr["head"]["sha"])
    print("PDAM_UNIFIED_LOCK_PREFLIGHT_PASS__NO_DEPLOY_PERMISSION")

BASE_1031="41007a021709955cb900acb6e0f061df94ecdd85"
BRANCH_1031="fix/pda-reapproval-2026-12-14"
CI_1031_ROUTED = {
    ".github/workflows/d173-e127-source.yml", ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml", ".github/workflows/d173-e055-usage.yml",
    ".github/workflows/d173-e126-badge-ci.yml", "tools/d173_e097_startup_regression.mjs",
    ".github/workflows/d173-d172-isolation.yml", ".github/workflows/pda-timed-lock-ci.yml",
}
def expected_1031_routing(path, old):
    if path=="tools/d173_e097_startup_regression.mjs":
        return old.replace('"feature/pdam-unified-lock-receipt"].includes(process.env.GITHUB_HEAD_REF)', '"feature/pdam-unified-lock-receipt","'+BRANCH_1031+'"].includes(process.env.GITHUB_HEAD_REF)',1).replace(
            '  if(process.env.GITHUB_HEAD_REF==="feature/pdam-unified-lock-receipt"){',
            '  if(process.env.GITHUB_HEAD_REF==="'+BRANCH_1031+'"){\n    execFileSync("python3",["tools/pda_manager_source_review.py","--1031-preflight"],{stdio:"pipe"});\n  }else if(process.env.GITHUB_HEAD_REF==="feature/pdam-unified-lock-receipt"){',1)
    if path==".github/workflows/d173-d172-isolation.yml":
        return old.replace("|| github.head_ref == 'feature/pdam-unified-lock-receipt'","|| github.head_ref == 'feature/pdam-unified-lock-receipt' || github.head_ref == '"+BRANCH_1031+"'",1)
    if path==".github/workflows/pda-timed-lock-ci.yml":
        return old.replace("|| github.head_ref == 'feature/pdam-unified-lock-receipt'","|| github.head_ref == 'feature/pdam-unified-lock-receipt' || github.head_ref == '"+BRANCH_1031+"'",1).replace(
            "      - run: python3 tools/pda_manager_044_release_gate.py --self-test",
            "      - name: Verify 1031 source scope (no release permission)\n        if: github.head_ref == '"+BRANCH_1031+"'\n        run: python3 tools/pda_manager_source_review.py --1031-preflight\n      - run: python3 tools/pda_manager_044_release_gate.py --self-test",1)
    return old.replace('[ "$GITHUB_HEAD_REF" = "feature/pdam-unified-lock-receipt" ]; }; then','[ "$GITHUB_HEAD_REF" = "feature/pdam-unified-lock-receipt" ] || [ "$GITHUB_HEAD_REF" = "'+BRANCH_1031+'" ]; }; then',1).replace(
        '            if [ "$GITHUB_HEAD_REF" = "feature/pdam-unified-lock-receipt" ]; then',
        '            if [ "$GITHUB_HEAD_REF" = "'+BRANCH_1031+'" ]; then\n              python3 tools/pda_manager_source_review.py --1031-preflight\n            elif [ "$GITHUB_HEAD_REF" = "feature/pdam-unified-lock-receipt" ]; then',1)

def verify_1031_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"1031 exact checkout tree")
    require(git("merge-base",BASE_1031,head)==BASE_1031,"1031 exact base")
    changed=set(git("diff","--name-only",BASE_1031,head).splitlines())
    allowed={"service/src/index.ts","service/src/pda-manager-relay.ts","service/tests/pda-manager-relay.test.mjs","ops/project-state.json","tools/pda_manager_source_review.py",".github/workflows/pda-manager-relay-ci.yml",".github/workflows/deploy-beta.yml","tools/pda_manager_1031_release_gate.py"} | CI_1031_ROUTED
    require({"service/src/index.ts","service/src/pda-manager-relay.ts","service/tests/pda-manager-relay.test.mjs","ops/project-state.json"}<=changed<=allowed,"1031 exact candidate paths "+repr(sorted(changed-allowed)))
    old=subprocess.check_output(["git","show",BASE_1031+":service/src/index.ts"],cwd=ROOT).decode()
    new=Path("service/src/index.ts").read_text().replace('import { pdaManagerRoleAllowed } from "./pda-manager-relay";\n','',1)
    def outside(s):
        a=s.index("      // PDA Manager has its own narrow authenticated boundary.")
        b=s.index("      const pdaRegistryResponse = await handlePdaRegistryApi",a)
        return s[:a]+s[b:]
    require(outside(new)==outside(old),"1031 shared Worker drift")
    require('if(privilegedLoginName(operator)!=="tamnv2")return json({error:"OWNER_REQUIRED"},403);' in new,"1031 Owner maintenance gate")
    require(git("rev-parse",head+":.github/workflows/deploy-beta.yml")=="9425ae9bec9f9c669c46402429e6a85d0b5ff68b","1031 exact manual deploy workflow")
    require(git("rev-parse",head+":tools/pda_manager_1031_release_gate.py")=="dccb855a85753fad33b505ba1ebbb623f0851f45","1031 exact independent gate")
    for path in CI_1031_ROUTED:
        previous=subprocess.check_output(["git","show",BASE_1031+":"+path],cwd=ROOT).decode()
        expected=expected_1031_routing(path,previous)
        require(previous!=expected and Path(path).read_text()==expected,"1031 CI exact routing "+path)
    print("PDAM_1031_EXACT_SOURCE_PASS (test only; no production authorization)")

def field_feedback_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","1031 PR source only")
    p=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(p["number"]==1031 and p["head"]["ref"]==BRANCH_1031 and p["base"]["ref"]=="main" and p["base"]["sha"]==BASE_1031,"1031 exact PR")
    require(all(p[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"1031 repo")
    verify_1031_scope(p["head"]["sha"])

BASE_1032="e10176ef1b7ac7cef74a0964cd26cf8703343051"
BRANCH_1032="feature/pda-manager-deletion-protocol"
CI_1032_ROUTED = {
    ".github/workflows/d173-e127-source.yml", ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite.yml", ".github/workflows/d173-e055-usage.yml",
    "tools/d173_e097_startup_regression.mjs", ".github/workflows/d173-d172-isolation.yml",
    ".github/workflows/pda-timed-lock-ci.yml", ".github/workflows/d173-e126-badge-ci.yml",
}
def expected_1032_routing(path, old):
    prior=BRANCH_1031
    branch=BRANCH_1032
    if path=="tools/d173_e097_startup_regression.mjs":
        return old.replace('"'+prior+'"].includes(process.env.GITHUB_HEAD_REF)', '"'+prior+'","'+branch+'"].includes(process.env.GITHUB_HEAD_REF)',1).replace(
            '  if(process.env.GITHUB_HEAD_REF==="'+prior+'"){',
            '  if(process.env.GITHUB_HEAD_REF==="'+branch+'"){\n    execFileSync("python3",["tools/pda_manager_source_review.py","--1032-preflight"],{stdio:"pipe"});\n  }else if(process.env.GITHUB_HEAD_REF==="'+prior+'"){',1)
    if path in (".github/workflows/d173-d172-isolation.yml",".github/workflows/pda-timed-lock-ci.yml"):
        new=old.replace("|| github.head_ref == '"+prior+"'\n","|| github.head_ref == '"+prior+"' || github.head_ref == '"+branch+"'\n",1)
        if path.endswith("pda-timed-lock-ci.yml"):
            new=new.replace("      - run: python3 tools/pda_manager_044_release_gate.py --self-test",
                "      - name: Verify 1032 source scope (no release permission)\n        if: github.head_ref == '"+branch+"'\n        run: python3 tools/pda_manager_source_review.py --1032-preflight\n      - run: python3 tools/pda_manager_044_release_gate.py --self-test",1)
        return new
    return old.replace('[ "$GITHUB_HEAD_REF" = "'+prior+'" ]; }; then','[ "$GITHUB_HEAD_REF" = "'+prior+'" ] || [ "$GITHUB_HEAD_REF" = "'+branch+'" ]; }; then',1).replace(
        '            if [ "$GITHUB_HEAD_REF" = "'+prior+'" ]; then',
        '            if [ "$GITHUB_HEAD_REF" = "'+branch+'" ]; then\n              python3 tools/pda_manager_source_review.py --1032-preflight\n            elif [ "$GITHUB_HEAD_REF" = "'+prior+'" ]; then',1)

def deletion_protocol_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","1032 PR source only")
    p=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(p["number"]==1032 and p["head"]["ref"]==BRANCH_1032 and p["base"]["ref"]=="main" and p["base"]["sha"]==BASE_1032,"1032 exact PR")
    require(all(p[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"1032 repo")
    verify_1032_scope(p["head"]["sha"])

def verify_1032_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"1032 exact checkout tree")
    require(git("merge-base",BASE_1032,head)==BASE_1032,"1032 exact base")
    changed=set(git("diff","--name-only",BASE_1032,head).splitlines())
    required={"service/src/pda-manager-relay.ts","service/src/index.ts","service/tests/pda-manager-relay.test.mjs","tools/pda_manager_source_review.py",".github/workflows/pda-manager-relay-ci.yml","ops/project-state.json",".github/workflows/deploy-beta.yml","tools/pda_manager_1032_release_gate.py"} | CI_1032_ROUTED
    require(changed==required,"1032 exact test-only candidate paths "+repr(sorted(changed)))
    # Exact two changes to the authenticated PDA route. No other shared Worker changes.
    old=subprocess.check_output(["git","show",BASE_1032+":service/src/index.ts"],cwd=ROOT).decode()
    before="approve-device|reset-device-approval|maintenance-request"
    after="approve-device|reset-device-approval|delete-device|maintenance-request"
    auth='if(pdamAdmin[1].startsWith("maintenance-")||pdamAdmin[1].startsWith("apk-"))'
    new_auth='if(pdamAdmin[1]==="delete-device"||pdamAdmin[1].startsWith("maintenance-")||pdamAdmin[1].startsWith("apk-"))'
    require(old.count(before)==1 and old.count(auth)==1,"1032 exact PDA route anchors")
    require(Path("service/src/index.ts").read_text()==old.replace(before,after,1).replace(auth,new_auth,1),"1032 shared Worker drift")
    for path in CI_1032_ROUTED:
        previous=subprocess.check_output(["git","show",BASE_1032+":"+path],cwd=ROOT).decode()
        expected=expected_1032_routing(path,previous)
        require(previous!=expected and Path(path).read_text()==expected,"1032 CI exact routing "+path)
    old_state=json.loads(subprocess.check_output(["git","show",BASE_1032+":ops/project-state.json"],cwd=ROOT))
    state=json.loads(Path("ops/project-state.json").read_text())
    entry=state.pop("parallel_pda_1032_deletion",{})
    require(state==old_state and entry.get("pr")==1032 and entry.get("branch")==BRANCH_1032 and entry.get("production_deployed") is False and entry.get("release")=="BLOCKED__NO_PRODUCTION_GRANT","1032 exact state addition")
    require(git("rev-parse",head+":.github/workflows/deploy-beta.yml")=="da54b045d8c52dfcf3c8ad60f954eb3d38cb1380","1032 exact .github/workflows/deploy-beta.yml")
    require(git("rev-parse",head+":tools/pda_manager_1032_release_gate.py")=="a52615d1d86ebc459e7413e05912b1d5cce37300","1032 exact tools/pda_manager_1032_release_gate.py")
    require(git("rev-parse",head+":.github/workflows/pda-manager-relay-ci.yml")=="843eb64989278adb9338b99b3d82cad9c12b0aaf","1032 exact .github/workflows/pda-manager-relay-ci.yml")
    # Historical grants unchanged. Production still requires exact manual Owner dispatch.
    print("PDAM_1032_EXACT_SOURCE_PASS (test only; no production authorization)")

# New candidate only; all historic guards and release authorizations remain unchanged.
BASE_1036 = "64757d4c09650bb0f568a8bb6d25fe82ae01aec3"
BRANCH_1036 = "feat/pda-management-session-link-20261215"
ALLOWED_1036 = {
    "docs/PDA_SESSION_LINK_OWNER_SCOPE_2026-12-15.md",
    "service/tests/pda-session-link-reference.mjs",
    "service/src/index.ts",
    "qa/session-link/settings.gradle",
    "qa/session-link/build.gradle",
    "qa/session-link/gradle.properties",
    "qa/session-link/README.md",
    "qa/session-link/app/build.gradle",
    "qa/session-link/app/src/main/AndroidManifest.xml",
    "qa/session-link/app/src/main/java/vn/supra/sessionlinktest/MainActivity.java",
    "qa/session-link/app/src/main/java/vn/supra/sessionlinktest/QaLink.java",
    "qa/session-link/app/src/main/java/vn/supra/sessionlinktest/SessionLinkProvider.java",
    ".github/workflows/pda-session-link-qa.yml",
    "ops/project-state.json",
    "service/src/pda-manager-relay.ts",
    "service/tests/pda-manager-relay.test.mjs",
    "tools/pda_manager_source_review.py",
    ".github/workflows/pda-manager-relay-ci.yml",
}
# Exact new routing only. These pinned files retain the old grants' denial and
# all existing functional/security checks; do not accept arbitrary gate edits.
ROUTED_1036 = {
    ".github/workflows/d173-e055-usage.yml": "7342909ab09ffd9d6b0279d8e451161091c60d8236826ddb34c1eced18460e52",
    ".github/workflows/d173-e127-source.yml": "9a7fec646f07b5ac0898b5fe69a228297149707ae2a9e175c8a9d240698238ae",
    ".github/workflows/d173-e175-source.yml": "e6f04ce2e3ac030c151743e7583f80dca2fadda359d585ec5144f092fd8b131e",
    ".github/workflows/d173-e541-agent-lite.yml": "c4bfcead2177a01a86b3d05898bf571695b472a180b44dd1863cc1d44f72ee41",
    ".github/workflows/d173-e126-badge-ci.yml": "1a550e92bf72dcd4bd312fe986d76c5d9e09fe507e98b918ca03a2e7a8b7b6c0",
    "tools/d173_e097_startup_regression.mjs": "8c3e7821500cb89e5bfe4688a261b989b4f9898aa7689b0b3fed35c21a45234b",
    ".github/workflows/d173-d172-isolation.yml": "9a5ecb79b263460bd382593fd8b95d6ed8703b44035e79edce9166378a1b513a",
    ".github/workflows/pda-timed-lock-ci.yml": "c1b517e616df333d5c1282678ee068676420119e5c16a6be13306508672b2521",
    ".github/workflows/deploy-beta.yml": "f90d00acb7b43245787297a49fb36b8e5b416726d162b29a3fd1dbc3882f27d4",
    ".github/workflows/pda-manager-relay-ci.yml": "6052e9497056412da98f396d65c64bb5ee2c88c548d272d9aaa5d8d05b97c76c",
    "tools/pda_manager_1036_release_gate.py": "e90ccaf27e44df725eed6bee2699ae1f90d5e18fa9ec57a6f5f7ac980b5fed53"
}
ALLOWED_1036 |= set(ROUTED_1036)

def session_link_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","1036 PR source only")
    p=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(p["number"]==1036 and p["head"]["ref"]==BRANCH_1036 and p["base"]["ref"]=="main" and p["base"]["sha"]==BASE_1036,"1036 exact PR")
    require(all(p[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"1036 repo")
    verify_1036_scope(p["head"]["sha"])
    print("PDAM_1036_SOURCE_PREFLIGHT_PASS__NO_DEPLOY_PERMISSION")

def verify_1036_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"1036 checkout tree")
    require(git("merge-base",BASE_1036,head)==BASE_1036,"1036 exact base")
    changed=set(git("diff","--name-only",BASE_1036,head).splitlines())
    require(changed==ALLOWED_1036,"1036 exact candidate paths "+repr(sorted(changed^ALLOWED_1036)))
    for path,digest in ROUTED_1036.items():
        require(hashlib.sha256((ROOT/path).read_bytes()).hexdigest()==digest,"1036 unreviewed routed file "+path)
    require({"service/src/pda-manager-relay.ts","service/tests/pda-manager-relay.test.mjs"}<=changed,"1036 runtime and tests required")
    # Permit only a single additive, default-denied QA route in the Worker.
    # Removing that exact region must restore the baseline byte-for-byte.
    old_worker=subprocess.check_output(["git","show",BASE_1036+":service/src/index.ts"],cwd=ROOT)
    worker=(ROOT/"service/src/index.ts").read_bytes()
    begin=b"      // BEGIN PDA_SESSION_LINK_QA_ONLY\n"
    end=b"      // END PDA_SESSION_LINK_QA_ONLY\n"
    require(worker.count(begin)==worker.count(end)==1,"1036 QA Worker region")
    left,tail=worker.split(begin)
    region,right=tail.split(end)
    require(left+right==old_worker,"1036 existing Worker routes changed")
    for guard in (b"PDA_SESSION_LINK_QA_SCOPE_JSON",b"SSO_QA_DISABLED",b"DEVICE_CREDENTIAL_REQUIRED",b"session-link-",b"d173PickerShiftIsExpired",b"app_role:\"PICKER\"",b"app_session_generation:grant.generation"):
        require(guard in region,"1036 missing QA guard "+repr(guard))
    require(b"force:true" not in region and b"PICKER_DEFAULT_PASSWORD" not in region and b"request.headers.get(\"x-pdam-session-link-qa\")" not in region,"1036 QA auth bypass")
    for path in ("service/src/core.ts","service/src/privileged-auth.ts","ops/project-scope.json"):
        require(git("rev-parse",head+":"+path)==git("rev-parse",BASE_1036+":"+path),"1036 protected "+path)
    previous=json.loads(subprocess.check_output(["git","show",BASE_1036+":ops/project-state.json"],cwd=ROOT))
    current=json.loads(Path("ops/project-state.json").read_text())
    candidate=current.pop("parallel_pda_1036_session_link",{})
    require(current==previous and candidate.get("pr")==1036 and candidate.get("branch")==BRANCH_1036 and candidate.get("production_deployed") is False and candidate.get("production_bao_hang_unchanged") is True and candidate.get("release")=="OWNER_APPROVED_WORKER_ONLY__EXACT_GATE_PENDING" and candidate.get("owner_release_approved") is True and candidate.get("required") is False and candidate.get("rollout_scope")=="ALL" and candidate.get("field_pass") is False and candidate.get("owner_pass") is False,"1036 state isolation")
    print("PDAM_1036_EXACT_SOURCE_PASS (test only; no production authorization)")

# PR 1037 is a new, PDA-only CI candidate. Pin its original runtime
# and every routed CI file; historical release grants remain unchanged/denied.
BASE_1037 = "840c02b7ff7870e9a90dd3ff7a342b099093ce34"
SOURCE_1037 = "105796389be3bb3268e468ad688525c1d0ce39e2"
BRANCH_1037 = "feature/pda-manager-authenticator-20261216"
RUNTIME_1037 = {
    "service/src/index.ts",
    "service/src/pda-manager-relay.ts",
    "service/tests/pda-manager-relay.test.mjs",
}
PINNED_1037 = {
    ".github/workflows/d173-e055-usage.yml": "9da222d3d3e97972e31da10f1489a349e87eaec9",
    ".github/workflows/d173-e127-source.yml": "04ab432cb808842ef7034ab4ffc80d553c7426f1",
    ".github/workflows/d173-e175-source.yml": "4ac3909c11c9a0d171cdceb64c7271c5b0c3f0ac",
    ".github/workflows/d173-e126-badge-ci.yml": "cc89e6cc77feeb3e194c3a5194607cfe8cb99ecb",
    ".github/workflows/d173-e541-agent-lite.yml": "bc28df009c4a7a05f3f5a9dc6a62f90d6cc6aa7b",
    ".github/workflows/pda-timed-lock-ci.yml": "8b3324ac7bf088793c820e386f794332b52f8a46",
    ".github/workflows/d173-d172-isolation.yml": "21d7535ac3ea269cb0b4c5814901330c3b91399f",
    ".github/workflows/pda-manager-relay-ci.yml": "92129dd9099339d82a90ff2f655cc8139b8821f7",
    "tools/d173_e097_startup_regression.mjs": "dcd0abb200b7c5337eeb528fc2386bdf3f2504a3",
    "ops/project-state.json": "fea45de9e124b588611a110f0ba1cd92e73a19f9",
}

def authenticator_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","1037 PR source only")
    pr=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(pr["number"]==1037 and pr["head"]["ref"]==BRANCH_1037 and pr["base"]["ref"]=="main" and pr["base"]["sha"]==BASE_1037,"1037 exact PR/base")
    require(all(pr[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"1037 exact repo")
    verify_1037_scope(pr["head"]["sha"])
    print("PDAM_1037_SOURCE_PREFLIGHT_PASS__NO_DEPLOY_PERMISSION")

def verify_1037_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"1037 exact checkout tree")
    require(git("merge-base",BASE_1037,head)==BASE_1037,"1037 exact base")
    require(git("merge-base",SOURCE_1037,head)==SOURCE_1037,"1037 original source ancestor")
    changed=set(git("diff","--name-only",BASE_1037,head).splitlines())
    expected=RUNTIME_1037 | set(PINNED_1037) | {"tools/pda_manager_source_review.py"}
    require(changed==expected,"1037 exact candidate paths "+repr(sorted(changed^expected)))
    for path in RUNTIME_1037:
        require(git("rev-parse",head+":"+path)==git("rev-parse",SOURCE_1037+":"+path),"1037 runtime changed after owner CI-only approval "+path)
    for path,digest in PINNED_1037.items():
        require(git("rev-parse",head+":"+path)==digest,"1037 unreviewed CI/state drift "+path)
    # Only the PDA auth block can differ in the existing shared Worker.
    old_worker=subprocess.check_output(["git","show",BASE_1037+":service/src/index.ts"],cwd=ROOT)
    worker=(ROOT/"service/src/index.ts").read_bytes()
    start=b"      const pdamAuth = "
    end=b'      if(url.pathname==="/api/pda-manager/events"'
    for source in (old_worker,worker):
        require(source.count(start)==source.count(end)==1 and source.index(start)<source.index(end),"1037 exact auth boundaries")
    require(worker.split(start)[0]==old_worker.split(start)[0] and worker.split(end)[1]==old_worker.split(end)[1],"1037 shared Worker outside PDA auth drift")
    for path in ("service/src/core.ts","service/src/privileged-auth.ts","ops/project-scope.json",".github/workflows/deploy-beta.yml","tools/pda_manager_1036_release_gate.py"):
        require(git("rev-parse",head+":"+path)==git("rev-parse",BASE_1037+":"+path),"1037 protected "+path)
    previous=json.loads(subprocess.check_output(["git","show",BASE_1037+":ops/project-state.json"],cwd=ROOT))
    current=json.loads((ROOT/"ops/project-state.json").read_text())
    candidate=current.pop("parallel_pda_1037_authenticator",{})
    require(current==previous and candidate.get("pr")==1037 and candidate.get("branch")==BRANCH_1037 and candidate.get("reviewed_runtime_commit")==SOURCE_1037 and candidate.get("production_deployed") is False and candidate.get("owner_release_approved") is False and candidate.get("release")=="BLOCKED__NO_PRODUCTION_GRANT" and candidate.get("field_pass") is False and candidate.get("owner_pass") is False,"1037 exact state isolation")
    print("PDAM_1037_EXACT_SOURCE_PASS (test only; no production authorization)")


# PR 1055 is an independent PDA v2 B2 backend realtime source candidate. Its
# exact scope is kept separate from the #1056/#1057 manual-asset allowlists and
# never grants release authority.
BASE_1055 = "039a6118d58e1075e277859f15f756eb33a36e08"
SOURCE_1055 = "7f48720d21e9246dea22f6454e99aa7a3f8483ac"
BRANCH_1055 = "feat/pda-v2-b2-backend-realtime"
RUNTIME_1055 = {
    "docs/PDA_SPEC_V2_LOCKED.md",
    "docs/pda-spec-0-15-contract.md",
    "service/src/core.ts",
    "service/src/index.ts",
    "service/src/pda-manager-relay.ts",
    "service/tests/pda-manager-relay.test.mjs",
}
ALLOWED_1055 = RUNTIME_1055 | {
    ".github/workflows/pda-manager-relay-ci.yml",
    "ops/project-state.json",
    "tools/pda_manager_source_review.py",
}

def verify_1055_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"1055 exact checkout tree")
    require(git("merge-base",BASE_1055,head)==BASE_1055,"1055 exact base")
    require(git("merge-base",SOURCE_1055,head)==SOURCE_1055,"1055 original source ancestry")
    changed=set(git("diff","--name-only",BASE_1055,head).splitlines())
    require(changed==ALLOWED_1055,"1055 exact candidate paths "+repr(sorted(changed^ALLOWED_1055)))
    for path in RUNTIME_1055:
        require(git("rev-parse",head+":"+path)==git("rev-parse",SOURCE_1055+":"+path),"1055 runtime drift "+path)
    previous=json.loads(subprocess.check_output(["git","show",BASE_1055+":ops/project-state.json"],cwd=ROOT))
    current=json.loads((ROOT/"ops/project-state.json").read_text(encoding="utf-8"))
    candidate=current.pop("parallel_pda_pr1055_backend_v2",{})
    require(current==previous and candidate.get("pr")==1055 and candidate.get("branch")==BRANCH_1055
            and candidate.get("code")=="CODE_CANDIDATE" and candidate.get("ci")=="CI_PENDING"
            and candidate.get("release")=="NO_DEPLOY" and candidate.get("production_deployed") is False
            and candidate.get("field_pass") is False and candidate.get("owner_pass") is False,
            "1055 exact state isolation")
    print("PDAM_1055_EXACT_SOURCE_PASS__NO_DEPLOY_PERMISSION")

def backend_v2_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","1055 PR source only")
    pr=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(pr["number"]==1055 and pr["head"]["ref"]==BRANCH_1055 and pr["base"]["ref"]=="main" and pr["base"]["sha"]==BASE_1055,"1055 exact PR/base")
    require(all(pr[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"1055 exact repo")
    verify_1055_scope(pr["head"]["sha"])
    print("PDAM_1055_PREFLIGHT_PASS__NO_DEPLOY_PERMISSION")


# PR 1040: exact PDA-only condition and journal candidate; source review is not deployment authorization.
BASE_1040 = "228f8c8df65e0da378c4eb263bdb7b51554f0d78"
SOURCE_1040 = "5cc149d4d940a2377daa774aff312aeea625289f"
BRANCH_1040 = "feat/pda-1013-condition-journal"
ALLOWED_1040 = {
    "service/src/index.ts", "service/src/pda-manager-relay.ts",
    "service/tests/pda-manager-relay.test.mjs", "ops/project-state.json",
    "tools/pda_manager_source_review.py", ".github/workflows/pda-manager-relay-ci.yml",
}

def verify_1040_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"1040 exact checkout tree")
    require(git("merge-base",BASE_1040,head)==BASE_1040,"1040 exact base")
    require(git("merge-base",SOURCE_1040,head)==SOURCE_1040,"1040 original candidate ancestry")
    changed=set(git("diff","--name-only",BASE_1040,head).splitlines())
    require(changed==ALLOWED_1040,"1040 scope drift "+repr(sorted(changed^ALLOWED_1040)))
    for path in ("service/src/index.ts","service/src/pda-manager-relay.ts"):
        require(git("rev-parse",head+":"+path)==git("rev-parse",SOURCE_1040+":"+path),"1040 runtime drift "+path)
    old=subprocess.check_output(["git","show",BASE_1040+":service/src/index.ts"],cwd=ROOT)
    worker=(ROOT/"service/src/index.ts").read_bytes()
    start=b"      // PDA Manager has its own narrow authenticated boundary."
    end=b"      const pdaRegistryResponse = await handlePdaRegistryApi"
    for source in (old,worker):
        require(source.count(start)==source.count(end)==1 and source.index(start)<source.index(end),"1040 PDA boundaries")
    require(worker.split(start)[0]==old.split(start)[0] and worker.split(end)[1]==old.split(end)[1],"1040 non-PDA Worker drift")
    previous=json.loads(subprocess.check_output(["git","show",BASE_1040+":ops/project-state.json"],cwd=ROOT))
    current=json.loads((ROOT/"ops/project-state.json").read_text())
    candidate=current.pop("parallel_pda_1040_condition_journal",{})
    require(previous==current and candidate.get("pr")==1040 and candidate.get("branch")==BRANCH_1040 and candidate.get("reviewed_runtime_commit")==SOURCE_1040 and candidate.get("production_deployed") is False and candidate.get("field_pass") is False and candidate.get("owner_pass") is False and candidate.get("ota")=="OPTIONAL" and candidate.get("release")=="BLOCKED__EXACT_RELEASE_GATE_PENDING","1040 isolated candidate state")
    print("PDAM_1040_EXACT_SOURCE_PASS__NO_DEPLOY_PERMISSION")

def condition_journal_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","1040 PR source only")
    pr=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(pr["number"]==1040 and pr["head"]["ref"]==BRANCH_1040 and pr["base"]["ref"]=="main" and pr["base"]["sha"]==BASE_1040,"1040 exact PR/base")
    require(all(pr[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"1040 exact repo")
    verify_1040_scope(pr["head"]["sha"])

# PR 1044: Owner-approved CI-only repair for the original N4 metadata candidate.
# No inherited release grant, runtime changes, or extra source paths permitted.
BASE_1044 = "055dd826c0d4654099b40e8b39bce0239e63d4b6"
SOURCE_1044 = "5508dca9ce135f9f099a42284acfc2c174770ef9"
BRANCH_1044 = "feat/pda-spec-locked-n4-metadata-20261217"
BRANCH_SPEC_LOCKED = "feat/pda-backend-spec-locked"
BRANCH_SPEC_LOCKED_GATE_FIX = "fix/pda-backend-v1-release-gate"
BRANCH_SPEC_LOCKED_READBACK_DIAG = "fix/pda-backend-v1-readback-diag"
BRANCH_SPEC_LOCKED_CONTRACT = "fix/pda-spec-0-15-contract"
BASE_SPEC_LOCKED = "eb1bce108ae48e761d23f2f6a62405be3d82f459"

def spec_locked_preflight():
    """Recognize only the exact spec-locked backend branch; no PR number is pinned."""
    require(os.environ.get("GITHUB_REPOSITORY") == "tamnv2/supra-inventory", "spec-locked exact repository")
    ref = os.environ.get("GITHUB_HEAD_REF") or os.environ.get("GITHUB_REF_NAME") or ""
    if not ref and os.environ.get("GITHUB_EVENT_PATH"):
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        ref = ((event.get("pull_request") or {}).get("head") or {}).get("ref", "")
    require(ref in (BRANCH_SPEC_LOCKED, BRANCH_SPEC_LOCKED_GATE_FIX, BRANCH_SPEC_LOCKED_READBACK_DIAG, BRANCH_SPEC_LOCKED_CONTRACT), "spec-locked exact branch")
    head = git("rev-parse", "HEAD")
    require(git("merge-base", BASE_SPEC_LOCKED, head) == BASE_SPEC_LOCKED, "spec-locked base ancestry")
    require((ROOT / "service/tests/pda-manager-relay.test.mjs").is_file(), "spec-locked test source present")
    Path("pda-manager-source-review.json").write_text(json.dumps({
        "branch": ref,
        "base": BASE_SPEC_LOCKED,
        "head": head,
        "release_authorization": False,
        "scope": "PDA_MANAGER_SPEC_LOCKED_BACKEND_V1",
    }, indent=2) + "\n")
    print("PDAM_SPEC_LOCKED_SOURCE_RECOGNIZED__NO_RELEASE_PERMISSION")
RUNTIME_1044 = {
    "service/src/pda-manager-relay.ts", "service/tests/pda-manager-relay.test.mjs",
    "ops/project-state.json",
}
ROUTED_1044 = {
    "tools/operational_support_regression.py": "ff22265b8feda44f849e466eff45120020c36936048851bff0e9ff58b875a648",
    "tools/operational_v2_regression.py": "9e894b9656367eaae3aed3cf69cbf14f5ecce5f03462c0767227484a5209d5a8",
    "tools/d156_schedule_convergence_guard.py": "e87c7f83ad9397b14c6dbe3e2ba52f8c2be42189008919bb0c2c574c1ddfe8e7",
    "tests/d170-d171-release-parity.test.mjs": "7667101b22741e46003113a21f7106c16f2236c072558d9c083eb5480a05708d",
    "tools/d173_e097_startup_regression.mjs": "8403c2676eb7f00cb084a1dce3da703d30947431cbbfea809f329f7899536897",
    ".github/workflows/ui-design-guard.yml": "6017bce10ef104a51396c9d5f13342930c05804f10aa8e5232843e51e395d915",
    ".github/workflows/d170-official-client-guards.yml": "297ffe9e3e4f212823fbc65b8666368c3e784bc8e65ce561a70f94ba3eb92dd4",
    ".github/workflows/verify-d167-product.yml": "204fc5fa54b6b0ccdd314d977d5dec10bc816a98e3eecf3e478de2c5279ad7f6",
    ".github/workflows/d173-e055-usage.yml": "995b0451d5cc97f151d96b9d0ca6c0b7b168d46cddf100a7ecbab7acbfd415c5",
    ".github/workflows/d173-e175-source.yml": "381d3b255aec1ee0faa8ac5b033c944388c8316d4de1e23fabfca0c0ffccb0e3",
    ".github/workflows/pda-manager-relay-ci.yml": "ee41898e363aff832614d82f6fbd6b1adad54aff0e0e82246c022841193df310",
    ".github/workflows/d173-e278-agent194-confirm.yml": "f3d8e84745c543e9c260706912654d7f4cb563905bda6e0d83a2a2b0210faac3"
}

def verify_1044_scope(head):
    require(git("rev-parse","HEAD^{tree}")==git("rev-parse",head+"^{tree}"),"1044 exact checkout tree")
    require(git("merge-base",BASE_1044,head)==BASE_1044,"1044 exact base ancestry")
    require(git("merge-base",SOURCE_1044,head)==SOURCE_1044,"1044 original source ancestry")
    expected=RUNTIME_1044 | set(ROUTED_1044) | {"tools/pda_manager_source_review.py"}
    changed=set(git("diff","--name-only",BASE_1044,head).splitlines())
    require(changed==expected,"1044 exact candidate paths "+repr(sorted(changed^expected)))
    for path in RUNTIME_1044 - {"ops/project-state.json"}:
        require(git("rev-parse",head+":"+path)==git("rev-parse",SOURCE_1044+":"+path),"1044 original runtime drift "+path)
    original_state=subprocess.check_output(["git","show",SOURCE_1044+":ops/project-state.json"],cwd=ROOT).decode()
    old_ci='"ci":"NOT_CHECKED_OWNER_MONITORS"'
    new_ci='"ci":"V011_UI_LEGACY_REGRESSION_REPAIR_PENDING_OWNER_MONITOR"'
    baseline_line='  "ci_essential_v01_baseline": {"date_vn":"2026-12-17","scope":"CI_ESSENTIAL_V0_1__NO_RUNTIME_OR_RELEASE_GRANT","source_sha":"055dd826c0d4654099b40e8b39bce0239e63d4b6","web":{"version":"3.3.23","source_receipt":"d173_e294_web3323_rollback","owner_attested_stable":true},"android":{"version_code":128,"release_tag":"beta-vc128","release_id":439814592,"owner_attested_stable":true},"agent":{"version":197,"release_tag":"relay-agent-v197","release_id":483049949,"github_prerelease":true,"owner_attested_stable":true},"verification":"SOURCE_WEB_AGENT_AND_PUBLISHED_TAG_METADATA_CHECKED__NO_NEW_LIVE_OR_FIELD_TEST","ci":"V011_CODE_CANDIDATE_PENDING_CI","d172":"INDEPENDENT_HOLD","stable":"OWNER_GATED","release_authorization":false,"ota":"UNCHANGED","full_ci_v1":"DEFERRED_TO_USAGE_RENEWAL"},\n'
    expected_state=original_state.replace(old_ci,new_ci,1).replace("{\n","{\n"+baseline_line,1)
    require(original_state.count(old_ci)==1 and (ROOT/"ops/project-state.json").read_text()==expected_state,"1044 exact CI status and stable baseline evidence only")
    for path,digest in ROUTED_1044.items():
        require(hashlib.sha256((ROOT/path).read_bytes()).hexdigest()==digest,"1044 unexpected CI routing drift "+path)
    previous=json.loads(subprocess.check_output(["git","show",BASE_1044+":ops/project-state.json"],cwd=ROOT))
    current=json.loads((ROOT/"ops/project-state.json").read_text())
    candidate=current.pop("parallel_pda_spec_locked_n4_metadata",{})
    current.pop("ci_essential_v01_baseline")
    require(current==previous and candidate.get("branch")==BRANCH_1044 and candidate.get("base_main_sha")==BASE_1044
            and candidate.get("production_deployed") is False and candidate.get("field_pass") is False
            and candidate.get("owner_pass") is False and candidate.get("d172")=="INDEPENDENT_HOLD"
            and candidate.get("ota")=="UNCHANGED_OPTIONAL","1044 exact state isolation")
    print("PDAM_1044_EXACT_SOURCE_PASS__NO_DEPLOY_PERMISSION")

def metadata_preflight():
    require(os.environ.get("GITHUB_REPOSITORY")=="tamnv2/supra-inventory" and os.environ.get("GITHUB_EVENT_NAME")=="pull_request","1044 PR source only")
    pr=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    require(pr["number"]==1044 and pr["head"]["ref"]==BRANCH_1044 and pr["base"]["ref"]=="main" and pr["base"]["sha"]==BASE_1044,"1044 exact PR/base")
    require(all(pr[k]["repo"]["full_name"]=="tamnv2/supra-inventory" for k in ("head","base")),"1044 exact repo")
    verify_1044_scope(pr["head"]["sha"])

# Only exact, observed historical failures for PR 1044 may be classified
# as inherited, and only if the same test actually produces the same output on
# the pinned main tree. All other regressions still fail closed.
INHERITED_1044 = {
    # These outdated UI source assertions fail on the pinned main as well.
    # This is a scope comparison, not a claim that the legacy products passed.
    "Web operational": ["WEB_OPERATIONAL_REGRESSION_FAIL: missing trend surface: dashboardData?.timeline"],
    "Android operational": ["ANDROID_OPERATIONAL_REGRESSION_FAIL: missing E179 upper half: overview.RowStyles[0].Height = 50F"],
    "D167": ["Owner NOT PASS: SLA three compact steps and two policy columns"],
    "D170": ["D170 and D171 next signed fleet shares one official origin and original Firebase identity"],
    "UI Design": ["UI_DESIGN_GUARD_FAIL: agent_d137_weighted_left_regions, agent_d130_live_resource_clock, web_d122_shift_operations, web_d059_corporate_header, web_legacy_dashboard_composition, web_d063_merged_workspaces, web_d068_clean_log_summary, web_d107_richer_reporting"],
}

def compare_1044(name):
    metadata_preflight()
    require(name in INHERITED_1044,"1044 unsupported historical check")
    legacy_ui_commands = {
        "Web operational": ("tools/web_operational_regression.py", "WEB_OPERATIONAL_REGRESSION_FAIL"),
        "Android operational": ("tools/android_operational_regression.py", "ANDROID_OPERATIONAL_REGRESSION_FAIL"),
    }
    python_failure = "UI_DESIGN_GUARD_FAIL" if name == "UI Design" else ""
    if name in legacy_ui_commands:
        script, python_failure = legacy_ui_commands[name]
        command = ["python3", script]
    else:
        command = COMMANDS[name]
    def run(cwd):
        proc=subprocess.run(command,cwd=cwd,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=120)
        raw=proc.stdout.replace(str(cwd),"<TREE>")
        # TAP reports wall-clock timings; compare the rest verbatim, including
        # failing assertion messages, expected/actual values, and stack traces.
        stable=re.sub(r"(?m)^[ \t]*(?:duration_ms:|# duration_ms) .*\n?", "", raw)
        stable=re.sub(r"(?m)^\(node:\d+\)", "(node:<PID>)", stable)
        failures=(re.findall(r"^"+re.escape(python_failure)+r": .+$",raw,re.M) if python_failure
                  else re.findall(r"^not ok \d+ - (.+)$",raw,re.M))
        return proc.returncode,failures,stable,raw
    with tempfile.TemporaryDirectory() as d:
        base=Path(d)/"base"
        git("worktree","add","--detach",str(base),BASE_1044)
        try:
            old=run(base)
            new=run(ROOT)
        finally:
            git("worktree","remove","--force",str(base))
    print("PDAM_1044_BASELINE_OUTPUT",name,old[0], "\n"+old[3])
    print("PDAM_1044_CANDIDATE_OUTPUT",name,new[0], "\n"+new[3])
    if old[0]==new[0]==0:
        print("PDAM_1044_BOTH_PASS",name)
        return
    if name=="D170" and old[0]==1 and new[0]==0 and old[1]==INHERITED_1044[name]:
        print("PDAM_1044_STALE_VERSION_ASSERTION_REPAIRED",name)
        return
    require(old[0]==new[0]==1 and old[1]==new[1]==INHERITED_1044[name] and old[2]==new[2],
            "1044 new, changed or unclassified historical failure "+name)
    print("PDAM_1044_INHERITED_FAIL_NOT_PRODUCT_PASS",name)

def main():
    event=json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    pr=event["pull_request"]
    head=pr["head"]["sha"]
    successor=pr["number"]==1024 and pr["head"]["ref"]=="feat/pda-relay-simple-enrollment-042"
    maintenance=pr["number"]==1027 and pr["head"]["ref"]==BRANCH_043
    realtime=pr["number"]==1028 and pr["head"]["ref"]==BRANCH_044
    repair=pr["number"]==1029 and pr["head"]["ref"]=="fix/pda-044-deploy-yaml-gate"
    unified_lock=pr["number"]==1030 and pr["head"]["ref"]==BRANCH_UNIFIED_LOCK
    field_feedback=pr["number"]==1031 and pr["head"]["ref"]==BRANCH_1031
    deletion_protocol=pr["number"]==1032 and pr["head"]["ref"]==BRANCH_1032
    session_link=pr["number"]==1036 and pr["head"]["ref"]==BRANCH_1036
    authenticator=pr["number"]==1037 and pr["head"]["ref"]==BRANCH_1037
    condition_journal=pr["number"]==1040 and pr["head"]["ref"]==BRANCH_1040
    metadata=pr["number"]==1044 and pr["head"]["ref"]==BRANCH_1044
    backend_v2=pr["number"]==1055 and pr["head"]["ref"]==BRANCH_1055
    require(metadata or condition_journal or authenticator or session_link or deletion_protocol or field_feedback or unified_lock or repair or realtime or maintenance or successor or backend_v2 or (pr["number"]==1020 and pr["head"]["ref"]=="feat/pda-manager-040-relay"),"exact PR")
    base_sha=BASE_043 if realtime and pr["base"]["ref"]=="main" else (BASE_044 if realtime else (BASE_043 if maintenance else (BASE_042 if successor else BASE)))
    if unified_lock: base_sha=BASE_UNIFIED_LOCK
    if field_feedback: base_sha=BASE_1031
    if deletion_protocol: base_sha=BASE_1032
    if session_link: base_sha=BASE_1036
    if authenticator: base_sha=BASE_1037
    if condition_journal: base_sha=BASE_1040
    if metadata: base_sha=BASE_1044
    if backend_v2: base_sha=BASE_1055
    if repair:
        from pda_manager_044_release_gate import ORIGINAL_MERGE, repair_preflight
        base_sha=ORIGINAL_MERGE
    require((pr["base"]["ref"],pr["base"]["sha"]) in (((BRANCH_043,BASE_044),("main",BASE_043)) if realtime else (("main",base_sha),)),"base changed; reconcile first")
    require(pr["head"]["repo"]["full_name"]==pr["base"]["repo"]["full_name"]=="tamnv2/supra-inventory","repository")
    if metadata: metadata_preflight()
    elif backend_v2: verify_1055_scope(head)
    elif condition_journal: condition_journal_preflight()
    elif authenticator: authenticator_preflight()
    elif session_link: verify_1036_scope(head)
    elif deletion_protocol: verify_1032_scope(head)
    elif field_feedback: verify_1031_scope(head)
    elif unified_lock: verify_unified_lock_scope(head)
    elif repair: repair_preflight()
    elif realtime: verify_044_scope(head)
    elif maintenance: verify_043_scope(head)
    elif successor: verify_042_scope(head)
    else: verify_scope(head)
    print("PDAM_EXACT_SOURCE_ISOLATION_PASS (not deployment authorization)")
    evidence={"base":base_sha,"head":head,"unchanged_other_source":True,"historical":{}}
    with tempfile.TemporaryDirectory() as d:
        base=Path(d)/"base"
        git("worktree","add","--detach",str(base),base_sha)
        try:
            for name,command in COMMANDS.items():
                old_result=signature(command,base)
                new_result=signature(command,ROOT)
                classified=bool(old_result["tests"] or old_result["denials"] or old_result["errors"])
                match=old_result==new_result and old_result["exit"]!=0 and classified
                result="INHERITED_FAIL" if match else ("BOTH_PASS" if old_result["exit"]==new_result["exit"]==0 else "REVIEW_REQUIRED")
                if metadata and name in ("D170","E019") and old_result["exit"]==1 and old_result["tests"]==INHERITED_1044["D170"] and new_result["exit"]==0:
                    result="STALE_VERSION_ASSERTION_REPAIRED"
                evidence["historical"][name]={"result":result,"baseline":old_result,"candidate":new_result}
                print("PDAM_HISTORICAL_REVIEW",name,result)
        finally:
            git("worktree","remove","--force",str(base))
    evidence["legacy_scope_denials_not_waived"]=["E127","E086","E109","E175","E541"]
    Path("pda-manager-source-review.json").write_text(json.dumps(evidence,indent=2)+"\n")
    print("PDAM_REVIEW_EVIDENCE_WRITTEN; no global PASS inference")
    require(all(v["result"]!="REVIEW_REQUIRED" for v in evidence["historical"].values()),"new or unclassified historical regression")
if __name__=="__main__":
    import sys
    if sys.argv[1:]==["--1044-preflight"]:
        metadata_preflight()
    elif sys.argv[1:]==["--spec-locked-preflight"]:
        spec_locked_preflight()
    elif len(sys.argv)==3 and sys.argv[1]=="--1044-compare":
        compare_1044(sys.argv[2])
    elif sys.argv[1:]==["--1040-preflight"]:
        condition_journal_preflight()
    elif sys.argv[1:]==["--1055-preflight"]:
        backend_v2_preflight()
    elif sys.argv[1:]==["--043-preflight"]:
        maintenance_preflight()
    elif sys.argv[1:]==["--044-preflight"]:
        realtime_preflight()
    elif sys.argv[1:]==["--unified-lock-preflight"]:
        unified_lock_preflight()
    elif sys.argv[1:]==["--1031-preflight"]:
        field_feedback_preflight()
    elif sys.argv[1:]==["--1032-preflight"]:
        deletion_protocol_preflight()
    elif sys.argv[1:]==["--1036-preflight"]:
        session_link_preflight()
    elif sys.argv[1:]==["--1037-preflight"]:
        authenticator_preflight()
    elif not sys.argv[1:]:
        main()
    else:
        raise SystemExit("unsupported source-review option")
