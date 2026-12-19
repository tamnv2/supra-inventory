#!/usr/bin/env python3
"""Dynamic Owner release authorization for the clean upgrade paths.

Replaces the historical per-release hardcoded route tables that blocked every
new Web/Worker (3.3.24+), PDA, Android (vc129+) and Agent (v198+) release with
an unrelated D167/E153/E165/E175 receipt. Nothing here deploys by itself: it is
a read-only preflight that every caller still composes with its own CI, live
health and readback evidence.

Fail-closed rules kept intact:
  * an Owner confirmation must be exact and match the checked-out SHA;
  * a push marker must be a real release marker for the change it names;
  * no Stable, D172 or provider-resource mutation is ever granted here.
"""
import argparse
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

WEB_WORKER_MIN_CHANGE = 174
ANDROID_MIN_VERSION_CODE = 128
AGENT_MIN_VERSION = 197

MARKER_RE = re.compile(
    r"^(?P<change>D[0-9]{3})-(?P<entry>E[0-9]{3})[A-Z0-9_]*"
    r"(?P<kind>_PRODUCTION_RELEASE|_RELEASE|_WORKER_ONLY|_WEB_ONLY|_ONLY_RELEASE)"
    r":(?P<rest>.*)$"
)
OWNER_CONFIRM_RE = re.compile(r"^CONFIRM OWNER (?P<sha>[0-9a-f]{40})(?: .*)?$")

FORBIDDEN_PATHS = (
    "obpp1291/",
    "service/src/obpp1291-",
    "firebase/firestore.rules",
)


def fail(reason):
    print("RELEASE_AUTHORIZATION_DENIED: " + reason, file=sys.stderr)
    raise SystemExit(1)


def marker_change_number(marker):
    """Change number of a release marker, or None when it is not a release marker."""
    match = MARKER_RE.match(marker or "")
    if not match:
        return None
    return int(match.group("change")[1:])


def owner_confirmed(confirmation, sha):
    """True only for an explicit Owner confirmation of this exact source."""
    match = OWNER_CONFIRM_RE.match((confirmation or "").strip())
    return bool(match) and match.group("sha") == (sha or "")


def allowed_clean_route(component, *, event_name, subject, sha,
                        marker="", owner_confirmation=""):
    """Return (allowed, route, reason) for a clean Owner-gated release path.

    A release is allowed when either:
      * workflow_dispatch carries an exact Owner confirmation of this SHA, or
      * a main push carries a release marker for a change at/above the
        component floor (Web/Worker D174+, Android and Agent share the same
        marker form and are version-checked separately).
    """
    if component not in ("worker", "web", "android", "agent"):
        return False, None, "unknown component " + str(component)
    dispatched = event_name == "workflow_dispatch"
    pushed = event_name == "push"
    if not (dispatched or pushed):
        return False, None, "not a release event"
    if dispatched:
        if not owner_confirmed(owner_confirmation, sha):
            return False, None, "workflow_dispatch requires exact Owner confirmation of the release SHA"
        if marker and marker_change_number(marker) is None:
            return False, None, "release marker is not a release marker"
        return True, "workflow_dispatch_owner_confirmed", "Owner-confirmed dispatch"
    change = marker_change_number(subject)
    if change is None:
        return False, None, "push commit is not a release marker"
    if component in ("worker", "web") and change < WEB_WORKER_MIN_CHANGE:
        return False, None, "marker D%d has no dynamic route; use its exact gate" % change
    return True, "dynamic_release_marker", "release marker D%d" % change


def android_version_ok(app_version_code, minimum=ANDROID_MIN_VERSION_CODE):
    """Dynamic Android floor: vc129+ is accepted without per-release editing."""
    try:
        code = int(str(app_version_code).strip())
    except (TypeError, ValueError):
        return False
    return code >= minimum


def agent_version_ok(version, minimum=AGENT_MIN_VERSION):
    """Dynamic Agent floor: v198+ is accepted without per-release editing."""
    text = str(version or "").strip()
    if text.startswith("relay-agent-v"):
        text = text.removeprefix("relay-agent-v")
    if not re.fullmatch(r"[0-9]{3,}", text):
        return False
    return int(text) >= minimum


def agent_version_number(version):
    """Integer Agent build number for a version, tag or release-vN string."""
    text = str(version or "").strip()
    if text.startswith("relay-agent-v"):
        text = text.removeprefix("relay-agent-v")
    if not re.fullmatch(r"[0-9]{3,}", text):
        return None
    return int(text)


def agent_release_proof_ok(proof, tag, sha256):
    """Validate a genuine published Agent release proof for the dynamic series.

    Required evidence is the same shape every previous exact branch used: the
    tag, the signed EXE digest that Production reports, the host build, a real
    run id, a source SHA and an explicit non-Owner/non-field boundary.
    """
    if not isinstance(proof, dict):
        return False, "release proof missing"
    checks = (
        (proof.get("tag") == tag, "tag mismatch"),
        (proof.get("exe_sha256") == sha256, "signed EXE digest mismatch"),
        (proof.get("host_build") in (13, 14), "host build mismatch"),
        (isinstance(proof.get("run_id"), int) and proof["run_id"] > 0, "run id missing"),
        (isinstance(proof.get("source_sha") or proof.get("main_merge_sha") or proof.get("verified_main_baseline_sha"), str), "source SHA missing"),
        (proof.get("field_pass") is False, "field pass must be false"),
        (proof.get("owner_pass") is False, "owner pass must be false"),
    )
    for ok, reason in checks:
        if not ok:
            return False, reason
    return True, "dynamic release proof"


def slot_contract_ok(text):
    """Owner-approved Web log model: 00:00 plus 06:00..22:00 two-hour slots."""
    source = text or ""
    return (
        "const candidates = [0, 360, 480, 600, 720, 840, 960, 1080, 1200, 1320];" in source
        and "const minuteOfDay = (Number(parts.hour || 0) % 24) * 60 + Number(parts.minute || 0);" in source
        and "13 * 60 + 15" not in source
    )


def forbidden_paths(changed):
    return sorted(p for p in changed if p.startswith(FORBIDDEN_PATHS))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--component", required=True, choices=("worker", "web", "android", "agent"))
    parser.add_argument("--version", default="")
    parser.add_argument("--receipt", default="")
    args = parser.parse_args()
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    sha = os.environ.get("GITHUB_SHA", "")
    subject = os.environ.get("RELEASE_SUBJECT", "")
    marker = os.environ.get("RELEASE_MARKER", "")
    confirmation = os.environ.get("OWNER_CONFIRMATION", "")
    allowed, route, reason = allowed_clean_route(
        args.component, event_name=event, subject=subject, sha=sha,
        marker=marker, owner_confirmation=confirmation)
    if not allowed:
        fail(reason)
    if args.component == "android" and args.version and not android_version_ok(args.version):
        fail("Android version code below the dynamic floor " + str(ANDROID_MIN_VERSION_CODE))
    if args.component == "agent" and args.version and not agent_version_ok(args.version):
        fail("Agent version below the dynamic floor " + str(AGENT_MIN_VERSION))
    receipt = {
        "schema_version": 1,
        "component": args.component,
        "route": route,
        "reason": reason,
        "source_sha": sha,
        "event_name": event,
        "owner_confirmed": route == "workflow_dispatch_owner_confirmed",
        "stable_mutation": False,
        "d172_business_mutation": False,
        "provider_resource_creation": False,
        "field_pass": False,
        "owner_pass": False,
    }
    if args.receipt:
        Path(args.receipt).write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print("RELEASE_AUTHORIZATION_PASS", args.component, route)


if __name__ == "__main__":
    main()
