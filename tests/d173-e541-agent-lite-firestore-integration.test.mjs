import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import vm from "node:vm";

const host=process.env.FIRESTORE_EMULATOR_HOST;
assert.match(host||"",/^(127\.0\.0\.1|localhost):\d+$/,"Local emulator required; production forbidden");
const project="demo-e541-relay";
const root="projects/"+project+"/databases/(default)/documents";
const endpoint="http://"+host+"/v1/"+root;
const require=createRequire(new URL("../service/package.json",import.meta.url));
const ts=require("typescript");
const src=readFileSync(new URL("../service/src/firestore-projection.ts",import.meta.url),"utf8");
const compiled=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const exports={};
const headers={authorization:"Bearer owner","content-type":"application/json"};
const measured={requests:0,read_documents_requested:0,commit_writes_requested:0};
const localFetch=async(url,init)=>{
  const u=new URL(url);
  assert.equal(u.origin,"https://firestore.googleapis.com");
  assert.ok(u.pathname.startsWith("/v1/"+root));
  measured.requests++;
  if(u.pathname.endsWith(":batchGet"))measured.read_documents_requested+=JSON.parse(init.body).documents.length;
  if(u.pathname.endsWith(":commit"))measured.commit_writes_requested+=JSON.parse(init.body).writes.length;
  return fetch("http://"+host+u.pathname+u.search,{...init,headers,redirect:"error"});
};
vm.runInNewContext(compiled,{exports,require:n=>n==="./hr-source"?{getServiceAccountAccessToken:async()=>({accessToken:"owner"})}:{},
  fetch:localFetch,URL,URLSearchParams,Date,Map,crypto:globalThis.crypto,TextEncoder,Uint8Array,console});
const store=exports.agentLiteRelayStore({FIREBASE_PROJECT_ID:project,GOOGLE_RUNTIME_SA_JSON:JSON.stringify({fixture:true})});
const s=stringValue=>({stringValue}),n=x=>({integerValue:String(x)}),b=booleanValue=>({booleanValue});
async function seed(path,fields){
  const r=await fetch(endpoint+"/"+path,{method:"PATCH",headers,body:JSON.stringify({fields})});
  assert.ok(r.ok,await r.text());
}
async function doc(path){
  const r=await fetch(endpoint+"/"+path,{headers});
  if(!r.ok)assert.fail(await r.text());return r.json();
}
const actor=(c)=>({uid:"uid-"+c,userId:"user-"+c,instance:"lite-"+c.repeat(32),employeeCode:c,displayName:"Fixture "+c,role:"ADMIN"});
const claim=a=>({firebase_uid:s(a.uid),agent_admin_user_id:s(a.userId),agent_instance_id:s(a.instance)});
const id=c=>"lite-"+Date.now()+"-"+c.repeat(32);
const generation="f".repeat(32);
async function primary(instance,uid,user,enabled=true,epoch=generation){
  await seed("relay_poc_agent_sessions/"+uid,{firebase_uid:s(uid),agent_admin_user_id:s(user),agent_instance_id:s(instance)});
  await seed("relay_poc_coordination/roles",{generation:s(epoch),primary_agent_instance_id:s(instance)});
  const stamp=Date.now();
  await seed("relay_poc_coordination/lease_"+epoch,{generation:s(epoch),primary_agent_instance_id:s(instance),
    wms_ready:b(true),agent_lite_ready:b(enabled),agent_lite_protocol:n(1),heartbeat_at_ms:n(stamp),agent_lite_ready_at_ms:n(stamp),
    agent_lite_primary_uid:s(uid),agent_lite_primary_user_id:s(user)});
}
test("actual Firestore transaction: concurrent Lite clients, same ID, cross-owner denial, primary replacement and revoked session",async()=>{
  const a=actor("a"),c=actor("c");
  await seed("relay_poc_agent_sessions/"+a.uid,claim(a));
  await seed("relay_poc_agent_sessions/"+c.uid,claim(c));
  await primary("stable-a","stable-uid-a","stable-user-a");
  assert.equal((await store.readiness(a)).ready,true);
  const request=id("b"),other=id("d");
  const results=await Promise.allSettled([store.submit(a,request,"12345"),store.submit(a,request,"12345"),store.submit(c,other,"67890")]);
  for(const result of results) if(result.status==="fulfilled")assert.ok(["PENDING","UNKNOWN"].includes(result.value.status));
  // Real contention may abort a transaction; recovery is exact-ID, not a blind new write.
  for(const [owner,key,suffix] of [[a,request,"12345"],[c,other,"67890"]]){
    let result=await store.result(owner,key);
    if(result.status==="NOT_FOUND")result=await store.submit(owner,key,suffix);
    assert.equal(result.status,"PENDING");
    assert.equal((await store.submit(owner,key,suffix)).status,"PENDING");
    const saved=await doc("relay_poc_jobs/"+key);
    assert.equal(saved.fields.sender_uid.stringValue,owner.uid);
    assert.ok(saved.fields.created_at.timestampValue);
  }
  assert.equal((await store.result(c,request)).status,"NOT_FOUND");
  assert.equal((await store.submit(c,request,"12345")).status,"CONFLICT");
  assert.equal((await store.submit(a,request,"54321")).status,"CONFLICT");
  const nextEpoch="e".repeat(32);
  // A true generation rollover, not merely changing the instance in the same lease.
  await primary("stable-b","stable-uid-b","stable-user-b",false,nextEpoch);
  assert.equal((await store.submit(a,id("e"),"12345")).status,"NOT_READY");
  await primary("stable-b","stable-uid-b","stable-user-b",true,nextEpoch);
  const leasePath="relay_poc_coordination/lease_"+nextEpoch;
  const newLease=await doc(leasePath);
  const oldStamp=Date.now()-60000;
  await seed(leasePath,{...newLease.fields,heartbeat_at_ms:n(oldStamp),agent_lite_ready_at_ms:n(oldStamp)});
  assert.equal((await store.submit(a,id("e"),"12345")).status,"NOT_READY");
  await primary("stable-b","stable-uid-b","stable-user-b",true,nextEpoch);
  await seed("relay_poc_agent_sessions/stable-uid-b",{firebase_uid:s("stable-uid-b"),agent_admin_user_id:s("stable-user-b"),agent_instance_id:s("stable-replaced")});
  assert.equal((await store.submit(a,id("e"),"12345")).status,"NOT_READY");
  await primary("stable-b","stable-uid-b","stable-user-b",true,nextEpoch);
  assert.equal((await store.submit(a,id("e"),"12345")).status,"PENDING");
  // Lite may not recover or overwrite a pre-existing PDA request even by guessing its ID.
  const pda=id("7"),pdaPath="relay_poc_jobs/"+pda;
  await seed(pdaPath,{source:s("ANDROID_CONFIRM_V1"),request_id:s(pda),status:s("PENDING"),suffix:s("12345"),picker_uid:s("fixture-pda")});
  const pdaBefore=await doc(pdaPath);
  assert.equal((await store.result(a,pda)).status,"NOT_FOUND");
  assert.equal((await store.submit(a,pda,"12345")).status,"CONFLICT");
  assert.equal((await doc(pdaPath)).updateTime,pdaBefore.updateTime);
  const path="relay_poc_jobs/"+request;
  const before=await doc(path);
  await seed(path,{...before.fields,status:s("ACK"),lookup_status:s("CONFIRMED"),agent_instance_id:s("stable-b"),agent_login_name:s("Fixture primary"),terminal_at_ms:n(Date.now())});
  assert.equal((await store.result(a,request)).lookup_status,"CONFIRMED");
  await seed("relay_poc_agent_sessions/"+a.uid,claim({...a,instance:"lite-"+"f".repeat(32)}));
  assert.equal((await store.result(a,request)).status,"SESSION_REPLACED");
  assert.equal((await store.submit(a,id("a"),"12345")).status,"SESSION_REPLACED");
});


test("real emulator kick authorization verification and replacement fence",async()=>{
 const a=actor("e");
 await seed("relay_poc_agent_sessions/"+a.uid,claim(a));
 await seed("picker_presence_projection/current",{schema_version:n(4),presence_source:s("ANDROID_SESSION_AUTHORITY"),
  pickers:{arrayValue:{values:[{mapValue:{fields:{user_id:s("picker-k"),firebase_uid:s("uid-picker-k"),session_generation:n(7),status:s("PDA_READY")}}}]}}});
 await seed("picker_notification_targets/picker-k",{user_id:s("picker-k")});
 const before=await doc("relay_poc_agent_sessions/"+a.uid);
 const authorized=await store.authorizeKick(a,"picker-k",7);
 assert.equal(authorized.firebase_uid,"uid-picker-k");assert.ok(authorized.notification_update_time);
 assert.equal((await doc("relay_poc_agent_sessions/"+a.uid)).updateTime,before.updateTime);
 await seed("relay_poc_agent_sessions/"+a.uid,claim({...a,instance:"lite-"+"f".repeat(32)}));
 assert.equal(await store.authorizeKick(a,"picker-k",7),null);
});


test("Lite roster reads real current session claims only; Stable replacement disappears",async()=>{
 const a=actor("9"),now=Date.now();
 const label=exports.liteMachineLabel("Fixture PC","1.0.0");
 assert.equal(label,"[Lite 1.0.0] Fixture PC");
 assert.equal(exports.liteMachineLabel(label,"1.0.1"),"[Lite 1.0.1] Fixture PC");
 await seed("relay_poc_agent_sessions/"+a.uid,{...claim(a),machine:s(label),claimed_at_ms:n(now)});
 const env={FIREBASE_PROJECT_ID:project,GOOGLE_RUNTIME_SA_JSON:JSON.stringify({fixture:true})};
 const first=await exports.readLiteSessionRoster(env);
 const row=first.find(x=>x.instance_id===a.instance);
 assert.equal(row.app_version,"1.0.0");assert.equal(row.machine,"Fixture PC");assert.equal(row.connection_status,"UNKNOWN");
 await seed("relay_poc_agent_sessions/"+a.uid,{...claim(a),agent_instance_id:s("stable-replaced"),machine:s("Fixture PC"),claimed_at_ms:n(now)});
 assert.equal((await exports.readLiteSessionRoster(env)).some(x=>x.instance_id===a.instance),false);
});

 test("measure actual isolated Firestore transport: one roster and one new submit",async()=>{
 const a=actor("8");await seed("relay_poc_agent_sessions/"+a.uid,claim(a));
 await primary("stable-measure","measure-uid","measure-user");
 await seed("picker_presence_projection/current",{schema_version:n(4),presence_source:s("ANDROID_SESSION_AUTHORITY"),pickers:{arrayValue:{values:[]}}});
 await seed("relay_poc_coordination/agent_sync",{schema_version:n(4),calls_json:s("[]"),fleet_json:s("[]")});
 for(const k of Object.keys(measured))measured[k]=0;
 assert.equal((await store.roster(a)).ready,true);
 assert.equal((await store.submit(a,id("8"),"12345")).status,"PENDING");
 assert.equal(measured.read_documents_requested,11);
 assert.equal(measured.commit_writes_requested,1);
 assert.equal(measured.requests,10);
 console.log("E541_EMULATOR_ROSTER_SUBMIT_USAGE "+JSON.stringify(measured)+" (explicit Firestore requests/document operations only; not billable usage, DO or production)");
});

test("E140 Lite lock listing and exact-version reset; revoked session and stale lock denied",async()=>{
  const a=actor("9"),key="9".repeat(32),path="relay_poc_rate_limits/"+key;
  await seed("relay_poc_agent_sessions/"+a.uid,claim(a));
  await seed(path,{picker_user_id:s("fixture-picker"),picker_uid:s("fixture-uid"),locked_until_ms:n(Date.now()+60000),lock_level:n(2),strike_count:n(4),last_request_id:s("fixture-request")});
  const list=await store.lockedPickers(a);assert.equal(list.status,"OK");
  const row=list.rows.find(x=>x.key===key);assert.ok(row);assert.equal(row.picker_uid,undefined);assert.equal(row.last_request_id,undefined);
  await seed(path,{...(await doc(path)).fields,lock_level:n(3)});
  assert.equal((await store.unlockPicker(a,key,row.update_time)).status,"LOCK_CHANGED");
  const current=(await doc(path)).updateTime;
  await seed("relay_poc_agent_sessions/"+a.uid,claim({...a,instance:"lite-"+"8".repeat(32)}));
  assert.equal((await store.unlockPicker(a,key,current)).status,"SESSION_REPLACED");
  assert.equal((await store.lockedPickers(a)).status,"SESSION_REPLACED");
  await seed("relay_poc_agent_sessions/"+a.uid,claim(a));
  assert.equal((await store.unlockPicker(a,key,current)).status,"OK");
  const saved=await doc(path);assert.equal(saved.fields.locked_until_ms.integerValue,"0");
  assert.equal(saved.fields.picker_uid.stringValue,"fixture-uid");
  assert.equal((await store.lockedPickers(a)).rows.some(x=>x.key===key),false);
});
