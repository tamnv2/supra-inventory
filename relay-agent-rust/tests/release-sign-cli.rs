//! Test the real release signing process; generated ephemeral key only.
use ring::{rand::SystemRandom,signature::{Ed25519KeyPair,KeyPair}};
use std::{fs,io::Write,process::{Command,Stdio}};
use supra_agent_core::{release_signing::signed_manifest,update_channel::{Version,CHANNEL}};
fn hex(bytes:&[u8])->String{bytes.iter().map(|b|format!("{b:02x}")).collect()}
struct Temp(std::path::PathBuf);
impl Drop for Temp{fn drop(&mut self){let _=fs::remove_file(&self.0);}}
#[test]fn real_signer_process_produces_verifiable_signature_and_rejects_wrong_key(){
    let der=Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
    let pair=Ed25519KeyPair::from_pkcs8(der.as_ref()).unwrap();
    let key=hex(pair.public_key().as_ref());let secret=hex(der.as_ref());
    let v=Version::CURRENT;let next=Version{patch:v.patch+1,..v};
    let statement=serde_json::json!({"schema_version":1,"channel":CHANNEL,"tag":next.tag(),"version":next.number(),
        "source":"a".repeat(40),"setup_sha256":"b".repeat(64),"setup_size_bytes":123,"payload_sha256":"c".repeat(64),"payload_size_bytes":456}).to_string();
    let tmp=Temp(std::env::temp_dir().join(format!("supra-sign-cli-{}-{}.json",std::process::id(),supra_agent_core::usage_guard::now_ms())));
    let mut f=fs::OpenOptions::new().write(true).create_new(true).open(&tmp.0).unwrap();
    f.write_all(statement.as_bytes()).unwrap();drop(f);
    let sign=|pubkey:&str,secret:&str|{
        let mut child=Command::new(env!("CARGO_BIN_EXE_supra-release-sign")).arg("manifest").arg(&tmp.0).arg(pubkey)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        {let mut input=child.stdin.take().unwrap();input.write_all(secret.as_bytes()).unwrap();}
        child.wait_with_output().unwrap()
    };
    let ok=sign(&key,&secret);assert!(ok.status.success());
    let sig=String::from_utf8(ok.stdout).unwrap();
    let envelope=serde_json::json!({"statement":statement,"signature":sig.trim()}).to_string();
    assert_eq!(signed_manifest(envelope.as_bytes(),&key,v).unwrap().unwrap().version,next);
    let bad=sign(&"a".repeat(64),&secret);assert!(!bad.status.success());assert!(bad.stdout.is_empty());
    let absent=sign(&key,"");assert!(!absent.status.success());assert!(absent.stdout.is_empty());
    let check=|pubkey:&str,secret:&str|{
        let mut child=Command::new(env!("CARGO_BIN_EXE_supra-release-sign")).args(["check-key",pubkey])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        {let mut input=child.stdin.take().unwrap();input.write_all(secret.as_bytes()).unwrap();}
        child.wait_with_output().unwrap()
    };
    let matched=check(&key,&secret);assert!(matched.status.success());assert!(matched.stdout.is_empty());assert!(matched.stderr.is_empty());
    for denied in [check(&"a".repeat(64),&secret),check(&key,""),check(&key,"invalid")]{
        assert!(!denied.status.success());assert!(denied.stdout.is_empty());
        assert_eq!(String::from_utf8_lossy(&denied.stderr).trim(),"RUST_RELEASE_SIGNING_FAILED");
    }
}
