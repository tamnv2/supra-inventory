import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
const require = createRequire(new URL("../service/package.json",import.meta.url));
const ts = require("typescript");
const js = p => ts.transpileModule(readFileSync(new URL("../service/src/"+p,import.meta.url),"utf8"),{
 compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}
}).outputText;
const data = s => "data:text/javascript;base64,"+Buffer.from(s).toString("base64");
const logicUrl = data(js("d167-sku-sync-logic.ts"));
const {skuEffectiveDayAt} = await import(logicUrl);
const {initializeD167SkuSyncSchema,initializeD173SkuBaseUnitsSchema,handleD167SkuCoreRequest} = await import(data(js("d167-sku-sync-core.ts").replace('"./d167-sku-sync-logic"','"'+logicUrl+'"')));
const hash = s=>createHash("sha256").update(s).digest("hex");
const unitKey = "a".repeat(64);
const day = skuEffectiveDayAt(Date.now());
function fixture(){
 const db=new DatabaseSync(":memory:");
 db.exec(`CREATE TABLE sku_master(sku TEXT PRIMARY KEY,product_name TEXT,source_hash TEXT,created_at TEXT,updated_at TEXT);
 CREATE TABLE sku_catalog_meta(id INTEGER PRIMARY KEY,item_count INTEGER,max_updated_at TEXT);
 CREATE TABLE d167_sku_stage(day_vn TEXT,slot TEXT,sku TEXT,product_name TEXT,area TEXT,area_verified INTEGER,area_reason TEXT,PRIMARY KEY(day_vn,slot,sku));`);
 const sql={exec:(q,...a)=>{
   if(q.includes("CREATE TABLE IF NOT EXISTS d167_sku_jobs")){db.exec(q);return {toArray:()=>[]};}
   const result=db.prepare(q).all(...a);return {toArray:()=>result};
 }};
 const state={storage:{sql,transactionSync:fn=>{db.exec("BEGIN");try{const r=fn();db.exec("COMMIT");return r;}catch(e){db.exec("ROLLBACK");throw e;}}}};
 initializeD167SkuSyncSchema(state);initializeD167SkuSyncSchema(state);
 return {db,state};
}
const item=(sku,unit)=>({sku,product_name:"Synthetic "+sku,area:"UNKNOWN",area_verified:false,area_reason:"NO_PICKABLE_LOCATION",...(unit===undefined?{}:{base_units:unit})});
function fingerprint(items){
 const withUnits=items.some(x=>typeof x.base_units==="string"&&x.base_units.trim());
 return hash(items.map(x=>[x.sku,x.product_name,x.area,"0",x.area_reason,...(withUnits?[x.base_units?.trim()||""]:[])].join("\t")).join("\n"));
}
async function publish(db,state,slot,items){
 const proof={day_vn:day,slot,instance_id:"synthetic-instance",generation:"synthetic-generation",actor_user_id:"synthetic-actor",job_grant:unitKey};
 const rev=db.prepare("SELECT revision FROM d167_sku_meta WHERE id=1").get().revision;
 db.prepare(`INSERT OR REPLACE INTO d167_sku_jobs(day_vn,slot,state,scheduled_at_ms,owner_id,generation,operator_id,grant_hash,lease_until_ms,expected_revision)
 VALUES(?,?,'CLAIMED',0,?,?,?,?,?,?)`).run(day,slot,proof.instance_id,proof.generation,proof.actor_user_id,hash(unitKey),Date.now()+60000,rev);
 const post=async(action,payload={})=>{
  const r=await handleD167SkuCoreRequest(state,new Request("https://test.invalid/d167/skus/"+action,{method:"POST",body:JSON.stringify({...proof,...payload})}));
  return {status:r.status,body:await r.json()};
 };
 const manifest={items,expected_count:items.length,fingerprint:fingerprint(items)};
 const staged=await post("stage",manifest);assert.equal(staged.status,200,JSON.stringify(staged.body));
 const preview=await post("preview");assert.equal(preview.status,200,JSON.stringify(preview.body));
 const result=await post("publish");assert.equal(result.status,200,JSON.stringify(result.body));
 return result.body;
}
test("actual Core migration, FULL, unit-only DELTA, blank and old Agent preserve, no legacy cache wake",async()=>{
 const {db,state}=fixture();
 try{
  const initial=await publish(db,state,"INITIAL_05",[item("0001","G1"),item("0002","CAI")]);
  assert.equal(initial.base_units_changed,2);
  const old=db.prepare("SELECT max_updated_at FROM sku_catalog_meta").get().max_updated_at;
  const firstRevision=db.prepare("SELECT revision FROM d167_sku_meta").get().revision;
  const changed=await publish(db,state,"DELTA_07",[item("0001","G2"),item("0002","")]);
  assert.equal(changed.base_units_changed,1);assert.equal(changed.catalog_changed,false);
  assert.equal(db.prepare("SELECT revision FROM d167_sku_meta").get().revision,firstRevision+1);
  assert.equal(db.prepare("SELECT max_updated_at FROM sku_catalog_meta").get().max_updated_at,old);
  assert.deepEqual(db.prepare("SELECT sku,base_units FROM d173_sku_base_units ORDER BY sku").all().map(x=>({...x})),[{sku:"0001",base_units:"G2"},{sku:"0002",base_units:"CAI"}]);
  const legacy=await publish(db,state,"DELTA_10",[item("0001"),item("0002")]);
  assert.equal(legacy.base_units_changed,0);
  assert.equal(db.prepare("SELECT revision FROM d167_sku_meta").get().revision,firstRevision+1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM d173_sku_base_units").get().n,2);
 }finally{db.close();}
});

 test("E305 existing-schema fast path migrates only the D173 unit table and stage column, idempotently",()=>{
 const core=readFileSync(new URL("../service/src/core.ts",import.meta.url),"utf8");
 assert.match(core,/if \(this\.hasColumn\("d167_sku_stage", "sku"\)\) \{\s*this\.startupPhase = "d173_sku_base_units_additive";\s*initializeD173SkuBaseUnitsSchema\(this\.state\);\s*this\.startupPhase = "schema_readiness";\s*\}\s*if \(this\.isExistingSchemaReady\(\)\) return;/);
 const db=new DatabaseSync(":memory:");try{
 db.exec("CREATE TABLE d167_sku_stage(sku TEXT PRIMARY KEY, product_name TEXT); INSERT INTO d167_sku_stage VALUES('0001','Synthetic'); CREATE TABLE obpp_records(id TEXT PRIMARY KEY); INSERT INTO obpp_records VALUES('untouched');");
 const state={storage:{sql:{exec:(q,...a)=>{const result=db.prepare(q).all(...a);return {toArray:()=>result};}}}};
 assert.throws(()=>db.prepare("SELECT base_units FROM d173_sku_base_units"));
 initializeD173SkuBaseUnitsSchema(state);
 db.prepare("INSERT INTO d173_sku_base_units VALUES(?,?,?)").run("0001","CAI","2026-12-06");
 initializeD173SkuBaseUnitsSchema(state);
 assert.equal(db.prepare("SELECT base_units FROM d173_sku_base_units WHERE sku='0001'").get().base_units,"CAI");
 assert.equal(db.prepare("SELECT base_units FROM d167_sku_stage WHERE sku='0001'").get().base_units,null);
 assert.equal(db.prepare("SELECT id FROM obpp_records").get().id,"untouched");
 }finally{db.close();}
});
