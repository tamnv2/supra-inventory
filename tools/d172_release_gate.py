#!/usr/bin/env python3
"""D172 clean-baseline release gate.

Historical E064 pin/allowlist logic is retired.  A release now requires:
  * an immutable D172 Owner receipt marked OWNER_EXPLICIT_DEPLOY_APPROVED;
  * the exact approved source SHA to be HEAD, or the second parent of a
    protected merge commit at HEAD;
  * an explicit workflow_dispatch Owner confirmation on main.
Preflight validates only the receipt scope and component; it never authorizes
a deploy or a historical source pin.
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


def check(component, preflight=False):
    data, approved = load_receipt()
    if component not in COMPONENTS or component not in data["approved_components"]:
        deny("component not approved: " + component)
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
