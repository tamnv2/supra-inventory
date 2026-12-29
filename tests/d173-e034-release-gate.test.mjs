import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const r = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
test('E034 source keeps separate release gate and old gate untouched',()=>{
 const g=r('tools/d173_e034_release_gate.py'),d=r('tools/d167_release_gate.py'),w=r('.github/workflows/deploy-beta.yml'),a=r('.github/workflows/verify-relay-agent.yml'),apk=r('.github/workflows/verify-apps.yml');
 assert.match(g,/OWNER_EXPLICIT_D173_E032_DEPLOY_20261025_WEB320_AGENT142_ANDROID119/);
 assert.match(g,/protected source\/workflow drift/);assert.match(g,/d172_business_mutation/);
 assert.match(d,/D173-E034_UI_RELEASE:/);assert.match(d,/D173-E026_PHASE1_RELEASE:/);
 for(const x of [w,a,apk]) assert.match(x,/d173_e034_release_gate.py/);
 assert.match(apk,/relay-agent-v142/);assert.match(apk,/D173 E034 requires vc119/);
 assert.match(apk,/D173-E026_PHASE1_RELEASE:/);
 assert.match(a,/D173_E034_RULES_UNCHANGED_PASS/);
});
test('E034/E036 immutable history retained while E038 prepares Agent144',()=>{
 const historical=JSON.parse(r('ops/d173-e034-ui-release-authorization.json'));
 assert.equal(historical.agent_target_version,142);
 assert.equal(historical.android_target_version_code,119);
 assert.equal(historical.web_version,'3.2.0');
 const currentAgent = Number(r('relay-agent/VERSION').trim());
 assert.ok(Number.isSafeInteger(currentAgent) && currentAgent >= 145);
 assert.match(r('relay-agent/AgentConfig.cs'),new RegExp('AgentBuild = ' + currentAgent + ';'));
 const next=JSON.parse(r('ops/d173-e036-ui-release-authorization.json'));
 assert.equal(next.agent_target_version,143);
 assert.equal(next.android_target_version_code,120);
 assert.equal(next.web_version,'3.3.0');
 assert.equal(next.d172_lifecycle,'PENDING_HOLD');
 assert.equal(next.owner_pass,false);
 const notes=JSON.parse(r('android/release-notes.json'));
 // The immutable E036 receipt stays on vc120; current release notes move monotonically to vc121.
 const e110=JSON.parse(r('ops/d173-e110-release-authorization.json'));
 const e110Approved=e110.change_id==='D173' && e110.checkpoint_id==='D173-E110' &&
   e110.source_code_sha==='6f1692bbb349dca3dad982368d8631727a7ed523' &&
   e110.owner_approval_reference==='OWNER_20261101_PR815_CODE_VERIFIED_DEPLOY_PRODUCTION' &&
   e110.android_signed_ota_permission===true && e110.d172_business_mutation===false;
 const e111Approved=r('docs/OWNER_DECISIONS.md').includes('## D173-E111 — 02/11/2026: Owner chốt code và triển khai') && Number(r('relay-agent/VERSION').trim()) >= 163;
 const e123=JSON.parse(r('ops/d173-e123-release-authorization.json'));
 const e123Approved=e123.checkpoint_id==='D173-E123' && e123.android_target_version_code===124 &&
  e123.android_signed_ota_permission===true && e123.stable_deployment_permission===false &&
  e123.d172_business_mutation===false && currentAgent>=164;
 const e126=JSON.parse(r('ops/d173-e126-release-authorization.json'));
 const e126Approved=e126.checkpoint_id==='D173-E126' && e126.android_target_version_code===125 &&
  e126.android_signed_ota_permission===true && e126.d172_business_mutation===false &&
  e126.stable_deployment_permission===false && e126.approved_components.join(',')==='android';
 const e140=JSON.parse(r('ops/d173-e140-release-authorization.json'));
 const e140Source=e140.checkpoint_id==='D173-E140' && e140.owner_source_approval===true &&
   e140.agent_target_version===166 && e140.d172_business_mutation===false &&
   e140.stable_deployment_permission===false && e140.production_release_verified===false;
 const e167=JSON.parse(r("ops/d173-e165-agent174-release-authorization.json"));
 const logApproved=e167.log_protocol_approved===true && e167.owner_protected_release_approved===true;
 const e175=JSON.parse(r('ops/d173-e175-release-authorization.json'));
 const e175Approved=e175.owner_approved_code && e175.android_target_version_code===128 && e175.d172_pending_hold && e175.no_stable;
 assert.ok(notes.release_notes.every(n=>n.startsWith(e175Approved?'vc128:':logApproved?'vc127:':e140Source?'vc126:':e126Approved?'vc125:':e123Approved?'vc124:':e111Approved?'vc123:':e110Approved?'vc122:':'vc121:')));
  const e185 = JSON.parse(r("ops/d173-e185-release-authorization.json"));
  const e185WebApproved = e185.owner_code_approved === true && e185.owner_protected_release_approved === true &&
    e185.web_target_version === "3.3.6" && e185.android_mutation === false && e185.stable_mutation === false;
  const e294 = JSON.parse(r("ops/d173-e294-web3323-rollback-authorization.json"));
  const e294WebApproved = e294.owner_code_approved === true && e294.owner_production_release_approved === true &&
    e294.web_target_version === "3.3.23" && e294.d172_pending_hold === true && e294.stable_mutation === false;
  assert.match(r('web/src/web-version.ts'), e294WebApproved ? /WEB_VERSION = "3\.3\.23"/ : e185WebApproved ? /WEB_VERSION = "3\.3\.6"/ : e175Approved&&e175.web_target_version==='3.3.5'?/WEB_VERSION = "3\.3\.5"/:logApproved?/WEB_VERSION = "3\.3\.4"/:e123Approved?/WEB_VERSION = "3\.3\.3"/:/WEB_VERSION = "3\.3\.2"/);
 assert.match(r('service/wrangler.beta.toml'),/name = "supra-inventory-beta"/);
});
