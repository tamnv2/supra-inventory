import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import vm from "node:vm";
const fromService=createRequire(new URL("../service/package.json",import.meta.url));
const ts=fromService("typescript");
const source=p=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const pair=generateKeyPairSync("rsa",{modulusLength:2048});
const privatePem=pair.privateKey.export({type:"pkcs8",format:"pem"});
const sa=JSON.stringify({client_email:"test-signer@example.invalid",private_key:privatePem});
const publicJwk={...pair.publicKey.export({format:"jwk"}),kid:"test-key",alg:"RS256",use:"sig"};
const tokenIssuer="https://securetoken.google.com/demo-lite";
const b64=v=>Buffer.from(JSON.stringify(v)).toString("base64url");
async function fakeId(claims) {
  const now=Math.floor(Date.now()/1000);
  const p=b64({iss:tokenIssuer,aud:"demo-lite",sub:"admin:test",iat:now,exp:now+3600,...claims});
  const h=b64({alg:"RS256",kid:"test-key"});
  const key=await crypto.subtle.importKey("pkcs8",Buffer.from(privatePem.replace(/-----[^-]+-----|\s/g,""),"base64"),{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"]);
  const sig=await crypto.subtle.sign("RSASSA-PKCS1-v1_5",key,new TextEncoder().encode(h+"."+p));
  return h+"."+p+"."+Buffer.from(sig).toString("base64url");
}
function harness() {
  let stored=null, seq=0, failCas=false;
  const writes=[],streams=[];
  const modules={};
  const http=async (url,init={})=>{
    const u=new URL(url);
    if(u.hostname==="www.googleapis.com")return Response.json({keys:[publicJwk]},{headers:{"cache-control":"max-age=3600"}});
    assert.equal(u.hostname,"firestore.googleapis.com");
    assert.match(u.pathname,/\/relay_poc_agent_sessions\/admin%3Atest$/);
    const method=init.method||"GET";
    if(method==="GET")return stored?Response.json(stored):new Response(null,{status:404});
    writes.push({method,query:new URLSearchParams(u.search)});
    if(failCas){failCas=false;return new Response(null,{status:412});}
    if(u.searchParams.has("currentDocument.exists")?!!stored:u.searchParams.get("currentDocument.updateTime")!==stored?.updateTime)return new Response(null,{status:412});
    if(method==="PATCH"){
      const body=JSON.parse(init.body);
      assert.deepEqual(Object.keys(body.fields).sort(),["agent_admin_user_id","agent_instance_id","claimed_at_ms","firebase_uid","machine"]);
      stored={...body,updateTime:new Date(Date.now()+ ++seq).toISOString()};
      return Response.json(stored);
    }
    assert.equal(method,"DELETE");
    stored=null;
    return Response.json({});
  };
  function load(name) {
    if(modules[name])return modules[name];
    if(name==="./hr-source")return {getServiceAccountAccessToken:async()=>({accessToken:"test-provider-access"})};
    if(name==="./notifications-core")return {};
    const out={};modules[name]=out;
    const compiled=ts.transpileModule(source("service/src/"+name.slice(2)+".ts"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    vm.runInNewContext(compiled,{exports:out,require:load,crypto:globalThis.crypto,TextEncoder,TextDecoder,Uint8Array,ArrayBuffer,atob,btoa,URL,URLSearchParams,Request,Response,Headers,Date,fetch:http,console});
    return out;
  }
  const auth=load("./auth"),api=load("./d173-agent-lite-auth");
  const user={user_id:"admin:test",firebase_uid:"admin:test",employee_code:"test",display_name:"Test User",role:"ADMIN",base_role:"ADMIN",status:"ACTIVE",firebase_agent_ready:1,password_changed_at:"2026-12-11"};
  let exchangeMode="normal";
  const deps={
    getByUsername:async u=>u==="test"?user:null,
    getByUid:async u=>u===user.firebase_uid?user:null,
    verifyProof:async (_u,p)=>p==="test-proof",
    rosterStream:async(actor,expiresAtMs)=>{streams.push({instance:actor.instance,expiresAtMs});return Response.json({status:"OK"});},
    exchange:async custom=>{
      const payload=JSON.parse(Buffer.from(custom.split(".")[1],"base64url").toString());
      assert.equal(payload.uid,user.firebase_uid);
      const claims=payload.claims;
      assert.equal(claims.app_role,"AGENT_LITE");assert.equal(claims.app_base_role,"AGENT_LITE");
      assert.equal(claims.app_session_channel,"AGENT_LITE");
      return {id_token:await fakeId(exchangeMode==="normal"?claims:{...claims,app_role:"ADMIN"}),refresh_token:"NOT_FOR_CLIENT",expires_in:3600};
    },
  };
  const env={APP_ENV:"beta",FIREBASE_PROJECT_ID:"demo-lite",FIREBASE_WEB_API_KEY:"test",GOOGLE_RUNTIME_SA_JSON:sa};
  const call=async (path,body,token,method="POST")=>{
    const req=new Request("https://example.invalid/api/agent-lite/session/"+path,{method,headers:token?{authorization:"Bearer "+token}:{},...(method==="GET"?{}:{body:JSON.stringify(body)})});
    const res=await api.handleAgentLiteAuth(req,env,deps);
    return {status:res.status,body:await res.json()};
  };
  const login=()=>call("login",{username:"test",password:"test-proof",machine:"Test PC",force:true});
  const stream=async(token,upgrade=true)=>api.handleAgentLiteAuth(new Request("https://example.invalid/api/agent-lite/relay/roster-stream",{headers:{...(token?{authorization:"Bearer "+token}:{}),...(upgrade?{Upgrade:"websocket"}:{})}}),env,deps);
  return {auth,env,user,call,login,writes,stream,streams,get stored(){return stored},set failCas(v){failCas=v},set exchangeMode(v){exchangeMode=v}};
}
test("signed renewal grant: correct purpose, expiry, tamper, wrong audience and key",async()=>{
  const h=harness(),now=Math.floor(Date.now()/1000);
  const g={purpose:"renewal",uid:"admin:test",userId:"admin:test",role:"ADMIN",instance:"lite-"+"ab".repeat(16),passwordStamp:"2026-12-11",machine:""};
  const token=await h.auth.signAgentLiteGrant(sa,g,now);
  assert.equal((await h.auth.verifyAgentLiteGrant(sa,token,"renewal",now)).instance,g.instance);
  await assert.rejects(h.auth.verifyAgentLiteGrant(sa,token,"takeover",now));
  await assert.rejects(h.auth.verifyAgentLiteGrant(sa,token,"renewal",now+7*86400));
  const parts=token.split(".");parts[1]=b64({...JSON.parse(Buffer.from(parts[1],"base64url")),aud:"wrong"});
  await assert.rejects(h.auth.verifyAgentLiteGrant(sa,parts.join("."),"renewal",now));
  const other=generateKeyPairSync("rsa",{modulusLength:2048});
  await assert.rejects(h.auth.verifyAgentLiteGrant(JSON.stringify({client_email:"test-signer@example.invalid",private_key:other.privateKey.export({type:"pkcs8",format:"pem"})}),token,"renewal",now));
});
test("login, explicit takeover, stale bearer/renewal, fresh proof logout and session CAS",async()=>{
  const h=harness();
  assert.equal((await h.call("login",{username:"test",password:"wrong",machine:"PC"})).status,401);
  assert.equal(h.writes.length,0);
  const first=await h.login();assert.equal(first.status,200);
  assert.equal(first.body.session_channel,"AGENT_LITE");
  assert.equal(first.body.refresh_token,undefined);
  assert.equal(first.body.firebase_custom_token,undefined);
  assert.match(first.body.agent_instance_id,/^lite-[a-f0-9]{32}$/);
  assert.equal(h.writes[0].query.get("currentDocument.exists"),"false");
  assert.equal((await h.call("status",null,first.body.id_token,"GET")).status,200);
  const conflict=await h.login();assert.equal(conflict.status,409);assert.equal(h.writes.length,1);
  const next=await h.call("takeover",{takeover_grant:conflict.body.takeover_grant});assert.equal(next.status,200);
  assert.notEqual(next.body.agent_instance_id,first.body.agent_instance_id);
  assert.ok(h.writes[1].query.has("currentDocument.updateTime"));
  assert.equal((await h.call("takeover",{takeover_grant:conflict.body.takeover_grant})).status,401);
  assert.equal((await h.call("status",null,first.body.id_token,"GET")).status,401);
  assert.equal((await h.call("renew",{renewal_grant:first.body.renewal_grant})).status,401);
  const renewed=await h.call("renew",{renewal_grant:next.body.renewal_grant});
  assert.equal(renewed.status,200);assert.equal(renewed.body.agent_instance_id,next.body.agent_instance_id);
  assert.equal(h.writes.length,2);
  assert.equal((await h.call("logout",{proof:"wrong"},next.body.id_token)).status,403);
  assert.equal((await h.call("logout",{proof:"test-proof"},first.body.id_token)).status,401);
  assert.equal((await h.call("logout",{proof:"test-proof"},next.body.id_token)).status,200);
  assert.equal(h.stored,null);
  assert.equal((await h.call("renew",{renewal_grant:renewed.body.renewal_grant})).status,401);
});
test("reject mis-scoped exchanged token, legacy bearer, disabled role and lost CAS",async()=>{
  const h=harness();
  h.exchangeMode="bad";assert.equal((await h.login()).status,503);assert.equal(h.writes.length,0);
  h.exchangeMode="normal";h.failCas=true;assert.equal((await h.login()).status,409);assert.equal(h.stored,null);
  const first=await h.login();assert.equal(first.status,200);
  const legacy=await fakeId({app_role:"ADMIN",app_base_role:"ADMIN",app_session_channel:"AGENT"});
  assert.equal((await h.call("status",null,legacy,"GET")).status,403);
  h.user.password_changed_at="2026-12-12";
  assert.equal((await h.call("renew",{renewal_grant:first.body.renewal_grant})).status,403);
  assert.equal((await h.call("status",null,first.body.id_token,"GET")).status,403);
  h.user.status="DISABLED";
  assert.equal((await h.call("status",null,first.body.id_token,"GET")).status,403);
  assert.equal((await h.login()).status,401);
});
test("technical Stable environment and old auth endpoints remain outside Lite authority",async()=>{
  const h=harness();h.env.APP_ENV="stable";assert.equal((await h.login()).status,404);assert.equal(h.writes.length,0);
  const worker=source("service/src/index.ts"),core=source("service/src/core.ts");
  assert.match(worker,/identity\.sessionChannel !== "" && identity\.sessionChannel !== "AGENT"/);
  assert.match(core,/channel !== "" && channel !== "AGENT"/);
  assert.match(worker,/requested === "AGENT_LITE".*LITE_AUTH_ENDPOINT_REQUIRED/);
  assert.match(worker,/handleAgentLiteAuth\(request, env/);
  for(const file of ["service/src/business-api.ts","service/src/read-api.ts"]){
    assert.match(source(file),/if \(identity\.sessionChannel === "AGENT_LITE"\) throw json\(\{ error: "LITE_SESSION_SCOPE_FORBIDDEN" \}, 403\)/);
  }
});

test("signed Lite markers cannot fall back to legacy channel-less Agent access",async()=>{
  const h=harness();
  for(const channel of ["","AGENT","WEB","ANDROID","UNKNOWN"]){
    const token=await fakeId({app_role:"AGENT_LITE",app_base_role:"AGENT_LITE",app_session_channel:channel,
      lite_agent_instance_id:"lite-"+"ab".repeat(16),lite_operator_role:"ADMIN",lite_password_stamp:"2026-12-11"});
    await assert.rejects(h.auth.verifyFirebaseIdToken(token,"demo-lite"));
  }
  const old=await fakeId({app_role:"ADMIN",app_base_role:"ADMIN"});
  assert.equal((await h.auth.verifyFirebaseIdToken(old,"demo-lite")).sessionChannel,"");
});

test("roster stream admission requires signed current Lite claim and upgrade",async()=>{
 const h=harness(),first=await h.login();
 assert.equal((await h.stream(null)).status,401);
 assert.equal((await h.stream(first.body.id_token,false)).status,426);
 assert.equal((await h.stream(first.body.id_token)).status,200);
 assert.equal(h.streams.length,1);assert.equal(h.streams[0].instance,first.body.agent_instance_id);
 assert.ok(h.streams[0].expiresAtMs>Date.now());
 const conflict=await h.login(),next=await h.call("takeover",{takeover_grant:conflict.body.takeover_grant});
 assert.equal((await h.stream(first.body.id_token)).status,401);
 assert.equal((await h.stream(next.body.id_token)).status,200);
 h.user.status="DISABLED";assert.equal((await h.stream(next.body.id_token)).status,403);assert.equal(h.streams.length,2);
});
