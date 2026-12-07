//! Read-only v195 D173 VPS Usage snapshot: no extra provider resources.
//! Provider totals and local estimates are distinct. Unavailable never means zero.
use serde_json::Value;
#[derive(Clone,Copy,Debug,PartialEq,Eq,Hash)]
pub enum Window{Day,Week,Month,Cycle}
impl Window{
    pub const ALL:[Self;4]=[Self::Day,Self::Week,Self::Month,Self::Cycle];
    pub fn path(self)->&'static str{match self{
        Self::Day=>"/api/agent/vps-usage?window=24h",Self::Week=>"/api/agent/vps-usage?window=7d",
        Self::Month=>"/api/agent/vps-usage?window=30d",Self::Cycle=>"/api/agent/vps-usage?window=cycle"}}
    pub fn name(self)->&'static str{match self{Self::Day=>"24 giờ",Self::Week=>"7 ngày",Self::Month=>"30 ngày",Self::Cycle=>"Kỳ billing"}}
}
pub fn allowed(login:&str,app_id:&str)->bool{!app_id.is_empty()&&crate::auth::privileged_login(login).is_some()}
pub fn sync_allowed(ms:i64)->bool{ms>0&&((ms.div_euclid(60_000)+7*60).rem_euclid(1440))>=360}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Snapshot{pub collected:String,pub rows:Vec<[String;6]>}
fn text(v:&Value,k:&str,cap:usize)->Option<String>{
    let s=v.get(k)?.as_str()?;
    if s.is_empty()||s.chars().count()>cap||s.chars().any(char::is_control){return None;}
    Some(s.into())
}
fn num(v:&Value)->Option<String>{
    let n=v.as_f64().or_else(||v.as_str()?.parse::<f64>().ok())?;
    if !n.is_finite()||n<0.0{return None;}
    Some(if n.fract()==0.0{format!("{n:.0}")}else{format!("{n:.4}")})
}
pub fn parse(body:&[u8])->Option<Snapshot>{
    if body.len()>12*1024*1024{return None;}
    let root:Value=serde_json::from_slice(body).ok()?;
    if root.get("schema")?.as_str()? !="D173_VPS_USAGE_V1"{return None;}
    let collected=text(&root,"collected_at",64)?;
    let items=root.get("items")?.as_array()?;
    if items.is_empty()||items.len()>256{return None;}
    let mut ids=std::collections::HashSet::new();
    let mut rows=Vec::with_capacity(items.len());
    for item in items{
        let id=text(item,"id",96)?;
        if !id.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_')||!ids.insert(id){return None;}
        let label=text(item,"label",200)?;
        let provider=text(item,"provider",80).unwrap_or_else(||"N/A".into());
        let scope=text(item,"scope",96).unwrap_or_else(||"N/A".into());
        let scope=if scope=="CF_ACCOUNT_SHARED"{"Cloudflare · TK chung".into()}else{scope};
        let status=text(item,"status",96)?;
        let value=if matches!(status.as_str(),"OK"|"BILLING_PERIOD"){
            item.get("total").and_then(num).map(|n|{
                let unit=text(item,"unit",48).unwrap_or_default();
                if unit.is_empty(){n}else{format!("{n} {unit}")}
            }).unwrap_or_else(||"N/A".into())
        }else{"N/A".into()};
        let at=text(item,"latest_at",64).unwrap_or_else(||"Chưa có mẫu".into());
        rows.push([label,provider,scope,value,status,at]);
    }
    Some(Snapshot{collected,rows})
}
#[cfg(test)]
mod tests{
    use super::*;
    use serde_json::json;
    #[test]fn usage_access_and_vietnam_pause(){
        assert!(allowed("tamnv2","synthetic"));assert!(allowed("ADMIN","synthetic"));
        assert!(allowed("vps","synthetic"));assert!(!allowed("picker","synthetic"));assert!(!allowed("admin",""));
        let at=|s|crate::ha_wire::utc_ms(s).unwrap();
        assert!(!sync_allowed(at("2026-12-06T17:00:00Z")));
        assert!(!sync_allowed(at("2026-12-06T22:59:59Z")));
        assert!(sync_allowed(at("2026-12-06T23:00:00Z")));
    }
    #[test]fn exact_schema_missing_and_real_zero_are_distinct(){
        let mut v=json!({"schema":"D173_VPS_USAGE_V1","collected_at":"2026-12-07T00:00:00Z","items":[
            {"id":"firestore_reads","label":"Reads","provider":"Firestore","scope":"PROJECT","status":"OK","total":0,"unit":"count"},
            {"id":"cf_requests","label":"Requests","scope":"CF_ACCOUNT_SHARED","status":"NO_DATA","total":42},
            {"id":"firestore_writes","label":"Writes","status":"OK","total":null}
        ]});
        let snap=parse(&serde_json::to_vec(&v).unwrap()).unwrap();
        assert_eq!(snap.rows[0][3],"0 count");assert_eq!(snap.rows[1][3],"N/A");assert_eq!(snap.rows[2][3],"N/A");
        assert_eq!(snap.rows[1][2],"Cloudflare · TK chung");
        v["items"][2]["id"]=json!("firestore_reads");assert!(parse(&serde_json::to_vec(&v).unwrap()).is_none());
        v["schema"]=json!("wrong");assert!(parse(&serde_json::to_vec(&v).unwrap()).is_none());
    }
}
