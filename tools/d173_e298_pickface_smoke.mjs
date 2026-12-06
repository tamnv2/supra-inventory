// Protected read-only production smoke. Never log response bodies or bearer keys.
// Transport phase runs before Agent OTA; final phase requires every active SKU to have verified units.
import assert from "node:assert/strict";
const key=process.env.PICKFACE_KEY||"";
const transportOnly=process.argv.includes("--transport-only");
const waitForCoverage=process.argv.includes("--wait-for-coverage");
const origin="https://inventory.supra.cc.cd";
const path="/api/integrations/pickface1291/v1/sku-master";
const get=(suffix,auth=key,method="GET")=>fetch(origin+path+suffix,{
 method,headers:auth?{Authorization:"Bearer "+auth}:{},redirect:"error",signal:AbortSignal.timeout(20000)});
async function info(){
 const r=await get("/info");assert.equal(r.status,200);
 const i=await r.json();
 assert.equal(i.source,"D173_SKU_MASTER");
 assert.ok(Number.isInteger(i.count)&&i.count>0);
 assert.ok(i.last_full_day&&i.last_agent_success_at);
 assert.ok(Number.isInteger(i.base_units_count)&&i.base_units_count>=0&&i.base_units_count<=i.count);
 assert.equal(i.base_units_missing_count,i.count-i.base_units_count);
 assert.equal(i.base_units_available,i.base_units_count===i.count);
 return i;
}
try{
 if(!/^pfd1291_[a-f0-9]{64}$/.test(key))throw new Error("PRIVATE_KEY_FORMAT");
 const health=await fetch(origin+"/health",{redirect:"error",signal:AbortSignal.timeout(20000)});
 const h=await health.json();
 assert.ok(health.ok&&h.source_commit===process.env.GITHUB_SHA&&h.environment==="beta"&&h.storage?.ok===true);
 assert.equal((await get("/info","")).status,401);
 const wrong="pfd1291_"+(key.endsWith("a")?"b":"a").repeat(64);
 assert.equal((await get("/info",wrong)).status,401);
 assert.equal((await get("/info",key,"POST")).status,405);
 let initial=await info();
 if(waitForCoverage){
  for(let i=0;i<12&&(!initial.base_units_available||!initial.day_ready);i++){
   await new Promise(resolve=>setTimeout(resolve,30000));
   initial=await info();
  }
 }
 if(!transportOnly){
  if(!initial.base_units_available||!initial.day_ready){
   console.error("D173_E302_PRODUCTION_COVERAGE_PENDING active="+initial.count+" with_units="+initial.base_units_count+" missing="+initial.base_units_missing_count);
   process.exit(2);
  }
 }
 let after="",seen=new Set(),covered=0,ended=false;
 for(let page=0;page<100;page++){
  const q=new URLSearchParams({version:initial.version,after,limit:"1000"});
  const r=await get("/catalog?"+q);assert.equal(r.status,200);const p=await r.json();
  assert.equal(p.version,initial.version);assert.equal(p.count,initial.count);
  for(const x of p.items){
   assert.ok(typeof x.sku==="string"&&x.sku.length>0&&typeof x.product_name==="string"&&x.product_name.length>0&&!seen.has(x.sku));
   assert.ok(x.base_units===null||(typeof x.base_units==="string"&&/^[A-Z0-9]{1,32}$/.test(x.base_units)));
   if(x.base_units!==null)covered++;
   seen.add(x.sku);
  }
  if(p.next_after===null){ended=true;break;}
  assert.ok(p.items.length>0&&p.next_after===p.items.at(-1).sku&&p.next_after>after);
  after=p.next_after;
 }
 const final=await info();
 assert.ok(ended);assert.equal(final.version,initial.version);assert.equal(final.count,initial.count);
 assert.equal(seen.size,initial.count);assert.equal(covered,initial.base_units_count);assert.equal(final.base_units_count,covered);
 if(!transportOnly)assert.ok(covered===seen.size&&final.day_ready&&final.base_units_available);
 console.log((transportOnly?"D173_E302_PRODUCTION_TRANSPORT_READBACK_PASS":"D173_E302_PRODUCTION_FULL_COVERAGE_PASS")+" active="+seen.size+" with_units="+covered+" missing="+(seen.size-covered));
}catch{console.error("D173_E302_PRODUCTION_READBACK_FAIL (no response data logged)");process.exitCode=1;}
