import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import vm from "node:vm";
const require=createRequire(new URL("../service/package.json",import.meta.url));
const ts=require("typescript");
const source=p=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const root="projects/demo-lite/databases/(default)/documents/";
const name=(collection,id)=>root+collection+"/"+id;
const actor={uid:"lite-uid",userId:"lite-user",instance:"lite-"+"a".repeat(32),employeeCode:"test",displayName:"Test",role:"ADMIN"};
const id=()=> "lite-"+Date.now()+"-"+"b".repeat(32);
const s=stringValue=>({stringValue}),n=x=>({integerValue:String(x)}),b=booleanValue=>({booleanValue});
function harness(){
 const docs=new Map(),writes=[],calls=[];let changed=false,loseResponse=false;
 const set=(path,fields)=>docs.set(path,{name:path,fields,updateTime:new Date().toISOString()});
 const session=name("relay_poc_agent_sessions",actor.uid),primary="stable-primary",uid="stable-uid",generation="f".repeat(32),lease=name("relay_poc_coordination","lease_"+generation);
 const stamp=Date.now();
 set(session,{firebase_uid:s(actor.uid),agent_admin_user_id:s(actor.userId),agent_instance_id:s(actor.instance)});
 set(name("relay_poc_coordination","roles"),{generation:s(generation),primary_agent_instance_id:s(primary)});
 set(name("relay_poc_agent_sessions",uid),{firebase_uid:s(uid),agent_admin_user_id:s("stable-user"),agent_instance_id:s(primary)});
 set(lease,{generation:s(generation),primary_agent_instance_id:s(primary),wms_ready:b(true),agent_lite_ready:b(true),agent_lite_protocol:n(1),heartbeat_at_ms:n(stamp),agent_lite_ready_at_ms:n(stamp),agent_lite_primary_uid:s(uid),agent_lite_primary_user_id:s("stable-user")});
 const http=async(url,init)=>{
   const op=new URL(url).pathname.split(":").at(-1);calls.push(op);
   const body=JSON.parse(init.body);
   if(op==="beginTransaction"){assert.deepEqual(body.options,{readWrite:{}});return Response.json({transaction:"test-transaction"});}
   assert.equal(body.transaction,"test-transaction");
   if(op==="batchGet")return Response.json(body.documents.map(key=>docs.has(key)?{found:docs.get(key)}:{missing:key}));
   if(op==="rollback")return Response.json({});
   assert.equal(op,"commit");writes.push(body.writes);
   if(changed)return new Response(null,{status:409});
   for(const w of body.writes){
     const old=docs.get(w.verify||w.update.name);
     if(w.currentDocument.exists===false?!!old:old?.updateTime!==w.currentDocument.updateTime)return new Response(null,{status:409});
   }
   for(const w of body.writes){
     if(w.verify)continue;
     const old=docs.get(w.update.name);
     if(w.updateTransforms)assert.equal(w.updateTransforms[0].setToServerValue,"REQUEST_TIME");
     set(w.update.name,{...(w.updateMask?old?.fields:{}),...w.update.fields,...(w.updateTransforms?{created_at:{timestampValue:new Date().toISOString()}}:{})});
   }
   if(loseResponse)throw new Error("simulated lost response after durable write");
   return Response.json({writeResults:body.writes.map(()=>({})),commitTime:new Date().toISOString()});
 };
 const compiled=ts.transpileModule(source("service/src/firestore-projection.ts"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const exports={};
 vm.runInNewContext(compiled,{exports,require:n=>n==="./hr-source"?{getServiceAccountAccessToken:async()=>({accessToken:"test"})}:{},fetch:http,URL,URLSearchParams,Date,Map,crypto:globalThis.crypto,TextEncoder,Uint8Array,console});
 return {store:exports.agentLiteRelayStore({FIREBASE_PROJECT_ID:"demo-lite",GOOGLE_RUNTIME_SA_JSON:JSON.stringify({fixture:true})}),docs,writes,calls,session,lease,set,set changed(v){changed=v},set loseResponse(v){loseResponse=v}};
}
test("transaction creates one server-owned job and exact same-ID recovery",async()=>{
 const h=harness(),request=id(),path=name("relay_poc_jobs",request);
 assert.equal((await h.store.readiness(actor)).ready,true);
 assert.equal((await h.store.submit(actor,request,"12345")).status,"PENDING");
 const fields=h.docs.get(path).fields;assert.equal(fields.source.stringValue,"AGENT_LITE_CONFIRM_V1");
 assert.equal(fields.sender_uid.stringValue,actor.uid);assert.equal(fields.sender_agent_instance_id.stringValue,actor.instance);
 assert.equal(fields.picker_uid,undefined);assert.equal(h.writes.length,1);
 assert.equal((await h.store.submit(actor,request,"12345")).status,"PENDING");assert.equal(h.writes.length,1);
 assert.equal((await h.store.submit(actor,request,"12346")).status,"CONFLICT");assert.equal(h.writes.length,1);
 h.set(path,{...fields,status:s("ACK"),lookup_status:s("CONFIRMED"),agent_login_name:s("stable"),agent_instance_id:s("stable-primary"),terminal_at_ms:n(Date.now())});
 const ack=await h.store.result(actor,request);assert.equal(ack.status,"ACK");assert.equal(ack.lookup_status,"CONFIRMED");assert.equal(ack.agent_login_name,"stable");
 h.set(h.session,{firebase_uid:s(actor.uid),agent_admin_user_id:s(actor.userId),agent_instance_id:s("lite-"+"c".repeat(32))});
 assert.equal((await h.store.result(actor,request)).status,"SESSION_REPLACED");
 assert.equal((await h.store.result({...actor,instance:"lite-"+"c".repeat(32)},request)).status,"NOT_FOUND");
});
test("unready/stale PRIMARY, expired ID and transaction contention deny new work",async()=>{
 for(const mutation of ["old","stale","downgraded","wrong-primary","unready","stale-marker-fresh-write","future-marker","fractional-marker"]){
  const h=harness(),lease=h.docs.get(h.lease);
  if(mutation==="old")delete lease.fields.agent_lite_protocol;
  if(mutation==="stale")lease.updateTime=new Date(Date.now()-16000).toISOString();
  if(mutation==="downgraded")lease.fields.heartbeat_at_ms=n(Date.now()+1000);
  if(mutation==="wrong-primary")lease.fields.primary_agent_instance_id=s("different");
  if(mutation==="unready")lease.fields.agent_lite_ready=b(false);
  if(["stale-marker-fresh-write","future-marker","fractional-marker"].includes(mutation)){
    const stamp=mutation==="stale-marker-fresh-write"?Date.now()-60000:mutation==="future-marker"?Date.now()+60000:Date.now()+0.5;
    lease.fields.heartbeat_at_ms=n(stamp);lease.fields.agent_lite_ready_at_ms=n(stamp);
  }
  assert.equal((await h.store.submit(actor,id(),"12345")).status,"NOT_READY",mutation);assert.equal(h.writes.length,0);
 }
 const h=harness();
 assert.equal((await h.store.submit(actor,"lite-"+(Date.now()-180000)+"-"+"b".repeat(32),"12345")).status,"REQUEST_EXPIRED");
 assert.equal(h.writes.length,0);h.changed=true;
 assert.equal((await h.store.submit(actor,id(),"12345")).status,"UNKNOWN");assert.equal(h.writes.length,1);
});
test("lost response after commit recovers exact ID without blind retry",async()=>{
 const h=harness(),request=id();h.loseResponse=true;
 assert.equal((await h.store.submit(actor,request,"12345")).status,"UNKNOWN");assert.equal(h.writes.length,1);
 assert.equal((await h.store.result(actor,request)).status,"PENDING");
 assert.equal((await h.store.submit(actor,request,"12345")).status,"PENDING");assert.equal(h.writes.length,1);
});
test("both C# parsers accept distinct Lite source without PDA presence mutation",()=>{
 const code=source("relay-agent/FirestoreConfirmationTransport.cs");
 assert.equal((code.match(/var isLite = string.Equals\(source, "AGENT_LITE_CONFIRM_V1"/g)||[]).length,2);
 assert.match(code,/if \(!doc.Work.IsAgentLite\).*_pickerActivityHandler/);
 assert.match(code,/if \(!work.IsAgentLite\).*_pickerTerminalActivityHandler/);
 assert.match(source("relay-agent/D160ConfirmPipeline.cs"),/work.RateIdentity/);
 assert.match(source("relay-agent/FirestoreAgentLeaderCoordinator.cs"),/"agent_lite_ready_at_ms", IntField\(heartbeatAtMs\)/);
 assert.match(source("service/src/relay-audit.ts"),/"ANDROID_CONFIRM_V1","AGENT_LITE_CONFIRM_V1"/);
});

test("roster actions bind exact session, target generation, role, idempotent call/chat and owner-only end",async()=>{
 const h=harness();
 h.set(name("picker_presence_projection","current"),{schema_version:n(4),presence_source:s("ANDROID_SESSION_AUTHORITY"),
   pickers:{arrayValue:{values:[{mapValue:{fields:{user_id:s("picker-1"),firebase_uid:s("uid-picker"),session_generation:n(4),status:s("PDA_READY")}}}]}}});
 h.set(name("relay_poc_coordination","agent_sync"),{schema_version:n(4),version:n(1),calls_json:s("[]"),sku_status_json:s("untouched")});
 const aid=x=>"lite-act-"+Date.now()+"-"+x.repeat(32);
 const roster=await h.store.roster(actor),rows=roster.rows;assert.equal(rows.length,1);assert.equal(rows[0].firebase_uid,undefined);
 assert.equal(roster.ready,true);assert.equal(rows[0].row_kind,"PICKER");assert.equal(rows[0].can_manage,true);
 assert.deepEqual(h.calls,["beginTransaction","batchGet","batchGet","batchGet","rollback"]); // one shared session read/transaction
 h.set(name("relay_poc_coordination","agent_sync"),{schema_version:n(4),version:n(1),calls_json:s("[]"),sku_status_json:s("untouched"),
   fleet_json:s(JSON.stringify([{agent_instance_id:"stable-primary",machine:"Fixture PC",version:"195",role:"PRIMARY",heartbeat_at_ms:Date.now()},
   {agent_instance_id:actor.instance,machine:"Lite",version:"1.0.0",role:"PRIMARY"}]))});
 const pickerOnly=await h.store.roster(actor);
 assert.equal(pickerOnly.agent_rows,undefined);assert.equal(pickerOnly.fleet_status,undefined);
 assert.equal(pickerOnly.rows.length,1);assert.equal(pickerOnly.rows[0].row_kind,"PICKER");
 assert.equal(pickerOnly.rows[0].channel,"ANDROID");assert.equal(pickerOnly.rows[0].can_manage,true);
 // Corrupt unrelated fleet metadata cannot break actionable Picker list.
 const syncPath=name("relay_poc_coordination","agent_sync");
 h.set(syncPath,{...h.docs.get(syncPath).fields,fleet_json:s("{invalid")});
 assert.equal((await h.store.roster(actor)).rows.length,1);
 assert.equal((await h.store.contact(actor,"picker-1",3,"call",aid("a"),"","")).status,"TARGET_OR_SESSION_CHANGED");
 assert.equal((await h.store.contact({...actor,role:"PICKER"},"picker-1",4,"call",aid("a"),"","")).status,"INVALID");
 const call=aid("a");
 assert.equal((await h.store.contact(actor,"picker-1",4,"call",call,"","")).status,"OK");
 const active=h.docs.get(name("picker_active_calls","picker-1")).fields;
 assert.equal(active.sender_role.stringValue,"INVENTORY");assert.equal(active.sender_agent_id.stringValue,actor.instance);
 assert.equal((await h.store.contact(actor,"picker-1",4,"call",call,"","")).status,"OK");assert.equal(h.writes.length,1);
 assert.equal((await h.store.contact(actor,"picker-1",4,"call",aid("b"),"","")).status,"CALL_LOCKED");
 assert.equal((await h.store.contact(actor,"picker-1",4,"end",aid("c"),"","call-"+"0".repeat(32))).status,"NOT_CALL_OWNER");
 assert.equal((await h.store.contact(actor,"picker-1",4,"end",aid("d"),"",active.call_id.stringValue)).status,"OK");
 assert.equal(h.docs.get(name("relay_poc_coordination","agent_sync")).fields.sku_status_json.stringValue,"untouched");
 const chat=aid("e");assert.equal((await h.store.contact(actor,"picker-1",4,"chat",chat,"test","")).status,"OK");
 assert.equal((await h.store.contact(actor,"picker-1",4,"chat",chat,"changed","")).status,"CONFLICT");
 assert.equal((await h.store.target(actor,"picker-1",4)).firebase_uid,"uid-picker");
 h.set(name("picker_notification_targets","picker-1"),{user_id:s("picker-1")});
 const authorized=await h.store.authorizeKick(actor,"picker-1",4);
 assert.equal(authorized.firebase_uid,"uid-picker");assert.ok(authorized.notification_update_time);
 assert.equal(h.writes.at(-1)[0].verify,h.session);
 h.changed=true;assert.equal(await h.store.authorizeKick(actor,"picker-1",4),null);h.changed=false;
 h.set(name("picker_session_controls","uid-picker"),{firebase_uid:s("uid-picker"),user_id:s("picker-1"),revoked_generation:n(4)});
 assert.equal(await h.store.target(actor,"picker-1",4),null);
 assert.equal((await h.store.contact(actor,"picker-1",4,"chat",aid("f"),"test","")).status,"TARGET_OR_SESSION_CHANGED");
});
