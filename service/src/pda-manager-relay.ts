/**
 * Launcher/PDA Manager isolated relay candidate. No Web UI or other business
 * tables are modified. Current device state + unacknowledged loan events only.
 * All public calls enter through the authenticated Worker route.
 */
type Row = Record<string, SqlStorageValue>;
type Body = Record<string, unknown>;
type Result = {status:number; body:unknown};
const keyRe=/^[a-f0-9]{64}$/;
const employeeRe=/^[A-Za-z0-9_-]{1,64}$/;
const uuidRe=/^[a-f0-9-]{36}$/i;
const packageRe=/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/;
const ready=new WeakSet<DurableObjectState>();
const MAX_PENDING_EVENTS=10000;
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
  q.exec("INSERT OR IGNORE INTO pdam_meta VALUES(1,0,0,0)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_device(device_key TEXT PRIMARY KEY, credential_hash TEXT NOT NULL, serial TEXT NOT NULL, model TEXT NOT NULL, state_rev INTEGER NOT NULL, loan_rev INTEGER NOT NULL DEFAULT 0, session TEXT NOT NULL DEFAULT '', employee TEXT NOT NULL DEFAULT '', full_name TEXT NOT NULL DEFAULT '', contractor TEXT NOT NULL DEFAULT '', borrowed_at INTEGER NOT NULL DEFAULT 0, return_pending INTEGER NOT NULL DEFAULT 0, last_returned_session TEXT NOT NULL DEFAULT '', conflict_session TEXT NOT NULL DEFAULT '', conflict_employee TEXT NOT NULL DEFAULT '', conflict_reason TEXT NOT NULL DEFAULT '', conflict_discard INTEGER NOT NULL DEFAULT 0, last_discarded_session TEXT NOT NULL DEFAULT '', app_hash TEXT NOT NULL DEFAULT '', apps_json TEXT NOT NULL DEFAULT '[]', policy_sent_rev INTEGER NOT NULL DEFAULT -1, policy_received_rev INTEGER NOT NULL DEFAULT -1, policy_applied_rev INTEGER NOT NULL DEFAULT -1)");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_employee_active ON pdam_device(employee) WHERE session<>''");
  q.exec("CREATE INDEX IF NOT EXISTS pdam_device_delta ON pdam_device(state_rev)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_employee_limit(employee TEXT PRIMARY KEY, max_devices INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_policy(device_key TEXT NOT NULL, package_name TEXT NOT NULL, cert_hash TEXT NOT NULL, allowed INTEGER NOT NULL CHECK(allowed IN(0,1)), PRIMARY KEY(device_key,package_name,cert_hash))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_events(seq INTEGER PRIMARY KEY,event_id TEXT NOT NULL UNIQUE,device_key TEXT NOT NULL,loan_rev INTEGER NOT NULL,payload TEXT NOT NULL,UNIQUE(device_key,loan_rev))");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_managers(client_id TEXT PRIMARY KEY, actor TEXT NOT NULL, ack_seq INTEGER NOT NULL, delivered_seq INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_auth_session(token_hash TEXT PRIMARY KEY,actor TEXT NOT NULL,expires_at INTEGER NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_fleet_key(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,secret TEXT NOT NULL)");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_setup_ticket(ticket_hash TEXT PRIMARY KEY,serial TEXT NOT NULL,expires_at INTEGER NOT NULL,device_key TEXT NOT NULL DEFAULT '',credential_hash TEXT NOT NULL DEFAULT '')");
  q.exec("CREATE TABLE IF NOT EXISTS pdam_pending_device(device_key TEXT NOT NULL, credential_hash TEXT NOT NULL, serial TEXT NOT NULL, model TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(device_key,credential_hash))");
  ready.add(s);
}
function first(s:DurableObjectState,sql:string,...args:SqlStorageValue[]):Row|undefined{
  return s.storage.sql.exec<Row>(sql,...args).toArray()[0];
}
function meta(s:DurableObjectState){return first(s,"SELECT policy_rev,state_rev,event_seq FROM pdam_meta WHERE id=1")!;}
function bump(s:DurableObjectState,policy=false):number{
  s.storage.sql.exec(policy?"UPDATE pdam_meta SET state_rev=state_rev+1,policy_rev=policy_rev+1 WHERE id=1":"UPDATE pdam_meta SET state_rev=state_rev+1 WHERE id=1");
  return Number(meta(s).state_rev);
}
function employee(s:DurableObjectState,code:string):Row|undefined{
  const rows=s.storage.sql.exec<Row>("SELECT employee_code,display_name,COALESCE(contractor_name,'') AS contractor_name FROM users WHERE lower(employee_code)=lower(?) AND status='ACTIVE' AND role NOT IN('ROOT','OBPP_COORDINATOR') LIMIT 2",code).toArray();
  return rows.length===1&&str(rows[0].display_name).trim()?rows[0]:undefined;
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
function safeDevice(r:Row){
  const {credential_hash:_secret,apps_json,last_returned_session:_returned,last_discarded_session:_discarded,...safe}=r;
  return {...safe,apps:JSON.parse(str(apps_json)||"[]")};
}
function maxSeq(s:DurableObjectState):number{
  return Number(meta(s).event_seq);
}
function addLoanEvent(s:DurableObjectState,d:Row,returned:boolean,at:number){
  const revision=Number(d.loan_rev)+1;
  const event_id=crypto.randomUUID();
  const payload={id:event_id,device:str(d.device_key),revision,session:str(d.session),
    employee:str(d.employee),name:str(d.full_name),contractor:str(d.contractor),at,returned};
  s.storage.sql.exec("UPDATE pdam_meta SET event_seq=event_seq+1 WHERE id=1");
  s.storage.sql.exec("INSERT INTO pdam_events(seq,event_id,device_key,loan_rev,payload) VALUES(?,?,?,?,?)",
    maxSeq(s),event_id,str(d.device_key),revision,JSON.stringify(payload));
  // The current device/session row is authoritative; history is a bounded
  // convenience for Managers and cannot block an operational session.
  const cutoff=maxSeq(s)-MAX_PENDING_EVENTS;
  if(cutoff>0)s.storage.sql.exec("DELETE FROM pdam_events WHERE seq<=?",cutoff);
  return revision;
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
function admin(s:DurableObjectState,operation:string,b:Body,actor:string):Result{
  const q=s.storage.sql, id=str(b.client_id), key=str(b.device_key);
  if(operation==="employee"){
    const code=str(b.employee_code).trim();
    if(!employeeRe.test(code))return fail(400,"INVALID_EMPLOYEE_CODE");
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
    return ok({ack_seq:Number(m.ack_seq),state_rev:Number(meta(s).state_rev),history_floor:floor,
      history_gap:(b.history_cursor===undefined?0:int(b.history_cursor))<floor});
  }
  const m=manager(s,id,actor);
  if(!m)return fail(403,"MANAGER_NOT_REGISTERED");
  if(operation==="fleet-key"||operation==="rotate-fleet-key"){
    const row=fleetKey(s,operation==="rotate-fleet-key");
    return ok({key_version:Number(row.version),secret:str(row.secret),server_now_ms:Date.now()});
  }
  if(operation==="pending-devices"){
    q.exec("DELETE FROM pdam_pending_device WHERE expires_at<=?",Date.now());
    return ok({pending:q.exec<Row>("SELECT p.device_key,p.credential_hash,p.serial,p.model FROM pdam_pending_device p WHERE NOT EXISTS(SELECT 1 FROM pdam_device d WHERE d.device_key=p.device_key) ORDER BY p.serial,p.credential_hash LIMIT 500").toArray()});
  }
  if(operation==="approve-device"){
    const digest=str(b.credential_hash);
    if(!keyRe.test(key)||!keyRe.test(digest))return fail(400,"INVALID_ENROLLMENT");
    const pending=first(s,"SELECT * FROM pdam_pending_device WHERE device_key=? AND credential_hash=? AND expires_at>?",key,digest,Date.now());
    if(!pending)return fail(409,"PDA_REQUEST_EXPIRED");
    const record=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
    if(!record)return fail(404,"PDA_NOT_REGISTERED");
    const info=JSON.parse(str(record.value_json)) as Body;
    if(discoveryIdentity(info)!==str(pending.serial)||str(info.model)!==str(pending.model))return fail(409,"PDA_IDENTITY_CHANGED");
    const existing=device(s,key);
    if(existing&&!equal(digest,str(existing.credential_hash)))return fail(409,"PDA_ALREADY_ENROLLED");
    if(!existing){
      const rev=bump(s);
      fleetKey(s);
      q.exec("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev) VALUES(?,?,?,?,?)",key,digest,str(pending.serial),str(pending.model),rev);
    }
    q.exec("DELETE FROM pdam_pending_device WHERE device_key=?",key);
    return ok({approved:true,device_key:key});
  }
  if(operation==="enroll"){
    const digest=str(b.credential_hash);
    if(!keyRe.test(key)||!keyRe.test(digest))return fail(400,"INVALID_ENROLLMENT");
    const record=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
    if(!record)return fail(404,"PDA_NOT_REGISTERED");
    const info=JSON.parse(str(record.value_json)) as Body;
    const existing=device(s,key);
    if(existing)return equal(digest,str(existing.credential_hash))?ok({device_key:key,state_rev:Number(existing.state_rev)}):fail(409,"PDA_ALREADY_ENROLLED");
    if(!str(info.serial_normalized)||!str(info.model))return fail(409,"PDA_IDENTITY_INCOMPLETE");
    const rev=bump(s);
    q.exec("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev) VALUES(?,?,?,?,?)",key,digest,str(info.serial_normalized),str(info.model),rev);
    return ok({device_key:key,state_rev:rev});
  }
  if(operation==="sync"){
    const stateCursor=int(b.state_cursor);
    if(stateCursor<0||stateCursor>Number(meta(s).state_rev))return fail(400,"INVALID_STATE_CURSOR");
    const floor=historyFloor(s),ack=Number(m.ack_seq),after=Math.max(ack,floor);
    const events=q.exec<Row>("SELECT seq,payload FROM pdam_events WHERE seq>? ORDER BY seq LIMIT 100",after).toArray();
    const devices=q.exec<Row>("SELECT * FROM pdam_device WHERE state_rev>? ORDER BY state_rev LIMIT 100",stateCursor).toArray();
    const delivered=events.length?Number(events[events.length-1].seq):after;
    if(delivered>Number(m.delivered_seq))q.exec("UPDATE pdam_managers SET delivered_seq=? WHERE client_id=?",delivered,id);
    const policy_rev=Number(meta(s).policy_rev);
    // Independent policy cursor: a rule change must be visible even if the
    // app inventory and loan state did not change. Never duplicate device
    // state revisions or send the full fleet policy on unchanged refresh.
    const policy=int(b.policy_rev)!==policy_rev
      ?q.exec<Row>("SELECT device_key,package_name,cert_hash,allowed FROM pdam_policy ORDER BY device_key,package_name,cert_hash LIMIT 10001").toArray():undefined;
    if(policy&&policy.length>10000)return fail(503,"MANAGER_POLICY_TOO_LARGE");
    return ok({events:events.map(e=>({seq:Number(e.seq),event:JSON.parse(str(e.payload))})),
      devices:devices.map(safeDevice),state_cursor:devices.length?Number(devices[devices.length-1].state_rev):Number(meta(s).state_rev),
      policy_rev,policy,history_floor:floor,history_gap:ack<floor,more:events.length===100||devices.length===100});
  }
  if(operation==="ack"){
    const seq=int(b.seq);
    if(seq<Number(m.ack_seq)||seq>Number(m.delivered_seq))return fail(409,"ACK_OUTSIDE_DELIVERED_RANGE");
    if(seq>Number(m.ack_seq)){q.exec("UPDATE pdam_managers SET ack_seq=? WHERE client_id=?",seq,id);prune(s);}
    return ok({ack_seq:seq});
  }
  if(operation==="limit"){
    const code=str(b.employee_code), limit=int(b.max_devices),e=employee(s,code);
    if(!employeeRe.test(code)||!e||limit<1||limit>100)return fail(400,"INVALID_EMPLOYEE_LIMIT");
    q.exec("INSERT INTO pdam_employee_limit VALUES(?,?) ON CONFLICT(employee) DO UPDATE SET max_devices=excluded.max_devices",str(e.employee_code).toLowerCase(),limit);
    return ok({max_devices:limit});
  }
  if(operation==="policy"){
    const pkg=str(b.package_name),cert=str(b.cert_hash);
    if((key!==""&&(!keyRe.test(key)||!device(s,key)))||pkg.length>200||!packageRe.test(pkg)||!keyRe.test(cert)||typeof b.allowed!=="boolean")return fail(400,"INVALID_POLICY");
    if(int(b.expected_revision)!==Number(meta(s).policy_rev))return fail(409,"POLICY_REVISION_CONFLICT");
    const current=first(s,"SELECT allowed FROM pdam_policy WHERE device_key=? AND package_name=? AND cert_hash=?",key,pkg,cert);
    if(current&&Number(current.allowed)===(b.allowed?1:0))return ok({policy_rev:Number(meta(s).policy_rev)});
    q.exec("INSERT INTO pdam_policy VALUES(?,?,?,?) ON CONFLICT(device_key,package_name,cert_hash) DO UPDATE SET allowed=excluded.allowed",key,pkg,cert,b.allowed?1:0);
    bump(s,true);
    return ok({policy_rev:Number(meta(s).policy_rev)});
  }
  if(operation==="resolve-conflict"){
    const d=device(s,key);
    if(!d||!str(d.conflict_session)||str(b.session)!==str(d.conflict_session)||int(b.expected_revision)!==Number(d.state_rev))return fail(409,"CONFLICT_RESOLUTION_MISMATCH");
    if(!Number(d.conflict_discard)){
      const rev=bump(s);q.exec("UPDATE pdam_device SET conflict_discard=1,state_rev=? WHERE device_key=?",rev,key);
    }
    return ok({discard_pending:true,session:b.session});
  }
  if(operation==="return"){
    const d=device(s,key);
    if(!d)return fail(404,"PDA_NOT_REGISTERED");
    if(!str(d.session)&&str(b.session)&&str(b.session)===str(d.last_returned_session)&&int(b.expected_revision)+1===Number(d.loan_rev))return ok({return_pending:false,returned:true,session:b.session});
    if(!str(d.session)||str(b.session)!==str(d.session)||int(b.expected_revision)!==Number(d.loan_rev))return fail(409,"LOAN_REVISION_CONFLICT");
    if(!Number(d.return_pending)){
      const rev=bump(s);
      q.exec("UPDATE pdam_device SET return_pending=1,state_rev=? WHERE device_key=?",rev,key);
    }
    return ok({return_pending:true,session:d.session});
  }
  return fail(404,"NOT_FOUND");
}
function conflict(s:DurableObjectState,d:Row,session:string,code:string,status:number,reason:string):Result{
  if(str(d.conflict_session)&&str(d.conflict_session)!==session)return fail(409,"OTHER_OFFLINE_CONFLICT_PENDING");
  if(str(d.conflict_session)!==session||str(d.conflict_reason)!==reason){
    const rev=bump(s);
    s.storage.sql.exec("UPDATE pdam_device SET conflict_session=?,conflict_employee=?,conflict_reason=?,conflict_discard=0,state_rev=? WHERE device_key=?",session,code,reason,rev,str(d.device_key));
  }
  return fail(status,reason);
}
function deviceAction(s:DurableObjectState,operation:string,b:Body,d:Row):Result{
  const q=s.storage.sql,key=str(d.device_key), current=Number(d.loan_rev);
  if(operation==="sync"){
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
    const changed=int(b.policy_rev)!==revision||sent<revision;
    const policy=changed?q.exec<Row>("SELECT device_key,package_name,cert_hash,allowed FROM pdam_policy WHERE device_key='' OR device_key=? ORDER BY device_key,package_name,cert_hash",key).toArray():undefined;
    // Opt-in refresh only: authenticated, enrolled PDA; minimum data (employee code).
    // Match the exact online lookup: ambiguous active codes are excluded.
    let employee_codes:string[]|undefined;
    if(b.employee_directory===true){
      const rows=q.exec<Row>("SELECT MIN(employee_code) AS employee_code FROM users WHERE status='ACTIVE' AND role NOT IN('ROOT','OBPP_COORDINATOR') GROUP BY lower(employee_code) HAVING count(*)=1 AND min(length(trim(COALESCE(display_name,''))))>0 ORDER BY lower(employee_code) LIMIT 10001").toArray();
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
    return ok({employee_codes,fleet_version,fleet_secret,server_now_ms:Date.now(),device_key:key,loan_rev:current,session:str(d.session),employee_code:str(d.employee),
      return_pending:Number(d.return_pending)===1,conflict_session:str(d.conflict_session),conflict_discard:Number(d.conflict_discard)===1,policy_rev:revision,policy,
      policy_sent_rev:nextSent,policy_received_rev:received,policy_applied_rev:applied});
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
    return ok({policy_rev:Number(meta(s).policy_rev)});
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
    const code=str(b.employee_code).trim(),requested=str(b.session);
    if(!employeeRe.test(code))return fail(400,"INVALID_EMPLOYEE_CODE");
    const offline=operation==="offline-borrow";
    if(offline&&!/^offline:[0-9]{16}$/.test(requested))return fail(400,"INVALID_OFFLINE_SESSION");
    if(str(d.conflict_session)&&(Number(d.conflict_discard)||!offline||str(d.conflict_session)!==requested))return fail(409,"OFFLINE_CONFLICT_PENDING");
    const reject=(status:number,reason:string)=>offline?conflict(s,d,requested,code,status,reason):fail(status,reason);
    if(str(d.session)){
      if(operation==="offline-borrow"&&requested===str(d.session)&&code.toLowerCase()===str(d.employee).toLowerCase())
        return ok({session:d.session,loan_rev:current});
      return reject(409,"PDA_ALREADY_BORROWED");
    }
    if(int(b.expected_revision)!==current)return reject(409,"LOAN_REVISION_CONFLICT");
    if(offline&&(requested===str(d.last_returned_session)||requested===str(d.last_discarded_session)))return reject(409,"OFFLINE_SESSION_REPLAY");
    const e=employee(s,code);
    if(!e)return reject(404,"EMPLOYEE_NOT_ACTIVE_OR_AMBIGUOUS");
    const canonical=str(e.employee_code);
    const limit=Number(first(s,"SELECT max_devices FROM pdam_employee_limit WHERE employee=?",canonical.toLowerCase())?.max_devices||1);
    const count=Number(first(s,"SELECT count(*) AS n FROM pdam_device WHERE lower(employee)=lower(?) AND session<>''",canonical)?.n||0);
    if(count>=limit)return reject(409,"EMPLOYEE_LIMIT_REACHED");
    const now=Date.now(),session=operation==="offline-borrow"?requested:crypto.randomUUID();
    const next={...d,session,employee:canonical,full_name:str(e.display_name),contractor:str(e.contractor_name)};
    const rev=addLoanEvent(s,next,false,now),stateRev=bump(s);
    q.exec("UPDATE pdam_device SET session=?,employee=?,full_name=?,contractor=?,borrowed_at=?,loan_rev=?,return_pending=0,conflict_session='',conflict_employee='',conflict_reason='',conflict_discard=0,state_rev=? WHERE device_key=?",
      session,canonical,str(e.display_name),str(e.contractor_name),now,rev,stateRev,key);
    return ok({session,loan_rev:rev,employee_code:canonical});
  }
  if(operation==="return-ack"){
    if(!str(d.session)&&str(b.session)&&str(b.session)===str(d.last_returned_session)&&int(b.expected_revision)+1===current)return ok({loan_rev:current,returned:true});
    if(!str(d.session)||!Number(d.return_pending)||str(b.session)!==str(d.session)||int(b.expected_revision)!==current)return fail(409,"RETURN_SESSION_MISMATCH");
    const rev=addLoanEvent(s,d,true,Math.max(Date.now(),Number(d.borrowed_at))),stateRev=bump(s);
    q.exec("UPDATE pdam_device SET last_returned_session=session,session='',employee='',full_name='',contractor='',borrowed_at=0,return_pending=0,loan_rev=?,state_rev=? WHERE device_key=?",rev,stateRev,key);
    return ok({loan_rev:rev,returned:true});
  }
  return fail(404,"NOT_FOUND");
}
async function digestHex(value:string):Promise<string>{
  const a=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)));
  return Array.from(a,b=>b.toString(16).padStart(2,"0")).join("");
}
function equal(a:string,b:string):boolean{
  let d=a.length^b.length;for(let i=0;i<Math.min(a.length,b.length);i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0;
}
export async function handlePdaManagerRelay(s:DurableObjectState,request:Request):Promise<Response|null>{
  const path=new URL(request.url).pathname;
  const match=/^\/pda-manager\/v1\/(admin|device|auth|setup)\/([a-z-]+)$/.exec(path);
  if(!match)return null;
  if(request.method!=="POST")return reply(fail(405,"METHOD_NOT_ALLOWED"));
  let b:Body;
  try{b=await request.json() as Body;if(!b||typeof b!=="object"||Array.isArray(b))throw Error();}catch{return reply(fail(400,"INVALID_JSON"));}
  const actor=request.headers.get("x-pdam-actor")||"";
  if(match[1]==="setup"){
    if(match[2]==="request"){
      const key=str(b.device_key),token=str(b.device_token);
      if(!keyRe.test(key)||!keyRe.test(token))return reply(fail(400,"INVALID_ENROLLMENT"));
      const credential=await digestHex(token);init(s);
      return reply(s.storage.transactionSync(()=>{
        const q=s.storage.sql,existing=device(s,key);
        if(existing)return equal(credential,str(existing.credential_hash))?ok({approved:true}):fail(409,"PDA_ALREADY_ENROLLED");
        const record=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
        if(!record)return fail(409,"PDA_REGISTRY_NOT_READY");
        const info=JSON.parse(str(record.value_json)) as Body;
        const serial=discoveryIdentity(info),model=str(info.model);
        if(!serial||!model)return fail(409,"PDA_IDENTITY_INCOMPLETE");
        // Pending discovery is not authorization. No employee data, keys or
        // device access are returned until an authenticated Manager approves
        // this exact credential fingerprint shown on the physical screen.
        q.exec("DELETE FROM pdam_pending_device WHERE expires_at<=?",Date.now());
        const prior=first(s,"SELECT expires_at FROM pdam_pending_device WHERE device_key=? AND credential_hash=?",key,credential);
        if(!prior){
          const total=Number(first(s,"SELECT count(*) AS n FROM pdam_pending_device")?.n||0);
          const count=Number(first(s,"SELECT count(*) AS n FROM pdam_pending_device WHERE device_key=?",key)?.n||0);
          if(total>=500||count>=5)return fail(429,"PDA_PENDING_LIMIT");
          q.exec("INSERT INTO pdam_pending_device VALUES(?,?,?,?,?)",key,credential,serial,model,Date.now()+10*60_000);
        }
        return ok({approved:false});
      }));
    }
    if(match[2]!=="redeem")return reply(fail(404,"NOT_FOUND"));
    const ticket=str(b.ticket),key=str(b.device_key),credential=str(b.credential_hash);
    if(!keyRe.test(ticket)||!keyRe.test(key)||!keyRe.test(credential))return reply(fail(400,"INVALID_SETUP_TICKET"));
    const hash=await digestHex(ticket);init(s);
    return reply(s.storage.transactionSync(()=>{
      const q=s.storage.sql,row=first(s,"SELECT * FROM pdam_setup_ticket WHERE ticket_hash=?",hash);
      if(!row||Number(row.expires_at)<=Date.now())return fail(401,"SETUP_TICKET_EXPIRED");
      const record=first(s,"SELECT value_json FROM app_config WHERE key=?","pda_registry:"+key);
      if(!record)return fail(409,"PDA_REGISTRY_NOT_READY");
      const info=JSON.parse(str(record.value_json)) as Body;
      if(str(info.serial_normalized)!==str(row.serial)||!str(info.model))return fail(403,"SETUP_SERIAL_MISMATCH");
      if(str(row.device_key)&&(str(row.device_key)!==key||!equal(str(row.credential_hash),credential)))return fail(409,"SETUP_TICKET_CONSUMED");
      const existing=device(s,key);
      if(existing&&!equal(str(existing.credential_hash),credential))return fail(409,"PDA_ALREADY_ENROLLED");
      if(existing&&str(existing.session))return fail(409,"PDA_ACTIVE_LOAN");
      if(!existing){
        const rev=bump(s);
        q.exec("INSERT INTO pdam_device(device_key,credential_hash,serial,model,state_rev) VALUES(?,?,?,?,?)",key,credential,str(info.serial_normalized),str(info.model),rev);
      }
      q.exec("UPDATE pdam_setup_ticket SET device_key=?,credential_hash=? WHERE ticket_hash=?",key,credential,hash);
      return ok({device_key:key,enrolled:true});
    }));
  }
  if(match[1]==="auth"){
    // This internal route is never forwarded from arbitrary external URLs.
    init(s);const q=s.storage.sql,operation=match[2];
    if(operation==="create"){
      if(!actor)return reply(fail(401,"ADMIN_REQUIRED"));
      const token=randomKey(),hash=await digestHex(token),expires=Date.now()+12*60*60_000;
      return reply(s.storage.transactionSync(()=>{
        q.exec("DELETE FROM pdam_auth_session WHERE expires_at<=?",Date.now());
        q.exec("INSERT INTO pdam_auth_session VALUES(?,?,?)",hash,actor,expires);
        return ok({token,expires_at:expires});
      }));
    }
    const token=str(b.token);
    if(!keyRe.test(token))return reply(fail(401,"PDA_MANAGER_AUTH_REQUIRED"));
    const hash=await digestHex(token);
    return reply(s.storage.transactionSync(()=>{
      const row=first(s,"SELECT actor,expires_at FROM pdam_auth_session WHERE token_hash=?",hash);
      if(!row||Number(row.expires_at)<=Date.now())return fail(401,"PDA_MANAGER_SESSION_EXPIRED");
      if(operation==="revoke"){q.exec("DELETE FROM pdam_auth_session WHERE token_hash=?",hash);return ok({revoked:true});}
      if(operation==="check")return ok({actor:str(row.actor),expires_at:Number(row.expires_at)});
      return fail(404,"NOT_FOUND");
    }));
  }
  if(match[1]==="admin"){
    if(!actor)return reply(fail(401,"ADMIN_REQUIRED"));
    init(s);
    return reply(s.storage.transactionSync(()=>admin(s,match[2],b,actor)));
  }
  const key=request.headers.get("x-pdam-device")||"",token=request.headers.get("x-pdam-token")||"";
  if(!keyRe.test(key)||!keyRe.test(token))return reply(fail(401,"DEVICE_CREDENTIAL_REQUIRED"));
  const hash=await digestHex(token);
  init(s);
  return reply(s.storage.transactionSync(()=>{
    const d=device(s,key);
    if(!d||!equal(hash,str(d.credential_hash)))return fail(401,"DEVICE_AUTH_FAILED");
    return deviceAction(s,match[2],b,d);
  }));
}
