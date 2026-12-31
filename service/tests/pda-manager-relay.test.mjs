import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, createHmac } from "node:crypto";
import { handlePdaManagerRelay,handlePdaManagerSocketClose,handlePdaManagerSocketMessage,pdaManagerRoleAllowed,resolveManagerLogin } from "../src/pda-manager-relay.ts";
import { validateLauncherRules, verifyLauncherOwnerApproval, resolveLauncherManifest } from "../src/launcher-update-policy.ts";
import { handlePrivilegedAuthCoreRequest } from "../src/privileged-auth-core.ts";
import { handleLauncherPasswordCoreRequest } from "../src/launcher-password-core.ts";

function fixture(){
  const db=new DatabaseSync(":memory:");
  const q={exec(sql,...args){
    const stmt=db.prepare(sql);
    if(/^\s*(SELECT|PRAGMA)\b/i.test(sql))return {toArray:()=>stmt.all(...args)};
    stmt.run(...args);return {toArray:()=>[]};
  }};
  const sockets=[];
  const state={storage:{sql:q,transactionSync(fn){
    db.exec("BEGIN IMMEDIATE");
    try{const out=fn();db.exec("COMMIT");return out;}catch(e){db.exec("ROLLBACK");throw e;}
  }},__sockets:sockets,
    getWebSockets(tag){return tag?sockets.filter(ws=>Array.isArray(ws.__tags)&&ws.__tags.includes(tag)):[...sockets];},
    acceptWebSocket(ws,tags=[]){ws.__tags=[...tags];sockets.push(ws);},
    setWebSocketAutoResponse(pair){state.autoResponse=pair;},
    getWebSocketAutoResponseTimestamp(ws){return ws.__autoResponseTimestamp||null;},
  };
  db.exec("CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT); CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT);");
  db.exec("INSERT INTO users(employee_code,display_name,contractor_name,status,role) VALUES('NV001','Synthetic A','Test','ACTIVE','PICKER'),('NV002','Synthetic B','Test','DISABLED','PICKER');");
  const key="a".repeat(64),other="b".repeat(64), token="c".repeat(64),hash=createHash("sha256").update(token).digest("hex");
  for(const k of [key,other]) db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:"+k,JSON.stringify({serial_normalized:"SYNTHETIC-"+k[0],model:"TEST"}));
  const admin1="11111111-1111-4111-8111-111111111111",admin2="22222222-2222-4222-8222-222222222222";
  async function call(kind,operation,body,headers){
    const r=await handlePdaManagerRelay(state,new Request("https://inventory-core.internal/pda-manager/v1/"+kind+"/"+operation,{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(body)}));
    return {status:r.status,body:await r.json()};
  }
  const a=(operation,body={},client=admin1,actor="operator-a")=>call("admin",operation,{client_id:client,...(operation==="register"?{history_cursor:0}:{}),...body},{"x-pdam-actor":actor});
  const d=(operation,body={},k=key,t=token)=>call("device",operation,body,{"x-pdam-device":k,"x-pdam-token":t});
  async function businessProof(actor="owner-test"){
    const base=await call("auth","create",{},{"x-pdam-actor":actor});
    await call("admin","register",{client_id:admin1,history_cursor:0},{"x-pdam-actor":actor});
    const fk=await call("admin","fleet-key",{client_id:admin1},{"x-pdam-actor":actor});
    const seed=createHmac("sha256",Buffer.from(fk.body.secret,"hex")).update("SUPRA-PDA-AUTHENTICATOR-FLEET-V1").digest();
    const buf=Buffer.alloc(8);buf.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
    const mac=createHmac("sha1",seed).update(buf).digest();
    const o=mac[mac.length-1]&15;
    const code=String((((mac[o]&127)<<24)|((mac[o+1]&255)<<16)|((mac[o+2]&255)<<8)|(mac[o+3]&255))%1000000).padStart(6,"0");
    return call("auth","business-proof",{token:base.body.token,code},{"x-pdam-actor":actor});
  }
  return {db,a,d,key,other,hash,admin1,admin2,call,state,businessProof};
}
function fakeSocket(attachment={pdam:true,expires:Date.now()+600000},tags=[],autoResponseTimestamp=null){
  let current=attachment;const sent=[],closed=[];
  return {__tags:[...tags],__autoResponseTimestamp:autoResponseTimestamp,sent,closed,
    deserializeAttachment:()=>current,
    serializeAttachment:next=>{current=next;},
    send:message=>{sent.push(message);},
    close:(code,reason)=>{closed.push({code,reason});},
    get attachment(){return current;}};
}
let workerModulePromise;
async function loadWorkerModule(){
  if(!workerModulePromise){
    workerModulePromise=(async()=>{
      const {registerHooks,stripTypeScriptTypes}=await import("node:module");
      const {existsSync,readFileSync}=await import("node:fs");
      const {fileURLToPath}=await import("node:url");
      registerHooks({
        resolve(specifier,context,nextResolve){
          if(specifier.startsWith(".")&&!/\.[a-z0-9]+$/i.test(specifier)){
            for(const candidate of [specifier+".ts",specifier+"/index.ts"]){
              try{
                const url=new URL(candidate,context.parentURL);
                if(existsSync(fileURLToPath(url)))return {url:url.href,shortCircuit:true};
              }catch{}
            }
          }
          return nextResolve(specifier,context);
        },
        load(url,context,nextLoad){
          if(url.startsWith("file:")&&url.endsWith(".ts")){
            const source=readFileSync(fileURLToPath(url),"utf8");
            return {format:"module",source:stripTypeScriptTypes(source,{mode:"transform"}),shortCircuit:true};
          }
          return nextLoad(url,context);
        },
      });
      return (await import("../src/index.ts")).default;
    })();
  }
  return workerModulePromise;
}

function workerJson(payload,status=200){
  return new Response(JSON.stringify(payload),{status,headers:{"content-type":"application/json"}});
}

async function workerFixture(){
  const worker=await loadWorkerModule();
  const db=new DatabaseSync(":memory:");
  const q={exec(sql,...args){
    const stmt=db.prepare(sql);
    if(/^\s*SELECT/i.test(sql))return {toArray:()=>stmt.all(...args)};
    stmt.run(...args);return {toArray:()=>[]};
  }};
  const state={storage:{sql:q,transactionSync(fn){
    db.exec("BEGIN IMMEDIATE");
    try{const out=fn();db.exec("COMMIT");return out;}catch(error){db.exec("ROLLBACK");throw error;}
  }}};
  db.exec("CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT,updated_at TEXT,updated_by TEXT)");
  const emails=[],managers=new Map(),firebaseUsers=new Map();
  let policies={revision:2,rules:[]},lastPolicyWrite=null;
  const coreFetch=async(input,init={})=>{
    const raw=typeof input==="string"?input:input.url;
    const url=new URL(raw);
    const method=String(init.method||(typeof input==="object"&&input.method)||"GET").toUpperCase();
    if(url.pathname==="/auth/user-by-manager-login")return workerJson({user:managers.get(url.searchParams.get("username")||"")||null});
    if(url.pathname==="/auth/user-by-firebase-uid")return workerJson({user:firebaseUsers.get(url.searchParams.get("uid")||"")||null});
    if(url.pathname==="/pda-registry/status"){
      const deviceKey=String(url.searchParams.get("device_key")||"");
      return workerJson({registered:Boolean(db.prepare("SELECT 1 AS ok FROM app_config WHERE key=?").get("pda_registry:"+deviceKey))});
    }
    if(url.pathname.startsWith("/launcher-password/")){
      const response=await handleLauncherPasswordCoreRequest(state,new Request("https://inventory-core.internal"+url.pathname,{method,headers:{"content-type":"application/json"},...(method==="GET"?{}:{body:String(init.body||"{}")})}));
      return response||workerJson({error:"not_found"},404);
    }
    if(url.pathname==="/privileged-auth/issue"||url.pathname==="/privileged-auth/cancel"){
      const response=await handlePrivilegedAuthCoreRequest(state,new Request("https://inventory-core.internal"+url.pathname,{method:"POST",headers:{"content-type":"application/json"},body:String(init.body||"{}")}));
      return response||workerJson({error:"not_found"},404);
    }
    if(url.pathname==="/launcher-update/policies"){
      if(method==="GET")return workerJson(policies);
      if(method==="PUT"){
        const body=JSON.parse(String(init.body||"{}"));
        lastPolicyWrite=body;
        policies={revision:Number(body.expected_revision||0)+1,rules:body.rules};
        return workerJson({...policies,updated_by:body.updated_by,emergency_downgrade:body.emergency_downgrade===true});
      }
    }
    return workerJson({error:"not_found"},404);
  };
  const env={
    APP_ENV:"beta",FIREBASE_PROJECT_ID:"test-project",
    PROJECT_MAIL_SENDER:"no-reply@supra.cc.cd",
    EMAIL:{send:async message=>{emails.push(message);return {messageId:"test"};}},
    INVENTORY_CORE:{idFromName:name=>name,get:()=>({fetch:coreFetch})},
  };
  async function call(path,{method="POST",body,headers={}}={}){
    const response=await worker.fetch(new Request("https://inventory.supra.cc.cd"+path,{
      method,headers:{...(body!==undefined?{"content-type":"application/json"}:{}),...headers},
      ...(body!==undefined?{body:JSON.stringify(body)}:{}),
    }),env,{waitUntil(){},passThroughOnException(){}});
    const text=await response.text();
    let parsed=null;try{parsed=text?JSON.parse(text):null;}catch{parsed=text;}
    return {status:response.status,body:parsed};
  }
  return {db,state,emails,managers,firebaseUsers,env,call,
    get policies(){return policies;},set policies(value){policies=value;},
    get lastPolicyWrite(){return lastPolicyWrite;},close(){db.close();}};
}

let firebaseTestKey;
async function getFirebaseTestKey(){
  firebaseTestKey??=await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},true,["sign","verify"]);
  return firebaseTestKey;
}
async function firebaseTestToken(uid,channel="WEB",generation=1){
  const key=await getFirebaseTestKey();
  const now=Math.floor(Date.now()/1000);
  const encode=value=>Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned=encode({alg:"RS256",kid:"test-kid",typ:"JWT"})+"."+encode({sub:uid,aud:"test-project",iss:"https://securetoken.google.com/test-project",iat:now,exp:now+3600,app_session_channel:channel,app_session_generation:generation});
  const signature=await crypto.subtle.sign({name:"RSASSA-PKCS1-v1_5"},key.privateKey,new TextEncoder().encode(unsigned));
  return unsigned+"."+Buffer.from(signature).toString("base64url");
}
async function withFirebaseJwks(run){
  const key=await getFirebaseTestKey();
  const jwk=await crypto.subtle.exportKey("jwk",key.publicKey);
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async input=>{
    const url=typeof input==="string"?input:input.url;
    if(url==="https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"){
      return new Response(JSON.stringify({keys:[{...jwk,kid:"test-kid",alg:"RS256",use:"sig"}]}),{status:200,headers:{"content-type":"application/json"}});
    }
    throw new Error("UNEXPECTED_FETCH:"+url);
  };
  try{return await run();}finally{globalThis.fetch=oldFetch;}
}

test("PDA Manager pre-login code request works for Launcher v1.0.14 without leaking accounts or OTP",async()=>{
  const f=await workerFixture();
  try{
    f.managers.set("tamnv2",{user_id:"root:tamnv2",employee_code:"tamnv2",role:"ROOT",base_role:"ROOT",status:"ACTIVE"});
    f.managers.set("mgr01",{user_id:"admin:mgr01",employee_code:"mgr01",role:"ADMIN",base_role:"ADMIN",status:"ACTIVE"});
    f.managers.set("root",{user_id:"root:disabled",employee_code:"root",role:"ROOT",base_role:"ROOT",status:"DISABLED"});
    f.managers.set("vps",{user_id:"admin:vps",employee_code:"vps",role:"ADMIN",base_role:"ADMIN",status:"ACTIVE"});
    const codePath="/api/pda-manager/auth/code";
    const unknown=await f.call(codePath,{body:{username:"__synthetic_probe__"}});
    assert.equal(unknown.status,401);assert.equal(unknown.body.error,"INVALID_CREDENTIALS");
    const nonpriv=await f.call(codePath,{body:{username:"mgr01"}});
    assert.equal(nonpriv.status,409);assert.equal(nonpriv.body.error,"PDA_MANAGER_PASSWORD_REQUIRED");
    const disabled=await f.call(codePath,{body:{username:"root"}});
    assert.equal(disabled.status,401);assert.equal(disabled.body.error,"INVALID_CREDENTIALS");
    assert.equal(f.emails.length,0);
    const sent=await f.call(codePath,{body:{username:"tamnv2"}});
    assert.equal(sent.status,202);assert.equal(sent.body.status,"code_sent");assert.equal(typeof sent.body.expires_at,"string");
    assert.equal(typeof sent.body.correlation_id,"string");assert.ok(sent.body.correlation_id.length>8);
    assert.equal(sent.body.delivery_status,"sent");assert.equal(sent.body.delivery.channel,"cloudflare_email");assert.equal(sent.body.cooldown_seconds,60);
    assert.equal(f.emails.length,1);assert.equal(f.emails[0].to,"tam95.supra@gmail.com");
    const code=f.emails[0].text.match(/Mật khẩu một lần: ([0-9]{4})/);
    assert.ok(code);assert.equal(JSON.stringify(sent.body).includes(code[1]),false);
    const pending=await f.call(codePath,{body:{username:"tamnv2"}});
    assert.equal(pending.status,429);assert.equal(pending.body.error,"ISSUE_COOLDOWN");
    assert.equal(pending.body.cooldown_seconds,60);assert.equal(pending.body.correlation_id,sent.body.correlation_id);
    assert.equal(f.emails.length,1);
    // After the 60s cooldown a resend replaces the old code instead of throwing
    // a 409 pending-until-consumed error, and the old code is invalidated.
    const stored=JSON.parse(f.db.prepare("SELECT value_json FROM app_config WHERE key=?").get("privileged_auth:otp:root:tamnv2").value_json);
    stored.issued_at=new Date(Date.now()-61_000).toISOString();
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify(stored),"privileged_auth:otp:root:tamnv2");
    const resent=await f.call("/api/pda-manager/auth/resend",{body:{username:"tamnv2"}});
    assert.equal(resent.status,202);assert.equal(resent.body.resend,true);assert.equal(resent.body.delivery_status,"sent");
    assert.notEqual(resent.body.correlation_id,sent.body.correlation_id);
    assert.equal(f.emails.length,2);
    const fresh=f.emails[1].text.match(/Mật khẩu một lần: ([0-9]{4})/);
    assert.ok(fresh);assert.equal(JSON.stringify(resent.body).includes(fresh[1]),false);
    const oldHash=createHash("sha256").update("root:tamnv2:"+code[1]).digest("hex");
    const freshHash=createHash("sha256").update("root:tamnv2:"+fresh[1]).digest("hex");
    const oldVerify=await handlePrivilegedAuthCoreRequest(f.state,new Request("https://inventory-core.internal/privileged-auth/verify",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({user_id:"root:tamnv2",code_hash:oldHash})}));
    assert.equal(oldVerify.status,401);assert.equal((await oldVerify.json()).error,"code_invalid");
    const newVerify=await handlePrivilegedAuthCoreRequest(f.state,new Request("https://inventory-core.internal/privileged-auth/verify",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({user_id:"root:tamnv2",code_hash:freshHash})}));
    assert.equal(newVerify.status,200);assert.equal((await newVerify.json()).valid,true);
    f.db.prepare("INSERT INTO app_config(key,value_json,updated_at,updated_by) VALUES(?,?,?,?)").run("privileged_auth:otp:admin:vps",JSON.stringify({revision:1,code_hash:"a".repeat(64),issued_at:new Date().toISOString(),expires_at:new Date(Date.now()+60000).toISOString(),failures:0,blocked_until:""}),new Date().toISOString(),"test");
    const cooldown=await f.call(codePath,{body:{username:"vps"}});
    assert.equal(cooldown.status,429);assert.equal(cooldown.body.error,"ISSUE_COOLDOWN");
    assert.ok(Number(cooldown.body.retry_after_seconds)>0);
    assert.equal(f.emails.length,2);
  }finally{f.close();}
});

test("launcher emergency downgrade requires ADMIN or ROOT and honors revision and disable_all",async()=>{
  const f=await workerFixture();
  try{
    f.policies={revision:2,rules:[
      {id:"owner-v0-4-11-all",scope:"ALL",targets:[],version:"0.4.11",version_code:411,sha256:"a".repeat(64),required:true,enabled:true},
      {id:"owner-v0-4-10-model",scope:"MODEL",targets:["MODEL-A"],version:"0.4.10",version_code:410,sha256:"b".repeat(64),required:true,enabled:true},
    ]};
    f.firebaseUsers.set("uid-root",{user_id:"root:owner",employee_code:"tamnv2",role:"ROOT",base_role:"ROOT",status:"ACTIVE",web_session_generation:1});
    f.firebaseUsers.set("uid-admin",{user_id:"admin:manager",employee_code:"mgr01",role:"ADMIN",base_role:"ADMIN",status:"ACTIVE",web_session_generation:1});
    f.firebaseUsers.set("uid-picker",{user_id:"picker:one",employee_code:"NV001",role:"PICKER",base_role:"PICKER",status:"ACTIVE",web_session_generation:1});
    await withFirebaseJwks(async()=>{
      const root=await firebaseTestToken("uid-root");
      const admin=await firebaseTestToken("uid-admin");
      const picker=await firebaseTestToken("uid-picker");
      const path="/api/admin/launcher/update-policies/emergency-downgrade";
      const missing=await f.call(path,{body:{expected_revision:2}});
      assert.equal(missing.status,401);assert.equal(missing.body.error,"AUTH_REQUIRED");
      const denied=await f.call(path,{body:{expected_revision:2},headers:{authorization:"Bearer "+picker}});
      assert.equal(denied.status,403);assert.equal(denied.body.error,"FORBIDDEN");
      const adminUpdate=await f.call(path,{body:{expected_revision:2},headers:{authorization:"Bearer "+admin}});
      assert.equal(adminUpdate.status,200);
      assert.equal(f.policies.rules.length,2);
      assert.equal(f.policies.rules.every(rule=>rule.required===false&&rule.enabled===true),true);
      assert.equal(f.lastPolicyWrite.emergency_downgrade,true);
      assert.equal(f.lastPolicyWrite.updated_by,"admin:manager");
      const rootUpdate=await f.call(path,{body:{expected_revision:3,disable_all:true},headers:{authorization:"Bearer "+root}});
      assert.equal(rootUpdate.status,200);
      assert.equal(f.policies.rules.every(rule=>rule.required===false&&rule.enabled===false),true);
      assert.equal(f.lastPolicyWrite.updated_by,"root:owner");
      const conflict=await f.call(path,{body:{expected_revision:2},headers:{authorization:"Bearer "+admin}});
      assert.equal(conflict.status,409);assert.equal(conflict.body.error,"UPDATE_REVISION_CONFLICT");
      assert.equal(f.policies.revision,4);
    });
  }finally{f.close();}
});

test("PDA Manager manager and device routes keep separate credential boundaries",async()=>{
  const f=await workerFixture();
  try{
    const device=await f.call("/api/pda/manager/v1/employee-preview",{body:{}});
    assert.equal(device.status,401);assert.equal(device.body.error,"DEVICE_CREDENTIAL_REQUIRED");
    const malformed=await f.call("/api/pda/manager/v1/employee-preview",{body:{},headers:{"x-pda-device-key":"a".repeat(63),"x-pda-device-token":"b".repeat(64)}});
    assert.equal(malformed.status,401);assert.equal(malformed.body.error,"DEVICE_CREDENTIAL_REQUIRED");
    const manager=await f.call("/api/agent/pda-manager/v1/sync",{body:{}});
    assert.equal(manager.status,401);assert.equal(manager.body.error,"PDA_MANAGER_AUTH_REQUIRED");
  }finally{f.close();}
});

test("exact employee, role boundary and credential",async()=>{
  const f=fixture();
  assert.equal((await f.call("admin","employee",{employee_code:"NV001"},{})).status,401);
  assert.equal((await f.a("employee",{employee_code:"nv001"})).body.employee.employee_code,"NV001");
  assert.equal((await f.a("employee",{employee_code:"NV002"})).status,404);
  assert.equal((await f.a("enroll",{device_key:f.key,credential_hash:f.hash})).status,403);
  assert.equal((await f.a("register")).status,200);
  assert.equal((await f.a("enroll",{device_key:f.key,credential_hash:f.hash})).status,200);
  assert.equal((await f.d("sync",{},f.key,"d".repeat(64))).status,401);
  assert.equal((await f.d("sync",{policy_rev:0})).status,200);
  f.db.close();
});
test("two managers, lending limits, return acknowledgment and queue retention",async()=>{
  const f=fixture();
  await f.a("register");await f.a("register",{},f.admin2,"operator-b");
  assert.equal((await f.a("sync",{state_cursor:0},f.admin2,"operator-a")).status,403);
  for(const k of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:k,credential_hash:f.hash})).status,200);
  const l=await f.d("borrow",{employee_code:"NV001",expected_revision:0});assert.equal(l.status,200);
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:0},f.other)).body.error,"EMPLOYEE_LIMIT_REACHED");
  assert.equal((await f.a("limit",{employee_code:"NV001",max_devices:2})).status,200);
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:0},f.other)).status,200);
  const m=await f.a("sync",{state_cursor:0});
  assert.equal(m.body.events.length,2);assert.equal(m.body.devices.length,2);
  assert.ok(!JSON.stringify(m.body).includes(f.hash));
  assert.equal((await f.a("ack",{seq:999})).status,409);
  assert.equal((await f.a("ack",{seq:2})).status,200);
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,2);
  await f.a("sync",{state_cursor:0},f.admin2,"operator-b");
  await f.a("ack",{seq:2},f.admin2,"operator-b");
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,0);
  assert.equal((await f.a("return",{device_key:f.key,session:l.body.session,expected_revision:1})).status,200);
  assert.equal((await f.d("sync",{policy_rev:0})).body.return_pending,true);
  assert.equal((await f.d("return-ack",{session:"wrong",expected_revision:1})).status,409);
  assert.equal((await f.d("return-ack",{session:l.body.session,expected_revision:1})).status,200);
  const n=await f.a("sync",{state_cursor:0});
  assert.equal(n.body.events[0].event.revision,2);assert.equal(n.body.events[0].event.returned,true);
  f.db.close();
});
test("policy revision and no unchanged app snapshot write",async()=>{
  const f=fixture();await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  const cert="e".repeat(64),snapshot={app_hash:"f".repeat(64),apps:[{package_name:"test.app",cert_hash:cert,label:"Test",version_code:1}]};
  assert.equal((await f.d("apps",snapshot)).status,200);
  const rev=f.db.prepare("SELECT state_rev FROM pdam_meta").get().state_rev;
  await f.d("apps",snapshot);assert.equal(f.db.prepare("SELECT state_rev FROM pdam_meta").get().state_rev,rev);
  assert.equal((await f.a("policy",{package_name:"test.app",cert_hash:cert,allowed:true,expected_revision:0})).status,200);
  assert.equal((await f.a("policy",{device_key:f.key,package_name:"test.app",cert_hash:cert,allowed:false,expected_revision:0})).status,409);
  assert.equal((await f.a("policy",{device_key:f.key,package_name:"test.app",cert_hash:cert,allowed:false,expected_revision:1})).status,200);
  const sync=await f.d("sync",{policy_rev:0});assert.equal(sync.body.policy.length,2);
  assert.equal((await f.d("sync",{policy_rev:2})).body.policy,undefined);
  f.db.close();
});

test("retry enrollment and return after a lost response; new Manager can bootstrap without history",async()=>{
  const f=fixture();await f.a("register");
  const initial=await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  assert.equal(initial.status,200);
  assert.deepEqual((await f.a("enroll",{device_key:f.key,credential_hash:f.hash})).body,initial.body);
  assert.equal((await f.a("enroll",{device_key:f.key,credential_hash:"e".repeat(64)})).status,409);
  const session="offline:0123456789012345";
  const body={employee_code:"NV001",expected_revision:0,session};
  assert.equal((await f.d("offline-borrow",body)).status,200);
  await f.a("return",{device_key:f.key,session,expected_revision:1});
  assert.equal((await f.d("offline-borrow",body)).status,200);
  const ret={session,expected_revision:1};
  assert.equal((await f.d("return-ack",ret)).status,200);
  assert.deepEqual((await f.d("return-ack",ret)).body,{loan_rev:2,returned:true});
  assert.equal((await f.d("offline-borrow",{...body,expected_revision:2})).body.error,"OFFLINE_SESSION_REPLAY");
  await f.a("sync",{state_cursor:0});await f.a("ack",{seq:2});
  const newManager=await f.a("register",{},f.admin2,"operator-b");
  assert.equal(newManager.status,200);assert.equal(newManager.body.ack_seq,2);
  assert.equal(newManager.body.history_gap,true);
  assert.equal((await f.a("register",{history_cursor:2},f.admin2,"operator-b")).status,200);
  f.db.close();
});

test("offline limit conflict remains locked until manager resolves exact session",async()=>{
  const f=fixture();await f.a("register");
  for(const k of [f.key,f.other])await f.a("enroll",{device_key:k,credential_hash:f.hash});
  await f.d("borrow",{employee_code:"NV001",expected_revision:0});
  const session="offline:1111222233334444";
  const body={employee_code:"NV001",expected_revision:0,session};
  assert.equal((await f.d("offline-borrow",body,f.other)).body.error,"EMPLOYEE_LIMIT_REACHED");
  const m=await f.a("sync",{state_cursor:0});
  const d=m.body.devices.find(x=>x.device_key===f.other);
  assert.equal(d.conflict_session,session);
  assert.equal((await f.a("resolve-conflict",{device_key:f.other,session,expected_revision:d.state_rev-1})).status,409);
  assert.equal((await f.d("conflict-ack",{session},f.other)).status,409);
  assert.equal((await f.a("resolve-conflict",{device_key:f.other,session,expected_revision:d.state_rev})).status,200);
  assert.equal((await f.d("sync",{policy_rev:0},f.other)).body.conflict_discard,true);
  assert.equal((await f.d("offline-borrow",body,f.other)).status,409);
  assert.equal((await f.d("conflict-ack",{session},f.other)).status,200);
  assert.equal((await f.d("conflict-ack",{session},f.other)).status,200);
  await f.a("limit",{employee_code:"NV001",max_devices:2});
  assert.equal((await f.d("offline-borrow",body,f.other)).body.error,"OFFLINE_SESSION_REPLAY");
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,1);
  f.db.close();
});

test("bounded history never prevents new sessions or returns; reports gaps",async()=>{
  const f=fixture();
  await f.a("register");
  for(const k of [f.key,f.other])await f.a("enroll",{device_key:k,credential_hash:f.hash});
  await f.a("limit",{employee_code:"NV001",max_devices:2});
  // Populate a synthetic backlog directly; no production data and no network.
  f.db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<9998) INSERT INTO pdam_events(seq,event_id,device_key,loan_rev,payload) SELECT i,'synthetic-'||i,'test-device',i,'{}' FROM n; UPDATE pdam_meta SET event_seq=9998 WHERE id=1;");
  const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
  assert.equal(loan.status,200);
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:0},f.other)).status,200);
  assert.equal((await f.a("return",{device_key:f.key,session:loan.body.session,expected_revision:1})).status,200);
  assert.equal((await f.d("return-ack",{session:loan.body.session,expected_revision:1})).status,200);
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,10000);
  const m=await f.a("sync",{state_cursor:0});
  assert.equal(m.body.history_gap,true);assert.equal(m.body.history_floor,1);
  assert.equal(m.body.events[0].seq,2);
  assert.equal(m.body.devices.find(x=>x.device_key===f.key).session,"");
  assert.equal(m.body.devices.find(x=>x.device_key===f.other).employee,"NV001");
  assert.equal((await f.a("ack",{seq:m.body.events.at(-1).seq})).status,200);
  assert.equal((await f.a("sync",{state_cursor:m.body.state_cursor})).body.history_gap,false);
  f.db.close();
});
test("unchanged policy does not increment revision or write another policy change",async()=>{
  const f=fixture();await f.a("register");
  const p={package_name:"test.app",cert_hash:"e".repeat(64),allowed:true,expected_revision:0};
  assert.equal((await f.a("policy",p)).body.policy_rev,1);
  const before=f.db.prepare("SELECT state_rev FROM pdam_meta").get().state_rev;
  assert.equal((await f.a("policy",{...p,expected_revision:1})).body.policy_rev,1);
  assert.equal(f.db.prepare("SELECT state_rev FROM pdam_meta").get().state_rev,before);
  f.db.close();
});


test("authenticated opt-in offline employee directory excludes disabled and ambiguous codes",async()=>{
  const f=fixture();
  f.db.exec("INSERT INTO users(employee_code,display_name,contractor_name,status,role) VALUES('NV003','A','Test','ACTIVE','PICKER'),('nv003','B','Test','ACTIVE','PICKER'),('NV004','Root','Test','ACTIVE','ROOT')");
  assert.equal((await f.d("sync",{employee_directory:true})).status,401);
  await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  assert.equal((await f.d("sync",{})).body.employee_codes,undefined);
  const dir=await f.d("sync",{employee_directory:true});assert.equal(dir.status,200);
  assert.deepEqual(dir.body.employee_codes,["NV001","NV004"]);
  assert.equal((await f.d("sync",{employee_directory:true},f.key,"d".repeat(64))).status,401);
  f.db.close();
});


test("PDA Manager independent opaque sessions and fleet key visibility",async()=>{
  const f=fixture();
  const unauthorized=await f.call("auth","create",{},{});assert.equal(unauthorized.status,401);
  const session=await f.call("auth","create",{},{"x-pdam-actor":"operator-a"});
  assert.equal(session.status,200);const token=session.body.token;
  assert.match(token,/^[0-9a-f]{64}$/);
  const stored=f.db.prepare("SELECT token_hash FROM pdam_auth_session").get().token_hash;
  assert.equal(stored,createHash("sha256").update(token).digest("hex"));
  assert.equal((await f.call("auth","check",{token},{})).body.actor,"operator-a");
  assert.equal((await f.call("auth","check",{token:"f".repeat(64)},{})).status,401);
  assert.equal((await f.call("auth","revoke",{token},{})).status,200);
  assert.equal((await f.call("auth","check",{token},{})).status,401);
  await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  const k=await f.a("fleet-key");assert.equal(k.status,200);assert.match(k.body.secret,/^[a-f0-9]{64}$/);
  const p=await f.d("sync",{fleet_version:0});assert.equal(p.body.fleet_secret,k.body.secret);
  assert.equal((await f.d("sync",{fleet_version:k.body.key_version})).body.fleet_secret,undefined);
  const rotated=await f.a("rotate-fleet-key");assert.equal(rotated.body.key_version,k.body.key_version+1);
  assert.notEqual(rotated.body.secret,k.body.secret);
  f.db.close();
});


test("ADB ticket serial binding, replay and local device policy scope",async()=>{
  const f=fixture();const ticket="9".repeat(64),hash=createHash("sha256").update(ticket).digest("hex");
  assert.equal((await f.call("admin","setup-ticket",{serial:"SYNTHETIC-A",ticket_hash:hash},{})).status,401);
  assert.equal((await f.call("admin","setup-ticket",{serial:"SYNTHETIC-A",ticket_hash:hash},{"x-pdam-actor":"operator-a"})).status,200);
  // Test fixture registry uses a dash; normalize its stored value as production does.
  f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify({serial_normalized:"SYNTHETICA",model:"TEST"}),"pda_registry:"+f.key);
  const redeem={ticket,device_key:f.key,credential_hash:f.hash};
  assert.equal((await f.call("setup","redeem",{...redeem,device_key:f.other},{})).status,403);
  assert.equal((await f.call("setup","redeem",redeem,{})).status,200);
  assert.equal((await f.call("setup","redeem",redeem,{})).status,200);
  assert.equal((await f.call("setup","redeem",{...redeem,credential_hash:"e".repeat(64)},{})).status,409);
  const p={package_name:"test.app",cert_hash:"e".repeat(64),allowed:true,expected:-1};
  assert.equal((await f.d("local-policy",p)).status,200);
  assert.equal((await f.d("local-policy",p)).status,200);
  assert.equal((await f.d("local-policy",{...p,allowed:false})).status,409);
  assert.equal((await f.d("local-policy",{...p,allowed:false,expected:1})).status,200);
  assert.equal(f.db.prepare("SELECT device_key FROM pdam_policy").get().device_key,f.key);
  f.db.close();
});

test("Manager independently receives changed global and per-device rules without resending device rows",async()=>{
  const f=fixture();await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  const cert="e".repeat(64);
  const first=await f.a("sync",{state_cursor:0,policy_rev:-1});
  assert.deepEqual(first.body.policy,[]);
  const cursor=first.body.state_cursor;
  await f.a("policy",{package_name:"test.app",cert_hash:cert,allowed:true,expected_revision:0});
  await f.a("policy",{device_key:f.key,package_name:"test.app",cert_hash:cert,allowed:false,expected_revision:1});
  const changed=await f.a("sync",{state_cursor:cursor,policy_rev:0});
  assert.equal(changed.body.devices.length,0);
  assert.equal(changed.body.policy_rev,2);
  assert.equal(changed.body.policy.length,2);
  assert.equal(changed.body.policy.find(x=>x.device_key===f.key).allowed,0);
  const unchanged=await f.a("sync",{state_cursor:changed.body.state_cursor,policy_rev:2});
  assert.equal(unchanged.body.policy,undefined);
  const time=await f.a("fleet-key");assert.ok(Math.abs(time.body.server_now_ms-Date.now())<5000);
  f.db.close();
});

test("policy transmission, receipt and actual application are separate monotonic reports",async()=>{
  const f=fixture();await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  const cert="e".repeat(64);
  await f.a("policy",{package_name:"test.app",cert_hash:cert,allowed:true,expected_revision:0});
  assert.equal((await f.d("sync",{policy_rev:1,applied_policy_rev:1})).body.error,"POLICY_APPLY_NOT_RECEIVED");
  const delivered=await f.d("sync",{policy_rev:0});
  assert.equal(delivered.body.policy_sent_rev,1);assert.equal(delivered.body.policy_received_rev,-1);assert.equal(delivered.body.policy_applied_rev,-1);
  assert.equal((await f.d("sync",{policy_rev:1,received_policy_rev:2})).body.error,"POLICY_RECEIPT_NOT_DELIVERED");
  const received=await f.d("sync",{policy_rev:1,received_policy_rev:1});
  assert.equal(received.body.policy,undefined);assert.equal(received.body.policy_received_rev,1);assert.equal(received.body.policy_applied_rev,-1);
  assert.equal((await f.d("sync",{policy_rev:1,applied_policy_rev:2})).body.error,"POLICY_APPLY_NOT_RECEIVED");
  const applied=await f.d("sync",{policy_rev:1,applied_policy_rev:1});
  assert.equal(applied.body.policy_applied_rev,1);
  const m=await f.a("sync",{state_cursor:0});assert.equal(m.body.devices[0].policy_applied_rev,1);
  const before=f.db.prepare("SELECT state_rev FROM pdam_meta").get().state_rev;
  await f.d("sync",{policy_rev:1,received_policy_rev:1,applied_policy_rev:1});
  assert.equal(f.db.prepare("SELECT state_rev FROM pdam_meta").get().state_rev,before);
  f.db.close();
});

test("first-launch discovery requires exact authenticated manager approval, never leaks the OTP secret",async()=>{
  const f=fixture(), token="c".repeat(64), wrong="d".repeat(64);
  const request=(t)=>f.call("setup","request",{device_key:f.key,device_token:t},{});
  assert.deepEqual((await request(token)).body,{approved:false});
  assert.deepEqual((await request(wrong)).body,{approved:false});
  assert.equal((await f.d("sync")).status,401);
  assert.equal((await f.call("admin","pending-devices",{},{})).status,401);
  assert.equal((await f.a("pending-devices")).status,403);
  await f.a("register");
  const pending=(await f.a("pending-devices")).body.pending;
  assert.equal(pending.length,2);assert.ok(!JSON.stringify(pending).includes(token));
  assert.equal((await f.a("approve-device",{device_key:f.key,credential_hash:"e".repeat(64)})).status,409);
  assert.equal((await f.a("approve-device",{device_key:f.key,credential_hash:f.hash})).status,200);
  assert.deepEqual((await request(token)).body,{approved:true});
  assert.deepEqual((await request(wrong)).body,{approved:false});
  const recovery=(await f.a("pending-devices")).body.pending;
  assert.equal(recovery.length,1);assert.equal(recovery[0].recovery,1);
  assert.equal((await f.a("approve-device",{device_key:f.key,credential_hash:recovery[0].credential_hash})).status,409);
  assert.equal((await f.d("sync")).status,200);
  assert.equal((await f.d("sync",{fleet_version:0})).body.fleet_secret.length,64);
  f.db.close();
});

test("discovery preserves Android ID fallback visibly without inventing a hardware serial",async()=>{
  const f=fixture(),token="c".repeat(64);
  f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify({serial_normalized:"",identifier_source:"ANDROID_ID",primary_identifier:"1234567890abcdef",model:"TEST PHONE"}),"pda_registry:"+f.key);
  assert.equal((await f.call("setup","request",{device_key:f.key,device_token:token},{})).status,200);
  await f.a("register");
  const p=(await f.a("pending-devices")).body.pending[0];
  assert.equal(p.serial,"ID:1234567890ABCDEF");
  assert.equal((await f.a("approve-device",{device_key:f.key,credential_hash:f.hash})).status,200);
  assert.equal((await f.a("sync",{state_cursor:0})).body.devices[0].serial,p.serial);
  f.db.close();
});

test("owner maintenance requires fresh owner, physical identity and idle loan; claim and result are bound",async()=>{
  const f=fixture();
  f.db.exec("INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id) VALUES('tamnv2','Synthetic Owner','','ACTIVE','ROOT','owner-test')");
  f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify({serial_normalized:"SYNTHETIC-a",model:"NLS-MT90",build_fingerprint:"newland/mt90/mt90:11/release"}),"pda_registry:"+f.key);
  const auth=await f.businessProof("owner-test");
  const hash=createHash("sha256").update(auth.body.token).digest("hex");
  const a=(op,body={},h=hash)=>f.call("admin",op,{client_id:f.admin1,...body},{"x-pdam-actor":"owner-test","x-pdam-maintenance-auth":h});
  await a("register");
  await a("enroll",{device_key:f.key,credential_hash:f.hash});
  const b={device_key:f.key,serial:"SYNTHETIC-a",model:"NLS-MT90"};
  assert.equal((await a("maintenance-request",b,"")).body.error,"AUTH_DENIED");
  assert.equal((await a("maintenance-request",b)).body.error,"UNSUPPORTED");
  await f.d("sync",{maintenance_v1:true,owner_present:true,policy_rev:0});
  assert.equal((await a("maintenance-request",{...b,serial:"wrong"})).body.error,"DEVICE_MISMATCH");
  const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
  assert.equal((await a("maintenance-request",b)).body.error,"ACTIVE_LOAN");
  await a("return",{device_key:f.key,session:loan.body.session,expected_revision:1});
  await f.d("return-ack",{session:loan.body.session,expected_revision:1});
  const req=await a("maintenance-request",b);assert.equal(req.status,200);
  const id=req.body.requestId;
  assert.equal((await a("maintenance-request",b)).body.error,"MAINTENANCE_ALREADY_PENDING");
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:2})).body.error,"MAINTENANCE_IN_PROGRESS");
  assert.equal((await f.d("maintenance-claim",{request_id:id,local_idle:false,owner_present:true})).status,409);
  assert.equal((await f.d("maintenance-claim",{request_id:id,local_idle:true,owner_present:true},f.other)).status,401);
  assert.equal((await f.d("sync",{maintenance_v1:true,owner_present:true})).body.owner_maintenance.requestId,id);
  const claim=await f.d("maintenance-claim",{request_id:id,local_idle:true,owner_present:true});
  assert.equal(claim.status,200);assert.equal(claim.body.device_key,f.key);
  assert.equal((await f.d("maintenance-claim",{request_id:id,local_idle:true,owner_present:true})).status,409);
  assert.equal((await f.d("maintenance-result",{request_id:id,status:"REVOKE_PASS",owner_present:true,admin_present:false,policy_released:true,guard_released:true})).status,409);
  const partial={request_id:id,status:"REVOKE_PARTIAL",owner_present:false,admin_present:true,policy_released:true,guard_released:false};
  assert.equal((await f.d("maintenance-result",partial)).status,200);
  assert.equal((await a("maintenance-status",{device_key:f.key,request_id:id})).body.status,"REVOKE_PARTIAL");
  const result={request_id:id,status:"REVOKE_PASS",owner_present:false,admin_present:false,policy_released:true,guard_released:true};
  assert.equal((await f.d("maintenance-result",result)).status,200);
  assert.equal((await f.d("maintenance-result",result)).status,200);
  assert.equal((await a("maintenance-status",{device_key:f.key,request_id:id})).body.status,"REVOKE_PASS");
  f.db.close();
});

test("maintenance claim refuses revoked or stale authorization, and old-device sync remains unchanged",async()=>{
  const f=fixture();
  f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Synthetic Owner','ACTIVE','ROOT','owner-test')");
  f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify({serial_normalized:"SYNTHETIC-a",model:"NLS-MT90",build_fingerprint:"newland/mt90/mt90:11/release"}),"pda_registry:"+f.key);
  const auth=await f.businessProof("owner-test");
  const hash=createHash("sha256").update(auth.body.token).digest("hex");
  const a=(op,body={})=>f.call("admin",op,{client_id:f.admin1,...body},{"x-pdam-actor":"owner-test","x-pdam-maintenance-auth":hash});
  await a("register");await a("enroll",{device_key:f.key,credential_hash:f.hash});
  assert.equal((await f.d("sync",{})).body.owner_maintenance,undefined);
  await f.d("sync",{maintenance_v1:true,owner_present:true});
  const b={device_key:f.key,serial:"SYNTHETIC-a",model:"NLS-MT90"};
  f.db.prepare("UPDATE pdam_auth_session SET expires_at=?").run(Date.now()+3600000);
  assert.equal((await a("maintenance-request",b)).body.error,"AUTH_REQUIRED");
  f.db.prepare("UPDATE pdam_auth_session SET expires_at=?").run(Date.now()+12*3600000);
  const req=await a("maintenance-request",b);assert.equal(req.status,200);
  await f.call("auth","revoke",{token:auth.body.token},{});
  assert.equal((await f.d("maintenance-claim",{request_id:req.body.requestId,local_idle:true,owner_present:true})).body.error,"AUTH_DENIED");
  f.db.prepare("UPDATE pdam_owner_maintenance SET expires_at=?").run(Date.now()-1);
  assert.equal((await f.d("maintenance-device-status",{request_id:req.body.requestId})).body.status,"EXPIRED");
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:0})).status,200);
  f.db.close();
});


test("timed lock validates whole selection, preserves loan and acknowledges exact revision",async()=>{
  const f=fixture();await f.a("register");
  for(const k of [f.key,f.other])await f.a("enroll",{device_key:k,credential_hash:f.hash});
  const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
  assert.equal(loan.body.full_name,"Synthetic A");assert.equal(loan.body.contractor,"Test");
  await f.d("sync",{timed_lock_v1:true});
  assert.equal((await f.a("timed-lock",{device_keys:[f.key,f.other],minutes:5})).status,409);
  assert.equal((await f.d("sync",{timed_lock_v1:true})).body.timed_lock.revision,0);
  assert.equal((await f.a("timed-lock",{device_keys:[f.key],minutes:61})).status,400);
  const locked=await f.a("timed-lock",{device_keys:[f.key],minutes:5});assert.equal(locked.status,200);
  const remote=await f.d("sync",{timed_lock_v1:true});assert.equal(remote.body.session,loan.body.session);
  assert.equal(remote.body.full_name,"Synthetic A");assert.equal(remote.body.timed_lock.revision,1);
  assert.ok(remote.body.timed_lock.remaining_ms>0&&remote.body.timed_lock.remaining_ms<=300000);
  assert.equal((await f.d("sync",{timed_lock_v1:true,lock_received_revision:2})).status,409);
  assert.equal((await f.d("sync",{timed_lock_v1:true,lock_applied_revision:1})).status,409);
  assert.equal((await f.d("sync",{timed_lock_v1:true,lock_received_revision:1})).status,200);
  assert.equal((await f.a("sync",{state_cursor:0})).body.devices.find(x=>x.device_key===f.key).lock_received_revision,1);
  assert.equal((await f.d("sync",{timed_lock_v1:true,lock_received_revision:1,lock_applied_revision:1})).status,200);
  assert.equal((await f.a("sync",{state_cursor:0})).body.devices.find(x=>x.device_key===f.key).lock_applied_revision,1);
  assert.equal((await f.a("timed-lock",{device_keys:[f.key],minutes:0})).status,200);
  const unlocked=await f.d("sync",{timed_lock_v1:true});assert.equal(unlocked.body.timed_lock.revision,2);assert.equal(unlocked.body.timed_lock.remaining_ms,0);assert.equal(unlocked.body.session,loan.body.session);
  f.db.close();
});

 test("event endpoint denies non-upgrade and wrong credentials",async()=>{
 const f=fixture();
 assert.equal((await f.call("device","events",{},{})).status,426);
 const bad=await handlePdaManagerRelay({storage:{sql:{exec(){throw Error("must not use SQL on bad upgrade")}}}},new Request("https://inventory-core.internal/pda-manager/v1/device/events"));
 assert.equal(bad.status,426);f.db.close();
});


test("notification hints target only affected devices and skip unchanged revisions",async()=>{
 const f=fixture(),sent=[];
 const socket=(tag)=>({deserializeAttachment:()=>({pdam:true,expires:Date.now()+60000}),send:frame=>sent.push([tag,JSON.parse(frame).type]),close(){}});
 f.state.getWebSockets=tag=>[socket(tag)];
 await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
 await f.d("sync",{timed_lock_v1:true});sent.length=0;
 await f.a("timed-lock",{device_keys:[f.key],minutes:1});
 assert.deepEqual(sent,[["pdam:manager","changed"],["pdam:device:"+f.key,"changed"]]);
 sent.length=0;await f.d("sync",{timed_lock_v1:true,lock_received_revision:1});assert.deepEqual(sent,[["pdam:manager","changed"]]);
 sent.length=0;await f.d("sync",{timed_lock_v1:true,lock_received_revision:1});assert.equal(sent.length,0);
 await f.a("policy",{package_name:"test.app",cert_hash:"e".repeat(64),allowed:true,expected_revision:0});
 assert.deepEqual(sent,[["pdam:manager","changed"],["pdam:device","changed"]]);f.db.close();
});

 test("reinstall with lost key requires explicit recovery; old key revoked, same loan and policy retained",async()=>{
 const f=fixture();await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
 const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
 const token="e".repeat(64),digest=createHash("sha256").update(token).digest("hex");
 const req=await f.call("setup","request",{device_key:f.key,device_token:token},{});
 assert.equal(req.status,200);assert.equal(req.body.approved,false);
 assert.equal((await f.a("approve-device",{device_key:f.key,credential_hash:digest})).status,409);
 assert.equal((await f.a("approve-device",{device_key:f.key,credential_hash:digest,recover:true})).status,200);
 assert.equal((await f.d("sync",{})).status,401);
 const restored=await f.call("device","sync",{},{"x-pdam-device":f.key,"x-pdam-token":token});
 assert.equal(restored.status,200);assert.equal(restored.body.session,loan.body.session);assert.equal(restored.body.loan_rev,loan.body.loan_rev);
 f.db.close();
});

 test("remembered session is revocable, actor bound, separate from fresh authentication",async()=>{
 const f=fixture(),a=await f.call("auth","create",{remember:true},{"x-pdam-actor":"operator-a"});
 assert.equal(a.status,200);assert.equal(a.body.remember_token.length,64);
 const token=a.body.remember_token;
 assert.equal((await f.call("auth","restore-check",{token},{})).body.actor,"operator-a");
 assert.equal((await f.call("auth","restore",{token},{"x-pdam-actor":"operator-b"})).status,403);
 const restored=await f.call("auth","restore",{token},{"x-pdam-actor":"operator-a"});assert.equal(restored.status,200);
 assert.notEqual(restored.body.token,a.body.token);assert.equal((await f.call("auth","check",{token:a.body.token},{})).status,401);
 assert.equal((await f.call("auth","check",{token:restored.body.token},{})).status,200);
 assert.equal(f.db.prepare("SELECT restored FROM pdam_remember_access").get().restored,1);
 assert.equal((await f.call("auth","forget",{token},{})).status,200);
 assert.equal((await f.call("auth","restore-check",{token},{})).status,401);
 assert.equal((await f.call("auth","check",{token:restored.body.token},{})).status,401);f.db.close();
});

test("local OTP release is idempotent and cannot cancel a newer timed lock",async()=>{
  const f=fixture();await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  await f.d("sync",{timed_lock_v1:true});
  const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
  await f.a("timed-lock",{device_keys:[f.key],minutes:5});
  assert.equal((await f.d("sync",{timed_lock_v1:true,lock_local_unlock_revision:1})).status,409);
  const release=await f.d("sync",{timed_lock_v1:true,lock_received_revision:1,lock_local_unlock_revision:1});
  assert.equal(release.status,200);assert.equal(release.body.timed_lock.remaining_ms,0);
  assert.equal(release.body.session,loan.body.session);
  assert.equal((await f.a("sync",{state_cursor:0})).body.devices.find(x=>x.device_key===f.key).lock_until_ms,0);
  assert.equal((await f.d("sync",{timed_lock_v1:true,lock_received_revision:1,lock_local_unlock_revision:1})).body.timed_lock.remaining_ms,0);
  await f.a("timed-lock",{device_keys:[f.key],minutes:5});
  const stale=await f.d("sync",{timed_lock_v1:true,lock_received_revision:1,lock_local_unlock_revision:1});
  assert.equal(stale.body.timed_lock.revision,2);assert.ok(stale.body.timed_lock.remaining_ms>0);
  assert.equal((await f.d("sync",{timed_lock_v1:true,lock_received_revision:2,lock_local_unlock_revision:3})).status,409);
  f.db.close();
});


test("same operator on two PCs: independent auth, remembered grants and compare-and-set policy",async()=>{
  const f=fixture(),actor="operator-a";
  try{
    const login=()=>f.call("auth","create",{remember:true},{"x-pdam-actor":actor});
    const [a,b]=await Promise.all([login(),login()]);
    assert.equal(a.status,200);assert.equal(b.status,200);
    assert.notEqual(a.body.token,b.body.token);
    assert.notEqual(a.body.remember_token,b.body.remember_token);
    const check=token=>f.call("auth","check",{token},{});
    assert.equal((await check(a.body.token)).status,200);
    assert.equal((await check(b.body.token)).status,200);
    assert.equal((await f.a("register",{},f.admin1,actor)).status,200);
    assert.equal((await f.a("register",{},f.admin2,actor)).status,200);
    const policy={package_name:"test.app",cert_hash:"e".repeat(64),expected_revision:0};
    const edits=await Promise.all([
      f.a("policy",{...policy,allowed:true},f.admin1,actor),
      f.a("policy",{...policy,allowed:false},f.admin2,actor)
    ]);
    assert.deepEqual(edits.map(x=>x.status).sort((x,y)=>x-y),[200,409]);
    assert.equal((await f.a("sync",{state_cursor:0},f.admin1,actor)).status,200);
    assert.equal((await f.a("sync",{state_cursor:0},f.admin2,actor)).status,200);
    const restore=await f.call("auth","restore",{token:a.body.remember_token},{"x-pdam-actor":actor});
    assert.equal(restore.status,200);
    assert.equal((await check(a.body.token)).status,401);
    assert.equal((await check(b.body.token)).status,200);
    assert.equal((await check(restore.body.token)).status,200);
    assert.equal((await f.call("auth","revoke",{token:restore.body.token},{})).status,200);
    assert.equal((await check(restore.body.token)).status,401);
    assert.equal((await check(b.body.token)).status,200);
    assert.equal((await f.call("auth","restore-check",{token:b.body.remember_token},{})).status,200);
  }finally{f.db.close();}
});

test("notices are target-bound, offline queued, deduplicated and acknowledged monotonically",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])await f.a("enroll",{device_key:key,credential_hash:f.hash});
    const notice={message_id:"11111111-aaaa-4bbb-8ccc-222222222222",text:"PDA về khu tập kết",ttl_minutes:15,device_keys:[f.key]};
    assert.equal((await f.call("admin","notice-send",notice,{})).status,401);
    assert.equal((await f.a("notice-send",{...notice,device_keys:[f.key,"d".repeat(64)]})).status,409);
    assert.equal((await f.a("notice-send",notice)).body.duplicate,false);
    assert.equal((await f.a("notice-send",notice)).body.duplicate,true);
    assert.equal((await f.a("notice-send",{...notice,text:"different"})).status,409);
    assert.equal((await f.a("notice-status",{message_id:notice.message_id})).body.targets[0].status,"pending");
    assert.equal((await f.d("sync",{})).body.notices,undefined);
    assert.equal((await f.d("sync",{notice_v1:true},f.other)).body.notices.length,0);
    assert.equal((await f.d("notice-ack",{message_id:notice.message_id,stage:"displayed"},f.other)).status,409);
    assert.equal((await f.d("notice-ack",{message_id:notice.message_id,stage:"displayed"})).status,409);
    const remote=await f.d("sync",{notice_v1:true});
    assert.equal(remote.body.notices[0].message_id,notice.message_id);
    assert.equal(remote.body.notices[0].text,notice.text);
    assert.equal((await f.a("notice-status",{message_id:notice.message_id})).body.targets[0].status,"sent");
    assert.equal((await f.d("notice-ack",{message_id:notice.message_id,stage:"dismissed"})).status,409);
    const ack=stage=>f.d("notice-ack",{message_id:notice.message_id,stage});
    assert.equal((await ack("displayed")).status,200);
    assert.equal((await ack("displayed")).status,200);
    assert.equal((await f.d("sync",{notice_v1:true})).body.notices[0].displayed,true);
    assert.equal((await ack("dismissed")).status,200);
    assert.equal((await ack("displayed")).body.status,"dismissed");
    assert.equal((await f.d("sync",{notice_v1:true})).body.notices.length,0);
    assert.equal((await f.a("notice-status",{message_id:notice.message_id})).body.targets[0].status,"dismissed");
    await f.a("register",{},f.admin2,"operator-b");
    assert.equal((await f.a("notice-status",{message_id:notice.message_id},f.admin2,"operator-b")).status,404);
    const expired={...notice,message_id:"33333333-aaaa-4bbb-8ccc-444444444444"};
    assert.equal((await f.a("notice-send",expired)).status,200);
    f.db.prepare("UPDATE pdam_notice SET expires_at=? WHERE message_id=?").run(Date.now()-1,expired.message_id);
    assert.equal((await f.d("sync",{notice_v1:true})).body.notices.length,0);
    assert.equal((await f.a("notice-status",{message_id:expired.message_id})).body.targets[0].status,"expired");
  }finally{f.db.close();}
});

test("remote APK distribution is owner-authorized, immutable, target-scoped and receipt-verified",async()=>{
  const f=fixture();
  try{
    f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Synthetic Owner','ACTIVE','ROOT','owner-test')");
    const auth=await f.businessProof("owner-test");
    const hash=createHash("sha256").update(auth.body.token).digest("hex");
    const a=(op,body={},h=hash)=>f.call("admin",op,{client_id:f.admin1,...body},{"x-pdam-actor":"owner-test","x-pdam-maintenance-auth":h});
    await a("register");
    for(const key of [f.key,f.other])await a("enroll",{device_key:key,credential_hash:f.hash});
    const data=Buffer.from("synthetic apk"),id="12345678-1234-4321-abcd-123456789012",cert="e".repeat(64),job={job_id:id,package_name:"test.business",version_code:2,byte_size:data.length,sha256:createHash("sha256").update(data).digest("hex"),cert_hash:cert,ttl_minutes:10,device_keys:[f.key]};
    assert.equal((await a("apk-create",job,"")).status,403);
    assert.equal((await a("apk-create",job)).status,200);
    assert.equal((await a("apk-create",{...job,version_code:3})).status,409);
    assert.equal((await a("apk-dispatch",{job_id:id})).body.error,"APK_UPLOAD_INCOMPLETE");
    const chunk={job_id:id,chunk_index:0,data:data.toString("base64")};
    assert.equal((await a("apk-upload",{...chunk,chunk_index:1})).status,400);
    assert.equal((await a("apk-upload",chunk)).status,200);
    assert.equal((await a("apk-upload",chunk)).body.duplicate,true);
    assert.equal((await a("apk-upload",{...chunk,data:Buffer.alloc(data.length,1).toString("base64")})).status,409);
    assert.equal((await a("apk-dispatch",{job_id:id})).status,200);
    assert.equal((await f.d("sync",{})).body.apk_jobs,undefined);
    assert.deepEqual((await f.d("sync",{apk_v1:true},f.other)).body.apk_jobs,[]);
    assert.equal((await f.d("apk-chunk",{job_id:id,chunk_index:0},f.other)).status,404);
    assert.equal((await f.d("sync",{apk_v1:true})).body.apk_jobs[0].sha256,job.sha256);
    assert.equal((await f.d("apk-chunk",{job_id:id,chunk_index:0})).body.data,chunk.data);
    const result=(status,more={})=>f.d("apk-result",{job_id:id,status,...more});
    assert.equal((await result("installed")).status,409);
    assert.equal((await result("downloading")).status,200);
    assert.equal((await result("awaiting_confirmation")).status,409);
    await f.d("sync",{timed_lock_v1:true});
    assert.equal((await a("timed-lock",{device_keys:[f.key],minutes:5})).status,200);
    assert.equal((await f.d("apk-chunk",{job_id:id,chunk_index:0})).status,409);
    assert.equal((await result("installing")).body.error,"APK_DEVICE_UNAVAILABLE");
    assert.deepEqual((await f.d("sync",{apk_v1:true})).body.apk_jobs,[]);
    f.db.prepare("UPDATE pdam_timed_lock SET until_ms=0 WHERE device_key=?").run(f.key);
    assert.equal((await result("installing")).status,200);
    assert.equal((await a("apk-cancel",{job_id:id})).body.error,"APK_INSTALL_IN_PROGRESS");
    assert.equal((await result("installed",{installed_version:2,installed_cert:"f".repeat(64)})).status,409);
    assert.equal((await result("awaiting_confirmation")).status,200);
    f.db.prepare("UPDATE pdam_apk SET expires_at=? WHERE job_id=?").run(Date.now()-1,id);
    assert.equal((await result("installing")).status,409);
    assert.equal((await result("installed",{installed_version:2,installed_cert:cert})).status,200);
    assert.equal((await result("installed",{installed_version:2,installed_cert:cert})).status,200);
    assert.equal((await result("failed")).status,409);
    assert.deepEqual((await f.d("sync",{apk_v1:true})).body.apk_jobs,[]);
    assert.equal((await a("apk-status",{job_id:id})).body.targets[0].status,"installed");
  }finally{f.db.close();}
});

test("serial recovery rejects duplicate key, changed model and preserves existing lock/policy/loan",async()=>{
  const f=fixture();
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    await f.d("sync",{timed_lock_v1:true});
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    await f.a("timed-lock",{device_keys:[f.key],minutes:5});
    await f.a("policy",{device_key:f.key,package_name:"test.app",cert_hash:"d".repeat(64),allowed:true,expected_revision:0});
    const token="e".repeat(64),digest=createHash("sha256").update(token).digest("hex");
    const record={serial_normalized:"SYNTHETIC-a",model:"TEST"};
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify(record),"pda_registry:"+f.other);
    assert.equal((await f.call("setup","request",{device_key:f.other,device_token:token},{})).body.error,"PDA_SERIAL_CONFLICT");
    assert.equal((await f.call("setup","request",{device_key:f.key,device_token:token},{})).body.approved,false);
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify({...record,model:"OTHER"}),"pda_registry:"+f.key);
    assert.equal((await f.a("approve-device",{device_key:f.key,credential_hash:digest,recover:true})).body.error,"PDA_IDENTITY_CHANGED");
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify(record),"pda_registry:"+f.key);
    assert.equal((await f.a("approve-device",{device_key:f.key,credential_hash:digest,recover:true})).status,200);
    assert.equal((await f.d("sync",{})).status,401);
    const restored=await f.d("sync",{policy_rev:-1,timed_lock_v1:true},f.key,token);
    assert.equal(restored.status,200);assert.equal(restored.body.session,loan.body.session);
    assert.equal(restored.body.timed_lock.revision,1);assert.equal(restored.body.policy[0].package_name,"test.app");
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_device").get().n,1);
  }finally{f.db.close();}
});

test("PDA reset waits for authenticated local acknowledgement and exact revision; preserves history",async()=>{
  const f=fixture();
  await f.a("register");await f.a("register",{},f.admin2,"operator-b");
  await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  const rev=()=>f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev;
  const reset=()=>f.a("reset-device-approval",{device_key:f.key,expected_revision:rev()});
  assert.equal((await reset()).body.error,"PDA_REAPPROVAL_UNSUPPORTED");
  await f.d("sync",{policy_rev:0,reapproval_v1:true,reapproval_local_idle:true});
  const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
  assert.equal((await reset()).body.error,"PDA_NOT_IDLE");
  await f.a("return",{device_key:f.key,session:loan.body.session,expected_revision:1});
  await f.d("return-ack",{session:loan.body.session,expected_revision:1});
  const r=await reset();assert.equal(r.status,200);
  const pending=(await f.a("pending-devices",{},f.admin2,"operator-b")).body.pending;
  assert.equal(pending.length,1);assert.equal(pending[0].reapproval,1);assert.equal(pending[0].reapproval_ack,0);
  const approve=(revision)=>f.a("approve-device",{device_key:f.key,credential_hash:f.hash,reapproval_revision:revision});
  assert.equal((await approve(r.body.revision)).status,409);
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:2})).status,409);
  assert.equal((await f.d("sync",{policy_rev:0})).status,409);
  assert.equal((await f.d("sync",{reapproval_v1:true,reapproval_local_idle:true})).body.reapproval_pending,true);
  await f.d("sync",{reapproval_v1:true,reapproval_local_idle:true,reapproval_ack:r.body.revision});
  assert.equal((await approve(r.body.revision-1)).status,409);
  assert.equal((await approve(r.body.revision)).status,200);
  assert.equal((await f.a("pending-devices")).body.pending.length,0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device").get().n,1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,2);
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:2})).status,200);
  f.db.close();
});
test("unacknowledged reset yields to pending local loan",async()=>{
  const f=fixture();await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  await f.d("sync",{policy_rev:0,reapproval_v1:true,reapproval_local_idle:true});
  const rev=f.db.prepare("SELECT state_rev FROM pdam_device").get().state_rev;
  assert.equal((await f.a("reset-device-approval",{device_key:f.key,expected_revision:rev})).status,200);
  const r=await f.d("sync",{policy_rev:0,reapproval_v1:true,reapproval_local_idle:false});
  assert.equal(r.status,200);assert.equal(r.body.reapproval_pending,undefined);
  assert.equal((await f.a("pending-devices")).body.pending.length,0);
  assert.equal((await f.d("offline-borrow",{employee_code:"NV001",expected_revision:0,session:"offline:0123456789012345"})).status,200);
  f.db.close();
});

test("restored Manager database behind its acknowledged cursor may sync current PDA state",async()=>{
  const f=fixture();
  await f.a("register");await f.a("register",{},f.admin2,"operator-b");
  await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  await f.d("borrow",{employee_code:"NV001",expected_revision:0});
  await f.a("sync",{state_cursor:0});
  await f.a("ack",{seq:1});
  const restored=await f.a("register",{history_cursor:0});
  assert.equal(restored.status,200);
  assert.equal(restored.body.ack_seq,1);
  assert.equal(restored.body.history_floor,1);
  assert.equal(restored.body.history_gap,true);
  const state=await f.a("sync",{state_cursor:0});
  assert.equal(state.status,200);
  assert.equal(state.body.history_floor,1);
  assert.equal(state.body.devices.length,1);
  assert.equal(state.body.devices[0].employee,"NV001");
  assert.equal(state.body.events.length,0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,1);
  f.db.close();
});

test("Manager role eligibility is username independent and denies demoted/disabled accounts",()=>{
  for(const username of ["tamnv2","admin","vps","dienhx","future.admin"]){
    for(const role of ["ADMIN","PICKPACK_ADMIN","ROOT"]){
      assert.equal(pdaManagerRoleAllowed({username,status:"ACTIVE",role,base_role:role}),true);
      assert.equal(pdaManagerRoleAllowed({username,status:"DISABLED",role,base_role:role}),false);
    }
    for(const role of ["PICKER","REPORTER","OBPP_COORDINATOR"]){
      assert.equal(pdaManagerRoleAllowed({username,status:"ACTIVE",role,base_role:role}),false);
      assert.equal(pdaManagerRoleAllowed({username,status:"ACTIVE",role,base_role:"ADMIN"}),false);
      assert.equal(pdaManagerRoleAllowed({username,status:"ACTIVE",role:"ADMIN",base_role:role}),false);
    }
  }
  assert.equal(pdaManagerRoleAllowed(null),false);
});

test("deletion markers are revision ordered, minimal and require a compatible Manager",async()=>{
  const f=fixture();await f.a("register");await f.a("register",{},f.admin2,"operator-b");
  await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
  await f.a("enroll",{device_key:f.other,credential_hash:f.hash});
  // Fixture-only simulated committed deletion; no deletion endpoint is enabled.
  f.db.prepare("DELETE FROM pdam_device WHERE device_key=?").run(f.key);
  f.db.prepare("UPDATE pdam_meta SET state_rev=3").run();
  f.db.prepare("INSERT INTO pdam_device_deleted(device_key,state_rev) VALUES(?,?)").run(f.key,3);
  const legacy=await f.a("sync",{state_cursor:0});
  assert.equal(legacy.body.error,"PDA_MANAGER_UPGRADE_REQUIRED");
  for(const [id,actor] of [[f.admin1,"operator-a"],[f.admin2,"operator-b"]]){
    const page=await f.a("sync",{state_cursor:0,delete_v1:true},id,actor);
    assert.equal(page.status,200);assert.equal(page.body.state_cursor,3);
    assert.equal(page.body.devices.length,2);
    assert.equal(page.body.devices[0].device_key,f.other);
    assert.deepEqual(page.body.devices[1],{device_key:f.key,state_rev:3,deleted:true});
    assert.equal((await f.a("sync",{state_cursor:3,delete_v1:true},id,actor)).body.devices.length,0);
  }
  f.db.close();
});

test("owner deletion is immediate, closes an active loan with recovery reason and revokes only the old credential",async()=>{
  const f=fixture();
  f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Synthetic Owner','ACTIVE','ROOT','owner-test')");
  const session=await f.businessProof("owner-test");
  const hash=createHash("sha256").update(session.body.token).digest("hex");
  const a=(op,body={},h=hash)=>f.call("admin",op,{client_id:f.admin1,...body},{"x-pdam-actor":"owner-test","x-pdam-maintenance-auth":h});
  await a("register");await a("enroll",{device_key:f.key,credential_hash:f.hash});
  await f.d("sync",{delete_v1:true});
  const borrowed=await f.d("borrow",{employee_code:"NV001",expected_revision:0});assert.equal(borrowed.status,200);
  const request=()=>({device_key:f.key,serial:"SYNTHETIC-a",expected_revision:f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev});
  const apkId="12345678-abcd-4321-abcd-123456789012";
  f.db.prepare("INSERT INTO pdam_apk(job_id,actor,package_name,version_code,sha256,cert_hash,byte_size,expires_at,dispatched,targets_json) VALUES(?,?,?,?,?,?,?,?,?,?)").run(apkId,"owner-test","vn.supra.fixture",1,"a".repeat(64),"b".repeat(64),1,Date.now()-1,1,JSON.stringify([f.key]));
  f.db.prepare("INSERT INTO pdam_apk_target(job_id,device_key,status) VALUES(?,?,?)").run(apkId,f.key,"installing");
  assert.equal((await a("delete-device",{...request(),expected_revision:0})).body.error,"PDA_STATE_CHANGED");
  assert.equal((await a("delete-device",request(),"")).status,403);
  // Pack 2 C: normal delete must reject an active loan (never auto-upgrade to emergency).
  assert.equal((await a("delete-device",request())).body.error,"ACTIVE_LOAN");
  assert.equal((await a("delete-device",{...request(),mode:"emergency"})).body.error,"REASON_REQUIRED");
  const deletion=await a("delete-device",{...request(),mode:"emergency",reason:"admin device recovery",idempotency_key:"owner-emerg-del-1"});assert.equal(deletion.status,200);
  assert.equal(deletion.body.deleted,true);assert.equal(deletion.body.reason,"admin device recovery");
  assert.equal(deletion.body.server_revoked,true);assert.equal(deletion.body.device_acknowledged,false);
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_delete_request").get().n,0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_reapproval").get().n,0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device WHERE device_key=?").get(f.key).n,0);
  const events=f.db.prepare("SELECT payload FROM pdam_events WHERE device_key=? ORDER BY seq").all(f.key).map(r=>JSON.parse(r.payload));
  assert.equal(events.length,2);assert.equal(events[1].returned,true);assert.equal(events[1].reason,"admin device recovery");
  assert.equal((await a("sync",{state_cursor:0,delete_v1:true})).body.stats.total,0);
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:2})).status,401);
  assert.equal((await f.d("sync",{delete_v1:true})).body.error,"PDA_CREDENTIAL_REVOKED");
  const marker=(await a("sync",{state_cursor:0,delete_v1:true})).body.devices.find(v=>v.device_key===f.key);
  assert.equal(marker.deleted,true);
  f.db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:"+f.key,JSON.stringify({serial_normalized:"SYNTHETIC-a",model:"TEST"}));
  assert.equal((await f.call("setup","request",{device_key:f.key,device_token:"c".repeat(64)},{})).body.error,"PDA_CREDENTIAL_REVOKED");
  const nextToken="d".repeat(64),nextHash=createHash("sha256").update(nextToken).digest("hex");
  assert.equal((await f.call("setup","request",{device_key:f.key,device_token:nextToken},{})).body.approved,false);
  assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_pending_device WHERE device_key=? AND credential_hash=?").get(f.key,nextHash).n,1);
  assert.equal((await a("approve-device",{device_key:f.key,credential_hash:nextHash})).status,200);
  assert.equal((await f.d("sync",{},f.key,nextToken)).body.loan_rev,2);
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:2},f.key,nextToken)).status,200);
  assert.equal(f.db.prepare("SELECT max(loan_rev) n FROM pdam_events WHERE device_key=?").get(f.key).n,3);
  f.db.close();
});

test("authenticated telemetry: coarse contact, battery delta, thresholds, credential isolation",async()=>{
  const f=fixture();await f.a("register");
  for(const k of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:k,credential_hash:f.hash})).status,200);
  const sample=(battery_pct,charging=false)=>({policy_rev:0,telemetry_v1:{battery_pct,charging}});
  const rev=()=>f.db.prepare("SELECT state_rev FROM pdam_meta").get().state_rev;
  const row=()=>f.db.prepare("SELECT * FROM pdam_telemetry_v1 WHERE device_key=?").get(f.key);
  assert.equal((await f.d("sync",sample(86),f.key,"d".repeat(64))).status,401);
  assert.equal(row(),undefined);
  assert.equal((await f.d("sync",{policy_rev:0})).status,200);
  assert.equal(row(),undefined);
  for(const bad of [-1,101,1.5,"86",null]) {
    assert.equal((await f.d("sync",sample(bad))).status,200);assert.equal(row(),undefined);
  }
  assert.equal((await f.d("sync",sample(86))).status,200);
  assert.equal(row().battery_pct,86);assert.ok(row().contact_at>0);
  const firstRev=rev(),firstTime=row().battery_at;
  await f.d("sync",sample(85));assert.equal(rev(),firstRev);assert.equal(row().battery_pct,86);
  await f.d("sync",sample(82));assert.equal(rev(),firstRev);assert.equal(row().battery_pct,86);
  await f.d("sync",sample(81));assert.ok(rev()>firstRev);assert.equal(row().battery_pct,81);
  await f.d("sync",sample(16));const beforeThreshold=rev();
  await f.d("sync",sample(15));assert.ok(rev()>beforeThreshold);
  await f.d("sync",sample(11));const beforeCritical=rev();
  await f.d("sync",sample(10));assert.ok(rev()>beforeCritical);
  await f.d("sync",sample(10,true));assert.equal(row().charging,1);
  const batteryAt=row().battery_at,prior=rev();
  f.db.prepare("UPDATE pdam_telemetry_v1 SET contact_at=? WHERE device_key=?").run(Date.now()-181000,f.key);
  await f.d("sync",sample(10,true));assert.ok(rev()>prior);assert.equal(row().battery_at,batteryAt);
  const m=await f.a("sync",{state_cursor:0});
  const current=m.body.devices.find(x=>x.device_key===f.key),other=m.body.devices.find(x=>x.device_key===f.other);
  assert.equal(current.telemetry_v1.battery_pct,10);assert.equal(current.telemetry_v1.charging,true);
  assert.equal(other.telemetry_v1,undefined);
  assert.ok(!JSON.stringify(m.body).includes(f.hash));assert.ok(batteryAt>=firstTime);
  // A changed enrollment credential must never inherit the old sample.
  f.db.prepare("UPDATE pdam_device SET credential_hash=? WHERE device_key=?").run("9".repeat(64),f.key);
  const next=await f.a("sync",{state_cursor:0});
  assert.equal(next.body.devices.find(x=>x.device_key===f.key).telemetry_v1,undefined);
  f.db.close();
});

test("repair v2 stays pending offline, requires exact new-client claim, and supports cancellation",async()=>{
  const f=fixture();
  f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Synthetic Owner','ACTIVE','ROOT','owner-test')");
  f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify({serial_normalized:"SYNTHETICA",model:"NLS-MT90",build_fingerprint:"newland/mt90/mt90:11/release"}),"pda_registry:"+f.key);
  const auth=await f.businessProof("owner-test");
  const hash=createHash("sha256").update(auth.body.token).digest("hex");
  const a=(op,body={})=>f.call("admin",op,{client_id:f.admin1,...body},{"x-pdam-actor":"owner-test","x-pdam-maintenance-auth":hash});
  await a("register");await a("enroll",{device_key:f.key,credential_hash:f.hash});
  await f.d("sync",{maintenance_v1:true,owner_present:true});
  f.db.prepare("UPDATE pdam_maintenance_cap SET seen_at=?").run(Date.now()-86400000);
  const b={device_key:f.key,serial:"SYNTHETICA",model:"NLS-MT90",repair_v2:true};
  assert.equal((await a("maintenance-request",{...b,repair_v2:false})).body.error,"OFFLINE");
  const first=await a("maintenance-request",b);assert.equal(first.status,200);assert.equal(first.body.expires_at,0);
  const id=first.body.requestId;
  assert.equal((await f.d("sync",{maintenance_v1:true,owner_present:true})).body.owner_maintenance,undefined);
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:0})).body.error,"MAINTENANCE_IN_PROGRESS");
  assert.equal((await a("maintenance-request",{...b,cancel_repair:true,request_id:id})).body.status,"CANCELLED");
  assert.equal((await f.d("maintenance-claim",{request_id:id,local_idle:true,owner_present:true,repair_v2:true})).status,409);
  f.db.prepare("UPDATE pdam_owner_maintenance SET created_at=? WHERE request_id=?").run(Date.now()-1000,id);
  const second=await a("maintenance-request",b);assert.equal(second.status,200);
  const next=second.body.requestId;
  f.db.prepare("UPDATE pdam_owner_maintenance SET created_at=? WHERE request_id=?").run(Date.now()-90*86400000,next);
  f.db.prepare("UPDATE pdam_owner_maintenance SET created_at=? WHERE request_id=?").run(Date.now()-91*86400000,id);
  await f.call("auth","revoke",{token:auth.body.token},{});
  const flags={maintenance_v1:true,repair_v2:true,owner_present:true};
  assert.equal((await f.d("sync",flags)).body.owner_maintenance.requestId,next);
  assert.equal((await f.d("maintenance-claim",{request_id:next,local_idle:true,owner_present:true})).body.error,"AUTH_DENIED");
  const claimBody={request_id:next,local_idle:true,owner_present:true,repair_v2:true};
  f.db.prepare("UPDATE users SET status='DISABLED' WHERE user_id='owner-test'").run();
  assert.equal((await f.d("maintenance-claim",claimBody)).body.error,"AUTH_DENIED");
  f.db.prepare("UPDATE users SET status='ACTIVE' WHERE user_id='owner-test'").run();
  const claim=await f.d("maintenance-claim",claimBody);assert.equal(claim.status,200);assert.ok(claim.body.ttl_ms>0&&claim.body.ttl_ms<=30000);
  const proof={request_id:next,status:"REVOKE_PASS",owner_present:false,admin_present:false,policy_released:true,guard_released:true};
  assert.equal((await f.d("maintenance-result",proof)).status,409);
  const result={...proof,system_home_verified:true};
  assert.equal((await f.d("maintenance-result",result)).status,200);
  assert.equal((await f.d("maintenance-result",result)).status,200);
  assert.equal((await f.d("sync",{policy_rev:0})).status,401);
  assert.equal((await f.d("sync",{repair_receipt_id:id})).status,401);
  assert.deepEqual((await f.d("sync",{repair_receipt_id:next})).body,{device_key:f.key,repair_retired:true,request_id:next});
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:0})).status,401);
  assert.equal((await f.call("setup","request",{device_key:f.key,device_token:"c".repeat(64)},{})).body.error,"PDA_CREDENTIAL_REVOKED");
  const view=await a("sync",{state_cursor:0});
  assert.equal(view.body.devices[0].repair_v2.status,"REVOKE_PASS");
  assert.ok(!JSON.stringify(view.body).includes(f.hash));
  const ticket="8".repeat(64),ticket_hash=createHash("sha256").update(ticket).digest("hex"),newToken="7".repeat(64),newHash=createHash("sha256").update(newToken).digest("hex");
  assert.equal((await a("setup-ticket",{serial:"SYNTHETICA",ticket_hash})).status,200);
  const setup=(credential_hash,repair_reenroll)=>f.call("setup","redeem",{ticket,device_key:f.key,credential_hash,repair_reenroll},{});
  assert.equal((await setup(f.hash,true)).body.error,"PDA_CREDENTIAL_REVOKED");
  assert.equal((await setup(newHash,false)).body.error,"PDA_REPAIR_SETUP_REQUIRED");
  assert.equal((await setup(newHash,true)).body.repair_reenrolled,true);
  assert.equal((await f.d("sync",{})).status,401);
  assert.equal((await f.call("setup","request",{device_key:f.key,device_token:"c".repeat(64)},{})).body.error,"PDA_CREDENTIAL_REVOKED");
  const recovered=await f.d("sync",{policy_rev:-1},f.key,newToken);
  assert.equal(recovered.status,200);assert.equal(recovered.body.loan_rev,0);
  assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:0},f.key,newToken)).status,200);
  f.db.close();
});

test("remote removal is exact signer/version/credential bound; old clients cannot receive remove jobs",async()=>{
  const f=fixture();
  try{
    f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Synthetic Owner','ACTIVE','ROOT','owner-test')");
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify({serial_normalized:"SYNTHETIC-A",model:"NLS-MT90",build_fingerprint:"newland/mt90/mt90:11/release"}),"pda_registry:"+f.key);
    const auth=await f.businessProof("owner-test");
    const hash=createHash("sha256").update(auth.body.token).digest("hex");
    const a=(op,body={},h=hash)=>f.call("admin",op,{client_id:f.admin1,...body},{"x-pdam-actor":"owner-test","x-pdam-maintenance-auth":h});
    await a("register");
    await a("enroll",{device_key:f.key,credential_hash:f.hash});
    await a("enroll",{device_key:f.other,credential_hash:f.hash});
    const cert="e".repeat(64),pkg="test.business",id="87654321-4321-4321-abcd-123456789012";
    const job={action:"REMOVE",job_id:id,device_keys:[f.key],ttl_minutes:60,package_name:pkg,version_code:2,cert_hash:cert,byte_size:0,sha256:"0".repeat(64)};
    const apps=[{package_name:pkg,version_code:2,cert_hash:cert,label:"Synthetic"}];
    assert.equal((await a("apk-create",job)).body.error,"APK_REMOVE_IDENTITY_UNVERIFIED");
    f.db.prepare("UPDATE pdam_device SET apps_json=? WHERE device_key=?").run(JSON.stringify(apps),f.key);
    assert.equal((await a("apk-create",job,"")).status,403);
    assert.equal((await a("apk-create",{...job,version_code:3})).body.error,"APK_REMOVE_IDENTITY_UNVERIFIED");
    assert.equal((await a("apk-create",{...job,action:"INSTALL"})).status,400);
    assert.equal((await a("apk-create",job)).body.action,"REMOVE");
    assert.equal((await a("apk-upload",{job_id:id,chunk_index:0,data:"YQ=="})).body.error,"APK_REMOVE_NO_UPLOAD");
    assert.equal((await a("apk-dispatch",{job_id:id})).status,200);
    assert.deepEqual((await f.d("sync",{apk_v1:true})).body.apk_jobs,[]);
    assert.deepEqual((await f.d("sync",{apk_v1:true,apk_remove_v1:true},f.other)).body.apk_jobs,[]);
    assert.equal((await f.d("sync",{apk_v1:true,apk_remove_v1:true})).body.apk_jobs[0].action,"REMOVE");
    const result=(status,more={})=>f.d("apk-result",{job_id:id,status,...more});
    assert.equal((await result("installed")).status,400);
    assert.equal((await result("removed")).body.error,"APK_REMOVE_NOT_VERIFIED");
    assert.equal((await f.d("apk-chunk",{job_id:id,chunk_index:0})).body.error,"APK_REMOVE_NO_DOWNLOAD");
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});assert.equal(loan.status,200);
    assert.equal((await result("installing")).body.error,"APK_DEVICE_UNAVAILABLE");
    await a("return",{device_key:f.key,session:loan.body.session,expected_revision:1});
    await f.d("return-ack",{session:loan.body.session,expected_revision:1});
    assert.equal((await result("installing")).status,200);
    assert.equal((await a("apk-cancel",{job_id:id})).body.error,"APK_INSTALL_IN_PROGRESS");
    assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:2})).body.error,"APK_REMOVE_IN_PROGRESS");
    f.db.prepare("UPDATE pdam_apk SET expires_at=? WHERE job_id=?").run(Date.now()-1,id);
    const recovery=(await f.d("sync",{apk_v1:true,apk_remove_v1:true})).body.apk_jobs[0];
    assert.equal(recovery.receipt_only,true);assert.equal(recovery.status,"installing");
    assert.equal((await result("removed",{absent_verified:true})).status,200);
    assert.equal((await result("removed",{absent_verified:true})).status,200);
    assert.equal((await a("apk-status",{job_id:id})).body.targets[0].status,"removed");
    const next={...job,job_id:"87654321-4321-4321-abcd-123456789013"};
    assert.equal((await a("apk-create",next)).status,200);
    f.db.prepare("UPDATE pdam_device SET credential_hash=? WHERE device_key=?").run("9".repeat(64),f.key);
    assert.equal((await a("apk-dispatch",{job_id:next.job_id})).body.error,"APK_REMOVE_IDENTITY_UNVERIFIED");
  }finally{f.db.close();}
});

test("QA Session Link grants are scoped, single-use, generation-bound and revoked on return",async()=>{
  const f=fixture();
  try{
    f.db.exec("ALTER TABLE users ADD COLUMN android_session_generation INTEGER DEFAULT 0; ALTER TABLE users ADD COLUMN android_session_device_id TEXT; ALTER TABLE users ADD COLUMN android_session_started_at TEXT; ALTER TABLE users ADD COLUMN updated_at TEXT; UPDATE users SET user_id='qa-picker',firebase_uid='qa-firebase' WHERE employee_code='NV001'");
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    const cert="e".repeat(64),app="vn.supra.sessionlinktest",scope=JSON.stringify({device_key:f.key,employee_codes:["NV001","NV003"],cert_hash:cert});
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const base={loan_id:loan.body.session,loan_rev:loan.body.loan_rev,package_name:app,cert_hash:cert};
    const call=(op,body={},header=scope,token="c".repeat(64))=>f.call("device","session-link-"+op,{...base,...body},{"x-pdam-device":f.key,"x-pdam-token":token,"x-pdam-session-link-qa":header});
    const user=()=>f.db.prepare("SELECT android_session_generation AS gen,android_session_device_id AS dev FROM users WHERE user_id='qa-picker'").get();
    assert.equal((await call("prepare",{},"")).body.error,"SSO_QA_SCOPE_REQUIRED");
    assert.equal((await call("prepare",{},scope,"d".repeat(64))).status,401);
    assert.equal((await call("prepare",{loan_rev:0})).body.error,"SSO_LOAN_MISMATCH");
    assert.equal((await call("prepare",{cert_hash:"f".repeat(64)})).body.error,"SSO_QA_IDENTITY_DENIED");
    assert.equal((await call("prepare")).body.error,"SSO_APP_NOT_REPORTED");
    f.db.prepare("UPDATE pdam_device SET apps_json=? WHERE device_key=?").run(JSON.stringify([{package_name:app,cert_hash:cert,version_code:1}]),f.key);
    f.db.prepare("UPDATE users SET role_override='ADMIN' WHERE user_id='qa-picker'").run();
    assert.equal((await call("prepare")).body.error,"SSO_PICKER_QA_REQUIRED");
    f.db.prepare("UPDATE users SET role_override=NULL,android_session_device_id='another-pda' WHERE user_id='qa-picker'").run();
    assert.equal((await call("prepare")).body.error,"SESSION_ACTIVE_OTHER_DEVICE");
    f.db.prepare("UPDATE users SET android_session_device_id=NULL WHERE user_id='qa-picker'").run();
    const p=await call("prepare");assert.equal(p.status,200);assert.equal(p.body.state,"PREPARED");
    assert.equal(user().gen,0);assert.equal(user().dev,null);
    assert.equal((await call("prepare")).body.grant_id,p.body.grant_id);
    assert.equal((await call("consume",{grant_id:"bogus"})).body.error,"SSO_GRANT_INVALID");
    const c=await call("consume",{grant_id:p.body.grant_id});
    assert.equal(c.status,200);assert.equal(c.body.state,"CLAIMED");assert.equal(c.body.generation,1);assert.equal(c.body.firebase_uid,"qa-firebase");assert.equal(user().gen,1);
    assert.equal((await call("consume",{grant_id:p.body.grant_id})).body.error,"SSO_ALREADY_CONSUMED_OR_SUPPRESSED");
    assert.equal((await call("ack",{grant_id:p.body.grant_id,generation:2})).body.error,"SSO_STALE_LINK");
    assert.equal((await call("ack",{grant_id:p.body.grant_id,generation:1})).body.state,"LINKED");
    assert.equal((await call("status")).body.state,"LINKED");
    assert.equal((await f.a("return",{device_key:f.key,session:loan.body.session,expected_revision:1})).status,200);
    assert.equal(user().gen,1);assert.equal(user().dev,"android:pda-session-link-qa:"+f.key);
    assert.equal(f.db.prepare("SELECT state FROM pdam_session_link_qa WHERE device_key=?").get(f.key).state,"LINKED");
    // Returning the device is a PDA business action and must not reconcile or
    // mutate the Reporter SSO session. Only the explicit QA stop may end it.
    assert.equal((await call("status")).body.state,"LINKED");
    assert.equal(user().gen,1);assert.equal(user().dev,"android:pda-session-link-qa:"+f.key);
    assert.equal((await call("stop",{grant_id:p.body.grant_id,generation:1})).body.state,"SUPPRESSED");
    assert.equal(user().gen,2);assert.equal(user().dev,null);
    assert.equal((await f.d("return-ack",{session:loan.body.session,expected_revision:1})).status,200);
    const next=await f.d("borrow",{employee_code:"NV001",expected_revision:2});
    const n={loan_id:next.body.session,loan_rev:next.body.loan_rev};
    const p2=await call("prepare",n);assert.equal(p2.status,200);
    const c2=await call("consume",{...n,grant_id:p2.body.grant_id});assert.equal(c2.body.generation,3);
    // Old grant cannot terminate new user/session.
    assert.equal((await call("stop",{grant_id:p.body.grant_id,generation:1})).body.error,"SSO_STALE_LINK");assert.equal(user().gen,3);
    f.db.prepare("UPDATE users SET android_session_generation=4,android_session_device_id='manual-other',android_session_started_at=CURRENT_TIMESTAMP WHERE user_id='qa-picker'").run();
    // Status is read-only: it observes the persisted link and never rewrites
    // SSO generations behind the Reporter auth channel.
    assert.equal((await call("status",n)).body.state,"CLAIMED");
    assert.equal(user().gen,4);assert.equal(user().dev,"manual-other");
    assert.equal((await call("prepare",n)).body.error,"SSO_ALREADY_CONSUMED_OR_SUPPRESSED");
    assert.equal((await f.a("return",{device_key:f.key,session:n.loan_id,expected_revision:n.loan_rev})).status,200);
    assert.equal((await f.d("return-ack",{session:n.loan_id,expected_revision:n.loan_rev})).status,200);
    f.db.exec("INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id,firebase_uid) VALUES('NV003','Synthetic QA B','Test','ACTIVE','PICKER','qa-picker-b','qa-firebase-b')");
    const third=await f.d("borrow",{employee_code:"NV003",expected_revision:n.loan_rev+1});
    assert.equal(third.status,200);
    const nextUser={loan_id:third.body.session,loan_rev:third.body.loan_rev};
    assert.equal((await call("prepare",nextUser,JSON.stringify({device_key:f.key,employee_codes:["NV001"],cert_hash:cert}))).body.error,"SSO_QA_IDENTITY_DENIED");
    const p3=await call("prepare",nextUser);assert.equal(p3.status,200);
    const c3=await call("consume",{...nextUser,grant_id:p3.body.grant_id});assert.equal(c3.body.firebase_uid,"qa-firebase-b");assert.equal(c3.body.generation,1);
    assert.equal(user().gen,4);assert.equal(user().dev,"manual-other");
  }finally{f.db.close();}
});

test("personal Google TOTP enrollment is session bound, per account and replay fenced",async()=>{
  const f=fixture(),auth=(op,body,actor="operator-a")=>f.call("auth",op,body,{"x-pdam-actor":actor});
  const a=await auth("create",{}),b=await auth("create",{},"operator-b");
  const token=a.body.token;
  assert.equal((await auth("totp-begin",{token:b.body.token})).status,401);
  const begin=await auth("totp-begin",{token});assert.equal(begin.status,200);
  const code=(secret,step,algorithm="sha1")=>{
    const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));
    const mac=createHmac(algorithm,secret).update(counter).digest(),off=mac.at(-1)&15;
    return String((mac.readUInt32BE(off)&0x7fffffff)%1000000).padStart(6,"0");
  };
  const seed=Buffer.from(begin.body.secret,"hex"),step=Math.floor(Date.now()/30000);
  assert.equal((await auth("totp-confirm",{token:b.body.token,code:code(seed,step)})).status,401);
  assert.equal((await auth("totp-confirm",{token,code:code(seed,step)})).status,200);
  assert.equal((await auth("totp-login",{code:code(seed,step)})).status,401);
  assert.equal((await auth("totp-login",{code:code(seed,step+1)},"operator-b")).status,401);
  const signed=await auth("totp-login",{code:code(seed,step+1),remember:true});
  assert.equal(signed.status,200);assert.ok(signed.body.remember_token);
  assert.equal((await auth("totp-login",{code:code(seed,step+1)})).status,401);
  await f.a("register");
  const fleet=await f.a("fleet-key");
  const derived=createHmac("sha256",Buffer.from(fleet.body.secret,"hex")).update("SUPRA-PDA-AUTHENTICATOR-FLEET-V1").digest();
  const shared=code(derived,Math.floor(Date.now()/30000));
  assert.equal((await auth("business-proof",{code:shared})).status,401);
  const proof=await auth("business-proof",{code:shared,token});
  assert.equal(proof.status,200);
  assert.equal((await auth("check",{token:proof.body.token})).body.actor,"operator-a");
  assert.equal((await auth("business-proof",{code:shared,token})).status,401);
  f.db.close();
});

test("1013 durable archive survives ACK pruning, restores new manager, condition default and OTP isolation",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    assert.equal((await f.a("enroll",{device_key:f.key,credential_hash:f.hash})).status,200);
    assert.equal((await f.d("employee-preview",{employee_code:"NV001"})).body.employee.employee_code,"NV001");
    assert.equal((await f.d("employee-preview",{employee_code:"NV002"})).status,404);
    const initial=(await f.a("sync",{state_cursor:0,archive_cursor:0})).body;
    assert.deepEqual(Object.keys(initial.kpi_snapshot.values).sort(),["available","borrowed","broken","damaged","locked","pending_approval","pending_repair","total"].sort());
    assert.equal(initial.kpi_snapshot.revision,initial.state_cursor);
    assert.ok(Number.isSafeInteger(initial.kpi_snapshot.as_of));
    assert.equal(initial.devices[0].broken,false);
    const auth=(op,body,actor="operator-a")=>f.call("auth",op,body,{"x-pdam-actor":actor});
    const {body:{token}}=await auth("create",{});
    const secret="ab".repeat(32);
    f.db.prepare("INSERT INTO pdam_totp VALUES(?,?,?)").run("operator-a",secret,-1);
    const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
    const mac=createHmac("sha1",Buffer.from(secret,"hex")).update(counter).digest(),off=mac.at(-1)&15;
    const code=String((mac.readUInt32BE(off)&0x7fffffff)%1000000).padStart(6,"0");
    const change={token,code,device_key:f.key,serial:initial.devices[0].serial,broken:true,expected_revision:initial.devices[0].state_rev};
    assert.equal((await auth("condition-update",{...change,token:"x"})).status,401);
    assert.equal((await auth("condition-update",{...change,serial:"wrong"})).status,409);
    assert.equal((await auth("condition-update",change)).status,200);
    assert.equal((await auth("condition-update",change)).status,401);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_condition_audit").get().n,1);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const page=(await f.a("sync",{state_cursor:0,archive_cursor:0})).body;
    assert.equal(page.archive[0].session,loan.body.session);
    assert.equal(page.archive[0].broken,1);
    assert.equal(page.archive[0].returned_at,null);
    assert.equal((await f.a("return",{device_key:f.key,session:loan.body.session,expected_revision:1})).status,200);
    assert.equal((await f.d("return-ack",{session:loan.body.session,expected_revision:1})).status,200);
    const end=(await f.a("sync",{state_cursor:0,archive_cursor:page.archive[0].revision,archive_after_session:loan.body.session})).body;
    assert.equal(end.archive[0].session,loan.body.session);
    assert.ok(end.archive[0].returned_at>=end.archive[0].borrowed_at);
    assert.equal((await f.a("ack",{seq:end.events.at(-1).seq})).status,200);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,0);
    await f.a("register",{},f.admin2,"operator-b");
    const restored=(await f.a("sync",{state_cursor:0,archive_cursor:0},f.admin2,"operator-b")).body;
    assert.equal(restored.archive.length,1);
    assert.equal(restored.archive[0].session,loan.body.session);
    assert.equal(restored.devices[0].broken,true);
  }finally{f.db.close();}
});

test("external APK delivery is metadata-only, opt-in and credential-bound",async()=>{
  const f=fixture();
  try{
    f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Synthetic Owner','ACTIVE','ROOT','owner-test')");
    const auth=await f.businessProof("owner-test");
    const hash=createHash("sha256").update(auth.body.token).digest("hex");
    const a=(op,body={},h=hash)=>f.call("admin",op,{client_id:f.admin1,...body},{"x-pdam-actor":"owner-test","x-pdam-maintenance-auth":h});
    await a("register");
    for(const key of [f.key,f.other])await a("enroll",{device_key:key,credential_hash:f.hash});
    const id="12345678-1234-4321-abcd-123456789099",token="9".repeat(64);
    const job={job_id:id,package_name:"test.business",version_code:2,byte_size:100*1024*1024,sha256:"a".repeat(64),cert_hash:"e".repeat(64),ttl_minutes:10,device_keys:[f.key],delivery_kind:"LAN",delivery_url:"http://192.168.1.25:8080/apk/"+id,delivery_tokens:{[f.key]:token}};
    assert.equal((await a("apk-create",job,"")).status,403);
    assert.equal((await a("apk-create",{...job,delivery_url:"http://127.0.0.1/apk/"+id})).status,400);
    assert.equal((await a("apk-create",{...job,ttl_minutes:16})).status,400);
    assert.equal((await a("apk-create",{...job,delivery_url:"http://10.example.test.org/apk/"+id})).status,400);
    assert.equal((await a("apk-create",{...job,delivery_tokens:{}})).status,400);
    const created=await a("apk-create",job);
    assert.equal(created.status,200);assert.equal(created.body.chunk_count,0);
    assert.ok(!JSON.stringify(created.body).includes(token));
    assert.equal((await a("apk-create",job)).status,200);
    assert.equal((await a("apk-create",{...job,delivery_url:"http://192.168.1.26:8080/apk/"+id})).status,409);
    assert.equal((await a("apk-upload",{job_id:id,chunk_index:0,data:"YQ=="})).body.error,"APK_EXTERNAL_NO_UPLOAD");
    assert.equal((await a("apk-dispatch",{job_id:id})).status,200);
    assert.deepEqual((await f.d("sync",{apk_v1:true})).body.apk_jobs,[]);
    assert.deepEqual((await f.d("sync",{apk_v1:true,apk_delivery_v2:true},f.other)).body.apk_jobs,[]);
    const jobs=(await f.d("sync",{apk_v1:true,apk_delivery_v2:true})).body.apk_jobs;
    assert.equal(jobs.length,1);assert.equal(jobs[0].delivery_token,token);assert.equal(jobs[0].delivery_url,job.delivery_url);
    assert.equal((await f.d("apk-chunk",{job_id:id,chunk_index:0})).body.error,"APK_EXTERNAL_NO_DOWNLOAD");
    assert.ok(!JSON.stringify((await a("apk-status",{job_id:id})).body).includes(token));
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_apk_chunk").get().n,0);
    const newToken="8".repeat(64);
    f.db.prepare("UPDATE pdam_device SET credential_hash=? WHERE device_key=?").run(createHash("sha256").update(newToken).digest("hex"),f.key);
    assert.deepEqual((await f.d("sync",{apk_v1:true,apk_delivery_v2:true},f.key,newToken)).body.apk_jobs,[]);
    assert.equal((await f.d("apk-result",{job_id:id,status:"downloading"},f.key,newToken)).body.error,"APK_DELIVERY_IDENTITY_UNVERIFIED");
    assert.equal((await f.d("sync",{apk_v1:true,apk_delivery_v2:true})).status,401);
    assert.equal((await a("apk-cancel",{job_id:id})).status,200);
    const releaseId="12345678-1234-4321-abcd-123456789098";
    const release={...job,job_id:releaseId,delivery_kind:"RELEASE",delivery_url:"https://github.com/example/public-app/releases/download/v2/app.apk",delivery_tokens:undefined};
    assert.equal((await a("apk-create",{...release,delivery_url:"https://example.com/app.apk"})).status,400);
    assert.equal((await a("apk-create",release)).status,200);
    assert.equal((await a("apk-dispatch",{job_id:releaseId})).status,200);
    const r=(await f.d("sync",{apk_v1:true,apk_delivery_v2:true},f.key,newToken)).body.apk_jobs[0];
    assert.equal(r.delivery_kind,"RELEASE");assert.equal(r.delivery_token,undefined);
  }finally{f.db.close();}
});

test("PDA Manager login resolves active role-prefixed accounts deterministically",()=>{
  const db=new DatabaseSync(":memory:");
  const q={exec(sql,...args){
    const stmt=db.prepare(sql);
    if(/^\s*SELECT/i.test(sql))return {toArray:()=>stmt.all(...args)};
    stmt.run(...args);return {toArray:()=>[]};
  }};
  db.exec(`CREATE TABLE users(
    user_id TEXT,firebase_uid TEXT,employee_code TEXT,display_name TEXT,contractor_name TEXT,
    shortage_reporting_enabled INTEGER,shortage_reporting_revision INTEGER,role TEXT,role_override TEXT,status TEXT,
    password_salt TEXT,password_hash TEXT,password_changed_at TEXT,auth_email TEXT,firebase_password_ready INTEGER,firebase_agent_ready INTEGER,
    session_generation INTEGER,session_started_at TEXT,web_session_generation INTEGER,web_session_device_id TEXT,web_session_started_at TEXT,
    android_session_generation INTEGER,android_session_device_id TEXT,android_session_started_at TEXT)`);
  const add=(user_id,employee_code,role,status="ACTIVE")=>db.prepare("INSERT INTO users(user_id,employee_code,display_name,role,status) VALUES(?,?,?,?,?)").run(user_id,employee_code,employee_code,role,status);
  add("admin:dienhx","DIENHX-CODE","ADMIN");
  add("picker:dienhx","dienhx","PICKER");
  add("admin:disabled","DIENHX-DISABLED","ADMIN","DISABLED");
  add("admin:shared","SHARED-A","ADMIN");
  add("pickpack_admin:shared","SHARED-B","PICKPACK_ADMIN");
  assert.equal(resolveManagerLogin(q,"dienhx")?.user_id,"admin:dienhx");
  assert.equal(resolveManagerLogin(q,"admin:dienhx")?.user_id,"admin:dienhx");
  assert.equal(resolveManagerLogin(q,"DIENHX-CODE")?.user_id,"admin:dienhx");
  assert.equal(resolveManagerLogin(q,"disabled"),null);
  assert.equal(resolveManagerLogin(q,"shared"),null);
  db.close();
});

test("borrow accepts active non-Picker users, writes no user session, and Session Link stays Picker-only",async()=>{
  const f=fixture();
  try{
    f.db.exec("ALTER TABLE users ADD COLUMN android_session_generation INTEGER DEFAULT 0; ALTER TABLE users ADD COLUMN android_session_device_id TEXT; ALTER TABLE users ADD COLUMN android_session_started_at TEXT;");
    f.db.exec("INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id,firebase_uid) VALUES('MGR001','Synthetic Manager','Test','ACTIVE','ADMIN','admin:manager1','mgr-firebase'),('ROOT001','Synthetic Root','Test','ACTIVE','ROOT','root:borrower','root-firebase')");
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});await f.a("enroll",{device_key:f.other,credential_hash:f.hash});
    const preview=await f.d("employee-preview",{employee_code:"manager1"});
    assert.equal(preview.status,200);assert.equal(preview.body.employee.employee_code,"MGR001");
    assert.equal(preview.body.employee.session_link_allowed,false);
    const loan=await f.d("borrow",{employee_code:"manager1",expected_revision:0});
    assert.equal(loan.status,200);assert.equal(loan.body.session_link_allowed,false);
    const gen=()=>f.db.prepare("SELECT COALESCE(android_session_generation,0) AS n,COALESCE(android_session_device_id,'') AS d FROM users WHERE employee_code='MGR001'").get();
    assert.equal(gen().n,0);assert.equal(gen().d,"");
    const scope=JSON.stringify({device_key:f.key,employee_codes:["MGR001"],cert_hash:"e".repeat(64)});
    const link=await f.call("device","session-link-prepare",{loan_id:loan.body.session,loan_rev:loan.body.loan_rev,package_name:"vn.supra.sessionlinktest",cert_hash:"e".repeat(64)},{"x-pdam-device":f.key,"x-pdam-token":"c".repeat(64),"x-pdam-session-link-qa":scope});
    assert.equal(link.body.error,"SSO_PICKER_QA_REQUIRED");assert.equal(gen().n,0);assert.equal(gen().d,"");
    assert.equal((await f.a("return",{device_key:f.key,session:loan.body.session,expected_revision:1})).status,200);
    assert.equal((await f.d("return-ack",{session:loan.body.session,expected_revision:1})).status,200);
    assert.equal(gen().n,0);assert.equal(gen().d,"");
    const rootLoan=await f.d("borrow",{employee_code:"root:borrower",expected_revision:0},f.other);
    assert.equal(rootLoan.status,200);assert.equal(rootLoan.body.session_link_allowed,false);
    const pickerLoan=await f.d("borrow",{employee_code:"NV001",expected_revision:2},f.key);
    assert.equal(pickerLoan.status,200);assert.equal(pickerLoan.body.session_link_allowed,true);
  }finally{f.db.close();}
});

test("damaged is independent from broken, allows active-loan damage with recall and is not available",async()=>{
  const f=fixture();
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    const auth=(op,body,actor="operator-a")=>f.call("auth",op,body,{"x-pdam-actor":actor});
    const {body:{token}}=await auth("create",{});
    const secret="ab".repeat(32);
    f.db.prepare("INSERT INTO pdam_totp VALUES(?,?,?)").run("operator-a",secret,-1);
    const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
    const mac=createHmac("sha1",Buffer.from(secret,"hex")).update(counter).digest(),off=mac.at(-1)&15;
    const code=String((mac.readUInt32BE(off)&0x7fffffff)%1000000).padStart(6,"0");
    const rev=()=>f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev;
    const cond=(body)=>auth("condition-update",{token,code,device_key:f.key,serial:"SYNTHETIC-a",expected_revision:rev(),...body});
    const first=await cond({broken:false,damaged:true});
    assert.equal(first.status,200);assert.equal(first.body.damaged,true);assert.equal(first.body.broken,false);
    assert.equal((await f.d("sync",{})).body.damaged,true);
    assert.equal((await f.d("sync",{})).body.lifecycle,"PENDING_REPAIR");
    // Older launchers only send broken; the unrelated damaged flag must survive.
    f.db.prepare("UPDATE pdam_totp SET last_step=-1 WHERE actor='operator-a'").run();
    const oldClient=await cond({broken:true});
    assert.equal(oldClient.status,200);assert.equal(oldClient.body.broken,true);assert.equal(oldClient.body.damaged,true);
    const stats=(await f.a("sync",{state_cursor:0})).body.stats;
    assert.equal(stats.damaged,1);assert.equal(stats.available,0);
    assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:0})).body.error,"PDA_DAMAGED");
    f.db.prepare("UPDATE pdam_totp SET last_step=-1 WHERE actor='operator-a'").run();
    assert.equal((await cond({damaged:false})).status,200);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    f.db.prepare("UPDATE pdam_totp SET last_step=-1 WHERE actor='operator-a'").run();
    const damagedOnLoan=await cond({damaged:true});
    assert.equal(damagedOnLoan.status,200);assert.equal(damagedOnLoan.body.damaged,true);
    assert.equal(damagedOnLoan.body.recall_command.command_type,"RECALL_LOAN");
    assert.equal(damagedOnLoan.body.recall_command.expected_loan_session_id,loan.body.session);
    assert.equal(damagedOnLoan.body.recall_command.expected_revision,loan.body.loan_rev);
    const repairId="33333333-3333-4333-8333-333333333333";
    f.db.prepare("INSERT INTO pdam_owner_maintenance VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(repairId,f.key,"operator-a","x",loan.body.loan_rev,Date.now()+600000,"REQUESTED",Date.now(),Date.now(),"","{}");
    f.db.prepare("INSERT INTO pdam_repair_intent VALUES(?,?,?)").run(repairId,f.key,f.hash);
    const withRepair=(await f.a("sync",{state_cursor:0})).body.stats;
    assert.equal(withRepair.damaged,1);assert.equal(withRepair.pending_repair,1);
  }finally{f.db.close();}
});

test("stuck legacy delete-pending record is finalized at relay initialization",async()=>{
  const f=fixture();
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    f.db.prepare("UPDATE pdam_device SET serial=? WHERE device_key=?").run("ID:C4BA041AFEE35544",f.key);
    f.db.prepare("INSERT INTO pdam_delete_request VALUES(?,?)").run(f.key,Number(f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev));
    const page=await f.a("sync",{state_cursor:0,delete_v1:true});
    assert.equal(page.status,200);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_delete_request").get().n,0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device WHERE device_key=?").get(f.key).n,0);
    assert.equal((await f.d("sync",{delete_v1:true})).body.error,"PDA_CREDENTIAL_REVOKED");
  }finally{f.db.close();}
});

test("launcher required defaults false, 0.4.9/0.4.10 stay optional and receipts still gate required",async()=>{
  const rule=(version,version_code,required)=>({id:`owner-v${version.replaceAll(".","-")}-all`,scope:"ALL",targets:[],version,version_code,sha256:"a".repeat(64),...(required===undefined?{}:{required}),enabled:true});
  assert.equal(validateLauncherRules([rule("0.4.11",411,undefined)])[0].required,false);
  assert.equal(validateLauncherRules([rule("0.4.9",409,true)])[0].required,false);
  assert.equal(validateLauncherRules([rule("0.4.10",410,true)])[0].required,false);
  assert.equal(validateLauncherRules([rule("0.4.11",411,true)])[0].required,true);
  const launch=await resolveLauncherManifest({},null,{tag:"v0.3.25",version:"0.3.25",version_code:325,published_at:"",source:"",size_bytes:0,sha256:"b".repeat(64),stable_download_path:"/x"});
  assert.equal(launch.required,false);
  const oldFetch=globalThis.fetch;
  try{
    const approved={id:"owner-v0-4-9-all",scope:"ALL",targets:[],version:"0.4.9",version_code:409,sha256:"a".repeat(64),required:true,enabled:true};
    const canonical=JSON.stringify({scope:"ALL",targets:[],version:"0.4.9"});
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(canonical));
    const scopeSha=Array.from(new Uint8Array(digest)).map(n=>n.toString(16).padStart(2,"0")).join("");
    const receipt={schema:"supra.launcher.owner_receipt.v1",approved_by:"tamnv2",approval_run:"https://github.com/tamnv2/supra-pda-launcher/actions/runs/1",version:"0.4.9",version_code:409,scope:"ALL",scope_sha256:scopeSha,sha256:"a".repeat(64),target_count:0,required:true,rollout_enabled:false,policy_id:"owner-v0-4-9-all"};
    globalThis.fetch=async()=>new Response(JSON.stringify(receipt),{status:200});
    await verifyLauncherOwnerApproval(validateLauncherRules([approved]));
    const canonical411=JSON.stringify({scope:"ALL",targets:[],version:"0.4.11"});
    const digest411=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(canonical411));
    const scope411=Array.from(new Uint8Array(digest411)).map(n=>n.toString(16).padStart(2,"0")).join("");
    const receipt411={...receipt,version:"0.4.11",version_code:411,scope_sha256:scope411,policy_id:"owner-v0-4-11-all",required:false};
    globalThis.fetch=async()=>new Response(JSON.stringify(receipt411),{status:200});
    await assert.rejects(
      ()=>verifyLauncherOwnerApproval(validateLauncherRules([{...approved,id:"owner-v0-4-11-all",version:"0.4.11",version_code:411,required:true}])),
      /OWNER_APPROVAL_SCOPE_OR_SIGNATURE_MISMATCH/,
    );
  }finally{globalThis.fetch=oldFetch;}
});

test("condition lifecycle, connectivity, charge event idempotency and manual asset merge",async()=>{
  const f=fixture();
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    const initial=await f.d("sync",{});
    assert.equal(initial.status,200);
    assert.equal(initial.body.condition_state,"INTACT");assert.equal(initial.body.review_required,false);
    assert.equal(initial.body.lifecycle,"AVAILABLE");assert.equal(initial.body.connectivity,"ONLINE");assert.equal(initial.body.online,true);
    assert.ok(initial.body.last_sync_at>0);assert.equal(initial.body.session_revision,0);assert.equal(initial.body.charging,false);
    const now=Date.now(),metaRev=()=>f.db.prepare("SELECT state_rev FROM pdam_meta").get().state_rev;
    const beforeCharge=metaRev();
    const charge=await f.d("charge-event",{event_id:"evt-1",event_time:now,charging:true,source:"screen"});
    assert.equal(charge.status,200);assert.equal(charge.body.accepted,1);assert.equal(charge.body.charging,true);
    const afterCharge=metaRev();assert.ok(afterCharge>beforeCharge);
    const dupId=await f.d("charge-event",{event_id:"evt-1",event_time:now,charging:true,source:"screen"});
    assert.equal(dupId.body.accepted,0);assert.equal(dupId.body.duplicates,1);assert.equal(metaRev(),afterCharge);
    const dupTime=await f.d("charge-event",{event_id:"evt-2",event_time:now,charging:true,source:"screen"});
    assert.equal(dupTime.body.accepted,0);assert.equal(dupTime.body.duplicates,1);assert.equal(metaRev(),afterCharge);
    const conflict=await f.d("charge-event",{event_id:"evt-1",event_time:now+1,charging:true,source:"screen"});
    assert.equal(conflict.status,409);assert.equal(conflict.body.error,"CHARGE_EVENT_CONFLICT");
    const synced=await f.d("sync",{charge_events:[{event_id:"evt-3",event_time:now+1000,charging:false,source:"screen"}]});
    assert.equal(synced.status,200);assert.equal(synced.body.charge_result.accepted,1);assert.equal(synced.body.charging,false);assert.equal(synced.body.charging_at,now+1000);
    f.db.prepare("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?").run(Date.now()-31*60_000,f.key);
    let fleet=await f.a("sync",{state_cursor:0});
    assert.equal(fleet.body.connectivity.threshold_ms,5*60_000);assert.equal(fleet.body.connectivity.online,0);assert.equal(fleet.body.connectivity.offline,1);
    await f.d("sync",{});fleet=await f.a("sync",{state_cursor:0});assert.equal(fleet.body.connectivity.online,1);assert.equal(fleet.body.connectivity.offline,0);
    assert.deepEqual(Object.keys(fleet.body.kpi_snapshot.values).sort(),["available","borrowed","broken","damaged","locked","pending_approval","pending_repair","total"]);
    const manual=await f.a("add-asset",{serial:"MANUAL-001",model:"NLS-MT90",condition_state:"DAMAGED",note:"Legacy review"});
    assert.equal(manual.status,200);assert.equal(manual.body.device_key,"");assert.equal(manual.body.asset.borrow_locked,true);assert.equal(manual.body.asset.handover_locked,true);assert.equal(manual.body.asset.enroll_required,true);
    assert.equal(manual.body.asset.condition_state,"DAMAGED");assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device").get().n,1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_manual_asset WHERE device_key=''").get().n,1);
    assert.equal((await f.a("add-asset",{serial:"MANUAL-002"})).body.error,"INVALID_CONDITION");
    const listed=await f.a("manual-assets");assert.equal(listed.body.assets.length,1);assert.equal(listed.body.unmerged,1);
    const manualKey="e".repeat(64),manualToken="f".repeat(64),manualHash=createHash("sha256").update(manualToken).digest("hex");
    f.db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:"+manualKey,JSON.stringify({serial_normalized:"MANUAL-001",model:"NLS-MT90"}));
    assert.equal((await f.a("enroll",{device_key:manualKey,credential_hash:manualHash})).status,200);
    const merged=f.db.prepare("SELECT merged_at,device_key FROM pdam_manual_asset WHERE serial=?").get("MANUAL001");
    assert.ok(merged.merged_at>0);assert.equal(merged.device_key,manualKey);
    const enrolled=await f.d("sync",{},manualKey,manualToken);
    assert.equal(enrolled.body.condition_state,"DAMAGED");assert.equal(enrolled.body.review_required,false);assert.equal(enrolled.body.lifecycle,"PENDING_REPAIR");
    const review=await f.a("condition-review",{device_key:manualKey,condition_state:"INTACT",expected_revision:enrolled.body.state_rev,reason:"Physical review completed"});
    assert.equal(review.status,200);assert.equal(review.body.condition_state,"INTACT");assert.equal(review.body.review_required,false);
    assert.equal((await f.a("add-asset",{serial:"MANUAL-001",condition_state:"INTACT"})).body.error,"SERIAL_ALREADY_ENROLLED");
    const brokenManual=await f.a("add-asset",{serial:"MANUAL-002",model:"NLS-MT90",condition_state:"SCREEN_BROKEN"});
    assert.equal(brokenManual.status,200);
    const setupKey="7".repeat(64),setupCredential=createHash("sha256").update("8".repeat(64)).digest("hex"),ticket="c".repeat(64);
    f.db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:"+setupKey,JSON.stringify({serial_normalized:"MANUAL002",model:"NLS-MT90"}));
    const ticketHash=createHash("sha256").update(ticket).digest("hex");
    assert.equal((await f.call("admin","setup-ticket",{serial:"MANUAL-002",ticket_hash:ticketHash},{"x-pdam-actor":"operator-a"})).status,200);
    const redeemed=await f.call("setup","redeem",{ticket,device_key:setupKey,credential_hash:setupCredential},{});
    assert.equal(redeemed.status,200);
    const setupMerged=f.db.prepare("SELECT merged_at,device_key FROM pdam_manual_asset WHERE serial=?").get("MANUAL002");
    assert.ok(setupMerged.merged_at>0);assert.equal(setupMerged.device_key,setupKey);
    assert.equal(f.db.prepare("SELECT condition_state FROM pdam_condition WHERE device_key=?").get(setupKey).condition_state,"SCREEN_BROKEN");
  }finally{f.db.close();}
});

test("forced return and recall require reason, revision and idempotency; soft delete tombstones with audit",async()=>{
  const f=fixture();
  try{
    f.db.exec("INSERT INTO users(employee_code,display_name,status,role,user_id) VALUES('tamnv2','Synthetic Owner','ACTIVE','ROOT','owner-test')");
    const session=await f.businessProof("owner-test");
    const maintenance=createHash("sha256").update(session.body.token).digest("hex");
    const a=(op,body={},h=maintenance)=>f.call("admin",op,{client_id:f.admin1,...body},{"x-pdam-actor":"owner-test","x-pdam-maintenance-auth":h});
    await a("register");await a("enroll",{device_key:f.key,credential_hash:f.hash});
    const rev=()=>Number(f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev);
    const loanRev=()=>Number(f.db.prepare("SELECT loan_rev FROM pdam_device WHERE device_key=?").get(f.key).loan_rev);
    const returnedEvents=()=>f.db.prepare("SELECT payload FROM pdam_events WHERE device_key=?").all(f.key).map(row=>JSON.parse(row.payload)).filter(event=>event.returned===true).length;
    const borrow=()=>f.d("borrow",{employee_code:"NV001",expected_revision:loanRev()});
    assert.equal((await borrow()).status,200);
    const expected=rev();
    assert.equal((await a("force-return",{device_key:f.key,reason:"Owner recovery"})).body.error,"IDEMPOTENCY_KEY_REQUIRED");
    assert.equal((await a("force-return",{device_key:f.key,expected_revision:expected,idempotency_key:"force-return-key-1"})).body.error,"REASON_REQUIRED");
    const returnBody={device_key:f.key,reason:"Owner recovery",expected_revision:expected,idempotency_key:"force-return-key-1"};
    const returned=await a("force-return",returnBody);
    assert.equal(returned.status,200);assert.equal(returned.body.returned,true);assert.equal(returned.body.session_revision,2);assert.equal(returned.body.reason,"Owner recovery");
    assert.equal(returnedEvents(),1);
    const replay=await a("force-return",returnBody);assert.equal(replay.status,200);assert.deepEqual(replay.body,returned.body);
    assert.equal(returnedEvents(),1);
    assert.equal((await a("force-return",{...returnBody,reason:"Different reason"})).body.error,"IDEMPOTENCY_CONFLICT");
    assert.equal((await f.d("sync",{})).body.session,"");
    assert.equal((await borrow()).status,200);
    const recallRevision=rev();
    const recalled=await a("force-recall",{device_key:f.key,reason:"Return for reapproval",expected_revision:recallRevision,idempotency_key:"force-recall-key-1"});
    assert.equal(recalled.status,200);assert.equal(recalled.body.recalled,true);assert.equal(recalled.body.returned,true);assert.equal(recalled.body.reapproval_pending,true);assert.equal(recalled.body.session_revision,4);
    assert.ok(f.db.prepare("SELECT revision FROM pdam_reapproval WHERE device_key=?").get(f.key));
    assert.equal((await f.d("sync",{})).status,409);assert.equal((await f.d("sync",{})).body.error,"PDA_REAPPROVAL_PENDING");
    const deleteRevision=rev();
    const softBody={device_key:f.key,reason:"Owner tombstone",expected_revision:deleteRevision,idempotency_key:"soft-delete-key-1"};
    assert.equal((await f.a("soft-delete",softBody)).status,403);
    const deleted=await a("soft-delete",softBody);
    assert.equal(deleted.status,200,JSON.stringify(deleted.body));assert.equal(deleted.body.deleted,true);assert.equal(deleted.body.reason,"Owner tombstone");assert.ok(deleted.body.session_revision>=3);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device WHERE device_key=?").get(f.key).n,0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device_deleted WHERE device_key=?").get(f.key).n,1);
    assert.equal((await a("soft-delete",softBody)).body.reason,"Owner tombstone");
    const audit=await a("audit-list");assert.equal(audit.status,200);
    const actions=audit.body.audit.map(row=>row.action);assert.ok(actions.includes("force-return"));assert.ok(actions.includes("force-recall"));assert.ok(actions.includes("soft-delete"));
    const deletedAudit=audit.body.audit.find(row=>row.action==="soft-delete");assert.equal(deletedAudit.reason,"Owner tombstone");assert.equal(deletedAudit.idempotency_key,"soft-delete-key-1");
  }finally{f.db.close();}
});

test("policy preview counts per-PDA exceptions and admin sync exposes connectivity without changing KPI keys",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const cert="d".repeat(64);
    assert.equal((await f.a("policy",{package_name:"test.app",cert_hash:cert,allowed:true,expected_revision:0})).status,200);
    assert.equal((await f.a("policy",{device_key:f.key,package_name:"test.app",cert_hash:cert,allowed:false,expected_revision:1})).status,200);
    await f.d("sync",{});
    const preview=await f.a("policy-preview",{package_name:"test.app",cert_hash:cert});
    assert.equal(preview.status,200);assert.equal(preview.body.total_devices,2);assert.equal(preview.body.exception_devices,1);assert.equal(preview.body.rule_exception_devices,1);assert.equal(preview.body.affected_count,1);assert.deepEqual(preview.body.global_rule,{allowed:true});
    const fleet=await f.a("sync",{state_cursor:0});
    assert.equal(fleet.body.policy_exceptions.total_devices,2);assert.equal(fleet.body.policy_exceptions.exception_devices,1);assert.equal(fleet.body.policy_exceptions.exceptions[0].device_key,f.key);
    assert.equal(fleet.body.connectivity.online,1);assert.equal(fleet.body.connectivity.offline,1);
    assert.deepEqual(Object.keys(fleet.body.kpi_snapshot.values).sort(),["available","borrowed","broken","damaged","locked","pending_approval","pending_repair","total"]);
  }finally{f.db.close();}
});

test("launcher password recovery rejects unregistered devices, verifies codes and enforces reset cooldown",async()=>{
  const f=await workerFixture();
  try{
    const unregistered=await f.call("/api/launcher/password/status?device_key="+"a".repeat(64),{method:"GET"});
    assert.equal(unregistered.status,403);assert.equal(unregistered.body.error,"device_not_registered");
    const key="c".repeat(64);
    f.db.prepare("INSERT INTO app_config(key,value_json,updated_at,updated_by) VALUES(?,?,?,?)").run("pda_registry:"+key,JSON.stringify({serial_normalized:"LAUNCHER-1",model:"NLS-MT90"}),new Date().toISOString(),"test");
    const reset=await f.call("/api/launcher/password/reset",{body:{device_key:key}});
    assert.equal(reset.status,200);assert.equal(reset.body.status,"sent");assert.equal(reset.body.email_retry_pending,undefined);
    assert.ok(f.emails.length>=1);
    const mail=f.emails[f.emails.length-1].text,code=mail.match(/Mã: ([0-9]{4})/);assert.ok(code);
    assert.equal(JSON.stringify(reset.body).includes(code[1]),false);
    const wrong=await f.call("/api/launcher/password/verify",{body:{device_key:key,code:"0000"===code[1]?"1111":"0000"}});
    assert.equal(wrong.body.valid,false);
    const verified=await f.call("/api/launcher/password/verify",{body:{device_key:key,code:code[1]}});
    assert.equal(verified.status,200);assert.equal(verified.body.valid,true);assert.equal(JSON.stringify(verified.body).includes(code[1]),false);
    const cooling=await f.call("/api/launcher/password/reset",{body:{device_key:key}});
    assert.equal(cooling.status,429);assert.equal(cooling.body.error,"reset_cooldown");assert.ok(Number(cooling.body.reset_cooldown_seconds)>0);
    const noDevice=await f.call("/api/launcher/password/reset",{body:{}});
    assert.equal(noDevice.status,400);assert.equal(noDevice.body.error,"INVALID_DEVICE_KEY");
  }finally{f.close();}
});

test("V2 display status labels, KPI formula, screen-broken and damaged recall",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const initial=await f.a("sync",{state_cursor:0});
    assert.equal(initial.status,200);
    assert.equal(initial.body.kpi_v2.total,2);assert.equal(initial.body.kpi_v2.available,2);assert.equal(initial.body.kpi_v2.in_use,0);
    assert.equal(initial.body.kpi_v2.formula,"total = available + in_use + damaged + in_repair");
    assert.equal(initial.body.kpi_v2.labels.status.IN_USE,"Đang mượn");
    assert.equal(initial.body.kpi_v2.labels.condition.SCREEN_BROKEN,"Vỡ màn hình");
    assert.deepEqual(Object.keys(initial.body.kpi_snapshot.values).sort(),["available","borrowed","broken","damaged","locked","pending_approval","pending_repair","total"]);
    assert.equal(initial.body.stats.available,2);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    let sync=await f.d("sync",{policy_rev:0});
    assert.equal(sync.body.status,"IN_USE");assert.equal(sync.body.status_label,"Đang mượn");assert.equal(sync.body.condition_label,"Nguyên vẹn");
    const broken=await f.a("condition-review",{device_key:f.key,condition_state:"SCREEN_BROKEN",reason:"screen cracked"});
    assert.equal(broken.status,200);assert.equal(broken.body.condition_label,"Vỡ màn hình");assert.equal(broken.body.recall_command,undefined);
    sync=await f.d("sync",{policy_rev:0});
    assert.equal(sync.body.condition_state,"SCREEN_BROKEN");assert.equal(sync.body.condition_label,"Vỡ màn hình");assert.equal(sync.body.status,"IN_USE");assert.equal(sync.body.damaged,false);
    let fleet=await f.a("sync",{state_cursor:0});
    assert.equal(fleet.body.kpi_v2.in_use,1);assert.equal(fleet.body.kpi_v2.available,1);assert.equal(fleet.body.kpi_v2.screen_broken,1);assert.equal(fleet.body.kpi_v2.damaged,0);
    assert.deepEqual(Object.keys(fleet.body.kpi_snapshot.values).sort(),["available","borrowed","broken","damaged","locked","pending_approval","pending_repair","total"]);
    const damaged=await f.a("condition-review",{device_key:f.key,condition_state:"DAMAGED",reason:"liquid damage"});
    assert.equal(damaged.status,200);assert.equal(damaged.body.condition_label,"Hư hỏng");
    assert.equal(damaged.body.recall_command.command_type,"RECALL_LOAN");
    assert.equal(damaged.body.recall_command.expected_loan_session_id,loan.body.session);
    assert.equal(damaged.body.recall_command.expected_revision,loan.body.loan_rev);
    assert.equal(damaged.body.recall_command.lock_mode,"NONE");
    fleet=await f.a("sync",{state_cursor:0});
    assert.equal(fleet.body.kpi_v2.damaged,1);assert.equal(fleet.body.kpi_v2.in_use,0);assert.equal(fleet.body.kpi_v2.total,2);
    sync=await f.d("sync",{policy_rev:0});
    assert.equal(sync.body.status,"DAMAGED");assert.equal(sync.body.status_label,"Hư hỏng");assert.equal(sync.body.condition_label,"Hư hỏng");
    const recall=sync.body.commands.find(c=>c.command_type==="RECALL_LOAN");
    assert.ok(recall);assert.equal(recall.state,"SENT");
    const ack=await f.d("command-ack",{command_id:recall.command_id,stage:"ACK",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    assert.equal(ack.status,200);assert.equal(ack.body.state,"ACKED");
    const done=await f.d("command-ack",{command_id:recall.command_id,stage:"RESULT",outcome:"EXECUTED",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    assert.equal(done.status,200);assert.equal(done.body.state,"EXECUTED");
    sync=await f.d("sync",{policy_rev:0});
    assert.equal(sync.body.session,"");assert.equal(sync.body.loan_rev,2);assert.equal(sync.body.status,"DAMAGED");
  }finally{f.db.close();}
});

test("V2 command states, lock levels and permanent-lock disablement",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    // Permanent locks (both SECURITY_LOCK and LOCK_DEVICE, or omitted command_type) are blocked.
    for(const body of [
      {device_key:f.key,command_type:"LOCK_DEVICE",reason:"lock for review",idempotency_key:"cmd-lock-0001"},
      {device_key:f.key,command_type:"SECURITY_LOCK",reason:"security lock",idempotency_key:"sec-lock-0001"},
      {device_key:f.key,reason:"default lock",idempotency_key:"def-lock-0001"},
    ]){
      const blocked=await f.a("command-send",body);
      assert.equal(blocked.status,409);assert.equal(blocked.body.error,"PERMANENT_LOCK_DISABLED");
    }
    // Command lifecycle, idempotency, conflict, ACK mismatch, supersede, and expiration via RECALL_LOAN.
    const sent=await f.a("command-send",{device_key:f.key,command_type:"RECALL_LOAN",reason:"recall for review",idempotency_key:"cmd-recall-0001"});
    assert.equal(sent.status,200);const recallId=sent.body.command.command_id;
    assert.equal(sent.body.command.state,"QUEUED");assert.equal(sent.body.command.lock_mode,"NONE");assert.equal(sent.body.command.revision,1);
    const replay=await f.a("command-send",{device_key:f.key,command_type:"RECALL_LOAN",reason:"recall for review",idempotency_key:"cmd-recall-0001"});
    assert.equal(replay.body.command.command_id,recallId);assert.equal(replay.body.duplicate,true);
    const conflict=await f.a("command-send",{device_key:f.key,command_type:"RECALL_LOAN",reason:"different request",idempotency_key:"cmd-recall-0001"});
    assert.equal(conflict.status,409);assert.equal(conflict.body.error,"IDEMPOTENCY_CONFLICT");
    const cmds=await f.d("commands",{});
    assert.equal(cmds.body.commands.length,1);assert.equal(cmds.body.commands[0].state,"SENT");
    const mismatch=await f.d("command-ack",{command_id:recallId,stage:"ACK",observed_loan_session_id:"wrong-session",observed_revision:1});
    assert.equal(mismatch.status,200);assert.equal(mismatch.body.state,"FAILED");assert.equal(mismatch.body.error_code,"CONDITION_MISMATCH");
    // Lock levels and LOCK_LEVEL_REQUIRES_FAILED_OUTCOME via REASSIGN_REVOKE_LOCK.
    const moved=await f.a("reassign",{from_device_key:f.key,to_device_key:f.other,employee_code:"NV001",reason:"swap PDA",idempotency_key:"reassign-cmd-state-1"});
    assert.equal(moved.status,200);const revokeId=moved.body.command.command_id;
    await f.d("commands",{});
    const ack=await f.d("command-ack",{command_id:revokeId,stage:"ACK",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    assert.equal(ack.body.state,"ACKED");
    const invalid=await f.d("command-ack",{command_id:revokeId,stage:"RESULT",outcome:"EXECUTED",lock_level:"FAILED",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    assert.equal(invalid.status,409);assert.equal(invalid.body.error,"LOCK_LEVEL_REQUIRES_FAILED_OUTCOME");
    const executed=await f.d("command-ack",{command_id:revokeId,stage:"RESULT",outcome:"EXECUTED",lock_level:"FULL_DO",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    assert.equal(executed.body.state,"EXECUTED");assert.equal(executed.body.lock_level,"FULL_DO");
    const duplicate=await f.d("command-ack",{command_id:revokeId,stage:"RESULT",outcome:"FAILED"});
    assert.equal(duplicate.body.duplicate,true);assert.equal(duplicate.body.state,"EXECUTED");
    // Pre-existing queued/sent/acked SECURITY_LOCK and LOCK_DEVICE rows are settled to SUPERSEDED/PERMANENT_LOCK_DISABLED and never delivered.
    const secId="11111111-1111-4111-8111-111111111111",legacyLockId="11111111-1111-4111-8111-111111111112";
    f.db.prepare("INSERT INTO pdam_command(command_id,device_key,command_type,state,actor,reason,expected_loan_session_id,expected_revision,lock_mode,payload_json,created_at,expires_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(secId,f.key,"SECURITY_LOCK","QUEUED","operator","legacy security lock","",-1,"SECURITY_LOCK","{}",Date.now(),Date.now()+3600_000,"legacy-sec-1");
    f.db.prepare("INSERT INTO pdam_command(command_id,device_key,command_type,state,actor,reason,expected_loan_session_id,expected_revision,lock_mode,payload_json,created_at,expires_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(legacyLockId,f.key,"LOCK_DEVICE","SENT","operator","legacy lock device","",0,"CONDITIONAL","{}",Date.now(),Date.now()+3600_000,"legacy-lock-1");
    const afterSettle=await f.d("commands",{});
    assert.equal(afterSettle.body.commands.length,0);assert.equal(afterSettle.body.security_lock_pending,false);
    assert.equal((await f.a("command-status",{command_id:secId})).body.command.state,"SUPERSEDED");
    assert.equal((await f.a("command-status",{command_id:secId})).body.command.error_code,"PERMANENT_LOCK_DISABLED");
    assert.equal((await f.a("command-status",{command_id:legacyLockId})).body.command.state,"SUPERSEDED");
    assert.equal((await f.a("command-status",{command_id:legacyLockId})).body.command.error_code,"PERMANENT_LOCK_DISABLED");
    const staleAck=await f.d("command-ack",{command_id:legacyLockId,stage:"ACK",observed_loan_session_id:"",observed_revision:0});
    assert.equal(staleAck.status,200);assert.equal(staleAck.body.execute_allowed,false);assert.equal(staleAck.body.state,"SUPERSEDED");assert.equal(staleAck.body.error_code,"PERMANENT_LOCK_DISABLED");
    // Supersede and expiration on RECALL_LOAN (on f.other which holds the reassigned loan).
    const firstOther=await f.a("command-send",{device_key:f.other,command_type:"RECALL_LOAN",reason:"first recall",idempotency_key:"cmd-recall-other-1"});
    const secondOther=await f.a("command-send",{device_key:f.other,command_type:"RECALL_LOAN",reason:"supersede recall",idempotency_key:"cmd-recall-other-2"});
    const superseded=await f.a("command-status",{command_id:firstOther.body.command.command_id});
    assert.equal(superseded.body.command.state,"SUPERSEDED");assert.equal(superseded.body.command.superseded_by,secondOther.body.command.command_id);
    const statuses=await f.a("command-status",{device_key:f.key});
    assert.ok(statuses.body.commands.length>=4);
  }finally{f.db.close();}
});

test("V2 reassign is atomic and multi-device grants are time-limited and audited",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:0},f.other)).body.error,"EMPLOYEE_LIMIT_REACHED");
    const grant=await f.a("multi-device-grant",{employee_code:"NV001",max_devices:2,ttl_minutes:60,reason:"temporary second PDA"});
    assert.equal(grant.status,200);assert.ok(grant.body.expires_at>Date.now());assert.equal(grant.body.granted,true);
    const otherLoan=await f.d("borrow",{employee_code:"NV001",expected_revision:0},f.other);
    assert.equal(otherLoan.status,200);
    let audit=await f.a("audit-list",{});
    const grantAudit=audit.body.audit.find(row=>row.action==="multi-device-grant");
    assert.ok(grantAudit);assert.equal(grantAudit.reason,"temporary second PDA");assert.equal(grantAudit.detail.max_devices,2);
    assert.ok(f.db.prepare("SELECT * FROM pdam_multi_device_grant WHERE employee='nv001'").get());
    // A failed reassign must leave both links and events untouched.
    const eventCount=f.db.prepare("SELECT count(*) n FROM pdam_events").get().n;
    const failed=await f.a("reassign",{from_device_key:f.key,to_device_key:f.other,employee_code:"NV001",reason:"target is not idle",idempotency_key:"reassign-fail-0001"});
    assert.equal(failed.status,409);assert.equal(failed.body.error,"TARGET_NOT_IDLE");
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session,loan.body.session);
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.other).session,otherLoan.body.session);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,eventCount);
    f.db.prepare("UPDATE pdam_multi_device_grant SET expires_at=? WHERE employee='nv001'").run(Date.now()-1);
    const keyRev=f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev;
    const forced=await f.a("force-return",{device_key:f.key,reason:"free target for reassign",expected_revision:keyRev,idempotency_key:"force-return-key-1"});
    assert.equal(forced.status,200);
    const keyLoanRev=f.db.prepare("SELECT loan_rev FROM pdam_device WHERE device_key=?").get(f.key).loan_rev;
    assert.equal((await f.d("borrow",{employee_code:"NV001",expected_revision:keyLoanRev})).body.error,"EMPLOYEE_LIMIT_REACHED");
    const oldRev=f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.other).state_rev;
    const targetRev=f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev;
    const moved=await f.a("reassign",{from_device_key:f.other,to_device_key:f.key,employee_code:"NV001",reason:"replace offline PDA",expected_revision:oldRev,to_expected_revision:targetRev,idempotency_key:"reassign-key-0001"});
    assert.equal(moved.status,200);assert.equal(moved.body.transferred,true);assert.equal(moved.body.employee_code,"NV001");
    assert.equal(moved.body.old_session,otherLoan.body.session);assert.equal(moved.body.expected_loan_session_id,otherLoan.body.session);
    assert.equal(moved.body.revision,otherLoan.body.loan_rev);
    assert.equal(moved.body.command.command_type,"REASSIGN_REVOKE_LOCK");assert.equal(moved.body.command.lock_mode,"CONDITIONAL");
    const source=f.db.prepare("SELECT * FROM pdam_device WHERE device_key=?").get(f.other);
    const target=f.db.prepare("SELECT * FROM pdam_device WHERE device_key=?").get(f.key);
    assert.equal(source.session,"");assert.equal(target.session,moved.body.new_session);assert.equal(target.employee,"NV001");
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device WHERE lower(employee)='nv001' AND session<>''").get().n,1);
    const replay=await f.a("reassign",{from_device_key:f.other,to_device_key:f.key,employee_code:"NV001",reason:"replace offline PDA",expected_revision:oldRev,to_expected_revision:targetRev,idempotency_key:"reassign-key-0001"});
    assert.equal(replay.status,200);assert.deepEqual(replay.body,moved.body);
    const oldCommands=await f.d("commands",{},f.other);
    const revoke=oldCommands.body.commands.find(c=>c.command_type==="REASSIGN_REVOKE_LOCK");
    assert.ok(revoke);assert.equal(revoke.state,"SENT");assert.equal(revoke.expected_loan_session_id,otherLoan.body.session);
    const revokeAck=await f.d("command-ack",{command_id:revoke.command_id,stage:"ACK",observed_loan_session_id:otherLoan.body.session,observed_revision:otherLoan.body.loan_rev},f.other);
    assert.equal(revokeAck.status,200);assert.equal(revokeAck.body.state,"ACKED");assert.equal(revokeAck.body.condition_matched,true);
    const revokeDone=await f.d("command-ack",{command_id:revoke.command_id,stage:"RESULT",outcome:"EXECUTED",lock_level:"FULL_DO",observed_loan_session_id:otherLoan.body.session,observed_revision:otherLoan.body.loan_rev},f.other);
    assert.equal(revokeDone.status,200);assert.equal(revokeDone.body.state,"EXECUTED");
    audit=await f.a("audit-list",{});
    assert.ok(audit.body.audit.some(row=>row.action==="reassign"&&row.idempotency_key==="reassign-key-0001"));
    const revoked=await f.a("multi-device-revoke",{employee_code:"NV001",reason:"grant no longer needed"});
    assert.equal(revoked.status,200);assert.equal(revoked.body.revoked,true);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_multi_device_grant WHERE employee='nv001'").get().n,0);
  }finally{f.db.close();}
});

test("V2 batch notice, lock and recall plus offline journal reconciliation",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const notice=await f.a("batch",{operation:"notice",device_keys:[f.key,f.other],text:"Batch notice",ttl_minutes:5});
    assert.equal(notice.status,200);assert.equal(notice.body.operation,"notice");assert.equal(notice.body.results.length,2);assert.equal(notice.body.accepted,2);
    assert.equal((await f.d("sync",{policy_rev:0,notice_v1:true},f.other)).body.notices[0].text,"Batch notice");
    const locked=await f.a("batch",{operation:"lock",device_keys:[f.key,f.other,"f".repeat(64)],reason:"batch security lock",lock_mode:"SECURITY_LOCK"});
    assert.equal(locked.status,200);assert.equal(locked.body.success_count,0);assert.equal(locked.body.failure_count,3);
    assert.equal(locked.body.results.find(r=>r.device_key===f.key).error,"PERMANENT_LOCK_DISABLED");
    assert.equal(locked.body.results.find(r=>r.device_key==="f".repeat(64)).error,"PDA_NOT_REGISTERED");
    const lockedCond=await f.a("batch",{operation:"lock",device_keys:[f.key,f.other],reason:"batch conditional lock",lock_mode:"CONDITIONAL"});
    assert.equal(lockedCond.status,200);assert.equal(lockedCond.body.success_count,0);assert.equal(lockedCond.body.failure_count,2);
    assert.equal(lockedCond.body.results.every(r=>r.error==="PERMANENT_LOCK_DISABLED"),true);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_command WHERE command_type IN ('SECURITY_LOCK','LOCK_DEVICE')").get().n,0);
    const recall=await f.a("batch",{operation:"recall",device_keys:[f.key],reason:"batch recall",idempotency_key:"batch-recall-01"});
    assert.equal(recall.status,200);assert.equal(recall.body.success_count,1);assert.equal(recall.body.results[0].ok,true);
    const fleet=await f.a("sync",{state_cursor:0});
    const keyDevice=fleet.body.devices.find(d=>d.device_key===f.key);
    assert.equal(keyDevice.session,loan.body.session);assert.equal(keyDevice.reapproval_pending,false);
    const batchRecall=f.db.prepare("SELECT * FROM pdam_command WHERE device_key=? AND command_type='RECALL_LOAN' ORDER BY created_at DESC LIMIT 1").get(f.key);
    assert.ok(batchRecall);assert.equal(batchRecall.lock_mode,"NONE");assert.equal(Number(batchRecall.expected_revision),Number(loan.body.loan_rev));
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_reapproval WHERE device_key=?").get(f.key).n,0);
    assert.equal((await f.a("batch",{operation:"notice",device_keys:[],text:"x"})).status,400);
    assert.equal((await f.a("batch",{operation:"unknown",device_keys:[f.key]})).status,400);
    assert.equal((await f.a("batch",{operation:"notice",device_keys:[f.other],text:"Second batch"})).status,200);
  }finally{f.db.close();}
});

test("V2 OfflineSessionJournal priorities, pending reconciliation, handover chain and idempotency",async()=>{
  const f=fixture();
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    f.db.prepare("INSERT INTO users(employee_code,display_name,contractor_name,status,role) VALUES('NV003','Synthetic C','Test','ACTIVE','PICKER')").run();
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const secLegacyId="22222222-2222-4222-8222-222222222222";
    f.db.prepare("INSERT INTO pdam_command(command_id,device_key,command_type,state,actor,reason,expected_loan_session_id,expected_revision,lock_mode,payload_json,created_at,expires_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(secLegacyId,f.key,"SECURITY_LOCK","QUEUED","operator","journal priority","",-1,"SECURITY_LOCK","{}",Date.now(),Date.now()+3600_000,"journal-sec-01");
    // Already-executed lock state still enforces SECURITY_LOCK_PRIORITY, while unexecuted pending SECURITY_LOCK is settled.
    f.db.prepare("INSERT INTO pdam_device_lock(device_key,lock_level,command_id,updated_at) VALUES(?,?,?,?)").run(f.key,"FULL_DO",secLegacyId,Date.now());
    const entries=[
      {entry_id:"j1",kind:"HANDOVER",sequence:1,at:Date.now(),session:loan.body.session,employee_code:"NV001",next_employee_code:"NV002",next_session:"offline:0000000000000001"},
      {entry_id:"j2",kind:"HANDOVER",sequence:2,at:Date.now(),session:"offline:0000000000000001",employee_code:"NV002",next_employee_code:"NV003",next_session:"offline:0000000000000002"},
    ];
    const blocked=await f.d("offline-journal",{entries});
    assert.equal(blocked.status,409);assert.equal(blocked.body.error,"SECURITY_LOCK_PRIORITY");
    assert.equal((await f.d("commands",{})).body.commands.length,0);
    assert.equal((await f.a("command-status",{command_id:secLegacyId})).body.command.state,"SUPERSEDED");
    f.db.prepare("UPDATE pdam_device_lock SET lock_level='UNLOCKED' WHERE device_key=?").run(f.key);
    const pending=await f.d("offline-journal",{entries});
    assert.equal(pending.status,200);assert.equal(pending.body.pending_count,2);assert.equal(pending.body.applied_count,0);
    assert.equal(pending.body.entries.every(e=>e.status==="PENDING_RECONCILIATION"),true);
    const deferredRecall=await f.a("command-send",{device_key:f.key,command_type:"RECALL_LOAN",reason:"wait for journal flush",idempotency_key:"journal-recall-01"});
    assert.equal(deferredRecall.status,200);
    const deferredSync=await f.d("sync",{policy_rev:0,journal_pending:true});
    assert.equal(deferredSync.body.commands.length,0);assert.equal(deferredSync.body.deferred_commands,true);
    assert.equal((await f.a("command-status",{command_id:deferredRecall.body.command.command_id})).body.command.state,"QUEUED");
    let sync=await f.d("sync",{policy_rev:0});
    assert.equal(sync.body.session,loan.body.session);assert.equal(sync.body.employee_code,"NV001");
    const listed=await f.a("offline-journal",{device_key:f.key,pending_only:true});
    assert.equal(listed.status,200);assert.equal(listed.body.pending_count,2);
    const still=await f.a("offline-journal-resolve",{device_key:f.key});
    assert.equal(still.status,200);assert.equal(still.body.pending_count,2);
    f.db.prepare("UPDATE users SET status='ACTIVE' WHERE employee_code='NV002'").run();
    const resolved=await f.a("offline-journal-resolve",{device_key:f.key});
    assert.equal(resolved.status,200);assert.equal(resolved.body.resolved.length,2);assert.equal(resolved.body.pending_count,0);
    sync=await f.d("sync",{policy_rev:0});
    assert.equal(sync.body.session,"offline:0000000000000002");assert.equal(sync.body.employee_code,"NV003");assert.equal(sync.body.loan_rev,5);
    const eventCount=f.db.prepare("SELECT count(*) n FROM pdam_events").get().n;
    const replay=await f.d("offline-journal",{entries});
    assert.equal(replay.status,200);assert.equal(replay.body.entries.every(e=>e.duplicate===true&&e.status==="APPLIED"),true);assert.equal(replay.body.pending_count,0);
    assert.equal(replay.body.applied_count,0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,eventCount);
    const conflict=await f.d("offline-journal",{entries:[{...entries[0],session:"offline:9999999999999999"}]});
    assert.equal(conflict.status,409);assert.equal(conflict.body.error,"JOURNAL_ENTRY_CONFLICT");
    const exit=await f.d("offline-journal",{entries:[{entry_id:"j3",kind:"EXIT",sequence:3,at:Date.now(),session:"offline:0000000000000002",employee_code:"NV003"}]});
    assert.equal(exit.status,200);assert.equal(exit.body.applied_count,1);
    sync=await f.d("sync",{policy_rev:0});
    assert.equal(sync.body.session,"");assert.equal(sync.body.loan_rev,6);assert.equal(sync.body.status,"AVAILABLE");
    const beforeAlready=f.db.prepare("SELECT count(*) n FROM pdam_events").get().n;
    const already=await f.d("offline-journal",{entries:[{entry_id:"j4",kind:"EXIT",sequence:4,at:Date.now(),session:"offline:0000000000000002",employee_code:"NV003"}]});
    assert.equal(already.status,200);assert.equal(already.body.applied_count,0);assert.equal(already.body.entries[0].already_returned,true);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,beforeAlready);
    const all=await f.a("offline-journal",{device_key:f.key});
    assert.equal(all.body.entries.length,4);assert.equal(all.body.pending_count,0);
    const missingNext=await f.d("offline-journal",{entries:[{entry_id:"j5",kind:"HANDOVER",sequence:5,at:Date.now(),session:"",employee_code:"NV003",next_employee_code:"NV001"}]});
    assert.equal(missingNext.status,400);
  }finally{f.db.close();}
});

test("V2 WebSocket attachment, battery flush, device_disconnecting and throttled sweep",async()=>{
  const f=fixture();
  const oldResponse=globalThis.Response,oldPair=globalThis.WebSocketPair,oldRequestResponsePair=globalThis.WebSocketRequestResponsePair;
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    const socketPairs=[];
    globalThis.WebSocketPair=class{constructor(){this[0]=fakeSocket();this[1]=fakeSocket();socketPairs.push(this[1]);}};
    globalThis.WebSocketRequestResponsePair=class{constructor(request,response){this.request=request;this.response=response;}};
    globalThis.Response=class{constructor(body,init){this.body=body;this.status=init?.status||200;this.webSocket=init?.webSocket;}async json(){return JSON.parse(this.body);}async text(){return String(this.body);}};
    const adminToken="f".repeat(64),adminHash=createHash("sha256").update(adminToken).digest("hex"),now=Date.now();
    f.db.prepare("INSERT INTO pdam_auth_session(token_hash,actor,expires_at) VALUES(?,?,?)").run(adminHash,"operator-a",now+600000);
    const zombie=fakeSocket({pdam:true,expires:now+600000,schema_version:2,role:"device",device_key:f.key,connected_at:now-310000,last_message_at:now-310000},["pdam:device","pdam:device:"+f.key]);
    const legacy=fakeSocket({pdam:true,expires:now+600000},["pdam:device"]);
    const freshAuto=fakeSocket({pdam:true,expires:now+600000,schema_version:2,role:"device",device_key:f.key,connected_at:now-200000,last_message_at:now-200000},["pdam:device"],new Date(now-1000));
    const oldAuto=fakeSocket({pdam:true,expires:now+600000,schema_version:2,role:"device",device_key:f.key,connected_at:now-200000,last_message_at:now-200000},["pdam:device"],new Date(now-200000));
    f.state.__sockets.push(zombie,legacy,freshAuto,oldAuto);
    // Registration also runs the throttled sweep; expire that throttle so the
    // fresh Manager connection below performs its own sweep.
    f.db.prepare("DELETE FROM pdam_ws_meta WHERE key='sweep_at'").run();
    const managerResponse=await handlePdaManagerRelay(f.state,new Request("https://inventory-core.internal/pda-manager/v1/admin/events",{method:"GET",headers:{Upgrade:"websocket","x-pdam-socket-auth":adminHash,"x-pdam-actor":"operator-a"}}));
    assert.equal(managerResponse.status,101);
    const manager=socketPairs.at(-1);
    assert.deepEqual(manager.__tags,["pdam:manager"]);
    assert.equal(manager.attachment.pdam,true);assert.equal(manager.attachment.schema_version,2);assert.equal(manager.attachment.role,"manager");assert.equal(manager.attachment.credential_hash,adminHash);assert.ok(manager.attachment.connected_at>0);
    assert.equal(f.state.autoResponse.request,"ping");assert.equal(f.state.autoResponse.response,"pong");
    assert.deepEqual(zombie.closed,[{code:1001,reason:"zombie"}]);assert.deepEqual(legacy.closed,[]);assert.deepEqual(freshAuto.closed,[]);assert.deepEqual(oldAuto.closed,[{code:1001,reason:"zombie"}]);
    for(const closed of [zombie,oldAuto]){const index=f.state.__sockets.indexOf(closed);if(index>=0)f.state.__sockets.splice(index,1);}
    const throttled=await f.a("sweep",{});
    assert.equal(throttled.status,200);assert.equal(throttled.body.throttled,true);
    f.db.prepare("UPDATE pdam_ws_meta SET value=? WHERE key='sweep_at'").run(String(now-60000));
    const swept=await f.a("sweep",{});
    assert.equal(swept.body.throttled,false);assert.equal(swept.body.checked,2);assert.equal(swept.body.closed,0);
    const deviceResponse=await handlePdaManagerRelay(f.state,new Request("https://inventory-core.internal/pda-manager/v1/device/events",{method:"GET",headers:{Upgrade:"websocket","x-pdam-device":f.key,"x-pdam-token":"c".repeat(64)}}));
    assert.equal(deviceResponse.status,101);
    const device=socketPairs.at(-1);
    assert.deepEqual(device.__tags,["pdam:device","pdam:device:"+f.key]);
    assert.equal(device.attachment.role,"device");assert.equal(device.attachment.device_key,f.key);assert.equal(device.attachment.credential_hash,f.hash);assert.equal(device.attachment.schema_version,2);assert.equal(device.attachment.battery_snapshot,null);
    const generation=device.attachment.connection_generation;
    assert.equal(Number(f.db.prepare("SELECT connection_generation FROM pdam_ws_state WHERE device_key=?").get(f.key).connection_generation),generation);
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:77,charging:true,at:Date.now(),revision:1}));
    assert.equal(device.attachment.battery_dirty,true);assert.equal(device.attachment.battery_revision,1);assert.equal(device.attachment.battery_snapshot.battery_pct,77);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_telemetry_v1").get().n,0);
    const closedFirst=await handlePdaManagerSocketClose(f.state,device,1000,"",true);
    assert.equal(closedFirst.handled,true);assert.equal(closedFirst.flushed,true);
    const telemetryFirst=f.db.prepare("SELECT * FROM pdam_telemetry_v1 WHERE device_key=?").get(f.key);
    assert.equal(telemetryFirst.battery_pct,77);assert.equal(telemetryFirst.charging,1);assert.equal(telemetryFirst.battery_revision,1);assert.equal(telemetryFirst.connection_generation,generation);
    assert.ok(manager.sent.some(text=>{try{const e=JSON.parse(text);return e.type==="device_disconnecting"&&e.device_key===f.key&&e.connection_generation===generation;}catch{return false;}}));
    assert.ok(Number(f.db.prepare("SELECT last_disconnected_at FROM pdam_ws_state WHERE device_key=?").get(f.key).last_disconnected_at)>0);
    const secondResponse=await handlePdaManagerRelay(f.state,new Request("https://inventory-core.internal/pda-manager/v1/device/events",{method:"GET",headers:{Upgrade:"websocket","x-pdam-device":f.key,"x-pdam-token":"c".repeat(64)}}));
    assert.equal(secondResponse.status,101);
    const second=socketPairs.at(-1);
    const secondGeneration=second.attachment.connection_generation;
    assert.ok(secondGeneration>generation);
    await handlePdaManagerSocketMessage(f.state,second,JSON.stringify({type:"battery",battery_pct:55,charging:false,at:Date.now(),revision:2}));
    const closedSecond=await handlePdaManagerSocketClose(f.state,second,1000,"",true);
    assert.equal(closedSecond.flushed,true);
    const telemetrySecond=f.db.prepare("SELECT * FROM pdam_telemetry_v1 WHERE device_key=?").get(f.key);
    assert.equal(telemetrySecond.battery_pct,55);assert.equal(telemetrySecond.battery_revision,2);assert.equal(telemetrySecond.connection_generation,secondGeneration);
    const stale=fakeSocket({...second.attachment,connection_generation:generation,battery_dirty:true,battery_revision:10,battery_snapshot:{battery_pct:9,charging:false,battery_at:Date.now()}}, ["pdam:device"]);
    const staleClose=await handlePdaManagerSocketClose(f.state,stale,1000,"",true);
    assert.equal(staleClose.flushed,false);assert.equal(staleClose.reason,"STALE_CONNECTION_GENERATION");
    assert.equal(f.db.prepare("SELECT battery_pct FROM pdam_telemetry_v1 WHERE device_key=?").get(f.key).battery_pct,55);
    const clean=fakeSocket({...second.attachment,connection_generation:secondGeneration,battery_dirty:false,battery_revision:99},["pdam:device"]);
    const cleanClose=await handlePdaManagerSocketClose(f.state,clean,1000,"",true);
    assert.equal(cleanClose.flushed,false);assert.equal(cleanClose.reason,"NOT_DIRTY");
  }finally{f.db.close();globalThis.Response=oldResponse;globalThis.WebSocketPair=oldPair;globalThis.WebSocketRequestResponsePair=oldRequestResponsePair;}
});

test("V2 conditional recall and reassign revoke stay pending past expiry until executed or superseded",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const damaged=await f.a("condition-review",{device_key:f.key,condition_state:"DAMAGED",reason:"liquid damage"});
    const recall=damaged.body.recall_command;
    assert.equal(recall.command_type,"RECALL_LOAN");
    f.db.prepare("UPDATE pdam_command SET expires_at=? WHERE command_id=?").run(Date.now()-1,recall.command_id);
    let sync=await f.d("sync",{policy_rev:0});
    const pendingRecall=sync.body.commands.find(c=>c.command_id===recall.command_id);
    assert.ok(pendingRecall);assert.equal(pendingRecall.state,"SENT");
    assert.equal((await f.a("command-status",{command_id:recall.command_id})).body.command.state,"SENT");
    const oldRev=Number(f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.key).state_rev);
    const targetRev=Number(f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.other).state_rev);
    const moved=await f.a("reassign",{from_device_key:f.key,to_device_key:f.other,employee_code:"NV001",reason:"old PDA offline",expected_revision:oldRev,to_expected_revision:targetRev,idempotency_key:"durable-reassign-1"});
    assert.equal(moved.status,200);
    const revoke=moved.body.command;
    assert.equal(revoke.command_type,"REASSIGN_REVOKE_LOCK");
    assert.equal((await f.a("command-status",{command_id:recall.command_id})).body.command.state,"SUPERSEDED");
    f.db.prepare("UPDATE pdam_command SET expires_at=? WHERE command_id=?").run(Date.now()-1,revoke.command_id);
    const oldCommands=await f.d("commands",{},f.key);
    const still=oldCommands.body.commands.find(c=>c.command_id===revoke.command_id);
    assert.ok(still);assert.equal(still.state,"SENT");
    assert.equal((await f.a("command-status",{command_id:revoke.command_id})).body.command.state,"SENT");
    const ack=await f.d("command-ack",{command_id:revoke.command_id,stage:"ACK",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev},f.key);
    assert.equal(ack.status,200);assert.equal(ack.body.state,"ACKED");
    const done=await f.d("command-ack",{command_id:revoke.command_id,stage:"RESULT",outcome:"EXECUTED",lock_level:"FULL_DO",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev},f.key);
    assert.equal(done.body.state,"EXECUTED");
  }finally{f.db.close();}
});

test("V2 connectivity uses live WS state with short HTTP fallback and lock KPI includes V2 commands",async()=>{
  const f=fixture();
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    await f.d("sync",{});
    f.db.prepare("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?").run(Date.now()-6*60_000,f.key);
    let fleet=await f.a("sync",{state_cursor:0});
    assert.equal(fleet.body.connectivity.threshold_ms,5*60_000);
    assert.equal(fleet.body.kpi_v2.online,0);assert.equal(fleet.body.kpi_v2.offline,1);
    const now=Date.now();
    f.db.prepare("INSERT INTO pdam_ws_state(device_key,connection_generation,last_connected_at,last_disconnected_at) VALUES(?,?,?,0)").run(f.key,1,now);
    const device=fakeSocket({pdam:true,expires:now+600000,schema_version:2,role:"device",device_key:f.key,credential_hash:f.hash,connection_generation:1,connected_at:now,last_message_at:now},["pdam:device","pdam:device:"+f.key]);
    f.state.__sockets.push(device);
    fleet=await f.a("sync",{state_cursor:0});
    assert.equal(fleet.body.kpi_v2.online,1);assert.equal(fleet.body.kpi_v2.offline,0);
    const onlineDevice=fleet.body.devices.find(d=>d.device_key===f.key);
    assert.equal(onlineDevice.online,true);assert.equal(onlineDevice.ws_online,true);assert.equal(onlineDevice.offline_after_ms,120000);
    await f.a("enroll",{device_key:f.other,credential_hash:f.hash});
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const moved=await f.a("reassign",{from_device_key:f.key,to_device_key:f.other,employee_code:"NV001",reason:"lock KPI",idempotency_key:"lock-kpi-1"});
    assert.equal(moved.status,200);
    fleet=await f.a("sync",{state_cursor:0});assert.equal(fleet.body.kpi_v2.locked,0);
    await f.d("commands",{});
    const ack=await f.d("command-ack",{command_id:moved.body.command.command_id,stage:"ACK",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    assert.equal(ack.body.state,"ACKED");
    const executed=await f.d("command-ack",{command_id:moved.body.command.command_id,stage:"RESULT",outcome:"EXECUTED",lock_level:"FULL_DO",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    assert.equal(executed.body.state,"EXECUTED");
    fleet=await f.a("sync",{state_cursor:0});
    assert.equal(fleet.body.kpi_v2.locked,1);assert.equal(fleet.body.kpi_snapshot.values.locked,1);assert.equal(fleet.body.stats.locked,1);
  }finally{f.db.close();}
});

test("V2 WS presence requires a valid current credential and the latest connection generation",async()=>{
  const f=fixture();
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    await f.d("sync",{});
    const now=Date.now();
    f.db.prepare("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?").run(now-6*60_000,f.key);
    f.db.prepare("INSERT INTO pdam_ws_state(device_key,connection_generation,last_connected_at,last_disconnected_at) VALUES(?,?,?,0)").run(f.key,2,now);
    const make=(credential,generation)=>fakeSocket({pdam:true,expires:now+600000,schema_version:2,role:"device",device_key:f.key,credential_hash:credential,connection_generation:generation,connected_at:now,last_message_at:now},["pdam:device","pdam:device:"+f.key]);
    const device=()=>f.db.prepare("SELECT credential_hash FROM pdam_device WHERE device_key=?").get(f.key);
    // A revoked credential is never presence, even with the newest generation.
    f.db.prepare("INSERT INTO pdam_delete_receipt(device_key,credential_hash,revision,loan_rev) VALUES(?,?,?,?)").run(f.key,f.hash,1,0);
    const revoked=make(f.hash,2);
    f.state.__sockets.push(revoked);
    let fleet=await f.a("sync",{state_cursor:0});
    let deviceView=fleet.body.devices.find(d=>d.device_key===f.key);
    assert.equal(deviceView.ws_online,false);assert.equal(deviceView.online,false);assert.equal(fleet.body.kpi_v2.online,0);
    // Rotate the device credential. Old credential/mismatch and old generation stay offline.
    const newHash="9".repeat(64);
    f.db.prepare("UPDATE pdam_device SET credential_hash=? WHERE device_key=?").run(newHash,f.key);
    assert.equal(device().credential_hash,newHash);
    const staleCredential=make(f.hash,2),staleGeneration=make(newHash,1);
    f.state.__sockets.push(staleCredential,staleGeneration);
    fleet=await f.a("sync",{state_cursor:0});
    deviceView=fleet.body.devices.find(d=>d.device_key===f.key);
    assert.equal(deviceView.ws_online,false);assert.equal(deviceView.online,false);assert.equal(fleet.body.kpi_v2.online,0);
    // Only the current credential with the latest connection generation is online.
    const fresh=make(newHash,2);
    f.state.__sockets.push(fresh);
    fleet=await f.a("sync",{state_cursor:0});
    deviceView=fleet.body.devices.find(d=>d.device_key===f.key);
    assert.equal(deviceView.ws_online,true);assert.equal(deviceView.online,true);assert.equal(fleet.body.kpi_v2.online,1);assert.equal(deviceView.offline_after_ms,120000);
  }finally{f.db.close();}
});
test("V2 WS battery snapshot realtime, revision fencing and normalized battery thresholds",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const now=Date.now();
    const manager=fakeSocket({pdam:true,expires:now+600000,schema_version:2,role:"manager",device_key:""},["pdam:manager"]);
    const generation=1;
    f.db.prepare("INSERT INTO pdam_ws_state(device_key,connection_generation,last_connected_at,last_disconnected_at) VALUES(?,?,?,0)").run(f.key,generation,now);
    const device=fakeSocket({pdam:true,expires:now+600000,schema_version:2,role:"device",device_key:f.key,credential_hash:f.hash,connection_generation:generation,connected_at:now,last_message_at:now,battery_snapshot:null,battery_revision:0,battery_dirty:false},["pdam:device","pdam:device:"+f.key]);
    f.state.__sockets.push(manager,device);
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:77,charging:true,at:now,revision:1}));
    const events=manager.sent.map(text=>JSON.parse(text));
    assert.equal(events.length,1);
    assert.equal(events[0].type,"device_battery");assert.equal(events[0].device_key,f.key);assert.equal(events[0].battery_pct,77);assert.equal(events[0].charging,true);assert.equal(events[0].battery_revision,1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_telemetry_v1").get().n,0);
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:20,charging:false,at:now+1,revision:1}));
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:30,charging:false,at:now+2,revision:0}));
    assert.equal(device.attachment.battery_snapshot.battery_pct,77);assert.equal(device.attachment.battery_revision,1);assert.equal(manager.sent.length,1);
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:60,charging:false,at:now+3,revision:2}));
    assert.equal(device.attachment.battery_snapshot.battery_pct,60);assert.equal(device.attachment.battery_revision,2);assert.equal(manager.sent.length,2);
    // WS battery snapshots obey the same change threshold as HTTP telemetry:
    // below 5% and no threshold crossing is neither recorded nor emitted.
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:56,charging:false,at:now+4,revision:3}));
    assert.equal(device.attachment.battery_snapshot.battery_pct,60);assert.equal(device.attachment.battery_revision,2);assert.equal(manager.sent.length,2);
    // A charging state change is always emitted.
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:56,charging:true,at:now+5,revision:4}));
    assert.equal(device.attachment.battery_snapshot.battery_pct,56);assert.equal(device.attachment.battery_snapshot.charging,true);assert.equal(manager.sent.length,3);
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:16,charging:true,at:now+6,revision:5}));
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:15,charging:true,at:now+7,revision:6}));
    // <=15% is a threshold crossing even though the delta is only 1%.
    assert.equal(device.attachment.battery_snapshot.battery_pct,15);assert.equal(manager.sent.length,5);
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:12,charging:true,at:now+8,revision:7}));
    assert.equal(device.attachment.battery_snapshot.battery_pct,15);assert.equal(manager.sent.length,5);
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:10,charging:true,at:now+9,revision:8}));
    // <=10% and 100% crossings are accepted.
    assert.equal(device.attachment.battery_snapshot.battery_pct,10);assert.equal(manager.sent.length,6);
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:99,charging:true,at:now+10,revision:9}));
    await handlePdaManagerSocketMessage(f.state,device,JSON.stringify({type:"battery",battery_pct:100,charging:true,at:now+11,revision:10}));
    assert.equal(device.attachment.battery_snapshot.battery_pct,100);assert.equal(device.attachment.battery_revision,10);assert.equal(manager.sent.length,8);
    const closed=await handlePdaManagerSocketClose(f.state,device,1000,"",true);
    assert.equal(closed.flushed,true);
    const row=()=>f.db.prepare("SELECT * FROM pdam_telemetry_v1 WHERE device_key=?");
    assert.equal(row().get(f.key).battery_pct,100);
    const sample=(battery_pct,charging=false)=>({policy_rev:0,telemetry_v1:{battery_pct,charging}});
    const rev=()=>Number(f.db.prepare("SELECT battery_revision FROM pdam_telemetry_v1 WHERE device_key=?").get(f.other).battery_revision);
    await f.d("sync",sample(80),f.other);assert.equal(row().get(f.other).battery_pct,80);
    const r80=rev();
    await f.d("sync",sample(76),f.other);assert.equal(rev(),r80);assert.equal(row().get(f.other).battery_pct,80);
    await f.d("sync",sample(75),f.other);assert.ok(rev()>r80);assert.equal(row().get(f.other).battery_pct,75);
    await f.d("sync",sample(16),f.other);const r16=rev();
    await f.d("sync",sample(15),f.other);assert.ok(rev()>r16);assert.equal(row().get(f.other).battery_pct,15);
    await f.d("sync",sample(11),f.other);const r11=rev();
    await f.d("sync",sample(10),f.other);assert.ok(rev()>r11);assert.equal(row().get(f.other).battery_pct,10);
    await f.d("sync",sample(99),f.other);const r99=rev();
    await f.d("sync",sample(100),f.other);assert.ok(rev()>r99);assert.equal(row().get(f.other).battery_pct,100);
  }finally{f.db.close();}
});

test("V2 WS attachment binds credential and close fencing rejects stale sockets",async()=>{
  const f=fixture();
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    const now=Date.now();
    const manager=fakeSocket({pdam:true,expires:now+600000,schema_version:2,role:"manager",device_key:"",credential_hash:"f".repeat(64)},["pdam:manager"]);
    f.db.prepare("INSERT INTO pdam_ws_state(device_key,connection_generation,last_connected_at,last_disconnected_at) VALUES(?,?,?,0)").run(f.key,2,now);
    const make=(generation)=>fakeSocket({pdam:true,expires:now+600000,schema_version:2,role:"device",device_key:f.key,credential_hash:f.hash,connection_generation:generation,connected_at:now,last_message_at:now,battery_snapshot:null,battery_revision:0,battery_dirty:false},["pdam:device","pdam:device:"+f.key]);
    const old=make(1),fresh=make(2);
    f.state.__sockets.push(manager,old,fresh);
    await handlePdaManagerSocketMessage(f.state,old,JSON.stringify({type:"battery",battery_pct:11,charging:false,at:now,revision:5}));
    assert.equal(old.attachment.battery_dirty,false);
    assert.deepEqual(old.closed,[{code:1008,reason:"reconnect"}]);
    await handlePdaManagerSocketMessage(f.state,fresh,JSON.stringify({type:"battery",battery_pct:60,charging:false,at:now,revision:1}));
    assert.equal(fresh.attachment.battery_dirty,true);
    const freshClose=await handlePdaManagerSocketClose(f.state,fresh,1000,"",true);
    assert.equal(freshClose.flushed,true);
    const disconnectedAt=Number(f.db.prepare("SELECT last_disconnected_at FROM pdam_ws_state WHERE device_key=?").get(f.key).last_disconnected_at);
    assert.ok(disconnectedAt>0);
    const events=()=>manager.sent.map(t=>JSON.parse(t)).filter(e=>e.type==="device_disconnecting");
    assert.equal(events().length,1);assert.equal(events()[0].connection_generation,2);
    const stale=fakeSocket({...fresh.attachment,connection_generation:1,battery_dirty:true,battery_revision:99,battery_snapshot:{battery_pct:9,charging:false,battery_at:now}},["pdam:device","pdam:device:"+f.key]);
    const staleClose=await handlePdaManagerSocketClose(f.state,stale,1000,"",true);
    assert.equal(staleClose.reason,"STALE_CONNECTION_GENERATION");assert.equal(staleClose.disconnecting_sent,0);
    assert.equal(Number(f.db.prepare("SELECT last_disconnected_at FROM pdam_ws_state WHERE device_key=?").get(f.key).last_disconnected_at),disconnectedAt);
    assert.equal(f.db.prepare("SELECT battery_pct FROM pdam_telemetry_v1 WHERE device_key=?").get(f.key).battery_pct,60);
    assert.equal(events().length,1);
    f.db.prepare("UPDATE pdam_ws_state SET connection_generation=3 WHERE device_key=?").run(f.key);
    const forged=fakeSocket({...fresh.attachment,credential_hash:"9".repeat(64),connection_generation:3,battery_dirty:false,battery_revision:0},["pdam:device","pdam:device:"+f.key]);
    await handlePdaManagerSocketMessage(f.state,forged,JSON.stringify({type:"battery",battery_pct:5,charging:false,at:now,revision:100}));
    assert.equal(forged.attachment.battery_dirty,false);
    const forgedClose=await handlePdaManagerSocketClose(f.state,forged,1000,"",true);
    assert.equal(forgedClose.reason,"CREDENTIAL_MISMATCH");assert.equal(forgedClose.disconnecting_sent,0);
    assert.equal(Number(f.db.prepare("SELECT last_disconnected_at FROM pdam_ws_state WHERE device_key=?").get(f.key).last_disconnected_at),disconnectedAt);
    assert.equal(events().length,1);
  }finally{f.db.close();}
});

test("V2 RESULT revalidates conditions and persisted lock state controls SECURITY_LOCK",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const sent=await f.a("command-send",{device_key:f.key,command_type:"RECALL_LOAN",reason:"conditional recall",idempotency_key:"result-condition-1"});
    const id=sent.body.command.command_id;
    await f.d("commands",{});
    const ack=await f.d("command-ack",{command_id:id,stage:"ACK",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    assert.equal(ack.body.state,"ACKED");
    const wrong=await f.d("command-ack",{command_id:id,stage:"RESULT",outcome:"EXECUTED",observed_loan_session_id:"wrong-session",observed_revision:loan.body.loan_rev});
    assert.equal(wrong.status,200);assert.equal(wrong.body.state,"FAILED");assert.equal(wrong.body.error_code,"CONDITION_MISMATCH");assert.equal(wrong.body.condition_matched,false);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_device_lock WHERE device_key=? AND lock_level<>'UNLOCKED'").get(f.key).n,0);
    const sent2=await f.a("command-send",{device_key:f.key,command_type:"RECALL_LOAN",reason:"conditional recall 2",idempotency_key:"result-condition-2"});
    await f.d("commands",{});
    await f.d("command-ack",{command_id:sent2.body.command.command_id,stage:"ACK",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    const missing=await f.d("command-ack",{command_id:sent2.body.command.command_id,stage:"RESULT",outcome:"EXECUTED"});
    assert.equal(missing.status,400);assert.equal(missing.body.error,"COMMAND_CONDITION_REQUIRED");
    // Already-executed lock state in pdam_device_lock still drives KPI and SECURITY_LOCK_PRIORITY.
    f.db.prepare("INSERT INTO pdam_device_lock(device_key,lock_level,command_id,updated_at) VALUES(?,?,?,?)").run(f.key,"LIMITED_OVERLAY","33333333-3333-4333-8333-333333333333",Date.now());
    const blocked=await f.d("offline-journal",{entries:[{entry_id:"lock-j1",kind:"EXIT",sequence:1,at:Date.now(),session:loan.body.session,employee_code:"NV001"}]});
    assert.equal(blocked.status,409);assert.equal(blocked.body.error,"SECURITY_LOCK_PRIORITY");
    let fleet=await f.a("sync",{state_cursor:0});assert.equal(fleet.body.kpi_v2.locked,1);
    f.db.prepare("UPDATE pdam_device_lock SET lock_level='UNLOCKED' WHERE device_key=?").run(f.key);
    fleet=await f.a("sync",{state_cursor:0});assert.equal(fleet.body.kpi_v2.locked,0);
    const replay=await f.d("offline-journal",{entries:[{entry_id:"lock-j1",kind:"EXIT",sequence:1,at:Date.now(),session:loan.body.session,employee_code:"NV001"}]});
    assert.equal(replay.status,200);assert.equal(replay.body.applied_count,1);
  }finally{f.db.close();}
});

test("V2 RESULT enforces expected session and revision for conditional commands",async()=>{
  const f=fixture();
  try{
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const sent=await f.a("command-send",{device_key:f.key,command_type:"RECALL_LOAN",reason:"conditional recall",idempotency_key:"result-cond-1"});
    assert.equal(sent.status,200);
    const cmd=sent.body.command;
    assert.equal(cmd.expected_loan_session_id,loan.body.session);assert.equal(cmd.expected_revision,1);assert.equal(cmd.lock_mode,"NONE");
    await f.d("commands",{});
    const ack=await f.d("command-ack",{command_id:cmd.command_id,stage:"ACK",observed_loan_session_id:loan.body.session,observed_revision:1});
    assert.equal(ack.body.state,"ACKED");
    const missing=await f.d("command-ack",{command_id:cmd.command_id,stage:"RESULT",outcome:"EXECUTED"});
    assert.equal(missing.status,400);assert.equal(missing.body.error,"COMMAND_CONDITION_REQUIRED");
    assert.equal(f.db.prepare("SELECT state FROM pdam_command WHERE command_id=?").get(cmd.command_id).state,"ACKED");
    const wrongSession=await f.d("command-ack",{command_id:cmd.command_id,stage:"RESULT",outcome:"EXECUTED",observed_loan_session_id:"unexpected",observed_revision:1});
    assert.equal(wrongSession.status,200);assert.equal(wrongSession.body.state,"FAILED");assert.equal(wrongSession.body.error_code,"CONDITION_MISMATCH");
    const second=await f.a("command-send",{device_key:f.key,command_type:"RECALL_LOAN",reason:"conditional recall 2",idempotency_key:"result-cond-2"});
    const secondId=second.body.command.command_id;
    await f.d("commands",{});
    const secondAck=await f.d("command-ack",{command_id:secondId,stage:"ACK",observed_loan_session_id:loan.body.session,observed_revision:1});
    assert.equal(secondAck.body.state,"ACKED");
    const wrongRevision=await f.d("command-ack",{command_id:secondId,stage:"RESULT",outcome:"EXECUTED",observed_loan_session_id:loan.body.session,observed_revision:2});
    assert.equal(wrongRevision.status,200);assert.equal(wrongRevision.body.state,"FAILED");assert.equal(wrongRevision.body.error_code,"CONDITION_MISMATCH");
  }finally{f.db.close();}
});
test("V2 OfflineSessionJournal handover enforces one employee per PDA, canonical MNV and atomic replay",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    f.db.prepare("INSERT INTO users(employee_code,display_name,contractor_name,status,role) VALUES('NV003','Synthetic C','Test','ACTIVE','PICKER')").run();
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const targetLoan=await f.d("borrow",{employee_code:"NV003",expected_revision:0},f.other);
    assert.equal(targetLoan.status,200);
    const handover={entry_id:"limit-j1",kind:"HANDOVER",sequence:1,at:Date.now(),session:loan.body.session,employee_code:"NV001",next_employee_code:"nv003",next_session:"offline:0000000000000001"};
    const grant=await f.a("multi-device-grant",{employee_code:"NV003",max_devices:2,ttl_minutes:60,reason:"temporary second PDA"});
    assert.equal(grant.status,200);
    f.db.prepare("UPDATE pdam_multi_device_grant SET expires_at=? WHERE employee=?").run(Date.now()-1,"nv003");
    const expired=await f.d("offline-journal",{entries:[handover]});
    assert.equal(expired.status,409);assert.equal(expired.body.error,"EMPLOYEE_LIMIT_REACHED");
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session,loan.body.session);
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_offline_journal WHERE device_key=?").get(f.key).n,0);
    assert.equal((await f.a("multi-device-grant",{employee_code:"NV003",max_devices:2,ttl_minutes:60,reason:"temporary second PDA"})).status,200);
    const applied=await f.d("offline-journal",{entries:[handover]});
    assert.equal(applied.status,200);assert.equal(applied.body.applied_count,1);
    assert.equal(applied.body.entries[0].employee_code,"NV003");assert.equal(applied.body.entries[0].from_employee,"NV001");
    assert.equal(f.db.prepare("SELECT employee FROM pdam_device WHERE device_key=?").get(f.key).employee,"NV003");
    assert.equal(f.db.prepare("SELECT employee FROM pdam_device WHERE device_key=?").get(f.other).employee,"NV003");
    f.db.prepare("UPDATE pdam_multi_device_grant SET expires_at=? WHERE employee=?").run(Date.now()-1,"nv003");
    const eventsBefore=Number(f.db.prepare("SELECT count(*) n FROM pdam_events WHERE device_key=?").get(f.key).n);
    const chain=[
      {entry_id:"chain-j1",kind:"HANDOVER",sequence:2,at:Date.now(),session:handover.next_session,employee_code:"NV003",next_employee_code:"NV001",next_session:"offline:0000000000000002"},
      {entry_id:"chain-j2",kind:"HANDOVER",sequence:3,at:Date.now(),session:"offline:0000000000000002",employee_code:"NV001",next_employee_code:"NV003",next_session:"offline:0000000000000003"},
    ];
    const badChain=await f.d("offline-journal",{entries:chain});
    assert.equal(badChain.status,409);assert.equal(badChain.body.error,"EMPLOYEE_LIMIT_REACHED");
    assert.equal(f.db.prepare("SELECT employee FROM pdam_device WHERE device_key=?").get(f.key).employee,"NV003");
    assert.equal(f.db.prepare("SELECT employee FROM pdam_device WHERE device_key=?").get(f.other).employee,"NV003");
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_offline_journal WHERE device_key=? AND entry_id LIKE 'chain-%'").get(f.key).n,0);
    assert.equal(Number(f.db.prepare("SELECT count(*) n FROM pdam_events WHERE device_key=?").get(f.key).n),eventsBefore);
  }finally{f.db.close();}
});

test("V2 batch recall stays conditional and batch lock checks reapproval per device",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const recall=await f.a("batch",{operation:"recall",device_keys:[f.key,f.other],reason:"conditional recall",idempotency_key:"batch-recall-cond-1"});
    assert.equal(recall.status,200);assert.equal(recall.body.success_count,1);
    const ok=recall.body.results.find(r=>r.device_key===f.key);
    assert.equal(ok.ok,true);assert.equal(ok.command.command_type,"RECALL_LOAN");assert.equal(ok.command.lock_mode,"NONE");
    assert.equal(ok.command.expected_loan_session_id,loan.body.session);assert.equal(ok.command.expected_revision,loan.body.loan_rev);
    const idle=recall.body.results.find(r=>r.device_key===f.other);
    assert.equal(idle.ok,false);assert.equal(idle.status,409);assert.equal(idle.error,"NO_ACTIVE_LOAN");
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_reapproval WHERE device_key IN (?,?)").get(f.key,f.other).n,0);
    const device=f.db.prepare("SELECT * FROM pdam_device WHERE device_key=?").get(f.key);
    assert.equal(device.session,loan.body.session);
    const replay=await f.a("batch",{operation:"recall",device_keys:[f.key,f.other],reason:"conditional recall",idempotency_key:"batch-recall-cond-1"});
    assert.equal(replay.status,200);assert.equal(replay.body.results.find(r=>r.device_key===f.key).duplicate,true);
    const targetRev=Number(f.db.prepare("SELECT state_rev FROM pdam_device WHERE device_key=?").get(f.other).state_rev);
    assert.equal((await f.a("force-recall",{device_key:f.other,reason:"approval pending for batch lock test",expected_revision:targetRev,idempotency_key:"force-recall-batch-1"})).status,200);
    const locked=await f.a("batch",{operation:"lock",device_keys:[f.key,f.other],reason:"batch lock",lock_mode:"SECURITY_LOCK",idempotency_key:"batch-lock-reapproval-1"});
    assert.equal(locked.status,200);
    const pending=locked.body.results.find(r=>r.device_key===f.other);
    assert.equal(pending.ok,false);assert.equal(pending.status,409);assert.equal(pending.error,"PDA_REAPPROVAL_PENDING");
    assert.equal(locked.body.results.find(r=>r.device_key===f.key).error,"PERMANENT_LOCK_DISABLED");
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_command WHERE device_key=? AND command_type='SECURITY_LOCK'").get(f.other).n,0);
    const blocked=await f.a("batch",{operation:"recall",device_keys:[f.other],reason:"pending reapproval",idempotency_key:"batch-recall-pending-1"});
    assert.equal(blocked.body.results[0].error,"PDA_REAPPROVAL_PENDING");
  }finally{f.db.close();}
});

test("V2 reassign isolates its idempotency key from the generated revoke command",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const sent=await f.a("command-send",{device_key:f.key,command_type:"RECALL_LOAN",reason:"preexisting recall",idempotency_key:"reassign-ns-key-1"});
    assert.equal(sent.status,200);
    const moved=await f.a("reassign",{from_device_key:f.key,to_device_key:f.other,employee_code:"NV001",reason:"replace PDA",idempotency_key:"reassign-ns-key-1"});
    assert.equal(moved.status,200);assert.equal(moved.body.transferred,true);
    assert.equal(moved.body.command.command_type,"REASSIGN_REVOKE_LOCK");
    assert.notEqual(moved.body.command.idempotency_key,"reassign-ns-key-1");
    assert.equal(moved.body.command.idempotency_key,"reassign-revoke:reassign-ns-key-1");
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_command WHERE device_key=? AND command_type='RECALL_LOAN'").get(f.key).n,1);
  }finally{f.db.close();}
});

test("V2 reassign rejects a generated command payload conflict before mutating either device",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    for(const key of [f.key,f.other])assert.equal((await f.a("enroll",{device_key:key,credential_hash:f.hash})).status,200);
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    const now=Date.now();
    f.db.prepare("INSERT INTO pdam_command(command_id,device_key,command_type,state,actor,reason,payload_json,expected_loan_session_id,expected_revision,lock_mode,created_at,expires_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run("33333333-3333-4333-8333-333333333333",f.key,"REASSIGN_REVOKE_LOCK","QUEUED","operator-a","replace PDA",JSON.stringify({reassigned_to:f.other,new_session:"different",employee_code:"NV001",trigger:"admin-reassign"}),loan.body.session,loan.body.loan_rev,"CONDITIONAL",now,now+600000,"reassign-revoke:reassign-conflict-1");
    const events=f.db.prepare("SELECT count(*) n FROM pdam_events").get().n;
    const failed=await f.a("reassign",{from_device_key:f.key,to_device_key:f.other,employee_code:"NV001",reason:"replace PDA",idempotency_key:"reassign-conflict-1"});
    assert.equal(failed.status,409);assert.equal(failed.body.error,"IDEMPOTENCY_CONFLICT");
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_events").get().n,events);
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.key).session,loan.body.session);
    assert.equal(f.db.prepare("SELECT session FROM pdam_device WHERE device_key=?").get(f.other).session,"");
    assert.equal(f.db.prepare("SELECT count(*) n FROM pdam_idempotency").get().n,0);
  }finally{f.db.close();}
});

test("V2 PDA business actions never reconcile or mutate Reporter SSO session generation",async()=>{
  const f=fixture();
  try{
    f.db.exec("ALTER TABLE users ADD COLUMN android_session_generation INTEGER DEFAULT 0; ALTER TABLE users ADD COLUMN android_session_device_id TEXT; ALTER TABLE users ADD COLUMN android_session_started_at TEXT; ALTER TABLE users ADD COLUMN updated_at TEXT; UPDATE users SET user_id='qa-picker',firebase_uid='qa-firebase' WHERE employee_code='NV001'");
    await f.a("register");await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    const cert="e".repeat(64),app="vn.supra.sessionlinktest",scope=JSON.stringify({device_key:f.key,employee_codes:["NV001"],cert_hash:cert});
    const loan=await f.d("borrow",{employee_code:"NV001",expected_revision:0});
    assert.equal(loan.status,200);
    f.db.prepare("UPDATE pdam_device SET apps_json=? WHERE device_key=?").run(JSON.stringify([{package_name:app,cert_hash:cert,version_code:1}]),f.key);
    const base={loan_id:loan.body.session,loan_rev:loan.body.loan_rev,package_name:app,cert_hash:cert};
    const qa=(op,body={})=>f.call("device","session-link-"+op,{...base,...body},{"x-pdam-device":f.key,"x-pdam-token":"c".repeat(64),"x-pdam-session-link-qa":scope});
    const user=()=>f.db.prepare("SELECT android_session_generation AS gen,android_session_device_id AS dev FROM users WHERE user_id='qa-picker'").get();
    const linkState=()=>f.db.prepare("SELECT state FROM pdam_session_link_qa WHERE device_key=?").get(f.key).state;
    const p=await qa("prepare");assert.equal(p.status,200);
    const c=await qa("consume",{grant_id:p.body.grant_id});assert.equal(c.status,200);
    assert.equal((await qa("ack",{grant_id:p.body.grant_id,generation:c.body.generation})).status,200);
    assert.equal(user().gen,1);assert.equal(linkState(),"LINKED");
    const sync=await f.d("sync",{policy_rev:0,session_link_qa_v1:true});
    assert.equal(sync.status,200);assert.equal(sync.body.session_link_qa.state,"LINKED");
    assert.equal(user().gen,1);assert.equal(linkState(),"LINKED");
    const ret=await f.a("return",{device_key:f.key,session:loan.body.session,expected_revision:loan.body.loan_rev});
    assert.equal(ret.status,200);
    assert.equal(user().gen,1);assert.equal(user().dev,"android:pda-session-link-qa:"+f.key);assert.equal(linkState(),"LINKED");
    const ack=await f.d("return-ack",{session:loan.body.session,expected_revision:loan.body.loan_rev});
    assert.equal(ack.status,200);
    assert.equal(user().gen,1);assert.equal(user().dev,"android:pda-session-link-qa:"+f.key);assert.equal(linkState(),"LINKED");
    const next=await f.d("borrow",{employee_code:"NV001",expected_revision:ack.body.loan_rev});
    assert.equal(next.status,200);
    assert.equal(user().gen,1);assert.equal(user().dev,"android:pda-session-link-qa:"+f.key);assert.equal(linkState(),"LINKED");
    const still=await qa("status",{loan_id:next.body.session,loan_rev:next.body.loan_rev});
    assert.equal(still.status,200);assert.equal(still.body.state,"LINKED");
    assert.equal(user().gen,1);assert.equal(user().dev,"android:pda-session-link-qa:"+f.key);
    assert.equal(linkState(),"LINKED");
  }finally{f.db.close();}
});

test("Owner-published manual assets sync as read-only Manager snapshots and merge using an authenticated setup ticket",async()=>{
  const f=fixture();
  assert.equal((await f.a("register")).status,200);
  const assets=[{serial:"SYNTHETIC-A",condition_state:"SCREEN_BROKEN"},{serial:"MANUAL-C",condition_state:"INTACT"}];
  assert.equal((await f.a("publish-manual-assets",{assets:[...assets,{serial:"MANUAL-C",condition_state:"INTACT"}]})).status,400);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM pdam_manual_asset").get().n,0);
  assert.equal((await f.a("publish-manual-assets",{assets})).body.published,2);
  const first=await f.a("sync",{state_cursor:0,policy_rev:-1,delete_v1:true});
  assert.equal(first.status,200);
  const snapshots=first.body.devices;
  assert.equal(snapshots.length,2);
  const row=snapshots.find(d=>d.serial==="SYNTHETICA");
  assert.match(row.device_key,/^[a-f0-9]{64}$/);
  assert.equal(row.lifecycle,"AVAILABLE");
  assert.equal(row.broken,true);
  assert.equal(row.telemetry_v1.battery_pct,0);
  assert.equal(row.last_sync_at,0);
  assert.equal("credential_hash" in row,false);
  assert.equal(first.body.stats.total,2);
  assert.equal(first.body.stats.broken,1);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM pdam_device").get().n,0);
  assert.equal((await f.a("publish-manual-assets",{assets})).status,200);
  assert.equal((await f.a("sync",{state_cursor:first.body.state_cursor,policy_rev:0,delete_v1:true})).body.devices.length,0);
  assert.equal((await f.a("timed-lock",{device_keys:[row.device_key],minutes:15})).body.error,"MANUAL_ASSET_NOT_ENROLLED");
  assert.equal((await f.d("sync",{},row.device_key)).status,401);
  assert.equal((await f.call("setup","request",{device_key:row.device_key,device_token:"c".repeat(64)},{})).body.error,"MANUAL_ASSET_NOT_ENROLLED");
  // Serial-only discovery does not authorize access.
  f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify({serial_normalized:"SYNTHETICA",model:"TEST"}),"pda_registry:"+f.key);
  assert.equal((await f.call("setup","request",{device_key:f.key,device_token:"c".repeat(64)},{})).body.approved,false);
  const ticket="d".repeat(64),ticketHash=createHash("sha256").update(ticket).digest("hex");
  assert.equal((await f.a("setup-ticket",{serial:"SYNTHETICA",ticket_hash:ticketHash})).status,200);
  assert.equal((await f.call("setup","redeem",{ticket,device_key:f.key,credential_hash:f.hash},{})).status,200);
  const after=await f.a("sync",{state_cursor:first.body.state_cursor,policy_rev:0,delete_v1:true});
  assert.equal(after.status,200);
  assert.deepEqual(after.body.devices.find(d=>d.device_key===row.device_key),{device_key:row.device_key,state_rev:after.body.devices.find(d=>d.device_key===row.device_key).state_rev,deleted:true});
  const actual=after.body.devices.find(d=>d.device_key===f.key);
  assert.equal(actual.serial,"SYNTHETICA");
  assert.equal(actual.broken,true);
  assert.equal(actual.model,"TEST");
  assert.equal(after.body.stats.total,2);
  assert.equal((await f.a("pending-devices")).body.pending.length,0);
  assert.equal((await f.a("publish-manual-assets",{assets})).body.error,"SERIAL_ALREADY_ENROLLED");
});

test("V2 batch, reassign, lock and offline journal routes reject active and retired manual-asset projection keys",async()=>{
  const f=fixture();
  try{
    assert.equal((await f.a("register")).status,200);
    assert.equal((await f.a("publish-manual-assets",{assets:[{serial:"SYNTHETIC-A",condition_state:"INTACT"}]})).body.published,1);
    const snap=await f.a("sync",{state_cursor:0,policy_rev:-1,delete_v1:true});
    const row=snap.body.devices.find(d=>d.serial==="SYNTHETICA");
    const key=row.device_key;
    assert.match(key,/^[a-f0-9]{64}$/);
    const blocked=async(operation,body)=>{
      const res=await f.a(operation,body);
      assert.equal(res.status,409,operation);
      assert.equal(res.body.error,"MANUAL_ASSET_NOT_ENROLLED",operation);
    };
    const guard=async()=>{
      await blocked("batch",{operation:"lock",device_keys:[key]});
      await blocked("command-send",{device_key:key,command_type:"LOCK_DEVICE",reason:"projection guard",idempotency_key:"v2-projection-command-1"});
      await blocked("reassign",{from_device_key:f.key,to_device_key:key,employee_code:"NV001",reason:"projection guard",idempotency_key:"v2-projection-reassign-1"});
      await blocked("reassign",{from_device_key:key,to_device_key:f.other,employee_code:"NV001",reason:"projection guard",idempotency_key:"v2-projection-reassign-2"});
      await blocked("timed-lock",{device_keys:[key],minutes:15});
      await blocked("timed-lock",{device_keys:[key],minutes:0});
      await blocked("offline-journal",{device_key:key});
      await blocked("offline-journal-resolve",{device_key:key,entry_id:"journal-entry-1"});
    };
    await guard();
    f.db.prepare("UPDATE app_config SET value_json=? WHERE key=?").run(JSON.stringify({serial_normalized:"SYNTHETICA",model:"TEST"}),"pda_registry:"+f.key);
    const ticket="d".repeat(64),ticketHash=createHash("sha256").update(ticket).digest("hex");
    assert.equal((await f.a("setup-ticket",{serial:"SYNTHETICA",ticket_hash:ticketHash})).status,200);
    assert.equal((await f.call("setup","redeem",{ticket,device_key:f.key,credential_hash:f.hash},{})).status,200);
    assert.equal(f.db.prepare("SELECT retired FROM pdam_manual_projection WHERE snapshot_key=?").get(key).retired,1);
    await guard();
  }finally{f.db.close();}
});

test("idle damaged enrolled PDA projects repair status and refreshes a legacy Manager cache exactly once",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    const first=await f.a("sync",{state_cursor:0,delete_v1:true});
    const initial=first.body.devices.find(d=>d.device_key===f.key);
    const changed=await f.a("condition-review",{device_key:f.key,condition_state:"DAMAGED",expected_revision:initial.state_rev,reason:"Physical condition correction"});
    assert.equal(changed.status,200);
    const after=await f.a("sync",{state_cursor:first.body.state_cursor,delete_v1:true});
    const damaged=after.body.devices.find(d=>d.device_key===f.key);
    assert.equal(damaged.lifecycle,"PENDING_REPAIR");assert.equal(damaged.damaged,true);
    assert.equal(after.body.stats.available,0);assert.equal(after.body.stats.damaged,1);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM pdam_repair_intent").get().n,0);
    // Simulate a legacy Worker cache and a new DO activation.
    f.db.exec("DELETE FROM pdam_damaged_lifecycle_migration");
    const wake=async()=>{const newState={storage:f.state.storage};const out=await handlePdaManagerRelay(newState,new Request("https://inventory-core.internal/pda-manager/v1/admin/sync",{method:"POST",headers:{"content-type":"application/json","x-pdam-actor":"operator-a"},body:JSON.stringify({client_id:f.admin1,state_cursor:after.body.state_cursor,delete_v1:true})}));return out.json();};
    const refreshed=await wake();
    assert.equal(refreshed.devices.length,1);assert.equal(refreshed.devices[0].device_key,f.key);
    assert.equal(refreshed.devices[0].lifecycle,"PENDING_REPAIR");assert.ok(refreshed.devices[0].state_rev>damaged.state_rev);
    const repeated=await wake();assert.equal(repeated.devices[0].state_rev,refreshed.devices[0].state_rev);
    const recovered=await f.a("condition-review",{device_key:f.key,condition_state:"INTACT",expected_revision:refreshed.devices[0].state_rev,reason:"Physical repair completed"});
    assert.equal(recovered.status,200);
    const final=await f.a("sync",{state_cursor:refreshed.state_cursor,delete_v1:true});
    assert.equal(final.body.devices.find(d=>d.device_key===f.key).lifecycle,"AVAILABLE");
    assert.equal(final.body.stats.available,1);
  }finally{f.db.close();}
});

test("PACK3 A: explicit empty observed_loan_session_id settles stale SENT/ACKED commands at rev 26 instead of 400 loop while missing/invalid fields still return 400",async()=>{
  const f=fixture();
  try{
    await f.a("register");
    await f.a("enroll",{device_key:f.key,credential_hash:f.hash});
    // Advance device to rev=26 idle with a stale SENT command expecting an older session X (rev 25)
    const oldSession="synthetic-session-x";
    f.db.prepare("UPDATE pdam_device SET loan_rev=26,session='',employee='',full_name='',contractor='' WHERE device_key=?").run(f.key);
    const staleSentId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const staleAckedId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const staleResultId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
    const now=Date.now();
    const insertCmd=(id,type,state)=>f.db.prepare(
      "INSERT INTO pdam_command(command_id,device_key,command_type,state,actor,reason,payload_json,expected_loan_session_id,expected_revision,lock_mode,created_at,expires_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(id,f.key,type,state,"operator-a","stale test","{}",oldSession,25,"NONE",now-60_000,now+3600_000,"pack3-"+id);
    insertCmd(staleSentId,"RECALL_LOAN","SENT");
    insertCmd(staleAckedId,"RECALL_LOAN","ACKED");
    insertCmd(staleResultId,"REASSIGN_REVOKE_LOCK","ACKED");

    // 1. Missing observed_loan_session_id (omitted) or invalid revision MUST still return 400 COMMAND_CONDITION_REQUIRED
    const missingSession=await f.d("command-ack",{command_id:staleSentId,stage:"ACK",observed_revision:26});
    assert.equal(missingSession.status,400);assert.equal(missingSession.body.error,"COMMAND_CONDITION_REQUIRED");
    const nullSession=await f.d("command-ack",{command_id:staleSentId,stage:"ACK",observed_loan_session_id:null,observed_revision:26});
    assert.equal(nullSession.status,400);assert.equal(nullSession.body.error,"COMMAND_CONDITION_REQUIRED");
    const negRev=await f.d("command-ack",{command_id:staleSentId,stage:"ACK",observed_loan_session_id:"",observed_revision:-1});
    assert.equal(negRev.status,400);assert.equal(negRev.body.error,"COMMAND_CONDITION_REQUIRED");
    const strRev=await f.d("command-ack",{command_id:staleSentId,stage:"ACK",observed_loan_session_id:"",observed_revision:"26"});
    assert.equal(strRev.status,400);assert.equal(strRev.body.error,"COMMAND_CONDITION_REQUIRED");

    // 2. Explicit empty observed_loan_session_id="" with valid revision=26 is a valid observation (idle PDA):
    //    must settle SENT, ACKED (retry ACK), and ACKED (RESULT) as 200 FAILED / CONDITION_MISMATCH
    const ackSent=await f.d("command-ack",{command_id:staleSentId,stage:"ACK",observed_loan_session_id:"",observed_revision:26});
    assert.equal(ackSent.status,200);assert.equal(ackSent.body.state,"FAILED");assert.equal(ackSent.body.error_code,"CONDITION_MISMATCH");
    assert.equal(ackSent.body.condition_matched,false);assert.equal(ackSent.body.execute_allowed,false);

    const ackRetry=await f.d("command-ack",{command_id:staleAckedId,stage:"ACK",observed_loan_session_id:"",observed_revision:26});
    assert.equal(ackRetry.status,200);assert.equal(ackRetry.body.state,"FAILED");assert.equal(ackRetry.body.error_code,"CONDITION_MISMATCH");
    assert.equal(ackRetry.body.condition_matched,false);assert.equal(ackRetry.body.execute_allowed,false);

    const resAcked=await f.d("command-ack",{command_id:staleResultId,stage:"RESULT",outcome:"EXECUTED",lock_level:"FULL_DO",observed_loan_session_id:"",observed_revision:26});
    assert.equal(resAcked.status,200);assert.equal(resAcked.body.state,"FAILED");assert.equal(resAcked.body.error_code,"CONDITION_MISMATCH");
    assert.equal(resAcked.body.condition_matched,false);

    // 3. Subsequent sync has no stuck commands and valid borrow at expected_revision=26 succeeds once
    const synced=await f.d("sync",{policy_rev:-1,launcher_version:"0.4.16"});
    assert.equal(synced.status,200);assert.equal((synced.body.commands||[]).length,0);
    const borrowed=await f.d("borrow",{employee_code:"NV001",expected_revision:26});
    assert.equal(borrowed.status,200);assert.equal(borrowed.body.loan_rev,27);assert.ok(borrowed.body.session);

    // 4. Stale command for old session X while active session Y exists must mismatch without affecting Y
    const staleWhileY="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4";
    insertCmd(staleWhileY,"RECALL_LOAN","SENT");
    const mismatchY=await f.d("command-ack",{command_id:staleWhileY,stage:"ACK",observed_loan_session_id:borrowed.body.session,observed_revision:27});
    assert.equal(mismatchY.status,200);assert.equal(mismatchY.body.state,"FAILED");assert.equal(mismatchY.body.error_code,"CONDITION_MISMATCH");
    const afterY=await f.d("sync",{policy_rev:-1,launcher_version:"0.4.16"});
    assert.equal(afterY.body.session,borrowed.body.session);assert.equal(afterY.body.loan_rev,27);
  }finally{f.db.close();}
});

test("notice-send/revoke assign strictly unique increasing state_rev per device and init self-heals legacy duplicates",async()=>{
  const f=fixture();
  try{
    const keyC="c".repeat(64),keyDel="d".repeat(64);
    f.db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:"+keyC,JSON.stringify({serial_normalized:"SYNTHETIC-c",model:"TEST"}));
    assert.equal((await f.a("register")).status,200);
    assert.equal((await f.a("enroll",{device_key:f.key,credential_hash:f.hash})).status,200);
    assert.equal((await f.a("enroll",{device_key:f.other,credential_hash:f.hash})).status,200);
    assert.equal((await f.a("enroll",{device_key:keyC,credential_hash:f.hash})).status,200);

    const assertStrictlyIncreasing=(devices,cursor)=>{
      let prev=cursor;
      for(const d of devices){
        assert.equal(typeof d.state_rev,"number");
        assert.ok(d.state_rev>prev,`expected state_rev ${d.state_rev} > ${prev} for ${d.device_key}`);
        prev=d.state_rev;
      }
      return prev;
    };

    const s0=await f.a("sync",{state_cursor:0,policy_rev:-1,delete_v1:true});
    assert.equal(s0.status,200);
    let cursor=assertStrictlyIncreasing(s0.body.devices,0);

    const mid="11111111-1111-4111-8111-111111111199";
    assert.equal((await f.a("notice-send",{message_id:mid,text:"Multi-device notice",device_keys:[f.key,f.other,keyC],ttl_minutes:30})).status,200);
    const sSend=await f.a("sync",{state_cursor:cursor,policy_rev:s0.body.policy_rev,delete_v1:true});
    assert.equal(sSend.status,200);
    assert.equal(sSend.body.devices.length,3);
    cursor=assertStrictlyIncreasing(sSend.body.devices,cursor);

    assert.equal((await f.a("notice-revoke",{message_id:mid,reason:"Multi-device revoke"})).status,200);
    const sRev=await f.a("sync",{state_cursor:cursor,policy_rev:sSend.body.policy_rev,delete_v1:true});
    assert.equal(sRev.status,200);
    assert.equal(sRev.body.devices.length,3);
    cursor=assertStrictlyIncreasing(sRev.body.devices,cursor);

    // Simulate pre-fix production corruption: 3 live devices + 1 deleted tombstone sharing the same state_rev.
    const dupRev=cursor+1;
    f.db.prepare("UPDATE pdam_meta SET state_rev=? WHERE id=1").run(dupRev);
    f.db.prepare("UPDATE pdam_device SET state_rev=? WHERE device_key IN (?,?,?)").run(dupRev,f.key,f.other,keyC);
    f.db.prepare("INSERT INTO pdam_device_deleted(device_key,state_rev,session_revision) VALUES(?,?,1)").run(keyDel,dupRev);

    // Cold-boot a fresh DurableObjectState wrapper sharing the same SQLite DB.
    const freshState={getWebSockets:()=>[],storage:f.state.storage};
    const rHeal=await handlePdaManagerRelay(
      freshState,
      new Request("https://inventory-core.internal/pda-manager/v1/admin/sync",{
        method:"POST",
        headers:{"content-type":"application/json","x-pdam-actor":"operator-a"},
        body:JSON.stringify({client_id:f.admin1,state_cursor:cursor,policy_rev:sRev.body.policy_rev,delete_v1:true}),
      }),
    );
    assert.equal(rHeal.status,200);
    const healed=await rHeal.json();
    assert.equal(healed.devices.length,4);
    const healedCursor=assertStrictlyIncreasing(healed.devices,cursor);
    assert.equal(healed.state_cursor,healedCursor);
    assert.ok(healed.state_cursor>=dupRev+3);
  }finally{f.db.close();}
});
