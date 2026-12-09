//! Read-only v195 D173 VPS Usage snapshot: no extra provider resources.
//! Provider totals and local estimates are distinct. Unavailable never means zero.
//! The inactive D160UsageClient's get_firestore_usage POST and D160/D161
//! gateway envelope must not be revived; v195 starts InitializeD173VpsUsage.
//! The current Worker aggregate is the sole usage snapshot admission.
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
pub fn allowed(login:&str,app_id:&str)->bool{!app_id.trim().is_empty()&&crate::auth::privileged_login(login).is_some()}
pub fn sync_allowed(ms:i64)->bool{ms>0&&((ms.div_euclid(60_000)+7*60).rem_euclid(1440))>=360}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Snapshot{pub collected:String,pub rows:Vec<[String;6]>,ids:Vec<String>,day:std::collections::BTreeMap<String,[String;4]>,day_basis:std::collections::BTreeMap<String,DailyBasis>,day_key:i64,pub received_ms:i64,cycle:std::collections::BTreeMap<String,[String;3]>,cycle_ratios:std::collections::BTreeMap<String,u64>,cycle_bounds:Option<(i64,i64)>,cycle_collected:i64,series:std::collections::BTreeMap<String,Series>}
impl Snapshot{
    pub fn fresh(&self,now:i64)->bool{self.received_ms>0&&now>=self.received_ms&&now-self.received_ms<300_000}
    pub fn display_rows(&self,day:Option<&Self>,cycle:Option<&Self>)->Vec<[String;13]>{
        let now=crate::usage_guard::now_ms();
        self.display_at(day,cycle,now)
    }
    fn display_at(&self,day:Option<&Self>,cycle:Option<&Self>,now:i64)->Vec<[String;13]>{
        let day=day.filter(|s|s.day_key==day_key(now));
        let cycle=verified_cycle(cycle,now);
        let cycle_days=verified_cycle_days(cycle,now);
        self.rows.iter().zip(&self.ids).map(|(row,id)|{
            // Reproject from the exact numeric day basis, never from rounded display strings.
            // The independently fetched cycle is authoritative only while its existing freshness fence holds.
            let adjusted=day.and_then(|d|d.day_basis.get(id)).filter(|_|cycle_scaled(id))
                .and_then(|basis|basis.display(id,now,cycle_days));
            let metrics=adjusted.as_ref().or_else(||day.and_then(|d|d.day.get(id)));
            let billed=cycle.and_then(|c|c.cycle.get(id));
            let local=day.and_then(|d|d.cycle.get(id)).filter(|_|id=="rtdb_monthly_sent");
            std::array::from_fn(|i|if i<6{row[i].clone()}else if i<10{
                metrics.map(|m|m[i-6].clone()).unwrap_or_else(||"N/A".into())
            }else{
                billed.or(local).map(|m|m[i-10].clone()).unwrap_or_else(||{
                    if i==11{month_target(id).map(|n|monthly_target_text(id,n,if id=="cf_worker_cpu"{"microseconds"}else if matches!(id.as_str(),"cf_d1_storage"|"rtdb_monthly_sent"){"bytes"}else if id=="cf_do_sql_storage"{"GB-tháng"}else{""})).unwrap_or_else(||"N/A".into())}
                    else{"N/A".into()}
                })
            })
        }).collect()
    }
}
fn verified_cycle(cycle:Option<&Snapshot>,now:i64)->Option<&Snapshot>{
    cycle.filter(|s|s.cycle_bounds.is_some_and(|(a,b)|now>=a&&now<b)&&
        now>=s.cycle_collected&&now-s.cycle_collected<=36*HOUR&&now.div_euclid(DAY)==s.cycle_collected.div_euclid(DAY))
}
fn verified_cycle_days(cycle:Option<&Snapshot>,now:i64)->Option<f64>{
    let (a,b)=verified_cycle(cycle,now)?.cycle_bounds?;
    Some((b-a) as f64/DAY as f64)
}
fn cycle_scaled(id:&str)->bool{id.starts_with("cf_")&&!matches!(id,"cf_emails_sent"|"cf_d1_storage"|"cf_do_sql_storage")&&month_target(id).is_some()}
/// Source v195 D173E089UsageCards: fixed card ordering, independent of
/// provider response order. Missing metrics remain visible as unavailable.
pub const CARD_GROUPS:[(&str,&[&str]);3]=[
    ("Cloudflare · Workers / Durable Objects",&["cf_do_requests","cf_do_rows_read","cf_do_rows_written","cf_worker_requests","cf_do_duration","cf_worker_cpu","cf_d1_rows_read","cf_d1_storage","cf_emails_sent","cf_do_sql_storage"]),
    ("Firebase · Firestore / Realtime Database",&["firestore_reads","firestore_writes","firestore_deletes","firestore_connections","firestore_listeners","firestore_rules","firestore_storage","rtdb_api_hits","rtdb_https_requests","rtdb_connections","rtdb_monthly_sent","rtdb_sent_bytes","rtdb_payload_bytes","rtdb_protocol_bytes","rtdb_storage_bytes","rtdb_rules"]),
    ("Google / Other · API / Cloud Run",&["cloud_run_requests","cloud_run_billable_time","fcm_requests","auth_identity_requests","auth_secure_requests","drive_requests","sheets_requests"])
];
#[derive(Clone,Debug,PartialEq,Eq)]
struct Series{cadence:i64,points:Vec<(i64,u64)>,unit:String}
fn cadence(id:&str)->i64{
    match id{
        "cf_do_sql_storage"=>1440,
        "firestore_reads"|"firestore_writes"|"firestore_deletes"|"cf_do_requests"|"cf_do_rows_read"|"cf_do_rows_written"|"cf_worker_requests"|"cf_do_duration"|"cf_worker_cpu"=>5,
        "cf_d1_rows_read"|"rtdb_https_requests"|"rtdb_api_hits"=>15,
        "drive_requests"|"sheets_requests"|"fcm_requests"|"auth_identity_requests"|"auth_secure_requests"|"cf_emails_sent"=>30,
        _ if id.starts_with("cloud_run_")=>30,_=>60
    }
}
fn configured_cadence(v:&Value)->Option<i64>{
    let n=numeric(v)?;
    (n.fract()==0.0&&(5.0..=1440.0).contains(&n)).then_some(n as i64)
}
fn chart_series(item:&Value,id:&str,now:i64)->Series{
    let cadence=item.get("sync_minutes").and_then(configured_cadence).unwrap_or_else(||cadence(id));
    let mut points=std::collections::BTreeMap::new();
    let midnight=day_key(now)*DAY-7*HOUR;
    if matches!(item["status"].as_str(),Some("OK"|"BILLING_PERIOD")){
        if let Some(raw)=item["points"].as_array(){
            if raw.len()<=20_000{
                for p in raw{
                    let Some(at)=p["at"].as_str().and_then(stamp)else{continue;};
                    if at<midnight||at>now{continue;}
                    let Some(n)=numeric(&p["value"])else{continue;};
                    if points.insert(at-midnight,n.to_bits()).is_some()||points.len()>1440{points.clear();break;}
                }
            }
        }
    }
    Series{cadence,points:points.into_iter().collect(),unit:text(item,"unit",48).unwrap_or_default()}
}
#[derive(Clone,Debug)]
pub struct Card{
    pub id:&'static str,pub group:usize,pub title:String,pub amount:String,pub scope:String,pub status:String,pub source:String,
    pub target:String,pub percent:Option<f64>,pub cycle:Option<(String,Option<f64>)>,pub forecast:String,
    pub points:Vec<(i64,f64)>,pub gap_ms:i64,pub alert:String,pub highest_percent:Option<f64>
}
// v195 E089Render explicitly reports missing early buckets for valid
// non-gauge metrics. Use existing bounded, sorted source samples only.
fn missing_early_samples(series:Option<&Series>,id:&str,status:&str,now:i64)->bool{
    if !matches!(status,"OK"|"BILLING_PERIOD")||gauge(id){return false;}
    let cadence=series.map(|s|s.cadence).unwrap_or_else(||cadence(id));
    let threshold=(cadence.saturating_mul(2)+10).max(15)*60_000;
    let elapsed=now.saturating_add(7*HOUR).rem_euclid(DAY);
    elapsed>threshold&&series.and_then(|s|s.points.first()).is_none_or(|(at,_)|*at>threshold)
}
pub fn percent_vn(p:f64)->String{
    if !p.is_finite()||p<0.0{return "N/A".into();}
    let raw=format!("{p:.1}");let (whole,decimal)=raw.split_once('.').unwrap_or((&raw,"0"));
    let mut out=String::new();
    for (i,ch) in whole.chars().enumerate(){if i>0&&(whole.len()-i)%3==0{out.push('.');}out.push(ch);}
    format!("{out},{decimal}%")
}
fn percent(s:&str)->Option<f64>{
    let (raw,_)=s.split_once('%')?;
    let p=raw.replace('.',"").replace(',',".").parse::<f64>().ok()?;
    (p.is_finite()&&p>=0.0).then_some(p)
}
pub fn cards(day:Option<&Snapshot>,cycle:Option<&Snapshot>,now:i64)->Vec<Card>{
    let day=day.filter(|s|s.day_key==day_key(now));
    let cycle=verified_cycle(cycle,now);
    let cycle_days=verified_cycle_days(cycle,now);
    let display=day.map(|s|s.display_at(Some(s),cycle,now)).unwrap_or_default();
    let mut out=Vec::with_capacity(33);
    for (group,(_,ids)) in CARD_GROUPS.iter().enumerate(){for &id in *ids{
        let row=day.and_then(|s|s.ids.iter().position(|v|v==id)).and_then(|i|display.get(i));
        let series=day.and_then(|s|s.series.get(id));
        let field=|i:usize|row.map(|r|r[i].clone()).unwrap_or_else(||"N/A".into());
        let cadence=series.map(|s|s.cadence).unwrap_or_else(||cadence(id));
        let unit=series.map(|s|s.unit.as_str()).unwrap_or("");
        let mut target=field(7);
        if target=="N/A"{if let Some(n)=daily_target(id,now,cycle_days){target=format!("{} (tham chiếu)",amount(n,unit));}}
        let basis=day.and_then(|d|d.day_basis.get(id));
        let ratio=basis.and_then(|b|b.ratio(id,now,cycle_days)).or_else(||percent(&field(8)));
        if id=="rtdb_monthly_sent"{target=calendar_days(now).map(|d|format!("{} / ngày (tham chiếu)",card_number(10_000_000_000.0/d,"bytes"))).unwrap_or_else(||"N/A".into());}
        let cycle_ratio=cycle.and_then(|s|s.cycle_ratios.get(id)).copied()
            .or_else(||day.filter(|_|id=="rtdb_monthly_sent").and_then(|s|s.cycle_ratios.get(id)).copied())
            .map(f64::from_bits);
        let cycle=month_target(id).map(|n|{
            let mut target=field(11);if target=="N/A"{target=monthly_target_text(id,n,unit);}
            let used=field(10);let p=cycle_ratio.or_else(||percent(&field(12)));
            (format!("{used} / {target}"),p)
        });
        // Exact v195 E089Render uses operationalDay.Date..start inclusive;
        // start is midnight in that renderer. Preserve its alert arithmetic,
        // separately from the forecast (which includes baseload once).
        let projected=basis.filter(|_|cycle_scaled(id)).and_then(|b|{
            let n=(f64::from_bits(b.projection?)+f64::from_bits(b.midnight_sample?))*100.0/daily_target(id,now,cycle_days)?;
            n.is_finite().then_some(n)
        });
        let daily_alert=ratio;
        let mut forecast=basis.and_then(|b|b.projection.map(|n|card_number(f64::from_bits(n),&b.unit))).unwrap_or_else(||"N/A".into());
        if matches!(id,"firestore_reads"|"firestore_writes"|"firestore_deletes"){
            if let Some(p)=basis.and_then(|b|b.projected_ratio(id,now,cycle_days)){forecast.push_str(&format!(" · KH ca {}",percent_vn(p)));}
        }
        if let Some(p)=projected.filter(|p|*p>=70.0&&ratio.is_some_and(|r|*p>r)){
            forecast.push_str(&format!(" · Dự báo {}",card_severity(p)));
        }
        if id!="rtdb_monthly_sent"{
            if let Some(n)=daily_target(id,now,cycle_days){target=format!("{} / {}",basis.map(|b|card_number(f64::from_bits(b.actual),&b.unit)).unwrap_or_else(||"N/A".into()),card_number(n,unit));}
        }
        let highest_percent=[daily_alert,cycle_ratio,projected].into_iter().flatten().reduce(f64::max);
        let label=row.map(|r|r[0].as_str()).unwrap_or(id);
        let mut scope=if row.is_none(){"Không có dữ liệu API".into()}else{format!("{} · {}",field(2),
            if id=="cf_emails_sent"{"24 giờ gần nhất"}else if gauge(id){"Mức hiện tại"}else{"Ngày 00:00–24:00"})};
        let status=if row.is_none(){"NO_DATA".into()}else{field(4)};
        if missing_early_samples(series,id,&status,now){scope.push_str(" · THIẾU MẪU ĐẦU CA");}
        let alert=if let Some(p)=daily_alert{format!("{} {}",card_severity(highest_percent.unwrap_or(p)),percent_vn(p))}
            else if !matches!(status.as_str(),"OK"|"BILLING_PERIOD"){"NO_DATA".into()}
            else if target!="N/A"{"Thiếu mẫu".into()}else{"Không có quota".into()};
        let title=if row.is_none(){id.to_owned()}else{format!("{label} · Sync {cadence} phút")};
        let card_amount=basis.map(|b|card_number(f64::from_bits(b.actual),&b.unit)).unwrap_or_else(||field(6));
        out.push(Card{id,group,title,amount:card_amount,scope,status,source:source_time_label(&field(5)),target,percent:ratio,cycle,forecast,alert,highest_percent,
            points:series.map(|s|s.points.iter().map(|&(t,n)|(t,f64::from_bits(n))).collect()).unwrap_or_default(),gap_ms:cadence.saturating_mul(3).max(20)*60_000});
    }}
    out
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
#[cfg(test)]
fn cycle_metric(item:&Value,id:&str,now:i64,bounds:Option<(i64,i64)>)->Option<[String;3]>{
    cycle_metric_with_ratio(item,id,now,bounds).map(|(rows,_)|rows)
}
fn cycle_metric_with_ratio(item:&Value,id:&str,now:i64,bounds:Option<(i64,i64)>)->Option<([String;3],u64)>{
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
    let ratio=used*100.0/target;
    if !ratio.is_finite(){return None;}
    Some(([amount(used,&unit),monthly_target_text(id,target,&unit),format!("{} · {}",percent_vn(ratio),severity(ratio))],ratio.to_bits()))
}
// v195 E089MonthlyTargetText: distinguish decimal GB, binary GiB and GB-month.
fn monthly_target_text(id:&str,target:f64,unit:&str)->String{
    match id{"cf_do_sql_storage"=>"2,5 GB-tháng".into(),"cf_d1_storage"=>"2,5 GiB".into(),
        "rtdb_monthly_sent"=>"10 GB".into(),_=>amount(target,unit)}
}
fn source_time_label(raw:&str)->String{
    let formatted=(||{let at=crate::ha_wire::utc_ms(raw)?.checked_add(7*HOUR)?;
        let s=crate::confirm_wire::utc_stamp(at)?;
        Some(format!("Mẫu: {} {}/{}",s.get(11..16)?,s.get(8..10)?,s.get(5..7)?))})();
    formatted.unwrap_or_else(||"Mẫu: chưa có".into())
}
/// D173UsageNum on the actual v195 E089 card: Vietnamese N0, with
/// only byte and microsecond units receiving explicit scaling/suffixes.
/// Keep full precision in DailyBasis for ratios and forecasts.
fn card_number(n:f64,unit:&str)->String{
    if !n.is_finite()||n<0.0{return "N/A".into();}
    let (value,suffix)=if unit=="microseconds"{(n/1000.0," ms")}
        else if unit=="bytes"&&n>=1_073_741_824.0{(n/1_073_741_824.0," GB")}
        else if unit=="bytes"&&n>=1_048_576.0{(n/1_048_576.0," MB")}
        else if unit=="bytes"{(n," B")}else{(n,"")};
    let digits=format!("{:.0}",value.round());
    let mut out=String::with_capacity(digits.len()+digits.len()/3+suffix.len());
    for (i,ch) in digits.chars().enumerate(){
        if i>0&&(digits.len()-i)%3==0{out.push('.');}out.push(ch);
    }
    out.push_str(suffix);out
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
fn card_severity(p:f64)->&'static str{
    if p>=100.0{"VƯỢT"}else if p>=95.0{"NGUY CƠ"}else if p>=85.0{"CẢNH BÁO"}else if p>=70.0{"CHÚ Ý"}else{"OK"}
}
// Raw, finite values kept alongside the existing formatted row; no new I/O.
#[derive(Clone,Debug,PartialEq,Eq)]
struct DailyBasis{actual:u64,projection:Option<u64>,unit:String,shared:bool,midnight_sample:Option<u64>}
impl DailyBasis{
    fn ratio(&self,id:&str,now:i64,days:Option<f64>)->Option<f64>{
        let p=f64::from_bits(self.actual)*100.0/daily_target(id,now,days)?;
        p.is_finite().then_some(p)
    }
    fn projected_ratio(&self,id:&str,now:i64,days:Option<f64>)->Option<f64>{
        let p=f64::from_bits(self.projection?)*100.0/daily_target(id,now,days)?;
        p.is_finite().then_some(p)
    }
    fn display(&self,id:&str,now:i64,days:Option<f64>)->Option<[String;4]>{
        let limit=daily_target(id,now,days)?;
        let percent=self.ratio(id,now,days)?;
        let target=if id=="rtdb_monthly_sent"{format!("{} / tháng",amount(limit,&self.unit))}
            else if self.shared{format!("{} (quy hoạch TK chung)",amount(limit,&self.unit))}
            else{amount(limit,&self.unit)};
        let predicted=self.projected_ratio(id,now,days);
        let risk=severity(predicted.map_or(percent,|p|p.max(percent)));
        let forecast=match (self.projection,predicted){
            (Some(v),Some(p))=>format!("{} ({}) · {risk}",amount(f64::from_bits(v),&self.unit),percent_vn(p)),
            _=>format!("N/A · {risk}"),
        };
        Some([amount(f64::from_bits(self.actual),&self.unit),target,percent_vn(percent),forecast])
    }
}
#[cfg(test)]
fn day_metrics(item:&Value,id:&str,now:i64,cycle_days:Option<f64>)->Option<[String;4]>{
    day_metrics_with_basis(item,id,now,cycle_days,&mut None)
}
/// v195 D173ApprovedShiftForecast: midnight baseload is counted once;
/// project only active 06:00–24:00 VN from adequate real source buckets.
fn day_metrics_with_basis(item:&Value,id:&str,now:i64,cycle_days:Option<f64>,basis:&mut Option<DailyBasis>)->Option<[String;4]>{
    if !matches!(item.get("status")?.as_str()?,"OK"|"BILLING_PERIOD")||now<=0{return None;}
    let unit=text(item,"unit",48).unwrap_or_default();
    if id=="cf_emails_sent"||id=="cf_do_sql_storage"{
        let total=numeric(&item["total"])?;
        if id=="cf_do_sql_storage"{
            *basis=Some(DailyBasis{actual:total.to_bits(),projection:None,unit:unit.clone(),shared:false,midnight_sample:None});
            return Some([amount(total,&unit),"N/A".into(),"N/A".into(),"N/A".into()]);
        }
        *basis=Some(DailyBasis{actual:total.to_bits(),projection:None,unit:unit.clone(),shared:false,midnight_sample:None});
        return Some([amount(total,&unit),"100 / 24 giờ (mục tiêu nội bộ)".into(),percent_vn(total),"N/A".into()]);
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
    let limit=daily_target(id,now,cycle_days);
    if limit.is_some_and(|limit|!(total*100.0/limit).is_finite()){return None;}
    let scope=item.get("scope").and_then(Value::as_str)==Some("CF_ACCOUNT_SHARED");
    let projection=if item["status"].as_str()!=Some("OK")||gauge(id)||now-start<HOUR{None}else{
        let active=observed.range(start..=now).collect::<Vec<_>>();
        if active.len()<12{None}else{
            let first=*active.first()?.0;let last=*active.last()?.0;
            if last-first<40*60_000||now-last>90*60_000||
                active.windows(2).any(|v|*v[1].0-*v[0].0>90*60_000){None}
            else{
                let shift=active.iter().map(|(_,n)|**n).sum::<f64>();
                let forecast=total+shift*(end-now).max(0)as f64/(now-start)as f64;
                (forecast.is_finite()&&limit.is_none_or(|limit|(forecast*100.0/limit).is_finite())).then_some(forecast)
            }
        }
    };
    let raw=DailyBasis{actual:total.to_bits(),projection:projection.map(f64::to_bits),unit,shared:scope,
        midnight_sample:observed.get(&midnight).map(|n|n.to_bits())};
    let result=if limit.is_some(){raw.display(id,now,cycle_days)?}
        else{[today,"N/A".into(),"N/A".into(),projection.map(|v|amount(v,&raw.unit)).unwrap_or_else(||"N/A".into())]};
    *basis=Some(raw);
    Some(result)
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
    let mut day_basis=std::collections::BTreeMap::new();let mut cycle_ratios=std::collections::BTreeMap::new();
    let cycle_bounds=cycle_window(items);
    let cycle_days=cycle_bounds.filter(|(a,b)|now>=*a&&now<*b).map(|(a,b)|(b-a)as f64/DAY as f64);
    let cycle_collected=stamp(&collected)?;
    let mut cycle=std::collections::BTreeMap::new();let mut series=std::collections::BTreeMap::new();
    for item in items{
        let id=text(item,"id",96)?;
        if !id.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_')||!ids.insert(id.clone()){return None;}
        let mut basis=None;
        if let Some(metrics)=day_metrics_with_basis(item,&id,now,cycle_days,&mut basis){day.insert(id.clone(),metrics);}
        if let Some(basis)=basis{day_basis.insert(id.clone(),basis);}
        if let Some((metrics,ratio))=cycle_metric_with_ratio(item,&id,now,cycle_bounds){cycle.insert(id.clone(),metrics);cycle_ratios.insert(id.clone(),ratio);}
        if CARD_GROUPS.iter().any(|(_,ids)|ids.contains(&id.as_str())){series.insert(id.clone(),chart_series(item,&id,now));}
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
    Some(Snapshot{collected,rows,ids:row_ids,day,day_basis,day_key:day_key(now),received_ms:now,cycle,cycle_ratios,cycle_bounds,cycle_collected,series})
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
        if let Some(v)=item.get("sync_minutes").and_then(configured_cadence){m.insert("sync_minutes".into(),serde_json::json!(v));}
        if let Some(points)=item.get("points").and_then(Value::as_array){
            if points.len()>20_000{return None;}
            let mut p=Vec::with_capacity(points.len());
            for point in points{
                let Some(at)=text(point,"at",64).filter(|s|stamp(s).is_some())else{continue;};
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
        if crate::windows_session::atomic_write(&dir.join(range.file()),&bytes).is_ok()&&range==Window::Month{
            if let Some(name)=archive_filename(crate::usage_guard::now_ms()){
                let _=crate::windows_session::atomic_write(&dir.join(name),&bytes);
            }
        }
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
    #[test]fn active_v195_render_uses_midnight_not_e095_fixture_start(){
        // The live v195 Render passes operationalDay (00:00) to E095,
        // although the historical standalone E095 test passes 06:00.
        // Do not change accepted runtime on the basis of the old test alone.
        let cs=include_str!("../../relay-agent/D173E089UsageCards.cs");
        assert!(cs.contains("var start=operationalDay;"));
        assert!(cs.contains("metric,start,actualEnd);"));
        let now=crate::ha_wire::utc_ms("2026-10-28T08:00:00Z").unwrap();
        let points=serde_json::json!([
            {"at":"2026-10-27T22:59:00Z","value":999},
            {"at":"2026-10-27T23:00:00Z","value":100},
            {"at":"2026-10-28T06:55:00Z","value":200},
            {"at":"2026-10-28T07:05:00Z","value":300},
            {"at":"2026-10-28T08:00:00Z","value":50},
            {"at":"2026-10-28T08:05:00Z","value":999}]);
        for (id,limit) in [("firestore_reads",50000.0),("firestore_writes",20000.0),("firestore_deletes",20000.0)]{
            let metric=serde_json::json!({"status":"OK","points":points});
            let mut basis=None;day_metrics_with_basis(&metric,id,now,None,&mut basis).unwrap();
            let b=basis.unwrap();
            assert_eq!(f64::from_bits(b.actual),1649.0);
            assert!((b.ratio(id,now,None).unwrap()-1649.0*100.0/limit).abs()<1e-9);
        }
    }
    #[test]fn card_number_matches_v195_n0_and_unit_boundaries(){
        assert_eq!(card_number(1234567.5,"operations"),"1.234.568");
        assert_eq!(card_number(1048575.0,"bytes"),"1.048.575 B");
        assert_eq!(card_number(1048576.0,"bytes"),"1 MB");
        assert_eq!(card_number(1073741824.0,"bytes"),"1 GB");
        assert_eq!(card_number(1500.0,"microseconds"),"2 ms");
        assert_eq!(card_number(0.0,""),"0");assert_eq!(card_number(f64::NAN,"bytes"),"N/A");
        for (_,ids) in CARD_GROUPS{for id in ids{assert_eq!(card_number(1000.0,id),"1.000");}}
    }
    #[test]fn active_v195_usage_card_order_and_retired_forecast_contract(){
        let cards=include_str!("../../relay-agent/D173E089UsageCards.cs");
        let source=include_str!("../../relay-agent/D173VpsUsage.cs");
        let groups=cards.split("string[][] E089MetricGroups = {").nth(1).and_then(|v|v.split("};").next()).expect("pinned E089 metric groups");
        let re=regex::Regex::new(r#""([a-z0-9_]+)""#).expect("static metric regex");
        let expected:Vec<_>=re.captures_iter(groups).filter_map(|c|c.get(1).map(|m|m.as_str())).collect();
        let actual:Vec<_>=super::CARD_GROUPS.iter().flat_map(|(_,ids)|ids.iter().copied()).collect();
        assert_eq!(actual,expected);
        assert!(cards.contains("_e089Active=true;"));
        assert!(source.contains("InitializeD173E089UsageCards();"));
        assert!(cards.contains("D173ApprovedShiftForecast(metric)"));
        assert!(!cards.contains("D173VpsMonthForecast("));
        assert!(!cards.contains("D173VpsArchivedFirstDay("));
        assert!(!cards.contains("D173VpsDailyForecast("));
    }
    use super::*;
    use serde_json::json;
    #[test]fn source_order_cards_keep_missing_and_actual_points(){
        let now=crate::ha_wire::utc_ms("2026-12-07T01:00:00Z").unwrap();
        let raw=json!({"schema":"D173_VPS_USAGE_V1","collected_at":"2026-12-07T01:00:00Z","items":[{"id":"firestore_reads","label":"Reads","status":"OK","sync_minutes":5,"points":[{"at":"2026-12-06T17:00:00Z","value":0},{"at":"2026-12-07T00:00:00Z","value":8},{"at":"2026-12-07T00:05:00Z","value":null},{"at":"2026-12-07T02:00:00Z","value":100}]}]});
        let snap=parse_at(&serde_json::to_vec(&raw).unwrap(),now).unwrap();
        let c=cards(Some(&snap),None,now);
        assert_eq!(c.len(),33);assert_eq!(c[0].group,0);assert_eq!(c[0].amount,"N/A");
        assert_eq!(c[0].id,"cf_do_requests");assert_eq!(c[0].title,"cf_do_requests");
        assert_eq!(c[0].scope,"Không có dữ liệu API");assert_eq!(c[10].id,"firestore_reads");
        assert_eq!(c[10].title,"Reads · Sync 5 phút");assert!(c[10].scope.contains("Ngày 00:00–24:00"));
        assert_eq!(c[10].points,vec![(0,0.0),(7*HOUR,8.0)]);
        assert_eq!(c[10].gap_ms,20*60_000);
        assert!(cards(Some(&snap),None,now+DAY).iter().all(|c|c.points.is_empty()&&c.amount=="N/A"));
    }
    #[test]fn early_source_gap_matches_e089_without_inventing_points(){
        let now=crate::ha_wire::utc_ms("2026-12-07T01:00:00Z").unwrap();
        let raw=json!({"schema":"D173_VPS_USAGE_V1","collected_at":"2026-12-07T01:00:00Z","items":[
            {"id":"firestore_reads","label":"Reads","status":"OK","sync_minutes":5,"points":[{"at":"2026-12-07T00:00:00Z","value":8}]},
            {"id":"firestore_storage","label":"Storage","status":"OK","points":[{"at":"2026-12-07T00:00:00Z","value":8}]},
            {"id":"firestore_writes","label":"Writes","status":"NO_DATA"}]});
        let snap=parse_at(&serde_json::to_vec(&raw).unwrap(),now).unwrap();
        let cards=cards(Some(&snap),None,now);
        assert!(cards[10].scope.ends_with("THIẾU MẪU ĐẦU CA"));
        assert_eq!(cards[10].points,vec![(7*HOUR,8.0)]);
        assert!(!cards[11].scope.contains("THIẾU MẪU"));
        assert!(!cards[16].scope.contains("THIẾU MẪU"));
        let series=Series{cadence:5,points:vec![(20*60_000,0.0f64.to_bits())],unit:String::new()};
        assert!(!missing_early_samples(Some(&series),"firestore_reads","OK",now));
        assert!(missing_early_samples(None,"firestore_reads","OK",now));
    }
    #[test]fn cache_preserves_valid_daily_billing_dates_and_rejects_invalid_dates(){
        let now=crate::ha_wire::utc_ms("2026-12-02T01:00:00Z").unwrap();
        let raw=json!({"schema":"D173_VPS_USAGE_V1","collected_at":"2026-12-02T01:00:00Z","items":[
            {"id":"cf_do_sql_storage","label":"Billing","status":"BILLING_PERIOD","cycle_start":"2026-12-01","cycle_end":"2027-01-01"},
            {"id":"cf_worker_requests","label":"Worker","status":"OK","unit":"operations","points":[
                {"at":"2026-12-01","value":100},{"at":"2026-12-02","value":0},{"at":"2026-02-30","value":999}]}]});
        let bytes=serde_json::to_vec(&raw).unwrap();
        let live=parse_at(&bytes,now).unwrap();
        let cached=cache_projection(&bytes).unwrap();
        let restored=parse_at(&cached,now).unwrap();
        assert_eq!(live.cycle.get("cf_worker_requests"),restored.cycle.get("cf_worker_requests"));
        assert_eq!(restored.cycle["cf_worker_requests"][0],"100 operations");
        assert!(!String::from_utf8(cached).unwrap().contains("2026-02-30"));
    }
    #[test]fn usage_access_and_vietnam_pause(){
        assert!(allowed("tamnv2","synthetic"));assert!(allowed("ADMIN","synthetic"));
        assert!(allowed("vps","synthetic"));assert!(!allowed("picker","synthetic"));assert!(!allowed("admin",""));
        let at=|s|crate::ha_wire::utc_ms(s).unwrap();
        assert!(!sync_allowed(at("2026-12-06T17:00:00Z")));
        assert!(!sync_allowed(at("2026-12-06T22:59:59Z")));
        assert!(sync_allowed(at("2026-12-06T23:00:00Z")));
    }
    #[test]fn usage_cadence_preserves_integer_source_contract(){
        assert!(!allowed("admin"," \t"));
        for (raw,expected) in [(json!(5),Some(5)),(json!("30"),Some(30)),(json!(1440),Some(1440)),
            (json!(5.5),None),(json!(4),None),(json!(1441),None),(json!(null),None)]{
            assert_eq!(configured_cadence(&raw),expected);
        }
        let now=crate::ha_wire::utc_ms("2026-12-09T00:00:00Z").unwrap();
        assert_eq!(chart_series(&json!({"sync_minutes":7.5}),"firestore_reads",now).cadence,5);
        assert_eq!(chart_series(&json!({"sync_minutes":30}),"firestore_reads",now).cadence,30);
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
        assert!(row[3].starts_with("2260 (4,5%)"));
        metric["status"]=json!("BILLING_PERIOD");
        assert!(day_metrics(&metric,"firestore_reads",now,None).unwrap()[3].starts_with("N/A"));
        metric["status"]=json!("OK");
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
    #[test]fn v195_forecast_without_quota_preserves_actual_and_no_ratio(){
        let now=crate::ha_wire::utc_ms("2026-12-07T00:00:00Z").unwrap();
        let mut points=vec![json!({"at":"2026-12-06T18:00:00Z","value":100})];
        for m in (0..60).step_by(5){points.push(json!({"at":format!("2026-12-06T23:{m:02}:00Z"),"value":10}));}
        let mut metric=json!({"id":"drive_requests","label":"Drive","status":"OK","unit":"operations","points":points});
        let row=day_metrics(&metric,"drive_requests",now,None).unwrap();
        assert_eq!(row,["220 operations","N/A","N/A","2260 operations"]);
        metric["points"].as_array_mut().unwrap().pop();
        assert_eq!(day_metrics(&metric,"drive_requests",now,None).unwrap()[3],"N/A");
    }
    #[test]fn v195_month_target_units_and_source_timestamp(){
        let now=crate::ha_wire::utc_ms("2026-12-07T01:00:00Z").unwrap();
        let all=cards(None,None,now);
        for (id,expected) in [("cf_do_sql_storage","2,5 GB-tháng"),("cf_d1_storage","2,5 GiB"),("rtdb_monthly_sent","10 GB")]{
            let c=all.iter().find(|c|c.title.starts_with(id)).unwrap();
            assert_eq!(c.cycle.as_ref().unwrap().0,format!("N/A / {expected}"));
            assert_eq!(c.source,"Mẫu: chưa có");
        }
        assert_eq!(source_time_label("2026-12-06T19:34:00Z"),"Mẫu: 02:34 07/12");
        assert_eq!(source_time_label("N/A"),"Mẫu: chưa có");
        assert_eq!(monthly_target_text("cf_worker_requests",5000000.0,"operations"),"5000000 operations");
    }
    #[test]fn separate_verified_cycle_reprojects_exact_day_basis_and_card_risk(){
        let now=crate::ha_wire::utc_ms("2026-12-02T01:00:00Z").unwrap();
        let raw=json!({"schema":"D173_VPS_USAGE_V1","collected_at":"2026-12-02T01:00:00Z","items":[
            {"id":"cf_worker_requests","label":"Worker","status":"OK","unit":"operations","scope":"CF_ACCOUNT_SHARED","points":[{"at":"2026-12-02T00:00:00Z","value":160000}]}]});
        let day=parse_at(&serde_json::to_vec(&raw).unwrap(),now).unwrap();
        let raw_cycle=json!({"schema":"D173_VPS_USAGE_V1","collected_at":"2026-12-02T01:00:00Z","items":[
            {"id":"cf_do_sql_storage","label":"Billing","status":"BILLING_PERIOD","cycle_start":"2026-12-01","cycle_end":"2026-12-29"},
            {"id":"cf_worker_requests","label":"Worker","status":"OK","unit":"operations","points":[
                {"at":"2026-12-01","value":2400000},{"at":"2026-12-02","value":2400000}]}]});
        let cycle=parse_at(&serde_json::to_vec(&raw_cycle).unwrap(),now).unwrap();
        let before=cards(Some(&day),None,now);
        assert!((before[3].percent.unwrap()-99.2).abs()<1e-9);
        let after=cards(Some(&day),Some(&cycle),now);
        assert!((after[3].percent.unwrap()-89.6).abs()<1e-9);
        assert_eq!(after[3].amount,"160.000");
        assert_eq!(after[3].highest_percent,Some(96.0));
        assert_eq!(after[3].alert,"NGUY CƠ 89,6%");
        let row=day.display_at(Some(&day),Some(&cycle),now);
        assert_eq!(row[0][8],"89,6%");
        let mut stale=cycle.clone();stale.cycle_collected-=DAY;
        let fallback=cards(Some(&day),Some(&stale),now);
        assert_eq!(fallback[3].percent,before[3].percent);
        assert!(fallback[3].cycle.as_ref().unwrap().1.is_none());
        let no_actual=cards(None,Some(&cycle),now);
        assert!(no_actual[3].percent.is_none());
        assert_eq!(no_actual[3].alert,"NO_DATA");
        for (p,expected) in [(69.999,"OK"),(70.0,"CHÚ Ý"),(85.0,"CẢNH BÁO"),(95.0,"NGUY CƠ"),(100.0,"VƯỢT")]{assert_eq!(card_severity(p),expected);}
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
        assert_eq!(day_metrics(&e,"cf_emails_sent",now,None).unwrap()[2],"25,0%");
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
    #[test]fn retired_d160_gateway_usage_is_not_a_current_snapshot(){
        let old=json!({"ok":true,"service":"SUPRA_AGENT_OPERATIONS_USAGE_D160","revision":"D161-GW-v2","project":"supra-inventory-beta","quota":{"reads":0},"collected_at":"2026-12-07T01:00:00Z"});
        let bytes=serde_json::to_vec(&old).unwrap();
        assert!(parse(&bytes).is_none());assert!(cache_projection(&bytes).is_none());
        for window in Window::ALL{assert!(window.path().starts_with("/api/agent/vps-usage?window="));}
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

#[cfg(any(windows,test))]
fn archive_filename(now:i64)->Option<String>{
    let stamp=crate::confirm_wire::utc_stamp(now)?;
    Some(format!("usage-vps-cycle-{}.json",stamp.get(..10)?.replace('-', "")))
}
#[cfg(test)]
#[test]
fn e505_vietnamese_ratio_and_utc_archive(){
    assert_eq!(percent_vn(1234.5),"1.234,5%");
    assert_eq!(percent("1.234,5%"),Some(1234.5));
    assert_eq!(percent_vn(0.0),"0,0%");
    assert_eq!(archive_filename(1_800_000_000_000).unwrap(),"usage-vps-cycle-20270115.json");
}
