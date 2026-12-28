#!/usr/bin/env python3
"""D172 clean-baseline release gate.

Historical E064 pin/allowlist logic is retired.  A release now requires:
  * an immutable D172 Owner receipt marked OWNER_EXPLICIT_DEPLOY_APPROVED;
  * the exact approved source SHA to be HEAD, or the second parent of a
    protected merge commit at HEAD;
  * an explicit workflow_dispatch Owner confirmation on main.
Preflight validates only the receipt scope and component; it never authorizes
a deploy or a historical source pin.  The E065 sub-receipt additionally pins
reviewed_source_sha and only permits release-metadata-only descendants; no
runtime/test/tool/workflow path may change after that reviewed source.
"""
import argparse
import json
import os
import re
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
AUTH = ROOT / "ops/d172-release-authorization.json"
COMPONENTS = ("worker", "android")
OWNER_REFERENCE = "OWNER_EXPLICIT_D172_20261022_GITHUB_OTA_AND_COMPLETE_APP_DEPLOY"
STATUS = "OWNER_EXPLICIT_DEPLOY_APPROVED"
CONFIRMATION_PREFIX = "DUYET D172 "
E065_KEY = "e065_obpp_delete_sync_location_release"
E065_STATUS = "OWNER_EXPLICIT_DEPLOY_APPROVED"
E065_MARKER = "D172-E065_RELEASE:"
E065_PATHS = {
    "ops/d172-release-authorization.json",
    "ops/change-continuity/D172.json",
    "ops/project-state.json",
    "ops/authority-manifest.json",
    "ops/project-scope.json",
    "ops/resource-registry.json",
    "ops/current-context.json",
    "docs/OWNER_DECISIONS.md",
    "docs/specs/OBPP1291_FALLEN_GOODS.md",
    "docs/D172_E065_DELETE_SYNC_LOCATION_RELEASE_RECEIPT_2026-12-28.md",
}
E066_KEY = "e066_obpp_schema_selfheal_worker_only"
E066_STATUS = "OWNER_EXPLICIT_WORKER_ONLY_DEPLOY_APPROVED"
E066_MARKER = "D172-E066_WORKER_ONLY:"
E066_PATHS = {
    "ops/d172-release-authorization.json",
    "ops/change-continuity/D172.json",
    "ops/project-state.json",
    "ops/authority-manifest.json",
    "ops/project-scope.json",
    "ops/resource-registry.json",
    "ops/current-context.json",
    "docs/OWNER_DECISIONS.md",
    "docs/specs/OBPP1291_FALLEN_GOODS.md",
    "docs/D172_E066_OBPP_SCHEMA_SELFHEAL_RELEASE_RECEIPT_2026-12-29.md",
}


def deny(message):
    raise SystemExit("D172_RELEASE_DENIED: " + message)


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, text=True, capture_output=True,
                          encoding="utf-8", errors="replace", check=False)


def load_receipt():
    if not AUTH.is_file():
        deny("receipt absent")
    try:
        data = json.loads(AUTH.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        deny("receipt unreadable: " + str(exc))
    if data.get("change_id") != "D172":
        deny("wrong change id")
    if data.get("owner_reference") != OWNER_REFERENCE:
        deny("wrong Owner reference")
    if data.get("status") != STATUS:
        deny("not Owner explicitly approved")
    components = data.get("approved_components")
    if components != ["worker", "android"]:
        deny("scope is not exactly worker+android")
    for key in ("stable_worker_deploy_permission", "stable_deploy_permission",
                "firebase_rules_mutation", "existing_inventory_ota_mutation",
                "d170_d171_owner_pass", "field_pass", "owner_pass"):
        if data.get(key) is not False:
            deny("scope/pass status mismatch: " + key)
    if data.get("sheet_identity_mode") != "REGISTERED_PRIVATE_SHEET_SHA256_FINGERPRINT":
        deny("sheet identity mismatch")
    approved = data.get("approved_source_sha", "")
    if not isinstance(approved, str) or not re.fullmatch(r"[0-9a-f]{40}", approved):
        deny("approved_source_sha is not a 40-hex commit")
    return data, approved


def source_is_exact(approved):
    head = git("rev-parse", "HEAD")
    if head.returncode or not re.fullmatch(r"[0-9a-f]{40}", head.stdout.strip()):
        deny("HEAD unavailable")
    head = head.stdout.strip()
    if head == approved:
        return head
    parents = git("rev-list", "--parents", "-n", "1", "HEAD")
    fields = parents.stdout.strip().split()
    if parents.returncode == 0 and len(fields) == 3 and fields[1] == approved:
        return head
    deny("HEAD is not the approved source or its protected merge commit")


def e065_is_release_descendant(approved, allowed_paths=E065_PATHS):
    """Exact reviewed source plus release-metadata-only commits."""
    head = git("rev-parse", "HEAD")
    if head.returncode or not re.fullmatch(r"[0-9a-f]{40}", head.stdout.strip()):
        deny("HEAD unavailable")
    head = head.stdout.strip()
    if approved == head:
        deny("release commit must be a release-metadata-only descendant of reviewed source")
    exists = git("cat-file", "-e", approved + "^{commit}")
    if exists.returncode:
        deny("reviewed source commit unavailable")
    ancestor = git("merge-base", "--is-ancestor", approved, head)
    if ancestor.returncode:
        deny("reviewed source is not an ancestor of HEAD")
    changed = git("diff", "--name-only", approved, head)
    if changed.returncode:
        deny("cannot compare reviewed source to HEAD")
    changed_paths = {line for line in changed.stdout.splitlines() if line.strip()}
    if not changed_paths:
        deny("release commit changes no release metadata")
    forbidden = sorted(changed_paths - allowed_paths)
    if forbidden:
        deny("non-release path changed after reviewed source: " + ",".join(forbidden))
    return head


def require_e065_event(component, approved):
    subject = git("log", "-1", "--pretty=%s").stdout.strip()
    if not subject.startswith(E065_MARKER):
        deny("protected release marker missing: " + E065_MARKER)
    event = os.getenv("GITHUB_EVENT_NAME")
    ref = os.getenv("GITHUB_REF")
    if component == "worker":
        if event != "push" or ref != "refs/heads/main":
            deny("Worker release requires protected main push with marker")
    elif component == "android":
        if event != "workflow_dispatch" or ref != "refs/heads/main":
            deny("signed APK release requires explicit workflow_dispatch on main")
        if os.getenv("D172_RELEASE_CONFIRMATION") != CONFIRMATION_PREFIX + approved:
            deny("missing exact Owner dispatch confirmation")
    else:
        deny("component not approved")


def check(component, preflight=False):
    data, approved = load_receipt()
    if component not in COMPONENTS or component not in data["approved_components"]:
        deny("component not approved: " + component)
    e066 = data.get(E066_KEY)
    if e066 is not None:
        if not isinstance(e066, dict):
            deny("E066 receipt invalid")
        expected = {
            "checkpoint": "D172-E066",
            "status": E066_STATUS,
            "owner_reference": "OWNER_20261229_D172_E066_OBPP_SCHEMA_SELFHEAL_WORKER_ONLY",
            "approved_components": ["worker"],
            "release_merge_subject_prefix": E066_MARKER,
            "field_pass": False,
            "owner_pass": False,
            "d172_lifecycle": "PENDING_HOLD",
        }
        for key, value in expected.items():
            if e066.get(key) != value:
                deny("E066 receipt mismatch: " + key)
        if component != "worker":
            deny("E066 is Worker-only; component denied: " + component)
        reviewed = e066.get("reviewed_source_sha", "")
        if not isinstance(reviewed, str) or not re.fullmatch(r"[0-9a-f]{40}", reviewed):
            deny("E066 reviewed_source_sha is not a 40-hex commit")
        subject = git("log", "-1", "--pretty=%s").stdout.strip()
        if not subject.startswith(E066_MARKER):
            deny("protected release marker missing: " + E066_MARKER)
        if preflight:
            head = e065_is_release_descendant(reviewed, E066_PATHS)
            print("D172_E066_RELEASE_GATE_PASS preflight " + component + " " + head)
            return
        if os.getenv("GITHUB_EVENT_NAME") != "push" or os.getenv("GITHUB_REF") != "refs/heads/main":
            deny("Worker release requires protected main push with marker")
        head = e065_is_release_descendant(reviewed, E066_PATHS)
        print("D172_E066_OWNER_WORKER_ONLY_EXACT_SOURCE_PASS " + component + " " + head)
        print("D172_SCOPED_RELEASE_GATE_PASS " + component + " " + reviewed[:12])
        return
    e065 = data.get(E065_KEY)
    if e065 is not None:
        if not isinstance(e065, dict):
            deny("E065 receipt invalid")
        expected = {
            "checkpoint": "D172-E065",
            "status": E065_STATUS,
            "owner_reference": "OWNER_20261228_D172_E065_DELETE_SYNC_LOCATION",
            "approved_components": ["worker", "android"],
            "release_merge_subject_prefix": E065_MARKER,
            "field_pass": False,
            "owner_pass": False,
            "d172_lifecycle": "PENDING_HOLD",
        }
        for key, value in expected.items():
            if e065.get(key) != value:
                deny("E065 receipt mismatch: " + key)
        reviewed = e065.get("reviewed_source_sha", "")
        if not isinstance(reviewed, str) or not re.fullmatch(r"[0-9a-f]{40}", reviewed):
            deny("E065 reviewed_source_sha is not a 40-hex commit")
        if preflight:
            head = e065_is_release_descendant(reviewed)
            subject = git("log", "-1", "--pretty=%s").stdout.strip()
            if not subject.startswith(E065_MARKER):
                deny("protected release marker missing: " + E065_MARKER)
            print("D172_E065_RELEASE_GATE_PASS preflight " + component + " " + head)
            return
        require_e065_event(component, reviewed)
        head = e065_is_release_descendant(reviewed)
        print("D172_E065_OWNER_DISPATCH_EXACT_SOURCE_PASS " + component + " " + head)
        print("D172_SCOPED_RELEASE_GATE_PASS " + component + " " + reviewed[:12])
        return
    if preflight:
        print("D172_SCOPED_RELEASE_GATE_PASS " + component + " preflight")
        return
    if os.getenv("GITHUB_EVENT_NAME") != "workflow_dispatch":
        deny("explicit workflow_dispatch on main required")
    if os.getenv("GITHUB_REF") != "refs/heads/main":
        deny("main ref required")
    if os.getenv("D172_RELEASE_CONFIRMATION") != CONFIRMATION_PREFIX + approved:
        deny("missing exact Owner dispatch confirmation")
    head = source_is_exact(approved)
    print("D172_OWNER_DISPATCH_EXACT_SOURCE_PASS " + component + " " + head)
    print("D172_SCOPED_RELEASE_GATE_PASS " + component + " " + approved[:12])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--component", choices=COMPONENTS, required=True)
    parser.add_argument("--preflight", action="store_true")
    args = parser.parse_args()
    check(args.component, args.preflight)
