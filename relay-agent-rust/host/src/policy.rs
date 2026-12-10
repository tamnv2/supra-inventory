//! Source: v195 relay-agent-webview2-host/Program.cs.
//! URL rules retained; profile/runtime roots explicitly isolated for v2.
use std::path::{Path,PathBuf};
use url::Url;
const WMS:&str="wms-supra.winmart.vn";
const API:&str="api-supra.winmart.vn";
pub const PROFILE_LEAF:&str="webview2-fixed-profile";
pub const LOCAL_ROOT:&str="SUPRA Inventory Agent Rust v2";
pub const INPUT_SHIELD:u32=0x8000+0x341;
pub const PRESENTATION_SYNC:u32=0x8000+0x342;
pub const PRESENTATION_STATUS:u32=0x8000+0x343;
pub const SYNC_QUEUED:u32=0x8000+0x344;
pub const VIEW_FAILED:u32=0x8000+0x345;
pub const SUPERVISOR_CLOSED:u32=0x8000+0x346;
pub const CLOSE_SKU_SIDE:u32=0x8000+0x347;

pub struct Options{pub url:String,pub profile:PathBuf,pub runtime:PathBuf,pub debug_port:u16,pub protected:bool,pub supervised:bool,pub offline_smoke:bool}
impl Options{
    pub fn parse(args:impl IntoIterator<Item=String>)->Result<Self,&'static str>{
        let mut out=Self{url:String::new(),profile:PathBuf::new(),runtime:PathBuf::new(),debug_port:0,protected:false,supervised:false,offline_smoke:false};
        for arg in args{
            if let Some(v)=arg.strip_prefix("--url="){out.url=v.into();}
            else if let Some(v)=arg.strip_prefix("--profile="){out.profile=v.into();}
            else if let Some(v)=arg.strip_prefix("--runtime="){out.runtime=v.into();}
            else if let Some(v)=arg.strip_prefix("--debug-port="){out.debug_port=v.parse().unwrap_or(0);}
            else if arg=="--protected-default"{out.protected=true;}
            else if arg=="--supervised"{out.supervised=true;}
            else if arg=="--offline-smoke"{out.offline_smoke=true;}
        }
        if out.offline_smoke{
            if out.url!="about:blank"{return Err("INVALID_SMOKE_URL");}
        }else if !allowed_wms(&out.url){return Err("INVALID_WMS_URL");}
        if out.debug_port==0{return Err("INVALID_DEBUG_PORT");}
        if !isolated_profile(&out.profile){return Err("INVALID_V2_PROFILE");}
        if !isolated_runtime(&out.runtime){return Err("INVALID_V2_RUNTIME");}
        // v2 Agent must always start shielded; no unprotected standalone
        // invocation is needed for the existing authenticated unlock workflow.
        if !out.protected{return Err("PROTECTED_DEFAULT_REQUIRED");}
        if !out.supervised{return Err("SUPERVISOR_REQUIRED");}
        Ok(out)
    }
}
/// Smoke never reuses an installed user's browser profile. The caller must
/// create a new explicitly named disposable local-data directory under TEMP.
pub fn smoke_root(base:&Path)->bool{
    base.file_name().and_then(|n|n.to_str()).is_some_and(|n|n.starts_with("supra-rust-host-smoke-")&&n.len()>22)&&
        std::env::temp_dir().canonicalize().is_ok_and(|t|base.starts_with(t))
}
pub fn read_start(mut input:impl std::io::Read)->std::io::Result<()>{
    let mut byte=[0u8;1];input.read_exact(&mut byte)?;
    if &byte!=b"R"{return Err(std::io::ErrorKind::PermissionDenied.into());}Ok(())
}
pub fn allowed_wms(input:&str)->bool{
    Url::parse(input).is_ok_and(|u|u.scheme()=="https"&&u.host_str()==Some(WMS))
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Popup{Deny,SkuSide,Normal}
pub fn popup(input:&str)->Popup{
    let Ok(u)=Url::parse(input)else{return Popup::Deny;};
    if u.scheme()!="https"||u.host_str()!=Some(WMS){return Popup::Deny;}
    if u.path().eq_ignore_ascii_case("/sft3/app/saleorder/auto-pickpack-confirm")&&
        u.fragment()==Some("d167-sku-readonly"){Popup::SkuSide}else{Popup::Normal}
}
/// A retired child can emit a delayed renderer-failed message after its
/// controller is closed. SKU failures must never be mistaken for Confirm.
pub fn live_renderer(id:usize,sku:bool,main:Option<usize>,children:impl Iterator<Item=usize>,side:Option<usize>)->bool{
    if sku{side==Some(id)}else{main==Some(id)||children.into_iter().any(|child|child==id)}
}
pub fn permitted_download(uri:&str,filename:&str)->bool{
    let allowed=Url::parse(uri).is_ok_and(|u|u.scheme()=="https"&&u.host_str()==Some(API)) ||
        uri.to_ascii_lowercase().starts_with("blob:https://wms-supra.winmart.vn/");
    let name=filename.to_ascii_uppercase();
    allowed&&name.ends_with(".XLSX")&&(name.contains("BIN")||name.contains("INVENTORY"))
}
fn leaf(path:&Path,name:&str)->bool{
    path.file_name().and_then(|n|n.to_str()).is_some_and(|n|n.eq_ignore_ascii_case(name))
}
pub fn isolated_profile(path:&Path)->bool{
    path.is_absolute()&&!path.ancestors().any(|p|leaf(p,"SUPRA Inventory")||leaf(p,"Agent Auto Confirm Pick Pack"))&&leaf(path,PROFILE_LEAF)&&path.parent().is_some_and(|p|
        leaf(p,"ConfirmBrowser")&&p.parent().is_some_and(|p|leaf(p,LOCAL_ROOT)))
}
pub fn isolated_runtime(path:&Path)->bool{
    path.is_absolute()&&path.ancestors().any(|p|leaf(p,LOCAL_ROOT))&&
        !path.ancestors().any(|p|leaf(p,"SUPRA Inventory")||leaf(p,"Agent Auto Confirm Pick Pack"))
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn smoke_only_accepts_blank_and_protected_supervisor(){
        let base=std::env::temp_dir().join("supra-rust-host-smoke-fixture").join(LOCAL_ROOT);
        let args=|url:&str,smoke:bool,protected:bool|{
            let mut a=vec![format!("--url={url}"),format!("--profile={}",base.join("ConfirmBrowser").join(PROFILE_LEAF).display()),
                format!("--runtime={}",base.join("Runtime").display()),"--debug-port=12345".into(),"--supervised".into()];
            if smoke{a.push("--offline-smoke".into());}
            if protected{a.push("--protected-default".into());}a
        };
        assert!(Options::parse(args("about:blank",true,true)).is_ok());
        assert!(Options::parse(args("about:blank",false,true)).is_err());
        assert!(Options::parse(args("https://wms-supra.winmart.vn/",true,true)).is_err());
        assert!(Options::parse(args("about:blank",true,false)).is_err());
    }
    #[test]
    fn inherited_start_barrier(){
        assert!(read_start(&b"R"[..]).is_ok());
        assert!(read_start(&b"X"[..]).is_err());
        assert!(read_start(&b""[..]).is_err());
    }
    #[test]
    fn only_original_wms_popup_and_side_marker(){
        assert_eq!(popup("https://wms-supra.winmart.vn/sft3/app/saleorder/auto-pickpack-confirm#d167-sku-readonly"),Popup::SkuSide);
        assert_eq!(popup("https://wms-supra.winmart.vn/sft3/app/saleorder/auto-pickpack-confirm#other"),Popup::Normal);
        assert_eq!(popup("https://wms-supra.winmart.vn.evil.invalid/"),Popup::Deny);
        assert_eq!(popup("http://wms-supra.winmart.vn/"),Popup::Deny);
    }
    #[test]
    fn renderer_failure_is_fenced_by_owned_view_and_lane(){
        assert!(live_renderer(1,false,Some(1),[2,3].into_iter(),Some(4)));
        assert!(live_renderer(2,false,Some(1),[2,3].into_iter(),Some(4)));
        assert!(live_renderer(4,true,Some(1),[2,3].into_iter(),Some(4)));
        assert!(!live_renderer(4,false,Some(1),[2,3].into_iter(),Some(4)));
        assert!(!live_renderer(2,true,Some(1),[2,3].into_iter(),Some(4)));
        assert!(!live_renderer(9,false,Some(1),[2,3].into_iter(),Some(4)));
        assert!(!live_renderer(4,true,Some(1),[2,3].into_iter(),None));
        assert_eq!(popup("not a URL"),Popup::Deny);
    }
    #[test]
    fn download_allowlist(){
        assert!(permitted_download("https://api-supra.winmart.vn/report","BIN.xlsx"));
        assert!(permitted_download("blob:https://wms-supra.winmart.vn/opaque","Inventory.XLSX"));
        assert!(!permitted_download("https://api-supra.winmart.vn.evil.invalid/report","BIN.xlsx"));
        assert!(!permitted_download("https://api-supra.winmart.vn/report","other.xlsx"));
        assert!(!permitted_download("https://api-supra.winmart.vn/report","BIN.exe"));
    }
    #[test]
    fn v195_local_profile_never_accepted(){
        let root=if cfg!(windows){PathBuf::from(r"C:\Synthetic")}else{PathBuf::from("/synthetic")};
        let profile=root.join(LOCAL_ROOT).join("ConfirmBrowser").join(PROFILE_LEAF);
        assert!(isolated_profile(&profile));
        assert!(!isolated_profile(&root.join("SUPRA Inventory").join("ConfirmBrowser").join(PROFILE_LEAF)));
        assert!(!isolated_profile(&root.join("SUPRA Inventory").join(LOCAL_ROOT).join("ConfirmBrowser").join(PROFILE_LEAF)));
        assert!(isolated_runtime(&root.join(LOCAL_ROOT).join("App").join("runtime")));
        assert!(!isolated_runtime(&root.join("SUPRA Inventory").join("ConfirmBrowser").join("runtime")));
    }
}
