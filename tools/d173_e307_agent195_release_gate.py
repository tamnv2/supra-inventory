#!/usr/bin/env python3
"""E307 Agent195 OTA-only retry: existing verified Worker, immutable runtime source."""
import argparse,json,os,re,subprocess
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
BASE="1ad55bb30f65d2e4e374692401f9ae102e0769d8"
MARKER="D173-E307_AGENT195_ONLY_RELEASE:"
ALLOWED={".github/workflows/d173-e307-agent195-ota.yml",".github/workflows/d173-e298-pickface-sku.yml","tools/d173_e307_agent195_release_gate.py","ops/d173-e307-agent195-release-authorization.json","ops/change-continuity/D173.json","ops/project-state.json","ops/current-context.json","ops/authority-manifest.json"}
PINNED=("service/","relay-agent/","tests/","tools/",".github/workflows/")
def deny(reason): raise SystemExit("D173_E307_RELEASE_DENIED:"+reason)
def git(*args):
 p=subprocess.run(["git",*args],cwd=ROOT,capture_output=True,text=True)
 if p.returncode: deny("GIT_"+args[0])
 return p.stdout.strip()
def main():
 ap=argparse.ArgumentParser();ap.add_argument("--preflight",action="store_true");args=ap.parse_args()
 a=json.loads((ROOT/"ops/d173-e307-agent195-release-authorization.json").read_text(encoding="utf-8"))
 expected={"change_id":"D173-E307","base_main_sha":BASE,"source_pr":1003,"owner_production_release_approved":True,"scope":"AGENT195_OTA_ONLY_NO_WORKER_REDEPLOY","worker_verified_sha":BASE,"worker_verified_run_id":47640316228,"d172_isolation_required":True,"stable_mutation":False,"release_marker":MARKER,"target_agent_version":195,"host_build_unchanged":14}
 if any(a.get(k)!=v for k,v in expected.items()): deny("AUTH_SCOPE")
 if (ROOT/"relay-agent/VERSION").read_text().strip()!="195" or "AgentBuild = 195;" not in (ROOT/"relay-agent/AgentConfig.cs").read_text(encoding="utf-8") or "0.195.0.0" not in (ROOT/"relay-agent/SupraInventoryRelayAgent.csproj").read_text(encoding="utf-8") or "RequiredHostBuild = 14;" not in (ROOT/"relay-agent/AgentBrowserBundle.cs").read_text(encoding="utf-8"): deny("VERSION_OR_HOST")
 if args.preflight:
  if git("merge-base",BASE,"HEAD")!=BASE: deny("BASE")
 else:
  if os.environ.get("GITHUB_EVENT_NAME")!="push" or os.environ.get("GITHUB_REF")!="refs/heads/main": deny("MAIN_ONLY")
  parents=git("rev-list","--parents","-n","1","HEAD").split()
  if len(parents)!=3 or parents[1]!=BASE or not git("log","-1","--format=%s").startswith(MARKER): deny("MERGE_OR_BASE")
 paths=set(git("diff","--name-only",BASE,"HEAD").splitlines())
 if paths-ALLOWED or not {".github/workflows/d173-e307-agent195-ota.yml","tools/d173_e307_agent195_release_gate.py"}.issubset(paths): deny("SCOPE")
 if args.preflight: print("D173_E307_SCOPE_PREFLIGHT_PASS");return
 ci=a.get("source_ci_sha","")
 if not isinstance(ci,str) or not re.fullmatch("[a-f0-9]{40}",ci): deny("CI_PIN")
 git("merge-base","--is-ancestor",ci,parents[2])
 if git("diff","--name-only",ci,"HEAD","--",*PINNED): deny("SOURCE_DRIFT")
 if a.get("source_ci_verified") is not True or any(a.get(k) is not True for k in ("native_windows_pass","d172_regression_pass","authority_guard_pass","continuity_guard_pass")) or len(a.get("required_ci_run_ids",[]))<6: deny("CI_EVIDENCE")
 print("D173_E307_AGENT195_OTA_EXACT_SOURCE_GATE_PASS")
if __name__=="__main__":main()
