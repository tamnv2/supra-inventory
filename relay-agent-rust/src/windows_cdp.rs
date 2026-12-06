//! Direct local-only WinHTTP WebSocket connection to the owned WebView2
//! DevTools port. No cookies, credentials, proxy, remote host or direct WMS API.
#![cfg(windows)]
use crate::cdp::{self,Error,Target,Wire,MAX_MESSAGE};
use std::{ffi::c_void,ptr,time::{Duration,Instant}};
type H=*mut c_void;
const NO_PROXY:u32=1;
const STATUS_NUMBER:u32=19|0x20000000;
const UPGRADE:u32=114;
const RECEIVE_TIMEOUT:u32=6;
#[link(name="winhttp")]
extern "system"{
    fn WinHttpOpen(agent:*const u16,access:u32,proxy:*const u16,bypass:*const u16,flags:u32)->H;
    fn WinHttpConnect(session:H,host:*const u16,port:u16,reserved:u32)->H;
    fn WinHttpOpenRequest(connection:H,verb:*const u16,path:*const u16,version:*const u16,
        referer:*const u16,accept:*const *const u16,flags:u32)->H;
    fn WinHttpSetTimeouts(handle:H,resolve:i32,connect:i32,send:i32,receive:i32)->i32;
    fn WinHttpSetOption(handle:H,option:u32,buffer:*const c_void,length:u32)->i32;
    fn WinHttpSendRequest(handle:H,headers:*const u16,headers_len:u32,optional:*const c_void,optional_len:u32,total_len:u32,context:usize)->i32;
    fn WinHttpReceiveResponse(handle:H,reserved:*const c_void)->i32;
    fn WinHttpQueryHeaders(handle:H,level:u32,name:*const u16,buffer:*mut c_void,length:*mut u32,index:*mut u32)->i32;
    fn WinHttpReadData(handle:H,buffer:*mut c_void,bytes:u32,read:*mut u32)->i32;
    fn WinHttpCloseHandle(handle:H)->i32;
    fn WinHttpWebSocketCompleteUpgrade(request:H,context:usize)->H;
    fn WinHttpWebSocketSend(socket:H,kind:u32,buffer:*const c_void,len:u32)->u32;
    fn WinHttpWebSocketReceive(socket:H,buffer:*mut c_void,len:u32,read:*mut u32,kind:*mut u32)->u32;
}
struct Handle(H);
impl Drop for Handle{fn drop(&mut self){unsafe{WinHttpCloseHandle(self.0);}}}
fn checked(v:i32)->Result<(),Error>{if v==0{Err(Error::Transport)}else{Ok(())}}
fn handle(h:H)->Result<Handle,Error>{if h.is_null(){Err(Error::Transport)}else{Ok(Handle(h))}}
fn wide(s:&str)->Vec<u16>{s.encode_utf16().chain(std::iter::once(0)).collect()}
fn set_number(h:H,option:u32,n:u32)->Result<(),Error>{
    checked(unsafe{WinHttpSetOption(h,option,(&n as *const u32).cast(),4)})
}
struct Connection{connection:Handle,_session:Handle}
impl Connection{
    fn open(port:u16)->Result<Self,Error>{
        if port==0{return Err(Error::InvalidTarget);}
        let session=handle(unsafe{WinHttpOpen(wide("SUPRA-Agent-Rust-CDP").as_ptr(),NO_PROXY,ptr::null(),ptr::null(),0)})?;
        checked(unsafe{WinHttpSetTimeouts(session.0,1500,1500,1500,12000)})?;
        let connection=handle(unsafe{WinHttpConnect(session.0,wide("127.0.0.1").as_ptr(),port,0)})?;
        Ok(Self{connection,_session:session})
    }
    fn request(&self,path:&str)->Result<Handle,Error>{
        let h=handle(unsafe{WinHttpOpenRequest(self.connection.0,wide("GET").as_ptr(),wide(path).as_ptr(),
            ptr::null(),ptr::null(),ptr::null(),0)})?;
        // Never follow redirects from the local debugger endpoint.
        set_number(h.0,63,2)?;Ok(h)
    }
}
fn send_request(h:&Handle)->Result<u32,Error>{
    checked(unsafe{WinHttpSendRequest(h.0,ptr::null(),0,ptr::null(),0,0,0)})?;
    checked(unsafe{WinHttpReceiveResponse(h.0,ptr::null())})?;
    let mut code=0u32;let mut len=4u32;
    checked(unsafe{WinHttpQueryHeaders(h.0,STATUS_NUMBER,ptr::null(),(&mut code as *mut u32).cast(),&mut len,ptr::null_mut())})?;
    Ok(code)
}
pub fn discover(port:u16)->Result<Target,Error>{
    let c=Connection::open(port)?;let h=c.request("/json/list")?;
    checked(unsafe{WinHttpSetTimeouts(h.0,1500,1500,1500,1500)})?;
    if send_request(&h)?!=200{return Err(Error::Denied);}
    let mut bytes=Vec::new();let mut buf=[0u8;16*1024];
    loop{
        let mut n=0;checked(unsafe{WinHttpReadData(h.0,buf.as_mut_ptr().cast(),buf.len()as u32,&mut n)})?;
        if n==0{break;}
        if n as usize>buf.len()||bytes.len()+n as usize>MAX_MESSAGE{return Err(Error::Oversize);}
        bytes.extend_from_slice(&buf[..n as usize]);
    }
    cdp::select_target(&bytes,port)
}
pub struct Socket{socket:Handle,_connection:Connection}
impl Socket{
    pub fn connect(port:u16,target:&Target)->Result<Self,Error>{
        let connection=Connection::open(port)?;let request=connection.request(target.path())?;
        checked(unsafe{WinHttpSetOption(request.0,UPGRADE,ptr::null(),0)})?;
        if send_request(&request)?!=101{return Err(Error::Denied);}
        let socket=handle(unsafe{WinHttpWebSocketCompleteUpgrade(request.0,0)})?;
        Ok(Self{socket,_connection:connection})
    }
}
impl Wire for Socket{
    fn send(&mut self,message:&str)->Result<(),Error>{
        if message.len()>MAX_MESSAGE{return Err(Error::Oversize);}
        let code=unsafe{WinHttpWebSocketSend(self.socket.0,2,message.as_ptr().cast(),message.len()as u32)};
        if code==0{Ok(())}else{Err(Error::Transport)}
    }
    fn receive(&mut self,timeout:Duration)->Result<Option<String>,Error>{
        let deadline=Instant::now()+timeout.min(Duration::from_secs(12));
        let mut bytes=Vec::new();let mut chunk=[0u8;16*1024];
        loop{
            let Some(remaining)=deadline.checked_duration_since(Instant::now()).filter(|x|!x.is_zero())else{return Err(Error::Timeout);};
            // Per-message bound; unsupported timeout fails closed rather than
            // allowing a blocked Web Confirm worker to run indefinitely.
            set_number(self.socket.0,RECEIVE_TIMEOUT,remaining.as_millis().clamp(1,12000)as u32)?;
            let(mut n,mut kind)=(0u32,0u32);
            let code=unsafe{WinHttpWebSocketReceive(self.socket.0,chunk.as_mut_ptr().cast(),chunk.len()as u32,&mut n,&mut kind)};
            if code==12002{return Err(Error::Timeout);}
            if code!=0{return Err(Error::Transport);}
            if kind==4{return Err(Error::Closed);}
            if !matches!(kind,2|3)||n as usize>chunk.len(){return Err(Error::Protocol);}
            if bytes.len()+n as usize>MAX_MESSAGE{return Err(Error::Oversize);}
            bytes.extend_from_slice(&chunk[..n as usize]);
            if kind==2{return String::from_utf8(bytes).map(Some).map_err(|_|Error::Protocol);}
        }
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    use std::{io::{BufRead,BufReader},process::{Child,Command,Stdio}};
    struct Server(Child);
    impl Drop for Server{fn drop(&mut self){let _=self.0.kill();let _=self.0.wait();}}
    #[test]fn native_loopback_websocket_synthetic_server(){
        let fixture=std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("mock-cdp.mjs");
        let mut server=Server(Command::new("node").arg(fixture).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap());
        let mut line=String::new();
        BufReader::new(server.0.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let port:u16=line.trim().parse().unwrap();
        let target=discover(port).unwrap();
        let mut client=cdp::Client::new(Socket::connect(port,&target).unwrap());
        client.enable_page().unwrap();
        assert_eq!(client.evaluate("synthetic",Duration::from_secs(2)).unwrap()["ready"],true);
    }
}
