import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { decodeVpsTotpSecret, vpsTotpAt, matchVpsTotp, retryVpsOtpMail } from "../service/src/vps-totp.ts";
import { consumeVpsTotp } from "../service/src/privileged-auth-core.ts";
const read=(name)=>readFileSync(new URL("../"+name,import.meta.url),"utf8");
const sample=decodeVpsTotpSecret("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"); // RFC public test vector
test("RFC 6238 test vector, correct and adjacent clock steps, malformed secret and wrong code",async()=>{
  assert.equal(sample.length,20);
  assert.equal(await vpsTotpAt(sample,1),"287082");
  assert.equal(await matchVpsTotp(sample,"287082",59000),1);
  assert.equal(await matchVpsTotp(sample,"287082",60000),1);
  assert.equal(await matchVpsTotp(sample,"287082",90000),null);
  assert.equal(await matchVpsTotp(sample,"00000000",59000),null);
  for(const value of ["","12345678","AAAA",undefined])assert.equal(decodeVpsTotpSecret(value),null);
});
test("atomic one-use decision and five-attempt lockout including replay",()=>{
  let now=59000,r=consumeVpsTotp(null,1,now);
  assert.equal(r.valid,true);
  r=consumeVpsTotp(r.state,1,now);
  assert.equal(r.valid,false);
  for(let i=0;i<4;i++)r=consumeVpsTotp(r.state,null,now);
  assert.equal(r.retry_after_seconds,300);
  assert.equal(consumeVpsTotp(r.state,2,60000).valid,false);
  assert.equal(consumeVpsTotp(r.state,12,360000).valid,true);
});
test("retry only transient mail errors and preserve the one stored challenge",()=>{
  assert.equal(retryVpsOtpMail(new TypeError("network")),true);
  assert.equal(retryVpsOtpMail(new Error("GOOGLE_MAIL_SEND_FAILED_HTTP_503")),true);
  assert.equal(retryVpsOtpMail(new Error("PROJECT_MAIL_SEND_FAILED_PROVIDER_ERROR")),true);
  assert.equal(retryVpsOtpMail(new Error("GOOGLE_MAIL_PROVIDER_RATE_LIMIT")),false);
  assert.equal(retryVpsOtpMail(new Error("PROJECT_MAIL_SERVICE_NOT_READY")),false);
  assert.equal(retryVpsOtpMail(new Error("GOOGLE_MAIL_AUTH_FAILED")),false);
  const auth=read("service/src/privileged-auth.ts"),worker=read("service/src/index.ts"),core=read("service/src/privileged-auth-core.ts");
  const region=auth.slice(auth.indexOf("export async function sendPrivilegedOneTimeCode"),auth.indexOf("export async function verifyPrivilegedProof"));
  assert.equal((region.match(/issueCodeState\(/g)||[]).length,1);
  assert.match(region,/await deliver\(\);/);
  assert.match(region,/retryVpsOtpMail\(error\)/);
  assert.match(region,/stored.correlation_id/);
  assert.match(core,/current.correlation_id/);
  assert.match(worker,/next_code_sent:verified.next_code_sent/);
  assert.match(worker,/privilegedAgentLogin[\s\S]*?verifyPrivilegedAgentProof\(env, user, proof\)/);
  assert.match(worker,/privilegedAgentReauth[\s\S]*?verifyPrivilegedAgentProof\(env, user, String\(body.proof \|\| ""\)\)/);
  assert.match(auth,/privilegedLoginName\(user\) !== "vps" && isEmergencyPrivilegedProof/);
  assert.match(core,/consumeVpsTotp\(previous/);
});

test("actual Worker/Core adapter: correct VPS TOTP consumes one step, other users denied, no secret configured fails closed",async()=>{
  const require=createRequire(new URL("../service/package.json",import.meta.url));
  const esbuild=require("esbuild");
  const bundled=await esbuild.build({
    stdin:{contents:'export * from "./privileged-auth"; export * from "./privileged-auth-core";',
      resolveDir:fileURLToPath(new URL("../service/src/",import.meta.url))},
    bundle:true,write:false,platform:"node",format:"esm"
  });
  const mod=await import("data:text/javascript;base64,"+Buffer.from(bundled.outputFiles[0].text).toString("base64"));
  const kv=new Map();
  const state={storage:{sql:{exec(sql,...params){
    if(sql.startsWith("SELECT")) return {toArray:()=>kv.has(params[0])?[{key:params[0],value_json:kv.get(params[0])}]:[]};
    if(sql.startsWith("INSERT")) {kv.set(params[0],params[1]);return {toArray:()=>[]};}
    if(sql.startsWith("DELETE")) {kv.delete(params[0]);return {toArray:()=>[]};}
    throw new Error("unexpected SQL");
  }}}};
  const env={VPS_TOTP_SECRET:"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
    INVENTORY_CORE:{idFromName:()=>1,get:()=>({fetch:(url,init)=>mod.handlePrivilegedAuthCoreRequest(state,new Request(url,init))})}};
  const user={user_id:"test-vps",employee_code:"vps",role:"ADMIN",base_role:"ADMIN",status:"ACTIVE"};
  const realTime=Date.now;
  Date.now=()=>59000;
  try{
    assert.equal((await mod.verifyPrivilegedAgentProof(env,user,"287082")).mode,"TOTP");
    assert.equal((await mod.verifyPrivilegedAgentProof(env,user,"287082")).valid,false);
    assert.equal((await mod.verifyPrivilegedAgentProof({...env,VPS_TOTP_SECRET:undefined},user,"287082")).valid,false);
    assert.equal((await mod.verifyPrivilegedAgentProof(env,{...user,role:"PICKER"},"287082")).valid,false);
    assert.equal((await mod.verifyPrivilegedAgentProof(env,{...user,status:"DISABLED"},"287082")).valid,false);
    assert.equal((await mod.verifyPrivilegedAgentProof(env,{...user,user_id:"test-staff",employee_code:"staff"},"287082")).valid,false);
    assert.equal((await mod.verifyPrivilegedProof(env,user,"287082",true)).valid,false);
    assert.equal(kv.size,1);
    assert.ok([...kv.values()].every(v=>!v.includes("287082")&&!v.includes(env.VPS_TOTP_SECRET)));
  }finally{Date.now=realTime;}
});
