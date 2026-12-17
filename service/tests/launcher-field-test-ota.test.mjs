import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {validateLauncherRules,verifyLauncherOwnerApproval,resolveLauncherManifest} from "../src/launcher-update-policy.ts";
const version="0.4.8",tag="v0.4.8-field-test",sha256="a".repeat(64);
const rule={id:"owner-v0-4-8-all",scope:"ALL",targets:[],version,version_code:408,release_tag:tag,sha256,required:false,enabled:true};
const receipt={schema:"supra.launcher.owner_receipt.v1",approved_by:"tamnv2",approval_run:"https://github.com/tamnv2/supra-pda-launcher/actions/runs/123",version,version_code:408,scope:"ALL",scope_sha256:createHash("sha256").update(JSON.stringify({scope:"ALL",targets:[],version})).digest("hex"),sha256,target_count:0,required:false,rollout_enabled:false,policy_id:rule.id,release_tag:tag,field_status:"MANUAL_FIELD_TEST"};
test("field-test explicit tag, optional only, exact receipt",async t=>{
  assert.deepEqual(validateLauncherRules([rule]),[rule]);
  assert.throws(()=>validateLauncherRules([{...rule,required:true}]),/FIELD_TEST_OPTIONAL_ONLY/);
  assert.throws(()=>validateLauncherRules([{...rule,release_tag:"v0.4.9"}]),/INVALID_UPDATE_RELEASE_TAG/);
  let reply=receipt;
  t.mock.method(globalThis,"fetch",async url=>{assert.equal(url,"https://github.com/tamnv2/supra-pda-launcher/releases/download/"+tag+"/launcher-rollout-receipt.json");return Response.json(reply)});
  await verifyLauncherOwnerApproval([rule]);
  for(const wrong of [{field_status:"FIELD_PASS"},{release_tag:"v0.4.8"},{sha256:"b".repeat(64)},{required:true},{scope:"DEVICE"}]){
    reply={...receipt,...wrong};await assert.rejects(verifyLauncherOwnerApproval([rule]));
  }
  await assert.rejects(verifyLauncherOwnerApproval([{...rule,required:true}]),/FIELD_TEST_OPTIONAL_ONLY/);
});
test("registered device gets field-test path, never required; invalid stored field-test skipped",async()=>{
 const foundation={tag:"v0.3.25",version:"0.3.25",version_code:325,sha256:"b".repeat(64),stable_download_path:"/downloads/launcher/latest"};
 let stored=rule;
 const core={fetch:async url=>Response.json(url.includes("pda-registry")?{registered:true,record:{model:"DT50"}}:{revision:1,rules:[stored]})};
 const env={INVENTORY_CORE:{idFromName:x=>x,get:()=>core}};
 const m=await resolveLauncherManifest(env,"b".repeat(64),foundation);
 assert.equal(m.tag,tag);assert.equal(m.apk_path,"/downloads/launcher/releases/0.4.8-field-test");assert.equal(m.required,false);
 stored={...rule,required:true};assert.equal((await resolveLauncherManifest(env,"b".repeat(64),foundation)).version,"0.3.25");
});
test("legacy official receipt remains compatible",async t=>{
 const {release_tag,...official}=rule;const {release_tag:ignore,...oldReceipt}=receipt;
 t.mock.method(globalThis,"fetch",async url=>{assert.equal(url,"https://github.com/tamnv2/supra-pda-launcher/releases/download/v0.4.8/launcher-rollout-receipt.json");return Response.json({...oldReceipt,field_status:"FIELD_PENDING"})});
 await verifyLauncherOwnerApproval(validateLauncherRules([official]));
});
