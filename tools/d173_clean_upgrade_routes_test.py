#!/usr/bin/env python3
"""Fast simulation proving the four former upgrade traps now PASS the gate.

Covers Web/Worker 3.3.24+, a new PDA baseline, APK vc129 and Agent v198, and
proves the fail-closed behaviour is still denied. No network, no mutation.
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

from release_authorization import (  # noqa: E402
    AGENT_MIN_VERSION, ANDROID_MIN_VERSION_CODE, WEB_WORKER_MIN_CHANGE,
    agent_release_proof_ok, agent_version_number, agent_version_ok,
    allowed_clean_route, android_version_ok, forbidden_paths,
    marker_change_number, owner_confirmed, slot_contract_ok)
from pda_manager_generic_release_gate import owner_dispatch_confirmed  # noqa: E402

SHA = "0" * 39 + "1"
FAILURES = []


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name)
    if not condition:
        FAILURES.append(name)


def main():
    # Trap 1 - Web/Worker 3.3.24+ clean path.
    check("web324_push_marker_denied", not allowed_clean_route(
        "web", event_name="push",
        subject="D174-E001_WEB3324_PRODUCTION_RELEASE: 3.3.24 " + SHA,
        sha=SHA)[0])
    check("worker324_push_marker_denied", not allowed_clean_route(
        "worker", event_name="push",
        subject="D174-E002_WORKER_PRODUCTION_RELEASE: 3.3.24 " + SHA,
        sha=SHA)[0])
    check("web324_owner_dispatch_allowed", allowed_clean_route(
        "web", event_name="workflow_dispatch", subject="Merge pull request #2000",
        sha=SHA, marker="D174-E003_WEB_PRODUCTION_RELEASE:",
        owner_confirmation="CONFIRM OWNER " + SHA)[0])
    check("worker324_owner_dispatch_allowed", allowed_clean_route(
        "worker", event_name="workflow_dispatch", subject="Merge pull request #2000",
        sha=SHA, marker="D174-E004_WORKER_PRODUCTION_RELEASE:",
        owner_confirmation="CONFIRM OWNER " + SHA)[0])
    check("web_dispatch_without_owner_denied", not allowed_clean_route(
        "web", event_name="workflow_dispatch", subject="Merge pull request #2000",
        sha=SHA)[0])
    check("web_dispatch_wrong_sha_denied", not allowed_clean_route(
        "web", event_name="workflow_dispatch", subject="Merge pull request #2000",
        sha=SHA, owner_confirmation="CONFIRM OWNER " + "f" * 40)[0])
    check("web_non_release_commit_denied", not allowed_clean_route(
        "web", event_name="push", subject="Merge pull request #1999 from x/y", sha=SHA)[0])
    check("web_old_d167_marker_not_dynamic", not allowed_clean_route(
        "web", event_name="push", subject="D167-E053_WEB_RELEASE: 3.1.0", sha=SHA)[0])
    check("web_worker_floor_is_174", WEB_WORKER_MIN_CHANGE == 174)

    # Trap 1b - obsolete 13:15/21:15 literal guard replaced by the real model.
    current = (ROOT / "web/src/runtime-logger.ts").read_text(encoding="utf-8")
    check("runtime_logger_10_slot_contract", slot_contract_ok(current))
    check("obsolete_1315_literal_absent", "minuteOfDay < 13 * 60 + 15" not in current)

    # Trap 2 - new PDA baseline without PR1020/branch/base-commit lock.
    gate = (ROOT / "tools/pda_manager_release_gate.py").read_text(encoding="utf-8")
    generic = (ROOT / "tools/pda_manager_generic_release_gate.py").read_text(encoding="utf-8")
    deploy = (ROOT / ".github/workflows/deploy-beta.yml").read_text(encoding="utf-8")
    check("pda_gate_has_no_exact_auth_copy", chr(34) + "schema_version" + chr(34) + ":1," + chr(34) + "change_id" not in gate)
    check("pda_gate_dynamic_baseline_ancestry", "is not an ancestor of the current base" in gate)
    check("pda_generic_gate_owner_confirmed", "CONFIRM OWNER" in generic and "PDA_GENERIC" in generic)
    check("pda_generic_gate_dynamic_ci", "validate_ci" in generic)
    check("pda_generic_push_marker_denied", not owner_dispatch_confirmed(
        "push", "CONFIRM OWNER " + SHA, SHA))
    check("pda_generic_dispatch_allowed", owner_dispatch_confirmed(
        "workflow_dispatch", "CONFIRM OWNER " + SHA, SHA))
    check("pda_generic_dispatch_wrong_sha_denied", not owner_dispatch_confirmed(
        "workflow_dispatch", "CONFIRM OWNER " + "f" * 40, SHA))
    check("pda_generic_dispatch_empty_denied", not owner_dispatch_confirmed(
        "workflow_dispatch", "", SHA))
    check("pda_dynamic_wired_in_deploy", "pda_manager_generic_release_gate.py --release" in deploy)
    check("pda_d172_source_forbidden", "service/src/obpp1291-" in generic)

    # Trap 3 - APK vc129+ dynamic floor.
    check("android_floor_is_128", ANDROID_MIN_VERSION_CODE == 128)
    check("vc129_allowed", android_version_ok("129"))
    check("vc130_allowed", android_version_ok(130))
    check("vc128_allowed", android_version_ok("128"))
    check("vc127_denied", not android_version_ok("127"))
    check("vc_garbage_denied", not android_version_ok("vc-next"))
    apps = (ROOT / ".github/workflows/verify-apps.yml").read_text(encoding="utf-8")
    check("apps_has_owner_dispatch_input", "android_release_confirmation:" in apps)
    check("apps_vc128_pin_removed", "E175 expected Android vc128" not in apps)
    check("android_vc129_push_marker_denied", not allowed_clean_route(
        "android", event_name="push", subject="D174-E010_ANDROID_ONLY_RELEASE: vc129",
        sha=SHA, marker="D174-E010_ANDROID_ONLY_RELEASE:")[0])
    check("android_vc129_dispatch_allowed", allowed_clean_route(
        "android", event_name="workflow_dispatch", subject="Merge pull request #2001",
        sha=SHA, marker="D174-E010_ANDROID_ONLY_RELEASE:",
        owner_confirmation="CONFIRM OWNER " + SHA)[0] and android_version_ok("129"))
    check("android_vc129_dispatch_missing_owner_denied", not allowed_clean_route(
        "android", event_name="workflow_dispatch", subject="Merge pull request #2001",
        sha=SHA, marker="D174-E010_ANDROID_ONLY_RELEASE:")[0])
    check("android_vc129_dispatch_wrong_sha_denied", not allowed_clean_route(
        "android", event_name="workflow_dispatch", subject="Merge pull request #2001",
        sha=SHA, marker="D174-E010_ANDROID_ONLY_RELEASE:",
        owner_confirmation="CONFIRM OWNER " + "f" * 40)[0])
    check("apps_dispatch_enables_release", 'if [ "${{ github.event_name }}" = "workflow_dispatch" ]; then' in apps)
    check("apps_push_generic_marker_denied", "push marker is forbidden" in apps)
    apps_publish = apps.rsplit("      - name: Publish signed Beta auto-update release", 1)[1]
    apps_publish_if = apps_publish.split("if: ", 1)[1].splitlines()[0].strip()
    check("apps_publish_dispatch_wired",
          apps_publish_if.startswith("github.event_name == 'workflow_dispatch'")
          and "'push'" not in apps_publish_if
          and "steps.android_owner_release_gate.outputs.owner_sha_confirmed == 'true'" in apps_publish_if)

    # Trap 4 - Agent v198+ dynamic floor.
    check("agent_floor_is_197", AGENT_MIN_VERSION == 197)
    check("v198_allowed", agent_version_ok("198"))
    check("v198_tag_allowed", agent_version_ok("relay-agent-v198"))
    check("v197_allowed", agent_version_ok("197"))
    check("v196_denied", not agent_version_ok("196"))
    check("agent_version_number", agent_version_number("relay-agent-v198") == 198)
    proof = {
        "tag": "relay-agent-v198",
        "exe_sha256": "a" * 64,
        "host_build": 14,
        "run_id": 99000000001,
        "source_sha": "b" * 40,
        "field_pass": False,
        "owner_pass": False,
    }
    check("agent_v198_proof_ok", agent_release_proof_ok(proof, "relay-agent-v198", "a" * 64)[0])
    check("agent_v198_proof_wrong_digest_denied",
          not agent_release_proof_ok(proof, "relay-agent-v198", "c" * 64)[0])
    check("agent_proof_owner_pass_denied",
          not agent_release_proof_ok(dict(proof, owner_pass=True), "relay-agent-v198", "a" * 64)[0])
    agent_flow = (ROOT / ".github/workflows/verify-relay-agent.yml").read_text(encoding="utf-8")
    guard = (ROOT / "tools/authority_guard.py").read_text(encoding="utf-8")
    check("agent_dynamic_publish_wired", "AGENT_DYNAMIC_OWNER_GATED_PUBLISH_PASS" in agent_flow)
    check("authority_guard_dynamic_floor", "AGENT_DYNAMIC_FLOOR = 197" in guard)
    check("agent_v198_push_marker_denied", not allowed_clean_route(
        "agent", event_name="push", subject="D174-E011_AGENT_ONLY_RELEASE: v198",
        sha=SHA, marker="D174-E011_AGENT_ONLY_RELEASE:")[0])
    check("agent_v198_dispatch_allowed", allowed_clean_route(
        "agent", event_name="workflow_dispatch", subject="Merge pull request #2002",
        sha=SHA, marker="D174-E011_AGENT_ONLY_RELEASE:",
        owner_confirmation="CONFIRM OWNER " + SHA)[0] and agent_version_ok("198"))
    check("agent_v198_dispatch_missing_owner_denied", not allowed_clean_route(
        "agent", event_name="workflow_dispatch", subject="Merge pull request #2002",
        sha=SHA, marker="D174-E011_AGENT_ONLY_RELEASE:")[0])
    check("agent_v198_dispatch_wrong_sha_denied", not allowed_clean_route(
        "agent", event_name="workflow_dispatch", subject="Merge pull request #2002",
        sha=SHA, marker="D174-E011_AGENT_ONLY_RELEASE:",
        owner_confirmation="CONFIRM OWNER " + "f" * 40)[0])
    check("agent_has_owner_dispatch_input", "agent_release_confirmation:" in agent_flow)
    check("agent_has_owner_confirmation_env", "OWNER_CONFIRMATION: ${{ inputs.agent_release_confirmation }}" in agent_flow)
    check("agent_push_generic_marker_denied", "push commit marker cannot authorize generic Agent release" in agent_flow)
    agent_publish = agent_flow.rsplit("      - name: Publish dedicated Agent prerelease", 1)[1]
    agent_publish_if = agent_publish.split("if: ", 1)[1].splitlines()[0].strip()
    check("agent_publish_dispatch_wired",
          agent_publish_if.startswith("github.event_name == 'workflow_dispatch'")
          and "'push'" not in agent_publish_if
          and "steps.agent_owner_release_gate.outputs.owner_sha_confirmed == 'true'" in agent_publish_if)
    agent_bundle = agent_flow.rsplit("      - name: Publish Agent-owned Fixed WebView2 browser bundle", 1)[1]
    agent_bundle_if = agent_bundle.split("if: ", 1)[1].splitlines()[0].strip()
    check("agent_bundle_publish_dispatch_only",
          agent_bundle_if.startswith("github.event_name == 'workflow_dispatch'")
          and "'push'" not in agent_bundle_if
          and "steps.agent_owner_release_gate.outputs.owner_sha_confirmed == 'true'" in agent_bundle_if)

    # Guard rails that must never regress.
    check("forbidden_paths_detects_d172",
          forbidden_paths(["obpp1291/app.ts", "web/src/a.ts"]) == ["obpp1291/app.ts"])
    check("owner_confirmed_exact", owner_confirmed("CONFIRM OWNER " + SHA, SHA))
    check("owner_confirmed_inexact_denied", not owner_confirmed("CONFIRM OWNER " + "f" * 40, SHA))
    check("release_marker_parse", marker_change_number("D174-E001_W_AGENT_ONLY_RELEASE: v198") == 174)
    check("non_marker_parse_none", marker_change_number("Merge pull request #1 from a/b") is None)

    if FAILURES:
        print("SIMULATION_FAIL: " + ", ".join(FAILURES))
        raise SystemExit(1)
    print("CLEAN_UPGRADE_ROUTES_SIMULATION_PASS")


if __name__ == "__main__":
    main()
