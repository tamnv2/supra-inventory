//! Direct D166 v195 owner-initiated evidence export. Existing gateway,
//! scoped fields only, no provider writes, secrets or WMS payloads in ZIP.
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::{io::{self,Write,Cursor},path::{Path,PathBuf}};
use zip::{ZipWriter,write::SimpleFileOptions,CompressionMethod};
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Mode{Today,Rolling,Shift}
impl Mode{
    pub const ALL:[Self;3]=[Self::Today,Self::Rolling,Self::Shift];
    pub fn wire(self)->&'static str{match self{Self::Today=>"today",Self::Rolling=>"rolling",Self::Shift=>"shift"}}
    pub fn label(self)->&'static str{match self{Self::Today=>"Hôm nay (giờ Việt Nam)",Self::Rolling=>"24 giờ gần nhất",Self::Shift=>"Ca 06:00–22:00 (VN)"}}
}
pub const MAX:usize=8*1024*1024;
const PROJECT:&str="supra-inventory-beta";
const KEYS:[&str;16]=["hour_start","hour_label_vn","reads","writes","deletes","rtdb_sent_bytes","rtdb_payload_bytes","rtdb_api_hits","rtdb_https_requests","sheets_requests","drive_requests","cf_worker_requests","cf_worker_errors","cf_worker_subrequests","cf_do_account_rows_read","cf_do_account_rows_written"];
fn invalid()->io::Error{io::Error::other("D166_USAGE_EVIDENCE_INVALID")}
fn scalar(v:&Value)->String{match v{Value::String(s)=>s.clone(),Value::Number(n)=>n.to_string(),Value::Bool(b)=>b.to_string(),_=>String::new()}}
fn csv(root:&Value)->String{
    let mut out=String::from("hour_start_utc,hour_label_vn,reads,writes,deletes,rtdb_sent_bytes,rtdb_payload_bytes,rtdb_api_hits,rtdb_https_requests,sheets_requests,drive_requests,cf_worker_requests,cf_worker_errors,cf_worker_subrequests,cf_do_account_rows_read,cf_do_account_rows_written\n");
    if let Some(rows)=root.as_array(){for row in rows{
        for (i,key) in KEYS.iter().enumerate(){
            if i>0{out.push(',');}
            let mut s=scalar(&row[*key]).replace(['\r','\n'],"");
            // CSV viewers must never interpret unexpected strings as formulas.
            if s.starts_with(['=','+','@','\t'])||s.starts_with('-')&&s.parse::<f64>().is_err(){s.insert(0,'\'');}
            out.push('"');out.push_str(&s.replace('"',"\"\""));out.push('"');
        }out.push('\n');
    }}out
}
fn safe(v:&Value,depth:usize)->bool{
    if depth>32{return false;}
    match v{
        Value::Object(m)=>m.iter().all(|(k,v)|{
            let key=k.to_ascii_lowercase().replace(['-','_'],"");
            !matches!(key.as_str(),"idtoken"|"refreshtoken"|"accesstoken"|"password"|"authorization"|"apikey"|"privatekey"|"cookie"|"setcookie"|"clientsecret"|"credential"|"credentials"|"wmscredentials")
                &&safe(v,depth+1)
        }),
        Value::Array(a)=>a.iter().all(|v|safe(v,depth+1)),_=>true,
    }
}
fn add(zip:&mut ZipWriter<Cursor<Vec<u8>>>,checks:&mut Vec<String>,name:&str,bytes:&[u8])->io::Result<()>{
    zip.start_file(name,SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)).map_err(io::Error::other)?;
    zip.write_all(bytes)?;checks.push(format!("{:x}  {name}",Sha256::digest(bytes)));Ok(())
}
pub fn build(raw:&[u8],mode:Mode,now:i64)->io::Result<Vec<u8>>{
    if raw.len()>MAX{return Err(invalid());}
    let e:Value=serde_json::from_slice(raw).map_err(|_|invalid())?;
    if e["ok"].as_bool()!=Some(true)||e["service"].as_str()!=Some("SUPRA_AGENT_USAGE_EXPORT_D166")||
        e["project"].as_str()!=Some(PROJECT)||e["window"]["mode"].as_str()!=Some(mode.wire())||
        e["hourly"].as_array().is_none_or(|r|r.len()>48){return Err(invalid());}
    let stamp=crate::confirm_wire::utc_stamp(now).ok_or_else(invalid)?;
    let manifest=json!({"schema":"supra-inventory-d166-usage-evidence-v1","app_build":195,"agent_version":env!("CARGO_PKG_VERSION"),
        "collected_at_utc":stamp,"timezone":"Asia/Ho_Chi_Minh","selected_window":mode.wire(),"source_project":PROJECT,
        "source":"existing Beta Agent Operations Gateway + Google Cloud Monitoring + optional Cloudflare Analytics/Billable Usage",
        "window":e["window"],"scope":"Inventory Beta only; shared account totals are never attributed to Inventory",
        "billing":"Not an invoice; provider Monitoring metrics can be delayed or incomplete"});
    let mut zip=ZipWriter::new(Cursor::new(Vec::new()));let mut checks=vec![];
    for (name,value) in [("manifest.json",&manifest),("summary.json",&e["summary"]),("providers/monitoring.json",&e["metrics"]),
        ("providers/inventorycore_d167_local.json",&e["d167_inventorycore_diagnostics"]),
        ("providers/google_drive_account.json",&e["google_drive_account"]),
        ("providers/cloudflare_workers.json",&e["cloudflare"]["workers"]),
        ("providers/cloudflare_do_account.json",&e["cloudflare"]["durable_objects_account"]),
        ("providers/cloudflare_billing_account.json",&e["cloudflare"]["billing_account"]),
        ("collection_status.json",&e["status"])]{
        if !safe(value,0){return Err(invalid());}
        add(&mut zip,&mut checks,name,&serde_json::to_vec(value).map_err(|_|invalid())?)?;
    }
    if !safe(&e["hourly"],0){return Err(invalid());}
    add(&mut zip,&mut checks,"usage_hourly.csv",csv(&e["hourly"]).as_bytes())?;
    add(&mut zip,&mut checks,"manual_dashboard_links.txt",b"Cloudflare Analytics: https://dash.cloudflare.com/\nCloudflare Billing: https://dash.cloudflare.com/\nFirebase project usage: https://console.firebase.google.com/project/supra-inventory-beta/usage\nGoogle Cloud Metrics: https://console.cloud.google.com/monitoring?project=supra-inventory-beta\nGoogle Cloud Billing: https://console.cloud.google.com/billing\nGoogle Drive space: https://one.google.com/storage\nGitHub Actions: https://github.com/tamnv2/supra-inventory/actions\nMissing/unsupported providers require screenshots. Do not upload credentials.\n")?;
    add(&mut zip,&mut checks,"README.txt",b"SUPRA Inventory D166 Usage Evidence\nOnly scoped Beta usage; no WMS logs, passwords, ID tokens, Picker data or API keys.\nMatch with separate Agent/Android/Web log bundle by event time, not upload time.\nD167 InventoryCore evidence is a process-local diagnostic snapshot, not billed DO requests or SQL rows.\nToday's Vietnam window is distinct from the Firestore provider quota day (Pacific).\nN/A and errors in collection_status.json do not mean usage zero.\nUse screenshots/CSV for Cloudflare and actual provider invoices when API data is unavailable.\nDo not treat summary metrics as exact billed USD.\nCloudflare Workers metrics are script-scoped; Durable Objects and billable usage are SHARED account totals, not Inventory attribution.\nUnavailable or delayed Cloudflare metrics are N/A, never zero.\n")?;
    let checksum=checks.join("\n")+"\n";add(&mut zip,&mut vec![],"checksums.sha256",checksum.as_bytes())?;
    let result=zip.finish().map_err(io::Error::other)?.into_inner();
    if result.len()>MAX+128*1024{return Err(invalid());}Ok(result)
}
#[cfg(windows)]
pub fn save_desktop(bytes:&[u8],now:i64)->io::Result<PathBuf>{
    use std::{fs::{self,OpenOptions},ffi::c_void,os::windows::ffi::{OsStringExt,OsStrExt},ptr};
    #[link(name="shell32")]
    extern "system"{fn SHGetFolderPathW(owner:*mut c_void,folder:i32,token:*mut c_void,flags:u32,path:*mut u16)->i32;}
    #[link(name="kernel32")]
    extern "system"{fn MoveFileW(old:*const u16,new:*const u16)->i32;}
    let mut path=[0u16;260];
    if unsafe{SHGetFolderPathW(ptr::null_mut(),0x10,ptr::null_mut(),0,path.as_mut_ptr())}<0{return Err(invalid());}
    let end=path.iter().position(|v|*v==0).ok_or_else(invalid)?;
    let desktop=PathBuf::from(std::ffi::OsString::from_wide(&path[..end]));
    if !desktop.is_absolute()||!desktop.is_dir()||bytes.len()>MAX+128*1024{return Err(invalid());}
    let vn=crate::confirm_wire::utc_stamp(now.checked_add(7*3600000).ok_or_else(invalid)?).ok_or_else(invalid)?;
    let stamp=vn.get(..19).ok_or_else(invalid)?.replace(['-',':'],"").replace('T',"_");
    let to_wide=|p:&Path|p.as_os_str().encode_wide().chain(std::iter::once(0)).collect::<Vec<_>>();
    for i in 0..100{
        let name=if i==0{format!("SUPRA_Inventory_Usage_{stamp}_VN.zip")}else{format!("SUPRA_Inventory_Usage_{stamp}_VN_{i}.zip")};
        let target=desktop.join(name);if target.exists(){continue;}
        let tmp=target.with_extension("zip.partial");
        let mut f=match OpenOptions::new().create_new(true).write(true).open(&tmp){
            Ok(f)=>f,Err(e) if e.kind()==io::ErrorKind::AlreadyExists=>continue,Err(e)=>return Err(e)};
        let written=f.write_all(bytes).and_then(|_|f.sync_all());drop(f);
        let result=written.and_then(|_|if unsafe{MoveFileW(to_wide(&tmp).as_ptr(),to_wide(&target).as_ptr())}!=0{Ok(())}else{Err(io::Error::last_os_error())});
        if result.is_err(){let _=fs::remove_file(&tmp);}result?;return Ok(target);
    }Err(invalid())
}
#[cfg(test)]
mod tests{
    use super::*;use std::io::Read;
    #[test]fn exact_v195_zip_receipt_and_missing_values(){
        let raw=json!({"ok":true,"service":"SUPRA_AGENT_USAGE_EXPORT_D166","project":PROJECT,"window":{"mode":"today"},"hourly":[{"hour_start":"2026-12-08T00:00:00Z","reads":5,"writes":null}],"summary":{"reads":5}});
        let bytes=build(&serde_json::to_vec(&raw).unwrap(),Mode::Today,1800000000000).unwrap();
        let mut z=zip::ZipArchive::new(Cursor::new(bytes)).unwrap();assert_eq!(z.len(),13);
        let mut checks=String::new();z.by_name("checksums.sha256").unwrap().read_to_string(&mut checks).unwrap();
        assert_eq!(checks.lines().count(),12);
        for line in checks.lines(){let (digest,name)=line.split_once("  ").unwrap();let mut data=vec![];z.by_name(name).unwrap().read_to_end(&mut data).unwrap();assert_eq!(digest,format!("{:x}",Sha256::digest(&data)));}
        let mut csv=String::new();z.by_name("usage_hourly.csv").unwrap().read_to_string(&mut csv).unwrap();assert!(csv.contains("\"5\",\"\""));
        assert!(build(&serde_json::to_vec(&raw).unwrap(),Mode::Shift,1800000000000).is_err());
        let mut bad=raw;bad["metrics"]=json!({"id_token":"fixture"});assert!(build(&serde_json::to_vec(&bad).unwrap(),Mode::Today,1800000000000).is_err());
    }
}

#[cfg(test)]
#[test]
fn e505_all_three_explicit_export_modes(){
    for mode in [Mode::Today,Mode::Rolling,Mode::Shift]{
        let raw=json!({"ok":true,"service":"SUPRA_AGENT_USAGE_EXPORT_D166","project":PROJECT,"window":{"mode":mode.wire()},"hourly":[],"summary":{}});
        let bytes=build(&serde_json::to_vec(&raw).unwrap(),mode,1800000000000).unwrap();
        let z=zip::ZipArchive::new(Cursor::new(bytes)).unwrap();assert_eq!(z.len(),13);
    }
}
