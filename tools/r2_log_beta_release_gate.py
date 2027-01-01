#!/usr/bin/env python3
"""Fail closed before the Owner-authorized private R2 Beta release."""
import argparse
import json
import os
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
AUTH_PATH = ROOT / "ops/r2-log-beta-release-authorization.json"
SCOPE_PATH = ROOT / "ops/project-scope.json"
SHA = re.compile(r"^[0-9a-f]{40}$")

def require(condition, message):
    if not condition:
        raise SystemExit(f"R2_BETA_RELEASE_GATE_DENY: {message}")

def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))

def resource(scope, key):
    matches = [item for item in scope["resources"] if item.get("key") == key]
    require(len(matches) == 1, "registered R2 resource")
    return matches[0]

def validate(auth, registered, head, confirmation):
    require(auth.get("owner_release_approved") is True, "Owner release approval")
    require(auth.get("scope") == "CREATE_OR_REUSE_ONLY_THE_REGISTERED_PRIVATE_BETA_R2_LOG_ARCHIVE_AND_DEPLOY_EXISTING_BETA_WORKER", "authorized scope")
    require(auth.get("stable_mutation") is False and auth.get("d172_business_mutation") is False, "Stable/D172 isolation")
    require(auth.get("bucket_visibility") == "PRIVATE_ONLY" and auth.get("public_domain_allowed") is False and auth.get("r2_dev_allowed") is False and auth.get("bucket_listing_allowed") is False, "private R2 policy")
    require(registered.get("provider") == "Cloudflare" and registered.get("kind") == "r2_bucket" and registered.get("environment") == "beta", "registered Beta R2 identity")
    require(registered.get("name") == auth.get("bucket_name") and registered.get("binding") == auth.get("binding"), "resource and authorization mismatch")
    require(SHA.fullmatch(head or "") is not None, "exact checkout SHA")
    require(confirmation == auth.get("release_marker", "") + head, "exact Owner marker and SHA")

def authorize():
    auth = load_json(AUTH_PATH)
    scope = load_json(SCOPE_PATH)
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    require(os.environ.get("GITHUB_REPOSITORY") == "tamnv2/supra-inventory", "repository")
    require(os.environ.get("GITHUB_REF") == "refs/heads/main", "protected main")
    require(os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "manual protected dispatch only")
    require(os.environ.get("GITHUB_SHA") == head, "checkout SHA")
    validate(auth, resource(scope, auth["resource_key"]), head, os.environ.get("R2_OWNER_CONFIRMATION", ""))
    print(f"R2_BETA_RELEASE_GATE_PASS {auth['bucket_name']} {auth['binding']} {head}")

def self_test():
    auth = {"owner_release_approved": True, "scope": "CREATE_OR_REUSE_ONLY_THE_REGISTERED_PRIVATE_BETA_R2_LOG_ARCHIVE_AND_DEPLOY_EXISTING_BETA_WORKER", "stable_mutation": False, "d172_business_mutation": False, "bucket_visibility": "PRIVATE_ONLY", "public_domain_allowed": False, "r2_dev_allowed": False, "bucket_listing_allowed": False, "bucket_name": "bucket", "binding": "R2_LOG_ARCHIVE", "release_marker": "DUYET SUPRA R2 LOG BETA "}
    registered = {"provider": "Cloudflare", "kind": "r2_bucket", "environment": "beta", "name": "bucket", "binding": "R2_LOG_ARCHIVE"}
    sha = "a" * 40
    validate(auth, registered, sha, auth["release_marker"] + sha)
    try:
        validate(auth, registered, sha, "wrong")
    except SystemExit:
        print("R2_BETA_RELEASE_GATE_SELF_TEST_PASS")
        return
    raise SystemExit("self-test did not reject invalid confirmation")

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    self_test() if args.self_test else authorize()
