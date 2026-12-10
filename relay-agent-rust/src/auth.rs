//! v195 Program.cs Firebase password/refresh and D165PrivilegedAuth.cs
//! privileged code/login/reauth protocol. Server responses must come from
//! authenticated TLS transport to the existing registered endpoints.
//! JWT decoding here is a response-consistency check, not signature validation;
//! provider-side authentication/authorization and session CAS remain mandatory.
use serde_json::{json,Value};
use crate::session_gate::Session;

const PROJECT:&str="supra-inventory-beta";
const ADMIN:&str="ADMIN";
const PICKPACK:&str="PICKPACK_ADMIN";
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Endpoint { Password, Refresh, PrivilegedCode, PrivilegedLogin, PrivilegedReauth, PickerRevoke, RemoteIssue, RemoteClaim, WebKick, Gateway }
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Error { Network, Http(u16), InvalidLogin, InvalidProof, InvalidResponse, Unauthorized, GatewayUnavailable }
pub struct Response {pub status:u16,pub body:Value}
/// No Debug for credential-bearing payloads or session.
pub trait Transport{
    fn post(&mut self,endpoint:Endpoint,body:&Value,bearer:Option<&str>)->Result<Response,Error>;
}
pub struct AuthenticatedSession{
    pub id_token:String,pub refresh_token:String,pub firebase_uid:String,pub app_user_id:String,
    pub login_name:String,pub role:String,pub base_role:String,pub expires_at_ms:i64,
}
impl AuthenticatedSession{
    pub fn gate_session(&self)->Session<'_>{
        Session{firebase_uid:&self.firebase_uid,app_user_id:&self.app_user_id,role:&self.role,
            base_role:&self.base_role,id_token:&self.id_token}
    }
}
impl Drop for AuthenticatedSession{
    fn drop(&mut self){
        wipe_string(&mut self.id_token);wipe_string(&mut self.refresh_token);
    }
}
fn wipe_string(s:&mut String){
    unsafe{for b in s.as_bytes_mut(){std::ptr::write_volatile(b,0);}}
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}
fn wipe_value(v:&mut Value){
    match v{Value::String(s)=>wipe_string(s),Value::Object(o)=>o.values_mut().for_each(wipe_value),
        Value::Array(a)=>a.iter_mut().for_each(wipe_value),_=>{}}
}
struct Sensitive(Value);
impl Drop for Sensitive{fn drop(&mut self){wipe_value(&mut self.0);}}
fn str_field<'a>(v:&'a Value,k:&str)->&'a str{v.get(k).and_then(Value::as_str).unwrap_or("")}
fn int_field(v:&Value,k:&str,fallback:i64)->i64{
    v.get(k).and_then(|x|x.as_i64().or_else(||x.as_str()?.parse().ok())).unwrap_or(fallback)
}
fn allowed_role(role:&str,base:&str)->bool{role==base&&matches!(role,ADMIN|PICKPACK)}
pub fn privileged_login(value:&str)->Option<String>{
    let s=value.trim();
    let s=s.rsplit_once(':').filter(|(_,tail)|!tail.is_empty()).map(|(_,tail)|tail).unwrap_or(s);
    let s=s.trim().to_ascii_lowercase();
    if matches!(s.as_str(),"admin"|"tamnv2"|"vps"){Some(s)}else{None}
}
pub fn firebase_email(identifier:&str,role:&str)->Result<String,Error>{
    let s=identifier.trim().to_ascii_lowercase();
    if !(1..=64).contains(&s.len())||!s.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'_'|b'-')){
        return Err(Error::InvalidLogin);
    }
    let seed=s.trim_matches('-');
    let seed=&seed[..seed.len().min(44)];
    if seed.is_empty(){return Err(Error::InvalidLogin);}
    let prefix=match role{ADMIN=>"admin",PICKPACK=>"pickpack_admin",_=>return Err(Error::Unauthorized)};
    Ok(format!("{prefix}.{seed}@auth.supra.invalid"))
}
fn decode_payload(jwt:&str)->Result<Sensitive,Error>{
    let mut parts=jwt.split('.');
    let header=parts.next().ok_or(Error::InvalidResponse)?;
    let payload=parts.next().ok_or(Error::InvalidResponse)?;
    let signature=parts.next().ok_or(Error::InvalidResponse)?;
    if header.is_empty()||payload.is_empty()||signature.is_empty()||parts.next().is_some()||payload.len()>32768{
        return Err(Error::InvalidResponse);
    }
    let mut out=Vec::with_capacity(payload.len()*3/4);
    let (mut acc,mut bits)=(0u32,0u32);
    for b in payload.bytes(){
        let v=match b{b'A'..=b'Z'=>b-b'A',b'a'..=b'z'=>b-b'a'+26,b'0'..=b'9'=>b-b'0'+52,
            b'-'=>62,b'_'=>63,_=>return Err(Error::InvalidResponse)};
        acc=(acc<<6)|u32::from(v);bits+=6;
        if bits>=8{bits-=8;out.push((acc>>bits) as u8);acc&=(1<<bits)-1;}
    }
    if bits==6||acc!=0{return Err(Error::InvalidResponse);}
    let result=serde_json::from_slice(&out).map(Sensitive).map_err(|_|Error::InvalidResponse);
    for b in &mut out{unsafe{std::ptr::write_volatile(b,0);}}
    result
}
fn session_from_response(body:Value,login:&str,expected:Option<&str>,camel:bool,refresh:bool,now_ms:i64)
    ->Result<AuthenticatedSession,Error>{
    let mut body=Sensitive(body);
    let id_key=if camel{"idToken"}else{"id_token"};
    let refresh_key=if camel{"refreshToken"}else{"refresh_token"};
    let expires_key=if camel{"expiresIn"}else{"expires_in"};
    let id=str_field(&body.0,id_key);
    let claims=decode_payload(id)?;
    let c=&claims.0;
    let uid=str_field(c,"sub");
    let role=str_field(c,"app_role");
    let base=str_field(c,"app_base_role");
    let user=str_field(c,"app_user_id");
    if str_field(c,"aud")!=PROJECT||uid.trim().is_empty()||uid.encode_utf16().count()>128||
        !allowed_role(role,base)||user.trim().is_empty()||expected.is_some_and(|r|role!=r)||
        str_field(&body.0,refresh_key).trim().is_empty(){return Err(Error::Unauthorized);}
    let local_id=str_field(&body.0,"localId");
    if camel&&!local_id.is_empty()&&local_id!=uid{return Err(Error::Unauthorized);}
    let expires=int_field(&body.0,expires_key,3600);
    let seconds=if refresh{expires.saturating_sub(60)}else{expires.max(60)};
    let take=|v:&mut Value,k:&str|v.get_mut(k).map(|x|match x.take(){Value::String(s)=>s,_=>String::new()}).unwrap_or_default();
    Ok(AuthenticatedSession{id_token:take(&mut body.0,id_key),refresh_token:take(&mut body.0,refresh_key),
        firebase_uid:uid.into(),app_user_id:user.into(),login_name:login.into(),role:role.into(),base_role:base.into(),
        expires_at_ms:now_ms.saturating_add(seconds.saturating_mul(1000))})
}
fn successful(status:u16)->bool{(200..300).contains(&status)}
fn gateway_first(t:&mut impl Transport,endpoint:Endpoint,action:&str,body:Value,bearer:Option<&str>)->Result<Response,Error>{
    let mut body=Sensitive(body);
    match t.post(endpoint,&body.0,bearer){
        Ok(r)=>Ok(r),
        Err(Error::Network)=>{
            body.0["action"]=json!(action);
            if let Some(token)=bearer{body.0["id_token"]=json!(token);}
            gateway_response(t.post(Endpoint::Gateway,&body.0,None)?)
        },
        Err(e)=>Err(e),
    }
}
// The existing Apps Script proxy emits ok:true only after Worker success.
 // Outer denial cannot be overridden by a body field; malformed inner status
 // cannot be interpreted as successful transport.
fn gateway_response(mut r:Response)->Result<Response,Error>{
    if !successful(r.status){return Ok(r);}
    if let Some(v)=r.body.get("worker_status"){
        let status=v.as_u64().or_else(||v.as_str()?.parse::<u64>().ok())
            .filter(|s|(100..=599).contains(s)).ok_or(Error::InvalidResponse)?;
        r.status=status as u16;
    }
    if successful(r.status)&&r.body.get("ok").and_then(Value::as_bool)!=Some(true){
        return Err(Error::InvalidResponse);
    }
    Ok(r)
}
/// D161 Worker authority; the existing Office proxy is a transport fallback
/// only. No fallback on a direct HTTP denial, malformed receipt or stale actor.
pub(crate) fn bulk_picker_with(s:&AuthenticatedSession,id:Option<&str>,now:i64,
    direct:impl FnOnce()->Result<Response,Error>,gateway:&mut impl Transport,
    mut current:impl FnMut()->bool)->Result<crate::picker_admin::BulkOutcome,Error>{
    use crate::picker_admin as a;
    if !a::bulk_privileged(s)||s.id_token.is_empty()||s.expires_at_ms<=now{return Err(Error::Unauthorized);}
    if id.is_some_and(|id|!a::bulk_id(id)){return Err(Error::InvalidProof);}
    let r=match direct(){
        Ok(r)=>r,
        Err(Error::Network)=>{
            if !current(){return Err(Error::Unauthorized);}
            let mut body=Sensitive(json!({"action":if id.is_some(){"agent_picker_revoke_all"}else{"agent_picker_revoke_all_preview"},"id_token":s.id_token}));
            if let Some(id)=id{body.0["request_id"]=json!(id);}
            gateway_response(gateway.post(Endpoint::Gateway,&body.0,None)?)?
        },
        Err(e)=>return Err(e),
    };
    if r.status!=200{return Err(Error::Http(r.status));}
    if !gateway_ok(&r){return Err(Error::InvalidResponse);}
    let bytes=serde_json::to_vec(&r.body).map_err(|_|Error::InvalidResponse)?;
    match id{Some(id)=>a::bulk_receipt(&bytes,id),None=>a::bulk_preview(&bytes).map(a::BulkOutcome::Preview)}
        .ok_or(Error::InvalidResponse)
}
fn gateway_ok(r:&Response)->bool{
    // Do not let a body flag override an HTTP denial; same stricter receipt
    // fence as E453. A malformed optional flag is not an affirmative receipt.
    successful(r.status)&&r.body.get("ok").is_none_or(|v|v.as_bool()==Some(true))
}
fn definitive_refresh_denial(r:&Response)->bool{
    // v195 Program.cs IsDefinitiveAgentAuthFailure: only these provider
    // denial reasons on 400/401/403 expire the local session. Never log
    // or retain the provider's response detail.
    if !matches!(r.status,400|401|403){return false;}
    let detail=r.body.get("error");
    let messages=[detail.and_then(|v|v.get("message")).and_then(Value::as_str),
        detail.and_then(Value::as_str),r.body.get("error_description").and_then(Value::as_str),
        r.body.get("message").and_then(Value::as_str)];
    const REASONS:[&str;6]=["INVALID_REFRESH_TOKEN","INVALID_GRANT","TOKEN_EXPIRED",
        "USER_DISABLED","INVALID_ID_TOKEN","CREDENTIAL_TOO_OLD"];
    messages.into_iter().flatten().any(|m|{
        let upper=m.to_ascii_uppercase();
        REASONS.iter().any(|reason|upper.contains(*reason))
    })
}
pub fn revoke_picker(t:&mut impl Transport,s:&AuthenticatedSession,target:&crate::picker_admin::Target,instance:&str,id:&str)->Result<i64,Error>{
    if !allowed_role(&s.role,&s.base_role)||s.id_token.is_empty(){return Err(Error::Unauthorized);}
    let body=crate::picker_admin::body(target,instance,id).ok_or(Error::InvalidProof)?;
    let r=gateway_first(t,Endpoint::PickerRevoke,"agent_picker_revoke_one",body,Some(&s.id_token))?;
    if !successful(r.status){return Err(Error::Http(r.status));}
    crate::picker_admin::receipt(&r.body,target,id).ok_or(Error::InvalidResponse)
}
pub fn request_code(t:&mut impl Transport,identifier:&str)->Result<(),Error>{
    let username=privileged_login(identifier).ok_or(Error::InvalidLogin)?;
    let r=gateway_first(t,Endpoint::PrivilegedCode,"request_privileged_auth_code",json!({"username":username}),None)?;
    if gateway_ok(&r){Ok(())}else{Err(Error::Http(r.status))}
}
pub fn login(t:&mut impl Transport,identifier:&str,password:&str,preferred_role:Option<&str>,now_ms:i64)
    ->Result<AuthenticatedSession,Error>{
    if identifier.trim().is_empty()||password.is_empty(){return Err(Error::InvalidLogin);}
    if let Some(username)=privileged_login(identifier){
        let r=gateway_first(t,Endpoint::PrivilegedLogin,"privileged_agent_login",
            json!({"username":username,"password":password}),None)?;
        if !gateway_ok(&r){return Err(Error::Http(r.status));}
        return session_from_response(r.body,&username,None,false,false,now_ms);
    }
    if password.trim().is_empty(){return Err(Error::InvalidProof);}
    let roles=if preferred_role==Some(PICKPACK){[PICKPACK,ADMIN]}else{[ADMIN,PICKPACK]};
    for role in roles{
        let payload=Sensitive(json!({"email":firebase_email(identifier,role)?,"password":password,"returnSecureToken":true}));
        let r=t.post(Endpoint::Password,&payload.0,None)?;
        if r.status==400{continue;}
        if !successful(r.status){return Err(Error::Http(r.status));}
        return session_from_response(r.body,identifier.trim(),Some(role),true,false,now_ms);
    }
    Err(Error::Http(400))
}
pub fn refresh(t:&mut impl Transport,login_name:&str,refresh_token:&str,now_ms:i64)->Result<AuthenticatedSession,Error>{
    if refresh_token.trim().is_empty(){return Err(Error::InvalidProof);}
    let body=Sensitive(json!({"grant_type":"refresh_token","refresh_token":refresh_token}));
    let r=t.post(Endpoint::Refresh,&body.0,None)?;
    if definitive_refresh_denial(&r){return Err(Error::Unauthorized);}
    if !successful(r.status){return Err(Error::Http(r.status));}
    session_from_response(r.body,login_name,None,false,true,now_ms)
}
pub fn reauth_privileged(t:&mut impl Transport,session:&AuthenticatedSession,proof:&str)->Result<bool,Error>{
    if privileged_login(&session.login_name).is_none()||proof.is_empty()||proof.encode_utf16().count()>1024{return Err(Error::InvalidProof);}
    if !allowed_role(&session.role,&session.base_role)||session.id_token.is_empty(){return Err(Error::Unauthorized);}
    let r=gateway_first(t,Endpoint::PrivilegedReauth,"privileged_agent_reauth",
        json!({"proof":proof}),Some(&session.id_token))?;
    // v195 requires HTTP success AND a verified receipt. The optional ok
    // field may deny success, never override a denial or missing receipt.
    Ok(successful(r.status)&&str_field(&r.body,"status").eq_ignore_ascii_case("verified")&&
        r.body.get("ok").is_none_or(|v|v.as_bool()==Some(true)))
}
pub struct RemoteProof(String);
impl RemoteProof{pub fn new(value:String)->Self{Self(value)}}
impl Drop for RemoteProof{fn drop(&mut self){wipe_string(&mut self.0);}}
pub fn issue_remote(t:&mut impl Transport,s:&AuthenticatedSession,instance:&str,target:&crate::remote_control::Target,action:Option<crate::remote_control::Action>,proof:&RemoteProof)->Result<(),Error>{
    use crate::remote_control::Target;
    if !allowed_role(&s.role,&s.base_role)||s.id_token.is_empty()||proof.0.trim().is_empty()||proof.0.encode_utf16().count()>1024||!target.valid(){return Err(Error::Unauthorized);}
    let (endpoint,body)=match (target,action){
        (Target::Web{user,generation},None)=>(Endpoint::WebKick,json!({"user_id":user,"session_generation":generation,"proof":proof.0})),
        (Target::Agent{instance:target,login},Some(action)) if target!=instance&&privileged_login(&s.login_name).is_some()=>
            (Endpoint::RemoteIssue,json!({"target_agent_id":target,"target_agent_user_id":login,"action":action.wire(),"proof":proof.0})),
        _=>return Err(Error::Unauthorized),
    };
    let body=Sensitive(body);let r=t.post(endpoint,&body.0,Some(&s.id_token))?;
    if !successful(r.status){return Err(Error::Http(r.status));}
    if crate::remote_control::issue_receipt(&r.body,target){Ok(())}else{Err(Error::InvalidResponse)}
}
pub fn claim_remote(t:&mut impl Transport,s:&AuthenticatedSession,instance:&str,h:&crate::remote_control::Hint,now:i64)->Result<crate::remote_control::Permit,Error>{
    if !allowed_role(&s.role,&s.base_role)||privileged_login(&s.login_name).is_none()||s.id_token.is_empty()||h.target!=instance||h.expires<=now||!crate::remote_control::command_id(&h.id){return Err(Error::Unauthorized);}
    let r=t.post(Endpoint::RemoteClaim,&json!({"command_id":h.id,"agent_instance_id":instance}),Some(&s.id_token))?;
    if !successful(r.status){return Err(Error::Http(r.status));}
    crate::remote_control::Permit::from_receipt(&r.body,h,s,instance,now).ok_or(Error::InvalidResponse)
}
#[cfg(test)]
mod tests{
    use super::*;
    use std::collections::VecDeque;
    fn token(role:&str,base:&str,project:&str)->String{
        let bytes=serde_json::to_vec(&json!({"sub":"test-uid","aud":project,"app_role":role,"app_base_role":base,"app_user_id":"test-user"})).unwrap();
        let chars=b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut out=String::new();let(mut acc,mut bits)=(0u32,0u32);
        for b in bytes{acc=(acc<<8)|u32::from(b);bits+=8;while bits>=6{bits-=6;out.push(chars[((acc>>bits)&63) as usize] as char);}}
        if bits>0{out.push(chars[((acc<<(6-bits))&63) as usize] as char);}
        format!("synthetic.{out}.signature")
    }
    fn response(role:&str,base:&str,project:&str,camel:bool)->Response{
        let jwt=token(role,base,project);
        Response{status:200,body:if camel{json!({"idToken":jwt,"refreshToken":"synthetic-refresh","expiresIn":"3600","localId":"test-uid"})}
            else{json!({"id_token":jwt,"refresh_token":"synthetic-refresh","expires_in":"3600"})}}
    }
    struct Fake{replies:VecDeque<Result<Response,Error>>,calls:Vec<(Endpoint,Value)>}
    impl Transport for Fake{
        fn post(&mut self,e:Endpoint,b:&Value,_:Option<&str>)->Result<Response,Error>{
            self.calls.push((e,b.clone()));self.replies.pop_front().unwrap()
        }
    }
    fn fake(r:Vec<Result<Response,Error>>)->Fake{Fake{replies:r.into(),calls:vec![]}}
    #[test]fn ordinary_role_probe_only_on_http_400(){
        let mut f=fake(vec![Ok(Response{status:400,body:Value::Null}),Ok(response(PICKPACK,PICKPACK,PROJECT,true))]);
        let s=login(&mut f,"Example","synthetic",None,0).unwrap();
        assert_eq!(s.role,PICKPACK);assert_eq!(f.calls[0].1["email"],"admin.example@auth.supra.invalid");
        assert_eq!(f.calls[1].1["email"],"pickpack_admin.example@auth.supra.invalid");
        let mut f=fake(vec![Ok(Response{status:403,body:Value::Null})]);
        assert_eq!(login(&mut f,"Example","synthetic",None,0).err(),Some(Error::Http(403)));assert_eq!(f.calls.len(),1);
    }
    #[test]fn preferred_role_reduces_probe_without_granting_authority(){
        let mut f=fake(vec![Ok(response(PICKPACK,PICKPACK,PROJECT,true))]);
        assert_eq!(login(&mut f,"Example","synthetic",Some(PICKPACK),0).unwrap().role,PICKPACK);
        assert_eq!(f.calls.len(),1);assert_eq!(f.calls[0].1["email"],"pickpack_admin.example@auth.supra.invalid");
        let mut f=fake(vec![Ok(Response{status:400,body:Value::Null}),Ok(response(ADMIN,ADMIN,PROJECT,true))]);
        assert_eq!(login(&mut f,"Example","synthetic",Some(PICKPACK),0).unwrap().role,ADMIN);
        assert_eq!(f.calls.len(),2);assert_eq!(f.calls[1].1["email"],"admin.example@auth.supra.invalid");
        let mut f=fake(vec![Ok(response(ADMIN,ADMIN,PROJECT,true))]);
        assert_eq!(login(&mut f,"Example","synthetic",Some(PICKPACK),0).err(),Some(Error::Unauthorized));
        assert_eq!(f.calls.len(),1);
    }
    #[test]fn privileged_roles_normalize_and_route_code_login_and_reauth(){
        for (name,expected) in [(" ADMIN ","admin"),("agent:TaMnV2","tamnv2"),("VPS","vps")]{
            let mut f=fake(vec![Ok(Response{status:200,body:json!({"ok":true})}),Ok(response(ADMIN,ADMIN,PROJECT,false)),Ok(Response{status:200,body:json!({"status":"verified"})})]);
            assert_eq!(request_code(&mut f,name),Ok(()));
            let session=login(&mut f,name,"fixture",None,100).unwrap();
            assert_eq!(session.login_name,expected);
            assert_eq!(reauth_privileged(&mut f,&session,"fixture"),Ok(true));
            assert_eq!(f.calls.len(),3);
            assert_eq!(f.calls[0].0,Endpoint::PrivilegedCode);
            assert_eq!(f.calls[0].1["username"],expected);
            assert_eq!(f.calls[1].0,Endpoint::PrivilegedLogin);
            assert_eq!(f.calls[1].1["username"],expected);
            assert_eq!(f.calls[2].0,Endpoint::PrivilegedReauth);
            assert_eq!(f.calls[2].1["proof"],"fixture");
        }
        let mut f=fake(vec![]);
        assert_eq!(request_code(&mut f,"ordinary"),Err(Error::InvalidLogin));
        assert!(f.calls.is_empty());
        let mut f=fake(vec![Ok(response(ADMIN,ADMIN,PROJECT,false))]);
        let mut session=login(&mut f,"vps","fixture",None,0).unwrap();
        session.base_role="invalid".into();
        assert_eq!(reauth_privileged(&mut f,&session,"fixture"),Err(Error::Unauthorized));
        session.base_role=ADMIN.into();session.id_token.clear();
        assert_eq!(reauth_privileged(&mut f,&session,"fixture"),Err(Error::Unauthorized));
        assert_eq!(f.calls.len(),1);
    }
    #[test]fn privileged_only_transport_failure_falls_back(){
        let mut receipt=response(ADMIN,ADMIN,PROJECT,false);receipt.body["ok"]=json!(true);
        let mut f=fake(vec![Err(Error::Network),Ok(receipt)]);
        let s=login(&mut f,"VPS","synthetic",None,0).unwrap();
        assert_eq!(s.login_name,"vps");assert_eq!(f.calls[0].0,Endpoint::PrivilegedLogin);
        assert_eq!(f.calls[1].0,Endpoint::Gateway);assert_eq!(f.calls[1].1["action"],"privileged_agent_login");
        let mut f=fake(vec![Ok(Response{status:401,body:Value::Null})]);
        assert_eq!(login(&mut f,"VPS","synthetic",None,0).err(),Some(Error::Http(401)));assert_eq!(f.calls.len(),1);
    }
    #[test]fn picker_revoke_transport_fallback_and_exact_receipt(){
        let t=crate::picker_admin::Target{user:"test-user".into(),uid:"test-uid".into(),generation:5,label:"test".into()};
        let id="single-0123456789abcdef0123456789abcdef";
        let s=AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"synthetic".into(),firebase_uid:"operator".into(),app_user_id:"operator".into(),login_name:"test".into(),role:ADMIN.into(),base_role:ADMIN.into(),expires_at_ms:1000};
        let receipt=json!({"status":"android_session_revoked","user_id":t.user,"firebase_uid":t.uid,"request_id":id,"revoked_generation":6,"session_signal":"PUBLISHED_AFTER_AUTHORITY","ok":true});
        let mut f=fake(vec![Err(Error::Network),Ok(Response{status:200,body:receipt})]);
        assert_eq!(revoke_picker(&mut f,&s,&t,"synthetic-instance",id),Ok(6));
        assert_eq!(f.calls[0].0,Endpoint::PickerRevoke);assert_eq!(f.calls[1].0,Endpoint::Gateway);
        assert_eq!(f.calls[0].1["request_id"],f.calls[1].1["request_id"]);
        let mut f=fake(vec![Ok(Response{status:403,body:Value::Null})]);
        assert_eq!(revoke_picker(&mut f,&s,&t,"synthetic-instance",id),Err(Error::Http(403)));assert_eq!(f.calls.len(),1);
    }
    #[test]fn privileged_reauth_requires_success_and_verified_receipt(){
        let s=AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"synthetic".into(),firebase_uid:"test-uid".into(),app_user_id:"test-user".into(),login_name:"vps".into(),role:ADMIN.into(),base_role:ADMIN.into(),expires_at_ms:1000};
        for (status,body,expected) in [
            (200,json!({"status":"verified","ok":true}),true),
            (200,json!({"status":"VERIFIED"}),true),
            (200,json!({"status":"verified","ok":false}),false),
            (200,json!({"status":"verified","ok":null}),false),
            (200,json!({"status":"verified","ok":"invalid"}),false),
            (200,json!({"ok":true}),false),
            (403,json!({"status":"verified","ok":true}),false),
            (500,json!({"status":"verified","ok":true}),false),
        ]{
            let mut f=fake(vec![Ok(Response{status,body})]);
            assert_eq!(reauth_privileged(&mut f,&s,"synthetic-proof"),Ok(expected));
            assert_eq!(f.calls.len(),1);
            assert_eq!(f.calls[0].0,Endpoint::PrivilegedReauth);
        }
        let mut f=fake(vec![Err(Error::Network),Ok(Response{status:200,body:json!({"worker_status":403,"status":"verified","ok":true})})]);
        assert_eq!(reauth_privileged(&mut f,&s,"synthetic-proof"),Ok(false));
        assert_eq!(f.calls.len(),2);
        let mut f=fake(vec![Err(Error::Network),Ok(Response{status:200,body:json!({"worker_status":200,"status":"verified","ok":true})})]);
        assert_eq!(reauth_privileged(&mut f,&s,"synthetic-proof"),Ok(true));
        assert_eq!(f.calls[1].0,Endpoint::Gateway);
    }
    #[test]fn privileged_code_and_login_reject_denied_or_malformed_receipts(){
        for (status,flag) in [(403,json!(true)),(500,json!(true)),(200,json!("true")),(200,Value::Null),(200,json!(false))]{
            let mut f=fake(vec![Ok(Response{status,body:json!({"ok":flag.clone()})})]);
            assert_eq!(request_code(&mut f,"vps"),Err(Error::Http(status)));
            let mut denied=response(ADMIN,ADMIN,PROJECT,false);
            denied.status=status;denied.body["ok"]=flag;
            let mut f=fake(vec![Ok(denied)]);
            assert_eq!(login(&mut f,"vps","synthetic",None,0).err(),Some(Error::Http(status)));
            assert_eq!(f.calls.len(),1);
        }
        let mut f=fake(vec![Ok(Response{status:200,body:json!({"ok":true})})]);
        assert_eq!(request_code(&mut f,"vps"),Ok(()));
        let mut f=fake(vec![Err(Error::Network),Ok(Response{status:200,body:json!({"worker_status":403,"ok":true})})]);
        assert_eq!(request_code(&mut f,"vps"),Err(Error::Http(403)));
    }
    #[test]fn gateway_outer_denial_and_invalid_status_never_admit(){
        let mut f=fake(vec![Err(Error::Network),Ok(Response{status:403,body:json!({"worker_status":200,"ok":true})})]);
        assert_eq!(request_code(&mut f,"vps"),Err(Error::Http(403)));
        for status in [json!(null),json!("bad"),json!(99),json!(600),json!(65536)]{
            let mut f=fake(vec![Err(Error::Network),Ok(Response{status:200,body:json!({"worker_status":status,"ok":true})})]);
            assert_eq!(request_code(&mut f,"vps"),Err(Error::InvalidResponse));
        }
        for body in [json!({}),json!({"ok":false}),json!({"ok":"true"})]{
            let mut f=fake(vec![Err(Error::Network),Ok(Response{status:200,body})]);
            assert_eq!(request_code(&mut f,"vps"),Err(Error::InvalidResponse));
        }
    }
    #[test]fn bulk_gateway_preserves_authority_and_idempotency(){
        use crate::picker_admin::BulkOutcome;
        let mut s=AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"synthetic".into(),firebase_uid:"operator".into(),app_user_id:"operator".into(),login_name:"vps".into(),role:ADMIN.into(),base_role:ADMIN.into(),expires_at_ms:1000};
        let id="bulk-0123456789abcdef0123456789abcdef";
        let mut f=fake(vec![Ok(Response{status:200,body:json!({"ok":true,"authenticated_picker_android_sessions":7})})]);
        assert_eq!(bulk_picker_with(&s,None,0,||Err(Error::Network),&mut f,||true),Ok(BulkOutcome::Preview(7)));
        assert_eq!(f.calls[0].1["action"],"agent_picker_revoke_all_preview");
        assert!(f.calls[0].1.get("request_id").is_none());
        let body=json!({"ok":true,"status":"bulk_picker_android_sessions_revoked","request_id":id,"affected":7,"idempotent_replay":true});
        let mut f=fake(vec![Ok(Response{status:200,body:body.clone()})]);
        assert_eq!(bulk_picker_with(&s,Some(id),0,||Err(Error::Network),&mut f,||true),Ok(BulkOutcome::Applied{affected:7,replay:true}));
        assert_eq!(f.calls[0].1["request_id"],id);
        assert_eq!(f.calls[0].1["action"],"agent_picker_revoke_all");
        let mut f=fake(vec![]);
        for status in [401,403,500]{
            assert_eq!(bulk_picker_with(&s,Some(id),0,||Ok(Response{status,body:Value::Null}),&mut f,||true),Err(Error::Http(status)));
        }
        assert_eq!(bulk_picker_with(&s,Some(id),0,||Err(Error::Network),&mut f,||false),Err(Error::Unauthorized));
        assert!(f.calls.is_empty());
        let mut wrong=body;wrong["request_id"]=json!("bulk-ffffffffffffffffffffffffffffffff");
        let mut f=fake(vec![Ok(Response{status:200,body:wrong})]);
        assert_eq!(bulk_picker_with(&s,Some(id),0,||Err(Error::Network),&mut f,||true),Err(Error::InvalidResponse));
        s.login_name="ordinary".into();
        let mut f=fake(vec![]);
        assert_eq!(bulk_picker_with(&s,None,0,||panic!("must not call"),&mut f,||true),Err(Error::Unauthorized));
    }
    #[test]fn refresh_distinguishes_revocation_from_transient_or_unspecified_denial(){
        for code in ["INVALID_REFRESH_TOKEN","invalid_grant","TOKEN_EXPIRED","USER_DISABLED","INVALID_ID_TOKEN","CREDENTIAL_TOO_OLD"]{
            let mut f=fake(vec![Ok(Response{status:400,body:json!({"error":{"message":code}})})]);
            assert_eq!(refresh(&mut f,"test","synthetic",0).err(),Some(Error::Unauthorized));
        }
        for (status,body) in [(403,json!({"error":{"message":"PERMISSION_DENIED"}})),
            (429,json!({"error":{"message":"TOKEN_EXPIRED"}})),(503,json!({"error":"INVALID_GRANT"})),(400,Value::Null)]{
            let mut f=fake(vec![Ok(Response{status,body})]);
            assert_eq!(refresh(&mut f,"test","synthetic",0).err(),Some(Error::Http(status)));
        }
        let mut f=fake(vec![Err(Error::Network)]);
        assert_eq!(refresh(&mut f,"test","synthetic",0).err(),Some(Error::Network));
    }
    #[test]fn refresh_and_role_project_checks(){
        let mut f=fake(vec![Ok(response(ADMIN,ADMIN,PROJECT,false))]);
        let s=refresh(&mut f,"example","synthetic",1000).unwrap();assert_eq!(s.expires_at_ms,3541000);
        for (r,b,p) in [(ADMIN,"PICKER",PROJECT),(ADMIN,ADMIN,"other"),("PICKER","PICKER",PROJECT)]{
            let mut f=fake(vec![Ok(response(r,b,p,false))]);
            assert_eq!(refresh(&mut f,"example","synthetic",0).err(),Some(Error::Unauthorized));
        }
    }
}
