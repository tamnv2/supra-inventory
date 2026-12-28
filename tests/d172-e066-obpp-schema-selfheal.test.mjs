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
const gateSource=readFileSync(new URL("../tools/d172_release_gate.py",import.meta.url),"utf8");
const deployWorkflow=readFileSync(new URL("../.github/workflows/deploy-beta.yml",import.meta.url),"utf8");

const compiled=ts.transpileModule(coreSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const coreExports={};
vm.runInNewContext(compiled,{exports:coreExports,Request,Response,Headers,URL,Date,console,JSON,crypto:{randomUUID}});
const {isObppSchemaReady,handleObppCoreRequest}=coreExports;

/** Build a real SQLite DB matching Production pre-E065 (v12) state where
 * core.ts::isExistingSchemaReady() returns true and skips initializeObppSchema(). */
function createPreE065Database(){
  const db=new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE users(user_id TEXT PRIMARY KEY,display_name TEXT NOT NULL);
    CREATE TABLE obpp_sessions(uid TEXT PRIMARY KEY,generation INTEGER NOT NULL DEFAULT 0,token_hash TEXT,issued_at_ms INTEGER NOT NULL DEFAULT 0);
    CREATE UNIQUE INDEX obpp_session_hash_idx ON obpp_sessions(token_hash);
    CREATE TABLE obpp_manual_sync_cooldown(actor_id TEXT PRIMARY KEY,last_ms INTEGER NOT NULL);
    CREATE TABLE obpp_records(
      id TEXT PRIMARY KEY,raw_scan TEXT NOT NULL,store_code TEXT NOT NULL,do_code TEXT NOT NULL,
      total_parcels INTEGER NOT NULL,parcel_index INTEGER,location TEXT NOT NULL,
      date_vn TEXT NOT NULL,time_vn TEXT NOT NULL,actor_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,sync_status TEXT NOT NULL DEFAULT 'PENDING',
      actor_name TEXT NOT NULL DEFAULT '',note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX obpp_duplicate_lookup_idx ON obpp_records(store_code,do_code,location,deleted);
    CREATE INDEX obpp_recent_idx ON obpp_records(created_at DESC);
    CREATE INDEX obpp_records_page_idx ON obpp_records(created_at DESC,id DESC);
    CREATE TABLE obpp_locations(
      code TEXT PRIMARY KEY,active INTEGER NOT NULL DEFAULT 1,revision INTEGER NOT NULL,
      actor_id TEXT NOT NULL,updated_at TEXT NOT NULL,sheet_key TEXT,actor_name TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE obpp_migrations(key TEXT PRIMARY KEY);
    INSERT INTO obpp_migrations(key) VALUES('ACTOR_DISPLAY_V1'),('HARD_DELETE_LEGACY_V1'),('LOCATION_SHEET_KEY_V1');
    CREATE TABLE obpp_sheet_deletes(kind TEXT NOT NULL,ref_id TEXT NOT NULL,sheet_key TEXT NOT NULL,revision INTEGER NOT NULL,deleted_at TEXT NOT NULL,PRIMARY KEY(kind,ref_id));
    CREATE TABLE obpp_sheet_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE obpp_operations(op_id TEXT PRIMARY KEY,response_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE obpp_audit(id TEXT PRIMARY KEY,record_id TEXT NOT NULL,action TEXT NOT NULL,revision INTEGER NOT NULL,time TEXT NOT NULL,actor TEXT NOT NULL,note TEXT NOT NULL);
    CREATE TABLE obpp_outbox(
      event_key TEXT PRIMARY KEY,kind TEXT NOT NULL,ref_id TEXT NOT NULL,
      revision INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'PENDING',
      claimed_until INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL
    );
    CREATE INDEX obpp_pending_idx ON obpp_outbox(status,created_at);
    CREATE TABLE obpp_sync_lock(name TEXT PRIMARY KEY,owner TEXT NOT NULL,expires_at INTEGER NOT NULL);
    CREATE TABLE obpp_sync_failures(event_key TEXT PRIMARY KEY,attempts INTEGER NOT NULL DEFAULT 0,last_failure_at TEXT NOT NULL,retry_after_ms INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE obpp_record_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,record_id TEXT NOT NULL,action TEXT NOT NULL,snapshot TEXT,changed_at TEXT NOT NULL);
  `);
  const existingRecordId=randomUUID();
  db.prepare("INSERT INTO obpp_locations(code,active,revision,actor_id,updated_at,sheet_key,actor_name) VALUES(?,1,1,?,?,?,?)")
    .run("ZONE-A1","admin:legacy","2026-12-20T01:00:00.000Z","ZONE-A1","Legacy User");
  db.prepare(`INSERT INTO obpp_records(id,raw_scan,store_code,do_code,total_parcels,parcel_index,location,note,
    date_vn,time_vn,actor_id,actor_name,revision,created_at,updated_at,deleted,sync_status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,0,'SYNCED')`)
    .run(existingRecordId,"Người dùng nhập thủ công","ST01","20261220001",2,null,"ZONE-A1","LEGACY_ROW",
      "20/12/2026","08:00:00","admin:legacy","Legacy User","2026-12-20T01:00:00.000Z","2026-12-20T01:00:00.000Z");
  db.prepare("INSERT INTO obpp_outbox(event_key,kind,ref_id,revision,status,created_at) VALUES(?,?,?,?,?,?)")
    .run("RECORD:"+existingRecordId+":1","RECORD",existingRecordId,1,"PENDING","2026-12-20T01:00:00.000Z");
  return {db,existingRecordId};
}

function wrapState(db,queries=[]){
  return {storage:{
    sql:{exec(query,...params){
      queries.push(query);
      const st=db.prepare(query);
      const rows=st.columns().length?st.all(...params):(st.run(...params),[]);
      return {toArray(){return rows;}};
    }},
    transactionSync(fn){
      db.exec("SAVEPOINT d172_e066");
      try{const out=fn();db.exec("RELEASE d172_e066");return out;}
      catch(error){db.exec("ROLLBACK TO d172_e066");db.exec("RELEASE d172_e066");throw error;}
    }
  }};
}

async function callCore(state,method,path,body,internal=false){
  const request=new Request("https://inventory-core.internal"+path,{
    method,
    headers:{
      "x-obpp-user-id":"qa_e066_user","x-obpp-user-role":"ADMIN",
      ...(internal?{"x-obpp-internal":"sync"}:{}),
      ...(body?{"content-type":"application/json"}:{})
    },
    ...(body?{body:JSON.stringify(body)}:{})
  });
  const response=await handleObppCoreRequest(state,request);
  assert.ok(response instanceof Response);
  return {status:response.status,data:await response.json()};
}

test("D172-E066: pre-E065 Production DB self-heals on first v13 request without data loss",async()=>{
  const {db,existingRecordId}=createPreE065Database();
  const state=wrapState(db);
  assert.equal(isObppSchemaReady(state),false,"pre-E065 DB lacks obpp_delete_ops and obpp_outbox.op_id");

  // Exact call that OBPP v13 issues on onResume() / refreshAll()
  const active=await callCore(state,"GET","/obpp1291/deletions/active");
  assert.equal(active.status,200,JSON.stringify(active.data));
  assert.deepEqual(active.data,{operations:[]});
  assert.equal(isObppSchemaReady(state),true,"self-heal creates missing table, column and indexes");

  // Pre-existing business data and pending outbox row stay intact
  const kept=db.prepare("SELECT do_code,location,sync_status FROM obpp_records WHERE id=?").get(existingRecordId);
  assert.equal(kept.do_code,"20261220001");
  assert.equal(kept.location,"ZONE-A1");
  assert.equal(kept.sync_status,"SYNCED");
  const legacyOutbox=db.prepare("SELECT event_key,op_id FROM obpp_outbox WHERE ref_id=?").get(existingRecordId);
  assert.equal(legacyOutbox.event_key,"RECORD:"+existingRecordId+":1");
  assert.equal(legacyOutbox.op_id,null);

  // Create record, claim outbox, and clear-all all succeed after self-heal
  const created=await callCore(state,"POST","/obpp1291/records",{
    operation_id:randomUUID(),raw_scan:"Người dùng nhập thủ công",
    store_code:"ST01",do_code:"20261229001",total_parcels:1,parcel_index:null,
    location:"ZONE-A1",note:"E066_TEST"
  });
  assert.equal(created.status,200,JSON.stringify(created.data));

  const claimed=await callCore(state,"POST","/obpp1291/outbox/claim",{lease_token:randomUUID(),limit:10},true);
  assert.equal(claimed.status,200,JSON.stringify(claimed.data));
  assert.ok(claimed.data.items.length>=1);

  const clearOp=randomUUID();
  const cleared=await callCore(state,"POST","/obpp1291/records/bulk-delete-all",{operation_id:clearOp});
  assert.equal(cleared.status,200,JSON.stringify(cleared.data));
  assert.equal(cleared.data.deleted_count,2);
  assert.equal(cleared.data.deletion_op_id,clearOp);
  db.close();
});

test("D172-E066: warm isolate after cold restart uses read-only probe once then RAM WeakSet cache",async()=>{
  const {db}=createPreE065Database();
  const firstBoot=wrapState(db);
  const migrated=await callCore(firstBoot,"GET","/obpp1291/deletions/active");
  assert.equal(migrated.status,200);

  // Simulate DO eviction + cold boot with a fresh DurableObjectState wrapper on the same SQLite DB
  const bootQueries=[];
  const secondBoot=wrapState(db,bootQueries);
  const firstReq=await callCore(secondBoot,"GET","/obpp1291/deletions/active");
  assert.equal(firstReq.status,200);
  assert.ok(bootQueries.every(q=>!/^\s*(CREATE|ALTER|INSERT|UPDATE|DELETE|DROP)\b/i.test(q)),
    "upgraded DB must never rerun DDL or writes on restart");
  assert.ok(bootQueries.some(q=>q.includes("sqlite_master")),"first request after restart checks readiness");

  bootQueries.length=0;
  const secondReq=await callCore(secondBoot,"GET","/obpp1291/deletions/active");
  assert.equal(secondReq.status,200);
  assert.ok(bootQueries.every(q=>!q.includes("sqlite_master") && !q.includes("PRAGMA table_info")),
    "subsequent requests in the same isolate must hit WeakSet cache with zero metadata queries");
  db.close();
});

test("D172-E066: fatal SQLite storage error fails closed instead of triggering migration",()=>{
  const broken={storage:{sql:{exec(){throw new Error("out of memory: SQLITE_NOMEM");}}}};
  assert.throws(()=>isObppSchemaReady(broken),/SQLITE_NOMEM/);
});

test("D172-E066: Worker-only release gate and deploy workflow contracts",()=>{
  for(const term of [
    "E066_KEY","e066_obpp_schema_selfheal_worker_only",
    "OWNER_20261229_D172_E066_OBPP_SCHEMA_SELFHEAL_WORKER_ONLY",
    "D172-E066_WORKER_ONLY:","E066 is Worker-only; component denied:"
  ])assert.ok(gateSource.includes(term),term);
  assert.ok(deployWorkflow.includes("D172-E066_WORKER_ONLY:*"));
});
