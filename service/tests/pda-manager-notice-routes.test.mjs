import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { handlePdaManagerRelay } from "../src/pda-manager-relay.ts";

let workerPromise;
async function loadWorker(){
  if(!workerPromise){
    registerHooks({
      resolve(specifier,context,nextResolve){
        if(specifier==="cloudflare:workers")return {shortCircuit:true,url:"data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env;}}"};
        if((specifier.startsWith("./")||specifier.startsWith("../"))&&context.parentURL?.startsWith("file:")){
          const base=dirname(fileURLToPath(context.parentURL));
          for(const ext of [".ts","/index.ts"]){
            const target=resolve(base,specifier+ext);
            if(existsSync(target))return {shortCircuit:true,url:"file:///"+target.replace(/\\/g,"/")};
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
    workerPromise=(async()=>(await import("../src/index.ts")).default)();
  }
  return workerPromise;
}

function jsonResp(payload,status=200){
  return new Response(JSON.stringify(payload),{status,headers:{"content-type":"application/json"}});
}

async function createWorkerHarness(){
  const worker=await loadWorker();
  const db=new DatabaseSync(":memory:");
  const q={exec(sql,...args){
    const stmt=db.prepare(sql);
    if(/^\s*(SELECT|PRAGMA)\b/i.test(sql))return {toArray:()=>stmt.all(...args)};
    stmt.run(...args);return {toArray:()=>[]};
  }};
  const state={storage:{sql:q,transactionSync(fn){
    db.exec("BEGIN IMMEDIATE");
    try{const out=fn();db.exec("COMMIT");return out;}catch(e){db.exec("ROLLBACK");throw e;}
  }}};
  db.exec("CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT); CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT);");
  const users=new Map([
    ["op-a",{user_id:"op-a",employee_code:"OP01",display_name:"Operator A",role:"ADMIN",base_role:"ADMIN",role_override:null,status:"ACTIVE"}],
    ["op-b",{user_id:"op-b",employee_code:"OP02",display_name:"Operator B",role:"ADMIN",base_role:"ADMIN",role_override:null,status:"ACTIVE"}],
    ["picker-1",{user_id:"picker-1",employee_code:"PK01",display_name:"Picker 1",role:"PICKER",base_role:"PICKER",role_override:null,status:"ACTIVE"}],
    ["root:tamnv2",{user_id:"root:tamnv2",employee_code:"tamnv2",display_name:"Owner",role:"ROOT",base_role:"ROOT",role_override:null,status:"ACTIVE"}],
  ]);
  for(const u of users.values()){
    db.prepare("INSERT INTO users(employee_code,display_name,contractor_name,status,role,user_id) VALUES(?,?,'SUPRA',?,?,?)")
      .run(u.employee_code,u.display_name,u.status,u.role,u.user_id);
  }
  const keyA="a".repeat(64),keyB="b".repeat(64),devToken="c".repeat(64);
  const devHash=createHash("sha256").update(devToken).digest("hex");
  for(const [k,serial] of [[keyA,"PDA-A01"],[keyB,"PDA-B02"]]){
    db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:"+k,JSON.stringify({serial_normalized:serial,model:"MT90"}));
  }
  const coreFetch=async(input,init={})=>{
    const raw=typeof input==="string"?input:input.url;
    const url=new URL(raw);
    const method=String(init.method||(typeof input==="object"&&input.method)||"GET").toUpperCase();
    if(url.pathname==="/auth/user-by-id"){
      const uid=url.searchParams.get("user_id")||"";
      return jsonResp({user:users.get(uid)||null});
    }
    if(url.pathname.startsWith("/pda-manager/v1/")){
      const hdrs=new Headers(init.headers||{});
      const req=new Request(raw,{method,headers:hdrs,...(method==="GET"?{}:{body:init.body??"{}"})});
      const res=await handlePdaManagerRelay(state,req);
      if(res)return res;
    }
    return jsonResp({error:"not_found"},404);
  };
  const env={
    APP_ENV:"beta",
    FIREBASE_PROJECT_ID:"test-project",
    INVENTORY_CORE:{idFromName:n=>n,get:()=>({fetch:coreFetch})},
  };
  async function http(path,{method="POST",body,headers={}}={}){
    const res=await worker.fetch(new Request("https://inventory.supra.cc.cd"+path,{
      method,
      headers:{...(body!==undefined?{"content-type":"application/json"}:{}),...headers},
      ...(body!==undefined?{body:JSON.stringify(body)}:{}),
    }),env,{waitUntil(){},passThroughOnException(){}});
    const text=await res.text();
    let parsed=null;try{parsed=text?JSON.parse(text):null;}catch{parsed=text;}
    return {status:res.status,body:parsed};
  }
  async function issueManagerToken(actor){
    const res=await handlePdaManagerRelay(state,new Request("https://inventory-core.internal/pda-manager/v1/auth/create",{
      method:"POST",headers:{"content-type":"application/json","x-pdam-actor":actor},body:JSON.stringify({remember:false}),
    }));
    return (await res.json()).token;
  }
  const clientA="11111111-1111-4111-8111-111111111111";
  const clientB="22222222-2222-4222-8222-222222222222";
  const clientOwner="33333333-3333-4333-8333-333333333333";
  const tokA=await issueManagerToken("op-a");
  const tokB=await issueManagerToken("op-b");
  const tokPicker=await issueManagerToken("picker-1");
  const tokOwner=await issueManagerToken("root:tamnv2");
  const admin=(op,body={},tok=tokA,extraHeaders={})=>http("/api/agent/pda-manager/v1/"+op,{
    body:{client_id:tok===tokA?clientA:tok===tokB?clientB:clientOwner,...body},
    headers:{authorization:"Bearer "+tok,...extraHeaders},
  });
  const device=(op,body={},k=keyA)=>http("/api/pda/manager/v1/"+op,{
    body,headers:{"x-pda-device-key":k,"x-pda-device-token":devToken},
  });
  await admin("register",{history_cursor:0},tokA);
  await admin("register",{history_cursor:0},tokB);
  await admin("register",{history_cursor:0},tokOwner);
  for(const k of [keyA,keyB])assert.equal((await admin("enroll",{device_key:k,credential_hash:devHash},tokA)).status,200);
  return {db,http,admin,device,keyA,keyB,tokA,tokB,tokPicker,tokOwner,close(){db.close();}};
}

test("PACK4: Worker index.ts routes notice-list and notice-revoke with auth, partial revoke, ACK, race, expiry, owner, and active-first pagination",async()=>{
  const h=await createWorkerHarness();
  try{
    // Auth & method & no-wildcard boundaries
    assert.equal((await h.http("/api/agent/pda-manager/v1/notice-list",{body:{}})).status,401);
    assert.equal((await h.http("/api/agent/pda-manager/v1/notice-revoke",{body:{}})).status,401);
    assert.equal((await h.http("/api/agent/pda-manager/v1/notice-list",{method:"GET",headers:{authorization:"Bearer "+h.tokA}})).status,405);
    assert.equal((await h.admin("notice-list",{},h.tokPicker)).status,403);
    assert.equal((await h.admin("notice-revoke",{message_id:"11111111-aaaa-4bbb-8ccc-111111111111"},h.tokPicker)).status,403);
    assert.equal((await h.admin("notice-unknown",{},h.tokA)).status,404);

    // Send multi-target notice via Worker index.ts
    const mid1="11111111-aaaa-4bbb-8ccc-111111111111";
    const send1=await h.admin("notice-send",{message_id:mid1,text:"Kiểm tra hàng gấp",ttl_minutes:30,device_keys:[h.keyA,h.keyB]},h.tokA);
    assert.equal(send1.status,200);

    // PDA A syncs and displays (unread)
    const syncA1=await h.device("sync",{notice_v1:true,launcher_version:"0.4.17"},h.keyA);
    assert.equal(syncA1.status,200);
    assert.equal(syncA1.body.notices.length,1);
    assert.equal((await h.device("notice-ack",{message_id:mid1,stage:"displayed"},h.keyA)).status,200);

    // notice-list default (active) returns displayed/unread notice; spoofed x-pdam-actor header is ignored
    const listOpB=await h.admin("notice-list",{},h.tokB,{"x-pdam-actor":"op-a"});
    assert.equal(listOpB.status,200);
    assert.equal(listOpB.body.notices.length,0);
    assert.equal((await h.admin("notice-revoke",{message_id:mid1},h.tokB,{"x-pdam-actor":"op-a"})).status,403);
    assert.equal((await h.admin("notice-revoke",{message_id:"99999999-aaaa-4bbb-8ccc-999999999999"},h.tokA)).status,404);

    const listA=await h.admin("notice-list",{},h.tokA);
    assert.equal(listA.status,200);
    assert.equal(listA.body.notices.length,1);
    assert.equal(listA.body.notices[0].message_id,mid1);
    assert.equal(listA.body.notices[0].targets.find(t=>t.device_key===h.keyA).status,"displayed");

    // Partial revoke: only PDA A, with idempotency
    const idem="idem-pack4-1";
    const rev1=await h.admin("notice-revoke",{message_id:mid1,device_keys:[h.keyA],reason:"Nhầm máy A",idempotency_key:idem},h.tokA);
    assert.equal(rev1.status,200);
    assert.equal(rev1.body.revoked_count,1);
    assert.equal(rev1.body.pending_ack_count,1);
    assert.equal(rev1.body.idempotent_replay,false);
    const revReplay=await h.admin("notice-revoke",{message_id:mid1,device_keys:[h.keyA],reason:"Nhầm máy A",idempotency_key:idem},h.tokA);
    assert.equal(revReplay.status,200);
    assert.equal(revReplay.body.idempotent_replay,true);
    const revConflict=await h.admin("notice-revoke",{message_id:mid1,device_keys:[h.keyB],reason:"Khác",idempotency_key:idem},h.tokA);
    assert.equal(revConflict.status,409);

    // While PDA A is offline, notice remains in active list (revoked_pending + PDA B pending)
    // Summary buckets must be mutually exclusive: unread=1 (B), revoke_pending=1 (A), read=0, revoke_confirmed=0
    const listPending=await h.admin("notice-list",{},h.tokA);
    assert.equal(listPending.body.notices.length,1);
    assert.equal(listPending.body.notices[0].targets.find(t=>t.device_key===h.keyA).status,"revoked_pending");
    assert.deepEqual(listPending.body.notices[0].summary,{total:2,read:0,unread:1,revoke_pending:1,revoke_confirmed:0,expired:0});

    // PDA A reconnects -> receives revoked_notices, no active notices -> sends revoked_ack (no fake dismissed!)
    const syncA2=await h.device("sync",{notice_v1:true,launcher_version:"0.4.17"},h.keyA);
    assert.equal(syncA2.body.notices.length,0);
    assert.equal(syncA2.body.revoked_notices.some(r=>r.message_id===mid1),true);
    const revAckA=await h.device("notice-ack",{message_id:mid1,stage:"revoked_ack"},h.keyA);
    assert.equal(revAckA.status,200);
    assert.equal(revAckA.body.status,"revoked_ack");
    assert.equal(revAckA.body.dismissed,false);

    // PDA B still receives notice and reads it (dismissed)
    const syncB1=await h.device("sync",{notice_v1:true,launcher_version:"0.4.17"},h.keyB);
    assert.equal(syncB1.body.notices.length,1);
    assert.equal((await h.device("notice-ack",{message_id:mid1,stage:"displayed"},h.keyB)).status,200);
    assert.equal((await h.device("notice-ack",{message_id:mid1,stage:"dismissed"},h.keyB)).status,200);

    // Now all targets are settled (A=revoked_confirmed, B=dismissed) -> leaves active, appears in history
    const activeAfter=await h.admin("notice-list",{scope:"active"},h.tokA);
    assert.equal(activeAfter.body.notices.length,0);
    const histAfter=await h.admin("notice-list",{scope:"history"},h.tokA);
    assert.equal(histAfter.body.notices.length,1);
    assert.equal(histAfter.body.notices[0].targets.find(t=>t.device_key===h.keyA).status,"revoked_confirmed");
    assert.equal(histAfter.body.notices[0].targets.find(t=>t.device_key===h.keyA).dismissed_at,0);
    assert.equal(histAfter.body.notices[0].targets.find(t=>t.device_key===h.keyB).status,"dismissed");
    assert.deepEqual(histAfter.body.notices[0].summary,{total:2,read:1,unread:0,revoke_pending:0,revoke_confirmed:1,expired:0});

    // Sequential partial revoke: 1/2 then remaining 1/2 with distinct idempotency keys succeeds without 409
    const midSplit="66666666-aaaa-4bbb-8ccc-666666666666";
    assert.equal((await h.admin("notice-send",{message_id:midSplit,text:"Split revoke",ttl_minutes:30,device_keys:[h.keyA,h.keyB]},h.tokA)).status,200);
    const split1=await h.admin("notice-revoke",{message_id:midSplit,device_keys:[h.keyA],reason:"Đợt 1",idempotency_key:"split-k1"},h.tokA);
    assert.equal(split1.status,200);
    assert.equal(split1.body.revoked_count,1);
    const split2=await h.admin("notice-revoke",{message_id:midSplit,device_keys:[h.keyB],reason:"Đợt 2",idempotency_key:"split-k2"},h.tokA);
    assert.equal(split2.status,200);
    assert.equal(split2.body.revoked_count,1);
    assert.equal(split2.body.pending_ack_count,2);
    // Clean up split notice ACKs so active counts below stay clean
    await h.device("notice-ack",{message_id:midSplit,stage:"revoked_ack"},h.keyA);
    await h.device("notice-ack",{message_id:midSplit,stage:"revoked_ack"},h.keyB);

    // Race condition: PDA displays, manager revokes, PDA taps "Đã đọc" (dismissed) concurrently
    const midRace="22222222-aaaa-4bbb-8ccc-222222222222";
    assert.equal((await h.admin("notice-send",{message_id:midRace,text:"Race test",ttl_minutes:15,device_keys:[h.keyA]},h.tokA)).status,200);
    await h.device("sync",{notice_v1:true},h.keyA);
    await h.device("notice-ack",{message_id:midRace,stage:"displayed"},h.keyA);
    assert.equal((await h.admin("notice-revoke",{message_id:midRace},h.tokA)).status,200);
    const raceDismiss=await h.device("notice-ack",{message_id:midRace,stage:"dismissed"},h.keyA);
    assert.equal(raceDismiss.status,200);
    assert.equal(raceDismiss.body.status,"dismissed");
    assert.equal(raceDismiss.body.revoked,true);

    // Owner (root:tamnv2) can list and revoke op-a's notice
    const midOwner="33333333-aaaa-4bbb-8ccc-333333333333";
    assert.equal((await h.admin("notice-send",{message_id:midOwner,text:"Owner can revoke",ttl_minutes:15,device_keys:[h.keyA]},h.tokA)).status,200);
    const ownerList=await h.admin("notice-list",{scope:"active"},h.tokOwner);
    assert.equal(ownerList.status,200);
    assert.equal(ownerList.body.notices.some(n=>n.message_id===midOwner),true);
    const ownerRevoke=await h.admin("notice-revoke",{message_id:midOwner,reason:"Owner override"},h.tokOwner);
    assert.equal(ownerRevoke.status,200);
    assert.equal(ownerRevoke.body.revoked_count,1);
    // Still in active list while awaiting PDA revoked_ack, even if expired!
    h.db.prepare("UPDATE pdam_notice SET expires_at=? WHERE message_id=?").run(Date.now()-1000,midOwner);
    const pendingExpiredList=await h.admin("notice-list",{scope:"active"},h.tokOwner);
    assert.equal(pendingExpiredList.body.notices.some(n=>n.message_id===midOwner),true);
    await h.device("notice-ack",{message_id:midOwner,stage:"revoked_ack"},h.keyA);
    const afterAckExpired=await h.admin("notice-list",{scope:"active"},h.tokOwner);
    assert.equal(afterAckExpired.body.notices.some(n=>n.message_id===midOwner),false);

    // Active-first before 50-item limit: 55 newer expired/history notices must NOT hide an older active notice
    const now=Date.now();
    const olderActiveId="44444444-aaaa-4bbb-8ccc-444444444444";
    assert.equal((await h.admin("notice-send",{message_id:olderActiveId,text:"Older still active",ttl_minutes:60,device_keys:[h.keyB]},h.tokA)).status,200);
    h.db.prepare("UPDATE pdam_notice SET created_at=? WHERE message_id=?").run(now-3600_000,olderActiveId);
    for(let i=0;i<55;i++){
      const hid=`55555555-aaaa-4bbb-8ccc-${String(i).padStart(12,"0")}`;
      h.db.prepare("INSERT INTO pdam_notice(message_id,actor,text,ttl_minutes,targets_json,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
        .run(hid,"op-a","Old expired "+i,5,JSON.stringify([h.keyB]),now-10_000+i,now-1000);
      h.db.prepare("INSERT INTO pdam_notice_target(message_id,device_key,sent_at,displayed_at,dismissed_at) VALUES(?,?,?,?,?)")
        .run(hid,h.keyB,now-9000,0,0);
    }
    const activePage=await h.admin("notice-list",{scope:"active",limit:50,offset:0},h.tokA);
    assert.equal(activePage.status,200);
    assert.equal(activePage.body.notices.some(n=>n.message_id===olderActiveId),true);
    assert.equal(activePage.body.history_window_days,7);
    const histPage1=await h.admin("notice-list",{scope:"history",limit:20,offset:0},h.tokA);
    assert.equal(histPage1.status,200);
    assert.equal(histPage1.body.notices.length,20);
    assert.equal(histPage1.body.has_more,true);
    const histPage2=await h.admin("notice-list",{scope:"history",limit:20,offset:20},h.tokA);
    assert.equal(histPage2.body.notices.length,20);
    assert.equal(histPage2.body.has_more,true);
  }finally{h.close();}
});
