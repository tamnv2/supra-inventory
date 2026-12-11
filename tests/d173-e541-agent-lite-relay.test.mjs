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
const actor={uid:"lite-uid",userId:"lite-user",instance:"lite-"+"a".repeat(32),employeeCode:"test",displayName:"Test"};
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
   const w=body.writes[0];assert.equal(w.currentDocument.exists,false);assert.equal(w.updateTransforms[0].setToServerValue,"REQUEST_TIME");
   if(changed||docs.has(w.update.name))return new Response(null,{status:409});
   set(w.update.name,{...w.update.fields,created_at:{timestampValue:new Date().toISOString()}});
   if(loseResponse)throw new Error("simulated lost response after durable write");
   return Response.json({writeResults:[{}],commitTime:new Date().toISOString()});
 };
 const compiled=ts.transpileModule(source("service/src/firestore-projection.ts"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const exports={};
 vm.runInNewContext(compiled,{exports,require:n=>n==="./hr-source"?{getServiceAccountAccessToken:async()=>({accessToken:"test"})}:{},fetch:http,URL,URLSearchParams,Date,Map,console});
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
 for(const mutation of ["old","stale","downgraded","wrong-primary","unready"]){
  const h=harness(),lease=h.docs.get(h.lease);
  if(mutation==="old")delete lease.fields.agent_lite_protocol;
  if(mutation==="stale")lease.updateTime=new Date(Date.now()-16000).toISOString();
  if(mutation==="downgraded")lease.fields.heartbeat_at_ms=n(Date.now()+1000);
  if(mutation==="wrong-primary")lease.fields.primary_agent_instance_id=s("different");
  if(mutation==="unready")lease.fields.agent_lite_ready=b(false);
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
