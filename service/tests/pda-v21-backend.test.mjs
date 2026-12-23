import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { handlePdaManagerRelay } from "../src/pda-manager-relay.ts";

function fixture(){
  const db=new DatabaseSync(":memory:");
  const q={exec(sql,...args){const stmt=db.prepare(sql);if(/^\s*(SELECT|PRAGMA)/i.test(sql))return {toArray:()=>stmt.all(...args)};stmt.run(...args);return {toArray:()=>[]};}};
  const state={storage:{sql:q,transactionSync(fn){db.exec("BEGIN IMMEDIATE");try{const v=fn();db.exec("COMMIT");return v;}catch(e){db.exec("ROLLBACK");throw e;}}}};
  db.exec("CREATE TABLE users(employee_code TEXT,display_name TEXT,contractor_name TEXT,status TEXT,role TEXT,user_id TEXT,role_override TEXT,firebase_uid TEXT); CREATE TABLE app_config(key TEXT PRIMARY KEY,value_json TEXT); INSERT INTO users VALUES('NV001','Synthetic A','Test','ACTIVE','PICKER','picker:one',NULL,'uid');");
  const key="a".repeat(64),token="c".repeat(64),hash=createHash("sha256").update(token).digest("hex");
  db.prepare("INSERT INTO app_config VALUES(?,?)").run("pda_registry:"+key,JSON.stringify({serial_normalized:"SYNTHETIC-A",model:"TEST"}));
  const call=async(kind,op,body,headers={})=>{const r=await handlePdaManagerRelay(state,new Request(`https://core/pda-manager/v1/${kind}/${op}`,{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(body)}));return {status:r.status,body:await r.json()};};
  const admin=(op,body={})=>call("admin",op,{client_id:"11111111-1111-4111-8111-111111111111",...body},{"x-pdam-actor":"operator"});
  const device=(op,body={})=>call("device",op,body,{"x-pdam-device":key,"x-pdam-token":token});
  return {db,admin,device,key,hash};
}

test("V2.1 M2 canonical asset update is CAS revisioned and exposes KPI",async()=>{
  const f=fixture();try{
    assert.equal((await f.admin("register")).status,200);assert.equal((await f.admin("enroll",{device_key:f.key,credential_hash:f.hash})).status,200);
    const updated=await f.admin("asset/update",{serial:"SYNTHETIC-A",request_id:"req-1",expected_asset_revision:1,physical_state:"SCREEN_BROKEN"});
    assert.equal(updated.status,200);assert.equal(updated.body.asset_revision,2);assert.equal(updated.body.exterior,"SCREEN_BROKEN");
    assert.equal((await f.admin("asset/update",{serial:"SYNTHETIC-A",request_id:"req-2",expected_asset_revision:1,physical_state:"INTACT"})).body.error_code,"CAS_CONFLICT");
    const sync=await f.admin("sync",{state_cursor:0});assert.equal(sync.body.kpi_v21.total,1);assert.equal(sync.body.kpi_v21.total,sync.body.kpi_v21.available+sync.body.kpi_v21.in_use+sync.body.kpi_v21.damaged_at_dc+sync.body.kpi_v21.sent_for_repair);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_asset_audit").get().n,1);
  }finally{f.db.close();}
});

test("V2.1 command ACK and notice compatibility fields are explicit",async()=>{
  const f=fixture();try{
    await f.admin("register");await f.admin("enroll",{device_key:f.key,credential_hash:f.hash});
    const notice=await f.admin("notice-send",{message_id:"11111111-aaaa-4bbb-8ccc-222222222222",text:"x",ttl_minutes:1,device_keys:[f.key]});assert.equal(notice.status,200);
    const snapshot=await f.device("sync",{notice_v1:true,client_version:"0.4.13"});assert.equal(Array.isArray(snapshot.body.notices),true);assert.ok(snapshot.body.notices[0].remaining_ms>0);
    const loan=await f.device("borrow",{employee_code:"NV001",expected_revision:0});assert.equal(loan.status,200);
    const sent=await f.admin("command-send",{device_key:f.key,command_type:"RECALL_LOAN",expected_loan_session_id:loan.body.session,expected_revision:loan.body.loan_rev,reason:"test",idempotency_key:"cmd-v21-001"});
    const command=(await f.device("commands")).body.commands[0];const ack=await f.device("command-ack",{command_id:command.command_id,stage:"ACK",observed_loan_session_id:loan.body.session,observed_revision:loan.body.loan_rev});
    assert.equal(ack.body.condition_matched,true);assert.equal(ack.body.execute_allowed,true);assert.equal(ack.body.duplicate,false);assert.equal(sent.body.command.expected_revision,loan.body.loan_rev);
  }finally{f.db.close();}
});

test("V2.1 revoke outbox is populated at loan end and kill-switch is durable",async()=>{
  const f=fixture();try{
    await f.admin("register");await f.admin("enroll",{device_key:f.key,credential_hash:f.hash});const loan=await f.device("borrow",{employee_code:"NV001",expected_revision:0});
    const returned=await f.admin("return",{device_key:f.key,session:loan.body.session,expected_revision:loan.body.loan_rev});
    await f.device("return-ack",{session:loan.body.session,expected_revision:loan.body.loan_rev});
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_picker_revoke_outbox").get().n,1);
    assert.equal((await f.admin("picker-revoke-config",{enabled:false})).body.enabled,false);
    const next=await f.device("borrow",{employee_code:"NV001",expected_revision:2});await f.device("return-ack",{session:next.body.session,expected_revision:next.body.loan_rev});
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM pdam_picker_revoke_outbox").get().n,1);
  }finally{f.db.close();}
});
