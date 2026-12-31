/**
 * Launcher/PDA Manager isolated relay candidate. No Web UI or other business
 * tables are modified. Current device state + unacknowledged loan events only.
 * All public calls enter through the authenticated Worker route.
 */
export interface OtaTargetMeta {
  status: "verified" | "unverified";
  version: string | null;
  version_code: number | null;
  release_tag: string | null;
  sha256: string | null;
  fetched_at: number;
  stale: boolean;
  error?: string;
}
const strictSemverRe=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const officialTagRe=/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function parseStrictSemver3(raw:unknown):[number,number,number]|null{
  if(typeof raw!=="string")return null;
  const s=raw.trim(),body=s.startsWith("v")||s.startsWith("V")?s.slice(1):s;
  const m=strictSemverRe.exec(body);
  return m?[Number(m[1]),Number(m[2]),Number(m[3])]:null;
}
function isLauncherVersionUpToDate(installed:unknown,targetVersion:string):"up_to_date"|"outdated"|"higher"{
  const target=parseStrictSemver3(targetVersion),cur=parseStrictSemver3(installed);
  if(!target||!cur)return "outdated";
  if(cur[0]!==target[0])return cur[0]>target[0]?"higher":"outdated";
  if(cur[1]!==target[1])return cur[1]>target[1]?"higher":"outdated";
  if(cur[2]!==target[2])return cur[2]>target[2]?"higher":"outdated";
  return "up_to_date";
}
function parseOtaTargetHeader(raw:string|null):OtaTargetMeta|undefined{
  if(!raw||raw.length>1024)return undefined;
  try{
    const obj=JSON.parse(raw) as Record<string,unknown>;
    if(!obj||typeof obj!=="object"||Array.isArray(obj))return undefined;
    const status=obj.status==="verified"?"verified":obj.status==="unverified"?"unverified":null;
    if(!status)return undefined;
    const version=typeof obj.version==="string"&&parseStrictSemver3(obj.version)?obj.version:null;
    if(status==="verified"&&!version)return undefined;
    const versionCode=typeof obj.version_code==="number"&&Number.isInteger(obj.version_code)?obj.version_code:null;
    const releaseTag=typeof obj.release_tag==="string"&&officialTagRe.test(obj.release_tag)?obj.release_tag:null;
    const sha256=typeof obj.sha256==="string"&&keyRe.test(obj.sha256)?obj.sha256:null;
    const fetchedAt=typeof obj.fetched_at==="number"&&Number.isFinite(obj.fetched_at)?obj.fetched_at:Date.now();
    const stale=obj.stale===true;
    const error=typeof obj.error==="string"?obj.error.slice(0,160):undefined;
    return {status,version,version_code:versionCode,release_tag:releaseTag,sha256,fetched_at:fetchedAt,stale,...(error?{error}:{})};
  }catch{return undefined;}
}
function reconcileDurableOtaTarget(prev:OtaTargetMeta|undefined,incoming:OtaTargetMeta):{ok:true;target:OtaTargetMeta}|{ok:false;error:string}{
  if(!prev||prev.status!=="verified"||!prev.version)return {ok:true,target:incoming};
  const p=parseStrictSemver3(prev.version),n=parseStrictSemver3(incoming.version);
  if(!p||!n)return {ok:false,error:"OTA_TARGET_INVALID_SEMVER"};
  const cmp=n[0]!==p[0]?n[0]-p[0]:n[1]!==p[1]?n[1]-p[1]:n[2]-p[2];
  if(cmp<0)return {ok:false,error:`OTA_TARGET_VERSION_REGRESSION:${incoming.version}<${prev.version}`};
  if(cmp===0&&prev.sha256&&incoming.sha256&&prev.sha256!==incoming.sha256)return {ok:false,error:`OTA_TARGET_HASH_CONFLICT:${incoming.version}`};
  if(cmp===0&&incoming.fetched_at<prev.fetched_at)return {ok:false,error:"OTA_TARGET_STALE_RESPONSE"};
  return {ok:true,target:incoming};
}
const DURABLE_OTA_TARGET_KEY="pdam_last_verified_ota_target_v1";
function resolveDurableOtaTarget(s:DurableObjectState,incoming?:OtaTargetMeta):OtaTargetMeta|undefined{
  const row=first(s,"SELECT value_json FROM app_config WHERE key=?",DURABLE_OTA_TARGET_KEY);
  const stored=row?parseOtaTargetHeader(str(row.value_json)):undefined;
  const prev=stored?.status==="verified"&&stored.version?stored:undefined;
  if(incoming?.status==="verified"&&incoming.version){
    const check=reconcileDurableOtaTarget(prev,incoming);
    if(!check.ok)return prev?{...prev,stale:true,error:check.error}:{...incoming,stale:true,error:check.error};
    const changed=!prev||prev.version!==incoming.version||prev.sha256!==incoming.sha256||(!incoming.stale&&incoming.fetched_at>prev.fetched_at);
    if(!incoming.stale&&changed){
      s.storage.sql.exec("INSERT OR REPLACE INTO app_config(key,value_json) VALUES(?,?)",DURABLE_OTA_TARGET_KEY,JSON.stringify({...incoming,stale:false}));
    }
    return incoming;
  }
  if(prev)return {...prev,stale:true,...(incoming?.error?{error:incoming.error}:{})};
  return incoming;
}

type Row = Record<string, SqlStorageValue>;
type EmployeeRow = Record<string, SqlStorageValue | boolean> & {session_link_allowed: boolean};
type Body = Record<string, unknown>;
type Result = {status:number; body:unknown};
class RollbackResult extends Error{result:Result;constructor(result:Result){super("ROLLBACK");this.result=result;}}
const keyRe=/^[a-f0-9]{64}$/;
const employeeRe=/^[A-Za-z0-9._-]{1,64}$/;
// Operational loan lookup accepts an Inventory user_id with its role prefix
// (for example root:borrower) as well as an MNV/employee code (including dots, matching hr-sync).
const employeeLookupRe=/^(?:[A-Za-z0-9_-]{1,64}:)?[A-Za-z0-9._-]{1,64}$/;
const uuidRe=/^[a-f0-9-]{36}$/i;
const packageRe=/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/;
const ready=new WeakSet<DurableObjectState>();
const MAX_PENDING_EVENTS=10000;
const WS_SCHEMA_VERSION=2;
const WS_ZOMBIE_MS=120_000;
const WS_EXPIRES_MS=30*60_000;
const WS_SWEEP_INTERVAL_MS=30_000;
const PDAM_SPECIAL_LOGINS=new Set(["root","admin","tamnv2","vps"]);
function isOwnerAdminOp(op:string):boolean{
  return op==="rotate-fleet-key"||op==="publish-manual-assets"||op==="delete-device"||op==="soft-delete"||op.startsWith("launcher-")||op.startsWith("maintenance-")||op.startsWith("apk-");
}
function needsMaintenanceAuthOp(op:string):boolean{
  return op==="delete-device"||op==="soft-delete"||op.startsWith("launcher-")||op.startsWith("maintenance-")||op.startsWith("apk-");
}
function resolveActorFromSession(
  s:DurableObjectState,
  tokenHash:string,
  op?:string,
):{ok:true;actor:string;expiresAt:number}|{ok:false;result:Result}{
  const session=keyRe.test(tokenHash)
    ?first(s,"SELECT actor,expires_at FROM pdam_auth_session WHERE token_hash=?",tokenHash)
    :undefined;
  if(!session||Number(session.expires_at)<=Date.now()){
    return {ok:false,result:fail(401,"PDA_MANAGER_SESSION_EXPIRED")};
  }
  const actorId=str(session.actor);
  const userRow=first(s,"SELECT user_id,employee_code,status,role,role_override FROM users WHERE user_id=? LIMIT 1",actorId);
  if(!userRow)return {ok:false,result:fail(403,"PDA_MANAGER_OPERATOR_REQUIRED")};
  const baseRole=str(userRow.role),override=str(userRow.role_override);
  const effRole=baseRole==="ROOT"&&["PICKER","REPORTER","ADMIN","PICKPACK_ADMIN"].includes(override)?override:baseRole;
  if(!pdaManagerRoleAllowed({status:str(userRow.status),role:effRole,base_role:baseRole})){
    return {ok:false,result:fail(403,"PDA_MANAGER_OPERATOR_REQUIRED")};
  }
  if(op&&isOwnerAdminOp(op)){
    const employee=str(userRow.employee_code).trim().toLowerCase();
    const id=str(userRow.user_id).trim().toLowerCase();
    const tail=id.includes(":")?(id.split(":").pop()||""):"";
    const login=[employee,id,tail].find(v=>PDAM_SPECIAL_LOGINS.has(v))||"";
    if(login!=="tamnv2")return {ok:false,result:fail(403,"OWNER_REQUIRED")};
  }
  return {ok:true,actor:actorId,expiresAt:Number(session.expires_at)};
}
const COMMAND_STATES=["QUEUED","SENT","ACKED","EXECUTED","FAILED","EXPIRED","SUPERSEDED"] as const;
const PROTECTED_PACKAGES=new Set(["vn.supra.pdalauncher","vn.supra.inventory","com.supra.inventory","cd.cc.supra.inventory.beta","com.android.systemui","com.android.settings","com.android.providers.settings","com.android.phone","com.android.packageinstaller","com.google.android.packageinstaller","android"]);
type CommandState=typeof COMMAND_STATES[number];
type DisplayStatus="PENDING_APPROVAL"|"AVAILABLE"|"IN_USE"|"DAMAGED"|"IN_REPAIR";
const CONDITION_LABELS:Record<string,string>={INTACT:"Nguyên vẹn",SCREEN_BROKEN:"Vỡ màn hình",DAMAGED:"Hư hỏng"};
const DISPLAY_STATUS_LABELS:Record<DisplayStatus,string>={PENDING_APPROVAL:"Chờ duyệt",AVAILABLE:"Khả dụng",IN_USE:"Đang mượn",DAMAGED:"Hư hỏng",IN_REPAIR:"Gửi sửa chữa"};
// Role-based access only; account names never grant a Manager session.
export function pdaManagerRoleAllowed(user:{status:string;role:string;base_role:string}|null|undefined):boolean{
  const allowed=["ADMIN","PICKPACK_ADMIN","ROOT"];
  return !!user&&user.status==="ACTIVE"&&allowed.includes(user.role)&&allowed.includes(user.base_role);
}
// PDA Manager operators are resolved from the same employee_code/user_id
// identity, but only manager-eligible ACTIVE rows participate. A row whose
// canonical login name is the role-prefixed user_id segment (for example
// admin:dienhx) must not be hidden by an unrelated Picker with the same
// employee code. Deterministic priority and the LIMIT 2 read prevent an
// ambiguous same-priority match from selecting an arbitrary operator.
export function resolveManagerLogin<T extends Record<string,SqlStorageValue>>(sql:SqlStorage,username:string):T|null{
  const rows=sql.exec<T&{match_priority:number}>(
    `SELECT user_id, firebase_uid, employee_code, display_name, contractor_name, shortage_reporting_enabled, shortage_reporting_revision,
            CASE
              WHEN role = 'ROOT' AND role_override IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN') THEN role_override
              ELSE role
            END AS role,
            role AS base_role,
            role_override,
            status,
            password_salt, password_hash, password_changed_at,
            auth_email, firebase_password_ready, firebase_agent_ready,
            session_generation, session_started_at,
            web_session_generation, web_session_device_id, web_session_started_at,
            android_session_generation, android_session_device_id, android_session_started_at,
            CASE
              WHEN lower(user_id) = lower(?) THEN 0
              WHEN lower(employee_code) = lower(?) THEN 1
              ELSE 2
            END AS match_priority
       FROM users
      WHERE (lower(user_id) = lower(?)
         OR lower(employee_code) = lower(?)
         OR lower(substr(user_id, instr(user_id, ':') + 1)) = lower(?))
        AND status = 'ACTIVE'
        AND role IN ('ADMIN','PICKPACK_ADMIN','ROOT')
        AND CASE
              WHEN role = 'ROOT' AND role_override IN ('PICKER','REPORTER','ADMIN','PICKPACK_ADMIN') THEN role_override
              ELSE role
            END IN ('ADMIN','PICKPACK_ADMIN','ROOT')
      ORDER BY match_priority ASC, lower(user_id) ASC
      LIMIT 2`,
    username,
    username,
    username,
    username,
    username,
  ).toArray();
  if(rows.length>1&&rows[0].match_priority===rows[1].match_priority)return null;
  return rows[0]??null;
}
function ok(body:unknown):Result{return {status:200,body};}
function fail(status:number,error:string):Result{return {status,body:{error}};}
function str(v:unknown):string{return typeof v==="string"?v:"";}
function int(v:unknown):number{return typeof v==="number"&&Number.isSafeInteger(v)?v:-1;}
function reply(r:Result):Response{return new Response(JSON.stringify(r.body),{status:r.status,
  headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});}
function init(s:DurableObjectState){
  if(ready.has(s))return;
  const q=s.storage.sql;
  q.exec("CREATE TABLE IF NOT EXISTS pdam_meta(id INTEGER PRIMARY KEY CHECK(id=1), policy_rev INTEGER NOT NULL, state_rev INTEGER NOT NULL, event_seq INTEGER NOT NULL)");
  q.exec("INSERT OR IGNORE INTO pdam_meta(id,policy_rev,state_rev,event_seq) VALUES(1,0,0,0)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_device(device_key TEXT PRIMARY KEY, credential_hash TEXT NOT NULL, serial TEXT NOT NULL, model TEXT NOT NULL, state_rev INTEGER NOT NULL, loan_rev INTEGER NOT NULL DEFAULT 0, session TEXT NOT NULL DEFAULT '', employee TEXT NOT NULL DEFAULT '', full_name TEXT NOT NULL DEFAULT '', contractor TEXT NOT NULL DEFAULT '', borrowed_at INTEGER NOT NULL DEFAULT 0, return_pending INTEGER NOT NULL DEFAULT 0, last_returned_session TEXT NOT NULL DEFAULT '', conflict_session TEXT NOT NULL DEFAULT '', conflict_employee TEXT NOT NULL DEFAULT '', conflict_reason TEXT NOT NULL DEFAULT '', conflict_discard INTEGER NOT NULL DEFAULT 0, last_discarded_session TEXT NOT NULL DEFAULT '', app_hash TEXT NOT NULL DEFAULT '', apps_json TEXT NOT NULL DEFAULT '[]', policy_sent_rev INTEGER NOT NULL DEFAULT -1, policy_received_rev INTEGER NOT NULL DEFAULT -1, policy_applied_rev INTEGER NOT NULL DEFAULT -1)");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_employee_active ON pdam_device(employee) WHERE session<>''");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_device_delta ON pdam_device(state_rev)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_employee_limit(employee TEXT PRIMARY KEY, max_devices INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_policy(device_key TEXT NOT NULL, package_name TEXT NOT NULL, cert_hash TEXT NOT NULL, allowed INTEGER NOT NULL CHECK(allowed IN(0,1)), PRIMARY KEY(device_key,package_name,cert_hash))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_events(seq INTEGER PRIMARY KEY,event_id TEXT NOT NULL UNIQUE,device_key TEXT NOT NULL,loan_rev INTEGER NOT NULL,payload TEXT NOT NULL,UNIQUE(device_key,loan_rev))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_managers(client_id TEXT PRIMARY KEY, actor TEXT NOT NULL, ack_seq INTEGER NOT NULL, delivered_seq INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_totp(actor TEXT PRIMARY KEY,secret TEXT NOT NULL,last_step INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_totp_pending(actor TEXT PRIMARY KEY,secret TEXT NOT NULL,session_hash TEXT NOT NULL,expires_at INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_totp_attempt(actor TEXT NOT NULL,purpose TEXT NOT NULL,window_at INTEGER NOT NULL,attempts INTEGER NOT NULL,PRIMARY KEY(actor,purpose))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_business_step(actor TEXT PRIMARY KEY,version INTEGER NOT NULL,last_step INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_auth_session(token_hash TEXT PRIMARY KEY,actor TEXT NOT NULL,expires_at INTEGER NOT NULL)");
  if(!hasColumn(s,"pdam_auth_session","proof_type"))q.exec("ALTER TABLE pdam_auth_session ADD COLUMN proof_type TEXT NOT NULL DEFAULT 'login'");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_remember(token_hash TEXT PRIMARY KEY,actor TEXT NOT NULL,expires_at INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_remember_access(session_hash TEXT PRIMARY KEY,remember_hash TEXT NOT NULL,restored INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_fleet_key(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,secret TEXT NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_setup_ticket(ticket_hash TEXT PRIMARY KEY,serial TEXT NOT NULL,expires_at INTEGER NOT NULL,device_key TEXT NOT NULL DEFAULT '',credential_hash TEXT NOT NULL DEFAULT '')");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_pending_device(device_key TEXT NOT NULL, credential_hash TEXT NOT NULL, serial TEXT NOT NULL, model TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(device_key,credential_hash))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_maintenance_cap(device_key TEXT PRIMARY KEY,seen_at INTEGER NOT NULL,owner_present INTEGER NOT NULL)");
  // Opt-in telemetry only, no operational Inventory tables or periodic server work.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_telemetry_v1(device_key TEXT PRIMARY KEY, credential_hash TEXT NOT NULL, battery_pct INTEGER NOT NULL, charging INTEGER NOT NULL, battery_at INTEGER NOT NULL, contact_at INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_owner_maintenance(request_id TEXT PRIMARY KEY,device_key TEXT NOT NULL,actor TEXT NOT NULL,auth_hash TEXT NOT NULL,loan_rev INTEGER NOT NULL,expires_at INTEGER NOT NULL,status TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,error_code TEXT NOT NULL DEFAULT '', target_json TEXT NOT NULL)");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_maintenance_device ON pdam_owner_maintenance(device_key,created_at)");
  // Repair v2 is an opt-in, durable intent, not a long-lived execution grant.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_repair_intent(request_id TEXT PRIMARY KEY,device_key TEXT NOT NULL,credential_hash TEXT NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_timed_lock(device_key TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0,until_ms INTEGER NOT NULL DEFAULT 0,received_revision INTEGER NOT NULL DEFAULT 0,applied_revision INTEGER NOT NULL DEFAULT 0,seen_at INTEGER NOT NULL DEFAULT 0)");
  if(!hasColumn(s,"pdam_timed_lock","credential_hash"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN credential_hash TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_timed_lock","mode"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN mode TEXT NOT NULL DEFAULT 'TIMED'");
  if(!hasColumn(s,"pdam_timed_lock","duration_ms"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_timed_lock","desired_state"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN desired_state TEXT NOT NULL DEFAULT 'UNLOCKED'");
  if(!hasColumn(s,"pdam_timed_lock","queued_at"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN queued_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_timed_lock","expires_at"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_timed_lock","received_at"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN received_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_timed_lock","status"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN status TEXT NOT NULL DEFAULT 'IDLE'");
  if(!hasColumn(s,"pdam_timed_lock","reason"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN reason TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_timed_lock","request_id"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN request_id TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_timed_lock","supports_v2"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN supports_v2 INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_timed_lock","active_revision")){
    q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_revision INTEGER NOT NULL DEFAULT 0");
    if(!hasColumn(s,"pdam_timed_lock","active_mode"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_mode TEXT NOT NULL DEFAULT 'NONE'");
    if(!hasColumn(s,"pdam_timed_lock","active_duration_ms"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_duration_ms INTEGER NOT NULL DEFAULT 0");
    if(!hasColumn(s,"pdam_timed_lock","active_until_ms"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_until_ms INTEGER NOT NULL DEFAULT 0");
    if(!hasColumn(s,"pdam_timed_lock","active_received_at"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_received_at INTEGER NOT NULL DEFAULT 0");
    if(!hasColumn(s,"pdam_timed_lock","active_applied_revision"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_applied_revision INTEGER NOT NULL DEFAULT 0");
    if(!hasColumn(s,"pdam_timed_lock","active_local_unlock_revision"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_local_unlock_revision INTEGER NOT NULL DEFAULT 0");
    // Preserve already-active pre-migration locks (both legacy v1 and applied v2) without touching historical rows.
    q.exec("UPDATE pdam_timed_lock SET active_revision=revision,active_mode=CASE WHEN mode IN ('TIMED','INDEFINITE') THEN mode ELSE 'TIMED' END,active_duration_ms=duration_ms,active_until_ms=CASE WHEN mode='INDEFINITE' THEN 0 ELSE until_ms END,active_received_at=received_at,active_applied_revision=applied_revision WHERE revision>0 AND status NOT IN ('REJECTED','CANCELLED','EXPIRED','UNLOCKED') AND ((supports_v2=0 AND until_ms>0) OR (supports_v2=1 AND desired_state='LOCKED' AND received_revision>=revision))");
  }
  if(!hasColumn(s,"pdam_timed_lock","active_mode"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_mode TEXT NOT NULL DEFAULT 'NONE'");
  if(!hasColumn(s,"pdam_timed_lock","active_duration_ms"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_duration_ms INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_timed_lock","active_until_ms"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_until_ms INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_timed_lock","active_received_at"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_received_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_timed_lock","active_applied_revision"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_applied_revision INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_timed_lock","active_local_unlock_revision"))q.exec("ALTER TABLE pdam_timed_lock ADD COLUMN active_local_unlock_revision INTEGER NOT NULL DEFAULT 0");
  // Independent Locate / Ring channel (no 24h TTL; separate revision & receipts from timed-lock).
  q.exec("CREATE TABLE IF NOT EXISTS pdam_locate(device_key TEXT PRIMARY KEY,credential_hash TEXT NOT NULL DEFAULT '',revision INTEGER NOT NULL DEFAULT 0,desired_state TEXT NOT NULL DEFAULT 'IDLE',status TEXT NOT NULL DEFAULT 'IDLE',queued_at INTEGER NOT NULL DEFAULT 0,received_revision INTEGER NOT NULL DEFAULT 0,started_at INTEGER NOT NULL DEFAULT 0,ended_at INTEGER NOT NULL DEFAULT 0,end_revision INTEGER NOT NULL DEFAULT 0,reason TEXT NOT NULL DEFAULT '',request_id TEXT NOT NULL DEFAULT '',supports_v1 INTEGER NOT NULL DEFAULT 0,seen_at INTEGER NOT NULL DEFAULT 0)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_notice(message_id TEXT PRIMARY KEY, actor TEXT NOT NULL, text TEXT NOT NULL, targets_json TEXT NOT NULL, ttl_minutes INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_notice_target(message_id TEXT NOT NULL, device_key TEXT NOT NULL, sent_at INTEGER NOT NULL DEFAULT 0, displayed_at INTEGER NOT NULL DEFAULT 0, dismissed_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(message_id,device_key))");
  if(!hasColumn(s,"pdam_notice_target","fallback_notified_at"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN fallback_notified_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_notice_target","revoked_at"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN revoked_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_notice_target","revoked_by"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN revoked_by TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_notice_target","revoke_reason"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN revoke_reason TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_notice_target","revoked_ack_at"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN revoked_ack_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_notice_target","revoke_revision"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN revoke_revision INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_notice_target","display_state"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN display_state TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_notice_target","display_reason"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN display_reason TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_notice_target","display_surface"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN display_surface TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_notice_target","display_updated_at"))q.exec("ALTER TABLE pdam_notice_target ADD COLUMN display_updated_at INTEGER NOT NULL DEFAULT 0");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_notice_device ON pdam_notice_target(device_key,dismissed_at)");
  if(!hasColumn(s,"pdam_device","session_synced_revision"))q.exec("ALTER TABLE pdam_device ADD COLUMN session_synced_revision INTEGER NOT NULL DEFAULT 0");
  // PACK 6 G3: Shared shift per (canonical MNV, Vietnam business date), session link, audit, and permission report.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_employee_shift(employee_key TEXT NOT NULL,employee_code TEXT NOT NULL,business_date TEXT NOT NULL,shift_code TEXT NOT NULL CHECK(shift_code IN ('CA_1','CA_2','CA_HC')),shift_revision INTEGER NOT NULL DEFAULT 1,source TEXT NOT NULL DEFAULT 'LAUNCHER',updated_by TEXT NOT NULL DEFAULT '',updated_at INTEGER NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(employee_key,business_date))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_loan_session_shift(session_id TEXT PRIMARY KEY,device_key TEXT NOT NULL,employee_key TEXT NOT NULL,employee_code TEXT NOT NULL,business_date TEXT NOT NULL DEFAULT '',shift_status TEXT NOT NULL DEFAULT 'UNASSIGNED',time_verified INTEGER NOT NULL DEFAULT 1,continued_from_previous_day INTEGER NOT NULL DEFAULT 0,started_at INTEGER NOT NULL,ended_at INTEGER NOT NULL DEFAULT 0,end_time_verified INTEGER NOT NULL DEFAULT 0,source TEXT NOT NULL DEFAULT 'ONLINE',created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)");
  if(!hasColumn(s,"pdam_loan_session_shift","business_date_source")){
    q.exec("ALTER TABLE pdam_loan_session_shift ADD COLUMN business_date_source TEXT NOT NULL DEFAULT ''");
    q.exec("UPDATE pdam_loan_session_shift SET business_date_source=CASE WHEN time_verified=1 AND business_date<>'' THEN 'SERVER_ONLINE' WHEN business_date<>'' THEN 'MANAGER_CONFIRMED' ELSE 'UNVERIFIED' END WHERE business_date_source=''");
  }
  q.exec("CREATE INDEX IF NOT EXISTS pdam_lss_emp_ended ON pdam_loan_session_shift(employee_key,ended_at DESC)");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_lss_device ON pdam_loan_session_shift(device_key,started_at DESC)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_shift_audit(audit_id TEXT PRIMARY KEY,at INTEGER NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,employee_key TEXT NOT NULL,employee_code TEXT NOT NULL,business_date TEXT NOT NULL,previous_shift TEXT NOT NULL DEFAULT '',new_shift TEXT NOT NULL,previous_revision INTEGER NOT NULL DEFAULT 0,new_revision INTEGER NOT NULL DEFAULT 1,idempotency_key TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',detail_json TEXT NOT NULL DEFAULT '{}')");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_shift_audit_emp ON pdam_shift_audit(employee_key,business_date,at DESC)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_device_permission_report(device_key TEXT PRIMARY KEY,credential_hash TEXT NOT NULL,report_hash TEXT NOT NULL,report_revision INTEGER NOT NULL DEFAULT 1,mode TEXT NOT NULL,missing_badge_count INTEGER NOT NULL DEFAULT 0,notice_last_reason TEXT NOT NULL DEFAULT '',items_json TEXT NOT NULL DEFAULT '[]',exceptions_json TEXT NOT NULL DEFAULT '',reported_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_apk(job_id TEXT PRIMARY KEY,actor TEXT NOT NULL,package_name TEXT NOT NULL,version_code INTEGER NOT NULL,sha256 TEXT NOT NULL,cert_hash TEXT NOT NULL,byte_size INTEGER NOT NULL,expires_at INTEGER NOT NULL,dispatched INTEGER NOT NULL DEFAULT 0,cancelled INTEGER NOT NULL DEFAULT 0,targets_json TEXT NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_apk_chunk(job_id TEXT NOT NULL,chunk_index INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(job_id,chunk_index))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_apk_target(job_id TEXT NOT NULL,device_key TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',error_code TEXT NOT NULL DEFAULT '',PRIMARY KEY(job_id,device_key))");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_apk_device ON pdam_apk_target(device_key,status)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_apk_remove_target(job_id TEXT NOT NULL,device_key TEXT NOT NULL,credential_hash TEXT NOT NULL,PRIMARY KEY(job_id,device_key))");
  // Metadata only; short-lived LAN capability is scoped to the enrolled target.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_apk_delivery(job_id TEXT PRIMARY KEY,kind TEXT NOT NULL,url TEXT NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_apk_delivery_target(job_id TEXT NOT NULL,device_key TEXT NOT NULL,credential_hash TEXT NOT NULL,download_token TEXT NOT NULL,PRIMARY KEY(job_id,device_key))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_reapproval(device_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, actor TEXT NOT NULL, requested_at INTEGER NOT NULL, ack_at INTEGER NOT NULL DEFAULT 0)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_reapproval_cap(device_key TEXT PRIMARY KEY)");
  // Minimal deletion marker only; no employee, device credential, or policy content.
  // Creation is reserved for the later authenticated, offline-safe deletion transaction.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_device_deleted(device_key TEXT PRIMARY KEY,state_rev INTEGER NOT NULL UNIQUE)");
  if(!hasColumn(s,"pdam_device_deleted","session_revision"))q.exec("ALTER TABLE pdam_device_deleted ADD COLUMN session_revision INTEGER NOT NULL DEFAULT 0");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_delete_cap(device_key TEXT PRIMARY KEY)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_delete_request(device_key TEXT PRIMARY KEY,revision INTEGER NOT NULL)");
  // Restricted receipt: revoked credential can read only its own deletion result.
  // Retain loan revision independently of registration so a fresh enrollment cannot reuse old event IDs.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_delete_receipt(device_key TEXT NOT NULL,credential_hash TEXT NOT NULL,revision INTEGER NOT NULL,loan_rev INTEGER NOT NULL,PRIMARY KEY(device_key,credential_hash))");
  // QA-only Session Link. No ordinary Inventory account is enrolled implicitly.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_session_link_qa(device_key TEXT PRIMARY KEY,credential_hash TEXT NOT NULL,loan_id TEXT NOT NULL,loan_rev INTEGER NOT NULL,cert_hash TEXT NOT NULL,grant_id TEXT NOT NULL,expires_at INTEGER NOT NULL,user_id TEXT NOT NULL,firebase_uid TEXT NOT NULL,session_device TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_condition(device_key TEXT PRIMARY KEY,broken INTEGER NOT NULL CHECK(broken IN(0,1)))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_condition_audit(revision INTEGER PRIMARY KEY,device_key TEXT NOT NULL,serial TEXT NOT NULL,actor TEXT NOT NULL,previous INTEGER NOT NULL,broken INTEGER NOT NULL,at INTEGER NOT NULL)");
  if(!hasColumn(s,"pdam_condition","damaged"))q.exec("ALTER TABLE pdam_condition ADD COLUMN damaged INTEGER NOT NULL DEFAULT 0 CHECK(damaged IN(0,1))");
  if(!hasColumn(s,"pdam_condition_audit","damaged"))q.exec("ALTER TABLE pdam_condition_audit ADD COLUMN damaged INTEGER NOT NULL DEFAULT 0 CHECK(damaged IN(0,1))");
  // Condition v2 keeps the legacy broken/damaged booleans exact while exposing
  // one explicit three-value state. Rows migrated from the old boolean-only
  // model are flagged for a human condition review; no flag is invented.
  const legacyCondition=!hasColumn(s,"pdam_condition","condition_state");
  if(!hasColumn(s,"pdam_condition","condition_state"))q.exec("ALTER TABLE pdam_condition ADD COLUMN condition_state TEXT NOT NULL DEFAULT 'INTACT'");
  if(!hasColumn(s,"pdam_condition","review_required"))q.exec("ALTER TABLE pdam_condition ADD COLUMN review_required INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_condition","updated_at"))q.exec("ALTER TABLE pdam_condition ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_condition_audit","condition_state"))q.exec("ALTER TABLE pdam_condition_audit ADD COLUMN condition_state TEXT NOT NULL DEFAULT ''");
  if(legacyCondition){
    q.exec("UPDATE pdam_condition SET condition_state=CASE WHEN damaged=1 THEN 'DAMAGED' WHEN broken=1 THEN 'SCREEN_BROKEN' ELSE 'INTACT' END,review_required=CASE WHEN broken=1 OR damaged=1 THEN 1 ELSE 0 END,updated_at=COALESCE(updated_at,0)");
  }
  q.exec("CREATE TABLE IF NOT EXISTS pdam_history_archive(session TEXT PRIMARY KEY,device_key TEXT NOT NULL,serial TEXT NOT NULL,employee TEXT NOT NULL,name TEXT NOT NULL,contractor TEXT NOT NULL,borrowed_at INTEGER NOT NULL,returned_at INTEGER,broken INTEGER NOT NULL CHECK(broken IN(0,1)),revision INTEGER NOT NULL)");
  if(!hasColumn(s,"pdam_history_archive","returned_by"))q.exec("ALTER TABLE pdam_history_archive ADD COLUMN returned_by TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_device","return_requested_by"))q.exec("ALTER TABLE pdam_device ADD COLUMN return_requested_by TEXT NOT NULL DEFAULT ''");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_history_archive_revision ON pdam_history_archive(revision,session)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_history_migration(id INTEGER PRIMARY KEY CHECK(id=1))");
  // Durable last contact, charging state and explicit session revision. These
  // additions never create a fake device key and never rewrite loan events.
  if(!hasColumn(s,"pdam_device","session_revision"))q.exec("ALTER TABLE pdam_device ADD COLUMN session_revision INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_device","last_sync_at"))q.exec("ALTER TABLE pdam_device ADD COLUMN last_sync_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_device","charging"))q.exec("ALTER TABLE pdam_device ADD COLUMN charging INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_device","charging_at"))q.exec("ALTER TABLE pdam_device ADD COLUMN charging_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_device","launcher_handover_at"))q.exec("ALTER TABLE pdam_device ADD COLUMN launcher_handover_at INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_device","launcher_handover_by"))q.exec("ALTER TABLE pdam_device ADD COLUMN launcher_handover_by TEXT NOT NULL DEFAULT ''");
  // Manual assets have a serial + condition but deliberately no device key.
  // They cannot be borrowed or handed over until an enrolled device merges them.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_manual_asset(serial TEXT PRIMARY KEY,model TEXT NOT NULL DEFAULT '',condition_state TEXT NOT NULL,broken INTEGER NOT NULL CHECK(broken IN(0,1)),damaged INTEGER NOT NULL CHECK(damaged IN(0,1)),review_required INTEGER NOT NULL DEFAULT 0,note TEXT NOT NULL DEFAULT '',device_key TEXT NOT NULL DEFAULT '',merged_at INTEGER NOT NULL DEFAULT 0,created_by TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_manual_asset_device ON pdam_manual_asset(device_key)");
  // A snapshot key is for Manager cache identity only, never a device credential.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_manual_projection(serial TEXT PRIMARY KEY, snapshot_key TEXT NOT NULL UNIQUE, state_rev INTEGER NOT NULL UNIQUE, retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN(0,1)))");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_manual_projection_revision ON pdam_manual_projection(state_rev)");
  // Device-authenticated charge events are append-only and idempotent by both
  // event id and (device,time,state). No OTP or employee data is stored here.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_charge_event(event_id TEXT PRIMARY KEY,device_key TEXT NOT NULL,event_time INTEGER NOT NULL,charging INTEGER NOT NULL,source TEXT NOT NULL DEFAULT '',received_at INTEGER NOT NULL,UNIQUE(device_key,event_time,charging))");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_charge_event_device ON pdam_charge_event(device_key,event_time DESC)");
  // V2.1 canonical asset projection is additive. Legacy device/manual tables remain
  // authoritative for old clients, while every projection write is revisioned.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_asset(asset_id TEXT PRIMARY KEY,device_key TEXT NOT NULL DEFAULT '',serial TEXT NOT NULL UNIQUE,model TEXT NOT NULL DEFAULT '',asset_state TEXT NOT NULL CHECK(asset_state IN ('AVAILABLE','LENT_OUT','SENT_FOR_REPAIR','DAMAGED_AT_DC')),exterior TEXT NOT NULL CHECK(exterior IN ('GOOD','SCREEN_BROKEN')),physical_state TEXT NOT NULL CHECK(physical_state IN ('INTACT','SCREEN_BROKEN','DAMAGED')),employee_code TEXT NOT NULL DEFAULT '',loan_session_id TEXT NOT NULL DEFAULT '',recall_state TEXT NOT NULL DEFAULT 'IDLE' CHECK(recall_state IN ('IDLE','RECALL_PENDING','RECALL_ACK','RECALLED')),review_required INTEGER NOT NULL DEFAULT 0,asset_revision INTEGER NOT NULL DEFAULT 1,updated_at INTEGER NOT NULL)");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_asset_device ON pdam_asset(device_key)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_asset_audit(audit_id TEXT PRIMARY KEY,asset_id TEXT NOT NULL,request_id TEXT NOT NULL,actor TEXT NOT NULL,rule TEXT NOT NULL,previous_revision INTEGER NOT NULL,new_revision INTEGER NOT NULL,at INTEGER NOT NULL,detail_json TEXT NOT NULL DEFAULT '{}')");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_asset_audit_asset ON pdam_asset_audit(asset_id,at DESC)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_picker_revoke_outbox(outbox_id TEXT PRIMARY KEY,idempotency_key TEXT NOT NULL DEFAULT '',loan_session_id TEXT NOT NULL,employee_code TEXT NOT NULL,device_key TEXT NOT NULL,user_id TEXT NOT NULL DEFAULT '',firebase_uid TEXT NOT NULL DEFAULT '',android_session_device_id TEXT NOT NULL DEFAULT '',android_session_generation INTEGER NOT NULL DEFAULT 0,launcher_revoked INTEGER NOT NULL DEFAULT 1,revoked_generation INTEGER NOT NULL DEFAULT 0,loan_ended_at INTEGER NOT NULL,trusted INTEGER NOT NULL DEFAULT 0,reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING',attempts INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL,dispatched_at INTEGER NOT NULL DEFAULT 0)");
  if(!hasColumn(s,"pdam_picker_revoke_outbox","idempotency_key"))q.exec("ALTER TABLE pdam_picker_revoke_outbox ADD COLUMN idempotency_key TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_picker_revoke_outbox","user_id"))q.exec("ALTER TABLE pdam_picker_revoke_outbox ADD COLUMN user_id TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_picker_revoke_outbox","firebase_uid"))q.exec("ALTER TABLE pdam_picker_revoke_outbox ADD COLUMN firebase_uid TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_picker_revoke_outbox","android_session_device_id"))q.exec("ALTER TABLE pdam_picker_revoke_outbox ADD COLUMN android_session_device_id TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_picker_revoke_outbox","android_session_generation"))q.exec("ALTER TABLE pdam_picker_revoke_outbox ADD COLUMN android_session_generation INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_picker_revoke_outbox","launcher_revoked"))q.exec("ALTER TABLE pdam_picker_revoke_outbox ADD COLUMN launcher_revoked INTEGER NOT NULL DEFAULT 1");
  if(!hasColumn(s,"pdam_picker_revoke_outbox","revoked_generation"))q.exec("ALTER TABLE pdam_picker_revoke_outbox ADD COLUMN revoked_generation INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_picker_revoke_outbox","next_attempt_at"))q.exec("ALTER TABLE pdam_picker_revoke_outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_picker_revoke_outbox_pending ON pdam_picker_revoke_outbox(status,created_at)");
  q.exec("CREATE UNIQUE INDEX IF NOT EXISTS pdam_picker_revoke_outbox_idem ON pdam_picker_revoke_outbox(idempotency_key) WHERE idempotency_key<>''");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_loan_session_binding(loan_session_id TEXT PRIMARY KEY,device_key TEXT NOT NULL,employee_code TEXT NOT NULL,user_id TEXT NOT NULL,firebase_uid TEXT NOT NULL,android_session_device_id TEXT NOT NULL,android_session_generation INTEGER NOT NULL,bound_at INTEGER NOT NULL,verified INTEGER NOT NULL DEFAULT 1)");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_loan_session_binding_device ON pdam_loan_session_binding(device_key,bound_at DESC)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_picker_revoke_config(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 1)");
  q.exec("INSERT OR IGNORE INTO pdam_picker_revoke_config(id,enabled) VALUES(1,1)");
  // V2.1 L6 per-device OTP key lifecycle (separate from legacy pdam_fleet_key).
  q.exec("CREATE TABLE IF NOT EXISTS pdam_device_otp_key(device_key TEXT NOT NULL,otp_key_version INTEGER NOT NULL,secret_hex TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('PENDING','PROVISIONED','ACTIVE','RETIRING','REVOKED')),created_at INTEGER NOT NULL,provisioned_at INTEGER NOT NULL DEFAULT 0,acked_at INTEGER NOT NULL DEFAULT 0,revoked_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(device_key,otp_key_version))");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_device_otp_key_state ON pdam_device_otp_key(device_key,state,otp_key_version DESC)");
  // V2.1 M5 package-level deny list (deny wins over allow; protected packages forbidden).
  q.exec("CREATE TABLE IF NOT EXISTS pdam_package_deny(device_key TEXT NOT NULL,package_name TEXT NOT NULL,updated_at INTEGER NOT NULL,actor TEXT NOT NULL DEFAULT '',PRIMARY KEY(device_key,package_name))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_policy_batch_preview(preview_id TEXT PRIMARY KEY,actor TEXT NOT NULL,site TEXT NOT NULL DEFAULT '',digest TEXT NOT NULL,scope_json TEXT NOT NULL DEFAULT '{}',targets_json TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,consumed_at INTEGER NOT NULL DEFAULT 0)");
  if(!hasColumn(s,"pdam_meta","global_policy_revision")){
    q.exec("ALTER TABLE pdam_meta ADD COLUMN global_policy_revision INTEGER NOT NULL DEFAULT 0");
    q.exec("UPDATE pdam_meta SET global_policy_revision=policy_rev WHERE id=1 AND global_policy_revision=0 AND policy_rev>0");
  }
  if(!hasColumn(s,"pdam_device","device_policy_revision"))q.exec("ALTER TABLE pdam_device ADD COLUMN device_policy_revision INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_device","launcher_version"))q.exec("ALTER TABLE pdam_device ADD COLUMN launcher_version TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_device","launcher_mode"))q.exec("ALTER TABLE pdam_device ADD COLUMN launcher_mode TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_device","enforcement_health"))q.exec("ALTER TABLE pdam_device ADD COLUMN enforcement_health TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_device","reported_lock_level"))q.exec("ALTER TABLE pdam_device ADD COLUMN reported_lock_level TEXT NOT NULL DEFAULT ''");
  if(!hasColumn(s,"pdam_device","home_verified"))q.exec("ALTER TABLE pdam_device ADD COLUMN home_verified INTEGER");
  if(!hasColumn(s,"pdam_device","guard_connected"))q.exec("ALTER TABLE pdam_device ADD COLUMN guard_connected INTEGER");
  if(!hasColumn(s,"pdam_device","capability_updated_at"))q.exec("ALTER TABLE pdam_device ADD COLUMN capability_updated_at INTEGER NOT NULL DEFAULT 0");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_asset_migration(id INTEGER PRIMARY KEY CHECK(id=1))");
  s.storage.transactionSync(()=>{
    if(!first(s,"SELECT id FROM pdam_asset_migration WHERE id=1")){
      const now=Date.now();
      for(const d of q.exec<Row>("SELECT * FROM pdam_device").toArray()){
        const c=condition(s,str(d.device_key));
        const state=str(d.session)?"LENT_OUT":activeMaintenance(s,str(d.device_key))?"SENT_FOR_REPAIR":c.condition_state==="DAMAGED"?"DAMAGED_AT_DC":"AVAILABLE";
        const ext=inferLegacyExterior(s,str(d.device_key),str(d.serial),c.broken,c.damaged||c.condition_state==="DAMAGED",c.review_required);
        q.exec("INSERT OR IGNORE INTO pdam_asset(asset_id,device_key,serial,model,asset_state,exterior,physical_state,employee_code,loan_session_id,recall_state,review_required,asset_revision,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",str(d.device_key),str(d.device_key),str(d.serial),str(d.model),state,ext.exterior,c.condition_state,str(d.employee),str(d.session),"IDLE",ext.review_required,1,now);
      }
      for(const a of q.exec<Row>("SELECT * FROM pdam_manual_asset WHERE merged_at=0").toArray()){
        const isDamaged=Number(a.damaged)===1||str(a.condition_state)==="DAMAGED";
        const state=isDamaged?"DAMAGED_AT_DC":"AVAILABLE";
        const ext=inferLegacyExterior(s,"",str(a.serial),Number(a.broken)===1,isDamaged,Number(a.review_required||0)===1);
        q.exec("INSERT OR IGNORE INTO pdam_asset(asset_id,serial,model,asset_state,exterior,physical_state,review_required,asset_revision,updated_at) VALUES(?,?,?,?,?,?,?,?,?)","manual:"+str(a.serial),str(a.serial),str(a.model),state,ext.exterior,str(a.condition_state)||"INTACT",ext.review_required,1,now);
      }
      q.exec("INSERT INTO pdam_asset_migration VALUES(1)");
    }
  });
  if(!hasColumn(s,"pdam_asset","department_loan_state"))q.exec("ALTER TABLE pdam_asset ADD COLUMN department_loan_state TEXT NOT NULL DEFAULT 'NONE'");
  if(!hasColumn(s,"pdam_asset","department_loan_rev"))q.exec("ALTER TABLE pdam_asset ADD COLUMN department_loan_rev INTEGER NOT NULL DEFAULT 0");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_asset_dept_loan_migration(id INTEGER PRIMARY KEY CHECK(id=1))");
  s.storage.transactionSync(()=>{
    if(!first(s,"SELECT id FROM pdam_asset_dept_loan_migration WHERE id=1")){
      const now=Date.now();
      for(const a of q.exec<Row>("SELECT * FROM pdam_asset WHERE asset_state='LENT_OUT' AND department_loan_state='NONE'").toArray()){
        const dk=str(a.device_key);
        if(!dk){
          q.exec("UPDATE pdam_asset SET department_loan_state='ACTIVE',department_loan_rev=MAX(1,department_loan_rev),updated_at=? WHERE asset_id=?",now,str(a.asset_id));
          continue;
        }
        const dev=device(s,dk);
        if(dev&&str(dev.session)!==""){
          // Active MNV session: keep department_loan_state='NONE' (not an inter-department loan).
          continue;
        }
        const hasAudit=first(s,"SELECT audit_id FROM pdam_asset_audit WHERE asset_id=? AND rule IN ('ASSET_UPDATE','ASSET_ADD','ASSET_DEPT_LOAN') AND detail_json LIKE '%\"asset_state\":\"LENT_OUT\"%' LIMIT 1",str(a.asset_id));
        if(hasAudit){
          q.exec("UPDATE pdam_asset SET department_loan_state='ACTIVE',department_loan_rev=MAX(1,department_loan_rev),updated_at=? WHERE asset_id=?",now,str(a.asset_id));
        }else{
          // Ambiguous legacy row (no active session and no explicit audit): preserve LENT_OUT and flag review_required; never silently open borrow.
          q.exec("UPDATE pdam_asset SET review_required=1,updated_at=? WHERE asset_id=?",now,str(a.asset_id));
        }
      }
      q.exec("INSERT INTO pdam_asset_dept_loan_migration VALUES(1)");
    }
  });
  q.exec("CREATE TABLE IF NOT EXISTS pdam_manual_projection_backfill(id INTEGER PRIMARY KEY CHECK(id=1))");
  s.storage.transactionSync(()=>{
    if(!first(s,"SELECT id FROM pdam_manual_projection_backfill WHERE id=1")){
      for(const a of q.exec<Row>("SELECT serial FROM pdam_manual_asset WHERE merged_at=0").toArray()){
        if(!first(s,"SELECT serial FROM pdam_manual_projection WHERE serial=?",str(a.serial))){
          publishManualAsset(s,str(a.serial));
        }
      }
      q.exec("INSERT INTO pdam_manual_projection_backfill VALUES(1)");
    }
  });
  // Server-side forced transitions keep an immutable audit trail and a durable
  // idempotency receipt so a retried Manager request cannot double-apply.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_admin_audit(audit_id TEXT PRIMARY KEY,at INTEGER NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,device_key TEXT NOT NULL DEFAULT '',serial TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',expected_revision INTEGER NOT NULL DEFAULT -1,result_revision INTEGER NOT NULL DEFAULT 0,idempotency_key TEXT NOT NULL DEFAULT '',detail_json TEXT NOT NULL DEFAULT '{}')");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_admin_audit_device ON pdam_admin_audit(device_key,at DESC)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_idempotency(key TEXT PRIMARY KEY,actor TEXT NOT NULL,operation TEXT NOT NULL,request_hash TEXT NOT NULL,status INTEGER NOT NULL,response_json TEXT NOT NULL,created_at INTEGER NOT NULL)");
  // B2 realtime command transport: command state is independent of device
  // state and never rewrites the device lifecycle/enums used by old Managers.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_command(command_id TEXT PRIMARY KEY,device_key TEXT NOT NULL,command_type TEXT NOT NULL,state TEXT NOT NULL,actor TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',payload_json TEXT NOT NULL DEFAULT '{}',expected_loan_session_id TEXT NOT NULL DEFAULT '',expected_revision INTEGER NOT NULL DEFAULT -1,lock_mode TEXT NOT NULL DEFAULT '',result_lock_level TEXT NOT NULL DEFAULT '',error_code TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL,sent_at INTEGER NOT NULL DEFAULT 0,acked_at INTEGER NOT NULL DEFAULT 0,executed_at INTEGER NOT NULL DEFAULT 0,expires_at INTEGER NOT NULL DEFAULT 0,superseded_by TEXT NOT NULL DEFAULT '',idempotency_key TEXT NOT NULL DEFAULT '',result_json TEXT NOT NULL DEFAULT '{}')");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_command_device ON pdam_command(device_key,state,created_at)");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_command_created ON pdam_command(created_at DESC)");
  // Time-limited explicit multi-device exception for one MNV. Default remains 1.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_multi_device_grant(employee TEXT PRIMARY KEY,max_devices INTEGER NOT NULL,expires_at INTEGER NOT NULL,granted_by TEXT NOT NULL,reason TEXT NOT NULL,created_at INTEGER NOT NULL)");
  // OfflineSessionJournal reconciliation is append-only and idempotent per
  // (device_key, entry_id). Unknown cache identity stays PENDING_RECONCILIATION.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_offline_journal(device_key TEXT NOT NULL,entry_id TEXT NOT NULL,sequence INTEGER NOT NULL,entry_type TEXT NOT NULL,at INTEGER NOT NULL,session TEXT NOT NULL DEFAULT '',employee_code TEXT NOT NULL DEFAULT '',next_employee_code TEXT NOT NULL DEFAULT '',next_session TEXT NOT NULL DEFAULT '',status TEXT NOT NULL,pending_reconciliation INTEGER NOT NULL DEFAULT 0,payload_hash TEXT NOT NULL,result_json TEXT NOT NULL DEFAULT '{}',received_at INTEGER NOT NULL,applied_at INTEGER NOT NULL DEFAULT 0,resolved_at INTEGER NOT NULL DEFAULT 0,resolved_by TEXT NOT NULL DEFAULT '',PRIMARY KEY(device_key,entry_id))");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_offline_journal_pending ON pdam_offline_journal(pending_reconciliation,received_at)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_ws_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_ws_state(device_key TEXT PRIMARY KEY,connection_generation INTEGER NOT NULL,last_connected_at INTEGER NOT NULL DEFAULT 0,last_disconnected_at INTEGER NOT NULL DEFAULT 0)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_screen_state(device_key TEXT PRIMARY KEY,credential_hash TEXT NOT NULL,session_id TEXT NOT NULL,seq INTEGER NOT NULL,interactive INTEGER NOT NULL,was_online_before_off INTEGER NOT NULL DEFAULT 0,last_active_at INTEGER NOT NULL DEFAULT 0,off_since_at INTEGER NOT NULL DEFAULT 0,offline_at INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL DEFAULT 0)");
  // Actual device lock state is independent of any single command row, so a
  // SECURITY_LOCK remains effective after its command becomes EXECUTED.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_device_lock(device_key TEXT PRIMARY KEY,lock_level TEXT NOT NULL DEFAULT 'UNLOCKED',command_id TEXT NOT NULL DEFAULT '',updated_at INTEGER NOT NULL DEFAULT 0)");
  if(!hasColumn(s,"pdam_telemetry_v1","battery_revision"))q.exec("ALTER TABLE pdam_telemetry_v1 ADD COLUMN battery_revision INTEGER NOT NULL DEFAULT 0");
  if(!hasColumn(s,"pdam_telemetry_v1","connection_generation"))q.exec("ALTER TABLE pdam_telemetry_v1 ADD COLUMN connection_generation INTEGER NOT NULL DEFAULT 0");
  s.storage.transactionSync(()=>{
    if(!first(s,"SELECT id FROM pdam_history_migration WHERE id=1")){
      // Preserve actual surviving events and the authoritative open sessions; do
      // not invent timestamps for already-pruned historical loans.
      q.exec("INSERT OR IGNORE INTO pdam_history_archive(session,device_key,serial,employee,name,contractor,borrowed_at,returned_at,broken,revision,returned_by) SELECT json_extract(e.payload,'$.session'),e.device_key,COALESCE(d.serial,e.device_key),json_extract(e.payload,'$.employee'),json_extract(e.payload,'$.name'),json_extract(e.payload,'$.contractor'),json_extract(e.payload,'$.at'),NULL,0,e.seq,'' FROM pdam_events e LEFT JOIN pdam_device d ON d.device_key=e.device_key WHERE json_extract(e.payload,'$.returned')=0");
      q.exec("UPDATE pdam_history_archive SET returned_at=(SELECT json_extract(e.payload,'$.at') FROM pdam_events e WHERE json_extract(e.payload,'$.session')=pdam_history_archive.session AND json_extract(e.payload,'$.returned')=1 ORDER BY e.seq DESC LIMIT 1),returned_by=COALESCE((SELECT json_extract(e.payload,'$.returned_by') FROM pdam_events e WHERE json_extract(e.payload,'$.session')=pdam_history_archive.session AND json_extract(e.payload,'$.returned')=1 ORDER BY e.seq DESC LIMIT 1),''),revision=MAX(revision,COALESCE((SELECT MAX(e.seq) FROM pdam_events e WHERE json_extract(e.payload,'$.session')=pdam_history_archive.session),revision))");
      q.exec("INSERT OR IGNORE INTO pdam_history_archive(session,device_key,serial,employee,name,contractor,borrowed_at,returned_at,broken,revision,returned_by) SELECT session,device_key,serial,employee,full_name,contractor,borrowed_at,NULL,0,0,'' FROM pdam_device WHERE session<>'' AND borrowed_at>0");
      q.exec("INSERT INTO pdam_history_migration VALUES(1)");
    }
  });
  // Legacy delete_pending rows predate immediate deletion. Finalize them now so
  // a credential cannot remain permanently pending without a device handshake.
  s.storage.transactionSync(()=>{finalizeLegacyDeletes(s);settleDisabledPermanentLocks(s);});
  // Existing Manager caches may have stored AVAILABLE for an idle damaged
  // device. Refresh each affected snapshot once, without changing its condition,
  // credential, loan or maintenance records. Never reuse a state revision.
  q.exec("CREATE TABLE IF NOT EXISTS pdam_damaged_lifecycle_migration(id INTEGER PRIMARY KEY CHECK(id=1))");
  s.storage.transactionSync(()=>{
    if(!first(s,"SELECT id FROM pdam_damaged_lifecycle_migration WHERE id=1")){
      const rows=q.exec<Row>("SELECT d.* FROM pdam_device d JOIN pdam_condition c ON c.device_key=d.device_key WHERE c.damaged=1 AND d.session='' AND d.return_pending=0").toArray();
      for(const row of rows){
        if(deviceLifecycle(s,row)==="PENDING_REPAIR")q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),str(row.device_key));
      }
      q.exec("INSERT INTO pdam_damaged_lifecycle_migration VALUES(1)");
    }
  });
  s.storage.transactionSync(()=>{repairDuplicateStateRevs(s);});
  ready.add(s);
}
function repairDuplicateStateRevs(s:DurableObjectState):number{
  const q=s.storage.sql;
  const entries:[string,string,number][]=[];
  for(const r of q.exec<Row>("SELECT device_key,state_rev FROM pdam_device").toArray())entries.push(["pdam_device",str(r.device_key),Number(r.state_rev)]);
  for(const r of q.exec<Row>("SELECT device_key,state_rev FROM pdam_device_deleted").toArray())entries.push(["pdam_device_deleted",str(r.device_key),Number(r.state_rev)]);
  for(const r of q.exec<Row>("SELECT snapshot_key,state_rev FROM pdam_manual_projection").toArray())entries.push(["pdam_manual_projection",str(r.snapshot_key),Number(r.state_rev)]);
  const maxRev=entries.reduce((m,e)=>Math.max(m,e[2]),Number(meta(s).state_rev));
  if(maxRev>Number(meta(s).state_rev))q.exec("UPDATE pdam_meta SET state_rev=? WHERE id=1",maxRev);
  const seen=new Set<number>();
  let repaired=0;
  entries.sort((a,b)=>a[2]-b[2]||a[0].localeCompare(b[0])||a[1].localeCompare(b[1]));
  for(const [table,key,rev] of entries){
    if(!seen.has(rev)){seen.add(rev);continue;}
    const next=bump(s);
    if(table==="pdam_device")q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",next,key);
    else if(table==="pdam_device_deleted")q.exec("UPDATE pdam_device_deleted SET state_rev=? WHERE device_key=?",next,key);
    else q.exec("UPDATE pdam_manual_projection SET state_rev=? WHERE snapshot_key=?",next,key);
    repaired++;
  }
  return repaired;
}
function first(s:DurableObjectState,sql:string,...args:SqlStorageValue[]):Row|undefined{
  return s.storage.sql.exec<Row>(sql,...args).toArray()[0];
}
function hasColumn(s:DurableObjectState,table:string,column:string):boolean{
  try{return s.storage.sql.exec(`PRAGMA table_info(${table})`).toArray().some(r=>str(r.name)===column);}catch{return false;}
}
function meta(s:DurableObjectState){return first(s,"SELECT policy_rev,state_rev,event_seq,global_policy_revision FROM pdam_meta WHERE id=1")!;}
function parseSemver(raw:string):[number,number,number]|null{
  const m=/^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  return m?[Number(m[1]),Number(m[2]),Number(m[3])]:null;
}
function compareSemver(a:string,b:string):number{
  const pa=parseSemver(a),pb=parseSemver(b);
  if(!pa||!pb)return 0;
  for(let i=0;i<3;i++)if(pa[i]!==pb[i])return pa[i]-pb[i];
  return 0;
}
function deviceLauncherVersion(s:DurableObjectState,key:string,d?:Row):string{
  const direct=str(d?.launcher_version).trim();
  if(direct)return direct;
  const reg=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
  if(reg){try{const v=str((JSON.parse(str(reg.value_json)) as Body).launcher_version).trim();if(v)return v;}catch{/* ignore */}}
  return "";
}
function ownPackageDeny(s:DurableObjectState,key:string):string[]{
  return s.storage.sql.exec<Row>("SELECT package_name FROM pdam_package_deny WHERE device_key=? ORDER BY package_name",key).toArray().map(r=>str(r.package_name));
}
function effectivePackageDeny(s:DurableObjectState,key:string):string[]{
  return s.storage.sql.exec<Row>("SELECT DISTINCT package_name FROM pdam_package_deny WHERE device_key='' OR device_key=? ORDER BY package_name",key).toArray().map(r=>str(r.package_name));
}
function bump(s:DurableObjectState,policy=false):number{
  s.storage.sql.exec(policy?"UPDATE pdam_meta SET state_rev=state_rev+1,policy_rev=policy_rev+1 WHERE id=1":"UPDATE pdam_meta SET state_rev=state_rev+1 WHERE id=1");
  return Number(meta(s).state_rev);
}
function employee(s:DurableObjectState,code:string):EmployeeRow|undefined{
  // Borrowing is an operational loan, not an Inventory login. Resolve any
  // ACTIVE user by MNV/employee_code, full user_id, or canonical username
  // segment; never create a user session or generation for the lookup.
  const rows=s.storage.sql.exec<Row>(
    `SELECT user_id,employee_code AS raw_employee_code,display_name AS raw_display_name,
            COALESCE(contractor_name,'') AS contractor_name,role,role_override,
            CASE WHEN lower(employee_code)=lower(?) THEN 0 WHEN lower(user_id)=lower(?) THEN 1 ELSE 2 END AS match_priority
       FROM users
      WHERE status='ACTIVE' AND (lower(employee_code)=lower(?) OR lower(user_id)=lower(?) OR lower(substr(user_id,instr(user_id,':')+1))=lower(?))
      ORDER BY match_priority ASC,lower(user_id) ASC LIMIT 2`,
    code,code,code,code,code,
  ).toArray();
  if(rows.length!==1)return undefined;
  const row=rows[0],role=str(row.role);
  const userId=str(row.user_id),codeValue=str(row.raw_employee_code).trim()||userId.split(':').pop()||userId;
  const displayName=str(row.raw_display_name).trim()||codeValue||userId;
  if(!displayName)return undefined;
  const {raw_employee_code:_rawCode,raw_display_name:_rawName,...rest}=row;
  return {...rest,employee_code:codeValue,display_name:displayName,role,session_link_allowed:role==="PICKER"&&(!str(row.role_override)||str(row.role_override)==="PICKER")};
}
// Android 10+ may deny physical serial access to ordinary apps. Keep the
// registry key unchanged; visibly distinguish the fallback from real serial.
function discoveryIdentity(info:Body):string{
  const serial=str(info.serial_normalized);
  if(serial)return serial;
  const id=str(info.primary_identifier).trim().toUpperCase();
  return str(info.identifier_source)==="ANDROID_ID"&&/^[A-F0-9]{4,32}$/.test(id)?"ID:"+id:"";
}
function device(s:DurableObjectState,key:string){return first(s,"SELECT * FROM pdam_device WHERE device_key=?",key);}
function reapproval(s:DurableObjectState,key:string){return first(s,"SELECT * FROM pdam_reapproval WHERE device_key=?",key);}
function deleteRequest(s:DurableObjectState,key:string){return first(s,"SELECT revision FROM pdam_delete_request WHERE device_key=?",key);}
function revokedCredential(s:DurableObjectState,hash:string){return first(s,"SELECT revision FROM pdam_delete_receipt WHERE credential_hash=? LIMIT 1",hash);}
function previousLoanRevision(s:DurableObjectState,key:string):number{return Number(first(s,"SELECT max(loan_rev) AS n FROM pdam_delete_receipt WHERE device_key=?",key)?.n||0);}
const TIMED_LOCK_PENDING_TTL_MS=24*60*60_000;
function timedLock(s:DurableObjectState,key:string){return first(s,"SELECT * FROM pdam_timed_lock WHERE device_key=?",key);}
function locateRow(s:DurableObjectState,key:string){return first(s,"SELECT * FROM pdam_locate WHERE device_key=?",key);}
function invalidateDeviceChannelCommands(s:DurableObjectState,key:string){
  s.storage.sql.exec("DELETE FROM pdam_timed_lock WHERE device_key=?",key);
  s.storage.sql.exec("DELETE FROM pdam_locate WHERE device_key=?",key);
}
type ActiveLockView={active:boolean;revision:number;mode:"NONE"|"TIMED"|"INDEFINITE";until_ms:number;remaining_ms:number;duration_ms:number;received_at:number;applied_revision:number};
function activeLockSnapshot(row:Row|undefined,now=Date.now()):ActiveLockView{
  if(!row)return {active:false,revision:0,mode:"NONE",until_ms:0,remaining_ms:0,duration_ms:0,received_at:0,applied_revision:0};
  const v2=Number(row.supports_v2||0)===1;
  const st=str(row.status)||"IDLE";
  if(!v2){
    const until=Number(row.until_ms||0);
    const rev=Number(row.revision||0);
    if(rev>0&&until>now&&!["REJECTED","CANCELLED","EXPIRED","UNLOCKED"].includes(st)){
      return {active:true,revision:rev,mode:"TIMED",until_ms:until,remaining_ms:Math.max(0,until-now),duration_ms:Number(row.duration_ms||0),received_at:Number(row.received_at||0),applied_revision:Number(row.applied_revision||0)};
    }
    return {active:false,revision:0,mode:"NONE",until_ms:0,remaining_ms:0,duration_ms:0,received_at:0,applied_revision:0};
  }
  const aRev=Number(row.active_revision||0);
  const aMode=str(row.active_mode)||"NONE";
  const aUntil=Number(row.active_until_ms||0);
  const aDur=Number(row.active_duration_ms||0);
  const aRecAt=Number(row.active_received_at||0);
  const aAppRev=Number(row.active_applied_revision||0);
  const aLocalUnlock=Number(row.active_local_unlock_revision||0);
  if(aRev>0&&aLocalUnlock<aRev){
    if(aMode==="INDEFINITE"){
      return {active:true,revision:aRev,mode:"INDEFINITE",until_ms:0,remaining_ms:0,duration_ms:0,received_at:aRecAt,applied_revision:aAppRev};
    }
    if(aMode==="TIMED"&&aUntil>now){
      return {active:true,revision:aRev,mode:"TIMED",until_ms:aUntil,remaining_ms:Math.max(0,aUntil-now),duration_ms:aDur,received_at:aRecAt,applied_revision:aAppRev};
    }
  }
  return {active:false,revision:0,mode:"NONE",until_ms:0,remaining_ms:0,duration_ms:0,received_at:0,applied_revision:0};
}
function timedLockCommandStatus(row:Row|undefined,now=Date.now()):string{
  if(!row)return "IDLE";
  const rev=Number(row.revision||0),rec=Number(row.received_revision||0),app=Number(row.applied_revision||0);
  const mode=str(row.mode)||"TIMED",desired=str(row.desired_state)||"",until=Number(row.until_ms||0),exp=Number(row.expires_at||0),st=str(row.status)||"IDLE";
  if(rev===0)return "IDLE";
  if(st==="REJECTED"||st==="CANCELLED"||st==="EXPIRED"||st==="UNLOCKED")return st;
  if(desired==="LOCKED"){
    if(rec<rev){
      if(exp>0&&now>=exp)return "EXPIRED";
      return "PENDING_DELIVERY";
    }
    if(mode==="INDEFINITE")return app>=rev?"LOCKED":"RECEIVED";
    if(until>now)return app>=rev?"LOCKED":"RECEIVED";
    return "UNLOCKED";
  }
  if(desired==="UNLOCKED"&&st==="UNLOCK_QUEUED"){
    return rec>=rev?"UNLOCKED":"UNLOCK_QUEUED";
  }
  // Legacy v1 rows without desired_state populated
  if(until>now)return app>=rev?"LOCKED":"RECEIVED";
  return "IDLE";
}
function timedLockEffectiveStatus(row:Row|undefined,now=Date.now()):string{
  if(!row)return "IDLE";
  if(activeLockSnapshot(row,now).active)return "LOCKED";
  return timedLockCommandStatus(row,now);
}
function isTimedLockActive(s:DurableObjectState,key:string,now=Date.now()):boolean{
  const row=timedLock(s,key);
  if(!row)return false;
  return activeLockSnapshot(row,now).active;
}
type ConditionState="INTACT"|"SCREEN_BROKEN"|"DAMAGED";
function deriveConditionState(broken:boolean,damaged:boolean):ConditionState{return damaged?"DAMAGED":broken?"SCREEN_BROKEN":"INTACT";}
function normalizeConditionState(value:unknown):ConditionState|undefined{
  if(typeof value!=="string")return undefined;
  const v=value.trim().toUpperCase();
  if(v==="INTACT"||v==="SCREEN_BROKEN"||v==="DAMAGED")return v;
  if(v==="BROKEN"||v==="SCREEN_BROKEN_ONLY")return "SCREEN_BROKEN";
  return undefined;
}
function condition(s:DurableObjectState,key:string):{broken:boolean;damaged:boolean;condition_state:ConditionState;review_required:boolean}{
  const row=first(s,"SELECT broken,damaged,condition_state,review_required FROM pdam_condition WHERE device_key=?",key);
  const broken=Number(row?.broken||0)===1,damaged=Number(row?.damaged||0)===1;
  const state=normalizeConditionState(row?.condition_state)||deriveConditionState(broken,damaged);
  return {broken,damaged,condition_state:state,review_required:Number(row?.review_required||0)===1};
}
function broken(s:DurableObjectState,key:string):boolean{return condition(s,key).broken;}
function damaged(s:DurableObjectState,key:string):boolean{return condition(s,key).damaged;}
function deviceLifecycle(s:DurableObjectState,d:Row):"AVAILABLE"|"BORROWED"|"PENDING_RETURN"|"PENDING_REPAIR"|"PENDING_APPROVAL"|"LOCKED"|"RETIRED"{
  const key=str(d.device_key);
  if(first(s,"SELECT device_key FROM pdam_device_deleted WHERE device_key=?",key))return "RETIRED";
  if(reapproval(s,key)||deleteRequest(s,key))return "PENDING_APPROVAL";
  const repair=maintenanceRow(s,key),intent=repair?repairIntent(s,repair):undefined;
  if(intent&&repair&&!["CANCELLED","EXPIRED","REENROLLED"].includes(str(repair.status)))return "PENDING_REPAIR";
  if(isTimedLockActive(s,key))return "LOCKED";
  if(Number(d.return_pending)===1)return "PENDING_RETURN";
  if(str(d.session))return "BORROWED";
  // A damaged idle device cannot be offered for borrowing. This is only a
  // lifecycle projection: no repair command, owner change or enrollment.
  if(damaged(s,key))return "PENDING_REPAIR";
  return "AVAILABLE";
}
// V2 display status is mutually exclusive and independent of the legacy
// seven-state lifecycle, condition, connectivity and timed-lock flags.
function displayStatus(s:DurableObjectState,d:Row):DisplayStatus{
  const key=str(d.device_key);
  if(reapproval(s,key)||deleteRequest(s,key))return "PENDING_APPROVAL";
  const repair=maintenanceRow(s,key),intent=repair?repairIntent(s,repair):undefined;
  if(intent&&repair&&!["CANCELLED","EXPIRED","REENROLLED"].includes(str(repair.status)))return "IN_REPAIR";
  if(condition(s,key).condition_state==="DAMAGED")return "DAMAGED";
  if(str(d.session)||Number(d.return_pending)===1)return "IN_USE";
  return "AVAILABLE";
}
function conditionLabel(state:ConditionState):string{return CONDITION_LABELS[state]||state;}
function statusLabel(status:DisplayStatus):string{return DISPLAY_STATUS_LABELS[status]||status;}
const CONNECTIVITY_OFFLINE_MS=5*60*1000;
const LAST_SYNC_DB_REFRESH_MS=120_000;
type LastSyncCacheEntry={persistedAt:number;observedAt:number};
const lastSyncCache=new WeakMap<DurableObjectState,Map<string,LastSyncCacheEntry>>();
const screenStateCache=new WeakMap<DurableObjectState,Map<string,ScreenRecord>>();
function deviceWsOnline(s:DurableObjectState,key:string,now=Date.now()):boolean{
  for(const ws of allPdaSockets(s)){
    const a=socketAttachment(ws);
    if(!a||a.pdam!==true||str(a.role)!=="device"||str(a.device_key)!==key)continue;
    if(!socketCredentialValid(s,a)||!socketGenerationLatest(s,a))continue;
    let auto=0;
    try{
      const ts=typeof s.getWebSocketAutoResponseTimestamp==="function"?s.getWebSocketAutoResponseTimestamp(ws):null;
      if(ts)auto=ts instanceof Date?ts.getTime():Number(ts);
    }catch{/* older runtime without timestamp */}
    const last=Math.max(Number(a.connected_at||0),Number(a.last_message_at||0),auto);
    if(!last||now-last<=WS_ZOMBIE_MS)return true;
  }
  return false;
}
function connectivityFor(s:DurableObjectState,d:Row,now=Date.now()):{connectivity:"ONLINE"|"OFFLINE";online:boolean;ws_online:boolean;last_sync_at:number;offline_after_ms:number}{
  const key=str(d.device_key),dbLast=Number(d.last_sync_at||0),cached=lastSyncCache.get(s)?.get(key);
  const last=cached&&cached.persistedAt===dbLast&&cached.observedAt>dbLast?Math.max(dbLast,cached.observedAt):dbLast;
  const wsOnline=deviceWsOnline(s,key,now);
  const httpOnline=last>0&&now-last<=CONNECTIVITY_OFFLINE_MS,online=wsOnline||httpOnline;
  return {connectivity:online?"ONLINE":"OFFLINE",online,ws_online:wsOnline,last_sync_at:last,offline_after_ms:wsOnline?WS_ZOMBIE_MS:CONNECTIVITY_OFFLINE_MS};
}
const SCREEN_OFFLINE_MS=300_000;
const SCREEN_DB_REFRESH_MS=120_000;
const SCREEN_EVENT_REFRESH_MS=60_000;
type ScreenRecord={
  device_key:string;credential_hash:string;session_id:string;seq:number;
  interactive:number;was_online_before_off:number;
  last_active_at:number;off_since_at:number;offline_at:number;
  updated_at:number;db_written_at?:number;emitted_at?:number;
};
type ScreenPresenceView={
  supported:true;state:"ONLINE"|"OFFLINE";online:boolean;interactive:boolean;
  last_active_at:number;off_since_at:number|null;offline_at:number|null;
  server_now_ms:number;seq:number;session_id:string;
};
function parseScreenReport(raw:unknown):{interactive:boolean;seq:number;session_id:string;age_ms:number}|null{
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return null;
  const o=raw as Body;
  if(typeof o.interactive!=="boolean")return null;
  const seq=int(o.seq);
  const sessionId=str(o.session_id).trim();
  if(seq<1||!sessionId||sessionId.length>64||!/^[A-Za-z0-9._:-]+$/.test(sessionId))return null;
  const rawAge=o.age_ms===undefined?0:int(o.age_ms);
  const ageMs=rawAge<0?0:Math.min(rawAge,86_400_000);
  return {interactive:o.interactive,seq,session_id:sessionId,age_ms:ageMs};
}
function computeScreenPresence(rec:ScreenRecord,now:number):ScreenPresenceView{
  const interactive=Number(rec.interactive)===1;
  const lastActive=Number(rec.last_active_at||0);
  const offSince=Number(rec.off_since_at||0);
  const offlineAt=Number(rec.offline_at||0);
  const wasOnlineBeforeOff=Number(rec.was_online_before_off||0)===1;
  const effectiveOnline=interactive
    ?(lastActive>0&&now<lastActive+SCREEN_OFFLINE_MS)
    :(wasOnlineBeforeOff&&offSince>0&&offlineAt>0&&now<offlineAt);
  return {
    supported:true,
    state:effectiveOnline?"ONLINE":"OFFLINE",
    online:effectiveOnline,
    interactive,
    last_active_at:lastActive,
    off_since_at:offSince>0?offSince:null,
    offline_at:offlineAt>0?offlineAt:null,
    server_now_ms:now,
    seq:Number(rec.seq||0),
    session_id:str(rec.session_id),
  };
}
function readScreenRecord(s:DurableObjectState,key:string,credentialHash:string):ScreenRecord|null{
  const row=first(s,"SELECT device_key,credential_hash,session_id,seq,interactive,was_online_before_off,last_active_at,off_since_at,offline_at,updated_at FROM pdam_screen_state WHERE device_key=?",key);
  const dbUpdatedAt=row?Number(row.updated_at||0):0;
  let best:ScreenRecord|null=null;
  if(row&&(!credentialHash||equal(str(row.credential_hash),credentialHash))){
    best={
      device_key:key,credential_hash:str(row.credential_hash),session_id:str(row.session_id),
      seq:Number(row.seq||0),interactive:Number(row.interactive||0),
      was_online_before_off:Number(row.was_online_before_off||0),
      last_active_at:Number(row.last_active_at||0),off_since_at:Number(row.off_since_at||0),
      offline_at:Number(row.offline_at||0),updated_at:dbUpdatedAt,
      db_written_at:dbUpdatedAt,
    };
  }
  const cached=screenStateCache.get(s)?.get(key);
  if(cached&&cached.db_written_at===dbUpdatedAt&&(!credentialHash||equal(cached.credential_hash,credentialHash))){
    if(!best||(cached.session_id===best.session_id?cached.seq>=best.seq&&cached.updated_at>=best.updated_at:cached.updated_at>=best.updated_at)){
      best={...cached,db_written_at:best?.db_written_at??cached.db_written_at};
    }
  }
  for(const ws of allPdaSockets(s)){
    const a=socketAttachment(ws);
    if(!a||!socketActive(a)||str(a.role)!=="device"||str(a.device_key)!==key)continue;
    if(credentialHash&&!equal(str(a.credential_hash),credentialHash))continue;
    const sc=a.screen_state as ScreenRecord|undefined;
    if(!sc||typeof sc!=="object")continue;
    if(!best||(sc.session_id===best.session_id?sc.seq>=best.seq&&sc.updated_at>=best.updated_at:sc.updated_at>=best.updated_at)){
      best={...sc,db_written_at:best?.db_written_at??sc.db_written_at};
    }
  }
  return best;
}
function screenPresenceFor(s:DurableObjectState,d:Row,now=Date.now()):ScreenPresenceView|null{
  const rec=readScreenRecord(s,str(d.device_key),str(d.credential_hash));
  return rec?computeScreenPresence(rec,now):null;
}
function applyScreenSignal(
  s:DurableObjectState,
  key:string,
  credentialHash:string,
  raw:unknown,
  now=Date.now(),
  sourceAttachment?:Record<string,unknown>,
):{accepted:boolean;view:ScreenPresenceView|null;db_written:boolean;emitted:number}{
  const rep=parseScreenReport(raw);
  if(!rep)return {accepted:false,view:null,db_written:false,emitted:0};
  const prev=readScreenRecord(s,key,credentialHash);
  if(prev&&prev.session_id===rep.session_id){
    if(rep.seq<prev.seq)return {accepted:false,view:computeScreenPresence(prev,now),db_written:false,emitted:0};
    if(rep.seq===prev.seq&&!(rep.interactive&&Number(prev.interactive)===1)){
      return {accepted:false,view:computeScreenPresence(prev,now),db_written:false,emitted:0};
    }
  }
  const prevView=prev?computeScreenPresence(prev,now):null;
  const prevOnline=prevView?prevView.online:false;
  let next:ScreenRecord;
  if(rep.interactive){
    next={
      device_key:key,credential_hash:credentialHash,session_id:rep.session_id,seq:rep.seq,
      interactive:1,was_online_before_off:1,last_active_at:now,off_since_at:0,
      offline_at:now+SCREEN_OFFLINE_MS,updated_at:now,
      db_written_at:prev?.db_written_at||0,emitted_at:prev?.emitted_at||0,
    };
  }else if(prev&&Number(prev.interactive)===0){
    // Repeated OFF must NEVER extend or reset the offline deadline or revive an Offline device.
    next={
      ...prev,
      session_id:rep.session_id,seq:rep.seq,interactive:0,updated_at:now,
    };
  }else{
    const clampedAge=Math.min(rep.age_ms,SCREEN_OFFLINE_MS);
    const rawOffSince=Math.max(prev?Number(prev.last_active_at||0):0,now-clampedAge);
    const offSince=Math.min(rawOffSince,now);
    const wasOnline=prevOnline?1:0;
    const offlineAt=prevOnline?(offSince+SCREEN_OFFLINE_MS):offSince;
    next={
      device_key:key,credential_hash:credentialHash,session_id:rep.session_id,seq:rep.seq,
      interactive:0,was_online_before_off:wasOnline,
      last_active_at:prev?Number(prev.last_active_at||0):0,
      off_since_at:offSince,offline_at:offlineAt,updated_at:now,
      db_written_at:prev?.db_written_at||0,emitted_at:prev?.emitted_at||0,
    };
  }
  const nextView=computeScreenPresence(next,now);
  const stateFlipped=!prev||Number(prev.interactive)!==next.interactive||prev.session_id!==next.session_id||prevOnline!==nextView.online;
  const needDbWrite=stateFlipped||(now-Number(next.db_written_at||0)>=SCREEN_DB_REFRESH_MS);
  if(needDbWrite){
    s.storage.sql.exec(
      "INSERT INTO pdam_screen_state(device_key,credential_hash,session_id,seq,interactive,was_online_before_off,last_active_at,off_since_at,offline_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(device_key) DO UPDATE SET credential_hash=excluded.credential_hash,session_id=excluded.session_id,seq=excluded.seq,interactive=excluded.interactive,was_online_before_off=excluded.was_online_before_off,last_active_at=excluded.last_active_at,off_since_at=excluded.off_since_at,offline_at=excluded.offline_at,updated_at=excluded.updated_at",
      key,credentialHash,next.session_id,next.seq,next.interactive,next.was_online_before_off,next.last_active_at,next.off_since_at,next.offline_at,now,
    );
    next.db_written_at=now;
  }
  const needEmit=stateFlipped||(nextView.interactive&&now-Number(next.emitted_at||0)>=SCREEN_EVENT_REFRESH_MS);
  let emitted=0;
  if(needEmit){
    emitted=emitManagerEvent(s,{type:"device_screen",device_key:key,screen:nextView,at:now});
    next.emitted_at=now;
  }
  if(sourceAttachment){
    sourceAttachment.screen_state=next;
  }else{
    let cache=screenStateCache.get(s);
    if(!cache){cache=new Map();screenStateCache.set(s,cache);}
    cache.set(key,next);
  }
  return {accepted:true,view:nextView,db_written:needDbWrite,emitted};
}
function setCondition(s:DurableObjectState,d:Row,actor:string,value:{broken?:boolean;damaged?:boolean;condition_state?:ConditionState;review_required?:boolean}):Result{
  const key=str(d.device_key),old=condition(s,key);
  const requested=value.condition_state;
  let broken=value.broken===undefined?(requested==="SCREEN_BROKEN"?true:requested==="INTACT"||requested==="DAMAGED"?false:old.broken):value.broken;
  let damaged=value.damaged===undefined?(requested==="DAMAGED"?true:requested==="INTACT"||requested==="SCREEN_BROKEN"?false:old.damaged):value.damaged;
  if(requested&&deriveConditionState(broken,damaged)!==requested)return fail(400,"INVALID_CONDITION");
  const next={broken,damaged};
  const state=deriveConditionState(next.broken,next.damaged),review=value.review_required===true?1:0,now=Date.now();
  const rev=bump(s);
  s.storage.sql.exec("INSERT INTO pdam_condition(device_key,broken,damaged,condition_state,review_required,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(device_key) DO UPDATE SET broken=excluded.broken,damaged=excluded.damaged,condition_state=excluded.condition_state,review_required=excluded.review_required,updated_at=excluded.updated_at",key,next.broken?1:0,next.damaged?1:0,state,review,now);
  s.storage.sql.exec("INSERT INTO pdam_condition_audit(revision,device_key,serial,actor,previous,broken,damaged,at,condition_state) VALUES(?,?,?,?,?,?,?,?,?)",rev,key,str(d.serial),actor,old.broken?1:0,next.broken?1:0,next.damaged?1:0,now,state);
  s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",rev,key);
  // SCREEN_BROKEN is a condition only and must not block an active loan. A
  // DAMAGED condition is allowed but requires an immediate/conditional recall
  // of the borrower so the device cannot stay in use unreviewed.
  const recall=(state==="DAMAGED"&&str(d.session))?ensureRecallCommand(s,d,actor,"condition DAMAGED during active loan"):undefined;
  const finalRev=Number(first(s,"SELECT state_rev FROM pdam_device WHERE device_key=?",key)?.state_rev??rev);
  return ok({updated:true,broken:next.broken,damaged:next.damaged,condition_state:state,condition_label:conditionLabel(state),review_required:review===1,state_rev:finalRev,...(recall?{recall_command:recall}:{})});
}
function otpKeyMeta(s:DurableObjectState,key:string):{otp_key_version:number;otp_key_state:string}{
  const row=first(s,"SELECT otp_key_version,state FROM pdam_device_otp_key WHERE device_key=? ORDER BY CASE state WHEN 'ACTIVE' THEN 0 WHEN 'PROVISIONED' THEN 1 WHEN 'PENDING' THEN 2 WHEN 'RETIRING' THEN 3 ELSE 4 END,otp_key_version DESC LIMIT 1",key);
  return {otp_key_version:Number(row?.otp_key_version||0),otp_key_state:str(row?.state)||"NONE"};
}
function updateLauncherCapabilities(s:DurableObjectState,d:Row,b:Body,now:number):void{
  const nested=(b.launcher_capabilities&&typeof b.launcher_capabilities==="object"&&!Array.isArray(b.launcher_capabilities))
    ?(b.launcher_capabilities as Body)
    :((b.capabilities&&typeof b.capabilities==="object"&&!Array.isArray(b.capabilities))?(b.capabilities as Body):{});
  const pick=(k:string)=>b[k]!==undefined?b[k]:nested[k];
  const rawMode=pick("launcher_mode"),rawHealth=pick("enforcement_health"),rawLock=pick("lock_level"),rawHome=pick("home_verified"),rawGuard=pick("guard_connected");
  if(rawMode===undefined&&rawHealth===undefined&&rawLock===undefined&&rawHome===undefined&&rawGuard===undefined)return;
  const cleanEnum=(v:unknown,fallback:string)=>{
    if(typeof v!=="string")return fallback;
    const t=v.trim();
    return /^[A-Za-z0-9_:-]{1,64}$/.test(t)?t:fallback;
  };
  const nextMode=cleanEnum(rawMode,str(d.launcher_mode));
  const nextHealth=cleanEnum(rawHealth,str(d.enforcement_health));
  const nextLock=cleanEnum(rawLock,str(d.reported_lock_level));
  const curHome=d.home_verified===null||d.home_verified===undefined?null:Number(d.home_verified);
  const curGuard=d.guard_connected===null||d.guard_connected===undefined?null:Number(d.guard_connected);
  const nextHome=typeof rawHome==="boolean"?(rawHome?1:0):curHome;
  const nextGuard=typeof rawGuard==="boolean"?(rawGuard?1:0):curGuard;
  const changed=nextMode!==str(d.launcher_mode)||nextHealth!==str(d.enforcement_health)||nextLock!==str(d.reported_lock_level)||nextHome!==curHome||nextGuard!==curGuard||Number(d.capability_updated_at||0)===0;
  if(!changed)return;
  const rev=bump(s);
  s.storage.sql.exec(
    "UPDATE pdam_device SET launcher_mode=?,enforcement_health=?,reported_lock_level=?,home_verified=?,guard_connected=?,capability_updated_at=?,state_rev=? WHERE device_key=?",
    nextMode,nextHealth,nextLock,nextHome,nextGuard,now,rev,str(d.device_key),
  );
}
// ---- PACK 6 G3: Shift, Permission Report, and Notice Display Status helpers ----
const SHIFT_CODES=["CA_1","CA_2","CA_HC"] as const;
type ShiftCode=typeof SHIFT_CODES[number];
const SHIFT_LABELS:Record<ShiftCode,string>={CA_1:"Ca 1",CA_2:"Ca 2",CA_HC:"Ca HC"};
const SHIFT_TIMEZONE="Asia/Ho_Chi_Minh";
const VN_OFFSET_MS=7*3600_000;
const SHIFT_CONTINUATION_WINDOW_MS=3_600_000;
const SHIFT_CONTINUATION_CUTOFF_HOUR_VN=5;
function parseShiftCode(raw:unknown):ShiftCode|null{
  if(raw==="CA_1"||raw==="CA_2"||raw==="CA_HC")return raw;
  return null;
}
function shiftLabel(code:unknown):string|null{
  if(code==="CA_1"||code==="CA_2"||code==="CA_HC")return SHIFT_LABELS[code];
  return null;
}
function isIsoBusinessDate(raw:unknown):raw is string{
  if(typeof raw!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(raw))return false;
  const y=Number(raw.slice(0,4)),m=Number(raw.slice(5,7)),d=Number(raw.slice(8,10));
  if(y<2020||y>2100||m<1||m>12||d<1||d>31)return false;
  const dt=new Date(Date.UTC(y,m-1,d));
  return dt.getUTCFullYear()===y&&dt.getUTCMonth()===m-1&&dt.getUTCDate()===d;
}
function vnTimeParts(utcMs:number){
  const shifted=new Date(utcMs+VN_OFFSET_MS);
  const y=shifted.getUTCFullYear(),m=String(shifted.getUTCMonth()+1).padStart(2,"0"),d=String(shifted.getUTCDate()).padStart(2,"0");
  return {date:`${y}-${m}-${d}`,hour:shifted.getUTCHours()};
}
function previousBusinessDate(ymd:string):string{
  const y=Number(ymd.slice(0,4)),m=Number(ymd.slice(5,7)),d=Number(ymd.slice(8,10));
  const prev=new Date(Date.UTC(y,m-1,d-1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth()+1).padStart(2,"0")}-${String(prev.getUTCDate()).padStart(2,"0")}`;
}
function verifyOfflineEventTime(_atMs:unknown,_clientClaimedTrusted:unknown):{verified:false;event_time_ms:null;reason:"CLIENT_TIME_UNVERIFIED"}{
  // Backend has no independent server-verifiable timestamp proof for offline client events.
  // Device credentials identify the sender, never the wall-clock time of the offline event.
  return {verified:false,event_time_ms:null,reason:"CLIENT_TIME_UNVERIFIED"};
}
function latestClosedSessionAnchor(s:DurableObjectState,employeeKey:string,loginMs:number):{business_date:string;ended_at:number}|null{
  const row=first(s,"SELECT business_date,ended_at FROM pdam_loan_session_shift WHERE employee_key=? AND ended_at>0 AND ended_at<=? AND end_time_verified=1 ORDER BY ended_at DESC,rowid DESC LIMIT 1",employeeKey,loginMs);
  if(!row)return null;
  const bd=str(row.business_date),endedAt=Number(row.ended_at||0);
  if(!isIsoBusinessDate(bd)||endedAt<=0)return null;
  return {business_date:bd,ended_at:endedAt};
}
function latestUnverifiedClosedSession(s:DurableObjectState,employeeKey:string,loginMs:number):{business_date:string;ended_at:number}|null{
  const row=first(s,"SELECT business_date,ended_at FROM pdam_loan_session_shift WHERE employee_key=? AND ended_at>0 AND ended_at<=? AND end_time_verified=0 ORDER BY ended_at DESC,rowid DESC LIMIT 1",employeeKey,loginMs);
  if(!row)return null;
  const endedAt=Number(row.ended_at||0);
  if(endedAt<=0)return null;
  return {business_date:str(row.business_date),ended_at:endedAt};
}
export type BusinessDayResolution=
  |{needs_verification:false;business_date:string;continued_from_previous_day:boolean;history_status:"NO_HISTORY"|"VERIFIED"|"UNVERIFIED_RECENT_EXIT"}
  |{needs_verification:true;business_date:null;continued_from_previous_day:false;history_status:"UNVERIFIED_RECENT_EXIT"};
export function resolveBusinessDayForLogin(s:DurableObjectState,employeeKey:string,loginMs:number):BusinessDayResolution{
  const parts=vnTimeParts(loginMs),today=parts.date,yesterday=previousBusinessDate(today);
  const latest=latestClosedSessionAnchor(s,employeeKey,loginMs);
  const unverified=latestUnverifiedClosedSession(s,employeeKey,loginMs);
  const unverifiedNewerThanLatest=!!unverified&&(!latest||unverified.ended_at>=latest.ended_at);
  if(parts.hour<SHIFT_CONTINUATION_CUTOFF_HOUR_VN&&unverifiedNewerThanLatest&&unverified){
    // ended_at on an unverified offline exit is the server receipt upper bound (actual_exit <= ended_at).
    // If loginMs - ended_at >= 3_600_000 ms, even the latest possible exit time is outside the 60-minute window.
    const withinWindow=(loginMs-unverified.ended_at)<SHIFT_CONTINUATION_WINDOW_MS;
    const couldBeYesterday=unverified.business_date===""||unverified.business_date===yesterday;
    if(withinWindow&&couldBeYesterday){
      return {needs_verification:true,business_date:null,continued_from_previous_day:false,history_status:"UNVERIFIED_RECENT_EXIT"};
    }
    // Outside continuation window or already known not D-1: never fall back past a newer unverified exit to an older D-1 session.
    return {needs_verification:false,business_date:today,continued_from_previous_day:false,history_status:"UNVERIFIED_RECENT_EXIT"};
  }
  if(!latest){
    return {needs_verification:false,business_date:today,continued_from_previous_day:false,history_status:unverified?"UNVERIFIED_RECENT_EXIT":"NO_HISTORY"};
  }
  const diff=loginMs-latest.ended_at;
  if(parts.hour<SHIFT_CONTINUATION_CUTOFF_HOUR_VN&&latest.business_date===yesterday&&diff>=0&&diff<SHIFT_CONTINUATION_WINDOW_MS){
    return {needs_verification:false,business_date:yesterday,continued_from_previous_day:true,history_status:"VERIFIED"};
  }
  return {needs_verification:false,business_date:today,continued_from_previous_day:false,history_status:"VERIFIED"};
}
function employeeShiftRow(s:DurableObjectState,employeeKey:string,businessDate:string){
  return first(s,"SELECT * FROM pdam_employee_shift WHERE employee_key=? AND business_date=?",employeeKey,businessDate);
}
function sessionShiftRow(s:DurableObjectState,sessionId:string){
  if(!sessionId)return undefined;
  return first(s,"SELECT * FROM pdam_loan_session_shift WHERE session_id=?",sessionId);
}
function auditShiftChange(s:DurableObjectState,actor:string,action:string,employeeKey:string,employeeCode:string,businessDate:string,prevShift:string,newShift:string,prevRev:number,newRev:number,idempotencyKey:string,reason:string,detail:unknown,now:number){
  s.storage.sql.exec(
    "INSERT INTO pdam_shift_audit(audit_id,at,actor,action,employee_key,employee_code,business_date,previous_shift,new_shift,previous_revision,new_revision,idempotency_key,reason,detail_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    crypto.randomUUID(),now,actor,action,employeeKey,employeeCode,businessDate,prevShift,newShift,prevRev,newRev,idempotencyKey,reason.slice(0,300),JSON.stringify(detail??{}),
  );
}
export function closeSessionShiftRecord(s:DurableObjectState,sessionId:string,endMs:number,endTimeVerified:boolean,expectedDeviceKey="",expectedEmployeeKey=""):boolean{
  if(!sessionId)return false;
  const row=sessionShiftRow(s,sessionId);
  if(!row||Number(row.ended_at||0)>0)return false;
  if(expectedDeviceKey&&str(row.device_key)!==expectedDeviceKey)return false;
  if(expectedEmployeeKey&&str(row.employee_key)!==expectedEmployeeKey.toLowerCase())return false;
  const startedAt=Number(row.started_at||0);
  // Compare verified exit time against the session's own actual start time (equal allowed; reversed invalid).
  const effectiveVerified=endTimeVerified&&endMs>0&&(startedAt<=0||endMs>=startedAt);
  const recordedEnd=endMs>0?endMs:Date.now();
  const now=Date.now();
  s.storage.sql.exec(
    "UPDATE pdam_loan_session_shift SET ended_at=?,end_time_verified=?,updated_at=? WHERE session_id=? AND ended_at=0",
    recordedEnd,effectiveVerified?1:0,now,sessionId,
  );
  return true;
}
function activeDevicesForEmployeeDate(s:DurableObjectState,employeeKey:string,businessDate:string):Row[]{
  return s.storage.sql.exec<Row>(
    "SELECT d.* FROM pdam_device d JOIN pdam_loan_session_shift l ON l.session_id=d.session WHERE d.session<>'' AND lower(d.employee)=? AND l.employee_key=? AND l.business_date=? ORDER BY d.device_key",
    employeeKey,employeeKey,businessDate,
  ).toArray();
}
function bumpDevicesForEmployeeDate(s:DurableObjectState,employeeKey:string,businessDate:string):string[]{
  const devs=activeDevicesForEmployeeDate(s,employeeKey,businessDate);
  const keys:string[]=[];
  for(const dev of devs){
    const dk=str(dev.device_key);
    s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),dk);
    keys.push(dk);
  }
  return keys;
}
function deviceShiftView(s:DurableObjectState,d:Row){
  const sess=str(d.session),empCode=str(d.employee);
  if(!sess||!empCode){
    return {shift_code:null as string|null,shift_label:null as string|null,shift_business_date:null as string|null,shift_revision:0,shift_status:"IDLE",shift_status_label:null as string|null,shift_can_select:false,shift_continued_from_previous_day:false,shift_needs_manager_resolution:false,shift_time_verified:false,shift_business_date_source:""};
  }
  const empKey=empCode.toLowerCase();
  const lss=sessionShiftRow(s,sess);
  if(!lss){
    return {shift_code:null as string|null,shift_label:null as string|null,shift_business_date:null as string|null,shift_revision:0,shift_status:"UNASSIGNED",shift_status_label:null as string|null,shift_can_select:false,shift_continued_from_previous_day:false,shift_needs_manager_resolution:true,shift_time_verified:false,shift_business_date_source:"UNVERIFIED"};
  }
  const timeVerified=Number(lss.time_verified||0)===1;
  const bd=str(lss.business_date);
  const bdSource=str(lss.business_date_source)||(timeVerified&&isIsoBusinessDate(bd)?"SERVER_ONLINE":isIsoBusinessDate(bd)?"MANAGER_CONFIRMED":"UNVERIFIED");
  const continued=Number(lss.continued_from_previous_day||0)===1;
  const hasUsableDate=isIsoBusinessDate(bd)&&(timeVerified||bdSource==="MANAGER_CONFIRMED");
  if(!hasUsableDate){
    return {shift_code:null as string|null,shift_label:null as string|null,shift_business_date:null as string|null,shift_revision:0,shift_status:"PENDING_SHIFT_VERIFICATION",shift_status_label:"Chờ xác minh Ca",shift_can_select:false,shift_continued_from_previous_day:false,shift_needs_manager_resolution:true,shift_time_verified:false,shift_business_date_source:"UNVERIFIED"};
  }
  const sh=employeeShiftRow(s,empKey,bd);
  if(sh){
    const code=str(sh.shift_code);
    return {shift_code:code,shift_label:shiftLabel(code),shift_business_date:bd,shift_revision:Number(sh.shift_revision||1),shift_status:"ASSIGNED",shift_status_label:shiftLabel(code),shift_can_select:false,shift_continued_from_previous_day:continued,shift_needs_manager_resolution:false,shift_time_verified:timeVerified,shift_business_date_source:bdSource};
  }
  return {shift_code:null as string|null,shift_label:null as string|null,shift_business_date:bd,shift_revision:0,shift_status:"PENDING_SELECTION",shift_status_label:null as string|null,shift_can_select:timeVerified,shift_continued_from_previous_day:continued,shift_needs_manager_resolution:!timeVerified,shift_time_verified:timeVerified,shift_business_date_source:bdSource};
}
const PERM_MODES=new Set(["DEVICE_OWNER","STANDARD"]);
const PERM_CATEGORIES=new Set(["RUNTIME","SPECIAL_ACCESS","POLICY_MANAGED","OS_OR_ROM_LIMITED","HARDWARE_ABSENT"]);
const PERM_CONTROL_LEVELS=new Set(["PREVENTED_BY_POLICY","RESTORE_AFTER_CHANGE","MISSING_PERMISSION","ROM_OR_API_LIMITED","UNSUPPORTED_HARDWARE","EXCEPTION_ALLOWED","LEASE_PAUSED","OK"]);
const PERM_RINGER_KINDS=new Set(["NORMAL","VIBRATE","SILENT"]);
const PERM_AUDIO_STREAMS=new Set(["RING","NOTIFICATION","ALARM","MUSIC"]);
const PERM_TOGGLE_KEYS=new Set(["BLUETOOTH","DND","FLASHLIGHT","AUTO_ROTATE","BATTERY_SAVER","AIRPLANE_MODE"]);
const PERM_KEY_RE=/^[a-z0-9_]{1,48}$/;
const PERM_REASON_RE=/^[a-z0-9_]{0,64}$/;
const NOTICE_SURFACES=new Set(["","IN_APP_DIALOG","OVERLAY","DEFERRED_NO_PERMISSION","SUPPRESSED_LOCK_OR_MAINTENANCE"]);
function validatePermissionReport(raw:unknown):{ok:true;report:Body;canonical:string}|{ok:false;error:string}{
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return {ok:false,error:"INVALID_PERMISSION_REPORT"};
  if(JSON.stringify(raw).length>8192)return {ok:false,error:"PERMISSION_REPORT_TOO_LARGE"};
  const obj=raw as Body;
  const mode=typeof obj.mode==="string"?obj.mode.trim():"";
  if(!PERM_MODES.has(mode))return {ok:false,error:"INVALID_PERMISSION_REPORT"};
  const missingCount=obj.missing_badge_count;
  if(typeof missingCount!=="number"||!Number.isSafeInteger(missingCount)||missingCount<0||missingCount>30)return {ok:false,error:"INVALID_PERMISSION_REPORT"};
  const noticeReason=obj.notice_last_reason===undefined?"":obj.notice_last_reason;
  if(typeof noticeReason!=="string"||!PERM_REASON_RE.test(noticeReason))return {ok:false,error:"INVALID_PERMISSION_REPORT"};
  if(!Array.isArray(obj.items)||obj.items.length>30)return {ok:false,error:"INVALID_PERMISSION_REPORT"};
  const seen=new Set<string>(),items:Body[]=[];
  for(const entry of obj.items){
    if(!entry||typeof entry!=="object"||Array.isArray(entry))return {ok:false,error:"INVALID_PERMISSION_REPORT"};
    const it=entry as Body;
    const k=typeof it.key==="string"?it.key:"",cat=typeof it.category==="string"?it.category:"",rsn=it.reason===undefined?"":it.reason;
    if(!PERM_KEY_RE.test(k)||seen.has(k)||!PERM_CATEGORIES.has(cat)||typeof it.granted!=="boolean"||typeof it.badge!=="boolean"||typeof rsn!=="string"||!PERM_REASON_RE.test(rsn)){
      return {ok:false,error:"INVALID_PERMISSION_REPORT"};
    }
    let ctrl:string|undefined;
    if(it.control_level!==undefined){
      if(typeof it.control_level!=="string"||!PERM_CONTROL_LEVELS.has(it.control_level))return {ok:false,error:"INVALID_PERMISSION_REPORT"};
      ctrl=it.control_level;
    }
    seen.add(k);
    items.push({key:k,category:cat,granted:it.granted,badge:it.badge,reason:rsn,...(ctrl?{control_level:ctrl}:{})});
  }
  items.sort((a,b)=>str(a.key)<str(b.key)?-1:str(a.key)>str(b.key)?1:0);
  let exceptions:Body|null=null;
  if(obj.exceptions!==undefined&&obj.exceptions!==null){
    if(typeof obj.exceptions!=="object"||Array.isArray(obj.exceptions))return {ok:false,error:"INVALID_PERMISSION_REPORT"};
    const ex=obj.exceptions as Body;
    const ringer=ex.ringer===undefined?"NORMAL":ex.ringer;
    if(typeof ringer!=="string"||!PERM_RINGER_KINDS.has(ringer))return {ok:false,error:"INVALID_PERMISSION_REPORT"};
    const volumes:Record<string,number>={};
    if(ex.volumes!==undefined){
      if(!ex.volumes||typeof ex.volumes!=="object"||Array.isArray(ex.volumes))return {ok:false,error:"INVALID_PERMISSION_REPORT"};
      for(const [vk,vv] of Object.entries(ex.volumes as Body).sort(([a],[b])=>a<b?-1:1)){
        if(!PERM_AUDIO_STREAMS.has(vk)||typeof vv!=="number"||!Number.isSafeInteger(vv)||vv<0||vv>100)return {ok:false,error:"INVALID_PERMISSION_REPORT"};
        volumes[vk]=vv;
      }
    }
    const toggles:Record<string,boolean>={};
    if(ex.toggles!==undefined){
      if(!ex.toggles||typeof ex.toggles!=="object"||Array.isArray(ex.toggles))return {ok:false,error:"INVALID_PERMISSION_REPORT"};
      for(const [tk,tv] of Object.entries(ex.toggles as Body).sort(([a],[b])=>a<b?-1:1)){
        if(!PERM_TOGGLE_KEYS.has(tk)||typeof tv!=="boolean")return {ok:false,error:"INVALID_PERMISSION_REPORT"};
        if(tv)toggles[tk]=true;
      }
    }
    exceptions={ringer,volumes,toggles};
  }
  const report:Body={mode,missing_badge_count:missingCount,notice_last_reason:noticeReason,items,exceptions};
  return {ok:true,report,canonical:JSON.stringify(report)};
}
function upsertPermissionReport(s:DurableObjectState,d:Row,raw:unknown,now:number):Result{
  const parsed=validatePermissionReport(raw);
  if(!parsed.ok)return fail(400,parsed.error);
  const key=str(d.device_key),cred=str(d.credential_hash),hash=sha256Sync(parsed.canonical);
  const existing=first(s,"SELECT credential_hash,report_hash,report_revision,reported_at FROM pdam_device_permission_report WHERE device_key=?",key);
  if(existing&&equal(str(existing.credential_hash),cred)&&str(existing.report_hash)===hash){
    return ok({ok:true,device_key:key,changed:false,report_revision:Number(existing.report_revision||1)});
  }
  const nextRev=existing&&equal(str(existing.credential_hash),cred)?Number(existing.report_revision||0)+1:1;
  const rep=parsed.report;
  s.storage.sql.exec(
    "INSERT INTO pdam_device_permission_report(device_key,credential_hash,report_hash,report_revision,mode,missing_badge_count,notice_last_reason,items_json,exceptions_json,reported_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(device_key) DO UPDATE SET credential_hash=excluded.credential_hash,report_hash=excluded.report_hash,report_revision=excluded.report_revision,mode=excluded.mode,missing_badge_count=excluded.missing_badge_count,notice_last_reason=excluded.notice_last_reason,items_json=excluded.items_json,exceptions_json=excluded.exceptions_json,reported_at=excluded.reported_at,updated_at=excluded.updated_at",
    key,cred,hash,nextRev,str(rep.mode),Number(rep.missing_badge_count),str(rep.notice_last_reason),JSON.stringify(rep.items),rep.exceptions?JSON.stringify(rep.exceptions):"",now,now,
  );
  const stateRev=bump(s);
  s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",stateRev,key);
  return ok({ok:true,device_key:key,changed:true,report_revision:nextRev,state_rev:stateRev});
}
function devicePermissionReportView(s:DurableObjectState,d:Row){
  const row=first(s,"SELECT * FROM pdam_device_permission_report WHERE device_key=? AND credential_hash=?",str(d.device_key),str(d.credential_hash));
  if(!row){
    return {reported:false,report_revision:0,mode:null as string|null,missing_badge_count:null as number|null,notice_last_reason:null as string|null,items:[] as Body[],exceptions:null as Body|null,reported_at:0,updated_at:0};
  }
  let items:Body[]=[],exceptions:Body|null=null;
  try{items=JSON.parse(str(row.items_json)||"[]") as Body[];}catch{items=[];}
  try{exceptions=str(row.exceptions_json)?(JSON.parse(str(row.exceptions_json)) as Body):null;}catch{exceptions=null;}
  return {reported:true,report_revision:Number(row.report_revision||1),mode:str(row.mode)||null,missing_badge_count:Number(row.missing_badge_count||0),notice_last_reason:str(row.notice_last_reason),items,exceptions,reported_at:Number(row.reported_at||0),updated_at:Number(row.updated_at||0)};
}
function validateNoticeDisplayMeta(rawReason:unknown,rawSurface:unknown):{ok:true;reason:string;surface:string}|{ok:false}{
  const reason=rawReason===undefined?"":rawReason,surface=rawSurface===undefined?"":rawSurface;
  if(typeof reason!=="string"||!PERM_REASON_RE.test(reason))return {ok:false};
  if(typeof surface!=="string"||!NOTICE_SURFACES.has(surface))return {ok:false};
  return {ok:true,reason,surface};
}
function computeNoticeDisplayStatus(t:Row,expiresAt:number,now:number):string{
  if(Number(t.dismissed_at)>0)return "DISMISSED";
  if(Number(t.revoked_at)>0)return Number(t.revoked_ack_at)>0?"REVOKED_CONFIRMED":"REVOKED_PENDING";
  if(now>=expiresAt)return "EXPIRED";
  if(Number(t.displayed_at)>0)return "DISPLAYED";
  if(str(t.display_state)==="DEFERRED_BLOCKED")return "DEFERRED_BLOCKED";
  if(Number(t.fallback_notified_at)>0)return "FALLBACK_NOTIFIED";
  if(Number(t.sent_at)>0)return "DELIVERED_UNREPORTED";
  return "QUEUED_UNSENT";
}
function deviceNoticeSummary(s:DurableObjectState,key:string,now:number){
  const rows=s.storage.sql.exec<Row>(
    "SELECT t.message_id,t.sent_at,t.fallback_notified_at,t.displayed_at,t.dismissed_at,t.revoked_at,t.revoked_ack_at,t.display_state,m.created_at,m.expires_at FROM pdam_notice_target t JOIN pdam_notice m ON m.message_id=t.message_id WHERE t.device_key=? AND t.dismissed_at=0 AND t.revoked_at=0 AND m.expires_at>? ORDER BY m.created_at DESC,m.message_id DESC LIMIT 20",
    key,now,
  ).toArray();
  const latest=rows[0];
  return {
    unread_count:rows.length,
    latest_unread_message_id:latest?str(latest.message_id):null,
    latest_unread_created_at:latest?Number(latest.created_at||0):0,
    latest_unread_expires_at:latest?Number(latest.expires_at||0):0,
    latest_unread_status:latest?computeNoticeDisplayStatus(latest,Number(latest.expires_at||0),now):null,
    unread_message_ids:rows.map(r=>str(r.message_id)),
  };
}
function pickerRevokeSummaryForSession(s:DurableObjectState,key:string,sessionId:string){
  if(!sessionId)return null;
  const row=first(s,"SELECT outbox_id,idempotency_key,status,attempts,last_error,dispatched_at FROM pdam_picker_revoke_outbox WHERE device_key=? AND loan_session_id=? ORDER BY created_at DESC,outbox_id DESC LIMIT 1",key,sessionId);
  if(row){
    return {
      outbox_id:str(row.outbox_id),
      idempotency_key:str(row.idempotency_key),
      status:str(row.status),
      attempts:Number(row.attempts||0),
      last_error:str(row.last_error),
      dispatched_at:Number(row.dispatched_at||0),
    };
  }
  const enabled=Number(first(s,"SELECT enabled FROM pdam_picker_revoke_config WHERE id=1")?.enabled??1)===1;
  if(!enabled)return {outbox_id:"",idempotency_key:"",status:"DISABLED",attempts:0,last_error:"PICKER_REVOKE_DISABLED",dispatched_at:0};
  return null;
}
function safeDevice(s:DurableObjectState,r:Row,otaTarget?:OtaTargetMeta){
  const {credential_hash:_secret,apps_json,last_returned_session:_returned,last_discarded_session:_discarded,reported_lock_level:_repLock,capability_updated_at:_capAt,...safe}=r;
  const lock=timedLock(s,str(r.device_key));
  const cond=condition(s,str(r.device_key));
  const telemetry=first(s,"SELECT battery_pct,charging,battery_at,contact_at FROM pdam_telemetry_v1 WHERE device_key=? AND credential_hash=?",str(r.device_key),str(r.credential_hash));
  const repair=maintenanceRow(s,str(r.device_key));
  const repairView=repair&&repairIntent(s,repair)?{request_id:str(repair.request_id),status:maintenanceStatus(repair),phase:str(repair.status)}:undefined;
  const registry=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+str(r.device_key));
  const info=registry?JSON.parse(str(registry.value_json)) as Body:{};
  const owner=first(s,"SELECT owner_present FROM pdam_maintenance_cap WHERE device_key=?",str(r.device_key));
  const status=displayStatus(s,r);
  const otpMeta=otpKeyMeta(s,str(r.device_key));
  const pkgDeny=ownPackageDeny(s,str(r.device_key));
  const capMode=str(r.launcher_mode)||null;
  const capHealth=str(r.enforcement_health)||null;
  const capReportedLock=str(r.reported_lock_level)||null;
  const capHome=r.home_verified===null||r.home_verified===undefined?null:Number(r.home_verified)===1;
  const capGuard=r.guard_connected===null||r.guard_connected===undefined?null:Number(r.guard_connected)===1;
  const capUpdatedAt=Number(r.capability_updated_at||0);
  const canon=canonicalAsset(s,str(r.serial));
  const canonState=canon?str(canon.asset_state):undefined;
  const canonExt=canon?str(canon.exterior):undefined;
  const canonRev=canon?Number(canon.asset_revision):undefined;
  const canonReview=canon?Number(canon.review_required)===1:undefined;
  const legacyReview=cond.review_required;
  const effectiveReview=canonReview!==undefined?canonReview:legacyReview;
  const reviewMismatch=canonReview!==undefined&&canonReview!==legacyReview;
  const deptState=canon?str(canon.department_loan_state)||"NONE":"NONE";
  const deptRev=canon?Number(canon.department_loan_rev||0):0;
  const screenView=screenPresenceFor(s,r);
  const effectiveLauncherVersion=str(r.launcher_version)||str(info.launcher_version);
  const verifiedOtaVersion=otaTarget?.status==="verified"&&otaTarget.version?otaTarget.version:null;
  const computedOtaOutdated=verifiedOtaVersion?isLauncherVersionUpToDate(effectiveLauncherVersion,verifiedOtaVersion)!=="up_to_date":undefined;
  const lockNow=Date.now();
  const lockActive=activeLockSnapshot(lock,lockNow);
  const lockCmdStatus=timedLockCommandStatus(lock,lockNow);
  const lockStatus=timedLockEffectiveStatus(lock,lockNow);
  const lockIndef=lockActive.active&&lockActive.mode==="INDEFINITE";
  const loc=locateRow(s,str(r.device_key));
  const lastReturnedSession=str(r.last_returned_session);
  const sessRev=Number(r.session_revision||0);
  const sessSyncedRev=Number(r.session_synced_revision||0);
  const deviceSynced=!str(r.session)&&sessRev>0&&Boolean(lastReturnedSession)?sessSyncedRev>=sessRev:true;
  const pickerRevoke=!str(r.session)&&Boolean(lastReturnedSession)?pickerRevokeSummaryForSession(s,str(r.device_key),lastReturnedSession):null;
  const noticeSummary=deviceNoticeSummary(s,str(r.device_key),lockNow);
  return {...safe,...otpMeta,...deviceShiftView(s,r),permission_report:devicePermissionReportView(s,r),notice_summary:noticeSummary,device_synced:deviceSynced,session_synced_revision:sessSyncedRev,...(pickerRevoke?{picker_revoke_status:pickerRevoke.status,picker_revoke:pickerRevoke}:{}),...(canon?{asset_id:str(canon.asset_id),asset_state:canonState,exterior:canonExt,asset_revision:canonRev,canonical_review_required:canonReview,department_loan_state:deptState,department_loan_rev:deptRev}:{}),...(computedOtaOutdated!==undefined?{ota_outdated:computedOtaOutdated}:{}),device_policy_revision:Number(r.device_policy_revision||0),package_deny:pkgDeny,launcher_mode:capMode,enforcement_health:capHealth,lock_level:capReportedLock||deviceLockLevel(s,str(r.device_key)),home_verified:capHome,guard_connected:capGuard,launcher_capabilities:{reported:capUpdatedAt>0,launcher_mode:capMode,enforcement_health:capHealth,lock_level:capReportedLock,home_verified:capHome,guard_connected:capGuard,updated_at:capUpdatedAt},device_info:{android_version:str(info.android_version),launcher_version:effectiveLauncherVersion,owner:owner?(Number(owner.owner_present)===1?"Có":"Không"):""},broken:cond.broken,damaged:cond.damaged,condition_state:cond.condition_state,condition_label:conditionLabel(cond.condition_state),status,status_label:statusLabel(status),review_required:effectiveReview,legacy_review_required:legacyReview,...(reviewMismatch?{review_source_mismatch:true}:{}),lifecycle:deviceLifecycle(s,r),...connectivityFor(s,r),...(screenView?{screen_presence:screenView}:{}),charging:Number(r.charging||0)===1,charging_at:Number(r.charging_at||0),session_revision:sessRev,...(repairView?{repair_v2:repairView}:{}),...(telemetry?{telemetry_v1:{battery_pct:Number(telemetry.battery_pct),charging:Number(telemetry.charging)===1,battery_at:Number(telemetry.battery_at),contact_at:Number(telemetry.contact_at)}}:{}),delete_supported:!!first(s,"SELECT device_key FROM pdam_delete_cap WHERE device_key=?",str(r.device_key)),delete_pending:!!deleteRequest(s,str(r.device_key)),reapproval_pending:!!reapproval(s,str(r.device_key)),reapproval_supported:!!first(s,"SELECT device_key FROM pdam_reapproval_cap WHERE device_key=?",str(r.device_key)),apps:JSON.parse(str(apps_json)||"[]"),timed_lock_supported:!!lock,timed_lock_v2_supported:Number(lock?.supports_v2||0)===1,lock_revision:Number(lock?.revision||0),lock_until_ms:lockActive.active?(lockActive.mode==="INDEFINITE"?0:lockActive.until_ms):Number(lock?.until_ms||0),lock_received_revision:Number(lock?.received_revision||0),lock_applied_revision:Number(lock?.applied_revision||0),lock_mode:lockActive.active?lockActive.mode:(str(lock?.mode)||"TIMED"),lock_desired_state:lockActive.active?"LOCKED":(str(lock?.desired_state)||"UNLOCKED"),lock_status:lockStatus,lock_duration_ms:Number(lock?.duration_ms||0),lock_queued_at:Number(lock?.queued_at||0),lock_expires_at:Number(lock?.expires_at||0),lock_received_at:lockActive.active?lockActive.received_at:Number(lock?.received_at||0),lock_reason:str(lock?.reason),lock_indefinite_active:lockIndef,lock_active:lockActive.active,lock_active_revision:lockActive.active?lockActive.revision:0,lock_active_mode:lockActive.active?lockActive.mode:"NONE",lock_active_until_ms:lockActive.active?lockActive.until_ms:0,lock_active_received_at:lockActive.active?lockActive.received_at:0,lock_active_applied_revision:lockActive.active?lockActive.applied_revision:0,lock_command_status:lockCmdStatus,lock_command_mode:str(lock?.mode)||"NONE",lock_command_desired_state:str(lock?.desired_state)||"UNLOCKED",lock_command_reason:str(lock?.reason),locate_supported:Number(loc?.supports_v1||0)===1,locate_revision:Number(loc?.revision||0),locate_desired_state:str(loc?.desired_state)||"IDLE",locate_status:str(loc?.status)||"IDLE",locate_queued_at:Number(loc?.queued_at||0),locate_received_revision:Number(loc?.received_revision||0),locate_started_at:Number(loc?.started_at||0),locate_ended_at:Number(loc?.ended_at||0),locate_reason:str(loc?.reason)};
}
function deviceLockLevel(s:DurableObjectState,key:string):string{
  const row=first(s,"SELECT lock_level FROM pdam_device_lock WHERE device_key=?",key);
  return str(row?.lock_level)||"UNLOCKED";
}
function deviceLocked(s:DurableObjectState,key:string,now=Date.now()):boolean{
  if(isTimedLockActive(s,key,now))return true;
  return ["FULL_DO","LIMITED_OVERLAY"].includes(deviceLockLevel(s,key));
}
type FleetSnapshotContext={
  now:number;
  deviceRows:Row[];
  deviceTruncated:boolean;
  deviceByKey:Map<string,Row>;
  conditionByKey:Map<string,Row>;
  assetRows:Row[];
  assetByDeviceKey:Map<string,Row>;
  reapprovalSet:Set<string>;
  deleteRequestSet:Set<string>;
  maintenanceByKey:Map<string,Row>;
  repairIntentSet:Set<string>;
  timedLockByKey:Map<string,Row>;
  deviceLockLevelByKey:Map<string,string>;
  screenByKey:Map<string,Row>;
  deviceSocketsByKey:Map<string,Array<{a:Record<string,unknown>;ws:WebSocket}>>;
  revokedCredSet:Set<string>;
  pendingCredSet:Set<string>;
  wsGenByKey:Map<string,number>;
  registryVersionByKey:Map<string,string>;
  registryLoaded:boolean;
};
function buildFleetSnapshotContext(s:DurableObjectState,now=Date.now()):FleetSnapshotContext{
  const q=s.storage.sql;
  const rawDevices=q.exec<Row>("SELECT * FROM pdam_device ORDER BY device_key LIMIT 10001").toArray();
  const deviceTruncated=rawDevices.length>10000;
  const deviceByKey=new Map<string,Row>();
  for(const r of rawDevices)deviceByKey.set(str(r.device_key),r);
  const conditionByKey=new Map<string,Row>();
  for(const r of q.exec<Row>("SELECT device_key,broken,damaged,condition_state,review_required FROM pdam_condition").toArray()){
    conditionByKey.set(str(r.device_key),r);
  }
  const assetRows=q.exec<Row>("SELECT * FROM pdam_asset ORDER BY asset_id").toArray();
  const assetByDeviceKey=new Map<string,Row>();
  for(const r of assetRows){
    const dk=str(r.device_key);
    if(dk&&!assetByDeviceKey.has(dk))assetByDeviceKey.set(dk,r);
  }
  const reapprovalSet=new Set<string>();
  for(const r of q.exec<Row>("SELECT device_key FROM pdam_reapproval").toArray())reapprovalSet.add(str(r.device_key));
  const deleteRequestSet=new Set<string>();
  for(const r of q.exec<Row>("SELECT device_key FROM pdam_delete_request").toArray())deleteRequestSet.add(str(r.device_key));
  const maintenanceByKey=new Map<string,Row>();
  for(const r of q.exec<Row>("SELECT device_key,request_id,status,created_at FROM pdam_owner_maintenance ORDER BY device_key ASC,created_at DESC,request_id DESC").toArray()){
    const dk=str(r.device_key);
    if(!maintenanceByKey.has(dk))maintenanceByKey.set(dk,r);
  }
  const repairIntentSet=new Set<string>();
  for(const r of q.exec<Row>("SELECT request_id,device_key FROM pdam_repair_intent").toArray()){
    repairIntentSet.add(str(r.request_id)+"|"+str(r.device_key));
  }
  const timedLockByKey=new Map<string,Row>();
  for(const r of q.exec<Row>("SELECT * FROM pdam_timed_lock").toArray())timedLockByKey.set(str(r.device_key),r);
  const deviceLockLevelByKey=new Map<string,string>();
  for(const r of q.exec<Row>("SELECT device_key,lock_level FROM pdam_device_lock").toArray()){
    deviceLockLevelByKey.set(str(r.device_key),str(r.lock_level)||"UNLOCKED");
  }
  const screenByKey=new Map<string,Row>();
  for(const r of q.exec<Row>("SELECT device_key,credential_hash,session_id,seq,interactive,was_online_before_off,last_active_at,off_since_at,offline_at,updated_at FROM pdam_screen_state").toArray()){
    screenByKey.set(str(r.device_key),r);
  }
  const deviceSocketsByKey=new Map<string,Array<{a:Record<string,unknown>;ws:WebSocket}>>();
  for(const ws of allPdaSockets(s)){
    const a=socketAttachment(ws);
    if(!a||a.pdam!==true||str(a.role)!=="device")continue;
    const dk=str(a.device_key);
    if(!dk)continue;
    let list=deviceSocketsByKey.get(dk);
    if(!list){list=[];deviceSocketsByKey.set(dk,list);}
    list.push({a,ws});
  }
  const revokedCredSet=new Set<string>();
  const pendingCredSet=new Set<string>();
  const wsGenByKey=new Map<string,number>();
  if(deviceSocketsByKey.size>0){
    for(const r of q.exec<Row>("SELECT credential_hash FROM pdam_delete_receipt").toArray())revokedCredSet.add(str(r.credential_hash));
    for(const r of q.exec<Row>("SELECT device_key,credential_hash FROM pdam_pending_device WHERE expires_at>?",now).toArray()){
      pendingCredSet.add(str(r.device_key)+"|"+str(r.credential_hash));
    }
    for(const r of q.exec<Row>("SELECT device_key,connection_generation FROM pdam_ws_state").toArray()){
      wsGenByKey.set(str(r.device_key),Number(r.connection_generation||0));
    }
  }
  return {
    now,deviceRows:rawDevices,deviceTruncated,deviceByKey,conditionByKey,assetRows,assetByDeviceKey,
    reapprovalSet,deleteRequestSet,maintenanceByKey,repairIntentSet,timedLockByKey,deviceLockLevelByKey,
    screenByKey,deviceSocketsByKey,revokedCredSet,pendingCredSet,wsGenByKey,
    registryVersionByKey:new Map<string,string>(),registryLoaded:false,
  };
}
function ctxCondition(ctx:FleetSnapshotContext,key:string):{broken:boolean;damaged:boolean;condition_state:ConditionState;review_required:boolean}{
  const row=ctx.conditionByKey.get(key);
  const broken=Number(row?.broken||0)===1,damaged=Number(row?.damaged||0)===1;
  const state=normalizeConditionState(row?.condition_state)||deriveConditionState(broken,damaged);
  return {broken,damaged,condition_state:state,review_required:Number(row?.review_required||0)===1};
}
function ctxPendingRepair(ctx:FleetSnapshotContext,key:string):boolean{
  const repair=ctx.maintenanceByKey.get(key);
  if(!repair)return false;
  return ctx.repairIntentSet.has(str(repair.request_id)+"|"+key)&&!["CANCELLED","EXPIRED","REENROLLED"].includes(str(repair.status));
}
function ctxDeviceLocked(ctx:FleetSnapshotContext,key:string,now:number):boolean{
  if(activeLockSnapshot(ctx.timedLockByKey.get(key),now).active)return true;
  const level=ctx.deviceLockLevelByKey.get(key)||"UNLOCKED";
  return ["FULL_DO","LIMITED_OVERLAY"].includes(level);
}
function ctxDisplayStatus(ctx:FleetSnapshotContext,d:Row):DisplayStatus{
  const key=str(d.device_key);
  if(ctx.reapprovalSet.has(key)||ctx.deleteRequestSet.has(key))return "PENDING_APPROVAL";
  if(ctxPendingRepair(ctx,key))return "IN_REPAIR";
  if(ctxCondition(ctx,key).condition_state==="DAMAGED")return "DAMAGED";
  if(str(d.session)||Number(d.return_pending)===1)return "IN_USE";
  return "AVAILABLE";
}
function ctxConnectivityFor(s:DurableObjectState,ctx:FleetSnapshotContext,d:Row,now:number):{connectivity:"ONLINE"|"OFFLINE";online:boolean;ws_online:boolean;last_sync_at:number;offline_after_ms:number}{
  const key=str(d.device_key),dbLast=Number(d.last_sync_at||0),cached=lastSyncCache.get(s)?.get(key);
  const last=cached&&cached.persistedAt===dbLast&&cached.observedAt>dbLast?Math.max(dbLast,cached.observedAt):dbLast;
  let wsOnline=false;
  const list=ctx.deviceSocketsByKey.get(key);
  if(list){
    for(const {a,ws} of list){
      const hash=str(a.credential_hash);
      if(!keyRe.test(hash)||ctx.revokedCredSet.has(hash))continue;
      const maint=ctx.maintenanceByKey.get(key);
      if(maint&&str(maint.status)==="REVOKE_PASS"&&ctx.repairIntentSet.has(str(maint.request_id)+"|"+key))continue;
      const dev=ctx.deviceByKey.get(key);
      const credValid=dev?equal(hash,str(dev.credential_hash)):ctx.pendingCredSet.has(key+"|"+hash);
      if(!credValid)continue;
      const gen=Number(a.connection_generation||0);
      const latestGen=ctx.wsGenByKey.get(key)||0;
      if(gen<=0||latestGen!==gen)continue;
      let auto=0;
      try{
        const ts=typeof s.getWebSocketAutoResponseTimestamp==="function"?s.getWebSocketAutoResponseTimestamp(ws):null;
        if(ts)auto=ts instanceof Date?ts.getTime():Number(ts);
      }catch{/* older runtime without timestamp */}
      const wsLast=Math.max(Number(a.connected_at||0),Number(a.last_message_at||0),auto);
      if(!wsLast||now-wsLast<=WS_ZOMBIE_MS){wsOnline=true;break;}
    }
  }
  const httpOnline=last>0&&now-last<=CONNECTIVITY_OFFLINE_MS,online=wsOnline||httpOnline;
  return {connectivity:online?"ONLINE":"OFFLINE",online,ws_online:wsOnline,last_sync_at:last,offline_after_ms:wsOnline?WS_ZOMBIE_MS:CONNECTIVITY_OFFLINE_MS};
}
function ctxScreenPresenceFor(s:DurableObjectState,ctx:FleetSnapshotContext,d:Row,now:number):ScreenPresenceView|null{
  const key=str(d.device_key),credentialHash=str(d.credential_hash);
  const row=ctx.screenByKey.get(key);
  const dbUpdatedAt=row?Number(row.updated_at||0):0;
  let best:ScreenRecord|null=null;
  if(row&&(!credentialHash||equal(str(row.credential_hash),credentialHash))){
    best={
      device_key:key,credential_hash:str(row.credential_hash),session_id:str(row.session_id),
      seq:Number(row.seq||0),interactive:Number(row.interactive||0),
      was_online_before_off:Number(row.was_online_before_off||0),
      last_active_at:Number(row.last_active_at||0),off_since_at:Number(row.off_since_at||0),
      offline_at:Number(row.offline_at||0),updated_at:dbUpdatedAt,
      db_written_at:dbUpdatedAt,
    };
  }
  const cached=screenStateCache.get(s)?.get(key);
  if(cached&&cached.db_written_at===dbUpdatedAt&&(!credentialHash||equal(cached.credential_hash,credentialHash))){
    if(!best||(cached.session_id===best.session_id?cached.seq>=best.seq&&cached.updated_at>=best.updated_at:cached.updated_at>=best.updated_at)){
      best={...cached,db_written_at:best?.db_written_at??cached.db_written_at};
    }
  }
  const list=ctx.deviceSocketsByKey.get(key);
  if(list){
    for(const {a} of list){
      if(!socketActive(a))continue;
      if(credentialHash&&!equal(str(a.credential_hash),credentialHash))continue;
      const sc=a.screen_state as ScreenRecord|undefined;
      if(!sc||typeof sc!=="object")continue;
      if(!best||(sc.session_id===best.session_id?sc.seq>=best.seq&&sc.updated_at>=best.updated_at:sc.updated_at>=best.updated_at)){
        best={...sc,db_written_at:best?.db_written_at??sc.db_written_at};
      }
    }
  }
  return best?computeScreenPresence(best,now):null;
}
function fleetStats(s:DurableObjectState,ctx?:FleetSnapshotContext){
  const now=ctx?ctx.now:Date.now();
  const stats={total:0,available:0,damaged:0,pending_repair:0,broken:0,borrowed:0,pending_approval:0,locked:0};
  if(ctx&&!ctx.deviceTruncated){
    for(const row of ctx.deviceRows){
      const key=str(row.device_key),pending=ctx.reapprovalSet.has(key)||ctx.deleteRequestSet.has(key);
      const pendingRepair=ctxPendingRepair(ctx,key);
      const locked=ctxDeviceLocked(ctx,key,now);
      const borrowed=!!str(row.session)||Number(row.return_pending)===1;
      const condRow=ctx.conditionByKey.get(key),assetRow=ctx.assetByDeviceKey.get(key);
      const brokenVal=Number(condRow?.broken||0),damagedVal=Number(condRow?.damaged||0);
      const deptState=str(assetRow?.department_loan_state)||"NONE",canonState=str(assetRow?.asset_state);
      const deptLent=!borrowed&&(deptState!=="NONE"||canonState==="LENT_OUT");
      stats.total++;
      if(pending)stats.pending_approval++;
      if(damagedVal===1)stats.damaged++;
      if(brokenVal===1)stats.broken++;
      if(pendingRepair)stats.pending_repair++;
      if(borrowed)stats.borrowed++;
      if(locked)stats.locked++;
      if(!pending&&!borrowed&&!deptLent&&!str(row.conflict_session)&&brokenVal!==1&&damagedVal!==1&&!pendingRepair&&!locked)stats.available++;
    }
  }else{
    const rows=s.storage.sql.exec<Row>("SELECT d.*,COALESCE(c.broken,0) AS broken,COALESCE(c.damaged,0) AS damaged,a.asset_state AS canon_state,COALESCE(a.department_loan_state,'NONE') AS dept_state FROM pdam_device d LEFT JOIN pdam_condition c ON c.device_key=d.device_key LEFT JOIN pdam_asset a ON a.device_key=d.device_key").toArray();
    for(const row of rows){
      const key=str(row.device_key),pending=!!reapproval(s,key)||!!deleteRequest(s,key);
      const repair=maintenanceRow(s,key),intent=repair?repairIntent(s,repair):undefined;
      const pendingRepair=!!intent&&!!repair&&!["CANCELLED","EXPIRED","REENROLLED"].includes(str(repair.status));
      const locked=deviceLocked(s,key,now);
      const borrowed=!!str(row.session)||Number(row.return_pending)===1;
      const deptLent=!borrowed&&(str(row.dept_state)!=="NONE"||str(row.canon_state)==="LENT_OUT");
      stats.total++;
      if(pending)stats.pending_approval++;
      if(Number(row.damaged)===1)stats.damaged++;
      if(Number(row.broken)===1)stats.broken++;
      if(pendingRepair)stats.pending_repair++;
      if(borrowed)stats.borrowed++;
      if(locked)stats.locked++;
      if(!pending&&!borrowed&&!deptLent&&!str(row.conflict_session)&&Number(row.broken)!==1&&Number(row.damaged)!==1&&!pendingRepair&&!locked)stats.available++;
    }
  }
  const manual=s.storage.sql.exec<Row>("SELECT a.broken,a.damaged,c.asset_state,c.exterior FROM pdam_manual_asset a JOIN pdam_manual_projection p ON p.serial=a.serial LEFT JOIN pdam_asset c ON c.serial=a.serial WHERE p.retired=0 AND a.merged_at=0").toArray();
  for(const row of manual){
    const assetState=str(row.asset_state);
    const isBroken=Number(row.broken)===1||str(row.exterior)==="SCREEN_BROKEN";
    const isDamaged=Number(row.damaged)===1||assetState==="DAMAGED_AT_DC";
    const isRepair=assetState==="SENT_FOR_REPAIR";
    const isLent=assetState==="LENT_OUT";
    stats.total++;
    if(isBroken)stats.broken++;
    if(isDamaged)stats.damaged++;
    if(isRepair)stats.pending_repair++;
    if(!isBroken&&!isDamaged&&!isRepair&&!isLent)stats.available++;
  }
  return stats;
}
// Contract V2 KPI: mutually exclusive status buckets. PENDING_APPROVAL,
// connectivity, lock and screen-broken remain separate counters.
function fleetKpiV2(s:DurableObjectState,now=Date.now(),ctx?:FleetSnapshotContext){
  const rows=ctx?ctx.deviceRows:s.storage.sql.exec<Row>("SELECT * FROM pdam_device ORDER BY device_key LIMIT 10001").toArray();
  const counts:Record<DisplayStatus,number>={PENDING_APPROVAL:0,AVAILABLE:0,IN_USE:0,DAMAGED:0,IN_REPAIR:0};
  let online=0,offline=0,locked=0,screenBroken=0;
  for(const row of rows.slice(0,10000)){
    const key=str(row.device_key);
    if(ctx){
      counts[ctxDisplayStatus(ctx,row)]++;
      if(ctxConnectivityFor(s,ctx,row,now).online)online++;else offline++;
      if(ctxDeviceLocked(ctx,key,now))locked++;
      if(ctxCondition(ctx,key).condition_state==="SCREEN_BROKEN")screenBroken++;
    }else{
      counts[displayStatus(s,row)]++;
      if(connectivityFor(s,row,now).online)online++;else offline++;
      if(deviceLocked(s,key,now))locked++;
      if(condition(s,key).condition_state==="SCREEN_BROKEN")screenBroken++;
    }
  }
  const total=counts.AVAILABLE+counts.IN_USE+counts.DAMAGED+counts.IN_REPAIR;
  return {as_of:now,total,available:counts.AVAILABLE,in_use:counts.IN_USE,damaged:counts.DAMAGED,in_repair:counts.IN_REPAIR,pending_approval:counts.PENDING_APPROVAL,online,offline,locked,screen_broken:screenBroken,truncated:rows.length>10000,formula:"total = available + in_use + damaged + in_repair",labels:{condition:CONDITION_LABELS,status:DISPLAY_STATUS_LABELS}};
}
function batterySnapshotChanged(oldPct:number,oldCharging:number,pct:number,charging:boolean,hasPrior=true):boolean{
  if(!hasPrior)return true;
  return Math.abs(oldPct-pct)>=5||(oldPct<=15)!==(pct<=15)||(oldPct<=10)!==(pct<=10)||(oldPct<100)!==(pct<100)||oldCharging!==(charging?1:0);
}
// All reports are device-authenticated by the existing relay. Use server observation time.
function updateTelemetry(s:DurableObjectState,d:Row,b:Body,now:number){
  const report=b.telemetry_v1;
  if(!report||typeof report!=="object"||Array.isArray(report))return;
  const t=report as Body,pct=int(t.battery_pct),charging=t.charging;
  if(pct<0||pct>100||typeof charging!=="boolean")return;
  const key=str(d.device_key),hash=str(d.credential_hash);
  const prior=first(s,"SELECT * FROM pdam_telemetry_v1 WHERE device_key=? AND credential_hash=?",key,hash);
  const old=Number(prior?.battery_pct??-1);
  const changed=!prior||batterySnapshotChanged(old,Number(prior.charging||0),pct,charging,true);
  // Coarse presence only; do not bump revision for every existing sync.
  if(!changed&&prior&&now-Number(prior.contact_at)<180_000)return;
  const batteryAt=changed?now:Number(prior!.battery_at);
  const batteryRevision=changed?Number(prior?.battery_revision||0)+1:Number(prior?.battery_revision||0);
  const connectionGeneration=Number(prior?.connection_generation||0);
  s.storage.sql.exec("INSERT INTO pdam_telemetry_v1(device_key,credential_hash,battery_pct,charging,battery_at,contact_at,battery_revision,connection_generation) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(device_key) DO UPDATE SET credential_hash=excluded.credential_hash,battery_pct=excluded.battery_pct,charging=excluded.charging,battery_at=excluded.battery_at,contact_at=excluded.contact_at,battery_revision=excluded.battery_revision,connection_generation=excluded.connection_generation",key,hash,changed?pct:old,charging?1:0,batteryAt,now,batteryRevision,connectionGeneration);
  s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
}
function serialKey(value:unknown):string{return str(value).trim().normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g,"");}
function touchLastSync(s:DurableObjectState,key:string,now=Date.now(),dbLastSyncAt?:number):number{
  let cache=lastSyncCache.get(s);
  if(!cache){cache=new Map();lastSyncCache.set(s,cache);}
  const cached=cache.get(key);
  const dbLast=dbLastSyncAt!==undefined?dbLastSyncAt:(cached?cached.persistedAt:0);
  const mustPersist=!cached||dbLast!==cached.persistedAt||dbLast<=0||now<cached.persistedAt||(now-cached.persistedAt>=LAST_SYNC_DB_REFRESH_MS);
  if(mustPersist){
    s.storage.sql.exec("UPDATE pdam_device SET last_sync_at=? WHERE device_key=?",now,key);
    cache.set(key,{persistedAt:now,observedAt:now});
  }else{
    cache.set(key,{persistedAt:cached.persistedAt,observedAt:Math.max(cached.observedAt,now)});
  }
  return now;
}
function manualAsset(s:DurableObjectState,serial:string){return first(s,"SELECT * FROM pdam_manual_asset WHERE serial=?",serial);}
function inferLegacyExterior(s:DurableObjectState,deviceKey:string,serial:string,brokenFlag:boolean,damagedFlag:boolean,reviewFlag:boolean):{exterior:"GOOD"|"SCREEN_BROKEN";review_required:number}{
  if(!damagedFlag)return {exterior:brokenFlag?"SCREEN_BROKEN":"GOOD",review_required:reviewFlag?1:0};
  if(brokenFlag)return {exterior:"SCREEN_BROKEN",review_required:reviewFlag?1:0};
  // Legacy DAMAGED rows cleared broken=0 without recording whether the screen remained intact.
  // Cross-check condition audit history and manual asset records; never silently assume intact.
  let priorBroken=false;
  try{
    const audit=first(
      s,
      "SELECT broken,condition_state FROM pdam_condition_audit WHERE ((?<>'' AND device_key=?) OR (?<>'' AND serial=?)) AND (broken=1 OR condition_state='SCREEN_BROKEN') ORDER BY revision DESC LIMIT 1",
      deviceKey,deviceKey,serial,serial,
    );
    if(audit)priorBroken=true;
  }catch{/* optional audit table */}
  if(!priorBroken&&serial){
    try{
      const manual=first(s,"SELECT broken,condition_state FROM pdam_manual_asset WHERE serial=? AND (broken=1 OR condition_state='SCREEN_BROKEN') LIMIT 1",serial);
      if(manual)priorBroken=true;
    }catch{/* optional manual table */}
  }
  return {exterior:priorBroken?"SCREEN_BROKEN":"GOOD",review_required:1};
}
function canonicalAsset(s:DurableObjectState,serial:string){
  const normalized=serialKey(serial),existing=first(s,"SELECT * FROM pdam_asset WHERE serial=? OR serial=?",serial,normalized);if(existing)return existing;
  const d=first(s,"SELECT * FROM pdam_device WHERE serial=? OR serial=?",serial,normalized);
  if(d){
    const c=condition(s,str(d.device_key)),state=str(d.session)?"LENT_OUT":activeMaintenance(s,str(d.device_key))?"SENT_FOR_REPAIR":c.condition_state==="DAMAGED"?"DAMAGED_AT_DC":"AVAILABLE";
    const ext=inferLegacyExterior(s,str(d.device_key),str(d.serial),c.broken,c.damaged||c.condition_state==="DAMAGED",c.review_required);
    s.storage.sql.exec("INSERT OR IGNORE INTO pdam_asset(asset_id,device_key,serial,model,asset_state,exterior,physical_state,employee_code,loan_session_id,recall_state,review_required,asset_revision,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",str(d.device_key),str(d.device_key),str(d.serial),str(d.model),state,ext.exterior,c.condition_state,str(d.employee),str(d.session),"IDLE",ext.review_required,1,Date.now());
    return first(s,"SELECT * FROM pdam_asset WHERE serial=?",str(d.serial));
  }
  const manual=first(s,"SELECT * FROM pdam_manual_asset WHERE serial=? OR serial=?",serial,normalized);
  if(manual){
    const isDamaged=Number(manual.damaged)===1||str(manual.condition_state)==="DAMAGED";
    const ext=inferLegacyExterior(s,"",str(manual.serial),Number(manual.broken)===1,isDamaged,Number(manual.review_required||0)===1);
    s.storage.sql.exec("INSERT OR IGNORE INTO pdam_asset(asset_id,serial,model,asset_state,exterior,physical_state,review_required,asset_revision,updated_at) VALUES(?,?,?,?,?,?,?,?,?)","manual:"+str(manual.serial),str(manual.serial),str(manual.model),isDamaged?"DAMAGED_AT_DC":"AVAILABLE",ext.exterior,str(manual.condition_state)||"INTACT",ext.review_required,1,Date.now());
    return first(s,"SELECT * FROM pdam_asset WHERE serial=?",str(manual.serial));
  }
  return undefined;
}
function canonicalAssetView(row:Row){return {asset_id:str(row.asset_id),device_key:str(row.device_key),serial:str(row.serial),model:str(row.model),asset_state:str(row.asset_state),exterior:str(row.exterior),physical_state:str(row.physical_state),employee_code:str(row.employee_code)||null,loan_session_id:str(row.loan_session_id)||null,recall_state:str(row.recall_state)||"IDLE",review_required:Number(row.review_required)===1,asset_revision:Number(row.asset_revision),department_loan_state:str(row.department_loan_state)||"NONE",department_loan_rev:Number(row.department_loan_rev||0)};}
function reviewRequiredAssets(s:DurableObjectState,now=Date.now(),snapshotRevision=Number(meta(s).state_rev)){
  const rows=s.storage.sql.exec<Row>("SELECT * FROM pdam_asset WHERE review_required=1 ORDER BY updated_at DESC,serial ASC LIMIT 500").toArray();
  return {snapshot_revision:snapshotRevision,server_now_ms:now,count:rows.length,assets:rows.map(canonicalAssetView)};
}
function canonicalKpi(s:DurableObjectState,now=Date.now(),snapshotRevision=Number(meta(s).state_rev),otaTarget?:OtaTargetMeta,ctx?:FleetSnapshotContext){
  const rows=ctx?ctx.assetRows:s.storage.sql.exec<Row>("SELECT * FROM pdam_asset ORDER BY asset_id").toArray();
  const verifiedOtaVersion=otaTarget?.status==="verified"&&otaTarget.version?otaTarget.version:null;
  const counts={total:rows.length,available:0,in_use:0,damaged_at_dc:0,sent_for_repair:0,idle:0,unavailable:0,launcher_locked:0,ota_outdated:0,review_required:0,department_lent_out:0,department_lent_out_pending:0};
  for(const r of rows){
    const dk=str(r.device_key),state=str(r.asset_state),enrolled=dk!=="",dept=str(r.department_loan_state)||"NONE";
    if(state==="AVAILABLE")counts.available++;
    if(state==="LENT_OUT")counts.in_use++;
    if(state==="DAMAGED_AT_DC")counts.damaged_at_dc++;
    if(state==="SENT_FOR_REPAIR")counts.sent_for_repair++;
    if(state!=="AVAILABLE")counts.unavailable++;
    if(dept!=="NONE")counts.department_lent_out++;
    if(dept==="PENDING_SYNC")counts.department_lent_out_pending++;
    // Manual assets count in total/available/idle (or unavailable), NEVER in launcher_locked or ota_outdated.
    if(state==="AVAILABLE"&&!str(r.loan_session_id))counts.idle++;
    if(enrolled&&state!=="AVAILABLE")counts.launcher_locked++;
    const isPending=ctx?(ctx.reapprovalSet.has(dk)||ctx.deleteRequestSet.has(dk)):(!!reapproval(s,dk)||!!deleteRequest(s,dk));
    if(enrolled&&verifiedOtaVersion&&!isPending){
      const dev=ctx?ctx.deviceByKey.get(dk):device(s,dk);
      let ver=str(dev?.launcher_version);
      if(!ver){
        if(ctx){
          if(!ctx.registryLoaded){
            ctx.registryLoaded=true;
            for(const reg of s.storage.sql.exec<Row>("SELECT key,value_json FROM app_config WHERE key LIKE 'pda_registry:%'").toArray()){
              const regKey=str(reg.key).slice("pda_registry:".length);
              try{ctx.registryVersionByKey.set(regKey,str((JSON.parse(str(reg.value_json)) as Body).launcher_version));}catch{/* ignore */}
            }
          }
          ver=ctx.registryVersionByKey.get(dk)||"";
        }else{
          const reg=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+dk);
          if(reg){try{ver=str((JSON.parse(str(reg.value_json)) as Body).launcher_version);}catch{/* ignore */}}
        }
      }
      if(isLauncherVersionUpToDate(ver,verifiedOtaVersion)!=="up_to_date")counts.ota_outdated++;
    }
    if(Number(r.review_required)===1)counts.review_required++;
  }
  return {as_of:now,server_now_ms:now,snapshot_revision:snapshotRevision,total:counts.total,available:counts.available,in_use:counts.in_use,damaged_at_dc:counts.damaged_at_dc,sent_for_repair:counts.sent_for_repair,unavailable:counts.unavailable,idle:counts.idle,launcher_locked:counts.launcher_locked,ota_outdated:counts.ota_outdated,review_required:counts.review_required,department_lent_out:counts.department_lent_out,department_lent_out_pending:counts.department_lent_out_pending,formula:"total = available + in_use + damaged_at_dc + sent_for_repair",revision:snapshotRevision};
}
function writeCanonicalAsset(s:DurableObjectState,input:{serial:string;device_key?:string;model?:string;asset_state?:string;exterior?:string;physical_state?:ConditionState;employee_code?:string;loan_session_id?:string;recall_state?:string;review_required?:boolean;department_loan_state?:string;department_loan_rev?:number;request_id:string;actor:string;rule:string;expected_revision?:number}):Result{
  const q=s.storage.sql,serial=str(input.serial).trim(),row=canonicalAsset(s,serial);
  if(!row)return fail(404,"NOT_FOUND");
  const current=Number(row.asset_revision);if(input.expected_revision!==undefined&&input.expected_revision!==current)return fail(409,"CAS_CONFLICT");
  const nextState=input.asset_state||str(row.asset_state),nextExterior=input.exterior||(input.physical_state==="SCREEN_BROKEN"?"SCREEN_BROKEN":input.physical_state==="INTACT"?"GOOD":str(row.exterior)),nextPhysical=input.physical_state||str(row.physical_state) as ConditionState;
  const prevDeptState=str(row.department_loan_state)||"NONE",prevDeptRev=Number(row.department_loan_rev||0);
  const nextDeptState=input.department_loan_state??prevDeptState;
  const nextDeptRev=input.department_loan_rev??prevDeptRev;
  if(!["AVAILABLE","LENT_OUT","SENT_FOR_REPAIR","DAMAGED_AT_DC"].includes(nextState)||!["GOOD","SCREEN_BROKEN"].includes(nextExterior)||!(["INTACT","SCREEN_BROKEN","DAMAGED"] as string[]).includes(nextPhysical)||!["NONE","PENDING_SYNC","ACTIVE"].includes(nextDeptState))return fail(400,"INVALID_ASSET_STATE");
  const nextRev=current+1,now=Date.now();
  const nextReview=input.review_required===undefined?Number(row.review_required):input.review_required?1:0;
  q.exec("UPDATE pdam_asset SET asset_state=?,exterior=?,physical_state=?,employee_code=?,loan_session_id=?,recall_state=?,review_required=?,department_loan_state=?,department_loan_rev=?,asset_revision=?,updated_at=? WHERE serial=?",nextState,nextExterior,nextPhysical,input.employee_code??str(row.employee_code),input.loan_session_id??str(row.loan_session_id),(input.recall_state??str(row.recall_state))||"IDLE",nextReview,nextDeptState,nextDeptRev,nextRev,now,serial);
  if(str(row.device_key)!==""){
    q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),str(row.device_key));
  }else if(first(s,"SELECT serial FROM pdam_manual_projection WHERE serial=? AND retired=0",serial)){
    publishManualAsset(s,serial);
  }
  q.exec("INSERT INTO pdam_asset_audit VALUES(?,?,?,?,?,?,?,?,?)",crypto.randomUUID(),str(row.asset_id),input.request_id,input.actor,input.rule,current,nextRev,now,JSON.stringify({
    actor:input.actor,
    target:{asset_id:str(row.asset_id),serial,device_key:str(row.device_key)},
    before:{asset_state:str(row.asset_state),exterior:str(row.exterior),physical_state:str(row.physical_state),review_required:Number(row.review_required)===1,department_loan_state:prevDeptState,department_loan_rev:prevDeptRev},
    after:{asset_state:nextState,exterior:nextExterior,physical_state:nextPhysical,review_required:nextReview===1,department_loan_state:nextDeptState,department_loan_rev:nextDeptRev},
    asset_state:nextState,exterior:nextExterior,physical_state:nextPhysical,review_required:nextReview===1,department_loan_state:nextDeptState,department_loan_rev:nextDeptRev,
  }));
  return ok({ok:true,request_id:input.request_id,applied_rule:input.rule,asset_state:nextState,exterior:nextExterior,recall_state:(input.recall_state??str(row.recall_state))||"IDLE",review_required:nextReview===1,asset_revision:nextRev,department_loan_state:nextDeptState,department_loan_rev:nextDeptRev,loan_session_revoked:false,tombstone_id:null,server_now_ms:now});
}
function assetError(result:Result):Result{return result.status===409?{status:409,body:{ok:false,error_code:"CAS_CONFLICT"}}:result;}
// add-asset accepts the V2.1 asset fields so a damaged unit is stored in one
// atomic call. Unknown values fail closed (400) instead of reaching SQL CHECKs.
function normalizeAssetStateInput(value:unknown):string|undefined|null{
  const raw=str(value).trim().toUpperCase();
  if(!raw)return undefined;
  // M2 wire name DAMAGED_SENT_REPAIR is the canonical SENT_FOR_REPAIR bucket.
  if(raw==="DAMAGED_SENT_REPAIR"||raw==="SENT_FOR_REPAIR")return "SENT_FOR_REPAIR";
  return ["AVAILABLE","LENT_OUT","DAMAGED_AT_DC"].includes(raw)?raw:null;
}
function normalizeExteriorInput(value:unknown):string|undefined|null{
  const raw=str(value).trim().toUpperCase();
  if(!raw)return undefined;
  if(raw==="INTACT"||raw==="GOOD")return "GOOD";
  if(raw==="BROKEN_SCREEN"||raw==="SCREEN_BROKEN")return "SCREEN_BROKEN";
  return null;
}
function conditionSeverity(state:ConditionState):number{return state==="DAMAGED"?2:state==="SCREEN_BROKEN"?1:0;}
function syncCanonicalFromDevice(s:DurableObjectState,d:Row,actor:string,requestId:string,rule:string,physicalState?:ConditionState):Result|undefined{
  const row=canonicalAsset(s,str(d.serial));if(!row)return undefined;
  const c=physicalState||condition(s,str(d.device_key)).condition_state;
  const prevDept=str(row.department_loan_state)||"NONE";
  const preserveDept=!str(d.session)&&(prevDept!=="NONE"||(str(row.asset_state)==="LENT_OUT"&&Number(row.review_required)===1));
  const state=str(d.session)?"LENT_OUT":activeMaintenance(s,str(d.device_key))?"SENT_FOR_REPAIR":c==="DAMAGED"?"DAMAGED_AT_DC":preserveDept?"LENT_OUT":"AVAILABLE";
  const nextDept=(state==="SENT_FOR_REPAIR"||state==="DAMAGED_AT_DC")?"NONE":prevDept;
  const nextDeptRev=nextDept!==prevDept?Number(row.department_loan_rev||0)+1:Number(row.department_loan_rev||0);
  return writeCanonicalAsset(s,{serial:str(d.serial),device_key:str(d.device_key),asset_state:state,physical_state:c,employee_code:str(d.employee),loan_session_id:str(d.session),department_loan_state:nextDept,department_loan_rev:nextDeptRev,request_id:requestId,actor,rule});
}

function projectionKey(s:DurableObjectState,key:string){return first(s,"SELECT serial,state_rev,retired FROM pdam_manual_projection WHERE snapshot_key=?",key);}
function publishManualAsset(s:DurableObjectState,serial:string):void{
  const q=s.storage.sql,existing=first(s,"SELECT * FROM pdam_manual_projection WHERE serial=?",serial);
  if(existing){
    if(Number(existing.retired)===0){
      q.exec("UPDATE pdam_manual_projection SET state_rev=? WHERE serial=? AND retired=0",bump(s),serial);
      return;
    }
    // Re-adding a previously deleted/retired manual serial: record a tombstone
    // for the old snapshot_key so stale caches drop it and old replays cannot
    // target the re-added asset, then assign a fresh snapshot_key.
    const oldKey=str(existing.snapshot_key);
    if(oldKey&&!first(s,"SELECT device_key FROM pdam_device_deleted WHERE device_key=?",oldKey)){
      q.exec("INSERT INTO pdam_device_deleted(device_key,state_rev,session_revision) VALUES(?,?,0)",oldKey,bump(s));
    }
    let freshKey=randomKey();
    while(projectionKey(s,freshKey)||device(s,freshKey)||first(s,"SELECT key FROM app_config WHERE key=?","pda_registry:"+freshKey)||first(s,"SELECT device_key FROM pdam_device_deleted WHERE device_key=?",freshKey))freshKey=randomKey();
    q.exec("UPDATE pdam_manual_projection SET snapshot_key=?,state_rev=?,retired=0 WHERE serial=?",freshKey,bump(s),serial);
    return;
  }
  let key=randomKey();
  while(projectionKey(s,key)||device(s,key)||first(s,"SELECT key FROM app_config WHERE key=?","pda_registry:"+key)||first(s,"SELECT device_key FROM pdam_device_deleted WHERE device_key=?",key))key=randomKey();
  q.exec("INSERT INTO pdam_manual_projection(serial,snapshot_key,state_rev) VALUES(?,?,?)",serial,key,bump(s));
}
function manualProjectionView(row:Row){
  const key=str(row.snapshot_key),rev=Number(row.state_rev);
  if(Number(row.retired)===1)return {device_key:key,state_rev:rev,deleted:true};
  const isDamaged=Number(row.damaged)===1||str(row.condition_state)==="DAMAGED";
  const isBroken=Number(row.broken)===1||str(row.condition_state)==="SCREEN_BROKEN";
  const assetState=str(row.asset_state)||(isDamaged?"DAMAGED_AT_DC":"AVAILABLE");
  const exterior=str(row.exterior)||(isBroken?"SCREEN_BROKEN":"GOOD");
  const lifecycle=assetState==="SENT_FOR_REPAIR"||assetState==="DAMAGED_AT_DC"||isDamaged?"PENDING_REPAIR":"AVAILABLE";
  const canonicalReview=row.canonical_review_required!==null&&row.canonical_review_required!==undefined?Number(row.canonical_review_required)===1:undefined;
  const legacyReview=Number(row.manual_review_required??0)===1;
  const reviewRequired=canonicalReview!==undefined?canonicalReview:legacyReview;
  // This shape is accepted by Manager 1.0.15. The 0% value is a requested
  // display placeholder, with no device, battery or contact observation time.
  return {device_key:key,state_rev:rev,asset_id:str(row.asset_id)||("manual:"+str(row.serial)),serial:str(row.serial),model:str(row.model),note:str(row.note),employee:"",full_name:"",contractor:"",session:"",
    asset_state:assetState,exterior,asset_revision:Number(row.asset_revision||1),review_required:reviewRequired,...(canonicalReview!==undefined?{canonical_review_required:canonicalReview}:{}),legacy_review_required:legacyReview,...(canonicalReview!==undefined&&canonicalReview!==legacyReview?{review_source_mismatch:true}:{}),
    department_loan_state:str(row.department_loan_state)||(assetState==="LENT_OUT"?"ACTIVE":"NONE"),department_loan_rev:Number(row.department_loan_rev||0),
    lifecycle,condition_state:str(row.condition_state),broken:Number(row.broken)===1,damaged:Number(row.damaged)===1,
    online:false,connectivity:"OFFLINE",last_sync_at:0,telemetry_v1:{battery_pct:0,charging:false,battery_at:0,contact_at:0},
    timed_lock_supported:false,delete_supported:false,reapproval_supported:false,apps:[],manual_asset_only:true};
}
function manualAssetView(row:Row,canonical?:Row){
  const state=normalizeConditionState(row.condition_state)||deriveConditionState(Number(row.broken)===1,Number(row.damaged)===1);
  const merged=Number(row.merged_at)>0;
  const assetState=str(canonical?.asset_state)||(Number(row.damaged)===1||state==="DAMAGED"?"DAMAGED_AT_DC":"AVAILABLE");
  const exterior=str(canonical?.exterior)||(Number(row.broken)===1||state==="SCREEN_BROKEN"?"SCREEN_BROKEN":"GOOD");
  return {serial:str(row.serial),model:str(row.model),condition_state:state,broken:Number(row.broken)===1,damaged:Number(row.damaged)===1,review_required:Number(row.review_required)===1,note:str(row.note),device_key:str(row.device_key),merged,merged_at:Number(row.merged_at),created_by:str(row.created_by),created_at:Number(row.created_at),updated_at:Number(row.updated_at),borrow_locked:!merged,handover_locked:!merged,enroll_required:!merged,asset_id:str(canonical?.asset_id)||("manual:"+str(row.serial)),asset_state:assetState,exterior,asset_revision:Number(canonical?.asset_revision||1),department_loan_state:str(canonical?.department_loan_state)||(assetState==="LENT_OUT"?"ACTIVE":"NONE"),department_loan_rev:Number(canonical?.department_loan_rev||0)};
}
// A manual asset is merged exactly once, when the matching serial is enrolled.
// It never invents a device_key: until enrollment the row remains keyless and
// both borrowing and handover remain locked.
function mergeManualAsset(s:DurableObjectState,serialInput:unknown,deviceKey:string,actor:string,modelInput?:unknown):Result|undefined{
  const serial=serialKey(serialInput);
  if(!serial)return undefined;
  const row=manualAsset(s,serial);
  if(!row||Number(row.merged_at)>0)return undefined;
  const d=device(s,deviceKey);
  if(!d)return undefined;
  const manualState=normalizeConditionState(row.condition_state)||deriveConditionState(Number(row.broken)===1,Number(row.damaged)===1);
  // The manual row can predate a real field observation on this unit. Keep the
  // more severe state so merging never downgrades a valid DAMAGED/SCREEN_BROKEN.
  const deviceState=condition(s,deviceKey).condition_state;
  const state=conditionSeverity(manualState)>=conditionSeverity(deviceState)?manualState:deviceState;
  const changed=setCondition(s,d,actor,{condition_state:state,review_required:Number(row.review_required)===1});
  if(changed.status!==200)return changed;
  const now=Date.now();
  s.storage.sql.exec("UPDATE pdam_manual_asset SET device_key=?,merged_at=?,updated_at=? WHERE serial=?",deviceKey,now,now,serial);
  // Backfill an empty manual model from the setup/redeem identity, keeping the
  // original asset_id and never creating a duplicate row for the same serial.
  const model=str(modelInput).trim().slice(0,120),manualModel=str(row.model).trim(),backfilled=!!model&&!manualModel;
  if(backfilled)s.storage.sql.exec("UPDATE pdam_manual_asset SET model=? WHERE serial=?",model,serial);
  const asset=first(s,"SELECT model,device_key,asset_state,department_loan_state,department_loan_rev FROM pdam_asset WHERE serial=?",serial);
  if(asset){
    if(!str(asset.model)&&(model||manualModel))s.storage.sql.exec("UPDATE pdam_asset SET model=? WHERE serial=?",model||manualModel,serial);
    if(!str(asset.device_key)){
      const wasDeptLent=str(asset.asset_state)==="LENT_OUT"||str(asset.department_loan_state)!=="NONE";
      if(wasDeptLent){
        const nextDeptRev=Math.max(1,Number(asset.department_loan_rev||0))+1;
        s.storage.sql.exec("UPDATE pdam_asset SET device_key=?,asset_state='LENT_OUT',department_loan_state='PENDING_SYNC',department_loan_rev=?,asset_revision=asset_revision+1,updated_at=? WHERE serial=?",deviceKey,nextDeptRev,now,serial);
      }else{
        s.storage.sql.exec("UPDATE pdam_asset SET device_key=? WHERE serial=?",deviceKey,serial);
      }
    }
  }
  if(first(s,"SELECT serial FROM pdam_manual_projection WHERE serial=? AND retired=0",serial))s.storage.sql.exec("UPDATE pdam_manual_projection SET retired=1,state_rev=? WHERE serial=?",bump(s),serial);
  auditAdmin(s,actor,"manual-asset-merge",deviceKey,serial,"merged from manual asset",-1,Number(first(s,"SELECT state_rev FROM pdam_device WHERE device_key=?",deviceKey)?.state_rev||0),"",{condition_state:state,model_backfilled:backfilled});
  return undefined;
}
function auditAdmin(s:DurableObjectState,actor:string,action:string,deviceKey:string,serial:string,reason:string,expectedRevision:number,resultRevision:number,idempotencyKey:string,detail:unknown):void{
  s.storage.sql.exec("INSERT INTO pdam_admin_audit(audit_id,at,actor,action,device_key,serial,reason,expected_revision,result_revision,idempotency_key,detail_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)",crypto.randomUUID(),Date.now(),actor,action,deviceKey,serial,reason,expectedRevision,resultRevision,idempotencyKey,JSON.stringify(detail??{}));
}
// Redacted, structured operational trace for a rejected borrow: only the device
// key, error code, current loan revision and non-sensitive counters. Never
// employee identity, tokens or credentials.
function auditBorrowRejection(s:DurableObjectState,deviceKey:string,errorCode:string,loanRevision:number,actor:string,extra:Body):void{
  try{auditAdmin(s,actor,"borrow-rejected",deviceKey,"",errorCode,-1,loanRevision,"",{device_key:deviceKey,error_code:errorCode,loan_revision:loanRevision,...extra});}catch{/* diagnostics must never mask the rejection */}
}
function canonicalJson(value:unknown):string{
  if(value===null||typeof value!=="object")return JSON.stringify(value);
  if(Array.isArray(value))return "["+value.map(canonicalJson).join(",")+"]";
  const obj=value as Body;
  return "{"+Object.keys(obj).sort().filter(k=>obj[k]!==undefined).map(k=>JSON.stringify(k)+":"+canonicalJson(obj[k])).join(",")+"}";
}
function requestHash(value:unknown):string{
  if(value&&typeof value==="object"&&!Array.isArray(value)){
    const copy={...(value as Body)};
    delete copy.client_id;
    return canonicalJson(copy);
  }
  return canonicalJson(value);
}
function forcedPrelude(s:DurableObjectState,actor:string,operation:string,b:Body):Result|{key:string;reason:string}{
  const key=str(b.idempotency_key);
  if(!/^[A-Za-z0-9._:-]{8,128}$/.test(key))return fail(400,"IDEMPOTENCY_KEY_REQUIRED");
  const reason=str(b.reason).trim();
  if(!reason||reason.length>500||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(reason))return fail(400,"REASON_REQUIRED");
  const prior=first(s,"SELECT * FROM pdam_idempotency WHERE key=?",key),hash=requestHash(b);
  if(prior){
    if(str(prior.actor)!==actor||str(prior.operation)!==operation||str(prior.request_hash)!==hash)return fail(409,"IDEMPOTENCY_CONFLICT");
    return {status:Number(prior.status),body:JSON.parse(str(prior.response_json))};
  }
  return {key,reason};
}
function checkIdempotent(s:DurableObjectState,actor:string,operation:string,b:Body,key:string):Result|undefined{
  const prior=first(s,"SELECT * FROM pdam_idempotency WHERE key=?",key);
  if(!prior)return undefined;
  if(str(prior.actor)!==actor||str(prior.operation)!==operation||str(prior.request_hash)!==requestHash(b))return fail(409,"IDEMPOTENCY_CONFLICT");
  return {status:Number(prior.status),body:JSON.parse(str(prior.response_json))};
}
function storeIdempotent(s:DurableObjectState,actor:string,operation:string,b:Body,key:string,result:Result):void{
  s.storage.sql.exec("INSERT INTO pdam_idempotency(key,actor,operation,request_hash,status,response_json,created_at) VALUES(?,?,?,?,?,?,?)",key,actor,operation,requestHash(b),result.status,JSON.stringify(result.body),Date.now());
}
function processChargeEvents(s:DurableObjectState,d:Row,raw:unknown,now:number):Result{
  const key=str(d.device_key);
  const list=Array.isArray(raw)?raw:[];
  if(!list.length||list.length>100)return fail(400,"INVALID_CHARGE_EVENT");
  let accepted=0,duplicates=0;
  let latestTime=Number(d.charging_at||0),latestCharging=Number(d.charging||0)===1;
  for(const item of list){
    if(!item||typeof item!=="object"||Array.isArray(item))return fail(400,"INVALID_CHARGE_EVENT");
    const e=item as Body,eventId=str(e.event_id),eventTime=int(e.event_time),source=str(e.source);
    if(!/^[A-Za-z0-9._:-]{1,128}$/.test(eventId)||eventTime<=0||eventTime>now+5*60_000||typeof e.charging!=="boolean"||source.length>64)return fail(400,"INVALID_CHARGE_EVENT");
    const charging=e.charging?1:0;
    const byId=first(s,"SELECT * FROM pdam_charge_event WHERE event_id=?",eventId);
    if(byId){
      if(str(byId.device_key)!==key||Number(byId.event_time)!==eventTime||Number(byId.charging)!==charging)return fail(409,"CHARGE_EVENT_CONFLICT");
      duplicates++;continue;
    }
    const byTime=first(s,"SELECT * FROM pdam_charge_event WHERE device_key=? AND event_time=? AND charging=?",key,eventTime,charging);
    if(byTime){duplicates++;continue;}
    s.storage.sql.exec("INSERT INTO pdam_charge_event(event_id,device_key,event_time,charging,source,received_at) VALUES(?,?,?,?,?,?)",eventId,key,eventTime,charging,source,now);
    accepted++;
    if(eventTime>latestTime||(eventTime===latestTime&&(charging===1)!==latestCharging)){latestTime=eventTime;latestCharging=charging===1;}
  }
  let revision=Number(first(s,"SELECT state_rev FROM pdam_device WHERE device_key=?",key)?.state_rev||0);
  if(latestTime>Number(d.charging_at||0)||latestCharging!==(Number(d.charging||0)===1)){
    const changedCharging=latestCharging!==(Number(d.charging||0)===1);
    s.storage.sql.exec("UPDATE pdam_device SET charging=?,charging_at=? WHERE device_key=?",latestCharging?1:0,latestTime,key);
    if(changedCharging){revision=bump(s);s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",revision,key);}
  }
  return ok({accepted,duplicates,charging:latestCharging,charging_at:latestTime,last_sync_at:now,state_rev:revision});
}
function connectivitySummary(s:DurableObjectState,now=Date.now(),ctx?:FleetSnapshotContext){
  const rows=ctx?ctx.deviceRows.slice(0,2001):s.storage.sql.exec<Row>("SELECT device_key,credential_hash,last_sync_at,charging FROM pdam_device ORDER BY device_key LIMIT 2001").toArray();
  const truncated=rows.length>2000,devices=rows.slice(0,2000).map(r=>{
    const screenView=ctx?ctxScreenPresenceFor(s,ctx,r,now):screenPresenceFor(s,r,now);
    const conn=ctx?ctxConnectivityFor(s,ctx,r,now):connectivityFor(s,r,now);
    return {device_key:str(r.device_key),charging:Number(r.charging||0)===1,...conn,...(screenView?{screen_presence:screenView}:{})};
  });
  return {as_of:now,threshold_ms:CONNECTIVITY_OFFLINE_MS,online:devices.filter(d=>d.online).length,offline:devices.filter(d=>!d.online).length,truncated,devices};
}
function policyExceptionSummary(s:DurableObjectState,ctx?:FleetSnapshotContext){
  const total=ctx&&!ctx.deviceTruncated?ctx.deviceRows.length:Number(first(s,"SELECT COUNT(*) AS n FROM pdam_device")?.n||0);
  const rows=s.storage.sql.exec<Row>("SELECT device_key,COUNT(*) AS n FROM pdam_policy WHERE device_key<>'' GROUP BY device_key ORDER BY device_key").toArray();
  return {total_devices:total,exception_devices:rows.length,exceptions:rows.map(r=>({device_key:str(r.device_key),count:Number(r.n)}))};
}
// ---- B2 command transport (QUEUED -> SENT -> ACKED -> EXECUTED/FAILED/...) ----
const COMMAND_TYPES=["LOCK_DEVICE","SECURITY_LOCK","RECALL_LOAN","REASSIGN_REVOKE_LOCK"];
const LOCK_COMMANDS=["LOCK_DEVICE","SECURITY_LOCK","REASSIGN_REVOKE_LOCK"];
const LOCK_LEVELS=["FULL_DO","LIMITED_OVERLAY","UNLOCKED","FAILED"];
const DEVICE_LOCK_LEVELS=["FULL_DO","LIMITED_OVERLAY","UNLOCKED"];
function commandView(row:Row){
  return {command_id:str(row.command_id),device_key:str(row.device_key),command_type:str(row.command_type),state:str(row.state),actor:str(row.actor),reason:str(row.reason),payload:JSON.parse(str(row.payload_json)||"{}"),expected_loan_session_id:str(row.expected_loan_session_id),expected_revision:Number(row.expected_revision),revision:Number(row.expected_revision),lock_mode:str(row.lock_mode),lock_level:str(row.result_lock_level),error_code:str(row.error_code),created_at:Number(row.created_at),sent_at:Number(row.sent_at),acked_at:Number(row.acked_at),executed_at:Number(row.executed_at),expires_at:Number(row.expires_at),superseded_by:str(row.superseded_by),idempotency_key:str(row.idempotency_key),result:JSON.parse(str(row.result_json)||"{}")};
}
function commandStillNeeded(s:DurableObjectState,row:Row):boolean{
  const type=str(row.command_type);
  // REASSIGN_REVOKE_LOCK is the only instruction that tells an offline old PDA
  // to drop an already server-closed but still locally held loan. Keep it until
  // execution or an explicit valid supersede.
  if(type==="REASSIGN_REVOKE_LOCK")return true;
  if(type==="RECALL_LOAN"){
    const d=device(s,str(row.device_key));
    return !!d&&str(d.session)===str(row.expected_loan_session_id)&&Number(d.loan_rev)===Number(row.expected_revision);
  }
  return false;
}
function settleDisabledPermanentLocks(s:DurableObjectState):number{
  const rows=s.storage.sql.exec<Row>("SELECT command_id,device_key,command_type,state FROM pdam_command WHERE command_type IN ('SECURITY_LOCK','LOCK_DEVICE') AND state IN ('QUEUED','SENT','ACKED') ORDER BY created_at,command_id").toArray();
  if(!rows.length)return 0;
  const keys=new Set<string>();
  for(const row of rows){
    const id=str(row.command_id),key=str(row.device_key);
    s.storage.sql.exec("UPDATE pdam_command SET state='SUPERSEDED',error_code='PERMANENT_LOCK_DISABLED' WHERE command_id=? AND state IN ('QUEUED','SENT','ACKED')",id);
    const d=device(s,key);
    auditAdmin(s,"system","permanent-lock-disabled",key,str(d?.serial),"disabled pending permanent lock command",-1,Number(d?.state_rev||0),"",{command_id:id,command_type:str(row.command_type),previous_state:str(row.state)});
    keys.add(key);
  }
  for(const key of keys)s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
  return rows.length;
}
function settleExpiredCommands(s:DurableObjectState,now=Date.now()):number{
  const disabled=settleDisabledPermanentLocks(s);
  const candidates=s.storage.sql.exec<Row>("SELECT * FROM pdam_command WHERE state IN ('QUEUED','SENT','ACKED') AND expires_at>0 AND expires_at<=? ORDER BY created_at,command_id",now).toArray();
  const rows=candidates.filter(row=>!commandStillNeeded(s,row));
  if(!rows.length)return disabled;
  const keys=new Set<string>();
  for(const row of rows){
    s.storage.sql.exec("UPDATE pdam_command SET state='EXPIRED',error_code=CASE WHEN error_code='' THEN 'COMMAND_EXPIRED' ELSE error_code END WHERE command_id=? AND state IN ('QUEUED','SENT','ACKED')",str(row.command_id));
    keys.add(str(row.device_key));
  }
  for(const key of keys)s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
  return disabled+rows.length;
}
function createCommand(s:DurableObjectState,input:{device_key:string;command_type:string;actor:string;reason?:string;expected_loan_session_id?:string;expected_revision?:number;lock_mode?:string;expires_at?:number;expires_in_ms?:number;supersede?:boolean;idempotency_key?:string;payload?:Body}):{created:boolean;command:ReturnType<typeof commandView>}{
  const now=Date.now(),key=input.device_key,type=input.command_type,idem=str(input.idempotency_key);
  if(!keyRe.test(key))throw new Error("INVALID_DEVICE_KEY");
  if(!COMMAND_TYPES.includes(type))throw new Error("INVALID_COMMAND_TYPE");
  if(idem){
    const prior=first(s,"SELECT * FROM pdam_command WHERE device_key=? AND idempotency_key=? ORDER BY created_at DESC LIMIT 1",key,idem);
    if(prior)return {created:false,command:commandView(prior)};
  }
  const commandId=crypto.randomUUID();
  if(input.supersede!==false){
    s.storage.sql.exec("UPDATE pdam_command SET state='SUPERSEDED',superseded_by=?,error_code='SUPERSEDED' WHERE device_key=? AND command_type=? AND state IN ('QUEUED','SENT','ACKED')",commandId,key,type);
  }
  const expiresAt=input.expires_at&&input.expires_at>now?Math.floor(input.expires_at):now+Math.min(Math.max(Number(input.expires_in_ms||24*60*60_000),10_000),7*24*60*60_000);
  const expectedRev=Number.isSafeInteger(Number(input.expected_revision))?Number(input.expected_revision):-1;
  s.storage.sql.exec("INSERT INTO pdam_command(command_id,device_key,command_type,state,actor,reason,payload_json,expected_loan_session_id,expected_revision,lock_mode,created_at,expires_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",commandId,key,type,"QUEUED",input.actor,str(input.reason).slice(0,500),JSON.stringify(input.payload||{}),str(input.expected_loan_session_id),expectedRev,str(input.lock_mode),now,expiresAt,idem);
  s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
  return {created:true,command:commandView(first(s,"SELECT * FROM pdam_command WHERE command_id=?",commandId)!)};
}
function ensureRecallCommand(s:DurableObjectState,d:Row,actor:string,reason:string){
  const key=str(d.device_key),session=str(d.session),rev=Number(d.loan_rev);
  if(!session)return undefined;
  const existing=first(s,"SELECT * FROM pdam_command WHERE device_key=? AND command_type='RECALL_LOAN' AND state IN ('QUEUED','SENT','ACKED') AND expected_loan_session_id=? AND expected_revision=? ORDER BY created_at DESC LIMIT 1",key,session,rev);
  if(existing)return commandView(existing);
  return createCommand(s,{device_key:key,command_type:"RECALL_LOAN",actor,reason,expected_loan_session_id:session,expected_revision:rev,lock_mode:"NONE",payload:{trigger:"condition_or_repair"},supersede:true}).command;
}
function commandIdemConflicts(s:DurableObjectState,key:string,idem:string,input:{command_type:string;reason?:string;expected_loan_session_id?:string;expected_revision?:number;lock_mode?:string;payload?:Body}):boolean{
  if(!idem)return false;
  const prior=first(s,"SELECT * FROM pdam_command WHERE device_key=? AND idempotency_key=? ORDER BY created_at DESC LIMIT 1",key,idem);
  if(!prior)return false;
  return str(prior.command_type)!==input.command_type||str(prior.reason)!==str(input.reason).slice(0,500)||str(prior.expected_loan_session_id)!==str(input.expected_loan_session_id)||Number(prior.expected_revision)!==Number(input.expected_revision??-1)||str(prior.lock_mode)!==str(input.lock_mode)||(input.payload!==undefined&&canonicalJson(JSON.parse(str(prior.payload_json)||"{}"))!==canonicalJson(input.payload));
}
function deviceCommands(s:DurableObjectState,key:string,now=Date.now(),deferNonSecurity=false){
  settleExpiredCommands(s,now);
  const security=s.storage.sql.exec<Row>("SELECT * FROM pdam_command WHERE device_key=? AND command_type='SECURITY_LOCK' AND state IN ('QUEUED','SENT','ACKED') ORDER BY created_at,command_id LIMIT 20",key).toArray();
  // Reconnect priority: (1) SECURITY_LOCK, (2) offline journal, (3) other
  // pending commands. While a security lock is still active, other commands
  // stay QUEUED and are not advanced to SENT.
  const rows=security.length?security:deferNonSecurity?[]:s.storage.sql.exec<Row>("SELECT * FROM pdam_command WHERE device_key=? AND state IN ('QUEUED','SENT','ACKED') ORDER BY created_at,command_id LIMIT 20",key).toArray();
  let changed=false;
  for(const row of rows){
    if(str(row.state)==="QUEUED"){
      s.storage.sql.exec("UPDATE pdam_command SET state='SENT',sent_at=? WHERE command_id=?",now,str(row.command_id));
      changed=true;
    }
  }
  if(changed)s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
  return rows.map(r=>commandView(first(s,"SELECT * FROM pdam_command WHERE command_id=?",str(r.command_id))!));
}
function parseObservedCondition(b:Body):{ok:true;session:string;revision:number}|{ok:false}{
  const hasSession=Object.prototype.hasOwnProperty.call(b,"observed_loan_session_id")||Object.prototype.hasOwnProperty.call(b,"current_loan_session_id");
  const rawSession=Object.prototype.hasOwnProperty.call(b,"observed_loan_session_id")?b.observed_loan_session_id:b.current_loan_session_id;
  if(!hasSession||typeof rawSession!=="string")return {ok:false};
  const rawRev=Object.prototype.hasOwnProperty.call(b,"observed_revision")?b.observed_revision:b.current_revision;
  const revision=int(rawRev);
  if(revision<0)return {ok:false};
  return {ok:true,session:rawSession,revision};
}
function commandAckAction(s:DurableObjectState,d:Row,b:Body):Result{
  const now=Date.now(),key=str(d.device_key),id=str(b.command_id);
  if(!uuidRe.test(id))return fail(400,"INVALID_COMMAND_ID");
  settleExpiredCommands(s,now);
  const row=first(s,"SELECT * FROM pdam_command WHERE command_id=? AND device_key=?",id,key);
  if(!row)return fail(404,"COMMAND_NOT_FOUND");
  const stage=str(b.stage).toUpperCase(),state=str(row.state);
  if(!["ACK","RESULT"].includes(stage))return fail(400,"INVALID_COMMAND_STAGE");
  const isSecurity=str(row.command_type)==="SECURITY_LOCK";
  const refresh=()=>commandView(first(s,"SELECT * FROM pdam_command WHERE command_id=?",id)!);
  if(state==="SUPERSEDED"&&str(row.error_code)==="PERMANENT_LOCK_DISABLED"){
    return ok({...refresh(),condition_matched:false,execute_allowed:false,duplicate:false});
  }
  if(state==="SUPERSEDED"&&str(row.error_code)==="LOAN_CLOSED"){
    return ok({...refresh(),condition_matched:false,execute_allowed:false,duplicate:true});
  }
  if(stage==="ACK"){
    if(["EXECUTED","FAILED"].includes(state))return ok({...refresh(),duplicate:true,condition_matched:state!=="FAILED",execute_allowed:false});
    if(state==="ACKED"){
      // Retry after a lost ACK response: preserve execution permission when the
      // expected loan condition still holds, but fail closed if the loan moved on.
      if(!isSecurity){
        const obs=parseObservedCondition(b);
        if(!obs.ok)return fail(400,"COMMAND_CONDITION_REQUIRED");
        if(obs.session!==str(row.expected_loan_session_id)||obs.revision!==Number(row.expected_revision)){
          s.storage.sql.exec("UPDATE pdam_command SET state='FAILED',error_code='CONDITION_MISMATCH',executed_at=?,result_lock_level='FAILED',result_json=? WHERE command_id=?",now,JSON.stringify({observed_loan_session_id:obs.session,observed_revision:obs.revision,lock_level:"FAILED"}),id);
          s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
          return ok({...refresh(),duplicate:true,condition_matched:false,execute_allowed:false});
        }
      }
      return ok({...refresh(),duplicate:true,condition_matched:true,execute_allowed:true});
    }
    if(state!=="SENT")return fail(409,"COMMAND_NOT_SENT");
    if(!isSecurity){
      const obs=parseObservedCondition(b);
      if(!obs.ok)return fail(400,"COMMAND_CONDITION_REQUIRED");
      if(obs.session!==str(row.expected_loan_session_id)||obs.revision!==Number(row.expected_revision)){
        s.storage.sql.exec("UPDATE pdam_command SET state='FAILED',error_code='CONDITION_MISMATCH',acked_at=?,executed_at=?,result_lock_level='FAILED',result_json=? WHERE command_id=?",now,now,JSON.stringify({observed_loan_session_id:obs.session,observed_revision:obs.revision,lock_level:"FAILED"}),id);
        s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
        return ok({...refresh(),condition_matched:false,execute_allowed:false,duplicate:false});
      }
    }
    s.storage.sql.exec("UPDATE pdam_command SET state='ACKED',acked_at=? WHERE command_id=?",now,id);
    s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
    return ok({...refresh(),condition_matched:true,execute_allowed:true,duplicate:false});
  }
  if(["EXECUTED","FAILED"].includes(state))return ok({...refresh(),duplicate:true,condition_matched:state!=="FAILED",execute_allowed:false});
  if(state!=="ACKED")return fail(409,"COMMAND_NOT_ACKED");
  const isLock=LOCK_COMMANDS.includes(str(row.command_type));
  if(!isSecurity){
    const expectedSession=str(row.expected_loan_session_id),expectedRevision=Number(row.expected_revision);
    const obs=parseObservedCondition(b);
    if(!obs.ok)return fail(400,"COMMAND_CONDITION_REQUIRED");
    if(obs.session!==expectedSession||obs.revision!==expectedRevision){
      s.storage.sql.exec("UPDATE pdam_command SET state='FAILED',error_code='CONDITION_MISMATCH',executed_at=?,result_lock_level='FAILED',result_json=? WHERE command_id=?",now,JSON.stringify({observed_loan_session_id:obs.session,observed_revision:obs.revision,lock_level:"FAILED"}),id);
      s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      return ok({...refresh(),condition_matched:false,execute_allowed:false,duplicate:false});
    }
  }
  const outcome=str(b.outcome??b.state).toUpperCase();
  if(!["EXECUTED","FAILED"].includes(outcome))return fail(400,"INVALID_COMMAND_OUTCOME");
  const lockLevel=str(b.lock_level??b.result_lock_level).toUpperCase();
  if(isLock&&!LOCK_LEVELS.includes(lockLevel))return fail(400,"INVALID_LOCK_LEVEL");
  if(!isLock&&lockLevel&&!["NONE",...LOCK_LEVELS].includes(lockLevel))return fail(400,"INVALID_LOCK_LEVEL");
  if(outcome==="EXECUTED"&&isLock&&lockLevel==="FAILED")return fail(409,"LOCK_LEVEL_REQUIRES_FAILED_OUTCOME");
  const finalState=(outcome==="EXECUTED"&&isLock&&lockLevel==="FAILED")?"FAILED":outcome;
  const errorCode=finalState==="FAILED"?(str(b.error_code).slice(0,120)||"EXECUTION_FAILED"):"";
  const result={...((b.result&&typeof b.result==="object"&&!Array.isArray(b.result))?b.result as Body:{}),observed_loan_session_id:str(b.observed_loan_session_id??b.current_loan_session_id),observed_revision:int(b.observed_revision??b.current_revision),lock_level:lockLevel||"NONE"};
  s.storage.sql.exec("UPDATE pdam_command SET state=?,executed_at=?,result_lock_level=?,error_code=?,result_json=? WHERE command_id=?",finalState,now,lockLevel||"NONE",errorCode,JSON.stringify(result),id);
  if(finalState==="EXECUTED"&&isLock&&DEVICE_LOCK_LEVELS.includes(lockLevel)){
    s.storage.sql.exec("INSERT INTO pdam_device_lock(device_key,lock_level,command_id,updated_at) VALUES(?,?,?,?) ON CONFLICT(device_key) DO UPDATE SET lock_level=excluded.lock_level,command_id=excluded.command_id,updated_at=excluded.updated_at",key,lockLevel,id,now);
  }
  if(finalState==="EXECUTED"&&str(row.command_type)==="RECALL_LOAN"){
    const fresh=device(s,key);
    if(fresh&&str(fresh.session)&&str(fresh.session)===str(row.expected_loan_session_id)&&Number(fresh.loan_rev)===Number(row.expected_revision)){
      // PACK8 Owner B2: Manager and Launcher MNV exit both enqueue Báo hàng 1291 picker revoke.
      const loanRev=addLoanEvent(s,fresh,true,Math.max(now,Number(fresh.borrowed_at)),str(row.reason)||"recall command executed","RECALL_LOAN",returnedByLabel("manager",str(row.actor)),false),sessionRev=Number(fresh.session_revision||0)+1,stateRev=bump(s);
      s.storage.sql.exec("UPDATE pdam_device SET last_returned_session=session,session='',employee='',full_name='',contractor='',borrowed_at=0,return_pending=0,return_requested_by='',loan_rev=?,session_revision=?,session_synced_revision=?,state_rev=? WHERE device_key=?",loanRev,sessionRev,sessionRev,stateRev,key);
      const repair=maintenanceRow(s,key);
      if(repair&&repairIntent(s,repair)&&str(repair.status)==="REQUESTED")s.storage.sql.exec("UPDATE pdam_owner_maintenance SET loan_rev=?,updated_at=? WHERE request_id=?",loanRev,now,str(repair.request_id));
    }
  }
  s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
  const finalView=refresh();
  return ok({...finalView,condition_matched:true,execute_allowed:finalState==="EXECUTED",duplicate:false,...(str(row.command_type)==="REASSIGN_REVOKE_LOCK"?{session_revoked:finalState==="EXECUTED",lock_applied:finalState==="EXECUTED"&&DEVICE_LOCK_LEVELS.includes(lockLevel)}:{})});
}
function activeMultiDeviceGrant(s:DurableObjectState,canonicalCode:string,now=Date.now()){
  return first(s,"SELECT * FROM pdam_multi_device_grant WHERE employee=? AND expires_at>?",canonicalCode.toLowerCase(),now);
}
function multiDeviceLimit(s:DurableObjectState,canonicalCode:string,now=Date.now()):number{
  const grant=activeMultiDeviceGrant(s,canonicalCode,now);
  return grant?Math.max(1,Number(grant.max_devices||1)):1;
}
function employeeDeviceLimitReached(s:DurableObjectState,key:string,canonicalCode:string,now=Date.now()):boolean{
  const limit=multiDeviceLimit(s,canonicalCode.toLowerCase(),now);
  const count=Number(first(s,"SELECT count(*) AS n FROM pdam_device WHERE lower(employee)=lower(?) AND session<>'' AND device_key<>?",canonicalCode,key)?.n||0);
  return count>=limit;
}
// ---- OfflineSessionJournal reconciliation ----
type JournalEntry={entry_id:string;sequence:number;entry_type:"EXIT"|"HANDOVER";at:number;session:string;employee_code:string;next_employee_code:string;next_session:string;otp_verified:boolean;time_trusted?:boolean;next_shift_code?:ShiftCode;hash:string};
function parseJournalEntries(raw:unknown):JournalEntry[]|string{
  if(!Array.isArray(raw)||raw.length<1||raw.length>100)return "INVALID_OFFLINE_JOURNAL";
  const out:JournalEntry[]=[];let lastSeq=-1;
  for(const item of raw){
    if(!item||typeof item!=="object"||Array.isArray(item))return "INVALID_OFFLINE_JOURNAL_ENTRY";
    const e=item as Body;
    const entry_id=str(e.entry_id),kind=str(e.entry_type??e.kind).toUpperCase();
    if(!/^[A-Za-z0-9._:-]{1,128}$/.test(entry_id))return "INVALID_OFFLINE_JOURNAL_ENTRY";
    if(kind!=="EXIT"&&kind!=="HANDOVER")return "INVALID_OFFLINE_JOURNAL_ENTRY";
    const seq=int(e.sequence),at=int(e.at),session=str(e.session),employeeCode=str(e.employee_code).trim().toLowerCase();
    const nextEmployee=kind==="HANDOVER"?str(e.next_employee_code).trim().toLowerCase():"";
    const nextSession=kind==="HANDOVER"?str(e.next_session):"";
    const otpVerified=e.otp_verified===true||str(e.auth_method).toUpperCase()==="OTP";
    const hasTimeTrusted=typeof e.time_trusted==="boolean";
    const timeTrusted=hasTimeTrusted?(e.time_trusted as boolean):undefined;
    const nextShift=e.next_shift_code!==undefined?parseShiftCode(e.next_shift_code):null;
    if(e.next_shift_code!==undefined&&!nextShift)return "INVALID_OFFLINE_JOURNAL_ENTRY";
    if(seq<0||seq>2147483647||(out.length>0&&seq<=lastSeq))return "INVALID_OFFLINE_JOURNAL_ENTRY";
    if(!employeeLookupRe.test(employeeCode))return "INVALID_OFFLINE_JOURNAL_ENTRY";
    if(kind==="HANDOVER"&&(!employeeLookupRe.test(nextEmployee)||!nextSession||!/^[A-Za-z0-9:._-]{1,128}$/.test(nextSession)))return "INVALID_OFFLINE_JOURNAL_ENTRY";
    if(!session||session.length>128||!/^[A-Za-z0-9:._-]{1,128}$/.test(session))return "INVALID_OFFLINE_JOURNAL_ENTRY";
    const atValue=at>0?at:Date.now();
    const normalized={entry_id,sequence:seq||out.length+1,entry_type:kind as "EXIT"|"HANDOVER",at:atValue,session,employee_code:employeeCode,next_employee_code:nextEmployee,next_session:nextSession,...(otpVerified?{otp_verified:true}:{}),...(hasTimeTrusted?{time_trusted:timeTrusted}:{}),...(nextShift?{next_shift_code:nextShift}:{})};
    const hash=canonicalJson(normalized);
    out.push({...normalized,otp_verified:otpVerified,hash});lastSeq=normalized.sequence;
  }
  if(new Set(out.map(e=>e.entry_id)).size!==out.length)return "INVALID_OFFLINE_JOURNAL_ENTRY";
  return out;
}
function journalTransition(s:DurableObjectState,key:string,e:JournalEntry,now:number):Body|undefined{
  const q=s.storage.sql,current=device(s,key);
  if(!current||str(current.session)!==e.session)return undefined;
  const returnedBy=e.otp_verified?returnedByLabel("otp"):"";
  // Offline journal timestamps are client-declared; never treat them as independently verified event times.
  verifyOfflineEventTime(e.at,e.time_trusted);
  const exitAt=Math.max(now,Number(current.borrowed_at));
  if(e.entry_type==="EXIT"){
    const rev=addLoanEvent(s,current,true,exitAt,"offline journal exit","OFFLINE_EXIT",returnedBy,false,false),stateRev=bump(s),sessionRev=Number(current.session_revision||0)+1;
    q.exec("UPDATE pdam_device SET last_returned_session=session,session='',employee='',full_name='',contractor='',borrowed_at=0,return_pending=0,return_requested_by='',loan_rev=?,session_revision=?,state_rev=? WHERE device_key=?",rev,sessionRev,stateRev,key);
    q.exec("UPDATE pdam_command SET state='SUPERSEDED',error_code='LOAN_CLOSED' WHERE device_key=? AND command_type='RECALL_LOAN' AND state IN ('QUEUED','SENT','ACKED')",key);
    const repair=maintenanceRow(s,key);
    if(repair&&repairIntent(s,repair)&&str(repair.status)==="REQUESTED")q.exec("UPDATE pdam_owner_maintenance SET loan_rev=?,updated_at=? WHERE request_id=?",rev,now,str(repair.request_id));
    return {entry_id:e.entry_id,entry_type:e.entry_type,sequence:e.sequence,status:"APPLIED",pending_reconciliation:false,returned:true,session:e.session,employee_code:str(current.employee)||e.employee_code,loan_rev:rev,session_revision:sessionRev,state_rev:stateRev};
  }
  const next=employee(s,e.next_employee_code)!;
  const nextSession=e.next_session;
  if(nextSession===e.session||nextSession===str(current.last_returned_session))return undefined;
  const retRev=addLoanEvent(s,current,true,exitAt,"offline journal handover","OFFLINE_HANDOVER",returnedBy,false,false);
  const nextRow={...current,session:nextSession,employee:str(next.employee_code),full_name:str(next.display_name),contractor:str(next.contractor_name),loan_rev:retRev,borrowed_at:now};
  const borrowRev=addLoanEvent(s,nextRow,false,now,"","OFFLINE_HANDOVER"),stateRev=bump(s),sessionRev=Number(current.session_revision||0)+1;
  q.exec("UPDATE pdam_device SET session=?,employee=?,full_name=?,contractor=?,borrowed_at=?,loan_rev=?,return_pending=0,return_requested_by='',session_revision=?,state_rev=? WHERE device_key=?",nextSession,str(next.employee_code),str(next.display_name),str(next.contractor_name),now,borrowRev,sessionRev,stateRev,key);
  const nextEmpCode=str(next.employee_code),nextEmpKey=nextEmpCode.toLowerCase();
  // Offline handover lacks independent event-time proof: stay PENDING_SHIFT_VERIFICATION, never mint shift from client payload.
  q.exec("INSERT OR IGNORE INTO pdam_loan_session_shift(session_id,device_key,employee_key,employee_code,business_date,business_date_source,shift_status,time_verified,continued_from_previous_day,started_at,ended_at,end_time_verified,source,created_at,updated_at) VALUES(?,?,?,?,'','UNVERIFIED','PENDING_SHIFT_VERIFICATION',0,0,0,0,0,'OFFLINE_HANDOVER',?,?)",nextSession,key,nextEmpKey,nextEmpCode,now,now);
  q.exec("UPDATE pdam_command SET state='SUPERSEDED',error_code='LOAN_CLOSED' WHERE device_key=? AND command_type='RECALL_LOAN' AND state IN ('QUEUED','SENT','ACKED')",key);
  return {entry_id:e.entry_id,entry_type:e.entry_type,sequence:e.sequence,status:"APPLIED",pending_reconciliation:false,handed_over:true,from_employee:str(current.employee)||e.employee_code,employee_code:str(next.employee_code),session:nextSession,loan_rev:borrowRev,session_revision:sessionRev,state_rev:stateRev};
}
function activeSecurityLock(s:DurableObjectState,key:string):Row|undefined{
  settleDisabledPermanentLocks(s);
  return first(s,"SELECT * FROM pdam_device_lock WHERE device_key=? AND lock_level IN ('FULL_DO','LIMITED_OVERLAY') LIMIT 1",key);
}
function offlineJournalDevice(s:DurableObjectState,d:Row,b:Body):Result{
  const key=str(d.device_key),now=Date.now();
  if(activeSecurityLock(s,key))return fail(409,"SECURITY_LOCK_PRIORITY");
  const parsed=parseJournalEntries(b.entries??b.journal);
  if(typeof parsed==="string")return fail(400,parsed);
  const entries=parsed;
  const existingRows=new Map<string,Row>();
  for(const e of entries){
    const existing=first(s,"SELECT * FROM pdam_offline_journal WHERE device_key=? AND entry_id=?",key,e.entry_id);
    if(existing&&str(existing.payload_hash)!==e.hash)return fail(409,"JOURNAL_ENTRY_CONFLICT");
    if(existing)existingRows.set(e.entry_id,existing);
  }
  // Validate the whole batch before writing anything. The outer transactionSync
  // would commit partial writes if a later journal entry failed after an insert.
  let checkSession=str(d.session),checkEmployee=str(d.employee).toLowerCase(),checkLast=str(d.last_returned_session),checkPending=false;
  for(const e of entries){
    const existing=existingRows.get(e.entry_id);
    if(existing){
      const stored=JSON.parse(str(existing.result_json)||"{}") as Body;
      if(str(existing.status)==="PENDING_RECONCILIATION"){checkPending=true;continue;}
      if(stored.returned===true||stored.already_returned===true){checkLast=str(stored.session||checkLast);checkSession="";checkEmployee="";}
      else if(stored.handed_over===true){checkSession=str(stored.session||"");checkEmployee=str(stored.employee_code||"").toLowerCase();}
      continue;
    }
    if(checkPending)continue;
    const holder=employee(s,e.employee_code),nextHolder=e.entry_type==="HANDOVER"?employee(s,e.next_employee_code):undefined;
    if(!holder||(e.entry_type==="HANDOVER"&&!nextHolder)){checkPending=true;continue;}
    if(checkSession){
      if(e.session!==checkSession||e.employee_code!==checkEmployee)return fail(409,"JOURNAL_SESSION_MISMATCH");
    }else if(e.session===checkLast){
      if(e.entry_type==="HANDOVER"){checkPending=true;}
      continue;
    }
    else return fail(409,"JOURNAL_SESSION_MISMATCH");
    if(e.entry_type==="HANDOVER"){
      if(e.next_session===e.session||e.next_session===checkLast)return fail(409,"JOURNAL_SESSION_MISMATCH");
      if(nextHolder&&employeeDeviceLimitReached(s,key,str(nextHolder.employee_code),now))return fail(409,"EMPLOYEE_LIMIT_REACHED");
      checkSession=e.next_session;checkEmployee=str(nextHolder!.employee_code).toLowerCase();
    }else{checkLast=e.session;checkSession="";checkEmployee="";}
  }
  const q=s.storage.sql;
  let session=str(d.session),employeeCode=str(d.employee).toLowerCase(),lastReturned=str(d.last_returned_session);
  let chainPending=false;
  const results:Body[]=[];
  for(const e of entries){
    const existing=existingRows.get(e.entry_id);
    if(existing){
      const stored=JSON.parse(str(existing.result_json)||"{}") as Body;
      results.push({...stored,entry_id:e.entry_id,status:str(existing.status),pending_reconciliation:Number(existing.pending_reconciliation)===1,duplicate:true});
      if(str(existing.status)==="PENDING_RECONCILIATION")chainPending=true;
      else if(stored.returned===true||stored.already_returned===true){lastReturned=str(stored.session||lastReturned);session="";employeeCode="";}
      else if(stored.handed_over===true){session=str(stored.session??"");employeeCode=str(stored.employee_code??"").toLowerCase();}
      continue;
    }
    const pending=(reason:string)=>({entry_id:e.entry_id,entry_type:e.entry_type,sequence:e.sequence,status:"PENDING_RECONCILIATION",pending_reconciliation:true,reason,employee_code:e.employee_code});
    const insertRow=(status:string,pendingFlag:boolean,result:Body)=>q.exec("INSERT INTO pdam_offline_journal(device_key,entry_id,sequence,entry_type,at,session,employee_code,next_employee_code,next_session,status,pending_reconciliation,payload_hash,result_json,received_at,applied_at,resolved_at,resolved_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,'')",key,e.entry_id,e.sequence,e.entry_type,e.at,e.session,e.employee_code,e.next_employee_code,e.next_session,status,pendingFlag?1:0,e.hash,JSON.stringify(result),now,status==="APPLIED"?now:0);
    if(chainPending){
      const result=pending("chained_after_pending");insertRow("PENDING_RECONCILIATION",true,result);results.push(result);continue;
    }
    const holder=employee(s,e.employee_code);
    if(!holder){chainPending=true;const result=pending("MNV_NOT_IN_CACHE");insertRow("PENDING_RECONCILIATION",true,result);results.push(result);continue;}
    const nextHolder=e.entry_type==="HANDOVER"?employee(s,e.next_employee_code):undefined;
    if(e.entry_type==="HANDOVER"&&!nextHolder){
      chainPending=true;const result=pending("MNV_NOT_IN_CACHE");insertRow("PENDING_RECONCILIATION",true,result);results.push(result);continue;
    }
    if(session){
      if(e.session!==session||e.employee_code!==employeeCode)throw new RollbackResult(fail(409,"JOURNAL_SESSION_MISMATCH"));
    }else if(e.session===lastReturned){
      if(e.entry_type==="HANDOVER"){
        chainPending=true;
        const result=pending("SESSION_ALREADY_CLOSED");
        insertRow("PENDING_RECONCILIATION",true,result);results.push(result);continue;
      }
      const result={entry_id:e.entry_id,entry_type:e.entry_type,sequence:e.sequence,status:"APPLIED",pending_reconciliation:false,already_returned:true,session:e.session};
      insertRow("APPLIED",false,result);results.push(result);continue;
    }else throw new RollbackResult(fail(409,"JOURNAL_SESSION_MISMATCH"));
    if(e.entry_type==="HANDOVER"&&nextHolder&&employeeDeviceLimitReached(s,key,str(nextHolder.employee_code),now))throw new RollbackResult(fail(409,"EMPLOYEE_LIMIT_REACHED"));
    const transition=journalTransition(s,key,e,now);
    if(!transition)throw new RollbackResult(fail(409,"JOURNAL_SESSION_MISMATCH"));
    const result:Body={...transition,employee_code:str(transition.employee_code??e.employee_code)};
    insertRow("APPLIED",false,result);results.push(result);
    if(result.returned){lastReturned=str(result.session||lastReturned);session="";employeeCode="";}
    else{session=str(result.session||"");employeeCode=str(result.employee_code||"").toLowerCase();}
  }
  return ok({device_key:key,entries:results,applied_count:results.filter(r=>r.status==="APPLIED"&&r.duplicate!==true&&r.already_returned!==true).length,pending_count:results.filter(r=>r.pending_reconciliation===true).length});
}
function offlineJournalList(s:DurableObjectState,key:string,pendingOnly=false){return s.storage.sql.exec<Row>("SELECT * FROM pdam_offline_journal WHERE (?='' OR device_key=?) AND (?=0 OR pending_reconciliation=1) ORDER BY received_at,sequence,entry_id LIMIT 500",key,key,pendingOnly?1:0).toArray().map(r=>({device_key:str(r.device_key),entry_id:str(r.entry_id),sequence:Number(r.sequence),entry_type:str(r.entry_type),at:Number(r.at),session:str(r.session),employee_code:str(r.employee_code),next_employee_code:str(r.next_employee_code),next_session:str(r.next_session),status:str(r.status),pending_reconciliation:Number(r.pending_reconciliation)===1,result:JSON.parse(str(r.result_json)||"{}"),received_at:Number(r.received_at),applied_at:Number(r.applied_at),resolved_at:Number(r.resolved_at),resolved_by:str(r.resolved_by)}));}
function resolvePendingJournal(s:DurableObjectState,d:Row,actor:string,onlyEntry=""):Result{
  const key=str(d.device_key),now=Date.now();
  if(activeSecurityLock(s,key))return fail(409,"SECURITY_LOCK_PRIORITY");
  const rows=s.storage.sql.exec<Row>("SELECT * FROM pdam_offline_journal WHERE device_key=? AND pending_reconciliation=1 AND (?='' OR entry_id=?) ORDER BY received_at,sequence,entry_id",key,onlyEntry,onlyEntry).toArray();
  const resolved:Body[]=[],remaining:Body[]=[];
  for(const row of rows){
    const fresh=device(s,key);
    if(!fresh){return fail(404,"PDA_NOT_REGISTERED");}
    const type=str(row.entry_type),entry:JournalEntry={entry_id:str(row.entry_id),sequence:Number(row.sequence),entry_type:type as "EXIT"|"HANDOVER",at:Number(row.at),session:str(row.session),employee_code:str(row.employee_code),next_employee_code:str(row.next_employee_code),next_session:str(row.next_session),otp_verified:false,hash:str(row.payload_hash)};
    const holder=employee(s,entry.employee_code),next=entry.entry_type==="HANDOVER"?employee(s,entry.next_employee_code):undefined;
    if(!holder||(entry.entry_type==="HANDOVER"&&!next)){remaining.push({entry_id:entry.entry_id,status:"PENDING_RECONCILIATION",reason:"MNV_NOT_IN_CACHE"});continue;}
    if(str(fresh.session)!==entry.session||str(fresh.employee).toLowerCase()!==str(holder.employee_code).toLowerCase()){remaining.push({entry_id:entry.entry_id,status:"PENDING_RECONCILIATION",reason:"SESSION_STILL_MISMATCH"});continue;}
    if(entry.entry_type==="HANDOVER"&&next&&employeeDeviceLimitReached(s,key,str(next.employee_code),now)){remaining.push({entry_id:entry.entry_id,status:"PENDING_RECONCILIATION",reason:"EMPLOYEE_LIMIT_REACHED"});continue;}
    const transition=journalTransition(s,key,entry,now);
    if(!transition){remaining.push({entry_id:entry.entry_id,status:"PENDING_RECONCILIATION",reason:"SESSION_STILL_MISMATCH"});continue;}
    s.storage.sql.exec("UPDATE pdam_offline_journal SET status='APPLIED',pending_reconciliation=0,result_json=?,resolved_at=?,resolved_by=? WHERE device_key=? AND entry_id=?",JSON.stringify(transition),now,actor,key,entry.entry_id);
    resolved.push(transition);
  }
  return ok({device_key:key,resolved,remaining,pending_count:remaining.length});
}
function maxSeq(s:DurableObjectState):number{
  return Number(meta(s).event_seq);
}
function returnedByLabel(kind:"manager"|"otp"|"none",actor=""):string{
  if(kind==="manager"){const a=actor.trim();return a?`${a} kích Launcher`:"";}
  if(kind==="otp")return "Picker nhập OTP";
  return "";
}
function addLoanEvent(s:DurableObjectState,d:Row,returned:boolean,at:number,reason="",eventType="",returnedBy="",skipPickerRevoke=false,endTimeVerified=true){
  const revision=Number(d.loan_rev)+1;
  const event_id=crypto.randomUUID();
  const safeReturnedBy=returned?returnedBy.trim().slice(0,120):"";
  const payload={id:event_id,device:str(d.device_key),revision,session:str(d.session),
    employee:str(d.employee),name:str(d.full_name),contractor:str(d.contractor),at,returned,...(reason?{reason}:{}),...(eventType?{event_type:eventType}:{}),...(safeReturnedBy?{returned_by:safeReturnedBy}:{})};
  s.storage.sql.exec("UPDATE pdam_meta SET event_seq=event_seq+1 WHERE id=1");
  s.storage.sql.exec("INSERT INTO pdam_events(seq,event_id,device_key,loan_rev,payload) VALUES(?,?,?,?,?)",
    maxSeq(s),event_id,str(d.device_key),revision,JSON.stringify(payload));
  if(returned){
    // L11: Only operational Manager RECALL_LOAN (skipPickerRevoke=true) leaves Báo hàng 1291 logged in.
    if(!skipPickerRevoke)enqueuePickerRevoke(s,d,at,reason||eventType||"loan ended",eventType==="OFFLINE_EXIT"?true:true);
    closeSessionShiftRecord(s,str(d.session),at,endTimeVerified,str(d.device_key),str(d.employee));
    s.storage.sql.exec("UPDATE pdam_history_archive SET returned_at=?,broken=?,revision=?,returned_by=? WHERE session=? AND device_key=?",at,broken(s,str(d.device_key))?1:0,maxSeq(s),safeReturnedBy,str(d.session),str(d.device_key));
  }else{
    s.storage.sql.exec("INSERT INTO pdam_history_archive(session,device_key,serial,employee,name,contractor,borrowed_at,returned_at,broken,revision,returned_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)",str(d.session),str(d.device_key),str(d.serial),str(d.employee),str(d.full_name),str(d.contractor),at,null,broken(s,str(d.device_key))?1:0,maxSeq(s),"");
  }
  // The current device/session row is authoritative; history is a bounded
  // convenience for Managers and cannot block an operational session.
  const cutoff=maxSeq(s)-MAX_PENDING_EVENTS;
  if(cutoff>0)s.storage.sql.exec("DELETE FROM pdam_events WHERE seq<=?",cutoff);
  return revision;
}
function closeLoanImmediatelyOnServer(
  s:DurableObjectState,
  d:Row,
  actor:string,
  reason:string,
  eventType:string,
  skipPickerRevoke:boolean,
  requestId:string,
  assetRule:string
):{loanRev:number;sessionRev:number;stateRev:number;closedSession:string;closedEmployee:string}{
  const q=s.storage.sql, key=str(d.device_key), now=Date.now();
  const closedSession=str(d.session), closedEmployee=str(d.employee);
  const loanRev=addLoanEvent(s,d,true,Math.max(now,Number(d.borrowed_at)),reason,eventType,returnedByLabel("manager",actor),skipPickerRevoke);
  const sessionRev=Number(d.session_revision||0)+1;
  const stateRev=bump(s);
  q.exec("UPDATE pdam_device SET last_returned_session=session,session='',employee='',full_name='',contractor='',borrowed_at=0,return_pending=0,return_requested_by='',loan_rev=?,session_revision=?,state_rev=? WHERE device_key=?",loanRev,sessionRev,stateRev,key);
  q.exec("UPDATE pdam_command SET state='SUPERSEDED',error_code='LOAN_CLOSED' WHERE device_key=? AND command_type='RECALL_LOAN' AND state IN ('QUEUED','SENT','ACKED') AND (expected_loan_session_id='' OR expected_loan_session_id=?)",key,closedSession);
  const repair=maintenanceRow(s,key);
  if(repair&&repairIntent(s,repair)&&str(repair.status)==="REQUESTED"){
    q.exec("UPDATE pdam_owner_maintenance SET loan_rev=?,updated_at=? WHERE request_id=?",loanRev,now,str(repair.request_id));
  }
  const existingAsset=first(s,"SELECT serial,recall_state FROM pdam_asset WHERE device_key=? OR serial=?",key,str(d.serial));
  if(existingAsset){
    const c=condition(s,key).condition_state;
    const nextAssetState=activeMaintenance(s,key)?"SENT_FOR_REPAIR":c==="DAMAGED"?"DAMAGED_AT_DC":"AVAILABLE";
    const nextRecallState=["RECALL_PENDING","RECALL_ACK"].includes(str(existingAsset.recall_state))?"RECALLED":str(existingAsset.recall_state)||"IDLE";
    writeCanonicalAsset(s,{serial:str(existingAsset.serial),device_key:key,asset_state:nextAssetState,physical_state:c,employee_code:"",loan_session_id:"",recall_state:nextRecallState,request_id:requestId,actor,rule:assetRule});
  }
  return {loanRev,sessionRev,stateRev,closedSession,closedEmployee};
}
const PICKER_REVOKE_STATUSES=new Set(["PENDING","DO_REVOKED","FENCE_PENDING","COMPLETED","NO_ACTIVE_SESSION","SKIPPED_NEWER_SESSION","NO_VERIFIED_BINDING","AMBIGUOUS_IDENTITY","FAILED_RETRYABLE","FAILED_PERMANENT"]);
const SHA256_K=new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
function sha256Sync(input:string):string{
  const bytes=new TextEncoder().encode(input);
  const bitLen=bytes.length*8;
  const paddedLen=((bytes.length+9+63)>>6)<<6;
  const buf=new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length]=0x80;
  const view=new DataView(buf.buffer);
  view.setUint32(paddedLen-8,Math.floor(bitLen/0x100000000),false);
  view.setUint32(paddedLen-4,bitLen>>>0,false);
  let h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
  const w=new Uint32Array(64);
  for(let o=0;o<paddedLen;o+=64){
    for(let i=0;i<16;i++)w[i]=view.getUint32(o+i*4,false);
    for(let i=16;i<64;i++){
      const s0=((w[i-15]>>>7)|(w[i-15]<<25))^((w[i-15]>>>18)|(w[i-15]<<14))^(w[i-15]>>>3);
      const s1=((w[i-2]>>>17)|(w[i-2]<<15))^((w[i-2]>>>19)|(w[i-2]<<13))^(w[i-2]>>>10);
      w[i]=(w[i-16]+s0+w[i-7]+s1)>>>0;
    }
    let a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,h=h7;
    for(let i=0;i<64;i++){
      const S1=((e>>>6)|(e<<26))^((e>>>11)|(e<<21))^((e>>>25)|(e<<7));
      const ch=(e&f)^((~e)&g);
      const t1=(h+S1+ch+SHA256_K[i]+w[i])>>>0;
      const S0=((a>>>2)|(a<<30))^((a>>>13)|(a<<19))^((a>>>22)|(a<<10));
      const maj=(a&b)^(a&c)^(b&c);
      const t2=(S0+maj)>>>0;
      h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0;
    }
    h0=(h0+a)>>>0;h1=(h1+b)>>>0;h2=(h2+c)>>>0;h3=(h3+d)>>>0;h4=(h4+e)>>>0;h5=(h5+f)>>>0;h6=(h6+g)>>>0;h7=(h7+h)>>>0;
  }
  return [h0,h1,h2,h3,h4,h5,h6,h7].map(v=>v.toString(16).padStart(8,"0")).join("");
}
function normalizeEmployeeCodeString(raw:unknown):string{
  // Preserve MNV strictly as string (never numeric cast, so leading zeros stay intact).
  return typeof raw==="string"?raw.trim():"";
}
function resolveUniquePickerIdentity(s:DurableObjectState,rawCode:unknown):{kind:"UNIQUE";user:Row}|{kind:"AMBIGUOUS_IDENTITY"}|{kind:"NOT_FOUND"}|{kind:"NOT_PICKER"}{
  const code=normalizeEmployeeCodeString(rawCode);
  if(!code)return {kind:"NOT_FOUND"};
  let rows:Row[];
  try{
    rows=s.storage.sql.exec<Row>(
      `SELECT * FROM users
        WHERE status='ACTIVE' AND (lower(trim(employee_code))=lower(?) OR lower(trim(user_id))=lower(?))
        LIMIT 2`,
      code,code,
    ).toArray();
  }catch{return {kind:"NOT_FOUND"};}
  if(rows.length>1)return {kind:"AMBIGUOUS_IDENTITY"};
  if(rows.length===0)return {kind:"NOT_FOUND"};
  const u=rows[0];
  const role=str(u.role),override=str(u.role_override);
  if(role!=="PICKER"||(override&&override!=="PICKER")||!str(u.user_id)||!str(u.firebase_uid))return {kind:"NOT_PICKER"};
  return {kind:"UNIQUE",user:u};
}
function pickerRevokeIdempotencyKey(loanSessionId:string,userId:string,androidDeviceId:string,androidGeneration:number):string{
  return "pdam-exit:v1:"+sha256Sync(`${loanSessionId}|${userId}|${androidDeviceId}|${androidGeneration}`);
}
function recordLoanSessionBinding(s:DurableObjectState,input:{loan_session_id:string;device_key:string;employee_code:string;user_id:string;firebase_uid:string;android_session_device_id:string;android_session_generation:number;now?:number}):void{
  const now=input.now??Date.now();
  s.storage.sql.exec(
    "INSERT INTO pdam_loan_session_binding(loan_session_id,device_key,employee_code,user_id,firebase_uid,android_session_device_id,android_session_generation,bound_at,verified) VALUES(?,?,?,?,?,?,?,?,1) ON CONFLICT(loan_session_id) DO UPDATE SET device_key=excluded.device_key,employee_code=excluded.employee_code,user_id=excluded.user_id,firebase_uid=excluded.firebase_uid,android_session_device_id=excluded.android_session_device_id,android_session_generation=excluded.android_session_generation,bound_at=excluded.bound_at,verified=1",
    input.loan_session_id,input.device_key,normalizeEmployeeCodeString(input.employee_code),input.user_id,input.firebase_uid,input.android_session_device_id,input.android_session_generation,now,
  );
}
function bindDeviceLoanSession(s:DurableObjectState,d:Row,b:Body):Result{
  const key=str(d.device_key),activeSession=str(d.session),employeeCode=normalizeEmployeeCodeString(d.employee);
  const loanSessionId=str(b.loan_session_id)||activeSession;
  if(!activeSession||!loanSessionId||loanSessionId!==activeSession)return fail(409,"LOAN_SESSION_NOT_ACTIVE");
  const androidDevId=str(b.android_session_device_id).trim();
  const androidGen=int(b.android_session_generation);
  if(!androidDevId||androidDevId.length>128||androidGen<1)return fail(400,"INVALID_SESSION_BINDING");
  const resolved=resolveUniquePickerIdentity(s,employeeCode);
  if(resolved.kind==="AMBIGUOUS_IDENTITY")return {status:409,body:{error:"AMBIGUOUS_IDENTITY",error_code:"AMBIGUOUS_IDENTITY"}};
  if(resolved.kind!=="UNIQUE")return fail(403,"PICKER_IDENTITY_NOT_FOUND");
  const u=resolved.user;
  if(Number(u.android_session_generation||0)!==androidGen||str(u.android_session_device_id)!==androidDevId){
    return {status:409,body:{error:"SESSION_BINDING_MISMATCH",error_code:"SESSION_BINDING_MISMATCH"}};
  }
  const now=Date.now();
  recordLoanSessionBinding(s,{loan_session_id:loanSessionId,device_key:key,employee_code:employeeCode,user_id:str(u.user_id),firebase_uid:str(u.firebase_uid),android_session_device_id:androidDevId,android_session_generation:androidGen,now});
  return ok({bound:true,loan_session_id:loanSessionId,device_key:key,employee_code:employeeCode,user_id:str(u.user_id),firebase_uid:str(u.firebase_uid),android_session_device_id:androidDevId,android_session_generation:androidGen,bound_at:now});
}
function enqueuePickerRevoke(s:DurableObjectState,d:Row,endedAt:number,reason:string,_trusted=true):void{
  if(Number(first(s,"SELECT enabled FROM pdam_picker_revoke_config WHERE id=1")?.enabled??1)!==1)return;
  const session=str(d.session),employeeCode=normalizeEmployeeCodeString(d.employee),deviceKey=str(d.device_key);
  if(!session||!employeeCode)return;
  const resolved=resolveUniquePickerIdentity(s,employeeCode);
  if(resolved.kind==="AMBIGUOUS_IDENTITY"){
    const idem="pdam-exit:v1:"+sha256Sync(`ambiguous|${session}|${employeeCode}`);
    s.storage.sql.exec("INSERT OR IGNORE INTO pdam_picker_revoke_outbox(outbox_id,idempotency_key,loan_session_id,employee_code,device_key,launcher_revoked,loan_ended_at,trusted,reason,status,created_at,last_error) VALUES(?,?,?,?,?,1,?,0,?,'AMBIGUOUS_IDENTITY',?,?)",crypto.randomUUID(),idem,session,employeeCode,deviceKey,endedAt,reason,endedAt,"AMBIGUOUS_IDENTITY");
    return;
  }
  const binding=first(s,"SELECT * FROM pdam_loan_session_binding WHERE loan_session_id=? AND device_key=? AND verified=1",session,deviceKey);
  const boundUserId=str(binding?.user_id),boundUid=str(binding?.firebase_uid),boundDevId=str(binding?.android_session_device_id),boundGen=Number(binding?.android_session_generation||0);
  if(!binding||!boundUserId||!boundUid||!boundDevId||boundGen<1){
    const idem="pdam-exit:v1:"+sha256Sync(`unverified|${session}|${employeeCode}`);
    s.storage.sql.exec("INSERT OR IGNORE INTO pdam_picker_revoke_outbox(outbox_id,idempotency_key,loan_session_id,employee_code,device_key,launcher_revoked,loan_ended_at,trusted,reason,status,created_at,last_error) VALUES(?,?,?,?,?,1,?,0,?,'NO_VERIFIED_BINDING',?,?)",crypto.randomUUID(),idem,session,employeeCode,deviceKey,endedAt,reason,endedAt,"NO_VERIFIED_BINDING");
    return;
  }
  const idempotencyKey=pickerRevokeIdempotencyKey(session,boundUserId,boundDevId,boundGen);
  s.storage.sql.exec(
    "INSERT OR IGNORE INTO pdam_picker_revoke_outbox(outbox_id,idempotency_key,loan_session_id,employee_code,device_key,user_id,firebase_uid,android_session_device_id,android_session_generation,launcher_revoked,loan_ended_at,trusted,reason,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,1,?,1,?,'PENDING',?)",
    crypto.randomUUID(),idempotencyKey,session,employeeCode,deviceKey,boundUserId,boundUid,boundDevId,boundGen,endedAt,reason,endedAt,
  );
}
function dispatchPickerRevokes(s:DurableObjectState,limit=50,options:Body={}){
  const action=str(options.action).trim().toLowerCase();
  if(action==="list"){
    const rows=s.storage.sql.exec<Row>("SELECT * FROM pdam_picker_revoke_outbox ORDER BY created_at DESC,outbox_id DESC LIMIT ?",limit).toArray();
    return {items:rows.map(r=>({outbox_id:str(r.outbox_id),idempotency_key:str(r.idempotency_key),loan_session_id:str(r.loan_session_id),employee_code:str(r.employee_code),device_key:str(r.device_key),user_id:str(r.user_id),firebase_uid:str(r.firebase_uid),android_session_device_id:str(r.android_session_device_id),android_session_generation:Number(r.android_session_generation||0),revoked_generation:Number(r.revoked_generation||0),status:str(r.status),attempts:Number(r.attempts||0),last_error:str(r.last_error),created_at:Number(r.created_at||0),dispatched_at:Number(r.dispatched_at||0)}))};
  }
  if(action==="fence-ack"){
    const outboxId=str(options.outbox_id),outcome=str(options.outcome||"COMPLETED").trim().toUpperCase();
    const row=first(s,"SELECT * FROM pdam_picker_revoke_outbox WHERE outbox_id=?",outboxId);
    if(!row)return {updated:false,error:"OUTBOX_NOT_FOUND"};
    if(!["COMPLETED","FAILED_RETRYABLE","FAILED_PERMANENT"].includes(outcome))return {updated:false,error:"INVALID_OUTBOX_STATUS"};
    if(!["DO_REVOKED","FENCE_PENDING","FAILED_RETRYABLE"].includes(str(row.status)))return {updated:false,status:str(row.status)};
    s.storage.sql.exec("UPDATE pdam_picker_revoke_outbox SET status=?,last_error=?,dispatched_at=? WHERE outbox_id=?",outcome,outcome==="COMPLETED"?"":str(options.error||outcome),Date.now(),outboxId);
    return {updated:true,outbox_id:outboxId,status:outcome,idempotency_key:str(row.idempotency_key)};
  }
  const fenceDeferred=options.fence_deferred===true;
  const nowMs=typeof options.now_ms==="number"&&Number.isFinite(options.now_ms)?Math.trunc(options.now_ms):Date.now();
  const respectBackoff=options.respect_backoff===true;
  const rows=respectBackoff
    ?s.storage.sql.exec<Row>("SELECT * FROM pdam_picker_revoke_outbox WHERE status IN ('PENDING','FAILED_RETRYABLE') AND (next_attempt_at=0 OR next_attempt_at<=?) ORDER BY CASE WHEN next_attempt_at>0 THEN next_attempt_at ELSE created_at END,created_at,outbox_id LIMIT ?",nowMs,limit).toArray()
    :s.storage.sql.exec<Row>("SELECT * FROM pdam_picker_revoke_outbox WHERE status IN ('PENDING','FAILED_RETRYABLE') ORDER BY created_at,outbox_id LIMIT ?",limit).toArray();
  const results:Body[]=[];
  const mark=(id:string,deviceKey:string,status:string,err:string,extra?:{revoked_generation?:number;dispatched_at?:number;next_attempt_at?:number})=>{
    if(!PICKER_REVOKE_STATUSES.has(status))throw new Error("INVALID_OUTBOX_STATUS");
    s.storage.sql.exec(
      "UPDATE pdam_picker_revoke_outbox SET status=?,last_error=?,attempts=attempts+1,revoked_generation=COALESCE(?,revoked_generation),dispatched_at=COALESCE(?,dispatched_at),next_attempt_at=COALESCE(?,next_attempt_at) WHERE outbox_id=?",
      status,err,extra?.revoked_generation??null,extra?.dispatched_at??null,extra?.next_attempt_at??null,id,
    );
    if(keyRe.test(deviceKey))s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),deviceKey);
  };
  const MAX_PICKER_REVOKE_ATTEMPTS=10;
  for(const row of rows){
    const outboxId=str(row.outbox_id),idemKey=str(row.idempotency_key),rowDeviceKey=str(row.device_key);
    if(str(row.status)==="FAILED_RETRYABLE"&&Number(row.attempts||0)>=MAX_PICKER_REVOKE_ATTEMPTS){
      mark(outboxId,rowDeviceKey,"FAILED_PERMANENT","MAX_RETRIES_EXCEEDED",{next_attempt_at:0});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"FAILED_PERMANENT",reason:"MAX_RETRIES_EXCEEDED"});
      continue;
    }
    const boundUserId=str(row.user_id),boundUid=str(row.firebase_uid),boundDevId=str(row.android_session_device_id),boundGen=Number(row.android_session_generation||0);
    // 1. Original Launcher loan session must be validly revoked.
    const dev=device(s,rowDeviceKey);
    if(Number(row.launcher_revoked)!==1||(dev&&str(dev.session)===str(row.loan_session_id))){
      mark(outboxId,rowDeviceKey,"FAILED_PERMANENT","LAUNCHER_SESSION_STILL_ACTIVE",{next_attempt_at:0});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"FAILED_PERMANENT",reason:"LAUNCHER_SESSION_STILL_ACTIVE"});
      continue;
    }
    // 1b. Guard reborrow on same device/employee even if android_session_generation has not bumped yet,
    // and guard against any newer verified binding for the same Picker + Android device.
    const activeNewerLoanOnDevice=Boolean(dev&&str(dev.session)&&str(dev.session)!==str(row.loan_session_id)&&normalizeEmployeeCodeString(dev.employee)===normalizeEmployeeCodeString(row.employee_code));
    const newerBinding=boundUserId&&boundDevId?first(
      s,
      "SELECT loan_session_id FROM pdam_loan_session_binding WHERE user_id=? AND android_session_device_id=? AND verified=1 AND loan_session_id<>? AND bound_at>=? LIMIT 1",
      boundUserId,boundDevId,str(row.loan_session_id),Number(row.loan_ended_at||0),
    ):undefined;
    if(activeNewerLoanOnDevice||newerBinding){
      mark(outboxId,rowDeviceKey,"SKIPPED_NEWER_SESSION","ACTIVE_NEWER_LOAN_SESSION",{next_attempt_at:0});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"SKIPPED_NEWER_SESSION",reason:"ACTIVE_NEWER_LOAN_SESSION"});
      continue;
    }
    // 2. Verified Session Binding tuple is mandatory; never fall back to MNV or force_current.
    if(!boundUserId||!boundUid||!boundDevId||boundGen<1){
      mark(outboxId,rowDeviceKey,"NO_VERIFIED_BINDING","NO_VERIFIED_BINDING",{next_attempt_at:0});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"NO_VERIFIED_BINDING"});
      continue;
    }
    // 3. Guard against ambiguous Picker identity (never LIMIT 1).
    const identity=resolveUniquePickerIdentity(s,str(row.employee_code));
    if(identity.kind==="AMBIGUOUS_IDENTITY"){
      mark(outboxId,rowDeviceKey,"AMBIGUOUS_IDENTITY","AMBIGUOUS_IDENTITY",{next_attempt_at:0});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"AMBIGUOUS_IDENTITY"});
      continue;
    }
    // 4. Simultaneous 4-field binding check: user_id, firebase_uid, android_session_generation, android_session_device_id.
    const user=first(s,"SELECT user_id,firebase_uid,status,role,role_override,android_session_generation,android_session_device_id FROM users WHERE user_id=? AND firebase_uid=?",boundUserId,boundUid);
    if(!user){
      mark(outboxId,rowDeviceKey,"NO_ACTIVE_SESSION","USER_NOT_FOUND",{next_attempt_at:0});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"NO_ACTIVE_SESSION"});
      continue;
    }
    const role=str(user.role),override=str(user.role_override);
    if(str(user.status)!=="ACTIVE"||role!=="PICKER"||(override&&override!=="PICKER")){
      mark(outboxId,rowDeviceKey,"FAILED_PERMANENT","PICKER_NOT_ACTIVE",{next_attempt_at:0});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"FAILED_PERMANENT",reason:"PICKER_NOT_ACTIVE"});
      continue;
    }
    const currentGen=Number(user.android_session_generation||0),currentDevId=str(user.android_session_device_id);
    if(!currentDevId||currentGen<1){
      mark(outboxId,rowDeviceKey,"NO_ACTIVE_SESSION","NO_ACTIVE_ANDROID_SESSION",{next_attempt_at:0});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"NO_ACTIVE_SESSION"});
      continue;
    }
    if(currentGen!==boundGen||currentDevId!==boundDevId){
      // Never revoke a newer session or another PDA (e.g. PDA B) regardless of offline clock!
      mark(outboxId,rowDeviceKey,"SKIPPED_NEWER_SESSION","SESSION_BINDING_MISMATCH",{next_attempt_at:0});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"SKIPPED_NEWER_SESSION"});
      continue;
    }
    // 5. Strict CAS revocation on the exact bound 4-tuple using Cloudflare DO-safe UPDATE ... RETURNING.
    let revokedGen=boundGen+1;
    try{
      const updated=s.storage.sql.exec<Row>(
        "UPDATE users SET android_session_generation=android_session_generation+1,android_session_device_id=NULL,android_session_started_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND firebase_uid=? AND android_session_generation=? AND android_session_device_id=? RETURNING android_session_generation",
        boundUserId,boundUid,boundGen,boundDevId,
      ).toArray();
      if(updated.length!==1){
        mark(outboxId,rowDeviceKey,"SKIPPED_NEWER_SESSION","SESSION_FENCE_CHANGED",{next_attempt_at:0});
        results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"SKIPPED_NEWER_SESSION"});
        continue;
      }
      revokedGen=Number(updated[0]?.android_session_generation||boundGen+1);
      try{s.storage.sql.exec("UPDATE fcm_devices SET enabled=0,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND platform='ANDROID'",boundUserId);}catch{/* optional table */}
      try{s.storage.sql.exec("DELETE FROM presence_sessions WHERE user_id=? AND client_type='ANDROID'",boundUserId);}catch{/* optional table */}
    }catch{
      const nextRetryAt=nowMs+pickerRevokeBackoffMs(Number(row.attempts||0)+1);
      mark(outboxId,rowDeviceKey,"FAILED_RETRYABLE","SESSION_REVOKE_ERROR",{next_attempt_at:nextRetryAt});
      results.push({outbox_id:outboxId,idempotency_key:idemKey,status:"FAILED_RETRYABLE",next_attempt_at:nextRetryAt});
      continue;
    }
    // Transition DO_REVOKED -> FENCE_PENDING (if deferred) or COMPLETED.
    mark(outboxId,rowDeviceKey,"DO_REVOKED","",{revoked_generation:revokedGen,dispatched_at:nowMs,next_attempt_at:fenceDeferred?nowMs:0});
    const finalStatus=fenceDeferred?"FENCE_PENDING":"COMPLETED";
    s.storage.sql.exec("UPDATE pdam_picker_revoke_outbox SET status=? WHERE outbox_id=?",finalStatus,outboxId);
    results.push({outbox_id:outboxId,idempotency_key:idemKey,device_key:rowDeviceKey,status:finalStatus,generation:boundGen,revoked_generation:revokedGen,user_id:boundUserId,firebase_uid:boundUid,android_session_device_id:boundDevId});
  }
  return {processed:rows.length,results};
}
const MAX_PICKER_REVOKE_ATTEMPTS=10;
export type PickerRevokeRuntimeHooks={
  publishFence?:(input:{user_id:string;firebase_uid:string;revoked_generation:number;kicked_at_ms:number;issued_by_user_id:string;issued_by_agent_instance_id:string})=>Promise<void>;
  closeAndroidRealtime?:(userId:string,revokedSessionGeneration:number)=>Promise<void>;
  scheduleAlarm?:()=>Promise<void>;
  now?:()=>number;
  jitterMs?:(attempt:number)=>number;
};
function pickerRevokeBackoffMs(attempt:number,jitterFn?:(attempt:number)=>number):number{
  const base=Math.min(15*60_000,5_000*Math.pow(2,Math.max(0,attempt-1)));
  const rawJitter=jitterFn?jitterFn(attempt):Math.floor(Math.random()*1500);
  const jitter=Math.max(0,Math.min(2000,Math.trunc(Number.isFinite(rawJitter)?rawJitter:0)));
  return base+jitter;
}
function hasOutboxTable(s:DurableObjectState):boolean{
  try{return Boolean(first(s,"SELECT name FROM sqlite_master WHERE type='table' AND name='pdam_picker_revoke_outbox'"));}
  catch{return false;}
}
export function nextPickerRevokeAlarmMs(s:DurableObjectState):number|null{
  if(!hasOutboxTable(s))return null;
  const row=first(s,"SELECT MIN(CASE WHEN next_attempt_at>0 THEN next_attempt_at ELSE created_at END) AS next_at FROM pdam_picker_revoke_outbox WHERE status IN ('PENDING','FENCE_PENDING','FAILED_RETRYABLE')");
  const nextAt=Number(row?.next_at||0);
  return Number.isFinite(nextAt)&&nextAt>0?nextAt:null;
}
function hasDuePickerRevokeWork(s:DurableObjectState,nowMs:number):boolean{
  if(!hasOutboxTable(s))return false;
  return Boolean(first(s,"SELECT 1 FROM pdam_picker_revoke_outbox WHERE status IN ('PENDING','FENCE_PENDING','FAILED_RETRYABLE') AND (next_attempt_at=0 OR next_attempt_at<=?) LIMIT 1",nowMs));
}
export async function processDuePickerRevokes(s:DurableObjectState,hooks:PickerRevokeRuntimeHooks={},limit=10):Promise<{processed:number;fence_completed:number;fence_deferred:number;fence_failed:number}>{
  init(s);
  const now=hooks.now?hooks.now():Date.now();
  const safeLimit=Math.max(1,Math.min(25,Math.trunc(limit||10)));
  let mutated=false;
  const fenceTargets:Array<{outbox_id:string;device_key:string;user_id:string;firebase_uid:string;android_session_generation:number;revoked_generation:number;attempts:number}>=[];
  const phase1=s.storage.transactionSync(()=>{
    // Step 1a: Transition due PENDING/FAILED_RETRYABLE rows via strict SQLite CAS into FENCE_PENDING.
    const claimed=dispatchPickerRevokes(s,safeLimit,{fence_deferred:true,now_ms:now,respect_backoff:true});
    const claimedCount=Number("processed" in claimed?claimed.processed:0);
    if(claimedCount>0)mutated=true;
    // Step 1b: Recover any due FENCE_PENDING rows (including rows stranded by a prior crash/network fault).
    const dueFence=s.storage.sql.exec<Row>(
      "SELECT outbox_id,device_key,user_id,firebase_uid,android_session_generation,revoked_generation,attempts FROM pdam_picker_revoke_outbox WHERE status='FENCE_PENDING' AND (next_attempt_at=0 OR next_attempt_at<=?) ORDER BY CASE WHEN next_attempt_at>0 THEN next_attempt_at ELSE created_at END,outbox_id LIMIT ?",
      now,safeLimit,
    ).toArray();
    for(const row of dueFence){
      const outboxId=str(row.outbox_id),devKey=str(row.device_key),attempts=Number(row.attempts||0);
      if(attempts>=MAX_PICKER_REVOKE_ATTEMPTS){
        s.storage.sql.exec("UPDATE pdam_picker_revoke_outbox SET status='FAILED_PERMANENT',last_error='FENCE_RETRIES_EXCEEDED',next_attempt_at=0 WHERE outbox_id=?",outboxId);
        if(keyRe.test(devKey))s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),devKey);
        mutated=true;
        continue;
      }
      fenceTargets.push({outbox_id:outboxId,device_key:devKey,user_id:str(row.user_id),firebase_uid:str(row.firebase_uid),android_session_generation:Number(row.android_session_generation||0),revoked_generation:Number(row.revoked_generation||0),attempts});
    }
    return claimedCount;
  });
  // Persist durable alarm wakeup BEFORE awaiting any external Firestore/WS I/O so a crash/eviction mid-I/O never strands FENCE_PENDING rows.
  if(hooks.scheduleAlarm&&(fenceTargets.length>0||nextPickerRevokeAlarmMs(s)!==null)){
    try{await hooks.scheduleAlarm();}catch{/* durable outbox remains for next trigger */}
  }
  let fenceCompleted=0,fenceDeferred=0,fenceFailed=0;
  // Step 2: Deliver external Báo hàng 1291 generation fence + close ANDROID WS OUTSIDE transactionSync.
  for(const target of fenceTargets){
    const attemptNow=hooks.now?hooks.now():Date.now();
    if(!hooks.publishFence){
      const nextAttempts=target.attempts+1;
      const terminal=nextAttempts>=MAX_PICKER_REVOKE_ATTEMPTS;
      const nextAt=terminal?0:attemptNow+pickerRevokeBackoffMs(nextAttempts,hooks.jitterMs);
      s.storage.transactionSync(()=>{
        s.storage.sql.exec(
          "UPDATE pdam_picker_revoke_outbox SET status=?,last_error='FENCE_PUBLISHER_NOT_CONFIGURED',attempts=?,next_attempt_at=? WHERE outbox_id=? AND status='FENCE_PENDING'",
          terminal?"FAILED_PERMANENT":"FENCE_PENDING",nextAttempts,nextAt,target.outbox_id,
        );
        if(keyRe.test(target.device_key))s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),target.device_key);
      });
      if(terminal)fenceFailed++;else fenceDeferred++;
      mutated=true;
      continue;
    }
    try{
      await hooks.publishFence({
        user_id:target.user_id,
        firebase_uid:target.firebase_uid,
        revoked_generation:Math.max(1,target.revoked_generation),
        kicked_at_ms:attemptNow,
        issued_by_user_id:"pda-manager-relay",
        issued_by_agent_instance_id:"pda-manager-relay",
      });
      if(hooks.closeAndroidRealtime&&target.android_session_generation>0){
        try{await hooks.closeAndroidRealtime(target.user_id,target.android_session_generation);}catch{/* best-effort WS close */}
      }
      s.storage.transactionSync(()=>{
        s.storage.sql.exec("UPDATE pdam_picker_revoke_outbox SET status='COMPLETED',last_error='',dispatched_at=?,next_attempt_at=0 WHERE outbox_id=? AND status='FENCE_PENDING'",attemptNow,target.outbox_id);
        if(keyRe.test(target.device_key))s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),target.device_key);
      });
      fenceCompleted++;mutated=true;
    }catch(error){
      const nextAttempts=target.attempts+1;
      const errCode=str(error instanceof Error?error.message:"FENCE_PUBLISH_FAILED").slice(0,180)||"FENCE_PUBLISH_FAILED";
      const terminal=nextAttempts>=MAX_PICKER_REVOKE_ATTEMPTS;
      const nextAt=terminal?0:attemptNow+pickerRevokeBackoffMs(nextAttempts,hooks.jitterMs);
      s.storage.transactionSync(()=>{
        s.storage.sql.exec(
          "UPDATE pdam_picker_revoke_outbox SET status=?,last_error=?,attempts=?,next_attempt_at=? WHERE outbox_id=? AND status='FENCE_PENDING'",
          terminal?"FAILED_PERMANENT":"FENCE_PENDING",terminal?"FENCE_RETRIES_EXCEEDED":errCode,nextAttempts,nextAt,target.outbox_id,
        );
        if(keyRe.test(target.device_key))s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),target.device_key);
      });
      if(terminal)fenceFailed++;else fenceDeferred++;
      mutated=true;
    }
  }
  if(mutated)notifyPda(s,"pdam:manager");
  if(hooks.scheduleAlarm&&(mutated||nextPickerRevokeAlarmMs(s)!==null)){
    try{await hooks.scheduleAlarm();}catch{/* durable outbox remains for next trigger */}
  }
  return {processed:phase1,fence_completed:fenceCompleted,fence_deferred:fenceDeferred,fence_failed:fenceFailed};
}
function historyFloor(s:DurableObjectState):number{
  const oldest=first(s,"SELECT min(seq) AS n FROM pdam_events")?.n;
  return typeof oldest==="number"?oldest-1:maxSeq(s);
}
function manager(s:DurableObjectState,id:string,actor:string){
  return first(s,"SELECT * FROM pdam_managers WHERE client_id=? AND actor=?",id,actor);
}
function prune(s:DurableObjectState){
  const min=first(s,"SELECT min(ack_seq) AS n FROM pdam_managers")?.n;
  if(typeof min==="number")s.storage.sql.exec("DELETE FROM pdam_events WHERE seq<=?",min);
}
function randomKey():string{
  return Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");
}
function fleetKey(s:DurableObjectState,rotate=false):Row{
  const q=s.storage.sql;
  let row=first(s,"SELECT version,secret FROM pdam_fleet_key WHERE id=1");
  if(!row||rotate){
    const version=Number(row?.version||0)+1,secret=randomKey();
    q.exec("INSERT INTO pdam_fleet_key VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,secret=excluded.secret",version,secret);
    row={version,secret};
  }
  return row;
}
function maintenanceRow(s:DurableObjectState,key:string){
  return first(s,"SELECT * FROM pdam_owner_maintenance WHERE device_key=? ORDER BY created_at DESC,request_id DESC LIMIT 1",key);
}
function idle(d:Row):boolean{return !str(d.session)&&!Number(d.return_pending)&&!str(d.conflict_session);}
function physical(s:DurableObjectState,key:string,d:Row):boolean{
  const raw=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
  if(!raw)return false;
  try{
    const i=JSON.parse(str(raw.value_json)) as Body;
    const model=str(i.model),fp=str(i.build_fingerprint);
    return /^(?:NLS[- ]?MT90|MT90|DT50)$/i.test(model)&&model===str(d.model)&&
      !!str(i.serial_normalized)&&str(i.serial_normalized)===str(d.serial)&&!!fp&&
      !/generic|emulator|sdk_gphone|goldfish|ranchu|test-keys/i.test(fp);
  }catch{return false;}
}
function repairIntent(s:DurableObjectState,row:Row):Row|undefined{return first(s,"SELECT * FROM pdam_repair_intent WHERE request_id=? AND device_key=?",str(row.request_id),str(row.device_key));}
function retiredRepairCredential(s:DurableObjectState,key:string,hash:string):boolean{
  return !!first(s,"SELECT i.request_id FROM pdam_repair_intent i JOIN pdam_owner_maintenance m ON m.request_id=i.request_id WHERE i.device_key=? AND i.credential_hash=? AND m.status IN ('REVOKE_PASS','REENROLLED')",key,hash);
}
function retiredRepair(s:DurableObjectState,key:string):Row|undefined{
  const row=maintenanceRow(s,key);
  return row&&str(row.status)==="REVOKE_PASS"&&repairIntent(s,row)?row:undefined;
}
function maintenanceStatus(row:Row):string{
  if(str(row.status)==="REQUESTED"&&Number(row.expires_at)!==0&&Number(row.expires_at)<=Date.now())return "EXPIRED";
  if(str(row.status)==="CLAIMED"&&Number(row.expires_at)<=Date.now())return "REVOKE_PARTIAL";
  if(["REQUESTED","CLAIMED"].includes(str(row.status)))return "IN_PROGRESS";
  return str(row.status);
}
function activeMaintenance(s:DurableObjectState,key:string):boolean{
  const row=maintenanceRow(s,key);
  return !!row&&["IN_PROGRESS","REVOKE_PARTIAL","REVOKE_PASS"].includes(maintenanceStatus(row));
}
function deletionBusy(s:DurableObjectState,key:string,d:Row):boolean{
  return !idle(d)||activeMaintenance(s,key)||isTimedLockActive(s,key)||
    !!first(s,"SELECT t.job_id FROM pdam_apk_target t JOIN pdam_apk a ON a.job_id=t.job_id WHERE t.device_key=? AND a.dispatched=1 AND a.cancelled=0 AND (t.status IN ('awaiting_confirmation','installing') OR (a.expires_at>? AND t.status IN ('pending','downloading')))",key,Date.now());
}
function finalizeDeletion(s:DurableObjectState,key:string,input:Row,actor:string,reason="admin device recovery",deviceAcknowledged=false):Result{
  const q=s.storage.sql;
  let d=input,loanRev=Number(d.loan_rev),sessionRevision=Number(d.session_revision||0)+1;
  if(str(d.session)){
    const hasVerifiedBinding=!!first(s,"SELECT 1 FROM pdam_loan_session_binding WHERE loan_session_id=? AND device_key=? AND verified=1",str(d.session),key);
    loanRev=addLoanEvent(s,d,true,Date.now(),reason,"FORCE_RETURN",returnedByLabel("manager",actor),!hasVerifiedBinding);
    d={...d,session:"",employee:"",full_name:"",contractor:"",borrowed_at:0,return_pending:0,loan_rev:loanRev};
    q.exec("UPDATE pdam_device SET session='',employee='',full_name='',contractor='',borrowed_at=0,return_pending=0,loan_rev=? WHERE device_key=?",loanRev,key);
  }
  const deleteRevision=bump(s,true);
  q.exec("INSERT INTO pdam_delete_receipt(device_key,credential_hash,revision,loan_rev) VALUES(?,?,?,?) ON CONFLICT(device_key,credential_hash) DO UPDATE SET revision=excluded.revision,loan_rev=excluded.loan_rev",key,str(d.credential_hash),deleteRevision,loanRev);
  // Remove live registration, individual rules and command targets; never delete
  // immutable completed loan events, offline journal audit, or physical pdam_asset.
  for(const table of ["pdam_policy","pdam_package_deny","pdam_pending_device","pdam_maintenance_cap","pdam_telemetry_v1","pdam_screen_state","pdam_repair_intent","pdam_owner_maintenance","pdam_timed_lock","pdam_locate","pdam_notice_target","pdam_apk_target","pdam_apk_remove_target","pdam_reapproval","pdam_reapproval_cap","pdam_delete_request","pdam_delete_cap","pdam_condition","pdam_device_otp_key"]){
    q.exec("DELETE FROM "+table+" WHERE device_key=?",key);
  }
  q.exec("DELETE FROM pdam_setup_ticket WHERE device_key=? OR serial=?",key,str(d.serial));
  q.exec("DELETE FROM app_config WHERE key=?","pda_registry:"+key);
  q.exec("DELETE FROM pdam_device WHERE device_key=?",key);
  // Retain physical asset after unregistration, clearing only the revoked registration & loan binding.
  q.exec("UPDATE pdam_asset SET device_key='',employee_code='',loan_session_id='',asset_state=CASE WHEN asset_state='LENT_OUT' AND department_loan_state='NONE' THEN 'AVAILABLE' ELSE asset_state END,department_loan_state=CASE WHEN department_loan_state='PENDING_SYNC' THEN 'ACTIVE' ELSE department_loan_state END,asset_revision=asset_revision+1,updated_at=? WHERE device_key=?",Date.now(),key);
  q.exec("INSERT INTO pdam_device_deleted(device_key,state_rev,session_revision) VALUES(?,?,?) ON CONFLICT(device_key) DO UPDATE SET state_rev=excluded.state_rev,session_revision=excluded.session_revision",key,deleteRevision,sessionRevision);
  return ok({device_key:key,deleted:true,delete_revision:deleteRevision,state_rev:deleteRevision,loan_rev:loanRev,session_revision:sessionRevision,reason,server_revoked:true,device_acknowledged:deviceAcknowledged});
}
function finishDeletion(s:DurableObjectState,key:string,d:Row,revision:number,actor="pda-ack"):Result{
  if(str(d.session))return fail(409,"ACTIVE_LOAN");
  if(Number(d.return_pending)===1)return fail(409,"RETURN_PENDING");
  if(str(d.conflict_session))return fail(409,"OFFLINE_CONFLICT_PENDING");
  if(first(s,"SELECT 1 FROM pdam_offline_journal WHERE device_key=? AND pending_reconciliation=1 LIMIT 1",key))return fail(409,"OFFLINE_JOURNAL_PENDING");
  const result=finalizeDeletion(s,key,d,actor,"pda confirmed safe delete",true);
  if(result.status===200){
    const body=result.body as Body;
    auditAdmin(s,actor,"delete-device",key,str(d.serial),"pda confirmed safe delete",revision,Number(body.delete_revision||0),"",{mode:"normal",server_revoked:true,device_acknowledged:true,loan_rev:Number(body.loan_rev||0),session_revision:Number(body.session_revision||0)});
  }
  return result;
}
function finalizeLegacyDeletes(s:DurableObjectState){
  const rows=s.storage.sql.exec<Row>("SELECT device_key FROM pdam_delete_request").toArray();
  for(const row of rows){
    const key=str(row.device_key),d=device(s,key);
    if(d){finalizeDeletion(s,key,d,"admin device recovery");continue;}
    const pending=first(s,"SELECT credential_hash FROM pdam_pending_device WHERE device_key=?",key);
    if(pending&&keyRe.test(str(pending.credential_hash))){
      const revision=bump(s,true);
      s.storage.sql.exec("INSERT INTO pdam_delete_receipt(device_key,credential_hash,revision,loan_rev) VALUES(?,?,?,?) ON CONFLICT(device_key,credential_hash) DO UPDATE SET revision=excluded.revision",key,str(pending.credential_hash),revision,previousLoanRevision(s,key));
    }
    s.storage.sql.exec("DELETE FROM pdam_reapproval WHERE device_key=?",key);
    s.storage.sql.exec("DELETE FROM pdam_delete_request WHERE device_key=?",key);
  }
}
function maintenanceActor(s:DurableObjectState,actor:string,hash:string,requireBusinessProof=true):boolean{
  if(!keyRe.test(hash)||first(s,"SELECT session_hash FROM pdam_remember_access WHERE session_hash=? AND restored=1",hash))return false;
  const a=first(s,"SELECT actor,expires_at,proof_type FROM pdam_auth_session WHERE token_hash=?",hash);
  if(!a||str(a.actor)!==actor||Number(a.expires_at)<=Date.now()||!currentMaintenanceOwner(s,actor))return false;
  if(requireBusinessProof&&str(a.proof_type)!=="business_proof")return false;
  return true;
}
function currentMaintenanceOwner(s:DurableObjectState,actor:string):boolean{
  const u=first(s,"SELECT status,COALESCE(role_override,role) AS role,employee_code FROM users WHERE user_id=?",actor);
  return !!u&&str(u.status)==="ACTIVE"&&["ROOT","ADMIN","PICKPACK_ADMIN"].includes(str(u.role))&&
    [str(u.employee_code),actor,actor.split(":").pop()||""].map(v=>v.trim().toLowerCase()).find(v=>["root","admin","tamnv2","vps"].includes(v))==="tamnv2";
}
const APK_CHUNK_BYTES=96*1024,APK_MAX_BYTES=64*1024*1024,APK_EXTERNAL_MAX_BYTES=512*1024*1024;
function externalApkUrl(kind:string,raw:string,id:string):boolean{
  if(!raw||raw.length>1024)return false;
  try{
    const url=new URL(raw);
    if(url.username||url.password||url.search||url.hash||url.href!==raw)return false;
    if(kind==="RELEASE")return url.protocol==="https:"&&url.host==="github.com"&&/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/download\/[^/]+\/[^/]+\.apk$/i.test(url.pathname);
    if(kind!=="LAN"||!["http:","https:"].includes(url.protocol)||url.pathname!=="/apk/"+id)return false;
    const parts=url.hostname.split(".");
    if(parts.length!==4||parts.some(part=>!/^\d{1,3}$/.test(part)||Number(part)>255))return false;
    const ip=parts.map(Number);
    return (ip[0]===10||(ip[0]===172&&ip[1]>=16&&ip[1]<=31)||(ip[0]===192&&ip[1]===168));
  }catch{return false;}
}
function apkExternal(s:DurableObjectState,id:string){return first(s,"SELECT kind,url FROM pdam_apk_delivery WHERE job_id=?",id);}
function apkExternalTarget(s:DurableObjectState,id:string,key:string){return first(s,"SELECT credential_hash,download_token FROM pdam_apk_delivery_target WHERE job_id=? AND device_key=?",id,key);}
function apkJobManifest(row:Row,delivery?:Row){return {...apkManifest(row),...(delivery?{delivery_kind:str(delivery.kind),chunk_count:0}: {})};}
const apkIdRe=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function apkIdle(s:DurableObjectState,d:Row):boolean{return idle(d)&&!activeMaintenance(s,str(d.device_key))&&!isTimedLockActive(s,str(d.device_key));}
function apkTerminal(status:string){return ["installed","skipped","failed","declined","removed"].includes(status);}
function apkRemove(row:Row):boolean{return Number(row.byte_size)===0;}
function removeTarget(s:DurableObjectState,id:string,key:string,d:Row):boolean{
  const row=first(s,"SELECT credential_hash FROM pdam_apk_remove_target WHERE job_id=? AND device_key=?",id,key);
  return !!row&&equal(str(row.credential_hash),str(d.credential_hash));
}
function removeIdentity(d:Row,pkg:string,version:number,cert:string):boolean{
  // Snapshot is a preliminary identity check; the PDA independently verifies fresh package state.
  try{return (JSON.parse(str(d.apps_json)) as Body[]).some(a=>a.package_name===pkg&&a.version_code===version&&a.cert_hash===cert);}catch{return false;}
}

function apkManifest(row:Row){return {job_id:str(row.job_id),package_name:str(row.package_name),version_code:Number(row.version_code),sha256:str(row.sha256),cert_hash:str(row.cert_hash),byte_size:Number(row.byte_size),chunk_bytes:APK_CHUNK_BYTES,chunk_count:Math.ceil(Number(row.byte_size)/APK_CHUNK_BYTES),expires_at:Number(row.expires_at),...(apkRemove(row)?{action:"REMOVE"}:{})};}
function apkAdmin(s:DurableObjectState,op:string,b:Body,actor:string,authHash:string):Result{
  if(!maintenanceActor(s,actor,authHash,op!=="apk-status"))return fail(403,"AUTH_DENIED");
  const q=s.storage.sql,id=str(b.job_id),now=Date.now();
  if(!apkIdRe.test(id))return fail(400,"INVALID_APK_JOB");
  const row=first(s,"SELECT * FROM pdam_apk WHERE job_id=?",id);
  const delivery=row?apkExternal(s,id):undefined;
  if(op==="apk-create"){
    const remove=b.action==="REMOVE";
    if(b.action!==undefined&&b.action!=="INSTALL"&&!remove)return fail(400,"INVALID_APK_ACTION");
    const pkg=str(b.package_name),version=int(b.version_code),size=int(b.byte_size),hash=str(b.sha256),cert=str(b.cert_hash),keys=b.device_keys,ttl=int(b.ttl_minutes);
    const kind=str(b.delivery_kind),url=str(b.delivery_url),tokens=b.delivery_tokens,external=b.delivery_kind!==undefined;
    if(external&&(remove||!externalApkUrl(kind,url,id)||(kind==="LAN"&&ttl>15)))return fail(400,"INVALID_APK_DELIVERY");
    if(!external&&(b.delivery_url!==undefined||tokens!==undefined))return fail(400,"INVALID_APK_DELIVERY");
    if(!packageRe.test(pkg)||pkg.length>200||pkg==="vn.supra.pdalauncher"||version<1||(remove?(size!==0||hash!=="0".repeat(64)):size<1||size>(external?APK_EXTERNAL_MAX_BYTES:APK_MAX_BYTES))||!keyRe.test(hash)||!keyRe.test(cert)||ttl<1||ttl>1440||!Array.isArray(keys)||keys.length<1||keys.length>1000||new Set(keys).size!==keys.length||keys.some(k=>typeof k!=="string"||!keyRe.test(k)))return fail(400,"INVALID_APK_MANIFEST");
    const targets=(keys as string[]).slice().sort(),encoded=JSON.stringify(targets);
    const grants=kind==="LAN"&&tokens&&typeof tokens==="object"&&!Array.isArray(tokens)?tokens as Body:undefined;
    if(kind==="LAN"&&(!grants||Object.keys(grants).length!==targets.length||targets.some(key=>!Object.prototype.hasOwnProperty.call(grants,key)||!keyRe.test(str(grants[key])))||new Set(Object.values(grants)).size!==targets.length))return fail(400,"INVALID_APK_DELIVERY_TOKEN");
    if(kind!=="LAN"&&tokens!==undefined)return fail(400,"INVALID_APK_DELIVERY_TOKEN");
    if(row){
      if(str(row.actor)!==actor||str(row.package_name)!==pkg||Number(row.version_code)!==version||Number(row.byte_size)!==size||str(row.sha256)!==hash||str(row.cert_hash)!==cert||str(row.targets_json)!==encoded)return fail(409,"APK_JOB_CONFLICT");
      if(external!==!!delivery||delivery&&(str(delivery.kind)!==kind||str(delivery.url)!==url))return fail(409,"APK_JOB_CONFLICT");
      if(delivery&&targets.some(key=>str(apkExternalTarget(s,id,key)?.download_token)!==str(grants?.[key])))return fail(409,"APK_JOB_CONFLICT");
      return ok(apkJobManifest(row,delivery));
    }
    for(const key of targets){
      const d=device(s,key);if(!d||activeMaintenance(s,key))return fail(409,"APK_DEVICE_UNAVAILABLE");
      if(remove&&(!physical(s,key,d)||!removeIdentity(d,pkg,version,cert)))return fail(409,"APK_REMOVE_IDENTITY_UNVERIFIED");
    }
    q.exec("DELETE FROM pdam_apk_chunk WHERE job_id IN (SELECT job_id FROM pdam_apk WHERE expires_at<=? OR cancelled=1)",now);
    q.exec("DELETE FROM pdam_apk_remove_target WHERE job_id IN (SELECT job_id FROM pdam_apk WHERE expires_at<?)",now-7*86400000);
    q.exec("DELETE FROM pdam_apk_target WHERE job_id IN (SELECT job_id FROM pdam_apk WHERE expires_at<?)",now-7*86400000);
    q.exec("DELETE FROM pdam_apk_delivery_target WHERE job_id IN (SELECT job_id FROM pdam_apk WHERE expires_at<?)",now-7*86400000);
    q.exec("DELETE FROM pdam_apk_delivery WHERE job_id IN (SELECT job_id FROM pdam_apk WHERE expires_at<?)",now-7*86400000);
    q.exec("DELETE FROM pdam_apk WHERE expires_at<?",now-7*86400000);
    const used=Number(first(s,"SELECT COALESCE(SUM(byte_size),0) AS n FROM pdam_apk WHERE expires_at>? AND cancelled=0 AND NOT EXISTS(SELECT 1 FROM pdam_apk_delivery x WHERE x.job_id=pdam_apk.job_id)",now)?.n||0);
    if((!external&&used+size>2*APK_MAX_BYTES)||Number(first(s,"SELECT COUNT(*) AS n FROM pdam_apk")?.n||0)>=1000)return fail(429,"APK_STORAGE_LIMIT");
    q.exec("INSERT INTO pdam_apk(job_id,actor,package_name,version_code,sha256,cert_hash,byte_size,expires_at,targets_json) VALUES(?,?,?,?,?,?,?,?,?)",id,actor,pkg,version,hash,cert,size,now+ttl*60000,encoded);
    if(external)q.exec("INSERT INTO pdam_apk_delivery VALUES(?,?,?)",id,kind,url);
    for(const key of targets){q.exec("INSERT INTO pdam_apk_target(job_id,device_key) VALUES(?,?)",id,key);
      if(external)q.exec("INSERT INTO pdam_apk_delivery_target VALUES(?,?,?,?)",id,key,str(device(s,key)!.credential_hash),str(grants?.[key]));
      if(remove)q.exec("INSERT INTO pdam_apk_remove_target VALUES(?,?,?)",id,key,str(device(s,key)!.credential_hash));
    }
    return ok(apkJobManifest(first(s,"SELECT * FROM pdam_apk WHERE job_id=?",id)!,external?apkExternal(s,id):undefined));
  }
  if(!row||str(row.actor)!==actor)return fail(404,"APK_JOB_NOT_FOUND");
  const manifest=apkJobManifest(row,delivery);
  if(op==="apk-status"){
    const targets=q.exec<Row>("SELECT device_key,status,error_code FROM pdam_apk_target WHERE job_id=? ORDER BY device_key",id).toArray();
    return ok({...manifest,dispatched:Number(row.dispatched)===1,uploaded_chunks:Number(first(s,"SELECT COUNT(*) AS n FROM pdam_apk_chunk WHERE job_id=?",id)?.n||0),targets:targets.map(t=>({...t,status:apkTerminal(str(t.status))?t.status:Number(row.cancelled)?"cancelled":now>=manifest.expires_at?"expired":t.status}))});
  }
  if(op==="apk-cancel"){
    if(Number(row.cancelled))return ok({cancelled:true});
    if(first(s,"SELECT device_key FROM pdam_apk_target WHERE job_id=? AND status IN (\'installing\',\'awaiting_confirmation\')",id))return fail(409,"APK_INSTALL_IN_PROGRESS");
    q.exec("UPDATE pdam_apk SET cancelled=1 WHERE job_id=?",id);
    q.exec("DELETE FROM pdam_apk_chunk WHERE job_id=?",id);bump(s);return ok({cancelled:true});
  }
  if(Number(row.cancelled)||now>=manifest.expires_at)return fail(409,"APK_JOB_INACTIVE");
  if(op==="apk-upload"){
    if(apkRemove(row))return fail(409,"APK_REMOVE_NO_UPLOAD");
    if(delivery)return fail(409,"APK_EXTERNAL_NO_UPLOAD");
    const i=int(b.chunk_index),data=str(b.data);
    if(i<0||i>=manifest.chunk_count||data.length>Math.ceil(APK_CHUNK_BYTES/3)*4||! /^[A-Za-z0-9+/]+={0,2}$/.test(data))return fail(400,"INVALID_APK_CHUNK");
    try{const bytes=atob(data);if(bytes.length!==Math.min(APK_CHUNK_BYTES,manifest.byte_size-i*APK_CHUNK_BYTES)||btoa(bytes)!==data)return fail(400,"INVALID_APK_CHUNK");}catch{return fail(400,"INVALID_APK_CHUNK");}
    const prior=first(s,"SELECT data FROM pdam_apk_chunk WHERE job_id=? AND chunk_index=?",id,i);
    if(prior)return str(prior.data)===data?ok({chunk_index:i,duplicate:true}):fail(409,"APK_CHUNK_CONFLICT");
    if(Number(row.dispatched))return fail(409,"APK_ALREADY_DISPATCHED");
    q.exec("INSERT INTO pdam_apk_chunk VALUES(?,?,?)",id,i,data);return ok({chunk_index:i});
  }
  if(op==="apk-dispatch"){
    if(Number(row.dispatched))return ok({job_id:id,dispatched:true});
    if(!delivery&&Number(first(s,"SELECT COUNT(*) AS n FROM pdam_apk_chunk WHERE job_id=?",id)?.n||0)!==manifest.chunk_count)return fail(409,"APK_UPLOAD_INCOMPLETE");
    for(const key of JSON.parse(str(row.targets_json)) as string[]){
      const d=device(s,key);
      if(!d||activeMaintenance(s,key)||reapproval(s,key)||deleteRequest(s,key))return fail(409,"APK_DEVICE_UNAVAILABLE");
      if(delivery&&!equal(str(apkExternalTarget(s,id,key)?.credential_hash),str(d.credential_hash)))return fail(409,"APK_DELIVERY_IDENTITY_UNVERIFIED");
      if(apkRemove(row)&&(!removeTarget(s,id,key,d)||!physical(s,key,d)||!removeIdentity(d,manifest.package_name,manifest.version_code,manifest.cert_hash)))return fail(409,"APK_REMOVE_IDENTITY_UNVERIFIED");
      if(first(s,"SELECT t.job_id FROM pdam_apk_target t JOIN pdam_apk a ON a.job_id=t.job_id WHERE t.device_key=? AND t.job_id<>? AND a.dispatched=1 AND a.cancelled=0 AND a.expires_at>? AND t.status IN ('pending','downloading','awaiting_confirmation','installing')",key,id,now))return fail(409,"APK_DEVICE_BUSY");
    }
    q.exec("UPDATE pdam_apk SET dispatched=1 WHERE job_id=?",id);bump(s);return ok({job_id:id,dispatched:true});
  }
  return fail(404,"NOT_FOUND");
}
function apkDevice(s:DurableObjectState,op:string,b:Body,d:Row):Result{
  const key=str(d.device_key),id=str(b.job_id),q=s.storage.sql;
  const row=first(s,"SELECT a.*,t.status,t.error_code FROM pdam_apk a JOIN pdam_apk_target t ON t.job_id=a.job_id WHERE a.job_id=? AND t.device_key=?",id,key);
  if(!row||!Number(row.dispatched))return fail(404,"APK_JOB_NOT_FOUND");
  const delivery=apkExternal(s,id);
  const prior=str(row.status),manifest=apkJobManifest(row,delivery),remove=apkRemove(row);
  if(delivery&&!equal(str(apkExternalTarget(s,id,key)?.credential_hash),str(d.credential_hash)))return fail(409,"APK_DELIVERY_IDENTITY_UNVERIFIED");
  if(remove&&!removeTarget(s,id,key,d))return fail(409,"APK_REMOVE_IDENTITY_UNVERIFIED");
  if(op==="apk-result"){
    const status=str(b.status),error=str(b.error_code);
    const statuses=remove?["awaiting_confirmation","installing","removed","failed","declined"]:["downloading","awaiting_confirmation","installing","installed","skipped","failed","declined"];
    if(!/^[A-Z0-9_]{0,80}$/.test(error)||!statuses.includes(status))return fail(400,"INVALID_APK_RESULT");
    if(apkTerminal(prior))return prior===status&&str(row.error_code)===error?ok({status:prior}):fail(409,"APK_RESULT_FINAL");
    // Expiry prevents new work, not a truthful terminal receipt for an already committed session.
    if(Number(row.cancelled)||(Date.now()>=manifest.expires_at&&!(["installing","awaiting_confirmation"].includes(prior)&&apkTerminal(status))))return fail(409,"APK_JOB_INACTIVE");
    const next:Record<string,string[]>={pending:["downloading","failed","skipped"],downloading:["downloading","installing","failed","skipped"],awaiting_confirmation:["awaiting_confirmation","installing","installed","failed","declined"],installing:["installing","awaiting_confirmation","installed","failed","declined"]};
    if(remove){
      next.pending=["installing","removed","failed"];next.installing=["installing","awaiting_confirmation","removed","failed","declined"];next.awaiting_confirmation=["awaiting_confirmation","removed","failed","declined"];
      if(status==="removed"&&b.absent_verified!==true)return fail(409,"APK_REMOVE_NOT_VERIFIED");
    }
    if(!next[prior]?.includes(status))return fail(409,"APK_RESULT_OUT_OF_ORDER");
    if(status==="installing"&&prior!=="installing"&&!apkIdle(s,d))return fail(409,"APK_DEVICE_UNAVAILABLE");
    if(status==="installed"&&(int(b.installed_version)!==manifest.version_code||str(b.installed_cert)!==manifest.cert_hash))return fail(409,"APK_INSTALL_NOT_VERIFIED");
    if(status==="skipped"&&(int(b.installed_version)<manifest.version_code||str(b.installed_cert)!==manifest.cert_hash))return fail(409,"APK_INSTALL_NOT_VERIFIED");
    if(prior!==status||str(row.error_code)!==error){q.exec("UPDATE pdam_apk_target SET status=?,error_code=? WHERE job_id=? AND device_key=?",status,error,id,key);bump(s);}
    return ok({status});
  }
  if(op!=="apk-chunk")return fail(404,"NOT_FOUND");
  if(remove)return fail(409,"APK_REMOVE_NO_DOWNLOAD");
  if(delivery)return fail(409,"APK_EXTERNAL_NO_DOWNLOAD");
  if(Number(row.cancelled)||Date.now()>=manifest.expires_at||apkTerminal(prior)||!apkIdle(s,d))return fail(409,"APK_JOB_INACTIVE");
  const i=int(b.chunk_index);
  if(i<0||i>=manifest.chunk_count)return fail(400,"INVALID_APK_CHUNK");
  const chunk=first(s,"SELECT data FROM pdam_apk_chunk WHERE job_id=? AND chunk_index=?",id,i);
  return chunk?ok({chunk_index:i,data:str(chunk.data)}):fail(404,"APK_CHUNK_NOT_FOUND");
}
function admin(s:DurableObjectState,operation:string,b:Body,actor:string,authHash="",otaTarget?:OtaTargetMeta):Result{
  const q=s.storage.sql, id=str(b.client_id), key=str(b.device_key);
  if(operation==="employee"){
    const code=str(b.employee_code).trim();
    if(!employeeLookupRe.test(code))return fail(400,"INVALID_EMPLOYEE_CODE");
    const e=employee(s,code);
    return e?ok({employee:e}):fail(404,"EMPLOYEE_NOT_ACTIVE_OR_AMBIGUOUS");
  }
  // Issued only by a verified dedicated Manager session. ADB delivers the
  // short-lived ticket; the PDA chooses its own permanent device credential.
  if(operation==="setup-ticket"){
    const serial=str(b.serial).trim().normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g,"");
    const ticket_hash=str(b.ticket_hash);
    if(!serial||serial.length>96||serial==="UNKNOWN"||!keyRe.test(ticket_hash))return fail(400,"INVALID_SETUP_TICKET");
    q.exec("DELETE FROM pdam_setup_ticket WHERE expires_at<=?",Date.now());
    fleetKey(s);
    q.exec("INSERT INTO pdam_setup_ticket(ticket_hash,serial,expires_at) VALUES(?,?,?)",ticket_hash,serial,Date.now()+10*60_000);
    return ok({issued:true});
  }
  if(!uuidRe.test(id))return fail(400,"INVALID_MANAGER_ID");
  if(operation==="register"){
    const existing=first(s,"SELECT actor FROM pdam_managers WHERE client_id=?",id);
    if(existing&&existing.actor!==actor)return fail(409,"MANAGER_ID_CONFLICT");
    if(!existing){
      const cursor=b.history_cursor===undefined?0:int(b.history_cursor);
      const floor=historyFloor(s);
      if(cursor<0||cursor>maxSeq(s))return fail(409,"INVALID_HISTORY_CURSOR");
      // A new Manager may start from current state without a historical backup.
      const start=Math.max(cursor,floor);
      q.exec("INSERT INTO pdam_managers VALUES(?,?,?,?)",id,actor,start,start);
    }
    const m=manager(s,id,actor)!;
    const floor=historyFloor(s);
    // A restored local database can lag this operator's acknowledged cursor.
    // Advertise the inaccessible prefix explicitly, without pretending it was recovered.
    const effectiveFloor=Math.max(floor,Number(m.ack_seq));
    return ok({ack_seq:Number(m.ack_seq),state_rev:Number(meta(s).state_rev),history_floor:effectiveFloor,
      history_gap:(b.history_cursor===undefined?0:int(b.history_cursor))<effectiveFloor,
      socket_sweep:sweepSockets(s,Date.now())});
  }
  const m=manager(s,id,actor);
  if(!m)return fail(403,"MANAGER_NOT_REGISTERED");
  const perTargetTimedLock=(operation==="timed-lock"||operation==="locate")&&b.per_target_v1===true;
  if(!perTargetTimedLock&&((operation!=="delete-device"&&key&&projectionKey(s,key))||(Array.isArray(b.device_keys)&&b.device_keys.some(k=>typeof k==="string"&&projectionKey(s,k)))))return fail(409,"MANUAL_ASSET_NOT_ENROLLED");
    if(key&&reapproval(s,key)&&!["approve-device","reset-device-approval","delete-device","soft-delete"].includes(operation))return fail(409,"PDA_REAPPROVAL_PENDING");
  if(operation!=="batch"&&!perTargetTimedLock&&Array.isArray(b.device_keys)&&b.device_keys.some(k=>typeof k==="string"&&reapproval(s,k)))return fail(409,"PDA_REAPPROVAL_PENDING");
  if(operation.startsWith("apk-"))return apkAdmin(s,operation,b,actor,authHash);
  if(operation==="maintenance-status"||operation==="maintenance-request"){
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"DEVICE_MISMATCH");
    if(!maintenanceActor(s,actor,authHash,operation!=="maintenance-status"))return fail(403,"AUTH_DENIED");
    const prior=maintenanceRow(s,key);
    if(operation==="maintenance-status"){
      if(!prior||(str(b.request_id)&&str(b.request_id)!==str(prior.request_id)))return fail(404,"DEVICE_MISMATCH");
      return ok({requestId:prior.request_id,status:maintenanceStatus(prior),errorCode:prior.error_code,target:JSON.parse(str(prior.target_json))});
    }
    const session=first(s,"SELECT expires_at FROM pdam_auth_session WHERE token_hash=?",authHash)!;
    if(Number(session.expires_at)-Date.now()<12*60*60_000-5*60_000)return fail(401,"AUTH_REQUIRED");
    const repair=b.repair_v2===true;
    if(b.cancel_repair===true){
      if(!prior||!repairIntent(s,prior)||str(b.request_id)!==str(prior.request_id))return fail(409,"DEVICE_MISMATCH");
      if(str(prior.status)==="CANCELLED")return ok({requestId:prior.request_id,status:"CANCELLED",errorCode:"",target:JSON.parse(str(prior.target_json))});
      if(str(prior.status)!=="REQUESTED")return fail(409,"INVALID_REQUEST_STATE");
      q.exec("UPDATE pdam_owner_maintenance SET status='CANCELLED',updated_at=? WHERE request_id=?",Date.now(),str(prior.request_id));
      q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      return ok({requestId:prior.request_id,status:"CANCELLED",errorCode:"",target:JSON.parse(str(prior.target_json))});
    }
    if(!repair&&!idle(d))return fail(409,"ACTIVE_LOAN");
    if(!physical(s,key,d))return fail(409,"DEVICE_MISMATCH");
    if(str(b.serial)!==str(d.serial)||str(b.model)!==str(d.model))return fail(409,"DEVICE_MISMATCH");
    if(prior&&activeMaintenance(s,key))return fail(409,"MAINTENANCE_ALREADY_PENDING");
    const capability=first(s,"SELECT * FROM pdam_maintenance_cap WHERE device_key=?",key);
    if(!capability)return fail(409,"UNSUPPORTED");
    if(!repair&&Number(capability.seen_at)<Date.now()-180_000)return fail(409,"OFFLINE");
    if(!Number(capability.owner_present))return fail(409,"UNSUPPORTED");
    if(repair&&(isTimedLockActive(s,key)||!!first(s,"SELECT t.job_id FROM pdam_apk_target t JOIN pdam_apk a ON a.job_id=t.job_id WHERE t.device_key=? AND a.dispatched=1 AND a.cancelled=0 AND (t.status IN ('awaiting_confirmation','installing') OR (a.expires_at>? AND t.status IN ('pending','downloading')))",key,Date.now())))return fail(409,"PDA_NOT_IDLE");
    const requestId=crypto.randomUUID(),now=Date.now(),expires=repair?0:now+180_000;
    const registry=JSON.parse(str(first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key)!.value_json)) as Body;
    const target={requestId,device_key:key,serial:str(d.serial),model:str(d.model),fingerprint:str(registry.build_fingerprint),identifier_source:str(registry.identifier_source)};
    q.exec("INSERT INTO pdam_owner_maintenance VALUES(?,?,?,?,?,?,?,?,?,?,?)",requestId,key,actor,authHash,Number(d.loan_rev),expires,"REQUESTED",now,now,"",JSON.stringify(target));
    if(repair){
      q.exec("INSERT INTO pdam_repair_intent VALUES(?,?,?)",requestId,key,str(d.credential_hash));
      q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
    }
    // Repair on an active loan is allowed, but the borrower is recalled first
    // through the same conditional command path used for a DAMAGED condition.
    const recall=repair&&str(d.session)?ensureRecallCommand(s,d,actor,"repair request during active loan"):undefined;
    return ok({requestId,status:"IN_PROGRESS",errorCode:"",expires_at:expires,target,...(recall?{recall_command:recall}:{})});
  }
  if(operation==="fleet-key"||operation==="rotate-fleet-key"){
    const row=fleetKey(s,operation==="rotate-fleet-key");
    return ok({key_version:Number(row.version),secret:str(row.secret),server_now_ms:Date.now()});
  }
  if(operation==="otp/provision"){
    const actorRow=first(s,"SELECT status,role,role_override FROM users WHERE lower(user_id)=lower(?) LIMIT 1",actor);
    if(actorRow){
      const baseRole=str(actorRow.role),override=str(actorRow.role_override);
      const effRole=baseRole==="ROOT"&&["PICKER","REPORTER","ADMIN","PICKPACK_ADMIN"].includes(override)?override:baseRole;
      if(!pdaManagerRoleAllowed({status:str(actorRow.status),role:effRole,base_role:baseRole}))return fail(403,"PDA_MANAGER_OPERATOR_REQUIRED");
    }
    const serial=str(b.serial).trim();
    const d=keyRe.test(key)?device(s,key):(serial?first(s,"SELECT * FROM pdam_device WHERE serial=?",serial):undefined);
    if(!d)return fail(404,"PDA_NOT_REGISTERED");
    const dKey=str(d.device_key),now=Date.now(),action=str(b.action).trim().toLowerCase(),reason=str(b.reason).trim().slice(0,500),reqId=str(b.request_id).trim().slice(0,128);
    const maxVer=Number(first(s,"SELECT COALESCE(MAX(otp_key_version),0) AS v FROM pdam_device_otp_key WHERE device_key=?",dKey)?.v||0);
    if(action==="prepare"||action==="rotate"){
      if(action==="prepare"){
        const pending=first(s,"SELECT otp_key_version,state FROM pdam_device_otp_key WHERE device_key=? AND state IN ('PENDING','PROVISIONED') ORDER BY otp_key_version DESC LIMIT 1",dKey);
        if(pending)return ok({device_key:dKey,serial:str(d.serial),otp_key_version:Number(pending.otp_key_version),state:str(pending.state),acked:false,server_now_ms:now});
      }else{
        q.exec("UPDATE pdam_device_otp_key SET state='RETIRING' WHERE device_key=? AND state='ACTIVE'",dKey);
        q.exec("UPDATE pdam_device_otp_key SET state='REVOKED',revoked_at=? WHERE device_key=? AND state IN ('PENDING','PROVISIONED')",now,dKey);
      }
      const nextVer=maxVer+1;
      q.exec("INSERT INTO pdam_device_otp_key(device_key,otp_key_version,secret_hex,state,created_at) VALUES(?,?,?,'PENDING',?)",dKey,nextVer,randomKey(),now);
      auditAdmin(s,actor,"otp-provision-"+action,dKey,str(d.serial),reason||("otp key "+action),-1,nextVer,reqId,{otp_key_version:nextVer,state:"PENDING"});
      return ok({device_key:dKey,serial:str(d.serial),otp_key_version:nextVer,state:"PENDING",acked:false,server_now_ms:now});
    }
    if(action==="revoke"){
      q.exec("UPDATE pdam_device_otp_key SET state='REVOKED',revoked_at=? WHERE device_key=? AND state<>'REVOKED'",now,dKey);
      q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),dKey);
      auditAdmin(s,actor,"otp-provision-revoke",dKey,str(d.serial),reason||"otp key revoke",-1,0,reqId,{revoked:true});
      return ok({device_key:dKey,serial:str(d.serial),revoked:true,server_now_ms:now});
    }
    const active=first(s,"SELECT otp_key_version,secret_hex,acked_at FROM pdam_device_otp_key WHERE device_key=? AND state='ACTIVE' AND acked_at>0 ORDER BY otp_key_version DESC LIMIT 1",dKey);
    if(!active){
      const latest=first(s,"SELECT otp_key_version,state FROM pdam_device_otp_key WHERE device_key=? ORDER BY otp_key_version DESC LIMIT 1",dKey);
      return {status:409,body:{error:"OTP_KEY_NOT_ACKED",error_code:"OTP_KEY_NOT_ACKED",state:str(latest?.state)||"NONE",otp_key_version:Number(latest?.otp_key_version||0)}};
    }
    const reqVer=b.otp_key_version!==undefined?int(b.otp_key_version):(b.key_version!==undefined?int(b.key_version):-1);
    if((b.otp_key_version!==undefined||b.key_version!==undefined)&&reqVer!==Number(active.otp_key_version)){
      return {status:409,body:{error:"KEY_VERSION_MISMATCH",error_code:"KEY_VERSION_MISMATCH",active_version:Number(active.otp_key_version)}};
    }
    auditAdmin(s,actor,"otp-provision",dKey,str(d.serial),reason||"manager otp key provision",-1,Number(active.otp_key_version),reqId,{otp_key_version:Number(active.otp_key_version),state:"ACTIVE"});
    return ok({device_key:dKey,serial:str(d.serial),otp_key_version:Number(active.otp_key_version),device_otp_key_hex:str(active.secret_hex),state:"ACTIVE",acked_at:Number(active.acked_at),server_now_ms:now});
  }
  if(operation==="picker-revoke-outbox")return ok(dispatchPickerRevokes(s,Math.min(Math.max(int(b.limit)||50,1),100),b));
  if(operation==="picker-revoke-config"){
    if(typeof b.enabled!=="boolean")return fail(400,"INVALID_OUTBOX_CONFIG");
    q.exec("UPDATE pdam_picker_revoke_config SET enabled=? WHERE id=1",b.enabled?1:0);
    return ok({enabled:b.enabled});
  }
  if(operation==="asset/review-list"){
    const now=Date.now(),rev=Number(meta(s).state_rev);
    return ok(reviewRequiredAssets(s,now,rev));
  }
  if(operation==="asset/update"){
    const requestId=str(b.request_id);if(!requestId||!/^[A-Za-z0-9._:-]{1,128}$/.test(requestId))return fail(400,"INVALID_REQUEST_ID");
    if(typeof b.expected_asset_revision!=="number"||!Number.isInteger(b.expected_asset_revision)||b.expected_asset_revision<0)return fail(400,"INVALID_EXPECTED_ASSET_REVISION");
    const expected=b.expected_asset_revision;
    if(b.serial!==undefined&&(typeof b.serial!=="string"||!b.serial.trim()))return fail(400,"INVALID_SERIAL");
    if(b.device_key!==undefined&&(typeof b.device_key!=="string"||!keyRe.test(b.device_key)))return fail(400,"INVALID_DEVICE_KEY");
    const serial=typeof b.serial==="string"?b.serial.trim():"";
    const key=typeof b.device_key==="string"?b.device_key:"";
    const bySerial=serial?canonicalAsset(s,serial):undefined;
    const byKey=key?first(s,"SELECT * FROM pdam_asset WHERE device_key=?",key):undefined;
    if(serial&&key){
      if(!bySerial&&!byKey)return fail(404,"NOT_FOUND");
      if(!bySerial||!byKey||str(bySerial.asset_id)!==str(byKey.asset_id)){
        return {status:409,body:{ok:false,error:"DEVICE_MISMATCH",error_code:"DEVICE_MISMATCH"}};
      }
    }
    const row=bySerial||byKey;
    if(!row)return fail(404,"NOT_FOUND");
    if(b.physical_state!==undefined){
      if(typeof b.physical_state!=="string")return fail(400,"INVALID_ASSET_STATE");
    }
    const rawCond=b.physical_state!==undefined?b.physical_state:(b.condition_state??b.condition);
    const physicalState=normalizeConditionState(rawCond);
    if(b.physical_state!==undefined&&!physicalState)return fail(400,"INVALID_ASSET_STATE");
    let desired:string|undefined;
    if(b.asset_state!==undefined){
      if(typeof b.asset_state!=="string"||!['AVAILABLE','LENT_OUT','SENT_FOR_REPAIR','DAMAGED_AT_DC'].includes(b.asset_state))return fail(400,"INVALID_ASSET_STATE");
      desired=b.asset_state;
    }
    let exterior:string|undefined;
    if(b.exterior!==undefined){
      if(typeof b.exterior!=="string")return {status:400,body:{ok:false,error:"INVALID_ASSET_STATE",error_code:"INVALID_ASSET_STATE"}};
      const normExt=normalizeExteriorInput(b.exterior);
      if(!normExt)return {status:400,body:{ok:false,error:"INVALID_ASSET_STATE",error_code:"INVALID_ASSET_STATE"}};
      exterior=normExt;
    }
    let reviewRequired:boolean|undefined;
    if(b.review_required!==undefined){
      if(typeof b.review_required!=="boolean")return fail(400,"INVALID_ASSET_STATE");
      reviewRequired=b.review_required;
    }
    let expectedManualOnly:boolean|undefined;
    if(b.expected_manual_only!==undefined){
      if(typeof b.expected_manual_only!=="boolean")return fail(400,"INVALID_ASSET_STATE");
      expectedManualOnly=b.expected_manual_only;
    }
    let allowLoanRecall:boolean|undefined;
    if(b.allow_loan_recall!==undefined){
      if(typeof b.allow_loan_recall!=="boolean")return fail(400,"INVALID_ASSET_STATE");
      allowLoanRecall=b.allow_loan_recall;
    }
    if(b.employee_code!==undefined&&b.employee_code!==null&&typeof b.employee_code!=="string")return fail(400,"INVALID_ASSET_STATE");
    if(b.expected_loan_session_id!==undefined&&b.expected_loan_session_id!==null&&typeof b.expected_loan_session_id!=="string")return fail(400,"INVALID_ASSET_STATE");
    if(b.expected_revision!==undefined&&b.expected_revision!==null&&(typeof b.expected_revision!=="number"||!Number.isInteger(b.expected_revision)||b.expected_revision<0))return fail(400,"INVALID_ASSET_STATE");

    // Canonical intent hash preserves the distinction between absent, false, and null.
    const intent:Body={asset_id:str(row.asset_id),expected_asset_revision:expected};
    if(desired!==undefined)intent.asset_state=desired;
    if(exterior!==undefined)intent.exterior=exterior;
    if(physicalState!==undefined)intent.physical_state=physicalState;
    if(reviewRequired!==undefined)intent.review_required=reviewRequired;
    if(expectedManualOnly!==undefined)intent.expected_manual_only=expectedManualOnly;
    if(allowLoanRecall!==undefined)intent.allow_loan_recall=allowLoanRecall;
    if(b.employee_code!==undefined)intent.employee_code=b.employee_code;
    if(b.expected_loan_session_id!==undefined)intent.expected_loan_session_id=b.expected_loan_session_id;
    if(b.expected_revision!==undefined)intent.expected_revision=b.expected_revision;
    const idemKey="asset/update:"+requestId;
    const intentHash=requestHash(intent);

    // Idempotent replay before CAS: return the exact stored original response if actor+intent match.
    const priorIdem=first(s,"SELECT * FROM pdam_idempotency WHERE key=?",idemKey);
    if(priorIdem){
      if(str(priorIdem.actor)!==actor||str(priorIdem.operation)!=="asset/update"||str(priorIdem.request_hash)!==intentHash){
        return {status:409,body:{ok:false,error:"IDEMPOTENCY_CONFLICT",error_code:"IDEMPOTENCY_CONFLICT"}};
      }
      return {status:Number(priorIdem.status),body:{...(JSON.parse(str(priorIdem.response_json)) as Body),idempotent_replay:true}};
    }
    // Legacy audit row without pdam_idempotency proof: fail safely instead of guessing original payload or re-writing.
    const priorAudit=first(s,"SELECT audit_id FROM pdam_asset_audit WHERE asset_id=? AND request_id=? LIMIT 1",str(row.asset_id),requestId);
    if(priorAudit){
      return {status:409,body:{ok:false,error:"IDEMPOTENCY_CONFLICT",error_code:"IDEMPOTENCY_CONFLICT"}};
    }
    // Validate ALL preconditions BEFORE any write or side effect.
    if(expectedManualOnly===true&&str(row.device_key)!==""){
      return {status:409,body:{ok:false,error_code:"CAS_CONFLICT",reason:"SCOPE_CHANGED"}};
    }
    if(Number(row.asset_revision)!==expected){
      return {status:409,body:{ok:false,error_code:"CAS_CONFLICT"}};
    }
    const d=str(row.device_key)?device(s,str(row.device_key)):undefined, oldSession=d?str(d.session):str(row.loan_session_id), oldLoanRev=d?Number(d.loan_rev):-1;
    if(b.expected_loan_session_id!==undefined&&b.expected_loan_session_id!==null&&str(b.expected_loan_session_id)!==oldSession){
      return {status:409,body:{ok:false,error_code:"CAS_CONFLICT",reason:"LOAN_SESSION_MISMATCH"}};
    }
    if(b.expected_revision!==undefined&&b.expected_revision!==null&&int(b.expected_revision)!==oldLoanRev){
      return {status:409,body:{ok:false,error_code:"CAS_CONFLICT",reason:"LOAN_REVISION_MISMATCH"}};
    }
    // 1A: Never allow transitioning an active MNV session into inter-department LENT_OUT, even if allow_loan_recall is omitted.
    if(oldSession&&desired==="LENT_OUT"){
      return {status:409,body:{ok:false,error:"LOAN_ACTIVE",error_code:"CAS_CONFLICT",reason:"LOAN_ACTIVE"}};
    }
    if(allowLoanRecall===false){
      if(oldSession&&((desired!==undefined&&desired!=="LENT_OUT")||physicalState==="DAMAGED")){
        return {status:409,body:{ok:false,error:"LOAN_ACTIVE",error_code:"CAS_CONFLICT",reason:"LOAN_ACTIVE"}};
      }
    }
    if((desired==="DAMAGED_AT_DC"||physicalState==="DAMAGED")&&oldSession){
      if(!d)return {status:409,body:{ok:false,error_code:"CAS_CONFLICT"}};
      const recall=createCommand(s,{device_key:str(d.device_key),command_type:"RECALL_LOAN",actor,reason:"canonical asset update",expected_loan_session_id:oldSession,expected_revision:oldLoanRev,lock_mode:"NONE",idempotency_key:"asset-recall:"+requestId,payload:{source:"asset/update"}}).command;
      const now=Date.now(),loanRev=addLoanEvent(s,d,true,Math.max(now,Number(d.borrowed_at)),"canonical asset update","RECALL_LOAN",returnedByLabel("manager",actor)),sessionRev=Number(d.session_revision||0)+1,stateRev=bump(s);
      q.exec("UPDATE pdam_device SET last_returned_session=session,session='',employee='',full_name='',contractor='',borrowed_at=0,return_pending=0,return_requested_by='',loan_rev=?,session_revision=?,state_rev=? WHERE device_key=?",loanRev,sessionRev,stateRev,str(d.device_key));
      const changed=writeCanonicalAsset(s,{serial:str(row.serial),asset_state:desired||"DAMAGED_AT_DC",physical_state:physicalState||"DAMAGED",exterior,employee_code:"",loan_session_id:"",recall_state:"RECALLED",review_required:reviewRequired,department_loan_state:"NONE",request_id:requestId,actor,rule:"ASSET_UPDATE_RECALL",expected_revision:expected});
      if(changed.status!==200)throw new RollbackResult(assetError(changed));
      const body=changed.body as Body;
      const result=ok({...body,loan_session_revoked:true,recall_command:recall});
      storeIdempotent(s,actor,"asset/update",intent,idemKey,result);
      return result;
    }
    // 2A: Inter-department LENT_OUT <-> AVAILABLE when no active MNV session.
    let nextDeptState:string|undefined=undefined;
    let nextDeptRev:number|undefined=undefined;
    let appliedRule="ASSET_UPDATE";
    const curDeptState=str(row.department_loan_state)||"NONE";
    const curDeptRev=Number(row.department_loan_rev||0);
    if(!oldSession&&desired==="LENT_OUT"){
      if(d){
        const dk=str(d.device_key);
        if(Number(d.return_pending)===1||str(d.conflict_session)!==""){
          return {status:409,body:{ok:false,error:"OFFLINE_CONFLICT_PENDING",error_code:"CAS_CONFLICT",reason:"OFFLINE_CONFLICT_PENDING"}};
        }
        if(first(s,"SELECT 1 FROM pdam_offline_journal WHERE device_key=? AND pending_reconciliation=1 LIMIT 1",dk)){
          return {status:409,body:{ok:false,error:"OFFLINE_JOURNAL_PENDING",error_code:"CAS_CONFLICT",reason:"OFFLINE_JOURNAL_PENDING"}};
        }
        const ver=deviceLauncherVersion(s,dk,d);
        if(ver&&compareSemver(ver,"0.4.17")<0){
          return {status:409,body:{ok:false,error:"LAUNCHER_UPGRADE_REQUIRED",error_code:"LAUNCHER_UPGRADE_REQUIRED",reason:"DEPARTMENT_LOAN_ACK_UNSUPPORTED",launcher_version:ver}};
        }
        nextDeptState="PENDING_SYNC";
        nextDeptRev=curDeptRev+1;
      }else{
        nextDeptState="ACTIVE";
        nextDeptRev=curDeptRev+1;
      }
      appliedRule="ASSET_DEPT_LOAN";
    }else if(!oldSession&&desired!==undefined&&desired!=="LENT_OUT"&&(curDeptState!=="NONE"||str(row.asset_state)==="LENT_OUT")){
      nextDeptState="NONE";
      nextDeptRev=curDeptRev+1;
      appliedRule=desired==="AVAILABLE"?"ASSET_DEPT_RETURN":"ASSET_UPDATE";
    }
    const changed=writeCanonicalAsset(s,{serial:str(row.serial),asset_state:desired,physical_state:physicalState,exterior,employee_code:desired==="LENT_OUT"?"":(b.employee_code===null?"":(typeof b.employee_code==="string"?b.employee_code||undefined:undefined)),loan_session_id:desired==="LENT_OUT"?"":(oldSession||undefined),department_loan_state:nextDeptState,department_loan_rev:nextDeptRev,request_id:requestId,actor,rule:appliedRule,review_required:reviewRequired,expected_revision:expected});
    const out=assetError(changed);
    if(out.status!==200)throw new RollbackResult(out);
    storeIdempotent(s,actor,"asset/update",intent,idemKey,out);
    return out;
  }
  if(operation==="manual-assets"){
    const rows=q.exec<Row>("SELECT * FROM pdam_manual_asset ORDER BY created_at,serial LIMIT 1001").toArray();
    return ok({assets:rows.slice(0,1000).map(r=>manualAssetView(r,canonicalAsset(s,str(r.serial)))),truncated:rows.length>1000,unmerged:rows.slice(0,1000).filter(r=>Number(r.merged_at)===0).length});
  }
  if(operation==="publish-manual-assets"){
    // Worker accepts this operation only from the authenticated Owner.
    // Validate the entire batch before modifying any asset.
    if(!Array.isArray(b.assets)||!b.assets.length||b.assets.length>100)return fail(400,"INVALID_ASSET_BATCH");
    const assets:{serial:string;state:ConditionState}[]=[],seen=new Set<string>();
    const enrolled=new Set(q.exec<Row>("SELECT serial FROM pdam_device").toArray().map(r=>serialKey(r.serial)));
    for(const item of b.assets){
      if(!item||typeof item!=="object"||Array.isArray(item))return fail(400,"INVALID_ASSET_BATCH");
      const data=item as Body,serial=serialKey(data.serial),state=normalizeConditionState(data.condition_state);
      if(!serial||serial.length>96||serial==="UNKNOWN"||seen.has(serial))return fail(400,"INVALID_SERIAL");
      if(state!=="INTACT"&&state!=="SCREEN_BROKEN")return fail(400,"INVALID_CONDITION");
      if(enrolled.has(serial)||Number(manualAsset(s,serial)?.merged_at||0)>0)return fail(409,"SERIAL_ALREADY_ENROLLED");
      seen.add(serial);assets.push({serial,state});
    }
    for(const {serial,state} of assets){
      const old=manualAsset(s,serial),broken=state==="SCREEN_BROKEN"?1:0,now=Date.now();
      if(old&&str(old.condition_state)===state&&Number(old.broken)===broken&&Number(old.damaged)===0&&first(s,"SELECT serial FROM pdam_manual_projection WHERE serial=? AND retired=0",serial))continue;
      if(old){q.exec("UPDATE pdam_manual_asset SET condition_state=?,broken=?,damaged=0,updated_at=? WHERE serial=?",state,broken,now,serial);}
      else q.exec("INSERT INTO pdam_manual_asset(serial,model,condition_state,broken,damaged,review_required,note,device_key,merged_at,created_by,created_at,updated_at) VALUES(?,'',?,?,0,0,'','',0,?,?,?)",serial,state,broken,actor,now,now);
      publishManualAsset(s,serial);
      auditAdmin(s,actor,"manual-asset-publish","",serial,"asset inventory entry",-1,Number(meta(s).state_rev),"",{condition_state:state});
    }
    return ok({published:assets.length,assets:assets.map(({serial})=>manualAssetView(manualAsset(s,serial)!))});
  }
  if(operation==="add-asset"){
    const serial=serialKey(b.serial);
    if(!serial||serial.length>96||serial==="UNKNOWN")return fail(400,"INVALID_SERIAL");
    // V2.1 fields are validated before any write and applied inside this same
    // admin transaction, so a damaged unit never exists transiently as AVAILABLE.
    const assetState=normalizeAssetStateInput(b.asset_state);
    if(assetState===null)return {status:400,body:{error:"INVALID_ASSET_STATE",error_code:"INVALID_ASSET_STATE"}};
    const exterior=normalizeExteriorInput(b.exterior!==undefined?b.exterior:b.physical_exterior);
    if(exterior===null)return {status:400,body:{error:"INVALID_EXTERIOR",error_code:"INVALID_EXTERIOR"}};
    let state=normalizeConditionState(b.condition_state??b.condition);
    if(!state&&exterior)state=exterior==="SCREEN_BROKEN"?"SCREEN_BROKEN":"INTACT";
    if(!state&&assetState)state=assetState==="DAMAGED_AT_DC"?"DAMAGED":"INTACT";
    if(!state&&(typeof b.broken==="boolean"||typeof b.damaged==="boolean"))state=deriveConditionState(b.broken===true,b.damaged===true);
    if(!state)return fail(400,"INVALID_CONDITION");
    if(exterior&&(state==="SCREEN_BROKEN")!==(exterior==="SCREEN_BROKEN"))return {status:400,body:{error:"INVALID_EXTERIOR",error_code:"INVALID_EXTERIOR"}};
    if(assetState&&state==="DAMAGED"&&(assetState==="AVAILABLE"||assetState==="LENT_OUT"))return {status:400,body:{error:"INVALID_ASSET_STATE",error_code:"INVALID_ASSET_STATE"}};
    const broken=state==="SCREEN_BROKEN"||(state==="DAMAGED"&&b.broken===true),damaged=state==="DAMAGED";
    if((typeof b.broken==="boolean"&&b.broken!==broken)||(typeof b.damaged==="boolean"&&b.damaged!==damaged))return fail(400,"INVALID_CONDITION");
    const alreadyEnrolled=s.storage.sql.exec<Row>("SELECT device_key,serial FROM pdam_device").toArray().find(r=>serialKey(r.serial)===serial);
    if(alreadyEnrolled)return fail(409,"SERIAL_ALREADY_ENROLLED");
    const existing=manualAsset(s,serial),model=str(b.model).trim().slice(0,120),note=str(b.note).trim().slice(0,500),now=Date.now(),review=b.review_required===true?1:0;
    if(existing){
      if(Number(existing.merged_at)>0)return fail(409,"SERIAL_ALREADY_ENROLLED");
      q.exec("UPDATE pdam_manual_asset SET model=?,condition_state=?,broken=?,damaged=?,review_required=?,note=?,updated_at=? WHERE serial=?",model||str(existing.model),state,broken?1:0,damaged?1:0,review,note||str(existing.note),now,serial);
    }else{
      q.exec("INSERT INTO pdam_manual_asset(serial,model,condition_state,broken,damaged,review_required,note,device_key,merged_at,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'',0,?,?,?)",serial,model,state,broken?1:0,damaged?1:0,review,note,actor,now,now);
    }
    const canonical=canonicalAsset(s,serial);
    if((assetState&&str(canonical?.asset_state)!==assetState)||(exterior&&str(canonical?.exterior)!==exterior)){
      const applied=writeCanonicalAsset(s,{serial,asset_state:assetState,exterior,physical_state:state,request_id:"add-asset:"+serial+"@"+now,actor,rule:"ASSET_ADD"});
      if(applied.status!==200)return applied;
    }
    publishManualAsset(s,serial);
    return ok({asset:manualAssetView(manualAsset(s,serial)!,canonicalAsset(s,serial)),created:!existing,device_key:""});
  }
  if(operation==="policy-preview"){
    const pkg=str(b.package_name),cert=str(b.cert_hash);
    if(pkg&&!packageRe.test(pkg))return fail(400,"INVALID_POLICY");
    if(cert&&!keyRe.test(cert))return fail(400,"INVALID_POLICY");
    const summary=policyExceptionSummary(s),total=summary.total_devices;
    let ruleExceptions=summary.exception_devices;
    if(pkg){
      ruleExceptions=Number(first(s,"SELECT COUNT(DISTINCT device_key) AS n FROM pdam_policy WHERE device_key<>'' AND package_name=? AND (?='' OR cert_hash=?)",pkg,cert,cert)?.n||0);
    }
    const globalRule=pkg?first(s,"SELECT allowed FROM pdam_policy WHERE device_key='' AND package_name=? AND (?='' OR cert_hash=?)",pkg,cert,cert):undefined;
    return ok({total_devices:total,global_rule_count:Number(first(s,"SELECT COUNT(*) AS n FROM pdam_policy WHERE device_key=''")?.n||0),exception_devices:summary.exception_devices,exceptions:summary.exceptions,rule_exception_devices:ruleExceptions,affected_count:Math.max(0,total-ruleExceptions),global_rule:globalRule?{allowed:Number(globalRule.allowed)===1}:null,package_name:pkg||null,cert_hash:cert||null});
  }
  if(operation==="condition-review"){
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"PDA_NOT_REGISTERED");
    if(b.expected_revision!==undefined&&int(b.expected_revision)!==Number(d.state_rev))return fail(409,"PDA_STATE_CHANGED");
    const requested=normalizeConditionState(b.condition_state??b.condition);
    if((b.condition_state!==undefined||b.condition!==undefined)&&!requested)return fail(400,"INVALID_CONDITION");
    const result=setCondition(s,d,actor,{condition_state:requested,broken:typeof b.broken==="boolean"?b.broken:undefined,damaged:typeof b.damaged==="boolean"?b.damaged:undefined,review_required:b.review_required===true});
    if(result.status===200){
      const canonical=syncCanonicalFromDevice(s,d,actor,str(b.request_id)||crypto.randomUUID(),"LEGACY_CONDITION_REVIEW",requested);
      if(canonical&&canonical.status!==200)return canonical;
    }
    if(result.status===200)auditAdmin(s,actor,"condition-review",key,str(d.serial),str(b.reason).trim().slice(0,500),int(b.expected_revision),Number((result.body as Body).state_rev||0),"",{result:result.body});
    return result;
  }
  if(operation==="force-return"){
    const modeRaw=str(b.mode).trim().toLowerCase();
    if(modeRaw&&modeRaw!=="server_immediate")return fail(400,"INVALID_FORCE_RETURN_MODE");
    const pre=forcedPrelude(s,actor,operation,b);if("status" in pre)return pre;
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"PDA_NOT_REGISTERED");
    if(modeRaw==="server_immediate"){
      const expectedSession=str(b.expected_loan_session_id).trim();
      if(!expectedSession)return fail(400,"EXPECTED_LOAN_SESSION_REQUIRED");
      const expectedLoanRev=int(b.expected_loan_rev);
      if(expectedLoanRev<0)return fail(400,"INVALID_EXPECTED_LOAN_REVISION");
      const expectedStateRev=int(b.expected_revision);
      if(expectedStateRev<0)return fail(400,"INVALID_EXPECTED_REVISION");
      if(!str(d.session)){
        if(expectedStateRev!==Number(d.state_rev)||expectedLoanRev!==Number(d.loan_rev))return fail(409,"PDA_STATE_CHANGED");
        return fail(409,"NO_ACTIVE_LOAN");
      }
      if(str(d.session)!==expectedSession||Number(d.loan_rev)!==expectedLoanRev||Number(d.state_rev)!==expectedStateRev)return fail(409,"PDA_STATE_CHANGED");
      // PACK8 Owner B2: server_immediate closes on Service AND enqueues Báo hàng 1291 picker revoke; never trust client skip flags.
      const closed=closeLoanImmediatelyOnServer(s,d,actor,pre.reason,"FORCED_RETURN",false,"force-return:"+pre.key,"SERVER_IMMEDIATE_FORCE_RETURN");
      const pickerRevoke=pickerRevokeSummaryForSession(s,key,closed.closedSession)||{outbox_id:"",idempotency_key:"",status:"NO_VERIFIED_BINDING",attempts:0,last_error:"",dispatched_at:0};
      const result=ok({device_key:key,mode:"server_immediate",returned:true,server_closed:true,device_synced:false,closed_session:closed.closedSession,closed_employee:closed.closedEmployee,loan_rev:closed.loanRev,session_revision:closed.sessionRev,picker_revoke_status:pickerRevoke.status,picker_revoke:pickerRevoke,reason:pre.reason,state_rev:closed.stateRev});
      auditAdmin(s,actor,"force-return-immediate",key,str(d.serial),pre.reason,expectedStateRev,closed.stateRev,pre.key,{mode:"server_immediate",closed_session:closed.closedSession,closed_employee:closed.closedEmployee,expected_loan_rev:expectedLoanRev,loan_rev:closed.loanRev,session_revision:closed.sessionRev,skip_picker_revoke:false,picker_revoke_status:pickerRevoke.status,picker_revoke_outbox_id:pickerRevoke.outbox_id});
      storeIdempotent(s,actor,operation,b,pre.key,result);return result;
    }
    if(int(b.expected_revision)!==Number(d.state_rev))return fail(409,"PDA_STATE_CHANGED");
    if(!str(d.session)){
      const result=ok({device_key:key,returned:false,already_idle:true,loan_rev:Number(d.loan_rev),session_revision:Number(d.session_revision||0),reason:pre.reason,state_rev:Number(d.state_rev)});
      storeIdempotent(s,actor,operation,b,pre.key,result);return result;
    }
    const closed=closeLoanImmediatelyOnServer(s,d,actor,pre.reason,"FORCED_RETURN",false,"force-return:"+pre.key,"LEGACY_FORCE_RETURN");
    const result=ok({device_key:key,returned:true,loan_rev:closed.loanRev,session_revision:closed.sessionRev,reason:pre.reason,state_rev:closed.stateRev});
    auditAdmin(s,actor,operation,key,str(d.serial),pre.reason,int(b.expected_revision),closed.stateRev,pre.key,{loan_rev:closed.loanRev});
    storeIdempotent(s,actor,operation,b,pre.key,result);return result;
  }
  if(operation==="force-recall"){
    const pre=forcedPrelude(s,actor,operation,b);if("status" in pre)return pre;
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"PDA_NOT_REGISTERED");
    if(int(b.expected_revision)!==Number(d.state_rev))return fail(409,"PDA_STATE_CHANGED");
    let returned=false,loanRev=Number(d.loan_rev),stateRev=Number(d.state_rev),sessionRev=Number(d.session_revision||0)+1;
    if(str(d.session)){
      const now=Date.now();loanRev=addLoanEvent(s,d,true,Math.max(now,Number(d.borrowed_at)),pre.reason,"FORCED_RECALL",returnedByLabel("manager",actor));returned=true;
      q.exec("UPDATE pdam_device SET last_returned_session=session,session='',employee='',full_name='',contractor='',borrowed_at=0,return_pending=0,return_requested_by='',loan_rev=? WHERE device_key=?",loanRev,key);
      q.exec("UPDATE pdam_command SET state='SUPERSEDED',error_code='LOAN_CLOSED' WHERE device_key=? AND command_type='RECALL_LOAN' AND state IN ('QUEUED','SENT','ACKED')",key);
    }
    const revision=bump(s);
    q.exec("INSERT INTO pdam_reapproval(device_key,revision,actor,requested_at,ack_at) VALUES(?,?,?,?,0) ON CONFLICT(device_key) DO UPDATE SET revision=excluded.revision,actor=excluded.actor,requested_at=excluded.requested_at,ack_at=0",key,revision,actor,Date.now());
    q.exec("INSERT OR IGNORE INTO pdam_reapproval_cap(device_key) VALUES(?)",key);
    q.exec("UPDATE pdam_device SET session_revision=?,state_rev=? WHERE device_key=?",sessionRev,revision,key);
    stateRev=revision;
    const result=ok({device_key:key,recalled:true,returned,loan_rev:loanRev,reapproval_pending:true,reapproval_revision:revision,session_revision:sessionRev,reason:pre.reason,state_rev:stateRev});
    auditAdmin(s,actor,operation,key,str(d.serial),pre.reason,int(b.expected_revision),stateRev,pre.key,{loan_rev:loanRev,returned});
    storeIdempotent(s,actor,operation,b,pre.key,result);return result;
  }
  if(operation==="soft-delete"){
    const pre=forcedPrelude(s,actor,operation,b);if("status" in pre)return pre;
    if(!maintenanceActor(s,actor,authHash))return fail(403,"AUTH_DENIED");
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"PDA_NOT_REGISTERED");
    if(int(b.expected_revision)!==Number(d.state_rev))return fail(409,"PDA_STATE_CHANGED");
    // Guard soft-delete: never close an active loan or bypass emergency intent as a normal delete.
    if(str(d.session))return fail(409,"ACTIVE_LOAN");
    if(Number(d.return_pending)===1)return fail(409,"RETURN_PENDING");
    if(str(d.conflict_session))return fail(409,"OFFLINE_CONFLICT_PENDING");
    if(first(s,"SELECT 1 FROM pdam_offline_journal WHERE device_key=? AND pending_reconciliation=1 LIMIT 1",key))return fail(409,"OFFLINE_JOURNAL_PENDING");
    const mode=str(b.mode).trim().toLowerCase();
    if(!reapproval(s,key)&&mode!=="emergency")return fail(409,"EMERGENCY_INTENT_REQUIRED");
    const result=finalizeDeletion(s,key,d,actor,pre.reason,false);
    if(result.status===200){
      const body=result.body as Body;
      auditAdmin(s,actor,operation,key,str(d.serial),pre.reason,int(b.expected_revision),Number(body.delete_revision||0),pre.key,{loan_rev:Number(body.loan_rev||0),session_revision:Number(body.session_revision||0),server_revoked:true,device_acknowledged:false});
      storeIdempotent(s,actor,operation,b,pre.key,result);
    }
    return result;
  }
  if(operation==="launcher-revoke"||operation==="launcher-handover"){
    const pre=forcedPrelude(s,actor,operation,b);if("status" in pre)return pre;
    if(!maintenanceActor(s,actor,authHash))return fail(403,"AUTH_DENIED");
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"PDA_NOT_REGISTERED");
    if(int(b.expected_revision)!==Number(d.state_rev))return fail(409,"PDA_STATE_CHANGED");
    if(!idle(d))return fail(409,"ACTIVE_LOAN");
    const request=admin(s,"maintenance-request",b,actor,authHash);
    if(request.status!==200)return request;
    const revision=bump(s),sessionRev=Number(d.session_revision||0)+1,now=Date.now(),toActor=str(b.to_actor).trim().slice(0,120);
    q.exec("UPDATE pdam_device SET launcher_handover_at=?,launcher_handover_by=?,session_revision=?,state_rev=? WHERE device_key=?",operation==="launcher-handover"?now:0,operation==="launcher-handover"?actor:"",sessionRev,revision,key);
    const body=request.body as Body;
    const result=ok({...body,device_key:key,session_revision:sessionRev,state_rev:revision,reason:pre.reason,...(operation==="launcher-handover"?{handover:{from:str(d.launcher_handover_by),to:toActor||null,by:actor,at:now}}:{revoked:true})});
    auditAdmin(s,actor,operation,key,str(d.serial),pre.reason,int(b.expected_revision),revision,pre.key,{request_id:str(body.requestId),to_actor:toActor});
    storeIdempotent(s,actor,operation,b,pre.key,result);return result;
  }
  if(operation==="audit-list"){
    const rows=q.exec<Row>("SELECT * FROM pdam_admin_audit ORDER BY at DESC,audit_id DESC LIMIT 201").toArray();
    return ok({audit:rows.slice(0,200).map(r=>({audit_id:str(r.audit_id),at:Number(r.at),actor:str(r.actor),action:str(r.action),device_key:str(r.device_key),serial:str(r.serial),reason:str(r.reason),expected_revision:Number(r.expected_revision),result_revision:Number(r.result_revision),idempotency_key:str(r.idempotency_key),detail:JSON.parse(str(r.detail_json)||"{}")})),truncated:rows.length>200});
  }
  if(operation==="command-send"){
    settleExpiredCommands(s,Date.now());
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"PDA_NOT_REGISTERED");
    let type=str(b.command_type).toUpperCase();
    if(!type)type=str(b.lock_mode).toUpperCase()==="SECURITY_LOCK"?"SECURITY_LOCK":"LOCK_DEVICE";
    if(!COMMAND_TYPES.includes(type))return fail(400,"INVALID_COMMAND_TYPE");
    if(type==="REASSIGN_REVOKE_LOCK")return fail(400,"USE_REASSIGN");
    // L10: Block permanent SECURITY_LOCK and LOCK_DEVICE at the backend so EXE 1.0.18 cannot trap APK 0.4.14.
    if(type==="SECURITY_LOCK"||type==="LOCK_DEVICE")return fail(409,"PERMANENT_LOCK_DISABLED");
    const security=type==="SECURITY_LOCK";
    const reason=str(b.reason).trim().slice(0,500);
    const expectedSession=security?"":str(b.expected_loan_session_id??d.session);
    const expectedRevision=security?-1:(b.expected_revision!==undefined?int(b.expected_revision):Number(d.loan_rev));
    if(!security&&expectedRevision<0)return fail(400,"INVALID_EXPECTED_REVISION");
    if(type==="RECALL_LOAN"&&!expectedSession)return fail(409,"NO_ACTIVE_LOAN");
    const idem=str(b.idempotency_key);if(idem&&!/^[A-Za-z0-9._:-]{8,128}$/.test(idem))return fail(400,"INVALID_IDEMPOTENCY_KEY");
    const ttl=int(b.ttl_minutes),expiresAt=int(b.expires_at);
    const lockMode=security?"SECURITY_LOCK":type==="RECALL_LOAN"?"NONE":"CONDITIONAL";
    if(commandIdemConflicts(s,key,idem,{command_type:type,reason,expected_loan_session_id:expectedSession,expected_revision:expectedRevision,lock_mode:lockMode}))return fail(409,"IDEMPOTENCY_CONFLICT");
    const created=createCommand(s,{device_key:key,command_type:type,actor,reason,expected_loan_session_id:expectedSession,expected_revision:expectedRevision,lock_mode:lockMode,expires_at:expiresAt>0?expiresAt:undefined,expires_in_ms:ttl>0?Math.min(ttl*60_000,7*86400_000):undefined,supersede:true,idempotency_key:idem,payload:{source:"admin-command-send"}});
    auditAdmin(s,actor,"command-send",key,str(d.serial),reason,expectedRevision,Number(d.state_rev),idem,{command_id:created.command.command_id,command_type:type,duplicate:!created.created});
    return ok({command:created.command,duplicate:!created.created});
  }
  if(operation==="command-status"){
    settleExpiredCommands(s,Date.now());
    const commandId=str(b.command_id);
    if(commandId){
      const row=first(s,"SELECT * FROM pdam_command WHERE command_id=?",commandId);
      if(!row||!uuidRe.test(commandId))return fail(404,"COMMAND_NOT_FOUND");
      return ok({command:commandView(row)});
    }
    const rows=key?q.exec<Row>("SELECT * FROM pdam_command WHERE device_key=? ORDER BY created_at DESC,command_id LIMIT 101",key).toArray():q.exec<Row>("SELECT * FROM pdam_command ORDER BY created_at DESC,command_id LIMIT 101").toArray();
    return ok({commands:rows.slice(0,100).map(commandView),truncated:rows.length>100});
  }
  if(operation==="sweep")return ok(sweepSockets(s,Date.now()));
  if(operation==="batch"){
    const batchOp=str(b.operation).toLowerCase();
    const keys=b.device_keys;
    if(!["notice","recall","lock"].includes(batchOp))return fail(400,"INVALID_BATCH_OPERATION");
    if(!Array.isArray(keys)||keys.length<1||keys.length>100||new Set(keys).size!==keys.length||keys.some(k=>typeof k!=="string"||!keyRe.test(k)))return fail(400,"INVALID_BATCH_TARGETS");
    const targets=keys as string[];
    if(batchOp==="notice"){
      const messageId=/^[a-f0-9-]{36}$/i.test(str(b.message_id))?str(b.message_id):crypto.randomUUID();
      const ttl=int(b.ttl_minutes);
      const result=admin(s,"notice-send",{...b,client_id:id,message_id:messageId,device_keys:targets,ttl_minutes:ttl>0?ttl:10},actor,authHash);
      if(result.status!==200)return result;
      const body=result.body as Body;
      return ok({operation:"notice",message_id:messageId,results:targets.map(device_key=>({device_key,ok:true,status:"QUEUED"})),accepted:Number(body.accepted||targets.length),expires_at:body.expires_at,duplicate:body.duplicate===true});
    }
    const base=/^[A-Za-z0-9._:-]{8,100}$/.test(str(b.idempotency_key))?str(b.idempotency_key):"batch-"+crypto.randomUUID();
    const results:Body[]=[];
    if(batchOp==="recall"){
      const revisions=b.expected_revisions&&typeof b.expected_revisions==="object"?b.expected_revisions as Body:{};
      const reasonText=str(b.reason).trim(),reason=reasonText.slice(0,500),reasonInvalid=!reasonText||reasonText.length>500||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(reasonText);
      for(const target of targets){
        const d=device(s,target);
        if(!d){results.push({device_key:target,ok:false,status:404,error:"PDA_NOT_REGISTERED"});continue;}
        if(reapproval(s,target)||deleteRequest(s,target)){results.push({device_key:target,ok:false,status:409,error:"PDA_REAPPROVAL_PENDING"});continue;}
        if(reasonInvalid){results.push({device_key:target,ok:false,status:400,error:"REASON_REQUIRED"});continue;}
        const expected=int(revisions[target])>=0?int(revisions[target]):Number(d.state_rev);
        if(expected!==Number(d.state_rev)){results.push({device_key:target,ok:false,status:409,error:"PDA_STATE_CHANGED"});continue;}
        const expectedSession=str(d.session);
        if(!expectedSession){results.push({device_key:target,ok:false,status:409,error:"NO_ACTIVE_LOAN"});continue;}
        const type="RECALL_LOAN",expectedRevision=Number(d.loan_rev),lockMode="NONE",idem=(base+":"+target.slice(0,16)).slice(0,128),payload={source:"admin-batch-recall"};
        if(commandIdemConflicts(s,target,idem,{command_type:type,reason,expected_loan_session_id:expectedSession,expected_revision:expectedRevision,lock_mode:lockMode,payload})){results.push({device_key:target,ok:false,status:409,error:"IDEMPOTENCY_CONFLICT"});continue;}
        const created=createCommand(s,{device_key:target,command_type:type,actor,reason,expected_loan_session_id:expectedSession,expected_revision:expectedRevision,lock_mode:lockMode,supersede:true,idempotency_key:idem,payload});
        results.push({device_key:target,ok:true,status:200,command:created.command,duplicate:!created.created});
      }
      auditAdmin(s,actor,"batch-recall","","",reason,0,0,base,{device_keys:targets,results:results.map(r=>({device_key:r.device_key,ok:r.ok,command_id:(r.command as Body|undefined)?.command_id}))});
      return ok({operation:"recall",results,success_count:results.filter(r=>r.ok===true).length,failure_count:results.filter(r=>r.ok!==true).length});
    }
    const security=str(b.lock_mode).toUpperCase()==="SECURITY_LOCK";
    const reason=str(b.reason).trim().slice(0,500);
    for(const target of targets){
      const d=device(s,target);
      if(!d){results.push({device_key:target,ok:false,status:404,error:"PDA_NOT_REGISTERED"});continue;}
      if(reapproval(s,target)||deleteRequest(s,target)){results.push({device_key:target,ok:false,status:409,error:"PDA_REAPPROVAL_PENDING"});continue;}
      results.push({device_key:target,ok:false,status:409,error:"PERMANENT_LOCK_DISABLED"});
    }
    auditAdmin(s,actor,"batch-lock","","",reason,0,0,base,{device_keys:targets,security_lock:security,results:results.map(r=>({device_key:r.device_key,ok:r.ok,error:r.error}))});
    return ok({operation:"lock",results,success_count:0,failure_count:results.length});
  }
  if(operation==="reassign"){
    const oldKey=str(b.from_device_key??b.old_device_key),newKey=str(b.to_device_key??b.new_device_key);
    if((keyRe.test(oldKey)&&projectionKey(s,oldKey))||(keyRe.test(newKey)&&projectionKey(s,newKey)))return fail(409,"MANUAL_ASSET_NOT_ENROLLED");
    const pre=forcedPrelude(s,actor,operation,b);if("status" in pre)return pre;
    if(!keyRe.test(oldKey)||!keyRe.test(newKey)||oldKey===newKey)return fail(400,"INVALID_REASSIGN_TARGET");
    const old=device(s,oldKey),target=device(s,newKey);
    if(!old||!target)return fail(404,"PDA_NOT_REGISTERED");
    if(int(b.expected_revision)>=0&&int(b.expected_revision)!==Number(old.state_rev))return fail(409,"PDA_STATE_CHANGED");
    if(int(b.to_expected_revision)>=0&&int(b.to_expected_revision)!==Number(target.state_rev))return fail(409,"PDA_STATE_CHANGED");
    if(reapproval(s,oldKey)||deleteRequest(s,oldKey)||reapproval(s,newKey)||deleteRequest(s,newKey))return fail(409,"PDA_REAPPROVAL_PENDING");
    const oldSession=str(old.session);
    if(!oldSession)return fail(409,"SOURCE_NOT_BORROWED");
    const code=str(b.employee_code).trim().toLowerCase();
    if(code&&code!==str(old.employee).toLowerCase())return fail(409,"EMPLOYEE_MISMATCH");
    if(str(old.employee)==="")return fail(409,"SOURCE_NOT_BORROWED");
    if(activeMaintenance(s,oldKey))return fail(409,"PDA_MAINTENANCE_ACTIVE");
    if(!idle(target))return fail(409,"TARGET_NOT_IDLE");
    if(damaged(s,newKey))return fail(409,"PDA_DAMAGED");
    if(activeMaintenance(s,newKey)||isTimedLockActive(s,newKey))return fail(409,"TARGET_NOT_IDLE");
    if(deletionBusy(s,newKey,target))return fail(409,"TARGET_NOT_IDLE");
    const now=Date.now(),reason=pre.reason;
    // 1) Revoke old link, 2) allocate the target PDA, 3) create one atomic
    // conditional REASSIGN_REVOKE_LOCK command for the old PDA. All three happen
    // inside the caller's single admin transactionSync.
    const oldLoanRev=Number(old.loan_rev),oldSessionRev=Number(old.session_revision||0)+1;
    const newSession=crypto.randomUUID(),revokeIdem=("reassign-revoke:"+pre.key).slice(0,128);
    const revokePayload={reassigned_to:newKey,new_session:newSession,employee_code:str(old.employee),trigger:"admin-reassign"};
    if(commandIdemConflicts(s,oldKey,revokeIdem,{command_type:"REASSIGN_REVOKE_LOCK",reason,expected_loan_session_id:oldSession,expected_revision:oldLoanRev,lock_mode:"CONDITIONAL",payload:revokePayload}))return fail(409,"IDEMPOTENCY_CONFLICT");
    const returnedRev=addLoanEvent(s,old,true,Math.max(now,Number(old.borrowed_at)),reason,"REASSIGN_REVOKE",returnedByLabel("manager",actor));
    const borrowRow={...target,session:newSession,employee:str(old.employee),full_name:str(old.full_name),contractor:str(old.contractor),borrowed_at:now};
    const borrowRev=addLoanEvent(s,borrowRow,false,now,"","REASSIGN_ALLOCATE");
    const targetStateRev=bump(s),targetSessionRev=Number(target.session_revision||0)+1;
    q.exec("UPDATE pdam_device SET last_returned_session=session,session='',employee='',full_name='',contractor='',borrowed_at=0,return_pending=0,return_requested_by='',loan_rev=?,session_revision=? WHERE device_key=?",returnedRev,oldSessionRev,oldKey);
    q.exec("UPDATE pdam_device SET session=?,employee=?,full_name=?,contractor=?,borrowed_at=?,loan_rev=?,return_pending=0,session_revision=?,state_rev=? WHERE device_key=?",newSession,str(old.employee),str(old.full_name),str(old.contractor),now,borrowRev,targetSessionRev,targetStateRev,newKey);
    q.exec("UPDATE pdam_command SET state='SUPERSEDED',error_code='LOAN_CLOSED' WHERE device_key=? AND command_type='RECALL_LOAN' AND state IN ('QUEUED','SENT','ACKED')",oldKey);
    const created=createCommand(s,{device_key:oldKey,command_type:"REASSIGN_REVOKE_LOCK",actor,reason,expected_loan_session_id:oldSession,expected_revision:oldLoanRev,lock_mode:"CONDITIONAL",supersede:true,idempotency_key:revokeIdem,payload:revokePayload});
    const oldStateRev=Number(first(s,"SELECT state_rev FROM pdam_device WHERE device_key=?",oldKey)?.state_rev||0);
    const body={device_key:oldKey,from_device_key:oldKey,to_device_key:newKey,transferred:true,employee_code:str(old.employee),old_session:oldSession,old_loan_rev:oldLoanRev,old_session_revision:oldSessionRev,old_state_rev:oldStateRev,new_session:newSession,new_loan_rev:borrowRev,new_session_revision:targetSessionRev,new_state_rev:targetStateRev,expected_loan_session_id:oldSession,revision:oldLoanRev,command:created.command,reason};
    const result=ok(body);
    auditAdmin(s,actor,operation,oldKey,str(old.serial),reason,int(b.expected_revision),oldStateRev,pre.key,{to_device_key:newKey,new_session:newSession,old_session:oldSession,command_id:created.command.command_id,new_loan_rev:borrowRev});
    storeIdempotent(s,actor,operation,b,pre.key,result);return result;
  }
  if(operation==="offline-journal"){
    const pendingOnly=b.pending_only===true;
    const entries=offlineJournalList(s,key,pendingOnly);
    return ok({entries,pending_count:entries.filter(e=>e.pending_reconciliation).length});
  }
  if(operation==="offline-journal-resolve"){
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"PDA_NOT_REGISTERED");
    const result=resolvePendingJournal(s,d,actor,str(b.entry_id));
    if(result.status===200)auditAdmin(s,actor,operation,key,str(d.serial),"",0,Number(d.state_rev),"",{resolved:(result.body as Body).resolved});
    return result;
  }
  if(operation==="delete-device"){
    if(!maintenanceActor(s,actor,authHash))return fail(403,"AUTH_DENIED");
    const modeRaw=str(b.mode).trim().toLowerCase();
    const mode=modeRaw||"normal";
    if(mode!=="normal"&&mode!=="emergency")return fail(400,"INVALID_DELETE_MODE");
    const idemKey=str(b.idempotency_key).trim();
    if(idemKey&&!/^[A-Za-z0-9._:-]{8,128}$/.test(idemKey))return fail(400,"IDEMPOTENCY_KEY_REQUIRED");
    if(idemKey){
      const prior=first(s,"SELECT * FROM pdam_idempotency WHERE key=?",idemKey),hash=requestHash(b);
      if(prior){
        if(str(prior.actor)!==actor||str(prior.operation)!==operation||str(prior.request_hash)!==hash)return fail(409,"IDEMPOTENCY_CONFLICT");
        return {status:Number(prior.status),body:JSON.parse(str(prior.response_json))};
      }
    }
    const proj=key?projectionKey(s,key):undefined;
    if(proj){
      if(Number(proj.retired)===1)return fail(409,"PDA_STATE_CHANGED");
      const serial=str(proj.serial);
      if((str(b.serial)&&str(b.serial)!==serial)||int(b.expected_revision)!==Number(proj.state_rev))return fail(409,"PDA_STATE_CHANGED");
      const reason=str(b.reason).trim()||"admin manual asset delete";
      if(reason.length>500||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(reason))return fail(400,"INVALID_REASON");
      const rev=bump(s);
      q.exec("UPDATE pdam_manual_projection SET retired=1,state_rev=? WHERE snapshot_key=?",rev,key);
      q.exec("DELETE FROM pdam_manual_asset WHERE serial=?",serial);
      q.exec("DELETE FROM pdam_asset WHERE serial=? AND device_key=''",serial);
      auditAdmin(s,actor,"delete-device",key,serial,reason,int(b.expected_revision),rev,idemKey,{manual_asset:true,mode});
      const result=ok({device_key:key,serial,deleted:true,delete_revision:rev,state_rev:rev,manual_asset:true,mode,reason});
      if(idemKey)storeIdempotent(s,actor,operation,b,idemKey,result);
      return result;
    }
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"PDA_NOT_REGISTERED");
    if(int(b.expected_revision)!==Number(d.state_rev)||str(b.serial)!==str(d.serial))return fail(409,"PDA_STATE_CHANGED");
    const reason=str(b.reason).trim();
    if(reason&&(reason.length>500||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(reason)))return fail(400,"INVALID_REASON");
    if(mode==="normal"){
      // Normal delete requires PDA-side safe-delete ACK bound to this registration & revision.
      // Never use the Online flag alone as proof of zero unsent local journal, and never auto-upgrade to emergency.
      if(deleteRequest(s,key))return fail(409,"PDA_DELETE_PENDING");
      if(reapproval(s,key))return fail(409,"PDA_REAPPROVAL_PENDING");
      if(str(d.session))return fail(409,"ACTIVE_LOAN");
      if(Number(d.return_pending)===1)return fail(409,"RETURN_PENDING");
      if(str(d.conflict_session))return fail(409,"OFFLINE_CONFLICT_PENDING");
      if(first(s,"SELECT 1 FROM pdam_offline_journal WHERE device_key=? AND pending_reconciliation=1 LIMIT 1",key))return fail(409,"OFFLINE_JOURNAL_PENDING");
      if(deletionBusy(s,key,d))return fail(409,"PDA_NOT_IDLE");
      const conn=connectivityFor(s,d);
      if(!conn.online||!first(s,"SELECT device_key FROM pdam_delete_cap WHERE device_key=?",key))return fail(409,"PDA_OFFLINE_REQUIRES_EMERGENCY");
      const revision=bump(s);
      q.exec("INSERT INTO pdam_reapproval(device_key,revision,actor,requested_at) VALUES(?,?,?,?)",key,revision,actor,Date.now());
      q.exec("INSERT INTO pdam_delete_request(device_key,revision) VALUES(?,?)",key,revision);
      q.exec("DELETE FROM pdam_pending_device WHERE device_key=?",key);
      q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",revision,key);
      const outResult=ok({device_key:key,serial:str(d.serial),deleted:false,pending:true,delete_pending:true,revision,state_rev:revision,mode:"normal",server_revoked:false,device_acknowledged:false});
      auditAdmin(s,actor,"delete-device-request",key,str(d.serial),reason||"admin safe delete request",int(b.expected_revision),revision,idemKey,{mode:"normal",pending:true,server_revoked:false,device_acknowledged:false});
      if(idemKey)storeIdempotent(s,actor,operation,b,idemKey,outResult);
      return outResult;
    }
    // Emergency revoke requires explicit reason + idempotency_key. Allowed even if reapproval/delete_request is pending.
    if(!reason)return fail(400,"REASON_REQUIRED");
    if(!idemKey)return fail(400,"IDEMPOTENCY_KEY_REQUIRED");
    const hadActiveLoan=!!str(d.session);
    const effectiveReason=reason;
    const result=finalizeDeletion(s,key,d,actor,effectiveReason,false);
    if(result.status===200){
      const body=result.body as Body;
      const outBody={...body,mode};
      const outResult={status:200,body:outBody};
      auditAdmin(s,actor,"delete-device",key,str(d.serial),effectiveReason,int(b.expected_revision),Number(body.delete_revision||0),idemKey,{mode,had_active_loan:hadActiveLoan,loan_rev:Number(body.loan_rev||0),session_revision:Number(body.session_revision||0),server_revoked:true,device_acknowledged:false});
      if(idemKey)storeIdempotent(s,actor,operation,b,idemKey,outResult);
      return outResult;
    }
    return result;
  }
  if(operation==="reset-device-approval"){
    const d=device(s,key);
    if(!d||!keyRe.test(key))return fail(404,"PDA_NOT_REGISTERED");
    if(deleteRequest(s,key))return fail(409,"PDA_DELETE_PENDING");
    if(reapproval(s,key))return ok({pending:true});
    if(int(b.expected_revision)!==Number(d.state_rev))return fail(409,"PDA_STATE_CHANGED");
    if(!idle(d)||activeMaintenance(s,key)||isTimedLockActive(s,key))return fail(409,"PDA_NOT_IDLE");
    if(!first(s,"SELECT device_key FROM pdam_reapproval_cap WHERE device_key=?",key))return fail(409,"PDA_REAPPROVAL_UNSUPPORTED");
    if(first(s,"SELECT t.job_id FROM pdam_apk_target t JOIN pdam_apk a ON a.job_id=t.job_id WHERE t.device_key=? AND a.dispatched=1 AND a.cancelled=0 AND a.expires_at>? AND t.status IN ('pending','downloading','awaiting_confirmation','installing')",key,Date.now()))return fail(409,"APK_DEVICE_BUSY");
    const revision=bump(s);
    q.exec("INSERT INTO pdam_reapproval(device_key,revision,actor,requested_at) VALUES(?,?,?,?)",key,revision,actor,Date.now());
    q.exec("DELETE FROM pdam_pending_device WHERE device_key=?",key);
    q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",revision,key);
    return ok({pending:true,revision});
  }
  if(operation==="pending-devices"){
    q.exec("DELETE FROM pdam_pending_device WHERE expires_at<=?",Date.now());
    return ok({pending:q.exec<Row>("SELECT p.device_key,p.credential_hash,p.serial,p.model,CASE WHEN d.device_key IS NULL THEN 0 ELSE 1 END AS recovery,0 AS reapproval,0 AS reapproval_ack,0 AS reapproval_revision,0 AS delete_pending FROM pdam_pending_device p LEFT JOIN pdam_device d ON d.device_key=p.device_key LEFT JOIN pdam_reapproval a ON a.device_key=p.device_key WHERE a.device_key IS NULL AND (d.device_key IS NULL OR d.credential_hash<>p.credential_hash) UNION ALL SELECT d.device_key,d.credential_hash,d.serial,d.model,0 AS recovery,1 AS reapproval,CASE WHEN a.ack_at>0 THEN 1 ELSE 0 END AS reapproval_ack,a.revision AS reapproval_revision,CASE WHEN x.device_key IS NULL THEN 0 ELSE 1 END AS delete_pending FROM pdam_reapproval a JOIN pdam_device d ON d.device_key=a.device_key LEFT JOIN pdam_delete_request x ON x.device_key=a.device_key ORDER BY serial,credential_hash LIMIT 500").toArray().map(r=>({...r,broken:broken(s,str(r.device_key)),damaged:damaged(s,str(r.device_key))}))});
  }
  if(operation==="approve-device"){
    if(b.broken!==undefined&&typeof b.broken!=="boolean"||b.damaged!==undefined&&typeof b.damaged!=="boolean")return fail(400,"INVALID_CONDITION");
    const digest=str(b.credential_hash);
    if(!keyRe.test(key)||!keyRe.test(digest))return fail(400,"INVALID_ENROLLMENT");
    if(revokedCredential(s,digest)||retiredRepairCredential(s,key,digest))return fail(409,"PDA_CREDENTIAL_REVOKED");
    const reset=reapproval(s,key);
    if(reset){
      const d=device(s,key)!;
      if(!equal(digest,str(d.credential_hash))||!Number(reset.ack_at)||!idle(d)||activeMaintenance(s,key))return fail(409,"PDA_REAPPROVAL_NOT_READY");
      if(b.recover===true||int(b.reapproval_revision)!==Number(reset.revision))return fail(409,"PDA_REAPPROVAL_STALE");
      q.exec("DELETE FROM pdam_reapproval WHERE device_key=?",key);
      q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      if(typeof b.broken==="boolean"||typeof b.damaged==="boolean"){
        const condition=setCondition(s,d,actor,{broken:typeof b.broken==="boolean"?b.broken:undefined,damaged:typeof b.damaged==="boolean"?b.damaged:undefined});
        if(condition.status!==200)return condition;
      }
      const mergedReset=mergeManualAsset(s,str(d.serial),key,actor,str(d.model));
      if(mergedReset)return mergedReset;
      return ok({approved:true,device_key:key});
    }
    const pending=first(s,"SELECT * FROM pdam_pending_device WHERE device_key=? AND credential_hash=? AND expires_at>?",key,digest,Date.now());
    if(!pending)return fail(409,"PDA_REQUEST_EXPIRED");
    const record=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
    if(!record)return fail(404,"PDA_NOT_REGISTERED");
    const info=JSON.parse(str(record.value_json)) as Body;
    if(discoveryIdentity(info)!==str(pending.serial)||str(info.model)!==str(pending.model))return fail(409,"PDA_IDENTITY_CHANGED");
    const existing=device(s,key);
    const pendingManual=manualAsset(s,serialKey(str(pending.serial)));
    if(existing&&!equal(digest,str(existing.credential_hash))){
      if(b.recover!==true||activeMaintenance(s,key)||str(existing.serial)!==str(pending.serial)||str(existing.model)!==str(pending.model))return fail(409,"PDA_RECOVERY_CONFIRMATION_REQUIRED");
      q.exec("UPDATE pdam_device SET credential_hash=?,state_rev=? WHERE device_key=?",digest,bump(s),key);
      // Serial recovery for the SAME device preserves existing timed lock (rebound to new credential),
      // while clearing any pending locate ring command so recovery never triggers a stale ring.
      q.exec("UPDATE pdam_timed_lock SET credential_hash=? WHERE device_key=?",digest,key);
      q.exec("DELETE FROM pdam_locate WHERE device_key=?",key);
    }
    if(!existing){
      const rev=bump(s);
      fleetKey(s);
      q.exec("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev,loan_rev) VALUES(?,?,?,?,?,?)",key,digest,str(pending.serial),str(pending.model),rev,previousLoanRevision(s,key));
    }
    q.exec("DELETE FROM pdam_pending_device WHERE device_key=?",key);
    if(typeof b.broken==="boolean"||typeof b.damaged==="boolean"){
      const condition=setCondition(s,device(s,key)!,actor,{broken:typeof b.broken==="boolean"?b.broken:undefined,damaged:typeof b.damaged==="boolean"?b.damaged:undefined});
      if(condition.status!==200)return condition;
    }
    const merged=mergeManualAsset(s,str(pending.serial),key,actor,str(pending.model));
    if(merged)return merged;
    return ok({approved:true,device_key:key});
  }
  if(operation==="enroll"){
    const digest=str(b.credential_hash);
    if(!keyRe.test(key)||!keyRe.test(digest))return fail(400,"INVALID_ENROLLMENT");
    if(revokedCredential(s,digest))return fail(409,"PDA_CREDENTIAL_REVOKED");
    const record=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
    if(!record)return fail(404,"PDA_NOT_REGISTERED");
    const info=JSON.parse(str(record.value_json)) as Body;
    const existing=device(s,key);
    if(reapproval(s,key))return fail(409,"PDA_REAPPROVAL_PENDING");
    if(existing)return equal(digest,str(existing.credential_hash))?ok({device_key:key,state_rev:Number(existing.state_rev)}):fail(409,"PDA_ALREADY_ENROLLED");
    if(!str(info.serial_normalized)||!str(info.model))return fail(409,"PDA_IDENTITY_INCOMPLETE");
    const rev=bump(s);
    q.exec("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev,loan_rev) VALUES(?,?,?,?,?,?)",key,digest,str(info.serial_normalized),str(info.model),rev,previousLoanRevision(s,key));
    const merged=mergeManualAsset(s,str(info.serial_normalized),key,actor,str(info.model));
    if(merged)return merged;
    canonicalAsset(s,str(info.serial_normalized));
    return ok({device_key:key,state_rev:rev});
  }
  if(operation==="sync"){
    const effectiveOtaTarget=resolveDurableOtaTarget(s,otaTarget);
    const stateCursor=int(b.state_cursor);
    if(stateCursor<0||stateCursor>Number(meta(s).state_rev))return fail(400,"INVALID_STATE_CURSOR");
    const floor=historyFloor(s),ack=Number(m.ack_seq),after=Math.max(ack,floor);
    const events=q.exec<Row>("SELECT seq,payload FROM pdam_events WHERE seq>? ORDER BY seq LIMIT 100",after).toArray();
    const live=q.exec<Row>("SELECT * FROM pdam_device WHERE state_rev>? ORDER BY state_rev LIMIT 100",stateCursor).toArray();
    const deleted=q.exec<Row>("SELECT device_key,state_rev FROM pdam_device_deleted WHERE state_rev>? ORDER BY state_rev LIMIT 100",stateCursor).toArray();
    // A legacy Manager cannot apply removal from its SQLite snapshot.
    // Never silently advance its cursor beyond an unapplied deletion.
    const manual=q.exec<Row>("SELECT p.*,a.model,a.note,a.condition_state,a.broken,a.damaged,a.review_required AS manual_review_required,c.asset_id,c.asset_state,c.exterior,c.review_required AS canonical_review_required,c.asset_revision,c.department_loan_state,c.department_loan_rev FROM pdam_manual_projection p LEFT JOIN pdam_manual_asset a ON a.serial=p.serial LEFT JOIN pdam_asset c ON c.serial=p.serial WHERE p.state_rev>? AND (p.retired=1 OR a.serial IS NOT NULL) AND (?=1 OR ?>0 OR p.retired=0) ORDER BY p.state_rev LIMIT 100",stateCursor,b.delete_v1===true?1:0,stateCursor).toArray();
    if((deleted.length||manual.some(r=>Number(r.retired)===1))&&b.delete_v1!==true)return fail(409,"PDA_MANAGER_UPGRADE_REQUIRED");
    const devices=[...live.map(d=>({...safeDevice(s,d,effectiveOtaTarget),state_rev:Number(d.state_rev)})),...deleted.map(d=>({device_key:d.device_key,state_rev:d.state_rev,deleted:true})),...manual.map(manualProjectionView)].sort((a,b)=>Number(a.state_rev)-Number(b.state_rev)).slice(0,100);
    const delivered=events.length?Number(events[events.length-1].seq):after;
    if(delivered>Number(m.delivered_seq))q.exec("UPDATE pdam_managers SET delivered_seq=? WHERE client_id=?",delivered,id);
    const policy_rev=Number(meta(s).policy_rev);
    // Independent policy cursor: a rule change must be visible even if the
    // app inventory and loan state did not change. Never duplicate device
    // state revisions or send the full fleet policy on unchanged refresh.
    const policy=int(b.policy_rev)!==policy_rev
      ?q.exec<Row>("SELECT device_key,package_name,cert_hash,allowed FROM pdam_policy ORDER BY device_key,package_name,cert_hash LIMIT 10001").toArray():undefined;
    if(policy&&policy.length>10000)return fail(503,"MANAGER_POLICY_TOO_LARGE");
    const archiveCursor=int(b.archive_cursor),archiveSession=str(b.archive_after_session);
    const archive=archiveCursor>=0&&archiveSession.length<=128?q.exec<Row>("SELECT * FROM pdam_history_archive WHERE revision>? OR (revision=? AND session>?) ORDER BY revision,session LIMIT 100",archiveCursor,archiveCursor,archiveSession).toArray():undefined;
    const snapshotRevision=Number(meta(s).state_rev),snapshotAt=Date.now();
    const fleetCtx=buildFleetSnapshotContext(s,snapshotAt);
    const stats=fleetStats(s,fleetCtx);
    const manualCounts=first(s,"SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN merged_at=0 THEN 1 ELSE 0 END),0) AS unmerged FROM pdam_manual_asset")||{};
    return ok({archive,events:events.map(e=>({seq:Number(e.seq),event:JSON.parse(str(e.payload))})),
      devices,state_cursor:devices.length?Number(devices[devices.length-1].state_rev):snapshotRevision,
      snapshot_revision:snapshotRevision,server_now_ms:snapshotAt,
      policy_rev,global_policy_revision:Number(meta(s).global_policy_revision||0),global_package_deny:ownPackageDeny(s,""),policy,history_floor:after,history_gap:ack<floor,more:events.length===100||devices.length===100||archive?.length===100,
      stats,kpi_snapshot:{as_of:snapshotAt,revision:snapshotRevision,values:stats},kpi_v2:fleetKpiV2(s,snapshotAt,fleetCtx),socket_sweep:sweepSockets(s,snapshotAt,false,fleetCtx),
      connectivity:connectivitySummary(s,snapshotAt,fleetCtx),policy_exceptions:policyExceptionSummary(s,fleetCtx),kpi_v21:canonicalKpi(s,snapshotAt,snapshotRevision,effectiveOtaTarget,fleetCtx),
      ota_target:effectiveOtaTarget??{status:"unverified",version:null,version_code:null,release_tag:null,sha256:null,fetched_at:snapshotAt,stale:true},
      delete_modes:["normal","emergency"],
      force_return_modes:["launcher_recall","server_immediate"],
      asset_update_modes:["safe_no_recall","department_loan_v1"],
      timed_lock_modes:["atomic_v1","per_target_v1"],
      timed_lock_v2:true,
      locate_v1:true,
      locate_modes:["locate_v1"],
      notice_revoke_v1:true,
      shift_v1:true,
      shift_codes:[...SHIFT_CODES],
      permission_report_v1:true,
      notice_display_v1:true,
      manual_assets:{unmerged:Number(manualCounts.unmerged||0),total:Number(manualCounts.total||0)}});
  }
  if(operation==="ack"){
    const seq=int(b.seq);
    if(seq<Number(m.ack_seq)||seq>Number(m.delivered_seq))return fail(409,"ACK_OUTSIDE_DELIVERED_RANGE");
    if(seq>Number(m.ack_seq)){q.exec("UPDATE pdam_managers SET ack_seq=? WHERE client_id=?",seq,id);prune(s);}
    return ok({ack_seq:seq});
  }
  if(operation==="limit"){
    const code=str(b.employee_code), limit=int(b.max_devices),e=employee(s,code);
    if(!employeeLookupRe.test(code)||!e||limit<1||limit>100)return fail(400,"INVALID_EMPLOYEE_LIMIT");
    const canonical=str(e.employee_code).toLowerCase(),now=Date.now();
    q.exec("INSERT INTO pdam_employee_limit VALUES(?,?) ON CONFLICT(employee) DO UPDATE SET max_devices=excluded.max_devices",canonical,limit);
    // Legacy limit() is preserved. Any value above 1 becomes an explicit,
    // time-limited multi-device grant with an admin audit row.
    if(limit>1){
      const requested=int(b.expires_at),ttl=int(b.ttl_minutes);
      const expiresAt=requested>now&&requested<=now+30*86400_000?requested:(ttl>0&&ttl<=43200?now+ttl*60_000:now+24*3600_000);
      q.exec("INSERT INTO pdam_multi_device_grant(employee,max_devices,expires_at,granted_by,reason,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(employee) DO UPDATE SET max_devices=excluded.max_devices,expires_at=excluded.expires_at,granted_by=excluded.granted_by,reason=excluded.reason,created_at=excluded.created_at",canonical,limit,expiresAt,actor,"legacy limit multi-device grant",now);
      auditAdmin(s,actor,"multi-device-grant","",canonical,"legacy limit multi-device grant",0,0,"",{employee:canonical,max_devices:limit,expires_at:expiresAt});
      return ok({max_devices:limit,expires_at:expiresAt,multi_device_grant:true});
    }
    q.exec("DELETE FROM pdam_multi_device_grant WHERE employee=?",canonical);
    return ok({max_devices:1});
  }
  if(operation==="multi-device-grant"||operation==="multi-device-revoke"){
    const code=str(b.employee_code),e=employee(s,code);
    if(!employeeLookupRe.test(code)||!e)return fail(400,"INVALID_EMPLOYEE_GRANT");
    const canonical=str(e.employee_code).toLowerCase(),now=Date.now();
    if(operation==="multi-device-revoke"){
      q.exec("DELETE FROM pdam_multi_device_grant WHERE employee=?",canonical);
      auditAdmin(s,actor,"multi-device-revoke","",canonical,str(b.reason).trim().slice(0,500),0,0,"",{employee:canonical});
      return ok({employee_code:str(e.employee_code),revoked:true});
    }
    const maxDevices=int(b.max_devices),ttl=int(b.ttl_minutes),requested=int(b.expires_at),reason=str(b.reason).trim();
    if(maxDevices<2||maxDevices>100)return fail(400,"INVALID_EMPLOYEE_GRANT");
    if(reason.length<3||reason.length>500)return fail(400,"REASON_REQUIRED");
    const expiresAt=requested>now&&requested<=now+30*86400_000?requested:(ttl>0&&ttl<=43200?now+ttl*60_000:now+24*3600_000);
    q.exec("INSERT INTO pdam_multi_device_grant(employee,max_devices,expires_at,granted_by,reason,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(employee) DO UPDATE SET max_devices=excluded.max_devices,expires_at=excluded.expires_at,granted_by=excluded.granted_by,reason=excluded.reason,created_at=excluded.created_at",canonical,maxDevices,expiresAt,actor,reason,now);
    auditAdmin(s,actor,"multi-device-grant","",canonical,reason,0,0,"",{employee:canonical,max_devices:maxDevices,expires_at:expiresAt});
    return ok({employee_code:str(e.employee_code),max_devices:maxDevices,expires_at:expiresAt,granted:true});
  }
  if(operation==="notice-list"){
    const now=Date.now(),isOwner=actor.toLowerCase()==="tamnv2"||currentMaintenanceOwner(s,actor);
    const rawScope=str(b.scope).trim().toLowerCase();
    const scope=rawScope==="history"||rawScope==="all"?rawScope:"active";
    const rawLimit=int(b.limit),limit=rawLimit>=1&&rawLimit<=100?rawLimit:50;
    const rawOffset=int(b.offset),offset=rawOffset>=0&&rawOffset<=10000?rawOffset:0;
    const windowDays=7,cutoff=now-windowDays*24*60*60_000;
    const activeExists="EXISTS (SELECT 1 FROM pdam_notice_target t WHERE t.message_id=m.message_id AND ((t.revoked_at>0 AND t.revoked_ack_at=0) OR (m.expires_at>? AND t.dismissed_at=0 AND t.revoked_at=0)))";
    let fetched:Row[];
    if(scope==="active"){
      fetched=isOwner
        ?q.exec<Row>(`SELECT m.* FROM pdam_notice m WHERE ${activeExists} ORDER BY m.created_at DESC LIMIT ? OFFSET ?`,now,limit+1,offset).toArray()
        :q.exec<Row>(`SELECT m.* FROM pdam_notice m WHERE m.actor=? AND ${activeExists} ORDER BY m.created_at DESC LIMIT ? OFFSET ?`,actor,now,limit+1,offset).toArray();
    }else if(scope==="history"){
      fetched=isOwner
        ?q.exec<Row>(`SELECT m.* FROM pdam_notice m WHERE (m.expires_at>? OR m.created_at>?) AND NOT ${activeExists} ORDER BY m.created_at DESC LIMIT ? OFFSET ?`,cutoff,cutoff,now,limit+1,offset).toArray()
        :q.exec<Row>(`SELECT m.* FROM pdam_notice m WHERE m.actor=? AND (m.expires_at>? OR m.created_at>?) AND NOT ${activeExists} ORDER BY m.created_at DESC LIMIT ? OFFSET ?`,actor,cutoff,cutoff,now,limit+1,offset).toArray();
    }else{
      fetched=isOwner
        ?q.exec<Row>(`SELECT m.* FROM pdam_notice m WHERE (${activeExists} OR m.expires_at>? OR m.created_at>?) ORDER BY CASE WHEN ${activeExists} THEN 0 ELSE 1 END, m.created_at DESC LIMIT ? OFFSET ?`,now,cutoff,cutoff,now,limit+1,offset).toArray()
        :q.exec<Row>(`SELECT m.* FROM pdam_notice m WHERE m.actor=? AND (${activeExists} OR m.expires_at>? OR m.created_at>?) ORDER BY CASE WHEN ${activeExists} THEN 0 ELSE 1 END, m.created_at DESC LIMIT ? OFFSET ?`,actor,now,cutoff,cutoff,now,limit+1,offset).toArray();
    }
    const hasMore=fetched.length>limit;
    const rows=hasMore?fetched.slice(0,limit):fetched;
    const notices=rows.map(m=>{
      const mid=str(m.message_id),exp=Number(m.expires_at);
      const trows=q.exec<Row>("SELECT device_key,sent_at,fallback_notified_at,displayed_at,dismissed_at,revoked_at,revoked_by,revoke_reason,revoked_ack_at,revoke_revision,display_state,display_reason,display_surface,display_updated_at FROM pdam_notice_target WHERE message_id=? ORDER BY device_key",mid).toArray();
      let readCount=0,unreadCount=0,revokePendingCount=0,revokeConfirmedCount=0,expiredCount=0;
      let dispDisplayed=0,dispDeferred=0,dispDeliveredUnrep=0,dispQueuedUnsent=0;
      const targets=trows.map(t=>{
        const dk=str(t.device_key),dev=device(s,dk),ver=dev?deviceLauncherVersion(s,dk,dev):"";
        const conn=dev?connectivityFor(s,dev).connectivity:"OFFLINE";
        const dis=Number(t.dismissed_at)>0,rev=Number(t.revoked_at)>0,revAck=Number(t.revoked_ack_at)>0;
        if(dis)readCount++;
        if(rev&&revAck)revokeConfirmedCount++;
        else if(rev)revokePendingCount++;
        else if(!dis&&now>=exp)expiredCount++;
        else if(!dis)unreadCount++;
        const st=dis?"dismissed":rev?(revAck?"revoked_confirmed":"revoked_pending"):now>=exp?"expired":Number(t.displayed_at)>0?"displayed":Number(t.fallback_notified_at)>0?"fallback_notified":Number(t.sent_at)>0?"sent":"pending";
        const dispStatus=computeNoticeDisplayStatus(t,exp,now);
        if(dispStatus==="DISPLAYED")dispDisplayed++;
        else if(dispStatus==="DEFERRED_BLOCKED")dispDeferred++;
        else if(dispStatus==="DELIVERED_UNREPORTED")dispDeliveredUnrep++;
        else if(dispStatus==="QUEUED_UNSENT")dispQueuedUnsent++;
        return {
          device_key:dk,serial:dev?str(dev.serial):"",launcher_version:ver,connectivity:conn,
          revoke_supported:!ver||compareSemver(ver,"0.4.15")>=0,
          sent_at:Number(t.sent_at),fallback_notified_at:Number(t.fallback_notified_at),
          displayed_at:Number(t.displayed_at),dismissed_at:Number(t.dismissed_at),
          revoked_at:Number(t.revoked_at),revoked_by:str(t.revoked_by),revoke_reason:str(t.revoke_reason),
          revoked_ack_at:Number(t.revoked_ack_at),revoke_revision:Number(t.revoke_revision),
          revoked:rev,status:st,
          display_status:dispStatus,display_reason:str(t.display_reason),display_surface:str(t.display_surface),display_updated_at:Number(t.display_updated_at||0),
        };
      });
      return {
        message_id:mid,actor:str(m.actor),text:str(m.text),ttl_minutes:Number(m.ttl_minutes),
        created_at:Number(m.created_at),expires_at:exp,active:exp>now,
        summary:{total:targets.length,read:readCount,unread:unreadCount,revoke_pending:revokePendingCount,revoke_confirmed:revokeConfirmedCount,expired:expiredCount},
        display_summary:{total:targets.length,displayed:dispDisplayed,deferred_blocked:dispDeferred,delivered_unreported:dispDeliveredUnrep,queued_unsent:dispQueuedUnsent,read:readCount,revoke_pending:revokePendingCount,revoke_confirmed:revokeConfirmedCount,expired:expiredCount},
        targets,
      };
    });
    return ok({notices,server_now_ms:now,scope,limit,offset,has_more:hasMore,history_window_days:windowDays});
  }
  if(operation==="notice-revoke"){
    const messageId=str(b.message_id);
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(messageId))return fail(400,"INVALID_NOTICE_ID");
    const prior=first(s,"SELECT * FROM pdam_notice WHERE message_id=?",messageId),now=Date.now();
    if(!prior)return fail(404,"NOTICE_NOT_FOUND");
    const isOwner=actor.toLowerCase()==="tamnv2"||currentMaintenanceOwner(s,actor);
    if(!isOwner&&str(prior.actor)!==actor)return fail(403,"NOTICE_REVOKE_FORBIDDEN");
    const allTargets=q.exec<Row>("SELECT * FROM pdam_notice_target WHERE message_id=? ORDER BY device_key",messageId).toArray();
    const byKey=new Map<string,Row>();
    for(const t of allTargets)byKey.set(str(t.device_key),t);
    let selectedKeys:string[];
    if(b.device_keys!==undefined){
      if(!Array.isArray(b.device_keys)||b.device_keys.length<1||b.device_keys.length>1000)return fail(400,"INVALID_NOTICE_REVOKE_TARGETS");
      const seen=new Set<string>();
      selectedKeys=[];
      for(const k of b.device_keys){
        if(typeof k!=="string"||!keyRe.test(k)||seen.has(k))return fail(400,"INVALID_NOTICE_REVOKE_TARGETS");
        if(!byKey.has(k))return fail(404,"NOTICE_TARGET_NOT_FOUND");
        seen.add(k);selectedKeys.push(k);
      }
      selectedKeys.sort();
    }else{
      selectedKeys=allTargets.map(t=>str(t.device_key));
    }
    const reason=str(b.reason).trim().slice(0,300)||"manager_revoke";
    const idemRaw=str(b.idempotency_key).trim().slice(0,128);
    const idemKey=idemRaw?("notice-revoke:"+messageId+":"+idemRaw):"";
    if(idemKey){
      const prev=first(s,"SELECT * FROM pdam_idempotency WHERE key=?",idemKey),hash=requestHash({message_id:messageId,device_keys:selectedKeys,reason});
      if(prev){
        if(str(prev.actor)!==actor||str(prev.operation)!=="notice-revoke"||str(prev.request_hash)!==hash)return fail(409,"IDEMPOTENCY_CONFLICT");
        return {status:Number(prev.status),body:{...(JSON.parse(str(prev.response_json)) as Body),idempotent_replay:true}};
      }
    }
    let revokedNow=0,alreadyRevoked=0;
    for(const dk of selectedKeys){
      const t=byKey.get(dk)!;
      if(Number(t.revoked_at)>0){alreadyRevoked++;continue;}
      const nextRev=Number(t.revoke_revision||0)+1;
      q.exec("UPDATE pdam_notice_target SET revoked_at=?,revoked_by=?,revoke_reason=?,revoke_revision=? WHERE message_id=? AND device_key=? AND revoked_at=0",now,actor,reason,nextRev,messageId,dk);
      revokedNow++;
    }
    if(revokedNow>0){
      for(const dk of selectedKeys)q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),dk);
      auditAdmin(s,actor,"notice-revoke",selectedKeys.length===1?selectedKeys[0]:"batch",messageId,reason,0,revokedNow,idemRaw,{message_id:messageId,target_count:selectedKeys.length,revoked_now:revokedNow,already_revoked:alreadyRevoked});
    }
    const freshTargets=q.exec<Row>("SELECT device_key,sent_at,fallback_notified_at,displayed_at,dismissed_at,revoked_at,revoked_by,revoke_reason,revoked_ack_at,revoke_revision,display_state,display_reason,display_surface,display_updated_at FROM pdam_notice_target WHERE message_id=? ORDER BY device_key",messageId).toArray();
    const exp=Number(prior.expires_at);
    let pendingAck=0,confirmedAck=0;
    const outTargets=freshTargets.map(t=>{
      const dk=str(t.device_key),dev=device(s,dk),ver=dev?deviceLauncherVersion(s,dk,dev):"";
      const conn=dev?connectivityFor(s,dev).connectivity:"OFFLINE";
      const dis=Number(t.dismissed_at)>0,rev=Number(t.revoked_at)>0,revAck=Number(t.revoked_ack_at)>0;
      if(rev&&revAck)confirmedAck++;else if(rev)pendingAck++;
      const st=dis?"dismissed":rev?(revAck?"revoked_confirmed":"revoked_pending"):now>=exp?"expired":Number(t.displayed_at)>0?"displayed":Number(t.fallback_notified_at)>0?"fallback_notified":Number(t.sent_at)>0?"sent":"pending";
      const dispStatus=computeNoticeDisplayStatus(t,exp,now);
      return {...t,serial:dev?str(dev.serial):"",launcher_version:ver,connectivity:conn,revoke_supported:!ver||compareSemver(ver,"0.4.15")>=0,revoked:rev,status:st,display_status:dispStatus,display_reason:str(t.display_reason),display_surface:str(t.display_surface),display_updated_at:Number(t.display_updated_at||0)};
    });
    const resp=ok({message_id:messageId,revoked_count:revokedNow,already_revoked_count:alreadyRevoked,pending_ack_count:pendingAck,confirmed_ack_count:confirmedAck,revoked_keys:selectedKeys,targets:outTargets,idempotent_replay:false});
    if(idemKey)storeIdempotent(s,actor,"notice-revoke",{message_id:messageId,device_keys:selectedKeys,reason},idemKey,resp);
    return resp;
  }
  if(operation==="notice-send"||operation==="notice-status"){
    const messageId=str(b.message_id);
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(messageId))return fail(400,"INVALID_NOTICE_ID");
    const prior=first(s,"SELECT * FROM pdam_notice WHERE message_id=?",messageId),now=Date.now();
    if(operation==="notice-status"){
      const isOwner=actor.toLowerCase()==="tamnv2"||currentMaintenanceOwner(s,actor);
      if(!prior||(!isOwner&&str(prior.actor)!==actor))return fail(404,"NOTICE_NOT_FOUND");
      const targets=q.exec<Row>("SELECT device_key,sent_at,fallback_notified_at,displayed_at,dismissed_at,revoked_at,revoked_by,revoke_reason,revoked_ack_at,revoke_revision,display_state,display_reason,display_surface,display_updated_at FROM pdam_notice_target WHERE message_id=? ORDER BY device_key",messageId).toArray();
      return ok({message_id:messageId,actor:str(prior.actor),text:str(prior.text),ttl_minutes:Number(prior.ttl_minutes),created_at:Number(prior.created_at),expires_at:Number(prior.expires_at),targets:targets.map(t=>{
        const dk=str(t.device_key),dev=device(s,dk),ver=dev?deviceLauncherVersion(s,dk,dev):"";
        const conn=dev?connectivityFor(s,dev).connectivity:"OFFLINE";
        const dis=Number(t.dismissed_at)>0,rev=Number(t.revoked_at)>0,revAck=Number(t.revoked_ack_at)>0;
        const st=dis?"dismissed":rev?(revAck?"revoked_confirmed":"revoked_pending"):now>=Number(prior.expires_at)?"expired":Number(t.displayed_at)>0?"displayed":Number(t.fallback_notified_at)>0?"fallback_notified":Number(t.sent_at)>0?"sent":"pending";
        const dispStatus=computeNoticeDisplayStatus(t,Number(prior.expires_at),now);
        return {...t,serial:dev?str(dev.serial):"",launcher_version:ver,connectivity:conn,revoke_supported:!ver||compareSemver(ver,"0.4.15")>=0,revoked:rev,status:st,display_status:dispStatus,display_reason:str(t.display_reason),display_surface:str(t.display_surface),display_updated_at:Number(t.display_updated_at||0)};
      })});
    }
    const message=str(b.text).trim(),keys=b.device_keys,ttl=int(b.ttl_minutes);
    if(!message||message.length>500||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(message)||!Array.isArray(keys)||keys.length<1||keys.length>1000||new Set(keys).size!==keys.length||keys.some(k=>typeof k!=="string"||!keyRe.test(k))||ttl<1||ttl>1440)
      return fail(400,"INVALID_NOTICE");
    const targets=(keys as string[]).slice().sort(),encoded=JSON.stringify(targets);
    if(prior){
      if(str(prior.actor)!==actor||str(prior.text)!==message||str(prior.targets_json)!==encoded||Number(prior.ttl_minutes)!==ttl)return fail(409,"NOTICE_ID_CONFLICT");
      return ok({message_id:messageId,accepted:targets.length,expires_at:Number(prior.expires_at),duplicate:true});
    }
    // Validate every target and queue limit before mutation; offline enrolled PDA may receive later.
    for(const target of targets){
      if(!device(s,target)||activeMaintenance(s,target))return fail(409,"NOTICE_DEVICE_UNAVAILABLE");
      const count=Number(first(s,"SELECT COUNT(*) AS n FROM pdam_notice_target t JOIN pdam_notice m ON m.message_id=t.message_id WHERE t.device_key=? AND t.dismissed_at=0 AND t.revoked_at=0 AND m.expires_at>?",target,now)?.n||0);
      if(count>=20)return fail(409,"NOTICE_QUEUE_FULL");
    }
    // Keep dedup receipts for seven days after expiry, and cap retained data.
    q.exec("DELETE FROM pdam_notice_target WHERE message_id IN (SELECT message_id FROM pdam_notice WHERE expires_at<?)",now-7*24*60*60_000);
    q.exec("DELETE FROM pdam_notice WHERE expires_at<?",now-7*24*60*60_000);
    if(Number(first(s,"SELECT COUNT(*) AS n FROM pdam_notice_target")?.n||0)+targets.length>10000)return fail(503,"NOTICE_STORAGE_LIMIT");
    const expires=now+ttl*60_000;
    q.exec("INSERT INTO pdam_notice VALUES(?,?,?,?,?,?,?)",messageId,actor,message,encoded,ttl,now,expires);
    for(const target of targets)q.exec("INSERT INTO pdam_notice_target(message_id,device_key) VALUES(?,?)",messageId,target);
    for(const target of targets)q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),target);
    return ok({message_id:messageId,accepted:targets.length,expires_at:expires,duplicate:false});
  }
  if(operation==="timed-lock"){
    const keys=b.device_keys;
    const rawMode=str(b.lock_mode).trim().toUpperCase();
    const hasExplicitMode=rawMode.length>0;
    const minutes=b.minutes===undefined?0:int(b.minutes);
    if(hasExplicitMode&&!["TIMED","INDEFINITE","UNLOCK"].includes(rawMode))return fail(400,"INVALID_TIMED_LOCK");
    const lockMode:"TIMED"|"INDEFINITE"|"UNLOCK"=hasExplicitMode?(rawMode as "TIMED"|"INDEFINITE"|"UNLOCK"):(minutes===0?"UNLOCK":"TIMED");
    if(!Array.isArray(keys)||keys.length<1||keys.length>1000||new Set(keys).size!==keys.length||keys.some(k=>typeof k!=="string"||!keyRe.test(k)))
      return fail(400,"INVALID_TIMED_LOCK");
    if(lockMode==="TIMED"&&(minutes<1||minutes>60))return fail(400,"INVALID_TIMED_LOCK");
    if(lockMode==="UNLOCK"&&b.minutes!==undefined&&minutes!==0)return fail(400,"INVALID_TIMED_LOCK");
    if(lockMode==="INDEFINITE"&&b.minutes!==undefined&&minutes!==0)return fail(400,"INVALID_TIMED_LOCK");
    const reqId=str(b.request_id).trim().slice(0,128);
    if(reqId){
      const replay=checkIdempotent(s,actor,"timed-lock",{device_keys:keys,lock_mode:lockMode,minutes,per_target_v1:b.per_target_v1===true},reqId);
      if(replay)return replay;
    }
    const now=Date.now(),targets=keys as string[];
    const durationMs=lockMode==="TIMED"?minutes*60_000:0;
    const timedLockTargetFailure=(target:string):string|null=>{
      if(projectionKey(s,target))return "MANUAL_ASSET_NOT_ENROLLED";
      if(reapproval(s,target))return "PDA_REAPPROVAL_PENDING";
      const d=device(s,target);
      if(!d)return "PDA_NOT_REGISTERED";
      if(deleteRequest(s,target))return "PDA_DELETE_PENDING";
      if(activeMaintenance(s,target))return "PDA_MAINTENANCE_ACTIVE";
      const row=timedLock(s,target);
      if(!row)return "TIMED_LOCK_UNSUPPORTED";
      const v2Cap=Number(row.supports_v2||0)===1;
      if(lockMode==="INDEFINITE"&&!v2Cap)return "TIMED_LOCK_V2_UPGRADE_REQUIRED";
      if(lockMode!=="UNLOCK"&&!v2Cap){
        const conn=connectivityFor(s,d,now);
        const rowFresh=Number(row.seen_at||0)>0&&now-Number(row.seen_at)<=CONNECTIVITY_OFFLINE_MS;
        if(!conn.online&&!rowFresh)return "TIMED_LOCK_OFFLINE_OR_STALE";
      }
      return null;
    };
    const applyTimedLockTarget=(target:string):{revision:number;until_ms:number;status:string;mode:string;expires_at:number}=>{
      const d=device(s,target)!;
      const row=timedLock(s,target)!;
      const v2Cap=Number(row.supports_v2||0)===1;
      const prevCmdStatus=timedLockCommandStatus(row,now);
      const prevActive=activeLockSnapshot(row,now);
      const rev=bump(s);
      if(lockMode==="UNLOCK"){
        const nextStatus=!prevActive.active&&prevCmdStatus==="PENDING_DELIVERY"?"CANCELLED":"UNLOCK_QUEUED";
        q.exec("UPDATE pdam_timed_lock SET revision=revision+1,credential_hash=?,mode='NONE',duration_ms=0,desired_state='UNLOCKED',until_ms=0,queued_at=?,expires_at=0,received_at=0,status=?,reason='MANAGER_UNLOCK',request_id=?,active_revision=0,active_mode='NONE',active_duration_ms=0,active_until_ms=0,active_received_at=0,active_applied_revision=0 WHERE device_key=?",str(d.credential_hash),now,nextStatus,reqId,target);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",rev,target);
        const updated=timedLock(s,target)!;
        return {revision:Number(updated.revision),until_ms:0,status:nextStatus,mode:"NONE",expires_at:0};
      }
      if(v2Cap){
        // V2: preserve any currently effective active_* lock until the replacement revision is
        // actually applied on the device. Pending offline TTL is 24h from server acceptance.
        const pendingExp=now+TIMED_LOCK_PENDING_TTL_MS;
        q.exec("UPDATE pdam_timed_lock SET revision=revision+1,credential_hash=?,mode=?,duration_ms=?,desired_state='LOCKED',until_ms=0,queued_at=?,expires_at=?,received_at=0,status='PENDING_DELIVERY',reason='',request_id=? WHERE device_key=?",str(d.credential_hash),lockMode,durationMs,now,pendingExp,reqId,target);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",rev,target);
        const updated=timedLock(s,target)!;
        return {revision:Number(updated.revision),until_ms:0,status:"PENDING_DELIVERY",mode:lockMode,expires_at:pendingExp};
      }
      // Legacy v1 online finite lock: keep legacy until_ms = now + minutes*60_000 for old APKs.
      const until=now+durationMs;
      q.exec("UPDATE pdam_timed_lock SET revision=revision+1,credential_hash=?,mode='TIMED',duration_ms=?,desired_state='LOCKED',until_ms=?,queued_at=?,expires_at=0,received_at=0,status='PENDING_DELIVERY',reason='',request_id=? WHERE device_key=?",str(d.credential_hash),durationMs,until,now,reqId,target);
      q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",rev,target);
      const updated=timedLock(s,target)!;
      return {revision:Number(updated.revision),until_ms:until,status:"PENDING_DELIVERY",mode:"TIMED",expires_at:0};
    };
    const legacyUntil=lockMode==="TIMED"?now+durationMs:0;
    if(b.per_target_v1===true){
      const revisions:Record<string,number>={};
      const results:{device_key:string;ok:boolean;revision?:number;until_ms?:number;mode?:string;expires_at?:number;status:string;error_code?:string}[]=[];
      let accepted=0,rejected=0;
      for(const target of targets){
        const err=timedLockTargetFailure(target);
        if(err){
          rejected++;
          results.push({device_key:target,ok:false,status:"REJECTED",error_code:err});
          continue;
        }
        const applied=applyTimedLockTarget(target);
        revisions[target]=applied.revision;
        accepted++;
        results.push({device_key:target,ok:true,revision:applied.revision,until_ms:applied.until_ms,mode:applied.mode,expires_at:applied.expires_at,status:applied.status});
      }
      const resp=ok({accepted,rejected,until_ms:legacyUntil,lock_mode:lockMode,server_now_ms:now,revisions,results});
      if(reqId)storeIdempotent(s,actor,"timed-lock",{device_keys:keys,lock_mode:lockMode,minutes,per_target_v1:true},reqId,resp);
      return resp;
    }
    // Legacy atomic all-or-none validation before any write. Never promise a lock for old APKs.
    const failed_targets:{device_key:string;error_code:string}[]=[];
    for(const target of targets){
      const err=timedLockTargetFailure(target);
      if(err)failed_targets.push({device_key:target,error_code:err});
    }
    if(failed_targets.length){
      return {status:409,body:{error:"TIMED_LOCK_UNSUPPORTED_OR_STALE",error_code:"TIMED_LOCK_UNSUPPORTED_OR_STALE",reason_code:failed_targets[0].error_code,failed_targets}};
    }
    const revisions:Record<string,number>={};
    for(const target of targets){
      const applied=applyTimedLockTarget(target);
      revisions[target]=applied.revision;
    }
    const resp=ok({accepted:targets.length,until_ms:legacyUntil,lock_mode:lockMode,server_now_ms:now,revisions});
    if(reqId)storeIdempotent(s,actor,"timed-lock",{device_keys:keys,lock_mode:lockMode,minutes,per_target_v1:false},reqId,resp);
    return resp;
  }
  if(operation==="locate"){
    const rawKeys=Array.isArray(b.device_keys)?b.device_keys:(key?[key]:[]);
    const action=str(b.action).trim().toUpperCase();
    if(!["START","STOP","CANCEL"].includes(action)||!Array.isArray(rawKeys)||rawKeys.length<1||rawKeys.length>100||new Set(rawKeys).size!==rawKeys.length||rawKeys.some(k=>typeof k!=="string"||!keyRe.test(k)))
      return fail(400,"INVALID_LOCATE_REQUEST");
    const reqId=str(b.request_id).trim().slice(0,128);
    if(reqId){
      const replay=checkIdempotent(s,actor,"locate",{device_keys:rawKeys,action},reqId);
      if(replay)return replay;
    }
    const now=Date.now(),targets=rawKeys as string[];
    const locateFailure=(target:string):string|null=>{
      if(projectionKey(s,target))return "MANUAL_ASSET_NOT_ENROLLED";
      if(reapproval(s,target))return "PDA_REAPPROVAL_PENDING";
      const d=device(s,target);
      if(!d)return "PDA_NOT_REGISTERED";
      if(deleteRequest(s,target))return "PDA_DELETE_PENDING";
      if(activeMaintenance(s,target))return "PDA_MAINTENANCE_ACTIVE";
      const row=locateRow(s,target);
      if(!row||Number(row.supports_v1||0)!==1)return "LOCATE_UNSUPPORTED";
      return null;
    };
    const revisions:Record<string,number>={};
    const results:{device_key:string;ok:boolean;revision?:number;desired_state?:string;status:string;error_code?:string}[]=[];
    let accepted=0,rejected=0;
    for(const target of targets){
      const err=locateFailure(target);
      if(err){
        rejected++;
        results.push({device_key:target,ok:false,status:"REJECTED",error_code:err});
        continue;
      }
      const d=device(s,target)!;
      const prev=locateRow(s,target)!;
      const rev=bump(s);
      if(action==="START"){
        // Indefinite offline wait: NO 24h TTL! Persists until delivered, cancelled, or revoked.
        q.exec("UPDATE pdam_locate SET revision=revision+1,credential_hash=?,desired_state='RINGING',status='PENDING_DELIVERY',queued_at=?,started_at=0,ended_at=0,reason='',request_id=? WHERE device_key=?",str(d.credential_hash),now,reqId,target);
      }else{
        const nextStatus=str(prev.status)==="PENDING_DELIVERY"?"CANCELLED":"STOP_QUEUED";
        q.exec("UPDATE pdam_locate SET revision=revision+1,credential_hash=?,desired_state='IDLE',status=?,ended_at=?,reason='MANAGER_STOP',request_id=? WHERE device_key=?",str(d.credential_hash),nextStatus,now,reqId,target);
      }
      q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",rev,target);
      const updated=locateRow(s,target)!;
      const locRev=Number(updated.revision);
      revisions[target]=locRev;
      accepted++;
      results.push({device_key:target,ok:true,revision:locRev,desired_state:str(updated.desired_state),status:str(updated.status)});
    }
    const resp=ok({accepted,rejected,action,server_now_ms:now,revisions,results});
    if(reqId)storeIdempotent(s,actor,"locate",{device_keys:rawKeys,action},reqId,resp);
    return resp;
  }
  if(operation==="policy"){
    const pkg=str(b.package_name),cert=str(b.cert_hash).trim().toLowerCase();
    if((key!==""&&(!keyRe.test(key)||!device(s,key)))||pkg.length>200||!packageRe.test(pkg)||!keyRe.test(cert)||typeof b.allowed!=="boolean")return fail(400,"INVALID_POLICY");
    if(!b.allowed&&PROTECTED_PACKAGES.has(pkg))return {status:400,body:{error:"PROTECTED_PACKAGE_DENY_FORBIDDEN",error_code:"PROTECTED_PACKAGE_DENY_FORBIDDEN",package_name:pkg}};
    if(int(b.expected_revision)!==Number(meta(s).policy_rev))return fail(409,"POLICY_REVISION_CONFLICT");
    const current=first(s,"SELECT allowed FROM pdam_policy WHERE device_key=? AND package_name=? AND cert_hash=?",key,pkg,cert);
    if(current&&Number(current.allowed)===(b.allowed?1:0))return ok({policy_rev:Number(meta(s).policy_rev),global_policy_revision:Number(meta(s).global_policy_revision||0),...(key?{device_policy_revision:Number(device(s,key)?.device_policy_revision||0)}:{})});
    // Legacy policy route preserves pdam_package_deny untouched, while advancing both policy_rev and device_policy_revision.
    q.exec("INSERT INTO pdam_policy VALUES(?,?,?,?) ON CONFLICT(device_key,package_name,cert_hash) DO UPDATE SET allowed=excluded.allowed",key,pkg,cert,b.allowed?1:0);
    bump(s,true);
    if(key===""){
      q.exec("UPDATE pdam_meta SET global_policy_revision=global_policy_revision+1 WHERE id=1");
      q.exec("UPDATE pdam_device SET device_policy_revision=device_policy_revision+1");
    }else{
      q.exec("UPDATE pdam_device SET device_policy_revision=device_policy_revision+1 WHERE device_key=?",key);
    }
    const mNow=meta(s);
    return ok({policy_rev:Number(mNow.policy_rev),global_policy_revision:Number(mNow.global_policy_revision||0),...(key?{device_policy_revision:Number(device(s,key)?.device_policy_revision||0)}:{})});
  }
  if(operation==="policy/batch"){
    return policyBatchAdmin(s,b,actor);
  }
  if(operation==="resolve-conflict"){
    const d=device(s,key);
    if(!d||!str(d.conflict_session)||str(b.session)!==str(d.conflict_session)||int(b.expected_revision)!==Number(d.state_rev))return fail(409,"CONFLICT_RESOLUTION_MISMATCH");
    if(!Number(d.conflict_discard)){
      const rev=bump(s);q.exec("UPDATE pdam_device SET conflict_discard=1,state_rev=? WHERE device_key=?",rev,key);
    }
    return ok({discard_pending:true,session:b.session});
  }
  if(operation==="shift-preview"){
    const rawKeys=b.device_keys;
    if(!Array.isArray(rawKeys)||rawKeys.length<1||rawKeys.length>200)return fail(400,"INVALID_SHIFT_PREVIEW");
    const resolveDate=b.resolve_business_date!==undefined?str(b.resolve_business_date).trim():"";
    if(b.resolve_business_date!==undefined&&!isIsoBusinessDate(resolveDate))return fail(400,"INVALID_BUSINESS_DATE");
    const keys:string[]=[],seen=new Set<string>();
    for(const item of rawKeys){
      if(typeof item!=="string"||!keyRe.test(item)||seen.has(item))return fail(400,"INVALID_SHIFT_PREVIEW");
      seen.add(item);keys.push(item);
    }
    const groupMap=new Map<string,{employee_key:string;employee_code:string;full_name:string;business_date:string;selected_device_keys:string[];selected_sessions:Record<string,string>;unresolved_device_keys:string[];unresolved_sessions:Record<string,string>}>();
    const unresolvedTimeDevices:Body[]=[],skipped:Body[]=[];
    for(const dk of keys){
      const d=device(s,dk);
      if(!d){skipped.push({device_key:dk,reason:"PDA_NOT_REGISTERED"});continue;}
      if(reapproval(s,dk)){skipped.push({device_key:dk,serial:str(d.serial),reason:"PDA_REAPPROVAL_PENDING"});continue;}
      if(deleteRequest(s,dk)){skipped.push({device_key:dk,serial:str(d.serial),reason:"PDA_DELETE_PENDING"});continue;}
      const sess=str(d.session),empCode=str(d.employee);
      if(!sess||!empCode){skipped.push({device_key:dk,serial:str(d.serial),reason:"PDA_IDLE_NO_SESSION"});continue;}
      const sv=deviceShiftView(s,d);
      if(!sv.shift_business_date){
        if(!resolveDate){
          unresolvedTimeDevices.push({device_key:dk,serial:str(d.serial),session:sess,employee_code:empCode,full_name:str(d.full_name),shift_status:sv.shift_status,shift_status_label:sv.shift_status_label,shift_time_verified:false});
          continue;
        }
        const empKey=empCode.toLowerCase(),gKey=`${empKey}|${resolveDate}`;
        let g=groupMap.get(gKey);
        if(!g){
          g={employee_key:empKey,employee_code:empCode,full_name:str(d.full_name),business_date:resolveDate,selected_device_keys:[],selected_sessions:{},unresolved_device_keys:[],unresolved_sessions:{}};
          groupMap.set(gKey,g);
        }
        g.selected_device_keys.push(dk);
        g.selected_sessions[dk]=sess;
        g.unresolved_device_keys.push(dk);
        g.unresolved_sessions[dk]=sess;
        continue;
      }
      const empKey=empCode.toLowerCase(),gKey=`${empKey}|${sv.shift_business_date}`;
      let g=groupMap.get(gKey);
      if(!g){
        g={employee_key:empKey,employee_code:empCode,full_name:str(d.full_name),business_date:sv.shift_business_date,selected_device_keys:[],selected_sessions:{},unresolved_device_keys:[],unresolved_sessions:{}};
        groupMap.set(gKey,g);
      }
      g.selected_device_keys.push(dk);
      g.selected_sessions[dk]=sess;
    }
    const groups:Body[]=[];
    const allAffectedSet=new Set<string>();
    const extraAffectedSet=new Set<string>();
    const empSet=new Set<string>();
    for(const g of groupMap.values()){
      const allActive=activeDevicesForEmployeeDate(s,g.employee_key,g.business_date).filter(dev=>!reapproval(s,str(dev.device_key))&&!deleteRequest(s,str(dev.device_key)));
      const allSessions:Record<string,string>={};
      const allKeySet=new Set<string>();
      for(const dev of allActive){const k=str(dev.device_key);allKeySet.add(k);allSessions[k]=str(dev.session);}
      for(const k of g.unresolved_device_keys){allKeySet.add(k);allSessions[k]=g.unresolved_sessions[k];}
      const allKeys=Array.from(allKeySet).sort();
      const selSet=new Set(g.selected_device_keys);
      const extraKeys=allKeys.filter(k=>!selSet.has(k));
      for(const k of allKeys)allAffectedSet.add(k);
      for(const k of extraKeys)extraAffectedSet.add(k);
      empSet.add(g.employee_key);
      const sh=employeeShiftRow(s,g.employee_key,g.business_date);
      const curCode=sh?str(sh.shift_code):null;
      const curRev=sh?Number(sh.shift_revision||1):0;
      groups.push({
        employee_code:g.employee_code,
        full_name:g.full_name,
        business_date:g.business_date,
        current_shift_code:curCode,
        current_shift_label:shiftLabel(curCode),
        current_shift_revision:curRev,
        selected_device_keys:g.selected_device_keys.slice().sort(),
        extra_device_keys:extraKeys,
        all_device_keys:allKeys,
        total_affected_devices:allKeys.length,
        selected_sessions:g.selected_sessions,
        all_sessions:allSessions,
        unresolved_device_keys:g.unresolved_device_keys.slice().sort(),
        unresolved_sessions:g.unresolved_sessions,
      });
    }
    groups.sort((x,y)=>str(x.employee_code).localeCompare(str(y.employee_code))||str(x.business_date).localeCompare(str(y.business_date)));
    return ok({
      timezone:SHIFT_TIMEZONE,
      allowed_shifts:[...SHIFT_CODES],
      ...(resolveDate?{resolve_business_date:resolveDate}:{}),
      server_now_ms:Date.now(),
      summary:{
        selected_device_count:keys.length,
        group_count:groups.length,
        affected_employee_count:empSet.size,
        total_affected_device_count:allAffectedSet.size,
        extra_affected_device_count:extraAffectedSet.size,
        unresolved_time_count:unresolvedTimeDevices.length,
        skipped_count:skipped.length,
      },
      groups,
      unresolved_time_devices:unresolvedTimeDevices,
      skipped,
    });
  }
  if(operation==="shift-change"){
    const shiftCode=parseShiftCode(b.shift_code);
    if(!shiftCode)return fail(400,"INVALID_SHIFT_CODE");
    const reason=str(b.reason).trim().slice(0,300);
    const idemRaw=str(b.idempotency_key).trim();
    if(!idemRaw||idemRaw.length>128)return fail(400,"IDEMPOTENCY_KEY_REQUIRED");
    if(b.device_keys!==undefined||!Array.isArray(b.groups))return fail(400,"SHIFT_PREVIEW_REQUIRED");
    const rawGroups=b.groups as unknown[];
    if(rawGroups.length<1||rawGroups.length>200)return fail(400,"INVALID_SHIFT_CHANGE");
    type ValidatedShiftGroup={
      employee_key:string;
      employee_code:string;
      business_date:string;
      expected_shift_revision:number;
      expected_device_keys:string[];
      expected_sessions:Record<string,string>;
      resolve_device_keys:string[];
    };
    const validatedGroups:ValidatedShiftGroup[]=[];
    const seenGroup=new Set<string>();
    const seenDevicesAcrossGroups=new Set<string>();
    // Validate EVERY group structurally BEFORE checking DB or performing ANY write.
    for(const item of rawGroups){
      if(!item||typeof item!=="object"||Array.isArray(item))return fail(400,"INVALID_SHIFT_CHANGE");
      const g=item as Body;
      const empRaw=str(g.employee_code).trim(),bd=str(g.business_date).trim();
      if(!employeeLookupRe.test(empRaw)||!isIsoBusinessDate(bd))return fail(400,"INVALID_SHIFT_CHANGE");
      const expRev=int(g.expected_shift_revision);
      if(expRev<0)return fail(400,"EXPECTED_SHIFT_REVISION_REQUIRED");
      if(!Array.isArray(g.expected_device_keys)||g.expected_device_keys.length<1||g.expected_device_keys.length>200)return fail(400,"EXPECTED_DEVICE_KEYS_REQUIRED");
      const expKeySet=new Set<string>();
      for(const k of g.expected_device_keys){
        if(typeof k!=="string"||!keyRe.test(k)||expKeySet.has(k))return fail(400,"INVALID_EXPECTED_DEVICE_KEYS");
        expKeySet.add(k);
      }
      if(!g.expected_sessions||typeof g.expected_sessions!=="object"||Array.isArray(g.expected_sessions))return fail(400,"EXPECTED_SESSIONS_REQUIRED");
      const sessEntries=Object.entries(g.expected_sessions as Body);
      if(sessEntries.length!==expKeySet.size)return fail(400,"EXPECTED_SESSIONS_MISMATCH");
      const expSessions:Record<string,string>={};
      for(const [dk,sessVal] of sessEntries){
        if(!expKeySet.has(dk)||typeof sessVal!=="string"||!sessVal.trim()||sessVal.length>128)return fail(400,"INVALID_EXPECTED_SESSIONS");
        expSessions[dk]=sessVal;
      }
      const resolveKeys:string[]=[];
      if(g.resolve_device_keys!==undefined){
        if(!Array.isArray(g.resolve_device_keys)||g.resolve_device_keys.length>expKeySet.size)return fail(400,"INVALID_RESOLVE_DEVICE_KEYS");
        const rSet=new Set<string>();
        for(const rk of g.resolve_device_keys){
          if(typeof rk!=="string"||!expKeySet.has(rk)||rSet.has(rk))return fail(400,"INVALID_RESOLVE_DEVICE_KEYS");
          rSet.add(rk);resolveKeys.push(rk);
        }
      }
      const emp=employee(s,empRaw);
      const canonical=emp?str(emp.employee_code):empRaw;
      const empKey=canonical.toLowerCase(),gId=`${empKey}|${bd}`;
      if(seenGroup.has(gId))return fail(400,"DUPLICATE_SHIFT_GROUP");
      seenGroup.add(gId);
      for(const dk of expKeySet){
        if(seenDevicesAcrossGroups.has(dk))return fail(400,"DUPLICATE_DEVICE_IN_SHIFT_GROUPS");
        seenDevicesAcrossGroups.add(dk);
      }
      validatedGroups.push({
        employee_key:empKey,
        employee_code:canonical,
        business_date:bd,
        expected_shift_revision:expRev,
        expected_device_keys:Array.from(expKeySet).sort(),
        expected_sessions:expSessions,
        resolve_device_keys:resolveKeys.sort(),
      });
    }
    const idemKey="shift-change:"+idemRaw;
    const reqSig={shift_code:shiftCode,groups:validatedGroups,reason};
    const prevIdem=first(s,"SELECT * FROM pdam_idempotency WHERE key=?",idemKey),sigHash=requestHash(reqSig);
    if(prevIdem){
      if(str(prevIdem.actor)!==actor||str(prevIdem.operation)!=="shift-change"||str(prevIdem.request_hash)!==sigHash)return fail(409,"IDEMPOTENCY_CONFLICT");
      return {status:Number(prevIdem.status),body:{...(JSON.parse(str(prevIdem.response_json)) as Body),idempotent_replay:true}};
    }
    const now=Date.now();
    const updatedGroups:Body[]=[],noopGroups:Body[]=[],skippedGroups:Body[]=[];
    const affectedDeviceKeys=new Set<string>();
    for(const g of validatedGroups){
      const resolveSet=new Set(g.resolve_device_keys);
      let groupSkipReason="";
      let groupSkipExtra:Body={};
      // 1. Verify every expected device is eligible, active, same MNV, exact same session, and resolution state matches preview.
      for(const dk of g.expected_device_keys){
        const dev=device(s,dk);
        if(!dev||reapproval(s,dk)||deleteRequest(s,dk)){groupSkipReason="DEVICE_NOT_ELIGIBLE";groupSkipExtra={device_key:dk};break;}
        const curSess=str(dev.session),curEmp=str(dev.employee);
        if(!curSess||curSess!==g.expected_sessions[dk]||curEmp.toLowerCase()!==g.employee_key){
          groupSkipReason="DEVICE_SESSION_CHANGED";groupSkipExtra={device_key:dk};break;
        }
        const sv=deviceShiftView(s,dev);
        if(resolveSet.has(dk)){
          if(sv.shift_business_date!==null){
            groupSkipReason="UNRESOLVED_DEVICE_ALREADY_RESOLVED";groupSkipExtra={device_key:dk,current_business_date:sv.shift_business_date};break;
          }
        }else{
          if(sv.shift_business_date!==g.business_date){
            groupSkipReason="DEVICE_SESSION_CHANGED";groupSkipExtra={device_key:dk,current_business_date:sv.shift_business_date};break;
          }
        }
      }
      if(groupSkipReason){
        skippedGroups.push({employee_code:g.employee_code,business_date:g.business_date,reason:groupSkipReason,...groupSkipExtra});
        continue;
      }
      // 2. Verify exact two-way membership of the group (including any extra devices outside Manager's selection!).
      const currentBoundDevs=activeDevicesForEmployeeDate(s,g.employee_key,g.business_date).filter(dev=>!reapproval(s,str(dev.device_key))&&!deleteRequest(s,str(dev.device_key)));
      const currentUnionSet=new Set<string>(currentBoundDevs.map(dev=>str(dev.device_key)));
      for(const rk of g.resolve_device_keys)currentUnionSet.add(rk);
      const currentUnionKeys=Array.from(currentUnionSet).sort();
      if(currentUnionKeys.length!==g.expected_device_keys.length||currentUnionKeys.some((k,i)=>k!==g.expected_device_keys[i])){
        skippedGroups.push({employee_code:g.employee_code,business_date:g.business_date,reason:"GROUP_MEMBERSHIP_CHANGED",current_device_keys:currentUnionKeys});
        continue;
      }
      // 3. Verify shift revision matches preview exactly.
      const curSh=employeeShiftRow(s,g.employee_key,g.business_date);
      const curRev=curSh?Number(curSh.shift_revision||1):0;
      const curCode=curSh?str(curSh.shift_code):"";
      if(g.expected_shift_revision!==curRev){
        skippedGroups.push({employee_code:g.employee_code,business_date:g.business_date,reason:"SHIFT_REVISION_CONFLICT",current_shift_code:curCode||null,current_shift_revision:curRev});
        continue;
      }
      // 4. All preconditions for this group passed -> apply atomically.
      if(curCode===shiftCode&&g.resolve_device_keys.length===0){
        noopGroups.push({employee_code:g.employee_code,business_date:g.business_date,shift_code:shiftCode,shift_label:shiftLabel(shiftCode),shift_revision:curRev,affected_device_keys:currentUnionKeys});
        continue;
      }
      // Bind Manager-confirmed business date for unresolved sessions WITHOUT marking event time as verified!
      for(const rk of g.resolve_device_keys){
        const sessId=g.expected_sessions[rk];
        const existingLss=sessionShiftRow(s,sessId);
        if(existingLss){
          q.exec("UPDATE pdam_loan_session_shift SET business_date=?,business_date_source='MANAGER_CONFIRMED',time_verified=0,shift_status='ASSIGNED',updated_at=? WHERE session_id=?",g.business_date,now,sessId);
        }else{
          q.exec("INSERT INTO pdam_loan_session_shift(session_id,device_key,employee_key,employee_code,business_date,business_date_source,shift_status,time_verified,continued_from_previous_day,started_at,ended_at,end_time_verified,source,created_at,updated_at) VALUES(?,?,?,?,?,'MANAGER_CONFIRMED','ASSIGNED',0,0,0,0,0,'MANAGER_RESOLVED',?,?)",sessId,rk,g.employee_key,g.employee_code,g.business_date,now,now);
        }
      }
      const shiftChanged=curCode!==shiftCode;
      const nextRev=shiftChanged?curRev+1:curRev;
      if(curSh){
        if(shiftChanged)q.exec("UPDATE pdam_employee_shift SET shift_code=?,shift_revision=?,source='MANAGER',updated_by=?,updated_at=? WHERE employee_key=? AND business_date=?",shiftCode,nextRev,actor,now,g.employee_key,g.business_date);
      }else{
        q.exec("INSERT INTO pdam_employee_shift(employee_key,employee_code,business_date,shift_code,shift_revision,source,updated_by,updated_at,created_at) VALUES(?,?,?,?,1,'MANAGER',?,?,?)",g.employee_key,g.employee_code,g.business_date,shiftCode,actor,now,now);
      }
      q.exec("UPDATE pdam_loan_session_shift SET shift_status='ASSIGNED',updated_at=? WHERE employee_key=? AND business_date=? AND ended_at=0",now,g.employee_key,g.business_date);
      const bumped=bumpDevicesForEmployeeDate(s,g.employee_key,g.business_date);
      for(const dk of bumped)affectedDeviceKeys.add(dk);
      const auditAction=g.resolve_device_keys.length>0?(shiftChanged?"MANAGER_SHIFT_RESOLVE_CHANGE":"MANAGER_SHIFT_RESOLVE_BIND"):"MANAGER_SHIFT_CHANGE";
      auditShiftChange(s,actor,auditAction,g.employee_key,g.employee_code,g.business_date,curCode,shiftCode,curRev,nextRev,idemRaw,reason,{affected_device_keys:bumped,resolved_device_keys:g.resolve_device_keys},now);
      updatedGroups.push({
        employee_code:g.employee_code,
        business_date:g.business_date,
        previous_shift_code:curCode||null,
        new_shift_code:shiftCode,
        new_shift_label:shiftLabel(shiftCode),
        previous_shift_revision:curRev,
        new_shift_revision:nextRev,
        shift_revision_unchanged:!shiftChanged,
        affected_device_keys:bumped,
        ...(g.resolve_device_keys.length>0?{resolved_device_keys:g.resolve_device_keys}:{}),
      });
    }
    const resp=ok({
      shift_code:shiftCode,
      shift_label:shiftLabel(shiftCode),
      updated_groups:updatedGroups,
      noop_groups:noopGroups,
      skipped_groups:skippedGroups,
      affected_device_keys:Array.from(affectedDeviceKeys).sort(),
      idempotent_replay:false,
    });
    storeIdempotent(s,actor,"shift-change",reqSig,idemKey,resp);
    return resp;
  }
  if(operation==="return"){
    const d=device(s,key);
    if(!d)return fail(404,"PDA_NOT_REGISTERED");
    if(!str(d.session)&&str(b.session)&&str(b.session)===str(d.last_returned_session)&&int(b.expected_revision)+1===Number(d.loan_rev))return ok({return_pending:false,returned:true,session:b.session});
    if(!str(d.session)||str(b.session)!==str(d.session)||int(b.expected_revision)!==Number(d.loan_rev))return fail(409,"LOAN_REVISION_CONFLICT");
    if(!Number(d.return_pending)){
      const rev=bump(s);
      q.exec("UPDATE pdam_device SET return_pending=1,return_requested_by=?,state_rev=? WHERE device_key=?",actor,rev,key);
    }
    return ok({return_pending:true,session:d.session});
  }
  return fail(404,"NOT_FOUND");
}
function policyBatchAdmin(s:DurableObjectState,b:Body,actor:string):Result{
  const q=s.storage.sql,id=str(b.client_id),key=str(b.device_key);
  type TargetSpec={device_key:string;expected_device_policy_revision?:number;rules:{package_name:string;cert_hash:string;allowed:boolean}[];package_deny:string[];package_deny_remove:string[]};
  type ScopeSpec={model?:string;asset_state?:string;site?:string};
  const parseScope=(raw:unknown):ScopeSpec|null=>{
    if(raw===undefined||raw===null)return {};
    if(typeof raw!=="object"||Array.isArray(raw))return null;
    const o=raw as Body,out:ScopeSpec={};
    if(o.model!==undefined){const v=str(o.model).trim();if(!v||v.length>120)return null;out.model=v;}
    if(o.asset_state!==undefined){const v=str(o.asset_state).trim().toUpperCase();if(!["AVAILABLE","LENT_OUT","SENT_FOR_REPAIR","DAMAGED_AT_DC"].includes(v))return null;out.asset_state=v;}
    if(o.site!==undefined){const v=str(o.site).trim();if(!v||v.length>120)return null;out.site=v;}
    return out;
  };
  const parseTargets=(body:Body):TargetSpec[]|Result=>{
    const rawTargets:Body[]=Array.isArray(body.targets)?(body.targets as Body[]):Array.isArray(body.device_keys)?(body.device_keys as unknown[]).map(k=>({device_key:k,rules:body.rules,package_deny:body.package_deny,package_deny_remove:body.package_deny_remove,expected_device_policy_revision:(body.expected_revisions&&typeof body.expected_revisions==="object"&&!Array.isArray(body.expected_revisions))?(body.expected_revisions as Body)[str(k)]:undefined})):[];
    if(!rawTargets.length||rawTargets.length>200)return {status:400,body:{error:"INVALID_POLICY_BATCH",error_code:"INVALID_POLICY_BATCH"}};
    const parsed:TargetSpec[]=[],seenKeys=new Set<string>();
    for(const item of rawTargets){
      if(!item||typeof item!=="object"||Array.isArray(item))return {status:400,body:{error:"INVALID_POLICY_BATCH",error_code:"INVALID_POLICY_BATCH"}};
      const dKey=str(item.device_key);
      if(!keyRe.test(dKey)||seenKeys.has(dKey))return {status:400,body:{error:"INVALID_POLICY_BATCH",error_code:"INVALID_POLICY_BATCH"}};
      seenKeys.add(dKey);
      const rules:TargetSpec["rules"]=[];
      if(item.rules!==undefined){
        if(!Array.isArray(item.rules)||item.rules.length>200)return {status:400,body:{error:"INVALID_POLICY",error_code:"INVALID_POLICY"}};
        for(const r of item.rules){
          if(!r||typeof r!=="object"||Array.isArray(r))return {status:400,body:{error:"INVALID_POLICY",error_code:"INVALID_POLICY"}};
          const rb=r as Body,pkg=str(rb.package_name).trim(),cert=str(rb.cert_hash).trim().toLowerCase();
          if(pkg.length>200||!packageRe.test(pkg)||!keyRe.test(cert)||typeof rb.allowed!=="boolean")return {status:400,body:{error:"INVALID_POLICY",error_code:"INVALID_POLICY"}};
          if(!rb.allowed&&PROTECTED_PACKAGES.has(pkg))return {status:400,body:{error:"PROTECTED_PACKAGE_DENY_FORBIDDEN",error_code:"PROTECTED_PACKAGE_DENY_FORBIDDEN",package_name:pkg}};
          rules.push({package_name:pkg,cert_hash:cert,allowed:rb.allowed});
        }
      }
      const denyList:string[]=[];
      if(item.package_deny!==undefined){
        if(!Array.isArray(item.package_deny)||item.package_deny.length>200)return {status:400,body:{error:"INVALID_POLICY",error_code:"INVALID_POLICY"}};
        for(const p of item.package_deny){
          const pkg=str(p).trim();
          if(PROTECTED_PACKAGES.has(pkg))return {status:400,body:{error:"PROTECTED_PACKAGE_DENY_FORBIDDEN",error_code:"PROTECTED_PACKAGE_DENY_FORBIDDEN",package_name:pkg}};
          if(pkg.length>200||!packageRe.test(pkg))return {status:400,body:{error:"INVALID_POLICY",error_code:"INVALID_POLICY"}};
          if(!denyList.includes(pkg))denyList.push(pkg);
        }
      }
      const denyRemove:string[]=[];
      if(item.package_deny_remove!==undefined){
        if(!Array.isArray(item.package_deny_remove)||item.package_deny_remove.length>200)return {status:400,body:{error:"INVALID_POLICY",error_code:"INVALID_POLICY"}};
        for(const p of item.package_deny_remove){
          const pkg=str(p).trim();
          if(pkg.length>200||!packageRe.test(pkg))return {status:400,body:{error:"INVALID_POLICY",error_code:"INVALID_POLICY"}};
          if(!denyRemove.includes(pkg))denyRemove.push(pkg);
        }
      }
      const expRaw=item.expected_device_policy_revision??item.expected_revision;
      const expected=expRaw!==undefined?int(expRaw):undefined;
      if(expRaw!==undefined&&(expected===undefined||expected<0))return {status:400,body:{error:"INVALID_POLICY_BATCH",error_code:"INVALID_POLICY_BATCH"}};
      parsed.push({
        device_key:dKey,
        expected_device_policy_revision:expected,
        rules:rules.sort((a,c)=>a.package_name.localeCompare(c.package_name)||a.cert_hash.localeCompare(c.cert_hash)),
        package_deny:denyList.sort(),
        package_deny_remove:denyRemove.sort(),
      });
    }
    return parsed.sort((a,c)=>a.device_key.localeCompare(c.device_key));
  };
  const canonicalBatchDigest=(siteVal:string,scopeVal:ScopeSpec,list:TargetSpec[])=>sha256Sync(canonicalJson({
    site:siteVal,
    scope:scopeVal,
    targets:list.map(t=>({device_key:t.device_key,expected_device_policy_revision:t.expected_device_policy_revision??null,rules:t.rules,package_deny:t.package_deny,package_deny_remove:t.package_deny_remove})),
  }));
  const deviceScopeMismatch=(d:Row,scopeSpec:ScopeSpec,baseline?:{model?:string}):string|null=>{
    const dk=str(d.device_key);
    if(reapproval(s,dk)||deleteRequest(s,dk)||activeMaintenance(s,dk))return "DEVICE_MAINTENANCE_OR_REAPPROVAL";
    if(baseline?.model&&str(d.model)!==baseline.model)return "MODEL_CHANGED";
    if(scopeSpec.model&&str(d.model)!==scopeSpec.model)return "SCOPE_MODEL_MISMATCH";
    if(scopeSpec.asset_state){
      const asset=canonicalAsset(s,str(d.serial));
      const curState=asset?str(asset.asset_state):(str(d.session)?"LENT_OUT":damaged(s,dk)?"DAMAGED_AT_DC":"AVAILABLE");
      if(curState!==scopeSpec.asset_state)return "SCOPE_ASSET_STATE_MISMATCH";
    }
    return null;
  };
  const evaluateTarget=(t:TargetSpec,d:Row)=>{
    const existingDeny=new Set(ownPackageDeny(s,t.device_key));
    const globalDeny=new Set(ownPackageDeny(s,""));
    const nextDeny=new Set(existingDeny);
    for(const p of t.package_deny)nextDeny.add(p);
    for(const p of t.package_deny_remove)nextDeny.delete(p);
    let willChange=nextDeny.size!==existingDeny.size||Array.from(nextDeny).some(p=>!existingDeny.has(p));
    const installedApps=new Map<string,Set<string>>();
    try{
      const rawApps=JSON.parse(str(d.apps_json)||"[]");
      if(Array.isArray(rawApps)){
        for(const a of rawApps){
          if(!a||typeof a!=="object")continue;
          const ap=str((a as Body).package_name),ac=str((a as Body).cert_hash).trim().toLowerCase();
          if(ap){
            if(!installedApps.has(ap))installedApps.set(ap,new Set());
            if(ac)installedApps.get(ap)!.add(ac);
          }
        }
      }
    }catch{}
    const effectiveRuleAllowed=(pkg:string,cert:string,denySet:Set<string>,overrideAllowed?:boolean):boolean=>{
      if(PROTECTED_PACKAGES.has(pkg))return true;
      if(denySet.has(pkg)||globalDeny.has(pkg))return false;
      if(overrideAllowed!==undefined)return overrideAllowed;
      const devRow=first(s,"SELECT allowed FROM pdam_policy WHERE device_key=? AND package_name=? AND cert_hash=?",t.device_key,pkg,cert);
      if(devRow)return Number(devRow.allowed)===1;
      const globRow=first(s,"SELECT allowed FROM pdam_policy WHERE device_key='' AND package_name=? AND cert_hash=?",pkg,cert);
      return globRow?Number(globRow.allowed)===1:false;
    };
    const effectivePkgAllowed=(pkg:string,denySet:Set<string>):boolean=>{
      if(PROTECTED_PACKAGES.has(pkg))return true;
      if(denySet.has(pkg)||globalDeny.has(pkg))return false;
      const certs=installedApps.get(pkg);
      if(certs&&certs.size>0){
        for(const cert of certs){if(effectiveRuleAllowed(pkg,cert,denySet))return true;}
        return false;
      }
      const anyDev=first(s,"SELECT allowed FROM pdam_policy WHERE device_key=? AND package_name=? AND allowed=1 LIMIT 1",t.device_key,pkg);
      if(anyDev)return true;
      const anyDevDeny=first(s,"SELECT allowed FROM pdam_policy WHERE device_key=? AND package_name=? LIMIT 1",t.device_key,pkg);
      if(anyDevDeny)return false;
      return !!first(s,"SELECT allowed FROM pdam_policy WHERE device_key='' AND package_name=? AND allowed=1 LIMIT 1",pkg);
    };
    const appResults:Body[]=[];
    const seenAppPkgs=new Set<string>();
    for(const r of t.rules){
      const devRow=first(s,"SELECT allowed FROM pdam_policy WHERE device_key=? AND package_name=? AND cert_hash=?",t.device_key,r.package_name,r.cert_hash);
      const effBefore=effectiveRuleAllowed(r.package_name,r.cert_hash,existingDeny);
      const effAfter=effectiveRuleAllowed(r.package_name,r.cert_hash,nextDeny,r.allowed);
      const ruleWrite=!devRow||Number(devRow.allowed)!==(r.allowed?1:0);
      const effectiveChanged=effBefore!==effAfter;
      const blockedByGlobal=r.allowed&&globalDeny.has(r.package_name);
      const blockedByDevice=!blockedByGlobal&&r.allowed&&nextDeny.has(r.package_name);
      const blocked=blockedByGlobal||blockedByDevice;
      if(!blocked&&(ruleWrite||effectiveChanged))willChange=true;
      const installed=installedApps.has(r.package_name);
      const isProtected=PROTECTED_PACKAGES.has(r.package_name);
      seenAppPkgs.add(r.package_name);
      appResults.push({
        package_name:r.package_name,
        action:r.allowed?"ALLOW":"DENY",
        status:blocked?"CONFLICT":!installed?"MISSING_APP":effectiveChanged?"WILL_CHANGE":"ALREADY_MATCHED",
        reason:blockedByGlobal?"GLOBAL_PACKAGE_DENY":blockedByDevice?"DEVICE_PACKAGE_DENY":!installed?"APP_NOT_INSTALLED":effectiveChanged?"STATE_CHANGE":isProtected?"PROTECTED_PACKAGE_ALWAYS_ALLOWED":(ruleWrite&&effBefore===r.allowed)?"INHERITED_POLICY_MATCHED":"ALREADY_IN_DESIRED_STATE",
        will_change:effectiveChanged&&!blocked,
        effective_before:effBefore,
        effective_after:effAfter,
        effective_changed:effectiveChanged,
        rule_write:ruleWrite,
      });
    }
    for(const p of t.package_deny){
      if(seenAppPkgs.has(p))continue;
      seenAppPkgs.add(p);
      const installed=installedApps.has(p);
      const effBefore=effectivePkgAllowed(p,existingDeny);
      const effAfter=false;
      const effectiveChanged=effBefore!==effAfter;
      const ruleWrite=!existingDeny.has(p);
      appResults.push({
        package_name:p,
        action:"DENY",
        status:!installed?"MISSING_APP":effectiveChanged?"WILL_CHANGE":"ALREADY_MATCHED",
        reason:!installed?"APP_NOT_INSTALLED":effectiveChanged?"ADD_PACKAGE_DENY":existingDeny.has(p)?"ALREADY_DENIED":globalDeny.has(p)?"GLOBAL_PACKAGE_DENY":"ALREADY_NOT_ALLOWED",
        will_change:effectiveChanged,
        effective_before:effBefore,
        effective_after:effAfter,
        effective_changed:effectiveChanged,
        rule_write:ruleWrite,
      });
    }
    for(const p of t.package_deny_remove){
      if(seenAppPkgs.has(p))continue;
      seenAppPkgs.add(p);
      const blockedByGlobal=globalDeny.has(p);
      const installed=installedApps.has(p);
      const effBefore=effectivePkgAllowed(p,existingDeny);
      const effAfter=effectivePkgAllowed(p,nextDeny);
      const effectiveChanged=effBefore!==effAfter;
      const ruleWrite=existingDeny.has(p);
      appResults.push({
        package_name:p,
        action:"ALLOW",
        status:blockedByGlobal?"CONFLICT":!installed?"MISSING_APP":effectiveChanged?"WILL_CHANGE":"ALREADY_MATCHED",
        reason:blockedByGlobal?"GLOBAL_PACKAGE_DENY":!installed?"APP_NOT_INSTALLED":effectiveChanged?"REMOVE_PACKAGE_DENY":ruleWrite?"DENY_REMOVED_NO_ALLOW_RULE":"ALREADY_ALLOWED_OR_NO_RULE",
        will_change:effectiveChanged&&!blockedByGlobal,
        effective_before:effBefore,
        effective_after:effAfter,
        effective_changed:effectiveChanged,
        rule_write:ruleWrite,
      });
    }
    return {nextDenySorted:Array.from(nextDeny).sort(),globalDeny,willChange,appResults};
  };

  const prep=s.storage.transactionSync(():Result|{
    targets:TargetSpec[];baselines:Record<string,{model:string}>;scopeSpec:ScopeSpec;
    previewId:string;previewDigest:string;site:string;reason:string;reqId:string;idemKey:string;now:number;
  }=>{
    finalizeLegacyDeletes(s);
    if(!uuidRe.test(id))return fail(400,"INVALID_MANAGER_ID");
    if(!manager(s,id,actor))return fail(403,"MANAGER_NOT_REGISTERED");
    if((key&&projectionKey(s,key))||(Array.isArray(b.device_keys)&&b.device_keys.some(k=>typeof k==="string"&&projectionKey(s,k))))return fail(409,"MANUAL_ASSET_NOT_ENROLLED");
    if(key&&reapproval(s,key))return fail(409,"PDA_REAPPROVAL_PENDING");
    if(Array.isArray(b.device_keys)&&b.device_keys.some(k=>typeof k==="string"&&reapproval(s,k)))return fail(409,"PDA_REAPPROVAL_PENDING");

    const phase=str(b.phase).trim().toUpperCase();
    if(phase!=="PREVIEW"&&phase!=="APPLY")return {status:400,body:{error:"INVALID_POLICY_BATCH",error_code:"INVALID_POLICY_BATCH"}};
    const reqId=str(b.request_id).trim();
    if(phase==="APPLY"&&(!reqId||!/^[A-Za-z0-9._:-]{1,128}$/.test(reqId)))return {status:400,body:{error:"INVALID_REQUEST_ID",error_code:"INVALID_REQUEST_ID"}};
    const idemKey=reqId?"policy/batch:"+reqId:"";
    if(phase==="APPLY"&&idemKey){
      const prior=first(s,"SELECT * FROM pdam_idempotency WHERE key=?",idemKey),hash=requestHash(b);
      if(prior){
        if(str(prior.actor)!==actor||str(prior.operation)!=="policy/batch"||str(prior.request_hash)!==hash)return {status:409,body:{error:"IDEMPOTENCY_CONFLICT",error_code:"IDEMPOTENCY_CONFLICT"}};
        return {status:Number(prior.status),body:{...(JSON.parse(str(prior.response_json)) as Body),idempotent_replay:true}};
      }
    }
    const now=Date.now(),site=str(b.site).trim().slice(0,120);
    const reason=str(b.reason).trim().slice(0,500)||"policy batch "+phase.toLowerCase();
    if(phase==="PREVIEW"){
      const parsedScope=parseScope(b.scope);
      if(!parsedScope)return {status:400,body:{error:"INVALID_POLICY_BATCH_SCOPE",error_code:"INVALID_POLICY_BATCH_SCOPE"}};
      const parsed=parseTargets(b);
      if(!Array.isArray(parsed))return parsed;
      const targets=parsed,scopeSpec=parsedScope;
      const previewDigest=canonicalBatchDigest(site,scopeSpec,targets);
      const baselines:Record<string,{model:string}>={};
      const results:Body[]=[];
      let readyCount=0,skippedCount=0,failedCount=0,unsupportedCount=0,scopeChangedCount=0,conflictCount=0;
      for(const t of targets){
        const d=device(s,t.device_key);
        if(!d){failedCount++;results.push({device_key:t.device_key,status:"NOT_FOUND",error_code:"PDA_NOT_REGISTERED",applied:false});continue;}
        baselines[t.device_key]={model:str(d.model)};
        const ver=deviceLauncherVersion(s,t.device_key,d);
        if(ver&&compareSemver(ver,"0.4.14")<0){unsupportedCount++;skippedCount++;results.push({device_key:t.device_key,serial:str(d.serial),status:"UNSUPPORTED",error_code:"UNSUPPORTED",launcher_version:ver,applied:false});continue;}
        const scopeErr=deviceScopeMismatch(d,scopeSpec);
        if(scopeErr){scopeChangedCount++;skippedCount++;results.push({device_key:t.device_key,serial:str(d.serial),status:"SKIPPED_SCOPE_CHANGED",error_code:"SKIPPED_SCOPE_CHANGED",reason:scopeErr,applied:false});continue;}
        const curDevRev=Number(d.device_policy_revision||0);
        if(t.expected_device_policy_revision!==undefined&&t.expected_device_policy_revision!==curDevRev){conflictCount++;failedCount++;results.push({device_key:t.device_key,serial:str(d.serial),status:"CONFLICT",error_code:"POLICY_REVISION_CONFLICT",current_device_policy_revision:curDevRev,expected_device_policy_revision:t.expected_device_policy_revision,applied:false});continue;}
        const ev=evaluateTarget(t,d);
        readyCount++;
        results.push({device_key:t.device_key,serial:str(d.serial),status:"READY",applied:false,will_change:ev.willChange,current_device_policy_revision:curDevRev,next_device_policy_revision:curDevRev+(ev.willChange?1:0),package_deny:ev.nextDenySorted,policy_applied_rev:Number(d.policy_applied_rev),app_results:ev.appResults});
      }
      const mNow=meta(s);
      const previewId=crypto.randomUUID();
      const ttlMs=int(b.preview_ttl_ms)>0?Math.min(Math.max(int(b.preview_ttl_ms),1000),30*60_000):10*60_000;
      const expiresAt=now+ttlMs;
      q.exec("DELETE FROM pdam_policy_batch_preview WHERE expires_at<=?",now-60_000);
      q.exec("INSERT INTO pdam_policy_batch_preview(preview_id,actor,site,digest,scope_json,targets_json,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)",previewId,actor,site,previewDigest,JSON.stringify(scopeSpec),JSON.stringify({targets,baselines}),now,expiresAt);
      return ok({phase,preview_id:previewId,preview_digest:previewDigest,site,expires_at:expiresAt,policy_rev:Number(mNow.policy_rev),global_policy_revision:Number(mNow.global_policy_revision||0),summary:{selected:targets.length,total:targets.length,ready:readyCount,updated:0,unchanged:0,skipped:skippedCount,failed:failedCount,unsupported:unsupportedCount,scope_changed:scopeChangedCount,conflict:conflictCount},results});
    }
    const previewId=str(b.preview_id).trim();
    if(!uuidRe.test(previewId))return {status:400,body:{error:"PREVIEW_REQUIRED",error_code:"PREVIEW_REQUIRED"}};
    const previewRow=first(s,"SELECT * FROM pdam_policy_batch_preview WHERE preview_id=?",previewId);
    if(!previewRow)return {status:404,body:{error:"PREVIEW_NOT_FOUND",error_code:"PREVIEW_NOT_FOUND"}};
    if(str(previewRow.actor)!==actor||str(previewRow.site)!==site)return {status:403,body:{error:"PREVIEW_ACTOR_OR_SITE_MISMATCH",error_code:"PREVIEW_ACTOR_OR_SITE_MISMATCH"}};
    if(now>=Number(previewRow.expires_at))return {status:409,body:{error:"PREVIEW_EXPIRED",error_code:"PREVIEW_EXPIRED",preview_id:previewId,expires_at:Number(previewRow.expires_at)}};
    const scopeSpec=JSON.parse(str(previewRow.scope_json)||"{}") as ScopeSpec;
    const stored=JSON.parse(str(previewRow.targets_json)||"{}") as {targets:TargetSpec[];baselines?:Record<string,{model:string}>};
    const previewDigest=str(previewRow.digest);
    const baselines=stored.baselines||{};
    let targets:TargetSpec[];
    if(b.targets!==undefined||b.device_keys!==undefined){
      const parsed=parseTargets(b);
      if(!Array.isArray(parsed))return parsed;
      const incomingScope=b.scope!==undefined?parseScope(b.scope):scopeSpec;
      if(!incomingScope)return {status:400,body:{error:"INVALID_POLICY_BATCH_SCOPE",error_code:"INVALID_POLICY_BATCH_SCOPE"}};
      if(canonicalBatchDigest(site,incomingScope,parsed)!==previewDigest)return {status:409,body:{error:"PREVIEW_PAYLOAD_MISMATCH",error_code:"PREVIEW_PAYLOAD_MISMATCH",preview_id:previewId}};
      targets=parsed;
    }else{
      targets=stored.targets||[];
    }
    return {targets,baselines,scopeSpec,previewId,previewDigest,site,reason,reqId,idemKey,now};
  });
  if("status" in prep)return prep;

  const {targets,baselines,scopeSpec,previewId,previewDigest,site,reason,reqId,idemKey,now}=prep;
  const results:Body[]=[];
  let updatedCount=0,unchangedCount=0,skippedCount=0,failedCount=0,unsupportedCount=0,scopeChangedCount=0,conflictCount=0;
  for(const t of targets){
    let fallbackAppResults:Body[]=[];
    try{
      // Per-PDA DO transactionSync boundary: any failure after the first write
      // rolls back all policy, deny, revision, and audit writes for this PDA.
      const outcome=s.storage.transactionSync(():{kind:"NOT_FOUND"|"UNSUPPORTED"|"SKIPPED"|"CONFLICT"|"UNCHANGED"|"UPDATED";row:Body}=>{
        const d=device(s,t.device_key);
        if(!d)return {kind:"NOT_FOUND",row:{device_key:t.device_key,status:"NOT_FOUND",error_code:"PDA_NOT_REGISTERED",applied:false}};
        const ver=deviceLauncherVersion(s,t.device_key,d);
        if(ver&&compareSemver(ver,"0.4.14")<0)return {kind:"UNSUPPORTED",row:{device_key:t.device_key,serial:str(d.serial),status:"UNSUPPORTED",error_code:"UNSUPPORTED",launcher_version:ver,applied:false}};
        const scopeErr=deviceScopeMismatch(d,scopeSpec,baselines[t.device_key]);
        if(scopeErr)return {kind:"SKIPPED",row:{device_key:t.device_key,serial:str(d.serial),status:"SKIPPED_SCOPE_CHANGED",error_code:"SKIPPED_SCOPE_CHANGED",reason:scopeErr,applied:false}};
        const curDevRev=Number(d.device_policy_revision||0);
        if(t.expected_device_policy_revision!==undefined&&t.expected_device_policy_revision!==curDevRev){
          return {kind:"CONFLICT",row:{device_key:t.device_key,serial:str(d.serial),status:"CONFLICT",error_code:"POLICY_REVISION_CONFLICT",current_device_policy_revision:curDevRev,expected_device_policy_revision:t.expected_device_policy_revision,applied:false}};
        }
        const ev=evaluateTarget(t,d);
        fallbackAppResults=ev.appResults;
        const deliveryState={sent_rev:Number(d.policy_sent_rev),received_rev:Number(d.policy_received_rev),applied_rev:Number(d.policy_applied_rev)};
        if(!ev.willChange){
          if(ev.appResults.length>0&&ev.appResults.every(a=>a.status==="CONFLICT")){
            return {kind:"CONFLICT",row:{device_key:t.device_key,serial:str(d.serial),status:"CONFLICT",error_code:"GLOBAL_PACKAGE_DENY",applied:false,device_policy_revision:curDevRev,package_deny:ev.nextDenySorted,app_results:ev.appResults}};
          }
          const curPolicyRev=Number(meta(s).policy_rev);
          return {kind:"UNCHANGED",row:{device_key:t.device_key,serial:str(d.serial),status:"UNCHANGED",applied:true,changed:false,device_policy_revision:curDevRev,policy_rev:curPolicyRev,package_deny:ev.nextDenySorted,policy_applied_rev:deliveryState.applied_rev,policy_delivery:{state:deliveryState.applied_rev>=curPolicyRev?"APPLIED_ON_DEVICE":"PENDING_DELIVERY",...deliveryState,target_policy_rev:curPolicyRev,device_policy_revision:curDevRev},app_results:ev.appResults}};
        }
        for(const r of t.rules){
          if(r.allowed&&ev.globalDeny.has(r.package_name))continue;
          q.exec("INSERT INTO pdam_policy VALUES(?,?,?,?) ON CONFLICT(device_key,package_name,cert_hash) DO UPDATE SET allowed=excluded.allowed",t.device_key,r.package_name,r.cert_hash,r.allowed?1:0);
        }
        for(const p of t.package_deny){
          q.exec("INSERT INTO pdam_package_deny(device_key,package_name,updated_at,actor) VALUES(?,?,?,?) ON CONFLICT(device_key,package_name) DO UPDATE SET updated_at=excluded.updated_at,actor=excluded.actor",t.device_key,p,now,actor);
        }
        for(const p of t.package_deny_remove){
          q.exec("DELETE FROM pdam_package_deny WHERE device_key=? AND package_name=?",t.device_key,p);
        }
        const stateRev=bump(s,true),nextDevRev=curDevRev+1,newPolicyRev=Number(meta(s).policy_rev);
        q.exec("UPDATE pdam_device SET device_policy_revision=?,state_rev=? WHERE device_key=?",nextDevRev,stateRev,t.device_key);
        auditAdmin(s,actor,"policy-batch",t.device_key,str(d.serial),reason,t.expected_device_policy_revision??-1,nextDevRev,reqId,{preview_id:previewId,rules_count:t.rules.length,package_deny:ev.nextDenySorted});
        return {kind:"UPDATED",row:{device_key:t.device_key,serial:str(d.serial),status:"UPDATED",applied:true,changed:true,device_policy_revision:nextDevRev,policy_rev:newPolicyRev,package_deny:ev.nextDenySorted,policy_applied_rev:deliveryState.applied_rev,policy_delivery:{state:"PENDING_DELIVERY",...deliveryState,target_policy_rev:newPolicyRev,device_policy_revision:nextDevRev},app_results:ev.appResults}};
      });
      if(outcome.kind==="NOT_FOUND")failedCount++;
      else if(outcome.kind==="UNSUPPORTED"){unsupportedCount++;skippedCount++;}
      else if(outcome.kind==="SKIPPED"){scopeChangedCount++;skippedCount++;}
      else if(outcome.kind==="CONFLICT"){conflictCount++;failedCount++;}
      else if(outcome.kind==="UNCHANGED")unchangedCount++;
      else updatedCount++;
      results.push(outcome.row);
    }catch{
      failedCount++;
      results.push({device_key:t.device_key,status:"FAILED",error_code:"POLICY_BATCH_APPLY_FAILED",applied:false,app_results:fallbackAppResults});
    }
  }
  return s.storage.transactionSync(()=>{
    q.exec("UPDATE pdam_policy_batch_preview SET consumed_at=? WHERE preview_id=?",now,previewId);
    const mNow=meta(s);
    const response=ok({phase:"APPLY",preview_id:previewId,preview_digest:previewDigest,site,request_id:reqId,policy_rev:Number(mNow.policy_rev),global_policy_revision:Number(mNow.global_policy_revision||0),summary:{selected:targets.length,total:targets.length,updated:updatedCount,unchanged:unchangedCount,skipped:skippedCount,failed:failedCount,applied:updatedCount+unchangedCount,ready:0,unsupported:unsupportedCount,scope_changed:scopeChangedCount,conflict:conflictCount},results});
    if(idemKey)storeIdempotent(s,actor,"policy/batch",b,idemKey,response);
    return response;
  });
}
function conflict(s:DurableObjectState,d:Row,session:string,code:string,status:number,reason:string):Result{
  if(str(d.conflict_session)&&str(d.conflict_session)!==session)return fail(409,"OTHER_OFFLINE_CONFLICT_PENDING");
  if(str(d.conflict_session)!==session||str(d.conflict_reason)!==reason){
    const rev=bump(s);
    s.storage.sql.exec("UPDATE pdam_device SET conflict_session=?,conflict_employee=?,conflict_reason=?,conflict_discard=0,state_rev=? WHERE device_key=?",session,code,reason,rev,str(d.device_key));
  }
  return fail(status,reason);
}
// The public Worker must independently inject this internal scope from a
// reviewed server-side QA allowlist. NEVER forward a client-supplied scope.
// This internal protocol does not itself issue Firebase tokens.
function qaScope(raw:string,key:string):{cert_hash:string;employees:string[]}|undefined{
  try{
    const v=JSON.parse(raw) as Body;
    if(!v||v.device_key!==key||!keyRe.test(str(v.cert_hash)))return undefined;
    const codes=Array.isArray(v.employee_codes)?v.employee_codes:[v.employee_code];
    if(codes.length<1||codes.length>20||codes.some(c=>typeof c!=="string"||!employeeRe.test(c)))return undefined;
    const employees=(codes as string[]).map(c=>c.toLowerCase());
    if(new Set(employees).size!==employees.length)return undefined;
    return {cert_hash:str(v.cert_hash),employees};
  }catch{return undefined;}
}
function qaLink(s:DurableObjectState,key:string){return first(s,"SELECT * FROM pdam_session_link_qa WHERE device_key=?",key);}
function qaPickerUser(s:DurableObjectState,code:string):Row|undefined{
  const rows=s.storage.sql.exec<Row>("SELECT user_id,firebase_uid,status,role,role_override FROM users WHERE lower(employee_code)=lower(?) AND status='ACTIVE' LIMIT 2",code).toArray();
  const u=rows[0];
  return rows.length===1&&u&&str(u.role)==="PICKER"&&(!str(u.role_override)||str(u.role_override)==="PICKER")&&str(u.firebase_uid)&&str(u.user_id)?u:undefined;
}
function qaPickerById(s:DurableObjectState,userId:string):Row|undefined{
  const u=first(s,"SELECT user_id,firebase_uid,status,role,role_override FROM users WHERE user_id=? LIMIT 1",userId);
  return u&&str(u.status)==="ACTIVE"&&str(u.role)==="PICKER"&&(!str(u.role_override)||str(u.role_override)==="PICKER")&&str(u.firebase_uid)&&str(u.user_id)?u:undefined;
}
function qaLoanMatches(d:Row|undefined,l:Row):boolean{
  return !!d&&equal(str(d.credential_hash),str(l.credential_hash))&&str(d.session)===str(l.loan_id)&&Number(d.loan_rev)===Number(l.loan_rev)&&!Number(d.return_pending)&&!str(d.conflict_session);
}
function qaEndExact(s:DurableObjectState,l:Row,state:string){
  const q=s.storage.sql,gen=Number(l.generation);
  // Revocation must invalidate the old token, not merely blank its device ID.
  // This CAS cannot revoke a new login, a different device, Web or Agent.
  if(gen>0)q.exec("UPDATE users SET android_session_generation=android_session_generation+1,android_session_device_id=NULL,android_session_started_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND android_session_generation=? AND android_session_device_id=?",str(l.user_id),gen,str(l.session_device));
  q.exec("UPDATE pdam_session_link_qa SET state=? WHERE device_key=? AND grant_id=?",state,str(l.device_key),str(l.grant_id));
}
function qaView(l:Row|undefined){return l?{state:str(l.state),grant_id:str(l.grant_id),loan_id:str(l.loan_id),loan_rev:Number(l.loan_rev),generation:Number(l.generation)}:{state:"NONE"};}
function qaSessionLink(s:DurableObjectState,op:string,b:Body,d:Row,scopeHeader:string):Result{
  const key=str(d.device_key),scope=qaScope(scopeHeader,key),q=s.storage.sql;
  if(!scope)return fail(403,"SSO_QA_SCOPE_REQUIRED");
  // Session Link is a Picker-only capability. A non-Picker account that was
  // allowed to borrow (ADMIN/ROOT/OBPP_COORDINATOR/etc.) must never be able to
  // prepare, consume, report, acknowledge or stop a session link.
  const priorLink=qaLink(s,key);
  if(priorLink){
    if(!qaPickerById(s,str(priorLink.user_id)))return fail(403,"SSO_PICKER_QA_REQUIRED");
  }else if(str(d.employee)&&!qaPickerUser(s,str(d.employee))){
    return fail(403,"SSO_PICKER_QA_REQUIRED");
  }
  const l=qaLink(s,key);
  if(op==="session-link-status")return ok(qaView(l));
  if(op==="session-link-stop"){
    if(!l||str(b.grant_id)!==str(l.grant_id)||str(b.loan_id)!==str(l.loan_id)||int(b.generation)!==Number(l.generation))return fail(409,"SSO_STALE_LINK");
    if(["CLAIMED","LINKED","PREPARED"].includes(str(l.state)))qaEndExact(s,l,"SUPPRESSED");
    return ok(qaView(qaLink(s,key)));
  }
  if(!str(d.session)||Number(d.return_pending)||str(d.conflict_session)||activeMaintenance(s,key)||reapproval(s,key)||deleteRequest(s,key)||str(b.loan_id)!==str(d.session)||int(b.loan_rev)!==Number(d.loan_rev))return fail(409,"SSO_LOAN_MISMATCH");
  if(!scope.employees.includes(str(d.employee).toLowerCase())||str(b.cert_hash)!==str(scope.cert_hash)||b.package_name!=="vn.supra.sessionlinktest")return fail(403,"SSO_QA_IDENTITY_DENIED");
  try{
    if(!(JSON.parse(str(d.apps_json)) as Body[]).some(a=>a.package_name==="vn.supra.sessionlinktest"&&a.cert_hash===scope.cert_hash))return fail(409,"SSO_APP_NOT_REPORTED");
  }catch{return fail(409,"SSO_APP_NOT_REPORTED");}
  const same=!!l&&qaLoanMatches(d,l);
  if(op==="session-link-ack"){
    if(!same||!l||str(l.state)!=="CLAIMED"&&str(l.state)!=="LINKED"||str(b.grant_id)!==str(l.grant_id)||int(b.generation)!==Number(l.generation))return fail(409,"SSO_STALE_LINK");
    q.exec("UPDATE pdam_session_link_qa SET state='LINKED' WHERE device_key=? AND grant_id=?",key,str(l.grant_id));
    return ok(qaView(qaLink(s,key)));
  }
  if(op!=="session-link-prepare"&&op!=="session-link-consume")return fail(404,"NOT_FOUND");
  const users=q.exec<Row>("SELECT user_id,firebase_uid,status,role,role_override,android_session_generation,android_session_device_id FROM users WHERE lower(employee_code)=lower(?) AND status='ACTIVE' LIMIT 2",str(d.employee)).toArray();
  const u=users[0];
  if(users.length!==1||!u||str(u.role)!=="PICKER"||(str(u.role_override)&&str(u.role_override)!=="PICKER")||!str(u.firebase_uid)||!str(u.user_id))return fail(403,"SSO_PICKER_QA_REQUIRED");
  if(same&&l&&["CLAIMED","LINKED","SUPPRESSED","ENDED"].includes(str(l.state)))return fail(409,"SSO_ALREADY_CONSUMED_OR_SUPPRESSED");
  if(str(u.android_session_device_id))return fail(409,"SESSION_ACTIVE_OTHER_DEVICE");
  const now=Date.now();
  if(op==="session-link-prepare"){
    if(same&&l&&str(l.state)==="PREPARED"&&Number(l.expires_at)>now){
      if(str(l.user_id)!==str(u.user_id)||str(l.firebase_uid)!==str(u.firebase_uid)||str(l.cert_hash)!==str(scope.cert_hash))return fail(409,"SSO_IDENTITY_CHANGED");
      return ok({...qaView(l),expires_at:Number(l.expires_at)});
    }
    const grant=crypto.randomUUID(),expires=now+60_000;
    q.exec("INSERT INTO pdam_session_link_qa VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(device_key) DO UPDATE SET credential_hash=excluded.credential_hash,loan_id=excluded.loan_id,loan_rev=excluded.loan_rev,cert_hash=excluded.cert_hash,grant_id=excluded.grant_id,expires_at=excluded.expires_at,user_id=excluded.user_id,firebase_uid=excluded.firebase_uid,session_device=excluded.session_device,generation=0,state='PREPARED'",key,str(d.credential_hash),str(d.session),Number(d.loan_rev),str(scope.cert_hash),grant,expires,str(u.user_id),str(u.firebase_uid),"android:pda-session-link-qa:"+key,0,"PREPARED");
    return ok({...qaView(qaLink(s,key)),expires_at:expires});
  }
  if(!same||!l||str(l.state)!=="PREPARED"||str(b.grant_id)!==str(l.grant_id)||Number(l.expires_at)<=now||str(l.user_id)!==str(u.user_id)||str(l.firebase_uid)!==str(u.firebase_uid)||str(l.cert_hash)!==str(scope.cert_hash))return fail(409,"SSO_GRANT_INVALID");
  const old=Number(u.android_session_generation??0);
  if(!Number.isSafeInteger(old)||old<0||old>=Number.MAX_SAFE_INTEGER)return fail(409,"SSO_GENERATION_INVALID");
  const gen=old+1;
  // This is a separate, opt-in QA activation only. No force, no credential
  // migration, no shared password, no mutation of other auth channels.
  q.exec("UPDATE users SET android_session_generation=?,android_session_device_id=?,android_session_started_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND COALESCE(android_session_generation,0)=? AND COALESCE(android_session_device_id,'')=''",gen,str(l.session_device),str(l.user_id),old);
  const activated=first(s,"SELECT android_session_generation,android_session_device_id,android_session_started_at FROM users WHERE user_id=?",str(l.user_id));
  if(!activated||Number(activated.android_session_generation)!==gen||str(activated.android_session_device_id)!==str(l.session_device))throw Error("QA activation CAS mismatch");
  q.exec("UPDATE pdam_session_link_qa SET generation=?,state='CLAIMED' WHERE device_key=? AND grant_id=?",gen,key,str(l.grant_id));
  recordLoanSessionBinding(s,{loan_session_id:str(d.session),device_key:key,employee_code:str(d.employee),user_id:str(l.user_id),firebase_uid:str(l.firebase_uid),android_session_device_id:str(l.session_device),android_session_generation:gen,now});
  // INTERNAL ONLY: the Worker must sign a Firebase custom token and preserve
  // the existing shift and projection rules. Never return this grant as login PASS.
  return ok({...qaView(qaLink(s,key)),user_id:str(l.user_id),firebase_uid:str(l.firebase_uid),employee_code:str(d.employee),device_id:str(l.session_device),started_at:str(activated.android_session_started_at)});
}
function deviceAction(s:DurableObjectState,operation:string,b:Body,d:Row):Result{
  const q=s.storage.sql,key=str(d.device_key), current=Number(d.loan_rev);
  if(operation==="employee-preview"){
    const code=str(b.employee_code);
    if(!employeeLookupRe.test(code))return fail(400,"INVALID_EMPLOYEE_CODE");
    const e=employee(s,code);
    if(!e)return fail(404,"EMPLOYEE_NOT_ACTIVE_OR_AMBIGUOUS");
    const now=Date.now(),canonical=str(e.employee_code),empKey=canonical.toLowerCase();
    const day=resolveBusinessDayForLogin(s,empKey,now);
    if(day.needs_verification){
      return ok({
        employee:e,
        shift_preview:{
          business_date:null,
          continued_from_previous_day:false,
          history_status:day.history_status,
          shift_code:null,
          shift_label:null,
          shift_revision:0,
          selection_required:false,
          shift_status:"PENDING_SHIFT_VERIFICATION",
          shift_status_label:"Chờ xác minh Ca",
          shift_can_select:false,
          shift_needs_manager_resolution:true,
          allowed_shifts:[...SHIFT_CODES],
          server_now_ms:now,
          timezone:SHIFT_TIMEZONE,
        },
      });
    }
    const sh=employeeShiftRow(s,empKey,day.business_date);
    const shiftCode=sh?str(sh.shift_code):null;
    return ok({
      employee:e,
      shift_preview:{
        business_date:day.business_date,
        continued_from_previous_day:day.continued_from_previous_day,
        history_status:day.history_status,
        shift_code:shiftCode,
        shift_label:shiftLabel(shiftCode),
        shift_revision:sh?Number(sh.shift_revision||1):0,
        selection_required:!sh,
        shift_status:sh?"ASSIGNED":"PENDING_SELECTION",
        shift_status_label:shiftLabel(shiftCode),
        shift_can_select:!sh,
        shift_needs_manager_resolution:false,
        allowed_shifts:[...SHIFT_CODES],
        server_now_ms:now,
        timezone:SHIFT_TIMEZONE,
      },
    });
  }
  if(operation==="shift-select"){
    const sess=str(b.session),shiftCode=parseShiftCode(b.shift_code);
    if(!shiftCode)return {status:400,body:{error:"INVALID_SHIFT_CODE",error_code:"INVALID_SHIFT_CODE"}};
    if(!str(d.session)||sess!==str(d.session))return {status:409,body:{error:"SESSION_MISMATCH",error_code:"SESSION_MISMATCH"}};
    const lss=sessionShiftRow(s,sess);
    if(!lss||Number(lss.time_verified||0)!==1||!isIsoBusinessDate(str(lss.business_date))){
      return {status:409,body:{error:"SHIFT_TIME_UNVERIFIED",error_code:"SHIFT_TIME_UNVERIFIED"}};
    }
    const empCode=str(d.employee),empKey=empCode.toLowerCase(),bd=str(lss.business_date);
    if(str(lss.employee_key)!==empKey||str(lss.device_key)!==key){
      return {status:409,body:{error:"SESSION_MISMATCH",error_code:"SESSION_MISMATCH"}};
    }
    if(b.expected_business_date!==undefined&&str(b.expected_business_date)!==bd){
      return {status:409,body:{error:"SHIFT_BUSINESS_DATE_CHANGED",error_code:"SHIFT_BUSINESS_DATE_CHANGED",current_business_date:bd}};
    }
    const existing=employeeShiftRow(s,empKey,bd);
    if(existing){
      const curCode=str(existing.shift_code);
      return {status:409,body:{error:"SHIFT_ALREADY_ASSIGNED",error_code:"SHIFT_ALREADY_ASSIGNED",business_date:bd,shift_code:curCode,shift_label:shiftLabel(curCode),shift_revision:Number(existing.shift_revision||1)}};
    }
    const now=Date.now();
    q.exec("INSERT INTO pdam_employee_shift(employee_key,employee_code,business_date,shift_code,shift_revision,source,updated_by,updated_at,created_at) VALUES(?,?,?,?,1,'LAUNCHER_RECONCILE',?,?,?)",empKey,empCode,bd,shiftCode,key,now,now);
    q.exec("UPDATE pdam_loan_session_shift SET shift_status='ASSIGNED',updated_at=? WHERE employee_key=? AND business_date=? AND ended_at=0",now,empKey,bd);
    const affected=bumpDevicesForEmployeeDate(s,empKey,bd);
    auditShiftChange(s,key,"LAUNCHER_RECONCILE_SELECT",empKey,empCode,bd,"",shiftCode,0,1,"","first shift selection after reconcile",{device_key:key,session:sess,affected_device_keys:affected},now);
    return ok({session:sess,employee_code:empCode,business_date:bd,shift_code:shiftCode,shift_label:shiftLabel(shiftCode),shift_revision:1,shift_status:"ASSIGNED",affected_device_keys:affected});
  }
  if(operation==="permission-report"){
    return upsertPermissionReport(s,d,b,Date.now());
  }
  if(operation==="charge-event"){
    const raw=Array.isArray(b.events)?b.events:[b];
    return processChargeEvents(s,d,raw,Date.now());
  }
  if(operation==="command-ack")return commandAckAction(s,d,b);
  if(operation==="session-bind")return bindDeviceLoanSession(s,d,b);
  if(operation==="offline-journal")return offlineJournalDevice(s,d,b);
  if(operation==="commands"){
    const defer=b.journal_pending===true,commands=deviceCommands(s,key,Date.now(),defer);
    return ok({device_key:key,commands,security_lock_pending:commands.some(c=>c.command_type==="SECURITY_LOCK"),deferred_commands:defer&&commands.length===0});
  }
  if(operation.startsWith("apk-"))return apkDevice(s,operation,b,d);
  if(operation==="maintenance-claim"||operation==="maintenance-result"||operation==="maintenance-device-status"){
    const row=maintenanceRow(s,key),id=str(b.request_id);
    if(!row||id!==str(row.request_id)||!uuidRe.test(id))return fail(409,"DEVICE_MISMATCH");
    const repair=repairIntent(s,row);
    if(repair&&!equal(str(repair.credential_hash),str(d.credential_hash)))return fail(409,"DEVICE_MISMATCH");
    if(operation==="maintenance-device-status")return ok({requestId:id,status:maintenanceStatus(row),phase:row.status,errorCode:row.error_code});
    if(operation==="maintenance-result"){
      const status=str(b.status);
      if(!["REVOKE_PASS","REVOKE_PARTIAL"].includes(status))return fail(400,"INVALID_RESULT");
      if(status==="REVOKE_PASS"&&(b.owner_present!==false||b.admin_present!==false||b.policy_released!==true||b.guard_released!==true||(repair&&b.system_home_verified!==true)))return fail(409,"REVOKE_PARTIAL");
      if(str(row.status)===status)return ok({requestId:id,status,errorCode:row.error_code});
      if(str(row.status)!=="CLAIMED"&&!(str(row.status)==="REVOKE_PARTIAL"&&status==="REVOKE_PASS"))return fail(409,"INVALID_REQUEST_STATE");
      const errorCode=status==="REVOKE_PASS"?"":"LOCAL_VERIFICATION_FAILED";
      q.exec("UPDATE pdam_owner_maintenance SET status=?,updated_at=?,error_code=? WHERE request_id=?",status,Date.now(),errorCode,id);
      if(repair)q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      return ok({requestId:id,status,errorCode});
    }
    if(str(row.status)!=="REQUESTED")return fail(409,"INVALID_REQUEST_STATE");
    if(repair){
      if(b.repair_v2!==true||!currentMaintenanceOwner(s,str(row.actor)))return fail(403,"AUTH_DENIED");
    }else{
      if(Number(row.expires_at)<=Date.now())return fail(409,"EXPIRED");
      if(!maintenanceActor(s,str(row.actor),str(row.auth_hash)))return fail(403,"AUTH_DENIED");
    }
    if(!idle(d)||Number(d.loan_rev)!==Number(row.loan_rev))return fail(409,"ACTIVE_LOAN");
    if(!physical(s,key,d)||b.local_idle!==true||b.owner_present!==true)return fail(409,"DEVICE_MISMATCH");
    if(repair){
      const target=JSON.parse(str(row.target_json)) as Body;
      const registry=JSON.parse(str(first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key)!.value_json)) as Body;
      if(str(target.fingerprint)!==str(registry.build_fingerprint)||str(target.serial)!==str(d.serial)||str(target.model)!==str(d.model))return fail(409,"DEVICE_MISMATCH");
      if(Number(timedLock(s,key)?.until_ms||0)>Date.now()||reapproval(s,key)||deleteRequest(s,key)||first(s,"SELECT t.job_id FROM pdam_apk_target t JOIN pdam_apk a ON a.job_id=t.job_id WHERE t.device_key=? AND a.dispatched=1 AND a.cancelled=0 AND t.status IN ('awaiting_confirmation','installing')",key))return fail(409,"PDA_NOT_IDLE");
    }
    const expires=repair?Date.now()+30_000:Math.min(Date.now()+30_000,Number(row.expires_at));
    q.exec("UPDATE pdam_owner_maintenance SET status='CLAIMED',updated_at=?,expires_at=? WHERE request_id=?",Date.now(),expires,id);
    if(repair)q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
    return ok({requestId:id,device_key:key,action:"REVOKE_LAUNCHER_OWNER",ttl_ms:expires-Date.now(),status:"IN_PROGRESS",...(repair?{repair_v2:true}:{})});
  }
  if(operation==="notice-ack"){
    const id=str(b.message_id),stage=str(b.stage),now=Date.now();
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)||!["fallback_notified","deferred","displayed","dismissed","revoked_ack"].includes(stage))return fail(400,"INVALID_NOTICE_RECEIPT");
    const metaCheck=validateNoticeDisplayMeta(b.reason,b.surface);
    if(!metaCheck.ok)return fail(400,"INVALID_NOTICE_RECEIPT");
    const target=first(s,"SELECT t.*,m.expires_at FROM pdam_notice_target t JOIN pdam_notice m ON m.message_id=t.message_id WHERE t.message_id=? AND t.device_key=?",id,key);
    if(!target)return fail(409,"NOTICE_NOT_DELIVERED");
    if(stage==="revoked_ack"){
      if(Number(target.revoked_at)===0)return fail(409,"NOTICE_NOT_REVOKED");
      const ackAt=Number(target.revoked_ack_at)>0?Number(target.revoked_ack_at):now;
      if(Number(target.revoked_ack_at)===0){
        q.exec("UPDATE pdam_notice_target SET revoked_ack_at=? WHERE message_id=? AND device_key=?",ackAt,id,key);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      }
      return ok({message_id:id,status:"revoked_ack",revoked_ack_at:ackAt,dismissed:Number(target.dismissed_at)>0});
    }
    if(Number(target.sent_at)===0)return fail(409,"NOTICE_NOT_DELIVERED");
    if(Number(target.dismissed_at)>0)return ok({message_id:id,status:"dismissed",display_status:"DISMISSED",revoked:Number(target.revoked_at)>0});
    if(Number(target.revoked_at)>0){
      // Preserve genuine read proof if the user tapped "Đã đọc" concurrently with remote revoke.
      if(stage==="dismissed"&&(Number(target.displayed_at)>0||Number(target.fallback_notified_at)>0)){
        const ackAt=Number(target.revoked_ack_at)>0?Number(target.revoked_ack_at):now;
        q.exec("UPDATE pdam_notice_target SET dismissed_at=?,revoked_ack_at=?,display_state='DISMISSED',display_updated_at=? WHERE message_id=? AND device_key=?",now,ackAt,now,id,key);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
        return ok({message_id:id,status:"dismissed",display_status:"DISMISSED",revoked:true,revoked_ack_at:ackAt});
      }
      return ok({message_id:id,status:"revoked",display_status:Number(target.revoked_ack_at)>0?"REVOKED_CONFIRMED":"REVOKED_PENDING",revoked:true});
    }
    if(stage==="deferred"){
      if(Number(target.displayed_at)>0)return ok({message_id:id,status:"displayed",display_status:"DISPLAYED"});
      if(Number(target.expires_at)<=now)return fail(409,"NOTICE_EXPIRED");
      const nextReason=metaCheck.reason||str(target.display_reason);
      const nextSurface=metaCheck.surface||str(target.display_surface);
      if(str(target.display_state)!=="DEFERRED_BLOCKED"||nextReason!==str(target.display_reason)||nextSurface!==str(target.display_surface)){
        q.exec("UPDATE pdam_notice_target SET display_state='DEFERRED_BLOCKED',display_reason=?,display_surface=?,display_updated_at=? WHERE message_id=? AND device_key=?",nextReason,nextSurface,now,id,key);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      }
      return ok({message_id:id,status:"deferred",display_status:"DEFERRED_BLOCKED",reason:nextReason,surface:nextSurface});
    }
    if(stage==="displayed"&&Number(target.displayed_at)>0)return ok({message_id:id,status:"displayed",display_status:"DISPLAYED"});
    if(stage==="fallback_notified"){
      if(Number(target.displayed_at)>0)return ok({message_id:id,status:"displayed",display_status:"DISPLAYED"});
      if(Number(target.fallback_notified_at)>0)return ok({message_id:id,status:"fallback_notified",display_status:"FALLBACK_NOTIFIED"});
    }
    if(Number(target.expires_at)<=now)return fail(409,"NOTICE_EXPIRED");
    if(stage==="dismissed"&&Number(target.displayed_at)===0&&Number(target.fallback_notified_at)===0)return fail(409,"NOTICE_NOT_DISPLAYED");
    if(stage==="fallback_notified")q.exec("UPDATE pdam_notice_target SET fallback_notified_at=? WHERE message_id=? AND device_key=?",now,id,key);
    else if(stage==="displayed")q.exec("UPDATE pdam_notice_target SET displayed_at=?,display_state='DISPLAYED',display_reason=?,display_surface=?,display_updated_at=? WHERE message_id=? AND device_key=?",now,metaCheck.reason||str(target.display_reason),metaCheck.surface||str(target.display_surface),now,id,key);
    else q.exec("UPDATE pdam_notice_target SET dismissed_at=?,display_state='DISMISSED',display_updated_at=? WHERE message_id=? AND device_key=?",now,now,id,key);
    q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
    return ok({message_id:id,status:stage,display_status:stage==="displayed"?"DISPLAYED":stage==="dismissed"?"DISMISSED":"FALLBACK_NOTIFIED"});
  }
  if(operation==="sync"){
    let owner_maintenance:unknown=undefined;
    let timed_lock:unknown=undefined;
    let locate:unknown=undefined;
    let charge_result:unknown=undefined;
    if(b.screen_v1!==undefined){
      applyScreenSignal(s,key,str(d.credential_hash),b.screen_v1,Date.now());
    }
    if(b.charge_events!==undefined){
      if(!Array.isArray(b.charge_events))return fail(400,"INVALID_CHARGE_EVENT");
      const charged=processChargeEvents(s,d,b.charge_events,Date.now());
      if(charged.status!==200)return charged;
      charge_result=charged.body;
    }
    if(b.timed_lock_v1===true||b.timed_lock_v2===true){
      const now=Date.now(),v2Client=b.timed_lock_v2===true;
      let row=timedLock(s,key);
      if(!row){
        q.exec("INSERT INTO pdam_timed_lock(device_key,credential_hash,supports_v2,seen_at) VALUES(?,?,?,?)",key,str(d.credential_hash),v2Client?1:0,now);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
        row=timedLock(s,key)!;
      }else{
        let metaChanged=false;
        if(str(row.credential_hash)&&str(row.credential_hash)!==str(d.credential_hash)){
          // Stale registration generation: invalidate old lock command and active lock
          q.exec("UPDATE pdam_timed_lock SET credential_hash=?,mode='NONE',duration_ms=0,desired_state='UNLOCKED',until_ms=0,expires_at=0,received_at=0,status='IDLE',reason='CREDENTIAL_ROTATED',supports_v2=?,seen_at=?,active_revision=0,active_mode='NONE',active_duration_ms=0,active_until_ms=0,active_received_at=0,active_applied_revision=0,active_local_unlock_revision=0 WHERE device_key=?",str(d.credential_hash),v2Client?1:0,now,key);
          q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
          row=timedLock(s,key)!;
        }else{
          if((v2Client?1:0)!==Number(row.supports_v2||0)){
            if(v2Client&&Number(row.active_revision||0)===0&&Number(row.until_ms||0)>now&&!["REJECTED","CANCELLED","EXPIRED","UNLOCKED"].includes(str(row.status)||"IDLE")){
              q.exec("UPDATE pdam_timed_lock SET supports_v2=1,seen_at=?,active_revision=revision,active_mode='TIMED',active_duration_ms=duration_ms,active_until_ms=until_ms,active_received_at=received_at,active_applied_revision=applied_revision WHERE device_key=?",now,key);
            }else{
              q.exec("UPDATE pdam_timed_lock SET supports_v2=?,seen_at=? WHERE device_key=?",v2Client?1:0,now,key);
            }
            metaChanged=true;
          }else if(now-Number(row.seen_at)>30_000){
            q.exec("UPDATE pdam_timed_lock SET seen_at=? WHERE device_key=?",now,key);
          }
          if(metaChanged){q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);row=timedLock(s,key)!;}
        }
      }
      const curRev=Number(row.revision);
      let received=Number(row.received_revision),applied=Number(row.applied_revision);
      let until=Number(row.until_ms),receivedAt=Number(row.received_at||0);
      let desired=str(row.desired_state)||"UNLOCKED",mode=str(row.mode)||"TIMED",status=str(row.status)||"IDLE",reason=str(row.reason);
      const durationMs=Number(row.duration_ms||0),expiresAt=Number(row.expires_at||0);
      let activeRev=Number(row.active_revision||0),activeMode=str(row.active_mode)||"NONE";
      let activeDur=Number(row.active_duration_ms||0),activeUntil=Number(row.active_until_ms||0);
      let activeRecAt=Number(row.active_received_at||0),activeAppRev=Number(row.active_applied_revision||0);
      let activeLocalUnlock=Number(row.active_local_unlock_revision||0);

      // 24h pending TTL expiry check BEFORE accepting receipt or delivering pending lock.
      // Only expires the pending command; NEVER clears an already-active prior lock (active_*).
      if(desired==="LOCKED"&&received<curRev&&expiresAt>0&&now>=expiresAt){
        desired="UNLOCKED";until=0;status="EXPIRED";reason="PENDING_TTL_EXPIRED";
        q.exec("UPDATE pdam_timed_lock SET desired_state='UNLOCKED',until_ms=0,status='EXPIRED',reason='PENDING_TTL_EXPIRED' WHERE device_key=?",key);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      }

      if(b.lock_received_revision!==undefined){
        const report=int(b.lock_received_revision);
        if(report<0||report>curRev)return fail(409,"TIMED_LOCK_RECEIPT_INVALID");
        if(report>received){
          received=report;
          if(report===curRev&&desired==="LOCKED"&&status==="PENDING_DELIVERY"){
            // First verified receipt for this revision: start finite duration NOW (never restart on duplicate ACK!)
            if(receivedAt===0){
              receivedAt=now;
              if(mode==="TIMED"&&durationMs>0&&until===0){until=receivedAt+durationMs;}
            }
            status="RECEIVED";
          }else if(report===curRev&&desired==="UNLOCKED"&&status==="UNLOCK_QUEUED"){
            status="UNLOCKED";
          }
        }
      }
      if(b.lock_applied_revision!==undefined){
        const report=int(b.lock_applied_revision);
        if(report<0||report>received)return fail(409,"TIMED_LOCK_APPLY_NOT_RECEIVED");
        if(report>applied){
          applied=report;
          if(report===curRev&&desired==="LOCKED"&&!["REJECTED","EXPIRED","CANCELLED","UNLOCKED"].includes(status)&&(mode==="INDEFINITE"||until>now)){
            status="LOCKED";
            // Replacement/new lock is now verified applied on device -> atomically promote to active_*
            activeRev=curRev;
            activeMode=mode==="INDEFINITE"?"INDEFINITE":"TIMED";
            activeDur=activeMode==="TIMED"?durationMs:0;
            activeUntil=activeMode==="TIMED"?until:0;
            activeRecAt=receivedAt||now;
            activeAppRev=curRev;
          }else if(report===curRev&&desired==="UNLOCKED"&&status==="UNLOCK_QUEUED"){
            status="UNLOCKED";
          }
        }
      }
      // Device rejected lock command (e.g. indefinite lock missing recovery prereq).
      // Terminates ONLY the rejected command; NEVER clears an already-active prior lock (active_*).
      if(b.lock_rejected_revision!==undefined){
        const report=int(b.lock_rejected_revision);
        if(report<1||report>curRev)return fail(409,"TIMED_LOCK_REJECT_INVALID");
        if(report===curRev&&desired==="LOCKED"&&status!=="LOCKED"&&applied<curRev){
          received=Math.max(received,report);
          desired="UNLOCKED";until=0;status="REJECTED";reason=str(b.lock_reject_reason).trim().slice(0,120)||"DEVICE_REJECTED";
        }
      }
      // A device-authenticated local OTP release clears the exact active or current
      // already-received lease. Unlocking an older active r1 while r2 is pending clears r1
      // (so r1 is never resurrected if r2 fails) without cancelling the newer r2 command.
      if(b.lock_local_unlock_revision!==undefined){
        const report=int(b.lock_local_unlock_revision);
        if(report<1||report>curRev||report>received)return fail(409,"TIMED_LOCK_LOCAL_UNLOCK_INVALID");
        if(activeRev>0&&report===activeRev){
          activeLocalUnlock=Math.max(activeLocalUnlock,report);
          activeRev=0;activeMode="NONE";activeDur=0;activeUntil=0;activeRecAt=0;activeAppRev=0;
        }
        if(report===curRev){
          activeLocalUnlock=Math.max(activeLocalUnlock,report);
          if(activeRev<=report){activeRev=0;activeMode="NONE";activeDur=0;activeUntil=0;activeRecAt=0;activeAppRev=0;}
          until=0;desired="UNLOCKED";status="UNLOCKED";reason="LOCAL_OTP_UNLOCK";
        }
      }
      if(received!==Number(row.received_revision)||applied!==Number(row.applied_revision)||until!==Number(row.until_ms)||receivedAt!==Number(row.received_at||0)||desired!==(str(row.desired_state)||"UNLOCKED")||status!==(str(row.status)||"IDLE")||reason!==str(row.reason)||activeRev!==Number(row.active_revision||0)||activeMode!==(str(row.active_mode)||"NONE")||activeDur!==Number(row.active_duration_ms||0)||activeUntil!==Number(row.active_until_ms||0)||activeRecAt!==Number(row.active_received_at||0)||activeAppRev!==Number(row.active_applied_revision||0)||activeLocalUnlock!==Number(row.active_local_unlock_revision||0)){
        q.exec("UPDATE pdam_timed_lock SET received_revision=?,applied_revision=?,until_ms=?,received_at=?,desired_state=?,status=?,reason=?,active_revision=?,active_mode=?,active_duration_ms=?,active_until_ms=?,active_received_at=?,active_applied_revision=?,active_local_unlock_revision=? WHERE device_key=?",received,applied,until,receivedAt,desired,status,reason,activeRev,activeMode,activeDur,activeUntil,activeRecAt,activeAppRev,activeLocalUnlock,key);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      }
      const nextRow:Row={...row,received_revision:received,applied_revision:applied,until_ms:until,received_at:receivedAt,desired_state:desired,status,reason,active_revision:activeRev,active_mode:activeMode,active_duration_ms:activeDur,active_until_ms:activeUntil,active_received_at:activeRecAt,active_applied_revision:activeAppRev,active_local_unlock_revision:activeLocalUnlock};
      const act=activeLockSnapshot(nextRow,now);
      const cmdStatus=timedLockCommandStatus(nextRow,now);
      const effStatus=timedLockEffectiveStatus(nextRow,now);
      const deliveringNewLock=desired==="LOCKED"&&(cmdStatus==="PENDING_DELIVERY"||cmdStatus==="RECEIVED");
      let deliverUntil=0,deliverRemaining=0,respMode="NONE",respDesired="UNLOCKED",respDuration=0,respStatus=effStatus,respReceivedAt=receivedAt;
      if(deliveringNewLock){
        const deliverIndef=v2Client&&mode==="INDEFINITE";
        deliverUntil=deliverIndef?0:until;
        deliverRemaining=deliverIndef?0:(received<curRev&&v2Client&&until===0?durationMs:Math.max(0,until-now));
        respMode=mode;
        respDesired="LOCKED";
        respDuration=durationMs;
        respStatus=cmdStatus;
      }else if(act.active){
        // Keep the effective active lock authoritative (e.g. r1 remains locked after r2 is REJECTED/EXPIRED)
        // and never emit UNLOCKED / remaining_ms=0 to either v2 or legacy v1 clients while r1 is active.
        const deliverIndef=v2Client&&act.mode==="INDEFINITE";
        deliverUntil=deliverIndef?0:(act.mode==="TIMED"?act.until_ms:0);
        deliverRemaining=deliverIndef?0:(act.mode==="TIMED"?act.remaining_ms:0);
        respMode=act.mode;
        respDesired="LOCKED";
        respDuration=act.duration_ms;
        respStatus="LOCKED";
        respReceivedAt=act.received_at;
      }
      timed_lock={
        revision:curRev,
        until_ms:deliverUntil,
        remaining_ms:deliverRemaining,
        received_revision:received,
        applied_revision:applied,
        ...(v2Client?{mode:respMode,desired_state:respDesired,duration_ms:respDuration,status:respStatus,command_status:cmdStatus,command_mode:mode,command_reason:reason,reason,expires_at:expiresAt,received_at:respReceivedAt,active_lock:act.active,active_revision:act.active?act.revision:0,active_mode:act.active?act.mode:"NONE",active_until_ms:act.active?act.until_ms:0,active_remaining_ms:act.active?act.remaining_ms:0,active_applied_revision:act.active?act.applied_revision:0}:{}),
      };
    }
    if(b.locate_v1===true){
      const now=Date.now();
      let loc=locateRow(s,key);
      if(!loc){
        q.exec("INSERT INTO pdam_locate(device_key,credential_hash,supports_v1,seen_at) VALUES(?,?,1,?)",key,str(d.credential_hash),now);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
        loc=locateRow(s,key)!;
      }else if(str(loc.credential_hash)&&str(loc.credential_hash)!==str(d.credential_hash)){
        q.exec("UPDATE pdam_locate SET credential_hash=?,desired_state='IDLE',status='IDLE',reason='CREDENTIAL_ROTATED',supports_v1=1,seen_at=? WHERE device_key=?",str(d.credential_hash),now,key);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
        loc=locateRow(s,key)!;
      }else if(Number(loc.supports_v1||0)!==1||now-Number(loc.seen_at||0)>30_000){
        q.exec("UPDATE pdam_locate SET supports_v1=1,seen_at=? WHERE device_key=?",now,key);
        if(Number(loc.supports_v1||0)!==1){q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);loc=locateRow(s,key)!;}
      }
      const curRev=Number(loc.revision);
      let rec=Number(loc.received_revision),desired=str(loc.desired_state)||"IDLE",status=str(loc.status)||"IDLE";
      let startedAt=Number(loc.started_at||0),endedAt=Number(loc.ended_at||0),endRev=Number(loc.end_revision||0),reason=str(loc.reason);
      if(b.locate_received_revision!==undefined){
        const report=int(b.locate_received_revision);
        if(report<0||report>curRev)return fail(409,"LOCATE_RECEIPT_INVALID");
        if(report>rec)rec=report;
      }
      if(b.locate_state!==undefined&&b.locate_state_revision!==undefined){
        const lRev=int(b.locate_state_revision);
        const lState=str(b.locate_state).trim().toUpperCase();
        const allowed=["RINGING","STOPPED_LOCAL","STOPPED_TIMEOUT","STOPPED_REMOTE","FAILED_NO_PERMISSION","FAILED_PLAYBACK","FAILED_NO_OUTPUT"];
        if(lRev<1||lRev>curRev||!allowed.includes(lState))return fail(409,"LOCATE_STATE_INVALID");
        // Ignore stale revision ACKs; apply only when matching current revision
        if(lRev===curRev){
          rec=Math.max(rec,lRev);
          if(lState==="RINGING"){
            if(desired==="RINGING"){status="RINGING";if(startedAt===0)startedAt=now;}
          }else{
            desired="IDLE";status=lState;endedAt=now;endRev=lRev;reason=str(b.locate_reason).trim().slice(0,120);
          }
        }
      }
      if(rec!==Number(loc.received_revision)||desired!==(str(loc.desired_state)||"IDLE")||status!==(str(loc.status)||"IDLE")||startedAt!==Number(loc.started_at||0)||endedAt!==Number(loc.ended_at||0)||endRev!==Number(loc.end_revision||0)||reason!==str(loc.reason)){
        q.exec("UPDATE pdam_locate SET received_revision=?,desired_state=?,status=?,started_at=?,ended_at=?,end_revision=?,reason=? WHERE device_key=?",rec,desired,status,startedAt,endedAt,endRev,reason,key);
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      }
      locate={revision:curRev,desired_state:desired,status,duration_sec:60,received_revision:rec,end_revision:endRev};
    }
    if(b.maintenance_v1===true&&physical(s,key,d)){
      const now=Date.now(),owner=b.owner_present===true?1:0;
      const prior=first(s,"SELECT seen_at,owner_present FROM pdam_maintenance_cap WHERE device_key=?",key);
      if(!prior||Number(prior.owner_present)!==owner||now-Number(prior.seen_at)>30_000)
        q.exec("INSERT INTO pdam_maintenance_cap VALUES(?,?,?) ON CONFLICT(device_key) DO UPDATE SET seen_at=excluded.seen_at,owner_present=excluded.owner_present",key,now,owner);
      const row=maintenanceRow(s,key);
      if(row&&str(row.status)==="REQUESTED"&&maintenanceStatus(row)==="IN_PROGRESS"){
        const repair=repairIntent(s,row);
        if(!repair)owner_maintenance={requestId:row.request_id,action:"REVOKE_LAUNCHER_OWNER",device_key:key};
        else if(b.repair_v2===true&&owner===1&&idle(d)&&equal(str(repair.credential_hash),str(d.credential_hash))&&currentMaintenanceOwner(s,str(row.actor)))
          owner_maintenance={requestId:row.request_id,action:"REVOKE_LAUNCHER_OWNER",device_key:key,repair_v2:true};
      }
    }
    const reportedVer=str(b.client_version||b.launcher_version).trim().slice(0,64);
    if(reportedVer&&reportedVer!==str(d.launcher_version))q.exec("UPDATE pdam_device SET launcher_version=? WHERE device_key=?",reportedVer,key);
    const revision=Number(meta(s).policy_rev),sent=Number(d.policy_sent_rev);
    let received=Number(d.policy_received_rev),applied=Number(d.policy_applied_rev);
    if(b.received_policy_rev!==undefined){
      const report=int(b.received_policy_rev);
      if(report<0||report>sent)return fail(409,"POLICY_RECEIPT_NOT_DELIVERED");
      received=Math.max(received,report);
    }
    if(b.applied_policy_rev!==undefined){
      const report=int(b.applied_policy_rev);
      if(report<0||report>received)return fail(409,"POLICY_APPLY_NOT_RECEIVED");
      applied=Math.max(applied,report);
    }
    const devPolicyRev=Number(d.device_policy_revision||0);
    const changed=int(b.policy_rev)!==revision||sent<revision||(b.device_policy_revision!==undefined&&int(b.device_policy_revision)!==devPolicyRev);
    const package_deny=effectivePackageDeny(s,key);
    const denySet=new Set(package_deny);
    const policy=changed?q.exec<Row>("SELECT device_key,package_name,cert_hash,allowed FROM pdam_policy WHERE device_key='' OR device_key=? ORDER BY device_key,package_name,cert_hash",key).toArray().map(r=>({...r,allowed:denySet.has(str(r.package_name))?0:Number(r.allowed)})):undefined;
    // Opt-in refresh only: authenticated, enrolled PDA; minimum data (employee code).
    // Match the exact online lookup: ambiguous active codes are excluded.
    let employee_codes:string[]|undefined;
    if(b.employee_directory===true){
      const rows=q.exec<Row>("SELECT MIN(COALESCE(NULLIF(trim(employee_code),''),NULLIF(substr(user_id,instr(user_id,':')+1),''),user_id)) AS employee_code FROM users WHERE status='ACTIVE' GROUP BY lower(COALESCE(NULLIF(trim(employee_code),''),NULLIF(substr(user_id,instr(user_id,':')+1),''),user_id)) HAVING count(*)=1 AND min(length(trim(COALESCE(display_name,''))))>0 ORDER BY lower(employee_code) LIMIT 10001").toArray();
      if(rows.length>10000)return fail(503,"EMPLOYEE_DIRECTORY_TOO_LARGE");
      employee_codes=rows.map(r=>str(r.employee_code)).filter(code=>employeeRe.test(code));
    }
    // Return the shared OTP secret only to authenticated enrolled devices,
    // and only when their installed key version differs.
    const fleet=first(s,"SELECT version,secret FROM pdam_fleet_key WHERE id=1");
    const fleet_version=Number(fleet?.version||0);
    const fleet_secret=fleet&&int(b.fleet_version)!==fleet_version?str(fleet.secret):undefined;
    const nextSent=changed?revision:sent;
    if(nextSent!==sent||received!==Number(d.policy_received_rev)||applied!==Number(d.policy_applied_rev)){
      const rev=bump(s);
      q.exec("UPDATE pdam_device SET policy_sent_rev=?,policy_received_rev=?,policy_applied_rev=?,state_rev=? WHERE device_key=?",nextSent,received,applied,rev,key);
    }
    let notices:unknown=undefined;
    let revoked_notices:unknown=undefined;
    if(b.notice_v1===true){
      const now=Date.now();
      const pending=q.exec<Row>("SELECT m.message_id,m.text,m.expires_at,t.sent_at,t.fallback_notified_at,t.displayed_at FROM pdam_notice_target t JOIN pdam_notice m ON m.message_id=t.message_id WHERE t.device_key=? AND t.dismissed_at=0 AND t.revoked_at=0 AND m.expires_at>? ORDER BY m.created_at,m.message_id LIMIT 20",key,now).toArray();
      for(const item of pending)if(Number(item.sent_at)===0)q.exec("UPDATE pdam_notice_target SET sent_at=? WHERE message_id=? AND device_key=?",now,str(item.message_id),key);
      if(pending.some(item=>Number(item.sent_at)===0))bump(s);
      notices=pending.map(item=>({message_id:str(item.message_id),text:str(item.text),remaining_ms:Math.max(1,Number(item.expires_at)-now),fallback_notified:Number(item.fallback_notified_at)>0,displayed:Number(item.displayed_at)>0,dismissed:Number(item.dismissed_at)>0}));
      const revokedRows=q.exec<Row>("SELECT message_id,revoked_at,revoke_revision FROM pdam_notice_target WHERE device_key=? AND revoked_at>0 AND (revoked_ack_at=0 OR revoked_at>?) ORDER BY revoked_at DESC LIMIT 50",key,now-24*60*60_000).toArray();
      revoked_notices=revokedRows.map(item=>({message_id:str(item.message_id),revoked_at:Number(item.revoked_at),revoke_revision:Number(item.revoke_revision)}));
    }
    const apk_jobs=b.apk_v1===true?(apkIdle(s,d)?q.exec<Row>("SELECT a.*,t.status,x.kind AS delivery_kind,x.url AS delivery_url,g.download_token FROM pdam_apk a JOIN pdam_apk_target t ON a.job_id=t.job_id LEFT JOIN pdam_apk_delivery x ON x.job_id=a.job_id LEFT JOIN pdam_apk_delivery_target g ON g.job_id=a.job_id AND g.device_key=t.device_key WHERE t.device_key=? AND a.dispatched=1 AND a.cancelled=0 AND (a.expires_at>? OR (a.byte_size=0 AND t.status IN ('installing','awaiting_confirmation'))) AND (a.byte_size>0 OR (?=1 AND EXISTS(SELECT 1 FROM pdam_apk_remove_target x WHERE x.job_id=a.job_id AND x.device_key=t.device_key AND x.credential_hash=?))) AND (x.job_id IS NULL OR (?=1 AND g.credential_hash=?)) AND t.status IN ('pending','downloading','awaiting_confirmation','installing') ORDER BY a.job_id LIMIT 1",key,Date.now(),b.apk_remove_v1===true?1:0,str(d.credential_hash),b.apk_delivery_v2===true?1:0,str(d.credential_hash)).toArray().map(row=>({...apkJobManifest(row,row.delivery_kind?{kind:row.delivery_kind}:undefined),...(row.delivery_kind?{delivery_url:str(row.delivery_url),...(row.delivery_kind==="LAN"?{delivery_token:str(row.download_token)}:{})}:{}),status:str(row.status),remaining_ms:Math.max(apkRemove(row)?1:0,Number(row.expires_at)-Date.now()),...(apkRemove(row)&&Number(row.expires_at)<=Date.now()?{receipt_only:true}:{})})):[]):undefined;
    updateTelemetry(s,d,b,Date.now());
    updateLauncherCapabilities(s,device(s,key)||d,b,Date.now());
    if(b.permission_report_v1!==undefined){
      const pr=upsertPermissionReport(s,device(s,key)||d,b.permission_report_v1,Date.now());
      if(pr.status!==200)return pr;
    }
    const session_link_qa=b.session_link_qa_v1===true?qaView(qaLink(s,key)):undefined;
    if(b.session_ack_revision!==undefined&&b.closed_session_ack!==undefined){
      const curDev=device(s,key)||d;
      const ackRev=int(b.session_ack_revision);
      const curSessRev=Number(curDev.session_revision||0);
      const curSyncedRev=Number(curDev.session_synced_revision||0);
      const closedAck=typeof b.closed_session_ack==="string"?b.closed_session_ack.trim():"";
      const lastClosed=str(curDev.last_returned_session);
      if(!str(curDev.session)&&Boolean(closedAck)&&Boolean(lastClosed)&&closedAck===lastClosed&&ackRev>0&&ackRev===curSessRev&&ackRev>curSyncedRev){
        q.exec("UPDATE pdam_device SET session_synced_revision=?,state_rev=? WHERE device_key=?",ackRev,bump(s),key);
      }
    }
    const fresh=device(s,key)||d,cond=condition(s,key),otpMeta=otpKeyMeta(s,key);
    const journalPending=b.journal_pending===true,commands=deviceCommands(s,key,Date.now(),journalPending),status=displayStatus(s,fresh);
    let canonAsset=canonicalAsset(s,str(fresh.serial));
    if(b.department_loan_v1===true&&canonAsset&&str(canonAsset.department_loan_state)==="PENDING_SYNC"){
      const ackRev=int(b.department_loan_ack_rev);
      const curDeptRev=Number(canonAsset.department_loan_rev||0);
      const hasPendingJournal=journalPending||!!first(s,"SELECT 1 FROM pdam_offline_journal WHERE device_key=? AND pending_reconciliation=1 LIMIT 1",key);
      if(ackRev===curDeptRev&&curDeptRev>0&&!hasPendingJournal&&!str(fresh.session)&&!str(fresh.conflict_session)&&Number(fresh.return_pending)!==1){
        const ackNow=Date.now();
        q.exec("UPDATE pdam_asset SET department_loan_state='ACTIVE',updated_at=? WHERE asset_id=?",ackNow,str(canonAsset.asset_id));
        q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
        q.exec("INSERT INTO pdam_asset_audit VALUES(?,?,?,?,?,?,?,?,?)",crypto.randomUUID(),str(canonAsset.asset_id),"dept-ack:"+key+":"+curDeptRev,"pda-device","ASSET_DEPT_LOAN_ACK",Number(canonAsset.asset_revision),Number(canonAsset.asset_revision),ackNow,JSON.stringify({actor:"pda-device",target:{asset_id:str(canonAsset.asset_id),serial:str(canonAsset.serial),device_key:key},before:{department_loan_state:"PENDING_SYNC",department_loan_rev:curDeptRev},after:{department_loan_state:"ACTIVE",department_loan_rev:curDeptRev}}));
        canonAsset=canonicalAsset(s,str(fresh.serial));
      }
    }
    const devAssetState=canonAsset?str(canonAsset.asset_state):"AVAILABLE";
    const devDeptState=canonAsset?str(canonAsset.department_loan_state)||"NONE":"NONE";
    const devDeptRev=canonAsset?Number(canonAsset.department_loan_rev||0):0;
    const borrowBlocked=devDeptState!=="NONE"||(devAssetState==="LENT_OUT"&&!str(fresh.session))||devAssetState==="DAMAGED_AT_DC"||devAssetState==="SENT_FOR_REPAIR";
    return ok({session_link_qa,owner_maintenance,timed_lock,locate,notices,revoked_notices,apk_jobs,commands,deferred_commands:journalPending&&commands.length===0,employee_codes,fleet_version,fleet_secret,...otpMeta,server_now_ms:Date.now(),device_key:key,serial:str(d.serial),loan_rev:current,session:str(d.session),employee_code:str(d.employee),full_name:str(d.full_name),contractor:str(d.contractor),
      shift_v1:true,permission_report_v1:true,notice_display_v1:true,...deviceShiftView(s,fresh),
      return_pending:Number(d.return_pending)===1,conflict_session:str(d.conflict_session),conflict_discard:Number(d.conflict_discard)===1,policy_rev:revision,device_policy_revision:Number(fresh.device_policy_revision||0),global_policy_revision:Number(meta(s).global_policy_revision||0),package_deny,policy,
      broken:cond.broken,damaged:cond.damaged,condition_state:cond.condition_state,condition_label:conditionLabel(cond.condition_state),review_required:cond.review_required,status,status_label:statusLabel(status),lifecycle:deviceLifecycle(s,fresh),session_revision:Number(fresh.session_revision||0),session_synced_revision:Number(fresh.session_synced_revision||0),last_returned_session:str(fresh.last_returned_session),charging:Number(fresh.charging||0)===1,charging_at:Number(fresh.charging_at||0),...connectivityFor(s,fresh),charge_result,session_link_allowed:!!qaPickerUser(s,str(d.employee)),
      asset_state:devAssetState,department_loan_state:devDeptState,department_loan_rev:devDeptRev,borrow_blocked:borrowBlocked,
      policy_sent_rev:nextSent,policy_received_rev:received,policy_applied_rev:applied});
  }
  if(operation==="otp-provision"){
    const now=Date.now(),rotate=b.rotate===true;
    const active=first(s,"SELECT otp_key_version,secret_hex,acked_at FROM pdam_device_otp_key WHERE device_key=? AND state='ACTIVE' ORDER BY otp_key_version DESC LIMIT 1",key);
    const pending=first(s,"SELECT otp_key_version,secret_hex,state FROM pdam_device_otp_key WHERE device_key=? AND state IN ('PENDING','PROVISIONED') ORDER BY otp_key_version DESC LIMIT 1",key);
    const maxVer=Number(first(s,"SELECT COALESCE(MAX(otp_key_version),0) AS v FROM pdam_device_otp_key WHERE device_key=?",key)?.v||0);
    if(b.expected_version!==undefined){
      const expected=int(b.expected_version),currentVer=Number(active?.otp_key_version||0);
      if(expected!==currentVer)return {status:409,body:{error:"KEY_VERSION_MISMATCH",error_code:"KEY_VERSION_MISMATCH",active_version:currentVer}};
    }
    if(rotate){
      q.exec("UPDATE pdam_device_otp_key SET state='RETIRING' WHERE device_key=? AND state='ACTIVE'",key);
      q.exec("UPDATE pdam_device_otp_key SET state='REVOKED',revoked_at=? WHERE device_key=? AND state IN ('PENDING','PROVISIONED')",now,key);
      const nextVer=maxVer+1,secret=randomKey();
      q.exec("INSERT INTO pdam_device_otp_key(device_key,otp_key_version,secret_hex,state,created_at,provisioned_at) VALUES(?,?,?,'PROVISIONED',?,?)",key,nextVer,secret,now,now);
      return ok({device_key:key,serial:str(d.serial),otp_key_version:nextVer,device_otp_key_hex:secret,state:"PROVISIONED",server_now_ms:now});
    }
    if(pending){
      if(str(pending.state)==="PENDING")q.exec("UPDATE pdam_device_otp_key SET state='PROVISIONED',provisioned_at=? WHERE device_key=? AND otp_key_version=?",now,key,Number(pending.otp_key_version));
      return ok({device_key:key,serial:str(d.serial),otp_key_version:Number(pending.otp_key_version),device_otp_key_hex:str(pending.secret_hex),state:"PROVISIONED",server_now_ms:now});
    }
    if(active){
      const cur=b.current_version!==undefined?int(b.current_version):-1;
      if(cur===Number(active.otp_key_version))return ok({device_key:key,serial:str(d.serial),otp_key_version:Number(active.otp_key_version),state:"ACTIVE",already_active:true,server_now_ms:now});
      return ok({device_key:key,serial:str(d.serial),otp_key_version:Number(active.otp_key_version),device_otp_key_hex:str(active.secret_hex),state:"ACTIVE",server_now_ms:now});
    }
    const nextVer=maxVer+1,secret=randomKey();
    q.exec("INSERT INTO pdam_device_otp_key(device_key,otp_key_version,secret_hex,state,created_at,provisioned_at) VALUES(?,?,?,'PROVISIONED',?,?)",key,nextVer,secret,now,now);
    return ok({device_key:key,serial:str(d.serial),otp_key_version:nextVer,device_otp_key_hex:secret,state:"PROVISIONED",server_now_ms:now});
  }
  if(operation==="otp-provision-ack"){
    const version=b.otp_key_version!==undefined?int(b.otp_key_version):int(b.key_version);
    if(version<1)return {status:400,body:{error:"INVALID_OTP_KEY_VERSION",error_code:"INVALID_OTP_KEY_VERSION"}};
    const row=first(s,"SELECT otp_key_version,state,acked_at FROM pdam_device_otp_key WHERE device_key=? AND otp_key_version=?",key,version);
    const now=Date.now();
    if(!row||["REVOKED","RETIRING"].includes(str(row.state))){
      return {status:409,body:{error:"KEY_VERSION_MISMATCH",error_code:"KEY_VERSION_MISMATCH"}};
    }
    if(str(row.state)==="ACTIVE"){
      return ok({ok:true,device_key:key,otp_key_version:version,state:"ACTIVE",acked_at:Number(row.acked_at),duplicate:true,server_now_ms:now});
    }
    q.exec("UPDATE pdam_device_otp_key SET state='REVOKED',revoked_at=? WHERE device_key=? AND otp_key_version<>? AND state IN ('ACTIVE','RETIRING')",now,key,version);
    q.exec("UPDATE pdam_device_otp_key SET state='ACTIVE',provisioned_at=CASE WHEN provisioned_at=0 THEN ? ELSE provisioned_at END,acked_at=? WHERE device_key=? AND otp_key_version=?",now,now,key,version);
    q.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
    return ok({ok:true,device_key:key,otp_key_version:version,state:"ACTIVE",acked_at:now,duplicate:false,server_now_ms:now});
  }
  if(operation==="local-policy"){
    // A provisioned PDA may update only its own certificate-bound rule.
    // Compare the previous per-device value, not unrelated global revisions.
    const pkg=str(b.package_name),cert=str(b.cert_hash),expected=int(b.expected);
    if(pkg.length>200||!packageRe.test(pkg)||!keyRe.test(cert)||typeof b.allowed!=="boolean"||![-1,0,1].includes(expected))
      return fail(400,"INVALID_POLICY");
    const row=first(s,"SELECT allowed FROM pdam_policy WHERE device_key=? AND package_name=? AND cert_hash=?",key,pkg,cert);
    const prior=row?Number(row.allowed):-1,desired=b.allowed?1:0;
    if(prior===desired)return ok({policy_rev:Number(meta(s).policy_rev)});
    if(prior!==expected)return fail(409,"LOCAL_POLICY_CONFLICT");
    q.exec("INSERT INTO pdam_policy VALUES(?,?,?,?) ON CONFLICT(device_key,package_name,cert_hash) DO UPDATE SET allowed=excluded.allowed",key,pkg,cert,desired);
    bump(s,true);
    q.exec("UPDATE pdam_device SET device_policy_revision=device_policy_revision+1 WHERE device_key=?",key);
    return ok({policy_rev:Number(meta(s).policy_rev),device_policy_revision:Number(device(s,key)?.device_policy_revision||0)});
  }
  if(operation==="apps"){
    const hash=str(b.app_hash);
    if(!keyRe.test(hash)||!Array.isArray(b.apps)||b.apps.length>500)return fail(400,"INVALID_APP_SNAPSHOT");
    const apps:Body[]=[],seen=new Set<string>();
    for(const v of b.apps){
      if(!v||typeof v!=="object")return fail(400,"INVALID_APP");
      const app=v as Body,pkg=str(app.package_name),cert=str(app.cert_hash),label=str(app.label),version=int(app.version_code);
      if(!packageRe.test(pkg)||pkg.length>200||!keyRe.test(cert)||label.length>200||version<0||seen.has(pkg))return fail(400,"INVALID_APP");
      seen.add(pkg);apps.push({package_name:pkg,cert_hash:cert,label,version_code:version});
    }
    if(hash!==str(d.app_hash)){
      const rev=bump(s);
      q.exec("UPDATE pdam_device SET app_hash=?,apps_json=?,state_rev=? WHERE device_key=?",hash,JSON.stringify(apps),rev,key);
    }
    return ok({app_hash:hash});
  }
  if(operation==="conflict-ack"){
    if(!str(d.conflict_session)&&str(b.session)&&str(b.session)===str(d.last_discarded_session))return ok({discarded:true,session:b.session});
    if(!str(d.conflict_session)||str(b.session)!==str(d.conflict_session)||!Number(d.conflict_discard))return fail(409,"CONFLICT_RESOLUTION_MISMATCH");
    const rev=bump(s);q.exec("UPDATE pdam_device SET last_discarded_session=conflict_session,conflict_session='',conflict_employee='',conflict_reason='',conflict_discard=0,state_rev=? WHERE device_key=?",rev,key);
    return ok({discarded:true,session:b.session});
  }
  if(operation==="borrow"||operation==="offline-borrow"){
    const offline=operation==="offline-borrow";
    // Pre-condition 409s stay plain failures (no offline conflict is recorded)
    // but still carry a structured error_code and one redacted audit row.
    const rejectEarly=(reason:string,extra:Body={})=>{
      auditBorrowRejection(s,key,reason,Number(d.loan_rev),"",extra);
      return {status:409,body:{error:reason,error_code:reason,...extra}};
    };
    // Once irreversible removal is authorized, do not admit another borrower
    // until its truthful terminal receipt. An expired pending job is not a fence.
    if(first(s,"SELECT t.job_id FROM pdam_apk_target t JOIN pdam_apk a ON a.job_id=t.job_id JOIN pdam_apk_remove_target x ON x.job_id=t.job_id AND x.device_key=t.device_key WHERE t.device_key=? AND x.credential_hash=? AND a.dispatched=1 AND a.cancelled=0 AND a.byte_size=0 AND t.status IN ('installing','awaiting_confirmation')",key,str(d.credential_hash)))return rejectEarly("APK_REMOVE_IN_PROGRESS");
    if(activeMaintenance(s,key)){
      const m=maintenanceRow(s,key)!;
      if(!offline||str(m.status)!=="REQUESTED")return rejectEarly("MAINTENANCE_IN_PROGRESS");
      // A real provisional offline loan takes precedence over an unclaimed
      // maintenance request; no existing loan is closed by maintenance.
      if(!repairIntent(s,m))q.exec("UPDATE pdam_owner_maintenance SET status='ACTIVE_LOAN',updated_at=?,error_code='ACTIVE_LOAN' WHERE request_id=?",Date.now(),str(m.request_id));
    }
    const code=str(b.employee_code).trim(),requested=str(b.session);
    if(!employeeLookupRe.test(code)){
      auditBorrowRejection(s,key,"INVALID_EMPLOYEE_CODE",current,"",{});
      return {status:400,body:{error:"INVALID_EMPLOYEE_CODE",error_code:"INVALID_EMPLOYEE_CODE",current_loan_revision:current}};
    }
    if(offline&&!/^offline:[0-9]{16}$/.test(requested)){
      auditBorrowRejection(s,key,"INVALID_OFFLINE_SESSION",current,"",{});
      return {status:400,body:{error:"INVALID_OFFLINE_SESSION",error_code:"INVALID_OFFLINE_SESSION",current_loan_revision:current}};
    }
    if(str(d.conflict_session)&&(Number(d.conflict_discard)||!offline||str(d.conflict_session)!==requested))return rejectEarly("OFFLINE_CONFLICT_PENDING",{conflict_reason:str(d.conflict_reason)||"OFFLINE_CONFLICT_PENDING"});
    // Every rejection keeps the legacy {error} field and adds the same value as
    // error_code plus non-sensitive operational diagnostics. Offline borrows
    // still record the conflict through conflict() for their existing flow.
    const reject=(status:number,reason:string,extra:Body={})=>{
      const base=offline?conflict(s,d,requested,code,status,reason):fail(status,reason);
      const errorCode=str((base.body as Body).error)||reason;
      if(base.status===409)auditBorrowRejection(s,key,errorCode,Number(d.loan_rev),"",extra);
      return {status:base.status,body:{...(base.body as Body),error_code:errorCode,...extra}};
    };
    if(str(d.session)){
    if(operation==="offline-borrow"&&requested===str(d.session)&&code.toLowerCase()===str(d.employee).toLowerCase())
        return ok({session:d.session,loan_rev:current,employee_code:str(d.employee),full_name:str(d.full_name),contractor:str(d.contractor),session_link_allowed:employee(s,code)?.session_link_allowed===true,...deviceShiftView(s,d)});
      return reject(409,"PDA_ALREADY_BORROWED",{active_device_count:str(d.employee)?Number(first(s,"SELECT count(*) AS n FROM pdam_device WHERE session<>'' AND lower(employee)=lower(?)",str(d.employee))?.n||0):0});
    }
    if(int(b.expected_revision)!==current)return reject(409,"LOAN_REVISION_CONFLICT",{current_loan_revision:current,expected_loan_revision:int(b.expected_revision)});
    if(offline&&(requested===str(d.last_returned_session)||requested===str(d.last_discarded_session)))return reject(409,"OFFLINE_SESSION_REPLAY");
    const e=employee(s,code);
    if(!e)return reject(404,"EMPLOYEE_NOT_ACTIVE_OR_AMBIGUOUS");
    if(damaged(s,key))return reject(409,"PDA_DAMAGED",{condition_state:condition(s,key).condition_state});
    const borrowAsset=canonicalAsset(s,str(d.serial));
    if(borrowAsset&&(str(borrowAsset.department_loan_state)!=="NONE"||(str(borrowAsset.asset_state)==="LENT_OUT"&&!str(d.session)))){
      return reject(409,"PDA_DEPARTMENT_LENT_OUT",{asset_state:str(borrowAsset.asset_state),department_loan_state:str(borrowAsset.department_loan_state)||"NONE",department_loan_rev:Number(borrowAsset.department_loan_rev||0)});
    }
    const canonical=str(e.employee_code),empKey=canonical.toLowerCase();
    const limit=multiDeviceLimit(s,empKey);
    const count=Number(first(s,"SELECT count(*) AS n FROM pdam_device WHERE lower(employee)=lower(?) AND session<>''",canonical)?.n||0);
    if(count>=limit)return reject(409,"EMPLOYEE_LIMIT_REACHED",{active_device_count:count,multi_device_limit:limit});
    const now=Date.now();
    // Validate shift inputs BEFORE writing any loan or shift rows (atomic transactionSync safety).
    const requestedShift=b.shift_code!==undefined?parseShiftCode(b.shift_code):null;
    if(b.shift_code!==undefined&&!requestedShift){
      return {status:400,body:{error:"INVALID_SHIFT_CODE",error_code:"INVALID_SHIFT_CODE"}};
    }
    let resolvedBusinessDate="",resolvedContinued=false,resolvedTimeVerified=false,onlineStartedAt=0;
    let createShiftCode:ShiftCode|null=null;
    if(!offline){
      onlineStartedAt=now;
      if(b.preview_business_date!==undefined&&b.preview_business_date!==null){
        const prevDate=str(b.preview_business_date).trim();
        if(!isIsoBusinessDate(prevDate))return {status:400,body:{error:"INVALID_BUSINESS_DATE",error_code:"INVALID_BUSINESS_DATE"}};
      }
      const day=resolveBusinessDayForLogin(s,empKey,now);
      if(day.needs_verification){
        // Ambiguous overnight continuation due to recent unverified offline exit:
        // allow online borrow to succeed, preserve real server started_at, and hold as PENDING_SHIFT_VERIFICATION.
        resolvedBusinessDate="";
        resolvedContinued=false;
        resolvedTimeVerified=false;
      }else{
        resolvedBusinessDate=day.business_date;
        resolvedContinued=day.continued_from_previous_day;
        resolvedTimeVerified=true;
        const existingSh=employeeShiftRow(s,empKey,resolvedBusinessDate);
        if(b.preview_business_date!==undefined&&b.preview_business_date!==null){
          const prevDate=str(b.preview_business_date).trim();
          if(prevDate!==resolvedBusinessDate){
            return {status:409,body:{error:"SHIFT_BUSINESS_DATE_CHANGED",error_code:"SHIFT_BUSINESS_DATE_CHANGED",preview_business_date:prevDate,current_business_date:resolvedBusinessDate,continued_from_previous_day:resolvedContinued,existing_shift:existingSh?{shift_code:str(existingSh.shift_code),shift_label:shiftLabel(existingSh.shift_code),shift_revision:Number(existingSh.shift_revision||1)}:null}};
          }
        }
        if(existingSh){
          const curCode=str(existingSh.shift_code);
          if(requestedShift&&requestedShift!==curCode){
            return {status:409,body:{error:"SHIFT_ALREADY_ASSIGNED",error_code:"SHIFT_ALREADY_ASSIGNED",business_date:resolvedBusinessDate,shift_code:curCode,shift_label:shiftLabel(curCode),shift_revision:Number(existingSh.shift_revision||1)}};
          }
        }else if(b.shift_v1===true){
          if(!requestedShift){
            return {status:409,body:{error:"SHIFT_REQUIRED",error_code:"SHIFT_REQUIRED",business_date:resolvedBusinessDate,continued_from_previous_day:resolvedContinued,allowed_shifts:[...SHIFT_CODES]}};
          }
          createShiftCode=requestedShift;
        }else if(requestedShift){
          createShiftCode=requestedShift;
        }
      }
    }else{
      // Offline borrow has no server-verifiable timestamp proof: never trust client time_trusted or borrowed_at.
      // Keep offline borrow admitted; stay PENDING_SHIFT_VERIFICATION and never mint shift from client payload.
      verifyOfflineEventTime(b.borrowed_at,b.time_trusted);
      resolvedBusinessDate="";
      resolvedContinued=false;
      resolvedTimeVerified=false;
    }
    const session=offline?requested:crypto.randomUUID();
    if(createShiftCode&&resolvedBusinessDate){
      q.exec("INSERT INTO pdam_employee_shift(employee_key,employee_code,business_date,shift_code,shift_revision,source,updated_by,updated_at,created_at) VALUES(?,?,?,?,1,?,?,?,?)",empKey,canonical,resolvedBusinessDate,createShiftCode,"LAUNCHER",key,now,now);
      auditShiftChange(s,key,"LAUNCHER_FIRST_SELECT",empKey,canonical,resolvedBusinessDate,"",createShiftCode,0,1,"","first shift selection on borrow",{device_key:key,session},now);
    }
    const activeShiftAfter=resolvedBusinessDate?employeeShiftRow(s,empKey,resolvedBusinessDate):undefined;
    const lssStatus=!resolvedTimeVerified?"PENDING_SHIFT_VERIFICATION":(activeShiftAfter?"ASSIGNED":"PENDING_SELECTION");
    const lssDateSource=!resolvedTimeVerified?"UNVERIFIED":"SERVER_ONLINE";
    const startedAt=!offline?onlineStartedAt:0;
    q.exec("INSERT OR IGNORE INTO pdam_loan_session_shift(session_id,device_key,employee_key,employee_code,business_date,business_date_source,shift_status,time_verified,continued_from_previous_day,started_at,ended_at,end_time_verified,source,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,0,0,?,?,?)",session,key,empKey,canonical,resolvedBusinessDate,lssDateSource,lssStatus,resolvedTimeVerified?1:0,resolvedContinued?1:0,startedAt,offline?"OFFLINE":"ONLINE",now,now);
    const next={...d,session,employee:canonical,full_name:str(e.display_name),contractor:str(e.contractor_name)};
    const rev=addLoanEvent(s,next,false,now),stateRev=bump(s),sessionRev=Number(d.session_revision||0)+1;
    q.exec("UPDATE pdam_device SET session=?,employee=?,full_name=?,contractor=?,borrowed_at=?,loan_rev=?,return_pending=0,conflict_session='',conflict_employee='',conflict_reason='',conflict_discard=0,session_revision=?,state_rev=? WHERE device_key=?",
      session,canonical,str(e.display_name),str(e.contractor_name),now,rev,sessionRev,stateRev,key);
    const updatedDev=device(s,key)||next;
    return ok({session,loan_rev:rev,employee_code:canonical,full_name:str(e.display_name),contractor:str(e.contractor_name),session_link_allowed:e.session_link_allowed===true,...deviceShiftView(s,updatedDev)});
  }
  if(operation==="return-ack"){
    if(!str(d.session)&&str(b.session)&&str(b.session)===str(d.last_returned_session)&&int(b.expected_revision)+1===current)return ok({loan_rev:current,returned:true});
    if(!str(d.session)||!Number(d.return_pending)||str(b.session)!==str(d.session)||int(b.expected_revision)!==current)return fail(409,"RETURN_SESSION_MISMATCH");
    const rev=addLoanEvent(s,d,true,Math.max(Date.now(),Number(d.borrowed_at)),"","RETURN_ACK",returnedByLabel("manager",str(d.return_requested_by))),stateRev=bump(s),sessionRev=Number(d.session_revision||0)+1;
    q.exec("UPDATE pdam_device SET last_returned_session=session,session='',employee='',full_name='',contractor='',borrowed_at=0,return_pending=0,return_requested_by='',loan_rev=?,session_revision=?,state_rev=? WHERE device_key=?",rev,sessionRev,stateRev,key);
    q.exec("UPDATE pdam_command SET state='SUPERSEDED',error_code='LOAN_CLOSED' WHERE device_key=? AND command_type='RECALL_LOAN' AND state IN ('QUEUED','SENT','ACKED')",key);
    const repair=maintenanceRow(s,key);
    if(repair&&repairIntent(s,repair)&&str(repair.status)==="REQUESTED")q.exec("UPDATE pdam_owner_maintenance SET loan_rev=?,updated_at=? WHERE request_id=?",rev,Date.now(),str(repair.request_id));
    return ok({loan_rev:rev,returned:true});
  }
  return fail(404,"NOT_FOUND");
}
async function digestHex(value:string):Promise<string>{
  const a=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)));
  return Array.from(a,b=>b.toString(16).padStart(2,"0")).join("");
}
function hexBytes(v:string):Uint8Array<ArrayBuffer>{
  return Uint8Array.from(v.match(/../g)||[],x=>parseInt(x,16));
}
async function otpMac(secret:Uint8Array<ArrayBuffer>,algorithm:"SHA-1"|"SHA-256",message:Uint8Array<ArrayBuffer>):Promise<Uint8Array<ArrayBuffer>>{
  const key=await crypto.subtle.importKey("raw",secret,{name:"HMAC",hash:algorithm},false,["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC",key,message));
}
async function otpStep(secret:Uint8Array<ArrayBuffer>,code:string,algorithm:"SHA-1"|"SHA-256"):Promise<number>{
  if(!/^\d{6}$/.test(code))return -1;
  const step=Math.floor(Date.now()/30000);
  for(const candidate of [step,step-1,step+1]){
    const counter=new Uint8Array(8);new DataView(counter.buffer).setBigUint64(0,BigInt(candidate));
    const mac=await otpMac(secret,algorithm,counter),offset=mac[mac.length-1]&15;
    const n=((mac[offset]&127)*16777216+mac[offset+1]*65536+mac[offset+2]*256+mac[offset+3])%1000000;
    if(equal(String(n).padStart(6,"0"),code))return candidate;
  }
  return -1;
}
function otpAttempt(s:DurableObjectState,actor:string,purpose:string):boolean{
  const q=s.storage.sql,now=Date.now();
  const row=first(s,"SELECT window_at,attempts FROM pdam_totp_attempt WHERE actor=? AND purpose=?",actor,purpose);
  const active=row&&now-Number(row.window_at)<300000;
  if(active&&Number(row.attempts)>=5)return false;
  q.exec("INSERT INTO pdam_totp_attempt VALUES(?,?,?,?) ON CONFLICT(actor,purpose) DO UPDATE SET window_at=excluded.window_at,attempts=excluded.attempts",actor,purpose,active?Number(row.window_at):now,active?Number(row.attempts)+1:1);
  return true;
}
function equal(a:string,b:string):boolean{
  let d=a.length^b.length;for(let i=0;i<Math.min(a.length,b.length);i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0;
}
// Hibernating sockets carry only an invalidation hint. The authenticated HTTPS
// sync/receipt protocol remains authoritative; no command or identity payload here.
// ---- B2 WebSocket Hibernation, device_disconnecting and Manager-driven sweep ----
function wsMetaNumber(s:DurableObjectState,key:string):number{
  const row=first(s,"SELECT value FROM pdam_ws_meta WHERE key=?",key);
  return Number(row?.value||0);
}
function setWsMeta(s:DurableObjectState,key:string,value:number):void{
  s.storage.sql.exec("INSERT INTO pdam_ws_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",key,String(value));
}
function nextWsGeneration(s:DurableObjectState):number{
  const generation=Math.max(wsMetaNumber(s,"generation"),0)+1;
  setWsMeta(s,"generation",generation);
  return generation;
}
function allPdaSockets(s:DurableObjectState):WebSocket[]{
  if(typeof s.getWebSockets!=="function")return [];
  try{return s.getWebSockets()||[];}catch{return [];}
}
function socketAttachment(ws:WebSocket):Record<string,unknown>|null{
  try{return typeof ws.deserializeAttachment==="function"?(ws.deserializeAttachment() as Record<string,unknown>|null):null;}catch{return null;}
}
function socketActive(a:Record<string,unknown>|null):boolean{
  return !!a&&a.pdam===true&&!(Number(a.expires)>0&&Number(a.expires)<=Date.now());
}
function socketCredentialValid(s:DurableObjectState,attachment:Record<string,unknown>):boolean{
  const role=str(attachment.role),hash=str(attachment.credential_hash);
  if(!keyRe.test(hash)||revokedCredential(s,hash))return false;
  if(role==="manager"){
    const session=first(s,"SELECT expires_at FROM pdam_auth_session WHERE token_hash=?",hash);
    return !!session&&Number(session.expires_at)>Date.now();
  }
  if(role!=="device")return false;
  const key=str(attachment.device_key);
  if(!keyRe.test(key)||retiredRepair(s,key))return false;
  const d=device(s,key);
  if(d)return equal(hash,str(d.credential_hash));
  return !!first(s,"SELECT expires_at FROM pdam_pending_device WHERE device_key=? AND credential_hash=? AND expires_at>?",key,hash,Date.now());
}
function socketGenerationLatest(s:DurableObjectState,attachment:Record<string,unknown>):boolean{
  const key=str(attachment.device_key),generation=Number(attachment.connection_generation||0);
  if(!keyRe.test(key)||generation<=0)return false;
  const row=first(s,"SELECT connection_generation FROM pdam_ws_state WHERE device_key=?",key);
  return !!row&&Number(row.connection_generation)===generation;
}
function emitManagerEvent(s:DurableObjectState,payload:Body):number{
  const raw=JSON.stringify(payload);let sent=0;
  for(const ws of allPdaSockets(s)){
    const a=socketAttachment(ws);
    if(!a||!socketActive(a)||str(a.role)!=="manager")continue;
    try{ws.send(raw);sent++;}catch{/* next HTTP snapshot repairs */}
  }
  return sent;
}
function sweepSockets(s:DurableObjectState,now=Date.now(),force=false,ctx?:FleetSnapshotContext){
  const last=wsMetaNumber(s,"sweep_at");
  if(!force&&last>0&&now-last<WS_SWEEP_INTERVAL_MS)return {throttled:true,checked:0,closed:0,closed_keys:[],at:now,threshold_ms:WS_ZOMBIE_MS,interval_ms:WS_SWEEP_INTERVAL_MS};
  setWsMeta(s,"sweep_at",now);
  let checked=0,closed=0;const closed_keys:string[]=[];
  for(const ws of allPdaSockets(s)){
    const a=socketAttachment(ws);
    if(!a||a.pdam!==true)continue;
    const connected=Number(a.connected_at||0),lastMessage=Number(a.last_message_at||0);
    let auto=0;
    try{
      const ts=typeof s.getWebSocketAutoResponseTimestamp==="function"?s.getWebSocketAutoResponseTimestamp(ws):null;
      if(ts)auto=ts instanceof Date?ts.getTime():Number(ts);
    }catch{/* older runtime without timestamp */}
    let lastSeen=Math.max(connected,lastMessage,auto);
    let thresholdMs=WS_ZOMBIE_MS;
    // P0-3: old APKs send RFC 6455 Ping frames (0x9) that do not update the
    // Worker text auto-response timestamp (auto === 0). Match CONNECTIVITY_OFFLINE_MS
    // and include observed HTTP sync so live devices are not zombie-killed at 120s.
    if(str(a.role)==="device"&&auto===0){
      thresholdMs=CONNECTIVITY_OFFLINE_MS;
      const devKey=str(a.device_key);
      if(keyRe.test(devKey)){
        const cachedSync=lastSyncCache.get(s)?.get(devKey);
        const dbSync=ctx
          ?Number(ctx.deviceByKey.get(devKey)?.last_sync_at||0)
          :Number(first(s,"SELECT last_sync_at FROM pdam_device WHERE device_key=?",devKey)?.last_sync_at||0);
        const effectiveSync=cachedSync&&cachedSync.persistedAt===dbSync&&cachedSync.observedAt>dbSync
          ?Math.max(dbSync,cachedSync.observedAt)
          :dbSync;
        if(effectiveSync>lastSeen)lastSeen=effectiveSync;
      }
    }
    if(!lastSeen)continue;
    checked++;
    if(now-lastSeen>thresholdMs){
      try{ws.close(1001,"zombie");}catch{/* already gone */}
      closed++;closed_keys.push(str(a.device_key)||"manager");
    }
  }
  return {throttled:false,checked,closed,closed_keys,at:now,threshold_ms:WS_ZOMBIE_MS,interval_ms:WS_SWEEP_INTERVAL_MS};
}
function deviceBatterySnapshot(s:DurableObjectState,key:string,credentialHash=""){
  const row=first(s,"SELECT credential_hash,battery_pct,charging,battery_at,contact_at,battery_revision,connection_generation FROM pdam_telemetry_v1 WHERE device_key=?",key);
  if(!row)return {snapshot:null as Body|null,revision:0};
  if(credentialHash&&!equal(str(row.credential_hash),str(credentialHash)))return {snapshot:null as Body|null,revision:0};
  return {snapshot:{battery_pct:Number(row.battery_pct),charging:Number(row.charging)===1,battery_at:Number(row.battery_at),contact_at:Number(row.contact_at)},revision:Number(row.battery_revision||0)};
}
function newSocketAttachment(s:DurableObjectState,role:"manager"|"device",deviceKey:string,expires:number,now:number,credentialHash:string):Record<string,unknown>{
  const generation=nextWsGeneration(s);
  let snapshot:Body|null=null,revision=0;
  if(role==="device"){
    const d=device(s,deviceKey),current=deviceBatterySnapshot(s,deviceKey,str(d?.credential_hash));snapshot=current.snapshot;revision=current.revision;
    s.storage.sql.exec("INSERT INTO pdam_ws_state(device_key,connection_generation,last_connected_at,last_disconnected_at) VALUES(?,?,?,0) ON CONFLICT(device_key) DO UPDATE SET connection_generation=excluded.connection_generation,last_connected_at=excluded.last_connected_at",deviceKey,generation,now);
  }
  return {pdam:true,expires,schema_version:WS_SCHEMA_VERSION,role,device_key:deviceKey,credential_hash:credentialHash,connection_generation:generation,connected_at:now,last_message_at:now,battery_snapshot:snapshot,battery_revision:revision,battery_dirty:false};
}
export async function handlePdaManagerSocketMessage(s:DurableObjectState,ws:WebSocket,message:string|ArrayBuffer):Promise<void>{
  const attachment=socketAttachment(ws);
  if(!attachment||attachment.pdam!==true)return;
  init(s);
  if(!socketCredentialValid(s,attachment)){try{ws.close(1008,"reconnect");}catch{/* already gone */}return;}
  if(str(attachment.role)==="device"&&!socketGenerationLatest(s,attachment)){try{ws.close(1008,"reconnect");}catch{/* already gone */}return;}
  const now=Date.now();attachment.last_message_at=now;
  const text=typeof message==="string"?message:new TextDecoder().decode(message);
  let parsed:Body|null=null;
  try{const v=JSON.parse(text) as unknown;if(v&&typeof v==="object"&&!Array.isArray(v))parsed=v as Body;}catch{/* keepalive text */}
  if(str(attachment.role)==="device"){
    const kind=str(parsed?.type).toLowerCase();
    if(kind==="battery"){
      const raw=parsed?.battery_snapshot&&typeof parsed.battery_snapshot==="object"?parsed.battery_snapshot as Body:parsed!;
      const pct=Number(raw.battery_pct),charging=raw.charging;
      if(Number.isInteger(pct)&&pct>=0&&pct<=100&&typeof charging==="boolean"){
        const reportedRev=int(raw.revision),at=int(raw.at);
        const currentRev=Number(attachment.battery_revision||0);
        const stale=reportedRev>0?reportedRev<=currentRev:currentRev>0;
        if(!stale){
          const prior=attachment.battery_snapshot&&typeof attachment.battery_snapshot==="object"?attachment.battery_snapshot as Body:null;
          const changed=!prior||batterySnapshotChanged(Number(prior.battery_pct??-1),prior.charging===true?1:0,pct,charging,true);
          if(changed){
            const nextRev=reportedRev>0?reportedRev:currentRev+1;
            const snapshot={battery_pct:pct,charging,battery_at:at>0?at:now,reported_at:at>0?at:now};
            attachment.battery_snapshot=snapshot;
            attachment.battery_revision=nextRev;
            attachment.battery_dirty=true;
            emitManagerEvent(s,{type:"device_battery",device_key:str(attachment.device_key),connection_generation:Number(attachment.connection_generation||0),battery_snapshot:snapshot,battery_pct:pct,charging,battery_at:snapshot.battery_at,battery_revision:nextRev,reported_revision:reportedRev,at:now});
          }
        }
      }
    }else if(kind==="screen"){
      applyScreenSignal(s,str(attachment.device_key),str(attachment.credential_hash),parsed?.screen_v1??parsed,now,attachment);
    }else if(kind==="ping"){
      try{ws.send('{"type":"pong"}');}catch{/* peer closed */}
    }
  }
  try{ws.serializeAttachment(attachment);}catch{/* hibernation storage unavailable */}
}
function flushBatteryOnClose(s:DurableObjectState,attachment:Record<string,unknown>,now:number):{flushed:boolean;reason?:string;battery_revision?:number}{
  const key=str(attachment.device_key);
  if(!keyRe.test(key))return {flushed:false,reason:"DEVICE_KEY_MISSING"};
  const wsState=first(s,"SELECT * FROM pdam_ws_state WHERE device_key=?",key);
  const storedGeneration=Number(wsState?.connection_generation||0),attachedGeneration=Number(attachment.connection_generation||0);
  if(!wsState||attachedGeneration<=0||attachedGeneration!==storedGeneration)return {flushed:false,reason:"STALE_CONNECTION_GENERATION"};
  const d=device(s,key);if(!d)return {flushed:false,reason:"DEVICE_MISSING"};
  const hash=str(d.credential_hash),attachedHash=str(attachment.credential_hash);
  if(!keyRe.test(attachedHash)||!equal(attachedHash,hash)||revokedCredential(s,attachedHash)||retiredRepair(s,key))return {flushed:false,reason:"CREDENTIAL_MISMATCH"};
  if(attachment.battery_dirty!==true)return {flushed:false,reason:"NOT_DIRTY"};
  const stored=first(s,"SELECT * FROM pdam_telemetry_v1 WHERE device_key=?",key);
  const storedRevision=Number(stored?.battery_revision||0);
  const attachedRevision=Number(attachment.battery_revision||0);
  if(!(attachedRevision>storedRevision))return {flushed:false,reason:"STALE_BATTERY_REVISION"};
  const snapshot=attachment.battery_snapshot as Body|null;
  if(!snapshot||typeof snapshot!=="object")return {flushed:false,reason:"INVALID_BATTERY_SNAPSHOT"};
  const pct=Number(snapshot.battery_pct),charging=snapshot.charging===true;
  if(!Number.isInteger(pct)||pct<0||pct>100)return {flushed:false,reason:"INVALID_BATTERY_SNAPSHOT"};
  if(stored&&!equal(str(stored.credential_hash),hash))return {flushed:false,reason:"CREDENTIAL_MISMATCH"};
  const old=Number(stored?.battery_pct??-1);
  const changed=!stored||batterySnapshotChanged(old,Number(stored.charging||0),pct,charging,true);
  const batteryAt=Number(snapshot.battery_at||snapshot.reported_at||now);
  s.storage.sql.exec("INSERT INTO pdam_telemetry_v1(device_key,credential_hash,battery_pct,charging,battery_at,contact_at,battery_revision,connection_generation) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(device_key) DO UPDATE SET credential_hash=excluded.credential_hash,battery_pct=excluded.battery_pct,charging=excluded.charging,battery_at=excluded.battery_at,contact_at=excluded.contact_at,battery_revision=excluded.battery_revision,connection_generation=excluded.connection_generation",key,hash,pct,charging?1:0,batteryAt,now,attachedRevision,attachedGeneration);
  if(changed){
    s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
    notifyPda(s,"pdam:manager");
    emitManagerEvent(s,{type:"device_battery",device_key:key,connection_generation:attachedGeneration,battery_snapshot:{battery_pct:pct,charging,battery_at:batteryAt},battery_pct:pct,charging,battery_at:batteryAt,battery_revision:attachedRevision,at:now});
  }
  return {flushed:true,battery_revision:attachedRevision};
}
export async function handlePdaManagerSocketClose(s:DurableObjectState,ws:WebSocket,_code:number,_reason:string,_wasClean?:boolean):Promise<Record<string,unknown>>{
  const attachment=socketAttachment(ws);
  if(!attachment||attachment.pdam!==true)return {handled:false};
  const now=Date.now(),key=str(attachment.device_key),generation=Number(attachment.connection_generation||0);
  if(str(attachment.role)!=="device"||!keyRe.test(key))return {handled:true,role:str(attachment.role)||"unknown"};
  init(s);
  if(!socketCredentialValid(s,attachment))return {handled:true,device_key:key,connection_generation:generation,flushed:false,reason:"CREDENTIAL_MISMATCH",disconnecting_sent:0};
  if(!socketGenerationLatest(s,attachment))return {handled:true,device_key:key,connection_generation:generation,flushed:false,reason:"STALE_CONNECTION_GENERATION",disconnecting_sent:0};
  s.storage.sql.exec("UPDATE pdam_ws_state SET last_disconnected_at=? WHERE device_key=?",now,key);
  const disconnected=emitManagerEvent(s,{type:"device_disconnecting",device_key:key,connection_generation:generation,disconnected_at:now});
  const flush=flushBatteryOnClose(s,attachment,now);
  return {handled:true,device_key:key,connection_generation:generation,disconnected_at:now,disconnecting_sent:disconnected,...flush};
}
function notifyPda(s:DurableObjectState,tag:string){
  if(typeof s.getWebSockets!=="function")return;
  for(const socket of s.getWebSockets(tag)){
    try{const a=socket.deserializeAttachment() as {pdam?:boolean;expires?:number}|null;
      if(!a?.pdam||Number(a.expires)<=Date.now()){socket.close(1008,"reconnect");continue;}
      socket.send('{"type":"changed"}');
    }catch{/* HTTP reconciliation repairs missed hints. */}
  }
}
function notifyCommit(s:DurableObjectState,before:number,result:Result,tag?:string,force=false){
  if(result.status!==200)return;
  if(force||Number(meta(s).state_rev)!==before){notifyPda(s,"pdam:manager");if(tag)notifyPda(s,tag);}
}
async function pdaSocket(s:DurableObjectState,request:Request,kind:string):Promise<Response>{
  if(request.method!=="GET"||request.headers.get("Upgrade")?.toLowerCase()!=="websocket")return reply(fail(426,"WEBSOCKET_REQUIRED"));
  init(s);
  let tags:string[],expires=Date.now()+WS_EXPIRES_MS,deviceKey="",credentialHash="";
  if(kind==="admin"){
    const bearer=request.headers.get("x-pdam-bearer")||"";
    if(bearer){
      if(!keyRe.test(bearer))return reply(fail(401,"PDA_MANAGER_AUTH_REQUIRED"));
      const hash=await digestHex(bearer);
      const auth=resolveActorFromSession(s,hash);
      if(!auth.ok)return reply(auth.result);
      tags=["pdam:manager"];expires=Math.min(expires,auth.expiresAt);credentialHash=hash;
    }else{
      const hash=request.headers.get("x-pdam-socket-auth")||"",actor=request.headers.get("x-pdam-actor")||"";
      const session=keyRe.test(hash)?first(s,"SELECT actor,expires_at FROM pdam_auth_session WHERE token_hash=?",hash):undefined;
      if(!session||str(session.actor)!==actor||Number(session.expires_at)<=Date.now())return reply(fail(401,"PDA_MANAGER_AUTH_REQUIRED"));
      tags=["pdam:manager"];expires=Math.min(expires,Number(session.expires_at));credentialHash=hash;
    }
  }else{
    const key=request.headers.get("x-pdam-device")||"",token=request.headers.get("x-pdam-token")||"";
    if(!keyRe.test(key)||!keyRe.test(token))return reply(fail(401,"DEVICE_CREDENTIAL_REQUIRED"));
    const hash=await digestHex(token),d=device(s,key);
    if(revokedCredential(s,hash))return reply(fail(401,"PDA_CREDENTIAL_REVOKED"));
    if(!d||!equal(hash,str(d.credential_hash)))if(!first(s,"SELECT expires_at FROM pdam_pending_device WHERE device_key=? AND credential_hash=? AND expires_at>?",key,hash,Date.now()))return reply(fail(401,"DEVICE_AUTH_FAILED"));
    if(retiredRepair(s,key))return reply(fail(401,"PDA_CREDENTIAL_REVOKED"));
    tags=["pdam:device","pdam:device:"+key];deviceKey=key;credentialHash=hash;
  }
  const pair=new WebSocketPair(),client=pair[0],server=pair[1];
  const now=Date.now();
  server.serializeAttachment(newSocketAttachment(s,kind==="admin"?"manager":"device",deviceKey,expires,now,credentialHash));
  s.acceptWebSocket(server,tags);
  s.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping","pong"));
  // A fresh Manager socket connection performs the throttled stale-socket check
  // before it fetches its current snapshot. No alarm is scheduled or deleted.
  if(kind==="admin")sweepSockets(s,now);
  try{server.send('{"type":"connected"}');}catch{/* peer may close */}
  return new Response(null,{status:101,webSocket:client});
}
export async function handlePdaManagerRelay(s:DurableObjectState,request:Request,runtimeHooks?:PickerRevokeRuntimeHooks):Promise<Response|null>{
  const path=new URL(request.url).pathname;
  const match=/^\/pda-manager\/v1\/(admin|device|auth|setup)\/([a-z-]+(?:\/[a-z-]+)?)$/.exec(path);
  if(!match)return null;
  if(match[2]==="events"&&(match[1]==="admin"||match[1]==="device"))return pdaSocket(s,request,match[1]);
  if(request.method!=="POST")return reply(fail(405,"METHOD_NOT_ALLOWED"));
  let b:Body;
  try{b=await request.json() as Body;if(!b||typeof b!=="object"||Array.isArray(b))throw Error();}catch{return reply(fail(400,"INVALID_JSON"));}
  const actor=request.headers.get("x-pdam-actor")||"";
  if(match[1]==="setup"){
    if(match[2]==="request"){
      const key=str(b.device_key),token=str(b.device_token);
      if(!keyRe.test(key)||!keyRe.test(token))return reply(fail(400,"INVALID_ENROLLMENT"));
      const credential=await digestHex(token);init(s);let inserted=false;
      const result=s.storage.transactionSync(()=>{
        const q=s.storage.sql,existing=device(s,key);
        if(projectionKey(s,key))return fail(409,"MANUAL_ASSET_NOT_ENROLLED");
        if(revokedCredential(s,credential)||retiredRepairCredential(s,key,credential)||retiredRepair(s,key))return fail(409,"PDA_CREDENTIAL_REVOKED");
        if(existing&&reapproval(s,key))return ok({approved:false});
        if(existing&&equal(credential,str(existing.credential_hash)))return ok({approved:true});
        if(existing&&activeMaintenance(s,key))return fail(409,"PDA_MAINTENANCE_ACTIVE");
        const record=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
        if(!record)return fail(409,"PDA_REGISTRY_NOT_READY");
        const info=JSON.parse(str(record.value_json)) as Body;
        const serial=discoveryIdentity(info),model=str(info.model);
        if(!serial||!model)return fail(409,"PDA_IDENTITY_INCOMPLETE");
        if(existing&&(str(existing.serial)!==serial||str(existing.model)!==model))return fail(409,"PDA_IDENTITY_CHANGED");
        if(first(s,"SELECT device_key FROM pdam_device WHERE serial=? AND device_key<>?",serial,key))return fail(409,"PDA_SERIAL_CONFLICT");
        // Pending discovery is not authorization. No employee data, keys or
        // device access are returned until an authenticated Manager approves
        // this exact credential fingerprint shown on the physical screen.
        q.exec("DELETE FROM pdam_pending_device WHERE expires_at<=?",Date.now());
        const prior=first(s,"SELECT expires_at FROM pdam_pending_device WHERE device_key=? AND credential_hash=?",key,credential);
        if(!prior){
          const total=Number(first(s,"SELECT count(*) AS n FROM pdam_pending_device")?.n||0);
          const count=Number(first(s,"SELECT count(*) AS n FROM pdam_pending_device WHERE device_key=?",key)?.n||0);
          if(total>=500||count>=5)return fail(429,"PDA_PENDING_LIMIT");
          q.exec("INSERT INTO pdam_pending_device VALUES(?,?,?,?,?)",key,credential,serial,model,Date.now()+10*60_000);inserted=true;
        }
        return ok({approved:false});
      });
      if(inserted&&result.status===200)notifyPda(s,"pdam:manager");return reply(result);
    }
    if(match[2]!=="redeem")return reply(fail(404,"NOT_FOUND"));
    const ticket=str(b.ticket),key=str(b.device_key),credential=str(b.credential_hash);
    if(!keyRe.test(ticket)||!keyRe.test(key)||!keyRe.test(credential))return reply(fail(400,"INVALID_SETUP_TICKET"));
    const hash=await digestHex(ticket);init(s);const before=Number(meta(s).state_rev);
    const result=s.storage.transactionSync(()=>{
      const q=s.storage.sql,row=first(s,"SELECT * FROM pdam_setup_ticket WHERE ticket_hash=?",hash);
      if(projectionKey(s,key))return fail(409,"MANUAL_ASSET_NOT_ENROLLED");
      if(!row||Number(row.expires_at)<=Date.now())return fail(401,"SETUP_TICKET_EXPIRED");
      const record=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
      if(!record)return fail(409,"PDA_REGISTRY_NOT_READY");
      const info=JSON.parse(str(record.value_json)) as Body;
      if(str(info.serial_normalized)!==str(row.serial)||!str(info.model))return fail(403,"SETUP_SERIAL_MISMATCH");
      if(str(row.device_key)&&(str(row.device_key)!==key||!equal(str(row.credential_hash),credential)))return fail(409,"SETUP_TICKET_CONSUMED");
      const existing=device(s,key);
      const retired=retiredRepair(s,key);
      if(revokedCredential(s,credential)||retiredRepairCredential(s,key,credential))return fail(409,"PDA_CREDENTIAL_REVOKED");
      if(retired){
        // A newly issued physical setup ticket is the only path back into
        // management after repair. Keep original serial, loan revision and history.
        if(b.repair_reenroll!==true||!existing||!idle(existing)||!physical(s,key,existing)||Number(row.expires_at)-600_000<Number(retired.updated_at)||equal(str(existing.credential_hash),credential))return fail(409,"PDA_REPAIR_SETUP_REQUIRED");
        q.exec("UPDATE pdam_device SET credential_hash=?,policy_sent_rev=0,policy_received_rev=0,policy_applied_rev=0,state_rev=? WHERE device_key=?",credential,bump(s),key);
        invalidateDeviceChannelCommands(s,key);
        q.exec("UPDATE pdam_owner_maintenance SET status='REENROLLED',updated_at=? WHERE request_id=?",Date.now(),str(retired.request_id));
        q.exec("DELETE FROM pdam_maintenance_cap WHERE device_key=?",key);
        q.exec("UPDATE pdam_setup_ticket SET device_key=?,credential_hash=? WHERE ticket_hash=?",key,credential,hash);
        return ok({device_key:key,enrolled:true,repair_reenrolled:true});
      }
      if(reapproval(s,key))return fail(409,"PDA_REAPPROVAL_PENDING");
      if(existing&&!equal(str(existing.credential_hash),credential))return fail(409,"PDA_ALREADY_ENROLLED");
      if(existing&&str(existing.session))return fail(409,"PDA_ACTIVE_LOAN");
      if(q.exec<Row>("SELECT device_key,serial FROM pdam_device").toArray().some(d=>str(d.device_key)!==key&&serialKey(d.serial)===serialKey(info.serial_normalized)))return fail(409,"PDA_SERIAL_CONFLICT");
      if(!existing){
        const rev=bump(s);
        q.exec("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev,loan_rev) VALUES(?,?,?,?,?,?)",key,credential,str(info.serial_normalized),str(info.model),rev,previousLoanRevision(s,key));
      }
      const merged=mergeManualAsset(s,str(info.serial_normalized),key,actor,str(info.model));
      if(merged)return merged;
      q.exec("UPDATE pdam_setup_ticket SET device_key=?,credential_hash=? WHERE ticket_hash=?",key,credential,hash);
      return ok({device_key:key,enrolled:true});
    });notifyCommit(s,before,result,"pdam:device:"+key);return reply(result);
  }
  if(match[1]==="auth"){
    // This internal route is never forwarded from arbitrary external URLs.
    init(s);const q=s.storage.sql,operation=match[2];
    if(["totp-login","totp-begin","totp-confirm","business-proof","condition-update"].includes(operation)){
      if(!actor)return reply(fail(401,"ADMIN_REQUIRED"));
      const token=str(b.token),hash=keyRe.test(token)?await digestHex(token):"";
      const hasSession=()=>{const row=first(s,"SELECT actor,expires_at FROM pdam_auth_session WHERE token_hash=?",hash);return row&&str(row.actor)===actor&&Number(row.expires_at)>Date.now();};
      if(operation!=="totp-login"&&!hasSession())return reply(fail(401,"PDA_MANAGER_AUTH_REQUIRED"));
      if(operation==="totp-begin"){
        const secret=randomKey();
        q.exec("INSERT INTO pdam_totp_pending VALUES(?,?,?,?) ON CONFLICT(actor) DO UPDATE SET secret=excluded.secret,session_hash=excluded.session_hash,expires_at=excluded.expires_at",actor,secret,hash,Date.now()+180000);
        return reply(ok({secret}));
      }
      if(!s.storage.transactionSync(()=>otpAttempt(s,actor,operation)))return reply({status:429,body:{error:"PRIVILEGED_AUTH_RATE_LIMITED",retry_after_seconds:300}});
      const proof=str(b.code);
      const pending=operation==="totp-confirm"?first(s,"SELECT * FROM pdam_totp_pending WHERE actor=?",actor):undefined;
      const personal=(operation==="totp-login"||operation==="condition-update"||operation==="business-proof")?first(s,"SELECT * FROM pdam_totp WHERE actor=?",actor):undefined;
      const fleet=operation==="business-proof"?first(s,"SELECT version,secret FROM pdam_fleet_key WHERE id=1"):undefined;
      if(pending&&(str(pending.session_hash)!==hash||Number(pending.expires_at)<=Date.now()))return reply(fail(401,"INVALID_CREDENTIALS"));
      let matchedKind:"pending"|"personal"|"fleet"|""="";
      let matchedSecret="";
      let step=-1;
      if(pending){
        const secret=str(pending.secret),base=hexBytes(secret);
        step=await otpStep(base,proof,"SHA-1");
        if(step>=0){matchedKind="pending";matchedSecret=secret;}
      }else if(operation==="business-proof"){
        // Business proof accepts ONLY SUPRA OTP PDA (fleet key) OR personal OTP EXE (pdam_totp); never email login OTP.
        if(fleet){
          const secret=str(fleet.secret),base=hexBytes(secret);
          const key=await otpMac(base,"SHA-256",new TextEncoder().encode("SUPRA-PDA-AUTHENTICATOR-FLEET-V1"));
          let s1=await otpStep(key,proof,"SHA-1");
          if(s1<0)s1=await otpStep(base,proof,"SHA-256");
          if(s1>=0){matchedKind="fleet";matchedSecret=secret;step=s1;}
        }
        if(step<0&&personal){
          const secret=str(personal.secret),base=hexBytes(secret);
          const s2=await otpStep(base,proof,"SHA-1");
          if(s2>=0){matchedKind="personal";matchedSecret=secret;step=s2;}
        }
      }else if(personal){
        const secret=str(personal.secret),base=hexBytes(secret);
        step=await otpStep(base,proof,"SHA-1");
        if(step>=0){matchedKind="personal";matchedSecret=secret;}
      }
      if(!matchedKind||step<0)return reply(fail(401,"INVALID_CREDENTIALS"));
      const secret=matchedSecret;
      const next=randomKey(),nextHash=await digestHex(next),remember=operation==="totp-login"&&b.remember===true?randomKey():"",rememberHash=remember?await digestHex(remember):"";
      return reply(s.storage.transactionSync(()=>{
        if(operation!=="totp-login"&&!hasSession())return fail(401,"PDA_MANAGER_AUTH_REQUIRED");
        if(matchedKind==="pending"){
          const current=first(s,"SELECT * FROM pdam_totp_pending WHERE actor=?",actor);
          if(!current||str(current.secret)!==secret||str(current.session_hash)!==hash||Number(current.expires_at)<=Date.now())return fail(401,"INVALID_CREDENTIALS");
          q.exec("INSERT INTO pdam_totp VALUES(?,?,?) ON CONFLICT(actor) DO UPDATE SET secret=excluded.secret,last_step=excluded.last_step",actor,secret,step);
          q.exec("DELETE FROM pdam_totp_pending WHERE actor=?",actor);
          q.exec("DELETE FROM pdam_totp_attempt WHERE actor=? AND purpose=?",actor,operation);
          return ok({enrolled:true});
        }
        if(matchedKind==="personal"){
          const current=first(s,"SELECT * FROM pdam_totp WHERE actor=?",actor);
          if(!current||str(current.secret)!==secret||Number(current.last_step)>=step)return fail(401,"INVALID_CREDENTIALS");
          if(operation==="condition-update"){
            const key=str(b.device_key),d=device(s,key);
            const requested=normalizeConditionState(b.condition_state??b.condition);
            if((b.condition_state!==undefined||b.condition!==undefined)&&!requested)return fail(400,"INVALID_CONDITION");
            if(!d||!keyRe.test(key)||reapproval(s,key)||deleteRequest(s,key)||(typeof b.broken!=="boolean"&&typeof b.damaged!=="boolean"&&!requested))return fail(409,"INVALID_CONDITION_TARGET");
            if(int(b.expected_revision)!==Number(d.state_rev)||str(b.serial)!==str(d.serial))return fail(409,"PDA_STATE_CHANGED");
            const updated=setCondition(s,d,actor,{condition_state:requested,broken:typeof b.broken==="boolean"?b.broken:undefined,damaged:typeof b.damaged==="boolean"?b.damaged:undefined});
            if(updated.status!==200)return updated;
            q.exec("UPDATE pdam_totp SET last_step=? WHERE actor=?",step,actor);
            notifyPda(s,"pdam:manager");
            const cond=condition(s,key);
            const body=updated.body as Body;
            return ok({updated:true,broken:cond.broken,damaged:cond.damaged,condition_state:cond.condition_state,condition_label:conditionLabel(cond.condition_state),review_required:cond.review_required,state_rev:Number(body.state_rev||Number(d.state_rev)),...(body.recall_command?{recall_command:body.recall_command}:{})});
          }
          q.exec("UPDATE pdam_totp SET last_step=? WHERE actor=?",step,actor);
        }else if(matchedKind==="fleet"&&fleet){
          const current=first(s,"SELECT version,secret FROM pdam_fleet_key WHERE id=1"),used=first(s,"SELECT version,last_step FROM pdam_business_step WHERE actor=?",actor);
          if(!current||str(current.secret)!==secret||Number(current.version)!==Number(fleet.version)||(used&&Number(used.version)===Number(fleet.version)&&Number(used.last_step)>=step))return fail(401,"INVALID_CREDENTIALS");
          q.exec("INSERT INTO pdam_business_step VALUES(?,?,?) ON CONFLICT(actor) DO UPDATE SET version=excluded.version,last_step=excluded.last_step",actor,Number(fleet.version),step);
        }else return fail(401,"INVALID_CREDENTIALS");
        q.exec("DELETE FROM pdam_totp_attempt WHERE actor=? AND purpose=?",actor,operation);
        const expires=Date.now()+12*60*60_000,rememberExpiry=Date.now()+30*24*60*60_000;
        const proofType=operation==="business-proof"?"business_proof":"totp_login";
        q.exec("DELETE FROM pdam_auth_session WHERE expires_at<=?",Date.now());
        q.exec("INSERT INTO pdam_auth_session(token_hash,actor,expires_at,proof_type) VALUES(?,?,?,?)",nextHash,actor,expires,proofType);
        if(remember){
          q.exec("INSERT INTO pdam_remember VALUES(?,?,?)",rememberHash,actor,rememberExpiry);
          q.exec("INSERT INTO pdam_remember_access VALUES(?,?,0)",nextHash,rememberHash);
        }
        return ok({token:next,expires_at:expires,...(remember?{remember_token:remember,remember_expires_at:rememberExpiry}:{})});
      }));
    }
    if(operation==="create"){
      if(!actor)return reply(fail(401,"ADMIN_REQUIRED"));
      const token=randomKey(),hash=await digestHex(token),expires=Date.now()+12*60*60_000;
      const remembered=b.remember===true?randomKey():"",rememberHash=remembered?await digestHex(remembered):"",rememberExpiry=Date.now()+30*24*60*60_000;
      return reply(s.storage.transactionSync(()=>{
        q.exec("DELETE FROM pdam_auth_session WHERE expires_at<=?",Date.now());
        q.exec("DELETE FROM pdam_remember WHERE expires_at<=?",Date.now());
        q.exec("DELETE FROM pdam_remember_access WHERE session_hash NOT IN (SELECT token_hash FROM pdam_auth_session)");
        const proofType=str(b.auth_channel)==="email_otp"?"email_login":str(b.auth_channel)==="password"?"password_login":"login";
        q.exec("INSERT INTO pdam_auth_session(token_hash,actor,expires_at,proof_type) VALUES(?,?,?,?)",hash,actor,expires,proofType);
        if(remembered){
          q.exec("INSERT INTO pdam_remember VALUES(?,?,?)",rememberHash,actor,rememberExpiry);
          q.exec("INSERT INTO pdam_remember_access VALUES(?,?,0)",hash,rememberHash);
        }
        return ok({token,expires_at:expires,...(remembered?{remember_token:remembered,remember_expires_at:rememberExpiry}:{})});
      }));
    }
    const token=str(b.token);
    if(!keyRe.test(token))return reply(fail(401,"PDA_MANAGER_AUTH_REQUIRED"));
    const hash=await digestHex(token);
    if(operation==="restore-check"||operation==="restore"||operation==="forget"){
      const next=operation==="restore"?randomKey():"",nextHash=next?await digestHex(next):"";
      return reply(s.storage.transactionSync(()=>{
        const grant=first(s,"SELECT actor,expires_at FROM pdam_remember WHERE token_hash=?",hash);
        if(!grant||Number(grant.expires_at)<=Date.now())return fail(401,"PDA_MANAGER_SESSION_EXPIRED");
        if(operation==="forget"){
          q.exec("DELETE FROM pdam_auth_session WHERE token_hash IN (SELECT session_hash FROM pdam_remember_access WHERE remember_hash=?)",hash);
          q.exec("DELETE FROM pdam_remember_access WHERE remember_hash=?",hash);
          q.exec("DELETE FROM pdam_remember WHERE token_hash=?",hash);return ok({revoked:true});
        }
        if(operation==="restore-check")return ok({actor:str(grant.actor)});
        if(!actor||actor!==str(grant.actor))return fail(403,"PDA_MANAGER_OPERATOR_REQUIRED");
        const expires=Math.min(Date.now()+12*60*60_000,Number(grant.expires_at));
        q.exec("DELETE FROM pdam_auth_session WHERE token_hash IN (SELECT session_hash FROM pdam_remember_access WHERE remember_hash=?)",hash);
        q.exec("DELETE FROM pdam_remember_access WHERE remember_hash=?",hash);
        q.exec("INSERT INTO pdam_auth_session(token_hash,actor,expires_at,proof_type) VALUES(?,?,?,?)",nextHash,actor,expires,"restore");
        q.exec("INSERT INTO pdam_remember_access VALUES(?,?,1)",nextHash,hash);
        return ok({token:next,expires_at:expires,remember_token:token,remember_expires_at:Number(grant.expires_at)});
      }));
    }
    return reply(s.storage.transactionSync(()=>{
      const row=first(s,"SELECT actor,expires_at FROM pdam_auth_session WHERE token_hash=?",hash);
      if(!row||Number(row.expires_at)<=Date.now())return fail(401,"PDA_MANAGER_SESSION_EXPIRED");
      if(operation==="revoke"){
        const link=first(s,"SELECT remember_hash FROM pdam_remember_access WHERE session_hash=?",hash);
        if(link){q.exec("DELETE FROM pdam_remember WHERE token_hash=?",str(link.remember_hash));q.exec("DELETE FROM pdam_remember_access WHERE remember_hash=?",str(link.remember_hash));}
        q.exec("DELETE FROM pdam_auth_session WHERE token_hash=?",hash);return ok({revoked:true});
      }
      if(operation==="check")return ok({actor:str(row.actor),expires_at:Number(row.expires_at)});
      return fail(404,"NOT_FOUND");
    }));
  }
  if(match[1]==="admin"){
    init(s);
    const op=match[2],bearer=request.headers.get("x-pdam-bearer")||"";
    let effectiveActor=actor;
    let maintenanceAuth=request.headers.get("x-pdam-maintenance-auth")||"";
    if(bearer){
      if(!keyRe.test(bearer))return reply(fail(401,"PDA_MANAGER_AUTH_REQUIRED"));
      const authHash=await digestHex(bearer);
      const auth=resolveActorFromSession(s,authHash,op);
      if(!auth.ok)return reply(auth.result);
      effectiveActor=auth.actor;
      maintenanceAuth=needsMaintenanceAuthOp(op)?authHash:"";
    }else if(!effectiveActor){
      return reply(fail(401,"ADMIN_REQUIRED"));
    }
    const before=Number(meta(s).state_rev);
    let result:Result;
    const otaTarget=op==="sync"?parseOtaTargetHeader(request.headers.get("x-pdam-ota-target")):undefined;
    try{
      result=op==="policy/batch"
        ? policyBatchAdmin(s,b,effectiveActor)
        : s.storage.transactionSync(()=>{
            finalizeLegacyDeletes(s);
            const result=admin(s,op,b,effectiveActor,maintenanceAuth,otaTarget);
            return result;
          });
    }catch(error){
      if(error instanceof RollbackResult)return reply(error.result);
      throw error;
    }
    const changed=Number(meta(s).state_rev)!==before;
    if(result.status===200){
      if(["batch","command-send","reassign","offline-journal-resolve"].includes(op)&&changed){
        notifyPda(s,"pdam:manager");
        const keys=new Set<string>();
        if(op==="batch")for(const key of Array.isArray(b.device_keys)?b.device_keys as string[]:[])keys.add(key);
        else if(op==="reassign"){keys.add(str(b.from_device_key??b.old_device_key));keys.add(str(b.to_device_key??b.new_device_key));}
        else keys.add(str(b.device_key));
        for(const key of keys)if(keyRe.test(key))notifyPda(s,"pdam:device:"+key);
      }
      else if((op==="timed-lock"||op==="locate")&&changed){
        notifyPda(s,"pdam:manager");
        const rBody=result.body as Body|undefined;
        const revKeys=rBody&&rBody.revisions&&typeof rBody.revisions==="object"&&!Array.isArray(rBody.revisions)
          ?Object.keys(rBody.revisions as Record<string,unknown>)
          :(Array.isArray(b.device_keys)?b.device_keys as string[]:[str(b.device_key)]);
        for(const key of revKeys)if(keyRe.test(key))notifyPda(s,"pdam:device:"+key);
      }
      else if(op==="notice-send"&&changed){notifyPda(s,"pdam:manager");for(const key of b.device_keys as string[])notifyPda(s,"pdam:device:"+key);}
      else if(op==="notice-revoke"&&changed){
        notifyPda(s,"pdam:manager");
        const rBody=result.body as Body|undefined;
        const rKeys=Array.isArray(rBody?.revoked_keys)?(rBody!.revoked_keys as string[]):[];
        for(const key of rKeys)if(keyRe.test(key))notifyPda(s,"pdam:device:"+key);
      }
      else if((op==="apk-dispatch"||op==="apk-cancel")&&changed){notifyPda(s,"pdam:manager");const row=first(s,"SELECT targets_json FROM pdam_apk WHERE job_id=?",str(b.job_id));if(row)for(const key of JSON.parse(str(row.targets_json)) as string[])notifyPda(s,"pdam:device:"+key);}
      else if(op==="policy"&&changed)notifyCommit(s,before,result,str(b.device_key)?"pdam:device:"+str(b.device_key):"pdam:device");
      else if(op==="policy/batch"&&changed){
        notifyPda(s,"pdam:manager");
        const keys=new Set<string>();
        if(Array.isArray(b.targets))for(const t of b.targets as Body[])if(t&&typeof t==="object"&&keyRe.test(str(t.device_key)))keys.add(str(t.device_key));
        if(Array.isArray(b.device_keys))for(const k of b.device_keys as string[])if(keyRe.test(k))keys.add(k);
        const resBody=result.body as Body|undefined;
        if(resBody&&Array.isArray(resBody.results))for(const r of resBody.results as Body[])if(r&&typeof r==="object"&&keyRe.test(str(r.device_key)))keys.add(str(r.device_key));
        for(const k of keys)notifyPda(s,"pdam:device:"+k);
      }
      else if(op==="shift-change"&&changed){
        notifyPda(s,"pdam:manager");
        const rBody=result.body as Body|undefined;
        const aKeys=Array.isArray(rBody?.affected_device_keys)?(rBody!.affected_device_keys as string[]):[];
        for(const k of aKeys)if(keyRe.test(k))notifyPda(s,"pdam:device:"+k);
      }
      else if(op==="rotate-fleet-key"){notifyPda(s,"pdam:manager");notifyPda(s,"pdam:device");}
      else if(op==="maintenance-request")notifyCommit(s,before,result,"pdam:device:"+str(b.device_key),true);
      else notifyCommit(s,before,result,str(b.device_key)?"pdam:device:"+str(b.device_key):undefined);
      if(runtimeHooks&&hasDuePickerRevokeWork(s,runtimeHooks.now?runtimeHooks.now():Date.now())){
        try{await processDuePickerRevokes(s,runtimeHooks,10);}catch{/* never roll back committed MNV close */}
      }
    }
    return reply(result);
  }
  const key=request.headers.get("x-pdam-device")||"",token=request.headers.get("x-pdam-token")||"";
  if(!keyRe.test(key)||!keyRe.test(token))return reply(fail(401,"DEVICE_CREDENTIAL_REQUIRED"));
  const hash=await digestHex(token);
  init(s);
  const before=Number(meta(s).state_rev);
  let result:Result;
  try{
  result=s.storage.transactionSync(()=>{
    const d=device(s,key);
    if(!d||!equal(hash,str(d.credential_hash))){
      if(revokedCredential(s,hash))return fail(401,"PDA_CREDENTIAL_REVOKED");
      return fail(401,"DEVICE_AUTH_FAILED");
    }
    const retired=retiredRepair(s,key);
    if(retired){
      // Keep a narrow receipt-recovery channel after owner withdrawal. Never
      // issue employee directory, policy, OTP secrets or new work to this credential.
      const op=match[2],id=str(retired.request_id);
      if(op==="sync"&&str(b.repair_receipt_id)===id)return ok({device_key:key,repair_retired:true,request_id:id});
      if(["maintenance-result","maintenance-device-status"].includes(op)&&str(b.request_id)===id)return deviceAction(s,op,b,d);
      return fail(401,"PDA_CREDENTIAL_REVOKED");
    }
    // Contact time is informational and never bumps state_rev by itself, so the
    // Manager delta cursor and immutable loan events remain stable.
    touchLastSync(s,key,Date.now(),Number(d.last_sync_at||0));
    const reset=reapproval(s,key);
    if(reset){
      if(match[2]!=="sync"||b.reapproval_v1!==true)return fail(409,"PDA_REAPPROVAL_PENDING");
      // A local offline loan or unsent journal wins over a not-yet-acknowledged reset.
      // Preserve it and cancel the request so normal reconciliation can finish.
      if(!Number(reset.ack_at)&&b.reapproval_local_idle===false){
        s.storage.sql.exec("DELETE FROM pdam_reapproval WHERE device_key=?",key);
        s.storage.sql.exec("DELETE FROM pdam_delete_request WHERE device_key=?",key);
        s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
        return deviceAction(s,match[2],b,d);
      }
      const deletion=deleteRequest(s,key);
      if(deletion){
        if(b.delete_v1!==true)return fail(409,"PDA_DELETE_UNSUPPORTED");
        if(int(b.reapproval_ack)===Number(reset.revision)&&b.reapproval_local_idle===true&&b.delete_local_idle===true)return finishDeletion(s,key,d,Number(reset.revision),str(reset.actor)||"pda-ack");
        return ok({device_key:key,reapproval_pending:true,reapproval_revision:Number(reset.revision),delete_pending:true});
      }
      if(!Number(reset.ack_at)&&int(b.reapproval_ack)===Number(reset.revision)&&b.reapproval_local_idle===true){
        s.storage.sql.exec("UPDATE pdam_reapproval SET ack_at=? WHERE device_key=?",Date.now(),key);
        s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
      }
      return ok({device_key:key,reapproval_pending:true,reapproval_revision:Number(reset.revision)});
    }
    if(match[2]==="sync"&&b.reapproval_v1===true&&!first(s,"SELECT device_key FROM pdam_reapproval_cap WHERE device_key=?",key)){
      s.storage.sql.exec("INSERT INTO pdam_reapproval_cap VALUES(?)",key);
      s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
    }
    if(match[2]==="sync"&&b.delete_v1===true&&!first(s,"SELECT device_key FROM pdam_delete_cap WHERE device_key=?",key)){
      s.storage.sql.exec("INSERT INTO pdam_delete_cap VALUES(?)",key);
      s.storage.sql.exec("UPDATE pdam_device SET state_rev=? WHERE device_key=?",bump(s),key);
    }
    if(match[2].startsWith("session-link-"))return qaSessionLink(s,match[2],b,d,request.headers.get("x-pdam-session-link-qa")||"");
    const result=deviceAction(s,match[2],b,d);
    return result;
  });
  }catch(error){
    if(error instanceof RollbackResult)return reply(error.result);
    throw error;
  }
  if(match[2]==="shift-select"&&result.status===200&&Number(meta(s).state_rev)!==before){
    notifyPda(s,"pdam:manager");
    const rBody=result.body as Body|undefined;
    const aKeys=Array.isArray(rBody?.affected_device_keys)?(rBody!.affected_device_keys as string[]):[];
    for(const k of aKeys)if(keyRe.test(k))notifyPda(s,"pdam:device:"+k);
  }else{
    notifyCommit(s,before,result,undefined,match[2]==="maintenance-result");
  }
  if(result.status===200&&runtimeHooks&&hasDuePickerRevokeWork(s,runtimeHooks.now?runtimeHooks.now():Date.now())){
    try{await processDuePickerRevokes(s,runtimeHooks,10);}catch{/* never roll back committed device exit */}
  }
  return reply(result);
}
