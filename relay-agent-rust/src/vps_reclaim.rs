//! v195 FirestoreVpsReclaim.cs + role-loop admission checks.
//! Decision policy only; caller must use existing Firestore documents and CAS.
//! Reclaim is not an unconditional takeover and never depends on app version.
pub const REQUEST_CADENCE_MS: i64 = 15 * 60 * 1000;
pub const REQUEST_TTL_MS: i64 = 120_000;
pub const RECLAIM_CHECK_INTERVAL_MS: i64 = 30_000;
fn real_role(role:&str,base:&str)->bool {
    (role=="ADMIN" && base=="ADMIN") || (role=="PICKPACK_ADMIN" && base=="PICKPACK_ADMIN")
}
pub fn is_vps(login:&str,role:&str,base:&str)->bool {
    login.trim().eq_ignore_ascii_case("vps") && real_role(role,base)
}
pub fn is_owner(login:&str,role:&str,base:&str)->bool {
    let login=login.trim();
    (login.eq_ignore_ascii_case("admin") || login.eq_ignore_ascii_case("tamnv2"))
        && real_role(role,base)
}
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReclaimRecord {
    pub status:String,
    pub request_id:String,
    pub created_at_ms:i64,
    pub approved_at_ms:i64,
    pub expires_at_ms:i64,
    pub revision:String,
}
/// Only a currently pending, unexpired request may be presented to an Owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Notice{pub request_id:String,pub expires_at_ms:i64}
pub fn notice(record:&ReclaimRecord,now:i64)->Option<Notice>{
    (now>0&&record.status=="PENDING"&&!record.request_id.trim().is_empty()&&
        record.created_at_ms>0&&record.created_at_ms<=now.saturating_add(5000)&&
        record.expires_at_ms>now&&!record.revision.trim().is_empty()).then(||
        Notice{request_id:record.request_id.clone(),expires_at_ms:record.expires_at_ms})
}
#[derive(Clone, Copy)]
pub struct RoleView<'a> {
    pub primary:&'a str,
    pub manual_holder:&'a str,
    pub generation:&'a str,
}
pub fn should_check_reclaim(vps:bool,roles:Option<RoleView<'_>>,ha_allowed:bool,
    wms_ready:bool,instance:&str,last_check_ms:i64,now_ms:i64)->bool {
    vps && ha_allowed && wms_ready && roles.is_some_and(|r|
        r.primary != instance && r.manual_holder==r.primary &&
        !r.primary.trim().is_empty() && !r.generation.trim().is_empty()) &&
        (last_check_ms==0 || now_ms.saturating_sub(last_check_ms)>=RECLAIM_CHECK_INTERVAL_MS)
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Cas<'a> { Absent, Revision(&'a str) }
pub fn request_cas<'a>(vps:bool,instance:&str,primary:&str,generation:&str,
    last:Option<&'a ReclaimRecord>,now_ms:i64)->Option<Cas<'a>> {
    if !vps || now_ms<=0 || instance==primary || [instance,primary,generation].iter().any(|s|s.trim().is_empty()) {return None;}
    if let Some(r)=last {
        let anchor=if r.status=="DEFERRED" && r.approved_at_ms>0 {r.approved_at_ms}else{r.created_at_ms};
        if anchor>0 && now_ms.saturating_sub(anchor)<REQUEST_CADENCE_MS {return None;}
        if !r.revision.trim().is_empty(){return Some(Cas::Revision(&r.revision));}
        return None; // existing record without usable CAS evidence
    }
    Some(Cas::Absent)
}
pub fn owner_decision_cas<'a>(owner:bool,request_id:&str,last:Option<&'a ReclaimRecord>,
    now_ms:i64)->Option<&'a str> {
    if !owner || request_id.trim().is_empty(){return None;}
    last.filter(|r|r.request_id==request_id&&notice(r,now_ms).is_some()).map(|r|r.revision.as_str())
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn exact_privileged_roles(){
        assert!(is_vps(" VPS ","ADMIN","ADMIN"));
        assert!(!is_vps("vps","ADMIN","PICKER"));
        assert!(!is_vps("other","ADMIN","ADMIN"));
        assert!(is_owner("tamnv2","PICKPACK_ADMIN","PICKPACK_ADMIN"));
        assert!(!is_owner("vps","ADMIN","ADMIN"));
    }
    #[test]
    fn manual_primary_requires_ready_vps_and_generation(){
        let r=RoleView{primary:"old",manual_holder:"old",generation:"g"};
        assert!(should_check_reclaim(true,Some(r),true,true,"new",0,100_000));
        assert!(!should_check_reclaim(true,Some(r),true,false,"new",0,100_000));
        assert!(!should_check_reclaim(true,Some(r),true,true,"old",0,100_000));
        assert!(!should_check_reclaim(true,Some(RoleView{generation:"",..r}),true,true,"new",0,100_000));
        assert!(!should_check_reclaim(true,Some(RoleView{manual_holder:"other",..r}),true,true,"new",0,100_000));
        assert!(!should_check_reclaim(true,Some(r),true,true,"new",70_001,100_000));
        assert!(should_check_reclaim(true,Some(r),true,true,"new",70_000,100_000));
    }
    #[test]
    fn cadence_anchored_to_actual_deferral(){
        let r=ReclaimRecord{status:"DEFERRED".into(),created_at_ms:100_000,
            approved_at_ms:200_000,revision:"rev".into(),..Default::default()};
        let boundary=200_000+REQUEST_CADENCE_MS;
        assert_eq!(request_cas(true,"v","p","g",Some(&r),boundary-1),None);
        assert_eq!(request_cas(true,"v","p","g",Some(&r),boundary),Some(Cas::Revision("rev")));
        assert_eq!(request_cas(true,"v","p","g",None,boundary),Some(Cas::Absent));
        assert_eq!(request_cas(false,"v","p","g",None,boundary),None);
        assert_eq!(request_cas(true,"v","p","",None,boundary),None);
        assert_eq!(request_cas(true,"v","v","g",None,boundary),None);
        assert_eq!(request_cas(true,"v","p","g",Some(&ReclaimRecord::default()),boundary),None);
        assert_eq!(request_cas(true,"v","p","g",None,0),None);
    }
    #[test]
    fn notice_is_live_pending_and_never_invents_authority(){
        let r=ReclaimRecord{status:"PENDING".into(),request_id:"synthetic".into(),
            created_at_ms:1000,expires_at_ms:121000,revision:"rev".into(),..Default::default()};
        assert_eq!(notice(&r,1000).unwrap().expires_at_ms,121000);
        assert!(notice(&r,121000).is_none());
        assert!(notice(&ReclaimRecord{status:"DEFERRED".into(),..r.clone()},1000).is_none());
        assert!(notice(&ReclaimRecord{revision:String::new(),..r.clone()},1000).is_none());
        assert!(notice(&ReclaimRecord{created_at_ms:0,..r},1000).is_none());
    }
    #[test]
    fn owner_cas_requires_exact_live_request(){
        let r=ReclaimRecord{status:"PENDING".into(),request_id:"r".into(),created_at_ms:100_000,
            expires_at_ms:100_000+REQUEST_TTL_MS,revision:"rev".into(),..Default::default()};
        assert_eq!(owner_decision_cas(true,"r",Some(&r),95_000),Some("rev"));
        assert_eq!(owner_decision_cas(true,"r",Some(&r),94_999),None);
        assert_eq!(owner_decision_cas(true,"r",Some(&r),r.expires_at_ms),None);
        assert_eq!(owner_decision_cas(false,"r",Some(&r),100_000),None);
        assert_eq!(owner_decision_cas(true,"wrong",Some(&r),100_000),None);
        assert_eq!(owner_decision_cas(true,"r",Some(&ReclaimRecord{revision:"".into(),..r}),100_000),None);
    }
}
