/** D172 Sheet mirror: exact least-privilege SA, bounded claims/reconciliation, no APK credentials. */
import { getServiceAccountAccessToken } from "./hr-source";

export interface ObppSheetEnv {
  INVENTORY_CORE: DurableObjectNamespace;
  GOOGLE_RUNTIME_SA_JSON?: string;
  D172_OBPP_SHEET_ID?: string;
}
type Item={event_key:string;kind:"RECORD"|"LOCATION"|"AUDIT"|"RECORD_DELETE"|"LOCATION_DELETE"|"RECORD_CLEAR";ref_id:string;revision:number;row:Record<string,unknown>;op_id?:string|null};
const ROOT="inventory-core";
const sheetsScope="https://www.googleapis.com/auth/spreadsheets";
const tabs: Record<Item["kind"],string>={
  RECORD:"Ghi nhận Rớt", LOCATION:"Vị trí", AUDIT:"Nhật ký thao tác",
  RECORD_DELETE:"Ghi nhận Rớt", LOCATION_DELETE:"Vị trí", RECORD_CLEAR:"Ghi nhận Rớt"
};
let token:{value:string;expires:number}|null=null;

function safe(v:unknown):string {
  const s=String(v??"").replace(/[\u0000-\u001F\u007F]/g," ").slice(0,512);
  // Google Sheets USER_ENTERED / RAW still apply conservative formula-escape for exports.
  return /^[=+\-@]/.test(s)?"'"+s:s;
}
function safeNote(v:unknown):string {
  const note=String(v??"").replace(/\r\n?/g,"\n").replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g,"").slice(0,500);
  return /^[=+\-@]/.test(note)?"'"+note:note;
}
function vnDateTime(value:unknown):string { const n=Date.parse(String(value||'')); if(!Number.isFinite(n))return safe(value); const t=new Date(n+25200000).toISOString(); return t.slice(8,10)+'/'+t.slice(5,7)+'/'+t.slice(0,4)+' '+t.slice(11,19); }
function values(item:Item):string[]{
  const r=item.row;
  if(item.kind==="RECORD_CLEAR")throw Error("OBPP_SHEET_CLEAR_HAS_NO_VALUES");
  if(item.kind==="RECORD")return [
    safe(r.id),safe(r.date_vn),safe(r.time_vn),safe(r.raw_scan),
    safe(r.store_code),safe(r.do_code),safe(r.total_parcels),
    safe(r.location),safe(r.actor_name||String(r.actor_id||"").split(":").pop()),
    vnDateTime(r.updated_at),safeNote(r.note)
  ];
  if(item.kind==="LOCATION")return [safe(r.code),
    safe(r.actor_name||String(r.actor_id||"").split(":").pop()),
    vnDateTime(r.updated_at),safe(r.sheet_key||r.code),safe(r.revision)];
  return [safe(r.id),safe(r.record_id),safe(r.action),safe(r.revision),vnDateTime(r.time),safe(r.actor),safe(r.note)];
}
async function bearer(env:ObppSheetEnv):Promise<string> {
  if(!env.GOOGLE_RUNTIME_SA_JSON)throw Error("OBPP_SA_NOT_READY");
  if(token && token.expires>Date.now())return token.value;
  const got=await getServiceAccountAccessToken(env.GOOGLE_RUNTIME_SA_JSON,sheetsScope);
  token={value:got.accessToken,expires:Date.now()+45*60_000};
  return token.value;
}
// Only a SHA-256 fingerprint of the exact Owner-created Sheet's random ID
// enters this public repo: no private locator or Google credential is committed.
const registeredSheetIdDigest = "dfdea4df19b9b31a90720783bbdca4028bc8e125a0c54c27f9c8d467d669ab40";
let resolvedSheet:{id:string;expires:number}|null=null;
async function digestId(id:string):Promise<string>{
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(id));
  return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,"0")).join("");
}
export async function resolveObppSheetId(env:ObppSheetEnv):Promise<string>{
  if(resolvedSheet && resolvedSheet.expires>Date.now())return resolvedSheet.id;
  const configured=String(env.D172_OBPP_SHEET_ID||"").trim();
  if(configured){
    if(await digestId(configured)!==registeredSheetIdDigest)throw Error("OBPP_SHEET_ID_NOT_SCOPED");
    resolvedSheet={id:configured,expires:Date.now()+45*60_000};
    return configured;
  }
  if(!env.GOOGLE_RUNTIME_SA_JSON)throw Error("OBPP_SA_NOT_READY");
  // API lists only files accessible to the scoped service account. Require
  // exact fingerprint after title lookup; similarly titled files never match.
  const grant=await getServiceAccountAccessToken(env.GOOGLE_RUNTIME_SA_JSON,
    "https://www.googleapis.com/auth/drive.metadata.readonly");
  const q="name = 'Ghi nhận hàng rớt OB x PP 1291' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false";
  const url=new URL("https://www.googleapis.com/drive/v3/files");
  url.searchParams.set("q",q);
  url.searchParams.set("fields","nextPageToken,files(id,mimeType)");
  url.searchParams.set("pageSize","100");
  const response=await fetch(url.toString(),{headers:{authorization:"Bearer "+grant.accessToken}});
  if(!response.ok)throw Error("OBPP_DRIVE_DISCOVERY_HTTP_"+response.status);
  const result=await response.json() as {files?:Array<{id?:string}>;nextPageToken?:string};
  // Fail-closed if pagination could conceal exact candidate or any collision.
  if(result.nextPageToken)throw Error("OBPP_DRIVE_DISCOVERY_AMBIGUOUS");
  const matches:string[]=[];
  for(const entry of result.files||[])if(entry.id && await digestId(entry.id)===registeredSheetIdDigest)
    matches.push(entry.id);
  if(matches.length!==1)throw Error("OBPP_REGISTERED_SHEET_NOT_ACCESSIBLE");
  resolvedSheet={id:matches[0],expires:Date.now()+45*60_000};
  return matches[0];
}
function core(env:ObppSheetEnv){return env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName(ROOT));}
async function coreApi<T>(env:ObppSheetEnv,path:string,method="GET",body?:unknown):Promise<T>{
  const resp=await core(env).fetch("https://inventory-core.internal"+path,{
    method,headers:{"x-obpp-internal":"sync","x-obpp-user-id":"SYSTEM_OBPP","x-obpp-user-role":"ROOT",
      ...(body?{"content-type":"application/json"}:{})},
    ...(body?{body:JSON.stringify(body)}:{})
  });
  if(!resp.ok)throw Error("OBPP_CORE_SYNC_"+resp.status);
  return resp.json() as Promise<T>;
}
async function sheets(env:ObppSheetEnv,path:string,method="GET",payload?:unknown){
  const uri="https://sheets.googleapis.com/v4/spreadsheets/"+encodeURIComponent(await resolveObppSheetId(env))+path;
  const response=await fetch(uri,{method,headers:{
    authorization:"Bearer "+await bearer(env),"content-type":"application/json; charset=utf-8",accept:"application/json"
  },...(payload?{body:JSON.stringify(payload)}:{})});
  if(!response.ok)throw Error("OBPP_SHEETS_HTTP_"+response.status);
  return response.json() as Promise<Record<string,unknown>>;
}
type SheetIndex = {rows:Map<string,number>;lastBusinessRow:number};
// D172-E047: these are the ONLY business-owned physical columns per tab.
const businessWidth:Record<string,number>={
  "Ghi nhận Rớt":11,"Vị trí":5,"Nhật ký thao tác":7
};
// Header text is presentation; the registered physical business layout is authoritative.
const schemaHeaders:Record<string,readonly string[]>={
  "Ghi nhận Rớt":["ID","Ngày","Thời gian","Scan QR","Mã cửa hàng","DO","Số kiện","Vị trí","Người thao tác","Cập nhật lúc","Ghi chú"],
  "Vị trí":["Vị trí","Người cập nhật","Cập nhật lúc","Khóa liên kết (không sửa)","Phiên bản"],
  "Nhật ký thao tác":["Mã sự kiện","ID bản ghi","Thao tác","Phiên bản","Thời gian","Người thao tác","Ghi chú"]
};
const strCell=(v:unknown)=>String(v??"");
const uuidCell=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const dateCell=/^\d{2}\/\d{2}\/\d{4}$/;
const timeCell=/^\d{2}:\d{2}:\d{2}$/;
const dateTimeCell=/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/;
const positiveCell=/^[1-9]\d*$/;
function validPhysicalRow(tab:string,cells:readonly string[]):boolean{
  if(tab==="Ghi nhận Rớt")return uuidCell.test(cells[0]||"")&&dateCell.test(cells[1]||"")&&
    timeCell.test(cells[2]||"")&&Boolean(cells[4]&&cells[5]&&cells[7])&&
    positiveCell.test(cells[6]||"")&&dateTimeCell.test(cells[9]||"");
  if(tab==="Vị trí")return Boolean(cells[0]&&cells[3])&&dateTimeCell.test(cells[2]||"")&&positiveCell.test(cells[4]||"");
  return uuidCell.test(cells[0]||"")&&Boolean(cells[1]&&cells[2])&&
    positiveCell.test(cells[3]||"")&&dateTimeCell.test(cells[4]||"");
}
function headerMatches(tab:string,head:readonly unknown[]):boolean{
  return schemaHeaders[tab].every((label,i)=>strCell(head[i])===label);
}
/** Fail closed on moved canonical headings, a business row in row 1, or any
 * incompatible nonempty body row. Only value cells in the existing header are
 * repairable; no row/column insertion, formatting or auxiliary writes. */
export function planObppHeaderRepair(tab:string,entries:readonly (readonly unknown[])[]):number[]{
  const expected=schemaHeaders[tab];
  if(!expected)throw Error("OBPP_SHEET_TAB_NOT_FOUND");
  const head=(entries[0]||[]).map(strCell);
  if(headerMatches(tab,head))return [];
  if(validPhysicalRow(tab,head)||((tab!=="Vị trí")&&uuidCell.test(head[0]||""))||
    head.some((cell,i)=>expected.some((label,j)=>j!==i&&cell.trim()===label)))
    throw Error("OBPP_SHEET_LAYOUT_UNVERIFIED");
  const body=entries.slice(1).filter(row=>row.some(cell=>strCell(cell)!==""));
  if(body.some(row=>!validPhysicalRow(tab,row.map(strCell))))
    throw Error("OBPP_SHEET_LAYOUT_UNVERIFIED");
  // An entirely blank business rectangle is safe only if row 1 is blank
  // or retains a canonical anchor. Unrecognized nonempty header-only layouts
  // cannot be independently distinguished from unrelated columns.
  if(!body.length&&head.some(Boolean)&&!expected.some((label,i)=>head[i]?.trim()===label))
    throw Error("OBPP_SHEET_LAYOUT_UNVERIFIED");
  return expected.flatMap((label,i)=>head[i]===label?[]:[i]);
}
async function readBusinessRows(env:ObppSheetEnv,tab:string,last:string,unformatted=false):Promise<unknown[][]>{
  const result=await sheets(env,"/values/"+encodeURIComponent("'"+tab+"'!A1:"+last+"50000")+
    (unformatted?"?valueRenderOption=UNFORMATTED_VALUE":"?majorDimension=ROWS"));
  const entries=(result.values||[]) as unknown[][];
  const changes=planObppHeaderRepair(tab,entries);
  if(changes.length){
    const expected=schemaHeaders[tab];
    const info=await tabInfo(env,tab);
    if(info.columnCount<expected.length||info.frozenRowCount!==1)
      throw Error("OBPP_SHEET_LAYOUT_UNVERIFIED");
    const body=entries.slice(1).filter(row=>row.some(cell=>strCell(cell)!==""));
    if(body.length){
      // Independently corroborate column ordering with an exact current Core
      // row. The normal path makes no extra Core request. Bounded on drift.
      const kind=tab==="Ghi nhận Rớt"?"RECORD":tab==="Vị trí"?"LOCATION":"AUDIT";
      const keyIndex=kind==="LOCATION"?3:0;
      const byKey=new Map(body.map(row=>[strCell(row[keyIndex]),row]));
      let witnessed=false;
      for(let offset=0;offset<10000&&!witnessed;offset+=500){
        const page=await coreApi<{items:Record<string,unknown>[];has_more:boolean}>(env,
          "/obpp1291/sheet/snapshot?kind="+kind+"&limit=500&offset="+offset);
        witnessed=page.items.some(row=>{
          const key=kind==="LOCATION"?strCell(row.sheet_key||row.code):strCell(row.id);
          const got=byKey.get(key);
          return Boolean(got&&values({kind,event_key:"",ref_id:key,revision:Number(row.revision||0),row})
            .every((v,i)=>v===strCell(got[i])));
        });
        if(!page.has_more)break;
      }
      if(!witnessed)throw Error("OBPP_SHEET_LAYOUT_UNVERIFIED");
    }
    const requests=changes.map(columnIndex=>({updateCells:{
      start:{sheetId:info.id,rowIndex:0,columnIndex},
      rows:[{values:[{userEnteredValue:{stringValue:expected[columnIndex]}}]}],fields:"userEnteredValue"
    }}));
    await sheets(env,":batchUpdate","POST",{requests});
    const verified=await sheets(env,"/values/"+encodeURIComponent("'"+tab+"'!A1:"+last+"1"));
    if(!headerMatches(tab,((verified.values||[]) as unknown[][])[0]||[]))
      throw Error("OBPP_SHEET_HEADER_VERIFY_FAILED");
  }
  return entries.slice(1);
}
/** Public status remains read-only: only the existing authenticated/cron
 * recovery or outbox path can restore a header. */
export async function checkObppSheetSchema(env:ObppSheetEnv):Promise<boolean>{
  await resolveObppSheetId(env);
  try{
    for(const tab of ["Ghi nhận Rớt","Vị trí","Nhật ký thao tác"]){
      const last=tab==="Vị trí"?"E":tab==="Ghi nhận Rớt"?"K":"G";
      const result=await sheets(env,"/values/"+encodeURIComponent("'"+tab+"'!A1:"+last+"1"));
      if(!headerMatches(tab,((result.values||[]) as unknown[][])[0]||[]))return false;
    }
    return true;
  }catch{return false;}
}
async function indexForTab(env:ObppSheetEnv, tab:string, indexes:Map<string,SheetIndex>):Promise<SheetIndex>{
  const cached=indexes.get(tab);
  if(cached)return cached;
  const end=tab==="Vị trí"?"E":tab==="Ghi nhận Rớt"?"K":"G";
  const entries=await readBusinessRows(env,tab,end);
  const map=new Map<string,number>();
  let lastBusinessRow=1; // Header at row 1; never count auxiliary columns.
  for(let i=0;i<entries.length;i++){
    // Even an unindexed/partially corrupted A:business-end row is occupied;
    // never replace it merely because its immutable ID was not recognized.
    if((entries[i]||[]).some(value=>String(value??"").length>0))lastBusinessRow=i+2;
    const cells=entries[i]||[];
    // Old values.append sometimes shifted all ten record values to B:K.
    // Index that physically shifted row by its immutable UUID, so the next
    // one-way Core repair corrects it IN PLACE instead of appending a duplicate.
    const shiftedRecord=tab==="Ghi nhận Rớt" && !cells[0] &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(String(cells[1]||"")) &&
      /^\d{2}\/\d{2}\/\d{4}$/.test(String(cells[2]||""));
    const key=String(tab==="Vị trí"?(cells[3]||cells[0]):shiftedRecord?cells[1]:cells[0]??"");
    if(key && !map.has(key))map.set(key,i+2);
  }
  const indexed={rows:map,lastBusinessRow};
  indexes.set(tab,indexed);
  return indexed;
}
async function tabInfo(env:ObppSheetEnv,tab:string):Promise<{id:number;rowCount:number;columnCount:number;frozenRowCount:number}>{
  const metadata=await sheets(env,"?fields=sheets(properties(sheetId,title,gridProperties(rowCount,columnCount,frozenRowCount)))");
  const sheetsList=(metadata.sheets||[]) as Array<{properties?:{
    title?:string;sheetId?:number;gridProperties?:{rowCount?:number;columnCount?:number;frozenRowCount?:number}
  }}>;
  const props=sheetsList.find(row=>row.properties?.title===tab)?.properties;
  if(typeof props?.sheetId!=="number")throw Error("OBPP_SHEET_TAB_NOT_FOUND");
  const rowCount=props.gridProperties?.rowCount;
  if(typeof rowCount!=="number"||!Number.isSafeInteger(rowCount)||rowCount<1)
    throw Error("OBPP_SHEET_GRID_NOT_READY");
  return {id:props.sheetId,rowCount,columnCount:Number(props.gridProperties?.columnCount||0),frozenRowCount:Number(props.gridProperties?.frozenRowCount||0)};
}
async function tabId(env:ObppSheetEnv,tab:string):Promise<number>{
  return (await tabInfo(env,tab)).id;
}
/** E060: plan descending, business-column-only Sheets deletes for one batch.
 * Sorting bottom-up avoids shifting a remaining target before it is removed.
 * Repeated tombstones for the same physical row are idempotent. */
export function planObppSheetDeleteBatch(
  sheetId:number,width:number,rowsByKey:ReadonlyMap<string,number>,keys:readonly string[]
):Array<Record<string,unknown>> {
  if(!Number.isSafeInteger(sheetId)||sheetId<0 || ![5,11].includes(width))
    throw Error("INVALID_OBPP_SHEET_DELETE_BOUNDARY");
  const positions=new Set<number>();
  for(const key of keys){
    const physical=rowsByKey.get(key);
    if(physical!==undefined && Number.isSafeInteger(physical) && physical>=2)
      positions.add(physical);
  }
  return [...positions].sort((a,b)=>b-a).map(row=>({deleteRange:{
    range:{sheetId,startRowIndex:row-1,endRowIndex:row,
      startColumnIndex:0,endColumnIndex:width},
    shiftDimension:"ROWS"
  }}));
}
/** E065: one A2:K(last) deleteRange clears all business rows while leaving
 * row 1 header, auxiliary L:N cells and every other tab untouched. */
export function planObppSheetClearBatch(sheetId:number,width:number,lastBusinessRow:number
):Array<Record<string,unknown>> {
  if(!Number.isSafeInteger(sheetId)||sheetId<0||width!==11||
     !Number.isSafeInteger(lastBusinessRow)||lastBusinessRow<1||lastBusinessRow>50000)
    throw Error("INVALID_OBPP_SHEET_CLEAR_BOUNDARY");
  if(lastBusinessRow<=1)return [];
  return [{deleteRange:{
    range:{sheetId,startRowIndex:1,endRowIndex:lastBusinessRow,
      startColumnIndex:0,endColumnIndex:width},
    shiftDimension:"ROWS"
  }}];
}

/** One Google batchUpdate per claimed delete group, not per row.
 * On uncertain Google ACK, a retry re-reads physical business keys first. */
async function syncDeletedGroup(
  env:ObppSheetEnv,items:readonly Item[],indexes:Map<string,SheetIndex>
):Promise<void> {
  const kind=items[0]?.kind;
  if(!kind || !["RECORD_DELETE","LOCATION_DELETE"].includes(kind) ||
     items.length>100 || items.some(item=>item.kind!==kind))
    throw Error("INVALID_OBPP_SHEET_DELETE_GROUP");
  const tab=tabs[kind],index=await indexForTab(env,tab,indexes);
  const keys=items.map(item=>kind==="LOCATION_DELETE"?
    String(item.row.sheet_key||item.row.code):String(item.row.id));
  const {id:sheetId}=await tabInfo(env,tab);
  const requests=planObppSheetDeleteBatch(sheetId,businessWidth[tab],index.rows,keys);
  if(requests.length===0)return; // Prior successful delete or missing Sheet row.
  await sheets(env,":batchUpdate","POST",{requests});
  indexes.delete(tab);
  // Never ACK a deletion before verifying the exact business IDs are absent.
  const after=await indexForTab(env,tab,indexes);
  if(keys.some(key=>after.rows.has(key)))
    throw Error("OBPP_SHEET_DELETE_VERIFY_FAILED");
}
/** Clear-all is ACKed only after a fresh A:K read proves the business range is
 * empty. The fixed header row is never included in the delete range. */
async function syncClearGroup(env:ObppSheetEnv,items:readonly Item[],indexes:Map<string,SheetIndex>):Promise<void>{
  if(items.length<1||items.length>100||items.some(item=>item.kind!=="RECORD_CLEAR"))
    throw Error("INVALID_OBPP_SHEET_CLEAR_GROUP");
  const tab="Ghi nhận Rớt";
  const index=await indexForTab(env,tab,indexes);
  const {id:sheetId}=await tabInfo(env,tab);
  const requests=planObppSheetClearBatch(sheetId,11,index.lastBusinessRow);
  if(requests.length===0)return;
  await sheets(env,":batchUpdate","POST",{requests});
  indexes.delete(tab);
  const after=await indexForTab(env,tab,indexes);
  if(after.lastBusinessRow!==1||after.rows.size!==0)
    throw Error("OBPP_SHEET_CLEAR_VERIFY_FAILED");
}

/** Same-kind writes share one physical index and one atomic Google batch. */
async function syncUpsertGroup(env:ObppSheetEnv,items:Item[],indexes:Map<string,SheetIndex>):Promise<void>{
  const kind=items[0].kind,tab=tabs[kind];
  if(!["RECORD","LOCATION","AUDIT"].includes(kind)||items.length>100||
     items.some(item=>item.kind!==kind))throw Error("INVALID_OBPP_SHEET_UPSERT_GROUP");
  const index=await indexForTab(env,tab,indexes);
  const {id:sheetId,rowCount}=await tabInfo(env,tab);
  const requests:Record<string,unknown>[]=[];
  let lastBusinessRow=index.lastBusinessRow;
  // Work on a private map: a failed Google request never changes the cached index.
  const rows=new Map(index.rows);
  const thinBorder={style:"SOLID",color:{red:0.72,green:0.75,blue:0.80}};
  for(const item of items){
    const row=values(item);
    if(row.length!==businessWidth[tab])throw Error("OBPP_SHEET_BUSINESS_WIDTH_CONFLICT");
    const key=kind==="LOCATION"?String(item.row.sheet_key||item.row.code):String(item.row.id);
    let targetRow=rows.get(key)||0;
    if(!targetRow){targetRow=++lastBusinessRow;rows.set(key,targetRow);}
    if(targetRow>50000)throw Error("OBPP_SHEET_BUSINESS_RANGE_LIMIT");
    const recordHasId=kind==="RECORD"&&row[0].trim().length>0;
    const cells=row.map(text=>({
      userEnteredValue:{stringValue:text},
      userEnteredFormat:{backgroundColor:{red:1,green:1,blue:1},textFormat:{bold:false},
        ...(recordHasId?{borders:{top:thinBorder,bottom:thinBorder,left:thinBorder,right:thinBorder}}:{})}
    }));
    requests.push({updateCells:{start:{sheetId,rowIndex:targetRow-1,columnIndex:0},
      rows:[{values:cells}],fields:"userEnteredValue,userEnteredFormat"}});
  }
  if(lastBusinessRow>rowCount)requests.unshift({appendDimension:{sheetId,dimension:"ROWS",length:lastBusinessRow-rowCount}});
  await sheets(env,":batchUpdate","POST",{requests});
  indexes.delete(tab);
}
/**
 * At most 100 events per invocation. A single Durable Object lease ensures
 * two concurrent PDA /refresh/POST callbacks do not append the same Sheet row.
 * Index columns are read once per tab per drain, not once per event.
 * Failed writes retain the durable outbox; existing five-minute Worker cron
 * retries even when no Android client is open.
 */
export async function drainObppSheets(env:ObppSheetEnv):Promise<{processed:number;remaining:number;error_code?:string}>{
  let processed=0,error_code: string|undefined;
  const indexes=new Map<string,SheetIndex>();
  const lease_token=crypto.randomUUID();
  const claimed=await coreApi<{items:Item[];busy?:boolean}>(env,
    "/obpp1291/outbox/claim","POST",{limit:100,lease_token,priority:"BUSINESS"});
  if(claimed.busy || claimed.items.length===0){
    if(!claimed.busy)await coreApi(env,"/obpp1291/outbox/finish","POST",{lease_token});
    const {remaining}=await coreApi<{remaining:number}>(env,"/obpp1291/outbox/status");
    return {processed,remaining};
  }
  try{
    await resolveObppSheetId(env);
    for(let i=0;i<claimed.items.length;){
      const item=claimed.items[i];
      const clearing=item.kind==="RECORD_CLEAR";
      const deleting=item.kind==="RECORD_DELETE"||item.kind==="LOCATION_DELETE";
      let end=i+1;
      while(end<claimed.items.length && claimed.items[end].kind===item.kind)end++;
      const group=claimed.items.slice(i,end);
      try{
        if(clearing)await syncClearGroup(env,group,indexes);
        else if(deleting)await syncDeletedGroup(env,group,indexes);
        else await syncUpsertGroup(env,group,indexes);
        for(const entry of group){
          await coreApi(env,"/obpp1291/outbox/ack","POST",entry);
          processed++;
        }
      }catch(err){
        const code=err instanceof Error?err.message:"";
        error_code=/^OBPP_[A-Z0-9_]+$/.test(code)?code:"OBPP_SHEET_SYNC_FAILED";
        // Sanitized failure telemetry: no row IDs, Sheet IDs or user content.
        console.error("d172_obpp_sheet_mirror_failed",item.kind,error_code,group.length);
        for(let j=i;j<claimed.items.length;j++)
          await coreApi(env,"/obpp1291/outbox/release","POST",{event_key:claimed.items[j].event_key,...(j>=end?{deferred:true}:{})});
        break;
      }
      i=end;
    }
  }catch(err){
    const code=err instanceof Error?err.message:"";
    error_code=/^OBPP_[A-Z0-9_]+$/.test(code)?code:"OBPP_SHEET_SYNC_FAILED";
    for(const item of claimed.items)
      await coreApi(env,"/obpp1291/outbox/release","POST",{event_key:item.event_key});
  }finally{
    await coreApi(env,"/obpp1291/outbox/finish","POST",{lease_token});
  }
  const {remaining}=await coreApi<{remaining:number}>(env,"/obpp1291/outbox/status");
  return {processed,remaining,...(error_code?{error_code}:{})};
}


/**
 * D172-E018: bounded one-way mirror repair from authoritative Core rows.
 * Sheet cells never flow into Core. Compare only and re-enqueue the exact
 * server revision; existing leased outbox performs safe idempotent writes.
 */
export async function repairObppSheetMirror(env:ObppSheetEnv,kinds:readonly ("LOCATION"|"RECORD"|"AUDIT")[]=["LOCATION","RECORD","AUDIT"]):
 Promise<{requeued:number;scanned:number;partial:boolean}> {
  let requeued=0,scanned=0,partial=false;
  for(const kind of kinds){
    const tab=tabs[kind];
    const last=kind==="LOCATION"?"E":kind==="RECORD"?"K":"G";
    const sheetRows=await readBusinessRows(env,tab,last,true);
    const actual=new Map<string,string[]>();
    for(const row of sheetRows){
      const key=String(kind==="LOCATION"?(row?.[3]||row?.[0]):row?.[0]??"");
      if(key && !actual.has(key))actual.set(key,row.map(x=>String(x??"")));
    }
    const refs:Array<{id:string;revision:number}>=[];
    for(let offset=0;offset<10000;offset+=500){
      const snapshot=await coreApi<{items:Record<string,unknown>[];has_more:boolean}>(env,
        "/obpp1291/sheet/snapshot?kind="+kind+"&limit=500&offset="+offset);
      for(const row of snapshot.items){
        scanned++;
        const item:Item={kind,event_key:"",ref_id:String(row.id||row.code||""),
          revision:Number(row.revision||0),row};
        const key=kind==="LOCATION"?String(row.sheet_key||row.code||""):String(row.id||"");
        const expected=values(item);
        const got=actual.get(key);
        if(!got || expected.some((v,i)=>v!==String(got[i]??""))){
          refs.push({id:key,revision:item.revision});
        }else if(kind==="RECORD" && String(row.sync_status)!=="SYNCED"){
          // Google already contains this exact revision: an interrupted ACK
          // must not leave a yellow status forever or issue another write.
          await coreApi(env,"/obpp1291/sheet/confirm-record","POST",
            {id:String(row.id),revision:Number(row.revision)});
        }
      }
      if(!snapshot.has_more)break;
      if(offset===9500)partial=true;
    }
    for(let i=0;i<refs.length;i+=100){
      const out=await coreApi<{queued:number}>(env,"/obpp1291/sheet/requeue","POST",
        {kind,refs:refs.slice(i,i+100)});
      requeued+=out.queued;
    }
    if(kind!=="AUDIT"){
      const deletes=await coreApi<{items:Array<{kind:string;ref_id:string;sheet_key:string;revision:number}>}>(env,
        "/obpp1291/sheet/deletions");
      const orphaned=deletes.items.filter(item=>item.kind===kind&&actual.has(
        kind==="LOCATION"?item.sheet_key:item.ref_id));
      for(let i=0;i<orphaned.length;i+=100){
        const out=await coreApi<{queued:number}>(env,"/obpp1291/sheet/requeue","POST",
          {kind:kind+"_DELETE",refs:orphaned.slice(i,i+100).map(t=>({id:t.ref_id,revision:t.revision}))});
        requeued+=out.queued;
      }
    }
  }
  return {requeued,scanned,partial};
}

/** Durable repair request survives client timeout and Worker interruption.
 * Initial recovery and every manual request put the record mirror first.
 * The existing cron retries unfinished work; no new triggers or resources.
 */
export async function recoverObppSheetMirror(env:ObppSheetEnv):Promise<void>{
  const path="/obpp1291/sheet/recovery";
  const state=await coreApi<{generation:string;record_pending:boolean;other_pending:boolean}>(env,path);
  let recordRepairFailed=false;
  if(state.record_pending){
    try{
      const repaired=await repairObppSheetMirror(env,["RECORD"]);
      recordRepairFailed=repaired.partial;
      if(!repaired.partial)await coreApi(env,path,"POST",{generation:state.generation,part:"RECORD"});
    }catch(err){
      recordRepairFailed=true;
      const code=err instanceof Error?err.message:"";
      console.error("d172_obpp_record_repair_failed",/^OBPP_[A-Z0-9_]+$/.test(code)?code:"OBPP_SHEET_SYNC_FAILED");
    }
  }
  // Even a failed/partial reconciliation must not block already durable writes.
  const drained=await drainObppSheets(env);
  if(state.other_pending&&!recordRepairFailed&&!drained.error_code){
    const repaired=await repairObppSheetMirror(env,["LOCATION","AUDIT"]);
    if(!repaired.partial)await coreApi(env,path,"POST",{generation:state.generation,part:"OTHER"});
  }
}
