//! Windows Agent session lifecycle, bound to existing provider adapters and
//! isolated v2 persistence. No runtime starts simply because DPAPI exists.
//! UI must serialize these operations on its worker and stop HA/Confirm/SKU
//! before invoking protected logout. No automatic login replacement.
#![cfg(windows)]
use crate::{auth::{self,AuthenticatedSession},firestore_session::{FirestoreStore,Error as StoreError},
    local_identity::LocalPaths,session_gate,session_lifecycle,
    windows_http::{WindowsAuthTransport,WindowsSessionTransport},windows_session,
    windows_host_process::OwnedHost,windows_host_window::HostWindow};
#[derive(Debug,PartialEq,Eq)]
pub enum Error{AlreadyAuthenticated,NotAuthenticated,Auth(auth::Error),
    Shared(session_lifecycle::Error<StoreError>),LocalStorage,VerificationDenied,
    IdentityChanged,ReleaseDeferred,BrowserUnavailable,BrowserStopUnverified}
pub struct SessionRuntime<'a>{
    paths:LocalPaths,instance:String,machine:String,
    auth:WindowsAuthTransport<'a>,store:FirestoreStore<WindowsSessionTransport>,
    session:Option<std::sync::Arc<AuthenticatedSession>>,
}
fn now_ms()->i64{
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d|d.as_millis().min(i64::MAX as u128) as i64).unwrap_or(0)
}
impl<'a> SessionRuntime<'a>{
    /// The main-instance mutex must already be held by the application.
    /// No live request or local write occurs until the caller chooses login/restore.
    pub fn new(paths:LocalPaths,instance:String,machine:String,firebase_key:&'a str,gateway_url:&'a str)->Result<Self,Error>{
        if instance.trim().is_empty()||machine.trim().is_empty(){return Err(Error::IdentityChanged);}
        Ok(Self{paths,instance,machine,auth:WindowsAuthTransport::new(firebase_key,gateway_url),
            store:FirestoreStore::new(WindowsSessionTransport),session:None})
    }
    pub fn session(&self)->Option<&AuthenticatedSession>{self.session.as_deref()}
    pub fn request_code(&mut self,identifier:&str)->Result<(),Error>{
        if self.session.is_some(){return Err(Error::AlreadyAuthenticated);}
        auth::request_code(&mut self.auth,identifier).map_err(Error::Auth)
    }
    pub fn login(&mut self,identifier:&str,password:&str,preferred_role:Option<&str>,
        confirm_replacement:impl FnMut(&str)->bool)->Result<(),Error>{
        if self.session.is_some(){return Err(Error::AlreadyAuthenticated);}
        let s=session_lifecycle::login_and_claim(&mut self.auth,&mut self.store,identifier,password,preferred_role,
            &self.instance,&self.machine,now_ms,confirm_replacement).map_err(Error::Shared)?;
        let privileged=auth::privileged_login(&s.login_name).is_some();
        let verifier=if privileged{windows_session::clear_session(&self.paths.exit_verifier)}
            else{windows_session::save_exit_verifier(&self.paths.exit_verifier,&s.app_user_id,password)};
        if verifier.is_err()||windows_session::save_session(&self.paths.session,&windows_session::StoredSession::from(&s)).is_err(){
            let release=session_gate::release(&mut self.store,&s.gate_session(),&self.instance);
            let _=windows_session::clear_session(&self.paths.session);
            let _=windows_session::clear_session(&self.paths.exit_verifier);
            return Err(if release.is_err(){Error::ReleaseDeferred}else{Error::LocalStorage});
        }
        self.session=Some(std::sync::Arc::new(s));Ok(())
    }
    pub fn restore(&mut self)->Result<bool,Error>{
        if self.session.is_some(){return Err(Error::AlreadyAuthenticated);}
        let result=self.restore_inner();
        if result.is_err(){
            // Match v195: a failed restore never authorizes runtime and clears
            // the stale local session; explicit login is required to replace.
            if windows_session::clear_session(&self.paths.session).is_err(){return Err(Error::LocalStorage);}
        }
        result
    }
    fn restore_inner(&mut self)->Result<bool,Error>{
        let Some(stored)=windows_session::load_session(&self.paths.session).map_err(|_|Error::LocalStorage)?
            else{return Ok(false);};
        let s=auth::refresh(&mut self.auth,&stored.login_name,&stored.refresh_token,now_ms()).map_err(Error::Auth)?;
        // A cached role is only a hint, but a restored refresh token must not
        // silently switch the account owning this isolated local session.
        if !stored.firebase_uid.is_empty()&&stored.firebase_uid!=s.firebase_uid{return Err(Error::IdentityChanged);}
        match session_gate::claim(&mut self.store,&s.gate_session(),&self.instance,&self.machine,now_ms,false)
            .map_err(|e|Error::Shared(session_lifecycle::Error::Gate(e)))?{
            session_gate::Claim::Claimed=>{},
            session_gate::Claim::Conflict{..}=>return Err(Error::Shared(session_lifecycle::Error::Conflict)),
        }
        if windows_session::save_session(&self.paths.session,&windows_session::StoredSession::from(&s)).is_err(){
            let release=session_gate::release(&mut self.store,&s.gate_session(),&self.instance);
            return Err(if release.is_err(){Error::ReleaseDeferred}else{Error::LocalStorage});
        }
        self.session=Some(std::sync::Arc::new(s));Ok(true)
    }
    pub fn refresh_if_needed(&mut self)->Result<(),Error>{
        let old=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        let now=now_ms();
        if old.expires_at_ms>now.saturating_add(120_000){return Ok(());}
        let next=auth::refresh(&mut self.auth,&old.login_name,&old.refresh_token,now).map_err(Error::Auth)?;
        if next.firebase_uid!=old.firebase_uid||next.app_user_id!=old.app_user_id||next.role!=old.role||
            next.base_role!=old.base_role||next.expires_at_ms<=now{return Err(Error::IdentityChanged);}
        windows_session::save_session(&self.paths.session,&windows_session::StoredSession::from(&next))
            .map_err(|_|Error::LocalStorage)?;
        self.session=Some(std::sync::Arc::new(next));Ok(())
    }
    pub fn require_current(&mut self)->Result<(),Error>{
        self.refresh_if_needed()?;
        session_lifecycle::require_current(&mut self.store,self.session.as_ref().ok_or(Error::NotAuthenticated)?,&self.instance)
            .map_err(Error::Shared)
    }
    /// Serialized session worker only. Refresh before borrowing session and
    /// bind the production Firestore store to the Confirm authority adapter.
    /// No scheduler is started by this operation.
    pub fn with_confirm_authority<T:crate::firestore_session::Transport,L:Fn()->crate::ha_runtime::Local,
        A:Fn()->Option<crate::ha_lease::AckProof>,R>(&mut self,roles:&mut T,coordinator:&mut crate::ha_runtime::Coordinator,
        local:L,ack:A,run:impl FnOnce(&AuthenticatedSession,&mut crate::confirm_authority::Bound<'_,FirestoreStore<WindowsSessionTransport>,T,L,A>)->R)->Result<R,Error>{
        self.refresh_if_needed()?;
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        let mut bound=crate::confirm_authority::Bound::new(session,&self.instance,&mut self.store,roles,coordinator,local,ack);
        Ok(run(session,&mut bound))
    }
    /// Compose the existing native session, HA authority, Firestore adapters,
    /// shared rate limiter and serialized browser owner. The caller must
    /// supply real readiness, listener and lease proof, never UI flags.
    pub fn confirm_cycle<T:crate::firestore_session::Transport,L:Fn()->crate::ha_runtime::Local,
        A:Fn()->Option<crate::ha_lease::AckProof>>(&mut self,confirm:&mut crate::confirm_runtime::ConfirmRuntime,
        coordinator:&mut crate::ha_runtime::Coordinator,roles:&mut T,local:L,ack:A,
        web:&mut impl crate::confirm_pipeline::Web,ready:crate::confirm_pipeline::Readiness,
        poll:crate::confirm_runtime::PollState,listener:Vec<crate::confirm_wire::Pending>,
        network:&str,token:impl FnMut()->String,reserve:impl FnMut()->bool,
        presence:impl FnMut(&serde_json::Value)->Option<i64>,
        durable:impl FnMut(&crate::confirm_wire::Pending,&crate::confirm_wire::Outcome))
        ->Result<crate::confirm_runtime::CycleResult,Error>{
        self.refresh_if_needed()?;
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        let context=crate::confirm_wire::AckContext{instance:&self.instance,machine:&self.machine,network};
        let mut authority=crate::confirm_authority::Bound::new(&session,&self.instance,&mut self.store,roles,coordinator,local,ack);
        Ok(confirm.cycle(session.clone(),&context,&mut authority,&mut WindowsSessionTransport,
            &mut WindowsSessionTransport,WindowsSessionTransport,web,ready,poll,listener,
            now_ms,token,|ms|std::thread::sleep(std::time::Duration::from_millis(ms)),reserve,presence,durable))
    }
    /// For logout, protected exit, and protected Web unlock. Ordinary
    /// accounts verify locally; privileged accounts use the existing server
    /// proof route. No UI-only bypass and no cached success across actions.
    pub fn verify_action(&mut self,password:&str)->Result<(),Error>{
        let privileged=auth::privileged_login(&self.session.as_ref().ok_or(Error::NotAuthenticated)?.login_name).is_some();
        let verified=if privileged{
            self.require_current()?;
            auth::reauth_privileged(&mut self.auth,self.session.as_ref().ok_or(Error::NotAuthenticated)?,password)
                .map_err(Error::Auth)?
        }else{
            let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
            windows_session::verify_exit_password(&self.paths.exit_verifier,&s.app_user_id,password)
        };
        if verified{Ok(())}else{Err(Error::VerificationDenied)}
    }
    pub(crate) fn start_owned_host(&mut self)->Result<OwnedHost,Error>{
        self.require_current()?;
        let base=self.paths.install.parent().and_then(|p|p.parent()).ok_or(Error::LocalStorage)?;
        OwnedHost::start(base,&self.paths.runtime).map_err(|_|Error::BrowserUnavailable)
    }
    pub(crate) fn unlock_owned_host(&mut self,window:&HostWindow,password:&str)->Result<(),Error>{
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        if auth::privileged_login(&session.login_name).is_none(){self.require_current()?;}
        self.verify_action(password)?;
        window.unlock().map_err(|_|Error::BrowserUnavailable)
    }
    /// Caller must first stop business work and release HA/presence resources
    /// using the existing coordinator. This method requires fresh proof itself.
    pub fn logout(&mut self,password:&str)->Result<(),Error>{
        self.logout_after(password,||Ok(()))
    }
    /// A single successful password/OTP proof, then stop owned runtime before
    /// releasing the shared session. Do not consume privileged OTP twice.
    pub fn logout_after(&mut self,password:&str,stop:impl FnOnce()->Result<(),Error>)->Result<(),Error>{
        self.verify_action(password)?;
        stop()?;
        let s=self.session.take().ok_or(Error::NotAuthenticated)?;
        let released=session_gate::release(&mut self.store,&s.gate_session(),&self.instance).is_ok();
        let cleared=windows_session::clear_session(&self.paths.session).is_ok();
        let verifier_cleared=windows_session::clear_session(&self.paths.exit_verifier).is_ok();
        if !cleared||!verifier_cleared{return Err(Error::LocalStorage);}
        if !released{return Err(Error::ReleaseDeferred);}
        Ok(())
    }
}
