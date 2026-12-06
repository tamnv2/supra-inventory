//! Integrate authenticated provider response with the shared v195 session gate.
//! Do not start Agent runtime until this function returns an authenticated,
//! successfully claimed session. Restore never replaces another instance.
use crate::{auth::{self,AuthenticatedSession},session_gate::{self,Claim,Store,GateError}};
#[derive(Debug,PartialEq,Eq)]
pub enum Error<E>{
    Auth(auth::Error), Gate(GateError<E>), Cancelled, Conflict, SessionChanged,
}
pub fn login_and_claim<A:auth::Transport,S:Store>(
    auth_transport:&mut A,store:&mut S,identifier:&str,password:&str,
    preferred_role:Option<&str>,instance:&str,machine:&str,mut now_ms:impl FnMut()->i64,
    mut confirm_replacement:impl FnMut(&str)->bool,
)->Result<AuthenticatedSession,Error<S::Error>>{
    let next=auth::login(auth_transport,identifier,password,preferred_role,now_ms())
        .map_err(Error::Auth)?;
    let session=next.gate_session();
    match session_gate::claim(store,&session,instance,machine,&mut now_ms,false).map_err(Error::Gate)?{
        Claim::Claimed=>Ok(next),
        Claim::Conflict{existing_instance}=>{
            if !confirm_replacement(&existing_instance){return Err(Error::Cancelled);}
            match session_gate::claim(store,&session,instance,machine,&mut now_ms,true).map_err(Error::Gate)?{
                Claim::Claimed=>Ok(next),
                Claim::Conflict{..}=>Err(Error::Conflict),
            }
        }
    }
}
pub fn restore_and_claim<A:auth::Transport,S:Store>(
    auth_transport:&mut A,store:&mut S,login_name:&str,refresh_token:&str,
    instance:&str,machine:&str,mut now_ms:impl FnMut()->i64,
)->Result<AuthenticatedSession,Error<S::Error>>{
    let next=auth::refresh(auth_transport,login_name,refresh_token,now_ms()).map_err(Error::Auth)?;
    match session_gate::claim(store,&next.gate_session(),instance,machine,&mut now_ms,false).map_err(Error::Gate)?{
        Claim::Claimed=>Ok(next),
        Claim::Conflict{..}=>Err(Error::Conflict),
    }
}
/// Shared gate recheck, independent of local version. Never infer session
/// validity from an encrypted file, username or locally cached role.
pub fn require_current<S:Store>(store:&mut S,session:&AuthenticatedSession,instance:&str)->Result<(),Error<S::Error>>{
    if session_gate::is_current(store,&session.gate_session(),instance).map_err(Error::Gate)?{Ok(())}
    else{Err(Error::SessionChanged)}
}
#[cfg(test)]
mod tests{
    use super::*;
    use crate::session_gate::{Record,Precondition,Session};
    use serde_json::{json,Value};
    struct Auth;
    impl auth::Transport for Auth{
        fn post(&mut self,e:auth::Endpoint,_:&Value,_:Option<&str>)->Result<auth::Response,auth::Error>{
            assert!(matches!(e,auth::Endpoint::PrivilegedLogin|auth::Endpoint::Refresh));
            // Synthetic response claims only; no real credentials or network.
            let text=r#"{"sub":"synthetic","aud":"supra-inventory-beta","app_role":"ADMIN","app_base_role":"ADMIN","app_user_id":"synthetic"}"#;
            let alphabet=b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
            let mut encoded=String::new();
            for chunk in text.as_bytes().chunks(3){
                let n=(u32::from(chunk[0])<<16)|(u32::from(*chunk.get(1).unwrap_or(&0))<<8)|u32::from(*chunk.get(2).unwrap_or(&0));
                for i in 0..chunk.len()+1{encoded.push(alphabet[((n>>(18-6*i))&63)as usize]as char);}
            }
            Ok(auth::Response{status:200,body:json!({"id_token":format!("test.{encoded}.sig"),"refresh_token":"synthetic","expires_in":3600})})
        }
    }
    struct Shared { record:Option<Record>,writes:usize }
    impl Store for Shared{
        type Error=();
        fn read(&mut self,_:&Session<'_>)->Result<Option<Record>,()>{Ok(self.record.clone())}
        fn claim_cas(&mut self,_:&Session<'_>,instance:&str,_:&str,_:i64,condition:Precondition<'_>)->Result<bool,()>{
            match (&self.record,condition){
                (None,Precondition::Absent)=>{},
                (Some(r),Precondition::Revision(rev)) if r.update_time==rev=>{},
                _=>return Ok(false),
            }
            self.writes+=1;
            self.record=Some(Record{agent_instance_id:instance.into(),update_time:self.writes.to_string()});
            Ok(true)
        }
        fn release_cas(&mut self,_:&Session<'_>,_:&str)->Result<(),()>{panic!("not used")}
    }
    fn legacy()->Shared{Shared{record:Some(Record{agent_instance_id:"v195".into(),update_time:"0".into()}),writes:0}}
    #[test]fn cancel_does_not_replace_legacy_session(){
        let mut store=legacy();
        assert_eq!(login_and_claim(&mut Auth,&mut store,"vps","synthetic",None,"v2","pc",||100,|id|{
            assert_eq!(id,"v195");false
        }).err(),Some(Error::Cancelled));
        assert_eq!(store.writes,0);assert_eq!(store.record.unwrap().agent_instance_id,"v195");
    }
    #[test]fn explicit_replacement_and_old_instance_blocked(){
        let mut store=legacy();
        let session=login_and_claim(&mut Auth,&mut store,"vps","synthetic",None,"v2","pc",||100,|_|true).unwrap();
        assert_eq!(store.writes,1);
        assert_eq!(require_current(&mut store,&session,"v195"),Err(Error::SessionChanged));
        assert_eq!(require_current(&mut store,&session,"v2"),Ok(()));
    }
    #[test]fn restore_cannot_take_over_another_version(){
        let mut store=legacy();
        assert_eq!(restore_and_claim(&mut Auth,&mut store,"vps","synthetic","v2","pc",||100).err(),Some(Error::Conflict));
        assert_eq!(store.writes,0);
        assert!(restore_and_claim(&mut Auth,&mut store,"vps","synthetic","v195","pc",||100).is_ok());
    }
}
