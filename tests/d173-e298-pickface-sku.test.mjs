import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { handlePickfaceSkuApi,handlePickfaceSkuCore } from "../service/src/d173-pickface-sku.ts";
const key="pfd1291_"+"a".repeat(64); // synthetic test credential only
const digest=Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key))).toString("hex");
const env={APP_ENV:"beta",D173_PICKFACE_SKU_KEY_SHA256:digest};
const path="/integration/pickface1291/v1/sku-master";
const api="/api/integrations/pickface1291/v1/sku-master";
const req=(p,token=key,method="GET")=>new Request("https://test.invalid"+p,{method,headers:{authorization:"Bearer "+token}});
function fixture(){
 const db=new DatabaseSync(":memory:");
 db.exec(`CREATE TABLE d167_sku_meta(id INTEGER,revision INTEGER,last_full_day TEXT,membership_changed_at TEXT);
 INSERT INTO d167_sku_meta VALUES(1,5,'2026-12-06','2026-12-06T05:00:00Z');
 CREATE TABLE sku_master(sku TEXT PRIMARY KEY,product_name TEXT,updated_at TEXT);
 INSERT INTO sku_master VALUES('0001','Test A','2026-12-06T01:00:00Z'),('0002','Test B','2026-12-06T02:00:00Z'),('0003','Hidden','2026-12-06T03:00:00Z');
 CREATE TABLE d173_sku_base_units(sku TEXT PRIMARY KEY,base_units TEXT NOT NULL,updated_at TEXT NOT NULL);
 INSERT INTO d173_sku_base_units VALUES('0002','G1','2026-12-06T04:00:00Z');
 CREATE TABLE d167_sku_active(sku TEXT PRIMARY KEY,active INTEGER);
 INSERT INTO d167_sku_active VALUES('0001',1),('0002',1),('0003',0);
 CREATE TABLE sku_catalog_meta(id INTEGER,max_updated_at TEXT);
 INSERT INTO sku_catalog_meta VALUES(1,'2026-12-06T04:00:00Z');
 CREATE TABLE audit_log(action TEXT,metadata_json TEXT,created_at TEXT);
 INSERT INTO audit_log VALUES('SKU_IMPORT_CHUNK','{"reactivated":1}','2026-12-06T06:00:00Z'),('SKU_IMPORT_CHUNK','bad','2026-12-06T09:00:00Z');
 CREATE TABLE d167_sku_jobs(state TEXT,complete_at TEXT,day_vn TEXT,slot TEXT);
 INSERT INTO d167_sku_jobs VALUES('DONE','2026-12-06T07:00:00Z','2026-12-06','DELTA_07'),('FAILED','2026-12-06T08:00:00Z','2026-12-06','DELTA_10');`);
 return {db,state:{storage:{sql:{exec:(q,...args)=>({toArray:()=>db.prepare(q).all(...args)})}}}};
}
test("strict authentication, fail closed, route and method isolation before DO",async()=>{
 let calls=0;
 const e={...env,INVENTORY_CORE:{idFromName:()=>1,get:()=>({fetch:()=>{calls++;return new Response("ok")}})}};
 assert.equal((await handlePickfaceSkuApi(req(api+"/info","bad"),e)).status,401);
 assert.equal((await handlePickfaceSkuApi(req(api+"/info"),{...e,D173_PICKFACE_SKU_KEY_SHA256:undefined})).status,503);
 assert.equal((await handlePickfaceSkuApi(req(api+"/info"),{...e,APP_ENV:"stable"})).status,404);
 assert.equal((await handlePickfaceSkuApi(req(api+"/catalog",key,"POST"),e)).status,405);
 assert.equal((await handlePickfaceSkuApi(req(api+"/other"),e)).status,404);
 assert.equal((await handlePickfaceSkuApi(req(api+"/info?token=x"),e)).status,400);
 assert.equal(await handlePickfaceSkuApi(req("/api/skus/catalog-info"),e),null);
 assert.equal(calls,0);
 assert.equal((await handlePickfaceSkuApi(req(api+"/info"),e)).status,200);
 assert.equal(calls,1);
});
test("actual SQLite: active only, no private fields, separate DONE timestamp, version fence",async()=>{
 const {db,state}=fixture();try{
 const read=(p,t=key)=>handlePickfaceSkuCore(req(path+p,t),state,env);
 assert.equal((await read("/info","bad")).status,401);
 const info=await (await read("/info")).json();
 assert.equal(info.count,2);assert.equal(info.version,"r5:2");
 assert.equal(info.data_changed_at,"2026-12-06T06:00:00Z");
 assert.equal(info.last_agent_success_at,"2026-12-06T07:00:00Z");
 assert.equal(info.base_units_available,false);
 assert.equal(info.base_units_count,1);assert.equal(info.base_units_missing_count,1);
 const p=await (await read("/catalog?version=r5:2&limit=1")).json();
 assert.deepEqual(p.items,[{sku:"0001",product_name:"Test A",base_units:null,updated_at:"2026-12-06T01:00:00Z"}]);
 assert.equal(p.next_after,"0001");
 const p2=await (await read("/catalog?version=r5:2&limit=1&after=0001")).json();
 assert.equal(p2.items[0].sku,"0002");assert.equal(p2.items[0].base_units,"G1");assert.equal(p2.next_after,null);
 assert.equal((await read("/catalog?version=r5:2&limit=1001")).status,400);
 assert.equal((await read("/catalog?version=r5:2&version=r5:2")).status,400);
 db.exec("INSERT INTO d173_sku_base_units VALUES('0001','CAI','2026-12-06T08:00:00Z'); UPDATE d167_sku_meta SET revision=6");
 const complete=await (await read("/info")).json();
 assert.equal(complete.base_units_available,true);assert.equal(complete.base_units_count,2);assert.equal(complete.data_changed_at,"2026-12-06T08:00:00Z");
 assert.equal((await read("/catalog?version=r5:2")).status,409);
 db.exec("UPDATE d167_sku_meta SET last_full_day=NULL");
 assert.equal((await read("/catalog?version=r6:2")).status,409);
 }finally{db.close()}
});
