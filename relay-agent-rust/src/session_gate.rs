//! Port of the v195 FirestoreAgentSessionGate policy.
//! The Store implementation MUST use the existing authenticated Firestore
//! document keyed by Firebase UID, with server-side CAS. No local store is
//! provided for production. Version or machine name must not enter the key.

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session<'a> {
    pub firebase_uid: &'a str,
    pub app_user_id: &'a str,
    pub role: &'a str,
    pub base_role: &'a str,
    pub id_token: &'a str,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub agent_instance_id: String,
    pub update_time: String,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Claim {
    Claimed,
    Conflict { existing_instance: String },
}
#[derive(Debug, PartialEq, Eq)]
pub enum GateError<E> {
    InvalidSession, EmptyInstance, Contention, InvalidRevision, Transport(E),
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Precondition<'a> { Absent, Revision(&'a str) }
/// Adapter is responsible for exact v195 Firestore serialization, authentication,
/// mapping 404 to None and 409/412 to false; other errors must propagate.
pub trait Store {
    type Error;
    fn read(&mut self, session: &Session<'_>) -> Result<Option<Record>, Self::Error>;
    fn claim_cas(&mut self, session: &Session<'_>, instance: &str, machine: &str,
        claimed_at_ms: i64, condition: Precondition<'_>) -> Result<bool, Self::Error>;
    fn release_cas(&mut self, session: &Session<'_>, revision: &str) -> Result<(), Self::Error>;
}
fn valid(s: &Session<'_>) -> bool {
    !s.firebase_uid.trim().is_empty() && !s.id_token.trim().is_empty() &&
    ((s.role == "ADMIN" && s.base_role == "ADMIN") ||
     (s.role == "PICKPACK_ADMIN" && s.base_role == "PICKPACK_ADMIN"))
}
pub fn claim<T: Store>(store: &mut T, s: &Session<'_>, instance: &str, machine: &str,
    mut now_ms: impl FnMut() -> i64, force: bool) -> Result<Claim, GateError<T::Error>> {
    if !valid(s) { return Err(GateError::InvalidSession); }
    if instance.trim().is_empty() { return Err(GateError::EmptyInstance); }
    for _ in 0..4 {
        let current = store.read(s).map_err(GateError::Transport)?;
        if let Some(r) = &current {
            if r.agent_instance_id != instance && !force {
                return Ok(Claim::Conflict { existing_instance:r.agent_instance_id.clone() });
            }
        }
        let condition = match &current {
            Some(r) if !r.update_time.trim().is_empty() => Precondition::Revision(&r.update_time),
            _ => Precondition::Absent,
        };
        if store.claim_cas(s,instance,machine,now_ms(),condition).map_err(GateError::Transport)? {
            return Ok(Claim::Claimed);
        }
    }
    Err(GateError::Contention)
}
pub fn is_current<T: Store>(store: &mut T, s: &Session<'_>, instance: &str)
    -> Result<bool, GateError<T::Error>> {
    if !valid(s) { return Err(GateError::InvalidSession); }
    Ok(store.read(s).map_err(GateError::Transport)?
        .is_some_and(|r| r.agent_instance_id == instance))
}
/// Release errors must be treated as deferred, not as a successful logout
/// receipt. Fail closed if a revision is missing: never unconditionally delete
/// a possibly newer session. This is a deliberate defensive deviation from
/// the legacy malformed-record fallback; normal Firestore records have a revision.
pub fn release<T: Store>(store: &mut T, s: &Session<'_>, instance: &str)
    -> Result<(), GateError<T::Error>> {
    if !valid(s) { return Err(GateError::InvalidSession); }
    if let Some(r) = store.read(s).map_err(GateError::Transport)? {
        if r.agent_instance_id == instance {
            if r.update_time.trim().is_empty() { return Err(GateError::InvalidRevision); }
            store.release_cas(s,&r.update_time).map_err(GateError::Transport)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    #[derive(Default)]
    struct Fake { data:HashMap<String,Record>, seq:u32, deny:bool, tries:u32 }
    impl Store for Fake {
        type Error = ();
        fn read(&mut self,s:&Session<'_>)->Result<Option<Record>,()> {
            Ok(self.data.get(s.firebase_uid).cloned())
        }
        fn claim_cas(&mut self,s:&Session<'_>,i:&str,_:&str,_:i64,c:Precondition<'_>)->Result<bool,()> {
            self.tries += 1;
            if self.deny { return Ok(false); }
            let actual = self.data.get(s.firebase_uid);
            let matches = match (c,actual) {
                (Precondition::Absent,None)=>true,
                (Precondition::Revision(v),Some(r))=>v==r.update_time,
                _=>false,
            };
            if !matches { return Ok(false); }
            self.seq += 1;
            self.data.insert(s.firebase_uid.to_owned(),Record {
                agent_instance_id:i.to_owned(),update_time:self.seq.to_string() });
            Ok(true)
        }
        fn release_cas(&mut self,s:&Session<'_>,v:&str)->Result<(),()> {
            if self.data.get(s.firebase_uid).is_some_and(|r|r.update_time==v) {
                self.data.remove(s.firebase_uid); Ok(())
            } else { Err(()) }
        }
    }
    fn admin(uid:&str)->Session<'_> {
        Session{firebase_uid:uid,app_user_id:uid,role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"}
    }
    #[test]
    fn mixed_build_same_uid_conflicts_and_replaces_both_directions() {
        let mut f=Fake::default(); let s=admin("test-one");
        for (a,b) in [("legacy-instance","rust-instance"),("rust-instance","legacy-instance")] {
            assert_eq!(claim(&mut f,&s,a,"same-pc",||1,true),Ok(Claim::Claimed));
            assert_eq!(claim(&mut f,&s,b,"same-pc",||2,false),
                Ok(Claim::Conflict{existing_instance:a.to_owned()}));
            assert!(is_current(&mut f,&s,a).unwrap());
            assert!(!is_current(&mut f,&s,b).unwrap());
            assert_eq!(claim(&mut f,&s,b,"same-pc",||3,true),Ok(Claim::Claimed));
            release(&mut f,&s,a).unwrap();
            assert!(!is_current(&mut f,&s,a).unwrap());
            assert!(is_current(&mut f,&s,b).unwrap());
        }
    }
    #[test]
    fn two_accounts_same_pc_and_role_gate() {
        let mut f=Fake::default(); let a=admin("test-one"); let b=admin("test-two");
        claim(&mut f,&a,"legacy-instance","same-pc",||1,false).unwrap();
        claim(&mut f,&b,"rust-instance","same-pc",||2,false).unwrap();
        assert!(is_current(&mut f,&a,"legacy-instance").unwrap());
        assert!(is_current(&mut f,&b,"rust-instance").unwrap());
        let bad=Session{base_role:"PICKER",..a.clone()};
        assert_eq!(claim(&mut f,&bad,"other","same-pc",||3,true),Err(GateError::InvalidSession));
        assert_eq!(claim(&mut f,&a," ","same-pc",||3,true),Err(GateError::EmptyInstance));
    }
    #[test]
    fn contention_bounded_and_malformed_release_fails_closed() {
        let mut f=Fake{deny:true,..Fake::default()}; let s=admin("test-one");
        assert_eq!(claim(&mut f,&s,"i","pc",||1,false),Err(GateError::Contention));
        assert_eq!(f.tries,4);
        f.data.insert("test-one".into(),Record{agent_instance_id:"i".into(),update_time:"".into()});
        assert_eq!(release(&mut f,&s,"i"),Err(GateError::InvalidRevision));
        assert!(f.data.contains_key("test-one"));
    }
}
