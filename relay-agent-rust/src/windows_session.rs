//! Windows-only v2 local identity and DPAPI session storage.
//! v195 Program.cs SaveStoredSession / LoadStoredSession / LoadOrCreateAgentInstanceId.
//! Caller uses the isolated v2 path and obtains a fresh authenticated token and
//! shared session claim before any business operation. Stored role is a hint,
//! never an authoritative role grant. No plaintext credentials are persisted.
#![cfg(windows)]
use serde_json::Value;
use std::{ffi::c_void,fs,io,path::Path,ptr,slice};
#[repr(C)]
struct Blob{len:u32,data:*mut u8}
#[repr(C)]
#[derive(Default)]
struct Guid{d1:u32,d2:u16,d3:u16,d4:[u8;8]}
#[link(name="crypt32")]
extern "system"{
    fn CryptProtectData(input:*const Blob,description:*const u16,entropy:*const Blob,
        reserved:*const c_void,prompt:*const c_void,flags:u32,output:*mut Blob)->i32;
    fn CryptUnprotectData(input:*const Blob,description:*mut *mut u16,entropy:*const Blob,
        reserved:*const c_void,prompt:*const c_void,flags:u32,output:*mut Blob)->i32;
}
#[link(name="kernel32")]
extern "system"{
    fn LocalFree(mem:*mut c_void)->*mut c_void;
    fn MoveFileExW(existing:*const u16,new:*const u16,flags:u32)->i32;
}
#[link(name="ole32")]
extern "system"{fn CoCreateGuid(guid:*mut Guid)->i32;}
const UI_FORBIDDEN:u32=1;
const REPLACE_EXISTING:u32=1;
const WRITE_THROUGH:u32=8;
const MAX_FILE:usize=1024*1024;

fn wipe(bytes:&mut [u8]){
    for b in bytes{unsafe{ptr::write_volatile(b,0);}}
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}
struct Secret(Vec<u8>);
impl Drop for Secret{fn drop(&mut self){wipe(&mut self.0);}}
struct OwnedBlob(Blob);
impl Drop for OwnedBlob{
    fn drop(&mut self){
        if !self.0.data.is_null(){
            unsafe{
                wipe(slice::from_raw_parts_mut(self.0.data,self.0.len as usize));
                LocalFree(self.0.data.cast());
            }
        }
    }
}
fn dpapi(input:&[u8],decrypt:bool)->io::Result<Secret>{dpapi_with_entropy(input,decrypt,None)}
fn dpapi_with_entropy(input:&[u8],decrypt:bool,entropy:Option<&[u8]>)->io::Result<Secret>{
    if input.len()>MAX_FILE{return Err(io::Error::new(io::ErrorKind::InvalidData,"DPAPI_INPUT_OVERSIZE"));}
    let input=Blob{len:input.len() as u32,data:input.as_ptr() as *mut u8};
    let entropy_blob=entropy.map(|s|Blob{len:s.len() as u32,data:s.as_ptr() as *mut u8});
    let entropy_ptr=entropy_blob.as_ref().map_or(ptr::null(),|b|b as *const Blob);
    let mut out=OwnedBlob(Blob{len:0,data:ptr::null_mut()});
    let ok=unsafe{
        if decrypt{CryptUnprotectData(&input,ptr::null_mut(),entropy_ptr,ptr::null(),ptr::null(),UI_FORBIDDEN,&mut out.0)}
        else{CryptProtectData(&input,ptr::null(),entropy_ptr,ptr::null(),ptr::null(),UI_FORBIDDEN,&mut out.0)}
    };
    if ok==0{return Err(io::Error::last_os_error());}
    if out.0.data.is_null()||out.0.len==0||out.0.len as usize>MAX_FILE{
        return Err(io::Error::new(io::ErrorKind::InvalidData,"DPAPI_OUTPUT_INVALID"));
    }
    Ok(Secret(unsafe{slice::from_raw_parts(out.0.data,out.0.len as usize)}.to_vec()))
}
// Rust-only E175 metadata, protected for the current Windows user and
// domain-separated from session/exit secrets. The caller validates the cache.
const NETWORK_CACHE_ENTROPY:&[u8]=b"SUPRA-RUST-V2-NETWORK-CAPABILITY";
pub(crate) fn load_network_cache(data:&Path)->io::Result<Vec<u8>>{
    use std::io::Read;
    let mut bytes=Vec::new();fs::File::open(data.join("network-capability.dpapi"))?.take(16_385).read_to_end(&mut bytes)?;
    if bytes.len()>16_384{return Err(io::Error::new(io::ErrorKind::InvalidData,"NETWORK_CACHE_OVERSIZE"));}
    let raw=dpapi_with_entropy(&bytes,true,Some(NETWORK_CACHE_ENTROPY))?;
    if raw.0.len()>8192{return Err(io::Error::new(io::ErrorKind::InvalidData,"NETWORK_CACHE_OVERSIZE"));}
    Ok(raw.0.clone())
}
pub(crate) fn save_network_cache(data:&Path,raw:&[u8])->io::Result<()>{
    if raw.len()>8192{return Err(io::Error::new(io::ErrorKind::InvalidData,"NETWORK_CACHE_OVERSIZE"));}
    let encrypted=dpapi_with_entropy(raw,false,Some(NETWORK_CACHE_ENTROPY))?;
    if encrypted.0.len()>16_384{return Err(io::Error::new(io::ErrorKind::InvalidData,"NETWORK_CACHE_OVERSIZE"));}
    atomic_write(&data.join("network-capability.dpapi"),&encrypted.0)
}
pub fn fresh_guid()->io::Result<String>{
    let mut guid=Guid::default();
    let hr=unsafe{CoCreateGuid(&mut guid)};
    if hr<0{return Err(io::Error::from_raw_os_error(hr));}
    let mut id=format!("{:08x}{:04x}{:04x}",guid.d1,guid.d2,guid.d3);
    for byte in guid.d4{id.push_str(&format!("{byte:02x}"));}
    Ok(id)
}
fn normalize_guid(s:&str)->Option<String>{
    let s=s.trim().trim_start_matches('{').trim_end_matches('}');
    let clean=s.replace('-',"");
    if clean.len()==32&&clean.bytes().all(|b|b.is_ascii_hexdigit()){Some(clean.to_ascii_lowercase())}else{None}
}
fn wide(path:&Path)->Vec<u16>{
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}
pub(crate) fn atomic_write(path:&Path,bytes:&[u8])->io::Result<()>{
    use std::io::Write;
    if let Some(parent)=path.parent(){fs::create_dir_all(parent)?;}
    let tmp=path.with_extension(format!("tmp-{}",fresh_guid()?));
    let result=(||{
        let mut f=fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        f.write_all(bytes)?;f.sync_all()?;drop(f);
        if unsafe{MoveFileExW(wide(&tmp).as_ptr(),wide(path).as_ptr(),REPLACE_EXISTING|WRITE_THROUGH)}==0{
            return Err(io::Error::last_os_error());
        }
        Ok(())
    })();
    if result.is_err(){let _=fs::remove_file(&tmp);}
    result
}
// v195 role hint: the SHA-256 fingerprint is only a local probe-order hint.
// It cannot grant a role; authenticated claims and session CAS remain required.
fn role_hint_key(identifier:&str)->Option<String>{
    use sha2::{Digest,Sha256};
    if crate::auth::privileged_login(identifier).is_some()||
        crate::auth::firebase_email(identifier,"ADMIN").is_err(){return None;}
    let hash=Sha256::digest(identifier.trim().to_ascii_lowercase().as_bytes());
    Some(hash[..6].iter().map(|b|format!("{b:02x}")).collect::<Vec<_>>().join(""))
}
fn role_hints(path:&Path)->io::Result<serde_json::Map<String,Value>>{
    use std::io::Read;
    let mut bytes=Vec::new();
    fs::File::open(path)?.take(MAX_FILE as u64+1).read_to_end(&mut bytes)?;
    if bytes.len()>MAX_FILE{return Err(invalid());}
    serde_json::from_slice(&bytes).map_err(|_|invalid())
}
pub(crate) fn load_role_hint(path:&Path,identifier:&str)->Option<String>{
    let key=role_hint_key(identifier)?;
    let hints=role_hints(path).ok()?;
    let role=hints.get(&key)?.as_str()?;
    matches!(role,"ADMIN"|"PICKPACK_ADMIN").then(||role.to_owned())
}
pub(crate) fn save_role_hint(path:&Path,identifier:&str,role:&str)->io::Result<()>{
    if !matches!(role,"ADMIN"|"PICKPACK_ADMIN"){return Err(invalid());}
    let key=role_hint_key(identifier).ok_or_else(invalid)?;
    let mut hints=role_hints(path).unwrap_or_default();
    if hints.get(&key).and_then(Value::as_str)==Some(role){return Ok(());}
    // Retain only fingerprint/role entries; do not propagate arbitrary data
    // from a corrupted local preference file.
    hints.retain(|k,v|k.len()==12&&k.bytes().all(|b|b.is_ascii_hexdigit())&&
        matches!(v.as_str(),Some("ADMIN"|"PICKPACK_ADMIN")));
    hints.insert(key,Value::String(role.to_owned()));
    let bytes=serde_json::to_vec(&hints).map_err(|_|invalid())?;
    if bytes.len()>MAX_FILE{return Err(invalid());}
    atomic_write(path,&bytes)
}
/// E141 local opt-in only: encrypted exact binding, never session credentials.
pub(crate) fn monitor_opt_in(path:&Path,binding:&[u8])->bool{
    use std::io::Read;
    (||->io::Result<bool>{
        let mut bytes=Vec::new();fs::File::open(path)?.take(8193).read_to_end(&mut bytes)?;
        if bytes.len()>8192{return Ok(false);}
        Ok(dpapi(&bytes,true)?.0==binding)
    })().unwrap_or(false)
}
pub(crate) fn set_monitor_opt_in(path:&Path,binding:&[u8],enabled:bool)->io::Result<()>{
    if enabled{atomic_write(path,&dpapi(binding,false)?.0)?;}
    else{match fs::remove_file(path){Ok(())=>{},Err(e) if e.kind()==io::ErrorKind::NotFound=>{},Err(e)=>return Err(e)}}
    if monitor_opt_in(path,binding)!=enabled{return Err(io::Error::other("WEB_MONITOR_SETTING_NOT_VERIFIED"));}
    Ok(())
}
/// E036 per-installation UI preference. No authentication or provider data.
pub fn save_theme_choice(data:&Path,mode:&str)->io::Result<()>{
    if !matches!(mode,"LIGHT"|"AUTO"|"DARK"){return Err(io::Error::other("THEME_CHOICE_INVALID"));}
    atomic_write(&data.join("theme-choice.txt"),mode.as_bytes())
}
/// Call only after acquiring the independent v2 named mutex.
pub fn load_or_create_instance_id(path:&Path)->io::Result<String>{
    let result=(||{
        if path.exists(){
            if let Some(id)=normalize_guid(&fs::read_to_string(path)?){return Ok(id);}
        }
        let id=fresh_guid()?;
        atomic_write(path,id.as_bytes())?;
        Ok::<String,io::Error>(id)
    })();
    match result{Ok(id)=>Ok(id),Err(_)=>Ok(format!("ephemeral-{}",fresh_guid()?))}
}
/// Deliberately not Debug; no ID token is persisted.
pub struct StoredSession{
    pub refresh_token:String,pub firebase_uid:String,pub app_user_id:String,
    pub login_name:String,pub role:String,pub base_role:String,
}
impl StoredSession{
    /// Local DPAPI protects the cached refresh token; it is not authorization.
    /// Bind both persisted account identifiers to the server-refreshed actor.
    pub(crate) fn matches_actor(&self,s:&crate::auth::AuthenticatedSession)->bool{
        !self.firebase_uid.trim().is_empty()&&!self.app_user_id.trim().is_empty()&&
            self.firebase_uid==s.firebase_uid&&self.app_user_id==s.app_user_id
    }
}
impl Drop for StoredSession{
    fn drop(&mut self){unsafe{wipe(self.refresh_token.as_bytes_mut());}}
}
fn invalid()->io::Error{io::Error::new(io::ErrorKind::InvalidData,"STORED_AGENT_SESSION_INVALID")}
pub fn save_session(path:&Path,s:&StoredSession)->io::Result<()>{
    if s.refresh_token.trim().is_empty(){return Err(invalid());}
    // Serialize directly into a single buffer to avoid cloning the refresh token
    // into an intermediate JSON object. The string serializer escapes JSON.
    let mut payload=Secret(Vec::new());
    payload.0.push(b'{');
    for (index,(key,value)) in [
        ("refresh_token",&s.refresh_token),("firebase_uid",&s.firebase_uid),("app_user_id",&s.app_user_id),
        ("login_name",&s.login_name),("role",&s.role),("base_role",&s.base_role)
    ].iter().enumerate(){
        if index>0{payload.0.push(b',');}
        serde_json::to_writer(&mut payload.0,key).map_err(|_|invalid())?;
        payload.0.push(b':');serde_json::to_writer(&mut payload.0,value).map_err(|_|invalid())?;
    }
    payload.0.push(b'}');
    let encrypted=dpapi(&payload.0,false)?;
    atomic_write(path,&encrypted.0)
}
pub fn load_session(path:&Path)->io::Result<Option<StoredSession>>{
    use std::io::Read;
    let file=match fs::File::open(path){
        Ok(f)=>f,Err(e) if e.kind()==io::ErrorKind::NotFound=>return Ok(None),Err(e)=>return Err(e)
    };
    let mut encrypted=Vec::new();
    file.take(MAX_FILE as u64+1).read_to_end(&mut encrypted)?;
    let raw=dpapi(&encrypted,true)?;
    let mut value:Value=serde_json::from_slice(&raw.0).map_err(|_|invalid())?;
    let take=|v:&mut Value,key:&str|v.get_mut(key).map(|v|match v.take(){
        Value::String(s)=>s,_=>String::new()
    }).unwrap_or_default();
    let session=StoredSession{
        refresh_token:take(&mut value,"refresh_token"),firebase_uid:take(&mut value,"firebase_uid"),
        app_user_id:take(&mut value,"app_user_id"),login_name:take(&mut value,"login_name"),
        role:take(&mut value,"role"),base_role:take(&mut value,"base_role")
    };
    if session.refresh_token.trim().is_empty(){return Err(invalid());}
    Ok(Some(session))
}
pub fn clear_session(path:&Path)->io::Result<()>{
    match fs::remove_file(path){Ok(())=>Ok(()),Err(e) if e.kind()==io::ErrorKind::NotFound=>Ok(()),Err(e)=>Err(e)}
}

#[cfg(test)]
mod tests{
    #[test]fn persisted_identity_never_restores_a_different_app_actor(){
        use super::*;
        let mut saved=StoredSession{refresh_token:"synthetic".into(),firebase_uid:"uid-a".into(),app_user_id:"user-a".into(),login_name:"fixture".into(),role:"ADMIN".into(),base_role:"ADMIN".into()};
        let mut actor=crate::auth::AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"synthetic".into(),firebase_uid:"uid-a".into(),app_user_id:"user-a".into(),login_name:"fixture".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:10000};
        assert!(saved.matches_actor(&actor));actor.app_user_id="user-b".into();assert!(!saved.matches_actor(&actor));
        actor.app_user_id="user-a".into();actor.firebase_uid="uid-b".into();assert!(!saved.matches_actor(&actor));
        actor.firebase_uid="uid-a".into();saved.app_user_id.clear();assert!(!saved.matches_actor(&actor));
    }
    use super::*;
    struct Temp(std::path::PathBuf);
    impl Temp{
        fn new()->Self{Self(std::env::temp_dir().join(format!("supra-rust-ci-{}",fresh_guid().unwrap())))}
    }
    impl Drop for Temp{fn drop(&mut self){let _=fs::remove_dir_all(&self.0);}}
    #[test]
    fn dpapi_roundtrip_and_no_plaintext_file(){
        let t=Temp::new();let p=t.0.join("session.bin");
        assert!(load_session(&p).unwrap().is_none());
        let s=StoredSession{refresh_token:"synthetic-refresh-only".into(),firebase_uid:"synthetic-uid".into(),
            app_user_id:"synthetic-account".into(),login_name:"synthetic-login".into(),
            role:"ADMIN".into(),base_role:"ADMIN".into()};
        save_session(&p,&s).unwrap();
        let encrypted=fs::read(&p).unwrap();
        assert!(!encrypted.windows(s.refresh_token.len()).any(|w|w==s.refresh_token.as_bytes()));
        let loaded=load_session(&p).unwrap().unwrap();
        assert_eq!(loaded.refresh_token,s.refresh_token);assert_eq!(loaded.role,"ADMIN");
        assert_eq!(loaded.firebase_uid,s.firebase_uid);
        clear_session(&p).unwrap();assert!(load_session(&p).unwrap().is_none());
        fs::write(&p,b"invalid encrypted blob").unwrap();
        assert!(load_session(&p).is_err());
    }
    #[test]
    fn role_hint_is_local_bounded_and_not_an_authority(){
        let t=Temp::new();let p=t.0.join("role-hints.json");
        assert_eq!(load_role_hint(&p,"Example"),None);
        save_role_hint(&p," Example ","PICKPACK_ADMIN").unwrap();
        assert_eq!(load_role_hint(&p,"example").as_deref(),Some("PICKPACK_ADMIN"));
        assert_eq!(load_role_hint(&p,"other"),None);
        assert_eq!(load_role_hint(&p,"admin"),None);
        assert!(save_role_hint(&p,"example","OWNER").is_err());
        let raw=fs::read_to_string(&p).unwrap();
        assert!(!raw.contains("example"));
        save_role_hint(&p,"example","PICKPACK_ADMIN").unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(),raw);
        fs::write(&p,b"bad json").unwrap();
        assert_eq!(load_role_hint(&p,"example"),None);
        save_role_hint(&p,"example","ADMIN").unwrap();
        assert_eq!(load_role_hint(&p,"example").as_deref(),Some("ADMIN"));
    }
    #[test]
    fn identity_persists_without_colliding_across_paths(){
        let t=Temp::new();
        let a=t.0.join("a").join("agent-instance-id.txt");
        let b=t.0.join("b").join("agent-instance-id.txt");
        let id=load_or_create_instance_id(&a).unwrap();
        assert_eq!(id.len(),32);
        assert_eq!(load_or_create_instance_id(&a).unwrap(),id);
        assert_ne!(load_or_create_instance_id(&b).unwrap(),id);
        fs::write(&a,b"invalid id").unwrap();
        assert_ne!(load_or_create_instance_id(&a).unwrap(),id);
    }
}

impl From<&crate::auth::AuthenticatedSession> for StoredSession{
    fn from(s:&crate::auth::AuthenticatedSession)->Self{
        Self{refresh_token:s.refresh_token.clone(),firebase_uid:s.firebase_uid.clone(),app_user_id:s.app_user_id.clone(),
            login_name:s.login_name.clone(),role:s.role.clone(),base_role:s.base_role.clone()}
    }
}
/// Concrete binding for RuntimeProof; caller supplies isolated LocalPaths only.
pub struct SessionPersistence<'a>{paths:&'a crate::local_identity::LocalPaths}
impl<'a> SessionPersistence<'a>{
    pub fn new(paths:&'a crate::local_identity::LocalPaths)->Self{Self{paths}}
}
impl crate::runtime_proof::Persistence for SessionPersistence<'_>{
    fn save(&mut self,session:&crate::auth::AuthenticatedSession)->Result<(),crate::sku_publish::Error>{
        save_session(&self.paths.session,&StoredSession::from(session)).map_err(|_|crate::sku_publish::Error::WorkerRejected)
    }
}
#[cfg(test)]
mod persistence_tests{
    use super::*;
    use crate::runtime_proof::Persistence;
    #[test]fn runtime_persists_refresh_only_in_v2_namespace(){
        let root=std::env::temp_dir().join(format!("supra-rust-ci-{}",fresh_guid().unwrap()));
        let paths=crate::local_identity::LocalPaths::from_local_app_data(&root).unwrap();
        let session=crate::auth::AuthenticatedSession{id_token:"synthetic-id-not-stored".into(),refresh_token:"synthetic-refresh".into(),
            firebase_uid:"u".into(),app_user_id:"u".into(),login_name:"u".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:1000000};
        let result=SessionPersistence::new(&paths).save(&session);
        assert!(result.is_ok());let stored=load_session(&paths.session).unwrap().unwrap();
        assert_eq!(stored.refresh_token,"synthetic-refresh");assert_eq!(stored.firebase_uid,"u");
        let _=fs::remove_dir_all(root);
    }
}

// v195 ExitAuthorization.cs: PBKDF2-HMAC-SHA1, random 16-byte salt,
// 120000 rounds, 32-byte verifier. The local v2 format and entropy are
// independent; never read or overwrite a v195 verifier.
const EXIT_ITERATIONS:u64=120_000;
const EXIT_ENTROPY:&[u8]=b"SUPRA.Inventory.AgentExit.RustV2.v1";
#[link(name="bcrypt")]
extern "system"{
    fn BCryptOpenAlgorithmProvider(handle:*mut *mut c_void,alg:*const u16,implementation:*const u16,flags:u32)->i32;
    fn BCryptCloseAlgorithmProvider(handle:*mut c_void,flags:u32)->i32;
    fn BCryptGenRandom(handle:*mut c_void,buffer:*mut u8,len:u32,flags:u32)->i32;
    fn BCryptDeriveKeyPBKDF2(handle:*mut c_void,password:*const u8,password_len:u32,
        salt:*const u8,salt_len:u32,iterations:u64,output:*mut u8,output_len:u32,flags:u32)->i32;
}
struct Algorithm(*mut c_void);
impl Drop for Algorithm{fn drop(&mut self){unsafe{BCryptCloseAlgorithmProvider(self.0,0);}}}
fn verifier_hash(password:&str,salt:&[u8])->io::Result<Secret>{
    if password.is_empty()||password.len()>65536||salt.len()!=16{return Err(invalid());}
    let alg:Vec<u16>="SHA1".encode_utf16().chain(std::iter::once(0)).collect();
    let mut raw=ptr::null_mut();
    let code=unsafe{BCryptOpenAlgorithmProvider(&mut raw,alg.as_ptr(),ptr::null(),8)};
    if code<0||raw.is_null(){return Err(io::Error::from_raw_os_error(code));}
    let handle=Algorithm(raw);
    let mut out=Secret(vec![0;32]);
    let code=unsafe{BCryptDeriveKeyPBKDF2(handle.0,password.as_ptr(),password.len() as u32,
        salt.as_ptr(),salt.len() as u32,EXIT_ITERATIONS,out.0.as_mut_ptr(),32,0)};
    if code<0{return Err(io::Error::from_raw_os_error(code));}
    Ok(out)
}
pub fn save_exit_verifier(path:&Path,user:&str,password:&str)->io::Result<()>{
    if user.trim().is_empty()||user.len()>4096{return Err(invalid());}
    let mut salt=Secret(vec![0;16]);
    let status=unsafe{BCryptGenRandom(ptr::null_mut(),salt.0.as_mut_ptr(),16,2)};
    if status<0{return Err(io::Error::from_raw_os_error(status));}
    let hash=verifier_hash(password,&salt.0)?;
    // Compact versioned binary envelope, encrypted before atomic write.
    let mut payload=Secret(Vec::with_capacity(53+user.len()));
    payload.0.push(1);
    payload.0.extend_from_slice(&(user.len() as u32).to_le_bytes());
    payload.0.extend_from_slice(user.as_bytes());
    payload.0.extend_from_slice(&salt.0);payload.0.extend_from_slice(&hash.0);
    let encrypted=dpapi_with_entropy(&payload.0,false,Some(EXIT_ENTROPY))?;
    atomic_write(path,&encrypted.0)
}
pub fn verify_exit_password(path:&Path,user:&str,password:&str)->bool{
    fn check(path:&Path,user:&str,password:&str)->io::Result<bool>{
        use std::io::Read;
        if user.trim().is_empty()||password.is_empty(){return Ok(false);}
        let mut encrypted=Vec::new();
        fs::File::open(path)?.take(MAX_FILE as u64+1).read_to_end(&mut encrypted)?;
        let plain=dpapi_with_entropy(&encrypted,true,Some(EXIT_ENTROPY))?;
        let b=&plain.0;
        if b.first()!=Some(&1)||b.len()<53{return Ok(false);}
        let size=u32::from_le_bytes(b[1..5].try_into().map_err(|_|invalid())?) as usize;
        if size>4096||size+53!=b.len()||b.get(5..5+size)!=Some(user.as_bytes()){return Ok(false);}
        let actual=verifier_hash(password,&b[5+size..21+size])?;
        let expected=&b[21+size..];
        let mut diff=0u8;
        for (a,e) in actual.0.iter().zip(expected){diff|=a^e;}
        Ok(diff==0)
    }
    check(path,user,password).unwrap_or(false)
}
#[cfg(test)]
mod exit_verifier_tests{
    use super::*;
    #[test]fn verifier_bound_to_user_and_password_and_dpapi(){
        let dir=std::env::temp_dir().join(format!("supra-rust-ci-{}",fresh_guid().unwrap()));
        let path=dir.join("exit-verifier.bin");
        save_exit_verifier(&path,"test-user","test-password").unwrap();
        assert!(verify_exit_password(&path,"test-user","test-password"));
        assert!(!verify_exit_password(&path,"other","test-password"));
        assert!(!verify_exit_password(&path,"test-user","wrong"));
        assert!(dpapi(&fs::read(&path).unwrap(),true).is_err());
        fs::write(&path,b"bad").unwrap();
        assert!(!verify_exit_password(&path,"test-user","test-password"));
        let _=fs::remove_dir_all(dir);
    }
}
