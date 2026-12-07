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
    let mut result=[0;5];for (label,_,_) in rows{
        if let Some(k)=kind(label){let i=Filter::ALL.iter().position(|v|*v==k).unwrap();result[i]+=1;result[0]+=1;}
    }result
}
pub fn picker_lines(f:&Value)->Option<Vec<String>>{
    if get_int(f,"schema_version")!=4||get_string(f,"presence_source")!="ANDROID_SESSION_AUTHORITY"{return None;}
    let a=f.pointer("/pickers/arrayValue")?.as_object()?;
    let empty=vec![];let values=match a.get("values"){None=>&empty,Some(v)=>v.as_array()?};
    let mut rows=std::collections::BTreeMap::<String,(i64,String)>::new();
    for row in values.iter().take(2000){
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
    if let Some(sessions)=v.get("sessions").and_then(Value::as_array){
        for row in sessions.iter().take(300){
            let val=|k:&str|row.get(k).and_then(Value::as_str).unwrap_or("");
            let role=val("role").trim().to_ascii_uppercase();let channel=val("channel").trim().to_ascii_uppercase();
            if !matches!(role.as_str(),"PICKER"|"REPORTER"|"ADMIN"|"PICKPACK_ADMIN"|"ROOT")||
                !matches!(channel.as_str(),"WEB"|"ANDROID")||role=="PICKER"&&channel=="ANDROID"{continue;}
            let (Some(code),Some(name),Some(version))=(clean(val("employee_code"),36),clean(val("display_name"),96),clean(val("app_version"),24))else{continue;};
            if code.is_empty()&&name.is_empty(){continue;}
            let state=if schema==1{"Đã kết nối"}else{match row.get("connected").and_then(Value::as_bool){Some(true)=>"Đã kết nối",Some(false)=>"Không kết nối",None=>"Chưa xác minh"}};
            let generation=row.get("session_generation").and_then(|x|x.as_i64().or_else(||x.as_str()?.parse().ok())).unwrap_or(0);
            let target=if channel=="WEB"&&(schema==1||row.get("connected").and_then(Value::as_bool)==Some(true)){crate::remote_control::Target::web(val("user_id"),generation)}else{None};
            let contractor=clean(val("contractor_name"),96).unwrap_or_default();let login=clean(val("login_at"),64).unwrap_or_default();
            out.push((format!("{channel} · {role} · {code} {name} · {contractor} · {version} · {state} · {login}"),None,target));
        }
    }else{
        for row in v.get("reporters")?.as_array()?.iter().take(100){
            let val=|k:&str|row.get(k).and_then(Value::as_str).unwrap_or("");
            let channel=val("channel");if !matches!(channel,"ANDROID"|"WEB"|"ANDROID+WEB"){continue;}
            let (Some(code),Some(name),Some(a),Some(w))=(clean(val("employee_code"),36),clean(val("display_name"),96),clean(val("android_version"),24),clean(val("web_version"),24))else{continue;};
            if code.is_empty()&&name.is_empty(){continue;}
            out.push((format!("{channel} · REPORTER · {code} {name} · {a} {w} · Chưa xác minh"),None,None));
        }
    }
    out.sort_by(|a,b|a.0.cmp(&b.0));Some(out)
}
pub fn reporter_lines(body:&[u8])->Option<Vec<String>>{Some(reporter_rows(body)?.into_iter().map(|r|r.0).collect())}
pub fn sync_lines(f:&Value)->Option<Vec<String>>{
    if get_int(f,"schema_version")!=4||get_int(f,"version")<=0{return None;}
    let day=clean(get_string(f,"counter_business_day"),32)?;
    Some(vec![format!("Ngày {day} · nhận {} · xác nhận {} · lỗi {}",get_int(f,"received_total").max(0),get_int(f,"confirmed_total").max(0),get_int(f,"error_total").max(0))])
}
pub fn fleet_rows(mut rows:Vec<crate::presence::View>,instance:&str)->Vec<crate::picker_admin::Row>{
    fn rank(r:Role)->u8{match r{Role::Primary=>0,Role::NextA=>1,Role::NextB=>2,Role::DeepHibernate=>3}}
    rows.sort_by(|a,b|rank(a.role).cmp(&rank(b.role)).then(a.machine.cmp(&b.machine)));
    rows.into_iter().filter_map(|r|{
        let target=if r.presence.instance!=instance{crate::remote_control::Target::agent(&r.presence.instance,&r.user)}else{None};
        Some((format!("AGENT · {} · {} · {:?} · {} · v{} · {}",clean(&r.user,160)?,clean(&r.machine,160)?,r.role,if r.presence.wms_ready{"Web sẵn sàng"}else{"Web chưa sẵn sàng"},r.build,crate::shared_schedule::hhmm(r.presence.heartbeat_ms)),None,target))
    }).collect()
}
#[cfg(test)]
mod tests{
    use super::*;use serde_json::json;
    #[test]fn filters_are_local_and_do_not_change_authority(){
        let rows=vec![("PDA · PICKER · E1 · Nhà thầu A".into(),None,None),("WEB · ADMIN · E2".into(),None,None),("AGENT · admin".into(),None,None),("ANDROID · REPORTER · E3".into(),None,None),("Chưa xác minh".into(),None,None)];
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
    #[test]fn picker_authority_only_and_empty_distinguished(){
        let f=json!({"schema_version":{"integerValue":"4"},"presence_source":{"stringValue":"ANDROID_SESSION_AUTHORITY"},"pickers":{"arrayValue":{}}});
        assert_eq!(picker_lines(&f).unwrap(),vec!["PDA_READY tại lần đọc: 0"]);
        assert!(picker_lines(&json!({})).is_none());
    }
}
