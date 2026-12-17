#!/usr/bin/env python3
"""Fail-closed placeholders for the spec-locked PDA backend Worker release.

No existing release grant is read or reused. The only accepted authority is
this exact file once the Owner fills in an approved merge SHA and flips
owner_release_approved. Until then every mode denies, including --preflight.
"""
import argparse
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

REPO = "tamnv2/supra-inventory"
BRANCH = "feat/pda-backend-spec-locked"
AUTH = Path("ops/pda-manager-spec-locked-release-authorization.json")
MARKER = "D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE: PDA_BACKEND_V1 "
CONFIRMATION = "DUYET PDA BACKEND V1 WORKER ONLY "


def deny(reason):
    raise SystemExit("PDA_MANAGER_SPEC_LOCKED_RELEASE_NOT_APPROVED: " + reason)


def load_authorization():
    try:
        data = json.loads(AUTH.read_text(encoding="utf-8"))
    except Exception:
        deny("authorization file missing or invalid")
    if not isinstance(data, dict):
        deny("authorization file must be an object")
    return data


def preflight():
    data = load_authorization()
    if data.get("branch") != BRANCH:
        deny("wrong branch")
    if data.get("scope") != "PDA_MANAGER_SPEC_LOCKED_BACKEND_V1":
        deny("wrong scope")
    if data.get("reuse_existing_grants") is not False:
        deny("existing grants may not be reused")
    if data.get("approved_merge") is None or data.get("owner_release_approved") is not True:
        deny("Owner approval and approved_merge are not present")
    approved = str(data.get("approved_merge"))
    if len(approved) != 40 or any(c not in "0123456789abcdef" for c in approved):
        deny("approved_merge is not an exact commit SHA")
    print("PDAM_SPEC_LOCKED_RELEASE_CONTROL_PLANE_ONLY")


def release():
    # Re-run all controls, then require the exact merge marker and dispatch.
    preflight()
    data = load_authorization()
    fence = "055dd826c0d4654099b40e8b39bce0239e63d4b6"
    if data.get("live_worker_fence") != fence:
        deny("live worker fence changed")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    if head != str(data["approved_merge"]):
        deny("HEAD is not the approved merge commit")
    if subprocess.run(["git", "merge-base", "--is-ancestor", fence, head]).returncode != 0:
        deny("approved source does not contain the live worker fence")
    marker = MARKER + str(data["approved_merge"])
    confirmation = CONFIRMATION + str(data["approved_merge"])
    if os.environ.get("PDAM_PDA_BACKEND_V1_CONFIRMATION") != confirmation:
        deny("dispatch confirmation missing or mismatched")
    subject = subprocess.check_output(["git", "log", "-1", "--format=%s"], text=True).strip()
    if subject != marker:
        deny("release marker missing or mismatched")
    try:
        with urllib.request.urlopen("https://inventory.supra.cc.cd/health", timeout=25) as response:
            health = json.loads(response.read().decode("utf-8"))
    except Exception:
        deny("live Worker health readback failed")
    if health.get("status") != "ok" or health.get("environment") != "beta":
        deny("live Worker health is not beta/ok")
    if health.get("source_commit") != fence:
        deny("live Worker source fence is not the approved base")
    if health.get("storage", {}).get("ok") is not True:
        deny("live Worker storage is not healthy")
    print("PDAM_SPEC_LOCKED_RELEASE_EXACT_AUTHORITY_PASS")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--release", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    data = load_authorization()
    if args.self_test:
        if data.get("approved_merge") is not None or data.get("owner_release_approved") is not False:
            deny("self-test requires an unapproved placeholder")
        print("PDAM_SPEC_LOCKED_RELEASE_GATE_SELF_TEST_PASS")
        return
    if args.release:
        release()
        return
    preflight()
    deny("no production release authorization")


if __name__ == "__main__":
    if len(sys.argv) == 1:
        try:
            main()
        except SystemExit:
            raise
    else:
        main()
