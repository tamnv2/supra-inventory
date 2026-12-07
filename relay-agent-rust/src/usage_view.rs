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
    fn file(self)->&'static str{match self{Self::Day=>"usage-vps-24h.json",Self::Week=>"usage-vps-7d.json",Self::Month=>"usage-vps-30d.json",Self::Cycle=>"usage-vps-cycle.json"}}
    pub fn name(self)->&'static str{match self{Self::Day=>"24 giờ",Self::Week=>"7 ngày",Self::Month=>"30 ngày",Self::Cycle=>"Kỳ billing"}}
}
pub fn allowed(login:&str,app_id:&str)->bool{!app_id.is_empty()&&crate::auth::privileged_login(login).is_some()}
pub fn sync_allowed(ms:i64)->bool{ms>0&&((ms.div_euclid(60_000)+7*60).rem_euclid(1440))>=360}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Snapshot{pub collected:String,pub rows:Vec<[String;6]>,ids:Vec<String>,day:std::collections::BTreeMap<String,[String;4]>,day_key:i64,pub received_ms:i64,cycle:std::collections::BTreeMap<String,[String;3]>,cycle_bounds:Option<(i64,i64)>,cycle_collected:i64}
impl Snapshot{
    pub fn fresh(&self,now:i64)->bool{self.received_ms>0&&now>=self.received_ms&&now-self.received_ms<300_000}
    pub fn display_rows(&self,day:Option<&Self>,cycle:Option<&Self>)->Vec<[String;13]>{
        let now=crate::usage_guard::now_ms();
        self.display_at(day,cycle,now)
    }
    fn display_at(&self,day:Option<&Self>,cycle:Option<&Self>,now:i64)->Vec<[String;13]>{
        let day=day.filter(|s|s.day_key==day_key(now));
        let cycle=cycle.filter(|s|s.cycle_bounds.is_some_and(|(a,b)|now>=a&&now<b)&&
            now>=s.cycle_collected&&now-s.cycle_collected<=36*HOUR&&now.div_euclid(DAY)==s.cycle_collected.div_euclid(DAY));
        self.rows.iter().zip(&self.ids).map(|(row,id)|{
            let metrics=day.and_then(|d|d.day.get(id));
            let billed=cycle.and_then(|c|c.cycle.get(id));
            let local=day.and_then(|d|d.cycle.get(id)).filter(|_|id=="rtdb_monthly_sent");
            std::array::from_fn(|i|if i<6{row[i].clone()}else if i<10{
                metrics.map(|m|m[i-6].clone()).unwrap_or_else(||"N/A".into())
            }else{
                billed.or(local).map(|m|m[i-10].clone()).unwrap_or_else(||{
                    if i==11{month_target(id).map(|n|amount(n,if id=="cf_worker_cpu"{"microseconds"}else if matches!(id.as_str(),"cf_d1_storage"|"rtdb_monthly_sent"){"bytes"}else if id=="cf_do_sql_storage"{"GB-tháng"}else{""})).unwrap_or_else(||"N/A".into())}
                    else{"N/A".into()}
                })
            })
        }).collect()
    }
}
const HOUR:i64=3_600_000;
const DAY:i64=24*HOUR;
fn day_key(now:i64)->i64{now.saturating_add(7*HOUR).div_euclid(DAY)}
fn stamp(s:&str)->Option<i64>{
    if s.len()==10{crate::ha_wire::utc_ms(&format!("{s}T00:00:00Z"))}
    else{crate::ha_wire::utc_ms(s)}
}
fn calendar_days(now:i64)->Option<f64>{
    let s=crate::confirm_wire::utc_stamp(now.checked_add(7*HOUR)?)?;
    let year:u32=s.get(..4)?.parse().ok()?;let month:u32=s.get(5..7)?.parse().ok()?;
    Some(match month{1|3|5|7|8|10|12=>31.0,4|6|9|11=>30.0,2 if year%4==0&&(year%100!=0||year%400==0)=>29.0,2=>28.0,_=>return None})
}
fn cycle_window(items:&[Value])->Option<(i64,i64)>{
    let b=items.iter().find(|v|v["id"].as_str()==Some("cf_do_sql_storage"))?;
    let a=stamp(b["cycle_start"].as_str()?)?;let z=stamp(b["cycle_end"].as_str()?)?;
    if a.rem_euclid(DAY)!=0||z.rem_euclid(DAY)!=0||!(28*DAY..=32*DAY).contains(&z.checked_sub(a)?){return None;}
    Some((a,z))
}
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
fn month_target(id:&str)->Option<f64>{
    // v195 E089/E093 internal planning allocation, not attributable Inventory usage.
    Some(match id{
        "cf_do_requests"=>500_000.0,"cf_do_duration"=>200_000.0,
        "cf_do_rows_read"|"cf_d1_rows_read"=>12_500_000_000.0,
        "cf_do_rows_written"=>25_000_000.0,"cf_worker_requests"=>5_000_000.0,
        "cf_worker_cpu"=>15_000_000_000.0,"cf_do_sql_storage"=>2.5,
        "cf_d1_storage"=>2_684_354_560.0,"cloud_run_requests"=>2_000_000.0,
        "rtdb_monthly_sent"=>10_000_000_000.0,_=>return None,
    })
}
fn daily_target(id:&str,now:i64,cycle_days:Option<f64>)->Option<f64>{
    Some(match id{
        "firestore_reads"=>50_000.0,"firestore_writes"|"firestore_deletes"=>20_000.0,
        "firestore_storage"=>1_073_741_824.0,"rtdb_storage_bytes"=>1_000_000_000.0,
        "rtdb_monthly_sent"|"cf_d1_storage"=>month_target(id)?,
        "cf_emails_sent"=>100.0,"cf_do_sql_storage"=>return None,
        "cloud_run_requests"=>month_target(id)?/calendar_days(now)?,
        _ if id.starts_with("cf_")=>month_target(id)?/cycle_days.or_else(||calendar_days(now))?,
        _=>return None,
    })
}
fn cycle_metric(item:&Value,id:&str,now:i64,bounds:Option<(i64,i64)>)->Option<[String;3]>{
    let target=month_target(id)?;
    let unit=text(item,"unit",48).unwrap_or_default();
    let used=if id=="rtdb_monthly_sent"{
        if item["status"].as_str()!=Some("OK"){return None;}
        let points=item["points"].as_array()?;
        points.iter().filter_map(|p|{
            let at=stamp(p["at"].as_str()?)?;
            (at<=now&&at>=now-DAY).then_some((at,numeric(&p["value"])?))
        }).max_by_key(|(at,_)|*at)?.1
    }else{
        let (begin,end)=bounds?;
        if now<begin||now>=end||!id.starts_with("cf_")||gauge(id)||id=="cf_do_sql_storage"||
            item["status"].as_str()!=Some("OK"){return None;}
        let mut days=std::collections::BTreeMap::new();
        for p in item["points"].as_array()?{
            let Some(at)=p["at"].as_str().and_then(stamp)else{continue;};
            let d=at.div_euclid(DAY);
            if at>now||d<begin.div_euclid(DAY)||d>now.div_euclid(DAY){continue;}
            if days.insert(d,numeric(&p["value"])?).is_some(){return None;}
        }
        let mut total=0.0;
        for d in begin.div_euclid(DAY)..=now.div_euclid(DAY){total+=*days.get(&d)?;}
        total
    };
    if !used.is_finite(){return None;}
    Some([amount(used,&unit),amount(target,&unit),format!("{:.1}% · {}",used*100.0/target,severity(used*100.0/target))])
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
fn day_metrics(item:&Value,id:&str,now:i64,cycle_days:Option<f64>)->Option<[String;4]>{
    if !matches!(item.get("status")?.as_str()?,"OK"|"BILLING_PERIOD")||now<=0{return None;}
    let unit=text(item,"unit",48).unwrap_or_default();
    if id=="cf_emails_sent"||id=="cf_do_sql_storage"{
        let total=numeric(&item["total"])?;
        if id=="cf_do_sql_storage"{return Some([amount(total,&unit),"N/A".into(),"N/A".into(),"N/A".into()]);}
        return Some([amount(total,&unit),"100 / 24 giờ (mục tiêu nội bộ)".into(),format!("{total:.1}%"),"N/A".into()]);
    }
    let points=item.get("points")?.as_array()?;
    let local=now.checked_add(7*HOUR)?;
    let midnight=local.div_euclid(DAY)*DAY-7*HOUR;
    let start=midnight+6*HOUR;
    let end=midnight+DAY;
    let mut observed=std::collections::BTreeMap::new();
    for p in points{
        let Some(t)=p.get("at").and_then(Value::as_str).and_then(crate::ha_wire::utc_ms)else{continue;};
        if t<(if gauge(id){now-DAY}else{midnight})||t>now{continue;}
        let n=p.get("value").and_then(numeric)?;
        if observed.insert(t,n).is_some(){return None;}
    }
    if observed.is_empty(){return None;}
    let total=if gauge(id){*observed.last_key_value()?.1}else{observed.values().sum::<f64>()};
    if !total.is_finite(){return None;}
    let today=amount(total,&unit);
    let Some(limit)=daily_target(id,now,cycle_days)else{return Some([today,"N/A".into(),"N/A".into(),"N/A".into()]);};
    let percent=total*100.0/limit;
    if !percent.is_finite(){return None;}
    let scope=item.get("scope").and_then(Value::as_str)==Some("CF_ACCOUNT_SHARED");
    let target=if id=="rtdb_monthly_sent"{format!("{} / tháng",amount(limit,&unit))}
        else if scope{format!("{} (quy hoạch TK chung)",amount(limit,&unit))}else{amount(limit,&unit)};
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
    let cycle_bounds=cycle_window(items);
    let cycle_days=cycle_bounds.filter(|(a,b)|now>=*a&&now<*b).map(|(a,b)|(b-a)as f64/DAY as f64);
    let cycle_collected=stamp(&collected)?;
    let mut cycle=std::collections::BTreeMap::new();
    for item in items{
        let id=text(item,"id",96)?;
        if !id.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_')||!ids.insert(id.clone()){return None;}
        if let Some(metrics)=day_metrics(item,&id,now,cycle_days){day.insert(id.clone(),metrics);}
        if let Some(metrics)=cycle_metric(item,&id,now,cycle_bounds){cycle.insert(id.clone(),metrics);}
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
    Some(Snapshot{collected,rows,ids:row_ids,day,day_key:day_key(now),received_ms:now,cycle,cycle_bounds,cycle_collected})
}
/// Persist only the provider's aggregate schema. Unknown keys (including any
/// unexpected account/session metadata) never reach disk. Keep real numeric
/// buckets for later date-boundary and chart calculations.
fn cache_projection(body:&[u8])->Option<Vec<u8>>{
    if body.len()>12*1024*1024{return None;}
    let root:Value=serde_json::from_slice(body).ok()?;
    let collected=text(&root,"collected_at",64)?;
    crate::ha_wire::utc_ms(&collected)?;
    if root.get("schema")?.as_str()? != "D173_VPS_USAGE_V1"{return None;}
    let items=root.get("items")?.as_array()?;
    if items.is_empty()||items.len()>256{return None;}
    let mut projected=Vec::with_capacity(items.len());
    for item in items{
        let mut m=serde_json::Map::new();
        for (k,cap) in [("id",96),("label",200),("provider",80),("scope",96),("status",96),("unit",48),("latest_at",64),("last_success_at",64),("cycle_start",64),("cycle_end",64)]{
            if let Some(s)=text(item,k,cap){m.insert(k.into(),Value::String(s));}
        }
        if let Some(v)=item.get("total").and_then(numeric){m.insert("total".into(),serde_json::json!(v));}
        if let Some(v)=item.get("sync_minutes").and_then(numeric).filter(|v|*v>=5.0&&*v<=1440.0){m.insert("sync_minutes".into(),serde_json::json!(v));}
        if let Some(points)=item.get("points").and_then(Value::as_array){
            if points.len()>20_000{return None;}
            let mut p=Vec::with_capacity(points.len());
            for point in points{
                let Some(at)=text(point,"at",64).filter(|s|crate::ha_wire::utc_ms(s).is_some())else{continue;};
                // Preserve invalid/missing values as null, never turn them into zero.
                p.push(serde_json::json!({"at":at,"value":point.get("value").and_then(numeric)}));
            }
            m.insert("points".into(),Value::Array(p));
        }
        projected.push(Value::Object(m));
    }
    let bytes=serde_json::to_vec(&serde_json::json!({"schema":"D173_VPS_USAGE_V1","collected_at":collected,"items":projected})).ok()?;
    if bytes.len()>12*1024*1024{return None;}
    Some(bytes)
}
#[cfg(windows)]
pub mod cache{
    use super::*;
    use std::{fs,io::Read,path::Path,time::UNIX_EPOCH};
    /// Called only on the existing single-flight privileged Usage lane.
    /// A local storage failure does not discard the valid in-memory response.
    pub fn save(dir:&Path,range:Window,body:&[u8]){
        let Some(bytes)=cache_projection(body)else{return;};
        if parse(&bytes).is_none(){return;}
        let _=crate::windows_session::atomic_write(&dir.join(range.file()),&bytes);
    }
    fn load(dir:&Path,range:Window,now:i64)->Option<Snapshot>{
        let path=dir.join(range.file());
        let f=fs::File::open(path).ok()?;
        let meta=f.metadata().ok()?;
        if !meta.is_file()||meta.len()>12*1024*1024{return None;}
        let stamp:i64=meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis().try_into().ok()?;
        if stamp<=0||stamp>now{return None;}
        let mut bytes=Vec::new();
        f.take(12*1024*1024+1).read_to_end(&mut bytes).ok()?;
        if bytes.len()>12*1024*1024{return None;}
        let mut snapshot=parse_at(&bytes,now)?;
        snapshot.received_ms=stamp;
        Some(snapshot)
    }
    pub fn restore(dir:&Path,now:i64)->Vec<(Window,Snapshot)>{
        Window::ALL.into_iter().filter_map(|range|load(dir,range,now).map(|s|(range,s))).collect()
    }
    #[cfg(test)]
    #[test]fn cache_roundtrip_and_corruption(){
        let dir=std::env::temp_dir().join(format!("supra-rust-usage-{}",crate::windows_session::fresh_guid().unwrap()));
        let body=serde_json::json!({"schema":"D173_VPS_USAGE_V1","collected_at":"2026-12-07T00:00:00Z","items":[{"id":"firestore_reads","label":"Reads","status":"OK","total":0}],"refresh_token":"synthetic-never-persist"});
        let raw=serde_json::to_vec(&body).unwrap();
        save(&dir,Window::Cycle,&raw);
        let stored=fs::read(dir.join(Window::Cycle.file())).unwrap();
        assert!(!String::from_utf8_lossy(&stored).contains("synthetic-never-persist"));
        let now=crate::usage_guard::now_ms()+1000;
        let rows=restore(&dir,now);assert_eq!(rows.len(),1);
        assert_eq!(rows[0].0,Window::Cycle);assert!(rows[0].1.fresh(now));
        assert_eq!(rows[0].1.rows[0][3],"0");
        fs::write(dir.join(Window::Cycle.file()),b"corrupted").unwrap();
        assert!(restore(&dir,now+1000).is_empty());
        let _=fs::remove_dir_all(dir);
    }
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
        let row=day_metrics(&metric,"firestore_reads",now,None).unwrap();
        assert_eq!(row[0],"220");
        assert!(row[3].starts_with("2260 (4.5%)"));
        let early=crate::ha_wire::utc_ms("2026-12-06T19:00:00Z").unwrap();
        assert!(day_metrics(&metric,"firestore_reads",early,None).unwrap()[3].starts_with("N/A"));
        metric["points"].as_array_mut().unwrap().pop();
        assert!(day_metrics(&metric,"firestore_reads",now,None).unwrap()[3].starts_with("N/A"));
        metric["status"]=json!("NO_DATA");
        assert!(day_metrics(&metric,"firestore_reads",now,None).is_none());
        let mut cycle=CycleRefresh::default();
        assert!(cycle.due(now));cycle.started(now);assert!(!cycle.due(now));
        assert!(cycle.due(now+300_000));cycle.succeeded(now+300_000);
        assert!(!cycle.due(now+DAY));assert!(cycle.due(now+DAY+300_000));
    }
    #[test]fn v195_targets_rolling_email_gauge_and_complete_cycle(){
        let at=|s|crate::ha_wire::utc_ms(s).unwrap();
        let now=at("2026-12-07T01:00:00Z");
        assert_eq!(calendar_days(now),Some(31.0));
        assert_eq!(daily_target("cf_emails_sent",now,None),Some(100.0));
        assert_eq!(daily_target("firestore_storage",now,None),Some(1073741824.0));
        assert_eq!(daily_target("cf_do_requests",now,Some(28.0)),Some(500000.0/28.0));
        assert_eq!(daily_target("cf_do_sql_storage",now,None),None);
        let e=json!({"status":"OK","total":25,"unit":"emails"});
        assert_eq!(day_metrics(&e,"cf_emails_sent",now,None).unwrap()[2],"25.0%");
        let gauge=json!({"status":"OK","unit":"bytes","points":[{"at":"2026-12-06T12:00:00Z","value":100}]});
        assert_eq!(day_metrics(&gauge,"firestore_storage",now,None).unwrap()[0],"100 bytes");
        let mut b=json!({"id":"cf_worker_requests","status":"OK","unit":"operations","points":[]});
        for d in 1..=7{b["points"].as_array_mut().unwrap().push(json!({"at":format!("2026-12-{d:02}T00:00:00Z"),"value":1000}));}
        let bounds=Some((at("2026-12-01T00:00:00Z"),at("2027-01-01T00:00:00Z")));
        assert_eq!(cycle_metric(&b,"cf_worker_requests",now,bounds).unwrap()[0],"7000 operations");
        b["points"].as_array_mut().unwrap().remove(1);
        assert!(cycle_metric(&b,"cf_worker_requests",now,bounds).is_none());
        b["points"].as_array_mut().unwrap().push(json!({"at":"2026-12-02T00:00:00Z","value":0}));
        assert!(cycle_metric(&b,"cf_worker_requests",now,bounds).is_some());
        b["points"].as_array_mut().unwrap().push(json!({"at":"2026-12-02T00:00:00Z","value":0}));
        assert!(cycle_metric(&b,"cf_worker_requests",now,bounds).is_none());
        let billing=json!({"id":"cf_do_sql_storage","label":"Billing","status":"BILLING_PERIOD","cycle_start":"2026-12-01","cycle_end":"2027-01-01"});
        let raw=serde_json::to_vec(&json!({"schema":"D173_VPS_USAGE_V1","collected_at":"2026-12-07T01:00:00Z","items":[billing,{"id":"cf_worker_requests","label":"Worker","status":"OK","points":[{"at":"2026-12-07T00:00:00Z","value":1}]}]})).unwrap();
        let cached=cache_projection(&raw).unwrap();
        assert_eq!(parse_at(&cached,now).unwrap().cycle_bounds,bounds);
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
