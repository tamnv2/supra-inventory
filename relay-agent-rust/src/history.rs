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
        if key.is_empty()||key.len()>256{continue;}
        let row=Value::Object(FIELDS.iter().map(|(full,short)|{
            let value=if matches!(*short,"t"|"m"|"w"|"l"|"q"|"z"){json!(number(&v[*short]))}else{json!(string(&v[*short]))};
            (full.to_string(),value)
        }).collect());
        insert_row(&mut rows,key.to_owned(),row);
    }
    Ok(rows)
}
fn insert_row(rows:&mut BTreeMap<String,Value>,key:String,row:Value){
    if rows.get(&key).is_some_and(|old|number(&old["operation_ms"])>number(&row["operation_ms"])&&string(&old["result"])!="Đang xử lý"){return;}
    rows.insert(key,row);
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
pub struct History{dir:PathBuf,day:String,rows:BTreeMap<String,Value>,invalid:usize}
impl History{
    pub fn new(data:PathBuf)->Self{Self{dir:data.join("picker-history"),day:String::new(),rows:BTreeMap::new(),invalid:0}}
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
        self.rows=rows;self.day=day;self.invalid=bad;Ok(())
    }
    pub fn invalid_records(&self)->usize{self.invalid}
    pub fn record_ack(&mut self,now:i64,agent:&str,doc:&Pending,o:&Outcome)->io::Result<()>{
        let Some(w)=doc.work()else{return Ok(());};
        if !o.should_ack||agent.trim().is_empty(){return Err(invalid());}
        self.load_day(now)?;
        let row=json!({"request_id":w.id,"sent_at_ms":if w.client_sent_ms>0{w.client_sent_ms}else{w.created_ms},
        "user_id":w.picker_user_id,"employee_code":w.employee_code,"display_name":w.display_name,
        "contractor_name":o.contractor,"input_text":w.suffix,"result":result_text(&o.result),"full_picklist":o.resolved_code,
        "operation_ms":o.operation_ms.max(0),"wrong_count":if o.rate.newly_locked{3}else{o.rate.strike_count.max(0)},
        "lock_level":o.rate.lock_level.max(0),"lock_minutes":o.rate.lock_minutes.max(0),
        "locked_until_ms":o.rate.locked_until_ms.max(0),"processing_agent_user":agent});
        if self.rows.get(&w.id)==Some(&row){return Ok(());}
        fs::create_dir_all(&self.dir)?;
        let mut file=OpenOptions::new().create(true).append(true).open(self.path(&self.day))?;
        let mut raw=serde_json::to_vec(&row).map_err(|_|invalid())?;raw.push(b'\n');
        file.write_all(&raw)?;file.flush()?;
        self.rows.insert(w.id.clone(),row);Ok(())
    }
    /// Same current-day merge as v195 D160. Shared observations are not
    /// appended to local durable ACK storage; no disk write on listener replay.
    pub fn merge_shared(&mut self,now:i64,day:&str,raw:&str)->io::Result<()>{
        self.load_day(now)?;
        if self.day!=day{return Ok(());}
        for (key,row) in compact_rows(raw)?{insert_row(&mut self.rows,key,row);}
        Ok(())
    }
    pub fn compact_snapshot(&self)->String{compact(&self.rows)}
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn shared_history_merges_request_ids_and_keeps_terminal_detail(){
        let a=r#"[{"r":"a","t":2,"m":500,"s":"Đã xác nhận"},{"r":"b","t":1,"m":1,"s":"Lỗi"}]"#;
        let b=r#"[{"r":"a","t":2,"m":100,"s":"Đang xử lý"},{"r":"c","t":3,"m":2,"s":"Đã xác nhận"}]"#;
        let m=compact_rows(&merge_compact(a,b).unwrap()).unwrap();
        assert_eq!(m.len(),3);assert_eq!(m["a"]["result"],"Đã xác nhận");
    }
}
