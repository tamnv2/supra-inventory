import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import vm from "node:vm";

const serviceRequire=createRequire(new URL("../service/package.json",import.meta.url));
const ts=serviceRequire("typescript");
const coreSource=readFileSync(new URL("../service/src/obpp1291-core.ts",import.meta.url),"utf8");
const sheetsSource=readFileSync(new URL("../service/src/obpp1291-sheets.ts",import.meta.url),"utf8");
const appSource=readFileSync(new URL("../obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt",import.meta.url),"utf8");
const gateSource=readFileSync(new URL("../tools/d172_release_gate.py",import.meta.url),"utf8");
const releaseWorkflow=readFileSync(new URL("../.github/workflows/release-obpp1291.yml",import.meta.url),"utf8");
const deployWorkflow=readFileSync(new URL("../.github/workflows/deploy-beta.yml",import.meta.url),"utf8");
const compiled=ts.transpileModule(coreSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const coreExports={};
vm.runInNewContext(compiled,{exports:coreExports,Request,Response,Headers,URL,Date,console,JSON,crypto:{randomUUID}});
const {initializeObppSchema,handleObppCoreRequest}=coreExports;
const digest="dfdea4df19b9b31a90720783bbdca4028bc8e125a0c54c27f9c8d467d669ab40";
const fakeCrypto={randomUUID,subtle:{async digest(){return Uint8Array.from(digest.match(/../g).map(hex=>parseInt(hex,16))).buffer;}}};
const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json"}});

function coreFixture(){
  const db=new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users(user_id TEXT PRIMARY KEY,display_name TEXT NOT NULL)");
  const state={storage:{
    sql:{exec(query,...params){
      const st=db.prepare(query);
      const rows=st.columns().length?st.all(...params):(st.run(...params),[]);
      return {toArray(){return rows;}};
    }},
    transactionSync(fn){
      db.exec("SAVEPOINT d172_e065");
      try{const out=fn();db.exec("RELEASE d172_e065");return out;}
      catch(error){db.exec("ROLLBACK TO d172_e065");db.exec("RELEASE d172_e065");throw error;}
    }
  }};
  initializeObppSchema(state);
  async function call(method,path,body,internal=false){
    const request=new Request("https://inventory-core.internal"+path,{
      method,headers:{
        "x-obpp-user-id":"qa_e065_fake_user","x-obpp-user-role":"ADMIN",
        ...(internal?{"x-obpp-internal":"sync"}:{}),
        ...(body?{"content-type":"application/json"}:{})
      },
      ...(body?{body:JSON.stringify(body)}:{})
    });
    const response=await handleObppCoreRequest(state,request);
    assert.ok(response instanceof Response);
    return {status:response.status,data:await response.json()};
  }
  const row=(query,...params)=>db.prepare(query).get(...params);
  const rows=(query,...params)=>db.prepare(query).all(...params);
  async function createLocation(code){
    const result=await call("POST","/obpp1291/locations",{code,operation_id:randomUUID()});
    assert.equal(result.status,200,JSON.stringify(result.data));
    return result;
  }
  async function createRecord(doCode,extra={}){
    const payload={operation_id:randomUUID(),raw_scan:"Người dùng nhập thủ công",
      store_code:"QA65",do_code:doCode,total_parcels:3,parcel_index:null,
      location:"QA-E065",note:"SYNTHETIC_E065",...extra};
    const result=await call("POST","/obpp1291/records",payload);
    return {...result,payload};
  }
  return {db,call,row,rows,createLocation,createRecord,close:()=>db.close()};
}

function sheetFixture(events,{recordRows=[],gridRows=50000,ignoreDelete=false,locationRows=[]}={}){
  const queue=events.map(event=>({...event,status:"PENDING"}));
  const tabs=new Map([["Vị trí",locationRows.map(row=>[...row])],["Nhật ký thao tác",[]],["Ghi nhận Rớt",recordRows.map(row=>[...row])]]);
  const headers=new Map([
    ["Ghi nhận Rớt",["ID","Ngày","Thời gian","Scan QR","Mã cửa hàng","DO","Số kiện","Vị trí","Người thao tác","Cập nhật lúc","Ghi chú"]],
    ["Vị trí",["Vị trí","Người cập nhật","Cập nhật lúc","Khóa liên kết (không sửa)","Phiên bản"]],
    ["Nhật ký thao tác",["Mã sự kiện","ID bản ghi","Thao tác","Phiên bản","Thời gian","Người thao tác","Ghi chú"]]
  ]);
  const sheetIds=new Map([["Vị trí",172001],["Nhật ký thao tác",172002],["Ghi nhận Rớt",1153247675]]);
  const rowCounts=new Map([...sheetIds.keys()].map(name=>[name,gridRows]));
  const calls={claims:0,claimLimits:[],acks:0,releases:0,deferredReleases:0,writes:0,operations:[],sheetBatches:[]};
  let lease=null;
  const core={idFromName(){return "inventory-core";},get(){return {async fetch(url,init){
    const path=new URL(url).pathname,body=init.body?JSON.parse(init.body):{};
    if(path.endsWith("/sheet/snapshot"))return reply({items:[],has_more:false});
    if(path.endsWith("/outbox/claim")){
      calls.claims++; calls.claimLimits.push(body.limit);
      if(lease)return reply({busy:true,items:[]});
      lease=body.lease_token;
      const items=queue.filter(item=>item.status==="PENDING").slice(0,body.limit);
      items.forEach(item=>item.status="IN_FLIGHT");
      return reply({busy:false,items});
    }
    if(path.endsWith("/outbox/status"))return reply({remaining:queue.filter(item=>item.status!=="SYNCED").length});
    if(path.endsWith("/outbox/ack")){
      calls.acks++;
      queue.find(item=>item.event_key===body.event_key).status="SYNCED";
      return reply({ok:true});
    }
    if(path.endsWith("/outbox/release")){
      calls.releases++; if(body.deferred===true)calls.deferredReleases++;
      queue.find(item=>item.event_key===body.event_key).status="PENDING";
      return reply({ok:true});
    }
    if(path.endsWith("/outbox/finish")){
      if(lease===body.lease_token)lease=null;
      return reply({ok:true});
    }
    throw Error("Unexpected Core API "+path);
  }};}};
  async function fetchGoogle(uri,init={}){
    const url=new URL(uri),method=init.method||"GET",path=decodeURIComponent(url.pathname);
    assert.equal(url.hostname,"sheets.googleapis.com");
    if(url.searchParams.has("fields")){
      return reply({sheets:[...sheetIds].map(([title,sheetId])=>({properties:{title,sheetId,gridProperties:{columnCount:26,rowCount:rowCounts.get(title),frozenRowCount:1}}}))});
    }
    if(path.endsWith(":batchUpdate")){
      calls.writes++;
      const requests=JSON.parse(init.body).requests;
      calls.sheetBatches.push(requests.map(request=>Object.keys(request)[0]));
      assert.ok(requests?.length,"scoped grid operations required");
      for(const request of requests){
        const kind=Object.keys(request)[0];
        calls.operations.push({kind,payload:request[kind]});
        const detail=request[kind];
        const sheetId=detail.sheetId??detail.start?.sheetId??detail.range?.sheetId;
        const name=[...sheetIds].find(([,id])=>id===sheetId)?.[0];
        assert.ok(name,"known Sheet tab");
        const rows=tabs.get(name);
        const width={"Ghi nhận Rớt":11,"Vị trí":5,"Nhật ký thao tác":7}[name];
        if(kind==="deleteRange"){
          assert.equal(detail.shiftDimension,"ROWS");
          assert.equal(detail.range.startColumnIndex,0);
          assert.equal(detail.range.endColumnIndex,width);
          const count=detail.range.endRowIndex-detail.range.startRowIndex;
          assert.ok(count>=1,"deleteRange covers at least one business row");
          if(!ignoreDelete)rows.splice(detail.range.startRowIndex-1,count);
        } else if(kind==="appendDimension"){
          assert.equal(detail.dimension,"ROWS");
          assert.ok(detail.length>0);
          rowCounts.set(name,rowCounts.get(name)+detail.length);
        } else if(kind==="updateCells"){
          if(detail.start.rowIndex===0){
            assert.equal(detail.fields,"userEnteredValue");
            assert.ok(detail.start.columnIndex>=0&&detail.start.columnIndex<width);
            assert.equal(detail.rows.length,1);
            assert.equal(detail.rows[0].values.length,1);
            headers.get(name)[detail.start.columnIndex]=detail.rows[0].values[0].userEnteredValue.stringValue;
            continue;
          }
          assert.equal(detail.fields,"userEnteredValue,userEnteredFormat");
          assert.equal(detail.start.columnIndex,0);
          const target=detail.start.rowIndex-1;
          assert.ok(target>=0,"header must never be overwritten");
          assert.ok(target<rowCounts.get(name),"write must remain within grid");
          let offset=0;
          for(const cellRow of detail.rows){
            assert.equal(cellRow.values.length,width);
            while(rows.length<target+offset)rows.push([]);
            rows[target+offset]=cellRow.values.map(v=>v.userEnteredValue?.stringValue??"");
            offset++;
          }
        } else throw Error("Unapproved or sheet-wide Sheets write kind "+kind);
      }
      return reply({replies:[{}]});
    }
    const tab=[...tabs.keys()].find(name=>path.includes("'"+name+"'"));
    assert.ok(tab,"exact scoped tab");
    const rows=tabs.get(tab);
    assert.equal(method,"GET");
    if(/!A1:[EKG]1$/.test(path))return reply({values:[headers.get(tab)]});
    if(/!A1:[EKG]50000$/.test(path))return reply({values:[headers.get(tab),...rows]});
    return reply({values:rows});
  }
  const exports={};
  const js=ts.transpileModule(sheetsSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  vm.runInNewContext(js,{exports,require:(key)=>{
    assert.equal(key,"./hr-source");
    return {getServiceAccountAccessToken:async()=>({accessToken:"mock",expiresAt:0})};
  },fetch:fetchGoogle,crypto:fakeCrypto,Date,URL,TextEncoder,console});
  return {drain:exports.drainObppSheets,env:{INVENTORY_CORE:core,D172_OBPP_SHEET_ID:"MOCK_D172_PRIVATE_SHEET",GOOGLE_RUNTIME_SA_JSON:process.env.D172_E065_FAKE_SA_PLACEHOLDER || "test-fixture"},calls,tabs,headers,queue};
}
function sheetRecord(id,index){
  return {event_key:"RECORD:"+id+":1",kind:"RECORD",ref_id:id,revision:1,row:{
    id,raw_scan:"Người dùng nhập thủ công",store_code:"QA65",do_code:"8800"+String(index).padStart(4,"0"),
    total_parcels:1,parcel_index:null,location:"QA-E065",date_vn:"28/12/2026",
    time_vn:"10:00:00",actor_id:"qa",actor_name:"QA",updated_at:"2026-12-28T03:00:00.000Z",note:""}};
}

test("E065 delete-all clears Core once, writes one audit/DELETE delta/RECORD_CLEAR, fences creates and unlocks after ACK",async()=>{
  const h=coreFixture();
  try{
    await h.createLocation("QA-E065");
    const ids=[];
    for(const doCode of ["765001","765002","765003"])ids.push((await h.createRecord(doCode)).data.id);
    const op=randomUUID();
    const cleared=await h.call("POST","/obpp1291/records/bulk-delete-all",{operation_id:op});
    assert.equal(cleared.status,200,JSON.stringify(cleared.data));
    assert.equal(cleared.data.deleted_count,3);
    assert.equal(cleared.data.deletion_op_id,op);
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_records").n,0);
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_record_changes WHERE action='DELETE'").n,3);
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_audit WHERE action='DELETE_ALL'").n,1);
    assert.equal(h.row("SELECT note FROM obpp_audit WHERE action='DELETE_ALL'").note,"3");
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_outbox WHERE kind='RECORD_CLEAR'").n,1);
    const clearEvent=h.row("SELECT event_key,ref_id,revision,op_id,status FROM obpp_outbox WHERE kind='RECORD_CLEAR'");
    assert.equal(clearEvent.ref_id,op);
    assert.equal(clearEvent.op_id,op);
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_outbox WHERE kind IN ('RECORD','RECORD_DELETE') AND status IN ('PENDING','IN_FLIGHT')").n,0,
      "pending record writes/deletes must not survive a clear-all intent");
    const status=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(status.status,200);
    assert.equal(status.data.op_id,op);
    assert.equal(status.data.kind,"ALL");
    assert.equal(status.data.total,3);
    assert.equal(status.data.done,0);
    assert.equal(status.data.status,"PENDING");
    const active=await h.call("GET","/obpp1291/deletions/active");
    assert.equal(active.status,200);
    assert.ok(active.data.operations.some(item=>item.op_id===op&&item.kind==="ALL"));
    const blocked=await h.call("POST","/obpp1291/records",{
      operation_id:randomUUID(),raw_scan:"Người dùng nhập thủ công",store_code:"QA65",
      do_code:"765004",total_parcels:1,parcel_index:null,location:"QA-E065",note:"BLOCKED"});
    assert.equal(blocked.status,409);
    assert.equal(blocked.data.error,"SHEET_CLEAR_PENDING");
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_records").n,0);
    const replay=await h.call("POST","/obpp1291/records/bulk-delete-all",{operation_id:op});
    assert.equal(replay.status,200);
    assert.equal(replay.data.deleted_count,3);
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_audit WHERE action='DELETE_ALL'").n,1,
      "same operation_id replay must not add another audit/outbox");
    const ack=await h.call("POST","/obpp1291/outbox/ack",{
      event_key:clearEvent.event_key,kind:"RECORD_CLEAR",ref_id:clearEvent.ref_id,revision:Number(clearEvent.revision)},true);
    assert.equal(ack.status,200);
    const done=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(done.data.status,"DONE");
    assert.equal(done.data.done,3);
    const activeAfter=await h.call("GET","/obpp1291/deletions/active");
    assert.equal(activeAfter.data.operations.some(item=>item.op_id===op),false,
      "progress is done only after Google ACK");
    const created=await h.createRecord("765005");
    assert.equal(created.status,200,"fence lifts only after RECORD_CLEAR ACK");
  }finally{h.close();}
});

test("E065 selected delete tracks Sheet ACK progress, error retry and operation link",async()=>{
  const h=coreFixture();
  try{
    await h.createLocation("QA-E065");
    const ids=[(await h.createRecord("766001")).data.id,(await h.createRecord("766002")).data.id];
    const op=randomUUID();
    const deleted=await h.call("POST","/obpp1291/records/bulk-delete",{operation_id:op,
      items:ids.map(id=>({id,expected_revision:1}))});
    assert.equal(deleted.status,200,JSON.stringify(deleted.data));
    assert.equal(deleted.data.deleted_count,2);
    assert.equal(deleted.data.deletion_op_id,op);
    assert.equal(h.row("SELECT kind FROM obpp_delete_ops WHERE op_id=?",op).kind,"SELECTED");
    assert.equal(h.row("SELECT total FROM obpp_delete_ops WHERE op_id=?",op).total,2);
    const deleteEvents=h.rows("SELECT event_key,kind,ref_id,revision,op_id FROM obpp_outbox WHERE kind='RECORD_DELETE' ORDER BY ref_id");
    assert.equal(deleteEvents.length,2);
    assert.ok(deleteEvents.every(event=>event.op_id===op));
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_outbox WHERE kind='RECORD' AND ref_id IN (?,?)",ids[0],ids[1]).n,0);
    let status=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(status.data.status,"PENDING");
    const claimed=await h.call("POST","/obpp1291/outbox/claim",{lease_token:randomUUID(),limit:100,priority:"BUSINESS"},true);
    const claimedDeletes=claimed.data.items.filter(item=>item.kind==="RECORD_DELETE");
    assert.equal(claimedDeletes.length,2);
    assert.ok(claimedDeletes.every(item=>item.op_id===op&&item.row),
      "claim exposes linked op and real row so progress counts only Sheet work");
    status=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(status.data.status,"SYNCING");
    const first=claimedDeletes[0];
    await h.call("POST","/obpp1291/outbox/ack",{event_key:first.event_key,kind:first.kind,ref_id:first.ref_id,revision:first.revision},true);
    status=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(status.data.done,1);
    assert.equal(status.data.status,"SYNCING");
    await h.call("POST","/obpp1291/outbox/ack",{event_key:first.event_key,kind:first.kind,ref_id:first.ref_id,revision:first.revision},true);
    status=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(status.data.done,1,"duplicate ACK must not inflate progress");
    const failed=await h.call("POST","/obpp1291/outbox/release",{event_key:claimedDeletes[1].event_key},true);
    assert.equal(failed.status,200);
    status=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(status.data.status,"ERROR");
    assert.ok(status.data.retry_at,"retry schedule is durable for progress UI");
    const second=claimedDeletes[1];
    await h.call("POST","/obpp1291/outbox/ack",{event_key:second.event_key,kind:second.kind,ref_id:second.ref_id,revision:second.revision},true);
    status=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(status.data.done,2);
    assert.equal(status.data.status,"DONE");
    assert.equal((await h.call("GET","/obpp1291/deletions/active")).data.operations.some(item=>item.op_id===op),false);
    await h.call("POST","/obpp1291/outbox/finish",{lease_token:claimed.data.items[0]?.lease_token||""},true).catch(()=>{});
  }finally{h.close();}
});

test("E065 single delete progress reaches ERROR on retry and DONE only on ACK; claim limit is 100",async()=>{
  const h=coreFixture();
  try{
    await h.createLocation("QA-E065");
    const rec=await h.createRecord("767001");
    const op=randomUUID();
    const deleted=await h.call("DELETE","/obpp1291/records/"+rec.data.id,{operation_id:op,expected_revision:1});
    assert.equal(deleted.status,200,JSON.stringify(deleted.data));
    assert.equal(deleted.data.deletion_op_id,op);
    assert.equal(h.row("SELECT total FROM obpp_delete_ops WHERE op_id=?",op).total,1);
    const event=h.row("SELECT event_key,kind,ref_id,revision FROM obpp_outbox WHERE kind='RECORD_DELETE' AND ref_id=?",rec.data.id);
    assert.equal(h.row("SELECT op_id FROM obpp_outbox WHERE event_key=?",event.event_key).op_id,op);
    const leaseToken=randomUUID();
    const claim=await h.call("POST","/obpp1291/outbox/claim",{lease_token:leaseToken,limit:500},true);
    assert.equal(claim.data.items.length<=100,true,"outbox claim limit remains bounded at 100");
    const release=await h.call("POST","/obpp1291/outbox/release",{event_key:event.event_key},true);
    assert.equal(release.status,200);
    let status=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(status.data.status,"ERROR");
    const ack=await h.call("POST","/obpp1291/outbox/ack",{event_key:event.event_key,kind:"RECORD_DELETE",ref_id:event.ref_id,revision:event.revision},true);
    assert.equal(ack.status,200);
    status=await h.call("GET","/obpp1291/deletions/status?op_id="+op);
    assert.equal(status.data.status,"DONE");
    assert.equal(status.data.done,1);
  }finally{h.close();}
});

test("E065 location usage, transactional rename cascade, stable sheet_key and old-client guard",async()=>{
  const h=coreFixture();
  try{
    await h.createLocation("QA-OLD");
    const first=await h.createRecord("768001",{location:"QA-OLD"});
    const second=await h.createRecord("768002",{location:"QA-OLD"});
    const usage=await h.call("GET","/obpp1291/locations/QA-OLD/usage");
    assert.equal(usage.status,200);
    assert.equal(usage.data.code,"QA-OLD");
    assert.equal(usage.data.revision,1);
    assert.equal(usage.data.active_record_count,2);
    const stale=await h.call("PATCH","/obpp1291/locations/QA-OLD",{code:"QA-NEW",operation_id:randomUUID(),expected_revision:9});
    assert.equal(stale.status,409);
    assert.equal((await h.call("GET","/obpp1291/locations/QA-OLD/usage")).data.active_record_count,2);
    const legacyBlocked=await h.call("PATCH","/obpp1291/locations/QA-OLD",{code:"QA-NEW",operation_id:randomUUID()});
    assert.equal(legacyBlocked.status,409);
    assert.equal(legacyBlocked.data.error,"LOCATION_RENAME_REQUIRES_APP_UPDATE");
    const op=randomUUID();
    const renamed=await h.call("PATCH","/obpp1291/locations/QA-OLD",{code:"QA-NEW",operation_id:op,expected_revision:1});
    assert.equal(renamed.status,200,JSON.stringify(renamed.data));
    assert.equal(renamed.data.code,"QA-NEW");
    assert.equal(renamed.data.revision,2);
    assert.equal(renamed.data.updated_record_count,2);
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_locations WHERE code='QA-OLD'").n,0);
    const locationRow=h.row("SELECT code,sheet_key,revision FROM obpp_locations WHERE code='QA-NEW'");
    assert.equal(locationRow.sheet_key,"QA-OLD","stable Google identity survives rename");
    const updated=h.rows("SELECT id,location,revision,updated_at,sync_status,actor_id,actor_name FROM obpp_records WHERE id IN (?,?) ORDER BY id",first.data.id,second.data.id);
    assert.ok(updated.every(row=>row.location==="QA-NEW"&&row.revision===2&&row.sync_status==="PENDING"));
    assert.ok(updated.every(row=>row.updated_at&&row.actor_id==="qa_e065_fake_user"&&row.actor_name));
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_outbox WHERE kind='RECORD' AND revision=2").n,2);
    for(const id of [first.data.id,second.data.id]){
      const changes=h.rows("SELECT action,snapshot FROM obpp_record_changes WHERE record_id=? ORDER BY seq ASC",id);
      assert.equal(changes.length,2);
      const latest=JSON.parse(changes[1].snapshot);
      assert.equal(latest.location,"QA-NEW");
    }
    const audit=h.row("SELECT action,note FROM obpp_audit WHERE action='LOCATION_RENAME' ORDER BY time DESC LIMIT 1");
    assert.equal(audit.action,"LOCATION_RENAME");
    assert.match(audit.note,/2/,"rename audit records affected record count");
    await h.createLocation("QA-EMPTY");
    const legacyEmpty=await h.call("PATCH","/obpp1291/locations/QA-EMPTY",{code:"QA-EMPTY2",operation_id:randomUUID()});
    assert.equal(legacyEmpty.status,200,"no-record legacy rename remains allowed");
    assert.equal(legacyEmpty.data.revision,2);
    const secondRename=await h.call("PATCH","/obpp1291/locations/QA-NEW",{code:"QA-NEW2",operation_id:randomUUID(),expected_revision:2});
    assert.equal(secondRename.status,200);
    assert.equal(secondRename.data.updated_record_count,2);
    assert.equal(h.row("SELECT sheet_key FROM obpp_locations WHERE code='QA-NEW2'").sheet_key,"QA-OLD");
    assert.equal(h.row("SELECT COUNT(*) AS n FROM obpp_records WHERE location='QA-NEW2' AND revision=3").n,2);
  }finally{h.close();}
});

test("E065 duplicate DO warning returns historical count including deleted and active",async()=>{
  const h=coreFixture();
  try{
    await h.createLocation("QA-E065");
    const first=await h.createRecord("769001");
    const duplicateOp=randomUUID();
    const duplicatePayload={operation_id:duplicateOp,raw_scan:"Người dùng nhập thủ công",
      store_code:"QA65",do_code:"769001",total_parcels:2,parcel_index:null,
      location:"QA-E065",note:"DUP"};
    const duplicate=await h.call("POST","/obpp1291/records",duplicatePayload);
    assert.equal(duplicate.status,409);
    assert.equal(duplicate.data.error,"DUPLICATE_RECORD");
    assert.equal(duplicate.data.do_code,"769001");
    assert.equal(duplicate.data.duplicate_count,1);
    const confirmed=await h.call("POST","/obpp1291/records",{...duplicatePayload,allow_duplicate_do:true});
    assert.equal(confirmed.status,200,JSON.stringify(confirmed.data));
    const secondDuplicate=await h.call("POST","/obpp1291/records",{...duplicatePayload,operation_id:randomUUID()});
    assert.equal(secondDuplicate.status,409);
    assert.equal(secondDuplicate.data.duplicate_count,2);
    const deleted=await h.call("DELETE","/obpp1291/records/"+first.data.id,{operation_id:randomUUID(),expected_revision:1});
    assert.equal(deleted.status,200);
    const afterDelete=await h.call("POST","/obpp1291/records",{...duplicatePayload,operation_id:randomUUID()});
    assert.equal(afterDelete.status,409);
    assert.equal(afterDelete.data.duplicate_count,2,
      "deleted creation remains counted through audit history with at least active fallback");
    const other=await h.createRecord("769002");
    const editOp=randomUUID();
    const editPayload={operation_id:editOp,raw_scan:"Người dùng nhập thủ công",
      store_code:"QA65",do_code:"769001",total_parcels:2,parcel_index:null,
      location:"QA-E065",note:"EDIT_DUP",expected_revision:1};
    const editDuplicate=await h.call("PATCH","/obpp1291/records/"+other.data.id,editPayload);
    assert.equal(editDuplicate.status,409);
    assert.equal(editDuplicate.data.error,"DUPLICATE_RECORD");
    assert.equal(editDuplicate.data.duplicate_count,2);
    assert.equal(editDuplicate.data.do_code,"769001");
    const editConfirmed=await h.call("PATCH","/obpp1291/records/"+other.data.id,{...editPayload,allow_duplicate_do:true});
    assert.equal(editConfirmed.status,200,JSON.stringify(editConfirmed.data));
  }finally{h.close();}
});

test("E065 Sheets drains 150 events with 100-event claim, one 100-row batch, then rest",async()=>{
  const events=Array.from({length:150},(_,i)=>sheetRecord(randomUUID(),i+1));
  const h=sheetFixture(events);
  const first=await h.drain(h.env);
  assert.equal(first.processed,100,"one invocation claims and drains at most 100 events");
  assert.equal(first.remaining,50);
  assert.deepEqual(h.calls.claimLimits,[100]);
  assert.equal(h.tabs.get("Ghi nhận Rớt").length,100);
  assert.equal(h.calls.writes,1,"100 same-kind rows share one Google batchUpdate");
  assert.equal(h.calls.sheetBatches.length,1);
  assert.equal(h.calls.sheetBatches[0].length,100);
  assert.ok(h.calls.sheetBatches[0].every(kind=>kind==="updateCells"));
  const second=await h.drain(h.env);
  assert.equal(second.processed,50);
  assert.equal(second.remaining,0);
  assert.equal(h.tabs.get("Ghi nhận Rớt").length,150);
});

test("E065 clear-all Sheet mirror deletes only business A:K range, verifies empty, preserves header and ACKs once",async()=>{
  const rows=[["old-id-1","","","","","","","","","",""],["old-id-2","","","","","","","","","",""]];
  const op=randomUUID();
  const h=sheetFixture([{event_key:"RECORD_CLEAR:"+op+":1",kind:"RECORD_CLEAR",ref_id:op,revision:1,op_id:op,row:{op_id:op}}],{recordRows:rows});
  const headerBefore=[...h.headers.get("Ghi nhận Rớt")];
  const out=await h.drain(h.env);
  assert.equal(out.processed,1);
  assert.equal(out.remaining,0);
  assert.equal(h.calls.acks,1);
  assert.equal(h.tabs.get("Ghi nhận Rớt").length,0);
  assert.deepEqual(h.headers.get("Ghi nhận Rớt"),headerBefore);
  const deletes=h.calls.operations.filter(operation=>operation.kind==="deleteRange");
  assert.equal(deletes.length,1,"a full clear is one scoped deleteRange request");
  const range=deletes[0].payload.range;
  assert.equal(range.startRowIndex,1);
  assert.equal(range.endRowIndex,rows.length+1);
  assert.equal(range.startColumnIndex,0);
  assert.equal(range.endColumnIndex,11);
  assert.equal(deletes[0].payload.shiftDimension,"ROWS");
});

test("E065 clear-all Sheet mirror never ACKs when verification still finds a business row",async()=>{
  const rows=[["still-here","","","","","","","","","",""]];
  const op=randomUUID();
  const h=sheetFixture([{event_key:"RECORD_CLEAR:"+op+":1",kind:"RECORD_CLEAR",ref_id:op,revision:1,op_id:op,row:{op_id:op}}],{recordRows:rows,ignoreDelete:true});
  const out=await h.drain(h.env);
  assert.equal(out.processed,0);
  assert.equal(out.error_code,"OBPP_SHEET_CLEAR_VERIFY_FAILED");
  assert.equal(h.calls.acks,0,"no fake completion before A:K is verified empty");
  assert.ok(h.calls.releases>=1);
  assert.equal(h.queue[0].status,"PENDING");
  assert.equal(h.tabs.get("Ghi nhận Rớt").length,1);
});

test("E065 Android/Worker source contracts for v13 clear progress, location rename and duplicate dialog",()=>{
  for(const term of [
    "records/bulk-delete-all","/deletions/active","/deletions/status?op_id=",
    "/usage","SHEET_CLEAR_PENDING","Đã xóa trên Cloud","Đang xóa toàn bộ trên Google Sheet",
    "Đã xóa xong trên Cloud và Google Sheet","Google Sheet chưa xóa xong — đang thử lại",
    "Thử lại đồng bộ","Đang xóa trên Google Sheet:","setCancelable(false)",
    "Xóa toàn bộ dữ liệu Ghi nhận Rớt","đã từng ghi nhận rớt","duplicate_count",
    "setNegativeButton(\"Bỏ qua\"","saveRecord(true)","expected_revision"
  ])assert.ok(appSource.includes(term),term);
  assert.match(sheetsSource,/syncClearGroup/);
  assert.ok(sheetsSource.includes("items.length>100"));
  assert.ok(sheetsSource.includes("limit:100"));
  assert.ok(sheetsSource.includes("OBPP_SHEET_CLEAR_VERIFY_FAILED"));
  for(const term of ["/records/bulk-delete-all","/deletions/status","/deletions/active",
    "SHEET_CLEAR_PENDING","/usage","LOCATION_RENAME_REQUIRES_APP_UPDATE","duplicate_count","Math.min(100,"])
    assert.ok(coreSource.includes(term),term);
});

test("E065 release gate pins reviewed source, requires E065 marker and preserves exact release scope",()=>{
  for(const term of [
    "E065_KEY", "e065_obpp_delete_sync_location_release",
    "OWNER_20261228_D172_E065_DELETE_SYNC_LOCATION",
    "D172-E065_RELEASE:", "release-metadata-only",
    "reviewed source is not an ancestor of HEAD",
    "non-release path changed after reviewed source",
    "missing exact Owner dispatch confirmation"
  ])assert.ok(gateSource.includes(term),term);
  assert.ok(releaseWorkflow.includes("expected_worker_sha=\"$GITHUB_SHA\""));
  assert.ok(releaseWorkflow.includes("e065_obpp_delete_sync_location_release.status==\"OWNER_EXPLICIT_DEPLOY_APPROVED\""));
  assert.ok(deployWorkflow.includes("D172-E065_RELEASE:*"));
  assert.ok(deployWorkflow.includes("python3 tools/d172_release_gate.py --component worker"));
});
