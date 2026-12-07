//! Windows Authenticode verification for independently distributed v2 Agent.
//! A SHA-256 payload digest is not a signature. Require a Windows-trusted
//! signature AND the exact approved signer certificate SHA-256 pin.
//! No private key, certificate registration, trust-store changes or provider
//! credentials are handled by the application.
#![cfg(windows)]
use std::{ffi::c_void,fs::OpenOptions,io,mem::size_of,os::windows::{ffi::OsStrExt,fs::OpenOptionsExt,io::AsRawHandle},path::Path,ptr};
type H=*mut c_void;
#[repr(C)]
struct Guid{data1:u32,data2:u16,data3:u16,data4:[u8;8]}
const ACTION:Guid=Guid{data1:0x00aac56b,data2:0xcd44,data3:0x11d0,data4:[0x8c,0xc2,0x00,0xc0,0x4f,0xc2,0x95,0xee]};
#[repr(C)]
struct FileInfo{size:u32,path:*const u16,file:H,subject:*const Guid}
#[repr(C)]
struct TrustData{
    size:u32,policy:*mut c_void,sip:*mut c_void,ui:u32,revocation:u32,
    choice:u32,file:*mut FileInfo,state_action:u32,state:H,url:*const u16,
    flags:u32,context:u32,signature_settings:*mut c_void,
}
// Only the documented leading members of CRYPT_PROVIDER_CERT are used.
#[repr(C)]
struct ProviderCertHeader{size:u32,certificate:*const c_void}
#[link(name="wintrust")]
extern "system"{
    fn WinVerifyTrust(window:H,action:*const Guid,data:*mut TrustData)->i32;
    fn WTHelperProvDataFromStateData(state:H)->*mut c_void;
    fn WTHelperGetProvSignerFromChain(data:*mut c_void,index:u32,counter_signer:i32,counter_index:u32)->*mut c_void;
    fn WTHelperGetProvCertFromChain(signer:*mut c_void,index:u32)->*const ProviderCertHeader;
}
#[link(name="crypt32")]
extern "system"{
    fn CertGetCertificateContextProperty(context:*const c_void,id:u32,data:*mut c_void,size:*mut u32)->i32;
}
fn denied()->io::Error{io::Error::other("RUST_AUTHENTICODE_SIGNER_NOT_VERIFIED")}
fn pin(s:&str)->Option<[u8;32]>{
    if s.len()!=64||!s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)){return None;}
    let mut out=[0u8;32];
    for(i,b)in out.iter_mut().enumerate(){*b=u8::from_str_radix(&s[i*2..i*2+2],16).ok()?;}
    if out.iter().all(|b|*b==0){return None;}
    Some(out)
}
unsafe fn signer_hash(state:H)->Option<[u8;32]>{
    if state.is_null(){return None;}
    let provider=WTHelperProvDataFromStateData(state);if provider.is_null(){return None;}
    let signer=WTHelperGetProvSignerFromChain(provider,0,0,0);if signer.is_null(){return None;}
    let cert=WTHelperGetProvCertFromChain(signer,0);
    if cert.is_null()||(*cert).size<(size_of::<ProviderCertHeader>() as u32)||(*cert).certificate.is_null(){return None;}
    let mut hash=[0u8;32];let mut len=32u32;
    const CERT_SHA256_HASH_PROP_ID:u32=107;
    if CertGetCertificateContextProperty((*cert).certificate,CERT_SHA256_HASH_PROP_ID,hash.as_mut_ptr().cast(),&mut len)==0||len!=32{return None;}
    Some(hash)
}
pub fn verify(path:&Path,expected_signer_sha256:&str)->io::Result<()>{
    let expected=pin(expected_signer_sha256).ok_or_else(denied)?;
    if !path.is_absolute()||!path.is_file(){return Err(denied());}
    // Hold a read-sharing-only handle while WinTrust verifies the actual
    // file. An unsigned, untrusted, revoked or different signer is rejected.
    let opened=OpenOptions::new().read(true).share_mode(1).open(path)?;
    let path_w:Vec<u16>=path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    if path_w[..path_w.len()-1].contains(&0){return Err(denied());}
    let mut file=FileInfo{size:size_of::<FileInfo>() as u32,path:path_w.as_ptr(),
        file:opened.as_raw_handle().cast(),subject:ptr::null()};
    let mut data=TrustData{size:size_of::<TrustData>() as u32,policy:ptr::null_mut(),sip:ptr::null_mut(),
        ui:2,revocation:1,choice:1,file:&mut file,state_action:1,state:ptr::null_mut(),url:ptr::null(),
        // Check the signing chain excluding the root; reject MD2/MD4.
        // Do not suppress revocation checks or trust errors.
        flags:0x80|0x2000,context:0,signature_settings:ptr::null_mut()};
    let status=unsafe{WinVerifyTrust(ptr::null_mut(),&ACTION,&mut data)};
    let accepted=status==0&&unsafe{signer_hash(data.state)}==Some(expected);
    if !data.state.is_null(){data.state_action=2;unsafe{WinVerifyTrust(ptr::null_mut(),&ACTION,&mut data);}}
    if accepted{Ok(())}else{Err(denied())}
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn exact_pin_and_unsigned_native_binary_fail_closed(){
        assert!(pin(&"a".repeat(64)).is_some());
        assert!(pin(&"0".repeat(64)).is_none());
        assert!(pin(&"A".repeat(64)).is_none());
        assert!(pin("not-a-certificate").is_none());
        let exe=std::env::current_exe().unwrap();
        assert!(verify(&exe,&"a".repeat(64)).is_err());
        assert!(verify(&exe,"").is_err());
    }
}
