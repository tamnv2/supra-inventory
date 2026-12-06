// Read-only live smoke. Never log response body or bearer key.
import assert from "node:assert/strict";
const key=process.env.PICKFACE_KEY||"";
assert.match(key,/^pfd1291_[a-f0-9]{64}$/);
const origin="https://inventory.supra.cc.cd";
const path="/api/integrations/pickface1291/v1/sku-master";
const get=(suffix,auth=true,method="GET")=>fetch(origin+path+suffix,{
 method,headers:auth?{Authorization:"Bearer "+key}:{},redirect:"error",signal:AbortSignal.timeout(20000)});
try{
 const health=await fetch(origin+"/health",{redirect:"error",signal:AbortSignal.timeout(20000)});
 const h=await health.json();
 assert.ok(health.ok&&h.source_commit===process.env.GITHUB_SHA&&h.environment==="beta"&&h.storage?.ok===true,"exact health");
 assert.equal((await get("/info",false)).status,401);
 assert.equal((await get("/info",true,"POST")).status,405);
 const r=await get("/info");assert.equal(r.status,200);const info=await r.json();
 assert.equal(info.source,"D173_SKU_MASTER");assert.ok(Number.isInteger(info.count)&&info.count>0);
 assert.ok(info.last_full_day);assert.ok(info.last_agent_success_at);
 let after="",seen=new Set();
 for(let page=0;page<100;page++){
  const q=new URLSearchParams({version:info.version,after,limit:"1000"});
  const r=await get("/catalog?"+q);assert.equal(r.status,200);const p=await r.json();
  assert.equal(p.version,info.version);assert.equal(p.count,info.count);
  for(const x of p.items){assert.ok(typeof x.sku==="string"&&typeof x.product_name==="string"&&!seen.has(x.sku));assert.equal(x.base_units,null);seen.add(x.sku);}
  if(p.next_after===null)break;assert.ok(p.next_after>after);after=p.next_after;
 }
 const final=await (await get("/info")).json();
 assert.equal(final.version,info.version);assert.equal(final.count,info.count);assert.equal(seen.size,info.count);
 console.log("D173_E298_AUTH_DENIAL_METHOD_ISOLATION_AND_FULL_CATALOG_READBACK_PASS");
}catch{console.error("D173_E298_PRODUCTION_READBACK_FAIL (no response data logged)");process.exitCode=1;}
