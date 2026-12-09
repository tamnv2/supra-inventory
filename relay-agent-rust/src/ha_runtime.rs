//! D173 v195 HA coordinator composition. Explicit role and lease lanes;
//! no provider traffic until invoked by the authenticated runtime. The
//! caller must serialize role transitions with business admission, and run
//! the lease lane independently of slow role/presence/browser operations.
use crate::{auth::AuthenticatedSession,firestore_session::{Transport,Error},
    ha_election::{self,Applied,Election,Inputs,Plan},ha_lease::{AckProof,Heartbeat,LeaseWatch,WatchAction},
    ha_wire::{self,Role,Snapshot,LocalFence,Fence},presence,shared_schedule,vps_wire,vps_reclaim};

const STARTUP_CYCLES:u8=4;
const STARTUP_INTERVAL:i64=5000;
const TAKEOVER_PROBE_INTERVAL:i64=5000;
const RECOVERY_WINDOW:i64=20_000;
const RECOVERY_REQUEST_MAX:i64=33_000;
const SKU_OFFSET_MS:i64=7*3600*1000;
#[derive(Clone,Copy,Debug)]
pub struct Local{
    pub now:i64,pub wms_ready:bool,pub owned_browser:bool,
    pub urgent_wms_failure:bool,pub safe_handoff:bool,
}
impl Local{
    pub fn relay(self,s:Option<&Snapshot>)->bool{shared_schedule::allowed(s,self.now)}
    pub fn ha(self,s:Option<&Snapshot>)->bool{
        let local=self.now.saturating_add(SKU_OFFSET_MS).div_euclid(1000);
        self.now>0&&(self.relay(s)||self.wms_ready&&self.owned_browser&&crate::schedule::early_start_window(local))
    }
    fn inputs(self,s:Option<&Snapshot>)->Inputs{
        Inputs{now_ms:self.now,allowed:self.ha(s),wms_ready:self.wms_ready,
            urgent_wms_failure:self.urgent_wms_failure,safe_handoff:self.safe_handoff}
    }
}
fn elapsed(now:i64,last:i64,interval:i64)->bool{last==0||now<last||now.saturating_sub(last)>=interval}
pub struct Coordinator{
    instance:String,election:Election,watch:LeaseWatch,returned:vps_wire::ReturnTracker,
    applied:Applied,last_role_read:i64,last_presence:i64,last_fleet:i64,last_vps_ready:i64,last_reclaim:i64,
    last_probe:i64,lease_due:i64,recovery_at:i64,startup:u8,refresh:bool,healthy:bool,
    replacement_exclusion:Option<(String,String)>,owner_return_consent_until_ms:i64,
}
impl Coordinator{
    pub fn new(instance:String)->Result<Self,Error>{
        if instance.trim().is_empty(){return Err(Error::InvalidDocument);}
        Ok(Self{instance,election:Election::default(),watch:LeaseWatch::default(),returned:vps_wire::ReturnTracker::default(),
            applied:Applied{role:Role::DeepHibernate,snapshot:None,reason:"STARTUP",renew_lease:false,recovery_authorized:false},
            last_role_read:0,last_presence:0,last_fleet:0,last_vps_ready:0,last_reclaim:0,last_probe:0,lease_due:0,
            recovery_at:0,startup:STARTUP_CYCLES,refresh:true,healthy:false,replacement_exclusion:None,owner_return_consent_until_ms:0})
    }
    pub fn role(&self)->Role{self.applied.role}
    pub fn snapshot(&self)->Option<&Snapshot>{self.applied.snapshot.as_ref()}
    pub fn request_refresh(&mut self){self.refresh=true;}
    pub fn mark_failure(&mut self){self.healthy=false;self.refresh=true;}
    pub fn coordination_healthy(&self)->bool{self.healthy}
    pub fn role_due(&self,s:&AuthenticatedSession,l:Local,office:bool)->bool{
        let preferred=self.snapshot().is_some_and(|x|x.manual_holder==self.instance||x.preferred_vps==self.instance);
        let mut interval=match self.role(){
            Role::Primary=>if l.wms_ready{ha_wire::PRIMARY_ROLE_REFRESH_MS}else{15_000},
            Role::NextA=>ha_wire::NEXT_A_ROLE_REFRESH_MS,Role::NextB=>ha_wire::NEXT_B_ROLE_REFRESH_MS,
            Role::DeepHibernate=>if preferred{30_000}else{ha_wire::HIBERNATE_ROLE_REFRESH_MS},
        };
        if self.role()!=Role::Primary&&vps_reclaim::is_vps(&s.login_name,&s.role,&s.base_role){interval=interval.min(30_000);}
        if office&&vps_reclaim::is_owner(&s.login_name,&s.role,&s.base_role){interval=interval.min(60_000);}
        self.refresh||elapsed(l.now,self.last_role_read,if self.startup>0{STARTUP_INTERVAL}else{interval})
    }
    /// v195 D169 preference is only an Owner hint, not a takeover grant.
    pub fn set_owner_preferred_vps(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,target:&str,clock:impl Fn()->i64)->Result<bool,Error>{
        if !vps_reclaim::is_owner(&s.login_name,&s.role,&s.base_role)||s.expires_at_ms<=clock()||target.trim().is_empty()||target.encode_utf16().count()>160{return Ok(false);}
        let gate=s.gate_session();
        let people=presence::query_fresh(t,&gate,self.snapshot(),clock(),10,"D169_PREFERRED_OWNER_SELECT")?;
        if !people.iter().any(|p|p.presence.instance==target&&p.presence.wms_ready){return Ok(false);}
        for _ in 0..4{
            if s.expires_at_ms<=clock(){return Ok(false);}
            let read=ha_wire::read_roles(t,&gate)?;
            if !read.exists||read.snapshot.is_none()||read.revision.trim().is_empty()||s.expires_at_ms<=clock(){return Ok(false);}
            if ha_wire::write_owner_preference(t,&gate,target,&read)?{
                if let Some(local)=self.applied.snapshot.as_mut(){local.preferred_vps=target.into();}
                self.request_refresh();return Ok(true);
            }
        }
        Ok(false)
    }
    /// Mirrors the legacy local 120s hint. The live return path still needs
    /// shared APPROVED reclaim evidence, matching actor/generation and WMS safety.
    pub fn allow_owner_preferred_return(&mut self,s:&AuthenticatedSession,now:i64)->bool{
        if !vps_reclaim::is_owner(&s.login_name,&s.role,&s.base_role)||s.expires_at_ms<=now||self.role()!=Role::Primary||!self.snapshot().is_some_and(|x|x.primary==self.instance){return false;}
        self.owner_return_consent_until_ms=now.saturating_add(120_000);self.request_refresh();true
    }
    fn apply(&mut self,a:Applied,now:i64){
        let changed=self.applied.role!=a.role||self.snapshot().map(|s|(&s.primary,&s.standby,&s.generation))
            !=a.snapshot.as_ref().map(|s|(&s.primary,&s.standby,&s.generation));
        let same_primary_generation=self.applied.role==Role::Primary&&a.role==Role::Primary&&
            self.snapshot().zip(a.snapshot.as_ref()).is_some_and(|(old,new)|old.primary==new.primary&&old.generation==new.generation);
        if changed{self.last_presence=0;self.last_fleet=0;self.lease_due=0;self.returned.reset();}
        if !same_primary_generation{self.recovery_at=0;self.replacement_exclusion=None;self.owner_return_consent_until_ms=0;}
        if a.recovery_authorized&&a.role==Role::Primary{self.recovery_at=now;}
        self.election.accept(a.clone());
        self.applied=a;
    }
    /// Called from the role lane only. Every CAS conflict reads authority
    /// anew, and local WMS/safe-handoff state is sampled after slow reads.
    pub fn refresh_role(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,
        mut local:impl FnMut()->Local,mut generation:impl FnMut()->String)->Result<(),Error>{
        let result=self.refresh_inner(t,s,&mut local,&mut generation);
        match result{
            Ok(a)=>{let now=local().now;self.apply(a,now);self.last_role_read=now;
                self.startup=self.startup.saturating_sub(1);self.healthy=true;self.refresh=false;Ok(())},
            Err(e)=>{self.mark_failure();Err(e)}
        }
    }
    fn refresh_inner(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,local:&mut impl FnMut()->Local,
        generation:&mut impl FnMut()->String)->Result<Applied,Error>{
        let gate=s.gate_session();
        for _ in 0..4{
            let read=ha_wire::read_roles(t,&gate)?;
            let l=local();let input=l.inputs(read.snapshot.as_ref());
            if let Some(snap)=read.snapshot.as_ref(){
                if input.allowed&&input.wms_ready&&snap.primary!=self.instance&&snap.manual_holder==snap.primary&&
                    !snap.primary.is_empty()&&vps_reclaim::is_vps(&s.login_name,&s.role,&s.base_role)&&elapsed(l.now,self.last_reclaim,30_000){
                    self.last_reclaim=l.now;
                    // v195 defers reclaim errors without discarding the role refresh.
                    let id=generation();
                    let _=vps_wire::try_request_with_clock(t,s,&self.instance,snap,&id,||{
                        let fresh=local();(fresh.ha(Some(snap))&&fresh.wms_ready).then_some(fresh.now)
                    });
                }
                if snap.primary==self.instance&&input.allowed&&input.wms_ready&&input.safe_handoff&&
                    !self.election.verified_wms_handoff(&read,&self.instance,l.now){
                    let ready=vps_wire::get_ready(t,s);
                    if let Ok(ready)=ready{
                        let consent=if snap.manual_holder==snap.primary&&ready.as_ref().is_some_and(|r|r.fresh(l.now)&&r.instance!=self.instance){
                            vps_wire::get_request(t,s).ok().flatten()
                        }else{None};
                        let fresh=local();let allow=fresh.ha(read.snapshot.as_ref());
                        if let Some((next,manual))=self.returned.plan(&read,&self.instance,ready.as_ref(),consent.as_ref(),
                            allow,fresh.wms_ready,fresh.safe_handoff,fresh.now,&mut *generation){
                            if ha_wire::write_roles(t,&gate,&next,&read,manual,false)?{
                                return Ok(Applied{role:Role::NextA,snapshot:Some(next),reason:"VPS_SAFE_RETURN",renew_lease:false,recovery_authorized:false});
                            }
                            continue;
                        }
                    }else{self.returned.reset();}
                }else{self.returned.reset();}
            }
            let input=local().inputs(read.snapshot.as_ref());
            let mut plan=self.election.plan(&read,&self.instance,input,None,&mut *generation)?;
            if plan==Plan::NeedPresence{
                let people=presence::query_fresh(t,&gate,read.snapshot.as_ref(),input.now_ms,50,"E140_WMS_FAILOVER")?
                    .into_iter().map(|p|p.presence).collect::<Vec<_>>();
                plan=self.election.plan(&read,&self.instance,local().inputs(read.snapshot.as_ref()),Some(&people),&mut *generation)?;
            }
            match plan{
                Plan::Observe(a)=>return Ok(a),
                Plan::NeedPresence=>return Err(Error::InvalidDocument),
                Plan::Cas{applied,wms_handoff}=>{
                    if ha_wire::write_roles(t,&gate,applied.snapshot.as_ref().ok_or(Error::InvalidDocument)?,&read,false,wms_handoff)?{return Ok(applied);}
                }
            }
        }
        Err(Error::InvalidRevision)
    }
    /// Refresh the separate lease lane with the accepted snapshot. A role
    /// observation alone does not create an ACK. No Confirm authority when
    /// the latest role cycle failed, the lease expired, or relay is asleep.
    pub fn apply_heartbeat<T:Transport,C:FnMut()->i64,S:FnMut(u64)>(&self,h:&mut Heartbeat<T,C,S>,l:Local){
        h.apply_snapshot(self.applied.snapshot.clone(),self.role()==Role::Primary&&l.ha(self.snapshot()),l.wms_ready);
    }
    /// Publish accepted authority to the independent E141 lane. This is a
    /// local mailbox operation, never a provider call on the role worker.
    pub fn update_lease_lane(&self,lane:&crate::ha_lease::LeaseLane,s:std::sync::Arc<AuthenticatedSession>,l:Local){
        if !self.healthy{lane.clear();return;}
        lane.publish(s,self.applied.snapshot.clone(),self.role(),l);
    }
    pub fn presence_due(&self,l:Local)->bool{
        elapsed(l.now,self.last_presence,presence::cadence(self.role(),self.snapshot(),&self.instance))
    }
    pub fn maintain_presence(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,machine:&str,wire_build:i64,l:Local)->Result<bool,Error>{
        if !self.presence_due(l){return Ok(false);}
        presence::publish(t,s,&self.instance,machine,self.role(),l.wms_ready,wire_build,l.now)?;
        self.last_presence=l.now;Ok(true)
    }
    pub fn fleet_due(&self,now:i64)->bool{self.role()==Role::Primary&&elapsed(now,self.last_fleet,300_000)}
    pub fn fleet(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,now:i64)->Result<Option<Vec<presence::View>>,Error>{
        if !self.fleet_due(now){return Ok(None);}
        let mut rows=presence::query_fresh(t,&s.gate_session(),self.snapshot(),now,50,"PRESENCE_READ")?;
        // v195 selects replacements once after a successful automatic takeover.
        // Reuse this existing fleet read rather than opening another query lane.
        if let Some((g,excluded))=self.replacement_exclusion.take(){
            let people=rows.iter().map(|p|p.presence.clone()).collect::<Vec<_>>();
            if people.iter().any(|p|p.wms_ready&&p.instance!=self.instance&&p.instance!=excluded){
                let gate=s.gate_session();
                for attempt in 0..3{
                    let read=ha_wire::read_roles(t,&gate)?;
                    if !read.snapshot.as_ref().is_some_and(|x|x.primary==self.instance&&x.generation==g){
                        self.mark_failure();return Err(Error::InvalidRevision);
                    }
                    let Some(next)=ha_election::replacement_plan(&read,&self.instance,&g,&excluded,now,&people)?else{
                        self.applied.snapshot=read.snapshot;self.election.accept(self.applied.clone());
                        for row in &mut rows{row.role=ha_wire::role_from_snapshot(self.snapshot(),&row.presence.instance);}
                        break;
                    };
                    if ha_wire::write_roles(t,&gate,&next,&read,false,false)?{
                        // Same PRIMARY and generation: keep the recovery window
                        // and lease proof while updating the accepted slot projection.
                        self.applied.snapshot=Some(next);self.election.accept(self.applied.clone());
                        for row in &mut rows{row.role=ha_wire::role_from_snapshot(self.snapshot(),&row.presence.instance);}
                        break;
                    }
                    if attempt==2{
                        self.replacement_exclusion=Some((g.clone(),excluded.clone()));
                        self.mark_failure();return Err(Error::InvalidRevision);
                    }
                }
            }
        }
        self.last_fleet=now;Ok(Some(rows))
    }
    /// VPS-ready is an independent lease-lane operation at v195's 15s
    /// interval. No publication from non-VPS accounts.
    pub fn vps_ready(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,wire_build:i64,l:Local)->Result<bool,Error>{
        if self.role()==Role::Primary||!l.ha(self.snapshot())||!elapsed(l.now,self.last_vps_ready,15_000)||
            !vps_reclaim::is_vps(&s.login_name,&s.role,&s.base_role){return Ok(false);}
        let ok=vps_wire::publish_ready(t,s,&self.instance,l.wms_ready,wire_build,l.now)?;
        if ok{self.last_vps_ready=l.now;}Ok(ok)
    }
    /// Only NEXT_A performs existing generation lease reads. A fresh
    /// generation+primary match is needed to apply shared schedule fields;
    /// missing or legacy lease evidence never authorizes takeover.
    pub fn check_standby(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,
        mut local:impl FnMut()->Local,mut probe:impl FnMut()->bool,mut generation:impl FnMut()->String)->Result<bool,Error>{
        let l=local();
        if self.role()!=Role::NextA||l.now<self.lease_due{return Ok(false);}
        let old=self.snapshot().cloned().ok_or(Error::InvalidDocument)?;
        let gate=s.gate_session();
        crate::usage_guard::record_ha_diagnostic("NEXT_A_LIVENESS","COMMON_FIRESTORE");
        crate::usage_guard::record_ha_diagnostic("PRIMARY_LEASE","GET_ATTEMPT");
        let lease=ha_wire::read_lease(t,&gate,&old.generation)?;
        if let Some(lease)=lease.as_ref().filter(|x|x.generation==old.generation&&x.primary==old.primary){
            if let Some(snap)=self.applied.snapshot.as_mut(){
                snap.schedule_key=lease.schedule_key.clone();snap.schedule_decision=lease.schedule_decision.clone();
                snap.decision_boundary_ms=lease.boundary_ms;snap.relay_override_until_ms=lease.override_until_ms;
            }
        }
        let l=local();
        let action=self.watch.observe(self.role(),l.ha(self.snapshot()),&old.generation,&old.primary,l.now,lease.as_ref());
        let wait=match action{
            WatchAction::CheckIn(ms)=>ms,
            WatchAction::DeferLegacy=>{self.request_refresh();5000},
            WatchAction::CheckTakeover=>1000,
        };
        self.lease_due=l.now.saturating_add(wait);
        if action!=WatchAction::CheckTakeover||!elapsed(l.now,self.last_probe,TAKEOVER_PROBE_INTERVAL)||!l.wms_ready{return Ok(false);}
        self.last_probe=l.now;
        if !probe(){return Ok(false);}
        // Re-read both roles and the lease after the potentially slow WMS
        // probe. A renewed old-primary heartbeat cancels this takeover.
        for _ in 0..3{
            let read=ha_wire::read_roles(t,&gate)?;
            let Some(snap)=read.snapshot.as_ref()else{self.request_refresh();return Ok(false);};
            if snap.generation!=old.generation||snap.standby!=self.instance||snap.primary!=old.primary{
                self.request_refresh();return Ok(false);
            }
            let Some(lease)=ha_wire::read_lease(t,&gate,&old.generation)?else{return Ok(false);};
            let fresh=local();
            let Some(a)=ha_election::takeover_plan(&read,&self.instance,&old.generation,Role::NextA,
                fresh.inputs(read.snapshot.as_ref()),&lease,true,&mut generation)?else{return Ok(false);};
            if ha_wire::write_roles(t,&gate,a.snapshot.as_ref().ok_or(Error::InvalidDocument)?,&read,false,false)?{
                let new_generation=a.snapshot.as_ref().ok_or(Error::InvalidDocument)?.generation.clone();
                self.apply(a,local().now);
                self.replacement_exclusion=Some((new_generation,old.primary.clone()));
                self.request_refresh();return Ok(true);
            }
        }
        self.request_refresh();Err(Error::InvalidRevision)
    }
    /// Existing D157 manual target promotion. Actual protected F5 and fresh
    /// request/schedule/generation proof precede role CAS.
    pub fn targeted(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,r:&crate::handoff::Handoff,
        mut local:impl FnMut()->Local,mut preflight:impl FnMut()->bool,mut generation:impl FnMut()->String)->Result<Option<String>,Error>{
        use crate::handoff;
        let l=local();
        if !l.owned_browser||!l.wms_ready||!l.relay(self.snapshot())||!l.safe_handoff||r.target!=self.instance{return Ok(None);}
        if handoff::current(t,s,r,&self.instance,crate::usage_guard::now_ms)?.is_none()||!preflight(){return Ok(None);}
        let gate=s.gate_session();
        for _ in 0..4{
            let read=ha_wire::read_roles(t,&gate)?;
            let l=local();
            if !l.owned_browser||!l.wms_ready||!l.safe_handoff||!l.relay(read.snapshot.as_ref())||!r.pending(l.now){return Ok(None);}
            if let Some(old)=read.snapshot.as_ref().filter(|v|v.primary==self.instance){
                let g=old.generation.clone();if g.is_empty(){return Err(Error::InvalidDocument);}
                if handoff::current(t,s,r,&self.instance,crate::usage_guard::now_ms)?.is_none(){return Ok(None);}
                let fresh=local();if !fresh.safe_handoff||!fresh.wms_ready||!fresh.relay(read.snapshot.as_ref()){return Ok(None);}
                self.apply(Applied{role:Role::Primary,snapshot:Some(old.clone()),reason:"D157_HANDOFF_ALREADY_PRIMARY",renew_lease:true,recovery_authorized:false},fresh.now);
                self.healthy=true;return Ok(Some(g));
            }
            let rows=presence::query_fresh(t,&gate,read.snapshot.as_ref(),l.now,50,"D157_HANDOFF_TARGET_DISCOVERY")?;
            let lease=if let Some(old)=read.snapshot.as_ref().filter(|v|!v.primary.is_empty()&&!v.generation.is_empty()){
                ha_wire::read_lease(t,&gate,&old.generation)?
            }else{None};
            if handoff::current(t,s,r,&self.instance,crate::usage_guard::now_ms)?.is_none(){return Ok(None);}
            let fresh=local();
            if !fresh.owned_browser||!fresh.wms_ready||!fresh.safe_handoff||!fresh.relay(read.snapshot.as_ref())||!r.pending(fresh.now){return Ok(None);}
            let next=handoff::plan(&read,&self.instance,&rows,lease.as_ref(),fresh.now,&generation())?;
            if ha_wire::write_roles(t,&gate,&next,&read,true,false)?{
                let g=next.generation.clone();
                self.apply(Applied{role:Role::Primary,snapshot:Some(next),reason:"D157_TARGETED_OWNER_HANDOFF",renew_lease:true,recovery_authorized:false},fresh.now);
                // The active v195 targeted flow also fills vacant NEXT slots,
                // without excluding the previous PRIMARY (unlike auto failover).
                self.replacement_exclusion=Some((g.clone(),String::new()));
                self.last_fleet=0;self.healthy=true;self.request_refresh();return Ok(Some(g));
            }
        }
        Err(Error::InvalidRevision)
    }
    /// No WMS mutation from cached PRIMARY UI state. Call after current
    /// shared account/session proof, immediately before each business action.
    pub fn verify_confirm(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,l:Local,ack:Option<&AckProof>)->Result<bool,Error>{
        self.verify_business(t,s,l,ack,true)
    }
    pub fn verify_ingress(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,l:Local,ack:Option<&AckProof>)->Result<bool,Error>{
        self.verify_business(t,s,l,ack,false)
    }
    fn verify_business(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,l:Local,ack:Option<&AckProof>,mutation:bool)->Result<bool,Error>{
        if !self.healthy{return Ok(false);}
        let g=self.snapshot().map(|x|x.generation.clone()).unwrap_or_default();
        let Some(ack)=ack.filter(|a|a.matches(&self.instance,&g,l.now))else{return Ok(false);};
        let local=LocalFence{role:self.role(),generation:&g,instance:&self.instance,last_lease_ack_ms:ack.at(),
            relay_enabled:l.relay(self.snapshot()),wms_ready:l.wms_ready};
        match ha_wire::verify_primary(t,&s.gate_session(),&local,l.now,mutation,|snap|l.relay(snap)){
            Ok(Fence::Verified)=>Ok(true),
            Ok(_)=>{self.request_refresh();Ok(false)},
            Err(e)=>{self.mark_failure();Err(e)}
        }
    }
    pub fn may_recover(&self,created:i64,l:Local,ack:Option<&AckProof>)->bool{
        let valid_ack=self.snapshot().is_some_and(|s|ack.is_some_and(|a|a.matches(&self.instance,&s.generation,l.now)));
        self.healthy&&self.role()==Role::Primary&&l.relay(self.snapshot())&&l.wms_ready&&valid_ack&&
            created>0&&self.recovery_at>0&&created<=self.recovery_at&&
            (0..RECOVERY_REQUEST_MAX).contains(&l.now.saturating_sub(created))&&
            (0..=RECOVERY_WINDOW).contains(&l.now.saturating_sub(self.recovery_at))
    }
    /// Stop all workers/heartbeat lane before calling this. Like v195,
    /// release only our current role and our presence, never a foreign one.
    /// Return failure instead of reporting graceful release without ACK.
    pub fn release(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,wire_build:i64,now:i64,
        mut generation:impl FnMut()->String)->Result<(),Error>{
        self.healthy=false;self.recovery_at=0;
        let gate=s.gate_session();
        let vps=if vps_reclaim::is_vps(&s.login_name,&s.role,&s.base_role){
            vps_wire::publish_ready(t,s,&self.instance,false,wire_build,now).and_then(|ok|if ok{Ok(())}else{Err(Error::InvalidDocument)})
        }else{Ok(())};
        let role=ha_election::release_role(t,&gate,&self.instance,now,&mut generation);
        let people=presence::release(t,&gate,&self.instance);
        self.apply(Applied{role:Role::DeepHibernate,snapshot:None,reason:"STOPPED",renew_lease:false,recovery_authorized:false},now);
        self.refresh=true;
        vps.and(role).and(people)
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    use crate::firestore_session::{Request,Response};
    use serde_json::{Value,json};
    use std::collections::VecDeque;
    fn session()->AuthenticatedSession{AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"test".into(),
        firebase_uid:"u".into(),app_user_id:"u".into(),login_name:"ordinary".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:i64::MAX}}
    fn time()->i64{ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap()}
    fn local(now:i64)->Local{Local{now,wms_ready:true,owned_browser:true,urgent_wms_failure:false,safe_handoff:true}}
    fn snapshot(p:&str,a:&str,g:&str)->Response{
        Response{status:200,body:serde_json::to_vec(&json!({"updateTime":"2026-12-07T02:00:00Z","fields":{
            "primary_agent_instance_id":ha_wire::string_field(p),"standby_agent_instance_id":ha_wire::string_field(a),
            "generation":ha_wire::string_field(g)}})).unwrap()}
    }
    fn lease(at:&str,p:&str,g:&str)->Response{Response{status:200,body:serde_json::to_vec(&json!({"updateTime":at,"fields":{
        "primary_agent_instance_id":ha_wire::string_field(p),"generation":ha_wire::string_field(g),
        "cross_network_liveness_v1":{"booleanValue":true}}})).unwrap()}}
    struct Wire{replies:VecDeque<Response>,calls:Vec<(&'static str,String,Value)>}
    impl Transport for Wire{fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
        self.calls.push((r.method,r.url.into(),r.body.map(|b|serde_json::from_slice(b).unwrap()).unwrap_or(Value::Null)));
        self.replies.pop_front().ok_or(Error::Transport)
    }}
    fn wire(replies:impl IntoIterator<Item=Response>)->Wire{Wire{replies:replies.into_iter().collect(),calls:vec![]}}
    fn status(code:u16)->Response{Response{status:code,body:vec![]}}
    #[test]fn owner_preference_is_narrow_cas_and_never_promotes(){
        let now=time();let mut s=session();let mut c=Coordinator::new("rust".into()).unwrap();
        let mut denied=wire([]);assert!(!c.set_owner_preferred_vps(&mut denied,&s,"vps",||now).unwrap());assert!(denied.calls.is_empty());
        s.login_name="admin".into();
        let people=Response{status:200,body:serde_json::to_vec(&json!([{"document":{"fields":{"agent_instance_id":ha_wire::string_field("vps"),"heartbeat_at_ms":ha_wire::int_field(now),"wms_ready":{"booleanValue":true}}}}])).unwrap()};
        let mut w=wire([people,snapshot("legacy","rust","g"),status(409),snapshot("legacy","rust","g"),status(200)]);
        assert!(c.set_owner_preferred_vps(&mut w,&s,"vps",||now).unwrap());
        assert_eq!(w.calls.len(),5);assert_eq!(c.role(),Role::DeepHibernate);
        assert_eq!(w.calls[2].2,json!({"fields":{"preferred_vps_agent_instance_id":ha_wire::string_field("vps")}}));
        assert!(w.calls[2].1.contains("currentDocument.updateTime="));
        assert!(!c.allow_owner_preferred_return(&s,now));
    }
    #[test]fn received_wms_handoff_precedes_preferred_vps_read(){
        let now=time()+1000;let s=session();let mut c=Coordinator::new("rust".into()).unwrap();
        let mut promoted=snapshot("rust","","new");
        let mut body:Value=serde_json::from_slice(&promoted.body).unwrap();
        body["fields"]["wms_handoff_generation"]=json!({"stringValue":"new"});
        promoted.body=serde_json::to_vec(&body).unwrap();
        let mut w=wire([snapshot("legacy","rust","g"),promoted]);
        c.refresh_role(&mut w,&s,||local(now),||"unused".into()).unwrap();
        assert_eq!(c.role(),Role::NextA);
        c.refresh_role(&mut w,&s,||local(now),||"unused".into()).unwrap();
        assert_eq!(c.role(),Role::Primary);
        assert_eq!(c.applied.reason,"WMS_HANDOFF_RECEIVED");
        assert!(c.applied.recovery_authorized);
        assert_eq!(w.calls.len(),2);
        assert!(w.calls.iter().all(|(_,url,_)|url.ends_with("/relay_poc_coordination/roles")));
    }
    #[test]fn retired_rtdb_never_supplies_takeover_authority(){
        let now=time()+20_000;let s=session();
        for (primary,generation,common) in [("legacy","g",false),("foreign","g",true),("legacy","old",true)]{
            let mut c=Coordinator::new("rust".into()).unwrap();
            let mut l=lease("2026-12-07T02:00:00Z",primary,generation);
            let mut body:Value=serde_json::from_slice(&l.body).unwrap();
            body["fields"]["cross_network_liveness_v1"]=json!({"booleanValue":common});
            l.body=serde_json::to_vec(&body).unwrap();
            let mut w=wire([snapshot("legacy","rust","g"),l]);
            c.refresh_role(&mut w,&s,||local(now),||"new".into()).unwrap();
            assert!(!c.check_standby(&mut w,&s,||local(now),||panic!("no WMS probe without common proof"),||panic!("no generation")).unwrap());
            assert_eq!(c.role(),Role::NextA);
            assert!(c.refresh);assert_eq!(c.lease_due,now+5000);
            assert_eq!(w.calls.len(),2);
            assert!(w.calls.iter().all(|(method,url,_)|*method=="GET"&&url.starts_with("https://firestore.googleapis.com/")));
        }
    }
    #[test]fn retired_binary_leader_has_no_independent_claim_or_rtdb_route(){
        let now=time();let s=session();let mut c=Coordinator::new("rust".into()).unwrap();
        let mut w=wire([snapshot("legacy","rust","g")]);
        c.refresh_role(&mut w,&s,||local(now),||panic!("must not create parallel generation")).unwrap();
        assert_eq!(c.role(),Role::NextA);assert_eq!(c.snapshot().unwrap().generation,"g");
        assert_eq!(w.calls.len(),1);assert!(w.calls[0].1.ends_with("/relay_poc_coordination/roles"));
    }
    #[test]fn mixed_fleet_renewed_legacy_lease_cancels_takeover(){
        let now=time()+20_000;let mut c=Coordinator::new("rust".into()).unwrap();let s=session();
        let mut w=wire([snapshot("legacy","rust","g"),lease("2026-12-07T02:00:00Z","legacy","g"),
            snapshot("legacy","rust","g"),lease("2026-12-07T02:00:19Z","legacy","g")]);
        c.refresh_role(&mut w,&s,||local(now),||"new".into()).unwrap();
        assert_eq!(c.role(),Role::NextA);
        assert!(!c.check_standby(&mut w,&s,||local(now),||true,||"new".into()).unwrap());
        assert_eq!(c.role(),Role::NextA);assert!(w.calls.iter().all(|x|x.0=="GET"));
    }
    #[test]fn mixed_fleet_takeover_requires_cas_and_fresh_ack(){
        let now=time()+20_000;let mut c=Coordinator::new("rust".into()).unwrap();let s=session();
        let mut w=wire([snapshot("legacy","rust","g"),lease("2026-12-07T02:00:00Z","legacy","g"),
            snapshot("legacy","rust","g"),lease("2026-12-07T02:00:00Z","legacy","g"),status(200),
            snapshot("rust","","new"),status(404),snapshot("rust","","new")]);
        c.refresh_role(&mut w,&s,||local(now),||"new".into()).unwrap();
        assert!(c.check_standby(&mut w,&s,||local(now),||true,||"new".into()).unwrap());
        assert_eq!(c.role(),Role::Primary);assert!(!c.may_recover(now-1000,local(now),None));
        assert!(!c.verify_confirm(&mut w,&s,local(now),None).unwrap());assert_eq!(w.calls.len(),5);
        c.refresh_role(&mut w,&s,||local(now),||"new2".into()).unwrap();
        let wrong=AckProof::fixture("rust","g",now);
        assert!(!c.verify_confirm(&mut w,&s,local(now),Some(&wrong)).unwrap());
        assert!(!c.may_recover(now-1000,local(now),Some(&wrong)));
        let ack=AckProof::fixture("rust","new",now);
        assert!(c.verify_confirm(&mut w,&s,local(now),Some(&ack)).unwrap());
        assert!(c.may_recover(now-1000,local(now),Some(&ack)));
        assert!(!c.may_recover(now+1,local(now+1),Some(&ack)));
    }
    #[test]fn takeover_replacement_reuses_fleet_read_and_preserves_recovery(){
        let now=time()+20_000;let s=session();let mut c=Coordinator::new("rust".into()).unwrap();
        let row=|id:&str|json!({"document":{"fields":{
            "agent_instance_id":ha_wire::string_field(id),"heartbeat_at_ms":ha_wire::int_field(now),
            "wms_ready":{"booleanValue":true}}}});
        let fleet=Response{status:200,body:serde_json::to_vec(&json!([row("legacy"),row("z"),row("a")])).unwrap()};
        let mut w=wire([snapshot("legacy","rust","g"),lease("2026-12-07T02:00:00Z","legacy","g"),
            snapshot("legacy","rust","g"),lease("2026-12-07T02:00:00Z","legacy","g"),status(200),
            fleet,snapshot("rust","","new"),status(200)]);
        c.refresh_role(&mut w,&s,||local(now),||"new".into()).unwrap();
        assert!(c.check_standby(&mut w,&s,||local(now),||true,||"new".into()).unwrap());
        let recovery=c.recovery_at;
        let rows=c.fleet(&mut w,&s,now).unwrap().unwrap();
        let snap=c.snapshot().unwrap();
        assert_eq!((snap.primary.as_str(),snap.standby.as_str(),snap.next_b.as_str(),snap.generation.as_str()),("rust","a","z","new"));
        assert_eq!(c.recovery_at,recovery);
        assert_eq!(rows.iter().find(|p|p.presence.instance=="a").unwrap().role,Role::NextA);
        assert_eq!(w.calls.iter().filter(|x|x.0=="POST").count(),1);
        assert_eq!(w.calls.len(),8);
        assert!(c.fleet(&mut w,&s,now+1).unwrap().is_none());
    }
    #[test]fn replacement_conflict_never_returns_stale_fleet_projection(){
        let now=time()+20_000;let s=session();let mut c=Coordinator::new("rust".into()).unwrap();
        let snap=Snapshot{primary:"rust".into(),generation:"g".into(),..Snapshot::default()};
        c.apply(Applied{role:Role::Primary,snapshot:Some(snap),reason:"ACTIVE",renew_lease:false,recovery_authorized:false},now);
        c.healthy=true;c.replacement_exclusion=Some(("g".into(),"old".into()));
        let fleet=Response{status:200,body:serde_json::to_vec(&json!([{"document":{"fields":{
            "agent_instance_id":ha_wire::string_field("next"),"heartbeat_at_ms":ha_wire::int_field(now),"wms_ready":{"booleanValue":true}}}}])).unwrap()};
        let mut w=wire([fleet,snapshot("rust","","g"),status(409),snapshot("rust","","g"),status(409),snapshot("rust","","g"),status(409)]);
        assert!(matches!(c.fleet(&mut w,&s,now),Err(Error::InvalidRevision)));
        assert!(!c.healthy);assert!(c.refresh);assert_eq!(c.replacement_exclusion,Some(("g".into(),"old".into())));
        assert_eq!(w.calls.len(),7);
    }
    #[test]fn same_generation_slot_refresh_keeps_recovery_and_pending_replenishment(){
        let now=time();let mut c=Coordinator::new("rust".into()).unwrap();
        let s=Snapshot{primary:"rust".into(),generation:"g".into(),..Snapshot::default()};
        c.apply(Applied{role:Role::Primary,snapshot:Some(s.clone()),reason:"ACTIVE_FAILOVER_LEASE",renew_lease:true,recovery_authorized:true},now);
        c.replacement_exclusion=Some(("g".into(),"old".into()));
        let mut next=s.clone();next.standby="a".into();
        c.apply(Applied{role:Role::Primary,snapshot:Some(next.clone()),reason:"ACTIVE",renew_lease:false,recovery_authorized:false},now+1);
        assert_eq!(c.recovery_at,now);assert_eq!(c.replacement_exclusion,Some(("g".into(),"old".into())));
        next.generation="other".into();
        c.apply(Applied{role:Role::Primary,snapshot:Some(next),reason:"ACTIVE",renew_lease:false,recovery_authorized:false},now+2);
        assert_eq!(c.recovery_at,0);assert!(c.replacement_exclusion.is_none());
    }
    #[test]fn failed_role_refresh_revokes_lease_mailbox(){
        let now=time();let mut c=Coordinator::new("rust".into()).unwrap();
        let s=std::sync::Arc::new(session());
        // Standby has no periodic lease writes; use the real mailbox and
        // observe revocation after an explicit role refresh failure.
        let mut w=wire([snapshot("legacy","rust","g")]);
        c.refresh_role(&mut w,&s,||local(now),||"new".into()).unwrap();
        let mut lane=crate::ha_lease::LeaseLane::start(wire([]),"rust".into(),195).unwrap();
        c.update_lease_lane(&lane,s.clone(),local(now));
        assert!(lane.has_input());
        assert!(c.refresh_role(&mut w,&s,||local(now),||"new".into()).is_err());
        c.update_lease_lane(&lane,s,local(now));
        assert!(!lane.has_input());
        lane.stop().unwrap();
    }
    #[test]fn sku_only_window_never_admits_confirm(){
        let now=ha_wire::utc_ms("2026-12-06T22:15:00Z").unwrap();let l=local(now);
        assert!(l.ha(None));assert!(!l.relay(None));assert!(!Local{owned_browser:false,..l}.ha(None));
    }
    #[test]fn release_removes_only_owned_role_and_presence(){
        let now=time();let mut c=Coordinator::new("rust".into()).unwrap();let s=session();
        let mut w=wire([snapshot("legacy","rust","g"),snapshot("legacy","rust","g"),status(200),status(200)]);
        c.refresh_role(&mut w,&s,||local(now),||"new".into()).unwrap();
        c.release(&mut w,&s,195,now,||"new".into()).unwrap();
        assert_eq!(c.role(),Role::DeepHibernate);
        assert_eq!(w.calls[2].2["fields"]["primary_agent_instance_id"]["stringValue"],"legacy");
        assert_eq!(w.calls[2].2["fields"]["standby_agent_instance_id"]["stringValue"],"");
        assert!(w.calls[3].1.ends_with("/relay_poc_agents/rust"));
    }
}
