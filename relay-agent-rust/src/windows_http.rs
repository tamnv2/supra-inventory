//! Native Windows HTTPS transport for the existing Firestore session adapter.
//! No new provider resources. Windows automatic proxy uses the system proxy
//! configuration; Office/PAC/integrated authentication parity remains a field gate.
#![cfg(windows)]
use crate::firestore_session::{Error,Request,Response,Transport};
use std::{ffi::c_void,ptr,thread,time::Duration};

type H=*mut c_void;
const AUTO_PROXY:u32=4;
const SECURE:u32=0x00800000;
const OPTION_DISABLE_FEATURE:u32=63;
const DISABLE_REDIRECTS:u32=2;
// winhttp.h: 4 disables authentication, not keep-alive. Do not set it.
// A fresh session is closed at the end of each request; keep the connection
// alive within that request for integrated proxy authentication.
const OPTION_AUTOLOGON_POLICY:u32=77;
const AUTOLOGON_MEDIUM:u32=0;
const AUTH_TARGET_PROXY:u32=1;
const AUTH_NEGOTIATE:u32=0x10;
const AUTH_NTLM:u32=0x02;
const RESEND_REQUEST:u32=12032;
const OPTION_SECURE_PROTOCOLS:u32=84;
const TLS12:u32=0x800;
const QUERY_STATUS_NUMBER:u32=19|0x20000000;
const QUERY_CUSTOM:u32=65535;
const MAX_BODY:usize=2*1024*1024;
const HOST:&str="firestore.googleapis.com";
const SESSION_PREFIX:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_agent_sessions/";
const COORD_PREFIX:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/";
#[link(name="winhttp")]
extern "system" {
    fn WinHttpOpen(agent:*const u16,access:u32,proxy:*const u16,bypass:*const u16,flags:u32)->H;
    fn WinHttpConnect(session:H,host:*const u16,port:u16,reserved:u32)->H;
    fn WinHttpOpenRequest(connection:H,verb:*const u16,path:*const u16,version:*const u16,
        referer:*const u16,accept:*const *const u16,flags:u32)->H;
    fn WinHttpSetTimeouts(handle:H,resolve:i32,connect:i32,send:i32,receive:i32)->i32;
    fn WinHttpSetOption(handle:H,option:u32,buffer:*const c_void,length:u32)->i32;
    fn WinHttpSendRequest(handle:H,headers:*const u16,headers_len:u32,optional:*const c_void,
        optional_len:u32,total_len:u32,context:usize)->i32;
    fn WinHttpReceiveResponse(handle:H,reserved:*mut c_void)->i32;
    fn WinHttpQueryAuthSchemes(handle:H,supported:*mut u32,first:*mut u32,target:*mut u32)->i32;
    fn WinHttpSetCredentials(handle:H,target:u32,scheme:u32,user:*const u16,password:*const u16,params:*mut c_void)->i32;
    fn WinHttpQueryHeaders(handle:H,level:u32,name:*const u16,buffer:*mut c_void,
        length:*mut u32,index:*mut u32)->i32;
    fn WinHttpReadData(handle:H,buffer:*mut c_void,bytes:u32,read:*mut u32)->i32;
    fn WinHttpCloseHandle(handle:H)->i32;
}
#[repr(C)]
struct IeProxy{auto_detect:i32,config:*mut u16,proxy:*mut u16,bypass:*mut u16}
#[repr(C)]
struct AutoProxy{flags:u32,detect_flags:u32,config:*const u16,reserved:*mut c_void,reserved2:u32,auto_logon:i32}
#[repr(C)]
struct ProxyInfo{access:u32,proxy:*mut u16,bypass:*mut u16}
#[link(name="winhttp")]
extern "system"{
    fn WinHttpGetIEProxyConfigForCurrentUser(config:*mut IeProxy)->i32;
    fn WinHttpGetProxyForUrl(session:H,url:*const u16,options:*mut AutoProxy,info:*mut ProxyInfo)->i32;
}
#[link(name="kernel32")]
extern "system" { fn GetLastError()->u32;fn GlobalFree(mem:H)->H; }
impl Drop for IeProxy{
    fn drop(&mut self){for p in [self.config,self.proxy,self.bypass]{if !p.is_null(){unsafe{GlobalFree(p.cast());}}}}
}
impl Drop for ProxyInfo{
    fn drop(&mut self){for p in [self.proxy,self.bypass]{if !p.is_null(){unsafe{GlobalFree(p.cast());}}}}
}
/// D157 v195 obtains the proxy from Windows for the exact Firestore URI.
/// Never use a caller-supplied proxy or fall back to direct after rejection.
#[derive(Clone)]
pub(crate) enum GrpcRoute{Direct,HttpProxy{host:String,port:u16}}
fn proxy_string(raw:*const u16)->Option<String>{
    if raw.is_null(){return Some(String::new());}
    // WinHTTP owns a NUL-terminated UTF-16 allocation. Bound parsing and
    // retain no proxy credentials or diagnostics outside this worker.
    for n in 0..2048{
        if unsafe{*raw.add(n)}==0{return String::from_utf16(unsafe{std::slice::from_raw_parts(raw,n)}).ok();}
    }
    None
}
fn proxy_authority(raw:&str)->Option<GrpcRoute>{
    let raw=raw.trim();
    let selected=if raw.contains('='){
        let mut selected=None;
        for item in raw.split(';').filter(|v|!v.trim().is_empty()){
            let (scheme,authority)=item.split_once('=')?;
            if scheme.trim().eq_ignore_ascii_case("https"){
                if selected.replace(authority.trim()).is_some(){return None;}
            }
        }
        selected?
    }else{raw};
    // Native gRPC supports HTTP CONNECT only. Multiple proxies, SOCKS,
    // HTTPS proxy transport, credentials and ambiguous routes fail closed.
    let authority=selected.strip_prefix("http://").or_else(||selected.strip_prefix("HTTP://")).unwrap_or(selected);
    if authority.len()>300||authority.bytes().any(|b|b<=32||b>=127||matches!(b,b'/'|b'\\'|b'@'|b';'|b','|b'?'|b'#'|b'=')){return None;}
    // v195 uses Uri.Authority: an HTTP proxy's default port may be omitted.
    // Interpret only the exact Windows-selected HTTP authority, never an
    // alternative route or a proxy supplied by a caller.
    let (host,port)=if let Some(ip)=authority.strip_prefix('['){
        let (ip,tail)=ip.split_once(']')?;
        if ip.parse::<std::net::Ipv6Addr>().is_err(){return None;}
        let port=if tail.is_empty(){"80"}else{tail.strip_prefix(':')?};
        (ip,port)
    }else{
        let (host,port)=authority.rsplit_once(':').unwrap_or((authority,"80"));
        if host.is_empty()||host.len()>253||!host.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'-')){return None;}
        (host,port)
    };
    if port.is_empty()||!port.bytes().all(|b|b.is_ascii_digit()){return None;}
    if host.eq_ignore_ascii_case("DIRECT"){return None;}
    let port=port.parse::<u16>().ok().filter(|p|*p!=0)?;
    Some(GrpcRoute::HttpProxy{host:host.into(),port})
}
fn manual_bypass_safe(raw:&str)->bool{
    // Only obvious non-matching Windows bypass patterns permit the proxy.
    // A target match or unrecognized pattern is deferred to WinHTTP REST;
    // do not manufacture an additional direct route.
    for item in raw.split(|c:char|c==';'||c.is_ascii_whitespace()).filter(|s|!s.is_empty()){
        let item=item.to_ascii_lowercase();
        if matches!(item.as_str(),"<local>"|"<-loopback>"){continue;}
        let item=item.strip_suffix(":443").unwrap_or(&item);
        if let Some(suffix)=item.strip_prefix("*."){
            if suffix.is_empty()||!suffix.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'-')){return false;}
            if HOST==suffix||HOST.ends_with(&format!(".{suffix}")){return false;}
        }else{
            if !item.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'-'))||item==HOST{return false;}
        }
    }
    true
}
// WinHTTP resolves the exact URI against the current Windows PAC settings.
// An explicit PAC may require the user's Windows logon identity to retrieve
// the script. Never auto-logon to an unconfigured WPAD discovery endpoint.
fn retry_configured_pac(error:u32,explicit_config:bool)->bool{
    error==12015&&explicit_config // ERROR_WINHTTP_LOGIN_FAILURE
}
fn pac_route(access:u32,proxy:Option<&str>,bypass:&str)->Option<GrpcRoute>{
    match access{
        1 if proxy.is_none()=>Some(GrpcRoute::Direct),
        3 if manual_bypass_safe(bypass)=>{
            let raw=proxy?.trim();
            // Accept a single HTTP PAC directive (WinHTTP commonly returns
            // just the authority). Never choose an alternative or DIRECT
            // from a chain; REST remains the OS-controlled fallback.
            let raw=raw.strip_prefix("PROXY ").or_else(||raw.strip_prefix("proxy ")).unwrap_or(raw);
            proxy_authority(raw)
        },
        _=>None
    }
}
pub(crate) fn firestore_grpc_route()->Option<GrpcRoute>{
    let mut cfg=IeProxy{auto_detect:0,config:ptr::null_mut(),proxy:ptr::null_mut(),bypass:ptr::null_mut()};
    if unsafe{WinHttpGetIEProxyConfigForCurrentUser(&mut cfg)}==0{return None;}
    if cfg.auto_detect==0&&cfg.config.is_null(){
        if cfg.proxy.is_null(){return Some(GrpcRoute::Direct);}
        if !manual_bypass_safe(&proxy_string(cfg.bypass)?){return None;}
        return proxy_authority(&proxy_string(cfg.proxy)?);
    }
    let s=handle(unsafe{WinHttpOpen(wide("SUPRA-Agent-Rust").as_ptr(),1,ptr::null(),ptr::null(),0)}).ok()?;
    let mut options=AutoProxy{flags:(if cfg.auto_detect!=0{1}else{0})|(if cfg.config.is_null(){0}else{2}),
        detect_flags:if cfg.auto_detect!=0{3}else{0},config:cfg.config,reserved:ptr::null_mut(),reserved2:0,auto_logon:0};
    let mut info=ProxyInfo{access:0,proxy:ptr::null_mut(),bypass:ptr::null_mut()};
    let ok=unsafe{WinHttpGetProxyForUrl(s.0,wide("https://firestore.googleapis.com/").as_ptr(),&mut options,&mut info)};
    if ok==0{
        let error=unsafe{GetLastError()};
        if !retry_configured_pac(error,!cfg.config.is_null()){return None;}
        // Retry once for the explicitly configured PAC only; do not permit
        // auto-logon to an automatically discovered WPAD script.
        options.flags=2;options.detect_flags=0;options.auto_logon=1;
        info=ProxyInfo{access:0,proxy:ptr::null_mut(),bypass:ptr::null_mut()};
        if unsafe{WinHttpGetProxyForUrl(s.0,wide("https://firestore.googleapis.com/").as_ptr(),&mut options,&mut info)}==0{return None;}
    }
    let proxy=if info.proxy.is_null(){None}else{Some(proxy_string(info.proxy)?)};
    pac_route(info.access,proxy.as_deref(),&proxy_string(info.bypass)?)
}
struct Handle(H);
impl Drop for Handle { fn drop(&mut self){unsafe{WinHttpCloseHandle(self.0);}} }
#[derive(Clone,Copy)]
enum Failure { Windows(u32), Invalid }
struct RawResponse { response:Response, location:Option<String> }
fn os_failure()->Failure { Failure::Windows(unsafe{GetLastError()}) }
fn handle(h:H)->Result<Handle,Failure>{if h.is_null(){Err(os_failure())}else{Ok(Handle(h))}}
fn check(ok:i32)->Result<(),Failure>{if ok==0{Err(os_failure())}else{Ok(())}}
fn wide(s:&str)->Vec<u16>{s.encode_utf16().chain(std::iter::once(0)).collect()}
struct Header(Vec<u16>);
impl Drop for Header {
    fn drop(&mut self){
        for v in &mut self.0 {unsafe{ptr::write_volatile(v,0);}}
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}
fn set_u32(h:H,option:u32,value:u32)->Result<(),Failure>{
    check(unsafe{WinHttpSetOption(h,option,(&value as *const u32).cast(),4)})
}
fn configure_request(q:H)->Result<(),Failure>{
    set_u32(q,OPTION_DISABLE_FEATURE,DISABLE_REDIRECTS)?;
    set_u32(q,OPTION_AUTOLOGON_POLICY,AUTOLOGON_MEDIUM)
}
fn proxy_scheme(method:&str,status:u32,target:u32,supported:u32)->Option<u32>{
    // Never answer origin-server challenges or use Basic/Digest/Passport.
    // An explicit retry of a write is prohibited even after a proxy challenge.
    if method!="GET"||status!=407||target!=AUTH_TARGET_PROXY{return None;}
    if supported&AUTH_NEGOTIATE!=0{Some(AUTH_NEGOTIATE)}
    else if supported&AUTH_NTLM!=0{Some(AUTH_NTLM)}else{None}
}
fn query_status(q:H)->Result<u32,Failure>{
    let mut status=0u32;let mut length=4u32;
    check(unsafe{WinHttpQueryHeaders(q,QUERY_STATUS_NUMBER,ptr::null(),(&mut status as *mut u32).cast(),&mut length,ptr::null_mut())})?;
    if length!=4||!(100..=599).contains(&status){return Err(Failure::Invalid);}
    Ok(status)
}
fn send_response(q:H,method:&str,headers:Option<&Header>,body:&[u8],mut current:impl FnMut()->bool)->Result<u32,Failure>{
    let mut challenged=false;
    let n=body.len()as u32;
    for attempt in 0..4{
        if !current(){return Err(Failure::Invalid);}
        // WinHTTP retains the initial headers on this same request handle.
        // Never duplicate an Authorization or SKU signature header on resend.
        let (raw,len)=if attempt==0{headers.map_or((ptr::null(),0),|h|(h.0.as_ptr(),(h.0.len()-1)as u32))}else{(ptr::null(),0)};
        let sent=unsafe{WinHttpSendRequest(q,raw,len,if body.is_empty(){ptr::null()}else{body.as_ptr().cast()},n,n,0)};
        let received=if sent!=0{unsafe{WinHttpReceiveResponse(q,ptr::null_mut())}}else{0};
        if received==0{
            let e=os_failure();
            if challenged&&method=="GET"&&matches!(e,Failure::Windows(RESEND_REQUEST)){continue;}
            return Err(e);
        }
        let status=query_status(q)?;
        if status!=407||challenged||method!="GET"||!body.is_empty(){return Ok(status);}
        let(mut supported,mut first,mut target)=(0,0,0);
        if unsafe{WinHttpQueryAuthSchemes(q,&mut supported,&mut first,&mut target)}==0{return Ok(status);}
        let Some(scheme)=proxy_scheme(method,status,target,supported)else{return Ok(status);};
        // Null user/password select the Windows logon identity, not an
        // application credential. The OS-selected proxy and MEDIUM policy
        // remain in force. No server credentials or route override.
        check(unsafe{WinHttpSetCredentials(q,AUTH_TARGET_PROXY,scheme,ptr::null(),ptr::null(),ptr::null_mut())})?;
        challenged=true;
    }
    Err(Failure::Invalid)
}
fn session_path(url:&str)->Option<&str>{
    let p=url.strip_prefix("https://firestore.googleapis.com")?;
    let tail=p.strip_prefix(SESSION_PREFIX)?;
    let id=tail.split('?').next()?;
    if id.is_empty()||id=="."||id==".."||!id.bytes().all(|b|
        b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'|b'.'|b'~'|b'%')){return None;}
    if p.bytes().any(|b|b<=32||b>=127||matches!(b,b'#'|b'\\')){return None;}
    Some(p)
}
fn firestore_path<'a>(url:&'a str,method:&str)->Option<&'a str>{
    if let Some(path)=session_path(url){
        return matches!(method,"GET"|"PATCH"|"DELETE").then_some(path);
    }
    let path=url.strip_prefix("https://firestore.googleapis.com")?;
    if path==crate::roster_view::PICKER_PATH{return (method=="GET").then_some(path);}
    if crate::daily_summary::daily_path(path,method){return Some(path);}
    if path==crate::daily_summary::AGG_PATH{return (method=="POST").then_some(path);}
    if path==crate::presence::QUERY_PATH||path==crate::confirm_wire::COMMIT_PATH{return (method=="POST").then_some(path);}
    if crate::confirm_wire::valid_job_path(path,method)||crate::rate_wire::valid_path(path,method)||crate::picker_admin::call_path(path,method)||crate::picker_admin::contact_path(path,method){return Some(path);}
    if let Some(tail)=path.strip_prefix("/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_agents/"){
        let id=tail.split('?').next()?;
        if id.is_empty()||id=="."||id==".."||!id.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'|b'.'|b'~'|b'%'))||
            path.bytes().any(|b|b<=32||b>=127||matches!(b,b'#'|b'\\')){return None;}
        return matches!(method,"GET"|"PATCH"|"DELETE").then_some(path);
    }
    let tail=path.strip_prefix(COORD_PREFIX)?;
    let doc=tail.split('?').next()?;
    if !matches!(method,"GET"|"PATCH")||
        path.bytes().any(|b|b<=32||b>=127||matches!(b,b'#'|b'\\')){return None;}
    if doc=="operating_schedule"{return (method=="PATCH").then_some(path);}
    if doc=="agent_sync"{return (method=="GET"&&path==crate::shared_schedule::SIGNAL_PATH||
        method=="PATCH"&&path.starts_with(&format!("{}?",crate::shared_schedule::SIGNAL_PATH))).then_some(path);}
    if matches!(doc,"roles"|"vps_ready"|"vps_reclaim"|"primary_handoff"){return Some(path);}
    let generation=doc.strip_prefix("lease_")?;
    if generation.is_empty()||!generation.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'|b'%')){return None;}
    Some(path)
}
fn retry_delay(method:&str,safe:bool,attempt:usize,error:Failure)->Option<u64>{
    if method!="GET"||!safe||attempt>=3{return None;}
    match error {
        Failure::Windows(12002|12007|12029|12030|12031|12166|12167|12180)
            =>Some(if attempt==1{350}else{900}),
        _=>None,
    }
}
fn send_https(host:&str,path:&str,method:&str,token:Option<&str>,content_type:&str,
    user_agent:&str,body:&[u8],timeout_ms:u32,read_location:bool)->Result<RawResponse,Failure>{
    let d166=user_agent=="Agent-Auto-Confirm-Pick-Pack/D166"&&matches!(host,"script.google.com"|"script.googleusercontent.com");
    if !matches!(method,"GET"|"POST"|"PATCH"|"DELETE") ||
        token.is_some_and(|t|t.is_empty()||!t.bytes().all(|b|b.is_ascii_graphic())) ||
        timeout_ms==0||timeout_ms>if d166{90_000}else if matches!(host,"script.google.com"|"script.googleusercontent.com"){35_000}else{30_000}||body.len()>MAX_BODY{return Err(Failure::Invalid);}
    if !path.starts_with('/')||path.bytes().any(|b|b<=32||b>=127||matches!(b,b'#'|b'\\')){
        return Err(Failure::Invalid);
    }
    let s=handle(unsafe{WinHttpOpen(wide(user_agent).as_ptr(),AUTO_PROXY,ptr::null(),ptr::null(),0)})?;
    set_u32(s.0,OPTION_SECURE_PROTOCOLS,TLS12)?;
    let timeout=timeout_ms as i32;
    check(unsafe{WinHttpSetTimeouts(s.0,timeout,timeout,timeout,timeout)})?;
    let c=handle(unsafe{WinHttpConnect(s.0,wide(host).as_ptr(),443,0)})?;
    let q=handle(unsafe{WinHttpOpenRequest(c.0,wide(method).as_ptr(),wide(path).as_ptr(),
        ptr::null(),ptr::null(),ptr::null(),SECURE)})?;
    configure_request(q.0)?;
    let mut headers=Header("Accept: application/json\r\nContent-Type: ".encode_utf16().collect());
    headers.0.extend(content_type.encode_utf16());headers.0.extend([13,10]);
    if let Some(token)=token{
        headers.0.extend("Authorization: Bearer ".encode_utf16());
        headers.0.extend(token.encode_utf16());headers.0.extend([13,10]);
    }
    headers.0.push(0);
    let status=send_response(q.0,method,Some(&headers),body,||true)?;
    drop(headers);
    let location=if read_location && matches!(status,302|303){
        let mut buffer=Header(vec![0u16;8192]);let mut size=(buffer.0.len()*2) as u32;
        check(unsafe{WinHttpQueryHeaders(q.0,QUERY_CUSTOM,wide("Location").as_ptr(),
            buffer.0.as_mut_ptr().cast(),&mut size,ptr::null_mut())})?;
        if size as usize>buffer.0.len()*2||size%2!=0{return Err(Failure::Invalid);}
        let end=buffer.0.iter().position(|&x|x==0).unwrap_or(buffer.0.len());
        Some(String::from_utf16(&buffer.0[..end]).map_err(|_|Failure::Invalid)?)
    }else{None};
    let response_limit=if d166{crate::usage_export::MAX}else if host=="inventory.supra.cc.cd"&&method=="GET"&&crate::usage_view::Window::ALL.iter().any(|w|w.path()==path){12*1024*1024}else{MAX_BODY};
    let mut out=Vec::new();let mut buffer=[0u8;8192];
    loop {
        let mut read=0u32;
        check(unsafe{WinHttpReadData(q.0,buffer.as_mut_ptr().cast(),buffer.len() as u32,&mut read)})?;
        if read==0{break;}
        if out.len()+read as usize>response_limit{return Err(Failure::Invalid);}
        out.extend_from_slice(&buffer[..read as usize]);
    }
    Ok(RawResponse{response:Response{status:status as u16,body:out},location})
}
fn send_once(r:&Request<'_>)->Result<Response,Failure>{
    let path=firestore_path(r.url,r.method).ok_or(Failure::Invalid)?;
    if path==crate::daily_summary::AGG_PATH&&!crate::daily_summary::valid_query(r.body.unwrap_or(&[])){return Err(Failure::Invalid);}
    if r.method=="PATCH"&&crate::daily_summary::daily_path(path,r.method)&&!crate::daily_summary::valid_daily_patch(path,r.body.unwrap_or(&[])){return Err(Failure::Invalid);}
    if path==crate::presence::QUERY_PATH&&!crate::presence::valid_query_body(r.body.unwrap_or(&[]))&&
        !crate::confirm_wire::valid_query_body(r.body.unwrap_or(&[]))&&
        !crate::picker_admin::valid_call_query(r.body.unwrap_or(&[])){return Err(Failure::Invalid);}
    if r.method=="PATCH"&&crate::picker_admin::contact_path(path,r.method)&&
        !crate::picker_admin::valid_contact_patch(path,r.body.unwrap_or(&[]))&&
        !crate::picker_admin::valid_call_patch(path,r.body.unwrap_or(&[])){return Err(Failure::Invalid);}
    if path==crate::confirm_wire::COMMIT_PATH&&!crate::confirm_wire::valid_commit_body(r.body.unwrap_or(&[])){return Err(Failure::Invalid);}
    if r.method=="PATCH"&&crate::confirm_wire::valid_job_path(path,r.method)&&
        !crate::confirm_wire::valid_patch_body(path,r.body.unwrap_or(&[])){return Err(Failure::Invalid);}
    if r.method=="PATCH"&&crate::rate_wire::valid_path(path,r.method)&&
        !crate::rate_wire::valid_patch(path,r.body.unwrap_or(&[])){return Err(Failure::Invalid);}
    if path.split('?').next()==Some(crate::shared_schedule::PROJECTION_PATH)&&
        !crate::shared_schedule::valid_projection_request(path,r.body.unwrap_or(&[])){return Err(Failure::Invalid);}
    if path.split('?').next()==Some(crate::shared_schedule::SIGNAL_PATH)&&r.method=="PATCH"&&
        !crate::shared_schedule::valid_signal_request(path,r.body.unwrap_or(&[]))&&
        !crate::activity::valid_patch(path,r.body.unwrap_or(&[]))&&
        !crate::daily_summary::valid_sync_patch(path,r.body.unwrap_or(&[]))&&
        !crate::picker_admin::valid_patch(path,r.body.unwrap_or(&[]))&&
        !crate::picker_admin::valid_reconcile_projection(path,r.body.unwrap_or(&[]))&&
        !crate::sku_coordinator::valid_terminal_patch(path,r.body.unwrap_or(&[])){return Err(Failure::Invalid);}
    send_https(HOST,path,r.method,Some(r.token),"application/json; charset=utf-8",r.user_agent,
        r.body.unwrap_or(&[]),r.timeout_ms,false).map(|r|r.response)
}

use crate::auth;
use serde_json::Value;
struct SecretBytes(Vec<u8>);
impl Drop for SecretBytes{
    fn drop(&mut self){
        for b in &mut self.0{unsafe{ptr::write_volatile(b,0);}}
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}
fn encode_form(s:&str)->String{
    const HEX:&[u8;16]=b"0123456789ABCDEF";
    let mut out=String::new();
    for b in s.bytes(){
        if b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'|b'.'|b'~'){out.push(b as char);}
        else{out.push('%');out.push(HEX[(b>>4) as usize] as char);out.push(HEX[(b&15) as usize] as char);}
    }
    out
}
fn gateway_path(url:&str)->Option<&str>{
    let p=url.strip_prefix("https://script.google.com/macros/s/")?;
    let id=p.strip_suffix("/exec")?;
    if id.is_empty()||!id.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-')){return None;}
    url.strip_prefix("https://script.google.com")
}
/// Admission for protected build inputs, shared by startup and the transport.
pub fn valid_build_config(key:&str,gateway:&str)->bool{
    valid_firebase_key(key)&&(gateway.is_empty()||!gateway.contains("__")&&gateway_path(gateway).is_some())
}
fn valid_firebase_key(key:&str)->bool{
    !key.is_empty()&&!key.contains("__")&&key.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'))
}
fn gateway_result_path(url:&str)->Option<&str>{
    let path=url.strip_prefix("https://script.googleusercontent.com/macros/echo?")?;
    if path.is_empty()||!path.bytes().all(|b|b.is_ascii_graphic()&&!matches!(b,b'#'|b'\\')){return None;}
    url.strip_prefix("https://script.googleusercontent.com")
}
/// Runtime configuration must be injected from the existing scoped release
/// secrets. Never copy it into the public repository or diagnostics.
pub struct WindowsAuthTransport<'a>{
    firebase_key:&'a str,
    gateway_url:&'a str,
}
impl<'a> WindowsAuthTransport<'a>{
    pub fn new(firebase_key:&'a str,gateway_url:&'a str)->Self{Self{firebase_key,gateway_url}}
    pub(crate) fn gateway_url(&self)->&str{self.gateway_url}
}
fn auth_failure(e:Failure)->auth::Error{
    match e{
        Failure::Windows(12002|12007|12029|12030|12031|12166|12167|12180)=>auth::Error::Network,
        _=>auth::Error::InvalidResponse,
    }
}
impl auth::Transport for WindowsAuthTransport<'_>{
    fn post(&mut self,e:auth::Endpoint,body:&Value,bearer:Option<&str>)->Result<auth::Response,auth::Error>{
        use auth::Endpoint::*;
        let (host,path,ua,content_type)=match e{
            Password|Refresh=>{
                if !valid_firebase_key(self.firebase_key){
                    return Err(auth::Error::InvalidResponse);
                }
                if e==Password{
                    ("identitytoolkit.googleapis.com",format!("/v1/accounts:signInWithPassword?key={}",self.firebase_key),
                    "SUPRA-Inventory-Relay-Test/1.1","application/json")
                }else{
                    ("securetoken.googleapis.com",format!("/v1/token?key={}",self.firebase_key),
                    "SUPRA-Inventory-Relay-Test/1.1","application/x-www-form-urlencoded")
                }
            },
            PrivilegedCode=>("inventory.supra.cc.cd","/api/auth/privileged-code".into(),"SUPRA-Inventory-Agent/D165","application/json; charset=utf-8"),
            PrivilegedLogin=>("inventory.supra.cc.cd","/api/auth/privileged-agent-login".into(),"SUPRA-Inventory-Agent/D165","application/json; charset=utf-8"),
            PrivilegedReauth=>("inventory.supra.cc.cd","/api/agent/reauth".into(),"SUPRA-Inventory-Agent/D165","application/json; charset=utf-8"),
            PickerRevoke=>("inventory.supra.cc.cd","/api/agent/picker-session/revoke".into(),"Agent-Auto-Confirm-Pick-Pack/D161","application/json; charset=utf-8"),
            RemoteIssue=>("inventory.supra.cc.cd","/api/agent/remote-control/issue".into(),"SUPRA-Inventory-Agent/D165","application/json; charset=utf-8"),
            RemoteClaim=>("inventory.supra.cc.cd","/api/agent/remote-control/claim".into(),"SUPRA-Inventory-Agent/D165","application/json; charset=utf-8"),
            WebKick=>("inventory.supra.cc.cd","/api/agent/web-session/kick".into(),"SUPRA-Inventory-Agent/D165","application/json; charset=utf-8"),
            Gateway=>("script.google.com",gateway_path(self.gateway_url).ok_or(auth::Error::GatewayUnavailable)?.into(),
                "SUPRA-Inventory-Agent/D165","application/json; charset=utf-8"),
        };
        let payload=SecretBytes(if e==Refresh{
            let token=body.get("refresh_token").and_then(Value::as_str).ok_or(auth::Error::InvalidProof)?;
            format!("grant_type=refresh_token&refresh_token={}",encode_form(token)).into_bytes()
        }else{serde_json::to_vec(body).map_err(|_|auth::Error::InvalidResponse)?});
        let mut raw=send_https(host,&path,"POST",bearer,content_type,ua,&payload.0,if e==PickerRevoke{5000}else{10000},e==Gateway).map_err(auth_failure)?;
        if e==Gateway && matches!(raw.response.status,302|303){
            // Apps Script ContentService returns a one-time Google redirect.
            // Fetch its result with GET only; never forward password, token,
            // POST body or Authorization across the redirect.
            let location=raw.location.take().ok_or(auth::Error::InvalidResponse)?;
            let p=gateway_result_path(&location).ok_or(auth::Error::InvalidResponse)?;
            raw=send_https("script.googleusercontent.com",p,"GET",None,"application/json",ua,&[],10000,false)
                .map_err(auth_failure)?;
        }
        let status=raw.response.status;
        let response=SecretBytes(raw.response.body);
        let body=serde_json::from_slice(&response.0).or_else(|_|{
            if (200..300).contains(&status){Err(auth::Error::InvalidResponse)}else{Ok(Value::Null)}
        })?;
        Ok(auth::Response{status,body})
    }
}
/// D166: one explicitly selected read-only export, existing gateway only.
pub fn fetch_usage_export(gateway:&str,s:&crate::auth::AuthenticatedSession,mode:crate::usage_export::Mode)->Option<Vec<u8>>{
    if !crate::usage_view::allowed(&s.login_name,&s.app_user_id)||s.expires_at_ms<=crate::usage_guard::now_ms(){return None;}
    let path=gateway_path(gateway)?;
    let mut v=serde_json::json!({"action":"get_usage_export","id_token":s.id_token,"window":mode.wire()});
    let bytes=serde_json::to_vec(&v);
    if let Some(Value::String(token))=v.get_mut("id_token"){unsafe{for b in token.as_bytes_mut(){ptr::write_volatile(b,0);}}}
    let payload=SecretBytes(bytes.ok()?);
    let ua="Agent-Auto-Confirm-Pick-Pack/D166";
    let mut r=send_https("script.google.com",path,"POST",None,"application/json; charset=utf-8",ua,&payload.0,90_000,true).ok()?;
    if matches!(r.response.status,302|303){
        let location=r.location.take()?;let path=gateway_result_path(&location)?;
        r=send_https("script.googleusercontent.com",path,"GET",None,"application/json",ua,&[],90_000,false).ok()?;
    }
    if r.response.status!=200{return None;}
    let raw=SecretBytes(r.response.body);
    crate::usage_export::build(&raw.0,mode,crate::usage_guard::now_ms()).ok()
}
/// Existing v195 Apps Script log gateway. The token is supplied only to
/// the configured Google endpoint, never forwarded across its redirect.
pub(crate) fn upload_agent_log(gateway:&str,token:&str,bundle:&Value)->bool{
    let Some(path)=gateway_path(gateway)else{return false;};
    if token.is_empty()||!token.bytes().all(|b|b.is_ascii_graphic()){return false;}
    let mut v=bundle.clone();
    let Some(o)=v.as_object_mut()else{return false;};
    let Some(content)=o.remove("content")else{return false;};
    o.remove("schema_version");o.insert("payload".into(),content);
    o.insert("action".into(),Value::String("upload_agent_log".into()));
    o.insert("id_token".into(),Value::String(token.into()));
    let raw=serde_json::to_vec(&v);
    if let Some(Value::String(s))=v.get_mut("id_token"){
        unsafe{for b in s.as_bytes_mut(){ptr::write_volatile(b,0);}}
    }
    let Ok(raw)=raw else{return false;};let payload=SecretBytes(raw);
    let ua="Agent-Auto-Confirm-Pick-Pack/D161";
    let Ok(mut response)=send_https("script.google.com",path,"POST",None,"application/json; charset=utf-8",ua,&payload.0,35_000,true)else{return false;};
    if matches!(response.response.status,302|303){
        let Some(location)=response.location.take()else{return false;};
        let Some(path)=gateway_result_path(&location)else{return false;};
        let Ok(next)=send_https("script.googleusercontent.com",path,"GET",None,"application/json",ua,&[],35_000,false)else{return false;};
        response=next;
    }
    if !(200..300).contains(&response.response.status){return false;}
    let Ok(body)=serde_json::from_slice::<Value>(&response.response.body)else{return false;};
    body.get("ok").and_then(Value::as_bool)==Some(true)&&body.get("drive_synced").and_then(Value::as_bool)==Some(true)&&
        body.get("file_id").and_then(Value::as_str).is_some_and(|s|!s.is_empty())
}
// D157/D158 legacy log staging is used ONLY when the configured Apps
// Script route is absent, never on a transient rejection of that route.
// The existing collection accepts create-only parts and a server receipt.
fn log_commit(s:&auth::AuthenticatedSession,bundle:&Value)->Option<(Vec<u8>,usize)>{
    use crate::ha_wire::{string_field as sf,int_field as int};
    use serde_json::json;
    if !((s.role=="ADMIN"&&s.base_role=="ADMIN")||(s.role=="PICKPACK_ADMIN"&&s.base_role=="PICKPACK_ADMIN"))||
        s.app_user_id.is_empty()||s.firebase_uid.is_empty()||s.expires_at_ms<=crate::usage_guard::now_ms(){return None;}
    let get=|k:&str|bundle.get(k).and_then(Value::as_str);
    let id=get("bundle_id")?;
    if id.len()!=64||!id.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)){return None;}
    let upload=&id[..32];let instance=get("agent_instance_id")?;let machine=get("machine")?;
    if instance.len()<8||instance.len()>160||!instance.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'))||
        machine.is_empty()||machine.chars().count()>160||machine.chars().any(char::is_control)||get("source")?!="AGENT"{return None;}
    let kind=get("kind")?;let tail=get("file_name")?.strip_prefix(&format!("{kind}_agent_"))?;
    // Registered legacy function/rules accept these names (not the newer
    // checkpoint/manual/session gateway filename). Preserve the payload.
    let stem=tail.strip_suffix(".log")?;
    let (head,time)=stem.rsplit_once('_')?;let (slug,date)=head.rsplit_once('_')?;
    if slug.is_empty()||!slug.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'_'|b'-'))||
        date.len()!=8||time.len()!=6||!date.bytes().chain(time.bytes()).all(|b|b.is_ascii_digit()){return None;}
    let prefix=match kind{"checkpoint"=>"scheduled_agent_","crash"=>"crash_agent_","manual"|"session"|"recovery"=>"agent_",_=>return None};
    let filename=format!("{prefix}{tail}");if filename.len()>160{return None;}
    let generated=bundle.get("last_at_ms")?.as_i64()?;if generated<=0{return None;}
    let content=get("content")?;if content.is_empty()||content.len()>512*1024{return None;}
    let mut chunks=Vec::new();let mut start=0;
    while start<content.len(){let mut end=(start+320_000).min(content.len());while !content.is_char_boundary(end){end-=1;}
        chunks.push(&content[start..end]);start=end;}
    let count=chunks.len();if count==0||count>64{return None;}
    let writes=chunks.into_iter().enumerate().map(|(i,content)|json!({
        "update":{"name":format!("projects/supra-inventory-beta/databases/(default)/documents/relay_agent_log_uploads/{upload}-{i:03}"),
        "fields":{"upload_id":sf(upload),"part_index":int(i as i64),"part_count":int(count as i64),
            "status":sf(if i+1==count{"DIRECT_PENDING"}else{"DIRECT_PART"}),"source":sf("AGENT"),
            "admin_user_id":sf(&s.app_user_id),"agent_instance_id":sf(instance),"machine":sf(machine),
            "generated_at_ms":int(generated),"crash":{"booleanValue":kind=="crash"},"filename":sf(&filename),"content":sf(content)}},
        "currentDocument":{"exists":false}
    })).collect::<Vec<_>>();
    Some((serde_json::to_vec(&json!({"writes":writes})).ok()?,count))
}
pub(crate) fn stage_agent_log(s:&auth::AuthenticatedSession,bundle:&Value)->bool{
    let Some((body,count))=log_commit(s,bundle)else{return false;};
    if s.id_token.is_empty()||!s.id_token.bytes().all(|b|b.is_ascii_graphic()){return false;}
    // No generic Firestore path expansion. This exact source constructs all
    // fields and create preconditions, and never retries an uncertain commit.
    for _ in 0..count{let _=crate::usage_guard::record_request_component("PATCH",false,"AGENT_LOG_UPLOAD");}
    let started=std::time::Instant::now();
    let result=send_https(HOST,crate::confirm_wire::COMMIT_PATH,"POST",Some(&s.id_token),"application/json; charset=utf-8",
        "Agent-Auto-Confirm-Pick-Pack/D158",&body,10000,false);
    let elapsed=started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    match &result{
        Ok(r)=>crate::usage_guard::record_http_outcome("AGENT_LOG_UPLOAD","POST",r.response.status,elapsed),
        Err(e)=>crate::usage_guard::record_outcome("AGENT_LOG_UPLOAD","POST",false,elapsed,match e{Failure::Windows(_)=>"NETWORK",Failure::Invalid=>"OTHER_FAILURE"}),
    }
    let Ok(r)=result else{return false;};
    (200..300).contains(&r.response.status)&&serde_json::from_slice::<Value>(&r.response.body).ok()
        .and_then(|v|v.get("writeResults").and_then(Value::as_array).map(|a|a.len()))==Some(count)
}
/// A fresh Windows automatic-proxy session per attempt. Only safe GET network
/// failures are retried; HTTP denial or mutation errors are never retried here.
#[derive(Default)]
pub struct WindowsSessionTransport;
impl Transport for WindowsSessionTransport{
    fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
        use crate::connection_diagnostics::{self as diag,Lane,Reason};
        let lane=Lane::for_component(r.component);
        let query=r.method=="POST"&&(r.url.ends_with(":runQuery")||r.url.ends_with(":runAggregationQuery"));
        for attempt in 1..=3{
            let _=crate::usage_guard::record_request_component(r.method,query,r.component);
            let started=std::time::Instant::now();
            let result=send_once(&r);
            let elapsed=started.elapsed().as_millis().min(u64::MAX as u128) as u64;
            match &result{
                Ok(response)=>crate::usage_guard::record_http_outcome(r.component,r.method,response.status,elapsed),
                Err(e)=>crate::usage_guard::record_outcome(r.component,r.method,false,elapsed,
                    match e{Failure::Windows(_)=>"NETWORK",Failure::Invalid=>"OTHER_FAILURE"}),
            }
            match result{
                Ok(response)=>{if let Some(lane)=lane{if (200..300).contains(&response.status)||matches!(response.status,404|409|412){diag::report(lane,None);}else{diag::report(lane,Some(Reason::http_response(response.status,&response.body)));}}return Ok(response);},
                Err(e)=>match retry_delay(if r.method=="POST"&&((r.url.ends_with(crate::presence::QUERY_PATH)&&
                    (crate::presence::valid_query_body(r.body.unwrap_or(&[]))||crate::picker_admin::valid_call_query(r.body.unwrap_or(&[]))))||(r.url.ends_with(crate::daily_summary::AGG_PATH)&&crate::daily_summary::valid_query(r.body.unwrap_or(&[])))){"GET"}else{r.method},r.safe_read_retry,attempt,e){
                    Some(delay)=>thread::sleep(Duration::from_millis(delay)),
                    None=>{if let Some(lane)=lane{diag::report(lane,Some(match e{Failure::Windows(n)=>Reason::winhttp(n),Failure::Invalid=>Reason::Other}));}return Err(Error::Transport);},
                }
            }
        }
        Err(Error::Transport)
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn build_inputs_use_the_same_transport_admission(){
        assert!(valid_build_config("Synthetic-key_1",""));
        assert!(valid_build_config("Synthetic-key_1","https://script.google.com/macros/s/Synthetic_Id/exec"));
        for key in ["","__FIREBASE_API_KEY_BETA__"," key","key?x","key\n"]{assert!(!valid_build_config(key,""));}
        for url in ["https://script.google.com/macros/s/../exec","https://script.google.com.evil/macros/s/x/exec","https://script.google.com/macros/s//exec","https://script.google.com/macros/s/__ID__/exec"]{assert!(!valid_build_config("test",url));}
    }
    #[test]
    fn exact_project_and_session_path_only(){
        let good=format!("https://{HOST}{SESSION_PREFIX}test%2Fuid?currentDocument.exists=false");
        assert!(session_path(&good).is_some());
        for bad in ["http://firestore.googleapis.com","https://firestore.googleapis.com.evil",
            "https://firestore.googleapis.com/v1/projects/other/databases/(default)/documents/relay_poc_agent_sessions/x",
            "https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_jobs/x"]{
            assert!(session_path(bad).is_none());
        }
        assert!(session_path(&format!("https://{HOST}{SESSION_PREFIX}../x")).is_none());
    }
    #[test]
    fn retired_rtdb_is_not_an_authority_transport(){
        for url in [
            "https://supra-inventory-beta-default-rtdb.asia-southeast1.firebasedatabase.app/relay_poc/coordination/ha_liveness.json",
            "https://supra-inventory-beta-default-rtdb.asia-southeast1.firebasedatabase.app/relay_poc/coordination/leader.json",
            "https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/ha_liveness",
        ]{for method in ["GET","PUT","PATCH","DELETE"]{assert!(firestore_path(url,method).is_none());}}
    }
    #[test]
    fn ha_path_allowlist_and_no_role_delete(){
        let roles=format!("https://{HOST}{COORD_PREFIX}roles");
        assert!(firestore_path(&roles,"GET").is_some());
        assert!(firestore_path(&format!("{roles}?currentDocument.exists=false"),"PATCH").is_some());
        assert!(firestore_path(&roles,"DELETE").is_none());
        assert!(firestore_path(&format!("https://{HOST}{COORD_PREFIX}lease_generation"),"PATCH").is_some());
        let projection=format!("https://{HOST}{COORD_PREFIX}operating_schedule");
        assert!(firestore_path(&projection,"PATCH").is_some());
        assert!(firestore_path(&projection,"GET").is_none());
        assert!(firestore_path(&projection,"DELETE").is_none());
        let sync=format!("https://{HOST}{}",crate::shared_schedule::SIGNAL_PATH);
        assert!(firestore_path(&sync,"GET").is_some());
        assert!(firestore_path(&sync,"PATCH").is_none());
        assert!(firestore_path(&sync,"DELETE").is_none());
        assert!(firestore_path(&format!("{sync}?arbitrary=1"),"GET").is_none());
        assert!(firestore_path(&format!("{sync}/other"),"GET").is_none());
    }
    #[test]
    fn gateway_redirect_scope_and_refresh_form(){
        assert_eq!(gateway_path("https://script.google.com/macros/s/Synthetic_Id/exec"),Some("/macros/s/Synthetic_Id/exec"));
        assert!(gateway_path("https://script.google.com.evil/macros/s/x/exec").is_none());
        assert!(gateway_path("https://script.google.com/macros/s/../exec").is_none());
        assert!(gateway_result_path("https://script.googleusercontent.com/macros/echo?key=test").is_some());
        assert!(gateway_result_path("https://script.googleusercontent.com.evil/macros/echo?key=test").is_none());
        assert!(gateway_result_path("https://script.googleusercontent.com/other?key=test").is_none());
        assert_eq!(encode_form("a+b/c="),"a%2Bb%2Fc%3D");
    }
    #[test]
    fn grpc_proxy_is_only_the_system_https_route_and_never_an_ambiguous_bypass(){
        assert!(matches!(proxy_authority("http=wrong:80;https=proxy.test:8080"),Some(GrpcRoute::HttpProxy{host,port:8080}) if host=="proxy.test"));
        assert!(matches!(proxy_authority("http://[::1]:8080"),Some(GrpcRoute::HttpProxy{host,port:8080}) if host=="::1"));
        for input in ["proxy.test","http://proxy.test","https=proxy.test"]{
            assert!(matches!(proxy_authority(input),Some(GrpcRoute::HttpProxy{host,port:80}) if host=="proxy.test"));
        }
        assert!(matches!(proxy_authority("http://[::1]"),Some(GrpcRoute::HttpProxy{host,port:80}) if host=="::1"));
        for bad in ["proxy.test:","proxy.test:+80","[::1]:","[::1]extra","::1","http://","DIRECT","direct:80"]{
            // A bare DIRECT is a PAC directive, never a named HTTP proxy.
            assert!(proxy_authority(bad).is_none(),"{bad}");
        }
        for bad in ["http=other:80","https=proxy:80;https=other:80","https://proxy:443","proxy:8080;DIRECT","user:pass@proxy:80","proxy:0","proxy:65536","proxy:80/path"]{assert!(proxy_authority(bad).is_none(),"{bad}");}
        assert!(manual_bypass_safe("<local>;localhost;*.example.test"));
        for bad in ["*","firestore.googleapis.com","*.googleapis.com","firestore.googleapis.com:443","https://firestore.googleapis.com"]{assert!(!manual_bypass_safe(bad),"{bad}");}
    }
    #[test]
    fn configured_pac_login_retry_and_single_route_are_bounded(){
        assert!(retry_configured_pac(12015,true));
        for error in [0,12002,12007,12166]{assert!(!retry_configured_pac(error,true));}
        assert!(!retry_configured_pac(12015,false));
        assert!(matches!(pac_route(1,None,""),Some(GrpcRoute::Direct)));
        assert!(matches!(pac_route(3,Some("PROXY fixture.test:8080"),""),Some(GrpcRoute::HttpProxy{host,port:8080}) if host=="fixture.test"));
        for raw in ["PROXY fixture.test:8080; DIRECT","DIRECT","SOCKS fixture.test:1080","PROXY user:pass@fixture.test:80"]{
            assert!(pac_route(3,Some(raw),"").is_none());
        }
        assert!(pac_route(3,Some("fixture.test:8080"),"*.googleapis.com").is_none());
        assert!(pac_route(1,Some("fixture.test:8080"),"").is_none());
        // v195 gRPC publishes only a proxy authority; authentication is
        // performed by the existing Windows REST safe-read path, not by
        // sending Firebase or WMS credentials to the CONNECT proxy.
        assert_eq!(proxy_scheme("GET",407,AUTH_TARGET_PROXY,AUTH_NEGOTIATE|AUTH_NTLM),Some(AUTH_NEGOTIATE));
        assert_eq!(proxy_scheme("GET",407,AUTH_TARGET_PROXY,AUTH_NTLM),Some(AUTH_NTLM));
        assert!(proxy_scheme("PATCH",407,AUTH_TARGET_PROXY,AUTH_NEGOTIATE).is_none());
    }
    #[test]
    fn proxy_challenge_is_read_only_target_specific_and_integrated(){
        assert_eq!(DISABLE_REDIRECTS,2);
        assert_eq!(AUTOLOGON_MEDIUM,0);
        assert_eq!(proxy_scheme("GET",407,AUTH_TARGET_PROXY,AUTH_NEGOTIATE|AUTH_NTLM|1),Some(AUTH_NEGOTIATE));
        assert_eq!(proxy_scheme("GET",407,AUTH_TARGET_PROXY,AUTH_NTLM),Some(AUTH_NTLM));
        for m in ["POST","PATCH","DELETE"]{assert!(proxy_scheme(m,407,AUTH_TARGET_PROXY,AUTH_NEGOTIATE).is_none());}
        assert!(proxy_scheme("GET",401,AUTH_TARGET_PROXY,AUTH_NEGOTIATE).is_none());
        assert!(proxy_scheme("GET",407,0,AUTH_NEGOTIATE).is_none());
        assert!(proxy_scheme("GET",407,AUTH_TARGET_PROXY,1|4|8).is_none());
    }
    #[test]
    fn retired_manual_office_probes_do_not_expand_firestore_or_gateway_routes(){
        for url in ["https://script.google.com/macros/s/office-probe/exec","https://script.googleapis.com/v1/projects",
            "https://sheets.googleapis.com/v4/spreadsheets/office-probe","https://www.googleapis.com/drive/v3/about?fields=user",
            "https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents"]{
            assert!(firestore_path(url,"GET").is_none());
        }
        assert!(gateway_path("https://script.googleapis.com/v1/projects").is_none());
        assert!(gateway_path("https://sheets.googleapis.com/v4/spreadsheets/office-probe").is_none());
        assert!(gateway_path("https://www.googleapis.com/drive/v3/about?fields=user").is_none());
    }
    #[test]
    fn bounded_read_retry_and_never_retry_mutation(){
        assert_eq!(retry_delay("GET",true,1,Failure::Windows(12002)),Some(350));
        assert_eq!(retry_delay("GET",true,2,Failure::Windows(12007)),Some(900));
        assert_eq!(retry_delay("GET",true,3,Failure::Windows(12002)),None);
        assert_eq!(retry_delay("PATCH",true,1,Failure::Windows(12002)),None);
        assert_eq!(retry_delay("DELETE",false,1,Failure::Windows(12002)),None);
        assert_eq!(retry_delay("GET",true,1,Failure::Windows(12175)),None);
        assert_eq!(retry_delay("GET",true,1,Failure::Invalid),None);
    }
}

// D167 uses the same native HTTPS primitive, but never the Firestore URL
// adapter. The fixed Worker origin and route whitelist prevent arbitrary
// token forwarding. No automatic redirects or retries, including POST.
#[derive(Default)]
pub struct WindowsSkuWire;
impl crate::sku_worker::Wire for WindowsSkuWire{
    fn send(&mut self,r:&crate::sku_worker::Request,token:&str)
        ->Result<(u16,Vec<u8>),crate::sku_publish::Error>{
        use crate::{sku_worker as sku,sku_publish::Error};
        let op=r.path.strip_prefix("/api/agent/d167/skus/").ok_or(Error::WorkerRejected)?;
        let valid=match r.method{
            "GET"=>r.body.is_empty()&&(op.starts_with("schedule?day_vn=")||op.starts_with("status?day_vn=")),
            "POST"=>matches!(op,"reserve"|"manual-start"|"abort"|"claim"|"stage"|"preview"|"publish"),
            _=>false,
        };
        if !valid||r.body.len()>sku::MAX_REQUEST||token.is_empty(){return Err(Error::WorkerRejected);}
        let raw=send_https(sku::HOST,&r.path,r.method,Some(token),"application/json; charset=utf-8",
            sku::USER_AGENT,&r.body,sku::TIMEOUT_MS,false).map_err(|_|Error::WorkerTransport)?;
        Ok((raw.response.status,raw.response.body))
    }
}

#[cfg(test)]
mod presence_scope_tests{
    use super::*;
    #[test]fn existing_presence_and_vps_paths_only(){
        for doc in ["vps_ready","vps_reclaim","primary_handoff"]{
            let path=format!("https://{HOST}{COORD_PREFIX}{doc}");
            assert!(firestore_path(&path,"GET").is_some());assert!(firestore_path(&path,"PATCH").is_some());
            assert!(firestore_path(&path,"DELETE").is_none());
        }
        let p=format!("https://{HOST}/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_agents/test");
        assert!(firestore_path(&p,"PATCH").is_some());assert!(firestore_path(&p,"DELETE").is_some());
        assert!(firestore_path(&format!("{p}/nested"),"PATCH").is_none());
        let q=format!("https://{HOST}{}",crate::presence::QUERY_PATH);
        assert!(firestore_path(&q,"POST").is_some());assert!(firestore_path(&q,"GET").is_none());
    }
}

// Fixed v195 read-only WMS export. Never accepts an arbitrary URL or raw
// caller-supplied headers. Existing system proxy; no redirect or mutation retry.
#[link(name="bcrypt")]
extern "system"{fn BCryptGenRandom(algorithm:H,buffer:*mut u8,len:u32,flags:u32)->i32;}
pub(crate) fn download_sku(headers:&crate::sku_export::Headers,mut still:impl FnMut()->bool)->Result<Vec<u8>,crate::sku_publish::Error>{
    use crate::{sku_export as export,sku_publish::Error};
    let run=||->Result<Vec<u8>,Failure>{
        if !still(){return Err(Failure::Invalid);}
        let mut random=[0u8;14];
        if unsafe{BCryptGenRandom(ptr::null_mut(),random.as_mut_ptr(),14,2)}!=0{return Err(Failure::Invalid);}
        let alphabet=b"abcdefghijklmnopqrstuvwxyz0123456789";
        let nonce=random.iter().map(|b|alphabet[*b as usize%36] as char).collect::<String>();
        let now=crate::usage_guard::now_ms();
        let signature=export::signature(&nonce[..10],&nonce[10..],now);
        let s=handle(unsafe{WinHttpOpen(wide("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/154 Safari/537.36").as_ptr(),AUTO_PROXY,ptr::null(),ptr::null(),0)})?;
        set_u32(s.0,OPTION_SECURE_PROTOCOLS,TLS12)?;
        check(unsafe{WinHttpSetTimeouts(s.0,100000,100000,100000,100000)})?;
        let c=handle(unsafe{WinHttpConnect(s.0,wide(export::HOST).as_ptr(),443,0)})?;
        let q=handle(unsafe{WinHttpOpenRequest(c.0,wide("GET").as_ptr(),wide(export::EXPORT_PATH).as_ptr(),ptr::null(),
            wide("https://wms-supra.winmart.vn/").as_ptr(),ptr::null(),SECURE)})?;
        configure_request(q.0)?;
        let mut raw=Header("Accept: application/json, text/plain, */*\r\nOrigin: https://wms-supra.winmart.vn\r\n".encode_utf16().collect());
        for (name,value) in headers.iter(){raw.0.extend(name.encode_utf16());raw.0.extend([58,32]);raw.0.extend(value.encode_utf16());raw.0.extend([13,10]);}
        raw.0.extend(format!("x-signature: {signature}\r\nx-signature-nonce: {nonce}{now}\r\n").encode_utf16());raw.0.push(0);
        if !still(){return Err(Failure::Invalid);}
        let status=send_response(q.0,"GET",Some(&raw),&[],&mut still)?;drop(raw);
        if status!=200{return Err(Failure::Invalid);}
        let mut out=Vec::new();let mut buf=[0u8;65536];
        loop{
            if !still(){return Err(Failure::Invalid);}
            let mut n=0u32;
            check(unsafe{WinHttpReadData(q.0,buf.as_mut_ptr().cast(),buf.len()as u32,&mut n)})?;
            if n==0{break;}
            if n as usize>buf.len()||out.len()+n as usize>45*1024*1024{return Err(Failure::Invalid);}
            out.extend_from_slice(&buf[..n as usize]);
        }
        if !still()||!out.starts_with(b"PK")||out.len()<4{return Err(Failure::Invalid);}
        Ok(out)
    };
    let mut run=run;
    run().map_err(|_|Error::WorkerTransport)
}

// E175: fixed authenticated read-only capability endpoints, no retries.
fn classify_capability(result:Result<RawResponse,Failure>)->crate::windows_network::Reachability{
    use crate::windows_network::Reachability as R;
    match result{
        Ok(r) if r.response.status==200=>R::Ready,
        Err(Failure::Windows(12002|12007|12029|12167))=>R::Unreachable,
        _=>R::Unknown,
    }
}
pub(crate) fn probe_firestore_capability(token:&str)->crate::windows_network::Reachability{
    let _=crate::usage_guard::record_request_component("GET",false,"FIRESTORE_CAPABILITY");
    let started=std::time::Instant::now();
    let result=send_https(HOST,"/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/agent_sync",
        "GET",Some(token),"application/json","SUPRA-Agent/NetworkCapability",&[],5000,false);
    let elapsed=started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    match &result{
        Ok(r)=>crate::usage_guard::record_http_outcome("FIRESTORE_CAPABILITY","GET",r.response.status,elapsed),
        Err(e)=>crate::usage_guard::record_outcome("FIRESTORE_CAPABILITY","GET",false,elapsed,match e{Failure::Windows(_)=>"NETWORK",Failure::Invalid=>"OTHER_FAILURE"}),
    }
    classify_capability(result)
}
pub(crate) fn probe_worker_capability(token:&str)->crate::windows_network::Reachability{
    classify_capability(send_https(crate::sku_worker::HOST,"/api/agent/d168/network-capability",
        "GET",Some(token),"application/json","SUPRA-Agent/NetworkCapability",&[],5500,false))
}

/// E278 registered failure/recovery endpoint. Server verifies PRIMARY
/// lease and deduplicates the global incident. No retry, token or body logs.
pub(crate) fn confirm_incident(s:&crate::auth::AuthenticatedSession,instance:&str,generation:&str,machine:&str,standby:bool,report:&crate::confirm_incident::Report)->bool{
    use crate::confirm_incident::{Kind,Reason,valid_id};
    let allowed=|x:&str,min:usize,max:usize,extra:&[u8]|(min..=max).contains(&x.len())&&x.bytes().all(|b|b.is_ascii_alphanumeric()||extra.contains(&b));
    if s.expires_at_ms<=crate::usage_guard::now_ms()||!matches!((s.role.as_str(),s.base_role.as_str()),("ADMIN","ADMIN")|("PICKPACK_ADMIN","PICKPACK_ADMIN"))||
        !valid_id(&report.id)||!allowed(instance,6,150,b":_-")||!allowed(generation,16,150,b"-")||!allowed(machine,1,64,b"._-"){return false;}
    let (action,reason,standby,healthy)=match report.kind{
        Kind::Failed(reason)=>("FAILED",reason.wire(),if standby{"NOT_TRANSFERRED"}else{"NO_READY_STANDBY"},0),
        Kind::Recovered if report.healthy_for_ms>=300_000=>("RECOVERED",Reason::Unavailable.wire(),"NOT_TRANSFERRED",report.healthy_for_ms),
        _=>return false,
    };
    let Ok(body)=serde_json::to_vec(&serde_json::json!({"action":action,"incident_id":report.id,"agent_instance_id":instance,"generation":generation,"machine":machine,
        "reason":reason,"standby":standby,"healthy_for_ms":healthy}))else{return false;};
    send_https("inventory.supra.cc.cd","/api/agent/d173/confirm-incident","POST",Some(&s.id_token),"application/json; charset=utf-8",
        "SUPRA-Inventory-Relay-Agent/195",&body,10_000,false).is_ok_and(|r|(200..300).contains(&r.response.status))
}

/// E148 explicit existing read-only Worker roster route. Never forward on redirect.
pub(crate) fn fetch_reporter_roster(s:&crate::auth::AuthenticatedSession)->Option<Vec<crate::picker_admin::Row>>{
    if s.expires_at_ms<=crate::usage_guard::now_ms()||!matches!((s.role.as_str(),s.base_role.as_str()),("ADMIN","ADMIN")|("PICKPACK_ADMIN","PICKPACK_ADMIN")){return None;}
    let raw=send_https("inventory.supra.cc.cd","/api/agent/d173/reporter-online","GET",Some(&s.id_token),"application/json","SUPRA-Inventory-Relay-Agent/195",&[],10_000,false).ok()?;
    if raw.response.status!=200{return None;}crate::roster_view::reporter_rows(&raw.response.body)
}

/// D161 original Worker endpoints and existing scoped Office Gateway only.
pub(crate) fn bulk_picker(s:&crate::auth::AuthenticatedSession,id:Option<&str>,gateway:&str,current:impl FnMut()->bool)->Result<crate::picker_admin::BulkOutcome,auth::Error>{
    let mut transport=WindowsAuthTransport::new("",gateway);
    auth::bulk_picker_with(s,id,crate::usage_guard::now_ms(),||{
        let (method,path,body)=match id{
            Some(id)=>("POST","/api/agent/picker-session/revoke-all",serde_json::to_vec(&serde_json::json!({"request_id":id})).map_err(|_|auth::Error::InvalidResponse)?),
            None=>("GET","/api/agent/picker-session/revoke-all-preview",vec![]),
        };
        let r=send_https("inventory.supra.cc.cd",path,method,Some(&s.id_token),"application/json; charset=utf-8","Agent-Auto-Confirm-Pick-Pack/D161",&body,7000,false).map_err(auth_failure)?;
        let status=r.response.status;
        let body=if status==200{serde_json::from_slice(&r.response.body).map_err(|_|auth::Error::InvalidResponse)?}else{Value::Null};
        Ok(auth::Response{status,body})
    },&mut transport,current)
}

/// Existing D173 usage route only. No credential forwarding on redirect,
/// no automatic retry, no Firestore write or new service.
pub fn fetch_usage(window:crate::usage_view::Window,session:&crate::auth::AuthenticatedSession,cache_dir:&std::path::Path)->Option<crate::usage_view::Snapshot>{
    if !crate::usage_view::allowed(&session.login_name,&session.app_user_id)||session.expires_at_ms<=crate::usage_guard::now_ms()||
        !crate::usage_view::sync_allowed(crate::usage_guard::now_ms()){return None;}
    let raw=send_https("inventory.supra.cc.cd",window.path(),"GET",Some(&session.id_token),"application/json","SUPRA-Inventory-Agent/Rust2.0",&[],30_000,false).ok()?;
    if raw.response.status!=200{return None;}
    let snapshot=crate::usage_view::parse(&raw.response.body)?;
    crate::usage_view::cache::save(cache_dir,window,&raw.response.body);
    Some(snapshot)
}

/// One explicitly requested privileged support operation on the registered
/// Worker. The caller alone can retry the same id on a verified HTTP 401.
pub fn submit_support_request(s:&crate::auth::AuthenticatedSession,id:&str)->Result<String,u16>{
    if !crate::handoff::support_privileged(s)||!crate::handoff::support_id(id)||s.expires_at_ms<=crate::usage_guard::now_ms(){return Err(403);}
    let raw=serde_json::to_vec(&serde_json::json!({"request_id":id})).map_err(|_|0u16)?;
    let r=send_https("inventory.supra.cc.cd","/api/agent/support-log-request","POST",Some(&s.id_token),
        "application/json; charset=utf-8","SUPRA-Inventory-Agent/D161",&raw,30_000,false).map_err(|_|0u16)?;
    if r.response.status!=200{return Err(r.response.status);}
    crate::handoff::support_receipt(&r.response.body,id).ok_or(0)
}
/// Streaming anonymous GitHub download for the independent Rust channel.
/// Uses bounded response bytes, SHA-256 in the same read pass and a total
/// deadline. Never forwards a Firebase or repository credential.
pub fn download_rust_asset(asset:crate::update_channel::Asset,out:&mut impl std::io::Write,max:u64,cancel:&std::sync::atomic::AtomicBool)->std::io::Result<(u64,String)>{
    use sha2::{Digest,Sha256};
    use std::sync::atomic::Ordering;
    let denied=||std::io::Error::other("RUST_UPDATE_DOWNLOAD_REJECTED");
    let limit=match asset{crate::update_channel::Asset::Manifest|crate::update_channel::Asset::VersionManifest(_)=>crate::update_channel::MANIFEST_MAX,
        crate::update_channel::Asset::Setup(_)=>crate::update_channel::SETUP_MAX,crate::update_channel::Asset::Payload(_)=>crate::update_channel::PAYLOAD_MAX};
    if max==0||max>limit{return Err(denied());}
    let deadline=std::time::Instant::now()+Duration::from_secs(900);
    let allowed=||!cancel.load(Ordering::Acquire)&&std::time::Instant::now()<deadline;
    let mut url=asset.url();
    for redirects in 0..6{
        if !allowed(){return Err(denied());}
        let(host,path)=crate::update_channel::download_target(asset,&url,redirects>0).ok_or_else(denied)?;
        let s=handle(unsafe{WinHttpOpen(wide("SUPRA-Inventory-Agent-Rust-OTA/2").as_ptr(),AUTO_PROXY,ptr::null(),ptr::null(),0)}).map_err(|_|denied())?;
        set_u32(s.0,OPTION_SECURE_PROTOCOLS,TLS12).map_err(|_|denied())?;
        check(unsafe{WinHttpSetTimeouts(s.0,30000,30000,30000,30000)}).map_err(|_|denied())?;
        let c=handle(unsafe{WinHttpConnect(s.0,wide(host).as_ptr(),443,0)}).map_err(|_|denied())?;
        let q=handle(unsafe{WinHttpOpenRequest(c.0,wide("GET").as_ptr(),wide(path).as_ptr(),ptr::null(),ptr::null(),ptr::null(),SECURE)}).map_err(|_|denied())?;
        configure_request(q.0).map_err(|_|denied())?;
        let status=send_response(q.0,"GET",None,&[],allowed).map_err(|_|denied())?;
        if matches!(status,301|302|303|307|308){
            let mut buffer=vec![0u16;8192];let mut bytes=(buffer.len()*2)as u32;
            check(unsafe{WinHttpQueryHeaders(q.0,QUERY_CUSTOM,wide("Location").as_ptr(),buffer.as_mut_ptr().cast(),&mut bytes,ptr::null_mut())}).map_err(|_|denied())?;
            if bytes as usize>buffer.len()*2||bytes%2!=0{return Err(denied());}
            let end=buffer.iter().position(|u|*u==0).ok_or_else(denied)?;
            url=String::from_utf16(&buffer[..end]).map_err(|_|denied())?;
            continue;
        }
        if status!=200{return Err(denied());}
        let mut sha=Sha256::new();let mut count=0u64;let mut buffer=[0u8;65536];
        loop{
            if !allowed(){return Err(denied());}
            let mut read=0u32;
            check(unsafe{WinHttpReadData(q.0,buffer.as_mut_ptr().cast(),buffer.len()as u32,&mut read)}).map_err(|_|denied())?;
            if read==0{break;}
            count=count.checked_add(u64::from(read)).ok_or_else(denied)?;
            if count>max||read as usize>buffer.len(){return Err(denied());}
            let part=&buffer[..read as usize];out.write_all(part)?;sha.update(part);
        }
        if count==0{return Err(denied());}
        return Ok((count,format!("{:x}",sha.finalize())));
    }
    Err(denied())
}
