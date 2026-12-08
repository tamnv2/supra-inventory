#!/usr/bin/env python3
"""D172 exact Owner-scoped release gate; no D171 grants reused."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

ROOT=Path(__file__).resolve().parents[1]
BASELINE="8f3b691abd1c3c1ea96d84d3c819e0b152f48c5e"
ALLOWED={
    "service/src/index.ts","service/src/auth.ts","service/src/core.ts",
    "service/src/obpp1291-core.ts","service/src/obpp1291-sheets.ts",
    ".github/workflows/deploy-beta.yml",
    ".github/workflows/deploy-beta-firestore.yml",
    ".github/workflows/verify-d171-agent-code-only.yml",
    ".github/workflows/d172-obpp1291-android.yml",
    ".github/workflows/d172-obpp1291-backend.yml",
    ".github/workflows/release-obpp1291.yml",
    "tools/d167_release_gate.py","tools/d172_release_gate.py",
}
def git(*args):
    return subprocess.run(["git",*args],cwd=ROOT,text=True,capture_output=True,check=False)
def deny(msg):
    raise SystemExit("D172_RELEASE_DENIED: "+msg)
def check(component,preflight=False):
    path=ROOT/"ops/d172-release-authorization.json"
    if not path.is_file():deny("receipt absent")
    r=json.loads(path.read_text(encoding="utf-8"))
    if r.get("change_id")!="D172" or r.get("owner_reference")!="OWNER_EXPLICIT_D172_20261022_GITHUB_OTA_AND_COMPLETE_APP_DEPLOY":deny("wrong authority")
    if r.get("status")!="OWNER_EXPLICIT_DEPLOY_APPROVED":deny("not approved")
    if r.get("approved_components")!=["worker","android"] or component not in r["approved_components"]:deny("scope not exact")
    for key in ("stable_worker_deploy_permission","stable_deploy_permission","firebase_rules_mutation",
                "existing_inventory_ota_mutation","d170_d171_owner_pass","field_pass","owner_pass"):
        if r.get(key) is not False:deny("scope/pass status mismatch: "+key)
    if r.get("sheet_identity_mode")!="REGISTERED_PRIVATE_SHEET_SHA256_FINGERPRINT":deny("sheet identity mismatch")

    # E064 R3: Owner-approved exact header resilience. R2 and earlier
    # receipts remain immutable and cannot authorize this new source.
    e064r3=r.get("e064_r3_obpp_sheet_header_resilience")
    if e064r3 is not None:
        expected={
            "checkpoint": "D172-E064-R3",
            "status": "OWNER_EXPLICIT_WORKER_ONLY_DEPLOY_APPROVED",
            "owner_reference": "OWNER_20261208_D172_E064_AUTO_RESTORE_SHEET_HEADERS",
            "approved_components": ["worker"],
            "baseline_main": "6c50cf71150f09ca9fabc7dee5ecd358aa254dee",
            "production_baseline": "1ad55bb30f65d2e4e374692401f9ae102e0769d8",
            "reviewed_source_sha": "09327bfcc15801321da3542d6e06c54cec69a1ce",
            "reviewed_pr": 1008,
            "only_existing_registered_worker": True,
            "android_apk_release": False,
            "registered_sheet_columns_unchanged": True,
            "core_authoritative": True,
            "google_sheet_one_way_mirror": True,
            "new_provider_resources": False,
            "web_agent_inventory_android_mutation": False,
            "firebase_rules_mutation": False,
            "stable_mutation": False,
            "production_data_reset": False,
            "production_synthetic_records": False,
            "field_pass": False,
            "owner_pass": False,
            "d172_lifecycle": "PENDING_HOLD",
            "release_merge_subject_prefix": "D172-E064_WORKER_ONLY:",
            "source_paths": ["service/src/obpp1291-sheets.ts","tests/d172-e014-obpp-sheet-contract.test.mjs","tests/d172-e038-qr-draft-note-dedupe.test.mjs"],
        }
        for key,value in expected.items():
            if e064r3.get(key)!=value:deny("E064 R3 Owner/scope/source mismatch: "+key)
        if component!="worker":deny("E064 R3 Worker ONLY; APK release denied")
        base=expected["baseline_main"];pin=expected["reviewed_source_sha"];prod=expected["production_baseline"]
        for commit in (base,pin,prod):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E064 R3 source ancestry missing")
        runtime=("service/","web/","android/","relay-agent/","relay-agent-webview2-host/",
                 "firebase/","functions/","obpp1291/","ops/apps-script/")
        unchanged=git("diff","--name-only",prod,base,"--",*runtime)
        if unchanged.returncode or unchanged.stdout.strip():
            deny("E064 R3 unrelated runtime differs from verified Production baseline")
        protected=(*runtime,".github/workflows/","tools/","tests/")
        reviewed=git("diff","--name-only",base,pin,"--",*protected)
        if reviewed.returncode or set(reviewed.stdout.splitlines())!=set(expected["source_paths"]):
            deny("E064 R3 reviewed executable paths not exact")
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        if after.returncode or set(after.stdout.splitlines())!={"tools/d172_release_gate.py",".github/workflows/release-obpp1291.yml"}:
            deny("E064 R3 post-pin executable drift")
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E064 R3 Worker requires protected main push")
            parents=git("rev-list","--parents","-n","1","HEAD").stdout.split()
            if len(parents)!=3 or parents[1]!=base:deny("E064 R3 requires protected merge from exact reviewed main")
            if not git("log","-1","--pretty=%s").stdout.strip().startswith(expected["release_merge_subject_prefix"]):
                deny("E064 R3 Worker-only protected merge marker missing")
        print("D172_E064_R3_OWNER_PINNED_WORKER_ONLY_PASS "+pin[:12])
        return

    # E064 R2: same scoped Owner authorization, corrective Worker-only release.
    e064r2=r.get("e064_r2_obpp_sheet_sync_release")
    if e064r2 is not None:
        expected={
            "checkpoint": "D172-E064-R2",
            "status": "OWNER_AUTHORIZED_E064_CORRECTIVE_WORKER_ONLY",
            "owner_reference": "OWNER_20261203_D172_E064_RESTORE_SHEET_SYNC",
            "approved_components": [
                "worker"
            ],
            "baseline_main": "75f82e198bde016c36eb08eaba1ef956ee2e6bc2",
            "reviewed_source_sha": "6c31776b4807797a6eb47bfef213fc0ce3f91fcb",
            "reviewed_pr": 999,
            "only_existing_registered_worker": True,
            "android_apk_release": False,
            "registered_sheet_columns_unchanged": True,
            "core_authoritative": True,
            "google_sheet_one_way_mirror": True,
            "new_provider_resources": False,
            "web_agent_inventory_android_mutation": False,
            "firebase_rules_mutation": False,
            "stable_mutation": False,
            "production_data_reset": False,
            "production_synthetic_records": False,
            "field_pass": False,
            "owner_pass": False,
            "d172_lifecycle": "PENDING_HOLD",
            "release_merge_subject_prefix": "D172-E064_WORKER_ONLY:",
            "source_paths": [
                "service/src/obpp1291-core.ts",
                "service/src/obpp1291-sheets.ts",
                "service/src/index.ts",
                "tests/d172-e014-obpp-sheet-contract.test.mjs",
                "tests/d172-e063-live-sync-status.test.mjs"
            ]
        }
        for key,value in expected.items():
            if e064r2.get(key)!=value:deny("E064 R2 Owner/scope/source mismatch: "+key)
        if component!="worker":deny("E064 R2 Worker ONLY; APK release denied")
        base=expected["baseline_main"];pin=expected["reviewed_source_sha"]
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E064 R2 source ancestry missing")
        protected=("service/","web/","android/","relay-agent/","relay-agent-webview2-host/",
                   "firebase/","functions/","obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        reviewed=git("diff","--name-only",base,pin,"--",*protected)
        if reviewed.returncode or set(reviewed.stdout.splitlines())!=set(expected["source_paths"]):
            deny("E064 R2 reviewed executable paths not exact")
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        if after.returncode or set(after.stdout.splitlines())!={"tools/d172_release_gate.py",".github/workflows/release-obpp1291.yml"}:
            deny("E064 R2 post-pin executable drift")
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E064 R2 Worker requires protected main push")
            parents=git("rev-list","--parents","-n","1","HEAD").stdout.split()
            if len(parents)!=3 or parents[1]!=base:deny("E064 R2 requires protected merge from exact reviewed main")
            if not git("log","-1","--pretty=%s").stdout.strip().startswith(expected["release_merge_subject_prefix"]):
                deny("E064 R2 Worker-only protected merge marker missing")
        print("D172_E064_R2_OWNER_PINNED_WORKER_ONLY_PASS "+pin[:12])
        return

    # E064: explicit isolated Worker-only recovery; never reuse E063 APK grant.
    e064=r.get("e064_obpp_sheet_sync_release")
    if e064 is not None:
        expected={
            "checkpoint": "D172-E064",
            "status": "OWNER_EXPLICIT_WORKER_ONLY_DEPLOY_APPROVED",
            "owner_reference": "OWNER_20261203_D172_E064_RESTORE_SHEET_SYNC",
            "approved_components": [
                "worker"
            ],
            "baseline_main": "f9265f2eb8fb250b4683cbfae31edfaf1e267653",
            "production_baseline": "e450aef40929076706d92333848202af04f86100",
            "reviewed_source_sha": "77d9642f4a540849cc67d5063f7f9dcedf17bc4d",
            "reviewed_pr": 997,
            "only_existing_registered_worker": True,
            "android_apk_release": False,
            "registered_sheet_columns_unchanged": True,
            "core_authoritative": True,
            "google_sheet_one_way_mirror": True,
            "new_provider_resources": False,
            "web_agent_inventory_android_mutation": False,
            "firebase_rules_mutation": False,
            "stable_mutation": False,
            "production_data_reset": False,
            "production_synthetic_records": False,
            "field_pass": False,
            "owner_pass": False,
            "d172_lifecycle": "PENDING_HOLD",
            "release_merge_subject_prefix": "D172-E064_WORKER_ONLY:",
            "source_paths": [
                "service/src/obpp1291-core.ts",
                "service/src/obpp1291-sheets.ts",
                "service/src/index.ts",
                "tests/d172-e014-obpp-sheet-contract.test.mjs",
                "tests/d172-e063-live-sync-status.test.mjs"
            ]
        }
        for key,value in expected.items():
            if e064.get(key)!=value:deny("E064 Owner/scope/source mismatch: "+key)
        if component!="worker":deny("E064 Worker ONLY; APK release denied")
        base=expected["baseline_main"];pin=expected["reviewed_source_sha"];prod=expected["production_baseline"]
        for commit in (base,pin,prod):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E064 source ancestry missing")
        protected=("service/","web/","android/","relay-agent/","relay-agent-webview2-host/",
                   "firebase/","functions/","obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        previous=git("diff","--name-only",prod,base,"--",*protected)
        if previous.returncode or previous.stdout.strip():deny("E064 baseline differs from last verified Production executable source")
        reviewed=git("diff","--name-only",base,pin,"--",*protected)
        if reviewed.returncode or set(reviewed.stdout.splitlines())!=set(expected["source_paths"]):
            deny("E064 reviewed executable paths not exact")
        allowed_after={"tools/d172_release_gate.py",".github/workflows/deploy-beta.yml",".github/workflows/release-obpp1291.yml"}
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        if after.returncode or set(after.stdout.splitlines())!=allowed_after:deny("E064 post-pin executable drift")
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E064 Worker requires protected main push")
            parents=git("rev-list","--parents","-n","1","HEAD").stdout.split()
            if len(parents)!=3 or parents[1]!=base:deny("E064 requires protected merge from exact reviewed main")
            if not git("log","-1","--pretty=%s").stdout.strip().startswith(expected["release_merge_subject_prefix"]):
                deny("E064 Worker-only protected merge marker missing")
        print("D172_E064_OWNER_PINNED_WORKER_ONLY_SYNC_RECOVERY_PASS "+pin[:12])
        return

    # E063: Owner 10/11/2026 approved live status fixes and independent release.
    # The separate E061 Android-only and E060 Worker-only receipts may never
    # authorize this combined Worker+OBPP Android release.
    e063=r.get("e063_obpp_sync_live_status_release")
    if e063 is not None:
        expected={
            "checkpoint":"D172-E063","status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261110_D172_E063_FIX_LIVE_SYNC_STATUS_AND_IMMEDIATE_OPERATION_UI_RELEASE",
            "approved_components":["worker","android"],
            "baseline_main":"62a713881f7aafe2c09e8103f5769416677efee4",
            "reviewed_source_sha":"5abbac639c8f676962000804f59e3b3ff8b1354e",
            "reviewed_pr":890,
            "app_package":"cd.cc.supra.obpp1291",
            "ota_channel":"obpp1291-latest",
            "only_existing_registered_worker":True,
            "registered_sheet_columns_unchanged":True,
            "core_authoritative":True,"google_sheet_one_way_mirror":True,
            "new_provider_resources":False,"web_agent_inventory_android_mutation":False,
            "firebase_rules_mutation":False,"stable_mutation":False,
            "production_synthetic_200_seed":False,"production_data_reset":False,
            "test_only_isolated_200_records_allowed":True,
            "field_pass":False,"owner_pass":False,"d172_lifecycle":"PENDING_HOLD",
            "release_merge_subject_prefix":"D172-E063_RELEASE:",
            "source_paths":[
                "service/src/obpp1291-core.ts",
                "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
                "tests/d172-e063-live-sync-status.test.mjs",
                ".github/workflows/d172-obpp1291-android.yml",
                ".github/workflows/d172-obpp1291-backend.yml",
            ],
            "objective":"CORE_GOOGLE_ACK_PUBLISHES_DURABLE_SYNC_STATUS_DELTA__ANDROID_OPERATION_STATUS_UPDATES_WITHOUT_TAB_SWITCH",
            "release_sequence":"EXACT_HEAD_D172_SHARED_CI__OWNER_PIN__PROTECTED_MERGE__EXISTING_WORKER_EXACT_SHA_AND_READY__SIGNED_OBPP_V12_OTA__OWNER_REAL_PDA_FIELD",
        }
        for key,value in expected.items():
            if e063.get(key)!=value:deny("E063 Owner-scope receipt mismatch: "+key)
        if component not in expected["approved_components"]:
            deny("E063 component not authorized")
        base=expected["baseline_main"];pin=expected["reviewed_source_sha"]
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E063 reviewed baseline or source pin not on release branch")
        protected=("service/","web/","android/","relay-agent/","relay-agent-webview2-host/",
                   "firebase/","functions/","obpp1291/",".github/workflows/","tools/",
                   "tests/","ops/apps-script/")
        reviewed=git("diff","--name-only",base,pin,"--",*protected)
        if reviewed.returncode or set(reviewed.stdout.splitlines())!=set(expected["source_paths"]):
            deny("E063 reviewed executable source widened beyond authorized 2 fixes")
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        permitted_after={"tools/d172_release_gate.py",".github/workflows/deploy-beta.yml",
                         ".github/workflows/release-obpp1291.yml"}
        if after.returncode or set(after.stdout.splitlines())-permitted_after:
            deny("E063 code drift after pinned CI source")
        service=(ROOT/"service/src/obpp1291-core.ts").read_text(encoding="utf-8")
        android=(ROOT/"obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt").read_text(encoding="utf-8")
        if "backfillLegacyObppSyncBadges(state)" not in service or "trackRecordChange(state,b.ref_id,\"UPSERT\")" not in service:
            deny("E063 Core Sheet ACK delta missing")
        if "status.text = value" not in android or "ObppHistoryStore.removeAcknowledged" not in android:
            deny("E063 Android immediate status/confirmed delete missing")
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E063 release allowed only after protected main merge")
            subject=git("log","-1","--pretty=%s").stdout.strip()
            if not subject.startswith(expected["release_merge_subject_prefix"]):
                deny("E063 exact protected release marker missing")
        print("D172_E063_OWNER_PINNED_WORKER_ANDROID_LIVE_STATUS_PASS "+component+" "+pin[:12])
        return
    # D172-E061: APK-only navigation / OTP presentation correction.
    # This is not E060 Worker permission, nor a new Provider or Firebase change.
    e061=r.get("e061_obpp_login_ui_release")
    if e061 is not None and component=="android":
        expected={
            "checkpoint":"D172-E061",
            "status":"OWNER_EXPLICIT_ANDROID_ONLY_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261109_D172_E061_OBPP_LOGIN_NAVIGATION_AND_PENDING_OTP_APPROVAL",
            "baseline_main":"dc3bb4a9aea7693a7e006d860e2fc9632251de0d",
            "reviewed_source_sha":"234247c31020dbd6751c6966d565da604b509eb5",
            "approved_components":["android"],
            "app_package":"cd.cc.supra.obpp1291",
            "ota_channel":"obpp1291-latest",
            "expected_existing_worker_sha":"07da381aba617644d90df1f72651fc2bd5876b68",
            "expected_existing_worker_receipt_run":42644816525,
            "existing_worker_deploy":False,
            "web_runtime_mutation":False,
            "inventory_agent_android_mutation":False,
            "firebase_rules_mutation":False,
            "google_sheet_mutation":False,
            "new_provider_resources":False,
            "stable_mutation":False,
            "data_reset":False,
            "field_pass":False,
            "owner_pass":False,
            "release_merge_subject_prefix":"D172-E061_ANDROID_ONLY:",
            "source_paths":[
                "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
                "tests/d172-e061-login-otp-ui.test.mjs",
                ".github/workflows/d172-obpp1291-android.yml",
                ".github/workflows/release-obpp1291.yml",
                "tools/d172_release_gate.py",
            ],
            "objective":"SUCCESS_LOGIN_OPENS_WORKPLACE_BEFORE_ASYNC_CLOUD_REFRESH__CODE_PENDING_409_USES_OTP_MESSAGE",
            "required_gates":"PR_ANDROID_AND_AUTHORITY_STATE_CI_PASS__PINNED_MAIN_MERGE__EXISTING_WORKER_SOURCE_HEALTH__SIGNED_V11_OTA__OWNER_PDA_FIELD",
            "d172_lifecycle":"PENDING_HOLD",
        }
        for key,value in expected.items():
            if e061.get(key)!=value:deny("E061 Owner/scope/source mismatch: "+key)
        base=expected["baseline_main"];pin=expected["reviewed_source_sha"]
        # E061 was squash-merged on protected main. Original approved source
        # pin is preserved in immutable PR #885, not an ancestor of main.
        if git("cat-file","-e",base+"^{commit}").returncode or git("merge-base","--is-ancestor",base,"HEAD").returncode:
            deny("E061 approved baseline not present on main")
        fetched=git("fetch","--no-tags","origin","refs/pull/885/head")
        if fetched.returncode:deny("E061 reviewed PR head not fetchable")
        pr_head=git("rev-parse","FETCH_HEAD").stdout.strip()
        if pr_head!="dfe173899784823f8cbb6276c776dba88819dea4":
            deny("E061 reviewed PR head changed")
        if git("cat-file","-e",pin+"^{commit}").returncode or git("merge-base","--is-ancestor",pin,"FETCH_HEAD").returncode:
            deny("E061 reviewed source pin not in approved PR")
        protected=("service/","web/","android/","relay-agent/","relay-agent-webview2-host/",
                   "firebase/","functions/","obpp1291/",".github/workflows/","tools/",
                   "tests/","ops/apps-script/")
        code=git("diff","--name-only",base,pin,"--",*protected)
        if code.returncode or set(code.stdout.splitlines())!=set(expected["source_paths"]):
            deny("E061 source includes unapproved executable changes")
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        allowed_after={"tools/d172_release_gate.py",".github/workflows/release-obpp1291.yml"}
        if after.returncode or set(after.stdout.splitlines())!=allowed_after:
            deny("E061 executable changes after reviewed source pin")
        kotlin=(ROOT/expected["source_paths"][0]).read_text(encoding="utf-8")
        if "ObppDraftStore.bindUser(this,user)" not in kotlin or "draft=ObppDraftStore.restore(this)" not in kotlin or "showWorkplace()\n                        ObppDiagnostics.event(this,\"LOGIN_SUCCESS\")" not in kotlin:
            deny("E061 post-login immediate navigation missing")
        if 'safeError == "CODE_PENDING_UNTIL_CONSUMED"' not in kotlin:
            deny("E061 OTP-specific 409 display missing")
        workflow=(ROOT/".github/workflows/release-obpp1291.yml").read_text(encoding="utf-8")
        if ".e061_obpp_login_ui_release.expected_existing_worker_sha" not in workflow:
            deny("E061 Android-only existing Worker source check missing")
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E061 signed OTA requires protected main push")
            subject=git("log","-1","--pretty=%s").stdout.strip()
            if not subject.startswith(expected["release_merge_subject_prefix"]):
                deny("E061 APK-only protected merge marker missing")
        print("D172_E061_OWNER_PINNED_ANDROID_ONLY_LOGIN_OTP_PASS "+pin[:12])
        return
    # D172-E060: explicit Owner-scoped end-to-end delete fix. This gate is
    # Worker-only, using the same InventoryCore and private, registered Sheet.
    # It never recycles E059 authorization or signs another OBPP APK.
    e060=r.get("e060_obpp_sheet_delete_mirror_release")
    if e060 is not None:
        expected={
            "checkpoint":"D172-E060",
            "status":"OWNER_EXPLICIT_WORKER_ONLY_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261109_D172_E060_END_TO_END_DELETE_FIX_APPROVAL",
            "baseline_main":"761b0aab7f519ecd457a0e62e95e80d4f530f06d",
            "reviewed_source_sha":"a226645f4b29ded2f0f0e8b4f2ed1800ef395e68",
            "reviewed_pr":883,
            "approved_components":["worker"],
            "only_existing_registered_worker":True,
            "android_apk_release":False,
            "web_runtime_mutation":False,
            "inventory_agent_android_mutation":False,
            "firebase_rules_mutation":False,
            "sheet_business_mutation_only_by_existing_d172_outbox":True,
            "new_provider_resources":False,
            "stable_mutation":False,
            "data_reset":False,
            "field_pass":False,
            "owner_pass":False,
            "release_merge_subject_prefix":"D172-E060_WORKER_ONLY:",
            "source_ci":{
                "d172_backend":42641585796,
                "shared_d173_e123":42641585539,
                "authority":42641586792,
                "state":42641585666
            },
            "corrective_scope":"OBPP_OUTBOX_DELETE_PRIORITY_AND_VERIFIED_BATCH_GOOGLE_SHEET_DELETE__STRICT_AK_AE__NO_APK",
            "field_verification":"AUTHENTICATED_OBPP_HISTORY_CORE_DELETE_AND_REGISTERED_SHEET_BUSINESS_IDS_REMOVED__OWNER_PDA_V10",
            "d172_lifecycle":"PENDING_HOLD"
        }
        for key,value in expected.items():
            if e060.get(key)!=value:deny("E060 Owner/scope/source mismatch: "+key)
        if component!="worker":deny("E060 is Worker ONLY; Android release denied")
        base=expected["baseline_main"];pin=expected["reviewed_source_sha"]
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E060 reviewed source ancestry missing")
        protected=("service/","web/","android/","relay-agent/","relay-agent-webview2-host/",
                   "firebase/","functions/","obpp1291/",".github/workflows/","tools/",
                   "tests/","ops/apps-script/")
        reviewed={
            "service/src/obpp1291-core.ts",
            "service/src/obpp1291-sheets.ts",
            "tests/d172-e014-obpp-sheet-contract.test.mjs"
        }
        source_diff=git("diff","--name-only",base,pin,"--",*protected)
        if source_diff.returncode or set(source_diff.stdout.splitlines())!=reviewed:
            deny("E060 reviewed executable paths do not match exact Owner-scoped patch")
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        allowed_after={
            "tools/d172_release_gate.py",
            ".github/workflows/deploy-beta.yml",
            ".github/workflows/release-obpp1291.yml"
        }
        if after.returncode or set(after.stdout.splitlines())!=allowed_after:
            deny("E060 source changed after reviewed pin")
        source=git("show",pin+":service/src/obpp1291-core.ts")
        mirror=git("show",pin+":service/src/obpp1291-sheets.ts")
        if source.returncode or "CASE kind WHEN 'RECORD_DELETE' THEN 0" not in source.stdout:
            deny("E060 missing reviewed business-delete outbox priority")
        if mirror.returncode or "syncDeletedGroup" not in mirror.stdout or "OBPP_SHEET_DELETE_VERIFY_FAILED" not in mirror.stdout:
            deny("E060 missing verified batched physical-row Sheet deletions")
        def exact_workflow_patch(path,old,new):
            prior=git("show",pin+":"+path)
            if prior.returncode or prior.stdout.count(old)!=1:
                deny("E060 workflow source not uniquely pinned: "+path)
            current=(ROOT/path).read_text(encoding="utf-8")
            if current!=prior.stdout.replace(old,new):
                deny("E060 workflow modified outside exact release-only condition: "+path)
        exact_workflow_patch(
            ".github/workflows/deploy-beta.yml",
            '== D172-E059_WORKER_ONLY:* ]]; then',
            '== D172-E059_WORKER_ONLY:* || "$(git log -1 --format=%s)" == D172-E060_WORKER_ONLY:* ]]; then'
        )
        exact_workflow_patch(
            ".github/workflows/release-obpp1291.yml",
            "!startsWith(github.event.head_commit.message, 'D172-E059_WORKER_ONLY:') }}",
            "!startsWith(github.event.head_commit.message, 'D172-E059_WORKER_ONLY:') && !startsWith(github.event.head_commit.message, 'D172-E060_WORKER_ONLY:') }}"
        )
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E060 Worker deploy requires protected main push")
            subject=git("log","-1","--pretty=%s").stdout.strip()
            if not subject.startswith(expected["release_merge_subject_prefix"]):
                deny("E060 exact Worker-only protected merge marker missing")
        print("D172_E060_OWNER_PINNED_WORKER_ONLY_END_TO_END_DELETE_PASS "+pin[:12])
        return
    # D172-E059: Owner explicitly approved the existing Worker ONLY to repair
    # v10 history SQLite readiness. E057's Android+Worker source pin MUST NOT
    # authorize this different shared-Core hotfix.
    e059=r.get("e059_obpp_v10_http500_worker_hotfix")
    if e059 is not None:
        expected={
            "checkpoint":"D172-E059",
            "status":"OWNER_EXPLICIT_WORKER_ONLY_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261109_D172_E059_HTTP500_WORKER_ONLY_HOTFIX_APPROVAL",
            "baseline_main":"4a7d84d41ded6d6fba14b3f0320efe9350c5f1e3",
            "reviewed_source_sha":"c4380eb1eeebb09e767b0d0ba66444fec834ce9c",
            "reviewed_pr":881,
            "approved_components":["worker"],
            "only_existing_registered_worker":True,
            "android_apk_release":False,
            "web_runtime_mutation":False,
            "inventory_agent_android_mutation":False,
            "firebase_rules_mutation":False,
            "sheet_business_mutation":False,
            "new_provider_resources":False,
            "stable_mutation":False,
            "data_reset":False,
            "field_pass":False,
            "owner_pass":False,
            "release_merge_subject_prefix":"D172-E059_WORKER_ONLY:",
            "source_ci":{
                "d172_backend":42634935557,
                "shared_d173_e086":42634935456,
                "shared_d173_e123":42634935273,
                "authority":42634935255,
                "state":42634935472
            },
            "corrective_scope":"SERVICE_CORE_E097_FASTPATH_ONLY__CREATE_EXISTING_OBPP_E057_HISTORY_TABLE_AND_INDEX__NO_ANDROID",
            "field_verification":"WORKER_HEALTH_SHA__AUTHORIZED_OBPP_HISTORY_AND_CHANGE_GET__PDA_V10_OWNER_TEST"
        }
        for key,value in expected.items():
            if e059.get(key)!=value:deny("E059 Owner/source scope mismatch: "+key)
        if component!="worker":deny("E059 only allows Worker; no Android APK")
        base=expected["baseline_main"];pin=expected["reviewed_source_sha"]
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E059 reviewed source ancestry missing")
        protected=("service/","web/","android/","relay-agent/","relay-agent-webview2-host/",
                   "firebase/","functions/","obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        reviewed={
            "service/src/core.ts",
            "tools/d173_e097_startup_regression.mjs",
            "tests/d172-e059-obpp-v10-schema-fastpath.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml"
        }
        diff=git("diff","--name-only",base,pin,"--",*protected)
        if diff.returncode or set(diff.stdout.splitlines())!=reviewed:
            deny("E059 reviewed executable paths differ from approved D172 hotfix")
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        permitted_after={
            "tools/d172_release_gate.py",
            ".github/workflows/deploy-beta.yml",
            ".github/workflows/release-obpp1291.yml"
        }
        if after.returncode or set(after.stdout.splitlines())!=permitted_after:
            deny("E059 protected code changed after reviewed source pin")
        source=git("show",pin+":service/src/core.ts")
        if source.returncode or "obpp_record_changes" not in source.stdout or "obpp_records_page_idx" not in source.stdout:
            deny("E059 reviewed Core readiness missing both v10 schema objects")
        # Exact one-condition edits only: preserve deployed Web 10-slot runtime
        # and suppress the independent signed-APK workflow for this Worker fix.
        def exact_workflow_patch(path,old,new):
            before=git("show",pin+":"+path)
            if before.returncode or before.stdout.count(old)!=1:
                deny("E059 workflow source not uniquely pinned: "+path)
            current=(ROOT/path).read_text(encoding="utf-8")
            if current!=before.stdout.replace(old,new):
                deny("E059 workflow contains a non-approved edit: "+path)
        exact_workflow_patch(
            ".github/workflows/deploy-beta.yml",
            '== D172-E057_RELEASE:* ]]; then',
            '== D172-E057_RELEASE:* || "$(git log -1 --format=%s)" == D172-E059_WORKER_ONLY:* ]]; then'
        )
        exact_workflow_patch(
            ".github/workflows/release-obpp1291.yml",
            "!startsWith(github.event.head_commit.message, 'D172-E048_WORKER_ONLY:') }}",
            "!startsWith(github.event.head_commit.message, 'D172-E048_WORKER_ONLY:') && !startsWith(github.event.head_commit.message, 'D172-E059_WORKER_ONLY:') }}"
        )
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E059 Worker release requires protected main push")
            subject=git("log","-1","--pretty=%s").stdout.strip()
            if not subject.startswith(expected["release_merge_subject_prefix"]):
                deny("E059 Worker-only protected main merge marker missing")
        print("D172_E059_OWNER_PINNED_WORKER_ONLY_OBPP_SCHEMA_REPAIR_PASS "+pin[:12])
        return
    # E057: Owner 2026-11-09 approved both bounded bulk delete and
    # device-local full-history read projection. Never borrow E053 permission.
    e057=r.get("e057_history_local_first_release")
    if e057 is not None:
        expected={
            "checkpoint":"D172-E057",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261109_D172_E057_APPROVED_CODE_AND_RELEASE",
            "approved_components":["worker","android"],
            "baseline_main":"1bc53cfee8bfc554e04e6b7d7d4bdc4d90cc0bb1",
            "reviewed_source_sha":"af2505e037ce89cffebd3bfe8cfecd3b66d6ad9a",
            "app_package":"cd.cc.supra.obpp1291",
            "ota_channel":"obpp1291-latest",
            "existing_registered_worker_only":True,
            "new_provider_resources":False,
            "firebase_rules_mutation":False,
            "inventory_web_agent_android_mutation":False,
            "stable_mutation":False,
            "sheet_business_ranges_unchanged":True,
            "local_history_full_cache":True,
            "business_offline_outbox":False,
            "bulk_delete_max":100,
            "bulk_delete_body_cap":16384,
            "release_merge_subject_prefix":"D172-E057_RELEASE:",
            "field_pass":False,
            "owner_pass":False,
        }
        for key,value in expected.items():
            if e057.get(key)!=value:deny("E057 scoped release receipt mismatch: "+key)
        base=expected["baseline_main"];pin=expected["reviewed_source_sha"]
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E057 approved source ancestry not present")
        protected=("service/","web/","android/","relay-agent/","relay-agent-webview2-host/",
                   "firebase/","functions/","obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        approved={
            "service/src/index.ts",
            "service/src/obpp1291-core.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/ObppHistoryStore.kt",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/ObppSessionStore.kt",
            "tests/d172-e053-do-confirm-history-search.test.mjs",
            "tests/d172-e057-history-local-first.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml",
            ".github/workflows/d172-obpp1291-android.yml",
        }
        diff=git("diff","--name-only",base,pin,"--",*protected)
        changed=set(diff.stdout.splitlines())
        if diff.returncode or changed-approved or not {
            "service/src/index.ts","service/src/obpp1291-core.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/ObppHistoryStore.kt",
            "tests/d172-e057-history-local-first.test.mjs",
        }.issubset(changed):
            deny("E057 reviewed source violates OBPP isolation")
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        if after.returncode or set(after.stdout.splitlines())-{
            "tools/d172_release_gate.py",".github/workflows/release-obpp1291.yml",
            ".github/workflows/deploy-beta.yml"
        }:
            deny("E057 protected source drifted after approved pin")
        # This narrow authorized deploy-recovery workflow edit changes only
        # the already-approved D173 E165 Web log contract recognition for E057.
        # It must not change Web source or release any additional subsystem.
        workflow_diff=git("diff","--unified=0",pin,"HEAD","--",".github/workflows/deploy-beta.yml")
        if workflow_diff.returncode:deny("E057 deploy workflow inspection failed")
        changed_lines=[line for line in workflow_diff.stdout.splitlines()
                       if line.startswith(("+","-")) and not line.startswith(("+++","---"))]
        if changed_lines and (len(changed_lines)!=2 or not any(
                line.startswith("-") and "D173-E170_DIAGNOSTICS_PRODUCTION_RELEASE:* ]]; then" in line
                for line in changed_lines) or not any(
                line.startswith("+") and "D172-E057_RELEASE:* ]]; then" in line
                for line in changed_lines)):
            deny("E057 workflow change exceeds D146 Web logging compatibility recovery")
        app=(ROOT/"obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt").read_text(encoding="utf-8")
        core=(ROOT/"service/src/obpp1291-core.ts").read_text(encoding="utf-8")
        worker=(ROOT/"service/src/index.ts").read_text(encoding="utf-8")
        if not all(term in app for term in (
            "ObppHistoryStore.acceptPage","ObppHistoryStore.acceptChanges",
            "ObppHistoryStore.removeAcknowledged", "historyDeleting=true",
            'Chỉ xóa bản ghi đã chọn trên trang đang xem'
        )) or not all(term in core for term in (
            "obpp_record_changes", "maxObppChangeSeq(state)",
            'path==="/obpp1291/records/changes"', "next_cursor:"
        )) or 'bodyCap=path==="/api/obpp1291/records/bulk-delete"?16384:4096' not in worker:
            deny("E057 native/Core/proxy source contract missing")
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E057 release requires protected main push")
            subject=git("log","-1","--pretty=%s").stdout.strip()
            if not subject.startswith(expected["release_merge_subject_prefix"]):
                deny("E057 protected release marker missing")
        print("D172_E057_OWNER_PINNED_HISTORY_LOCAL_FIRST_RELEASE_PASS "+component+" "+pin[:12])
        return

    # E053: Owner 2026-11-07 explicitly ordered a separate D172 OBPP APK
    # release. This is NOT permission inherited from historical E048 Worker-only.
    e053=r.get("e053_duplicate_confirm_history_release")
    if e053 is not None:
        expected={
            "checkpoint":"D172-E053",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261107_D172_E053_DEPLOY_SIGNED_OBPP_AND_REQUIRED_WORKER",
            "approved_components":["worker","android"],
            "baseline_main":"fafce7ab0953241d1ac6768d4670bf5eb5f46ae5",
            "reviewed_source_sha":"7062c1189032e54177ffbca4f773ce76e8fb636b",
            "app_package":"cd.cc.supra.obpp1291",
            "ota_channel":"obpp1291-latest",
            "existing_registered_worker_only":True,
            "no_new_provider_resources":True,
            "firebase_rules_mutation":False,
            "inventory_web_agent_android_mutation":False,
            "stable_mutation":False,
            "field_pass":False,
            "owner_pass":False,
            "release_merge_subject_prefix":"D172-E053_RELEASE:"
        }
        for key,value in expected.items():
            if e053.get(key)!=value:deny("E053 Owner release receipt mismatch: "+key)
        if component not in expected["approved_components"]:
            deny("E053 component not approved")
        base=expected["baseline_main"];pin=expected["reviewed_source_sha"]
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E053 source pin or baseline missing from release HEAD")
        protected=("service/","web/","android/","relay-agent/","relay-agent-webview2-host/",
                   "firebase/","functions/","obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        changed=git("diff","--name-only",base,pin,"--",*protected)
        approved={
            "service/src/obpp1291-core.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "tests/d172-e038-qr-draft-note-dedupe.test.mjs",
            "tests/d172-e043-unique-do-preflight.test.mjs",
            "tests/d172-e053-do-confirm-history-search.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml"
        }
        actual=set(changed.stdout.splitlines())
        if changed.returncode or actual-approved or not {
            "service/src/obpp1291-core.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "tests/d172-e053-do-confirm-history-search.test.mjs"
        }.issubset(actual):
            deny("E053 reviewed source differs from scoped standalone OBPP code")
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        if after.returncode or set(after.stdout.splitlines())-{
            "tools/d172_release_gate.py",".github/workflows/release-obpp1291.yml"
        }:
            deny("E053 protected executable changed after source CI pin")
        app=(ROOT/"obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt").read_text(encoding="utf-8")
        core=(ROOT/"service/src/obpp1291-core.ts").read_text(encoding="utf-8")
        if not all(term in app for term in (
            'setTitle("DO đã tồn tại")','setPositiveButton("Xác nhận")',
            'if (confirmedDuplicate) json.put("allow_duplicate_do", true)',
            'field("Tìm kiếm")','postDelayed(task, 350)')):
            deny("E053 APK confirm/search source contract missing")
        if not all(term in core for term in (
            'b.allow_duplicate_do!==true','url.searchParams.get("q")',
            'const q=rawQuery.trim().toUpperCase()')):
            deny("E053 OBPP Core source contract missing")
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E053 release requires protected main push")
            subject=git("log","-1","--pretty=%s").stdout.strip()
            if not subject.startswith(expected["release_merge_subject_prefix"]):
                deny("E053 release marker missing; deny manual rerun and unapproved PR head")
        print("D172_E053_OWNER_PINNED_SCOPED_RELEASE_PASS "+component+" "+pin[:12])
        return
    # E048: Owner explicitly authorized existing Worker-only release after tests.
    # Independent source pin prevents reusing historical E043 Worker privileges.
    e048=r.get("e048_business_range_worker_release")
    if e048 is not None:
        expected={
            "checkpoint":"D172-E048",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261024_D172_E048_WORKER_ONLY_BUSINESS_RANGES",
            "approved_components":["worker"],
            "baseline_main":"77c9288446d28498efaaeb51ea6292e78da1f557",
            "approved_source_sha":"a8c60bd66e5ef339d5952062de3513d59158ab43",
            "approved_source_paths":["service/src/obpp1291-sheets.ts",
                                     "tests/d172-e014-obpp-sheet-contract.test.mjs"],
            "approved_release_guard_paths":["tools/d172_release_gate.py"],
            "sheet_ranges":{"Ghi nhận Rớt":"A:K","Vị trí":"A:E","Nhật ký thao tác":"A:G"},
            "unchanged_resource_scopes":["inventory_android","agent","web","firebase_rules","legacy_stable","obpp_apk_v8"],
            "existing_worker_only":True,
            "live_sheet_data_migration":False,
            "new_provider_resources":False,
            "signed_obpp_apk_release":False,
            "owner_pass":False,"field_pass":False,
            "release_merge_subject_prefix":"D172-E048_WORKER_ONLY:"
        }
        for key,val in expected.items():
            if e048.get(key)!=val:deny("E048 release scope mismatch: "+key)
        if component!="worker":deny("E048 prohibits APK and any non-Worker release")
        base=expected["baseline_main"];pin=expected["approved_source_sha"]
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E048 pinned baseline or reviewed source not ancestor")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/",
                   "obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        before=git("diff","--name-only",base,pin,"--",*protected)
        approved={"service/src/obpp1291-sheets.ts",
                  "tests/d172-e014-obpp-sheet-contract.test.mjs",
                  ".github/workflows/release-obpp1291.yml"}
        if before.returncode or set(before.stdout.splitlines())-approved:
            deny("E048 original source pin exceeds reviewed D172 business-only scope")
        required={"service/src/obpp1291-sheets.ts",
                  "tests/d172-e014-obpp-sheet-contract.test.mjs"}
        if not required.issubset(set(before.stdout.splitlines())):
            deny("E048 reviewed source does not contain Writer and regression changes")
        after=git("diff","--name-only",pin,"HEAD","--",*protected)
        allowed_after={"tools/d172_release_gate.py",".github/workflows/release-obpp1291.yml"}
        if after.returncode or set(after.stdout.splitlines())-allowed_after:
            deny("E048 business source or unrelated protected code changed after Owner source pin")
        apk_guard=(ROOT/".github/workflows/release-obpp1291.yml").read_text(encoding="utf-8")
        if "'D172-E048_WORKER_ONLY:'" not in apk_guard:
            deny("E048 separate signed APK must skip Worker-only merge")
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E048 Production Worker release only on protected main push")
            subject=git("log","-1","--pretty=%s").stdout.strip()
            if not subject.startswith(expected["release_merge_subject_prefix"]):
                deny("E048 Worker-only protected merge marker missing")
        print("D172_E048_OWNER_PINNED_THREE_TAB_WORKER_ONLY_PASS "+pin[:12])
        return
    # E047: source-only review of business-column writes across all 3 OBPP tabs.
    # Do not reuse E043's historical Worker deploy receipt for new source.
    e047=r.get("e047_business_range_code_only")
    if e047 is not None:
        expected={
            "checkpoint":"D172-E047",
            "status":"OWNER_APPROVED_CODE_ONLY",
            "owner_reference":"OWNER_20261024_D172_E047_ALL_THREE_SHEET_BUSINESS_RANGES",
            "baseline_main":"77c9288446d28498efaaeb51ea6292e78da1f557",
            "approved_components":["worker"],
            "business_tabs":{"Ghi nhận Rớt":"A:K","Vị trí":"A:E","Nhật ký thao tác":"A:G"},
            "approved_runtime_source":["service/src/obpp1291-sheets.ts"],
            "approved_tests":["tests/d172-e014-obpp-sheet-contract.test.mjs"],
            "approved_gate":["tools/d172_release_gate.py"],
            "new_provider_resources":False,
            "inventory_agent_android_unchanged":True,
            "sheet_live_mutation":False,
            "existing_ota_unchanged":True,
            "provider_release_authorized":False,
            "field_pass":False,"owner_pass":False
        }
        for key,val in expected.items():
            if e047.get(key)!=val:deny("E047 code-only scope mismatch: "+key)
        if not preflight:deny("E047 is CODE ONLY; no Worker, Sheet or APK release")
        if component!="worker":deny("E047 has no APK scope")
        base=expected["baseline_main"]
        if git("cat-file","-e",base+"^{commit}").returncode or git("merge-base","--is-ancestor",base,"HEAD").returncode:
            deny("E047 source base not reachable")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/",
                   "obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        changed=git("diff","--name-only",base,"HEAD","--",*protected)
        allowed={"service/src/obpp1291-sheets.ts",
                 "tests/d172-e014-obpp-sheet-contract.test.mjs",
                 "tools/d172_release_gate.py"}
        if changed.returncode or set(changed.stdout.splitlines())-allowed:
            deny("E047 changed protected source outside explicit Owner scope")
        required={"service/src/obpp1291-sheets.ts",
                  "tests/d172-e014-obpp-sheet-contract.test.mjs"}
        if not required.issubset(set(changed.stdout.splitlines())):
            deny("E047 missing business Sheet writer or regression tests")
        print("D172_E047_CODE_ONLY_SAFE_PREFLIGHT__PROVIDER_RELEASE_DENIED")
        return
    # E043: Owner explicitly supersedes the exact-content duplicate rule with
    # one active business record per DO. Owner chose Worker-only; APK v8 remains unchanged.
    e043=r.get("e043_do_only_duplicate")
    if e043 is not None:
        expected={
            "checkpoint":"D172-E043",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261023_D172_E043_WORKER_ONLY_DO_DEDUP",
            "baseline_main":"ec8495a1c9ecc1a3b54273d276bb76aa88ced79c",
            "approved_components":["worker"],
            "scope":"D172_REGISTERED_CORE_DO_ONLY_DUPLICATE_WORKER_ONLY",
            "app_package":"cd.cc.supra.obpp1291",
            "new_provider_resources":False,
            "inventory_agent_firebase_unchanged":True,
            "registered_sheet_unchanged":True,
            "existing_ota_unchanged":True,
            "field_pass":False,"owner_pass":False
        }
        for key,val in expected.items():
            if e043.get(key)!=val:deny("E043 Owner release scope mismatch: "+key)
        base=expected["baseline_main"];pin=e043.get("approved_source_sha")
        if not isinstance(pin,str) or not re.fullmatch("[0-9a-f]{40}",pin):
            deny("E043 reviewed source SHA missing")
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E043 pinned base/source not reachable")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/",
                   "obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        allowed={
            "service/src/obpp1291-core.ts",
            "tests/d172-e038-qr-draft-note-dedupe.test.mjs",
            "tests/d172-e043-unique-do-preflight.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml",
            ".github/workflows/release-obpp1291.yml",
            "tools/d172_release_gate.py"
        }
        changed=git("diff","--name-only",base,pin,"--",*protected)
        if changed.returncode or set(changed.stdout.splitlines())-allowed:
            deny("E043 unapproved source path")
        if not {"service/src/obpp1291-core.ts",
                "tests/d172-e043-unique-do-preflight.test.mjs",
                ".github/workflows/release-obpp1291.yml"}.issubset(set(changed.stdout.splitlines())):
            deny("E043 missing Core, test or no-APK release guard")
        future=git("diff","--name-only",pin,"HEAD","--",*protected)
        if future.returncode or set(future.stdout.splitlines())-{"tools/d172_release_gate.py"}:
            deny("E043 protected code changed after Owner source pin")
        if component!="worker":deny("E043 prohibits APK release")
        if not preflight:
            subject=git("log","-1","--pretty=%s").stdout.strip()
            if not subject.startswith("D172-E043_WORKER_ONLY:"):
                deny("E043 protected merge must skip OTA")
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E043 release requires protected main")
        print("D172_E043_OWNER_PINNED_DO_UNIQUE_WORKER_ONLY_PASS "+component+" "+pin[:12])
        return
    # E041: Owner-requested data-row borders in the registered OBPP Sheet.
    # Narrower than E038: Worker-only, no signed APK or other provider mutation.
    e041=r.get("e041_obpp_row_border")
    if e041 is not None:
        expected={
            "checkpoint":"D172-E041",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261023_D172_E041_BORDER_IF_COLUMN_A_NOT_BLANK",
            "baseline_main":"200d3db145469bb5fccd23c8767c8cba8b5231cf",
            "approved_components":["worker"],
            "scope":"EXISTING_REGISTERED_D172_SHEET_GHI_NHAN_ROT_A_K_BORDERS_WORKER_ONLY",
            "app_package_unchanged":True,
            "new_resource":False,
            "existing_registered_sheet_only":True,
            "inventory_agent_firebase_unchanged":True,
            "owner_pass":False,"field_pass":False,
        }
        for key,value in expected.items():
            if e041.get(key)!=value:deny("E041 release receipt mismatch: "+key)
        base=expected["baseline_main"];pin=e041.get("approved_source_sha")
        if not isinstance(pin,str) or not re.fullmatch("[0-9a-f]{40}",pin):
            deny("E041 reviewed source SHA missing")
        for ref in (base,pin):
            if git("cat-file","-e",ref+"^{commit}").returncode or git("merge-base","--is-ancestor",ref,"HEAD").returncode:
                deny("E041 immutable source/base not ancestor")
        paths=("service/","web/","android/","relay-agent/","firebase/","functions/",
               "obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        changed=git("diff","--name-only",base,pin,"--",*paths)
        allowed={"service/src/obpp1291-sheets.ts","tests/d172-e014-obpp-sheet-contract.test.mjs",
                 ".github/workflows/release-obpp1291.yml","tools/d172_release_gate.py"}
        if changed.returncode or set(changed.stdout.splitlines())-allowed:
            deny("E041 out of scope source")
        if "service/src/obpp1291-sheets.ts" not in changed.stdout.splitlines():
            deny("E041 missing Sheet Writer border change")
        future=git("diff","--name-only",pin,"HEAD","--",*paths)
        if future.returncode or set(future.stdout.splitlines())-{"tools/d172_release_gate.py"}:
            deny("E041 source changed after reviewed pin")
        if not preflight:
            if component!="worker":deny("E041 prohibits signed APK")
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E041 Worker release requires protected main")
            subject=git("log","-1","--pretty=%s").stdout.strip()
            if not subject.startswith("D172-E041_WORKER_ONLY:"):
                deny("E041 requires no-APK commit marker")
        print("D172_E041_OWNER_PINNED_REGISTERED_SHEET_BORDER_PASS "+component+" "+pin[:12])
        return
    # E038 explicit Owner command supersedes older E034 Worker-only and E029
    # Android-only release receipts WITHOUT modifying either historical pin.
    e038=r.get("e038_qr_draft_dedupe_note")
    if e038 is not None:
        expected={
            "checkpoint":"D172-E038",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261023_D172_E038_TRIEN_KHAI_QR_DRAFT_DUPLICATE_NOTE",
            "baseline_main":"bd31f351dd4596c3cd5d0b4b1db926ad9b5cb717",
            "approved_components":["worker","android"],
            "scope":"REGISTERED_D172_OBPP_CORE_SHEETS_WRITER_WITH_EXISTING_WORKER_AND_SEPARATELY_SIGNED_ANDROID",
            "app_package":"cd.cc.supra.obpp1291",
            "registered_private_sheet_only":True,
            "new_provider_resources":False,
            "new_fire_rules":False,
            "inventory_app_agent_changed":False,
            "old_stable_deploy":False,
            "existing_inventory_ota_mutation":False,
            "field_pass":False,"owner_pass":False,
        }
        for key,value in expected.items():
            if e038.get(key)!=value:deny("E038 release scope mismatch: "+key)
        base=e038["baseline_main"]; pin=e038.get("approved_source_sha","")
        if not isinstance(pin,str) or not re.fullmatch("[0-9a-f]{40}",pin):deny("E038 exact source pin absent")
        for item in (base,pin):
            if git("cat-file","-e",item+"^{commit}").returncode or git("merge-base","--is-ancestor",item,"HEAD").returncode:
                deny("E038 source commit not a protected merge ancestor: "+item[:12])
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/",
                   "obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        allowed={
            "service/src/obpp1291-core.ts","service/src/obpp1291-sheets.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/ObppDraftStore.kt",
            "tests/d172-e014-obpp-sheet-contract.test.mjs",
            "tests/d172-e038-qr-draft-note-dedupe.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml",
            ".github/workflows/d172-obpp1291-android.yml",
            ".github/workflows/release-obpp1291.yml",
            "tools/d172_release_gate.py"
        }
        diff=git("diff","--name-only",base,pin,"--",*protected)
        if diff.returncode or set(diff.stdout.splitlines())-allowed:
            deny("E038 unauthorized protected source path")
        if not {"service/src/obpp1291-core.ts","service/src/obpp1291-sheets.ts",
                "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
                "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/ObppDraftStore.kt"}.issubset(set(diff.stdout.splitlines())):
            deny("E038 missing mandatory Core/Writer/Android implementation")
        future=git("diff","--name-only",pin,"HEAD","--",*protected)
        if future.returncode or set(future.stdout.splitlines())-{"tools/d172_release_gate.py"}:
            deny("E038 runtime source drift after approved source pin")
        if not preflight:
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E038 release requires protected main merge")
        print("D172_E038_OWNER_SCOPED_WORKER_SIGNED_OBPP_PASS "+component+" "+pin[:12])
        return
    # E034 Owner authorizes the existing, registered Worker only. The source
    # implementation is immutable; later commits may touch ONLY release gate
    # and no-APK workflow guard, not service/Agent/Inventory/Firebase code.
    e034=r.get("e034_sheet_writer_repair")
    if e034 is not None:
        base="de8361637afe69390811382544c11fbab52dc4b4"
        pin="f673ceabcb41b260cf9198e7e6dcb65b0e9f9ad4"
        expected={
            "checkpoint":"D172-E034",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_release_reference":"OWNER_20261022_D172_E034_WORKER_ONLY_DEPLOY_APPROVAL",
            "base_main":base,
            "approved_source_sha":pin,
            "scope":"REGISTERED_D172_SHEET_EXISTING_WORKER_ONLY",
            "approved_components":["worker"],
            "new_resources":False,
            "inventory_android_agent_stable_unchanged":True,
            "registered_sheet_only":True,
            "existing_worker_only":True,
            "signed_apk_ota_mutation":False,
            "worker_release_approved":True,
            "field_pass":False,"owner_pass":False
        }
        for key,value in expected.items():
            if e034.get(key)!=value:deny("E034 reviewed Worker-only receipt mismatch: "+key)
        for ref in (base,pin):
            if git("cat-file","-e",ref+"^{commit}").returncode or git("merge-base","--is-ancestor",ref,"HEAD").returncode:
                deny("E034 immutable baseline/source pin not reachable")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/",
                   "obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        changed=git("diff","--name-only",base,pin,"--",*protected)
        allowed={"service/src/obpp1291-sheets.ts","tests/d172-e014-obpp-sheet-contract.test.mjs",
                 "tools/d172_release_gate.py",".github/workflows/release-obpp1291.yml"}
        if changed.returncode or set(changed.stdout.splitlines())-allowed:
            deny("E034 reviewed source widened beyond registered Sheet Writer")
        future=git("diff","--name-only",pin,"HEAD","--",*protected)
        if future.returncode or set(future.stdout.splitlines())-{"tools/d172_release_gate.py",
                     ".github/workflows/release-obpp1291.yml"}:
            deny("E034 Worker source changed after immutable review pin")
        if not preflight:
            if component!="worker":deny("E034 does not authorize signed Android release")
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E034 Worker release requires protected main push")
            # Workflow signing job must explicitly opt out for this Worker-only commit.
            message=git("log","-1","--pretty=%s").stdout.strip()
            if not message.startswith("D172-E034_WORKER_ONLY:"):
                deny("E034 push title missing Worker-only no-APK release marker")
        print("D172_E034_OWNER_PINNED_EXISTING_WORKER_ONLY_PASS "+component+" "+pin[:12])
        return
    # E029 Owner approved Android-only UI release; only reviewed UI source.
    # Reuse the existing registered Worker exact E026 source, never redeploy it.
    e029=r.get("e029_compact_ui")
    if e029 is not None:
        base="b319a25b3f09f7a0257f459208bb96a603fea118"
        pin="2b2f3e060ea984a1a7842f45005982ec186e9b96"
        expected={
            "checkpoint":"D172-E029",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "baseline_main":base,
            "scope":"OBPP_ANDROID_UI_ONLY",
            "approved_components":["android"],
            "app_package":"cd.cc.supra.obpp1291",
            "new_resources":False,
            "existing_worker_unchanged":True,
            "inventory_android_agent_unchanged":True,
            "field_pass":False,"owner_pass":False,
            "approved_source_sha":pin,
            "expected_existing_worker_sha":"80886eced4aa1a85b236c67097fd7924376e1426"
        }
        for key,value in expected.items():
            if e029.get(key)!=value:deny("E029 reviewed release receipt mismatch: "+key)
        for ref in (base,pin):
            if git("cat-file","-e",ref+"^{commit}").returncode or git("merge-base","--is-ancestor",ref,"HEAD").returncode:
                deny("E029 immutable source pin not reachable")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/",
                   "obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        allowed={
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "tests/d172-e029-compact-ui.test.mjs",
            "tests/d172-e014-obpp-sheet-contract.test.mjs",
            ".github/workflows/d172-obpp1291-android.yml",
            ".github/workflows/release-obpp1291.yml",
            "tools/d172_release_gate.py"
        }
        changed=git("diff","--name-only",base,pin,"--",*protected)
        if changed.returncode or set(changed.stdout.splitlines())-allowed:
            deny("E029 source widened beyond approved Android UI")
        future=git("diff","--name-only",pin,"HEAD","--",*protected)
        if future.returncode or set(future.stdout.splitlines())-{"tools/d172_release_gate.py"}:
            deny("E029 protected code changed after Owner-pinned source")
        if not preflight:
            if component!="android":deny("E029 never deploys shared Worker")
            if os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main":
                deny("E029 signed app requires protected main")
        print("D172_E029_SIGNED_OBPP_ANDROID_ONLY_OWNER_PIN_PASS "+component+" "+pin[:12])
        return
    # E026: immutable scoped source reviewed for existing Worker and OBPP app.
    # No new resources or Inventory/Agent/Stable release. Owner FIELD PASS separate.
    e026=r.get("e026_obpp_operational_fix")
    if e026 is not None:
        base="967e27ecac914a73452c4ae5af978ae161761259"
        pin="5efaa1687ecbd97d0704eabc3ca700dd97142a80"
        expected={
            "checkpoint":"D172-E026",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "baseline_main":base,
            "approved_source_sha":pin,
            "approved_components":["worker","android"],
            "existing_worker_only":True,
            "existing_log_folder_only":True,
            "app_package":"cd.cc.supra.obpp1291",
            "no_new_provider_resource":True,
            "inventory_agent_stable_unchanged":True,
            "field_pass":False,"owner_pass":False,
        }
        for key,value in expected.items():
            if e026.get(key)!=value:deny("E026 reviewed receipt mismatch: "+key)
        for ref in (base,pin):
            if git("cat-file","-e",ref+"^{commit}").returncode or git("merge-base","--is-ancestor",ref,"HEAD").returncode:
                deny("E026 immutable source not reachable")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/",
                   "obpp1291/",".github/workflows/","tools/","tests/","ops/apps-script/")
        allowed={
            "service/src/index.ts","service/src/obpp1291-core.ts","service/src/obpp1291-sheets.ts",
            "obpp1291/android/app/src/main/AndroidManifest.xml",
            "obpp1291/android/app/build.gradle.kts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/ObppSessionStore.kt",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/ObppDiagnostics.kt",
            "obpp1291/android/app/src/main/res/drawable/obpp_launcher.xml",
            "tests/d172-e026-session-history-logs.test.mjs",
            "tests/d172-e010-obpp-shared-fire-login.test.mjs",
            "tests/d172-e019-coordinator-mirror.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml",
            "tools/d172_release_gate.py"
        }
        changed=git("diff","--name-only",base,pin,"--",*protected)
        if changed.returncode or set(changed.stdout.splitlines())-allowed:
            deny("E026 protected source outside Owner scope")
        future=git("diff","--name-only",pin,"HEAD","--",*protected)
        if future.returncode or set(future.stdout.splitlines())-{"tools/d172_release_gate.py"}:
            deny("E026 source mutated after reviewed pin")
        if not preflight and (os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main"):
            deny("E026 actual release requires protected main")
        print("D172_E026_OWNER_PINNED_SCOPED_WORKER_AND_OBPP_APK_PASS "+component+" "+pin[:12])
        return
    # D172 E024 exact Owner rollout approval supersedes the E022 code-only
    # candidate solely for the bounded, reviewed existing Worker + OBPP APK.
    e024=r.get("e024_e022_release")
    if e024 is not None:
        expected={
            "checkpoint":"D172-E024",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261022_D172_E022_FINISH_CODE_SHEET_APP_AND_DEPLOY",
            "baseline_main":"9609d733ce630edf8d705ce77232f6df6c1f3d7d",
            "approved_source_sha":"6cb4b8c8ad73a00ecaf1de01573f15c5426b50a1",
            "approved_components":["worker","android"],
            "app_package":"cd.cc.supra.obpp1291",
            "existing_worker_only":True,
            "existing_registered_spreadsheet_only":True,
            "registered_sheet_backup_internal_only":True,
            "prohibit_new_worker_or_database":True,
            "prohibit_firestore_rules_change":True,
            "prohibit_inventory_app_or_agent_change":True,
            "prohibit_inventory_ota_mutation":True,
            "prohibit_old_stable_mutation":True,
            "d170_d171_owner_pass":False,
            "field_pass":False,"owner_pass":False
        }
        for key,value in expected.items():
            if e024.get(key)!=value:deny("E024 receipt mismatch: "+key)
        base,pin=expected["baseline_main"],expected["approved_source_sha"]
        for ref in (base,pin):
            if git("cat-file","-e",ref+"^{commit}").returncode or git("merge-base","--is-ancestor",ref,"HEAD").returncode:
                deny("E024 source pin not reachable")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/",
                   "obpp1291/","tools/",".github/workflows/","tests/","ops/apps-script/")
        allow={
            "service/src/index.ts","service/src/obpp1291-core.ts","service/src/obpp1291-sheets.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "tools/d172_release_gate.py","tools/d172_sheet_migration_plan.mjs",
            "tests/d172-e014-obpp-sheet-contract.test.mjs",
            "tests/d172-e022-sheet-migration.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml",
        }
        changed=git("diff","--name-only",base,pin,"--",*protected)
        if changed.returncode or set(changed.stdout.splitlines())-allow:
            deny("E024 unapproved runtime paths")
        future=git("diff","--name-only",pin,"HEAD","--",*protected)
        if future.returncode or set(future.stdout.splitlines())-{"tools/d172_release_gate.py"}:
            deny("E024 runtime changed after source review")
        if not preflight and (os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main"):
            deny("E024 releases only from protected main")
        print("D172_E024_OWNER_PINNED_WORKER_AND_SEPARATE_OBPP_APK_PASS "+component+" "+pin[:12])
        return
    # E022 is strictly a code-only candidate: tests may review new scoped source,
    # but NEVER authorize a Worker deployment or signed GitHub OTA from this PR.
    e022=r.get("e022_code_only")
    if e022 is not None:
        base="9609d733ce630edf8d705ce77232f6df6c1f3d7d"
        if e022.get("checkpoint")!="D172-E022" or e022.get("status")!="CODE_ONLY_NOT_APPROVED_FOR_DEPLOY":
            deny("E022 not a code-only checkpoint")
        if e022.get("baseline_main")!=base or e022.get("old_v4_live_unchanged") is not True:
            deny("E022 source baseline mismatch")
        if not preflight:deny("E022 CODE ONLY; Owner release and Sheet migration gates not satisfied")
        if git("merge-base","--is-ancestor",base,"HEAD").returncode:
            deny("E022 not based on current reviewed v4")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/","obpp1291/",
                   "ops/apps-script/",".github/workflows/","tools/","tests/")
        allowed={
            "service/src/index.ts","service/src/obpp1291-core.ts","service/src/obpp1291-sheets.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "tests/d172-e014-obpp-sheet-contract.test.mjs",
            "tools/d172_release_gate.py",
            "tools/d172_sheet_migration_plan.mjs",
            "tests/d172-e022-sheet-migration.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml",
        }
        changed=git("diff","--name-only",base,"HEAD","--",*protected)
        if changed.returncode or set(changed.stdout.splitlines())-allowed:
            deny("E022 code-only PR attempts an out-of-scope protected change")
        print("D172_E022_CODE_ONLY_SAFE_PREFLIGHT__PROVIDER_RELEASE_DENIED "+component)
        return
    # E019 supersedes E016's worker-only runtime boundary without rewriting its
    # immutable historic receipt: newly reviewed Worker + standalone OBPP Android.
    e019=r.get("e019_ui_cloud_coordinator")
    if e019 is not None:
        expected={
            "checkpoint":"D172-E019",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261022_D172_E019_UI_A_ONE_WAY_SHEET_OBPP_COORDINATOR_DEPLOY",
            "baseline_main":"70a484f07e30cdb2988df0844c5c675c145c9705",
            "approved_source_sha":"fc362ae65b6c8caa29ea9ed682bd45a2aae63d4b",
            "approved_components":["worker","android"],
            "app_package":"cd.cc.supra.obpp1291",
            "prohibit_inventory_business_change":True,
            "prohibit_agent_picklist_change":True,
            "prohibit_firestore_rules_change":True,
            "prohibit_new_provider_resource":True,
            "old_stable_mutation":False,
            "existing_inventory_ota_mutation":False,
            "d170_d171_owner_pass":False,
            "field_pass":False,
            "owner_pass":False,
        }
        for key,val in expected.items():
            if e019.get(key)!=val:deny("E019 Owner receipt mismatch: "+key)
        base=expected["baseline_main"]
        pin=expected["approved_source_sha"]
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E019 pinned provenance absent")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/",
                   "obpp1291/","tools/",".github/workflows/","tests/","ops/apps-script/")
        allowed={
            "service/src/auth.ts","service/src/core.ts","service/src/firebase-auth-admin.ts",
            "service/src/index.ts","service/src/obpp1291-core.ts",
            "service/src/obpp1291-sheets.ts","service/src/user-management-core.ts",
            "web/src/api.ts","web/src/operational-app.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "tests/d172-e014-obpp-sheet-contract.test.mjs",
            "tests/d172-e019-coordinator-mirror.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml",
        }
        diff=git("diff","--name-only",base,pin,"--",*protected)
        if diff.returncode:deny("E019 scoped source comparison unavailable")
        changed=set(diff.stdout.splitlines())
        if changed-allowed:deny("E019 touches unauthorized runtime: "+",".join(sorted(changed-allowed)))
        if not {
            "service/src/index.ts","service/src/obpp1291-core.ts","service/src/obpp1291-sheets.ts",
            "service/src/user-management-core.ts","web/src/operational-app.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "tests/d172-e019-coordinator-mirror.test.mjs",
        }.issubset(changed):deny("E019 missing scoped implementation or regression")
        future=git("diff","--name-only",pin,"HEAD","--",*protected)
        if future.returncode or set(future.stdout.splitlines())-{
            "tools/d172_release_gate.py",".github/workflows/release-obpp1291.yml",
        }:deny("E019 code changed after reviewed SHA")
        if not preflight and (os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main"):
            deny("E019 actual release requires protected main")
        print("D172_E019_PINNED_SCOPED_WORKER_AND_OBPP_APK_PASS "+component+" "+pin[:12])
        return
    # D172-E016 follows the same Owner-approved D172 repair, Worker only.
    # No APK rebuild: signed v3 already contains the new UI and update channel.
    e016=r.get("e016_sheet_range_fix")
    if e016 is not None:
        expected={
            "checkpoint":"D172-E016",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261022_D172_REPAIR_AND_DEPLOY_GOOGLE_SHEET_SYNC",
            "baseline_main":"0e7f35bbb892408b7cfc59c940a3f9940ab796e2",
            "approved_components":["worker"],
            "existing_worker_only":True,
            "existing_android_apk_mutation":False,
            "new_google_provider":False,
            "field_pass":False,
            "owner_pass":False,
        }
        for key,val in expected.items():
            if e016.get(key)!=val:deny("E016 limited Worker receipt mismatch: "+key)
        if component=="android" and not preflight:
            deny("E016 Worker-only: do not sign or replace OBPP v3")
        base=expected["baseline_main"]
        pin=e016.get("approved_source_sha")
        if not isinstance(pin,str) or not re.fullmatch("[0-9a-f]{40}",pin):
            deny("E016 unpinned reviewed source")
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E016 base/source provenance missing")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/","obpp1291/","tools/",".github/workflows/","tests/")
        changed=git("diff","--name-only",base,pin,"--",*protected)
        if changed.returncode or set(changed.stdout.splitlines())-{
            "service/src/obpp1291-sheets.ts",
            "tests/d172-e014-obpp-sheet-contract.test.mjs",
            "tools/d172_release_gate.py",
            ".github/workflows/release-obpp1291.yml",
        }:deny("E016 changes outside isolated Sheets writer or regression test")
        if "service/src/obpp1291-sheets.ts" not in changed.stdout.splitlines():
            deny("E016 missing URL/body range fix")
        future=git("diff","--name-only",pin,"HEAD","--",*protected)
        if future.returncode or set(future.stdout.splitlines())-{
            "tools/d172_release_gate.py",
            ".github/workflows/release-obpp1291.yml",
        }:deny("E016 code drift after reviewed pin")
        if not preflight and (os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main"):
            deny("E016 Worker deploy only after protected main")
        print("D172_E016_GOOGLE_SHEET_WRITER_WORKER_ONLY_PASS "+component+" "+pin[:12])
        return
    # D172-E014 Owner approved a new scoped Sheets/Android repair, superseding
    # only the E012 Worker-only release boundary for these exact source files.
    # Historical E010/E012 receipts remain immutable and auditable.
    e014=r.get("e014_sheet_sync_fix")
    if e014 is not None:
        expected={
            "checkpoint":"D172-E014",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261022_D172_E014_CODE_AND_DEPLOY_SHEET_SYNC_UI",
            "baseline_main":"17f8dc4bba09a709ea7edf8e86d4d1c552cc22a8",
            "approved_components":["worker","android"],
            "existing_worker_only":True,
            "separate_android_package":"cd.cc.supra.obpp1291",
            "existing_cron_only":True,
            "new_apps_script_resource":False,
            "inventory_agent_firebase_mutation":False,
            "old_stable_mutation":False,
            "field_pass":False,
            "owner_pass":False,
        }
        for key,val in expected.items():
            if e014.get(key)!=val:deny("E014 scoped approval mismatch: "+key)
        base=expected["baseline_main"]
        pin=e014.get("approved_source_sha")
        if not isinstance(pin,str) or not re.fullmatch("[0-9a-f]{40}",pin):
            deny("E014 missing exact source pin")
        for c in (base,pin):
            if git("cat-file","-e",c+"^{commit}").returncode or git("merge-base","--is-ancestor",c,"HEAD").returncode:
                deny("E014 protected baseline / approved source missing")
        protected=("service/","web/","android/","relay-agent/","firebase/","functions/","obpp1291/","tools/",".github/workflows/")
        permitted={
            "service/src/obpp1291-core.ts","service/src/obpp1291-sheets.ts",
            "service/src/index.ts","obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "tests/d172-e014-obpp-sheet-contract.test.mjs",
            ".github/workflows/d172-obpp1291-backend.yml",
            "tools/d172_release_gate.py",
        }
        changed=git("diff","--name-only",base,pin,"--",*protected,"tests/")
        if changed.returncode or set(changed.stdout.splitlines())-permitted:
            deny("E014 adds unapproved provider/client source")
        if not {"service/src/obpp1291-core.ts","service/src/obpp1291-sheets.ts",
                "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt"}.issubset(set(changed.stdout.splitlines())):
            deny("E014 mandatory scoped code repair missing")
        future=git("diff","--name-only",pin,"HEAD","--",*protected,"tests/")
        if future.returncode or set(future.stdout.splitlines())-{"tools/d172_release_gate.py"}:
            deny("E014 approved source drift after pin")
        if not preflight and (os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main"):
            deny("E014 requires protected main before provider release")
        print("D172_E014_SCOPED_OWNER_APPROVAL_AND_IMMUTABLE_SOURCE_PASS "+component+" "+pin[:12])
        return
    # E012 OWNER remediation: registered InventoryCore role-prefix UID includes a colon.
    # Replaces only the isolated OBPP DO session validator; Worker only, NO APK.
    uidfix=r.get("e012_obpp_session_uid_fix")
    if uidfix is not None:
        e012_expected={
            "change_id":"D172",
            "checkpoint":"D172-E012",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_20261022_D172_E012_FIX_SESSION_ACTIVATION_AND_DEPLOY",
            "approved_source_sha":"b8f02ff2ad8e98396f34a0cf42db9b3d0709298a",
            "baseline_main":"5bea61070bfe8ad445ade6f1b66e514e793513c4",
            "approved_components":["worker"],
            "approved_runtime_source":["service/src/obpp1291-core.ts"],
            "existing_worker_only":True,
            "existing_android_apk_ota_mutation":False,
            "shared_web_agent_session_mutation":False,
            "d170_d171_owner_pass":False,
            "stable_worker_deploy_permission":False,
            "firestore_rules_mutation":False,
            "field_pass":False,
            "owner_pass":False,
        }
        for key,val in e012_expected.items():
            if uidfix.get(key)!=val:deny("E012 scoped Owner receipt mismatch "+key)
        if component!="worker" and not preflight:deny("E012 release is Worker-only; do not sign or replace APK v2")
        base=e012_expected["baseline_main"]
        pin=e012_expected["approved_source_sha"]
        for commit in (base,pin):
            if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
                deny("E012 Owner pinned source history unavailable")
        protected=("service/","web/","android/","obpp1291/","relay-agent/","firebase/","functions/","tools/",".github/workflows/")
        first=git("diff","--name-only",base,pin,"--",*protected)
        if first.returncode:deny("E012 reviewed source comparison failed")
        permitted={"service/src/obpp1291-core.ts",".github/workflows/d172-obpp1291-backend.yml"}
        if set(first.stdout.splitlines())-permitted:deny("E012 expands shared runtime")
        if "service/src/obpp1291-core.ts" not in first.stdout.splitlines():
            deny("E012 requires UID validator source repair")
        future=git("diff","--name-only",pin,"HEAD","--",*protected)
        if future.returncode or set(future.stdout.splitlines())-{"tools/d172_release_gate.py"}:
            deny("E012 immutable reviewed source changed")
        previous=git("show",base+":service/src/obpp1291-core.ts")
        current=git("show",pin+":service/src/obpp1291-core.ts")
        if previous.returncode or current.returncode:deny("E012 source content unavailable")
        # Confirm no mutation of unrelated inventory business code or session logic.
        before=previous.stdout.split('    if(path==="/obpp1291/session/activate" && method==="POST"){')
        after=current.stdout.split('    if(path==="/obpp1291/session/activate" && method==="POST"){')
        if len(before)!=2 or len(after)!=2 or before[0]!=after[0]:
            deny("E012 changed OBPP non-session source")
        segment="    if(path===\"/obpp1291/session/check\" && method===\"POST\"){"
        if segment not in before[1] or segment not in after[1]:
            deny("E012 expected unchanged session check block missing")
        if before[1].split(segment,1)[1]!=after[1].split(segment,1)[1]:
            deny("E012 changed OBPP session check/CRUD/Sheet runtime")
        if "^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,127}$" not in after[1].split(segment,1)[0]:
            deny("E012 expected colon-capable bounded UID check missing")
        if not preflight and (os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main"):
            deny("E012 release requires protected main merge")
        print("D172_E012_ROLE_PREFIX_UID_SOURCE_AND_OWNER_GATE_PASS "+component+" "+pin[:12])
        return
    # E010 FIELD-FAIL repair can be compiled/reviewed before a new exact-SHA
    # Owner release receipt is approved. This preflight can NEVER publish.
    if preflight and r.get("e010_field_login_fix") is None:
        e010_base="2509f02f733d657ce9c493be26d3ca7c815e174d"
        if git("cat-file","-e",e010_base+"^{commit}").returncode or git("merge-base","--is-ancestor",e010_base,"HEAD").returncode:
            deny("D172 signed-v1 source provenance missing")
        protected=("service/","android/","web/","relay-agent/","firebase/","functions/","tools/",".github/workflows/","obpp1291/")
        differences=git("diff","--name-only",e010_base,"HEAD","--",*protected)
        if differences.returncode:
            deny("E010 bounded source comparison unavailable")
        allowed={
            "service/src/index.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            ".github/workflows/d172-obpp1291-backend.yml",
            "tools/d172_release_gate.py",
        }
        unexpected=[path for path in differences.stdout.splitlines() if path not in allowed]
        if unexpected:
            deny("E010 cannot modify shared unrelated source: "+",".join(unexpected[:5]))
        print("D172_E010_CODE_ONLY_SCOPED_PREFLIGHT_PASS__NO_PROVIDER_RELEASE")
        return
    # D172-E010: separately approved shared-Firebase login FIELD-FAIL repair.
    # Exact reviewed source SHA, only two scoped runtime source files.
    fix=r.get("e010_field_login_fix")
    if fix is not None:
        expected={
            "change_id":"D172",
            "checkpoint":"D172-E010",
            "status":"OWNER_EXPLICIT_DEPLOY_APPROVED",
            "owner_reference":"OWNER_EXPLICIT_20261022_D172_E010_FIX_HTTP500_AND_DEPLOY",
            "approved_source_sha":"cb29102d3cea97c4b8836b29c0931eba2524bb8d",
            "baseline_signed_v1_main":"60b38365a2f4c4d64fdd2dec6a4f290488c82076",
            "approved_components":["worker","android"],
            "allowed_runtime_source":["service/src/index.ts","obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt"],
            "app_package":"cd.cc.supra.obpp1291",
            "separate_release_channel":"obpp1291-latest",
            "do_schema_change":False,
            "existing_web_android_agent_session_generation_mutation":False,
            "existing_inventory_apk_ota_mutation":False,
            "firestore_rules_mutation":False,
            "legacy_stable_mutation":False,
            "field_pass":False,
            "owner_pass":False,
        }
        for key,value in expected.items():
            if fix.get(key)!=value:deny("E010 exact Owner scope mismatch: "+key)
        old=expected["baseline_signed_v1_main"]
        pin=expected["approved_source_sha"]
        for c in (old,pin):
            if git("cat-file","-e",c+"^{commit}").returncode or git("merge-base","--is-ancestor",c,"HEAD").returncode:
                deny("E010 approved source/accepted baseline unavailable")
        protected=("service/","android/","web/","relay-agent/","firebase/","functions/","tools/",".github/workflows/","obpp1291/")
        allowed_initial={
            "service/src/index.ts",
            "obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",
            "tools/d172_release_gate.py",
            ".github/workflows/d172-obpp1291-backend.yml",
        }
        initial=git("diff","--name-only",old,pin,"--",*protected)
        if initial.returncode:deny("E010 reviewed source diff unavailable")
        if set(initial.stdout.splitlines())-allowed_initial:
            deny("E010 reviewed source expanded beyond D172")
        subsequent=git("diff","--name-only",pin,"HEAD","--",*protected)
        if subsequent.returncode:deny("E010 pinned-source comparison unavailable")
        if set(subsequent.stdout.splitlines())-{"tools/d172_release_gate.py",".github/workflows/release-obpp1291.yml"}:
            deny("E010 source drift after Owner approved SHA")
        # New D172 Worker diff MUST be restricted inside the existing OBPP handler.
        old_text=git("show",old+":service/src/index.ts")
        new_text=git("show",pin+":service/src/index.ts")
        if old_text.returncode or new_text.returncode:deny("E010 source audit missing")
        begin="async function handleObppApp("
        end="async function setRootEffectiveRole("
        old_parts=old_text.stdout.split(begin,1)
        new_parts=new_text.stdout.split(begin,1)
        if len(old_parts)!=2 or len(new_parts)!=2 or old_parts[0]!=new_parts[0]:
            deny("E010 cannot change existing Inventory Worker login/routes outside D172")
        old_tail=old_parts[1].split(end,1)
        new_tail=new_parts[1].split(end,1)
        if len(old_tail)!=2 or len(new_tail)!=2 or old_tail[1]!=new_tail[1]:
            deny("E010 shared Worker unrelated behavior changed")
        if not preflight and (os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main"):
            deny("E010 protected main only")
        print("D172_E010_PINNED_OWNER_DEPLOY_PASS "+component+" "+pin[:12])
        return
    sha=str(r.get("approved_source_sha") or "")
    if not re.fullmatch("[0-9a-f]{40}",sha):deny("invalid pinned SHA")
    if git("cat-file","-e",sha+"^{commit}").returncode or git("merge-base","--is-ancestor",sha,"HEAD").returncode:deny("SHA not ancestor")
    # D172 Worker was released from the registered Production resource on this exact merge.
    # D171 E074 subsequently changed only its separately authorized Android/client gates.
    # Never repin D172 Owner approval to an unrelated D171 head.
    d172_worker_main="6c39e1f376e9181e8740201e037965d77cf94056"
    d171_android_main="507b27213263eca616e6c61947e78bc355b7c2c1"
    if sha!="7f90c17e8d5305be4c9294bbb917343804e536c3":
        deny("D172 Owner-approved source receipt unexpectedly changed")
    for commit in (d172_worker_main,d171_android_main):
        if git("cat-file","-e",commit+"^{commit}").returncode or git("merge-base","--is-ancestor",commit,"HEAD").returncode:
            deny("approved D172 Worker or D171 Android checkpoint unavailable")
    # No shared provider or backend changes after the previously deployed D172 Worker.
    immutable=("service/","web/","relay-agent/","firebase/","functions/")
    backend=git("diff","--name-only",d172_worker_main,"HEAD","--",*immutable)
    if backend.returncode or backend.stdout.strip():
        deny("D172 deployed Worker / shared backend was modified")
    protected=("service/","android/","web/","relay-agent/","firebase/","functions/","tools/",".github/workflows/","obpp1291/")
    d172_pinned=git("diff","--name-only",sha,d172_worker_main,"--",*protected)
    if d172_pinned.returncode or d172_pinned.stdout.strip():
        deny("D172 source changed after Owner-pinned SHA and before Worker release")
    allowed_release_gate_fixes={
        "tools/d172_release_gate.py",
        ".github/workflows/release-obpp1291.yml",
        ".github/workflows/d172-obpp1291-backend.yml",
    }
    newer=git("diff","--name-only",d171_android_main,"HEAD","--",*protected)
    if newer.returncode:
        deny("could not compare frozen concurrent D171 baseline")
    unexpected=[p for p in newer.stdout.splitlines() if p not in allowed_release_gate_fixes]
    if unexpected:
        deny("non-D172 change after approved D171 checkpoint: "+",".join(unexpected[:5]))
    changed=git("diff","--name-only",BASELINE,d172_worker_main,"--",*protected)
    if changed.returncode:
        deny("D172 initial source comparison unavailable")
    unexpected=[p for p in changed.stdout.splitlines() if not (p in ALLOWED or p.startswith("obpp1291/"))]
    if unexpected:
        deny("D172 Worker release expanded scope: "+",".join(unexpected[:5]))
    if not preflight and (os.getenv("GITHUB_EVENT_NAME")!="push" or os.getenv("GITHUB_REF")!="refs/heads/main"):
        deny("main protected release only")
    print("D172_SCOPED_RELEASE_GATE_PASS "+component+" "+sha[:12])
if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("--component",choices=("worker","android"),required=True)
    p.add_argument("--preflight",action="store_true")
    args=p.parse_args()
    check(args.component,args.preflight)
