//! D173 Rust-only pinned Ed25519 signatures, not Windows publisher trust.
//! First installation trusts the official GitHub distribution; OTA verifies
//! the installed public key before accepting the manifest or executable.
use ring::signature::{UnparsedPublicKey, ED25519};
use sha2::{Digest,Sha256};
use std::{io::{self,Read},path::Path};
pub const MANIFEST_DOMAIN:&[u8]=b"SUPRA-RUST-V2-MANIFEST\0";
pub const PAYLOAD_DOMAIN:&[u8]=b"SUPRA-RUST-V2-PAYLOAD\0";
pub const MAX_STATEMENT:usize=32*1024;
// E396/E405 Owner-approved public identity; never accept a build-supplied replacement.
pub const RELEASE_PUBLIC_KEY:&str="98e4ab05510f608f5a0a8d4939d274fe57fc3781a7b28f27f9684cbad8c125c0";
fn approved_key(candidate:Option<&str>)->Option<&'static str>{
    (candidate==Some(RELEASE_PUBLIC_KEY)).then_some(RELEASE_PUBLIC_KEY)
}
/// A CI build without explicit release configuration stays unconfigured.
pub fn configured_release_key()->Option<&'static str>{
    approved_key(option_env!("SUPRA_RUST_RELEASE_PUBLIC_KEY"))
}
#[cfg(test)]
#[test]fn owner_release_pin_rejects_missing_and_alternate_keys(){
    assert!(decode::<32>(RELEASE_PUBLIC_KEY).is_some());
    assert_eq!(approved_key(Some(RELEASE_PUBLIC_KEY)),Some(RELEASE_PUBLIC_KEY));
    assert_eq!(approved_key(None),None);
    assert_eq!(approved_key(Some(&"a".repeat(64))),None);
}
pub fn decode<const N:usize>(s:&str)->Option<[u8;N]>{
    if s.len()!=N*2||!s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)){return None;}
    let mut out=[0u8;N];
    for(i,b)in out.iter_mut().enumerate(){*b=u8::from_str_radix(&s[i*2..i*2+2],16).ok()?;}
    Some(out)
}
pub fn signing_bytes(domain:&[u8],statement:&[u8])->Option<Vec<u8>>{
    if statement.is_empty()||statement.len()>MAX_STATEMENT||(domain!=MANIFEST_DOMAIN&&domain!=PAYLOAD_DOMAIN){return None;}
    let mut data=Vec::with_capacity(domain.len()+statement.len());
    data.extend_from_slice(domain);data.extend_from_slice(statement);Some(data)
}
pub fn verify(key:&str,domain:&[u8],statement:&[u8],signature:&str)->Result<(),&'static str>{
    let key=decode::<32>(key).filter(|k|k.iter().any(|b|*b!=0)).ok_or("UPDATE_KEY_UNAVAILABLE")?;
    let sig=decode::<64>(signature).ok_or("UPDATE_SIGNATURE_INVALID")?;
    let data=signing_bytes(domain,statement).ok_or("UPDATE_STATEMENT_INVALID")?;
    UnparsedPublicKey::new(&ED25519,key).verify(&data,&sig).map_err(|_|"UPDATE_SIGNATURE_INVALID")
}
fn verified_statement(raw:&[u8],key:&str)->Result<String,&'static str>{
    if raw.len()as u64>crate::update_channel::MANIFEST_MAX{return Err("UPDATE_MANIFEST_INVALID");}
    let e:serde_json::Value=serde_json::from_slice(raw).map_err(|_|"UPDATE_MANIFEST_INVALID")?;
    let s=e.get("statement").and_then(|v|v.as_str()).ok_or("UPDATE_SIGNATURE_INVALID")?;
    let sig=e.get("signature").and_then(|v|v.as_str()).ok_or("UPDATE_SIGNATURE_INVALID")?;
    verify(key,MANIFEST_DOMAIN,s.as_bytes(),sig)?;
    Ok(s.to_owned())
}
pub fn signed_manifest(raw:&[u8],key:&str,current:crate::update_channel::Version)->Result<Option<crate::update_channel::Manifest>,&'static str>{
    let statement=verified_statement(raw,key)?;
    crate::update_channel::Manifest::parse(statement.as_bytes(),current)
}
/// Explicit Web bundle repair accepts only the same installed Rust version
/// from its versioned release. Regular OTA remains strictly-newer.
pub fn signed_manifest_for_repair(raw:&[u8],key:&str,current:crate::update_channel::Version)->Result<crate::update_channel::Manifest,&'static str>{
    let statement=verified_statement(raw,key)?;
    let m=crate::update_channel::Manifest::decode(statement.as_bytes())?;
    if m.version!=current||current.major!=2{return Err("UPDATE_VERSION_REJECTED");}
    Ok(m)
}
/// Release readback checks the exact version/source, not OTA's strictly-newer rule.
pub fn verify_distribution(dir:&Path,key:&str,version:crate::update_channel::Version,source:&str)->io::Result<()>{
    use crate::update_channel::{Manifest,MANIFEST_ASSET,MANIFEST_MAX,SETUP_ASSET,SETUP_MAX,PAYLOAD_ASSET,PAYLOAD_MAX};
    let mut raw=Vec::new();open_locked(&dir.join(MANIFEST_ASSET))?.take(MANIFEST_MAX+1).read_to_end(&mut raw)?;
    let statement=verified_statement(&raw,key).map_err(io::Error::other)?;
    let m=Manifest::decode(statement.as_bytes()).map_err(io::Error::other)?;
    if m.version!=version||m.source!=source{return Err(io::Error::other("RELEASE_IDENTITY_MISMATCH"));}
    verify_reader(open_locked(&dir.join(SETUP_ASSET))?,&m.setup_sha256,SETUP_MAX,Some(m.setup_bytes))?;
    verify_reader(open_locked(&dir.join(PAYLOAD_ASSET))?,&m.payload_sha256,PAYLOAD_MAX,Some(m.payload_bytes))
}
#[derive(Debug)]
pub struct PayloadProof{version:crate::update_channel::Version,payload:String,agent:String,host:String}
impl PayloadProof{
    pub fn verified(key:&str,statement:&str,sig:&str,version:crate::update_channel::Version)->Result<Self,&'static str>{
        verify(key,PAYLOAD_DOMAIN,statement.as_bytes(),sig)?;
        let v:serde_json::Value=serde_json::from_str(statement).map_err(|_|"PAYLOAD_STATEMENT_INVALID")?;
        let get=|k:&str|v.get(k).and_then(|v|v.as_str()).ok_or("PAYLOAD_STATEMENT_INVALID");
        if v.get("schema_version").and_then(|v|v.as_u64())!=Some(1)||get("channel")?!=crate::update_channel::CHANNEL||
            get("tag")?!=version.tag()||get("version")?!=version.number()||
            decode::<20>(get("source")?).is_none(){return Err("PAYLOAD_IDENTITY_INVALID");}
        let hash=|k:&str|->Result<String,&'static str>{
            let s=get(k)?;decode::<32>(s).filter(|v|v.iter().any(|b|*b!=0)).ok_or("PAYLOAD_HASH_INVALID")?;Ok(s.into())
        };
        Ok(Self{version,payload:hash("payload_sha256")?,agent:hash("agent_sha256")?,host:hash("host_sha256")?})
    }
    pub fn version(&self)->crate::update_channel::Version{self.version}
    pub fn payload_hash(&self)->&str{&self.payload}
    pub fn lock_verified_binary(&self,path:&Path)->io::Result<std::fs::File>{
        let expected=match path.file_name().and_then(|s|s.to_str()){
            Some(crate::local_identity::EXE_NAME)=>&self.agent,
            Some(crate::local_identity::HOST_EXE_NAME)=>&self.host,
            _=>return Err(io::Error::other("PAYLOAD_BINARY_IDENTITY_INVALID"))
        };
        let f=open_locked(path)?;
        verify_reader(&f,expected,64*1024*1024,None)?;Ok(f)
    }
    pub fn verify_binary(&self,path:&Path)->io::Result<()>{self.lock_verified_binary(path).map(|_|())}
}
pub fn open_locked(path:&Path)->io::Result<std::fs::File>{
    let mut opts=std::fs::OpenOptions::new();opts.read(true);
    #[cfg(windows)]{use std::os::windows::fs::OpenOptionsExt;opts.share_mode(1);}
    opts.open(path)
}
pub fn verify_reader(mut r:impl Read,expected:&str,max:u64,size:Option<u64>)->io::Result<()>{
    let expected=decode::<32>(expected).ok_or_else(||io::Error::other("RELEASE_HASH_INVALID"))?;
    let mut hasher=Sha256::new();let mut buf=[0u8;64*1024];let mut total=0u64;
    loop{let n=r.read(&mut buf)?;if n==0{break;}
        total=total.checked_add(n as u64).ok_or_else(||io::Error::other("RELEASE_SIZE_INVALID"))?;
        if total>max{return Err(io::Error::other("RELEASE_SIZE_INVALID"));}hasher.update(&buf[..n]);}
    let actual:[u8;32]=hasher.finalize().into();
    if total==0||size.is_some_and(|n|n!=total)||actual!=expected{return Err(io::Error::other("RELEASE_HASH_MISMATCH"));}
    Ok(())
}
#[cfg(test)]
mod tests{
    use super::*;use ring::signature::{Ed25519KeyPair,KeyPair};use crate::update_channel::Version;
    fn hex(bytes:&[u8])->String{bytes.iter().map(|b|format!("{b:02x}")).collect()}
    // Deterministic TEST-ONLY key; never authorized for release.
    fn fixture()->(Ed25519KeyPair,String){let k=Ed25519KeyPair::from_seed_unchecked(&[7u8;32]).unwrap();let p=hex(k.public_key().as_ref());(k,p)}
    fn sign(k:&Ed25519KeyPair,d:&[u8],s:&str)->String{hex(k.sign(&signing_bytes(d,s.as_bytes()).unwrap()).as_ref())}
    #[test]fn released_200_client_accepts_only_verified_201_manifest(){
        let(k,p)=fixture();
        let old=Version{major:2,minor:0,patch:0};
        let next=Version{major:2,minor:0,patch:1};
        let setup=b"test setup";let payload=b"test payload";
        let statement=serde_json::json!({"schema_version":1,"channel":crate::update_channel::CHANNEL,
            "tag":next.tag(),"version":next.number(),"source":"a".repeat(40),
            "setup_sha256":format!("{:x}",Sha256::digest(setup)),"setup_size_bytes":setup.len(),
            "payload_sha256":format!("{:x}",Sha256::digest(payload)),"payload_size_bytes":payload.len()}).to_string();
        let signature=sign(&k,MANIFEST_DOMAIN,&statement);
        let envelope=serde_json::json!({"statement":statement,"signature":signature}).to_string();
        let m=signed_manifest(envelope.as_bytes(),&p,old).unwrap().unwrap();
        assert_eq!(m.version,next);
        assert!(verify_reader(&setup[..],&m.setup_sha256,1024,Some(m.setup_bytes)).is_ok());
        assert!(verify_reader(&payload[..],&m.payload_sha256,1024,Some(m.payload_bytes)).is_ok());
        assert!(verify_reader(&b"bad"[..],&m.payload_sha256,1024,Some(m.payload_bytes)).is_err());
        assert!(signed_manifest(envelope.as_bytes(),&p,next).unwrap().is_none());
        assert!(signed_manifest(envelope.as_bytes(),&"0".repeat(64),old).is_err());
    }
    #[test]fn manifest_signature_binds_source_version_hashes_and_channel(){
        let(k,p)=fixture();let current=Version::CURRENT;let next=Version{patch:current.patch+1,..current};
        let s=serde_json::json!({"schema_version":1,"channel":crate::update_channel::CHANNEL,"tag":next.tag(),"version":next.number(),
            "source":"a".repeat(40),"setup_sha256":"b".repeat(64),"setup_size_bytes":123,"payload_sha256":"c".repeat(64),"payload_size_bytes":456}).to_string();
        let sig=sign(&k,MANIFEST_DOMAIN,&s);
        let envelope=|s:&str,sig:&str|serde_json::json!({"statement":s,"signature":sig}).to_string();
        assert_eq!(signed_manifest(envelope(&s,&sig).as_bytes(),&p,current).unwrap().unwrap().version,next);
        assert!(signed_manifest(envelope(&s.replace("456","457"),&sig).as_bytes(),&p,current).is_err());
        assert!(signed_manifest(envelope(&s,&sig).as_bytes(),&"a".repeat(64),current).is_err());
        assert!(signed_manifest(s.as_bytes(),&p,current).is_err());
        assert!(signed_manifest(envelope(&s,&sign(&k,PAYLOAD_DOMAIN,&s)).as_bytes(),&p,current).is_err());
        let lower=Version{patch:next.patch+1,..current};assert!(signed_manifest(envelope(&s,&sig).as_bytes(),&p,lower).is_err());
    }
    #[test]fn release_readback_checks_equal_version_source_and_actual_bytes(){
        use crate::update_channel::{MANIFEST_ASSET,SETUP_ASSET,PAYLOAD_ASSET};
        let(k,p)=fixture();let v=Version::CURRENT;let source="a".repeat(40);
        let dir=std::env::temp_dir().join(format!("supra-verify-dist-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&dir).unwrap();
        let setup=b"synthetic setup";let payload=b"synthetic payload";
        std::fs::write(dir.join(SETUP_ASSET),setup).unwrap();std::fs::write(dir.join(PAYLOAD_ASSET),payload).unwrap();
        let s=serde_json::json!({"schema_version":1,"channel":"agent-rust-v2","tag":v.tag(),"version":v.number(),"source":source,
            "setup_sha256":format!("{:x}",Sha256::digest(setup)),"setup_size_bytes":setup.len(),"payload_sha256":format!("{:x}",Sha256::digest(payload)),"payload_size_bytes":payload.len()}).to_string();
        let sig=sign(&k,MANIFEST_DOMAIN,&s);
        let envelope=serde_json::json!({"statement":s,"signature":sig}).to_string();
        std::fs::write(dir.join(MANIFEST_ASSET),&envelope).unwrap();
        assert!(verify_distribution(&dir,&p,v,&source).is_ok());
        assert!(verify_distribution(&dir,&p,v,&"b".repeat(40)).is_err());
        assert!(signed_manifest(envelope.as_bytes(),&p,v).unwrap().is_none());
        assert_eq!(signed_manifest_for_repair(envelope.as_bytes(),&p,v).unwrap().version,v);
        assert!(signed_manifest_for_repair(envelope.as_bytes(),&p,Version{patch:v.patch+1,..v}).is_err());
        assert!(signed_manifest_for_repair(envelope.as_bytes(),&p,Version{major:1,..v}).is_err());
        assert!(signed_manifest_for_repair(envelope.as_bytes(),&"a".repeat(64),v).is_err());
        std::fs::write(dir.join(PAYLOAD_ASSET),b"tampered").unwrap();
        assert!(verify_distribution(&dir,&p,v,&source).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]fn setup_proof_rejects_wrong_version_and_changed_binary(){
        let(k,p)=fixture();let v=Version::CURRENT;
        let s=serde_json::json!({"schema_version":1,"channel":crate::update_channel::CHANNEL,"tag":v.tag(),"version":v.number(),
            "source":"a".repeat(40),"payload_sha256":"b".repeat(64),"agent_sha256":"c".repeat(64),"host_sha256":"d".repeat(64)}).to_string();
        let sig=sign(&k,PAYLOAD_DOMAIN,&s);
        assert_eq!(PayloadProof::verified(&p,&s,&sig,v).unwrap().payload_hash(),"b".repeat(64));
        assert!(PayloadProof::verified(&p,&s.replace("c","e"),&sig,v).is_err());
        assert!(PayloadProof::verified(&p,&s,&sig,Version{patch:v.patch+1,..v}).is_err());
        assert!(PayloadProof::verified(&p,&s,&sign(&k,MANIFEST_DOMAIN,&s),v).is_err());
        let bytes=b"test";let hash=format!("{:x}",Sha256::digest(bytes));
        assert!(verify_reader(&bytes[..],&hash,4,Some(4)).is_ok());
        assert!(verify_reader(&bytes[..],&hash,3,None).is_err());
        assert!(verify_reader(&b"fail"[..],&hash,4,Some(4)).is_err());
    }
}
