//! Actual v2-only OTA staging. No Firebase token or C# channel access.
//! The signed setup embeds and checks the exact version and payload hash.
#![cfg(windows)]
use crate::{distribution,update_channel::{Asset,Manifest,Version,SETUP_ASSET,PAYLOAD_ASSET,MANIFEST_MAX},windows_http,release_signing};
use std::{fs::OpenOptions,io::Write,os::windows::fs::OpenOptionsExt,path::PathBuf,process::{Command,Stdio},sync::atomic::{AtomicBool,Ordering}};
pub struct Prepared{base:PathBuf,stage:PathBuf,manifest:Manifest,preserve:bool}
impl Prepared{
    pub fn version(&self)->Version{self.manifest.version}
    pub fn launch(&mut self)->std::io::Result<()>{
        let exe=self.stage.join(SETUP_ASSET);
        // Prevent a same-user replacement between verification and process
        // creation. The setup verifies its embedded signed payload proof.
        let _lock=OpenOptions::new().read(true).share_mode(1).open(&exe)?;
        release_signing::verify_reader(&_lock,&self.manifest.setup_sha256,crate::update_channel::SETUP_MAX,Some(self.manifest.setup_bytes))?;
        let mut child=Command::new(&exe).args(["--ota-apply",&self.manifest.version.tag(),&self.manifest.payload_sha256])
            .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
        let barrier=child.stdin.take().ok_or_else(||std::io::Error::other("UPDATE_BARRIER")).and_then(|mut pipe|pipe.write_all(b"U"));
        if let Err(e)=barrier{let _=child.kill();let _=child.wait();return Err(e);}
        self.preserve=true;Ok(())
    }
}
impl Drop for Prepared{
    fn drop(&mut self){if !self.preserve{let _=distribution::discard_ota_stage(&self.base,&self.stage);}}
}
pub fn prepare(base:PathBuf,signer:&str,cancel:&AtomicBool)->Result<Option<Prepared>,&'static str>{
    prepare_mode(base,signer,cancel,false)
}
pub fn prepare_repair(base:PathBuf,signer:&str,cancel:&AtomicBool)->Result<Option<Prepared>,&'static str>{
    if distribution::web_bundle_available(&base){return Ok(None);}
    prepare_mode(base,signer,cancel,true)
}
fn prepare_mode(base:PathBuf,signer:&str,cancel:&AtomicBool,repair:bool)->Result<Option<Prepared>,&'static str>{
    if release_signing::decode::<32>(signer).is_none_or(|v|v.iter().all(|b|*b==0)){return Err("UPDATE_KEY_UNAVAILABLE");}
    let mut raw=Vec::new();
    let asset=if repair{Asset::VersionManifest(Version::CURRENT)}else{Asset::Manifest};
    windows_http::download_rust_asset(asset,&mut raw,MANIFEST_MAX,cancel).map_err(|_|"UPDATE_CHANNEL_UNAVAILABLE")?;
    let manifest=if repair{release_signing::signed_manifest_for_repair(&raw,signer,Version::CURRENT)?}
        else{let Some(m)=release_signing::signed_manifest(&raw,signer,Version::CURRENT)?else{return Ok(None);};m};
    let stage=distribution::create_ota_stage(&base).map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;
    let candidate=Prepared{base,stage,manifest,preserve:false};
    let m=&candidate.manifest;
    let exe=candidate.stage.join(SETUP_ASSET);
    let mut file=OpenOptions::new().write(true).create_new(true).open(&exe).map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;
    let (n,hash)=windows_http::download_rust_asset(Asset::Setup(m.version),&mut file,m.setup_bytes,cancel).map_err(|_|"UPDATE_SETUP_DOWNLOAD_FAILED")?;
    file.sync_all().map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;drop(file);
    if n!=m.setup_bytes||hash!=m.setup_sha256||cancel.load(Ordering::Acquire){return Err("UPDATE_SETUP_NOT_VERIFIED");}
    let payload=candidate.stage.join(PAYLOAD_ASSET);
    let mut file=OpenOptions::new().write(true).create_new(true).open(payload).map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;
    let (n,hash)=windows_http::download_rust_asset(Asset::Payload(m.version),&mut file,m.payload_bytes,cancel).map_err(|_|"UPDATE_PAYLOAD_DOWNLOAD_FAILED")?;
    file.sync_all().map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;drop(file);
    if n!=m.payload_bytes||hash!=m.payload_sha256||cancel.load(Ordering::Acquire){return Err("UPDATE_PAYLOAD_NOT_VERIFIED");}
    Ok(Some(candidate))
}
