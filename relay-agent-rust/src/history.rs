//! v195 D160 local history, only in the isolated v2 data root.
use crate::{confirm_wire::{Pending,Outcome},shared_schedule};
use serde_json::{json,Value};
use std::{collections::BTreeMap,fs::{self,File,OpenOptions},io::{self,BufRead,BufReader,Write},path::PathBuf};
const FIELDS:[(&str,&str);15]=[
("request_id","r"),("sent_at_ms","t"),("user_id","u"),("employee_code","e"),("display_name","n"),
("contractor_name","c"),("input_text","i"),("result","s"),("full_picklist","p"),("operation_ms","m"),
("wrong_count","w"),("lock_level","l"),("lock_minutes","q"),("locked_until_ms","z"),("processing_agent_user","a")];
fn result_text(s:&str)->&str{match s{
    "CONFIRMED"=>"Đã xác nhận","NOT_FOUND"=>"Không tìm thấy PickList",
    "AMBIGUOUS_PICKLIST"=>"Trùng nhiều PickList","PICKER_LOCKED"=>"Picker đang bị khóa",
    "WMS_SESSION_REQUIRED"=>"Web Agent chưa sẵn sàng","SESSION_EXPIRED"=>"Phiên Web Supra đã hết hạn",
    "WMS_DATA_UNAVAILABLE"=>"Dữ liệu Supra chưa sẵn sàng","LOOKUP_ERROR"=>"Lỗi đọc dữ liệu Web Supra",
    "TRANSPORT_FAIL"=>"Kết nối Supra đang gián đoạn","FORBIDDEN"=>"Supra từ chối quyền xác nhận",
    "CONFIRM_CONFLICT"=>"Checkbox/trạng thái chưa sẵn sàng","CONFIRM_REJECTED"=>"Supra từ chối xác nhận",
    "CONFIRM_IN_PROGRESS_OR_UNCERTAIN"=>"Chưa xác định kết quả","REQUEST_EXPIRED"=>"Quá thời gian xử lý",
    x if x.trim().is_empty()=>"Lỗi chưa xác định",x=>x}}
fn invalid()->io::Error{io::Error::new(io::ErrorKind::InvalidData,"HISTORY_INVALID")}
fn id(v:&Value)->Option<&str>{v.get("request_id")?.as_str().filter(|s|!s.trim().is_empty())}
const MAX_COMPACT:usize=420_000;
fn number(v:&Value)->i64{v.as_i64().or_else(||v.as_str()?.parse().ok()).unwrap_or(0).max(0)}
fn string(v:&Value)->&str{v.as_str().unwrap_or("")}
fn compact_rows(raw:&str)->io::Result<BTreeMap<String,Value>>{
    if raw.trim().is_empty(){return Ok(BTreeMap::new());}
    if raw.len()>MAX_COMPACT{return Err(invalid());}
    let value:Value=serde_json::from_str(raw).map_err(|_|invalid())?;
    let mut rows=BTreeMap::new();
    for v in value.as_array().ok_or_else(invalid)?{
        let key=string(&v["r"]);
        if key.trim().is_empty()||key.len()>256{continue;}
        let row=Value::Object(FIELDS.iter().map(|(full,short)|{
            let value=if matches!(*short,"t"|"m"|"w"|"l"|"q"|"z"){json!(number(&v[*short]))}else{json!(string(&v[*short]))};
            (full.to_string(),value)
        }).collect());
        insert_row(&mut rows,key.to_owned(),row);
    }
    Ok(rows)
}
fn insert_row(rows:&mut BTreeMap<String,Value>,key:String,row:Value)->bool{
    if rows.get(&key).is_some_and(|old|old==&row||
        (string(&old["result"])!="Đang xử lý"&&(string(&row["result"])=="Đang xử lý"||
         number(&old["operation_ms"])>number(&row["operation_ms"])))){return false;}
    rows.insert(key,row);true
}
fn compact(rows:&BTreeMap<String,Value>)->String{
    let mut rows=rows.values().collect::<Vec<_>>();
    rows.sort_by_key(|r|number(&r["sent_at_ms"]));
    let mut rows=rows.into_iter().map(|r|Value::Object(FIELDS.iter().map(|(full,short)|
        (short.to_string(),r.get(*full).cloned().unwrap_or(Value::Null))).collect())).collect::<Vec<_>>();
    loop{let raw=serde_json::to_string(&rows).unwrap_or_else(|_|"[]".into());
        if raw.len()<=MAX_COMPACT{return raw;}
        if rows.len()<=1{return "[]".into();}
        let n=50.min(rows.len()-1);rows.drain(..n);
    }
}
pub(crate) fn merge_compact(shared:&str,local:&str)->io::Result<String>{
    let mut rows=compact_rows(shared)?;
    for (key,row) in compact_rows(local)?{insert_row(&mut rows,key,row);}
    Ok(compact(&rows))
}
#[derive(Debug,Clone,PartialEq,Eq,Default)]
pub struct HistoryView{pub day:String,pub keys:Vec<String>,pub rows:Vec<[String;11]>}
fn vn_time(ms:i64)->String{
    if ms<=0{return "--".into();}
    let seconds=(ms/1000+7*3600).rem_euclid(86400);
    format!("{:02}:{:02}:{:02}",seconds/3600,seconds/60%60,seconds%60)
}
// D161HistoryValues uses vi-VN N0 (period thousands separators), without locale-dependent allocation or I/O.
fn operation_text(ms:i64)->String{
    if ms<=0{return String::new();}
    let digits=ms.to_string();
    let mut out=String::with_capacity(digits.len()+digits.len()/3+3);
    for (i,c) in digits.bytes().enumerate(){
        if i>0&&(digits.len()-i)%3==0{out.push('.');}
        out.push(char::from(c));
    }
    out.push_str(" ms");out
}
fn view_row(row:&Value,now:i64)->[String;11]{
    let user=string(&row["employee_code"]);
    let level=number(&row["lock_level"]);let minutes=number(&row["lock_minutes"]);let until=number(&row["locked_until_ms"]);
    let lock=if level==0{String::new()}else if until>now{format!("L{level} · {minutes}p · đến {}",vn_time(until))}
        else if minutes>0{format!("L{level} · {minutes}p")}else{format!("L{level}")};
    let wrong=number(&row["wrong_count"]);let operation=number(&row["operation_ms"]);
    [vn_time(number(&row["sent_at_ms"])),if user.trim().is_empty(){string(&row["user_id"]).into()}else{user.into()},
        string(&row["display_name"]).into(),string(&row["contractor_name"]).into(),string(&row["input_text"]).into(),
        string(&row["result"]).into(),string(&row["full_picklist"]).into(),
        if wrong>0{wrong.to_string()}else{String::new()},lock,
        operation_text(operation),string(&row["processing_agent_user"]).into()]
}
pub struct History{dir:PathBuf,day:String,rows:BTreeMap<String,Value>,invalid:usize,revision:u64}
impl History{
    pub fn new(data:PathBuf)->Self{Self{dir:data.join("picker-history"),day:String::new(),rows:BTreeMap::new(),invalid:0,revision:0}}
    fn path(&self,day:&str)->PathBuf{self.dir.join(format!("picker-history-{day}.jsonl"))}
    pub fn load_day(&mut self,now:i64)->io::Result<()>{
        let day=shared_schedule::key(now).ok_or_else(invalid)?;
        if self.day==day{return Ok(());}
        let mut rows=BTreeMap::new();let mut bad=0;
        match File::open(self.path(&day)){
            Ok(file)=>for line in BufReader::new(file).lines(){
                let line=line?;let line=line.trim_start_matches('\u{feff}').trim();
                if line.is_empty(){continue;}
                let Ok(row)=serde_json::from_str::<Value>(line)else{bad+=1;continue;};
                let Some(key)=id(&row).map(str::to_owned)else{bad+=1;continue;};
                rows.insert(key,row);
            },
            Err(e) if e.kind()==io::ErrorKind::NotFound=>{},
            Err(e)=>return Err(e),
        }
        self.rows=rows;self.day=day;self.invalid=bad;self.revision=self.revision.saturating_add(1);
        self.cleanup_old_days();Ok(())
    }
    fn cleanup_old_days(&self){
        // v195 keeps current business day only. Never follow a redirected
        // directory, symlink, unrelated filename or delete a future date.
        let Ok(meta)=fs::symlink_metadata(&self.dir)else{return;};
        if !meta.is_dir()||meta.file_type().is_symlink(){return;}
        #[cfg(windows)]{use std::os::windows::fs::MetadataExt;if meta.file_attributes()&0x400!=0{return;}}
        let Ok(entries)=fs::read_dir(&self.dir)else{return;};
        for entry in entries.flatten(){
            let name=entry.file_name();let Some(name)=name.to_str()else{continue;};
            let Some(day)=name.strip_prefix("picker-history-").and_then(|s|s.strip_suffix(".jsonl"))else{continue;};
            if day.len()!=8||!day.bytes().all(|b|b.is_ascii_digit())||day>=self.day.as_str(){continue;}
            let Ok(m)=fs::symlink_metadata(entry.path())else{continue;};if !m.is_file()||m.file_type().is_symlink(){continue;}
            #[cfg(windows)]{use std::os::windows::fs::MetadataExt;if m.file_attributes()&0x400!=0{continue;}}
            let _=fs::remove_file(entry.path());
        }
    }
    fn append(&self,row:&Value)->io::Result<()>{
        fs::create_dir_all(&self.dir)?;
        let mut file=OpenOptions::new().create(true).append(true).open(self.path(&self.day))?;
        let mut raw=serde_json::to_vec(row).map_err(|_|invalid())?;raw.push(b'\n');file.write_all(&raw)?;file.flush()
    }
    pub fn record_pending(&mut self,now:i64,agent:&str,w:&crate::confirm_wire::Work)->io::Result<()>{
        self.record_pending_with_contractor(now,agent,w,"")
    }
    pub(crate) fn record_pending_with_contractor(&mut self,now:i64,agent:&str,w:&crate::confirm_wire::Work,contractor:&str)->io::Result<()>{
        self.load_day(now)?;
        if w.id.trim().is_empty()||agent.trim().is_empty(){return Err(invalid());}
        if self.rows.contains_key(&w.id){return Ok(());}
        let row=json!({"request_id":w.id,"sent_at_ms":if w.client_sent_ms>0{w.client_sent_ms}else{w.created_ms},
            "user_id":w.picker_user_id,"employee_code":w.employee_code,"display_name":w.display_name,
            "contractor_name":contractor,"input_text":w.suffix,"result":"Đang xử lý","full_picklist":"","operation_ms":0,
            "wrong_count":0,"lock_level":0,"lock_minutes":0,"locked_until_ms":0,"processing_agent_user":agent});
        self.append(&row)?;self.rows.insert(w.id.clone(),row);self.revision=self.revision.saturating_add(1);Ok(())
    }
    pub fn invalid_records(&self)->usize{self.invalid}
    pub fn record_ack(&mut self,now:i64,agent:&str,doc:&Pending,o:&Outcome)->io::Result<()>{
        let Some(w)=doc.work()else{return Ok(());};
        if !o.should_ack||agent.trim().is_empty(){return Err(invalid());}
        self.load_day(now)?;
        let contractor=if o.contractor.trim().is_empty(){self.rows.get(&w.id).map(|row|string(&row["contractor_name"])).unwrap_or("")}else{&o.contractor};
        let row=json!({"request_id":w.id,"sent_at_ms":if w.client_sent_ms>0{w.client_sent_ms}else{w.created_ms},
        "user_id":w.picker_user_id,"employee_code":w.employee_code,"display_name":w.display_name,
        "contractor_name":contractor,"input_text":w.suffix,"result":result_text(&o.result),"full_picklist":o.resolved_code,
        "operation_ms":o.operation_ms.max(0),"wrong_count":if o.rate.newly_locked{3}else{o.rate.strike_count.max(0)},
        "lock_level":o.rate.lock_level.max(0),"lock_minutes":o.rate.lock_minutes.max(0),
        "locked_until_ms":o.rate.locked_until_ms.max(0),"processing_agent_user":agent});
        if self.rows.get(&w.id)==Some(&row){return Ok(());}
        self.append(&row)?;
        self.rows.insert(w.id.clone(),row);self.revision=self.revision.saturating_add(1);Ok(())
    }
    /// Same current-day merge as v195 D160. Shared observations are not
    /// appended to local durable ACK storage; no disk write on listener replay.
    pub fn merge_shared(&mut self,now:i64,day:&str,raw:&str)->io::Result<()>{
        self.load_day(now)?;
        if self.day!=day{return Ok(());}
        for (key,row) in compact_rows(raw)?{if insert_row(&mut self.rows,key,row){self.revision=self.revision.saturating_add(1);}}
        Ok(())
    }
    pub fn revision(&self)->u64{self.revision}
    pub fn view(&self,now:i64)->HistoryView{
        let mut rows=self.rows.iter().collect::<Vec<_>>();
        rows.sort_by_key(|(_,r)|std::cmp::Reverse(number(&r["sent_at_ms"])));
        let (keys,rows)=rows.into_iter().map(|(key,row)|(key.clone(),view_row(row,now))).unzip();
        HistoryView{day:self.day.clone(),keys,rows}
    }
    pub fn compact_snapshot(&self)->String{compact(&self.rows)}
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn history_duration_uses_vietnamese_grouping(){
        assert_eq!(operation_text(0),"");assert_eq!(operation_text(-1),"");
        assert_eq!(operation_text(999),"999 ms");assert_eq!(operation_text(1000),"1.000 ms");
        assert_eq!(operation_text(1234567),"1.234.567 ms");
        let row=json!({"operation_ms":1234});
        assert_eq!(view_row(&row,0)[9],"1.234 ms");
    }
    #[test]fn history_rollover_at_exact_05_vn_rejects_prior_day_snapshot(){
        let base=std::env::temp_dir().join(format!("rust-history-boundary-{}",std::process::id()));
        let _=fs::remove_dir_all(&base);
        let boundary=(1_800_000_000_000i64/86_400_000)*86_400_000+22*3_600_000;
        let prior=shared_schedule::key(boundary-1).unwrap();
        let next=shared_schedule::key(boundary).unwrap();
        assert_ne!(prior,next);
        let mut h=History::new(base.clone());
        h.load_day(boundary-1).unwrap();
        h.merge_shared(boundary-1,&prior,r#"[{"r":"prior","s":"Đã xác nhận"}]"#).unwrap();
        assert_eq!(h.view(boundary-1).rows.len(),1);
        h.merge_shared(boundary,&prior,r#"[{"r":"stale","s":"Đã xác nhận"}]"#).unwrap();
        assert_eq!(h.view(boundary).day,next);
        assert!(h.view(boundary).rows.is_empty());
        h.merge_shared(boundary,&next,r#"[{"r":"new","s":"Đã xác nhận"}]"#).unwrap();
        assert_eq!(h.view(boundary).rows.len(),1);
    }
    #[test]fn view_order_and_duplicate_merge_revision(){
        let now=1_800_000_000_000;
        let day=shared_schedule::key(now).unwrap();
        let mut history=History::new(PathBuf::new());history.day=day.clone();
        let data=r#"[{"r":"a","t":1000,"u":"user-a","m":500,"s":"Đã xác nhận"},{"r":"b","t":2000,"e":"employee-b","m":100,"w":2,"l":1,"q":5,"s":"Lỗi"}]"#;
        history.merge_shared(now,&day,data).unwrap();
        let revision=history.revision();assert_eq!(revision,2);
        history.merge_shared(now,&day,data).unwrap();assert_eq!(history.revision(),revision);
        let view=history.view(now);assert_eq!(view.day,day);assert_eq!(view.keys,vec!["b".to_owned(),"a".to_owned()]);
        assert_eq!(view.rows[0][1],"employee-b");assert_eq!(view.rows[0][7],"2");
        assert_eq!(view.rows[0][8],"L1 · 5p");assert_eq!(view.rows[1][0],"07:00:01");
        assert_eq!(view.rows[1][9],"500 ms");
    }
    #[test]fn pending_history_survives_restart_and_only_older_owned_days_are_pruned(){
        let base=std::env::temp_dir().join(format!("rust-history-pending-{}",std::process::id()));
        let _=fs::remove_dir_all(&base);let now=1800000000000;let mut h=History::new(base.clone());h.load_day(now).unwrap();
        fs::create_dir_all(&h.dir).unwrap();fs::write(h.path("20000101"),b"old").unwrap();fs::write(h.dir.join("unrelated.jsonl"),b"keep").unwrap();
        let w=crate::confirm_wire::Work{id:"fixture".into(),suffix:"123".into(),picker_uid:"uid".into(),picker_user_id:"user".into(),employee_code:"E".into(),display_name:"Fixture".into(),session_generation:1,client_sent_ms:now,created_ms:now,recovery_protocol:0};
        h.record_pending_with_contractor(now,"agent",&w,"Fixture contractor").unwrap();let revision=h.revision();h.record_pending(now,"agent",&w).unwrap();assert_eq!(h.revision(),revision);
        let mut reopened=History::new(base.clone());reopened.load_day(now).unwrap();assert_eq!(reopened.view(now).rows[0][5],"Đang xử lý");assert_eq!(reopened.view(now).rows[0][3],"Fixture contractor");
        assert!(!h.path("20000101").exists());assert!(h.dir.join("unrelated.jsonl").exists());fs::remove_dir_all(base).unwrap();
    }
    #[test]fn shared_history_rejects_whitespace_only_request_identity(){
        let raw=r#"[{"r":" ","s":"Đang xử lý"},{"r":"valid","s":"Đã xác nhận"}]"#;
        let rows=compact_rows(raw).unwrap();assert_eq!(rows.len(),1);assert!(rows.contains_key("valid"));
    }
    #[test]fn shared_history_merges_request_ids_and_keeps_terminal_detail(){
        let a=r#"[{"r":"a","t":2,"m":500,"s":"Đã xác nhận"},{"r":"b","t":1,"m":1,"s":"Lỗi"}]"#;
        let b=r#"[{"r":"a","t":2,"m":100,"s":"Đang xử lý"},{"r":"c","t":3,"m":2,"s":"Đã xác nhận"}]"#;
        let m=compact_rows(&merge_compact(a,b).unwrap()).unwrap();
        assert_eq!(m.len(),3);assert_eq!(m["a"]["result"],"Đã xác nhận");
        let terminal=r#"[{"r":"zero","t":1,"m":0,"s":"Đã xác nhận","c":"Fixture contractor"}]"#;
        let pending=r#"[{"r":"zero","t":1,"m":0,"s":"Đang xử lý"}]"#;
        let got=compact_rows(&merge_compact(terminal,pending).unwrap()).unwrap();
        assert_eq!(got["zero"]["result"],"Đã xác nhận");assert_eq!(got["zero"]["contractor_name"],"Fixture contractor");
    }
}
