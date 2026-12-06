//! Native Win32 Agent candidate. Source baseline v195 Program.cs PairLogin,
//! RestoreSession and protected logout/exit; no HA/Confirm/SKU runtime enabled
//! until the corresponding integration is present. CI smoke is local-only.
use supra_agent_core::{auth,local_identity::{LocalPaths,single_instance::{MainInstance,Launch}},
    windows_runtime::{SessionRuntime,Error},windows_session};
use std::{cell::RefCell,ffi::c_void,io,path::PathBuf,ptr,
    sync::mpsc::{self,Sender,Receiver},thread,time::Duration};

type H=*mut c_void;
#[repr(C)]
struct WndClass{style:u32,proc:Option<unsafe extern "system" fn(H,u32,usize,isize)->isize>,
    cls_extra:i32,wnd_extra:i32,instance:H,icon:H,cursor:H,background:H,menu:*const u16,class:*const u16}
#[repr(C)]
#[derive(Default)]
struct Rect{left:i32,top:i32,right:i32,bottom:i32}
#[repr(C)]
#[derive(Default)]
struct Point{x:i32,y:i32}
#[repr(C)]
struct Msg{hwnd:H,msg:u32,w:usize,l:isize,time:u32,point:Point,private:u32}
#[repr(C)]
struct MinMax{reserved:Point,max_size:Point,max_pos:Point,min_track:Point,max_track:Point}
#[link(name="user32")]
extern "system"{
    fn RegisterClassW(class:*const WndClass)->u16;
    fn CreateWindowExW(ex:u32,class:*const u16,title:*const u16,style:u32,x:i32,y:i32,
        width:i32,height:i32,parent:H,menu:H,instance:H,param:*mut c_void)->H;
    fn DefWindowProcW(hwnd:H,msg:u32,w:usize,l:isize)->isize;
    fn DestroyWindow(hwnd:H)->i32;
    fn ShowWindow(hwnd:H,command:i32)->i32;
    fn UpdateWindow(hwnd:H)->i32;
    fn SetForegroundWindow(hwnd:H)->i32;
    fn EnableWindow(hwnd:H,enable:i32)->i32;
    fn SetFocus(hwnd:H)->H;
    fn GetWindowTextLengthW(hwnd:H)->i32;
    fn GetWindowTextW(hwnd:H,text:*mut u16,max:i32)->i32;
    fn SetWindowTextW(hwnd:H,text:*const u16)->i32;
    fn GetClientRect(hwnd:H,rect:*mut Rect)->i32;
    fn MoveWindow(hwnd:H,x:i32,y:i32,w:i32,h:i32,repaint:i32)->i32;
    fn SendMessageW(hwnd:H,msg:u32,w:usize,l:isize)->isize;
    fn PostMessageW(hwnd:H,msg:u32,w:usize,l:isize)->i32;
    fn PeekMessageW(msg:*mut Msg,hwnd:H,min:u32,max:u32,remove:u32)->i32;
    fn TranslateMessage(msg:*const Msg)->i32;
    fn DispatchMessageW(msg:*const Msg)->isize;
    fn PostQuitMessage(code:i32);
    fn MessageBoxW(hwnd:H,text:*const u16,caption:*const u16,kind:u32)->i32;
    fn LoadCursorW(instance:H,name:*const u16)->H;
    fn SetProcessDPIAware()->i32;
    fn GetDpiForWindow(hwnd:H)->u32;
}
#[link(name="kernel32")]
extern "system"{fn GetModuleHandleW(name:*const u16)->H;}
#[link(name="gdi32")]
extern "system"{fn GetStockObject(index:i32)->H;}
const WS_CHILD:u32=0x40000000;
const WS_VISIBLE:u32=0x10000000;
const WS_TABSTOP:u32=0x00010000;
const WS_OVERLAPPEDWINDOW:u32=0x00cf0000;
const WM_SIZE:u32=5;
const WM_CLOSE:u32=0x10;
const WM_DESTROY:u32=2;
const WM_QUIT:u32=0x12;
const WM_GETMINMAXINFO:u32=0x24;
const WM_COMMAND:u32=0x111;
const WM_WORKER:u32=0x8000+0x6a;
const WM_SETFONT:u32=0x30;
const EM_SETLIMITTEXT:u32=0xc5;
const ID_LOGIN:u16=100;
const ID_CODE:u16=101;
const ID_LOGOUT:u16=102;
const ID_EXIT:u16=103;
const ID_USER:u16=110;
const ID_PASSWORD:u16=111;
fn wide(s:&str)->Vec<u16>{s.encode_utf16().chain(std::iter::once(0)).collect()}
fn text(hwnd:H,s:&str){unsafe{SetWindowTextW(hwnd,wide(s).as_ptr());}}
fn enabled(hwnd:H,yes:bool){unsafe{EnableWindow(hwnd,i32::from(yes));}}
fn read_text(hwnd:H,max:usize)->String{
    let len=unsafe{GetWindowTextLengthW(hwnd)}.max(0) as usize;
    if len>max{return String::new();}
    let mut buf=vec![0u16;len+1];
    let n=unsafe{GetWindowTextW(hwnd,buf.as_mut_ptr(),buf.len() as i32)}.max(0) as usize;
    let result=String::from_utf16(&buf[..n.min(len)]).unwrap_or_default();
    for value in &mut buf{unsafe{ptr::write_volatile(value,0);}}
    result
}
struct SecretText(String);
impl Drop for SecretText{
    fn drop(&mut self){
        unsafe{for byte in self.0.as_bytes_mut(){ptr::write_volatile(byte,0);}}
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}
enum Action{Restore,Code(String),Login(String,SecretText),Logout(SecretText),Exit(SecretText)}
enum Event{
    Conflict(Sender<bool>),
    Finished{authenticated:bool,user:Option<String>,status:&'static str,close:bool},
}
fn notify(tx:&Sender<Event>,window:usize,event:Event)->bool{
    if tx.send(event).is_err(){return false;}
    unsafe{PostMessageW(window as H,WM_WORKER,0,0)!=0}
}
fn error_text(e:&Error)->&'static str{
    match e{
        Error::AlreadyAuthenticated=>"Agent đã đăng nhập.",
        Error::NotAuthenticated=>"Agent chưa đăng nhập.",
        Error::LocalStorage=>"Không lưu hoặc xóa được dữ liệu phiên cục bộ.",
        Error::VerificationDenied=>"Xác minh không thành công. Phiên được giữ nguyên.",
        Error::IdentityChanged=>"Thông tin phiên không còn khớp. Không cấp quyền.",
        Error::ReleaseDeferred=>"Đã dừng phiên cục bộ; máy chủ chưa xác nhận giải phóng.",
        Error::Shared(supra_agent_core::session_lifecycle::Error::Cancelled)=>"Đã hủy thay thế phiên Agent.",
        Error::Shared(supra_agent_core::session_lifecycle::Error::Conflict)=>"Tài khoản đang được Agent khác sử dụng.",
        _=>"Không xác minh được phiên Agent. Kiểm tra tài khoản hoặc kết nối.",
    }
}
fn worker(mut runtime:SessionRuntime<'static>,rx:Receiver<Action>,tx:Sender<Event>,window:usize){
    for action in rx{
        let (result,ok_text,close)=match action{
            Action::Restore=>(runtime.restore().map(|_|()),"Đã kiểm tra phiên lưu trên máy.",false),
            Action::Code(user)=>(runtime.request_code(&user),"Đã gửi yêu cầu mã xác thực.",false),
            Action::Login(user,password)=>{
                let result=runtime.login(&user,&password.0,None,|_|{
                    let (reply,answer)=mpsc::channel();
                    notify(&tx,window,Event::Conflict(reply))&&
                        answer.recv_timeout(Duration::from_secs(180)).unwrap_or(false)
                });
                (result,"Đã xác minh phiên Agent.",false)
            },
            Action::Logout(password)=>(runtime.logout(&password.0),"Đã đăng xuất Agent.",false),
            Action::Exit(password)=>(runtime.verify_action(&password.0),"Đã xác minh thoát Agent.",true),
        };
        let status=match &result{Ok(())=>ok_text,Err(e)=>error_text(e)};
        let authenticated=runtime.session().is_some();
        let user=runtime.session().map(|s|s.login_name.clone());
        if !notify(&tx,window,Event::Finished{authenticated,user,status,close:close&&result.is_ok()}){break;}
    }
}
struct Controls{title:H,heading:H,user_label:H,user:H,password_label:H,password:H,
    login:H,code:H,logout:H,exit:H,status:H,runtime:H}
fn child(parent:H,instance:H,class:&str,title:&str,id:u16,style:u32,ex:u32)->io::Result<H>{
    let hwnd=unsafe{CreateWindowExW(ex,wide(class).as_ptr(),wide(title).as_ptr(),
        WS_CHILD|WS_VISIBLE|style,0,0,1,1,parent,id as usize as H,instance,ptr::null_mut())};
    if hwnd.is_null(){return Err(io::Error::last_os_error());}
    unsafe{SendMessageW(hwnd,WM_SETFONT,GetStockObject(17) as usize,1);}
    Ok(hwnd)
}
impl Controls{
    fn create(hwnd:H,instance:H)->io::Result<Self>{
        let label=|s:&str|child(hwnd,instance,"STATIC",s,0,0,0);
        let button=|s:&str,id:u16|child(hwnd,instance,"BUTTON",s,id,WS_TABSTOP,0);
        let edit=|id:u16,style:u32|child(hwnd,instance,"EDIT","",id,WS_TABSTOP|0x80|style,0x200);
        let c=Self{
            title:label("SUPRA Inventory · Agent Auto Confirm Pick Pack 2.0.0")?,
            heading:label("Tổng quan vận hành · Hệ thống Agent")?,
            user_label:label("Tài khoản")?,user:edit(ID_USER,0)?,
            password_label:label("Mật khẩu / mã xác thực")?,password:edit(ID_PASSWORD,0x20)?,
            login:button("Đăng nhập Agent",ID_LOGIN)?,code:button("Gửi mã xác thực",ID_CODE)?,
            logout:button("Đăng xuất User Agent",ID_LOGOUT)?,exit:button("Tắt chương trình Agent",ID_EXIT)?,
            status:label("Chưa đăng nhập Agent.")?,
            runtime:label("Bản tích hợp nội bộ: HA, Web Confirm, SKU và các nghiệp vụ chưa kích hoạt. Không dùng vận hành.")?,
        };
        unsafe{SendMessageW(c.user,EM_SETLIMITTEXT,128,0);SendMessageW(c.password,EM_SETLIMITTEXT,1024,0);}
        Ok(c)
    }
    fn layout(&self,hwnd:H){
        let dpi=unsafe{GetDpiForWindow(hwnd)}.max(96);
        let scale=|n:i32|n*dpi as i32/96;
        let mut r=Rect::default();unsafe{GetClientRect(hwnd,&mut r);}
        let width=r.right-r.left;
        let left=scale(24);let inner=(width-left*2).max(scale(280));
        let at=|h:H,x:i32,y:i32,w:i32,hh:i32|{
            unsafe{MoveWindow(h,x,scale(y),w,scale(hh),1);}
        };
        let field=inner.min(scale(440));let gap=scale(10);let half=(field-gap)/2;
        at(self.title,left,18,inner,28);at(self.heading,left,56,inner,24);
        at(self.user_label,left,91,field,20);at(self.user,left,114,field,28);
        at(self.password_label,left,153,field,22);at(self.password,left,177,field,28);
        at(self.login,left,220,half,32);at(self.code,left+half+gap,220,half,32);
        at(self.logout,left,260,half,32);at(self.exit,left+half+gap,260,half,32);
        at(self.status,left,306,inner,44);at(self.runtime,left,356,inner,62);
    }
}
struct State{controls:Controls,configured:bool,busy:bool,authenticated:bool,
    tx:Option<Sender<Action>>,rx:Option<Receiver<Event>>}
impl State{
    fn update(&self){
        let usable=self.configured&&!self.busy;
        enabled(self.controls.user,usable&&!self.authenticated);
        enabled(self.controls.password,usable);
        enabled(self.controls.login,usable&&!self.authenticated);
        enabled(self.controls.code,usable&&!self.authenticated);
        enabled(self.controls.logout,usable&&self.authenticated);
        enabled(self.controls.exit,!self.busy);
    }
    fn start(&mut self,action:Action){
        if self.busy||!self.configured{return;}
        let sent=self.tx.as_ref().is_some_and(|tx|tx.send(action).is_ok());
        if sent{self.busy=true;text(self.controls.status,"Đang xử lý…");}
        else{self.configured=false;text(self.controls.status,"Tiến trình xác thực không khả dụng.");}
        self.update();
    }
    fn password(&self)->SecretText{
        let result=SecretText(read_text(self.controls.password,1024));
        text(self.controls.password,"");result
    }
    fn command(&mut self,hwnd:H,id:u16){
        if self.busy{return;}
        match id{
            ID_EXIT if !self.authenticated=>{unsafe{DestroyWindow(hwnd);}},
            ID_LOGIN if self.configured&&!self.authenticated=>{
                let user=read_text(self.controls.user,128).trim().to_owned();
                let pass=self.password();
                if user.is_empty()||pass.0.is_empty(){text(self.controls.status,"Vui lòng nhập đủ tài khoản và mật khẩu.");}
                else{self.start(Action::Login(user,pass));}
            },
            ID_CODE if self.configured&&!self.authenticated=>{
                let user=read_text(self.controls.user,128);
                if auth::privileged_login(&user).is_none(){text(self.controls.status,"Tài khoản này không dùng mã xác thực Agent.");}
                else{self.start(Action::Code(user));}
            },
            ID_LOGOUT|ID_EXIT if self.configured&&self.authenticated=>{
                let pass=self.password();
                if pass.0.is_empty(){
                    text(self.controls.status,"Nhập mật khẩu hoặc mã xác thực để xác nhận thao tác.");
                    unsafe{SetFocus(self.controls.password);}
                }else if id==ID_LOGOUT{self.start(Action::Logout(pass));}
                else{self.start(Action::Exit(pass));}
            },
            _=>{},
        }
    }
    fn events(&mut self,hwnd:H){
        loop{
            let event=self.rx.as_ref().and_then(|rx|rx.try_recv().ok());
            match event{
                Some(Event::Conflict(reply))=>{
                    let yes=unsafe{MessageBoxW(hwnd,wide("Tài khoản đang được Agent khác sử dụng. Nếu tiếp tục, Agent cũ mất quyền xác nhận đơn; Web và App giữ nguyên. Tiếp tục?").as_ptr(),
                        wide("Xác nhận thay thế Agent").as_ptr(),0x00000134)}==6;
                    let _=reply.send(yes);
                },
                Some(Event::Finished{authenticated,user,status,close})=>{
                    self.busy=false;self.authenticated=authenticated;
                    if let Some(user)=user{text(self.controls.user,&user);}
                    text(self.controls.status,status);self.update();
                    if close{unsafe{DestroyWindow(hwnd);}return;}
                },
                None=>return,
            }
        }
    }
}
thread_local!{static STATE:RefCell<Option<State>>=const{RefCell::new(None)};}
unsafe extern "system" fn wndproc(hwnd:H,msg:u32,w:usize,l:isize)->isize{
    match msg{
        WM_DESTROY=>{PostQuitMessage(0);return 0;},
        WM_GETMINMAXINFO if l!=0=>{
            let dpi=GetDpiForWindow(hwnd).max(96) as i32;
            let min=&mut *(l as *mut MinMax);
            min.min_track=Point{x:600*dpi/96,y:500*dpi/96};return 0;
        },
        WM_COMMAND|WM_SIZE|WM_CLOSE|WM_WORKER=>{
            // Win32 can send nested messages during modal or control updates.
            // Do not hold a RefCell borrow across any native window calls.
            let state=STATE.with(|slot|slot.borrow_mut().take());
            if let Some(mut state)=state{
                match msg{
                    WM_COMMAND=>state.command(hwnd,(w&0xffff) as u16),
                    WM_SIZE=>state.controls.layout(hwnd),
                    WM_CLOSE=>state.command(hwnd,ID_EXIT),
                    WM_WORKER=>state.events(hwnd),
                    _=>{},
                }
                STATE.with(|slot|*slot.borrow_mut()=Some(state));return 0;
            }
            // During modal confirmation do not let a re-entrant close bypass proof.
            if msg==WM_CLOSE||msg==WM_COMMAND{return 0;}
        },
        _=>{},
    }
    DefWindowProcW(hwnd,msg,w,l)
}
fn create_window()->io::Result<(H,Controls)>{
    unsafe{SetProcessDPIAware();}
    let instance=unsafe{GetModuleHandleW(ptr::null())};
    let name=wide("SupraInventoryRustV2AgentMain");
    let class=WndClass{style:3,proc:Some(wndproc),cls_extra:0,wnd_extra:0,instance,
        icon:ptr::null_mut(),cursor:unsafe{LoadCursorW(ptr::null_mut(),32512usize as *const u16)},
        background:6usize as H,menu:ptr::null(),class:name.as_ptr()};
    if unsafe{RegisterClassW(&class)}==0{return Err(io::Error::last_os_error());}
    let hwnd=unsafe{CreateWindowExW(0,name.as_ptr(),wide("SUPRA Inventory - Agent 2.0.0 (nội bộ)").as_ptr(),
        WS_OVERLAPPEDWINDOW,i32::MIN,i32::MIN,950,580,ptr::null_mut(),ptr::null_mut(),instance,ptr::null_mut())};
    if hwnd.is_null(){return Err(io::Error::last_os_error());}
    match Controls::create(hwnd,instance){
        Ok(c)=>{c.layout(hwnd);Ok((hwnd,c))},
        Err(e)=>{unsafe{DestroyWindow(hwnd);}Err(e)},
    }
}
fn startup_smoke()->io::Result<i32>{
    let (hwnd,controls)=create_window()?;
    let ok=read_text(controls.login,128)=="Đăng nhập Agent"&&
        read_text(controls.runtime,256).contains("Không dùng vận hành");
    unsafe{DestroyWindow(hwnd);}
    Ok(if ok{0}else{2})
}
fn config()->Option<(&'static str,&'static str)>{
    // Only the existing protected build inputs. Never log these or embed
    // a repository secret in source; ordinary PR CI leaves them absent.
    let key=option_env!("FIREBASE_API_KEY_BETA")?;
    let url=option_env!("AGENT_LOG_GATEWAY_URL_BETA")?;
    if key.trim().is_empty()||key.contains("__")||!url.starts_with("https://script.google.com/macros/s/")||
        !url.ends_with("/exec")||url.contains("__"){None}else{Some((key,url))}
}
pub fn run()->io::Result<i32>{
    if std::env::args().skip(1).any(|a|a=="--startup-smoke"){return startup_smoke();}
    let instance=match MainInstance::acquire()?{Launch::Existing{..}=>return Ok(0),Launch::First(x)=>x};
    let (hwnd,controls)=create_window()?;
    let mut state=State{controls,configured:false,busy:false,authenticated:false,tx:None,rx:None};
    let mut worker_handle=None;
    if let Some((key,url))=config(){
        let base=std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
            .and_then(|p|LocalPaths::from_local_app_data(&p)).ok_or_else(||io::Error::other("LOCAL_APP_DATA_INVALID"))?;
        let id=windows_session::load_or_create_instance_id(&base.instance_id)?;
        let machine=std::env::var("COMPUTERNAME").map_err(|_|io::Error::other("MACHINE_NAME_UNAVAILABLE"))?;
        let runtime=SessionRuntime::new(base,id,machine,key,url).map_err(|_|io::Error::other("SESSION_RUNTIME_INVALID"))?;
        let (commands,rx)=mpsc::channel();let (events,results)=mpsc::channel();
        let window=hwnd as usize;
        worker_handle=Some(thread::spawn(move||worker(runtime,rx,events,window)));
        state.tx=Some(commands);state.rx=Some(results);state.configured=true;
        state.start(Action::Restore);
    }else{
        text(state.controls.status,"Bản CI chưa có cấu hình xác thực; không kết nối máy chủ.");
    }
    state.update();
    STATE.with(|slot|*slot.borrow_mut()=Some(state));
    unsafe{ShowWindow(hwnd,5);UpdateWindow(hwnd);}
    let code='run:loop{
        let mut msg=Msg{hwnd:ptr::null_mut(),msg:0,w:0,l:0,time:0,point:Point::default(),private:0};
        while unsafe{PeekMessageW(&mut msg,ptr::null_mut(),0,0,1)}!=0{
            if msg.msg==WM_QUIT{break 'run msg.w as i32;}
            unsafe{TranslateMessage(&msg);DispatchMessageW(&msg);}
        }
        if instance.wait_ui()?{
            unsafe{ShowWindow(hwnd,9);SetForegroundWindow(hwnd);}
        }
    };
    STATE.with(|slot|{slot.borrow_mut().take();});
    if let Some(handle)=worker_handle{let _=handle.join();}
    Ok(code)
}
