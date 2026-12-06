#!/usr/bin/env python3
"""D173 E298/E302 exact-source, existing Worker + Agent SKU-only release gate. No secret values."""
import argparse, json, os, re, subprocess
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
BASE="6402c6fd1c029ff968a7e233d3662cffc4dbf357"
MARKER="D173-E298_PICKFACE_SKU_PRODUCTION_RELEASE:"
AUTH=ROOT/"ops/d173-e298-pickface-release-authorization.json"
ALLOWED={
 "service/src/d173-pickface-sku.ts","service/src/index.ts","service/src/core.ts",
 "tests/d173-e298-pickface-sku.test.mjs",".github/workflows/d173-e298-pickface-sku.yml",
 ".github/workflows/deploy-beta.yml","tools/d173_e298_pickface_release_gate.py",
 "tools/d173_e298_pickface_smoke.mjs","ops/d173-e298-pickface-release-authorization.json",
 "ops/change-continuity/D173.json","ops/authority-manifest.json","ops/project-state.json",
 "ops/current-context.json","ops/project-scope.json","ops/resource-registry.json",
 "docs/OWNER_DECISIONS.md","docs/specs/SKU_MASTER.md","docs/D173_E303_BASE_UNITS_INTEGRATION_2026-12-06.md",
 "service/src/d167-sku-sync-core.ts","service/src/d167-sku-sync-logic.ts",
 "relay-agent/D167SkuWorkbook.cs","relay-agent/D167SkuServiceClient.cs","relay-agent/Program.cs",
 "relay-agent/AgentConfig.cs","relay-agent/VERSION","relay-agent/SupraInventoryRelayAgent.csproj",
 "tests/d173-e302-base-units-publish.test.mjs",".github/workflows/d173-e302-agent195-ota.yml",
 ".github/workflows/verify-relay-agent.yml",".github/workflows/deploy-beta-firestore.yml",
}
PINNED=("service/","relay-agent/","tests/",".github/workflows/","tools/")
def deny(reason): raise SystemExit("D173_E298_RELEASE_DENIED:"+reason)
def git(*args):
 p=subprocess.run(["git",*args],cwd=ROOT,capture_output=True,text=True)
 if p.returncode: deny("GIT_"+args[0])
 return p.stdout.strip()
def main():
 parser=argparse.ArgumentParser()
 parser.add_argument("--preflight",action="store_true")
 args=parser.parse_args()
 a=json.loads(AUTH.read_text(encoding="utf-8"))
 if any(a.get(k)!=v for k,v in {"schema_version":1,"change_id":"D173-E298","base_main_sha":BASE,
  "source_pr":1001,"owner_production_release_approved":True,"scope":"EXISTING_WORKER_CORE_SKU_AND_AGENT195",
  "d172_isolation_required":True,"stable_mutation":False,"new_provider_resources":False,"release_marker":MARKER,
  "base_units_source_verified":True,"owner_key_reported_created":True,
  "approved_components":["worker","agent"],"target_agent_version":195,"host_build_unchanged":14}.items()): deny("AUTH_SCOPE_OR_SOURCE")
 if (ROOT/"relay-agent/VERSION").read_text().strip()!="195" or "AgentBuild = 195;" not in (ROOT/"relay-agent/AgentConfig.cs").read_text(encoding="utf-8") or "0.195.0.0" not in (ROOT/"relay-agent/SupraInventoryRelayAgent.csproj").read_text(encoding="utf-8") or "RequiredHostBuild = 14;" not in (ROOT/"relay-agent/AgentBrowserBundle.cs").read_text(encoding="utf-8"): deny("AGENT195_HOST14_VERSION")
 if args.preflight:
  if git("merge-base",BASE,"HEAD")!=BASE: deny("BASE_MISMATCH")
 else:
  if os.environ.get("GITHUB_EVENT_NAME")!="push" or os.environ.get("GITHUB_REF")!="refs/heads/main": deny("PROTECTED_MAIN_ONLY")
  parents=git("rev-list","--parents","-n","1","HEAD").split()
  if len(parents)!=3 or parents[1]!=BASE or not git("log","-1","--format=%s").startswith(MARKER): deny("MERGE_OR_BASE")
 paths=set(git("diff","--name-only",BASE,"HEAD").splitlines())
 if paths-ALLOWED: deny("OUT_OF_SCOPE:"+",".join(sorted(paths-ALLOWED)))
 if not {"service/src/d173-pickface-sku.ts","service/src/d167-sku-sync-core.ts","service/src/index.ts","service/src/core.ts","relay-agent/D167SkuWorkbook.cs","relay-agent/D167SkuServiceClient.cs","relay-agent/VERSION","tests/d173-e298-pickface-sku.test.mjs","tests/d173-e302-base-units-publish.test.mjs",".github/workflows/d173-e302-agent195-ota.yml"}.issubset(paths): deny("SOURCE_MISSING")
 if args.preflight:
  print("D173_E302_SCOPE_PREFLIGHT_PASS")
  return
 if a.get("source_ci_verified") is not True: deny("SOURCE_CI_UNVERIFIED")
 ci=a.get("source_ci_sha","")
 if not isinstance(ci,str) or not re.fullmatch("[a-f0-9]{40}",ci): deny("CI_PIN_MISSING")
 git("merge-base","--is-ancestor",ci,parents[2])
 if git("diff","--name-only",ci,"HEAD","--",*PINNED): deny("SOURCE_DRIFT")
 if any(a.get(k) is not True for k in ("pickface_tests_pass","native_windows_pass","d172_regression_pass","authority_guard_pass","continuity_guard_pass")): deny("REQUIRED_CI")
 if not isinstance(a.get("required_ci_run_ids"),list) or len(a["required_ci_run_ids"])<5: deny("CI_RECEIPTS")
 print("D173_E298_EXACT_SOURCE_PRODUCTION_GATE_PASS")
if __name__=="__main__": main()
