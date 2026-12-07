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
pub struct Snapshot{pub collected:String,pub rows:Vec<[String;6]>,ids:Vec<String>,day:std::collections::BTreeMap<String,[String;4]>}
impl Snapshot{
    pub fn display_rows(&self,day:Option<&Self>)->Vec<[String;10]>{
        self.rows.iter().zip(&self.ids).map(|(row,id)|{
            let metrics=day.and_then(|d|d.day.get(id));
            std::array::from_fn(|i|if i<6{row[i].clone()}else{
                metrics.map(|m|m[i-6].clone()).unwrap_or_else(||"N/A".into())
            })
        }).collect()
    }
}
const HOUR:i64=3_600_000;
const DAY:i64=24*HOUR;
/// Check cycle freshness only after a successful 24h read, not another timer.
#[derive(Default)]
pub struct CycleRefresh{last_success:Option<i64>,last_attempt_slot:Option<i64>}
impl CycleRefresh{
    pub fn due(&self,now:i64)->bool{
        now>0&&self.last_attempt_slot!=Some(now.div_euclid(300_000))&&
            self.last_success.is_none_or(|s|now>=s&&now-s>=DAY)
    }
    pub fn started(&mut self,now:i64){self.last_attempt_slot=Some(now.div_euclid(300_000));}
    pub fn succeeded(&mut self,now:i64){if now>0{self.last_success=Some(now);}}
}
fn numeric(v:&Value)->Option<f64>{
    let n=v.as_f64().or_else(||v.as_str()?.parse::<f64>().ok())?;
    (n.is_finite()&&n>=0.0).then_some(n)
}
fn gauge(id:&str)->bool{
    matches!(id,"firestore_connections"|"firestore_listeners"|"firestore_storage"|
        "cloud_run_instances"|"rtdb_connections"|"rtdb_monthly_sent"|
        "rtdb_monthly_sent_limit"|"rtdb_storage_bytes"|"cf_d1_storage")
}
fn daily_target(id:&str)->Option<f64>{
    // Existing v195 planning limits. CF is shared-account usage, not an
    // attributable Inventory numerator or a provider-enforced hard limit.
    Some(match id{
        "firestore_reads"=>50_000.0,"firestore_writes"|"firestore_deletes"=>20_000.0,
        "cf_emails_sent"=>3_000.0,"cf_d1_storage"=>5_368_709_120.0*0.5,
        "cf_do_requests"=>1_000_000.0/60.0,"cf_do_duration"=>400_000.0/60.0,
        "cf_do_rows_read"|"cf_d1_rows_read"=>25_000_000_000.0/60.0,
        "cf_do_rows_written"=>50_000_000.0/60.0,"cf_worker_requests"=>10_000_000.0/60.0,
        "cf_worker_cpu"=>30_000_000_000.0/60.0,"cf_do_sql_storage"=>5.0/60.0,
        _=>return None,
    })
}
fn amount(n:f64,unit:&str)->String{
    if unit=="microseconds"{format!("{:.0} ms",n/1000.0)}
    else if unit=="bytes"&&n>=1_073_741_824.0{format!("{:.0} GB",n/1_073_741_824.0)}
    else if unit=="bytes"&&n>=1_048_576.0{format!("{:.0} MB",n/1_048_576.0)}
    else if unit.is_empty(){format!("{n:.4}").trim_end_matches('0').trim_end_matches('.').into()}
    else{format!("{} {unit}",format!("{n:.4}").trim_end_matches('0').trim_end_matches('.'))}
}
fn severity(p:f64)->&'static str{
    if p>=100.0{"VƯỢT TARGET"}else if p>=95.0{"KHẨN CẤP"}else if p>=85.0{"CAO"}
    else if p>=70.0{"THEO DÕI"}else{"OK"}
}
/// v195 D173ApprovedShiftForecast: midnight baseload is counted once;
/// project only active 06:00–24:00 VN from adequate real source buckets.
fn day_metrics(item:&Value,id:&str,now:i64)->Option<[String;4]>{
    if item.get("status")?.as_str()? != "OK"||now<=0{return None;}
    let points=item.get("points")?.as_array()?;
    let local=now.checked_add(7*HOUR)?;
    let midnight=local.div_euclid(DAY)*DAY-7*HOUR;
    let start=midnight+6*HOUR;
    let end=midnight+DAY;
    let mut observed=std::collections::BTreeMap::new();
    for p in points{
        let Some(t)=p.get("at").and_then(Value::as_str).and_then(crate::ha_wire::utc_ms)else{continue;};
        if t<midnight||t>now{continue;}
        let n=p.get("value").and_then(numeric)?;
        if observed.insert(t,n).is_some(){return None;}
    }
    if observed.is_empty(){return None;}
    let total=if gauge(id){*observed.last_key_value()?.1}else{observed.values().sum::<f64>()};
    if !total.is_finite(){return None;}
    let unit=text(item,"unit",48).unwrap_or_default();
    let today=amount(total,&unit);
    let Some(limit)=daily_target(id)else{return Some([today,"N/A".into(),"N/A".into(),"N/A".into()]);};
    let percent=total*100.0/limit;
    if !percent.is_finite(){return None;}
    let scope=item.get("scope").and_then(Value::as_str)==Some("CF_ACCOUNT_SHARED");
    let target=if scope{format!("{} (quy hoạch TK chung)",amount(limit,&unit))}else{amount(limit,&unit)};
    let projection=if gauge(id)||now-start<HOUR{None}else{
        let active=observed.range(start..=now).collect::<Vec<_>>();
        if active.len()<12{None}else{
            let first=*active.first()?.0;let last=*active.last()?.0;
            if last-first<40*60_000||now-last>90*60_000||
                active.windows(2).any(|v|*v[1].0-*v[0].0>90*60_000){None}
            else{
                let shift=active.iter().map(|(_,n)|**n).sum::<f64>();
                let forecast=total+shift*(end-now).max(0)as f64/(now-start)as f64;
                (forecast.is_finite()&&(forecast*100.0/limit).is_finite()).then_some(forecast)
            }
        }
    };
    let risk=severity(projection.map_or(percent,|v|percent.max(v*100.0/limit)));
    let forecast=projection.map(|v|format!("{} ({:.1}%) · {}",amount(v,&unit),v*100.0/limit,risk))
        .unwrap_or_else(||format!("N/A · {risk}"));
    Some([today,target,format!("{percent:.1}%"),forecast])
}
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
pub fn parse(body:&[u8])->Option<Snapshot>{parse_at(body,crate::usage_guard::now_ms())}
fn parse_at(body:&[u8],now:i64)->Option<Snapshot>{
    if body.len()>12*1024*1024{return None;}
    let root:Value=serde_json::from_slice(body).ok()?;
    if root.get("schema")?.as_str()? !="D173_VPS_USAGE_V1"{return None;}
    let collected=text(&root,"collected_at",64)?;
    let items=root.get("items")?.as_array()?;
    if items.is_empty()||items.len()>256{return None;}
    let mut ids=std::collections::HashSet::new();
    let mut rows=Vec::with_capacity(items.len());
    let mut row_ids=Vec::with_capacity(items.len());let mut day=std::collections::BTreeMap::new();
    for item in items{
        let id=text(item,"id",96)?;
        if !id.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_')||!ids.insert(id.clone()){return None;}
        if let Some(metrics)=day_metrics(item,&id,now){day.insert(id.clone(),metrics);}
        row_ids.push(id);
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
    Some(Snapshot{collected,rows,ids:row_ids,day})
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
    #[test]fn real_shift_buckets_and_cycle_refresh(){
        let now=crate::ha_wire::utc_ms("2026-12-07T00:00:00Z").unwrap();
        let mut points=vec![json!({"at":"2026-12-06T18:00:00Z","value":100})];
        for m in (0..60).step_by(5){
            points.push(json!({"at":format!("2026-12-06T23:{m:02}:00Z"),"value":10}));
        }
        let mut metric=json!({"id":"firestore_reads","label":"Reads","status":"OK","total":220,"points":points});
        let row=day_metrics(&metric,"firestore_reads",now).unwrap();
        assert_eq!(row[0],"220");
        assert!(row[3].starts_with("2260 (4.5%)"));
        let early=crate::ha_wire::utc_ms("2026-12-06T19:00:00Z").unwrap();
        assert!(day_metrics(&metric,"firestore_reads",early).unwrap()[3].starts_with("N/A"));
        metric["points"].as_array_mut().unwrap().pop();
        assert!(day_metrics(&metric,"firestore_reads",now).unwrap()[3].starts_with("N/A"));
        metric["status"]=json!("NO_DATA");
        assert!(day_metrics(&metric,"firestore_reads",now).is_none());
        let mut cycle=CycleRefresh::default();
        assert!(cycle.due(now));cycle.started(now);assert!(!cycle.due(now));
        assert!(cycle.due(now+300_000));cycle.succeeded(now+300_000);
        assert!(!cycle.due(now+DAY));assert!(cycle.due(now+DAY+300_000));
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
