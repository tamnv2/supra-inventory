import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
const require = createRequire(new URL("../service/package.json", import.meta.url));
const ts = require("typescript");
const compile = (s) => vm.runInNewContext(ts.transpile(s, {target: ts.ScriptTarget.ES2022}), {
  URL, Request, Response, response: (body, status=200) => Response.json(body,{status})
});
const core=readFileSync(new URL("../service/src/core.ts",import.meta.url),"utf8");
const start=core.indexOf('    if (request.method === "PUT" && url.pathname === "/auth/revoke-android-session") {');
const end=core.indexOf("    // E185: short-lived server-stored command authority.",start);
assert.ok(start>=0 && end>start);
const Probe=compile("class Probe { constructor(state){this.state=state;} async invoke(request){const url=new URL(request.url);"+core.slice(start,end)+"} }; Probe;");
function fixture(){
 const db=new DatabaseSync(":memory:");
 db.exec(`
 CREATE TABLE users(user_id TEXT PRIMARY KEY,firebase_uid TEXT,android_session_generation INTEGER,android_session_device_id TEXT,android_session_started_at TEXT,role TEXT,base_role TEXT,status TEXT,updated_at TEXT);
 CREATE TABLE fcm_devices(user_id TEXT,platform TEXT,enabled INTEGER,updated_at TEXT);
 CREATE TABLE presence_sessions(connection_id TEXT PRIMARY KEY,user_id TEXT,client_type TEXT);
 CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT,updated_at TEXT,updated_by TEXT);
 INSERT INTO users VALUES ('picker','uid-picker',7,'phone','2026-12-11','PICKER','PICKER','ACTIVE',NULL);
 INSERT INTO users VALUES ('other','uid-other',1,'phone2','2026-12-11','PICKER','PICKER','ACTIVE',NULL);
 INSERT INTO fcm_devices VALUES ('picker','ANDROID',1,NULL),('picker','WEB',1,NULL),('other','ANDROID',1,NULL);
 INSERT INTO presence_sessions VALUES ('old','picker','ANDROID'),('web','picker','WEB'),('other','other','ANDROID');
 `);
 const probe=new Probe({storage:{sql:{exec:(sql,...params)=>{const rows=db.prepare(sql).all(...params);return {toArray:()=>rows};}},transactionSync:fn=>{db.exec("BEGIN");try{const result=fn();db.exec("COMMIT");return result;}catch(e){db.exec("ROLLBACK");throw e;}}}});
 const body={user_id:"picker",firebase_uid:"uid-picker",revoked_generation:7,strict_generation:true,request_id:"req-00001",issued_by_user_id:"agent"};
 const invoke=async(overrides={})=>{const res=await probe.invoke(new Request("https://core.invalid/auth/revoke-android-session",{method:"PUT",body:JSON.stringify({...body,...overrides})}));return {status:res.status,body:await res.json()};};
 const current=()=>db.prepare("SELECT * FROM users WHERE user_id='picker'").get();
 return {db,invoke,current};
}
test("actual Core strict generation rejects stale, future, fractional, overflow and force",async()=>{
 const {db,invoke,current}=fixture();try{
 for(const args of [{revoked_generation:6},{revoked_generation:8},{revoked_generation:7.5},{revoked_generation:Number.MAX_SAFE_INTEGER},{force_current:true},{request_id:""},{firebase_uid:"wrong"}]){
  assert.ok((await invoke(args)).status>=400);assert.equal(current().android_session_generation,7);
 }
 db.exec("UPDATE users SET role='ADMIN' WHERE user_id='picker'");assert.equal((await invoke()).status,409);
 db.exec("UPDATE users SET role='PICKER',android_session_started_at=NULL WHERE user_id='picker'");assert.equal((await invoke()).status,409);
 assert.equal(db.prepare("SELECT count(*) AS n FROM app_config").get().n,0);
 assert.equal(db.prepare("SELECT count(*) AS n FROM presence_sessions").get().n,3);
 }finally{db.close();}
});
test("actual SQLite revocation fences new session; Android-only cleanup, idempotent receipt",async()=>{
 const {db,invoke,current}=fixture();try{
 const result=await invoke();assert.equal(result.status,200);assert.equal(result.body.revoked_generation,8);
 assert.equal(current().android_session_started_at,null);
 assert.deepEqual(db.prepare("SELECT connection_id FROM presence_sessions ORDER BY connection_id").all().map(x=>x.connection_id),["other","web"]);
 assert.equal(db.prepare("SELECT enabled FROM fcm_devices WHERE user_id='picker' AND platform='ANDROID'").get().enabled,0);
 assert.equal(db.prepare("SELECT enabled FROM fcm_devices WHERE user_id='picker' AND platform='WEB'").get().enabled,1);
 assert.equal(db.prepare("SELECT enabled FROM fcm_devices WHERE user_id='other'").get().enabled,1);
 db.exec("UPDATE users SET android_session_generation=9,android_session_started_at='new',android_session_device_id='new' WHERE user_id='picker'; UPDATE fcm_devices SET enabled=1 WHERE user_id='picker' AND platform='ANDROID'; INSERT INTO presence_sessions VALUES ('new','picker','ANDROID');");
 const retry=await invoke();assert.equal(retry.status,200);assert.equal(retry.body.idempotent_replay,true);assert.equal(retry.body.revoked_generation,8);
 assert.equal((await invoke({issued_by_user_id:"agent2"})).status,409);
 assert.equal((await invoke({revoked_generation:9})).status,409);
 assert.equal((await invoke({request_id:"req-00002"})).status,409);
 assert.equal(current().android_session_generation,9);assert.equal(current().android_session_device_id,"new");
 assert.equal(db.prepare("SELECT enabled FROM fcm_devices WHERE user_id='picker' AND platform='ANDROID'").get().enabled,1);
 assert.ok(db.prepare("SELECT * FROM presence_sessions WHERE connection_id='new'").get());
 }finally{db.close();}
});
test("legacy force-current behavior remains unchanged",async()=>{
 const {db,invoke,current}=fixture();try{
 const res=await invoke({strict_generation:false,force_current:true,revoked_generation:6});
 assert.equal(res.status,200);assert.equal(current().android_session_generation,8);
 assert.equal(db.prepare("SELECT count(*) AS n FROM presence_sessions WHERE user_id='picker'").get().n,0);
 }finally{db.close();}
});
test("actual websocket close scopes old Android generation, preserving new Android and Web",async()=>{
 const source=readFileSync(new URL("../service/src/read-model-core.ts",import.meta.url),"utf8");
 const start=source.indexOf("async function closeRealtimeUser("),end=source.indexOf("async function closeRealtimeUsers(",start);
 assert.ok(start>=0&&end>start);const close=compile(source.slice(start,end)+"\ncloseRealtimeUser;");
 const closed=[];const sockets=[["picker","ANDROID",7],["picker","ANDROID",9],["picker","WEB",7],["other","ANDROID",7]].map(([user_id,client_type,session_generation],i)=>({deserializeAttachment:()=>({user_id,client_type,session_generation}),close:()=>closed.push(i)}));
 const res=await close({getWebSockets:()=>sockets},new Request("https://core.invalid",{method:"POST",body:JSON.stringify({user_id:"picker",client_type:"ANDROID",session_generation:7,reason:"session-kicked"})}));
 assert.equal(res.status,200);assert.deepEqual(closed,[0]);assert.equal((await res.json()).closed,1);
});

test("Lite roster invalidation is isolated, data-free and expiry fenced",()=>{
 const src=readFileSync(new URL("../service/src/d173-agent-lite-roster-stream.ts",import.meta.url),"utf8");
 const notify=compile(src.replace(/export /g,"")+"\nnotifyLiteRosterSockets;");
 const now=10000,sent=[],closed=[];
 const socket=(uid,expiry,i)=>({deserializeAttachment:()=>({lite_roster_uid:uid,lite_roster_expires_at_ms:expiry}),send:x=>sent.push([i,JSON.parse(x)]),close:code=>closed.push([i,code])});
 notify({getWebSockets:tag=>{assert.equal(tag,"e541-lite-roster");return [socket("fixture",now+1,1),socket("old",now,2),socket("",now+1,3),{deserializeAttachment:()=>{throw Error("closed")}},socket("other",now+10,4)];}},now);
 assert.deepEqual(sent,[[1,{type:"roster_changed"}],[4,{type:"roster_changed"}]]);
 assert.deepEqual(closed,[[2,4401],[3,4401]]);
});

test("Lite kick durable receipt and exact delivery ack preserve newer session",async()=>{
 const {db,invoke,current}=fixture(),id="lite-"+"a".repeat(32)+"-lite-act-1797040000000-"+"b".repeat(32);
 try{
  const kicked=await invoke({request_id:id});assert.equal(kicked.status,200);
  const key="d173_e541_kick_signal:"+id,read=()=>db.prepare("SELECT value_json FROM app_config WHERE key=?").get(key);
  assert.equal(JSON.parse(read().value_json).revoked_generation,8);
  db.exec("UPDATE users SET android_session_generation=9,android_session_started_at='new',android_session_device_id='new' WHERE user_id='picker'");
  const state={storage:{sql:{exec:(sql,...params)=>{const rows=db.prepare(sql).all(...params);return {toArray:()=>rows};}}}};
  const ack=g=>new Probe(state).invoke(new Request("https://core.invalid/internal/e541/kick-signal-ack",{method:"PUT",body:JSON.stringify({request_id:id,revoked_generation:g})}));
  assert.equal((await ack(9)).status,409);assert.ok(read());
  assert.equal((await ack(8)).status,200);assert.equal(read(),undefined);
  assert.equal((await ack(8)).status,200);assert.equal(current().android_session_generation,9);
 }finally{db.close();}
});

test("kick delivery retries only committed signal, not revoke, and preserves receipt on failure",async()=>{
 const source=readFileSync(new URL("../service/src/index.ts",import.meta.url),"utf8");
 const start=source.indexOf("async function deliverLiteKickSignal("),end=source.indexOf("async function activateInteractiveSession(",start);
 assert.ok(start>=0&&end>start);
 let failSignal=true,failProjection=false,calls=[];
 const deliver=vm.runInNewContext(ts.transpile(source.slice(start,end)+"\ndeliverLiteKickSignal;",{target:ts.ScriptTarget.ES2022}),{
  publishPickerShiftCutoffRevocation:async(_env,p)=>{calls.push(["signal",p.revoked_generation]);if(failSignal)throw Error("provider offline");},
  syncPickerPresenceProjection:async(_env,_reason,rows)=>{calls.push(["projection",rows[0].session_generation]);if(failProjection)throw Error("projection offline");},
  coreStub:()=>({fetch:async(url,init)=>{calls.push([new URL(url).pathname,JSON.parse(init.body).revoked_generation]);return Response.json({status:"acked"});}})
 });
 const row={status:"android_session_revoked",request_id:"lite-"+"a".repeat(32)+"-lite-act-1797040000000-"+"b".repeat(32),user_id:"picker",firebase_uid:"uid-picker",previous_generation:7,revoked_generation:8,applied_at:"2026-12-12T09:00:00Z"};
 assert.equal(await deliver({}, {...row,revoked_generation:9}),false);assert.deepEqual(calls,[]);
 assert.equal(await deliver({},row),false);assert.deepEqual(calls,[["signal",8]]);
 failSignal=false;failProjection=true;calls=[];
 assert.equal(await deliver({},row),true);assert.deepEqual(calls,[["signal",8],["projection",8]]);
 failProjection=false;calls=[];
 assert.equal(await deliver({},row),true);assert.deepEqual(calls,[["signal",8],["projection",8],["/internal/e541/kick-signal-ack",8]]);
});
