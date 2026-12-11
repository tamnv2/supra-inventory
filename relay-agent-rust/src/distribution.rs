//! Independent, per-user Agent Rust package installation.
//! No v195 paths, provider traffic, session migration or shared state changes.
//! The signed setup executable pins the complete payload SHA-256 at build time.
use crate::{local_identity::{LocalPaths,EXE_NAME,HOST_EXE_NAME},update_channel::Version};
use sha2::{Digest,Sha256};
use std::{collections::HashSet,fs::{self,File,OpenOptions},io::{self,Read,Seek,SeekFrom,Write},path::{Path,PathBuf}};
const MAX_PACK:u64=1024*1024*1024;
const MAX_EXPANDED:u64=2*1024*1024*1024;
const MAX_ENTRIES:usize=20000;
const VERSION_FILE:&str="rust-version.txt";
const STAGE:&str="install-stage";
const BACKUP:&str="install-backup";
const MARKER:&str="install-transaction.txt";
const ROOTS:[&str;2]=["App","Runtime"];
fn denied()->io::Error{io::Error::other("RUST_INSTALL_PACKAGE_NOT_VERIFIED")}
fn io_zip(e:zip::result::ZipError)->io::Error{io::Error::other(e)}
fn digest_ok(s:&str)->bool{s.len()==64&&s.bytes().all(|x|x.is_ascii_digit()||(b'a'..=b'f').contains(&x))}
fn version_text(v:Version)->String{format!("{}.{}.{}",v.major,v.minor,v.patch)}
fn normal_dir(path:&Path)->io::Result<bool>{
    match fs::symlink_metadata(path){
        Ok(m) if m.is_dir()&&!m.file_type().is_symlink()&&path.canonicalize()?==path=>Ok(true),
        Ok(_)=>Err(denied()),
        Err(e) if e.kind()==io::ErrorKind::NotFound=>Ok(false),
        Err(e)=>Err(e),
    }
}
fn ensure_dir(path:&Path)->io::Result<()>{
    if !normal_dir(path)?{fs::create_dir(path)?;if !normal_dir(path)?{return Err(denied());}}
    Ok(())
}
fn regular(path:&Path)->io::Result<bool>{
    match fs::symlink_metadata(path){
        Ok(m) if m.is_file()&&!m.file_type().is_symlink()&&path.canonicalize()?==path=>Ok(true),
        Ok(_)=>Err(denied()),
        Err(e) if e.kind()==io::ErrorKind::NotFound=>Ok(false),
        Err(e)=>Err(e),
    }
}
fn component_ok(s:&str)->bool{
    if s.is_empty()||s.len()>180||s.ends_with('.')||s.ends_with(' ')||
        !s.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-'|b'.'|b' ')){return false;}
    let head=s.split('.').next().unwrap_or("").to_ascii_uppercase();
    !matches!(head.as_str(),""|"CON"|"PRN"|"AUX"|"NUL"|"COM1"|"COM2"|"COM3"|"COM4"|"COM5"|"COM6"|"COM7"|"COM8"|"COM9"|"LPT1"|"LPT2"|"LPT3"|"LPT4"|"LPT5"|"LPT6"|"LPT7"|"LPT8"|"LPT9")
}
fn entry_path(name:&str,directory:bool)->io::Result<PathBuf>{
    let name=if directory{name.strip_suffix('/').unwrap_or(name)}else{name};
    if name.len()>512||name.contains('\\'){return Err(denied());}
    let parts:Vec<_>=name.split('/').collect();
    if parts.len()>12||!parts.iter().all(|s|component_ok(s)){return Err(denied());}
    match parts.as_slice(){
        ["App"]|["Runtime"] if directory=>{},
        ["App",n] if !directory&&(*n==EXE_NAME||*n==HOST_EXE_NAME)=>{},
        ["Runtime",_,..]=>{},
        _=>return Err(denied()),
    }
    Ok(parts.iter().collect())
}
fn hash_reader(reader:&mut impl Read)->io::Result<String>{
    let mut hash=Sha256::new();let mut buf=[0u8;64*1024];let mut total=0u64;
    loop{
        let n=reader.read(&mut buf)?;if n==0{break;}
        total=total.checked_add(n as u64).ok_or_else(denied)?;
        if total>MAX_PACK{return Err(denied());}hash.update(&buf[..n]);
    }
    Ok(format!("{:x}",hash.finalize()))
}
/// Keep the verified ZIP immutable across hashing and extraction. Windows
/// File::open normally permits concurrent writers and deletion; the signed
/// setup pins the entire archive, including the unsigned-by-us runtime.
fn open_payload(path:&Path)->io::Result<File>{
    let mut options=OpenOptions::new();options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // FILE_SHARE_READ only
    }
    options.open(path)
}
fn extract(payload:&Path,expected:&str,stage:&Path,version:Version)->io::Result<()>{
    if !digest_ok(expected){return Err(denied());}
    let source=payload.canonicalize()?;
    if !regular(&source)?{return Err(denied());}
    let mut file=open_payload(&source)?;
    if file.metadata()?.len()>MAX_PACK||hash_reader(&mut file)?!=expected{return Err(denied());}
    file.seek(SeekFrom::Start(0))?;
    let mut zip=zip::ZipArchive::new(file).map_err(io_zip)?;
    if zip.len()==0||zip.len()>MAX_ENTRIES{return Err(denied());}
    let mut seen=HashSet::new();let mut total=0u64;
    for i in 0..zip.len(){
        let mut e=zip.by_index(i).map_err(io_zip)?;
        let dir=e.is_dir();
        if let Some(mode)=e.unix_mode(){
            let kind=mode&0o170000;
            if kind!=0&&kind!=if dir{0o040000}else{0o100000}{return Err(denied());}
        }
        let rel=entry_path(e.name(),dir)?;
        if !seen.insert(e.name().trim_end_matches('/').to_ascii_lowercase()){return Err(denied());}
        total=total.checked_add(e.size()).ok_or_else(denied)?;
        if total>MAX_EXPANDED{return Err(denied());}
        let target=stage.join(rel);
        if dir{fs::create_dir_all(&target)?;continue;}
        fs::create_dir_all(target.parent().ok_or_else(denied)?)?;
        let mut out=OpenOptions::new().write(true).create_new(true).open(&target)?;
        let len=e.size();
        let written=io::copy(&mut e.take(len.checked_add(1).ok_or_else(denied)?),&mut out)?;
        if written!=len{return Err(denied());}
    }
    for path in [stage.join("App").join(EXE_NAME),stage.join("App").join(HOST_EXE_NAME),stage.join("Runtime/msedgewebview2.exe")]{
        if !regular(&path)?||fs::metadata(&path)?.len()==0{return Err(denied());}
    }
    let mut v=OpenOptions::new().write(true).create_new(true).open(stage.join("App").join(VERSION_FILE))?;
    v.write_all(version_text(version).as_bytes())?;v.sync_all()?;
    Ok(())
}
fn root_dirs(base:&Path)->io::Result<(PathBuf,PathBuf)>{
    let base=base.canonicalize()?;
    let paths=LocalPaths::from_local_app_data(&base).ok_or_else(denied)?;
    let root=paths.install.parent().ok_or_else(denied)?.to_owned();
    ensure_dir(&root)?;ensure_dir(&paths.updates)?;
    Ok((root,paths.updates))
}
fn remove_owned_dir(path:&Path)->io::Result<()>{
    if normal_dir(path)?{fs::remove_dir_all(path)?;}Ok(())
}
fn cleanup(root:&Path,updates:&Path)->io::Result<()>{
    let marker=updates.join(MARKER);let backup=updates.join(BACKUP);let stage=updates.join(STAGE);
    // A transaction marker is written before moving either live directory.
    // Preserve previous App/Runtime on every interrupted/failed install.
    if regular(&marker)?{
        let mut text=String::new();File::open(&marker)?.take(64).read_to_string(&mut text)?;
        let v:Vec<_>=text.split('|').collect();
        if v.len()!=3||!matches!(v[0],"PREPARED"|"COMMITTED")||!matches!(v[1],"0"|"1")||!matches!(v[2],"0"|"1"){return Err(denied());}
        if v[0]=="PREPARED"{
            for (idx,name) in ROOTS.iter().enumerate(){
                let live=root.join(name);let old=backup.join(name);
                if normal_dir(&old)?{
                    remove_owned_dir(&live)?;fs::rename(old,live)?;
                }else if v[idx+1]=="0"{
                    // First install had no old directory.
                    remove_owned_dir(&live)?;
                }else if !normal_dir(&live)?{return Err(denied());}
            }
        }
        // Marker is removed only after verified rollback or committed pair.
        fs::remove_file(&marker)?;
    }
    remove_owned_dir(&stage)?;remove_owned_dir(&backup)?;Ok(())
}
fn write_marker(path:&Path,text:&str,create:bool)->io::Result<()>{
    let mut options=OpenOptions::new();options.write(true);
    if create{options.create_new(true);}else{options.truncate(true);}
    let mut f=options.open(path)?;f.write_all(text.as_bytes())?;f.sync_all()
}
/// A stopped installer may have left an incomplete pair. Do not start
/// authenticated runtime from it; rerun the verified installer to roll back.
/// Lightweight local preflight for the v195-equivalent "Tải Web Agent"
/// control. Integrity of downloaded bytes is enforced by the signed installer,
/// not by this existence/version check. No profile or legacy reads.
#[cfg(windows)]
pub fn web_bundle_available(base:&Path)->bool{
    (||->io::Result<bool>{
        let base=base.canonicalize()?;
        let p=LocalPaths::from_local_app_data(&base).ok_or_else(denied)?;
        if !startup_allowed(&base)?||!normal_dir(p.install.parent().ok_or_else(denied)?)?||!normal_dir(&p.install)?||
            !normal_dir(&p.runtime)?||!regular(&p.install.join(HOST_EXE_NAME))?||
            !regular(&p.runtime.join("msedgewebview2.exe"))?||!regular(&p.install.join(VERSION_FILE))?{return Ok(false);}
        if fs::metadata(p.install.join(HOST_EXE_NAME))?.len()==0||fs::metadata(p.runtime.join("msedgewebview2.exe"))?.len()==0{return Ok(false);}
        let mut version=String::new();File::open(p.install.join(VERSION_FILE))?.take(64).read_to_string(&mut version)?;
        Ok(version==version_text(Version::CURRENT))
    })().unwrap_or(false)
}
pub fn startup_allowed(base:&Path)->io::Result<bool>{
    let base=base.canonicalize()?;
    let p=LocalPaths::from_local_app_data(&base).ok_or_else(denied)?;
    if !normal_dir(p.install.parent().ok_or_else(denied)?)?{return Ok(true);}
    if !normal_dir(&p.updates)?{return Ok(true);}
    Ok(!regular(&p.updates.join(MARKER))?)
}
/// Acquire the independent Agent mutex before invoking. All staged Agent
/// and Host signatures must be verified before either live directory moves.
fn install_inner(base:&Path,payload:&Path,expected:&str,version:Version,verify:impl Fn(&Path)->io::Result<()>,validate_pair:impl Fn(&Path)->io::Result<()>)->io::Result<()>{
    if version.major!=2||!digest_ok(expected){return Err(denied());}
    let(root,updates)=root_dirs(base)?;
    cleanup(&root,&updates)?;
    let app=root.join("App");let runtime=root.join("Runtime");
    let old_app=normal_dir(&app)?;let old_runtime=normal_dir(&runtime)?;
    if old_app{
        let marker=app.join(VERSION_FILE);
        if !regular(&marker)?{return Err(denied());}
        let mut old=String::new();File::open(marker)?.take(64).read_to_string(&mut old)?;
        let old=Version::parse_tag(&format!("relay-agent-rust-v{old}")).ok_or_else(denied)?;
        if old>version{return Err(denied());}
    }
    let stage=updates.join(STAGE);let backup=updates.join(BACKUP);let marker=updates.join(MARKER);
    ensure_dir(&stage)?;
    let checked=extract(payload,expected,&stage,version).and_then(|_|{
        verify(&stage.join("App").join(EXE_NAME))?;
        verify(&stage.join("App").join(HOST_EXE_NAME))
    });
    if let Err(e)=checked{let _=remove_owned_dir(&stage);return Err(e);}
    ensure_dir(&backup)?;
    let flags=format!("{}|{}",u8::from(old_app),u8::from(old_runtime));
    write_marker(&marker,&format!("PREPARED|{flags}"),true)?;
    let result=(||{
        for (idx,name) in ROOTS.iter().enumerate(){
            let live=root.join(name);
            if [old_app,old_runtime][idx]{fs::rename(&live,backup.join(name))?;}
            fs::rename(stage.join(name),live)?;
        }
        // Keep PREPARED and the previous pair until the new native Agent
        // passes the actual offline startup check. A failed check rolls back.
        validate_pair(&app.join(EXE_NAME))?;
        // The complete pair is already installed. Remove the prepared marker
        // atomically; cleanup of the old pair cannot affect the active pair.
        fs::remove_file(&marker)?;
        Ok(())
    })();
    if result.is_err(){cleanup(&root,&updates)?;return result;}
    // Backups are strictly under the independent v2 update root.
    let _=remove_owned_dir(&backup);let _=remove_owned_dir(&stage);Ok(())
}

#[cfg(windows)]
fn smoke_installed_agent(path:&Path)->io::Result<()>{
    use std::{process::{Command,Stdio},time::{Duration,Instant},thread};
    let mut child=Command::new(path).arg("--startup-smoke").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
    let deadline=Instant::now()+Duration::from_secs(20);
    loop{
        match child.try_wait(){
            Ok(Some(status))=>return if status.success(){Ok(())}else{Err(denied())},
            Ok(None) if Instant::now()<deadline=>thread::sleep(Duration::from_millis(50)),
            _=>{let _=child.kill();let _=child.wait();return Err(denied());}
        }
    }
}
#[cfg(windows)]
pub fn create_ota_stage(base:&Path)->io::Result<PathBuf>{
    let(_,updates)=root_dirs(base)?;
    let stamp=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(io::Error::other)?.as_nanos();
    let path=updates.join(format!("ota-stage-{}-{stamp}",std::process::id()));
    fs::create_dir(&path)?;
    if !normal_dir(&path)?{return Err(denied());}
    Ok(path)
}
#[cfg(windows)]
fn ota_stage_name(path:&Path)->bool{
    path.file_name().and_then(|x|x.to_str()).and_then(|n|n.strip_prefix("ota-stage-")).is_some_and(|s|{
        let Some((pid,stamp))=s.split_once('-')else{return false;};
        !pid.is_empty()&&!stamp.is_empty()&&pid.bytes().all(|b|b.is_ascii_digit())&&stamp.bytes().all(|b|b.is_ascii_digit())
    })
}
#[cfg(windows)]
pub fn discard_ota_stage(base:&Path,path:&Path)->io::Result<()>{
    let(_,updates)=root_dirs(base)?;
    if path.parent()!=Some(updates.as_path())||!ota_stage_name(path){return Err(denied());}
    remove_owned_dir(path)
}
#[cfg(windows)]
pub fn cleanup_ota_stages(base:&Path)->io::Result<()>{
    let(_,updates)=root_dirs(base)?;
    // Called only while the Agent owns its v2 mutex, before any download.
    for entry in fs::read_dir(&updates)?.take(128){
        if let Ok(entry)=entry{let p=entry.path();if ota_stage_name(&p){let _=discard_ota_stage(base,&p);}}
    }
    Ok(())
}
#[cfg(windows)]
pub fn install_signed(base:&Path,payload:&Path,proof:&crate::release_signing::PayloadProof)->io::Result<()>{
    install_inner(base,payload,proof.payload_hash(),proof.version(),|path|proof.verify_binary(path),smoke_installed_agent)
}
// Only test builds can exercise synthetic payloads without a signing key.
// The actual setup binary has no unsigned-install path.
#[cfg(test)]
fn install(base:&Path,payload:&Path,expected:&str,version:Version)->io::Result<()>{
    install_inner(base,payload,expected,version,|_|Ok(()),|_|Ok(()))
}
#[cfg(test)]
mod tests{
    use super::*;
    use zip::write::SimpleFileOptions;
    struct Temp(PathBuf);
    impl Temp{
        fn new()->Self{
            static N:std::sync::atomic::AtomicU64=std::sync::atomic::AtomicU64::new(0);
            loop{
                let n=N.fetch_add(1,std::sync::atomic::Ordering::Relaxed);
                let p=std::env::temp_dir().join(format!("supra-setup-{}-{n}",std::process::id()));
                if fs::create_dir(&p).is_ok(){return Self(p.canonicalize().unwrap());}
            }
        }
    }
    impl Drop for Temp{fn drop(&mut self){let _=fs::remove_dir_all(&self.0);}}
    fn pack(t:&Temp,name:&str,extra:Option<&str>)->(PathBuf,String){
        let p=t.0.join(name);let mut z=zip::ZipWriter::new(File::create(&p).unwrap());
        for path in [format!("App/{EXE_NAME}"),format!("App/{HOST_EXE_NAME}"),"Runtime/msedgewebview2.exe".into()]{
            z.start_file(path,SimpleFileOptions::default()).unwrap();z.write_all(b"synthetic offline test").unwrap();
        }
        if let Some(path)=extra{z.start_file(path,SimpleFileOptions::default()).unwrap();z.write_all(b"bad").unwrap();}
        z.finish().unwrap();let hash=hash_reader(&mut File::open(&p).unwrap()).unwrap();(p,hash)
    }
    #[cfg(windows)]
    #[test]fn verified_payload_handle_excludes_writers_and_delete(){
        let t=Temp::new();let(p,h)=pack(&t,"locked.zip",None);
        let mut f=open_payload(&p).unwrap();
        assert_eq!(hash_reader(&mut f).unwrap(),h);
        assert!(OpenOptions::new().write(true).open(&p).is_err());
        assert!(fs::rename(&p,t.0.join("replaced.zip")).is_err());
        assert!(fs::remove_file(&p).is_err());
        f.seek(SeekFrom::Start(0)).unwrap();
        assert!(zip::ZipArchive::new(f).is_ok());
        assert!(OpenOptions::new().write(true).open(&p).is_ok());
        install(&t.0,&p,&h,Version::CURRENT).unwrap();
    }
    #[cfg(windows)]
    #[test]fn browser_bundle_ready_rejects_prepared_pair_and_empty_host(){
        let t=Temp::new();let(p,h)=pack(&t,"bundle-ready.zip",None);
        install(&t.0,&p,&h,Version::CURRENT).unwrap();
        assert!(web_bundle_available(&t.0));
        let (_,updates)=root_dirs(&t.0).unwrap();let marker=updates.join(MARKER);
        fs::write(&marker,b"PREPARED|1|1").unwrap();
        assert!(!web_bundle_available(&t.0));
        fs::remove_file(marker).unwrap();assert!(web_bundle_available(&t.0));
        let paths=LocalPaths::from_local_app_data(&t.0).unwrap();
        fs::write(paths.install.join(HOST_EXE_NAME),b"").unwrap();
        assert!(!web_bundle_available(&t.0));
    }
    #[test]fn install_upgrade_preserves_data_and_legacy(){
        let t=Temp::new();let(p,hash)=pack(&t,"a.zip",None);
        let legacy=t.0.join("SUPRA Inventory");fs::create_dir(&legacy).unwrap();fs::write(legacy.join("keep"),b"legacy").unwrap();
        let old=Version{major:2,minor:0,patch:0};let new=Version{major:2,minor:0,patch:1};
        install(&t.0,&p,&hash,old).unwrap();
        let paths=LocalPaths::from_local_app_data(&t.0).unwrap();
        fs::create_dir_all(&paths.data).unwrap();fs::create_dir_all(&paths.browser_profile).unwrap();fs::create_dir_all(&paths.logs).unwrap();
        let files=[paths.session.clone(),paths.instance_id.clone(),paths.role_hints.clone(),paths.exit_verifier.clone(),
            paths.log_checkpoint.clone(),paths.browser_storage_config.clone(),paths.browser_profile.join("cache"),paths.logs.join("keep.log")];
        for (i,f) in files.iter().enumerate(){fs::write(f,format!("synthetic-{i}")).unwrap();}
        install(&t.0,&p,&hash,new).unwrap();
        for (i,f) in files.iter().enumerate(){assert_eq!(fs::read_to_string(f).unwrap(),format!("synthetic-{i}"));}
        assert_eq!(fs::read(legacy.join("keep")).unwrap(),b"legacy");
        assert!(install(&t.0,&p,&hash,old).is_err());
        assert_eq!(fs::read_to_string(paths.install.join(VERSION_FILE)).unwrap(),"2.0.1");
        assert!(startup_allowed(&t.0).unwrap());
    }
    #[test]fn signed_proof_installs_exact_archive_and_rejects_replacement(){
        use ring::signature::{Ed25519KeyPair,KeyPair};
        use crate::release_signing::{PayloadProof,PAYLOAD_DOMAIN,signing_bytes};
        let t=Temp::new();let (payload,hash)=pack(&t,"signed-proof.zip",None);let v=Version::CURRENT;
        let k=Ed25519KeyPair::from_seed_unchecked(&[19;32]).unwrap();
        let hex=|b:&[u8]|b.iter().map(|x|format!("{x:02x}")).collect::<String>();
        let key=hex(k.public_key().as_ref());
        let binary_hash=format!("{:x}",Sha256::digest(b"synthetic offline test"));
        let statement=serde_json::json!({"schema_version":1,"channel":crate::update_channel::CHANNEL,"tag":v.tag(),"version":v.number(),
            "source":"a".repeat(40),"payload_sha256":hash,"agent_sha256":binary_hash,"host_sha256":binary_hash}).to_string();
        let sig=hex(k.sign(&signing_bytes(PAYLOAD_DOMAIN,statement.as_bytes()).unwrap()).as_ref());
        assert!(PayloadProof::verified(&key,&statement,&"0".repeat(128),v).is_err());
        let proof=PayloadProof::verified(&key,&statement,&sig,v).unwrap();
        install_inner(&t.0,&payload,proof.payload_hash(),proof.version(),|p|proof.verify_binary(p),|_|Ok(())).unwrap();
        let paths=LocalPaths::from_local_app_data(&t.0).unwrap();
        assert!(proof.verify_binary(&paths.install.join(EXE_NAME)).is_ok());
        // Repair the exact same signed version after a missing Host/runtime.
        // Keep local profile/session and the separate v195 data untouched.
        fs::create_dir_all(&paths.data).unwrap();fs::write(&paths.session,b"synthetic-session").unwrap();
        fs::create_dir_all(&paths.browser_profile).unwrap();fs::write(paths.browser_profile.join("cache"),b"synthetic-profile").unwrap();
        let legacy=t.0.join("SUPRA Inventory");fs::create_dir(&legacy).unwrap();fs::write(legacy.join("keep"),b"legacy").unwrap();
        fs::remove_file(paths.install.join(HOST_EXE_NAME)).unwrap();
        fs::remove_file(paths.runtime.join("msedgewebview2.exe")).unwrap();
        install_inner(&t.0,&payload,proof.payload_hash(),proof.version(),|p|proof.verify_binary(p),|_|Ok(())).unwrap();
        assert!(proof.verify_binary(&paths.install.join(HOST_EXE_NAME)).is_ok());
        assert!(paths.runtime.join("msedgewebview2.exe").is_file());
        assert_eq!(fs::read(&paths.session).unwrap(),b"synthetic-session");
        assert_eq!(fs::read(paths.browser_profile.join("cache")).unwrap(),b"synthetic-profile");
        assert_eq!(fs::read(legacy.join("keep")).unwrap(),b"legacy");
        let (different,_)=pack(&t,"different.zip",Some("Runtime/new-file"));
        assert!(install_inner(&t.0,&different,proof.payload_hash(),proof.version(),|p|proof.verify_binary(p),|_|Ok(())).is_err());
        assert!(proof.verify_binary(&paths.install.join(EXE_NAME)).is_ok());
    }
    #[test]fn rejected_signer_cannot_replace_live_pair(){
        let t=Temp::new();let(p,h)=pack(&t,"good.zip",None);install(&t.0,&p,&h,Version::CURRENT).unwrap();
        let paths=LocalPaths::from_local_app_data(&t.0).unwrap();
        let before=fs::read(paths.install.join(EXE_NAME)).unwrap();
        let v=Version{patch:Version::CURRENT.patch+1,..Version::CURRENT};
        assert!(install_inner(&t.0,&p,&h,v,|_|Err(denied()),|_|Ok(())).is_err());
        assert_eq!(fs::read(paths.install.join(EXE_NAME)).unwrap(),before);
        assert_eq!(fs::read_to_string(paths.install.join(VERSION_FILE)).unwrap(),version_text(Version::CURRENT));
        assert!(startup_allowed(&t.0).unwrap());
    }
    #[test]fn startup_validation_failure_rolls_back_both_directories(){
        let t=Temp::new();let(p,h)=pack(&t,"good.zip",None);install(&t.0,&p,&h,Version::CURRENT).unwrap();
        let paths=LocalPaths::from_local_app_data(&t.0).unwrap();
        let original=fs::read(paths.install.join(EXE_NAME)).unwrap();
        let version=Version{patch:Version::CURRENT.patch+1,..Version::CURRENT};
        assert!(install_inner(&t.0,&p,&h,version,|_|Ok(()),|_|Err(denied())).is_err());
        assert_eq!(fs::read(paths.install.join(EXE_NAME)).unwrap(),original);
        assert_eq!(fs::read_to_string(paths.install.join(VERSION_FILE)).unwrap(),version_text(Version::CURRENT));
        assert!(paths.runtime.join("msedgewebview2.exe").is_file());assert!(startup_allowed(&t.0).unwrap());
    }
    #[test]fn tampering_and_paths_do_not_change_existing_pair(){
        let t=Temp::new();let(p,h)=pack(&t,"good.zip",None);install(&t.0,&p,&h,Version::CURRENT).unwrap();
        let paths=LocalPaths::from_local_app_data(&t.0).unwrap();
        let (bad,bh)=pack(&t,"bad.zip",Some("Runtime/../escape"));
        assert!(install(&t.0,&bad,&bh,Version::CURRENT).is_err());
        assert!(install(&t.0,&p,&"0".repeat(64),Version::CURRENT).is_err());
        assert!(paths.install.join(EXE_NAME).is_file());assert!(!paths.install.parent().unwrap().join("escape").exists());
        for n in ["Runtime/CON.txt","Runtime/a:stream","Runtime/foo.","Runtime/../a","App/other.exe","Runtime/a\\b"]{assert!(entry_path(n,false).is_err());}
    }
    // Invoked explicitly by CI with the exact native Agent and Host artifacts
    // of the same run. The Runtime entry is a synthetic offline fixture only;
    // this does not attest WebView2 runtime packaging or signed release.
    #[test]
    #[ignore = "requires exact native CI artifact paths"]
    fn ci_built_pair_roundtrip(){
        let t=Temp::new();
        let agent=PathBuf::from(std::env::var_os("SUPRA_CI_AGENT_EXE").expect("Agent artifact path"));
        let host=PathBuf::from(std::env::var_os("SUPRA_CI_HOST_EXE").expect("Host artifact path"));
        assert!(agent.is_file()&&host.is_file());
        let p=t.0.join("ci-native-pair.zip");
        let mut z=zip::ZipWriter::new(File::create(&p).unwrap());
        for (name,source) in [(EXE_NAME,&agent),(HOST_EXE_NAME,&host)]{
            z.start_file(format!("App/{name}"),SimpleFileOptions::default()).unwrap();
            io::copy(&mut File::open(source).unwrap(),&mut z).unwrap();
        }
        z.start_file("Runtime/msedgewebview2.exe",SimpleFileOptions::default()).unwrap();
        z.write_all(b"synthetic offline CI runtime fixture; never distributable").unwrap();
        z.finish().unwrap();
        let hash=hash_reader(&mut File::open(&p).unwrap()).unwrap();
        // Real signed installer path, ephemeral CI-only key, native same-run pair.
        use ring::{rand::SystemRandom,signature::{Ed25519KeyPair,KeyPair}};
        use crate::release_signing::{PayloadProof,signing_bytes,PAYLOAD_DOMAIN};
        let hex=|v:&[u8]|v.iter().map(|b|format!("{b:02x}")).collect::<String>();
        let der=Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        let key=Ed25519KeyPair::from_pkcs8(der.as_ref()).unwrap();
        let pubkey=hex(key.public_key().as_ref());
        let version=Version::CURRENT;
        let statement=serde_json::json!({"schema_version":1,"channel":"agent-rust-v2","tag":version.tag(),"version":version.number(),"source":"a".repeat(40),
            "payload_sha256":hash,"agent_sha256":hash_reader(&mut File::open(&agent).unwrap()).unwrap(),
            "host_sha256":hash_reader(&mut File::open(&host).unwrap()).unwrap()}).to_string();
        let signature=hex(key.sign(&signing_bytes(PAYLOAD_DOMAIN,statement.as_bytes()).unwrap()).as_ref());
        let proof=PayloadProof::verified(&pubkey,&statement,&signature,version).unwrap();
        #[cfg(windows)]
        let _instance=match crate::local_identity::single_instance::MainInstance::acquire().unwrap(){
            crate::local_identity::single_instance::Launch::First(i)=>i,
            _=>panic!("Rust namespace blocked by legacy fixture"),
        };
        #[cfg(windows)]
        install_signed(&t.0,&p,&proof).unwrap();
        #[cfg(not(windows))]
        install_inner(&t.0,&p,proof.payload_hash(),version,|p|proof.verify_binary(p),|_|Ok(())).unwrap();
        let paths=LocalPaths::from_local_app_data(&t.0).unwrap();
        let verify=||{
            for (name,source) in [(EXE_NAME,&agent),(HOST_EXE_NAME,&host)]{
                assert_eq!(hash_reader(&mut File::open(paths.install.join(name)).unwrap()).unwrap(),
                    hash_reader(&mut File::open(source).unwrap()).unwrap());
            }
        };
        verify();
        fs::create_dir_all(&paths.data).unwrap();
        fs::write(&paths.session,b"synthetic session sentinel").unwrap();
        let legacy=t.0.join("SUPRA Inventory");fs::create_dir(&legacy).unwrap();
        fs::write(legacy.join("keep"),b"legacy sentinel").unwrap();
        assert!(PayloadProof::verified(&pubkey,&statement,&"0".repeat(128),version).is_err());
        let tampered=t.0.join("tampered-native.zip");fs::copy(&p,&tampered).unwrap();
        fs::OpenOptions::new().append(true).open(&tampered).unwrap().write_all(b"tampered").unwrap();
        #[cfg(windows)]
        assert!(install_signed(&t.0,&tampered,&proof).is_err());
        #[cfg(not(windows))]
        assert!(install_inner(&t.0,&tampered,proof.payload_hash(),version,|p|proof.verify_binary(p),|_|Ok(())).is_err());
        verify();
        #[cfg(windows)]
        install_signed(&t.0,&p,&proof).unwrap();
        #[cfg(not(windows))]
        install_inner(&t.0,&p,proof.payload_hash(),version,|p|proof.verify_binary(p),|_|Ok(())).unwrap();
        verify();
        assert_eq!(fs::read(&paths.session).unwrap(),b"synthetic session sentinel");
        assert_eq!(fs::read(legacy.join("keep")).unwrap(),b"legacy sentinel");
        assert!(startup_allowed(&t.0).unwrap());
        #[cfg(windows)]
        assert!(std::process::Command::new(paths.install.join(EXE_NAME)).arg("--startup-smoke").status().unwrap().success());
    }
    // E537: test a real released 2.0.0 installation followed by the exact
    // same-run 2.0.1 native pair. The candidate signature is ephemeral and
    // intentionally cannot be accepted by the production OTA public key.
    // No provider, live credentials, real account storage, or publication.
    #[cfg(windows)]
    #[test]
    #[ignore = "requires previous official distribution and exact native CI artifacts"]
    fn ci_previous_signed_upgrade(){
        use ring::{rand::SystemRandom,signature::{Ed25519KeyPair,KeyPair}};
        use crate::{release_signing::{self,PayloadProof,PAYLOAD_DOMAIN,signing_bytes},windows_session::{self,StoredSession}};
        use std::{process::{Command,Stdio},time::{Duration,Instant},thread};
        let t=Temp::new();
        let base=t.0.join("isolated-user");fs::create_dir(&base).unwrap();
        let base=base.canonicalize().unwrap();
        let paths=LocalPaths::from_local_app_data(&base).unwrap();
        let old=PathBuf::from(std::env::var_os("SUPRA_CI_PREVIOUS_DIST").expect("official 200 distribution"));
        let agent=PathBuf::from(std::env::var_os("SUPRA_CI_AGENT_EXE").expect("Agent artifact"));
        let host=PathBuf::from(std::env::var_os("SUPRA_CI_HOST_EXE").expect("Host artifact"));
        let source=std::env::var("SUPRA_CI_SOURCE_HEAD").expect("candidate source");
        assert!(release_signing::decode::<20>(&source).is_some());
        let v200=Version{major:2,minor:0,patch:0};
        let v201=Version{major:2,minor:0,patch:1};
        assert_eq!(Version::CURRENT,v201);
        release_signing::verify_distribution(&old,release_signing::RELEASE_PUBLIC_KEY,v200,
            "424a5e258ed60a642fbc1a5b65c3a933073106bb").unwrap();
        let run_old_setup=||{
            let mut child=Command::new(old.join(crate::update_channel::SETUP_ASSET))
                .arg("--quiet").env("LOCALAPPDATA",&base)
                .env_remove("GH_TOKEN").env_remove("GITHUB_TOKEN")
                .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
            let deadline=Instant::now()+Duration::from_secs(120);
            loop{
                if let Some(s)=child.try_wait().unwrap(){return s.code();}
                if Instant::now()>=deadline{let _=child.kill();let _=child.wait();panic!("official setup timed out");}
                thread::sleep(Duration::from_millis(50));
            }
        };
        assert_eq!(run_old_setup(),Some(0));
        assert_eq!(fs::read_to_string(paths.install.join(VERSION_FILE)).unwrap(),"2.0.0");
        let mut prior=zip::ZipArchive::new(release_signing::open_locked(&old.join(crate::update_channel::PAYLOAD_ASSET)).unwrap()).unwrap();
        let old_hashes=[EXE_NAME,HOST_EXE_NAME].map(|name|{
            let digest=hash_reader(&mut prior.by_name(&format!("App/{name}")).unwrap()).unwrap();
            assert_eq!(hash_reader(&mut File::open(paths.install.join(name)).unwrap()).unwrap(),digest);
            digest
        });
        let runtime_hash=hash_reader(&mut File::open(paths.runtime.join("msedgewebview2.exe")).unwrap()).unwrap();
        assert_eq!(hash_reader(&mut prior.by_name("Runtime/msedgewebview2.exe").unwrap()).unwrap(),runtime_hash);
        fs::create_dir_all(&paths.data).unwrap();fs::create_dir_all(&paths.browser_profile).unwrap();fs::create_dir_all(&paths.logs).unwrap();
        let session=StoredSession{refresh_token:"fixture-not-a-real-token".into(),firebase_uid:"fixture-uid".into(),
            app_user_id:"fixture-user".into(),login_name:"fixture-login".into(),role:"INVENTORY".into(),base_role:"INVENTORY".into()};
        windows_session::save_session(&paths.session,&session).unwrap();
        let instance=windows_session::load_or_create_instance_id(&paths.instance_id).unwrap();
        windows_session::save_theme_choice(&paths.data,"DARK").unwrap();
        let extra=[paths.role_hints.clone(),paths.exit_verifier.clone(),paths.log_checkpoint.clone(),paths.browser_storage_config.clone(),
            paths.browser_profile.join("fixture-profile"),paths.logs.join("fixture.log")];
        for (i,path) in extra.iter().enumerate(){fs::write(path,format!("isolated-fixture-{i}")).unwrap();}
        let mut keep=vec![paths.session.clone(),paths.instance_id.clone(),paths.data.join("theme-choice.txt")];
        keep.extend(extra);
        let legacy=base.join("SUPRA Inventory");fs::create_dir(&legacy).unwrap();
        let legacy_file=legacy.join("fixture-legacy");fs::write(&legacy_file,b"legacy fixture").unwrap();keep.push(legacy_file);
        let before:Vec<_>=keep.iter().map(|p|fs::read(p).unwrap()).collect();
        let verify_preserved=||{
            for (p,expected) in keep.iter().zip(&before){assert_eq!(&fs::read(p).unwrap(),expected);}
            let restored=windows_session::load_session(&paths.session).unwrap().unwrap();
            assert!(restored.refresh_token==session.refresh_token&&restored.firebase_uid==session.firebase_uid&&restored.app_user_id==session.app_user_id&&
                restored.login_name==session.login_name&&restored.role==session.role&&restored.base_role==session.base_role);
            assert_eq!(windows_session::load_or_create_instance_id(&paths.instance_id).unwrap(),instance);
        };
        // Reuse the authenticated Runtime entries without decompressing and
        // recompressing the entire fixed runtime. Only replace Agent and Host.
        let payload=t.0.join("candidate-201.zip");
        let mut z=zip::ZipWriter::new(File::create(&payload).unwrap());
        for (name,file) in [(EXE_NAME,&agent),(HOST_EXE_NAME,&host)]{
            z.start_file(format!("App/{name}"),SimpleFileOptions::default()).unwrap();
            io::copy(&mut File::open(file).unwrap(),&mut z).unwrap();
        }
        for i in 0..prior.len(){
            let e=prior.by_index(i).unwrap();
            if e.name()=="Runtime/"||e.name().starts_with("Runtime/"){
                entry_path(e.name(),e.is_dir()).unwrap();
                if e.is_dir(){z.add_directory(e.name(),SimpleFileOptions::default()).unwrap();}
                else{z.raw_copy_file(e).unwrap();}
            }
        }
        z.finish().unwrap();drop(prior);
        let hashes=[&agent,&host].map(|p|hash_reader(&mut File::open(p).unwrap()).unwrap());
        let hash=hash_reader(&mut File::open(&payload).unwrap()).unwrap();
        let der=Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        let key=Ed25519KeyPair::from_pkcs8(der.as_ref()).unwrap();
        let hex=|v:&[u8]|v.iter().map(|b|format!("{b:02x}")).collect::<String>();
        let pubkey=hex(key.public_key().as_ref());
        let statement=serde_json::json!({"schema_version":1,"channel":crate::update_channel::CHANNEL,
            "tag":v201.tag(),"version":v201.number(),"source":source,"payload_sha256":hash,
            "agent_sha256":hashes[0],"host_sha256":hashes[1]}).to_string();
        let signature=hex(key.sign(&signing_bytes(PAYLOAD_DOMAIN,statement.as_bytes()).unwrap()).as_ref());
        assert!(PayloadProof::verified(release_signing::RELEASE_PUBLIC_KEY,&statement,&signature,v201).is_err());
        let proof=PayloadProof::verified(&pubkey,&statement,&signature,v201).unwrap();
        let guard=match crate::local_identity::single_instance::MainInstance::acquire().unwrap(){
            crate::local_identity::single_instance::Launch::First(i)=>i,_=>panic!("Rust mutex unavailable")};
        // A candidate with a changed archive must leave the actual old pair
        // and DPAPI data untouched. Append one byte, then restore the exact bytes.
        let original_len=fs::metadata(&payload).unwrap().len();
        OpenOptions::new().append(true).open(&payload).unwrap().write_all(b"X").unwrap();
        assert!(install_signed(&base,&payload,&proof).is_err());
        for (name,hash) in [EXE_NAME,HOST_EXE_NAME].iter().zip(&old_hashes){
            assert_eq!(&hash_reader(&mut File::open(paths.install.join(name)).unwrap()).unwrap(),hash);
        }
        assert_eq!(fs::read_to_string(paths.install.join(VERSION_FILE)).unwrap(),"2.0.0");verify_preserved();
        OpenOptions::new().write(true).open(&payload).unwrap().set_len(original_len).unwrap();
        install_signed(&base,&payload,&proof).unwrap();
        let verify_new=||{
            assert_eq!(fs::read_to_string(paths.install.join(VERSION_FILE)).unwrap(),"2.0.1");
            for (name,hash) in [EXE_NAME,HOST_EXE_NAME].iter().zip(&hashes){
                assert_eq!(&hash_reader(&mut File::open(paths.install.join(name)).unwrap()).unwrap(),hash);
            }
            assert_eq!(hash_reader(&mut File::open(paths.runtime.join("msedgewebview2.exe")).unwrap()).unwrap(),runtime_hash);
            assert!(startup_allowed(&base).unwrap());verify_preserved();
        };
        verify_new();drop(guard);
        // The actual old setup must now reject a downgrade, not replace the
        // candidate. The v2 mutex is free, so this exercises version policy.
        assert_eq!(run_old_setup(),Some(2));verify_new();
        println!("ACTUAL_RELEASED_200_TO_EPHEMERAL_SIGNED_201_NATIVE_PAIR_DPAPI_IDENTITY_PROFILE_PRESERVATION_PASS__NO_LIVE_OTA");
    }
    #[test]fn interrupted_pair_restores_prior_install(){
        let t=Temp::new();let(p,h)=pack(&t,"good.zip",None);install(&t.0,&p,&h,Version::CURRENT).unwrap();
        let (root,updates)=root_dirs(&t.0).unwrap();
        let backup=updates.join(BACKUP);ensure_dir(&backup).unwrap();
        write_marker(&updates.join(MARKER),"PREPARED|1|1",true).unwrap();
        assert!(!startup_allowed(&t.0).unwrap());
        fs::rename(root.join("App"),backup.join("App")).unwrap();fs::create_dir(root.join("App")).unwrap();
        fs::write(root.join("App/new"),b"incomplete").unwrap();
        cleanup(&root,&updates).unwrap();
        assert!(root.join("App").join(EXE_NAME).is_file());
        assert!(!root.join("App/new").exists());assert!(root.join("Runtime/msedgewebview2.exe").is_file());
        assert!(startup_allowed(&t.0).unwrap());
    }
}
