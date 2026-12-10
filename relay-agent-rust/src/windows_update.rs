//! Actual v2-only OTA staging. No Firebase token or C# channel access.
//! The signed setup embeds and checks the exact version and payload hash.
#![cfg(windows)]
use crate::{distribution,update_channel::{Asset,Manifest,Version,SETUP_ASSET,PAYLOAD_ASSET,MANIFEST_MAX},windows_http,release_signing};
use std::{fs::OpenOptions,io::Write,os::windows::fs::OpenOptionsExt,path::PathBuf,process::{Command,Stdio},sync::atomic::{AtomicBool,Ordering}};
pub struct Prepared{base:PathBuf,stage:PathBuf,manifest:Manifest,preserve:bool}
impl Prepared{
    pub fn version(&self)->Version{self.manifest.version}
    pub fn release_notes(&self)->String{self.manifest.release_notes.join(" | ")}
    pub fn launch(&mut self)->std::io::Result<()>{
        if self.preserve{return Err(std::io::Error::other("UPDATE_ALREADY_HANDED_OFF"));}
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
// Progress is calculated from authenticated manifest lengths, not HTTP
// headers. At most 100 distinct events; 100 is reserved for verified bytes.
struct Progress<F>{total:u64,done:u64,last:u8,report:F}
impl<F:FnMut(u8)> Progress<F>{
    fn new(total:u64,report:F)->Self{Self{total,done:0,last:0,report}}
    fn advance(&mut self,n:usize){
        self.done=self.done.saturating_add(n as u64);
        let p=(self.done.saturating_mul(100)/self.total.max(1)).min(99)as u8;
        if p>self.last{self.last=p;(self.report)(p);}
    }
    fn verified(&mut self){if self.done==self.total&&self.last<100{self.last=100;(self.report)(100);}}
}
struct Meter<'a,W,F>{inner:&'a mut W,progress:&'a mut Progress<F>,cancel:&'a AtomicBool}
impl<W:Write,F:FnMut(u8)> Write for Meter<'_,W,F>{
    fn write(&mut self,bytes:&[u8])->std::io::Result<usize>{
        if self.cancel.load(Ordering::Acquire){return Err(std::io::Error::other("UPDATE_CANCELLED"));}
        let n=self.inner.write(bytes)?;self.progress.advance(n);Ok(n)
    }
    fn flush(&mut self)->std::io::Result<()>{self.inner.flush()}
}
pub fn prepare(base:PathBuf,signer:&str,cancel:&AtomicBool)->Result<Option<Prepared>,&'static str>{
    prepare_with_progress(base,signer,cancel,false,|_|{})
}
pub fn prepare_repair(base:PathBuf,signer:&str,cancel:&AtomicBool)->Result<Option<Prepared>,&'static str>{
    prepare_with_progress(base,signer,cancel,true,|_|{})
}
pub fn prepare_with_progress(base:PathBuf,signer:&str,cancel:&AtomicBool,repair:bool,mut report:impl FnMut(u8))->Result<Option<Prepared>,&'static str>{
    if cancel.load(Ordering::Acquire){return Err("UPDATE_CANCELLED");}
    if repair&&distribution::web_bundle_available(&base){return Ok(None);}
    report(0);
    if release_signing::decode::<32>(signer).is_none_or(|v|v.iter().all(|b|*b==0)){return Err("UPDATE_KEY_UNAVAILABLE");}
    let mut raw=Vec::new();
    let asset=if repair{Asset::VersionManifest(Version::CURRENT)}else{Asset::Manifest};
    windows_http::download_rust_asset(asset,&mut raw,MANIFEST_MAX,cancel).map_err(|_|"UPDATE_CHANNEL_UNAVAILABLE")?;
    let manifest=if repair{release_signing::signed_manifest_for_repair(&raw,signer,Version::CURRENT)?}
        else{let Some(m)=release_signing::signed_manifest(&raw,signer,Version::CURRENT)?else{return Ok(None);};m};
    if cancel.load(Ordering::Acquire){return Err("UPDATE_CANCELLED");}
    let stage=distribution::create_ota_stage(&base).map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;
    let candidate=Prepared{base,stage,manifest,preserve:false};
    let m=&candidate.manifest;
    let total=m.setup_bytes.checked_add(m.payload_bytes).ok_or("UPDATE_MANIFEST_INVALID")?;
    let mut progress=Progress::new(total,report);
    let exe=candidate.stage.join(SETUP_ASSET);
    let mut file=OpenOptions::new().write(true).create_new(true).open(&exe).map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;
    let (n,hash)=windows_http::download_rust_asset(Asset::Setup(m.version),&mut Meter{inner:&mut file,progress:&mut progress,cancel},m.setup_bytes,cancel).map_err(|_|"UPDATE_SETUP_DOWNLOAD_FAILED")?;
    file.sync_all().map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;drop(file);
    if n!=m.setup_bytes||hash!=m.setup_sha256||cancel.load(Ordering::Acquire){return Err("UPDATE_SETUP_NOT_VERIFIED");}
    let payload=candidate.stage.join(PAYLOAD_ASSET);
    let mut file=OpenOptions::new().write(true).create_new(true).open(payload).map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;
    let (n,hash)=windows_http::download_rust_asset(Asset::Payload(m.version),&mut Meter{inner:&mut file,progress:&mut progress,cancel},m.payload_bytes,cancel).map_err(|_|"UPDATE_PAYLOAD_DOWNLOAD_FAILED")?;
    file.sync_all().map_err(|_|"UPDATE_STORAGE_UNAVAILABLE")?;drop(file);
    if n!=m.payload_bytes||hash!=m.payload_sha256||cancel.load(Ordering::Acquire){return Err("UPDATE_PAYLOAD_NOT_VERIFIED");}
    progress.verified();
    if cancel.load(Ordering::Acquire){return Err("UPDATE_CANCELLED");}
    Ok(Some(candidate))
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn download_progress_bounded_monotonic_across_two_assets(){
        let mut events=vec![];
        {let mut p=Progress::new(1000,|n|events.push(n));p.advance(1);p.advance(9);p.advance(1);p.advance(489);p.advance(500);p.verified();p.verified();}
        assert_eq!(events,vec![1,50,99,100]);
        let mut partial=vec![];
        {let mut p=Progress::new(100,|n|partial.push(n));p.advance(90);p.verified();}
        assert_eq!(partial,vec![90]);
    }
    #[test]fn cancel_stops_write_without_new_bytes(){
        let cancel=AtomicBool::new(false);let mut bytes=Vec::new();let mut events=vec![];
        {let mut p=Progress::new(4,|n|events.push(n));let mut w=Meter{inner:&mut bytes,progress:&mut p,cancel:&cancel};
         w.write_all(b"ab").unwrap();cancel.store(true,Ordering::Release);assert!(w.write_all(b"cd").is_err());}
        assert_eq!(bytes,b"ab");assert_eq!(events,vec![50]);
    }
}
