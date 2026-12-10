//! Direct local-only WebSocket connection to the owned WebView2
//! DevTools port. No cookies, credentials, proxy, remote host or direct WMS API.
#![cfg(windows)]
use crate::cdp::{self,Error,Target,Wire,MAX_MESSAGE};
use std::{ffi::c_void,ptr,time::{Duration,Instant}};
type H=*mut c_void;
const NO_PROXY:u32=1;
const STATUS_NUMBER:u32=19|0x20000000;
use std::{io::{Read,Write},net::{TcpStream,SocketAddr,Ipv4Addr,Shutdown}};
use tungstenite::{Message,WebSocket,client::client_with_config,protocol::WebSocketConfig};
#[link(name="winhttp")]
extern "system"{
    fn WinHttpOpen(agent:*const u16,access:u32,proxy:*const u16,bypass:*const u16,flags:u32)->H;
    fn WinHttpConnect(session:H,host:*const u16,port:u16,reserved:u32)->H;
    fn WinHttpOpenRequest(connection:H,verb:*const u16,path:*const u16,version:*const u16,
        referer:*const u16,accept:*const *const u16,flags:u32)->H;
    fn WinHttpSetTimeouts(handle:H,resolve:i32,connect:i32,send:i32,receive:i32)->i32;
    fn WinHttpSetOption(handle:H,option:u32,buffer:*const c_void,length:u32)->i32;
    fn WinHttpSendRequest(handle:H,headers:*const u16,headers_len:u32,optional:*const c_void,optional_len:u32,total_len:u32,context:usize)->i32;
    fn WinHttpReceiveResponse(handle:H,reserved:*mut c_void)->i32;
    fn WinHttpQueryHeaders(handle:H,level:u32,name:*const u16,buffer:*mut c_void,length:*mut u32,index:*mut u32)->i32;
    fn WinHttpReadData(handle:H,buffer:*mut c_void,bytes:u32,read:*mut u32)->i32;
    fn WinHttpCloseHandle(handle:H)->i32;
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
    checked(unsafe{WinHttpReceiveResponse(h.0,ptr::null_mut())})?;
    let mut code=0u32;let mut len=4u32;
    checked(unsafe{WinHttpQueryHeaders(h.0,STATUS_NUMBER,ptr::null(),(&mut code as *mut u32).cast(),&mut len,ptr::null_mut())})?;
    Ok(code)
}
fn target_list(port:u16)->Result<Vec<u8>,Error>{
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
    Ok(bytes)
}
pub fn discover(port:u16)->Result<Target,Error>{cdp::select_target(&target_list(port)?,port)}
pub(crate) fn discover_sku(port:u16)->Result<Target,Error>{cdp::select_sku_target(&target_list(port)?,port)}
pub(crate) fn discover_smoke(port:u16)->Result<Target,Error>{cdp::select_smoke_target(&target_list(port)?,port)}
// All I/O is confined to a pre-connected IPv4 loopback stream. The
// deadline is absolute, including fragmented frames and control traffic.
struct DeadlineStream{tcp:TcpStream,deadline:Instant}
impl DeadlineStream{
    fn remaining(&self)->std::io::Result<Duration>{
        self.deadline.checked_duration_since(Instant::now())
            .filter(|x|!x.is_zero()).ok_or_else(||std::io::ErrorKind::TimedOut.into())
    }
}
impl Read for DeadlineStream{
    fn read(&mut self,b:&mut [u8])->std::io::Result<usize>{
        self.tcp.set_read_timeout(Some(self.remaining()?))?;self.tcp.read(b)
    }
}
impl Write for DeadlineStream{
    fn write(&mut self,b:&[u8])->std::io::Result<usize>{
        self.tcp.set_write_timeout(Some(self.remaining()?))?;self.tcp.write(b)
    }
    fn flush(&mut self)->std::io::Result<()>{self.remaining()?;self.tcp.flush()}
}
fn ws_error(e:tungstenite::Error)->Error{
    match e{
        tungstenite::Error::Io(e) if matches!(e.kind(),std::io::ErrorKind::TimedOut|std::io::ErrorKind::WouldBlock)=>Error::Timeout,
        tungstenite::Error::ConnectionClosed|tungstenite::Error::AlreadyClosed=>Error::Closed,
        tungstenite::Error::Capacity(_)=>Error::Oversize,
        _=>Error::Transport
    }
}
pub struct Socket{socket:WebSocket<DeadlineStream>,closed:bool,side:bool}
impl Socket{
    pub fn connect(port:u16,target:&Target)->Result<Self,Error>{
        if port==0{return Err(Error::InvalidTarget);}
        let tcp=TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST,port)),Duration::from_millis(1500)).map_err(|_|Error::Transport)?;
        tcp.set_nodelay(true).map_err(|_|Error::Transport)?;
        let stream=DeadlineStream{tcp,deadline:Instant::now()+Duration::from_secs(3)};
        let config=WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE)).max_write_buffer_size(MAX_MESSAGE*2);
        // client_with_config uses this stream only, never follows redirects
        // or resolves any remote address; the library checks the handshake.
        let (socket,_)=client_with_config(format!("ws://127.0.0.1:{port}{}",target.path()),stream,Some(config)).map_err(|_|Error::Transport)?;
        Ok(Self{socket,closed:false,side:false})
    }
    pub(crate) fn mark_sku_side(&mut self){self.side=true;}
    fn abort(&mut self){self.closed=true;let _=self.socket.get_mut().tcp.shutdown(Shutdown::Both);}
}
impl Wire for Socket{
    fn send(&mut self,message:&str)->Result<(),Error>{
        if self.closed{return Err(Error::Closed);}
        if message.len()>MAX_MESSAGE{return Err(Error::Oversize);}
        self.socket.get_mut().deadline=Instant::now()+Duration::from_millis(1500);
        match self.socket.send(Message::Text(message.into())){
            Ok(())=>Ok(()),Err(e)=>{self.abort();Err(ws_error(e))}
        }
    }
    fn receive(&mut self,timeout:Duration)->Result<Option<String>,Error>{
        if self.closed{return Err(Error::Closed);}
        self.socket.get_mut().deadline=Instant::now()+timeout.min(Duration::from_secs(12));
        for _ in 0..4096{
            if self.socket.get_mut().remaining().is_err(){if self.side{return Ok(None);}self.abort();return Err(Error::Timeout);}
            match self.socket.read(){
                Ok(Message::Text(t))=>return Ok(Some(t.to_string())),
                Ok(Message::Ping(_))|Ok(Message::Pong(_))=>continue,
                Ok(Message::Close(_))=>{self.abort();return Err(Error::Closed);},
                Ok(_)=>{self.abort();return Err(Error::Protocol);},
                Err(e)=>{let error=ws_error(e);if self.side&&error==Error::Timeout{return Ok(None);}self.abort();return Err(error);}
            }
        }
        self.abort();Err(Error::Protocol)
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
        let now=Instant::now();
        assert_eq!(client.evaluate("no-response",Duration::from_millis(120)),Err(Error::Timeout));
        assert!(now.elapsed()<Duration::from_secs(2));
        assert_eq!(client.enable_page(),Err(Error::Closed));
    }
}
