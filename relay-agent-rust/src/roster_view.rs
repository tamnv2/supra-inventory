//! E148 operator roster read models; never grant HA, contact or WMS authority.
use serde_json::Value;
use crate::ha_wire::{get_int,get_string,Role};
pub const PICKER_PATH:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/picker_presence_projection/current";
fn clean(s:&str,max:usize)->Option<String>{
    let s=s.trim();if s.encode_utf16().count()>max||s.chars().any(char::is_control){return None;}Some(s.to_owned())
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Filter{All,Agent,Web,Picker,Reporter}
impl Filter{
    pub const ALL:[Self;5]=[Self::All,Self::Agent,Self::Web,Self::Picker,Self::Reporter];
    pub fn name(self)->&'static str{match self{Self::All=>"Tất cả",Self::Agent=>"Agent",Self::Web=>"Web",Self::Picker=>"Picker",Self::Reporter=>"Reporter"}}
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Detail{pub kind:Filter,pub cells:[String;9],pub login_ms:Option<i64>,pub connected:Option<bool>,pub fleet:Option<[String;6]>}
pub fn plain(label:String)->crate::picker_admin::Row{(label,None,None,None)}
fn cell(s:&str)->String{clean(s,256).filter(|x|!x.is_empty()).unwrap_or_else(||"—".into())}
// v195 E100: SQLite UTC, RFC3339 UTC and explicit offset represent the same instant.
pub fn session_ms(raw:&str)->Option<i64>{
    let raw=raw.trim();if !raw.is_ascii()||raw.len()<19||raw.len()>35{return None;}
    let mut iso=raw.to_owned();if iso.as_bytes()[10]==b' '{iso.replace_range(10..11,"T");}
    if iso.ends_with('Z'){return crate::ha_wire::utc_ms(&iso);}
    let n=iso.len();
    if n>=25&&matches!(iso.as_bytes()[n-6],b'+'|b'-')&&iso.as_bytes()[n-3]==b':'{
        let digits=|s:&str|s.len()==2&&s.bytes().all(|b|b.is_ascii_digit());
        let hh=&iso[n-5..n-3];let mm=&iso[n-2..];
        if !digits(hh)||!digits(mm){return None;}
        let h:i64=hh.parse().ok()?;let m:i64=mm.parse().ok()?;if h>14||m>59||h==14&&m!=0{return None;}
        let offset=(h*60+m)*60_000*if iso.as_bytes()[n-6]==b'+'{1}else{-1};
        iso.truncate(n-6);iso.push('Z');return crate::ha_wire::utc_ms(&iso)?.checked_sub(offset);
    }
    iso.push('Z');crate::ha_wire::utc_ms(&iso)
}
pub fn local_time(ms:Option<i64>)->String{
    ms.and_then(|x|x.checked_add(7*3_600_000)).and_then(crate::confirm_wire::utc_stamp)
        .map(|s|format!("{}/{} {}",&s[8..10],&s[5..7],&s[11..16])).unwrap_or_else(||"—".into())
}
pub fn detail(kind:Filter,contractor:&str,code:&str,name:&str,role:&str,channel:&str,login:&str,activity:&str,state:&str,source:&str,connected:Option<bool>)->Detail{
    let login_ms=session_ms(login);
    Detail{kind,cells:[cell(contractor),cell(code),cell(name),cell(role),cell(channel),local_time(login_ms),cell(activity),cell(state),cell(source)],login_ms,connected,fleet:None}
}
pub fn ordered(rows:&mut [crate::picker_admin::Row]){
    rows.sort_by(|a,b|match (&a.3,&b.3){
        (Some(x),Some(y))=>x.login_ms.unwrap_or(i64::MAX).cmp(&y.login_ms.unwrap_or(i64::MAX)).then(a.0.cmp(&b.0)),
        (Some(_),None)=>std::cmp::Ordering::Less,(None,Some(_))=>std::cmp::Ordering::Greater,(None,None)=>std::cmp::Ordering::Equal
    });
}
pub fn grid_cells(row:&crate::picker_admin::Row)->[String;9]{
    row.3.as_ref().map(|d|d.cells.clone()).unwrap_or_else(||std::array::from_fn(|i|if i==7{row.0.clone()}else{String::new()}))
}
pub fn all_picker_targets(rows:&[crate::picker_admin::Row])->Vec<crate::picker_admin::Target>{
    use crate::picker_admin::Target;
    // Keep newest generation for each user; equal-generation UID conflicts
    // are ambiguous, so do not contact either until the roster converges.
    let mut out:Vec<(Target,bool)>=Vec::new();
    for t in rows.iter().filter_map(|r|r.1.as_ref()).filter(|t|t.valid()){
        if let Some((old,conflict))=out.iter_mut().find(|(old,_)|old.user==t.user){
            if t.generation>old.generation{*old=t.clone();*conflict=false;}
            else if t.generation==old.generation&&t.uid!=old.uid{*conflict=true;}
        }else{out.push((t.clone(),false));}
    }
    out.into_iter().filter_map(|(t,conflict)|(!conflict).then_some(t)).collect()
}
pub fn selected_contact_targets(selected:&[crate::picker_admin::Target],active:&[crate::picker_admin::Target])->Vec<crate::picker_admin::Target>{
    // Never retarget a stale selection to a newly logged-in identity.
    active.iter().filter(|t|selected.iter().any(|s|s.same(t))).cloned().collect()
}
pub fn kind(label:&str)->Option<Filter>{
    if label.starts_with("AGENT · "){Some(Filter::Agent)}
    else if label.starts_with("PDA · PICKER · "){Some(Filter::Picker)}
    else if label.starts_with("WEB · "){Some(Filter::Web)}
    else if label.starts_with("ANDROID · ")||label.starts_with("ANDROID+WEB · "){Some(Filter::Reporter)}
    else{None}
}
pub fn visible(label:&str,filter:Filter,query:&str)->bool{
    let k=kind(label);
    if filter!=Filter::All&&k!=Some(filter){return false;}
    let query=query.trim().to_lowercase();
    query.is_empty()||k.is_some()&&label.to_lowercase().contains(&query)
}
pub fn counts(rows:&[crate::picker_admin::Row])->[usize;5]{
    let mut result=[0;5];for (label,_,_,_) in rows{
        if let Some(k)=kind(label){let i=Filter::ALL.iter().position(|v|*v==k).unwrap();result[i]+=1;result[0]+=1;}
    }result
}
pub fn picker_lines(f:&Value)->Option<Vec<String>>{
    if get_int(f,"schema_version")!=4||get_string(f,"presence_source")!="ANDROID_SESSION_AUTHORITY"{return None;}
    let a=f.pointer("/pickers/arrayValue")?.as_object()?;
    let empty=vec![];let values=match a.get("values"){None=>&empty,Some(v)=>v.as_array()?};
    if values.len()>2000{return None;}
    let mut rows=std::collections::BTreeMap::<String,(i64,String)>::new();
    for row in values{
        let Some(p)=row.pointer("/mapValue/fields")else{continue;};
        let id=get_string(p,"user_id");if id.trim().is_empty()||get_string(p,"status")!="PDA_READY"{continue;}
        let Some(code)=clean(get_string(p,"employee_code"),160)else{continue;};
        let Some(name)=clean(get_string(p,"display_name"),160)else{continue;};
        let Some(id)=clean(id,160)else{continue;};
        let generation=get_int(p,"session_generation");
        if rows.get(&id).is_none_or(|(g,_)|*g<generation){
            rows.insert(id.clone(),(generation,format!("{} · {}",if code.is_empty(){&id}else{&code},name)));
        }
    }
    let mut out=vec![format!("PDA_READY tại lần đọc: {}",rows.len())];
    let mut names:Vec<_>=rows.into_values().map(|(_,s)|s).collect();names.sort();out.extend(names);Some(out)
}
pub fn reporter_rows(body:&[u8])->Option<Vec<crate::picker_admin::Row>>{
    let v:Value=serde_json::from_slice(body).ok()?;
    let schema=v.get("schema_version").and_then(Value::as_i64)?;
    let source=v.get("source")?.as_str()?;
    if !matches!((schema,source),(1,"AUTHENTICATED_REALTIME_SOCKET")|(2,"AUTHENTICATED_INTERACTIVE_SESSION")){return None;}
    let mut out=Vec::new();
    if let Some(raw)=v.get("sessions").filter(|v|!v.is_null()){
        let sessions=raw.as_array()?;
        for row in sessions{
            if out.len()>=300{break;}
            let val=|k:&str|row.get(k).and_then(Value::as_str).unwrap_or("");
            let role=val("role").trim().to_ascii_uppercase();let channel=val("channel").trim().to_ascii_uppercase();
            if !matches!(role.as_str(),"PICKER"|"REPORTER"|"ADMIN"|"PICKPACK_ADMIN"|"ROOT")||
                !matches!(channel.as_str(),"WEB"|"ANDROID")||role=="PICKER"&&channel=="ANDROID"{continue;}
            let (Some(code),Some(name),Some(version))=(clean(val("employee_code"),36),clean(val("display_name"),96),clean(val("app_version"),24))else{continue;};
            if code.is_empty()&&name.is_empty(){continue;}
            let connected=if schema==1{Some(true)}else{row.get("connected").and_then(Value::as_bool)};
            let state=match connected{Some(true)=>"Đã kết nối",Some(false)=>"Không kết nối",None=>"Chưa xác minh"};
            let generation=row.get("session_generation").and_then(|x|x.as_i64().or_else(||x.as_str()?.parse().ok())).unwrap_or(0);
            let target=if channel=="WEB"&&(schema==1||row.get("connected").and_then(Value::as_bool)==Some(true)){crate::remote_control::Target::web(val("user_id"),generation)}else{None};
            let contractor=clean(val("contractor_name"),96).unwrap_or_default();let login=clean(val("login_at"),64).unwrap_or_default();
            let at=local_time(session_ms(val("last_activity_at")));let action=clean(val("last_activity_type"),96).unwrap_or_default();
            let activity=if action.is_empty(){at}else{format!("{at} · {action}")};
            let d=detail(if channel=="WEB"{Filter::Web}else{Filter::Reporter},&contractor,&code,&name,&role,&format!("{version} / {channel}"),&login,&activity,state,&format!("{source} / {generation}"),connected);
            out.push((format!("{channel} · {role} · {code} {name} · {contractor} · {version} · {state} · {login} · {activity}"),None,target,Some(d)));
        }
    }else{
        for row in v.get("reporters")?.as_array()?{
            if out.len()>=100{break;}
            let val=|k:&str|row.get(k).and_then(Value::as_str).unwrap_or("");
            let channel=val("channel");if !matches!(channel,"ANDROID"|"WEB"|"ANDROID+WEB"){continue;}
            let (Some(code),Some(name),Some(a),Some(w))=(clean(val("employee_code"),36),clean(val("display_name"),96),clean(val("android_version"),24),clean(val("web_version"),24))else{continue;};
            if code.is_empty()&&name.is_empty(){continue;}
            let version=[(!a.is_empty()).then_some(a),(!w.is_empty()).then(||format!("Web {w}"))].into_iter().flatten().collect::<Vec<_>>().join(" / ");
            let d=detail(if channel=="WEB"{Filter::Web}else{Filter::Reporter},"",&code,&name,"REPORTER",&format!("{version} / {channel}"),"","","Chưa xác minh",source,None);
            out.push((format!("{channel} · REPORTER · {code} {name} · {version} · Chưa xác minh"),None,None,Some(d)));
        }
    }
    out.sort_by(|a,b|a.0.cmp(&b.0));Some(out)
}
pub fn reporter_lines(body:&[u8])->Option<Vec<String>>{Some(reporter_rows(body)?.into_iter().map(|r|r.0).collect())}
// E148 exact four-source result. Explicitly include an unavailable
// Web/Reporter source instead of silently hiding it from the failure list.
pub fn refresh_status(sources:[bool;4])->Vec<String>{
    let count=sources.iter().filter(|&&ok|ok).count();
    let mut out=vec![if count==4{"Đã làm mới đầy đủ 4/4 nguồn".into()}else{format!("Đã làm mới {count}/4 nguồn · có lỗi")}];
    for (name,ok) in ["Đồng bộ Agent","PDA","Web / Reporter","Agent"].into_iter().zip(sources){
        if !ok{out.push(format!("{name}: chưa xác minh được nguồn"));}
    }
    out
}
pub fn sync_lines(f:&Value)->Option<Vec<String>>{
    if get_int(f,"schema_version")!=4||get_int(f,"version")<=0{return None;}
    let (day,n)=crate::daily_summary::sync_totals(f)?;
    Some(vec![format!("Ngày {day} · nhận {} · xác nhận {} · lỗi {}",n.received,n.confirmed,n.errors)])
}
pub fn manual_fresh(at:i64,now:i64)->bool{
    at>0&&now.checked_sub(at).is_some_and(|age|(0..=300_000).contains(&age))
}
pub fn fleet_rows(rows:Vec<crate::presence::View>,instance:&str)->Vec<crate::picker_admin::Row>{
    fleet_rows_with_activity(rows,instance,|_,_|None)
}
pub fn fleet_rows_with_activity(mut rows:Vec<crate::presence::View>,instance:&str,
    activity:impl Fn(&str,&str)->Option<String>)->Vec<crate::picker_admin::Row>{
    fn rank(r:Role)->u8{match r{Role::Primary=>0,Role::NextA=>1,Role::NextB=>2,Role::DeepHibernate=>3}}
    rows.sort_by(|a,b|rank(a.role).cmp(&rank(b.role)).then(a.machine.cmp(&b.machine)));
    rows.into_iter().filter_map(|r|{
        let target=if r.presence.instance!=instance{crate::remote_control::Target::agent(&r.presence.instance,&r.user)}else{None};
        let user=if r.user.is_empty(){"—".into()}else{clean(&r.user,160)?};let machine=clean(&r.machine,160)?;
        let role=match r.role{Role::Primary=>"PRIMARY",Role::NextA=>"NEXT_A",Role::NextB=>"NEXT_B",Role::DeepHibernate=>"DEEP_HIBERNATE"};
        let state=if r.presence.wms_ready{"Web sẵn sàng"}else{"Web chưa sẵn sàng"};
        let build=if r.build>0{format!("v{}",r.build)}else{"--".into()};let at=local_time(Some(r.presence.heartbeat_ms));
        let observed=activity(&r.presence.instance,&r.user).unwrap_or_else(||"Chưa ghi nhận thao tác".into());
        let mut d=detail(Filter::Agent,"",&user,&machine,role,&format!("{build} / Agent"),"",&observed,state,"HA_FLEET",None);
        d.fleet=Some([user.clone(),machine.clone(),role.into(),state.into(),build.clone(),at.clone()]);
        Some((format!("AGENT · {user} · {machine} · {role} · {state} · {build} · {at} · {observed}"),None,target,Some(d)))
    }).collect()
}
#[cfg(test)]
mod tests{
    use super::*;use serde_json::json;
    #[test]fn filters_are_local_and_do_not_change_authority(){
        let rows=vec![("PDA · PICKER · E1 · Nhà thầu A".into(),None,None,None),("WEB · ADMIN · E2".into(),None,None,None),("AGENT · admin".into(),None,None,None),("ANDROID · REPORTER · E3".into(),None,None,None),("Chưa xác minh".into(),None,None,None)];
        assert_eq!(counts(&rows),[4,1,1,1,1]);assert!(visible(&rows[0].0,Filter::Picker,"nhà thầu"));
        assert!(!visible(&rows[0].0,Filter::Web,""));assert!(!visible(&rows[4].0,Filter::All,"abc"));
    }
    #[test]fn reporter_never_confuses_android_picker_or_missing_connection(){
        let b=json!({"schema_version":2,"source":"AUTHENTICATED_INTERACTIVE_SESSION","sessions":[
            {"role":"PICKER","channel":"ANDROID","employee_code":"P1","connected":true},
            {"role":"REPORTER","channel":"ANDROID","employee_code":"R1"},
            {"role":"ADMIN","channel":"WEB","employee_code":"A1","connected":false}]});
        let r=reporter_lines(&serde_json::to_vec(&b).unwrap()).unwrap();
        assert_eq!(r.len(),2);assert!(r.iter().any(|x|x.contains("R1")&&x.contains("Chưa xác minh")));
        assert!(r.iter().any(|x|x.contains("A1")&&x.contains("Không kết nối")));
        assert!(reporter_lines(br#"{"schema_version":2,"source":"OTHER","sessions":[]}"#).is_none());
    }
    #[test]fn reporter_caps_valid_rows_and_preserves_legacy_version(){
        let mut sessions=vec![json!({"role":"PICKER","channel":"ANDROID"});300];
        sessions.extend((0..301).map(|n|json!({"role":"REPORTER","channel":"WEB","employee_code":format!("R{n}"),"connected":true})));
        let mut v=json!({"schema_version":2,"source":"AUTHENTICATED_INTERACTIVE_SESSION","sessions":sessions});
        let rows=reporter_rows(v.to_string().as_bytes()).unwrap();assert_eq!(rows.len(),300);
        assert!(rows.iter().all(|r|r.1.is_none()));
        v["sessions"]=json!("invalid");v["reporters"]=json!([{"employee_code":"R1","channel":"ANDROID+WEB","android_version":"1.2","web_version":"3.4"}]);
        assert!(reporter_rows(v.to_string().as_bytes()).is_none());
        v.as_object_mut().unwrap().remove("sessions");
        let rows=reporter_rows(v.to_string().as_bytes()).unwrap();
        assert_eq!(rows.len(),1);assert!(rows[0].0.contains("1.2 / Web 3.4"));
        assert!(rows[0].1.is_none()&&rows[0].2.is_none());
    }
    #[test]fn v195_time_and_full_contact_scope(){
        for raw in ["2026-10-29 23:09:00","2026-10-29T23:09:00Z","2026-10-30T06:09:00+07:00"]{
            assert_eq!(local_time(session_ms(raw)),"30/10 06:09");
        }
        assert_eq!(local_time(session_ms("not-a-time")),"—");
        assert!(session_ms("2026-02-30T09:00:00Z").is_none());
        assert!(session_ms("2026-10-30T06:09:00+14:01").is_none());
        let t=crate::picker_admin::Target{user:"u".into(),uid:"uid".into(),generation:1,label:"Fixture".into()};
        let rows=vec![("PDA · PICKER · Fixture".into(),Some(t.clone()),None,None),("PDA · PICKER · Duplicate".into(),Some(t.clone()),None,None),plain("Web".into())];
        assert_eq!(all_picker_targets(&rows),vec![t]);
    }
    #[test]fn group_contact_uses_newest_unique_identity_and_never_retargets(){
        use crate::picker_admin::Target;
        let old=Target{user:"u".into(),uid:"old".into(),generation:1,label:"Fixture".into()};
        let new=Target{uid:"new".into(),generation:2,..old.clone()};
        let conflict=Target{uid:"other".into(),..new.clone()};
        let later=Target{generation:3,..new.clone()};
        let row=|t:Target|("Fixture".into(),Some(t),None,None);
        let active=all_picker_targets(&[row(old.clone()),row(new.clone()),row(old.clone())]);
        assert_eq!(active,vec![new.clone()]);
        assert!(selected_contact_targets(&[old.clone()],&active).is_empty());
        assert_eq!(selected_contact_targets(&[new.clone(),new.clone()],&active),active);
        assert!(all_picker_targets(&[row(new.clone()),row(conflict.clone())]).is_empty());
        assert_eq!(all_picker_targets(&[row(new),row(conflict),row(later.clone())]),vec![later]);
    }
    #[test]fn manual_snapshot_and_counter_read_reject_stale_or_malformed(){
        assert!(manual_fresh(100,300_100));assert!(!manual_fresh(100,300_101));assert!(!manual_fresh(100,99));assert!(!manual_fresh(0,100));
        let f=json!({"schema_version":{"integerValue":"4"},"version":{"integerValue":"1"},
            "counter_business_day":{"stringValue":"20261209"},"received_total":{"integerValue":"2"},
            "confirmed_total":{"integerValue":"1"},"error_total":{"integerValue":"1"}});
        assert!(sync_lines(&f).is_some());
        let mut bad=f;bad.as_object_mut().unwrap().remove("error_total");assert!(sync_lines(&bad).is_none());
        let f=json!({"schema_version":{"integerValue":"4"},"presence_source":{"stringValue":"ANDROID_SESSION_AUTHORITY"},
            "pickers":{"arrayValue":{"values":vec![json!({});2001]}}});
        assert!(picker_lines(&f).is_none());
    }
    #[test]fn fleet_activity_is_not_heartbeat(){
        let row=crate::presence::View{presence:crate::ha_election::Presence{instance:"one".into(),heartbeat_ms:1_800_000_000_000,wms_ready:true},
            user:"operator".into(),machine:"pc".into(),build:195,role:Role::Primary};
        let none=fleet_rows(vec![row.clone()],"one");
        assert_eq!(none[0].3.as_ref().unwrap().cells[6],"Chưa ghi nhận thao tác");
        let known=fleet_rows_with_activity(vec![row],"one",|id,owner|{
            assert_eq!(id,"one");assert_eq!(owner,"operator");Some("Tìm kiếm PickList".into())
        });
        assert_eq!(known[0].3.as_ref().unwrap().cells[6],"Tìm kiếm PickList");
        assert_ne!(known[0].3.as_ref().unwrap().fleet.as_ref().unwrap()[5],"Tìm kiếm PickList");
    }
    #[test]fn manual_refresh_reports_every_combination_of_four_sources(){
        for bits in 0u8..16{
            let sources=std::array::from_fn(|i|bits&(1<<i)!=0);
            let rows=refresh_status(sources);
            assert_eq!(rows.len(),1+(4-bits.count_ones()) as usize);
            assert!(rows[0].contains(&format!("{}/4",bits.count_ones())));
            assert_eq!(rows[0].contains("có lỗi"),bits!=15);
            assert_eq!(rows.iter().any(|r|r.starts_with("Web / Reporter:")),!sources[2]);
        }
    }
    #[test]fn picker_authority_only_and_empty_distinguished(){
        let f=json!({"schema_version":{"integerValue":"4"},"presence_source":{"stringValue":"ANDROID_SESSION_AUTHORITY"},"pickers":{"arrayValue":{}}});
        assert_eq!(picker_lines(&f).unwrap(),vec!["PDA_READY tại lần đọc: 0"]);
        assert!(picker_lines(&json!({})).is_none());
    }
}
