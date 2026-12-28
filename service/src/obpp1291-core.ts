/** D172 isolated authoritative namespace: never mutates shortage/picklist tables. */
type Row = Record<string, SqlStorageValue>;
const allowedRoles = new Set(["ADMIN","PICKPACK_ADMIN","ROOT","OBPP_COORDINATOR"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const storeRx = /^[A-Z0-9-]{1,24}$/;
const doRx = /^[0-9]{1,24}$/;

function reply(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
const now = () => new Date().toISOString();
function dayTime(iso: string): { day: string; time: string } {
  const vn = new Date(Date.parse(iso) + 7 * 3600_000).toISOString();
  return { day: vn.slice(8,10)+"/"+vn.slice(5,7)+"/"+vn.slice(0,4), time:vn.slice(11,19) };
}
function text(v: unknown, max = 512): string { return String(v ?? "").trim().slice(0,max); }
function position(v: unknown): string {
  const value = text(v,65).toUpperCase();
  if (!value || value.length>60 || /[\r\n\u0000-\u001f]/.test(value)) throw Error("INVALID_POSITION");
  return value;
}
function int(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n<1 || n>999999) throw Error("INVALID_TOTAL");
  return n;
}
function noteText(value:unknown):string {
  const valueText=String(value??"").replace(/\r\n?/g,"\n").trim();
  if(valueText.length>500 || /[\u0000-\u0009\u000B-\u001F\u007F]/.test(valueText))throw Error("INVALID_NOTE");
  return valueText;
}
/** Duplicate DO warning is atomic in POST/PATCH. Legacy clients are denied by
 * default; only an explicitly confirmed OBPP request may add another record.
 * Hard-deleted DOs can be entered again, existing records are never overwritten. */
function duplicateDo(state:DurableObjectState,doCode:string,excludeId=""):boolean {
  return Boolean(state.storage.sql.exec<Row>(
    "SELECT id FROM obpp_records WHERE deleted=0 AND do_code=? AND id<>? LIMIT 1",
    doCode,excludeId).toArray()[0]);
}
function parcel(body: Record<string, unknown>) {
  const store_code=text(body.store_code,60).toUpperCase();
  const do_code=text(body.do_code,40);
  const total_parcels=int(body.total_parcels);
  const parcel_index=body.parcel_index==null?null:int(body.parcel_index);
  const raw_scan=text(body.raw_scan,513);
  if (!storeRx.test(store_code)||!doRx.test(do_code)||raw_scan.length>512) throw Error("INVALID_FIELDS");
  if (parcel_index && parcel_index>total_parcels) throw Error("INVALID_ORDINAL");
  if(raw_scan==="Người dùng nhập thủ công"&&parcel_index!==null)throw Error("INVALID_ORDINAL");
  if(raw_scan && raw_scan!=="Người dùng nhập thủ công"){
    const parts=raw_scan.split("|");
    if(parts.length!==6 || parts.some(p=>!p.trim()))throw Error("INVALID_QR");
    const match=/^([0-9]+)\/([0-9]+)$/.exec(parts[5].trim());
    if(!match || int(match[1])>int(match[2]))throw Error("INVALID_QR");
    if(!storeRx.test(parts[0].trim().toUpperCase())||!doRx.test(parts[1].trim()))throw Error("INVALID_QR");
  }
  return {store_code,do_code,total_parcels,parcel_index,raw_scan,location:position(body.location),note:noteText(body.note)};
}
/** Historical warning count: active/legacy rows plus every audited creation, so
 * hard-deleted records remain in the duplicate warning without a schema dump. */
function duplicateDoCount(state:DurableObjectState,doCode:string,excludeId=""):number {
  const sql=state.storage.sql;
  const active=Number(sql.exec<Row>(
    "SELECT COUNT(*) AS n FROM obpp_records WHERE deleted=0 AND do_code=? AND id<>?",doCode,excludeId).toArray()[0]?.n||0);
  const audited=Number(sql.exec<Row>(
    "SELECT COUNT(*) AS n FROM obpp_audit WHERE note=? AND action IN ('CREATE','CREATE_DUPLICATE_CONFIRMED')",doCode).toArray()[0]?.n||0);
  return Math.max(active,audited);
}
function visibleRecord(r: Row) {
  return { id:r.id,raw_scan:r.raw_scan,store_code:r.store_code,do_code:r.do_code,
    total_parcels:r.total_parcels,parcel_index:r.parcel_index, location:r.location, note:r.note,
    date_vn:r.date_vn,time_vn:r.time_vn,actor_id:r.actor_id,actor_name:r.actor_name,
    revision:r.revision,sync_status:r.sync_status,created_at:r.created_at,updated_at:r.updated_at,deleted:Boolean(r.deleted) };
}
/** Commit-ordered, immutable history deltas; SQLite transaction is the only authority. */
function trackRecordChange(state:DurableObjectState,id:string,action:"UPSERT"|"DELETE"):void {
  const row=action==="UPSERT"?state.storage.sql.exec<Row>(
    "SELECT * FROM obpp_records WHERE id=? AND deleted=0",id).toArray()[0]:undefined;
  state.storage.sql.exec(
    "INSERT INTO obpp_record_changes(record_id,action,snapshot,changed_at) VALUES(?,?,?,?)",
    id,action,row?JSON.stringify(visibleRecord(row)):null,now());
}
/** E063: one-time, bounded repair for histories hydrated BEFORE normal
 * Google ACKs emitted a change event. No extra Worker request and no Sheet I/O.
 * 100 IDs per existing /records/changes request, resume by immutable UUID. */
function backfillLegacyObppSyncBadges(state:DurableObjectState):void {
  const sql=state.storage.sql,key="E063_LEGACY_SYNC_BADGE_JOURNAL_V1";
  const prior=sql.exec<Row>("SELECT value FROM obpp_sheet_state WHERE key=?",key).toArray()[0];
  const cursor=String(prior?.value||"");
  if(cursor==="DONE")return;
  state.storage.transactionSync(()=>{
    const current=sql.exec<Row>("SELECT value FROM obpp_sheet_state WHERE key=?",key).toArray()[0];
    const after=String(current?.value||"");
    if(after==="DONE")return;
    // Index belongs only to the existing D172 journal; no Inventory table edit.
    sql.exec("CREATE INDEX IF NOT EXISTS obpp_changes_record_latest_idx ON obpp_record_changes(record_id,seq DESC)");
    const items=sql.exec<Row>(
      "SELECT id,sync_status FROM obpp_records WHERE deleted=0 AND sync_status IN ('SYNCED','ERROR') AND id>? ORDER BY id ASC LIMIT 101",after
    ).toArray();
    for(const item of items.slice(0,100)){
      const id=String(item.id),liveStatus=String(item.sync_status);
      const latest=sql.exec<Row>(
        "SELECT snapshot FROM obpp_record_changes WHERE record_id=? AND action='UPSERT' ORDER BY seq DESC LIMIT 1",id
      ).toArray()[0];
      let journalStatus="";
      try{journalStatus=String(JSON.parse(String(latest?.snapshot||"{}")).sync_status||"");}
      catch{journalStatus="";}
      if(journalStatus!==liveStatus)trackRecordChange(state,id,"UPSERT");
    }
    const next=items.length>100?String(items[99].id):"DONE";
    sql.exec("INSERT INTO obpp_sheet_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",key,next);
  });
}

function maxObppChangeSeq(state:DurableObjectState):number {
  const row=state.storage.sql.exec<Row>(
    "SELECT COALESCE(MAX(seq),0) AS seq FROM obpp_record_changes").toArray()[0];
  return Number(row?.seq||0);
}
function listCursor(raw:string):{at:string;id:string}|null {
  const pos=raw.lastIndexOf("#"),at=raw.slice(0,pos),id=raw.slice(pos+1);
  return pos>0 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at) && uuid.test(id)
    ?{at,id}:null;
}
function actor(req: Request) {
  const userId=text(req.headers.get("x-obpp-user-id"),128);
  const role=text(req.headers.get("x-obpp-user-role"),30);
  if (!userId||!allowedRoles.has(role))throw Error("UNAUTHORIZED");
  return userId;
}
function actorName(req: Request): string {
  const name=text(req.headers.get("x-obpp-user-name"),120);
  return name || String(req.headers.get("x-obpp-user-id")||"").split(":").pop() || "Người dùng";
}
function operation(body: Record<string,unknown>): string {
  const op=text(body.operation_id,70);
  if(!uuid.test(op))throw Error("INVALID_OPERATION_ID");
  return op;
}
function event(state: DurableObjectState, id: string, kind: string, ref: string, revision: number, opId?: string) {
  state.storage.sql.exec(
    "INSERT OR IGNORE INTO obpp_outbox(event_key,kind,ref_id,revision,status,created_at,op_id) VALUES(?,?,?,?,?,?,?)",
    id,kind,ref,revision,"PENDING",now(),opId??null);
}
function audit(state: DurableObjectState, recordId:string, action:string, revision:number, userId:string, note:string): string {
  const id=crypto.randomUUID(), timestamp=now();
  state.storage.sql.exec(
    "INSERT INTO obpp_audit(id,record_id,action,revision,time,actor,note) VALUES(?,?,?,?,?,?,?)",
    id,recordId,action,revision,timestamp,userId,note.slice(0,160));
  event(state, "AUDIT:"+id, "AUDIT", id, revision);
  return id;
}
function writeResult(state: DurableObjectState, op:string, response: unknown) {
  state.storage.sql.exec("INSERT INTO obpp_operations(op_id,response_json,created_at) VALUES(?,?,?)",op,JSON.stringify(response),now());
}
function previousResult(state:DurableObjectState,op:string):unknown|null{
  const r=state.storage.sql.exec<Row>("SELECT response_json FROM obpp_operations WHERE op_id=?",op).toArray()[0];
  return r?JSON.parse(String(r.response_json)):null;
}
function deleteOpView(row:Row){
  return {op_id:String(row.op_id),kind:String(row.kind),total:Number(row.total),done:Number(row.done),
    status:String(row.status),retry_at:row.retry_at?String(row.retry_at):null,
    created_at:String(row.created_at),updated_at:String(row.updated_at)};
}
function createDeleteOp(state:DurableObjectState,opId:string,kind:"ALL"|"SELECTED",userId:string,total:number):void{
  const stamp=now();
  state.storage.sql.exec("INSERT OR IGNORE INTO obpp_delete_ops(op_id,kind,actor_id,total,done,status,retry_at,created_at,updated_at) VALUES(?,?,?,?,0,'PENDING',NULL,?,?)",
    opId,kind,userId,total,stamp,stamp);
}


/** Permanent business-row deletion; only minimal audit/idempotent delete intent remain. */
function hardDelete(state:DurableObjectState,kind:"RECORD"|"LOCATION",refId:string,revision:number,
  userId:string,opId?:string):void{
  const sql=state.storage.sql;
  const table=kind==="RECORD"?"obpp_records":"obpp_locations";
  const column=kind==="RECORD"?"id":"code";
  const row=sql.exec<Row>(`SELECT * FROM ${table} WHERE ${column}=?`,refId).toArray()[0];
  if(!row || Number(row.revision)!==revision-1)throw Error("CONCURRENT_DELETE");
  const sheetKey=String(kind==="LOCATION"?(row.sheet_key||refId):refId);
  // Never let a pre-delete append/update retry resurrect the deleted row.
  sql.exec("DELETE FROM obpp_sync_failures WHERE event_key IN (SELECT event_key FROM obpp_outbox WHERE kind=? AND ref_id=?)",kind,refId);
  sql.exec("DELETE FROM obpp_outbox WHERE kind=? AND ref_id=?",kind,refId);
  sql.exec(`DELETE FROM ${table} WHERE ${column}=?`,refId);
  if(kind==="RECORD")trackRecordChange(state,refId,"DELETE");
  sql.exec("INSERT INTO obpp_sheet_deletes(kind,ref_id,sheet_key,revision,deleted_at) VALUES(?,?,?,?,?) ON CONFLICT(kind,ref_id) DO UPDATE SET sheet_key=excluded.sheet_key,revision=excluded.revision,deleted_at=excluded.deleted_at",
    kind,refId,sheetKey,revision,now());
  audit(state,refId,kind==="RECORD"?"DELETE":"LOCATION_DELETE",revision,userId,"");
  event(state,kind+"_DELETE:"+refId+":"+revision,kind+"_DELETE",refId,revision,opId);
}

export function initializeObppSchema(state:DurableObjectState):void{
  const sql=state.storage.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS obpp_sessions(uid TEXT PRIMARY KEY,generation INTEGER NOT NULL DEFAULT 0)");
  const sessionCols=sql.exec<Row>("PRAGMA table_info(obpp_sessions)").toArray();
  if(!sessionCols.some(c=>String(c.name)==="token_hash"))
    sql.exec("ALTER TABLE obpp_sessions ADD COLUMN token_hash TEXT");
  if(!sessionCols.some(c=>String(c.name)==="issued_at_ms"))
    sql.exec("ALTER TABLE obpp_sessions ADD COLUMN issued_at_ms INTEGER NOT NULL DEFAULT 0");
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS obpp_session_hash_idx ON obpp_sessions(token_hash)");
  sql.exec("CREATE TABLE IF NOT EXISTS obpp_manual_sync_cooldown(actor_id TEXT PRIMARY KEY, last_ms INTEGER NOT NULL)");
  sql.exec(`CREATE TABLE IF NOT EXISTS obpp_records(
    id TEXT PRIMARY KEY, raw_scan TEXT NOT NULL, store_code TEXT NOT NULL, do_code TEXT NOT NULL,
    total_parcels INTEGER NOT NULL,parcel_index INTEGER,location TEXT NOT NULL,
    date_vn TEXT NOT NULL,time_vn TEXT NOT NULL,actor_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,sync_status TEXT NOT NULL DEFAULT 'PENDING')`);
  const recordCols=sql.exec<Row>("PRAGMA table_info(obpp_records)").toArray();
  if(!recordCols.some(c=>String(c.name)==="actor_name"))
    sql.exec("ALTER TABLE obpp_records ADD COLUMN actor_name TEXT NOT NULL DEFAULT ''");
  if(!recordCols.some(c=>String(c.name)==="note"))
    sql.exec("ALTER TABLE obpp_records ADD COLUMN note TEXT NOT NULL DEFAULT ''");
  // Never add a global UNIQUE migration: historical records may already be equal.
  sql.exec("CREATE INDEX IF NOT EXISTS obpp_duplicate_lookup_idx ON obpp_records(store_code,do_code,location,deleted)");
  sql.exec("CREATE INDEX IF NOT EXISTS obpp_do_lookup_idx ON obpp_records(do_code,deleted)");
  sql.exec(`CREATE TABLE IF NOT EXISTS obpp_locations(
    code TEXT PRIMARY KEY,active INTEGER NOT NULL DEFAULT 1,revision INTEGER NOT NULL,
    actor_id TEXT NOT NULL,updated_at TEXT NOT NULL)`);
  const locationCols=sql.exec<Row>("PRAGMA table_info(obpp_locations)").toArray();
  if(!locationCols.some(c=>String(c.name)==="sheet_key"))
    sql.exec("ALTER TABLE obpp_locations ADD COLUMN sheet_key TEXT");
  if(!locationCols.some(c=>String(c.name)==="actor_name"))
    sql.exec("ALTER TABLE obpp_locations ADD COLUMN actor_name TEXT NOT NULL DEFAULT ''");
  sql.exec("UPDATE obpp_locations SET sheet_key=code WHERE sheet_key IS NULL");
  sql.exec("CREATE TABLE IF NOT EXISTS obpp_migrations(key TEXT PRIMARY KEY)");
  if(!sql.exec<Row>("SELECT key FROM obpp_migrations WHERE key='ACTOR_DISPLAY_V1'").toArray().length){
    state.storage.transactionSync(()=>{
      sql.exec(`UPDATE obpp_records SET actor_name=COALESCE(
        (SELECT u.display_name FROM users u WHERE u.user_id=obpp_records.actor_id LIMIT 1),
        CASE WHEN instr(actor_id,':')>0
          THEN substr(actor_id,instr(actor_id,':')+1) ELSE actor_id END)
        WHERE actor_name=''`);
      sql.exec(`UPDATE obpp_locations SET actor_name=COALESCE(
        (SELECT u.display_name FROM users u WHERE u.user_id=obpp_locations.actor_id LIMIT 1),
        CASE WHEN instr(actor_id,':')>0
          THEN substr(actor_id,instr(actor_id,':')+1) ELSE actor_id END)
        WHERE actor_name=''`);
      sql.exec("INSERT OR IGNORE INTO obpp_migrations(key) VALUES('ACTOR_DISPLAY_V1')");
    });
  }
  sql.exec(`CREATE TABLE IF NOT EXISTS obpp_sheet_deletes(
    kind TEXT NOT NULL,ref_id TEXT NOT NULL,sheet_key TEXT NOT NULL,
    revision INTEGER NOT NULL,deleted_at TEXT NOT NULL,
    PRIMARY KEY(kind,ref_id))`);
  sql.exec("CREATE TABLE IF NOT EXISTS obpp_sheet_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS obpp_operations(op_id TEXT PRIMARY KEY,response_json TEXT NOT NULL,created_at TEXT NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS obpp_audit(id TEXT PRIMARY KEY,record_id TEXT NOT NULL,action TEXT NOT NULL,revision INTEGER NOT NULL,time TEXT NOT NULL,actor TEXT NOT NULL,note TEXT NOT NULL)");
  sql.exec(`CREATE TABLE IF NOT EXISTS obpp_outbox(
    event_key TEXT PRIMARY KEY,kind TEXT NOT NULL,ref_id TEXT NOT NULL,
    revision INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'PENDING',claimed_until INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL)`);
  const outboxCols=sql.exec<Row>("PRAGMA table_info(obpp_outbox)").toArray();
  if(!outboxCols.some(c=>String(c.name)==="op_id"))
    sql.exec("ALTER TABLE obpp_outbox ADD COLUMN op_id TEXT");
  sql.exec("CREATE INDEX IF NOT EXISTS obpp_outbox_op_idx ON obpp_outbox(op_id)");
  sql.exec(`CREATE TABLE IF NOT EXISTS obpp_delete_ops(
    op_id TEXT PRIMARY KEY,kind TEXT NOT NULL,actor_id TEXT NOT NULL,total INTEGER NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'PENDING',retry_at TEXT,
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`);
  sql.exec("CREATE INDEX IF NOT EXISTS obpp_delete_ops_status_idx ON obpp_delete_ops(status,created_at DESC)");
  sql.exec("CREATE TABLE IF NOT EXISTS obpp_sync_lock(name TEXT PRIMARY KEY,owner TEXT NOT NULL,expires_at INTEGER NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS obpp_sync_failures(event_key TEXT PRIMARY KEY,attempts INTEGER NOT NULL DEFAULT 0,last_failure_at TEXT NOT NULL,retry_after_ms INTEGER NOT NULL DEFAULT 0)");
  // E022 one-time, idempotent cleanup of legacy v4 soft-deleted rows.
  // Preserve the minimal delete intent so Google can physically remove each row.
  if(!sql.exec<Row>("SELECT key FROM obpp_migrations WHERE key='HARD_DELETE_LEGACY_V1'").toArray().length){
    state.storage.transactionSync(()=>{
      const legacy=sql.exec<Row>("SELECT id,revision,updated_at FROM obpp_records WHERE deleted=1").toArray();
      for(const row of legacy){
        const id=String(row.id),revision=Number(row.revision);
        sql.exec("DELETE FROM obpp_sync_failures WHERE event_key IN (SELECT event_key FROM obpp_outbox WHERE kind='RECORD' AND ref_id=?)",id);
        sql.exec("DELETE FROM obpp_outbox WHERE kind='RECORD' AND ref_id=?",id);
        sql.exec("INSERT OR IGNORE INTO obpp_sheet_deletes(kind,ref_id,sheet_key,revision,deleted_at) VALUES('RECORD',?,?,?,?)",id,id,revision,String(row.updated_at));
        event(state,"RECORD_DELETE:"+id+":"+revision,"RECORD_DELETE",id,revision);
        sql.exec("DELETE FROM obpp_records WHERE id=?",id);
      }
      sql.exec("INSERT OR IGNORE INTO obpp_migrations(key) VALUES('HARD_DELETE_LEGACY_V1')");
    });
  }
  sql.exec("CREATE INDEX IF NOT EXISTS obpp_recent_idx ON obpp_records(created_at DESC)");
  sql.exec("CREATE TABLE IF NOT EXISTS obpp_record_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,record_id TEXT NOT NULL,action TEXT NOT NULL,snapshot TEXT,changed_at TEXT NOT NULL)");
  sql.exec("CREATE INDEX IF NOT EXISTS obpp_records_page_idx ON obpp_records(created_at DESC,id DESC)");
  sql.exec("CREATE INDEX IF NOT EXISTS obpp_pending_idx ON obpp_outbox(status,created_at)");
  if(!sql.exec<Row>("SELECT key FROM obpp_migrations WHERE key='LOCATION_SHEET_KEY_V1'").toArray().length){
    state.storage.transactionSync(()=>{
      for(const row of sql.exec<Row>("SELECT code,revision FROM obpp_locations").toArray())
        event(state,"LOCATION:"+row.code+":sheet_key_v1","LOCATION",String(row.code),Number(row.revision));
      sql.exec("INSERT OR IGNORE INTO obpp_migrations(key) VALUES('LOCATION_SHEET_KEY_V1')");
    });
  }
  obppSchemaVerified.add(state);
}

const obppSchemaVerified=new WeakSet<DurableObjectState>();

/** D172-E066: verify isolated OBPP SQLite readiness independently of core.ts
 * E097 warm-boot fast-path so additive D172 DDL never skips existing Production DOs. */
export function isObppSchemaReady(state:DurableObjectState):boolean{
  const sql=state.storage.sql;
  try{
    const requiredObjects:Array<[string,string]>=[
      ["table","obpp_sessions"],["table","obpp_manual_sync_cooldown"],
      ["table","obpp_records"],["table","obpp_locations"],
      ["table","obpp_migrations"],["table","obpp_sheet_deletes"],
      ["table","obpp_sheet_state"],["table","obpp_operations"],
      ["table","obpp_audit"],["table","obpp_outbox"],
      ["table","obpp_delete_ops"],["table","obpp_sync_lock"],
      ["table","obpp_sync_failures"],["table","obpp_record_changes"],
      ["index","obpp_session_hash_idx"],["index","obpp_duplicate_lookup_idx"],
      ["index","obpp_do_lookup_idx"],["index","obpp_outbox_op_idx"],
      ["index","obpp_delete_ops_status_idx"],["index","obpp_recent_idx"],
      ["index","obpp_records_page_idx"],["index","obpp_pending_idx"],
    ];
    const objects=new Set(
      sql.exec<Row>("SELECT type,name FROM sqlite_master WHERE type IN ('table','index')")
        .toArray().map(row=>`${String(row.type)}:${String(row.name)}`),
    );
    if(requiredObjects.some(([type,name])=>!objects.has(`${type}:${name}`)))return false;
    const requiredColumns:Array<[string,string]>=[
      ["obpp_sessions","token_hash"],["obpp_sessions","issued_at_ms"],
      ["obpp_records","actor_name"],["obpp_records","note"],
      ["obpp_locations","sheet_key"],["obpp_locations","actor_name"],
      ["obpp_outbox","op_id"],
    ];
    for(const [table,column] of requiredColumns){
      const cols=sql.exec<Row>(`PRAGMA table_info(${table})`).toArray();
      if(!cols.some(c=>String(c.name)===column))return false;
    }
    const migrations=new Set(
      sql.exec<Row>(
        "SELECT key FROM obpp_migrations WHERE key IN ('ACTOR_DISPLAY_V1','HARD_DELETE_LEGACY_V1','LOCATION_SHEET_KEY_V1')",
      ).toArray().map(row=>String(row.key)),
    );
    return migrations.size===3;
  }catch(error){
    const msg=error&&typeof (error as {message?:unknown}).message==="string"?(error as {message:string}).message:String(error??"");
    if(/SQLITE_(?:NOMEM|CORRUPT|IOERR|FULL)/.test(msg))throw error;
    return false;
  }
}

function ensureObppSchema(state:DurableObjectState):void{
  if(obppSchemaVerified.has(state))return;
  if(!isObppSchemaReady(state))initializeObppSchema(state);
  obppSchemaVerified.add(state);
}

export async function handleObppCoreRequest(state:DurableObjectState,request:Request):Promise<Response|null>{
  const url=new URL(request.url),path=url.pathname,method=request.method;
  if(!path.startsWith("/obpp1291/"))return null;
  try{
    const sql=state.storage.sql;
    if(path==="/obpp1291/session/activate" && method==="POST"){
      const {uid,session_hash}=await request.json() as {uid:string;session_hash?:string};
      if(session_hash!==undefined && !/^[a-f0-9]{64}$/.test(session_hash))
        return reply({error:"INVALID_SESSION_HASH"},400);
      // E012 FIELD FAIL: existing InventoryCore Firebase UIDs are role-prefixed
      // (e.g. "admin:username"); ':' was rejected by the original D172-only
      // validator. Match the registered username/role UID alphabet, bound SQL
      // parameters, 1..128 chars; never rewrite Firebase identities.
      if(typeof uid!=="string" || !/^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,127}$/.test(uid))
        return reply({error:"INVALID_UID"},400);
      sql.exec(`INSERT INTO obpp_sessions(uid,generation,token_hash,issued_at_ms)
        VALUES(?,1,?,?) ON CONFLICT(uid) DO UPDATE SET generation=generation+1,
        token_hash=excluded.token_hash,issued_at_ms=excluded.issued_at_ms`,
        uid,session_hash||("revoked:"+uid),Date.now());
      const row=sql.exec<Row>("SELECT generation FROM obpp_sessions WHERE uid=?",uid).toArray()[0];
      return reply({session_generation:Number(row.generation)});
    }
    if(path==="/obpp1291/session/check-opaque" && method==="POST"){
      const {session_hash}=await request.json() as {session_hash?:string};
      if(!session_hash || !/^[a-f0-9]{64}$/.test(session_hash))
        return reply({valid:false},401);
      const row=sql.exec<Row>("SELECT uid,generation,issued_at_ms FROM obpp_sessions WHERE token_hash=?",session_hash).toArray()[0];
      return reply(row?{valid:true,uid:row.uid,generation:row.generation,issued_at_ms:row.issued_at_ms}:{valid:false});
    }
    if(path==="/obpp1291/session/check" && method==="POST"){
      const {uid,generation}=await request.json() as {uid:string;generation:number};
      const row=sql.exec<Row>("SELECT generation FROM obpp_sessions WHERE uid=?",uid).toArray()[0];
      return reply({valid:Boolean(row && Number(row.generation)===generation)});
    }
    const userId=actor(request), displayName=actorName(request);
    ensureObppSchema(state);
    if(path==="/obpp1291/sync/throttle" && method==="POST"){
      if(userId==="SYSTEM_OBPP")return reply({error:"FORBIDDEN"},403);
      let allowed=false,retryAfter=0;
      state.storage.transactionSync(()=>{
        const row=sql.exec<Row>("SELECT last_ms FROM obpp_manual_sync_cooldown WHERE actor_id=?",userId).toArray()[0];
        const elapsed=Date.now()-Number(row?.last_ms||0);
        if(row && elapsed<60000){retryAfter=Math.ceil((60000-elapsed)/1000);return;}
        allowed=true;
        sql.exec("INSERT INTO obpp_manual_sync_cooldown(actor_id,last_ms) VALUES(?,?) ON CONFLICT(actor_id) DO UPDATE SET last_ms=excluded.last_ms",userId,Date.now());
        sql.exec("INSERT INTO obpp_sheet_state(key,value) VALUES('E064_RECOVERY_REQUEST',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",crypto.randomUUID());
      });
      return reply({allowed,retry_after_seconds:retryAfter});
    }
    if(path==="/obpp1291/sheet/recovery" && (method==="GET"||method==="POST")){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const read=(key:string)=>String(sql.exec<Row>("SELECT value FROM obpp_sheet_state WHERE key=?",key).toArray()[0]?.value||"");
      const requestGeneration=read("E064_RECOVERY_REQUEST");
      const generation=requestGeneration||"E064_R2_INITIAL";
      if(method==="GET")return reply({generation,record_pending:read("E064_RECOVERY_RECORD_DONE")!==generation,
        other_pending:Boolean(requestGeneration)&&read("E064_RECOVERY_OTHER_DONE")!==generation});
      const body=await request.json() as {generation?:string;part?:string};
      if(body.generation!==generation||!["RECORD","OTHER"].includes(String(body.part)))return reply({completed:false});
      const key=body.part==="RECORD"?"E064_RECOVERY_RECORD_DONE":"E064_RECOVERY_OTHER_DONE";
      sql.exec("INSERT INTO obpp_sheet_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",key,generation);
      return reply({completed:true});
    }
    if(path==="/obpp1291/sheet/confirm-record" && method==="POST"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const {id,revision}=await request.json() as {id?:string;revision?:number};
      if(!id||!uuid.test(id)||!Number.isSafeInteger(revision))return reply({error:"INVALID_CONFIRM"},400);
      state.storage.transactionSync(()=>{
        const current=sql.exec<Row>("SELECT revision,deleted,sync_status FROM obpp_records WHERE id=?",id).toArray()[0];
        if(!current||Number(current.revision)!==revision||Number(current.deleted)!==0)return;
        sql.exec("UPDATE obpp_outbox SET status='SYNCED' WHERE kind='RECORD' AND ref_id=? AND revision<=?",id,revision);
        sql.exec("DELETE FROM obpp_sync_failures WHERE event_key IN (SELECT event_key FROM obpp_outbox WHERE kind='RECORD' AND ref_id=? AND revision<=?)",id,revision);
        if(String(current.sync_status)!=="SYNCED"){
          sql.exec("UPDATE obpp_records SET sync_status='SYNCED' WHERE id=? AND revision=?",id,revision);
          trackRecordChange(state,id,"UPSERT");
        }
      });
      return reply({ok:true});
    }
    if(path==="/obpp1291/locations" && method==="GET"){
      const locations=sql.exec<Row>("SELECT code,revision,actor_id,updated_at,sheet_key FROM obpp_locations ORDER BY code ASC LIMIT 500").toArray()
        .map(r=>({code:r.code,revision:r.revision,updated_at:r.updated_at,sheet_key:r.sheet_key||r.code}));
      return reply({locations});
    }
    const usageMatch=/^\/obpp1291\/locations\/(.+)\/usage$/.exec(path);
    if(usageMatch && method==="GET"){
      const code=position(decodeURIComponent(usageMatch[1]));
      const location=sql.exec<Row>("SELECT code,revision,sheet_key FROM obpp_locations WHERE code=?",code).toArray()[0];
      if(!location)return reply({error:"LOCATION_NOT_FOUND"},404);
      const count=sql.exec<Row>("SELECT COUNT(*) AS n FROM obpp_records WHERE deleted=0 AND location=?",code).toArray()[0];
      return reply({code:location.code,revision:Number(location.revision),
        sheet_key:location.sheet_key||location.code,active_record_count:Number(count?.n||0)});
    }
    if(path==="/obpp1291/deletions/status" && method==="GET"){
      const opId=url.searchParams.get("op_id")||"";
      if(!uuid.test(opId))return reply({error:"INVALID_OPERATION_ID"},400);
      const row=sql.exec<Row>("SELECT * FROM obpp_delete_ops WHERE op_id=?",opId).toArray()[0];
      if(!row)return reply({error:"DELETE_OP_NOT_FOUND"},404);
      return reply(deleteOpView(row));
    }
    if(path==="/obpp1291/deletions/active" && method==="GET"){
      const operations=sql.exec<Row>(
        "SELECT * FROM obpp_delete_ops WHERE status IN ('PENDING','SYNCING','ERROR') ORDER BY created_at DESC,op_id DESC LIMIT 100"
      ).toArray().map(deleteOpView);
      return reply({operations});
    }
    if(path==="/obpp1291/records/changes" && method==="GET"){
      const after=Number(url.searchParams.get("after")||"0");
      if(!Number.isSafeInteger(after)||after<0)return reply({error:"INVALID_CURSOR"},400);
      // Previously synced records must not remain yellow forever on devices
      // which already hydrated them before E063 was deployed.
      backfillLegacyObppSyncBadges(state);
      const limit=Math.min(100,Math.max(1,Math.floor(Number(url.searchParams.get("limit"))||100)));
      const rows=sql.exec<Row>(
        "SELECT seq,record_id,action,snapshot FROM obpp_record_changes WHERE seq>? ORDER BY seq ASC LIMIT ?",
        after,limit+1).toArray();
      const page=rows.slice(0,limit);
      const changes=page.map(c=>({
        seq:Number(c.seq),id:String(c.record_id),action:String(c.action),
        ...(c.action==="UPSERT" && c.snapshot?{record:JSON.parse(String(c.snapshot))}:{})
      }));
      return reply({changes,next_after:changes.length?changes[changes.length-1].seq:after,
        has_more:rows.length>limit});
    }
    if(path==="/obpp1291/records" && method==="GET"){
      const limit=Math.min(100,Math.max(1,Math.floor(Number(url.searchParams.get("limit"))||50)));
      const rawQuery=url.searchParams.get("q")||"";
      if(rawQuery.length>80)return reply({error:"INVALID_QUERY"},400);
      const q=rawQuery.trim().toUpperCase();
      if(q){
        // Legacy v9 searches all Core history, including older than the visible 100.
        const records=sql.exec<Row>(`SELECT * FROM obpp_records WHERE deleted=0 AND
           (instr(store_code,?)>0 OR instr(do_code,?)>0 OR instr(location,?)>0)
           ORDER BY created_at DESC LIMIT ?`,q,q,q,limit).toArray().map(visibleRecord);
        return reply({records});
      }
      const baselineSeq=maxObppChangeSeq(state);
      const snapshotAt=url.searchParams.get("snapshot")||now();
      if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(snapshotAt))
        return reply({error:"INVALID_SNAPSHOT"},400);
      const rawCursor=url.searchParams.get("cursor")||"";
      const cursor=rawCursor?listCursor(rawCursor):null;
      if(rawCursor && !cursor)return reply({error:"INVALID_CURSOR"},400);
      const rows=cursor
        ?sql.exec<Row>(`SELECT * FROM obpp_records WHERE deleted=0 AND created_at<=?
             AND (created_at<? OR (created_at=? AND id<?))
             ORDER BY created_at DESC,id DESC LIMIT ?`,
             snapshotAt,cursor.at,cursor.at,cursor.id,limit+1).toArray()
        :sql.exec<Row>(`SELECT * FROM obpp_records WHERE deleted=0 AND created_at<=?
             ORDER BY created_at DESC,id DESC LIMIT ?`,snapshotAt,limit+1).toArray();
      const page=rows.slice(0,limit);
      const tail=page[page.length-1];
      const count=rawCursor?undefined:Number(sql.exec<Row>(
        "SELECT COUNT(*) AS count FROM obpp_records WHERE deleted=0 AND created_at<=?",snapshotAt
      ).toArray()[0]?.count||0);
      return reply({records:page.map(visibleRecord),has_more:rows.length>limit,
        next_cursor:rows.length>limit && tail?String(tail.created_at)+"#"+String(tail.id):null,
        snapshot_at:snapshotAt,baseline_seq:baselineSeq,
        ...(count===undefined?{}:{total_count:count})});
    }
    // D172-E018: authenticated Worker-only mirror snapshot, read from Core.
    if(path==="/obpp1291/sheet/snapshot" && method==="GET"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const kind=String(url.searchParams.get("kind")||"");
      const table=kind==="RECORD"?"obpp_records":kind==="LOCATION"?"obpp_locations":kind==="AUDIT"?"obpp_audit":"";
      if(!table)return reply({error:"INVALID_KIND"},400);
      const limit=Math.min(500,Math.max(1,Math.floor(Number(url.searchParams.get("limit"))||250)));
      const offset=Math.max(0,Math.min(200000,Math.floor(Number(url.searchParams.get("offset"))||0)));
      const order=kind==="RECORD"?"created_at":kind==="LOCATION"?"updated_at":"time";
      const where=kind==="RECORD"?"WHERE deleted=0":"";
      const items=sql.exec<Row>(`SELECT * FROM ${table} ${where} ORDER BY ${order} DESC LIMIT ? OFFSET ?`,limit,offset).toArray();
      return reply({items,has_more:items.length===limit});
    }
    // Requeue only existing Core revisions; never trust Google Sheet contents.
    if(path==="/obpp1291/sheet/requeue" && method==="POST"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const p=await request.json() as {kind?:string;refs?:Array<{id:string;revision:number}>};
      const isDelete=p.kind==="RECORD_DELETE"||p.kind==="LOCATION_DELETE";
      const table=isDelete?"obpp_sheet_deletes":p.kind==="RECORD"?"obpp_records":p.kind==="LOCATION"?"obpp_locations":p.kind==="AUDIT"?"obpp_audit":"";
      if(!table||!Array.isArray(p.refs)||p.refs.length>100)return reply({error:"INVALID_REQUEUE"},400);
      let queued=0;
      state.storage.transactionSync(()=>{
        for(const ref of p.refs||[]){
          const id=String(ref.id||"");
          if(id.length<1||id.length>128||!Number.isSafeInteger(Number(ref.revision)))continue;
          const keyColumn=isDelete?"ref_id":p.kind==="LOCATION"?"sheet_key":"id";
          const row=isDelete
            ?sql.exec<Row>("SELECT revision FROM obpp_sheet_deletes WHERE kind=? AND ref_id=?",
              p.kind==="LOCATION_DELETE"?"LOCATION":"RECORD",id).toArray()[0]
            :sql.exec<Row>(`SELECT revision FROM ${table} WHERE ${keyColumn}=? LIMIT 1`,id).toArray()[0];
          if(!row||Number(row.revision)!==Number(ref.revision))continue;
          const refId=p.kind==="LOCATION"?String(sql.exec<Row>("SELECT code FROM obpp_locations WHERE sheet_key=?",id).toArray()[0]?.code||""):id;
          const pending=sql.exec<Row>("SELECT 1 AS pending FROM obpp_outbox WHERE kind=? AND ref_id=? AND revision=? AND status IN ('PENDING','IN_FLIGHT') LIMIT 1",p.kind,refId,Number(ref.revision)).toArray()[0];
          if(pending)continue;
          const eventKey="REPAIR:"+p.kind+":"+crypto.randomUUID();
          sql.exec("INSERT INTO obpp_outbox(event_key,kind,ref_id,revision,status,created_at) VALUES(?,?,?,?,?,?)",
            eventKey,p.kind,refId,
            Number(ref.revision),"PENDING",now());
          if(p.kind==="RECORD"){
            const current=sql.exec<Row>("SELECT sync_status FROM obpp_records WHERE id=?",id).toArray()[0];
            if(current && String(current.sync_status)!=="PENDING"){
              sql.exec("UPDATE obpp_records SET sync_status='PENDING' WHERE id=?",id);
              trackRecordChange(state,id,"UPSERT");
            }
          }
          queued++;
        }
      });
      return reply({queued});
    }
    if(path==="/obpp1291/sheet/deletions" && method==="GET"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const items=sql.exec<Row>(`SELECT d.kind,d.ref_id,d.sheet_key,d.revision FROM obpp_sheet_deletes d
        WHERE NOT (d.kind='LOCATION' AND EXISTS(
          SELECT 1 FROM obpp_locations l WHERE l.sheet_key=d.sheet_key))
          AND NOT (d.kind='RECORD' AND EXISTS(
          SELECT 1 FROM obpp_records r WHERE r.id=d.ref_id AND r.deleted=0))
        ORDER BY d.deleted_at DESC LIMIT 10000`).toArray();
      return reply({items});
    }
    if(path==="/obpp1291/outbox/status" && method==="GET"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const count=sql.exec<Row>("SELECT COUNT(*) AS n FROM obpp_outbox WHERE status IN ('PENDING','IN_FLIGHT')").toArray()[0];
      return reply({remaining:Number(count?.n||0)});
    }
    if(path==="/obpp1291/outbox/claim" && method==="POST"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const payload=await request.json() as {lease_token?:string;limit?:number;priority?:string};
      if(!payload.lease_token || !uuid.test(payload.lease_token))return reply({error:"INVALID_LEASE"},400);
      const limit=Math.min(100,Math.max(1,Number(payload.limit)||100));
      const result=state.storage.transactionSync(()=>{
        const lease=sql.exec<Row>("SELECT owner,expires_at FROM obpp_sync_lock WHERE name='sheets'").toArray()[0];
        if(lease && Number(lease.expires_at)>Date.now())return {items:[] as Row[],busy:true};
        sql.exec("INSERT INTO obpp_sync_lock(name,owner,expires_at) VALUES('sheets',?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at",payload.lease_token,Date.now()+90000);
        // E060: deletion tombstones outrank AUDIT in a bounded claim: 100 deletes
        // must not wait for 100 preceding audit writes. Hard-delete already
        // drops earlier pending RECORD/LOCATION writes for the same ID.
        const items=sql.exec<Row>("SELECT event_key,kind,ref_id,revision,op_id FROM obpp_outbox o WHERE (status='PENDING' OR (status='IN_FLIGHT' AND claimed_until<?)) AND NOT EXISTS(SELECT 1 FROM obpp_sync_failures f WHERE f.event_key=o.event_key AND f.retry_after_ms>?) ORDER BY CASE kind WHEN 'RECORD_CLEAR' THEN -2 ELSE 0 END, CASE WHEN ?='BUSINESS' AND kind IN ('RECORD','LOCATION') THEN -1 ELSE 0 END, CASE kind WHEN 'RECORD_DELETE' THEN 0 WHEN 'LOCATION_DELETE' THEN 1 ELSE 2 END, created_at,event_key LIMIT ?",Date.now(),Date.now(),payload.priority==="BUSINESS"?"BUSINESS":"",limit).toArray();
        for(const item of items)sql.exec("UPDATE obpp_outbox SET status='IN_FLIGHT',claimed_until=? WHERE event_key=?",Date.now()+90000,item.event_key);
        for(const opId of new Set(items.map(item=>String(item.op_id||"")).filter(Boolean)))
          sql.exec("UPDATE obpp_delete_ops SET status='SYNCING',retry_at=NULL,updated_at=? WHERE op_id=? AND status!='DONE'",now(),opId);
        return {items,busy:false};
      });
      const items=result.items.map(o=>{
        if(o.kind==="RECORD_CLEAR")return {event_key:o.event_key,kind:o.kind,ref_id:o.ref_id,revision:o.revision,
          op_id:o.op_id??null,row:{op_id:o.ref_id}};
        const isDelete=String(o.kind).endsWith("_DELETE");
        const table=o.kind==="AUDIT"?"obpp_audit":o.kind==="LOCATION"?"obpp_locations":"obpp_records";
        const column=o.kind==="LOCATION"?"code":"id";
        const tomb=isDelete?sql.exec<Row>(
          "SELECT sheet_key,revision FROM obpp_sheet_deletes WHERE kind=? AND ref_id=?",
          String(o.kind).replace("_DELETE",""),o.ref_id).toArray()[0]:null;
        const row=isDelete?(tomb?{id:o.ref_id,code:o.ref_id,sheet_key:tomb.sheet_key,revision:tomb.revision}:null):
          sql.exec<Row>(`SELECT * FROM ${table} WHERE ${column}=? LIMIT 1`,o.ref_id).toArray()[0];
        return {event_key:o.event_key,kind:o.kind,ref_id:o.ref_id,revision:o.revision,op_id:o.op_id??null,row};
      }).filter(x=>Boolean(x.row));
      return reply({items,busy:result.busy});
    }
    if(path==="/obpp1291/outbox/finish" && method==="POST"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const payload=await request.json() as {lease_token?:string};
      if(!payload.lease_token || !uuid.test(payload.lease_token))return reply({error:"INVALID_LEASE"},400);
      sql.exec("DELETE FROM obpp_sync_lock WHERE name='sheets' AND owner=?",payload.lease_token);
      return reply({ok:true});
    }
    if(path==="/obpp1291/outbox/release" && method==="POST"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const body=await request.json() as {event_key:string;deferred?:boolean};
      const item=sql.exec<Row>("SELECT kind,ref_id,revision,op_id FROM obpp_outbox WHERE event_key=? AND status='IN_FLIGHT'",body.event_key).toArray()[0];
      if(item){
        sql.exec("UPDATE obpp_outbox SET status='PENDING',claimed_until=0 WHERE event_key=?",body.event_key);
        if(body.deferred===true)return reply({ok:true});
        const prior=sql.exec<Row>("SELECT attempts FROM obpp_sync_failures WHERE event_key=?",body.event_key).toArray()[0];
        const attempt=Number(prior?.attempts||0)+1;
        const pause=Math.min(300000,5000*Math.pow(2,Math.min(attempt-1,6)));
        sql.exec("INSERT INTO obpp_sync_failures(event_key,attempts,last_failure_at,retry_after_ms) VALUES(?,?,?,?) ON CONFLICT(event_key) DO UPDATE SET attempts=excluded.attempts,last_failure_at=excluded.last_failure_at,retry_after_ms=excluded.retry_after_ms",
          body.event_key,attempt,now(),Date.now()+pause);
        if(item.op_id)sql.exec("UPDATE obpp_delete_ops SET status='ERROR',retry_at=?,updated_at=? WHERE op_id=? AND status!='DONE'",
          new Date(Date.now()+pause).toISOString(),now(),String(item.op_id));
        const attempts={attempts:attempt};
        if(item.kind==="RECORD" && Number(attempts?.attempts||0)>=3){
          state.storage.transactionSync(()=>{
            const current=sql.exec<Row>("SELECT sync_status FROM obpp_records WHERE id=? AND revision=?",item.ref_id,item.revision).toArray()[0];
            if(current && String(current.sync_status)!=="SYNCED" && String(current.sync_status)!=="ERROR"){
              sql.exec("UPDATE obpp_records SET sync_status='ERROR' WHERE id=? AND revision=?",item.ref_id,item.revision);
              // A durable delta, not an extra Google/Worker polling request.
              trackRecordChange(state,String(item.ref_id),"UPSERT");
            }
          });
        }
      }
      return reply({ok:true});
    }
    if(path==="/obpp1291/outbox/ack" && method==="POST"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const b=await request.json() as {event_key:string;kind:string;ref_id:string;revision:number};
      state.storage.transactionSync(()=>{
        // An internal ACK must match the claimed event. Never mark a record
        // synchronized merely because a client supplied its identifier.
        const eventRow=sql.exec<Row>(
          "SELECT kind,ref_id,revision,status,op_id FROM obpp_outbox WHERE event_key=?",
          b.event_key).toArray()[0];
        if(!eventRow || String(eventRow.kind)!==b.kind ||
           String(eventRow.ref_id)!==b.ref_id ||
           Number(eventRow.revision)!==b.revision)return;
        sql.exec("UPDATE obpp_outbox SET status='SYNCED' WHERE event_key=? AND revision=?",b.event_key,b.revision);
        if(String(eventRow.status)!=="SYNCED" && eventRow.op_id && (b.kind==="RECORD_CLEAR"||b.kind==="RECORD_DELETE")){
          if(b.kind==="RECORD_CLEAR"){
            sql.exec("UPDATE obpp_delete_ops SET done=total,status='DONE',retry_at=NULL,updated_at=? WHERE op_id=?",now(),String(eventRow.op_id));
            // The global clear removes every remaining business row. Any selected
            // delete that was still waiting is truthfully complete after this ACK.
            sql.exec("UPDATE obpp_delete_ops SET done=total,status='DONE',retry_at=NULL,updated_at=? WHERE kind='SELECTED' AND status!='DONE'",now());
          }else{
            const opRow=sql.exec<Row>("SELECT total,done,status FROM obpp_delete_ops WHERE op_id=?",String(eventRow.op_id)).toArray()[0];
            if(opRow && String(opRow.status)!=="DONE"){
              const total=Number(opRow.total),done=Math.min(total,Number(opRow.done)+1);
              sql.exec("UPDATE obpp_delete_ops SET done=?,status=?,retry_at=NULL,updated_at=? WHERE op_id=?",
                done,done>=total?"DONE":"SYNCING",now(),String(eventRow.op_id));
            }
          }
        }
        if(b.kind!=="RECORD")return;
        const current=sql.exec<Row>(
          "SELECT revision,sync_status FROM obpp_records WHERE id=?",b.ref_id).toArray()[0];
        if(!current || String(current.sync_status)==="SYNCED")return;
        // An older revision may ACK after the latest revision. It must not
        // leave the already mirrored latest revision yellow forever.
        const outstanding=sql.exec<Row>(
          "SELECT COUNT(*) AS n FROM obpp_outbox WHERE kind='RECORD' AND ref_id=? AND status!='SYNCED'",
          b.ref_id).toArray()[0];
        const currentSynced=sql.exec<Row>(
          "SELECT 1 AS ready FROM obpp_outbox WHERE kind='RECORD' AND ref_id=? AND revision=? AND status='SYNCED' LIMIT 1",
          b.ref_id,current.revision).toArray()[0];
        if(Number(outstanding?.n)!==0 || !currentSynced)return;
        sql.exec("UPDATE obpp_records SET sync_status='SYNCED' WHERE id=? AND revision=?",b.ref_id,current.revision);
        // E063: mirror ACK must reach already hydrated PDA v11 through
        // /records/changes. Without this delta the badge is stuck PENDING
        // despite the row already being present in Google Sheet.
        trackRecordChange(state,b.ref_id,"UPSERT");
      });
      return reply({ok:true});
    }

    if(path==="/obpp1291/locations/bulk-delete" && method==="POST"){
      const b=await request.json() as {operation_id?:string;items?:Array<{code:string;expected_revision:number}>};
      const op=operation(b as Record<string,unknown>),items=b.items;
      const prior=previousResult(state,op);
      if(prior)return reply(prior);
      if(!Array.isArray(items)||items.length<1||items.length>100||
        items.some(i=>!i||typeof i.code!=="string"||!i.code||
          !Number.isSafeInteger(i.expected_revision)||i.expected_revision<1)||
        new Set(items.map(i=>i.code)).size!==items.length)
        return reply({error:"INVALID_BATCH"},400);
      let conflict=false,result:Record<string,unknown>={};
      state.storage.transactionSync(()=>{
        const existing=previousResult(state,op);
        if(existing){result=existing as Record<string,unknown>;return;}
        for(const item of items){
          const row=sql.exec<Row>("SELECT revision FROM obpp_locations WHERE code=?",item.code).toArray()[0];
          if(!row||Number(row.revision)!==item.expected_revision){conflict=true;return;}
        }
        for(const item of items)hardDelete(state,"LOCATION",item.code,item.expected_revision+1,userId);
        result={deleted_count:items.length,sync_status:"PENDING"};
        writeResult(state,op,result);
      });
      return conflict?reply({error:"CONFLICT_OR_CHANGED_REVISION"},409):reply(result);
    }

    if(path==="/obpp1291/records/bulk-delete-all" && method==="POST"){
      const b=await request.json() as {operation_id?:string};
      const op=operation(b as Record<string,unknown>);
      const previous=previousResult(state,op);
      if(previous)return reply(previous);
      let result:Record<string,unknown>={};
      state.storage.transactionSync(()=>{
        const replay=previousResult(state,op);
        if(replay){result=replay as Record<string,unknown>;return;}
        const current=sql.exec<Row>("SELECT id,revision FROM obpp_records WHERE deleted=0").toArray();
        const count=current.length;
        createDeleteOp(state,op,"ALL",userId,count);
        // A global clear supersedes pending record writes and tombstones. Audits
        // and locations are outside the cleared business range and stay durable.
        sql.exec("DELETE FROM obpp_sync_failures WHERE event_key IN (SELECT event_key FROM obpp_outbox WHERE kind IN ('RECORD','RECORD_DELETE'))");
        sql.exec("DELETE FROM obpp_outbox WHERE kind IN ('RECORD','RECORD_DELETE')");
        sql.exec("DELETE FROM obpp_sheet_deletes WHERE kind='RECORD'");
        sql.exec("DELETE FROM obpp_records");
        for(const row of current)trackRecordChange(state,String(row.id),"DELETE");
        audit(state,"ALL","DELETE_ALL",1,userId,String(count));
        event(state,"RECORD_CLEAR:"+op+":1","RECORD_CLEAR",op,1,op);
        result={deleted_count:count,sync_status:"PENDING",deletion_op_id:op};
        writeResult(state,op,result);
      });
      return reply(result);
    }
    if(path==="/obpp1291/records/bulk-delete" && method==="POST"){
      const b=await request.json() as {operation_id?:string;items?:Array<{id:string;expected_revision:number}>};
      const op=operation(b as Record<string,unknown>);
      const previous=previousResult(state,op);
      if(previous)return reply(previous);
      const items=b.items;
      if(!Array.isArray(items) || items.length<1 || items.length>100 ||
        items.some(i=>!i || typeof i.id!=="string" || !uuid.test(i.id) ||
          !Number.isSafeInteger(i.expected_revision) || i.expected_revision<1) ||
        new Set(items.map(i=>i.id)).size!==items.length)
        return reply({error:"INVALID_BATCH"},400);
      let conflict=false;
      let result:Record<string,unknown>={};
      state.storage.transactionSync(()=>{
        const duplicate=previousResult(state,op);
        if(duplicate){result=duplicate as Record<string,unknown>;return;}
        for(const item of items){
          const row=sql.exec<Row>("SELECT revision,deleted FROM obpp_records WHERE id=?",item.id).toArray()[0];
          if(!row || Number(row.deleted)!==0 || Number(row.revision)!==item.expected_revision){
            conflict=true;return;
          }
        }
        const stamp=now();
        createDeleteOp(state,op,"SELECTED",userId,items.length);
        for(const item of items){
          const revision=item.expected_revision+1;
          hardDelete(state,"RECORD",item.id,revision,userId,op);
        }
        result={deleted_count:items.length,sync_status:"PENDING",deletion_op_id:op};
        writeResult(state,op,result);
      });
      return conflict?reply({error:"CONFLICT_OR_CHANGED_REVISION"},409):reply(result);
    }
    if(path==="/obpp1291/sheet/watermark" && method==="POST"){
      if(request.headers.get("x-obpp-internal")!=="sync")return reply({error:"FORBIDDEN"},403);
      const payload=await request.json() as {modified_time?:string;commit?:boolean};
      const stamp=text(payload.modified_time,60);
      if(!/^\d{4}-\d{2}-\d{2}T/.test(stamp))return reply({error:"INVALID_TIMESTAMP"},400);
      const previous=sql.exec<Row>("SELECT value FROM obpp_sheet_state WHERE key='modified_time'").toArray()[0];
      if(payload.commit===true)
        sql.exec("INSERT INTO obpp_sheet_state(key,value) VALUES('modified_time',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",stamp);
      return reply({changed:String(previous?.value||"")!==stamp});
    }
    // D172-E018: Google Sheets are read-only mirrors, never an edit authority.
    if(path==="/obpp1291/sheet/reconcile" && method==="POST") return reply({error:"SHEET_IS_READ_ONLY"},403);
    const isRecord=path==="/obpp1291/records"&&method==="POST";
    const isLocation=path==="/obpp1291/locations"&&method==="POST";
    const recMatch=/^\/obpp1291\/records\/([a-f0-9-]{36})$/i.exec(path);
    const locMatch=/^\/obpp1291\/locations\/(.+)$/.exec(path);
    if(!isRecord&&!isLocation&&!recMatch&&!locMatch)return reply({error:"NOT_FOUND"},404);
    if(!["POST","PATCH","DELETE"].includes(method))return reply({error:"METHOD_NOT_ALLOWED"},405);
    const b=await request.json() as Record<string,unknown>;
    const op=operation(b);
    const old=previousResult(state,op);
    if(old)return reply(old);

    let response:Record<string,unknown>={};
    let conflict=false,duplicate=false,clearing=false,legacyRenameRequiresUpdate=false;
    let duplicateCount=0,duplicateCode="";
    state.storage.transactionSync(()=>{
      const replay=previousResult(state,op);
      if(replay){response=replay as Record<string,unknown>;return;}
      if(isLocation){
        const code=position(b.code);
        const existing=sql.exec<Row>("SELECT code FROM obpp_locations WHERE code=?",code).toArray()[0];
        const deleting=sql.exec<Row>("SELECT 1 FROM obpp_outbox WHERE kind='LOCATION_DELETE' AND ref_id=? AND status!='SYNCED'",code).toArray()[0];
        if(existing||deleting){conflict=true;return;}
        sql.exec("DELETE FROM obpp_sheet_deletes WHERE kind='LOCATION' AND ref_id=?",code);
        sql.exec("INSERT INTO obpp_locations(code,active,revision,actor_id,updated_at,sheet_key,actor_name) VALUES(?,1,1,?,?,?,?)",code,userId,now(),code,displayName);
        event(state,"LOCATION:"+code+":1","LOCATION",code,1);
        audit(state,code,"LOCATION_ADD",1,userId,code);
        response={code,active:true,revision:1,sync_status:"PENDING"};
      }else if(locMatch && method==="PATCH"){
        const oldCode=position(decodeURIComponent(locMatch[1]));
        const before=sql.exec<Row>("SELECT * FROM obpp_locations WHERE code=?",oldCode).toArray()[0];
        if(!before){conflict=true;return;}
        const next= b.code!==undefined ? position(b.code) : oldCode;
        const active=typeof b.active==="boolean"?(b.active?1:0):Number(before.active);
        const revision=Number(before.revision)+1;
        if(next!==oldCode && sql.exec<Row>("SELECT code FROM obpp_locations WHERE code=?",next).toArray().length){conflict=true;return;}
        const renaming=next!==oldCode;
        if(b.expected_revision!==undefined && (!Number.isSafeInteger(Number(b.expected_revision)) ||
          Number(b.expected_revision)!==Number(before.revision))){conflict=true;return;}
        const affected=renaming?sql.exec<Row>("SELECT id,revision FROM obpp_records WHERE deleted=0 AND location=?",oldCode).toArray():[];
        // Old APK clients cannot cascade record locations; block only when rows
        // would be left pointing at a renamed location. Empty renames stay safe.
        if(renaming && b.expected_revision===undefined && affected.length>0){legacyRenameRequiresUpdate=true;return;}
        const stamp=now();
        sql.exec("UPDATE obpp_locations SET code=?,active=?,revision=?,actor_id=?,actor_name=?,updated_at=? WHERE code=?",next,active,revision,userId,displayName,stamp,oldCode);
        sql.exec("UPDATE obpp_outbox SET ref_id=? WHERE kind='LOCATION' AND ref_id=? AND status!='SYNCED'",next,oldCode);
        if(renaming){
          for(const record of affected){
            const recordRevision=Number(record.revision)+1;
            sql.exec("UPDATE obpp_records SET location=?,revision=?,updated_at=?,actor_id=?,actor_name=?,sync_status='PENDING' WHERE id=?",
              next,recordRevision,stamp,userId,displayName,String(record.id));
            event(state,"RECORD:"+record.id+":"+recordRevision,"RECORD",String(record.id),recordRevision);
            trackRecordChange(state,String(record.id),"UPSERT");
          }
        }
        event(state,"LOCATION:"+next+":"+revision,"LOCATION",next,revision);
        audit(state,next,renaming?"LOCATION_RENAME":"LOCATION_STATUS",revision,userId,renaming?oldCode+"|"+affected.length:oldCode);
        response={code:next,active:Boolean(active),revision,sync_status:"PENDING",
          ...(renaming?{updated_record_count:affected.length}:{})};
      }else if(isRecord){
        const clearPending=sql.exec<Row>("SELECT op_id FROM obpp_delete_ops WHERE kind='ALL' AND status IN ('PENDING','SYNCING','ERROR') LIMIT 1").toArray()[0];
        if(clearPending){clearing=true;return;}
        const p=parcel(b);
        const exists=sql.exec<Row>("SELECT code FROM obpp_locations WHERE code=?",p.location).toArray()[0];
        if(!exists){conflict=true;return;}
        const duplicateFound=duplicateDo(state,p.do_code);
        if(duplicateFound){duplicateCode=p.do_code;duplicateCount=duplicateDoCount(state,p.do_code);}
        if(duplicateFound && b.allow_duplicate_do!==true){duplicate=true;return;}
        const id=crypto.randomUUID(),timestamp=now(),dt=dayTime(timestamp);
        sql.exec(`INSERT INTO obpp_records(id,raw_scan,store_code,do_code,total_parcels,parcel_index,location,note,
          date_vn,time_vn,actor_id,actor_name,revision,created_at,updated_at,deleted,sync_status)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,0,'PENDING')`,
          id,p.raw_scan,p.store_code,p.do_code,p.total_parcels,p.parcel_index,p.location,p.note,
          dt.day,dt.time,userId,displayName,timestamp,timestamp);
        event(state,"RECORD:"+id+":1","RECORD",id,1);
        trackRecordChange(state,id,"UPSERT");
        audit(state,id,duplicateFound?"CREATE_DUPLICATE_CONFIRMED":"CREATE",1,userId,p.do_code);
        response={id,revision:1,sync_status:"PENDING"};
      }else if(locMatch && method==="DELETE"){
        const code=position(decodeURIComponent(locMatch[1]));
        const row=sql.exec<Row>("SELECT revision FROM obpp_locations WHERE code=?",code).toArray()[0];
        if(!row||Number(row.revision)!==Number(b.expected_revision)){conflict=true;return;}
        const revision=Number(row.revision)+1;
        hardDelete(state,"LOCATION",code,revision,userId);
        response={code,revision,deleted:true,sync_status:"PENDING"};
      }else if(recMatch && (method==="PATCH"||method==="DELETE")){
        const id=recMatch[1];
        const before=sql.exec<Row>("SELECT * FROM obpp_records WHERE id=?",id).toArray()[0];
        if(!before||Number(before.deleted)!==0 || Number(b.expected_revision)!==Number(before.revision)){conflict=true;return;}
        const revision=Number(before.revision)+1;
        if(method==="DELETE"){
          createDeleteOp(state,op,"SELECTED",userId,1);
          hardDelete(state,"RECORD",id,revision,userId,op);
        }else{
          const p=parcel(b);
          const active=sql.exec<Row>("SELECT active FROM obpp_locations WHERE code=?",p.location).toArray()[0];
          if(!active||Number(active.active)!==1){conflict=true;return;}
          // Editing this existing DO is safe: no new active DO is created.
          // Changing the DO must never collide with a different active record.
          const duplicateFound=p.do_code!==String(before.do_code) && duplicateDo(state,p.do_code,id);
          if(duplicateFound){duplicateCode=p.do_code;duplicateCount=duplicateDoCount(state,p.do_code,id);}
          if(duplicateFound && b.allow_duplicate_do!==true){duplicate=true;return;}
          sql.exec(`UPDATE obpp_records SET raw_scan=?,store_code=?,do_code=?,total_parcels=?,parcel_index=?,
            location=?,note=?,actor_id=?,actor_name=?,revision=?,updated_at=?,sync_status='PENDING' WHERE id=?`,
            p.raw_scan,p.store_code,p.do_code,p.total_parcels,p.parcel_index,p.location,p.note,userId,displayName,revision,now(),id);
          audit(state,id,duplicateFound?"EDIT_DUPLICATE_CONFIRMED":"EDIT",revision,userId,p.do_code);
        }
        if(method!=="DELETE"){
          event(state,"RECORD:"+id+":"+revision,"RECORD",id,revision);
          trackRecordChange(state,id,"UPSERT");
        }
        response={id,revision,sync_status:"PENDING",deleted:method==="DELETE",
          ...(method==="DELETE"?{deletion_op_id:op}:{})};
      }
      if(!conflict && !duplicate && !clearing && !legacyRenameRequiresUpdate)writeResult(state,op,response);
    });
    // Existing APKs still get 409 until the user explicitly confirms in a newer OBPP client.
    if(duplicate)return reply({error:"DUPLICATE_RECORD",do_code:duplicateCode,duplicate_count:duplicateCount},409);
    if(legacyRenameRequiresUpdate)return reply({error:"LOCATION_RENAME_REQUIRES_APP_UPDATE"},409);
    if(clearing)return reply({error:"SHEET_CLEAR_PENDING"},409);
    return conflict?reply({error:"CONFLICT_OR_INACTIVE_POSITION"},409):reply(response);
  }catch(error){
    const msg=error instanceof Error?error.message:"INVALID_REQUEST";
    return reply({error:/^INVALID_/.test(msg)?msg:"OBPP_REQUEST_FAILED"},/^INVALID_/.test(msg)?400:500);
  }
}
