//! v195 D167SkuServiceClient UploadAndPublish transaction orchestration.
//! The adapter must use the registered Worker with authenticated requests;
//! each stage is fenced by the server's opaque in-memory job grant.
//! No local business fallback or WMS credential enters this module.
use crate::sku_workbook::Workbook;
use serde_json::{json,Value};

pub trait Worker {
    fn send(&mut self,operation:&'static str,data:&Value)->Result<Value,Error>;
}
#[derive(Debug,Clone,PartialEq,Eq)]
pub enum Error {
    WorkerTransport, WorkerHttp(u16), WorkerRejected, InvalidWorkbook, InvalidGrant,
    ClaimNotConfirmed, StagingShort, PreviewMissing, PreviewInvalid, ApprovalRequired,
    PublishUncertain, DoneReadbackFailed, ReceiptMissing, FingerprintMismatch,
}
/// No Debug: grant must remain in RAM and never enter logs.
pub struct Job<'a>{
    pub day:&'a str,pub slot:&'a str,pub instance:&'a str,
    pub generation:&'a str,pub grant:&'a str,
}
fn str_field<'a>(v:&'a Value,key:&str)->&'a str{
    v.get(key).and_then(Value::as_str).unwrap_or("")
}
fn number(v:&Value,key:&str)->i64{
    v.get(key).map(|x|x.as_i64().or_else(||x.as_str().and_then(|s|s.parse().ok())).unwrap_or(0)).unwrap_or(0)
}
fn bool_field(v:&Value,key:&str)->Result<bool,Error>{
    match v.get(key){
        None|Some(Value::Null)=>Ok(false),
        Some(Value::Bool(b))=>Ok(*b),
        Some(Value::Number(n))=>n.as_f64().map(|n|n!=0.0).ok_or(Error::PreviewInvalid),
        Some(Value::String(s)) if s.trim().eq_ignore_ascii_case("true")=>Ok(true),
        Some(Value::String(s)) if s.trim().eq_ignore_ascii_case("false")=>Ok(false),
        _=>Err(Error::PreviewInvalid),
    }
}
fn valid_grant(s:&str)->bool{
    s.len()==64 && s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))
}
fn proof(job:&Job<'_>)->Value{
    json!({"day_vn":job.day,"slot":job.slot,"job_grant":job.grant,
        "instance_id":job.instance,"generation":job.generation})
}
fn verify_done(w:&mut impl Worker,job:&Job<'_>,fingerprint:&str)->Result<(),Error>{
    let status=w.send("status",&json!({"day_vn":job.day,"slot":job.slot}))?;
    if str_field(&status,"state")!="DONE"{return Err(Error::DoneReadbackFailed);}
    let receipt=status.get("receipt").ok_or(Error::ReceiptMissing)?;
    if !str_field(receipt,"fingerprint").eq_ignore_ascii_case(fingerprint){
        return Err(Error::FingerprintMismatch);
    }
    Ok(())
}
fn compact(v:&Value,key:&str)->String{
    str_field(v,key).replace(['\r','\n']," ").chars().take(70).collect()
}
fn approval_message(preview:&Value,conflicts:&[Value],abnormal_full:bool)->String{
    let mut lines=Vec::new();
    if abnormal_full{
        lines.push(format!("Bất thường: FULL sẽ ẩn {}/{} SKU đang hoạt động. Xác minh file WMS xuất đầy đủ trước khi đồng ý.",
            number(preview,"hidden"),number(preview,"previous_active")));
    }
    if !conflicts.is_empty(){
        lines.push(format!("Xung đột với chỉnh sửa Web: {} SKU.",conflicts.len()));
        for item in conflicts.iter().take(5).filter(|x|x.is_object()){
            lines.push(format!("{} [{}] {} → {}",compact(item,"sku"),compact(item,"field"),
                compact(item,"current"),compact(item,"incoming")));
        }
        if conflicts.len()>5{lines.push("... và các mục khác.".into());}
    }
    lines.push("Nếu từ chối, trạng thái SKU hiện tại được giữ nguyên.".into());
    lines.join("\n")
}
pub fn upload_and_publish(worker:&mut impl Worker,job:&Job<'_>,workbook:&Workbook,
    mut approve:impl FnMut(&str)->bool)->Result<(),Error>{
    if workbook.items.is_empty()||workbook.items.len()>5000{return Err(Error::InvalidWorkbook);}
    if !valid_grant(job.grant){return Err(Error::InvalidGrant);}
    let p=proof(job);
    let mut claim=p.clone();
    claim["fingerprint"]=json!(workbook.fingerprint);
    claim["source_rows"]=json!(workbook.items.len());
    let claimed=worker.send("claim",&claim)?;
    if str_field(&claimed,"status")=="DONE"{return verify_done(worker,job,&workbook.fingerprint);}
    if str_field(&claimed,"status")!="CLAIMED"{return Err(Error::ClaimNotConfirmed);}
    let mut expected=0usize;
    for chunk in workbook.items.chunks(500){
        let mut body=p.clone();
        body["fingerprint"]=json!(workbook.fingerprint);
        body["expected_count"]=json!(workbook.items.len());
        body["items"]=Value::Array(chunk.iter().map(|x|json!({
            "sku":x.sku,"product_name":x.product_name,"area":x.area,
            "area_verified":x.area_verified,"area_reason":x.area_reason,"base_units":x.base_units
        })).collect());
        expected+=chunk.len();
        let staged=worker.send("stage",&body)?;
        if number(&staged,"staged")<expected as i64{return Err(Error::StagingShort);}
    }
    let preview=worker.send("preview",&p)?;
    if str_field(&preview,"status")!="PREVIEW"{return Err(Error::PreviewMissing);}
    let conflicts=preview.get("conflicts").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    let abnormal=bool_field(&preview,"requires_large_hide_approval")?;
    let approved=if abnormal||!conflicts.is_empty(){
        if !approve(&approval_message(&preview,conflicts,abnormal)){return Err(Error::ApprovalRequired);}
        true
    }else{false};
    let mut publish=p;
    publish["approve_conflicts"]=json!(approved);
    publish["approve_large_hide"]=json!(abnormal&&approved);
    let receipt=worker.send("publish",&publish)?;
    if str_field(&receipt,"status")!="DONE"{return Err(Error::PublishUncertain);}
    verify_done(worker,job,&workbook.fingerprint)
}

#[cfg(test)]
mod tests{
    use super::*;
    use crate::sku_workbook::SkuItem;
    use std::collections::VecDeque;
    const HASH:&str="synthetic-fingerprint";
    struct Fake{replies:VecDeque<Value>,calls:Vec<(&'static str,Value)>}
    impl Worker for Fake{
        fn send(&mut self,op:&'static str,data:&Value)->Result<Value,Error>{
            self.calls.push((op,data.clone()));
            self.replies.pop_front().ok_or(Error::WorkerTransport)
        }
    }
    fn fake(replies:Vec<Value>)->Fake{Fake{replies:replies.into(),calls:vec![]}}
    fn workbook(n:usize)->Workbook{
        Workbook{items:(0..n).map(|i|SkuItem{sku:format!("{i:08}"),product_name:"Synthetic".into(),
            base_units:if i==0{Some("G1".into())}else{None},area:"SHELVING",area_verified:true,
            area_reason:"VERIFIED"}).collect(),fingerprint:HASH.into(),source_rows:n+5,pickable_rows:n}
    }
    fn job()->Job<'static>{Job{day:"2026-12-06",slot:"INITIAL_05",instance:"test-instance",
        generation:"test-generation",grant:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}
    fn done()->Value{json!({"state":"DONE","receipt":{"fingerprint":HASH}})}
    #[test]
    fn exact_chunk_contract_and_durable_readback(){
        let mut f=fake(vec![json!({"status":"CLAIMED"}),json!({"staged":500}),json!({"staged":501}),
            json!({"status":"PREVIEW"}),json!({"status":"DONE"}),done()]);
        assert_eq!(upload_and_publish(&mut f,&job(),&workbook(501),|_|panic!("unexpected approval")),Ok(()));
        assert_eq!(f.calls.iter().map(|x|x.0).collect::<Vec<_>>(),vec!["claim","stage","stage","preview","publish","status"]);
        assert_eq!(f.calls[0].1["source_rows"],501);
        assert_eq!(f.calls[1].1["items"].as_array().unwrap().len(),500);
        assert_eq!(f.calls[2].1["items"].as_array().unwrap().len(),1);
        assert_eq!(f.calls[1].1["items"][0]["base_units"],"G1");
        assert!(f.calls[1].1["items"][1]["base_units"].is_null());
        assert_eq!(f.calls[4].1["approve_conflicts"],false);
        assert_eq!(f.calls[4].1["approve_large_hide"],false);
        assert!(f.calls[5].1.get("job_grant").is_none());
    }
    #[test]
    fn already_done_requires_fingerprint_and_never_restages(){
        let mut f=fake(vec![json!({"status":"DONE"}),json!({"state":"DONE","receipt":{"fingerprint":"other"}})]);
        assert_eq!(upload_and_publish(&mut f,&job(),&workbook(1),|_|false),Err(Error::FingerprintMismatch));
        assert_eq!(f.calls.len(),2);
    }
    #[test]
    fn incomplete_stage_blocks_preview_and_publish(){
        let mut f=fake(vec![json!({"status":"CLAIMED"}),json!({"staged":0})]);
        assert_eq!(upload_and_publish(&mut f,&job(),&workbook(1),|_|true),Err(Error::StagingShort));
        assert_eq!(f.calls.len(),2);
    }
    #[test]
    fn owner_approval_and_large_hide_gate(){
        let preview=json!({"status":"PREVIEW","requires_large_hide_approval":true,"hidden":9,
            "previous_active":10,"conflicts":[{"sku":"synthetic","field":"name","current":"old","incoming":"new"}]});
        let mut f=fake(vec![json!({"status":"CLAIMED"}),json!({"staged":1}),preview.clone()]);
        assert_eq!(upload_and_publish(&mut f,&job(),&workbook(1),|msg|{
            assert!(msg.contains("9/10"));assert!(msg.contains("old → new"));false
        }),Err(Error::ApprovalRequired));
        assert_eq!(f.calls.len(),3);
        let mut f=fake(vec![json!({"status":"CLAIMED"}),json!({"staged":1}),preview,json!({"status":"DONE"}),done()]);
        assert_eq!(upload_and_publish(&mut f,&job(),&workbook(1),|_|true),Ok(()));
        assert_eq!(f.calls[3].1["approve_conflicts"],true);
        assert_eq!(f.calls[3].1["approve_large_hide"],true);
    }
    #[test]
    fn malformed_large_hide_flag_never_publishes(){
        let mut f=fake(vec![json!({"status":"CLAIMED"}),json!({"staged":1}),
            json!({"status":"PREVIEW","requires_large_hide_approval":"invalid"})]);
        assert_eq!(upload_and_publish(&mut f,&job(),&workbook(1),|_|true),Err(Error::PreviewInvalid));
        assert_eq!(f.calls.len(),3);
    }
    #[test]
    fn no_false_success_on_uncertain_publish(){
        let mut f=fake(vec![json!({"status":"CLAIMED"}),json!({"staged":1}),json!({"status":"PREVIEW"}),json!({"status":"PENDING"})]);
        assert_eq!(upload_and_publish(&mut f,&job(),&workbook(1),|_|false),Err(Error::PublishUncertain));
        assert_eq!(f.calls.len(),4);
    }
}
